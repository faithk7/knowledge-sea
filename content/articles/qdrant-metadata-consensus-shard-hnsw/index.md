---
slug: qdrant-metadata-consensus-shard-hnsw
title: Qdrant 源码导读：元数据共识、分片副本与 HNSW 段索引
summary: 以 qdrant/qdrant master 为基准，沿 REST/gRPC → Dispatcher → TableOfContent → Collection → ShardReplicaSet → LocalShard/WAL → Segment/HNSW 的调用链，拆解元数据共识与点数据写入两条一致性路径、副本状态机与迁移代理、WAL 确认水位和过滤搜索的代价规划，并给出可复现的最小实现与运维判据。
topics:
- open-source
tags:
- architecture
- rust
- ai-search
- ai-search-engine
- embeddings-similarity
language: zh
status: published
access: free
published_at: 2026-12-13T12:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/qdrant/qdrant
  references:
  - https://deepwiki.com/qdrant/qdrant
  generated_at: 2026-12-13T12:06:05.524Z
---

## 核心结论

Qdrant 的源码可以先用一句话概括：**一个进程、两套一致性机制、三级数据归属**。集合与分片拓扑属于元数据，走 Raft；点与向量属于数据，走每个副本自己的 WAL；真正承载索引与存储的是 segment。

- **控制面**只处理低频但必须全局一致的变更：建集合、改配置、建分片键、迁移副本。它由 `Dispatcher` 包装成共识操作，经 Raft 提交后应用到 `TableOfContent`。
- **数据面**处理高频的点写入与查询：从接入层拿到 `TableOfContent` 后直接下行到 `Collection`、`ShardReplicaSet`、`LocalShard`，不经过共识。
- **Segment** 是可追加或已优化的独立索引单元，内部用 id tracker、向量存储、payload 索引和 HNSW 图分工；优化器负责把小段合并成只读段并建图。
- **查询**不是“先图搜索再过滤”，而是先用基数估计在全扫描、带过滤图搜索之间选路；过滤选择性极高时，扫描命中集比走图更便宜。
- **迁移**通过副本状态机与代理分片完成：目标副本先进入 `Partial` 或 `Recovery`，源分片在代理中继续接受写入，完成后由共识操作切到 `Active`。

==判断一次改动走哪条路径，只看它是否改变集合拓扑或配置；改变点内容的操作永远不走共识。==

## 背景

向量检索服务同时被三类要求拉扯：召回质量、尾延迟、数据不能丢。再叠加过滤、删除、在线扩容，问题就不再是“选一个 ANN 算法”，而是“如何把索引、写入日志、副本状态和集群元数据放进同一个可恢复的系统”。

Qdrant 面对的约束很具体。单机部署要开箱即用，集群部署又要能水平扩展；写入要支持异步批处理，又要在 `wait=true` 时给出“已经可搜索”的承诺；段要能合并、重建索引，又不能阻塞正在进行的查询；节点要在迁移过程中继续服务。

| 约束 | 直接后果 | 源码中的响应 |
| --- | --- | --- |
| 元数据变更低频但不能分叉 | 需要强一致的复制日志 | Raft 只承载 `CollectionMetaOperations`，不承载点 |
| 点写入高频且可分区 | 不能每个点都走共识 | 每副本一条 WAL，按 shard 独立排序 |
| 段会不断增多 | 查询要并行、后台要合并 | `SegmentHolder` 区分可追加段与只读段，优化器异步合并 |
| 内存有限 | 向量与图不能全常驻 | mmap、量化、`on_disk` 配置与低内存加载模式 |
| 迁移不能停写 | 目标副本需要追平窗口 | `ForwardProxy` 与 `QueueProxy` 接管写入并转发 |

这些约束解释了后面所有“看起来复杂”的划分：复杂不是为了抽象，而是为了把某一种状态关进一个组件里。

## 系统全景

先看整体。下图把进程内的请求路径与共识路径画在一起，实线是点数据与查询，点线是元数据。

```mermaid
flowchart TD
    accTitle: Qdrant 进程内的分层与两条一致性路径
    C([客户端]):::entry --> API[REST 与 gRPC 接入]:::core
    API --> D[Dispatcher]:::core
    D --> T[TableOfContent]:::core
    T --> COL[Collection]:::core
    COL --> RS[ShardReplicaSet]:::core
    RS --> LS[LocalShard 与 WAL]:::async
    LS --> SEG[(Segment 与索引)]:::store
    D -.-> RAFT[Consensus Raft]:::external
    RAFT -.->|应用| T
```

`Dispatcher` 是唯一同时看见“共识”和“存储”的组件；再往下，所有组件都只看见自己那一层。这个边界让点写入路径完全不需要知道 Raft 的存在。

| 组件 | 职责 | 输入 → 输出 | 状态归属 | 源码入口 |
| --- | --- | --- | --- | --- |
| 接入层 | 协议解析、鉴权、参数与维度校验 | HTTP/gRPC 请求 → 内部更新或查询 | 无持久状态 | `src/actix/api/update_api.rs`、`src/tonic/api/points_api.rs` |
| Dispatcher | 元数据操作路由：集群走共识，单机直接应用 | `CollectionMetaOperations` → 应用结果 | 无，仅持有 `Arc<TableOfContent>` 与可选共识状态 | `lib/storage/src/dispatcher.rs` |
| TableOfContent | 集合注册表、专用运行时、配额与限流 | 集合名 → `Collection` | 内存 `collections` 映射 + 磁盘目录 | `lib/storage/src/content_manager/toc/mod.rs` |
| Collection 与 ShardHolder | 分片拓扑、分片键路由、迁移状态 | 点操作 → 目标 `ShardReplicaSet` | `shard_key_mapping.json`、`shard_transfers`、内存哈希环 | `lib/collection/src/collection/mod.rs`、`lib/collection/src/shards/shard_holder/` |
| ShardReplicaSet | 副本读写一致性、本地与远端分派、代理切换 | 副本操作 → `LocalShard` 或 `RemoteShard` | `replica_state.json`、`local`、`remotes` | `lib/collection/src/shards/replica_set/` |
| LocalShard 与 WAL | 写前日志、更新队列、刷盘与确认水位 | 操作 → WAL 记录 + 段变更 | `wal/`、`applied_seq.json`、时钟文件 | `lib/collection/src/shards/local_shard/`、`lib/collection/src/wal_delta.rs` |
| Segment 与 HNSW | 点存储、版本、payload 索引、向量图 | 查询 → TopK；写入 → 段内变更 | `segments/`、`segments_manifest.json` | `lib/segment/src/segment/`、`lib/segment/src/index/hnsw_index/` |

