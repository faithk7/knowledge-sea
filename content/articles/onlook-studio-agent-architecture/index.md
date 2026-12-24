---
slug: onlook-studio-agent-architecture
title: Onlook 2.0 源码导读：本地设计 Agent 的 Worktree、事件流与 Frame 边界
summary: 从 Electron 主进程到 Claude、Codex 双 Harness，从 Git Worktree、类型化 IPC 到 Frame 沙箱，拆解 Onlook 如何在本机真实代码库上执行设计任务，并给出可复刻的协议契约、时序与边界测试。
topics:
- ai-coding
- open-source
tags:
- architecture
- sandbox
- state-machine
- streaming
- typescript
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/onlook-dev/onlook
  references:
  - https://deepwiki.com/onlook-dev/onlook
  generated_at: 2026-12-24T03:05:25.563Z
---

## 核心结论

| 结论 | 源码依据 |
| --- | --- |
| 主进程持有文件、Git、子进程与 Agent 会话；渲染进程通过角色化预加载桥请求这些能力。 | `packages/events/src/channels.ts`、`apps/studio/src/main/ipc/bridge.ts` |
| 有 Git 历史的 Project 从独立 Worktree 启动，Agent 会话只在注册表登记的目录中启动。 | `apps/studio/src/main/workspace/index.ts`、`agent-host/index.ts` 的 `startSession` |
| Claude 与 Codex 的原生消息被归一为 `StudioEvent`，渲染层只折叠事件，不读取各 SDK 的对象。 | `agent-host/backend.ts`、`packages/events/src/events.ts`、`session-state.ts` |
| 外部 Agent 走单独的 loopback MCP 入口，不共享内置 Agent 的会话内存。 | `apps/studio/src/main/mcp/server.ts`、`mcp/index.ts` |

因此，Onlook 的核心不是“把编辑器搬到网页里”，而是==把一次设计协作拆成三个可审计边界：代码在 Worktree 中变，过程在事件里变，页面在 Frame 中变==。三个边界各有写入者，也各有失败后的责任方。

## 背景

当前默认分支已经是 Electron 的 Studio 2.0，不是早期的 Web 编辑器。项目目录也从 `apps/web` 收敛为 `apps/studio`，配套共享包集中在 `packages/events` 等目录。

