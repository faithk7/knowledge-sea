---
slug: zulip-realtime-architecture-source-tour
title: Zulip 架构源码导读：从一条消息到长轮询事件队列
summary: 以 2026-12-14 的 main（b78dd34）为准，拆解 Zulip 如何用 Django 事务、RabbitMQ、Tornado 客户端队列与客户端水位，把一条消息可靠地变成多个客户端的事件；同时解释 typed_endpoint、Pydantic 事件模型、OpenAPI 测试、缓存失效缓冲与 GCRA 限流的边界。
topics:
- open-source
tags:
- architecture
- protocol
- runtime
- state-machine
- apache
language: zh
status: published
access: free
published_at: 2026-12-15T00:00:00.000Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/zulip/zulip
  references:
  - https://deepwiki.com/zulip/zulip
  generated_at: 2026-12-15T00:19:56.847Z
---

# Zulip 架构源码导读：从一条消息到长轮询事件队列

## 核心结论

Zulip 的实时架构不是“Django 收到消息、Tornado 推给浏览器”这么简单。它用四条不变量把同步写、异步投递和客户端状态拆开，任何一条被破坏，都会出现重复消息、丢事件或越权可见。

| 结论 | 源码证据 | 代价或边界 |
| --- | --- | --- |
| ==先提交，再发事件== | `send_event_on_commit` 把发布挂到 `transaction.on_commit` | 没有 outbox；broker 发布失败时事件可能丢失，靠客户端重新注册恢复 |
| ==客户端持水位，服务端留未确认事件== | `last_event_id` 在客户端，`newest_pruned_id` 在服务端；`fetch_events` 先裁剪再校验连续 | 文档称 exactly-once，代码语义更接近至少一次加水位确认；客户端必须能重放 |
| ==写路径算好每个收件人的数据，投递路径不再查库== | `do_send_messages` 构造带 flags 的 `users` 列表；Tornado 只过滤和投递 | 收件人列表选错就是数据泄漏或实时不同步 |
| ==运行时类型是契约，OpenAPI 是测试对照== | `typed_endpoint` 与 Pydantic 在请求/事件构造期校验；`test_openapi` 与 `verify_action` 在测试期比对 | 文档描述、示例和语义仍可能滞后；测试只覆盖可机器比较的部分 |

上表最重要的含义是：**Zulip 把“可靠”拆成了不同层次**。数据库事务保证消息与本次应写的收件回执同生共死；RabbitMQ 保证交给 Tornado 的这段交接不丢；**客户端水位**把网络失败后的重复窗口压到未确认区间；而“跨进程端到端 exactly-once”并不是免费得到的。::warning[不要把 on_commit 当作 outbox，也不要把服务端队列当作端到端去重]

本文核对的是 `main` 分支提交 `b78dd34`（2026-12-14），对应 `ZULIP_VERSION = "14.0-dev+git"`。DeepWiki 的仓库摘要只用于定位文件；结论以源码和仓库文档为准。

## 背景

设想 Alice 在 `#design` 发一条消息。Bob 的浏览器标签页正开着，Alice 的第二个标签页也开着；Bob 的手机可能已经 12 小时没有轮询，而他的另一个 API bot 可能刚断网 90 秒。系统需要同时满足几件互相拉扯的事：

- 消息必须先持久化，客户端才可能看到；否则刷新页面就消失。
- 在线客户端要尽快看到；但长连接数量可能是数万条，不能每条都占住一个 Django worker。
- 断线客户端回来要能补齐；但如果客户端永远不回来，服务端不能无限保留队列。
- 旧版移动端、终端和第三方客户端仍要能解析事件；服务端不能要求所有客户端同一天升级。
- 客户端重试发送时不能产生两条消息；但服务端也不能为了去重把每个请求都串行化。

这些约束直接决定了 Zulip 的分层：Django 负责“不常发生但可能很贵”的同步请求，Tornado 负责“经常发生且必须轻”的**长轮询**投递，PostgreSQL 是唯一持久事实源，memcached 是可丢弃缓存，Redis 只放短期限流状态，RabbitMQ 负责跨进程的可靠交接。

| 约束 | 设计响应 | 直接后果 |
| --- | --- | --- |
| 消息不能先于数据库可见 | 事件登记到 `transaction.on_commit` | 回滚不发事件；提交后发布失败也不会回滚消息 |
| 数万长连接不能占同步 worker | 独立的 Tornado 进程只做长轮询 | 需要额外的事件队列、分片和进程管理 |
| Tornado 不能被数据库查询阻塞 | Django 预计算收件人、flags 和消息字典 | Tornado 不能自己做权限判断；调用方必须给对用户列表 |
| 客户端可能断网、休眠、换网络 | 每客户端队列加客户端水位 | 队列占内存；过期后客户端必须全量重建 |
| 旧客户端仍在线 | `client_capabilities` 保留旧格式分支 | 新格式要等能力普及后才能成为必选 |
| 发送请求可能重试 | `Idempotency-Key` 与幂等记录 | 并发同键会冲突；错误也会被缓存 |

## 深入分析

下面的四节按“全景、组件、链路、机制”四层展开，避免把跨进程调用压成一段文字。

| 问题 | 章节 | 主要证据 |
| --- | --- | --- |
| 系统由哪些进程和状态组成 | 系统全景 | 架构文档、`zproject/tornado_urls.py`、`zerver/tornado/*` |
| 一条消息如何写入并扇出 | 核心组件逐一拆解 | `zerver/views/message_send.py`、`zerver/actions/message_send.py` |
| 事件如何跨进程到达客户端 | 核心运行链路 | `zerver/lib/events.py`、`zerver/tornado/event_queue.py`、`web/src/server_events.js` |
| 哪些约束导致了这些取舍 | 关键机制与设计取舍 | `transaction.on_commit`、水位裁剪、批量 SQL、Pydantic/OpenAPI 测试 |

## 系统全景

先看一个真实用例：Alice 发送一条流消息，Bob 的浏览器和 Alice 的另一个标签页都要收到；Bob 的移动客户端可能长时间离线；发送请求可能因网络重试。谁能写状态、谁只能读状态、谁负责在失败后接手，决定了组件边界。

### 全景 A：同步请求与状态

这张图回答“普通请求走哪条路径、哪些存储是持久事实源”。

```mermaid
flowchart TD
    accTitle: 同步请求与状态存储
    subgraph Client[客户端]
        B([浏览器]):::entry
    end
    subgraph Edge[边缘]
        N[nginx]:::core
    end
    subgraph App[应用]
        D[Django uWSGI]:::core
    end
    subgraph State[状态]
        P[(PostgreSQL)]:::store
        M[(memcached)]:::store
        R[(Redis)]:::store
    end
    B -->|HTTPS| N
    N -->|其他路径| D
    D -->|SQL| P
    D -->|缓存| M
    D -->|限流| R
```

