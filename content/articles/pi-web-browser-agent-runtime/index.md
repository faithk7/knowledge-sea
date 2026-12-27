---
slug: pi-web-browser-agent-runtime
title: Pi Web：把 pi Coding Agent 托管进浏览器的会话运行时
summary: 从 agegr/pi-web 的真实源码出发，拆解浏览器事件流、进程内会话包装器、过期写者淘汰、MCP 懒连接与扩展 Web 卡片沙箱的协作边界。
topics:
- ai-coding
- open-source
tags:
- coding-agent
- architecture
- runtime
- streaming
language: zh
status: published
access: free
published_at: 2026-12-27T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/agegr/pi-web
  references:
  - https://deepwiki.com/agegr/pi-web
  generated_at: 2026-12-27T09:00:36.891Z
---

```mermaid
sequenceDiagram
  accTitle: 会话归属与文件写入边界
  participant N0 as "AgentSession"
  participant N1 as "Next.js 服务进程"
  participant N2 as "浏览器"
  participant N3 as "JSONL 文件"
  N0 ->> N1 : 留在服务进程
  N1 ->> N0 : 持有会话
  N1 ->> N2 : 展示与事件
  N2 ->> N1 : 输入
  N0 ->> N3 : 写回会话历史
```

Pi Web 不是把终端输出贴进网页的壳。它把 pi coding agent 的 `AgentSession` 留在 Next.js 服务进程里，让浏览器只负责展示、输入和事件消费；会话历史仍然写回 pi 自己的 JSONL 文件。理解这套系统，关键不在页面组件，而在“谁持有会话、谁有权写文件、断线后谁负责补齐状态”这三条边界。

## 核心结论

- ==浏览器不持有 AgentSession，只持有可重建的视图状态==。会话与工具执行都在服务进程内，由 `rpc-manager` 按 session id 注册和复用。
- ==Pi Web 内同一 session 文件只允许一个活跃写者==。写命令前会检查磁盘叶节点，发现 pi CLI 已经推进文件时，旧 wrapper 必须先被淘汰。
- ==SSE 只承诺增量，不承诺完整历史==。断线后靠 `connected` 快照与客户端补读恢复；慢客户端丢弃可重建 delta，积压超限则断开重连。
- ==扩展兼容优先于网页专属 API==。Web 卡片通过 pi 事件总线 claim 一个普通 custom UI 请求，再在沙箱 iframe 中运行；MCP 连接则推迟到 prompt 前，并允许 Stop 取消等待。

## 背景

pi 是终端里的 coding agent，把会话、模型配置、扩展与登录状态放在 `~/.pi/agent`，也可以用 `PI_CODING_AGENT_DIR` 改目录。Pi Web 复用这套目录，让浏览器成为同一会话的另一个入口。

但浏览器不是终端：一个服务进程要同时服务多个页面和多个会话，还要面对断线、慢客户端、外部 CLI 同时写文件，以及扩展 UI 的兼容约束。Pi Web 的架构几乎都是围绕这些约束展开的。

## 深入分析

## 系统全景

设想一个开发者同时在浏览器和 pi CLI 里打开同一个项目：他在网页里恢复一个会话、发送 prompt、观察工具输出；与此同时，CLI 可能又往同一个 session 文件追加了两轮对话。页面要在不丢失 CLI 结果的前提下继续工作。

```mermaid
flowchart TD
  accTitle: Pi Web 主运行链路的分层边界
  subgraph Browser[浏览器]
    UI([会话界面]):::entry
    Conn[事件连接]:::core
  end
  subgraph Server[Next 服务进程]
    API[Agent API]:::core
    RM[rpc-manager]:::core
    Wrap[会话包装器]:::core
    Stream[SSE 事件流]:::async
  end
  subgraph External[外部依赖]
    SDK[pi SDK]:::external
    Disk[(会话 JSONL)]:::store
  end
  UI --> API
  UI --> Conn
  API --> RM --> Wrap --> SDK
  Wrap --> Disk
  Wrap --> Stream
  Conn --> Stream
```

这张图里最重要的不是箭头数量，而是两条方向相反的责任链：命令从浏览器经 API 进入 `rpc-manager`，最终落到某个 `AgentSessionWrapper`；事件则从 wrapper 出发，经 SSE 回到浏览器。**会话包装器**是进程内唯一能执行 SDK 命令的对象；浏览器从不直接调用 `AgentSession`，它发的是命令 JSON，收到的是 `AgentWireEvent`。会话文件是磁盘上的持久历史，wrapper 只是进程内可丢弃的加速层；两者不能互相替代。`rpc-manager` 不是独立 RPC 服务，只是进程内的会话注册表。

::principle[会话文件是唯一事实源，内存包装器只是可丢弃的加速层]

扩展能力没有塞进这条主链，而是另开一层边界。**Web 卡片**跑在浏览器的 iframe 里，扩展代码和 MCP 传输留在服务端，文件访问则必须经过允许根校验。

```mermaid
flowchart TD
  accTitle: 扩展、MCP 与文件访问的边界
  subgraph Server[Next 服务进程]
    Wrap[会话包装器]:::core
    UIHost[扩展 UI 主机]:::core
    MCP[MCP 主机]:::core
    Files[文件 API]:::core
  end
  subgraph Browser[浏览器]
    Card[Web 卡片]:::entry
  end
  subgraph External[外部资源]
    MCPSrv[MCP 服务]:::external
    FS[(项目目录)]:::store
  end
  Wrap --> UIHost --> Card
  Wrap --> MCP --> MCPSrv
  Files --> FS
```

这条边界解释了为什么 Web 卡片不能直接读服务端状态：扩展的 `custom()` 请求先由 `ExtensionUiHost` 持有，页面只拿到经过事件流序列化的 `webCard` 描述；卡片的输入输出只能通过 `postMessage` 回到页面，再以 `custom_ui_result` 回到仍打开的请求。**MCP 主机**则只负责连接与工具注册，真正执行工具调用的是 pi SDK 与模型。

| 子系统 | 核心组件 | 主要功能 | 调用方与输入输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 浏览器接入层 | 会话 Hook、事件连接 | 展示 transcript、工具卡片、草稿；维护 EventSource、重连与补读 | 用户操作发出命令 POST；接收 `AgentWireEvent` 更新视图 | 页面内存中的消息、草稿、流式缓冲、连接状态 | `hooks/useAgentSession.ts`、`hooks/useSessionEventStream.ts`、`lib/agent-event-connection.ts` |
| 浏览器接入层 | Agent HTTP 与 SSE 路由 | 校验命令、冷启动或复用会话、建立 SSE、续租 | 输入命令 JSON、query 参数；输出 JSON 或 `text/event-stream` | 不持有业务状态，只转发与校验 | `app/api/agent/[id]/route.ts`、`app/api/agent/[id]/events/route.ts`、`app/api/agent/[id]/lease/route.ts` |
| 会话运行时 | 会话注册与生命周期 | 维护 wrapper registry、启动锁、关闭等待、空闲回收、过期淘汰 | API 与子代理控制器传入 sessionId、文件、cwd；返回 wrapper 或 refusal | 进程内 `globalThis.__piSessions` 与启动锁 | `lib/rpc-manager.ts` 的 `startRpcSession`、`evictStaleRpcSession`、`closingRpcSessionWait` |
| 会话运行时 | 会话包装器与扩展 UI | 适配 SDK 命令、维护运行与关闭状态、转发事件、托管扩展 UI 与 Web 卡片 claim | wrapper 的 `send` 接收命令；SDK 事件进入 listeners；扩展 `ctx.ui.*` 经 UI 主机发往页面 | wrapper 的 listeners、活跃工具、提示计数；UI 主机的 pending/active/claimed maps | `lib/agent-session-wrapper.ts`、`lib/extension-ui-host.ts`、`lib/web-plugins.ts`、`components/WebCardFrame.tsx` |
| 事件传输 | SSE 事件流 | 订阅 wrapper、发 `connected` 与快照、重放挂起请求、心跳、背压 | 输入 session promise 与请求信号；输出 `AgentWireEvent` 流 | 单连接内存队列与待合并工具更新，流关闭即释放 | `lib/agent-event-stream.ts`、`lib/agent-event-wire.ts`、`lib/agent-events.ts` |
| 工具与扩展 | MCP 主机 | prompt 前同步配置、注册变更、等待 direct 工具、记录连接状态、取消等待 | wrapper 调用 `prepareForPrompt`；SDK 扩展注册/注销 server | `McpHost.attempts`、`problems`、`loadedTools`、空闲计时器 | `lib/mcp-host.ts`、`lib/builtin-extensions.ts` |
| 安全边界 | 文件访问与路径安全 | 从会话 cwd 与项目根推导允许根；词法与真实路径双重校验；worktree 归组 | 文件树、预览、上传、worktree 路由传入路径与 sessionId；输出文件或 403/404 | 允许根集合的短缓存；不修改会话 | `lib/file-access.ts`、`lib/path-security.ts`、`app/api/files/[...path]/route.ts` |

划分职责的依据是“状态谁能丢、谁能写”：浏览器状态可重读，wrapper 可重建，会话文件才是事实源。因此 API 路由不持有会话，SSE 不持有历史，MCP 主机不持有模型上下文；合并边界会让断线、热重载和多标签产生分叉。

### 系统全景的设计与实践

- **核心设计**：把“命令入口、会话运行时、事件传输、持久历史”拆成不同生命周期；同一进程内协作，但不把它们合并成一个大对象。
- **必须守住的不变量**：浏览器不是事实源；wrapper 可丢弃；会话文件只能由当前持有叶节点的写者追加。
- **可迁移实践**：适用于“长生命周期执行器 + 多前端 + 共享持久化”的系统。代价是要处理过期实例和重连补偿；更简单的替代是单客户端独占进程，把会话对象直接放在请求处理器里。最小契约必须保留“按 id 取当前实例”和“写前检查持久版本”两点。
- **边界测试**：在服务端持有一个空闲 wrapper 时，用另一个进程向同一会话文件追加一条消息，再从网页发送写命令；预期旧 wrapper 被替换，新条目挂在新叶节点下，而不是旧叶节点下。

