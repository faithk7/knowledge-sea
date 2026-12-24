---
slug: wenfeng-gb10-inference-source-tour
title: WenFeng 源码导读：4×GB10 上的单所有者推理数据通路
summary: 沿着一次流式聊天请求，拆解 WenFeng 如何把 4 节点 GB10 上的 MoE 推理拆成接入、调度、单所有者 GPU 协调器、集群引擎、Ring4 与 Engram 等边界，并用源码解释 KV 前缀缓存、槽位租约、RDMA 集合同步和 io_uring 直读如何配合。
topics:
- open-source
tags:
- rust
- runtime
- architecture
- blackwell
- cuda
language: zh
status: published
access: free
published_at: 2026-12-24
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/zacko2o/wenfeng
  references: []
  generated_at: 2026-12-24T08:40:04.354Z
---

## 核心结论

- **WenFeng 的核心不是某一个内核，而是“谁拥有可变状态”的边界设计**。HTTP 线程只做解析和等待，批调度器拥有 KV 容量决策，GPU 协调线程独占推理引擎，四个 rank 通过 Ring4 的命令通道同步推进。
- **KV 生命周期被包进 `SlotLease`**：请求拿到租约后才可提交 GPU 任务；租约在 `Drop` 时归还页、解引用前缀块并唤醒等待者。==GPU 仍在引用槽位时，槽位不会被复用==。
- **Ring4 把控制面和数据面分开**：不超过 64 KiB 的命令走带信用窗口的 RDMA 广播，超过 64 KiB 走 TCP；数据面用 epoch 标志和 RTR 屏障限制一侧写的落地顺序。
- **Engram 把随机查表变成批量顺序读**：每次按 4-gram 生成 24 个行号，排序、去重、合并后再用 8 个 `io_uring` 队列以 `O_DIRECT` 读取，避免把巨表塞进 GPU。
- **本文的验证边界**：源码核对基于提交 `9ec692e`，在 macOS 上 `cargo test --workspace` 跑过 64 项测试；Linux 专属的 `io_uring` 端到端测试按 `cfg` 跳过，4×GB10 上的 CUDA、RoCEv2 与性能数据没有复跑。

```mermaid
flowchart TD
  accTitle: 并发设计的先后顺序
  N0["资源所有者"]
  N1["并发边界"]
  N0 -->|"再定义"| N1
```

::principle[先定义资源所有者，再定义并发边界]

## 背景

```mermaid
flowchart TD
  accTitle: 启动期权重如何流动
  N0["Rank 0"]
  N1["safetensors"]
  N2["Ranks 1-3"]
  N3["200GbE RoCEv2"]
  N0 -->|"直接读取"| N1
  N0 -->|"经 RoCEv2 发送"| N3
  N3 -->|"启动期流入"| N2
```

WenFeng 是面向 `DeepSeek-V4.1-Flash-1214` 的推理引擎：**Rank 0 直接读未修改的 Hugging Face `safetensors`，Ranks 1–3 不保留模型权重磁盘副本**，权重通过 200GbE RoCEv2 在启动期流入。它用纯 Rust `std` 写服务与调度，用 C ABI 接 CUDA 内核、`libibverbs` 和 `io_uring`，没有 crates.io 依赖。

| 约束 | 直接后果 |
|---|---|
| 4 张 GB10、每节点 128 GB 统一内存、4 条 200GbE 链路 | 推理固定为 4 rank；通信协议写死 `rank 0..3`；没有单节点在线推理回退 |
| 长上下文与并发请求同时存在 | KV 必须做页式分配、前缀复用和等待队列；内存不足时不能直接池化到溢出 |
| 模型为 40 层、4 个 CSA2 KV 来源、固定隐藏维 | 形状与张量名在 Rust/C 两侧硬编码，换模型要改代码，不是通用模型服务器 |
| 仓库文档称 Engram 表约 189 GiB，远大于单节点可用显存 | 必须放在主机存储上按行读取，并用核外计算时间掩盖 IO |
| 多个模型变体、LoRA/GLP 热插拔 | KV 复用要能按插件隔离，不能复用错误的隐藏层结果 |

仓库 README 和 `ARCHITECTURE.md` 给出大量吞吐与延迟数字，那些是作者的自测声明；本文只把它们当作背景，不据此推导结构结论。

## 系统全景

一个典型用例是代码助手的并发请求：多个会话共享一段 24K 仓库上下文，每个会话再追加自己的任务；其中一个请求在 1M 上下文中检索历史对话，客户端可能在等待时断开。系统要在 4 个 rank 上得到**可流式返回的 token**、可回收的 KV 页，并保证断开的请求不会继续占用 GPU 槽位。

```mermaid
flowchart TD
  accTitle: WenFeng 分层组件与依赖方向
  subgraph Edge[接入层]
    Client([OpenAI 客户端]):::entry
    HTTP[HTTP 服务]:::core
  end
  subgraph Control[调度层]
    Sched[批调度器]:::core
    Coord[GPU 协调线程]:::async
  end
  subgraph Compute[执行层]
    Engine[集群推理引擎]:::core
    Ring[Ring4 传输]:::async
  end
  subgraph Storage[存储层]
    Engram[Engram 读取器]:::async
    HF[(HF 权重文件)]:::store
  end
  Client --> HTTP
  HTTP --> Sched
  Sched --> Coord
  Coord --> Engine
  Engine --> Ring
  Engine --> Engram
  Engram --> HF
```

图中箭头表示“调用或依赖”，不表示数据只向一个方向流动：调度器把任务交给协调线程后，协调线程又通过租约回调 KV 池；集群引擎向前向计算发命令时，Ring4 负责把同一份命令送到另外三个 rank。**HTTP 服务不直接持有引擎指针**，它只持有调度器和命令发送端。

| 子系统 | 主要功能 | 组件 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置与符号 |
|---|---|---|---|---|---|---|
| 接入与调度 | HTTP/SSE、模板、分词、工具流解析 | `run_server`、`handle_chat_completions`、`BpeTokenizer` | 客户端、内部生成驱动 | JSON 消息、图像 → SSE chunk 或 JSON 响应 | 每连接线程、解析缓冲 | `crates/wenfeng-serve/src/lib.rs`、`tokenizer.rs`、`tool_stream.rs` |
| 接入与调度 | 准入、排队、租约、前缀匹配 | `BatchScheduler`、`SlotLease`、`PagedKvPool` | HTTP handler、GPU 协调线程 | prompt token → `SlotLease` 与 `PrefixMatch` | KV 页、前缀索引、状态表、指标 | `crates/wenfeng-serve/src/scheduler.rs`、`crates/wenfeng-model/src/resident.rs` |
| 接入与调度 | 持续批处理、投机解码编排、输出事件 | `spawn_gpu_coordinator`、`ActiveJob`、`SpecMem` | 调度器经 mpsc 送达 | `GpuCommand` → `GpuTokenEvent` | 活跃任务、投机缓存、输出通道 | `crates/wenfeng-serve/src/gpu_worker.rs` |
| 模型运行时 | 权重装载、40 层执行、MTP、状态导入导出 | `ResidentClusterEngine`、`WeightSource` | GPU 协调线程；worker 命令循环 | 模型目录、命令 → token/页表/快照 | GPU 权重、页表副本、SWA 快照 | `crates/wenfeng-model/src/resident_engine.rs`、`hf_loader.rs` |
| 模型运行时 | GPU 内核 FFI | `nr_engine_*`、`wenfeng_resident_fwd.cu` 等 | 集群引擎 | FFI 指针与标量 → 内核执行结果 | GPU 显存、页表、CUDA 流 | `crates/wenfeng-kernels/src/lib.rs`、`build.rs` |
| 传输与存储 | RDMA 广播、集合通信、权重分发 | `Ring4Session`、`ring4_collective.c` | 启动流程、前向执行、`hf_loader` | 字节缓冲、控制头 → 广播/归约结果 | RDMA slab、QP、epoch | `crates/wenfeng-fabric/src/lib.rs`、`csrc/ring4_collective.c` |
| 传输与存储 | Engram 哈希与异步读 | `EngramUringReader`、`EngramExactHash` | 引擎执行路径 | 4-gram token → 每层 24 行嵌入 | 行缓存、scale 表、uring 队列 | `crates/wenfeng-engram/src/lib.rs`、`csrc/engram_uring.c` |
| 传输与存储 | HF 索引与内存打包 | `SafetensorsIndex`、`WeightSource`、`CertInt8Head` | 启动阶段 | `.safetensors` 与 `index.json` → 原始张量/打包缓冲 | 打开的 shard、张量元数据 | `crates/wenfeng-pack/src/safetensors.rs`、`hf_loader.rs` |

读懂全景图后，先记住“谁能写哪类状态”：下面的归属图把这条约束单独抽出来。

```mermaid
flowchart TD
  accTitle: 各子系统分别拥有哪类可变状态
  A([HTTP 线程]):::entry --> B[批调度器]:::core
  B --> C[(KV 页与前缀表)]:::store
  B --> D[GPU 协调线程]:::async
  D --> E[集群引擎]:::core
  E --> F[Ring4 通道]:::async
  E --> G[Engram 读取器]:::async
```

HTTP 线程只持有请求解析状态，不直接改 KV 页；批调度器拥有页池和等待队列；GPU 协调线程独占引擎与 GPU 内存；Ring4 拥有 slab、QP 与 epoch；Engram 读取器拥有行缓存和 IO 队列。共享的是引用和消息，不是可变对象本身；因此职责划分落在“谁可以写状态”上。若让 HTTP 线程直接操作 KV 池，长预填充会卡住准入判断，连接断开时也容易把清理逻辑散落到多个 handler；若把调度器和协调线程合并，队列等待、GPU 执行和事件发送会在同一个循环里互相阻塞；若把 Ring4 塞进引擎，超时、TCP 兜底和 epoch 细节会渗进模型代码。这里是按**状态所有权**切分，而不是按文件或函数长度切分。

控制面通过一个枚举传递所有 GPU 侧动作，HTTP handler 与协调线程之间只共享命令发送端：

```rust
// 节选：crates/wenfeng-serve/src/gpu_worker.rs  GpuCommand
pub enum GpuCommand {
    Infer(GpuJob),
    StateSave {
        snap_name: String,
        slot: i32,
        snap_id: i32,
        page_tables: [Vec<i32>; NUM_KV_SOURCES],
        reply_tx: Sender<Result<u64, String>>,
    },
    StateLoad {
        snap_name: String,
        slot: i32,
        snap_id: i32,
        page_tables: [Vec<i32>; NUM_KV_SOURCES],
        reply_tx: Sender<Result<u64, String>>,
    },
    LoadLora { adapter_id: i32, bundle: LoadedLoraBundle, reply_tx: Sender<Result<(), String>> },
    UnloadLora { adapter_id: i32, reply_tx: Sender<Result<(), String>> },
    LoadGlp { profile_id: i32, bundle: LoadedGlpBundle, reply_tx: Sender<Result<(), String>> },
    UnloadGlp { profile_id: i32, reply_tx: Sender<Result<(), String>> },
    EvalNll { lease: SlotLease, prompt_ids: Vec<i32>, cont_ids: Vec<i32>,
        decode_ref: bool, use_ced: bool, reply_tx: Sender<Result<NllEvalResult, String>> },
    EvalPromptLogprobs { lease: SlotLease, prompt_ids: Vec<i32>,
        reply_tx: Sender<Result<(Vec<Option<f64>>, i32), String>> },
}
```

```mermaid
flowchart TD
  accTitle: 任务接受后的两种去向
  N0["accept_job"]
  N1["active"]
  N2["out_tx"]
  N3["Done"]
  N4["Error"]
  N0 -->|"成功压入"| N1
  N0 -->|"失败"| N2
  N2 -->|"发送 Done"| N3
  N2 -->|"发送 Error"| N4
```

这个枚举同时是**命令协议**和**所有权转移凭据**：`Infer`、`EvalNll` 与 `EvalPromptLogprobs` 把 `SlotLease` 一起送走，协调线程在任务完成前一直持有它；`StateSave`、`LoadLora` 等管理动作通过 `reply_tx` 同步等待。`accept_job` 消耗任务后只有两种去向：成功压入 `active`，失败先经 `out_tx` 发送 `Done` 或 `Error` 再返回。GPU 侧因此只需处理“现在轮到谁”和“结果给谁”。

```mermaid
flowchart TD
  accTitle: 边界测试如何验证槽位不复用
  N0["任务一"]
  N1["任务二"]
  N2["同时提交"]
  N3["取消"]
  N4["槽位"]
  N0 -->|"提交"| N2
  N1 -->|"提交"| N2
  N0 -->|"执行中取消"| N3
  N1 -->|"不复用"| N4
  N0 -->|"仍在使用"| N4
```

**设计与实践：** 核心设计是“单所有者 + 消息传递 + RAII 租约”；必须保持的不变量是可变 GPU 引擎只被协调线程访问、槽位在租约归还前不复用。可迁移实践是给任何不可并发的设备状态配一个独占 actor；适用条件是设备调用昂贵且必须批处理，代价是队列延迟和额外的上下文切换，更简单的替代是粗粒度互斥锁。最小契约是命令带完成通知、取消可传播、资源随租约释放；边界测试是让两个任务同时提交、在第一个执行中取消，断言第二个不会复用仍在使用的槽位。

## 核心组件逐一拆解

### 子系统 A：接入、调度与生命周期

这个子系统只解决三件事：把请求变成合法的 token 序列、在有限 KV 中决定谁先进入、把已经接纳的任务交给唯一能碰 GPU 的线程。它不负责层内计算细节，也不决定 RDMA 如何重试。

#### A1 HTTP 接入与流式输出

```mermaid
sequenceDiagram
  accTitle: HTTP 连接如何进入处理链
  participant N0 as "wenfeng-serve"
  participant N1 as "run_server"
  participant N2 as "handle_connection"
  participant N3 as "路由层"
  participant N4 as "请求处理"
  N0 ->> N1 : 绑定监听
  N1 ->> N2 : 交给连接
  N0 ->> N2 : 每连接一线程
  N2 ->> N3 : 路由匹配
  N3 ->> N4 : 分发请求
  N4 ->> N3 : 返回处理结果
  N3 ->> N2 : 返回响应
```

`wenfeng-serve` 用每连接一线程处理 HTTP/1.1 Keep-Alive，`run_server` 绑定监听后把连接交给 `handle_connection`；路由层同时覆盖 OpenAI、Anthropic、Responses、NLL、状态和插件接口。请求处理会完成模型别名解析、`cache_salt` 注入、图像解码、聊天模板和多模态占位 span 生成。

```mermaid
flowchart TD
  accTitle: HTTP 接入如何分流流式响应与错误
  A([HTTP 请求]):::entry --> B[解析与校验]:::core
  B --> C{输入有效}:::core
  C -->|否| E([返回错误]):::danger
  C -->|是| D[模板与分词]:::core
  D --> F{槽位可用}:::warn
  F -->|失败| E
  F -->|成功| G[提交 GPU 任务]:::async
  G --> H([SSE 流或 JSON]):::ok
```

读图时注意两条“失败后直接返回”的边：无效 JSON、未知模型、上下文超长或图像格式错误在获取租约前结束；内存水位或 KV 暂时不足则在获取租约时转换成 `AcquireError`，由 `send_acquire_error_openai` 映射为 400 或 429。流式响应在任务提交**之前**就写出 HTTP 头，之后每个 token 通过 `GpuTokenEvent::Token` 回到 handler，由 `Utf8StreamDecoder` 跨 BPE 边界拼接多字节字符。