划分职责的核心原则有三个。第一，**按状态生命周期划分**：集合拓扑活得比请求长，所以归 `Collection`；点版本活得比一次写入长，所以归 `Segment`。第二，**按失败后果划分**：元数据写错会让整个集群分叉，所以必须走共识；点写错只影响副本，可以用 WAL 重放修复。第三，**让锁的持有时间与状态规模匹配**：`ShardHolder` 用 `BTreeMap<ShardId, Arc<ShardReplicaSet>>`，调用者克隆 `Arc` 后立刻释放外层锁，避免一次慢查询阻塞分片创建。

::principle[控制面与数据面分开，共识只承载元数据]

## 核心组件逐一拆解

### 组件：接入层与 Dispatcher

如果没有统一接入层，REST 与 gRPC 会各自实现一套校验：REST 的 `actix_web_validator` 会挡住空向量，gRPC 却可能在异步路径上把非法请求写进 WAL，直到应用时才失败。Qdrant 把校验集中到 `do_upsert_points`，并明确放在写 WAL 之前。

```mermaid
flowchart TD
    accTitle: 写请求进入存储前的校验与归一化
    A([写请求]):::entry --> B[REST 或 gRPC 反序列化]:::core
    B --> C{校验通过}:::core
    C -->|否| X[返回参数错误]:::danger
    C -->|是| D[严格模式与配额]:::core
    D --> E[维度与载荷检查]:::core
    E --> F[/内部更新操作/]:::entry
    F --> G[[提交 TableOfContent]]:::async
```

```rust
// src/common/update.rs:341-370，do_upsert_points
pub async fn do_upsert_points(
    toc_provider: impl CheckedTocProvider,
    collection_name: String,
    operation: PointInsertOperations,
    internal_params: InternalUpdateParams,
    params: UpdateParams,
    auth: Auth,
    inference_params: InferenceParams,
) -> Result<(UpdateResult, Option<models::InferenceUsage>), StorageError> {
    use point_ops::UpdateMode;
    use segment::types::Filter;

    // The REST handler already runs this via `actix_web_validator::Json`, but the
    // gRPC handler does not — without this, empty vectors entering through gRPC
    // would only be rejected on the synchronous (wait=true) apply path.
    operation
        .validate()
        .map_err(|err| StorageError::bad_input(err.to_string()))?;

    // Reject before the operation is written to the WAL
    check_new_payloads_depth(&operation)?;

    let toc = toc_provider
        .check_strict_mode(
            &operation,
            &collection_name,
            params.timeout_as_secs(),
            &auth,
        )
        .await?;
```

这段代码保障的不变量是：**任何进入 WAL 的操作都已经通过结构与配额校验**。注释还说明了第二个边界：维度检查也要在 WAL 之前完成，否则 `wait=false` 的请求会在后台被静默丢弃，客户端却收到 `Acknowledged`。

`Dispatcher` 与点路径的关系容易被误解。它并不转发点操作，而是提供两件事：元数据操作的路由，以及一个带能力校验的 `toc()` 访问口。`toc(&Auth, &VerificationPass)` 要求调用者同时持有鉴权结果与验证通行证，避免某个 handler 绕过检查直接拿到存储。点操作拿到 `&Arc<TableOfContent>` 后就沿数据面下行，因此不在共识链路上。

自己实现简化版时，先定义 `InternalOp` 枚举与唯一的 `validate` 入口，再让 REST/gRPC 只负责反序列化和错误映射。能力校验不要用布尔参数，用一个只能由鉴权模块构造的 token 类型；否则新增协议时很容易漏掉检查。

### 组件：TableOfContent、Collection 与 ShardHolder

这一层要回答两个问题：请求该去哪个集合，以及集合内该去哪个分片。两者都不适合塞进 `Segment`，因为它们的生命周期与段完全不同。

```mermaid
flowchart TD
    accTitle: 集合层如何把操作路由到副本集
    A([TableOfContent]):::core --> B[Collection]:::core
    B --> C[ShardHolder]:::core
    C --> D{指定分片键}:::core
    D -->|有键| E[(键到分片映射)]:::store
    D -->|无键| F[哈希环]:::store
    E --> G[ShardReplicaSet]:::ok
    F --> G
```

`TableOfContent` 是进程内唯一持有全部集合的对象。除了 `collections` 注册表，它还持有四个专用运行时：高 CPU 搜索、高 IO 搜索、更新、通用任务；`AdaptiveSearchHandle` 会根据进程 CPU 使用率把搜索的 `spawn_blocking` 调用路由到前两者之一。这样慢查询不会挤占写入与优化器线程。

`Collection` 持有 `SharedShardHolder`、集合配置、payload 索引 schema 和迁移任务池；`ShardHolder` 则持有分片表、每个分片键对应的哈希环、持久化的键映射，以及迁移与恢复状态。选型上有一个关键细节：`shards` 用 `BTreeMap` 而不是 `HashMap`，因为迭代顺序会被 fan-out、遥测和共识状态应用观察到；值用 `Arc`，让搜索可以克隆句柄后释放外层读锁。

```rust
// lib/collection/src/shards/shard_holder/routing.rs:22-45，split_by_shard
pub fn split_by_shard<O: SplitByShard + Clone>(
    &self,
    operation: O,
    shard_keys_selection: &Option<ShardKey>,
) -> CollectionResult<Vec<(&Arc<ShardReplicaSet>, O)>> {
    let Some(hashring) = self.rings.get(&shard_keys_selection.clone()) else {
        return if let Some(shard_key) = shard_keys_selection {
            Err(CollectionError::bad_input(format!(
                "Shard key {shard_key} not found"
            )))
        } else {
            Err(CollectionError::bad_input(
                "Shard key not specified".to_string(),
            ))
        };
    };

    if hashring.is_empty() {
        return Err(CollectionError::bad_input(
            "No shards found for shard key".to_string(),
        ));
    }

    let operation_to_shard = operation.split_by_shard(hashring);
    let shard_ops: Vec<_> = match operation_to_shard {
        OperationToShard::ByShard(by_shard) => by_shard
            .into_iter()
            .map(|(shard_id, operation)| (self.shards.get(&shard_id).unwrap(), operation))
            .collect(),
```

这里有两个容易踩的语义差异。更新操作的空 selector 表示“默认分片”，而搜索的空 selector 表示“所有分片”；源码在 `src/common/update.rs` 的注释里专门强调了这一点。另一个差异是自定义分片键：键不存在时直接报错，而不是回退到默认环。

分片映射的持久化顺序也值得迁移：`add_shards` 先写 `shard_key_mapping.json`，失败就停掉刚创建的 shard worker 并返回；成功后才更新哈希环、内存分片表和 id→key 缓存。源码注释给出的理由很直接：**持久化是唯一可能失败的步骤，先做它，失败时内存状态还没变**。

::principle[先持久化可失败的映射，再发布内存路由]