生产环境中，nginx 把 `/static/` 直接服务，把 `/json/events` 与 `/api/v1/events` 转给 Tornado，其余路径经 Unix socket 交给 uWSGI 里的 Django（[架构文档](https://zulip.readthedocs.io/en/latest/overview/architecture-overview.html)，源码路径 `docs/overview/architecture-overview.md`）。开发环境不用 nginx，`tools/run-dev` 启动一个开发代理，按前缀转发；默认入口是 `9991`，Django 是 `9992`，Tornado 是 `9993`。

`PostgreSQL` 是唯一持久事实源；`memcached` 只缓存可重建的模型对象；`Redis` 主要用于限流，仓库文档明确说明关闭了落盘。这三个存储不是“同类缓存”，不能互换：把限流状态放进会被 LRU 淘汰的 memcached，或把持久消息放进默认不落盘的 Redis，都会改变失败语义。

### 全景 B：实时事件与异步任务

这张图回答“事件如何从写路径到达长连接，以及哪些工作被移出请求线程”。

```mermaid
flowchart TD
    accTitle: 实时事件与异步任务
    subgraph Client[客户端]
        B([浏览器]):::entry
    end
    subgraph Sync[同步]
        D[Django]:::core
    end
    subgraph Realtime[实时]
        T[Tornado]:::async
    end
    subgraph Async[异步]
        Q[(RabbitMQ)]:::store
        W[[Worker]]:::async
    end
    subgraph State[状态]
        P[(PostgreSQL)]:::store
    end
    D -->|AMQP| Q
    D -.->|内部调用| T
    Q -->|AMQP| T
    Q -->|AMQP| W
    T -->|HTTP| B
    W -->|SQL| P
```

Django 在注册时通过内部 HTTP 请 Tornado 建队列，业务写路径则通过 RabbitMQ 的 `notify_tornado` 队列把事件交给 Tornado。Tornado 只持有每个客户端的**事件队列**和等待中的 handler，不查 PostgreSQL 或 memcached；后台 worker 消费其他队列，做邮件、推送、分析更新等昂贵工作。

这条边界的代价是：Tornado 做不了权限查询，所以 Django 必须在事件里带上“给哪些用户、每个用户什么 flags、消息字典长什么样”。如果调用方把私信事件发给了整个 realm，Tornado 不会替你纠正。==事件收件人列表是写路径的安全责任，不是投递层的==。

### 组件映射表

下表把主要功能映射到组件、调用方、输入输出、状态归属和源码位置。第一张表是同步请求与状态，第二张表是事件与异步。

| 子系统 | 主要功能 | 组件与符号 | 调用方 | 输入到输出 | 状态归属 | 源码 |
| --- | --- | --- | --- | --- | --- | --- |
| 浏览器 | 注册队列、长轮询、应用事件 | `get_events`、`get_events_success` | 用户操作 | HTTP 请求到内存 store 与 DOM | 浏览器内存 | `web/src/server_events.js` |
| 边缘 | TLS、静态资源、按路径分流 | nginx 配置 | 浏览器 | HTTPS 到 uWSGI 或 Tornado | 无 | `docs/overview/architecture-overview.md`；本 checkout 未含 `puppet/` |
| 同步应用 | 参数校验、鉴权、限流、读缓存、事务写入 | `send_message_backend`、`events_register_backend` | nginx | HTTP 到 action 调用 | 无 | `zerver/views/message_send.py`、`zerver/views/events_register.py` |
| 业务写路径 | 收件人解析、消息和回执写入、事件登记 | `check_message`、`do_send_messages`、`send_event_on_commit` | view、内部调用 | `SendMessageRequest` 到 `Message`、`UserMessage`、事件 | PostgreSQL 事务 | `zerver/actions/message_send.py`、`zerver/tornado/django_api.py` |
| 持久化 | 保存 realm、用户、流、收件人、消息、回执 | `Realm`、`UserProfile`、`Stream`、`Recipient`、`Message`、`UserMessage` | Django、worker | SQL 到行 | PostgreSQL | `zerver/models/*.py` |
| 对象缓存 | 缓存模型对象与派生数据 | `cache_set`、`cache_get`、失效缓冲 | Django | 逻辑键到缓存值 | memcached 与线程缓冲 | `zerver/lib/cache.py`、`cache_invalidation_buffer.py` |
| 限流 | 按实体与规则做 GCRA 限流 | `RedisRateLimiterBackend`、`rate_limiter.lua` | Django | 请求到放行或 429 | Redis | `zerver/lib/rate_limiter.py`、`rate_limiter.lua` |
| 实时投递 | 每客户端事件队列、长轮询、心跳、GC | `ClientDescriptor`、`EventQueue`、`fetch_events` | 浏览器、Django | 事件到 HTTP 响应或挂起 | Tornado 内存与 JSON dump | `zerver/tornado/event_queue.py` |
| 事件交接 | 分片队列、持久发布、消费 | `notify_tornado_queue_name`、`TornadoQueueClient` | Django、Tornado | `{event, users}` 到队列消息 | RabbitMQ | `zerver/tornado/sharding.py`、`zerver/lib/queue.py` |
| 异步任务 | 邮件、推送、分析、外发 webhook 等 | `zerver/worker/` 中的队列处理器 | RabbitMQ | 队列消息到外部副作用 | PostgreSQL 与外部服务 | `zerver/worker/`、`zerver/lib/queue.py` |
| 契约 | 参数和事件的运行时校验与测试比对 | `typed_endpoint`、`BaseEvent`、`make_checker`、`BaseAction.verify_action` | view、action、测试 | Python 类型到 400 或事件 | 无 | `zerver/lib/typed_endpoint.py`、`event_types.py`、`event_schema.py`、`zerver/tests/test_events.py` |

### 为什么这样划分

**把阻塞留给同步层，把连接留给异步层。** Django 处理“偶尔发生但可能很贵”的请求：查库、渲染 Markdown、开事务、批量写回执。Tornado 处理“持续发生但必须很轻”的长连接：读内存队列、过滤、写 HTTP 响应。合并成一层会得到两种坏结果之一：长连接占满同步 worker，或者数据库查询阻塞单线程事件循环，拖慢所有客户端。

**按语义拆存储，而不是按技术栈拆。** PostgreSQL 负责“不能丢”，memcached 负责“丢了能重建”，Redis 负责“短窗口内必须一致”，RabbitMQ 负责“跨进程可靠交接”。它们看起来都是“存数据”，但失败时的正确行为完全不同。缓存失效缓冲之所以存在，就是为了让缓存的可见性与数据库提交对齐，而不是“写完数据库顺手写缓存”。

**生成与投递分离。** 写路径知道谁应该收到、每个人有没有被提及、消息要不要渲染成 HTML；投递层只需要按用户列表找到队列。这样 Tornado 不必做权限查询，代价是事件载荷更大，调用方必须承担收件人正确性的责任。

**契约与传输分离。** Python 类型与 Pydantic 模型是运行时契约；OpenAPI 是面向客户端的文档契约；`test_openapi` 与 `verify_action` 是两者之间的测试桥。运行时并不读取 `zulip.yaml`，所以“文档写了”不等于“代码接受”，反之亦然。

::principle[让热路径只做它必须做的事，把昂贵判断前移到写路径或测试期]

### 设计与实践：全景

核心设计是三层边界：事务边界（写路径）、进程边界（Django 与 Tornado）、状态边界（持久、可丢、短期、队列）。必须保持的不变量是：==数据库提交先于事件可见，事件收件人列表由写路径负责，Tornado 路径不做阻塞查询==。对应的故障分别是：幽灵消息、越权事件、长连接延迟雪崩。

可迁移的实践是“先画状态归属，再画进程”。适用条件是系统同时有持久写和大量长连接；代价是要维护事件协议、分片和客户端重建逻辑；更简单的替代方案是单进程 SSE 加数据库轮询，在连接数和实时性要求都不高时足够。最小实现至少要保留三个契约：`(message_id, recipient_ids, per_user_flags, event_payload)` 的提交后发布、每客户端单调事件 ID、客户端可重放的状态应用。边界测试可以这样写：在写入后、提交前抛异常，断言没有 `Message`、没有 `UserMessage`、没有事件发布；再用两个客户端订阅同一流，断言只收到各自有权收到的事件。

## 核心组件逐一拆解

下面按“消息写入、实时事件、契约、支撑”四个子系统拆。每个组件先说用途和职责边界，再给触发条件、输入输出、失败行为；图和代码只保留理解行为所需的部分。

### 消息写入子系统

这个子系统负责把 HTTP 请求变成一个已提交的 `Message`、一批 `UserMessage`，以及一个提交后才发布的事件。它不负责长连接，也不负责邮件和推送的实际发送。背景材料见[发送消息文档](https://zulip.readthedocs.io/en/latest/subsystems/sending-messages.html)。

#### 组件：写入口与收件人

`send_message_backend` 是 HTTP 入口。它把 `direct` 归一化为 `private`、把 `channel` 归一化为 `stream`，解析 `to`，检查 `can_forge_sender`，取或建幂等记录，然后调用 `check_send_message`。`check_send_message` 把“校验”和“发送”包成两个闭包交给 `run_idempotently`：没有幂等键时直接执行，有幂等键时先查缓存结果，再在锁内执行。

`Addressee` 是收件人的类型化容器。它把“流消息必须带 topic”“私信必须有用户”的约束放在构造期，避免下游到处判断 `None` 和空字符串。流消息最终由 `Stream.recipient_id` 得到内存中的 `Recipient`；私信由 `get_recipient_from_user_profiles` 解析，强制把 sender 加入会话，并检查同一 realm、停用用户和跨 realm 机器人。

| 用法 | 入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 按名称发到流 | `to` 为流名 | 流名、topic、内容 | 未保存的 `SendMessageRequest` | 流不存在或无权限时返回 400，不写库 |
| 按 ID 发到流 | `to` 为流 ID | 流 ID、topic、内容 | 同上 | 同上 |
| 私信一个或多个用户 | `to` 为用户 ID 或邮箱 | 用户集合、内容 | 解析 `DirectMessageGroup` 与 `Recipient` | 跨 realm、停用用户、无权限时返回 400 |
| 伪造发送者 | `sender` 参数 | 具备 `can_forge_sender` 的操作者 | 以被伪造者身份构造消息 | 无权限时在幂等逻辑之前就拒绝 |
| 重试发送 | `Idempotency-Key` 头 | UUID 形式的键 | 命中则返回缓存结果或缓存错误 | 并发同键可能返回 409，提示稍后重试 |

有幂等键时，重试的判定顺序如下；没有幂等键时直接走“校验并发送”，不经过这张图。

```mermaid
flowchart TD
    accTitle: 重试请求如何避免重复发送
    A([带幂等键]):::entry --> B{已有结果}:::core
    B -->|是| C([返回缓存结果]):::ok
    B -->|否| D[加锁并发送]:::core
    D --> E{并发同键}:::core
    E -->|冲突| F([409 稍后重试]):::danger
    E -->|成功| G([保存结果]):::ok
```

源码：`zerver/lib/idempotency.py` 的 `run_idempotently`。它把“命中缓存、校验、加锁执行、缓存 4xx”串成一个入口，注释为讲解补充：

```python
def run_idempotently(
    idempotent_request: IdempotentRequest | None,
    result_class: type[ResultT],
    validate: Callable[[], ValidatedT],
    do_work: Callable[[ValidatedT], ResultT],
) -> ResultT:
    if idempotent_request is None:
        # 没有幂等键：校验和发送直接执行。
        return do_work(validate())

    cached_result = get_cached_result(idempotent_request, result_class)
    if cached_result is not None:
        return cached_result

    try:
        validated = validate()
        return run_with_lock(idempotent_request, result_class, lambda: do_work(validated))
    except (CachedError, IdempotencyKeyInUseError):
        # 同键的另一个请求已经完成或正在执行：返回它的结果或冲突。
        raise
    except JsonableError as error:
        if error.http_status_code >= 500:
            raise
        # 4xx 也缓存，避免同一个键重试出一条本应失败的消息。
        return cache_error(idempotent_request, result_class, error)
```

这张类图只画真实类型，虚线表示函数级依赖，不是字段关系。读图目标是看清“哪些对象已经落库、哪些还只是内存对象”。

```mermaid
classDiagram
    accTitle: 消息写入的关键类型
    class Addressee {
        -str _msg_type
        -Sequence _user_profiles
        -Stream _stream
        -str _topic_name
        +is_stream() bool
        +is_private() bool
    }
    class SendMessageRequest {
        +Message message
        +Stream stream
        +um_eligible_user_ids
        +str local_id
        +str sender_queue_id
    }
    class Message {
        +int id
        +int sender_id
        +int recipient_id
        +str subject
        +bool is_channel_message
    }
    class Recipient {
        +int id
        +int type
        +int type_id
    }
    class UserMessageLite {
        +int user_profile_id
        +int message_id
        +int flags
    }
    class UserProfile {
        +int id
        +int realm_id
        +str email
    }
    Addressee ..> SendMessageRequest : 校验后生成
    SendMessageRequest *-- Message : 持有
    Message --> Recipient : 指向
    Message --> UserProfile : 发送者
    SendMessageRequest ..> UserMessageLite : 扇出
    UserMessageLite ..> UserProfile : 按 id 引用
```

源码位置：`zerver/views/message_send.py` 的 `send_message_backend`，`zerver/actions/message_send.py` 的 `check_send_message`、`check_message`，`zerver/lib/addressee.py` 的 `Addressee`，`zerver/lib/recipient_users.py` 的 `get_recipient_from_user_profiles`。类型层能保证 `Addressee` 的流/私信二选一和 topic 存在；但“用户是否同 realm、是否有权限”仍靠运行时检查。

源码：`zerver/lib/addressee.py` 的 `Addressee.__init__`。下面这段是构造与不可变约定，注释为讲解补充：

```python
class Addressee:
    # 这个类只保存“消息发给谁”的类型化信息，避免下游传一堆
    # 位置参数时把私信 topic 和流 topic 搞混。
    def __init__(
        self,
        msg_type: str,
        user_profiles: Sequence[UserProfile] | None = None,
        stream: Stream | None = None,
        stream_name: str | None = None,
        stream_id: int | None = None,
        topic_name: str | None = None,
    ) -> None:
        assert msg_type in ["stream", "private"]
        if msg_type == "stream" and topic_name is None:
            raise JsonableError(_("Missing topic"))
        self._msg_type = msg_type
        self._user_profiles = user_profiles
        self._stream = stream
        self._stream_name = stream_name
        self._stream_id = stream_id
        self._topic_name = topic_name
```

**设计与实践**：把可失败的校验放在事务外，失败只返回 400，不留下半条消息。必须保持的不变量是“同一个 `Addressee` 不会既是流消息又是私信，流消息一定有 topic”。迁移时保留这个类型化入口，比在下游反复判断 `None` 更安全；代价是多一层对象。边界测试用无效邮箱或跨 realm 用户调用，断言没有 `Message` 行、没有事件。

#### 组件：事务扇出

`do_send_messages` 是整个写入路径唯一的提交闸门，也是**收件人扇出**的边界。它用 `@transaction.atomic(savepoint=False)` 包住 `Message` 的批量创建、`UserMessage` 的批量写入和事件登记。`savepoint=False` 是刻意的：外层幂等事务失败时必须整体回滚，而不是留下一个可提交的 savepoint。

收件人解析并不都在这个事务里。流消息的 `Recipient` 由 `Stream.recipient_id` 在内存中构造；私信的 `DirectMessageGroup` 可能由 `get_or_create_direct_message_group` 在更早的阶段创建，它自己也有事务。==不要把“消息与回执原子”误解成“收件人元数据也在同一个事务”==。前者是半条消息的边界，后者是可复用的会话元数据。

```mermaid
flowchart TD
    accTitle: 收件人如何变成逐人回执
    A[/收件人集合/]:::entry --> B[订阅者或私信成员]:::core
    B --> C[活跃与可通知集合]:::core
    C --> D[逐人计算 flags]:::core
    D --> E{长期不活跃且无标记}:::core
    E -->|是| F[跳过回执]:::warn
    E -->|否| G[[批量写 UserMessage]]:::core
```

这张图只画扇出的数据流，不画事务；事务边界在下一节的机制图里。`get_recipient_info` 先算出活跃用户、可写回执用户、推送用户、邮件用户、被提及用户等集合，`create_user_messages` 再按人计算 `read`、`mentioned`、`has_alert_word`、`topic_wildcard_mentioned` 等 flags。事件收件人列表还把 sender 放在第一位；源码注释说，这能在数千收件人时降低发送者的感知延迟。长期不活跃且 flags 为 0 的用户可以跳过回执；但被提及或有推送/邮件设置的用户必须写，否则后续通知路径的权限检查会找不到行。

流消息与私信共享同一条写入实现，但收件人和事件目标不同：

| 维度 | 流消息 | 私信 |
| --- | --- | --- |
| 收件人来源 | `Subscription` 中的订阅者 | `DirectMessageGroup` 的成员，强制包含 sender |
| `Recipient` | `Stream.recipient_id` 对应的流收件人 | `DirectMessageGroup.recipient_id` 对应的会话收件人 |
| 发送权限 | `access_stream_for_send_message` | `validate_recipient_user_profiles` 与私信权限检查 |
| 典型 flags | 流 wildcard、topic wildcard、提及 | `is_private` 反规范化、提及 |
| 事件目标 | 订阅者，以及注册了 all public streams 的机器人 | 会话成员，不向无关用户投递 |

源码位置：`zerver/actions/message_send.py` 的 `do_send_messages`、`get_recipient_info`、`create_user_messages`，`zerver/lib/user_message.py` 的 `bulk_insert_ums`。`UserMessage` 由数据库唯一约束 `(user_profile, message)` 保证不重复；`bulk_insert_ums` 还用 `ON CONFLICT DO NOTHING` 处理并发重入。

源码：`zerver/lib/user_message.py` 的 `bulk_insert_ums`。下面这段是批量写入回执的实现，注释已翻译，并补了一条关于锁顺序的讲解：

```python
def bulk_insert_ums(ums: list[UserMessageLite]) -> None:
    if not ums:
        return

    # PostgreSQL 在插入 zerver_usermessage 时会对被引用的
    # zerver_userprofile 和 zerver_message 行加 FOR KEY SHARE 锁。
    # 按 message_id 排序，让同一批消息以一致顺序加锁，避免与
    # 其他按升序 FOR UPDATE 的代码路径互相死锁。
    vals = [
        (um.user_profile_id, um.message_id, um.flags)
        for um in sorted(ums, key=lambda um: um.message_id)
    ]

    query = SQL(
        """
        INSERT into
            zerver_usermessage (user_profile_id, message_id, flags)
        VALUES %s
        ON CONFLICT DO NOTHING
    """
    )

    with connection.cursor() as cursor:
        execute_values(cursor.cursor, query, vals)
```

源码注释给出的对比是：1000 个用户时，ORM 逐条插入约 0.436 秒，这条批量路径约 0.027 秒，约 15 倍加速。这不是本文的基准测试，而是源码维护者留下的测量；它解释了为什么这里宁愿用原生 SQL，也不坚持 ORM。

**设计与实践**：核心设计是“一个事务写消息与回执，事件只登记不立即发”。必须保持的不变量是：==不存在“Message 提交了、本次应写的 UserMessage 没提交”的部分成功；被跳过的长期不活跃用户由软重激活补行。事件里的 `message.id` 一定指向已提交行==。迁移时保留“批量写入 + 逐人 flags”的结构；代价是要处理软停用和批量 SQL。更简单的替代是逐条 ORM 插入，在收件人很少时够用，但大流会拖慢发送。最小契约是 `(message_id, user_id, flags)` 三元组和 `(user_profile, message)` 唯一约束；边界测试可以让 `bulk_insert_ums` 抛异常，断言 `Message` 也回滚，且 `on_commit` 回调没有执行。

#### 设计与实践：消息写入子系统

各组件分工是：入口负责归一化和幂等，`Addressee` 负责类型化收件人，`check_message` 负责权限、渲染和构造请求，`do_send_messages` 负责原子写入与扇出，`send_event_on_commit` 负责提交后发布。它们共同保证“本次要写的消息与回执要么一起可见，要么一起不可见；事件只在提交后出现”。

设计理念是先把可失败的校验前移，再把不可逆的写收敛到一个提交点。可迁移的工程实践是“把校验与写入分成两个阶段，写入阶段只做不会失败太晚的事”。适用条件是数据库支持事务、客户端可以接受提交后发布；代价是没有跨数据库与 broker 的原子性。更简单的替代是直接 `save()` 后同步发事件，在丢事件可接受时够用。最小实现要保留：校验不写库、写入与回执同事务、事件在提交后发布。边界测试用“写入后、提交前抛异常”验证回滚，用“同一个幂等键并发两次”验证只产生一条消息。

### 实时事件子系统

这个子系统负责“事件从 Django 到 Tornado，再到每个客户端队列，最后变成 HTTP 响应”。它不负责消息内容渲染，也不负责邮件和推送的实际发送。协议细节见[事件系统文档](https://zulip.readthedocs.io/en/latest/subsystems/events-system.html)。

#### 组件：事件生产

`send_event_on_commit` 是 action 侧唯一的发布入口。它先把 `BaseEvent` 转成字典，再注册 `transaction.on_commit` 回调；回调里按 realm 的 Tornado 分片把用户分组，发布到 `notify_tornado` 或 `notify_tornado_port_<port>`。单分片时整批发布；多分片时按 `user_id % len(realm_ports)` 分组，保证同一个用户的队列和事件总落在同一个 Tornado 进程。

| 条件 | 目标队列 | 用户分组 | 相关符号 |
| --- | --- | --- | --- |
| 单个 Tornado 进程 | `notify_tornado` | 不分组 | `notify_tornado_queue_name` 返回固定名 |
| 多个 Tornado 进程 | `notify_tornado_port_<port>` | 按用户 ID 取模 | `get_user_id_tornado_port`、`get_realm_tornado_ports` |
| GET 落到错误分片 | 不经过 RabbitMQ | nginx 内部重定向 | `X-Accel-Redirect` 到 `/internal/tornado/<port>` |
| 跨分片清理队列 | 发 `cleanup_queue` 事件 | 按用户分片 | `cleanup_event_queue` 中的特殊分支 |

```mermaid
flowchart TD
    accTitle: 事件如何按分片进入队列
    A([action]):::entry --> B[序列化事件]:::core
    B --> C{是否多分片}:::core
    C -->|单分片| D[(通知队列)]:::store
    C -->|多分片| E[按用户取模]:::core
    E --> D
    D --> F[Tornado 消费]:::async
    F --> G([进入客户端队列]):::ok
```

源码位置：`zerver/tornado/django_api.py` 的 `send_event_on_commit`、`_send_event_dict_rollback_unsafe`，`zerver/tornado/sharding.py` 的 `get_realm_tornado_ports`、`get_user_id_tornado_port`、`notify_tornado_queue_name`。`send_event_on_commit` 只接受 `BaseEvent` 实例；事件模型在构造期就会拒绝未声明字段，所以“构造一个拼错字段的事件模型”在测试里会尽早失败。

源码：`zerver/tornado/django_api.py` 的 `_send_event_dict_rollback_unsafe`。下面这段是分片发布的核心逻辑，注释为讲解补充：

```python
def _send_event_dict_rollback_unsafe(
    realm: Realm,
    event: Mapping[str, Any],
    users: Iterable[int] | Iterable[Mapping[str, Any]],
) -> None:
    realm_ports = get_realm_tornado_ports(realm)
    if len(realm_ports) == 1:
        port_user_map = {realm_ports[0]: list(users)}
    else:
        port_user_map = defaultdict(list)
        for user in users:
            user_id = user if isinstance(user, int) else user["id"]
            port_user_map[get_user_id_tornado_port(realm_ports, user_id)].append(user)

    for port, port_users in port_user_map.items():
        queue_json_publish_rollback_unsafe(
            notify_tornado_queue_name(port),
            dict(event=event, users=port_users),
            partial(send_notification_http, port),
        )
```

**设计与实践**：核心设计是“提交后发布 + 按用户分片”。必须保持的不变量是：同一个用户的注册、事件发布、GET 重定向都落到同一个端口；否则队列找不到，客户端只能重建。迁移时保留“按用户稳定分片”的键，不要按请求随机分片；代价是要维护 shard 映射和端口列表。更简单的替代是单 Tornado 进程加单队列，在连接数不大时足够。最小契约是 `(realm_host, user_id) -> port` 的确定性映射和 `{event, users}` 的消息格式；边界测试可以让两个用户落在不同分片，断言各自只收到自己的队列事件，并验证错误分片的 GET 被重定向。

#### 组件：事件队列

`ClientDescriptor` 是一台客户端队列的全部运行时状态：用户、realm、`EventQueue`、当前 handler、事件类型过滤、narrow、capabilities、超时、离线标志。`EventQueue` 只保存待投递事件、下一个事件 ID、已裁剪水位和虚拟事件。队列按 `queue_id` 存在模块级 `clients` 字典里，同时用 `user_clients` 和 `realm_clients_all_streams` 建索引；没有以 stream 为键的索引，流维度靠 action 给的用户列表和投递时的 narrow 过滤。

| 字段 | 作用 | 谁写 |
| --- | --- | --- |
| `queue_id` | UUID 形式的队列标识，也是 `clients` 的键 | `allocate_client_descriptor` |
| `last_event_id` | 客户端已确认的水位 | 客户端持有，随 GET 传入 |
| `newest_pruned_id` | 服务端已裁剪到的事件 ID | `EventQueue.prune` |
| `next_event_id` | 每队列单调递增的事件计数器 | `EventQueue.push` |
| `current_handler_id` | 当前挂起的长轮询 handler | `connect_handler` |
| `queue_timeout` | 空闲多久后回收 | 注册参数与默认值 |
| `virtual_events` | 可合并的 flags 事件 | `EventQueue.push`、`contents` |

```mermaid
classDiagram
    accTitle: 事件队列的关键类型
    class ClientDescriptor {
        +int user_profile_id
        +int realm_id
        +EventQueue event_queue
        +int queue_timeout
        +bool offline
        +add_event(event)
        +accepts_event(event) bool
    }
    class EventQueue {
        +queue
        +int next_event_id
        +int newest_pruned_id
        +virtual_events
        +push(event)
        +prune(through_id)
        +contents() list
    }
    class BaseEvent {
        +str type
    }
    class InternalMessageEvent {
        +int message
        +message_dict
        +presence_idle_user_ids
    }
    ClientDescriptor *-- EventQueue : 持有
    BaseEvent <|-- InternalMessageEvent
```

源码位置：`zerver/tornado/event_queue.py` 的 `ClientDescriptor`、`EventQueue`、`allocate_client_descriptor`、`access_client_descriptor`。组合关系来自 `ClientDescriptor.__init__` 里的 `self.event_queue = event_queue`；继承关系来自 `InternalMessageEvent(BaseEvent)`。`BaseEventModel` 的 `extra="forbid"` 由 Pydantic 在构造期保证；`queue_id` 的归属和 `last_event_id` 的连续性则只能靠运行时检查。Tornado 消费通知时，`process_notification` 按事件类型分发，消息事件在 `process_message_event` 中按用户 flags 与 narrow 过滤，再 `add_event`；`get_wrapped_process_notification` 对单条异常调用 `retry_event`，最多 3 次后记录日志。队列在退出时 dump 到 JSON，启动时 load，并发送 `restart` 与 `web_reload_client` 让客户端重建；GC 每 60 秒扫描一次。

源码：`zerver/tornado/event_queue.py` 的 `EventQueue.push`。下面这段解释事件 ID 和虚拟事件压缩；注释已翻译，并补了一条 BUG 说明：

```python
def push(self, orig_event: Mapping[str, Any]) -> None:
    # 浅拷贝后再写 id，允许调用方把同一个事件对象发给多个队列。
    event = dict(orig_event)
    event["id"] = self.next_event_id
    self.next_event_id += 1

    full_event_type = compute_full_event_type(event)
    if full_event_type.startswith("flags/") and not full_event_type.startswith(
        "flags/remove/read"
    ):
        # 把连续的 flags/add/read 合并成一个虚拟事件，减少滚动时产生的小事件。
        # 源码自带 BUG 注释：这个压缩在 mark-as-unread 场景不保序，因为
        # 它没有保留“标记已读”和“标记未读”的先后关系。
        if full_event_type not in self.virtual_events:
            self.virtual_events[full_event_type] = copy.deepcopy(event)
            return

        virtual_event = self.virtual_events[full_event_type]
        virtual_event["id"] = event["id"]
        virtual_event["messages"] += event["messages"]
        if "timestamp" in event:
            virtual_event["timestamp"] = event["timestamp"]
    else:
        self.queue.append(event)
```

**设计与实践**：核心设计是“每客户端一个内存队列，事件 ID 单调递增，虚拟事件合并小事件”。必须保持的不变量是：==事件 ID 只在所属队列内单调，不能拿别的队列 ID 来确认==；虚拟事件在 `contents()` 时必须物化，否则确认水位会跳过它们。迁移时保留这个模型，但不要把“虚拟事件压缩”当成通用优化；它只在 flags 事件上成立，而且源码已经标出 mark-as-unread 的边界。更简单的替代是不压缩，直接用 FIFO 队列，代价是内存和响应体积更大。最小契约是 `push` 分配 ID、`prune` 只推进已确认的真实事件、`contents` 返回可投递的完整列表；边界测试可以混合 add/remove read 事件，断言顺序与客户端最终状态一致。

#### 组件：长轮询与前端消费

服务端的长轮询入口是 Tornado 的 `get_events`，核心是 `fetch_events`。它先校验 `queue_id` 的归属，再用 `last_event_id` 裁剪已确认事件，并要求水位恰好等于 `newest_pruned_id`；如果队列非空或 `dont_block` 为真，立即返回 `type=response`，否则把当前 handler 挂起，返回 `type=async`。挂起后由心跳定时器在 45 到 55 秒内注入一条 `heartbeat` 事件，避免 NAT 把长时间无活动的 HTTP 连接掐断。

| 场景 | 条件 | 行为 | 结果 |
| --- | --- | --- | --- |
| 新建队列 | `queue_id` 为空且 `dont_block=true` | `allocate_client_descriptor` | 返回 `queue_id`、`idle_queue_timeout_secs`、空事件 |
| 正常轮询 | 带 `queue_id` 与 `last_event_id` | 校验归属、裁剪、检查是否为空 | 有事件立即返回；无事件挂起 |
| 非阻塞轮询 | `dont_block=true` | 不挂起 | 没有事件也立即返回空列表 |
| 清理队列 | `DELETE /events` | 本地 `cleanup` 或跨分片发 `cleanup_queue` | handler 结束，队列 GC；跨分片可能先返回 200，源码 TODO 承认删除尚未完成的竞态 |
| 队列过期 | 已超过 `queue_timeout` | 拒绝访问 | 400 `BAD_EVENT_QUEUE_ID`，客户端重建 |

```mermaid
flowchart TD
    accTitle: 浏览器如何应用一批事件
    A[/事件批次/]:::entry --> B{事件类型}:::core
    B -->|消息| C[排序并合并回显]:::core
    B -->|更新| D[更新消息]:::core
    B -->|其余| E[统一分发]:::async
    C --> F([插入消息列表]):::ok
    D --> G([更新状态]):::ok
    E --> G
```

前端并不是简单地把每个事件立刻塞进 UI。`get_events_success` 先推进 `last_event_id`，如果初始快照还没加载完，就把整批事件缓存起来；否则先把 `message` 事件按 ID 排序、与本地回显合并、批量插入，再处理 `update_message`，最后处理删除、submessage 和 flags。这个顺序是为了避免“先删后插”“本地回显重复”等可见错误。

源码位置：`zerver/tornado/event_queue.py` 的 `fetch_events`、`ClientDescriptor.connect_handler`、`ClientDescriptor.add_event`，`web/src/server_events.js` 的 `get_events`、`get_events_success`，`web/src/server_events_dispatch.js` 的 `dispatch_normal_event`。下面这段是前端的分流逻辑，注释为讲解补充：

```javascript
// 大多数事件交给 dispatch_normal_event 的 default 分支；
// 这里只特判需要排序、回显合并和批量处理的消息类事件。
const dispatch_event = function dispatch_event(event) {
    switch (event.type) {
        case "message": {
            const msg = server_message_schema.parse(event.message);
            msg.flags = event.flags;
            if (event.local_message_id) {
                msg.local_id = event.local_message_id;
            }
            raw_messages.push(msg);
            break;
        }

        case "update_message":
            update_message_events.push(event);
            break;

        case "delete_message":
        case "submessage":
        case "update_message_flags":
            post_message_events.push(event);
            break;

        default:
            server_events_dispatch.dispatch_normal_event(event);
    }
};
```

**设计与实践**：核心设计是“同一队列同时只有一条在途长轮询；客户端单调推进水位；初始快照完成前只缓冲不应用”。必须保持的不变量是：==消息事件按 ID 排序后再插入，更新和删除在消息插入之后处理==，否则会出现顺序错误。迁移时保留单在途请求和水位单调；代价是要处理超时、退避和队列过期。更简单的替代是短轮询，牺牲实时性和请求量。最小契约是 `(queue_id, last_event_id)` 与 `events[].id`；边界测试可以模拟“响应丢失后重发同一水位”，断言客户端不丢事件，再模拟“跳过一批 ID”，断言服务端返回 400。

#### 设计与实践：实时事件子系统

各组件分工是：`send_event_on_commit` 负责提交后分片发布，`ClientDescriptor`/`EventQueue` 负责保存未确认事件和过滤条件，`fetch_events` 负责裁剪、挂起、心跳和返回，前端负责顺序应用和本地回显合并。它们共同保证“在线客户端尽快看到，断线客户端在队列存活期内能补齐，过期后能重建”。

设计理念是用客户端水位换取投递层不查库。可迁移的实践是“把确认水位放在客户端，把未确认事件留在服务端，直到下一次请求”。适用条件是客户端能保存水位、能幂等应用事件；代价是内存占用和队列过期后的全量重建。更简单的替代是 SSE 的 `Last-Event-ID` 加服务端重放缓冲，在单向上已经够用。最小实现要保留：每队列单调 ID、`last_event_id` 与 `newest_pruned_id` 的连续性检查、单 handler 约束、心跳与超时。边界测试用“响应丢失后重试同一水位”验证不丢，用“跳过水位”验证 400，用“空闲超过 queue_timeout”验证重建。

### 契约子系统

这个子系统负责“HTTP 参数和事件字典长什么样”。它不负责业务语义，但决定了错误在什么时候暴露：请求期、事件构造期，还是测试期。

#### 组件：typed_endpoint 与事件模型

`typed_endpoint` 在导入期解析 view 的 keyword-only 参数，为每个参数构造 Pydantic `TypeAdapter`；请求期用 `validate_python(value, strict=True)` 校验，失败映射成 400，缺失参数和别名冲突有独立错误。OpenAPI 文件不在请求路径上，`typed_endpoint` 甚至不导入 openapi 模块；一致性靠 `test_openapi` 在测试期把 `arguments_map` 与 `zulip.yaml` 的 parameters 做集合和类型比对。

事件侧是双轨：`BaseEventModel` 的 `extra="forbid"` 让未声明字段在构造期失败；`_event_to_dict` 用 `exclude_unset=True` 只序列化调用方真正设置的字段，避免把可选字段的 `null` 发给客户端；`make_checker` 在测试期再做一次 strict 校验，并用 `set(event.keys())` 锁死“哪种事件带哪些键”。`verify_action` 则把事件应用到旧状态，再与动作后重新拉取的状态比较，专门抓 `apply_events` 的竞态分支。

| 层 | 运行时 | 测试期 | 能保证 | 不能保证 |
| --- | --- | --- | --- | --- |
| 请求参数 | `typed_endpoint` 与 TypeAdapter | `test_openapi` 比对名称与类型 | 代码接受的参数和文档声明一致 | 文档描述、示例和语义正确 |
| 事件形状 | Pydantic 模型与 `extra=forbid` | `make_checker` strict 校验 | 字段类型、必填、未声明字段 | 字段之间的互斥语义 |
| 事件键集合 | 无 | `check_*` 的 `set(keys)` 断言 | legacy 与批量格式不会混用 | 未来新增分支的语义 |
| 状态应用 | 无 | `BaseAction.verify_action` | 事件应用到旧状态等于重新拉取 | 未覆盖的罕见事件 |

```mermaid
classDiagram
    accTitle: 事件模型的继承关系
    class BaseEvent {
        +str type
    }
    class DeleteMessageCoreEvent {
        +str message_type
    }
    class DeleteMessageEvent {
        +int message_id
        +message_ids
        +int stream_id
        +str topic
    }
    BaseEvent <|-- DeleteMessageCoreEvent
    DeleteMessageCoreEvent <|-- DeleteMessageEvent
```

源码位置：`zerver/lib/typed_endpoint.py` 的 `parse_view_func_signature`、`parse_value_for_parameter`，`zerver/lib/event_types.py` 的 `BaseEventModel`、`DeleteMessageEvent`，`zerver/lib/event_schema.py` 的 `make_checker`、`check_delete_message`，`zerver/tests/test_events.py` 的 `BaseAction.verify_action`，`zerver/tests/test_openapi.py` 的 `test_openapi_arguments`。类图中的继承由 `DeleteMessageEvent(DeleteMessageCoreEvent)` 直接保证；`message_id` 与 `message_ids` 的互斥不在类型里，由 `check_delete_message` 的键集合断言在测试期检查。

源码：`zerver/lib/event_types.py` 的 `DeleteMessageCoreEvent` 与 `DeleteMessageEvent`。模型只能表达“字段可选”，表达不了“二选一”，所以还要下半段的 checker。注释已翻译：

```python
class DeleteMessageCoreEvent(BaseEvent):
    type: Literal["delete_message"] = "delete_message"
    message_type: Literal["private", "stream"]


class DeleteMessageEvent(DeleteMessageCoreEvent):
    # TODO：修正类型，避免可选字段
    message_id: int | None = None
    message_ids: list[int] | None = None
    stream_id: int | None = None
    topic: str | None = None
```

源码：`zerver/lib/event_schema.py` 的 `check_delete_message`。`_check_delete_message` 由 `make_checker(DeleteMessageEvent)` 生成，见同文件 251 行；注释已翻译：

```python
def check_delete_message(
    var_name: str,
    event: dict[str, object],
    message_type: str,
    num_message_ids: int,
    is_legacy: bool,
) -> None:
    _check_delete_message(var_name, event)
    keys = {"id", "type", "message_type"}
    assert event["message_type"] == message_type

    if message_type == "stream":
        keys |= {"stream_id", "topic"}
    elif message_type == "private":
        pass
    else:
        raise AssertionError("unexpected message_type")

    if is_legacy:
        assert num_message_ids == 1
        keys.add("message_id")
    else:
        assert isinstance(event["message_ids"], list)
        assert num_message_ids == len(event["message_ids"])
        keys.add("message_ids")

    assert set(event.keys()) == keys
```

checker 的键集合断言补上了模型表达不了的互斥规则。`make_checker` 还会先删掉 `id` 再校验，因为 `id` 是事件队列加上的传输层字段，不属于事件模型。

**设计与实践**：核心设计是“运行时用类型，测试期用契约”。必须保持的不变量是：==新增事件字段必须同时出现在模型、checker 和 OpenAPI 文档里；旧客户端必须继续收到旧格式==。迁移时保留 `client_capabilities` 分支，不要直接把旧形状删掉；代价是兼容代码会留几年。更简单的替代是只写 OpenAPI 文档，不写 schema checker，在客户端很少时够用，但竞态分支很难测。最小契约是参数名与类型集合、事件键集合、`apply_events` 的状态等价；边界测试可以给 view 加一个未文档化参数，断言 `test_openapi` 失败；给事件加一个未声明字段，断言 Pydantic 构造失败；删掉 `apply_events` 的一个分支，断言 `verify_action` 的状态 diff。

#### 设计与实践：契约子系统

各组件分工是：`typed_endpoint` 守请求入口，Pydantic 守事件构造，`event_schema` 守测试形状，`verify_action` 守状态应用，`test_openapi` 守文档与代码的参数一致性。它们共同保证“代码不会悄悄接受未文档化参数，也不会悄悄发出未声明事件”。

设计理念是把兼容性成本放到测试期和显式能力位。可迁移的实践是“把文档一致性变成测试，而不是生成器”。适用条件是单仓库、测试能导入 URLconf；代价是测试期才发现不一致，文档描述仍可能错。更简单的替代是从类型直接生成 OpenAPI，但跨语言示例和语义说明仍要单独维护。最小实现要保留：参数名与类型、事件键集合、状态应用等价。边界测试就是上面三条“故意改错”的测试。

### 支撑子系统

这个子系统负责持久化、缓存、限流和异步队列。它不直接产生用户可见事件，但决定了写路径的延迟、失败后的恢复和系统在高并发下的行为。缓存策略可对照[缓存文档](https://zulip.readthedocs.io/en/latest/subsystems/caching.html)。

#### 组件：存储、缓存与限流

PostgreSQL 保存所有跨会话数据。`Recipient` 是一个**泛型外键**式的收件人：`type` 表示流或私信，`type_id` 指向 `Stream` 或 `DirectMessageGroup` 的 ID；`Message.recipient` 只外键到 `Recipient`，所以消息表不必为流消息和私信各建一套。这个设计让 `Message` 的外键很简单，代价是 `type_id` 在数据库层没有外键约束，正确性靠运行时解析。

```mermaid
erDiagram
    accTitle: 消息与收件人的核心表
    REALM ||--o{ USERPROFILE : contains
    REALM ||--o{ STREAM : owns
    STREAM ||--o| RECIPIENT : maps
    DIRECTMESSAGEGROUP ||--o| RECIPIENT : maps
    RECIPIENT ||--o{ MESSAGE : audience
    USERPROFILE ||--o{ MESSAGE : sends
    MESSAGE ||--o{ USERMESSAGE : delivers
    USERPROFILE ||--o{ USERMESSAGE : receives
    USERPROFILE ||--o{ SUBSCRIPTION : joins
    RECIPIENT ||--o{ SUBSCRIPTION : members
    REALM {
        int id PK
        string host
    }
    USERPROFILE {
        int id PK
        int realm_id FK
        string email
    }
    STREAM {
        int id PK
        int realm_id FK
        int recipient_id FK
    }
    DIRECTMESSAGEGROUP {
        int id PK
        int recipient_id FK
        string huddle_hash
    }
    RECIPIENT {
        int id PK
        int type
        int type_id
    }
    MESSAGE {
        int id PK
        int realm_id FK
        int sender_id FK
        int recipient_id FK
        string subject
    }
    USERMESSAGE {
        bigint id PK
        int user_profile_id FK
        int message_id FK
        int flags
    }
    SUBSCRIPTION {
        int id PK
        int user_profile_id FK
        int recipient_id FK
        bool active
    }
```

图中的 `STREAM` 与 `DIRECTMESSAGEGROUP` 到 `RECIPIENT` 是真实外键；`RECIPIENT.type_id` 到具体表的关联是逻辑关系，不是数据库外键。

源码：`zerver/models/recipients.py` 的 `Recipient`。`type_id` 是多态外键，数据库层没有指向 `Stream` 或 `DirectMessageGroup` 的约束：

```python
class Recipient(models.Model):
    id = models.AutoField(auto_created=True, primary_key=True, serialize=False)
    type_id = models.IntegerField(db_index=True)
    type = models.PositiveSmallIntegerField(db_index=True)
    STREAM = 2
    DIRECT_MESSAGE_GROUP = 3

    class Meta:
        unique_together = ("type", "type_id")
```

`UserMessage` 对 `(user_profile, message)` 唯一，`flags` 是位域；`is_private` 是 `Message.recipient.type` 的反规范化，目的是让“某人的私信列表”能走索引。

缓存写入不是“写完数据库顺手写 memcached”。`cache_set` 在事务中只把操作记录到线程本地缓冲，最外层提交后才 flush；回滚则丢弃整帧。这样缓存不会看到未提交的数据库状态，事务内后续读取还能读到自己的写。

```mermaid
flowchart TD
    accTitle: 缓存写入如何跟随事务
    A([cache_set]):::entry --> B{是否在事务中}:::core
    B -->|否| C[(memcached)]:::store
    B -->|是| D[写入线程缓冲]:::core
    D --> E{事务提交}:::core
    E -->|是| C
    E -->|否| F[丢弃缓冲]:::danger
```

源码位置：`zerver/models/recipients.py` 的 `Recipient`、`DirectMessageGroup`，`zerver/models/messages.py` 的 `Message`、`UserMessage`，`zerver/models/streams.py` 的 `Stream`、`Subscription`，`zerver/lib/cache.py` 的 `cache_set`、`cache_delete`，`zerver/lib/cache_invalidation_buffer.py` 的 `CacheInvalidationBuffer`。缓存键统一加 `KEY_PREFIX`；缓存写遇到 `MemcachedException` 只记录日志，读路径是否降级由调用方决定，本文未展开。数据库仍是权威。

源码：`zerver/lib/cache.py` 的 `cache_set`。下面这段是事务缓冲分支，注释已翻译：

```python
def cache_set(
    key: str,
    val: Any,
    cache_name: str | None = None,
    timeout: int | None = None,
    pickled_tupled: bool = True,
) -> None:
    final_key = KEY_PREFIX + key
    validate_cache_key(final_key)
    if pickled_tupled:
        val = (val,)
    buffer = _get_buffer(cache_name)
    if buffer.in_transaction():
        # 推迟到提交时再写，回滚就不会碰 memcached；
        # 同一事务内的后续读取会拿到缓冲值，实现读己之写。
        buffer.record_set(key, val, timeout)
        return

    remote_cache_stats_start()
    cache_backend = get_cache_backend(cache_name)
    try:
        cache_backend.set(final_key, val, timeout=timeout)
    except MemcachedException:
        logger.exception("Error while storing to cache")
    remote_cache_stats_finish()
```

限流是另一个“必须原子”的边界。Zulip 用 Redis 上的 GCRA：每条规则存一个 TAT，所有规则在同一个 Lua 脚本里先算后写；任何一条超限就整体拒绝，且不推进任何 TAT。时钟默认取 Redis `TIME`，避免多台应用服务器之间的时钟漂移造成误判。

```mermaid
flowchart TD
    accTitle: GCRA 如何原子判断限流
    A([请求]):::entry --> B[读取 TAT]:::core
    B --> C[计算新 TAT]:::core
    C --> D{超过窗口}:::core
    D -->|是| E[拒绝且不写回]:::danger
    D -->|否| F[(写回 TAT)]:::store
    F --> G([放行]):::ok
```

源码位置：`zerver/lib/rate_limiter.py` 的 `RedisRateLimiterBackend.rate_limit_entity`，`zerver/lib/rate_limiter.lua` 的 GCRA 脚本。下面这段是“全有或全无”的关键分支，注释已翻译；代码是循环体节选，省略了函数头与规则循环开头：

```lua
local stored = redis.call('HGET', gcra_key, field)
-- 已存的 TAT 在过去时视为 now，表示桶已经排空。
local tat = math.max(stored and tonumber(stored) or now, now)
local new_tat = tat + emission_interval

-- 新 TAT 超过窗口视界时桶溢出，请求到达速度快于可持续排空速率。
if new_tat > now + window then
    limited = true
    local freedom = new_tat - window - now
    if freedom > secs_to_freedom then
        secs_to_freedom = freedom
    end
end

fields[i] = field
new_tats[i] = new_tat
local remaining = new_tat - now
if remaining > max_ttl then
    max_ttl = remaining
end
end

-- 全有或全无：任一规则触发就拒绝，且不更新任何 TAT。
-- 被限流的请求不会推进状态，避免“拒绝也计数”造成自我放大。
if limited then
    return {'1', string.format('%.17g', secs_to_freedom), '0', '0'}
end
```

Redis 故障在 `rate_limiter.py` 里没有 fail-open 分支；后端异常会向上抛出，而不是默默放行。这是一个安全优先的选择，但意味着限流存储也是可用性依赖。缓存写遇到 `MemcachedException` 只记日志；读路径没有统一的 catch，是否降级取决于调用方。缓存是可重建的派生状态，但不等于所有读都会自动绕过。

worker 的确认边界如下。读图目标是区分“处理成功才 ack”和“失败 nack 重投”：

```mermaid
flowchart TD
    accTitle: 队列消息何时确认
    A([消费消息]):::entry --> B[执行回调]:::core
    B --> C{成功}:::core
    C -->|是| D[ack]:::ok
    C -->|否| E[nack 重投]:::danger
```

源码：`zerver/lib/queue.py` 的 `start_json_consumer`。下面是循环体节选，注释已翻译：

```python
for method, properties, body in channel.consume(queue_name, inactivity_timeout=timeout):
    if body is not None:
        assert method is not None
        events.append(orjson.loads(body))
        max_processed = method.delivery_tag
    now = time.time()
    if len(events) >= batch_size or (timeout and now >= last_process + timeout):
        if events:
            assert max_processed is not None
            try:
                callback(events)
                # 回调成功才确认；批量确认到本批最后一个 delivery_tag。
                channel.basic_ack(max_processed, multiple=True)
            except BaseException:
                if channel.is_open:
                    # 回调失败：nack 让 RabbitMQ 重新投递。
                    channel.basic_nack(max_processed, multiple=True)
                raise
            events = []
```

Tornado 的 `notify_tornado` 消费者略有不同：它逐条捕获异常并调用 `retry_event`，最多 3 次后记录日志；普通 worker 则由 `start_json_consumer` 在回调成功后才 ack，失败则 nack。

**设计与实践**：核心设计是“持久、可丢、短期、队列四种状态分开；缓存写跟随事务；限流全有或全无”。必须保持的不变量是：==缓存不能早于数据库可见；限流拒绝不能消耗配额；worker 只在处理成功后 ack==。迁移时保留存储语义的分工，不要为了少一个服务把四种状态混到一个 Redis 实例；代价是运维组件更多。更简单的替代是短 TTL 加提交后删除缓存，在一致性要求不高时够用。最小契约是“事务内缓存只登记”“一次 Lua 调用返回放行或拒绝”“队列消息持久化且处理后才确认”；边界测试可以回滚一个 `cache_set` 断言 memcached 未变，用两个并发请求撞限流断言一个 429，用 worker 抛异常断言消息被 nack 重投。

#### 设计与实践：支撑子系统

各组件分工是：PostgreSQL 提供事实，memcached 提供可重建的读加速，缓存缓冲把缓存副作用对齐到提交，Redis 与 GCRA 提供短期原子限流，RabbitMQ 与 worker 承担跨进程异步。它们共同保证“同步请求只做必须同步的事，写失败时数据库仍是权威”。

设计理念是按失败语义拆存储，而不是按组件数量拆。可迁移的实践是“先定义失败语义，再选存储”。适用条件是系统同时有强一致写、可丢缓存、短期限流和异步任务；代价是组件多、部署复杂。更简单的替代是单数据库加应用内缓存，在单机和小流量下足够。最小实现要保留：缓存写入延迟到提交、限流脚本原子、队列消费成功后确认。边界测试就是上面三条，再加一条“RabbitMQ 发布失败后客户端重新注册能恢复”，验证系统不依赖单次事件必达。

## 核心运行链路

下面用三条时序追同一条消息：注册时如何对齐初始状态与队列，发送时如何写入并发布，长轮询如何确认水位与恢复过期队列。图里的返回箭头表示响应或异步回调，不表示 HTTP 状态码。

### 链路一：注册与初始追赶

`POST /register` 由 Django 处理。它先让 Tornado 建一个空队列，再读数据库和缓存拿初始快照，然后取建队列之后到达的事件，用 `apply_events` 合并到快照，最后把 `last_event_id` 设为最后一条事件的 ID。这样客户端拿到的状态和队列是“逻辑上同一时刻”的：快照之前的变更在状态里，快照之后的变更在事件里。

```mermaid
sequenceDiagram
    accTitle: 注册时如何把初始状态与队列对齐
    box 客户端
        participant B as 浏览器
    end
    box 同步应用
        participant D as Django
        participant P as PostgreSQL
    end
    box 实时服务
        participant T as Tornado
    end
    B->>D: POST 注册
    D->>T: 建队列 不阻塞
    T-->>D: queue_id 与超时
    D->>P: 读取初始状态
    P-->>D: 状态快照
    D->>T: 取期间事件
    T-->>D: 事件列表
    D->>D: 合并到快照
    D-->>B: 状态与水位
    B->>T: GET 事件
    alt 队列为空
        T-->>B: 挂起后心跳
    else 有新事件
        T-->>B: 事件批次
    end
```

源码位置：`zerver/lib/events.py` 的 `do_events_register`、`fetch_initial_state_data`、`apply_events`，`zerver/tornado/django_api.py` 的 `request_event_queue`、`get_user_events`，`zerver/tornado/event_queue.py` 的 `allocate_client_descriptor`。下面这段是注册链路关键顺序的节选，注释为讲解补充：

```python
result = request_event_queue(
    user_profile, user_client, apply_markdown, client_gravatar,
    slim_presence, idle_queue_timeout, event_types, all_public_streams,
    narrow=legacy_narrow,
    bulk_message_deletion=bulk_message_deletion,
    # 其余 client_capabilities 字段
)
queue_id = result.queue_id
ret = fetch_initial_state_data(
    user_profile, realm=realm, event_types=event_types_set,
    queue_id=queue_id,
    idle_queue_timeout_secs=result.idle_queue_timeout_secs,
    # 其余参数省略
)
events = get_user_events(user_profile, queue_id, -1)
apply_events(
    user_profile, state=ret, events=events,
    fetch_event_types=fetch_event_types,
    # 其余参数省略
)
ret["last_event_id"] = events[-1]["id"] if events else -1
```

注意 `request_event_queue` 传的是 `event_types`，不是 `fetch_event_types`。源码注释明确说，`event_types` 控制“未来哪些事件会发给这个队列”，`fetch_event_types` 只控制“初始状态里要哪些数据”。把两者混用，会导致客户端请求了某类初始状态、却收不到后续更新。

**失败与边界**：如果 Tornado 建队列失败，`do_events_register` 会报“Could not allocate event queue”，浏览器进不了事件循环；如果初始快照读取很慢，期间事件会堆在队列里，随后用 `apply_events` 合并。缓存读取不在图里，但 `fetch_initial_state_data` 也会读 memcached；图省略它是为了不超过参与者数量。

### 链路二：发送与提交

发送链路的核心是“事务内写消息和回执，提交后发布事件”。事件发布和 HTTP 响应没有严格先后：客户端可能在收到 200 之前就通过长轮询看到消息，也可能在之后才看到。

```mermaid
sequenceDiagram
    accTitle: 一条消息如何写入并变成事件
    box 客户端
        participant A as Alice
        participant B as Bob
    end
    box 同步应用
        participant D as Django
        participant P as PostgreSQL
    end
    box 异步
        participant Q as RabbitMQ
        participant T as Tornado
    end
    A->>D: POST 消息
    D->>D: 校验并构造
    D->>P: 开事务 写消息
    D->>P: 批量写回执
    alt 提交成功
        P-->>D: COMMIT
        D->>Q: 发布事件
        D-->>A: 200 消息 id
        Q-->>T: 投递通知
        T-->>B: 长轮询返回
    else 回滚
        P-->>D: ROLLBACK
        Note over D,Q: 回调丢弃 不发布
        D-->>A: 错误响应
    end
```

源码位置：`zerver/views/message_send.py` 的 `send_message_backend`，`zerver/actions/message_send.py` 的 `check_send_message`、`do_send_messages`，`zerver/tornado/django_api.py` 的 `send_event_on_commit`。下面这段是入口侧最关键的幂等与发送调用，注释为讲解补充：

```python
idempotent_request = get_or_create_idempotent_request(request, user_profile)
sent_message_result = check_send_message(
    sender,
    client,
    recipient_type_name,
    message_to,
    topic_name,
    message_content,
    forged=forged,
    forged_timestamp=time,
    forwarder_user_profile=user_profile,
    realm=realm,
    local_id=local_id,
    sender_queue_id=queue_id,
    widget_content=widget_content,
    read_by_sender=read_by_sender,
    idempotent_request=idempotent_request,
)
```

`Idempotency-Key` 必须是 UUID 形式；同一个键的并发请求会在数据库行锁上冲突，返回 409，让客户端稍后重试。校验在拿锁之前完成，避免渲染 Markdown 的耗时操作占着锁；4xx 错误会被写入幂等记录，防止客户端在“已经失败”后又用同一个键重试出一条消息。

**失败与边界**：事务回滚时，`send_event_on_commit` 注册的回调被丢弃，不会发布半条消息的事件。提交后 RabbitMQ 发布失败则不同：消息已经可见，事件可能没发出去；源码没有 outbox，发布层会重连后再发一次；仍失败就抛错。这是设计取舍，不是原子协议。客户端最终可以通过重新注册拿到全量状态，但在此之前可能看不到实时更新。

### 链路三：长轮询与恢复

长轮询的核心是“用客户端水位裁剪服务端队列”。服务端不会在发送响应时删除事件，而是等客户端下一次带着 `last_event_id` 来确认；这样响应丢失时还能重发。

```mermaid
sequenceDiagram
    accTitle: 长轮询如何确认水位并恢复过期队列
    participant B as 浏览器
    participant T as Tornado
    participant Q as RabbitMQ
    B->>T: GET 事件 带水位
    T->>T: 校验并裁剪
    alt 有新事件
        T-->>B: 事件批次
        B->>B: 推进水位
    else 队列为空
        T->>T: 挂起 45 到 55 秒
        Q-->>T: 新事件
        T-->>B: 事件批次
    else 队列已回收
        T-->>B: 400 队列过期
        B->>B: 重新注册
    end
```

源码位置：`zerver/tornado/event_queue.py` 的 `fetch_events`、`ClientDescriptor.connect_handler`、`EventQueue.prune`，`web/src/server_events.js` 的 `get_events` 错误分支。`zproject/tornado_urls.py` 把同一个 `events` 处理器同时挂在 `/api/v1/` 与 `/json/` 下；生产 nginx 把这两类路径转给 Tornado。下面这段是前端对过期与退避的处理，注释为讲解补充；代码是对象方法节选，省略了外层：

```javascript
error(xhr, error_type) {
    const retry_delay_secs = get_retry_backoff_seconds(xhr, get_events_failures);
    // 队列已经被 GC：增量续传不可能，只能立即重载并重新注册。
    if (xhr.status === 400 && xhr.responseJSON?.code === "BAD_EVENT_QUEUE_ID") {
        event_queue_expired = true;
        reload.initiate({immediate: true, save_compose: true});
        return;
    }

    if (error_type === "timeout") {
        // 空长轮询超时是常态，不累加失败次数。
        get_events_failures = 0;
    } else {
        get_events_failures += 1;
    }

    if (get_events_failures >= 8) {
        popup_banners.open_connection_error_popup_banner({
            caller: "server_events",
            retry_delay_secs,
        });
    }

    get_events_timeout = setTimeout(get_events, retry_delay_secs * 1000);
}
```

**失败与边界**：`last_event_id` 早于 `newest_pruned_id` 会返回“事件已经被裁剪”，水位跳跃会返回“事件不在这个队列”。两种 400 都不是可恢复的增量错误，客户端只能重新注册。成功返回后，前端立刻发下一条长轮询；同一队列同时只允许一条在途请求，旧请求会先被 abort。

### 队列生命周期

先把三条链路的交接点摊开：谁同步等待、谁异步回调、状态提交点在哪里、失败后谁负责。

| 交接点 | 同步或异步 | 关键数据 | 状态提交点 | 失败责任方 |
| --- | --- | --- | --- | --- |
| 注册建队列 | Django 到 Tornado 的同步内部 HTTP | `queue_id`、能力位、narrow | Tornado 分配队列 | Django 返回注册错误，浏览器重试 |
| 发送写库 | Django 到 PostgreSQL 的同步事务 | `Message`、`UserMessage`、`users` | 数据库 COMMIT | 数据库回滚，调用方收到错误 |
| 提交后发布 | 提交后的异步交接 | `event`、`users` | `transaction.on_commit` 执行 | 发布层记录或抛错，客户端重新注册 |
| 队列消费 | RabbitMQ 到 Tornado 的异步消费 | `{event, users}` | `add_event` 分配事件 ID | 单条异常重试，超过上限记录日志 |
| 长轮询返回 | Tornado 到浏览器的同步响应 | 事件批次、最后 ID | 客户端下次确认水位 | 客户端过期重建或退避重试 |

这张状态图把服务端视角的队列状态和客户端确认动作放在一起。读图目标是分清“队列还在但没事件”“队列有事件但客户端没确认”“队列已被回收”这三种情况。

```mermaid
stateDiagram-v2
    accTitle: 客户端事件队列的生命周期
    [*] --> 未分配
    未分配 --> 空闲: 注册
    空闲 --> 挂起: 空轮询
    挂起 --> 待确认: 事件或心跳
    空闲 --> 待确认: 事件到达
    待确认 --> 空闲: 确认裁剪
    空闲 --> 离线: 长队列空闲
    离线 --> 空闲: 重新轮询
    空闲 --> 已回收: 默认到期
    待确认 --> 已回收: 超过超时
    离线 --> 已回收: 超过超时
    已回收 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未分配 | 还没有 `queue_id` | `POST /register` 触发建队列；没有事件可读 | 完成注册，拿到 `queue_id` 与初始水位 |
| 空闲 | 队列为空，当前没有 handler | 可以接受新的长轮询；事件到达时直接入队 | 发 `GET /events`，或等待客户端下一次轮询 |
| 挂起 | 空轮询且 `dont_block=false` | 同一队列最多一个 handler；45 到 55 秒后注入心跳 | 收到事件或心跳后返回响应 |
| 待确认 | 事件已经发出但客户端尚未确认 | 事件仍在内存队列；`last_event_id` 尚未推进 | 下一次 GET 带新水位，触发 `prune` |
| 离线 | 长队列空闲超过 600 秒 | 默认 600 秒队列会直接回收；更长队列先标记离线并触发通知钩子 | 客户端重新轮询可回到空闲 |
| 已回收 | 空闲达到 `queue_timeout` | 再访问返回 `BAD_EVENT_QUEUE_ID`；事件不再保留 | 重新注册，拉全量状态 |

`queue_timeout` 默认是 600 秒，移动客户端可以请求 12 小时，最大 7 天；离线阈值固定为 600 秒。源码的 `gc_event_queues` 先判断 `expired`，再判断 `should_mark_offline`，所以默认 600 秒的队列在 600 秒时直接删除，只有更长的队列才会先进入离线状态。这个分支顺序决定了 `missedmessage_hook` 的触发时机，也决定了客户端看到的是“队列还在但离线”还是“队列已过期”。

::warning[队列是内存态，GC 之后只能全量重建；不要把长轮询队列当持久消息队列]

### 设计与实践：核心运行链路

三条链路的共同点是“状态提交点清晰”：注册的提交点是 `last_event_id` 写入响应；发送的提交点是数据库 COMMIT；长轮询的提交点是客户端下一次确认水位。必须保持的不变量是：==初始快照与事件队列逻辑对齐、事件只在提交后发布、未确认事件不删除==。任一被破坏，都会出现重复、丢事件或客户端状态错位。

可迁移的实践是“把跨进程链路的每个交接点写成一个可验证的契约”：注册返回 `queue_id` 与水位，发送返回消息 ID，长轮询返回事件 ID 列表。适用条件是客户端能保存水位；代价是要处理过期和重建。更简单的替代是用数据库轮询加更新时间戳，在实时性要求低时够用。最小实现要保留：注册先建队列再取快照、发送先提交再发布、轮询先确认再裁剪。边界测试用“注册期间发消息”验证事件被合并到快照，用“响应丢失后重试”验证事件不丢，用“队列过期”验证客户端重建。

## 关键机制与设计取舍

下面四个机制是本文最值得迁移的部分。每个机制都先给一张图，再给核心代码和边界说明；源码事实与设计推断会分开写。

### 机制：提交后事件

这个机制回答“为什么事件不会在事务回滚后出现，以及它为什么仍可能丢”。

```mermaid
flowchart TD
    accTitle: 提交后事件的成功与失败边界
    A([写库]):::entry --> B[登记 on_commit]:::core
    B --> C{提交成功}:::core
    C -->|否| X[回调丢弃]:::danger
    C -->|是| D[[发布到 broker]]:::async
    D --> E{发布成功}:::core
    E -->|否| F[无 outbox 事件可能丢失]:::warn
    E -->|是| G([Tornado 收到]):::ok
```

`send_event_on_commit` 只做两件事：把事件模型转成字典，把发布动作挂到 `transaction.on_commit`。字典在事务内生成，所以它能引用刚分配的 `message.id` 和刚算好的 per-user flags；发布在提交后执行，所以回滚不会发事件。生产路径的 JSON 序列化在 `json_publish` 里完成；测试路径会先做一次 `orjson` 往返，提前暴露不可序列化的字段。

```python
def send_event_on_commit(
    realm: Realm,
    event: BaseEvent,
    users: Iterable[int] | Iterable[Mapping[str, Any]],
) -> None:
    event_dict = _event_to_dict(event)
    if not settings.USING_RABBITMQ:
        # 在测试中，像经 RabbitMQ 一样对事件做一次 JSON 往返。
        # zerver.lib.queue 也会强制这一点，但事件是在 on_commit 之后
        # 才发送的，出问题时很难追踪是哪个事件——所以这里也立即检查。
        try:
            event_dict = orjson.loads(orjson.dumps(event_dict))
        except TypeError:
            print(event_dict)
            raise
    transaction.on_commit(
        lambda: _send_event_dict_rollback_unsafe(realm, event_dict, users)
    )
```

源码位置：`zerver/tornado/django_api.py` 的 `send_event_on_commit`。注释为原文英译。

**取舍**：`on_commit` 解决的是“回滚不发”，不是“发布一定成功”。如果 RabbitMQ 在提交后不可用，`queue_json_publish_rollback_unsafe` 的发布层会重连后再发一次，仍失败就抛错；消息已经提交，事件没有 outbox 可补。这是源码事实，也是本文认为最重要的边界：==提交后发布是“尽力而为”，不是端到端事务==。设计推断是：Zulip 接受这个窗口，因为客户端可以通过重新注册恢复全量状态；如果你的系统不能接受，应该加 outbox 表或事务性消息，而不是把 `on_commit` 当成可靠队列。

::warning[on_commit 只保证时机，不保证 broker 可达；需要强投递时加 outbox]

### 机制：队列水位与长轮询

这个机制回答“为什么事件 ID 是每队列计数器，以及客户端如何在不丢事件的情况下确认”。

```mermaid
sequenceDiagram
    accTitle: 确认水位如何推动服务端裁剪
    participant C as 客户端
    participant T as Tornado
    participant Q as 事件队列
    C->>T: GET 事件 带水位
    T->>Q: 校验并裁剪
    alt 水位连续
        Q-->>T: 裁剪到水位
        T-->>C: 未确认事件
        C->>C: 推进水位
    else 水位跳跃
        Q-->>T: 发现缺口
        T-->>C: 400 重新注册
    end
```

`fetch_events` 先 `prune(last_event_id)`，再要求 `newest_pruned_id == last_event_id`。第一条错误覆盖“确认点早于已裁剪点”，第二条覆盖“确认点不在这个队列的序列上”。这样服务端不会静默跳过缺口，也不会因为客户端重复确认而重复保留已确认事件。

```python
if queue_id is None:
    if dont_block:
        client = allocate_client_descriptor(new_queue_data)
        queue_id = client.event_queue.id
    else:
        raise JsonableError(_("Missing 'queue_id' argument"))
else:
    if last_event_id is None:
        raise JsonableError(_("Missing 'last_event_id' argument"))
    client = access_client_descriptor(user_profile_id, queue_id)
    if (
        client.event_queue.newest_pruned_id is not None
        and last_event_id < client.event_queue.newest_pruned_id
    ):
        raise JsonableError(
            _("An event newer than {event_id} has already been pruned!").format(
                event_id=last_event_id,
            )
        )

    client.event_queue.prune(last_event_id)
    if (
        client.event_queue.newest_pruned_id is not None
        and last_event_id != client.event_queue.newest_pruned_id
    ):
        raise JsonableError(
            _("Event {event_id} was not in this queue").format(
                event_id=last_event_id,
            )
        )
```

源码位置：`zerver/tornado/event_queue.py` 的 `fetch_events`。代码为 812 到 841 行的节选，省略了 `finish_current_handler` 与响应组装。

**取舍**：这套协议的服务端语义是“未确认事件保留，确认后裁剪”。如果响应在网络上丢失，客户端带旧水位重试，服务端会重发；如果客户端处理完但还没推进水位就崩溃，重启后也可能重放。所以端到端不是免费的 exactly-once，而是“至少一次投递 + 客户端幂等应用 + 水位确认”。文档用 exactly-once 描述目标，但代码里真正保证的是队列内不静默丢事件。设计推断是：Zulip 的客户端把消息事件按 `message.id` 去重、把状态事件做成可重放，才让这个窗口在用户体验上不可见。

::warning[水位是每队列计数器；不要跨队列复用 last_event_id]

### 机制：单事务消息扇出

这个机制回答“为什么消息和每个收件人的回执必须一起提交，以及收件人解析为什么不在同一个事务里”。

```mermaid
flowchart TD
    accTitle: 消息与回执如何共享一个提交点
    A([开始事务]):::entry --> B[写 Message]:::core
    B --> C[[批量写 UserMessage]]:::core
    C --> D[登记消息事件]:::core
    D --> E{提交}:::core
    E -->|失败| X[全部回滚]:::danger
    E -->|成功| F([事件进入 broker]):::ok
```

`do_send_messages` 用 `@transaction.atomic(savepoint=False)` 包住消息、回执和事件登记。`Message.objects.bulk_create` 先拿数据库分配的 ID，`create_user_messages` 再按每个收件人算 flags，`bulk_insert_ums` 用一条 SQL 批量插入，最后 `send_event_on_commit` 登记事件。任何一步抛异常，事务回滚，回执不会留下半条。

```python
@transaction.atomic(savepoint=False)
def do_send_messages(
    send_message_requests_maybe_none: Sequence[SendMessageRequest | None],
    *,
    mark_as_read: Sequence[int] = [],
) -> list[SentMessageResult]:
    # 过滤掉没有通过 internal_prep_message 正确构造的请求
    send_message_requests = [
        send_request
        for send_request in send_message_requests_maybe_none
        if send_request is not None
    ]

    user_message_flags: dict[int, dict[int, list[str]]] = defaultdict(dict)
    Message.objects.bulk_create(
        send_request.message for send_request in send_message_requests
    )

    # ... 附件、回执、通知集合与事件载荷的计算

    bulk_insert_ums(ums)
    # ... 事件构造
    send_event_on_commit(send_request.realm, event, users)
    return sent_message_results
```

源码位置：`zerver/actions/message_send.py` 的 `do_send_messages`，为 1210 到 1590 行的节选，注释已翻译，省略了附件认领、通知集合和 bot 分支。

**取舍**：源码事实是，收件人解析在 `check_message` 阶段完成，流消息的 `Recipient` 是内存对象，私信的 `DirectMessageGroup` 可能更早创建。这意味着“消息与回执”是一个事务，但“收件人元数据”不一定在同一个事务。设计推断是，Zulip 刻意把可失败的校验放在前面，把不可逆的写放在后面；把收件人解析也塞进事务，会让 Markdown 渲染、权限查询和网络调用占着数据库连接。代价是如果收件人元数据创建成功、消息写入失败，会留下一个未被使用的会话记录；这是可接受的，因为会话记录可复用，不会产生半条消息。

::warning[不要把收件人解析和消息写入强行合成一个事务；先分清哪些是元数据，哪些是半条消息]

### 机制：双轨契约

这个机制回答“为什么 OpenAPI 不在请求路径上，却仍能约束代码”。

```mermaid
flowchart TD
    accTitle: 请求契约与文档契约如何互相约束
    A([view 签名]):::entry --> B[参数校验]:::core
    B --> C{合法}:::core
    C -->|否| D[400 错误]:::danger
    C -->|是| E[业务逻辑]:::core
    F[(OpenAPI)]:::store -.-> G[契约测试]:::warn
    G -.-> B
```

`typed_endpoint` 在导入期把 view 的 keyword-only 参数解析成 `FuncParam`，为每个参数建 Pydantic `TypeAdapter`；请求期用 strict 模式校验。OpenAPI 文件在请求路径上完全不参与，`test_openapi` 才把 `arguments_map` 与 `zulip.yaml` 的参数名和类型做比对。事件侧同理：Pydantic 模型保证构造期形状，`make_checker` 和 `verify_action` 在测试期保证键集合和状态应用。

```python
def parse_value_for_parameter(parameter: FuncParam[T], value: object) -> T:
    try:
        return parameter.type_adapter.validate_python(value, strict=True)
    except ValidationError as exc:
        # 只把第一条错误返回给客户端，避免泄露内部结构。
        error = exc.errors()[0]
        error_template = ERROR_TEMPLATES.get(error["type"])
        var_name = parameter.request_var_name + "".join(
            f"[{json.dumps(loc)}]" for loc in error["loc"]
        )
        context = {"var_name": var_name, **error.get("ctx", {})}

        if error["type"] in ("unexpected_keyword_argument", "extra_forbidden"):
            context["argument"] = error["loc"][-1]
        elif error["type"] == "missing":
            context["msg"] = error["msg"]
            error_template = _("{var_name} field is missing: {msg}")

        assert error_template is not None, MISSING_ERROR_TEMPLATE.format(
            error_type=error["type"],
            url=error.get("url", "(documentation unavailable)"),
            error=json.dumps(error, indent=4),
        )
        raise ApiParamValidationError(error_template.format(**context), error["type"])
```

源码位置：`zerver/lib/typed_endpoint.py` 的 `parse_value_for_parameter`，为 347 到 392 行的节选；注释为讲解补充。

**取舍**：源码事实是，这套设计把“运行时正确”和“文档正确”分开：运行时只依赖 Python 类型，测试期才依赖 OpenAPI。好处是请求路径没有 YAML 解析成本；坏处是文档描述、示例和语义无法被机器完全验证，新增参数如果忘了写文档，只有测试会失败。事件侧用 `extra="forbid"` 和键集合断言补足 Pydantic 表达不了的互斥规则，但 `apply_events` 的罕见竞态仍要靠 `verify_action` 覆盖。设计推断是：Zulip 认为“测试期失败”比“运行时读文档”更便宜，也更适合一个多客户端、长兼容期的项目。

::principle[让运行时只依赖类型，让文档一致性在测试期失败]

### 设计与实践：四个机制

四个机制共同回答了“可靠”从哪里来：事务保证提交边界，水位保证确认边界，批量 SQL 保证扇出性能，双轨契约保证演进边界。它们不是四个独立技巧，而是一条链上的四个交接点。

可迁移的实践是“先写清楚每个交接点的失败语义，再决定用事务、outbox、水位还是测试”。适用条件是系统有跨进程事件和长期兼容需求；代价是要维护更多状态和测试。更简单的替代是单进程、单数据库、短轮询，在规模小时足够。最小实现要保留：提交后发布、每队列单调 ID、未确认事件保留、事件键集合测试。边界测试按顺序做：回滚不发事件、响应丢失不丢事件、跳过水位返回 400、worker 异常后重投。

## 实践建议与设计启示

这一节把前面的机制落到“怎么接、怎么部署、怎么选、怎么排障、怎么迁移”。部署细节以官方文档为准；本 checkout 未包含 `puppet/`，所以 nginx 与 Supervisor 的逐行配置材料未说明。

### 最小接入：从仓库到第一条事件

```mermaid
flowchart TD
    accTitle: 从仓库到第一条事件
    A([克隆仓库]):::entry --> B[provision]:::core
    B --> C[run-dev]:::core
    C --> D[注册事件队列]:::core
    D --> E([长轮询事件]):::ok
```

本地开发的最短路径是：

```bash
# 1. 取仓库
git clone https://github.com/zulip/zulip.git
cd zulip
# 2. 安装依赖并初始化开发数据库
./tools/provision
# 3. 启动代理、Django、Tornado 与 webpack
./tools/run-dev
# 默认入口是 http://localhost:9991/
```

`provision` 安装依赖并初始化开发数据库；`run-dev` 启动代理、Django、Tornado 和 webpack。默认从 `http://localhost:9991/` 进入，Django 在 `9992`，Tornado 在 `9993`。第一次运行会比较慢；如果 `run-dev` 报错，官方建议先重新执行 `provision`。

注册队列和长轮询的最小客户端如下。它基于官方 API 契约，只用标准 HTTP，不依赖仓库内部代码；注释为讲解补充：

```python
import json, os, requests

BASE = os.environ.get("ZULIP_BASE_URL", "http://localhost:9991")
AUTH = (os.environ["ZULIP_EMAIL"], os.environ["ZULIP_API_KEY"])

# 只取 realm 初始状态，避免第一次注册拉回整棵数据树。
resp = requests.post(
    f"{BASE}/api/v1/register",
    auth=AUTH,
    data={
        "event_types": json.dumps(["message", "heartbeat"]),
        "fetch_event_types": json.dumps(["realm"]),
    },
    timeout=30,
)
resp.raise_for_status()
data = resp.json()
queue_id = data["queue_id"]
last_event_id = data["last_event_id"]
timeout = data.get("event_queue_longpoll_timeout_seconds", 90)
```

注册之后进入长轮询。续接上面的变量，注释为讲解补充：

```python
while True:
    resp = requests.get(
        f"{BASE}/api/v1/events",
        auth=AUTH,
        params={
            "queue_id": queue_id,
            "last_event_id": last_event_id,
            "dont_block": "false",
        },
        timeout=timeout,
    )
    if resp.status_code == 400:
        # 队列过期或水位不连续：重新注册，重新拉初始状态。
        break
    resp.raise_for_status()
    for event in resp.json()["events"]:
        last_event_id = max(last_event_id, event["id"])
        if event["type"] == "message":
            print(event["message"]["id"], event["message"]["content"])
```

`event_queue_longpoll_timeout_seconds` 来自注册响应，当前源码默认 90 秒，大于 45 到 55 秒的心跳。不要硬编码更小的超时，否则会在心跳之前主动断开。API 文档写心跳“约每分钟”，源码实际是 45 到 55 秒；以服务端下发的超时为准。

如果要在自己的项目里复刻队列语义，最小骨架可以是这样。它是简化示意，不是 Zulip 源码；省略了 handler、虚拟事件、持久化和分片，不能直接用于生产：

```python
from collections import deque

class EventQueue:
    def __init__(self, queue_id: str) -> None:
        self.queue_id = queue_id
        self.events = deque()
        self.next_event_id = 0
        self.newest_pruned_id = -1

    def push(self, event: dict) -> dict:
        event = dict(event, id=self.next_event_id)
        self.next_event_id += 1
        self.events.append(event)
        return event

    def prune(self, through_id: int) -> None:
        while self.events and self.events[0]["id"] <= through_id:
            self.newest_pruned_id = self.events.popleft()["id"]

    def fetch(self, last_event_id: int) -> list[dict]:
        if last_event_id < self.newest_pruned_id:
            raise ValueError("queue gap")
        self.prune(last_event_id)
        if last_event_id != self.newest_pruned_id:
            raise ValueError("unknown watermark")
        return list(self.events)
```

这个骨架保留了最重要的不变量：事件 ID 每队列单调、确认只裁剪已确认部分、跳过水位直接报错。它不处理“多个客户端共享一个队列”“事件压缩”“Tornado 重启恢复”等真实复杂度；这些正是 Zulip 用约 2000 行 Tornado 代码换来的部分。

::success[可验证结果：注册返回 queue_id 与 last_event_id；GET 事件能收到 message 或 heartbeat；发送后另一个客户端在一个长轮询周期内看到消息]

### 部署边界

生产部署的进程与状态边界如下。读图目标是分清“谁连谁、谁不能查谁”。

```mermaid
flowchart TD
    accTitle: 生产部署的进程与状态边界
    subgraph Edge[边缘]
        N[nginx]:::core
    end
    subgraph Sync[同步]
        D[Django uWSGI]:::core
    end
    subgraph Realtime[实时]
        T[Tornado]:::async
    end
    subgraph Async[异步]
        Q[(RabbitMQ)]:::store
        W[[Worker]]:::async
    end
    subgraph State[状态]
        P[(PostgreSQL)]:::store
        M[(memcached)]:::store
        R[(Redis)]:::store
    end
    N -->|其他路径| D
    N -->|事件路径| T
    D -->|内部调用| T
    D -->|SQL| P
    D -->|缓存| M
    D -->|限流| R
    D -->|AMQP| Q
    Q -->|AMQP| T
    Q -->|AMQP| W
    W -->|SQL| P
```

图中最值得保留的边界是：Tornado 不连 PostgreSQL 和 memcached；Django 不直接持有长轮询连接；worker 不直接接收浏览器请求。合并任何一条边都会改变失败行为：Tornado 查库会阻塞所有长连接，Django 持长轮询会占满 uWSGI worker，worker 接浏览器会把慢任务暴露给用户。

滚动升级时，`scripts/restart-server` 先逐个重启 worker，再重启 Django 和 Tornado。源码注释给出的原因是：旧 worker 能处理旧格式事件，但未必能理解新 Django 进程入队的新格式；先重启消费者，可以避免“新生产者写入、旧消费者解析失败”的窗口。这是一个可以迁移的部署原则：==协议升级时先让消费者追上，再让生产者启用新格式==。

::principle[协议变更的部署顺序：先消费者，后生产者；先兼容读，后启用写]

### 选型

```mermaid
flowchart TD
    accTitle: 实时同步方案如何选
    A([实时同步需求]):::entry --> B{多语言旧客户端}:::core
    B -->|强兼容| C[HTTP 长轮询]:::ok
    B -->|单栈| D{需要双向}:::core
    D -->|是| E[WebSocket]:::ok
    D -->|否| F[SSE]:::ok
```

| 条件 | 推荐方案 | 代价 | 适用边界 |
| --- | --- | --- | --- |
| 多语言客户端、旧客户端、HTTP 代理复杂 | 长轮询 | 每客户端一条长连接，需要心跳与队列 GC | 兼容性优先，实时性要求“秒级” |
| 单栈浏览器、需要双向低延迟 | WebSocket | 连接管理、代理、鉴权、重连都要自己做 | 交互频繁，客户端可控 |
| 只需要服务器到客户端单向推送 | SSE | 浏览器连接数有限，断线重连语义简单 | 通知、日志、进度流 |
| 已有消息队列和事件协议 | 复用现有 broker 加客户端水位 | 需要自己实现确认与重放 | 多服务、多语言 |

Zulip 选长轮询的理由很明确：它要在各种网络环境、旧客户端和 API bot 上工作，而 WebSocket 的兼容性问题虽然减少但仍非零。代价是每个客户端常驻一条 HTTP 连接，需要 45 到 55 秒的心跳和 10 分钟级的队列 GC。如果你的客户端完全可控、只需要浏览器，WebSocket 或 SSE 会更简单；如果你需要跨语言、跨代理、跨版本，长轮询的“笨办法”反而更稳。

### 排障

```mermaid
flowchart TD
    accTitle: 收不到新消息的排查路径
    A([收不到新消息]):::entry --> B{接口返回 400}:::core
    B -->|是| C[队列过期 重注册]:::warn
    B -->|否| D{长轮询超时}:::core
    D -->|是| E[检查心跳与代理]:::warn
    D -->|否| F{RabbitMQ 积压}:::core
    F -->|是| G[检查消费者与分片]:::danger
    F -->|否| H[检查事件过滤与前端]:::warn
```

| 可观察症状 | 可能层 | 下一步检查 | 证据 |
| --- | --- | --- | --- |
| `GET /events` 返回 400 `BAD_EVENT_QUEUE_ID` | Tornado 队列 | 客户端是否长时间离线；`queue_timeout` 是否太短 | `fetch_events` 的 `access_client_descriptor` 与 GC |
| 长轮询总是超时，没有 heartbeat | 代理或心跳 | 代理是否在 60 秒内掐断；客户端超时是否小于服务端下发值 | `connect_handler` 的 45 到 55 秒定时器 |
| 事件在 RabbitMQ 积压 | 消费或分片 | `supervisorctl status` 看 Tornado 与 worker；队列名是否与端口匹配 | `notify_tornado_queue_name`、`scripts/restart-server` |
| 只有部分用户收不到 | 收件人列表或 narrow | 检查 action 传入的 users、`event_types`、narrow 与 guest 过滤 | `process_message_event`、`accepts_event` |
| 前端收到事件但 UI 不变 | 前端 dispatch | 事件类型是否在 `dispatch_normal_event` 有分支；是否被初始加载缓冲 | `server_events.js`、`server_events_dispatch.js` |
| 发送成功但另一客户端没看到 | 事件发布或投递 | broker 是否可用；Tornado 是否在消费；是否被分片到别的端口 | `send_event_on_commit`、`TornadoQueueClient` |

排障时先分清“消息是否已经提交”和“事件是否已经发布”。如果数据库有消息、另一个客户端重新注册后能看到，但实时没收到，问题在事件发布或投递；如果重新注册也看不到，问题在写入或权限。这个二分法比盯着 Tornado 日志更快。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| Django 事务与 RabbitMQ 没有 XA | 事件在提交后发布 | 如果要求强投递，加 outbox 或事务性消息，不要只依赖 `on_commit` | 提交后杀掉 broker，断言消息仍在、事件可补发 |
| 每客户端内存队列，10 分钟 GC | 客户端持水位，服务端留未确认事件 | 用 SSE/WebSocket 时仍要保留单调 ID 与确认；可用持久化重放日志替代内存队列 | 响应丢失后重试同一水位，断言不丢不重 |
| 写路径预计算 per-user flags | 投递层不做权限查询 | 新场景可在写路径发“事件+用户集合”，但不要把权限判断下推到投递层 | 取消订阅后被提及，断言不会收到流事件 |
| 缓存写延迟到事务提交 | 缓存副作用与数据库提交对齐 | 用 Redis 时可用 TTL 加删除，但仍要避免提交前写缓存 | 回滚后断言缓存未变 |
| OpenAPI 只在测试期比对 | 运行时类型 + 测试期契约 | 多客户端时生成 JSON Schema，但仍要保留手工语义测试 | 加未文档化参数，断言测试失败 |
| 旧客户端靠 `client_capabilities` | 新格式默认关闭，旧格式继续发 | 能力普及后再设为必选；不要在同一个版本直接删旧字段 | 用旧 capability 注册，断言收到旧格式 |

### 已知限制

- **没有 outbox**：`on_commit` 只保证提交后尝试发布；RabbitMQ 发布失败时事件可能丢失。源码没有跨数据库与 broker 的原子协议，客户端靠重新注册恢复。材料未说明生产环境是否有额外的补偿任务；本文未核到。
- **队列是内存态**：Tornado 会把队列 dump 到 JSON 并在启动时加载，但如果进程崩溃且快照不可用，客户端只能重建。材料未说明具体的丢失率与监控指标；本文不编造。
- **文档与源码的细节差异**：API 文档写心跳“约每分钟”，源码是 45 到 55 秒；注册文档对 `queue_id` 的描述与 `fetch_events` 的分支有细微差别。以源码和服务端下发值为准。
- **本 checkout 未包含部署配置**：`puppet/` 不在 sparse checkout 中，nginx 与 Supervisor 的逐行配置、生产端口和进程数材料未说明；部署图依据架构文档与 `scripts/restart-server` 的进程名。
- **分析子系统未展开**：`analytics/lib/counts.py` 与 `FillState` 的聚合细节没有在本轮逐行核对；本文只把分析更新作为 worker 的示例，不声称覆盖其实现。

## 参考来源

### 相关高星 GitHub 仓库

- [matrix-org/synapse](https://github.com/matrix-org/synapse)：Matrix homeserver 的 `/sync` 长轮询与流式同步，可对照“客户端水位 + 服务端事件流”的另一种实现。
- [mattermost/mattermost](https://github.com/mattermost/mattermost)：以 WebSocket 为中心的团队聊天事件分发，可对照 Zulip 为何选择长轮询。
- [tornadoweb/tornado](https://github.com/tornadoweb/tornado)：Zulip 实时层使用的异步服务器，理解单线程事件循环为何不能做阻塞查询。
- [django/channels](https://github.com/django/channels)：Django 的 ASGI/WebSocket 方案，可对照“Django 持长连接”与“独立 Tornado”两种边界。
- [pydantic/pydantic](https://github.com/pydantic/pydantic)：Zulip 事件模型与请求参数校验的运行时基础，理解 `extra="forbid"` 与 strict 校验。
- [brandur/redis-cell](https://github.com/brandur/redis-cell)：用 Redis 实现 GCRA 的参考实现，可对照 Zulip 的 Lua 脚本与“全有或全无”语义。
- [zulip/zulip-terminal](https://github.com/zulip/zulip-terminal)：官方终端客户端，可观察真实客户端如何消费 `/register` 与 `/events`。

### 相关深度文章与官方资料

- [Zulip architectural overview](https://zulip.readthedocs.io/en/latest/overview/architecture-overview.html)：解释 Django、Tornado、nginx、Supervisor、memcached、Redis、RabbitMQ、PostgreSQL 的职责边界。
- [Zulip real-time push and events](https://zulip.readthedocs.io/en/latest/subsystems/events-system.html)：解释事件生成、长轮询、初始状态对齐、队列 GC 与兼容策略，是本文事件链路的主要文档依据。
- [Zulip sending messages](https://zulip.readthedocs.io/en/latest/subsystems/sending-messages.html)：解释消息写入、扇出、软停用、本地回显与幂等请求，是消息子系统的背景材料。
- [Zulip queue processors](https://zulip.readthedocs.io/en/latest/subsystems/queuing.html)：解释 RabbitMQ 队列的用途、worker 扩展方式与测试行为。
- [Zulip caching](https://zulip.readthedocs.io/en/latest/subsystems/caching.html)：解释 memcached 的使用与失效策略，可与本文的提交后缓存缓冲对照。
- [Zulip register queue API](https://zulip.com/api/register-queue)：`queue_id`、`last_event_id`、`idle_queue_timeout_secs` 与 `client_capabilities` 的官方契约。
- [Zulip get events API](https://zulip.com/api/get-events)：长轮询的请求参数、心跳与 `BAD_EVENT_QUEUE_ID` 错误语义。
- [Django database transactions: on_commit](https://docs.djangoproject.com/en/stable/topics/db/transactions/#use-on-commit)：解释 `on_commit` 只在成功提交后执行，以及它与 savepoint 的关系。
- [RabbitMQ reliability guide](https://www.rabbitmq.com/docs/reliability)：解释持久队列、发布确认、消费确认与重投，帮助理解 Zulip 的 `notify_tornado` 边界。
- [Rate Limiting, Cells, and GCRA](https://brandur.org/rate-limiting)：GCRA 的直观解释与时钟一致性讨论，可对照 `rate_limiter.lua` 的实现。
- [Zulip installation guide](https://zulip.readthedocs.io/en/latest/production/install.html)：生产安装的官方步骤；本文只覆盖开发环境最短路径，生产部署以其为准。