```rust
// 节选：crates/wenfeng-serve/src/lib.rs  handle_chat_completions
let image_spans = vision::image_span_hashes(&vision_images);
// 准入阶段一次性完成前缀匹配与 KV 预留，后续处理只持有租约
let lease = match state.sched.acquire_slot_tagged_mm(
    &params, &prompt_ids, true, plugin, image_spans,
) {
    Ok(l) => l,
    Err(e) => return send_acquire_error_openai(stream, e),
};
let cached_toks = lease.prefix_match.matched_tokens;
let (comp_toks, aborted) = run_generation_with_idle(
    state, lease, prompt_ids, vision_images, &params, loop_test,
    |tok| { /* 写 reasoning_content、content 或 tool_calls 的 SSE chunk */ true },
    || { /* 空闲时发送 SSE keepalive，并检测连接是否已断开 */ true },
);
// 非流式路径在 run_generation 返回后，用 lease.prefix_match 与输出缓冲组装单次 JSON 响应
```

`lease.prefix_match` 的命中长度会进入 `usage` 的 cached token 统计与池内计数器；HTTP 层不重新计算已缓存部分。真正决定预填充起点的是调度器返回的 `PrefixMatch`，HTTP 层只把它留在租约中交给协调线程。

| 主要用法 | 触发入口 | 输入 | 输出或副作用 | 失败行为 |
|---|---|---|---|---|
| 流式 chat | `POST /v1/chat/completions`，`stream=true` | 消息、工具定义、采样参数 | SSE chunk；累计 token 指标 | 400 参数错；429 背压；流中断后由 `CancelOnDrop` 置取消位 |
| 非流式 chat | 同上，`stream=false` | 同上 | 单次 JSON 响应 | 同上 |
| Residency/状态接口 | `/v1/state/*` | `state_id`、快照名 | 前缀状态或 NVMe 快照 | 404/400；需要持有租约的入口同样释放资源 |
| 管理与计量 | `/v1/nll`、`/v1/plugins/*`、`/metrics` | 提示、插件路径、别名 | 精确 NLL 结果、插件注册或卸载 | 插件路径/槽位错误返回 400；未知模型返回 404 |

```mermaid
flowchart TD
  accTitle: 断开与 panic 时资源如何处置
  N0["handler"]
  N1["客户端断开"]
  N2["GPU 后台任务"]
  N3["原子取消位"]
  N4["正常或错误返回"]
  N5["租约释放"]
  N6["进程 panic"]
  N7["集群重启"]
  N0 -->|"客户端断开"| N1
  N0 -->|"提交后台任务"| N2
  N1 -->|"置位"| N3
  N3 -->|"下一检查点停止"| N2
  N0 -->|"正常或错误返回"| N4
  N4 -->|"释放租约"| N5
  N0 -->|"发生 panic"| N6
  N6 -->|"跳过 Drop 后重启"| N7
```

**设计与实践：** 这里把“客户端连接”与“GPU 任务”分开，连接断开只通过原子取消位传播，不直接析构引擎状态。必须保持的不变量是租约在 handler 正常或错误返回时都能释放；Cargo 的 release 配置使用 `panic = "abort"`，因此进程真的 panic 时不会执行 `Drop` 清理，只能靠集群重启从空状态恢复。可迁移实践是流式接口先建立响应通道、再提交后台任务；代价是错误码与流内错误要分别约定，更简单的替代是先把整段结果算完再返回。最小契约是“任务可取消、结果通道可关闭、资源随请求对象释放”；边界测试是写入 HTTP 头后立即断开客户端，确认后台任务在下一个检查点停止且 KV 页被回收。

#### A2 准入与 KV 生命周期：BatchScheduler、SlotLease 与 PagedKvPool

```mermaid
classDiagram
  accTitle: SlotLease 如何由共享池与插件绑定组装
  class N0["BatchScheduler"]
  class N1["PagedKvPool"]
  class N2["Condvar"]
  class N3["宿主机内存"]
  class N4["PluginRegistry"]
  class N5["PluginBinding"]
  class N6["kv_salt 与 swa_tag"]
  class N7["SlotLease"]
  N0 ..> N1 : 共享 KV 池
  N0 ..> N2 : 唤醒等待者
  N0 ..> N3 : 分配前检查内存
  N4 ..> N5 : 按模型名解析绑定
  N5 ..> N6 : 含 kv_salt 与 swa_tag
  N7 ..> N1 : 打包池引用
  N7 ..> N5 : 打包插件绑定
```

`BatchScheduler` 是请求侧的容量闸门：它用 `Arc<Mutex<PagedKvPool>>` 共享 KV 池，用 `Condvar` 唤醒等待者，并在真正分配槽位前检查宿主机内存。`PluginRegistry` 把模型名解析成 `PluginBinding`，其中的 `kv_salt` 与 `swa_tag` 决定这个请求能否复用原前缀。`SlotLease` 则把池引用、前缀匹配结果、思考守卫和插件绑定打包在一起。

```mermaid
classDiagram
  accTitle: 调度器如何共享 KV 池并持有租约
  class AppState {
    +BatchScheduler sched
    +BpeTokenizer tok
  }
  class BatchScheduler {
    +ServerConfig cfg
    +kv_pool
    -slot_cv
    +acquire_slot_tagged_mm()
  }
  class SlotLease {
    +usize slot_id
    +PrefixMatch prefix_match
    +RequestThinkingGuard guard
    +PluginBinding plugin
  }
  class PagedKvPool {
    +prefix_cache
    +short_prefixes
    +leaves
    +free_slot()
  }
  class RequestThinkingGuard {
    +filter_token()
  }
  class PluginBinding {
    +i32 lora_id
    +i32 glp_id
    +u64 kv_salt
    +i32 swa_tag
  }
  AppState *-- BatchScheduler : 持有
  AppState *-- BpeTokenizer : 持有
  BatchScheduler o-- PagedKvPool : 共享
  SlotLease o-- PagedKvPool : 引用
  SlotLease *-- RequestThinkingGuard : 持有
  SlotLease *-- PluginBinding : 持有
```

类图中的关系都能在字段上找到：`BatchScheduler.kv_pool` 与 `SlotLease.pool` 都持有 `Arc<Mutex<PagedKvPool>>`，所以用共享聚合而不是组合；`SlotLease.guard` 和 `plugin` 是值字段，随租约一起移动。`PagedKvPool` 的内部表结构不在这里展开，下一节机制会专门看它。

```mermaid
flowchart TD
  accTitle: 准入与 KV 页等待如何分支
  N0["准入逻辑"]
  N1["prompt_tokens.len()"]
  N2["check_host_mem_safe"]
  N3["锁内申请槽位和 KV 页"]
  N4["释放临时槽位"]
  N5["等待 slot_cv"]
  N6["KV 页归还或超时"]
  N7["快速失败"]
  N0 -->|"检查上下文上限"| N1
  N1 -->|"未超上限"| N2
  N1 -->|"超过上限时拒绝"| N7
  N2 -->|"未触发保护"| N3
  N2 -->|"触发内存或 swap 保护"| N7
  N3 -->|"KV 页不足"| N4
  N4 -->|"释放临时槽位后"| N5
  N5 -->|"等待 slot_cv"| N6
  N6 -->|"页面归还后重试"| N3
  N6 -->|"等待超时"| N7
  N5 -->|"无活动槽位快速失败"| N7
```

准入逻辑分三段：先看 `prompt_tokens.len()` 是否超过 `MAX_MODEL_CONTEXT`，再看 `check_host_mem_safe()` 是否触发内存/swap 保护，最后在锁内争取槽位和 KV 页。**当 KV 页不足时，它会释放临时槽位、等待 `slot_cv`，直到超时或页面归还**；如果当前没有任何活动槽位，等待不可能带来可用页，直接快速失败。

```rust
// 节选：crates/wenfeng-serve/src/scheduler.rs  mem_pressure_exceeded
fn mem_pressure_exceeded(
    avail_mib: u64, swap_mib: u64, baseline_swap_mib: u64,
    active_slots: usize, min_avail_mib: u64, max_swap_growth_mib: u64,
) -> bool {
    if avail_mib == 0 { return false; } // 非 Linux 读不到 /proc/meminfo 时不做误判
    // 空闲时允许更低水位，活跃时按配置值保护新请求
    let eff_min_avail = if min_avail_mib == 0 {
        0
    } else if active_slots == 0 {
        min_avail_mib.min(512)
    } else {
        min_avail_mib
    };
    let low_avail = eff_min_avail > 0 && avail_mib < eff_min_avail;
    // 只比较启动后新增的 swap，避免系统原有 swap 造成永久 429
    let swap_growth_bad = max_swap_growth_mib > 0
        && swap_mib > baseline_swap_mib.saturating_add(max_swap_growth_mib);
    low_avail || swap_growth_bad
}
```

`record_post_boot_mem_baseline` 在权重加载完成后记录 swap 基线并调用 `malloc_trim(0)`；这与早期文档里“固定 `SwapUsed <= 512`”的规则不同，当前源码确实做了相对基线判断。旧文档与当前实现存在漂移，排障时应以 `scheduler.rs` 为准。

| 主要用法 | 入口 | 输入 | 输出或副作用 | 失败 |
|---|---|---|---|---|
| 普通文本请求 | `acquire_slot_tagged_mm` | token、采样参数、`PluginBinding`、图像 span | `SlotLease` 与前缀命中 | 上下文超长 → 400；背压 → 429 |
| 多模态请求 | 同上，带 `image_spans` | 图像内容哈希、占位 token | 不同图像得到不同块哈希 | 图像解码失败在进入调度前返回 400 |
| 多租户隔离 | 同上，`cache_salt` 或 `prompt_cache_key` | 请求级 salt | 载体 `kv_salt` 被替换 | 不同 salt 不复用前缀，避免跨租户命中 |
| 状态分叉 | `fork_state`、`register_state_from_prefix` | 已有状态或前缀哈希 | 新状态 ID、页或快照引用 | 状态不存在或前缀不在池中时返回错误 |

```mermaid
sequenceDiagram
  accTitle: 页池不足时请求如何等待
  participant N0 as "请求"
  participant N1 as "BatchScheduler"
  participant N2 as "SlotLease"
  participant N3 as "PagedKvPool"
  participant N4 as "条件变量"
  N0 ->> N1 : 提交准入
  N1 ->> N2 : 分配临时槽位
  N1 ->> N3 : 申请KV页
  N3 ->> N1 : 页池已满
  N1 ->> N2 : 释放临时槽位
  N1 ->> N4 : 带超时等待
  N4 ->> N1 : 超时
  N1 ->> N0 : 返回429
  N2 ->> N4 : 释放时唤醒
```

**设计与实践：** 核心设计是把***容量决策***放在一个可等待、可超时的临界区里，而不是让 GPU 线程在失败后重试。必须保持的不变量是“分到槽位但没分到 KV 页的请求必须释放临时槽位再等待”，以及“租约 Drop 后引用计数和槽位状态一致”。可迁移实践是用带超时的条件变量实现有界等待，而不是让 HTTP 线程自旋；代价是等待者需要被显式唤醒，更简单的替代是固定大小线程池直接拒绝。最小契约是超时返回明确的 429、等待期间不持有临时槽位、释放时同时唤醒等待者；边界测试是让 6 个 1M 请求填满页池（每个 40,960 页），再提交第 7 个，验证它在有等待额度时挂起、首个请求释放后继续，而不是立即占用槽位。

#### A3 GPU 协调器：单线程批处理与投机解码编排

```mermaid
flowchart TD
  accTitle: GPU协调器如何批处理预填充与解码
  N0["GPU协调器"]
  N1["Resident引擎"]
  N2["GpuCommand"]
  N3["ActiveJob"]
  N4["排队预填充"]
  N5["批量解码"]
  N6["mpsc::Sender"]
  N7["HTTP handler"]
  N0 -->|"独占引擎"| N1
  N0 -->|"接收GpuCommand"| N2
  N0 -->|"维护ActiveJob"| N3
  N0 -->|"先合并推进排队预填充"| N4
  N4 -->|"已完成预填充批量解码"| N5
  N5 -->|"发送GpuTokenEvent"| N6
  N6 -->|"回到HTTP handler"| N7
```

`spawn_gpu_coordinator` 在独立线程中独占 `ResidentClusterEngine`，接收 `GpuCommand`，维护 `ActiveJob` 列表。它先尝试把排队中的预填充任务按最短剩余量或短提示合并推进，再对所有已完成预填充的槽位执行一次批量解码；输出通过每个任务自己的 `mpsc::Sender<GpuTokenEvent>` 回到 HTTP handler。

```mermaid
flowchart TD
  accTitle: GPU 协调器如何在预填充与解码间推进
  A([mpsc 接收命令]):::entry --> B[接纳任务]:::core
  B --> C{有待预填充}:::core
  C -->|是| D[按块推进预填充]:::async
  D --> C
  C -->|否| E[批量解码一步]:::core
  E --> F{仍有可运行}:::core
  F -->|是| C
  F -->|否| G([发送 Done 并释放]):::ok
```

图中的回到 `C` 不是死循环：每轮都会检查取消位、排空新命令并重新计算待预填充集合。预填充完成的任务会置 `ready_to_decode` 并进入批量解码；解码路径在 `B=1` 时优先走 D-Spark 投机草稿与 `SpecMem` 匹配，在 `B>1` 时把多个槽位拼成一个 batch 前向。**批处理并不等于乱序提交**，`ActiveJob` 持有槽位租约，因此未结束的任务不会被调度器重新分配同一个槽位。

```rust
// 节选：crates/wenfeng-serve/src/gpu_worker.rs  spawn_gpu_coordinator 主循环
let was_empty = active.is_empty();
if was_empty {
    spec_mem.save_if_dirty();
    match rx.recv() {
        Ok(job) => {
            if let Err(e) = accept_job(&mut engine, &mut active, job) {
                eprintln!("[WenFeng GPU] accept_job error: {e}");
                exit_if_fatal_cluster_err("accept_job", &e);
            }
        }
        Err(_) => { engine.shutdown_head(); return; }
    }
}
// 把已经到达的命令一次性吸干，减少短请求的排队抖动
while let Ok(job) = rx.try_recv() {
    if let Err(e) = accept_job(&mut engine, &mut active, job) {
        eprintln!("[WenFeng GPU] accept_job error: {e}");
        exit_if_fatal_cluster_err("coalesce_accept_job", &e);
    }
}
// 取消位为真的任务在这里被移除，ActiveJob 的 Drop 会释放 SlotLease
active.retain(|j| !j.cancel.load(Ordering::Acquire));
```

解码阶段的槽位可用性直接决定一个任务能否继续：租约还在，但新页可能暂时分不出来。

```mermaid
flowchart TD
  accTitle: 解码时槽位与 KV 页的检查顺序
  A([待解码槽位]):::entry --> B{租约还能预留页}:::core
  B -->|否| C[结束该槽位任务]:::danger
  B -->|是| D{页表长度变化}:::core
  D -->|是| E[同步页表到全部节点]:::async
  D -->|否| F[加入批量解码]:::core
  E --> F
  F --> G([采样并返回 token]):::ok
```

图中“结束该槽位任务”只影响自己，不从 `active` 中移除其他槽位；页表同步失败则进入同一条结束路径。这也是检查逻辑先看 `reserve`、再看页表长度的原因：预留失败的任务无法进入本步前向，同步失败的任务即使本地页表正确，也不能让其他节点算错位置。

协调器还承载状态保存/加载、LoRA/GLP 加载/卸载、NLL 与 prompt logprob 计算。这些命令都通过同一个 mpsc 串行进入 GPU 线程，避免“插件正在换权重时另一个请求在跑前向”这种状态交叉。

