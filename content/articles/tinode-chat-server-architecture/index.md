---
slug: tinode-chat-server-architecture
title: Tinode 服务端架构导读：单写者 Topic、顺序提交与集群代理
summary: 以一条群聊消息的完整路径为线索，拆解 Tinode 的传输适配、会话队列、Hub 与 Topic 的状态归属、持久化提交顺序和集群代理，并给出可迁移的最小实现契约。
topics:
- open-source
tags:
- architecture
- protocol
- runtime
- chat
- chat-application
language: zh
status: published
access: free
published_at: 2026-12-14T23:30:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/tinode/chat
  references:
  - https://deepwiki.com/tinode/chat
  generated_at: 2026-12-15T00:16:09.970Z
---

Tinode 是一个用 Go 实现的开源即时通讯服务器。客户端通过 WebSocket、长轮询或 gRPC 建立 **Session**，把 `{hi}`、`{login}`、`{sub}`、`{pub}` 等 JSON 包交给服务器；Session 把请求分派给 **Hub**，Hub 再把请求路由到某个 **Topic** 的 goroutine。Topic 负责权限判断、消息序号、持久化和广播。本文以 commit `fd8801c` 的 `tinode/chat` 服务端为对象，沿着“Alice 在群里发一条消息”这条真实路径，解释这些组件为何这样划分，以及哪些不变量不能丢。

## 核心结论

- Tinode 的并发模型是“两级单写者”：每个 Session 有独立的读循环和写循环，每个 Topic 有独立的 `run` 循环。==同一 Topic 的状态只由它的 run 循环写==，其他 goroutine 通过通道提交请求。
- 一条消息的提交顺序是：分配 `lastID + 1`，更新 `topics.seqid`，插入 `messages`，内存序号前进，最后广播并回 `{ctrl}`。消息先落库再对订阅者可见。
- 慢消费者不会拖住 Topic。Session 的输出队列满时，Topic 把该会话移入待断开列表；客户端重连后用 `seq` 与 `{get what="data"}` 补洞。
- 集群不是共享内存：**ring hash** 决定 Topic 的 master 节点，代理 Topic 只转发请求；**多路复用会话**把同一代理 Topic 到同一 master 的多个用户压缩成一条 RPC 通道。
- 服务端没有发布幂等。客户端 `id` 只用于关联响应；`publish` 里的重复消息检查仍是 TODO。==重试可能产生重复消息==，需要业务侧自己加幂等键。

## 背景

Tinode 把自己的角色定义为 “IM router and a store”：Session 是网络连接，User 是人，Topic 是命名的消息通道。Topic 有 `me`、`fnd`、P2P、群组、频道、`sys`、`slf` 等类型，客户端用 `{sub}` 同时完成“创建 Topic、建立订阅、把当前 Session 挂到 Topic”三件事。协议细节在仓库的 `docs/API.md`，服务端实现主要落在 `server/` 目录。

本文用一个具体场景贯穿：Alice 在手机上创建一个群 `grpX`，发送一条消息；Bob 在线；Carol 的网络很差；Alice 的接入节点与群 master 不在同一台机器。系统要同时满足四个约束：消息在 ack 前已经持久化；同一 Topic 的 `seq` 单调；Carol 的慢连接不能阻塞其他人；跨节点请求最终落到 master，节点故障后客户端能重新订阅并补历史。

文中的源码结论都来自该 commit 的静态阅读，没有运行测试。涉及数据库方言差异、NoSQL 适配器的唯一约束、生产环境 TLS 终止方式等未展开核对的内容，会明确写“材料未说明”。写作时先用 DeepWiki 的仓库上下文定位 Session、Hub、Topic、存储与集群链路，再逐项回到源码核对；DeepWiki 未覆盖的初始化与 adapter 细节，以源码为准。接下来的系统全景、核心组件逐一拆解、核心运行链路与关键机制，构成全文的深入分析。

## 系统全景

先看单节点内的分层。图 1 把一次客户端请求经过的组件放在同一个进程边界内，数据库是核心持久化边界；推送与对象存储等外部依赖在图 2 展开。实线是请求与依赖方向；广播返回边已省略，以免形成环。

```mermaid
flowchart TD
    accTitle: 单节点进程内的分层与依赖
    subgraph Access [接入层]
        WS([WebSocket 客户端]):::entry
        LP([长轮询客户端]):::entry
        GR([gRPC 客户端]):::entry
    end
    subgraph SessionLayer [会话层]
        S[会话读写循环]:::core
    end
    subgraph Routing [路由层]
        H[Hub 生命周期]:::core
        T[Topic 单写者]:::core
    end
    subgraph Persist [持久层]
        ST[Store 适配层]:::store
    end
    DB[(数据库)]:::external
    WS --> S
    LP --> S
    GR --> S
    S --> H
    H --> T
    S --> T
    T --> ST
    ST --> DB
```

图 1 的读法是：接入层只负责把不同线协议归一化成 JSON 或 protobuf 请求；会话层保存连接级状态并把请求分派出去；路由层决定请求属于哪个 Topic；持久层把 Topic 的状态写到数据库。广播不逐条调用 Session 方法，而是通过 Topic 持有的通道回到会话队列；这条返回边在图 1 中省略，以免形成环、把分层布局打乱，它在图 4 和图 14 中展开。

| 功能 | 子系统 | 组件与入口 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 线协议接入 | 接入 | `serveWebSocket`、`serveLongPoll`、`MessageLoop` | 客户端 | 文本帧、HTTP 请求、protobuf 到 `Session` | 连接、`sid`、远端地址 | `server/hdl_websock.go:172`、`hdl_longpoll.go:125`、`hdl_grpc.go:39` |
| 会话分派与输出 | 接入 | `Session`、`Subscription` | 接入入口、Topic | 客户端包到业务处理器；服务端包到写循环 | `uid`、`authLvl`、`ver`、`subs` | `server/session.go:62` |
| 会话生命周期 | 接入 | `SessionStore` | 接入入口、集群 | `sid` 到活跃 `*Session` | 活跃会话表、长轮询 LRU | `server/sessionstore.go:76` |
| Topic 注册与路由 | 路由 | `Hub` | Session、集群 | `join`、`route`、`unreg` 到 Topic 通道 | Topic 缓存、生命周期 | `server/hub.go:66` |
| 权限、序号与扇出 | 路由 | `Topic` | Hub、Session | `pub`、`sub`、`meta`、`leave` 到 `data`、`pres`、`ctrl` | `lastID`、`perUser`、`sessions` | `server/topic.go:31` |
| 持久化与方言隔离 | 持久化 | `store.Store`、`Adapter` | Topic、Hub、用户 | 消息、订阅、用户 CRUD 到数据库 | 数据库行、`topics.seqid` | `server/store/store.go:682`、`server/db/adapter.go:14` |
| 认证、推送、媒体扩展 | 持久化 | 进程级注册表 | `main`、Topic | 配置到 handler | 注册表、外部服务句柄 | `server/store/store.go:809`、`push/push.go:124`、`media/media.go:26` |
| 跨节点代理 | 集群 | `Cluster`、代理 `Topic` | 代理 Topic、Hub | `ClusterReq`、`ClusterResp` 到 master | ring、`msess`、代理映射 | `server/cluster.go:469`、`topic_proxy.go:17` |

划分职责的核心依据是“谁拥有可变状态”。Session 拥有连接级状态，所以它负责序列化和输出排队；Topic 拥有 Topic 级状态，所以它负责权限、序号和广播；Hub 拥有“哪些 Topic 在本地”的索引，所以它负责创建、加载和注销；Store 拥有持久状态，所以它只暴露 CRUD 接口。把 Session 和 Topic 合并，会让一个慢 socket 的写阻塞直接进入 Topic 的消息循环；把 Hub 和 Topic 合并，会让所有 Topic 共享一把生命周期锁；把 Store 和 Topic 合并，会让数据库延迟直接出现在广播路径上。

图 2 换一个视角，画出多节点部署和外部依赖。这里不画调用顺序，只画运行边界。

```mermaid
flowchart TD
    accTitle: 集群与外部服务的运行边界
    subgraph Gateway [接入节点]
        C([客户端]):::entry
        P[代理 Topic]:::core
    end
    subgraph Master [Topic 主节点]
        R[Ring Hash]:::core
        M[Master Topic]:::core
        ST[Store 适配层]:::store
    end
    subgraph Shared [共享设施]
        DB[(共享数据库)]:::external
        PUSH[推送服务]:::external
        S3[对象存储]:::external
    end
    C --> P
    P --> R
    R --> M
    M --> ST
    ST --> DB
    M --> PUSH
    ST --> S3
```

Ring Hash 在每个节点各有一份，图 2 把它放在主节点侧只是为了表示选主关系。图 2 只画请求与依赖方向，响应沿相反方向返回，省略以避免环。图 2 中，客户端入口默认是 `:6060`，gRPC 客户端入口是 `:16060`，集群节点间使用 `cluster_config.nodes.addr` 上的 `net/rpc` 端口（示例为 12001 到 12003）。数据库由所有节点共享；推送服务和对象存储是可选的，只有配置了对应 handler 才会出现在链路里。源码里集群 RPC 直接使用 `net.ListenTCP` 与 `rpc.Accept`，没有 TLS 或应用层认证，因此只能放在受信网络；这一点在“关键机制”里还会展开。

## 核心组件逐一拆解

下面按四个子系统展开。代码块保留真实标识符与协议字段，注释为讲解补充或译自源码；标记为“节选”的片段省略了无关分支。每个组件先说明职责边界，再给出主要用法的触发条件、输入输出和失败行为；组件末尾用“设计与实践”收束，子系统末尾再补一条更高层的迁移建议。图中的箭头方向与源码调用方向一致。

### 接入与会话子系统

接入层解决的问题是“把三种完全不同的线协议变成同一种会话事件”。WebSocket 是一条长连接，长轮询是一串短 HTTP 请求，gRPC 是一条双向流；它们共享 `Session`、`dispatch` 和输出队列，但不共享连接细节。这样 Topic 不需要知道客户端用什么传输，客户端也不需要知道 Topic 在哪个 goroutine 里。

#### 传输入口

**用途与边界**：`serveWebSocket`、`serveLongPoll` 和 `grpcNodeServer.MessageLoop` 是三个真实的网络入口。它们只做入口条件处理、创建 `Session`、启动对应的读写路径。协议解析之后的业务分派全部交给 `Session.dispatch`。入口不持有 Topic 状态，也不直接调用 Topic 方法。

