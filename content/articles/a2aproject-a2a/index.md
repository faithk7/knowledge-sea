---
slug: a2aproject-a2a
title: A2A 协议 v1.0 源码导读：proto、状态机与双通道事件流
summary: 从 specification/a2a.proto 出发，拆解 A2A v1.0 的三层规范、任务状态机、事件队列扇出与 SSE/Webhook 双通道，并给出可运行的最小接入、选型与排障路径。
topics:
  - mcp
  - agent-orchestration
tags:
  - protocol
  - sdk
  - state-machine
  - a2a
  - a2a-mcp
language: zh
status: published
access: free
published_at: 2026-12-10T17:21:02.562Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
    - https://github.com/a2aproject/a2a
  references: []
  generated_at: 2026-12-10T17:21:02.562Z
---

# A2A 协议 v1.0 源码导读：proto、状态机与双通道事件流

A2A 把“跨厂商 Agent 协作”压缩成一份 proto、八个任务状态和两条异步通道。它最有意思的地方不是某个 SDK 的类图，而是**规范、绑定与运行时三者被刻意分开**：协议仓库只定义契约，具体语言 SDK 负责把契约跑起来。读这份源码，实际上是在读一套“如何让不透明 Agent 互相托付任务”的接口设计。

## 核心结论

- **规范源只有一份。** `specification/a2a.proto` 是唯一权威定义，JSON 产物是构建期生成的非规范工件，SDK 必须从 proto 重新生成而不是手改。
- **三种绑定是同一组操作的三种投影。** JSON-RPC、gRPC、HTTP+JSON 共享 11 个操作和同一套错误语义，规范要求功能等价。
- **任务状态有 8 个枚举值**：4 个终态、2 个中断态；终态任务不可再接收消息，也不可重启。
- **异步更新只有三种姿势**：轮询 `GetTask`、SSE 流、Webhook 推送；后两者共用 `StreamResponse` 载荷。
- **SDK 不强制完整状态转移表。** 终态拦截发生在请求入口，状态回退的风险由 Agent 实现自行承担。

| 结论 | 证据 | 适用条件 / 代价 |
| :--- | :--- | :--- |
| proto 是唯一规范源 | 规范 §1.4；`a2a.proto` 的 `service A2AService` | 字段争议以 proto 为准；改字段要重生成全部 SDK |
| 三绑定语义等价 | 规范 §5.1、§5.3；`METHOD_TO_MODEL` 与 gRPC 方法同名 | 多绑定实现与测试成本高，需 TCK 逐绑定验证 |
| 终态不可变 | proto 的终态注释；`DefaultRequestHandler` 的入口拦截 | 只拦“新请求”；存储层仍可能被错误事件写入 |
| 流式与推送同构 | `StreamResponse` 的 `oneof payload`；规范 §4.3.3 | 推送要求客户端 Webhook 公网可达，SSE 要求长连接 |
| 状态机靠自律 | `TaskManager.save_task_event` 只校验 ID 并持久化 | Agent 若发出回退事件，SDK 不会阻止 |

## 背景

### 问题与典型场景

企业里的 Agent 往往由不同团队、不同框架、不同厂商构建，彼此看不到对方的记忆、计划和工具。A2A 的目标是让它们**以 Agent 的身份协作，而不是把对方降级成一个工具调用**：先读 Agent Card 发现能力，再协商传输与模态，最后把一项工作作为 Task 托付出去。

典型场景包括跨系统工单转交、供应链多方协同、招聘流程中的候选人检索与背调、以及需要人工审批的长时间研究任务。共同点是：任务可能跑几分钟到几天，中间需要进度、澄清或授权。

Google 在 2025 年 4 月发布该协议时强调了五条设计原则：保留 Agent 的自然协作方式、复用 HTTP/SSE/JSON-RPC 等既有标准、默认安全、支持长任务、模态无关。2026 年 3 月发布 v1.0，随后进入 Linux Foundation 下的 Agentic AI Foundation 治理。

### 与 MCP 的分层关系

| 维度 | MCP | A2A |
| :--- | :--- | :--- |
| 解决的问题 | Agent 与工具、数据、上下文的纵向集成 | Agent 与 Agent 的横向协作 |
| 交互对象 | 工具、资源、Prompt | 不透明 Agent |
| 典型入口 | 工具调用 | `SendMessage` |
| 状态模型 | 通常无长任务生命周期 | 有状态 Task，可中断可恢复 |
| 组合方式 | 在 Agent 内部 | 在 Agent 之间 |

官方在 v1.0 发布文章里把这句话说得很直白：**MCP inside agents, A2A between agents**。两者不是替代关系。

### v1.0 改了什么

