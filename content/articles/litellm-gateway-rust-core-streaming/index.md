---
slug: litellm-gateway-rust-core-streaming
title: LiteLLM 网关源码导读：Rust 路由内核、冷却回退与流式提交
summary: 沿一次 OpenAI 兼容的流式补全请求，拆解 LiteLLM 的 Python 接入层、Rust 路由与鉴权内核、Provider 主机、预算预留和共享状态，并给出可迁移的最小实现契约。
topics:
- open-source
tags:
- architecture
- ai-gateway
- streaming
- authentication
- runtime
language: zh
status: published
access: free
published_at: 2026-12-25T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/berriai/litellm
  references: []
  generated_at: 2026-12-25T05:18:49.977Z
---

## 核心结论

- LiteLLM 1.116.0 的网关不是单纯的 FastAPI 转发器：**路由与鉴权决策**下沉到 Rust 内核，Python 保留 Provider 适配、SDK 与流对象。==决策与执行分离== 是理解全部代码的主线。
- 请求先经过**身份认证与模型权限校验**，需要预算上限的请求在进入 Router 前完成预算准入；**模型组**内重试、跨组回退、冷却写回都由路由内核按失败事实决定。
- 对支持接管的聊天、消息与 Responses 流，**首个可见内容**之前仍可重试或回退；一旦向客户端提交内容，失败只能体现在当前流中。==提交点之后不再重试==。
- 对需要预留的推理请求，预算用**预留、对账、释放**代替“先调用后扣费”：预留按最坏成本占用计数，成功按实际成本对账，取消按输入成本结算，`finalized` 保证幂等。

## 背景

LiteLLM 把多家模型供应商的接口统一成 OpenAI 兼容的调用面，同时提供 Router、虚拟密钥、预算、团队、限流、日志和回调。一个 **模型组**（`model_name`）可以对应多个部署，每个部署有独立供应商、密钥、`rpm`、`tpm` 和健康状态；网关要在这些部署之间做选择，并在失败时重试或回退。

本文核对的是仓库快照 `e14f29fa`，`pyproject.toml` 中的版本为 `1.116.0`。文中源码路径均相对仓库根目录。DeepWiki 页面本轮返回 429 未能读取，因此结论均以源码与官方文档核对；无法从源码和官方文档确认的细节，会明确写“材料未说明”。

## 深入分析

下面按“接入与准入、路由与执行、共享状态”三条边界展开，再用一次真实请求串起成功、失败、流式提交和取消四条链路。每处结论都尽量落到具体符号、响应头或可复现的边界测试。

## 系统全景

团队 A 用虚拟密钥调用 `chat-primary`。这个模型组有两个同供应商部署，另配置了备用组 `chat-backup`。客户端要求流式返回，因此网关同时受四个约束：密钥必须有效、预算不能透支、同组 429 时能换部署、已经输出的内容不能重复。

```bash
curl http://localhost:4000/v1/chat/completions \
  -H "Authorization: Bearer $LITELLM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"chat-primary","stream":true,"messages":[{"role":"user","content":"总结这段日志"}]}'
```

```mermaid
flowchart TD
    accTitle: LiteLLM 网关的分层组件与依赖方向
    subgraph Client[调用方]
        SDK[OpenAI SDK]:::entry
    end
    subgraph Proxy[LiteLLM 进程]
        API[API 网关]:::core
        AUTH[鉴权与预算]:::core
        CORE[路由内核 Rust]:::core
        HOST[Provider 主机]:::async
    end
    subgraph State[共享状态]
        REDIS[(Redis 计数)]:::store
        PG[(PG 配置)]:::store
    end
    PROVIDER[模型供应商]:::external
    SDK --> API
    API --> AUTH
    AUTH -->|密钥预算| REDIS
    AUTH --> PG
    API --> CORE
    CORE -->|冷却计数| REDIS
    CORE --> HOST
    HOST --> PROVIDER
```

一次请求先经过 API 网关和鉴权依赖，路由内核只接收已准入的请求；Provider 主机只执行被选中的部署。Redis 与 PostgreSQL 不承担请求级强一致事务，而是作为**共享状态**分别保存计数/缓存与配置/密钥。==控制决策留在内核，外部 IO 通过主机步骤发生==。

| 子系统 | 组件 | 主要功能 | 调用方 | 输入与输出 | 状态归属 | 源码位置或符号 |
| --- | --- | --- | --- | --- | --- | --- |
| 接入与准入 | API 网关 | 解析请求、挂载鉴权依赖、统一预处理、返回 JSON 或 SSE | 客户端 | OpenAI 兼容请求体到 `ModelResponse` 或流 | 请求级 `data` 与 logging 对象 | `litellm/proxy/proxy_server.py` 的 `chat_completion`；`litellm/proxy/common_request_processing.py` 的 `base_process_llm_request` |
| 接入与准入 | 鉴权与预算 | 认证密钥/JWT、核对模型权限、预留预算 | FastAPI 依赖 | Bearer 令牌与请求体到 `UserAPIKeyAuth` | 密钥缓存、预算计数、预留记录 | `litellm/proxy/auth/user_api_key_auth.py` 的 `user_api_key_auth_builder`；`litellm/proxy/auth/core.py` 的 `drive` |
| 路由与执行 | 路由内核 | 选择部署、同组重试、跨组回退、记录冷却 | API 网关、Router 门面 | 已准入请求到尝试计划与最终响应 | 部署健康、冷却、重试游标、Router 配置 | `litellm/router_rust/core.py` 的 `RustCore`；`litellm/rust/crates/router-core/src/call.rs` 的 `Router::call` |
| 路由与执行 | Provider 主机 | 组装单部署参数、调用供应商、读取首块、包装流 | 路由内核的 attempt 步骤 | 部署参数与请求到供应商响应或失败事实 | Python 流对象、隐藏参数、provider 客户端 | `litellm/router_rust/invoke/endpoints.py` 的 `acompletion`；`litellm/router_rust/invoke/streaming.py` 的 `open_attempt_stream` |
| 共享状态 | 双级缓存与计数 | 缓存密钥、冷却、用量与预算计数，提供本地降级 | 鉴权、路由内核、成本回调 | 读键值或原子自增到共享状态 | Redis 与每 worker 的内存副本 | `litellm/caching/dual_cache.py` 的 `DualCache`；`litellm/rust/crates/redis-store/src/spend_counters/mod.rs` 的 `SpendCounters` |

把鉴权塞进 Router，会让租户策略和供应商健康耦合；把 Provider 适配搬进 Rust，会把数百个供应商差异拖进内核；把缓存做成进程内单层，则会让多 worker 的冷却和预算各算各的。这里按“接入、准入、决策、执行、状态”切分，下一节的每个组件都沿这个边界展开。

## 核心组件逐一拆解

下文的组件名称与全景图保持一致。每个组件先给读图提示与结构图，再说明触发方式、失败边界与源码证据，并以可迁移的“设计与实践”小结收束。

### 子系统一：接入与准入

#### API 网关

下图是补全请求进入统一处理器的主路径。

