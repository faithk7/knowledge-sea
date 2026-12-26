---
slug: perence-continuous-batching-prefix-cache
title: Perence 源码导读：连续批调度、前缀复用与裸金属权重装载
summary: 沿着一次 OpenAI SSE 请求，拆解 Perence 如何用页预算、SSM 对齐的前缀缓存和可取消的连续批调度，把 Rust 控制面与 CUDA 执行面接在一起。
topics:
- open-source
tags:
- rust
- continuous-batching
- kv-cache
- llm-inference
- cuda
language: zh
status: published
access: free
published_at: 2026-12-26
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/pcificltd/perence
  references: []
  generated_at: 2026-12-26T01:53:35.049Z
---

## 核心结论

Perence 的主机侧不是“HTTP 壳 + 一个模型函数”，而是把请求生命周期、显存页生命周期和权重装载拆成了三个可独立检查的层次。阅读这份源码，重点不在逐个 CUDA kernel，而在看清控制面怎样决定执行面能做什么。

- **控制面单线程做决策**：`ConcurrentScheduler` 在 CPU 上规划每一步要推进哪些预填充块和解码槽，GPU 执行器只消费规划结果。
- **状态由页池和 Radix 树持有**：`PagedSlotPool` 用引用计数管理 16-token KV 页，`HybridRadixTree` 只在 KV 页和 SSM 检查点同时命中时才允许复用。
- **取消是协作式的**：客户端断开后，`StopOnDrop` 置位 `stop_flag`，GPU worker 在下一个检查点停止并释放槽位，而不是强行打断已提交的 kernel。
- **权重装载是启动期的一次性工程**：`.q4bin` 把量化张量、偏移和校验和固定成一个只读镜像，读取模式由文件系统与缓存状态决定。

==想复刻 Perence 的核心收益，先复刻它的资源所有权，而不是先复刻它的 kernel。==

## 背景

Perence 是面向 NVIDIA Ampere、Hopper、Blackwell 与 Google TPU v6e 的裸金属推理工程，MIT 许可。仓库既包含共享的 `qwen4-*` crate，也包含面向不同硬件和模型的独立 runtime。

本文只沿 Qwen4 系列共享的主机侧控制面展开：`qwen4-server`、`qwen4-cache`、`qwen4-weights`，以及它们与 `qwen4-model`、`qwen4-kernels` 的接口。其他引擎不混为一谈，未核对处会标注。

## 深入分析

下面先从一个真实并发场景建立系统边界，再逐个拆开组件，最后回到请求链路与关键取舍。

## 系统全景

假设一台 GPU 主机同时服务 16 个编程 Agent 会话。每个会话都带着约 4K token 的系统提示和工具定义，只追加一小段用户问题，客户端通过 OpenAI 兼容接口要求 SSE 流式返回。

这个场景有三条硬约束。第一，4K 前缀如果每个会话都复制一份 KV 页，显存很快会被重复内容吃掉；第二，Qwen4 是混合模型，除 KV 页外还有每请求的 SSM 状态，单恢复 KV 页并不足以续算；第三，客户端随时可能断开，已占用的页和 SSM 槽必须能归还。

```mermaid
flowchart TD
    accTitle: 单个进程内的请求控制面与执行面
    subgraph Client[客户端]
        A([OpenAI 客户端]):::entry
    end
    subgraph Server[服务进程]
        B[HTTP SSE 接入]:::core
        C[(GPU 任务队列)]:::store
        D[连续批调度器]:::core
        E[(页池与前缀树)]:::store
        F[权重镜像装载]:::core
        G[[GPU 执行与回传]]:::async
    end
    subgraph Disk[本地存储]
        H[(模型与状态文件)]:::store
    end
    A --> B
    B --> C
    C --> D
    D <-->|读写页表| E
    D --> G
    G -->|回传事件| B
    H --> F
    F --> G
```

这张图把**进程边界**和**状态归属**放在同一条链上：接入层只接触 socket 和请求队列，调度器只接触槽位与页表，GPU 执行器才接触显存中的 KV、SSM 和权重。客户端到接入层是 HTTP/SSE；接入层到调度器是进程内 `mpsc` 任务队列；调度器到执行器是同一 GPU worker 线程里的函数调用，图中按职责拆开。

如果为了“少一层”把接入和调度合并，HTTP 解析、连接探活会和微秒级 tick 抢同一条执行路径；如果把页池塞进请求对象，前缀生命周期就会退化成单个请求的生命周期，断开或重试时极易出现页未释放或提前释放。把权重装载独立出去，则能让启动期 I/O 与运行时调度解耦，也方便用 CPU 测试验证镜像格式。

| 子系统 | 组件与入口 | 主要职责 | 调用方与依赖 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 接入 | HTTP/SSE 接入 | 解析请求与合约头、编码、入队、SSE 写出、断连检测 | 客户端调用；依赖 `GpuJob` 队列和事件通道 | OpenAI JSON、请求头、SSE 事件 | `stop_flag`、socket、请求级事件通道 | `crates/qwen4-server/src/live_server.rs` 的 `handle_chat_completions`、`admit_request`、`next_event`、`StopOnDrop` |
| 调度 | 连续批调度器 | 准入、前缀提示、预填充/解码规划、页增长、槽释放 | GPU worker 调用；依赖页池与后端 | `ConcurrentJob`、`GenerateSummary` | 槽位数组、任务进度、固定前缀表 | `crates/qwen4-server/src/gpu_engine/scheduler.rs` 的 `ConcurrentScheduler`、`admit_aliasing`、`record_decoded`、`run_concurrent_batch_with` |
| 执行 | GPU 步进执行器 | 消费预填充/解码计划，发射 kernel，回传 token 与摘要 | 调度器调用；依赖 `qwen4-model` 与 `qwen4-kernels` | 槽位、页表、token 事件 | GPU 缓冲、CUDA graph、SSM/KV 设备状态 | `crates/qwen4-server/src/gpu_engine/scheduler.rs` 的 `ConcurrentJob`、`serve_single`；`crates/qwen4-model/src/forward.rs` |
| 状态 | 分页槽池 | 分配 KV 页与 SSM 槽、引用计数、固定前缀、边界页复制 | 调度器调用；被缓存层引用 | 槽位、页表、`SharedPrefixSlot` | `page_refcounts`、`free_pages`、`prefix_pins`、`slots` | `crates/qwen4-cache/src/paged_slot_pool.rs` 的 `PagedSlotPool` |
| 状态 | 前缀树与检查点 | 页哈希链匹配、SSM 检查点对齐、TTL 与逐出 | 缓存层调用；依赖 KV 页与 SSM 槽 | `HybridPrefixMatch`、检查点命中 | `RadixNode`、检查点表、租户树 | `crates/qwen4-cache/src/radix.rs` 的 `HybridRadixTree`、`prefix_and_caches.rs` 的 `UnifiedPrefixRadixCache` |
| 权重 | 权重镜像装载 | 预打包镜像头校验、按存储介质选读取模式、分发到 GPU | 启动流程调用；依赖文件系统与 GPU 后端 | `.q4bin` 字节、张量元数据 | 文件偏移、匿名页/映射、主机与设备缓冲 | `crates/qwen4-weights/src/flat_image.rs` 的 `FlatWeightImage`、`FlatImageHeader`、`FlatStreamOptions`；`boot_and_vmm.rs` 的 `DeviceFlatWeights` |

工作区用 Cargo path 依赖把这条边界固定下来，而不是只靠目录约定。下面只保留与本文主线相关的成员，实际清单更长：

```toml
[workspace]
members = [
    "crates/qwen4-core",     # 模型几何、dtype、显存预算
    "crates/qwen4-weights",  # `.q4bin` 与权重加载
    "crates/qwen4-kernels",  # CUDA/PTX 与 CPU 参考实现
    "crates/qwen4-cache",    # 分页 KV、SSM 槽、Radix
    "crates/qwen4-model",    # Qwen4 前向与 DFlash2
    "crates/qwen4-server",   # 连续批、HTTP/SSE 与运行时
]
```

`qwen4-cache` 不依赖 `qwen4-server`，因此引用计数、页表增长和前缀匹配可以用纯 CPU 单元测试覆盖；`qwen4-server` 再把它们接进 GPU worker。==分层是否真的成立，可以看依赖方向是否允许单测跨过 GPU。==

## 核心组件逐一拆解

以下按子系统展开。每个组件先给出职责边界和图，再给出触发方式、失败路径与可核对源码。表中的“子系统”边界与系统全景保持一致。

### 接入子系统：把流式响应变成可取消的资源

#### HTTP/SSE 接入组件

读图目标：一次流式请求如何从 POST 变成可取消的队列任务。

