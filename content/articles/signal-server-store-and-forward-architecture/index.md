---
slug: signal-server-store-and-forward-architecture
title: Signal Server 消息投递架构：版本戳队列、设备占用与封缄发送
summary: 从一条跨设备密文消息出发，拆解 Signal Server 如何用设备集校验、FoundationDB 版本戳队列、单设备连接占用与推送补偿，构建可恢复的存储转发链路。
topics:
- open-source
tags:
- architecture
- protocol
- runtime
- state-machine
- store-and-forward
language: zh
status: published
access: free
published_at: 2026-12-16T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/signalapp/signal-server
  references: []
  generated_at: 2026-12-16T03:34:30.543Z
---

## 核心结论

- Signal Server 不是把密文直接转发给在线连接，而是先为每台目标设备写入一条可恢复的队列记录，再决定是否通过 WebSocket 或推送唤醒它。==推送只是唤醒信号，队列才是事实来源==。
- 每个设备队列以 FoundationDB 的版本戳作为提交顺序，写入、在线占用检查和“有新消息”监视键更新在同一事务中完成；客户端确认后才删除条目。==入队成功不等于设备已读，只有客户端返回 2xx 才删除队列条目==。
- 目标设备集合和每台设备的注册 ID 属于协议状态，而不是可长期缓存的地址簿。服务端用 `409` 与 `410` 把设备集失配变成显式背压，让发送方刷新设备列表并重新加密。==409 与 410 是设备集失配的显式背压==。
- 同一设备的目标是只让一个投递泵继续消费，依靠 FoundationDB 中的在线占用值、stream ID 和冲突检测实现；它本质上是软占用，不是严格租约。==presence 只减少双消费者，不提供严格一次投递==，客户端仍需按 `serverGuid` 与服务端时间戳去重。
- 封缄发送把“发送者是谁”的认证移到收件端，服务端只验证访问目标所需的密钥或群发令牌；访问密钥路径把目标不存在与授权失败合并，避免成为账号存在性探针。

## 背景

设想 Alice 用主设备给 Bob 发一条加密消息。Bob 有一台离线手机和一台在线平板；Alice 自己还有一个桌面端需要收到同步消息。Alice 的客户端会为 Bob 的每台设备分别生成密文信封，服务端只看到目标设备、注册 ID、密文和时间戳，不能解密正文。

服务端需要同时满足几件事：离线手机不能丢消息；在线平板要尽快收到；网络断开后不能依赖内存重发；设备被移除或重新注册后，发送方不能继续用旧设备集；推送服务变慢或失败，不能拖垮消息提交；服务端在封缄发送模式下不应知道真实发送者。这个组合决定了它必须采用“每设备持久队列 + 唤醒补偿 + 运行时代际校验”的存储转发结构，而不是一个简单的在线消息总线。

| 约束 | 架构响应 | 代价 |
| --- | --- | --- |
| 服务端不可解密正文 | 按目标设备保存不透明信封，客户端负责逐设备加密 | 消息大小与设备数线性相关 |
| 接收方可能离线 | FoundationDB 持久队列，推送只负责唤醒 | 发送延迟包含一次持久化提交 |
| 同一账号多设备 | 按设备 ID 扇出、按设备确认删除 | 客户端需要同步消息与去重 |
| 设备会移除或重新注册 | 发送前校验设备集合与注册 ID，返回 409 或 410 | 发送方需要刷新密钥与设备表后重试 |
| 连接会断开、确认会丢失 | 至少一次投递；确认前不删除 | 可能重复投递，客户端必须幂等 |
| 隐藏发送者身份 | 封缄发送、访问密钥、群发令牌 | 不能依赖发送者身份做全部限流与风控 |
| 推送服务不可靠 | 推送异步执行；队列保留到确认 | 离线消息的唤醒可能延迟 |

本文以提交 `cab0ce62dec1` 的 `signalapp/signal-server` 源码为准。除特别说明外，源码路径均相对 `service/src/main/java/org/whispersystems/textsecuregcm/`；`websocket-resources` 模块会单独标注。附件与备份走独立的对象存储路径，不参与本文的消息队列事务。

## 系统全景

### 典型用例

Alice 完成一次向 Bob 的发送后，服务端要得到三个可观察结果：Bob 的两台设备各自有一条独立信封；离线手机获得一次唤醒；在线平板最多由一个连接继续排空队列。若平板又建立第二条连接，旧连接应被关闭并让出新连接，但未确认的消息不能因此消失。

如果 Bob 刚刚移除手机，Alice 仍拿着旧的设备表发送，服务端应返回 `410` 或 `409`，而不是悄悄把消息写入一个不会再被消费的队列。若 Bob 的手机重新打开应用，它应先在 FoundationDB 中取得该设备的在线占用，再读取队列；读取到的每条消息要等它返回 `2xx` 后才删除。

这条用例把系统分成三块：接入与身份、消息路由与持久队列、唤醒与在线接收。下面两张图分别看发送路径和接收路径。

### 分层组件图

先看一次发送请求如何穿过接入层、设备目录和持久队列。读图目标是确认“校验发生在写入前，推送发生在写入后”，并看清哪些组件只是编排者、哪些组件真正持有状态。

```mermaid
flowchart TD
    accTitle: 发送请求穿越哪些组件
    subgraph ClientLayer[客户端]
        Alice([发送端]):::entry
    end
    subgraph ServerLayer[服务进程]
        Edge[HTTP 接入层]:::core
        Auth[账户与设备目录]:::core
        Router[[消息路由器]]:::core
        Push[推送调度器]:::async
    end
    subgraph StorageLayer[有状态存储]
        Queue[(FDB 设备队列)]:::store
    end
    Alice -->|HTTPS| Edge
    Edge --> Auth
    Edge --> Router
    Router -->|使用设备快照| Auth
    Router --> Queue
    Router -->|离线唤醒| Push
    Push --> APNs[APNs 与 FCM]:::external
```

再看接收侧。读图目标是区分两类“状态”：消息本体在设备队列中，而“当前由哪个连接消费”记录在独立的在线占用里；确认删除只作用于队列条目，不作用于占用本身。

```mermaid
flowchart TD
    accTitle: 在线接收如何从存储走到客户端
    subgraph ClientLayer[客户端]
        Bob([接收端]):::entry
    end
    subgraph ServerLayer[服务进程]
        WS[WebSocket 网关]:::core
        Conn[连接投递泵]:::core
        Stream[[消息流接口]]:::core
        Push[推送调度器]:::async
    end
    subgraph StateLayer[FDB 状态]
        Presence[(在线占用)]:::store
        Queue[(设备队列)]:::store
    end
    Bob -->|WSS| WS
    WS --> Conn
    Conn --> Stream
    Conn --> Presence
    Stream -->|读取| Queue
    Stream -->|确认删除| Queue
    Conn -->|取消延迟推送| Push
```

### 组件职责映射

| 子系统 | 组件 | 主要职责 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 接入与身份 | HTTP 接入层 | 识别已认证、封缄或故事请求，解析目标账号，映射设备错误 | 客户端 | 消息列表到入队结果或 409/410 | 无持久状态 | `controllers/MessageController.java#sendMessage` |
| 接入与身份 | 设备目录 | 维护设备集合、注册 ID、密钥与账号缓存；绑定和移除设备 | 接入层、消息路由 | 设备变更到新的账号快照 | DynamoDB 为主，Redis 缓存 | `storage/AccountsManager.java#addDevice`、`#removeDevice` |
| 消息路由与队列 | 消息路由器 | 校验设备集、构造信封、按设备写入队列、决定是否唤醒 | HTTP 接入层 | 设备信封映射到队列提交结果 | 无持久状态 | `push/MessageSender.java#sendMessages` |
| 消息路由与队列 | FoundationDB 持久队列 | 版本戳写入、在线占用、可用性监视、读取与确认删除 | 消息路由、投递泵 | 信封到版本戳条目 | FoundationDB 设备队列与 presence | `storage/foundationdb/FoundationDbMessageStore.java#insert` |
| 唤醒与在线接收 | 推送调度器 | 对离线设备立即推送或延迟调度；取消已安排的通知；处理失效令牌 | 消息路由、投递泵 | 设备与紧急标记到 APNs/FCM 通知 | Redis 调度结构、账号中的推送令牌 | `push/PushNotificationManager.java#sendNotification` |
| 唤醒与在线接收 | WebSocket 投递泵 | 建立在线占用、排空历史队列、逐条发送并等待确认、监听新消息 | WebSocket 网关 | 设备队列到客户端 RPC 与确认 | 连接内存订阅，FDB 占用 | `websocket/WebSocketConnection.java#start`、`#sendMessage` |

### 职责划分依据

从依赖结构可以推断，这三层边界不是单纯按技术分层，而是按“状态变化速度”和“故障影响面”拆开的。

- **设备目录与消息队列分开**：设备目录回答“应该发给谁”，队列回答“已经发生了什么”。如果两者合并，设备变更与消息写入要么落入同一个分布式事务，要么共享同一套扩容与故障域；现在设备集是请求开始时读取的快照，消息队列则按目标账号独立分片。
- **消息路由与队列实现分开**：`MessageSender` 只依赖 `MessagesManager` 暴露的插入语义，读取侧依赖 `MessageStream` 接口。队列从其他存储迁移到 FoundationDB 时，投递泵不需要理解版本戳和分片细节。
- **推送与在线投递分开**：推送是“叫醒服务”，允许延迟、重复、失败；在线投递是“把队列条目送到并等确认”。如果把它们放进同一个同步调用链，APNs 或 FCM 的抖动就会直接变成发送请求的尾延迟和超时。

把边界合并会带来具体的工程问题：设备目录和消息队列共享热点会让一次设备变更阻塞大量发送；推送与投递耦合会让“已入队”与“已推送”被误当成同一件事；路由直接操作存储实现则会让重试、分片和确认协议散落在控制器里，无法单独验证。

## 核心组件逐一拆解

### 核心类型与依赖关系

先看消息投递的抽象关系，读图目标是分清哪些约束由接口和类型保证，哪些只能在运行时检查。

