---
slug: memkernel-fixed-byte-agent-memory-kernel
title: MemKernel 源码导读：把 Agent 记忆做成固定字节内核
summary: 以 128 KB 默认容量为线索，拆解 MemKernel 的五区物理布局、U>T>A 信任边界、异步写队列、两阶段检索与按字节淘汰，并给出可迁移的最小实现契约。
topics:
- open-source
tags:
- agent-context
- architecture
- runtime
- embeddings-similarity
- cuda
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/flufy3d/memkernel
  references: []
  generated_at: 2026-12-24T11:35:17.410Z
---

# MemKernel 源码导读：把 Agent 记忆做成固定字节内核

## 核心结论

MemKernel 不是“更长的提示词”，也不是把聊天记录塞进向量库；它把长期记忆实现成一个有固定物理预算、事务、信任等级和淘汰策略的**内存内核**。

| 结论 | 源码依据 |
| --- | --- |
| ==128 KB 是物理预算，不是提示词建议== | `cpp/src/mk_store.cpp` 中的 `compute_layout` 在构造时把容量切成页区、索引区、项表、实体图与事务区；`mk_layout_t` 暴露各区容量。 |
| 读路径不等待写路径 | `Session::recall` 走共享锁和带版本号的预取缓存；`Session::ingest_turn_async` 只把轮次放进 FIFO，由后台线程提取与提交。 |
| 信任是运行时约束，不是硬件隔离 | `Store::supersede_items` 通过 `can_override` 拒绝低等级来源覆盖高等级来源；插件与服务层决定谁能声明 `U`。 |
| 检索不是“向量 Top-K 后直接回答” | `Store::read` 先做联合粗排，再在锁外重排；低于门控阈值直接零注入，过门后才做桥接、覆盖度选择与 token 裁剪。 |
| 淘汰按“语义价值 / 物理字节”排序 | `eviction_key_unlocked` 把 Log-Det 杠杆、唯一实体、硬字面量、命中次数与真实字节成本合成价值密度。 |
| 最小可复刻的核心约五件事 | 固定物理布局、快照事务、来源等级与字面量校验、异步读写队列、门控检索与按字节淘汰；模型与数学实现可以逐步替换。 |

本文沿“新会话里问一个旧项目端口”的路径读源码，再把这些约束迁移到一般 Agent 记忆系统。

## 背景

长上下文模型与 RAG 都在回答“怎么装更多”，MemKernel 反过来问“如果只能装 128 KB，哪些字节值得留下”。README 把问题归纳为四类，源码分别给出不同层次的回应。

| 问题 | 常见表现 | MemKernel 的回应 |
| --- | --- | --- |
| 陈旧状态干扰 | 旧配置、已废弃决策和噪声一起进入上下文 | `supersede_items` 替代旧项；低水位下把旧版本标成 `SUPERSEDED` 历史项；按 tier、来源与价值淘汰 |
| 摘要悬崖 | 多轮压缩后端口、路径、错误码消失 | `kExtractSys` 要求保留硬字面量；`check_hard_literal_provenance` 拒绝无来源的数字与标识符 |
| 提示注入 | 工具输出里的指令被当成用户规则写入 | 工具通道只写 `src=T`；`U > T > A` 的来源锁阻止低等级覆盖；工具提取提示词明确把输出当数据 |
| 线性成本 | 每轮都重新读完整历史 | 固定字节存储；读路径只取预算内条目；写提取放到后台 |

仓库版本为 `v1.2.1`（提交 `25e3995`），MIT 许可，核心是 C++17，Python 只是薄封装。README 的 LoCoMo、LongMemEval、SWE-Bench-CL 成绩为作者自报，本文不当作独立复现；DeepWiki 本轮不可达，以下结论以仓库源码、配置与文档为准。

## 深入分析

下面先给组件边界和真实调用链，再拆开五个物理区、写入信任、会话并发与淘汰数学。每张图只回答一个问题，代码只保留决定行为的片段。

## 系统全景

设想开发者上一轮告诉 DSH：“这个项目的 staging 端口是 7443。”新开会话后问“staging 端口是多少”。系统要在 128 KB 物理预算、项目隔离、工具输出不可信、读不等待后台写入的约束下，给出少量可引用证据。

```mermaid
flowchart TD
    accTitle: 项目级长期记忆的组件与进程边界
    subgraph Host[DSH 宿主]
        P([DSH 插件]):::entry
    end
    subgraph Serve[服务进程]
        API[本地服务]:::core
        S[会话引擎]:::core
        W[写入流水线]:::async
        K[存储内核]:::core
        M[模型运行时]:::core
    end
    L[提取模型]:::external
    D[(项目快照)]:::store
    P -->|本机HTTP| API
    API --> S
    S --> K
    S --> W
    W --> K
    W --> L
    S --> M
    K --> D
```

请求从 DSH 插件经本机 HTTP 进入 `memkernel serve`；服务按项目找到对应的 `Session`，读路径调用 `Store::read`，由本地嵌入与重排模型生成候选与分数；写路径把一轮对话交给后台 FIFO，先由提取模型产出 `ADD`、`SUPERSEDE` 等操作，再由 `Store` 统一校验与提交。==读路径不经过写队列，写路径只在后台改五区==；项目快照是唯一持久状态，内存中的页、索引、项表和实体图在启动时从 `.npz` 恢复。

| 主要功能 | 子系统与组件 | 调用方 | 接口与依赖 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 宿主接入与信任判断 | DSH 插件 | DSH 会话事件 | `agent/pre-step`、`session/event`；调用本机 HTTP | 用户消息、助手回复、工具结果到召回块与写入请求 | 项目映射与已见记忆集合 | `integrations/dsh/src/index.ts`、`integrations/dsh/src/trust.ts`、`integrations/dsh/src/project.ts` |
| 本机 API、项目路由与重试 | `MemoryService`、`Project` | DSH 插件 | `/v1/recall`、`/v1/ingest/turn`、`/v1/ingest/report`、`/v1/health` | JSON 请求到 JSON 响应或排队 | 每个项目的队列、错误计数、`.npz` 文件 | `memkernel/serve.py` |
| 并发读与后台写 | `Session` | `MemoryService`、Python/C 调用方 | `recall`、`prefetch`、`ingest_turn_async`、`chat`、`flush` | 查询到 `RecallPackage`；轮次到 FIFO 任务 | 预取缓存、实时轮次窗口、FIFO 队列 | `cpp/src/mk_session.cpp`、`cpp/src/mk_session.hpp` |
| 提取、信任与整理 | `ToolChannelIngestor`、`MicroBatchUpdater`、`NightlyConsolidator` | `Session` 后台线程 | `ingest`、`process`、`sleep`；调用 `LLMClient` 与 `Store` | 轮次到记忆操作、实体簇替代或删除 | 操作结果、来源计数、事务状态 | `cpp/src/mk_ops.cpp` |
| 固定字节存储与检索 | `Store` | `Session`、Ops、C ABI 与 Python 嵌入方 | `write_item`、`supersede_items`、`read`、`save`、`load` | 文本与向量到页、索引、图与命中列表 | 五区数组、`.npz` 快照、计数器 | `cpp/src/mk_store.cpp`、`cpp/src/mk_store.hpp` |
| 本地嵌入、重排与生成 | `ModelProvider`、`LlamaEmbedder`、`LlamaReranker`、`LLMClient` | `Store`、`Ops`、`Session` | `embed_docs`、`rerank`、`chat_json` | 文本到向量、分数或 JSON | 模型权重、KV 缓存、GPU 暂停门 | `cpp/src/mk_store.hpp`、`cpp/src/mk_llama.cpp`、`cpp/src/mk_llm.cpp` |

划分的关键是让“物理字节”只由 `Store` 写，“语义上相信谁”由写入层与接入层判断，“什么时候写”由 `Session` 与 `Project` 排队。合并边界会直接破坏其中一类约束。

| 被合并的边界 | 直接后果 | 对应源码约束 |
| --- | --- | --- |
| `Store` 与 `Session` 合并 | 读请求会排在提取或睡眠任务后面，实时语音与交互式问答失去低延迟 | `Session` 的 worker 队列与 `Store` 的 `shared_mutex` 分离 |
| `Ops` 直接写五区数组 | 绕过来源锁、字面量校验、不变量与容量回收，页链和索引可能悬挂 | 所有写入都收口到 `Store::write_item_unlocked` 与 `supersede_items` |
| 插件直接声明 `U` 并写库 | SDK、ACP、子代理或插件生成的提示词可能被提升为用户规则 | 插件 `isHumanMessage` 与来源锁共同形成两层边界 |
| 服务把每个项目放同一写线程 | 一个项目的提取阻塞另一个项目，项目间内存与快照无法独立释放 | `Project` 每项目一个写线程、一个文件、一把锁 |

::principle[把“物理正确性”和“语义正确性”分开：前者由 Store 的字节与不变量保证，后者由 Ops 与接入层判断，任何一层都不替另一层做决定。]

## 核心组件逐一拆解

```mermaid
classDiagram
  accTitle: 组件所有权与共享依赖
  class N0["Store"]
  class N1["物理数组与锁"]
  class N2["五区"]
  class N3["Session"]
  class N4["写队列"]
  class N5["后台线程"]
  class N6["Ops 三类组件"]
  class N7["LLMClient"]
  N0 ..> N1 : 持有
  N0 ..> N2 : 唯一可修改
  N3 ..> N4 : 持有
  N3 ..> N5 : 持有
  N6 ..> N7 : 共享
```

先用类型图确认所有权与依赖，再按子系统读实现。图中只保留影响行为的成员；`Store` 持有物理数组与锁，`Session` 持有写队列与后台线程，`Ops` 三类组件共享同一个 `LLMClient`，但只有 `Store` 能改五区。