```mermaid
flowchart TD
    accTitle: API 网关如何把一次补全请求交给统一处理器
    A([补全请求]):::entry --> B[鉴权依赖]:::core
    B --> C[统一处理器]:::core
    C --> D[前置钩子]:::core
    D --> E[路由分发]:::core
    E --> F{stream 为真}:::core
    F -->|是| G[SSE 响应]:::ok
    F -->|否| H[JSON 响应]:::ok
```

API 网关是协议的**薄路由**：负责把 HTTP 请求变成内部请求，把鉴权结果写进请求上下文，再交给统一处理器。它不选择部署，也不决定重试；这些属于路由内核。失败边界很清晰：鉴权失败在进入处理器前返回，请求体解析失败在读取阶段返回。鉴权依赖先于 handler 执行，失败时不会进入 `base_process_llm_request`；handler 只把身份字段写入 `metadata`，再交给统一处理器。统一处理器在 `pre_call_hook` 之后调用 `route_request`；非流式等待完整响应，流式返回生成器并保持 SSE 连接。请求级状态只存在于 `data` 与 logging 对象，不写共享存储。

::principle[入口只做协议转换与身份注入，路由决策留给内核]

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 非流式补全 | `POST /v1/chat/completions`，`stream` 为假 | 模型名、消息、可选元数据 | 返回 `ModelResponse` JSON；调用后置回调与计费 |
| 流式补全 | 同一路径，`stream` 为真 | 同上 | 返回 `StreamingResponse`；生成器持续输出 SSE |
| 路径指定模型 | `/openai/deployments/{model:path}/chat/completions` | 路径中的模型名 | 复用同一处理器，模型从路径补齐 |
| 鉴权失败 | 令牌无效、模型无权或预算不足 | Bearer 令牌与请求体 | 在 handler 前返回认证、权限或预算错误，不触达供应商 |

`litellm/proxy/proxy_server.py` 中的 `chat_completion` 是入口；下面保留注册、身份注入和统一处理器调用，省略了其余参数、部分元数据字段与异常分支。注释为讲解补充。

```python
# 路径：litellm/proxy/proxy_server.py
# 符号：chat_completion（节选）
@router.post("/v1/chat/completions", dependencies=[Depends(user_api_key_auth)])
async def chat_completion(
    request: Request,
    fastapi_response: Response,
    model: str | None = None,
    user_api_key_dict: UserAPIKeyAuth = Depends(user_api_key_auth),
):
    data = await read_request_body(request=request)
    if user_api_key_dict is not None:
        # 元数据必须是对象，后续处理器会继续往里写路由与审计字段
        if not isinstance(data.get("metadata"), dict):
            data["metadata"] = {}
        if user_api_key_dict.team_id is not None:
            data["metadata"]["user_api_key_team_id"] = user_api_key_dict.team_id
    base_llm_response_processor = ProxyBaseLLMRequestProcessing(data=data)
    # 统一处理器负责 pre-call、路由、流式包装与后置钩子
    result = await base_llm_response_processor.base_process_llm_request(
        request=request,
        fastapi_response=fastapi_response,
        user_api_key_dict=user_api_key_dict,
        route_type="acompletion",
        proxy_logging_obj=proxy_logging_obj,
        llm_router=llm_router,
        general_settings=general_settings,
        proxy_config=proxy_config,
        model=model,
    )
```

##### 设计与实践：API 网关

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 薄路由加统一处理器；鉴权用依赖注入前置，协议细节留在入口 |
| 不变量 | 未通过鉴权的请求不进入路由；流式与非流式共用同一套预处理 |
| 防止的故障 | 未鉴权请求进入路由；流式与非流式预处理分叉；鉴权结果未写入请求上下文 |
| 迁移实践 | 适用条件是多种协议入口；代价是统一处理器会变大；更简单的替代是每个路由独立处理；最小契约是入口只负责解析、身份注入和分发 |
| 边界测试 | 带无效密钥的流式请求应返回 401，且上游供应商调用计数为 0 |

#### 鉴权与预算

下图只展开公网与密钥两条准入路径。

```mermaid
flowchart TD
    accTitle: 密钥路径的鉴权与预算准入
    A([Bearer 令牌]):::entry --> B{认证计划}:::core
    B -->|公网| P[直接放行]:::ok
    B -->|密钥| C[缓存或数据库]:::store
    C --> D{模型与预算}:::core
    D -->|拒绝| X[准入拒绝]:::danger
    D -->|通过| E[写入预算预留]:::core
    E --> F([进入路由]):::ok
```

鉴权组件把 Bearer 令牌解析成 `UserAPIKeyAuth`，并决定这次请求能否调用目标模型、是否还有预算。它不关心部署是否健康，也不选择供应商。密钥先查内存与 Redis 缓存，未命中再查 PostgreSQL；预算检查通过后，组件把预留记录挂到身份对象上。自定义认证先于**认证计划**由主机执行；其余按固定顺序选择路径：公网路由、OAuth 内省、OAuth 代理、带操作员代码的 JWT、JWT、开放透传、密钥。密钥路径先查缓存，再查数据库，然后用 Rust 准入规则核对模型、预算和团队限制。通过后把预留挂到 `UserAPIKeyAuth.budget_reservation`，后续 handler 与成本回调共享这个引用；拒绝时不创建预留。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 虚拟密钥调用 | `Authorization: Bearer sk-...` | 令牌、路由、请求体中的模型 | 返回身份对象；通过时创建预算预留 |
| 缓存未命中 | 本地与 Redis 都没有密钥记录 | 令牌哈希 | 查 PostgreSQL 并回填缓存 |
| 预算或模型被拒 | 超额、模型不在允许列表、团队限制 | 身份与模型名 | 返回 429 或 403，不创建预留 |
| JWT 或 OAuth | 配置启用对应认证 | JWT、OIDC 配置 | 走独立认证计划；部分能力受许可证约束 |

`litellm/rust/crates/gateway-auth-core/src/plan/mod.rs` 的 `plan` 用 `Plan::VARIANTS` 顺序匹配，先命中的计划生效；许可证检查在匹配之后。注释为讲解补充。

```rust
// 路径：litellm/rust/crates/gateway-auth-core/src/plan/mod.rs
// 符号：Plan 与 plan（节选）
pub enum Plan {
    Public,
    OAuth2Introspection,
    OAuth2Proxy,
    JwtWithOperatorCode,
    Jwt,
    PassThroughOpen,
    Key,
}

pub fn plan(request: &Request<'_>, settings: &Settings) -> Result<Plan, PremiumRequired> {
    // 顺序即优先级，最后一个 Key 是兜底路径
    let plan = Plan::VARIANTS
        .iter()
        .copied()
        .find(|plan| plan.applies(request, settings))
        .unwrap_or(Plan::Key);
    // 先选路径，再判断该路径是否需要许可证
    match plan.license() {
        Some(feature) if !settings.premium => Err(feature),
        _ => Ok(plan),
    }
}
```