| 命令 | 触发入口 | 同步/异步 | 结果通道 | 失败行为 |
|---|---|---|---|---|
| `Infer` | 聊天、补全、状态分叉的输出任务 | 异步，产生多个 token 事件 | 每任务 `Sender<GpuTokenEvent>` | 取消或输出通道关闭时移除任务；引擎错误发 `Error` |
| `StateSave`/`StateLoad` | `/v1/state/save`、`/v1/state/load` | 同步等待 `reply_tx` | `Result<u64, String>` | 返回错误给 HTTP；不会把未确认的快照当成成功 |
| `LoadLora`/`LoadGlp` | `/v1/plugins/*` | 同步等待 `reply_tx` | `Result<(), String>` | 失败时 HTTP 层返回 400；`load_lora_into_state` 在 GPU 回复成功后才写注册表 |
| `EvalNll` | `/v1/nll` | 同步等待 `reply_tx` | `Result<NllEvalResult, String>` | 计算错误返回 500/错误体；租约在命令内释放 |
| `EvalPromptLogprobs` | `/v1/completions` 的 echo/logprobs | 同步等待 `reply_tx` | `Result<(Vec<Option<f64>>, i32), String>` | 同上 |

```mermaid
stateDiagram-v2
  accTitle: 任务终止后如何释放租约
  state "提交任务" as N0
  state "排队中" as N1
  state "运行中" as N2
  state "done/Error终止" as N3
  state "已取消" as N4
  state "已移除" as N5
  state "租约释放" as N6
  N0 --> N1 : 入队
  N1 --> N2 : 事件循环调度
  N2 --> N3 : done/Error配对
  N2 --> N4 : 命中取消检查点
  N3 --> N5 : 结果通道关闭
  N4 --> N5 : 取消清理
  N5 --> N6 : 移除后释放租约
```

**设计与实践：** 核心设计是单线程拥有引擎并把等待、取消、批处理都放进一个事件循环；必须保持的不变量是任务只有被移除后才释放租约，`done`/`Error` 事件必须与任务终止配对。可迁移实践是把设备执行器写成“邮箱 + 批处理循环”，用每任务结果通道替代共享 future；适用条件是设备调用昂贵且允许小延迟换吞吐，代价是公平性和尾延迟要自己调，更简单的替代是每请求加全局互斥。最小契约是取消检查点、结果通道关闭即清理、批次输入长度有上限；边界测试是同时提交两个长度差异很大的预填充，短任务完成后确认它不会因为长任务仍持有引擎锁而无法返回 token。

一个请求从进队列到离开协调器，至少经过申请、排队、执行、释放四个阶段；每个阶段只有一条明确的所有者。

```mermaid
flowchart TD
  accTitle: 一个请求从申请到释放的归属变化
  A([HTTP 线程提交]):::entry --> B[无租约排队]:::warn
  B -->|获准| C[获得租约]:::core
  C --> D[租约交给协调器]:::async
  D --> E[预填充与解码]:::core
  E --> F{是否结束}:::core
  F -->|否| E
  F -->|是| G[丢弃租约]:::warn
  G --> H([唤醒等待者]):::ok
```

这里最容易混淆的是“排队”发生在哪一层：KV 页不够时，请求还没有租约，只在调度器里等待；租约获得后进入协调器，才可能因任务执行而占用 GPU。`Drop` 释放租约会通过共享池唤醒条件变量上的等待者，不依赖协调器额外发消息。正确性要求取消、超时和正常完成都落到同一个释放点；否则页池会在长时间运行后出现难查的泄漏。

```mermaid
flowchart TD
  accTitle: 预填充中断后如何回归基线
  N0["KV页池满"]
  N1["请求预填充中断开"]
  N2["另一任务继续运行"]
  N3["清理租约与KV页"]
  N4["页数回到基线"]
  N5["后续请求拿到槽位"]
  N0 -->|"页池满时断开连接"| N1
  N1 -->|"另一任务继续运行"| N2
  N1 -->|"清理租约与KV页"| N3
  N3 -->|"验证页数回到基线"| N4
  N4 -->|"后续请求获槽位"| N5
```

**子系统设计与实践：** 三个组件共同保证“请求可拒、槽位可等、GPU 可独占地批处理”。可迁移到任何“数据库 + 设备执行器”的系统：把容量决策、租约、设备执行分开，代价是控制消息和额外的等待层；更简单的替代是单线程直接同步处理请求。最小契约是拒绝有明确状态码、等待有超时、租约释放能唤醒等待者；边界测试是让 KV 页池满、让一个请求在预填充中断开、让另一个任务继续运行，验证页数回到基线且后续请求能拿到槽位。

### 子系统 B：模型运行时与计算内核

这个子系统从“权重在哪、怎么分片”开始，到“一整个 batch 怎么在四个 rank 上同步执行”为止。它不负责 HTTP 语义，也不负责用户可见的流式格式。

#### B1 权重装载：ResidentClusterEngine 与 WeightSource

```mermaid
flowchart TD
  accTitle: 启动阶段如何按角色装载权重
  N0["boot 入口"]
  N1["Ring4"]
  N2["HfHead"]
  N3["HfWorker"]
  N4["40 层张量"]
  N5["广播"]
  N6["散射"]
  N0 -->|"先打开"| N1
  N0 -->|"Rank 0 创建"| N2
  N0 -->|"其余 rank 创建"| N3
  N0 -->|"40 层循环读取"| N4
  N4 -->|"复制张量"| N5
  N4 -->|"切分张量"| N6
```

`ResidentClusterEngine::boot` 先打开 Ring4，再按 rank 创建 `WeightSource`：Rank 0 是 `HfHead { st: SafetensorsIndex }`，其余 rank 是 `HfWorker { rank }`。之后 40 层循环里的每个张量都通过 `read_replicated_*`、`read_rank_contig_slice`、`read_rank_col_shard_raw` 或 `read_experts_tp4_bulk` 读取；复制张量用广播，切分张量用散射。

```mermaid
flowchart TD
  accTitle: 权重装载如何按 rank 分流
  A([集群启动]):::entry --> B{rank 是否为零}:::core
  B -->|零| C[打开 HF 索引]:::core
  B -->|非零| D[进入 RDMA 接收]:::async
  C --> E{张量是否复制}:::core
  E -->|复制| F[广播整块数据]:::async
  E -->|切分| G[只发本节点分片]:::async
  F --> H([加载到 GPU]):::ok
  G --> H
  D --> H
```

图中两条路径最终都进入同一个“加载到 GPU”的终点，但流量差很多：复制张量每个 rank 都要，切分张量只给需要的 rank。`ring4_scatter_blob` 在发送端按 rank 交错拼包，再通过 `scatter_bytes` 发出；每次最多 60 MiB，避免一个超长广播把命令通道或 GPU 读取卡住。

```rust
// 节选：crates/wenfeng-model/src/hf_loader.rs  ring4_scatter_blob 的分块循环
// 长度已通过 bcast_cmd 同步；total_rk 是每节点分片长度，send_4x 在 rank 0 为四份分片
let mut out = vec![0u8; total_rk];
let mut tmp_chunk = Vec::new();
let mut off = 0usize;
while off < total_rk {
    let take = (total_rk - off).min(RDMA_BCAST_CHUNK);
    // 发送端按 [rk0|rk1|rk2|rk3] 交错拼出本段；整包直接复用，分块时才临时拼接
    let send_slice = if rank == 0 {
        let full = send_4x.ok_or("scatter_blob rank 0 missing send_4x")?;
        if off == 0 && take == total_rk {
            Some(full)
        } else {
            tmp_chunk.clear();
            tmp_chunk.reserve(4 * take);
            for rk in 0..4usize {
                let s = rk * total_rk + off;
                tmp_chunk.extend_from_slice(&full[s..s + take]);
            }
            Some(tmp_chunk.as_slice())
        }
    } else { None };
    ring.scatter_bytes(send_slice, &mut out[off..off + take])
        .map_err(|rc| format!("Ring4 scatter_bytes failed rc={rc}"))?;
    off += take;
}
Ok(out)
}
```

`read_*_exact` 系列在返回前校验字节数；不匹配会直接让启动失败，而不是把截断张量送进内核。启动期是强一致的“全有或全无”阶段：任何一个 rank 的集合通信失败通常会让所有 rank 的 `bcast_cmd` 超时，最终由进程退出或上层 restart 策略接手。

| 用法 | 入口 | 输入 | 输出 | 失败 |
|---|---|---|---|---|
| 复制张量 | `read_replicated_bf16_exact` 等 | 张量名、期望字节数 | 所有 rank 相同的字节缓冲 | 长度不符或广播失败返回 `Err` |
| 行/列切分 | `read_rank_contig_slice`、`read_rank_col_shard_raw` | 每 rank 字节数或行列参数 | 本 rank 分片 | 总量不符或 scatter 失败 |
| MoE 专家批量加载 | `read_experts_tp4_bulk` | 层前缀、专家数、可复用缓冲 | 本 rank 的专家分片 | 张量缺失、长度不符、Ring4 错误 |
| 可选 MTP/vision | `has_optional`、`read_head_and_cert` | 可选张量名 | 是否加载、头部与 `CertInt8Head` | 缺失则走无 MTP 路径，头部损坏则失败 |

```mermaid
flowchart TD
  accTitle: 复制与分片如何保证运行期一致
  N0["启动阶段"]
  N1["权重来源"]
  N2["分片策略"]
  N3["广播/散射"]
  N4["运行期 GPU 权重"]
  N5["每 rank 相同布局"]
  N6["张量大小断言"]
  N7["同一错误路径"]
  N0 -->|"确定来源"| N1
  N0 -->|"确定策略"| N2
  N1 -->|"复制张量"| N3
  N2 -->|"切分张量"| N3
  N3 -->|"装载"| N4
  N4 -->|"形成不变量"| N5
  N5 -->|"契约校验"| N6
  N6 -->|"失败时进入"| N7
```

**设计与实践：** 核心设计是把“权重来源”和“分片策略”放在启动阶段处理，运行期只面对已装载的 GPU 权重；不变量是每个 rank 对同一批命令看到相同的张量布局与页表。可迁移实践是用广播/散射按“复制 vs 分片”区分权重，而不是所有 rank 都读同一份大文件；适用条件是互连带宽接近 NVMe 带宽且模型可切分，代价是启动期不能并行做其他业务，更简单的替代是每节点本地磁盘各存一份。最小契约是每个张量有精确大小断言、失败会让所有 rank 进入同一错误路径；边界测试是破坏一个分片的字节数，确认启动在加载前失败，而不是用错误权重继续。

#### B2 集群推理引擎：ResidentClusterEngine 的依赖与命令协议

```mermaid
classDiagram
  accTitle: 集群引擎持有哪些依赖并如何驱动
  class N0["ResidentCluster 引擎"]
  class N1["Ring4Session"]
  class N2["EngramUringReader"]
  class N3["EngramExactHash"]
  class N4["GPU 引擎句柄"]
  class N5["40 层驻留张量"]
  class N6["execute_step_local"]
  class N7["整批 token"]
  N0 ..> N1 : 持有
  N0 ..> N2 : 持有
  N0 ..> N3 : 持有
  N0 ..> N4 : 持有
  N0 ..> N5 : 驻留
  N0 ..> N6 : 调用
  N6 ..> N7 : 驱动
```

`ResidentClusterEngine` 持有 `ring: Ring4Session`、`engram_reader: EngramUringReader`、`engram_hash: EngramExactHash` 以及一个 GPU 引擎句柄。它不是每层一个对象，而是 40 层张量全部驻留在 GPU 后，以一个 `execute_step_local` 驱动整批 token 的隐状态、注意力、MoE 与输出头。

```mermaid
classDiagram
  accTitle: 引擎在启动期与运行期依赖哪些组件
  class ResidentClusterEngine {
    +i32 rank
    +PrecisionMode mode
    -EngramExactHash engram_hash
    -EngramUringReader engram_reader
    -Ring4Session ring
    -bool dspark_enabled
    +boot()
    +forward_batch_head_sampled()
    +run_worker_loop()
  }
  class WeightSource {
    +open_for_cluster()
    +read_rank_contig_slice()
    +read_experts_tp4_bulk()
  }
  class Ring4Session {
    +bcast_cmd()
    +scatter_bytes()
    +allgather_bytes()
  }
  class EngramUringReader {
    +fetch_batch_bf16()
    +fetch_sp4_packed()
  }
  class EngramExactHash {
    +row_ids()
  }
  ResidentClusterEngine *-- Ring4Session : 持有
  ResidentClusterEngine *-- EngramUringReader : 持有
  ResidentClusterEngine *-- EngramExactHash : 持有
  ResidentClusterEngine ..> WeightSource : 启动期使用
```

组合关系对应结构体字段，`WeightSource` 只在启动期被消费，因此画成依赖；`ResidentClusterEngine` 不直接拥有 `PagedKvPool`，页表由上层租约产生后通过命令发进来。这里有一条类型系统保证不了的约束：**所有 rank 必须按相同顺序收到相同命令**；Rust 类型只保证单进程内的 `Send`，跨节点的一致性靠命令协议和集合通信。

```mermaid
sequenceDiagram
  accTitle: 前向入口如何下发批量命令
  participant N0 as "前向入口"
  participant N1 as "worker 循环"
  participant N2 as "mode_flags"
  participant N3 as "本地步骤"
  N0 ->> N1 : 广播 16 字节命令头
  N0 ->> N1 : 广播每 token 28 字节
  N1 ->> N2 : 按同一顺序解析
  N0 ->> N3 : 最后执行本地步骤
```

前向入口 `forward_batch_head_inner` 先广播 16 字节命令头，再广播每个 token 28 字节的负载（slot、token、位置、4 个 Engram 上下文 token），最后执行本地步骤。头部中的 `mode_flags` 把输出头模式、投机验证、采样和交错预填充压进一个 `i32`，worker 的循环按同一顺序解析。

```rust
// 节选：crates/wenfeng-model/src/resident_engine.rs  forward_batch_head_inner
let mut hdr = [0u8; 16];
let mode_flags = (lm_head_mode & 0xFFFF)
    | (if spec_verify { 1i32 << 16 } else { 0 })
    | (if use_top64 { 1i32 << 17 } else { 0 })
    | (if interleave_sp4 { 1i32 << 18 } else { 0 });
hdr[0..4].copy_from_slice(&CMD_OP_STEP.to_le_bytes());
hdr[4..8].copy_from_slice(&(m as i32).to_le_bytes());
hdr[8..12].copy_from_slice(&mode_flags.to_le_bytes());
hdr[12..16].copy_from_slice(&ced_target_pos.to_le_bytes());
self.ring.bcast_cmd(&mut hdr).map_err(|e| format!("bcast_cmd STEP hdr rc={e}"))?;

let mut body = vec![0u8; m * 28]; // 3*4 字节位置 + 4*4 字节 Engram 上下文
for i in 0..m {
    let off = i * 28;
    body[off..off + 4].copy_from_slice(&slots[i].to_le_bytes());
    body[off + 4..off + 8].copy_from_slice(&tokens[i].to_le_bytes());
    body[off + 8..off + 12].copy_from_slice(&positions[i].to_le_bytes());
    for k in 0..4 {
        body[off + 12 + k * 4..off + 16 + k * 4].copy_from_slice(&engram_toks4[i][k].to_le_bytes());
    }
}
self.ring.bcast_cmd(&mut body).map_err(|e| format!("bcast_cmd STEP body rc={e}"))?;
self.execute_step_local(slots, tokens, positions, engram_toks4, lm_head_mode, spec_verify, ced_target_pos, use_top64, sample_cfgs, spec_drafts, interleave_sp4, on_boundary)
```

```mermaid
flowchart TD
  accTitle: 命令与权重如何走不同通道
  N0["模型权重"]
  N1["bcast_cmd"]
  N2["RDMA集合通信"]
  N3["execute_step_local"]
  N0 -->|"经RDMA集合通信传输"| N2
  N1 -->|"命令触发执行"| N3
  N3 -->|"内部调用集合通信"| N2
```