```mermaid
flowchart TD
    accTitle: 一次流式请求在接入层的去向
    A([POST 请求]):::entry --> B{请求合法}:::core
    B -->|无效| X([返回错误]):::danger
    B -->|有效| C[编码并提交任务]:::core
    C --> D[(GPU 任务队列)]:::store
    D --> E[等待流事件]:::async
    E --> F{客户端在线}:::core
    F -->|在线| G([写 SSE 帧]):::ok
    F -->|断开| X
```

接入组件解析 JSON、检查 `messages`、编码模板、解析缓存与 ZDR 合约，再把 `GpuJob::Generate` 入队；它不直接改页表，也不调用 CUDA。

请求合法后会先在 `spawn_blocking` 中做对话模板编码和图片 URL 解析，再调用 `admit_request` 生成 `EngineAdmission`。入队失败直接返回 503；入队成功后，流式和非流式都消费同一条 `mpsc::Receiver<StreamEvent>`，只是写回格式不同。

| 用法 | 触发条件 | 输入到输出 | 失败时谁接手 |
| --- | --- | --- | --- |
| SSE 流式 | 请求体 `stream: true` | chunked HTTP；role、content、reasoning、tool delta、finish 与 `[DONE]` | 响应头未发则 500 JSON；已发则 SSE error 帧并关闭 |
| 非流式 | 请求体 `stream: false` | 聚合 reasoning/content/tool 调用后返回一个 JSON | 返回 500 JSON，或客户端断开后直接结束 |
| 客户端断开 | `stream.peek` 看到 EOF 或写失败 | 不再写帧；`StopOnDrop` 置位 `stop_flag` | GPU worker 检查标志后释放槽位 |
| 输出反压 | 事件队列容量只剩 1 | `forward_token` 主动置位停止并投递错误 | 流结束，避免继续生成无人接收的 token |

`next_event` 把“等 GPU 事件”和“看客户端是否还在”放进同一个 `tokio::select!`。`watch_peer` 只有在尚未读到客户端下一条数据时才生效，避免把 keep-alive 流水线里的下一条请求误判成断开。

```rust
// crates/qwen4-server/src/live_server.rs：StopOnDrop、next_event，节选
struct StopOnDrop(Arc<AtomicBool>);

impl Drop for StopOnDrop {
    fn drop(&mut self) {
        // 无论处理函数是正常返回、提前 return 还是被取消，都通知 worker 停止
        self.0.store(true, Ordering::Relaxed);
    }
}

async fn next_event(
    stream: &TcpStream,
    event_rx: &mut mpsc::Receiver<StreamEvent>,
    watch_peer: &mut bool,
) -> Next {
    loop {
        let mut probe = [0u8; 1];
        tokio::select! {
            ev = event_rx.recv() => return ev.map_or(Next::WorkerGone, Next::Event),
            peeked = stream.peek(&mut probe), if *watch_peer => match peeked {
                Ok(0) | Err(_) => return Next::ClientGone,
                // 读到客户端数据通常意味着下一条请求，之后不再用 peek 判活
                Ok(_) => *watch_peer = false,
            },
        }
    }
}
```

第二个片段是 worker 回传 token 时的背压开关。它不等待网络，而是在队列快满时直接停止生成；这会牺牲当前请求的完整性，但能把 GPU worker 从慢客户端上解耦出来。

```rust
// crates/qwen4-server/src/live_server.rs：forward_token，节选
fn forward_token(
    stop_flag: &AtomicBool,
    event_tx: &mpsc::Sender<StreamEvent>,
    tok_id: i32,
) -> bool {
    if stop_flag.load(Ordering::Relaxed) {
        return false;
    }
    if event_tx.capacity() <= 1 {
        // 给错误事件留一个位置，并停止继续产出 token
        stop_flag.store(true, Ordering::Relaxed);
        let _ = event_tx.try_send(StreamEvent::Error("Client output buffer full".into()));
        return false;
    }
    event_tx.try_send(StreamEvent::Token(tok_id)).is_ok()
}
```

::warning[协作式取消不会抢占已提交的 CUDA kernel，只会在下一个 token 回调或预填充检查点生效。]

##### 设计与实践：HTTP/SSE 接入

核心设计是“单写者 + 单向事件流”：只有 HTTP 处理任务写 socket，worker 只通过有界通道投递事件；`stop_flag` 是唯一的跨线程取消信号。必须保持的不变量是，任务一旦入队，处理函数退出就一定要让标志可见，否则 worker 会继续为一个不存在的连接生成 token。

可迁移的实践是给长任务配“所有权守卫”和有界回传队列。代价是每 token 一次原子读；短请求用超时即可。最小契约是：生产者不阻塞，消费者退出可观察。边界测试：首个 token 前断开，期望停止标志为真、槽位最终释放。

#### 设计与实践：接入子系统

接入子系统把“网络生命周期”和“生成生命周期”分开：HTTP 层负责认证、解析、写回与断连检测，GPU 层只负责在检查点观察取消。它和调度子系统之间只传请求、取消标志与事件，不共享页表或显存指针。

这样网络抖动不会直接破坏 KV 状态，GPU 错误也只会以事件或 500 暴露。可迁移的原则是背压放队列、取消放原子标志、协议错误留接入层；更简单的方案是请求级超时。边界测试：通道容量压到 2，连续投递 token，期望生产者主动停止或明确失败，而不是无限阻塞。

### 调度与执行子系统：让每个 tick 有明确的所有权

#### 连续批调度器

读图目标：调度器持有哪些状态，真实 worker 循环又怎样把准入、预填充和解码接起来。

```mermaid
classDiagram
    accTitle: 调度器依赖的状态与生命周期类型
    class ConcurrentScheduler {
        -pool PagedSlotPool
        -jobs Option array
        -pinned_prefixes Vec
        +admit_with_shared_prefix SharedPrefixAdmission
        +record_decoded bool
        +release SlotJob
    }
    class PagedSlotPool {
        -page_refcounts Vec
        -prefix_pins HashMap
        +acquire_with_shared_prefix SharedPrefixSlot
        +grow
        +release
    }
    class SlotJob {
        +job_id u64
        +priority SlotPriority
        +prompt_len usize
        +prefilled usize
        +generated usize
        +max_tokens usize
    }
    class ConcurrentJob {
        +job_id u64
        +on_token callback
        +on_done callback
        +stop_flag Arc
    }
    class LiveConcurrentSlot {
        +job ConcurrentJob
        +next_token i32
        +history Vec
    }
    class SlotPriority {
        <<enumeration>>
        Interactive
        Background
    }
    ConcurrentScheduler *-- PagedSlotPool
    ConcurrentScheduler o-- SlotJob
    ConcurrentScheduler ..> ConcurrentJob
    LiveConcurrentSlot *-- ConcurrentJob
    SlotJob ..> SlotPriority
```

`ConcurrentScheduler` 组合 `PagedSlotPool` 并持有 64 个 `SlotJob`；`LiveConcurrentSlot` 组合 `ConcurrentJob`，放在 worker 的 `live` 表。准入成功后槽位才写进 `jobs`；枚举约束优先级，页可用量只能运行时检查。

```mermaid
flowchart TD
    accTitle: 真实 worker 循环里的槽位生命周期
    A([取出待处理任务]):::entry --> B{已取消}:::core
    B -->|是| X([直接结束]):::danger
    B -->|否| C[预留槽位与前缀]:::core
    C --> D[准入并预填充]:::core
    D --> E[每步记录 token]:::core
    E --> F{达到上限或取消}:::core
    F -->|是| G([释放槽位]):::ok
    F -->|否| E
```

真实的主机侧循环是 `run_concurrent_batch_with`：它从 `poll_new_jobs` 取任务放入 `pending`，在准入前剔除已取消任务，准入后把完成预填充的槽加入 `live`，每次解码由 `commit_plain_rows` 记录 token，最后 `release` 归还资源。

```rust
// crates/qwen4-server/src/gpu_engine/scheduler.rs：admit_aliasing，节选
let pinned = prefix.and_then(|h| {
    self.pool.shared_prefix(h.key)
        .filter(|pin| pin.tokens == h.tokens && h.tokens <= prompt_len)
        .map(|pin| pin.pages.clone())
});
let shared_pages = pinned.as_ref().map_or(0, |_| prefix.unwrap().tokens / KV_PAGE_TOKENS);
let needed = admission_kv_pages_needed(prompt_len.div_ceil(KV_PAGE_TOKENS) - shared_pages, max_tokens);
if needed > self.free_kv_pages() {
    return Err(SlotPoolError::OutOfKvPages { requested: needed, available: self.free_kv_pages() });
}
let admission = match (pinned, prefix) {
    (Some(pages), Some(h)) => {
        let sp = self.pool.acquire_with_shared_prefix(priority, &pages, h.tokens)?;
        if let Err(err) = self.pool.grow(sp.slot, prompt_len) {
            // 长出页失败必须回滚槽位，否则共享页引用会泄漏
            self.pool.release(sp.slot)?;
            return Err(err);
        }
        SharedPrefixAdmission { slot: sp.slot, shared_rows: (h.tokens / KV_PAGE_TOKENS) * KV_PAGE_TOKENS,
            boundary_copy: sp.boundary_copy }
    }
    _ => SharedPrefixAdmission { slot: self.pool.admit(priority, prompt_len)?, shared_rows: 0, boundary_copy: None },
};
self.insert_job(admission.slot, job_id, priority, prompt_len, max_tokens);
```

