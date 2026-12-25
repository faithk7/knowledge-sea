---
slug: oxil-apple-silicon-inference-architecture
title: OXIL 源码导读：单 Worker、三层 KV 与 1M 上下文
summary: 以一次 500K token 的编码会话为主线，拆解 OXIL 如何用单线程 Metal Worker、HotSessionPool、HYPIC 分块拼接与连续批处理，把 Apple Silicon 统一内存组织成可回退的推理状态机。
topics:
- open-source
tags:
- rust
- llm-inference
- kv-cache
- state-machine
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
  - https://github.com/zach0028/oxil
  references: []
  generated_at: 2026-12-25T08:49:36.407Z
---

## 核心结论

OXIL 是一个面向 Apple Silicon 的本地 LLM/VLM 推理服务。它最值得借鉴的地方不是某个单独的 Metal 算子，而是把“谁拥有状态、何时允许复用、失败后回退到哪里”写成了可执行的运行时契约。

- **单写者模型**：Qwen4 主路径里，所有可变 GPU 状态由一个 `oxil-mlx-worker` 线程持有；HTTP 线程只做协议转换、准入等待与事件转发。Universal 路径把同样的职责放进独立的 `oxil-univ-batch` 线程。
- **三层上下文状态**：`HotSessionPool` 保存活跃会话的 KV、GDN 循环状态和可回退检查点；`HypicStore` 保存内容寻址的分块与前缀边界；`NvmeTier` 把块异步写到 NVMe，并在冷启动时只扫描清单重建索引。
- **复用必须可验证**：HYPIC 在编辑后的接缝处执行 64 token 的联合计算，测量 QSA 接缝漂移与 GDN 状态漂移；超过阈值或出现非有限值时，==失败关闭并回退到精确重算==。
- **批处理有明确交接点**：单流 `B=1` 在提交步边界让出，转为连续批处理；并发下降后再降回单流草稿路径。状态交接依赖已提交 token、采样器随机数状态和缓存快照，而不是重新预填充。
- **适用范围很窄**：三层缓存的实现强依赖 Qwen4 的 GDN+QSA 混合结构，漂移阈值也按模型校准；把同一套机制搬到其他模型时，应先替换“可组合状态”的数学前提。

## 背景

### 一次 500K 会话里的三个瓶颈

设想一台 64 GB 统一内存的 Mac 上跑着编码 Agent。会话已经积累到 50 万 token，用户在中段改了一个文件，按 `Esc` 取消当前生成，随后又切到另一个子任务，最后重启服务继续工作。

这时有三个彼此牵制的要求。第一，KV 缓存、GDN 循环状态、模型权重和临时激活共享同一块统一内存，不能假设有独立显存；第二，50 万 token 的冷预填充代价很高，编辑一个中间块不应该让后缀全部重算；第三，多个 Agent 或子代理同时到达时，不能把彼此的会话互相顶掉。

OXIL 的源码规模不小：当前检出的 `c59c61d`（v0.2.11）包含 8 个 workspace crate、367 个 Rust 源文件和约 16 万行 Rust。它同时维护 Qwen4、Mistral 5 和 Universal 三条服务路径，各自由不同模型族与执行后端驱动。

| 路径 | 模型族 | 主要执行面 | 上下文机制 | 本文定位 |
| :-- | :-- | :-- | :-- | :-- |
| Qwen4 | Qwen4-35B-A3B | `oxil-engine` 单 Worker；libmlx 与 Direct Metal 可切换 | HotSession、HYPIC、TQ4、NVMe SSD | 主线，三层缓存最完整 |
| Mistral 5 | NemoChonk 95B-A7B | `serve_mistral5`，纯 Direct Metal 4 | FITQ 权重、M5S1 非前缀缓存、批量调度 | 作为同类实现对照 |
| Universal | Muse Glimmer、Qwen3、Llama、Gemma 等 | `serve_universal`，纯 Direct Metal 4 | `UnivSessionManager`、`UnivBatchWorker`、HotFork | 说明同一套契约的通用化版本 |

本文把镜头对准 Qwen4 路径，因为它同时具备热会话、分块拼接、漂移闸门、SSD 分层和连续批处理；Mistral 5 与 Universal 的独立实现只在说明可迁移性时出现。仓库 README 报告的性能数字（例如 500K 冷恢复约 3.3 秒、约 1M 上下文占用 43.2 GB）是作者自述，本文没有在真机上复测。

DeepWiki 本轮请求返回 HTTP 429，未能作为证据使用；下文所有路径、符号与行为均来自仓库源码、仓库文档和文末列出的外部资料。

## 深入分析

后续四节分别回答四个问题：系统由哪些边界组成、每个边界内部如何工作、一次真实请求如何穿过这些边界、以及哪些约束真正决定了当前实现。每一节都先给图，再沿图中的具名关系解释，并附上可复制的源码片段。

| 分析面 | 要回答的问题 | 对应章节 |
| :-- | :-- | :-- |
| 结构与所有权 | 谁拥有可变状态，哪些组件可以独立失败 | 系统全景、核心组件逐一拆解 |
| 运行链路 | 请求、批处理、取消和回退如何交接 | 核心运行链路 |
| 关键取舍 | 为什么用单写者、零拷贝快照、漂移闸门和前缀合并 | 关键机制与设计取舍 |
| 迁移与边界 | 哪些原则可复用，哪些前提不可省略 | 实践建议与设计启示 |

## 系统全景

### 典型用例：Esc 之后还要继续写

把上面的场景收紧成一个可验证流程：主会话已缓存 50 万 token，用户修改了中段文件并取消生成，Agent 立即用同一前缀重试；与此同时，一个“生成标题”的短请求和一个从共享系统提示词分叉出的子代理到达。

系统需要同时得到四个结果：编辑后的后缀尽量不重算；被取消的会话可以退回编辑前或提示词边界；短请求不挤掉主会话；子代理拿到父会话的前缀但不覆盖父会话。它们分别落在协议接入、调度、热会话、分块存储和 GPU 执行五个边界上。

```mermaid
flowchart TD
  accTitle: OXIL 单 Worker 推理服务的分层组件
  subgraph C[客户端]
    A[编码 Agent]:::entry
  end
  subgraph S[Tokio 接入]
    H[协议适配与 SSE]:::core
  end
  subgraph R[Metal Worker 线程]
    W[调度与批处理]:::core
    G[内存护栏]:::warn
  end
  subgraph K[状态与缓存]
    P[热会话池]:::store
    Y[HYPIC 分块存储]:::store
  end
  subgraph X[GPU 执行]
    B[GPU 执行后端]:::async
  end
  subgraph D[外部存储]
    N[(NVMe 缓存)]:::external
  end
  A -->|HTTP 与 SSE| H
  H -->|请求| W
  W -->|准入| G
  W -->|匹配| P
  W -->|规划| Y
  Y -->|异步落盘| N
  W -->|执行| B
  P -.->|热状态| B
```

这张图的重点是依赖方向，而不是调用次数。协议层不知道 KV 在哪里；Worker 不直接拼装 HTTP；缓存层不执行模型；GPU 后端只接受已经算好的 token 或隐藏状态。`HotSessionPool` 与 `HypicStore` 都归 Worker 所有，因此它们的淘汰、写入和回退可以串行决定。

第二条边界是时间尺度。HTTP 请求在毫秒级到达，GPU 的预填充可能持续数秒，SSD 写入在后台线程完成。把三者放进同一把锁里会让网络或磁盘阻塞推理；把它们拆开后，就必须用事件通道、取消令牌和明确的提交点重新连接。OXIL 的选择是：协议层异步等待，Worker 同步执行，磁盘写入异步完成。

### 组件职责表

| 子系统 | 核心组件 | 调用方 | 输入与输出 | 状态归属 | 源码位置或符号 |
| :-- | :-- | :-- | :-- | :-- | :-- |
| 协议接入 | OpenAI/Anthropic 适配器 | Agent、CLI | JSON 或 SSE 请求 → `GenerationEvent` 流 | 仅请求级取消令牌与事件通道 | `crates/oxil-server/src/openai.rs`、`anthropic.rs`、`sse.rs` |
| 推理运行时 | `InferenceEngine` 与 Worker | HTTP handler | `ChatInferenceRequest` → 增量事件 | `WorkerRuntime` 拥有模型、缓存与 GPU 句柄 | `crates/oxil-engine/src/worker.rs`、`runtime.rs` |
| 推理运行时 | `BatchScheduler` | Worker | 活跃槽、等待队列 → 批处理步 | 活跃槽、等待前缀队列 | `batch_scheduler.rs`、`batch_waiting_prefix.rs` |
| 推理运行时 | `MemoryGuard` 与回收阶梯 | Worker、Engine | 内存足迹 → 压力等级或回收动作 | 无状态策略，配置由启动参数决定 | `memory.rs`、`reclaim.rs` |
| 上下文状态 | `HotSessionPool` | 自适应预填充 | token 序列 → 命中决策与热会话 | 热 KV、GDN 状态、检查点、草稿器状态 | `hot_pool.rs`、`hot_prefill.rs`、`qwen4/hot_snap.rs` |
| 上下文状态 | `HypicStore` 与 `ChunkMatcher` | 预填充 | 分块序列 → 复用计划与块条目 | 块条目、前缀边界、LRU 顺序 | `oxil-kv/src/matcher.rs`、`hypic_store.rs` |
| 上下文状态 | `DriftGuard` 与 `NvmeTier` | 拼接、回收 | 漂移观测或块 → 判定或磁盘文件 | 阈值配置、磁盘 LRU、写预算 | `drift_guard.rs`、`nvme_store.rs` |
| 执行后端 | `MlxBackend` 与 `oxil-metal` | Worker、模型 | token 或隐藏状态 → logits 与 KV | KV 缓冲、TQ4 编码、Metal 资源 | `qwen4/cache.rs`、`ops_qsa_quest.rs`、`oxil-metal/src/univ.rs` |
| 工具链 | CLI、bench、quantize | 用户 | 硬件与模型目录 → 配置、报告、量化产物 | 配置文件、SSD、量化文件 | `oxil-cli/src/main.rs`、`oxil-bench/src/main.rs`、`oxil-server/src/quantize.rs` |

### 为什么按这条线切分

这张表看起来像常规分层，但每一刀都对应一个会真实发生的故障。协议层和执行层合并时，慢 JSON 解码会挡住 GPU；缓存层和模型层合并时，缓存无法在多个请求之间共享，也无法独立淘汰；SSD 写入放进预填充路径时，一次磁盘抖动会放大成一次请求超时。

| 如果合并边界 | 直接后果 |
| :-- | :-- |
| HTTP 处理放进 Worker | 大请求体解析、SSE 背压和取消都要占用推理线程；GPU 空闲时也无法处理健康检查 |
| `HotSessionPool` 放进模型内部 | 模型实例无法在多个请求之间复用同一份前缀；取消和分叉只能靠重新预填充 |
| `HypicStore` 与 Worker 解耦失败 | `ChunkMatcher`、块写入和回收需要跨线程共享，内容寻址的“写入后可见”顺序难以保证 |
| 内存护栏放进模型或后端 | 驱逐策略会被数值实现细节绑架；无法按“先热槽、再检查点、最后 MRU”这种业务顺序回收 |

::principle[把可变状态收口到一个所有者，把跨层协作改写成消息、快照和提交点；边界越少，失败恢复越可证明]

## 核心组件逐一拆解

下面按“协议接入 → 单写者运行时 → 上下文状态 → 执行后端 → 工具链”的顺序拆解。每个组件都先交代它解决什么问题、读取或写入哪类状态，再给出触发条件、源码证据和可以迁移到其他项目的设计约束。

### 子系统 A：协议接入与单写者运行时

这个子系统负责把外部请求变成 Worker 能执行的命令，并把内存压力、并发和取消约束在请求进入 GPU 之前。它包含协议适配器、单 Worker 与连续批处理调度器；三者的共同前提是：GPU 执行不发生在 HTTP 线程上。

#### A.1 HTTP 与 SSE 适配器

读图目标：两种外部协议如何在进入推理之前被归一成同一个请求对象。

```mermaid
flowchart TD
  accTitle: 两种协议如何归一为同一种请求
  A([OpenAI 请求]):::entry --> C[消息与工具归一]:::core
  B([Anthropic 请求]):::entry --> C
  C --> D[构造推理请求]:::core
  D --> E{是否流式}:::warn
  E -->|流式| F[SSE 增量事件]:::ok
  E -->|非流式| G[聚合完整 JSON]:::ok
```

协议适配器的职责很窄：它把 OpenAI 或 Anthropic 的字段映射到 `ChatMessage`、工具定义、采样参数和 `ChatInferenceRequest`，然后调用 `InferenceEngine::submit_chat_async`。它不加载模型，也不持有 KV；`model` 字段为空时沿用已加载模型 ID，不参与路由分发。

