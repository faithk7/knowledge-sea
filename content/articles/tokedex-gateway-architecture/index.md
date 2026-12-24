---
slug: tokedex-gateway-architecture
title: Tokedex 源码导读：LLM 网关的路由、预算账本与流式提交边界
summary: 以 Tokedex v0.1.13 源码为底，拆解编译式路由目录、流式提交边界、预算闸门与幂等消费账本，并给出单机与多副本部署、接入和迁移建议。
topics:
- open-source
tags:
- architecture
- streaming
- runtime
- orchestration
- ai-gateway
language: zh
status: published
access: free
published_at: 2026-12-24T11:42:09Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/artificialanalysis/tokedex
  references: []
  generated_at: 2026-12-24T12:31:37.919Z
---

## 核心结论

- **两条边界**：接入层负责认证、请求体边界、编解码与预算准入，执行层负责编译后的目录、候选选择、尝试预算与流式投射；两层通过句柄和端口相接。
- **密封目录**：`CompiledPublicGroup` 与 `CompiledPublicModelGroup` 冻结，可执行候选、策略树和部署绑定放在私有 `WeakMap` 批准记录；结构伪造不能执行。
- **提交屏障**：公共输出事件或已持久化续写状态一旦出现，流式请求就不能再 fallback；取消与无可见输出的失败走不同路径。
- **预算三件套**：`LimitsGate` 准入、`SpendLedger` 本地视图、`SpendStore` 幂等写入；并发超支由在途槽有界限制，不是整额预占。
- **续写先预留**：`serveCompiled` 在开始上游工作前 `reserveWrite`；canonical 历史在编码前提交，native handle 在编码后提交。
- **观测旁路**：trace 记录失败不改变主响应；文本捕获要服务端与请求头双重 opt-in，默认只保留元数据。

## 背景

Tokedex 是 Artificial Analysis 开源的 MIT LLM 网关。仓库同时包含 TypeScript 网关与引擎、共享一致性向量的 Rust 与 Python SDK，以及部署和凭据文档。

本文示例用 Chat Completions 调用公开别名 `coding-fallback`，请求 `stream: true`、`max_tokens: 2048`。该别名不是原生模型，而是编译后的 ModelGroup，成员按客户端方言映射到候选 Group。

| 贯穿示例 | 设定 |
| --- | --- |
| 客户端 | Chat Completions，`stream: true` |
| 公开模型 | `coding-fallback`，由编译目录生成地址 |
| 请求 | user 消息 `fix the failing test`，`max_tokens: 2048` |
| 约束 | 公共输出前失败可换候选；可见输出后绝不跨模型拼接；月预算 50 美元；按请求查 usage 与成本 |

`PUT /control/compiled/model-groups/<id>` 保存草稿，`PATCH /control/compiled/addresses` 绑定可调用 ID。同格式模型在工具调用等语义上仍可能不兼容。

| Router 配置字段 | 在示例中的作用 |
| --- | --- |
| `strategy.reviewed.modelGroupStrategyId` | 官方示例使用按序策略 `model-group.ordered.v1`，版本 `2.0.0` |
| `members[].sourceGroupIds` | 按客户端方言把公开模型映射到候选 Group |
| `routing.maxRequestNativeAttempts` | 限制整请求的原生调用次数 |
| `routing.fallbackEligibleFailureClasses` | 列出可回退的失败类别，例如限流、提供方不可用、超时与传输错误 |

| 分析快照 | 值 |
| --- | --- |
| 仓库 | `artificialanalysis/tokedex`，MIT |
| 版本 | `v0.1.13`；最新提交 `4532d43cc52e55ccde493e216a463722601167b1` |
| 提交时间 | 2026-12-22，提交说明 `Export aa-router 0ad6e2c350db for v0.1.13 (#45)` |
| 正文对象 | TypeScript 网关、引擎、codec、预算与续写端口 |
| 一致性证据 | Rust 与 Python SDK 使用共享 conformance 向量；本文不展开其实现 |
| 外部材料 | 仓库内文档、官方站点、LiteLLM、Bifrost、agent-router、Solo 与 IETF 草案 |
| 核验边界 | 以固定提交源码和官方文档为准；未做性能基准；设计对照不当作 Tokedex 的实现证据 |

## 系统全景

先看组件边界，再看状态放在请求进程内还是进程外。

```mermaid
flowchart TD
    accTitle: 网关组件与外部边界
    Gateway([客户端请求入口]):::entry
    subgraph Edge[接入与协议]
        Codec[[方言编解码]]:::core
    end
    subgraph Exec[路由与执行]
        Engine[编译路由引擎]:::core
        Session[[会话预留与流式]]:::async
    end
    subgraph State[预算与状态]
        Gate[预算闸门]:::core
        Store[(状态后端)]:::store
    end
    Provider[(上游模型 API)]:::external
    Gateway --> Gate
    Gate --> Store
    Gateway --> Codec
    Codec --> Engine
    Engine --> Session
    Session --> Store
    Session --> Provider
```

接入层把任意方言转成规范请求，执行层只接受已编译、已批准的公开句柄；预算闸门在请求体进入昂贵解码之前就能拒绝，会话层再处理“何时预留续写容量、何时提交、何时释放”。上游模型的 transport、密钥解析与提供方具体请求格式都在引擎和绑定之后，不是网关 app 的职责。

| 组件 | 主要功能 | 子系统 | 输入与输出 | 状态归属 | 源码 |
| --- | --- | --- | --- | --- | --- |
| `CompiledGatewayApp` | 认证、限额准入、请求体限制、解码、模型授权、调用引擎、响应投射与审计 | 接入与协议 | HTTP 请求 → 响应或 typed error | 每请求 admission、价格快照与 trace 上下文 | `typescript/packages/gateway/src/compiled/app.ts` |
| `DialectBinding` 与 `Codec` | 固定客户端方言 grammar，wire → canonical → wire，输出保真报告 | 接入与协议 | wire body、headers → 规范请求与流事件 | 编解码期秘密引用；不持有业务状态 | `typescript/packages/engine/src/serving/dialect-bindings.ts`、`typescript/packages/codecs/src/openai-chat/codec.ts` |
| `CompiledGroupEngine` | 密封 ModelGroup 的策略选择、候选派发、尝试预算与失败回退 | 路由与执行 | 公开地址、规范请求、执行上下文 → 结果或流事件 | 每请求尝试预算；目录与策略只读 | `typescript/packages/engine/src/catalogue/compiled-groups.ts` |
| `CompiledServingSession` | 选择续写策略、预留写入、缓冲或流式响应、终态提交 | 路由与执行 | serving plan、provider 流 → 公开事件与回执 | 写入预留、续写记录、会话生命周期 | `typescript/packages/engine/src/serving/session.ts` |
| `AccessAuthority` | 从一致的 access snapshot 解析密钥、所有者、模型层与拒绝项 | 预算、权限与观测 | API key、请求 → `InferenceKeyAuth` 或拒绝 | 快照在网关内互换；密钥 verifier 可共享 | `typescript/packages/gateway/src/auth/access-types.ts`、`auth/authenticate.ts` |
| `LimitsGate`、`SpendLedger` | 准入检查、在途槽、速率桶、本地消费视图与持久结算 | 预算、权限与观测 | 限额主体、候选价格、结算条目 → 准入、健康与计数 | 在途槽与待写队列在进程内；账本可落盘或 Postgres | `typescript/packages/gateway/src/limits/gate.ts`、`limits/ledger.ts` |
| `Observability` | 请求 ID、会话归组、trace 事件与旁路导出 | 预算、权限与观测 | 请求与生命周期事件 → trace 记录 | 未完成请求在内存；trace 在 SQLite 或 Postgres | `typescript/packages/gateway/src/observability/request-context.ts`、`observability-recorder.ts` |

表的分界线按副作用归属划：协议形态归 codec，执行策略归 engine，预算与结算归 limits，续写归 continuation，trace 归旁路。更换存储后端或关闭观测，不必改协议转换与路由策略。

边界不是越多越好。下面这些合并会直接破坏一条可验证的约束。

| 若合并边界 | 直接后果 | 保留下来的隔离 |
| --- | --- | --- |
| 把预算检查放进引擎 | 引擎要在解析候选前读取提供方密钥、价格和租户预算，目录与网络 I/O 耦合 | 网关保持“先拒绝、后派发”，引擎只领取已批准计划 |
| 把流式回退放在网关外层 | 网关只看 HTTP 片段，无法知道引擎是否已持久化续写或已投射可见事件 | 提交屏障由最接近事件流的引擎持有 |
| 让观测记录器参与响应路径 | trace 写入失败会放大成用户可见错误，提示词与密钥更容易进入公共错误 | 观测只消费生命周期事件，不拥有响应 |
| 让编解码直接写数据库或账本 | 协议字段与持久化事务互相牵制，跨方言行为无法单测 | codec 只做确定性变换，存储由端口注入 |

再看状态归属。单机卷和共享后端的能力差异，决定了同一个镜像能否安全地开多个副本。

```mermaid
flowchart TD
    accTitle: 进程内状态与共享状态
    subgraph P[网关进程]
        Auth[认证与预算准入]:::core
        Engine[密封目录与尝试预算]:::core
        Mem[在途槽与待写队列]:::store
    end
    subgraph S[共享与卷状态]
        PG[(Postgres)]:::store
        Redis[(Redis)]:::store
        Vol[(本地卷与 SQLite)]:::store
    end
    subgraph X[外部]
        Model[(模型提供商)]:::external
    end
    Auth --> Engine
    Auth --> Mem
    Mem --> PG
    Mem --> Vol
    Engine --> Model
    Engine --> Redis
```

在途槽、待写结算与短期状态先在当前副本；配置、人员与密钥则需要跨副本一致。Redis 保存提供方 cooldown 与共享续写状态，不是可淘汰缓存，因此 Compose 强制 `appendonly yes` 与 `noeviction`。

| 状态对象 | 无 Postgres 与 Redis 的单机部署 | Postgres 与 Redis 双开 |
| --- | --- | --- |
| 配置、人员、API key、预算、消费与审计 | 本地卷文件 | Postgres；配置和账本成为共享权威 |
| trace | 本地 SQLite | Postgres |
| 提供方密钥 cooldown | 本副本内存 | Redis，跨副本共享 |
| Response continuation | 本副本内存 | Postgres 或 Redis；多副本时要保证共享 |
| 在途请求槽与待写队列 | 本进程内存；未写结算可落 spill 卷 | 在途槽仍按副本计数；待写队列写共享 store 或 spill 卷 |

因此官方建议：无 Postgres 或 Redis 时按单机运行；多副本要共享登录、密钥、预算、cooldown 与续写，必须同时启用两者，并让所有副本拿到同一份存储配置与凭据密钥。

## 核心组件逐一拆解

先看接口关系，再看每个组件如何把接口约束变成运行时行为。这里的图只画理解阻塞点所需的成员，不穷举内部方法。

### 接口与实现边界

读者需要先分清“公开的对象形状”和“可执行的私有记录”，因为 Tokedex 的安全设计正落在这条缝上。