| 用法 | 触发与入口 | 输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| WebSocket | HTTP GET `/v0/channels`，带 API key，升级后进入 `serveWebSocket` | 文本帧，一帧一个 JSON 包 | 创建 `Session`，启动 `readLoop` 与 `writeLoop` | API key 无效回 403；方法不是 GET 回 405；读错误关闭连接并 `cleanUp` |
| 长轮询 | POST 或 GET `/v0/channels/lp`，首次不带 `sid`，后续带 `sid` | 首次请求；后续空请求表示挂起等待，带 body 表示提交一个包 | 首次回 201 与 `sid`；后续一次响应返回一条消息或超时 | `sid` 不存在回 403；请求体过大回 417；队列满时本次投递失败，等待客户端下次拉取 |
| gRPC | `grpc_listen` 上的 `Node.MessageLoop` | protobuf 消息，经 `pbCliDeserialize` 转成内部结构 | 创建 `Session`，启动 `writeGrpcLoop`，循环 `Recv` | 流结束或 `Recv` 错误时 `cleanUp`；入口本身不校验 API key |

图 3 把三种入口的分叉与汇合画清楚。gRPC 不走 API key 分支，这是读源码时容易忽略的差异。

```mermaid
flowchart TD
    accTitle: 三种传输如何汇入同一个会话
    C([客户端]):::entry --> W{传输类型}:::core
    W -->|WS| K{API key}:::warn
    W -->|长轮询| K
    W -->|gRPC| G[建立双向流]:::core
    K -->|有效| U[升级连接]:::core
    K -->|无效| R[403 拒绝]:::danger
    U --> N[[创建会话]]:::async
    G --> N
    N --> S([读写循环]):::ok
```

WebSocket 入口的代码很短，但顺序很关键：先校验 API key，再升级，再创建会话，最后把读写循环放到 goroutine 里，避免 HTTP handler 持有文件描述符。

```go
// server/hdl_websock.go:172 — serveWebSocket（节选）
if isValid, _ := checkAPIKey(getAPIKey(req)); !isValid {
    wrt.WriteHeader(http.StatusForbidden)
    json.NewEncoder(wrt).Encode(ErrAPIKeyRequired(now))
    return
}

ws, err := upgrader.Upgrade(wrt, req, nil)
if _, ok := err.(websocket.HandshakeError); ok {
    logs.Err.Println("ws: Not a websocket handshake")
    return
} else if err != nil {
    logs.Err.Println("ws: failed to Upgrade ", err)
    return
}

sess, count := globals.sessionStore.NewSession(ws, "")
// ... 省略 X-Forwarded-For 与 remoteAddr 处理
// 读写分离：gorilla/websocket 只允许一个并发 reader 和一个 writer
go sess.writeLoop()
go sess.readLoop()
```

长轮询把“连接”拆成了多次 HTTP 请求，因此入口必须处理 `sid` 的生命周期。首次请求返回 201 与 `sid`；之后的请求如果带 body 就处理包，否则进入 `writeOnce` 等待一条消息或超时。

```go
// server/hdl_longpoll.go:125 — serveLongPoll（节选）
sid := req.FormValue("sid")
if sid == "" {
    sess, count = globals.sessionStore.NewSession(wrt, "")
    wrt.WriteHeader(http.StatusCreated)
    pkt := NoErrCreated(req.FormValue("id"), "", now)
    pkt.Ctrl.Params = map[string]string{"sid": sess.sid}
    enc.Encode(pkt)
    return
}

sess = globals.sessionStore.Get(sid)
if sess == nil {
    wrt.WriteHeader(http.StatusForbidden)
    enc.Encode(ErrSessionNotFound(now))
    return
}
```

**设计与实践**：入口层的核心设计是“只做协议归一化，不做业务判断”。不变量是 `Session` 创建后一定同时有读路径和写路径；防住的是把网络错误传播成 Topic 错误。可迁移实践：适用条件是长连接与短连接混合；代价是同一套会话状态要兼容三种写循环；更简单的替代是只保留 WebSocket；最小契约是入口只创建 `Session`、只调用 `dispatch`、只通过 `send` 输出；边界测试是让长轮询客户端断开 60 秒后重连，断言 `sid` 仍在 70 秒窗口内可用，超过窗口则返回 403 并要求重新 `hi`。

#### Session 与订阅表

**用途与边界**：`Session` 是连接级状态的所有者。它保存协议类型、`sid`、`uid`、`authLvl`、协议版本、订阅表和三个输出通道：`send`、`stop`、`detach`。它不保存 Topic 的 `lastID`、成员列表或访问模式；这些属于 Topic。`Subscription` 是 Session 到 Topic 的“通道捆绑包”，把 Topic 的 `clientMsg`、`unreg`、`meta`、`supd` 四个通道的发送端复制给 Session。

| 消息 | 处理器 | 前置检查 | 可观察结果 |
| --- | --- | --- | --- |
| `{hi}` | `hello` | 首次必须能解析版本，且不低于最低版本 | 记录 `ver`、`userAgent`、平台；回 `{ctrl}` 与服务端参数 |
| `{login}` | `login` | 已有 `ver` | 认证成功写 `uid` 与 `authLvl`，回 token |
| `{sub}` | `subscribe` | 已有 `ver` 且已认证 | `inflightReqs.Add(1)`，投递 `hub.join`，由 Topic 回 `{ctrl}` |
| `{pub}` | `publish` | 已有 `ver` 且已认证，且已订阅目标 Topic | 投递 `sub.broadcast`；未订阅则回“先 attach”错误 |
| `{get}`、`{set}`、`{del}` | `get`、`set`、`del` | 已有 `ver` 且已认证 | 投递 `sub.meta`；离线元数据走 `hub.meta` |
| `{note}` | `note` | 已认证；未认证时静默忽略 | 优先投递已订阅 Topic 的 `broadcast`，否则走 `hub.routeCli` |

图 4 画出 Session、Subscription、SessionStore 与 Topic 的类型关系。注意 `Subscription` 不拥有 Topic，它只持有 Topic 通道的发送端。

```mermaid
classDiagram
    accTitle: 会话与订阅的类型关系
    class Session {
        +sid string
        +uid Uid
        +authLvl Level
        +send chan
        +stop chan
        +subs map
        +queueOut(msg) bool
        +cleanUp(expired)
    }
    class Subscription {
        +broadcast chan
        +done chan
        +meta chan
        +supd chan
    }
    class SessionStore {
        +sessCache map
        +NewSession(conn, sid)
        +Get(sid) Session
        +Delete(sess)
    }
    class Topic {
        +name string
        +lastID int
        +sessions map
        +broadcastToSessions(msg)
    }
    Session "1" *-- "many" Subscription : subs
    SessionStore o-- Session : sessCache
    Subscription ..> Topic : 通道绑定
    Topic ..> Session : 广播
```

这张图里，编译期能保证的是通道方向：`Subscription.broadcast` 的类型是 `chan<- *ClientComMessage`，Session 只能写不能读；`Subscription.done`、`meta`、`supd` 同理。编译期不能保证的是并发纪律：`Session.subs` 的读写必须拿 `subsLock`，`Topic.sessions` 和 `Topic.perUser` 必须只在 Topic 的 `run` goroutine 里改。后者靠代码约定与代码审查，不靠类型系统。

图中为了可读性省略了字段的完整类型与部分方法签名：`Session.subs` 是 `map[string]*Subscription`，`Topic.sessions` 是 `map[*Session]perSessionData`，`NewSession` 返回 `(*Session, int)`。

输出队列的关键选择是“永不阻塞”。`queueOutBatch` 在队列满时直接返回 false，把“是否断开这个会话”的决定留给调用方，通常是 Topic 的广播循环。

```go
// server/session.go:272 — queueOutBatch（节选）
func (s *Session) queueOutBatch(msgs []*ServerComMessage) bool {
    if atomic.LoadInt32(&s.terminating) > 0 {
        return true
    }
    if s.multi != nil {
        // 集群代理会话：把实际会话附在消息上，交给 multiplex 统一发送
        for i := range msgs {
            msgs[i].sess = s
        }
        return s.multi.queueOutBatch(msgs)
    }
    if s.supportsMessageBatching() {
        select {
        case s.send <- msgs:
        default:
            // 这里绝不能阻塞，否则会卡住 Topic 的 run goroutine
            logs.Err.Println("s.queueOut: session's send queue2 full", s.sid)
            return false
        }
    } else {
        for _, msg := range msgs {
            s.queueOut(msg)
        }
    }
    return true
}
```

`send` 的容量是 `sendQueueLimit + 32`，即 160；软上限 128 由写循环检查。WebSocket 和 gRPC 支持批量消息，长轮询逐条返回。`terminating` 用原子变量在入队前拦截，避免清理开始后继续排队；这是运行时检查，不是类型保证。`inflightReqs` 是一个容量为 1 的 `boundedWaitGroup`，把同一 Session 的订阅/退订请求串行化，避免两个并发的 `{sub}` 同时改订阅表。

**设计与实践**：核心设计是“连接状态与 Topic 状态分离，输出用有界队列”。不变量是 `cleanUp` 先把 `terminating` 置 1，再清空通道、等待在途请求、解除订阅；防住的是清理过程中仍有 Topic 往 `send` 写，导致关闭后的通道或泄漏。可迁移实践：适用条件是一个连接可能订阅多个主题；代价是每个长连接两条 goroutine 和软上限 128 的有界缓冲，长轮询按请求复用；更简单的替代是每请求短连接、由外部队列投递；最小契约是 `queueOut` 不阻塞、`terminating` 先置位、`subs` 有锁、`sid` 可重建；边界测试是让写循环阻塞，再向同一会话投递 200 条消息，断言最终有投递返回 false、会话被断开，而 Topic 不阻塞。

**子系统设计与实践**：接入入口只做协议归一化，Session 只做连接级状态与排队，SessionStore 只做生命周期索引。三者共同保证 ==连接断开不会污染 Topic 状态==。可迁移实践：适用条件是连接数远大于 Topic 数；代价是每个长连接两条 goroutine；更简单的替代是把读循环合并进 HTTP handler；最小契约是入口不碰 Topic、Session 不碰 `lastID`、Store 只按 `sid` 查会话；边界测试是断开一个已订阅会话，断言 Topic 的 `sessions` 中不再有它，且其他会话继续收到消息。

### 路由与 Topic 子系统

Hub 和 Topic 的分工可以用一句话概括：Hub 决定“Topic 在不在、要不要创建”，Topic 决定“这条消息能不能发、发给谁”。Hub 的核心 `run` 循环是单 goroutine 的生命周期入口，Topic 是单 goroutine 的消息状态机；少量离线元数据与用户状态操作会另起 goroutine。

#### Hub

**用途与边界**：`Hub` 持有 `topics *sync.Map`、Topic 计数和多条请求通道：`join`、`routeCli`、`routeSrv`、`meta`、`unreg`、`userStatus`。它不解析消息内容，也不做权限判断；它只做“按名字找 Topic，找不到就创建或加载，找到就把请求投进去”。Topic 的 `perUser`、`lastID`、`sessions` 都不在 Hub 里。

