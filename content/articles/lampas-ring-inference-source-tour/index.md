---
slug: lampas-ring-inference-source-tour
title: Lampas 源码导读：把万亿模型拆成一圈公网 GPU
summary: 沿控制面、数据面与证据面拆解 Lampas：它如何用 14 字节帧前缀与阶段戳、无锁的 rewind 状态池、fenced 的轮次计划、双优先级信用链路和尾节点共置的投机验证，把一次请求的每一轮压缩成绕环一圈。
topics:
- open-source
tags:
- speculative-decoding
- kv-cache
- deepseek
- distributed-inference
- llm-inference
language: zh
status: published
access: free
published_at: 2026-12-18
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/pluralisresearch/lampas
  references: []
  generated_at: 2026-12-24T11:35:54.975Z
---

## 核心结论

- **Lampas 把 1T+ 参数模型切成若干 stage，每个 stage 放在一台租来的 GPU 上，用公网 TCP/TLS 连成一个有向环。** 一次解码轮次中，头阶段发送 1 个当前 token 加 K 个草稿的激活，环上每段只算自己的连续层，尾阶段验证草稿并在本地起草下一块。
- 它优化的不是 GPU 计算利用率，而是 **tokens per second per sequence**。在该场景下，每轮时间由各段计算、每跳单向时延、帧传输和协议开销组成；==把一轮变成多次提交，比让单次前向更快更重要==。
- 尾节点同时持有最后一段模型、drafter、verifier 和 coordinator。这样采样参数不跨环，提交决定紧挨着 logits；代价是尾节点的显存与串行时延成为整个环的天花板。
- 状态回退不靠拷贝或 undo：每轮计划带 `start_position`，各阶段从该位置原地重写状态；状态池按位置保留 K+1 个备用槽。==拒绝草稿只改变下一轮的起点，不产生恢复消息==。
- 工程上最值得复用的不是某个 CUDA kernel，而是四组边界：**规范字节与双语言校验**、**一个会话一个唯一写者**、**带身份的计划与结果**、**接收方授予的信用与有界缓冲**。

官方博客报告：V4 Pro 在 11 张 RTX PRO 6000、7 个欧洲国家的公网上，单序列中位 17.8 tok/s，每轮提交令牌中位约 3.8；V4 Flash 三卡为 76.4 tok/s。数字来自作者运行说明，本文不复测，只解释其代码结构。

::warning[Lampas 是 research preview。当前实现一次只服务一个活跃会话，环内没有自动换机或跨 epoch 的 heal 循环，公开结果也没有开启激活压缩；它不是一个可以直接暴露到公网的多租户推理服务。]

## 背景

在机房内，张量并行与流水线并行可以依赖 NVLink 或 RDMA，通信便宜，解码主要花在读权重。摊到公网后，单跳 RTT 变成十毫秒级，带宽可能只有 100 Mbit/s，一轮解码却必须经过每个 stage。**通信从后台开销变成每轮的关键路径**，这是所有取舍的起点。

官方博客的模型量级很直观：11 个 stage、每跳 80 ms RTT、100 Mbit/s 且无投机解码时，一轮约 630 ms，只有 1.5 tok/s。加上投机解码、kernel 优化、放置与分块预填充后，模型估算升到 7.7 tok/s；在 15 ms RTT 下，TTFT 由整段发送的 49.9 s 降到 32 块流水的 6.3 s。

| 约束 | 代码与文档中的事实 | 对结构的推力 |
| --- | --- | --- |
| 模型装不进一张卡 | 每台机器 96 GB 显存；V4 Pro 需要 11 个 stage | 只能流水线切层，激活必须跨进程传递 |
| 环上的所有 hop 都走公网 | `docs/placement.md`；放置规则禁止同网络直连 | 选环目标是最小化 lap；尾节点有时延上限 |
| 一轮必须完整绕环 | 头阶段在环上，尾节点持有验证器 | 调度必须让请求尽快进入环；单飞可预测 |
| 解码帧远小于预填充帧 | 345 KB 解码帧、58.7 MB 预填充激活 | 预填充要分块并让路给解码；帧头要分优先级 |
| 每跳的 RTT 会抖动 | 放置规则用慢读数计费，>1 s 视为 stall | 选环与运行期流量控制必须分离 |
| 结果需要可解释与可复现 | 每轮写 `round-records.jsonl`；分段时钟戳 | 测量要局部化，记录不能依赖全局时钟 |

仓库的目录就是这三层边界的映射：

```text
cli/              lampas 命令、租用、放置、组环与收尾
contracts/        清单、计划、帧、轮次记录的规范类型与字节
node/engine/      阶段运行时、尾节点、协调器、模型插件与 kernel
node/telemetry/   事件目录与事件落盘
node/transport/   Rust 链路、信用、缓冲池、TLS 与 QUIC
tests/ring/       三阶段 CPU 环与单进程参考的逐令牌对齐
```

本次核对基于仓库 `main` 分支 2026-12-17 的提交 `4fcaf69`；源码路径、符号与测试名均来自这一版本。

## 深入分析

下面四节分别回答四个问题：系统由哪些进程和边界组成；每个核心组件为何存在、怎样失败；一次请求怎样从 HTTP 入口走到客户端可见的 token；以及最能迁移到别的系统的四个机制。

| 小节 | 回答的问题 |
| --- | --- |
| 系统全景 | 谁在什么约束下，把请求变成环上的一轮 |
| 核心组件逐一拆解 | 控制面、数据面、证据面各自维护什么状态 |
| 核心运行链路 | 启动、预填充、解码、取消与失速时谁负责 |
| 关键机制与设计取舍 | rewind、计划栅栏、信用流控、投机验证的边界 |

## 系统全景

先看具体用例。开发者执行 `lampas up`，租到 3 台 RTX PRO 6000，把 DeepSeek V4 Flash 切成 3 个 stage，客户端发 1,024 token 的提示词。

**约束是：每个 stage 只有一张卡，每条边都跨主机和网络，客户端只能看见尾节点的 OpenAI 兼容接口。**

```mermaid
flowchart TD
    accTitle: 控制面如何把租用机器变成可用的环
    subgraph Ops["操作者机器"]
        CLI["CLI 与放置"]:::entry
        Manifest[("清单与运行记录")]:::store
    end
    subgraph Cloud["租用云"]
        Rented["候选 GPU 机器"]:::external
        Ring["保留的阶段"]:::ok
    end
    Contracts["共享契约"]:::core
    CLI -->|计划与租用| Rented
    Rented -->|探测与入环| Ring
    CLI -->|写清单与记录| Manifest
    CLI -.->|编码与校验| Contracts
    Ring -.->|读取清单| Contracts
```

控制面只运行在操作者机器上。CLI 先根据模型形状、供给与报价算出计划，再租用比环更多的候选机，通过 SSH 拉起探针，把两两测量写进本地清单；它最终只保留能通过验收的机器。

::principle[租用、选环与销毁由外部 CLI 负责]。阶段进程只读清单和记录目录，不访问供应商，也不修改成员列表。正因如此，控制面的失败止于“没有环可启动”，不会污染一个已经运行的环。

```mermaid
flowchart TD
    accTitle: 数据面一轮请求经过哪些进程
    Client(["客户端"]):::entry
    subgraph Tail["尾节点"]
        API["HTTP 入口"]:::core
        Coord["协调与验证"]:::core
        Drafter["草稿器"]:::core
    end
    subgraph Ring["公网环"]
        Head["头阶段"]:::core
        Body["中间阶段"]:::core
    end
    State[("各阶段状态池")]:::store
    Client -->|本机转发| API
    API -->|校验并入队| Coord
    Coord -->|计划与令牌| Head
    Head -->|激活帧| Body
    Body -->|激活帧| Coord
    Coord -->|下一轮令牌| Head
    Drafter -.->|起草下一块| Coord
    Head -.-> State
    Body -.-> State
    Coord -.-> State
```

数据面从尾节点的 loopback HTTP 端口开始：`up` 用 SSH 隧道把本机端口转发到那里，`reproduce` 则直接在尾机本地跑基准。请求校验通过后，协调器把它变成会话，发出计划；计划逆着客户端请求的方向，沿“尾→头→尾”的环走一圈，带着该轮需要的 token 与激活。

**提交令牌的是尾节点，执行层计算的是各阶段，持久状态属于各阶段自己的状态池。** 图中的状态池不是共享存储，而是每个 stage 进程内按会话保存的 KV 与 drafter 窗口；只有本进程的 worker 线程可以写它。尾节点也要保存自己最后几层的状态，所以它同时出现在“协调”与“状态池”两侧。

| 子系统 | 组件 | 主要功能 | 调用方与依赖 | 接口与输入输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 控制面 | 放置与供给编排 | 租机、测量、按 lap 选环、验收入环、销毁 | 操作者与 `lampas` 命令 | 供给与测量 → 环序、清单、候选箱 | 运行目录、租约记录 | `pluralis.cli.placement.choice`、`walk`、`ring_run` |
| 控制面 | 共享契约 | 清单、计划、帧、轮次记录的规范字节与校验 | 所有进程 | bytes ↔ 冻结类型对象 | 无，纯值对象 | `pluralis.contracts.plan`、`frame`、`manifest` |
| 数据面 | Stage 运行时 | 收帧、栅栏、状态池、层计算、转发或交尾节点 | 前驱阶段与协调计划 | 帧 → 下一帧或 `RoundResult` | 会话状态、每 epoch 最高 fencing token | `pluralis.engine.engine`、`stage.stage`、`state.pool` |
| 数据面 | 尾节点与协调器 | 验证、起草、会话表、计划、SSE 交付 | 客户端、前驱阶段 | 请求与结果 → 计划与令牌 | 会话表、在途计划、验证器与草稿窗口 | `pluralis.engine.coordinator.role`、`scheduler`、`stage.tail` |
| 数据面 | Rust 传输 | 单向帧、双优先级流、信用与缓冲、TLS/QUIC | 阶段引擎 | 帧 bytes ↔ 帧 bytes + 信用 | 缓冲池、信用窗口、链路实例 | `node/transport/crates/transport/src` |
| 证据面 | 分阶段计时与记录 | 局部时钟戳、轮次记录、事件与摘要 | 各阶段与协调器 | stamps 与结果 → JSONL、事件 | 追加文件、写缓冲 | `pluralis.engine.coordinator.records`、`pluralis.contracts.round_record` |

**为什么这样切。** 控制面要反复租用与销毁，数据面要确定性、低时延和可复现；同一进程会让网络抖动牵动租约与计费。契约同时被 Python 与 Rust 读取，独立成包才能各自解码、互相拒绝。尾节点把决策放在最后 logits 旁，避免采样参数绕公网。

| 若合并边界 | 表面收益 | 实际代价 | 性质 |
| --- | --- | --- | --- |
| 把协调器移到独立机器 | 调度不占尾节点 GPU | 每轮多一跳；采样参数与草稿决策必须跨链路，验证可能落后于尾部结果 | 设计推断 |
| 只保留一种语言的契约 | 少维护一套解码器 | 失去 Rust 传输与 Python 引擎的独立报价；版本漂移在运行时才暴露 | 设计推断，依据是双语言 golden 测试 |
| 把 transport 合进 Python | 少一层 FFI | GIL 与 Python 拷贝进入每一帧；Rust 侧可独立验证的缓冲生命周期消失 | 设计推断 |
| 让引擎直接导入模型插件 | 少一个接口 | 加模型就要改核心调度；插件与 backend 的耦合扩散 | 源码事实，`.importlinter` 明确禁止角色导入插件 |

**全景的工程实践**

- 核心设计与不变量：控制面只产出不可变的清单与运行目录，数据面只消费清单；一个 epoch 内成员固定，环内进程不读供应商 API。
- 可迁移实践：把“环境准备、测量、选拓扑”留在离线控制面，把在线进程写成只读制品。适用条件是机器能由外部编排替换、服务进程需要可复现；代价是多一套租用与制品分发；更简单的替代是固定主机时由同一脚本直接拉起进程。
- 最小实现要保留的契约：清单里必须有地址、层区间、版本与构建标识；热路径不得依赖控制面在线。边界测试：清单签发后从供应商侧移走一台候选机，正在运行的环仍应保持成员不变；下一次组环必须重新测量并拒绝缺失成员。

## 核心组件逐一拆解

下面按三组拆解：控制面决定“环从哪来”，数据面决定“帧怎样前进”，证据面决定“一轮为什么这样结束”。每个组件先给出用途与边界，再给出主路径图、用法、源码片段与“设计与实践”。

### 子系统 A：控制面

控制面把可租资源变成一份可寻址的环。它不在推理热路径上，但提前决定了每轮要付的 RTT、每跳的可用带宽以及哪些硬件可以进入成员集合。

#### 组件：放置与供给编排

```mermaid
flowchart TD
  accTitle: placement 如何从候选机器生成有序环
  N0["模型形状"]
  N1["候选机器"]
  N2["placement"]
  N3["两两 RTT 与帧送达"]
  N4["lap 最小的环"]
  N5["实帧验收"]
  N6["有序环"]
  N7["多余机器"]
  N0 -->|"输入模型形状"| N2
  N1 -->|"输入候选机器"| N2
  N2 -->|"租 2n+1 台并测量"| N3
  N3 -->|"硬约束下求 lap 最小环"| N4
  N4 -->|"用实帧验收"| N5
  N5 -->|"输出可用有序环"| N6
  N5 -->|"淘汰多余机器"| N7
```