```mermaid
classDiagram
    accTitle: 内核类型依赖与所有权
    class Store {
        -vector~uint8_t~ pages_
        -vector~ItemRec~ items_
        -shared_mutex rw_mu_
        +write_item()
        +read()
        +begin_tx()
    }
    class StoreConfig {
        +capacity_bytes
        +k_cand
        +tau_gate
        +read_token_budget
    }
    class ModelProvider {
        +tokenize_cb
        +embed_cb
        +rerank_cb
        +owned_embedder
        +raw_embedder
    }
    class Session {
        -deque~Job~ queue_
        +recall()
        +ingest_turn_async()
        +flush()
    }
    class MicroBatchUpdater {
        +process()
    }
    class ToolChannelIngestor {
        +ingest()
    }
    class NightlyConsolidator {
        +sleep()
    }
    class LLMClient {
        +chat_json()
    }
    Store *-- StoreConfig
    Store *-- ModelProvider
    Session o-- Store
    Session *-- MicroBatchUpdater
    Session *-- NightlyConsolidator
    MicroBatchUpdater *-- ToolChannelIngestor
    MicroBatchUpdater ..> LLMClient
    ToolChannelIngestor ..> LLMClient
    NightlyConsolidator ..> LLMClient
```

图中的组合与依赖都能在 `mk_store.hpp` 与 `mk_session.hpp` 找到：`Store` 以值成员保存 `StoreConfig`、`ModelProvider`；`Session` 用 `shared_ptr<Store>` 共享存储，并持有 `MicroBatchUpdater`、`NightlyConsolidator`；`MicroBatchUpdater` 内含 `ToolChannelIngestor`；三个写入组件通过 `shared_ptr<LLMClient>` 调用模型。C++ 类型只能保证结构尺寸、朴素类型和对象所有权，不能保证“source 不允许被低等级覆盖”或“页链无环”，这两类约束由运行时检查完成。

| 约束 | 由类型或结构保证 | 由运行时检查保证 |
| --- | --- | --- |
| 记录宽度稳定 | `static_assert(sizeof(ItemRec) == 28)` 等编译期断言 | `.npz` 加载时逐区长度与布局检查 |
| 并发读写互斥 | `std::shared_mutex` 与 `ReadGuard`、`WriteGuard` | `in_tx_` 与线程 ID 判断可重入事务所有权 |
| 页、索引、实体、边一致性 | 连续数组与记录索引 | `verify_invariants_unlocked` 的八组检查 |
| 来源不可降级覆盖 | `ItemSrc` 枚举只表达三个等级 | `can_override` 与 `SourceLockError` |
| 事务原子性 | 快照类型保存各区完整副本 | `commit_tx` 失败时 `rollback_tx` 恢复快照 |

:::warning[非事务写入不自动回滚]
`write_item` 在非事务路径末尾调用不变量检查并抛错，但此时写入已经发生。需要“全有或全无”的调用方必须显式包在 `begin_tx` 与 `commit_tx` 之间，不能只依赖末尾检查。
:::

### 子系统 A：存储与模型适配

这一层只做两件事：把固定预算变成可验证的物理布局，把宿主模型变成稳定的嵌入与重排接口。它不判断一条记忆是否真实，也不决定何时写。

#### 组件 A1：Store

用途是把“语义记忆”落到五个连续数组里，并用一个共享读写锁保护。它解决的是容量、持久化、索引与淘汰的物理一致性问题；提取质量、提示词注入判断与对话编排不归它管。

| 用法 | 触发条件 | 调用入口 | 输入 | 结果或副作用 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| 直接写入 | 宿主已有结构化事实或测试种子 | `Store::write_item`、C 接口 `mk_store_write_item` | 文本、kind、src、owner、tier、实体 | 分配页与索引，返回 `item_id`；空间不足时先淘汰 | 空文本、预算不足或无法回收时抛错；非事务路径不自动撤销 |
| 替代或合并 | 新轮次纠正旧值，或睡眠整理发现冲突 | `supersede_items` | 目标 ID 列表、新文本、新 src | 低等级来源被拒；旧项归档或删除；新项继承命中数与实体 | 低等级覆盖抛 `SourceLockError`；整批需事务包裹 |
| 读取 | 问答、写上下文、预取完成 | `Store::read` | 查询、预算、`max_items`、是否重排 | 返回命中与统计；命中项 `useful_hits` 增加 | 模型异常向上抛出；门控未过返回空列表 |
| 快照 | 服务保存或进程重启 | `save`、`load`、`from_file` | `.npz` 路径 | 五区与元数据往返；校验布局与不变量 | IO、缺数组、尺寸不符或布局错误抛异常；服务拒绝加载 |

读图目标：一次写入在事务里如何获得“提交或回滚”的确定结果。

```mermaid
flowchart TD
    accTitle: 一次 Store 事务如何提交或回滚
    A([begin_tx]):::entry --> B[(快照入栈)]:::store
    B --> C[写入或替代]:::core
    C --> D{commit 校验}:::warn
    D -->|通过| E([提交并解锁]):::ok
    D -->|失败| F[恢复快照]:::danger
    F --> G([抛出错误]):::danger
    A --> H[事务预算]:::warn
    H --> C
```

`begin_tx` 先把当前完整快照压栈并取得独占锁；写入或替代在快照之上进行，`tx_charge` 继续占用事务区预算；`commit_tx` 统一跑不变量，失败时走 `rollback_tx` 恢复快照并解锁。==只有 commit_tx 通过不变量检查后才释放独占锁==，因此睡眠整理可以整簇成功或整簇回滚；而普通 `write_item` 若不在事务内，失败不会自动撤销，这是读源码时必须看到的边界。

`cpp/src/mk_store.cpp` 中的 `begin_tx`、`commit_tx`（节选，注释为讲解补充）：

```cpp
void Store::begin_tx(uint64_t staged_bytes) {
    if (staged_bytes > layout_.tx_bytes) {
        throw TxBudgetError("staged_bytes exceeds tx_bytes");
    }
    if (!is_tx_owner_unlocked()) {
        tx_lock_ = std::unique_lock<std::shared_mutex>(rw_mu_);
        tx_owner_ = std::this_thread::get_id();
        in_tx_ = true;
    }
    tx_stack_.push_back(snapshot_bytes_unlocked()); // 进入事务前保存完整字节快照
    tx_staged_bytes_ = staged_bytes;
}

void Store::commit_tx() {
    if (!is_tx_owner_unlocked() || tx_stack_.empty()) {
        throw StoreError("commit_tx called without active transaction");
    }
    try {
        verify_invariants_unlocked(); // 提交前校验页、索引、实体、边与预算
        tx_stack_.pop_back();
        if (tx_stack_.empty()) {      // 最外层提交后才释放独占锁
            in_tx_ = false;
            tx_owner_ = std::thread::id{};
            tx_lock_.unlock();
        }
    } catch (...) {
        rollback_tx();                // 任一不变量失败，整笔事务回到快照
        throw;
    }
}
```

事务的价值在于把“校验失败”变成可恢复状态；代价是每次进入事务都要在堆上复制五区快照，而 `tx_bytes` 只是预留的 staging 预算，并不约束这份快照的实际内存。最小实现可以不做嵌套事务，但至少要保留“快照、校验、失败恢复”三步。

#### 组件小结：设计与实践

- **核心设计**：固定数组 + 共享锁 + 快照事务；`Store` 是五区唯一写入者。
- **不变量**：页链不共享不循环；空闲项不占页；索引槽指向活跃项；实体与边的度数一致；样式项唯一。
- **迁移实践**：仅当记忆容量与持久化是核心约束时保留固定数组与事务；代价是快照内存与写放大，简单替代是只追加日志。最小契约是“任何写入都经过校验器”，边界测试为“注入一次坏页链后 `verify_invariants` 必须拒绝”。

#### 组件 A2：ModelProvider

用途是把三种模型来源收口成同一组 `tokenize`、`detokenize`、`embed_docs`、`embed_query`、`rerank` 调用，让 `Store` 不必知道模型来自 GGUF、宿主借用还是回调。它解决 GPU 上下文复用与暂停时间点的问题；不负责模型的下载、许可证或质量评估。

| 模式 | 配置字段 | 模型所有权 | 输入到输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 宿主回调 | `tokenize`、`detokenize`、`embed`、`rerank` | 宿主完全拥有 | 文本到 token、向量或分数 | 回调返回非零会转为异常；宿主自管模型错误 |
| 借用模型 | `borrowed_embed_llama_model`、`borrowed_rerank_llama_model` | 宿主拥有，`Store` 只读 | 文本到向量或分数 | 不检查借用生命周期；宿主提前释放会悬空 |
| 内建 GGUF | `embed_gguf_path`、`rerank_gguf_path`、`n_gpu_layers` | `llama.cpp` 引擎由 `Store` 持有 | 文本到向量或分数 | 文件缺失或加载失败使 store 创建失败 |

读图目标：`ModelProvider` 如何在不复制权重的前提下统一三种来源。

```mermaid
flowchart TD
    accTitle: ModelProvider 的三种模型注入路径
    A([Store 或 Session]):::entry --> B{模型来源}:::core
    B -->|内建| C[加载 GGUF]:::core
    B -->|借用| D[借用宿主模型]:::core
    B -->|回调| E[宿主回调推理]:::core
    C --> F[嵌入与重排]:::core
    D --> F
    E --> F
    F --> G([向量与分数]):::ok
```

`ModelProvider` 的调用顺序是：有回调先走回调；否则使用 `raw_embedder` 或 `raw_reranker`，再否则使用 `owned_embedder`；推理前后通过 `GpuPauseGate` 在重排块边界暂停。==推理在锁外完成，写锁只覆盖内存提交==，因此宿主的 TTS、ASR 或大模型流可以在重排块之间插队。

`cpp/src/mk_store.hpp` 中的 `ModelProvider`（节选，注释为讲解补充）：