##### 设计与实践：鉴权与预算

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 认证计划是纯决策，缓存/数据库读取与预算预留由主机步骤完成 |
| 不变量 | 进入路由的请求已有身份；需要预算的请求已有预留；拒绝路径不产生上游调用 |
| 防止的故障 | 无效密钥或超预算请求触达供应商；预留未创建就进入调用；缓存命中绕过预算检查 |
| 迁移实践 | 适用条件是租户与预算并存；代价是缓存失效和多处计数；更简单是单次数据库校验；最小契约是身份对象只读传递，预留必须可结算 |
| 边界测试 | 密钥缓存失效后，下一次请求应回源数据库；若数据库也查不到，返回 401 且不创建预留 |

#### 设计与实践：接入与准入子系统

| 项目 | 内容 |
| --- | --- |
| 分工 | API 网关负责协议与请求生命周期，鉴权准入负责身份、模型权限和预算；两者都不选择部署 |
| 共同保证 | 进入路由的请求都有身份，需要预算的请求有预留；认证失败不会触发上游调用 |
| 设计理念 | 把“能不能调用”和“调用哪个部署”分开，便于审计、限流和独立演进 |
| 迁移实践 | 适用条件是网关需要多租户；代价是缓存一致性与预留清理；更简单是只做单次密钥校验；最小契约是准入结果不可变地传入下游 |
| 边界测试 | 取消一次已预留的请求后，预留应被结算并标记完成，下一次请求不应因旧预留被误拒 |

### 子系统二：路由与执行

#### 路由内核

下图是 Router 门面与 Rust 控制核心的类型关系。

```mermaid
classDiagram
    accTitle: Router 门面与 Rust 控制核心的类型关系
    class Router {
        +acompletion()
    }
    class RouterCore {
        <<protocol>>
        +call(op, request)
        +select(model)
        +apply(changes)
    }
    class RustCore {
        +drive(plan, request)
        +_run_steps()
    }
    class PythonHost {
        +invoke(op)
        +sleep(seconds)
    }
    class RouterConfig {
        <<dataclass>>
        +arguments
    }
    class RouterDynamicConfig {
        <<dataclass>>
        +num_retries
        +allowed_fails
        +fallbacks
    }
    class CooldownCache {
        +get_active_cooldowns()
        +get_min_cooldown()
    }
    Router ..> RouterCore : 委托
    RouterCore <|.. RustCore : 结构实现
    RustCore ..> PythonHost : 回调步骤
    RustCore ..> RouterConfig : 构建
    RustCore ..> RouterDynamicConfig : 读取设置
    RustCore ..> CooldownCache : 读写冷却
```

Router 是路由与执行的**控制内核**，负责“选谁”和“失败后怎么办”。它接收已准入的请求，按模型组选择部署，决定是否同组重试、是否跨组回退、是否给部署写冷却。它不直接调用供应商；所有需要 Python 对象或外部 IO 的动作，都变成主机步骤。`Router` 是薄门面，`RouterCore` 是运行时检查的 Protocol，`RustCore` 结构实现它；`PythonHost` 提供供应商调用与 sleep，缓存步骤由 `RustCore` 自己回答。`RouterConfig` 与 `RouterDynamicConfig` 都是冻结 dataclass，字段语义仍靠运行时校验：`build_router_config` 会拒绝把 `cooldown_time` 写成布尔值；`_run_steps` 也逐个校验 `step.kind`，未知步骤直接抛错。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 同组重试 | 首个部署返回 429、5xx 或超时，且还有重试预算 | `num_retries`、部署健康、请求参数 | 换同组部署重试；响应头记录尝试次数 |
| 跨组回退 | 同组重试耗尽，且配置了 `fallbacks` | `fallbacks`、失败类型、已尝试目标 | 换模型组；响应头记录回退次数 |
| 重试与回退耗尽 | 同组没有可用部署，且回退链已走完 | 最后一次失败 | 返回错误；已写入的冷却保留 |
| 冷却 | 失败比例或 `allowed_fails` 达到阈值 | 部署 ID、失败状态、`cooldown_time` | 写入带 TTL 的冷却记录，后续选择跳过该部署 |
| 负载选择 | 每次选部署 | 策略、`rpm`/`tpm`、权重、延迟 | 返回一个部署与尝试元数据 |

`litellm/router_rust/core.py` 的 `_run_steps` 是控制核心与主机之间的协议循环：核心返回步骤，主机执行后把结果交回。下面省略了回退授权、预路由、流恢复与错误处理分支，注释为讲解补充。

```python
# 路径：litellm/router_rust/core.py
# 符号：RustCore._run_steps（节选）
while True:
    step = call.next(outcome)
    driver.take_events(step.get("events"))
    match step["kind"]:
        case "attempt":
            outcome = await driver.attempt(step)
        case "sleep":
            await self._host.sleep(_sleep_seconds(step))
            outcome = None
        case "cache":
            outcome = await self._answer_cache(step)
        case "select":
            outcome = await driver.select(step)
        case "done" | "failed":
            return driver, step
```

##### 设计与实践：路由内核

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 把选择、重试、回退、冷却做成确定性内核，外部动作通过主机步骤注入 |
| 不变量 | 同组重试不跨组；回退只发生在同组失败之后；一次 attempt 只绑定一个部署 |
| 防止的故障 | 同组重试误跨组；冷却缺失导致持续打故障部署；重复回退到已尝试目标 |
| 迁移实践 | 适用条件是失败策略需要多入口复用；代价是步骤协议与序列化；更简单是单进程内重试循环；最小契约是内核不直接做 IO，主机不替内核做路由决定 |
| 边界测试 | 注入一个 429 后成功的假主机，应观察到两次 attempt、一次 sleep、一次 done，且没有重复回退 |

#### Provider 主机

下图是 Provider 主机执行一次 attempt 的边界。

```mermaid
flowchart TD
    accTitle: Provider 主机执行一次 attempt 的边界
    A([attempt 步骤]):::entry --> B[组装部署参数]:::core
    B --> C[host.invoke]:::core
    C --> D[模型供应商]:::external
    D --> E{首个内容块}:::core
    E -->|到达| F[返回流包装器]:::ok
    E -->|失败| G[返回失败事实]:::warn
    G --> H[[交给路由内核]]:::core
```

Provider 主机负责把内核选中的部署变成一次真实调用。它要把通用参数裁剪成该供应商接受的参数，对支持首块读取的聊天等流式响应等待首个可见内容，包装 Python 流对象，并把成功或失败事实交回内核。它不选择部署，也不决定重试。主机拿到的是已选定的单个部署，只负责把通用参数裁剪成该部署可接受的调用。流式调用会先读到首个可见内容或超时，再让 attempt 返回；首块之前的失败因此还能由内核重试，首块之后失败则由当前流承担，不再恢复。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 非流式 attempt | 内核下发 `attempt` 步骤，响应不是流 | 部署参数、请求参数 | 返回 `ModelResponse` 或异常；异常转为失败事实 |
| 流式 attempt | 请求 `stream` 为真，且流类型支持首块读取 | 同上 | 读到首个内容或首块超时后返回流包装器 |
| 首内容前失败 | 流在首个可见内容之前失败 | 失败异常、流来源 | 关闭旧流，把可分类失败事实交回内核 |
| 流式接管 | 首内容前失败且内核允许重试/回退 | 原请求、流来源、失败 | 关闭旧流，发起恢复调用，拼接新流 |
| 首内容后失败 | 客户端已收到内容 | 失败异常 | 不重试，报错或中断当前流 |

