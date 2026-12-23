---
slug: seppia-inference-serving-core
title: Seppia 推理服务导读：单进程里的连续批处理、分页 KV 与前缀复用
summary: 沿着一次流式聊天请求，拆解 Seppia 如何在单个 C++20/CUDA 进程内拆分协议、排队、合批执行与分页 KV，并用有界准入和可校验前缀缓存控制显存与尾延迟。
topics:
- open-source
tags:
- architecture
- runtime
- streaming
- kv-cache
- continuous-batching
language: zh
status: published
access: free
published_at: 2026-12-23T11:05:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/sfumato-ai/seppia
  references:
  - https://deepwiki.com/sfumato-ai/seppia
  generated_at: 2026-12-23T13:22:29.155Z
---

## 核心结论

- Seppia 把「请求排队」「执行槽位」「KV 页归属」分账：`Scheduler` 管队列与取消，`Loop` 管槽位与合批，`KvPool` 管页的引用与复用。
- ==资源不足时先拒绝或留在队首，不能把压力转成无限排队==。队列容量与 KV 水位是两个独立的闸门。
- 前缀复用不是只查一张哈希表：页表、checkpoint、host RAM、NVMe 各层都有候选，最终必须通过 token、镜像摘要、运行时元数据和指纹校验。
- 协议适配在 HTTP 边界完成；GPU 内核只接受 `Prompt`、`Sampling` 与 `ChatRequest` 归一后的数据，不识别 OpenAI、Anthropic 或 Responses 的线上格式。
- `seppia_serve` 保持 CUDA-free，只有 CLI 可执行文件链接 CUDA Engine；这使协议、队列、分页缓存可以在 CPU 测试里单独验证。

## 背景

Seppia 是单个 C++20/CUDA 可执行文件：加载 Safetensors 或 GGUF 模型，在进程内提供 HTTP 服务，兼容 OpenAI Chat Completions、Anthropic Messages 与 Responses 协议。张力在于有限显存下同时支持流式交互、多客户端和前缀复用。

| 约束 | 直接后果 | Seppia 的设计回应 |
| --- | --- | --- |
| 24–32GB 消费级 GPU 要承载 35B 级 MoE、长上下文和视觉/草稿模型 | 权重、KV、临时 workspace 与 CUDA Graph 互相抢显存 | 启动期显存规划、分页 KV、低比特 KV、host/disk 前缀停放 |
| 多个交互式客户端同时请求 | 长 prefill 会拉高其他请求的 TTFT 与 ITL；无限排队会拖垮服务 | 有界队列、固定执行槽位、分块 prefill、decode 信用额度、抢占 |
| 客户端用不同协议，但都需要 token 流、工具调用与结构化输出 | 协议字段、错误体、结束原因和流式事件各不相同 | 统一 `ChatRequest`、共享 `StreamParser`，按 `ApiProtocol` 选择 `SseWriter` |
| 没有 Python/PyTorch 运行时，CI 又需要在没有 GPU 的机器上跑协议测试 | 推理库与 HTTP 适配层强耦合会让 CPU 测试无法构建 | 静态库依赖 DAG；`seppia_serve` 只链 `engine_host`、`text`、`image` |

本文以 `main` 分支 commit `2db56b2`（2026-12-23）为准；当前源码没有独立 `Session` 类，前缀复用、checkpoint、抢占与停放由 `Loop` 和 `KvPool` 承担。

## 深入分析

下面先按一次 40K 上下文请求走完系统全景，再拆开接入、调度、分页缓存三组组件；随后把同一条链路展开成时序与状态，并抽出三个决定行为边界的机制。

## 系统全景

设想一个代码助手：系统提示、工具 schema 与历史对话合计约 40K tokens，客户端用 `stream=true` 提问；第二轮只追加 2K tokens，同时另一个客户端发来短问题。若整段重算，TTFT 与 GPU 计算都被前缀拖住；若并发无限放开，KV 页又会挤爆 24GB 显存。

```mermaid
flowchart TD
    accTitle: Seppia 单进程服务与外部边界
    subgraph client[客户端进程]
        C([HTTP 客户端]):::entry
    end
    subgraph proc[seppia 单进程]
        H[HTTP 与协议适配]:::core
        R[模型路由与租约]:::core
        S[有界调度器]:::core
        L[Loop 合批执行]:::core
        K[(分页 KV 池)]:::store
    end
    subgraph host[主机与设备]
        T[(tier Store 与介质)]:::store
        G[GPU 模型运行时]:::external
    end
    C -->|HTTP| H
    H -->|解析模型| R
    R -->|模型句柄| S
    S -->|生成请求| L
    L -->|借还页| K
    L -->|前向| G
    L -->|停放| T
```

| 子系统 | 核心组件 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 接入与协议 | `Server`、`ChatService` | HTTP 客户端、管理端 | JSON/SSE → `ChatRequest`、`Job`、协议响应 | 每请求解析器、SSE 会话、流式写端 | `src/serve/http.cpp`、`src/serve/chat.cpp` |
| 模型路由 | `ModelRouter`、`ModelLease` | `ChatService`、管理接口 | 模型 ID → 带 Engine 与 Scheduler 的租约 | 模型槽位、租约计数、换出/停放状态 | `src/serve/router.h`、`src/serve/router.cpp` |
| 排队与背压 | `Scheduler`、`Job` | `ChatService` | prompt、采样参数 → token 批次、失败或结束 | 等待队列、活跃 Job、取消标记、512-token 缓冲 | `src/engine/scheduler.h`、`src/engine/scheduler.cpp` |
| 执行与合批 | `Loop`、`ActiveReq` | `Scheduler` worker | `Prompt` → token 回调、`GenerateStats` | 执行 slot、active 列表、prefill 位置、decode 信用 | `src/engine/loop.cpp`、`src/engine/loop.h` |
| 分页 KV | `KvPool` | `Loop` | token、镜像摘要、租户 → 前缀命中、页与槽位 | 物理页引用、radix 节点、checkpoint、租户隔离 | `src/engine/kv_pool.cpp`、`src/engine/kv_pool.h` |
| 跨层停放 | `tier::Store`、HostRam、DiskStore | `Loop` | KV/状态快照 → 可恢复条目、字节流 | pinned host slab、磁盘文件、LRU 与预算 | `src/tier/host_ram.cpp`、`src/tier/disk.cpp`、`src/tier/slab.cpp` |
| GPU 运行时 | `LiveEngine`、`ModelRuntime`、`Drafter` | `Loop` | token/KV → logits、采样 token、草稿提案 | 权重、设备 KV、CUDA Graph、草稿上下文 | `src/engine/live.cpp`、`src/models/*`、`src/nn`、`src/kernels` |

**为什么在三个位置切开。** 请求的排队状态归 `Scheduler`，执行槽位归 `Loop`，物理页归 `KvPool`；三者各自只有一个写者，取消或异常时才会沿调用链逐级回收。HTTP 层只负责把协议变成可排队的 `Job`，GPU 层只负责把槽位推进一步。

**合并边界会带来什么。** 把 KV 管理塞进 HTTP 层，会让协议错误、客户端断连和页回收纠缠在一起；把页生命周期交给 `Scheduler`，队列操作与抢占、恢复会共享同一把锁，难以证明页引用计数；让 tier 直接依赖 `Job`，持久化格式就会被协议字段污染，指纹无法稳定。

| 若合并边界 | 直接问题 |
| --- | --- |
| HTTP 与 `KvPool` 合并 | 多协议与多租户逻辑进入显存对象；断连时不知道由谁回收页 |
| `Scheduler` 与 `Loop` 合并 | 队列长度、槽位占用和页水位混在一起，拒绝请求时无法区分是队列满还是显存不足 |
| `tier::Store` 与 `Loop` 合并 | 停放格式与运行时 checkpoint 强耦合，磁盘条目难以跨进程重启校验 |

```mermaid
classDiagram
  accTitle: 哪些目标链接 CUDA
  class N0["seppia_serve"]
  class N1["seppia_engine_host"]
  class N2["seppia_text"]
  class N3["seppia_image"]
  class N4["JSON"]
  class N5["seppia"]
  class N6["seppia_engine_cuda"]
  N0 ..> N1 : 仅链接
  N0 ..> N2 : 仅链接
  N0 ..> N3 : 仅链接
  N0 ..> N4 : 仅链接
  N5 ..> N6 : 额外链接
```

编译期还有一条清晰的边界：`seppia_serve` 在 `CMakeLists.txt` 中只链接 `seppia_engine_host`、`seppia_text`、`seppia_image` 与 JSON，只有 `seppia` 可执行文件额外链接 `seppia_engine_cuda`。因此 HTTP、调度和协议测试可以在没有 CUDA 的 `cpu-tests` 预设里运行。

## 核心组件逐一拆解

下面按“接入与租约 → 调度与执行 → 分页缓存与停放”三组拆解。每个组件先给职责边界与用法，再配一张回答特定问题的图，最后落到源码与可验证的不变量。

### 子系统一：接入、协议与模型租约

这一层决定“请求是否值得进入推理队列”。它把协议差异、鉴权、限流与模型选择挡在 GPU 之前，并把错误尽可能在创建 `Job` 前返回。

#### 组件：HTTP 服务与 ChatService

`Server` 负责监听、鉴权、路由和异步连接；`ChatService` 负责把外部协议翻译成共同的 `ChatRequest`，选择模型租约并提交 `Job`。它不持有 KV 页，也不直接调用 GPU 内核。

| 主要用法 | 触发条件 | 输入 → 输出 | 失败边界 |
| --- | --- | --- | --- |
| 非流式对话 | `stream=false` 的 Chat Completions、Messages、Responses | JSON → 协议 completion JSON | 参数、模型、队列或生成失败均返回协议错误体 |
| 流式对话 | `stream=true` | JSON → SSE 增量、结束事件、usage | 已开始 SSE 后只能发流式失败事件，不能再改成 JSON 错误 |
| 工具/结构化输出 | `tools`、`tool_choice`、`response_format` | 工具 schema → 模板与 grammar 约束 → token 增量 | 约束编译失败返回 400；服务端不执行工具 |
| 租约与换出等待 | 目标模型正在加载或被换出 | 请求 → 等待中的 `ModelLease` | 超时、取消、服务器 drain 分别映射为不同错误码 |

读图目标：一个外部请求在进入 `Job` 之前，哪些步骤可能失败，哪些工作必须在队列外完成。

```mermaid
flowchart TD
    accTitle: 一个请求如何在接入层归一化
    A([POST 聊天请求]):::entry --> B[鉴权与 JSON 校验]:::core
    B --> C[取得模型租约]:::core
    C --> D[协议归一为请求]:::core
    D --> E[渲染模板与约束]:::core
    E --> F[创建 Job]:::core
    F --> G([SSE 或完整响应]):::ok
    C -->|失败| X[协议错误响应]:::danger
    D -->|失败| X
    E -->|失败| X
```

图中最关键的边界是 `创建 Job`：它之前的失败还能直接变成 HTTP 状态码，之后的失败只能通过 `Job` 的 failure 字段、协议 writer 的 `fail()` 或 SSE 事件传回客户端。`执行槽位` 与 `KV 页` 没有出现在这张图里，因为接入层根本不知道它们。

