---
slug: inferrax-single-engine-thread
title: Inferrax：单引擎线程、有界专家驻留与可回滚前缀缓存
summary: 从一条 OpenAI SSE 请求出发，拆解 Inferrax 如何用 Rust 单引擎线程串行化 Metal 状态，以 plan/commit 调度和语义检查点前缀缓存复用解码器，并用有界 SLRU slab 把 MoE 专家驻留控制在统一内存预算内。
topics:
- open-source
tags:
- rust
- runtime
- architecture
- streaming
- anthropic-api
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/erfanzar/inferrax
  references:
  - https://deepwiki.com/erfanzar/inferrax
  generated_at: 2026-12-24T08:26:11.750Z
---

## 核心结论

- **单写者**：所有模型前向、解码器状态和专家 slab 由 `inferrax-engine` 线程独占，HTTP 线程只做协议与 token 化。==同一时刻只有一个线程能够推进模型状态==。
- **同步准入、异步出流**：提交请求时阻塞等待一次 `CacheLookup` 确认，随后通过独立通道接收 `TokenEvent`。等待与生成被刻意拆成两个阶段。
- **计划提交**：`Scheduler` 把 `EngineCore::schedule` 的计划交给模型执行，再调用 `commit` 提交结果。单请求模型错误只终止该请求，内部集成错误让整个调度器永久停写。
- **两套复用**：`EngineCore` 关闭分页前缀缓存；由外层 `Scheduler` 保存热 `Decoder` 与语义检查点快照，按 token、图像键和解码位置回滚复用。
- **有界驻留**：MoE 专家不整模型加载，而是按路由读取到固定预算的 Metal slab，用 SLRU 保护热点。==预算覆盖排队、读取中和已就绪的专家字节==。

## 背景

Inferrax 面向 Apple Silicon/macOS：Rust 负责加载、调度与协议，Metal 负责矩阵计算，权重经只读 mmap 访问。README 用 95B-A7B MoE 说明核心矛盾：**权重、KV/递归状态、共享缓存与专家缓存共用统一内存**，问题不只是算力不足。

| 约束 | 在代码中的表现 | 迫使出的设计 |
| --- | --- | --- |
| 统一内存没有独立显存 | `Checkpoint`、`ExpertCache`、逐请求 `Decoder` 共用物理内存 | 预算硬上限，按需加载，不整模型常驻 |
| MoE 每 token 只激活少量专家 | 路由先选 expert ID，再按前缀请求权重范围 | 专家 slab 缓存与 SLRU，热点保护 |
| 多轮流式对话 | 长系统提示、工具 schema、SSE、停止序列 | 热前缀复用，逐请求私有解码状态，显式取消 |
| 仅支持 Apple Silicon | README 要求 macOS 与 Metal 4.1，Metal 4.1 NAX 路径自动回退 | 计算后端与调度/协议层分离 |

一个本地代码助手会反复提交同一套系统提示和工具定义，只在末尾追加一轮用户消息；它要求首 token 尽早出现，用户按下停止时连接立即关闭。这个用例同时碰到协议解析、请求队列、连续批处理、前缀复用与资源上限，是理解 Inferrax 的最佳入口。

## 深入分析

下面的系统全景、组件拆解与运行链路，都围绕同一个“多轮流式聊天”用例展开。源码结论按 `erfanzar/inferrax` 的 `73e8659` 提交核对，设计推断会单独标注。

## 系统全景

设想本地代码助手向 `127.0.0.1:8080/v1/chat/completions` 发送 `stream: true` 的多轮请求：系统提示和工具 schema 约 6k token，本轮追加 120 token，目标模型是 Qwen4-35B-A3B 这类 MoE。只有一块统一内存，客户端还可能在生成中途断开。

读图提示：沿着箭头看一次请求如何跨过 HTTP 线程、命令队列和唯一引擎线程。

```mermaid
flowchart TD
    accTitle: Inferrax 单进程多线程的组件与依赖方向
    Client([API 客户端]):::entry
    subgraph Proc[Inferrax 单进程]
        subgraph HTTP[HTTP 线程]
            API[协议适配]:::entry
        end
        Q[(命令队列)]:::store
        subgraph ENG[引擎线程]
            S[[调度器]]:::core
            D[模型解码器]:::core
            C[(检查点缓存)]:::store
        end
    end
    Disk[(只读权重)]:::external
    Client --> API
    API --> Q
    Q --> S
    S --> D
    D --> C
    C --> Disk
```

图中的调用方向是单向的：协议适配只把已解析的 prompt token、语义检查点和生成上限交给队列；调度器是唯一能驱动解码器的组件；解码器通过检查点读取权重，检查点再落到只读 mmap。HTTP 线程可以有很多个，但模型状态只在一个引擎线程里变化，因此不存在两个请求同时修改同一组 Metal 状态或专家 slab 的竞态。

| 子系统 | 组件 | 主要功能与接口 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置与符号 |
| --- | --- | --- | --- | --- | --- | --- |
| 接入与协议 | `Server`、HTTP handlers | HTTP/1.1 解析、路由、JSON、SSE | API 客户端 | JSON → 响应或 SSE 事件 | 连接、统计；无模型状态 | `src/server.rs` `handle_connection`、`handle_openai_chat` |
| 请求交接 | `SharedState`、`EngineQueue` | 单引擎线程命令队列、同步 ack | HTTP handlers | `EngineMsg` → `CacheLookup`、`TokenEvent` | 队列、关闭标志、在途请求 | `src/server.rs` `EngineQueue`、`SharedState::submit` |
| 调度与批处理 | `Scheduler`、`EngineCore` | 准入、token budget、plan/commit、前缀缓存、推测验证 | 引擎线程 | prompt ids、checkpoints → `Event` | `Sequence`、前缀缓存、草稿统计 | `src/scheduler.rs` `submit_multimodal`、`tick` |
| 解码执行 | `Decoder`、模型状态 | 每请求 prefill/step/verify、greedy 选 token | Scheduler | token chunk → logits 或 token | 私有 KV/递归状态、`position` | `src/decoder.rs` `Decoder`；`src/qwen4.rs`；`src/mistral5.rs` |
| 权重与驻留 | `Checkpoint`、`ExpertCache` | mmap、范围读取、加载时量化、专家 slab | Decoder、模型层 | tensor 名或 expert ID → 权重视图/GPU 地址 | 只读 mmap、共享缓存、专家缓存 | `src/checkpoint.rs` `Checkpoint`；`src/experts.rs` `ExpertCache` |
| 文本适配 | `ChatTokenizer`、`StreamParser` | 模板渲染、思考/工具输出切分 | HTTP handlers | messages/tools → prompt ids；token → `OutputChunk` | 请求内解析状态 | `src/server.rs` `render_chat_multimodal`、`StreamParser` |
| 观测 | `ServerTelemetry`、`LiveStats` | `/health`、终端 HUD、吞吐与缓存统计 | HTTP、CLI | 引擎计数 → JSON 或图表 | 共享统计快照 | `src/server.rs` `LiveStats`；`src/ui.rs` |

为什么这样切？把 HTTP 解析、SSE 写入和模型执行放进同一把锁，慢客户端会拖住整套推理；把 `EngineCore` 计划与逐请求 `Decoder` 合并，单请求失败会污染批计划。以下为设计推断：代价是跨线程交接与一次 ack，换来模型状态单写者、可取消和失败隔离。

| 合并方式 | 表面收益 | 会失去的边界 | 具体故障 |
| --- | --- | --- | --- |
| HTTP 处理与引擎同线程 | 少一次队列交接 | 慢解析/慢写不阻塞 GPU | 一个客户端不发完 body，其他请求拿不到 token |
| `EngineCore` 与 `Decoder` 合一 | 少一层状态查询 | 计划与模型状态解耦、逐行失败隔离 | 一行 logits 非有限，整批计划被迫回滚 |
| 前缀复用放进核心分页表 | 可做跨请求页共享 | 每请求私有 Decoder 的所有权清晰 | 回滚快照与页表版本难以对齐，释放顺序复杂 |

### 子系统 A：接入与协议

这一层负责把外部协议收敛成内部 token 与生成参数，同时把明显无效的请求挡在 GPU 之前。

#### 组件：服务入口与请求队列

`Server` 负责监听、启动唯一引擎线程和等待初始化结果；`SharedState` 是 HTTP 线程共享的只读配置与队列句柄。它解决的是“多个连接如何安全地把请求交给一个模型所有者”，职责边界是不解析模型内部状态。

| 用法 | 触发条件 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 启动 | CLI 调用 `Server::start` | `ServerConfig` | 绑定端口，引擎线程装载模型并返回初始化信息 | 初始化错误沿 `init_rx` 同步返回 |
| 提交 | handler 调用 `SharedState::submit` | id、prompt、checkpoints、`max_tokens` | 入队，阻塞等待 `CacheLookup`，返回事件通道 | 队列关闭或调度拒绝时返回错误 |
| 取消 | stop sequence、断连或写失败 | 请求 id | 从统计中移除，入队 `Cancel` | 调度器找不到 id 时忽略该次取消 |
| 关闭 | `Server` 析构或 shutdown | 无 | 入队 `Shutdown`，等待引擎线程退出 | 队列关闭后新提交得到 `"inference engine stopped"` |

