---
slug: copilotkit-react-ag-ui-runtime
title: CopilotKit 源码导读：React 前端、AG-UI 运行时与 Agent 的三层架构
summary: 以 main 分支 1.91.0 为基准，沿着 /info 能力协商、AgentRunner 线程状态与前端工具回环，拆解
  CopilotKit 的整体架构和关键取舍。
topics:
  - kimi-code
tags:
  - setup
  - workflow
language: zh
status: published
access: free
published_at: 2026-12-06T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
    - https://github.com/copilotkit/copilotkit
  references:
    - https://deepwiki.com/copilotkit/copilotkit
  generated_at: 2026-12-06T07:57:09.256Z
---

## 核心结论

把 CopilotKit 当成“另一个 Agent 框架”会读错源码。更准确地说，它是一层把 Agent 接到产品界面的协议与运行时基础设施：前端 SDK 负责聊天、状态和生成式 UI，Runtime 负责 HTTP/AG-UI 转换、线程状态和 Agent 执行，Agent 本身可以是进程内的 `BuiltInAgent`，也可以是任意实现了 `AbstractAgent` 的外部服务。

读这套代码，先抓住三条契约，比逐页翻 React 组件有效得多：

- **`/info` 契约**：Runtime 告诉前端“有哪些 Agent、各自支持什么能力、当前是 SSE 还是 Intelligence 模式”。前端据此创建 `ProxiedCopilotRuntimeAgent`，而不是硬编码 Agent 列表。
- **AG-UI 事件契约**：一次运行被表达为 `RUN_STARTED`、文本/工具/状态事件、`RUN_FINISHED` 或 `RUN_ERROR` 的流。Runtime 不解释业务语义，只负责把 Agent 产出转成这条流。
- **`AgentRunner` 状态契约**：线程历史、当前运行、并发控制、取消和重连都归 Runner 管。换 Runner 就是换持久化与部署模型：进程内内存、SQLite，或 Intelligence 平台。

由此得到本文的三个主要判断：

1. CopilotKit 的扩展点主要在 **Agent 适配**和 **Runner 持久化**，而不是在 React 组件里堆逻辑。
2. 前端工具调用不是一次 RPC，而是“工具调用事件 + 浏览器执行 + 一次新的 follow-up run”。这让 Agent 能操作用户界面，但也把幂等、重放和权限问题带到了浏览器。
3. SSE 与 Intelligence 不是简单的“开/关”，而是两套数据面：前者由应用服务器直接流式返回，后者由平台中继并持久化事件；两者共用同一个 Runtime 和 Agent 抽象。

本文基于 `main` 分支提交 `bd8b22b29fddae1132198838da577115eac9cfbc`（2026-12-04），包版本 `1.91.0`。版本号仍是 1.x，但服务端入口已经在 `@copilotkit/runtime/v2` 下；读源码时不要用版本号推断架构。

## 背景

Agent 后端已经高度碎片化：LangGraph、CrewAI、Mastra、Google ADK、PydanticAI、Microsoft Agent Framework、Claude Agent SDK，以及各家自研运行时。前端要的东西却高度相似：聊天、流式输出、共享状态、工具调用、生成式 UI、人工审批、断线重连和多端适配。

传统做法通常是为每个 Agent 框架写一层适配，再为每个前端框架写一套 SDK。CopilotKit 试图把这两件事拆开：

- 用 **AG-UI** 统一 Agent 与前端之间的事件协议；
- 用 **Runtime** 统一 HTTP 路由、线程状态和 Agent 执行；
- 用 **React/Angular/Vue/React Native** SDK 统一产品侧体验；
- 用 **Intelligence** 提供托管或自托管平台能力，处理持久线程、实时同步、记忆和持续学习。

典型场景包括：在 SaaS 产品里嵌一个能读取当前页面上下文、调用前端 action、渲染业务组件的 copilot；在 IDE 或工作流工具里让人工审批 Agent 的下一步；把同一个 Agent 后端同时接到 Web、Slack 和 Microsoft Teams。

需要明确边界：CopilotKit 不是以模型编排为中心的 Agent 框架。它不替你做规划、反思或多 Agent 协作；这些留给 Agent 框架。它主要解决“Agent 已经能跑之后，如何把它变成用户可用的产品界面”。

## 深入分析

### 仓库地图：目录与运行组件

```mermaid
flowchart TD
    accTitle: 浏览器包、运行时与持久化适配器的依赖方向
    React["react-core<br/>React 绑定"] --> Core["core<br/>浏览器侧编排"]
    Core --> Client["AG-UI 客户端"]
    Core -.->|HTTP 与 AG-UI 事件| Runtime["runtime/v2<br/>服务端执行"]
    SQLite["sqlite-runner<br/>单机持久化"] -->|实现 Runner 接口| Runtime
    Runtime --> Agent["AG-UI Agent"]
```

| 目录或包 | 运行组件 | 主要职责 |
| --- | --- | --- |
| `packages/react-core/src/v2` | `CopilotKitProvider`、`CopilotChat`、`useAgent` | React 绑定、聊天组件、订阅与重渲染 |
| `packages/core/src/core/core.ts` | `CopilotKitCore` | 前端组合根，组装 Registry、RunHandler、StateManager 等 |
| `packages/core/src/core/agent-registry.ts` | `AgentRegistry` | 拉取 `/info`、创建/复用代理、同步运行时能力 |
| `packages/core/src/core/run-handler.ts` | `RunHandler` | 客户端运行循环、前端工具执行、follow-up、中断恢复 |
| `packages/core/src/agent.ts` | `ProxiedCopilotRuntimeAgent` | 浏览器侧代理，协商 REST/single-route 与 SSE/Intelligence |
| `packages/runtime/src/v2/runtime/core/fetch-handler.ts` | `createCopilotRuntimeHandler` | Fetch 原生路由、CORS、hooks、请求分发 |
| `packages/runtime/src/v2/runtime/handlers/handle-run.ts` | `handleRunAgent` | 克隆 Agent、解析输入、挂中间件、分流运行模式 |
| `packages/runtime/src/v2/runtime/runner` | `AgentRunner`、`InMemoryAgentRunner` | 线程与运行状态、事件缓冲、重连、取消 |
| `packages/runtime/src/agent/index.ts` | `BuiltInAgent` | 基于 Vercel AI SDK 的内置 Agent 实现 |
| `packages/sqlite-runner/src` | `SqliteAgentRunner` | SQLite 持久化 Runner |
| `packages/runtime/src/v2/runtime/intelligence-platform` | `CopilotKitIntelligence`、`IntelligenceAgentRunner` | Intelligence 平台客户端与 Runner |
| `packages/core/src/intelligence-agent.ts` | `IntelligenceAgent` | 浏览器侧 Intelligence WebSocket 代理 |
| `packages/a2ui-renderer`、`packages/mcp-apps-renderer` | UI 渲染器 | A2UI 与 MCP Apps 的前端渲染 |

依赖方向基本是单向的：