简化实现时，最小状态是“一张分片表 + 每个分片键一个环 + 一份原子替换的映射文件”。不要一开始就做多副本与迁移；先把“键不存在要报错”“空选择器在不同操作下语义不同”这两个边界写进测试。

### 组件：ShardReplicaSet 与分片代理

如果没有副本集这一层，迁移期间就会出现一个无法回答的问题：写入应该继续落到旧分片，还是立刻切到新分片？`ShardReplicaSet` 的职责就是把“多个副本”和“一个正在变化的本体”包装成同一个可调用对象。

```mermaid
classDiagram
    accTitle: 分片对象与副本集如何包裹本地分片
    class ShardOperation {
        <<interface>>
        +update()
        +search()
    }
    class LocalShard
    class ForwardProxyShard
    class QueueProxyShard
    class RemoteShard
    class Shard {
        <<enum>>
        Local
        ForwardProxy
        QueueProxy
        Dummy
    }
    ShardOperation <|.. LocalShard
    ShardOperation <|.. ForwardProxyShard
    ShardOperation <|.. QueueProxyShard
    ShardOperation <|.. RemoteShard
    ForwardProxyShard *-- LocalShard : 包裹
    QueueProxyShard *-- LocalShard : 包裹
```

`Shard` 是一个枚举而不是 trait：`Local`、`ForwardProxy`、`QueueProxy`、`Dummy` 四种形态通过 `get()` 返回 `&(dyn ShardOperation + Sync + Send)`。真正的远端副本不是枚举成员，而是 `ShardReplicaSet.remotes` 里的 `RemoteShard`，它同样实现 `ShardOperation`，通过内部 gRPC 调用对端。

代理只在迁移窗口出现。`ForwardProxyShard` 同时持有本地分片、远端分片和一把 `update_lock`；迁移批次在读锁下发送，普通更新在写锁下同时落本地与远端。`QueueProxyShard` 则用于快照或 WAL 增量迁移，它不另建内存缓冲，而是借助被包裹分片的 WAL 记录尚未传完的差异。

```rust
// lib/collection/src/shards/forward_proxy_shard.rs:132-143
pub struct ForwardProxyShard {
    shard_id: ShardId,
    pub(crate) wrapped_shard: LocalShard,
    pub(crate) remote_shard: RemoteShard,
    resharding_hash_ring: Option<HashRingRouter>,
    filter: Option<Box<Filter>>,
    /// Lock required to protect transfer-in-progress updates.
    ///
    /// Transfer batches hold it shared from before reading until sent, updates hold it
    /// exclusively. It blocks data updating operations while any batch is being transferred.
    update_lock: Arc<RwLock<()>>,
}
```

这段结构定义解释了迁移的核心约束：**一次迁移批次从读取到发送完成，必须与普通写入互斥**。否则批次可能读到一半状态，而新写入已经落盘，目标副本就会缺一段历史。

简化实现不必一开始就做两种代理。先定义 `ShardOperation`、`LocalShard`、`RemoteShard`，用一个 `enum Shard` 分派；迁移时只实现 `ForwardProxy`，把写双发，读仍走本地。等需要在线快照迁移时，再引入基于 WAL 的队列代理。

### 组件：LocalShard 与 WAL

如果只有 segment，没有 WAL，进程在“写入已确认、段还没刷盘”之间崩溃就会丢数据。`LocalShard` 把 WAL、更新队列和刷盘 worker 组织在一起，形成每个分片独立的一条持久化流水线。

```mermaid
classDiagram
    accTitle: 本地分片由 WAL、段集合与两类 worker 组成
    class LocalShard {
        +wal
        +segments
        +update_sender
        +update_lock
    }
    class RecoverableWal {
        +newest_clocks
        +oldest_clocks
        +lock_and_write()
    }
    class SegmentHolder {
        +appendable_segments
        +non_appendable_segments
    }
    class UpdateWorker {
        +update_worker_fn()
    }
    class FlushWorker {
        +flush_worker_fn()
    }
    LocalShard *-- RecoverableWal
    LocalShard *-- SegmentHolder
    LocalShard --> UpdateWorker : 投递
    LocalShard --> FlushWorker : 周期刷盘
```

写入顺序是这一层最重要的不变量。`submit_update` 先做磁盘空间检查和过滤器解析，再进入 `append_and_dispatch`：先为更新队列预留一个槽位，避免写完 WAL 才发现队列已满；然后在持有 WAL 锁的情况下追加记录，并把操作序号发送给 worker。源码注释特意写明，**持锁发送是 критическое 要求**，因为发送与 WAL 追加之间不能插入另一次写入。

```rust
// lib/collection/src/wal_delta.rs:61-84，RecoverableWal::lock_and_write
        // Take both locks before advancing the clock, in the order `load_from_wal` uses. If the
        // caller is cancelled while waiting for a lock, the clock is not advanced yet. After that
        // nothing awaits, so the clock advance and the WAL write can't be separated by a cancel.
        let mut newest_clocks = self.newest_clocks.lock().await;
        let mut wal_lock = Mutex::lock_owned(self.wal.clone()).await;

        let Some(clock_tag) = &mut operation.clock_tag else {
            return wal_lock.write(&record).map(|op_num| (op_num, wal_lock));
        };

        let previous_clock = newest_clocks.clock_state(*clock_tag);
        if !newest_clocks.advance_clock_and_correct_tag(clock_tag) {
            return Err(shard::wal::WalError::ClockRejected);
        }

        match wal_lock.write(&record) {
            Ok(op_num) => Ok((op_num, wal_lock)),
            Err(err) => {
                // The operation is not in the WAL, so undo the clock advance. Otherwise WAL delta
                // recovery would treat the operation as received and never send it again.
                newest_clocks.restore_clock(*clock_tag, previous_clock);
                Err(err)
            }
        }
```

时钟标签解决的是重复投递与乱序：每个 peer 的每个 clock 只接受递增的 tick，旧操作会被 `ClockRejected` 拒绝，而不会覆盖新状态。WAL 写失败时还要回滚时钟，否则增量恢复会误以为该操作已经收到。

`wait=true` 的语义在 worker 里：应用之前先显式 `flush()` WAL；应用完成后才通过回调返回 `Completed`。`wait=false` 只等到操作进入 WAL 与队列，返回 `Acknowledged`，后台再应用。刷盘 worker 则周期性地先刷 WAL、再刷段，最后按已刷版本推进 WAL 的 ack 水位。

::warning[确认水位不能超过段已持久化的版本]

简化实现可以只保留三件事：单锁 WAL、带序号的 mpsc 队列、一个记录 `applied_seq` 的文件。先不做时钟标签，但要把“写 WAL 成功才能入队”和“刷段成功才能截断 WAL”写成两条硬约束。

### 组件：Segment