## 核心组件逐一拆解

在进入组件前，先看运行时最关键的几个类型。它们决定了谁能创建、谁只能转发、谁需要显式释放。

```mermaid
classDiagram
  accTitle: 会话运行时关键类型与依赖
  class AgentSessionWrapper {
    +inner AgentSessionLike
    +ui ExtensionUiHost
    +send(command)
    +onEvent(listener)
    +shutdown()
  }
  class ExtensionUiHost {
    +pendingUiRequests
    +activeCustomUis
    +claimedCustomUis
    +requestExtensionCustomUi()
  }
  class WebPluginHost {
    +getRegistrations()
    +onClaim(handler)
  }
  class McpHost {
    +sync()
    +prepareForPrompt(signal, wait)
    +dispose()
  }
  class AgentSessionLike {
    <<interface>>
    +subscribe(listener)
    +prompt(text, options)
    +dispose()
  }
  class AgentEventStreamSession {
    <<interface>>
    +onEvent(listener)
    +isStreaming
    +streamingMessage
  }
  class AgentEventConnection {
    +maintain(sessionId)
    +close(reason)
  }
  AgentSessionWrapper *-- ExtensionUiHost : 构造并持有
  AgentSessionWrapper o-- McpHost : 可选组合
  ExtensionUiHost o-- WebPluginHost : 可选组合
  AgentSessionWrapper ..> AgentSessionLike : 包装 SDK 会话
  AgentSessionWrapper ..> AgentEventStreamSession : 结构满足
  AgentEventConnection ..> AgentEventStreamSession : 经 SSE 消费
```

图中实线组合表示生命周期绑定：wrapper 构造时创建 `ExtensionUiHost`，关闭时一并取消 UI 与释放 MCP host；`WebPluginHost` 和 `McpHost` 是可选依赖，取决于会话是否加载对应扩展。`AgentEventStreamSession` 是 TypeScript 结构接口，`AgentSessionWrapper` 没有显式 `implements`，但 `onEvent`、`isStreaming`、`streamingMessage` 恰好满足它；这是源码里的结构匹配，不是继承关系。浏览器侧的 `AgentEventConnection` 只依赖 SSE 语义，不依赖服务端类。

```mermaid
classDiagram
  accTitle: 类型约束与运行时检查的分工
  class N0["运行时检查"]
  class N1["ServerAgentEvent"]
  class N2["AgentWireEvent"]
  class N3["COMMAND_RULES"]
  class N4["类型约束"]
  class N5["运行时状态"]
  N1 ..> N4 : 判别联合 编译期暴露
  N2 ..> N4 : 判别联合 编译期暴露
  N3 ..> N4 : 类型约束表驱动
  N5 ..> N0 : 并发、关闭、外部写入检查
```

哪些约束由类型保证，哪些靠运行时检查？`ServerAgentEvent` 与 `AgentWireEvent` 都是判别联合，SDK 字段改名会在编译期暴露；`COMMAND_RULES` 的只读/复制标记由类型约束表驱动。相反，`sessionReplacement`、`activeMutatingCommands`、`closing`、`isAlive()` 都是运行时状态，因为同一 session 的并发请求、关闭中的旧实例和外部文件写入不可能在类型层面证明。

```ts
// 源码：lib/agent-session-wrapper.ts，AgentSessionWrapper 构造（节选）
export class AgentSessionWrapper {
  readonly ui: ExtensionUiHost;
  private readonly mcpHost?: WrapperMcpHost;

  constructor(
    public readonly inner: AgentSessionLike,
    options: AgentSessionWrapperOptions = {},
  ) {
    // 生命周期绑定：UI 主机随包装器构造，关闭时一并取消挂起请求
    this.ui = new ExtensionUiHost({
      emit: (event) => this.emitPiWeb(event),
      isAlive: () => this._alive,
      webPlugins: options.webPlugins,
      rememberWebCards: options.rememberWebCards === true,
    });
    // MCP 主机可选：只有加载了内建 MCP 扩展的会话才持有
    this.mcpHost = options.mcpHost;
  }
}
```

注释为讲解补充。构造器只建立组合关系，不启动 MCP 连接；连接发生在 prompt 前的准备阶段，因此“拥有主机”和“已连接服务器”是两种状态。

### 子系统一：浏览器与接入层

浏览器接入层只做两件事：把用户操作翻译成命令，把服务端事件折叠成视图。它不缓存会话历史作为事实源，也不直接调用 SDK。

#### 组件：浏览器会话与事件连接

读图目标：看清一次“选中会话”如何从页面状态走到事件连接，以及断线时谁负责补读。

```mermaid
flowchart TD
  accTitle: 浏览器端事件连接的职责
  A([选中会话]):::entry --> B[会话 Hook]:::core
  B --> C[事件源连接]:::async
  C --> D{连接已就绪}:::core
  D -->|是| E[更新流式视图]:::ok
  D -->|否| F[等待快照重连]:::warn
  E --> H{收到结束事件}:::core
  H -->|是| G[(历史补读)]:::store
  H -->|否| E
```

`useAgentSession` 维护 transcript、草稿、工具状态与运行阶段；`useSessionEventStream` 只负责“要不要保持这条流、何时释放、重连后通知谁”；`AgentEventConnection` 负责 EventSource 的就绪握手、心跳 watchdog、重连调度和 `onResumed` 回调。连接收到 `connected` 时，页面会重置流式 UI 与工具时钟；如果服务端说仍在运行，则恢复运行状态并等待快照与重放。连接断开后，服务端只重放仍挂起的请求与当前流式消息，不重放任意历史事件，因此客户端必须通过 `onResumed` 重新读取会话历史。

```ts
// 源码：hooks/useSessionEventStream.ts，AgentEventConnection 的装配（节选）
if (!eventConnectionRef.current) {
  eventConnectionRef.current = new AgentEventConnection({
    createSource: (sid) => trackEventSource(
      "agent",
      new EventSource(`/api/agent/${encodeURIComponent(sid)}/events?holder=${encodeURIComponent(pageId())}&outputDeltas=1&deferImages=1`),
      sid,
    ),
    onEvent: (event) => callbacksRef.current.onEvent(event),
    // 断线重连后只发“补读”信号；遗漏的历史由会话 Hook 重新拉取
    onResumed: (sid) => {
      if (sessionHookMountedRef.current && sessionIdRef.current === sid) callbacksRef.current.onReattached(sid);
    },
    shouldMaintain: wantsEventStream,
    readinessTimeoutMs: EVENT_STREAM_READY_TIMEOUT_MS,
    reconnectDelayMs: EVENT_STREAM_RECONNECT_DELAY_MS,
    staleAfterMs: EVENT_STREAM_STALE_MS,
    onUnexpectedError: (error) => {
      console.error("Failed to maintain the agent event stream:", error);
    },
  });
}
```

```mermaid
sequenceDiagram
  accTitle: 重连时传输层与业务层如何分工
  participant N0 as "AgentEventConnection"
  participant N1 as "onResumed"
  participant N2 as "onReattached"
  participant N3 as "历史与状态"
  participant N4 as "页面"
  N0 ->> N1 : connected 后调用
  N0 ->> N2 : 重连后回调
  N2 ->> N3 : 读取历史与状态
  N3 ->> N4 : 补读校准完整内容
  N1 ->> N4 : 恢复骨架
```

注释为讲解补充。这段代码把“传输层重连”和“业务层补读”分开：`AgentEventConnection` 不解析 transcript，只在 `connected` 之后调用 `onResumed`；`onReattached` 才去读历史与状态。这样即使重连发生在流式回复中途，页面也能先用 `connected` 恢复骨架，再用历史补读校准完整内容。

**设计与实践**
- **核心设计**：页面只保存可重建视图；连接层只管理生命周期与重试；补读由会话 Hook 统一处理。
- **必须守住的不变量**：`connected` 之前不把旧流式缓冲当成完整结果；`session_ended` 之后不再重连同一 id。
- **可迁移实践**：适用于“长任务 + 增量事件 + 可重读快照”的前端。代价是要维护两套状态（连接态与业务态）；更简单的替代是短轮询。最小契约是“快照事件带运行状态”和“重连后提供补读入口”。
- **边界测试**：让服务端在工具执行中关闭 SSE，再恢复网络；预期客户端先收到新的 `connected`，随后触发一次历史补读，最终工具卡片不重复、不丢结果。

#### 组件：Agent HTTP 与 SSE 路由

读图目标：看清一个写命令进入服务端后，如何决定复用旧 wrapper 还是从文件启动。

```mermaid
flowchart TD
  accTitle: 写命令路由与会话复用
  A([POST 命令]):::entry --> B[校验并淘汰过期会话]:::core
  B --> C{已有存活包装器}:::core
  C -->|是| D[执行命令]:::core
  C -->|否| E[从文件启动]:::core
  E --> F{会话存在}:::core
  F -->|否| X([返回 404]):::danger
  F -->|是| D
  D --> G([返回 JSON]):::ok
```

`POST /api/agent/[id]` 先解析 JSON，再调用 `evictStaleRpcSession(id, body.type)`；只有非只读命令才会触发磁盘检查。之后若 `getRpcSession(id)` 返回存活 wrapper，就直接 `send(body)`；否则解析 session 文件并 `startRpcSession()`，再对新 wrapper 执行命令。`set_tools` 走单独分支，因为工具选择变化可能需要重建 wrapper。错误用 400/404/409 表示“请求不能按当前状态执行”，用 500 表示真正故障；路由只读取错误对象上的字段，不依赖 `instanceof`，因为 wrapper 可能来自另一个路由的打包产物。