- `react-core` 依赖 `core`，`core` 依赖 `@ag-ui/client`；
- `runtime` 依赖 `@ag-ui/*`、`ai`、`rxjs` 等，不依赖 `react-core`；
- `sqlite-runner` 依赖 `runtime` 暴露的 Runner 接口；
- `core` 不依赖服务端 `runtime`，因此浏览器包不会把 Node 侧运行时代码带进来。

`CopilotKitCore` 没有被写成一个大而全的类，而是把职责拆给 `AgentRegistry`、`ContextStore`、`SuggestionEngine`、`RunHandler`、`StateManager`、`ThreadStoreRegistry`、`LearningBridge`。这些委托类通过一个内部接口 `CopilotKitCoreFriendsAccess` 访问核心状态，例如 `getAgent`、`buildFrontendTools`、`prepareAgentHeadersForRun`。这是一个务实的“友元”设计：公共 API 保持窄，内部模块可以组合；代价是内部契约变宽，重构时要同时看多个文件。源码在 [`core.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/core/core.ts)。

还有一个容易误读的名字：README 里的 `new CopilotRuntime(...)` 在当前源码里是一个兼容 shim，会根据是否传入 `intelligence` 委托给 `CopilotSseRuntime` 或 `CopilotIntelligenceRuntime`。源码注释明确写着新代码应优先使用这两个具体类。见 [`runtime.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/core/runtime.ts)。

另外，`packages/runtime/src/v1-deprecated/` 仍然保留 GraphQL/Yoga、旧 service adapter 和旧集成路径。读 v2 架构时先看 `src/v2`，不要把 `v1-deprecated` 当成主路径。

### 系统架构总图

先看 SSE 模式下的边界，因为它最能说明“谁在什么时候做什么”。图 1 只画这一种模式；Intelligence 模式在机制二单独展开。

```mermaid
flowchart TD
    accTitle: CopilotKit SSE 模式分层架构
    subgraph Browser["浏览器进程"]
        UI["CopilotChat / useAgent"]
        Core["CopilotKitCore"]
        Proxy["ProxiedAgent"]
        Tools["前端工具与 UI"]
    end
    subgraph Server["应用服务器"]
        Handler["Fetch Handler"]
        Runner["AgentRunner"]
        BuiltIn["BuiltInAgent"]
        Store[("内存或 SQLite")]
    end
    subgraph External["外部服务"]
        Remote["外部 AG-UI Agent"]
    end
    UI -->|发送消息| Core
    Core -->|runAgent| Proxy
    Proxy -->|POST run 请求| Handler
    Handler -->|run、connect、stop| Runner
    Runner -->|同进程| BuiltIn
    Runner -->|HTTP 或 AG-UI| Remote
    Runner -->|线程与事件| Store
    Runner -->|事件流| Handler
    Handler -->|SSE| Proxy
    Proxy -->|事件回调| Core
    Core -->|tool call| Tools
    Tools -->|tool result| Core
```

这张图的结论是：**浏览器只依赖 HTTP 与 AG-UI，Runtime 才是协议转换和状态编排的地方，Agent 并不必然在 Runtime 进程内。**

四个边界需要分开看：

- **浏览器进程**：`CopilotKitProvider` 创建 `CopilotKitCoreReact`，`CopilotChat` 通过 `useAgent` 拿到代理对象，用户消息和前端工具都在这里。
- **应用服务器**：`createCopilotRuntimeHandler` 返回一个 `(Request) => Promise<Response>`，把请求路由到 `/info`、`/agent/:id/run`、`/agent/:id/connect`、`/agent/:id/stop/:threadId`、`/threads/*`、`/memories/*` 等端点。
- **Agent 边界**：`BuiltInAgent` 与 Runtime 同进程；外部 Agent 通过 `AbstractAgent` 接口接入，可能是另一个 HTTP 服务，也可能由 LangGraph 等框架托管。Runtime 只调用 `agent.runAgent(input)`，不关心框架。
- **存储边界**：线程历史、当前运行和事件缓冲由 `AgentRunner` 负责。默认 `InMemoryAgentRunner` 是进程内、非持久；`SqliteAgentRunner` 是单机文件；Intelligence 模式则由平台持久化。