| 变化 | 影响 | 迁移动作 |
| :--- | :--- | :--- |
| proto 升为唯一规范源 | JSON Schema 变成构建产物 | 类型从 proto 生成，不再手写 |
| 移除 `kind` 判别字段 | 改用 JSON 成员名判别类型 | 解析逻辑改为“看哪个字段存在” |
| `Part` 扁平化 | `raw`、`url`、`filename`、`mediaType` 平铺 | 重写文件与文本 Part 的解析 |
| 枚举改为 `SCREAMING_SNAKE_CASE` | 状态字符串从 `completed` 变为 `TASK_STATE_COMPLETED` | 更新所有状态比较与序列化 |
| 新增 `A2A-Version` | 每个请求显式带版本 | 客户端中间件统一注入 |
| 新增 `ListTasks` | 游标分页、按状态时间倒序 | 新实现，默认 50 条、上限 100 条 |
| 新增 `tenant` | 单端点托管多个 Agent | 路由与数据隔离必须自己实现 |
| Agent Card 可签名 | JWS + RFC 8785 规范化 | 增加验签与密钥轮换 |

### 取证范围

目标仓库是**规范仓库**，不是运行时。为把“规范怎么说”与“代码怎么做”分开，本文用 `a2a-python` 的 `DefaultRequestHandler`、`TaskManager`、`ResultAggregator`、`EventQueue` 作为参考实现核对，并在代码片段标注真实路径；`a2a-js` 与 `a2a-go` 用于对照不同语言的设计取舍。

本次 DeepWiki 页面抓取失败，`web_search` 返回配额错误，因此外部资料改为直接抓取官方站点与仓库原文。未能核对的细节在文中标注“材料未说明”。

## 深入分析

### 仓库地图：规范、生成器与运行时

读图目标：先分清规范仓库里有什么，以及这些文件分别对应运行时的哪个部件。

```text
A2A/
├── specification/
│   └── a2a.proto              # 唯一规范定义：数据模型 + 服务 + HTTP 注解
├── docs/
│   ├── specification.md       # 规范正文，字段表由宏从 proto 生成
│   ├── whats-new-v1.md        # v1.0 迁移与破坏性变更
│   ├── topics/                # 任务生命周期、流式与推送、扩展、多租户
│   └── tutorials/python/      # 最小接入教程
├── .mkdocs/
│   └── macros.py              # 解析 proto，渲染 Markdown 表格
└── mkdocs.yml                 # 文档站导航与构建配置
```

| 目录 / 文件 | 规范角色 | 运行时对应 |
| :--- | :--- | :--- |
| `specification/a2a.proto` | 数据模型、服务方法、HTTP 路径 | SDK 生成的请求/响应类与服务 stub |
| `docs/specification.md` | 操作语义、绑定规则、安全要求 | 请求处理器需要满足的契约 |
| `docs/topics/life-of-a-task.md` | 任务与上下文生命周期 | `TaskManager` 与状态拦截 |
| `.mkdocs/macros.py` | 文档构建期把 proto 转成表格 | 无运行时角色 |
| `docs/tutorials/python/` | 最小接入路径 | `DefaultRequestHandler` 与路由工厂 |

```mermaid
flowchart TD
    accTitle: A2A 系统架构总览
    C([客户端 Agent]):::entry
    D[协议入口]:::core
    H[请求处理器]:::core
    X[[Agent 执行器]]:::async
    Q[(事件队列)]:::store
    T[(任务与配置存储)]:::store
    W[客户端 Webhook]:::external
    C --> D
    D --> H
    H --> T
    H --> X
    X --> Q
    Q -->|事件| H
    H -->|流式| C
    H -->|推送| W
```

这张图的重点不是“有几个框”，而是**依赖方向**：执行器只认识事件队列，不认识 HTTP；请求处理器同时面对存储、队列和客户端。传输层的替换（JSON-RPC 换 gRPC）不会改动执行器，这是整套设计里最值钱的一条边界。

### 机制：一份 proto 驱动三层规范

读图目标：确认依赖是单向的——绑定依赖操作，操作依赖数据模型，三者都回指同一份 proto。

```mermaid
flowchart TD
    accTitle: 三层规范与单向依赖
    P[(a2a.proto)]:::store
    M[规范数据模型]:::core
    O[抽象操作]:::core
    J[JSON-RPC 绑定]:::external
    G[gRPC 绑定]:::external
    R[REST 绑定]:::external
    S[多语言 SDK]:::async
    P --> M
    P --> S
    M --> O
    O --> J
    O --> G
    O --> R
```

`a2a.proto` 里的 `service A2AService` 同时承载 gRPC 方法与 `google.api.http` 注解，所以一份文件能生成三种绑定的骨架。JSON-RPC 分派器的注释也明确写着：方法名与 gRPC 服务方法名保持一致。这让“方法名到请求类型”的映射表在三种绑定之间可以直接复用。

```proto
// specification/a2a.proto（裁剪：省略 HTTP 注解与推送方法）
service A2AService {
  rpc SendMessage(SendMessageRequest) returns (SendMessageResponse);
  rpc SendStreamingMessage(SendMessageRequest) returns (stream StreamResponse);
  rpc GetTask(GetTaskRequest) returns (Task);
  rpc ListTasks(ListTasksRequest) returns (ListTasksResponse);
  rpc CancelTask(CancelTaskRequest) returns (Task);
  rpc SubscribeToTask(SubscribeToTaskRequest) returns (stream StreamResponse);
}

message StreamResponse {
  oneof payload {
    Task task = 1;
    Message message = 2;
    TaskStatusUpdateEvent status_update = 3;
    TaskArtifactUpdateEvent artifact_update = 4;
  }
}
```

