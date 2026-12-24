---
slug: mooncake-kvcache-transfer-store
title: Mooncake：KVCache 分离式推理的传输引擎与分布式对象存储
summary: 从 Store 的两阶段写入、读租约与副本放置出发，沿着 Transfer Engine 的多传输路由、RDMA 数据面与故障恢复，读懂 Mooncake 如何把控制面与数据面分开。
topics:
- ai-coding
tags:
- streaming
- sdk
- orchestration
- disaggregation
- inference
language: zh
status: published
access: free
published_at: 2026-12-24T08:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/kvcache-ai/mooncake
  references: []
  generated_at: 2026-12-24T08:38:06.409Z
---

# 核心结论

Mooncake 把 KVCache 服务拆成两条独立演进的路径：**Store 控制面**管理对象元数据、副本放置、读租约与驱逐；**Transfer Engine 数据面**把字节从源 buffer 送到目标 buffer。两者通过 `Replica::Descriptor` 交接，描述符携带副本类型、状态、远端地址与传输所需信息。

- **写入是两阶段协议**：`PutStart` 预留并标记 `PROCESSING`，客户端搬运数据，`PutEnd` 才把副本发布为 `COMPLETE`；失败或超时走 `PutRevoke` 或超时回收。`PutEnd` 与 `PutRevoke` 都会校验 `client_id` 和 `shared_kv_allocation_id`，防止延迟完成覆盖新写。
- **读取用租约保护窗口**：`GetReplicaList` 返回可读副本并授予 TTL 租约；客户端在提交传输前和传输结束后检查租约；驱逐器在 key lock 下重新验证租约、hard pin 和副本状态。
- **Master 不经过数据路径**：`==Store Master 只返回描述符与租约，对象载荷由 Store Client 通过 Transfer Engine 直接搬运==`。TE 在多传输路由、RDMA 切片、CQ 完成和失败恢复层完成搬运。
- **代价是显式的生命周期管理**：两阶段写入、租约 TTL、`put_start_discard_timeout`、`put_start_release_timeout`、RDMA 重试预算和 QP 延迟回收，都是为并发与故障边界付出的复杂度。

## 背景

LLM 推理的 KVCache 有两个矛盾：它决定首 token 延迟与长上下文复用效率，却比模型权重更易变、更占内存；在预填充与解码分离的 PD 场景里，KVCache 还要跨实例搬运，而不能只留在本机显存。

```mermaid
classDiagram
  accTitle: Mooncake 如何拆分两层问题
  class N0["Mooncake"]
  class N1["数据位置与生命周期管理"]
  class N2["最小拷贝高带宽搬运"]
  N0 ..> N1 : 拆分职责
  N0 ..> N2 : 拆分职责
```