```mermaid
sequenceDiagram
  accTitle: 异步提交与流式响应
  participant N0 as "HTTP handler"
  participant N1 as "submit_chat_async"
  participant N2 as "内存准入与媒体预解码"
  participant N3 as "无界命令通道"
  participant N4 as "流式响应"
  participant N5 as "GenerationEvent"
  participant N6 as "客户端断开"
  participant N7 as "SSE 流"
  N0 ->> N1 : 调用
  N1 ->> N2 : 先执行
  N1 ->> N3 : 送入 WorkerJob
  N1 ->> N0 : 交回事件接收端
  N4 ->> N5 : 消费
  N4 ->> N6 : 遇到客户端断开
  N6 ->> N7 : 触发 Drop 取消令牌
```

`submit_chat_async` 是异步的：它先做内存准入与媒体预解码，再把 `WorkerJob` 送入无界命令通道，立即把事件接收端交回 HTTP handler。流式响应随后消费 `GenerationEvent`，遇到客户端断开就由 SSE 流的 `Drop` 取消令牌。

`crates/oxil-server/src/openai.rs` 中的 `chat_completions_handler` 节选，注释为讲解补充：

```rust
let rx = engine
    .submit_chat_async(ChatInferenceRequest {
        id: req_id,
        messages,
        tools,
        reasoning_effort: effort,
        preserve_thinking,
        max_tokens,
        sampling,
        constraint,
        cancel: cancel.clone(), // 交给 Worker 的取消令牌
    })
    .await
    .map_err(ApiError)?;

if req.stream {
    Ok(build_sse_response(rx, cancel, completion_id, created, model_name))
} else {
    collect_json_response(rx, completion_id, created, model_name).await
}
```

这里的 `cancel` 不是装饰字段。HTTP 层克隆它，SSE 流持有另一份；客户端断开时，流被丢弃，令牌触发，Worker 在下一个可检查点停止生成。协议适配器因此不需要知道 GPU 正在执行哪一步，只需要保证“断开”能被传播。

**设计与实践**

- 核心设计：把外部协议和内部事件流分开；请求只带数据与取消令牌，不带执行句柄。
- 必须保持：同一个请求只能由一条事件流消费；响应结束前不得提前释放取消令牌。
- 适用与代价：无界 `mpsc` 通道让 Worker 不被慢客户端阻塞，但慢消费者会积压事件，源码没有在这里提供显式背压上限。
- 更简单的替代：单请求进程或同步 HTTP 调用；代价是并发和流式取消都要重新实现。
- 最小契约：`submit_chat_async` 返回接收端后，所有增量、完成和错误都走同一通道；断开必须触发取消。
- 边界测试：客户端在收到第一个增量后断开，断言 Worker 在下一步前观察到取消，且不会继续提交该请求的 token。

#### A.2 单线程 Worker 与内存护栏

读图目标：谁拥有可变运行时状态，HTTP 线程又通过什么把自己的意图交给它。

```mermaid
classDiagram
  accTitle: 单 Worker 拥有的运行时状态
  class InferenceEngine {
    -tx
    -memory_guard
    +submit_chat_async()
  }
  class WorkerJob {
    +req
    +events_tx
  }
  class WorkerRuntime {
    -backend
    -model
    -store
    -hot_pool
  }
  class MemoryGuard {
    +evaluate()
    +check_admission()
  }
  class Qwen4MoeModel
  class HypicStore
  class HotSessionPool
  class MlxBackend
  InferenceEngine ..> WorkerJob : 入队
  InferenceEngine --> MemoryGuard : 准入
  WorkerRuntime *-- Qwen4MoeModel
  WorkerRuntime *-- HypicStore
  WorkerRuntime *-- HotSessionPool
  WorkerRuntime *-- MlxBackend
  WorkerRuntime --> MemoryGuard : 压力判断
```

`InferenceEngine` 是 HTTP 线程看到的句柄，它只保存发送端、统计计数器和内存护栏。真正的 `WorkerRuntime` 在 `oxil-mlx-worker` 线程中构造并独占：模型、`HypicStore`、`HotSessionPool`、草稿器和 `MlxBackend` 都不跨线程共享。这张类图里只有依赖与所有权，没有把模型内部每个算子都画出来。

这个设计把竞态从“多处加锁”降成了“单线程顺序执行”。代价是 Worker 内任何阻塞操作都会暂停所有流：所以 CPU 侧图片/视频预解码被放到 Tokio 阻塞池，SSD 写入放到后台线程，HTTP 只保留轻量解析和事件转发。

`crates/oxil-engine/src/worker.rs` 中的 `worker_main` 节选，注释已翻译并补充：

```rust
WorkerCmd::Chat(job) => {
    // 已有多路请求在排队时，直接进入批处理调度，避免先做单流投机准备。
    if rt.max_batch_size > 1 && rt.pending_chats.load(Ordering::Acquire) > 1 {
        let mut initial = VecDeque::new();
        initial.push_back(PendingJob {
            job,
            inflight_guard,
            pending_guard,
        });
        run_batch_until_drained(&mut rt, &mut cmd_rx, Vec::new(), initial);
        continue;
    }
    drop(pending_guard);
    let active_guard = ActiveGuard::acquire(Arc::clone(&rt.active_requests));
    match run_single_turn(&mut rt, job, inflight_guard, active_guard) {
        Ok(SingleTurnResult::Completed) => {}
        Ok(SingleTurnResult::Promoted(slot)) => {
            run_batch_until_drained(&mut rt, &mut cmd_rx, vec![*slot], VecDeque::new());
        }
        Err((err, job, inflight_guard, active_guard, turn_had_media)) => {
            finish_turn_housekeeping(&mut rt, turn_had_media, false);
            drop(active_guard);
            drop(inflight_guard);
            let _ = job.events_tx.send(GenerationEvent::Error(err));
        }
    }
}
```

这段代码说明 Worker 不是“执行一条命令就退出”，而是一个长期循环：单流、批处理、回收命令都在同一个线程里串行处理。内存护栏在请求进入队列前做一次判断；`Soft` 会标记待回收，`Hard` 在已有在途请求时直接拒绝，在 Worker 空闲时则发送 `WorkerCmd::Reclaim` 并最多等待 500 毫秒。

**设计与实践**

- 核心设计：`WorkerRuntime` 独占 GPU 状态；外部只通过命令和事件交互。
- 必须保持：只有 Worker 线程可以修改 KV、热会话和模型草稿器状态；`MemoryGuard` 只做策略判断，不自己释放资源。
- 适用与代价：单写者消除了锁竞争，但一个长预填充会推迟其他流的解码；调度器必须用 prefill budget 和让出点弥补这一点。
- 更简单的替代：每请求一个进程；实现简单但模型权重无法共享，内存占用随并发线性增长。
- 最小契约：准入发生在入队前；`Hard` 拒绝不留下半初始化状态；`Soft` 允许请求进入，但必须先安排回收。
- 边界测试：构造 90% 软压力与 96% 硬压力，断言软压力请求被接纳且标记回收，硬压力请求返回带 `Retry-After` 的 503。

#### A.3 连续批处理调度器

读图目标：一个流从排队到完成会经历哪些状态，以及哪些状态转换必须等 GPU 提交。

```mermaid
stateDiagram-v2
  accTitle: 批处理槽位的生命周期
  [*] --> 排队中
  排队中 --> 预填充: 获得槽位
  预填充 --> 解码中: 首个 token
  解码中 --> 批处理中: 第二路到达
  批处理中 --> 解码中: 并发回落
  解码中 --> 已完成: 终止条件
  解码中 --> 已取消: 客户端断开
  解码中 --> 已失败: 执行错误
  预填充 --> 已取消: 取消
  预填充 --> 已失败: 执行错误
  已完成 --> [*]
  已取消 --> [*]
  已失败 --> [*]
```

| 状态 | 进入条件 | 系统动作 | 可执行操作 |
| :-- | :-- | :-- | :-- |
| 排队中 | 通过准入但未获得槽位 | 等待 `pending` 队列被调度 | 取消、超时、降低并发 |
| 预填充 | 取得空闲槽位并开始处理 prompt | 按 tick 预算推进 chunked prefill | 中途取消、在 chunk 边界让出 |
| 解码中 | 至少产出一个 token | 单流可走 DFlash2/MTP，等待第二路 | 继续解码、被提升为批处理 |
| 批处理中 | 两路以上共享批步 | 锁步 forward，逐行采样与检查取消 | 某路完成、取消或降级 |
| 已完成 | 命中 EOS、停止串或长度上限 | 发送 `Finished`、做 turn housekeeping | 无 |
| 已取消 | 客户端断开或上游取消 | 回滚到已提交边界，释放活跃槽 | 可重新提交 |
| 已失败 | 模型、后端或内存错误 | 向该请求发送 `Error`，清理活跃槽 | 修复后重试 |

调度器的核心轮询在 `run_batch_until_drained` 中：先排空新命令和取消请求，再决定是否从单流降级为 DFlash2；随后按 `choose_prefill_tick_budget` 选预算（空闲 2048 token、正常 1024、紧内存 512），在预算内推进预填充；最后才走一次批解码。这个顺序让冷预填充不会无限占用一个 tick。

`crates/oxil-engine/src/batch_scheduler.rs` 中的 `run_batch_until_drained` 节选，注释已翻译并补充：

```rust
while !active.is_empty()
    || prefilling.is_some()
    || !pending.is_empty()
    || !waiting_prefix.is_empty()
{
    drain_incoming_cmds(rt, cmd_rx, &mut pending);
    prune_cancelled(rt, &mut pending, &mut waiting_prefix, &mut prefilling, &mut producer, &mut active);
    if active.len() == 1
        && prefilling.is_none()
        && pending.is_empty()
        && waiting_prefix.is_empty()
        && rt.pending_chats.load(Ordering::Acquire) == 0
        && can_demote_to_dflash(rt, &active[0])
    {
        Qwen4MoeModel::clear_direct_batch_residency();
        if let Some(repromoted) = run_demoted_dflash_slot(rt, active.remove(0)) {
            active.push(repromoted);
        }
        continue;
    }

    let mut prefill_budget = choose_prefill_tick_budget(rt, active.is_empty());
    while prefill_budget > 0 {
        // 在预算内推进预填充；预算耗尽后落到批解码，保证已活跃流不会被饿死。
        // ...
    }
}
```

调度器不按“请求到达顺序”整段执行，而是按“可中断的 tick”推进。预填充状态在 tick 边界之间推进，批处理会在每一轮顶部检查取消；一旦进入批解码，每个流都必须已经拥有完整的槽位缓存和采样器状态。这样做的代价是调度代码更复杂，换来的是多路 Agent 不会因为一个大 prefill 长时间无响应。

**设计与实践**

- 核心设计：把预填充与解码拆成可中断 tick；用 `ActiveSlot` 保存每个流的完整提交状态。
- 必须保持：任何状态转换只能发生在已提交 token 的边界；取消和降级都不能丢 token 或重复提交。
- 适用与代价：连续批处理提高多路吞吐，但需要为每路预留独立 KV、GDN 与采样器状态；内存不足时必须先拒绝而不是硬塞。
- 更简单的替代：串行服务（仓库早期文档明确提到过单序列限制）；实现简单，代价是并行 Agent 场景退化。
- 最小契约：提升/降级时传递 `committed_tokens`、下一个输入 token、采样器 RNG 状态和 KV/GDN 缓存。
- 边界测试：单流生成中途提交第二路，断言两路输出与各自单独运行一致；并发降回一路后，断言后续 token 与连续单流一致。

**子系统 A 的设计与实践**

- 分工：HTTP 只处理协议与事件；`InferenceEngine` 只做准入与命令投递；Worker 串行拥有状态；调度器只管理 tick 与槽位。
- 共同保证：任何进入 GPU 的工作都已经过准入，任何离开 GPU 的状态都绑定到一个明确的请求代际。
- 关键取舍：用单写者换取可证明的顺序，用 tick 预算换取多流公平，用异步磁盘/媒体线程换取 Worker 不被 I/O 阻塞。
- 可迁移实践：为每个跨线程交接点定义“所有权转移 + 提交边界 + 失败回执”三件事；最小实现可以用单线程事件循环、每请求槽位和取消检查点完成。
- 更简单替代：单请求进程加单槽缓存；牺牲共享并发，但可以保留同样的取消与准入契约。
- 最小契约：状态写入只发生在 Worker；所有请求先过准入；每个请求都有可观察的取消结果。
- 验证方法：先测单流取消，再测两流提升，最后测硬压力下拒绝；每条测试都要求不丢 token、不重复写入。

### 子系统 B：热会话与分层上下文

这个子系统回答“上一次请求留下的状态，下一次请求能不能用、用到哪一段、用错了怎么办”。热会话池处理最近几分钟内的活跃会话，HYPIC 处理可跨会话、可跨重启的内容块；两者共享同一套内容寻址思路，但生命周期完全不同。

#### B.1 热会话池

读图目标：一个新提示词进入时，如何在不复制 KV 的前提下选择继续、回退、分叉或旁路。

```mermaid
flowchart TD
  accTitle: 热会话池的路由判定
  A([新提示词]):::entry --> B{完整匹配热槽}:::core
  B -->|是| C[HotLive]:::ok
  B -->|否| D{命中检查点}:::core
  D -->|是| E[HotRewind]:::warn
  D -->|否| F{短请求旁路}:::warn
  F -->|是| G[ParkedSide]:::warn
  F -->|否| H[Miss 新槽或分叉]:::entry
```