```mermaid
classDiagram
    accTitle: 核心对象与端口依赖
    class CompiledGroupEngine {
        +resolve(...)
        +respondProjected(...)
        +streamProjected(...)
    }
    class CompiledPublicGroup {
        +configurationRevision
        +configurationContentDigest
        +deploymentIds
    }
    class CompiledPublicModelGroup {
        +modelGroupId
        +publicModelId
        +modelGroupStrategyId
        +candidateGroupIds
    }
    class CompiledServingSession {
        <<interface>>
        +respond(...)
        +stream(...)
        +close(...)
    }
    class ReservableResponseContinuationStore {
        <<interface>>
        +get(...)
        +reserveWrite(...)
    }
    class Admission {
        <<interface>>
        +model(...)
        +checkCandidates(...)
        +finish()
    }
    class SpendLedger {
        <<interface>>
        +spent(...)
        +settle(...)
        +health(...)
        +flush(...)
    }
    class SpendStore {
        <<interface>>
        +apply(...)
        +changedSince(...)
    }
    CompiledGroupEngine ..> CompiledPublicGroup
    CompiledGroupEngine ..> CompiledPublicModelGroup
    CompiledPublicModelGroup ..> CompiledPublicGroup : candidate
    CompiledServingSession ..> CompiledGroupEngine
    CompiledServingSession ..> ReservableResponseContinuationStore
    Admission ..> SpendLedger
    SpendLedger ..> SpendStore
```

`CompiledGroupEngine` 是执行入口，`CompiledPublicGroup` 与 `CompiledPublicModelGroup` 是它接受的公开句柄，`CompiledServingSession` 把一次已规划的调用包装成可缓冲或可流式的生命周期。右半边的 `Admission`、`SpendLedger` 与 `SpendStore` 则是预算路径的三个边界：准入接口面向请求，账本接口面向本地视图，存储接口面向持久化。

| 保证层 | 具体保证 | 真实位置 |
| --- | --- | --- |
| 类型层 | `CompiledServingSession` 只暴露 `respond`、`stream`、`close` 等方法；结果中的 model 是公开别名 | `engine/src/serving/session.ts`、`core/src/codec.ts` |
| 密封层 | 公开组构造时 `Object.freeze(this)`；批准记录只在私有 `WeakMap` 中 | `engine/src/catalogue/compiled-groups.ts` |
| 身份层 | HMAC 匹配前所有失败响应归一；密钥快照与预算快照同属一个 access snapshot | `gateway/src/auth/access-types.ts`、`auth/authenticate.ts` |
| 执行层 | 尝试预算同时检查当前组、父组和整请求原生调用上限；`pinned` 请求不进入 fallback | `compiled-groups.ts` 的 `RequestAttemptBudget` 与 `#fallbacks` |
| 存储层 | 续写写入由 `reserveWrite` 产生带所有者的预留；结算按 `settlementId` 幂等 | `engine/src/continuation/response-store.ts`、`adapter-postgres/src/spend-store.ts` |

### 子系统：接入与协议层

这一层的共同目标是把“一个外部 HTTP 请求”变成一个可安全拒绝、可审计、可派发的规范请求。它既要尽量早地拒绝，也要在解码后重新核对模型和价格。

#### 组件：CompiledGatewayApp

读图目标：看清预算是如何在请求体被读入之前先做一次闸门检查，又在模型确定后做第二次检查。

```mermaid
flowchart TD
    accTitle: 推理请求在网关中的检查顺序
    A([请求到达]):::entry --> B[认证并取限额]:::core
    B --> C{预算允许}:::core
    C -->|否| X[返回拒绝错误]:::danger
    C -->|是| D[读取并解码]:::core
    D --> E[授权模型并预算]:::core
    E --> F[[调用引擎]]:::core
    F --> G([投射与结算]):::ok
```

`createCompiledGatewayApp` 先完成认证，再在读取 body 前调用 `limits.admit`；只有在 body 被解码、模型路由确定之后，才追加 `admission.model(...)` 和 `admission.checkCandidates(...)`。因此预算耗尽可以在解析大请求体之前拒绝，而模型级预算和候选价格预检必须等模型 ID 明确后才能执行。

```ts
// typescript/packages/gateway/src/compiled/app.ts · 推理请求主路径（节选）
const authenticated = authenticate(authorization, auth, inputs.authEnv, access);
principal = authenticated;
// 预算与速率限制在读取请求体之前检查；计数路由不消耗预算
if (limits !== undefined && authenticated.kind === 'inference') {
  admission = limits.admit(authenticated, {
    requestId,
    ...(counted === undefined ? {} : { spendsNothing: true }),
    prices,
  });
}
// ...
enforceBodyLimit(context.req.header('content-length'), inputs.maxRequestBytes);
const read = await readJsonBody(context.req.raw, inputs.maxRequestBytes);
if (read === undefined) throw new RequestBodyTooLargeError(inputs.maxRequestBytes);
const bodyBytes = read.bytes.byteLength;
const body = admitDefaultCompiledRouterMetadata(read.value);
const decoded = decodeCompiledRequest(binding, body, ingress, context.req.raw.headers, {
  countTokens: counted !== undefined,
});
// ...
if (admission !== undefined && limits !== undefined && counted === undefined) {
  admission.model(address.publicModelId);
  const estimate = requestEstimate(limits, originalRequest, bodyBytes);
  admission.checkCandidates([...routePrices, ...fallbackPrices], estimate);
}
```

| 失败阶段 | 典型结果 | 客户端处理 | 上游是否被调用 |
| --- | --- | --- | --- |
| 认证与密钥状态 | 未匹配密钥的 401；匹配后 key 状态拒绝的 403 | 检查 key 状态与模型授权；不要在未知 key 错误中泄露状态 | 否 |
| 请求体读取前 | 预算耗尽 `402 budget_exceeded`、账本不可用 503、槽或速率拒绝 429 | 402 不重试到期；429 按 `retry-after`；503 退避 | 否 |
| 请求体与解码 | 413 超限；语法或规范校验失败；严格保真 422 | 修改请求体或字段，不要把 422 当网络错误 | 否 |
| 模型与候选检查 | 模型未授权 403；未知价格 `403 price_unavailable`；软预检 402 | 补齐价格或去掉预算绑定，再重试 | 否 |
| 引擎执行 | 可回退失败可能在预算内换候选；已提交失败只返回终止错误 | 仅在未提交时依赖网关 fallback；已收到可见文本后不要以为可续接另一个模型 | 可能是零次或多次 |

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 入口按“认证 → 预算闸门 → 解码 → 模型授权 → 派发”排序；未授权或预算拒绝的请求在上游调用前终止。 |
| 防止的具体故障 | 越级访问模型、超预算调用、超大请求体占用解析内存、未知价格路由静默产生不可审计花费。 |
| 可迁移实践及适用条件 | 在昂贵解码和上游调用前做可撤销准入；前提是身份与预算视图能在请求入口同步或近同步读取。 |
| 代价 | 准入被拆成前后两次检查，分支与测试面变大；更简单的替代是只在解码后检查预算，但会读入本可提前拒绝的请求体。 |
| 更简单的替代 | 单一提供方、无模型预算的内部服务可以只保留认证与 body cap，不必维护两段准入。 |
| 最小实现契约 | `admit` 在读取 body 前调用；`model` 在模型确定后、首次尝试前调用；`finish` 在成功、错误与取消路径恰好调用一次。 |
| 边界测试及预期 | 预算耗尽时断言不读取 body、不调用上游且为 402；解码失败时断言 admission 被 finish 且没有提供方请求。 |

::principle[认证证明请求属于哪个主体，预算闸门证明当前视图允许它进入；模型确定后的授权与候选价格预检不能省略，因为模型、工具和最大输出都会改变风险。拒绝必须发生在任何提供方请求之前。]

#### 组件：DialectBinding 与 Codec

读图目标：看清客户端 wire 与规范中间表示之间不是简单字段搬运，而是带严格校验和保真决策的变换。

```mermaid
flowchart TD
    accTitle: 方言解码与响应投射
    A[/客户端请求体/]:::entry --> B[方言解码]:::core
    B --> C{严格保真校验}:::core
    C -->|不支持| X[拒绝并报告]:::danger
    C -->|通过| D[规范请求]:::core
    D --> E[[引擎执行]]:::core
    E --> F[响应编码]:::core
    F --> G([公开响应]):::ok
```

`DialectBinding` 固定 `clientDialectId`、投影契约、路由 grammar 与 codec；`CompiledPublicCodec` 的 `decode` 把 body 读成 `CanonicalResponseRequest`，`encode` 把结果写回客户端方言。核心 codec 只认识 IR，不知道预算、租约或租户。**秘密保管**在解码入口建立：`createInvocationSecretRegistry()` 把凭据替换成引用，`redact` 与 `sanitizeError` 供响应、审计与异常路径清洗，`dispose` 在完成后清空，使 canonical IR、trace 与 codec 都不必接触调用方秘密。

```ts
// typescript/packages/engine/src/serving/decode-request.ts · DecodedCompiledRequest
/**
 * 一次调用的解码结果；秘密值不进入规范请求。
 */
export interface DecodedCompiledRequest {
  readonly request: CanonicalResponseRequest;
  readonly secrets: InvocationSecretRegistry;
  /** 安全的请求捕获；含凭据时与调用方输入分离。 */
  readonly redactedBody: unknown;
  /** 当前调用期间清洗原生捕获。 */
  redact(value: unknown): unknown;
  /** 保留类型化错误，同时移除提供方回显的凭据。 */
  sanitizeError(error: unknown): unknown;
  /** 失败、完成或取消后释放本次调用。 */
  dispose(): void;
}
```

| 边界问题 | 机制 | 证据位置 |
| --- | --- | --- |
| 同一模型在不同客户端 API 下字段语义不同 | 每种 dialect 有独立 grammar 与 codec；model 输出使用公开别名 | `engine/src/serving/dialect-bindings.ts`、`core/src/codec.ts` |
| 提供方或客户端回显 key、token | 秘密引用注册表，错误先 sanitize 再 dispose | `engine/src/serving/decode-request.ts` |
| 协议降级被静默吞掉 | strict fidelity 在请求前拒绝；流式报告记录降级 | `gateway/src/compiled/app.ts` 的 `FidelityError` 路径、core 的 fidelity report |
| 转换后行为无法证明等价 | 不承诺任意字段无损，只对支持的字段与策略给报告 | `codecs/src/openai-chat/codec.ts` 与共享 conformance 向量 |

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | wire → canonical → wire 是确定性边界；秘密只以引用进入 codec，不进入规范请求；保真决策必须可报告。 |
| 防止的具体故障 | 协议字段语义漂移、提供方回显密钥、严格模式下静默删除字段、不同 SDK 看到不同的模型别名。 |
| 可迁移实践及适用条件 | 用规范 IR 加每协议 codec 承接跨协议路由与审计；适用于客户端坚持使用原生 SDK、运营方又要统一治理的场景。 |
| 代价 | IR、codec 与保真测试矩阵都要维护；更简单的替代是只做同协议透传，不做跨协议转换。 |
| 更简单的替代 | 单提供方、单客户端协议时，直接转发原始 JSON 并只加认证和限额即可。 |
| 最小实现契约 | `decode` 要么返回规范请求，要么抛出 typed refusal；`encode` 只接受公开模型别名；fidelity report 必须而不是可选地随响应或回执返回。 |
| 边界测试及预期 | 输入带 `api_key` 时，规范化请求与错误回显均不含原值；严格保真不支持的字段返回 422，而不是静默删除。 |

::principle[方言绑定把字段语义固定在 codec 里，规范请求才是执行层接受的合同；秘密值以引用穿过 codec，保真损失要么在请求前拒绝，要么在响应中报告，不能靠静默删除维持兼容。]

### 设计与实践：接入与协议层