```mermaid
classDiagram
    accTitle: 消息投递的接口与实现关系
    class MessageController {
        -MessageSender messageSender
        +sendMessage()
    }
    class MessageSender {
        +sendMessages()
        +sendMultiRecipientMessage()
    }
    class MessagesManager {
        +insert()
        +getMessages()
    }
    class MessageStream {
        <<interface>>
        +getMessages()
        +acknowledgeMessage()
    }
    class FoundationDbMessageStream
    class FoundationDbMessageStore {
        +insert()
        +getMessages()
        +delete()
    }
    class PushNotificationManager {
        +sendNewMessageNotification()
    }
    MessageController ..> MessageSender
    MessageSender ..> MessagesManager
    MessageSender ..> PushNotificationManager
    MessagesManager ..> MessageStream : 返回
    MessageStream <|.. FoundationDbMessageStream
    MessagesManager ..> FoundationDbMessageStore
    FoundationDbMessageStream ..> FoundationDbMessageStore
```

图中的关键连线都能在源码中对应到符号：`MessageController` 持有 `MessageSender`；`MessageSender` 调用 `MessagesManager.insert` 和 `PushNotificationManager.sendNewMessageNotification`；`MessagesManager.getMessages` 返回 `MessageStream`；`FoundationDbMessageStream` 实现该接口并持有 `FoundationDbMessageStore`。

```java
// service/src/main/java/org/whispersystems/textsecuregcm/storage/MessageStream.java
// 节选；注释为讲解补充
public interface MessageStream {

  // 队列有界读取后发一次 QueueEmpty，随后无限监听新消息
  Flow.Publisher<MessageStreamEntry> getMessages();

  // 确认收到某条消息；实现可以立即删除，也可以延迟批量删除
  CompletableFuture<Void> acknowledgeMessage(UUID messageGuid, long serverTimestamp);
}
```

类型系统保证调用方只能通过 `getMessages` 和 `acknowledgeMessage` 使用队列，存储替换不会破坏投递泵的编译期契约；它不保证 `messageGuid` 一定对应已发送条目，不保证消息只出现一次，也不保证客户端是在成功处理后确认。**设备集是否最新、在线占用是否唯一、确认是否及时**，都只能由运行时检查。

### 子系统一：接入与身份

#### 组件：HTTP 发送入口

`MessageController` 负责把 HTTP 请求翻译成三条发送语义：已认证发送、封缄发送、故事发送；同时处理自发自收的同步消息。它不写队列，也不直接发包，只做认证、目标解析、参数校验和异常映射。

| 用法 | 触发条件 | 调用入口 | 输入到输出或副作用 |
| --- | --- | --- | --- |
| 已认证发送 | 请求带设备 Basic 凭据，目标是其他账号 | `sendMessage` 转 `sendIdentifiedSenderIndividualMessage` | 目标存在时限流并交给消息路由；发送方有多设备时响应 `needsSync=true` |
| 自发同步 | 已认证，目标就是自己的 ACI | `sendSyncMessage` | 只允许 ACI，向自己的其他设备入队，响应不要求再同步 |
| 封缄发送 | 未认证，携带访问密钥或群发令牌 | `sendSealedSenderMessage` | 访问密钥路径对目标不存在返回 401；群发令牌路径先验令牌再解析目标 |
| 故事发送 | `story=true` | `sendStoryMessage` | 不做访问校验；目标不存在也返回 200，避免枚举账号 |

读图目标是看清认证方式的分叉，以及为什么故事路径不能复用普通发送对目标缺失的错误响应。

```mermaid
flowchart TD
    accTitle: 一条发送请求如何选择认证路径
    Req([PUT 消息]):::entry --> Method{请求身份}:::core
    Method -->|已认证| Ident[校验账号设备]:::core
    Method -->|封缄| Sealed[校验访问令牌]:::core
    Method -->|故事| Story[故事发送]:::core
    Ident -->|存在| Router[[进入消息路由]]:::core
    Ident -->|不存在| Fail[返回错误响应]:::danger
    Sealed -->|通过| Router
    Sealed -->|拒绝| Fail
    Sealed -->|目标缺失| Fail
    Story -->|存在| Router
    Story -->|缺失| Ok([返回 200]):::ok
```

`MessageController.sendMessage` 的核心分支决定“是否需要客户端补发同步消息”。这段逻辑也说明服务端不替客户端生成同步密文，只给出一个布尔提示。

```java
// controllers/MessageController.java#sendMessage
// 节选；注释为讲解补充
final Sample sample = Timer.start();
final boolean needsSync;
try {
  if (isStory) {
    needsSync = false;
    sendStoryMessage(destinationIdentifier, messages, context);
  } else if (source.isPresent()) {
    final AuthenticatedDevice authenticatedDevice = source.get();
    final Account account = accountsManager.getByAccountIdentifier(authenticatedDevice.accountIdentifier())
        .orElseThrow(() -> new WebApplicationException(Status.UNAUTHORIZED));

    if (account.isIdentifiedBy(destinationIdentifier)) {
      needsSync = false;
      sendSyncMessage(source.get(), account, destinationIdentifier, messages, context);
    } else {
      // 发送方还有其他设备时，提示客户端另行发送同步消息
      needsSync = account.getDevices().size() > 1;
      sendIdentifiedSenderIndividualMessage(authenticatedDevice, destinationIdentifier, messages, context);
    }
  } else {
    needsSync = false;
    sendSealedSenderMessage(destinationIdentifier, messages, accessKey,
        groupSendToken != null ? groupSendToken.token() : null, context);
  }
} finally {
  sample.stop(INDIVIDUAL_MESSAGE_LATENCY_TIMER);
}
return Response.ok(new SendMessageResponse(needsSync)).build();
```

失败时的责任划分很清楚：认证失败、目标不存在、设备集不匹配都在控制器或路由层转成 HTTP 状态码，不进入队列；只有设备错误会由 `MismatchedDevicesException` 映射成 `409`（缺少或多出设备）或 `410`（注册 ID 过期）。访问密钥封缄路径还有一个刻意设计：未认证且目标不存在时返回 `401`，而不是 `404`，避免调用者把错误码当成账号存在性探针。

**设计与实践**：核心设计是把认证、目标解析和异常映射留在入口，把“发给谁”和“怎么落盘”留给后续组件。必须保持的不变量是：==只有通过目标解析和访问校验的请求才能进入队列==，并且访问密钥路径的未认证失败不泄露目标是否存在。防住的是越权投递、设备枚举和无意义的队列写入。它适用于需要区分已认证与匿名发送、且客户端能处理不同错误语义的系统；代价是匿名流量的风控信息更少，授权能力必须前移到访问密钥或群发令牌。迁移时若系统没有匿名发送需求，可以删掉封缄分支，但应保留“认证通过后再解析目标”的顺序；更简单的替代是只允许已认证发送。最小契约是目标解析与授权在入队前完成，边界测试可构造一个不存在的目标，断言访问密钥请求返回 `401` 而非 `404`。

#### 组件：设备目录与注册 ID

`AccountsManager` 持有账号、设备、设备密钥和注册 ID；发送路径使用的是某次请求开始时读到的 `Account` 快照。设备目录不参与消息内容，但决定了“发给谁”和“哪些消息算过期设备”。

| 用法 | 触发条件 | 调用入口 | 输入到输出或副作用 |
| --- | --- | --- | --- |
| 读取设备列表 | 已认证客户端请求设备信息 | `DeviceController.getDevices` | 强制读取最新账号，返回设备 ID、名称和能力 |
| 绑定新设备 | 主设备签发链接令牌，新设备提交链接请求 | `DeviceController.linkDevice` 转 `AccountsManager.addDevice` | 检查 6 台上限，事务写入设备、密钥与令牌，删除账号缓存 |
| 移除设备 | 主设备移除任意从设备，或从设备移除自己 | `DeviceController.removeDevice` 转 `AccountsManager.removeDevice` | 先清队列与预密钥，事务更新账号，再清一次，并请求断开旧连接 |
| 发送时读取设备集 | 每条发送请求 | `MessageController` 调用 `accountsManager.getByServiceIdentifier` | 得到当前设备集合与注册 ID，供路由校验 |

读图目标是理解设备集变更不是单表更新，而是账号、密钥、令牌与队列清理的组合动作。

```mermaid
flowchart TD
    accTitle: 设备集如何被修改
    Link([绑定新设备]):::entry --> Limit{设备数未超限}:::core
    Limit -->|超限| Reject[拒绝并保持原状]:::danger
    Limit -->|允许| Update[[事务更新设备集]]:::core
    Remove([移除设备]):::entry --> Update
    Update --> Cache[删除账户缓存]:::async
    Cache --> Send[发送时读取新快照]:::core
```

`removeDevice` 是观察运行时边界的最好入口：它先清理一次队列，事务提交后再清理一次，并请求断开该设备的 WebSocket。

```java
// storage/AccountsManager.java#removeDevice
// 节选；省略事务前的第一次清理，注释为讲解补充
account.removeDevice(deviceId);
final List<TransactWriteItem> additionalWriteItems = new ArrayList<>(
    keysManager.buildWriteItemsForRemovedDevice(
        account.getAccountIdentifier(), account.getPhoneNumberIdentifier(), deviceId));

try {
  // 账号设备集与密钥变更在同一事务里提交
  accounts.updateTransactionally(account, additionalWriteItems);
  redisDelete(account);

  // 事务窗口内可能又有并发消息或预密钥写入，再清理一次
  CompletableFuture.allOf(
      keysManager.deleteSingleUsePreKeys(account.getAccountIdentifier(), deviceId),
      account.getPhoneNumberIdentifier()
          .map(pni -> keysManager.deleteSingleUsePreKeys(pni, deviceId))
          .orElse(CompletableFuture.completedFuture(null)),
      messagesManager.clear(account.getAccountIdentifier(), deviceId)).join();

  // 通知持有该设备连接的节点主动断开
  disconnectionRequestManager.requestDisconnection(accountIdentifier, List.of(deviceId));
  return account;
} catch (ContestedOptimisticLockException e) {
  if (retries > 0) {
    return removeDevice(accountIdentifier, deviceId, retries - 1);
  }
  throw e;
}
```