读图提示：注意 `Server`、`SharedState` 和 `EngineQueue` 是共享所有权，而不是值拷贝。

```mermaid
classDiagram
    accTitle: 服务对象与请求队列的所有权
    class Server {
      -TcpListener listener
      -Arc~SharedState~ shared
      -JoinHandle engine_thread
      +start()
      +run()
    }
    class SharedState {
      -ChatTokenizer tokenizer
      -Arc~EngineQueue~ queue
      -Mutex stats
      +submit()
      +cancel()
    }
    class EngineQueue {
      -Mutex lock
      -Condvar cv
      +push()
      +close()
      +wait_and_drain()
    }
    class EngineMsg {
      <<enum>>
      Submit
      EncodeImages
      Cancel
      Shutdown
    }
    Server o-- SharedState
    SharedState o-- EngineQueue
    EngineQueue *-- EngineMsg
```

`Server` 持有监听器和引擎线程句柄，`SharedState` 通过 `Arc` 被每个 HTTP 连接共享，队列又通过 `Arc` 被 `Server::start` 里的引擎线程和 HTTP 提交方同时引用。`EngineMsg` 不是普通数据，而是带一次性 `ack` 或 token 发送端的命令：这使“入队”与“被接纳”成为两个可区分的事件。类图中的组合关系只表示生命周期绑定，真正跨线程共享的是 `Arc` 指向的队列与统计锁。

源码：`src/server.rs` 的 `EngineQueue::close` 与 `QueueCloseGuard`（节选，注释为讲解补充）。

```rust
fn close(&self) {
    let mut guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
    guard.1 = true;
    // 关闭后清空排队命令，所有等待同步 ack 的提交都得到确定错误
    for msg in guard.0.drain(..) {
        match msg {
            EngineMsg::Submit { ack, .. } => {
                let _ = ack.send(Err("inference engine stopped".to_owned()));
            }
            EngineMsg::EncodeImages { ack, .. } => {
                let _ = ack.send(Err("inference engine stopped".to_owned()));
            }
            EngineMsg::Cancel { .. } | EngineMsg::Shutdown => {}
        }
    }
    self.cv.notify_all();
}

struct QueueCloseGuard(Arc<EngineQueue>);
impl Drop for QueueCloseGuard {
    fn drop(&mut self) {
        // 引擎线程因初始化失败或致命错误退出时，也要释放仍等待 ack 的提交方
        self.0.close();
    }
}
```

- 关闭标志和 `drain` 一起使用，避免“已经把消息放进队列、但永远等不到处理”的悬挂提交。
- 命令队列底层是 `Vec`，没有容量上限；`max_sequences` 限制的是正在运行的 decoder，不是等待队列。
- ==等待队列本身不在 token budget 里==，长 prompt 在准入确认后仍会占用其 token 数组。::warning[并发连接很多时，内存可能先被排队 prompt 吃掉]

##### 设计与实践
- 核心设计与不变量：单所有者加带确认的命令队列；模型状态只在引擎线程修改，关闭后不得再接受提交。
- 迁移条件、代价与替代：适用于单 GPU/单模型、要把网络线程与设备状态解耦的服务；代价是一次同步 ack 与线程切换，简单替代是全局互斥锁直接包住 `generate`。
- 最小契约与边界测试：ack 前不得认为请求已接纳，关闭必须唤醒等待者；关闭队列再提交，预期返回 `inference engine stopped` 且无执行副作用。

#### 组件：HTTP 协议与流解析

HTTP handler 负责把 OpenAI/Anthropic 的 JSON 转成 prompt token，处理头/体大小限制、路径路由和同步/SSE 响应。它不执行工具，也不保存跨请求对话；工具调用在这里只被解析成 `ToolCall` 结构，是否回填由上层客户端决定。

| 用法 | 入口 | 输入 → 输出 | 关键副作用 |
| --- | --- | --- | --- |
| 同步聊天 | `POST /v1/chat/completions` | messages、tools → `chat.completion` JSON | 提交请求，聚合思考/文本/工具 |
| SSE 聊天 | 同上且 `stream: true` | 同一提交 → `data:` 分块与 `[DONE]` | 停止序列命中时调用 `cancel` |
| Anthropic 兼容 | `POST /v1/messages` | Messages 请求 → 同步或命名事件流 | 复用同一 prompt/scheduler 路径 |
| 健康与模型列表 | `GET /health`、`GET /v1/models` | 无 → 统计或模型卡 | 读取共享统计，不进入 GPU |

读图提示：先看请求在进入 token 化之前被哪些限额挡住。

```mermaid
flowchart TD
    accTitle: HTTP 接入的限额与路由分支
    A([HTTP 请求]):::entry --> B{头部超限}:::core
    B -->|是| E[返回 413]:::danger
    B -->|否| C{请求体超限}:::core
    C -->|是| E
    C -->|否| D[按路径分发]:::core
    D -->|未知| F[返回 404]:::danger
    D -->|已知| G([处理请求]):::ok
```

`read_http_request` 先按行读取请求行和头部，累计 `header_bytes` 超过 64 KiB 直接返回 413；有 `Content-Length` 或 chunked body 时再检查 32 MiB 上限。解析错误返回 400，未知路径返回 404，真正进入 JSON 解析和 prompt 渲染的请求才可能触发 `state.submit`。这一顺序把“传输层拒绝”和“模型层拒绝”分开，便于客户端区分重试策略。

源码：`src/server.rs` 的 `read_http_request`（节选，注释为讲解补充）。

```rust
let mut header_bytes = req_line.len();
let mut content_length: Option<usize> = None;
let mut chunked = false;
let mut expect_continue = false;

loop {
    let mut line = String::new();
    let read = reader.read_line(&mut line).map_err(|_| HttpReadErr::Io)?;
    if read == 0 {
        return Err(HttpReadErr::BadRequest("unexpected EOF in HTTP headers".into()));
    }
    header_bytes += read;
    // 头部累计大小限制，避免无界读取占满内存
    if header_bytes > MAX_HEADER_BYTES {
        return Err(HttpReadErr::TooLarge("HTTP headers exceed 64 KiB".into()));
    }
    let trimmed = line.trim_end_matches(['\r', '\n']);
    if trimmed.is_empty() {
        break;
    }
    // 此处只提取 Content-Length 与 chunked，后续 body 读取另有限额
}
```

- 默认配置只监听 `127.0.0.1:8080`，源码没有 API key 或其他鉴权检查。
- 读取超时为 60 秒，写超时为 300 秒；它们约束传输，不是生成长度或生成超时。
- 默认绑定 `127.0.0.1`；改成 `0.0.0.0` 会把无鉴权接口暴露到网络。::warning[默认无鉴权，不应直接暴露到公网]

##### 设计与实践
- 核心设计与不变量：在进入 GPU 前做廉价拒绝；超限请求不得产生 `EngineMsg::Submit`。
- 迁移条件、代价与替代：先做协议大小、字段存在性和模板渲染校验再入队；代价是多一次解析，简单替代是成熟 Web 框架的 body limit 与路由层。
- 最小契约与边界测试：传输错误有独立状态码，渲染失败不消耗调度配额；发送 `Content-Length` 大于 32 MiB 的请求，预期先得 413 且 `total_requests` 不增加。

### 设计与实践（接入与协议子系统）
- 分工与保证：`Server`/`SharedState` 分离连接管理与模型所有权，`HTTP handlers` 在 GPU 前拒绝，`EngineQueue` 用 ack 建立接纳边界；无效请求不入模型，慢连接不持有模型锁。
- 可迁移实践：网络层只做协议和廉价校验，状态层只由单一所有者修改；适用条件是明确单写者，代价是队列与一次确认，简单替代是直接锁住生成函数。
- 最小契约与边界测试：提交必须可确认或被拒绝；关闭引擎后再提交，预期错误且无副作用。
::principle[接入层不拥有模型状态，也不替模型做准入之外的决策]

### 子系统 B：调度与执行

调度器决定“这一 tick 让哪些请求进入模型”，解码器决定“这段 token 如何推进私有状态”。两者分开，才能在不复制模型状态的前提下安排批处理。

#### 组件：Scheduler

`Scheduler` 是连续批处理适配层：它把请求转换成 `EngineCore` 的 `NewRequest`，维护每个请求的 `Sequence`、私有 `Decoder`、前缀缓存和推测验证统计。它不拥有分页 KV；源码明确说每个运行槽独占一页上下文，没有内存压力抢占，也没有跨请求页表共享。

| 用法 | 触发条件 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 冷请求 | 前缀缓存未命中 | prompt、max_new、checkpoints | 创建 `Sequence`，懒分配 `Decoder` | 空 prompt、越界 token、重复 id 直接拒绝 |
| 精确延伸 | 新 prompt 严格延长缓存 token | prompt 更长且位置一致 | 复用热 `Decoder` 与已算 token，仅算后缀 | 位置或草稿会话不一致则退回 miss |
| 语义回滚 | prompt 在检查点后改写 | 最深匹配检查点 | 恢复快照，截断 token/图像键/快照 | 快照恢复失败则放回缓存并 miss |
| 取消 | 等待或运行中的请求被取消 | request id | 终止计划，尝试缓存有效前缀 | 未知 id 返回错误，由 handler 忽略 |
| 推测验证 | 草稿模型或 MTP 产出候选项 | 输入 token 与 drafts | 目标模型验证，提交接受前缀 | 拒绝的草稿不改变目标模型权威结果 |