| 维度 | 跨组件结论 |
| --- | --- |
| 核心设计与不变量 | 接入层把拒绝前移，并且所有拒绝都使用 typed error；解码后必须重新核对模型与价格，不能因为认证通过就信任请求体。 |
| 防止的具体故障 | 未认证请求占用解码资源、超大 body 绕过限额、模型授权与预算检查错位、密钥经错误信息泄露。 |
| 可迁移实践及适用条件 | 将“请求边界校验”“协议变换”“语义授权”分成可独立测试的三步；适用于有计量与多提供方调用的网关。 |
| 代价 | 多阶段错误映射和保真报告增加实现量；更简单的替代是只在入口做认证与总配额，不做逐模型价格预检。 |
| 更简单的替代 | 内部小团队只用一家模型时，可把鉴权、限流和协议直接耦合在一个代理处理器里。 |
| 最小实现契约 | 预算闸门在 body 前；模型预算在模型确定后；解码器不写持久状态；错误响应不包含秘密或另一个主体的预算余额。 |
| 边界测试及预期 | 同一请求先认证失败得 401、再以合法 key 重放；预算耗尽得 402 且上游调用数为零；body 超限得 413。 |

```mermaid
flowchart TD
  accTitle: 接入层如何避免延迟拒绝
  N0["接入层"]
  N1["低成本拒绝"]
  N2["昂贵解码"]
  N3["模型与价格校验"]
  N4["拒绝"]
  N5["提供方"]
  N0 -->|"先做"| N1
  N1 -->|"通过"| N2
  N1 -->|"直接拒绝"| N4
  N2 -->|"通过"| N3
  N2 -->|"拒绝"| N4
  N3 -->|"不通过"| N4
  N3 -->|"派发"| N5
```

::success[接入层的迁移原则是：先做低成本拒绝，再做昂贵解码，最后用模型与价格校验决定是否派发；任何一步都不能把拒绝推迟到提供方之后。]

### 子系统：路由与执行层

这一层回答两个问题：候选怎么选、什么时候才能承认一次尝试已经“对外发生”。前者由编译后的 ModelGroup 和尝试预算决定，后者由会话的提交屏障决定。

#### 组件：CompiledGroupEngine

读图目标：看清一次模型组调用如何在有限预算内选择候选，并在失败类别允许时继续移动。

```mermaid
flowchart TD
    accTitle: 模型组的尝试与回退循环
    A([已选模型组]):::entry --> B[[读取密封计划]]:::core
    B --> C{尝试预算允许}:::core
    C -->|否| X[返回最后错误]:::danger
    C -->|是| D[派发候选]:::core
    D --> E{调用结果}:::core
    E -->|成功| G([返回响应]):::ok
    E -->|可回退| F[记录并换候选]:::warn
    E -->|不可回退| X
    F --> C
```

源码把请求的尝试上限挂在根路由上：`maxRequestNativeAttempts` 优先，否则使用 `totalNativeAttemptCeiling`。根预算与嵌套组共享父子链，`chargeBudget` 会逐级累加；成员组自己的上限不能绕开整个请求的上限。回退也不是“所有错误都重试”：`fallbackRules` 按失败类别匹配，预算耗尽会停下，未知或禁用的 fallback 抛 `CompiledGroupError`；无法派发或 key 用尽时可跳过，源码注释说这种跳过不消耗尝试。

```ts
// typescript/packages/engine/src/catalogue/compiled-groups.ts · RequestAttemptBudget（节选）
interface RequestAttemptBudget {
  readonly maximum: number;
  used: number;
  readonly parent?: RequestAttemptBudget;
}

// 预算耗尽要同时看本层、所有父层；根预算还要看整请求的原生调用硬顶
function budgetExhausted(budget: RequestAttemptBudget): boolean {
  return budget.used >= budget.maximum || (budget.parent !== undefined && budgetExhausted(budget.parent))
    || (budget.parent === undefined && nativeCalls(budget) >= MAX_NATIVE_CALLS_PER_REQUEST);
}

function chargeBudget(budget: RequestAttemptBudget): void {
  budget.used += 1;
  if (budget.parent !== undefined) chargeBudget(budget.parent);
}
```

| 失败或状态 | 是否继续移动 | 约束 | 证据 |
| --- | --- | --- | --- |
| 失败类别不在 `fallbackRules` 中 | 否 | 只把当前最后错误交还调用方 | `#fallbacks` 查找 `failureClassId` |
| 尝试预算或原生调用硬顶耗尽 | 否 | 在进入下一个 Group 前停止 | `budgetExhausted` 与 `#fallbacks` 的循环检查 |
| fallback 的 Group 无法派发或 key 已用尽 | 跳过，不消耗尝试 | 这类组不会被当作已服务 | `#fallbackWalk` 的可达性与 key 检查 |
| fallback 图出现环 | 否 | 抛 `CompiledGroupError` | `visiting` 集合检测 |
| 请求被 `pinned` 到某个执行组 | 否 | `pinned` 会直接让 fallback 返回 | `#fallbacks` 的首个判断 |

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 执行只接受编译后的批准记录；尝试预算覆盖每层组与整请求原生调用；fallback 只能沿明示失败类别移动。 |
| 防止的具体故障 | 配置中途变化导致请求跨版本执行、伪造句柄取得提供方权限、fallback 环或无限重试、嵌套组预算互相绕开。 |
| 可迁移实践及适用条件 | 将路由策略编译成只读计划，并用请求级预算限制扇出；适用于多提供方、多候选且有明确失败分类的调用。 |
| 代价 | 编译校验与新版本审阅的成本；更简单的替代是请求时读取一份 JSON 并只做一次候选选择，代价是中途变化与回退上限更脆弱。 |
| 更简单的替代 | 只需单提供方重试时，让客户端或一个简单重试循环处理即可，不必引入候选 Group 与 attempt budget。 |
| 最小实现契约 | 引擎只领取已批准计划；任何尝试先扣预算；回退前后都检查预算与环路；失败类别未命中就停止。 |
| 边界测试及预期 | 允许多次尝试且三个候选都失败时，提供方调用数不超过预算；构造 fallback 环必须抛错；伪造的 ModelGroup 必须无法进入执行。 |

::principle[编译目录决定可以选谁，尝试预算决定还能试几次；回退规则按失败类别移动，却始终不能绕过整请求上限，配置变化也不会改变进行中的请求。]

#### 组件：CompiledServingSession

读图目标：看清“续写”不是一个响应后的可选动作，而是在开始上游工作前就必须拿到写入容量，并在终态前提交的协议。

```mermaid
flowchart TD
    accTitle: 会话续写与写入容量预留
    A([会话请求]):::entry --> B{请求 store 续写}:::core
    B -->|否| E[无持久化执行]:::core
    B -->|是| C[(预留写入容量)]:::store
    C --> D{续写策略}:::core
    D -->|历史| F[规范化历史]:::core
    D -->|句柄| G[提供方句柄]:::core
    F --> H([提交后响应]):::ok
    G --> H
    E --> H
```

`serveCompiled` 在打开会话时选择 continuation，必要时按 `previousResponseId` 读取旧记录，并立即 `reserveWrite`。这个顺序把“store 不可用”和“容量已满”暴露在 host 开始输出之前。canonical 历史在编码前提交，body 才能引用已存 turn；native 句柄要等 provider response id，缺 handle 就不能先公开输出；终态前若尚未持久化，先 `persist`，再发送 `response.completed` 或 `incomplete`。

::success[先预留、后执行；先提交、后发出终态；任何退出路径都释放容量。]

```ts
// typescript/packages/engine/src/continuation/response-store.ts · 写入预留（节选，英文注释已译为中文）
export interface ResponseContinuationWriteReservation {
  commit(record: StoredResponseContinuation): Promise<void>;
  /** 交还预留容量；提交之后或重复释放都应当是空操作。 */
  release(): Promise<void>;
}
export interface ReservableResponseContinuationStore extends ResponseContinuationStore {
  reserveWrite(request: ResponseContinuationWriteRequest): Promise<ResponseContinuationWriteReservation>;
}
export interface ResponseContinuationWriteRequest {
  readonly ownerKey: string;
  /** 从预留到提交、释放或过期期间占用的最大字节数。 */
  readonly maximumBytes: number;
  readonly expiresAt: number;
}
```

| 路径 | 预留与提交时点 | 公开输出前的条件 | 取消或失败时 |
| --- | --- | --- | --- |
| canonical history | 开始前预留；编码响应前提交 | 记录可被 owner 读回 | `close` 释放未提交预留 |
| native provider handle | 开始前预留；拿到 provider response id 后提交 | 没有 handle 不得先公开输出 | 终态前未提交则拒绝；释放预留 |
| 无 store | 不预留 | 不提供 `previous_response_id` 或 `store: true` 的续写 | 只维持当前调用生命周期 |
| store 容量不足或宕机 | 在读取 body 之后、上游之前失败 | 返回 `continuation_unavailable` 或容量拒绝 | 不产生可见输出 |

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 续写容量必须早于上游工作预留；每个终态与可见事件之间遵守“先提交、后发送”；`finally` 释放未提交容量。 |
| 防止的具体故障 | 储存在输出后才失败、续写记录丢失、两个并发执行覆盖同一 response、客户端取消后容量泄漏。 |
| 可迁移实践及适用条件 | 对可恢复的长任务，先取得写入槽再开始昂贵工作；适用于响应需要落库、重新读取或跨副本恢复的场景。 |
| 代价 | 首字节前多一次存储往返，预留 TTL 需要与上游超时协调；更简单的替代是关闭 provider 侧续写或在完成后异步落库。 |
| 更简单的替代 | 只做一次性问答时可以完全不用 continuation；若只做后台审计，则可在流结束后记录，不要向客户端承诺可续写。 |
| 最小实现契约 | `reserveWrite` 接受 owner、最大字节与过期时间；`commit` 只能写一次；`release` 幂等；取消、超时、终端失败都要走清理路径。 |
| 边界测试及预期 | 存储满时在首字节前失败并释放；提前停止读取会取消上游并释放预留；终态前提交后，下一个会话可按 response ID 续读。 |

```mermaid
flowchart TD
  accTitle: 续写如何保证可回滚
  N0["续写"]
  N1["预留写入容量"]
  N2["上游工作"]
  N3["提交记录"]
  N4["公开终态"]
  N5["取消、超时与错误路径"]
  N6["释放容量"]
  N7["流式输出无法回滚"]
  N0 -->|"执行前承诺"| N1
  N1 -->|"预留后"| N2
  N2 -->|"上游完成后"| N3
  N3 -->|"终态前提交"| N4
  N1 -->|"未提交时"| N5
  N2 -->|"取消或异常"| N5
  N5 -->|"释放容量"| N6
  N5 -->|"未释放"| N7
```

::warning[续写是执行前的资源承诺：先预留写入容量，再开始上游工作；记录必须在公开终态前提交，未提交容量在取消、超时与错误路径都要释放，否则流式输出无法回滚。]

### 设计与实践：路由与执行层