这段代码说明了一个重要边界：**控制消息与模型权重走不同通道**。`bcast_cmd` 只承载命令和少量元数据；GPU 权重、KV 页和激活通过内核内部的 RDMA 集合通信传输。`execute_step_local` 并不是只算本地分片，它内部会根据 rank 调用 allgather/allreduce 等集合通信；因此某个 rank 慢下来会拖住所有 rank 的这一步。

| 用法 | 入口 | 输入 | 输出 | 失败 |
|---|---|---|---|---|
| 预填充 | `forward_batch_head_sampled` / `_masked` | 一段 prompt token、位置、Engram 上下文 | 最后一个位置的 token 或 logits | 长度超限、页表同步失败或内核错误返回 `Err` |
| 批量解码 | 同上，`lm_head_mode=LM_HEAD_ALL` | 多个槽位的 token 与位置 | 每个槽位下一个 token | 页表增长失败或内核错误 |
| 投机验证 | `forward_spec_verify_head*` | 草稿 token 序列、树元数据 | 接受长度与修正 token | 同前；失败由协调器发 `Error` 并移除任务 |
| 状态导入导出 | `save_state_nvme_head` / `load_state_nvme_head` | 槽位、快照名、页表 | 本地 rank 的 KV 文件与状态 | FNV 校验或 IO 错误返回 `Err` |

```mermaid
flowchart TD
  accTitle: 跨节点命令如何保证逐token对齐
  N0["引擎"]
  N1["命令解释器"]
  N2["本地计算节点"]
  N3["各rank状态"]
  N4["固定头+定长负载"]
  N0 -->|"压缩控制消息"| N4
  N4 -->|"同一解析器解析"| N1
  N1 -->|"驱动本地计算"| N2
  N2 -->|"逐token对齐"| N3
```

**设计与实践：** 核心设计是让引擎成为“命令解释器 + 本地计算节点”，把跨节点顺序交给同一个命令流；不变量是每个 rank 的页表、位置和 Engram 上下文必须逐 token 对齐。可迁移实践是把分布式前向的控制消息压缩成固定头 + 定长负载，再让各 rank 按同一解析器执行；适用条件是节点数少、拓扑固定，代价是协议变更需要同时改两端，更简单的替代是用 RPC 逐层调用（延迟更高）。最小契约是头与负载都有长度校验、任何 rank 失败都能让集群进入一致退出；边界测试是让一个 rank 的页表长度落后一页，确认同步命令失败而不是算错位置。

#### B3 计算内核接口层：wenfeng-kernels

```mermaid
flowchart TD
  accTitle: CUDA内核如何链接进二进制
  N0["build.rs"]
  N1["nvcc"]
  N2["WENFENG_ARCH"]
  N3["wenfeng_resident_fwd"]
  N4["wenfeng_vision.cu"]
  N5["二进制"]
  N0 -->|"查找nvcc并生成-gencode参数"| N1
  N2 -->|"提供默认sm_121a"| N0
  N1 -->|"编译"| N3
  N1 -->|"编译"| N4
  N3 -->|"链接进二进制"| N5
  N4 -->|"链接进二进制"| N5
```

`wenfeng-kernels` 的 Rust 侧基本是一组 `extern "C"` 声明，真正的内核与内存布局在 `cuda/` 下。`build.rs` 在 Linux 上查找 `nvcc`，按 `WENFENG_ARCH`（默认 `sm_121a`）生成 `-gencode` 参数，编译 `wenfeng_resident_fwd.cu` 和 `wenfeng_vision.cu` 后链接进二进制。

```mermaid
flowchart TD
  accTitle: Rust 引擎如何跨过 C ABI 调用 CUDA 内核
  A([Rust 集群引擎]):::entry --> B[nr_engine 接口]:::core
  B --> C[40 层前向 CUDA]:::core
  B --> D[MTP 草稿 CUDA]:::async
  B --> E[32 层视觉 CUDA]:::async
  C --> F[(GPU 显存与页表)]:::store
  D --> F
  E --> F
  G[构建期编译]:::warn --> B
```

节点“build.rs 调 nvcc”指向 FFI 边界，是因为它不是运行时调用，而是在编译期把 `.cu` 变成目标文件；运行时只有 Rust 引擎到 C ABI 的调用。`nr_engine_create` 返回不透明句柄，后续所有层加载、页表设置、前向、快照、LoRA/GLP 更新都通过句柄传递指针。类型系统能保证 Rust 侧的 `Send` 和生命周期，但不能保证 C 侧不会越界读写；边界靠每个 FFI 返回码和启动期的精确字节数断言兜底。

```rust
// 节选：crates/wenfeng-kernels/build.rs
let arch = env::var("WENFENG_ARCH").unwrap_or_else(|_| "sm_121a".to_string());
let gencode_arg = if let Some(rest) = arch.strip_prefix("sm_") {
    format!("arch=compute_{rest},code={arch}")
} else {
    format!("arch=compute_121a,code={arch}")
};
let sources = [
    ("cuda/wenfeng_resident_fwd.cu", "wenfeng_resident_fwd.o"),
    ("cuda/wenfeng_vision.cu", "wenfeng_vision.o"),
];
let status = Command::new(&nvcc)
    .args(["-std=c++17", "-O3", "-gencode", &gencode_arg,
           "--ptxas-options=-v", "-Xcompiler", "-fPIC", "-c", src, "-o", obj])
    .status();
```

| 主要用法 | 调用入口 | 输入 | 输出或副作用 | 失败 |
|---|---|---|---|---|
| 40 层 TP4/SP4 前向 | `nr_engine_create`、`nr_engine_load_*`、`nr_engine_forward_*` | 层权重指针、页表、token 批次 | 更新 GPU KV/SWA、返回 logits 或 token | 返回非零；Rust 侧转 `Err` |
| 40 层视觉 ViT | `encode_image_span_bf16` 背后的 FFI | 图像 patch BF16、网格尺寸 | 视觉 token 嵌入 | 失败则整个请求返回视觉错误 |
| MTP 投机草稿 | `nr_engine_dspark_*` | 槽位、anchor token、位置、块大小 | 草稿 token 或树 | 失败由协调器回退到普通解码 |
| 状态导出/导入、LoRA/GLP | `nr_engine_export_slot_swa_state` 等 | 槽位、快照、张量 | GPU 内存或文件变化 | 返回码检查；失败回滚或向上抛错 |

```mermaid
classDiagram
  accTitle: 薄FFI如何约束GPU句柄
  class N0["薄FFI边界"]
  class N1["CUDA内核"]
  class N2["C侧GPU内存"]
  class N3["句柄"]
  class N4["单一所有者"]
  class N5["Rust wrapper"]
  N5 ..> N0 : 薄封装调用
  N0 ..> N1 : 固定ABI
  N0 ..> N2 : 集中管理GPU内存
  N0 ..> N3 : 暴露句柄
  N4 ..> N3 : 控制调用顺序与生命周期
```

**设计与实践：** 核心设计是薄 FFI 边界 + 原生 CUDA 内核，把高危的 GPU 内存管理集中在 C 侧；不变量是每个句柄的调用顺序与生命周期由单一所有者控制。可迁移实践是给 C/C++ 库写薄的 Rust wrapper 时，把全部返回值变成 `Result` 并在启动时做尺寸断言；参数就用裸指针，代价是安全审计面变大，更简单的替代是使用成熟的 CUDA Rust 绑定（会引入依赖）。最小契约是 ABI 固定、错误码可判定、内核不假设调用线程；边界测试是在非 Linux 主机上确认构建跳过 CUDA，在 Linux 上用一个长度错误的张量确认加载阶段拒绝而不是运行阶段越界。

```mermaid
flowchart TD
  accTitle: 三类边界错误如何阻断部分成功
  N0["rank 尺寸错误"]
  N1["通信错误"]
  N2["内核返回非零"]
  N3["整个集群失败"]
  N4["无部分成功 token"]
  N0 -->|"任一 rank 触发"| N3
  N1 -->|"通信错误"| N3
  N2 -->|"内核返回非零"| N3
  N3 -->|"中止整个集群"| N4
```

**子系统设计与实践：** 权重装载把 HF 张量在启动期变成“每个 rank 都相同的 GPU 布局”，引擎把一批命令变成“每个 rank 都相同的本地步骤”，内核层再把步骤落到具体 CUDA 实现。可迁移实践是把“分布式一致性”放在命令协议而不是散落在各层函数；代价是启动/通信协议不可轻易改，更简单的替代是单机单卡直接调用内核。最小契约是任一 rank 的尺寸错误或通信错误都能让整个集群失败；边界测试是让一个 rank 的页表长度落后、让一个张量长度不符、让一个内核返回非零，确认三种错误都不会产生“部分成功”的 token。

### 子系统 C：传输与存储

这个子系统负责两件容易被低估的事：一是让四张网卡看起来像一条有序的集合通信通路，二是让仓库文档所述约 189 GiB 的 Engram 表不进入 GPU 也能被按需读到。

#### C1 Ring4：控制面、数据面与拓扑

```mermaid
flowchart TD
  accTitle: HCA 数量如何决定 Ring4 拓扑
  N0["HCA 名"]
  N1["四张独立 HCA"]
  N2["两张 HCA"]
  N3["单张 HCA"]
  N4["无交换机 Ring4"]
  N5["交换式双轨"]
  N6["共享"]
  N0 -->|"四张独立"| N1
  N0 -->|"两张"| N2
  N0 -->|"单张"| N3
  N1 -->|"组成"| N4
  N2 -->|"组成"| N5
  N3 -->|"组成"| N6
```

`wenfeng-fabric` 对外暴露 `Ring4Session`，C 层实现 RDMA QP、注册内存、广播、散射、AllReduce 和 AllGather。拓扑由四个 HCA 名决定：四张独立 HCA 走无交换机 Ring4，两张 HCA 走交换式双轨，单张 HCA 则共享。`bcast_cmd` 是控制面核心，模型前向的每个 `STEP`、页表同步、插件更新、状态保存都通过它广播。

```mermaid
flowchart TD
  accTitle: Ring4 的控制面与数据面
  A([引擎命令]):::entry --> B{命令超过 64 KiB}:::core
  B -->|否| C[槽位广播]:::async
  B -->|是| D[TCP 兜底广播]:::warn
  C --> E[四节点本地执行]:::core
  D --> E
  E --> F[双向归约]:::async
  E --> G[聚合与散射]:::async
  F --> H([返回结果]):::ok
  G --> H
```

读图时要注意“命令是否超过 64 KiB”是**按单次 `bcast_cmd` 缓冲长度**判定，而不是按整次请求。命令头只有 16 字节，走 RDMA 广播；一个默认 32K token 的预填充 STEP 负载是 `m * 28` 字节，超过 64 KiB，会进入 TCP 兜底分支。这不是漏洞，而是有意的边界：大块控制信息不占用 64 个 RDMA 小消息槽。

```c
/* 节选：crates/wenfeng-fabric/csrc/ring4_collective.c  wenfeng_ring4_bcast_cmd（注释为讲解补充） */
const size_t CMD_SLOT_BYTES = 65536ULL;
if (nbytes <= CMD_SLOT_BYTES) {
    /* 64 个槽位循环使用；每 32 条命令等待一次信用确认，防止 rank 0 超前 64 槽 */
    const size_t slot = (size_t)((h->cmd_seq++) & 63ULL);
    const size_t slot_off = CMD_DATA_BASE + slot * CMD_SLOT_BYTES;
    const uint64_t ep = ++h->cmd_epoch;
    if (h->rank == 0) {
        memcpy(h->slab + slot_off, buf, nbytes);
        post_write_and_flag(&h->next_r[0], h->slab, slot_off, slot_off, nbytes,
                            CMD_CW_OFF + slot * 8ULL, &tx_f[0], ep);
        post_write_and_flag(&h->prev_r[0], h->slab, slot_off, slot_off, nbytes,
                            CMD_CCW_OFF + slot * 8ULL, &tx_f[1], ep);
        /* 每 32 条命令等一次环形信用，保证 worker 已从 slab 拷贝走数据 */
        if ((ep & 31ULL) == 0ULL && wait_flag(f_ack, ep) != 0) return -2;
    } else if (h->rank == 1) {
        wait_flag_cmd_idle(f_cw, ep, h->peer_fds[0]);
        memcpy(buf, h->slab + slot_off, nbytes);
    }
    return 0;
}
/* 超过 64 KiB 的命令不占 RDMA 消息槽，直接走 TCP 广播 */
if (h->rank == 0) {
    for (int r = 1; r < 4; ++r) send_all(h->peer_fds[r], buf, nbytes);
} else {
    recv_all(h->peer_fds[0], buf, nbytes);
}
```

这个接口把“可靠有序”做在很窄的协议里：64 槽位 + 32 条信用窗口保证不会覆盖尚未读走的槽；epoch 递增让等待者区分旧标志与本次写入；超时则返回错误而不是无限自旋。数据面的 `allreduce` 与 `allgather` 使用接收缓冲，另行对 epoch 和完成队列做同步。

| 主要用法 | Rust 入口 | 输入 | 输出 | 失败边界 |
|---|---|---|---|---|
| 控制广播 | `bcast_cmd` | 任意 `&mut [u8]` | 四个 rank 收到同一份字节 | >64 KiB 自动走 TCP；等待超时返回负错误码 |
| 启动期权重广播/散射 | `bcast_bytes`、`scatter_bytes` | 发送端缓冲、每 rank 分片长度 | worker 的本地缓冲 | 链路错误或长度不一致导致启动失败 |
| 集合归约 | `allreduce_inplace_f32`、`allreduce_inplace_bf16` | 本 rank 的 `n` 个元素 | 四 rank 相同的归约结果 | 超时或 CQ 错误返回错误，fabric 层没有重试 |
| 聚合/AllToAll | `allgather4_bf16`、`alltoall_zerocopy` | 分片或偏移 | 聚合后的缓冲 | 同上；大块传输内部有分段与信用 ACK |
| GPU 触发 mailbox | `mailbox_serve_ag4` | GPU 写请求序号 | 下一步 AG4 结果 | 8 秒超时后设置 `abort_flag` 并返回错误 |

```mermaid
sequenceDiagram
  accTitle: 信用窗口如何避免覆盖第0槽
  participant N0 as "rank 0"
  participant N1 as "信用窗口"
  participant N2 as "worker"
  participant N3 as "第32条命令"
  participant N4 as "第0槽"
  N0 ->> N1 : 申请信用
  N1 ->> N0 : 窗口耗尽
  N0 ->> N2 : 发送命令
  N2 ->> N0 : 延迟33条
  N0 ->> N3 : 停在第32条
  N0 ->> N4 : 窗口耗尽前不覆盖
```

**设计与实践：** 核心设计是把“小消息有序”与“大消息吞吐”拆成两套路径，并用信用窗口和 epoch 明确边界；不变量是接收端只接受本次 epoch 的数据，发送端在窗口耗尽前不能覆盖槽。可迁移实践是给 RDMA/共享内存队列设固定槽位、显式信用和超时，而不是依赖“网络很快不会丢”；适用条件是低延迟集群互连，代价是拓扑与 NIC 配置强绑定，更简单的替代是 TCP 或成熟集合通信库。最小契约是消息有长度上限、槽位有回收确认、超时可观测；边界测试是连续发 64 条命令并让一个 worker 延迟 33 条，确认 rank 0 在第 32 条等信用而不是覆盖第 0 槽。

#### C2 Engram：io_uring 与按行直读