这段代码揭示了两个事实。第一，设备移除不是“从列表里删一项”，而是要把未消费队列和一次性预密钥一起清掉，否则已移除设备仍可能取走消息。第二，事务前后各清理一次只能缩小竞态窗口：发送方可能早已持有旧 `Account` 快照，并在第二次清理之后才写入。::warning[设备移除与在途发送存在跨请求竞态，后续发送请求仍需通过 409/410 刷新设备集]。材料未说明这段残余窗口的最终清理机制，因此不能把“两次清理”当成严格的线性化保证。

**设计与实践**：核心设计是把设备集当作带版本的协议状态，而不是可长期缓存的地址簿；写入用事务保护账号与密钥，缓存删除作为读路径的失效信号。必须保持的不变量是：移除设备后不能再为它投递新消息，至少从后续请求的校验视角必须拒绝；防住的是旧注册 ID 继续消费消息和已删设备的队列残留。它适用于设备数有上限、设备变更不频繁但客户端可能持有旧快照的系统；代价是每次变更要同时处理账号、密钥、队列与缓存，清理路径变长。迁移到普通多设备系统时，可以省掉预密钥事务，但应保留“设备集 + 代际标识”的校验；更简单的替代是每台设备一个独立订阅令牌，移除时吊销令牌。最小契约是发送前读取设备集并在响应中返回明确的失配类型，边界测试可在移除一台设备后用旧设备表发送，断言收到 `409` 或 `410` 且队列没有新增该设备条目。

#### 设计与实践：接入与身份子系统

`MessageController` 和 `AccountsManager` 的分工是“每次请求做正确性判定，设备变更时维护状态”。前者把匿名、封缄、同步和故事这几种协议语义收敛到一个入口；后者用事务和缓存失效维护设备代际。二者共同保证：进入路由的信封总是针对一个已解析账号的设备集合；设备被移除后，后续请求能观察到变化。

这里最值得迁移的是“把失配当作正常协议分支”而不是内部异常。适用的条件是发送方能在收到错误后重新取密钥并重试；代价是多一次往返和重新加密。更简单的替代是服务端保存并自动改写设备集，但这会破坏端到端加密的设备定向语义。最小实现只需保留设备集读取、发送前校验、错误码返回和客户端刷新；边界测试可以让设备集在两次发送之间变化，断言旧设备表不会静默成功。

### 子系统二：消息路由与持久队列

#### 组件：消息路由器

`MessageSender` 接收“按设备 ID 分组的信封”，负责验证设备集合、检查只读或丢弃临时消息的开关、写入持久队列，并且只为离线且非临时的设备触发推送。它不选择 FDB 分片，也不解码消息内容。

| 用法 | 触发条件 | 调用入口 | 输入到输出或副作用 |
| --- | --- | --- | --- |
| 单收件人发送 | 已认证或封缄请求通过授权 | `MessageSender.sendMessages` | 校验每台设备与注册 ID；批量写入；离线设备触发唤醒 |
| 多收件人封缄发送 | `PUT /v1/messages/multi_recipient` | `sendMultiRecipientMessage` | 按共同载荷解析收件人，再按设备写入；返回无法解析的收件人列表 |
| 临时消息 | 请求中 `online=true` | 同 `sendMessages` 或批量入口 | 仅当设备在线时写入；离线时丢弃，不触发推送 |
| 只读降级 | 动态配置 `isReadOnly` 为真 | 两个发送入口 | 抛出 `MessageDeliveryNotAllowedException`，由控制器映射为 503 |

读图目标是看清“先持久化，再看在线状态，最后才决定唤醒”，以及设备不匹配在写入前就截断。

```mermaid
flowchart TD
    accTitle: 设备校验之后消息去向
    Validate{设备集匹配}:::core -->|不匹配| Mismatch[返回设备错误]:::danger
    Validate -->|匹配| Insert[[事务写队列并读状态]]:::core
    Insert --> Queue[(持久消息队列)]:::store
    Insert --> Presence{设备在线}:::core
    Presence -->|在线| Drain([交给连接排空]):::ok
    Presence -->|离线急| Wake[立即推送]:::async
    Presence -->|离线缓| Delay[延迟推送]:::async
```

写入、在线判断与推送的先后关系，集中在 `sendMessages` 的回调里：

```java
// push/MessageSender.java#sendMessages
// 节选；注释为讲解补充
if (dynamicConfigurationManager.getConfiguration().getMessageDeliveryConfiguration().isReadOnly()) {
  throw new MessageDeliveryNotAllowedException();
}

validateIndividualMessageBundle(destination, destinationIdentifier,
    messagesByDeviceId, registrationIdsByDeviceId, syncMessageSenderDeviceId, platformTag);

messagesManager.insert(destination.getAccountIdentifier(), messagesByDeviceId)
    .forEach((deviceId, destinationPresent) -> {
      final Envelope message = messagesByDeviceId.get(deviceId);

      if (!destinationPresent && !message.getEphemeral()) {
        try {
          // 只唤醒离线设备，且临时消息不会走到这里；唤醒是异步的
          pushNotificationManager.sendNewMessageNotification(
              destination, deviceId, message.getUrgent());
        } catch (NotPushRegisteredException ignored) {
          // 没有推送令牌时保留队列，等待重连后读取
        }
      }
    });
```

这段代码把同步等待和异步交接切开了：`messagesManager.insert(...).join()` 在 `MessagesManager` 内完成持久化后回调，HTTP 响应要等队列提交结果；`sendNewMessageNotification` 返回的 future 没有被等待，因此推送服务抖动不会把发送请求挂住。代价是：如果进程在“已入队、尚未发起推送”之间崩溃，消息仍在队列里，但这一次唤醒可能没有发出；客户端重连或其他调度会补上。源码没有为发送请求设置幂等键，HTTP 层重试也可能生成第二条版本戳条目，“至少一次”从提交端就开始成立。

**设计与实践**：核心设计是“校验在写入前、写入在唤醒前、唤醒不阻塞提交”。必须保持的不变量是：每个信封恰好对应一个目标设备 ID；临时消息离线时不落盘；推送失败不能回滚或删除队列。防住的是旧设备静默收消息、离线消息丢失和推送延迟放大为发送超时。它适用于设备集有限、允许至少一次且推送可旁路的场景；代价是发送端必须承担重新加密与重试，服务端需要维护设备代际校验。迁移到自建系统时，若没有离线需求，可以退化为在线消息总线；但只要保留持久化，就应把“写入后唤醒”做成两个阶段。最小契约是队列提交成功才返回成功、推送是可重试的旁路；边界测试可让推送提供方超时，断言发送仍返回 200 且重连后能读到消息。

#### 组件：FoundationDB 持久队列

`FoundationDbMessageStore` 是消息真相的持有者。它按账号 ACI 选择 epoch 与分片，在单个事务里读取设备 presence、写入版本戳键、更新账号级“有新消息”监视键；读取侧由 `FoundationDbMessageStream` 把“历史队列 + 队列空事件 + 新消息监听”拼成一个流。

| 操作 | 入口 | 输入到输出 | 状态变化 |
| --- | --- | --- | --- |
| 单设备写入 | `insert(AciServiceIdentifier, Map)` | 设备 ID 到信封，返回 presence 与版本戳 | 写 `{aci}/{device}/queue/{versionstamp}`；有在线设备时更新 watch |
| 批量写入 | `insert(Map)` | 多账号设备映射，返回逐设备结果 | 按 ACI 分片，超过约 1 MiB 切块后分别提交 |
| 读取 | `getMessages` 返回 `FoundationDbMessageStream` | 设备队列到有序信封流 | 首次读取记录队尾；占用 presence；监听 watch |
| 确认 | `delete(aci, deviceId, messageGuid)` | 加密的版本戳 UUID 到删除结果 | 清队列条目和“连续读未确认”计数 |

读图目标是理解一个信封如何从“按账号分片”落到“按版本戳排序的键”，以及临时消息为何在事务内被条件跳过。

```mermaid
flowchart TD
    accTitle: 一次队列写入的事务边界
    Batch([发送批次]):::entry --> Shard[按账户选分片]:::core
    Shard --> Txn[[事务写设备队列]]:::core
    Txn --> Presence{设备在线}:::core
    Presence -->|在线| Key[版本戳地址写入]:::store
    Presence -->|离线| Ephemeral{临时消息}:::core
    Ephemeral -->|是| Drop[丢弃不落盘]:::warn
    Ephemeral -->|否| Key
    Key -->|有在线| Watch[更新可用监视键]:::store
```

```java
// storage/foundationdb/FoundationDbMessageStore.java#insert
// 节选；注释为讲解补充
return transaction.get(presenceKey)
    .thenApply(this::isClientPresent)
    .thenApply(isPresent -> {
      // 在线或持久消息才写；离线临时消息在这里被条件跳过
      if (isPresent || !message.getEphemeral()) {
        transaction.mutate(MutationType.SET_VERSIONSTAMPED_KEY,
            getDeviceQueueSubspace(aci, deviceId)
                .packWithVersionstamp(Tuple.from(
                    Versionstamp.incomplete(packUserData(epoch, shardId)))),
            message.toByteArray());
      }
      return isPresent;
    });

// 只要有一台设备在线，就更新账号级 watch key；
// 设备稍后连接时会看到这个版本戳并重新扫描队列
if (anyClientPresent) {
  transaction.mutate(MutationType.SET_VERSIONSTAMPED_VALUE,
      getMessagesAvailableWatchKey(aci),
      Tuple.from(Versionstamp.incomplete(packUserData(epoch, shardId)))
          .packWithVersionstamp());
}
```

这里有两个层次的设计。第一层是**版本戳作为键**：同一设备队列按提交版本戳排序，不需要额外的全局序号；版本戳里携带 epoch 和分片信息，删除时能回到对应数据库。第二层是**watch 作为唤醒**：watch key 只记录“有新消息”的版本戳，读取方仍按设备队列重新扫描，所以 watch 不是消息本身，丢一次 watch 只会延后重扫，不会丢消息。批量写入以约 1 MiB 为切块阈值，注释明确引用了 FoundationDB 对 1 MB 以上事务的性能警告和 10 MB 硬上限；这属于以更多事务换单事务稳定性的取舍。