```mermaid
flowchart TD
  accTitle: 批调度提交与释放流程
  N0["算页"]
  N1["拿页"]
  N2["长页"]
  N3["SlotJob"]
  N4["record_decoded"]
  N5["release"]
  N6["页表"]
  N7["SSM 槽位"]
  N0 -->|"页不够直接返回"| N0
  N0 -->|"页足够则拿页"| N1
  N1 -->|"拿页后长页"| N2
  N2 -->|"长页成功写 SlotJob"| N3
  N2 -->|"长页失败释放槽位"| N5
  N4 -->|"按 token 增长页表并逐出"| N6
  N5 -->|"清除 SlotJob"| N3
  N5 -->|"归还 SSM 槽位"| N7
```

这段代码把“先算页、再拿页、再长页、最后登记任务”的顺序固定下来：页不够直接返回，长页失败释放槽位，成功后才写 `SlotJob`。`record_decoded` 与 `release` 是另外的提交点：前者按 token 增长页表并触发逐出，后者清除 `SlotJob` 并归还 SSM 槽。

##### 设计与实践：连续批调度器

核心设计是把“准入预算”和“任务进度”分开：页预算在拿到槽位前就算清，任务进度只在预填充/解码提交时推进。必须保持的不变量是，每个活跃槽只有一个 `SlotJob`，共享页引用与固定前缀表必须同步，失败回滚不能留下半占用的槽位。

可迁移的实践是让准入返回“可回滚的预留”，而非直接启动任务。代价是多一次 `grow` 和回滚路径；更简单的是准入时一次分配整段 prompt 页，代价是共享页利用率下降。最小实现保留“预检、预留、提交”三步。边界测试：固定前缀页正好用完剩余页，准入更长 prompt 时 `grow` 失败，期望空闲页不变。

#### GPU 步进执行器

读图目标：槽位从准入到释放经历哪些状态，取消在哪里生效。

```mermaid
stateDiagram-v2
    accTitle: 槽位从预填充到释放的生命周期
    [*] --> 排队
    排队 --> 预填充: 准入
    排队 --> 已取消: 断开
    预填充 --> 预填充: 完成一个块
    预填充 --> 解码: 块已填满
    预填充 --> 已释放: 取消或失败
    解码 --> 解码: 记录新 token
    解码 --> 已释放: 达到上限
    解码 --> 已释放: 取消
    已释放 --> [*]
    已取消 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 排队 | 无空闲槽或 KV 页 | 还没有 `SlotJob`，不占 SSM 槽与 KV 页 | 等待下次 tick；取消时直接 `finish_cancelled` |
| 预填充 | `prefilled < prompt_len` | 每 tick 最多推进 `prefill_chunk` 个 token；共享前缀行已写入 | 完成一个块、取消或失败后释放 |
| 解码 | `prefilled == prompt_len` 且 `generated < max_tokens` | 每个 token 可能触发页增长和 LRU 逐出 | 记录 token、自然完成或取消 |
| 已释放 | 调用了 `release` 或发生错误 | 页引用计数递减，SSM 槽回到空闲表 | 槽位可被下一次准入复用 |
| 已取消 | 排队期间客户端断开或任务被剔除 | 从未占用槽位与 KV 页，只回调 `finish_cancelled` | 无需释放，任务直接结束 |

执行器通过 `ConcurrentJob` 接收任务，任务带 `on_token` 与 `on_done` 两个回调；执行器负责 GPU 缓冲和 kernel，但不决定页的生死。

状态图里的“预填充/解码”并非独立枚举，而由 `prefilled`、`generated` 和 `prompt_len` 推导。`finish_cancelled` 返回 `Ok` 且 `finish_reason` 为 `stop`，取消请求能在 HTTP 层干净收尾。

```rust
// crates/qwen4-server/src/gpu_engine/scheduler.rs：ConcurrentJob，节选
pub struct ConcurrentJob {
    pub job_id: u64,
    pub input: GenerateInput,
    pub ext: GenerateRequestExt,
    pub on_token: ConcurrentTokenFn,
    pub on_done: Box<dyn FnOnce(anyhow::Result<GenerateSummary>) + Send>,
    pub stop_flag: Arc<AtomicBool>,
    pub enqueued_at: Instant,
    pub needs_worker_detok: bool,
}

impl ConcurrentJob {
    pub fn is_cancelled(&self) -> bool {
        self.stop_flag.load(Ordering::Relaxed)
    }

    fn finish_cancelled(self) {
        let summary = GenerateSummary {
            prompt_tokens: self.input.prompt_tokens.len(),
            finish_reason: "stop",
            queue_wait_us: self.queue_wait_us(),
            ..GenerateSummary::default()
        };
        // 取消不是错误：给客户端一个可解析的结束摘要
        (self.on_done)(Ok(summary));
    }
}
```

| 用法 | 触发条件 | 执行路径 | 可观察结果 |
| --- | --- | --- | --- |
| 单请求服务 | 只有一个待处理任务 | `serve_single_preemptible`，可被新到任务让出 | 低延迟，且能转为连续批 |
| 连续批 | 有多个活跃槽 | 混合批解码、短预填充与后台长预填充 | 吞吐与公平性优先 |
| 取消 | `is_cancelled()` 为真 | 在预填充块或 token 回调处停止，释放槽位 | `finish_cancelled`，不再产生 token |

::principle[执行器可以决定怎么算，但不能决定页归谁；页的所有权留在调度器和页池。]

##### 设计与实践：GPU 步进执行器

核心设计是“借用执行”：执行器拿到槽位和页表指针，执行一个 tick，然后返回。必须保持的不变量是，执行器不能偷偷扩容或释放页；所有共享页在进入执行器前已经由页池按引用计数保证存活。

```mermaid
flowchart TD
  accTitle: 停止标志如何让槽位回到基线
  N0["offer_token"]
  N1["finish"]
  N2["预填充"]
  N3["停止标志"]
  N4["槽位"]
  N2 -->|"预填充后置位"| N3
  N3 -->|"首 token 前检查"| N0
  N0 -->|"返回不继续后调用一次"| N1
  N1 -->|"结束后回到基线"| N4
```

可迁移的实践是给设备任务定义最小回调协议：`offer_token` 返回是否继续，`finish` 恰好调用一次。代价是回调必须非阻塞；更简单的做法是执行完一次性返回 token，但会失去流式。边界测试：预填充后、首 token 前置位停止标志，期望槽位回到基线。

#### 设计与实践：调度与执行子系统

这两个组件把“决定”和“执行”分开：调度器拥有槽位、页预算和优先级，执行器拥有设备缓冲和 kernel。它们共同保证每个 tick 的工作都能落到确定的槽位，并且取消、完成、失败三条路径最终都汇合到 `release`。

设计理念是把昂贵副作用集中到少数提交点，让准入与释放逻辑可测。可迁移的实践是把快速路径和批处理统一成同一套槽位协议，再让前者在需要时让出。代价是准入、抢占和回滚路径更多；边界测试：交互请求在后台长预填充进行中到达，期望后者让出而不是阻塞前者。

### 状态与复用子系统：共享前缀为何不能只共享 KV

#### PagedSlotPool

读图目标：共享前缀时整页与尾页分别怎样分配。

```mermaid
flowchart TD
    accTitle: 共享前缀准入时页池如何分配与复制边界页
    A([请求加入]):::entry --> B[查找固定前缀]:::core
    B --> C{前缀与页对齐}:::core
    C -->|整页对齐| D[共享整页并加引用]:::store
    C -->|有尾页| E[分配私有尾页]:::warn
    D --> F[分配 SSM 槽]:::store
    E --> F
    F --> G([返回槽位与页表]):::ok