```mermaid
flowchart TD
  accTitle: 协议请求如何归一
  N0["协议请求解析"]
  N1["ApiProtocol"]
  N2["Anthropic/Responses"]
  N3["Chat Completions 形状"]
  N4["parse_request()"]
  N5["ChatRequest"]
  N6["调度器与 Engine"]
  N2 -->|"输入请求体"| N0
  N0 -->|"依据协议类型"| N1
  N0 -->|"翻译为统一形状"| N3
  N3 -->|"进入共用解析"| N4
  N4 -->|"生成 ChatRequest"| N5
  N5 -->|"不再关心协议字段"| N6
```

`ChatService::parse_protocol_request()` 先按 `ApiProtocol` 把 Anthropic/Responses body 翻译到 Chat Completions 形状，再调用共用的 `parse_request()`。模板渲染、图像处理、采样参数和 grammar 约束都在这里完成；`ChatRequest` 一旦形成，后面的调度器与 Engine 不再关心协议字段。

```cpp
// src/serve/chat.cpp — ChatService::parse_protocol_request（节选）
// 注释为讲解补充。不同协议先汇入同一个 chat body。
CacheBreakpointPlan cache_plan{};
const bool needs_xlate = protocol == ApiProtocol::anthropic_messages ||
                         protocol == ApiProtocol::openai_responses;
const Json translated =
    protocol == ApiProtocol::anthropic_messages
        ? anthropic_to_chat_body(body, true, &cache_plan)
        : protocol == ApiProtocol::openai_responses ? responses_to_chat_body(body)
                                                    : Json();
const Json& chat_body = needs_xlate ? translated : body;
// 省略：图像选项、结构化输出选项与 ParseOptions 的构造。

parsed = parse_request(chat_body, lease->fmt, lease->max_model_len,
                       lease->sampling_defaults, img_opts, opts);

// 约束挂在 sampling 上；生成内核不需要理解“协议”或“工具选择”。
std::shared_ptr<TokenConstraint> inner;
if (parsed.response_format.is_constrained()) {
    inner = lease->grammar.create_constraint(parsed.response_format, parsed.prefill_ids);
} else if (parsed.tool_choice.is_constrained()) {
    inner = lease->grammar.create_tool_constraint(parsed.tool_choice, parsed.tools,
                                                  parsed.parallel_tool_calls,
                                                  parsed.enable_thinking, parsed.prefill_ids);
}
// 简化示意：真实实现还会按 thinking budget 在外面包一层 guard。
parsed.sampling.constraint = std::move(inner);
```

*上方注释为讲解补充；这段摘录省略了错误处理，约束赋值做简化，保留的是协议归一边界。*

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 协议翻译、校验、模板渲染在 `Job` 创建前完成，推理只接收归一化后的 `ChatRequest`。 |
| 不变量 | 进入 `Scheduler` 的 `Job` 不再包含协议格式差异；流式与非流式共享同一套生成与取消语义。 |
| 迁移实践 | 多协议服务先定义统一请求 DTO，再为每种协议保留独立输入/输出适配器。代价是字段映射测试变多；单一协议可直接删掉 DTO。最小契约是“所有协议都能导出相同的 prompt、采样与约束”。 |
| 边界测试 | 用 `tests/cpu/serve/openai_spec.cpp` 这类用例喂入非法字段、越界采样值和未知模型，预期在提交任务前返回带参数路径的 400/404，且不产生 `Job`。 |

#### 组件：ModelRouter 与 ModelLease

```mermaid
classDiagram
  accTitle: 模型路由、租约与句柄如何关联
  class N0["ModelRouter"]
  class N1["ModelSpec"]
  class N2["ModelLease"]
  class N3["ModelHandle"]
  class N4["Engine"]
  class N5["ChatFormat"]
  class N6["GrammarEngine"]
  class N7["Scheduler"]
  N0 ..> N1 : 管理一组
  N0 ..> N3 : 决定加载、换出、停放
  N2 ..> N3 : 表示模型使用中
  N3 ..> N4 : 持有
  N3 ..> N5 : 持有
  N3 ..> N6 : 持有
  N3 ..> N7 : 持有
```

`ModelRouter` 管理一组 `ModelSpec`，决定哪个模型加载到哪些 GPU、何时把旧模型换出或停放到 host RAM；`ModelLease` 是“请求正在使用某个模型”的 RAII 凭证。一个 `ModelHandle` 内同时持有 `Engine`、`ChatFormat`、`GrammarEngine` 和该模型专属的 `Scheduler`。

| 主要用法 | 入口 | 结果 / 副作用 |
| --- | --- | --- |
| 请求取模型 | `ModelRouter::acquire()` | 目标就绪则 `busy++` 并返回租约；否则等待加载、换出或唤醒 |
| 主动换出 | `unload()`、`sleep()` | 目标进入 draining，等租约归零后释放 GPU 或停放到 host RAM |
| 管理/观测 | `list()`、`in_flight_requests()`、`cancel_request()` | 返回模型状态、队列和活跃请求；可请求取消 |
| 取消等待 | `acquire()` 传入 `CancelToken` | 等待模型时被取消，返回 `queue_timeout` 类错误 |

读图目标：模型槽位在加载、就绪、换出与停放之间如何变化，以及为什么卸载必须先等租约归零。

```mermaid
stateDiagram-v2
    accTitle: 模型槽位在多模型路由中的状态
    [*] --> unloaded
    unloaded --> loading: 请求或预热
    loading --> ready: 加载成功
    loading --> unloaded: 加载失败
    ready --> draining: 换出或关闭
    draining --> unloaded: 卸载
    draining --> parked: 睡眠
    parked --> loading: 唤醒
    parked --> unloaded: 卸载
    ready --> [*]: 停机
```

| 状态 | 进入条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `unloaded` | 未加载或加载失败 | 无 Engine、无 Scheduler、不占 GPU | acquire、load |
| `loading` | 目标未就绪，路由器选出受害者后开始加载 | 不发放租约；加载期间不持有全局路由锁 | 等待、取消、失败回退 |
| `ready` | Engine、格式与 Scheduler 均就绪 | acquire 增加 `busy`；可并发提交任务 | acquire、sleep、unload |
| `draining` | 换出、卸载或关闭已开始 | 不再发放新租约；必须等 `busy == 0` | 等待排空、继续换出 |
| `parked` | 模型睡眠到 host RAM | GPU 显存释放；保留可唤醒的 Engine 句柄 | 唤醒、卸载 |

`ModelLease` 的析构会先释放模型句柄，再在 `slot` 锁内递减 `busy`，并在归零时通知等待者。这个顺序保证了一条运行时约束：==最后一个租约没有释放前，模型不会被换出或销毁==。这里的互斥不是“每个模型一把大锁”，而是 `busy` 计数加条件变量的排空协议。

```cpp
// src/serve/router.cpp — ModelLease::release（注释已翻译并补充）
void ModelLease::release() noexcept {
    if (!slot_) return;
    handle_.reset();  // 先放掉 Engine/格式对象，再递减 busy
    bool notify = false;
    {
        // 只取 slot 锁；永远不要在 ModelLease 析构路径上反向获取 router_mu_。
        std::lock_guard lk(slot_->mu);
        if (slot_->busy > 0) --slot_->busy;
        notify = (slot_->busy == 0);
    }
    if (notify) slot_->drain_cv.notify_all();
    slot_.reset();
}
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 租约同时表达“引用”和“排空条件”；模型状态机由路由器单写，请求只持有短期租约。 |
| 不变量 | `draining` 期间不发放新租约；`busy` 归零前不释放或停放模型；租约不跨请求复用。 |
| 迁移实践 | GPU 池、模型热替换、权重版本切换都可以采用 RAII lease。代价是每个调用点都要传递租约，管理端要多一套 drain 状态；单模型常驻可省略路由层。最小契约是“模型对象在租约释放后仍可能被其他线程引用，因此卸载要先排空”。 |
| 边界测试 | 让请求 A 持有租约，再对同一模型调用 `unload()`：预期卸载阻塞；A 释放后模型才变为 `unloaded`，且新请求在转换期间返回 busy 或等待超时。 |

#### 设计与实践：接入与租约

| 项 | 内容 |
| --- | --- |
| 分工 | `Server` 负责连接与鉴权，`ChatService` 负责协议与请求归一，`ModelRouter` 负责模型驻留与租约。 |
| 共同保证 | 只有通过校验与租约获取的请求才会创建 `Job`；GPU 对象不会暴露给协议层。 |
| 设计取舍 | 用集中式协议适配换取 GPU 内核的协议无关性；用租约排空换取模型换出的安全性，代价是管理操作需要等待。 |
| 可迁移实践 | 把“对象生命周期”与“业务请求生命周期”分开建模；代价是引入引用计数和 drain 状态。更简单的替代是进程级模型常驻；最小契约是“换出前无人使用”。 |
| 边界测试 | 对正在加载/换出的模型发请求，观察等待与错误映射；对已取消的等待请求确认不会在加载完成后泄漏租约。 |

### 子系统二：调度、执行与运行时

这一层把“可排队”的请求变成“可执行”的槽位。`Scheduler` 管入口容量与结果通道，`Loop` 管 GPU 步进与资源水位，`ModelRuntime` 只管模型前向。三者之间传递的是已归一化的 `Prompt`、回调与统计，而不是 HTTP 对象。

#### 组件：Scheduler 与 Job

每个 `ModelHandle` 持有一个 `Scheduler`；`Scheduler` 按 `engine.max_batch_slots()` 启动 worker，并把并发调用限制在相同数量内。它不分配 KV 页，也不决定哪条请求先 prefill；它只保证队列有界、结果能交付、取消能传到 `Engine`。

| 主要用法 | 触发条件 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- |
| 非流式请求 | `ChatService::complete_sync()` | `Job` → `Job::take()` 循环取 token → 协议 completion | `Job::fail()` 写入错误，`wait_stats()` 返回统计 |
| 流式请求 | `ChatService::complete_sse()` | `Job` → `take()`/`try_take()` → `SseWriter` | 失败写入 `JobBatch::failure`，SSE 发失败事件 |
| 主动取消 | 断连、管理取消、关闭 | `withdraw()` 或 `cancel_by_id()` | 排队任务被移除并结束；运行中任务依赖 `CancelToken` 退出 |
| 关闭服务 | `Scheduler::close()` | 取消等待与活跃任务 → 唤醒失败 | 等待任务收到 `server shutting down` |

读图目标：有界排队发生在哪一段，为什么 Web 请求不会把无限多的 `Job` 塞给 GPU。

```mermaid
flowchart TD
    accTitle: Scheduler 如何做有界排队
    A([提交 Job]):::entry --> B{队列有余量}:::core
    B -->|否| X[返回 503]:::danger
    B -->|是| C[(等待队列)]:::store
    C --> D[worker 取走任务]:::async
    D --> E[调用 Engine 生成]:::core
    E --> F[(Job 增量缓冲)]:::store
    F --> G([SSE 消费者取走]):::ok