读图提示：注意 `PrefixEntry` 和 `Sequence` 都可能拥有 `Decoder`，但运行时只会在其中一个所有者里。

```mermaid
classDiagram
    accTitle: 调度器、计划核心与解码状态的所有权
    class Scheduler {
      -EngineCore core
      -HashMap sequences
      -VecDeque prefix_cache
      -Option failure
      +submit_multimodal()
      +tick()
      +cancel()
    }
    class Sequence {
      -Option~Decoder~ decoder
      -Vec~u32~ fed_tokens
      -Vec snapshots
    }
    class PrefixEntry {
      -Decoder decoder
      -Vec~u32~ tokens
      -Vec snapshots
    }
    class EngineCore {
      +add()
      +schedule()
      +commit()
    }
    class Decoder {
      -Option~usize~ position
      +prefill()
      +step()
    }
    class PromptSnapshot {
      +pos()
    }
    Scheduler *-- EngineCore
    Scheduler *-- Sequence
    Scheduler *-- PrefixEntry
    Sequence *-- Decoder
    PrefixEntry *-- Decoder
    Decoder ..> PromptSnapshot
```

`EngineCore` 只保存请求、预算和计划状态，模型状态由 `Sequence` 里的 `Decoder` 或 `PrefixEntry` 里的热 `Decoder` 持有。命中缓存时，条目从 `prefix_cache` 移除并移交给新的 `Sequence`；取消或完成时，可缓存的 `Decoder` 再移回条目。这个“移动而非复制”的所有权设计，使 Rust 可以在编译期阻止两个请求同时借用同一个私有模型状态，也解释了为什么前缀缓存不是分页表共享。

源码：`src/scheduler.rs` 的 `Scheduler::build` 中 `EngineCore` 配置（节选，注释为讲解补充）。

```rust
let core = EngineCore::new(&EngineConfig {
    max_rows: max_sequences,
    max_model_len: model_len,
    // 页 0 是上游的空哨兵；一个运行槽独占一页，先预留整段逻辑上下文
    num_pages: max_sequences + 1,
    dp_size: 1,
    groups: vec![Group { kind: Kind::Full, page_size: model_len, type_index: 0 }],
    token_budget: token_budget as i64,
    long_prefill_threshold: 0,
    chunked_prefill: true,
    token_safety_margin: None,
    policy: Policy::Fcfs,
    // 前缀复用由外层 Scheduler 的热 Decoder 负责，不在核心分页表中做
    prefix_caching: false,
    snapshot_slots: 0,
    async_scheduling: false,
    req_buckets: vec![max_sequences as i64],
    num_spec_tokens: lookahead.min(token_budget - 1) as i64,
    use_eagle: false,
    include_finished_set: false,
    dp_admission_hold: 0,
    decode_snapshots: false,
    snapshot_routing: false,
}).map_err(|e| e.to_string())?;
```

- `max_rows: max_sequences` 限制同时运行的 decoder 行，不限制等待队列。
- `token_budget` 限制每 tick 计划的总输入位置，包含 prompt 分块、decode 和 draft。
- `num_pages: max_sequences + 1` 是“整页”模型的简化选择，不是分页共享：每个运行槽先占一页，代价是长上下文下必须限制并发。
- `prefix_caching: false`：核心不做跨请求页共享，前缀命中发生在创建计划之前。

##### 设计与实践
- 核心设计与不变量：控制面计划加数据面私有状态；每个 `Sequence` 的 decoder 位置必须与 `EngineCore` 认为已计算的 token 一致。
- 迁移条件、代价与替代：保留 token budget 与逐请求隔离；代价是每 tick 重构计划，简单替代是每请求一把锁独立生成。
- 最小契约与边界测试：准入前校验 token/vocab/上下文，内部不变量失败后停写；`max_sequences=2` 提交三个请求，预期第三个等待、取消后不产生 token。

#### 组件：Decoder 与模型实现

`Decoder` 是一个带模型枚举的请求级状态机，提供 `prefill`、`step`、`greedy` 与推测验证入口。它解决“同一调度路径如何服务 Qwen3.5/Qwen4/Mistral5”，职责边界是单个序列的模型状态，不负责跨请求批处理或协议解析。

| 用法 | 入口 | 输入 → 输出 | 状态变化 |
| --- | --- | --- | --- |
| 首个 prompt 分块 | `prefill` / `forward_chunk` | token chunk → 最后一个位置的 logits | 推进 KV/递归/卷积状态 |
| 单 token 解码 | `step` | token → 全词表 logits | 追加一个位置 |
| 批量验证 | `verify_greedy` | 输入 token 与 drafts → 接受前缀 + 修正 token | 草稿拒绝时回滚目标状态 |
| 前缀回滚 | `restore_prompt_snapshot` | 快照 → 布尔值 | 仅成功时把 `position` 写回快照位置 |

读图提示：`State` 是 Rust 枚举，不是类继承；图中的虚线表示枚举变体持有对应模型状态。

```mermaid
classDiagram
    accTitle: Decoder 的枚举分派与模型状态
    class Decoder {
      -State state
      -usize vocab
      -usize limit
      +prefill()
      +step()
      +verify_greedy()
    }
    class State {
      <<enum>>
      Qwen35
      Qwen4
      Mistral5
    }
    class Qwen35
    class Qwen4
    class Mistral5
    Decoder *-- State
    State ..> Qwen35 : 变体
    State ..> Qwen4 : 变体
    State ..> Mistral5 : 变体
```

`decoder_with_max_model_len` 根据 `model_type` 选择具体状态；不支持的架构在构造阶段就返回错误，而不是等到第一次前向才失败。`Decoder` 还持有 `position` 与 `limit`：前者在每次 chunk 开始前被清空，成功后才写回；后者决定 prompt 能否继续追加，以及前缀命中后 `max_tokens` 的钳制。这个类型层面的分派保持了单一高阶 API，代价是新增模型族要修改枚举与匹配分支。

源码：`src/decoder.rs` 的 `decoder_with_max_model_len`（节选，注释为讲解补充）。

```rust
let mut state = match kind {
    "qwen3_5_text" | "qwen3_5_moe_text" | "qwen3_5" | "qwen3_5_moe" | "qwen3_next" => {
        State::Qwen35(Qwen35::new(self)?)
    }
    "qwen4_moe_text" => State::Qwen4(Qwen4::new(self)?),
    "mistral_large5" => State::Mistral5(Mistral5::new(self)?),
    // 未知架构在构造阶段拒绝，不把失败推迟到首个前向
    _ => return Err(format!("unsupported text model_type: {kind}")),
};
let limit = match &mut state {
    State::Qwen35(_) => max_model_len.unwrap_or(model_max),
    State::Qwen4(s) => {
        if let Some(req) = max_model_len {
            s.set_context_limit(req);
            req
        } else {
            model_max.min(s.context_limit())
        }
    }
    State::Mistral5(s) => {
        let cap = model_max.min(s.context_limit());
        if let Some(req) = max_model_len {
            if req > cap {
                return Err(format!("max_model_len {req} exceeds Mistral5 context limit {cap}"));
            }
            req
        } else {
            cap
        }
    }
};
```

- `begin_chunk` 在调用模型前先把 `position` 置为 `None`，整次前向成功后才写回终点；失败的 decoder 不能再进入下一步。
- `greedy_token` 对 NaN/Inf 零容忍：非有限 logits 会被视为错误，而不是静默选出某个 token。
- 推测验证由目标模型给出权威接受前缀，草稿模型只影响验证成本，不改变目标模型的贪心结果。

##### 设计与实践
- 核心设计与不变量：枚举状态加显式位置；`position` 只能在前向完全成功后单调前进，失败后必须保持无效。
- 迁移条件、代价与替代：适合模型族有限、需要统一入口的推理器；代价是扩展要改中央匹配，简单替代是 trait object 或按模型拆 worker。
- 最小契约与边界测试：构造时校验上下文，回滚失败不得部分修正；注入非有限 logits，预期仅该请求失败、同批其他请求完成。

### 设计与实践（调度与执行子系统）
- 分工与保证：`Scheduler` 管计划、预算和前缀生命周期，`Decoder` 管逐请求状态，`EngineCore` 切批量行；每行状态隔离，token budget 可解释，单行错误不污染其他请求。
- 可迁移实践：控制面存计划，数据面存可变状态，提交前校验位置；适用条件是请求独立但共享只读权重，代价是每 tick 构造计划，简单替代是每请求独立推理。
- 最小契约与边界测试：位置一致且失败后不可复用；两请求同时提交并让其中一个产生非有限 logits，预期另一个正常完成。
::principle[计划可以失败，模型状态不能被计划失败地重试]

### 子系统 C：权重与驻留