```ts
// 源码：app/api/agent/[id]/route.ts，POST 处理（节选）
// 写命令前先淘汰落后于磁盘的包装器，避免把新条目挂成死分支
evictStaleRpcSession(id, body.type);

const existing = getRpcSession(id);
if (body.type === "set_tools") {
  const filePath = existing?.sessionFile || await resolveSessionPath(id) || undefined;
  if (!existing?.isAlive() && !filePath) {
    return NextResponse.json({ error: "Session not found" }, { status: 404 });
  }
  const changed = await setRpcSessionTools(id, filePath, toolNames);
  return NextResponse.json({ success: true, data: { sessionId: changed.sessionId, recreated: changed.recreated } });
}
if (existing?.isAlive()) {
  const result = await existing.send(body);
  promptAccepted = body.type === "prompt";
  return NextResponse.json({ success: true, data: result });
}

const filePath = await resolveSessionPath(id);
if (!filePath) {
  return NextResponse.json({
    error: "Session not found",
    ...(body.type === "prompt" ? { code: "prompt_rejected", accepted: false } : {}),
  }, { status: 404 });
}
const { session } = await startRpcSession(id, filePath, undefined, {
  ...(toolNames !== undefined ? { toolNames } : {}),
});
const result = await session.send(body);
```

```mermaid
sequenceDiagram
  accTitle: 提示提交与事件流如何分工
  participant N0 as "prompt POST 路由"
  participant N1 as "SSE"
  participant N2 as "预检"
  participant N3 as "前端"
  participant N4 as "草稿"
  N3 ->> N0 : 提交 prompt
  N0 ->> N2 : 执行预检
  N2 ->> N0 : 接受或入队
  N0 ->> N3 : 返回预检结果
  N0 ->> N3 : 返回 prompt_rejected
  N3 ->> N4 : 消息放回草稿
  N0 ->> N1 : 走独立 SSE
  N1 ->> N3 : 模型增量、工具调用、结束事件
```

注释为讲解补充。这里有一个容易忽略的细节：`prompt` 的 POST 返回只表示预检被接受或已进入队列，不表示整个 turn 完成；真正的模型增量、工具调用和结束事件走独立 SSE。若预检被拒绝，路由返回 `code: "prompt_rejected"`，前端据此把消息放回草稿，而不是把它当成网络错误。

**设计与实践**
- **核心设计**：HTTP 负责命令与状态查询，SSE 负责增量；路由只做编排，不把长任务塞进请求响应体。
- **必须守住的不变量**：写命令必须经过过期检查；`prompt` 的响应语义是“已接受”，不是“已完成”。
- **可迁移实践**：适用于“任务启动慢、执行时间长、结果流式返回”的接口。代价是客户端要处理两种通道；更简单的替代是让 POST 一直等到 turn 结束。最小契约是“接受确认带任务标识”和“独立事件流带可恢复快照”。
- **边界测试**：发送一个会阻塞在工具上的 prompt，POST 应立即返回接受；随后关闭 SSE 再重连，预期仍能读到当前流式消息和挂起扩展请求，而不是重新执行 prompt。

### 子系统一的设计与实践

- **核心设计**：浏览器只保存视图，接入层只做命令路由；连接生命周期与业务状态分开管理。
- **必须守住的不变量**：页面不直接调用 SDK；写命令先经过过期检查；POST 的接受语义与 SSE 的完成语义不混用。
- **可迁移实践**：适用于“前端多标签、后端长任务”的 Web Agent。代价是前后端都要维护重连与补读逻辑；更简单的替代是单页应用内嵌执行器。最小契约是“命令有明确接受/拒绝码”和“事件流可重新握手”。
- **边界测试**：同时打开两个标签页，在其中一个发送 prompt，在另一个刷新页面；预期两个页面都从同一会话事件流恢复运行状态，且不会重复提交命令。

### 子系统二：会话运行时

运行时子系统把 pi SDK 的会话对象包装成可注册、可关闭、可续租的实例。它不把“会话”当成一次请求，而是当成一个有生命周期的进程内资源。

#### 组件：会话注册与生命周期管理

读图目标：看清 `startRpcSession` 如何在并发请求、关闭中的旧实例和空闲回收之间做选择。

```mermaid
flowchart TD
  accTitle: 会话启动的复用与等待
  A([会话请求]):::entry --> B{有存活包装器}:::core
  B -->|是| C[复用实例]:::ok
  B -->|否| D{启动进行中}:::core
  D -->|是| E[共享启动 Promise]:::async
  D -->|否| F[等待旧实例释放]:::warn
  F --> G[打开文件并注册]:::core
```

`rpc-manager` 把 registry 和启动锁都挂在 `globalThis` 上，而不是模块级变量，这样 Next.js 热重载后同一 session 不会出现两个 wrapper。`startRpcSession` 先看 registry 是否有 `isAlive()` 实例，再看 `__piStartLocks` 是否有同 id 启动；如果旧 wrapper 正在关闭，则通过 `closingRpcSessionWait` 等它释放，再重新打开文件。关闭中的实例仍可能执行扩展的 `session_shutdown` 并向文件追加内容，提前打开同一路径会让新实例从旧叶节点分叉，所以等待不是保守，而是正确性要求。

```ts
// 源码：lib/rpc-manager.ts，startRpcSession（节选）
const existing = registry.get(sessionId);
if (existing?.isAlive()) return { session: existing, realSessionId: sessionId };

const inflight = locks.get(sessionId);
if (inflight) return inflight;

const closingWait = closingRpcSessionWait(sessionId);
if (closingWait) {
  // 关闭中的旧实例仍可能追加 session_shutdown 记录，等它释放后再打开文件
  const waiting = closingWait.then(() => {
    if (locks.get(sessionId) === waiting) locks.delete(sessionId);
    return startRpcSession(sessionId, sessionFile, cwd, options);
  });
  locks.set(sessionId, waiting);
  return waiting;
}

if (sessionFile && !existsSync(sessionFile)) {
  invalidateSessionPathCache(sessionId);
  invalidateSessionListCache();
  throw refusal("Session not found", 404);
}
```

```mermaid
flowchart TD
  accTitle: 旧实例清理如何避免误删新实例
  N0["旧实例"]
  N1["onDestroy"]
  N2["registry"]
  N3["删除条目"]
  N4["跳过删除"]
  N5["新实例"]
  N0 -->|"晚到清理"| N1
  N1 -->|"检查当前指向"| N2
  N2 -->|"仍指向自己"| N3
  N2 -->|"已指向新实例"| N4
  N4 -->|"保留新实例"| N5
```

注释为讲解补充。`closingRpcSessionWait` 的等待有上界：最多约为两次 shutdown deadline 加一秒，避免一个永不返回的 `dispose()` 让会话永远无法重启。等待超时后会记录警告并继续启动，这是“可用性优先于严格串行”的显式取舍。另一个细节是 `onDestroy` 只在 registry 仍指向自己时才删除条目，避免旧实例晚到的清理把新实例注销。

**设计与实践**
- **核心设计**：一个 session id 对应一个活跃 wrapper；启动、关闭、回收都由 registry 统一协调。
- **必须守住的不变量**：关闭中的旧实例在释放前仍拥有文件；新实例不能提前打开同一文件；启动锁要覆盖“等待旧实例”这段异步。
- **可迁移实践**：适用于“同一资源被多个请求复用，且资源关闭是异步”的服务。代价是要处理关闭等待与超时；更简单的替代是每次请求新建实例，但会丢失缓存与扩展状态。最小契约是“按 id 单飞启动”和“关闭开始即不可再接收新命令”。
- **边界测试**：让旧 wrapper 的 `session_shutdown` 钩子延迟 200 ms 再追加一条记录，同时发起新的启动请求；预期新 wrapper 在旧钩子完成后才打开文件，最终叶节点包含旧钩子写入的记录。

#### 组件：会话包装器与扩展 UI

读图目标：看清 `send()` 在进入具体处理器前，先经过哪些并发与生命周期闸门。

```mermaid
flowchart TD
  accTitle: 会话包装器的命令闸门
  A([收到命令]):::entry --> B[查命令规则]:::core
  B --> C{正在替换会话}:::core
  C -->|是| D[只读命令放行]:::warn
  C -->|否| E[等待扩展绑定]:::core
  D --> F[执行处理器]:::core
  E --> F
  F --> G([返回或发事件]):::ok
```

`AgentSessionWrapper.send()` 先查 `COMMAND_RULES`：哪些命令只读、哪些会复制会话、哪些需要等待扩展绑定。会话正在 fork/clone 时，写命令直接 409；复制类命令遇到另一个修改命令也在执行时 409。`prompt` 从到达时就开始计数，避免刚发出的 `!` 命令抢在 prompt 前面；只有真正进入 `runPrompt()` 后，才把到达计数转为待处理计数。`get_state` 不重置空闲计时器，否则状态轮询会让 Stop 后的强制清理永远无法触发。

```ts
// 源码：lib/agent-session-wrapper.ts，send（节选）
const rule = commandRule(type);
const allowedDuringReplacement = rule.readOnly === true;
if (this.sessionReplacement && !allowedDuringReplacement) {
  throw refusal("Session is being copied to a new session", 409);
}
if (rule.copiesSession && this.activeMutatingCommands > 0) {
  throw refusal(`Cannot ${type} while another session command is running`, 409);
}

const tracksMutation = !allowedDuringReplacement;
if (tracksMutation) this.activeMutatingCommands += 1;
let arrivingPrompt = type === "prompt";
if (arrivingPrompt) this.arrivingPromptCount += 1;

try {
  // 状态轮询不能推迟 Stop 后的强制回收
  if (type !== "get_state") this.resetIdleTimer();
  if (rule.waitsForExtensions) await this.waitForExtensionsBound();
  else if (type === "get_state") await this.waitForStateRead();
  // ...进入 prompt、abort、fork、bash 等具体处理器
} finally {
  promptCounted();
  if (tracksMutation) this.activeMutatingCommands = Math.max(0, this.activeMutatingCommands - 1);
}
```