```mermaid
flowchart TD
  accTitle: 读取请求如何进入队列并切页
  N0["tokenizer.json"]
  N1["EngramExactHash"]
  N2["row_ids"]
  N3["EngramUringReader"]
  N4["1024 请求位"]
  N5["8 KiB 页块"]
  N0 -->|"重建压缩词表映射"| N1
  N1 -->|"L1 与 L14 各 24 行号"| N2
  N2 -->|"提交行号请求"| N3
  N3 -->|"8 队列各 128 深度"| N4
  N4 -->|"读取切成 8 KiB 页块"| N5
```

`EngramUringReader` 有两种打开方式：Rank 0 以 `O_DIRECT` 打开 HF 权重与 scale 文件，Worker 侧进入代理模式。`EngramExactHash` 从 `tokenizer.json` 重建压缩词表映射，`row_ids` 为 L1、L14 各生成 24 个行号请求。读取器内部用 8 个队列，每个队列 128 深度，合计 1024 个请求位，并把读取切成 8 KiB 的物理页块。

```mermaid
sequenceDiagram
  accTitle: Engram 如何把下一块读取藏在当前计算后面
  participant E as 集群引擎
  participant R as Engram 读取器
  participant Q as IO 队列
  participant S as scale 表
  participant C as 行缓存
  E->>R: queue_next_l1_engram_head
  R->>Q: 提交 8 路 O_DIRECT 读
  par 当前层计算
    E->>E: 计算 L0 到 L19
  and 后台读取
    Q-->>C: 返回权重行
    S-->>C: 补齐 scale
  end
  E->>C: 取 L1 Engram
  C-->>E: 24 行嵌入
```

图中区分了“前台计算”和“后台读取”两条并行分支：在 SP4 预填充且块长不少于 512 时，`queue_next_l1_engram_head` 会在执行当前块之前提交下一块的 L1 读取，让 NVMe 延迟与 MoE/注意力计算重叠。磁盘上的每行是 264 字节（256 字节 FP8 权重加 8 字节 scale）；`fetch_batch_bf16` 在 C 侧把 FP8 与 scale 还原成 256 个 BF16 值，因此上层拿到的是已经拼好的嵌入行，不需要再逐行做 NVMe IO。

```rust
// 节选：crates/wenfeng-engram/src/lib.rs  fetch_batch_bf16
pub fn fetch_batch_bf16(
    &mut self, layer_id: u32, row_ids_flat: &[u64], m: usize, out_bf16: &mut [u16],
) -> Result<(), String> {
    // 先校验行号和输出容量，避免 FFI 侧写越界
    if row_ids_flat.len() < m * ENGRAM_ROWS_PER_LAYER
        || out_bf16.len() < m * ENGRAM_ROWS_PER_LAYER * 256 {
        return Err("engram bf16 buffer too small".into());
    }
    let rc = unsafe {
        wenfeng_engram_fetch_batch_bf16(
            self.handle, layer_id as i32, row_ids_flat.as_ptr(), m as i32, out_bf16.as_mut_ptr(),
        )
    };
    if rc != 0 {
        return Err(format!("wenfeng_engram_fetch_batch_bf16 L{layer_id} rc={rc}"));
    }
    Ok(())
}
```

| 主要用法 | 入口 | 输入 | 输出 | 失败 |
|---|---|---|---|---|
| 打开 Head 读取器 | `open_hf_head` | L1/L14 权重与 scale 路径、偏移、每行 scale 字节数、行数 | `EngramUringReader` 句柄 | `O_DIRECT` 打开失败时回退普通打开；ring 初始化或文件打开失败返回错误 |
| Worker 零磁盘代理 | `open_hf_worker` | rank | 代理句柄 | 连接/协议失败返回错误 |
| 批量取 f32/bf16 | `fetch_batch_f32`、`fetch_batch_bf16` | 24 的倍数的行号、输出缓冲 | 行嵌入 | 缓冲不足或底层返回非零 |
| SP4 打包取回 | `fetch_sp4_packed` | 全量行号、每桶步长 | 4 个桶与计数 | 同上 |

```mermaid
flowchart TD
  accTitle: 随机查表如何变成顺序读
  N0["哈希生成行号"]
  N1["批量排序去重"]
  N2["多队列 O_DIRECT"]
  N3["随机查表"]
  N4["顺序读"]
  N5["返回数组"]
  N3 -->|"按 row_ids 哈希"| N0
  N0 -->|"批量排序去重"| N1
  N1 -->|"聚成页后异步读"| N2
  N2 -->|"按页直读"| N4
  N4 -->|"按 row_ids 顺序回填"| N5
```

**设计与实践：** 核心设计是“哈希生成行号 + 批量排序去重 + 多队列 `O_DIRECT`”三段，让随机查表变成可合并的顺序读；不变量是返回数组的顺序必须与输入 `row_ids` 一一对应。可迁移实践是把大表行号先聚成页，再提交异步读，避免“一行一个 syscall”；适用条件是行较小、访问随机、表放不进显存，代价是读路径复杂度和对齐约束，更简单的替代是 `mmap` 整个表（需要足够地址空间与页缓存）。最小契约是输入输出长度、行号边界、错误码都有检查；边界测试是让 24 个行号全部重复，确认只读一行但回填 24 个位置，且输出顺序与重复位置一致。

#### C3 Safetensors：零格式转换的索引与读取

```mermaid
flowchart TD
  accTitle: SafetensorsIndex 的读取路径
  N0["SafetensorsIndex"]
  N1["HashMap"]
  N2["read_raw_pread"]
  N3["FileExt::read_at"]
  N4["read_slice"]
  N5["evict_open_shards"]
  N6["fadvise"]
  N0 -->|"保存张量元数据"| N1
  N0 -->|"按区间读取"| N2
  N2 -->|"调用 read_at"| N3
  N0 -->|"只取矩阵一段"| N4
  N0 -->|"启动期淘汰"| N5
  N5 -->|"fadvise 丢弃页缓存"| N6
```

`SafetensorsIndex` 解析 `model.safetensors.index.json` 或目录中的单个 `.safetensors` 头，把每个张量的 `dtype`、`shape`、`data_start`、`data_len` 存进 `HashMap`。读取时不需要把整个文件映射进内存：`read_raw_pread` 用 `FileExt::read_at` 定位读取，`read_slice` 支持只取矩阵的一段，`evict_open_shards` 则对打开的文件调用 `fadvise` 丢弃页缓存，避免启动期把主机页缓存打满。

```mermaid
flowchart TD
  accTitle: Safetensors 索引如何把张量名映射到字节区间
  A([打开模型目录]):::entry --> B[读取 index 与头]:::core
  B --> C[建立张量元数据表]:::core
  C --> D[按名解析形状与偏移]:::core
  D --> E{读取方式}:::core
  E -->|整块| F[pread 原始字节]:::async
  E -->|切片| G[按偏移读取片段]:::async
  F --> H([校验长度后交给引擎]):::ok
  G --> H
```

图中“读取方式”的两条边最终都要经过长度校验或由调用方的 `_exact` 函数校验。偏移并不是从文件头直接猜出来的：它来自 safetensors 头部里的 `data_offsets`，再由 `data_start` 与张量名定位；`index.json` 只提供“张量在哪个 shard”，不提供字节偏移。`build_cert_int8_head_from_bf16` 和 `pack_vision_bf16_to_vec` 在这个索引之上即时构造内存中的打包格式，不落盘。

```rust
// 节选：crates/wenfeng-pack/src/safetensors.rs  read_raw_pread
pub fn read_raw_pread(&self, name: &str) -> Result<(Vec<u8>, StTensorMeta), String> {
    let m = self.meta(name)?;
    let f = self.open_files.get(&m.shard_file)
        .ok_or_else(|| format!("shard {} is not pre-opened for pread", m.shard_file))?;
    let len = m.data_len as usize;
    let mut buf = vec![0u8; len];
    let mut got = 0usize;
    while got < len {
        // 单次 read_at 可能短读，循环到凑满元数据声明的长度
        let n = f.read_at(&mut buf[got..], m.data_start + got as u64)
            .map_err(|e| format!("pread {}: {e}", m.shard_file))?;
        if n == 0 {
            return Err(format!("unexpected EOF preading {} ({got}/{len})", m.shard_file));
        }
        got += n;
    }
    Ok((buf, m))
}
```

| 主要用法 | 入口 | 输入 | 输出 | 失败 |
|---|---|---|---|---|
| 打开模型 | `SafetensorsIndex::open` | 模型目录或单文件 | 张量元数据索引 | 缺 `index.json`、头损坏、偏移越界 |
| 整块读取 | `read_raw`、`read_raw_pread` | 张量名 | 原始字节与元数据 | 短读、EOF、shard 未预打开 |
| 切片读取 | `read_slice` | 张量名、偏移、长度 | 指定区间字节 | 越界返回错误 |
| 头部/视觉打包 | `read_head_and_cert`、`pack_vision_bf16_to_vec` | 头部/视觉张量 | `CertInt8Head` 或内存包 | 尺寸或 dtype 不支持 |

```mermaid
flowchart TD
  accTitle: 越界加载如何被拦截
  N0["只读字节区间表"]
  N1["引擎布局"]
  N2["精确长度断言"]
  N3["元数据"]
  N4["定位读"]
  N5["短读循环"]
  N6["错误返回"]
  N0 -->|"只映射元数据"| N3
  N3 -->|"带偏移定位读"| N4
  N4 -->|"循环读满区间"| N5
  N5 -->|"核对 data_len"| N2
  N2 -->|"校验通过后转布局"| N1
  N2 -->|"data_len 超长时"| N6
```

**设计与实践：** 核心设计是把 HF 格式当成“只读字节区间表”，在启动期即时转成引擎需要的布局；不变量是任何张量的读取都带精确长度断言，不把截断或 dtype 错误带入运行时。可迁移实践是只映射元数据、用带偏移的定位读加载大张量，而不是 `read_to_end` 整个 shard；适用条件是多个张量共享少量大文件，代价是要自己处理短读、shard 关闭和页缓存，更简单的替代是 `mmap`。最小契约是元数据偏移校验、短读循环、关闭文件可重开；边界测试是构造一个 `data_len` 比实际文件长的 shard，确认加载返回错误而不是把越界内存送进 GPU。

```mermaid
flowchart TD
  accTitle: 三种错误如何在生成前暴露
  N0["读不到就报错"]
  N1["传不到就超时"]
  N2["收不齐就退出"]
  N3["shard 被截断"]
  N4["RDMA 命令超时"]
  N5["Engram 行号越界"]
  N6["token 生成"]
  N3 -->|"触发读失败"| N0
  N5 -->|"触发读失败"| N0
  N4 -->|"触发传失败"| N1
  N0 -->|"阻止进入"| N6
  N1 -->|"阻止进入"| N6
  N2 -->|"阻止进入"| N6
```

**子系统设计与实践：** Ring4 负责“四节点如何有序地一起做”，Engram 负责“巨表如何在不进显存的前提下被及时读到”，Safetensors 负责“权重如何不改格式地进入前两者”。可迁移实践是让存储层只提供原始字节与偏移，让通信层只提供有序消息与集合操作，模型层再做领域语义；代价是接口多、启动链路长，更简单的替代是单进程直接 mmap 加本地文件。最小契约是三者都不隐藏失败：读不到就报错、传不到就超时、收不齐就退出；边界测试是让一个 shard 被截断、让一个 RDMA 命令超时、让 Engram 行号越界，确认三种错误都能在进入 token 生成前被看见。

## 核心运行链路

### 链路一：四节点启动与权重分发

这条链路从 Rank 0 打开模型目录开始，到 Ranks 1–3 进入 `run_worker_loop` 等待命令结束。关键点是**HF 文件只在 Rank 0 被打开**；worker 没有本地权重读取路径，只有 `HfWorker` 分支和 Ring4 接收。

```mermaid
sequenceDiagram
  accTitle: 四节点启动时权重如何从 Rank 0 流向 Workers
  participant E0 as Rank0 引擎
  participant HF as HF 分片
  participant R as Ring4
  participant E1 as Rank1 到 3
  E0->>HF: 打开索引并读取张量
  E1->>R: 等待广播命令
  loop 每层与全局张量
    alt 复制张量
      E0->>R: bcast 长度与数据
      R-->>E1: 交付整块字节
    else rank 分片
      E0->>R: scatter 四份分片
      R-->>E1: 仅交付本 rank
    end
    E0->>E0: 加载本地 GPU
    E1->>E1: 断言字节数并加载 GPU
  end
  E1->>R: 进入命令循环
```

图中 `E0` 和 `E1` 在每个张量后各自调用加载函数，说明启动不是“把文件拷过去就完事”，而是每个 rank 都参与同一顺序的“读/收 → 校验 → 上传 GPU”。`read_replicated_bf16_exact` 等函数的长度断言若失败，当前 rank 会在进入 worker 循环前返回错误；Ring4 的另一端则可能在后续广播等待中超时。

```rust
// 节选：crates/wenfeng-model/src/hf_loader.rs  WeightSource::open_for_cluster
pub fn open_for_cluster(model_dir: &str, rank: i32) -> Result<Self, String> {
    if rank == 0 {
        if !SafetensorsIndex::is_safetensors_dir(model_dir) {
            return Err(format!("no Hugging Face *.safetensors checkpoint found in '{model_dir}'"));
        }
        let st = SafetensorsIndex::open(model_dir)?;
        eprintln!("[WenFeng rank=0] Direct HF Safetensors mode ON ({} tensors)", st.tensors.len());
        Ok(Self::HfHead { st })
    } else {
        eprintln!("[WenFeng rank={rank}] Zero-Disk HF Worker mode ON");
        Ok(Self::HfWorker { rank: rank as usize })
    }
}
```

这条链路的失败边界是“全有或全无”：worker 不会自行打开本地模型目录，因此不存在“部分 rank 从本地读到旧权重、部分从 Head 收到新权重”的分叉路径。

### 链路二：一次流式聊天请求的成功路径

这条链路从客户端 POST 开始，到 SSE chunk 回到客户端并释放租约结束。它的关键约束是：HTTP handler 不能直接推进 GPU；调度器在返回租约前完成前缀匹配；GPU 协调器把多个请求合成 batch，并由每个任务自己的通道回传 token。

```mermaid
sequenceDiagram
  accTitle: 一次流式聊天请求如何穿过调度器与 GPU 协调器
  participant C as 客户端
  participant H as HTTP 服务
  participant S as 批调度器
  participant K as KV 池
  participant G as GPU 协调器
  participant E as 集群引擎
  C->>H: POST chat completions
  H->>S: acquire_slot_tagged_mm
  S->>K: 匹配前缀并预留页
  K-->>S: PrefixMatch
  S-->>H: SlotLease
  H-->>C: 开始 SSE 响应
  H->>G: send GpuJob
  G->>G: 接纳为 ActiveJob
  loop 直到 EOS 或 max_tokens
    G->>E: 前向并采样
    E-->>G: 返回 token 或 logits
    G-->>H: GpuTokenEvent
    H-->>C: SSE chunk
  end
  G->>K: commit 前缀并释放租约
```

图中 `H-->>C: 开始 SSE 响应` 发生在任务提交之前，这是为了让长预填充期间的 keepalive 与客户端首字节等待可观测；若任务在预填充阶段失败，响应已经以 200 开始，只能通过流内错误事件或连接关闭告知客户端，这一点与“先算完再返回 JSON”的路径不同。`G->>K: commit 前缀并释放租约` 对 HTTP 线程而言是异步的收尾：协调器在任务结束时提交可复用的前缀块，租约 `Drop` 再归还未共享页并唤醒等待者。