Segment 是 Qdrant 真正做索引与存储的地方。一个集合有很多段，每个段独立持有自己的 id 映射、向量存储、payload 存储和索引；查询并行扫段，优化器在后台把可追加段合并成只读段。

```mermaid
classDiagram
    accTitle: 段由哪些存储与索引组成
    class Segment {
        +version
        +persisted_version
        +appendable_flag
        +error_status
    }
    class IdTracker {
        +外部 ID 到内部偏移
        +版本与删除位图
    }
    class VectorData {
        +vector_storage
        +vector_index
        +quantized_vectors
    }
    class PayloadIndex {
        +字段索引
    }
    class PayloadStorage {
        +payload 列存
    }
    Segment *-- IdTracker
    Segment *-- VectorData
    Segment *-- PayloadIndex
    Segment *-- PayloadStorage
```

```rust
// lib/segment/src/segment/mod.rs:80-107
    pub version_tracker: VersionTracker,
    /// Component for mapping external ids to internal and also keeping track of point versions
    pub id_tracker: Arc<AtomicRefCell<IdTrackerEnum>>,
    pub vector_data: HashMap<VectorNameBuf, VectorData>,
    pub payload_index: Arc<AtomicRefCell<StructPayloadIndex>>,
    pub payload_storage: Arc<AtomicRefCell<PayloadStorageEnum>>,
    /// Shows if it is possible to insert more points into this segment
    pub appendable_flag: bool,
    /// Route mutating ops through clone-and-tombstone so the underlying
    /// vector and payload storages are never written in place. Intended for
    /// S3-backed storages that prefer pure appends.
    ///
    /// Runtime-only — not persisted in the segment state file. Clone-based
    /// mutations only take effect when [`Segment::is_appendable`] is also
    /// true (see [`Segment::is_append_only`]); point *deletions* are
    /// tombstone-only regardless of appendability (see
    /// [`Segment::is_append_only_delete`]).
    pub append_only_mutations: bool,
    /// Shows what kind of indexes and storages are used in this segment
    pub segment_type: SegmentType,
    pub segment_config: SegmentConfig,
    /// Last unhandled error
    /// If not None, all update operations will be aborted until original operation is performed properly
    pub error_status: Option<SegmentFailedState>,
```

字段已经把状态归属讲清楚：`id_tracker` 管外部 ID、内部偏移、点版本和删除位图；`vector_data` 按向量名分别持有存储、索引和量化缓存；`payload_index` 与 `payload_storage` 分开，是因为过滤需要索引，而返回结果需要原始载荷。

写入段内时，`Segment::handle_point_version` 先比较 `internal_version` 与操作序号：如果点已有更高版本，直接返回 `false`，不执行写入。这个检查让重复投递和迁移重放变成幂等。`SegmentHolder::apply_points` 则先找出要更新的段和要删除的旧版本，**先删旧点，再写新点**；源码注释说明这是为了让多代理段下的 copy-on-write 正确处理。

段级失败不会删除段，而是把 `error_status` 置为失败状态；之后序号更大的操作会继续报错，直到同一条操作重试成功。刷盘顺序也被注释固定为 id 映射、向量与 payload、最后是 id 版本，避免版本先落盘而数据还没落。

简化实现可以先用“每段一个 `HashMap<外部ID, 内部偏移>` + 版本表 + 删除位图”，写入时按版本拒绝旧操作，刷盘时整段写一个新文件再原子替换。

### 组件：HNSW 索引

没有 HNSW，查询就得扫描段内全部向量；只有 HNSW 而没有好的构建策略，图会退化成难以扩展的链表。Qdrant 的实现把“层级分配、邻居选择、持久化”拆开，并允许在过滤条件下改走全扫描。

```mermaid
flowchart TD
    accTitle: HNSW 图构建的插入与连边顺序
    A([待索引点集]):::entry --> B[分配几何层级]:::core
    B --> C[从入口贪心下降到本层]:::core
    C --> D[本层 ef 搜索候选]:::core
    D --> E[启发式筛选邻居]:::core
    E --> F[双向连边并回填]:::core
    F --> G{还有未插入点}:::warn
    G -->|是| C
    G -->|否| H[(持久化图与入口点)]:::store
```

层级按几何分布采样，`level_factor = 1 / ln(m)`，再用 `floor` 截断，使“至少有 l 层”的概率约为 `m^-l`。源码注释解释了为什么不能用四舍五入：那会让第 1 层的点数变成 4 倍，白白撑大上层。采样还专门处理了 `0.0`，否则 `ln(0)` 会得到 `usize::MAX`，直接导致无界分配。

邻居选择使用启发式规则：如果已选邻居到候选点的距离比目标点到候选点更近，就丢弃候选。这个规则让图保留“方向性”，而不是把最近的点全塞进邻接表。

```rust
// lib/segment/src/index/hnsw_index/links_container.rs:9-31，is_redundant
/// Neighbour-selection ("not closer than base") test.
///
/// A candidate is dropped when an already selected link is closer to it than the
/// target is. The comparison is strict, *except* between candidates that are
/// exactly equidistant from the target: without that exception a group of
/// byte-identical vectors is mutually non-pruning and fills every link slot,
/// turning the group into a sink with no edges leaving it.
///
/// Restricting the non-strict comparison to `candidate_score == existing_score`
/// keeps ordinary (non-duplicate) candidates unaffected: for them the equality
/// case has measure zero.
#[inline]
fn is_redundant(
    candidate_to_existing: ScoreType,
    candidate_score: ScoreType,
    existing_score: ScoreType,
) -> bool {
    if candidate_score == existing_score {
        candidate_to_existing >= candidate_score
    } else {
        candidate_to_existing > candidate_score
    }
}
```

等距例外是一个很实际的边界：重复向量在真实数据里并不少见，如果严格用 `>`，它们会互相保留、占满所有槽位，最后形成没有出边的“汇点”。把等距情况改成 `>=`，只影响完全相同的分数，不会改变普通候选的剪枝结果。

搜索时，图从入口点逐层贪心下降，在目标层做 `ef` 有界的候选扩展；候选堆按分数排序，当最差候选已经低于结果集下界时停止。图可以放在内存，也可以 mmap；构建完成后会重新以只读方式加载，避免构建期的写时结构长期占用堆内存。

简化实现先做三件事：随机层级、每层固定 `m` 个邻居、`ef` 有界搜索。先不要做量化与磁盘图，把“层级采样不能溢出”“重复向量不能形成汇点”这两个测试补上，再谈性能。

## 核心运行链路

### 链路：进程启动与集合装载

启动顺序决定了故障时的可恢复性。Qdrant 先恢复共识持久状态，再创建 `TableOfContent` 并装载集合，最后才启动网络服务；这样接入层看到集合时，分片与 WAL 已经就绪。