`litellm/router_rust/invoke/streaming.py` 的 `_aread_first_chunk` 在 attempt 内读取首块；它把首块之前的失败还原为供应商原始异常，交给内核决定重试或回退。注释为讲解补充。

```python
# 路径：litellm/router_rust/invoke/streaming.py
# 符号：_aread_first_chunk（节选）
async def _aread_first_chunk(stream, deadline=None, expired=None):
    timed = deadline is not None and expired is not None
    rest = (
        _until_first_output(stream.__aiter__(), deadline, _chat_chunk_is_output, expired)
        if deadline is not None and expired is not None
        else stream.__aiter__()
    )
    try:
        # 在 attempt 内把首个可见内容读出来，失败仍可被内核分类
        return await _aread_until(rest, _chat_chunk_is_output if timed else lambda _chunk: True)
    except MidStreamFallbackError as e:
        # 去掉路由包装，交回供应商原始错误供重试策略判断
        raise _mid_stream_retry_trigger(e) from e
```

##### 设计与实践：Provider 主机

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 主机只执行单个部署的调用，并负责首块读取与流包装 |
| 不变量 | 首内容前失败可交给内核恢复；首内容后失败不触发第二次供应商调用 |
| 防止的故障 | 首块前失败无法恢复；首块后重复输出；供应商差异泄漏进路由内核 |
| 迁移实践 | 适用条件是供应商差异大、流对象需要原生库；代价是 Python 对象跨边界；更简单是只支持单供应商；最小契约是主机返回可分类失败事实，且不修改路由选择 |
| 边界测试 | 假供应商先返回一个内容块再抛错，客户端应收到错误或连接中断，供应商调用次数保持 1 |

#### 设计与实践：路由与执行子系统

| 项目 | 内容 |
| --- | --- |
| 分工 | Rust 内核决定选谁、何时重试、是否冷却；Provider 主机决定怎么调用、怎么读首块、怎么翻译 |
| 共同保证 | 一次 attempt 只打一个部署；同组重试与跨组回退分层；首块提交前可恢复 |
| 设计理念 | 决策可测试、执行可适配；把不稳定因素留在可替换的主机 |
| 迁移实践 | 适用条件是同一套重试策略要服务多种供应商；代价是步骤协议和流包装复杂；更简单是纯 Python 循环；最小契约是内核不直接调用供应商，主机不决定回退 |
| 边界测试 | 同组唯一部署持续 429 且配置了回退，最终应由备用组返回；响应头出现 `x-litellm-attempted-fallbacks` |

### 子系统三：共享状态与计数

#### 双级缓存与计数

下图是双级缓存读取共享状态的路径。

```mermaid
flowchart TD
    accTitle: 双级缓存如何读取共享状态
    A([读取共享状态]):::entry --> B{内存命中}:::core
    B -->|是| C[返回本地值]:::ok
    B -->|否| D{Redis 可用}:::core
    D -->|是| E[(读取 Redis)]:::store
    E --> F[回填内存]:::core
    F --> C
    D -->|否| G[回退数据库或空]:::warn
```

共享状态组件为鉴权、路由和计费提供跨请求可见的数据。鉴权需要密钥缓存，路由需要冷却与用量计数，计费需要预算计数器。它采用“本地内存加 Redis”的**双级缓存**结构，PostgreSQL 只在缓存未命中或需要持久配置时读取。`DualCache` 先读内存，未命中再读 Redis，并把结果回填内存；Redis 异常被记录后返回内存值或 `None`，让调用方走数据库回退。预算与冷却计数不是普通缓存：它们用 TTL 和原子自增保存共享状态；`SpendCounters` 在 Redis 写入结果不确定时会主动失效该计数，避免把可能未落地的增量当成事实。

::warning[Redis 写失败时把未知结果当作成功会破坏预算上限]

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 密钥缓存读取 | 每次鉴权 | 令牌哈希 | 命中内存或 Redis；未命中回源数据库 |
| 冷却读写 | 失败达到阈值或选择部署 | 部署 ID、TTL | 写入带过期时间的冷却记录；选择时过滤 |
| 预算计数 | 预留、结算、取消 | 计数器键、金额、TTL | 原子自增；结果不确定时失效计数 |
| 本地降级 | Redis 不可用 | 读或写请求 | 读返回内存值或 `None`；写可能只落本地 |

`litellm/caching/dual_cache.py` 的 `get_cache` 展示了本地优先、Redis 回填与异常兜底；为便于阅读，省略了 `accept_entry` 校验与回填值校验。注释为讲解补充。

```python
# 路径：litellm/caching/dual_cache.py
# 符号：DualCache.get_cache（节选）
def get_cache(self, key, parent_otel_span=None, local_only=False, **kwargs):
    try:
        result = None
        if self.in_memory_cache is not None:
            in_memory_result = self.in_memory_cache.get_cache(key, **kwargs)
            if in_memory_result is not None:
                result = in_memory_result
        if result is None and self.redis_cache is not None and local_only is False:
            redis_result = self.redis_cache.get_cache(key, parent_otel_span=parent_otel_span)
            if redis_result is not None:
                # 把 Redis 结果回填内存，缩短下一次读取路径
                self.in_memory_cache.set_cache(key, redis_result, **self._backfill_kwargs(kwargs))
            result = redis_result
        return result
    except Exception as e:
        # 缓存失败不阻断请求，调用方会按 None 走数据库回退
        log_redis_failure(
            verbose_logger,
            logging.ERROR,
            "LiteLLM Cache: exception in get_cache",
            e,
            with_traceback=True,
        )
    return None
```

##### 设计与实践：双级缓存与计数

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 本地内存做低延迟读，Redis 做跨 worker 共享，数据库做最终回源 |
| 不变量 | 缓存异常不阻断读路径；预算计数写入失败时必须让结果可判定，不能把未知当成功 |
| 防止的故障 | 缓存故障拖垮请求；并发请求读到过期预算；TTL 到期后旧预留仍占额 |
| 迁移实践 | 适用条件是请求路径需要共享计数；代价是 TTL 与回填复杂度；更简单是单进程纯内存；最小契约是读失败可回退、写失败可失效 |
| 边界测试 | 强制 Redis 写预算计数失败且开启 fail-closed，请求应返回 503，且供应商调用计数为 0 |

#### 设计与实践：共享状态子系统

| 项目 | 内容 |
| --- | --- |
| 分工 | 鉴权用密钥缓存，路由用冷却与用量，计费用预算计数器；PostgreSQL 保存配置和密钥 |
| 共同保证 | Redis 正常时多 worker 看到同一份共享计数；故障时本地层降级；TTL 回收过期状态 |
| 设计理念 | 共享状态可以降级，但不能把降级包装成强一致；写失败要显式暴露 |
| 迁移实践 | 适用条件是单机多 worker 或多副本；代价是 Redis 依赖与序列化；更简单是单副本内存；最小契约是状态键有 TTL，写失败有明确后果 |
| 边界测试 | Redis 停止后，鉴权应回源数据库；预算预留写失败时，fail-closed 配置应拒绝请求而不是放行 |