| 维度 | 跨组件结论 |
| --- | --- |
| 核心设计与不变量 | 编译期授权与运行期尝试预算是两层：不是“有句柄就能无限尝试”，也不是“尝试不记账”；流式提交把执行失败划分为可回退与不可回退。 |
| 防止的具体故障 | 配置漂移、回退风暴、重复计费、部分输出之后混入另一个模型、取消后悬挂预留。 |
| 可迁移实践及适用条件 | 用不可变计划加每请求预算限制扇出，并把对外可见输出当作提交点；适用于长任务、流式响应与付费外部调用。 |
| 代价 | 需要维护计划版本、回执与每请求状态；更简单的替代是禁止 fallback，失败后让客户端重试，但首字前失败也会变成用户可见失败。 |
| 更简单的替代 | 只允许一个候选、无续写时，可用一个简单 try/catch；代价是可用性下降、不能透明续写。 |
| 最小实现契约 | 请求预算可向下继承；已提交后不得再切换候选；只有未提交且属于允许失败类别的错误能触发回退；所有退出路径释放容量。 |
| 边界测试及预期 | 公共输出前断流可切换且只调用第二个提供方；公共输出后断流只调用一个提供方并返回单个终止错误；取消不触发重试。 |

::principle[执行层把不可变路由与可变请求状态分开；公共输出是流式回退的硬边界，失败分类、尝试预算与续写提交都必须围绕这个边界设计。]

### 子系统：预算、权限与观测层

这一层把三个容易混淆的问题拆开：谁可以使用这个模型、这次调用还能不能花钱、这次调用留下了什么可审计记录。网关的准入失败、账本失败和观测失败必须有不同的影响范围。

#### 组件：AccessAuthority

读图目标：看清认证在哪些条件成立后才会把一个请求交给预算准入，以及为什么“没有列在模型层里”不等于“不限制”。

```mermaid
flowchart TD
    accTitle: 密钥验证与模型范围检查
    A[/Bearer 密钥/]:::entry --> B[查找密钥版本]:::core
    B --> C{HMAC匹配}:::core
    C -->|失败| X[统一401拒绝]:::danger
    C -->|通过| D[读取访问快照]:::core
    D --> E{模型层允许}:::core
    E -->|否| X
    E -->|是| F{拒绝项与提供方}:::core
    F -->|否| X
    F -->|是| G([进入预算准入]):::ok
```

`authenticate` 从 `AccessAuthority.current()` 获取一个快照，返回 `InferenceKeyAuth`：包括 key 的 generation、模型层、被拒模型与提供方、速率规则，以及 `LimitSubject`。`LimitSubject` 是预算主体的指针，不是模型选择结果；Access 只解决“谁”。`GrantScope` 空列表匹配 nothing，各维度按 AND；`ModelLayers` 无 layer 表示显式 All models，存在空 layer 则全部拒绝；被隐藏模型由 `DeniedModels` 扣除，提供方受另外两类拒绝项限制。

```ts
// typescript/packages/gateway/src/auth/access-types.ts · GrantScope 与模型层（节选）
export interface GrantScope {
  readonly workspaceIds?: readonly string[];
  readonly userIds?: readonly string[];
  readonly self?: true;
}
export const MAX_MODEL_LAYERS = 4;
/** 没有任何层表示显式 All models；存在空层则拒绝所有模型。 */
export type ModelLayers = readonly (readonly string[])[];
export function modelLayersAdmit(layers: ModelLayers, requestedModel: string): boolean {
  return layers.every((layer) => layerSet(layer).has(requestedModel));
}
```

| 字段或规则 | 作用 | 误用风险 | 源码 |
| --- | --- | --- | --- |
| `modelLayers` | 每次检查逐层求交 | 把空层当作全量放行会扩大权限 | `access-types.ts` 的 `modelLayersAdmit` |
| `deniedModels` | 对工作区隐藏某些公开模型 | 忽略拒绝项会绕过组织策略 | `modelDenied` |
| `providerConfinement` | 将 key 限制到可用的提供方 | 只检查模型、不检查候选提供方会越界 | `InferenceKeyAuth` 与候选过滤 |
| `limitSubject` | 把预算挂到 key、user、workspace 或组织范围 | 用显示名或自由标签代替 principal ID 会导致归属错误 | `LimitSubject` 与 `SpendScope` |
| 访问快照 | 密钥、预算与价格覆盖在同一 revision 下互换 | 逐请求重读多个存储会出现撕裂视图 | `AccessAuthority.current()` |

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 认证先验证密钥与版本，再以一致快照授权模型和提供方；模型层和范围都是合取，存在空层即拒绝。 |
| 防止的具体故障 | 跨租户访问、轮换后旧 generation 继续使用、密钥禁用后仍可调用、模型被组织隐藏仍走旧缓存。 |
| 可迁移实践及适用条件 | 把身份、授权与预算分成可替换策略；适用于 API key 多、多工作区、需要不重启就更新权限的网关。 |
| 代价 | 快照与预算视图必须一起更新，模型层与提供方限制需要测试矩阵；更简单的替代是每个 key 一个静态 allowlist。 |
| 更简单的替代 | 单组织、少数固定模型时，直接在配置中声明每个 key 的模型列表即可，不必实现多层过滤。 |
| 最小实现契约 | 每个推理请求都映射到 `InferenceKeyAuth` 与 `LimitSubject`；模型授权在候选选择前；未知 key 与错误 secret 的认证失败不可区分。 |
| 边界测试及预期 | 存在空 layer 必须拒绝所有请求，没有任何 layer 时按显式 All models 放行；四层中任一层缺少模型必须拒绝；快照切换后新权限即时生效；错误 secret 与不存在 key 返回相同 401。 |

::principle[认证解决主体、模型与提供方的可见性，预算解决花费与并发；把两者分开，模型层、工作区边界与预算主体才能独立演化，错误码和重试策略也才不会互相污染。]

#### 组件：LimitsGate 与 SpendLedger

读图目标：看清预算请求从准入到结算的参与者，以及账本为什么是一个本地视图加一个异步持久写。

```mermaid
sequenceDiagram
    accTitle: 预算准入与异步结算的参与者
    participant G as 网关
    participant L as 预算闸门
    participant D as 消费账本
    participant M as 计量器
    participant S as 消费存储
    G->>L: admit 准入
    L->>D: 读取 spent 与 health
    D-->>L: 视图与健康
    L-->>G: 准入结果
    G->>M: 观察终态事件
    M->>D: settle 结算
    D->>S: 入队持久写
    S-->>D: 确认
```

`admit` 是同步的，所以它依赖内存中的在途槽、速率桶和本地账本视图；持久写在后台按 tick 刷新。`SpendLedger.settle()` 立刻更新视图并入队，因此后续同一副本的请求能在下一次准入中看到这次花费；`flush`、`refresh` 与 `health` 把“本地看起来已花多少”和“共享存储是否可信”分开管理。

```ts
// typescript/packages/ports/src/spend.ts · SpendSettlement（节选，英文注释已译为中文）
export interface SpendSettlement {
  /** `<requestId>:<attempt>` 或 `adj:<ulid>`，不能由客户端推导。 */
  readonly settlementId: string;
  readonly kind: 'attempt' | 'adjustment';
  /** 结算落入准入时检查的窗口。 */
  readonly admittedAt: number;
  readonly settledAt: number;
  /** 从最窄到最宽的扣费范围。 */
  readonly scopes: readonly SpendScope[];
  readonly costNanoUsd: number;
  readonly pricing: SettlementPricing;
  readonly requestId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly deploymentId?: string;
  readonly usage?: Partial<SpendTokenSums>;
  readonly reasonCode?: 'correction' | 'grant' | 'refund';
}
```

| 层 | 它可以保证什么 | 它不能单独保证什么 | 故障时的对外表现 |
| --- | --- | --- | --- |
| `LimitsGate` | 准入时检查预算、健康、槽和速率；被预算拒绝不消耗 rate token | 不能暂停已经在上游运行的请求 | 402、429 或 503，typed error 带重试语义 |
| `SpendLedger` | 本地视图立刻可见；结算入队；健康判断与刷新 | 不能替代 store 的原子性和幂等 | 预算主体可能收到 503；非预算流量不受影响 |
| `SpendStore` | 按 `settlementId` 去重，事务更新 counters | 不能在请求开始时预占未来成本 | 写入失败进入重试、spill 或账本不健康 |
| 价格计算 | 用 BigInt pico-USD 计算，最终向上取整到 nano-USD；结算时冻结价格快照，来源优先级为 deployment、override、catalogue | 没有已知价格时不能编造成本 | 未知价格可按策略提前拒绝，或记为 unpriced 后重定价 |

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 预算是“准入时检查 + 在途上限 + 幂等结算”，不是每个请求预占 `max_tokens` 的硬预留；账本不健康时只拒绝预算主体。 |
| 防止的具体故障 | 重复结算、崩溃后丢消费、共享副本之间长期看不到消费、隐藏预算余额经预检泄露、把 402 当可重试限流。 |
| 可迁移实践及适用条件 | 用不可变结算 ID、唯一约束和 spill 恢复把计费与请求路径解耦；适用于可接受秒级延迟和有限超支的配额系统。 |
| 代价 | 并发下可能在途槽范围内超出余额，需要额外产品约束；更简单的替代是单进程原子计数器，但无法跨副本和崩溃恢复。 |
| 更简单的替代 | 需要绝对零超支时，采用明确的 reserve-and-settle 预占账本，代价是延迟、死锁处理与释放协议更复杂。 |
| 最小实现契约 | 结算 ID 由服务端生成并稳定；store 幂等；账本健康可查询；预算主体在账本不可信时拒绝，非预算流量不被拖累。 |
| 边界测试及预期 | 重复提交同一结算 ID 只累加一次；账本过期或超过待写上限时预算请求 503；402 不消耗 rate token；spill replay 不重复计费。 |

::warning[预算是准入检查、在途槽与幂等结算的组合，不是整额预占；并发下允许在槽范围内有界超支，账本过期时预算请求失败关闭，而非预算流量继续服务，最终对账以持久账本为准。]

#### 组件：Observability

读图目标：看清 trace 开关的两层来源，以及为什么请求头不能单独打开服务端采集。

```mermaid
flowchart TD
    accTitle: trace 开关与文本捕获权限
    A([响应完成]):::entry --> B[构造请求标识]:::core
    B --> C{服务端观测开启}:::core
    C -->|否| X[不记录 trace]:::warn
    C -->|是| D{请求头开启 trace}:::core
    D -->|否| X
    D -->|是| E{服务端文本捕获}:::core
    E -->|否| F[仅元数据 trace]:::core
    E -->|是| G([含文本 trace]):::ok
```

观测是旁路：`resolveRequestTrace` 先看服务端能力，再看 `x-tokedex-trace` 或 `x-tokedex-trace-enabled`；文本还要服务端 text capture 与 `x-tokedex-trace-text` 同时成立。记录器失败不改变主响应。

::warning[提示词文本捕获要服务端与请求头双重开启，不能靠客户端头单方面扩大采集。]

```ts
// typescript/packages/gateway/src/observability/request-context.ts · resolveRequestTrace（节选）
export function resolveRequestTrace(
  headers: RequestTraceHeaders,
  traceDefault: boolean,
  observabilityEnabled: boolean
): RequestTraceDecision {
  const captureText = parseTraceOverride(headers.traceText) === true;
  // 服务端关闭观测时，请求头不能开启 trace
  if (!observabilityEnabled) return { traceEnabled: false, captureText };
  const traceOverride = parseTraceOverride(headers.trace) ?? parseTraceOverride(headers.traceEnabled);
  return { traceEnabled: traceOverride ?? traceDefault, captureText };
}
```