::principle[版本戳定序，watch 只负责唤醒]

**设计与实践**：核心设计是把“有序”和“唤醒”拆成两个原语：版本戳键保证每设备队列的提交顺序，watch 只负责提示重新扫描。必须保持的不变量是：队列写入与 watch 更新在同一事务中，且 watch 只在实际有在线设备时更新；离线临时消息不产生条目；删除必须精确到版本戳。防住的是重复序号、把 watch 当作消息本体导致的丢失、以及分片迁移后删错数据库。它适用于单设备队列是主要热点、且能接受不同设备之间没有全局顺序的系统；代价是多 epoch、分片和版本戳编码显著增加了存储复杂度。迁移到 PostgreSQL 时可以用 `(recipient_id, bigserial)` 加 `LISTEN/NOTIFY`，或直接轮询；代价是失去 FDB 的多集群版本戳语义。更简单的替代是单机 SQLite 队列，但必须保留版本列和确认删除。边界测试可在写入后杀掉读取方再重启，断言 watch 丢失不会阻止重新扫描到条目。

#### 设计与实践：路由与队列子系统

`MessageSender` 负责“这次发送要落到哪些设备、要不要叫醒”，`FoundationDbMessageStore` 负责“怎么原子地记住并把顺序固定下来”。二者共同保证：一次发送要么在任何设备上都没有可见条目，要么每台目标设备各自有一条可通过版本戳重放的记录；设备集校验失败时不会留下半成品。这里的设计理念是**把交易性放在最小状态边界内**：队列事务只碰队列、presence 和 watch，不把账号查询、推送网络调用或加密逻辑包进去。

迁移到普通项目时，最容易照搬的是“写队列后才允许唤醒”和“确认才删除”两条；最容易误抄的是 FDB 的版本戳分片。前者适用于任何需要离线恢复的场景，后者只在单队列成为热点、且愿意承担多分片顺序弱化时才值得引入。更简单的替代是单表队列加轮询，代价是唤醒延迟和扫描成本；最小契约是写入原子、读取有序、确认幂等。边界测试可模拟确认后重试删除同一版本戳，断言不会误删下一条消息。

### 子系统三：唤醒与在线接收

#### 组件：推送调度器

`PushNotificationManager` 将离线设备的唤醒分成两条路径：紧急消息立即调用 APNs 或 FCM，非紧急消息交给 Redis 调度器延迟推送；设备连接后取消已安排的延迟通知。它只决定“何时叫醒”，不决定消息是否已送达。

| 用法 | 触发条件 | 调用入口 | 输入到输出或副作用 |
| --- | --- | --- | --- |
| 紧急唤醒 | 离线设备，`urgent=true` | `sendNewMessageNotification` 转 `sendNotification` | 立即调用 APNs 或 FCM；成功后记录指标 |
| 非紧急唤醒 | 离线设备，`urgent=false` | 同入口 | 通过 Redis Lua 脚本安排后台通知，按 20 分钟周期节流 |
| 断开后的延迟唤醒 | WebSocket 正常关闭时仍有消息 | `WebSocketConnection.stop` 转 `scheduleDelayedNotification` | 按配置立即推送，或延迟 1 分钟后推送 |
| 取消与令牌失效 | 连接建立或推送返回未注册 | `handleMessagesRetrieved`、`handleDeviceUnregistered` | 取消延迟通知；过期令牌从账号中清空 |

读图目标是区分“立即推送”“延迟推送”“无令牌跳过”和“令牌失效清理”，并看到失败不会转化为消息删除。

```mermaid
flowchart TD
    accTitle: 离线设备何时收到推送
    Offline([离线设备]):::entry --> Token{存在推送令牌}:::core
    Token -->|无| Skip[跳过唤醒]:::warn
    Token -->|有| Urgent{消息紧急}:::core
    Urgent -->|否| Schedule[(延迟调度)]:::store
    Urgent -->|是| Provider[调用 APNs 或 FCM]:::external
    Provider -->|已接受| Done([完成]):::ok
    Provider -->|令牌失效| Clear[清空设备令牌]:::warn
    Schedule --> Done
    Clear --> Done
```

```java
// push/PushNotificationManager.java#sendNotification
// 节选；注释为讲解补充
if (!pushNotification.urgent()) {
  // 非紧急通知进入 Redis 调度，不占用发送请求的同步路径
  return pushNotificationScheduler
      .scheduleBackgroundNotification(pushNotification.tokenType(),
          pushNotification.destination(), pushNotification.destinationDevice())
      .thenApply(ignored -> Optional.<SendPushNotificationResult>empty());
}

final PushNotificationSender sender = switch (pushNotification.tokenType()) {
  case FCM -> fcmSender;
  case APN -> apnSender;
};

return sender.sendNotification(pushNotification).whenComplete((result, throwable) -> {
  if (throwable == null && result.unregistered()
      && pushNotification.destination() != null
      && pushNotification.destinationDevice() != null) {
    // 设备卸载或令牌过期时清除令牌；消息仍在队列中
    handleDeviceUnregistered(pushNotification.destination(),
        pushNotification.destinationDevice(), pushNotification.tokenType(),
        result.errorCode(), result.unregisteredTimestamp());
  }
}).thenApply(Optional::of);
```

推送路径没有“确认消息”的职责：无论 APNs 返回成功、失败还是令牌失效，队列条目都保持原样。这个选择让推送失败只影响唤醒时延，不影响消息完整性；代价是客户端必须自己重连并排空队列。`handleDeviceUnregistered` 还会先重新读取账号再清令牌，避免把调用方持有的过期账号写回；注释说明这是为了不把只读的调用方误标为可变账号。

**设计与实践**：核心设计是“推送是提示，不是交付确认”。必须保持的不变量是：连接建立后取消延迟推送；令牌失效只清令牌，不碰消息；非紧急推送可以延迟。防住的是发送请求被推送网络拖慢、客户端卸载后长期无效推送，以及设备刚离开就被重复打扰。它适用于客户端具备重连与队列读取能力、且通知服务允许延迟的系统；代价是离线唤醒依赖外部推送和调度，崩溃或令牌失效时会多等一段时间。迁移时若系统没有移动端推送，可以用 Webhook 或邮件替代，但仍应把“通知失败”和“消息失败”分开。最小契约是通知发送不参与队列提交事务，且通知失败可重试；边界测试可让 APNs 返回未注册，断言消息仍能被重连读取。

#### 组件：WebSocket 投递泵

`WebSocketConnection` 是服务端主动向客户端发 RPC 的地方。连接建立后，它先取得在线占用，再把设备队列中的信封逐条以 `PUT /api/v1/message` 发给客户端；客户端返回 `2xx` 才确认删除。队列排空后，服务端还会发送 `PUT /api/v1/queue/empty`，告诉客户端“历史积压已发完，此后的消息是新到达的”。

这里的“WebSocket”不是纯二进制帧流，而是一个带 request ID、verb、path、headers、body 的 HTTP 风格 RPC 层。对应接口在 `websocket-resources/src/main/java/org/whispersystems/websocket/messages/WebSocketRequestMessage.java`，这让客户端可以用类似请求处理器的结构接收服务端发起的“投递”调用。

| 用法 | 触发条件 | 调用入口 | 输入到输出或副作用 |
| --- | --- | --- | --- |
| 建立投递连接 | 带设备 Basic 凭据连接 WSS | `AuthenticatedConnectListener.onWebSocketConnect` | 构建投递泵并启动；取消延迟推送 |
| 逐条发送 | 队列中有持久消息 | `WebSocketConnection.start` 转 `sendMessage` | 发 `PUT /api/v1/message`；2xx 后确认并删除 |
| 队列排空 | 历史队列读完 | `MessageStreamEntry.QueueEmpty` | 发 `PUT /api/v1/queue/empty`；随后监听新消息 |
| 连接被顶替 | presence 的 server ID 或 stream ID 不匹配 | 流错误处理 | 以 4409 关闭旧连接，不删除未确认条目 |

读图目标是把“读取、发送、确认删除、监听”放在同一条连接生命周期里，并明确失败分支不删除条目。

```mermaid
flowchart TD
    accTitle: 连接建立后消息如何被确认
    Connect([设备建立连接]):::entry --> Presence[写入在线占用]:::store
    Presence --> Stream[[打开设备消息流]]:::core
    Stream --> Send[[逐条发送并等待确认]]:::core
    Send --> Ack{客户端确认}:::core
    Ack -->|2xx| Delete[(删除队列条目)]:::store
    Ack -->|失败| Keep[(保留待重投)]:::warn
    Stream --> Watch[订阅新消息]:::async
    Watch -->|有新消息| Send
```

```java
// websocket/WebSocketConnection.java#sendMessage
// 节选；注释为讲解补充
return client.sendRequest("PUT", "/api/v1/message",
        List.of(HeaderUtils.getTimestampHeader()), body)
    .thenCompose(response -> {
      final CompletableFuture<Void> result;
      if (isSuccessResponse(response)) {
        // 只有客户端 2xx 后才删除；删除的是本次发送的消息版本戳
        result = messageStream.acknowledgeMessage(messageGuid, serverTimestamp);

        if (shouldSendDeliveryReceipt) {
          receiptSender.sendReceipt(destinationServiceIdentifier,
              authenticatedDevice.getId(), sourceServiceIdentifier, clientTimestamp);
        }
      } else {
        // 非 2xx 不确认；连接若断开，条目留待下一次连接重投
        result = CompletableFuture.completedFuture(null);
      }
      return result;
    });
```

如果客户端反复读取却不确认，服务端会尝试自我保护。`MessagesManager.hasSuspectedDeliveryLoop` 统计“自上次确认以来读取次数”，达到 10 次时，`WebSocketConnection.start` 会把该连接的消息并发度降到 1；它没有直接断连，而是把投递速度压到最低，避免单个坏客户端拖垮共享资源。这个阈值和并发限制都属于运行时策略，不是协议层强制约束。

当连接被新连接顶替时，流会抛出 `ConflictingMessageConsumerException`，旧投递泵会关闭 WebSocket 并返回 4409。关闭发生在消息处理链的前端，避免旧连接在检测到冲突后继续启动新的发送；但已经进入“发送中”的条目可能仍被旧连接确认，因此重复投递窗口仍然存在。