```

`submit()` 的容量判断同时计入等待队列与活跃任务：等待队列最多 `max_queue`，活跃调用最多 `max_slots`，两者之和达到上限就返回 `false`，调用方回 503 并带 `Retry-After: 1`。因此“并发槽位”和“等待位置”是两类配额，不会互相借用。

`Job` 是线程安全的交付通道：生成线程写入 token 批次，HTTP 线程或 SSE 事件循环取走。缓冲上限是 512 个 token；消费者长期不取导致溢出时，`push_bounded()` 会置位取消并写入 `slow_loris_cancel`，避免一个慢客户端无限占用内存。

```cpp
// src/engine/scheduler.cpp — Scheduler::submit（注释为讲解补充）
bool Scheduler::submit(std::shared_ptr<Job> job) {
    if (!job) return false;
    {
        std::lock_guard lock(mu_);
        const int cap = max_queue_.load(std::memory_order_acquire);
        const int in_flight =
            static_cast<int>(waiting_.size()) + static_cast<int>(active_.size());
        // 并发槽位与等待队列一起限流；满了就拒绝，不把压力留给 GPU。
        if (closed_ || in_flight >= max_slots_ + cap) return false;
        waiting_.push_back(std::move(job));
    }
    cv_.notify_one();
    return true;
}
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | `Job` 同时承担“队列项、结果通道、取消令牌载体”；调度器不触碰 KV 与模型状态。 |
| 不变量 | 入队前必须通过容量检查；`Job` 的失败与结束只经其互斥区发布；取消标记跨线程只增不减。 |
| 迁移实践 | 把长任务包装成有界结果通道，适合流式 RPC、批处理 worker 或 GPU 作业。代价是要处理慢消费者与取消竞态；更简单的替代是调用方直接同步等待。最小契约是“生产者有界、消费者可唤醒、取消可查询”。 |
| 边界测试 | 在 `tests/cpu/engine/scheduler.cpp` 中，`test_fifo_and_bounded_queue` 先占满 1 个活跃加 2 个等待，再提交第 4 个任务，预期拒绝；`test_mid_run_cancel_token` 预期生成被截断且统计为 cancelled。 |

#### 组件：Loop 与连续批处理

```mermaid
sequenceDiagram
  accTitle: 调用者如何等待 GPU 完成
  participant N0 as "Loop"
  participant N1 as "Loop 等待队列"
  participant N2 as "max_slots 槽位"
  participant N3 as "KV 页"
  participant N4 as "worker_tick()"
  participant N5 as "prefill"
  participant N6 as "batched decode"
  participant N7 as "Scheduler worker"
  N7 ->> N0 : 调用 generate() 并阻塞
  N0 ->> N1 : 从等待队列接收 Request
  N0 ->> N2 : 放入可准入请求
  N2 ->> N3 : 绑定 KV 页
  N0 ->> N4 : 执行 worker_tick()
  N4 ->> N5 : 选择 prefill
  N4 ->> N6 : 选择 batched decode
  N0 ->> N7 : 请求完成后返回
```

`Loop` 是 GPU 侧的单一执行者。它从自己的等待队列接收 `Request`，把可准入的请求放进最多 `max_slots` 个槽位，为每个槽位绑定 KV 页；每个 `worker_tick()` 在 prefill 和 batched decode 之间选一步执行。`Loop::generate()` 会阻塞调用线程直到请求完成，因此 `Scheduler` worker 只是“等待中的调用者”，并不是 GPU 上的并发执行者。

| 主要用法 | 触发条件 | 输入 → 输出 | 副作用 / 失败 |
| --- | --- | --- | --- |
| 新请求准入 | `generate()` 入队后 worker 唤醒 | `Request` → `ActiveReq` + KV slot | 无槽位或页不足时留在等待队列；容量确实不够才抛错 |
| 混合调度 | active 列表同时有 prefill 与 decode | 每 tick 选择 `step_prefill*` 或 `step_batched_decode()` | 用 decode 信用额度控制 prefill 对 ITL 的冲击 |
| 抢占 | 追加 KV 页失败且 active 多于一个 | 选一个 victim 释放 slot，把请求放回队首 | 已生成 token 保留；恢复时重建被释放的 KV；单个 active 则按 `ctx_limit` 结束 |
| 取消/控制 | `CancelToken` 置位、清缓存、强制停放 | 下一分块前退出或执行控制命令 | 异常时释放 slot 与 drafter 状态 |

读图目标：多个请求如何在单 worker 内共享执行机会，以及准入失败时为什么不是立即报错。

```mermaid
flowchart TD
    accTitle: Loop 如何把等待请求送进执行槽位
    A([generate 入队]):::entry --> B[唤醒单 worker]:::core
    B --> C{可准入}:::core
    C -->|否| D[留在等待队列]:::warn
    D -->|下一轮| B
    C -->|是| E[分配 slot 与 KV]:::core
    E --> F{仍有预填充}:::core
    F -->|是| G[[分块预填充]]:::async
    F -->|否| H[[合批解码]]:::async
```

`Loop::generate()` 先把 `Prompt` 复制成 `Request`，放进 `waiting_`，随后在条件变量上等待。`worker_tick()` 先 `try_admit_waiting()`：只有 KV 水位、页数与槽位都允许时才准入；否则请求继续等待，而不是返回错误。准入包含一次可能的前缀匹配、页绑定、checkpoint 复制或 tier 恢复，这些都在 worker 线程完成。

```mermaid
flowchart TD
  accTitle: decode 与 prefill 如何调度
  N0["worker_tick()"]
  N1["decode_credit_ms_"]
  N2["batched decode"]
  N3["plan::should_yield()"]
  N4["prefill"]
  N0 -->|"累计 prefill 欠时"| N1
  N1 -->|"信用耗尽先跑"| N2
  N0 -->|"信用未耗尽跑"| N4
  N4 -->|"短 prefill 检查"| N3
  N3 -->|"超两倍时插入一次"| N4
```

`worker_tick()` 的取舍是==decode 保护已生成 token 的 ITL，prefill 让新请求更快拿到首 token==：`decode_credit_ms_` 累计 prefill 欠给 decode 的时间，信用耗尽先跑 batched decode；`plan::should_yield()` 允许短 prefill 在长 prefill 剩余量超过两倍时插入一次。

```cpp
// src/engine/loop.cpp — Loop::worker_tick（节选，注释为讲解补充）
// 省略：上面已经选出 prefill_idx、decode_count、prefill_count、min_prefill_rem。
const bool drain_prefill_burst =
    burst_idle_ && prefill_count > 0 &&
    (decode_count == 0 || min_prefill_rem <= effective_prefill_chunk_tokens());
if (prefill_idx < active_.size() &&
    (decode_count == 0 || drain_prefill_burst || decode_credit_ms_ <= 0.0)) {
    const auto t0 = now();
    if (prefill_count >= 2 && batch_spec_.supports_packed_prefill()) {
        step_prefill_batch(prefill_idx, decode_count);
    } else {
        step_prefill(*active_[prefill_idx]);
    }
    // prefill 花了多久，就给混合负载里的 decode 记一部分信用额度。
    if (decode_count > 0) {
        const double dt_ms =
            std::chrono::duration<double, std::milli>(now() - t0).count();
        decode_credit_ms_ = std::min(
            k_max_decode_credit_ms,
            decode_credit_ms_ +
                std::max(dt_ms, k_min_credit_eps_ms) * k_mixed_decode_to_prefill_ratio);
    }
    return;
}
burst_idle_ = false;
if (decode_count > 0) step_batched_decode();
```

> **边界说明：** `worker_tick()` 的调度目标是让新请求尽快获得首 token、同时不让已生成 token 的 ITL 失控；源码没有优先级 API，也没有“用户发起的中断”入口。调度顺序由 FIFO 队列、decode 信用和“抢占最新准入槽位”的 `plan::victim()` 共同决定。

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 单 worker 持有 `active_` 与 KV 操作权；请求通过 `Request::done` 与结果回调完成跨线程交接。 |
| 不变量 | 只有 `Loop` worker 能修改 `active_`、slot 绑定与 prefill 进度；一个 slot 同时只属于一个 `Request`。 |
| 迁移实践 | 连续批处理适合 token 生成、流式转码等“每步工作量相近但长度不同”的任务。代价是调度器要处理混合阶段和抢占；更简单的替代是按请求整段执行。最小契约是“准入统一在单写者内完成，完成/取消都走同一回收路径”。 |
| 边界测试 | 用 `tests/cpu/engine/loop.cpp` 的 `test_loop_admit_error_isolation_raii_and_tier_restore_fallback` 注入单个槽位异常，再跑健康请求，预期坏请求释放资源、健康请求仍能完成。 |

#### 深入接口与实现：Engine、Loop 与 Store 的所有权

`Engine` 是 CLI 与生成实现之间唯一的抽象边界；`LiveEngine` 在构造时装配 `ModelRuntime`、`Drafter`、`Store` 与 `Loop`。`Loop` 以值持有 `KvPool`，以引用借用 `ModelRuntime`，并以 `unique_ptr` 交给 `LiveEngine` 管理生命周期。

```mermaid
classDiagram
    accTitle: Engine 边界的类型与所有权
    class Engine {
        <<interface>>
        +generate(prompt, max_tokens, sampling, on_tokens, cancel)
    }
    class LiveEngine {
        -unique_ptr~Loop~ loop_
        -unique_ptr~ModelRuntime~ runtime_
        -unique_ptr~Drafter~ drafter_
        -unique_ptr~Store~ store_
    }
    class Loop {
        -KvPool kv_pool_
        -vector~ActiveReq~ active_
        -ModelRuntime& runtime_
    }
    class KvPool {
        +match_prefix()
        +admit_slot()
        +cow_page()
        +preempt_slot()
    }
    class ModelRuntime {
        <<interface>>
        +prefill(req)
        +prefill_batch(reqs)
        +decode_logits(token, position)
    }
    class Drafter {
        +propose()
        +advance()
        +finish_round()
    }
    class Store {
        <<interface>>
        +park()
        +restore()
        +find_prefix()
    }
    Engine <|-- LiveEngine
    LiveEngine *-- Loop
    LiveEngine *-- ModelRuntime
    LiveEngine *-- Drafter
    LiveEngine *-- Store
    Loop *-- KvPool
    Loop o-- ModelRuntime
```

| 图中连线 | 源码符号 | 约束由谁保证 |
| --- | --- | --- |
| `Engine <|-- LiveEngine` | `class LiveEngine final : public Engine` | 编译期：不能绕过 `generate()` 的签名直接调用实现 |
| `LiveEngine *-- Loop` | `std::unique_ptr<engine::Loop> loop_` | 类型与 RAII：`Loop` 生命周期不超出 `LiveEngine` |
| `LiveEngine *-- ModelRuntime` | `std::unique_ptr<models::ModelRuntime> runtime_` | 类型与 RAII：运行时由引擎拥有，`Loop` 只能借用 |
| `Loop *-- KvPool` | `KvPool kv_pool_` | 值成员：`KvPool` 随 `Loop` 构造与析构，不可被外部替换 |
| `Loop o-- ModelRuntime` | `models::ModelRuntime& runtime_` | 借用：生命周期由 `LiveEngine` 的 `runtime_` 保证 |
| `LiveEngine *-- Store` | `std::unique_ptr<tier::Store> store_` | 类型与 RAII：运行期不产生悬空 Store |
| `KvPool` 的页操作 | `match_prefix()`、`admit_slot()`、`cow_page()` | 运行时检查：slot 是否活跃、页是否在 free heap、refcount 与 radix 回指 |