```

`PagedSlotPool` 管理 KV 页和 SSM 槽。KV 页按 16 token 分页，FP8 下每页 166,400 字节；SSM 槽是每请求一份固定大小的循环状态。

`acquire_with_shared_prefix` 先校验前缀页仍存活，再按 `prefix_tokens / 16` 取得共享整页并把引用加一；余数落在最后一个不完整页上，不能共享。后续解码会从 `prefix_tokens` 继续写，因此页池为尾页分配新页并返回 `BoundaryCopyPlan`。

| 操作 | 触发入口 | 输入到输出 | 失败边界 |
| --- | --- | --- | --- |
| 新请求准入 | `admit` | 新页表 + 一个 SSM 槽 | `OutOfSlots`、`OutOfSsmSlots`、`OutOfKvPages` |
| 使用共享前缀 | `acquire_with_shared_prefix` | 共享页引用 + 可选边界复制 | 前缀页被释放、页数不匹配 |
| 固定前缀 | `pin_shared_prefix` | 前缀页引用加一，记录 `SharedPrefixPin` | 重复固定或前缀不存活 |
| 释放槽位 | `release` | 页引用递减，SSM 槽归还 | 槽位不活跃 |

```rust
// crates/qwen4-cache/src/paged_slot_pool.rs：acquire_with_shared_prefix，节选
self.check_live_prefix(prefix_pages, prefix_tokens)?; // 页数与存活引用都要对得上
let full_pages = prefix_tokens / KV_PAGE_TOKENS;
let copy_tokens = prefix_tokens % KV_PAGE_TOKENS;
// 尾部不足一页时必须私有化，否则新 token 会覆盖共享前缀页
let tail = self.take_pages(usize::from(copy_tokens > 0))?;
let ssm_slot_id = self.free_ssm_slots.pop().ok_or(SlotPoolError::OutOfSsmSlots)?;
let shared = &prefix_pages[..full_pages];
self.retain(shared);
let boundary_copy = tail.first().map(|&dst_page| BoundaryCopyPlan {
    src_page: prefix_pages[full_pages],
    dst_page,
    copy_tokens,
});
let mut page_table = shared.to_vec();
page_table.extend(tail);
self.slots[idx] = Some(SlotState {
    page_table,
    seq_len: prefix_tokens,
    ssm_slot_id,
    priority,
});
```

```mermaid
flowchart TD
  accTitle: 如何先保留再暴露槽位
  N0["retain 前缀页"]
  N1["引用计数"]
  N2["check_live_prefix"]
  N3["槽位"]
  N4["grow"]
  N5["ShrinkNotSupported"]
  N0 -->|"增加引用"| N1
  N1 -->|"全部大于 0 才放行"| N2
  N2 -->|"校验通过后暴露"| N3
  N4 -->|"只增不减"| N1
  N4 -->|"缩表请求被拒绝"| N5
```

页池的约束是“先 retain 再暴露槽位”：只有当前缀页引用计数都大于 0 时，`check_live_prefix` 才放行；`grow` 只增不减，想缩表会返回 `ShrinkNotSupported`。这让槽位生命周期与页引用计数保持单调，避免并发释放时出现悬空页号。

##### 设计与实践：PagedSlotPool

核心设计是用**引用计数**替代“复制整段前缀”。必须保持的不变量有两层：共享整页只读，任何可能写入的尾页都在准入时私有化；每个被页表或固定前缀引用的页，引用计数都必须大于 0。

可迁移的实践是把“共享”和“可写”在设计时分开：最便宜的写时保护不是缺页中断，而是在接管时复制最多一页。代价是每个共享前缀多一次尾页拷贝；简单替代是每请求拷贝全部 KV，但显存和预填充都会放大。边界测试：共享前缀后第二个请求写入新 token，期望尾页私有且引用计数正确。

#### HybridRadixTree

读图目标：页哈希匹配怎样落到可复用的 SSM 检查点。

```mermaid
flowchart TD
    accTitle: 前缀匹配如何从页哈希走到可复用检查点
    A([计算页哈希链]):::entry --> B[从根逐页匹配]:::core
    B --> C{找到子节点}:::core
    C -->|否| D[返回最深对齐点]:::warn
    C -->|是| E[记录 KV 页与检查点]:::core
    E --> B
    D --> F{存在检查点}:::core
    F -->|是| G([复用 KV 与 SSM]):::ok
    F -->|否| H([放弃复用]):::danger
```

`HybridRadixTree` 按 `page_size` 把页做链式哈希，子页哈希依赖父页；Qwen4 服务端传 16，同一 token 序列只有在正确深度才能得到同一哈希。

`match_prefix` 会沿着树走尽可能深，顺手记录沿途的 KV 页和最近的 SSM 检查点；但它最后返回的 `matched_pages` 不是“树里匹配到多少页”，而是“最深检查点之前的页数”。`raw_kv_matched_pages` 则保留原始匹配深度，方便观测“KV 命中但状态没对齐”的浪费。

| 操作 | 触发入口 | 结果 | 失败或退化 |
| --- | --- | --- | --- |
| 插入前缀 | `insert_prefix` / `insert_prefix_metadata_only` | 引用 KV 页和检查点，返回叶节点 | 页或检查点无效时原子失败，不泄漏引用 |
| 匹配前缀 | `match_prefix` | 返回 KV 页列表与最深 SSM 检查点 | 无检查点时返回 0 页 |
| 逐出 | `evict_lru` | 按叶子访问时间释放 KV 页和检查点 | 被 pin 的路径不可逐出 |
| 过期 | `prune_expired` | 清理租户树里的检查点与页 | 材料只说明 TTL 与 run claim，不推断更多策略 |

```rust
// crates/qwen4-cache/src/radix.rs：match_prefix，节选并压缩排版
    let mut curr_id = ROOT_NODE_ID;
    let mut raw_kv_pages = Vec::new();
    let mut deepest_aligned = None;
    for &hash in page_hashes {
        let next_id = self.nodes.get(&curr_id)
            .and_then(|n| n.children.get(&hash).copied());
        let Some(child_id) = next_id else { break; };
        self.touch_node(child_id);
        if let Some(child) = self.nodes.get(&child_id) {
            if let Some(kv_page) = child.kv_page_id { raw_kv_pages.push(kv_page); }
            if let Some(ssm_slot) = child.ssm_checkpoint {
                deepest_aligned = Some((raw_kv_pages.len(), ssm_slot, child_id));
            }
        }
        curr_id = child_id;
    }
    let raw_kv_matched_pages = raw_kv_pages.len();
    match deepest_aligned {
        Some((aligned_pages, ssm_slot, node_id)) => {
            // 只返回到检查点的页；再深的 KV 页缺少可恢复的 SSM 状态
            raw_kv_pages.truncate(aligned_pages);
            HybridPrefixMatch { matched_pages: aligned_pages,
                matched_tokens: aligned_pages * self.page_size, kv_page_ids: raw_kv_pages,
                ssm_checkpoint: Some(ssm_slot), checkpoint_node_id: Some(node_id),
                raw_kv_matched_pages }
        }
        None => HybridPrefixMatch { matched_pages: 0, matched_tokens: 0, kv_page_ids: Vec::new(),
            ssm_checkpoint: None, checkpoint_node_id: None, raw_kv_matched_pages },
    }
```

树节点可以只有 KV 页、没有检查点，但匹配不会把它算作可复用：Qwen4 的 30 层线性注意力需要 SSM 状态才能续算，只恢复 KV 会把前向算错。服务端按租户分树，检查点带 TTL；盲存密钥或 ZDR 合约会关闭自动前缀读取，写回与固定还要求 TTL 大于 0。

##### 设计与实践：HybridRadixTree

核心设计是“双条件复用”：KV 页命中只是必要条件，SSM 检查点对齐才是充分条件。必须保持的不变量是，树返回的每段前缀都能从页池恢复到对应槽位，且被 pin 的路径不能被逐出；`raw_kv_matched_pages` 与 `matched_pages` 的差值，就是这部分“看起来命中、实际不能复用”的页。

可迁移的是记录“恢复到哪个深度合法”，而非只记匹配长度。代价是检查点多占内存；纯全注意力模型可把检查点退化为页边界。边界测试：38 页匹配、检查点在第 32 页，期望只复用 32 页，而 `raw_kv_matched_pages` 为 38。

#### 设计与实践：状态与复用子系统

页池和前缀树共同把显存复用从“请求内优化”提升为“跨请求资源管理”：页池保证共享页的生命周期和私有尾页，前缀树决定哪些前缀有资格被共享。两者通过页号与检查点 ID 交互，不互相持有对方的锁。

```mermaid
flowchart TD
  accTitle: 取消一个请求后共享页如何保留
  N0["引用计数"]
  N1["请求一"]
  N2["请求二"]
  N3["共享页"]
  N4["取消请求一"]
  N5["保留共享页"]
  N1 -->|"共享前缀"| N3
  N2 -->|"共享前缀"| N3
  N3 -->|"增加引用计数"| N0
  N1 -->|"发起取消"| N4
  N4 -->|"减少其引用"| N0
  N0 -->|"引用非零则保留"| N5