## 核心运行链路

### 成功链路：流式补全

```mermaid
sequenceDiagram
    accTitle: 一次流式补全如何穿过接入、路由与主机
    box 调用方
        participant C as 客户端
    end
    box LiteLLM
        participant A as API 网关
        participant AU as 鉴权与预算
        participant R as 路由内核
        participant H as Provider 主机
    end
    participant S as Redis
    participant P as 模型供应商
    C->>A: POST chat completions
    A->>AU: 校验密钥与预算
    AU->>S: 读缓存并预留
    AU-->>A: 返回身份与预留
    A->>R: 提交已准入请求
    R->>R: 选择部署
    R->>H: attempt 步骤
    H->>P: 发起供应商调用
    P-->>H: 首个内容块
    H-->>R: 返回流包装器
    R-->>A: 返回最终流
    A-->>C: 返回 SSE 响应
    Note over H,S: 响应后收尾对账成本
```

这条路径的**提交点**是 `StreamingResponse` 写回首个内容块；之前的步骤都是同步等待或等待首块。首块返回后流继续输出，成本结算与日志在流结束或后台任务中收尾；预算预留由成本回调对账。

`litellm/proxy/common_request_processing.py` 的 `_process_llm_request` 把预处理后的请求交给 `route_request`，并把流式响应交给取消感知的等待路径。下面为节选与简化，注释为讲解补充。

```python
# 路径：litellm/proxy/common_request_processing.py
# 符号：_process_llm_request（节选）
llm_call = await route_request(
    data=self.data,
    route_type=route_type,
    llm_router=llm_router,
    user_model=user_model,
    user_api_key_dict=user_api_key_dict,
)
llm_call_task = asyncio.create_task(with_proxy_compaction_executor(llm_call, request))
tasks.append(llm_call_task)
llm_responses = asyncio.gather(*tasks)
# 流式请求在客户端断开时可以取消；普通请求等待完整响应
if (
    streams and route_type in ("acompletion", "aimage_edit", "agenerate_content_stream")
) or general_settings.get("cancel_on_disconnect", False):
    responses = await await_llm_call_cancelling_on_disconnect(request, llm_responses)
else:
    responses = await llm_responses
```

### 失败链路：429 后重试与回退

```mermaid
sequenceDiagram
    accTitle: 429 之后同组重试与跨组回退的分工
    participant C as 客户端
    participant A as API 网关
    participant R as 路由内核
    participant H as Provider 主机
    participant P1 as 部署甲
    participant P2 as 部署乙
    participant P3 as 备用部署
    participant S as Redis
    C->>A: POST chat completions
    A->>R: 提交请求
    R->>H: 尝试部署甲
    H->>P1: 请求
    P1-->>H: 返回 429
    H-->>R: 上报失败事实
    R->>S: 写入冷却与计数
    alt 同组可用
        R->>H: 重试同组部署
        H->>P2: 请求
        P2-->>H: 成功响应
    else 同组耗尽
        R->>H: 回退备用组
        H->>P3: 请求备用组
        P3-->>H: 成功响应
    end
    H-->>R: 返回响应
    R-->>A: 返回响应
    A-->>C: 返回 200
```

Provider 返回 429 后，主机只上报失败事实；内核根据 `num_retries`、组内健康部署、回退配置决定下一步，并写入冷却。同组重试优先，组内没有健康部署或重试耗尽后才跨组回退；响应头记录尝试次数。

`litellm/rust/crates/router-core/src/retry.rs` 的 `retry_step` 和 `Backoff::of` 把“是否重试”和“睡多久”分开。注释为讲解补充。

```rust
// 路径：litellm/rust/crates/router-core/src/retry.rs
// 符号：retry_step 与 Backoff::of（节选）
pub(crate) fn retry_step(state: RetryState<'_>) -> RetryStep {
    // 重试策略没有覆盖时，先问错误分类是否允许重试
    if !state.policy_applies && !should_retry(state.failure, state.context) {
        return RetryStep::Raise;
    }
    let backoff = Backoff::of(&state);
    // 预算耗尽时仍保留最后一次退避信息，供调用方决定是否回退
    if state.attempted >= state.budget {
        return RetryStep::Exhausted { backoff };
    }
    RetryStep::Retry { backoff }
}
impl Backoff {
    fn of(state: &RetryState<'_>) -> Self {
        // 同组还有其他健康部署时立即重试，避免把等待时间浪费在换部署上
        if state.context.all != 1 && state.context.healthy > 0 {
            return Self::Immediate;
        }
        // 供应商给出 retry-after 且不超过一分钟时，优先遵守
        if let Some(retry_after) = state.failure.retry_after
            && !retry_after.is_zero()
            && retry_after <= MAX_HONOURED_RETRY_AFTER {
            return Self::RetryAfter(retry_after);
        }
        let doubled = INITIAL_RETRY_DELAY * 2f64.powi(state.attempted as i32);
        Self::Exponential(doubled.max(state.floor.as_secs_f64()).min(MAX_RETRY_DELAY))
    }
}
```

这个设计的代价是内核必须理解错误分类与供应商差异；换来的是所有入口共享同一套重试语义。**冷却**把失败部署暂时移出候选集，但不会删除配置，TTL 到期后自动恢复。

### 流式失败：首块前后责任不同

```mermaid
sequenceDiagram
    accTitle: 首块前后失败分别由谁负责恢复
    participant C as 客户端
    participant A as API 网关
    participant R as 路由内核
    participant H as 流包装器
    participant P1 as 部署甲
    participant P2 as 部署乙
    C->>A: 发起流式请求
    A->>R: 提交请求
    R->>H: 建立 attempt 流
    H->>P1: 请求
    alt 首块前
        P1-->>H: 返回 429
        H->>R: 询问重试或回退策略
        R-->>H: 允许恢复
        H->>P2: 发起新请求
        P2-->>H: 返回首个内容块
        H-->>C: 转发内容
    else 已输出
        P1-->>H: 连接中断
        H-->>C: 报错或中断当前流
    end
```

首块前失败，主机尚未向客户端写字节，内核可重试或回退；首块后失败，包装器不再重试，只由当前流报错或中断。`has_generated_content` 是运行时布尔量，不是类型保证；一旦置真，恢复分支被关闭。

::warning[客户端已收到首个内容块后再次重试会造成重复输出]

`litellm/router_rust/invoke/streaming.py` 的 `_stream_commits_now` 和 `_anthropic_stream_should_decline_fallback` 共同界定提交点。注释为讲解补充。

