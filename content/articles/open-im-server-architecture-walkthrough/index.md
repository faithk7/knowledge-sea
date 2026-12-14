---
slug: open-im-server-architecture-walkthrough
title: OpenIM Server 源码导读：一条消息的四段旅程
summary: 以一条群消息为线索，拆解 OpenIM Server 的接入层、消息 RPC、msgtransfer 异步转移与分片存储，讲清 seq 为何在消费侧分配、网关为何必须向全网关扇出，以及流式消息在 Redis 中的聚合与过期边界。
topics:
- open-source
tags:
- architecture
- runtime
- protocol
- streaming
- chat
language: zh
status: published
access: free
published_at: 2026-12-15T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/openimsdk/open-im-server
  references:
  - https://deepwiki.com/openimsdk/open-im-server
  generated_at: 2026-12-14T23:49:24.200Z
---

## 核心结论

OpenIM Server 把「发消息」拆成两段完全不同的时间尺度：发送路径只做校验和入队，毫秒级返回；编号、落库、推送交给 Kafka 后面的异步消费者。读懂这条链路，只需要记住四个不变量。

- **发送成功不等于消息已落库**。`SendMsgResp` 里只有 `ServerMsgID`、`ClientMsgID`、`SendTime`，没有 `seq`；`seq` 是消费侧才分配的。
- **顺序由消费侧的单写者保证**，不是由发送时间保证。同一会话的消息用同一个 MQ key，被哈希固定到同一个 worker。
- **`seq` 到物理位置是纯函数**：`doc_id = conversationID:((seq-1)/100)`，槽位 `(seq-1)%100`。同一 `seq` 只会落在一个文档的一个下标上，所以「同一个 `seq` 重投」天然幂等。
- **网关是有状态的**：连接表在进程内存里，所以推送必须向所有网关节点扇出，Redis 只负责回答「这个人在不在线」。

==这四条合起来是一次明确的取舍：用「发送快」换「确认晚」，用「无消费端幂等键」换「实现简单」。==代价在后文展开：进程崩溃后的重投会重新取号，产生一条新 `seq` 的重复消息。

## 背景

IM 服务端的难点从来不是「存一条消息」，而是四个互相拉扯的约束：同一会话内严格有序、在线端要秒级到达、离线端重连后要能精确补齐、写入不能因为数据库抖动而失败。绝大多数架构选择都是在这四条上做交换。

**OpenIM Server** 是一个 Go 编写的开源 IM 服务端，依赖 Kafka、Redis、MongoDB、etcd 与 MinIO。本文基于仓库 HEAD `a101d85`（2026-11-10，含流式消息特性）阅读源码，关注 `internal/` 与 `pkg/common/storage/` 两处，不覆盖客户端 SDK 与业务后台。

先约定三个会话标识，后文所有 `conversationID` 都指它们：

| 标识形态 | 生成位置 | 含义 |
| --- | --- | --- |
| `si_{a}_{b}` | `GenConversationIDForSingle` | 单聊，两个 userID 排序后拼接 |
| `sg_{groupID}` | `GenGroupConversationID` | 群聊，一群一会话 |
| `n_...` | `GetNotificationConversationIDByConversationID` | 各会话的通知影子会话 |

生成逻辑在 `pkg/util/conversationutil/conversationutil.go`。注意 MQ key 与 conversationID 不是一回事：单聊的 key 是 `{a}_{b}`，没有 `si_` 前缀（`GenConversationUniqueKeyForSingle`）。

## 系统全景

### 一个用例和它的约束

alice 在手机端向 500 人的群 `group1` 发一条文本，bob 在线，carol 离线。这个动作要同时满足：

1. alice 在 200ms 内拿到 `serverMsgID`，否则她连点两次；
2. 群里 500 人看到的顺序完全一致；
3. bob 的手机在 1 秒内收到；
4. carol 明天重装 App 后，能从某个 `seq` 开始把中间的消息全部补齐；
5. MongoDB 抖动 3 秒，不能变成「发送失败」。

第 5 条直接决定了架构：==发送线程不允许碰 MongoDB==。于是 `openim-rpc-msg` 只把消息序列化后丢进 Kafka，`openim-msgtransfer` 才去取号、写缓存、落库。

### 组件分层

```mermaid
flowchart TD
    accTitle: 一条群消息流经的进程与基础设施
    subgraph L1[接入层]
        A([客户端]):::entry
        B[api 服务]:::core
        C[msggateway]:::core
    end
    subgraph L2[领域层]
        D[msg 服务]:::core
    end
    subgraph L3[异步层]
        T[msgtransfer]:::async
        P[push 服务]:::async
    end
    K[(Kafka)]:::store
    M[(Mongo/Redis)]:::store
    A -->|HTTP| B
    A <-->|WS| C
    B --> D
    C --> D
    D --> K
    K --> T
    T --> M
    T --> K
    K --> P
    P --> C
```

这张图刻意省略了 user、group、conversation 等支撑服务，它们只在校验阶段被同步调用，不参与消息状态的推进。

| 子系统 | 组件/进程 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 接入层 | `openim-api`（Gin） | 业务后台、管理端 | JSON → JSON | 无状态 | `internal/api/router.go`、`internal/api/msg.go` |
| 接入层 | `openim-msggateway` | 客户端 | WS 帧 → WS 帧 | 连接表在进程内，在线态在 Redis | `internal/msggateway/ws_server.go`、`client.go` |
| 领域层 | `openim-rpc-msg` | api、gateway | `SendMsgReq` → `SendMsgResp` | 不持有消息状态，只写 MQ | `internal/rpc/msg/send.go` |
| 领域层 | `openim-rpc-conversation` | api、msg | 会话请求 → 会话元数据 | 每用户一份会话文档 | `internal/rpc/conversation/conversation.go` |
| 异步层 | `openim-msgtransfer` | Kafka | `MsgData` → Redis、Mongo、toPush | `seq` 真值在 Mongo，窗口在 Redis | `internal/msgtransfer/init.go` |
| 异步层 | `openim-push` | Kafka `toPush` | `MsgData` → 网关 RPC | 无状态 | `internal/push/push_handler.go` |
| 存储层 | `controller` + `database` + `cache` | msg、transfer | 读写 → 分片文档 | `seq`、文档、缓存 | `pkg/common/storage/**` |
| 支撑域 | auth、user、group、relation、third | 各服务 | RPC → RPC | 各自集合 | `internal/rpc/auth` 等 |

跨进程边界一览，这张表也是后文排障的顺序：

| 边界 | 协议 | 失败时的表现 |
| --- | --- | --- |
| 客户端 → 网关 | WebSocket 上的自定义 `Req` | 连接断开，重连后靠 `seq` 补齐 |
| 网关 → msg | gRPC | 客户端收到错误回执，可重试 |
| msg → Kafka | Kafka produce | RPC 返回错误，客户端可重试 |
| Kafka → msgtransfer | consumer group | 可能重复投递，见「关键机制」 |
| transfer → push | Kafka `toPush` | 在线推送丢失，只能靠重连补 `seq` |
| push → 网关 | gRPC 向所有网关扇出 | 单个网关失败被吞掉，不重试 |

### 为什么在这里切边界

三处切分各自对应一个可观测的后果，而不是「看起来分层更整齐」：

**接入与领域分开**：`openim-api` 无状态，可以按 CPU 水平扩；`openim-msggateway` 持有长连接，扩容意味着一次连接迁移。两者合并后，HTTP 流量高峰会连带逼着长连接节点扩容。仓库默认配置也印证了这种不对称：`start-config.yml` 里 api 与 gateway 各 1 个实例，而 msgtransfer 与 push 各 8 个。

**发送与落库分开**：`msg` 服务只依赖 Kafka 生产者，不依赖 Mongo 写路径。合并之后，Mongo 的一次主从切换会直接表现为发送接口 5xx。