`HotSessionPool` 保存最多四个活跃槽；64 GB 机器默认四槽、总预算约为物理内存的 10%（约 6.4 GiB）、每槽四个检查点。每个槽记录 `live_tokens`、`Qwen4Cache`、MTP/DFlash2 草稿状态和一组 `HotCheckpoint`。`live_tokens` 是唯一判断前缀匹配的凭据，KV 和 GDN 状态只是它的附属物。

```mermaid
flowchart TD
  accTitle: 热会话池的固定判定顺序
  N0["新提示词"]
  N1["最长热槽匹配"]
  N2["HotLive"]
  N3["最近检查点"]
  N4["HotRewind"]
  N5["ParkedSide"]
  N6["Miss"]
  N7["外层"]
  N0 -->|"先找完整包含的热槽"| N1
  N1 -->|"命中得到HotLive"| N2
  N1 -->|"未命中"| N3
  N3 -->|"能回退得到HotRewind"| N4
  N3 -->|"不行且短请求有长会话"| N5
  N3 -->|"都不满足"| N6
  N6 -->|"决定新开槽或复用SSD前缀或分叉"| N7
```

判定顺序是固定的：先找“新提示词完整包含某个热槽”的最长匹配，得到 `HotLive`；再找能回退到的最近检查点，得到 `HotRewind`；如果都不行但新请求很短、已有长会话，则走 `ParkedSide`；最后才是 `Miss`，由外层决定新开槽、复用 SSD 前缀还是做分叉。

| 判定 | 触发条件 | 结果 | 关键约束 |
| :-- | :-- | :-- | :-- |
| `HotLive` | `prompt` 以某个 `live_tokens` 为严格前缀，且长度更长 | 直接续写，不重算前缀 | 必须是最长匹配，同长取 MRU |
| `HotRewind` | 命中某个 checkpoint，且丢弃量可接受 | 恢复快照后只算增量 | checkpoint 必须位于已提交 token 边界 |
| `ParkedSide` | 新请求 ≤ 2048 token 且已有 ≥ 2048 token 的会话 | 不覆写主会话，短请求单独处理 | 只保护长会话，不保证短请求一定快捷 |
| `Miss` 的分叉分支 | 丢弃量 > 4096，SSD 有共享前缀，且有可用槽 | 分配新槽，父子各自保留 | 无空槽时退化为原地 rewind |
| `Cold` | 以上都不满足 | 走完整预填充或 HYPIC 拼接 | 必须考虑 SSD 中更长的前缀 |

```mermaid
flowchart TD
  accTitle: 零拷贝回退为何成本低
  N0["HotSession"]
  N1["HotSessionSnapshot"]
  N2["GDN 卷积/循环状态"]
  N3["注意力元数据"]
  N4["QSA KV"]
  N5["回退状态"]
  N6["后续 token"]
  N0 -->|"生成快照"| N1
  N1 -->|"只复制"| N2
  N1 -->|"只复制"| N3
  N1 -->|"不复制大块 KV 缓冲"| N4
  N4 -->|"重置 offset"| N5
  N4 -->|"重置 raw_index_tail"| N5
  N4 -->|"重置 pooled 计数"| N5
  N6 -->|"覆盖旧位置"| N4
```

`HotSession` 的“零拷贝”不是说 KV 不存在，而是 `HotSessionSnapshot` 不复制大块 KV 缓冲，只复制 GDN 的卷积/循环状态和注意力元数据（约 62–72 MiB）。QSA 的 KV 通过重置 `offset`、`raw_index_tail` 和 pooled 计数回退，后续 token 覆盖旧位置。这个设计让回退成本从“复制几十 GiB KV”降到“复制少量循环状态 + 改几个计数器”。

`crates/oxil-engine/src/hot_pool.rs` 中的 `decide_pool_match` 节选，省略了 `best_rewind` 的计算，注释已翻译并补充：

```rust
// 1. 先找完整的 HotLive 续写：要求新提示严格更长，且匹配到 live_tokens 末尾。
let mut best_live: Option<(usize, usize)> = None;
for (idx, s) in slots.iter().enumerate() {
    if incoming_len > s.live_len && s.lcp == s.live_len
        && best_live.is_none_or(|(_, best_len)| s.live_len >= best_len)
    {
        best_live = Some((idx, s.live_len));
    }
}
if let Some((slot_idx, _)) = best_live {
    return PoolDecision::HotLive { slot_idx };
}

// 2. 再找最近的检查点。SSD 已有更长前缀时，不为了原地回退而丢掉 SSD 命中。
if let Some((slot_idx, cp_idx, matched, rewind, lcp)) = best_rewind {
    if ssd_prefix_tokens > matched.saturating_add(1_024) {
        return PoolDecision::Miss { diverged_at: Some(lcp), parked_side: false, reason: "ssd_longer" };
    }
    // 3. 子代理分叉保护：丢弃超过 4K token 且有空槽时，不覆写父会话。
    if rewind > MAX_INPLACE_REWIND_FOR_FORK
        && ssd_prefix_tokens.saturating_add(256) >= matched
        && (slots.len() < max_slots || slot_idx > 0)
    {
        return PoolDecision::Miss { diverged_at: Some(lcp), parked_side: false, reason: "fork_new_slot" };
    }
    return PoolDecision::HotRewind { slot_idx, cp_idx, diverged_at: lcp };
}
```

这里有两条容易被忽略的边界。第一，`ssd_longer` 优先级高于原地回退：如果 SSD 里存着更长的共享前缀，重走 SSD 可能比在热槽里丢弃几万 token 更划算。第二，分叉保护只在有空槽时生效；单槽机器（24 GB）没有第二个槽，只能退化为原地 `HotRewind`，这是内存约束下的明确降级，不是缺陷。

**设计与实践**

- 核心设计：用 token 序列作为唯一路由键；KV/GDN 快照是附属状态，不可独立存在。
- 必须保持：检查点只在已提交边界创建；分叉不能共享可变槽；旁路请求不能被当作新的主会话提交。
- 适用与代价：热槽把多轮 Agent 的续写成本压到增量；代价是常驻内存，64 GB 默认只保留 4 个槽和约 6.4 GiB 预算。
- 更简单的替代：单槽 LRU 或无热缓存；实现简单，但两个并发 Agent 会反复互相驱逐。
- 最小契约：路由必须决策出“保留哪个旧槽、丢弃多少 token、是否分配新槽”；丢弃的 token 必须能从检查点或 SSD 恢复。
- 边界测试：构造父会话 58,787 token、子代理 19,713 token，断言分叉走 `fork_new_slot` 而不是 `HotRewind`；把 `max_slots` 改为 1，断言降级为原地回退。

#### B.2 HYPIC 分块存储与质量闸门

读图目标：中段编辑后，一段内容块如何被判定为“可复用”“需要接缝”或“必须重算”。

```mermaid
flowchart TD
  accTitle: HYPIC 分块复用计划的生成
  A([分块提示词]):::entry --> B{前缀链命中}:::core
  B -->|是| C[精确前缀]:::ok
  B -->|否| D{内容块已缓存}:::core
  D -->|否| E[完整预填充]:::danger
  D -->|是| F{接缝未耗尽}:::warn
  F -->|是| G[接缝后拼接]:::warn
  F -->|否| H[仿射拼接]:::core
```

`ChunkMatcher` 接收已按语义块切分的提示词，为每块计算内容哈希和累积前缀链哈希。完整前缀命中可以零计算恢复；前缀链断裂后，先执行一段 64 token 的 `seam` 校准，再对后续已缓存块做仿射拼接；没有缓存的内容块直接 `FullPrefill`。如果命中前缀但缺少 GDN 边界快照，计划会标成 `TailReplaySuffix`；不过当前执行循环把它与精确前缀块一样送进实时计算，并没有走零重算分支。

| 模式 | 触发条件 | 计算动作 | 回退 |
| :-- | :-- | :-- | :-- |
| `ExactPrefixBoundary` | 累积前缀链与块哈希都命中 | 恢复边界快照，零重算 | 若快照失效则退回重算 |
| `TailReplaySuffix` | 命中前缀但终端块没有 GDN 快照 | 计划标记尾部重放，执行循环仍走实时计算 | 不把它当作零重算；缺少快照时仍要付计算成本 |
| `SeamThenCompose` | 前缀断裂，后续内容块已缓存 | 联合计算编辑块与 64 token 接缝，验证后拼接 | `DriftGuard` 拒绝时精确重算 |
| `AffineComposeOnly` | 接缝已建立，后续块已缓存 | 用 `S_end = S_in @ M + U` 合成 GDN 状态并平移 Pre-RoPE 键 | 缺算子则完整预填充 |
| `FullPrefill` | 内容块未见或块太短 | 正常前向 | 无 |

`crates/oxil-kv/src/matcher.rs` 中的 `ChunkMatcher::plan` 节选，省略了 `TailReplaySuffix` 的赋值分支，注释已翻译并补充：

```rust
for (idx, (&chunk, &(content_hash, chain_hash))) in
    chunks.iter().zip(hashes.iter()).enumerate()
{
    let mode = if !prefix_broken && let Some(entry) = self.prefix_chains.get(&chain_hash) {
        matched_prefix_tokens += chunk.len();
        last_prefix_had_snapshot = entry.has_gdn_snapshot;
        ChunkReuseMode::ExactPrefixBoundary
    } else {
        if !prefix_broken {
            prefix_broken = true;
            seam_remaining = self.config.seam_tokens; // 默认 64 token
        }
        if !self.known_chunks.contains(&content_hash) {
            seam_remaining = self.config.seam_tokens;
            ChunkReuseMode::FullPrefill
        } else if seam_remaining > 0 {
            if chunk.len() > seam_remaining {
                let seam = seam_remaining;
                seam_remaining = 0;
                ChunkReuseMode::SeamThenCompose { seam_tokens: seam }
            } else {
                ChunkReuseMode::FullPrefill
            }
        } else {
            ChunkReuseMode::AffineComposeOnly
        }
    };
    plan.push(PlannedChunk { hash: content_hash, chain_hash, prompt_offset, token_len: chunk.len(), mode });
    prompt_offset += chunk.len();
}
```

```mermaid
flowchart TD
  accTitle: 接缝漂移如何决定是否提交
  N0["编辑块与接缝"]
  N1["DriftObservation"]
  N2["DriftGuard"]
  N3["Accept"]
  N4["stitch_chunk_range"]
  N5["精确重算"]
  N0 -->|"联合计算编辑块与接缝"| N1
  N1 -->|"交给"| N2
  N2 -->|"判定"| N3
  N3 -->|"收集仿射块并调用"| N4
  N2 -->|"判定为非 Accept 时"| N5
```

计划只是“打算怎么做”，真正决定是否提交的是接缝处的漂移观测。`execute_seam_and_stitch` 先联合计算编辑块与接缝，得到 `DriftObservation`，交给 `DriftGuard`；只有 `Accept` 才收集后续仿射块并调用 `stitch_chunk_range`，否则从接缝尾部开始精确重算所有剩余块。

```mermaid
sequenceDiagram
  accTitle: HYPIC 拼接失败时的精确回退
  participant W as Worker
  participant M as Qwen4 模型
  participant H as HYPIC 存储
  participant D as 漂移闸门
  participant G as GPU 后端
  W->>M: 执行编辑块与接缝
  M->>G: 前向接缝
  G-->>M: 隐藏状态与漂移探针
  M->>D: 评估漂移观测
  alt 阈值内
    D-->>M: 接受
    M->>H: 取后续仿射块
    M->>G: 拼接后缀状态
    G-->>M: 拼接后的隐藏状态
  else 超阈值或非有限
    D-->>M: 回退
    M->>G: 精确重算后缀
    G-->>M: 精确结果
  end
  M-->>W: 返回 logits 与拼接报告
```

图中最重要的不是两条计算路径，而是 `DriftGuard` 的位置：它在“已经算出接缝探针、尚未提交后缀”之间，而不是事后审计。阈值默认是早层 QSA 接缝相对 L2 漂移不超过 0.12、平均 GDN 状态漂移不超过 0.25；==任一指标超阈值或为非有限值都必须回退==。

::warning[阈值按 Qwen4 校准，换模型或换量化档位时必须重新标定]

`crates/oxil-models/src/qwen4/hypic.rs` 中的 `execute_seam_and_stitch` 节选，注释已翻译并补充：

```rust
let (hidden, obs) = self.run_coalesced_seam(ctx.backend, live_tokens, seam_tokens, seam_entry, ctx.cache)?;
record_drift(ctx.report, &obs);

if matches!(ctx.store.drift_guard().evaluate(&obs), DriftVerdict::Accept) {
    let (mut batch, next_idx, added) = collect_affine_run(ctx.plan, seam_chunk_idx + 1, ctx.store);
    batch.insert(0, (seam_entry, Some(seam_tokens)));
    self.stitch_chunk_range(ctx.backend, ctx.cache, &batch)?;
    ctx.report.stitched_tokens += (seam_entry.token_len - seam_tokens) + added;
    Ok(SeamOutcome::Stitched { hidden, next_idx })
} else {
    // 漂移过大时不提交任何拼接状态，沿接缝尾部开始完整重算。
    ctx.report.fallback_triggered = true;
    let rem_first = &ctx.chunks[seam_chunk_idx][seam_tokens..];
    // ... 对 rem_first 与后续块逐个 run_live_and_count ...
    Ok(SeamOutcome::ExactFallback { hidden })
}
```