这张类图刻意只画到接口与所有权，没有画 `Scheduler`：后者由 `ModelRouter` 的 `ModelHandle` 持有，生命周期属于“模型服务封装”，不属于 Engine 内部执行。另一个不在图上的运行时约束是：`KvPool` 的每次页操作都要先验证 `slot_id` 活跃；这类检查不是类型系统能表达的。

#### 组件：LiveEngine 与 ModelRuntime

```mermaid
flowchart TD
  accTitle: LiveEngine 如何装配 GPU 引擎
  N0["LiveEngine"]
  N1["Options"]
  N2["显存计划"]
  N3["模型族"]
  N4["ModelRuntime"]
  N5["Drafter"]
  N6["tier::Store"]
  N7["Loop"]
  N0 -->|"读取 CLI 选项"| N1
  N0 -->|"推导显存计划"| N2
  N0 -->|"识别模型族"| N3
  N0 -->|"构造运行时"| N4
  N0 -->|"可选构造草稿器"| N5
  N3 -->|"差异隔离在接口后"| N4
  N0 -->|"准备 Store"| N6
  N0 -->|"最后交给 Loop"| N7
  N7 -->|"只调 prefill 与 decode"| N4
```

`LiveEngine` 负责把 CLI 的 `Options` 变成可用的 GPU 引擎：推导显存计划、识别模型族、构造 `ModelRuntime` 与可选的 `Drafter`，最后把运行时、草稿器和 `tier::Store` 交给 `Loop`。模型族的差异被隔离在 `ModelRuntime` 接口后面，上层只调用 `prefill*` 与 `decode*`。

| 主要用法 | 触发条件 | 输入 → 输出 | 边界 |
| --- | --- | --- | --- |
| 打开引擎 | `open_engine(options)` | CLI 选项 → 初始化完成的 `LiveEngine` | 规划不可行或 CUDA/权重失败则构造抛错 |
| 普通生成 | `Engine::generate()` | `Prompt`、采样、停止 token → 回调 token 与 `GenerateStats` | 取消与失败由调用方传入的 `CancelToken` 和异常处理 |
| 冷却/唤醒 | `sleep_to_ram()`、`wake_from_ram()` | 常驻显存 ↔ host RAM | 只路由层调用；需要引擎实现支持 |
| 统计与清理 | `live_stats()`、`clear_caches()` | 查询、清 L1/L2/L3 | 与生成共享资源，清理必须等空闲或排空 |

```mermaid
flowchart TD
  accTitle: open_engine 装配顺序与硬约束
  N0["open_engine()"]
  N1["Options"]
  N2["显存计划"]
  N3["ModelRuntime"]
  N4["Drafter"]
  N5["tier::Store"]
  N6["Loop"]
  N0 -->|"读取 CLI Options"| N1
  N1 -->|"先推导显存计划"| N2
  N2 -->|"硬约束 先规划后构造"| N3
  N3 -->|"可选构造 Drafter"| N4
  N3 -->|"准备 tier::Store"| N5
  N0 -->|"最后把运行时等交给 Loop"| N6
```

读图目标：`open_engine()` 的装配顺序，为什么“先规划再构造运行时”是硬约束。

```mermaid
flowchart TD
    accTitle: open_engine 如何装配 LiveEngine
    A([open_engine]):::entry --> B[解析模型与 GPU]:::core
    B --> C[规划显存与容量]:::core
    C --> D[打开模型运行时]:::core
    D --> E[构造 Drafter]:::core
    E --> F[构造 Loop 与 Store]:::core
    F --> G([返回 Engine]):::ok
```

`register_builtin_models()` 在首次打开引擎时注册六个模型家族；`plan_engine_memory()` 先算清上下文、KV、槽位与草稿空间，再让 `models::open_model()` 创建运行时。顺序反了，权重与 CUDA Graph 很难回滚。

```cpp
// include/seppia/engine.h — Prompt 与 Engine::generate（节选，注释为讲解补充）
struct Prompt {
    std::span<const int32_t> ids;
    std::span<const PromptImage> images;  // 图像按 token 位置随 prompt 进入
    std::array<int, 4> checkpoint_splits{0, 0, 0, 0};
    int checkpoint_split_count = 0;
    uint64_t tenant_ns = 0;
};

virtual GenerateStats generate(
    const Prompt& prompt, int max_new_tokens, const Sampling& sampling,
    std::span<const int32_t> stop_ids,
    const std::function<bool(std::span<const int32_t>)>& on_tokens,
    CancelToken cancel = {},
    const std::function<void(int reused_tokens, int cache_created_tokens)>& on_prefill = {},
    const std::function<void(std::span<const TokenLogprob>)>& on_token_logprobs = {},
    const std::function<void(int done, int total)>& on_prefill_progress = {}) = 0;
```

`on_tokens` 返回 `bool`：返回 `false` 会让生成循环停止。这个接口把“何时停”留给调度器，把“怎么产生下一个 token”留给模型运行时；`Engine` 只承诺返回统计，不承诺走哪条优化路径。`Prefill`/`decode` 是否用 CUDA Graph、是否走草稿模型，取决于启动时的模型族与显存规划。

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 启动时完成模型族、显存和优化路径选择；运行期通过稳定接口调用，不引入请求级插件发现。 |
| 不变量 | 常驻权重、KV 地址空间与主要工作区在启动期规划或绑定；KV 页可按 VMM 增长，图像瞬态工作区仍按块分配。`Loop` 持有运行时引用，不允许运行时先析构。 |
| 迁移实践 | 把“装配”与“执行”分开，适合驱动、编解码器、推理后端等多实现系统。代价是启动复杂度上升；更简单的替代是每个请求重新初始化。最小契约是“运行时比执行循环活得久，生成前完成资源规划”。 |
| 边界测试 | 用不存在的模型路径和不可行显存预算调用 `open_engine()`，预期在监听端口前失败；再用 CPU 侧测试用 `FakeEngine` 验证协议与队列，不把 GPU 行为混进协议测试。 |

#### 设计与实践：调度与执行

| 项 | 内容 |
| --- | --- |
| 分工 | `Scheduler` 守住入口容量与结果通道，`Loop` 守住 slot 与 GPU 步进，`ModelRuntime` 守住模型前向。 |
| 共同保证 | 任意时刻每个 slot 只属于一个请求；请求结束、取消或异常都回到同一回收路径；GPU 不被 HTTP 线程直接调用。 |
| 设计取舍 | 用两层并发（Scheduler worker + Loop 单 worker）换取“HTTP 可以阻塞等待、GPU 仍然单写”的简单性。代价是线程多了一层唤醒；更简单的替代是 HTTP 线程直接入 Loop 队列。 |
| 可迁移实践 | 把“计算资源所有权”与“请求等待”分开，可以让调度策略独立演进。代价是统计与取消要跨线程传递；最小契约是“资源只有一个写者，等待者只读状态”。 |
| 边界测试 | 并发提交多于槽位的请求，验证前 N 个占据 slot、后者留在等待队列；断开一个运行中的客户端，验证 slot 与 KV 页引用被回收，后续请求可准入。 |

### 子系统三：分页 KV 与前缀存储

这一层回答“哪些 token 的 KV 可以复用，复用到什么程度，放不下时挪到哪里”。`KvPool` 管理当前进程内的物理页与前缀树；`tier::Store` 管理离开 GPU 的条目。两者都把“页/条目”当作可验证的资源，而不是只按 prompt 做一次字符串比较。

#### 组件：KvPool

`KvPool` 把 KV 切成固定 token 数的页。每条活跃请求用一个 `ActiveSlot` 保存逻辑页序列；前缀树节点把“相同 token 前缀 + 相同租户 + 相同图像摘要”的页串起来。页有引用计数，追加写共享页前必须 COW；完整页只有在 `seal_pages()` 后才进入可复用的前缀树。

| 主要用法 | 触发条件 | 输入 → 输出 | 失败 / 约束 |
| --- | --- | --- | --- |
| 查询前缀 | 请求准入前 | prompt、图像摘要、租户 → 页 ID、命中 token 数、可复制尾页 | 最多匹配 `prompt.size() - 1`，不把整段 prompt 完全命中 |
| 准入 slot | `admit_one()` 计算出缺口后 | 页表与匹配结果 → 活跃 slot | 槽位或页不足返回 `false`，请求留在等待队列 |
| 追加/封存 | prefill 或 decode 推进 | 逻辑页 → 新页、可去重的前缀节点 | 无空闲页先驱逐；写共享页必须 COW |
| checkpoint / 抢占 | 请求完成、被抢占或为 seal 格式保存前缀 | slot 的页 → checkpoint 或释放 | 页面引用计数必须回到零才能复用；被抢占请求回到队首 |
| 缓存隔离 | `cache-isolation` | `global`、`tenant`、`off` → 不同的哈希盐与复用范围 | `off` 时不做跨请求复用；租户模式要求相同 tenant |

读图目标：前缀命中、页引用和追加写之间的关系，为什么共享页不能直接改。

```mermaid
flowchart TD
    accTitle: 一个请求如何匹配并封存 KV 页
    A([prompt token]):::entry --> B[按页切分]:::core
    B --> C{前缀树命中}:::core
    C -->|否| D[分配新页]:::warn
    C -->|是| E[引用加一]:::ok
    D --> F[写入并封存]:::core
    E --> G{改写共享页}:::core
    G -->|是| H[[复制新页]]:::async
    G -->|否| F
    H --> F
```

`match_prefix()` 的路径查找由 `page_chain_hash` 作为索引，但不会只相信哈希：命中节点还要比较租户、镜像摘要和整页 token 的 `memcmp`。因此 64 位链式哈希的碰撞只会增加桶内比较，不会直接返回错误页。图像 token 的占位符会重复，真正区分两张图的是 `ImageDigest`；这也是前缀页可以安全复用于多模态请求的前提。

```mermaid
flowchart TD
  accTitle: 最大匹配为何留一个未命中 token
  N0["最大匹配 token 数"]
  N1["prompt.size() - 1"]
  N2["min_prefix_align"]
  N3["设计推断"]
  N4["prefill 至少一步"]
  N5["下一步 logits"]
  N6["drafter 前缀对齐"]
  N0 -->|"源码截断"| N1
  N1 -->|"向下对齐"| N2
  N1 -->|"原因未注明"| N3
  N3 -->|"推断 留一未命中 token"| N4
  N4 -->|"产生下一步 logits"| N5
  N4 -->|"与前缀对齐"| N6
```