```

设计理念是分开验证“能不能复用”和“怎么安全释放”：先做引用计数页池，再做前缀索引，最后加 TTL、租户和 pin。代价是状态更多、调试要同时看引用计数和树节点。最小契约是“页号有效、引用非零、检查点对齐”。边界测试：两个请求共享前缀，取消其中一个，共享页仍应为另一个保留。

### 权重与存储子系统：启动期把不确定性收敛掉

#### FlatWeightImage

读图目标：镜像头部、张量与加载选项之间是什么关系。

```mermaid
classDiagram
    accTitle: 权重镜像的类型关系与读取配置
    class FlatWeightImage {
        -header FlatImageHeader
        -index HashMap
        -backing FlatImageBacking
        +data_slice
        +tensor_ptr
    }
    class FlatImageHeader {
        +version u32
        +data_offset u64
        +data_len u64
        +checksum_fnv1a64 u64
        +tensors Vec
    }
    class FlatTensorMeta {
        +name String
        +offset u64
        +len u64
        +dtype FlatDType
    }
    class FlatImageLayout {
        +reserve
        +build_header_for_payload
    }
    class FlatLoadMode {
        <<enumeration>>
        Auto
        Direct
        Warm
        Network
    }
    class FlatLoadOptions {
        +threads usize
        +use_o_direct bool
        +verify_checksum bool
    }
    FlatWeightImage *-- FlatImageHeader
    FlatImageHeader *-- FlatTensorMeta
    FlatImageLayout ..> FlatImageHeader
    FlatWeightImage ..> FlatLoadMode
    FlatWeightImage ..> FlatLoadOptions