这一层把只读盘上权重和会变化的 GPU 驻留状态分开：`Checkpoint` 负责“怎么读”，`ExpertCache` 负责“哪些专家值得留在 slab”。

#### 组件：Checkpoint

`Checkpoint` 是只读权重存储与张量范围索引：打开目录、校验分片映射、建立 mmap、按名称返回矩阵或 packed 视图，并在加载时按配置做共享权重量化。它不决定路由哪些专家，也不负责专家淘汰。

| 用法 | 入口 | 输入 → 输出 | 约束 |
| --- | --- | --- | --- |
| 打开模型 | `Checkpoint::open` | 目录 → mmap、张量条目、EOS | 文件必须在打开期间保持不变 |
| 读取矩阵 | `matrix` / `projection_matrix` | tensor 名、可选 expert → `Matrix` | 越界或不匹配直接报错 |
| 共享权重量化 | `set_target_quant` | `QuantFormat` | 清空旧的 packed 缓存并重新量化 |
| 专家范围 | `prefetch_expert` | base 与 expert → 文件范围 | 只登记范围，读取由缓存异步完成 |

读图提示：先确认分片与索引一致，再建立只读映射。

```mermaid
flowchart TD
    accTitle: 检查点从索引校验到只读映射
    A([模型目录]):::entry --> B[读取配置与索引]:::core
    B --> C{分片与张量一致}:::core
    C -->|否| E[拒绝加载]:::danger
    C -->|是| D[只读映射分片]:::store
    D --> F[登记张量范围]:::core
    F --> G([按需投影]):::ok
```

`Checkpoint::open` 先限制元数据大小、校验 shard 文件名只含一个普通组件且以 `.safetensors` 结尾，再逐张量检查索引与 dtype/形状。没有索引时按单文件 `model.safetensors` 处理；有索引时要求索引里的张量数量与实际张量数量一致，重复张量或缺失张量都会在启动时失败。映射是私有的只读 `map_copy_read_only`，它保留文件页缓存但没有快照语义，因此文件被截断或改写会让后续访问失败甚至得到未定义内容。

源码：`src/checkpoint.rs` 的 `Checkpoint` 字段与 `open` 映射片段（节选，注释为讲解补充）。

```rust
pub struct Checkpoint {
    dir: PathBuf,
    pub(crate) config: Value,
    eos: Vec<u32>,
    // Metal 包装声明在 mmap 之前，Rust 按字段顺序析构时先释放 MTLBuffer 再 munmap
    mmap_metal: RefCell<HashMap<(usize, usize, usize), Packed>>,
    shards: Vec<Mmap>,
    sources: Vec<File>,
    experts: Option<RefCell<ExpertCache>>,
    // 其余配置与量化字段省略
}

let source = File::open(&path).map_err(|e| format!("{file}: {e}"))?;
let meta = source.metadata().map_err(|e| format!("{file}: {e}"))?;
if !meta.is_file() || meta.len() < 8 {
    return Err(format!("not a regular SafeTensors file: {file}"));
}
// SAFETY: 调用方保证分片在 Checkpoint 生命周期内不被修改
let mmap = unsafe { MmapOptions::new().map_copy_read_only(&source) }
    .map_err(|e| format!("mapping {file}: {e}"))?;
let tensors = SafeTensors::deserialize(&mmap).map_err(|e| format!("{file}: {e}"))?;
for (name, tensor) in tensors.tensors() {
    if !mapping.is_empty() && mapping.get(&name) != Some(&file) {
        return Err(format!("unexpected tensor {name} in {file}"));
    }
    let data = tensor.data();
    // 保存相对 mmap 起点的范围，后续按需切片，不复制整份权重
    let start = data.as_ptr() as usize - mmap.as_ptr() as usize;
    // 条目字段在此处建立，后续投影与专家缓存都复用这个范围
}
```

- `mmap_metal` 与 `shards` 的字段顺序是析构安全的一部分：GPU 包装必须先于底层映射释放。
- 只读映射不是快照；依赖“文件不可变”的 `unsafe` 契约，服务启动后替换 checkpoint 会破坏这个前提。::warning[运行中改写模型文件会破坏只读映射假设]
- 专家缓存通过 `File::try_clone` 保留原始文件身份，而不是重新按路径打开，避免权重文件被替换后读到另一份数据。

##### 设计与实践
- 核心设计与不变量：索引、只读映射与延迟视图；任何返回的 `Matrix` 都必须绑定到存活 mmap 范围。
- 迁移条件、代价与替代：保留文件不可变契约和先释放 GPU 包装、再解除映射的顺序；代价是生命周期受调用方约束，简单替代是复制到匿名内存但峰值更高。
- 最小契约与边界测试：索引一致性在启动时失败，运行期不重开文件；让索引指向缺失张量，预期 `Checkpoint::open` 直接报错。

#### 组件：ExpertCache

`ExpertCache` 是专家权重的有界 slab 缓存：把候选专家的 weight/scale/bias 文件范围读入 GPU slab，按 SLRU 维护驻留，并向模型返回 GPU 地址。它不预测路由，不决定选中哪些专家。

| 用法 | 触发条件 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 预取单个专家 | 路由给出 expert ID | base、index | 登记读取任务，可能在预算内驱逐 | 预算过小或范围非法时跳过或报错 |
| 批量确保驻留 | prefill/批处理需要一组专家 | 三个平面名、ids、期望字节 | 返回地址表与 slab 句柄 | 任一平面缺失/长度不符则返回错误 |
| 取回权重 | 计算前 | base、index | 等待并返回 `Rc` 权重载荷 | IO 失败传播错误并释放预留 |
| 提升热点 | 当前层热专家 | base、index | 移入保护段，过量时降级最旧保护条目 | 未就绪或不存在时无操作 |

读图提示：读取线程只负责填充，模型线程在 `get` 处等待，二者不共享可变专家元数据。

```mermaid
sequenceDiagram
    accTitle: 专家未命中时从磁盘范围到 GPU slab 的读取
    box 引擎线程
        participant M as 模型层
        participant C as Checkpoint
        participant E as ExpertCache
    end
    box 读取线程
        participant W as Reader
    end
    participant G as Metal
    M->>C: 请求选中专家
    C->>E: 登记权重范围
    E->>W: 投递读取任务
    W->>G: 填充 slab
    W-->>E: 标记就绪
    C->>E: 取回驻留地址
    E-->>C: 返回 GPU 地址
    C-->>M: 返回权重视图
```

`prefetch_expert` 只计算三段范围：`weight`、`scales`、`biases`（如果存在 affine 元数据），然后交给 `ExpertCache::schedule`。`schedule` 先检查预算，再为在途任务预留字节；读取完成后 `get` 才真正阻塞等待并返回 payload。`ensure_experts_resident` 在批处理前把缺失平面按最多 64 个工作项的前瞻窗口排入，读取工作池大小由预算决定，源码注释写明小预算为 4 线程，大预算会按可用并行度扩展。

源码：`src/checkpoint.rs` 的 `prefetch_expert`（节选，注释为讲解补充）。

```rust
pub(crate) fn prefetch_expert(&self, base: &str, index: usize) -> Result<(), String> {
    let Some(cache) = &self.experts else { return Ok(()) };
    // 已调度的 key 已经通过同一套不可变形状与范围检查
    if cache.borrow().contains(base, index) { return Ok(()); }
    let (_, m) = self.matrix(base, Some(index))?;
    let mut ranges = Vec::with_capacity(3);
    let mut add = |suffix: &str, len: usize| -> Result<(), String> {
        let entry = self.entry(&format!("{base}.{suffix}"))?;
        // matrix 已校验 expert 下标和匹配的前导维，这里只计算分片内偏移
        let start = entry.range.start + index * len;
        ranges.push((entry.shard, start..start + len));
        Ok(())
    };
    add("weight", m.data.len())?;
    if let Some(q) = m.affine {
        add("scales", q.scales.len())?;
        add("biases", q.biases.len())?;
    }
    let lanes = m.affine.is_some_and(|q| q.lane_packed(m.width));
    cache.borrow_mut().schedule(base, index, ranges, Some((self.gpu()?, lanes)))
}
```

- 读取只发生在权重范围层，不复制整个 checkpoint；量化元数据与权重走同一套范围机制。
- `Rc` 载荷的引用计数保护正在被计算使用的旧专家：淘汰可以从索引移除，但底层 slab 要等引用释放后才能复用。
- 预算是字节预算，不是条目数；大专家会挤掉多个小专家，热点段与试用段的分割按字节计算。

##### 设计与实践
- 核心设计与不变量：不可变范围、有界驻留与异步读取；预留字节包含排队、读取中和就绪专家，驱逐不得让已返回引用失效。
- 迁移条件、代价与替代：适合 embedding 表、词表分片或模型分块；代价是异步等待与诊断复杂，简单替代是整表加载或每次 mmap。
- 最小契约与边界测试：超预算条目绕过而不驱逐，IO 失败释放预留；预算设为一个专家，连续请求三个，预期只驻留一个且旧引用仍可读。