```python
# 路径：litellm/router_rust/invoke/streaming.py
# 符号：_stream_commits_now 与 _anthropic_stream_should_decline_fallback（节选）
def _stream_commits_now(chunk, has_generated_content, buffered_chunk_count):
    from litellm.llms.anthropic.messages.native.streaming_iterator import is_anthropic_content_delta_chunk

    if has_generated_content:
        return False
    # 收到内容增量，或预内容缓冲达到上限，就视为已经提交
    return is_anthropic_content_delta_chunk(chunk) or buffered_chunk_count >= MAX_BUFFERED_PRE_CONTENT_ANTHROPIC_CHUNKS

def _anthropic_stream_should_decline_fallback(has_generated_content, error):
    # 已输出内容时不再回退；首块前错误也要看 is_pre_first_chunk
    return has_generated_content or not error.is_pre_first_chunk
```

### 取消链路：预算预留的收尾

```mermaid
sequenceDiagram
    accTitle: 客户端取消后预算预留如何收尾
    participant C as 客户端
    participant A as API 网关
    participant AU as 鉴权与预算
    participant R as 路由内核
    participant H as Provider 主机
    participant P as 模型供应商
    participant S as Redis
    C->>A: 发起请求
    A->>AU: 预留预算
    A->>R: 提交路由
    R->>H: attempt 步骤
    H->>P: 调用供应商
    C->>A: 断开连接
    A->>AU: 取消任务
    AU->>S: 按输入成本结算
    AU->>AU: 标记 finalized
```

客户端断开后，预留不能保持最坏成本，否则后续请求会被错误拒绝；取消路径用 `asyncio.shield` 执行对账，并按输入成本结算。`finalized` 防止成功回调与取消路径重复结算；即使对账失败，也会失效计数并标记完成。

::success[取消后的预留按输入成本结算并标记完成]

`litellm/proxy/spend_tracking/budget_reservation.py` 的 `release_budget_reservation_on_cancel` 体现了这条收尾规则。注释为讲解补充。

```python
# 路径：litellm/proxy/spend_tracking/budget_reservation.py
# 符号：release_budget_reservation_on_cancel（节选）
async def release_budget_reservation_on_cancel(budget_reservation):
    if not budget_reservation or budget_reservation.get("finalized") is True:
        return
    input_cost = budget_reservation.get("input_cost")
    incurred_cost = float(input_cost) if isinstance(input_cost, (int, float)) else 0.0
    try:
        # 即使当前任务正在取消，也把对账执行完
        await asyncio.shield(
            reconcile_budget_reservation(
                budget_reservation=budget_reservation,
                actual_cost=incurred_cost,
            )
        )
    except (asyncio.CancelledError, Exception):
        # 取消路径不向上抛错；由 finalized 防止成功回调重复结算
        pass
```

## 关键机制与设计取舍

以下机制的实现细节都来自仓库源码；关于职责边界的归纳属于设计推断，源码没有说明作者当时的决策动机，材料也没有给出性能数据。

### 机制：路由内核与主机步骤

读图目标：看清 Rust 内核与 Python 主机如何在不互相调用内部函数的情况下推进一次调用。

```mermaid
sequenceDiagram
    accTitle: 控制核心如何把步骤交给 Python 主机
    participant F as Router 门面
    participant R as Rust 内核
    participant H as Python 主机
    participant P as 模型供应商
    F->>R: 启动 drive
    R->>H: 返回 attempt 步骤
    H->>P: 发起供应商调用
    P-->>H: 返回响应或错误
    H-->>R: 交回结果
    R->>R: 计算下一步
    alt 需要重试
        R->>H: 返回 sleep 步骤
        H-->>R: 睡醒后继续
    else 需要回退
        R->>H: 返回 allow_fallback
    else 调用完成
        R->>H: 返回 done
    end
```

这条链路没有跨进程 RPC：Rust 内核在进程内通过 PyO3 暴露步骤，Python 主机执行供应商与 sleep 等宿主步骤，缓存步骤由 RustCore 自己回答，结果再交回内核。内核不直接持有 Python 流对象，主机也不替内核选择部署。代价是边界上要传递大量未类型化映射，语义靠运行时校验维持。

`litellm/proxy/auth/core.py` 的 `drive` 是同一模式在鉴权侧的体现：内核返回下一步，主机回答，异常交给内核决定是否放弃。注释为讲解补充。

```python
# 路径：litellm/proxy/auth/core.py
# 符号：drive（节选）
async def drive(call, host):
    failure = None
    step = call.resume()
    while not isinstance(step, RustAuthStep.Done):
        try:
            await answer(call, step, host)
        except Exception as error:
            failure = error
            # 认证前步骤的失败要保留，供外层按原异常返回
            if isinstance(step, PRE_AUTHENTICATION_STEPS):
                mark_authentication_failure(error)
            call.fail()
        try:
            step = call.resume()
        except RuntimeError:
            if failure is None:
                raise
            raise failure
    return step.outcome
```

这个**步骤协议**适合“决策逻辑复杂、执行依赖宿主能力”的系统。若步骤数量很少，直接在一个语言里实现更简单；一旦引入步骤协议，就要保证每个步骤可重入、结果可序列化、主机不越权做决策。

### 机制：重试、回退与冷却

读图目标：看清一个部署从可用到冷却、再自动恢复的状态边界。

```mermaid
stateDiagram-v2
    accTitle: 部署健康状态与冷却生命周期
    state "可用" as Healthy
    state "冷却中" as Cooling
    [*] --> Healthy
    Healthy --> Cooling: 达到阈值
    Cooling --> Healthy: TTL 到期
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| 可用 | 没有有效冷却记录 | 可被策略选中；失败会计数 | 记录成功或失败，继续重试 |
| 冷却中 | 失败比例或 `allowed_fails` 达到阈值 | 选择时跳过；记录带 TTL 写入 Redis | 改选同组其他部署，或回退 |
| 冷却到期 | `timestamp + cooldown_time` 已过期 | 自动恢复，没有半开探测状态 | 重新参与选择，继续记录结果 |

冷却规则由失败状态、部署配置和模型组形状共同决定：没有显式 `allowed_fails` 时，按本分钟失败比例、失败状态与是否单部署判断；写了阈值时按异常类型计数。

冷却时间先看部署 `model_info`、请求参数或 `litellm_params` 中的 `cooldown_time`，再看供应商的 `retry-after`，最后用 Router 默认值。

`litellm/rust/crates/router-core/src/health.rs` 的 `CooldownRule` 和 `cool_down_after` 把“规则”和“写入”分开。注释为讲解补充。

```rust
// 路径：litellm/rust/crates/router-core/src/health.rs
// 符号：CooldownRule 与 cool_down_after（节选）
pub(crate) enum CooldownRule {
    Never,
    Ratio { status: u16, single_deployment: bool },
    Counter { allowed: f64, suffix: Option<String>, ttl: Duration },
}
pub async fn cool_down_after(
    &self, settings: &Settings, deployment: &Deployment,
    shape: GroupShape, failure: &AttemptError, cooldown: Duration,
) -> Result<Option<Duration>, Error> {
    let cools = match cooldown_rule(settings, deployment, shape, failure, cooldown) {
        CooldownRule::Never => false,
        CooldownRule::Ratio { status, single_deployment } => {
            let outcomes = self.outcomes_this_minute(&deployment.id).await?;
            CooldownRule::ratio_cools(status, single_deployment, outcomes)
        }
        CooldownRule::Counter { allowed, suffix, ttl } => {
            let fails = self.cache.increment_allowed_fails(&deployment.id, suffix.as_deref(), ttl).await?;
            fails > allowed
        }
    };
    if !cools { return Ok(None); }
    // 批量调用使用独立冷却键，避免影响普通聊天流量
    let id = if shape.batch_calls_only { batch_cooldown_id(&deployment.id) } else { deployment.id.clone() };
    self.add_cooldown(&id, failure, cooldown).await?;
    Ok(Some(cooldown))
}
```

这个设计的代价是冷却判断依赖共享计数和当前分钟窗口，跨 worker 的计数必须原子更新。它避免了每个 worker 各自维护“健康”状态导致流量打向已故障部署；也接受一个事实：冷却到期后没有探测请求，部署会在下一次真实请求中直接接受检验。

### 机制：流式首块提交

读图目标：看清流式响应在什么时刻从“可恢复”变成“已提交”。

```mermaid
stateDiagram-v2
    accTitle: 流式响应从建立到提交的状态边界
    state "已连接" as Opened
    state "首块缓冲" as Buffering
    state "已提交" as Committed
    state "已完成" as Done
    state "错误终态" as Failed
    [*] --> Opened
    Opened --> Buffering: 等待首块
    Buffering --> Committed: 收到内容
    Buffering --> Failed: 首块前失败
    Buffering --> Opened: 重试或回退
    Committed --> Done: 流正常结束
    Committed --> Failed: 流中断
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已连接 | 供应商返回流对象 | 客户端尚未收到内容 | 读取首块，设置首块超时 |
| 首块缓冲 | 读到 ping、注释或空帧 | 可暂存，但有数量上限 | 继续等待可见内容 |
| 已提交 | 读到内容增量或达到缓冲上限 | 不再允许重试/回退 | 转发内容，进入正常流 |
| 已完成 | 流正常结束 | 记录最终用量与成本 | 触发结算与日志 |
| 错误终态 | 首块前或首块后失败 | 首块前可恢复；首块后不再重试 | 首块前交内核；首块后由当前流报错 |