**设计与实践**：核心设计是“服务器主动发消息、客户端确认、确认才删”，把网络可靠性交给持久队列而不是连接本身。必须保持的不变量是：非 2xx 不删除；队列空事件只在历史条目发完后发出；连接错误不触发队列清理。防住的是断线丢消息、客户端没处理就删除、以及队列积压时无界并发。它适用于客户端能按服务端请求执行并返回 2xx、且业务允许至少一次的场景；代价是连接层和客户端都要处理重复、重连和占用冲突。迁移到 WebSocket 自建投递时，可以简化成服务端推送加客户端 ACK，也可以保留 HTTP 风格 RPC；关键是要有可区分“历史排空”和“新消息到达”的边界。最小契约是每条消息有可确认标识、确认幂等、失败不删除；边界测试可让客户端收到消息后断开、不返回 2xx，重连后断言同一 `serverGuid` 再次出现。

#### 设计与实践：唤醒与接收子系统

推送调度器和 WebSocket 投递泵共同实现“离线可唤醒、在线可排空”。推送只改变客户端的在线概率，不改变队列；投递泵只改变队列的已确认状态，不依赖推送成功。二者的连接点是 presence：发送侧看到设备在线就跳过推送，看到离线才唤醒；而是否“真的在线”由投递泵写入并续租的占用值决定。这个分工让推送故障和连接故障各自可恢复，代价是 presence 过期窗口内可能少发一次唤醒。

这套结构适合“移动端频繁断线、需要离线到达、允许至少一次”的系统。若接收端始终在线且可以接受丢失，更简单的替代是直接广播；若要求严格一次，不能只靠这套队列，需要额外的事务性消费记录和幂等协议。最小契约是队列为准、推送为旁路、连接占用可冲突、确认可重放；边界测试可同时打开同一设备的两个连接，断言旧连接收到 4409，新连接最终拿到未确认消息，且至少一次语义允许重复。

## 核心运行链路

以下三条链路沿用前面的组件名称：“消息接口”是 HTTP 入口，“设备目录”是账号与设备存储，“消息路由”是 `MessageSender`，“消息队列”是 FoundationDB 存储，“投递泵”是 `WebSocketConnection`。

### 链路一：发送与入队

读图目标是确认设备校验、队列提交、推送三者的同步关系：只有队列提交成功才返回 200，推送在提交之后异步发起。

```mermaid
sequenceDiagram
    accTitle: 发送消息如何提交并决定唤醒
    participant C as 发送端
    participant API as 消息接口
    participant Dir as 设备目录
    participant R as 消息路由
    participant Q as FDB 队列
    participant Push as 推送调度
    participant APNs as 推送服务

    C->>API: PUT v1/messages
    API->>Dir: 读取目标设备
    Dir-->>API: 设备与注册ID
    API->>R: 提交按设备信封
    alt 设备集不一致
        R-->>API: 抛出设备不一致
        API-->>C: 409 或 410
    else 设备集一致
        R->>Q: 事务写入设备队列
        Q-->>R: 在线状态与提交结果
        R-)Push: 离线设备唤醒请求
        R-->>API: 入队完成
        API-->>C: 200 与 needsSync
        Note over R,Push: 唤醒异步执行 不阻塞提交响应
        Push-)APNs: 异步推送
    end
```

请求体本身就是“按设备一封信封”的契约。`IncomingMessageList` 要求同一目标设备 ID 不能重复出现，否则在参数校验阶段拒绝；这与队列按设备 ID 覆盖或分组的语义相配合。

```java
// entities/IncomingMessageList.java#isNotDuplicateRecipients
// 节选；注释为讲解补充
@AssertTrue
public boolean isNotDuplicateRecipients() {
  final boolean valid = messages.stream()
      .map(IncomingMessage::destinationDeviceId)
      .distinct()
      .count() == messages.size(); // 同一设备出现两次会被视为非法请求

  if (!valid) {
    REJECT_DUPLICATE_RECIPIENT_COUNTER.increment();
  }
  return valid;
}
```

这条链路里有两个容易误读的点。第一，`needsSync` 不是“服务端已经替你同步”，而是提示发送端“你还有别的设备，需要另行发送同步消息”；服务端只负责把当前这批信封发给目标。第二，`200` 只代表队列提交成功和唤醒请求已发起，不代表 APNs 已送达，也不代表接收端已读。发送端若要重试，必须意识到服务端没有按客户端时间戳去重；真正的幂等边界在接收端。

### 链路二：在线排空与确认

读图目标是分清“历史排空”“队列空事件”“新消息监听”三个阶段，并看到确认丢失时条目如何保留。

```mermaid
sequenceDiagram
    accTitle: 在线连接如何排空队列并确认删除
    participant C as 接收端
    participant WS as 连接网关
    participant P as 投递泵
    participant S as 消息流
    participant Q as FDB 队列

    C->>WS: 建立 WSS 认证
    WS->>P: 启动连接
    P->>S: 打开设备消息流
    S->>Q: 记录并读取队尾
    Q-->>S: 返回有序信封
    S-->>P: 发送信封
    P->>C: PUT api/v1/message
    alt 客户端确认成功
        C-->>P: 2xx
        P->>S: acknowledgeMessage
        S->>Q: 删除版本戳条目
    else 连接断开或非 2xx
        Note over P,Q: 不确认 条目保留待重投
    end
    S-->>P: 队列空事件
    P->>C: PUT api/v1/queue/empty
    Note over P,S: 随后订阅可用性监视键
```

队列流不是简单的“读到空就结束”，而是有限段、空事件、无限段三部分。`MessageStreamEntry` 用 sealed interface 把这两类事件在类型上分开，投递泵必须显式处理“队列空”而不是把空当成普通消息。

```java
// storage/MessageStreamEntry.java
// 节选；注释为讲解补充
public sealed interface MessageStreamEntry
    permits MessageStreamEntry.Envelope, MessageStreamEntry.QueueEmpty {

  // 一条真实的设备消息
  record Envelope(MessageProtos.Envelope message) implements MessageStreamEntry {}

  // 历史队列已发完；此后的 Envelope 是在读取开始后新到达的
  record QueueEmpty() implements MessageStreamEntry {}
}
```

`QueueEmpty` 是一个重要的顺序标记：客户端收到它之后，不会再收到“连接建立前就已存在”的旧消息；之后到达的消息都是新提交。服务端发送 `queue/empty` RPC 并等待客户端响应，但不会因为客户端暂未响应而阻塞持久队列的监听。这个设计让客户端知道“历史已清空”，同时不把客户端处理速度变成服务端队列的背压。

### 链路三：连接顶替与恢复

读图目标是确认新连接覆盖在线占用后，旧连接如何被通知退出，以及未确认消息为何不会丢。

```mermaid
sequenceDiagram
    accTitle: 新连接如何顶替旧连接并保住未确认消息
    participant Old as 旧客户端
    participant New as 新客户端
    participant WS as 连接网关
    participant A as 旧投递泵
    participant B as 新投递泵
    participant Q as FDB 队列

    New->>WS: 建立 WSS 认证
    WS->>B: 启动新投递泵
    B->>Q: 写入新在线占用
    Q-->>B: 占用成功
    A->>Q: 扫描前读取占用
    Q-->>A: 发现其他 streamId
    A->>Old: 关闭 4409
    Note over A,Q: 未确认条目仍在队列
    B->>Q: 继续排空
    Q-->>B: 返回未确认消息
    B->>New: 重新投递
```

旧投递泵的错误处理把“占用冲突”转成明确的关闭码：

```java
// websocket/WebSocketConnection.java#start
// 节选；注释为讲解补充
JdkFlowAdapter.flowPublisherToFlux(messageStream.getMessages())
    .name(SEND_MESSAGES_FLUX_NAME)
    .doOnError(ConflictingMessageConsumerException.class, _ -> {
      messageMetrics.measureMessageStreamDisplaced(MessageMetrics.WEBSOCKET_CHANNEL, userAgent, true);
      // 旧连接让位；队列里未确认的消息仍留给新连接
      client.close(4409, "Connected elsewhere");
    })
    .flatMapSequential(entry -> switch (entry) {
      case MessageStreamEntry.Envelope envelope ->
          Mono.fromFuture(() -> sendMessage(envelope.message())).thenReturn(entry);
      case MessageStreamEntry.QueueEmpty _ -> Mono.just(entry);
    }, maxConcurrency.get())
    .subscribe();
```

连接生命周期可归纳为下面的状态机：

```mermaid
stateDiagram-v2
    accTitle: 设备连接从建立到被顶替
    [*] --> 已连接
    已连接 --> 占用中: 启动投递
    已连接 --> 已断开: 启动失败
    占用中 --> 排空中: 有历史积压
    排空中 --> 在线等待: 队列排空
    在线等待 --> 排空中: 新消息到达
    占用中 --> 被顶替: 占用冲突
    排空中 --> 被顶替: 占用冲突
    在线等待 --> 被顶替: 占用冲突
    占用中 --> 已断开: 连接关闭
    排空中 --> 已断开: 连接关闭
    在线等待 --> 已断开: 连接关闭
    被顶替 --> [*]
    已断开 --> [*]
```

| 状态 | 进入或触发 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已连接 | WSS 认证成功 | 尚未取得投递所有权，不能读队列 | 启动投递泵或直接关闭 |
| 占用中 | 写入 presence | 同一设备的其他连接稍后会检测到冲突 | 开始读取历史队列 |
| 排空中 | 有历史条目 | 逐条发送，非 2xx 不删除 | 客户端确认；服务端续租占用 |
| 在线等待 | 历史队列排空 | 监听 watch key，每 4 分钟续租，5 分钟过期 | 新消息到达后回到排空 |
| 被顶替 | 读到其他 server ID 或 stream ID | 发送 4409 并停止消费 | 客户端重连；未确认条目保留 |
| 已断开 | 客户端关闭或启动失败 | 取消订阅；队列条目不被删除 | 重连读取，或等待延迟推送 |