| 层 | 内容 | 变更影响 |
| :--- | :--- | :--- |
| 数据模型 | `Task`、`Message`、`Part`、`Artifact`、`AgentCard` | 改动会波及全部绑定与 SDK |
| 抽象操作 | 发消息、取任务、取消、订阅、推送配置 | 新增操作需要三绑定同步实现 |
| 协议绑定 | JSON-RPC 方法、gRPC RPC、REST 路径 | 可新增自定义绑定，但必须保持语义等价 |

| 功能 | JSON-RPC 方法 | gRPC 方法 | REST 端点 |
| :--- | :--- | :--- | :--- |
| 发送消息 | `SendMessage` | `SendMessage` | `POST /message:send` |
| 流式发送 | `SendStreamingMessage` | `SendStreamingMessage` | `POST /message:stream` |
| 获取任务 | `GetTask` | `GetTask` | `GET /tasks/{id}` |
| 列出任务 | `ListTasks` | `ListTasks` | `GET /tasks` |
| 取消任务 | `CancelTask` | `CancelTask` | `POST /tasks/{id}:cancel` |
| 订阅任务 | `SubscribeToTask` | `SubscribeToTask` | `POST /tasks/{id}:subscribe` |
| 创建推送配置 | `CreateTaskPushNotificationConfig` | 同名 | `POST /tasks/{id}/pushNotificationConfigs` |
| 获取推送配置 | `GetTaskPushNotificationConfig` | 同名 | `GET /tasks/{id}/pushNotificationConfigs/{configId}` |
| 列出推送配置 | `ListTaskPushNotificationConfigs` | 同名 | `GET /tasks/{id}/pushNotificationConfigs` |
| 删除推送配置 | `DeleteTaskPushNotificationConfig` | 同名 | `DELETE /tasks/{id}/pushNotificationConfigs/{configId}` |
| 获取扩展卡片 | `GetExtendedAgentCard` | 同名 | `GET /extendedAgentCard` |

规范 §5.3 的表格把 REST 订阅写成 `POST /tasks/{id}:subscribe`，而 proto 的 HTTP 注解是 `get`。这类“表格与 proto 不一致”的地方应以 proto 生成的服务为准；跨绑定对接前先跑一遍 TCK，比对着文档猜更可靠。

### 链路：一次 JSON-RPC 请求的完整路径

读图目标：看清请求从网络进入后，在哪一层被校验、在哪一层被转成执行器调用。

```mermaid
sequenceDiagram
    accTitle: 一次阻塞式消息请求
    box 客户端
        participant C as 客户端
    end
    box 服务端
        participant D as JSON-RPC 分派器
        participant H as 请求处理器
        participant X as 执行器
        participant Q as 事件队列
        participant S as 任务存储
    end
    C->>D: SendMessage
    D->>H: 校验并解析参数
    H->>S: 读取或新建任务
    H->>X: execute 上下文
    X->>Q: 写入状态事件
    Q-->>H: 消费事件
    H->>S: 保存任务快照
    H-->>C: 返回 Task 或 Message
```

分派器先校验 JSON-RPC 外壳：`jsonrpc` 必须恰好是 `"2.0"`，不支持批量请求，`id` 只能是字符串、整数或 null。然后按方法名查表：未知方法返回 `-32601`，参数解析失败返回 `-32602`。解析使用 `ParseDict(..., ignore_unknown_fields=True)`，这是前向兼容的关键——服务端升级前收到新字段不会直接崩。

```python
# src/a2a/server/routes/jsonrpc_dispatcher.py（裁剪）
METHOD_TO_MODEL = {
    'SendMessage': SendMessageRequest,
    'SendStreamingMessage': SendMessageRequest,
    'GetTask': GetTaskRequest,
    'ListTasks': ListTasksRequest,
    'CancelTask': CancelTaskRequest,
    'SubscribeToTask': SubscribeToTaskRequest,
}

model_class = self.METHOD_TO_MODEL.get(method)
if not model_class:
    return self._generate_error_response(request_id, MethodNotFoundError())

params = ParseDict(body.get('params', {}), model_class(), ignore_unknown_fields=True)
```

流式方法只有两个：`SendStreamingMessage` 和 `SubscribeToTask`。SSE 每帧的 `data` 是一个完整的 JSON-RPC response，出错时额外带 `event: error`。注意 JSON-RPC 错误仍以 HTTP 200 返回，错误信息在 body 里——用 HTTP 状态码判断业务错误会漏掉所有 A2A 错误。

### 机制：Task 状态机与终态不可变

读图目标：分清“正常推进”“中断回归”和“终态封口”三件事。