```mermaid
sequenceDiagram
  accTitle: 扩展 UI 如何与页面交接
  participant N0 as "扩展"
  participant N1 as "pi 事件总线"
  participant N2 as "WebPluginHost"
  participant N3 as "ExtensionUiHost"
  participant N4 as "Pi Web 页面"
  N0 ->> N1 : 发布 tool-card
  N1 ->> N2 : 监听事件
  N2 ->> N3 : 转交 custom UI
  N3 ->> N4 : 呈现 custom UI
  N4 ->> N3 : 提交 custom_ui_result
  N3 ->> N0 : 回传 custom_ui_result
```

注释为讲解补充。包装器同时是扩展 UI 的宿主：`ExtensionUiHost` 持有 pending 请求、活跃 custom UI 和 claimed 请求，`WebPluginHost` 监听 pi 事件总线上的 `pi-web/v1/tool-card` 与 `pi-web/v1/claim-ui`。扩展不需要知道 Pi Web 的 React 组件，页面也不需要知道扩展的 TUI 组件；两者只通过事件和 `custom_ui_result` 交接。

| 命令 | 规则标记 | 主要效果 | 失败或边界 |
| --- | --- | --- | --- |
| `prompt`、`steer`、`follow_up` | `waitsForExtensions`、`carriesImages` | 启动或并入一次模型运行；可携带图片 | 会话替换中拒绝；MCP 等待被 Stop 中止时返回 409 |
| `fork`、`clone` | `copiesSession` | 复制当前会话到新文件 | 另一个修改命令执行中时返回 409 |
| `get_state`、`get_tools` 等 | `readOnly` | 返回状态或工具列表，不追加会话记录 | 不重置空闲计时器，避免推迟 Stop 的强制回收 |
| `abort`、`abort_bash` | 无只读标记 | 中止运行或 `!` 命令，并置强制回收标记 | 第三方 promise 不响应 abort 时，仍由一个空闲超时兜底 |

**设计与实践**
- **核心设计**：把“命令准入”和“命令执行”分开；准入只做规则检查与计数，执行交给具体处理器。
- **必须守住的不变量**：写命令不能在复制会话期间进入；`prompt` 的到达计数要覆盖预检等待；Stop 的强制清理不能被状态轮询推迟。
- **可迁移实践**：适用于“同一会话对象要同时服务多条控制命令”的运行时。代价是规则表与计数器要严格同步；更简单的替代是串行化所有命令，但会让 Stop 和状态查询被长任务阻塞。最小契约是“只读命令不推进写状态”和“关闭/替换期间拒绝写命令”。
- **边界测试**：在一个 fork 操作进行时同时发送 `get_state` 和 `prompt`；预期 `get_state` 仍可返回，`prompt` 返回 409 且不产生消息记录。

### 子系统二的设计与实践

- **核心设计**：registry 负责“找谁”，wrapper 负责“怎么执行”，扩展 UI 主机负责“谁在等用户回答”。
- **必须守住的不变量**：一个 session id 只有一个活跃 wrapper；关闭中的旧实例仍拥有文件；扩展请求在断线后仍可重放。
- **可迁移实践**：适用于“会话需要复用、关闭是异步、扩展需要跨页面恢复”的运行时。代价是生命周期状态多、关闭超时要设上界；更简单的替代是请求级会话对象。最小契约是“按 id 单飞启动”“关闭开始即失活”“挂起请求可重放”。
- **边界测试**：在扩展对话框等待回答时断开页面再重连，预期对话框重新出现；此时执行 Stop，预期对话框以取消结束，且会话没有继续运行。

### 子系统三：事件流、MCP 与安全边界

这一层处理三件容易被低估的事：慢客户端不能拖垮服务端内存；MCP 连接不能在每个会话启动时扇出；文件 API 不能变成整机磁盘浏览器。

#### 组件：SSE 事件流

读图目标：看清一条 SSE 流在客户端积压时，什么时候丢增量、什么时候断开。

```mermaid
flowchart TD
  accTitle: SSE 背压与断线边界
  A([订阅会话]):::entry --> B[先发 connected]:::core
  B --> C[重放挂起请求]:::core
  C --> D[发送流式快照]:::core
  D --> E{客户端积压}:::core
  E -->|高水位| F[丢弃可重建增量]:::warn
  E -->|超上限| G[断开并等待重连]:::danger
  E -->|正常| H[持续写入事件]:::ok
```

`createAgentEventStream` 先立即打开响应并写一个 SSE 注释，让代理或浏览器尽快拿到响应头；等会话 promise 就绪后，先订阅 `onEvent()`，再发 `connected`。`connected` 包含 `isStreaming` 和挂起的扩展 UI id；随后重放订阅时收到的扩展请求、当前 footer/header，以及正在流式回复的 `message_start` 快照。背压阈值有两个：队列超过 512 KB 时，只丢弃 `message_update` 中可重建的 `*_delta`、`tool_execution_update` 和 `bash_output`；超过 16 MB 时直接以错误结束流，让客户端重连并重新拿快照。`*_start` 与 `*_end` 永远不丢，因为客户端 reducer 需要它们创建和收尾内容块。

```ts
// 源码：lib/agent-event-stream.ts，enqueueText（节选）
const enqueueText = (text: string, options?: { droppable?: boolean }): boolean => {
  if (closed) return false;
  const desiredSize = controller.desiredSize;
  if (desiredSize === null) {
    cleanup(false);
    return false;
  }
  const queuedBytes = STREAM_HIGH_WATER_MARK_BYTES - desiredSize;
  // 可重建增量超过高水位后直接丢弃，后续 end 事件会用权威内容修复
  if (options?.droppable && queuedBytes > STREAM_HIGH_WATER_MARK_BYTES) {
    droppedEvents += 1;
    return false;
  }
  // 不可重建事件积压到上限就断开，让客户端重连并重新快照
  if (queuedBytes > backlogLimitBytes) {
    cleanup("error", new Error(`pi-web agent event stream closed: client backlog exceeded ${Math.round(backlogLimitBytes / 1024)} KB`));
    return false;
  }
  controller.enqueue(encoder.encode(text));
  return true;
};
```

```mermaid
flowchart TD
  accTitle: 哪些 SSE 事件可以丢弃
  N0["流式文本 delta"]
  N1["message_end 完整消息"]
  N2["工具部分输出"]
  N3["tool_execution_start"]
  N4["可丢弃"]
  N5["不可丢弃"]
  N1 -->|"替代 delta"| N0
  N0 -->|"可丢弃"| N4
  N2 -->|"可丢弃"| N4
  N3 -->|"丢失则卡片无法开始"| N5
```

注释为讲解补充。这套策略的关键是“事件是否可被后续事件修复”。流式文本的 delta 可以由 `message_end` 的完整消息替代；工具的部分输出可以由下一次更新或最终结果替代；但 `tool_execution_start` 如果丢了，客户端就不知道卡片何时开始。把可丢与不可丢分开，才能在慢链路上保持流不断，同时让内存有硬上限。

**设计与实践**
- **核心设计**：快照负责“当前状态”，增量负责“变化”；背压按可重建性分层处理。
- **必须守住的不变量**：`connected` 必须先于业务事件；`*_start`/`*_end` 不可丢；超过硬上限必须断开而不是无限缓存。
- **可迁移实践**：适用于“移动端或弱网消费长任务事件”的服务。代价是客户端必须实现补读与去重；更简单的替代是只发完整快照，但流量和延迟更高。最小契约是“每个事件标明是否可丢弃”和“重连后能拿到当前快照”。
- **边界测试**：让客户端停止读取，同时服务端持续发送大工具输出和流式 delta；预期 delta 被丢弃、流不立即断开；当不可重建事件也积压超过上限时，流以错误关闭，客户端重连后重新拿到快照。

#### 组件：MCP 主机

读图目标：看清 prompt 到来时 MCP 准备做了什么，以及哪些服务器会阻塞这次 prompt。

```mermaid
flowchart TD
  accTitle: prompt 前的 MCP 准备
  A([收到 prompt]):::entry --> B{已有运行}:::core
  B -->|是| C[跳过准备]:::warn
  B -->|否| D[同步配置并注册变更]:::core
  D --> E{等待 direct 工具}:::core
  E -->|超时| F[标记不再等待]:::warn
  E -->|就绪| G[启动运行]:::ok
  F --> G
  G --> H([模型调用工具]):::core
```

每个 wrapper 可选持有一个 `McpHost`。它不在构造时连接服务器，而是在 `runPrompt()` 里、真正调用 `inner.prompt()` 之前调用 `prepareForPrompt()`。主机先重新读取全局与项目 `mcp.json` 以及项目信任状态，只对配置发生变化的条目执行注册或注销；然后等待声明了 `direct` 工具、或需要恢复已加载工具的服务器，默认最多 10 秒。其他服务器在后台连接，工具通过 `codemode` 或 `tool_search` 按需等待。Stop 会 abort 这次等待，prompt 以 409 拒绝且不发送，客户端据此恢复草稿。绕过 wrapper 的 prompt 则由 `before_agent_start` 触发一次不等待的 `sync()` 兜底。

```ts
// 源码：lib/mcp-host.ts，waitForServers（节选）
private async waitForServers(signal: AbortSignal, wait: boolean): Promise<void> {
  const stopped = aborted(signal);
  await Promise.race([this.sync(), stopped]);
  if (signal.aborted || !wait) return;
  const connecting = [...this.attempts.values()].filter((attempt) =>
    (attempt.declaresTools || attempt.restoreTools !== undefined) && !attempt.settled && !attempt.waited);
  if (connecting.length === 0) return;
  const deadline = cancellableDelay(this.options.promptWaitMs);
  const timedOut = await Promise.race([
    Promise.all(connecting.map((attempt) => attempt.whenSettled())).then(() => false),
    deadline.promise.then(() => true),
    stopped.then(() => false),
  ]);
  deadline.cancel();
  // 已经等满一轮的服务器不再重复等待，工具到达后再进入可用集合
  if (timedOut) for (const attempt of connecting) attempt.waited = true;
}
```