**设计与实践**

- 核心设计：内容寻址块与前缀链解耦；可拼接块必须带 GDN 仿射算子；接缝既是校准窗口也是安全检查点。
- 必须保持：拼接前必须通过漂移阈值；不满足时不得写入任何“已复用”状态，后续计算从接缝尾部重新开始。
- 适用与代价：适合线性注意力与全注意力混合的模型；纯 Softmax 模型没有 GDN 状态可合成，收益会小很多。
- 更简单的替代：只做前缀缓存，遇到中段编辑就重算全部后缀；实现简单，但长会话编辑成本高。
- 最小契约：块哈希只依赖 token 与模型；漂移检查失败必须能回退到精确路径；接缝长度必须覆盖卷积与状态混合的局部感受野。
- 边界测试：给 `DriftGuard` 输入 `seam_kv_drift_early = 0.15` 或 `NaN`，断言返回 `FallbackToExact`，并断言拼接计数器不增加。

#### B.3 NVMe 分层与写入预算

读图目标：一个 HYPIC 块何时进入 SSD，冷启动时又如何恢复成可查询的索引。

```mermaid
flowchart TD
  accTitle: HYPIC 块的落盘与恢复
  A([记录块]):::entry --> B[(内存 LRU)]:::store
  B -->|容量压力| C{写策略}:::core
  C -->|淘汰时| D[后台写线程]:::async
  C -->|直写| D
  D --> E[原子数据与清单]:::store
  E --> F[(NVMe 缓存)]:::external
  F -->|冷启动| G[只读清单重建索引]:::ok
```

`HypicStore` 可以在纯内存模式或带 `NvmeTier` 的分层模式运行。默认写策略是 `Eviction`：块先在内存里，只有被淘汰时才写盘；同时受两个门槛约束——请求至少 16,384 token，单块至少 2,048 token。这样可以避免把短标题调用或微小尾部块写进 SSD，减少写放大。

`crates/oxil-kv/src/write_budget.rs` 中的 `SsdWriteConfig` 与默认值节选，注释为讲解补充：

```rust
pub struct SsdWriteConfig {
    pub policy: SsdWritePolicy,      // 默认 Eviction：只在内存淘汰时写
    pub min_prompt_tokens: usize,    // 默认 16384：短请求不落盘
    pub min_chunk_tokens: usize,     // 默认 2048：小块不落盘
}

impl Default for SsdWriteConfig {
    fn default() -> Self {
        Self {
            policy: SsdWritePolicy::Eviction,
            min_prompt_tokens: 16_384,
            min_chunk_tokens: 2_048,
        }
    }
}
```

```mermaid
flowchart TD
  accTitle: 退役内存块如何避免幽灵前缀
  N0["retire_chunk"]
  N1["SSD 写入检查"]
  N2["内存块"]
  N3["ChunkMatcher"]
  N4["幽灵前缀"]
  N0 -->|"先检查是否欠写入"| N1
  N1 -->|"已写入则丢弃"| N2
  N1 -->|"未写成功则注销"| N3
  N3 -->|"注销以避免"| N4
```

落盘不是只有“写文件”一步。后台线程先生成 `.safetensors` 数据和 Blake3 摘要，再原子替换清单文件；冷启动只扫描清单，不把张量读回内存。`retire_chunk` 在丢弃内存块之前，会先检查它是否欠 SSD 一次写入；如果没写成功，就会把它从 `ChunkMatcher` 注销，避免出现“索引命中但数据不存在”的幽灵前缀。

**设计与实践**

- 核心设计：内容寻址 + 原子清单 + 后台写线程；内存只保留近期块，SSD 只保留可验证块。
- 必须保持：索引中出现的块必须能在内存或磁盘取到；写入失败或超预算时必须撤销索引。
- 适用与代价：适合本地 NVMe 和长会话；代价是磁盘容量与写寿命，源码用 24 小时滚动写预算限制突发写入。
- 更简单的替代：关闭 SSD，只保留内存块；内存更可控，但重启后所有前缀都要重算。
- 最小契约：块文件名由内容哈希确定；清单记录摘要与长度；加载块时校验摘要（冷启动扫描清单本身不校验张量数据）。
- 边界测试：以 `16,383` token 的请求和 `20` token 的块写入，断言磁盘字节数为 0 且没有幽灵命中；把请求提高到 `20,000` 并触发淘汰，断言块与边界都可从清单恢复。

**子系统 B 的设计与实践**

- 分工：`HotSessionPool` 负责秒级活跃会话，`HypicStore` 负责跨会话/跨重启的内容块，`NvmeTier` 负责持久化与容量边界。
- 共同保证：所有复用都从 token 序列和内容哈希出发；所有拼接或回退都以“能否恢复出与精确计算一致的状态”为提交条件。
- 关键取舍：热会话用少量内存换低延迟，HYPIC 用额外校验换中段编辑收益，SSD 用异步写入换冷启动恢复；三者都不允许牺牲精确性。
- 可迁移实践：把缓存拆成“热点快照”“内容块”“持久层”三层，并为每层定义明确的失效与回退语义；最小实现可以先只做内容哈希 + 精确回退。
- 更简单替代：只保留热槽或只保留内容块，不做跨层组合；实现简单，仍能覆盖一部分重复前缀。
- 最小契约：复用键必须由 token 或内容哈希决定；任何拼接失败都能回到精确计算。
- 验证方法：分别测试热槽分叉、漂移回退和冷启动索引重建，再组合成一条“取消后改编辑再重启”的端到端链路。

### 子系统 C：执行后端、投机解码与工具链

这个子系统负责“把状态变成计算”，以及“把模型与硬件匹配起来”。它包含执行后端、草稿器切换策略和最小可复现的工具链；三者都不决定会话该怎么回退，但会决定同一个回退策略能否在真实硬件上跑得动。

#### C.1 执行后端、TQ4 与 Quest 稀疏注意力

读图目标：模型缓存里哪些对象持有可变状态，稀疏注意力又从哪个后端入口选择块。

```mermaid
classDiagram
  accTitle: Qwen4 缓存类型与稀疏注意力依赖
  class Qwen4Cache {
    +layers
    +kv_nbytes()
  }
  class LayerCache {
    <<enumeration>>
    Gdn
    Attention
  }
  class GdnLayerCache {
    +conv_state
    +recurrent_state
  }
  class AttentionLayerCache {
    +offset
    +k_tq4
    +quest_bounds
  }
  class Tq4Tensor {
    +codes
    +scales
  }
  class MlxBackend {
    +qsa_select_topk_quest()
  }
  Qwen4Cache *-- LayerCache : 持有
  LayerCache *-- GdnLayerCache : Gdn 变体
  LayerCache *-- AttentionLayerCache : Attention 变体
  AttentionLayerCache *-- Tq4Tensor : TQ4 缓冲
  AttentionLayerCache ..> MlxBackend : Quest 选择
```

Qwen4 的 40 层里，30 层是 GDN 线性注意力，10 层是 QSA 全注意力。`GdnLayerCache` 保存卷积尾帧和循环状态；`AttentionLayerCache` 保存 KV、QSA 索引池和 `Quest` 超页边界。`Qwen4Cache` 只是这两类层的有序容器，所有“状态如何变化”的逻辑都在层内和模型前向里。

```mermaid
flowchart TD
  accTitle: Quest 如何先选超页再选精确块
  N0["查询"]
  N1["页内 (k_min, k_max)"]
  N2["分数上界"]
  N3["超页"]
  N4["精确块"]
  N0 -->|"参与计算"| N1
  N1 -->|"计算查询相关上界"| N2
  N2 -->|"先选超页"| N3
  N3 -->|"页内选精确块"| N4
```

`TurboQuant4` 把 KV 压到 4.25 bit/维，约为 BF16 的 1/3.765；`HotSessionPool` 估算 TQ4 每 token 约 6,400 字节，而 BF16 约 22,528 字节。注意，压缩只改变存储，不改变“稀疏选择必须保持可接受上界”的要求：`Quest` 用页内 `(k_min, k_max)` 计算查询相关的分数上界，先选超页，再在页内选精确块。

| 上下文规模 | 池化块数 | `Quest` 策略 | 说明 |
| :-- | :-- | :-- | :-- |
| 不超过 40,960 token | 不超过 10,240 | 1 级精确 top-K | 代码注释标明此区间 `KL = 0.0` |
| 40,960 到 131,072 | 10,240 到 32,768 | 2 级，Stage-1 选 512 个超页 | 每超页 16 块、每块 4 token |
| 131,072 到 1,048,576 | 32,768 到 262,144 | 2 级，Stage-1 选 1,024 个超页 | 超页保留量随上下文加宽 |
| 代码上限 | 524,288 | 2 级 | 对应 2,097,152 token，超过模型声明窗口 |

`crates/oxil-models/src/qwen4/qsa_indexer.rs` 中的 `QsaIndexer::select_sparse_blocks` 节选，注释已翻译并补充：

```rust
let max_blocks = cache.pooled_blocks;
let force_exact = cache.qsa_quest_pages_override == Some(0);
let (page_topk, direct_limit) = match cache.qsa_quest_pages_override {
    Some(k) if k > 0 => (k, k.saturating_mul(QUEST_PAGE_BLOCKS)),
    _ if max_blocks <= QUEST_MID_BLOCKS_LIMIT => (QUEST_MID_PAGE_TOPK, QUEST_EXACT_DIRECT_LIMIT),
    _ => (QUEST_LARGE_PAGE_TOPK, QUEST_MID_BLOCKS_LIMIT),
};

if force_exact || max_blocks <= direct_limit {
    // 仍然直接计算精确 top-K，不经过超页近似。
    let top_blocks = backend.qsa_select_topk_blocks(
        q_rot, pooled_buf, to_i32(max_blocks)?, to_i32(cache.offset)?,
        to_i32(self.compress_ratio)?, to_i32(self.block_topk)?,
    )?;
    return Ok(QsaSelection::TopBlocks(top_blocks));
}

update_quest_pages(backend, cache)?;
let pooled_buf = cache
    .pooled_index_keys
    .as_ref()
    .ok_or_else(|| ModelError::InvalidShape("missing pooled QSA buffer".into()))?;
let bounds = cache
    .quest_bounds
    .as_ref()
    .ok_or_else(|| ModelError::InvalidShape("missing Quest bounds buffer".into()))?;
let top_blocks = backend.qsa_select_topk_quest(
    q_rot, pooled_buf, bounds,
    QsaQuestSelectParams {
        valid_blocks: to_i32(max_blocks)?,
        valid_pages: to_i32(cache.quest_pages)?,
        past_len: to_i32(cache.offset)?,
        compress_ratio: to_i32(self.compress_ratio)?,
        block_topk: to_i32(self.block_topk)?,
        page_blocks: to_i32(QUEST_PAGE_BLOCKS)?,
        page_topk: to_i32(page_topk)?,
    },
)?;
```

```mermaid
flowchart TD
  accTitle: 运行时如何选择注意力缓存字段
  N0["KvQuantMode"]
  N1["TQ4 分支"]
  N2["k_tq4/v_tq4"]
  N3["BF16 分支"]
  N4["keys/values"]
  N0 -->|"选择 TQ4"| N1
  N1 -->|"读取"| N2
  N0 -->|"选择 BF16"| N3
  N3 -->|"读取"| N4
```

`KvQuantMode` 与 `AttentionLayerCache` 的关系由运行时分支约束，而不是类型系统：选择 TQ4 时，注意力路径读取 `k_tq4`/`v_tq4`；选择 BF16 时读取 `keys`/`values`。缓存结构不阻止错误组合，正确性依赖分支覆盖和测试。`Quest` 的“上界是否可接受”也由内核实现与测试保证——`oxil-kv/src/quest.rs` 的测试会逐 key 验证 `bound >= dot`，并检查植入的最高分 key 所在页能被选中。

**设计与实践**

- 核心设计：KV 压缩、稀疏选择与缓存淘汰分层；压缩只改变字节布局，稀疏只改变读取集合。
- 必须保持：任何稀疏选择都不得漏掉比当前阈值更高的候选；TQ4 与 BF16 必须共享同一套提交/回退语义。
- 适用与代价：TQ4 和 Quest 让 1M 上下文能放进 64 GB，但增加了内核分支、对齐要求和标定工作；小上下文（≤ 40K）仍走精确路径。
- 更简单的替代：全程 BF16 + 稠密注意力；实现简单，但内存和带宽会先撞墙。
- 最小契约：KV 缓冲按 token 追加；回退只需重置 offset 与索引计数；稀疏选择结果必须有序且可复现。
- 边界测试：随机生成 key 与 query，断言每个 page 的 `score_page` 不小于页内真实最大点积，且植入的高分 key 所在页进入 top-K。

#### C.2 投机解码与自适应草稿器

读图目标：DFlash2 与 MTP 两个草稿器在什么条件下互相切换，以及为什么切换不依赖墙上时间。