```rust
// 节选：crates/wenfeng-serve/src/lib.rs  run_generation_with_idle
let job = GpuJob {
    lease, prompt_ids, vision_images, max_tokens: params.max_tokens,
    sample_cfg: SlotSampleCfg { temperature: params.temperature, top_p: params.top_p,
        top_k: params.top_k, seed: req_seed },
    cancel, out_tx, json_fsm, prefill_only_state: false, plugin,
    has_tools: params.has_tools, ignore_eos: params.ignore_eos,
};
if gpu_tx.send(GpuCommand::Infer(job)).is_err() {
    return (0, true); // 协调线程已退出，不能继续等待
}
loop {
    match out_rx.recv_timeout(Duration::from_secs(5)) {
        Ok(GpuTokenEvent::Token(tok)) => {
            comp_toks += 1;
            if !on_tok(tok) { return (comp_toks, true); } // 写 SSE 失败，提前结束
        }
        Ok(GpuTokenEvent::Done) | Ok(GpuTokenEvent::StateReady(_)) => break,
        Ok(GpuTokenEvent::Error) => return (comp_toks, true),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            if !on_idle() { return (comp_toks, true); } // 连接断开或 keepalive 失败
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => break,
    }
}
```

```mermaid
sequenceDiagram
  accTitle: HTTP等待与GPU异步如何分工
  participant N0 as "HTTP线程"
  participant N1 as "调度队列"
  participant N2 as "GPU批量解码"
  participant N3 as "recv_timeout"
  participant N4 as "on_idle"
  N0 ->> N1 : 提交任务
  N1 ->> N2 : 异步批量解码
  N2 ->> N3 : 回传任务事件
  N0 ->> N3 : 同步等待事件
  N3 ->> N0 : 返回事件
  N0 ->> N4 : 5秒超时触发
  N4 ->> N0 : keepalive/断连检查
```

这段循环也解释了“同步等待”和“异步交接”的区别：HTTP 线程在 `recv_timeout` 上同步等待事件，但 GPU 侧对多个任务做批量解码是异步的；5 秒超时不是任务超时，而是触发 `on_idle` 的 keepalive/断连检查。真正慢的长预填充仍会让单个 HTTP 线程停在等待中，这由每连接一线程 + 调度队列承担。

### 链路三：排队、客户端断开与故障恢复

这条链路覆盖三类异常：KV 暂时不足导致的排队、客户端在生成中断开、以及不可恢复的集群错误。前两类分别靠有界等待和取消位收敛，第三类由进程退出交给 systemd 重启。

```mermaid
sequenceDiagram
  accTitle: 请求排队客户端断开与故障时谁释放资源
  participant C as 客户端
  participant H as HTTP 服务
  participant S as 调度器
  participant K as KV 池
  participant G as GPU 协调器
  C->>H: 请求
  H->>S: 申请槽位
  alt KV 暂时不足
    S->>K: 等待页面释放
    C--x H: 断开连接
    Note over H,S: 尚未提交任务，无取消位可设
    S-->>H: 超时构造 429
  else 任务运行中
    C--x H: 断开连接
    H->>G: 取消位设为真
    G->>K: 释放任务租约
  end
```

图中两条分支的第一步不同：KV 不足时还没有 `GpuJob`，取消位无法直接到达协调器；此时 HTTP 线程在 `acquire_slot_tagged_mm` 里等待，连接断开只会让等待方在超时后返回，真正释放页面的是另一个正在运行的任务结束并唤醒 `slot_cv`。任务运行中则相反：连接断开通常在下一次写 SSE keepalive 或写 token 失败时才被 HTTP 线程观察到，随后 `CancelOnDrop` 把取消位设为真；租约已经转移到协调器的 `ActiveJob`，只有协调器移除任务时 `SlotLease` 的 `Drop` 才会释放页。

```rust
// 节选：crates/wenfeng-serve/src/lib.rs / gpu_worker.rs（注释为讲解补充）
struct CancelOnDrop(Arc<AtomicBool>);
impl Drop for CancelOnDrop {
    fn drop(&mut self) { self.0.store(true, Ordering::Release); }
}
// 在 run_generation_with_idle 中：作用域结束时自动把取消位设为 true
let _cancel_guard = CancelOnDrop(Arc::clone(&cancel));
// 协调线程每轮都会清掉已取消的任务，ActiveJob 的字段顺序保证 lease 随任务 Drop 一起释放
active.retain(|j| !j.cancel.load(Ordering::Acquire));
```

```mermaid
flowchart TD
  accTitle: 致命错误如何触发集群重启
  N0["exit_if_fatal"]
  N1["std::process::exit"]
  N2["systemd"]
  N3["on-failure"]
  N4["四节点集群"]
  N5["GpuTokenEvent::Error"]
  N6["GpuTokenEvent::Done"]
  N0 -->|"不可恢复故障"| N1
  N1 -->|"进程退出 退出码2"| N2
  N2 -->|"Restart 触发"| N3
  N3 -->|"拉起四节点集群"| N4
  N0 -->|"非致命错误"| N5
  N0 -->|"非致命完成"| N6
```

`exit_if_fatal_cluster_err` 把 `bcast_cmd`、`ring4`、`wait AG/A2A`、以及若干 CUDA 错误码视为不可恢复故障，直接 `std::process::exit(2)`；`deploy/wenfeng-cluster.service` 设置 `Restart=on-failure`，由 systemd 拉起四节点集群。非致命错误则优先通过每任务的 `GpuTokenEvent::Error` 或 `Done` 返回。

```mermaid
stateDiagram-v2
  accTitle: GPU 协调器中的任务状态
  [*] --> 排队中: 提交 GpuJob
  排队中 --> 预填充: 接纳且未取消
  排队中 --> 已取消: 取消位为真
  预填充 --> 解码: 预填充完成
  预填充 --> 已取消: 取消位为真
  预填充 --> 已失败: 前向报错
  解码 --> 解码: 继续生成
  解码 --> 已完成: 正常终止或 KV 结束
  解码 --> 已取消: 取消位为真
  解码 --> 已失败: 前向报错
  已完成 --> [*]
  已取消 --> [*]
  已失败 --> [*]
```

这是按 `GpuJob`、`ActiveJob`、`GpuTokenEvent` 与协调器分支归纳出的状态，不是源码里的枚举；源码只有 `ready_to_decode`、`prefill_cursor`、`cancel` 等字段。为控制图规模，图把“解码期 KV 预留失败”并入“已完成”，下表把它单列为“已结束”。

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
|---|---|---|---|
| 排队中 | 已发送 `GpuCommand::Infer`，尚未进入 `ActiveJob` | 等待协调器 `recv`；槽位已预留但未算 | 断开连接会通过取消位跳过；UI 显示等待 |
| 预填充 | `accept_job` 完成，`prompt_len > prefill_cursor` | 按块前向；可能发布前缀块与快照 | 可在块间取消；不能复用槽位 |
| 解码 | 已产出首个 token，`ready_to_decode=true` | 加入批量解码或投机路径 | 每步检查取消位；`lease.reserve` 失败会结束 |
| 已完成 | EOS、`max_tokens`、或 `ignore_eos=false` 下终止 | 发送 `Done`，移除任务 | 释放租约；调用方收尾 |
| 已结束 | 解码时 `lease.reserve` 失败 | 发送 `Done` 而非 `Error`，无额外 token | 客户端需区分“正常结束”和“被截断” |
| 已取消 | `cancel` 为真（SSE 断开/写失败） | 当前轮结束后移除 | 释放页；不会继续产出 token |
| 已失败 | 引擎返回错误或 vision/prefill 失败 | 发送 `Error`；致命错误触发 `exit(2)` | 由 systemd 或上层重试 |

状态表里最需要记住的是“已结束”与“已失败”的区别：解码期 KV 预留失败时，代码发送 `Done` 并把任务从 `active` 移除，客户端不会收到 `Error` 事件；因此客户端不能只靠 HTTP 状态判断响应是否完整，还要靠 `finish_reason` 与 token 计数。==流内 Done 不等于任务成功完成==。

## 关键机制与设计取舍

### 机制：128-token 前缀缓存与 SWA-Bridge

读图目标：命中前缀后，系统如何判断能跳过多少 token、是否需要回退重算 SWA 状态。

```mermaid
flowchart TD
  accTitle: 前缀匹配后如何决定重算窗口
  A([输入 prompt]):::entry --> B[逐块计算链式哈希]:::core
  B --> C{命中到哪一块}:::core
  C -->|无命中| D([从零预填充]):::warn
  C -->|有快照| E([加载快照并生成]):::ok
  C -->|仅 KV| F{至少 45 块}:::core
  F -->|否| D
  F -->|是| G[重算尾部窗口]:::async
  G --> H([生成并保存快照]):::ok
```

读图的关键是“仅 KV 命中”并不等于“全部复用”：`PagedKvPool` 把 prompt 切成 128-token 块，用 `hash_prefix_block_mm(parent_hash, tokens, mm_hash)` 形成链式哈希；4 个 CSA2 KV 来源按 2:1、2:1、2:1、1:1 压缩，一个块恰好占 5 个 GPU 页。查表不仅比对哈希，还会比较 `entry.tokens == chunk && entry.mm_hash == mm_h`，避免 64 位哈希碰撞。CSA2 KV 页即使还在，40 层 SWA-128 的滑动窗口状态也不在页里；`SWA-BRIDGE` 从匹配块尾部回退 41 块（5248 token）重算，使 40 层 SWA 环重新对齐，随后把该分叉点提升为可复用快照。`use_bridge` 的条件是命中至少 45 块且比已有快照多出 41 块以上；否则从快照处起算或从零开始。

```rust
// 节选：crates/wenfeng-model/src/resident.rs  attach_prefix_and_reserve_tagged_mm
// 节选并简化：分支命中数足够长且比快照多出 41 块以上时才走 SWA-Bridge
let use_bridge = exact_blocks >= SWA_BRIDGE_BLOCKS + 4
    && exact_blocks > best_snap_blocks + SWA_BRIDGE_BLOCKS;
// 走桥接时只读整个命中链，预填充从命中末尾回退 41 块
let (pin_blocks, swa_snap_id, prefill_start_tokens, readonly_kv_end, fork_snap_pos) =
    if use_bridge {
        let matched_toks = exact_blocks * PREFIX_BLOCK_TOKENS;
        let start_toks = (exact_blocks - SWA_BRIDGE_BLOCKS) * PREFIX_BLOCK_TOKENS;
        (exact_blocks, None, start_toks, matched_toks, matched_toks)
    } else {
        let matched_toks = best_snap_blocks * PREFIX_BLOCK_TOKENS;
        (best_snap_blocks, best_snap, matched_toks, 0, 0)
    };
// 引用这些块，让它们不被驱逐；实际代码在 attach_prefix_and_reserve_tagged_mm 内完成
for &h in chain_hashes.iter().take(pin_blocks) {
    if let Some(entry) = self.prefix_cache.get_mut(&h) {
        entry.refcount += 1;
        entry.last_used_tick = tick;
        self.slot_pinned_prefixes[slot].push(h);
    }
}
```

```mermaid
flowchart TD
  accTitle: 共享根块为何不会被误删
  N0["commit_computed"]
  N1["基数树"]
  N2["共享根块"]
  N3["尾部叶子块"]
  N4["驱逐器"]
  N5["Morris LFU"]
  N0 -->|"写入并挂载"| N1
  N1 -->|"parent_hash 挂载"| N2
  N1 -->|"child_count 为0"| N3
  N2 -->|"多个子节点不驱逐"| N4
  N3 -->|"refcount 为0"| N4
  N4 -->|"按 LFU 采样"| N5
  N5 -->|"最多16候选"| N4
```

写出新块时，`commit_computed_prefix_tagged_mm` 会把块按 `parent_hash -> child_count` 挂到基数树上，并只允许 `child_count == 0 && refcount == 0` 的叶子被驱逐；共享 system prompt 或仓库根块通常有多个子节点，因此不会被单个尾部块的淘汰误删。驱逐器在叶子列表上按 Morris LFU 采样，最多看 16 个候选，不够时再退化为线性扫描。

| 命中情况 | 数据复用 | 需要重算 | 仍保留的成本 |
|---|---|---|---|
| 无命中 | 无 | 全 prompt | 新页、新哈希表项 |
| 有同 tag 的 SWA 快照 | 前缀 KV + 40 层 SWA-128 环 | 剩余 prompt | 快照槽位仍被占用 |
| 只有 CSA2 KV，命中至少 45 块且比快照多 41 块 | 只读前缀 KV 页 | 尾部 5248 token 的 SWA 重建 | 需要临时回退窗口与一次额外前向 |
| 不同 `kv_salt` | 不共享（哈希链根不同） | 全 prompt 或按 salt 分树 | 无法跨租户节省，但避免错误复用 |

```mermaid
flowchart TD
  accTitle: 两条缓存隔离路径如何选择
  N0["apply_request_cache"]
  N1["plugin.kv_salt"]
  N2["相同根哈希"]
  N3["第一块分叉"]
  N4["late_safe"]
  N5["kv_salt 保持0"]
  N6["独立 SWA 快照"]
  N7["kv_salt 非零 隔离整树"]
  N0 -->|"混入 plugin.kv_salt"| N1
  N1 -->|"同一 salt"| N2
  N1 -->|"不同 salt"| N3
  N0 -->|"无请求级 salt"| N4
  N4 -->|"first_layer大于20"| N5
  N4 -->|"改第20层及更早"| N7
  N5 -->|"复用 CSA2 页"| N6
```

`cache_salt` / `prompt_cache_key` 会被 `apply_request_cache_salt` 混进 `plugin.kv_salt`，同一 salt 得到同一个根哈希，不同 salt 从第一块就分叉；未设置请求级 salt 时，只在 `layers > 20`（`first_layer > 20`）生效的插件让 `kv_salt` 保持 0，但 `swa_tag` 不同，复用 CSA2 页而单独维护 SWA 快照；若插件修改了第 20 层及更早的层，则 `kv_salt` 非零，整棵树隔离。**这两条路径由 `PluginBinding` 和 `make_binding` 的 `late_safe` 决定**，不依赖运行时临时判断。

```mermaid
flowchart TD
  accTitle: SWA-Bridge 的重算与适用分叉
  N0["快照数量上限固定"]
  N1["分支数远超快照槽"]
  N2["SWA-Bridge"]
  N3["一次 5248-token 重算"]
  N4["新快照"]
  N5["少量热点分叉"]
  N6["无限分叉"]
  N0 -->|"槽位有限"| N1
  N1 -->|"触发"| N2
  N2 -->|"发起一次"| N3
  N3 -->|"换取"| N4
  N2 -->|"适合"| N5
  N2 -->|"不适合"| N6
```

**设计取舍：** 128-token 块大小是压缩比、哈希开销和页对齐的折中；仓库注释明确说 128 能让三个 2:1 来源各占 1 页、一个 1:1 来源占 2 页，避免页内重叠。SWA 快照数量上限固定，意味着“每个分叉都能瞬间命中”换来显存预留；`MAX_SWA_SNAPSHOTS` 与 C 侧 `kNMaxSwaSnaps` 都给了 256 量级的上限。源码事实是这些常量、哈希校验和驱逐条件；设计推断是：当分支数远超快照槽时，SWA-Bridge 会用一次 5248-token 重算换一次新快照，适合“少量热点分叉”，不适合无限分叉。材料没有给出快照槽位的实际显存统计与争用压测，读者应按自己的上下文长度和分叉数复算。

```mermaid
sequenceDiagram
  accTitle: A B C 的快照边界测试流程
  participant N0 as "A"
  participant N1 as "共享前缀"
  participant N2 as "B"
  participant N3 as "快照"
  participant N4 as "reattach_prefix"
  participant N5 as "C"
  N0 ->> N1 : 预填充 28,672 token
  N0 ->> N3 : 末尾存快照
  N2 ->> N1 : 在 24,576 处分叉
  N1 ->> N2 : 命中 24,576 并回退 5,248
  N2 ->> N3 : 提升为快照
  N5 ->> N4 : B 完成前到达并调用
  N4 ->> N3 : 升级为即时快照命中
```