**首块提交**把“传输层失败”与“内容层失败”分开：前者还可以换部署，后者再换会重复输出。内核的 `StreamPolicy` 只给出“是否允许重试/回退”，包装器用 `has_generated_content` 和缓冲上限执行提交判断。

`litellm/rust/crates/router-core/src/call/stream.rs` 的 `StreamPolicy` 是跨语言契约。注释为讲解补充。

```rust
// 路径：litellm/rust/crates/router-core/src/call/stream.rs
// 符号：StreamPolicy（节选）
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StreamPolicy {
    // Anthropic 消息流是否还能重试
    pub can_retry: bool,
    // 是否还能回退到其他模型组
    pub can_fall_back: bool,
    // 是否还有拒绝回退目标
    pub refusal_fallback: bool,
    // 上下文窗口回退是否还有目标
    pub context_window_fallback: bool,
    // 上下文窗口错误是否还能接管
    pub context_window_takeover: bool,
    // 重试预算，以及是否由重试策略决定
    pub retry_budget: Option<(u32, bool)>,
}
```

这个设计的收益是流式失败可恢复，代价是首块前要暂存事件、增加首字延迟，并限制预内容缓冲。对不需要回退的简单代理，可以直接把供应商流透传给客户端；一旦要支持回退，就必须保留首块提交点，并确保提交后不再发起第二次请求。

### 机制：预算预留与幂等结算

读图目标：看清一次预算预留从创建到结算或释放的完整生命周期。

```mermaid
stateDiagram-v2
    accTitle: 预算预留的生命周期与终态
    state "已预留" as Reserved
    state "调用中" as Active
    state "已结算" as Settled
    state "已释放" as Released
    state "取消结算" as Cancelled
    [*] --> Reserved
    Reserved --> Active: 发起上游调用
    Active --> Settled: 成功按实际成本
    Active --> Released: 失败释放为零
    Active --> Cancelled: 客户端取消
    Cancelled --> Settled: 按输入成本
    Settled --> [*]
    Released --> [*]
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已预留 | 鉴权通过且估算成本大于零 | 按最坏成本占用预算计数；启动 TTL 续租 | 发起上游调用，或失败时释放 |
| 调用中 | 请求已交给 Provider 主机 | 预留仍占用；成本回调可能尚未执行 | 成功结算、失败释放或取消结算 |
| 已结算 | 成功回调按实际成本对账 | 预留与真实花费的差额被调整；`finalized` 置真 | 不可再次结算 |
| 已释放 | 上游失败且没有可计费用量 | 预留归零；`finalized` 置真 | 不可再次结算 |
| 取消结算 | 客户端断开或任务取消 | 按输入成本结算，释放最坏输出部分 | 由 shield 保证执行完成 |

预留记录本身是请求级字典，包含计数器条目、`reserved_cost`、`input_cost`、`finalized` 与 `callback_bound`。成功回调、失败回调和取消路径都可能尝试结算，`finalized` 让后续调用变成无操作；租约续期在请求超过 Redis TTL 时刷新计数器，避免并发请求绕过预留。

`litellm/proxy/spend_tracking/native_budgets.py` 的 `reserve_native` 创建预留并挂到身份对象。注释为讲解补充。

```python
# 路径：litellm/proxy/spend_tracking/native_budgets.py
# 符号：reserve_native（节选）
async def reserve_native(plan, identity, window_resets, *, on_refusal=None):
    budgets = native_budgets()
    if budgets is None:
        return None
    record = coerce_record(BudgetPlan, plan)
    admission = _ADMISSION.validate_python(await budgets.reserve(record, await observed_counter_spend(record)))
    if isinstance(admission, _Refused):
        raise _refusal(admission, on_refusal)
    if isinstance(admission, _Skipped):
        return None
    reservation = {
        "reserved_cost": 0.0,
        "entries": [],
        "finalized": False,
        "callback_bound": False,
        "input_cost": 0.0,
        "input_tokens": None,
    }
    # 挂到身份对象后，handler 与成本回调共享同一个预留
    identity.budget_reservation = reservation
    held = _with_window_resets(admission.reservation, window_resets)
    write_budget_reservation(HookArgs(auth=identity), held)
    counter_keys = frozenset(
        key for key in map(_held_counter_key, _held_entries(reservation.get("entries") or ())) if key is not None
    )
    start_reservation_lease_renewal(budget_reservation=reservation, counter_keys=counter_keys)
    return reservation
```

这个设计的收益是把“并发超支”挡在上游调用之前，代价是每次请求多一次估算和计数写入，并需要处理取消、超时、成功回调之间的竞态。若业务按固定价或后付费结算，可以简化为调用后一次性扣费；只要要在调用前限制预算，就必须保留预留、对账和幂等终态。

::principle[预留按最坏成本占用，结算按实际成本对账]

## 实践建议与设计启示

### 最小接入与部署边界

```mermaid
flowchart TD
    accTitle: 单进程与组件化部署的运行边界
    C([OpenAI 客户端]):::entry -->|默认| P[proxy 进程]:::core
    subgraph Data[共享依赖]
        R[(Redis)]:::store
        DB[(PG 数据)]:::store
    end
    P --> R
    P --> DB
    P --> LLM[模型供应商]:::external
    subgraph Split[可选拆分]
        G[数据面]:::async
        B[管理面]:::async
        U[控制台]:::async
    end
    C -.->|拆分时| G
    G --> R
    U --> B
    B --> DB