```mermaid
stateDiagram-v2
  accTitle: 双草稿器在 DFlash2 与 MTP 之间切换
  [*] --> DFlash2
  DFlash2 --> MTP: 接受长度过低
  DFlash2 --> MTP: 进入工具调用
  MTP --> DFlash2: 重探针
  MTP --> DFlash2: 思考结束
  MTP --> DFlash2: 进入代码块
```

| 状态 | 进入条件 | 决策依据 | 退出或重探 |
| :-- | :-- | :-- | :-- |
| `DFlash2` | 初始状态，或进入长代码块/思考结束 | 统计一个窗口内的平均接受 token 数，与 MTP 的指数移动平均对比 | 低于阈值、进入工具调用时切到 MTP |
| `MTP` | 工具调用、低接受长度后的回退 | 每步接受 1 个目标 token 的期望成本更低，用于短工具头和低可预测文本 | 经过 12/24/48 步重探，或遇到思考结束/代码块开启时切回 DFlash2 |

Qwen4 的 DFlash2 配置默认 `block_size = 8`，即 1 个 anchor 加 7 个候选；`DFlash2DraftModel` 按配置的 `target_layer_ids` 抽取隐藏状态，Qwen4 默认配置为 5 个目标层。MTP 走自回归的 `k = 1` 验证。两者都依赖目标模型做最终校验：greedy 比对目标 argmax，随机采样使用 Leviathan 拒绝采样，因此草稿器只影响速度，不应改变输出分布。

关键设计是切换策略不使用实际耗时。`observe_dflash` 的 `_step_secs` 参数被显式忽略，策略只用 token 流上下文、窗口长度、平均接受长度和硬件先验的 step-cost ratio。这样，==同一批次中的切换只由 token 流决定==，不受某个 rank 的瞬时负载影响。

::success[用同一条 token 流分别传入不同步耗时，切换序列应完全一致]

`crates/oxil-models/src/qwen4/adaptive_policy.rs` 中的 `observe_dflash` 节选，注释已翻译并补充：

```rust
// 刻意不使用实际步耗时：策略必须由 token 流和比率决定，保证批处理中各 rank 同步。
pub(super) fn observe_dflash(&mut self, emitted: &[TokenId], _step_secs: f64) -> bool {
    // 先根据刚生成的 token 更新工具调用、代码块、思考状态。
    // ...
    self.df_win_steps += 1;
    self.df_win_toks += emitted.len();
    let code_like = self.in_code_fence || self.in_tool_call || self.in_think;
    let wide_win = self.stochastic || (self.in_think && !self.in_tool_call);
    let require_streak = wide_win || self.long_ctx;
    let (eval_win, ratio) = if wide_win {
        (DFLASH_STOCHASTIC_EVAL_WINDOW, if code_like { SWITCH_TO_MTP_CODE_RATIO } else { SWITCH_TO_MTP_RATIO })
    } else if code_like {
        (DFLASH_CODE_EVAL_WINDOW, SWITCH_TO_MTP_CODE_RATIO)
    } else if self.long_ctx {
        (DFLASH_LONG_CTX_EVAL_WINDOW, SWITCH_TO_MTP_RATIO)
    } else {
        (DFLASH_EVAL_WINDOW, SWITCH_TO_MTP_RATIO)
    };

    if self.df_win_steps >= eval_win {
        let df_al = (self.df_win_toks as f64) / (self.df_win_steps as f64);
        let min_df_al = self.mtp_ema_al * self.step_ratio * ratio;
        self.reset_dflash_window();
        if df_al < min_df_al {
            if require_streak {
                self.df_low_streak += 1;
                if self.df_low_streak < 2 { return false; }
            }
            self.switch_to_mtp(false);
            return true;
        }
        self.df_low_streak = 0;
        self.df_windows_passed += 1;
    }
    false
}
```

**设计与实践**

- 核心设计：草稿器是可替换加速器，目标模型和验证器才是正确性边界；切换策略只看可复现的统计量。
- 必须保持：批处理中所有 rank 的切换规则一致；验证失败时只能丢弃未接受 token，不能污染已提交 KV。
- 适用与代价：高接受长度时 DFlash2 收益明显；低可预测文本或短工具头时，MTP 更稳。代价是多一套草稿模型加载与状态同步。
- 更简单的替代：只做单 token 自回归；实现简单、内存更省，但长代码生成的解码吞吐会下降。
- 最小契约：草稿 token 必须能被目标模型重新验证；验证失败必须回滚到 anchor；批处理中的决策不能依赖计时器。
- 边界测试：用相同 token 流驱动两个 `AdaptivePolicy`，分别传入 0.0001 秒和 9 秒的步耗时，断言每一步的切换决策和最终状态完全一致。

#### C.3 CLI、基准与量化工具链

读图目标：CLI 命令如何把用户意图分配到检查、配置、模型与服务几个落点。

```mermaid
flowchart TD
  accTitle: CLI 命令到配置与服务的分工
  A([用户命令]):::entry --> B{命令类别}:::core
  B -->|诊断| C[检查硬件与模型]:::warn
  B -->|配置| D[写入用户配置]:::core
  B -->|模型| E[下载或切换检查点]:::core
  D --> F[(config.json)]:::store
  E --> F
  F --> G[启动 oxil-server]:::ok
```

工具链负责把“硬件现实”翻译成“可启动的配置”。`oxil doctor` 检查芯片、统一内存、`libmlx` ABI、端口与已有 checkpoint；`oxil setup` 按内存档位选择 PLE 模式、模型和默认采样；`oxil models pull` 下载并激活模型；`oxil start` 等待 `/health` 就绪；`oxil launch` 把 OpenAI/Anthropic 端点写进对应 Agent 的配置。

`crates/oxil-cli/src/main.rs` 的命令定义与 README 快速开始一致；下面只列最短路径，不包含交互式选项。命令注释为讲解补充：

```bash
# 预编译安装会把 libmlx 一并装好；若已有旧版 mlx，按 doctor 提示升级。
brew install zach0028/oxil/oxil
oxil doctor
oxil setup
oxil models pull swift-qwen4
oxil start
```

这里没有把“启动服务”和“启动 Agent”混成一个命令，是刻意保留的边界：服务可以在后台长期运行，Agent 可以重启；`oxil status`、`oxil logs`、`oxil cache` 分别观察内存、日志和 SSD 状态。量化工具 `oxil quantize` 则把模型转换放到离线流程，避免运行时再承担一次性量化成本。

**设计与实践**

- 核心设计：硬件探测 → 配置选择 → 模型下载 → 服务启动 → Agent 接入，每一步都可单独检查。
- 必须保持：配置中的内存档位、模型格式、KV 模式和 SSD 预算彼此一致；不匹配时应在启动前失败，而不是运行中 OOM。
- 适用与代价：交互式 setup 降低门槛，但隐藏了部分参数；生产环境仍应把最终 `oxil-server` 参数固化下来。
- 更简单的替代：手动编辑配置文件并直接调 `oxil-server`；更透明，但容易漏掉 ABI、内存和媒体权限检查。
- 最小契约：启动前必须能回答“模型是什么格式、KV 用什么精度、内存上限是多少、SSD 写到哪里”。
- 边界测试：在 24 GB 机器上选择需要 `mmap` 的档位，断言启动配置不会启用 RAM PLE；把 `--ssd-max-gb` 设为 0，断言不会触发磁盘 LRU 淘汰。

**子系统 C 的设计与实践**

- 分工：执行后端负责数值与内存布局；草稿器负责在不改变分布的前提下减少目标前向次数；工具链负责让硬件、模型和参数对齐。
- 共同保证：所有加速都以“目标模型可验证”为前提；所有配置都能在 `/health` 或启动日志里观察。
- 关键取舍：用专用内核和专用缓存结构换 Apple Silicon 上的性能，牺牲了跨硬件通用性；用自适应草稿器换吞吐，牺牲了实现复杂度。
- 可迁移实践：先让基线路径完全正确，再以“可验证的加速器”接入草稿、稀疏和量化；任何加速器都必须接受一个精确回退。
- 更简单替代：BF16 加稠密注意力加单 token 解码；放弃加速，换取实现简单与行为可预测。
- 最小契约：加速器必须有精确回退；配置必须能解释模型、KV 模式、内存上限和 SSD 位置。
- 验证方法：对同一提示词比较基线、DFlash2、MTP 的输出；对稀疏注意力比较精确 top-K 与 Quest 选择；对量化比较 BF16 与 TQ4 的 KL 或 token 一致率。

## 核心运行链路

下面沿用系统全景图中的名称：编码 Agent、HTTP 接入、Metal Worker、热会话池、HYPIC 存储和 GPU 执行。先看一次热会话续写如何从 HTTP 走到 SSE，再看第二路请求到达时如何进入批处理，最后看客户端断开后状态如何回收。

### 成功路径：热会话续写

读图目标：一次请求从 HTTP 返回到首个 token，再到完整结束，谁是同步等待，谁是异步交付。

```mermaid
sequenceDiagram
  accTitle: 一次热会话续写的成功路径
  participant A as 编码 Agent
  participant S as HTTP 接入
  participant E as 推理引擎
  participant W as Metal Worker
  participant H as 热会话池
  participant G as GPU 执行
  A->>S: POST 聊天请求
  S->>E: submit_chat_async
  E-->>S: 返回事件接收端
  S-->>A: 建立 SSE
  E->>W: WorkerCmd Chat
  W->>H: 匹配热前缀
  H-->>W: HotLive 命中
  W->>G: 只预填充增量 token
  G-->>W: logits 与首个 token
  Note over W,G: 每个验证通过的步才提交 KV 与 token
  loop 每个解码步
    W->>G: 验证草稿并采样
    G-->>W: 新 token
    W-->>S: Delta 事件
    S-->>A: SSE 数据块
  end
  W->>H: 保存热会话与检查点
  W-->>S: Finished 与指标
  S-->>A: 结束事件
```

`submit_chat_async` 在准入和媒体预解码完成后就返回接收端，HTTP 随即建立 SSE；预填充与解码在 Worker 中异步进行。因此客户端看到的“连接已建立”不代表前向已经开始，首个 token 仍要等 `HotLive` 匹配和增量前向完成。

真正的提交点在每次验证通过之后：只有验证器接受的新 token 才写入 `committed_tokens`，对应的 KV/GDN 状态才进入下一步；`Finished` 之前，Worker 会把当前会话、检查点和草稿器状态整理进热会话池，供下一次请求使用。

`crates/oxil-engine/src/hot_prefill.rs` 中的 `run_adaptive_prefill` 节选，注释为讲解补充：

```rust
match hot_pool.decide(flat_tokens, ssd_prefix_tokens) {
    PoolDecision::HotLive { slot_idx } => {
        // 取出槽位后，只对 live_tokens 之后的增量做前向。
        let hot = hot_pool.take_slot(slot_idx);
        let matched = hot.live_tokens.len();
        return finish_hot_delta(
            backend, model, mtp, dflash, model_id, kv_mode, store, hot,
            &chunk_refs, flat_tokens.len(), matched, reserve_total, 0,
            "hot_live", None,
        );
    }
    PoolDecision::HotRewind { slot_idx, cp_idx, diverged_at } => {
        // 恢复检查点、截断后续检查点，再走同一个增量前向。
        // ...
    }
    PoolDecision::Miss { .. } => {
        // 新槽、SSD 前缀或 HYPIC 拼接。
        // ...
    }
}
```

```mermaid
flowchart TD
  accTitle: 热命中写入与失败分流
  N0["finish_hot_delta"]
  N1["HotSession"]
  N2["Qwen4Cache"]
  N3["新槽"]
  N4["HYPIC"]
  N0 -->|"接收已取出的会话"| N1
  N0 -->|"增量 token 直接写入"| N2
  N0 -->|"匹配失败"| N3
  N0 -->|"匹配失败"| N4
```

这里没有“先检查一次、再重新计算”的重复前向：`finish_hot_delta` 接收的是已经取出的 `HotSession`，增量 token 直接写入它的 `Qwen4Cache`。如果匹配失败，后续分支才会进入新槽或 HYPIC；这就是热命中路径与冷路径之间唯一的分叉点。

**链路不变量**

- 准入失败不会产生 SSE 流；已建立的 SSE 只会在 `Finished` 或 `Error` 后结束。
- 首个 token 之前没有“可回退的半截回答”；增量 token 与 KV 提交使用同一个验证边界。
- 热会话保存发生在发送 `Finished` 之前，下一次请求看到的检查点不会落后于客户端已经收到的内容。

### 并发路径：从单流提升为批处理

读图目标：第二路请求到达时，第一路如何在已提交边界让出，并带着完整状态进入批处理。

```mermaid
sequenceDiagram
  accTitle: 第二路请求到达后从单流提升为批处理
  participant A as 请求 A
  participant B as 请求 B
  participant S as HTTP 接入
  participant W as Metal Worker
  participant G as GPU 执行
  A->>S: 提交请求 A
  S->>W: 进入单流路径
  W->>G: 解码 A
  B->>S: 提交请求 B
  S->>W: 入队并唤醒
  W->>W: 在提交边界暂停 A
  W->>G: 预填充 B 并加入批
  loop 批处理步
    W->>G: 同时解码 A 与 B
    G-->>W: 每行 token 与 logits
    W-->>S: A 的增量
    W-->>S: B 的增量
  end
```