| 通道 | 触发 | 处理 | 失败行为 |
| --- | --- | --- | --- |
| `join` | Session 的 `{sub}` 或集群代理的 join | 本地已加载则投 `t.reg`；未加载则创建暂停态 Topic，`go topicInit` | `join` 队列满回 503；Topic 初始化失败则移除缓存并拒绝在途请求 |
| `routeCli` | 未订阅会话的 `{pub}` 或 `{note}` | 找到目标 Topic 后投 `dst.clientMsg` | Topic 未知时，非 `{note}` 回 202 以隐藏 Topic 是否存在；`{note}` 静默丢弃 |
| `routeSrv` | 其他组件产生的 `{info}`、`{pres}` | 本地 Topic 投 `serverMsg`；远端 Topic 走集群路由 | 队列满只记日志，消息可能丢失 |
| `meta` | 未 attach 的 `{get}`、`{set}` | 起 goroutine 走离线元数据回复 | 失败回对应错误 |
| `unreg` | Topic 空闲、删除、迁移 | 删除缓存或停止用户的所有 Topic | 删除失败会恢复暂停态并回错误 |

图 5 画出 `join` 的分支：先查本地缓存，再决定“创建并初始化”还是“投递 reg 通道”。

```mermaid
flowchart TD
    accTitle: 订阅请求如何进入 Topic
    J([sub 请求]):::entry --> H{本地已加载}:::core
    H -->|否| C[[创建并初始化]]:::async
    H -->|是| R[投递 reg 通道]:::core
    C --> L[从 Store 加载]:::store
    L --> R
    R --> A{准入通过}:::warn
    A -->|是| S([挂接会话]):::ok
    A -->|否| E[ctrl 拒绝]:::danger
```

创建路径有一个容易被忽略的细节：Topic 先以 `paused` 状态放进 `sync.Map`，再启动 `topicInit`。这样并发的第二个 `{sub}` 不会看到“半个 Topic”，而是看到暂停态并得到 locked 响应；初始化失败时，Hub 用 `topicDel` 把它移除，并把还在 `reg` 里的请求重新送回 `hub.join`。

```go
// server/hub.go:181 — Hub.run 的 join 分支（节选）
t := h.topicGet(join.RcptTo)
if t == nil {
    t = &Topic{
        name:      join.RcptTo,
        xoriginal: join.Original,
        isProxy:   globals.cluster.isRemoteTopic(join.RcptTo),
        // ... 其余通道与缓存初始化
    }
    // 先置 paused，防止初始化期间被并发请求看到半成品
    t.markPaused(true)
    // 先放入缓存，避免两个并发 join 创建两个 Topic
    h.topicPut(join.RcptTo, t)
    go topicInit(t, join, h)
} else {
    // 已有 Topic：由 Topic 自己检查准入
    t.reg <- join
}
```

**设计与实践**：核心设计是“缓存先占位、初始化后放行”。不变量是同一个 Topic 名字在 Hub 里最多只有一个实例；防住的是并发创建导致的重复 Topic 和双份广播。可迁移实践：适用条件是按 key 分区的内存对象需要懒加载；代价是初始化期间必须能拒绝或排队请求；更简单的替代是启动时一次性加载全部 Topic；最小契约是 `topicPut` 先于 `topicInit`、初始化失败必须 `topicDel`、在途请求必须重投或拒绝；边界测试是并发 10 个 `{sub}` 到同一个不存在的 Topic，断言只创建一个 Topic，其余请求要么成功挂接，要么收到明确错误。

#### Topic

**用途与边界**：`Topic` 是一个隔离的通信通道。它保存 `name`、类别、`lastID`、`delID`、访问模式、`perUser`、`sessions`、`currentCall` 等状态，并拥有六条核心输入通道：`clientMsg`、`serverMsg`、`meta`、`reg`、`unreg`、`supd`。`runLocal` 在一个 goroutine 里 `select` 这些通道；初始化完成后，所有对 `perUser`、`sessions`、`lastID` 的写都发生在这个 goroutine 内。

| 入口 | 触发 | 处理 | 失败行为 |
| --- | --- | --- | --- |
| `handlePubBroadcast` | 已订阅会话的 `{pub}` | 检查 inactive、read-only、通话条件，调用 `saveAndBroadcastMessage` | 暂停回 locked；只读回 permission denied；保存失败回 unknown，不广播 |
| `handleNoteBroadcast` | `{note}` 已读、输入状态等 | 校验 `seq` 不超过 `lastID`，按权限过滤后广播 | 队列满回 503；未 attach 回“先 attach” |
| `handleMeta` | `{get}`、`{set}`、`{del}` | 分派到 `replyGetDesc`、`replySetSub`、`replyDelMsg` 等 | 权限或参数错误回对应 `{ctrl}` |
| `handleLeaveRequest` | `{leave}` 或会话断开 | 移除会话；`unsub=true` 时删除订阅 | 最后一个会话离开后启动 4 秒空闲计时 |
| `handlePresence` | 服务端产生的 `{pres}` | 按 `SingleUser`、`ExcludeUser`、`FilterIn` 过滤后广播 | 队列满则断开慢会话 |

图 6 画出 Topic 的状态归属：`perUser` 是“用户级权限与已读位置”，`perSessionData` 是“会话级挂接信息”；运行期两者都只被 `run` 循环写，初始化阶段的 `perUser` 由 `topicInit` 填充。

```mermaid
classDiagram
    accTitle: Topic 的状态归属
    class Topic {
        +name string
        +cat TopicCat
        +lastID int
        +sessions map
        +perUser map
        +accessAuth AccessMode
        +accessAnon AccessMode
        +run(hub)
        +registerSession(msg)
        +broadcastToSessions(msg)
    }
    class perUserData {
        +modeWant AccessMode
        +modeGiven AccessMode
        +readID int
        +recvID int
        +online int
        +isChan bool
    }
    class perSessionData {
        +uid Uid
        +isChanSub bool
    }
    Topic *-- perUserData : perUser
    Topic *-- perSessionData : sessions
```

`Topic.lastID` 是普通 `int`，不是原子变量；初始化完成后它只有一个 goroutine 写，所以能安全读写。`Topic.status` 反过来用原子位图，因为 `isInactive`、`isReadOnly` 会被其他 goroutine 读。这个对比说明：不是所有共享状态都要加锁，先把状态收进一个所有者，再把跨线程可见性降到几个原子标志。

发布路径是理解 Topic 的核心。它先检查写权限，再调用 Store 保存，保存成功后才推进 `lastID`、回 202 并广播。

```go
// server/topic.go:1118 — saveAndBroadcastMessage（节选）
if !(pud.modeWant & pud.modeGiven).IsWriter() {
    msg.sess.queueOut(ErrPermissionDenied(msg.Id, t.original(asUid), msg.Timestamp))
    return types.ErrPermissionDenied
}

if err, unreadUpdated := store.Messages.Save(
    &types.Message{
        ObjHeader: types.ObjHeader{CreatedAt: msg.Timestamp},
        SeqId:     t.lastID + 1,
        Topic:     t.name,
        From:      asUid.String(),
        Head:      head,
        Content:   content,
    }, attachments, (pud.modeGiven & pud.modeWant).IsReader()); err != nil {
    // 保存失败：不推进 lastID，也不广播
    msg.sess.queueOut(ErrUnknown(msg.Id, t.original(asUid), msg.Timestamp))
    return err
}

t.lastID++
t.touched = msg.Timestamp

if msg.Id != "" && msg.sess != nil {
    reply := NoErrAccepted(msg.Id, t.original(asUid), msg.Timestamp)
    reply.Ctrl.Params = map[string]any{"seq": t.lastID}
    msg.sess.queueOut(reply)
}

// 然后构造 {data}，广播给订阅会话
```

**设计与实践**：核心设计是“Topic 是单写者，保存成功才提交内存序号”。不变量是 `lastID` 只增不减、只在保存成功后前进；重载时以 `topics.seqid` 为准；防住的是“先广播后落库”导致客户端看到无法从历史中恢复的消息。可迁移实践：适用条件是按 key 排序的消息流；代价是每个 Topic 一个 goroutine；更简单的替代是数据库自增序号加事务；最小契约是序号只在保存成功后前进、广播只发生在提交后、失败不改变内存状态；边界测试是让 Store 返回错误，断言 `lastID` 不变、没有 `{data}` 发出、客户端收到错误。

**子系统设计与实践**：Hub 负责“找到或创建 Topic”，Topic 负责“准入、保存、广播”。两者共同保证 ==同一个 Topic 的请求串行进入同一个 goroutine==。可迁移实践：适用条件是按会话或房间分片；代价是 Topic 数量多时 goroutine 数量上升；更简单的替代是用全局锁或单队列；最小契约是 Hub 只做索引、Topic 只做状态、两者用带缓冲通道交接；边界测试是并发向同一 Topic 发送 100 条消息，断言 `seq` 连续且每个订阅者收到的顺序一致。

### 持久化与扩展子系统

持久化层解决的问题是“把 Topic 的内存状态变成可恢复的数据库行”，同时不让上层依赖某一种数据库方言。Tinode 用 `store.Store` 做生命周期与扩展注册表，用 `adapter.Adapter` 做 CRUD 契约，用多个 mapper 单例把业务调用转成 adapter 方法。

#### Store 与适配层

**用途与边界**：`PersistentStorageInterface` 只包含打开/关闭、版本迁移、UID 生成、统计以及 auth/validator/media 查询；真正的用户、Topic、订阅、消息、设备、文件 CRUD 在 `adapter.Adapter` 里。`messagesMapper.Save` 是消息写入的业务门面：它先 `TopicUpdateOnMessage` 更新 `topics.seqid` 与 `touchedat`，再 `MessageSave` 插入消息。

| mapper | 典型方法 | 作用 |
| --- | --- | --- |
| `Users` | `Create`、`Get`、`UpdateTags` | 账号、标签、凭据 |
| `Topics` | `Get`、`Create`、`CreateP2P`、`Delete` | Topic 元数据、订阅计数、软删/硬删 |
| `Subs` | `Create`、`Get`、`Update` | 用户与 Topic 的订阅关系、`ModeWant`、`ModeGiven`、已读位置 |
| `Messages` | `Save`、`GetAll`、`DeleteList` | 消息插入、历史查询、删除范围 |
| `Devices` | `Upsert`、`GetAll`、`Delete` | 推送设备 |
| `Files` | `LinkAttachments`、`Get` | 大文件元数据与附件关联 |

图 7 画出接口边界。`PersistentStorageInterface` 与 `Adapter` 都是接口；`storeObj` 与 `messagesMapper` 是业务侧实现；`postgresAdapter` 对应源码中 `server/db/postgres` 包里的未导出 `adapter` 类型，图中省略了它的成员。