`pluralis.cli.placement` 负责把一个模型形状与一组候选机器变成一条有次序的环。它先租 2n+1 台候选，测两两 RTT 与帧送达，在硬约束下求 lap 最小的环，再用实帧验收淘汰多余机器。它不加载模型、不参与推理，也不在运行期换成员。

```mermaid
flowchart TD
    accTitle: 放置的主路径与拒绝点
    A(["复现请求"]):::entry --> B{"供给与预算"}:::core
    B -->|不足| X["拒绝并给出修复"]:::danger
    B -->|可用| C["租 2n+1 台"]:::warn
    C --> D["两两测时延与速率"]:::core
    D --> E["整数规划选最短环"]:::core
    E --> F{"实帧验收"}:::warn
    F -->|通过| G(["留下 n 台组环"]):::ok
    F -->|不通过| E
```

放置的目标不是“选最快的机器”，而是“选总时间最短的环”：各阶段计算、各跳半 RTT、各跳帧传输与协议开销之和。**前向跳送 1+K 行激活，收尾跳只送回下一轮 token ID**；同一对有向边在两种位置上的代价因此不同。候选数取 2n+1，是为了在供给充足时留下挑选余量：V4 Flash 的 3 阶段环因此租 7 台、留 3 台。

`Bar` 的默认规则是：任一 hop（含收尾）RTT 不超过 25 ms，平均不超过 15 ms；同一主机、公网 /24 或云可用区至多一个阶段，一个网络至多一半阶段；边不得丢包，送达不得超过 1 s。候选不足或没有环通过时，服务前就失败。

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 计划与估价 | `lampas reproduce --dry-run`、`up --dry-run` | 模型、供给、价格、预算 | 计划与预计花费；不租机器 | 退出并指出缺的供给或信用 |
| 租用候选 | 用户确认花费后开始运行 | 预注册文件或模型名、候选数 | 带标签的候选箱与 SSH 可达性 | 供给不足则在租用前拒绝 |
| 两两测量 | 候选箱就绪后自动进行 | 候选地址与密钥 | 每对的 RTT、burst 速率、丢包与 stall 记录 | 不可用边被标记，不进入搜索 |
| 精确选环 | 测量记录齐全后 | 边记录、帧字节数、`Bar`、网络与站点映射 | 环序、lap、每跳代价、备用机 | 无可行环则释放并报告 |
| 实帧验收 | 候选环选定后 | 真实解码/预填充帧 | 逐跳实测与闸门结论 | 慢于期望时重新选择，释放多余机器 |
| 收尾 | `lampas down` 或运行正常结束 | 运行标识、所有权日志 | 回收记录并销毁箱 | 有箱无法确认时以退出码 3 留下线索 |

下面是代价函数的核心。`wide_cost_ms` 为前向跳加上最慢的帧送达读数，`closing_cost_ms` 只计算单向时延；两者都先拒绝丢包、不可达、stall 或超过 RTT 上限的边。

```python
# cli/src/pluralis/cli/placement/choice.py
# 符号：_frame_ms、closing_cost_ms、wide_cost_ms
# 注释为讲解补充。
def _frame_ms(frame_bytes: int, mbit_s: float) -> float:
    # 帧字节数按 8 bit/byte、1e6 bit per Mbit 换成毫秒。
    return frame_bytes * 8 / (mbit_s * 1e6) * 1e3

def closing_cost_ms(edge: Edge | None, ceiling_ms: float = MAX_HOP_MS) -> float | None:
    # 收尾跳只回传下一轮令牌 ID，只付单向时延；任何不可用边直接淘汰。
    if edge is None or edge.lossy or edge.unreachable or edge.stalled or edge.rtt_ms > ceiling_ms:
        return None
    return edge.rtt_ms / 2

def wide_cost_ms(edge: Edge | None, frame_bytes: int, ceiling_ms: float = MAX_HOP_MS) -> float | None:
    # 前向跳要送整帧激活：半 RTT 之外，再付最慢读数下的帧送达时间。
    if closing_cost_ms(edge, ceiling_ms) is None or edge is None or edge.mbit_s is None:
        return None
    frame_ms = edge.mean_delivery_ms if edge.mean_delivery_ms is not None else _frame_ms(frame_bytes, edge.mbit_s)
    # 若环上测量得到的自身速率比 burst 慢，按更慢的一个计费，避免用中位数掩盖抖动。
    if edge.own_mbit_s is not None and edge.own_from != "burst":
        frame_ms = max(frame_ms, _frame_ms(frame_bytes, edge.own_mbit_s))
    return edge.rtt_ms / 2 + frame_ms
```

- 一个 `None` 会沿 `hop_costs` 向外传播：环的搜索把整条边排除，而不是给一个很大的近似代价。
- `Edge.lossy` 对应“连接时等待过 SYN 重传”的次数；`stalled` 对应最慢帧送达超过 1 s 或速率测到 0；这些是硬门槛，不是可优化的软成本。
- 搜索结果由 `placement.walk` 的精确程序给出；备用机是“插入环中任一位置时最坏代价最小”的那台候选机，不是简单取最快的一台。

**设计与实践**

- 核心设计与不变量：以环的 lap 总和为唯一目标，用硬约束排除不可用边；收尾跳不支付帧传输费，前向跳按慢读数计费。
- 防住的故障：只看 RTT 会把带宽差或抖动大的链路当成好边；只比较相邻边会忽略“换一个起点后收尾跳变便宜”的全局收益。
- 可迁移实践：把拓扑选择写成一个带选点的旅行商问题，并把每类边的物理代价显式建模。适用条件是候选规模在几十台内、代价可实测、拓扑固定；代价是必须先真实租机测量且要维护精确求解器；更简单的替代是固定候选后用阈值图加贪心或 2-opt。
- 最小契约：边必须有 `rtt_ms`、速率或送达时间、可用性原因；目标函数必须是可加的；拒绝必须带原因。边界测试：一条 10 ms RTT、无丢包且帧送达 2 ms 的边，前向代价应为约 7 ms、收尾代价应为 5 ms；把该边设为丢包后，两者都必须返回 `None`。
- 设计推断：把候选数量设成 2n+1、再用同一套算法保证备用机，是在“供给多但质量差”的租用市场里买测量冗余；这不是算法必需，而是运营假设。

#### 组件：共享契约

`pluralis.contracts` 是所有进程共享的语言：清单描述 epoch 成员，计划描述一轮要算的行，帧把计划、张量与阶段戳封装在一起，轮次记录只保存计数与时间。它把“线上字节长什么样”从各进程的实现细节里抽出来，并让 Python 与 Rust 各自解码、互相拒绝。

契约是值对象层，不做业务决策，也不是数据库模型。它只保证两件事：字节是规范的、可重现的；坏输入在边界处被具名拒绝。**类型与解码器保证字段形状、枚举、长度与数值范围；跨字段的业务规则由运行时检查补上。**

```mermaid
classDiagram
    accTitle: 契约层核心类型及组合关系
    class EpochManifest {
        +stages
        +coordinator_stage
        +profile
    }
    class Stage {
        +layer_start
        +layer_end
        +address
    }
    class Plan {
        +ring_epoch
        +fencing_token
        +plan_id
        +operation
        +rows
        +released_sessions
    }
    class PlanRow {
        +session_id
        +start_position
        +position_count
        +token_ids
    }
    class FrameHeader {
        +plan
        +tensors
        +stage_stamps
    }
    class TensorDescriptor {
        +dtype
        +shape
        +byte_offset
        +byte_length
    }
    class StageStamp {
        +arrival_us
        +started_us
        +departure_us
    }
    EpochManifest *-- Stage
    FrameHeader *-- Plan
    Plan *-- PlanRow
    FrameHeader *-- TensorDescriptor
    FrameHeader *-- StageStamp
```

图上的组合关系对应源码字段：`FrameHeader.plan` 指向 `Plan`，`tensors` 是有序的 `TensorDescriptor` 元组，`stage_stamps` 按环序记录经过的阶段；`EpochManifest.stages` 绑定地址、层区间与节点身份。

```mermaid
classDiagram
  accTitle: PlanRow 与 released_sessions 的契约分工
  class N0["PlanRow"]
  class N1["协调器"]
  class N2["已提交位置"]
  class N3["Plan"]
  class N4["released_sessions"]
  class N5["阶段"]
  class N6["finished_req_ids"]
  class N7["会话状态"]
  N3 ..> N0 : 包含计划行
  N0 ..> N1 : 只含位置与 token_ids
  N1 ..> N2 : 按操作类型推导
  N3 ..> N4 : 包含释放清单
  N4 ..> N6 : 对应 finished_req_ids
  N5 ..> N4 : 执行计划行前读取
  N5 ..> N7 : 先释放会话状态
```

`PlanRow` 里只有 `start_position`、`position_count` 与 `token_ids`，没有“已提交位置”字段；提交位置由协调器按操作类型推导。`Plan.released_sessions` 是 vLLM `finished_req_ids` 的对应物：每个阶段在执行本计划的行之前，先释放这些会话的状态。

| 用法 | 入口与输入 | 输出 | 拒绝示例 |
| --- | --- | --- | --- |
| 解码清单 | `decode_manifest` 读取规范 JSON bytes | `EpochManifest` | 版本不支持、层区间不连续、节点重复、协调阶段越界 |
| 校验计划 | `check_plan`、`check_rows` | 通过或 `ContractError` | 会话重复、token 数与位置数不等、tap 数超过位置数、空计划 |
| 解码帧 | `decode_frame` 读取前缀与头 | `FrameHeader` 与 payload 视图 | 头或载荷过大、magic 不符、tensor 布局有重叠或空洞 |
| 解码轮次记录 | `decode_round_record` | `RoundRecord` | 草稿数不小于位置数、接受数大于草稿数、提交数越界 |

```python
# contracts/src/pluralis/contracts/frame.py
# 符号：read_prefix
# 注释为讲解补充；只展示定长前缀的校验，不含完整消息体。
def read_prefix(data: Buffer) -> Prefix:
    # 只读固定 14 字节；在分配 header 或 payload 之前先检查两个长度。
    view = byte_view(data)
    if view.nbytes < PREFIX_BYTES:
        raise ContractError(ErrorCode.TRUNCATED, f"{view.nbytes} bytes hold no {PREFIX_BYTES}-byte prefix")
    magic, version, header_length, payload_length = _PREFIX.unpack_from(view)
    if magic != MAGIC:
        raise ContractError(ErrorCode.BAD_MAGIC, f"the frame starts with {bytes(magic)!r}, not {MAGIC!r}")
    if version != FRAME_VERSION:
        raise ContractError(ErrorCode.UNSUPPORTED_VERSION, f"frame version {version}; this decoder reads 1")
    if header_length > MAX_HEADER_BYTES:
        detail = f"a {header_length}-byte header exceeds the bound of {MAX_HEADER_BYTES}"
        raise ContractError(ErrorCode.HEADER_TOO_LARGE, detail)
    if payload_length > MAX_PAYLOAD_BYTES:
        detail = f"a {payload_length}-byte payload exceeds the bound of {MAX_PAYLOAD_BYTES}"
        raise ContractError(ErrorCode.PAYLOAD_TOO_LARGE, detail)
    return Prefix(version=version, header_length=header_length, payload_length=payload_length)
```

- 帧前缀是 `LMPF`、u16 版本、u32 头长、u32 载荷长，小端序；读取方不需要解析 JSON 就知道帧在哪里结束。载荷中的每个 tensor 必须首尾相接、按元素大小对齐，并刚好覆盖到载荷末尾。
- 计划校验里检查“一个会话至多出现一次”是运行时代码，不是类型注解；`msgspec` 的数组长度上限只保证行数有界，保证不了一致性。
- 清单只描述“环上哪个节点跑哪些层”，不描述权重；权重由模型插件按 pin 的文件读取并校验。运行时一致性由 `profile.engine_build` 在启动时比对。

**设计与实践**

- 核心设计与不变量：规范字节即值，同一值只有一种编码；所有长度和布局在读取前可判定；每个语义错误有稳定错误码。
- 防住的故障：对端用伪造长度诱导分配、Python 与 Rust 对同一帧理解不同、未知字段悄悄通过。
- 可迁移实践：跨语言边界先定规范字节、长度前缀与拒绝码，再让每种语言独立解码并用 golden 字节互测。适用条件是多运行时或需要长期兼容的协议；代价是双重实现与 golden 维护；更简单的替代是单运行时、只用 schema 校验。
- 最小契约：版本字段、规范编码、长度上界先于分配、每个拒绝有具名原因。边界测试：构造 14 字节前缀，声明 `header_length = MAX_HEADER_BYTES + 1`，两个解码器都必须在分配前拒绝并返回 `HEADER_TOO_LARGE`；在合法帧尾追加 1 字节应得到 `TRAILING_BYTES`。
- 设计推断：帧保留“有序列表”而不是命名 map，是为了让大端/小端机器上的规范 JSON 字节与 tensor 顺序都确定；这服务于 golden 字节比对与跨语言复现。

**子系统 A 的设计与实践**