源码把最大匹配 token 数截在 `prompt.size() - 1`，并向下对齐到 `min_prefix_align_tokens`。**这是源码事实；原因在材料中没有注释说明。** 从调用链看，留一个未命中 token 能让 prefill 至少运行一步、产生下一步 logits，并让 drafter 与前缀对齐；这是合理的设计推断，不是作者声明。

```cpp
// src/engine/kv_pool.cpp — KvPool::match_prefix（节选，注释为讲解补充）
if (cfg_.isolation == tier::CacheIsolation::off || prompt.size() <= 1) return {};
const uint64_t eff_tenant = effective_tenant(tenant_ns);
// 末位 token 不参与匹配；当前实现对整段 prompt 的最大复用保留一个 token 的截断。
const int32_t max_match_tokens =
    align_down_tokens(static_cast<int32_t>(prompt.size() - 1), cfg_.min_prefix_align_tokens);
if (max_match_tokens <= 0) return {};
const int32_t max_match_pages = max_match_tokens / cfg_.page_tokens;

while (matched_pages < max_match_pages) {
    const int32_t tok_off = matched_pages * cfg_.page_tokens;
    // 哈希只负责找桶；节点命中还要比较 tenant、image digest 与 token 内容。
    const int32_t child_id =
        find_child_at_page_locked(cur, cur_hash, eff_tenant, tok_off, prompt, images);
    if (child_id == k_invalid_node) break;
    const RadixNode& child = nodes_[static_cast<std::size_t>(child_id)];
    const int32_t edge_matched = match_edge_pages_locked(
        child, tok_off, std::min(static_cast<int32_t>(child.pages.size()),
                                 max_match_pages - matched_pages),
        prompt, images);
    matched_pages += edge_matched;
    if (!(edge_matched == static_cast<int32_t>(child.pages.size()))) break;
    cur = child_id;
    cur_hash = child.page_chain_hashes.back();
}
```

*上方注释为讲解补充；为便于阅读，摘录把 `path_pages` 等记录边长的变量删去了。*

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 页是引用计数对象；前缀树只是可丢弃的索引；slot 是请求与页序列之间的绑定。 |
| 不变量 | 共享页只读；COW 后新页引用为一；槽位活跃时页不会被释放；匹配必须经过租户、图像摘要与 token 复核。 |
| 迁移实践 | 任何“共享缓存 + 可写追加”的系统都需要把“对象身份、引用计数、写时复制”分开。代价是页表与回收路径变复杂；更简单的替代是每个请求独占缓存、结束时整体丢弃。最小契约是“共享对象的写操作必须能回答‘我是否独占’”。 |
| 边界测试 | `test_leave_one_token_and_checkpointed_branch_mode` 验证 65 token 的 prompt 最多复用 64；`test_50k_op_fuzz_cow_lifo_preempt_and_monotonic_shrink` 在高频 COW/抢占/收缩后检查页引用与槽位不变量。 |

#### 组件：tier::Store 与 Host/Disk 停放

`tier::Store` 是“离开 GPU 的 KV 与运行时上下文”的抽象存储。Host 实现把快照写入 pinned host slab；磁盘实现把同一份快照写成带 header、校验与 payload 的文件。它既不解释模型，也不决定是否该复用；只按 `Entry` 与字节存储，把选择权留给 `Loop`。

| 主要用法 | 入口 | 输入 → 输出 | 约束 |
| --- | --- | --- | --- |
| GPU ↔ Host | `park()`、`restore()` | `Entry` + device spans → 条目 ID；恢复写回 spans | 需要 CUDA stream；host 与 device 的搬运由 CUDA event 排序 |
| 字节 ↔ Disk | `park_bytes()`、`restore_bytes()` | `Entry` + 字节 → 条目 ID；读回字节 | 受磁盘预算与 LRU 约束；header 带指纹与校验和 |
| 查询 | `find_prefix()` | prompt、最小 token 数、租户、镜像摘要 → 最长匹配 | 只返回候选；命中后仍要恢复并验证载荷 |
| 删除/清理 | `remove()`、`clear(mask)`、`flush_to_disk()` | 条目 ID、层级掩码 → 更新统计 | 清理必须让缓存索引与底层存储一致 |

读图目标：一份 KV 快照如何同时利用 host 与 NVMe 两层，何时发生淘汰。

```mermaid
flowchart TD
    accTitle: KV 快照如何进入宿主与磁盘两层
    A([结束或水位告急]):::entry --> B{已有同前缀}:::core
    B -->|是| C[跳过重复停放]:::warn
    B -->|否| D[写 Host 固定页]:::core
    D --> E{预算足够}:::core
    E -->|否| F[按 LRU 写出磁盘]:::async
    E -->|是| G([登记可恢复项]):::ok
    F --> G
```

`tier::Entry` 不只是一段 KV 字节，它还带有 `tokens`、`drafter_context`、`runtime_metadata`、`tenant_ns` 与 `image_digests`。这些字段决定了“前缀看起来一样，但运行时状态是否一样”：KV 可能来自同一段 token，却使用了不同量化、不同 drafter 或不同 adapter。缺少任何一项，恢复出来的上下文都可能是错的。

```cpp
// include/seppia/tier.h — tier::Store（节选，注释为讲解补充）
class Store {
  public:
    virtual Kind kind() const noexcept = 0;
    virtual std::optional<PrefixMatch> find_prefix(
        std::span<const int32_t> prompt, int min_tokens, uint64_t tenant_ns = 0,
        std::span<const ImageDigest> images = {}) const = 0;
    virtual std::shared_ptr<const Meta> meta(uint64_t id) const = 0;

    virtual std::optional<uint64_t> park(Entry entry, std::span<const ConstDeviceSpan> src,
                                         Stream stream, uint64_t protected_id = 0) = 0;
    virtual bool restore(uint64_t id, std::span<const DeviceSpan> dst, Stream stream) = 0;
    virtual std::optional<uint64_t> park_bytes(Entry entry, std::span<const std::byte> blob,
                                               uint64_t protected_id = 0) = 0;
    virtual bool restore_bytes(uint64_t id, std::span<std::byte> out_blob) = 0;
    virtual void remove(uint64_t id) = 0;
    virtual void clear(TierMask mask = TierMask::all) = 0;
};
```

*上方注释为讲解补充；省略了 chunked 默认实现与统计接口。*

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | Host 与 disk 共用同一套 `Entry` 语义；`restore()` 成功不等于请求成功，调用方还要把前缀长度、页和运行时状态对齐。 |
| 不变量 | 每条快照必须带租户与镜像摘要；host 与 device 的时序由 stream/event 保证；磁盘条目必须通过 header 指纹校验。 |
| 迁移实践 | 二级缓存适合“GPU 显存贵、CPU 内存较大、NVMe 更大”的分层结构。代价是恢复可能失败、需要校验与回退；更简单的替代是只用进程内内存缓存。最小契约是“条目可验证、恢复可失败、失败可丢弃”。 |
| 边界测试 | 用 `tests/cpu/engine/loop.cpp` 的 `test_loop_3tier_warm_bg_park_force_park_and_restart` 验证重启后从磁盘恢复；用 `test_tier_evict_and_replace_detaches_kv_pool` 验证条目被替换后 KV 索引不会指向旧 ID。 |

#### 设计与实践：分页缓存与停放

| 项 | 内容 |
| --- | --- |
| 分工 | `KvPool` 管活跃页、前缀树与引用；`tier::Store` 管离开 GPU 后的快照、预算与淘汰。 |
| 共同保证 | 可复用的前提是“token、租户、图像、运行时都兼容”；任一校验失败都退回重新 prefill，而不是返回错误结果。 |
| 设计取舍 | 用更长的恢复路径换取更长上下文下的显存复用；代价是恢复失败时要重置并重新计算。更简单的替代是禁用前缀复用，直接全量 prefill。 |
| 可迁移实践 | 把缓存命中做成“候选 → 校验 → 恢复 → 成功/回退”的多步流程，避免把命中当布尔值。代价是多一次状态检查；最小契约是“失败必须能清理部分状态并回到初始态”。 |
| 边界测试 | 启动两个引擎实例，切换 KV 格式或模型 policy 后读取旧缓存：预期旧条目被 fingerprint 判为 foreign 而不恢复；再用相同配置重启，验证前缀长度与恢复统计一致。 |

## 核心运行链路

继续用前面的代码助手用例：40K tokens 的共享前缀，流式输出，随后另一个请求到达。下面把组件拆解里的调用关系串成时序，并标出状态提交点与取消责任方。

### 链路一：流式请求的准入、生成与回传

读图目标：把一次流式请求拆成“取得模型租约并进入 Loop 队列”与“token 从 Loop 回传到 SSE”两个阶段，分别看同步等待发生在哪里。

```mermaid
sequenceDiagram
    accTitle: 请求如何取得模型租约并进入 Loop 队列
    participant C as 客户端
    participant H as 接入与路由
    participant S as 调度器
    participant L as Loop

    C->>H: 提交流式聊天
    H->>H: 鉴权并取得租约
    H->>H: 解析并渲染请求
    H->>S: submit Job
    H-->>C: 开始 SSE 响应
    S->>L: generate prompt
    L->>L: 匹配前缀并准入
    Note over S,L: worker 等待生成完成
```

`start_sse()` 前，接入层已完成鉴权、租约与解析；`start_sse()` 后连接交给 HTTP reactor，但 `Scheduler` worker 仍阻塞在 `Engine::generate()`，`Loop` 也把请求放进自己的等待队列。客户端收到响应头与 GPU 仍在 prefill 可以同时发生。

```mermaid
sequenceDiagram
    accTitle: token 如何从 Loop 回传到 SSE 并结束
    participant H as 接入与 Chat
    participant S as 调度器
    participant J as Job
    participant L as Loop与运行时

    H->>J: 轮询 take
    S->>J: 等待增量
    S->>L: generate prompt
    L->>L: 前向并产出 token
    L->>S: on_tokens 回调
    S->>J: push_bounded
    J-->>H: token 批次
    H-->>H: 写出 SSE
    alt 生成完成
        L-->>S: GenerateStats
        S->>J: 记录统计并 finish
        H->>J: 取结束标志
        H-->>H: 写出结束事件
    else 生成异常
        L--xS: 抛出异常
        S->>J: fail 与状态码
        H-->>H: 写出流失败
    end
```

生成期最关键的两处同步交接：一次是 `Loop` 的 worker 把 `Request` 推到 `done`，一次是 `Scheduler` worker 从 `Engine::generate()` 返回。SSE 侧不阻塞在这些等待上，而是由 reactor 调用 `pump()`，按 `Job::take()`/`try_take()` 取增量。**HTTP 不等待 GPU，GPU 也不认识 HTTP。**

| 状态提交点 | 写入位置 | 下游可见效果 | 失败时谁负责 |
| --- | --- | --- | --- |
| 首 token 已发出 | `Loop` 回调 → `Scheduler` → `Job::push_bounded()` | SSE 消费者可 `take()` 到增量 | 若缓冲溢出，`Job` 置取消并写 `slow_loris_cancel` |
| prefill 完成 | `Job::record_prefill()` | `prefill_done` 置位，SSE 可报缓存用量 | 生成异常时 `Scheduler` 写 failure |
| 正常结束 | `Job::finish()` | `JobBatch::end` 可见，`wait_stats()` 可用 | 由 `Scheduler::run_job` 在 `Engine::generate()` 返回后调用 |
| 异常 | `Job::fail()` + `finish()` | 错误消息与状态码可见 | `Scheduler` 捕获异常，`ChatService` 映射成协议错误/流失败 |