```mermaid
classDiagram
    accTitle: 存储适配层的接口边界
    class PersistentStorageInterface {
        <<interface>>
        +Open(workerId, conf)
        +GetAuthHandler(name)
        +GetMediaHandler()
    }
    class Adapter {
        <<interface>>
        +TopicUpdateOnMessage(topic, msg)
        +MessageSave(msg)
        +TopicGet(topic)
        +TopicCreateP2P(initiator, invited)
    }
    class storeObj
    class postgresAdapter
    class messagesMapper {
        +Save(msg, attachments, read)
    }
    PersistentStorageInterface <|.. storeObj
    Adapter <|.. postgresAdapter
    messagesMapper ..> Adapter : 调用
```

类型系统保证了 adapter 实现齐全，但不保证两条 SQL 的原子性。`TopicUpdateOnMessage` 与 `MessageSave` 各自使用 `a.getContext()`，不是同一个事务；这是理解 Tinode 消息持久化的关键边界。

```go
// server/store/store.go:682 — messagesMapper.Save（节选）
func (messagesMapper) Save(msg *types.Message, attachmentURLs []string, readBySender bool) (error, bool) {
    msg.InitTimes()
    msg.SetUid(Store.GetUid())
    // 先更新 topic 的 seqid 与 touchedat
    err := adp.TopicUpdateOnMessage(msg.Topic, msg)
    if err != nil {
        return err, false
    }

    // 再插入消息；两条语句不在同一个事务里
    err = adp.MessageSave(msg)
    if err != nil {
        return err, false
    }

    // ... 已读位置与附件关联，失败只记日志
}
```

消息序号的唯一性由数据库兜底。MySQL schema 在 `messages` 上建了 `(topic, seqid)` 唯一索引；PostgreSQL 的 DDL 内嵌在 adapter 里，约束相同。

```sql
-- server/db/mysql/schema.sql:150 — messages 表（节选）
CREATE TABLE messages(
    id          INT NOT NULL AUTO_INCREMENT,
    createdat   DATETIME(3) NOT NULL,
    updatedat   DATETIME(3) NOT NULL,
    deletedat   DATETIME(3),
    delid       INT DEFAULT 0,
    seqid       INT NOT NULL,
    topic       CHAR(25) NOT NULL,
    `from`      BIGINT NOT NULL,
    head        JSON,
    content     JSON,

    PRIMARY KEY(id),
    FOREIGN KEY(topic) REFERENCES topics(name),
    UNIQUE INDEX messages_topic_seqid (topic, seqid)
);
```

提交顺序带来一个真实的故障窗口：如果 `UPDATE topics` 成功、`INSERT messages` 失败，`t.lastID` 不会前进，同一进程的下一次发布会重用同一个 `seq`，通常可以自愈；但如果 Topic 在这之间被卸载或进程重启，`lastID` 会从 `topics.seqid` 恢复为已经前进的值，下一条消息使用 `N+1`，`N` 成为永久空洞。源码没有补偿任务，也没有把两条语句包进事务。

| 失败窗口 | 直接结果 | 恢复方式 |
| --- | --- | --- |
| `UPDATE topics` 失败 | 没有插入消息，`lastID` 不变 | 客户端重试，重新分配同一个 `seq` |
| `UPDATE` 成功、`INSERT` 失败 | 数据库 `seqid` 已前进，消息不存在 | 同进程重试可自愈；重载或重启后留下空洞 |
| `INSERT` 唯一键冲突 | `lastID` 不变，持续冲突 | 需要重新加载 Topic 或人工修复 `topics.seqid` |
| `INSERT` 成功、进程崩溃 | 消息已存在，`topics.seqid` 已更新 | 重载后从 `topics.seqid` 恢复；广播丢失由客户端拉历史补 |

P2P Topic 的创建走了另一个事务：PostgreSQL 与 MySQL 的 `TopicCreateP2P` 都在一个事务里插入两个订阅，再插入 Topic。MongoDB 与 RethinkDB 的 `(topic, seqid)` 唯一约束是否等价，材料未说明。群组 Topic 的创建则由 `store.Topics.Create` 先写 Topic，再写创建者订阅，两步不在同一事务。删除分两种：软删把 Topic 标成 `StateDeleted` 并给订阅写 `deletedat`，消息与 `seq` 保留；硬删才物理删除订阅、消息、`dellog` 和 Topic。

扩展点是编译期注册表，不是数据库 adapter：auth 用 `store.RegisterAuthScheme`，push 用 `push.Register`，media 用 `store.RegisterMediaHandler`。这三个注册表都由 `main.go` 的空白导入触发 `init()`，配置阶段再按名字选中实现。重复注册或空注册会 panic，属于启动期失败。

**设计与实践**：核心设计是“业务门面 + 方言 adapter + 数据库唯一约束”。不变量是 `(topic, seqid)` 唯一、`lastID` 只从 `topics.seqid` 恢复；防住的是同一 Topic 内出现两个相同序号的消息。可迁移实践：适用条件是需要支持多种数据库；代价是两条写语句的原子性要自己补；更简单的替代是把序号交给数据库自增并只保留一个写者；最小契约是 `seq` 由 Topic 分配、唯一索引必须存在、失败不能推进内存序号；边界测试是在 `UPDATE` 与 `INSERT` 之间注入失败并重启，断言能从 `topics.seqid` 恢复且客户端能发现空洞。

**子系统设计与实践**：Store 只做持久化与扩展注册，Topic 只做内存状态与提交顺序。两者共同保证 ==消息对订阅者可见之前已经可以被历史查询读到==。可迁移实践：适用条件是需要历史消息与多设备同步；代价是写放大与两条 SQL 的窗口；更简单的替代是只保留内存历史；最小契约是唯一索引、单写者分配序号、从 Topic 元数据恢复 `lastID`；边界测试是发布失败后重新加载 Topic，断言新消息的 `seq` 不会与已存在消息冲突。

### 集群代理子系统

集群层解决的问题是“Topic 的状态在某一台机器上，但客户端可能连在另一台机器上”。Tinode 不让所有节点共享 Topic 内存，而是用 ring hash 选出一个 master，其他节点为远端 Topic 创建代理 Topic，把请求转给 master。

#### Cluster 与代理 Topic

**用途与边界**：`Cluster` 持有节点表、`ring *rh.Ring`、inbound listener 和代理事件队列。代理 Topic 的 `isProxy` 为 true，`masterNode` 记录 ring 选出的节点；它不持久化消息，不生成 `seq`，只跟随 master 的 `seq`，只把 `reg`、`clientMsg`、`meta`、`unreg`、`supd` 等转成 `ClusterReq`，再把 `ClusterResp` 投回本地会话。master 侧的 `TopicMaster` 为每个“代理 Topic + 源节点”维护一个 **MULTIPLEX** 会话（频道按 `chnX`/`grpX` 例外），并为每个远端请求构造一个临时的 **PROXY** 会话。

| 请求 | 代理入口 | master 处理 | 响应路径 |
| --- | --- | --- | --- |
| join | `runProxy` 的 `t.reg` | `hub.join`，走正常订阅准入 | `ClusterResp` 回到代理 Topic，`OrigReqType=Join` 时 `addSession` |
| broadcast | `runProxy` 的 `t.clientMsg` | `hub.routeCli`，由 master Topic 保存与广播 | `OrigSid="*"` 广播，代理 Topic 调 `broadcastToSessions` |
| meta | `runProxy` 的 `t.meta` | `t.meta`，读/写元数据 | 按 `OrigSid` 回给请求会话 |
| leave | `runProxy` 的 `t.unreg` | `t.unreg`，移除代理会话 | 成功时 `remSession`，无会话后启动 2 秒计时 |
| gone | `topicProxyGone` | 停止 multiplex 会话 | 无响应，属于拆除通知 |

图 8 画出远端 Topic 的请求链路，响应沿相反方向返回并在图 17 展开。ring 决定 master，Cluster RPC 负责跨节点，multiplex 负责把多用户请求压到一条通道，master Topic 仍然是唯一的序号与持久化写入者。

```mermaid
flowchart TD
    accTitle: 远端 Topic 的代理路径
    C([客户端]):::entry --> P[代理 Topic]:::core
    P -->|入队失败| X[502 拒绝]:::danger
    P --> R[Ring Hash]:::core
    R --> X2[Cluster RPC]:::async
    X2 --> MS[多路复用会话]:::async
    MS --> M[Master Topic]:::core
    M --> DB[(共享数据库)]:::store
```

源码中 ring 的每个节点有 20 个虚拟副本，`Get(topic)` 返回顺时针最近的节点；`Signature()` 是对副本哈希与节点名的 FNV-128a 摘要，节点集合变化时签名变化，master 用它拒绝过期代理。

```go
// server/cluster.go:482 — Cluster.TopicMaster（节选）
var msid string
if msg.CliMsg != nil && types.IsChannel(msg.CliMsg.Original) {
    msid = msg.CliMsg.Original
} else {
    msid = msg.RcptTo
}
// 同一代理 Topic + 同一源节点复用同一个 multiplex 会话
msid += "-" + msg.Node
msess := globals.sessionStore.Get(msid)

if msg.Gone {
    node.stopMultiplexingSession(msess)
    return nil
}

if msg.Signature != c.ring.Signature() {
    // ring 已变化，拒绝按旧映射发来的请求
    *rejected = true
    return nil
}

if msess == nil {
    var count int
    msess, count = globals.sessionStore.NewSession(node, msid)
    node.lock.Lock()
    node.msess[msid] = struct{}{}
    node.lock.Unlock()
    msess.proxiedTopic = msg.RcptTo
}

// Sess 为 nil 时用于 UA 变更等无会话请求
var sess *Session
if msg.Sess != nil {
    sess = &Session{
        proto: PROXY,
        multi: msess,
        sid:   msg.Sess.Sid,
        uid:   msg.Sess.Uid,
        // ... 其余 UA、语言、背景会话字段
        proxyReq: msg.ReqType,
    }
}
```

响应方向由 `clusterWriteLoop` 组装 `ClusterResp`。广播响应的 `OrigSid` 是 `"*"`，定向响应则带远端 `sid`；代理侧按 `OrigSid` 找到本地会话，按 `OrigReqType` 更新代理 Topic 的会话表。

```go
// server/topic_proxy.go:218 — proxyMasterResponse（节选）
sess := globals.sessionStore.Get(msg.OrigSid)
if sess == nil {
    logs.Warn.Printf("proxy topic[%s]: session %s not found; already terminated?", t.name, msg.OrigSid)
}
switch msg.OrigReqType {
case ProxyReqJoin:
    if sess != nil && msg.SrvMsg.Ctrl != nil && msg.SrvMsg.Ctrl.Code < 300 {
        sess.sessionStoreLock.Lock()
        if session := globals.sessionStore.Get(msg.OrigSid); session != nil {
            // 只有订阅成功才在代理侧挂接会话
            t.addSession(session, msg.SrvMsg.uid, types.IsChannel(msg.SrvMsg.Ctrl.Topic))
            session.addSub(t.name, &Subscription{
                broadcast: t.clientMsg,
                done:      t.unreg,
                meta:      t.meta,
                supd:      t.supd,
            })
        }
        sess.sessionStoreLock.Unlock()
        killTimer.Stop()
    }
case ProxyReqLeave:
    // 成功离开后移除会话；没有会话则启动 2 秒空闲计时
    if sess != nil && msg.SrvMsg.Ctrl != nil && msg.SrvMsg.Ctrl.Code < 300 {
        t.remSession(sess, sess.uid)
    }
}
if sess != nil {
    sess.queueOut(msg.SrvMsg)
}
```