```

`FlatWeightImage` 是 `.q4bin` 在主机内存中的只读视图；头部记录版本、精度、数据偏移、长度、校验和与张量表。`FlatImageLayout` 在打包时按 4 KiB 对齐分配偏移。

类型层面，`FlatWeightImage` 组合 `FlatImageHeader`，后者组合 `FlatTensorMeta`。Qwen4 启动的流式路径用 `FlatStreamOptions` 把 `.q4bin` 分块送入 `DeviceFlatWeights`；`FlatWeightImage` 是主机侧整镜像视图。

```rust
// crates/qwen4-weights/src/flat_image.rs：镜像元数据，节选
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FlatTensorMeta {
    pub name: String,
    pub offset: u64,
    pub len: u64,
    pub shape: Vec<usize>,
    pub dtype: FlatDType,
    pub tensor_scale: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlatImageHeader {
    pub version: u32,
    pub precision: String,
    pub data_offset: u64,
    pub data_len: u64,
    pub checksum_fnv1a64: u64,
    pub tensors: Vec<FlatTensorMeta>,
}
```

`FlatImageHeader::validate_tensor_bounds` 会逐个检查 `offset + len <= data_len`；这一步发生在使用任何张量指针之前，避免坏头部把越界偏移带进装载流程。

```mermaid
flowchart TD
    accTitle: 权重镜像从文件到显存的读取决策
    A([启动装载]):::entry --> B[读取头部与张量表]:::core
    B --> C{文件系统类型}:::core
    C -->|本地盘| D[直接并行读]:::store
    C -->|内存盘| E[Warm 缓冲读]:::warn
    C -->|网络盘| F[顺序网络读]:::external
    D --> G[校验并构建镜像]:::core
    E --> G
    F --> G
    G --> H([上传 GPU]):::ok
```

读取模式由 `resolve` 按文件系统 magic 与缓存状态决定：ext4、XFS、overlayfs、btrfs 走 `Direct`，tmpfs 走 `Warm`，FUSE、NFS、SMB2、Ceph、Lustre 走 `Network`，未知类型退回 `Warm`。`Direct` 先试 `O_DIRECT`，失败再缓冲读。

```rust
// crates/qwen4-weights/src/flat_image.rs：主机侧整镜像装载，节选
pub fn load_direct_parallel_with_options(
    path: &Path,
    options: FlatLoadOptions,
) -> Result<(Self, FlatLoadStats), WeightsError> {
let header = read_flat_image_header(path)?;
let data_offset = header.data_offset as usize;
let data_len = header.data_len as usize;

// 先在主机侧申请对齐的大页缓冲，避免读到普通堆内存后再次搬运
let mut backing = MmapHugeAnon::new(data_len)?;
let (file, used_o_direct) = if options.use_o_direct {
    open_direct_or_fallback(path)? // 打开失败不终止，回退到缓冲读
} else {
    (File::open(path)?, false)
};
let threads = options.threads.clamp(1, 32);

// 每个线程从独立偏移开始，按 4 KiB 对齐的 stride 切分
// ... 省略线程内 read_exact_at 循环 ...
if options.verify_checksum {
    let actual = compute_payload_checksum(&backing.as_slice()[..data_len], &header.tensors);
    if actual != header.checksum_fnv1a64 {
        return Err(WeightsError::InvalidFlatImage("checksum mismatch".into()));
    }
}
let img = Self::from_parts(header, FlatImageBacking::HugeAnon(backing), 0);
Ok((img, stats)) // stats 统计线程数、吞吐与是否使用 O_DIRECT
}
```

```mermaid
flowchart TD
  accTitle: 读取校验与直读回退
  N0["validate_tensor"]
  N1["张量"]
  N2["校验和"]
  N3["payload"]
  N4["open_direct"]
  N5["O_DIRECT"]
  N0 -->|"校验偏移与长度"| N1
  N1 -->|"通过后读取"| N3
  N3 -->|"按校验和验证整段"| N2
  N4 -->|"可用则用"| N5
  N5 -->|"直接读取"| N3
  N4 -->|"不可用则回退"| N3
```

注释为讲解补充，线程内循环与错误汇总已省略。这里的两个约束值得保留：先用 `validate_tensor_bounds` 校验每个张量的偏移与长度不越界，再在读取后按校验和验证整段 payload；`open_direct_or_fallback` 让 `O_DIRECT` 成为“可用则用”的优化，而不是启动硬依赖。

| 读取模式 | 适用条件 | 行为 | 代价 |
| --- | --- | --- | --- |
| `Direct` | 本地块文件系统、冷缓存 | 多线程 `O_DIRECT` 直读，失败回退缓冲 | 需要对齐缓冲，可能绕过页缓存 |
| `Warm` | tmpfs、已缓存的镜像或未知文件系统 | 走 buffered read，复用页缓存 | 可能挤占主机内存 |
| `Network` | NFS/SMB/Ceph/Lustre 等 | 顺序读，避免随机 IO | 依赖远端带宽与顺序性 |
| `mmap` | 主机内存充足、希望零拷贝 | 直接映射镜像，按需 populate | 对页面回收与地址空间敏感 |

##### 设计与实践：FlatWeightImage

核心设计是把“模型装载”做成可校验的只读镜像，而不是每次启动都重新解释 safetensors。必须保持的不变量是，张量区间落在 `data_len` 内、数据偏移与长度 4 KiB 对齐、校验和覆盖整段 payload；任何一项失败都应在装载阶段终止，而不是让错误权重进入 GPU。

可迁移的实践是把一次性准备工作产物化：预计算偏移、量化、scale 布局和校验和。代价是打包流程与版本管理更复杂，镜像也失去单张量可替换性；模型很小、启动不敏感时，直接 `mmap` 原始文件更简单。边界测试：篡改镜像一字节应装载失败；放到 tmpfs 应自动走 `Warm`。

#### 设计与实践：权重与存储子系统

权重子系统把启动流程拆成“读镜像”和“把镜像分发到设备”两段：前者只关心文件格式与主机内存，后者只关心 GPU 缓冲和模型布局。它和运行时状态（KV/SSM）完全分离，因此可以用 CPU 测试验证镜像与校验，不需要真实 GPU。

设计理念是把不确定性关在启动阶段：文件系统不支持 `O_DIRECT`、镜像损坏或边界越界，都在 READY 前失败。可迁移的是给大文件加载做“模式解析 + 回退 + 校验和”；代价是启动代码更复杂，收益是 tmpfs、网络盘和本地盘上行为可预测。

## 核心运行链路

```mermaid
sequenceDiagram
  accTitle: 请求链路中的参与者与跨进程边界
  participant N0 as "客户端"
  participant N1 as "接入层"
  participant N2 as "ConcurrentScheduler"
  participant N3 as "GPU 执行器"
  N0 ->> N1 : HTTP/SSE 跨进程
  N1 ->> N2 : 请求进入调度
  N2 ->> N3 : 同线程职责协作
  N3 ->> N2 : 执行结果
  N2 ->> N1 : 完成结果
  N1 ->> N0 : SSE 返回
```

下面把系统全景中的名字原样带回来，追踪一个真实请求。需要注意：`ConcurrentScheduler` 与 GPU 执行器在同一个 GPU worker 线程里，下面的时序图按职责把它们画成两个参与者；跨进程的只有客户端到接入层的 HTTP/SSE。

### 成功路径：从 POST 到 SSE 结束

```mermaid
sequenceDiagram
    accTitle: 一次流式请求从入口到 SSE 结束的成功主链路
    box 客户端
        participant C as OpenAI 客户端
    end
    box 服务进程
        participant I as HTTP SSE 接入
        participant S as 连续批调度器
        participant P as 页池与前缀树
        participant G as GPU 执行器
    end
    C->>I: POST /v1/chat/completions
    I->>I: 解析请求并编码 token
    I->>S: 投递 GpuJob
    Note over I,S: mpsc 异步交接，接入层随后等待事件
    S->>P: 预留 KV 页与前缀
    P-->>S: 槽位与页表
    S->>G: 执行预填充
    G-->>S: 首个 token
    S->>S: complete_prefill
    S-->>I: 首个 token 事件
    I-->>C: 首个 SSE 数据块
    loop 每个调度 tick
        S->>G: 批量解码
        G-->>I: token 事件
        I-->>C: SSE 数据块
        S->>P: record_decoded 增长页表
    end
    S->>P: release 槽位与页引用
    I-->>C: finish_reason 与 DONE
```

关键提交点有三处：`admit_aliasing` 成功才占槽位和页；`complete_prefill` 推进 `prefilled`；`record_decoded` 推进 `generated` 与页表。`I->>S` 是异步投递，`S->>G` 是 worker 内同步调用；`G-->>I` 通过通道回传，不等待 socket。

准入可能因为页不够而失败：`reserve_prefill_slot` 先尝试逐出 LRU 共享前缀；若仍不足就返回 `Ok(None)`，`admit_concurrent_job` 把任务放回队列，等下一轮再试。只有配置类错误才走 `Err` 并立刻回调客户端。

```rust
// crates/qwen4-server/src/gpu_engine/scheduler.rs：reserve_prefill_slot，节选
fn reserve_prefill_slot<B: ConcurrentSlotBackend>(
    backend: &mut B,
    sched: &mut ConcurrentScheduler,
    job: &ConcurrentJob,
) -> Result<Option<PrefillReservation>, SlotPoolError> {
    let now = release_stale_auto_prefixes(backend, sched);
    let l1_hint = backend.l1_prefix_hint(job);
    let auto_hint = if l1_hint.is_none() { backend.auto_prefix_hint(job) } else { None };
    while !job.is_cancelled() {
        match admit_with_prefix_hints(sched, job, l1_hint, auto_hint.as_ref(), now) {
            Ok(admission) => return Ok(Some(PrefillReservation {
                slot: admission.slot,
                shared_rows: admission.shared_rows,
                l1_hint,
                auto_hint,
            })),
            Err(SlotPoolError::OutOfKvPages { .. }) if sched.evict_lru_shared_prefix() => {}
            Err(SlotPoolError::OutOfSlots | SlotPoolError::OutOfSsmSlots | SlotPoolError::OutOfKvPages { .. }) => break,
            Err(err) => return Err(err),
        }
    }
    Ok(None)
}
```

`Ok(None)` 表示“这次没准入，等下一 tick”，调用方会把 job 放回 pending；`Err(err)` 表示配置或页错误，直接通过 `on_done` 返回给接入层。这个区分很重要：容量不足是正常背压，不应变成 500。

### 失败与恢复：客户端断开和预填充失败

```mermaid
sequenceDiagram
    accTitle: 客户端断开后取消如何传播并归还槽位
    participant C as 客户端
    participant I as 接入
    participant S as 调度器
    participant P as 页池
    participant G as GPU 执行器
    C--xI: 关闭连接
    I->>I: 丢弃守卫并置 stop_flag
    S->>S: 检查 is_cancelled
    alt 已占用槽位
        S->>G: 在下一检查点停止
        G-->>S: 结束当前步
        S->>P: release 并归还 SSM 槽
        S->>I: finish_cancelled
    else 仍在排队
        S->>S: 跳过准入
        S->>I: finish_cancelled
    end
```

图中 `S->>S` 发生在 worker 调度循环里，不是接入层直接改页表。请求还在 pending 时，`admit_concurrent_job` 会检查 `is_cancelled` 并 `finish_cancelled`；已占槽位时，执行器在下一检查点停止，再由 `release_concurrent_slot` 归还资源。

```rust
// crates/qwen4-server/src/gpu_engine/scheduler.rs：release_concurrent_slot，节选
pub fn release_concurrent_slot<B: ConcurrentSlotBackend>(
    backend: &mut B,
    sched: &mut ConcurrentScheduler,
    slot: usize,
    zdr: bool,
) {
    let shared_pages = sched.slot_shared_rows(slot) / KV_PAGE_TOKENS;
    let private = sched.slot_state(slot)
        .map(|st| &st.page_table[shared_pages.min(st.page_table.len())..])
        .unwrap_or_default();
    // 只清私有页；共享前缀页仍可能被其他槽或固定前缀引用
    backend.scrub_released_slot(slot, private, zdr);
    let _ = sched.release(slot);
    backend.release_slot(slot);
}
```

```mermaid
sequenceDiagram
  accTitle: 预填充失败后如何释放并回传错误
  participant N0 as "预填充"
  participant N1 as "admit_concurrent_job"
  participant N2 as "槽位"
  participant N3 as "on_done(Err)"
  participant N4 as "接入层"
  N0 ->> N1 : 返回错误
  N1 ->> N2 : 先释放槽位
  N1 ->> N3 : 再通过 on_done(Err)
  N3 ->> N4 : 交回错误
```

这段也揭示了 ZDR 边界：`scrub_released_slot` 是否真正清私有页取决于 ZDR 与后端；共享前缀页不会被单个请求释放时清掉。预填充若返回错误，`admit_concurrent_job` 会先释放槽位，再通过 `on_done(Err)` 把错误交回接入层。

::success[断开连接不是内存泄漏的理由：排队中直接取消，占用中走检查点并释放。]

## 关键机制与设计取舍

### 机制：以 SSM 检查点对齐的前缀复用

先看一个最容易被“命中率”掩盖的边界：两个请求的页哈希匹配到 38 页，但树里只有第 32 页带着 SSM 检查点。此时系统只复用 32 页，剩下的 6 页要重新预填充。读图目标是确认“匹配深度”和“可复用深度”为什么不是同一个数。

```mermaid
flowchart TD
    accTitle: 前缀命中为何必须截断到状态检查点
    A([请求页哈希]):::entry --> B[沿树匹配页]:::core
    B --> C{找到最深检查点}:::core
    C -->|没有| D([放弃复用]):::warn
    C -->|有| E[截断到检查点页]:::core
    E --> F[恢复 KV 与 SSM]:::store
    F --> G([从截断点继续]):::ok
```

`HybridPrefixMatch` 同时返回 `matched_pages` 与 `raw_kv_matched_pages`：前者是可复用深度，后者是原始 KV 深度。服务端按租户分树，检查点带 `expires_at`、`last_used` 和 `run_claims`，TTL 到期或 run 删除后会从树中移除。

```rust
// crates/qwen4-cache/src/radix.rs：HybridPrefixMatch，节选
pub struct HybridPrefixMatch {
    pub matched_pages: usize,        // 只统计到最深 SSM 检查点
    pub matched_tokens: usize,
    pub kv_page_ids: Vec<KvPageId>,
    pub ssm_checkpoint: Option<SsmSlotId>,
    pub checkpoint_node_id: Option<RadixNodeId>,
    pub raw_kv_matched_pages: usize, // 原始 KV 页匹配深度，用于诊断
}
```

源码测试把这个约束固定住了：构造 40 页、只在第 32 页放检查点，查询到 38 页相同前缀时，`raw_kv_matched_pages` 为 38，而 `matched_pages` 为 32。这说明设计者宁可少复用 6 页，也不返回一个无法恢复循环状态的前缀。

源码事实是“匹配会截断到检查点”；“为什么值得牺牲命中率”属于设计推断：Qwen4 的线性注意力层状态与 token 位置强绑定，缺少 SSM 状态就无法正确续算，返回错误的复用比重新算更贵。这个机制对纯全注意力模型可以简化：如果所有层都只有 KV，检查点退化为页边界，只需保证页哈希链和页引用计数。

边界测试：同一棵树插入两条前缀，第一条有检查点、第二条只有 KV；分别匹配，期望第一条返回非零页数，第二条返回 0，且两者的 KV 页引用计数在插入后都保持正确。

### 机制：用页预算把“排队”留在调度器

页预算决定一个请求何时能真正占用槽位。准入时先计算私有页和输出余量，再减去可共享的前缀页；不足时先逐出 LRU 固定前缀，仍不足就留在 pending。读图目标是看清“OOM”在哪个阶段是背压、在哪个阶段才是错误。

```mermaid
flowchart TD
    accTitle: 准入时如何为 KV 页做预算与退让
    A([请求尝试准入]):::entry --> B[算私有页与输出余量]:::core
    B --> C{空闲页足够}:::core
    C -->|是| D[分配并沿用共享页]:::ok
    C -->|否| E[逐出 LRU 共享前缀]:::warn
    E --> F{释放够页}:::core
    F -->|是| D
    F -->|否| G[留在队列]:::danger
```

`admission_kv_pages_needed` 等于私有 prompt 页数加 `min(ceil(max_tokens / 16), 256)`。输出预留上限 256 页即 4096 token，避免大 `max_tokens` 在一次准入时锁死全卡；超出部分没有预占，长生成仍可能耗尽页池。

```rust
// crates/qwen4-server/src/gpu_engine/scheduler.rs：准入预算，节选
pub fn admission_kv_pages_needed(private_prompt_pages: usize, max_tokens: usize) -> usize {
    private_prompt_pages
        + max_tokens.div_ceil(KV_PAGE_TOKENS)
            .min(ADMISSION_OUTPUT_HEADROOM_MAX_PAGES)
}

// admit_aliasing：共享前缀只扣掉整页部分，剩余页数必须可用
let needed = admission_kv_pages_needed(
    prompt_len.div_ceil(KV_PAGE_TOKENS) - shared_pages,
    max_tokens,
);
let available = self.free_kv_pages();
if needed > available {
    return Err(SlotPoolError::OutOfKvPages { requested: needed, available });
}
```

```mermaid
sequenceDiagram
  accTitle: 页不足时逐出并保留任务
  participant N0 as "reserve_prefill_slot"
  participant N1 as "OutOfKvPages"
  participant N2 as "evict_lru"
  participant N3 as "admit_concurrent_job"
  participant N4 as "record_decoded"
  participant N5 as "kv_oom_truncations"
  N0 ->> N1 : 遇到页不足
  N1 ->> N2 : 逐出共享前缀
  N2 ->> N0 : 直到准入成功或无前缀
  N0 ->> N3 : 返回 None 时保留任务
  N4 ->> N2 : 生长期缺页也逐出
  N4 ->> N5 : 最终失败计数
```

`reserve_prefill_slot` 遇到 `OutOfKvPages` 会调用 `evict_lru_shared_prefix`，直到准入成功或无前缀可逐出；返回 `None` 时 `admit_concurrent_job` 保留任务。`record_decoded` 生长期缺页也会逐出，最终失败会计入 `kv_oom_truncations`。

取舍是“准入时预留一部分、生成时按需增长”：准入不会因 `max_tokens` 过大而永远失败，但长生成可能中途缺页。实现应显式化“预留上限”和“失败策略”：拒绝请求、截断生成，还是逐出前缀。

边界测试：把页池设为只够 64 个 token 输出，令请求 `max_tokens = 4900`。准入成功只证明前 4096 token 有预算；继续解码直到页池耗尽，期望 `record_decoded` 尝试逐出共享前缀，若无可逐出项则返回 `OutOfKvPages` 并增加 `kv_oom_truncations`。

### 机制：按页预算与接受率投票决定投机解码

投机解码要一次为 `k` 个草稿 token 预留 KV 行。读图目标是看清哪种检查会让整轮退回普通解码，哪种检查只触发一次投票。

```mermaid
flowchart TD
    accTitle: 投机解码如何逐槽位决定
    A([活跃解码槽]):::entry --> B{预留 k 行成功}:::core
    B -->|否| P([整轮走普通解码]):::danger
    B -->|是| C{硬否决存在}:::core
    C -->|是| P
    C -->|否| D{接受率投票}:::core
    D -->|通过| F([投机与普通混合]):::ok
    D -->|不通过| P
```

`concurrent_decode_tick` 先为每个槽预留 `history + k` 行。任一槽预留失败，或出现 `NoPool`、`BatchBounds`、`RowCap`、`SeqLimit`、`KvPages` 等硬否决，整轮都退回普通解码。

```rust
// crates/qwen4-server/src/gpu_engine/spec_and_grammar.rs：否决原因，节选
pub enum SpecRowVeto {
    NoPool,
    BatchBounds,
    RowCap,
    RingCoverage,
    Sampling,
    SeqLimit,
    KvPages,
    LowAcceptance,
}
```

```rust
// crates/qwen4-server/src/gpu_engine/scheduler.rs：投机开关，节选
pub fn choose_tick_spec_mode_with_grammar(
    spec_eligible: usize,
    low_acc: usize,
    last_tick_was_spec: bool,
    has_active_json_spec: bool,
) -> bool {
    if has_active_json_spec && spec_eligible > 0 {
        return true; // JSON 约束仍在投机路径上校验
    }
    let total = spec_eligible + low_acc;
    if total == 0 || spec_eligible == 0 {
        return false;
    }
    // 带滞回：上一轮已投机时门槛更低，避免在阈值附近来回抖动
    if last_tick_was_spec {
        spec_eligible * 10 >= total * 4
    } else {
        spec_eligible * 10 >= total * 6
    }
}
```

接受率不是逐槽踢出：`choose_tick_spec_mode_with_grammar` 把所有可投机槽和低接受率槽放进一次投票，通过后整轮进入投机批，不通过则整轮走普通路径。`SpecMode` 按活跃槽数映射的分档只是辅助策略，生产循环的实际开关在 `concurrent_decode_tick`。

边界测试：让一个槽的 `reserve_ahead` 失败，期望整轮走普通解码；构造一个低接受率槽参与投票，期望开关只翻转整轮是否进入投机批，而不是单独驱逐该槽。

### 机制：权重读取模式由存储介质决定

启动时最贵的一步是读几十 GB 的权重。Perence 把“怎么读”交给文件系统类型和缓存状态，而不是让运维手工猜。读图目标是看清 `Auto` 如何把本地盘、内存盘和网络盘分到三条路径，以及 `O_DIRECT` 失败时如何回退。

```mermaid
flowchart TD
    accTitle: 权重读取模式如何由存储条件决定
    A([打开镜像]):::entry --> B{文件系统类型}:::core
    B -->|本地盘| C[尝试直接读]:::core
    B -->|内存盘| D[使用页缓存读]:::warn
    B -->|网络盘| E[顺序网络读]:::external
    C --> F{直接读成功}:::core
    F -->|是| G([并行装载并校验]):::ok
    F -->|否| H([回退缓冲读]):::warn
```

`classify_linux_fs_magic` 把 ext4、XFS、overlayfs、btrfs 归为 `Direct`，tmpfs 归为 `Warm`，FUSE、NFS、SMB2、Ceph、Lustre 归为 `Network`，其他退回 `Warm`。`Auto` 在 `Direct` 路径还会看缓存命中，避免热缓存时重复 `O_DIRECT`。

```rust
// crates/qwen4-weights/src/flat_image.rs：classify_linux_fs_magic，节选并省略常量定义
pub fn classify_linux_fs_magic(f_type: i64) -> FlatLoadMode {
    match f_type {
        EXT4_SUPER_MAGIC | XFS_SUPER_MAGIC | OVERLAYFS_SUPER_MAGIC | BTRFS_SUPER_MAGIC => {
            FlatLoadMode::Direct
        }
        TMPFS_MAGIC => FlatLoadMode::Warm,
        FUSE_SUPER_MAGIC | NFS_SUPER_MAGIC | SMB2_SUPER_MAGIC | CEPH_SUPER_MAGIC
        | LUSTRE_SUPER_MAGIC | PLAN9_MAGIC => FlatLoadMode::Network,
        _ => FlatLoadMode::Warm,
    }
}
```

这是把环境差异收敛到启动期的取舍：`O_DIRECT` 在 tmpfs 不可用，在 NFS 上收益也不确定，所以允许回退。代价是不同介质启动时间不同，应打印 `FlatLoadStats` 定位。`ShardSource::read` 会处理对齐失败并回退缓冲读。

边界测试：把镜像放到 tmpfs，期望 `resolve` 返回 `Warm`；在支持 `O_DIRECT` 的本地盘上模拟一次 `EINVAL`，期望 `ShardSource::read` 回退到 `read_exact_at` 并返回正确字节。

## 实践建议与设计启示

### 最小接入：从构建到第一个 SSE 请求

读图目标：最小接入需要同时准备哪些组件和路径。

```mermaid
flowchart TD
    accTitle: 最小接入需要同时准备请求客户端与服务进程
    subgraph Client[客户端]
        C([curl 或 SDK]):::entry
    end
    subgraph Host[GPU 主机]
        S[perence 服务进程]:::core
        G[[CUDA 设备]]:::external
        D[(模型与镜像目录)]:::store
    end
    subgraph Ops[运维]
        O[构建与启动脚本]:::warn
    end
    O -->|生成二进制| S
    D -->|启动期装载| S
    S -->|提交 kernel| G
    C -->|HTTP SSE| S
```

如果只想复现主机侧链路，可以先用仓库的 quickstart 或按硬件构建对应二进制。下面的命令来自仓库 README 的 Qwen4 RTX PRO 6000 示例，模型路径和 `.q4bin`/`DFlash2` 路径需要替换成实际位置；不要把示例路径当成通用默认值。

```bash
# 构建共享 crate 与 CUDA 后端（示例为 Blackwell sm_120a）
cargo build --release --workspace --features cuda
nvcc -O3 -gencode arch=compute_120a,code=sm_120a --use_fast_math \
  -DQWEN4_WIDE_L2_SM120A -DQWEN4_ENABLE_PDL -cubin \
  crates/perence-5090/kernels/qwen4_rtx5090_sm120a.cu -o target/qwen4_sm120a.cubin

# 启动服务；模型名以 --served-model-name 或启动日志为准
./target/release/perence-pro6000 \
  --bind 0.0.0.0:8000 --model-dir /path/to/Qwen4-35B-A3B-NVFP4 \
  --cubin target/qwen4_sm120a.cubin --dflash2-dir /path/to/DFlash2 \
  --max-seq-len 1048576 --max-concurrent-slots 64 --l2-arena-mode ssm-only
```

```bash
# 发起一个流式请求；用 -N 禁用客户端缓冲，便于观察逐帧输出
curl -N http://127.0.0.1:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "Qwen4-35B-A3B-NVFP4",
    "stream": true,
    "messages": [{"role": "user", "content": "用一句话解释 KV 页复用"}]
  }'