### 设计与实践（权重与驻留子系统）
- 分工与保证：`Checkpoint` 提供只读、可校验的权重范围，`ExpertCache` 决定哪些专家驻留；全模型不进入内存，热点可保护，释放不早于 GPU 使用。
- 可迁移实践：不可变后端、有界缓存、引用保护；适用条件是数据大于设备预算且访问有偏，代价是 IO 等待与淘汰复杂度，简单替代是整表加载。
- 最小契约与边界测试：文件不可变、缓存字节可计量、驱逐不破坏活跃引用；缓存接近上限时持续换入专家，预期旧 payload 仍一致。
::principle[缓存可以淘汰元数据，但不能让正在读的字节消失]

### 支撑组件：遥测与观测

`ServerTelemetry` 和 `LiveStats` 把引擎侧计数器复制成可轮询的 `DashboardSample`，供 `/health`、终端 HUD 和测试读取。它不参与生成正确性，但为“缓存是否命中、专家是否反复未命中、内存是否接近上限”提供可观察信号。

读图提示：统计从引擎 tick 流向共享快照，再由只读接口暴露。

```mermaid
flowchart TD
    accTitle: 遥测从引擎状态到健康检查与终端
    A([引擎 tick]):::entry --> B[更新 LiveStats]:::core
    B --> C[(Mutex 快照)]:::store
    C --> D[健康检查 JSON]:::ok
    C --> E[终端 HUD]:::ok
```

引擎每轮 tick 后调用 `sync_stats` 更新前缀、草稿、专家、共享缓存与内存统计；`/health` 再从 `state.stats` 复制一份 JSON。统计锁只在复制快照时持有，不覆盖模型前向，因此不会把慢客户端或 HUD 渲染变成推理路径上的锁竞争。代价是读到的是一致性较弱的瞬时快照，且 `LiveStats` 里同时存在可克隆的普通字段与原子 token 计数。

源码：`src/server.rs` 的 `ServerTelemetry` 与 `dashboard_sample` 开头（节选，注释为讲解补充）。

```rust
#[derive(Clone)]
pub struct ServerTelemetry {
    stats: Arc<Mutex<LiveStats>>,
    total_tokens_generated: Arc<AtomicU64>,
}

impl ServerTelemetry {
    pub fn dashboard_sample(&self) -> DashboardSample {
        let now = Instant::now();
        // 只复制快照，不把锁带进渲染或网络路径
        let st = self.stats.lock().map(|g| g.clone()).unwrap_or_default();
        let in_flight = st
            .in_flight
            .iter()
            .map(|r| {
                // 逐请求派生 TTFT 与实时吞吐，缺失首 token 时保留空值
                let ttft_ms = r.first_token_at
                    .map(|t| t.duration_since(r.started).as_secs_f64() * 1000.0);
                LiveReqView { /* 字段由快照复制 */ }
            })
            .collect();
        DashboardSample { /* 聚合字段由快照复制 */ }
    }
}
```

- `dashboard_sample` 的克隆语义意味着它不会阻塞引擎写统计，但可能看到前后两 tick 混合的字段。
- `/health` 同时暴露前缀、草稿、专家与内存计数；排查时应先看这些量，再决定调用参数。
- 遥测只读，不负责取消请求；不要把“客户端超时”误认为服务端已经终止生成。

##### 设计与实践
- 核心设计与不变量：快照式观测；观测代码不得改变调度或模型状态。
- 迁移条件、代价与替代：保留按请求 TTFT/吞吐与缓存命中分层统计；代价是一次克隆与派生计算，简单替代是只暴露聚合计数器。
- 最小契约与边界测试：观测失败不能影响生成，字段语义稳定；有请求运行时连续读取 `/health`，预期成功且 `active_requests` 随在途数变化。

## 核心运行链路

继续使用前面的多轮流式聊天用例。以下时序图分别回答启动、准入、流式返回和取消四个问题，状态图补充请求从进入到终态的生命周期。

### 启动：先装载模型，再暴露服务

读图提示：`Server` 在返回可运行对象前，必须收到引擎线程的初始化确认。

```mermaid
sequenceDiagram
    accTitle: 服务启动时同步等待引擎完成模型装载
    participant CLI
    participant S as Server
    participant E as 引擎线程
    participant C as Checkpoint
    participant Q as Scheduler
    CLI->>S: 启动服务
    S->>E: 启动引擎
    E->>C: 打开模型
    E->>Q: 构造调度器
    alt 初始化成功
        Q-->>E: 构造完成
        E-->>S: 初始化确认
        S-->>CLI: 就绪
    else 初始化失败
        E-->>S: 初始化错误
        S-->>CLI: 启动失败
    end
    Note over S,E: Server 阻塞等待初始化结果
```

`Server::start` 先绑定端口并把 listener 设为非阻塞，再创建 `init_tx/init_rx`、命令队列和统计对象，随后才启动 `inferrax-engine` 线程。模型 `Checkpoint::open`、量化配置、专家缓存预检、tokenizer、可选 DFlash2 与 `Scheduler` 构造都发生在这个线程里；只有这些成功后才通过 `init_tx` 发送 tokenizer、草稿启用状态、模型长度和视觉配置。外层 `init_rx.recv()` 失败或返回 `Err` 时，`Server` 不会进入 `run()`，端口也不会开始处理请求。

源码：`src/server.rs` 的初始化回传与等待（节选，注释为讲解补充）。

```rust
let resolved_max_len = s.max_model_len();
if let Ok(mut st) = stats_thread.lock() {
    st.prefix = s.prefix_cache_stats();
    st.shared_cache_bytes = model.shared_cache_bytes();
    st.memory = model.memory_stats();
}
// 初始化确认只在模型、调度器和可选视觉编码器都构造成功后发送
let _ = init_tx.send(Ok((chat_tok, has_draft, spec_format, resolved_max_len, vision_cfg_public)));
s
```

```rust
let (tokenizer, draft_active, spec_format, max_model_len, vision_config) = init_rx
    .recv()
    .map_err(|_| "engine thread exited during startup".to_owned())??;
```

启动阶段的失败路径是同步的：初始化闭包里的 `?` 会把错误发回 `init_tx`，引擎线程退出时 `QueueCloseGuard` 再关闭队列。这样不会出现“端口已经 accept、模型却还没加载”的半启动状态，代价是启动时间被完整暴露在 `Server::start` 的阻塞调用里。

### 准入：同步确认后转为异步事件

读图提示：`submit` 返回前，引擎线程已经决定接纳或拒绝，并给出前缀命中信息。

```mermaid
sequenceDiagram
    accTitle: 一次流式聊天请求的同步准入
    box HTTP 线程
        participant C as 客户端
        participant H as HTTP 处理
        participant S as SharedState
    end
    box 引擎线程
        participant E as Engine
        participant Q as Scheduler
    end
    C->>H: 提交流式请求
    H->>H: 解析并渲染
    H->>S: 提交
    S->>E: 提交命令
    E->>Q: 提交调度器
    alt 接纳成功
        Q-->>E: 缓存命中结果
        E-->>S: 接纳确认
        S-->>H: 返回事件通道
    else 接纳失败
        E-->>S: 错误
        S-->>H: 返回错误
    end
    Note over H,S: 这一段是同步等待
```

handler 在解析 JSON、渲染模板并生成 prompt ids 后调用 `state.submit`。`submit` 把 `EngineMsg::Submit` 推入队列，然后阻塞在一次性 `ack_rx` 上；引擎线程处理该消息时调用 `sched.submit_multimodal`，成功则登记 `clients` 并回传 `CacheLookup`，失败则回传字符串错误。返回给 handler 的不是 token，而是 token 事件接收器；从这一刻起 HTTP 线程与引擎线程只剩事件通道，不再共享请求可变状态。

源码：`src/server.rs` 的 `handle_openai_chat` 提交片段（节选，注释为讲解补充）。

```rust
let (cache_lookup, rx) = match state.submit(
    req_id.clone(),
    "POST",
    "/v1/chat/completions",
    do_stream,
    prompt_ids,
    checkpoints,
    multimodal,
    max_tokens,
) {
    Ok(v) => v,
    Err(e) => {
        openai_error(stream, 400, "Bad Request", "invalid_request_error", &e);
        return;
    }
};
let cached_tokens = cache_lookup.cached_tokens;
let mut parser = StreamParser::new(format!("{seq_num}"), stop_seqs, initial_think_close, true);
```

队列本身的 `Vec` 没有容量上限，`max_sequences` 只限制运行 decoder；这意味着大量“已确认但未运行”的请求仍会占用 prompt token 和 `Sequence` 元数据。若客户端并发很高，需要在服务外或后续改造中补等待队列上限，否则内存可能先于 GPU 被排队请求占满。

### 流式返回：token 事件到 SSE

读图提示：调度器发的是内部 `Event`，引擎线程再把它翻译成每请求的 `TokenEvent`。

```mermaid
sequenceDiagram
    accTitle: 引擎事件如何逐步变成 SSE 分块
    participant E as Engine
    participant Q as Scheduler
    participant D as Decoder
    participant H as HTTP 处理
    participant C as 客户端
    E->>Q: 调度
    Q->>D: 前向与采样
    D-->>Q: token
    Q-->>E: 内部事件
    E->>H: token 事件
    H-->>C: SSE 分块
    Note over E,H: 通过每请求 mpsc 异步交接
```