这一版把“本地优先”写进架构：代码、开发服务器与 Git 历史都留在本机，模型通过本机已登录的 Agent 使用。[官方架构说明](https://docs.onlook.com/developers/architecture) 将其概括为 Worktree、Canvas Frame 与双 Harness。

早期 v1 依赖远程容器、iframe 与浏览器内的工具回调；v2 则把代码运行和 Agent 进程都放回用户电脑。理解这一点，才能理解后文为什么会出现“主进程守卫”“Worktree 注册表”和“Frame 独立会话”。

## 深入分析

下文的源码路径均以 `onlook-dev/onlook` 的 `main` 分支为准（提交 `8240281`）。先用一个完整用例建立全景，再沿组件、运行链路和机制逐层下钻。

## 系统全景

设想一位设计师把公司的 Next.js 仓库交给 Onlook，在聊天框里说：“把首页的主视觉区改成两栏卡片，并跑一下类型检查。”她期望看到的不是一张静态草图，而是本机开发服务器上的真实页面，以及一份可以提交为 PR 的 Git 差异。

```mermaid
flowchart TD
    accTitle: Onlook 的进程与子系统边界
    subgraph Renderer[渲染进程]
        UI([画布与聊天]):::entry
    end
    subgraph Main[Electron 主进程]
        Shell[标签与类型化桥]:::core
        Agent[Agent Host]:::core
        Work[项目工作区]:::core
        Frames[Frame 模块]:::core
    end
    subgraph Guest[用户应用]
        Page[WebView 页面]:::external
    end
    subgraph External[外部进程]
        CLI[Claude 或 Codex]:::external
        Disk[(Worktree 与注册表)]:::store
    end
    UI --> Shell
    Shell --> Agent
    Shell --> Frames
    Agent --> Work
    Work --> Disk
    Agent --> CLI
    Frames --> Page
```

图中渲染进程只经 `Shell` 的角色化桥进入。它不执行业务逻辑，只校验“谁在调用、调用哪个 Project”，再把请求交给 `Agent`、`Work` 或 `Frames`。Agent 的会话、工作区的 Git 操作和 Frame 的页面策略因此可以独立演进。

==渲染进程不是主进程的可信扩展，主进程才是权限与项目状态的守门人。== 渲染层可以要求启动 Agent、读写文件、打开 Frame，但不能自己访问磁盘、创建子进程或直接给 Frame 注入脚本。Frame 中的用户应用又只和渲染进程里的元素选择器通信，拿不到主进程桥。

| 能力 | 子系统与组件 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 标签与窗口 | Shell：`TabHost`、`TabBook`、`TabViewPool` | 渲染进程、主进程 | 项目打开事件 → `WebContentsView` 与标签状态 | 主进程的 `TabBook` 与窗口记录 | `apps/studio/src/main/tabs/host.ts`、`compose.ts` |
| 类型化 IPC | Shell：`CHANNELS`、`handle`、`on` | Tab、Chrome、Task Manager、Preview | 类型化请求 → 处理器结果或拒绝 | 通道表和发送者到 Project 的映射 | `packages/events/src/channels.ts`、`main/ipc/bridge.ts` |
| 项目隔离 | Workspace：`planWorkspace`、`createWorkspaceFromPlan` | 新建或导入流程 | 仓库路径 → 新分支与 Worktree | `workspaces.json` 与 Git 元数据 | `apps/studio/src/main/workspace/index.ts`、`git.ts` |
| 代码访问 | Code：`resolveInWorktree`、`writeCodeFile` | 代码面板、MCP 工具 | 路径与文本 → 文件字节或拒绝 | Worktree 文件系统 | `apps/studio/src/main/code/scope.ts`、`write.ts` |
| Agent 会话 | Agent：`AgentHost`、`AgentBackend`、`EventLog` | 聊天面板、Project 事件 | prompt → 归一事件与持久记录 | 每个 Project 的会话与 transcript | `apps/studio/src/main/agent-host/index.ts`、`event-log.ts` |
| 外部 Agent | Agent：MCP 服务 | Claude Code、Codex、其他 MCP 客户端 | MCP 工具调用 → 项目、文件、画布操作 | 服务端会话与工具结果 | `apps/studio/src/main/mcp/server.ts`、`index.ts` |
| 页面预览 | Frames：`applyGuestPolicies`、`watchGuest` | 渲染进程的 Frame 容器 | URL → 隔离的 WebView 页面与元素证据 | Chromium 会话分区、Frame 绑定 | `apps/studio/src/main/frames/index.ts`、`preload/guest.ts` |

合并边界会立刻丢掉保护：Renderer 与 Main 合并，页面 XSS 就能直接拿到文件写入与 Git；Agent 与 Workspace 合并，会话的 `cwd` 不再经过注册表；Frame 并进 Shell，用户网页可能越过元素桥拿到主进程能力。

| 合并方案 | 首先失去的东西 | 会出现的具体故障 |
| --- | --- | --- |
| Renderer 与 Main 合并 | 文件、进程与网络的权限边界 | 页面脚本可直接读取任意仓库或启动命令 |
| Agent 与 Workspace 合并 | 会话 `cwd` 的注册表检查 | 误在用户原始 checkout 上启动 Agent |
| Frame 与 Shell 合并 | 用户应用的 untrusted 边界 | 被注入的网页可伪造元素证据进入 prompt |
| Worktree 当作 OS 沙箱 | 进程级权限隔离 | Agent 仍能执行任意本机命令，隔离被误解为安全沙箱 |

### 设计与实践：全景

`Shell` 的边界让权限检查集中到入口。`Agent`、`Work`、`Frames` 可分别测试与替换；真正挡住跨项目访问的是 IPC 门和 Worktree 注册表，而不是渲染组件的自觉。

| 层级 | 适用条件与代价 | 最小契约 | 边界测试 |
| --- | --- | --- | --- |
| 组件层 | 需要让不可信页面与系统能力之间有一道门；代价是多一次进程通信和类型声明 | 发送者身份解析、Project 作用域校验、处理器只接收已解析的 Project | 未登记目录调用会话启动应被拒绝，且不产生子进程 |
| 子系统层 | 需要多个工具共享同一份项目状态，又不能让 UI 直接写磁盘；代价是事件表与桥接口要随功能扩展 | 渲染进程的跨进程能力都经 `CHANNELS` 表中的名字、角色与作用域进入 | 用另一个 Project 的 `cwd` 发起请求，处理器不应被调用 |

## 核心组件逐一拆解

下面按对外职责命名组件。每个组件围绕一个可观察结果：一次桥调用、一棵 Worktree、一条 Agent 事件或一个隔离页面。

### 1. 工作台壳：一个窗口、多个 Tab、一道门

`TabHost` 在同一个 `BaseWindow` 中组织 Chrome view 与每个 Project 的 `WebContentsView`。`composeTabs()` 把标签、预览、恢复、关闭与视图池接好；主进程其他模块只拿到一个 `TabHost`，不必遍历 `BrowserWindow`。

```mermaid
flowchart TD
    accTitle: 一次渲染进程请求如何穿过 IPC 门
    A([Tab 渲染进程]):::entry --> B[预加载桥]:::core
    B --> C{发送者作用域}:::core
    C -->|越权| X[拒绝请求]:::danger
    C -->|通过| D[业务处理器]:::core
    D --> E[(项目状态)]:::store
    D --> F([返回结果]):::ok
```

关键不是“有 IPC”，而是 `C` 在进入 `D` 前运行。`handle()` 用 `senderRole()` 检查角色，再用 `projectOf()` 解析发送者当前展示的 Project；若请求带 `cwd` 或 `docId`，还要确认它属于同一 Project。越权角色直接抛出，Project 不匹配则走拒绝值。类型正确不等于请求合法，真正的授权发生在守卫里。

`preload/bridge.ts` 从同一张表生成 `window.studio`；渲染进程拿不到任意 `ipcRenderer`。`StudioBridge` 由 `BridgeOf`（参数为通道表与 `tab` 角色）推导，表里没有的通道不会出现在桥接口上。

`packages/events/src/channel.ts` 的 `InvokeRow` 与 `FromRenderer` 定义，节选

```ts
interface FromRenderer extends Exposure {
  readonly name: string;
  // 主进程只接受这些角色发来的请求，其余在处理器运行前拒绝。
  readonly from: readonly ViewRole[];
  // project：处理器运行前解析发送者的 Project；project-or-none：允许没有 Project 的视图。
  readonly scope?: ProjectScope;
  // 请求中用于声明 Project 的字段名，主进程会核对归属。
  readonly names?: ProjectClaim;
  readonly request: Request<unknown>;
}
```


**核心设计**：角色与作用域是通道表的一等字段，桥与守卫同源。==处理器拿到的 Project 必须等于发送者当前展示的 Project==，请求声明的 `cwd`/`docId` 也不能指向别处。

#### 设计与实践

| 层级 | 适用条件与代价 | 最小契约 | 边界测试 |
| --- | --- | --- | --- |
| 组件层 | 多视图共享一个主进程时值得做表驱动 IPC；代价是每新增通道都要声明角色与作用域 | 通道名、参数、返回值、允许角色、作用域声明在同一处 | 用不允许的角色发送通道请求，应被拒绝且处理器不执行 |
| 子系统层 | 主进程同时承载多条业务线时，需要把标签、预览与业务状态分开；代价是 `composeTabs()` 的装配复杂度 | `TabHost` 聚合标签能力，标签可见性与选择只由主进程改写 | 关闭一个标签后，其视图不能再向处理器提交项目操作 |

### 2. 项目工作区：Worktree 是边界，不是沙箱

`workspace` 要给 Agent 一个可回滚、可并行、又不污染用户工作区的写入位置。新建 Project 得到 linked worktree：共享对象库，却拥有自己的 `HEAD` 与索引。

```mermaid
flowchart TD
    accTitle: 新项目如何得到一棵可回滚的 Worktree
    A([选择仓库]):::entry --> B{基线可解析}:::core
    B -->|失败| X[拒绝且不改仓库]:::danger
    B -->|成功| C[[创建 Worktree]]:::core
    C --> D{HEAD 校验}:::core
    D -->|失败| R[回滚分支与目录]:::warn
    D -->|成功| E[(注册项目)]:::store
    E --> F([Agent 可启动]):::ok
```

`planWorkspace()` 会先找仓库根，再按远程 `upstream`、`origin/HEAD`、唯一远程分支、`main`/`master`、本地 `main` 的顺序解析基线；解析不到就拒绝，而不是回退到当前 `HEAD`。这是为了防止把用户正在编辑、尚未提交的工作带进 Agent 的“干净副本”。创建时先记下 `baseRef` 对应的提交，`git worktree add --no-track` 之后再核对 `HEAD`，不一致就走回滚。

`workspaces.json` 决定哪些目录允许启动 Agent。`startSession()` 先查 `knownProject(cwd)`，拒绝 artifacts 与不存在的目录；`selectProject` 还查 `isRemovingProject`。in-place 是显式受限的例外。

`apps/studio/src/main/workspace/index.ts` 的 `createWorkspaceFromPlan`，节选，注释为讲解补充

```ts
// 先解析并记住基线提交：worktree add 运行期间这个 ref 仍可能移动。
const expectedCommit = await readCommit(plan.sourceRepoRoot, plan.baseRef);

const added = await addWorktree({
  root: plan.sourceRepoRoot,
  worktreePath: plan.workspacePath,
  branch: plan.branchName,
  // 必须是远程 ref 或本地 main，不能用 HEAD；否则会把未提交工作带进副本。
  startPoint: plan.baseRef,
});

const cut = added.ok && !existsSync(plan.workspacePath)
  ? { ...added, ok: false, err: t('workspace.create.missingFolder') }
  : added;

if (!cut.ok) {
  // 超时或失败的 post-checkout hook 可能留下半成品，必须同时清理目录和分支。
  await removeWorktree(plan.sourceRepoRoot, plan.workspacePath);
  await deleteBranch(plan.sourceRepoRoot, plan.branchName);
  return { ok: false, reason: 'create-failed', detail: cut.err };
}
```


| 项目来源 | 触发条件 | 结果 | 失败后的处理 |
| --- | --- | --- | --- |
| 普通仓库或文件夹 | 用户连接一个本地仓库 | 基于基线新建分支与 Worktree，原仓库不动 | 删除 worktree 与分支，保留错误详情 |
| 无 Git 历史的文件夹 | 仓库根不存在 | 复制到 Onlook 的目录，原文件夹保持不变 | 复制失败时回滚已复制的内容 |
| 外部 Agent 打开的文件夹 | `open_folder` 或显式导入 | 以 in-place 记录，默认只显示不运行内置 Agent | 需要 `in-place-chat` 才允许会话，且不提供建项目与启动服务器工具 |

::warning[Worktree 只隔离目录与分支，不隔离进程权限]。Agent CLI 以当前用户身份运行，能执行 shell、访问网络、读写其权限允许的其他位置；已核对源码没有把它放进独立的 OS 沙箱。把“Agent 在 Worktree 中工作”当作安全保证，会高估隔离强度。

#### 设计与实践

| 层级 | 适用条件与代价 | 最小契约 | 边界测试 |
| --- | --- | --- | --- |
| 组件层 | 需要并行实验、可丢弃的修改和清晰的 Git 差异时，Worktree 比复制仓库便宜；代价是分支与目录要成对清理 | 基线只取已确认的 ref；创建后校验 HEAD；失败同时清理分支与目录 | 本地 `HEAD` 与 `origin/main` 不同且工作区有未提交修改时，新 Worktree 的 HEAD 应等于 `origin/main`，原文件保持不变 |
| 子系统层 | 需要让 Agent、文件工具和 Git 状态共享同一工作目录；代价是每个 Project 都要维护可用性与移除状态 | 只有注册表中的目录能启动会话，in-place 是显式受限的例外 | 未登记目录直接调用 `session.start` 应被拒绝，且不创建子进程 |

### 3. Agent 运行时：把两个 CLI 折成一条事件流

Onlook 不自己实现模型调用循环。Claude 走 Agent SDK，Codex 走 `codex app-server` 的 JSON-RPC，两者都在用户电脑上使用用户自己的订阅。Onlook 只负责把协议差异挡在适配层，把阅读、编辑、审批归一为 `StudioEvent`。

#### 3.1 AgentHost 与事件日志

`AgentHost` 以 Project 的 `cwd` 为键维护会话。`agent:command` 把 prompt、停止、权限回答、模型切换转发给对应 `AgentBackend`；后端各自持有 `EventLog`，为事件补上 `sessionId`、`eventId`、`seq`、`ts`，再由 Host 按 `cwd` 路由到 Tab。

先看这一层的类型关系。`AgentSession` 没有显式写 `implements AgentBackend`，但通过结构类型满足接口；`AppServerSession` 则显式实现该接口。

```mermaid
classDiagram
    accTitle: 两个后端共享事件日志与投影
    class AgentBackend {
        <<interface>>
        +events StudioEvent[]
        +isStreaming boolean
        +prompt(text, attachments, context) boolean
        +interrupt() Promise~void~
        +close() Promise~void~
    }
    class AgentSession
    class AppServerSession
    class EventLog {
        +events StudioEvent[]
        +push(event)
        +eventsSince(sinceSeq)
    }
    class TranscriptStorage
    class SessionProjection {
        +append(events) SessionState
    }
    class StudioEvent {
        +sessionId string
        +seq number
        +type string
    }
    AgentBackend <|.. AppServerSession
    AgentSession ..|> AgentBackend : 结构满足
    AgentSession *-- EventLog
    AppServerSession *-- EventLog
    EventLog *-- StudioEvent
    TranscriptStorage ..> StudioEvent
    SessionProjection ..> StudioEvent
```

类图中，`EventLog` 是“只由后端写”的序列化状态，`TranscriptStorage` 消费事件写盘，`SessionProjection` 则是渲染进程里的纯折叠器。它们之间没有双向引用：后端不依赖 React，渲染层也不持有 SDK 会话。`AgentBackend` 的 `prompt()` 返回布尔值，表示命令是否被接受，而不是模型是否成功回答；真正的结果稍后以事件到达。

| 维度 | Claude 路径 | Codex 路径 |
| --- | --- | --- |
| 入口 | `@anthropic-ai/claude-agent-sdk` 的 `query()` | 子进程 `codex app-server` 的 JSON-RPC |
| 会话单位 | SDK 会话与 `Query` | JSON-RPC thread 与 turn |
| 事件来源 | SDK 消息与 hook 回调 | `turn/started`、`item/completed` 等通知 |
| 停止语义 | 进入本地 `interrupting`，等 `result` 或本地取消收束 | 记录 outstanding 请求，等待 turn 结算 |
| 交互差异 | 由适配层把工具、审批、问题、计划等归一 | 同一事件类型，但具体字段与阶段不同 |

[Codex app-server 文档](https://learn.chatgpt.com/docs/app-server.md) 规定 JSON-RPC 2.0 省略 `jsonrpc`，以 `thread/start`、`turn/start` 推进会话。`appserver/` 把通知翻成统一事件；Claude 侧做同样的事。

`apps/studio/src/main/agent-host/backend.ts` 的 `AgentBackend`，节选，注释为讲解补充

```ts
export interface AgentBackend {
  readonly cwd: string;
  // 渲染层只读这一份事件，不接触 Claude SDK 或 Codex 的原始消息。
  readonly events: readonly StudioEvent[];
  readonly isStreaming: boolean;
  eventsSince(sinceSeq?: number): StudioEvent[];

  // 返回是否接受命令；结果通过事件异步到达。
  prompt(text: string, attachments?: PromptAttachment[], context?: string, origin?: PromptOrigin): boolean;
  open(): void;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}
```


#### 3.2 MCP 接入面

内置 Agent 之外，Onlook 还监听本机 MCP 服务，让 Claude Code、Codex 或其他 MCP 客户端操作画布、项目与文件。它与内置会话共享项目注册表和工具语义，但不共享会话内存；外部客户端经 HTTP 会话调用工具。

```mermaid
flowchart TD
    accTitle: 外部 Agent 如何通过本机 MCP 进入项目
    A([外部 Agent]):::external --> B{Origin 与令牌}:::core
    B -->|无令牌| C[OAuth 授权]:::warn
    C --> D{本机回调验证}:::core
    D -->|失败| X[拒绝]:::danger
    D -->|通过| E[工具服务]:::core
    B -->|有效| E
    E --> F[(项目与画布)]:::store
    F --> G([返回资源内容]):::ok
```

打包构建中的 MCP 服务默认绑定 `127.0.0.1:47820`，拒绝带 `Origin` 的请求，并要求令牌或本地 OAuth。[MCP 传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 也要求本机 Streamable HTTP 校验 `Origin`、只监听回环并认证；`refusal()` 在工具前检查；未带令牌的 `/mcp` 请求进入本机 OAuth 流程，经本机回调确认后仍以回环来源为限。

`apps/studio/src/main/mcp/server.ts` 的 `refusal`，节选，注释为讲解补充

```ts
function refusal(req: IncomingMessage, token: string, port: number): Refusal | undefined {
  // 有 Origin 的请求一律拒绝，挡住浏览器跨站访问本机端口。
  if (req.headers.origin !== undefined) return { status: 403, reason: 'origin' };

  const given = presentedToken(req);
  if (given === undefined) return { status: 404, reason: 'no-token' };
  // 摘要后做恒定时间比较，避免按字节提前返回泄露令牌前缀。
  if (!sameToken(given, token)) return { status: 404, reason: 'wrong-token' };
  // 只接受回环地址的 Host，防止 DNS 重绑定后的域名访问。
  if (!isOurHost(req, port)) return { status: 404, reason: 'host' };
  return undefined;
}
```


#### 设计与实践

| 层级 | 适用条件与代价 | 最小契约 | 边界测试 |
| --- | --- | --- | --- |
| AgentHost 组件 | 需要同时接两个模型 Harness，且 UI 不能依赖任一 SDK；代价是事件字段要保持向后兼容 | 每个会话只经 `AgentBackend` 交互；事件序号单调；流式块可压缩 | 同一会话重放旧 `seq` 应被忽略；出现序号缺口必须触发快照补读 |
| MCP 组件 | 需要让外部 Agent 使用 Onlook 的本地能力；代价是令牌、OAuth 与本地端口治理 | 回环绑定、拒绝 `Origin`、校验 Host、先取摘要再恒定时间比较、外部调用走同一工具服务 | 伪造 `Origin` 或错误 Host 的请求应在进入工具前被拒绝 |
| Agent 子系统 | 内置会话与外部调用共享项目状态，但不应共享进程与内存；代价是两套接入都要遵守项目作用域 | 两条入口都只以已登记 Project 为目标，事件与工具结果不跨项目混写 | 用另一 Project 的路径发起 MCP 文件写入，应返回拒绝而不是写入 |

### 4. 预览 Frame：不可信页面如何只交出证据

开发 Frame 不是截图，而是加载本机开发服务器的 `<webview>`。用户应用可含任意第三方脚本，不能获得渲染页那套预加载桥。`main/frames/index.ts` 按 `src` 分流：开发页注入 guest preload，Artifact 删除 preload。

```mermaid
flowchart TD
    accTitle: 开发页面与 Artifact 的不同注入策略
    A([Frame 准备挂载]):::entry --> B{来源是开发页}:::core
    B -->|是| C[注入 Guest 预加载]:::core
    B -->|否| D[移除预加载]:::warn
    C --> E[开发 Frame 会话]:::store
    D --> F[Artifact 独立会话]:::store
    E --> G[读取元素证据]:::ok
    G --> H([返回渲染进程]):::entry
```

`applyGuestPolicies()` 先按 `src` 判定开发 Frame，再写 `preload` 与分区；顺序不能交换。若先写死 `preload`，Artifact 也能拿到元素选择器并伪造 `ElementEvidence` 进入 prompt；源码注释直接点出了这个风险。

开发 Frame 共享 `persist:studio-frames`，可复用登录态，也共享连接池与配额；`watchGuest()` 固定缩放、阻止弹窗并限制主框架导航。Guest preload 只做覆盖层、几何与脱敏证据，经 `sendToHost` 交回宿主。

`apps/studio/src/main/frames/index.ts` 的 `applyGuestPolicies`，节选，注释为讲解补充

```ts
export function applyGuestPolicies(webPreferences: Electron.WebPreferences, params: Record<string, string>): void {
  const devFrame = isDevFrameSrc(params['src']);

  hardenGuestPreferences(webPreferences);

  if (devFrame) {
    // 只有本机开发页面能拿到元素桥，且使用独立会话分区。
    webPreferences.preload = guestPreload();
    webPreferences.partition = FRAMES_PARTITION;
  } else {
    // Artifact 不注入预加载：否则页面可伪造元素证据进入 Agent 上下文。
    delete webPreferences.preload;
    webPreferences.partition = ARTIFACTS_PARTITION;
  }

  params['allowpopups'] = 'false';
}
```


#### 设计与实践

| 层级 | 适用条件与代价 | 最小契约 | 边界测试 |
| --- | --- | --- | --- |
| 组件层 | 需要让画布读取真实页面，又不能让页面获得主进程能力；代价是元素证据必须脱敏并限制体积 | 只有开发 Frame 有 preload；Artifact 没有；Frame 只能 `sendToHost` | Artifact 挂载时 `webPreferences.preload` 应为空，且会话分区不同于开发 Frame |
| 子系统层 | 需要让多个 Frame 共享登录态又保持 Artifact 隔离；代价是共享会话的连接数竞争与内存占用 | 开发页与 Artifact 落在不同会话分区；导航、弹窗、缩放由主进程统一约束 | 页面 `window.open` 应被拒绝；把开发 Frame 侧脚本改为 Artifact 后不应能发出元素证据 |

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 三条链路如何共用一次请求
  N0["用户请求"]
  N1["项目何时可用"]
  N2["改动何时可见"]
  N3["停止何时生效"]
  N0 -->|"共用同一次请求"| N1
  N0 -->|"共用同一次请求"| N2
  N0 -->|"共用同一次请求"| N3
```

三条链路共用同一次用户请求：第一条看“项目何时可用”，第二条看“改动何时可见”，第三条看“停止何时生效”。图中实线为调用，虚线为返回或事件。

### 链路 1：打开仓库，直到 Agent 可以接收 prompt

```mermaid
sequenceDiagram
    accTitle: 打开项目并启动 Agent 会话
    participant U as 渲染进程
    participant S as TabHost
    participant W as 项目工作区
    participant D as 注册表与 Git
    participant A as AgentHost
    participant C as Claude 或 Codex

    U->>S: 请求打开项目
    S->>W: 规划 Worktree
    W->>D: 解析基线并创建分支目录
    alt 基线或建树失败
        D-->>W: 失败详情
        W-->>U: 拒绝或回滚结果
    else 创建成功
        D-->>W: 新路径与分支
        W-->>S: 注册项目
        S->>A: 选择项目并启动会话
        A->>A: 检查注册表与目录
        A->>C: 启动 SDK 或 app-server
        C-->>A: 会话与片段事件
        A-->>U: agent:event 批次
    end
```

这条链路有两个状态提交点。第一个是 Worktree 创建成功并登记；第二个是 `AgentHost` 确认 `knownProject()` 之后创建会话。两者之间是可失败的：基线解析失败时原仓库不变；`worktree add` 超时或 `HEAD` 不一致时，目录与分支都会被回滚。

会话启动是异步的。`startSession()` 先检查目录、in-place 限制与工具可用性，再按 Harness 选择 `query()` 或 `app-server`。事件由 `handleEvent()` 路由，恢复中的 transcript 分批发送；渲染进程用 `agentSnapshot` 的 `sinceSeq` 追赶历史。

### 链路 2：一次设计指令如何变成可见更新

```mermaid
sequenceDiagram
    accTitle: 设计指令到 Frame 可见更新
    participant U as 渲染进程
    participant A as AgentHost
    participant C as Claude 或 Codex
    participant W as Worktree
    participant V as 开发服务器
    participant F as Frame 页面

    U->>A: prompt 与元素证据
    A->>C: 投递会话输入
    C->>W: 读取并编辑源码
    C-->>A: tool.start 与文本增量
    A-->>U: StudioEvent
    W-->>V: 文件变化事件
    V-->>F: HMR 推送或重载
    alt 工具失败
        C-->>A: tool.end failed
        A-->>U: 失败事件与错误文本
    else 工具成功
        C-->>A: tool.end completed
        A-->>U: 文件变化与完成事件
    end
    Note over U,F: 页面更新对用户可见
```

Onlook 不截获 Agent 的每次文件写入，也不把 DOM 修改写回源码。提交点是 Worktree 中的文件：CLI 改文件，开发服务器监听，Frame 通过 HMR 或重载显示。Onlook 只看到工具事件、文件变化观察与 Git 差异，不保证每个 `tool.start` 都对应一次成功写入。

因此，工具失败时 UI 能看到错误，但工作区可能已经留下部分修改；恢复的责任在 Agent 和用户，而不是某个隐藏的事务。读这条链路时，应把 `tool.end failed` 理解为“这次工具调用失败”，而不是“整次 turn 回滚”。

### 链路 3：停止不是同步取消

停止按钮不会让本地进程立刻消失。Claude 后端先进入 `interrupting`，等待 SDK 返回 `result` 或本地取消；Codex 后端记录未结算请求，等待 turn 完成结算。`isStreaming` 与“回合是否仍打开”不是同一个布尔量，前者继续反映流是否还在推，后者决定是否允许新 prompt。

```mermaid
stateDiagram-v2
    accTitle: Claude 回合的中断与收束
    [*] --> 空闲
    空闲 --> 进行中: 开始
    进行中 --> 中断中: 用户停止
    中断中 --> 空闲: 收到结果
    中断中 --> 空闲: 本地取消
    进行中 --> 空闲: 收到结果
    进行中 --> 已关闭: 关闭会话
    中断中 --> 已关闭: 关闭会话
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 | 尚未开始，或收到 `result` | 没有打开的回合；`streaming` 由流事件单独维护 | 发送新 prompt |
| 进行中 | `begin` 或收到流事件 | 回合打开，可接收 steer/stop | 停止、继续输入 |
| 中断中 | 用户停止或会话关闭请求 | 已发出中断，但结果仍可能到达；不能假定立即空闲 | 等待结果，避免重复停止 |
| 已关闭 | `close()` | 不再接受事件 | 重新创建会话 |

`apps/studio/src/main/agent-host/turn-lifecycle.ts` 的 `ClaudeTurnLifecycle.dispatch`，节选，注释为讲解补充

```ts
case 'interrupt':
  this.phase = {
    kind: 'interrupting',
    turn: this.turnOpen ? 'open' : 'settled',
    streaming: phase.streaming, // 流状态不会被停止按钮直接清零
    boundary: 'boundary' in phase ? phase.boundary : 'waiting',
    handoff: 'handoff' in phase ? phase.handoff : 'handed-off',
  };
  return;
case 'result':
  // result 关闭回合，但流可能还有尾部事件；不要在这里强行把 streaming 置为 false。
  this.phase = { kind: 'idle', streaming: phase.streaming };
  return;
```

Codex 的 `AppServerTurnLifecycle` 把 `outstanding` 计数与 thread 活跃度分开：请求加一、结算减一，只有 `outstanding===0 && thread==='inactive' && !streaming` 才回到 idle。所以 UI 不能只靠 `isStreaming`。

## 关键机制与设计取舍

下面三节把最能复用的部分单独拉出来。它们分别对应：事件协议、文件写入边界、IPC 作用域。每个机制都可以脱离 Onlook 复刻成更小的系统。

### 机制：双 Harness 归一为可恢复事件流

读图目标：看清两个原生协议怎样在写入日志前变成同一种事件，以及渲染端怎样从序号缺口恢复。

```mermaid
flowchart TD
    accTitle: 两个原生协议汇入同一事件日志
    A([Claude 消息]):::external --> C[Claude 适配器]:::core
    B([Codex 通知]):::external --> D[AppServer 适配器]:::core
    C --> E[EventLog 归一]:::core
    D --> E
    E --> F[(Transcript 压缩保存)]:::store
    E --> G[按项目路由]:::async
    G --> H([渲染进程折叠]):::entry
```

`Claude 适配器` 与 `AppServer 适配器` 不把 SDK 对象直接交给 UI。它们分别解析原生消息，统一成 `message.user`、`text.start/delta/end`、`tool.start/update/end`、`permission.requested/resolved` 等事件，再由 `EventLog` 填写 `eventId`、`seq`、`ts`。日志可以压缩已完成块，但序号在会话内保持单调；渲染端据此区分“重复”“缺失”和“新事件”。

```mermaid
flowchart TD
  accTitle: 序号缺口与快照交错的处理
  N0["SessionViewModel"]
  N1["忽略该事件"]
  N2["先应用已有批次"]
  N3["read()"]
  N4["主进程"]
  N5["finish()"]
  N6["折叠器"]
  N0 -->|"append() 序号不递增"| N1
  N0 -->|"append() 序号跳号"| N2
  N2 -->|"再发起一次"| N3
  N3 -->|"sinceSeq 取快照"| N4
  N4 -->|"返回快照"| N5
  N5 -->|"交错时补齐并重送"| N6
```

`SessionViewModel.append()` 遇到 `seq <= lastSeq` 会忽略，遇到 `seq > lastSeq + 1` 会先应用已有批次，再发起一次 `read()`，用 `sinceSeq` 向主进程取快照。快照与实时流可能交错，因此 `finish()` 先补齐快照中不晚于 `lastSeq` 的事件，再把更大的事件按序号重新送入折叠器。

`apps/studio/src/renderer/src/chat/sessionViewModel.ts` 的 `SessionViewModel.append`，节选，注释为讲解补充

```ts
append(events: readonly StudioEvent[]): Read | undefined {
  const batch: StudioEvent[] = [];
  let lastSeq = this.state.lastSeq;
  let gap: Read | undefined;
  for (const event of events) {
    // 补读快照尚未返回时，先把同会话的实时事件暂存。
    if (this.admission.phase === 'reading' && (this.sessionId === undefined || event.sessionId === this.sessionId)) {
      this.admission.pending.push(event);
      continue;
    }
    if (event.sessionId !== this.sessionId) {
      this.apply(batch);
      batch.length = 0;
      this.reset(event.sessionId);
      lastSeq = 0;
    }
    // 重复序号直接丢弃，避免重连或重放把同一工具调用计两次。
    if (event.seq <= lastSeq) continue;
    if (event.seq > lastSeq + 1) {
      this.apply(batch);
      batch.length = 0;
      gap = this.read(); // 发现空洞，按 sinceSeq 补读快照。
      if (this.admission.phase === 'reading') this.admission.pending.push(event);
      continue;
    }
    batch.push(event);
    lastSeq = event.seq;
  }
  this.apply(batch);
  return this.admission.phase === 'reading' && this.admission.request.id === gap?.id ? gap : undefined;
}
```

这个设计的代价是会话层必须维护“快照补读期间到达的实时事件”，否则容易出现旧快照覆盖新事件。Onlook 用 `pending` 暂存并重新排序解决；更简单的替代是断线后整段重放，但代价是长会话每次重连都要重传全部历史。最小契约应保留三条：会话内单调 `seq`、重复事件幂等、缺口可补读。

::principle[把模型差异关在适配层，把序号与幂等留给协议层]。Adapter 的复杂度可以增加，但渲染层不应知道“这是 Claude 的 `result` 还是 Codex 的 `turn/completed`”。

### 机制：Worktree 信任边界与写入围栏

读图目标：看清一个路径请求怎样在到达文件系统前被判定为“在自己项目内”，以及为什么写回前还要校验内容哈希。

```mermaid
flowchart TD
    accTitle: 路径围栏与过期写入检查
    A([写入请求]):::entry --> B[解析真实路径]:::core
    B --> C{仍在工作区内}:::core
    C -->|越界| X[拒绝越界]:::danger
    C -->|是| D{哈希匹配}:::core
    D -->|不一致| S[拒绝覆盖]:::warn
    D -->|一致| E[(原子写入)]:::store
    E --> F([返回新快照]):::ok
```

`resolveInWorktree()` 先对最近的存在祖先做 `realpath`，再拼回尚不存在的路径层级；这样既能识别通过符号链接逃出工作区的路径，也能处理尚不存在的目标文件。它还会拒绝解析后进入 `.git` 的路径，并套用 `exclusions` 排除 `node_modules`、构建输出等目录。写入层再比较磁盘内容的 SHA-256 与请求携带的 `expected.hash`，不一致就返回 `stale`。

`apps/studio/src/main/code/scope.ts` 的 `resolveInWorktree`，节选，注释为讲解补充

```ts
const root = canonicalPath(worktree);
const anchor = nearestCanonical(resolve(root, requested));
if (anchor === undefined) return { ok: false, code: 'out-of-scope' };
// 先判断真实祖先是否在根内，再拼回尚不存在的路径段。
if (!isContainedIn(anchor.canonical, root)) return { ok: false, code: 'out-of-scope' };

const path = join(anchor.canonical, ...anchor.rest);
if (!isContainedIn(path, root)) return { ok: false, code: 'out-of-scope' };
// 在解析后的路径上判断 .git，避免 src/../.git 或链接绕过。
if (reachesGitDir(root, path)) return { ok: false, code: 'out-of-scope' };
return { ok: true, path };
```

```ts
// 磁盘内容已变：拒绝覆盖，让调用方重新读取或合并。
const hash = createHash('sha256').update(onDisk).digest('hex');
if (hash !== request.expected.hash) return { ok: false, code: 'stale' };
// 内容未变才原子替换，避免编辑器或 Agent 的并发写入互相覆盖。
writeAtomicFile(scope.path, bytes, { mode: request.expected.mode });
```

哈希检查是乐观并发控制，不是文件锁：两个写入者都读到旧内容时，只有一个能成功；另一个收到 `stale`，必须重新读取。这个取舍适合“读取后短暂编辑再写回”的编辑器，但不适合需要长事务的多写者场景。更简单的替代是每次写入都直接覆盖，代价是静默丢失他人的修改；最小契约是“写入必须携带所基于的内容版本”。

::warning[这层检查只覆盖 Onlook 自己的文件 API]。内置 Agent CLI 通过自己的工具直接改 Worktree，不走 `writeCodeFile()` 的哈希检查；因此 Worktree 是目录隔离，哈希检查是 UI/MCP 文件通道的并发保护，两者不是同一层安全机制。

### 机制：类型化 IPC 的作用域闭合

读图目标：看清“类型正确”为什么还不够，以及发送者身份和请求声明的项目如何一起决定请求可否执行。

```mermaid
sequenceDiagram
    accTitle: 请求携带另一项目路径时为什么不会执行
    participant T as Tab 页面
    participant M as IPC 门
    participant P as 当前 Project
    participant H as 处理器

    T->>M: codeWrite 携带 cwd 与内容
    M->>M: 解析发送者所属视图
    M->>P: 读取当前 Project
    M->>M: 规范化请求 cwd
    alt 属于当前 Project
        M->>H: 传入已解析的 Project
        H-->>T: 写入结果
    else 指向另一 Project
        M-->>T: 返回拒绝结果
    end
```

`handle()` 在调用处理器前完成三件事：根据 `event.sender` 找到注册的视图角色，检查该角色是否在通道的 `from` 中，再用 `senderProject(sender.id)` 找到该视图当前展示的 Project。若通道声明了 `names: 'cwd'`，`claimsOwnProject()` 会用 `canonicalPath()` 比较请求里的路径与当前 Project 的根目录；不一致时 `projectOf()` 返回 `undefined`，处理器不会被调用。

`apps/studio/src/main/ipc/project-scope.ts` 的 `claimsOwnProject`，节选，注释为讲解补充

```ts
export function claimsOwnProject(project: SenderProject, claim: ProjectClaim, request: unknown): boolean {
  const named = typeof request === 'object' && request !== null ? (request as Record<string, unknown>)[claim] : undefined;
  if (typeof named !== 'string') return false;
  // Canvas 文档按 docId 绑定，文件请求按规范化后的目录绑定。
  if (claim === 'docId') return named === project.canvasDocument;
  // 规范化路径后再比较，防止 ../ 或不同拼写绕过。
  return !named.includes('\0') && canonicalPath(named) === project.root;
}
```

`CodeWriteRequest` 可装任意路径，只有 `claimsOwnProject()` 知道它是否属于发送者的 Project。简化方案是只认通道、不认项目，代价是一个被攻破的 Tab 能读写所有打开的项目。

::principle[类型约束接口形状，运行时约束数据归属]。把 `scope` 与 `names` 放进通道表，才能让“忘记检查项目”变成一次可审查的声明缺失，而不是散落在处理器里的偶然遗漏。

## 实践建议与设计启示

Onlook 的选择并不都适合照搬。下面的迁移表先区分“值得保留的原则”和“必须按场景调整的部分”，再给出最小接入、部署边界与排障路径。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 用户代码必须留在本机，且 Agent 不能污染原工作区 | 用 Git Worktree 或等价副本隔离写入，并让基线来自明确 ref | 若团队已有远程开发环境，可以改为容器卷或远端分支；若只需要临时一次修改，轻量分支即可 | 用不同的本地 `HEAD` 与远程基线，检查新工作区从正确提交切出 |
| 两种 Agent 协议都持续演进 | 用统一事件协议隔离 SDK；事件带序号与类型 | 事件字段要按产品需要裁剪，不必复制 Onlook 的全部工具事件 | 重放重复 `seq`、缺失 `seq`，检查幂等与补读 |
| 多个 Tab 共享一个主进程 | 通道表驱动 IPC，发送者与 Project 作用域在处理器前校验 | 单窗口单项目应用可简化为角色校验，但仍应保留路径声明检查 | 用另一项目路径调用写接口，确认处理器不执行 |
| 用户页面是不可信内容 | 页面与应用 API 隔离；逐类页面决定是否注入脚本 | 不需要元素选择的预览可完全移除预加载，只保留导航与权限策略 | 检查 Artifact 无 preload、开发 Frame 有 preload，且弹窗被拒绝 |
| 外部 Agent 需要访问本地画布 | 本机服务只监听回环，认证与 Origin 检查放在工具前 | 纯 CLI 工具可改用 stdio；跨机访问需要额外的 TLS 与网关鉴权 | 伪造 Origin、错误 Host、错误令牌分别请求，均应被拒绝 |

### 最小接入：从目录到运行组件

下图把仓库目录与运行时组件对应起来。它不是部署图，而是“读源码时先看哪几个文件”的导航图。

```mermaid
flowchart TD
    accTitle: 从仓库目录到运行组件
    subgraph Renderer[渲染进程]
        R[renderer/src]:::entry
        P[preload/bridge.ts]:::core
    end
    subgraph Shared[共享契约]
        E[packages/events]:::core
    end
    subgraph Main[主进程]
        I[main/ipc]:::core
        A[main/agent-host]:::core
        W[main/workspace]:::core
        F[main/frames]:::core
    end
    R --> P --> I
    I --> A
    I --> W
    I --> F
    A --> E
```

阅读顺序建议是：先看 `packages/events/src/channels.ts` 的表，再看 `main/ipc/bridge.ts` 的守卫，然后看 `main/workspace/index.ts` 与 `main/agent-host/index.ts`，最后看 `main/frames/index.ts`。`preload/bridge.ts` 是桥的生成端，`renderer/src/chat/useAgentSession.ts` 是事件消费端；两侧都不需要理解对方的框架。

从源码构建时，官方 `SOURCE_BUILD.md` 给出的最小步骤是安装依赖、构建、启动。它无需 Onlook 账号或 `.env`，只有聊天时需要连接自己的 Agent 账号。

```bash
git clone https://github.com/onlook-dev/onlook.git
cd onlook
bun install --frozen-lockfile --cpu='*'
bun run build
bun dev
```

### 部署边界

```mermaid
flowchart TD
    accTitle: 本地运行时的进程与外部依赖
    subgraph Host[本机]
        subgraph Electron[Electron 应用]
            Main[主进程]:::core
            UI[渲染进程]:::entry
        end
        subgraph UserApp[用户应用]
            Frame[Frame 页面]:::external
            Dev[开发服务器]:::external
        end
        CLI[Agent CLI]:::external
        Work[(Worktree)]:::store
    end
    Cloud([模型服务]):::external

    UI -->|类型化 IPC| Main
    Main -->|spawn| CLI
    CLI -->|订阅请求| Cloud
    CLI -->|读写| Work
    Main -->|创建与校验| Work
    Work -.->|文件变化| Dev
    Dev -->|HMR 与页面| Frame
```

主进程不直接连模型服务，连接由用户自己的 Agent CLI 完成。主进程管 Worktree 与子进程，开发服务器和 Frame 属于用户应用侧。Agent 不回复时先看 CLI 连接状态，而不是先看 Frame。

### 选型判断

```mermaid
flowchart TD
    accTitle: 应该选择哪种代码隔离方式
    A([需要 Agent 改代码]):::entry --> B{代码在本机可信}:::core
    B -->|否| C[容器或远端沙箱]:::warn
    B -->|是| D{需要并行实验}:::core
    D -->|否| E[临时分支或副本]:::warn
    D -->|是| F[Git Worktree]:::ok
    C --> G([保留提交边界]):::ok
    E --> G
    F --> G
```

代码在本机且 Agent 需频繁读写时，Worktree 创建与切换成本最低。代码不可信或需限制系统调用时，应改用容器、虚拟机或远端沙箱；只需一次性修改时，单分支或临时副本更简单。

### 排障顺序

```mermaid
flowchart TD
    accTitle: Agent 没有改到代码时按什么顺序排查
    A([Agent 没有改到代码]):::entry --> B{会话 cwd 正确}:::core
    B -->|否| C[检查项目注册与 Worktree]:::danger
    B -->|是| D{预览已更新}:::core
    D -->|否| E[检查开发服务器与 Frame URL]:::warn
    D -->|是| F{Git 有差异}:::core
    F -->|否| G[检查 Agent 写入位置]:::danger
    F -->|是| H([提交或创建 PR]):::ok
```

排障先确认会话在正确的 Worktree，再确认开发服务器在提供该目录，最后看 Frame URL。git 无差异而预览变了，可能是缓存或另一份目录；git 有差异而预览没变，查 HMR 与 Frame 绑定。

::success[可验证的成功结果]。在 Worktree 中改一个可见文案，预览随后更新，`git diff` 只出现在目标分支，原 checkout 的未提交修改保持不变。这个结果同时验证了目录隔离、事件驱动与 Frame 预览三条链路。

### 已知限制与未说明之处

- Worktree 不是 OS 级沙箱；Agent CLI 仍以当前用户权限执行命令。需要强隔离时，应把 Agent 放到容器或远端环境。
- `EventLog` 会压缩已完成的流式块，因此 transcript 适合恢复 UI，不等价于逐 token 审计日志。
- 开发 Frame 与 Artifact 使用不同的 Chromium 会话，但共享 `persist:studio-frames` 的多个开发 Frame 仍会争抢同源连接数。
- 当前测试可核对 Worktree 基线、路径越界、过期写入与事件补读；`tests/e2e/isolation.e2e.ts`、`code/scope.test.ts`、`code/write.test.ts`、`chat/sessionViewModel.test.ts` 是具体证据，但材料未说明每条 UI 链路都有端到端覆盖。
- 生产部署拓扑、云端 relays 的完整网络边界，以及所有第三方框架的兼容范围，不在本文已核对范围内，材料未说明。

## 参考来源

### 相关高星 GitHub 仓库

- [openai/codex](https://github.com/openai/codex)：官方 Codex CLI 与 app-server 实现，可对照 Onlook 的 `AppServerSession` 如何把 thread、turn、approval 通知翻译成统一事件。
- [OpenHands/OpenHands](https://github.com/OpenHands/OpenHands)：另一个把多种 coding agent 放到统一控制台与运行后端前的实现，适合比较“Agent 控制面”与“工作区隔离”的不同取舍。
- [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk)：官方 TypeScript MCP SDK，可核对 Streamable HTTP、工具注册与传输层认证的边界。

### 相关深度文章与官方资料

- [How Onlook is built](https://docs.onlook.com/developers/architecture)：官方当前桌面版架构说明，确认 Worktree、Frame 与双 Harness 的产品级边界，并明确 v1 浏览器版已分叉。
- [git-worktree 文档](https://git-scm.com/docs/git-worktree)：解释 linked worktree 与主工作树共享对象库、各自持有 `HEAD` 和索引的语义，是理解隔离粒度的基础。
- [Codex App Server](https://learn.chatgpt.com/docs/app-server.md)：定义 Codex 的 JSON-RPC 消息、thread/turn 生命周期与恢复行为，可对照 Onlook 的 AppServer 适配层。
- [Event Sourcing](https://martinfowler.com/eaaDev/EventSourcing.html)：解释事件日志、重建状态、重放与外部副作用边界，可用来判断 Onlook 的事件流哪些部分是事件溯源、哪些只是状态投影。
- [Electron Security](https://www.electronjs.org/docs/latest/tutorial/security)：列出隔离不可信内容、校验 IPC sender、禁用弹窗与限制导航的通用原则，对应 Frame 与桥的安全设计。
- [MCP Transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)：规定本机 Streamable HTTP 的 Origin 校验、回环监听与认证要求，是核对 MCP 入口的直接规范依据。