```mermaid
stateDiagram-v2
    accTitle: 任务生命周期主链
    [*] --> 已提交
    已提交 --> 运行中: 开始执行
    运行中 --> 需输入: 缺少输入
    需输入 --> 运行中: 收到补充
    运行中 --> 需授权: 缺少授权
    需授权 --> 运行中: 授权完成
    运行中 --> 已完成: 正常产出
    运行中 --> 已失败: 执行异常
    已完成 --> [*]
```

```mermaid
stateDiagram-v2
    accTitle: 终态入口与不可再入
    [*] --> 已提交
    已提交 --> 已拒绝: 拒绝受理
    已提交 --> 运行中: 开始执行
    运行中 --> 已取消: 取消受理
    运行中 --> 已完成: 正常结束
    运行中 --> 已失败: 超时或异常
    已拒绝 --> [*]
    已取消 --> [*]
```

| 状态 | 进入条件 | 表现与约束 | 可执行操作 |
| :--- | :--- | :--- | :--- |
| 已提交 `SUBMITTED` | 服务端创建任务 | 已持久化，尚未开始 | 取消、继续发消息 |
| 运行中 `WORKING` | 执行器开始处理 | 可流式、可推送 | 取消、发消息 |
| 需输入 `INPUT_REQUIRED` | 缺少参数或需澄清 | 中断态；执行器应返回并关闭队列 | 带同一 `taskId` 补发消息 |
| 需授权 `AUTH_REQUIRED` | 需要 OAuth 或人工批准 | 中断态；带外授权可保持流并继续 | 回消息或带外完成授权 |
| 已完成 `COMPLETED` | 正常产出结果 | 终态，不可再入 | 只读；新需求开新任务 |
| 已失败 `FAILED` | 执行异常或超时 | 终态 | 只读；重试视为新任务 |
| 已取消 `CANCELED` | 取消受理且执行器确认 | 终态 | 只读 |
| 已拒绝 `REJECTED` | Agent 拒绝受理 | 终态，可发生在创建时 | 只读 |

`TASK_STATE_UNSPECIFIED = 0` 只是 proto 的占位值，不是可用的业务状态。

规范定义的是状态语义与终态不可变，**没有给出完整的转移表**。真正的硬拦截在请求入口：对终态任务再发消息报 `UnsupportedOperationError`，对终态任务取消报 `TaskNotCancelableError`，取消后结果不是 `CANCELED` 同样报不可取消。

```python
# src/a2a/server/tasks/task_manager.py
def _init_task_obj(self, task_id: str, context_id: str) -> Task:
    history = [self._initial_message] if self._initial_message else []
    return Task(
        id=task_id,
        context_id=context_id,
        status=TaskStatus(state=TaskState.TASK_STATE_SUBMITTED),
        history=history,
    )

# src/a2a/server/request_handlers/default_request_handler.py（裁剪）
if task.status.state in TERMINAL_TASK_STATES:
    raise UnsupportedOperationError(
        message=f'Task {task.id} is in terminal state: {TaskState.Name(task.status.state)}'
    )
...
if result.status.state != TaskState.TASK_STATE_CANCELED:
    raise TaskNotCancelableError(
        message=f'Task cannot be canceled - current state: {TaskState.Name(result.status.state)}'
    )
```

而 `TaskManager.save_task_event` 只校验 `taskId` / `contextId` 一致并持久化，**不检查“是否允许从已完成回到运行中”**。所以状态机的合法性一半靠协议，一半靠 Agent 自律。多副本部署时要用带版本号的 `VersionedTaskStore`，写入冲突会抛 `ConcurrentTaskModificationError`，而不是静默覆盖。

### 链路：阻塞、非阻塞与中断返回

读图目标：看清三条返回路径的分叉点，以及谁在后台继续消费。

```mermaid
flowchart TD
    accTitle: 发送消息的三条返回路径
    A([SendMessage]):::entry
    B{立即返回}:::core
    C{需授权}:::core
    D[后台继续消费]:::async
    E[等待终态]:::warn
    F([返回当前任务]):::ok
    G([返回最终结果]):::ok
    A --> B
    B -->|是| F
    B -->|否| C
    C -->|是| D
    D --> F
    C -->|否| E
    E --> G
```

默认是阻塞模式，等到终态才返回。`return_immediately=true` 时，聚合器在拿到第一个任务或消息事件后就中断，后台继续消费。`AUTH_REQUIRED` 无论阻塞与否都立即返回，因为带外授权完成后 Agent 可能继续产出事件。

`INPUT_REQUIRED` 不在聚合器的中断条件里——它靠执行器返回、队列关闭来结束阻塞。这是一个容易踩的边界：执行器若在发出 `INPUT_REQUIRED` 后不返回，阻塞调用会一直等下去。

```python
# src/a2a/server/tasks/result_aggregator.py（裁剪）
async for event in event_stream:
    if isinstance(event, Message):
        self._message = event
        return event, False, None
    await self.task_manager.process(event)

    is_auth_required = (
        isinstance(event, Task | TaskStatusUpdateEvent)
        and event.status.state == TaskState.TASK_STATE_AUTH_REQUIRED
    )
    if is_auth_required or not blocking:
        bg_task = asyncio.create_task(
            self._continue_consuming(event_stream, event_callback)
        )
        interrupted = True
        break

return await self.task_manager.get_task(), interrupted, bg_task
```

