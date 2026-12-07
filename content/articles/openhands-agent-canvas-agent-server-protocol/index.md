---
slug: openhands-agent-canvas-agent-server-protocol
title: OpenHands 架构导读：Agent Canvas 与 Agent Server 的事件流协议
summary: 从 OpenHands/OpenHands 前端入口追踪到 software-agent-sdk 的 agent-server，拆解 REST
  历史预载、Session Socket 帧协议、seq 续传、流式双通道与部署边界。
topics:
  - kimi-code
tags:
  - coding-agent
  - setup
  - workflow
language: zh
status: published
access: free
published_at: 2026-12-07T10:17:02Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
    - https://github.com/OpenHands/OpenHands
  references:
    - https://deepwiki.com/OpenHands/OpenHands
  generated_at: 2026-12-07T10:27:31.123Z
---

## 核心结论

这篇导读要同时看两个仓库。`OpenHands/OpenHands` 当前 main 是 Agent Canvas，一个 React 19 + React Router 的会话前端；真正执行 agent、持久化事件、维护会话状态的是 `OpenHands/software-agent-sdk` 里的 `openhands-agent-server`。只读前端会误以为 WebSocket 就是“消息通道”，只读后端会漏掉浏览器如何在 REST 与 Socket 之间做游标缝合。

- **REST 负责命令与历史，Socket 负责增量与流式进度。** `POST /api/conversations/{id}/events` 的响应只表示“消息已保存、run 已启动”，不是最终回答；最终结果一定以 durable 事件回到 socket。
- **事件日志是唯一事实源。** 每个会话的 `events/event-{idx:05d}-{event_id}.json` 按序落盘，`seq` 就是磁盘索引；`after_seq` 是续传游标，不是时间戳。
- **回放与实时靠“先订阅缓冲、再读快照、再回放、最后转直播”缝合。** `sync` 给出边界，`go_live` 按 seq 去重，避免历史与实时交错。
- **流式文本走独立 pub/sub，可丢、不重放；最终消息走 durable。** `item_id` 就是最终事件的 id，客户端据此退休流式气泡。
- **这些设计换来精确恢复，也带来明确边界：** 单进程 pub/sub、默认单副本存储、4 MiB 单帧上限、NFS 文件锁不可靠。它们不是实现细节，而是部署时必须尊重的约束。

## 背景

典型的 coding agent 会话不是“一次请求一次响应”。用户让 agent 读仓库、跑命令、改文件，期间要看到 token 流、工具调用、审批请求；会话可能持续几十分钟，浏览器会断网，页面会刷新；同一个 UI 还要在本机、远程 VM、Cloud sandbox 之间切换后端。OpenHands 把这件事拆成两层：Agent Canvas 只做渲染、前端状态和协议适配；Agent Server 负责执行、持久化、事件分发和鉴权。