**存储三层分开**：分片规则只出现在 `controller` 与 `model`，RPC 层完全看不到 `doc_id`。这条边界让「改分片大小」不需要动业务代码，但也意味着任何跨文档查询都必须回到 controller 层拼装。

::principle[写状态的人只有一个：发送路径只写 MQ，取号只发生在 transfer，落库只发生在 toMongo 消费者]这条原则后面会反复用到。

### 设计与实践

子系统级看，接入层负责协议与鉴权，领域层负责校验与入队，异步层负责取号、持久化与投递，存储层负责把 `seq` 映射成物理位置。它们共同保证的是「发送快、顺序唯一、可补齐」，代价是「确认晚、可能重复」。

一条可迁移的实践：**把全局序号分配从写请求路径挪到单写者消费路径**。适用条件是消息可以容忍一次异步跳转（几十毫秒）；代价是发送回执里拿不到 `seq`，客户端需要额外一次拉取或等推送；更简单的替代方案是数据库自增主键或单机序列，代价是写入吞吐受单点限制。最小实现必须保留的契约只有两条：同一会话只允许一个写者、写出的 `seq` 必须连续。边界测试：对同一 `conversationID` 并发提交两批各 50 条消息，断言最终 `seq` 集合是 1..100 且无重复——如果出现两个 37，说明「单写者」这条契约已经破了。

## 核心组件逐一拆解

### 接入层：两个入口，两套鉴权

#### openim-api：只给管理员用的发送接口

用途是给业务后台和运维提供 HTTP 入口，解决「服务端要能主动发消息」的问题。职责边界很硬：它不做消息编号，也不落库，只把 HTTP 结构体翻译成 protobuf 请求。

主要用法有两种。第一种是 `/msg/send_msg` 发通知或系统消息，输入是 `apistruct.SendMsgReq`——外层 `recvID`，内嵌 `sendMsg` 里带 `sendID`、`content`、`contentType`、`sessionType`。第二种是 OANotification：`getSendMsgReq` 会把它改写成 `NotificationChatType`，先按 ID 查出通知账号，再走同一条 RPC。

这里有一个容易被忽略的约束：==`/msg/send_msg` 要求调用者是 IM 管理员==。源码在 `internal/api/msg.go:295` 直接判断 `authverify.IsAdmin`，否则返回「only app manager can send message」。普通用户发消息走的是 WebSocket 的 1003，不是这个接口。

失败行为值得注意：`SendMsg` 成功后如果 `SetSendMsgStatus` 失败，接口仍会返回错误（`internal/api/msg.go:324-331`）。此时消息已经进了 Kafka，客户端却看到失败——这是「确认晚」的又一个副作用。

#### openim-msggateway：有状态的连接终结者

用途是维护客户端长连接、解析自定义帧、把请求转给 RPC 或就地处理。它解决的唯一问题是「服务端如何主动找到某个用户的某台设备」，因此状态必须留在进程内。

握手只有一条路由 `/`，鉴权参数走 URL query，或走 `v` 参数（base64url 编码的 JSON）。校验顺序是：连接数上限 → 必填参数与平台号合法性 → `ParseToken` → token 内的 userID、platformID 与 query 比对 → `Upgrade`（`internal/msggateway/ws_server.go:496-536`）。只有 `isMsgResp=true` 的连接才会在升级后先收到一帧 `{}` 文本响应。

帧结构是自定义的 `Req`，不是裸的 protobuf 消息：

```go
// 节选 internal/msggateway/message_handler.go:43-50，注释为讲解补充
type Req struct {
	ReqIdentifier int32  `json:"reqIdentifier" validate:"required"`
	Token         string `json:"token"`
	SendID        string `json:"sendID"        validate:"required"`
	OperationID   string `json:"operationID"   validate:"required"`
	MsgIncr       string `json:"msgIncr"       validate:"required"`
	Data          []byte `json:"data"`
}
```

`Data` 才是业务 protobuf 的字节。这层封装换来两件事：一个连接上可以复用一个统一的请求号路由，并且 `MsgIncr` 能让客户端把响应和请求对上。

路由是一张扁平的 switch，未识别的请求号直接断连：

```go
// 节选 internal/msggateway/client.go:167-207，注释已翻译
	if binaryReq.SendID != c.UserID {
		return errs.New("exception conn userID not same to req userID", "binaryReq", binaryReq.String())
	}
	// 把 operationID、发送者、平台、连接号注入 ctx，后续日志与鉴权都用它
	ctx := mcontext.WithMustInfoCtx(
		[]string{binaryReq.OperationID, binaryReq.SendID, constant.PlatformIDToName(c.PlatformID), c.ctx.GetConnID()},
	)
	switch binaryReq.ReqIdentifier {
	case WSGetNewestSeq:
		resp, messageErr = c.longConnServer.GetSeq(ctx, binaryReq)
	case WSSendMsg:
		resp, messageErr = c.longConnServer.SendMessage(ctx, binaryReq)
	case WSPullMsgBySeqList:
		resp, messageErr = c.longConnServer.PullMessageBySeqList(ctx, binaryReq)
	case WsSetBackgroundStatus:
		resp, messageErr = c.setAppBackgroundStatus(ctx, binaryReq)
	default:
		return fmt.Errorf("ReqIdentifier failed,sendID:%s,msgIncr:%s,reqIdentifier:%d",
			binaryReq.SendID, binaryReq.MsgIncr, binaryReq.ReqIdentifier)
	}
	return c.replyMessage(ctx, binaryReq, messageErr, resp)
```

请求号取值集中在 `internal/msggateway/constant.go:43-58`：1001 取最新 `seq`、1002 按 `seq` 列表拉取、1003 发消息、1004 空信令、1005 按区间拉取、1006 取已读与最大 `seq`、1007 取会话最后一条；下行 2001 推送、2002 踢下线、2003 登出、2004 切后台、2005 订阅他人在线态。

连接表是理解推送的前提：

```mermaid
classDiagram
    accTitle: 网关连接对象与注册表的类型关系
    class WsServer {
        -clients UserMap
        +wsHandler()
        +registerClient()
    }
    class Client {
        +UserID string
        +PlatformID int
        +IsCompress bool
        +PushMessage()
    }
    class ClientConn {
        <<interface>>
        +WriteMessage()
        +ReadMessage()
        +Close()
    }
    class Encoder {
        <<interface>>
        +Encode()
        +Decode()
    }
    class UserMap {
        <<interface>>
        +Set()
        +Get()
        +GetAll()
    }
    WsServer o-- UserMap
    WsServer --> Client : 注册
    Client *-- ClientConn
    Client --> Encoder
```

`UserMap` 的真实实现是 `userMap`，`data map[string]*UserPlatform`，`UserPlatform.Clients` 是一个切片（`internal/msggateway/user_map.go:9-28`）。所以「一个用户多端在线」是 map 里一个 key 对应多个 `Client`，`platformID` 只是过滤维度；`Set` 是 append 而不是覆盖。这条设计与踢下线策略共同决定了多端语义。

超时参数是硬编码常量，不读配置：

```go
// 节选 internal/msggateway/constant.go:60-72，注释已翻译
const (
	// 允许向对端写一帧的最长时间
	writeWait = 10 * time.Second
	// 允许等待对端下一个 pong 的时间
	pongWait = 30 * time.Second
	// 主动发 ping 的周期，必须小于 pongWait
	pingPeriod = (pongWait * 9) / 10
	// 允许从对端读取的最大帧
	maxMessageSize = 51200
)
```