### 链路二：客户端断连后的取消传播

读图目标：断连发生在排队期与生成期时，谁负责移除任务、置位取消和回收槽位。

```mermaid
sequenceDiagram
    accTitle: 客户端断连后取消如何传到执行层
    participant C as 客户端
    participant H as SSE会话
    participant S as 调度与 Job
    participant L as Loop

    C--xH: 断开连接
    H->>S: cancel 并 withdraw
    alt 仍在排队
        S->>S: 移除等待项
    else 正在生成
        L->>L: 检查取消
        L-->>S: 返回 cancelled
    end
    S->>S: 标记取消并 finish
    H->>H: 记录取消统计
```

排队期的取消是**移除队列项**：`withdraw()` 在调度器锁内找到并删除等待项，然后调用 `finish()`，不需要 GPU 参与。生成期的取消是**协作式停止**：`Job` 的取消原因是原子量，`CancelToken` 只是指向它的只读视图；`Loop` 在每次分块或解码步之间检查它，`Engine` 把检查带到 prefill/decode 内部。

```mermaid
flowchart TD
  accTitle: 断连清理如何保留取消原因
  N0["on_disconnect()"]
  N1["设置取消"]
  N2["withdraw()"]
  N3["cancelled 统计"]
  N4["cancel()"]
  N5["compare-exchange"]
  N6["首个非零原因"]
  N7["admin_cancel 已置位"]
  N0 -->|"先设置取消"| N1
  N1 -->|"调用 withdraw()"| N2
  N2 -->|"尚未记录时补记"| N3
  N1 -->|"允许重复调用"| N4
  N4 -->|"执行 compare-exchange"| N5
  N5 -->|"只保留首个非零原因"| N6
  N7 -->|"断连不覆盖"| N6
```

响应侧的清理没有“第二次取消”问题：`SseSession::on_disconnect()` 先设置取消并调用 `withdraw()`，再在尚未记录时补一份 cancelled 统计。这里允许重复调用 `cancel()`，但通过 compare-exchange 只保留第一个非零原因；如果管理员已经置位 `admin_cancel`，后来的断连不会覆盖它。

### 链路三：Job 的生命周期

> **归纳而非源码枚举：** 源码没有 `JobState` 枚举。下图的状态名来自 `JobSnapshot::phase`（`queued`、`prefill`、`decode`）以及 `prefill_done_`、`finished_`、`failure_` 等字段；它是阅读模型，不是可直接查询的接口。

读图目标：一个 `Job` 何时处于可见状态、何时进入终态，以及取消为什么能从任何阶段进入终态。

```mermaid
stateDiagram-v2
    accTitle: Job 从排队到终止的状态归纳
    [*] --> 排队中: 提交
    排队中 --> 预填充中: worker 取走
    排队中 --> 已取消: 撤回
    预填充中 --> 解码中: 前缀完成
    预填充中 --> 已失败: 异常
    预填充中 --> 已取消: 断连
    解码中 --> 已完成: 停止条件
    解码中 --> 已失败: 异常
    解码中 --> 已取消: 断连
    已完成 --> [*]
    已失败 --> [*]
    已取消 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 排队中 | `submit()` 成功，仍在 `waiting_` | `phase=queued`；无 GPU 占用；取消只需移除等待项 | 等待、撤回、管理取消 |
| 预填充中 | worker 取走并进入 active | `prefill_done=false`；首 token 尚未提交；`queue_wait_s` 已记录 | 等待首 token、取消、失败 |
| 解码中 | prefill 完成，开始产出 | `prefill_done=true`；token 进入 512 上限缓冲；`first_token_at` 后可计算 decode tok/s | 增量输出、停止、取消 |
| 已完成 | 达到 EOS、长度、上下文上限或停止序列 | `finished_=true`，`end_=true`，统计可读 | 读取最终结果、释放租约 |
| 已失败 | 调度器捕获异常或生成返回非法参数 | `failure_` 与状态码已写，随后 `finish()` | 协议错误或流失败 |
| 已取消 | 断连、管理取消或关闭 | 取消原因保留首个非零值；`finish_reason=cancelled` | 读取取消统计 |

状态机的关键不变量是：==终态只通过 `finish()` 公布，消费者不会在 `finished_` 之前读到完整结果==。`fail()` 只写失败字段，不把 `finished_` 置真；随后由调度器调用 `finish()`，所以 `take()` 不会把一次尚未结束的失败误当成最终结束。

## 关键机制与设计取舍

前面的组件说明了“谁拥有什么”。这一节只保留三个真正决定行为边界的机制：**准入与抢占**、**分页共享**、**跨层恢复**。它们分别对应队列、显存页和持久化状态；看懂这三者，就能把 Seppia 的骨架迁移到别的推理或流式任务系统。

### 机制：有界准入与抢占式公平

读图目标：一次 `worker_tick()` 如何在 prefill 与 decode 之间选下一步，以及 decode 信用如何改变选择。

```mermaid
flowchart TD
    accTitle: 一次 worker tick 如何在预填充与解码间取舍
    A([active 非空]):::entry --> B{存在预填充}:::core
    B -->|否| C[[合批解码]]:::async
    B -->|是| D{存在解码}:::core
    D -->|否| E[[分块预填充]]:::async
    D -->|是| F{解码额度耗尽}:::core
    F -->|是| E
    F -->|否| C
    C --> G([下一轮]):::ok
    E --> G
```

`worker_tick()` 的顺序是控制命令、准入、prefill，最后才 decode。图中的“存在预填充”和“存在解码”不是互斥状态：同一 active 列表里两类槽位并存，只要 decode 信用未耗尽，混合负载就把时间给 decode。

decode 信用用毫秒计量，`k_mixed_decode_to_prefill_ratio` 把 prefill 耗时折算成信用；这避免长 prefill 让已连接客户端长期收不到 token。信用耗尽后先跑一轮 batched decode，prefill 再继续。

读图目标：准入失败时，什么情况只等待，什么情况必须报容量错误。

```mermaid
flowchart TD
    accTitle: 准入失败何时报错何时等待
    A([尝试准入]):::entry --> B{槽位与页足够}:::core
    B -->|是| C([绑定 slot 开始执行]):::ok
    B -->|否| D{active 为空}:::core
    D -->|否| E[(留在队列等待)]:::warn
    D -->|是| X([抛出容量错误]):::danger
```

`plan::can_admit()` 同时检查槽位、待补页、可驱逐页与 active KV 比例，`admit_one()` 用 `0.92` 作为比例上限；不满足时它只返回 false，请求仍在等待队列。

只有在 active 为空且仍放不下时，`admit_one()` 才抛容量错误。于是“暂时没空间”表现为排队，而“请求本身超出容量”才会失败。

```cpp
// src/engine/plan.cpp — can_admit（节选，注释为讲解补充）
bool can_admit(const KvPoolStats& stats, int page_tokens, int unmatched_tokens,
               int headroom_tokens, double max_active_kv_ratio,
               int active_pending_prefill_pages, int newly_pinned_pages) noexcept {
    if (stats.active_slots >= stats.max_slots || page_tokens <= 0) return false;
    const int64_t pending_pages = std::max<int64_t>(0, active_pending_prefill_pages);
    const int64_t pin_pages = std::max<int64_t>(0, newly_pinned_pages);
    const int64_t need_tokens =
        static_cast<int64_t>(std::max(0, unmatched_tokens)) +
        static_cast<int64_t>(std::max(0, headroom_tokens));
    const int64_t need_pages =
        pending_pages + pin_pages + math::ceil_div(need_tokens, page_tokens);
    const int64_t evictable_cached =
        std::max<int64_t>(0, static_cast<int64_t>(stats.cached_unpinned_pages) -
                                 static_cast<int64_t>(stats.active_pinned_checkpoint_pages));
    if (static_cast<int64_t>(stats.free_pages) + evictable_cached < need_pages) return false;
    if (stats.active_slots > 0 && stats.mapped_pages > 0) {
        const double ratio =
            static_cast<double>(static_cast<int64_t>(stats.active_pages) + pending_pages) /
            static_cast<double>(stats.mapped_pages);
        if (ratio >= max_active_kv_ratio) return false;
    }
    return true;
}
```

读图目标：KV 追加失败时，抢占选择的是最老还是最新的请求。

```mermaid
flowchart TD
    accTitle: 抢占为什么先选最新准入的请求
    A([KV 分配失败]):::entry --> B{active 多于一个}:::core
    B -->|否| X([按上下文上限结束]):::danger
    B -->|是| C[找最大 admit_order]:::core
    C --> D[抢占最新准入]:::warn
    D --> E([放回队首等待]):::ok
```

`plan::victim()` 选 `admit_order` 最大的槽位，即最新准入者。源码事实是“抢占最新”；设计动机未在源码注释中出现，可推断为保护已投入大量 prefill 的旧请求。代价是新请求可能反复被抢占，源码没有优先级或老化参数来消除这种风险。

```cpp
// src/engine/plan.cpp — victim（节选，注释为讲解补充）
int32_t victim(std::span<const KvSlotSnapshot> active_slots) noexcept {
    if (active_slots.size() <= 1) return -1;
    // 保护已经积累了大量 prefill 的旧请求：先抢占最新进入的槽位。
    int32_t newest_slot = -1;
    uint64_t newest_order = 0;
    for (const KvSlotSnapshot& s : active_slots) {
        if (newest_slot < 0 || s.admit_order > newest_order) {
            newest_slot = s.slot_id;
            newest_order = s.admit_order;
        }
    }
    return newest_slot;
}
```

| 取舍 | 得到什么 | 放弃什么 |
| --- | --- | --- |
| 队列满即返回 503 | GPU 不被无界请求拖垮；客户端能尽快重试 | 瞬时突发流量需要客户端退避 |
| decode 信用额度 | 已有流不会因长 prefill 长时间无 token | prefill 的完成时间被拉长 |
| 抢占最新请求 | 保护已投入较多计算的旧请求 | 新请求可能饥饿；没有老化机制 |
| 准入失败留在队首 | 避免把“暂时不够”误报成客户端错误 | 客户端感知为排队延迟，需要超时与观测 |

```mermaid
flowchart TD
  accTitle: 最小准入如何验证竞争与回收
  N0["请求一"]
  N1["请求二"]
  N2["KV 配额检查"]
  N3["max_slots"]
  N4["active"]
  N5["队列"]
  N6["active 与占用页数"]
  N0 -->|"进入准入"| N2
  N1 -->|"竞争同一 slot"| N2
  N2 -->|"检查 max_slots"| N3
  N3 -->|"active 为空才报容量错误"| N4
  N1 -->|"第二个在队列等待"| N5
  N0 -->|"第一个释放后放行"| N5
  N5 -->|"观察 active 与占用页数恢复"| N6