注释已翻译。源码注释指出：`before_agent_start` 触发时还没有可用的 abort signal，`AgentSession.abort()` 无法取消准备。把等待放在 `inner.prompt()` 之前，Stop 才能中断它；代价是首次 prompt 可能被 direct 服务器拖慢。

**设计与实践**
- **核心设计**：MCP 连接是会话的可选资源，不是启动前提；准备阶段可取消，失败不自动重试。
- **必须守住的不变量**：没有 prompt 不连接；Stop 必须能结束等待并拒绝未发送的 prompt；失败的服务器不能在每个 prompt 上无条件重试。
- **可迁移实践**：适用于“外部工具多、启动成本高、会话数量大”的 Agent 服务。代价是首次使用有等待，且连接状态要与会话生命周期分开记录；更简单的替代是启动时全连，适合工具少、会话少的单用户场景。最小契约是“准备阶段可取消”和“配置未变不重复注册”。
- **边界测试**：让一个 direct MCP server 延迟 3 秒启动，在等待期间发送 Stop；预期 prompt 不发送、返回可识别的拒绝码，客户端保留草稿，下一次 prompt 仍会重新准备且不会重复注册同一配置。

#### 组件：文件访问与路径安全

读图目标：看清一次文件读取如何同时经过允许根、会话引用和真实路径校验。

```mermaid
flowchart TD
  accTitle: 文件读取的双重边界
  A([文件请求]):::entry --> B{允许根命中}:::core
  B -->|否| C{会话只读引用}:::core
  C -->|否| X[拒绝访问]:::danger
  C -->|是| D[单文件读取]:::warn
  B -->|是| E[解析真实路径]:::core
  E --> F{仍位于根内}:::core
  F -->|否| X
  F -->|是| G([返回内容]):::ok
  D --> G
```

`/api/files` 不是通用文件浏览器。允许根来自已有会话的 cwd、解析出的项目根，以及显式 `allowFileRoot()` 的目录；路由先做词法包含判断，再对已存在路径做 `realpath` 后的包含判断。请求路径若包含 `..` 段直接拒绝，因为 Node 的 `realpathSync` 会先折叠 `..` 再跟随链接，而文件系统是在跟随链接之后才应用 `..`，两者顺序不同会留下越界读取。若路径不在允许根内，但确实是某个会话引用过的文件，只允许读取单个文件，不允许列目录或 HTML 预览。

```ts
// 源码：app/api/files/[...path]/route.ts，GET（节选）
const filePath = filePathFromApiSegments(segments);
// 授权先折叠 ..，文件系统却在跟随链接后折叠，所以含 .. 的路径直接拒绝
if (hasParentDirectorySegment(filePath)) {
  return NextResponse.json({ error: "Access denied" }, { status: 403 });
}
// ...
const allowedRoots = await getAllowedFileRoots();
const allowedByRoot = isFilePathAllowed(filePath, allowedRoots);
const allowedBySessionReference =
  !allowedByRoot && type !== "list" && await isFilePathReferencedBySession(filePath, sessionId);
if (!allowedByRoot && !allowedBySessionReference) {
  return NextResponse.json({ error: "Access denied" }, { status: 403 });
}

const existingAuthorizationPath = stat ? filePath : path.dirname(filePath);
if (!allowedBySessionReference && !isExistingFilePathAllowed(existingAuthorizationPath, allowedRoots)) {
  return NextResponse.json({ error: "Access denied" }, { status: 403 });
}
```

```mermaid
flowchart TD
  accTitle: 路径双重校验如何拦截越界
  N0["文件请求"]
  N1["词法校验"]
  N2["会话引用例外"]
  N3["真实路径校验"]
  N4["列表和预览"]
  N5["单个文件读取"]
  N6["拒绝越界与歧义"]
  N7["拒绝符号链接逃逸"]
  N0 -->|"进入校验"| N1
  N1 -->|"命中例外路径"| N2
  N1 -->|"普通路径"| N3
  N1 -->|"越界或规范化歧义"| N6
  N2 -->|"仅允许单个文件读取"| N5
  N3 -->|"允许列表和预览"| N4
  N3 -->|"允许单个文件读取"| N5
  N3 -->|"符号链接逃逸"| N7
```

注释为讲解补充。这里的“双重校验”不是冗余：词法校验拦住明显越界和路径规范化歧义，真实路径校验拦住符号链接逃逸。两者之间还夹着会话引用例外，所以例外路径不能走列表和预览，只能读单个文件。允许根集合有 5 秒短缓存，新会话的 cwd 通过 `allowFileRoot()` 立即加入，避免新项目刚创建时文件请求 403。

**设计与实践**
- **核心设计**：文件 API 只服务已知项目；授权以真实路径为准，词法检查负责拒绝危险形态。
- **必须守住的不变量**：`..` 段、Windows 流语法、越界符号链接必须拒绝；会话引用例外不能扩大为目录浏览。
- **可迁移实践**：适用于“服务端代用户读写项目文件”的本地或远程 IDE。代价是每次读取都要做路径解析与真实路径校验；更简单的替代是只允许固定工作目录且禁用符号链接。最小契约是“授权前后各校验一次路径”和“真实路径仍在根内”。
- **边界测试**：在允许根内放一个指向 `/etc` 的符号链接，请求读取链接目标；预期词法检查可能通过，但 `realpath` 后的包含检查返回 403。

### 子系统三的设计与实践

- **核心设计**：事件流按“可重建性”管理内存；MCP 按“按需连接”管理外部资源；文件 API 按“允许根 + 真实路径”管理访问。
- **必须守住的不变量**：慢客户端不能无限占用服务端队列；没有 prompt 不启动 MCP 连接；任何文件读取都要经过允许根或受限会话引用。
- **可迁移实践**：适用于“单进程托管多会话、外部工具与本地文件并存”的 Agent 后端。代价是要维护更多状态机与校验点；更简单的替代是单会话进程加固定目录。最小契约是“流有硬上限”“准备阶段可取消”“文件授权以真实路径为准”。
- **边界测试**：同时制造慢 SSE 客户端、延迟 MCP server 和越界符号链接请求；预期慢流只丢可重建增量或断开重连，MCP 等待可被 Stop 取消，文件请求返回 403 且不泄露目标内容。

## 核心运行链路

下面四条时序分别覆盖冷启动、prompt 流式回传、外部 CLI 推进文件后的恢复和 SSE 断线补读。它们沿用全景图中的参与者名称，便于把组件表与运行过程对上。

### 链路一：冷启动会话并建立事件流

读图目标：看清一次“打开会话”如何在 API、注册表、文件和 wrapper 之间交接。

```mermaid
sequenceDiagram
  accTitle: 冷启动会话并建立事件流
  participant P as 页面
  participant A as Agent API
  participant R as rpc-manager
  participant W as 会话包装器
  participant D as 会话文件
  P->>A: POST 新会话
  A->>R: startRpcSession
  R->>D: 打开或创建
  R->>W: 构造并注册
  W-->>R: 会话就绪
  R-->>A: session
  A-->>P: sessionId
  P->>A: GET 事件流
  A->>R: 取存活包装器
  R-->>A: wrapper
  A-->>P: SSE connected
```

冷启动时，`startRpcSession` 打开或创建 session 文件，构造 `AgentSessionWrapper`，注册到 `globalThis.__piSessions`，然后启动 wrapper 与扩展绑定。新会话的 id 可能由 pi 在构造时生成，所以 `/api/agent/new` 会返回 `realSessionId`，页面用这个 id 再建立事件流。事件流路由优先取已存活 wrapper；没有才解析文件并启动。`connected` 是“会话已订阅、快照已准备”的信号，不是 HTTP 响应头到达的信号。

```ts
// 源码：app/api/agent/new/route.ts，POST 处理（节选）
const tempKey = `__new__${randomUUID()}`;
const { session, realSessionId } = await startRpcSession(tempKey, "", cwd, {
  ...(toolNames ? { toolNames } : {}),
  ...(provider && modelId ? { initialModel: { provider, modelId } } : {}),
  ...(explicitThinkingLevel ? { thinkingLevel: explicitThinkingLevel } : {}),
});
// 新目录立即加入允许根，避免文件 API 在缓存过期前返回 403
allowFileRoot(cwd);
invalidateSessionListCache();
const state = await session.send({ type: "get_state" }) as {
  model?: { id: string; provider: string };
  thinkingLevel?: string;
};
if (promptCommand.type === "ensure_session") {
  return NextResponse.json({
    success: true,
    sessionId: realSessionId,
    data: null,
    model: state.model ? { provider: state.model.provider, modelId: state.model.id } : null,
    thinkingLevel: state.thinkingLevel,
  });
}
const result = await session.send(promptCommand);
```

注释为讲解补充。`tempKey` 只用于并发启动合并，返回的 `realSessionId` 才是后续 HTTP 与 SSE 的会话键。

### 链路二：prompt 接受与流式事件回传

读图目标：看清为什么 POST 很快返回，而完整回复必须从 SSE 与历史读取两处拼起来。

```mermaid
sequenceDiagram
  accTitle: prompt 接受与流式回传
  participant P as 页面
  participant A as Agent API
  participant W as 会话包装器
  participant S as pi SDK
  participant E as SSE 流
  P->>A: POST prompt
  A->>W: send prompt
  W->>S: prompt
  S-->>W: preflight accepted
  W-->>A: accepted
  A-->>P: 返回接受结果
  S-->>W: message_update
  W->>E: 转发 wire 事件
  E-->>P: 流式增量
  S-->>W: agent_end
  W->>E: 结束事件
  E-->>P: agent_end
  P->>A: 读取会话历史
  A-->>P: 归一化消息
```

`runPrompt` 在 `inner.prompt()` 的 `preflightResult` 回调里接受提交，随后 POST 就能返回；模型生成、工具执行和结束事件通过 wrapper 的订阅进入 SSE。`agent_end` 到达后，页面结束当前流式块并重新读取会话历史与状态，校准模型、usage、扩展显示和队列消息。这个设计把“提交确认”和“结果完成”拆开，避免一个长 turn 占住 HTTP 请求，也让刷新页面后可以从会话文件恢复。