实践上要知道两点：`writeWait` 在仓库内没有任何读取点；主动 ping 只对 `platformID == constant.WebPlatformID` 的连接开启（`ws_server.go:538-544`），其他平台必须由客户端自己发心跳，否则 30 秒读超时就被断开。写侧队列固定 256，满了直接以 `ErrWriteFull` 断连（`client_conn.go:16,33,87-92`）——慢客户端不会被阻塞等待，只会被踢掉。

#### 设计与实践（接入层）

组件层看，`openim-api` 只做 HTTP 翻译与管理员校验，`msggateway` 只做连接、帧与路由，两者不共享任何状态。子系统层看，核心设计是「协议适配与状态归属分离」：api 完全无状态，gateway 把状态压缩到一张内存表里。必须保持的不变量是「连接上的 SendID 必须等于连接本身的 UserID」，它防的是拿别人的 token 伪造发送者。取舍是把慢客户端直接断连，避免一个设备拖垮整个网关的写协程。

可迁移实践：**把长连接的「连接态」与「在线态」分成两层**，连接态留在进程内，在线态放 Redis 并带 TTL。适用条件是你需要主动推送且网关可水平扩展；代价是推送要扇出到所有节点（后文机制三展开）；更简单的替代是只用一个网关进程加共享内存，但那就失去了扩容能力。最小实现要保留的契约是「在线态必须能自动过期」，否则进程被 kill 后会出现永久在线的僵尸用户。边界测试：杀掉一个网关心跳、不删 Redis 键，断言 30 分钟后该用户的平台集合为空——如果仍非空，说明续期与 TTL 的关系算错了。

### 领域层：openim-rpc-msg

用途是承接所有发送请求，做权限、会话、禁言校验，补全消息元数据，然后投递到 MQ。它的职责边界很清晰：==不分配 `seq`、不写 Mongo、不做去重==。

入口 `SendMsg` 只有三步：

```go
// 节选 internal/rpc/msg/send.go:37-46，注释已翻译
func (m *msgServer) SendMsg(ctx context.Context, req *pbmsg.SendMsgReq) (*pbmsg.SendMsgResp, error) {
	if req.MsgData == nil {
		return nil, errs.ErrArgs.WrapMsg("msgData is nil")
	}
	// op user 必须是发送者本人，或管理员
	if err := authverify.CheckAccess(ctx, req.MsgData.SendID); err != nil {
		return nil, err
	}
	// 省略：调用 sendMsg，并按 before 快照把被 webhook 改过的整条消息回填 resp.Modify
}
```

```go
// 节选 internal/rpc/msg/send.go:47-71，注释已翻译
func (m *msgServer) sendMsg(ctx context.Context, req *pbmsg.SendMsgReq, before **sdkws.MsgData) (*pbmsg.SendMsgResp, error) {
	m.encapsulateMsgData(req.MsgData) // 先补 ServerMsgID 与 SendTime
	if req.MsgData.ContentType == constant.Stream {
		if err := m.createStreamMsgHandler(ctx, req.MsgData); err != nil {
			return nil, err
		}
	}
	switch req.MsgData.SessionType {
	case constant.SingleChatType:
		return m.sendMsgSingleChat(ctx, req, before)
	case constant.NotificationChatType:
		return m.sendMsgNotification(ctx, req, before)
	case constant.ReadGroupChatType:
		return m.sendMsgGroupChat(ctx, req, before)
	default:
		return nil, errs.ErrArgs.WrapMsg("unknown sessionType")
	}
}
```

`encapsulateMsgData`（`internal/rpc/msg/verify.go:143-169`）做两件事：用 `MD5(当前时间-sendID-随机数)` 生成 `ServerMsgID`，以及按 `ContentType` 批量关闭 `Options` 开关。比如 `Typing` 会同时关掉 `IsHistory`、`IsPersistent`、`IsSenderSync`、`IsConversationUpdate`、`IsUnreadCount`、`IsOfflinePush`——一条「正在输入」不应该进历史、不该计数、也不该推送。

三种会话类型走完全不同的校验强度，这是本节最该记住的差异：

| 维度 | 单聊 | 群聊 | 通知 |
| --- | --- | --- | --- |
| 权限校验 | `messageVerification` 查拉黑、好友关系 | 查群状态、成员、个人禁言、全员禁言 | 不调用，仅 HTTP 层查通知账号 |
| 接收方开关 | `modifyMessageByUserMessageReceiveOpt` 可拒绝发送 | 无 | 无 |
| webhook | 发送前、修改前、发送后 | 发送前、修改前、发送后 | 无 |
| MQ key | `{a}_{b}` 排序拼接 | `groupID` | 单聊形态的 key |
| 额外动作 | 无 | `AtText` 异步更新会话 @ 状态 | 无 |

单聊的拒绝是「发送失败」而不是「静默丢弃」：`modifyMessageByUserMessageReceiveOpt` 返回 false 时，RPC 直接返回 `ErrArgs("message is not sent")`（`send.go:190-192`），不写 MQ。群聊分支则把消息写进 MQ 后另起 goroutine 更新 @ 状态，@ 失败不影响发送结果：

```go
// 节选 internal/rpc/msg/send.go:86-101，注释已翻译
	err = m.MsgDatabase.MsgToMQ(ctx, conversationutil.GenConversationUniqueKeyForGroup(req.MsgData.GroupID), req.MsgData)
	if err != nil {
		return nil, err
	}
	if req.MsgData.ContentType == constant.AtText {
		// @ 提醒是旁路副作用，失败只丢提醒，不影响消息本身
		go m.setConversationAtInfo(ctx, req.MsgData)
	}

	m.webhookAfterSendGroupMsg(ctx, &m.config.WebhooksConfig.AfterSendGroupMsg, req)

	resp = &pbmsg.SendMsgResp{}
	resp.SendTime = req.MsgData.SendTime
	resp.ServerMsgID = req.MsgData.ServerMsgID
	resp.ClientMsgID = req.MsgData.ClientMsgID
	return resp, nil
```

`MsgToMQ` 本身没有业务逻辑，`proto.Marshal` 后直接 `producer.SendMessage`（`pkg/common/storage/controller/msg.go:130-136`）。发送端固定写 `toRedis`，生产者由 `mqbuild.TopicToRedis` 构造后注入（`internal/rpc/msg/server.go` 的 `Start`）。

```mermaid
classDiagram
    accTitle: 消息服务的依赖构成
    class msgServer {
        +MsgDatabase CommonMsgDatabase
        +StreamMsgDatabase
        +conversationClient
    }
    class CommonMsgDatabase {
        <<interface>>
        +MsgToMQ()
        +GetMsgBySeqs()
        +RevokeMsg()
    }
    class StreamMsgDatabase {
        <<interface>>
        +AppendStreamMsg()
        +GetStreamMsg()
    }
    class ConversationClient
    class UserLocalCache
    class GroupLocalCache
    class ConversationLocalCache
    msgServer --> CommonMsgDatabase
    msgServer --> StreamMsgDatabase
    msgServer --> ConversationClient
    msgServer --> UserLocalCache
    msgServer --> GroupLocalCache
    msgServer --> ConversationLocalCache
```

图中 `CommonMsgDatabase` 对应 `controller.CommonMsgDatabase`，三个 LocalCache 对应 `rpccache.UserLocalCache`、`rpccache.GroupLocalCache`、`rpccache.ConversationLocalCache`。`msgServer` 还持有 `webhookClient`、`notificationSender` 与 `Handlers`，为了图的可读性省略。类型层面的约束只有接口，消息是否能落库完全靠运行时；`Handlers` 字段更有意思——`MessageInterceptorChain` 与 `addInterceptorHandler` 都有定义（`server.go:43-44,79-82`），但全仓库没有任何调用点，==这个扩展点目前是空的==。

#### 设计与实践（领域层）