**设计与实践**：核心设计是“ring 选主 + 代理 Topic + multiplex 会话”。不变量是同一 Topic 在稳定状态下只有一个 master、代理 Topic 不生成 `seq`、普通 Topic 的每个代理 Topic 到每个源节点只有一个 multiplex 会话；防住的是多节点同时写同一个 Topic 的序号。可迁移实践：适用条件是 Topic 数量大、单机放不下或需要故障隔离；代价是跨节点多一跳 RPC、代理状态与 master 状态可能短暂不一致；更简单的替代是单节点或共享数据库分片；最小契约是 ring 签名可校验、请求带源会话标识、响应按源 `sid` 回到正确连接；边界测试是让一个节点失联，断言代理 Topic 收到 502 或被关闭，客户端重连后能在新 master 上重新订阅。

**子系统设计与实践**：Cluster 负责选主与传输，代理 Topic 负责本地会话聚合，master Topic 负责真正的状态与持久化。三者共同保证 ==同一 Topic 在稳定状态下的写路径只有一个 master==。可迁移实践：适用条件是跨节点按 key 路由；代价是 RPC 失败与 ring 变更的补偿逻辑；更简单的替代是用共享数据库行锁选主；最小契约是 master 校验 ring 签名、代理不落库、响应带请求类型与源会话；边界测试是在请求发出后立刻 rehash，断言旧签名请求被拒绝，客户端能重新加入。

## 核心运行链路

下面沿用图 1、图 2 的组件名，从真实入口追到客户端可见的结果。每条链路都标出同步等待、异步交接和状态提交点；没有源码证据的恢复分支会明确写“材料未说明”。

### 启动、握手与首次订阅

图 9 从 WS 入口建连后的会话视角追到第一次 `{sub}` 成功；WS 升级与 API key 校验已在图 3 说明。Alice 的客户端先发 `{hi}` 协商版本，再发 `{login}` 获得身份，最后用 `{sub}` 创建或加入群。

```mermaid
sequenceDiagram
    accTitle: 首次连接、握手与订阅
    participant C as 客户端
    participant S as 会话
    participant H as Hub
    participant T as Topic
    participant D as 存储
    Note over C,S: WS 入口与 API key 校验见图 3
    C->>S: 建连并 hi 版本
    S-->>C: ctrl 版本参数
    C->>S: login 凭证
    S-->>C: ctrl 令牌
    C->>S: sub 主题
    S->>H: join 请求
    alt 主题未加载
        H->>T: 创建并初始化
        T->>D: 读取主题
        D-->>T: 主题快照
    else 主题已加载
        H->>T: 投递 reg
    end
    T->>T: 校验 want 与 given
    T-->>S: ctrl 成功
    S-->>C: ctrl 含 acs
```

这条链路有三个同步点和一个异步交接点。同步点是 API key 校验与 WebSocket 升级、`{hi}` 的版本检查、`{login}` 的认证；异步交接点是 `subscribe` 把请求放进 `hub.join`，Topic 初始化与准入在另一个 goroutine 完成。`subscribe` 在投递前执行 `inflightReqs.Add(1)`，Topic 在 `registerSession` 收尾时 `Done()`，因此同一 Session 的第二个 `{sub}` 会等第一个完成后再进入。

`{hi}` 是硬门槛：`dispatch` 用 `checkVers` 包裹 `{login}`、`{sub}`、`{pub}`、`{get}`、`{set}`、`{del}`、`{acc}` 等需要版本的处理器，`s.ver == 0` 时直接回 409 “command out of sequence”；`{note}` 是例外，未握手时静默忽略。`{hi}` 第一次设置 `s.ver`，之后只能发送相同版本；改版本同样回 409。`{login}` 成功后才写 `s.uid` 与 `s.authLvl`，没有身份的 `{sub}` 会被 `checkUser` 拒绝。

首次订阅的状态提交顺序是：`thisUserSub` 先写 `store.Subs.Create`，`subscriptionReply` 再判断 `modeChanged.Mode`（即 `given & want`）是否含 `J`，通过后 `sess.addSub` 把 `Subscription` 挂到 Session，`t.addSession` 把 Session 挂到 Topic，最后回 `{ctrl}`。如果数据库写失败，不会挂接；如果 Topic 在初始化阶段失败，`topicInit` 会移除缓存、拒绝在途请求，`inflightReqs` 也不会泄漏。

| 失败点 | 客户端看到 | 责任方与恢复 |
| --- | --- | --- |
| API key 无效 | HTTP 403，未升级 | 入口拒绝；客户端换 key，不重试同一连接 |
| 首帧不是 `{hi}` 或版本过低 | `{ctrl}` 409 或版本不支持 | Session 拒绝；客户端重新握手 |
| `hub.join` 或 `t.reg` 队列满 | `{ctrl}` 503 | Hub/Topic 拒绝；客户端退避重试 |
| Topic 不存在或初始化失败 | `{ctrl}` 4xx/5xx | Hub 移除缓存；客户端检查 Topic 名或重新创建 |
| 订阅写库失败 | `{ctrl}` 5xx | Topic 不挂接；客户端重试，需保证 `{sub}` 幂等 |

版本门槛本身是一段很小的闭包，但它决定了所有业务处理器是否会被调用。

```go
// server/session.go:513 — dispatch 的版本门槛（节选）
checkVers := func(handler func(*ClientComMessage)) func(*ClientComMessage) {
    return func(m *ClientComMessage) {
        if s.ver == 0 {
            logs.Warn.Println("s.dispatch: {hi} is missing", s.sid)
            s.queueOut(ErrCommandOutOfSequence(m.Id, m.Original, msg.Timestamp))
            return
        }
        handler(m)
    }
}
```

### 发布、持久化与扇出

图 10 是主成功路径：Alice 的 `{pub}` 进入 Topic，Topic 先保存，再回 202 与 `seq`，最后把 `{data}` 推给 Bob 等订阅者。图中只画 Bob 一个订阅者，Carol 的慢队列在图 14 展开。保存失败时走独立分支，不广播。

```mermaid
sequenceDiagram
    accTitle: 发布消息的持久化与扇出
    participant C as 客户端
    participant S as 会话
    participant T as Topic
    participant M as 存储层
    participant B as Bob
    C->>S: pub 消息
    S->>T: 投递广播通道
    T->>M: Save 消息
    M->>M: 更新序号后插入
    alt 保存成功
        M-->>T: 成功
        T->>T: lastID 前进
        T-->>C: ctrl 202 与 seq
        T->>B: data 推送
    else 保存失败
        M-->>T: 返回错误
        T-->>C: ctrl 500
    end
```

`publish` 只允许已订阅的会话发布（`sys` 例外）；它把消息投进 `sub.broadcast`（即 Topic 的 `clientMsg`），队列满时立刻回 503。Topic 的 `handlePubBroadcast` 还会检查 `isInactive`、`isReadOnly` 和通话条件；这些检查都在保存之前。

真正的提交点是 `store.Messages.Save` 返回成功。之后 `t.lastID++`，回 `NoErrAccepted`（202）并把 `seq` 放进 `params`，再调用 `broadcastToSessions`。因此客户端看到 202 时，消息已经可以被 `{get what="data"}` 读到；但 202 不代表所有订阅者都已收到，只代表 master 已接受并完成本地提交。

发送失败不回溯数据库：`broadcastToSessions` 对每个会话调用 `queueOut`，失败就加入 `dropSessions`，随后 `unregisterSession`。消息仍在库里，Bob 可以继续收到，Carol 需要重连并用 `seq` 补历史。

`publish` 没有幂等检查。源码里只有一行 `// TODO(gene): Check for repeated messages with the same ID`；客户端 `id` 被原样回显，但服务端不把它当去重键。==重试可能产生两条内容相同、`seq` 不同的消息==，这是使用 Tinode 时必须知道的边界。

```go
// server/session.go:685 — publish（节选）
func (s *Session) publish(msg *ClientComMessage) {
    // TODO(gene): Check for repeated messages with the same ID
    // ... expandTopicName 与 sender 头处理
    if sub := s.getSub(msg.RcptTo); sub != nil {
        select {
        case sub.broadcast <- msg:
        default:
            // 队列满不阻塞，直接告诉客户端稍后重试
            s.queueOut(ErrServiceUnavailableReply(msg, msg.Timestamp))
        }
    } else {
        s.queueOut(ErrAttachFirst(msg, msg.Timestamp))
    }
}
```

### 集群中的订阅与发布

图 11 把 Alice 的接入节点与群 master 分开。代理 Topic 收到 `{sub}` 后，不同步调用 master，而是把请求放进每节点一个的发送队列；真正的 `Cluster.TopicMaster` 在另一个 goroutine 里同步执行。master 处理完后，响应再异步回到代理节点。

```mermaid
sequenceDiagram
    accTitle: 跨节点订阅与发布
    participant C as 客户端
    participant P as 代理 Topic
    participant R as Cluster RPC
    participant X as 多路复用
    participant M as Master Topic
    C->>P: sub 请求
    P->>R: route join
    R->>M: TopicMaster
    M->>X: 查找或创建
    X-->>M: multiplex 会话
    M->>M: 构造代理会话
    M->>M: 校验签名与 ACL
    M-->>P: ctrl 响应
    P-->>C: ctrl 成功
    C->>P: pub 消息
    P->>R: route broadcast
    R->>M: TopicMaster
    M->>M: 保存并分配 seq
    M-->>P: data 广播
    P-->>C: data 回显
```

这条链路要区分三种“成功”。第一，`proxyToMasterAsync` 返回 nil 只表示请求进了 `p2mSender`，不表示 master 已处理；第二，`Cluster.TopicMaster` 的 RPC 返回只带一个 `rejected` 布尔值，真正的业务响应走 `Cluster.TopicProxy`；第三，代理节点把 `ClusterResp` 写进 `t.proxy` 是非阻塞的，通道满会丢弃并只记日志。

`TopicMaster` 先用 `msid = RcptTo + "-" + Node` 找 multiplex 会话，普通 Topic 每个“代理 Topic + 源节点”只有一个；频道请求用 `CliMsg.Original` 区分 `chnX` 与 `grpX`，因此频道可能有两个辅助会话。签名不匹配时置 `rejected=true`；`p2mSenderLoop` 把它转成 “topic master node out of sync” 错误，但只记日志，客户端不会自动收到 502。