| 场景 | trace 行为 | 文本捕获 | 对主响应的影响 |
| --- | --- | --- | --- |
| 服务端观测关闭 | 不记录 | 不记录 | 无 |
| 服务端开启、请求头未开 | 按服务端默认或请求头开关 | 默认不捕获；需请求头加服务端开关 | 无 |
| 服务端开启、请求头打开 trace | 记录元数据与生命周期事件 | 仍需服务端 text capture 与请求头同时成立 | 无；记录器异常被隔离 |
| 客户端伪造 trace 头 | 不能越过服务端关闭状态 | 不能单方面开启文本 | 无 |
| 记录器写入失败 | trace 可能缺失 | 不影响响应 | 公共错误不被观测改写 |

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 观测只消费生命周期事件，不拥有响应；trace 写入失败不能影响用户请求；文本捕获必须双重 opt-in。 |
| 防止的具体故障 | 提示词与密钥进入默认日志、trace 存储故障放大为 API 错误、客户端通过请求头扩权采集。 |
| 可迁移实践及适用条件 | 把审计与调试数据拆成旁路记录器，并设置显式采集策略；适用于需要排障但不能中断主链路的网关。 |
| 代价 | 需要 trace 存储、保留策略和访问控制；更简单的替代是只记录 request ID、usage 与成本，不保存任何文本。 |
| 更简单的替代 | 只做账单对账时，留下结算记录和请求 ID 即可，不必建设完整 trace 查询面。 |
| 最小实现契约 | 记录器异常不得改变响应；trace 开关由服务端能力兜底；文本捕获需要服务端与请求双方允许；trace 读取按权限与保留期限制。 |
| 边界测试及预期 | 记录器抛错时响应不变；服务端关闭观测时 trace 头无效；服务端关闭 text capture 时请求头只能得到元数据 trace。 |

::principle[观测是旁路证据，不是业务裁决：服务端能力决定能否开启，请求选择决定是否记录文本；trace 失败只留下缺口，不能改写响应、错误或重试语义。]

### 设计与实践：预算、权限与观测层

| 维度 | 跨组件结论 |
| --- | --- |
| 核心设计与不变量 | 身份、预算和观测是三种不同权威：Access 决定主体与模型，Limits 决定是否准入，Observability 只记录；失败的广播范围逐步收窄。 |
| 防止的具体故障 | 用显示名归属预算、预算失败拖垮非预算流量、trace 观测泄露内容或改写错误、账本异常时仍继续放行预算请求。 |
| 可迁移实践及适用条件 | 把“策略判断”“状态视图”“审计证据”分别放在不同端口，并给每个端口定义失败模式；适用于需要多租户治理的调用网关。 |
| 代价 | 三个子系统都需要存储与测试，权限和账本一致性要求更高；更简单的替代是只做认证与硬编码配额，但没有可迁移的审计与成本控制。 |
| 更简单的替代 | 内部工具只有一个团队、无外部计费要求时，使用统一 token 计数器和结构化日志即可。 |
| 最小实现契约 | 认证结果必须能产生预算主体；预算失败必须带可区分错误码；账本失败只影响预算请求；trace 不得改变业务响应。 |
| 边界测试及预期 | 账本不健康时预算请求 503、无预算请求仍成功；重复结算 ID 只计一次；观测关闭不改变响应；存在空 layer 时拒绝。 |

::warning[权限、预算与观测的失败范围不同：认证失败拒绝请求，账本失败只拒绝预算请求，观测失败不能改变响应；网关必须让这三种失败保持可区分。]

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 公共输出前后失败的处置
  N0["公共输出"]
  N1["公共输出前失败"]
  N2["回退"]
  N3["公共输出后失败"]
  N4["终止"]
  N0 -->|"之前失败"| N1
  N1 -->|"回退"| N2
  N0 -->|"之后失败"| N3
  N3 -->|"终止"| N4
```

下面三条链路分别回答：成功请求怎样穿过准入、执行与结算；公共输出前的失败怎样回退；公共输出后的失败为什么只能终止。

### 链路一：流式请求的成功路径

读图目标：把客户端、预检、会话预留、引擎、提供方与账本放进同一条时序，并注意提交与结算发生在不同的时点。

```mermaid
sequenceDiagram
    accTitle: 流式成功路径的参与者与时序
    participant C as 客户端
    participant G as 网关
    participant L as 预算闸门
    participant D as 消费账本
    participant S as 会话
    participant E as 引擎
    participant T as 续写存储
    participant P as 提供方
    C->>G: 流式请求
    G->>L: admit 准入
    L->>D: 读取 spent 与 health
    D-->>L: 视图与健康
    L-->>G: 准入结果
    G->>G: 解码并授权模型
    G->>S: serveCompiled
    S->>T: reserveWrite
    T-->>S: 预留成功
    G->>S: stream 开始
    S->>E: streamProjected
    E->>P: 派发候选
    P-->>E: 文本增量与终态
    E-->>S: 投射事件
    S->>T: commit 终态前
    T-->>S: 确认
    S-->>G: 事件包
    G->>D: settle 结算
    G-->>C: SSE 完成
```

这张图把 `Meter` 与 observer 收敛到网关一行，以免超过参与者上限；源码中终态事件由 `admission.observer` 提供的生命周期观察器送入计量器。另一个容易忽略的时点是：会话提交发生在终态包交给客户端之前，而结算既可能在响应结束后，也可能因 provider-managed fallback 而对应多次尝试。

| 时序段 | 责任者 | 输入与输出 | 失败时会怎样 |
| --- | --- | --- | --- |
| 认证、限额与请求体的前置闸门 | 网关与预算闸门 | HTTP 请求 → admission 或拒绝错误 | 402、403、413、429 或 503；上游调用数为零 |
| 解码、模型授权与候选软预检 | codec 与网关 | body → canonical request、路由与价格候选 | 422、403 或 402；不能进入派发 |
| 打开会话并预留续写 | 会话与续写存储 | plan 与 owner → 写入预留 | 存储满或不可用会在首字节前失败 |
| 执行与投射 | 引擎、提供方 | 尝试计划 → 规范事件与公开事件 | 未提交时可按失败类别回退；已提交时只终止 |
| 提交与结算 | 会话、计量器、账本、存储 | 终态与 usage → 续写记录、结算条目 | 提交失败在终态前处理；持久结算失败走重试、spill 或不健康 |

::principle[结算时点晚于首字，提交时点早于终态，尝试预算又可能在二者之间切换候选；把这三个时点分开，才能同时解释延迟、重复文本与账本准确性。]

### 链路二：公共输出前的失败回退

读图目标：看一个没有产生任何公共事件的首个候选怎样被替换，以及第二个提供方接管前需要满足什么。

```mermaid
sequenceDiagram
    accTitle: 公共输出前失败时的候选切换
    participant C as 客户端
    participant G as 网关
    participant S as 会话
    participant E as 引擎
    participant A as 候选一
    participant B as 候选二
    C->>G: 流式请求
    G->>S: 打开会话
    G->>S: 开始流式
    S->>E: streamProjected
    E->>A: 派发候选一
    A--xA: 无输出连接断开
    E->>E: 未提交且类别可回退
    E->>E: 扣减尝试预算
    E->>B: 派发候选二
    B-->>E: 文本与终态
    E->>S: 提交并持久化
    E-->>G: 投射结果
    G-->>C: 完整输出
```

首字前的失败不会污染客户端已经看到的文本，所以引擎可以在失败类别匹配、尝试预算尚有余额时选择另一个候选。这里的切换由 `#fallbackWalk` 决定，不是网关看到 HTTP 错误后自行重试；失败类别由引擎的 `compiledFailure` 归一化，候选由编译计划给出。

| 观察点 | 源码测试覆盖 | 预期 |
| --- | --- | --- |
| 首次候选无输出即断流 | `fallsBackBeforeVisibleOutput` | 第二个候选完成输出；服务端观察到的发送片段不少于两个 |
| 尝试是否计入预算 | `RequestAttemptBudget` 与 `#fallbacks` | 每次派发扣当前组与父组；预算耗尽时不再移动 |
| fallback 顺序 | `fallbackGroupIds` 与 `#fallbackWalk` | 按规则顺序试探；不可派发或 key 用尽时跳过且不消耗尝试 |
| 客户端在首字前取消 | `releasesOnAbort` 与 `releasesOnEarlyReturn` | 不重试、不 fallback，预留容量释放 |

### 链路三：公共输出后的断流

读图目标：看清一旦有公共输出，为什么引擎只能把错误交给网关，而不能启动第二个提供方。

```mermaid
sequenceDiagram
    accTitle: 公共输出后断流的终止路径
    participant C as 客户端
    participant G as 网关
    participant S as 会话
    participant E as 引擎
    participant A as 候选一
    participant D as 消费账本
    C->>G: 流式请求
    G->>S: 开始流式
    S->>E: streamProjected
    E->>A: 派发候选一
    A-->>E: partial 文本
    E->>E: 标记已提交
    A--xE: 流中断
    E--xS: 终止错误
    S--xG: 终止错误
    G->>D: settle 结算
    G--xC: 单个终止错误
```

这里只调用了一个提供方，客户端已经收到的 `partial` 不会被第二模型的文本续接。`requestCommitted` 在 `publicEvents.length > 0` 或 `continuationPersisted` 为真时成立，随后捕获到的错误直接抛出；这说明“首字延迟更低”是以“不能对用户透明地重试已开始的生成”为代价换来的。下列测试名来自 `typescript/packages/engine/src/serving/stream-lifecycle.fixtures.ts`。

| 源码测试 | 场景 | 断言要点 |
| --- | --- | --- |
| `keepsDeploymentAfterVisibleOutput` | 首个候选输出 `partial` 后断流 | 只发生一次提供方调用，返回一个终止错误，不切换候选 |
| `releasesOnEarlyReturn` | 客户端停止读流 | 上游请求取消；未提交；预留容量释放 |
| `releasesOnAbort` | 客户端取消 | 不重试、不 fallback；预留容量释放 |
| `storesBeforeTerminalAndResumes` | 终态前断流与恢复 | 记录在终态前已保存，下一个实例可按 response ID 恢复 |
| `streamsBeforeLateReasoning` | 早到文本与迟到 opaque 状态 | 早期可见文本可先到，晚到状态不能阻塞首答或破坏 replay |
| `fallsBackBeforeVisibleOutput` 与 `keepsDeploymentAfterVisibleOutput` 的对照 | 提交点前后 | 同一断流事件在提交点前后得到不同的回退决策 |

| 链路 | 提交点 | 是否允许 fallback | 客户端最终看到 |
| --- | --- | --- | --- |
| 成功路径 | 终态前至少先持久化，再发送终态 | 无失败或仅未提交失败 | 完整流与终态 |
| 首字前失败 | 无公共事件、无持久续写 | 允许，受失败类别与尝试预算约束 | 第二个候选的完整流 |
| 首字后失败 | 首个公共事件或已持久续写 | 不允许 | 已收到的部分文本加一个终止错误 |
| 客户端取消 | 不提交 | 不重试 | 连接关闭；预留释放 |

## 关键机制与设计取舍

这一节只展开三个改变系统性质的机制：目录如何取得权威、流式何时失去回退权、预算如何在并发与故障下保持一致。每条机制都先给图，再给源码与边界。

### 机制：编译目录把路由变成密封权威

```mermaid
flowchart TD
    accTitle: 从配置到密封目录与批准映射
    A[/目录与路由配置/]:::entry --> B[[校验策略与摘要]]:::core
    B --> C[冻结公开句柄]:::core
    C --> D[(批准记录映射)]:::store
    D --> E{句柄已批准}:::core
    E -->|否| X[拒绝执行]:::danger
    E -->|是| F[按策略选候选]:::core
    F --> G([进入尝试预算]):::ok
```