组件层看，`msgServer` 只依赖接口与本地缓存，不直接持有 Mongo 连接，换存储实现不必改它。子系统层看，核心设计是「校验同步做、副作用异步做」：所有会失败的检查都在请求线程里完成，所有会拖慢的写操作都推给 MQ。必须保持的不变量是「入队失败必须对调用方可见」——否则客户端会以为发成功了，而消息根本不存在。这条不变量由 `return nil, err` 直接保证。

可迁移实践：**把消息补全与权限校验放在同一个同步段里，且补全要在校验之前完成编号**。这样做的好处是即使后续被 webhook 改写，`ServerMsgID` 也已经稳定，客户端可以拿它做幂等。适用条件是发送路径不能有跨网络的重试；代价是校验与补全耦合在一个函数里，改动要重新 review 整段。更简单的替代是把编号放到网关侧，但那样多入口就会各写一套。最小实现要保留的契约是「同一次调用只生成一个 ServerMsgID」。边界测试：让 webhook 把消息内容改掉，断言响应里的 `Modify` 字段带回了改后的内容，且 `ServerMsgID` 未变。

### 异步层：msgtransfer 与 push

用途是承接 Kafka，把「一条待投递的消息」变成「一个有 `seq` 的持久消息」并推动在线推送。它解决的矛盾是：发送要快，但编号必须唯一且有序。

`msgtransfer` 只订阅两个 topic：`toRedis` 与 `toMongo`（`internal/msgtransfer/init.go:103-110`）。消费组名来自配置，默认 `redis` 与 `mongo`（`config/kafka.yml:12-26`）。并发度不是 Kafka 参数，而是进程内的 batcher：

```go
// 节选 internal/msgtransfer/online_history_msg_handler.go:101-124，注释已翻译
	b := batcher.New[ConsumerMessage](
		batcher.WithSize(size),          // 单批最多 500 条
		batcher.WithWorker(worker),      // 50 个 worker
		batcher.WithInterval(interval),  // 100ms 兜底刷出
		batcher.WithDataBuffer(mainDataBuffer),
		batcher.WithSyncWait(true),
		batcher.WithBuffer(subChanBuffer),
	)
	b.Sharding = func(key string) int {
		hashCode := stringutil.GetHashCode(key)
		return int(hashCode) % och.redisMessageBatches.Worker()
	}
	b.Do = och.do
	och.redisMessageBatches = b

	och.redisMessageBatches.OnComplete = func(lastMessage *ConsumerMessage, totalCount int) {
		lastMessage.Raw.Mark()
		lastMessage.Raw.Commit()
	}
```

分片函数是这一层的核心：`hash(MQ key) % worker`，而 MQ key 对群是 `groupID`、对单聊是排序后的 `{a}_{b}`。同一个会话因此永远落在同一个 worker 上，串行处理，`seq` 的单调性由此而来。

分流逻辑把一批消息拆成四类，再由 `handleMsg` 依次处理：

```mermaid
flowchart TD
    accTitle: toRedis 消费后的分流与提交
    A([toRedis 消费]):::entry --> B[按 key 哈希分片]:::core
    B --> C[[聚合 500 条]]:::async
    C --> D[拆成四类消息]:::core
    D --> E[(Redis 取号)]:::store
    E --> F[转发 toMongo]:::async
    F --> G[转发 toPush]:::async
    G --> H([批结束提交位点]):::ok
    E -.->|失败| H
```

虚线是这条链路最脆弱的地方：`handleMsg` 里写 Redis 失败只 `log.ZWarn` 然后 `return`（`online_history_msg_handler.go:267-271`），而 `do` 没有返回值，`OnComplete` 仍然无条件 `Commit`。==一次 Redis 抖动会让这批需要持久化的消息既不落库也不推送，且不会被重投==。

`toMongo` 侧就简单得多：`HandleChatWs2Mongo` 调 `BatchInsertChat2DB`，成功后 `val.Mark()`（`online_msg_to_mongo_handler.go:57-64`）。它的幂等来自 `seq` 的确定性映射，而不是去重表。

`push` 服务消费 `toPush`，先批量判断在线，再把在线用户交给「全部网关扇出」：

```go
// 节选 internal/push/push_handler.go:195-219，注释已翻译
func (c *ConsumerHandler) GetConnsAndOnlinePush(ctx context.Context, msg *sdkws.MsgData, pushToUserIDs []string) ([]*msggateway.SingleMsgToUserResults, error) {
	if msg != nil && msg.Status == constant.MsgStatusSending {
		msg.Status = constant.MsgStatusSendSuccess
	}
	// 一次批量查询，避免逐用户打 RPC
	onlineUserIDs, offlineUserIDs, err := c.onlineCache.GetUsersOnline(ctx, pushToUserIDs)
	if err != nil {
		return nil, err
	}
	var result []*msggateway.SingleMsgToUserResults
	if len(onlineUserIDs) > 0 {
		result, err = c.onlinePusher.GetConnsAndOnlinePush(ctx, msg, onlineUserIDs)
		if err != nil {
			return nil, err
		}
	}
	// 离线用户只回填结果，由离线推送通道接手
	for _, userID := range offlineUserIDs {
		result = append(result, &msggateway.SingleMsgToUserResults{UserID: userID})
	}
	return result, nil
}
```

#### 设计与实践（异步层）

组件层看，`msgtransfer` 负责取号与落库，`push` 只负责找到人，两者靠 `toPush` 解耦。子系统层看，设计理念是「用哈希换顺序、用批量换吞吐、用提交边界换简单」。batcher 把 500 条或 100ms 作为两个触发条件，本质是在延迟与吞吐之间取一个固定点。必须保持的不变量有两个：同一会话必须在同一 worker；`seq` 必须在写缓存之前分配。

可迁移实践：**消费者里用业务 key 做 worker 分片，而不是用消息偏移量**。偏移量分片会把同一会话的消息打散到不同协程，顺序立刻丢失。代价是 worker 数变化时需要重启（哈希取模会重排），且热点会话会打爆单个 worker。更简单的替代是单 worker 串行消费，吞吐不够再谈分片。最小实现要保留的契约是「分片键必须与顺序键一致」。边界测试：对同一 `conversationID` 连续投递两批消息，中间穿插另一个会话的大量消息，断言前者的 `seq` 仍然连续。

### 存储层：controller、database、cache

用途是把 `seq` 变成可读写的物理位置，并在 Redis 与 Mongo 之间维持可接受的偏差。三层分工是：`database` 定义持久化原语，`cache` 定义缓存与原子取号，`controller` 是唯一同时持有两者、决定先后顺序的地方。

```mermaid
classDiagram
    accTitle: 存储三层与消息分片模型
    class MsgTransferDatabase {
        +BatchInsertChat2Cache()
        +BatchInsertChat2DB()
        +MsgToMongoMQ()
    }
    class MsgDatabase {
        <<interface>>
        +Create()
        +UpdateMsg()
        +FindSeqs()
    }
    class MsgCache {
        <<interface>>
        +SetMessageBySeqs()
        +DelMessageBySeqs()
    }
    class SeqConversationCache {
        <<interface>>
        +Malloc()
        +GetMaxSeq()
    }
    class Producer {
        <<interface>>
        +SendMessage()
    }
    class MsgDocModel {
        +DocID string
        +GetDocID()
        +GetMsgIndex()
        +GetSingleGocMsgNum()
    }
    MsgTransferDatabase --> MsgDatabase
    MsgTransferDatabase --> MsgCache
    MsgTransferDatabase --> SeqConversationCache
    MsgTransferDatabase --> Producer
    MsgDatabase ..> MsgDocModel
```

映射关系：`MsgDatabase` 即 `database.Msg`，`MsgCache` 即 `cache.MsgCache`，`SeqConversationCache` 即 `cache.SeqConversationCache`，`Producer` 即 `mq.Producer`；`MsgTransferDatabase` 对应 `controller.msgTransferDatabase`。这一层没有依赖注入容器——`internal/msgtransfer/init.go:69-100` 与 `internal/rpc/msg/server.go:90-134` 各自把 Mongo 实现、Redis 实现和 controller 手工拼起来，换实现要改启动代码。