**设计与实践：** 最小可迁移实现应保留“链式哈希 + 精确 token 校验 + 引用计数 + 叶子驱逐 + 显式 salt”五个契约；适用条件是前缀高度重复（系统提示、仓库上下文、多 Agent 共享），代价是快照内存和哈希维护。更简单的替代是只做最近最少使用整段缓存。边界测试可复刻仓库里的场景：让 A 预填充 28,672 token 的共享前缀并只在末尾存快照，让 B 在 24,576 token 处分叉，断言 B 的 `matched_tokens` 为 24,576、`prefill_start_tokens` 为 19,328（即回退 5,248），随后把该分叉提升为快照；再让 C 在 B 完成前到达并调用 `reattach_prefix_if_better`，断言它升级为即时快照命中。

### 机制：槽位租约、有界等待与单所有者执行

读图目标：一个租约在 HTTP 线程与 GPU 协调线程之间如何转移，以及哪一方负责回收。

```mermaid
flowchart TD
  accTitle: 槽位租约在哪些线程之间转移
  A([HTTP 线程申请]):::entry --> B[获得 SlotLease]:::core
  B --> C[通过 mpsc 发送任务]:::async
  C --> D[协调线程持有租约]:::core
  D --> E{任务结束或取消}:::core
  E -->|否| D
  E -->|是| F[释放槽位]:::warn
  F --> G([唤醒等待线程]):::ok
```

读图时要区分“槽位”和“KV 页”：一个槽位最多 1,048,576 token，而页池是所有槽位共享的。`SlotLease` 通过 `Arc<Mutex<PagedKvPool>>` 在 `Drop` 时调用 `free_slot` 并 `notify_all`。等待可能发生在槽位已空但页不够的时候；此时新请求不能占着空槽继续等，否则会饿死其他需要该槽位的请求。代码在 `attach_prefix_and_reserve` 失败后调用 `p.free_slot(sid)`，再 `slot_cv.wait_timeout`，并在下一轮重新 `alloc_slot`。

```rust
// 节选：crates/wenfeng-serve/src/scheduler.rs  acquire_slot_tagged_mm 等待段
loop {
    if let Some(sid) = p.alloc_slot() {
        let res = if allow_prefix_cache {
            p.attach_prefix_and_reserve_tagged_mm(sid, prompt_tokens, plugin.kv_salt, plugin.swa_tag, &image_spans)
        } else {
            p.reserve_uncached_slot(sid, prompt_tokens.len())
        };
        match res {
            Ok(pm) => break (sid, pm),
            Err(e) => {
                p.free_slot(sid); // 先释放临时槽位，避免占槽等页
                let now = Instant::now();
                // 没有其他活动槽位时不可能等到页，直接失败
                if p.active_slots() == 0 || now >= deadline {
                    self.slot_cv.notify_all();
                    return Err(AcquireError::Overloaded(e));
                }
                let (guard_p, _) = self.slot_cv.wait_timeout(p, (deadline - now).min(Duration::from_millis(250))).unwrap();
                p = guard_p;
                continue;
            }
        }
    }
    // 槽位也不足：按剩余 deadline 等待，超时返回背压
    if Instant::now() >= deadline { return Err(AcquireError::Overloaded("max_concurrency queue wait timeout")); }
    let (guard_p, _) = self.slot_cv.wait_timeout(p, deadline - Instant::now()).unwrap();
    p = guard_p;
}
```

```mermaid
flowchart TD
  accTitle: 等待路径如何区分超时与轮询
  N0["等待"]
  N1["分页路径"]
  N2["wait_timeout"]
  N3["周期重查锁与公平性"]
  N4["429 响应"]
  N5["槽位不足路径"]
  N6["总排队上限 180 秒"]
  N7["无活动槽位"]
  N0 -->|"分页时"| N1
  N1 -->|"每次最多 250ms"| N2
  N2 -->|"仅用于"| N3
  N2 -->|"不返回"| N4
  N0 -->|"槽位不足时"| N5
  N5 -->|"按剩余 deadline 等待"| N6
  N0 -->|"无活动槽位时快速失败"| N7
```

这里有两个阈值：`WENFENG_QUEUE_TIMEOUT_SECS` 默认 180 秒，是总排队上限；分页路径每次 `wait_timeout` 最多 250ms，只是周期性重查锁和公平性，并不返回 429。如果当前没有活动槽位，等待不会带来页面，直接快速失败；槽位不足的路径则按剩余 deadline 等待，不做 250ms 轮询。

```mermaid
classDiagram
  accTitle: SlotLease 如何共享并安全释放
  class N0["SlotLease"]
  class N1["Arc 共享池"]
  class N2["HTTP 线程"]
  class N3["协调线程"]
  class N4["Drop"]
  N0 ..> N1 : 共享而非转移
  N2 ..> N1 : 提交/释放
  N3 ..> N1 : 提交/释放
  N0 ..> N4 : GPU 完成后 Drop
  N4 ..> N1 : 释放
```

**设计取舍：** 单所有者消除了 GPU 引擎上的数据竞争，把并发控制集中到命令队列；代价是吞吐受单线程调度影响，因此需要在协调器内部做批处理、短作业优先和预填充/解码交错。`SlotLease` 用 `Arc` 共享池而不是转移池所有权，是为了让 HTTP 线程与协调线程都能在各自上下文里提交/释放，但**释放动作发生在 `Drop` 时**，所以任何持有租约的容器都必须保证在 GPU 工作完成后才 drop。源码事实是这些字段和等待循环；设计推断是：把 250ms 作为“检查点”而不是“业务超时”是合理的，因为真正决定等待上限的是 180 秒的 deadline。

::warning[并发槽位未满不代表页池未满]

```mermaid
flowchart TD
  accTitle: 页池仅剩1页时2页请求如何结束
  N0["2页请求"]
  N1["页池"]
  N2["等待者"]
  N3["成功响应"]
  N4["429响应"]
  N0 -->|"申请2页"| N1
  N1 -->|"仅剩1页"| N2
  N2 -->|"短暂轮询"| N1
  N2 -->|"页释放后唤醒"| N0
  N0 -->|"唤醒后成功"| N3
  N2 -->|"总超时"| N4
  N0 -->|"不释放时返回429"| N4
```

**设计与实践：** 可迁移到任何“有限设备槽位 + 动态内存池”的服务：请求对象持有租约，等待有总超时和短暂轮询，槽位与页分配分离。适用条件是设备调用耗时长、资源有多种粒度，代价是要处理等待者唤醒和公平性，更简单的替代是固定大小的会话池。最小契约是“失败前释放临时资源、超时前可被唤醒、释放时只用一次幂等回收”；边界测试是在页池只剩 1 页时提交一个需 2 页的请求，断言其被唤醒后成功，或在不释放时超时返回 429。

### 机制：Ring4 的 epoch 门与 RTR 屏障

读图目标：两个 rank 在复用接收缓冲前，用哪两次握手证明对方已就绪。

```mermaid
sequenceDiagram
  accTitle: RTR 屏障如何阻止早到的 RDMA 写
  participant A as Rank r
  participant B as 相邻 Rank
  A->>B: 内联写 RTR 标志
  B->>A: 内联写 RTR 标志
  Note over A,B: 双方标志到达后才开始数据面
  A->>B: 象限数据加 epoch
  B-->>A: 完成标志
  alt 五秒内未完成
    A->>A: 返回错误码
  end
```

图中 RTR 是双向的：不是“发送端准备好了就写”，而是“发送端与接收端都宣布自己进入了本次 collective”。每条 RDMA 写都带一个 8 字节 epoch 标志，接收端等到该标志不小于本次 epoch 才认为数据可用；这会复用接收缓冲的集合通信，则在数据面前调用 `ring4_rtr_sync_2way`。`ring4_allreduce_bidir_4hca` 用每步的 epoch 标志与 CQ drain 同步；`ring4_allgather_chunk_bidir_4hca` 与 `ring4_alltoall_4hca` 在需要复用的接收缓冲前调用 RTR。两者都依赖 `wait_flag` 的 5 秒超时；超时返回负值，上层按 fatal 处理。

```c
/* 节选：crates/wenfeng-fabric/csrc/ring4_collective.c  ring4_rtr_sync_2way 与 wait_flag（注释为讲解补充） */
static inline int ring4_rtr_sync_2way(
    RailLink next_r[2], RailLink prev_r[2], uint8_t* slab, size_t flag_base, uint64_t* epoch_io
) {
    const uint64_t ep = ++(*epoch_io);
    volatile uint64_t* rx_rtr = (volatile uint64_t*)(slab + flag_base + 192);
    uint64_t* tx_rtr = (uint64_t*)(slab + flag_base + 448);
    /* 先向两个方向发空负载 RTR 写，让对方知道本 rank 已准备接收 */
    post_write_and_flag(&next_r[0], slab, 0, 0, 0, flag_base + 192, &tx_rtr[0], ep);
    post_write_and_flag(&prev_r[0], slab, 0, 0, 0, flag_base + 200, &tx_rtr[1], ep);
    /* 等两侧的 RTR 标志都到达，再允许数据面写本 rank 的 RX 区 */
    if (wait_flag(&rx_rtr[0], ep) != 0 || wait_flag(&rx_rtr[1], ep) != 0) return -93;
    if (drain_one_cq(&next_r[0]) != 0 || drain_one_cq(&prev_r[0]) != 0) return -94;
    return 0;
}
static int wait_flag(volatile uint64_t* flag_ptr, uint64_t epoch) {
    double deadline = 0.0; uint32_t spins = 0;
    while (__atomic_load_n(flag_ptr, __ATOMIC_ACQUIRE) < epoch) {
        if ((++spins & 4095u) == 0) {
            if (deadline == 0.0) deadline = now_us() + 5000000.0;
            else if (now_us() > deadline) return -1; /* 5 秒未完成：返错，不无限等 */
        }
    }
    return 0;
}
```

epoch 把两次集合通信隔开，避免发送端覆盖接收端尚未读完的 RX 槽；RTR 再把“何时可以写”提前到数据面之前。代价是每个集合多一次双向握手和 5 秒超时；故障时不重试，进程退出后由 systemd 重启集群。

::warning[epoch 与 RTR 都不提供重试，只负责把乱序变成可判定的失败]

```mermaid
sequenceDiagram
  accTitle: RTR屏障如何防止读到上一轮RX
  participant N0 as "发送端"
  participant N1 as "接收缓冲"
  participant N2 as "接收端"
  participant N3 as "RTR屏障"
  participant N4 as "超时错误"
  participant N5 as "所有rank"
  N0 ->> N1 : 写数据与序列号
  N1 ->> N2 : 序列号匹配才消费
  N2 ->> N3 : 缓冲将复用时发RTR
  N3 ->> N0 : 放行缓冲复用
  N3 ->> N4 : RTR未到则超时
  N4 ->> N0 : 返回超时错误
  N4 ->> N5 : 错误让所有rank退出
```

**设计与实践：** 可迁移到任何 one-sided RDMA 或共享内存环形队列：每次写带序列号，接收端等到序列号匹配才消费；若接收缓冲会被复用，再加“接收者就绪”屏障。适用条件是低延迟、同构集群、能接受重启式故障恢复，代价是握手延迟和耦合的 rank 数，更简单的替代是双缓冲 + TCP 确认。最小契约是 epoch 单调递增、标志与数据写同序、超时可判定、错误能让所有 rank 退出；边界测试是两个 rank 之间插入 100ms 延迟并重排数据与标志，确认接收端不会读到上一轮 RX 内容，且在故意不发送 RTR 时返回超时错误而不是挂死。

### 机制：Engram 的批量排序、去重与队列合并

读图目标：24 个随机行号如何经过排序和去重，合并成更少的顺序读取。

```mermaid
flowchart TD
  accTitle: Engram 批量读取如何减少随机 IO
  A([24 个行号]):::entry --> B[哈希并排序]:::core
  B --> C[合并重复行]:::core
  C --> D{唯一行数}:::core
  D -->|少于 6| E[单队列]:::async
  D -->|6 到 15| F[双队列]:::async
  D -->|至少 16| G[八队列]:::async
  E --> H([回填行缓存]):::ok
  F --> H
  G --> H
```

图中“合并重复行”之前必须先排序，否则相同行号不相邻，无法表示成区间；排序后回填时，同一行的多个目标位置复制同一份 264 字节，既减少 IO 又保持原始顺序。队列阈值是代码里的分段，不按请求的 token 数动态变化；`use_fs` 为真时 scale 已在启动后异步载入内存，权重读取只需一次 RTT，否则还要为 scale 再做一次“页内合并 + 读取”路径。行缓存默认 21 位索引，并在启动时根据 `/proc/meminfo` 和 `WENFENG_ENGRAM_FULL_SCALE` 决定是否加载完整 scale 表。

```c
/* 节选：crates/wenfeng-engram/csrc/engram_uring.c  engram_hf_read_rows_uring（注释为讲解补充） */
/* 1. 先按 LBA 排序，让同一 NVMe 页内的行号相邻 */
for (int pass = 0; pass < 3; ++pass) {
    unsigned shift = (unsigned)(pass * 10);
    memset(hist, 0, sizeof(hist));
    for (size_t i = 0; i < n_rows; ++i) hist[(src[i].page >> shift) & 1023ULL]++;
    /* ...前缀和写回目标数组，三趟后 sorted 指向有序结果... */
}
/* 2. 合并连续相同行号，记录每个唯一行对应原输出中的哪段位置 */
size_t i = 0;
while (i < n_rows) {
    uint64_t g = sorted[i].page;
    size_t j = i + 1;
    while (j < n_rows && sorted[j].page == g) j++;
    r->miss_idx[n_uniq] = i;
    r->uniq_end[n_uniq] = (uint32_t)j;
    n_uniq++;
    i = j;
}
/* 3. 根据唯一行数选择队列数：16 行以上才值得唤醒全部 8 个队列 */
int n_active = 1;
if (r->n_queues > 1) {
    if (n_uniq >= 16) n_active = r->n_queues;
    else if (n_uniq >= 6) n_active = 2;
}
```

```mermaid
flowchart TD
  accTitle: 先排序后合并为何减少NVMe请求
  N0["相同行号"]
  N1["排序"]
  N2["相邻行号"]
  N3["miss_idx/uniq_end"]
  N4["回填目标"]
  N5["264字节"]
  N6["原始顺序"]
  N7["NVMe请求"]
  N0 -->|"按行号排序"| N1
  N1 -->|"相同行号相邻"| N2
  N2 -->|"表示成区间"| N3
  N2 -->|"合并后回填"| N4
  N3 -->|"按区间回填"| N4
  N4 -->|"复制同一份264字节"| N5
  N4 -->|"保持原始顺序"| N6
  N4 -->|"减少NVMe请求"| N7
```

这段逻辑也解释了为什么要“先排序后合并”：相同行号只有排序后才相邻，才能在 `miss_idx/uniq_end` 中表示成区间；回填时同一行的多个目标位置复制同一份 264 字节，既减少 IO 又保持原始顺序。`ENGRAM_NQ` 宏是 8，`ENGRAM_Q_QD` 是 128，所以聚合深度是 1024；代码顶部注释仍有“4-queue”的旧描述，但实际编译用的是 8 队列，排障时以宏为准。

```mermaid
flowchart TD
  accTitle: O_DIRECT为何绕过页缓存及如何回退
  N0["O_DIRECT"]
  N1["主机页缓存"]
  N2["巨表污染"]
  N3["对齐"]
  N4["行缓存"]
  N5["主机内存"]
  N6["full_scale"]
  N7["scale页缓存路径"]
  N0 -->|"绕过"| N1
  N0 -->|"避免巨表污染"| N2
  N0 -->|"要求对齐"| N3
  N0 -->|"需自行维护"| N4
  N5 -->|"不足时自动关闭"| N6
  N6 -->|"回退"| N7
  N7 -->|"走页缓存"| N1
```