状态表里没有“已确认但已断开”的终态：确认是每条消息的属性，不是连接状态。这一点决定了恢复语义：连接可以消失，条目不会因为连接消失而消失。

::success[新连接顶替只切换消费者，未确认条目仍留在队列]

## 关键机制与设计取舍

### 机制：版本戳设备队列与多 epoch 读取

读图目标是理解 FoundationDB 中“一个账号、一台设备、一条按版本戳排序的队列”如何映射为键空间，以及为什么 watch 只更新一个账号级键。

```mermaid
erDiagram
    accTitle: 消息队列与在线占用的键空间
    ACCOUNT ||--o{ DEVICE : owns
    DEVICE ||--o{ QUEUE_ENTRY : contains
    DEVICE ||--o| PRESENCE : holds
    ACCOUNT ||--o| AVAILABILITY_WATCH : updates
    ACCOUNT {
        uuid aci PK
    }
    DEVICE {
        byte device_id PK
    }
    QUEUE_ENTRY {
        bytes versionstamp PK
        bytes envelope
    }
    PRESENCE {
        bytes server_id
        int stream_id
        long last_seen_ms
    }
    AVAILABILITY_WATCH {
        bytes versionstamp
    }
```

这是一张逻辑键空间图，不是关系数据库表结构。源码注释给出的真实布局是 `{aci}/{deviceId}/queue/{versionstamp}` 与 `{aci}/messageAvailableWatch`；`PRESENCE` 保存 `server_id`、`stream_id` 和最后更新时间，`QUEUE_ENTRY` 的值是序列化后的 `Envelope`。版本戳里还打包了配置 epoch 与分片号，删除时据此定位回原数据库。

```java
// storage/foundationdb/FoundationDbMessageStream.java#createFoundationDbMessagePublisher
// 节选；注释为讲解补充
return Flux.concat(
    // 有限段：从当前队首读到启动时记录的队尾，按服务端时间戳合并多个数据库
    Flux.mergeComparing(PREFETCH, STREAM_ENTRY_TIMESTAMP_COMPARATOR, finitePublishers),
    // 空事件：客户端据此知道历史积压已经发完
    Mono.just(new FoundationDbMessageStreamEntry.QueueEmpty()),
    // 无限段：监听 watch，有新消息就重新扫描
    Flux.mergePriority(PREFETCH, STREAM_ENTRY_TIMESTAMP_COMPARATOR, infinitePublishers));
```

源码事实是：有限段会先记录“队尾的下一把键”，因此读取过程中新到的消息不会被误算进历史段；空事件之后才进入无限段。注释也坦白了合并策略的取舍：有限段用 `mergeComparing` 保证按服务端时间戳排序，无限段用 `mergePriority` 避免某一路没有新消息时阻塞比较；代价是在极少数跨库迁移场景下，实时段可能短暂乱序。

从设计上推断，这种“每设备队列 + 账号级 watch”的划分是为了把排序成本限制在单设备上，同时把唤醒成本压到一个账号级键。每台设备的顺序只由该设备自己的提交决定，不需要跨设备全局锁；客户端收到 `QueueEmpty` 后再也不需要通过序号猜测边界。`serverGuid` 由加密后的版本戳生成，确认时反解回版本戳，既给客户端一个不透明的消息标识，又让删除不需要额外索引。这个选择让“消息 ID”与“存储位置”合一，代价是存储层不能随意重写版本戳。

适用条件是：每个收件设备的队列是主要热点，且可以接受“同一设备按提交顺序、不同设备无全局顺序”。若业务需要全账号单一时序，单设备版本戳不够，需要额外序列或消费位点。更简单的替代是每个设备一张日志表，加一个自增 ID；最小契约是每条消息有单调排序键、确认能精确定位、读取能区分历史与新到。边界测试可在读取过程中并发写入，断言有限段不包含启动后到达的消息，而空事件之后的无限段能继续收到它。

### 机制：单设备在线占用与过期窗口

读图目标是理解在线占用如何续租、失败如何终止投递，以及进程崩溃后为什么会出现“最多五分钟仍被视为在线”的窗口。

```mermaid
flowchart TD
    accTitle: 在线占用的续租与崩溃窗口
    subgraph Normal[正常续租]
        C([连接占用]):::entry --> W[写入所有者与时间戳]:::core
        W --> R{续租成功}:::core
        R -->|是| W
        R -->|失败| T[终止投递泵]:::danger
    end
    subgraph Crash[崩溃边界]
        X([进程崩溃]):::danger --> S[最多保留五分钟]:::warn
        S --> O[发送侧视为在线]:::warn
    end
```

在线占用的值不是简单的布尔值，而是 `serverId + streamId + 时间戳`。读取方据此判断“占用是否属于当前投递泵”；续租周期是过期阈值的 4/5，即 5 分钟阈值下的 4 分钟续租一次。

```java
// storage/foundationdb/FoundationDbMessagePublisher.java#schedulePresenceRenewal
// 节选；注释为讲解补充
private static final long RENEWAL_INTERVAL_MILLIS =
    FoundationDbMessageStore.PRESENCE_STALE_THRESHOLD
        .multipliedBy(4).dividedBy(5).toMillis();

final ScheduledFuture<?> scheduledFuture = presenceRenewalExecutorService.schedule(() -> {
  renewPresence().whenComplete((_, throwable) -> {
    if (throwable != null) {
      renewPresenceFuture.completeExceptionally(throwable);
    } else {
      renewPresenceFuture.complete(null);
    }
  });
}, RENEWAL_INTERVAL_MILLIS, TimeUnit.MILLISECONDS);

renewPresenceFuture.whenComplete((_, throwable) -> {
  if (throwable != null) {
    // 续租失败意味着拉取流可能再也收不到新消息，终止后让客户端重连
    scheduledFuture.cancel(false);
    terminateWithError(throwable);
  } else {
    // 续租成功：继续安排下一次续租
    schedulePresenceRenewal();
  }
});
```

这套占用协议是**软租约**：写入占用不需要先比较旧值，续租也是覆盖写入；真正的冲突在读取路径上发现。新连接写入自己的 `serverId/streamId` 后，旧连接下次扫描时读到不匹配，才知道自己已被顶替。好处是实现简单、跨节点天然可见，不需要 Redis 锁或中心协调者；代价是“发现冲突”不是即时的，存在一个旧连接仍可继续发送的短暂窗口。更关键的是，如果新连接先写、旧连接随后续租覆盖，旧连接可能暂时夺回占用，直到下一次读取时再次发现冲突。::warning[软租约不等于互斥锁，不能把“单消费者”当成严格的恰好一次投递保证]。

另一个边界来自崩溃：进程没有机会清除占用时，时间戳最多保留 5 分钟。在这段时间里，发送侧会认为设备在线，只写入队列，不触发推送。若设备实际已经掉线，消息要等客户端重连或后台调度补唤醒。这是用“少发冗余推送”换“最多几分钟的唤醒延迟”；优雅关闭路径则会检查剩余消息并按配置立即或延迟推送，不能与崩溃窗口混为一谈。

**设计与实践**：核心设计是用一个带身份和时间戳的占用值表达“当前消费者”，用续租而不是长时间锁来降低节点故障后的恢复时间。必须保持的不变量是：连接只有持有当前 server/stream 标识时才继续消费；占用过期后发送侧回到离线判断。防住的是同一设备长期双连接、进程崩溃后的永久占用和节点间本地状态不一致。迁移到 Redis 时可用 `SET key value PX ttl NX` 加续租，但要处理续租失败与旧主回写；更简单的替代是只保留单实例内存连接，代价是无法横向扩展。最小契约是占用值包含所有者身份、续租可延长、读取能检测冲突、过期时间有上限；边界测试可让旧连接在暂停后恢复续租，观察它是否能检测并退出，以及这段时间是否产生重复投递。

### 机制：设备集合与注册 ID 的代际校验

读图目标是看清同一个“设备集不匹配”如何被拆成缺少设备、多出设备、注册过期三类，并映射到两种 HTTP 状态码。

```mermaid
flowchart TD
    accTitle: 设备集不一致如何被分类
    Set[/声明的设备表/]:::entry --> Check{对照账户设备}:::core
    Check -->|缺设备| Missing[返回 409]:::danger
    Check -->|多设备| Extra[返回 409]:::danger
    Check -->|注册过期| Stale[返回 410]:::danger
    Check -->|一致| Ok([进入入队]):::ok
```

校验发生在任何队列写入之前，而且只针对目标账号的当前设备。同步消息还要排除“发送者自己的当前设备”，否则发送设备会收到自己的同步副本。

```java
// push/MessageSender.java#getMismatchedDevices
// 节选；注释为讲解补充
final Set<Byte> accountDeviceIds = account.getDevices().stream()
    .map(Device::getId)
    .filter(deviceId -> deviceId != excludedDeviceId)
    .collect(Collectors.toSet());

final Set<Byte> missingDeviceIds = new HashSet<>(accountDeviceIds);
missingDeviceIds.removeAll(registrationIdsByDeviceId.keySet());

final Set<Byte> extraDeviceIds = new HashSet<>(registrationIdsByDeviceId.keySet());
extraDeviceIds.removeAll(accountDeviceIds);

final Set<Byte> staleDeviceIds = registrationIdsByDeviceId.entrySet().stream()
    .filter(entry -> !extraDeviceIds.contains(entry.getKey()))
    .filter(entry -> {
      final byte deviceId = entry.getKey();
      final int registrationId = entry.getValue();
      final Device device = account.getDevice(deviceId).orElseThrow();
      final Optional<Integer> maybeExpectedRegistrationId = switch (serviceIdentifier.identityType()) {
        case ACI -> Optional.of(device.getAccountRegistrationId());
        case PNI -> device.getPhoneNumberIdentityRegistrationId();
      };
      return maybeExpectedRegistrationId
          .map(expectedRegistrationId -> registrationId != expectedRegistrationId)
          .orElse(true);
    })
    .map(Map.Entry::getKey)
    .collect(Collectors.toSet());
```