```ts
// 源码：lib/agent-session-wrapper.ts，runPrompt（节选）
const prompt = this.inner.prompt(promptMessage, {
  ...(promptImages?.length ? { images: promptImages } : {}),
  ...(streamingBehavior ? { streamingBehavior } : {}),
  source: "rpc",
  // 同步校验与扩展 preflight 接受后才确认提交；rejected 不会走到这里
  preflightResult: (disposition) => {
    if (disposition === "started") this.recordModelOnBranch();
    acceptPreflight();
  },
});
// ...
await preflight;
return parked ? { queued: true } : null;
```

注释已翻译。`preflightResult` 只确认接受；真正的完成信号是后续 SSE 的 `agent_end` 或 `agent_settled`。

### 链路三：外部 CLI 推进文件后的恢复

读图目标：看清旧 wrapper 落后于磁盘时，写命令如何避免把 CLI 的新分支写成死分支。

```mermaid
sequenceDiagram
  accTitle: 外部写入后的过期包装器恢复
  participant P as 页面
  participant A as Agent API
  participant R as rpc-manager
  participant W as 旧包装器
  participant D as 会话文件
  participant W2 as 新包装器
  P->>A: POST 写命令
  A->>W: evictStaleRpcSession
  W->>D: 读取最新条目 id
  D-->>W: 返回新 id
  W->>W: destroy 旧实例
  A->>R: startRpcSession
  R->>D: 从文件末尾打开
  R->>W2: 注册新实例
  A->>W2: send 命令
  W2->>D: 追加到新叶节点
```

`evictIfDiskAhead()` 先确认 wrapper 存活且不在运行，再从文件尾部读最新 **entry id**（叶节点标识）；如果这个 id 在 wrapper 的内存索引里不存在，就说明另一个 pi 进程追加过内容，旧 wrapper 必须销毁。随后 `startRpcSession` 重新打开文件，新 wrapper 的叶节点就是 CLI 的最后一条记录，写命令自然挂在新分支上。只读命令不会触发淘汰，因为状态查询不写文件，重建只会丢掉扩展的临时覆盖层。这个恢复路径的测试在 `app/api/agent/stale-wrapper.integration.test.mjs` 中，用真实 `SessionManager` 模拟 CLI 追加两轮后再从网页重命名。

```ts
// 源码：lib/rpc-manager.ts 与 lib/session-reader.ts（节选）
export function evictStaleRpcSession(sessionId: string, commandType: string): boolean {
  // 只读命令不写文件，保留包装器及其扩展临时状态
  if (isReadOnlyCommand(commandType)) return false;
  return getLiveRpcSession(sessionId)?.evictIfDiskAhead() === true;
}

export function readLatestSessionEntryId(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  let lines: string[];
  try {
    // 有界尾部读取，避免为一次过期检查扫描整个大文件
    lines = readBoundedTailLines(filePath, SESSION_TAIL_PROBE_MAX_BYTES);
  } catch {
    return undefined;
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entryId = readEntryId(lines[index]);
    if (entryId) return entryId;
  }
  return undefined;
}
```

注释已翻译。`readLatestSessionEntryId` 从有界尾部读取，尾部是半写入行时退回上一条有效记录。

### 链路四：SSE 断线后的快照与补读

读图目标：看清连接中断后，页面如何用快照和历史补读恢复。

```mermaid
sequenceDiagram
  accTitle: SSE 断线后的快照与补读
  participant P as 页面
  participant C as 事件连接
  participant S as SSE 流
  participant W as 会话包装器
  P->>C: 打开事件源
  C->>S: GET 事件流
  S->>W: 订阅并取快照
  W-->>S: 挂起请求与流式消息
  S-->>C: connected 与快照
  C-->>P: 重置流式状态
  Note over C,S: 断线期间事件不保留
  C->>S: 重连
  S-->>C: connected 与当前快照
  C->>P: 触发历史补读
```

服务端只重放仍挂起的请求和当前流式快照，不重放任意历史事件；客户端在 `onResumed` 后补读会话历史。`AgentEventConnection` 用 `lostSessionId` 记住“曾经 ready 后掉线的会话”，只在下次 `connected` 时触发补读；主动关闭，例如切换会话、释放隐藏页流或收到 `session_ended`，不会触发补读。这个边界意味着断线期间的完整结果和结束事件必须靠补读拿回，不能假设 SSE 会自动补齐。

```ts
// 源码：lib/agent-event-connection.ts，断线补读（节选）
readAgain(sessionId: string): void {
  this.lostSessionId = sessionId;
  const connection = this.current;
  if (connection?.sessionId !== sessionId || !connection.attempt.ready || connection.readTriedAgain) return;
  connection.readTriedAgain = true;
  setTimeout(() => {
    if (this.current === connection) this.resumeLost(sessionId);
  }, this.options.reconnectDelayMs);
}

private resumeLost(sessionId: string): void {
  if (this.lostSessionId !== sessionId) return;
  this.lostSessionId = null;
  this.options.onResumed?.(sessionId);
}
```

注释为讲解补充。`resumeLost` 只在 `lostSessionId` 匹配时触发一次回调，随后清空，避免重复补读。

### 失败与恢复边界

- **事件流断开**：服务端只重放仍挂起的请求和当前流式快照；客户端在 `onResumed` 后补读历史。没有证据表明服务端会回放任意历史事件，因此不能假设断线期间的事件会自动补齐。
- **Stop 无法取消第三方 promise**：源码把 Stop 记为 `forceShutdownOnIdle` 并启动强制空闲计时器，即使运行尚未结束也会在一个空闲超时后回收 wrapper，避免永不返回的扩展/工具让会话永久存活。
- **MCP 准备期间 Stop**：`prepareForPrompt` 接收 abort signal；Stop 会中止等待，prompt 未发送并以 409 返回，客户端恢复草稿。
- **扩展 Web 卡片失败**：卡片未在 5 秒内 ready、模块加载失败或运行时报错时，页面回退到扩展自己的 TUI 面板，并把仍打开的请求交回面板队列；不是让请求永久悬挂。

## 关键机制与设计取舍

以下分析以源码和仓库内 `docs/agents` 为准；“设计意图”是基于约束的推断，不等同于作者原话。

### 机制：单写者与过期包装器淘汰

读图目标：看清一个 session wrapper 从启动到关闭、被淘汰的状态边界。

```mermaid
stateDiagram-v2
  accTitle: 会话包装器的生命周期与淘汰边界
  [*] --> 启动中
  启动中 --> 存活: 注册完成
  启动中 --> 启动失败: 打开失败
  启动失败 --> 启动中: 下次请求
  存活 --> 关闭中: 空闲超时
  存活 --> 关闭中: 磁盘领先
  存活 --> 关闭中: Stop 强制
  关闭中 --> 已释放: 释放完成
  已释放 --> 启动中: 下次请求
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 启动中 | 收到会话请求且没有存活实例 | 启动锁按 session id 单飞；文件可能在等待旧实例释放后才打开 | 共享同一个启动 Promise；不重复构造 |
| 启动失败 | 文件缺失、构造或初始化抛错 | 不注册 wrapper；错误返回调用方 | 修复文件或配置后重新请求 |
| 存活 | 注册完成 | 可接收命令；空闲计时器随命令和事件重置 | 读写命令、续租、事件订阅 |
| 关闭中 | 空闲超时、Stop 强制、磁盘领先 | `isAlive()` 立即为 false；旧实例仍可能执行 `session_shutdown` 并追加文件 | 不再接收新命令；新启动等待释放 |
| 已释放 | dispose 完成或超时 | 从 registry 注销；旧清理不能误删新实例 | 下次请求重新启动 |

这个状态机的核心不是“何时关闭”，而是“关闭开始后谁还拥有文件”。`isAlive()` 在 `shutdown()` 一开始就变 false，路由不会再向它发命令；但旧实例的扩展钩子可能还没跑完，仍会向 JSONL 追加记录。因此 `startRpcSession` 必须等 `closingRpcSessionWait`，否则新实例会打开一个尚未定稿的文件。空闲计时器与页面 lease 也按同一原则设计：页面每 30 秒续租一次，续租只重置一个空闲倒计时，不另建 lease 记录；关闭标签页后，会话在最后一次续租加一个 idle timeout 后被回收。

::warning[关闭中的旧实例仍可能追加文件，新实例必须等待释放]

```ts
// 源码：lib/agent-session-wrapper.ts，evictIfDiskAhead 与空闲计时（节选）
evictIfDiskAhead(): boolean {
  if (!this.isAlive() || this.isRunning()) return false;
  const diskLatestId = readLatestSessionEntryId(this.sessionFile);
  if (!diskLatestId || this.inner.sessionManager.getEntry(diskLatestId)) return false;
  // 读文件与销毁之间可能刚好有 prompt 开始，必须再查一次
  if (this.isRunning()) return false;
  this.destroy();
  invalidateSessionListCache();
  return true;
}

private resetIdleTimer(): void {
  if (!this._alive) {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleDeadlineAt = null;
    return;
  }
  this.releaseForcedShutdownOnceStopped();
  // Stop 已经启动强制回收后，后续命令不能把截止时间往后推
  if (this.forceShutdownOnIdle && this.forcedIdleTimerArmed) return;
  if (this.idleTimer) clearTimeout(this.idleTimer);
  const timeoutMs = SESSION_IDLE_TIMEOUT_MS
    || (this.forceShutdownOnIdle ? DEFAULT_SESSION_IDLE_TIMEOUT_MS : 0);
  // ...
}
```

两次检查 `isRunning()` 不是重复：第一次快速拒绝，第二次防止读文件期间刚好开始运行。Stop 的强制计时器也一样，`forcedIdleTimerArmed` 置位后，后续命令不能推迟它，否则反复 Stop 或刷新会让无法 unwind 的运行一直活着。

### 机制：SSE 背压与可重建事件

读图目标：看清客户端不读时，事件流如何区分“可丢增量”和“必须断开”的积压。

```mermaid
flowchart TD
  accTitle: SSE 写入时的背压分支
  A([写入事件]):::entry --> B{可重建增量}:::core
  B -->|是| C{队列超水位}:::core
  C -->|是| D[丢弃该增量]:::warn
  C -->|否| E[写入队列]:::ok
  B -->|否| F{队列超上限}:::core
  F -->|是| G[断开连接]:::danger
  F -->|否| E