单流路径不是不可打断的循环。`run_decode_loop_yieldable` 在每一步提交后检查 `should_yield`；如果此时已有待处理请求且 `max_batch_size > 1`，它返回 `SingleTurnResult::Promoted`，把 `Qwen4Cache`、采样器、已提交 token 和下一个输入 token 交给 `ActiveSlot`。

提升时最脆弱的对象是草稿器状态。`sync_or_init_dflash_ring` 会把当前 DFlash2 环形状态推进到已提交长度；采样器带着 RNG 状态进入批处理，因此第三路、第四路加入时不会重置随机序列。并发回落到一路后，调度器再调用 `run_demoted_dflash_slot` 回到单流草稿路径。

`crates/oxil-engine/src/single_turn.rs` 中的提升分支节选，注释已翻译并补充：

```rust
// 若在预填充期间已有并发请求入队，立刻在当前边界提升，不重新预填充。
if keep_going && remaining > 0 && has_pending_now() {
    oxil_backend::oxil_metal::clear_transient_residency();
    drop(prefill.mtp_state);
    let dflash_ring = crate::batch_spec::sync_or_init_dflash_ring(
        rt.dflash.as_ref(),
        prefill.dflash_ring,
        committed_tokens.len(),
    );
    drop(prefill_snap);
    drop(prefill.prior_checkpoints);
    let stream_id = rt.next_stream_id;
    rt.next_stream_id = rt.next_stream_id.wrapping_add(1).max(1);
    return Ok(SingleTurnResult::Promoted(Box::new(ActiveSlot {
        stream_id, job, inflight_guard, active_guard, turn_had_media,
        t_start, t_dec, queue_wait_ms, tokenize_ms, ssd_hydrate_ms,
        prefill_ms, first_tok_ms, ttft_ms, phys_before, gpu_before,
        cache_summary, cache: prefill.cache, sampler, constrained, emitter,
        committed_tokens, next_input_token: first_tok, max_tokens,
        mtp_stats: None, constrained_steps: 0, batch_steps: 0,
        did_empty_eos_recovery: false, exclude_eos_next_step: false,
        dflash_ring, accept_ema: 3.0, pending_draft: Vec::new(),
    })));
}
```

这段提升代码丢弃了 `prefill_snap` 和 `prefill.prior_checkpoints`，因为活跃流现在由 `ActiveSlot` 拥有，而不是热会话池。这个所有权转移很重要：批处理期间如果第二路取消，第一路不应该因为共享了一个可变的“父会话”而被回滚。

**链路不变量**

- 提升只发生在“已提交 token 的边界”；不会把正在验证的草稿 token 带进批处理。
- 提升后，原单流不再写 `HotSession`；其状态归 `ActiveSlot` 所有。
- 降级回单流时，必须重新建立 DFlash2 环形状态；否则草稿窗口与 KV 位置会不一致。

### 失败与恢复：客户端断开

读图目标：取消信号如何穿过 HTTP 流到达 Worker，以及部分生成的状态最后落到哪里。

```mermaid
sequenceDiagram
  accTitle: 客户端断开后的取消与回滚
  participant A as 编码 Agent
  participant S as HTTP 接入
  participant E as 推理引擎
  participant W as Metal Worker
  participant H as 热会话池
  participant G as GPU 执行
  A->>S: 断开连接
  S->>S: Drop 触发取消令牌
  W->>G: 完成当前验证步
  G-->>W: 当前步 token
  W->>W: 下一步前检查取消
  W->>H: 保存回滚到预填充边界
  W-->>S: 尝试发送 Cancelled
  Note over W,S: 接收端可能已关闭
  S--xA: 停止发送
```

取消是协作式的，不是强行中断 GPU 内核。Qwen4 的 `run_adaptive_prefill` 没有接收取消令牌，因此已经开始的预填充会先跑完；取消最早在首个 token 发射时被 `StreamEmitter::push_token` 观察到，随后在解码步之间生效。`single_turn` 仍会调用 `save_hot_session`，但传入 `rewind_to_prefill = true`，把 `Qwen4Cache`、MTP 和 DFlash2 状态恢复到预填充完成时，而不是保留一半回答的 KV。

`crates/oxil-server/src/sse.rs` 中的 `CancelOnDropSseStream` 节选，注释为讲解补充：

```rust
impl Drop for CancelOnDropSseStream {
    fn drop(&mut self) {
        // 客户端断开或响应流被丢弃时，取消令牌立即失效，Worker 在下一步前观察到它。
        self.cancel.cancel();
    }
}
```

`crates/oxil-engine/src/single_turn.rs` 中的取消收尾节选，注释为讲解补充：

```rust
let (decode_secs, cancelled) = (t_dec.elapsed().as_secs_f64(), job.req.cancel.is_cancelled());
if !cancelled {
    emitter.flush();
}
// ...
// 取消时回滚到预填充快照，保留提示词前缀，丢弃未完成的回答状态。
if let Err(e) = save_hot_session(
    &rt.backend,
    &mut rt.hot_pool,
    prefill.preserve_existing_hot,
    prefill.cache,
    prefill.mtp_state,
    prefill.dflash_ring,
    prefill.prior_checkpoints,
    committed_tokens,
    flat_tokens,
    prefill_snap,
    cancelled || draft_desynced,
) {
    return Err((e, job, inflight_guard, active_guard, turn_had_media));
}
if cancelled {
    let id = job.req.id;
    return Err((EngineError::Cancelled(id), job, inflight_guard, active_guard, turn_had_media));
}
```

这条恢复路径把“取消”变成一次有边界的回退，而不是让整个会话作废。用户按 `Esc` 后可以立刻改提示词重试；如果下一次提示词共享预填充前缀，就会走 `HotRewind`，否则走 `HotLive` 或冷路径。代价是取消发生在预填充期间时无法立刻止损：预填充仍会完成，只是回答生成会被跳过。

**链路不变量**

- 取消只保证“下一步不再生成”，不保证正在执行的 GPU 命令立刻停止；因此提交边界必须在步之间。
- 取消后的可达状态是预填充快照，而不是最后一个已发送 token；客户端已经看到的内容可能被丢弃，但不会污染后续请求。
- 客户端断开后，事件接收端可能已经关闭；Worker 仍必须在内部返回 `Cancelled` 并释放活跃槽，否则内存计数会泄漏。

### 失败与恢复：HYPIC 漂移回退

```mermaid
flowchart TD
  accTitle: 失败与取消路径的共享处置原则
  N0["HYPIC 失败路径"]
  N1["取消路径"]
  N2["可提交状态"]
  N3["可丢弃状态"]
  N0 -->|"先确定可提交状态"| N2
  N1 -->|"先确定可提交状态"| N2
  N2 -->|"再决定可丢弃状态"| N3
```

HYPIC 的失败路径已经在组件 B.2 中展开：编辑块与接缝先联合计算，`DriftGuard` 拒绝时从接缝尾部精确重算；这里不再重复画图。它和取消路径共享同一个原则：先确定“哪些状态可以提交”，再决定“哪些状态可以丢弃”。

### 链路总结

| 链路 | 同步等待 | 异步交接 | 提交点 | 失败责任方 |
| :-- | :-- | :-- | :-- | :-- |
| 热会话续写 | 准入与媒体预解码 | Worker 事件通道 → SSE | 每个验证步 | Worker 返回 `Error`，HTTP 结束流 |
| 批处理提升 | 提交边界的让出 | 活跃槽进入批处理 tick | 提升前已提交 token | 调度器清理槽位并回滚到检查点 |
| 客户端取消 | 当前 GPU 步完成 | 取消令牌传播 | 预填充快照 | `single_turn` 保存回滚后的热会话 |
| HYPIC 回退 | 接缝前向与漂移评估 | 无（同步返回） | 漂移阈值判定 | `DriftGuard` 触发精确重算 |

这张表把“同步等待”和“异步交接”分开看，能避免一个常见误判：SSE 建立得快，不代表模型已经开始生成；取消返回得快，也不代表 GPU 已经停下。真正的状态变化都发生在表里的提交点。

## 关键机制与设计取舍

这一节不再按文件顺序复述实现，而是挑出四个会决定行为边界的机制：内存压力如何改变准入，热会话如何做到零拷贝回退，HYPIC 如何在中段编辑后仍然敢提交，以及批处理如何共享尚未完成的前缀。源码事实会用路径和符号标注；设计推断会明确写出“推断”。

### 机制：单写者与内存压力阶梯

读图目标：内存护栏不是单一阈值，而是“正常、软压力、硬压力”三态之间的迁移。