后台任务必须被强引用（例如放进集合），否则事件循环只持弱引用，可能在跑完前被回收。代码注释专门强调了这一点，这是 Python 异步编程里常见的隐形 bug。

### 机制：事件队列与多流扇出

读图目标：看清“一次写入、多路订阅”的复制发生在哪里，以及关闭顺序。

```mermaid
sequenceDiagram
    accTitle: 多订阅事件扇出
    participant C1 as 客户端一
    participant C2 as 客户端二
    participant H as 请求处理器
    participant Q as 主队列
    participant Q1 as 子队列一
    participant Q2 as 子队列二
    participant X as 执行器
    C1->>H: 订阅任务
    H->>Q: 创建子队列一
    C2->>H: 订阅任务
    H->>Q: 创建子队列二
    X->>Q: 写入状态事件
    Q->>Q1: 复制事件
    Q->>Q2: 复制事件
    Q1-->>C1: SSE 事件
    Q2-->>C2: SSE 事件
    X-->>H: 执行结束
    H->>Q: 关闭队列
    Q-->>C1: 关闭流
    Q-->>C2: 关闭流
```

队列是有界的（默认 1024），关闭后写入会被丢弃并告警，而不是向生产者抛异常。`close()` 默认等队列排空，`immediate=True` 才丢弃待处理事件。扇出是“主队列 put 一次，再逐个 await 子队列”，所以一个慢订阅者会反向施压生产者——这是有意的背压，不是缺陷。

```python
# src/a2a/server/events/event_queue.py（裁剪）
async def enqueue_event(self, event: Event) -> None:
    async with self._lock:
        if self._is_closed:
            logger.warning('Queue is closed. Event will not be enqueued.')
            return
    await self.queue.put(event)
    for child in self._children:
        await child.enqueue_event(event)

async def tap(self, max_queue_size: int = DEFAULT_MAX_QUEUE_SIZE) -> 'EventQueueLegacy':
    queue = EventQueueLegacy(max_queue_size=max_queue_size)
    self._children.append(queue)
    return queue

async def close(self, immediate: bool = False) -> None:
    async with self._lock:
        if self._is_closed and not immediate:
            return
        self._is_closed = True
    self.queue.shutdown(immediate)
    await asyncio.gather(*(child.close(immediate) for child in self._children))
    if not immediate:
        await self.queue.join()
```

子队列关闭只影响自己的订阅者，主队列关闭会递归关闭所有子队列。这与规范里“关闭一个流不影响其他流、任务生命周期独立于单个流”的要求是对齐的。

### 链路：产物分块与写入竞态

读图目标：看清 `append` 与 `last_chunk` 的真实语义，以及违约时在哪里炸。

```mermaid
flowchart TD
    accTitle: 产物分片写入决策
    A([产物事件]):::entry
    B{append 为真}:::core
    C{已有同 ID}:::core
    D[整体替换]:::core
    E[新增产物]:::ok
    F{已有该产物}:::core
    G[追加分片]:::ok
    H[拒绝并报错]:::danger
    A --> B
    B -->|否| C
    C -->|是| D
    C -->|否| E
    B -->|是| F
    F -->|是| G
    F -->|否| H
```

`append=false` 表示“首片或整体替换”：同 ID 已存在就替换，否则新增。`append=true` 必须已有同 ID 产物，否则 SDK 直接判 Agent 违约并抛 `InvalidAgentResponseError`。`last_chunk` 是提示字段，这个函数并不校验它；材料未说明有强制的分片完整性检查。

```python
# src/a2a/server/tasks/task_manager.py（裁剪）
if not append_parts:
    if existing_artifact_list_index is not None:
        task.artifacts[existing_artifact_list_index].CopyFrom(new_artifact_data)
    else:
        task.artifacts.append(new_artifact_data)
elif existing_artifact:
    existing_artifact.parts.extend(new_artifact_data.parts)
    existing_artifact.metadata.update(dict(new_artifact_data.metadata.items()))
else:
    raise InvalidAgentResponseError(
        f'append=True for nonexistent artifact_id={artifact_id!r} '
        f'in task {task.id!r}. The artifact must be created (append=False) '
        f'before appending parts to it.'
    )
```

这段逻辑保护的是一个具体不变量：**产物只能先创建、再追加**。它防住了“分片乱序到达时凭空长出半个产物”的情况，也让客户端可以安全地按 `artifactId` 归并。多副本写入则交给版本号 CAS，冲突时失败而不是覆盖。

### 机制：统一事件模型与双通道投递

读图目标：看清同一份 `StreamResponse` 如何被 SSE 和 Webhook 两条通道复用。

```mermaid
flowchart LR
    accTitle: 同一事件的两种投递
    E[[执行器事件]]:::async
    R[StreamResponse]:::core
    S[SSE 流]:::external
    W[Webhook 推送]:::external
    C[在线客户端]:::entry
    D[离线客户端]:::entry
    E --> R
    R --> S
    S --> C
    R --> W
    W --> D
```