```

```mermaid
flowchart TD
  accTitle: 接入后如何依据响应头与缓冲调整配置
  N0["接入"]
  N1["响应头"]
  N2["前缀缓存"]
  N3["并发"]
  N4["SSE客户端读取缓冲"]
  N5["断连检测"]
  N6["反压"]
  N7["显式禁用缓冲"]
  N0 -->|"查看响应头"| N1
  N1 -->|"据此决定是否调大"| N2
  N1 -->|"据此决定是否调整"| N3
  N0 -->|"若使用SSE"| N4
  N4 -->|"直接影响"| N5
  N4 -->|"直接影响"| N6
  N4 -->|"建议显式禁用"| N7
```

接入后先看响应头里的 `x-perence-prefix-reused` 与 `x-perence-cached-tokens`，再决定是否调大前缀缓存或调整并发。若使用 SSE，客户端的读取缓冲会直接影响断连检测和反压，建议像上面一样显式禁用缓冲。

```mermaid
flowchart TD
    accTitle: 单卡部署时各组件落在哪里
    subgraph ClientHost[客户端主机]
        B([浏览器或 Agent]):::entry
    end
    subgraph GPUServer[GPU 服务器]
        P[perence 单进程]:::core
        Q[(GPU 显存)]:::store
        R[(主机内存)]:::store
        F[(NVMe 镜像)]:::store
    end
    B -->|HTTP 8000| P
    P --> Q
    P --> R
    F -->|只读装载| P