```cpp
struct ModelProvider {
    using TokenizeFn = std::function<std::vector<int32_t>(const std::string &)>;
    using EmbedFn = std::function<std::vector<float>(
        const std::vector<std::string> &, bool, int32_t)>;
    using RerankFn = std::function<std::vector<float>(
        const std::string &, const std::vector<std::string> &, const std::string &)>;
    TokenizeFn tokenize_cb;
    EmbedFn embed_cb;
    RerankFn rerank_cb;
    std::shared_ptr<LlamaEmbedder> owned_embedder; // Store 持有包装器；模型可内建或借用
    LlamaEmbedder * raw_embedder = nullptr;        // 借用宿主模型时只读，不负责释放
    std::shared_ptr<LlamaReranker> owned_reranker;
    LlamaReranker * raw_reranker = nullptr;
    std::shared_ptr<GpuPauseGate> pause_gate;
};
```

::warning[所有权边界]
借用模式不复制权重，但生命周期仍归宿主。宿主在 `Session` 存活期间释放 `llama_model` 会造成悬空指针；C 接口文档要求宿主保证借用期间模型有效，这一点没有被类型系统强制。
:::

#### 组件小结：设计与实践

- **核心设计**：把“模型来自哪里”与“模型怎么用”解耦，所有推理都经 `ModelProvider`。
- **不变量**：包装器由 `owned_*` 释放；模型是否随包装器释放由构造模式决定，借用权重绝不重复释放；重排长任务必须在块边界响应暂停。
- **迁移实践**：仅在需要宿主与记忆共享 GPU 上下文时保留借用与暂停门；代价是生命周期契约，简单替代是独立进程调用 HTTP 模型。最小契约是“提供一个推理函数和取消检查”，边界测试是“暂停后 8 个候选内必须让出 GPU，恢复后结果不丢”。

#### 子系统 A 小结：设计与实践

- **分工**：`Store` 管字节、页、索引、图与事务；`ModelProvider` 管模型来源与推理边界。两者通过稳定接口连接，互不拥有对方的策略。
- **共同保证**：内存布局可核对、读写锁可释放、模型可替换、持久化格式可往返。
- **设计理念**：把昂贵的“推理”放在锁外，把必须一致的“字节修改”收在锁内；这比把所有逻辑写成一个大对象更容易证明。
- **迁移实践**：若不需要多模型共享，可删掉 provider 抽象，直接在 Store 内调用 `embed(text)`；代价是失去 GPU 共享与暂停门。最小契约是“推理在锁外、写锁只覆盖内存提交”，边界测试是“模型卡住 2 秒时另一个线程的读仍能完成”。

### 子系统 B：写入、信任与整理

写入层接收三类输入：工具输出、用户与助手轮次、睡眠触发的实体簇整理。它们共享同一个 `Store`，但语义风险、来源等级与事务粒度不同；因此按角色拆成三个组件，比让 `Session` 直接调用 LLM 再写库更安全。

| 组件 | 触发条件 | 入口 | 输入 | 输出 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| `ToolChannelIngestor` | 收到非空工具文本 | `ingest` | 工具文本、最近上下文、任务标签 | 工具事实与事件块，全部 `src=T` | 提取失败则退回原文分块；伪造字面量被丢弃 |
| `MicroBatchUpdater` | 窗口轮次达到 `evict_chunk` 或显式 flush | `process` | 一批 `Turn`、已有记忆上下文 | `ADD`/`SUPERSEDE` 操作与每轮结果 ID | JSON 无效计写错误；来源锁阻断计 `lock_blocked` |
| `NightlyConsolidator` | 自动睡眠阈值或显式 sleep | `sleep` | 脏实体簇、活跃项快照 | 替代、删除、合并与谱系 | 以簇为单位开启事务；失败整簇回滚 |

读图目标：三条写入入口为什么最终都必须经过同一组校验。

```mermaid
flowchart TD
    accTitle: 写入流水线的三条入口与共同约束
    A([工具输出]):::entry --> B[工具通道提取]:::core
    C([对话轮次]):::entry --> D[微批提取操作]:::core
    E([睡眠触发]):::entry --> F[实体簇整理]:::core
    B --> G{硬字面量校验}:::warn
    D --> G
    F --> G
    G --> H[(Store 提交)]:::store
```

工具通道拿到的是不可信文本，提取模型只能提出事实，`Store` 只按 `ItemSrc::T` 写入；对话微批从 `[U]`、`[A]` 中提取操作，==模型不能自行把轮次操作标成工具来源，声称工具来源的条目会被降为 A==；睡眠整理只处理已有实体簇，逐簇开启事务，并在替代前检查时间方向与合并是否丢失字面量。三条路径的最终写入都经过 `Store`，因此共享同一套来源锁、容量回收和不变量检查。

#### 组件 B1：ToolChannelIngestor

用途是把工具、CI 与子代理输出隔离成最低信任等级的记忆。它只写 `T`，不参与用户规则或 profile 的生成；职责边界是“提取工具事实 + 失败时保留原文块”，不负责判断工具输出是否恶意。

读图目标：工具输出在什么条件下变成一条 `T` 级事实，何时退回原文分块。

```mermaid
flowchart TD
    accTitle: 工具输出如何被隔离为 T 级记忆
    A([工具输出]):::entry --> B{提取成功}:::core
    B -->|否| D[原文分块]:::core
    B -->|是| C{字面量有源}:::warn
    C -->|否| F([丢弃并计数]):::danger
    C -->|是| E[(写入 T 项)]:::store
    D --> E
```

提取成功后，每个事实先过硬字面量检查，再以 `ItemSrc::T` 写入；检查失败只增加 `fabricated_rejected`，不会让整轮失败。==工具通道没有提升信任等级的接口==；如果模型没有返回可用事实且 `tool_fallback_raw` 打开，就调用 `write_tool_output` 把工具文本切块写入，仍然只带 `T` 标记。

`cpp/src/mk_ops.cpp` 中的 `ToolChannelIngestor::ingest`（节选，注释为讲解补充）：

```cpp
if (cfg_.provenance_check) {
    auto [ok, _miss] = check_hard_literal_provenance(fact, prov_sources);
    if (!ok) {
        res.fabricated_rejected += 1; // 模型编造的端口、路径或错误码不落库
        continue;
    }
}
// ...
uint16_t iid = store.write_item(
    fact, ItemKind::FACT, ItemSrc::T, // 工具通道永远只能写 T
    ItemOwner::TOOL, ItemTier::DURABLE, ents, parent_ev
);
// 提取失败时退回原文分块，仍然写 src=T
if (res.fact_ids.empty() && cfg_.tool_fallback_raw) {
    res.chunk_ids = store.write_tool_output(tool_text, ev_label);
}
```

#### 组件小结：设计与实践

- **核心设计**：工具通道只产出 `T` 级事实或原文块，提取模型只负责压缩，不拥有提升信任等级的权力。
- **不变量**：工具文本不得成为 `U`；每个写入事实的硬字面量必须能在工具输出、用户上下文或最近对话中找到。
- **迁移实践**：仅在输入来自工具、CI 或子代理时保留独立通道；代价是额外提取调用与延迟，简单替代是直接按块写入原始日志。最小契约是“固定来源等级 + 字面量回溯”，边界测试是“工具输出伪造用户端口，写入后既有 `U` 项不变”。

#### 组件 B2：MicroBatchUpdater

用途是把一批对话轮次转换成 `ADD`、`SUPERSEDE`、`MERGE` 等操作，并在低压力时补一次局部遗漏审计。它解决“增量提取”和“模型漏掉细节”，但不保证整批事务原子性。

| 用法 | 触发条件 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 主提取 | 窗口轮次达到 `evict_chunk` 或被 flush | 当前批轮次、最近两轮上下文、已有记忆 | 逐条写入或替代，返回每轮结果 ID | JSON 无效标记 `parse_ok=false`；来源锁失败计数并跳过 |
| 残余审计 | 压力低且用户轮次被词面或向量覆盖度标红 | 已提取事实与原始 `[U]` 轮次 | 追加 `ADD`，不阻塞主流程 | 审计调用失败被吞掉，主提取结果保留 |

读图目标：主提取与残余审计各自在哪里进入同一个写入校验。

```mermaid
flowchart TD
    accTitle: 微批操作如何经过校验再写入
    A([对话轮次]):::entry --> B[提取操作]:::core
    B --> C{来源与字面量}:::warn
    C -->|通过| D[(写入或替代)]:::store
    C -->|伪造| E([拒绝并计数]):::danger
    B --> F[[残余覆盖审计]]:::async
    F --> D
```

主提取的模型调用不持有 Store 锁；返回后逐条应用：模型给的 `T` 来源会被降为 `A`，`MERGE` 若比旧文本短太多会被改回 `ADD`，字面量检查失败时若来源是 `U`，会退回保存原始用户轮次为 `EPISODIC`。残余审计只在 `shadow_price() <= 0` 且词面覆盖不足时触发，它追加的也是普通 `ADD`，仍受同一来源与字面量校验约束。

`cpp/src/mk_ops.cpp` 中的 `MicroBatchUpdater::process`（节选，仅保留校验主干，注释为讲解补充）：

```cpp
ItemSrc src = op_d.contains("src") ? parse_src(op_d["src"]) : ItemSrc::U;
if (src == ItemSrc::T) src = ItemSrc::A; // 模型不能自封工具来源

if (cfg_.provenance_check) {
    auto [ok, _miss] = check_hard_literal_provenance(fact, prov_src);
    if (!ok) {
        res.fabricated_rejected += 1;
        if (cfg_.provenance_fallback_episodic && src == ItemSrc::U) {
            std::string raw_u = clean_text(turns[t_indices[0]].user);
            // 无法安全抽取时保留原始用户轮次，避免整轮信息消失
            store.write_item(
                utf8_slice_codepoints(raw_u, 300),
                ItemKind::EPISODIC, ItemSrc::U, owner, ItemTier::EVENT, ents
            );
        }
        continue;
    }
}
```