**设计取舍：** 排序与去重增加 CPU 开销，换来更少的 NVMe 请求和更连续的大块读；多队列提高并发，但 `WENFENG_ENGRAM_QUEUES` 可以降为 1 以适应小机器。`O_DIRECT` 绕过页缓存，避免这张巨表污染主机缓存导致压力；代价是必须对齐、必须自己维护行缓存，且主机内存不足时会自动关闭 `full_scale`，回退到较慢的 scale 页缓存路径。**材料没有给出不同 NVMe、不同 `full_scale` 配置下的吞吐对比**，只有源码中的阈值与启动检测。

::success[24 个重复行号只产生 1 个读取区间，并按原顺序回填 24 份结果]

```mermaid
flowchart TD
  accTitle: 最小实现如何完成排序与队列合并
  N0["输入行号"]
  N1["排序"]
  N2["去重区间"]
  N3["按唯一行数分配队列"]
  N4["输出顺序不变"]
  N0 -->|"读入"| N1
  N1 -->|"去重"| N2
  N2 -->|"按唯一行数"| N3
  N3 -->|"回填原序"| N4
```

**设计与实践：** 最小可迁移实现应保留“排序 → 去重区间 → 按唯一行数分配队列 → 回填原序”四步；适用条件是大表小行、随机访问、存储支持 `O_DIRECT`，代价是排序缓存与对齐逻辑，更简单的替代是 `mmap` 后逐行访问（依赖页缓存）。最小契约是输入输出顺序不变、重复行只读一次、每个队列的固定缓冲不越界；边界测试是把 24 个行号全部设成同一个值，断言只产生 1 个唯一区间、8 个队列不必全部唤醒、输出 24 份相同行；再构造 24 个完全不重复且跨页的行号，断言合并后的区间不会跨 8 KiB 窗口。

## 实践建议与设计启示

### 最小接入与部署边界

```mermaid
flowchart TD
  accTitle: 官方脚本如何分配角色与端口
  N0["官方脚本"]
  N1["Rank 0"]
  N2["Ranks 1-3"]
  N3["HTTP 端口"]
  N4["launcher"]
  N5["Ring4"]
  N6["独立 --port 29799"]
  N0 -->|"分配控制面与模型源"| N1
  N0 -->|"分配零权重磁盘 worker"| N2
  N1 -->|"承载 HTTP 控制面"| N3
  N4 -->|"暴露 HTTP 端口"| N3
  N5 -->|"做控制/数据"| N6
```

如果要在自己的 4×GB10 集群上复现，先保证 NIC 拓扑、DGX OTA、内核与驱动一致，再谈性能。官方脚本把 Rank 0 作为 HTTP 控制面 + 模型源，Ranks 1–3 作为零权重磁盘的 worker；HTTP 端口由 launcher 暴露，Ring4 用单独的 `--port`（默认 29799）做控制/数据。

```mermaid
flowchart TD
  accTitle: 四节点部署中的进程与网络边界
  subgraph Net[管理网络]
    C([OpenAI 客户端]):::entry
  end
  subgraph N0[Rank 0 节点]
    H[HTTP 服务]:::core
    E0[头端引擎]:::core
    R0[Ring4 头端]:::async
    D[(HF 权重目录)]:::store
  end
  subgraph NW[工作节点]
    E1[工作端引擎]:::core
    R1[Ring4 端]:::async
    S[(KV 快照盘)]:::store
  end
  C -->|HTTP| H
  H --> E0
  E0 --> R0
  D --> E0
  R0 -->|RoCEv2| R1
  R1 --> E1
  E1 --> S
```

图中只有 Rank 0 有 HF 权重目录，这对应 `WeightSource::HfHead`；Ranks 1–3 的权重由 Ring4 流入，进程启动时仍需要 `--model-dir` 参数但实际不打开权重文件。KV 快照默认写到 `/tmp/wenfeng-snapshots/<snap_name>/rank{rank}.kvbin`，可用 `WENFENG_STATE_DIR` 改目录；它不是权重存储，不要把大模型目录指到这里。

```bash
# 1. 在四节点构建并同步二进制；audit-sass 是可选的内核溢出检查
NODE0=192.168.100.10 NODE1=192.168.100.11 NODE2=192.168.100.12 NODE3=192.168.100.13 \
  ./scripts/launch_cluster.sh check-fw
RUSTFLAGS="-D warnings" cargo build --release --bin wenfeng
./scripts/launch_cluster.sh build

# 2. 让 Rank 0 只监听本机回环，再用反向代理对外；示例模型目录
NODE0=192.168.100.10 NODE1=192.168.100.11 NODE2=192.168.100.12 NODE3=192.168.100.13 \
  HTTP_HOST=127.0.0.1 HTTP_PORT=8199 \
  ./scripts/launch_cluster.sh up /data/models/DeepSeek-V4.1-Flash-1214

# 3. 用 /health 和流式 chat 验证启动
curl -s http://127.0.0.1:8199/health
curl -s http://127.0.0.1:8199/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"DeepSeek-V4.1-Flash","stream":true,"max_tokens":32,
       "messages":[{"role":"user","content":"用一句话说明什么是前缀缓存"}]}'
```

```mermaid
flowchart TD
  accTitle: 如何安全暴露默认 HTTP 服务
  N0["launch_cluster.sh up"]
  N1["HTTP_HOST 0.0.0.0"]
  N2["回环地址"]
  N3["有鉴权反向代理"]
  N0 -->|"默认绑定"| N1
  N1 -->|"至少改为"| N2
  N2 -->|"再由其暴露"| N3
```

`launch_cluster.sh up` 默认把 `HTTP_HOST` 设为 `0.0.0.0` 并启动四台机器上的进程；至少应像上面一样改成回环地址，再用有鉴权的反向代理暴露。**在 `crates/wenfeng-serve/src` 中没有检索到 Authorization 或 API key 校验代码**，systemd 与 launcher 也没有 TLS 终止配置。`cluster.env.example` 默认绑定 `127.0.0.1:8199`，而 `ServerConfig::default` 是 `127.0.0.1:8299`，手工启动时以 `--bind` 或 launcher 为准。

### 选型与排障：分开看两个问题

选型要看硬件和工程约束，排障要看当前症状；两者混在一起容易把“不适合”误判成“配置错”。下面两张图分别给出决定条件。

```mermaid
flowchart TD
  accTitle: 什么条件下值得选择 WenFeng
  A([准备本地推理]):::entry --> B{有四张 GB10 吗}:::core
  B -->|否| C([改用 vLLM 等]):::warn
  B -->|是| D{有 RoCEv2 环网吗}:::core
  D -->|否| C
  D -->|是| E{能维护自研内核吗}:::core
  E -->|否| C
  E -->|是| F{需要直读 HF 吗}:::core
  F -->|否| G([评估通用服务框架]):::warn
  F -->|是| H([选择 WenFeng]):::ok
```

WenFeng 的适用面很窄：它绑定 4 rank、GB10 `sm_121a`、RoCEv2 拓扑和特定模型，`run_server` 在没有 `--cluster` 且未开 `--dry-verify` 时直接返回错误。若你的目标是通用多模型服务、单卡或 24GB 级显存，vLLM 这类框架的连续批处理、PagedAttention 与多模型支持更合适；WenFeng 值得借鉴的是边界和协议设计，而不是把 40 层常量表照搬过去。

```mermaid
flowchart TD
  accTitle: 线上异常时先看什么
  A([请求异常]):::entry --> B{现象}:::core
  B -->|429| C[看排队与内存]:::warn
  B -->|400| D[看上下文与格式]:::warn
  B -->|流中断| E[看进程与 Ring4]:::warn
  C --> F[确认释放后再放宽阈值]:::core
  D --> G[缩短输入或修正参数]:::core
  E --> H[重启集群并查日志]:::core
```

排障图里每个叶子都是“下一步检查”，而不是“直接改配置”。429 先看 `waiting_requests`、`MemAvailable`、swap 增长与 `prefix_evictions`；400 先核对 token 数与 `MAX_MODEL_CONTEXT`；流中断先看进程是否因 `exit(2)` 退出、`bcast_cmd`/ring4 是否报错，再确认 systemd 是否已重启。`/metrics` 和 `/health` 能提供一部分指标，但指标字段的具体语义以 `ServerMetrics` 为准，不能把 `requests_total` 当作成功请求数。

| 可观察症状 | 先检查 | 常见原因与下一步 |
|---|---|---|
| HTTP 429 | `Busy` 队列、内存水位 | KV 页池满或内存保护；确认任务释放与等待者唤醒，不要先盲目增大 `--kv-pages` |
| HTTP 400 `context_length_exceeded` | prompt token 计数 | 输入超过 1,048,576；缩短上下文或用 `state_id` 续接已有前缀 |
| 首 token 很慢 | 前缀命中、预填充日志 | 共享前缀未命中、分叉无快照、`SWA-Bridge` 重算 5248 token；检查 salt 与 `first_layer` |
| 流开始后无 token 或断开 | 进程退出码、journal | `bcast_cmd`/Ring4 超时、CUDA 致命错误；systemd 重启后收集 rank 日志 |
| KV 页泄漏 | `used_pages` 与活跃请求 | 异常路径没有 drop 租约或等待者未唤醒；检查 handler 返回路径与 `SlotLease` 生命周期 |

### 最值得迁移的设计

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
|---|---|---|---|
| 单进程只能有一个 GPU 引擎 owner | 命令队列 + 单消费者 + 每任务结果通道 | 多卡时每个 rank 一个 actor，跨卡用集合通信；不要共享引擎可变状态 | 并行提交、取消、状态导入导出，检查输出顺序与资源释放 |
| 上下文长、前缀共享、租户需隔离 | 128-token 链式哈希 + 精确 token 校验 + salt + 引用计数 | 块大小要匹配 KV 压缩比/页大小；不同模型不能共用哈希命名空间 | 同前缀命中、不同 salt miss、驱逐共享根不丢、分叉 SWA-Bridge 回退 41 块 |
| 客户端可能随时断开 | 租约 Drop 释放、取消位传播、队列总超时 | 非 Rust 语言用显式释放/框架中间件；进程崩溃恢复要额外持久化 | 断开后页数回到基线、等待者被唤醒、超时返回 429 |
| 4 节点 RoCEv2、无交换机 | 小控制消息有槽/信用，大消息走 TCP 兜底；epoch 定序、RTR 复用屏障 | 多节点规模、交换机组网、NIC 差异会改变超时和窗口；可换 NCCL 等成熟库 | 延迟/重排注入、>64KiB 自动走 TCP、缺 RTR 超时、epoch 不覆盖 |
| 约 189 GiB 行表不可进显存 | 行号排序去重、等长页合并、O_DIRECT + 固定缓冲 + 行缓存 | 表小可 mmap；无 io_uring 用 pread + 线程池；对齐与块大小需重算 | 全重复行只读一次、跨页行不合并、顺序与输入一致、EINVAL 可观测 |

写作与复刻都可以用同一张检查表收束：每个阶段只验证一条边界。

```mermaid
flowchart TD
  accTitle: 复刻每个阶段要验证的边界
  A([页回收]):::entry --> B[等待唤醒]:::warn
  B --> C[epoch 顺序]:::core
  C --> D[批量读回填]:::async
  D --> E([故意错用例]):::ok
```

这些原则的共同点是：**把不能并发的部分收敛到一个所有者，把可等待的部分显式排队，把会失败的部分变成可观察的状态**。读者复刻时不需要先写 CUDA：先用一个简单的 `Vec<u8>` KV 池验证租约、等待和前缀命中，再替换成真实页；先让 Ring4 的 epoch/RTR 只跑小消息，再接前向；先让 Engram 单队列正确返回，再开多队列。每一步都应保留一个“故意错”的边界测试，否则很容易在吞吐变好之后才发现顺序或引用计数已经被破坏。

### 已知限制与文档漂移

- **硬件与平台**：`ResidentClusterEngine::boot` 在非 Linux 上直接返回错误；4 rank、`sm_121a` 与 RoCEv2 路径是按 GB10 写的，未看到单节点在线推理分支（仅 `--dry-verify` 可做调度器测试）。
- **模型形状**：`NUM_LAYERS=40`、`HIDDEN_SIZE=5120`、`VOCAB_LOCAL=32_320`、4 个 KV 来源等常量在 Rust/C 两侧硬编码；这不是可切换模型的通用引擎。
- **验证范围**：本机只跑通 Rust 单测，CUDA 内核、RDMA、io_uring 真实 IO 和性能数字都未运行；仓库声称的“0 spill”“0.00000000 误差”等需要在实际 GB10 上按 `audit-sass` 与 `/v1/nll` 自行核验。本机测试结果为 64 项通过、1 项在非 Linux 主机上按 `cfg` 跳过（源码共 65 处 `#[test]`，其中 Engram 的 Linux 端到端用例未在 macOS 执行）。
- **文档与代码漂移**：README 写默认 `--kv-pages 131072` 对应 2.10M token，但 `resident.rs` 的测试显示 1,048,576 token 需要 40,960 页（25.6 token/页），按此 131072 页约为 3.35M token；`crates/wenfeng-engram/csrc/engram_uring.c` 顶部注释仍写“4-queue”，而宏是 `ENGRAM_NQ 8`；`docs/KV_POOL_ANALYSIS.md` 仍描述 `MemAvailable >= 2048` / `SwapUsed <= 512`，当前 `scheduler.rs` 已是 768 MiB 与相对基线 +1024 MiB。模型参数量在仓库 README（552B）与 Hugging Face 模型卡（763B params）口径不同，材料未说明统计口径。
- **安全**：服务源码中未发现鉴权逻辑，launcher 默认 `HTTP_HOST=0.0.0.0`；生产部署应限制绑定、加反向代理鉴权并隔离 Ring4 控制面网络。
- **许可证**：仓库采用 `MITNC-1.0`（MIT + NO CLAUDE），不是 OSI 标准 MIT；商用或再分发前应阅读 `LICENSE` 中“Excluded Party”条款并做法律审核。

## 参考来源

### 相关高星 GitHub 仓库

- [deepseek-ai/Engram](https://github.com/deepseek-ai/Engram)：DeepSeek 官方 Engram 实现与论文入口，可对照本文的“条件记忆按 N-gram 查表”思路，理解为什么大表适合放在主机侧按行读取。
- [vllm-project/vllm](https://github.com/vllm-project/vllm)：PagedAttention、连续批处理与 prefix caching 的代表性实现，适合与 WenFeng 的 `PagedKvPool`、`SlotLease` 和单所有者协调器做对照阅读。
- [axboe/liburing](https://github.com/axboe/liburing)：Linux `io_uring` 的用户态辅助库。WenFeng 直接调用 `io_uring` syscall，但可用它对照 SQ/CQ 队列、提交与完成模型，以及 `O_DIRECT` 固定缓冲区约束。

### 相关深度文章与官方资料

- [DeepSeek-V4.1-Flash-1214 模型卡](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214)：官方模型说明、1M 上下文与提示编码参考资料；本文只把它作为目标模型与格式来源，未复现其推理性能。
- [io_uring_setup(2) man page](https://manpages.ubuntu.com/manpages/noble/man2/io_uring_setup.2.html)：解释 SQ/CQ 共享队列、`IORING_SETUP_IOPOLL`、`O_DIRECT` 与缓冲区注册等底层语义，帮助理解 Engram 为什么需要固定对齐缓冲。
- [NVIDIA DGX Spark 产品页](https://www.nvidia.com/en-us/products/workstations/dgx-spark/)：GB10 Grace Blackwell 与 128GB 统一内存的官方规格说明，可作为本文“单节点 UMA 容量”背景的核对入口。