```

部署边界很简单：客户端只需要 HTTP 可达；GPU 服务端需要把模型目录、`.q4bin`/`.cubin` 和 DFlash2 目录放在本机可读位置；KV/SSM 在显存和主机内存，前缀检查点可能在主机快照里。`--max-concurrent-slots` 和 `--max-seq-len` 会同时影响页池容量和准入预算，不能只看显存总量。

### 选型：什么时候值得用 Perence

```mermaid
flowchart TD
    accTitle: 什么时候适合直接采用 Perence
    A([评估推理引擎]):::entry --> B{硬件在支持矩阵}:::core
    B -->|否| X([先看通用引擎]):::warn
    B -->|是| C{模型与精度匹配}:::core
    C -->|否| X
    C -->|是| D{需要改调度内核}:::core
    D -->|是| E([优先验证 Perence]):::ok
    D -->|否| F([通用引擎更省维护]):::warn
```

Perence 的强项是把硬件、模型、内核一起设计：支持矩阵里的 Qwen4、Gemma 4、Mistral 5 Flash 各有专用 runtime，并针对 Blackwell 的 FP4、PDL、L2 arena 做了策略。README 也说明项目仍在快速演进，适合愿意跟源码、能接受升级成本的团队。

如果需求是通用模型、跨厂商硬件或成熟的运维生态，vLLM、SGLang 这类引擎的覆盖面更广；Perence 的参考价值则在于它如何把调度、页池、前缀检查点和权重装载做成一套可验证的控制面。这个判断是工程选型建议，不是仓库对自身适用性的承诺。

### 排障：先区分容量、前缀和流式三类症状

```mermaid
flowchart TD
    accTitle: 请求变慢或失败时的排查顺序
    A([首 token 慢或失败]):::entry --> B{出现显存页不足}:::core
    B -->|是| C[查空闲页与共享前缀]:::warn
    B -->|否| D{前缀复用低}:::core
    D -->|是| E[查检查点对齐与 TTL]:::warn
    D -->|否| F{流式无输出}:::core
    F -->|是| G[查客户端断开与反压]:::danger
```

先看错误类型：`OutOfKvPages` 是页不够，优先查固定前缀与并发槽位；`OutOfSlots`、`OutOfSsmSlots` 是槽位或 SSM 槽上限。前缀复用低时看 `x-perence-prefix-reused`，检查对齐、TTL，以及 ZDR 或盲存密钥是否关闭普通缓存。

排障顺序不能反过来：不要先用“换更大的 batch”掩盖页不足，也不要先怀疑 kernel 而忽略前缀没有对齐检查点。源码已经把这两类问题分成不同的返回值，日志和响应头应该能区分它们。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 16-token 页、KV 与 SSM 双状态 | 页引用计数、共享页只读、边界页私有化 | 页大小、检查点粒度；纯注意力模型可去掉 SSM 对齐 | 两个请求共享前缀，释放其中一个后另一个仍可解码 |
| 多租户与 TTL 前缀缓存 | 缓存键包含租户与代际，删除/过期要能逐出 | 缓存后端从内存改为 Redis/本地盘时，需补并发删除语义 | 删除 run 后旧前缀不再命中，新 run 可写 |
| 单 GPU worker 的连续批 | 准入与释放分离，缺页时留在队列 | 多 worker 时需加跨进程槽位/页所有权与重试 | 16 槽满载时第 17 个请求排队而不占 SSM |
| 客户端断开即取消 | 原子取消标志 + 结束回调恰好一次 | 以 HTTP 长连接为主，改为 gRPC 流时需映射取消语义 | 首个 token 前断开，槽位计数回到基线 |
| 预打包权重镜像 | 只读镜像 + 校验和 + 按介质回退 | 模型热更新场景要版本化镜像，避免旧进程读新文件 | 篡改一个字节应装载失败；tmpfs 自动走 Warm |

### 已知限制与简化路径

- **范围限制**：本文核对的是 Qwen4 共享主机侧链路；Mistral 5 Flash、NemoChonk、Muse Glimmer 和 Trillium 的 runtime 各有独立 crate，未逐一核对，材料不把它们的行为视为相同。
- **取消边界**：取消只在检查点生效，源码没有显示可以抢占正在执行的 GPU kernel；对延迟极敏感的客户端，应在请求层做超时并接受“断开后还要跑完当前步”的代价。
- **容量边界**：准入只预留最多 256 页输出余量；超过 4096 token 的生成仍可能在页池耗尽时失败，需要显式处理 `OutOfKvPages`，或者提高页池/降低并发。
- **精度边界**：仓库文档明确禁止 4-bit KV，Blackwell 默认 FP8 E4M3，BF16 是 opt-in 且会限制并发；这些限制是运行时策略，不是可以靠改配置文件绕过的实现细节。
- **简化路径**：如果只是做一个单模型、单请求 Demo，可以删掉连续批、前缀树和权重镜像，只保留“加载权重 → prefill → decode → SSE”。但一旦要支持多请求复用，页引用计数、检查点对齐和取消释放这三条契约就必须保留。

## 参考来源

### 相关高星 GitHub 仓库

- [vllm-project/vllm](https://github.com/vllm-project/vllm)：理解 PagedAttention、连续批和前缀缓存的产品化实现，可与 Perence 的页池设计对照。
- [sgl-project/sglang](https://github.com/sgl-project/sglang)：RadixAttention 与结构化生成的参考实现，适合对照前缀树的复用策略。

### 相关深度文章与官方资料

- [Efficient Memory Management for Large Language Model Serving with PagedAttention](https://arxiv.org/abs/2309.06180)：解释 KV 分页、连续批和内存共享为何能提升吞吐，是理解 `PagedSlotPool` 的背景论文。
- [SGLang: Efficient Execution of Structured Language Model Programs](https://arxiv.org/abs/2312.07104)：介绍 RadixAttention 与前缀复用，帮助对照 `HybridRadixTree` 的取舍。
- [CUDA Programming Guide](https://docs.nvidia.com/cuda/cuda-programming-guide/index.html)：核对 CUDA Driver API、CUDA Graph 与异步执行边界的官方资料。
- [open(2) Linux manual page](https://man7.org/linux/man-pages/man2/open.2.html)：说明 `O_DIRECT` 的对齐限制、回退行为和缓存语义，对应权重装载中的直接读路径。