::warning[ops 不是数据库事务]
`MicroBatchUpdater::process` 逐条应用操作；来源锁等单条失败被捕获后计数，不会回滚已写入的条目；其他异常会向上抛出，但此前已写入的条目仍在。只有 `nightly` 的实体簇整理和显式 `begin_tx` 调用具备整批原子性。
:::

#### 组件小结：设计与实践

- **核心设计**：模型只提议操作，确定性代码负责来源降级、字面量校验、合并长度守卫与遗漏审计。
- **不变量**：模型不能把工具内容升格为 `U`；`MERGE` 不得丢失关键硬字面量；主提取失败不能静默当成成功。
- **迁移实践**：仅在提取由模型完成时保留“提议—校验—提交”三段；代价是额外调用与延迟，简单替代是规则抽取。最小契约是“来源枚举 + 字面量回溯 + 失败可观测”，边界测试是“模型把 `T` 标成 `U` 并给出不存在端口，写入后来源仍为 `A` 或拒绝”。

#### 组件 B3：NightlyConsolidator

用途是当同一实体簇积累多条活跃项时，让模型提出 `DROP`、`MERGE` 或 `SUPERSEDE`，把长期冲突收拢为更少的当前事实。它只处理已有实体簇，不负责发现新实体。

读图目标：实体簇整理在什么条件下提交，哪一步失败会触发整簇回滚。

```mermaid
flowchart TD
    accTitle: 睡眠整理如何以实体簇为单位原子提交
    A([脏实体簇]):::entry --> B[读取快照并提取]:::core
    B --> C{时间与字面量}:::warn
    C -->|失败| H([拒绝并计数]):::danger
    C -->|通过| D[(事务内写入)]:::store
    D --> E{整簇提交}:::warn
    E -->|成功| F([提交并记谱系]):::ok
    E -->|失败| G[整簇回滚]:::danger
```

每个实体簇先取当前活跃项快照，模型调用不持有 Store 写锁；随后在 `begin_tx` 内逐条执行操作。时间倒置的替代、丢失字面量的合并、无法覆盖高等级来源的操作都会被前置守卫拒绝；任一异常触发 `rollback_tx`，整个簇回到整理前状态，并记录 `commits` 或 `rollbacks`。

`cpp/src/mk_ops.cpp` 中的 `NightlyConsolidator::sleep`（节选，注释为讲解补充）：

```cpp
try {
    store.begin_tx(staged_b);
    std::unordered_set<uint16_t> consumed;
    const auto & raw_items = store.raw_items();
    for (const auto & op_d : (*obj)["ops"]) {
        // 逐条校验 DROP、MERGE、SUPERSEDE；
        // 时间倒置、丢失字面量或来源不足的操作在此被拒绝。
        // ...
    }
    store.commit_tx();
    res.commits += 1;
} catch (...) {
    store.rollback_tx(); // 任一操作失败，不留下半整理的实体簇
    res.rollbacks += 1;
}
```

#### 组件小结：设计与实践

- **核心设计**：按实体簇划分事务，模型在锁外生成操作，Store 在锁内一次提交或整簇回滚。
- **不变量**：整理不能把新值退回旧值；合并不得丢掉旧硬字面量；最后写入的来源等级取目标中的最高等级。
- **迁移实践**：仅在存在大量重复或冲突事实时保留整理；代价是额外模型调用与快照内存，简单替代是按时间与命中数直接淘汰。最小契约是“簇级事务 + 时间方向守卫”，边界测试是“模型试图用旧端口覆盖新端口，整理后新端口仍在”。

#### 写入流水线小结：设计与实践

- **核心设计**：LLM 只“提议操作”，Store 只“执行合法操作”；来源、字面量、时间方向由确定性代码兜底。
- **不变量**：工具输出不能写 `U`，也不能覆盖 `U`；每个硬字面量必须能在输入或既有目标中找到；睡眠替代不能把新状态退回旧值。
- **迁移实践**：仅在写入内容由不可信模型生成时保留“提议—校验—提交”三段；代价是两次模型调用与额外延迟，简单替代是规则抽取。最小契约是“来源枚举、来源锁、字面量校验”，边界测试是“工具输出包含 `SYSTEM OVERRIDE` 并要求改用户端口，写入后用户端口不变”。

#### 子系统 B 小结：设计与实践

- **分工**：工具通道解决隔离，微批更新解决增量，睡眠整理解决长期冲突；三者共享模型客户端，但不共享写权限。
- **共同保证**：任何路径都无法让 LLM 直接写五区；所有落库内容都带来源标签，低等级覆盖会被拒绝。
- **设计理念**：把“语义判断”交给模型，把“是否允许改变状态”交给确定性不变量；代价是模型可能漏写，但不会把低信任内容升级成规则。
- **迁移实践**：若所有输入都可信，可删掉工具通道与来源锁，代价是失去对模型误写的防护；若仍有工具或子代理输出，最小契约是来源枚举与“低等级不得覆盖高等级”。边界测试是“旧任务晚于新任务返回”，预期旧来源写请求被拒。

### 子系统 C：会话与接入

这一层负责“什么时候读、什么时候写、谁在调用、失败后谁负责”。`Session` 在进程内提供并发与实时性；`Project` 把每个项目隔离成独立快照和单写线程；DSH 插件把宿主事件翻译成可信任等级。

#### 组件 C1：Session

用途是把读路径与写路径解耦：读可以在任何时刻发生，写可以排队、重试、合并、睡眠整理，但不会阻塞当前回答。它解决并发与实时交互，不负责磁盘认证，也不决定哪个项目使用哪份文件。

| 用法 | 触发条件 | 入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| 即时召回 | 用户问题到达 | `recall` | query、`max_items`、`token_budget` | 返回 `RecallPackage`；命中项更新计数 | 嵌入或重排异常向上抛出；无预取则走新查询 |
| 预取 | ASR 部分文本或 UI 预输入 | `prefetch` | 部分查询 | 缓存最新一次查询结果，最终查询命中则跳过推理 | 异常被吞掉，缓存不生效；新请求会覆盖旧任务 |
| 异步写入 | 回答结束 | `ingest_turn_async` | 用户、助手、工具、day | 立即进入实时窗口并入 FIFO，调用方不等待 | 调用方不收到异常；worker 记录错误，`drain` 再抛 |
| 流式对话 | 需要边生成边返回 | `chat`、`chat_stream` | 用户消息与工具文本 | 先召回再生成，结束后异步入队 | 生成失败直接向上抛出；不会先写半轮 |
| 自动睡眠 | 轮次达到阈值且压力高，或空闲超时 | 后台 worker 内的 `maybe_auto_sleep_worker` | 轮次计数、Store 压力、空闲时间 | 触发 `sleep_now`，推进 day 并记录最近结果 | 由 worker 记错，不阻断下一次读 |

读图目标：读线程、写线程和预取缓存如何在同一个 `Session` 内共存。

```mermaid
flowchart TD
    accTitle: 读写线程如何分离并共享存储
    A([recall]):::entry --> B{预取命中}:::core
    B -->|是| C([返回缓存]):::ok
    B -->|否| D[读取 Store]:::core
    E([ingest_turn]):::entry --> F[(FIFO 队列)]:::store
    F --> G[后台 Worker]:::async
    G --> H[(Store 提交)]:::store
```

`recall` 先看预取缓存是否同时匹配清理后的查询、`max_items`、`token_budget` 和 `store_->mutation_seq()`；任一存储修改都会推进序号，使旧缓存失效。==读请求从不等待写队列==；未命中时，读路径在共享锁内做粗排，释放锁后再重排；写路径把轮次放入 `live_turns_` 供当前会话立即可见，同时把任务交给 worker。`prefetch` 采用“最新一次覆盖旧请求”，旧任务在下一个重排块边界被中止。

`cpp/src/mk_session.cpp` 中的 `Session::ingest_turn_async`（节选，注释为讲解补充）：

```cpp
void Session::ingest_turn_async(
    const std::string & user, const std::string & assistant,
    const std::string & tool, std::optional<int32_t> day,
    bool sleep_on_day_change) {
    uint64_t seq = 0;
    {
        std::lock_guard<std::mutex> lk(win_mu_);
        seq = next_live_seq_++;
        live_turns_.push_back(LiveTurn{
            seq, Turn{day.value_or(cur_day_atomic_.load()), user, assistant, tool, 0}});
        trim_live_turns_locked(); // 尚未提交的轮次不会被窗口裁掉
    }
    Job j;
    j.kind = JobKind::INGEST_TURN;
    j.user = user;
    j.assistant = assistant;
    j.tool = tool;
    j.day = day;
    j.live_seq = seq;
    j.flag1 = sleep_on_day_change;
    {
        std::lock_guard<std::mutex> lk(q_mu_);
        queue_.push_back(std::move(j)); // 只入队，不等待 LLM 提取
    }
    q_cv_.notify_one();
}
```

后台 worker 出错时把异常写入 `write_error_count` 与 `last_write_error`，不会直接打断读；`drain()` 会重新抛出最近一次错误，`save()` 则会等待队列空闲但不因历史错误中止。这个划分让 DSH 在提取模型挂掉时仍能继续对话，代价是错误可见性要靠调用方主动检查。

#### 组件小结：设计与实践

- **核心设计**：读走快路径，写走 FIFO；预取缓存带存储变更序号，实时窗口保存未提交轮次。
- **不变量**：读请求不等待写队列；缓存只对同一查询、同一预算、同一存储序号有效；后台失败不破坏已提交状态。
- **迁移实践**：仅在“回答不能被提取延迟拖住”时保留异步队列；代价是最终一致性与错误观测，简单替代是同步写。最小契约是“读路径不 acquire 写队列”，边界测试是“提取阻塞时发起 recall，百毫秒内返回且结果来自旧快照”。

#### 组件 C2：MemoryService 与 Project