```

背压只决定“这条连接还能不能继续写”，不改变会话本身的运行；流被断开后，wrapper 仍在执行，客户端重连时会收到 `connected` 与当前快照。真正丢失的是断线期间已经发送的完整结果和结束事件，恢复由 `AgentEventConnection` 的 `onResumed` 触发历史补读完成，详见链路四。

```ts
// 源码：lib/agent-event-stream.ts，可丢弃事件判定（节选）
function isDroppableEvent(event: AgentWireEvent): boolean {
  if (event.type === "tool_execution_update" || event.type === "bash_output") return true;
  if (event.type !== "message_update") return false;
  const update: unknown = event.assistantMessageEvent;
  return typeof update === "object"
    && update !== null
    && typeof (update as { type?: unknown }).type === "string"
    && (update as { type: string }).type.endsWith("_delta");
}
```

只丢可重建事件的原因：`*_delta` 只延长当前块，`message_end` 会用权威内容替换；`tool_execution_update` 与 `bash_output` 会被下一次更新或最终结果覆盖。`*_start`/`*_end` 是 reducer 创建和收尾块的必要事件，丢了会让 UI 停在运行中或无法生成卡片。

### 机制：扩展 Web 卡片的 claim 与沙箱桥

读图目标：看清一个扩展的 `ctx.ui.custom()` 如何被 claim 成网页卡片，以及回答如何回到扩展。

```mermaid
sequenceDiagram
  accTitle: Web 卡片的 claim 与回答路径
  participant E as 扩展
  participant B as 会话事件总线
  participant H as 扩展 UI 主机
  participant W as 会话包装器
  participant P as 页面
  participant F as 沙箱 iframe
  E->>B: claim-ui
  B->>H: 同步回调
  H->>W: 绑定当前 custom 请求
  W-->>P: 事件流带 webCard
  P->>F: 加载模块并初始化
  alt 卡片就绪
    F-->>P: 提交回答
    P->>W: custom_ui_result
    W-->>E: done 结果
  else 卡片失败
    F-->>P: 报错
    P->>H: 回退 TUI 面板
  end
```

**claim**（卡片认领）的准确性依赖 pi 事件总线的同步语义：`requestExtensionCustomUi()` 在调用扩展的 `custom()` 工厂时设置 `claimingCustomUiId`，工厂同步执行 `pi.events.emit("pi-web/v1/claim-ui", ...)`，host 的回调立即把 claim 绑到当前请求。claim 只被接受三类情况：确实有 custom 请求正在打开；工具调用属于 `activeToolEvents` 且该工具注册了卡片；命令卡片在对应命令处理器的作用域内，且模块路径在该扩展自己的目录里。随后请求仍是普通的 pending custom UI 请求，因此断线可重放、Stop 会以 `undefined` 结束它、第二个页面也能收到。

```ts
// 源码：lib/extension-ui-host.ts，claimCustomUiForWebCard（节选）
private claimCustomUiForWebCard(claim: WebCardClaim): void {
  const id = this.claimingCustomUiId;
  if (!id) return;
  if ("toolCallId" in claim) {
    const toolName = this.options.toolNameOfCall(claim.toolCallId);
    if (toolName === undefined || !this.getWebCards().has(toolName)) return;
    this.claimedCustomUis.set(id, { toolCallId: claim.toolCallId });
    return;
  }
  const scope = this.options.commandScope();
  if (!scope) return;
  const card = resolveWebCardModule(scope.command.sourceInfo, claim.entry);
  if (!card) return;
  this.claimedCustomUis.set(id, {
    card,
    placement: claim.placement,
    ...(claim.props ? { props: claim.props } : {}),
    ...(claim.onMessage ? { onMessage: claim.onMessage } : {}),
  });
}
```

::warning[卡片运行在不透明源 iframe 中，不能读取父页面 DOM]

```mermaid
flowchart TD
  accTitle: Web 卡片如何受限加载
  N0["WebCardFrame"]
  N1["桥接壳"]
  N2["卡片模块"]
  N3["父页面"]
  N4["回退"]
  N0 -->|"srcDoc 加载"| N1
  N1 -->|"blob URL 导入"| N2
  N2 -->|"仅接受 contentWindow 来源"| N0
  N2 -->|"回答限 64K 字符"| N0
  N1 -->|"不透明源隔离父页面"| N3
  N0 -->|"5 秒未 ready 回退"| N4
```

注释已翻译。`WebCardFrame` 用 `srcDoc` 加载桥接壳，再从 blob URL 导入卡片模块；iframe 只有 `sandbox="allow-scripts"`，没有 `allow-same-origin`，源是不透明的，卡片读不到父页面 DOM、cookie 或同源存储。消息只接受该 iframe `contentWindow` 的来源，回答按序列化长度限 64K 字符，5 秒未 ready 就回退。

```tsx
// 源码：components/WebCardFrame.tsx，消息校验与 iframe（节选）
const onFrameMessage = (event: MessageEvent) => {
  // 只接受当前 iframe 发来的消息；不透明源不能靠 origin 判断
  if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
  const message = parseWebCardFrameMessage(event.data);
  if (!message) return;
  switch (message.type) {
    case "pi-web-card:ready":
      setReady(true);
      break;
    case "pi-web-card:answer": {
      const id = requestIdRef.current;
      if (id) onAnswer(id, message.cancelled ? undefined : message.value);
      break;
    }
  }
};
// ...
<iframe
  ref={frameRef}
  title={title}
  srcDoc={shell}
  sandbox="allow-scripts"
  onLoad={() => setFrameLoaded(true)}