这里把三类错误分开很有价值：缺少或多出设备意味着客户端对“收件人有哪些设备”的认知已经变化，通常需要重新取密钥；注册 ID 过期意味着设备 ID 还在，但该设备的加密身份代际变了，需要更新会话。服务端把前者映射为 `409`，后者优先映射为 `410`，让客户端能区分“刷新设备列表”和“刷新密钥/注册信息”。如果同一请求同时存在过期设备和缺失设备，控制器会先命中过期分支并返回 `410`；客户端应整体刷新设备集，而不是只补缺失项。

校验只使用请求开始时读到的 `Account` 快照。发送和 `removeDevice` 并发时，旧快照仍可能通过校验并写入；删除路径的前后两次清理只能缩小窗口。::warning[不要把一次成功的校验理解为对后续事务的锁；若业务需要更强的“设备集版本”，应把账号版本一并写入队列事务并在提交时比较]。这是从现有代码边界出发的增强建议，不是原实现已经具备的能力。

**设计与实践**：核心设计是让客户端参与设备集变更，通过显式错误码触发重新取密钥，而不是让服务端在无法解密的情况下猜设备。必须保持的不变量是：入队前设备集合与注册 ID 全部匹配；同步消息排除当前设备；错误分类能让调用方采取正确动作。防住的是把新设备消息发给旧设备、漏发设备、以及旧注册 ID 解不开的新会话。迁移时如果设备代际变化很少，可以简化为“设备 ID 集合校验”；代价是设备重装后无法区分新旧密钥。更简单的替代是服务端只返回一次“设备列表已变化”，让客户端全量刷新。最小契约是设备列表有可比较的代际字段，错误响应包含缺失、多余或过期的分类；边界测试可让同一设备重装并更换注册 ID，断言旧表发送返回 `410`，而新增设备后旧表发送返回 `409`。

### 机制：封缄发送的匿名授权

读图目标是把“发送者认证”和“投递授权”分开：服务端不需要知道发送者是谁，但仍要确认调用者有权向目标投递，且错误响应不能泄露目标是否存在。

```mermaid
flowchart TD
    accTitle: 无发送者认证时的三条授权路径
    Req([封缄发送请求]):::entry --> Cred{凭证类型}:::core
    Cred -->|访问密钥| Check[核验目标访问密钥]:::core
    Cred -->|群发令牌| Verify[验证令牌与收件人]:::core
    Cred -->|故事| Story[允许匿名投递]:::core
    Check -->|通过| Enqueue[[进入投递准备]]:::core
    Verify -->|通过| Enqueue
    Story --> Enqueue
    Check -->|失败| Reject[返回 401]:::danger
    Verify -->|失败| Reject
```

`OptionalAccess.verify` 是理解匿名授权边界的入口。它的检查顺序刻意把“目标不存在”和“缺少凭证”合并成同一种未授权结果。

```java
// auth/OptionalAccess.java#verify
// 节选；省略已认证分支，注释为讲解补充
// 未认证请求若目标不存在也报未授权，避免用错误码差异探测账号
if (accessKey.isEmpty() || targetAccount.isEmpty()) {
  throw new NotAuthorizedException(Response.Status.UNAUTHORIZED);
}

if (IdentityType.PNI.equals(targetIdentifier.identityType())) {
  throw new NotAuthorizedException(Response.Status.UNAUTHORIZED);
}

if (targetAccount.get().isUnrestrictedUnidentifiedAccess()) {
  return;
}

if (!targetAccount.get().isIdentifiedBy(targetIdentifier)) {
  throw new IllegalArgumentException("Target account is not identified by the given identifier");
}

if (targetAccount.get().getUnidentifiedAccessKey().isEmpty()
    || !MessageDigest.isEqual(accessKey.get().getAccessKey(),
        targetAccount.get().getUnidentifiedAccessKey().get())) {
  throw new NotAuthorizedException(Response.Status.UNAUTHORIZED);
}
```

这段代码体现了四个选择。第一，已认证请求仍走“目标不存在则 404”，因为发送者已经暴露身份，不再需要防存在性探测。第二，匿名请求只有在目标开启“无限制未识别访问”时才会跳过密钥比对，否则必须提供匹配的访问密钥。第三，PNI 身份不能用于未识别访问，避免把手机号身份当作匿名投递目标。第四，比较用 `MessageDigest.isEqual` 做常量时间比较，避免时序侧信道。

群发令牌走另一条授权路径：`GroupSendFullToken.verify` 把收件人集合、过期时间和服务端派生密钥绑定在一起，服务端验证令牌确实覆盖本批收件人。这样群发场景不需要为每个收件人携带访问密钥，也不需要暴露发送者；但令牌必须由持有服务端派生密钥的一方生成，过期后无法通过校验。注意，令牌验证通过后仍要解析目标账号，目标不存在时会得到 `404`，因此访问密钥路径的防枚举性质不能推广到所有封缄请求。故事发送则更特殊：服务端不做访问校验，并且对不存在的目标返回 200，因为故事发送把认证交给收件端处理。

封缄发送隐藏的是发送者身份，不是全部元数据。服务端仍能看到目标、时间、大小和投递模式，且需要在无法看到发送者的情况下完成限流、滥用防护和路由。设计上这是把一部分风控信息转移到“对目标的访问令牌”和“收件端验证”上；材料未说明服务端如何对所有封缄流量做完整滥用归因，因此不能把匿名授权等同于完全匿名。

**设计与实践**：核心设计是让“谁有权投递”独立于“谁在发送”，并在访问密钥路径以统一错误响应避免账号枚举。必须保持的不变量是：访问密钥匿名请求不得通过 404 泄露目标存在；该路径下目标不存在与凭证缺失返回同类错误；访问密钥比较不因提前返回而泄露前缀。防住的是账号探测、伪造发送者和群发令牌越权覆盖收件人。迁移到一般系统时，如果不需要隐藏发送者，可以只保留认证发送并简化错误码；若需要匿名，至少应保留“访问能力令牌 + 收件人绑定 + 统一错误”。更简单的替代是短时签名 URL 或能力令牌，代价是无法像群发令牌那样绑定整组收件人。最小契约是投递授权可独立验证、错误响应不区分不存在与无权限、令牌有过期时间；边界测试可对不存在的目标发送访问密钥请求和不带访问密钥的请求，断言都返回 `401`，而故事请求返回 `200`；群发令牌路径则另行测试目标缺失时的 `404`。

## 实践建议与设计启示

### 最小接入与可复现实验

仓库是一个多模块 Maven 项目，消息服务在 `service`，WebSocket RPC 基础类型在 `websocket-resources`。先看目录到运行组件的映射：

```text
signal-server/
├── service/
│   ├── config/sample.yml
│   ├── src/main/java/.../WhisperServerService.java
│   │   ├── controllers/MessageController.java
│   │   ├── push/MessageSender.java
│   │   ├── storage/foundationdb/FoundationDbMessageStore.java
│   │   └── websocket/WebSocketConnection.java
│   └── src/test/java/.../LocalWhisperServerService.java
├── websocket-resources/
│   └── src/main/java/.../messages/WebSocketRequestMessage.java
├── TESTING.md
└── pom.xml
```

从仓库到可连接服务的顺序如下。读图目标是区分“仓库内构建”和“外部有状态依赖”，避免把测试启动误当成生产部署。

```mermaid
flowchart TD
    accTitle: 最小本地接入顺序
    Clone([克隆仓库]):::entry --> FDB[安装 FDB 客户端]:::core
    FDB --> Config[准备测试配置]:::core
    Config --> Boot[[启动测试服务]]:::core
    Boot --> Dep{依赖是否就绪}:::core
    Dep -->|就绪| Connect([连接 WSS 接口]):::ok
    Dep -->|缺失| Fix[补齐存储与凭据]:::danger
```

根 `pom.xml` 指定 Java release 27，README 明确要求安装 FoundationDB 客户端；`TESTING.md` 提供的 `test-server` 配置会使用本地 FoundationDB 类型，并对外部注册客户端做 stub，但明确说明许多依赖外部服务的功能不可用。仓库没有一键拉起所有依赖的编排文件，因此“最小可运行”应理解为：先让消息队列与账号目录可访问，再启动受限服务，而不是直接启动一个完整生产实例。

```bash
# 先确认 FoundationDB 客户端和本地 fdbserver 可用
./mvnw verify

# 启动受限测试服务：外部注册客户端被 stub，其他依赖按 test.yml 配置
./mvnw integration-test -DskipTests=true -Ptest-server
```

FDB 消息存储的关键配置项如下。`maxWatchesPerClient` 限制 FDB 客户端可同时持有的 watch 数量，`versionstampCipherKeys` 用于把版本戳加密成对客户端不透明的消息 GUID，`epochs` 允许新旧数据库集群并存，`currentVersionstampCipherKey` 用于密钥轮换。

```yaml
# service/config/sample.yml
# 节选；注释为讲解补充
foundationDbMessages:
  maxWatchesPerClient: 10000
  transactionTimeout: PT1S
  transactionRetryLimit: 3
  versionstampCipherKeys:
    0: secret://foundationDbMessages.versionstampCipherKey.0
  currentVersionstampCipherKey: 0
  clusters:
    "messages-0":
      clusterFileUrl: http://clusterfiles.example.com/messages-0
  epochs:
    0:
      - messages-0
```

发起一次消息发送前，需要先完成账号注册与设备绑定，取得设备 Basic 凭据、目标 ACI、目标设备 ID 和注册 ID。以下是协议形状，不是可直接复制运行的完整脚本：把占位值替换为真实值后，`content` 是 base64 编码的不透明密文，服务端不会校验它是否为合法 Signal 密文。

```http
PUT /v1/messages/{aciUuid}
Authorization: Basic base64({aciUuid}.{deviceId}:{deviceToken})
Content-Type: application/json

{
  "messages": [
    {
      "type": 1,
      "destinationDeviceId": 2,
      "destinationRegistrationId": 12345,
      "content": "AQID"
    }
  ],
  "online": false,
  "urgent": true,
  "timestamp": 0
}
```

成功时返回 `200` 和 `{"needsSync":true|false}`；设备集不一致时返回 `409` 或 `410`，消息体分别包含缺失/多余设备或过期设备。`content` 的 base64 只是示例字节，真实客户端必须用 libsignal 为每台目标设备单独加密；这也是为什么 `messages` 中每个设备 ID 只能出现一次。