`Scheduler::tick` 取计划、逐行执行模型、收集 sampled token，再 `commit` 产生 `Event`。引擎线程把 token、完成和错误打包成 `TokenEvent` 发给 `clients`；发送失败视为断连并取消。HTTP 线程在 `rx.recv()` 后调用 `StreamParser`，把 token 变成思考、正文或工具调用块并写入 SSE，写失败就调用 `state.cancel`。

源码：`src/server.rs` 的 SSE 事件循环（节选，注释为讲解补充）。

```rust
while let Ok(ev) = rx.recv() {
    if let Some(err) = ev.error {
        let err_chunk = json!({"error": {"message": err, "type": "server_error"}});
        let _ = write_sse_data(stream, &err_chunk.to_string());
        let _ = write_sse_data(stream, "[DONE]");
        return;
    }
    if let Some(tok) = ev.token {
        if ttft_ms.is_none() {
            ttft_ms = Some(started.elapsed().as_secs_f64() * 1000.0);
        }
        completion_tokens += 1;
        if state.tokenizer.is_eos(tok) {
            saw_eos = true;
        } else {
            chunks.clear();
            // 停止序列命中后不再等待引擎自然结束，而是主动取消并保留已生成内容
            let stop_hit = match parser.push_token(&state.tokenizer, tok, &mut chunks) {
                Ok(hit) => hit,
                Err(_) => break,
            };
            // 思考/正文/工具块由 parser 切分，随后写入 SSE
        }
    }
    if ev.finished {
        break;
    }
}
```

SSE 是协议层状态机，不是模型状态机：同一 token 流在 OpenAI 响应里成为 `delta.content`，在 Anthropic 响应里成为 `text_delta` 或 `input_json_delta`。代价是每个协议维护增量解析与结束原因；源码没有服务端执行工具并回填结果的循环，只做输出转换与取消。

### 取消与生命周期

读图提示：取消是单向通知，HTTP 侧不会等待调度器的取消确认。

```mermaid
sequenceDiagram
    accTitle: 停止序列与客户端断开时的取消责任
    participant C as 客户端
    participant H as HTTP 处理
    participant S as SharedState
    participant E as Engine
    participant Q as Scheduler
    C->>H: 停止或断开
    alt 命中停止序列
        H->>S: 取消
        S->>E: 取消消息
        E->>Q: 取消请求
    else 客户端断开
        E->>E: 发现发送失败
        E->>Q: 取消请求
    end
    Q->>Q: 终止并尝试缓存
    Note over H,Q: 取消异步处理，HTTP 不等待确认
```

停止序列命中时，handler 调用 `state.cancel(req_id)`：先从统计移除在途项，再推入 `EngineMsg::Cancel`；引擎线程移除 sender 并调用 `sched.cancel`。客户端断开时，下一次 `tx.send` 失败也会走到这里。取消会 Abort 计划，并把有效前缀交给 `maybe_cache_sequence`，所以停止生成不等于丢弃热状态。

源码：`src/server.rs` 的停止序列分支（节选，注释为讲解补充）。

```rust
if stop_hit {
    cancelled = true;
    // 停止序列是协议层决定：主动结束生成，但保留缓存供下一轮复用
    state.cancel(req_id.clone());
    break;
}
```

```rust
if !cancelled {
    chunks.clear();
    let _ = parser.finish(&state.tokenizer, &mut chunks);
    if chunks.iter().any(|c| matches!(c, OutputChunk::Thinking(_))) {
        saw_thinking = true;
    }
    if !emit_openai_sse_chunks(stream, &req_id, created, &model, &chunks, &mut tool_idx) {
        return;
    }
}
```

写失败、停止序列与断连的处理并不完全对称：停止序列会继续发送收尾的 `[DONE]`；SSE 写失败会立即返回并取消；客户端断开则由下一次引擎发送失败来发现。它们最终都落到 `Scheduler::cancel`，但发现取消的时机不同，这是“HTTP 线程不持有模型锁”的代价。

读图提示：单请求状态从接受到终态，旁路是取消、EOS 和失败。

```mermaid
stateDiagram-v2
    accTitle: 单个生成请求的生命周期
    [*] --> 已入队: 准入通过
    已入队 --> 运行中: 被调度
    运行中 --> 流式返回: 产出首个 token
    流式返回 --> 流式返回: 继续生成
    流式返回 --> 已完成: EOS 或长度
    已入队 --> 已取消: 取消
    运行中 --> 已取消: 取消
    流式返回 --> 已取消: 停止或断连
    运行中 --> 已失败: 模型错误
    已完成 --> [*]
    已取消 --> [*]
    已失败 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已入队 | 准入通过，拿到 ack | 无 token 输出；占用 prompt/Sequence | 可取消；受 token budget 才进入运行 |
| 运行中 | 被 core 计划选中 | 私有 decoder 推进，可能有部分 prompt 分块 | 可取消；模型错误转失败 |
| 流式返回 | 至少一个 token 已提交 | 通过 mpsc 发事件，SSE 逐块写出 | 停止序列/断连/写失败可取消 |
| 已完成 | EOS 或达到长度 | 发送终态，尝试缓存热 decoder | 不可再取消；可开始下一轮 |
| 已取消 | Abort 或断连 | 发送 cancelled 事件，保留有效前缀 | 不可恢复；下一轮可按缓存继续 |
| 已失败 | 单请求模型错误 | 错误事件，decoder 不重用 | 不可恢复；需重试新请求 |

源码没有应用层生成超时，只在 TCP 读/写上设置 60 秒/300 秒超时。引擎内部集成错误不是单请求失败，而是向所有活跃客户端发错误并退出循环；这是全局故障，不在单请求状态图内。::warning[内部调度器错误会让引擎线程退出]

## 关键机制与设计取舍

### 机制：单所有者引擎线程与同步准入

读图提示：命令进入队列不等于请求已被接纳，`ack` 才是接纳点。

```mermaid
flowchart TD
    accTitle: HTTP 线程如何把请求交给唯一引擎线程
    A([HTTP 线程]):::entry --> B[构造 Submit]:::core
    B --> C[(命令队列)]:::store
    C --> D[引擎线程处理]:::async
    D --> E{接纳成功}:::core
    E -->|是| F[同步返回 ack]:::ok
    E -->|否| G[返回错误]:::danger
```

这里的取舍是用一次同步等待换取模型状态的单写者。HTTP 解析、JSON 序列化、SSE 写都可以并发，但模型前向、decoder 位置推进、专家 slab 元数据修改、前缀缓存移动全部在 `inferrax-engine` 线程完成。这个设计消除了围绕 Metal 状态和 `RefCell` 专家缓存的细粒度锁，也让 tick 的批处理边界清晰；代价是引擎线程成为单点，所有请求的准入、取消和统计同步都排队经过它。

源码：`src/server.rs` 的 `SharedState::submit`（节选，注释为讲解补充）。

```rust
let (ack_tx, ack_rx) = mpsc::sync_channel(1);
let (tx, rx) = mpsc::channel();
self.queue.push(EngineMsg::Submit {
    id: id.clone(),
    prompt,
    checkpoints,
    multimodal,
    max_tokens,
    ack: ack_tx,
    tx,
});
// 同步等待：引擎线程已接纳并返回 CacheLookup，或明确拒绝
let lookup = ack_rx
    .recv()
    .map_err(|_| "inference engine stopped".to_owned())??;
if let Ok(mut st) = self.stats.lock() {
    st.in_flight.push(InFlightTrack { /* 记录请求 */ });
}
Ok((lookup, rx))
```

- `sync_channel(1)` 的 ack 让提交方能区分“入队但未处理”和“已接纳”；队列关闭时 `close` 会给排队的 ack 发送错误。
- token 事件使用普通 `mpsc::channel`，接收端丢售后发送失败会被引擎视为断连并取消对应序列。
- 队列没有硬上限，`max_sequences` 只约束运行 decoder 行；这是当前实现的内存边界风险。::warning[等待队列能先于 GPU 预算耗尽内存]

### 机制：计划提交与失败停写

读图提示：`schedule` 先推进核心计划，模型执行失败和集成失败走不同责任路径。

```mermaid
flowchart TD
    accTitle: 计划调度与提交之间的失败边界
    A([调用 tick]):::entry --> B[生成计划]:::core
    B --> C{不变量检查}:::core
    C -->|失败| X[停写调度器]:::danger
    C -->|通过| D[执行模型行]:::core
    D -->|单行错误| G[仅终止该请求]:::warn
    G --> E[core.commit]
    D --> E
    E -->|失败| X
    E -->|成功| F([返回事件]):::ok
```

`Scheduler::tick` 把“计划、模型执行、提交”包在同一个错误边界里。单行模型错误通过 `core.finish` 终止该请求、移除 `Sequence`，然后继续处理其他行；只要错误发生在计划与模型状态的一致性层（例如未知 handle、位置不一致、缺少 decoder、commit 失败），`tick` 返回 `Err` 并把 `failure` 设为永久错误。上游 `schedule` 在生成计划时已推进 `computed`，因此不能把同一计划拿去做第二次执行。

源码：`src/scheduler.rs` 的 `tick`、`healthy` 与提交片段（节选，注释为讲解补充）。

```rust
pub fn tick(&mut self) -> Result<Vec<Event>, String> {
    self.healthy()?;
    let result = self.tick_inner();
    if let Err(error) = &result {
        // 内部计划或模型状态已可能部分推进，只能永久停写
        self.failure = Some(error.clone());
    }
    result
}