- 分工与共同保证：放置决定“哪些机器、什么次序”；契约决定“这些机器如何彼此寻址并校验字节”。两者都不在线执行推理，却共同保证环在打开第一条链路前就具有完整定义。
- 设计取舍：精确的离线优化换来在线路径的简单；不可变清单换来可解释性，却也意味着运行时不能无代价换机。源码材料明确说 heal 需要新的 epoch 与新清单，且当前实现没有 heal 循环。
- 可迁移实践：把环境准备与热路径解耦，热路径只读已签发的制品；适用条件是基础设施可重建、推理需要确定性；代价是制品分发与版本治理；更简单替代是固定主机、一次生成配置。边界测试：环运行期间从供应商侧移除一台候选机，运行中的成员应保持不变；下一轮放置必须重新测量并拒绝缺失成员。

### 子系统 B：数据面

数据面由每台 GPU 机器上的一个进程组成。每个进程有四个线程：一个 ingress、一个 worker、每个优先级一个 egress（`Operation` 有两个值，因此共四个）；**worker 独占状态池与所有 Torch 工作**，其余线程只负责搬运、计时与握手。

#### 组件：Stage 运行时

Stage 运行时把“帧”变成“下一帧”或“轮次结果”。它只算自己那段连续层，但还负责三个边界：栅栏（旧协调器的帧不能写）、状态池（会话的状态能否服务这一行）、释放（结束会话的状态不能活过计划）。这三个边界都在 worker 线程上按顺序执行，任何一条失败都只能看到“整阶段停”或“明确丢弃”。

```mermaid
flowchart TD
    accTitle: 一个阶段收到帧后做什么
    A(["收到帧"]):::entry --> B{"栅栏与状态池"}:::core
    B -->|拒绝| X["丢弃或停环"]:::danger
    B -->|通过| C["释放结束会话"]:::core
    C --> D[["当前阶段层"]]:::core
    D --> E{"尾节点"}:::warn
    E -->|是| F["验证并起草"]:::core
    E -->|否| G(["发送激活帧"]):::ok
```

worker 的顺序是：盖“开始”戳、过 `Fence`、用 `StatePool.refusal` 预检整个计划、释放 `released_sessions`、调用 `Stage.execute` 逐行执行。尾节点在同一个 worker 上继续走 `Tail.step`；非尾节点把隐藏行编码成下一帧，交给对应优先级的发件箱。

图中的两条失败路径不等价。==栅栏丢弃是预期路径，不关闭链路；状态池拒绝是协议违例，会关闭入站链路并让本阶段停掉==。前者留下 `stage.frame.fenced` 计数，后者留下 `stage.frame.refused` 并触发 `halt`，最终让整条环上的协调器在超时后失败。

| 用法 | 触发 | 输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 头阶段 | 协调器发来 prefill 或 decode 计划 | 计划行、token ID、可选隐藏行 | 嵌入后的隐藏行与 taps | 词汇或上下文越界由帧编解码器先拒绝 |
| 中间阶段 | 收到前驱的激活帧 | 前驱隐藏行、计划与戳 | 本段隐藏行与戳 | 形状不符会拒绝并停阶段 |
| 尾阶段 | 收到最后一个前向帧 | 隐藏行、计划与戳 | `RoundResult`，含提交令牌与下一块草稿 | 缺会话预约会抛错；结果交给协调器 |
| 释放计划 | 计划只带 `released_sessions` | 会话引用 | 本阶段释放状态，尾节点返回无行的结果 | 不持有该会话时是 no-op |
| 过期帧 | 旧 epoch、低 fence token、错 session epoch | 帧 | `stage.frame.fenced` 计数；状态不变 | 永远不会改变状态 |
| 状态拒绝 | 起点在 `end` 之后或 `floor` 之前 | 帧 | 关闭入站链路并停阶段 | 运行以失败结束，不自动重试 |

```python
# node/engine/src/pluralis/engine/engine.py
# 符号：Engine._run
# 节选：省略计时、事件 scope 与发件箱细节；注释为讲解补充。
def _run(self, work: Work, halt: threading.Event) -> None:
    started_us = stamp_us(self._clock)
    plan, pool = work.plan, self._stage.pool
    verdict = self._fence.check(plan, pool)
    if isinstance(verdict, Drop):
        # 过期帧是预期路径：计数后返回，不改状态，也不停阶段。
        self._sink.emit(EventName.STAGE_FRAME_FENCED, reason=verdict.reason.value, plan_id=plan.plan_id)
        self._dropped(work)
        return
    fault = pool.refusal(plan)
    if fault is not None:
        # 状态无法服务的计划意味着上游发错了行；关闭入站链路并让整阶段停掉。
        self._sink.emit(EventName.STAGE_FRAME_REFUSED, reason=fault.value, peer=self._peer, source=NO_SOURCE, count=ONCE)
        self._dropped(work)
        halt.set()
        return
    for session in plan.released_sessions:
        # 先释放，再执行本计划的行。
        self._sink.emit(EventName.STAGE_STATE_RELEASED, positions_count=pool.release(session))
    # 尾节点只读取 drafter 需要的 prompt 行；其余阶段不读 logits。
    reads = () if self._tail is None else self._tail.reads(plan)
    output = self._stage.execute(work, reads)
    if self._tail is not None:
        result = self._tail.step(work, output, started_us)
        self._hand(result)  # 交回协调器的事件循环
        return
    payload = self._codec.encode_rows(output.hidden, output.taps, plan)
    # ... 省略：成帧、把结果放进对应优先级的发件箱
```

- `Stage.execute` 按计划行逐行取状态、切片隐藏行与 taps，再按 `prefill` 或 `run` 调用模型；不同行不会共享状态，worker 也不需要锁。
- 状态释放发生在执行之前：一个计划即使同时释放旧会话并运行新会话，旧状态也不会被错误地读入新行。
- 行级数据由编解码器校验：token ID 必须小于词表，行的末尾不能越过 `ArchitectureSpec.max_positions`；这些是帧进入引擎前的边界检查。

**设计与实践**

- 核心设计与不变量：一个 stage 的可变状态只有一个写者；所有计划在改状态前先过只读栅栏；释放先于执行；协议违例 fail closed。
- 防住的故障：旧协调器覆盖新 epoch 的状态；取消会话后状态仍被后续帧读取；一个坏帧让状态只改一半。
- 可迁移实践：把可变状态的唯一写者固定在一个线程或 actor，其他线程只传消息；对协议违例停机而不是猜测恢复。适用条件是状态昂贵且写入必须有序；代价是吞吐受单线程限制；更简单的替代是单线程事件循环配阻塞 I/O。
- 最小契约：会话有 epoch，计划有 fence token，状态有释放消息，拒绝必须是具名的。边界测试：先让会话跑到位置 n，再重放一份较低 fencing token 的帧，期望帧被丢弃且 `end`、`floor` 不变；再用更高 token 发一个起点小于 `floor` 的行，期望阶段关闭链路并退出，协调器最终看到失联。
- 源码事实与推断：`Fence` 记录最高 token 的设计来自分布式锁的 fencing token；当前调度器只使用常量 1，重启协调器取更高 token 的路径在 `scheduler.py` 中明确列为“left out”。因此“旧协调器被挡住”目前只在同 epoch 内有效，跨重启保护是设计意图，不是已激活能力。

#### 组件：尾节点与协调器

尾节点是环上的最后一个 stage，也是协调器所在处。它把最后几层、verifier、drafter、会话表和 OpenAI 接口放在同一台机器上：请求从这里进入，最后的结果也在这里判定。**这是 Lampas 最重要的部署选择——把逐 token 的决策放在数据旁边，而不是把 logits 送回一个独立的控制面。**

```mermaid
flowchart TD
    accTitle: 协调器如何把请求变成环上的计划
    A(["HTTP 请求"]):::entry --> B["Endpoint 校验"]:::core
    B --> C["排队等待"]:::warn
    C --> D["生成计划"]:::core
    D --> E["环上验证"]:::async
    E --> F{"结果身份匹配"}:::core
    F -->|否| G["丢弃过期结果"]:::warn
    F -->|是| H["提交令牌并起草"]:::ok
```

`Endpoint` 先检查提示词、token 限制、stop token、温度、top-p、seed 与上下文；全部通过后，HTTP 层才 flush 响应头并 admit。上图的“结果身份匹配”还要比对 ring epoch、fence token 与每行会话 epoch；任何不符就整体丢弃。

上图的“提交令牌并起草”由尾节点 `Tail.step` 完成：验证草稿、写回保留位置的 taps、按停止规则截断，再起草下一块。协调器拿到 `RoundResult` 后再裁剪才交给 SSE；两处共用 `sampling.stop.cut`。

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 预填充块 | 会话被 admit，调度器发出 prefill 计划 | prompt 分块、会话策略 | 非末块只推进位置；末块返回首 token 与首块草稿 | 无 logits 或读取行数不符即失败 |
| 解码轮 | 上一轮结果回来 | `[anchor, d1…dK]` 与 taps | 提交 `a+1` 个 token，返回下一块草稿 | 验证或起草抛错会使尾节点失败 |
| 取消 | 客户端断开或调用 cancel | 会话引用 | 结束会话，停止交付；结果晚到只退休计划 | 已结束会话不再验证与起草 |
| 停止 | 进程结束或被要求停止 | 运行生命周期 | 所有打开流以错误结束；后续请求拒绝 | 停止是永久的，第二次无效 |
| 过期结果 | 收到旧 epoch、旧 token、未知 plan 或行不匹配 | `RoundResult` | 记录 `coordinator.result.dropped` 与原因 | 不改变会话；`SESSION_ENDED` 触发退休与释放 |

会话在协调器里只有三个显式状态；释放不是第四个状态，而是状态转移完成后由计划返回触发的表项删除：

```mermaid
stateDiagram-v2
    accTitle: 会话在协调器中的生命周期
    [*] --> 排队中
    排队中 --> 活跃: 认领
    活跃 --> 活跃: 提交一帧
    活跃 --> 已结束: 停止或取消
    已结束 --> [*]: 释放计划返回
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 排队中 | `Endpoint.check` 通过并 `admit` | 尚未占用尾节点的验证器；请求按到达顺序等待 | 取消会把它从队列删除 |
| 活跃 | 调度器在无在途计划时认领 | 预填充可多块在途；解码轮次单飞；只有活跃会被追加 token | 修改计划、提交结果、取消 |
| 已结束 | stop token、token 上限、取消或协调器停止 | 不再交付；不再起草；等没有在途行计划后发释放 | 丢弃晚到结果、退休计划、发释放 |

取消不会立即删掉会话。`awaiting_release` 只在 `state` 已结束、尚未发过释放、且没有任何在途计划引用该会话时才返回它；释放计划本身也走环，确认每个阶段都释放后，`SessionTable.retire` 才把表项移除。

```python
# node/engine/src/pluralis/engine/coordinator/scheduler.py
# 符号：Scheduler.next_plans
# 注释为讲解补充。
def next_plans(self, table: SessionTable, *, room: bool) -> list[Plan]:
    # 已有计划在途时，只允许同一 prompt 的下一块预填充，并且 prefill 发件箱有空位。
    if table.in_flight:
        return self._next_chunk(table) if room else []
    released = tuple(session.ref for session in table.awaiting_release())
    active = table.active()  # 没有活跃会话时，从队首认领一个
    rows: tuple[PlanRow, ...] = ()
    # 只释放的计划也走 decode 优先级，避免排在预填充后面。
    operation = Operation.DECODE
    if active is not None:
        row, operation = self._next_row(active)
        rows = (row,)
    if not rows and not released:
        return []
    return [self._issue(table, operation, rows, released)]
```

- 单飞是有意的：没有在途结果时，调度器才根据最新提交 token 决定下一行；否则它会扣住 decode，只让同一 prompt 的预填充继续流水。
- 预填充最多同时飞 `stages + 1` 块，但实际发出去还受 `room` 限制；发件箱满时由 `RoomSignal` 等下一帧离开，而不是阻塞协调器事件循环。
- 释放和正常行可以放在同一个计划里；`Plan.released_sessions` 在每阶段执行行之前处理，所以新会话的首帧不会读到旧会话的状态。

**设计与实践**

- 核心设计与不变量：一个协调器只有一个活跃会话；解码轮次同一会话只有一个计划在途；只有尾节点的验证结果可以推进提交；释放必须等到在途计划退休。
- 防住的故障：多轮并发解码把同一会话的序列交错；释放早于最后一帧到达；部分应用一个不完整结果；把采样参数暴露到环上。
- 可迁移实践：把需要逐 token 决策的状态机放在最后计算段，调度器只发身份与输入、输出由本地决定。适用条件是决策需要最新隐藏状态且链路昂贵；代价是尾节点资源集中、难以横向扩展；更简单的替代是单进程服务或中央调度。
- 最小契约：计划带 epoch、fence token、plan id 与行身份；结果逐行匹配后才可应用；会话结束与状态释放分离。边界测试：在计划在途时取消会话，随后让该计划返回；期望没有新 token 交付、结果被丢弃、计划先退休，下一次计划可以同时携带旧会话释放与新会话首帧，而新首帧执行前旧状态已释放。
- 源码事实与推断：`Endpoint` 的拒绝发生在流头 flush 之前，HTTP 层因此可以返回 4xx；200 之后只剩协调器停止这一类流内错误。API 不做 bearer key 校验，服务只监听 loopback，访问模型是“成员即有权”，这是成员网络的信任假设。

#### 组件：Rust 传输链路

`node/transport` 是唯一搬运字节的地方。它为每条有向链路维护两条单向流：decode 与 prefill 各一条；帧从池中借缓冲写入，接收方按累计帧序号授予信用，消费完才归还。发送端不能无限排队，接收端也不能无限占内存。

**它解决的不是“如何更快地发”，而是“在一条会丢包、会抖动的公网链路上，内存与顺序仍然有界”**。帧本身是长度前缀二进制，缓冲是租约对象，信用属于一次链路实例；重连后的旧缓冲、旧 ticket 不能在新实例里使用。

```mermaid
sequenceDiagram
    accTitle: 信用窗口如何约束发送与归还缓冲
    participant W as 阶段工作线程
    participant L as 发送端链路
    participant R as 后继阶段
    R->>L: 初始信用 解码16 预填充2
    W->>L: 提交解码帧
    L->>R: 写帧并占用信用
    R->>R: 复制到设备并消费
    R->>L: 累积信用加一
    L-->>W: 归还发送缓冲