```

**最小实现启示：** 如果只复刻一个简化版本，先保留三件事：一个 `max_slots`、一个 KV 配额检查、一个“只有 `active` 为空才报容量错误”的区分。测试时让两个请求竞争一个 slot，再让第二个在队列里等待第一个释放，观察 `active` 与占用页数恢复；这比先实现复杂优先级更能暴露回收错误。

### 机制：分页 KV 的共享、封存与 COW

读图目标：`KvPool` 内部的页、前缀节点、活跃槽位与 checkpoint 是怎样互相引用，以及写共享页时谁负责复制。

```mermaid
erDiagram
    accTitle: 分页 KV 的核心对象关系
    ACTIVE_SLOT }o--o{ PAGE_SLOT : pins
    RADIX_NODE ||--o{ PAGE_SLOT : owns
    RADIX_NODE ||--o| SEAL_CHECKPOINT : seals
    ACTIVE_SLOT {
        int request_id
        int sealed_pages
    }
    PAGE_SLOT {
        int refcount
        int radix_node
        int checkpoint_slot
        bool is_in_free_heap
    }
    RADIX_NODE {
        uint64 last_used_tick
        int checkpoint_slot
        uint64 tier_store_id
        int self_pin_count
    }
    SEAL_CHECKPOINT {
        int sealed_node_id
        int sealed_pages
    }
```

*这些是 `KvPool` 的内部结构，不是数据库表；`PAGE_SLOT` 与 `RADIX_NODE` 的实例标识是 `pages_`、`nodes_` 数组下标，不是结构体字段。*

`seal_pages()` 只封存完整页，把页挂到以前缀为边的节点；同前缀页会去重，长节点在边缘分裂。`refcount` 记录活跃 pin 数，节点另有 `self_pin_count`；未封存页归零回 free heap，已封存页归零后成为可驱逐缓存，直到 LRU 淘汰。

`cow_page()` 只有 `refcount == 1` 且 `radix_node == -1` 才原地改写，否则先分配新页、切换逻辑页并解除旧绑定。==封存后的共享页只读，追加写必须先 COW==，否则一个请求的 decode 会污染其他请求的 KV。

```cpp
// src/engine/kv_pool.cpp — KvPool::cow_page（节选，注释为讲解补充）
KvCowResult KvPool::cow_page(int32_t slot_id, int32_t logical_page_idx) {
    std::lock_guard lock(mu_);
    check_slot_active_locked(slot_id, "cow_page");
    ActiveSlot& slot = slots_[static_cast<std::size_t>(slot_id)];
    if (logical_page_idx < 0 || logical_page_idx >= static_cast<int32_t>(slot.pages.size())) {
        throw std::out_of_range("KvPool::cow_page: logical_page_idx out of bounds");
    }
    const int32_t old_pid = slot.pages[static_cast<std::size_t>(logical_page_idx)];
    const PageSlot& old_ps = pages_[static_cast<std::size_t>(old_pid)];
    // 独占且尚未封存：可以原地写；否则必须复制，避免改到共享页。
    if (old_ps.refcount == 1 && old_ps.radix_node == k_invalid_node) {
        return KvCowResult{old_pid, old_pid, false, true};
    }
    if (free_page_count_ < 1) evict_pages_locked(1);
    if (free_page_count_ < 1) return KvCowResult{old_pid, -1, false, false};

    const int32_t new_pid = pop_free_page_locked();
    unpin_page_locked(old_pid);
    slot.pages[static_cast<std::size_t>(logical_page_idx)] = new_pid;
    slot.sealed_pages = std::min(slot.sealed_pages, logical_page_idx);
    return KvCowResult{old_pid, new_pid, true, true};
}
```

```mermaid
classDiagram
  accTitle: 封存匹配与共享校验的边界
  class N0["去重与分裂"]
  class N1["封存"]
  class N2["稳定节点"]
  class N3["match_prefix()"]
  class N4["非完整边"]
  class N5["tenant 与 image"]
  class N6["hash 与复核路径"]
  class N7["global 共享模式"]
  N1 ..> N0 : 仅在封存时
  N1 ..> N2 : 产出稳定节点
  N3 ..> N2 : 读取
  N3 ..> N4 : 仅共享前几页时停
  N5 ..> N6 : 纳入 hash 与复核
  N7 ..> N6 : 仍校验 token 与 image
```

这里有两个容易漏掉的边界。第一，**去重与分裂**只发生在封存时，`match_prefix()` 读到的是已经稳定的节点；如果两个节点只是共享前几页，边缘匹配会停在非完整边，不会把未封存的部分当命中。第二，**租户与图像**都在 hash 与复核路径里；`global` 共享模式只是不把 tenant 当隔离维度，并不跳过 token 和 image 的正确性校验。

| 选择 | 收益 | 代价 |
| --- | --- | --- |
| 固定 token 页 | 复用与回收的粒度可控，适配分页 KV 内核 | 页边界可能落在长 prompt 中间，匹配需要对齐 |
| 共享节点去重 | 相同前缀只存一份 KV | 封存时要做节点分裂与页引用调整 |
| COW | 多请求可以安全共享只读前缀 | 分配失败时本次追加必须回退，不能半写 |
| 非加密 64 位链哈希 | 查找快、实现轻 | 必须用 token/memcmp 复核，不能把哈希当相等 |

```mermaid
sequenceDiagram
  accTitle: 共享第一页如何验证 COW 与删除
  participant N0 as "固定页与页表"
  participant N1 as "refcount"
  participant N2 as "COW"
  participant N3 as "请求一"
  participant N4 as "请求二"
  participant N5 as "第一页"
  participant N6 as "KV"
  participant N7 as "删除请求一"
  N3 ->> N5 : 共享第一页
  N4 ->> N5 : 共享第一页
  N5 ->> N0 : 经页表映射
  N0 ->> N1 : 记录引用计数
  N3 ->> N2 : 追加不同 token
  N4 ->> N2 : 追加不同 token
  N2 ->> N6 : 一个写不改另一 KV
  N7 ->> N1 : 递减引用
  N1 ->> N4 : 另一请求仍可解码
```

**最小实现启示：** 复刻时先做“固定页 + 页表 + refcount + COW”，前缀树可以先用哈希表桶做第一步。验证用例不要只测命中：要构造两个请求共享第一页、分别追加不同 token，断言一个写不会改变另一个的 KV，再删除其中一个并检查另一请求仍可解码。

### 机制：跨层前缀停放与恢复回退

读图目标：一次前缀恢复失败后，系统如何区分“暂时取不到”“被别的请求淘汰”“数据损坏”，并把槽位带回一个可继续 prefill 的状态。

```mermaid
stateDiagram-v2
    accTitle: 前缀恢复失败如何安全回退
    [*] --> 查找命中
    查找命中 --> 从头预填充: 未命中
    查找命中 --> 恢复页: 命中
    恢复页 --> 采用前缀: 成功
    恢复页 --> 回退重置: 失败
    回退重置 --> 从头预填充
    采用前缀 --> [*]
    从头预填充 --> [*]
```

| 状态 | 进入条件 | 约束 | 结果 / 下一步 |
| --- | --- | --- | --- |
| 查找命中 | 进程内页表或 `tier::Store` 找到候选 | 候选需 token、租户、图像匹配；恢复还要运行时兼容 | 得到 `matched_tokens` 与条目 ID |
| 恢复页 | 元数据存在，已为恢复预留页 | 可能被 LRU 淘汰或遇到瞬时分配失败 | 成功进入采用前缀；失败进入回退 |
| 采用前缀 | `restore_pages()` 成功，运行时与 drafter 对齐 | `start_pos = matched_tokens`，统计记为 `parked` | 只 prefill 后缀 |
| 回退重置 | 恢复失败，或条目已不在 Store | 清掉部分页、移除损坏条目、重置 slot | 从位置 0 开始 |
| 从头预填充 | `start_pos=0`，`runtime_.reset_slot()` | 不复用旧 KV，但保持请求本身可完成 | 产出正确结果 |

恢复的第一步是判断“这份数据还属于当前引擎吗”。`tier::Fingerprint` 把模型、权重策略、编辑、drafter、KV 格式、页大小、布局版本与 recurrent state dtype 放在一起；磁盘头也写同一结构，不等即判 `foreign`，连候选都不会进入。

```cpp
// include/seppia/tier.h — tier::Fingerprint（注释为讲解补充）
struct Fingerprint {
    uint64_t model_hash = 0;
    uint64_t policy_hash = 0;   // 权重格式/逐层策略
    uint64_t edit_hash = 0;     // ablation / steering 计划
    uint64_t drafter_hash = 0;  // 草稿模型与上下文布局
    kv::Format kv_format = kv::Format::int8;
    uint32_t layout_version = 5;
    uint32_t kv_page_tokens = 16;
    RecurrentStateDtype recurrent_state_dtype = RecurrentStateDtype::fp32;
    constexpr bool operator==(const Fingerprint&) const noexcept = default;
};

// src/tier/disk.cpp — inspect_file（一行判定）
if (hdr->fingerprint != fingerprint_) return {InspectStatus::foreign, std::nullopt};
```

即使指纹匹配，恢复仍可能失败。`admit_one()` 区分暂时淘汰或仍有元数据（保留条目、裁剪槽位、从 0 开始）与损坏（从索引摘除，必要时删文件）；瞬时 OOM 只记性能 note。最后统一 `reset_slot`，避免留下半恢复状态。

```cpp
// src/engine/loop.cpp — Loop::admit_one（回退分支节选，注释为讲解补充）
} else {
    const bool still_in_store = (store_ != nullptr && store_->meta(active_hit.id) != nullptr);
    // 条目已消失或已损坏：KV 索引不能继续指向它；损坏项尽量从 Store 删除。
    if (!still_in_store || corrupt_restore) {
        kv_pool_.detach_tier_entry(active_hit.id);
        if (corrupt_restore && still_in_store) {
            try {
                store_->remove(active_hit.id);
            } catch (...) {
            }
        }
    }
    kv_pool_.trim_tail_pages(slot_id, 0);
    std::vector<int32_t> fresh;
    SEPPIA_CHECK(kv_pool_.reserve_slot_pages(slot_id, 1, fresh),
                 "engine::Loop::admit_one: failed to reserve fallback page after tier restore");
    start_pos = 0;
    reuse = ReuseMode::none;
    fence_park_slot(models::SlotRef{slot_id, models::SlotKind::active});
    runtime_.reset_slot(slot_id);
}
```

```mermaid
flowchart TD
  accTitle: zdr 如何关闭 KV 复用与停放
  N0["--zdr"]
  N1["apply_zdr()"]
  N2["tier.host_mode"]
  N3["磁盘目录与预算"]
  N4["cache_isolation"]
  N5["零留存模式"]
  N6["跨请求 KV 复用与前后缀停放"]
  N0 -->|"触发"| N1
  N1 -->|"设为 disabled"| N2
  N1 -->|"清除"| N3
  N1 -->|"设为 off"| N4
  N2 -->|"构成"| N5
  N3 -->|"构成"| N5
  N4 -->|"构成"| N5
  N5 -->|"从源头关闭"| N6
```

**安全边界。** `--zdr` 会把 `tier.host_mode` 设为 disabled、清除磁盘目录与预算，并把 `cache_isolation` 设为 off（`src/cli/models_preset.cpp` 的 `apply_zdr()`）。这意味着零留存模式不是“少写日志”，而是从源头关闭跨请求 KV 复用与前后缀停放；如果业务需要“日志不留存但缓存可用”，需要单独评审租户隔离与缓存内容策略，不能只靠 `--zdr` 的近似语义。

| 选择 | 收益 | 代价 |
| --- | --- | --- |
| 恢复前做完整 Fingerprint | 模型/量化/草稿变化不会串用 KV | 重启后旧缓存全部失效，冷启动更慢 |
| 恢复失败回退 reset | 正确性优先，请求仍可完成 | 丢掉了本可部分复用的计算 |
| 损坏条目摘除并删除 | 防止错误条目被反复命中 | 需要额外 I/O 与索引维护 |
| 租户隔离与图像摘要 | 多租户和多模态共享更安全 | 命中率下降，哈希与比较成本上升 |

**最小实现启示：** 不要把“找得到”写成“可以用”。最小版本至少要有三层判断：版本/配置指纹、条目是否仍在、载荷是否完整；恢复失败时保留请求并重置 slot，而不是把异常抛给客户端。测试时在恢复前故意替换模型格式或删除一个 KV 文件，预期新请求走全量 prefill，且统计里的 `reuse` 回到 `none`。

## 实践建议与设计启示

这一节把上面的约束收束成三件事：怎样最小接入，怎样做选型，怎样排障。三者分开画图，避免把“部署决策”和“故障定位”混成同一棵树。

### 最小接入：文件、配置与进程边界

读图目标：最小可用部署包含哪些进程边界与存储，哪些是可选的。

```mermaid
flowchart TD
    accTitle: 最小接入的进程与存储边界
    subgraph client[调用方]
        C([OpenAI 兼容客户端]):::entry
    end
    subgraph host[单台主机]
        subgraph proc[seppia 进程]
            H[HTTP 端口]:::core
            R[模型路由]:::core
            L[调度与 Loop]:::core
        end
        G[GPU 显存]:::external
        P[(Host pinned KV)]:::store
        D[(NVMe KV 目录)]:::store
    end
    C -->|HTTP| H
    H --> R --> L
    L --> G
    L --> P
    L --> D
```

构建入口是 `CMakePresets.json`：`sm86`、`sm89`、`sm120`、`sm121` 选择 GPU 架构，`cpu-tests` 关闭 CUDA 只构建 CPU 库与测试。运行时只需要一个 `seppia serve` 进程、一个模型路径和可选的 KV 停放目录；不需要独立的推理服务或数据库。Host pinned KV 与 NVMe 目录都是可选的，且都受显存/内存/磁盘预算约束。

```bash
# 构建与 CPU 测试。架构 preset 按显卡选择，例：RTX 4090 用 sm89。
cmake --preset sm89
cmake --build --preset sm89 -j
cmake --workflow --preset cpu-tests

# 最小服务：模型可来自本地 Safetensors 目录或 GGUF 文件。
./build/sm89/seppia serve "$MODEL" --model-id local --ctx auto

# 用 OpenAI Chat Completions 入口验证。
curl -sS http://127.0.0.1:8003/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"local","messages":[{"role":"user","content":"解释 KV cache"}],"stream":false}'
```

*命令中的 `$MODEL` 由你替换为模型路径；`--ctx auto` 让启动期显存规划决定上下文容量，避免手填一个放不下的值。*

### 选型：先量约束，再动参数

读图目标：在“多租户、显存、延迟”三个约束下，优先调整哪组旋钮。

```mermaid
flowchart TD
    accTitle: 部署参数如何从约束推导
    A([开始部署]):::entry --> B{是否多租户}:::core
    B -->|是| C[启用租户隔离]:::core
    B -->|否| D[共享前缀缓存]:::warn
    C --> E{显存是否紧张}:::core
    D --> E
    E -->|是| F[降低 KV 位宽或启用停放]:::warn
    E -->|否| G[先用默认配置]:::ok
    F --> H([压测 TTFT 与 ITL]):::ok
    G --> H
```

选型不要从“最大 batch”开始，而要从可观测目标开始：如果目标是交互式 ITL，先减少 `max-batch` 或设置 `itl-target-ms`，观察是否以更多 waiting 换到了更平稳的 token 间隔；如果目标是共享前缀命中，先保证请求确实共享前缀，再决定 `cache-isolation`；如果是多租户，优先租户隔离与 API key，而不是全局共享缓存。

- **多租户**：`--api-key-file` 配合 `--cache-isolation tenant`；需要“不保留、不复用”时再考虑 `--zdr`。代价是缓存命中率下降，换租户隔离与跨请求数据边界。
- **显存紧张**：先确认模型支持的 KV 格式，再启用 host/disk 停放；代价是恢复时的 I/O 与失败回退。没有足够磁盘/内存时，停放可能退化为禁用。
- **接口延迟**：`--itl-target-ms` 与 `--max-batch` 是互相牵制的；调大 batch 提升聚合吞吐，但会增加单请求等待与调度复杂度。

### 排障：从症状回到资源

读图目标：首 token 慢或缓存命中低时，先看哪一层，不要直接改采样参数。

```mermaid
flowchart TD
    accTitle: 首 token 变慢时按症状排查
    A([首 token 变慢]):::entry --> B{排队时间高}:::core
    B -->|是| C[检查队列与并发]:::warn
    B -->|否| D{复用 token 为零}:::core
    D -->|是| E[检查前缀与隔离]:::warn
    D -->|否| F{显存接近上限}:::core
    F -->|是| G[检查停放与抢占]:::warn
    F -->|否| H[检查分块预填充]:::warn
```

先看排队，而不是先看 GPU：`in_flight()` 返回的 `JobSnapshot` 带 `queue_wait_s`、`phase`、`prompt_tokens` 与复用 token 数；日志在请求结束时也会打印 `reuse=... reused=... prefilled=...`。若 `queue_wait_s` 高，检查 `max_queue` 与 `max_slots`，以及是否有长请求长期占据槽位；若 `reused` 长期为零，检查请求前缀是否真的相同、租户隔离是否过严、图片摘要或 checkpoint 格式是否让候选失效。

```mermaid
flowchart TD
  accTitle: TTFT 慢且显存水位高如何排查
  N0["抢占或停放接近上限"]
  N1["并发过高"]
  N2["KV 位宽或上下文过长"]
  N3["TTFT 仍慢"]
  N4["分块预填充与图像 token"]
  N5["图像任务回退块边界"]
  N6["prefill 让出 GPU 时间"]
  N0 -->|"区分"| N1
  N0 -->|"区分"| N2
  N1 -->|"均正常时"| N3
  N2 -->|"均正常时"| N3
  N3 -->|"再查"| N4
  N4 -->|"可能"| N5
  N4 -->|"查 itl-target-ms"| N6
```

若 `preemptions` 增长或 `parking.used_bytes/budget_bytes` 接近上限，说明显存水位在通过“抢占/停放”维持；此时要区分是并发过高还是 KV 位宽/上下文过长。若这些都正常但 TTFT 仍慢，再查分块预填充与图像 token：图像任务可能让 prefill 块边界回退，而 `itl-target-ms` 会让混合负载中的 prefill 让出 GPU 时间。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 单 GPU 的 KV 与权重共享显存 | 单一写者拥有可变的页/槽位；其他层只通过接口请求 | 多 GPU 或多进程时要引入分区/所有权转移，不能只复制一个 `KvPool` | 两请求竞争一个槽位，检查释放后页引用归零且下一请求可准入 |
| 客户端连接可能随时断开 | 取消令牌跨层传递；排队中移除、运行中协作停止 | WebSocket/gRPC 需把断连事件映射成同一 `CancelReason`，并处理半开连接 | 在 prefill 与 decode 两个时点断连，检查 `cancelled` 与资源回收 |
| 单个模型、有限显存 | 准入前检查 KV 水位与槽位；容量不足返回 503 | 多租户/多模型需要把配额按租户或卡分组，防止一个模型的事件循环饿死其他模型 | 饱和队列下提交新请求，预期 503/queue_timeout 而不进入 GPU |
| 长上下文带来大量重复前缀 | 页级共享 + 只读封存 + COW；匹配要复核 token/租户/图像 | 页大小、注意力窗口和位置编码改变时，哈希键与恢复格式要重算版本 | 两个请求共享前缀后分支，检查一个请求的解码不改变另一个的 KV |
| 进程重启后 host/磁盘仍有 KV | 指纹校验 + 恢复失败回退 + 损坏条目摘除 | 模型升级、量化切换、tokenizer 变动都会让旧条目失效；需要显式缓存版本策略 | 修改 KV 格式/模型 policy 后重启，预期旧条目被跳过；同配置重启则应命中 |
| 多协议与工具调用输出 | 协议适配器与生成内核解耦；工具只是约束与输出格式 | 若服务端新增工具执行，必须把它做成独立子系统，不能塞进 `SseWriter` 或模型适配器 | 工具 schema 编译失败返回 400；工具调用流能完整闭合且不触发服务端执行 |

最值得复用的是**资源边界的表达方式**：显式准入、引用计数与 COW、可失败的恢复流程。它们比特定内核更可迁移；若只复制“大锁保护所有状态”，加入并发客户端或长上下文时会重新遇到页回收、取消与恢复问题。

## 参考来源

### 相关高星 GitHub 仓库

- [vllm-project/vllm](https://github.com/vllm-project/vllm)：对照工业级 PagedAttention、连续批处理与自动前缀缓存，理解 Seppia 的分页/准入选择在更大系统中的位置。
- [sgl-project/sglang](https://github.com/sgl-project/sglang)：RadixAttention 与前缀树的另一条实现路线，适合对照 Seppia 的页表加链式哈希方案。
- [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp)：C/C++ 单仓库推理与 GGUF 生态，适合比较 Seppia 的静态库边界、构建取舍与模型格式支持。

### 相关深度文章与官方资料

- [Orca: A Distributed Serving System for Transformer-Based Generative Models](https://www.usenix.org/conference/osdi22/presentation/yu)：iteration-level scheduling 与 selective batching 的原始论文，帮助理解连续批处理为何要按步调度。
- [Efficient Memory Management for Large Language Model Serving with PagedAttention](https://arxiv.org/abs/2309.06180)：PagedAttention 的论文，解释分页 KV、块共享与内存浪费问题。
- [vLLM: Automatic Prefix Caching](https://docs.vllm.ai/en/latest/design/prefix_caching.html)：块哈希、多模态摘要与缓存隔离的工程说明，可与 Seppia 的 `KvPool` 对照。
- [NVIDIA CUDA Programming Guide: CUDA Graphs](https://docs.nvidia.com/cuda/cuda-programming-guide/04-special-topics/cuda-graphs.html)：图捕获、实例化与条件节点的官方语义，帮助理解 Seppia 将 decode/prefill 图化时的边界。