fn healthy(&self) -> Result<(), String> {
    match &self.failure {
        Some(error) => Err(format!("scheduler invalid after internal failure: {error}")),
        None => Ok(()),
    }
}

fn tick_inner(&mut self) -> Result<Vec<Event>, String> {
    let plan = self.core.schedule().map_err(|e| e.to_string())?;
    if !plan.preempted.is_empty() || !plan.snapshot_restores.is_empty() {
        // 当前 adapter 不实现抢占或分页快照恢复，遇到就视为集成错误
        return Err("unexpected preemption or prefix restore without matching decoder state".into());
    }
    // 模型执行、采样和提交发生在后续代码中
    let committed = self.core.commit(&plan, &output).map_err(|e| e.to_string())?;
    // 提交后分发事件并尝试缓存完成序列
    Ok(events)
}
```

- 单请求模型错误只终止该请求，`tests/scheduler.rs` 的 `scheduler_model_error_isolated_to_failed_sequence` 覆盖了这个行为。
- 内部错误不会重试同一计划；`failure` 是一次性毒化，之后的 `submit`/`tick`/`cancel` 都会被 `healthy()` 拒绝。
- 这个设计的代价是错误分类很重要：把模型错误误判成集成错误会让整个引擎退出，把集成错误误判成模型错误会继续在已推进状态上执行。::warning[计划已推进时禁止重试]

### 机制：语义检查点前缀回滚

读图提示：缓存条目不是按 token 做简单字符串匹配，而是同时比较 token、图像键，再选择可恢复的最深快照。

```mermaid
sequenceDiagram
    accTitle: 多检查点前缀缓存的命中与回滚
    participant H as HTTP 线程
    participant S as Scheduler
    participant P as PrefixCache
    participant D as Decoder
    H->>S: 提交提示与检查点
    S->>P: 比较 token 与图像
    P-->>S: 返回最深候选
    alt 快照恢复成功
        S->>D: 恢复提示快照
        D-->>S: true
        S->>S: 截断标记与快照
        S-->>H: cached_tokens
    else 恢复失败
        S->>P: 放回条目
        S-->>H: 缓存未命中
    end
```

前缀缓存把已算完的 `Decoder`、token 序列、图像键、草稿会话和提示快照绑定在一个 `PrefixEntry` 里。查找时先用 `multimodal_lcp` 求 token 最长公共前缀，再按图像 span 的起点与内容 hash 截断，确保图像替换或删除不会被误算成 token 命中；随后优先找完整延伸匹配，找不到则找“最深且位置不越过 LCP”的提示快照。`restore_prompt_snapshot` 成功后会截断 token、图像键和快照，并把草稿会话推进到新位置；恢复失败则把条目放回缓存并退回完整 prompt 计算。

源码：`src/scheduler.rs` 的 `submit_multimodal` 回滚片段（节选，注释为讲解补充）。

```rust
if let Some((idx, _, rewind_snap)) = best {
    if let Some(mut entry) = self.prefix_cache.remove(idx) {
        if let Some(sidx) = rewind_snap {
            let snap_pos = entry.snapshots[sidx].pos();
            let ok = entry.decoder.restore_prompt_snapshot(&entry.snapshots[sidx]);
            if ok {
                // 只有快照恢复成功，才允许截断 token、图像键和后续快照
                entry.tokens.truncate(snap_pos);
                entry.image_keys.retain(|k| k.start + k.n_tokens <= snap_pos);
                entry.snapshots.retain(|s| s.pos() <= snap_pos);
                if let Some(df) = self.dflash {
                    entry.dflash = df.session().ok().map(|mut s| {
                        s.skip_context(snap_pos);
                        s
                    });
                }
                matched = Some((entry, true));
            } else {
                // 恢复失败不丢弃条目，回退到普通 miss
                self.prefix_cache.push_back(entry);
            }
        } else {
            matched = Some((entry, false));
        }
    }
}
```

- 快照只在多 token prefill 边界和 `prompt_len` 保存，单条最多 6 个；缓存总预算 12 个，只给最后两条保留。
- 命中后只把未缓存后缀交给 `EngineCore`，`max_tokens` 会按上下文上限钳制，避免热缓存把输出推到上下文之外。
- `tests/scheduler.rs` 的 `scheduler_multi_checkpoint_rollback_preserves_earlier_snapshots_and_cancel_caches` 覆盖三种边界。
- 改写第 4 个 token 回滚到检查点 4；继续改写更早位置仍回滚到检查点 2；停止后下一轮仍命中已生成前缀。

### 机制：有界专家 slab 与 SLRU

读图提示：先看专家是否已在缓存，再看是否超单专家预算，最后才触发淘汰和读取。

```mermaid
flowchart TD
    accTitle: 专家驻留缓存的准入、晋升与淘汰
    A([选中专家]):::entry --> B{已经驻留}:::core
    B -->|是| C[晋升保护段]:::ok
    B -->|否| D{单专家超预算}:::core
    D -->|是| X[绕过缓存]:::danger
    D -->|否| E[按需淘汰冷条目]:::warn
    E --> F[投递读取任务]:::async
    F --> G[(填充 slab)]:::store
```

`ExpertCache` 的预算按字节计算，新请求先 `reserved += bytes`，必要时从试用段头部淘汰；试用段为空才淘汰保护段头部。命中一次会从试用段提升到保护段，保护段上限约为预算的 3/4，避免长 prefill 的一次性扫描冲掉全部热专家。正在被计算持有的载荷通过 `Rc` 延迟释放：条目可先被索引摘除，但 slab 内存要等最后一个引用消失后才能重新分配。

源码：`src/checkpoint.rs` 的 `ensure_experts_resident` 批量读取片段（节选，注释为讲解补充）。

```rust
for attempt in 0..2 {
    let mut missing: Vec<(usize, usize)> = Vec::new();
    {
        let mut rw = cache.borrow_mut();
        for &id_u32 in unique_ids {
            let id = id_u32 as usize;
            for (j, name) in switch_names.iter().enumerate() {
                let ready = rw
                    .ready_addrs(name)
                    .is_some_and(|arr| arr[id].0 != 0 && arr[id].1 == expected_bytes[j]);
                if ready {
                    if attempt == 0 {
                        let _ = rw.get_scan(name, id)?;
                    }
                } else {
                    missing.push((j, id));
                }
            }
        }
    }
    if missing.is_empty() { break; }
    // 最多提前排入 64 个读取任务，再逐个 get，避免队列被打满
    const PIPE: usize = 64;
    let mut scheduled = 0usize;
    for resolve_idx in 0..missing.len() {
        while scheduled < missing.len() && scheduled < resolve_idx + PIPE {
            let (j, id) = missing[scheduled];
            self.prefetch_expert(&switch_names[j], id)?;
            scheduled += 1;
        }
        let (j, id) = missing[resolve_idx];
        let _ = cache.borrow_mut().get(&switch_names[j], id)?;
    }
}
```

- 读取窗口是 64，不是“把整层专家一次读完”；窗口限制在途读取数量，控制队列等待和内存预留。
- 预算过小或单个专家大于预算时，`schedule` 直接绕过缓存而不是驱逐全部条目；这避免“永远不命中还不断丢热数据”的抖动。
- `evicts_lru_and_preserves_returned_references` 覆盖引用保护；`oversize_and_zero_budget_bypass_without_eviction_or_io` 覆盖超预算绕过。
- `pending_loads_obey_budget_and_queue_backpressure` 覆盖在途预算；三者共同约束淘汰、绕过与并发读取。::success[引用保护让淘汰与正在进行的计算解耦]

## 实践建议与设计启示

### 接入：最小可运行路径

读图提示：先构建二进制，再让服务读取只读模型目录，最后用兼容客户端接入。

```mermaid
flowchart TD
    accTitle: 本地启动与最小接入路径
    subgraph Host[本机]
        A[构建二进制]:::core
        B[serve 模型]:::entry
        C[健康检查]:::core
    end
    D[兼容客户端]:::external
    E[(只读模型目录)]:::store
    A --> B
    E --> B
    B --> C
    D -->|请求| B
```

模型目录至少要有 `config.json`、SafeTensors 权重和 `tokenizer.json`；权重可单文件或由 `model.safetensors.index.json` 指定分片，EOS 也可回退到模型配置。常用参数：`--quant` 设置共享权重量化，`--expert-cache-mib` 设置专家预算，`--cc` 设置并行 decoder 行数，`--prefix-cache-entries` 设置热 decoder 数，`--max-model-len` 限制上下文。

```bash
# 构建并启动一个本地 MoE 服务，模型目录必须保持只读
cargo build --release --locked
./target/release/inferrax serve /path/to/Qwen4-35B-A3B \
  --quant mxfp4 --expert-cache-mib 16384 --max-model-len 32768 \
  --cc 4 --prefix-cache-entries 4 --port 8080 --plain