分片规则是全篇最值得抄的一段，因为它把「位置」变成了纯计算：

```go
// 节选 pkg/common/storage/model/msg.go:24-30,100-141，注释已翻译
const (
	singleGocMsgNum = 100 // 一个文档承载 100 条消息
	MsgTableName    = "msg"
)

func (*MsgDocModel) GetSingleGocMsgNum() int64 { return singleGocMsgNum }

func (*MsgDocModel) GetMsgIndex(seq int64) int64 {
	return (seq - 1) % singleGocMsgNum // 文档内的数组下标
}

func (m *MsgDocModel) GetDocID(conversationID string, seq int64) string {
	seqSuffix := (seq - 1) / singleGocMsgNum
	return m.indexGen(conversationID, seqSuffix)
}

func (*MsgDocModel) indexGen(conversationID string, seqSuffix int64) string {
	return conversationID + ":" + strconv.FormatInt(seqSuffix, 10)
}
```

`singleGocMsgNum5000` 与 `GetSingleGocMsgNum5000` 也有定义，但仓库内没有任何调用方，实际生效的仍是 100。

写入路径要同时处理「文档不存在」「文档已存在」「并发建文档」三种情况，所以它先试更新、再建块、撞唯一索引就退回更新：

```go
// 节选 pkg/common/storage/controller/msg.go:196-238，循环体内，seq 为当前序号，注释已翻译
		doc := model.MsgDocModel{
			DocID: db.msgTable.GetDocID(conversationID, seq),
			Msg:   make([]*model.MsgInfoModel, num), // 定长 100，空槽占位
		}
		// 只把落在同一个 docID 的连续段装进这一块
		var insert int
		for j := i; j < len(fields); j++ {
			seq = firstSeq + int64(j)
			if db.msgTable.GetDocID(conversationID, seq) != doc.DocID {
				break
			}
			insert++
			doc.Msg[db.msgTable.GetMsgIndex(seq)] = &model.MsgInfoModel{
				Msg: fields[j].(*model.MsgDataModel),
			}
		}
		if err := db.msgDocDatabase.Create(ctx, &doc); err != nil {
			if mongo.IsDuplicateKeyError(err) {
				i--              // 并发方已经建好文档，退回去重试这一条
				tryUpdate = true // 后续改用更新模式
				continue
			}
			return err
		}
		tryUpdate = false
		i += insert - 1 // 跳过已写入的整段
	}
```

注意开头的连续性校验（`msg.Seq != firstSeq+i` 时直接报 `"seq is invalid"`）不在这段节选里，但它是整段的前提：==分片定位完全依赖 `seq` 连续，跳号会写进别的槽位，而且 Mongo 不会报任何错==。

#### 设计与实践（存储层）

组件层看，`database` 只管文档读写、`cache` 只管缓存与取号、`controller` 只管编排，三者之间没有反向依赖。子系统层看，核心设计是「用纯函数定位代替索引查询」。好处是写入不需要先读、重复投递天然幂等、读取可以按 `docID` 分组批量取。必须保持的不变量是「`seq` 连续且升序」，它防的是静默错位。取舍是单文档 100 条带来的跨文档查询成本：按区间拉消息时要先 `GetDocIDSeqsMap` 分组，再逐文档查。

可迁移实践：**用「固定容量 + 取模定位」替代「自增 ID + 二级索引」**。适用条件是你已经有连续的序号，且查询总是按序号区间；代价是单条删除要在数组里打标记而不是真删（这也是 `DelList` 存在的原因），文档会越来越大。更简单的替代是每条消息一个文档，代价是索引膨胀。最小实现要保留的契约是「容量常量与取模必须来自同一处」。边界测试：写入 `seq=100` 与 `seq=101`，断言前者落在 `doc:0` 的最后一个槽位、后者落在 `doc:1` 的第一个槽位；再重复写一次 `seq=100`，断言 Mongo 中该槽位内容不变而非新增一条。

## 核心运行链路

沿用 alice 发群消息的场景，三条链路分别对应「进队」「取号落库」「送达」。

### 链路一：发送在 MQ 处结束

```mermaid
sequenceDiagram
    accTitle: 发送请求在写入 MQ 后立即返回
    participant C as 客户端
    participant G as 网关
    participant S as msg 服务
    participant Q as Kafka
    C->>G: 1003 发送
    G->>S: SendMsg
    S->>S: 校验并生成 ServerMsgID
    S->>Q: toRedis 写入
    alt 入队成功
        Q-->>S: 确认
        S-->>G: 返回响应
        G-->>C: 回执不含 seq
    else 入队失败
        Q-->>S: 错误
        S-->>G: 返回错误
        G-->>C: 失败可重试
    end
```

同步等待只有两次：网关到 msg 的 gRPC，msg 到 Kafka 的 produce ack。==从这里开始，alice 的手机上就已经有 `serverMsgID`，但服务端还没有 `seq`==。

### 链路二：取号、写缓存、落库

```mermaid
sequenceDiagram
    accTitle: 消费侧取号后先写缓存再落库
    participant Q as Kafka toRedis
    participant T as msgtransfer
    participant R as Redis
    participant M as toMongo 消费
    participant D as MongoDB
    Q->>T: 一批同会话消息
    T->>R: 原子取号并写消息缓存
    alt 缓存成功
        T->>M: 转发同批消息
        M->>D: 按 seq 写入分片文档
        D-->>M: 成功或已存在
    else 缓存失败
        T->>T: 记日志丢弃本批
    end
    T->>Q: 批结束提交位点
```

这里有两个独立的异步交接：`toRedis` 到 `toMongo` 是第一次，Mongo 落库是第二次。==`seq` 在写缓存的那一刻就已经对外可见，落库只是把它变成持久事实==。所以「Redis 有、Mongo 无」是一个正常存在的窗口，最长等于消息缓存的 24 小时 TTL。

### 链路三：推送到端

```mermaid
sequenceDiagram
    accTitle: 在线推送按网关扇出到各端
    participant P as push 服务
    participant G as 网关
    participant C as 客户端
    P->>P: 批量查在线用户
    P->>G: 批量推送 RPC
    G->>G: 查进程内连接表
    alt 在线且可推
        G-->>C: 2001 推送帧
    else iOS 处于后台
        G-->>P: 跳过并标记失败
    end
```

推送是「尽力而为」：`DefaultAllNode` 并发调用所有网关，`errgroup` 里的错误被吞掉并返回 nil（`internal/push/onlinepusher.go:88-118`），网关侧 iOS 后台连接直接返回 `ErrIOSBackgroundPushErr`（`hub_server.go:155-159`）。丢掉的推送不会重试，只能靠客户端重连后按 `seq` 补。

把三条链路的提交点摊开，失败责任就清楚了：

| 阶段 | 提交点 | 谁写 | 失败后的行为 |
| --- | --- | --- | --- |
| 入队 | Kafka ack | msg 服务 | 返回错误，客户端可重试，可能重复 |
| 取号 | Redis `CURR` | msgtransfer | 当前实现丢整批，不重投 |
| 写缓存 | Redis `MSG_CACHE` | msgtransfer | 同上 |
| 落库 | Mongo `$set` 槽位 | toMongo 消费者 | 重投同 `seq` 覆盖，幂等 |
| 推送 | WS 写帧 | 网关 | 不重试，靠 `seq` 补齐 |

### 设计与实践