Mooncake 的出发点是拆开两层问题：一层管理“数据在哪里、能否读、何时可删”，另一层负责“如何以最小拷贝和更高带宽搬运”。[USENIX FAST'25 的 Mooncake 论文](https://www.usenix.org/conference/fast25/presentation/qin)将其概括为 KVCache-centric 的分离式架构；[vLLM 的集成博客](https://vllm.ai/blog/2026-05-06-mooncake-store)与 [SGLang HiCache 的设计资料](https://www.lmsys.org/blog/2025-09-10-sglang-hicache/)则展示了它作为跨实例缓存池与 L3 后端的用法。

| 约束 | 控制面要回答 | 数据面要回答 |
| --- | --- | --- |
| 大对象、低延迟 | 哪个 segment 有空间，副本放在哪里 | 如何零拷贝或一次拷贝搬完，路径是否通 |
| 并发读写 | 对象何时可读，读期间谁保护它 | 传输失败如何切片重试，何时判定失败 |
| 节点与网络故障 | 成员何时加入、退出，写超时如何清理 | 选用哪个 NIC、QP 或 rail，完成回调何时安全释放 |

这也解释了为什么通用 KV 系统不能直接替代 Mooncake：控制面需要对象级状态机与租约，数据面需要注册内存、远端键值和多路径传输，二者共享的只是描述符和生命周期契约。

## 深入分析

本文沿 C++ Mooncake Store 与 classic Transfer Engine 的主链路展开；TENT 作为 TE 的可选运行时单列，PG、EP、Conductor、Reshard 与 Store-RS 不在主链路中。

源码引用基于 commit `212bd8fd1e211eb4b525ce40becc4a41f0079018`。未在源码或官方文档中核实的细节，文中写为「材料未说明」。

## 系统全景

典型用例是：推理进程 A 将一段 KV 写成对象 `hello_key`，推理进程 B 在另一个实例上读取同一 key。A 与 B 都嵌入 Store Client 和 Transfer Engine；Master 只告诉它们对象在哪个 segment、如何寻址，真正的字节由 A 或 B 直接写入或读取注册内存。

```mermaid
flowchart TD
    accTitle: KVCache 分离式推理的系统边界
    subgraph App[推理进程]
        R([推理引擎]):::entry
        C[Store Client]:::core
        T[传输引擎 TE]:::core
    end
    subgraph Control[控制面]
        M[Store Master]:::core
        S[(元数据或 P2P)]:::store
    end
    subgraph Pool[存储池]
        L[(本地段)]:::store
        P[(远端段)]:::store
    end
    R --> C
    C --> M
    C --> T
    T --> S
    T --> L
    T -->|跨节点| P
```

这张图只画两个边界：上方是推理进程，下面把元数据与存储池分出来。`Store Client` 同时依赖 Master 和 TE；Master 只出现在控制面，TE 才知道真实 buffer 地址与传输端点。元数据服务或 P2P 握手为 TE 提供 segment 描述，因此它们也不承载对象载荷。

因此，`==控制面的数据库故障和网络故障不应等同于数据面故障==`；反过来，Master 认为副本 `COMPLETE` 也不代表数据永久存在，Store 仍是一个可驱逐的缓存池。下面的组件表把图中的节点展开到具体入口。

| 主要功能 | 子系统 | 组件 / 入口 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 / 符号 |
| --- | --- | --- | --- | --- | --- | --- |
| 对象元数据、副本放置、租约 | Store 控制面 | `MasterService`、`MasterRpcContract` | `MasterClient`、推理进程 | key + 大小 + `ReplicateConfig` → `Replica::Descriptor[]` 与租约 | `ObjectMetadata`、`SegmentPool` | `mooncake-store/src/master_service.cpp`、`include/master_rpc_contract.h` |
| 写入提交、撤销与超时清理 | Store 控制面 | `MasterService::PutEnd`、`PutRevoke` | Store Client | 写所有权、allocation id、checksum → 状态迁移 | `Replica.status_`、object metadata | `mooncake-store/src/master_service.cpp` |
| 读写编排、副本选择、热缓存 | Store 控制面 | `Client::Put`、`Get`、`BatchGet`、`Query` | 推理引擎、Python Store facade | key + `Slice[]` → 数据或 `ErrorCode` | 客户端 `mounted_segments_`、`QueryResult` | `mooncake-store/src/client_service.cpp` |
| 段内存分配与释放 | Store 控制面 | `BufferAllocatorBase`、`OffsetBufferAllocator`、`CachelibBufferAllocator` | `SegmentPool`、分配请求 | 大小 → `AllocatedBuffer` / 失败 | 段内 allocator、offset handle | `mooncake-store/include/allocator.h`、`src/allocator.cpp` |
| 异步数据搬运与等待 | TE 数据面 | `TransferSubmitter`、`TransferFuture`、`TransferEngine` | Store Client | 副本描述符 + `Slice[]` → 传输提交与完成状态 | batch、future 共享状态 | `mooncake-store/src/transfer_task.cpp`、`mooncake-transfer-engine/include/transfer_engine.h` |
| 多传输路由、RDMA 提交与重试 | TE 数据面 | `MultiTransport`、`RdmaTransport`、`RdmaEndPoint`、`WorkerPool` | `TransferEngineImpl` | `BatchTransfer` 请求 → 逐 slice 完成或失败 | `TransferTask`、QP、CQ、endpoint pool | `mooncake-transfer-engine/src/multi_transport.cpp`、`transport/rdma_transport/` |
| 节点发现与地址交换 | TE 元数据面 | `TransferMetadata`、`SocketHandShakePlugin` | `TransferEngine::init`、`openSegment` | 元数据连接串或 P2P 握手 → `SegmentDesc` | 本地元数据缓存、握手监听 | `mooncake-transfer-engine/src/transfer_metadata.cpp`、`src/transfer_metadata_plugin.cpp` |
| 动态选路、切片调度、遥测 | TE 数据面（可选） | TENT | `TransferEngine`、`TransferSubmitter` | 声明式请求 → 运行时调度与失败恢复 | TENT runtime | `mooncake-transfer-engine/tent/`；`MC_USE_TENT=1` |

表中的“状态归属”是理解边界的关键：Master 保存逻辑副本和租约状态，Store Client 保存本地 segment 与查询结果，TE 保存 batch、slice、QP 和完成状态。三者都没有把别人的状态复制成自己的权威副本；因此，下一步可以分别拆开 Store 与 TE。

## 核心组件逐一拆解

### 子系统一：Store 控制面

Store 控制面由三个角色共同完成一件事：Master 决定“放在哪里、何时可读”，Client 决定“怎么把这次读写编排成数据面调用”，分配器把一段注册内存切成可寻址的 offset。下面的组件小节按这三个角色展开。

#### Store Master：对象状态与放置仲裁

Store Master 是对象目录和副本状态的唯一权威。它不接触对象字节，只负责把 `PutStart`、`PutEnd`、`PutRevoke`、`GetReplicaList`、`MountSegment` 等控制请求转成对象元数据与 segment 分配结果。

```mermaid
classDiagram
    accTitle: Store 控制面的对象与分配依赖
    class MasterService {
        +PutStart()
        +PutEnd()
        +PutRevoke()
        +GetReplicaList()
    }
    class ObjectMetadata {
        +GrantReadLease()
        +IsLeaseExpired()
    }
    class ObjectPart {
        +replicas()
        +checksum()
    }
    class Replica {
        +mark_complete()
        +mark_processing()
        +get_descriptor()
    }
    class Lease {
        +GrantReadLease()
        +IsExpired()
    }
    class ReplicaDescriptor {
        +status
        +descriptor_variant
    }
    class ReplicaAllocationRequest {
        +replicas
        +placement
    }
    class ReplicaAllocator {
        +Allocate()
    }
    MasterService ..> ObjectMetadata
    MasterService ..> ReplicaAllocationRequest
    MasterService ..> ReplicaAllocator
    ObjectMetadata *-- ObjectPart
    ObjectPart o-- Replica
    ObjectMetadata o-- Lease
    Replica ..> ReplicaDescriptor
```

图中 `ReplicaDescriptor` 对应源码里的 `Replica::Descriptor`，`ReplicaAllocator` 是 `placement/replica_allocator.h` 的模板实现。`ObjectMetadata` 不是直接持有 `Replica`，而是通过 `ObjectPart` 聚合；今天每个对象通常只有一个 part，但这个层次为多段对象留了位置。

`ObjectMetadata` 负责把对象内容、权威读租约和 soft-pin 状态包在一个生命周期信封里；`Lease` 是原子 deadline；`ObjectPart` 持有该长度与副本集合；每个 `Replica` 再携带 `ReplicaStatus` 和位置描述符。

| 用法 | 输入 | 输出 / 状态变化 | 失败与边界 |
| --- | --- | --- | --- |
| `PutStart` | key、总长度、`ReplicateConfig` | 分配副本描述符，状态为 `PROCESSING` | 空间不足、stale 写、所有权冲突；客户端尚未发布对象 |
| `PutEnd` | key、写所有权、checksum、目标副本类型 | 目标副本 `COMPLETE`，清除处理中标记 | 所有权或 allocation id 不匹配返回 `INVALID_WRITE`；重复提交仅在目标副本均已完成时幂等 |
| `PutRevoke` | key、写所有权、allocation id、目标类型 | 移除处理中的目标副本 | 只允许对应 owner 且仍有处理中写；错误 allcation 被拒绝 |
| `GetReplicaList` | key、tenant | 可读副本、`lease_ttl_ms`、可选 checksum | 全是 `REMOVED` 返回 `OBJECT_NOT_FOUND`；存在未完成副本但无可读副本返回 `REPLICA_IS_NOT_READY` |
| `MountSegment` | `Segment`、client id | segment 加入池，分配器获得容量 | 重复挂载是幂等成功；HA 路径先预留 OpLog 再持久化 |
| 回收 | 超时、驱逐或删除 | 处理中副本或已完成副本转为 `REMOVED` | 需同时通过租约、副本完整性和复制任务检查 |

```mermaid
flowchart TD
  accTitle: GetReplicaList如何筛选并授予读租约
  N0["GetReplicaList"]
  N1["Master筛选可读副本"]
  N2["全部REMOVED"]
  N3["无可读但未全REMOVED"]
  N4["可读副本非空"]
  N5["GrantReadLease"]
  N6["客户端"]
  N0 -->|"请求副本"| N1
  N1 -->|"全部REMOVED"| N2
  N2 -->|"返回对象不存在"| N6
  N1 -->|"无可读但未全REMOVED"| N3
  N3 -->|"返回尚未就绪"| N6
  N1 -->|"筛出可读副本"| N4
  N4 -->|"key lock内调用"| N5
  N5 -->|"返回lease_ttl_ms"| N6
```

读到 `GetReplicaList` 时，Master 会先筛出可读副本；若所有副本都已 `REMOVED` 就返回对象不存在，否则返回尚未就绪。只有可读副本列表非空时，Master 才在当前 key lock 内调用 `GrantReadLease`，把同一把租约的 deadline 推进到 `now + default_kv_lease_ttl_`，再把 `lease_ttl_ms` 交给客户端。`PutEnd` 用零 TTL 更新租约，并保留已经存在的更晚 deadline。

提交后的状态变化由下面这张状态图给出；它只画本轮源码中可确认的边。

```mermaid
stateDiagram-v2
    accTitle: Replica 写入生命周期
    [*] --> PROCESSING: PutStart
    PROCESSING --> COMPLETE: PutEnd
    PROCESSING --> REMOVED: PutRevoke
    PROCESSING --> REMOVED: 超时清理
    COMPLETE --> REMOVED: Remove 或 Evict
    REMOVED --> [*]
```

| 状态 | 进入条件 | 读路径可见性 | 退出方式 |
| --- | --- | --- | --- |
| `PROCESSING` | `PutStart` 分配副本并插入元数据 | 不可读；`GetReadableReplicaDescriptors` 会过滤 | `PutEnd` 转 `COMPLETE`；`PutRevoke` 或超时清理转 `REMOVED` |
| `COMPLETE` | `PutEnd` 通过所有权与 allocation 校验并标记 | 可被 `GetReplicaList` 返回，受读租约保护 | `Remove`、驱逐或迁移转 `REMOVED` |
| `REMOVED` | 撤销、超时清理、删除或驱逐完成 | 不可读 | 等待资源回收；不再是有效副本 |
| `FAILED` | 源码枚举中存在 `ReplicaStatus::FAILED` | 材料未说明 | 本轮未核验到写入 `FAILED` 的转换路径，故状态图不画这条边 |

`Replica::mark_complete()` 只允许从 `PROCESSING` 进入 `COMPLETE`；`mark_processing()` 允许从 `COMPLETE` 回到 `PROCESSING`，用于重新发布或迁移中的对象。`FAILED` 目前只能确认是枚举成员，不能把“传输失败”想当然地等同于把服务端副本标记为 `FAILED`：客户端失败通常走 `PutRevoke` 或重试，服务端保留 `PROCESSING` 等待清理。

```cpp
// 节选：mooncake-store/src/master_service.cpp — MasterService::PutEnd
// 说明：注释为讲解补充
auto& metadata = accessor.Get();
if (client_id != metadata.client_id) {
    LOG(ERROR) << "Illegal client " << client_id << " to PutEnd key " << key
               << ", was PutStart-ed by " << metadata.client_id;
    return tl::make_unexpected(ErrorCode::ILLEGAL_CLIENT);
}

// 在修改任何 replica 或 checksum 之前，先挡住延迟完成的旧写入
if (IsForegroundWrite(replica_type) &&
    metadata.shared_kv_allocation_id !=
        object_meta.shared_kv_allocation_id) {
    return tl::make_unexpected(ErrorCode::INVALID_WRITE);
}
```

这段代码是写入一致性的核心：`client_id` 保证只有发起 `PutStart` 的客户端能结束写，`shared_kv_allocation_id` 则保证一次延迟到达的 `PutEnd` 不能提交到后来重新分配的对象上。注意它是“校验后再改变状态”，不是等写完再检查；因此旧客户端不能借重试把新写入的状态改坏。

`==只有 PutEnd 通过所有权与 allocation 校验后，副本才从 PROCESSING 进入 COMPLETE==`。这条不变量让读路径可以简单地在 key lock 下过滤状态，也把失败恢复的压力交给写路径和超时清理。

#### 设计与实践：Store Master

- **核心设计**：用统一 `ObjectMetadata` 封装对象、副本与租约；用 `ReplicaStatus` 把“已分配”和“已发布”分开；`ReplicaAllocator` 只负责放置，不承担可见性判断。
- **必须保持的不变量**：读路径不返回 `PROCESSING` 副本；`PutEnd` 与 `PutRevoke` 必验 owner 与 allocation id；`MountSegment` 先建立 client session，再安装 segment，失败要能清理。
- **防止的故障**：延迟 `PutEnd` 覆盖新对象；读请求看到半写数据；崩溃客户端长期占用处理中状态。对应的边界是 `put_start_discard_timeout` 的 stale 清理与 `put_start_release_timeout` 的最终回收。
- **可迁移实践**：把“写分配”当作为一次带 generation 的租约；边界测试构造旧 `PutEnd` 在新 `PutStart` 后到达，预期返回 `INVALID_WRITE`，且新对象最终仍可读。

#### Store Client：把对象请求编排成读写链路

Store Client 同时是应用侧 SDK 和存储服务端。它既向 Master 发元数据 RPC，也管理本机注册的 segment，并通过 Transfer Engine 把副本描述符翻译成读写任务。`Client::Put`、`Get`、`BatchGet` 的主要差异在于怎样查询副本、怎样选择本地或远端路径、失败后怎样收尾。

```mermaid
classDiagram
    accTitle: Store Client 的请求编排依赖
    class Client {
        +Put()
        +Get()
        +BatchGet()
        +Query()
    }
    class MasterClient {
        +PutStart()
        +PutEnd()
        +GetReplicaList()
    }
    class QueryResult {
        +replicas
        +lease_timeout
        +IsLeaseExpired()
    }
    class ReadReplicaSelector {
        +operator()
    }
    class TransferSubmitter {
        +submit()
    }
    class TransferFuture {
        +wait()
        +get()
    }
    class TransferEngine
    class ReplicaDescriptor {
        +status
        +descriptor_variant
    }
    Client *-- MasterClient
    Client *-- TransferSubmitter
    Client o-- TransferEngine
    Client ..> QueryResult
    Client ..> ReadReplicaSelector
    Client ..> ReplicaDescriptor
    TransferSubmitter ..> TransferEngine
    TransferSubmitter ..> TransferFuture
    ReadReplicaSelector ..> ReplicaDescriptor
```

图中的 `ReadReplicaSelector` 对应 `Client::ReadReplicaSelector`，`ReplicaDescriptor` 对应 `Replica::Descriptor`。`Client` 拥有 `MasterClient` 与 `TransferSubmitter`，共享 `TransferEngine`；它同时保存 `mounted_segments_`，因此本进程既能发布数据，也能作为远端数据的宿主。

```mermaid
flowchart TD
  accTitle: Query、Get、Put如何编排读写链路
  N0["Store Client"]
  N1["Client::Query"]
  N2["GetReplicaList"]
  N3["QueryResult"]
  N4["Client::Get"]
  N5["Client::Put"]
  N6["PutStart"]
  N7["FinalizeDecision"]
  N0 -->|"发起读链路"| N1
  N1 -->|"请求副本列表"| N2
  N2 -->|"转成截止时间"| N3
  N3 -->|"选择副本并校验"| N4
  N0 -->|"发起写链路"| N5
  N5 -->|"先发PutStart"| N6
  N6 -->|"返回处理中副本"| N5
  N5 -->|"搬运后决定"| N7
  N7 -->|"全部提交或撤销"| N5
```

`Client::Query` 通过 `MasterClient::GetReplicaList` 获取副本列表和 `lease_ttl_ms`，转成带 `steady_clock` 截止时间的 `QueryResult`；`Client::Get` 再选择副本、提交读并做校验。`Client::Put` 则反过来先发 `PutStart`，拿到处理中副本后搬运数据，最后根据 `DetermineFinalizeDecision` 决定全部提交还是全部撤销。

| 用法 | 输入 | 输出 / 成功条件 | 失败与边界 |
| --- | --- | --- | --- |
| `Put` | key、`Slice[]`、`ReplicateConfig` | 至少满足配置的副本分配并完成传输，收尾成功 | `OBJECT_ALREADY_EXISTS` 直接成功的幂等路径；传输失败或收尾失败按模式 `PutRevoke` |
| `Get` | key + 目标 slices | 按 `QueryResult` 读副本；成功后校验大小与可选 checksum | 租约过期返回 `LEASE_EXPIRED`；找不到可读副本、传输失败或 checksum 不匹配 |
| `BatchGet` | 多组 key 与 slices | 逐 key 的结果数组，单 key 失败不悄悄丢弃 | 每个 key 独立判断租约；本地热缓存命中可重定向 |
| `Query` | key | `QueryResult`：副本、租约截止时间、checksum、tenant | 不搬数据；对象不存在或副本未就绪按错误返回 |
| `MountSegmentAndGetId` | 本地内存、大小、协议 | 注册内存后向 Master 挂载 segment | 重叠或参数错误先拒绝；`registerLocalMemory` 失败则不挂载 |

```mermaid
flowchart TD
  accTitle: Get如何选择副本并校验租约
  N0["Client::Get"]
  N1["ReadReplicaSelector"]
  N2["单副本或无affinity"]
  N3["多副本且有affinity"]
  N4["选中副本"]
  N5["IsLeaseExpired"]
  N6["数据传输"]
  N7["调用者"]
  N0 -->|"调用选择器"| N1
  N1 -->|"单副本或无affinity"| N2
  N1 -->|"多副本且有affinity"| N3
  N2 -->|"首个完成副本"| N4
  N3 -->|"最优副本"| N4
  N4 -->|"提交前检查"| N5
  N5 -->|"检查后提交"| N6
  N6 -->|"传输后再次检查"| N5
  N6 -->|"允许返回数据"| N7
```

`Client::Get` 在选择副本时调用 `MakeReadReplicaSelector()`：无 HCA affinity 或单副本时直接找第一个完成副本，否则按本地与远端、HCA affinity、远端评分选最优。无论选哪一个，提交前先检查 `IsLeaseExpired`，传输完成后再次检查；这意味着“数据已经传到”与“调用者仍被允许返回数据”是两回事。

```cpp
// 节选：mooncake-store/src/client_service.cpp — DetermineFinalizeDecision
// 说明：注释为讲解补充；省略了 FLEXIBLE_DUAL_REPLICA 的后续分支
FinalizeDecision DetermineFinalizeDecision(
    const ReplicateConfig& config, const ReplicaTransferSummary& summary) {
    const auto write_mode = DetermineReplicaWriteMode(config);
    const bool allocation_satisfied =
        HasExpectedReplicaAllocation(config, summary);

    if (write_mode != ReplicaWriteMode::FLEXIBLE_DUAL_REPLICA) {
        const bool all_transfers_succeeded =
            AllAllocatedTransfersSucceeded(summary);
        if (allocation_satisfied && all_transfers_succeeded) {
            return {.end_type = ReplicaType::ALL,
                    .revoke_type = std::nullopt,
                    .success = true,
                    .error = ErrorCode::OK};
        }
        return {.end_type = std::nullopt,
                .revoke_type = ReplicaType::ALL,
                .success = false,
                .error = allocation_satisfied
                             ? (summary.first_error == ErrorCode::OK
                                    ? ErrorCode::TRANSFER_FAIL
                                    : summary.first_error)
                             : ErrorCode::NO_AVAILABLE_HANDLE};
    }
    // 双副本模式：memory 与 nof/shared 中一方成功，可只提交成功侧
    // 并撤销失败侧；两侧都失败才整体失败
}
```

```mermaid
flowchart TD
  accTitle: 普通可靠与双副本模式如何判定成功
  N0["普通可靠模式"]
  N1["分配满足且所有已分配传输成功"]
  N2["ReplicaType::ALL"]
  N3["FLEXIBLE_DUAL"]
  N4["memory"]
  N5["NOF_SSD"]
  N6["SHARED_NVME_KV"]
  N7["调用者"]
  N0 -->|"要求"| N1
  N1 -->|"未满足时撤销"| N2
  N3 -->|"仅一侧成功"| N4
  N3 -->|"仅一侧成功"| N5
  N5 -->|"或"| N6
  N3 -->|"仍返回成功"| N7
```

普通可靠模式要求“分配满足且所有已分配传输成功”，否则 `revoke_type = ReplicaType::ALL`；`FLEXIBLE_DUAL_REPLICA` 则允许 memory 与 `NOF_SSD` 或 `SHARED_NVME_KV` 中只成功一侧：提交成功侧、撤销失败侧，调用者仍得到成功。这样做提升了可用性，但调用者不能假定“写成功”等于“所有请求的副本都存在”。

`Client::Put` 在 `PutStart` 返回 `OBJECT_ALREADY_EXISTS` 时直接返回成功，不重复搬数据；在收尾阶段则依赖上面的决策统一提交或撤销。`Client` 不把 Master 的租约或副本信息缓存成永久状态，所有读都必须从一次新的 `Query` 开始。

#### 设计与实践：Store Client

- **核心设计**：客户端同时掌握元数据出口和数据面入口；`QueryResult` 把“副本列表 + 租约截止时间 + checksum”打包成一个有明确有效期的读上下文。
- **必须保持的不变量**：提交传输前检查租约；`PutStart` 与 `PutEnd`/`PutRevoke` 必须成对；数据大小与 `Slice[]` 总长一致；本地 buffer 必须先向 TE 注册，再向 Master 挂载。
- **防止的故障**：租约过期后继续读被驱逐的副本；写失败遗留 `PROCESSING` 状态；双副本模式下失败侧拖累成功侧。边界是“传输结束再检查租约”，所以复制或读耗时接近 TTL 时必须重新查询。
- **可迁移实践**：把控制决策抽成纯函数（如 `DetermineFinalizeDecision`），让失败组合可单测；边界测试构造“memory 成功、secondary 失败”，预期只提交 memory 且只撤销 secondary。

#### 分配器、段与对象布局

Master 只记录 segment 的范围、协议、端点和 allocation；真正的虚拟地址与注册内存由 Client 侧提供。分配器把一段连续的 segment 切成 `AllocatedBuffer`，后者持有指向 allocator 的弱引用、offset handle 与 segment 生命周期信息。

```mermaid
classDiagram
    accTitle: 段内存的分配与生命周期
    class BufferAllocatorBase {
        <<interface>>
        +allocate()
        +deallocate()
    }
    class CachelibBufferAllocator
    class OffsetBufferAllocator
    class AllocatedBuffer {
        +get_descriptor()
    }
    class AllocatedBufferDescriptor {
        +size_
        +buffer_address_
        +transport_endpoint_
    }
    class SegmentLifetime {
        +isValid()
        +isServing()
    }
    BufferAllocatorBase <|-- CachelibBufferAllocator
    BufferAllocatorBase <|-- OffsetBufferAllocator
    BufferAllocatorBase ..> AllocatedBuffer
    AllocatedBuffer *-- SegmentLifetime
    AllocatedBuffer ..> AllocatedBufferDescriptor
```

图中 `AllocatedBufferDescriptor` 对应 `AllocatedBuffer::Descriptor`。`OffsetBufferAllocator` 依赖 offset allocator 返回的 handle 和指针；`AllocatedBuffer` 不复制内存，只描述已分配地址范围、协议和传输端点。`SegmentLifetime` 把 segment 的这一代实例与 client session 绑定，避免旧 session 释放后留下看似仍可用的 buffer。

```mermaid
flowchart TD
  accTitle: 分配器如何分派并避免悬挂状态
  N0["CreateAllocator"]
  N1["CachelibAllocator"]
  N2["OffsetAllocator"]
  N3["Master"]
  N4["BufferAllocatorBase"]
  N5["空指针"]
  N6["调用方"]
  N7["已声明但无空间"]
  N0 -->|"按配置分派"| N1
  N0 -->|"按配置分派"| N2
  N3 -->|"只依赖"| N4
  N1 -->|"分配失败返回"| N5
  N2 -->|"分配失败返回"| N5
  N5 -->|"必须处理"| N6
  N6 -->|"未处理就插入元数据"| N7
```

`CreateBufferAllocator` 按配置在 `CachelibBufferAllocator` 与 `OffsetBufferAllocator` 之间分派；Master 只依赖 `BufferAllocatorBase`，所以放置策略和具体分配器可以分开演进。分配失败返回空指针，调用方必须在插入对象元数据前处理，否则会留下“已声明但无空间”的悬挂状态。

```cpp
// 节选：mooncake-store/src/allocator.cpp — OffsetBufferAllocator::allocate
// 说明：注释为讲解补充
std::unique_ptr<AllocatedBuffer> OffsetBufferAllocator::allocate(size_t size) {
    if (!offset_allocator_) {
        LOG(ERROR) << "allocator_status=not_initialized";
        return nullptr;
    }

    std::unique_ptr<AllocatedBuffer> allocated_buffer = nullptr;
    try {
        auto allocation_handle = offset_allocator_->allocate(size);
        if (!allocation_handle) {
            return nullptr;
        }
        void* buffer_ptr = allocation_handle->ptr();
        allocated_buffer = std::make_unique<AllocatedBuffer>(
            shared_from_this(), buffer_ptr, size, std::move(allocation_handle));
    } catch (const std::exception& e) {
        LOG(ERROR) << "allocation_exception error=" << e.what();
        return nullptr;
    } catch (...) {
        LOG(ERROR) << "allocation_unknown_exception";
        return nullptr;
    }

    RecordAllocation(size);
    return allocated_buffer;
}
```

`deallocate` 不手工计算 offset 归还，而是重置 `offset_handle_` 并记录释放；RAII 保证正常路径和异常路径都不泄漏。这里的关键契约是 `size` 与 handle 一致、`buffer_ptr` 落在 allocator 的地址域内、`RecordAllocation` 只记录成功分配。

#### 设计与实践：分配器与段

- **核心设计**：Master 负责“哪个 segment、多少 offset”，Client 负责“哪段注册地址、哪个传输端点”；`AllocatedBuffer` 把两者连接起来。
- **必须保持的不变量**：分配与释放成对；segment 先 `registerLocalMemory` 再 `MountSegment`；`AllocatedBuffer` 的有效期不超过 segment 的当前代。
- **防止的故障**：挂载未注册内存导致远端无法访问；旧副本引用已释放 offset；重复挂载或失败挂载污染 segment pool。边界测试可注入分配失败或替换旧 session，确认旧 handle 不会被当作新 buffer。
- **可迁移实践**：在“声明空间”和“物理注册”分离的系统中，给分配 handle 加上代际或 session 绑定；边界测试让旧 session 的释放晚于新 session 挂载，预期旧 handle 失效而不是误释放新区域。

### 设计与实践：Store 子系统

Store 子系统的分工是：Master 做对象状态机与放置决策，Client 做请求编排与副本选择，分配器把段内存变成可寻址 buffer，租约和 key lock 把并发读写隔开。它们共同保证同一件事：`==读取者只会看到已完成且仍在租约保护内的对象==`。

这个保证有清晰的外部边界：Store 文档将对象定义为写入后不可变、读取返回完整内容；HA 只复制元数据，不复制 payload，且 Store 是可驱逐缓存。`FAILED` 状态、软 pin 恢复、组级驱逐的完整原子性不能从本轮源码中扩写成更强承诺。

| 可迁移实践 | 适用条件 | 代价 | 更简单替代 | 最小契约 | 边界测试与预期结果 |
| --- | --- | --- | --- | --- | --- |
| 两阶段写与写所有权 fencing | 同一 key 可能被重试、延迟完成或多客户端并发写 | 多一次 `PutStart`/`PutEnd` RPC；需要超时状态与回收 | 单 RPC 直写只适合无并发、可丢弃脏写的场景，代价是失败后难恢复 | 写入必须携带 owner 与 allocation id；提交前校验，失败返回 `INVALID_WRITE` | 旧 `PutEnd` 在新 `PutStart` 后到达应被拒绝；新对象仍为 `COMPLETE`；旧 `PutRevoke` 不能撤销新分配 |
| 租约加 key lock 下复核 | 读跨 RPC 与数据搬运，驱逐与读并发 | 需要维护 deadline、TTL 与索引；TTL 过长会降低驱逐效率 | 读时不做租约、只靠驱逐后重试更简单，但可能搬走正在读的数据 | 授权时原子取最大 deadline；提交前后检查；驱逐候选在 key lock 下再次检查 | 活跃租约对象不被驱逐；过期后 `Get` 返回 `LEASE_EXPIRED`；`force=true` 删除仍需通过 replica 完整性检查 |

### 子系统二：Transfer Engine 数据面

```mermaid
sequenceDiagram
  accTitle: Transfer Engine 如何组织批量搬运请求
  participant N0 as "Transfer Engine"
  participant N1 as "目标 segment"
  participant N2 as "本地 buffer"
  participant N3 as "BatchTransfer"
  participant N4 as "MultiTransport"
  participant N5 as "RDMA transport"
  participant N6 as "WorkerPool"
  participant N7 as "元数据层"
  N0 ->> N1 : 打开并获取可寻址元数据
  N0 ->> N2 : 注册本地 buffer
  N0 ->> N3 : 提交 BatchTransfer
  N0 ->> N3 : 查询 task 或 batch 状态
  N3 ->> N4 : 路由请求
  N4 ->> N5 : 选择具体 transport
  N5 ->> N6 : 完成事件与失败恢复
  N0 ->> N7 : 交换 segment 描述
```

Transfer Engine 把“把数据从 A 搬到 B”变成一组可按批提交的请求：先打开目标 segment 获得可寻址元数据，再注册本地 buffer，提交 `BatchTransfer`，最后查询每个 task 或 batch 的状态。MultiTransport 负责把请求路由到具体 transport，RDMA transport 负责把请求拆成 WR 并送入 QP，WorkerPool 负责完成事件与失败恢复，元数据层负责交换 segment 描述。

#### Transfer Engine：Segment 与 BatchTransfer

```mermaid
classDiagram
  accTitle: 经典模式如何组织门面与实现
  class N0["TransferEngine"]
  class N1["Store 和上层应用"]
  class N2["metadata cache"]
  class N3["本地注册内存"]
  class N4["batch id"]
  class N5["TransferEngineImpl"]
  class N6["MultiTransport"]
  class N7["Transport 实现"]
  N1 ..> N0 : 使用统一门面
  N5 ..> N0 : 经典实现
  N5 ..> N6 : 持有
  N6 ..> N7 : 持有各个实现
  N0 ..> N2 : 管理
  N0 ..> N3 : 管理
  N0 ..> N4 : 管理
  N0 ..> N7 : 管理 transport 实例
```

`TransferEngine` 是 Store 和上层应用看到的统一门面；它管理 metadata cache、本地注册内存、transport 实例和 batch id。经典的实现路径由 `TransferEngineImpl` 持有 `MultiTransport`，再由后者持有各个 `Transport` 实现；TENT 是另一条可选运行时，类图只画 classic 模式。

```mermaid
classDiagram
    accTitle: Transfer Engine 的分层与传输实现
    class TransferEngine {
        +init()
        +openSegment()
        +registerLocalMemory()
        +submitTransfer()
    }
    class TransferEngineImpl {
        +getMetadata()
        +getTransport()
    }
    class MultiTransport {
        +submitTransfer()
        +selectTransport()
    }
    class Transport {
        <<interface>>
        +submitTransfer()
        +getTransferStatus()
    }
    class RdmaTransport
    class TcpTransport
    class TransferRequest {
        +opcode
        +target_id
        +target_offset
    }
    TransferEngine o-- TransferEngineImpl
    TransferEngineImpl o-- MultiTransport
    MultiTransport o-- Transport
    Transport <|-- RdmaTransport
    Transport <|-- TcpTransport
    Transport ..> TransferRequest
```

`Segment` 是一段可被远端寻址的地址空间，RAM segment 可以注册 DRAM 或加速器内存，NVMe-oF segment 则可以暴露持久层；`BatchTransfer` 聚合多个异步 READ/WRITE。`TransferRequest` 只描述一次逻辑读写，不绑定具体 transport；`transport_hint`、`producer_event`、`task_group_id`、`priority` 和 `nic_hint` 等字段主要服务于 TENT 或特定 transport 的可选调度。

```cpp
// 节选：mooncake-transfer-engine/include/transport/transport.h
// Transport::TransferRequest；说明：注释为讲解补充
struct TransferRequest {
    enum OpCode { READ, WRITE };
    enum Priority { PRIO_HIGH = 0, PRIO_MEDIUM = 1, PRIO_LOW = 2 };
    static constexpr uint64_t kNoTaskGroup = 0;

    OpCode opcode;
    void *source;
    SegmentID target_id;
    uint64_t target_offset;
    size_t length;
    int advise_retry_cnt = 0;
    int transport_hint = 0;     // TENT 提示；classic transport 忽略
    void *producer_event = nullptr; // TENT 事件依赖
    int intent_type = 0;
    uint64_t task_group_id = kNoTaskGroup;
    int priority = PRIO_MEDIUM;
    int nic_hint = -1;          // 仅供 classic RDMA 等作为初始建议
};
```

```mermaid
flowchart TD
  accTitle: 请求如何落到传输与 NIC
  N0["请求方"]
  N1["TransferRequest"]
  N2["SegmentDesc"]
  N3["buffer range"]
  N4["openSegment"]
  N5["TE"]
  N6["transport/NIC"]
  N0 -->|"构造请求"| N1
  N1 -->|"交给 TE 提交"| N5
  N0 -->|"获取逻辑句柄"| N4
  N4 -->|"返回逻辑句柄"| N0
  N5 -->|"按 target_id 读取"| N2
  N5 -->|"匹配注册 buffer"| N3
  N5 -->|"按地址与拓扑选择"| N6
```

请求本身不含目标 rkey 或 NIC：这些信息由 `target_id` 对应的 `SegmentDesc` 和本地已注册 buffer 决定。`openSegment` 只拿回一个逻辑句柄；TE 在提交时结合 segment 描述、buffer range、地址命中与拓扑选择 transport/NIC，因而同一个 `TransferRequest` 在不同部署里可以落到 RDMA、TCP 或其他已安装的传输。

| 动作 | 主要责任 | 观察到的输出 / 边界 |
| --- | --- | --- |
| `registerLocalMemory` | 把本地 buffer 注册到各 transport，更新 segment 元数据 | 失败会回滚已完成的注册；注册必须在远端访问前完成 |
| `openSegment` | 解析远端 segment 名称、缓存描述 | P2P 模式下这一步可能触发握手；元数据服务不具备时返回错误 |
| `submitTransfer` | 分配 batch，校验请求，路由到 transport | 提交成功不等于每个 task 成功；需查 `getTransferStatus` 或 batch 状态 |
| `getTransferStatus` / `getBatchTransferStatus` | 返回 `WAITING`、`PENDING`、`COMPLETE`、`FAILED` 等状态 | 状态查询是完成语义的权威；完成通知只是 opt-in 便利设施 |
| `freeBatchID` | 回收 batch 资源 | 若仍有 task 或完成回调持有 batch，释放会延迟或被拒绝 |

`TransferEngine` 的公开 API 还提供 `completionFd()`、`enableBatchCompletionNotification` 与 `drainCompletions`：这是 classic TE 的批量完成通知设施，应用仍必须通过 status 查询确认终态；TENT 不实现这套设施。

#### 设计与实践：Transfer Engine

- **核心设计**：`TransferRequest` 只描述语义，transport 决定执行；segment/buffer 元数据与 batch 状态分开，使同一 API 可以覆盖多种承载和拓扑。
- **必须保持的不变量**：提交前所有 buffer 已注册且长度覆盖请求；batch 的生命周期长于所有 task 和完成回调；查询状态前不能假定提交成功等于完成。
- **防止的故障**：未注册内存导致远端访问失败；batch 在 completion callback 仍引用时被释放；把 P2P handshake 误当成独立的强一致服务发现。边界测试可使回调在 `freeBatchID` 期间仍活跃，预期释放被延迟而不是出现悬垂引用。
- **可迁移实践**：把“提交”与“完成”分开建模成 batch/task 两层，所有成功判断都基于终态查询；边界测试在提交后立刻取消或释放，验证不会把未完成 batch 当成可复用资源。

#### MultiTransport：把请求路由到承载

```mermaid
flowchart TD
  accTitle: 单协议与多协议如何路由
  N0["TransferRequest"]
  N1["MultiTransport"]
  N2["单协议 segment"]
  N3["多协议 segment"]
  N4["buffer"]
  N5["Transport"]
  N0 -->|"交给路由"| N1
  N1 -->|"判定单协议"| N2
  N1 -->|"判定多协议"| N3
  N2 -->|"批内复用 transport"| N5
  N3 -->|"逐请求命中 buffer"| N4
  N4 -->|"按目标地址路由"| N5
```

`MultiTransport` 决定每个 `TransferRequest` 交给哪个 `Transport*`。对于单协议 segment，它可以在一批内复用同一个 transport；对于多协议 segment（例如 `rdma,hip`），同一个 batch 内不同请求可能命中不同 buffer 和 transport，因此必须逐请求按目标地址路由。

```mermaid
flowchart TD
    accTitle: 一次提交如何选中承载
    A([提交 Batch]):::entry --> B{目标段协议}:::core
    B -->|单协议| C[对应 Transport]:::core
    B -->|多协议| D{目标地址覆盖}:::core
    D -->|命中| E[按优先级选承载]:::core
    D -->|未命中| F([返回错误]):::danger
    C --> G[[按设备分发切片]]:::async
    E --> G
    G --> H([提交完成]):::ok
```

`selectTransport` 的单协议分支直接查 `transport_map_[proto]`；多协议分支遍历 `SegmentDesc::buffers`，用 `entry.target_offset` 是否落在 buffer 范围内筛选候选，再按 `hylink`、`hip`/`maca`/`musa`、`shm`、`cxl`、`rdma`、`tcp` 的固定优先级选最高者。若目标不是本机可达的 IPC 目标，`hip`、`musa`、`shm` 候选会被跳过；找不到覆盖 buffer 时返回错误，而不是猜一个 transport。

```mermaid
flowchart TD
  accTitle: 复用 transport 的条件
  N0["selectTransports"]
  N1["reuse_allowed"]
  N2["metacache"]
  N3["target_id"]
  N4["上一个 transport"]
  N5["多协议 segment"]
  N6["逐请求重新解析"]
  N0 -->|"检查 reuse_allowed"| N1
  N1 -->|"为 true 时"| N2
  N2 -->|"打开时检查命中"| N3
  N3 -->|"命中则复用"| N4
  N2 -->|"关闭时"| N6
  N5 -->|"置为 false 防送错"| N1
```

`selectTransports` 进一步控制复用：只有 `reuse_allowed`、`metacache` 打开且同一 `target_id` 命中时才复用上一个 transport；多协议 segment 会把 `reuse_allowed` 置为 false。这保证了“同一个 batch 跨协议”时不会因为优化而把请求送错承载，也意味着关闭 `metacache` 会恢复每个请求重新解析的显式刷新行为。

```cpp
// 节选：mooncake-transfer-engine/src/multi_transport.cpp
// MultiTransport::selectTransports；说明：注释为讲解补充
Status MultiTransport::selectTransports(
    const std::vector<TransferRequest>& entries,
    std::vector<Transport*>& transports) {
    transports.clear();
    transports.reserve(entries.size());
    Transport* reused_transport = nullptr;
    Transport::SegmentID reused_target = 0;
    bool reuse_allowed = false;
    const bool metacache = globalConfig().metacache;

    for (const auto& request : entries) {
        Transport* transport = nullptr;
        if (reuse_allowed && reused_transport && metacache &&
            request.target_id == reused_target) {
            transport = reused_transport;
        } else {
            auto status = selectTransport(request, transport, &reuse_allowed);
            if (!status.ok()) return status;
            assert(transport);
            reused_transport = transport;
            reused_target = request.target_id;
        }
        transports.push_back(transport);
    }
    return Status::OK();
}
```

#### 设计与实践：MultiTransport

- **核心设计**：路由依据是“段协议 + 目标地址覆盖 + 编译时启用的协议优先级”，不是一个全局默认 transport；复用是优化，不是默认假设。
- **必须保持的不变量**：每个请求选中的 transport 必须实际安装；多协议 segment 不允许错误复用；目标 offset 必须被某个 buffer 覆盖；`ENABLE_MULTI_PROTOCOL` 编译门控影响可选路径。
- **防止的故障**：跨节点请求误用只在本机成立的 `hip`/`shm`；注册多个协议时按注册顺序而不是优先级选路；元数据缓存关闭时仍复用过期路由。边界测试用多协议 segment 和目标不连续地址，预期未命中的请求直接失败而非落到错误 transport。
- **可迁移实践**：把路由写成“解析目标 -> 地址覆盖 -> 优先级 -> 能力检查”的约束链，不要写成 if/else 的隐式默认；边界测试覆盖“同一 batch 多个目标”与“地址未覆盖”的两类反例。

#### RDMA 数据面：doorbell、CQ 与失败恢复

```mermaid
flowchart TD
  accTitle: RDMA 请求如何提交与完成
  N0["RdmaTransport"]
  N1["slices"]
  N2["RdmaEndPoint"]
  N3["ibv_send_wr"]
  N4["ibv_post_send"]
  N5["NIC"]
  N6["WorkerPool"]
  N7["重试或最终失败"]
  N0 -->|"按本地设备分桶"| N1
  N0 -->|"选择本地与 peer NIC"| N5
  N1 -->|"逐 slice 提交"| N2
  N2 -->|"QP/CQ 深度内构造"| N3
  N3 -->|"调用 ibv_post_send"| N4
  N4 -->|"WR 链提交给网卡"| N5
  N5 -->|"完成事件进入"| N6
  N6 -->|"失败 slice 重试或失败"| N7
```

RDMA 路径把逻辑请求变成 verbs 层的 WR：`RdmaTransport` 按本地设备对 slices 分桶，选择本地 NIC 与 peer NIC；`RdmaEndPoint::submitPostSendLimited` 在 QP 深度和 CQ 深度内构造 `ibv_send_wr`，调用 `ibv_post_send` 把 WR 链交给网卡；完成事件进入 `WorkerPool`，失败的 slice 可以进入重试或最终失败。

```mermaid
flowchart TD
    accTitle: RDMA 切片从提交到完成
    A([传输请求]):::entry --> B[按 RNIC 分组]:::core
    B --> C[端点提交 WR]:::core
    C --> D[[QP 门铃]]:::async
    D --> E[CQ 完成]:::core
    E --> F{完成状态}:::core
    F -->|成功| G([Slice 成功]):::ok
    F -->|失败| H([工作池重试]):::warn
    H --> C
```

`RdmaTransport::submitTransferTask` 按 `selectDevice` 选出的本地 RNIC 聚合 slices，并在一个 request 可能跨多个设备时维护 `retry_cnt`。`RdmaEndPoint::submitPostSendLimited` 的关键不变量是：每个 QP 的已投递 WR 数不超过 `max_wr_depth_`，所有已投递 WR 都计入 CQ 预算，因为即使没有 `IBV_SEND_SIGNALED`，失败或被 flush 的 WR 仍会产生 CQE。

```cpp
// 节选：mooncake-transfer-engine/src/transport/rdma_transport/rdma_endpoint.cpp
// RdmaEndPoint::submitPostSendLimited；省略锁、QP 选择与部分回滚分支
auto &wr = wr_list[i];
wr.wr_id = (uint64_t)slice;
wr.opcode = slice->opcode == Transport::TransferRequest::READ
                ? IBV_WR_RDMA_READ
                : IBV_WR_RDMA_WRITE;
wr.num_sge = 1;
wr.sg_list = &sge;
wr.send_flags = signaled ? IBV_SEND_SIGNALED : 0;
wr.wr.rdma.remote_addr = slice->rdma.dest_addr;
wr.wr.rdma.rkey = slice->rdma.dest_rkey;
slice->status = Transport::Slice::POSTED;

ibv_send_wr *bad_wr = nullptr;
wr_depth_list_[qp_index].fetch_add(wr_count, std::memory_order_acq_rel);
cq_outstanding_->fetch_add(wr_count, std::memory_order_acq_rel);
int rc = ibv_post_send(qp_list_[qp_index], wr_list.data(), &bad_wr);
if (rc) {
    LOG(ERROR) << "Failed to ibv_post_send: " << strerror(rc);
    while (bad_wr) {
        int i = bad_wr - wr_list.data();
        failed_slice_list.push_back(slice_list[start + i]);
        bad_wr = bad_wr->next;
    }
}
```

```mermaid
flowchart TD
  accTitle: 部分失败如何回收后缀
  N0["fetch_add 计数"]
  N1["ibv_post_send"]
  N2["CQ 完成事件"]
  N3["bad_wr"]
  N4["failed slice"]
  N5["worker"]
  N0 -->|"先计数再投递"| N1
  N1 -->|"前缀投递成功"| N2
  N2 -->|"看到一致计数"| N0
  N1 -->|"链中失败"| N3
  N3 -->|"后缀进入 failed list"| N4
  N4 -->|"返回 worker"| N5
```

代码里先 `fetch_add` 计数再 `ibv_post_send`，是为了让任何可能看到 CQ 完成事件的线程都能看到一致的占用计数；出错时把 `bad_wr` 之后的失败 slice 交回 worker，而不是假定整个链都成功。`ibv_post_send` 失败可能只发生在链的某个位置，因此前缀已投递、后缀进入 failed list 是正常边界。

```mermaid
flowchart TD
  accTitle: CQ 故障如何切换 Rail 并重试
  N0["WorkerPool"]
  N1["本地 context 故障"]
  N2["本地 RNIC"]
  N3["远端/默认故障"]
  N4["peer rail"]
  N5["markRailFailed"]
  N6["shouldRetrySlice"]
  N0 -->|"分类故障"| N1
  N0 -->|"分类故障"| N3
  N1 -->|"切换"| N2
  N3 -->|"切换"| N4
  N2 -->|"标记失败 rail"| N5
  N4 -->|"标记失败 rail"| N5
  N5 -->|"避免重复选择"| N6
  N6 -->|"retry_cnt 未超限"| N0
```

`WorkerPool` 在 CQ 错误处理中进一步区分本地 context 故障与远端/默认故障：本地故障可以切换本地 RNIC，远端故障通常切换到 peer rail；`markRailFailed` 避免一个 rail 在短时间内被反复选中；`shouldRetrySlice` 用 `retry_cnt < max_retry_cnt` 做有界重试。`FIFOEndpointStore` 与 `SIEVEEndpointStore` 负责 QP endpoint 的淘汰和延迟回收：`beginDestroy` 先把 QP 转入销毁状态，待 inflight WR 被 flush 并由 `finishDestroy` 确认后才真正释放。

#### 设计与实践：RDMA 数据面

- **核心设计**：把“投递 WR”“CQ 完成”“路径失败恢复”分成三层；`RdmaEndPoint` 负责 CQ/QP 预算与门铃，`WorkerPool` 负责完成与重试，endpoint store 负责 QP 生命周期。
- **必须保持的不变量**：每个 WR 只能有一个终态发布；`cq_outstanding_` 覆盖每个已投递 WR（含 unsignaled）；失败 slice 不重复计数；销毁 endpoint 前必须等 inflight WR 排空。
- **防止的故障**：CQ 溢出或遗漏完成；`ibv_post_send` 半链失败后误判全链完成；QP 尚在被硬件访问时提前释放；同一 rail 连续失败形成重试风暴。边界测试可注入 CQ 错误和取消请求，确认重试有上限且最终失败只发布一次。
- **可迁移实践**：把“资源计数”放在门铃之前，并把失败恢复做成有界重试 + 路径状态；边界测试在压测中同时取消 batch，验证 flush 场景不会触发重复终态或错误释放。

#### TENT：把路径选择交给运行时

TENT 是 Transfer Engine 的下一代运行时。它不再要求应用为每次传输静态选一个 transport，而是让运行时根据拓扑、遥测和失败状态选择路径；设计文档把目标概括为动态传输选择、细粒度切片调度和运行时内失败处理。

```mermaid
flowchart TD
    accTitle: TENT 如何把请求交给运行时
    A([提交传输请求]):::entry --> B[按切片拆分]:::core
    B --> C{选择可用路径}:::core
    C -->|有路径| D[按遥测调度]:::async
    C -->|无路径| E([返回失败]):::danger
    D --> F[处理完成与重试]:::warn
    F -->|成功| G([更新遥测]):::ok
    F -->|失败| C
```

`TransferEngine` 构造函数在检测到 `MC_USE_TENT` 或 `MC_USE_TEV1` 时设置 `use_tent_`，随后创建 TENT 实现；否则走 `TransferEngineImpl`。`TransferSubmitter::submitTransfer` 在 `#ifdef USE_TENT` 且 `tent_engine_` 非空时分配 TENT batch，把 classic `TransferRequest` 转换为 `tent::Request`，再直接调用 `tent_engine_->submitTransfer`。这一步是 Store 数据面接入运行时调度器的真正切换点。

```cpp
// 节选：mooncake-store/src/transfer_task.cpp
// TransferSubmitter::submitTransfer；说明：注释为讲解补充
#ifdef USE_TENT
if (tent_engine_) {
    batch_id = tent_engine_->allocateBatch(batch_size);
    if (batch_id == 0) {
        LOG(ERROR) << "Failed to allocate batch ID";
        return std::nullopt;
    }
    std::vector<tent::Request> tent_reqs;
    tent_reqs.reserve(requests.size());
    auto tent_intent = ToTentIntent(intent);
    for (auto& r : requests) {
        auto tent_opcode = ToTentOpCode(r.opcode);
        tent::Request tr;
        tr.opcode = *tent_opcode;
        tr.source = r.source;
        tr.target_id = r.target_id;
        tr.target_offset = r.target_offset;
        tr.length = r.length;
        tr.transport_hint =
            mooncake::tent::c_to_transport_hint(r.transport_hint);
        tr.intent_type = *tent_intent;
        tent_reqs.push_back(tr);
    }
    auto tent_status = tent_engine_->submitTransfer(batch_id, tent_reqs);
    if (!tent_status.ok()) {
        LOG(ERROR) << "Failed to submit all transfers, error: "
                   << tent_status.ToString();
        tent_engine_->freeBatch(batch_id);
        return std::nullopt;
    }
}
#endif
```

```mermaid
flowchart TD
  accTitle: classic TE 与 TENT 如何分工
  N0["classic TE"]
  N1["MultiTransport"]
  N2["协议与地址"]
  N3["transport 路径"]
  N4["TENT"]
  N5["EWMA 带宽估计"]
  N6["NUMA penalty"]
  N7["predicted_time 选设备"]
  N0 -->|"多协议路由"| N1
  N1 -->|"按协议与地址"| N2
  N2 -->|"覆盖选择"| N3
  N0 -->|"运行时分工"| N4
  N4 -->|"使用 EWMA"| N5
  N4 -->|"计入 NUMA 代价"| N6
  N5 -->|"预测时间"| N7
  N6 -->|"修正预测"| N7
  N7 -->|"选择设备"| N4
```

TENT 的切片调度文档描述了 EWMA 带宽估计、NUMA penalty 和按 `predicted_time` 选设备；经典 TE 的 MultiTransport 则按协议与地址覆盖选 transport。两者不是互斥的 API，而是两个运行时阶段：classic 负责成熟的多协议路由与 verbs 路径，TENT 负责更动态的切片和路径选择。

```mermaid
flowchart TD
  accTitle: TENT 的能力边界是什么
  N0["classic TE"]
  N1["completion 通知"]
  N2["TENT"]
  N3["completionFd()"]
  N4["-1"]
  N5["drainCompletions"]
  N6["unsupported"]
  N7["TENT 能力矩阵"]
  N0 -->|"提供通知"| N1
  N2 -->|"未实现"| N1
  N2 -->|"调用"| N3
  N3 -->|"返回 -1"| N4
  N2 -->|"调用"| N5
  N5 -->|"返回 unsupported"| N6
  N2 -->|"矩阵未列全"| N7
  N7 -->|"不能直接等同"| N0
```

需要明确的边界是：TENT 不实现 classic TE 的 completion notification facility，`completionFd()` 返回 `-1`，`drainCompletions` 返回 unsupported；当前 commit 下 TENT 支持的全部 transport 组合与 Store 路径，材料未给出完整矩阵，不能把 classic 的能力直接等同于 TENT 的能力。

#### 设计与实践：TENT

- **核心设计**：应用提交声明式请求，运行时决定切片、设备与路径；遥测和失败状态是调度输入，而不是应用层自己维护的静态配置。
- **必须保持的不变量**：TENT 与 classic 的 batch/task 状态语义一致；转换请求时 opcode、source、target 和长度不能丢失；失败后可以重试但不能重复发布终态。
- **防止的故障**：静态 transport 选择在拥塞或链路故障时形成慢路径阻塞；一个坏设备拖住整批传输；请求转换失败后泄漏 batch。边界测试可在 `MC_USE_TENT=1` 下执行与 classic 相同的 put/get，并对不支持的 intent 触发失败，预期显式返回错误。
- **可迁移实践**：把“选 transport”从应用配置移到运行时策略层，只暴露语义请求和完成契约；代价是调试更依赖遥测与状态查询，更简单的替代是静态单路径。

#### 元数据与 P2P 握手

```mermaid
sequenceDiagram
  accTitle: 如何获取对端描述
  participant N0 as "Transfer Engine"
  participant N1 as "TransferMetadata"
  participant N2 as "存储插件"
  participant N3 as "握手插件"
  participant N4 as "对端"
  N0 ->> N1 : 请求 SegmentDesc
  N1 ->> N2 : 通过存储插件读取
  N2 ->> N1 : 返回 SegmentDesc
  N1 ->> N3 : P2P 模式交换描述
  N3 ->> N4 : TCP 交换 JSON
  N4 ->> N3 : 返回描述 JSON
  N3 ->> N1 : 提交并缓存描述
  N1 ->> N0 : 返回描述
```

Transfer Engine 需要知道对端 segment 的 buffer 范围、地址、lkey/rkey、协议和对端 RPC 信息，才能在数据面访问远端内存。`TransferMetadata` 负责获取并缓存 `SegmentDesc`；它可以使用 etcd、Redis、HTTP 等存储插件，也可以在 `P2PHANDSHAKE` 模式下通过握手插件向对端交换描述。

```mermaid
sequenceDiagram
    accTitle: P2P 握手如何得到远端地址
    participant A as 客户端 A
    participant B as 客户端 B
    A->>B: 携带本地段描述
    B-->>A: 返回对端段描述
    Note over A,B: 元数据服务不承载载荷
    A->>B: 按描述发起 READ 或 WRITE
```

P2P 模式省掉的是独立的元数据存储，而不是 Master 或数据面本身。`TransferMetadata` 的构造函数在 `conn_string == P2PHANDSHAKE` 时设置 `p2p_handshake_mode_` 并直接返回，不创建 storage plugin；后续 `getSegmentDescInternal` 会从本地段描述生成 JSON，调用握手插件的 `exchangeMetadata` 向对端换回描述，再写入本地缓存。

```cpp
// 节选：mooncake-transfer-engine/src/transfer_metadata.cpp
// TransferMetadata::TransferMetadata；说明：注释为讲解补充
TransferMetadata::TransferMetadata(const std::string &conn_string) {
    next_segment_id_.store(1);
    // ...设置 common_key_prefix_ 与 rpc_meta_prefix_
    handshake_plugin_ = HandShakePlugin::Create(conn_string);
    if (!handshake_plugin_) {
        LOG(ERROR)
            << "Unable to create metadata handshake plugin with conn string: "
            << conn_string;
    }
    if (conn_string == P2PHANDSHAKE) {
        p2p_handshake_mode_ = true;
        startMetadataRefreshPollingIfNeeded();
        return;
    }
    storage_plugin_ = MetadataStoragePlugin::Create(conn_string);
}
```

```mermaid
sequenceDiagram
  accTitle: 握手插件如何交换地址描述
  participant N0 as "对端"
  participant N1 as "SocketHandShake"
  participant N2 as "Transfer Engine"
  participant N3 as "SegmentDesc"
  participant N4 as "RDMA/NVLink/SHM"
  N0 ->> N1 : 发起 TCP 握手
  N1 ->> N0 : 交换 JSON
  N1 ->> N2 : 提交地址描述
  N2 ->> N3 : 缓存 SegmentDesc
  N3 ->> N4 : 提供 rkey/lkey 与位置
```

`SegmentDesc` 不只包含一个地址数组，还包含 `buffers`、`buffer_range_index`、设备拓扑、协议和 TCP 数据地址等字段；RDMA 的 rkey/lkey、NVLink/SHM 的位置、端点的协议选择都依赖它。`SocketHandShakePlugin` 在监听端接收 TCP 握手，交换 JSON，再交给 TE 缓存；它只负责地址交换，不参与实际数据搬运。

#### 设计与实践：元数据与 P2P

- **核心设计**：`SegmentDesc` 是控制面向数据面的唯一地址契约；metadata 插件和 P2P 握手只是两种获取方式，缓存的是短描述而不是载荷。
- **必须保持的不变量**：每个 segment 的 buffer 范围与注册内存一致；有版本信息的描述不能被旧版本覆盖；握手超时或描述不完整时不能进入数据提交。
- **防止的故障**：把一个可连接的 segment 当作所有协议都可用；远端 rkey 失效后仍使用旧缓存；P2P 监听地址不可达导致提交阶段才失败。边界测试可篡改或过期 segment 缓存，预期数据面重新查询或显式失败。
- **可迁移实践**：把地址交换与数据平面分开，给描述加版本或 incarnation；更简单的部署可用 P2P，代价是缺少集中式元数据服务的统一视图，长期大集群应按部署文档选择 HTTP/etcd/Redis 等后端。

### 设计与实践：Transfer Engine 子系统

```mermaid
flowchart TD
  accTitle: TE 子系统如何衔接与回收
  N0["TransferMetadata"]
  N1["MultiTransport"]
  N2["RdmaTransport"]
  N3["WorkerPool"]
  N4["RdmaEndPoint"]
  N5["endpoint store"]
  N0 -->|"提供远端地址描述"| N1
  N1 -->|"选择承载"| N2
  N2 -->|"切片并下发硬件请求"| N4
  N4 -->|"回报完成事件"| N3
  N3 -->|"触发重试"| N4
  N4 -->|"协同管理 QP/CQ 生命周期"| N5
  N3 -->|"按终态回收资源"| N5
```

TE 子系统的分工是：`TransferMetadata` 提供远端地址描述，`MultiTransport` 选择承载，`RdmaTransport`/其他 transport 把请求切片成硬件请求，`WorkerPool` 处理完成与重试，`RdmaEndPoint` 与 endpoint store 管理 QP/CQ 生命周期。它们共同保证数据路径不依赖 Master，且每个 slice 都有唯一的终态与可回收的资源。

| 可迁移实践 | 适用条件 | 代价 | 更简单替代 | 最小契约 | 边界测试与预期结果 |
| --- | --- | --- | --- | --- | --- |
| 按 slice 重试与路径健康标记 | 多 NIC、多 rail 或异构 transport 的异步传输 | 需要每 slice 状态、重试预算和 rail 健康表；重试会占用带宽 | 单路径不重试更简单，但瞬时故障直接暴露给应用 | 每个 slice 只发布一次终态；`retry_cnt < max_retry_cnt`；取消不再重试 | 注入单 rail CQ 错误，切片切换路径并最终完成；重试耗尽只标记失败一次，不产生重复完成 |
| 异步完成回调与 batch 生命周期 | 传输完成回调可能晚于调用方等待，或多个 task 共享 batch | 需要 pin/引用计数、延迟释放与 drain 语义 | 始终在释放前全局等待更简单，但延迟高、易死锁 | batch 在回调期间不可释放；`freeBatchID` 遇到活跃回调返回 busy 或延迟；未完成 task 不可复用 buffer | 在 completion callback 中触发 batch 释放，预期延迟清理且无 UAF；取消并 flush 后 buffer 才能复用 |

## 核心运行链路

```mermaid
flowchart TD
  accTitle: hello_key 的读写链路如何分工
  N0["第一个推理进程"]
  N1["hello_key"]
  N2["第二个推理进程"]
  N3["Master"]
  N4["TransferFuture"]
  N0 -->|"写入"| N1
  N1 -->|"读取"| N2
  N0 -->|"同步 RPC 请求"| N3
  N3 -->|"同步响应"| N0
  N2 -->|"同步 RPC 请求"| N3
  N3 -->|"同步响应"| N2
  N2 -->|"TransferFuture 等待搬运"| N4
```

下面的链路以同一个 `hello_key` 为例：第一个推理进程写入，第二个推理进程读取。所有 RPC 都是同步请求-响应；数据搬运由 `TransferFuture` 在客户端等待，Master 不参与搬运。

### 链路一：Put 成功路径

这条链路的关键是三个时间点：`PutStart` 预留空间，数据面完成切片搬运，`PutEnd` 才让对象可读。图中的 `PROCESSING` 和 `COMPLETE` 是 Master 的副本状态，不是客户端本地状态。

```mermaid
sequenceDiagram
    accTitle: Put 成功路径上的控制与数据分离
    participant R as 推理运行时
    participant C as Store Client
    participant T as 传输引擎 TE
    participant M as Store Master
    participant P as 目标段
    R->>C: Put 对象
    C->>M: PutStart
    M-->>C: PROCESSING 副本
    C->>T: 提交 WRITE
    T->>P: 写入切片
    P-->>T: 完成
    T-->>C: TransferFuture 完成
    C->>M: PutEnd
    M-->>C: 提交 COMPLETE
    C-->>R: 成功
```

`PutStart` 先在 Master 侧分配副本并插入 `PROCESSING`，Client 拿到的是副本描述符；随后 Store Client 将描述符转成 TE 请求，TE 通过多传输路由把 slices 送到目标段。数据面完成、客户端等待到 `TransferFuture` 终态后，才发送 `PutEnd`；Master 通过 owner 与 allocation 校验、`mark_complete`、checksum 设置等步骤提交，最后返回成功。若目标副本就在同一进程，WRITE 可能被 `TransferSubmitter` 判为 `LOCAL_MEMCPY`，但对象可见性仍然只由 `PutEnd` 决定。

```cpp
// 节选：mooncake-store/src/master_client.cpp — MasterClient::PutStart
// 说明：注释为讲解补充
tl::expected<std::vector<Replica::Descriptor>, ErrorCode>
MasterClient::PutStart(const std::string& key,
                       const std::vector<size_t>& slice_lengths,
                       const ReplicateConfig& config) {
    ScopedVLogTimer timer(1, "MasterClient::PutStart");
    timer.LogRequest("key=", key, ", slice_count=", slice_lengths.size());

    uint64_t total_slice_length = 0;
    for (const auto& slice_length : slice_lengths) {
        total_slice_length += slice_length;
    }

    auto result = invoke_rpc<&MasterRpcContract::PutStart,
                             std::vector<Replica::Descriptor>>(
        client_id_, key, total_slice_length, config, tenant_id_.value());
    timer.LogResponseExpected(result);
    return result;
}
```

```mermaid
flowchart TD
  accTitle: 写入空间与数据由谁负责
  N0["控制面"]
  N1["Master"]
  N2["副本描述符"]
  N3["Slice 数组"]
  N4["数据"]
  N5["TE"]
  N6["total_slice_length"]
  N7["TransferSubmitter"]
  N0 -->|"只传大小与配置"| N1
  N1 -->|"按总长度分配并返回"| N2
  N3 -->|"作为 TE 输入"| N5
  N5 -->|"转换为数据"| N4
  N5 -->|"与 Store 共享契约"| N6
  N3 -->|"总长须等于对象总长"| N6
  N6 -->|"不一致时校验拒绝"| N7
```

这段包装代码说明了控制面只传大小与配置，不传切片地址或数据：Master 根据总长度分配空间，返回副本描述符；真正把 `Slice[]` 变成数据的是 TE。代码中的 `total_slice_length` 也是 Store 与 TE 的共同契约：对象总长度必须等于后续传输 slices 的总长，否则 `TransferSubmitter` 的参数校验会拒绝。

### 链路二：Get 成功路径

读路径比写路径多两个时间窗口：Master 在返回描述符时授予租约，客户端在传输前确认租约仍有效；传输完成后又检查一次租约，因为慢传输可能让租约在传输过程中过期。

```mermaid
sequenceDiagram
    accTitle: Get 成功路径与租约边界
    participant R as 推理运行时
    participant C as Store Client
    participant M as Store Master
    participant T as 传输引擎 TE
    participant P as 源段
    R->>C: Get 对象
    C->>M: GetReplicaList
    M-->>C: 副本与租约 TTL
    C->>C: 检查租约与选择副本
    C->>T: 提交 READ
    T->>P: 读取切片
    P-->>T: 完成
    T-->>C: TransferFuture 完成
    C->>C: 校验 checksum 与租约
    C-->>R: 数据或 LEASE_EXPIRED
```

`Client::Query` 发 `GetReplicaList`，Master 在 key lock 内筛选可读副本、调用 `GrantReadLease`，并返回 `lease_ttl_ms`；Client 把它换算成 `QueryResult::lease_timeout`。`Client::Get` 先检查租约，再调用 `MakeReadReplicaSelector()` 选择副本，随后根据副本类型走本地热缓存、DFS、共享 KV 或 TE；TE 完成后，客户端校验大小与可选 checksum，最后再检查租约。租约过期时即使数据已写入目标 buffer，调用者仍应把结果视为失败；这是避免使用可能已被驱逐的副本的安全选择。

```cpp
// 节选：mooncake-store/src/client_service.cpp — Client::Get
// 说明：省略了热缓存、DFS、共享 KV 与错误日志
tl::expected<void, ErrorCode> Client::Get(const std::string& object_key,
                                          const QueryResult& query_result,
                                          std::vector<Slice>& slices) {
    if (query_result.IsLeaseExpired()) {
        return tl::unexpected(ErrorCode::LEASE_EXPIRED);
    }
    Replica::Descriptor replica;
    ErrorCode err =
        MakeReadReplicaSelector()(query_result.replicas, slices, replica);
    if (err != ErrorCode::OK) {
        return tl::unexpected(err);
    }
    err = TransferRead(replica, slices);
    if (err != ErrorCode::OK) {
        return tl::unexpected(err);
    }
    // 传输完成后还会再次检查租约；这里只示意前后两次检查
    if (query_result.IsLeaseExpired()) {
        return tl::unexpected(ErrorCode::LEASE_EXPIRED);
    }
    return {};
}
```

`Get` 的副本选择优先级来自 `replica_selection.h`：本地内存优先，其次是本地 NoF、远端内存、远端 NoF、共享 NVMe KV、本地磁盘、DFS、磁盘。这个顺序体现了一个明确取舍：优先减少网络和层级延迟，而不是把所有副本平均使用；HCA affinity 和远端评分只在同类候选中进一步收敛。

### 链路三：写入失败、取消与回收

失败路径的目标不是“把错误吞掉”，而是让对象状态、副本空间和调用者结果一致。客户端收到传输失败后撤销自己仍拥有的 `PROCESSING` 副本；如果客户端无法到达 Master，则由 Master 的超时清理接管；如果旧客户端延迟回来，owner 和 allocation id 校验会拒绝它。

```mermaid
sequenceDiagram
    accTitle: 写入失败后谁撤销与谁回收
    participant C as Store Client
    participant T as 传输引擎 TE
    participant M as Store Master
    C->>M: PutStart
    M-->>C: PROCESSING 副本
    C->>T: 提交 WRITE
    T-->>C: 传输失败
    alt 客户端收到失败
        C->>M: PutRevoke ALL
        M-->>C: 移除 PROCESSING
    else 客户端失联
        Note over M: 超过释放超时可被回收
    end
```

`PutRevoke` 的前提是目标副本仍处于 `PROCESSING`，且调用者仍是 `metadata.client_id`、allocation id 仍匹配；它不会删掉已经 `COMPLETE` 的目标副本，也不会允许旧写入撤销新一次 `PutStart` 的分配。客户端失联时，Master 的两个超时参数承担不同职责：`put_start_discard_timeout` 决定 stale processing 写何时可被新的写操作视作过期并清理；`put_start_release_timeout` 决定何时把分配视为可回收，通常在分配失败或驱逐压力下触发优先释放。

```mermaid
flowchart TD
  accTitle: 重复 PutEnd 何时成功或失败
  N0["PutEnd 调用"]
  N1["目标副本全部 COMPLETE"]
  N2["幂等成功"]
  N3["未完成或 ownership 不匹配"]
  N4["INVALID_WRITE"]
  N5["调用者重新查询或撤销"]
  N0 -->|"检查目标副本"| N1
  N1 -->|"满足则成功"| N2
  N0 -->|"仍有问题"| N3
  N3 -->|"返回错误"| N4
  N4 -->|"不得假定成功"| N5
```

`PutEnd` 本身的失败也有边界：如果目标副本已经全部 `COMPLETE`，重复 `PutEnd` 是幂等的；如果仍有副本未完成或 ownership 不匹配，它会返回 `INVALID_WRITE`，而不是替调用者猜测该提交哪一侧。调用者需要重新查询对象状态或根据 `DetermineFinalizeDecision` 的模式撤销，不能在不确定时假定写成功。

### 失败处理责任矩阵

| 阶段 | 可能的症状 | 责任方 | 预期结果 / 下一步 |
| --- | --- | --- | --- |
| `PutStart` | 空间不足、stale 写冲突、Master 不可达 | Master + 调用者 | `NO_AVAILABLE_HANDLE` 或 RPC 错误；检查 segment 容量、驱逐水位或重试 Master 连接 |
| 数据搬运 | `TRANSFER_FAIL`、slice 失败、RDMA CQ 错误 | TE 内部重试后回报 Client | 重试预算内换 NIC/rail；耗尽后 Client 进入撤销；检查构建 transport 与拓扑 |
| `PutEnd` | 返回 `INVALID_WRITE` 或 RPC 失败 | Client 决定是否重试或撤销 | 已是目标 COMPLETE 的重复 End 幂等；否则检查 owner/allocation 与对象当前状态 |
| 客户端崩溃 | 对象长期停留在 `PROCESSING` | Master 超时清理 | 30s 级 stale 判断与 600s 级最终释放是不同边界；默认值可配置 |
| 读租约过期 | `LEASE_EXPIRED` | Client | 重新 `Query` 并重试读；不要把已返回 buffer 当作有效值 |
| 读校验失败 | checksum 或大小不匹配 | Client | 丢弃本次读结果；启用 checksum 诊断时注意它会增加扫描并禁用热缓存 |

## 关键机制与设计取舍

### 机制：两阶段 Put 与写所有权 fencing

读图目标：看清一次写入从预留、搬运到提交的所有权边界，以及旧写入为什么不能覆盖新写入。

```mermaid
flowchart TD
    accTitle: 两阶段写入的所有权边界
    A([PutStart 分配]):::entry --> B[客户端传数据]:::async
    B --> C{传输成功}:::core
    C -->|是| D[PutEnd 校验]:::core
    C -->|否| E([撤销并移除]):::warn
    D --> F{所有权匹配}:::core
    F -->|是| G([对象 COMPLETE]):::ok
    F -->|否| H([拒绝旧写入]):::danger
```

`PutStart` 同时完成两件事：为对象预留空间并把副本标成 `PROCESSING`。`PutEnd` 必须看到 `accessor.InProcessing()` 为真，并对目标副本类型逐个调用 `mark_complete`；`PutRevoke` 只处理当前仍由该 owner 持有的处理中副本。两个收尾操作都先比较 `client_id`，再比较 `shared_kv_allocation_id`，因此一次延迟到达的旧请求无法撤销或提交新分配。

```mermaid
sequenceDiagram
  accTitle: 迟到请求如何被 fencing 拦住
  participant N0 as "旧客户端"
  participant N1 as "新客户端"
  participant N2 as "新 allocation id"
  participant N3 as "服务端"
  participant N4 as "B 的对象"
  participant N5 as "fencing 字段"
  participant N6 as "INVALID_WRITE"
  N0 ->> N3 : A 时刻 PutStart
  N1 ->> N3 : B 时刻重新 PutStart
  N3 ->> N2 : 分配
  N0 ->> N3 : 旧 PutEnd 或 PutRevoke
  N3 ->> N5 : 校验 fencing 字段
  N5 ->> N3 : 不匹配
  N3 ->> N6 : 返回 INVALID_WRITE
  N3 ->> N4 : 不改动 B 的对象
```

这里的竞态核心是“旧客户端存活但很慢”：它在 A 时刻 `PutStart`，网络分区很久，同一个 key 在 B 时刻被新客户端重新 `PutStart` 并分配了新的 allocation id。旧客户端恢复后发送 `PutEnd` 或 `PutRevoke`，如果服务端只检查 key 和副本状态，就会错误修改 B 的对象；fencing 字段把这种请求变成 `INVALID_WRITE`，新写入继续拥有自己的生命周期。

```cpp
// 节选：mooncake-store/src/master_service.cpp — MasterService::PutRevoke
// 说明：注释为讲解补充
if (client_id != metadata.client_id) {
    LOG(ERROR) << "Illegal client " << client_id << " to PutRevoke key "
               << key << ", was PutStart-ed by " << metadata.client_id;
    return tl::make_unexpected(ErrorCode::ILLEGAL_CLIENT);
}

// 拒绝 allocation id 不匹配的过期撤销
if (IsForegroundWrite(replica_type) &&
    metadata.shared_kv_allocation_id != expected_shared_allocation_id) {
    return tl::make_unexpected(ErrorCode::INVALID_WRITE);
}

if (!accessor.InProcessing()) {
    LOG(ERROR) << "key=" << key << ", error=no_primary_write_in_progress";
    return tl::make_unexpected(ErrorCode::INVALID_WRITE);
}
```

```mermaid
flowchart TD
  accTitle: 两阶段 Put 的代价与收益
  N0["每次写入"]
  N1["预留 RPC"]
  N2["超时状态"]
  N3["单 RPC 直写"]
  N4["高并发重试"]
  N5["旧写覆盖新写"]
  N6["删除已发布副本"]
  N7["fencing"]
  N0 -->|"多一次预留 RPC"| N1
  N1 -->|"维护超时状态"| N2
  N0 -->|"更简单的方案"| N3
  N3 -->|"在高并发下"| N4
  N4 -->|"产生"| N5
  N4 -->|"产生"| N6
  N7 -->|"消除"| N5
  N7 -->|"消除"| N6
```

代价是每个写入都要多一次预留 RPC 和一组超时状态；更简单的单 RPC 直写在高并发重试下会出现“旧写覆盖新写”或“删除已发布的副本”，而这两个错误正是 fencing 要消除的。`PutEnd` 的幂等性也是条件幂等：只有“目标副本已全部 COMPLETE”的重复调用才返回成功，其他情况必须让调用者知道状态不匹配。

### 机制：读租约与按需驱逐

读图目标：看租约如何在读和驱逐之间提供一个时间窗口，以及这个窗口到期后会发生什么。

```mermaid
stateDiagram-v2
    accTitle: 读租约的授权与到期
    state "已授权" as Granted
    state "已过期" as Expired
    [*] --> Granted: GetReplicaList
    Granted --> Expired: TTL 到期
    Expired --> Granted: 再次查询
    Expired --> [*]: 可被驱逐
```

| 状态 | 触发 | 服务器行为 | 客户端行为 |
| --- | --- | --- | --- |
| 已授权 | `GetReplicaList` 或 `ExistKey` 命中可读副本；`GrantReadLease` 单调延长 deadline | 驱逐器在 key lock 下判断 `!IsLeaseExpired` 时跳过；普通 `Remove` 返回 `OBJECT_HAS_LEASE` | 可以提交传输；在提交前检查 `IsLeaseExpired` |
| 已过期 | `now >= deadline` | 对象可进入驱逐候选；普通删除不再因租约被拒，但仍需副本完成与无复制任务 | `Get`/`BatchGet` 返回 `LEASE_EXPIRED`；必须重新查询再读 |
| 不存在租约 | 新对象、强制删除、租约字段尚未设置等 | 是否可读由副本状态决定 | 不应假设过期后数据仍可读 |

租约不是永久 pin，也不是事务锁。它只把 Master 管理的驱逐与普通删除推迟到一个明确 deadline；`force=true` 的删除绕过租约检查，但仍然检查副本完整性与复制任务。组租约通过共享同一 `Lease` 对象，让组内任意成员的一次读延长整个组的 TTL；但驱逐仍会对每个成员在自己的 key lock 下验证，组驱逐也不是跨成员的原子事务。

```cpp
// 节选：mooncake-store/include/lease.h — Lease::GrantReadLease
// 说明：注释为讲解补充
void GrantReadLease(std::chrono::milliseconds ttl) {
    const auto ttl_ns =
        std::chrono::duration_cast<std::chrono::nanoseconds>(ttl).count();
    const int64_t now = NowNs();
    const int64_t new_deadline = now + ttl_ns;
    int64_t cur = deadline_ns_.load(std::memory_order_relaxed);
    while (cur < new_deadline &&
           !deadline_ns_.compare_exchange_weak(cur, new_deadline,
                                               std::memory_order_relaxed)) {
    }
}
```

```cpp
// 节选：mooncake-store/src/eviction/evictor.cpp — Judge
// 说明：注释为讲解补充
if (metadata.IsHardPinned()) {
    reason = SkipReason::kHardPinned;
} else if (!metadata.IsLeaseExpired(now)) {
    // 存活的共享组租约会让每个成员继续保留
    reason = SkipReason::kLeaseActive;
} else {
    auto plan = evictor_.policy_.Decide(
        Candidate{ns_.View(hold), now_, fallback});
    if (plan) {
        return plan;
    }
    reason = plan.error();
    if (reason == SkipReason::kDeferred && !fallback) {
        deferred_.back().push_back(hold.ref());
    }
}
Skip(hold, reason);
return tl::make_unexpected(reason);
```

```mermaid
flowchart TD
  accTitle: 并发读租约与驱逐复核
  N0["并发读"]
  N1["GrantReadLease"]
  N2["CAS最大deadline"]
  N3["服务器时间加TTL"]
  N4["客户端完整TTL"]
  N5["候选扫描"]
  N6["驱逐器Judge"]
  N7["锁内复核"]
  N0 -->|"请求租约"| N1
  N1 -->|"CAS取最大deadline"| N2
  N1 -->|"当前时间重加TTL"| N3
  N2 -->|"返回完整TTL"| N4
  N3 -->|"返回完整TTL"| N4
  N5 -->|"提前提交候选"| N6
  N6 -->|"动作前复核"| N7
```

`Lease::GrantReadLease` 使用 CAS 取最大 deadline，因此并发读不会把较晚的租约缩短，`GrantReadLease` 的计算还特意从服务器当前时间重新加 TTL，保证客户端拿到的完整 TTL 不被旧的更早 deadline 截断。驱逐器的 `Judge` 则在决定候选前再次检查 hard pin 与租约；这就是“候选扫描可以提前，但动作必须在锁内复核”的设计。

边界同样重要：客户端在传输前检查租约，若传输耗时超过剩余 TTL，最终仍会返回 `LEASE_EXPIRED`；本轮检索到的是前后检查，材料未说明是否存在传输过程中的自动续租。因此长传输需要调用方按 SLO 调整 `--default_kv_lease_ttl`，或接受重新查询的成本。

### 机制：本地 memcpy 与远端 TE 的统一调度

读图目标：看清一个 memory 写请求在客户端如何决定走本地拷贝还是 TE，以及判断条件为什么必须严格。

```mermaid
flowchart TD
    accTitle: 存储写请求的传输策略选择
    A([memory 写切片]):::entry --> B{同进程 endpoint}:::core
    B -->|是| C[LOCAL_MEMCPY]:::ok
    B -->|否| D[TRANSFER_ENGINE]:::core
    D --> E[MultiTransport 选路]:::core
    E --> F{协议可用}:::core
    F -->|是| G([提交 Batch]):::ok
    F -->|否| H([返回传输失败]):::danger
```

`TransferSubmitter::submit` 先按 handle 类型分流：memory READ 走 `submitMemoryReadOperation`，memory WRITE 才调用 `selectStrategy`；NoF、磁盘或 DFS 走各自的文件/后端操作。`validateTransferParams` 在提交前检查 `handle.size_` 是否等于 slices 大小之和；对 memory WRITE，只有 `memcpy_enabled_` 为真且远端 endpoint 与本地 endpoint 完全相等时，才走 `LOCAL_MEMCPY`。

```mermaid
flowchart TD
  accTitle: memcpy_enabled_如何决定及主机名为何不够
  N0["MC_STORE_MEMCPY"]
  N1["isTcpOnly()"]
  N2["memcpy_enabled_"]
  N3["RDMA下默认不启用"]
  N4["完整endpoint比较"]
  N5["同主机不同进程"]
  N6["虚拟地址不同"]
  N7["写入错误地址或段错误"]
  N0 -->|"初始化来源"| N2
  N1 -->|"TCP-only可能启用"| N2
  N2 -->|"使用RDMA时"| N3
  N2 -->|"判断本地拷贝"| N4
  N4 -->|"local_hostname相同"| N5
  N5 -->|"虚拟地址不相同"| N6
  N6 -->|"复制写错或段错误"| N7
```

`memcpy_enabled_` 的初始化来自 `MC_STORE_MEMCPY` 或 TE 的 `isTcpOnly()`：TCP-only 环境的默认路径可能启用 memcpy；一旦使用 RDMA，默认不启用。这个保守性来自地址空间约束：同一主机上的两个进程即使 `local_hostname` 相同，虚拟地址也不相同，复制会写入错误地址甚至触发段错误。代码因此比较完整 endpoint，而不是 host 名。

```cpp
// 节选：mooncake-store/src/transfer_task.cpp
// TransferSubmitter::selectStrategy / canUseLocalMemcpy / isSameProcessEndpoint
TransferStrategy TransferSubmitter::selectStrategy(
    const AllocatedBuffer::Descriptor& handle,
    const std::vector<Slice>& /* slices */) const {
    return canUseLocalMemcpy(handle.transport_endpoint_)
               ? TransferStrategy::LOCAL_MEMCPY
               : TransferStrategy::TRANSFER_ENGINE;
}

bool TransferSubmitter::canUseLocalMemcpy(const std::string& endpoint) const {
    return memcpy_enabled_ &&
           (isSameProcessEndpoint(endpoint, local_hostname_) ||
            isSameProcessEndpoint(endpoint, local_endpoint_));
}

bool TransferSubmitter::isSameProcessEndpoint(
    const std::string& handle_endpoint, const std::string& local_endpoint) {
    return !handle_endpoint.empty() && handle_endpoint == local_endpoint;
}
```

```mermaid
flowchart TD
  accTitle: 本地拷贝条件与代价取舍
  N0["本地拷贝判断条件"]
  N1["本地拷贝"]
  N2["始终走TE"]
  N3["省去网络与注册开销"]
  N4["占用CPU并失去并行"]
  N5["本机路径协议开销"]
  N6["边界测试"]
  N0 -->|"endpoint相等且大小匹配"| N1
  N0 -->|"否则"| N2
  N6 -->|"验证条件"| N0
  N6 -->|"同主机不同进程走TE"| N2
  N1 -->|"收益"| N3
  N1 -->|"代价"| N4
  N2 -->|"代价"| N5
```

`::principle[本地拷贝的判断条件是完整 endpoint 相等，而不是主机相同]`。本地拷贝的收益是省去网络和注册开销，代价是占用客户端 CPU 并失去远端 transport 的并行能力；更简单的替代是始终走 TE，代价是本机路径增加不必要的协议开销。最小契约包括“endpoint 非空且相等”“大小等于 slices 总和”“本地 buffer 生命周期覆盖拷贝”，边界测试应让同主机不同进程的两个 endpoint 走 TE，并验证大小不匹配时在 `ibv_post_send` 之前就失败。

### 机制：多路径重试与 RDMA 故障切换

读图目标：看清一个 CQ 错误如何被归类、为什么本地故障与远端故障走不同路径，以及重试何时停止。

```mermaid
flowchart TD
    accTitle: 失败切片如何选择下一跳
    A([收到 CQ 错误]):::entry --> B{本地 context 故障}:::core
    B -->|是| C[切本地 RNIC]:::warn
    B -->|否| D[切对端 rail]:::warn
    C --> E{重试预算内}:::core
    D --> E
    E -->|是| F([重新提交切片]):::async
    E -->|否| G([最终失败]):::danger
    F --> H[记录路径错误]:::core
```

`WorkerPool` 对 `wc.status != IBV_WC_SUCCESS` 的处理把本地 context 故障与远端/默认故障分开：本地故障切换本地 RNIC，远端故障保留当前本地 context 并切换 peer rail。`shouldRetrySlice` 在每次失败时递增 `retry_cnt`，被取消的 slice 直接拒绝重试；`markRailFailed` 让排名靠前的坏 rail 暂时不再被选，避免一个故障 endpoint 在多个 slice 上重复放大。

```mermaid
flowchart TD
  accTitle: 重试终止与flush错误分支
  N0["完成结果"]
  N1["重试预算判断"]
  N2["取消状态"]
  N3["重新入队"]
  N4["失败终态"]
  N5["IBV_WC_WR_FLUSH_ERR"]
  N6["endpoint销毁"]
  N7["直接失败"]
  N0 -->|"检查预算与取消状态"| N1
  N1 -->|"预算允许且未取消"| N3
  N1 -->|"预算耗尽或已取消"| N4
  N2 -->|"参与终止判断"| N1
  N5 -->|"销毁期间产生"| N6
  N6 -->|"预算允许"| N3
  N6 -->|"预算不允许"| N7
```

终止条件同时由重试预算和取消状态决定：`retry_cnt < max_retry_cnt` 允许重新入队，否则通过 `finalize_slice(slice, false)` 进入失败终态。`IBV_WC_WR_FLUSH_ERR` 还有特殊分支：endpoint 正在销毁时产生的 flush 并不代表真实网络错误，只有在重试预算允许时才回队列，否则直接失败，以免把正常回收误判为网络故障。

```cpp
// 节选：mooncake-transfer-engine/src/transport/rdma_transport/worker_pool.cpp
// WorkerPool::shouldRetrySlice；说明：注释为讲解补充
bool WorkerPool::shouldRetrySlice(Transport::Slice *slice) {
    // 每次失败先计入预算，再检查是否还能重试
    slice->rdma.retry_cnt++;
    // 已取消的 slice 不再重试，避免取消后又被异步恢复
    if (Transport::isSliceCancelled(slice)) return false;
    return slice->rdma.retry_cnt < slice->rdma.max_retry_cnt;
}
```

```mermaid
flowchart TD
  accTitle: 边界测试如何验证切换与终态
  N0["单 rail"]
  N1["CQ 错误"]
  N2["切换路径"]
  N3["最终成功"]
  N4["低重试预算"]
  N5["一次 FAILED"]
  N0 -->|"注入"| N1
  N1 -->|"触发切换"| N2
  N2 -->|"验证"| N3
  N3 -->|"再设为低值"| N4
  N4 -->|"确认只发布一次"| N5
```

重试的代价是可能放大带宽、隐藏真实故障，并让调用者看到成功前多出若干 RTT；更简单的替代是不重试，代价是一个瞬时 CQ 错误就使整个 batch 失败。最小契约是“每个 slice 只有一个终态、重试预算有界、取消优先于重试、QP 生命周期长于所有 inflight WR”。边界测试可在单 rail 注入 CQ 错误，验证切换路径并最终成功；再把重试预算设为低值，确认最终只发布一次 `FAILED`。

## 实践建议与设计启示

### 最小接入：先跑通 P2P + TCP

对第一次上手，最小链路是单机启动 Store Master，Client 用 `P2PHANDSHAKE` 与 TCP，不需要额外的 etcd/Redis。下面的接入图把进程边界画清楚：Master 仍在独立进程，P2P 握手只替换 Transfer Engine 的元数据来源。

```mermaid
flowchart TD
    accTitle: 单机 Store 的进程边界
    subgraph ClientProc[客户端进程]
        P([推理应用]):::entry
        C[Store Client]:::core
        T[传输引擎 TE]:::core
        D[(本地内存段)]:::store
    end
    subgraph MasterProc[Master 进程]
        M[Store Master]:::core
    end
    S((P2P 握手)):::external
    P --> C
    C --> M
    C --> T
    T --> D
    T --> S
```

单机示例中，Python 进程内的 Store Client 向 `127.0.0.1:50051` 的 Master 注册 512 MiB segment，并分配 128 MiB 本地 buffer；数据搬运走 TE 的本地/TCP 路径。`local_hostname` 在单机可以用 `localhost`；多机部署时应使用对端可达的地址，而不是 loopback。仓库中对应的文件分工如下：

```text
mooncake/
├── mooncake-store/
│   ├── include/master_rpc_contract.h     # PutStart、PutEnd、GetReplicaList 等 RPC
│   ├── include/replica.h                 # ReplicaStatus 与 Replica::Descriptor
│   ├── include/object_metadata.h         # 对象、租约与 soft-pin 信封
│   ├── src/master_service.cpp            # 对象状态机、放置、超时与驱逐
│   └── src/client_service.cpp            # Client 的读写编排与收尾
├── mooncake-transfer-engine/
│   ├── include/transfer_engine.h         # 公共 API 与 batch 操作
│   ├── include/transport/transport.h     # TransferRequest、Slice 与传输接口
│   ├── src/multi_transport.cpp           # 单协议与多协议路由
│   └── src/transport/rdma_transport/     # RdmaTransport、RdmaEndPoint、WorkerPool
└── docs/source/getting_started/quick-start.md
```

```mermaid
flowchart TD
  accTitle: 最小接入的执行顺序
  N0["启动 Master"]
  N1["运行最小 Python 示例"]
  N0 -->|"先启动再运行"| N1
```

先启动 Master，再运行最小 Python 示例。以下代码来自仓库的 quick-start，注释已翻译，保留了真实配置键与调用顺序。

```bash
# 终端 1：启动 Store Master，默认 RPC 端口为 50051
mooncake_master
```

```python
# 节选：docs/source/getting_started/quick-start.md
# 说明：注释已翻译为简体中文
from mooncake.store import MooncakeDistributedStore

store = MooncakeDistributedStore()
store.setup(
    local_hostname="localhost",
    metadata_server="P2PHANDSHAKE",
    global_segment_size=512 * 1024 * 1024,
    local_buffer_size=128 * 1024 * 1024,
    protocol="tcp",
    rdma_devices="",
    master_server_addr="127.0.0.1:50051",
)

store.put("hello_key", b"Hello, Mooncake Store!")

data = store.get("hello_key")
print(data.decode())  # 预期输出：Hello, Mooncake Store!

store.close()
```

这段示例验证的是最小闭环：Master 可连接、Client 成功挂载 segment、对象从写入到读取经历两阶段协议。默认端口和范围可从部署文档核对：Master RPC 为 50051，客户端端口范围默认 12300–14300；P2P 模式不需要单独的 TE 元数据服务，但 Master 仍然必需。

### 选型：先选层级，再选传输

```mermaid
flowchart TD
  accTitle: 如何选择层级与传输
  N0["是否需要跨实例共享对象池"]
  N1["数据面用哪种传输"]
  N2["RDMA"]
  N3["TENT"]
  N0 -->|"确定后"| N1
  N1 -->|"有上下文再比较"| N2
  N1 -->|"有上下文再比较"| N3
```

选型时应先回答“是否需要跨实例共享对象池”，再回答“数据面用哪种传输”，不要一开始就在 RDMA/TENT 之间做没有上下文的比较。

```mermaid
flowchart TD
    accTitle: 先选层级再选传输
    A([需要共享对象池]):::entry -->|是| B[Store]:::core
    A -->|否| C{需要多路径}:::core
    C -->|是| D[TENT]:::warn
    C -->|否| E[Classic TE]:::warn
    B --> F{跨节点带宽}:::core
    F -->|高| G[RDMA 或 EFA]:::warn
    F -->|普通| H[TCP 或本机]:::warn
```

- **只需要 PD 点对点传输**：直接用 Transfer Engine，不需要 Store Master，也不需要租约和对象目录；这能减少一个控制面故障域。
- **需要跨实例复用 KVCache**：使用 Store；先用 `P2PHANDSHAKE` + TCP 跑通，再按网络条件切换 RDMA/EFA，最后再评估 TENT 的动态调度。
- **需要多 NIC、多 rail 或异构路径**：classic TE 已有 MultiTransport 与重试；TENT 适合希望运行时做切片调度与遥测选路的场景，但需接受 `MC_USE_TENT=1` 的切换成本和能力差异。
- **需要 HA**：Store HA 只复制元数据；如果要求故障后仍能读到所有 payload，需要上层有副本或持久化存储策略，不能只依赖 Master 主备。

### 排障：从症状定位下一步检查

排障的第一步是从错误码和可观察行为定位到控制面还是数据面，而不是同时改 TTL、重试次数和网络参数。

```mermaid
flowchart TD
    accTitle: 从症状定位下一步检查
    A([请求失败]):::entry --> B{症状类型}:::core
    B -->|空间不足| C[查驱逐水位与容量]:::warn
    B -->|找不到对象| D[查 key 与租约过期]:::warn
    B -->|传输失败| E{协议已安装}:::core
    E -->|否| F[检查构建与设备]:::core
    E -->|是| G[查 NIC 与重试]:::warn
    B -->|超时| H[查写入超时与租约]:::warn
```

| 症状 | 源码 / 配置锚点 | 下一步检查 | 解释边界 |
| --- | --- | --- | --- |
| `NO_AVAILABLE_HANDLE` | `DetermineFinalizeDecision`；`ReplicateConfig` 的副本数与 placement | 检查 segment 容量、驱逐水位、preferred segment 与副本配置 | 分配不满足配置会直接撤销；不要把它当成纯网络错误 |
| `OBJECT_NOT_FOUND` / `REPLICA_IS_NOT_READY` | `ReadReplicaList` 对 `REMOVED` 与未就绪副本的分支 | 确认 key、tenant、对象是否已 Remove；查看副本是否仍在 `PROCESSING` | 对象存在但无可读副本返回 not-ready；全部移除返回 not-found |
| `LEASE_EXPIRED` | `Client::Get`、`QueryResult::IsLeaseExpired`、`default_kv_lease_ttl_` | 检查读耗时与 TTL；重新 `Query` 后重试；不要复用旧 QueryResult | 传输前/后都会检查；长传输需调整 TTL 或接受重新查询 |
| `TRANSFER_FAIL` | `TransferSubmitter`、`MultiTransport`、RDMA transport | 检查目标 segment 协议、已安装 transport、NIC/rail、`MC_*` 配置 | 可能是路由、注册、CQ 或重试耗尽；先判断哪一层返回错误 |
| 启动或握手失败 | `TransferMetadata`、`SocketHandShakePlugin`、部署配置 | 检查 `local_hostname` 是否为可达地址、P2P 监听端口、防火墙与元数据连接串 | P2P 省去外部服务但不是自动服务发现；多机不能用 loopback |
| 校验不一致 | `VerifyObjectChecksum`、`MOONCAKE_STORE_CHECKSUM` | 用同版本 client/master 开启 checksum 复现完整对象读写 | 校验诊断会增加扫描、禁用热缓存；`CHECKSUM_MISMATCH` 证明当前返回字节与写入校验不一致，但不定位故障阶段 |
| TENT 启动失败 | `MC_TENT_CONF`、`TransferEngine` 配置加载 | 检查配置 JSON 或文件路径是否可读；日志会报告 `Failed to construct Transfer Engine instance` | `MC_TENT_CONF` 的解析错误会阻止 TENT 启动；无效环境默认配置不会拯救显式坏文件 |

排障时还应参考仓库的部署与排障文档中的前置检查：`local_hostname` 不能是 loopback，RDMA 设备需要 active 且 GID/MTU 配置正确，etcd 必须绑定并正常运行；这些是配置层的前提，不应与对象租约或两阶段协议的问题混在一起。

### 边界、限制与未核验事项

| 边界 | 证据 | 对使用者的含义 |
| --- | --- | --- |
| HA 只复制元数据 | `docs/source/design/store/high-availability.md` | failover 后近期未进入 durable OpLog prefix 的 mutation 可能丢失；Store 是 cache，丢失 payload 无法由 Master 重建 |
| 租约不自动承诺永久可读 | `Lease`、`Client::Get`、`exists` 相关文档 | 长于 TTL 的传输可能返回 `LEASE_EXPIRED`；需要重新查询或调整 TTL；自动续租机制材料未说明 |
| `FAILED` 状态路径未完整核验 | `ReplicaStatus` 枚举 | 源码中存在枚举，但本轮未找到写入 `FAILED` 的完整路径；不要把传输失败等同于服务端 `FAILED` |
| `P2PHANDSHAKE` 不是高可用元数据服务 | `TransferMetadata` 构造函数与部署文档 | 省去外部 metadata service，但握手端点仍需可达；大规模长期集群应评估 HTTP/etcd/Redis 后端 |
| TENT 能力并非 classic 的全集 | completion notification 文档、TENT API | TENT 不支持 classic 的 completion notification；transport 组合与 Store 路径的完整矩阵材料未说明 |
| 性能数字依赖环境 | 仓库、论文与博客 | 本文不复述未在本地复现的吞吐数字；上线前应以自己的 NIC、拓扑、对象大小和并发模式压测 |

### 迁移对照表

下面的迁移建议是从源码约束推导出的工程实践，不是上游文档的承诺。表格同时给出适用代价、更简单的替代和验证方法。

| 原项目约束 | 可保留原则 | 换场景调整 | 代价与更简单替代 | 最小契约 | 边界测试与预期结果 |
| --- | --- | --- | --- | --- | --- |
| Master 不经过数据路径，只返回描述符与租约 | 控制面与数据面分离；大对象只传地址、范围、键和租约 | 单进程或小规模可嵌入元数据并去掉 Master；多租户需补租户隔离和配额 | 代价是多一次控制面 RPC；更简单的替代是无共享池的本机缓存，但失去跨实例复用 | 元数据 RPC 不含大载荷；数据 API 接收已注册 buffer 与偏移 | 在 Master 上观测不到 payload；注入大对象传输时控制面内存不随对象大小线性增长 |
| 两阶段写加 `client_id`/allocation fencing | 预留-提交-撤销；旧写不能改新写 | 无共享 KV 或无版本字段时，使用写 token/epoch；超时按网络 RTT 与客户端崩溃率调整 | 代价是两次 RPC 和超时回收状态；更简单的单 RPC 直写只适用于可丢弃脏写 | 每次写有 owner 与 generation；提交/撤销均校验，不匹配返回 `INVALID_WRITE` | 旧 `PutEnd` 在新 `PutStart` 后到达应被拒绝，新对象仍为 `COMPLETE`；旧 `PutRevoke` 不能移除新分配 |
| 读租约加 key lock 下复核 | 读时授权、提交前后检查、驱逐时重新验证 | 长传输场景加大 TTL；若需要更强保证，增加客户端 pin 或延长服务端保护 | 代价是 TTL、时钟与驱逐效率的权衡；更简单的替代是无租约并接受读写竞态 | `Lease::GrantReadLease` 单调取最大 deadline；驱逐扫描条件不能替代 key lock 下复核 | 活跃租约对象不被驱逐；过期后 `Get` 返回 `LEASE_EXPIRED`；`force=true` 删除仍需通过副本完成与复制任务检查 |
| 只在完整 endpoint 相等时本地 memcpy | 用完整身份判等，不用 host 名猜地址空间 | 多租户或进程池中明确 endpoint 命名空间；跨进程同主机仍走 TE | 代价是本地拷贝只能覆盖同一进程；更简单的替代是始终走 TE | endpoint 非空且相等；`handle.size_` 等于 slices 总长；本地 buffer 生命周期覆盖拷贝 | 同 host 不同进程的两个 endpoint 必须走 TE；大小不匹配应在提交前失败，不进入 `ibv_post_send` |
| 按 slice 重试并标记失败 rail | 每个 slice 单一终态、重试有界、取消优先、QP 延迟回收 | 按拓扑调整 `retry_cnt`；在应用层增加幂等语义，避免重复提交副作用 | 代价是重试预算、状态机和遥测；更简单的替代是不重试，但瞬时故障直接暴露 | 每个 slice 只发布一次终态；`retry_cnt < max_retry_cnt`；销毁 endpoint 前 drain WR | 注入单 rail CQ 错误，切片切换路径并最终完成；重试耗尽只发布一次 `FAILED`；取消后不再重试 |
| 完成回调持有 batch 的 pin 语义 | 资源释放晚于最后使用它的回调或 task | 在 GC 或事件循环语言中显式持有 promise/future；释放与取消分开 | 代价是延迟释放与 drain；更简单的替代是全局等待所有任务完成再释放 | batch 在回调期间不可释放；`freeBatchID` 遇活跃回调返回 busy 或延迟；未完成 task 不复用 buffer | 在 completion callback 内触发 batch 释放，预期延迟清理且无 UAF；取消并 flush 后 buffer 才能复用 |

### 边界测试与上线检查

- [ ] **跨进程本地拷贝反例**：同主机启动两个不同 endpoint 的进程，确认策略走 `TRANSFER_ENGINE` 而不是 `LOCAL_MEMCPY`；预期无错误地址写入、无崩溃。
- [ ] **旧写 fencing**：构造旧 `PutStart`、新 `PutStart`、旧 `PutEnd` 的顺序；预期旧请求返回 `INVALID_WRITE`，新对象最终可读且 checksum 正确。
- [ ] **租约边界**：让一次读在 TTL 后才完成；预期客户端返回 `LEASE_EXPIRED`，驱逐不会选中仍活跃租约的对象。
- [ ] **RDMA 失败恢复**：在低 `max_retry_cnt` 下注入 CQ 错误、取消请求和 endpoint flush；预期重试有界、最终失败只发布一次、QP 在 inflight WR 排空后才回收。
- [ ] **容量与回收**：填满 segment 后触发 `PutStart` 失败与驱逐；预期 `NO_AVAILABLE_HANDLE` 返回前不发生对象发布，重试与超时清理不会留下永久 `PROCESSING`。
- [ ] **元数据与 HA 边界**：验证 P2P 握手地址可达；在 HA 场景明确“只复制元数据”的语义，确认上层能在 payload 缺失时重新计算或回退。

## 参考来源

### 相关高星 GitHub 仓库

- [vllm-project/vllm](https://github.com/vllm-project/vllm)：高吞吐 LLM 推理与服务引擎；Mooncake Store 的 vLLM 集成通过 `KVConnector` 接入分布式 KV 池。
- [sgl-project/sglang](https://github.com/sgl-project/sglang)：高性能 LLM 与多模态服务框架；HiCache 将 Mooncake 作为可扩展的共享缓存后端之一。
- [ai-dynamo/nixl](https://github.com/ai-dynamo/nixl)：NVIDIA Inference Xfer Library，提供推理场景的传输抽象与 Python agent 接口，可作为理解传输层接口设计的对照。

### 相关深度文章与官方资料

- [Serving Agentic Workloads at Scale with vLLM x Mooncake](https://vllm.ai/blog/2026-05-06-mooncake-store)：vLLM 团队介绍 agentic 工作负载如何共享前缀、vLLM 如何通过 KVConnector 对接 Mooncake，以及异步传输和 GPUDirect RDMA 的集成方式。
- [SGLang HiCache: Fast and Scalable Hierarchical KV Cache](https://www.lmsys.org/blog/2025-09-10-sglang-hicache/)：介绍分层 KVCache 与 L1/L2/L3 的存储层次，说明 Mooncake 作为共享保留后端的定位。
- [SGLang HiCache Best Practices](https://docs.sglang.io/docs/advanced_features/hicache_best_practices)：说明 L1/L2 为单实例私有、L3 可共享，以及可配置的存储后端选择。
- [Mooncake: Trading More Storage for Less Computation — FAST'25](https://www.usenix.org/conference/fast25/presentation/qin)：Mooncake 原始论文页面，给出 KVCache-centric 分离式架构、全局缓存与调度器设计背景。