/>
```

注释已翻译。这个设计不扩扩展 API：扩展仍只调用 `ctx.ui.custom()` 与 `pi.events`，CLI 继续渲染 TUI；Pi Web 只多听两个 `pi-web/v1/*` 消息。代价是卡片模块必须是单文件，TypeScript 只能类型擦除，卡片也不能直连服务端，必须经页面消息桥。

### 机制：MCP 的 prompt 前准备与可取消等待

读图目标：看清 MCP 准备与 Stop 的竞态，以及为什么等待必须放在 `inner.prompt()` 之前。

```mermaid
sequenceDiagram
  accTitle: MCP 准备阶段与 Stop 取消
  participant P as 页面
  participant W as 会话包装器
  participant H as MCP 主机
  participant S as MCP 服务
  P->>W: prompt
  W->>H: prepareForPrompt
  H->>S: 连接 direct 服务
  alt 服务就绪
    S-->>H: tools ready
    H-->>W: 继续
    W-->>P: 接受 prompt
  else Stop 到达
    P->>W: abort
    W->>H: abort signal
    H-->>W: 等待结束
    W-->>P: 409 并保留草稿
  end
```

MCP host 的 `prepareForPrompt(signal, wait)` 把同步配置与等待分成两步：`sync()` 先按配置差异注册/注销服务器，`waitForServers()` 再等待 `direct` 或需恢复工具的服务器，等待有 10 秒上限且与 abort signal 竞速。Stop 到达时，wrapper 先 abort 这个 signal，并等待 `mcpPromptWait.done`，然后才继续执行 pi 的 abort；因此不会出现“prompt 已经进入模型运行，但 Stop 还在等 MCP”的错位。失败的 server 不会在下次 prompt 被无条件重试；只有配置变化、扩展自身重连、reload、idle release 或 Settings 里对该条目测试成功并触发 `onMcpTestConnected`，才会重新注册。

```ts
// 源码：lib/agent-session-wrapper.ts，runPrompt 中的 MCP 准备（节选）
const mcpPreparation = this.mcpHost && !this.inner.isStreaming
  ? mcpPromptPreparation(typeof command.message === "string" ? command.message : "", this.extensionCommandCandidates())
  : "none";
if (this.mcpHost && mcpPreparation !== "none") {
  const controller = new AbortController();
  const waited = this.mcpHost.prepareForPrompt(controller.signal, { wait: mcpPreparation === "wait" })
    .catch((error: unknown) => {
      console.error("[pi-web] MCP servers could not be prepared:", error instanceof Error ? error.message : error);
    })
    .then(() => {
      if (!controller.signal.aborted) return;
      // Stop 已到达：prompt 不再发送，让客户端把消息放回草稿
      finishPrompt();
      throw refusal(MCP_WAIT_STOPPED_MESSAGE, 409);
    });
  const wait = { controller, done: waited.then(() => undefined, () => undefined) };
  this.mcpPromptWait = wait;
  try {
    await waited;
  } finally {
    if (this.mcpPromptWait === wait) this.mcpPromptWait = null;
  }
}
```

```mermaid
flowchart TD
  accTitle: MCP 启动连接如何折中
  N0["会话启动"]
  N1["连全部 MCP server"]
  N2["十几个 stdio 子进程"]
  N3["模型调用时才连"]
  N4["direct 工具赶不上"]
  N5["prompt 前等待"]
  N6["只等 direct/需恢复服务器"]
  N7["before_agent_start"]
  N0 -->|"每个会话启动都连"| N1
  N1 -->|"启动十几个子进程"| N2
  N0 -->|"完全懒到模型调用"| N3
  N3 -->|"direct 工具赶不上"| N4
  N0 -->|"启动阶段零连接"| N5
  N5 -->|"只等指定服务器"| N6
  N5 -->|"绕过 wrapper 时不等待"| N7
```

注释为讲解补充。取舍是首次 prompt 的延迟换启动阶段零连接：若每个会话启动都连所有 MCP server，浏览十几个会话就会启动十几个 stdio 子进程；若完全懒到模型调用时再连，direct 工具又可能赶不上本次请求。折中方案是只在 prompt 前等待，且只等 direct/需恢复工具的服务器；`before_agent_start` 另有不等待的同步，覆盖绕过 wrapper 的 prompt。

### 机制与设计取舍的边界

- **哪些是源码事实**：状态字段、超时值、背压阈值、claim 校验、MCP 等待位置与 Stop 处理都能在对应文件中直接找到；测试也覆盖了过期 wrapper、SSE 背压、重连快照和 Web 卡片集成。
- **哪些是设计推断**：例如“把等待放在 prompt 前是为了让 Stop 可取消”有源码注释直接支撑；“单进程托管是为了避免每个会话一个进程”是结合启动成本与实现方式作出的架构解释，不是作者原话。文中没有把这类推断写成作者声明。
- **仍未展开的部分**：模型登录与 provider 凭证加载、完整扩展对话框、Git worktree 的所有操作、子代理调度细节未在本文逐符号展开；它们有独立的 `docs/agents` 主题文档，读者可按组件表继续追踪。

## 实践建议与设计启示

### 接入与部署边界

读图目标：看清浏览器、Next 服务、agent 目录、项目目录与外部服务之间的真实边界。

```mermaid
flowchart TD
  accTitle: 本地部署与进程边界
  subgraph Client[浏览器]
    UI[Pi Web 页面]:::entry
  end
  subgraph Host[本机或容器]
    Web[Next 服务]:::core
    Agent[(pi agent 目录)]:::store
    Project[(项目目录)]:::store
  end
  subgraph Remote[外部服务]
    LLM[模型提供方]:::external
    MCPS[MCP 服务]:::external
  end
  UI -->|请求与事件| Web
  Web --> Agent
  Web --> Project
  Web --> LLM
  Web --> MCPS
```

Pi Web 与 pi CLI 共享 `~/.pi/agent` 或 `PI_CODING_AGENT_DIR` 下的会话、模型、设置和登录状态；项目目录是工具读写和文件 API 的根；模型请求与 MCP 连接从服务端发出。默认只绑定 `127.0.0.1:30141`，远程访问需要密码并配合 HTTPS 反向代理；密码本身不加密连接。部署时不要把项目目录挂到容器里却忘了 agent 目录，否则会话和登录状态不会与宿主 pi 共享。

```bash
# 本地只监听回环地址，默认端口 30141
npx @agegr/pi-web@latest --no-open

# 与已有 pi CLI 共享同一个 agent 目录
PI_CODING_AGENT_DIR="$HOME/.pi/agent" \
  npx @agegr/pi-web@latest --port 30141

# 远程访问：只在可信网络使用，外层加 HTTPS 反向代理
PI_WEB_PASSWORD='替换为长随机密码' \
  npx @agegr/pi-web@latest --hostname 0.0.0.0
```

注释为讲解补充。命令来自仓库 README 的启动方式；密码示例仅作占位。生产环境还需要按实际反向代理设置 `PI_WEB_ALLOWED_HOSTS`，用 `PI_WEB_IDLE_TIMEOUT_MS` 调整空闲回收，用 `PI_WEB_SHUTDOWN_DEADLINE_MS` 限制扩展关闭钩子时长。

### 选型：本地、远程还是容器

读图目标：按使用范围与隔离需求选择部署形态，而不是先选技术栈。

```mermaid
flowchart TD
  accTitle: 部署形态的选择条件
  A([准备部署]):::entry --> B{只在本机使用}:::core
  B -->|是| C[桌面应用或 npm]:::ok
  B -->|否| D{需要容器隔离}:::core
  D -->|是| E[Docker 并挂载目录]:::core
  D -->|否| F[反向代理加密码]:::warn
```

- **单机自用**：桌面应用或 `npx` 最省事；文件访问默认只覆盖已知项目。
- **多设备访问**：需要 `PI_WEB_PASSWORD`、反向代理 HTTPS 和可信网络；密码不是加密层。
- **容器隔离**：把 agent 目录与项目目录显式挂载；容器内路径与宿主路径不同，会话 cwd 必须对容器可见。
- **多标签/HTTP/1.1**：浏览器对同一源最多 6 个连接，Pi Web 会在页面隐藏一段时间后释放空闲 SSE；如果仍经常排队，考虑 HTTP/2 反向代理。

### 排障：先看症状，再查边界

读图目标：把常见症状映射到可检查的边界，而不是先重启服务。

```mermaid
flowchart TD
  accTitle: 页面异常的分诊路径
  A([页面异常]):::entry --> B{现象是什么}:::core
  B -->|流不更新| C[检查心跳与断线]:::warn
  B -->|会话回退| D[检查外部 CLI 写入]:::warn
  B -->|卡片空白| E[检查卡片模块与 CSP]:::warn
  C --> F[查看 Debug 流状态]:::core
  D --> G[强制读取并重建包装器]:::core
  E --> H[回退面板并看扩展错误]:::core
```

- **流不更新**：先看服务端是否仍在运行、SSE 是否收到 30 秒心跳；再看浏览器是否因为隐藏页释放了空闲流。`AgentEventConnection` 在 75 秒静默后会重连；重连后应触发历史补读。
- **会话内容“回退”**：检查是否有 pi CLI 或其他进程在同一 session 文件追加内容。源码的 `evictStaleRpcSession` 会在写命令前淘汰旧 wrapper；如果问题仍存在，查看 `?force=1` 读取与 stale-wrapper 集成测试对应的路径。
- **Web 卡片空白**：检查扩展是否注册了卡片、模块是否在扩展目录内、模块是否超过 2 MiB、是否使用了 `stripTypeScriptTypes` 不支持的语法；页面在 5 秒未 ready 时会回退到 TUI 面板。
- **MCP 首次 prompt 很慢**：检查是否有 direct 工具服务器在连接；默认最多等 10 秒，超时后本轮不再等待。若 Stop 后 prompt 被拒绝，这是设计行为，客户端应恢复草稿而不是自动重发。
- **文件请求 403**：检查路径是否在允许根内、是否包含 `..` 或指向根外的符号链接；会话引用只允许读取单个文件，不允许列目录或预览。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 同一 session 文件被 CLI 与 Web 共享 | 写前检查持久版本，旧实例让位 | 用版本号、租约或数据库事务替代 JSONL 叶节点检查 | 让旧写者晚于新写者提交，断言旧写入被拒绝且新版本保留 |
| 浏览器可能断线，历史不能靠 SSE 回放 | 增量与快照分离，重连后补读 | 如果事件总线可回放，可减少补读，但仍需幂等去重 | 断线期间完成一轮工具调用，重连后断言卡片不重复、结果完整 |
| 扩展要同时兼容 CLI 与 Web | 宿主只增加旁路事件，不改扩展主 API | 换宿主时把旁路消息做成版本化适配层 | 同一扩展在 CLI 与 Web 各跑一次，断言 CLI 忽略旁路消息且 UI 正常 |
| 浏览器 HTTP/1.1 连接数有限 | 页面持有租约，事件流可释放 | 使用 WebSocket 或 HTTP/2 时可简化连接管理 | 隐藏页释放空闲流后，会话仍因租约保活，其他页面请求不排队 |
| MCP 启动成本高，Stop 需及时 | 懒连接、准备可取消、失败不无条件重试 | 多会话共享远端 MCP 时可改用连接池，但仍要保留取消语义 | 等待期间发送 Stop，断言 prompt 未发送、草稿保留、下次仍可准备 |
| 文件 API 只能访问已知项目 | 允许根 + 真实路径双重校验 | 多租户场景要改为每租户独立根与审计日志 | 在根内放越界符号链接，断言真实路径校验返回 403 |

### 设计与实践：最小可迁移骨架

- **核心设计**：一个按 id 注册的执行器、一个可丢弃的事件流、一个按版本检查的写入口、一个可取消的外部资源准备阶段。
- **必须守住的不变量**：执行器可重建但写者必须唯一；事件可丢但开始/结束不可丢；外部资源可懒加载但 Stop 必须能打断准备；文件访问必须落到真实路径。
- **可迁移实践**：适用于“浏览器作为多入口之一、Agent 运行时间长、工具和文件都在服务端”的产品。代价是状态机和补偿逻辑明显多于单请求应用；更简单的替代是桌面单用户进程、关闭即销毁会话。最小实现可以只保留四个契约：会话注册表、带快照的 SSE、写前版本检查、可取消的准备函数。
- **边界测试**：在同一会话上同时制造“外部写者追加”“慢客户端停止读取”“Stop 落在 MCP 等待中”三个条件，分别断言旧写者被淘汰、慢流只丢可重建事件、prompt 未发送且草稿保留；这三个断言覆盖了本系统最容易被忽略的生命周期边界。

## 参考来源

### 相关高星 GitHub 仓库

- [earendil-works/pi](https://github.com/earendil-works/pi)：pi 的 Agent SDK、coding agent CLI 与扩展 API 所在仓库，适合对照 `AgentSession`、扩展生命周期和 TUI/RPC 行为。
- [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk)：MCP 官方 TypeScript SDK，适合理解 MCP 客户端/服务端传输、工具注册与连接生命周期的实现方式。

### 相关深度文章与官方资料

- [MCP Lifecycle 规范](https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle)：说明初始化、能力协商、操作、关闭与超时，帮助理解 MCP 主机为什么需要显式准备与释放。
- [MDN：Using server-sent events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events)：说明 SSE 格式、自动重连与 HTTP/1.1 连接数限制，帮助理解 Pi Web 的心跳、背压和隐藏页释放策略。
- [MDN：iframe 元素](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe)：说明 `sandbox`、`allow-scripts`、`allow-same-origin` 与跨源消息限制，帮助理解 Web 卡片的隔离边界。
- [Node.js：module.stripTypeScriptTypes](https://nodejs.org/api/module.html#modulestriptypescripttypescode-options)：说明类型擦除模式的限制，帮助理解 Web 卡片模块为何只支持可擦除的 TypeScript 语法。