```

接收端的信用是**累计帧上限**，不是每帧一次性的许可：重复或合并的授权无害，回退的授权是协议错误。`decode` 与 `prefill` 各有自己的缓冲池和信用窗口，所以一个大的预填充不会无声地占满解码的窗口。接收端把字节拷到设备后丢弃帧、归还信用；发送端写完后释放缓冲，让池子可以服务下一帧。

预填充字节在发送端排队时有额外上限（生产值 64 KiB），并且发送方的 egress 按有界切片写预填充，使解码帧不会排在一个巨大预填充帧后面。这个设计使“快路径优先”不依赖操作系统的公平调度。

| 用法 | 触发 | 输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 打开链路 | 邻居按清单地址拨号 | 密钥、地址、hello | 两条带优先级的流、初始信用 | 密钥不符、超时或协议错会关闭 |
| 发送 decode | 引擎有解码帧 | 帧 bytes、缓冲租约 | 写入流，占用一帧信用 | 无信用则等待；链路关闭则返回错误 |
| 发送 prefill | 引擎有预填充帧 | 帧 bytes、缓冲租约 | 在低优先级流中有界写入 | 队列或窗口满则阻塞上游 |
| 接收与消费 | ingress 收到帧 | 帧 bytes | 设备行数据；归还信用 | 超长前缀、错误 magic 会协议关闭 |
| 关闭与失联 | 进程停止或对端消失 | 停止信号、链路状态 | 排空已启动帧、关闭连接 | 丢失原因上报，阶段失败 |

```rust
// node/transport/crates/transport/src/config.rs
// 符号：TransportConfig、PRODUCTION
// 节选，省略其余字段；字段右侧的字符串是各值的出处。
pub const PRODUCTION: TransportConfig = TransportConfig {
    // 接收端在消费前最多接收的帧数；同时是发送端缓冲池的大小。
    decode_window: sourced(16, DECODE_WINDOW),
    // 预填充采用双缓冲：一个块被消费时，下一个块可以到达。
    prefill_window: sourced(2, PREFILL_WINDOW),
    // 解码帧上限；V4 Pro 在 K=5 时约 344 KB。
    decode_max_frame_bytes: sourced(DECODE_MAX_FRAME_BYTES, DECODE_MAX),
    // 预填充帧上限；128 位的 V4 Pro 块约 7.3 MB。
    prefill_max_frame_bytes: sourced(16 * MIB, PREFILL_MAX),
    // 低优先级可排在解码前的字节上限，限制解码帧的额外等待。
    prefill_queue_limit_bytes: sourced(64 * 1024, QUEUE_LIMIT),
    hello_timeout: sourced(Duration::from_secs(3), HELLO_TIMEOUT),
    // ... 其余链路与内存适配器设置同样只允许收窄
};
```

- 窗口值同时决定接收端的在途帧上限与发送端的池大小；生产值被视为上限，配置只能收窄，不能放宽。
- 帧上限有配套的帧边界检查：解码帧超过 2 MiB、预填充帧超过 16 MiB 会在分配前被拒绝；这避免对端用一个巨大的长度字段把内存打满。
- `CloseReason` 区分正常关闭、协议错误、对端关闭、I/O 错误与超时；上层据此判断是“旧帧丢弃”还是必须停掉整阶段。

**设计与实践**

- 核心设计与不变量：信用是接收方授予的累计帧上限，单调不回退；每个优先级有独立窗口与缓冲池；缓冲、帧、ticket 绑定链路实例。
- 防住的故障：慢消费者导致发送端无限排队；预填充把解码堵住；连接重建后旧缓冲被错误复用；伪造长度触发大分配。
- 可迁移实践：给跨进程流加上“接收方信用 + 有界缓冲池 + 优先级”三件套，并让阻塞沿上游传播。适用条件是生产者和消费者速度差大、内存必须可预测；代价是窗口参数与优先级策略要调；更简单的替代是每优先级一个有界 channel。
- 最小契约：累计授权、缓冲租约、窗口与池大小一致、关闭原因的稳定分类。边界测试：接收端在读完 16 个解码帧后停止读取，期望第 17 帧的发送阻塞，预填充最多再发 2 帧；恢复读取后，信用逐个归还，排队的解码帧应先于预填充获得发送机会。
- 设计推断：信用而不是速率限制，是为了让整个环自动匹配最慢的 stage；任何阶段停顿都会通过窗口传回前驱，而不需要全局拥塞控制协议。源码明确说明 QUIC 适配器已构建，但发布时还不在环上使用，原因是等 burst pacing 的测量结果。

**子系统 B 的设计与实践**

- 分工与共同保证：Stage 执行并拥有状态；尾节点做逐 token 决策并交付；Transport 只负责搬运和内存边界。三者共同保证“每个计划只被其唯一合法的会话、按行、按序执行一次”。
- 设计取舍：尾节点集中决策减少了跨环消息，却把显存与时延压在最末一台；有界窗口防住了内存爆炸，却让停顿沿环传播；固定优先级保护了解码，却需要发送端主动让路。
- 可迁移实践：把数据面切成计算、决策、搬运三类线程，用显式消息与信用耦合，而不是共享内存或回调。适用于跨机、长时延、内存不可失控；代价是所有权更复杂；更简单的替代是单线程事件循环。边界测试：让后继停顿 4 秒后恢复，在途帧不超过 16 个解码与 2 个预填充，恢复后不得重复提交；停滞超过 300 秒则失败。

### 子系统 C：证据面

证据面不参与调度，但它决定了别人能否相信结果、定位下一次失败。Lampas 的“证据”由三段组成：阶段在本地时钟上打戳；尾节点把戳与轮次结果写成一行 JSONL；进程把生命周期写成事件流。

#### 组件：分阶段计时与记录

每个 stage 在帧到达、worker 开始处理、结果离开时各打一个 32 位微秒戳；这些戳随帧头回到尾节点，进入轮次记录。由于每台机器只用自己的单调钟，**记录里没有任何两个不同 stage 的戳相减**；阶段驻留时间来自同一台机器的三个值。

```mermaid
flowchart TD
    accTitle: 一轮的证据如何从各阶段汇聚到记录
    A(["各阶段本地时钟"]):::entry --> B["到达 开始 离开"]:::core
    B --> C["帧头携带阶段戳"]:::store
    C --> D["尾节点回收结果"]:::core
    D --> E[("轮次记录")]:::store
    D --> F["事件文件"]:::store
    F --> G(["归因与排障"]):::ok
```

`stage_stamps` 按环序在帧头中增长，每个经过的阶段追加一个；尾节点返回的帧带着完整戳列。记录本身只保存计划身份、每行的位置/草稿/接受/提交计数、精确的验证与起草耗时，不保存 token ID 或请求文本。因此它能用于计算接受率与分解轮次，又不会把敏感文本写进磁盘。

```mermaid
sequenceDiagram
    accTitle: 轮次时间如何由局部区间重构
    participant H as 头阶段
    participant B as 中间阶段
    participant T as 尾节点
    H->>B: 帧 带到达与离开戳
    B->>T: 帧 追加本段戳
    T->>T: 验证 起草 写结果
    T-->>T: 结果带全部戳
    Note over H,T: 各段戳只同机相减 余量即传输时间
```

在轮次总时间中，阶段驻留是 `departure_us - arrival_us`；队列等待是 `started_us - arrival_us`；计算加发送是 `departure_us - started_us`。把总轮次时间减去所有阶段驻留以及尾节点自身的验证、起草耗时，剩下的就是跨链路传输与协议开销，不需要同步各台机器的时钟。

| 用法 | 入口 | 输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 阶段打戳 | `Engine._run` 与 `Tail.step` | 本机单调钟、帧 | 帧头追加一个 `StageStamp` | 不做跨时钟比较；32 位回绕按取模处理 |
| 写轮次记录 | `RoundRecorder.write` | `RoundResult`、协调器时间、应用计数 | 追加一行、flush | 关闭后再写会抛 `ValueError` |
| 帧摘要与 payload 记录 | `--frame-digests`、`--frame-payloads` | 帧字节 | 记录文件或目录 | payload 记录只允许 test ring 开启 |
| 事件流 | `Sink` 与 `open_sink` | 生命周期事件 | `events.jsonl` | 仅允许目录内事件；记录失败会影响启动 |

```python
# node/engine/src/pluralis/engine/coordinator/records.py
# 符号：RoundRecorder.write
# 节选：省略 RoundRow 的字段展开；注释为讲解补充。
def write(self, result: RoundResult, applied_counts, issued_us: int, completed_us: int) -> RoundRecord:
    plan = result.plan
    rows = tuple(
        RoundRow(
            session_id=row.session.session_id,
            session_epoch=row.session.session_epoch,
            start_position=row.start_position,
            position_count=row.position_count,
            draft_count=row.draft_count,
            accepted_count=row.accepted_count,
            committed_count=applied,
        )
        for row, applied in zip(result.rows, applied_counts, strict=True)
    )
    record = RoundRecord(
        version=ROUND_RECORD_VERSION,
        ring_epoch=plan.ring_epoch,
        fencing_token=plan.fencing_token,
        plan_id=plan.plan_id,
        operation=plan.operation,
        rows=rows,
        stage_stamps=result.stage_stamps,
        issued_us=issued_us,
        completed_us=completed_us,
        verify_us=result.verify_us,
        draft_us=result.draft_us,
    )
    self._file.write(encode_round_record(record))
    self._file.write(b"\n")
    # 写一行 flush 一次：进程崩溃不会丢掉已返回的行；断电仍可能丢最后几行。
    self._file.flush()
    return record
```

- `committed_count` 可以小于 `accepted_count + 1`，因为 stop token 或 `max_new_tokens` 会在协调器应用阶段截断；记录同时保留验证器看到的票数和最终交付数，避免把“验证了”误当成“发出了”。
- 记录以追加方式写，文件句柄由 recorder 持有到协调器停止；忘记 `close` 时，`weakref.finalize` 会在对象回收或进程退出时关闭文件。
- 摘要记录记录的是帧的 SHA-256 与长度，用于证明两跳之间字节保真；payload 记录会保存原始行，因此只在测试环上允许开启。

**设计与实践**

- 核心设计与不变量：只在同一时钟内做差；每阶段戳随帧传播；记录保留计划身份与计数，不保留 token 文本；轮次记录一行一次 flush。
- 防住的故障：时钟偏差被误算成网络时延；回滚失败被记成接受成功；日志泄露请求内容；进程崩溃丢掉最后一条已完成记录。
- 可迁移实践：多机观测用“本地单调钟 + 因果标识 + 分段驻留”重建关键路径，不让系统依赖时钟同步。适用条件是跨机调用、需要拆分每段时延；代价是 32 位微秒只能覆盖约 71.6 分钟，且需要明确的剩余项；更简单的替代是 NTP 对齐后直接相减。
- 最小契约：每段有本地区间，帧或请求有稳定 id，记录能区分“已计算、已接受、已交付”。边界测试：把 B 阶段时钟整体偏移 1 秒，A/B/C 各自的驻留与重构出的传输时间应保持不变；让帧跨越 32 位回绕边界，区间差值仍应按模正确。
- 设计推断：把证据面做成旁路，而不是让主路径等待日志落盘，是为了让推理的尾延迟不被磁盘抖动；flush 到页缓存而非 `fsync` 是崩溃一致性与延迟之间的折中。

**子系统 C 的设计与实践**

- 分工与共同保证：阶段负责打戳，尾节点负责归并，recorder 负责持久化，事件流负责生命周期。四者共同保证一个轮次可以从结果反推每段耗时，且不污染主路径。
- 设计取舍：局部时钟避免同步成本，却把重构逻辑放在分析端；不保存 token 保护了隐私，却让记录无法单独用于回放文本——需要回放时要用测试环的 payload 记录。
- 可迁移实践：把证据流设计成旁路、追加、不可变，主路径只写计数与指针。适用条件是线上服务需要事后拆解；代价是目录与轮转策略；更简单的替代是只打一条总耗时日志。边界测试：子进程写入一轮记录后退出，该行仍应在文件中（仓库的 `DURABLE-1` 测试）；在 `close` 后调用 `write` 必须抛错。

### 接口与实现：端口、适配器与导入律

角色之间不直接导入具体的模型、GPU backend 或传输实现，而是通过 `ports.py` 的 Protocol 和 `contracts` 的值类型协作。组合根是唯一知道“这个进程用哪个插件、哪个 backend、哪个 transport”的地方；这把模型差异与调度逻辑分开，也让 CPU 环可以替换整套后端而不改协议。

```mermaid
classDiagram
    accTitle: 端口与适配器的依赖方向
    class ModelPlugin {
        <<interface>>
        +spec()
        +check_partition()
        +load_stage()
        +load_drafter()
    }
    class StageModelPort {
        <<interface>>
        +new_state()
        +run()
        +prefill()
    }
    class DrafterPort {
        <<interface>>
        +window
        +draft()
        +commit()
    }
    class ExecutionBackendPort {
        <<interface>>
        +priority()
        +read_rows()
        +write_rows()
    }
    class Engine
    class Stage
    class Tail
    class CoordinatorRole
    ModelPlugin ..> StageModelPort
    ModelPlugin ..> DrafterPort
    ModelPlugin ..> ExecutionBackendPort
    Engine *-- Stage
    Engine *-- Tail
    Stage ..> ExecutionBackendPort
    Tail ..> DrafterPort
    CoordinatorRole ..> Engine : ExecutorPort