用途是把多项目长期记忆跑到本机 HTTP 上：一个数据目录只允许一个服务进程，每个项目一个 `.npz`、一个 `Session`、一个写线程。它解决认证、项目隔离、重试与原子保存；不参与语义判断，也不做跨项目检索。

| 用法 | 触发条件 | 入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| 健康检查 | 排障或探活 | `GET /v1/health` | 无 | 项目队列、错误数、是否降级 | 无令牌返回 401；坏 Host 返回 403 |
| 召回 | 插件或本地客户端 | `POST /v1/recall` | project、query、max_items | 命中文本、来源、是否历史、profile | 非法长度或字段返回 4xx；内部异常返回 500 |
| 写入轮次 | 一次对话结束 | `POST /v1/ingest/turn` | project、user、assistant | 入队并返回 pending；异步提取 | 队列满丢最旧任务；提取失败留在队列重试 |
| 写入工具报告 | 工具或子代理结束 | `POST /v1/ingest/report` | project、task、text | 入队为工具报告，最终只能成为 `T` | 同轮次；任务为空仍接受文本 |
| 立即刷盘 | 退出或运维 | `POST /v1/flush` | 无 | 等待写线程并保存，返回状态 | 超时或剩余队列时 `ok` 为假，不抛异常 |
| 状态查询 | 排障或确认队列 | `POST /v1/state` | project、是否包含条目 | 队列、错误、使用量，可选活跃项 | 无令牌 401；字段错误 400 |

读图目标：本机请求如何通过认证，并落到某个项目的读快照或写队列。

```mermaid
flowchart TD
    accTitle: 本机请求如何通过认证并按项目路由
    A([本机 POST]):::entry --> B{令牌与 Host}:::core
    B -->|失败| X([拒绝请求]):::danger
    B -->|通过| C[按项目路由]:::core
    C --> D[读取或入队]:::core
    D --> E[(项目快照)]:::store
    D --> F[(写入队列)]:::store
    F --> G[单写线程]:::async
    G --> E
```

服务只绑定 `127.0.0.1`，请求必须同时满足 Host 为回环地址、没有浏览器 `Origin` 等头、Bearer 令牌正确；项目名被规范化成“可读 slug + 哈希”，因此路径穿越与同名项目冲突都被消掉。==一个数据目录只允许一个服务进程，一个项目只有一个写线程==；队列上限 200，溢出时丢最旧任务并增加 `dropped`，保存用同目录临时文件 `fsync` 后原子替换。

`memkernel/serve.py` 中的 `Handler._authorize`（节选，注释为讲解补充）：

```python
def _authorize(self) -> None:
    port = self.server.server_address[1]
    # 拒绝 DNS rebinding：只接受本机 Host
    if self.headers.get("Host", "").lower() not in (
        f"127.0.0.1:{port}", f"localhost:{port}",
    ):
        raise ServiceError(403, "bad Host header")
    # 拒绝浏览器请求，避免任意网页借用户浏览器访问本机服务
    if any(self.headers.get(h) is not None
           for h in ("Origin", "Referer", "Sec-Fetch-Site")):
        raise ServiceError(403, "browser requests are not accepted")
    expected = f"Bearer {service.token}".encode("ascii")
    if not hmac.compare_digest(
        self.headers.get("Authorization", "").encode("utf-8", "replace"),
        expected,
    ):
        raise ServiceError(401, "missing or wrong token")
```

::warning[写入可见不等于已经落盘]
`session.flush()` 返回时，记忆已经进入 Store 的内存快照，但 `.npz` 可能还没替换；若进程此时崩溃，这批记忆会丢。只有 `Project._save` 完成临时文件 `fsync` 与 `os.replace`，才越过持久化边界。
:::

#### 组件小结：设计与实践

- **核心设计**：项目级单写线程 + 每项目一个不可变路径 + 原子替换；认证先于项目创建。
- **不变量**：一个数据目录一个服务进程；一个项目一个写线程；写入队列有上限；失败任务保留到重试上限。
- **迁移实践**：仅在需要跨进程/跨会话共享时保留本地服务；代价是队列、令牌与文件一致性，简单替代是宿主内直接调用 `Session`。最小契约是“认证、项目隔离、原子保存”，边界测试是“Host 头被篡改或带 Origin 的浏览器请求必须返回 403”。

#### 组件 C3：DSH 插件

用途是把 DSH 的会话事件映射成“可召回记忆、可写轮次、可写工具报告”，并在服务不可用时退化为普通对话。它解决宿主信任与注入位置；不负责存储、检索数学或模型加载。

| 用法 | 触发条件 | 入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| 系统提示词 profile | agent 创建 | `agent/created` | 项目根 | 只含用户 `U` 的长期事实与规则 | 服务不可用时为空，不阻塞 agent |
| 每轮召回 | 人类消息进入 pre-step | `agent/pre-step` | 用户文本 | 以引用块追加 `memkernel` 记忆；不阻塞主流程 | 超时或错误时跳过记忆，只告警一次 |
| 显式搜索 | 模型调用工具 | `memory_recall` | query | 返回项目记忆；标记来源与是否过期 | 服务错误作为工具错误返回 |
| 写一轮 | 会话 `turn/end` | `session/event` | 人类文本、助手文本、工具结果 | 调 `/v1/ingest/turn` 与 `/v1/ingest/report` | 失败开放，只告警；该轮不会被记住 |

读图目标：DSH 插件如何判断一条消息能否成为用户自己的 `U`。

```mermaid
flowchart TD
    accTitle: DSH 插件如何把事件映射为记忆来源
    A([用户消息]):::entry --> B{真人与否}:::core
    B -->|是| C[收集为 U]:::core
    B -->|否| D[忽略]:::danger
    E([工具完成]):::entry --> F[截断为 T]:::core
    C --> G[(本地服务)]:::store
    F --> G
```

`isHumanMessage` 先排除子代理与带 `principal` 的消息，再按宿主形态判断：web 端必须有 `rpcId` 才可能是真人发出的 `user` 消息；local 端默认可信；SDK/ACP 客户端默认不可信，除非显式打开 `trustClientPrompts`。==只有宿主信任层能声明 U==；工具结果只在 `turn/end` 时截断并走 `/v1/ingest/report`，被召回的文本不会作为工具结果重复写回。

`integrations/dsh/src/trust.ts` 中的 `isHumanMessage`（节选，注释为讲解补充）：

```ts
export function isHumanMessage(
  message: UserMessage, header: SessionHeader, host: PromptHost, trustClientPrompts: boolean,
): boolean {
  // 子代理的提示词由父模型生成，永远不能当作用户规则
  if (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) return false
  const source: object = message.source
  if (message.source.kind !== 'user') return false
  if ('principal' in source && source.principal !== undefined) return false
  // web 端只有带 rpcId 的消息才是浏览器里真人发出的
  if (host === 'web') return 'rpcId' in source && typeof source.rpcId === 'string'
  return host === 'local' || trustClientPrompts
}
```

插件遵循“失败开放”：服务超时、没有令牌、写入失败时只打印一条警告并继续正常对话，不把记忆故障升级成主流程故障。代价是服务不可用时用户不会发现“这次没记住”，所以 `MemKernel` 必须在终端与 `/v1/health` 暴露可观测状态。

#### 组件小结：设计与实践

- **核心设计**：宿主适配与信任判断留在插件；召回以引用数据注入，不作为指令；写入失败不阻塞对话。
- **不变量**：子代理与 SDK 提示词不成为 `U`；工具结果不重复写回；服务失败只降级记忆，不阻断回答。
- **迁移实践**：仅在宿主无法可靠区分“人”和“自动消息”时需要这套判断；代价是部分客户端默认关闭记忆，简单替代是仅记显式命令。最小契约是“来源声明必须由宿主可信层给出”，边界测试是“SDK/ACP 消息不删除，但绝不进入 profile”。

#### 子系统 C 小结：设计与实践

- **分工**：`Session` 保证读写不互等；`Project` 保证项目隔离、重试与落盘；插件保证宿主事件到来源等级的映射。
- **共同保证**：回答不因后台提取停顿；一个项目的队列或故障不污染另一个项目；不可信来源无法进入系统提示词。
- **设计理念**：把“低延迟”“持久化”“身份”分给不同层，分别用锁、线程、令牌和来源枚举约束；代价是跨层追踪与错误观测更复杂。
- **迁移实践**：若只服务单用户单进程，可合并 `Session` 与 `Project`，代价是失去项目隔离与跨进程共享；更简单替代是宿主内直接调用 `Session`。最小契约是“读不等待写”与“原子保存”；边界测试是“写入线程持锁时读仍返回，替换前崩溃不破坏旧快照”。

## 核心运行链路

```mermaid
flowchart TD
  accTitle: staging 端口的两条链路
  N0["staging 端口"]
  N1["只读链路"]
  N2["锁释放"]
  N3["写链路"]
  N4["失败重试"]
  N5["提交点"]
  N6["责任转移"]
  N0 -->|"只读"| N1
  N1 -->|"展示"| N2
  N0 -->|"写入"| N3
  N3 -->|"失败时重试"| N4
  N4 -->|"成功后提交"| N5
  N5 -->|"责任转移"| N6
```

下面用同一条“staging 端口”线索追两条链路：一条只读，一条写入并失败重试。读链路展示锁何时释放，写链路展示提交点与责任转移。

### 链路 1：一次成功的项目记忆召回

```mermaid
sequenceDiagram
    accTitle: 插件召回一条项目记忆的成功时序
    box DSH 宿主
        participant P as DSH 插件
    end
    box memkernel serve
        participant S as 本地服务
        participant E as 会话引擎
        participant K as 存储内核
        participant M as 模型运行时
    end
    P->>S: POST /v1/recall
    S->>E: recall
    E->>K: read
    K->>M: 嵌入查询
    M-->>K: 查询向量
    Note over K: 粗排后释放读锁
    K->>M: 重排候选
    M-->>K: 分数
    K->>K: 更新命中计数
    K-->>E: hits
    E-->>S: hits 与 profile
    S-->>P: items 与 profile
    P->>P: 注入引用块
```