请求路由和入口可以对照 [`fetch-router.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/core/fetch-router.ts)：

| 路由 | 作用 |
| --- | --- |
| `GET /info` | 返回 Agent 列表、能力、运行模式、线程端点、A2UI 等元数据 |
| `POST /agent/:agentId/run` | 启动一次运行；SSE 模式返回事件流，Intelligence 模式返回 join 凭证 |
| `POST /agent/:agentId/connect` | 重连线程并回放/续传事件 |
| `POST /agent/:agentId/stop/:threadId` | 停止当前运行，可带 `runId` 精确停止 |
| `/threads/*` | 线程列表、消息、事件、状态、归档、删除 |
| `/memories/*` | 可选的记忆代理路由，默认隐藏 |

`createCopilotRuntimeHandler` 的请求管线也值得记住：CORS 预检 → `onRequest` → 旧版 `beforeRequestMiddleware` → 路由匹配 → `onBeforeHandler` → handler → `onResponse` → CORS → 异步 `afterRequestMiddleware`。`onRequest` 适合做鉴权和关联 ID，`onBeforeHandler` 适合做路由级授权；抛出一个 `Response` 可以短路。源码在 [`fetch-handler.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/core/fetch-handler.ts)。

这里有三层“中间件”，不要混：

| 层 | 位置 | 典型用途 |
| --- | --- | --- |
| Fetch hooks | `createCopilotRuntimeHandler({ hooks })` | 鉴权、请求改写、统一响应头、错误映射 |
| 旧版请求中间件 | `beforeRequestMiddleware` / `afterRequestMiddleware` | 兼容旧集成；after 会解析 SSE 消息 |
| Agent 中间件 | `agent.use(...)` | A2UI、MCP Apps、生成式 UI 等协议级增强 |

### 核心链路一：从 Provider 到首轮运行

这条链路回答一个问题：用户按下发送后，消息如何从 React 组件走到 Agent，再把事件送回界面。

```mermaid
sequenceDiagram
    accTitle: 初始化与首轮运行的握手
    autonumber
    participant UI as CopilotChat
    participant C as CopilotKitCore
    participant P as ProxiedAgent
    participant H as Runtime Handler
    participant R as AgentRunner
    participant A as Agent
    C->>H: GET /info
    H-->>C: agents、capabilities、mode
    Note over C,P: 根据 /info 创建或复用 ProxiedAgent
    UI->>C: runAgent(agent)
    C->>P: RunAgentInput
    P->>H: POST run 请求
    H->>R: run(input)
    R->>A: runAgent(input)
    A-->>R: AG-UI 事件
    R-->>H: 事件流
    H-->>P: SSE 帧
    P-->>C: 事件回调
    C-->>UI: 消息与状态更新
```

顺序上有几个关键点：

1. **Provider 先创建 Core，但不在构造函数里发 `/info` 请求。** `CopilotKitProvider` 用 `useRef` 保持 Core 实例稳定，并设置 `deferInitialConnection: true`，把连接放到 commit 阶段的 effect 里。原因是 React 并发渲染、StrictMode 或 Suspense 可能开始并丢弃多次渲染，如果在构造函数里发请求，会重复打 `/info`。见 [`CopilotKitProvider.tsx`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/react-core/src/v2/providers/CopilotKitProvider.tsx)。
2. **`AgentRegistry` 负责 `/info` 同步。** `performRuntimeConnection` 请求 `/info`，拿到 `agents`、`mode`、`threadEndpoints`、`a2ui`、`intelligence` 等字段，然后为每个 Agent 创建 `ProxiedCopilotRuntimeAgent`。如果旧代理的 Runtime URL 和 transport 仍然匹配，则复用它，只更新名称、headers、credentials 和运行模式；否则新建代理。见 [`agent-registry.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/core/agent-registry.ts)。
3. **`ProxiedCopilotRuntimeAgent` 是浏览器侧的“可切换传输”。** 它继承 AG-UI 的 `HttpAgent`，构造时决定 REST 路径或 single-route 端点；`run()` 根据 `runtimeMode` 走 `#runViaHttp` 或 `#runViaDelegate`。如果模式还是 `pending`，或者 transport 是 `auto`，它先 `ensureRuntimeConfiguration()` 拉 `/info`，再重试运行。见 [`agent.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/agent.ts)。
4. **`RunHandler.runAgent` 组装 `RunAgentInput`。** 它把 `getPropertiesForAgent` 和调用方传入的 `forwardedProps` 合并，加上 `__copilotkitRequestId`，再放入 `tools`、`context`、可选的 `resume` 和 `runId`。消息和状态则通过 `agent.setMessages`、`agent.setState`、`agent.threadId` 写到代理实例上。
5. **Runtime 的 `handleRunAgent` 做请求级准备。** 它先 `cloneAgentForRequest`，解析 body，解析线程 owner，读取 A2UI/生成式 UI 信号，调用 `configureAgentForRequest` 挂中间件，然后设置消息、状态和线程 ID，最后按模式分流：SSE 走 `handleSseRun`，Intelligence 走 `handleIntelligenceRun`。
6. **SSE 模式先启动 Runner，再打开响应流。** `handleSseRun` 在主线程同步调用 `runtime.runner.run(...)`，拿到 `Observable<BaseEvent>`，然后交给 `createSseEventResponse`。这样线程忙、访问被拒等错误可以在流建立前分类：同步的访问拒绝直接返回 HTTP 403，线程忙则变成流内的 `RUN_ERROR`，带 `THREAD_ALREADY_RUNNING` 代码。见 [`sse/run.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/handlers/sse/run.ts)。
7. **事件回到前端后由 `StateManager` 和订阅者消费。** `StateManager` 按 `agentId -> threadId -> runId` 保存状态，把消息映射到 run，并记录中断；`useAgent` 通过 `subscribeToAgentWithOptions` 订阅消息、状态和运行生命周期，用微任务合并多次通知，避免流式输出时频繁重渲染。见 [`state-manager.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/core/state-manager.ts) 和 [`use-agent.tsx`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/react-core/src/v2/hooks/use-agent.tsx)。

这条链路里跨网络传递的核心数据是 `RunAgentInput`。可以把它理解成一次运行的完整快照：

| 字段 | 作用 |
| --- | --- |
| `messages` | 当前线程的消息历史；Runtime 会把它设置到 Agent 克隆上 |
| `state` | 共享状态快照；Agent 可以读，也可以通过状态事件写回 |
| `tools` | 前端声明的工具 schema，供模型选择调用 |
| `context` | 页面上下文、用户选中内容等，按 agent/thread 作用域收集 |
| `threadId` | 线程标识；决定 Runner 读写哪段历史 |
| `forwardedProps` | 应用自定义透传字段，以及 `__copilotkitRequestId` 等内部关联信息 |
| `resume` | 人工介入或中断恢复时提交的恢复项 |
| `runId` | 逻辑运行 ID；follow-up 和恢复会尽量沿用同一个逻辑 ID |

失败分支也值得单独记：

- `/info` 失败时，`AgentRegistry` 会把连接状态置为 `Error`，但保留本地 `agents__unsafe_dev_only`，并通知订阅者；`useAgent` 会返回一个 provisional 代理，`isReady` 为 `false`，避免 React 树直接崩掉。
- Agent 不存在时，`cloneAgentForRequest` 返回 404 JSON，不会进入 Runner。
- 线程被其他 identity 占用时，SSE 模式返回 403；如果是在运行开始后才被拒绝，则流内出现 `THREAD_ACCESS_DENIED` 的 `RUN_ERROR`。
- Agent 执行失败时，SSE 响应头已经发出，HTTP 状态仍是 200；客户端必须在事件流里看到 `RUN_ERROR` 才能知道失败。这是 SSE 协议本身的限制，不是 CopilotKit 漏了状态码。

### 核心链路二：前端工具回环与“逻辑运行”

CopilotKit 最有辨识度的能力，是让 Agent 调用浏览器里的函数和组件。它不是一个普通的 tool RPC，而是“工具调用事件 → 浏览器执行 → 新的 follow-up run”。

```mermaid
sequenceDiagram
    accTitle: 前端工具调用与后续运行
    autonumber
    participant C as CopilotKitCore
    participant P as ProxiedAgent
    participant H as Runtime
    participant A as Agent
    participant T as 前端工具
    A-->>H: TOOL_CALL_START、ARGS、END
    H-->>P: SSE 事件
    P-->>C: 事件回调
    alt 执行成功且 followUp 允许
        C->>T: handler(args, signal)
        T-->>C: 结果
        C->>C: 追加 tool 消息
        C->>P: follow-up runAgent
        P->>H: POST run 请求
        H->>A: runAgent(input)
        A-->>H: 后续文本、状态、完成事件
        H-->>P: SSE
        P-->>C: 事件
    else 无 handler、执行失败或 followUp 为 false
        C->>C: 写入错误结果或空结果
        Note over C: 本轮逻辑运行结束，等待下一次用户输入或恢复
    end
```

这条链路的关键实现分成两半。

**Agent 侧只负责“发起调用”，不负责执行。** `RunHandler.buildFrontendTools` 把已启用、未禁用、属于当前 Agent 的工具转成 AG-UI 的 `Tool[]`，发给 Runtime。`BuiltInAgent` 在处理 `RunAgentInput.tools` 时，用 `convertToolsToVercelAITools` 创建 AI SDK 工具，但只传 `description` 和 `inputSchema`，**没有传 `execute`**。对比它处理 `config.tools` 的 `convertToolDefinitionsToVercelAITools`，后者会显式传 `execute: tool.execute`。也就是说：配置在 Agent 里的工具由服务端执行，客户端声明的工具只把调用意图发回浏览器。见 [`agent/index.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/agent/index.ts)。

**浏览器侧负责执行和续跑。** `RunHandler.processAgentResult` 扫描本次运行新增的消息，对每个 assistant 消息里的 `toolCalls` 查找具名工具或通配工具。执行前会检查：线程是否已经切换、信号是否已中止、是否已有真实结果、是否已有占位结果、工具是否属于当前 Agent。没有结果时，才进入 `executeToolHandler`，把 `toolCall`、`agent`、`signal`、`isReplay` 传给 handler。执行成功后，`executeSpecificTool` 把结果作为 `role: "tool"` 消息插入 `agent.messages`；如果 `followUp !== false`，返回 `true`，外层设置 `needsFollowUp`。见 [`run-handler.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/core/run-handler.ts)。

这里有一个很重要的概念：**逻辑运行可以跨多次物理 HTTP run。** follow-up 不会重新开一个用户可见的对话，而是通过 `markNextRunAsContinuation` 把新 run 标记为上一个逻辑 run 的延续。`runId` 在 wire 上不一定复用，但 `StateManager` 会把事件重新归到同一个逻辑 run 下，外部 tracing 仍然看到一个 run。`processAgentResult` 里对 `continuationHandoff` 和 `pinRunIdOnWire` 的处理，就是为了避免“把 follow-up 当成旧 run 的重复投递”导致工具调用重复渲染。

```mermaid
stateDiagram-v2
    accTitle: 一次逻辑运行的状态
    [*] --> Running: RUN_STARTED
    Running --> WaitingTool: 客户端工具调用
    WaitingTool --> Running: 工具结果与 follow-up
    Running --> Interrupted: RUN_FINISHED 且 outcome 为 interrupt
    Interrupted --> Running: resume
    Running --> Completed: RUN_FINISHED success
    Running --> Cancelled: stop 或 supersede
    Running --> Failed: RUN_ERROR
    Completed --> [*]
    Cancelled --> [*]
    Failed --> [*]
    note right of WaitingTool: 服务端 run 可能已结束，逻辑运行仍在等待
```

这张状态图强调的是“逻辑运行”而不是“HTTP 请求”。在 `WaitingTool` 状态，服务端可能已经发完 `RUN_FINISHED`，但客户端还有工具结果没有回传；follow-up 才会把逻辑运行重新推到 `Running`。如果是人工介入，`RUN_FINISHED` 的 outcome 会是 `interrupt`，客户端通过 `resume` 提交决定，而不是直接开始一个新的普通 run。

重要分支还有：

- **没有匹配的 handler，但工具是本次运行广告过的**：`rejectUnregisteredTool` 会写入错误结果，避免 Agent 永远等一个不可能到达的结果。
- **没有匹配的 handler，且工具没有广告过**：可能是另一个客户端或另一个标签页负责，当前实例不处理。
- **重连恢复（`toolExecutionMode: "restore"`）**：只处理最新用户轮次里的 assistant 消息；默认只恢复 HITL 工具和 handlerless 工具的占位结果，普通工具不会重放，除非显式设置 `reconnectBehavior: "resume-pending"`。
- **中止**：`stopAgent` 会调用 `abortCurrentRun` 和 `agent.abortRun()`；工具 handler 收到 `signal`，已中止的结果不会写回，也不会触发 follow-up。
- **递归上限**：`MAX_FOLLOW_UP_DEPTH = 100`，防止模型反复调用同一个工具造成无限循环。

还有一个容易被忽略的 React 细节：前端工具 handler 里可能调用 `setState`，而 `useAgentContext` 用 `useLayoutEffect` 注册上下文。如果 follow-up 立刻读取 context，可能读到旧值。`CopilotKitCoreReact.waitForPendingFrameworkUpdates` 在 follow-up 前 `await new Promise(resolve => setTimeout(resolve, 0))`，让 React 的批处理先提交，再开始下一次运行。这是一个典型的“框架调度影响协议时序”的案例，见 [`react-core.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/react-core/src/v2/lib/react-core.ts)。

### 机制一：`/info` 是运行时契约，不是装饰性接口

```mermaid
sequenceDiagram
    accTitle: 从请求级 Agent 发现到前端代理同步
    participant C as AgentRegistry
    participant H as Info Handler
    participant F as Agent 工厂
    participant A as Agent
    C->>H: GET /info
    H->>F: resolveAgents(request)
    F-->>H: 当前请求可见的 Agent
    loop 每个 Agent
        H->>A: getCapabilities()
        A-->>H: 能力声明或错误
        Note over H: 单项失败继续汇总
    end
    H-->>C: Agent 列表、模式与线程端点
    C->>C: 同步能力，复用或替换代理
```

`/info` 看似只是一个“列出 Agent”的端点，实际上它承担了四类协商：

1. **Agent 发现**：`agents` 可以是静态对象、Promise，也可以是 `({ request }) => agents` 工厂。`resolveAgents` 在每次 `/info` 和每次 `/run` 时都会解析，因此多租户应用可以根据请求头返回不同的 Agent 集合。见 [`runtime.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/core/runtime.ts) 中的 `AgentsFactory` 和 `resolveAgents`。
2. **能力声明**：`handleGetRuntimeInfo` 对每个 Agent 调用 `getCapabilities()`，单个 Agent 失败只记录警告，不会拖垮整个端点。`BuiltInAgent` 声明 `tools.clientProvided`、`transport.streaming`、`humanInTheLoop.interrupts` 和 `identity.type: "built-in"`。前端可以据此决定是否显示某些 UI。
3. **模式与端点**：`mode` 告诉前端是 SSE 还是 Intelligence；`threadEndpoints` 告诉前端当前 Runner 是否支持列表、读取、修改和实时元数据；`a2ui` 告诉前端是否挂载 A2UI 渲染器和 catalog。
4. **平台元数据**：Intelligence 模式下还会返回 `intelligence.wsUrl`、`licenseStatus`、`runtimeEntitlements`；Channels-only 的 Runtime 不暴露 Web Agent 列表，`webEnabled` 为 false。

这让前端不必硬编码“这个 Runtime 有哪些 Agent、支持什么”。代价是启动时多一次 RTT，而且 `/info` 的解析成本随 Agent 数量增长；如果每个 Agent 的 `getCapabilities()` 都很慢，首屏会被拖住。代码里的缓解方式是：单个 Agent 能力失败隔离、代理复用、`adoptRuntimeMode` 在重新同步时只更新模式而不重建整个代理。

`adoptRuntimeMode` 是一个值得注意的健壮性设计。页面已经打开后，Runtime 可能因为重部署从 Intelligence 切回 SSE；如果代理仍然用旧的 delegate 去解析 `text/event-stream`，就会在 `response.json()` 上抛错。`adoptRuntimeMode` 会拆掉旧 delegate、清空 `/info` 缓存，让下一次运行重新协商。见 [`agent.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/agent.ts) 中的 `adoptRuntimeMode`。

但 `/info` 本身不是鉴权端点。它不做身份校验，除非你在 `agents` 工厂或 Fetch hooks 里做过滤。把 Runtime 暴露到公网时，至少要考虑：是否允许匿名枚举 Agent 名称和描述、是否开启 CORS、是否把 `exposeDebugEvents` 留在生产环境。`get-runtime-info.ts` 只负责组装信息，不负责授权；授权应该在 `onRequest` 或 `onBeforeHandler` 完成。见 [`get-runtime-info.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/handlers/get-runtime-info.ts)。

### 机制二：`AgentRunner` 是线程状态机，也是持久化分层点

下图以默认的内存 Runner 为例，区分连接断开和运行结束。

```mermaid
sequenceDiagram
    accTitle: SSE 断开后运行如何继续，重连如何续传
    participant B as 浏览器
    participant H as Runtime
    participant R as InMemory Runner
    participant A as Agent
    B->>H: POST run
    H->>R: run(input)
    R->>A: runAgent(input)
    A-->>R: AG-UI 事件
    R-->>H: 事件流
    H-->>B: SSE 帧
    B--xH: 连接断开
    H->>R: 取消这条流的订阅
    A-->>R: 继续产出事件或完成
    B->>H: POST connect
    H->>R: connect(threadId)
    R-->>H: 回放已有事件并桥接实时流
    H-->>B: SSE 帧
```

`AgentRunner` 是这套架构里最值得单独读的抽象。它只有四个核心方法：

- `run(request)`：启动一次运行，返回 `Observable<BaseEvent>`；
- `connect(request)`：重连线程，回放历史并桥接实时事件；
- `isRunning(request)`：查询线程是否有运行中的任务；
- `stop(request)`：停止运行，可带 `runId` 精确停止。

围绕这四个方法，Runner 还要处理线程 owner、并发运行、事件缓冲、终态补齐、重连游标和历史压缩。接口在 [`agent-runner.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/runner/agent-runner.ts)。

**内存 Runner 是最完整的“教学实现”。** `InMemoryAgentRunner` 使用进程级共享的 `ɵGLOBAL_STORE`，默认上限是 1000 个线程、每线程 100 次运行、约 512 MB 的已提交历史。`run()` 会先检查 owner 和并发状态，然后创建 `ReplaySubject<BaseEvent>(Infinity)`，同步启动 `agent.runAgent()`，把事件同时推给本次运行的 subject 和线程级 subject，最后用 `finalizeRunEvents` 补齐 `RUN_FINISHED` 或 `RUN_ERROR`，再用 `compactEvents` 压缩后写入历史。见 [`in-memory.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/runner/in-memory.ts)。

它有几个很实际的设计：

- **`ReplaySubject(Infinity)` 同时承担首帧缓冲和重连历史。** SSE 响应建立前事件可能已经开始产出，订阅者晚一点到也能收到；`connect()` 也能从历史事件重建视图。
- **并发策略可配置。** 默认 `onConcurrentRun: "throw"`，线程忙时抛 `ThreadAlreadyRunningError`；可以改成 `"supersede"`，先中止旧运行再启动新运行。后者适合“用户快速追问”的聊天场景，但旧运行的终态仍会按它自己的 stop intent 收尾，不会被误标成新运行的错误。
- **run-id guard 防止旧运行污染新运行。** 当新运行取代旧运行时，旧运行的异步清理不能把新运行的 `currentRunId`、`subject` 或 `isRunning` 重置掉。代码里多处用 `store.currentRunId === request.input.runId` 做归属判断。
- **内存上限不是全局硬保证。** 源码注释明确说明：`maxBytes` 只在运行完成、写入历史时执行淘汰；正在运行的 `ReplaySubject` 缓冲不计入，单条活跃线程也不会被自己淘汰。因此它适合有界演示，不是生产级内存隔离。

**SQLite Runner 把同样的接口落到单机文件。** `SqliteAgentRunner` 建三张核心表：`agent_runs` 存每次运行的 `events` JSON 和 `input`，`run_state` 存当前运行状态，`thread_owners` 存线程 owner。构造函数默认 `dbPath` 是 `":memory:"`，也就是说“用了 SQLite Runner 但没有传路径”仍然是内存库；要持久化必须显式传文件路径。它用 `better-sqlite3` 同步 API，适合单机、低并发或桌面/边缘单实例，不适合多实例水平扩展。见 [`sqlite-runner.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/sqlite-runner/src/sqlite-runner.ts)。

**Intelligence Runner 把持久化和实时同步交给平台。** `CopilotIntelligenceRuntime` 在构造时硬编码 `IntelligenceAgentRunner`，如果同时传 `runner` 会直接报错，因为“平台管理 durability，内存/SQLite Runner 在这里没有意义”。运行时仍负责执行 Agent：`executeAgentRun` 调用 `agent.runAgent`，把事件推到 `ingestion:<runId>` 通道；平台负责把事件持久化并转发给订阅 `thread:<threadId>` 的浏览器。`handleIntelligenceRun` 先获取线程锁，再启动 Runner，等 Runner 的 Phoenix channel join 成功后返回 `threadId`、`runId`、`joinToken` 和 `realtime.clientUrl`，浏览器随后用 WebSocket 加入线程频道。见 [`intelligence/run.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/handlers/intelligence/run.ts) 和 [`runner/intelligence.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/runner/intelligence.ts)。

```mermaid
flowchart LR
    accTitle: SSE 与 Intelligence 的控制面和数据面
    subgraph S["SSE 模式"]
        B1["浏览器"] -->|POST run| R1["Runtime"]
        R1 -->|SSE 事件| B1
        R1 -->|执行| A1["Agent"]
        A1 -->|AG-UI 事件| R1
    end
    subgraph I["Intelligence 模式"]
        B2["浏览器"] -->|POST run 获取凭证| R2["Runtime"]
        R2 -->|线程锁与 join 凭证| P["Intelligence 平台"]
        R2 -->|ingestion 事件与确认| P
        P -->|thread 频道事件| B2
        R2 -->|执行| A2["Agent"]
        A2 -->|AG-UI 事件| R2
    end
```

这张图要说明的是：**Intelligence 模式不是“把 Agent 搬到平台执行”，而是把事件数据面搬到平台。** Runtime 仍然是 Agent 的执行者，平台负责线程锁、事件持久化、实时分发和 join 凭证。浏览器仍然先向 Runtime 发一次 `/run`，拿到凭证后再连平台；Runtime 并没有从请求链路里消失。

三种 Runner 的取舍可以压缩成一张表：

| 维度 | InMemory | SQLite | Intelligence |
| --- | --- | --- | --- |
| 线程历史 | 进程内，重启丢失 | 单机文件，可持久 | 平台持久化 |
| 多实例 | 不支持，各进程各一份 | 不适合，文件锁/单写者 | 支持，平台协调 |
| 并发控制 | 进程内锁 + owner | 单机数据库 + owner | 平台线程锁 + Runner |
| 延迟 | 最低 | 本地 IO | 多一次平台 RTT / WebSocket |
| 适用 | 本地开发、演示 | 单机生产、桌面 | 多租户、生产、durable |

线程所有权是这里的安全核心。SSE 模式下，如果配置了 `identifyUser`，每个线程属于创建它的用户，列表、读取、连接、运行、停止都会按 owner 过滤；如果没有配置，默认 `threads.access: "owner"` 会把线程 ID 当作 capability：持有 ID 的人可以读、连接、继续和停止，但列表和清空会被拒绝。`access: "open"` 会进一步允许列表和清空匿名线程，源码注释直接标了“对任何多人可访问的部署都不安全”。这部分逻辑在 [`runtime.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/core/runtime.ts) 的 `threads` 选项和 [`thread-access.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/handlers/shared/thread-access.ts)。

可靠性方面还有两个细节：

- **SSE 断开不一定停止运行。** `createSseEventResponse` 在 `request.signal` 中止时只做 `subscription.unsubscribe()`；`InMemoryAgentRunner.run` 在返回 subject 之前已经启动了 `runAgent()`，并不会因为没人订阅就中止 Agent。也就是说，浏览器断线后运行可能继续到完成，事件仍会写入历史，之后可以通过 `/connect` 重连。这个行为省了“断线即失败”的复杂度，但会消耗算力；需要停止时应显式调用 `/stop`。自定义 Runner 可以做得不同。
- **SSE 是 200 先行的流。** `createSseEventResponse` 先返回 `Response`，再异步订阅 Observable；如果 `observableFactory` 抛错，只能在流里写 `RUN_ERROR`。因此客户端不能靠 HTTP 状态判断 Agent 是否成功，必须解析事件流。错误信息也会被收敛：线程忙和访问拒绝有专用 code，其他错误统一为“Agent run failed”，详细堆栈只留在服务端日志。

### 机制三：前端工具的“半委托”执行

```mermaid
sequenceDiagram
    accTitle: 前端工具更新界面后如何把结果交回 Agent
    participant A as Agent
    participant C as RunHandler
    participant T as 浏览器工具
    participant UI as React
    A-->>C: 经 Runtime 下发工具调用事件
    C->>T: 调用 handler(args, signal)
    T->>UI: 发起界面状态更新
    T-->>C: 返回工具结果
    C->>C: 把结果追加为 tool 消息
    alt 允许续跑且本轮未中止
        C->>UI: 等待框架提交 pending 更新
        C->>A: 经 Runtime 发送 follow-up run
    end
```

前端工具是 CopilotKit 最有价值、也最容易误用的机制。可以把它概括为“模型决定调用，浏览器负责执行，协议负责续跑”。

**为什么不让 Runtime 执行？** 因为很多工具体现的是用户当前界面的能力：打开一个面板、读取表单、滚动到某个位置、调用只有浏览器才有的 SDK。把这些能力暴露成服务端 API 既麻烦又不安全。把工具调用事件发回浏览器，让应用用自己的代码执行，是更自然的边界。

**为什么不是普通 RPC？** 因为 Agent 的运行状态在服务端，工具结果必须回到同一个逻辑运行里。CopilotKit 的做法是：工具结果作为一条 `role: "tool"` 消息写进 `agent.messages`，然后发起一次新的 run；这次 run 携带完整消息历史，Agent 从中看到工具结果并继续生成。协议上它是新 run，逻辑上它是同一个 run。

这条路径有三个关键取舍：

- **安全边界在浏览器，不在模型。** 工具 handler 以当前用户的权限执行，模型不能直接访问数据库或内部 API；但反过来说，任何能影响模型输出的内容都可能诱导工具调用。`buildFrontendTools` 会把 schema 发给 Agent，`BuiltInAgent` 的 AI SDK 路径会用 JSON Schema 校验参数，但 `executeToolHandler` 本身只做 `JSON.parse` 和“必须是对象”的检查，没有再次按 schema 校验。自定义 Agent 或外部框架不一定会校验。因此 handler 里仍然要自己做参数校验、权限检查和副作用防护。
- **幂等和重放必须由应用负责。** 重连恢复默认是 `"passive"`：只展示未完成的调用，不重新执行 handler。只有显式设置 `reconnectBehavior: "resume-pending"` 才会重跑；而两个标签页同时恢复同一个线程时，两个标签页都可能执行同一个 handler。源码注释明确提醒了这一点。把有副作用的工具设计成幂等，或者使用服务端去重键，是生产环境的必修课。
- **延迟是“每次工具调用一次往返”。** 工具执行在浏览器，结果要再发一次 HTTP run；如果模型连续调用多个工具，延迟会叠加。好处是前端可以立即给反馈、渲染局部 UI、让用户确认；坏处是长工具链的体验依赖网络质量。`followUp: false` 可以关闭自动续跑，适合只需要展示结果、不需要模型继续说的工具。

React 的调度让这条链路更复杂：工具 handler 里的 `setState` 不会立刻提交，而 follow-up 可能马上读取 context。`waitForPendingFrameworkUpdates` 用一个宏任务让 React 先提交，再开始下一次 run。这个细节说明 CopilotKit 并不是“纯协议层”，它必须理解宿主框架的调度模型。

### 机制四：请求级中间件与生成式 UI 的两条传输

```mermaid
sequenceDiagram
    accTitle: Runtime 如何为一次请求组装 Agent 中间件
    participant B as 前端
    participant H as Runtime Handler
    participant C as 请求配置
    participant A as Agent 克隆
    B->>H: POST run，携带 UI 能力信号
    H->>A: 创建本次请求的克隆
    H->>C: 配置克隆与请求信号
    Note over C,A: 按条件依次判断 A2UI、MCP Apps、生成式 UI
    C->>A: 挂载启用的中间件并合并允许转发的头
    H->>A: 设置消息、状态和线程
    Note over H,A: 再交由对应运行模式启动 Agent
```

Runtime 不是把 Agent 注册一次就一直复用同一个实例。每次 `/run` 都会 `cloneAgentForRequest`，然后在克隆上挂中间件。这样做是因为 Agent 实例持有 `messages`、`state`、`abortController` 和中间件链；如果多个请求共享同一个实例，租户、线程和并发运行会互相污染。克隆的代价是内存和构造开销，但换来请求级隔离。

`configureAgentForRequest` 按固定顺序组合能力：

1. **A2UI**：Runtime 显式启用，或者前端 Provider 转发了 `a2uiCatalogAvailable`，并且没有显式 `enabled: false`，就 `agent.use(new A2UIMiddleware(...))`。
2. **MCP Apps**：Intelligence 模式下按 Agent 绑定 MCP server；普通模式也支持 `mcpApps.servers`。代理型 MCP 请求还会额外要求 middleware 存在，防止请求绕过上游校验。
3. **OpenGenerativeUI**：配置了 `openGenerativeUI` 就挂 `OpenGenerativeUIMiddleware`。
4. **GenerativeUI**：如果前端信封指定 `tool` 传输，或者没有指定 `markdown` 且 Runtime 开启了生成式 UI，就挂 `GenerativeUIMiddleware`。
5. **Header 合并**：把入站请求中允许转发的 header 合并到 Agent，服务端显式配置的 header 优先，避免浏览器注入的 token 覆盖服务间凭证。

这套顺序不是“全都挂上”，而是按配置和每次运行的信号逐项判断。源码在 [`agent-utils.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/handlers/shared/agent-utils.ts)。

A2UI 的启用判断有一个专门被抽出来的单一事实源：`isA2UIEnabled`。`/info` 用它决定是否告诉前端挂载渲染器，`/run` 用它决定是否注入 middleware。源码注释提到，这两个判断曾经不一致，导致 [#5369](https://github.com/copilotkit/copilotkit/issues/5369)；现在统一到同一个谓词，避免“前端以为开了、后端没开”或反过来。这是一个很小的函数，但体现了协议型系统里“能力声明”和“能力执行”必须同源。

生成式 UI 有两条传输路径：

```mermaid
flowchart LR
    accTitle: 生成式 UI 的两条传输路径
    Agent["Agent"] -->|tool 传输| Tool["render 工具调用"]
    Agent -->|markdown 传输| Fence["a2ui 代码围栏"]
    Tool --> Renderer["A2UI 渲染器"]
    Fence --> Parser["围栏解析器"]
    Parser --> Renderer
    Renderer --> UI["React 界面"]
```

- **tool 传输**：Runtime 给 Agent 注入一个渲染工具，模型通过工具调用描述 UI；前端收到工具调用后交给 A2UI/MCP Apps 渲染器。结构化程度高，参数可以被 schema 校验，但要求模型和中间件支持工具调用。
- **markdown 传输**：模型在回复里写 ` ```a2ui ` 围栏，前端用 `splitA2UIMarkdown` 解析，支持流式未闭合围栏和 `target=<id>` 指定渲染位置。它对模型更宽容，不需要注入工具，但结构约束弱，解析器要处理半截流和嵌套围栏。见 [`fence-parser.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/a2ui-markdown/fence-parser.ts)。

两条路径的共同点是：**Agent 只负责描述 UI，真正的组件和权限在前端。** 这让生成式 UI 可以复用应用自己的设计系统，而不是让模型直接生成任意 HTML。代价是前端必须维护 catalog、渲染器和沙箱边界；MCP Apps 还需要额外的 iframe/沙箱策略。

### 实践建议

#### 最小上手

```mermaid
flowchart LR
    accTitle: 最小接入中页面、服务端路由与模型的连接
    Page["app/page.tsx<br/>Provider 与 Sidebar"] -->|runtimeUrl| Route["CopilotKit API 路由"]
    Route --> Runtime["Runtime 注册 default Agent"]
    Runtime --> Agent["BuiltInAgent"]
    Env[".env.local<br/>模型服务凭据"] --> Agent
```

当前 README 的手动接入是三个文件。先安装：

```bash
npm install @copilotkit/react-core @copilotkit/runtime
```

服务端路由：

```ts
// app/api/copilotkit/[[...slug]]/route.ts
import {
  CopilotRuntime,
  createCopilotRuntimeHandler,
  BuiltInAgent,
} from "@copilotkit/runtime/v2";

const runtime = new CopilotRuntime({
  agents: {
    default: new BuiltInAgent({
      // 替换成你账号可用的 provider:model
      model: "openai:gpt-4.1-mini",
    }),
  },
});

const handler = createCopilotRuntimeHandler({
  runtime,
  basePath: "/api/copilotkit",
});

export { handler as GET, handler as POST, handler as PATCH, handler as DELETE };
```

前端：

```tsx
// app/page.tsx
"use client";
import { CopilotKitProvider, CopilotSidebar } from "@copilotkit/react-core/v2";
import "@copilotkit/react-core/v2/styles.css";

export default function Page() {
  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit">
      <main>
        <h1>Your App</h1>
      </main>
      <CopilotSidebar />
    </CopilotKitProvider>
  );
}
```

环境变量：

```bash
# .env.local
OPENAI_API_KEY=your_api_key
```

如果不想手写，README 也提供了 `npx copilotkit@latest create` 和 `npx copilotkit@latest onboard start`；后者会让编码 Agent 检查现有项目并引导接入。

#### 部署前提

```mermaid
sequenceDiagram
    accTitle: 部署时请求鉴权与线程归属分别在哪里生效
    participant B as 浏览器
    participant H as Runtime Handler
    participant U as 应用身份解析
    participant R as AgentRunner
    B->>H: 发送 run 或 connect 请求
    H->>H: 用请求 hook 校验凭据
    alt 请求被拒绝
        H-->>B: 拒绝访问
    else 请求通过
        H->>U: identifyUser(request)
        U-->>H: 当前用户身份
        H->>R: 按身份与 threadId 访问线程
        R-->>H: 允许操作，或拒绝不匹配的 owner
    end
```

- **Node 版本**：`core` 和 `sqlite-runner` 声明 `node >= 20`；使用 SQLite 时还需要安装 `better-sqlite3`（可选 peer）。
- **Runtime 入口**：优先用 `createCopilotRuntimeHandler`，它是 Fetch 原生函数，可以挂到 Next.js App Router、Bun、Deno 或 Workers。Express/Hono 适配器仍然存在，但不是当前推荐的主入口。
- **反向代理**：SSE 需要关闭响应缓冲和压缩，保持连接空闲时间大于 Runtime 的 keep-alive（默认 15 秒）。否则长推理或工具阶段容易被代理切断。
- **CORS**：`createCopilotRuntimeHandler` 默认不添加 CORS 头；跨域部署要显式配 `cors`，或在框架层处理。
- **鉴权**：`/info` 和 `/run` 不内建身份校验。用 `hooks.onRequest` 做 token 校验，用 `identifyUser` 建立线程归属；两者不是同一件事。
- **持久化**：`InMemoryAgentRunner` 只适合开发/单实例演示；单机生产用 `SqliteAgentRunner({ dbPath })`，不要依赖默认的 `:memory:`；多实例、多租户或需要 durable threads 时用 Intelligence。
- **Serverless**：Fetch handler 本身可以在 serverless/edge 运行，但 SSE 是长连接，进程内 Runner 也不跨实例共享状态。部署前要确认平台的最大响应时长、并发实例和空闲回收策略。

#### 选型与排障

先确定线程历史要存在哪里，再沿实际传输链路定位故障。

```mermaid
flowchart TD
    accTitle: 按持久化与部署需求选 Runner
    Start{"需要接入自有存储？"}
    Start -->|需要| Custom["实现 AgentRunner 与线程端点"]
    Start -->|不需要| Shared{"需要跨实例共享线程？"}
    Shared -->|需要| Platform["Intelligence Runtime"]
    Shared -->|不需要| Durable{"重启后需要保留历史？"}
    Durable -->|需要| SQLite["SQLite Runner＋持久化路径"]
    Durable -->|不需要| Memory["InMemory Runner"]
```

| 场景 | 建议 |
| --- | --- |
| 本地开发、演示、单次对话 | `InMemoryAgentRunner`，零配置 |
| 单机生产、桌面应用、边缘单实例 | `SqliteAgentRunner` + 持久化路径 |
| 多实例、多租户、需要断线续传和 durable threads | Intelligence Runtime |
| 需要接入自有存储 | 实现 `AgentRunner`，同时实现 `isThreadAccessible` 和本地线程端点 |
| 只想暴露少量 Agent 给不同租户 | 用 `agents: ({ request }) => ...` 工厂，按请求过滤 |
| 反向代理不支持多路由 | 前端 `useSingleEndpoint` + Runtime `mode: "single-route"` |

```mermaid
flowchart TD
    accTitle: 按连接、传输与工具回环定位故障
    Info{"/info 正常且前端 ready？"}
    Info -->|否| Config["检查 runtimeUrl、CORS 与能力返回"]
    Info -->|是| Mode{"当前运行模式？"}
    Mode -->|SSE| Stream{"收到 RUN_STARTED 和后续事件？"}
    Mode -->|Intelligence| Join{"拿到凭证并加入线程频道？"}
    Stream -->|否| Proxy["检查请求错误与代理缓冲"]
    Join -->|否| Platform["检查线程锁、join 凭证和 WebSocket"]
    Stream -->|是| Tools["工具卡住时，检查结果、followUp 与恢复设置"]
    Join -->|是| Tools
```

排障时按这个顺序看：

1. `curl /api/copilotkit/info`，确认 Agent、`mode`、`threadEndpoints`、`a2ui` 是否符合预期。
2. 如果前端一直 `isReady: false`，看 `/info` 是否失败、`runtimeUrl` 是否拼错、CORS 是否放行。
3. 如果运行开始但界面没有输出，抓 SSE 帧，确认是否有 `RUN_STARTED` 和后续事件；检查代理是否缓冲了流。
4. 如果工具卡住，检查 `toolCalls` 是否有对应结果、`followUp` 是否被设为 `false`、是否在恢复模式被 `passive` 跳过。
5. 如果线程串线，检查 `identifyUser`、`threadId` 是否被多个 Agent 实例共享，以及 Runner 是否实现了 owner 校验。
6. 如果 Intelligence 模式启动失败，先看线程锁是否 409、join 凭证是否返回、Runner WebSocket 是否能连到平台。

### 已知限制与未验证之处

- **内存 Runner 不是生产级持久化。** 它是进程级共享存储，重启丢失，多实例各一份；`maxBytes` 不限制正在运行的 ReplaySubject 缓冲，也不会淘汰单条活跃线程。源码注释已经明确这些边界。
- **SQLite Runner 默认是内存库。** 不传 `dbPath` 时使用 `":memory:"`；即使传了文件，它也是单机、同步、单写者模型，不适合水平扩展。
- **SSE 的错误语义是“200 + 流内错误”。** 不能在收到响应头时判断成功；客户端必须解析 `RUN_ERROR`。代理缓冲、压缩和空闲超时都会影响体验。
- **SSE 断开不一定停止 Agent。** 就 `InMemoryAgentRunner` 的实现而言，取消订阅不会中止已经启动的 `runAgent()`；需要显式 `/stop`。自定义 Runner 可能不同，本文没有逐一验证。
- **前端工具的重放需要应用自己保证幂等。** 默认 `passive` 不会重跑普通工具，但 `resume-pending` 可能在多个标签页各执行一次；有副作用的工具必须做去重或服务端确认。
- **前端 handler 不再次做 schema 校验。** `buildFrontendTools` 会广告 schema，`BuiltInAgent` 的 AI SDK 路径会校验，但 `executeToolHandler` 只做 JSON 解析和对象检查；外部 Agent 或自定义 Provider 路径不能假定参数可信。
- **`/info` 不是授权层。** 它返回的 Agent 名称、描述和能力可能泄露内部信息；生产环境要在 `onRequest`/`onBeforeHandler` 或 `agents` 工厂里做过滤。
- **`CopilotRuntime` 是兼容 shim，v1 仍在仓库里。** 新代码应优先 `CopilotSseRuntime`/`CopilotIntelligenceRuntime`；`v1-deprecated` 的 GraphQL 和 service adapter 不是 v2 主路径。
- **中间件只对支持 `.use()` 的 Agent 生效。** 外部 Agent 如果不实现 AG-UI middleware 接口，A2UI/MCP/生成式 UI 的注入会被跳过；源码里有能力检查，但不会替你适配。
- **`afterRequestMiddleware` 有流式成本。** 配置后 Fetch handler 会 `response.clone()` 给中间件解析 SSE；未读取的 clone 会缓冲每个流式 chunk，长回答会占内存。见 [`fetch-handler.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/core/fetch-handler.ts)。
- **Intelligence 平台内部实现未在仓库中。** 本文只依据 Runtime 的 client/runner 协议描述线程锁、join 凭证、ingestion/thread 频道和事件确认；平台的存储后端、保留策略、配额和运维接口没有验证。
- **未做基准测试。** 文中关于延迟、内存和吞吐的判断来自代码结构和缓冲策略，不是 benchmark；生产选型应结合实际负载压测。
- **未逐一审阅所有 Agent 适配器。** 本文以 `AbstractAgent` 和 `BuiltInAgent` 为样本；LangGraph、CrewAI、Mastra、ADK 等适配器的具体实现不在本次范围内。

### 参考来源

- 代码快照：[copilotkit/copilotkit @ bd8b22b](https://github.com/copilotkit/copilotkit/tree/bd8b22b29fddae1132198838da577115eac9cfbc)
- 快速开始与架构说明：[README.md](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/README.md)
- Runtime 组合根与两种模式：[`runtime.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/core/runtime.ts)
- Fetch 路由与请求管线：[`fetch-handler.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/core/fetch-handler.ts)
- `/info` 能力协商：[`get-runtime-info.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/handlers/get-runtime-info.ts)
- 服务端运行入口：[`handle-run.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/handlers/handle-run.ts)
- SSE 响应与事件编码：[`sse-response.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/handlers/shared/sse-response.ts)
- Runner 接口：[`agent-runner.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/runner/agent-runner.ts)
- 内存 Runner：[`in-memory.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/runner/in-memory.ts)
- SQLite Runner：[`sqlite-runner.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/sqlite-runner/src/sqlite-runner.ts)
- 前端代理与传输切换：[`agent.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/agent.ts)
- 前端运行循环与工具回环：[`run-handler.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/core/run-handler.ts)
- 前端状态管理：[`state-manager.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/core/state-manager.ts)
- 前端 `/info` 同步：[`agent-registry.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/core/agent-registry.ts)
- React Provider：[`CopilotKitProvider.tsx`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/react-core/src/v2/providers/CopilotKitProvider.tsx)
- `useAgent` 订阅：[`use-agent.tsx`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/react-core/src/v2/hooks/use-agent.tsx)
- `BuiltInAgent` 与工具转换：[`agent/index.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/agent/index.ts)
- Intelligence 运行控制：[`intelligence/run.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/handlers/intelligence/run.ts)
- Intelligence Runner：[`runner/intelligence.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/runtime/src/v2/runtime/runner/intelligence.ts)
- 浏览器 Intelligence 代理：[`intelligence-agent.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/intelligence-agent.ts)
- A2UI markdown 解析：[`fence-parser.ts`](https://github.com/copilotkit/copilotkit/blob/bd8b22b29fddae1132198838da577115eac9cfbc/packages/core/src/a2ui-markdown/fence-parser.ts)
- AG-UI 事件文档：[Events](https://docs.ag-ui.com/concepts/events)
- AG-UI 仓库：[ag-ui-protocol/ag-ui](https://github.com/ag-ui-protocol/ag-ui)
- CopilotKit v2 参考文档：[Reference](https://docs.copilotkit.ai/reference/v2)
- DeepWiki 仓库页（研究线索）：[CopilotKit/CopilotKit](https://deepwiki.com/CopilotKit/CopilotKit)