```

图中的 `<<interface>>` 是 Python `typing.Protocol`，不是继承；`ModelPlugin` 返回 `StageModelPort` 与 `DrafterPort`。`CoordinatorRole ..> Engine : ExecutorPort` 表示依赖，箭头指向被依赖的 `Engine`。

`StatePool` 由 `Stage` 持有并暴露给 worker，负责释放与栅栏读取；`Engine *-- Stage` 与 `Engine *-- Tail` 表示字段持有。这些关系靠组合根与导入律保证，不是运行时类型检查。

| 约束 | 保证方式 | 违反后的表现 | 依据 |
| --- | --- | --- | --- |
| 角色不得导入具体插件或 backend | import-linter 的 forbidden 合同 | CI 的架构检查失败 | `.importlinter` |
| coordinator 只能经 `ExecutorPort` 访问环 | import-linter + 协议类型 | 架构检查失败；静态类型检查报错 | `.importlinter`、`ports.py` |
| 端口方法形状 | `typing.Protocol` 与 pyright | 类型检查失败；运行时不会自动校验 | `ports.py` |
| 帧、计划、清单的字段与数值范围 | msgspec 与 Rust 双实现 | 具名 `ContractError`，在边界处拒绝 | `pluralis.contracts` |
| 计划会话唯一、token 数一致 | `check_plan` 运行时检查 | `duplicate_session`、`row_token_count_mismatch` | `plan.py` |
| 协调器必须在尾节点 | 模型插件的 `check_partition` | 启动被拒绝，环不打开 | `plugins/*/plugin.py` |
| 引擎构建与清单匹配 | 组合根启动时比较 `engine_build` | `engine_build_mismatch`，阶段退出 | `composition_root.py` |

```python
# node/engine/src/pluralis/engine/ports.py
# 符号：ModelPlugin
# 节选：省略 docstring 与其余方法；注释为讲解补充。
class ModelPlugin(Protocol):
    """模型给引擎的全部能力：架构、可服务的分区、每段的层与 drafter。"""
    def spec(self, model_id: str) -> ArchitectureSpec: ...
    def check_partition(self, manifest: EpochManifest) -> None: ...
    def load_stage(self, manifest: EpochManifest, stage_index: int, backend: ExecutionBackendPort) -> StageModelPort: ...
    def load_drafter(self, manifest: EpochManifest, backend: ExecutionBackendPort) -> DrafterPort: ...
```

- 这些约束分两层：`Protocol` 与 pyright 只保证静态形状，运行时靠组合根传参与测试；导入方向、组合根唯一性则由 import-linter 在 CI 中强制。
- 这让“增加一个模型”主要变成增加一个插件包与少量协议实现，而不是改 `Engine` 或 `Transport`；`Qwen3.5` 与 `DeepSeek V4` 共用同一个调度器和帧编解码器。

**设计与实践**

- 核心设计：端口与适配器 + 单一组合根；可变的模型与硬件被固定在端口后面，编排只依赖协议。可迁移实践：在容易变化的外部依赖处建立端口，并用导入律把架构决定变成 CI 检查。适用条件是团队并行开发或需要 CPU/GPU/多模型替换；代价是多一层接口和组装代码；更简单的替代是小项目直接依赖具体类。
- 最小契约：端口只有少量动词、参数为值类型、组合根唯一、角色包不得反向导入适配器。边界测试：在 `engine/coordinator` 加 `from pluralis.engine.plugins import ...`，期望 import-linter 的 forbidden 合同失败；其余测试仍通过，证明这是架构门禁。

## 核心运行链路

下面的例子沿用前面的场景：3 个 stage 的环（与放置章节的 3 卡示例一致），提示词 1,024 token，K=5。时序图区分了同步返回（`-->>`）、跨环的异步交接与状态提交点；每一段的责任方在文字或表中指出。未在源码中实现的分支会明确标注为缺口。

### 场景一：启动、清单与放行

```mermaid
sequenceDiagram
  accTitle: 阶段如何先全部就绪再开链
  participant N0 as "阶段进程"
  participant N1 as "启动器"
  participant N2 as "go.json"
  participant N3 as "后继链路"
  N0 ->> N1 : 加载预热与捕图后 ready
  N1 ->> N0 : 收集 ready 下发清单
  N1 ->> N2 : 全部 ready 后写入
  N2 ->> N0 : 作为开链信号
  N0 ->> N3 : 打开后继链路
```

阶段进程启动后先加载自己的层与权重，预热首个槽位并捕获需要的图，然后才报告 ready。启动器收集所有 ready 的地址，拼出清单并下发给各阶段；最后写入 `go.json`，让每个阶段开始打开后继链路。**所有阶段先准备好，再一起开链**，这是为了避免先启动的阶段把 30 s 的链路打开等待耗在邻居加载权重上。

```mermaid
sequenceDiagram
    accTitle: 启动时谁在等谁
    box 操作者机器
        participant K as 操作者
        participant L as 启动器
    end
    participant S as 阶段进程
    participant T as 协调角色
    K->>L: 触发一次运行
    L->>S: 启动并等待放行
    S-->>L: 就绪与地址
    L->>S: 下发清单
    L->>S: 写 go.json
    S->>S: 打开后继链路
    Note over S,T: 尾节点放行后启动协调角色
```

这里的两个“等待”性质不同：`ready` 是显式的同步返回；`go` 是阶段对记录目录的轮询，超时、版本不符或 epoch 不符都会让阶段以具名错误退出。清单写入与 `go.json` 写入都在启动器侧完成，阶段不自行选邻居。

`write_go` 用临时文件加 rename，保证阶段不会读到半个 JSON。清单是 epoch 的成员表，版本不符或协调阶段不在模型插件允许的位置，组合根会在加载层之前拒绝启动；这让“错误的环”在建立任何链接前就被识别。

| 失败点 | 谁负责 | 可观察结果 |
| --- | --- | --- |
| 启动器到某个箱的 SSH 不通 | 启动器 | 启动步骤失败，未入环的箱被释放 |
| 阶段加载权重或捕获图失败 | 阶段进程 | `engine.process.failed`，退出码非 0 |
| 邻居密钥不符或链路打不开 | 阶段进程 | `key_refused`、`wrong_key` 等具名结束原因 |
| 未在等待时间内收到 go | 阶段进程 | `go_timeout`，不打开后继链路 |

```python
# node/engine/src/pluralis/engine/control.py
# 符号：write_go
# 注释为讲解补充。
def write_go(record_dir: Path, ring_epoch: int) -> Path:
    path = record_dir / GO_FILE
    partial = path.with_name(GO_FILE + _PARTIAL)
    # 先写临时文件再 rename，阶段只会看到完整的 go 记录。
    partial.write_bytes(msgspec.json.encode(Go(version=CONTROL_VERSION, ring_epoch=ring_epoch)))
    partial.replace(path)
    return path
```

### 场景二：预填充块流水

协调器把提示词切成 `prefill_chunk_positions` 块（DeepSeek V4 的配置是 32 位），在解码开始前把多块推入环。块 0 在头阶段计算时，块 1 可以被发出并传输；只有最后一个 prompt 块会让尾节点读最后一行 logits、抽取首个 token 并起草下一块。**首个 token 不需要额外的一圈**。

```mermaid
sequenceDiagram
    accTitle: 预填充块如何在环上流水
    box 操作者机器
        participant C as 客户端
        participant A as HTTP 入口
    end
    box 环上节点
        participant R as 协调器
        participant H as 头阶段
        participant B as 中间阶段
        participant T as 尾节点
    end
    C->>A: POST 提示词
    A->>R: 校验并入队
    R->>H: 计划 块0
    R->>H: 计划 块1
    H->>B: 激活 块0
    B->>T: 激活 块0
    H->>B: 激活 块1
    B->>T: 激活 块1
    T-->>R: 结果 块0 无令牌
    T-->>R: 结果 末块 首令牌
    R->>A: 交付首令牌
    A-->>C: SSE 首令牌
```

协调器并不是每块都等上一个结果：只要在途计划全是同一 prompt 的预填充块、数量小于 `stages + 1`、且 prefill 发件箱还有空位，它就可以继续发下一块。各阶段按链路顺序执行，所以块的到达顺序与发出顺序一致；状态池的 `POSITION_GAP` 会拒绝任何跳块的计划。

| 块的类型 | 尾节点读取的 logits | 返回的 `RowResult` | 协调器动作 | 客户端可见 |
| --- | --- | --- | --- | --- |
| 非末块 | 不读 | 空 committed 与 next_drafts | 推进 `prefilled`；不发令牌 | 无 |
| 末块 | 最后一行 | 首 token 与下一块草稿 | 追加提交、交付、启动 decode | SSE 收到首 token |
| 乱序块 | — | 触发 `PromptOrderError` | 协调器以失败结束 | 流以错误结束 |

```python
# node/engine/src/pluralis/engine/stage/tail.py
# 符号：Tail._row
# 节选：只保留 prompt 末块与 decode 行的验证入口；注释为讲解补充。
end = row.start_position + row.position_count
if operation is Operation.PREFILL and end < held.policy.prompt_length:
    # 非末块只写 drafter 需要的 tap，不读 logits、不抽 token。
    self._write_taps(held, row, taps, durations)
    return nothing
if operation is Operation.PREFILL:
    # prompt 末块：首 token 是锚在末位、没有草稿的一轮 bonus；之后才起草首块。
    verdict, written = held.verifier.verify(held.policy, end - 1, logits[-1:], ()), taps
else:
    verdict = held.verifier.verify(held.policy, row.start_position, logits, drafts)
    written = taps[: verdict.accepted_count + 1]
```

### 场景三：一轮解码

解码轮只有一行 `[x_n, d1…dK]`：`x_n` 是最新提交 token，其余是上一轮草稿。头阶段发 1+K 行激活，每个阶段都从 `n` 重写状态。

```mermaid
sequenceDiagram
    accTitle: 一轮解码的提交点在哪里
    participant R as 协调器
    participant H as 头阶段
    participant B as 中间阶段
    participant T as 尾节点
    participant A as HTTP 入口
    participant C as 客户端
    R->>H: 计划 当前令牌与草稿
    H->>B: 激活 1+K 行
    B->>T: 激活 1+K 行
    T->>T: 验证 保留 a 个 并抽补位
    T->>T: 写回 taps 并起草
    T-->>R: 提交 a+1 令牌 与下一块草稿
    R->>R: 按停止规则裁剪并应用
    R->>A: 增量令牌
    A-->>C: SSE 增量
    R->>H: 下一轮 从 n+a+1 起
```

状态提交点分成三处：尾节点的 `Verdict` 决定本轮哪些 token 被提交；协调器的 `_apply` 把应用后的 token 写进 `session.committed` 并推给 delivery；HTTP 层把增量编码成 SSE。任何一个提交点之后的结果都不能被“重试”回退，下一轮只从新的 anchor 开始覆盖旧槽位。

| 提交点 | 写入者 | 状态变化 | 可观察结果 |
| --- | --- | --- | --- |
| 尾节点验证 | `Tail._row` / `Verifier` | 得到 `accepted_count` 与 `tokens` | `RoundResult` 中的 committed |
| 写回 drafter | `Tail._advance` | 只写保留位置的 taps 与 token | 下一块草稿由最新提交 token 决定 |
| 协调器应用 | `CoordinatorRole._apply` | `session.committed`、`next_drafts`、delivery | SSE 增量与轮次记录 |
| 客户端接收 | HTTP 流 | 无服务端状态 | 用户看见新文本 |

```python
# node/engine/src/pluralis/engine/coordinator/scheduler.py
# 符号：Scheduler._next_row 的 decode 分支
# 注释为讲解补充。
tokens = (session.committed[-1], *session.next_drafts)
row = PlanRow(
    session_id=ref.session_id,
    session_epoch=ref.session_epoch,
    start_position=session.anchor,
    position_count=len(tokens),
    tap_count=tap_count(session.policy, Operation.DECODE, session.anchor, len(tokens), self._tap_window),
    token_ids=tokens,
)
return row, Operation.DECODE
```

### 场景四：取消与晚到结果

```mermaid
sequenceDiagram
  accTitle: 取消后如何安全释放会话
  participant N0 as "HTTP 层"
  participant N1 as "协调器"
  participant N2 as "会话"
  participant N3 as "旧计划"
  participant N4 as "_stale"
  participant N5 as "调度器"
  participant N6 as "仅释放计划"
  N0 ->> N1 : 客户端断开时调用 cancel
  N1 ->> N2 : 立刻结束并保留表项
  N3 ->> N4 : 旧计划结果返回
  N4 ->> N2 : 发现会话已结束
  N4 ->> N3 : 先退休旧计划
  N4 ->> N5 : 无在途计划时通知
  N5 ->> N6 : 发出仅释放计划
```

取消发生在一个计划已经发出、结果还没回来的时候。HTTP 层收到客户端断开后调用 `cancel`；协调器立刻结束会话，但不会立刻删表项，也不会把释放塞进还带着旧行的计划。等旧计划的结果回来后，`_stale` 发现会话已结束，先退休计划，再让调度器在无在途计划时发出仅释放计划。

```mermaid
sequenceDiagram
    accTitle: 客户端取消后晚到结果如何处理
    box 操作者机器
        participant C as 客户端
        participant A as HTTP 入口
    end
    participant R as 协调器
    participant T as 尾节点
    C--xA: 断开连接
    A->>R: cancel 会话
    R->>R: 标记会话已结束
    T-->>R: 结果 属于旧计划
    R->>R: 身份匹配 但会话已结束
    R->>R: 丢弃结果 并退休计划
    R->>T: 仅释放计划
```

“已结束”与“已释放”是两件事：前者阻止任何新的提交与起草，后者才把各阶段的状态交给后续会话。源码里的 `awaiting_release` 是这两者之间的闸门；它既检查 `release_sent`，也检查在途计划里是否还有该会话的行。

| 参与者 | 取消时的责任 | 何时算完成 |
| --- | --- | --- |
| HTTP 层 | 检测断开，取消会话；不再写 SSE | 响应流结束 |
| 协调器 | 阻止应用该会话的新结果；安排释放 | 释放计划被退休 |
| 尾节点 | 对已结束会话返回空结果；不验证不起草 | 收到释放并释放 drafter 状态 |
| 各 stage | 在释放计划的行执行前释放状态 | 回传释放结果 |

```python
# node/engine/src/pluralis/engine/coordinator/session.py
# 符号：SessionTable.awaiting_release
# 注释为讲解补充。
def awaiting_release(self) -> tuple[Session, ...]:
    # 有任何在途计划引用该会话时，本轮还不能释放它的状态。
    flying = {row.session_id for plan in self._in_flight.values() for row in plan.rows}
    return tuple(
        session
        for session in self._sessions.values()
        if session.state is SessionState.ENDED
        and not session.release_sent
        and session.ref.session_id not in flying
    )
```

### 场景五：链路失速与失败边界

环内没有自动愈合。链路关闭或写失败会让该阶段进程以具名原因退出；协调器等不到结果时，最老计划会触发 stalled 并在 300 秒后失败。**恢复粒度是整个 run。**

```mermaid
sequenceDiagram
    accTitle: 链路丢失或失速时谁结束运行
    participant H as 头阶段
    participant B as 中间阶段
    participant R as 协调器
    participant C as 客户端
    H->>B: 激活帧
    B--xB: 链路关闭 或写入失败
    Note over B: 阶段进程失败并退出
    R->>R: 最老计划超30秒记失速
    R->>R: 最老计划超300秒失败
    R-->>C: 流以错误事件结束
    R->>R: 之后请求被拒并停止
```

`RESULT_DEADLINE_S = 300` 与 `STALL_NOTICE_S = 30` 是同一枚硬币的两面：前者是失败判定，后者是提前可见的告警。源码注释解释了 300 秒的取舍：链路在丢包时可能降到几 Mbit/s 但仍持续交付，过早放弃会损失已经投入的 35–120 美元与整次运行；真正失联时，在 V4 Pro 环上把等待从 30 秒放到 300 秒最多多花约 1.8 美元。

| 症状 | 检测者 | 结果 | 是否自动恢复 |
| --- | --- | --- | --- |
| 某阶段链路 reset、TLS 校验失败或写超时 | 该阶段线程 | 阶段失败；记录 lost 原因 | 否，run 失败 |
| 链路仍在但吞吐骤降 | 协调器 | 30 s 后 `engine.ring.stalled`；恢复则 `resumed` | 若在 300 s 内恢复则继续 |
| 最老在途计划超过 300 s | 协调器 | 角色抛超时，进程结束；流报错 | 否 |
| 协调器已停止后到达的新请求 | HTTP 层 | 拒绝为 `coordinator_stopped` | 否 |
| 旧协调器或旧 epoch 的帧 | 阶段栅栏 | 丢弃并计数 | 是，属于协议内恢复 |

```python
# node/engine/src/pluralis/engine/coordinator/role.py
# 符号：CoordinatorRole._deadline
# 注释为讲解补充。
def _deadline(self) -> float | None:
    # 最老在途计划发出后 300 秒仍未回，就认为环已经失速。
    return min(self._issued_at.values()) + RESULT_DEADLINE_S.value if self._issued_at else None
```

**材料边界。** 仓库把自动 heal、跨进程的 `ExecutorPort`、带 lease 的成员来源列为后续工作；当前运行路径是操作者提供清单。

更高的 fencing token 已在阶段端可用，但调度器仍发送常量 1，重启协调器取得更高 token 的路径尚未实现；依据是 `engine.py`、`scheduler.py`、`ports.py` 的 “Left out” 说明。

## 关键机制与设计取舍

四个机制分别对应四类边界：位置与状态、身份与顺序、内存与优先级、随机性与正确性。下面的“源码事实”与“设计推断”分开标注；推断不是作者原意，只是从代码结构得到的可迁移解释。

### 机制：原地重写代替回滚

读图目标：看清一个被拒绝的草稿如何变成下一轮的起点，以及状态池为什么不需要恢复日志。

```mermaid
sequenceDiagram
    accTitle: 草稿被拒后下一轮如何覆盖旧槽位
    participant C as 协调器
    participant S as 环上各阶段
    participant T as 尾节点
    C->>S: 计划 从 n 起 共 K+1 行
    S->>T: 激活与阶段戳
    T->>T: 验证 保留 a 个 并抽补位
    T-->>C: 提交 a+1 令牌
    C->>S: 下一计划 从 n+a+1 起
    Note over S: 从起点重写状态 更早槽位不复原
```

被拒绝后没有 undo log，也没有 KV 张量拷贝。下一轮的计划把 `start_position` 设为 `n + a + 1`，每个阶段从该位置重写自己的状态，更早的槽位不再被读取。**回退的成本被降为“改一个起点字段”**；被拒绝草稿写入的槽位会在下一轮被覆盖，而不是先清空。

状态池为每个会话跟踪 `end`、`frontier`（写过的最大位置）与 `floor`（最早可重开的起点）。环形状态按 `floor = frontier - (K + 1)` 计算，递归状态更保守。

| 条件 | 池的判定 | 后果 |
| --- | --- | --- |
| `start_position > end` | `position_gap` | 计划被拒，阶段关闭链路并停 |
| `start_position < floor` | `rewind_too_deep` | 同上，说明上游越过备用槽 |
| `floor ≤ start_position ≤ end` | 接受 | 重写；更新 `end`、`frontier`、`floor` |
| 新会话 `start_position ≠ 0` | 栅栏先拒为 `unknown_session` | 不存在可重写的状态 |

```python
# node/engine/src/pluralis/engine/state/pool.py
# 符号：StatePool.acquire 的后半段与 _fault
# 节选：省略新会话创建；类初始化中 self._spare = draft_length + 1。
held.end = start_position + position_count
held.frontier = max(held.frontier, held.end)
if not self._recurrent:
    # 环形状态按位置保留槽位：下一次起点最早只能到 frontier 前 K+1 个位置。
    held.floor = held.frontier - self._spare
elif prefill:
    # 递归状态在 prompt 后只保留块尾的状态。
    held.floor = held.end
else:
    # decode 行后保留最后 K+1 个位置的状态，下一行不能从行首或更早重开。
    held.floor = max(start_position + 1, held.end - self._draft_length)
...
def _fault(self, session_id: str, start_position: int, holding: Set[str]) -> StateFault | None:
    held = self._held.get(session_id)
    if held is None or session_id not in holding:
        return StateFault.SESSION_LIMIT if len(holding) >= self._max_sessions else None
    if start_position > held.end:
        return StateFault.POSITION_GAP
    if start_position < held.floor:
        return StateFault.REWIND_TOO_DEEP
    return None
```

- `floor` 从 `frontier` 而不是 `end` 计算，是这段代码最容易被忽略的不变量：只从 `end` 算会让多轮浅回退逐步向历史槽位渗透。
- 尾部 drafter 也不需要回滚：`commit` 只接受从“第一个未提交位置”开始的写入，拒绝后的下一个提交从保留前缀的末尾继续；随机抽取由地址决定，不依赖生成器状态。
- 源码注释把相关边界交给 `QROLLBACK-1`、`QREWIND-1` 等测试：在每个草稿索引拒绝、prompt 分块、以及递归状态模型上检查行与状态。

| 源码事实 | 设计推断 |
| --- | --- |
| `_spare = draft_length + 1`；环形状态保留 K+1 个位置；接受或拒绝后都无额外消息、无拷贝 | 用固定显存冗余换掉了恢复复杂度；K 越大，备用槽的显存成本越高 |
| `sampling/address.py` 的抽取是 seed、position、branch、role 的纯函数 | 因为随机性无状态，回退不需要恢复 RNG；这让“拒绝-重写”可以独立于采样器实现 |
| 递归状态模型的 floor 更严格 | 该机制不是“任意状态都适用”的通用回滚；接入新模型前必须先给出它的槽位契约 |
| 测试明确覆盖 replay 与不同草稿拒绝位置 | 正确性不靠“模型会接受大部分草稿”的统计假设，而靠可重复构造的边界 |

**设计取舍。** K+1 个备用槽用固定显存换取拒绝时零恢复开销，前提是状态可按位置重写。

| 保留的假设 | 不成立时 | 现状 |
| --- | --- | --- |
| 每段状态可按位置重写 | 需要日志、快照或整段重算 | DeepSeek V4 与 Qwen3.5 各自给出槽位规则 |
| 会话独占整段环上状态 | 才值得引入 PagedAttention 式的分页共享与抢占 | 前缀共享与抢占在源码中列为未实现 |

### 机制：计划身份与单飞

读图目标：看清一个过期计划如何在阶段和协调器两侧同时被挡住，以及释放为什么必须等到在途计划退休。

```mermaid
sequenceDiagram
    accTitle: 过期计划如何在阶段和协调器两侧被挡住
    participant C as 协调器
    participant S as 阶段
    participant T as 尾节点
    C->>S: 计划 带身份与令牌
    S->>S: 栅栏比较最高 token
    alt token 过旧
        Note over S: 丢弃帧 不改变状态
    else token 可接受
        S->>T: 激活与阶段戳
        T-->>C: 结果 plan 行与令牌
        C->>C: 核对在途计划
        alt 身份匹配
            C->>C: 应用并推进
        else 不匹配
            C->>C: 丢弃结果
        end
    end
```

一个计划用 `(ring_epoch, fencing_token, plan_id)` 标识，行再带 `session_id` 与 `session_epoch`。阶段只记住自己见过的最高 `fencing_token`；协调器只接受在途计划中的身份，并要求返回的行与会话 epoch 逐项匹配。这两侧都拒绝，保证了一个旧协调器不能靠重发一个看似合法的计划改写状态，一个旧结果也不能只应用一半。

单飞让身份检查变得简单：同一个会话在同一时间最多只有一个解码计划，所以“收到结果时该会话的新 anchor 在哪里”没有歧义。预填充是唯一允许多计划在途的情况，但协调器把范围限制在同一个 prompt 的块，且按位置顺序发出；这样身份匹配仍只需比较行列表，而不用做行级合并。

| 丢弃位置 | 原因 | 表现 | 是否改变状态 |
| --- | --- | --- | --- |
| 阶段 | `ring_epoch` 不符 | `stage.frame.fenced` | 否 |
| 阶段 | `fencing_token` 低于最高值 | 同上 | 否 |
| 阶段 | 会话已持有另一个 epoch | 同上 | 否 |
| 阶段 | 未知会话且起点非 0 | 同上 | 否 |
| 协调器 | epoch、token、plan 不匹配 | `coordinator.result.dropped` | 否 |
| 协调器 | 行与会话列表不匹配 | 同上 | 否 |
| 协调器 | 会话已结束 | 先退休计划再调度释放 | 仅移除在途记录 |

```python
# node/engine/src/pluralis/engine/stage/fence.py
# 符号：Fence.check
# 节选：省略 docstring；注释为讲解补充。
def check(self, plan: Plan, pool: StatePool) -> Admit | Drop:
    if plan.ring_epoch != self._ring_epoch:
        return Drop(reason=FenceReason.RING_EPOCH)
    if plan.fencing_token < self._highest_token:
        return Drop(reason=FenceReason.FENCING_TOKEN)
    # 更高的 token 表示更新的协调器存在，即使下面的行会被丢弃也要记住它。
    self._highest_token = plan.fencing_token
    for row in plan.rows:
        held = pool.held_epoch(row.session_id)
        if held is None and row.start_position != 0:
            return Drop(reason=FenceReason.UNKNOWN_SESSION)
        if held is not None and held != row.session_epoch:
            return Drop(reason=FenceReason.SESSION_EPOCH)
    for session in plan.released_sessions:
        held = pool.held_epoch(session.session_id)
        if held is not None and held != session.session_epoch:
            return Drop(reason=FenceReason.SESSION_EPOCH)
    return Admit()
```

```python
# node/engine/src/pluralis/engine/coordinator/role.py
# 符号：CoordinatorRole._stale
# 注释为讲解补充。
def _stale(self, result: RoundResult) -> DropReason | None:
    plan = result.plan
    if plan.ring_epoch != self._scheduler.ring_epoch:
        return DropReason.RING_EPOCH
    if plan.fencing_token != self._scheduler.fencing_token:
        return DropReason.FENCING_TOKEN
    sent = self._table.in_flight.get(plan.plan_id)
    if sent is None:
        return DropReason.UNKNOWN_PLAN
    sessions = [(row.session_id, row.session_epoch) for row in sent.rows]
    if [(row.session.session_id, row.session.session_epoch) for row in result.rows] != sessions:
        return DropReason.ROW_MISMATCH
    live = (self._table.session(row.session.session_id).state is SessionState.ACTIVE for row in result.rows)
    return None if all(live) else DropReason.SESSION_ENDED
```

| 源码事实 | 设计推断 |
| --- | --- |
| `Fence` 支持更高的 token；当前调度器发送 `FENCING_TOKEN = 1` | 现在真正生效的是 epoch、会话 epoch 与 plan id；更高 token 是为协调器重启/接管预留的协议能力 |
| 协调器在 `SESSION_ENDED` 时独立处理“退休并调度” | 取消是正常控制流，不应让旧结果阻塞后续会话 |
| `SessionTable.awaiting_release` 同时看状态、释放标记与在途行 | 状态释放是跨组件事务，不能仅凭协调器本地状态删除 |
| `Plan` 文档提到 `finished_req_ids` 的对应关系 | 释放随正常计划走，避免额外的控制消息；空计划必须用 decode 优先级 |

**设计取舍。** 身份检查放在每个帧上，增加了每个帧都要携带的元数据，但换来了“任意一跳都可以丢弃坏帧”的局部可判定性。单飞减少了并发调度的能力，换来确定性的 anchor 和更简单的恢复；当未来支持多会话或多协调器时，当前的行级身份校验需要扩展为多会话或每行独立的合并规则，这一步源码明确没有实现。

### 机制：双优先级信用与背压

读图目标：看清一条链路为什么不会无限占内存，以及当一个阶段停顿时，压力如何沿环反向传递。

```mermaid
flowchart TD
    accTitle: 双优先级如何共享一条链路
    A(["提交帧"]):::entry --> B{"操作类型"}:::core
    B -->|解码| C["解码队列"]:::core
    B -->|预填充| D["预填充队列"]:::warn
    C --> E{"信用足够"}:::core
    D --> E
    E -->|是| F["写入发送缓冲"]:::ok
    E -->|否| G["等待授权"]:::warn
```

每个优先级都有自己的信用窗口、发送缓冲池与发件箱。`decode_window = 16` 按“环至少容纳与阶段数相当的并发会话”取整（11 阶段约 13–14 个），`prefill_window = 2` 的依据是“一个块被消费时下一个块可以到达”。这两组数字不是为了追求带宽，而是为了让内存上限可预测：发送缓冲池与接收窗口同尺寸，发送端不可能持有超过窗口的帧。

信用是**累计帧上限**，不是速率：接收端说“第 n 帧之前都可以发”，发送端用 `limit - sent` 计算可用额度。授权可以重复、合并，不能回退；回退就是协议错误。发送端在“没有信用”与“没有缓冲”时都会等；这个等待会向上游传播，形成自然的背压。

```rust
// node/transport/crates/transport/src/outbound.rs
// 符号：Credit、Credit.available
// 注释为讲解补充；字段是原文的直译。
pub struct Credit {
    pub limit: u64,         // 接收方最新的累计帧上限
    pub sent: u64,          // 已经启动发送的帧数
    pub queued: usize,      // 已提交、等待信用或等待发送拥有者的帧数
    pub buffers_out: usize, // 已借出的发送缓冲数，含获取、排队与正在写
}
impl Credit {
    /// 在接收方再次授权前，发送端还可以启动多少帧。
    pub const fn available(&self) -> u64 {
        self.limit.saturating_sub(self.sent)
    }
}
```

```mermaid
flowchart TD
    accTitle: 消费停滞如何沿环反向施加背压
    A(["后继暂不读取"]):::warn --> B["信用不再增长"]:::warn
    B --> C["发送窗口用尽"]:::warn
    C --> D["发送线程等待"]:::warn
    D --> E["本阶段发件箱填满"]:::core
    E --> F["工作线程停止取帧"]:::core
    F --> G(["前驱信用同样停滞"]):::danger
```

当接收端不消费时，信用不会增长，发送端的缓冲池先耗尽；发件箱再有界地挡住 worker；worker 不再取下一帧，接收端的信用也不再被归还。这个链条没有超时恢复，只有链路关闭或协调器的 300 秒失败判定来终止它。这是有意设计：对端慢时，系统应该减速而不是把内存堆到失控。

| 队列或窗口 | 生产值 | 约束对象 | 解决的问题 |
| --- | --- | --- | --- |
| decode 信用窗口 | 16 帧 | 每个解码帧 | 为多会话预留；当前单活跃会话时仍留余量 |
| prefill 信用窗口 | 2 帧 | 每个预填充帧 | 预填充双缓冲 |
| decode 单帧上限 | 2 MiB | 帧前缀与帧体 | 覆盖 V4 Pro K=5 的约 344 KB 解码帧 |
| prefill 单帧上限 | 16 MiB | 帧前缀与帧体 | 覆盖 128 位 V4 Pro 预填充块 |
| prefill 排队字节 | 64 KiB | 低优先级在发送端排队 | 限制解码帧被大预填充挡住的时间 |
| 发件箱 | 2 帧 / 优先级 | worker 到 egress | 让 egress 始终有帧可写，同时不堆积 |

| 源码事实 | 设计推断 |
| --- | --- |
| 信用窗口同时是发送端缓冲池大小；窗口只能收窄 | 以接收端内存预算反推整个链路的在途量，避免端到端拥塞控制 |
| 两个优先级各有流与发件箱；预填充有界切片 | 优先级不是“更快调度”，而是“更小的队头阻塞”；预填充不能完全饿死 decode |
| prefill 在发送端有 64 KiB 排队上限 | 慢的预填充不会无界占用内存，代价是它会更快反压到上游 |
| 论文/博客中的 E[C] 与 TTFT 取决于窗口与优先级 | 只看平均带宽会误判尾延迟；需要同时观察每跳送达与排队 |

**设计取舍。** 信用流控以“接收方授予的帧数”替代了“发送方速率估计”，在异构公网中更稳，但调参依赖帧大小与 RTT；窗口太大会让内存预算失去意义，太小会让高 RTT 链路吞吐不足。生产值同时是校验上限；传输测试只能收窄来测背压，运行配置不能放大。这是把“可调参数”限制在可验证范围内的做法。

### 机制：无损投机验证与无状态抽取

读图目标：看清一个草稿为什么能既提高每轮提交数，又保持目标模型的输出分布。

```mermaid
flowchart TD
    accTitle: 草稿如何被逐个验证并产出补位令牌
    A(["锚点与草稿"]):::entry --> B["目标一次前向"]:::core
    B --> C{"判定当前草稿"}:::warn
    C -->|接受| D{"还有草稿"}:::warn
    D -->|有| C
    C -->|拒绝| F["从残差分布抽取"]:::danger
    D -->|无| E["从最后一行抽 bonus"]:::ok
    F --> G(["提交 a+1 个令牌"]):::ok
    E --> G
```

验证以目标模型的行 `p` 与草稿分布 `q` 做拒绝采样：草稿 `d` 以 `min(1, p(d)/q(d))` 的概率被接受；第一个拒绝处停止，从归一化残差 `max(p-q, 0)` 抽一个补位 token；如果全部草稿都被接受，再从最后一行 `p_K` 抽一个 bonus。无论哪种情况，本轮都会包含至少一个从目标分布抽出的新 token：残差或 bonus。

实现按草稿顺序逐个判定，而不是把每个位置独立判定后再截断。这个顺序对保持分布很重要：**是否接受某个草稿只能由它的位置、已接受前缀和该位置的目标行决定，不能看它后面的草稿内容**；源码引用 DSpark 附录说明，在验证前按草稿内容裁掉尾部会使目标分布偏移。

| 事件 | 概率或分布 | 输出 |
| --- | --- | --- |
| 草稿 `d_j` 被接受 | `min(1, p_{j-1}(d_j) / q_j(d_j))` | 保留 `d_j`，继续下一个 |
| 草稿被拒绝 | 残差归一化 `max(p - q, 0)` | 生成补位 token，本轮结束 |
| 全部草稿被接受 | 最后一个目标行 `p_K` | 额外生成 bonus token |

```python
# node/engine/src/pluralis/engine/sampling/speculative.py
# 符号：speculative_round
# 注释为讲解补充。
def speculative_round(
    targets: Sequence[Tensor], proposals: Sequence[Tensor], drafts: Sequence[int], draws: Callable[[int, Role], int]
) -> Verdict:
    if len(targets) != len(drafts) + 1 or len(proposals) != len(drafts):
        raise RoundShapeError(len(drafts), len(targets), len(proposals))
    tokens: list[int] = []
    for offset, (draft, p, q) in enumerate(zip(drafts, targets[:-1], proposals, strict=True), start=1):
        if kernel.accept(p, q, draft, draws(offset, Role.ACCEPTANCE)):
            tokens.append(draft)
            continue
        # 首次拒绝就停止；补位从归一化残差 max(p-q,0) 抽取。
        tokens.append(kernel.residual_token(p, q, draws(offset, Role.RESIDUAL)))
        return Verdict(accepted_count=offset - 1, tokens=tuple(tokens))
    # 全部接受时，从最后一行 p_K 额外抽 bonus。
    tokens.append(kernel.pick(kernel.weights(bonus(targets[-1])), draws(len(drafts) + 1, Role.BONUS)))
    return Verdict(accepted_count=len(drafts), tokens=tuple(tokens))
```

- `draws(offset, role)` 的地址包含请求 seed、namespace、绝对位置、branch（最新提交位置）和角色；因此同一个位置被重新草稿后，不会复用旧的均匀数，拒绝后也不需要保存 RNG 状态。
- `speculative_round` 不修改 `targets`、`proposals`、`drafts`；返回的 `Verdict` 是纯值。批量 GPU 实现可以在保持判定结果一致的前提下并行化，但不能改变按前缀停止的语义。
- K 由执行 profile 的 `draft_length` 决定（DeepSeek V4 的 DSpark 默认 5）；K=0 时完全退回普通解码，也用于一致性测试。

| 源码事实 | 设计推断 |
| --- | --- |
| 验证、残差、bonus 的抽取都走 `draws(offset, role)`；采样器无状态 | 使拒绝与重写互不依赖，回退机制与采样正确性解耦 |
| 采样参数只存在于尾节点的 `SessionPolicy` 与 `Verifier` | 环上不传温度/top-p，避免参数与模型版本不一致；代价是尾节点承担全部采样计算 |
| 拒绝后下一轮写回已保留位置的 tap；drafter 不看到被拒绝草稿 | 草稿状态与目标状态保持一致，避免“验证失败但草稿器记住了失败分支” |
| 源码要求批量实现必须给出相同 verdict | 并行化只能改变执行方式，不能改变验证语义 |

**设计取舍。** K 越大，单轮可提交更多，但激活帧、前向与验证成本一并上升，接受率随深度下降。

| 约束 | 选择 | 何时调整 |
| --- | --- | --- |
| 尾节点存储与验证时延 | K=5，半自回归 DSpark | 显存或时延更紧时降到 K=3 或 0 |
| 输出须保持目标分布 | 逐草稿按前缀停止，不按草稿内容预裁尾部 | 改动验证后用分布测试与单进程参考对齐 |
| 加速依赖接受率 | K 是 profile 旋钮，默认取模型卡值 | 用 E[C] 与轮次时间联合评估，而非只看接受率 |

## 实践建议与设计启示

这一节把前面的结构转成迁移时的检查表。原仓库的约束未必适用于你的项目；表中区分“可以保留的原则”与“必须调整的部分”。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 候选机器租用质量不稳定，环的 lap 由最慢 hop 决定 | 用端到端目标函数选拓扑，不用局部阈值替代整体代价 | 星形/树形/多副本服务的代价函数不同；需要重新定义“边的角色” | 用真实测量重放历史候选，比较新旧拓扑的 p95 轮次时间 |
| Python 引擎与 Rust 传输都要读同一批字节 | 规范字节、长度前缀、双语言 golden 与具名拒绝 | 只有一种运行时就不必双实现，但保留长度先验与版本 | 跨语言 golden；超长前缀必须在分配前被拒 |
| 尾节点持有 logits，拒绝后不想拷贝 KV | 用位置重写代替回滚；明确状态槽位数量与 floor | 状态不是按位置可重写时，需要日志或快照；要重新推导 floor | 在每个拒绝位置重跑；检查更早槽位从未被读 |
| 一个协调器一次只服务一个会话 | 计划身份 + 单飞 + 在途计数；释放等计划退休 | 多会话需要行级合并、并发上限与公平调度 | 注入过期结果、取消在途计划、乱序返回 |
| 公网链路会停顿，内存必须可预测 | 接收方信用 + 有界缓冲 + 优先级 | 局域网可放大窗口；延迟敏感的负载可能要多优先级 | 阻塞消费者，验证发送在第 N 帧停下并可恢复 |
| 提交决定依赖最新 logits | 决策靠近数据；采样状态不跨网 | 多租户尾节点会成为热点；需考虑拆尾或批处理 | 对比“远端决策”与“本地决策”的轮次时延与一致性 |
| 观测不能拖慢热路径 | 本地时钟 + 证据旁路 + 不记录敏感载荷 | 需要审计时，另设受控的加密载荷记录 | 偏移时钟、断电/崩溃、超时回绕边界测试 |

### 接入、部署与最小运行

两条入口：用 `lampas reproduce` 在 Vast 上复现默认结果，或在仓库内跑公开 CPU 环 lane。**部署边界只有三个：操作者机器、租用机器、供应商。** API 只绑尾节点 loopback。

```mermaid
flowchart TD
    accTitle: 一次运行的部署边界
    subgraph Laptop["操作者机器"]
        CLI["CLI 与启动器"]:::entry
        Client["客户端或聊天"]:::entry
    end
    subgraph Boxes["租用机器"]
        Stage["阶段进程"]:::core
        Record[("记录目录")]:::store
    end
    subgraph Cloud["外部服务"]
        Vast["Vast 租用接口"]:::external
        Weights["权重存储"]:::external
    end
    CLI -->|租用与 SSH| Vast
    CLI -->|启动与清单| Stage
    Stage -->|按 pin 拉取| Weights
    Client -->|SSH 隧道| Stage
    Stage -->|事件与轮次| Record
```

| 文件或配置 | 在接入中的作用 |
| --- | --- |
| `cli/pyproject.toml` | 安装 `lampas` 命令；声明 CLI 依赖与入口 |
| 环境变量 `VAST_API_KEY` 或 `~/.config/lampas/.env` | 租用凭据；README 建议文件权限 600，不要放进命令行 |
| `contracts/knobs.toml` | 记录执行 profile 的每个旋钮及其默认来源；K、chunk 等改动落在一个 epoch |
| `tests/ring/` | 三阶段 CPU 环与单进程参考；公开的本地协议验证入口 |

```bash
# 安装 CLI；这是 README 的官方快速入口
uv tool install "git+https://github.com/PluralisResearch/lampas@v0.1.0#subdirectory=cli"

# 先检查设置、供给与预算，不租任何机器
lampas reproduce --dry-run

# 确认花费后再真正运行；默认 DeepSeek V4 Flash，3 阶段环
lampas reproduce

# 在仓库内运行公开的三阶段 CPU 环
uv sync --frozen
tools/check ring
```

`reproduce` 默认租 7 台、保留 3 台并关闭其余 4 台；官方参考是 72 分钟、20.78 美元，实际可能更高。`--dry-run` 会在租用前检查余额与供给。

当前 `reproduce` 不能开启激活压缩，发布结果也未使用压缩；不要把它当作默认能力。材料没有给出不依赖 CLI 的手动组环教程，自定义环应从 `tests/ring` 的清单构造方式入手。

### 选型判断

```mermaid
flowchart TD
    accTitle: 是否适合使用 Lampas 这类环
    A(["模型放不进一张卡"]):::entry --> B{"一次一条请求可接受"}:::core
    B -->|否| X["先看集中式批处理"]:::danger
    B -->|是| C{"公网时延可接受"}:::warn
    C -->|否| Y["改同区私网或换模型"]:::danger
    C -->|是| D{"尾节点放得下"}:::warn
    D -->|否| Z["当前不支持拆尾"]:::danger
    D -->|是| E(["先试运行再评估"]):::ok
```

这张图不是性能预测器，只是排除明显不适用的场景。**一次一条请求**是当前调度器的硬约束：它只有一个活跃会话，第二个在途请求在同一个成员上会收到 429。**尾节点放得下**是模型的硬约束：最后几层与 drafter 必须能放进一张卡，源码没有把尾节点再切开。**公网时延**则来自放置规则：单跳 RTT 和平均 RTT 都有上限，跨洲的环通常过不了。

多租户高吞吐、需要前缀缓存或抢占的负载不适合当前设计：它只有一个活跃会话，且每个会话独占整段状态。这类场景可先看 vLLM 的连续批处理与分页 KV。若模型能切成均匀层、尾节点有余量且用户愿意等跨网环，它比通用框架更贴近广域网。

### 排障路径

```mermaid
flowchart TD
    accTitle: 无输出或中断时先查哪一段
    A(["请求无输出或中断"]):::entry --> B{"阶段就绪且链路在"}:::warn
    B -->|否| C["查启动记录与丢失原因"]:::danger
    B -->|是| D{"是否失速"}:::warn
    D -->|是| E["查该跳时延与丢包"]:::danger
    D -->|否| F{"请求是否被拒"}:::warn
    F -->|是| G["对照拒绝原因"]:::ok
    F -->|否| H["查轮次记录与队列"]:::ok
```

先按“有没有阶段/链路”与“有没有结果”分层，而不是先翻 GPU。阶段退出多与启动、构建、密钥或地址有关；链路在但结果不来，多半是慢跳、stall 或协调器在等最老计划；请求被拒则发生在任何模型计算之前。

| 症状 | 先看 | 可能原因 | 下一步 |
| --- | --- | --- | --- |
| 阶段立即退出 | 阶段 stderr、`engine.process.failed` | 引擎构建不符、密钥或地址错误、CUDA 后端不可用 | 按错误名读启动边界；不要手工改清单 |
| `engine.ring.stalled` 后无结果 | 事件流、`round-records.jsonl`、每跳测量 | 链路速度下降、丢包、某个 stage 卡住 | 对照该跳的 RTT/送达；在 300 s 失败前决定是否取消 |
| 流中突然结束 | SSE 末尾错误事件、协调器记录 | 客户端断开、协调器停止、最老计划超时 | 区分取消与 `coordinator_stopped`/超时 |
| 请求立刻 429 | HTTP 响应 | 同一成员已有请求在途 | 等待或减少并发；当前每个成员一个槽 |
| 请求 4xx | `api.request.refused` / `session.request.refused` 的原因 | 温度、top-p、上下文、token 限制、不支持的采样选项 | 按原因修改请求；不支持项会明确拒绝而不是忽略 |
| `stage.frame.refused` | 计划的行与状态池 | 起点 gap、回退过深、会话过多 | 视为调度或构建不一致；恢复后重跑，不要只重启单阶段 |

### 最小复刻路线

```mermaid
flowchart TD
  accTitle: 最小复刻的六步顺序
  N0["值类型"]
  N1["字节格式"]
  N2["单进程状态池支持重写"]
  N3["尾节点验证"]
  N4["协调器"]
  N5["跨进程传输"]
  N0 -->|"先定死"| N2
  N1 -->|"先定死"| N2
  N2 -->|"然后接尾节点验证"| N3
  N3 -->|"再接协调器"| N4
  N4 -->|"最后接入"| N5
```

如果你只想在自己的项目里复刻核心思想，而不是复刻整个仓库，顺序可以压缩成六步：先把值类型和字节格式定死，再让单进程状态池支持重写，然后接上尾节点验证，最后才是协调器和跨进程传输。

```mermaid
flowchart TD
    accTitle: 复刻一个最小环的顺序
    A(["规范化计划与帧"]):::entry --> B["单进程状态池"]:::core
    B --> C["多阶段进程与栅栏"]:::core
    C --> D["尾节点验证与起草"]:::core
    D --> E["协调器与 SSE"]:::core
    E --> F["信用链路与优先级"]:::core
    F --> G(["单进程参考对齐"]):::ok
```

| 步骤 | 必须保留的契约 | 可以暂缓 |
| --- | --- | --- |
| 计划与帧 | 计划身份、行起始位置、张量长度先于分配、规范编码 | 规范 JSON 的双语言实现、压缩 codec |
| 状态池 | 每会话唯一写者、`end`/`frontier`/`floor`、释放先于执行 | PagedAttention、前缀共享、抢占 |
| 多阶段进程 | 栅栏、会话 epoch、帧头戳、失败停机 | TLS/QUIC、TLS 密钥固定、链路保活 |
| 尾节点 | 接受/残差/bonus 的顺序、无状态抽取地址、drafter 只写已提交位置 | 多行批处理、teacher forcing、模型量化 |
| 协调器 | 单活跃会话、在途表、结果身份匹配、释放等计划退休 | 多租户队列、公平调度、饥饿老化 |
| 传输 | 接收方累计信用、每优先级窗口、有界队列 | 自动选环、Iperf 式探测、跨云放置 |

```mermaid
flowchart TD
  accTitle: 单进程参考对齐为何必要
  N0["单进程环"]
  N1["三阶段环"]
  N2["逐轮比较"]
  N3["单进程正确"]
  N4["多进程一致"]
  N0 -->|"以同模型同抽取地址为参照"| N2
  N1 -->|"逐轮输出 plan 等五项"| N2
  N2 -->|"先确认单进程"| N3
  N3 -->|"避免调度错误误诊"| N4
```

最后一步“单进程参考对齐”不是形式主义：仓库的三阶段环正是以同一模型、同一抽取地址的单进程环为参照，逐轮比较 `plan`、`operation`、`rows`、阶段戳与令牌。最小实现也应先做到“单进程正确，再多进程一致”，否则会把调度错误误诊为模型数值误差。

### 已知限制与边界

| 限制 | 影响 | 依据 |
| --- | --- | --- |
| 同一时间只有一个活跃会话 | 多用户会被拒（429）；调度器没有多会话合并、抢占与老化 | `coordinator/scheduler.py` 的 “Left out” |
| 每个成员只看一个请求槽 | 同一机器上第二个在途请求会收到 429 | `coordinator/chat_api.py` |
| 协调器必须在尾节点 | 拆尾或独立调度服务当前不可用；插件 `check_partition` 会拒绝 | `plugins/*/plugin.py` |
| 没有 heal 与自动换机 | 链路丢失或最老计划超时会使整个 run 失败；恢复靠重新运行 | `engine.py`、`coordinator/role.py`、`docs/placement.md` |
| 高 fencing token 的协调器重启尚未接入 | 当前调度器仍发送常量 1；阶段端支持但运行路径未使用 | `coordinator/scheduler.py` |
| 发布环使用 TCP/TLS 1.3，QUIC 适配器不在环上 | Iroh QUIC 已构建，但等 burst pacing 数据；不要假设生产已用 QUIC | `transport/src/lib.rs` |
| 发布结果未启用激活压缩 | 代码有 codec，但 `reproduce` 不能开启；压缩收益不属于默认能力 | `.claude/skills/reproduce/SKILL.md` |
| 无前缀共享与抢占 | 每个会话独占整段状态；长会话会占住环 | `state/pool.py`、`scheduler.py` |
| API 不做 bearer key 校验 | 依赖 loopback 与成员网络；不要把端口直接暴露到公网 | `coordinator/chat_api.py` |
| 权重、模型 kernel 依赖具体显卡与仓库 pin | 复现需要对应 GPU 与构建；不是通用 CPU 推理 | `plugins/deepseek_v4`、`gpu-setup`、README |

## 参考来源

### 相关高星 GitHub 仓库

- [vllm-project/vllm](https://github.com/vllm-project/vllm)：对照 `SchedulerOutput`、`finished_req_ids` 与请求生命周期的实现；Lampas 的计划与释放语义直接借用了这套形状。
- [deepseek-ai/DeepInfer](https://github.com/deepseek-ai/DeepInfer)：查看 `fused_sample_ref`、`get_accept_result_ref` 与前缀接受在批量行上的实现，用来理解 Lampas 顺序验证的前身。
- [deepseek-ai/DeepSpec](https://github.com/deepseek-ai/DeepSpec)：DSpark 等 drafter 的训练、评估与模型卡，帮助理解“草稿从哪里来、为何 K=5”。
- [bigscience-workshop/petals](https://github.com/bigscience-workshop/petals)：更早的公网流水线推理系统，适合对比没有投机解码与信用窗口时的延迟结构。

### 相关深度文章与官方资料

- [Pluralis 官方博客：Decentralized Serving of 1T+ Models on Consumer Hardware](https://pluralis.ai/blog/decentralized-serving-of-1t-models/)：实测数字、每轮时间模型、放置与分块预填充的设计说明；本文背景与结果数字的来源。
- [vLLM v1 SchedulerOutput API](https://docs.vllm.ai/en/v0.14.0/api/vllm/v1/core/sched/output/)：`finished_req_ids`、调度输出的字段与语义，便于逐项对照 `Plan`。
- [Leviathan 等，Fast Inference from Transformers via Speculative Decoding](https://arxiv.org/abs/2211.17192)：接受概率与残差补位的原始算法；对应 `speculative_round`。
- [Chen 等，Accelerating Large Language Model Decoding with Speculative Sampling](https://arxiv.org/abs/2302.01318)：另一条独立提出的投机采样表述，适合交叉核对无偏性。