[`docs/architecture.md`](https://github.com/OpenHands/OpenHands/blob/main/docs/architecture.md) 把边界写得很清楚：前端**不**直接执行 agent 动作，**不**提供沙箱隔离，也**不**托管 LLM 凭证。这决定了前后端之间不是简单的 RPC，而是一套“命令 + 事件日志 + 增量订阅”的协议。

本文以 2026-12-07 的 main 分支为准。DeepWiki 的仓库摘要提供了很好的入口线索，但有两处需要按源码校正，后文会展开：其一，历史查询里的 `strict_pagination` 与 `exclude_full_state` 并没有发给本地 runtime；其二，Session Socket 不是“没有握手”，而是“没有版本协商握手”，鉴权仍然是一帧显式的控制消息。

先看系统总图。读图时抓住三个边界：浏览器、Agent Server 进程、磁盘上的事件日志；再抓住两条通道：HTTP 与 WebSocket。

```mermaid
flowchart TD
    accTitle: Agent Canvas 与 Agent Server 的运行时边界
    subgraph B["浏览器"]
        UI["会话 UI<br/>routes + components"]
        ST["状态层<br/>stores + query cache"]
        RC["REST 适配器<br/>ConversationClient"]
        SW["Session Socket<br/>/sockets/session/:id"]
    end
    subgraph H["单机或 VM"]
        IN["Ingress :8000<br/>按路径分流"]
        AS["Agent Server :18000<br/>FastAPI"]
        EL[("事件日志<br/>events/event-*.json")]
        WS[("工作区<br/>workspace + base_state.json")]
        AU["Automation :18001<br/>可选"]
    end
    LLM["LLM 提供方"]
    UI --> ST
    ST --> RC
    UI --> SW
    RC -->|HTTP /api/*| IN
    SW -->|WS /sockets/*| IN
    IN -->|/api 与 /sockets| AS
    IN -->|/api/automation| AU
    AS --> EL
    AS --> WS
    AS -->|模型调用| LLM
```

图中最容易看错的是 `Ingress`：它不是一个业务服务，只是按路径前缀分流的最小反向代理。`/api/automation` 必须先于 `/api` 匹配，否则自动化请求会被送到 agent-server。`/server_info` 也由它特殊处理，把后端注入的 `runtime_services` 透给前端。

## 深入分析

### 一、静态结构：谁在进程内，谁在进程外

Agent Canvas 是典型的“厚前端、薄协议适配”结构。路由层拿到 `conversationId`，Provider 建立主会话与规划子会话两条 socket，事件进入 Zustand store，聊天组件只消费派生后的 UI 事件。前端保存的长期状态很少：后端注册表与会话 API key 在浏览器 `localStorage`，其余会话事件以服务端日志为准。

Agent Server 是一个 FastAPI 应用。`api.py` 组装 `/api` 路由，把 `conversation_router`、`event_router`、`session_socket` 等挂进去；`ConversationService` 按会话 id 管理 `EventService`，`EventService` 再持有该会话的 pub/sub、事件日志和运行状态。会话状态与事件落在磁盘，进程内的订阅关系则在重启后丢失——后者是“实时连接”而不是“事实”。

| 边界 | 主要组件 | 职责 | 状态位置 |
|---|---|---|---|
| 浏览器 | routes、Provider、Zustand、TanStack Query | 渲染、事件归并、游标、重连 | 内存；少量 `localStorage` |
| Ingress | `scripts/ingress.mjs` 或部署代理 | 路径分流、WebSocket upgrade | 无状态 |
| Agent Server | FastAPI、ConversationService、EventService | 启动会话、执行 run、发布事件、鉴权 | 进程内服务表 + 磁盘日志 |
| 存储 | EventLog、workspace | 事件事实源、工作区文件 | `events/`、`base_state.json`、workspace |
| 外部 | LLM、Docker daemon、Automation DB | 模型、隔离运行时、定时任务 | 各自外部系统 |

一个容易忽略的细节：`ConversationService` 在内存里保留 `_event_services`，但会话本身可以从磁盘日志重新打开。这意味着“服务重启”损失的是正在连接的订阅者，不是已落盘的历史。这个结论来自 `EventLog` 的磁盘索引与 `get_event_service` 的按需获取；我没有做重启实测，属于源码推断。

### 二、目录映射：路径即角色

前端仓库里最值得先读的不是组件，而是协议适配层。下面这张图把目录直接映射到运行时角色，避免在 700 多个组件文件里迷路。

```mermaid
flowchart LR
    accTitle: 目录到运行时组件的映射
    subgraph F["OpenHands/OpenHands"]
        R["src/routes"] --> C["src/contexts"]
        C --> Q["src/hooks/query"]
        C --> A["src/api"]
        C --> S["src/stores"]
        U["src/utils"] --> C
    end
    subgraph V["software-agent-sdk"]
        API["agent_server/api.py"] --> CR["conversation_router.py"]
        API --> ER["event_router.py"]
        API --> SS["session_socket.py"]
        SS --> ES["event_service.py"]
    end
    A -->|HTTP| API
    C -->|WS| SS
```

对应关系可以速查成表：

| 路径 | 运行时角色 | 关键符号 |
|---|---|---|
| `src/routes/conversation.tsx` | 会话页面入口 | `AppContent` |
| `src/contexts/conversation-websocket-context.tsx` | 主/规划 socket、帧路由、重连 | `ConversationWebSocketProvider`、`routeSessionFrame` |
| `src/hooks/query/conversation-history-query-options.ts` | REST 历史预载与 `afterSeq` | `conversationHistoryQueryOptions`、`resumeCursor` |
| `src/api/event-service/event-service.api.ts` | 类型化 REST 适配 | `EventService`、`ConversationClient`、`RemoteEventsList` |
| `src/hooks/use-websocket.ts` | 连接生命周期、首帧鉴权、退避 | `useWebSocket` |
| `src/utils/websocket-url.ts` | 由 `conversation_url` 推导 WS URL | `buildWebSocketUrl` |
| `src/utils/session-seq-cursor.ts` | 连续 seq 游标 | `createSeqCursor` |
| `src/utils/streaming-delta-batcher.ts` | 按动画帧批量提交 delta | `createStreamingDeltaBatcher` |
| `src/types/agent-server/session-frames.ts` | 帧类型的本地镜像 | `SessionFrame`、`asSessionFrame` |
| `agent_server/session_protocol.py` | 帧定义与投递规则 | `SyncFrame`、`DurableFrame`、`DeltaFrame` |
| `agent_server/session_socket.py` | 回放/实时缝合、背压 | `_SessionSubscriber`、`_ConnectionWriter` |
| `agent_server/event_service.py` | 发送、订阅、运行 | `send_message`、`subscribe_to_events` |

`session-frames.ts` 的注释值得注意：它明确说这是 `software-agent-sdk` 协议的本地镜像，等 `@openhands/typescript-client` 发布对应类型后替换。也就是说，当前前端对帧类型的理解是“手工同步”的，升级时要同时核对两端。

### 三、四条入口链路

下面四条链路都从真实入口出发，分别回答“会话怎么打开”“消息怎么变成回答”“断线怎么续”“审批怎么回去”。

#### 3.1 进入会话：REST 先铺历史，Socket 再接增量

读图目标：看清 `count`、`search`、`after_seq` 三者的先后关系。

```mermaid
sequenceDiagram
    accTitle: 进入会话时的 REST 预载与 Socket 首连
    autonumber
    participant UI as 会话页面
    participant REST as Agent Server REST
    participant SOCK as Session Socket
    participant LOG as EventLog
    UI->>REST: GET /api/conversations/:id/events/count
    REST-->>UI: count
    UI->>REST: GET /api/conversations/:id/events/search?limit=50&sort_order=TIMESTAMP_DESC
    REST-->>UI: items + next_page_id
    Note over UI: 反转为时间正序<br/>afterSeq = count - 1（Cloud 回退一页）
    UI->>SOCK: WS /sockets/session/:id?after_seq=N
    SOCK->>LOG: 订阅并读取 log_length
    SOCK-->>UI: sync {from_seq, through_seq}
    SOCK-->>UI: durable 回放帧
    Note over UI: 与 REST 页按 event.id 去重
```

前端先读事件总数，再取最近 50 条。顺序不能反：如果先取页再读 count，读 count 与取页之间新写入的事件会落在游标之外，只能靠整段重放补。`conversationHistoryQueryOptions` 的注释把这个理由写得很直接：count 之后的每个事件都有 `seq >= count`，会被 socket 重放，再与页面按 id 去重，不会丢。

`afterSeq` 的计算分两种部署：本地 runtime 的 count 与页面是同一份日志，取 `count - 1`；Cloud 的页面来自 App API 的副本，可能滞后于 runtime，所以还要再回退一页（`count - 1 - 50`），让 socket 重放最新一页，靠 id 去重。这个差异是代码里显式处理的，不是配置项。

如果 count 失败，`afterSeq` 变成 `null`，socket 首连用 `-1` 要求整段回放。代价是慢，但不会因为一次计数失败而丢事件——这是“可用性优先于流量”的取舍。前端查询只重试一次，也是为了避免历史请求长时间卡住 socket 的 gate。

WS URL 由 `buildWebSocketUrl` 从 `conversation_url` 推导：取 host，剥掉 `/api/conversations` 之前的前缀，再拼 `/sockets/session/{id}`。页面是 HTTPS 或目标 URL 是 HTTPS 时用 `wss:`，否则用 `ws:`。这个函数还处理了“后端返回 localhost、浏览器却从外部域名访问”的场景，用浏览器 hostname 替换。

#### 3.2 发送消息：先落盘，再后台运行

读图目标：确认 HTTP 返回时，agent 其实还没开始回答。

```mermaid
sequenceDiagram
    accTitle: 从 POST 消息到流式回复与 durable 完成
    autonumber
    participant UI as 会话页面
    participant REST as Agent Server REST
    participant ES as EventService
    participant AG as Agent Runtime
    participant SP as Stream PubSub
    participant SOCK as Session Socket
    UI->>REST: POST /api/conversations/:id/events {content, run:true}
    REST->>ES: send_message(message, run=true)
    ES->>ES: append 用户 MessageEvent（durable）
    ES-->>REST: 200 Success
    ES->>AG: run() 后台任务
    Note over ES,AG: HTTP 已返回，结果改走事件流
    AG->>SP: StreamStarted(item_id)
    SP-->>SOCK: item_started
    loop 每个增量
        AG->>SP: StreamDelta
        SP-->>SOCK: delta
    end
    AG->>ES: 提交最终 MessageEvent
    ES-->>SOCK: durable {seq, event}
    SOCK-->>UI: durable
    Note over UI: event.id == item_id<br/>关闭流式槽位
```

`event_router.send_message` 的关键顺序是：先 `event_service.send_message(message, request.run)`，其中 `send_message` 把用户消息追加进日志，然后 `run()` 启动后台任务并立即返回。`EventService.run` 的 docstring 明确写了“starts the conversation run in a background task and returns immediately”。所以 POST 的 200 只代表命令被接受，回答会以 durable 事件的形式到达。

这条链路还有两个容易误判的状态码：409 表示 gateway run 正在进行、消息**没有**保存；429 表示消息**已经**保存，但服务器 run 容量满了，应该重试会话的 run 端点而不是重发消息。协议把“保存”和“执行”拆成两个阶段，才能给出这种区分。

流式部分不是把每个 token 都写盘。`StreamStarted`/`StreamDelta`/`StreamAborted` 走独立的 progress pub/sub，`item_id` 预先是最终消息的事件 id；最终 `MessageEvent` 落盘后以 durable 帧发出，客户端看到 `event.id == item_id` 就关闭气泡。这样 token 速率不会变成磁盘写放大。

#### 3.3 断线重连：游标不是“见过的最大 seq”

读图目标：理解为什么乱序 durable 不能让游标直接跳到最大值。

```mermaid
sequenceDiagram
    accTitle: 断线后的游标续接与空洞处理
    autonumber
    participant P as Provider
    participant C as SeqCursor
    participant SOCK as Session Socket
    participant LOG as EventLog
    SOCK-->>P: durable seq=7
    SOCK-->>P: durable seq=9（8 尚未到达）
    P->>C: observe(7)、observe(9)
    Note over C: value=7，9 暂存 ahead
    SOCK--xP: close
    P->>P: clearStreamingSlots、reset batcher
    P->>SOCK: 重连 ?after_seq=7
    SOCK->>LOG: index_after_seq(7)
    LOG-->>SOCK: seq=8、9、...
    SOCK-->>P: sync {from_seq:7, through_seq:9}
    SOCK-->>P: durable 8、9（按 id 去重）
    C->>C: drain 到 9
```

`createSeqCursor` 维护的是“最高且下面没有缺口的 seq”，不是“见过的最大 seq”。durable 帧不保证按 seq 到达：一个 state update 可能超过它前面刚持久化的消息。如果直接拿最大值做游标，断线时仍在途的事件会被跳过。游标因此保留一个 `ahead` 集合，只有 `value + 1` 到达才推进。

空洞不会永远等下去。服务端会跳过无法读取的事件文件，那个 seq 永远不会到达；游标在 `ahead` 超过 1024 时，直接跨过空洞，避免每次重连都从同一个洞重放。代价是跳过的事件在这条客户端上永久缺失——但服务端已经判定它不可读，重放也拿不到。

连接关闭时，前端会清空所有流式槽位并重置 batcher。原因写在 `conversation-websocket-context.tsx` 的注释里：progress 帧从不重放，跨连接的 `item_started` 不会再来，留着槽位就永远无法退休。清理之后等 durable 的最终文本即可。

重连不是简单的“重新连”，而是带 `after_seq` 的恢复：`queryParams` 是一个惰性函数，每次连接时读取当前游标，避免用渲染时捕获的旧值。重连退避是 1s、2s、4s……上限 30s，并带最多 30% 抖动，防止主 socket 与规划 socket 同步敲打同一个服务。

#### 3.4 工具确认：REST 回答，事件回流

读图目标：看清“审批”不是同步 RPC，而是一次写回加后续事件。

```mermaid
sequenceDiagram
    accTitle: 确认模式下的工具审批与结果回流
    autonumber
    participant AG as Agent Runtime
    participant ES as EventService
    participant SOCK as Session Socket
    participant UI as 会话页面
    participant REST as Agent Server REST
    AG->>ES: ActionEvent + WAITING_FOR_CONFIRMATION
    ES-->>SOCK: durable
    SOCK-->>UI: durable
    UI->>REST: POST /api/conversations/:id/events/respond_to_confirmation {accept:true}
    REST->>ES: respond_to_confirmation
    ES->>AG: run()
    AG->>ES: ObservationEvent
    ES-->>SOCK: durable
    SOCK-->>UI: durable
    Note over UI: 结果不是同步响应<br/>而是下一条 durable 事件
```

在确认模式下，agent 把待执行动作作为 `ActionEvent` 落盘，并把执行状态推到 `WAITING_FOR_CONFIRMATION`；前端渲染审批 UI。用户同意时调用 `POST .../respond_to_confirmation`，服务端 `respond_to_confirmation` 在 `accept=true` 时再次 `run()`，拒绝时走 `reject_pending_actions(reason)`。随后工具真正执行，`ObservationEvent` 作为 durable 事件回到同一条 socket。

这条链路是“服务端事件驱动、客户端只发命令”的典型：HTTP 响应只表示审批已记录，真正的结果仍由事件流承载。端点和状态枚举都有源码证据；`run()` 内部如何唤醒等待中的 agent，我没有逐行展开，属于实现细节而非协议语义。

### 四、协议：REST 与 WebSocket 的分工

把前端实际发出的请求和后端路由对齐，可以得到一张很短的协议表。

| 目的 | 方法与路径 | 关键参数或返回 |
|---|---|---|
| 创建会话 | `POST /api/conversations` | `StartConversationRequest`；201 新建、200 复用 |
| 事件总数 | `GET /api/conversations/{id}/events/count` | 无过滤时直接返回日志长度 |
| 历史分页 | `GET /api/conversations/{id}/events/search` | `limit`（服务端上限 100）、`page_id`、`sort_order`、时间过滤；返回 `items` 与 `next_page_id` |
| 发送消息 | `POST /api/conversations/{id}/events` | `SendMessageRequest`；先保存，`run=true` 再启动 run |
| 审批响应 | `POST /api/conversations/{id}/events/respond_to_confirmation` | `accept` 或拒绝原因 |
| 批量取事件 | `POST /api/conversations/{id}/events/batch` | 浏览器可用的 POST 别名，按 id 返回 |
| 实时会话 | `WS /sockets/session/{id}?after_seq=N` | 信封帧：durable + progress |
| 旧版实时 | `WS /sockets/events/{id}?resend_mode=all\|since` | 直接发 `Event`，已冻结 |

Session Socket 的帧不多，但每个字段都有明确用途：

| 帧 | 关键字段 | 持久化 | 客户端动作 |
|---|---|---|---|
| `sync` | `from_seq`、`through_seq` | 否 | 标记回放边界；此后高于 `through_seq` 的是实时 |
| `durable` | `seq`、`event` | 是 | 推进游标、按 id 去重、关闭同 id 的流式槽位 |
| `transient` | `event` | 否 | 渲染但不推进游标 |
| `item_started` | `item_id`、`attempt`、`anchor_seq` | 否 | 开槽；更高 attempt 覆盖旧文本 |
| `delta` | `item_id`、`attempt`、`order`、`kind`、`content` | 否 | 追加文本或推理内容 |
| `item_aborted` | `item_id`、`attempt`、`reason` | 否 | 删除槽位，不再等最终消息 |
| `error` | `code`、`detail` | 否 | 显示 socket 级错误，连接通常保持 |

这套协议有三个值得记住的设计选择。

第一，**信封与持久化事件解耦**。`Event` 模型是 `extra="forbid"` 的，如果直接把 `Event` 当线协议，每加一个协议字段都是一次存储迁移。Session Socket 把 `Event` 原样放进 `DurableFrame.event`，协议字段放在信封上；信封本身不禁止额外字段，客户端也明确忽略不认识的帧类型。这使协议可以向前生长，而不动磁盘格式。

第二，**URL 就是协议版本**。`session_protocol.py` 的注释说得很直接：没有版本协商握手，也没有 `protocol` 字段；`/sockets/session` 本身就是新语义，旧的 `/sockets/events` 保留但冻结。这样部署时不需要在连接里协商能力，代价是升级只能靠新增 URL。

第三，**投递规则是分层的**。durable 帧在连接内可以因为背压被断开，但重连后能按 `after_seq` 补齐；delta 可以自由丢弃，丢了只影响一次重绘，真正的文本最终由 durable 消息给出；每个 `item_started` 必须由恰好一个 durable 或 `item_aborted` 退休；progress 帧从不重放；两个同时打开的 item 之间不承诺顺序。把这几条写进协议注释，比散落在客户端 if-else 里可靠得多。

## 机制：只追加事件日志与 seq 游标

读图目标：看清一个事件从 `append` 到成为可续传游标的路径。

```mermaid
flowchart TD
    accTitle: 事件写入、文件名与 seq 的形成
    EV["Event<br/>id + parent_id"] --> AP["EventLog.append<br/>flock + length marker"]
    AP --> FILE["events/event-00042-ID.json"]
    FILE --> SEQ["seq = 文件名索引<br/>重启后稳定"]
    SEQ --> IDX["get_index / index_after_seq"]
    IDX --> CUR["after_seq 续传"]
    LOST["事件文件丢失"] -->|dense index 与 disk index 分叉| SEQ
```

`EventLog.append` 不是简单的 `write`。它先拿 `.eventlog.lock`（默认 30 秒超时），检查 `.eventlog-len-N.marker` 判断是否有其他写者追加；然后分配一个磁盘索引，写入 `event-{idx:05d}-{event_id}.json`，更新内存索引、缓存和长度标记，最后返回日志索引。

`get_seq(idx)` 返回的是**磁盘索引**，也就是文件名里的数字；它通常等于密集的日志索引，但如果早期某个事件文件丢失，两者会分叉。`seq` 的价值就在这里：它跨重启稳定，而密集索引会随着文件丢失而漂移。`index_after_seq(seq)` 用 `bisect` 在 `get_seq` 上做二分，找到第一个大于游标的日志位置。

这带来两个直接后果。好处是恢复精确：客户端只需要一个整数，服务端就能从任意位置继续回放；坏处是存储形态很“文件系统”：每个事件一个文件，会话长了就是几万个文件，`count` 的无过滤快路径是 `len(events)`，过滤计数则要逐个读。代码对此是有意识的：`_count_events_sync` 在无过滤时直接返回长度，避免读 payload；`search_events` 放到线程池执行，避免阻塞事件循环。

还有一个部署层面的坑：`EventLog` 的注释明确说，`LocalFileStore` 的 `flock` 在 NFS 等网络文件系统上不可靠。多副本共享同一个会话目录不是“加个 PVC 就行”，需要替代的协调机制。

## 机制：订阅先行、回放随后、去重转直播

读图目标：看清服务端如何保证“回放的历史”和“连接后发生的事”之间没有缝。

```mermaid
sequenceDiagram
    accTitle: Session Socket 的订阅、回放与转直播
    autonumber
    participant SOCK as Session Socket
    participant ES as EventService
    participant BUF as 缓冲订阅
    participant LOG as EventLog
    participant W as 连接 Writer
    SOCK->>ES: subscribe_to_events(subscriber)
    ES->>BUF: 注册并开始缓冲
    ES->>LOG: 生成快照，记录 log_length
    ES-->>SOCK: on_initial_state(snapshot, log_length)
    Note over SOCK,BUF: 实时事件只进 buffer
    SOCK->>LOG: through_seq = get_seq(log_length-1)
    SOCK-->>W: sync {from_seq, through_seq}
    loop 每 100 条
        SOCK->>LOG: 读 [start, length)
        LOG-->>W: durable
    end
    SOCK->>BUF: go_live(through_seq)
    BUF-->>W: 仅 seq 大于 through_seq
    Note over W: 回放与实时不交错
```

顺序是精心安排的：先订阅（此时订阅者处于缓冲模式），再读快照的 `log_length`，再发 `sync`，再从磁盘回放 `[index_after_seq(after_seq), length)`，最后 `go_live` 把缓冲刷出。

为什么先订阅？因为“订阅”和“读长度”之间如果有事件写入，先订阅能保证它落进 buffer；如果先读长度再订阅，这段窗口里的事件就丢了。为什么不用锁？因为“先订阅”之后，任何在快照之前写入的事件都已经在磁盘上，任何之后写入的事件都在 buffer 里，按 seq 去重就够了。

回放按 100 条一页，在线程池里读，避免阻塞事件循环；每发一帧 `await asyncio.sleep(0)`，让 writer task 有机会 drain。否则一页大事件可能瞬间撑爆待发送预算，把一个并不慢的客户端踢掉。

`go_live(through_seq)` 会丢掉 buffer 里 `seq <= through_seq` 的事件——它们已经通过回放发过了。`_order_around_snapshot` 还会把“比快照更新”的缓冲事件移到快照之后，保证时间顺序。只有真的回放过，才把 `through_seq` 传给 `go_live`；如果客户端是 live-only（没有 `after_seq`），不做去重，因为它没有从磁盘拿到任何东西。

这条机制也解释了 `sync` 的语义：它不是“开始发送”的信号，而是“接下来这段范围是回放，之后是实时”的声明。客户端用 `through_seq` 判断一个 durable 帧是不是回放，从而决定要不要走“历史事件”的渲染路径。

## 机制：流式双通道与 attempt 语义

读图目标：看清一个流式气泡从打开到退休的状态变化。

```mermaid
stateDiagram-v2
    accTitle: 流式气泡的生命周期
    [*] --> Idle
    Idle --> Open: item_started
    Open --> Open: delta(order 递增)
    Open --> Open: 更高 attempt<br/>清空旧文本
    Open --> Closed: durable(event.id == item_id)
    Open --> Removed: item_aborted
    Open --> Removed: 断线或切换会话
    Closed --> [*]
    Removed --> [*]
```

服务端有两条 pub/sub：`_pub_sub` 发 durable 事件，`_stream_pub_sub` 发 `StreamProgress`。`PubSub.__call__` 对 `StreamingDeltaEvent` 做了过滤：只有声明 `receives_streaming_deltas = True` 的订阅者才收；Session Socket 的事件订阅者反而在 `__call__` 里直接 `return`，因为流式增量走的是另一条路。

`_ProgressSubscriber` 把 `StreamStarted`、`StreamDelta`、`StreamAborted` 映射成 `item_started`、`delta`、`item_aborted`，直接交给 writer，不缓冲、不回放。`subscribe_to_stream_progress` 也没有初始推送：一个在流中途连上的客户端，本来就不该看到半截文本，它会等最终 durable 消息。

客户端的状态机对应在 `handle-event-for-ui.ts`：

- `openStreamingSlot` 在 `item_started` 时开槽；如果已有同 `item_id` 的槽，只有更高的 `attempt` 才能覆盖，并清空 `content` 与 `reasoning_content`。重复的同一 attempt 是 no-op。
- `appendStreamingDeltas` 在找不到槽时**自己开一个**：`item_started` 可能在连接建立前就过去了，progress 帧不重放，这是正常情况。它用一个 `isFinished` 回调防止“delta 被自己的 durable 事件反超”的竞态。
- `item_aborted` 直接删槽，因为不会再有最终消息来覆盖。
- durable 到达时，`event.id == item_id` 关闭槽；即使 durable 乱序，也按 id 匹配，不按位置。

`StreamingDeltaBatcher` 把 delta 按 `requestAnimationFrame` 批量提交，最多一帧一次 store 提交，避免快模型每个 token 触发一次 React 重渲染。它有一个硬约束：任何非 delta 帧到来前必须先 `flush()`，否则 `item_started`、abort 或 durable 可能超过已经流到前面的文本。

这套设计的取舍很清晰：用一条可丢的快速通道换 UI 的 token 级反馈，用一条可靠的慢通道保证最终文本正确。丢一个 delta 最多是一次重绘缺失，不会破坏最终状态；但这也意味着 progress 帧不能承担任何“事实”，它只负责“看起来在打字”。

## 机制：首帧鉴权与背压断开

读图目标：看清一个 WebSocket 连接在什么条件下被接受、拒绝或主动断开。

```mermaid
flowchart TD
    accTitle: WebSocket 连接准入与断开条件
    C["WebSocket 连接"] --> Q{"认证方式"}
    Q -->|无需 key| AC["accept，忽略 auth 帧"]
    Q -->|query/header 有效| AC
    Q -->|query/header 无效| E1["close 4001"]
    Q -->|未提供，等首帧| F["accept 后等首帧<br/>最多 10 秒"]
    F --> G{"首帧 auth 有效?"}
    G -->|是| AC
    G -->|否| E1
    AC --> R{"会话存在?"}
    R -->|否| E2["close 4004"]
    R -->|是| OK["订阅并开始发送"]
    OK --> B{"帧或积压超限?"}
    B -->|是| E3["断开 1013<br/>客户端带 after_seq 重连"]
    B -->|否| OK
```

浏览器不能给 WebSocket 设置自定义 header，所以前端在 `onopen` 后立刻发送 `{"type":"auth","session_api_key":"..."}`。服务端的 `_accept_authenticated_websocket` 支持三种方式，优先级从高到低是：首帧 auth（推荐）、query 参数（已弃用）、`X-Session-API-Key` header（非浏览器客户端）。如果服务端配置了 key，而客户端既没在 query/header 里带、也没在 10 秒内发首帧，就 close 4001。

一个容易忽略的顺序：服务端必须先把 WebSocket `accept()`，才能读第一帧。所以“首帧鉴权”不是握手阶段的 HTTP 认证，而是连接建立后的应用层控制帧。协议注释说“没有握手”，指的是没有版本协商；鉴权仍然存在，只是换了一层。

连接建立后，背压策略是“断开而不是阻塞”。`_ConnectionWriter` 的 `send` 是同步的，运行在 pub/sub 的 fan-out 里；它只把帧放进队列，由唯一的 writer task 负责 `send_text`。队列按字节计费：单帧超过 4 MiB 记 `frame_too_large`，待发送字节超过 16 MiB 记 `slow_consumer`；两种情况都标记连接失败，最终以 1013 关闭。丢掉一个 durable 帧会破坏客户端依赖的保证，而断开后带 `after_seq` 重连不会丢任何东西，所以“断连”就是背压。

服务端还处理了一个细节：慢消费者被断开后，入站循环不能永远挂在 `receive_json()` 上。`_inbound_loop` 用 `writer.closed_event` 与接收任务赛跑，writer 一失败就退出，释放订阅。已经读出来的客户端消息不会被丢弃：`_deliver` 用 `asyncio.shield` 包住 `send_message`，即使 socket 随后关闭，消息仍会被保存。

安全上要记住两点：REST 的 key 在 `localStorage`，同源脚本可以读；自托管文档明确警告，内置编辑器和 Canvas 共享 origin，路径前缀不能提供隔离。公网部署必须靠防火墙、TLS 和 key 一起，而不是只靠“界面要输 key”。

## 实践建议

### 最小接入：三条命令与两个配置

读图目标：看清从环境变量到浏览器会话页的最小接线。

```mermaid
flowchart LR
    accTitle: 最小接入的配置与组件接线
    ENV["环境变量<br/>LOCAL_BACKEND_API_KEY"] --> CLI["npx @openhands/agent-canvas"]
    CLI --> ING["Ingress :8000"]
    ING --> WEB["静态前端 :3001"]
    ING --> API["Agent Server :18000"]
    WEB --> UI["浏览器会话页"]
    UI -->|REST: X-Session-API-Key| ING
    UI -->|WS: 首帧 auth| ING
    UI --> REG["后端注册表<br/>localStorage"]
```

最快路径是单机：

1. `export LOCAL_BACKEND_API_KEY=$(openssl rand -base64 32)`，把值存好。
2. `npx @openhands/agent-canvas --public`。`--public` 不会把 key 打进前端，而是在首次打开时要求输入。
3. 打开 `http://127.0.0.1:8000`，输入 key。

开发模式用 `npm install` 后跑 `npm run dev:minimal`：只起 agent-server 与 Vite，不启动 automation；`npm run dev` 会再加 automation 后端与 ingress。`npm run dev:mock` 用 MSW 模拟，不碰真实后端，适合调 UI。环境变量从 `.env.sample` 复制，`VITE_BACKEND_HOST` 默认是 `127.0.0.1:8000`，前端在开发服务器里通过代理访问。

如果要连远程机器，不要改前端代码：在 UI 的 **Manage backends** 里新增 host 与 session API key，注册表保存在浏览器。`docs/SELF_HOSTING.md` 给了完整步骤：VM 上先生成 key，再 `npx ... --public`，前面用 nginx 终止 TLS，只暴露 443。反向代理必须把 `/api` 与 `/sockets` 都转给 ingress，并允许 WebSocket upgrade；`proxy_read_timeout` 要足够长，否则长会话会在没有事件时被代理掐断。

### 部署：单机、容器与 Kubernetes 的边界

读图目标：看清端口、路径与持久化卷的对应关系。

```mermaid
flowchart LR
    accTitle: 单机部署的运行边界
    U["浏览器"] -->|HTTPS 443| N["nginx / TLS"]
    N --> I["Ingress 127.0.0.1:8000"]
    subgraph HOST["单台 VM 或 Pod"]
        I -->|/*| S["静态前端 :3001"]
        I -->|/api 与 /sockets| A["Agent Server :18000"]
        I -->|/api/automation| T["Automation :18001"]
        A --> V[("持久卷<br/>~/.openhands")]
        A -.->|可选| D["会话容器<br/>Docker runtime"]
    end
```

路径匹配顺序是部署时最容易出错的地方：`/api/automation` 必须在 `/api` 之前，否则 automation 的请求会被 agent-server 接走。`/server_info` 由 ingress 代理到 agent-server，并注入 `runtime_services`；前端把这段信息拼进新会话的 `AgentContext.system_message_suffix`，让 agent 知道从沙箱内该访问哪个 URL。

Kubernetes 用 `helm/agent-canvas` 时，默认 `replicaCount: 1`，不是保守，而是必须：会话状态、设置和 automation 的 SQLite 都在同一个 PVC 上。values 的注释明确说，除非把 `AUTOMATION_DB_URL` 指向外部 Postgres 并且准备好让 agent-server 以真正可共享的模式运行，否则不要加副本。当前代码没有提供跨进程的 pub/sub，多副本即使共享存储，也无法把事件推给连接到另一个副本的浏览器。

需要执行隔离时，设 `OH_CONVERSATION_RUNTIME=docker`。每个会话在独立容器里跑一个内部 agent-server，宿主机上的 registry 负责按需创建、租约和空闲回收：有请求或 WebSocket 连接时持有租约，终端状态且空闲超过 TTL 才停止；停止保留工作区与持久化数据，删除会话才会真正清除。这个区别在自托管时很重要：**暂停运行时不是删除会话**。

安全边界要单独强调：agent-server 直接跑在宿主机上，能读写文件系统、执行命令、访问网络。自托管文档的建议是默认只开 SSH，所有服务绑 `127.0.0.1`，公网只暴露 nginx 的 443，并且用 `LOCAL_BACKEND_API_KEY` 做第一道门。任何能跟 agent-server 说话的人，基本等同于能操作那台机器。

### 选型：先问隔离，再问共享

读图目标：用部署约束而不是功能清单来做选择。

```mermaid
flowchart TD
    accTitle: 运行形态的选择条件
    S["需要浏览器 UI"] --> Q1{"只在本机使用?"}
    Q1 -->|是| L["npm run dev<br/>或 npx 本机启动"]
    Q1 -->|否| Q2{"需要公网访问?"}
    Q2 -->|否| T["SSH 隧道 + 本机栈"]
    Q2 -->|是| Q3{"需要多副本?"}
    Q3 -->|否| VM["单机 VM + TLS + API key"]
    Q3 -->|是| LIM["当前存储模型不适合<br/>需先外置状态（未验证）"]
    L --> Q4{"需要执行隔离?"}
    VM --> Q4
    Q4 -->|是| D["OH_CONVERSATION_RUNTIME=docker"]
    Q4 -->|否| P["进程内执行"]
```

| 形态 | 适用条件 | 主要代价 |
|---|---|---|
| `npm run dev` / `dev:minimal` | 本机开发、调试协议 | agent 拥有宿主机权限 |
| `npx ... --public` | 单机长期运行、可从浏览器访问 | 需要自己管 key、TLS、防火墙 |
| SSH 隧道 | 不想暴露公网 | 依赖 SSH，移动端不方便 |
| 单机 VM + nginx | 小团队、单用户远程 | 单点；扩容要外置状态 |
| Helm 单副本 + PVC | Kubernetes、持久化 | 不能水平扩；PVC 绑定 |
| Docker runtime | 需要会话级隔离 | 容器生命周期、镜像与资源开销 |

如果只是验证协议，`dev:mock` 最省事；如果要验证“断线重连 + 回放”，必须用真实 agent-server，因为 MSW 不会产生真实的 seq 和磁盘日志。这个区分在排障时很有用：很多“重连不恢复”的问题，在 mock 环境里根本复现不了。

### 排障：从症状到下一跳

读图目标：把可观察症状直接映射到最该检查的那一段链路。

```mermaid
flowchart TD
    accTitle: 从可观察症状定位通信链路
    S1["页面 502"] -->|先查 ingress 与 :18000| C1["/server_info 与容器日志"]
    S2["WS 4001 或 4004"] -->|核对 key 与 conversation_url| C2["认证帧与后端注册表"]
    S3["WS 1013"] -->|看 close reason| C3["slow_consumer 或 frame_too_large"]
    S4["历史空白或重复"] -->|对比 count 与 search| C4["after_seq 与 event.id 去重"]
    S5["流式气泡卡住"] -->|看 seq 是否推进| C5["durable 与 item_aborted"]
```

| 症状 | 最可能的原因 | 下一步检查 |
|---|---|---|
| 页面 502 | ingress 到 agent-server 不通，或进程没起 | `curl /server_info`；看容器日志与端口 18000 |
| WS 4001 | key 不匹配、没发首帧、首帧超过 10 秒 | 确认前端注入了 key；代理没有吞掉第一帧 |
| WS 4004 | conversation id 错误，或切换后端后仍用旧 URL | 核对 `conversation_url` 与后端注册表 |
| WS 1013 | 单帧超过 4 MiB，或积压超过 16 MiB | 看 `drop_reason`；缩小事件或改善网络，重连会补 |
| 历史空白/重复 | count 失败导致整段重放，或 Cloud 日志滞后 | 对比 `/count` 与 `/search`；确认按 id 去重 |
| 流式气泡卡住 | `item_aborted` 没到，或断线后槽位没清 | 看连接是否关闭；确认 durable 最终消息的 id |
| 游标不推进 | 某个 seq 的事件文件不可读 | 搜 `session_socket_skipping_unreadable_event` |

日志里有几个关键词值得记住：`session_socket_connected` 带 `after_seq`，能确认客户端从哪续；`session_socket_slow_consumer` 带 pending 与 budget；`session_socket_frame_too_large` 说明单帧超限；`session_socket_closed` 带 `drop_reason`。如果你看到连接反复 1013，不要先怀疑前端重连逻辑，先看事件大小和网络吞吐。

### 已知限制与未验证之处

- **单进程 pub/sub。** `_pub_sub` 与 `_stream_pub_sub` 都在 `EventService` 实例内，跨副本不共享。Helm 默认单副本是架构约束，不是保守默认值。
- **文件锁的边界。** `EventLog` 的 `flock` 在 NFS 等网络文件系统上不可靠；共享存储部署需要替代协调机制。
- **4 MiB 单帧 / 16 MiB 积压。** 大事件（例如超长工具输出）会触发断连；客户端能靠 `after_seq` 恢复，但体验上是一次重连。
- **progress 帧不重放。** 首连时如果 `item_started` 已经过去，客户端会自己开槽；断线后旧槽位必须清空，否则永远无法退休。
- **空洞跳跃。** 游标在 `ahead > 1024` 时跨过空洞，这是对“不可读事件永远不来”的兜底，不是精确恢复。
- **REST 与 WS 双源。** 去重靠 event id；Cloud 的 App API 日志可能滞后，代码用“回退一页”缓解，但滞后超过一页仍可能出现缺口。
- **历史参数的差异。** `conversation-history-query-options.ts` 传了 `strictPagination` 与 `excludeFullState`，但本地 `EventService.searchEvents` 只把 `limit`、`page_id`、`sort_order`、时间过滤交给 `RemoteEventsList`；agent-server 的 `/events/search` 也没有这两个参数。`exclude_full_state` 只出现在 Cloud App API 路径。读代码时不要把前端选项当成服务端能力。
- **首帧鉴权的时限。** 10 秒是服务端硬编码；慢网络或代理缓冲首帧会表现为 4001，而不是“连接超时”。
- **未验证。** Docker runtime 内部 agent-server 的转发细节、多副本共享存储的实际行为、Cloud App API 的实现，我都没有运行验证；文中相应结论标为推断。确认模式里 `run()` 如何唤醒等待中的 agent，也只核到端点与状态枚举，没有逐行追踪。

## 参考来源

- [OpenHands/OpenHands](https://github.com/OpenHands/OpenHands)：Agent Canvas 前端、部署脚本与自托管文档。
- [docs/architecture.md](https://github.com/OpenHands/OpenHands/blob/main/docs/architecture.md)：前端职责边界、运行时服务与模块划分。
- [docs/SELF_HOSTING.md](https://github.com/OpenHands/OpenHands/blob/main/docs/SELF_HOSTING.md)：单机 VM 部署、ingress 路径、API key 与安全边界。
- [conversation-websocket-context.tsx](https://github.com/OpenHands/OpenHands/blob/main/src/contexts/conversation-websocket-context.tsx)：主/规划 socket、帧路由、重连与游标。
- [conversation-history-query-options.ts](https://github.com/OpenHands/OpenHands/blob/main/src/hooks/query/conversation-history-query-options.ts)：REST 历史预载、`afterSeq` 与 Cloud 回退策略。
- [event-service.api.ts](https://github.com/OpenHands/OpenHands/blob/main/src/api/event-service/event-service.api.ts)：本地与 Cloud 的 REST 路径、`X-Session-API-Key`。
- [websocket-url.ts](https://github.com/OpenHands/OpenHands/blob/main/src/utils/websocket-url.ts)：从 `conversation_url` 推导 WS URL 与协议选择。
- [session-seq-cursor.ts](https://github.com/OpenHands/OpenHands/blob/main/src/utils/session-seq-cursor.ts)：连续 seq 游标与空洞跳跃。
- [session-frames.ts](https://github.com/OpenHands/OpenHands/blob/main/src/types/agent-server/session-frames.ts)：前端帧类型与“本地镜像”说明。
- [use-websocket.ts](https://github.com/OpenHands/OpenHands/blob/main/src/hooks/use-websocket.ts)：首帧鉴权、退避与连接生命周期。
- [software-agent-sdk](https://github.com/OpenHands/software-agent-sdk)：agent-server 与 SDK 源码。
- [session_protocol.py](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-agent-server/openhands/agent_server/session_protocol.py)：帧定义、投递规则与 4 MiB/16 MiB 预算。
- [session_socket.py](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-agent-server/openhands/agent_server/session_socket.py)：订阅缓冲、回放、`go_live` 与 writer 背压。
- [sockets.py](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-agent-server/openhands/agent_server/sockets.py)：WebSocket 鉴权优先级、旧版事件 socket 与关闭码。
- [event_router.py](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-agent-server/openhands/agent_server/event_router.py)：搜索、计数、发送消息与审批端点。
- [event_service.py](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-agent-server/openhands/agent_server/event_service.py)：`send_message`、后台 `run`、订阅与流式进度。
- [event_store.py](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/conversation/event_store.py)：`append`、`get_seq`、`index_after_seq` 与不可读事件兜底。
- [DeepWiki 检索记录](https://deepwiki.com/search/2d9c3d90-d9d8-40bc-9c34-2307332986cf)：仓库上下文线索；本文已按源码校正其中两处协议细节。