SSE 每帧把事件序列化成 JSON-RPC response 放进 `data`；Webhook 直接把同一个 `StreamResponse` 作为 POST body。客户端因此可以复用一套反序列化逻辑，只需要换传输。

```python
# src/a2a/server/routes/jsonrpc_dispatcher.py（简化示意）
async for item in stream:
    event = {'data': json_utils.dumps(item)}
    if 'error' in item:
        event['event'] = 'error'
    yield event

return create_event_source_response(
    event_generator(stream),
    shutdown_grace_period=self._shutdown_grace_period,
)
```

```json
{
  "statusUpdate": {
    "taskId": "43667960-d455-4453-b0cf-1bae4955270d",
    "contextId": "c295ea44-7543-4f78-b524-7a38915ad6e4",
    "status": {
      "state": "TASK_STATE_COMPLETED",
      "timestamp": "2024-03-15T18:30:00Z"
    }
  }
}
```

推送的保证比流式弱得多：至少尝试投递一次、允许重复、可选指数退避、建议 10–30 秒超时。规范没有定义推送的顺序保证（材料未说明），不要假设它按序到达；客户端应按 `taskId + 状态` 做幂等处理。

### 协商：Agent Card、版本与扩展

读图目标：看清客户端如何在多接口、多版本之间做选择，以及验签失败时的分支。

```mermaid
flowchart TD
    accTitle: Agent Card 发现与接口选择
    A([读取 well-known 卡片]):::entry
    B{验签通过}:::core
    C[拒绝并告警]:::danger
    D{存在兼容接口}:::core
    E[按顺序选首个接口]:::ok
    F[协商失败]:::danger
    G[按接口建连]:::ok
    A --> B
    B -->|失败| C
    B -->|通过| D
    D -->|否| F
    D -->|是| E
    E --> G
```

Agent Card 放在 `/.well-known/agent-card.json`。`supportedInterfaces` 是**有序**列表，第一个是首选；每个接口自带 `protocolBinding`、`protocolVersion` 和可选的 `tenant`。客户端的选择规则是“按顺序取第一个自己能支持的接口”，不是“取最高版本”。

```json
{
  "name": "GeoSpatial Route Planner Agent",
  "description": "提供路线规划与地图生成",
  "supportedInterfaces": [
    {
      "url": "https://georoute-agent.example.com/a2a/v1",
      "protocolBinding": "JSONRPC",
      "protocolVersion": "1.0"
    },
    {
      "url": "https://georoute-agent.example.com/a2a/grpc",
      "protocolBinding": "GRPC",
      "protocolVersion": "1.0"
    }
  ],
  "version": "1.0.0",
  "capabilities": {"streaming": true, "pushNotifications": true},
  "defaultInputModes": ["text/plain"],
  "defaultOutputModes": ["text/plain"],
  "skills": [
    {"id": "route", "name": "Route", "description": "规划路线", "tags": ["maps"]}
  ]
}
```

这段卡片按规范 §8.5 示例与 proto 字段裁剪，省略了安全方案与签名。

| 字段 | 作用 | 易错点 |
| :--- | :--- | :--- |
| `supportedInterfaces` | 声明可用端点与版本 | 顺序即优先级；`tenant` 必须与所选项完全一致 |
| `capabilities.streaming` | 是否支持 SSE | 为假时调流式方法会被入口拒绝 |
| `capabilities.pushNotifications` | 是否支持 Webhook | 为假时推送配置方法直接报错 |
| `capabilities.extendedAgentCard` | 是否有认证后的扩展卡片 | 扩展卡片方法只在为真时可用 |
| `signatures` | JWS 签名 | 验签前要按 RFC 8785 规范化并剔除 `signatures` 本身 |
| `skills` | 能力描述 | 只是描述性元数据，不构成调用契约 |

扩展通过 `A2A-Extensions` 请求头声明，卡片里 `required: true` 的扩展如果客户端没声明就应拒绝。SDK 默认**关闭**这项校验（`validate_required_extensions=False`），需要显式打开——这是“兼容优先”的默认值，不是规范强制。

```mermaid
flowchart TD
    accTitle: 扩展声明与请求校验
    A([请求到达]):::entry
    B{扩展是否必需}:::core
    C{请求已声明}:::core
    D[继续处理]:::ok
    E[按可选处理]:::warn
    F[拒绝请求]:::danger
    A --> B
    B -->|是| C
    B -->|否| E
    C -->|是| D
    C -->|否| F
```

### 边界：生产部署形态

读图目标：看清哪些部件必须跨副本共享，哪些可以留在进程内。

```mermaid
flowchart TD
    accTitle: 参考部署形态
    subgraph 客户端侧
        C[客户端 Agent]:::entry
        W[Webhook 接收器]:::external
    end
    subgraph 网关层
        G[负载均衡与鉴权]:::core
    end
    subgraph 服务侧
        A[A2A 服务实例]:::core
        T[(任务存储)]:::store
        N[(任务事件总线)]:::store
        P[推送 Worker]:::async
    end
    C --> G
    G --> A
    A --> T
    A --> N
    N --> P
    P --> W
```