```mermaid
sequenceDiagram
    accTitle: 进程启动时组件按什么顺序就绪
    participant M as main
    participant P as Persistent
    participant T as TableOfContent
    participant R as Consensus
    participant A as REST 与 gRPC
    M->>P: 加载或初始化共识状态
    P-->>M: peer id 与快照元数据
    M->>T: 创建并装载集合
    T-->>M: 集合句柄与运行时
    alt 集群模式
        M->>R: 启动 Raft 线程
        R-->>M: 就绪
    end
    M->>A: 启动接入线程
```

`TableOfContent::new` 会扫描 `collections/`，用 `buffer_unordered(load_concurrency)` 并发加载集合；每个 `Collection::load` 再加载自己的分片与段。随后 `main` 调用 `all_collections` 只是为了记录日志，装载本身已经在构造函数里完成。这个细节很重要：如果你在自己的实现里把集合加载放到第一次请求，启动后的首批查询会承担冷加载延迟。

```rust
// src/main.rs:500-516
    let bootstrap = resolve_bootstrap_uri(args.bootstrap, args.uri.as_ref());

    // Saved state of the consensus.
    let persistent_consensus_state = Persistent::load_or_init(
        &settings.storage.storage_path,
        bootstrap.is_none(),
        args.reinit,
        settings.cluster.peer_id,
    )?;

    let is_distributed_deployment = settings.cluster.enabled;

    let restored_collections = recover_collections_from_snapshot_args(
        args.storage_snapshot,
        args.snapshot,
        args.force_snapshot,
        settings.storage.temp_path.as_deref(),
        &settings.storage.storage_path,
        persistent_consensus_state.this_peer_id(),
        is_distributed_deployment,
    );
```

注意 `Persistent::load_or_init` 的第二个参数是 `bootstrap.is_none()`：没有指定引导节点时，这个 peer 被视为新部署的第一个节点。这个判断同时影响共识状态与后续的集合恢复，因此不能只看 `cluster.enabled`。

### 链路：一次 upsert 如何落盘

写入链路的核心不是“写到哪个段”，而是“什么时候可以回复客户端”。Qdrant 把回复点放在 WAL 之后，把可见性点放在应用之后。

```mermaid
sequenceDiagram
    accTitle: 一次 upsert 在分片内的落盘顺序
    participant C as 客户端
    participant T as ToC
    participant R as 副本集
    participant L as LocalShard
    participant W as Worker
    participant S as Segment
    C->>T: PUT points
    T->>R: update_with_consistency
    R->>L: submit_update
    L->>L: WAL 追加并占队列槽
    L->>W: 投递操作序号
    W->>W: wait 时先刷 WAL
    W->>S: 应用点并更新版本
    S-->>W: 应用完成
    W-->>C: 返回 Completed
```

`Collection::update_from_client` 先按分片拆分操作，再对每个分片并发调用 `update_with_consistency`。如果请求带了分片键，拆分只覆盖该键对应的分片；如果没有，自动分片会按点 ID 哈希到环上的分片。拆分的意义在于：一个批量 upsert 可能跨多个分片，但每个分片只处理自己那一份，失败也能按分片定位。

```rust
// lib/collection/src/collection/point_ops.rs:191-212
        let updates = FuturesUnordered::new();

        {
            let shard_holder = self.shards_holder.clone().read_owned().await;
            let operations = shard_holder.split_by_shard(operation, &shard_keys_selection)?;

            for (shard, operation) in operations {
                let operation = shard_holder.split_by_mode(shard.shard_id, operation);

                let shard = shard.clone();

                updates.push(async move {
                    let mut result = UpdateResult {
                        operation_id: None,
                        status: UpdateStatus::Acknowledged,
                        clock_tag: None,
                    };

                    for operation in operation.update_all {
                        result = shard
                            .update_with_consistency(operation, wait, timeout, ordering, false)
                            .await?;
                    }
```

这里用 `FuturesUnordered` 而不是 `try_join_all`，是为了让所有分片的更新都执行到底：某个分片失败时，其他分片可能已经写入，提前取消会留下更难解释的部分成功状态。最终结果按分片汇总，部分失败会被包装成 `InconsistentShardFailure`。

### 链路：一次搜索如何跨分片合并

搜索链路要同时处理三件事：选哪些分片、每个副本集读哪个副本、段级结果如何合并。

```mermaid
sequenceDiagram
    accTitle: 搜索请求如何跨分片与副本合并
    participant C as 客户端
    participant T as ToC
    participant COL as Collection
    participant R as 副本集
    participant S as Segment
    C->>T: POST points query
    T->>COL: core_search_batch
    COL->>COL: 选择目标分片
    loop 每个目标分片
        COL->>R: core_search
        R->>S: 段内向量检索
        S-->>R: 候选点
        R-->>COL: 分片结果
    end
    COL->>COL: 按分数合并去重
    COL-->>C: TopK
```

`Collection::do_core_search_batch` 先调用 `select_shards` 得到目标副本集，再对每个分片并发调用 `core_search`，最后 `merge_from_shards`。副本集内部优先读本地副本；本地不可读或正在更新时，才按 `read_fan_out_factor` 把请求扩散到远端。若请求带 `routing_token`，候选副本会按 `(token, peer_id)` 的稳定哈希排序，关闭本地偏好，使同一 token 固定落到同一副本。

```rust
// lib/collection/src/collection/search.rs:159-177
        let targets = self
            .select_shards(shard_selection, |shard, shard_key| {
                (Arc::clone(shard), shard_key.cloned())
            })
            .await?;

        // query all shards concurrently
        let all_searches = targets.into_iter().map(|(shard, shard_key)| {
            let request = request.clone();
            async move {
                let mut records = shard
                    .core_search(
                        request,
                        read_consistency,
                        routing_token,
                        shard_selection.is_shard_id(),
                        timeout,
                    )
                    .await?;
                if shard_key.is_some() {
                    for batch in &mut records {
                        for point in batch {
                            point.shard_key.clone_from(&shard_key);
                        }
                    }
                }
                CollectionResult::Ok(records)
            }
        });
```

读一致性参数决定“凑齐多少个副本响应才能返回”。默认是 `Factor(1)`，即读一个副本；`All`、`Quorum`、`Majority` 会提高要求，副本数不足时直接报错，而不是返回可能过期的结果。这里的取舍很明确：一致性越高，尾延迟越差，但跨副本的读偏差越小。

### 链路：分片迁移如何切换副本

迁移是唯一同时修改“数据”和“拓扑”的链路，因此它必须把数据面的追赶与元数据的提交交错起来。