三条链路共同保证的是「发送与持久化解耦，顺序由消费侧单写者保证」。取舍在于确认语义被分段：alice 的回执只覆盖第一段，后面两段失败她都不会知道。可迁移实践是**为每个阶段定义明确的提交点，并让失败责任落在该阶段的拥有者身上**；代价是端到端可观测性要靠日志把 `operationID`、`serverMsgID`、`seq` 串起来。边界测试：在写缓存前 kill 掉 msgtransfer，重启后断言该批消息既不在 Mongo 也没有补推——这正是当前实现的行为，如果你的业务不能接受，就必须在这里加可靠性投递。

## 关键机制与设计取舍

### 机制：消费侧取号与双层额度窗口

读图目标：一次 `Malloc` 请求在 Redis 里会走哪四条分支，什么时候才回源 Mongo。

```mermaid
flowchart TD
    accTitle: 取号脚本的四条分支
    A([请求 N 个序号]):::entry --> B{键是否存在}:::core
    B -->|否| C[加锁并回源]:::warn
    B -->|是| D{是否被锁定}:::core
    D -->|是| E[等待后重试]:::warn
    D -->|否| F{额度是否够}:::core
    F -->|否| C
    F -->|是| G([推进 CURR]):::ok
    C --> H([写回额度]):::ok
```

键是 `MALLOC_SEQ:{conversationID}`，一个 Hash，字段为 `CURR`（已分配到哪）、`LAST`（已从 Mongo 预留到哪）、`LOCK`、`TIME`，TTL 365 天（`pkg/common/storage/cache/cachekey/seq.go`、`seq_conversation.go:20-28`）。核心是一段 Lua：

```lua
-- 节选 pkg/common/storage/cache/redis/seq_conversation.go:244-312，注释为讲解补充
local curr_seq = tonumber(redis.call("HGET", key, "CURR"))
local last_seq = tonumber(redis.call("HGET", key, "LAST"))
if size == 0 then
    -- 只读当前上限，同时续期，不消耗序号
    redis.call("EXPIRE", key, dataSecond)
    return {0, curr_seq, last_seq, redis.call("HGET", key, "TIME")}
end
local max_seq = curr_seq + size
if max_seq > last_seq then
    -- 本地额度不够：把 CURR 推到 LAST 并加锁，交给 Go 侧回源 Mongo
    redis.call("HSET", key, "LOCK", lockValue)
    redis.call("HSET", key, "CURR", last_seq)
    redis.call("EXPIRE", key, lockSecond)
    return {3, curr_seq, last_seq, lockValue, mallocTime}
end
-- 额度够：原子推进，返回推进前的值，调用方从 curr_seq+1 开始用
redis.call("HSET", key, "CURR", max_seq)
redis.call("EXPIRE", key, dataSecond)
return {0, curr_seq, last_seq, mallocTime}
```

::principle[序号只能由持有 LOCK 的调用方推进]这条不变量由 Lua 的原子执行保证——Redis 官方文档明确「脚本原子执行」。真正兜底的是 Mongo 的 `$inc`：`seqConversationMongo.Malloc` 用 `FindOneAndUpdate` 一次把 `max_seq` 加上 `size`，再返回「加之前的值」，这是跨进程也不会重复的唯一真值源（`pkg/common/storage/database/mgo/seq_conversation.go:51-69`）。

额度窗口是性能与正确性的折中：预留量 = 群聊 100 / 单聊 50 再加本次条数（`getMallocSize`）。代价是 ==进程崩溃会在 `seq` 上留下永久空洞==，读路径把空洞补成「已删除」占位消息；好处是正常路径完全不碰 Mongo。有意思的是 `GetMaxSeq` 直接调用 `Malloc(size=0)`，而 `getMallocSize(0)` 返回 0，`mgo.Malloc(0)` 又退化为纯读——所以「读最大序号」只多续期一次 TTL，不推进任何计数。

适用条件：读多写多、能接受空洞、有 Redis。更简单的替代是每次从 Mongo `$inc` 取一个号，省掉窗口与锁，代价是每批消息一次 Mongo 往返。最小实现要保留的契约是「Mongo 的 `max_seq` 单调且是唯一真值源」。边界测试：把 Redis 中该键删掉后并发取号 100 次，断言返回的 `seq` 无重复、且 Mongo 的 `max_seq` 等于已发放的最大值。

### 机制：100 条一文档与连续 seq 写入

读图目标：一次批量写入在「文档已存在」与「并发建文档」两种情况下分别走哪条边。

```mermaid
flowchart TD
    accTitle: 分片文档的写入与冲突回退
    A([一批连续 seq]):::entry --> B{seq 是否连续}:::core
    B -->|否| X[拒绝并报错]:::danger
    B -->|是| C[按槽位试更新]:::core
    C -->|已存在| E([跳过该条]):::ok
    C -->|未命中| F[新建整块文档]:::core
    F --> G{doc_id 冲突}:::warn
    G -->|是| C
    G -->|否| H([写入成功]):::ok
```

为什么是 100？源码只给了常量，没有任何注释说明动机，**材料未说明**。可核查的约束只有一条：MongoDB 单个 BSON 文档上限 16 MiB（官方文档），100 条消息的数组远低于这个上限，真正的原因更可能是「避免单文档数组无限增长导致整文档重写」——这是推断，不是作者原意。

这条机制真正的价值是幂等：因为 `seq → (docID, index)` 是纯函数，重复投递只会 `$set` 同一个槽位。`tryUpdate` 只是性能优化，让「已经写过」的批次跳过建块。文档注释里那句 `i--` 加 `tryUpdate = true` 是并发安全的兜底：新建撞上唯一索引说明别人先建好了，退回去用更新模式重试这一条。

这里还有一个容易踩的上限：`BatchInsertChat2Cache` 明确拒绝超过 100 条的一批（`msg_transfer.go:203-206`），而 batcher 的单批上限是 500。==如果同一会话在 100ms 内积压超过 100 条，这批消息会被直接拒绝并丢弃==，因为失败路径只记日志。

适用条件：序号连续、查询按区间。更简单的替代是「一条消息一个文档」，写入更简单但索引膨胀；或「一会话一文档」，容量一大就撞 16 MiB。最小实现要保留的契约是「定位函数与容量常量同源」。边界测试：连续写入 250 条消息，断言生成 3 个文档且第 3 个只用了 50 个槽位；再重放第 2 个文档对应的 100 条，断言文档数量与内容都不变。

### 机制：进程内连接表与跨节点扇出

读图目标：一条 `toPush` 消息如何从「用户在线」走到「某一个设备收到帧」。

```mermaid
flowchart TD
    accTitle: 在线消息的扇出路径
    A[/toPush 消息/]:::entry --> B[批量查在线用户]:::core
    B --> C{是否在线}:::core
    C -->|否| D[转离线推送]:::warn
    C -->|是| E[[并发调用各网关]]:::async
    E --> F[查进程内连接表]:::core
    F --> G([逐端写 2001 帧]):::ok
```

在线判定与连接查找是两套数据：Redis 的 `ONLINE:{userID}` 是一个 ZSET，member 是 `platformID`、score 是该平台过期时间戳，TTL 30 分钟，网关每 10 分钟续期一次（`pkg/common/storage/cache/redis/online.go:33-54,86-138`）。真正的连接只在网关进程的 `userMap` 里，所以推送必须向所有网关节点发 RPC：