这张图是参考形态，不是 SDK 强制：SDK 只提供 `TaskStore`、`QueueManager`、`PushNotificationSender` 等接口。单机用 `InMemoryTaskStore` 与内存队列即可；多副本必须把任务存储换成共享数据库，并用带版本号的存储保证 CAS。推送 Worker 需要出网、做 SSRF 防护，并保护 webhook 凭证——`a2a-js` 的文档明确提示，持久化存储里的推送凭证是明文。

## 实践建议

### 最小接入：先跑通一条消息

读图目标：看清启动一个 A2A 服务最少需要哪四个对象。

```mermaid
sequenceDiagram
    accTitle: 最小接入顺序
    participant Dev as 开发者
    participant Card as Agent Card
    participant Srv as A2A 服务
    participant Store as 任务存储
    Dev->>Card: 声明接口与能力
    Dev->>Srv: 注册执行器与处理器
    Srv->>Store: 初始化存储
    Dev->>Srv: 挂载路由并启动
    Srv-->>Dev: 暴露 well-known 卡片
```

```python
# a2a-samples/samples/python/agents/helloworld/__main__.py（裁剪）
public_agent_card = AgentCard(
    name='Hello World Agent',
    description='Just a hello world agent',
    version='0.0.1',
    default_input_modes=['text/plain'],
    default_output_modes=['text/plain'],
    capabilities=AgentCapabilities(streaming=True, extended_agent_card=True),
    supported_interfaces=[
        AgentInterface(
            protocol_binding='JSONRPC',
            url='http://127.0.0.1:9999',
            protocol_version='1.0',
        )
    ],
    skills=[skill],
)
request_handler = DefaultRequestHandler(
    agent_executor=HelloWorldAgentExecutor(),
    task_store=InMemoryTaskStore(),
    agent_card=public_agent_card,
)
routes = create_agent_card_routes(public_agent_card)
routes.extend(create_jsonrpc_routes(request_handler, '/'))
app = Starlette(routes=routes)
```

四个对象是：Agent Card、AgentExecutor、TaskStore、RequestHandler。路由工厂只负责把这三者接到 HTTP 上；换 gRPC 或 REST 绑定，执行器代码不用动。

上线前用 TCK 过一遍 MUST 级别要求：

```bash
# a2a-tck：以被测服务的 Agent Card 为入口
./run_tck.py --sut-host http://localhost:9999 --level must
./run_tck.py --sut-host http://localhost:9999 --transport jsonrpc,http_json -v
# 报告落在 reports/，MANUAL 项需要人工核验
```

### 选型：轮询、流式还是推送

读图目标：用两个问题把更新通道定下来。

```mermaid
flowchart TD
    accTitle: 更新通道选型
    A([需要多快看到进度]):::entry
    B{可保持长连接}:::core
    C{需跨重启送达}:::core
    D[选 SSE 流式]:::ok
    E[选 Webhook 推送]:::ok
    F[选轮询 GetTask]:::warn
    A --> B
    B -->|是| D
    B -->|否| C
    C -->|是| E
    C -->|否| F
```

| 场景 | 选择 | 理由与代价 |
| :--- | :--- | :--- |
| 交互式界面、实时进度 | SSE | 延迟最低；需要长连接与断线重订阅 |
| 服务端到服务端、任务数分钟以上 | Webhook | 不占连接；需要公网可达与验签 |
| 受限网络、低频更新 | 轮询 `GetTask` | 最简单；延迟与请求量换实现成本 |
| 需要断点续看 | `SubscribeToTask` | 首个事件必为当前 `Task`，避免信息缺口 |

### 排障：流为什么提前结束

读图目标：按“是否终态 → 能力位 → 执行器 → 订阅时序”四步定位。

```mermaid
flowchart TD
    accTitle: 流式异常排障路径
    A([流提前关闭]):::entry
    B{任务已终态}:::core
    C{能力位为真}:::core
    D[检查执行器]:::warn
    E[检查卡片声明]:::danger
    F[检查订阅时序]:::warn
    G([定位后修复]):::ok
    A --> B
    B -->|是| G
    B -->|否| C
    C -->|否| E
    C -->|是| D
    D --> F
    E --> F
    F --> G
```

| 可观察症状 | 可能原因 | 下一步检查 |
| :--- | :--- | :--- |
| 流在 `WORKING` 就关闭 | 执行器提前返回并关闭了队列 | 查执行器是否在 `INPUT_REQUIRED` 后返回 |
| 客户端收不到推送 | 卡片未声明推送能力 / Webhook 不可达 | 查 `capabilities.pushNotifications`、出网与 URL 策略 |
| 订阅返回任务不存在 | 任务已终态、队列已清理 | 终态改用 `GetTask`；订阅只对非终态 |
| 收到 `-32004` | 对终态任务继续发消息 | 复用 `contextId` 新建任务 |
| 参数解析失败 | 用了 snake_case 或小写枚举 | 改 camelCase 与 `SCREAMING_SNAKE_CASE` |
| 同一条推送收到两次 | at-least-once 语义 | 客户端按 `taskId + 状态` 去重 |