响应分流看 `OrigSid`：`"*"` 是广播，代理 Topic 更新 `lastID` 后调 `broadcastToSessions`；否则按 `OrigSid` 找本地会话，再用 `OrigReqType` 决定是否 `addSession`、`remSession`。如果本地会话已经断开，响应只记日志，不会重投。

失败恢复的责任方要分清：代理节点只负责“请求有没有成功入队”；master 处理失败不会自动回一个 502；`masterToProxyAsync` 失败会关闭 multiplex 会话，代理侧没有对应通知；ring 变化时 leader 触发 rehash，Hub 关闭 `isProxy` 翻转的 Topic，并向会话发 `{pres what="term"}`，客户端必须重新订阅。源码没有“自动把订阅迁移到新 master”的逻辑；客户端如何选择重连节点、退避多久，属于客户端实现，服务端协议未规定，材料未说明。

响应方向的关键代码在 `clusterWriteLoop`：它决定 `OrigSid` 是广播星号还是远端会话 ID，然后以 fire-and-forget 方式发回代理节点。

```go
// server/cluster.go:1199 — clusterWriteLoop（节选）
// msg 来自 case msg := <-sess.send
srvMsg := msg.(*ServerComMessage)
response := &ClusterResp{SrvMsg: srvMsg}
if srvMsg.sess == nil {
    response.OrigSid = "*"
} else {
    response.OrigReqType = srvMsg.sess.proxyReq
    response.OrigSid = srvMsg.sess.sid
    srvMsg.AsUser = srvMsg.sess.uid.UserId()
    switch srvMsg.sess.proxyReq {
    case ProxyReqBroadcast, ProxyReqNone:
        if srvMsg.Data != nil || srvMsg.Pres != nil || srvMsg.Info != nil {
            // 广播响应交给代理节点分发给所有本地会话
            response.OrigSid = "*"
        }
    }
}
if err := sess.clnode.masterToProxyAsync(response); err != nil {
    return
}
```

### 断线后的补洞

图 12 解释长轮询的“一次响应一条消息”模型，以及会话过期后的补洞路径。WebSocket 的差别只在传输：重连后要重新 `{hi}`、`{login}`、`{sub}`，补洞仍然靠 `seq` 与历史查询。

```mermaid
sequenceDiagram
    accTitle: 长轮询断线后的补洞
    participant C as 客户端
    participant L as 长轮询入口
    participant S as 会话
    participant D as 存储
    C->>L: 首次请求
    L-->>C: 201 与 sid
    C->>L: 带 sid 轮询
    L->>S: 等待一条消息
    S-->>L: data 或超时
    L-->>C: 响应
    C->>L: 断线后带 sid 重连
    alt 会话未过期
        L->>S: 继续投递
        S-->>L: 队列中的消息
    else 会话已过期
        L-->>C: 403
        C->>S: 重新订阅
        C->>S: get data 补历史
        S->>D: 读取历史
        D-->>S: 消息
        S-->>C: data
    end
```

长轮询会话的存活窗口是 `idleSessionTimeout + 15s`，即 70 秒；`writeOnce` 最多等 `pingPeriod`（约 49.5 秒）就返回空响应。会话在 `SessionStore` 里按最后访问时间排序，过期清理发生在 `NewSession` 扫描 LRU 时，因此是惰性清理，不是后台定时器。

如果客户端在 70 秒内带着 `sid` 回来，`send` 队列里尚未投递的消息会继续被拉走；队列上限是 128，超过后 `queueOut` 失败，WS 会断开、LP 的本次投递也会失败。如果会话已经过期，服务端回 403，客户端必须重新建会话、重新 `{sub}`，再用 `{get what="data", data:{since:lastSeq}}` 从数据库补历史。

==长轮询不是可靠队列==：它只是“把 Session 的发送队列按 HTTP 响应分段拉走”。消息的可靠性来自数据库与 `seq`，不是来自长轮询连接本身。把长轮询当消息队列做离线推送，会在会话过期或队列满时丢消息。

```go
// server/hdl_longpoll.go:72 — writeOnce（节选）
case <-time.After(pingPeriod):
    // 超时返回空响应，客户端必须重新发起长轮询
    if _, err := wrt.Write([]byte{}); err != nil {
        logs.Err.Println("longPoll: writeOnce: timout", sess.sid, err)
    }
    return
case <-req.Context().Done():
    // HTTP 请求取消或连接断开；会话仍留在 SessionStore 里
    return
```

### Topic 生命周期

图 13 是 Topic 的状态机。所有状态转换都由 Hub、`topicInit` 或 Topic 的 `run` 循环触发，`status` 用原子位图保存 `loaded`、`paused`、`markedDeleted`、`readOnly` 四个标志。

```mermaid
stateDiagram-v2
    accTitle: Topic 从初始化到注销
    state "初始化" as Init
    state "活跃" as Active
    state "空闲计时" as Idle
    state "只读" as ReadOnly
    state "已注销" as Gone
    [*] --> Init
    Init --> Active: 初始化成功
    Init --> Gone: 初始化失败
    Active --> Idle: 最后会话离开
    Idle --> Active: 新订阅
    Idle --> Gone: 4 秒超时
    Active --> ReadOnly: 用户停用
    ReadOnly --> Active: 用户恢复
    Active --> Gone: 删除或迁移
    Gone --> [*]
```

| 状态 | 进入条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 初始化 | Hub 创建 Topic 后立即 `markPaused(true)` | 所有请求被拒绝或排队，等待存储加载 | 等待 `topicInit` 完成；不要并发投递 |
| 活跃 | 初始化成功并 `markPaused(false)` | 可订阅、发布、广播、读写元数据 | `sub`、`pub`、`get`、`set`、`leave` |
| 空闲计时 | 最后一个会话离开，`killTimer.Reset(4s)` | 仍可被新订阅救回；master 不立刻销毁 | 新 `sub` 停止计时；否则等待超时 |
| 只读 | 用户被停用，`markReadOnly(true)` | 拒绝发布，保留读取与历史 | 等待用户恢复；管理员可删除 |
| 已注销 | 初始化失败、空闲超时、删除、rehash | `t.done` 关闭，会话被 detach，缓存移除 | 客户端重连并重新订阅；集群场景等待新 master |

初始化状态是最容易被低估的边界：Topic 在 `paused` 状态下已经放进 Hub 的 `sync.Map`，所以并发的第二个订阅不会创建第二个 Topic，而是看到 locked 响应。初始化成功后，`topicInit` 先把首个 `join` 放回 `t.reg`，再 `markPaused(false)`，最后 `go t.run(h)`；`runLocal` 从 `reg` 通道取出请求，进入正常准入流程。这个顺序保证“放行”发生在 run 循环启动之后，不会出现请求被放行后丢失的窗口；请求最多在 `reg` 缓冲里等到 run 启动。

删除路径分软删和硬删。软删把 Topic 标成 `StateDeleted`，给订阅写 `deletedat`，保留消息与 `seq`；硬删在事务里删除订阅、消息、`dellog`、标签和 Topic 本身。rehash 路径不删除数据，只让 Topic 退出本节点并把会话 detach；客户端收到的 `{pres what="term"}` 是“这个代理不再服务”的信号，不是“群被删除”。

```go
// server/topic.go:343 — 最后一个会话离开后启动空闲计时（节选）
if len(t.sessions) == 0 && t.cat != types.TopicCatSys {
    t.killTimer.Reset(idleMasterTopicTimeout)
}

// server/topic.go:3854 — 原子位图切换暂停态
func (t *Topic) markPaused(pause bool) {
    t.statusChangeBits(topicStatusPaused, pause)
}
```

## 关键机制与设计取舍

以下四节把最能体现 Tinode 取舍的机制单独展开。每节先给图，再给源码片段，最后用短段说明不变量、竞态边界和影响。文中会区分“源码事实”和“设计推断”；推断处会明确标注，不把推断写成作者原意。

### 机制：单写者 Topic 与有界队列

图 14 回答一个问题：Topic 广播时，某个会话的队列满了会发生什么。

```mermaid
flowchart TD
    accTitle: Topic 广播时的背压路径
    A([Topic 广播]):::entry --> B{会话队列未满}:::core
    B -->|未满| C[写循环发送]:::async
    C --> D([客户端收到]):::ok
    B -->|已满| E[加入待断开列表]:::warn
    E --> F[注销会话]:::danger
    A --> G[(消息已落库)]:::store
```

源码的选择是“不阻塞、断开慢会话”。`broadcastToSessions` 对每个会话调用 `queueOut`，返回 false 就把会话放进 `dropSessions`，循环结束后统一 `unregisterSession`。

```go
// server/topic.go:1466 — broadcastToSessions（节选）
if !sess.queueOut(msgCopy) {
    logs.Warn.Printf("topic[%s]: connection stuck, detaching - %s", t.name, sess.sid)
    dropSessions = append(dropSessions, sess)
}

// ... 循环结束后统一移除，避免在遍历 map 时修改它
for _, sess := range dropSessions {
    t.unregisterSession(&ClientComMessage{sess: sess, init: false})
}
```

这里的关键因果是：Topic 的 `run` 循环同时服务所有订阅者，如果 `queueOut` 阻塞，一个 Carol 就会让 Bob 和序号提交一起停住。断开 Carol 的代价是她收不到当前这条 `{data}`，但消息已经落库，重连后可以用 `seq` 补。相比“把消息写进每个会话的磁盘队列”，这个方案实现简单、延迟低；代价是把补洞责任推给客户端，且断开动作比较激进。

::principle[把慢消费者隔离在会话队列，而不是 Topic 循环]

### 机制：先落库后广播的序号提交

图 15 把一条消息的提交拆成“分配、更新 Topic 序号、插入消息、广播”四步，并标出失败分支。

```mermaid
flowchart TD
    accTitle: 一条消息的序号提交路径
    A([pub 到达]):::entry --> B[分配 lastID 加一]:::core
    B --> C[(更新 Topic 序号)]:::store
    C --> D[(写入消息表)]:::store
    D --> E{插入成功}:::core
    E -->|是| F[广播并回 ctrl]:::ok
    E -->|否| G[回错误 保留 lastID]:::danger
    C -->|失败| G
    D -->|唯一键冲突| G
```

序号由 Topic 在内存里分配，不在数据库里自增。`types.Message.SeqId` 直接取 `t.lastID + 1`；adapter 只是把这个值写进 `topics.seqid` 和 `messages.seqid`。

```go
// server/db/postgres/adapter.go:2075 — TopicUpdateOnMessage（节选）
_, err := a.db.Exec(ctx,
    "UPDATE topics SET seqid=$1,touchedat=$2 WHERE name=$3",
    msg.SeqId, msg.CreatedAt, topic)

// server/db/postgres/adapter.go:2610 — MessageSave（节选）
var id int
err := a.db.QueryRow(ctx,
    `INSERT INTO messages(createdAt,updatedAt,seqid,topic,"from",head,content)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    msg.CreatedAt, msg.UpdatedAt, msg.SeqId, msg.Topic,
    store.DecodeUid(t.ParseUid(msg.From)), msg.Head, common.ToJSON(msg.Content)).Scan(&id)