目录编译器验证策略注册表、成员引用、摘要与 revision 链接，再把公开组放进私有 `WeakMap`。运行时从 `APPROVED_MODEL_GROUPS` 或 `APPROVED_GROUPS` 取真实候选与策略树；伪造对象没有对应记录，无法取得可派发绑定。native 续写句柄还绑定 tenant、revision、digest、group 与 deployment，只有同一 admitted revision 才能使用。

::principle[编译句柄只公开身份、版本与发现信息；候选、策略树与部署绑定保存在私有批准记录中，结构伪造不能获得执行权。]

```ts
// typescript/packages/engine/src/catalogue/compiled-groups.ts · 密封句柄与批准映射（节选）
export class CompiledPublicGroup {
  readonly configurationRevision: string;
  readonly configurationContentDigest: string;
  readonly tenantId: string;
  readonly group: CompiledDeploymentGroup;
  readonly deploymentIds: readonly string[];
  constructor(
    configurationRevision: string,
    configurationContentDigest: string,
    tenantId: string,
    group: CompiledDeploymentGroup,
    deploymentIds: readonly string[],
  ) {
    // 其余只读字段在构造器中赋值
    this.deploymentIds = Object.freeze([...deploymentIds]);
    Object.freeze(this); // 冻结公开形状，但执行权不在这里
  }
}
const APPROVED_GROUPS = new WeakMap<CompiledPublicGroup, ApprovedCompiledGroup>();
```

| 问题 | 机制 | 得到的边界 | 仍有代价 |
| --- | --- | --- | --- |
| 请求进行中配置被修改 | 已编译计划是只读快照，revision 与 digest 随句柄保存 | 单个请求不会跨版本拼装路由 | 新配置要重新编译或替换引擎，无法热改单个字段 |
| 伪造对象带有同名 ID | 只有私有批准映射中的对象可执行 | 结构相同不等于有权限 | 编译器、映射与句柄的生命周期必须一致 |
| 策略或 fallback 图不合法 | 编译时校验策略注册表与引用；运行时检测环 | 错误提前暴露，遍历有终止性 | 新策略要经过审阅与发布流程 |
| 重试数量失控 | 请求级、组级与原生调用硬顶 | 失败不会无限放大成提供方请求风暴 | 预算过小会把可恢复失败过早暴露 |
| 旧续写接回新配置 | native handle 精确匹配 admitted revision 与部署 | 不把旧状态带入新目录 | 升级时需要清理或显式迁移续写记录 |

| 设计选择 | 好处 | 代价 | 何时用更简单方案 |
| --- | --- | --- | --- |
| 编译目录 + 私有批准记录 | 运行期选择稳定，策略不可被请求体篡改，路径可审计 | 编译器复杂度、升级需要审阅、热变更受限 | 只有一个提供方、配置不常变时，可以每个请求读取一份校验过的 JSON |
| 请求级尝试预算 | 能在多候选间公平分配调用次数 | 需要把预算对象沿递归传递 | 只做一个模型的内联重试，可以用固定次数变量 |
| fallback 规则按失败类别匹配 | 避免把 4xx 请求错误误当可用性失败重试 | 失败分类需要严格定义与测试 | 只在网络层重试时，可用统一错误码白名单 |

### 机制：流式公共输出是回退的提交屏障

```mermaid
stateDiagram-v2
    accTitle: 流式尝试的提交状态
    [*] --> 候选就绪
    候选就绪 --> 已派发: 预算允许
    候选就绪 --> 已取消: 客户端断开
    已派发 --> 已提交失败: 已有可见输出
    已派发 --> 可回退失败: 尚未提交
    已派发 --> 正常终态: 流完成
    已派发 --> 已取消: 客户端断开
    可回退失败 --> 候选就绪: 预算允许
    已提交失败 --> [*]
    正常终态 --> [*]
    已取消 --> [*]
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| 候选就绪 | 已选中候选，尚未派发 | 无公共输出；可正常取消 | 派发，或作为回退后的下一候选 |
| 已派发 | 已向上游发起一次尝试 | 还没有公共事件；不等于已有公共承诺 | 等待事件，或处理失败 |
| 可回退失败 | 失败类别允许回退，且没有公共事件与已持久续写 | 不消耗客户端可见内容 | 尝试下一候选；预算耗尽则终止 |
| 已提交失败 | 已出现可见输出或续写已持久化 | 回退会拼接两个模型，破坏文本与工具调用语义 | 只返回终止错误 |
| 正常终态 | provider 发出完成或未完成终态 | 终态前若未持久化则先提交；finally 释放容量 | 结束并结算 |
| 已取消 | 客户端断开或超时取消 | 不重试、不 fallback；结果不可再续写 | 释放预留与上游连接 |

`publicEvents.length > 0 || state.continuationPersisted` 一旦成立，`requestCommitted` 就永久置真；之后的 catch 会再检查它，fallback 递归里的 catch 也一样。==公共输出一旦可见，就不能再开始第二次生成。==

::success[先提交再发出终态，已提交后不再切换候选。]

```ts
// typescript/packages/engine/src/catalogue/compiled-groups.ts · 流式提交与回退（节选）
const committed = publicEvents.length > 0 || state.continuationPersisted;
requestCommitted ||= committed;
// ...
} catch (error) {
  namedSession?.discard();
  // 公共可见性而不是提供方 chunk 决定回退边界
  if (requestCommitted) throw error;
  lastError = error;
  lastFailure = compiledFailure(error);
  cooling.note(error);
}
// ...
try {
  yield* run.call(this, fallback);
  return;
} catch (error) {
  if (requestCommitted) throw error;
  if (isCandidateLocalRefusal(error) || (budget.used > 0 && isKeyCoolingRefusal(error))) continue;
  if (compiledFailure(error) !== lastFailure) throw error;
}
```

| 失败类别 | 未提交时 | 已提交时 | 说明 |
| --- | --- | --- | --- |
| 限流、提供方不可用、超时、传输错误 | 可按规则与预算回退 | 不切换 | 官方 Router 示例把这些列为可回退类别 |
| 请求不合法、模型未授权、严格保真拒绝 | 不回退 | 与未提交相同 | 换提供方不会修复请求问题 |
| 输出投射或回执失败 | 状态置为已提交并抛出 | 只终止 | 不属于提供方失败，不能启动第二次生成 |
| 客户端取消 | 不重试、不 fallback | 不切换 | 释放预留；不应把取消当错误重放 |
| 未知失败类别 | 不回退 | 不切换 | 没有匹配规则就保留最后错误 |

| 策略 | 首字延迟 | 已提交后能否透明重试 | 风险 | 适用 |
| --- | --- | --- | --- | --- |
| 先缓冲完整响应再对外发送 | 高 | 可以 | 用户等待更久，内存与超时压力更大 | 非交互批处理 |
| 流式输出，遇到可见事件即提交 | 低 | 不能 | 中途失败会暴露给客户端 | 对话与代码助手；Tokedex 的选择 |
| 不流式，失败后由客户端重试整个请求 | 高 | 不能，但客户端可重发 | 可能重复计费、重复工具调用 | 对重复副作用可接受的场景 |
| 在网关外层保存并拼接两段输出 | 低 | 看起来可以 | 文本、工具调用、计费语义都可能被破坏 | 不应作为通用方案 |

| 协议 | 早期文本事件 | 后段或终态事件 |
| --- | --- | --- |
| OpenAI Responses | `response.output_text.delta` | `response.completed` 等语义事件 |
| Anthropic Messages | `content_block_delta` | `message_delta` 等事件 |

::warning[两个协议的事件形状不同，但都需要先到文本、后到终态；提交屏障由网关决定，不能交给协议格式隐式决定。]

### 机制：预检、在途槽与幂等结算

```mermaid
flowchart TD
    accTitle: 预算准入的第一段检查
    A([已认证请求]):::entry --> B{预算耗尽}:::core
    B -->|是| X([402预算拒绝]):::danger
    B -->|否| C{账本健康}:::core
    C -->|否| Y([503账本不可用]):::danger
    C -->|是| D{在途槽可用}:::core
    D -->|否| Z([429稍后重试]):::warn
    D -->|是| E([继续速率检查]):::ok
```

第一段检查在请求体之前：预算是否耗尽、账本是否健康、预算主体的在途槽是否已满。默认每 key 32、每个 scope 256；scope 共享槽使多 mint 几个 key 也不能绕过共享上限。==并发超支只在在途槽范围内有界发生。==被预算拒绝不消耗 rate token。

::principle[预算闸门只做准入检查，不做整额预占；并发超支由在途槽限制，崩溃恢复由幂等结算补齐。]

```mermaid
flowchart TD
    accTitle: 速率令牌与解码后的软预检
    A([槽检查通过]):::entry --> B{速率桶允许}:::core
    B -->|否| Z([429稍后重试]):::warn
    B -->|是| C[(扣速率令牌)]:::store
    C --> D[读取并解码]:::core
    D --> E{预算可负担}:::core
    E -->|否| F([402并归还令牌]):::danger
    E -->|是| G([派发上游]):::ok
```

第二段里，速率桶是在准入时扣除的；请求体解码、模型绑定和候选价格确定后，`checkCandidates` 才用最便宜候选的价格与 `max_tokens` 做软预检。它只检查调用方可见的自有预算，不检查隐藏的容器或组织余额，以免把余额当作侧信道泄露；如果软预检拒绝，刚扣的速率令牌会归还。速率桶目前是每副本计数，多副本时一个 key 的总速率可能按副本数放大。

| 检查顺序 | 检查对象 | 失败表现 | 是否已消耗 rate token |
| --- | --- | --- | --- |
| 1 | 密钥绑定的预算与模型预算 | 402 `budget_exceeded` | 否 |
| 2 | 账本健康与视图新鲜度 | 503 `limits_unavailable` | 否 |
| 3 | 预算主体的在途槽 | 429 `rate_limited` 或限额错误 | 否 |
| 4 | 每副本速率桶 | 429 `rate_limited`，带 `retry-after` | 未扣或已按实现处理 |
| 5 | 解码后候选价格与 `max_tokens` 软预检 | 402 或 403 `price_unavailable` | 失败会被归还，不能留下未使用令牌 |

#### 结算流水线：幂等与故障兜底

```mermaid
flowchart TD
    accTitle: 结算从终态到持久化
    A([终态或错误]):::entry --> B[计量器计算成本]:::core
    B --> C[生成唯一结算ID]:::core
    C --> D[(本地消费视图)]:::store
    D --> E[(待写队列)]:::store
    E --> F{存储写入成功}:::core
    F -->|是| H([账本保持健康]):::ok
    F -->|否| G[写溢出恢复段]:::warn