### 已知限制与文档差异

| 项 | 现状 | 影响 |
| :--- | :--- | :--- |
| 完整状态转移表 | 规范只定义状态语义与终态不可变 | 非法回退不会被 SDK 拦截 |
| 推送顺序与重试节奏 | 只要求至少尝试一次，退避是 MAY | 不能把推送当有序可靠队列 |
| `SubscribeToTask` 的 REST 方法 | §5.3 表写 POST，proto 注解是 GET | 以 proto 生成的服务为准 |
| `TaskArtifactUpdateEvent.index` | 迁移文档提到，proto 未定义 | 不要依赖该字段 |
| `TASK_STATE_ERROR` | `AgentExecutor` 文档字符串提到，proto 无此枚举 | 实际应为 `TASK_STATE_FAILED` |
| 文件上传端点 | 规范只定义 `raw` 内联与 `url` 引用 | 上传、鉴权、过期由实现自定 |

## 架构级可复用要点

| 要点 | 结论 | 适用条件 / 代价 |
| :--- | :--- | :--- |
| 单一 schema 源 | proto 生成三绑定与多语言类型，避免漂移 | 需要构建期代码生成与兼容策略 |
| 抽象操作与绑定分离 | 新增绑定不改语义，执行器不感知传输 | 绑定等价性测试成本高 |
| 任务状态 + 终态不可变 | 可追踪、可重放、可审计 | 修订必须开新任务，不能原地重启 |
| 有界队列 + 扇出 | 背压可见，多订阅实现简单 | 慢订阅者会拖慢生产者；跨进程要换消息总线 |
| 统一事件封装 | 流式与推送共用客户端解析 | 推送可靠性、顺序与去重需自建 |

最后一条经验：读 A2A 这类协议仓库，不要把 SDK 的类名当成协议本身。先读 proto 和操作语义，再读某个 SDK 如何落地；两者对不上时，以 proto 为准，并把差异记进自己的兼容性测试。

## 参考来源

### 目标仓库与核心源码

- [a2aproject/A2A](https://github.com/a2aproject/A2A)：协议规范、文档与规范性 proto 的主仓库。
- [specification/a2a.proto](https://github.com/a2aproject/A2A/blob/main/specification/a2a.proto)：唯一权威的数据模型、服务方法与 HTTP 注解。
- [docs/specification.md](https://github.com/a2aproject/A2A/blob/main/docs/specification.md)：操作语义、绑定规则、错误码与安全要求。
- [docs/topics/life-of-a-task.md](https://github.com/a2aproject/A2A/blob/main/docs/topics/life-of-a-task.md)：任务与上下文生命周期、终态不可变与并行跟进。
- [docs/whats-new-v1.md](https://github.com/a2aproject/A2A/blob/main/docs/whats-new-v1.md)：v0.3 到 v1.0 的破坏性变更与迁移清单。

### 相关高星 GitHub 仓库

- [a2aproject/a2a-python](https://github.com/a2aproject/a2a-python)：本文核对运行时行为的主要参考实现，含 `DefaultRequestHandler`、`TaskManager`、`ResultAggregator`、`EventQueue`。
- [a2aproject/a2a-js](https://github.com/a2aproject/a2a-js)：TypeScript 实现，三传输共用同一处理器，并提供持久化存储与插件示例。
- [a2aproject/a2a-go](https://github.com/a2aproject/a2a-go)：Go 实现，transport-agnostic handler 与多传输适配的对照样本。
- [a2aproject/a2a-tck](https://github.com/a2aproject/a2a-tck)：按 RFC 2119 级别组织的一致性测试套件，可用于上线前自检。
- [modelcontextprotocol/modelcontextprotocol](https://github.com/modelcontextprotocol/modelcontextprotocol)：MCP 规范仓库，用于对照“纵向工具集成”与“横向 Agent 协作”的边界。

### 相关深度文章与官方资料

- [Announcing the Agent2Agent Protocol (A2A)](https://developers.googleblog.com/en/a2a-a-new-era-of-agent-interoperability/)：首发公告，给出五条设计原则与早期生态背景。
- [A2A Protocol Ships v1.0](https://a2a-protocol.org/latest/blog/2026/03/12/a2a-protocol-ships-v10-production-ready-standard-for-agent-to-agent-communication/)：v1.0 发布说明，解释多绑定、多租户、签名卡片与迁移策略。
- [A New Chapter for A2A: Joining the Agentic AI Foundation](https://a2a-protocol.org/latest/blog/2026/08/27/a-new-chapter-for-a2a-joining-the-agentic-ai-foundation/)：治理归属与生态采用情况，明确 A2A 与 MCP 的分层关系。
- [A2A Protocol Specification](https://a2a-protocol.org/latest/specification/)：可浏览的规范站点，便于按章节核对字段与方法定义。