```go
// 节选 internal/push/onlinepusher.go:67-118，注释已翻译
	conns, err := d.disCov.GetConns(ctx, d.config.Discovery.RpcService.MessageGateway)
	if err != nil {
		return nil, err
	}
	var mu sync.Mutex
	var wg errgroup.Group
	maxWorkers := d.config.RpcConfig.MaxConcurrentWorkers
	if maxWorkers < 3 {
		maxWorkers = 3 // 至少 3 个并发，避免网关多时串行过慢
	}
	wg.SetLimit(maxWorkers)
	for _, conn := range conns {
		wg.Go(func() error {
			msgClient := msggateway.NewMsgGatewayClient(conn)
			reply, err := msgClient.SuperGroupOnlineBatchPushOneMsg(ctx, &msggateway.OnlineBatchPushOneMsgReq{
				MsgData: msg, PushToUserIDs: pushToUserIDs,
			})
			if err != nil {
				return nil // 单个网关失败不影响其他节点
			}
			mu.Lock()
			wsResults = append(wsResults, reply.SinglePushResult...)
			mu.Unlock()
			return nil
		})
	}
	_ = wg.Wait()
	return wsResults, nil
```

代价是扇出成本随网关数线性增长：N 个网关 × 每次推送一次 RPC，即使该用户不在其中任何一个节点上。网关侧还会按平台过滤：只有 iOS、Android 属于推送终端时 `OnlinePush` 才置 true，iOS 且 `IsBackground` 的连接直接不推。多端策略在 `registerClient` 里按 `MultiLogin.Policy` 分支处理，`DefalutNotKick` 不踢、`PCAndOther` 让 PC 端免踢，其余策略踢掉同端或同类旧连接并调 auth 的 `InvalidateToken`（`ws_server.go:374-437`）。策略常量来自 `github.com/openimsdk/protocol`，本仓库没有该模块源码，==具体数值与分支的对应关系材料未说明==。

适用条件：网关数量可控（十几台以内）、在线态可容忍最长 30 分钟延迟。更简单的替代是单网关或一致性哈希定位唯一网关；代价是失去横向扩展或引入重平衡。最小实现要保留的契约是「在线态必须带 TTL 且能续期」。边界测试：断掉一个网关进程但保留其 Redis 在线记录，断言 30 分钟内该用户的推送出现「假在线」、30 分钟后恢复正确。

### 机制：流式消息的 Redis 聚合

读图目标：一条流式消息在 Redis 里经历哪些状态，什么时候才会变成一条普通消息。

```mermaid
stateDiagram-v2
    accTitle: 流式消息在 Redis 中的生命周期
    [*] --> 聚合中: 首条 Stream 消息
    聚合中 --> 聚合中: 追加分包
    聚合中 --> 已结束: 收到 End 标志
    已结束 --> 已落库: 改写原消息内容
    已落库 --> [*]
    聚合中 --> 已释放: 键 24 小时到期
    已释放 --> [*]
```

状态矩阵：

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 聚合中 | 首条 `ContentType=Stream` 消息 | Redis Hash 建立，字段 `i_0..i_n`、`isEnd=false`，TTL 24h | 继续 `AppendStreamMsg` |
| 聚合中 | 追加分包 | 不校验连续性，只覆盖写 `i_{index}`；读时才校验 | 客户端保证 `StartIndex` 递增 |
| 已结束 | 请求带 `End=true` | `isEnd=true`，同步调 `ModifyMessage` 改写原消息内容 | 失败时后台退避重试 10 次 |
| 已落库 | 改写成功 | 消息正文里带完整 `packets` 与 `End` | 后续按普通消息读取 |
| 已释放 | Redis TTL 到期 | 未结束的流直接消失，Mongo 里仍是首条消息的内容 | 无补偿，需业务侧重发 |

聚合结构是一个 Hash，分包按下标存字段：

```go
// 节选 pkg/common/storage/cache/redis/stream_msg.go:38-71，注释已翻译
func (x *streamMsg) AppendStreamMsg(ctx context.Context, conversationID string, clientMsgID string, startIndex int, packets []string, end bool, retPacket bool) (*cache.StreamMsg, error) {
	key := x.getMsgKey(conversationID, clientMsgID)
	pipeline := x.rdb.Pipeline()
	for i, packet := range packets {
		pipeline.HSet(ctx, key, "i_"+strconv.Itoa(startIndex+i), packet)
	}
	pipeline.HSet(ctx, key, "isEnd", end)
	pipeline.HSet(ctx, key, "updateTime", time.Now().UnixMilli())
	// 每次追加都续期，避免长流被 TTL 截断
	pipeline.Expire(ctx, key, 24*time.Hour)
	if retPacket {
		mapCmd = pipeline.HGetAll(ctx, key)
	}
	if _, err := pipeline.Exec(ctx); err != nil {
		return nil, err
	}
	// 读回后由 mapToStreamMsg 校验下标从 0 到 max 是否连续
	return x.mapToStreamMsg(data, retPacket)
}
```

`mapToStreamMsg` 里有一段 `packet index is not continuous` 的校验（`pkg/common/storage/cache/redis/stream_msg.go:130-133`），它只在读的时候生效——写入端允许跳号，读出来才报错。这个设计把「乱序」变成了读失败而不是写失败，好处是网络重传可以乱序到达，坏处是坏数据会一直留在 Redis 里直到 TTL。

10 分钟这个数字只出现在读路径：`GetStreamMsg` 发现 `now - UpdateTime >= 10min` 时，把响应的 `End` 置为 true 并给出 `DeadlineTime`，但**不会改写 Redis 里的 `isEnd`，也不会落库**（`internal/rpc/msg/stream_msg.go:148-153`）。::warning[读时判活不等于状态变更]下一次追加仍会成功，因为 `GetStreamMsgEnd` 读的仍是 `isEnd`。

适用条件：流式内容可以容忍最终只有一份快照、且总时长在 10 分钟内。更简单的替代是每个分包都当普通消息发，代价是消息表膨胀。最小实现要保留的契约是「分包下标可校验、键必须带 TTL」。边界测试：追加 `i_0`、`i_1` 后跳过 `i_2` 直接写 `i_3`，断言读取报下标不连续；再补写 `i_2`，断言读取恢复正常。

## 实践建议

### 最小可运行接入

先认清仓库的入口结构，避免在 `internal` 里找不到启动点：

```text
open-im-server/
├── cmd/                     每个进程一个 main，只调用 cmd 包
│   ├── openim-api/          HTTP 入口
│   ├── openim-msggateway/   WebSocket 入口
│   ├── openim-msgtransfer/  Kafka 消费者
│   └── openim-push/         推送消费者
├── internal/                业务实现，按进程分目录
│   ├── api/                 Gin 路由与 handler
│   ├── msggateway/          连接、帧、心跳、订阅
│   ├── rpc/msg/             发送编排
│   └── msgtransfer/         取号、落库、转发
├── pkg/common/storage/      controller / database / cache
├── config/                  每个进程一个 yml，外加 share.yml
└── start-config.yml         每个服务的实例数
```

本地起一套最小环境只需要三步：`bootstrap.sh` 装 mage 并拉依赖、`docker compose up -d` 起 Mongo/Redis/Kafka/etcd/MinIO、`mage start` 拉起构建产物与服务。`start-config.yml` 里的实例数是部署形态的直接证据：

```yaml
# 节选 start-config.yml：同一服务的实例数
# 实例数不是端口数，多实例还需要在各自的 yml 里配多个端口
services:
  openim-api: 1          # 无状态，按 HTTP 流量扩
  openim-msggateway: 1   # 有状态，扩容等于连接迁移
  openim-rpc-msg: 1      # 只写 MQ，压力最小
  openim-msgtransfer: 8  # 消费组，靠实例数堆吞吐
  openim-push: 8         # 同上
```

配置侧只有两处必须先确认：`config/share.yml` 的 `queue` 决定用 Kafka 还是 Redis Stream（单机可用 memory，微服务不行），`config/kafka.yml` 的四个 topic 与消费组名必须成对出现。多实例不是改配置文件的数量，而是给同一服务配多个端口，再改 `start-config.yml`（`config/README.md` 有示例）。