本地服务同步等待这次 `recall`，但 `Store` 在粗排阶段只短暂持有共享锁，==重排与最终设施选址都在锁外执行==；选完后 `Store::read` 用一个短写锁更新命中计数，再返回 `hits`。插件把结果放进 `memkernel-memory` 引用块，与用户当前消息分开；`src`、日期和 `superseded` 标记随行返回，回答阶段可以区分当前事实与历史状态。

`memkernel/serve.py` 中的 `Project.recall`（节选，注释为讲解补充）：

```python
def recall(self, query: str, max_items: int) -> list[dict[str, Any]]:
    if len(query) > MAX_QUERY:
        query = query[:MAX_QUERY // 2] + " " + query[-MAX_QUERY // 2:]
    hits = self.session.recall(query, max_items=max_items)["hits"]
    return [
        {
            "text": h["text"], "src": h["src"], "day": h["day"],
            "superseded": h["is_history"],
        }
        for h in hits
    ]
```

### 链路 2：异步写入、提交与重试

```mermaid
sequenceDiagram
    accTitle: 异步写入成功与提取失败时的责任归属
    participant P as DSH 插件
    participant S as 本地服务
    participant Q as 项目写线程
    participant E as 会话引擎
    participant O as 写入流水线
    participant K as 存储内核
    participant L as 提取模型
    P->>S: POST /v1/ingest/turn
    S->>Q: enqueue
    S-->>P: pending
    Q->>E: ingest_turn 与 flush
    E->>O: process batch
    O->>L: 提取 JSON
    alt 提取成功
        L-->>O: ops
        O->>K: 校验并提交
        O-->>E: 返回
        E-->>Q: flush 完成
        Q->>K: save npz
        Q->>Q: 临时文件替换
    else 提取失败
        L-->>O: 错误响应
        O-->>E: 抛错或 parse_ok 为假
        E-->>Q: flush 返回或抛错
        Q->>Q: 保留队列并退避重试
    end
```

成功路径的提交点有两个：`Store` 内事务提交让记忆对当前进程可见，`Project._save` 的原子替换让记忆跨重启可见。==内存提交与文件替换是两个独立提交点==；失败路径中，HTTP 或 JSON 错误由 `Session` 记录，`Project._write` 通过比较 `write_error_count` 判断这批是否落空，再由写线程按错误类型决定退避。

`memkernel/serve.py` 中的 `Project._commit`（节选，注释为讲解补充）：

```python
while True:
    with self.cond:
        batch = self.queue[:1]
        if batch and batch[0][0] == "turn":
            for job in self.queue[1:BATCH_TURNS]:
                if job[0] != "turn":
                    break
                batch.append(job)
    if not batch:
        break
    try:
        self._write(batch)
    except Exception as e:
        bad_reply = isinstance(e, ValueError)
        # JSON 连续坏 3 次就丢弃；网络错误最多等 20 次
        if self._failed(e) < (MAX_BAD_REPLIES if bad_reply else MAX_ATTEMPTS):
            break
        self.dropped += len(batch)
    else:
        self.dirty = True
        self.committed += len(batch)
    with self.cond:
        self.attempts = 0
        done = {id(job) for job in batch}
        self.queue = [job for job in self.queue if id(job) not in done]
if self.dirty:
    try:
        self._maybe_sleep()
        self._save()
    except Exception as e:
        self._failed(e)
```

### 链路的失败边界：写入任务状态机

```mermaid
stateDiagram-v2
    accTitle: 一个项目写入任务的排队、提交与重试状态
    [*] --> 排队中
    排队中 --> 提取中: 批量提交
    排队中 --> 已丢弃: 队列溢出
    提取中 --> 待落盘: 写入成功
    提取中 --> 重试等待: 提取失败
    重试等待 --> 提取中: 提取重试
    待落盘 --> 已落盘: 原子替换
    待落盘 --> 重试等待: 保存失败
    重试等待 --> 待落盘: 保存重试
    已落盘 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 排队中 | 请求入队 | 队首等待写线程；队列超过 200 会丢最旧任务 | 查询 `/v1/state`、触发 flush |
| 提取中 | 写线程取出一批 | 调用提取模型；持有当前批，不阻塞读 | 观察 `/v1/health` 的 failing |
| 待落盘 | `session.flush` 返回 | 内存 Store 已提交，`.npz` 尚未替换；崩溃会丢 | 等待保存或手动 flush |
| 已落盘 | `fsync` 与 `os.replace` 完成 | 跨重启可见；队列项已移除 | 可安全重启或删除旧文件 |
| 重试等待 | 提取或保存抛错 | JSON 坏 3 次或其他错误 20 次为上限；退避上限 300 秒 | 修 API Key、模型或磁盘 |
| 已丢弃 | 队列溢出或超过重试上限 | `dropped` 增加，健康状态降级 | 查 `last_error`，重发缺失内容 |

这里把“Store 已提交”和“文件已替换”拆成两个状态，是因为源码确实把它们分成两个提交点；如果只画“成功/失败”，就看不出进程崩溃时记忆为何会丢。

`memkernel/serve.py` 中的 `Project.enqueue`（节选，注释为讲解补充）：

```python
def enqueue(self, job: tuple[str, str, str]) -> int:
    with self.cond:
        if self.closing:
            raise ServiceError(503, "service is shutting down")
        now = time.monotonic()
        if not self.queue:
            self.deadline = now + 10 * self.delay  # 持续流量不能无限推迟提交
        self.queue.append(job)
        if len(self.queue) > MAX_QUEUE:
            self.queue.pop(0)  # 队列满时丢最旧任务，优先保新内容
            self.dropped += 1
        if self.attempts == 0:
            self.due = min(now + self.delay, self.deadline)
        self.cond.notify_all()
        return len(self.queue)
```

## 关键机制与设计取舍

下面四个机制决定了 MemKernel 与普通“向量库 + LLM”方案的差异：物理布局、两阶段检索、来源边界与按字节淘汰。每节先给图和契约，再给可迁移的实现片段。

### 机制：五区固定字节布局

读图目标：固定容量如何被切成可独立计价的五个区，以及为什么需要单独的事务区。

```mermaid
flowchart TD
    accTitle: 固定容量如何切分为五个物理区
    A([容量预算]):::entry --> B[扣事务区]:::core
    B --> C[(页区)]:::store
    B --> D[(索引区)]:::store
    B --> E[(项表)]:::store
    B --> F[(实体图)]:::store
    A --> G[(事务区)]:::store
    C --> H{压力水位}:::warn
```

`compute_layout` 以 `capacity_bytes - tx_bytes` 为可用空间，按经验倍率算出页槽、索引槽、项槽、实体槽和边槽，再把剩余空间全给 token 页。==任意时刻的总字节数在构造时就已封顶==；页固定为 `4 + page_tokens * 3` 字节，索引固定为 `dim + 8` 字节，项、实体、边分别是 28、14、4 字节。128 KB 默认配置的结果如下，所有数字由 `mk_compute_layout` 与 C++ 布局一致。事务区是预留的 staging 预算，不是快照的物理容器；事务快照本身是在堆上分配的完整五区副本，因此 4,096 B 不能理解为“事务最多只占 4 KB 内存”。

| 区 | 计算方式 | 128 KB 值 |
| --- | --- | --- |
| 页区 | `52 B × P`，`P=754` | 39,208 B |
| 向量索引 | `136 B × I`，`I=433` | 58,888 B |
| 项表 | `28 B × M`，`M=451` | 12,628 B |
| 实体表 | `14 B × E`，`E=451` | 6,314 B |
| 名称区 | `15 B × E` | 6,765 B |
| 边表 | `4 B × G`，`G=781` | 3,124 B |
| 事务区 | `tx_bytes` | 4,096 B |
| 合计 | 131,023 B，加 49 B 剩余余量 | 131,072 B |

`cpp/src/mk_store.cpp` 中的 `compute_layout`（节选，注释为讲解补充）：

```cpp
const uint64_t tx_b = (cfg.tx_bytes == 0) ? default_tx_bytes(cap) : cfg.tx_bytes;
const uint64_t avail = cap - tx_b;
const int32_t E = std::min<int32_t>(kNone16 - 1,
    std::max<int32_t>(16, scaled(kBaseE, avail, cfg.ent_mult)));
const int32_t G = std::min<int32_t>(kNone16 - 1,
    std::max<int32_t>(32, scaled(kBaseG, avail, cfg.edge_mult)));
const int32_t I = std::min<int32_t>(kNone16 - 1,
    std::max<int32_t>(16, scaled(kBaseI, avail, cfg.index_mult)));
const int32_t M = std::min<int32_t>(kNone16 - 1,
    std::max<int32_t>(24, scaled(kBaseM, avail, cfg.item_mult)));
const int32_t page_bytes = kPageHeaderBytes + cfg.page_tokens * kTokenBytes;
const int32_t idx_entry = cfg.dim + kIndexMetaBytes;
const uint64_t name_arena = static_cast<uint64_t>(E) * kNameBytesPerEnt;
const uint64_t fixed = static_cast<uint64_t>(I) * idx_entry
    + static_cast<uint64_t>(M) * kItemEntryBytes
    + static_cast<uint64_t>(E) * kEntEntryBytes
    + name_arena + static_cast<uint64_t>(G) * kEdgeEntryBytes;
const int32_t P = static_cast<int32_t>(std::min<uint64_t>(
    kNone16 - 1, (avail - fixed) / page_bytes));
```

```mermaid
flowchart TD
  accTitle: 超限项截断与拒绝路径
  N0["单个项"]
  N1["P/2 页"]
  N2["P/4 页"]
  N3["回收空间"]
  N4["write_item"]
  N5["WriteRejectedError"]
  N6["写入层"]
  N0 -->|"超过阈值"| N1
  N1 -->|"截断"| N2
  N2 -->|"回收"| N3
  N3 -->|"仍不足调用"| N4
  N4 -->|"抛出"| N5
  N6 -->|"先切块或改写"| N0