```mermaid
stateDiagram-v2
  accTitle: 内存压力状态与准入结果
  [*] --> 正常
  正常 --> 软压力: 超过 85%
  软压力 --> 硬压力: 超过 95%
  软压力 --> 正常: 回收成功
  硬压力 --> 软压力: 回收后回落
  软压力 --> 软压力: 继续回收
  硬压力 --> 硬压力: 新请求 503
  硬压力 --> 正常: 深度回收
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| :-- | :-- | :-- | :-- |
| 正常 | 足迹低于软阈值，系统余量充足 | 正常准入，热缓存可以保留 | 提交请求、预热 |
| 软压力 | 足迹达到 85%，或 macOS 警告且自身占比达到 0.70，或可用余量偏低 | 仍允许准入，但标记 `reclaim_pending`，在预填充前主动回收 | 降并发、减少检查点、清理 HYPIC 内存块 |
| 硬压力 | 足迹达到 95%，或 macOS 临界且自身占比达到 0.75，或可用余量极低 | 有在途请求时拒绝新请求并返回 503；无在途时尝试同步回收 | 降低模型档位、关闭 SSD/视觉、重启服务 |

`MemoryGuard` 不只看 `max(gpu_active, phys_footprint)`，还叠加 macOS 内核压力与系统可用余量；内核压力只有在 OXIL 自身占比足够高时才升级，避免机器上其他应用导致误杀。`Soft` 状态故意允许准入，否则在 85% 附近会陷入“不断拒绝新请求、又没机会回收”的死锁；真正需要拒绝的是 `Hard`。

`crates/oxil-engine/src/worker.rs` 中的 `admit_or_reclaim_async` 节选，注释已翻译并补充：

```rust
match self.memory_guard.evaluate(gpu, phys) {
    MemoryPressureLevel::Ok => Ok(()),
    MemoryPressureLevel::Soft => {
        // 软压力不拒绝：让请求进入，由 Worker 在预填充前主动回收缓存。
        self.reclaim_pending.store(true, Ordering::Release);
        Ok(())
    }
    MemoryPressureLevel::Hard => {
        if self.inflight_chats.load(Ordering::Acquire) > 0 {
            // 已有流在跑时，再接收新流只会把所有人推向 swap。
            self.reclaim_pending.store(true, Ordering::Release);
            return self.memory_guard.check_admission(gpu, phys);
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx.send(WorkerCmd::Reclaim { hard: true, reply: reply_tx })
            .map_err(|_| EngineError::Cancelled(req_id))?;
        match tokio::time::timeout(HARD_RECLAIM_TIMEOUT, reply_rx).await {
            Ok(Ok((gpu_after, phys_after))) => {
                if self.memory_guard.evaluate(gpu_after, phys_after)
                    == MemoryPressureLevel::Soft
                {
                    self.reclaim_pending.store(true, Ordering::Release);
                }
                self.memory_guard.check_admission(gpu_after, phys_after)
            }
            Ok(Err(_)) => Err(EngineError::Cancelled(req_id)),
            Err(_) => {
                // 回收超时后仍按原足迹重新判定；不能让请求在超时后“默认通过”。
                self.reclaim_pending.store(true, Ordering::Release);
                self.memory_guard.check_admission(gpu, phys)
            }
        }
    }
}
```

这段代码的三个分支对应三种责任：正常路径只检查；软压力路径把回收责任交给 Worker 的预填充循环；硬压力路径在空闲时尝试一次有超时的同步回收。同步回收上限 500 毫秒，失败或超时都回到 `check_admission` 重新判定，而不是直接放行。

```mermaid
flowchart TD
  accTitle: 内存压力回收阶梯顺序
  N0["SSD 写句柄与 Metal 分配器缓存"]
  N1["HYPIC 内存块"]
  N2["媒体缓存与懒加载视觉塔"]
  N3["热会话 LRU 槽位和检查点"]
  N4["MRU 恢复点或整个槽"]
  N0 -->|"清理后淘汰"| N1
  N1 -->|"再清理"| N2
  N2 -->|"随后处理"| N3
  N3 -->|"最后丢弃"| N4
```

回收阶梯本身也有顺序：先清理已完成的 SSD 写句柄与 Metal 分配器缓存，再淘汰 HYPIC 内存块，再清媒体缓存与懒加载视觉塔，随后才动热会话的 LRU 槽位和检查点，最后才丢 MRU 的恢复点或整个槽。

这个顺序是设计推断上“按重建成本从低到高”的排序：HYPIC 块可以从 SSD 或重算恢复，热会话的检查点重建更贵。

**设计与实践**

- 核心设计：把“是否接纳”和“回收什么”分开；准入策略看当前足迹，回收策略按重建成本排序。
- 必须保持：`Hard` 下已有在途流时不得再接纳新流；回收失败或超时不得默认放行；软压力必须先回收再进入大预填充。
- 适用与代价：单 Worker 让压力判断与资源释放串行，避免“判断时是 80%、分配后变成 100%”的竞争；代价是回收会占用 Worker 时间，且同步回收最多阻塞 500 毫秒。
- 更简单的替代：只在启动时检查一次内存，或直接让 macOS 压缩/swap 兜底；实现简单，但延迟会在临界点急剧恶化。
- 最小契约：每个准入路径都调用同一个 `check_admission`；每次回收后重新测量足迹；拒绝时返回可重试的 HTTP 503 与 `Retry-After`。
- 边界测试：在 90% 软压力下断言准入成功且标记回收；在 96% 且存在在途请求时断言返回 503 与 `Retry-After`；把回收回调阻塞超过 500 毫秒，断言请求仍按原足迹被判定而不是被放行。

### 机制：热会话的零拷贝快照与分叉保护

读图目标：一次快照到底复制了什么、没有复制什么，以及恢复时哪些字段会被重置。

```mermaid
classDiagram
  accTitle: 热会话快照的所有权与共享关系
  class HotSession {
    +live_tokens
    +checkpoints
  }
  class HotCheckpoint {
    +token_len
    +snap
    +mtp_snap
    +dflash_snap
  }
  class HotSessionSnapshot {
    +layers
    +approx_bytes()
  }
  class Qwen4Cache {
    +layers
    +snapshot_hot()
    +restore_hot()
  }
  class GdnLayerCache {
    +conv_state
    +recurrent_state
  }
  class AttentionLayerCache {
    +offset
    +raw_index_tail
    +pooled_blocks
  }
  HotSession *-- Qwen4Cache : 活跃状态
  HotSession *-- HotCheckpoint : 检查点
  HotCheckpoint *-- HotSessionSnapshot : 元数据与状态
  HotSessionSnapshot ..> GdnLayerCache : 克隆张量句柄
  HotSessionSnapshot ..> AttentionLayerCache : 记录偏移与尾部
```

`HotSession` 持有一个活跃的 `Qwen4Cache` 和最多四个 `HotCheckpoint`。检查点里的 `HotSessionSnapshot` 并不复制所有 KV 页，它只保存 GDN 层的 `conv_state`、`recurrent_state`、PLE 状态，以及注意力层的 `offset`、`raw_index_tail`、`pooled_blocks` 等元数据；QSA 的 KV 数据仍留在原缓冲区。

回退时，`restore_hot` 把 `offset`、索引计数和尾部张量改回旧值，后续 token 直接覆盖旧位置。这个做法的前提是“已回退位置之后的数据不再被读取”；因此检查点必须位于完整 token 边界，不能把一次未验证的草稿 token 记成检查点。

`crates/oxil-models/src/qwen4/hot_snap.rs` 中的 `snapshot_hot` 与 `restore_hot` 节选，注释为讲解补充：

```rust
pub fn snapshot_hot(&self) -> HotSessionSnapshot {
    let layers = self.layers.iter().map(|slot| match slot {
        LayerCache::Gdn(g) => LayerHotSnap::Gdn(GdnHotSnap {
            conv_state: g.conv_state.clone(),
            recurrent_state: g.recurrent_state.clone(),
            ple_conv_state: g.ple_conv_state.clone(),
            ple_token_history: g.ple_token_history.clone(),
        }),
        LayerCache::Attention(a) => LayerHotSnap::Attention(snapshot_attn_cache(a)),
    }).collect();
    HotSessionSnapshot { layers }
}

pub fn restore_hot(&mut self, snap: &HotSessionSnapshot) {
    for (slot, saved) in self.layers.iter_mut().zip(&snap.layers) {
        match (slot, saved) {
            (LayerCache::Gdn(g), LayerHotSnap::Gdn(s)) => {
                g.conv_state.clone_from(&s.conv_state);
                g.recurrent_state.clone_from(&s.recurrent_state);
                g.ple_conv_state.clone_from(&s.ple_conv_state);
                g.ple_token_history.clone_from(&s.ple_token_history);
            }
            (LayerCache::Attention(a), LayerHotSnap::Attention(s)) => {
                restore_attn_cache_exact(a, s.clone());
            }
            _ => {}
        }
    }
}
```

`AttentionLayerCache` 的恢复只改偏移与索引尾部，不清空 KV 缓冲区；这使回退是 O(层数) 的元数据操作，而不是 O(上下文长度) 的拷贝。代价是内存中保留了“已被回退、尚未覆盖”的旧 KV，直到下一次前向写过去；这在容量估算里体现为按最大长度预留，而不是按有效长度计费。

```mermaid
flowchart TD
  accTitle: 子代理槽位如何分叉与降级
  N0["decide_pool_match"]
  N1["丢弃超过 4096 token"]
  N2["SSD 有共享前缀"]
  N3["有空槽"]
  N4["fork_new_slot"]
  N5["子代理新槽"]
  N6["单槽原地回退"]
  N7["测试覆盖单槽降级"]
  N0 -->|"检查条件"| N1
  N0 -->|"检查条件"| N2
  N0 -->|"检查条件"| N3
  N1 -->|"同时满足"| N4
  N2 -->|"同时满足"| N4
  N3 -->|"同时满足"| N4
  N4 -->|"分配新槽"| N5
  N0 -->|"只有一个槽"| N6
  N6 -->|"必须覆盖"| N7
```

分叉保护解决的是另一个问题：如果子代理共享父会话前缀，但把父会话的槽位回退到很早的位置，父会话后续就无法继续。`decide_pool_match` 在“丢弃超过 4096 token、SSD 有共享前缀、还有空槽”时返回 `fork_new_slot`，让子代理拿新槽；如果只有一个槽，则只能原地回退。这个判断是运行时策略，不是类型约束，所以测试必须覆盖单槽降级。

**设计与实践**

- 核心设计：检查点保存“可恢复状态”而不是“完整副本”；KV 缓冲区按位置覆盖，GDN 状态克隆张量句柄并由写时复制保护。
- 必须保持：检查点只在已提交 token 边界创建；回退后不得读取超过新偏移的旧 KV；分叉不得共享可变槽。
- 适用与代价：零拷贝让 Esc 恢复几乎不花内存带宽；代价是缓冲区必须按峰值预留，且检查点不能跨模型权重变更使用。
- 更简单的替代：每个检查点深拷贝 KV；实现直观，但 64 GB 机器上几个检查点就会吃掉大量内存。
- 最小契约：`snapshot_hot` 与 `restore_hot` 必须成对恢复所有影响下一步计算的字段；`live_tokens` 必须与缓存偏移同步。
- 边界测试：父会话 58,787 token、子代理 19,713 token 且有空槽，断言返回 `fork_new_slot`；把槽数设为 1，断言返回 `HotRewind`；对同一检查点连续恢复两次，断言结果一致。

### 机制：HYPIC 中段编辑与代数拼接

读图目标：为什么编辑后的后缀可以“算”出来，而不是“重算”出来，以及安全阀放在哪里。

```mermaid
flowchart TD
  accTitle: 中段编辑后的接缝校验与提交
  A([编辑块与接缝]):::entry --> B[合并执行 64 token]:::core
  B --> C[采样漂移观测]:::core
  C --> D{漂移阈值内}:::warn
  D -->|是| E[仿射拼接后缀]:::ok
  D -->|否| F[精确重算后缀]:::danger
  E --> G[提交缓存与 token]:::store
  F --> G
```

GDN 的循环状态对初始状态是仿射的：对一段 token，存在矩阵 `M` 和偏置 `U`，使得 `S_end = S_0 @ M + U`。HYPIC 在每个内容块上记录活跃头的 `M` 和 `U`，以及块末尾的 `s_end`；拼接时把当前状态 `S_in` 代入 `S_in @ M + U`，就能得到块末状态。只有长半衰期头需要保存 `M`，短半衰期头衰减到阈值以下后可直接使用 `s_end`。

QSA 侧使用 Pre-RoPE 键：键在缓存时尚未应用位置旋转，拼接后再按新的全局偏移补上 RoPE。这样，一段内容块可以脱离原位置复用。接缝的 64 token 是源码给出的校准窗口；其具体推导材料未说明，但从它紧随编辑块、位于仿射拼接之前的安排推断，作用是在提交前吸收局部状态过渡。

`crates/oxil-kv/src/gdn_transition.rs` 中的 `GdnLayerTransition::compose` 节选，注释为讲解补充：

```rust
pub fn compose(
    &self,
    backend: &MlxBackend,
    s_in: &Tensor,
    use_body: bool,
) -> Result<Tensor, KvError> {
    let affine = if use_body {
        self.body.as_ref().ok_or_else(|| KvError::InvalidRange(
            "requested body affine compose on chunk without body".into(),
        ))?
    } else {
        self.full.as_ref().ok_or_else(|| KvError::InvalidRange(
            "requested full affine compose on chunk without full".into(),
        ))?
    };
    // 先取活跃头算子，再在 GPU 上做 S_in @ M + U；非活跃头已在 s_end 中。
    Ok(backend.gdn_compose_affine_hybrid(s_in, &self.s_end, affine)?)
}
```

这条数学捷径有明确前提：模型必须是 GDN 这类线性注意力；块内必须记录足够的活跃头算子；接缝的校准结果要通过漂移闸门。任意一条不满足，`compose` 会返回错误，上层走精确重算。阈值 `DEFAULT_DECAY_THRESHOLD = 3e-3` 与 64 token 接缝都是按 Qwen4 校准的，不是通用常数。

漂移闸门是这条捷径的安全阀。它检查 Layer 3 的接缝 KV 相对 L2 漂移和采样 GDN 层状态漂移；阈值内的编辑可以拼接，阈值外或 `NaN` 直接回退。**这是典型的 fail-closed 设计**：错误命中比少命中更危险，因为错误会静默进入后续几万 token 的上下文。

**设计与实践**

- 核心设计：把“可组合的循环状态”与“不可组合的注意力 KV”分开处理；位置无关键 + 接缝 + 漂移检查共同构成提交条件。
- 必须保持：量化只作用于存储，不改变组合算子的语义；漂移检查失败时不得提交拼接结果；接缝长度必须覆盖局部感受野。
- 适用与代价：中段编辑收益最大，但依赖模型结构和校准数据；对短块、纯 Softmax 模型或剧烈跨文件改写，回退概率会上升。
- 更简单的替代：只缓存前缀，编辑后重算后缀；实现简单、没有漂移风险，代价是长上下文编辑延迟高。
- 最小契约：每个缓存块记录 `s_end` 与可选 `M/U`；拼接必须输出新的全局位置和漂移观测；失败必须能回到精确路径。
- 边界测试：编辑块后的漂移为 0.07（接受）与 0.15（拒绝）两组，断言前者拼接、后者回退；把漂移设为 `NaN`，断言仍然回退。

### 机制：批处理的共享前缀与无队头阻塞

读图目标：冷请求共享一段未缓存前缀时，如何避免重复预填充，同时不让无关短请求排在后面。

```mermaid
flowchart TD
  accTitle: 共享前缀等待与唤醒
  A([新请求到达]):::entry --> B{共享在途前缀}:::core
  B -->|是| C[挂起等待发布]:::warn
  B -->|否| D[直接入队]:::core
  C --> E{前缀已发布}:::warn
  E -->|是| F[唤醒加入批次]:::ok
  E -->|否| C
  D --> G[下一轮准入]:::core
  F --> G
  G --> H[按预算预填充或解码]:::async
```

`WaitingPrefixQueue` 处理的是“在途预填充”而不是“已经完成的缓存”。当生产者的提示词与等待者共享至少 256 个未缓存 token 时，等待者被挂起；生产者每完成一个 chunk，就把已经可以复用的前缀长度发布出来，长度足够的等待者被唤醒。共享不足 256 token 的请求直接绕过，避免为了少量共享而制造队头阻塞。

这个机制和 B.3 的 SSD 缓存不同：它共享的是“即将产生”的前缀，不需要等块落盘；但也因此必须处理生产者取消、失败或提前结束。代码里的 `wake_all_for_producer` 会在这些情况下唤醒所有等待者，避免它们永久挂起。

`crates/oxil-engine/src/batch_waiting_prefix.rs` 中的 `try_park` 与 `wake_ready_for_producer` 节选，注释已翻译并补充：

```rust
pub(crate) fn try_park(
    &mut self,
    producer_req_id: RequestId,
    producer_tokens: &[TokenId],
    already_cached_tokens: usize,
    incoming_tokens: &[TokenId],
    item: T,
) -> Result<(), T> {
    let Some(shared_tokens) = Self::shared_uncached_prefix(
        producer_tokens, incoming_tokens, already_cached_tokens,
    ) else {
        // 共享不足阈值：不排队，交给调用方当普通 pending 处理。
        return Err(item);
    };
    self.entries.push(WaitingPrefixEntry { producer_req_id, shared_tokens, item });
    Ok(())
}

pub(crate) fn wake_ready_for_producer(
    &mut self,
    producer_req_id: RequestId,
    published_tokens: usize,
) -> Vec<T> {
    self.drain_entries(|e| {
        e.producer_req_id == producer_req_id && published_tokens >= e.shared_tokens
    })
}
```

一个容易忽略的点是：等待者被唤醒后仍需重新走 `prepare_inflight_prefill`，因为从挂起到唤醒期间，内存压力、取消状态和热会话池都可能变化。`wake_ready_for_producer` 只负责“前缀够了”，不替代重新检查取消令牌和内存压力。

**设计与实践**

- 核心设计：用可发布的 token 计数做同步点；共享不足的请求立即旁路，避免全局队头阻塞。
- 必须保持：生产者取消/失败时唤醒所有等待者；被唤醒的请求必须重新检查取消与内存压力；等待队列中的取消请求要及时移除。
- 适用与代价：适合“多个子代理共享长系统提示词”的冷启动；代价是等待期间占用队列与元数据，且共享阈值过小会导致碎片化。
- 更简单的替代：完全不做在途合并，让每个请求各自预填充；实现简单，但同一系统提示词会被重复计算多次。
- 最小契约：等待者必须记录生产者 ID 与所需前缀长度；前缀发布必须单调递增；任何终止路径都要有唤醒兜底。
- 边界测试：生产者 4,096 token 前缀，三个共享该前缀的请求挂起，一个 128 token 无关请求绕过；发布 2,048 token 时仍不唤醒，发布 4,096 时三个请求按序唤醒；取消生产者时全部唤醒且不重复。

## 实践建议与设计启示

### 最小接入与运行边界

读图目标：配置、模型目录与服务如何接起来，以及就绪信号在哪里出现。

```mermaid
flowchart TD
  accTitle: 接入步骤落到的配置与服务
  A([oxil setup]):::entry --> B[(config.json)]:::store
  C([oxil models pull]):::entry --> D[(模型目录)]:::store
  B --> E[oxil-server]:::core
  D --> E
  E --> F([health 就绪]):::ok
  F --> G([Agent 发起调用]):::ok
```

最短路径是“检查硬件 → 选档位 → 拉模型 → 启服务 → 接 Agent”。`oxil doctor` 和 `oxil setup` 不是可选的装饰：OXIL 的默认参数强依赖统一内存大小，24 GB 与 64 GB 的 PLE 模式、热槽数、批大小和 MTP 开关都不同。

```mermaid
flowchart TD
  accTitle: 本地推理服务的部署边界
  subgraph Host[单机单进程]
    CLI[oxil CLI]:::entry
    HTTP[HTTP 接入线程]:::core
    WK[Metal Worker 线程]:::async
    SSD[(HYPIC SSD)]:::store
    GPU[Metal GPU]:::external
  end
  AG[编码 Agent]:::external
  AG -->|HTTP 与 SSE| HTTP
  CLI -->|启动与配置| HTTP
  HTTP -->|请求队列| WK
  WK -->|前向与采样| GPU
  WK -->|异步块写| SSD
```

部署图里最值得注意的是“单机单进程”不意味着“单线程”。HTTP 线程、Worker 线程和 SSD 后台写线程同属一个进程，但共享的是模型权重和统一内存；Agent 是独立进程，通过 loopback 上的 HTTP/SSE 连接。

默认没有内置鉴权，绑定非 loopback 地址时源码会打印警告；本地媒体路径默认也只允许 loopback。生产环境应放在带鉴权的反向代理后，并显式决定是否放开 `--allow-local-media`。

```bash
# 安装并启动一个 Qwen4 长上下文服务。
brew install zach0028/oxil/oxil
oxil doctor
oxil setup
oxil models pull swift-qwen4
oxil start
```

```json
{
  "model": "qwen4",
  "messages": [
    { "role": "user", "content": "用三句话解释前缀缓存。" }
  ],
  "max_tokens": 256
}
```

```mermaid
flowchart TD
  accTitle: 本地媒体路径的开放条件
  N0["本地媒体路径"]
  N1["loopback 绑定"]
  N2["开放访问"]
  N3["非 loopback 部署"]
  N4["--allow-local-media"]
  N5["显式开启"]
  N6["未显式开启"]
  N7["拒绝"]
  N0 -->|"检查绑定"| N1
  N1 -->|"是 loopback"| N2
  N0 -->|"非 loopback"| N3
  N3 -->|"需要"| N4
  N4 -->|"显式开启"| N5
  N5 -->|"允许访问"| N2
  N3 -->|"未开启"| N6
  N6 -->|"拒绝"| N7
```

把上面的 JSON 作为 `POST /v1/chat/completions` 的请求体即可。需要流式时加 `"stream": true`；需要 Anthropic 兼容时改用 `POST /v1/messages`。本地媒体路径只在 loopback 绑定下开放，非 loopback 部署需要显式 `--allow-local-media`，否则会被拒绝。

### 选型与排障

读图目标：先根据统一内存选运行档位，再区分“请求失败”和“长上下文变慢”两类症状。

```mermaid
flowchart TD
  accTitle: 按统一内存选择模型与缓存策略
  A([统一内存]):::entry --> B{达到 48GB}:::core
  B -->|是| C{需要百万上下文}:::core
  C -->|是| D[Qwen4 长上下文]:::ok
  C -->|否| E[Mistral5 或通用模型]:::ok
  B -->|否| F{32GB 以内}:::core
  F -->|是| G[小模型加 mmap]:::warn
  F -->|否| H[4bit 加 mmap]:::warn
```

| 条件 | 建议 | 代价与边界 |
| :-- | :-- | :-- |
| 64 GB 及以上，主要跑长编码会话 | Qwen4 + TQ4 + HYPIC + 热会话 + SSD | 需要 `libmlx`；HYPIC 阈值按 Qwen4 校准 |
| 48 GB 左右，想跑 95B 级模型 | Mistral 5 的 FITQ 打包、`mmap`、必要时关重复草稿 | 模型专用打包，通用性弱于 Universal |
| 24–32 GB，追求纯 Metal 或小模型 | Universal 的 Glimmer/Qwen3，或 Qwen4 低比特 + `mmap` | 批大小和热槽数要按内存降档 |
| 需要跨平台或 GGUF | 不是一个合适的目标 | OXIL 明确不支持 GGUF，且依赖 Apple Silicon |

```mermaid
flowchart TD
  accTitle: 请求失败时的内存排查路径
  A([请求返回失败]):::entry --> B{健康检查压力}:::core
  B -->|hard| C[释放热槽与缓存]:::warn
  B -->|soft| D[检查预填充峰值]:::warn
  B -->|ok| E[检查模型与端口]:::warn
  C --> F[降低并发或换档]:::core
  D --> F
  E --> G([重试并观察日志]):::ok
  F --> G
```

```mermaid
flowchart TD
  accTitle: 长上下文变慢时的排查路径
  A([长上下文变慢]):::entry --> B{热会话命中}:::core
  B -->|是| C[查草稿接受率]:::warn
  B -->|否| D{SSD 命中}:::core
  D -->|是| E[查恢复与漂移回退]:::warn
  D -->|否| F[查分块与 TQ4 模式]:::warn
  C --> G([对照基线复测]):::ok
  E --> G
  F --> G
```

排障时先看 `/health` 的 `memory_pressure`、`active_requests`、`queued_requests` 和 `hot_slots_active`/`hot_slots_max`；Universal 的健康信息另含 `hot_pool_slots` 与 `parked_side_active`。再看请求 telemetry 里的 `hypic_prefix_reused_tokens`、`hypic_stitched_tokens`、`hypic_recomputed_tokens`、`ssd_hydrated_chunks`。如果热命中很高但速度慢，优先查草稿接受率与批大小；如果热命中和 SSD 命中都低，查分块策略和 TQ4 模式。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| :-- | :-- | :-- | :-- |
| 统一内存，无独立显存；权重与 KV 共享容量 | 准入前检查总足迹；按重建成本分级回收 | 阈值和回收顺序；GPU 显存有独立配额时需换单位 | 软/硬压力边界测试；回收超时测试 |
| 编码 Agent 多轮会话、子代理分叉 | 用 token 序列作为路由键；父/子槽分离；取消回滚到提交边界 | 槽数和检查点数；多租户下要加身份与配额 | 分叉、单槽降级、取消后重试 |
| 混合线性注意力 + 全注意力 | 缓存可组合状态与位置无关键；接缝校验；fail-closed | 没有 GDN 的模型要删掉仿射拼接，只保留前缀缓存 | 漂移阈值两侧与 `NaN` 回退测试 |
| 本地 Mac 单用户 | 单 Worker 串行写；异步 SSD；请求级取消 | 多机/多进程部署需要共享存储协议与锁 | 单写者压力测试；双实例共享 SSD 冲突测试 |
| 多流 Agent 并发 | 在提交边界提升/降级；共享前缀按发布长度唤醒 | 批大小、等待阈值和公平性策略 | 两流提升一致性；生产者取消唤醒测试 |

### 可以简化的条件

- 如果只有单用户、单会话，可以去掉 `HotSessionPool` 的多槽与分叉逻辑，只保留一个热槽和一个预填充快照；最小契约仍然是“取消可回到预填充边界”。
- 如果模型没有线性注意力，不要保留 HYPIC 的仿射拼接；直接做普通前缀缓存，并在编辑时重算后缀。
- 如果内存不足以放 SSD 缓存，就关闭 `NvmeTier`，只保留 RAM 块；代价是重启后前缀命中归零。
- 如果不需要多流，关闭连续批处理，保留 `B=1` 的 DFlash2 路径即可；这样调度器、等待前缀队列和批处理降级都可以省掉。

### 已知限制与未核实项

- 三条模型族路径各自启动，一个服务进程只加载一个模型；跨模型切换通常意味着重启服务，而不是在同一进程内热插拔。
- HYPIC 的 64 token 接缝、3e-3 衰减阈值和 DriftGuard 阈值按 Qwen4 校准；源码注释也说明它们来自 Qwen4-35B 的实测，不应直接当成通用常数。
- Direct Metal 路径是模型族与硬件代际专用的；`oxil-metal` 明确以 Qwen4、Mistral 5、Universal 家族为目标，不是任意 HuggingFace 模型的通用运行时。
- HTTP 事件通道是无界 `mpsc`，源码没有在这一层限制慢消费者积压；高并发生产部署需要在上游加流控。
- 服务默认没有鉴权；非 loopback 绑定会警告，本地媒体路径默认只允许 loopback，除非显式放开。
- 本文没有复测 README 中的吞吐与内存数字；这些数字仅用于说明设计目标，不构成独立基准。
- 多进程共享同一 HYPIC SSD 目录时的锁与一致性策略，材料未说明；从 `HypicStore` 的 `&mut self` 接口和单 Worker 设计推断，它并不以多写者为目标。
- SSD 写入使用原子文件替换与摘要校验，但崩溃恢复的完整语义（例如数据文件已落盘、清单尚未落盘的窗口）材料未说明；冷启动只扫描清单，未引用的数据不会被命中。

## 参考来源

### 相关高星 GitHub 仓库

- [ml-explore/mlx](https://github.com/ml-explore/mlx)：Apple Silicon 上的数组框架与统一内存模型，理解 OXIL 为什么把预填充、权重和 KV 留在 `libmlx` 以及为什么需要自定义 Metal 解码。
- [jundot/omlx](https://github.com/jundot/omlx)：同样面向 Apple Silicon 的推理服务，采用连续批处理与分层 KV 缓存；可与 OXIL 的 Rust 单 Worker、HYPIC 方案对照。
- [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp)：C/C++ 本地推理实现，适合对照 mmap 权重、KV 缓存与多后端抽象。
- [vllm-project/vllm](https://github.com/vllm-project/vllm)：PagedAttention、连续批处理与自动前缀缓存的代表实现，适合理解 OXIL 的块与调度取舍。
- [sgl-project/sglang](https://github.com/sgl-project/sglang)：面向大模型服务的调度与前缀复用框架，可与 OXIL 的 `WaitingPrefixQueue` 和热会话池对照。

### 相关深度文章与官方资料

- [MLX 文档](https://ml-explore.github.io/mlx/build/html/index.html)：解释 MLX 的延迟计算、统一内存与 C++/Metal 扩展方式。
- [Apple Metal 文档](https://developer.apple.com/documentation/metal)：理解 command buffer、residency set 与 Apple GPU 执行模型的基础资料。
- [vLLM 自动前缀缓存文档](https://docs.vllm.ai/en/stable/features/automatic_prefix_caching.html)：对照内容寻址前缀复用与块管理的通用做法。
- [EPIC: Efficient Position-Independent Caching for Serving Large Language Models](https://arxiv.org/abs/2410.15332)：OXIL 的 Pre-RoPE 键与位置无关缓存思路来源之一。
- [TurboQuant: Online Vector Quantization with Near-optimal Distortion Rate](https://arxiv.org/abs/2504.19874)：TQ4 的旋转与标量量化背景，帮助理解 4.25 bit/维 KV 压缩。
- [Quest: Query-Aware Sparsity for Efficient Long-Context LLM Inference](https://arxiv.org/abs/2406.10774)：Quest 页级上界与查询感知稀疏注意力的原始方法。
- [Fast Inference from Transformers via Speculative Decoding](https://arxiv.org/abs/2211.17192)：Leviathan 等人的投机解码与拒绝采样，理解草稿器为什么必须经过精确验证。