```mermaid
sequenceDiagram
    accTitle: 分片迁移如何从提案走到副本激活
    participant D as Dispatcher
    participant R as Raft
    participant C as Collection
    participant Q as 队列代理
    participant P as 目标节点
    D->>R: 提交 TransferShard
    R->>C: 应用已提交操作
    C->>C: 校验源与目标副本
    C->>Q: 包装本地分片
    Q->>P: 流式发送记录
    P-->>C: 接收完成
    C->>R: 提交完成操作
    R->>C: 目标副本置为 Active
```

迁移开始时，目标副本的初始状态由传输方法决定：流式记录是 `Partial`，快照或 WAL 增量是 `Recovery`，重分片则按方向进入 `Resharding` 或 `ReshardingScaleDown`。这个映射不是随意选的：`Partial` 允许继续接收写入，适合边传边追；`Recovery` 拒绝普通写入，适合先恢复一个一致快照再补增量。

```rust
// lib/collection/src/collection/shard_transfer.rs:134-158
    async fn initial_replica_state_for_transfer(
        &self,
        method: ShardTransferMethod,
    ) -> CollectionResult<ReplicaState> {
        let initial_state = match method {
            ShardTransferMethod::StreamRecords => ReplicaState::Partial,
            ShardTransferMethod::Snapshot | ShardTransferMethod::WalDelta => ReplicaState::Recovery,
            ShardTransferMethod::ReshardingStreamRecords => {
                let direction = self.resharding_state().await.map(|state| state.direction);

                let Some(direction) = direction else {
                    return Err(CollectionError::bad_input(
                        "can't start resharding transfer, because resharding is not in progress",
                    ));
                };

                match direction {
                    ReshardingDirection::Up => ReplicaState::Resharding,
                    ReshardingDirection::Down => ReplicaState::ReshardingScaleDown,
                }
            }
        };

        Ok(initial_state)
    }
```

完成回调不会直接改本地状态，而是构造 `finish_transfer` 共识操作再提交；目标副本只有在共识应用后才切到 `Active`。这样即使源节点在回调后崩溃，其他节点对“迁移是否完成”仍有同一个答案。

## 关键机制与设计取舍

### 机制：Raft Ready 的持久化顺序

读图目标：看清 Raft 一次 `Ready` 中，哪些步骤必须在前，哪些可以后。

```mermaid
flowchart TD
    accTitle: Raft Ready 的处理顺序与持久化边界
    A([收到 Ready]):::entry --> B[发送消息]:::core
    B --> C{含快照}:::warn
    C -->|是| D[应用快照并清 WAL]:::danger
    C -->|否| E[追加日志条目]:::core
    D --> E
    E --> F[持久化 HardState]:::store
    F --> G[应用已提交条目]:::core
    G --> H([推进 applied]):::ok
```

```rust
// src/consensus.rs:1164-1177，process_ready
        let committed_entries = ready.take_committed_entries();
        is_idle &= committed_entries.is_empty();

        // Should be done after Hard State is saved, so that `applied` index is never bigger than `commit`.
        let stop_consensus = handle_committed_entries(&committed_entries, &store, &mut self.node)
            .context("Failed to handle committed entries")?;

        if stop_consensus {
            return Ok((None, None, false));
        }

        // Advance the Raft.
        let light_rd = self.node.advance(ready);
        Ok((Some(light_rd), role_change, is_idle))
```

这个顺序维护一条不变量：==`applied` 索引永远不能超过已持久化的 `commit`==。如果先应用已提交条目、再持久化 HardState，进程在两步之间崩溃，重启后可能认为自己只提交到更早的位置，但状态机已经前进了，出现无法回滚的“超前应用”。

快照路径还有两个边界。`apply_snapshot` 先更新持久化状态，再清空旧 WAL；注释解释了为什么不能反过来：如果先清 WAL 再崩溃，节点会丢失追赶所需的日志。清空之后还要显式唤醒等待中的共识操作，因为某个操作可能通过快照而不是日志条目交付，等待者否则会一直阻塞到超时。

::principle[先持久化状态，再应用或清理依赖它的数据]

### 机制：WAL 先写后应用与确认水位

读图目标：看清 WAL 的 ack 为什么不能简单等于“已刷段版本”。

```mermaid
flowchart TD
    accTitle: WAL ack 水位由哪个最小值决定
    A([刷段完成]):::entry --> B{有失败操作}:::warn
    B -->|是| C[取失败操作序号]:::danger
    B -->|否| D[取已刷版本]:::core
    C --> E[与刷盘版本取最小]:::core
    D --> E
    E --> F{有 WAL pin}:::warn
    F -->|是| G[暂不 ack]:::warn
    F -->|否| H([ack 推进]):::ok
```

```rust
// lib/collection/src/update_workers/flush_workers.rs:111-131
        // Persist the clock maps before acknowledging, so the WAL is never truncated past clocks
        // that are still only in memory. A pin holds back the acknowledge, not this: the clocks
        // are durable state of their own, and a pin at the very first entry would otherwise
        // suppress persisting them for as long as it is held.
        if let Err(err) = clocks.store_if_changed(&shard_path) {
            log::warn!("Failed to store clock maps to disk: {err}");
            segments.write().report_optimizer_error(err);
        }

        // Read the pins under the WAL lock. Pins are taken under it too, so no pin can be taken
        // between reading the pins and acknowledging.
        let mut wal_lock = wal.blocking_lock();

        let Some(ack) = wal_ack_version(confirmed_version, &wal_ack_pins) else {
            return;
        };

        if let Err(err) = wal_lock.ack(ack) {
            log::warn!("Failed to acknowledge WAL version: {err}");
            segments.write().report_optimizer_error(err);
        }
```

三个值共同决定 ack：段已确认刷盘的版本、失败操作的最小序号、以及迁移等场景持有的 WAL pin。取最小值保证“被截断的日志一定已经不再需要”：失败操作还要重试，pin 对应的记录还要传给目标副本，二者都会把水位压住。

这里的设计取舍是**用磁盘换恢复确定性**。WAL 不立即随每次写入截断，段也不必每次写入都刷盘；代价是磁盘上会保留一段可重放历史，恢复时要重放到最后一个已确认版本。对写入吞吐友好，对磁盘容量与恢复时间不友好。

### 机制：副本状态机与代理写

读图目标：看清迁移窗口内目标副本经过哪些状态，以及哪些状态允许写入。

```mermaid
stateDiagram-v2
    accTitle: 分片迁移中目标副本的状态迁移
    [*] --> Partial: 流式
    [*] --> Recovery: 快照或增量
    Recovery --> Partial: 数据落地
    Partial --> ActiveRead: 追平待切换
    ActiveRead --> Active: 完成切换
    Partial --> Active: 迁移完成
    Partial --> Dead: 迁移中止
    Recovery --> Dead: 恢复失败
    Active --> [*]
```