```

源码事实是：两个方法各自用 `a.getContext()`，不是同一个事务；唯一索引 `(topic, seqid)` 兜底重复；`t.lastID` 只在 `store.Messages.Save` 返回 nil 后前进；Topic 重载时从 `topics.seqid` 恢复，不查 `MAX(messages.seqid)`。

| 关注点 | 当前实现 | 直接结果 |
| --- | --- | --- |
| 顺序 | 单写者分配 `lastID + 1` | 同一 Topic 的 `seq` 单调递增 |
| 持久化 | 先 `UPDATE topics`，再 `INSERT messages` | 两条语句之间不是原子操作 |
| 幂等 | 没有发布去重，`publish` 里仍是 TODO | 客户端重试可能产生重复消息 |
| 恢复 | 从 `topics.seqid` 恢复 `lastID` | 未插入成功的序号可能变成永久空洞 |

从代码顺序看，实现把“Topic 元数据里的 `seqid`”当成恢复的权威来源，而不是每次启动扫描消息表；这换来了快速加载，但也要求写入顺序不能反过来。是否刻意接受“崩溃窗口留空洞”，源码没有说明；从工程角度，这是一个可以用后台校验任务补上的取舍，而不是协议保证。

::warning[序号更新与消息插入不在同一事务，崩溃窗口会留下空洞]

::warning[服务端没有发布幂等，重试前请用业务键去重]

### 机制：want 与 given 的交集准入

图 16 回答“一个 `{sub}` 为什么会被拒绝”。Tinode 的权限不是一个角色字符串，而是 `want` 与 `given` 两个位图的按位与；`J`、`R`、`W`、`P`、`A`、`S`、`D`、`O` 分别表示加入、读取、写入、presence、审批、分享、删除、所有者。

```mermaid
flowchart TD
    accTitle: 订阅准入的判定顺序
    A([sub 请求]):::entry --> B{已有订阅}:::core
    B -->|否| C[取默认 given]:::core
    B -->|是| D[读取缓存权限]:::core
    C --> E[计算 want 与 given]:::core
    D --> E
    E --> F{交集含 J 位}:::warn
    F -->|是| G[写订阅并挂接]:::ok
    F -->|否| H[拒绝或自封禁]:::danger
```

首次订阅时，默认 `given` 来自 Topic 的 `accessAuth`/`accessAnon`；群组对认证用户的默认值是 `ModeCPublic`（`J`、`R`、`W`、`P`、`S`），匿名用户默认 `N`。所有者创建群时拿 `ModeCFull`。已有订阅时，`given` 可以由管理员通过 `{set}` 改，`want` 由用户自己改；任何一方缺少 `J`，会话都不会挂接。

```go
// server/topic.go:1741 — thisUserSub 首次订阅分支（节选）
if userData.modeGiven == types.ModeUnset {
    userData.modeGiven = t.accessFor(asLvl)
}
if modeWant == types.ModeUnset {
    userData.modeWant = t.accessFor(asLvl)
} else {
    userData.modeWant = modeWant
}
if !userData.modeGiven.IsJoiner() {
    sess.queueOut(ErrPermissionDeniedReply(pkt, now))
    return nil, errors.New("subscription rejected due to permissions")
}

// server/topic.go:1978 — 统一收尾（节选）
if !userData.modeWant.IsJoiner() {
    // 用户把 want 里的 J 去掉，等于自封禁；再次订阅会解除
    t.evictUser(asUid, false, "")
    return modeChanged, nil
}
if !userData.modeGiven.IsJoiner() {
    sess.queueOut(ErrPermissionDeniedReply(pkt, now))
    return nil, errors.New("topic access denied; user is banned")
}
```

`subscriptionReply` 不是直接看 `thisUserSub` 的返回值，而是看 `modeChanged.Mode`，即 `given & want` 的字符串，再判断 `IsJoiner()` 决定是否 `addSub`/`addSession`。因此“写进数据库的订阅”和“当前会话是否挂接”是两个层次：用户可以有一个 `R` 但不含 `J` 的订阅，此时消息不会推给他。所有者不能去掉自己的 `O` 或把自己 ban 掉，这条限制在 `thisUserSub` 的已有订阅分支里。

::success[实际权限始终是 want 与 given 的按位与，而不是任一单方]

集群代理有一个额外的复杂点：master 上的 PROXY 会话 `uid` 可能是 0，`getPerUserAcs` 会返回 `modeWantUnion`/`modeGivenUnion`，即所有非频道订阅者权限的并集。源码注释自己说这是“coarse-grained attempt”。==代理会话的权限是并集，不是单用户精确权限==，这是理解跨节点 ACL 时必须知道的边界。

::warning[代理会话的权限并集可能比单个用户更宽，敏感 Topic 要避免共用代理路径]

### 机制：ring 归属与代理多路复用

图 17 画的是代理节点收到 master 响应后的分流。请求方向已经在图 8 出现；这里关注 `OrigSid` 和 `OrigReqType` 如何决定“广播还是定向投递”。

```mermaid
flowchart TD
    accTitle: 代理响应的分流规则
    A([proxy 收到响应]):::entry --> B{OrigSid 是星号}:::core
    B -->|是| H[更新代理 lastID]:::store
    H --> C[广播给所有会话]:::async
    B -->|否| D[按 sid 找会话]:::core
    D --> E{会话仍存在}:::warn
    E -->|否| F[丢弃并记日志]:::danger
    E -->|是| G[投递到本地队列]:::ok
```

源码的 ring 是 20 个虚拟副本的哈希环，`Get(topic)` 返回拥有该 Topic 的节点。代理节点在第一次收到远端 Topic 的 `{sub}` 时创建代理 Topic，记录 `masterNode = ring.Get(name)`，并开一个 128 容量的 `proxy` 通道。之后的请求都由 `routeToTopicMaster` 构造 `ClusterReq`，带 `Node`、`Signature`、`Fingerprint`、`ReqType`、`RcptTo` 和远端 `Session` 摘要。

```go
// server/cluster.go:837 — makeClusterReq（节选）
req := &ClusterReq{
    Node:        c.thisNodeName,
    Signature:   c.ring.Signature(),
    Fingerprint: c.fingerprint,
    ReqType:     reqType,
    RcptTo:      topic,
}
if sess != nil {
    req.Sess = &ClusterSess{
        Uid: sess.uid, AuthLvl: sess.authLvl, Sid: sess.sid,
        UserAgent: sess.userAgent, RemoteAddr: sess.remoteAddr,
        Ver: sess.ver, Lang: sess.lang, CountryCode: sess.countryCode,
        DeviceID: sess.deviceID, Platform: sess.platf, Background: sess.background,
    }
}

// server/cluster.go:876 — routeToTopicMaster（节选）
n := c.nodeForTopic(topic)
return n.proxyToMasterAsync(req)

// server/cluster.go:396 — proxyToMasterAsync（节选）
select {
case n.p2mSender <- msg:
    return nil
default:
}
// 队列满时最多等 20ms，仍失败就返回 load exceeded
timer := time.NewTimer(clusterP2MTimeout)
defer timer.Stop()
select {
case n.p2mSender <- msg:
    return nil
case <-timer.C:
    return errors.New("cluster: load exceeded")
}
```

这段码里有三个工程要点。第一，`routeToTopicMaster` 是异步的：它只把请求放进 `p2mSender`，真正调用 `Cluster.TopicMaster` 的是每节点一个的 `p2mSenderLoop`；因此“函数返回 nil”不等于“master 已处理”。第二，`TopicMaster` 校验 ring 签名，不匹配就 `rejected=true`，代理侧把 `rejected` 转成错误；这是防止 ring 变更后请求打到错误 master 的核心。第三，master 的响应不走 RPC 返回值，而是由 `clusterWriteLoop` 另发 `Cluster.TopicProxy`，再由代理 Topic 的 `proxy` 通道消费。

失败边界很硬：`p2mSenderLoop` 对 `proxyToMaster` 的错误只记日志，请求被丢弃，客户端不会自动收到 502；只有“找不到节点”和“入队超过 20ms”这类发生在 `routeToTopicMaster` 同步路径上的错误，才会让代理 Topic 立即回 502。master 的 `rejected` 在异步发送循环里被转成错误后同样只记日志，客户端通常要等超时或重连才能发现。`Cluster.TopicProxy` 写 `t.proxy` 是非阻塞的，通道满就丢弃并记 warn。`masterToProxyAsync` 失败会关闭 multiplex 会话，代理侧没有对应通知。生产上如果把 Tinode 集群当作强一致 RPC 用，会在这三个边界上踩坑。

::warning[代理请求入队成功不等于 master 处理成功，异步失败可能只留在日志里]

集群 RPC 是 `net/rpc` over TCP，没有 TLS 或应用层认证，`ClusterReq.Node` 由发送方自填。源码的假设是集群端口只暴露在受信网络；如果跨公网或跨租户部署，需要额外的网络隔离或隧道。

::warning[集群 RPC 是明文 TCP，必须放在受信网络]

## 实践建议

### 最小接入：文件、配置与第一帧

先看仓库目录到运行组件的映射。下面这棵树只列本文用到的文件，不是完整目录。

```text
server/
  main.go              配置、DB、Hub、gRPC、HTTP 路由
  hdl_websock.go       WebSocket 入口
  hdl_longpoll.go      长轮询入口
  session.go           会话、dispatch、输出队列
  hub.go               Topic 生命周期与路由
  topic.go             单写者 Topic 与广播
  cluster.go           Ring、RPC、代理
  store/store.go       业务门面
  db/adapter.go        DB 方言契约
docs/API.md            线协议
keygen/                API key 生成
```

最小启动路径是：生成 API key 与 salt，初始化数据库，启动服务，客户端完成 `hi`、`login`、`sub`、`pub`。下面的命令和配置是示意，DSN、数据库账号和静态目录要按 `INSTALL.md` 调整；`tinode-db/tinode.conf` 与 `server/tinode.conf` 的 `store_config` 要指向同一个数据库，`uid_key` 也建议保持一致，避免两边生成不同命名空间的用户 ID 与 Topic 名。示例用 `-static_data=-` 关闭静态内容，避免仓库里没有 `static/` 目录时启动失败。

```bash
# 1. 生成 API key 与 HMAC salt；把输出的 salt 填入 api_key_salt
SALT=$(head -c 32 /dev/urandom | base64)
go run ./keygen -salt "$SALT" -isroot 1

# 2. 初始化数据库（按所选 adapter 调整 tinode.conf）
go run ./tinode-db -config=./tinode-db/tinode.conf -data=./tinode-db/data.json