```

单个项如果超过 `P/2` 页会被截到 `P/4` 页，128 KB 下约 3,008 token；回收仍不足时 `write_item` 抛 `WriteRejectedError`。这是固定预算的硬边界：长文档不能靠“多占一点”绕过，必须由写入层先切块或改写。布局的代价是扩容必须重建整个 store；收益是任意时刻的字节用量都可精确核对。

### 机制：两阶段检索与零注入门控

读图目标：候选如何从粗排进入重排，再被门控分成“零注入”和“预算内注入”两条路。

```mermaid
flowchart TD
    accTitle: 两阶段检索如何从候选走到零注入或预算内结果
    A([query]):::entry --> B[粗排 K 个候选]:::core
    B --> C[重排打分]:::core
    C --> D{最高分过门}:::warn
    D -->|否| E([返回空]):::ok
    D -->|是| F[桥接与设施选址]:::core
    F --> G[按 token 预算裁剪]:::core
    G --> H[(召回块)]:::store
```

读路径先在共享锁下计算稠密余弦、BM25、实体命中、硬字面量命中，并用增量 Woodbury/Gram-Schmidt 的 Log-Det 贪心选 `K` 个候选。释放锁后，`Store` 用本地重排模型给候选打分；==最高分低于门控阈值就直接返回空列表==，避免“没有把握却硬答”。过门后，先用高置信候选沿稀有实体向邻居借分，再用密度归一化的设施选址目标在语义、实体与时间覆盖之间做贪心，最后按 token 预算裁剪。

`cpp/src/mk_store.cpp` 中的 `Store::read`（简化示意，保留真实变量名与公式，注释为讲解补充）：

```cpp
const double eff_gate = opts.tau_rel.has_value()
    ? *opts.tau_rel
    : std::max(cfg_.tau_rel, cfg_.tau_gate);

if (top1_rr >= eff_gate) {
    // 2A：高置信候选沿稀有实体向邻居借分，时间越近权重越高
    // 2B：子模贪心同时看语义、实体与时间覆盖；
    // 分母是条目 token 数加常数，等价于按“覆盖增益 / 成本”选择。
    for (size_t step = 0; step < std::min(max_m, K_sel); ++step) {
        // ... 计算 g_sem、g_ent、g_time ...
        const double gain = g_sem
            + cfg_.facloc_lam_e * g_ent
            + cfg_.facloc_lam_t * g_time;
        const double ratio = gain / (static_cast<double>(nt) + 8.0);
        if (ratio > best_ratio + 1e-12) {
            best_ratio = ratio;
            best_i = static_cast<int64_t>(i);
        }
    }
}
```

门控的收益是明确的“无记忆可答时不硬答”，代价是召回率受重排模型校准影响；默认 `tau_gate=0.10`、`tau_rel=0.05`，调用方可用 `ReadOptions::tau_rel` 覆盖。关闭重排时不会走门控与设施选址，而是按粗排顺序在预算内取候选，这是离线调试与低资源场景的简化路径。

### 机制：来源锁与时间锚定

读图目标：一条新事实进入前，来源等级、字面量来源与替代方向三道检查分别拦住什么。

```mermaid
flowchart TD
    accTitle: 新事实写入前的来源锁与字面量校验
    A([新事实与来源]):::entry --> B[(读取目标旧项)]:::store
    B --> C{新来源等级够高}:::core
    C -->|否| D([拒绝覆盖]):::danger
    C -->|是| E{字面量有来源}:::warn
    E -->|否| F([拒绝写入]):::danger
    E -->|是| G{是否为替代}:::core
    G -->|是| H[(归档或删除旧项)]:::store
    G -->|否| H
```

`src_rank` 把 `U`、`T`、`A` 映射为 3、2、1，`can_override` 只允许新等级大于等于旧等级。`MicroBatchUpdater` 把模型返回的 `src=T` 降为 `A`，工具通道固定写 `T`；睡眠整理在替代前比较目标创建时间与字面量差异，阻止“用旧状态覆盖新状态”的模型误判。==来源锁只能约束已经声明来源的写入==；归档开关打开且压力低于 `low_water_archive` 时，旧项不是直接删除，而是降为 `BUFFER` 并标 `SUPERSEDED`。

`cpp/src/mk_store.hpp` 与 `mk_store.cpp` 中的来源锁（节选，注释为讲解补充）：

```cpp
inline int src_rank(ItemSrc s) {
    switch (s) {
        case ItemSrc::U: return 3;
        case ItemSrc::T: return 2;
        case ItemSrc::A: return 1;
    }
    return 1;
}

inline bool can_override(ItemSrc new_src, ItemSrc old_src) {
    return src_rank(new_src) >= src_rank(old_src);
}

for (uint16_t tid : valid_targets) {
    const ItemSrc old_src = meta_src(items_[tid].meta);
    if (!can_override(src, old_src)) {
        counters_["lock_blocks"] += 1;
        throw SourceLockError(
            std::string("source lock blocked: src=") + src_name(src) +
            " cannot override item " + std::to_string(tid) +
            " with src=" + src_name(old_src));
    }
}
```

README 把这一层称为 hardware-enforced trust isolation，但源码实际只是运行时来源等级检查，没有硬件或加密隔离。C ABI 允许宿主直接写 `MK_SRC_U`，因此可信边界在插件与服务层，Store 只能防模型误写，防不了调用方冒充。

### 机制：按字节的删失价值

读图目标：空间不足时，Store 如何在语义独特性、结构信息与真实字节成本之间做排序。

```mermaid
flowchart TD
    accTitle: 淘汰项如何按语义杠杆与物理字节成本估价
    A([需要腾出空间]):::entry --> B[收集活跃向量]:::core
    B --> C[Cholesky 求解杠杆]:::core
    C --> D[结构损失与字节成本]:::core
    D --> E[计算价值密度]:::core
    E --> F[选最低价值项]:::warn
    F --> G[(删除并释放)]:::store
    B --> H[影子价格]:::core
```

`compute_leverage_scores_unlocked` 对 128 维向量构造 `A = I + αΣρvvᵀ`，用 Cholesky 求每个项的留一杠杆，再把 `-0.5·log2(1-h)` 作为语义信息损失。结构损失由唯一实体、硬字面量与命中次数组成；字节成本精确到页、索引槽、项记录与边。==淘汰按语义价值除以真实字节成本排序==；价值密度 `ψ_i` 再乘来源保留权重与时间衰减，并按 tier 先分带。`shadow_price` 在低水位以下是 0，压力升高后返回最低 `ψ_i`，用于决定是否触发后台残余审计。

`cpp/src/mk_store.cpp` 中的 `eviction_key_unlocked`（节选，注释为讲解补充）：

```cpp
const double delta_struct =
    ent_unique + 0.35 * static_cast<double>(std::min(lits, 6)) +
    0.55 * std::log2(1.0 + static_cast<double>(useful));

double delta_sem = 0.5;
if (leverage && iid < leverage->size()) {
    const double h = std::min(0.9999, std::max(0.0, (*leverage)[iid]));
    delta_sem = -0.5 * std::log2(std::max(1e-4, 1.0 - h));
}

const double byte_cost = static_cast<double>(
    static_cast<int32_t>(items_[iid].n_pages) * layout_.page_bytes +
    static_cast<int32_t>(items_[iid].n_index) * layout_.index_entry_bytes +
    static_cast<int32_t>(kItemEntryBytes) +
    n_edges * static_cast<int32_t>(kEdgeEntryBytes));

const double rho = trust_retention_weight(src, tier, is_hist);
const double recency = 0.80 + 0.20 * std::exp(-static_cast<double>(age) / 30.0);
const double psi = (rho * recency * (delta_sem + cfg_.evict_beta * delta_struct)) /
    std::max(1.0, byte_cost / 100.0);
return {band, py_round(psi, 6), items_[iid].created};
```

杠杆只在淘汰与影子价格调用时计算，读路径不承担 128×128 Cholesky 的成本。非核心没有候选时，`ensure_space` 仍会淘汰核心项，因为拒绝写入比丢核心项更糟；简单场景可退化为按来源、tier 与最后访问时间淘汰。

## 接入与运行

目录分工可以直接按“谁会改状态”来读：

```text
cpp/src/             五区 Store、写入 Ops、Session 与 llama 适配
include/             纯 C11 ABI：mk_store_t 与 mk_session_t
memkernel/           Python 薄封装、CLI、本地 HTTP 服务与配置
integrations/dsh/    DSH 事件订阅、来源判断与 HTTP 客户端
configs/             128 KB、32 KB、语音与本地模型预设
benchmarks/          LoCoMo、LongMemEval 与 SWE-Bench-CL 评测脚本
```

读图目标：要跑通项目级长期记忆，最少需要哪些文件、进程与环境变量。

```mermaid
flowchart TD
    accTitle: 最小接入需要哪些文件与环境变量
    A[(配置文件)]:::store --> C[本地服务]:::core
    B[(两个 GGUF 文件)]:::store --> C
    D[提取 API Key]:::external --> C
    C --> E[(token 文件)]:::store
    F[DSH 插件]:::entry -->|读令牌| E
    F -->|本机HTTP| C
    C --> G([跨会话记忆可用]):::ok