### 部署边界

读图目标是标出 Signal 服务进程之外的有状态依赖，以及哪些依赖的故障会直接影响“入队”和“唤醒”。

```mermaid
flowchart TD
    accTitle: 运行边界与有状态依赖
    subgraph ClientSide[客户端]
        C([客户端]):::entry
    end
    subgraph ServerSide[Signal 服务进程]
        S[Signal 服务]:::core
    end
    subgraph Infra[有状态基础设施]
        FDB[(FDB 消息库)]:::store
        DDB[(DynamoDB 账户库)]:::store
        R[(Redis 协调层)]:::store
        S3[(S3 对象存储)]:::store
    end
    subgraph ThirdParty[推送服务]
        P[APNs 与 FCM]:::external
    end
    C -->|WSS| S
    S -->|消息| FDB
    S -->|账户| DDB
    S -->|限流调度| R
    S -->|附件| S3
    S -->|唤醒| P
```

| 依赖 | 保存什么 | 谁写 | 故障时的直接表现 |
| --- | --- | --- | --- |
| FoundationDB 消息集群 | 每设备队列、在线占用、watch 键、版本戳时钟 | 发送路由、投递泵、清理任务 | 无法入队或读取；发送请求失败，不能靠推送补偿 |
| DynamoDB 账户与密钥表 | 账号、设备集、注册 ID、预密钥、推送令牌 | 注册、设备绑定、发送读取 | 无法解析目标或设备集，发送入口无法完成授权 |
| Redis 集群 | 账号缓存、限流、推送调度、断开通知 | 接入层、设备目录、推送调度 | 限流和延迟推送受影响；队列与消息本身仍在 FDB |
| S3 与附件存储 | 附件、备份、部分密钥对象 | 附件控制器、备份任务 | 附件上传下载失败；消息正文队列不受影响 |
| APNs 与 FCM | 设备推送通道 | 推送调度器 | 唤醒延迟或失败；重连后仍能从队列读取 |

需要强调的部署事实是：WebSocket 连接本身是进程内状态，但“哪个连接拥有该设备”写在 FoundationDB 中。因此消息入口和 WebSocket 网关可以落在不同服务副本上，新连接在任一节点写入占用，旧节点在下一次读取时检测冲突。材料未说明生产环境的副本数、FDB 集群数量和推送重试窗口，材料只能支持“代码允许这种跨节点协作”，不能据此推断线上规模。

### 选型：何时复用存储转发

读图目标是判断“要不要上持久队列”，而不是判断“要不要用 FoundationDB”。约束条件是可观察的：接收方是否可能离线、是否需要多设备扇出、是否允许重复。

```mermaid
flowchart TD
    accTitle: 是否需要服务端持久队列
    Entry([消息投递需求]):::entry --> Offline{接收方可能离线}:::core
    Offline -->|否| Fanout{需要多设备扇出}:::core
    Fanout -->|否| Bus[在线消息总线]:::warn
    Fanout -->|是| Durable[持久队列加推送]:::ok
    Offline -->|是| Durable
    Durable --> Gate{允许至少一次投递}:::core
    Gate -->|是| Done([可复用该模式]):::ok
    Gate -->|否| Dedupe[先设计幂等与去重]:::warn
```

- 如果接收方始终在线、单设备、丢一条消息可以接受，在线广播或 Redis Pub/Sub 更简单，不需要版本戳队列。
- 如果接收方可能离线，但只需要单设备，单表队列加自增序列和确认删除就够；不必引入多 epoch、多分片和 watch。
- 如果既要离线又要多设备，且允许至少一次，本文这套“每设备队列 + 唤醒 + 设备集校验”可以直接复用；重复由客户端或消费端幂等处理。
- 如果业务要求恰好一次，队列本身不够；需要在消费端增加事务性去重和结果提交协议，或者重新定义业务语义为幂等操作。

### 排障：消息为什么没到

读图目标是把“发送失败”“未在线”“被顶替”“已发送但未确认”分开，不要把所有问题都归因于推送。

```mermaid
flowchart TD
    accTitle: 消息未送达的排查路径
    Start([消息未送达]):::entry --> Status{发送响应}:::core
    Status -->|设备错误| Refresh[刷新设备集]:::warn
    Status -->|发送成功| Online{接收端在线}:::core
    Online -->|否| Push[检查推送令牌]:::warn
    Online -->|是| Conflict{是否收到 4409}:::core
    Conflict -->|是| Reconnect[客户端重新连接]:::warn
    Conflict -->|否| Queue[检查队列与确认]:::warn
```

| 可观察症状 | 可能原因 | 下一步检查 |
| --- | --- | --- |
| 发送返回 `409` | 目标缺少或多出设备 | 重新拉取设备列表，重新加密缺失设备的消息 |
| 发送返回 `410` | 某设备注册 ID 已过期 | 刷新该设备的注册信息与会话，重新发送 |
| 发送返回 `200`，设备长期离线不响 | 没有推送令牌、令牌失效或推送被延迟 | 检查设备推送令牌与调度记录；重连后是否能排空 |
| 旧连接收到 `4409` | 同一设备在别处建立了新连接 | 确认客户端没有重复登录；让旧连接停止重连竞争 |
| 发送成功、设备在线、无 4409，却未显示 | 客户端未返回 2xx、确认丢失或队列未排空 | 检查 `message` RPC 响应、`queue/empty` 和确认删除日志 |
| 连接刚断开仍不响 | 设备在 presence 过期窗口内仍被视为在线 | 等占用过期、触发重连或检查后台延迟推送 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 多设备、设备集常变化 | 发送前校验设备代际，失配即拒绝并让客户端刷新 | 注册 ID 可换成设备密钥指纹或版本号；错误体需要包含可操作分类 | 删除或重装设备后用旧表发送，断言收到明确错误且队列无新增 |
| 离线消息必须在重连后到达 | 每设备持久队列，确认才删除 | FDB 版本戳可换成 SQL 自增序号；分片策略按业务选择 | 发送后断开接收端，重启再连，断言消息重放 |
| 单设备只允许一个活跃消费者 | presence 占用带所有者身份，冲突时关闭旧连接 | 可用 Redis TTL 或数据库租约；必须定义过期和续租 | 同时开两个连接，断言旧连接退出且无消息丢失 |
| 推送不可靠 | 入队成功先于唤醒；推送失败不回滚队列 | APNs/FCM 可换成 Webhook、邮件或消息队列通知 | 让推送提供方超时，断言发送成功且重连可读 |
| 服务端不应看到发送者 | 投递授权独立于发送者身份，统一错误避免枚举 | 访问密钥可换为能力令牌；故事路径需要单独的防枚举策略 | 对不存在目标发匿名请求，断言不返回 404/不同错误体 |
| 连接断开可能丢失确认 | 至少一次语义；客户端按消息标识去重 | 需要恰好一次时，消费端增加去重表与结果提交 | 丢失一次 2xx 响应，断言消息重复出现且客户端能去重 |

### 最小实现契约与边界测试

如果要从零实现一个简化版，可以删掉多 epoch、多 FDB 集群、封缄发送和 APNs，但以下契约不应删：

1. **每设备一条有序队列**：消息带单调排序键，确认精确删除该键；不要用“删除最旧一条”代替消息标识。
2. **设备集代际校验**：发送前比较目标设备集合与当前代际；拒绝时返回可区分的失配信息。
3. **先持久化再唤醒**：队列提交成功后才发通知；通知失败不得回滚队列。
4. **单设备占用**：占用值包含所有者身份和过期时间；检测到冲突时旧连接退出，未确认消息保留。
5. **至少一次与幂等**：服务端不承诺去重；客户端按 `serverGuid` 或等价消息 ID 去重，确认操作本身幂等。

最小边界测试建议按以下顺序做：

- **确认丢失**：客户端收到消息但不返回 2xx，断开后重连；预期同一条消息再次出现，且服务端队列在确认前不减少。
- **推送失败**：让推送提供方返回错误或超时；预期发送仍成功，重连后能读到消息。
- **双连接顶替**：同一设备建立两条 WebSocket；预期旧连接收到 4409，新连接继续排空，至少一次语义下允许重复。
- **设备移除竞态**：发送方持有旧设备表，移除设备后发送；预期后续请求被 `409/410` 拒绝。若要求更强保证，把设备集版本写入队列事务并在提交时比较，测试“旧快照晚于删除提交”时写入被拒绝。
- **presence 崩溃窗口**：写入占用后杀掉连接进程，在 5 分钟内发送紧急消息；预期只入队、不立即推送；重连或过期后恢复。

## 参考来源

### 相关高星 GitHub 仓库

- [signalapp/libsignal](https://github.com/signalapp/libsignal)：Signal 协议与密码学原语的参考实现，可帮助理解客户端如何为每台设备生成密文信封，以及封缄发送中的加密边界。
- [signalapp/Signal-Android](https://github.com/signalapp/Signal-Android)：Android 客户端实现，可用于对照客户端侧如何接收多设备消息、处理同步与连接事件。
- [signalapp/Signal-Desktop](https://github.com/signalapp/Signal-Desktop)：桌面客户端实现，可用于对照同步消息、设备注册和连接管理的客户端侧协作方式。
- [apple/foundationdb](https://github.com/apple/foundationdb)：Signal Server 消息队列依赖的分布式事务键值存储，可结合键空间设计理解版本戳、watch 和事务限制。

### 相关深度文章与官方资料

- [Technology preview: Sealed sender for Signal](https://signal.org/blog/sealed-sender/)：解释封缄发送为何要把发送者身份从服务端可见的元数据中移除，以及发送者证书与投递令牌各自解决什么问题。
- [The Sesame Algorithm: Session Management for Asynchronous Message Encryption](https://signal.org/docs/specifications/sesame/)：说明异步、多设备场景下会话如何创建、删除与收敛，是理解“每设备一封信封”协议背景的关键资料。
- [FoundationDB Known Limitations](https://apple.github.io/foundationdb/known-limitations.html)：官方说明事务大小与性能边界，可解释消息存储为何按约 1 MiB 切块并避免在单个事务中堆积过多写入。