```

计量器从终态或可结算错误中取 usage，按请求到达时冻结的价格快照计算成本；无 usage 时用估算并标 `estimated`，无价格时记为 unpriced 零成本、等待重定价。`settlementId` 由服务端生成，绝不接受客户端指定。崩溃恢复也不依赖“请求成功后立刻写成功”：本地先更新视图并入队，失败时进入 spill 段，启动时按 storeId 校验重放；存储端靠唯一约束与事务幂等。

::warning[账本不健康时只拒绝预算请求；非预算流量仍然可以服务。]

```ts
// typescript/packages/adapter-postgres/src/spend-store.ts · applyOnce（节选）
async function applyOnce(entries: readonly SpendSettlement[], options?: SpendApplyOptions): Promise<SpendApplyResult> {
  return db.transaction().execute(async (trx) => {
    const inserted = new Set<string>();
    for (const chunk of chunks(entries)) {
      const rows = await trx.insertInto('aa_spend_settlements')
        .values(chunk.map((entry) => spendSettlementRowValues(entry)))
        .onConflict((conflict) => conflict.column('settlement_id').doNothing())
        .returning('settlement_id')
        .execute();
      for (const row of rows) inserted.add(row.settlement_id);
    }
    // 只有真正新建的结算才累加 counters，重放不会重复收费
    const fresh = entries.filter((entry) => inserted.has(entry.settlementId));
    const deltas = spendDeltas(fresh);
    // ... 事务内更新 counters；floor 失败时结算行与 counters 一起回滚
    return { applied: fresh.map((entry) => entry.settlementId), counters: counters.sort(compareSpendCounterKeys) };
  });
}
```

| 故障或重放 | 机制 | 预期 |
| --- | --- | --- |
| 同一结算被重试 | `settlement_id` 唯一，`ON CONFLICT DO NOTHING`，只对 fresh 累加 | counters 只变化一次 |
| 共享账本视图过期 | 超过 `maxStalenessMs` 或未刷写队列超过 `maxPending` 时，账本不健康 | 预算请求 503；非预算请求不受影响 |
| 进程崩溃时结算尚在队列 | 本地 spill JSONL 段，临时文件 fsync、rename、目录 fsync；启动按 storeId 重放 | 不重复计费，不丢已确认结算 |
| 并发写入与 floor | 事务内 `FOR UPDATE`，必要时先插入缺失 counter 行 | 不会在读取与 upsert 之间被另一个 writer 绕过 floor |
| 没有 usage 或没有价格 | 估算标记 `estimated`；无价格记为 unpriced，等待重定价 | 不虚构精确成本；UI 与对账能区分 |

| 方案 | 花费上界 | 主要机制 | 复杂度 | 适用 |
| --- | --- | --- | --- | --- |
| 检查、在途槽与幂等结算 | 在途并发范围内的有界超支，不是绝对硬上限 | 准入检查、槽、唯一结算 ID、spill、账本健康 | 中 | 可接受秒级账本延迟和有限超支的产品；Tokedex 当前路径 |
| Reserve-and-settle 预占 | 可按累计暴露不变量设计为硬边界 | 先预占最坏成本，再结算或释放；持久 dispatch outbox | 高 | 强财务约束、需要跨故障保证的上限；可对照 IETF Internet-Draft，非 RFC |
| 单进程原子计数器 | 单进程内接近精确 | 内存计数 + 请求结束扣减 | 低 | 单机、无崩溃恢复与多副本要求 |

::principle[Tokedex 的路径用检查、在途槽和幂等结算换取低延迟与较简单实现；需要绝对上界时，应引入预占与释放协议，而不是把现有闸门当成硬性冻结。]

## 实践建议与设计启示

```mermaid
flowchart TD
  accTitle: 机制迁移的实施顺序
  N0["最小接入"]
  N1["状态边界"]
  N2["共享"]
  N3["错误码和测试"]
  N4["排障与迁移"]
  N0 -->|"先跑通"| N1
  N1 -->|"按边界决定"| N2
  N2 -->|"最后使用"| N3
  N3 -->|"约束"| N4
```

下面的建议面向想把类似机制迁移到自有网关的团队。先跑通最小接入，再按状态边界决定是否共享，最后用错误码和测试约束排障与迁移。

### 最小接入路径

读图目标：从一个本地网关到一个可观测的流式请求，最少要做哪些动作。

```mermaid
flowchart TD
    accTitle: 本地网关的最小接入路径
    A([启动或安装 CLI]):::entry --> B[打开本地控制台]:::core
    B --> C[录入提供方密钥]:::core
    C --> D[创建推理密钥]:::core
    D --> E[客户端改地址]:::core
    E --> F[/发送流式请求/]:::core
    F --> G([查看 trace 与成本]):::ok
    F --> H([按错误码修复]):::warn
```

本地默认命令是 `npx @tokedex/cli gateway run`，监听 `127.0.0.1:4000`，首次启动会在 `~/.tokedex` 生成主密钥。主密钥用于控制台登录，拥有完整访问权；应用应使用控制面创建的推理 key，不能把主密钥放进 `.env` 或浏览器。示例中的 `coding-fallback` 要预先在控制台或 Router 配置创建，不是内置模型。Docker 运行时，状态放在命名卷，而不是容器可写层。

```bash
# docs-website/content/gateway/quickstart.md 与仓库 Compose 约定
# 启动本地网关，默认保存状态到 ~/.tokedex
npx @tokedex/cli gateway run
# 在第二个私有终端读取主密钥，只用于控制台登录
cat ~/.tokedex/master-key
# 就绪检查不需要 API key
curl -sS http://127.0.0.1:4000/readyz
# 应用侧另用控制台创建的推理 key
export TOKEDEX_URL='http://127.0.0.1:4000'
export TOKEDEX_API_KEY='<inference-key>'
# 发送一次真实请求会产生提供方费用
curl -sS "$TOKEDEX_URL/v1/chat/completions" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"coding-fallback","messages":[{"role":"user","content":"fix the failing test"}]}'
```

```ts
// docs-website/content/sdk/generate-text.md · Router.chat.completions.create
import { Router } from '@tokedex/sdk';

const router = new Router({
  baseUrl: process.env['TOKEDEX_URL']!,
  apiKey: process.env['TOKEDEX_API_KEY']!,
});

const completion = await router.chat.completions.create({
  model: 'coding-fallback',
  messages: [{ role: 'user', content: 'fix the failing test' }],
});
// choices 结构与 Chat Completions 兼容；路由、回退和审计在网关内完成
console.log(completion.choices[0]?.message.content);
```

| 对象 | 用途 | 不要做什么 |
| --- | --- | --- |
| master key | 首次登录本地控制台、创建账号与恢复 | 不交给应用或写进代码库 |
| inference key | 应用调用 `/v1` 接口 | 不在客户端代码中做长期硬编码 |
| provider key | 上游提供方的真实凭据 | 不放到浏览器或日志；由网关加密保管 |
| `TOKEDEX_URL` 与 `TOKEDEX_API_KEY` | SDK 或客户端配置 | 不要在 base URL 末尾重复加 `/v1`，按各 SDK 约定设置 |

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计与不变量 | 控制面密钥、推理密钥和提供方密钥是三类权限；应用只持有推理密钥，网关只以加密 envelope 保存提供方密钥。 |
| 防止的具体故障 | 把主密钥泄漏给应用、把提供方 key 放进客户端、首次启动状态目录权限过宽、升级后丢失本地状态。 |
| 可迁移实践及适用条件 | 把“管理面身份”和“数据面身份”分开，并在首次启动时要求备份；适用于任何带本地控制台的网关。 |
| 代价 | 多了一层 key 管理与轮换；更简单的替代是单用户本地工具只用一个 token，但不适合多人或生产。 |
| 更简单的替代 | 完全在 CI 内短期调用时，可由 CI secret 直接注入推理 key，不做本地控制台。 |
| 最小实现契约 | 主密钥只用于管理面；推理 key 有状态与模型范围；provider key 不落明文配置；状态目录可备份与迁移。 |
| 边界测试及预期 | 用错误 key 请求 `/v1` 得到认证失败而不是 500；只读推理 key 不能登录控制面；重启后同一 store 的 key 与预算仍可用。 |

::principle[主密钥只用于管理面，推理密钥才交给应用；首个请求前先确认模型地址已经创建，并在排障或对账时保留请求 ID，避免用重复付费请求试错。]

### 部署边界与状态后端

读图目标：看清单机验证通向多副本前必须补齐哪些共享状态。

```mermaid
flowchart TD
    accTitle: 从单机到多副本的部署路径
    A([单机验证]):::entry --> B{需要多个副本}:::core
    B -->|否| C([保留卷式状态]):::ok
    B -->|是| D{共享后端就绪}:::core
    D -->|否| E[先补共享后端]:::warn
    D -->|是| F[配置端口范围与共享卷]:::core
    F --> G([启动多个副本]):::ok
    G --> H([验证续写与账本健康]):::ok
```

Compose 文件本身支持 `--scale gateway=3`，但端口发布是单值，多个副本会争用同一个 host 端口。源码注释要求设置 `TOKEDEX_GATEWAY_PORTS=4000-4009` 这样的范围，让每个副本取下一个端口；同时 KEK、auth 与 spill 卷必须由所有副本共享，否则重启后不同副本无法打开同一批 provider 凭据。

```bash
# compose.self-host.yaml：多副本必须使用端口范围，固定 4000 不能共享
export TOKEDEX_GATEWAY_PORTS=4000-4009
# 默认密码只适合本地实验；生产改由 secret manager 注入
docker compose -f compose.self-host.yaml up --scale gateway=3
# 对负载均衡后面的每个实例分别验证就绪
curl -fsS http://127.0.0.1:4000/readyz
curl -fsS http://127.0.0.1:4001/readyz
# 多副本还需要共享 KEK、auth 与 spill 卷；由 compose 的 volumes 挂载
```

::warning[Redis 的键是状态不是缓存，禁止淘汰策略；否则可能丢租约或冷却记录。]

| 选择 | 需要准备 | 可以得到的 | 不应假设 |
| --- | --- | --- | --- |
| 单机本地卷 | 一个状态目录与命名卷；单实例运行 | 配置、人员、key、预算、消费、审计可用；续写与 cooldown 在内存 | 不能安全横向扩展，重启会丢内存中的续写与 cooldown |
| Postgres 与 Redis 双开 | 托管 Postgres、Redis、共享 KEK/auth/spill 卷、TLS ingress | 配置、账本、trace、续写与 cooldown 可跨副本共享，支持多副本 | 不会自动获得跨副本共享的速率桶或预算预占 |
| 托管平台网关（对照） | 独立数据面与平台控制面 | 组织级策略、配额与网络治理能力 | 不把这一层简单等同为 Tokedex 的嵌入式网关 |

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计与不变量 | 能否多副本取决于共享状态是否完整，而不是进程是否能复制；默认单机验证、按需共享。 |
| 防止的具体故障 | 多副本共享一个固定端口、Redis 淘汰租约或 cooldown、各副本使用不同 KEK、单机状态下误开多个副本。 |
| 可迁移实践及适用条件 | 把状态分成“请求内”“卷共享”“数据库共享”并逐项列出；适用于从开发机迁移到生产集群的网关。 |
| 代价 | 托管 Postgres、Redis、共享文件系统与 TLS 都有成本；更简单的替代是保持单副本并做冷备。 |
| 更简单的替代 | 内部低流量网关可以只用一个副本加外部负载均衡健康检查，但升级时要停机。 |
| 最小实现契约 | 多副本前确认配置与账本权威、续写存储、cooldown 存储、KEK、spill 卷和端口范围都可共享。 |
| 边界测试及预期 | 停掉一个 Redis 后预算/续写行为符合 fail-closed 预期；副本重启后能打开原加密凭据；`/readyz` 在依赖未就绪时不冒充健康。 |

::warning[横向扩展之前先检查共享状态；能复制容器不等于能共享配置、账本、续写、冷却与加密凭据，端口、卷与密钥任何一项不一致都会让副本行为分叉。]

### 选型：先看状态边界

读图目标：在选型时先确定副本数与状态后端，再决定是否需要更严格的预算上界。

```mermaid
flowchart TD
    accTitle: 网关拓扑与预算目标的选型
    A([规模与预算目标]):::entry --> B{需要多副本}:::core
    B -->|否| C([单机卷部署]):::ok
    B -->|是| D{共享后端就绪}:::core
    D -->|否| E[先补共享后端]:::warn
    D -->|是| F{必须零超支}:::core
    F -->|否| G([Tokedex 预算模型]):::ok
    F -->|是| H[增加预占账本]:::warn