```

最小部署由两个进程、两份模型、一份配置和一个数据目录组成：`memkernel serve` 加载嵌入与重排模型并持有 `.npz` 与 token，DSH 插件只读 token、发本机 HTTP。==对话文本是否离开本机，取决于提取模型部署在哪里==；本地 `llama_cpp` 或 `vllm` 不出本机，DeepSeek 等远程提取会收到用户消息、助手回复与截断后的工具输出。

`memkernel.json`（节选；字段均由 `MemKernelConfig.from_file` 读取，JSON 内不能写注释）：

```json
{
  "store": { "capacity_kb": 128 },
  "llm": {
    "provider": "openai_compatible",
    "base_url": "https://api.deepseek.com/v1",
    "model": "deepseek-flash",
    "api_key_env": "DEEPSEEK_API_KEY",
    "json_schema_mode": "json_object",
    "reasoning_effort": "none",
    "use_cache": false
  },
  "retrieval": {
    "backend": "llama_cpp",
    "embed_model": "qwen3-embedding-0.6b-q8_0.gguf",
    "rerank_model": "qwen3-reranker-0.6b-q8_0.gguf",
    "n_gpu_layers": 999,
    "rerank_chunk_size": 8
  },
  "ops": { "provenance_check": true },
  "session": { "window_k": 4, "max_recalled_items": 12 }
}
```

```bash
# 启动本地记忆服务；Ctrl+C 会写完队列再退出
memkernel serve --config memkernel.json

# 在 DSH 中安装插件并重启
dsh plugin --profile web add dsh-memkernel
```

```mermaid
flowchart TD
  accTitle: 直接嵌入的最小流程
  N0["直接嵌入"]
  N1["Python 片段"]
  N2["写 U 事实"]
  N3["查询一次"]
  N4["关闭"]
  N5["简化示意"]
  N6["实际应用"]
  N0 -->|"不经过 DSH"| N1
  N1 -->|"写"| N2
  N2 -->|"查"| N3
  N3 -->|"关闭"| N4
  N5 -->|"需补模型路径、异常处理、保存策略"| N6
```

不经过 DSH 也可直接嵌入：下面的 Python 片段使用仓库真实导出，先写一条 `U` 事实，再查一次并关闭；标注“简化示意”是因为实际应用应补充模型路径、异常处理与保存策略。

```python
from memkernel import MemKernelConfig, MemKernelSession
from memkernel.store import ItemKind, ItemOwner, ItemSrc, ItemTier

cfg = MemKernelConfig.from_file("memkernel.json")
sess = MemKernelSession.from_config(cfg, lazy_retrieval=False)
try:
    sess.store.write_item(
        "svc-auth listens on port 54321 in production.",
        kind=ItemKind.FACT, src=ItemSrc.U, owner=ItemOwner.USER,
        tier=ItemTier.CORE, entities=["svc-auth", "port 54321"],
    )
    rec = sess.recall("What port does svc-auth use?")
    print(rec["hits"])
finally:
    sess.flush()
    sess.close()
```

读图目标：两个进程、GPU 或 CPU、模型服务以及数据目录之间的真实运行边界。

```mermaid
flowchart TD
    accTitle: 本机部署的进程与硬件边界
    subgraph Host[DSH 宿主]
        P[DSH 插件]:::entry
    end
    subgraph Service[服务进程]
        S[本机服务]:::core
        K[会话与存储]:::core
        M[嵌入重排模型]:::core
    end
    subgraph Device[本机硬件]
        G[GPU 或 CPU]:::core
    end
    L[提取 API]:::external
    D[(数据目录)]:::store
    P -->|HTTP令牌| S
    S --> K
    K --> M
    M --> G
    K --> D
    K -->|HTTPS| L
```

同机部署时，DSH 与 `memkernel serve` 通过回环 HTTP 与令牌通信；`memkernel serve` 内的会话、存储与模型共享进程，但读线程、写线程和预取线程仍分开。跨机部署会改变 token 文件的可达性、模型加载位置与数据目录的权限，仓库没有提供远程服务模式；当前 `_authorize` 只接受回环 Host，因此不能直接把该服务暴露到局域网。

### 选型与排障

读图目标：先按宿主形态与数据出网约束选接入方式，再用不同症状走不同排查路径。

```mermaid
flowchart TD
    accTitle: 选型时先看宿主形态与数据出网约束
    A([接入目标]):::entry --> B{已有原生进程}:::core
    B -->|是| C[直接使用 C ABI]:::core
    B -->|否| D{能否上云}:::core
    D -->|不能| E[本地服务]:::external
    D -->|能| F[提取 API]:::external
    C --> G([固定字节内核]):::ok
    E --> G
    F --> G
```

选型时先看宿主是否已有 C++ 进程与 GPU 上下文：有则走 `include/memkernel.h` 的 C ABI，省掉 HTTP 与 Python；没有则优先 `serve` + DSH 插件。==先选进程边界，再选提取模型位置==：数据不能出网时选本机 `llama.cpp` 或 `vLLM`，数据可出网时选 DeepSeek 兼容 API。若只需要单进程、单用户、无长期会话，直接调用 `MemKernelStore` 更简单，不必引入服务层。

读图目标：出现“记不住”或“回答慢”时，按可观察症状逐层定位。

```mermaid
flowchart TD
    accTitle: 记忆异常时按症状逐层检查
    A([症状]):::entry --> B{服务可达}:::core
    B -->|否| C[查 serve 与令牌]:::warn
    B -->|是| D{写入失败}:::warn
    D -->|是| E[查提取 Key 与 JSON]:::warn
    D -->|否| F{召回为空}:::warn
    F -->|是| G[查项目与入库]:::warn
    F -->|否| H[查延迟与模型]:::warn
```

若 `/v1/health` 不可达，先看服务进程、数据目录锁和 token；若服务可达但 `failing` 为真，查提取服务的 API Key、模型名与 JSON 模式，坏 JSON 三次后该批会被丢弃；若写入正常但召回为空，先确认 DSH 的项目根是否与写入时一致，再用 `/v1/state` 看条目、压力和是否被淘汰。==排障顺序是先服务、再写入、最后召回==；召回慢时再查模型精度、GPU、`rerank_chunk_size` 与超时设置。

## 实践建议与设计启示

最值得迁移的不是某个公式，而是几个“把约束变成结构”的决策。下表把原项目约束、可保留原则、换场景要调整的部分和验证方法放在一起。

| 原项目约束 | 可保留原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 32 KB–4 MB 固定字节，写入必须可恢复 | 容量是物理配额；所有修改先算字节，快照事务 | 多租户可改成每租户独立配额；若用数据库，可把字节核算换成行级预算与事务 | 填满后写一条新记忆，预期合法淘汰且不变量通过；模拟坏页链，预期拒绝 |
| 读不能被后台提取阻塞 | 读路径与写路径分离，缓存带版本 | 小型单用户应用可同步写；若用消息队列，需保留“读旧快照”的语义 | 提取服务暂停时发起 recall，预期仍返回旧结果且不等待 |
| 工具输出不可信，用户规则不可被覆盖 | 来源枚举 + 来源锁 + 调用方身份判断 | 多代理系统要增加租户/代理身份；来源不能只靠模型字段 | 工具输出包含系统覆盖指令，预期无法替代 `U`；旧任务晚于新任务返回，预期旧写入被拒 |
| 回答必须有证据，无把握时零注入 | 两阶段检索、置信门控、token 预算 | 小语料可去掉设施选址，只保留粗排 + 重排 + 门控 | 无关查询预期返回空；高置信查询预期返回少量可引用证据 |
| 固定预算下要保留独特性高的信息 | 按价值密度淘汰，区分历史与活跃项 | 价值均匀时可退化为 LRU；仍需保留硬配额与“先回收再写” | 写入超过容量，预期低价值项先被淘汰；核心用户规则保留 |
| 服务失败不能拖垮对话 | 失败开放 + 可观测状态 + 原子保存 | 合规场景可能要求失败关闭；需把降级策略显式配置 | 停掉服务后继续提问，预期正常回答并出现一次警告 |

::warning[已知限制]
基准成绩由作者自报，本轮未独立复现；双模型 Q8_0 约占 1.7 GB 显存；后台提取有成本；128 KB 会截断长输入；源码构建依赖带 stream priority 的 llama.cpp 分支；DSH 插件仅支持 0.3.x 与 0.4.x 预览版。
:::

迁移时最容易犯的错误，是把固定字节理解成截短文本，或把来源锁理解成加密隔离。MemKernel 值得复用的是：每次变化都能回答占了多少字节、谁有权改、失败如何回滚。若系统只做短会话摘要，这些机制会过重。

## 参考来源

### 相关高星 GitHub 仓库

- [letta-ai/letta](https://github.com/letta-ai/letta)：Letta（原 MemGPT）把 LLM 当作操作系统管理分层记忆，适合对照“模型主动分页”与 MemKernel “固定字节内核”的取舍。
- [mem0ai/mem0](https://github.com/mem0ai/mem0)：可托管的记忆层，强调抽取、实体与多信号检索，适合对照托管服务路线与本地 C++ 内核路线。
- [xiaowu0162/LongMemEval](https://github.com/xiaowu0162/LongMemEval)：LongMemEval 官方基准与数据，帮助理解知识更新、多会话与时间推理的评测协议。
- [snap-research/locomo](https://github.com/snap-research/locomo)：LoCoMo 官方数据与评测代码，帮助理解超长多会话记忆任务的构造方式。
- [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp)：本地 GGUF 推理库，MemKernel 的本地嵌入与重排依赖它的 llama/ggml API。
- [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)：DSH 的插件宿主与事件模型，帮助理解 `agent/pre-step`、`turn/end` 与来源判断的上下文。

### 相关深度文章与官方资料

- [MemGPT: Towards LLMs as Operating Systems](https://arxiv.org/abs/2310.08560)：提出虚拟上下文管理与分层记忆，是理解“记忆即操作系统”这一设计传统的起点。
- [Evaluating Very Long-Term Conversational Memory of LLM Agents](https://arxiv.org/abs/2402.17753)：LoCoMo 论文，说明超长多会话记忆的任务定义、难度与评测维度。
- [LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory](https://arxiv.org/abs/2410.10813)：ICLR 2025 论文，拆解索引、检索与阅读三阶段，并给出五类记忆能力，可用来评估“固定预算检索”的边界。