| 状态 | 进入条件 | 读 / 写表现 | 可执行操作与备注 |
| --- | --- | --- | --- |
| `Active` | 首次激活或迁移完成 | 可读、可写 | 正常服务，可作为读源 |
| `Dead` | 节点失联或迁移中止 | 不可读，仅 `force` 可写 | 需要恢复或重建副本 |
| `Partial` | 流式迁移开始 | 不可读、可写 | 边接收边追平，适合在线迁移 |
| `Initializing` | 新建集合或分片 | 不可读、可写 | 启动时若卡住会被提升为 `Active` |
| `Listener` | 材料未说明 | 不可读、可写 | 备份型副本，写等待会降级 |
| `PartialSnapshot` | 旧版本快照迁移 | 不可读，仅 `force` 可写 | 1.9 起废弃，仅兼容旧状态 |
| `Recovery` | 快照或 WAL 增量恢复 | 不可读，仅 `force` 可写 | 先恢复一致快照，再补增量 |
| `Resharding` | 重分片向上迁移 | 不可读、可写 | 点正在迁入 |
| `ReshardingScaleDown` | 重分片向下迁移 | 可读、可写 | 源码把它视作 `Active` |
| `ActiveRead` | 流式迁移追平、待切换 | 可读、可写 | 读已开放，写仍按迁移路径 |
| `ManualRecovery` | 材料未说明 | 不可读，仅 `force` 可写 | 手工恢复，启动时不视为损坏 |

```rust
// lib/collection/src/shards/replica_set/update.rs:72-88
        // Decide whether to apply the operation in the current replica state.
        // `force` and a force-tagged clock both bypass the recovery-state guard.
        let accepts_operation = match state {
            ReplicaState::Active
            | ReplicaState::Partial
            | ReplicaState::Initializing
            | ReplicaState::Listener
            | ReplicaState::Resharding
            | ReplicaState::ReshardingScaleDown
            | ReplicaState::ActiveRead => true,
            // Recovery states only accept updates with an explicit force flag.
            ReplicaState::PartialSnapshot | ReplicaState::Recovery => {
                force || operation.clock_tag.is_some_and(|tag| tag.force)
            }
            // Dead/ManualRecovery only accept updates when the caller forces.
            ReplicaState::Dead | ReplicaState::ManualRecovery => force,
        };
```

这段代码是状态机的“写侧真值”。它把状态拆成四个不同谓词：`is_active` 决定能否作为读源，`is_readable` 决定能否服务查询，`is_updatable` 决定普通写入，`can_be_source_of_truth` 决定迁移源。把它们混成一个 `is_ok` 会在迁移时出问题：`ActiveRead` 可读但不算 active，`Listener` 可写但不可读。

::warning[迁移中的目标副本不是普通副本，读写谓词必须分开判断]

### 机制：过滤搜索的代价规划

读图目标：看清同一个查询为什么会走两条完全不同的执行路径。

```mermaid
flowchart TD
    accTitle: 过滤条件下如何在图搜索与全扫描间选择
    B([估计命中基数]):::entry --> C{最大基数小于阈值}:::core
    C -->|是| D[全扫描]:::ok
    C -->|否| E{最小基数大于阈值}:::core
    E -->|是| F[图搜索]:::core
    E -->|否| G[采样复核]:::warn
    G --> H{采样后判定}:::core
    H -->|小| D
    H -->|大| F
```

```rust
// lib/segment/src/index/hnsw_index/hnsw/read_view/dispatch.rs:134-158
                if query_cardinality.max < self.config.full_scan_threshold {
                    // if cardinality is small - use plain index
                    let _timer =
                        ScopeDurationMeasurer::new(&self.searches_telemetry.small_cardinality);
                    return self.search_vectors_plain(
                        vectors,
                        query_filter,
                        &query_cardinality,
                        top,
                        params,
                        query_context,
                    );
                }

                if query_cardinality.min > self.config.full_scan_threshold {
                    // if cardinality is high enough - use HNSW index
                    return self.search_vectors_with_graph_filtered(
                        vectors,
                        query_filter,
                        &query_cardinality,
                        top,
                        params,
                        query_context,
                    );
                }

                // Fast cardinality estimation is not enough, do sample estimation of cardinality.
```

逻辑很直接：如果过滤最多只能命中很少的点，扫描这些点比在图上绕路更便宜；如果至少会命中很多点，图搜索的候选扩展才划算；两者之间用采样复核，避免估计误差把查询推错路径。

这个机制最容易被误解为“HNSW 支持过滤，所以过滤器不会影响召回”。实际上，带过滤的图搜索仍然是在过滤后的邻域里扩展；当命中集很稀疏时，图可能找不到足够的候选。Qdrant 的应对不是强行在图上回溯，而是切换到“先取命中集，再打分”的全扫描。代价是延迟随命中集增长，收益是结果完整。

::success[用命中基数与阈值判断走图还是扫描，而不是无条件走图]

## 实践建议与设计启示

### 最小可运行：单机

单机版只需要一个数据卷和两个端口。REST 在 `6333`，gRPC 在 `6334`；Dashboard 在 `/dashboard`。内部 gRPC 的 `6335` 只在集群模式使用。

```mermaid
flowchart TD
    accTitle: 单机部署的端口与存储边界
    subgraph Host[容器或主机]
        REST[REST 6333]:::entry
        GRPC[gRPC 6334]:::entry
        P2P[内部 gRPC 6335]:::external
        CORE[Qdrant 进程]:::core
        VOL[(数据目录)]:::store
    end
    CLIENT([客户端]):::entry --> REST
    CLIENT --> GRPC
    REST --> CORE
    GRPC --> CORE
    CORE --> VOL
    PEER([集群其他节点]):::external --> P2P
    P2P --> CORE
```

```bash
docker run -p 6333:6333 -p 6334:6334 \
  -v "$(pwd)/qdrant_storage:/qdrant/storage:z" \
  qdrant/qdrant
```

```bash
curl -X PUT 'http://localhost:6333/collections/demo' \
  -H 'Content-Type: application/json' \
  -d '{"vectors":{"size":4,"distance":"Dot"}}'

curl -X PUT 'http://localhost:6333/collections/demo/points?wait=true' \
  -H 'Content-Type: application/json' \
  -d '{"points":[{"id":1,"vector":[0.9,0.1,0.1,0.0],"payload":{"color":"red"}},{"id":2,"vector":[0.1,0.8,0.1,0.0],"payload":{"color":"blue"}}]}'

curl -X POST 'http://localhost:6333/collections/demo/points/query' \
  -H 'Content-Type: application/json' \
  -d '{"query":[0.9,0.1,0.1,0.0],"limit":2}'
```

`?wait=true` 会让接口等到操作应用完成后再返回；去掉它则只保证请求进入后台流程。若脚本在写入后立刻搜索，应使用 `wait=true`，否则可能读到旧结果。