```

Tokedex 的预算模型适合“预算耗尽能拒绝、并发下允许有界延迟与有限超支”的服务。若业务要求严格不越过某个金额，不能只调低在途槽：它限制并发，却不保证每个请求结束前已经扣减；需要在外层或扩展中实现预先冻结额度、结算释放和持久 outbox，并接受更复杂的失败处理与延迟。

| 若你的约束是 | 保留 Tokedex 的哪部分 | 还需要补什么 | 如何验证 |
| --- | --- | --- | --- |
| 所有应用统一模型 ID 与审计 | 编译目录、对话方言、request ID 与 trace | 目录发布流程、变更审阅 | 同一公开模型在不同客户端 API 下路由一致；trace 能按 request ID 查询 |
| 流式响应中途不能混入另一个模型 | 提交屏障、会话预留与兜底错误 | 客户端错误处理与重试策略 | 已收到 delta 后断流，提供方调用数保持为一 |
| 月预算与团队配额 | 预算闸门、幂等结算、账本健康 | 财务对账与账单导入 | 重复结算 ID 不重复计数；账本过期时预算请求被拒 |
| 严格财务硬上限 | 结算 ID 与存储幂等设计 | 预占账本、累计暴露不变量、dispatch outbox | 故障注入下已结算加未决上界不超过预算 |
| 多副本扩展 | Postgres/Redis、共享 KEK 与端口范围 | 负载均衡、共享速率策略 | 跨副本续写可读；速率桶总和符合预期 |

::principle[选型先回答状态在哪里：单副本可以依赖卷和内存，多副本必须有共享配置、账本、续写与冷却；预算需要绝对上界时，检查加在途槽不够，需要真正的预占与结算协议。]

### 排障：先按错误码分流

读图目标：根据错误码与流位置把问题分到预算、速率、存储或提交边界，避免把所有失败都归因于提供方。

```mermaid
flowchart TD
    accTitle: 网关错误的分流路径
    A([请求异常]):::entry --> B{错误码}:::core
    B -->|402| C[预算拒绝]:::warn
    B -->|429| D[槽或速率限制]:::warn
    B -->|503| E[账本或存储不可用]:::danger
    B -->|流中断| F[公共输出已提交]:::danger
    C --> G([查预算与重置时间]):::core
    D --> G
    E --> H[按请求号查 trace]:::core
    F --> H
```

`402 budget_exceeded` 要到预算重置或人工调整后才重试；`403 price_unavailable` 需要补价格；`429` 先看 `retry-after` 与是否是多副本速率放大；`503` 先区分账本不可用、续写存储不可用与提供方不可用。所有响应都会带 `x-request-id`、`request-id` 与 `x-tokedex-request-id`，排障时优先记录请求 ID，而不是重放带费用的请求来“试一下”。

| 症状 | 第一检查 | 可能原因 | 处理 |
| --- | --- | --- | --- |
| 402 `budget_exceeded` | 预算状态、`resetsAt`、模型预算 | 月预算已用完或模型预算单独绑定 | 调预算或等到重置，不要立即自动重试 |
| 429 `rate_limited` | 错误里的 scope、`retry-after`、副本数 | key、workspace 或在途槽达到上限 | 降并发或按 `retry-after` 退避；多副本时注意速率桶不共享 |
| 503 `limits_unavailable` | `SpendLedger.health` 与存储 | 共享视图过期、待写队列超限或磁盘 spill 失败 | 修复账本存储与时钟；非预算流量可能仍然正常 |
| 503 `continuation_unavailable` | 续写存储与预留容量 | store 满、宕机或预留过期 | 扩容、恢复存储或关闭强制 `store: true` 的流式入口 |
| 流中断但 HTTP 已开始 | 是否已有可见 delta 或持久续写 | 已过提交屏障 | 保存请求 ID 与 trace；不要让应用把部分输出当完整结果 |

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计与不变量 | 错误码决定重试语义，请求 ID 决定可追踪性；不能用“统一重试”覆盖 402、403、503 与 incomplete 流。 |
| 防止的具体故障 | 把 402 当限流重试、把 503 当成提供方故障、在已提交后重新发起请求导致重复收费、排障时丢失 trace 关联。 |
| 可迁移实践及适用条件 | 为每类错误定义状态码、错误码、是否重试与排障入口；适用于调用方包含官方 SDK 或客户端库的网关。 |
| 代价 | 需要维护错误码目录与客户端兼容矩阵；更简单的替代是只暴露 HTTP 状态，但客户端会混淆根因。 |
| 更简单的替代 | 单提供方内部工具可以只区分 4xx 与 5xx，把所有 5xx 交给客户端指数退避。 |
| 最小实现契约 | 所有响应有稳定请求 ID；402 不重试；429 带重试时间；503 说明依赖不可用；错误不得包含秘密或另一个主体的预算余额。 |
| 边界测试及预期 | 预算耗尽时返回 402 且调用数不变；账本不健康时预算请求 503、非预算请求不受影响；已提交流断流只返回终止错误。 |

::success[排障先按错误码和流位置分流：预算耗尽不自动重试，限流按时间重试，账本或续写故障退避，已提交流中断只记录请求 ID 与 trace 并结束。]

### 迁移对照表

把 Tokedex 的机制迁移到别的网关，不必复制目录结构；应保留的是“谁拥有路由权威、哪里是提交点、预算失败怎样传播”。下表是迁移时可以逐项验收的约束。

| 原项目约束 | 可保留原则 | 换到新场景要调整 | 验证方法 |
| --- | --- | --- | --- |
| 编译目录与公开句柄分离 | 可执行权威不信任公开对象的形状，策略与候选在私有记录中 | 若配置热更新频繁，改成版本化快照加原子切换，并保留 in-flight 旧版本 | 伪造句柄无法执行；请求进行中切换发布不改变已选候选 |
| fallback 只能发生在未提交流 | 把公共输出或持久化状态作为不可逆提交点 | 若使用非流式或批量任务，提交点可能是任务状态落库或首个外部副作用 | 故障注入到提交点前后，分别断言可回退与单错误 |
| 预算请求与账本存储解耦 | 闸门、视图、存储三层分离，失败按主体收窄 | 若必须绝对硬上限，增加 reserve-and-settle 与持久 dispatch outbox | 重复结算只计一次；账本过期只影响预算请求；在途超支有上界 |
| continuation 先预留再执行 | 可恢复写入必须在输出前拿到容量，提交先于终态 | 若后端不支持预留，改为非承诺式保存或把 `store` 语义降级 | 存储满在首字节前失败；取消后容量释放；重启后可按 ID 恢复 |
| 跨方言 canonical IR | 协议转换显式化，保真损失和限制可报告 | 不需要跨协议时去掉 IR，保留原协议透传与最小字段检查 | 严格模式下不支持字段被拒绝；同一公开模型在不同客户端下可审计 |

### 已知限制与适用边界

- **预算不是硬上限**：当前路径是在准入时检查、用于在途槽限制并异步幂等结算，并发或多副本下可能有界超支；需要零超支时要引入预占。
- **速率桶按副本**：官方错误文档明确多副本会把同一个 key 的每分钟请求按副本分别计数；要全局速率需要共享桶或集中限流。
- **canonical IR 不等于完整等价**：字段、工具调用、reasoning 与 hosted tools 在不同提供方上的语义有差异，必须查看 fidelity 决策与报告，不能假设任意协议完全无损。
- **续写依赖存储能力**：没有 Postgres/Redis 时续写在内存，多副本就需要共享后端或粘性路由；`store: true` 的流式请求在没有 capacity reservation 的存储上要谨慎。
- **目录升级需要治理**：配置升级可能涉及目录审阅与人工确认；旧续写句柄绑定 revision 与 digest，升级后不能假定天然可续。
- **观测有隐私代价**：文本捕获要显式启用，trace 与结算数据仍需保留策略、访问控制和脱敏流向审查。
- **证据范围**：本文基于固定提交的源码、仓库文档和官方文档，没有运行性能基准；外部项目的设计对照不应当作 Tokedex 的实现证据。

## 参考来源

### 相关高星 GitHub 仓库

- [BerriAI/litellm](https://github.com/BerriAI/litellm)：LiteLLM 是多提供方调用代理，适合对照它把 retry、fallback 与 cooldown 分成不同概念的方式，以及按模型组验证失败重试的边界。
- [maximhq/bifrost](https://github.com/maximhq/bifrost)：Go 编写的多提供方网关，适合对照其 provider routing、请求前 hook 与会话亲和这几类路由手段的职责划分。
- [theagentrouter/agent-router](https://github.com/theagentrouter/agent-router)：建立在其上的统一生成式 AI 网关访问层，适合对照平台化数据面与 Tokedex 嵌入式 TypeScript 网关的部署取舍。

### 相关深度文章与官方资料

- [Tokedex — Routers and fallback](https://tokedex.artificialanalysis.ai/gateway/router)：说明 ModelGroup 草稿、address 绑定、按方言映射成员、尝试上限与可回退失败类别，是本文贯穿示例的配置依据。
- [Tokedex — Budgets](https://tokedex.artificialanalysis.ai/gateway/budgets)：解释 key、user、model 预算目标，day、week、month、total 窗口，以及只告警与拒绝两种策略。
- [Tokedex — Errors, limits and request IDs](https://tokedex.artificialanalysis.ai/gateway/errors-and-limits)：给出错误码的可重试语义、每副本速率桶与三种请求 ID 响应头，是排障分流的直接依据。
- [Tokedex — Deploy to production](https://tokedex.artificialanalysis.ai/gateway/deploy)：说明 Helm、Postgres、Redis、共享存储、TLS ingress 与就绪检查，是把单机验证迁移到多副本的部署基线。
- [LiteLLM — Retries, fallbacks and cooldowns](https://docs.litellm.ai/docs/router/learn/reliability)：把同一 model group 内重试、跨 model group fallback 与 provider cooldown 分开描述，适合对照回退与健康状态的边界。
- [Solo.io — Building real-time AI cost controls with agentgateway](https://www.solo.io/blog/building-real-time-ai-cost-controls-with-agentgateway)：展示基于美元预算的预请求预占与真实 usage 结算，适合对照 Tokedex 非整额预占方案的取舍。
- [IETF — AI inference exposure and settlement accounting](https://www.ietf.org/archive/id/draft-das-ai-inference-exposure-settlement-00.html)：讨论 reserve-and-settle、未决完成、累计暴露不变量与持久 dispatch outbox；它是 Internet-Draft 设计草案，不是 RFC。
- [OpenAI — Streaming API responses](https://developers.openai.com/api/docs/guides/streaming-responses)：说明 Responses API 的 SSE 与语义事件，例如文本增量与 `response.completed`，支持“首字可见”与“终态可结算”分属两个时点的论点。
- [Anthropic — Streaming messages](https://platform.claude.com/docs/en/build-with-claude/streaming)：说明 Messages 流式事件从 `message_start` 到 `content_block_delta`、`message_delta` 的形状，支持不同协议需经 codec 与规范事件映射的论点。