# 另一个终端确认服务已就绪
curl -s http://127.0.0.1:8080/health | jq '{status, template, max_model_len, prefix_cache, expert_cache}'

# 用 OpenAI 兼容 SDK 发起流式请求，模型标识可传任意非空字符串或服务名
python - <<'PY'
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8080/v1", api_key="local")
for chunk in client.chat.completions.create(
    model="local-model",
    messages=[{"role": "user", "content": "用三句话说明 prefix cache"}],
    stream=True,
):
    print(chunk.choices[0].delta.content or "", end="")
PY
```

命令中的模型路径和内存参数是示例，不是通用推荐值；仓库 README 的吞吐/内存数字来自特定 M5 Max 配置，换设备后应通过 `/health` 和实际压测重新选 `--expert-cache-mib`。请求示例没有调用工具，因为源码确认的是协议解析与 `ToolCall` 输出，不是服务端执行工具并回填。

### 部署边界：一个进程，一个模型所有者

读图提示：统一内存由 Metal 和 OS 共享，模型目录是进程外只读输入。

```mermaid
flowchart TD
    accTitle: 单机部署的进程、GPU 与存储边界
    subgraph Host[本机]
        subgraph Proc[Inferrax 进程]
            H[HTTP 线程]:::entry
            E[引擎线程]:::core
            Q[(命令队列)]:::store
        end
        G[Metal GPU]:::external
        U[(统一内存)]:::store
    end
    D[(模型目录)]:::external
    C[API 客户端]:::entry
    C --> H
    H --> Q --> E
    E --> G
    G -.-> U
    D --> E
```

默认绑定 `127.0.0.1`，HTTP handler 没有鉴权；把 `--host` 改为公网地址等于开放本地推理能力。模型目录在服务生命周期内必须保持不变，因为 `Checkpoint` 持有只读 mmap 和 GPU 包装；替换权重文件、截断分片或重命名索引都会破坏这个契约。服务没有内置 TLS、多租户隔离或模型热替换，这些需要在外层代理或容器边界补足。::warning[不要把默认无鉴权的服务直接暴露到公网]

### 选型：先看模型能否驻留

读图提示：选型先问“权重能否全驻留”，再问“是否为 MoE”，而不是先调批处理参数。

```mermaid
flowchart TD
    accTitle: 模型驻留与专家缓存的选择条件
    A([模型与统一内存]):::entry --> B{能否全量驻留}:::core
    B -->|能| C([全量加载]):::ok
    B -->|不能| D{是否 MoE}:::core
    D -->|是| E[设置专家缓存上限]:::warn
    D -->|否| F[降低权重量化位宽]:::warn
    E --> G[验证驱逐与吞吐]:::core
```

如果模型连同 KV 与运行余量能全部放进统一内存，优先关闭专家缓存，减少读取和淘汰不确定性；如果放不下且是 MoE，用 `--expert-cache-mib` 给专家设硬上限，并通过 `/health` 观察 `expert_cache` 的驻留字节、命中与未命中。非 MoE 放不下时，先降低共享权重量化位宽或缩小模型；专家缓存帮不上忙。前缀缓存不是内存优化，它用额外的热 decoder 占内存换多轮 TTFT，`--prefix-cache-entries 0` 才是关闭它的方式。

### 排障：先分清等待、读取与重算

读图提示：先读 `/health` 的缓存计数，再决定是改前缀、改专家预算还是检查量化/草稿。

```mermaid
flowchart TD
    accTitle: 首 token 变慢时的排查顺序
    A([首 token 变慢]):::entry --> B[读取 health 指标]:::core
    B --> C{prefix 命中低}:::core
    C -->|是| D[检查系统与工具前缀]:::warn
    C -->|否| E{专家 miss 高}:::core
    E -->|是| F[提高缓存或降低并发]:::warn
    E -->|否| G[检查量化与草稿命中]:::core
```

| 可观察症状 | 优先检查 | 下一步 |
| --- | --- | --- |
| `prefix_cache.hits` 长期为 0 | 多轮消息是否每次都改写系统/工具前缀 | 固定模板边界，利用检查点回滚 |
| `expert_cache.misses` 高且驻留接近上限 | 缓存预算与并发请求数 | 提高预算或降低 `--cc`，比较 TTFT |
| 生成慢但缓存命中正常 | 量化位宽、草稿模型命中、批大小 | 换 `--quant`/关闭草稿做 A/B |
| 首 token 正常但输出中断 | 客户端断连、SSE 写超时、停止序列 | 查服务日志与请求终态 |

`/health` 暴露的是快照，`prefix_cache.misses` 与 `expert_cache.misses` 的统计口径不同：前者包含开启缓存后的每次查找未命中，后者包含预算不足或空负载等绕过。不要用单个计数器下结论，应把命中、驻留字节、active_requests 与请求上下文一起看。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 单 GPU、模型状态只能单线程修改 | 单一所有权 + 命令队列 | 改为多 GPU 时按模型分片设多个所有者，或显式分片调度 | 并发提交/取消，断言无跨请求 token 串扰 |
| token budget 与连续批处理 | 先计划、后执行、再提交 | 改为异步调度时要处理 in-flight plan 与超时 | 预算边界与晚到请求测试，断言部分 prompt 不出 token |
| 多轮系统提示和工具 schema 稳定 | 语义检查点 + 精确前缀匹配 | 多租户要隔离缓存键并限制快照内存 | 改写中间消息，断言回滚到更早检查点且输出一致 |
| 专家权重远大于内存 | 有界 slab + 字节预算 + 引用保护 | 改为分页 KV 时可保留引用保护，但淘汰策略要按页重做 | 预算满时换入新条目，断言旧引用仍可读 |
| 流式协议与客户端中断 | 取消可异步、缓存可保留 | 换协议要重新定义停止序列和终态映射 | 停止序列命中后下一轮请求，断言命中已生成前缀 |

最值得复用的是三条不变量：**提交与接纳可区分**、**失败后不重用已推进状态**、**缓存引用不失效**。它们比具体线程数、slab 大小或检查点数量更稳定，也更容易迁移到 vLLM、llama.cpp、mistral.rs 这类实现中；具体实现可以换，但这三条不变量一旦丢失，问题通常会表现为串扰、重复输出或内存释放后使用。

### 最小实现与边界测试

最小复刻先保留四件事：独占模型的 worker、带同步 ack 的提交队列、记录 `computed` 的 prefill/decode 调度器、带检查点位置的缓存条目。连续批处理、推测解码和分片量化可以后补；不要把“取消”做成只丢弃连接，否则 worker 会继续为无人接收的请求生成。

建议按以下顺序做边界测试，并用固定随机种子比较冷/热路径的 token 序列：

1. **超限请求**：发送 `Content-Length` 大于 32 MiB 的 body，预期 413，且 `total_requests` 不变。
2. **部分 prompt**：`token_budget=2` 提交 5 token prompt，预期前两个 tick 无 token，完整 prefill 后才产生首个 token。
3. **取消保留缓存**：生成两个 token 后取消，下一轮基于已生成 token 延长，预期 `cached_tokens` 包含取消前已提交的前缀。
4. **专家驱逐引用**：预算只容一个专家，读取第二个后仍持有第一个的 `Rc`，预期旧数据可读且新数据不覆盖。
5. **单请求失败隔离**：让一行产生非有限 logits，预期该行错误、同批另一行完成。

## 参考来源

### 相关高星 GitHub 仓库

- [vllm-project/vllm](https://github.com/vllm-project/vllm)：对照分页 KV、连续批处理和前缀缓存的更完整实现，理解 Inferrax 为什么刻意不采用跨请求页表共享。
- [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp)：另一条本地推理路线，重点是 GGUF、跨硬件后端与单机服务，可对照其模型权重管理和调度边界。
- [ml-explore/mlx](https://github.com/ml-explore/mlx)：Apple Silicon 上的阵列框架与统一内存模型，帮助理解 Inferrax 所替代的运行时层。
- [EricLBuehler/mistral.rs](https://github.com/EricLBuehler/mistral.rs)：Rust 推理与多后端服务的相近实现，可对照连续批处理、分页注意力和 Anthropic/OpenAI 兼容层。

### 相关深度文章与官方资料

- [OpenAI Chat Completions API 参考](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)：核对 Chat Completions 请求、SSE 分块与结束原因字段的官方语义。
- [Anthropic: Streaming messages](https://platform.claude.com/docs/en/build-with-claude/streaming)：核对 `message_start`、`content_block_delta`、`message_delta` 与 `message_stop` 的事件顺序，理解服务端协议适配的成本。
- [Apple: Running inline ML operations in a shader with Metal 4](https://developer.apple.com/documentation/metal/running-inline-ml-operations-in-a-shader-with-metal-4)：理解 Inferrax 将矩阵乘下沉到 Metal 4 TensorOps/NAX 的设备侧背景。
- [vLLM: Efficient Memory Management for Large Language Model Serving with PagedAttention](https://arxiv.org/abs/2309.06180)：PagedAttention 论文，提供分页 KV 的设计坐标，帮助判断“整页独占”模型的取舍。