集群模式需要显式打开 `cluster.enabled`，并让每个节点能通过 `p2p.port` 互相访问。第一个节点不传 `--bootstrap`，后续节点传第一个节点的 URI；`--uri` 用于声明自己的可达地址。

```yaml
cluster:
  enabled: true
  p2p:
    port: 6335
  consensus:
    tick_period_ms: 100
```

### 部署边界

单机与集群的差别不在 API，而在状态归属：单机没有 Raft，元数据操作直接应用；集群多了共识线程、内部 gRPC 与副本状态机。部署时要保证 `storage` 与 `snapshots` 在持久卷上，且同一分片的副本分散到不同故障域。内部 gRPC 不应暴露到公网；它承载 Raft 消息与分片迁移，暴露会同时放大攻击面与误操作风险。

快照恢复是另一条边界。启动参数里的 `--snapshot` 与 `--storage-snapshot` 适合离线恢复；在已运行的集群中恢复集合应使用集合级快照 API，避免与共识状态冲突。源码注释也明确警告不要在现有分布式集群里用启动参数恢复单个集合。

### 选型判据

```mermaid
flowchart TD
    accTitle: 什么条件下选 Qdrant 而不是嵌入式索引
    A([需要向量检索]):::entry --> B{需要持久化与服务化}:::core
    B -->|否| C[嵌入式索引]:::ok
    B -->|是| D{需要过滤与横向扩展}:::core
    D -->|否| E[单机向量库]:::warn
    D -->|是| F{团队能运维集群}:::core
    F -->|否| G[Qdrant 单机]:::ok
    F -->|是| H[Qdrant 集群]:::ok
```

| 场景 | 更合适的选择 | 理由与代价 |
| --- | --- | --- |
| 单进程、数据量有限、无需在线扩容 | 嵌入式索引或单机 Qdrant | 少一层网络与共识；但扩容要停机或重建 |
| 需要过滤、删除、持久化与多租户 | Qdrant 单机 | 段、WAL、payload 索引齐全；运维仍是一台机器 |
| 数据增长不可预测、需要副本与在线迁移 | Qdrant 集群 | 副本与迁移链路完整；代价是共识、内部 gRPC 与更多磁盘 |
| 只需要离线批量相似度 | 离线索引库 | 没有在线写入与恢复问题；但不能直接服务低延迟查询 |

选 Qdrant 的主要理由通常不是“HNSW 更快”，而是“过滤、持久化、副本与迁移能在同一套 API 下工作”。如果这些都不需要，引入一个分布式向量库只会增加运维面。

### 排障路径

```mermaid
flowchart TD
    accTitle: 搜索变慢时按什么顺序排查
    A([搜索变慢]):::entry --> B{段数量是否偏多}:::core
    B -->|是| C[触发优化与合并]:::warn
    B -->|否| D{过滤是否高选择性}:::core
    D -->|是| E[检查载荷索引]:::warn
    D -->|否| F{内存是否吃紧}:::core
    F -->|是| G[启用量化或落盘]:::warn
    F -->|否| H[看 HNSW 参数与副本]:::ok
```

| 可观察症状 | 先检查什么 | 下一步 |
| --- | --- | --- |
| 搜索延迟随数据量线性上升 | 段数量、是否已建 HNSW、`full_scan_threshold` | 触发优化器合并；确认索引已构建 |
| 带过滤的查询忽快忽慢 | 过滤字段是否有 payload 索引、命中基数 | 建索引；用 `explain` 或遥测确认走图还是扫描 |
| 写入返回 `WaitTimeout` | WAL 磁盘空间、更新队列长度、副本是否可写 | 扩容磁盘；检查副本状态与 `wait` 设置 |
| 副本长期不 `Active` | 迁移状态、共识是否正常、目标节点磁盘 | 查 `shard_transfers`；必要时中止并重试迁移 |
| 内存持续上涨 | 向量与图是否常驻、量化配置、低内存模式 | 启用量化或 mmap；用 `low_memory_mode` 排查 |

这些判据都来自源码里的分支，而不是经验数字：段数量对应优化器，过滤对应 payload 索引，写入超时对应 WAL 与队列，副本状态对应状态机。

### 可迁移的设计原则

| 原则 | Qdrant 的做法 | 适用条件与代价 |
| --- | --- | --- |
| 先持久化再发布 | 分片映射先落盘，再更新哈希环与内存表 | 写放大一次；换来失败时内存不脏 |
| 日志先于应用 | 点操作先写 WAL，再投递 worker | 恢复要重放；换来崩溃不丢已确认写 |
| 状态谓词分离 | `is_active`、`is_readable`、`is_updatable` 分开 | 代码更啰嗦；换来迁移期语义清晰 |
| 代价驱动查询计划 | 按命中基数选全扫描或图搜索 | 需要基数估计；换来选择性过滤下的稳定延迟 |

这三条边界最值得记住：==元数据走共识，点数据走 WAL；确认水位取最小值；迁移中的副本不是普通副本==。把这三条写进自己的系统，比复刻某个数据结构更有价值。

## 参考来源

### 相关高星 GitHub 仓库

- [qdrant/qdrant-client](https://github.com/qdrant/qdrant-client)：官方客户端，适合对照 REST/gRPC 请求如何映射到本文的 `PointInsertOperations` 与查询参数。
- [qdrant/vector-db-benchmark](https://github.com/qdrant/vector-db-benchmark)：向量库基准工具，可用于理解段、索引与查询参数对延迟和召回的影响。
- [nmslib/hnswlib](https://github.com/nmslib/hnswlib)：HNSW 的经典实现，适合对照本文的层级采样、邻居启发式与 `ef` 搜索。
- [tikv/raft-rs](https://github.com/tikv/raft-rs)：Qdrant 共识层使用的 Raft 库，适合理解 `Ready`、`HardState` 与 `advance` 的语义。

### 相关深度文章与官方资料

- [Qdrant Storage](https://qdrant.tech/documentation/concepts/storage/)：官方对 collection、shard、segment 三级存储的说明，可与本文的目录与状态归属对照。
- [Qdrant Indexing](https://qdrant.tech/documentation/concepts/indexing/)：HNSW、payload 索引与过滤参数的官方说明，适合补充本文未展开的索引类型。
- [Qdrant Distributed Deployment](https://qdrant.tech/documentation/guides/distributed_deployment/)：集群模式、共识与分片迁移的官方指南，可与本文的 Raft 链路互证。
- [Qdrant Search](https://qdrant.tech/documentation/search/search/)：查询 API 与检索语义，适合核对本文的最小查询示例。
- [Qdrant Quickstart](https://qdrant.tech/documentation/quickstart/)：单机启动与端口说明，适合复现本文的最小运行环境。
- [The Raft Consensus Algorithm](https://raft.github.io/)：Raft 的原始资料与可视化，适合理解 `commit`、`applied` 与快照的边界。