```

默认情况下，一个 `proxy` 进程同时承担接入、鉴权、路由、Provider 适配和后台任务；需要独立扩缩容时，镜像可以拆成 `gateway` 数据面、`backend` 管理面和 `ui` 控制台。无论哪种形态，多副本都需要共享 Redis 与 PostgreSQL；单进程本地开发可以先用内存状态。

配置文件到运行组件的映射如下，三个顶层段落分别决定候选部署、失败策略和准入边界。

```text
config.yaml
├── model_list        -> Router 候选部署与健康计数
├── router_settings   -> 重试、回退、冷却阈值
└── general_settings  -> 主密钥、数据库与预算策略
```

最小配置把同组部署、备用组、重试与冷却放在一个文件里；`router_settings` 中的 `fallbacks` 按模型组映射，`cooldown_time` 和 `allowed_fails` 控制冷却阈值。

```yaml
model_list:
  - model_name: chat-primary
    litellm_params:
      model: openai/gpt-5-mini
      api_key: os.environ/OPENAI_API_KEY
  - model_name: chat-primary
    litellm_params:
      model: openai/gpt-5-mini
      api_key: os.environ/OPENAI_API_KEY_2
  - model_name: chat-backup
    litellm_params:
      model: anthropic/claude-haiku-4-5
      api_key: os.environ/ANTHROPIC_API_KEY
router_settings:
  num_retries: 1
  fallbacks: [{"chat-primary": ["chat-backup"]}]
  cooldown_time: 30
  allowed_fails: 2
general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
```

```mermaid
flowchart TD
  accTitle: 虚拟密钥的生成与使用流程
  N0["启动代理"]
  N1["主密钥"]
  N2["虚拟密钥"]
  N3["chat-primary"]
  N4["发起请求"]
  N0 -->|"启动后使用主密钥"| N1
  N1 -->|"生成虚拟密钥"| N2
  N2 -->|"仅允许 chat-primary"| N3
  N2 -->|"携带虚拟密钥"| N4
```

启动代理后，先用主密钥生成一个只允许 `chat-primary` 的虚拟密钥，再用它发起请求。

```bash
export LITELLM_MASTER_KEY="sk-$(openssl rand -hex 16)"
litellm --config config.yaml --port 4000
curl http://localhost:4000/key/generate \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"models":["chat-primary"]}'
```

把 `/key/generate` 返回的 `key` 赋给 `LITELLM_API_KEY`，即可执行系统全景中的 curl 示例。

### 选型与排障

```mermaid
flowchart TD
    accTitle: 部署形态选型决策
    A([需要密钥与回退]):::entry --> B{是否多 worker}:::core
    B -->|否| C[单进程加数据库]:::ok
    B -->|是| D{是否独立扩缩容}:::core
    D -->|否| E[多 worker 共享存储]:::ok
    D -->|是| F[拆分数据与管理]:::ok
    F --> G[共享存储]:::store
    C --> H[本地内存可接受]:::warn
```

选型先看是否需要虚拟密钥、预算和回退；如果只有单进程本地开发，本地内存与单文件配置足够。多 worker 时必须把密钥缓存、冷却和预算计数放到共享存储，否则各进程会看到不同的冷却与预算状态。

排障先看状态码，再看状态归属：401 多半在密钥与缓存，429 要区分预算不足和部署冷却，5xx 则看上游失败与回退是否发生。流中断要单独判断首块前后，不能只用状态码归类。

```mermaid
flowchart TD
    accTitle: 常见失败症状与下一步检查
    A([请求失败]):::entry --> B{状态码}:::core
    B -->|401| C[检查密钥与缓存]:::warn
    B -->|429| D[检查预算与冷却]:::warn
    B -->|5xx| E[检查上游与回退]:::warn
    C --> F[核对密钥缓存]:::core
    D --> G[核对预算与冷却]:::core
    E --> H[核对尝试头与日志]:::core
```

响应头里的 `x-litellm-attempted-retries`、`x-litellm-max-retries` 和 `x-litellm-attempted-fallbacks` 能帮助区分“重试过”与“回退过”。若流已经输出内容后中断，应检查 `has_generated_content` 对应的提交状态，而不是继续调大重试次数。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 多供应商错误语义不一致 | 决策内核与 Provider 主机分离 | 只有一两家供应商时可合并适配层 | 用假主机注入 429、超时和首块后失败，核对决策次数 |
| 多 worker 共享冷却与预算 | 共享计数加 TTL 加原子更新 | 单进程可换本地内存，但要保留写失败语义 | 两个并发请求争抢最后一个预算名额，只有一个成功 |
| 流式输出不能重复 | 首内容提交点之后禁止重试 | 非流式或不允许回退的代理可去掉暂存 | 首块后断开，供应商调用次数保持 1 |
| 预算不能在调用后才超支 | 预留、对账、幂等终态 | 固定价或后付费场景可简化为调用后扣费 | 取消与成功回调并发，预留只结算一次 |
| 多租户需要密钥和模型权限 | 认证计划与准入前置 | 内部可信网络可跳过认证，但保留身份对象 | 无效密钥请求不触达供应商，返回 401 |

## 参考来源

### 相关高星 GitHub 仓库

- [Portkey-AI/gateway](https://github.com/Portkey-AI/gateway)：另一套 AI Gateway 实现，可对照其路由、回退、守卫和虚拟密钥的设计取舍。
- [openai/openai-python](https://github.com/openai/openai-python)：OpenAI 兼容客户端，帮助理解 `/v1/chat/completions` 的请求与流式响应契约。

### 相关深度文章与官方资料

- [LiteLLM: Life of a Request](https://docs.litellm.ai/docs/proxy/architecture)：官方架构说明，概述鉴权、预算、路由、Provider 翻译和异步后置处理。
- [LiteLLM: Router - Load Balancing](https://docs.litellm.ai/docs/routing)：解释模型组、重试、回退、冷却与 Redis 共享状态的产品语义。
- [LiteLLM: Virtual Keys](https://docs.litellm.ai/docs/proxy/virtual_keys)：说明虚拟密钥、预算和模型访问控制的配置方式。
- [LiteLLM: Deploy](https://docs.litellm.ai/docs/proxy/deploy)：给出单进程与组件化部署、Helm 与 Terraform 的部署入口。
- [OpenAI Chat Completions API](https://platform.openai.com/docs/api-reference/chat/create)：本文所用 OpenAI 兼容请求与流式响应的官方接口参考。
- [Redis INCRBYFLOAT](https://redis.io/docs/latest/commands/incrbyfloat/)：预算计数原子自增与 TTL 语义的官方命令文档。
- [PyO3 User Guide](https://pyo3.rs/v0.29.2/)：理解 Rust 内核通过 PyO3 暴露给 Python 主机步骤的绑定方式。