# 3. 启动服务
go run ./server -config=./server/tinode.conf -static_data=-
```

```json
{
  "listen": ":6060",
  "grpc_listen": ":16060",
  "api_key_salt": "<keygen 输出的 HMAC salt>",
  "max_message_size": 131072,
  "store_config": {
    "uid_key": "<16 字节 base64>",
    "use_adapter": "postgres",
    "adapters": {
      "postgres": {
        "Host": "127.0.0.1",
        "Port": "5432",
        "DBName": "tinode",
        "User": "postgres",
        "Passwd": "postgres",
        "SSLMode": "disable"
      }
    }
  }
}
```

`api_key_salt` 是 32 字节 base64，`uid_key` 是 16 字节 base64；两者都必须替换，不能直接使用示例占位值。客户端把 API key 放在 `X-Tinode-APIKey` 头、`apikey` 查询参数、表单或 Cookie 中；入口按这个顺序查找。

下面是一段线协议示意，不是单个合法 JSON 文档。`<...>` 是需要替换的占位值；`code` 是服务端 `{ctrl}` 的 HTTP 风格状态码。

```text
C > GET /v0/channels?apikey=<API_KEY>
S < 101 Switching Protocols

C > {"hi":{"id":"1","ver":"0.25","ua":"demo"}}
S < {"ctrl":{"id":"1","code":201,"text":"created","params":{"ver":"0.25"}}}

C > {"login":{"id":"2","scheme":"basic","secret":"<base64(user:pass)>"}}
S < {"ctrl":{"id":"2","code":200,"text":"ok","params":{"user":"usr..."}}}

C > {"sub":{"id":"3","topic":"newGrp1"}}
S < {"ctrl":{"id":"3","code":200,"text":"ok","topic":"grp...","params":{"tmpname":"newGrp1"}}}

C > {"pub":{"id":"4","topic":"grp...","content":{"txt":"hello"}}}
S < {"ctrl":{"id":"4","code":202,"text":"accepted","params":{"seq":1}}}
S < {"data":{"topic":"grp...","seq":1,"from":"usr...","content":{"txt":"hello"}}}
```

验证顺序是：`{hi}` 的 `code` 应是 201（WebSocket）或 200（长轮询），`params.ver` 是服务端版本；`{login}` 的 `params.user` 是用户 ID；`{sub}` 的 `topic` 是服务端分配的 `grp...`，`params.tmpname` 是客户端临时名；`{pub}` 的 `code` 是 202，`params.seq` 从 1 开始；随后同一 Topic 的订阅者应收到 `{data}`，`seq` 与 ack 一致。

### 选型：Tinode 适合什么

图 18 把选型拆成三个判断：是否需要自托管 IM、是否需要联邦、是否只需要实时推送。

```mermaid
flowchart TD
    accTitle: 自托管聊天服务器的选型路径
    A([项目需求]):::entry --> B{需要自托管 IM}:::core
    B -->|否| C[托管 IM 服务]:::external
    B -->|是| D{需要联邦}:::core
    D -->|是| E[Matrix 方案]:::external
    D -->|否| F{只需实时推送}:::core
    F -->|是| G[Centrifugo]:::external
    F -->|否| H[Tinode]:::ok
```

| 条件 | 倾向 | 原因 | 代价 |
| --- | --- | --- | --- |
| 要自托管、Go 技术栈、SQL、Topic/seq/ACL 都要 | Tinode | 服务端自带会话、Topic、订阅、历史和 ACL，不需要自己拼装 | 需要自己运维数据库与集群；客户端要适配协议 |
| 业务后端已有数据库，只需要把事件推给在线连接 | Centrifugo 或 Centrifuge | 传输层独立，后端发布事件，历史通常由业务库负责 | 账号、权限、历史、离线逻辑要自己做 |
| 需要 Matrix 联邦生态 | Matrix 方案 | 联邦与房间模型是协议级能力 | Dendrite 仓库已归档；生产需评估 Synapse 等实现 |
| 不想运维消息服务器 | 托管 IM | 省去连接、存储、扩容 | 数据主权、协议锁定、成本 |

Tinode 的优势在“协议与状态机是完整的”：`{sub}` 同时处理创建、订阅、attach，`{pub}` 有 `seq`，`{get what="data"}` 能翻历史，ACL 是位图。代价是这些语义都绑在它的线协议上，客户端不能只用一个通用 WebSocket 库；你需要理解 `{hi}`、`{login}`、`{sub}` 的顺序，以及 `want/given` 的规则。

### 排障：消息为什么没到

图 19 按“会话是否在线、订阅是否成功、seq 是否连续”三层排查。先确认连接与握手，再看 ACL，最后看存储与慢消费者。

```mermaid
flowchart TD
    accTitle: 消息未达时的排查路径
    A([消息未达]):::entry --> B{会话在线}:::core
    B -->|否| C[查 403 与 409]:::warn
    B -->|是| D{订阅成功}:::core
    D -->|否| E[查 ctrl 与 ACL]:::warn
    D -->|是| F{seq 连续}:::core
    F -->|否| G[查存储与重载]:::danger
    F -->|是| H[查慢消费者队列]:::warn
```

| 症状 | 可能原因 | 下一步检查 | 源码证据 |
| --- | --- | --- | --- |
| WebSocket 握手 403 | API key 缺失、过期或 salt 不匹配 | 查 `X-Tinode-APIKey`、`api_key_salt`、`keygen -validate` 配合 salt | `serveWebSocket` 的 `checkAPIKey` |
| 业务包回 409 | 首帧不是 `{hi}`，或中途改版本 | 抓第一帧；确认 `ver` 未变 | `dispatch` 的 `checkVers` |
| `{sub}` 回 4xx | `given` 没有 `J`，或用户被 ban | 用 `{get what="sub"}` 看 `acs`；查 `{set}` 历史 | `thisUserSub` 的 `IsJoiner` 检查 |
| 发布回 502 | 代理入队失败、找不到 master、集群分区 | 查集群日志、ring 配置、节点连通性；签名不匹配通常只记日志 | `routeToTopicMaster`、`TopicMaster`、`isPartitioned` |
| `seq` 跳号 | `UPDATE topics` 成功但 `INSERT` 失败，或崩溃后重载 | 对比 `topics.seqid` 与 `MAX(messages.seqid)` | `store.Messages.Save` 与 `initTopicGrp` |
| `seq` 增长但消息没到 | 慢消费者队列满，会话被 detach | 搜 `connection stuck, detaching`；看会话是否重连 | `broadcastToSessions` 的 `queueOut` 分支 |

排障时不要只看客户端日志。Tinode 的失败经常表现为“服务端已经提交、客户端没收到”，这时要同时看 `topics.seqid`、`messages` 表和会话是否还挂在 `Topic.sessions` 里。如果三者不一致，优先怀疑保存窗口或慢消费者，而不是协议解析。

### 迁移对照表

| 原项目约束 | 可保留原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| Topic 状态只在一个 goroutine 写 | 按 key 单写者或分区单写者 | 多进程部署时用 Kafka 分区键、Actor 或数据库行锁保证同一 key 串行 | 并发向同一 key 写 100 条，断言序号连续、无交错 |
| 序号由内存分配，`topics.seqid` 恢复 | 每个 Topic 一个单调序号，唯一索引兜底 | 如果数据库自增，仍要加 `(topic, seq)` 唯一约束；补跨语句事务或补偿任务 | 在 update 与 insert 之间注入失败并重启，断言能发现空洞 |
| `want & given` 位图准入 | 权限是双方交集，`J` 单独判定 | RBAC/ABAC 场景把角色编译成位图，保留“交集”语义 | 用户只有 `R` 没有 `J` 时，断言不会挂接会话 |
| 代理 Topic + multiplex 会话 | 按 Topic 选主，代理不写状态 | HTTP/gRPC 场景用一致性哈希 + 请求 ID + 重试；不要假设入队即成功 | 停掉 master，断言代理返回 502 或超时；重启后重新订阅成功 |
| 队列满断开慢会话 | 有界队列 + 断开 + 历史补洞 | 不能断开的场景改成磁盘 spill 或独立投递 worker | 阻塞一个消费者，断言其他消费者不受影响，慢消费者可补历史 |
| `{hi}`、`{login}`、`{sub}` 三段式 | 握手、认证、订阅分离 | 简化成 JWT 握手时仍保留“先认证再订阅”的状态检查 | 未认证直接订阅，断言被拒绝且不写订阅 |

最值得迁移的不是某段 Go 代码，而是三个约束：状态有唯一写者、提交顺序可观察、失败有明确责任方。单节点、低并发、无历史消息的场景可以简化：去掉集群与代理，保留 Session/Topic 两层；把 `want/given` 换成固定角色；把长轮询换成 WebSocket。但只要有多设备同步或历史查询，就不要去掉 `seq` 与唯一索引。

已知限制需要在上线前逐项确认：发布没有幂等；`UPDATE topics` 与 `INSERT messages` 非原子；集群 RPC 明文且异步失败可能只留日志；长轮询会话是惰性过期；代理会话的 ACL 是并集。源码没有提供这些问题的自动补偿，生产系统需要自己加去重键、空洞检测、网络隔离和监控。

::success[用“保存失败时没有 data、重载后 seq 仍可检测”验证提交顺序，比只看成功路径更有价值]

## 参考来源

### 相关高星 GitHub 仓库

- [centrifugal/centrifugo](https://github.com/centrifugal/centrifugo)：把实时传输独立成一台服务器的路线，适合对照 Tinode“Session 与 Topic 在同一进程”的取舍。
- [centrifugal/centrifuge](https://github.com/centrifugal/centrifuge)：Go 实时消息库，可对照 WebSocket 连接管理、频道广播与历史缓存的实现边界。
- [matrix-org/dendrite](https://github.com/matrix-org/dendrite)：Go 编写的 Matrix homeserver，可对照联邦路由与持久化分层；仓库已归档，选型时需注意。
- [gorilla/websocket](https://github.com/gorilla/websocket)：Tinode 的 WebSocket 依赖；其文档明确一条连接只允许一个并发 reader 和一个 writer，正好解释 Tinode 的读写循环为何分离。

### 相关深度文章与官方资料

- [Design overview | Centrifugo](https://centrifugal.dev/docs/getting-started/design)：把 history 定位成热缓存，讨论投递语义、顺序与水平扩展边界，和 Tinode“先落库后广播”形成直接对照。
- [RFC 6455: The WebSocket Protocol](https://www.rfc-editor.org/rfc/rfc6455.html)：WebSocket 握手、帧、ping/pong 与关闭码的规范来源，对应 `hdl_websock.go` 的读写超时与关闭处理。
- [websocket package - pkg.go.dev](https://pkg.go.dev/github.com/gorilla/websocket)：Gorilla WebSocket 的并发契约与 `Upgrader` 行为，帮助理解 API key 校验后升级、读写循环分离的边界。