调用发送接口时要记得它只给管理员用：token 来自 `/auth/get_admin_token`（请求体由 `github.com/openimsdk/protocol` 的 `auth` 包定义，本仓库不含该定义），调用时放在 `token` 头里。

```bash
# 以管理员身份发一条消息
curl -s http://127.0.0.1:10002/msg/send_msg \
  -H 'Content-Type: application/json' \
  -H "token: ${ADMIN_TOKEN}" \
  -d '{
    "recvID": "bob",
    "sendID": "imAdmin",
    "contentType": 101,
    "sessionType": 1,
    "content": {"content": "hello"}
  }'
```

::warning[枚举值不在本仓库]`contentType` 与 `sessionType` 是 `protocol` 模块 `constant` 包里的整数枚举，本仓库没有该模块源码，==示例中的 101 与 1 只是占位，必须按该模块的定义填写==。仓库内可核对的线索是 `pkg/apistruct/manage.go:27-28`：`sessionType` 为 2 或 3 时 `groupID` 必填，说明 2、3 属群聊。返回体里有 `serverMsgID`、`clientMsgID`、`sendTime`，==没有 `seq`==；要拿 `seq` 得等推送或调 `/msg/pull_msg_by_seq`。

### 部署边界

```mermaid
flowchart TD
    accTitle: 单机部署下的进程与外部依赖
    subgraph L1[接入]
        A[openim-api]:::entry
        B[msggateway]:::entry
    end
    subgraph L2[计算]
        C[rpc 服务组]:::core
        D[msgtransfer]:::async
        E[push]:::async
    end
    subgraph L3[基础设施]
        F[(Kafka)]:::store
        G[(Mongo/Redis)]:::store
        H[(etcd)]:::store
    end
    A --> C
    B --> C
    C --> F
    C --> G
    C --> H
    D --> F
    D --> G
    E --> F
    E --> B
```

扩容时要区分的三类进程：api 与 rpc 无状态，直接加实例并注册到 etcd；msgtransfer 与 push 是消费组，加实例会自动分摊分区，但**不要超过 Kafka 分区数**，否则多出来的实例空转；msggateway 有状态，扩容后新连接落到新节点，老连接不会迁移，需要客户端重连才会均衡。

### 选型决策

```mermaid
flowchart TD
    accTitle: 是否直接采用 OpenIM 的判断
    A([需要 IM 能力]):::entry --> B{必须私有化}:::core
    B -->|否| C[优先托管服务]:::warn
    B -->|是| D{团队能运维中间件}:::core
    D -->|否| E[单机全量先跑通]:::warn
    D -->|是| F{日消息超百万}:::core
    F -->|否| E
    F -->|是| G([拆分异步与 RPC]):::ok
```

判断条件里最容易被低估的是「运维 Go 与中间件」：这套系统的最小可用形态需要 Mongo、Redis、Kafka、etcd 四个有状态组件，缺一个都跑不起来。日消息量不到百万时，单机全量部署加 8 个 msgtransfer 实例通常够用，先别急着拆微服务。

### 排障路径

```mermaid
flowchart TD
    accTitle: 消息未送达的分层排查
    A([对方未收到]):::entry --> B{发送方拿到回执}:::core
    B -->|否| C[查鉴权与入队]:::danger
    B -->|是| D{重连后能补齐}:::core
    D -->|能| E[查推送与在线态]:::warn
    D -->|不能| F[查取号与写缓存]:::danger
    F --> G[查分片写入]:::warn
```

可观察症状与下一步检查要配对使用：发送方没回执，先看 `msg` 服务日志里的 `MsgToMQ` 错误与 Kafka 可用性；有回执但对方收不到，先让对方重连，能补齐说明是推送问题（查 `toPush` 消费与 `ONLINE` 键），补不齐说明是取号或落库问题（查 `MALLOC_SEQ` 与 `doc_id` 对应文档是否真的写入）。日志里把 `operationID`、`serverMsgID`、`seq` 三个值串起来，基本能定位到具体阶段。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 发送不能等落库 | 入口只做校验与入队，回执不带 `seq` | 业务要求强一致时改为同步落库或事务消息 | 给 Mongo 注入 500ms 延迟，断言发送 P99 不变 |
| 同会话必须有序 | 用业务 key 哈希固定 worker | 多租户场景把 tenantID 并入分片键 | 并发两批同会话消息，断言 `seq` 连续无重复 |
| 单文档容量固定 | 固定容量 + 纯函数定位 | 消息体积差异大时按字节动态分块，需额外索引 | 随机 `seq` 写入后按区间读，断言无缺失 |
| 连接状态在进程内 | 连接态与在线态分离，跨节点扇出 | 网关超过二十台时改为发布订阅或一致性哈希 | 摘掉一个网关，断言重连后能补齐 |
| Redis 额度窗口取号 | 原子脚本 + DB `$inc` 兜底 | 无 Redis 场景改为 DB 序列加本地批 | 杀进程重启，断言 `seq` 只有空洞、不回退 |

### 什么可以简化，什么不能

可以简化：单机部署时把 `queue` 切成 memory，省掉 Kafka；关掉 rockscache 直连 Mongo，用延迟换一致性调试的确定性；只跑一个网关，省掉扇出；把 msgtransfer 与 msg 合并成一个进程，省一次部署。

不能简化：`seq` 的分配必须单写者；`doc_id` 与槽位必须来自同一个取模；在线态必须带 TTL；入队失败必须对调用方可见。这四条任意一条破了，表现出来都是「偶尔丢消息」或「顺序错乱」，而且很难复现。

::success[可验证的成功结果]按上面的最小实现跑通后，你应该能观察到：同一会话 1000 条消息的 `seq` 严格连续、重复投递不增加文档数量、杀掉一个网关后重连能补齐、Redis 中未结束的流在 24 小时后消失而 Mongo 里的首条消息仍在。

## 参考来源

### 相关高星 GitHub 仓库

- [openimsdk/protocol](https://github.com/openimsdk/protocol)：消息、会话、用户等 protobuf 定义与 `constant` 包，本文所有请求结构与平台常量都来自这里，阅读 `SendMsgReq`、`MsgData` 时必备。
- [openimsdk/openim-sdk-core](https://github.com/openimsdk/openim-sdk-core)：客户端核心 SDK，补全本文止步于服务端的「客户端如何比对 `seq`、如何重连」这一段。
- [openimsdk/chat](https://github.com/openimsdk/chat)：业务后台参考实现，包含用户注册登录，与 Open-IM-Server 一起部署，是接 HTTP 开放接口的现成例子。
- [openimsdk/openim-docker](https://github.com/openimsdk/openim-docker)：官方部署编排，对照它可以确认部署图里各组件的启动顺序与依赖。
- [dtm-labs/rockscache](https://github.com/dtm-labs/rockscache)：存储层使用的缓存库，想弄清 `TagAsDeletedBatch2` 的延迟双删与强一致代价时应读它的实现。

### 相关深度文章与官方资料

- [MongoDB Manual: Limits](https://www.mongodb.com/docs/manual/reference/limits/)：官方给出单个 BSON 文档 16 MiB 上限，是理解「为什么消息要按 100 条拆文档」的硬约束。
- [Redis: Scripting with Lua](https://redis.io/docs/latest/develop/programmability/eval-intro/)：说明脚本原子执行与阻塞语义，是 `MALLOC_SEQ` 取号脚本正确性的依据。

---

**未核对/风险提示**：`contentType`、`sessionType` 的枚举值与 `MultiLogin.Policy` 的数值映射来自 `github.com/openimsdk/protocol`，该模块不在本地，未核对，文中已标为占位；`docs.openim.io` 与 Kafka 官方文档在本轮网络下不可达，故未纳入来源；`BatchInsertChat2Cache` 超 100 条即丢批、以及 Redis 写失败不重投的结论来自源码阅读与调用链推断，未做运行态验证。
