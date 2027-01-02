---
slug: browsermcp-mcp-architecture
title: BrowserMCP 源码导读：用户 Chrome 如何成为 MCP 工具
summary: 从 Thin/Daemon 进程分工、六位码配对到 CDP 桥与后台标签仿真，拆解 BrowserMCP 如何把用户已登录的 Chrome 封装成可验证的 MCP 工具，并给出可迁移的边界设计与复现路径。
topics:
- mcp
- computer-use
tags:
- modelcontextprotocol
- typescript
- browser-automation
- browser-extension
- claude
language: zh
status: published
access: free
published_at: 2027-01-02T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/browsermcp/mcp
  references: []
  generated_at: 2027-01-02T12:57:51.332Z
---

# BrowserMCP 源码导读：用户 Chrome 如何成为 MCP 工具

## 核心结论

BrowserMCP 面向的不是无头浏览器，而是**用户已经登录、已经装有扩展的真实 Chrome**。这决定了它不能只做一个 MCP 进程：浏览器控制必须跨三个信任边界，分别由 Thin 进程、每用户唯一的 Daemon 和扩展后台承担。

- **Thin 进程负责“接入”，不负责“控制”**：每个 AI 应用各启一个 stdio MCP 进程，只转发 `tools/list` 与 `tools/call`，并代表客户端解析相对文件路径。
- **Daemon 负责“编排”，浏览器按槽位隔离**：一个用户只有一个 Daemon，持有 Playwright、CDP 桥、扩展连接和公共标签 ID；每个 Chrome 配置是一个 **BrowserSlot**。
- **扩展负责“同意与拒绝”**：配对、隐身窗口、浏览器页面、Stop、越界 CDP 方法都由扩展在本地复核，不因 Daemon 请求而放行。
- **最脆弱的边界是 DOM 与后台标签**：==输入前必须确认标签可见==，否则鼠标事件会挂起并在标签可见后补发；源码用焦点仿真和可见性检查把这条风险收进引擎。
- **它适合“复用登录态”的场景，不适合“隔离、并发、可丢弃”的 CI 自动化**。需要干净浏览器上下文时，独立的 Playwright 类方案更直接。

::principle[凡是安全策略，控制面与执行面各检查一次；凡是跨进程身份，由持有状态的一方签发]

## 背景

MCP 把工具调用统一成客户端与服务器之间的协议，浏览器自动化因此出现了两条路线：一条是启动受控的浏览器上下文，另一条是接管用户日常使用的浏览器。前者可重复、易隔离；后者天然带着登录态和扩展，却要回答“谁有权控制”“多个 AI 应用怎么共享”“标签页被切走或隐藏后还能不能操作”等问题。

BrowserMCP 2.x 选择后者。仓库拆成四个包：`packages/mcp` 产出 Thin 与 Daemon，`packages/protocol` 定义扩展协议与配对。

`packages/extension-core` 提供扩展侧浏览器控制，`apps/extension` 是可加载的 Chrome 扩展。本文以 `main` 分支的 `@browsermcp/mcp` 2.5.0 为准。

浏览器侧的限制是架构起点：MV3 service worker 会休眠，`chrome.debugger` 通过 tabId 附加、没有可直接连接的浏览器级目标，扩展不能监听本机端口。

Playwright 的 `connectOverCDP` 又需要完整 CDP 端点，Daemon 正是把“会休眠的扩展”与“稳定自动化会话”隔开。

## 深入分析

下面的系统全景先给出一条真实用例，再拆开各子系统；核心组件部分解释职责边界与代码证据；运行链路与机制部分则回答几个最容易误读的边界：配对码为什么安全、CDP 桥补了哪些语义、标签 ID 如何跨浏览器稳定、后台标签为什么必须做焦点仿真。

## 系统全景

典型用例：用户让 AI 打开已经登录的内部报销系统，读取订单号，把备注写成“差旅-0421”，但先不提交。此时用户还开着工作与个人两个 Chrome 配置，AI 客户端也可能不止一个。

AI 要拿到可核对的工具结果；用户要保留登录态、不被打断、随时能按 Stop；扩展要在 Daemon 被替换或本机端口被别的程序占用时，仍然守住同意边界。这个用例同时约束了进程划分、标签可见性、多浏览器身份与失败恢复。

```mermaid
flowchart TD
    accTitle: BrowserMCP 进程与组件边界
    subgraph APP[AI 应用]
        A[AI 客户端]:::entry
        T[Thin MCP 进程]:::core
    end
    subgraph DMN[每用户守护进程]
        D[Daemon 调度]:::core
        P[Playwright]:::core
        B[CDP 桥]:::core
        S[(状态与密钥)]:::store
    end
    subgraph BRW[Chromium]
        E[扩展中继]:::core
        C[标签页与站点]:::external
    end
    A -->|stdio| T
    T -->|RPC| D
    D -->|使用| P
    P -->|CDP 连接| B
    D -->|扩展协议| E
    B -->|CDP 请求| E
    E -->|调试接口| C
    D -->|读写| S
```

这条链路跨三个进程边界：AI 客户端到 Thin 是 stdio；Thin 到 Daemon 是带令牌的本地 WebSocket；Daemon 到扩展是带 Origin 校验的 WebSocket。

Playwright 不直接连扩展，而是连 Daemon 的 `/cdp`，由 CDP 桥把浏览器级命令翻译成按标签命令。状态也按边界切开：扩展拥有标签与同意，Daemon 拥有槽位与公共 ID，Thin 只拥有客户端上下文。

::success[真实 Chrome、登录态与扩展规则留在浏览器侧；模型只能通过 Daemon 的 `browser` 工具触达页面]

| 合并方式 | 直接后果 | 源码中的约束 |
| --- | --- | --- |
| 每个 AI 应用各起一个完整服务 | 多个 Playwright、多个扩展连接、端口竞争 | `src/thin/` 明确不导入 relay、Playwright 与引擎；Daemon 通过 `daemon.json` 和令牌判定唯一实例 |
| 扩展直接承载 Daemon | service worker 休眠后会话与 CDP 连接中断；扩展无法监听端口 | 扩展只做 WebSocket 客户端；Daemon 负责 `/cdp` 与 `/client` |
| 由 Daemon 单独执行安全策略 | 端口被接管或 Daemon 被替换时缺少第二道判断 | 扩展在 `#runRequest()` 与 `#requireExposedTab()` 中重新校验配对、暂停、URL 与 CDP 方法 |

主要功能与源码映射如下。下表中的 `src/` 均相对 `packages/mcp/`；“状态归属”是理解失败恢复的关键：谁持有状态，谁决定重连后什么还能保留。

| 子系统 | 组件与主要功能 | 调用方与入口 | 输入到输出 | 状态归属 | 源码位置或符号 |
| --- | --- | --- | --- | --- | --- |
| AI 应用 | Thin MCP：stdio 会话、工具转发、文件访问 | MCP 客户端 `initialize`、`tools/call` | `commands` 字符串到 MCP `CallToolResult` | 连接与 MCP roots | `packages/mcp/src/thin/server.ts` 的 `createThinServer` |
| 接入与生命周期 | Daemon：端口、会话、版本替换、空闲退出 | Thin 的 `/client`、新 Thin 的 `/shutdown` | RPC 帧到工具结果；会话结束到 10 分钟空闲计时 | `daemon.json`、会话表、空闲计时器 | `src/daemon/daemon.ts` 的 `startDaemon` |
| 浏览器中继 | RelayServer 与 ExtensionConnection：Host、Origin、令牌、握手、请求关联 | 扩展 `/extension`、Thin `/client`、Playwright `/cdp` | WebSocket 帧到请求结果；断线到待处理请求失败 | 连接状态、配对码、ping 计时 | `src/relay/server.ts`、`src/relay/extension-connection.ts` |
| 浏览器中继 | RelayBackend：浏览器槽位、公共标签 ID、认领与释放 | 命令引擎的 `page`、`createTab`、`release` | 公共 `tabId` 到浏览器内标签；槽位状态到可用性 | `slots`、`refs`、公共 ID 计数器 | `src/relay/backend.ts` 的 `publicId`、`usableTab` |
| 浏览器中继 | CdpBridge：虚拟 `Browser`/`Target`、会话、事件路由 | Playwright 的 `/cdp`；扩展的 `cdpEvent`、`detached` | 浏览器级 CDP 命令到按标签的扩展 `cdp` 请求 | `targets`、`sessions`、域启用计数 | `src/relay/bridge.ts` 的 `claim`、`forward` |
| 浏览器执行 | BrowserControl：配对、调试器中继、策略、标签分组 | 扩展后台；前后台消息与 popup | Daemon 请求到浏览器副作用；标签状态到 `state` 事件 | 已附加标签、暂停标记、分组、已配对公钥 | `packages/extension-core/src/background/browser-control.ts` |
| 浏览器执行 | CommandEngine：命令预检、会话锁、标签锁、页面状态 | Daemon 的 `callTool` | `browser` 命令到输出、图片与错误 | 会话当前标签、`TabState`、空闲释放时间 | `src/commands/engine.ts` 的 `Engine` |

## 核心组件逐一拆解

### 接口与类型关系

先看引擎与中继之间的契约。`CommandEngine` 只依赖 `BrowserBackend`，不知道 Playwright、WebSocket 或扩展的存在；`RelayBackend` 负责把这条接口落到多个浏览器槽位上。类型关系清楚，运行时的策略判断才有地方安放。

```mermaid
classDiagram
    accTitle: 引擎与中继的类型依赖
    class CommandEngine {
        <<interface>>
        +tools(sessionId) Tool[]
        +callTool(sessionId, name, args) Promise~CallToolResult~
    }
    class BrowserBackend {
        <<interface>>
        +page(tabId) Promise~Page~
        +release(tabId) Promise~void~
        +tabs() BackendTab[]
    }
    class RelayBackend {
        -refs Map
        -slots BrowserSlot[]
        +page(tabId) Promise~Page~
        +release(tabId) Promise~void~
    }
    class BrowserSlot {
        +bridge CdpBridge
        +connection ExtensionConnection
        +usable boolean
    }
    class CdpBridge {
        -targets Map
        +claim(tabId) Promise~TargetInfo~
        +attachClient(ws) void
    }
    class ExtensionConnection {
        +state ExtensionState
        +request(method, params) Promise~unknown~
    }
    class ExtensionState {
        <<type>>
        +tabs ExposedTab[]
        +paused boolean
        +pairing string
    }
    CommandEngine ..> BrowserBackend
    BrowserBackend <|.. RelayBackend
    RelayBackend o-- BrowserSlot
    BrowserSlot *-- CdpBridge
    BrowserSlot o-- ExtensionConnection
    ExtensionConnection --> ExtensionState
```

图中的组合关系有源码对应：`RelayBackend` 用 `slots` 持有 `BrowserSlot`，`BrowserSlot` 构造时创建 `CdpBridge` 并可选持有 `ExtensionConnection`；`ExtensionConnection.state` 来自扩展上报的 `ExtensionState`。

类型层保证 `page()` 返回 `Page`、`release()` 返回 `Promise<void>`；但标签是否已配对、是否暂停、是否真的存在，无法由类型保证，只能在 `usableTab()`、`#requireExposedTab()` 等运行时入口检查。

`packages/mcp/src/contracts.ts` 的 `BrowserBackend`（节选，省略了事件与辅助方法）：

```ts
export interface BrowserBackend {
  readonly connected: boolean;
  readonly paused: boolean;
  unavailableReason(): string | null;
  tabs(): BackendTab[];
  findTab(tabId: number): Promise<BackendTab | undefined>;
  page(tabId: number): Promise<Page>;
  release(tabId: number): Promise<void>;
  on<E extends keyof BackendEvents>(
    event: E,
    listener: (data: BackendEvents[E]) => void,
  ): () => void;
}
```

这条接口是整套实现可测试的基础：引擎测试可以用 `stub-engine` 或直接构造后端，桥和扩展测试可以注入假扩展；也正是这条窄接口，让“页面是否可操作”的判断不会被实现层偷偷绕过。

### 子系统一：接入与生命周期

这个子系统回答“一个 AI 应用怎么找到、共享并最终替换 Daemon”。Thin 的生命周期跟随 MCP 客户端，Daemon 的生命周期跟随用户和端口；两者通过本地 WebSocket 解耦，因此一个 AI 客户端退出不会带走浏览器，Daemon 退出也不应该留下僵尸会话。

#### 组件：Thin MCP 进程

**Thin 进程**是每个 AI 应用启动的轻量 MCP 服务器，负责 stdio 协议与客户端上下文。它不导入 relay、Playwright 或命令引擎，只保留 Daemon 客户端和用于文件反读的 MCP roots。这样做的直接收益是：升级浏览器自动化和 CDP 逻辑，不需要每个 MCP 客户端都加载一份 Playwright。

它还有一项容易被忽略的职责：Daemon 要读写文件时，请求方向是反的，由 Daemon 通过 `/client` 上的 RPC 回调 Thin。上传文件时，Thin 才知道 AI 客户端的工作目录和 MCP roots；截图、PDF、下载的落盘路径也只有客户端进程能按用户真实路径处理。

```mermaid
sequenceDiagram
    accTitle: 上传文件为何由 Thin 进程反向读取
    participant A as AI 应用
    participant T as Thin 进程
    participant D as Daemon 引擎
    A->>T: tools/call upload
    T->>D: tools/call
    D->>T: readFile 相对路径
    T->>T: 按 MCP roots 解析
    T-->>D: base64 与 MIME
    D-->>T: CallToolResult
    T-->>A: 文本结果
```

这条反向调用的关键不变量是：==相对路径永远在 Thin 进程、也就是 AI 客户端一侧解析==。Daemon 不共享客户端的当前目录，它只把路径原样传回；Thin 通过 `roots/list` 取第一个 `file://` 根目录，取不到时退回 `process.cwd()`。这也意味着文件权限边界就是用户运行 AI 应用的权限，并不存在额外沙箱。

`packages/mcp/src/thin/server.ts` 的 `createThinServer`（节选，注释为讲解补充）：

```ts
server.setRequestHandler(ListToolsRequestSchema, async () => {
  // 工具定义由 Daemon 持有，所有客户端看到同一份最新定义
  return await daemon.call("tools/list", {});
});

server.setRequestHandler(
  CallToolRequestSchema,
  async (request): Promise<CallToolResult> => {
    try {
      // stdio 只转发；Playwright 和浏览器逻辑不进入这个进程
      return await daemon.call("tools/call", {
        name: request.params.name,
        arguments: request.params.arguments,
      });
    } catch (error) {
      const message = errorMessage(error);
      return {
        content: [{ type: "text", text: message === "Connection closed"
          ? "The Browser MCP daemon stopped while handling this call. Run it again: a new daemon starts, and the browser reconnects within seconds"
          : message }],
        isError: true,
      };
    }
  },
);
```

当 Daemon 在工具调用中断开时，Thin 不会假造成功，而是把“重新运行一次，新 Daemon 会启动”的恢复建议交给模型。错误处理在这里保持了一个重要边界：**连接失败是工具失败，不是会话崩溃**；只有 stdin 关闭或 MCP 客户端主动断开，Thin 才退出。

**设计与实践（组件）**

- **核心设计**：Thin 只做 MCP 适配与客户端文件上下文，浏览器执行留在 Daemon。
- **不变量与防故障**：相对路径在客户端按 MCP roots 解析；连接失败作为工具错误返回，不让模型误以为动作成功。
- **迁移实践**：适用“服务进程看不到客户端文件”；代价是反向 RPC；更简替代是共享挂载；最小契约是客户端解析路径、检查权限并显式返回错误。
- **边界测试**：让 Daemon 请求相对路径，断言内容来自 MCP root，而不是 Daemon 的 cwd。

#### 组件：Daemon 生命周期与多路复用

**Daemon** 是每用户唯一的浏览器自动化宿主：监听 `9010`、`9011`、`9012` 中第一个可用端口，写 `daemon.json`，在 `/client` 上多路复用多个 Thin 会话，并在空闲十分钟后退出。它就是“共享浏览器”与“每应用独立 MCP 会话”之间的协调者。

```mermaid
stateDiagram-v2
    accTitle: 守护进程从启动到退出的状态
    state "启动中" as Starting
    state "空闲" as Idle
    state "运行中" as Busy
    state "退出中" as Stopping
    [*] --> Starting
    Starting --> Idle: 端口就绪
    Starting --> [*]: 已有守护
    Idle --> Busy: 会话进入
    Busy --> Idle: 会话全部离开
    Idle --> Stopping: 空闲十分钟
    Busy --> Stopping: 新版请求退出
    Busy --> Stopping: 信号退出
    Stopping --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 启动中 | Thin 找不到可用 Daemon | 抢占 9010 到 9012 中第一个空闲端口，跳过被其他程序占用的端口，不杀死占用者 | 若发现已有本产品 Daemon 则直接退出；否则等待端口就绪 |
| 空闲 | 没有 `/client` 会话 | 仍保持端口、扩展连接和 `daemon.json`，等待 Thin 重连 | 新会话进入即转运行中；十分钟无会话则退出 |
| 运行中 | 至少一个会话 | 每个会话串行处理 `tools/call`，`/shutdown` 会等待在飞调用结束 | 可由新版 Thin 请求替换；最后会话结束后回到空闲 |
| 退出中 | 空闲超时、版本替换或信号 | 先移除 `daemon.json`，关闭会话和浏览器连接，再关监听 | 扩展断线后会重连到新的 Daemon |

版本关系只有一条规则：==版本只向前走==。Thin 版本高于现有 Daemon 时，先 `POST /shutdown`，旧 Daemon 等在飞调用结束后退出。

旧 Thin 遇到更高版本的 `daemon.starting.json` 会等待，而不是把旧版本重新拉起来；这避免了升级瞬间多个应用互相拉起不同版本。

`packages/mcp/src/thin/daemon-client.ts` 的 `findOrStart`（节选，注释为讲解补充）：

```ts
private async findOrStart(): Promise<Peer> {
  const { log } = this.options;
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    const found = await this.findDaemon();
    if (!found) {
      // 新版本正在启动时先等它，避免旧 Thin 又拉起旧 Daemon
      if (!(await this.waitForNewerDaemon())) {
        await this.startDaemon();
      }
      continue;
    }
    if (compareVersions(this.options.version, found.status.version) > 0) {
      // 只允许版本向前走：新 Thin 让旧 Daemon 等在飞请求结束后退出
      await this.replace(found.info);
      continue;
    }
    try {
      this.peer = await this.open(found.info);
      return this.peer;
    } catch (error) {
      lastError = error;
      log("Couldn't connect to the Browser MCP daemon:", error);
    }
  }
  throw new Error(
    `Couldn't start the Browser MCP daemon (see ${this.options.home}/daemon.log)${lastError ? `: ${String(lastError)}` : ""}`,
  );
}
```

连接由 `daemon.json` 中的端口与令牌约束；令牌来自权限 `0600` 的该文件，`identity.json` 则是跨更新保留的配对密钥。

源码用临时文件加硬链接创建身份文件。两个 Daemon 同时首次启动时，失败者会读到成功者写下的密钥，不会出现“同一台机器两把配对密钥”的竞态。

**设计与实践（组件）**

- **核心设计**：单写者加版本前进；`/shutdown` 等在飞请求结束后退出，身份文件用硬链接方式原子创建。
- **不变量与防故障**：`daemon.json` 的端口、PID、令牌与 `/browsermcp/status` 一致；并发启动只能留下一个可用实例和一把配对密钥。
- **迁移实践**：适用“多客户端共享有状态后台”；代价是启动竞争、版本升级与空闲回收；更简替代是交给系统服务管理器；最小契约是健康检查、唯一实例判定与升级前等待。
- **边界测试**：同时启动两个 Thin，稳定后只有一个 Daemon 对外服务，两者使用同一 `identity.json`；杀掉 Daemon 后下一次调用能重启。

#### 设计与实践（子系统：接入与生命周期）

- **分工**：Thin 每个 AI 应用一个，Daemon 每个用户一个；前者管 stdio 与客户端上下文，后者管端口、会话与浏览器。
- **共同保证**：Thin 退出不影响浏览器；Daemon 退出后下一次调用可重启；MCP stdio 隔离，同时复用同一个浏览器连接。
- **设计取舍**：接受端口、令牌、版本文件与 RPC 复杂度，换取每个客户端不必自带 Playwright，并让浏览器连接跨应用复用。
- **迁移实践**：适用“多客户端共享本地有状态服务”；代价是端口、令牌、版本文件与 RPC；更简替代是每客户端独占浏览器；最小契约是可重连、可替换、状态目录权限收紧。
- **边界测试**：并发启动两个 Thin，稳定后只有一个 Daemon，两个会话都能调用 `browser`；杀掉 Daemon 后再次调用，应出现明确的重连状态而不是挂起。

### 子系统二：浏览器中继

中继层同时面对三类连接：扩展、Thin 和 Playwright。它既要拒绝本机以外的访问，也要让 Playwright 相信自己连上了一个完整的浏览器。这里的设计重点不是“转发消息”，而是把三种完全不同的身份体系——扩展 ID、客户端令牌、CDP target/session——映射到同一套浏览器槽位。

#### 组件：RelayServer 与 ExtensionConnection

**RelayServer** 是 Daemon 的 HTTP/WS 入口，只监听 `127.0.0.1`；所有入口先检查 `Host`，以抵御 DNS 重绑定。**ExtensionConnection** 管理握手后的请求、事件、ping 与配对码状态。

```mermaid
flowchart TD
    accTitle: 本地中继的入口检查
    A([本机连接]):::entry --> B{Host 合法}:::core
    B -->|否| X([拒绝 403]):::danger
    B -->|是| C{入口类型}:::core
    C -->|扩展| D{Origin 允许}:::core
    C -->|客户端| E{令牌有效}:::core
    D -->|否| X
    D -->|是| F[扩展握手]:::async
    E -->|否| X
    E -->|是| G[会话握手]:::async
```

各入口的认证方式不能互相替代：`/extension` 只接受 `chrome-extension://` 的 Origin，且扩展 ID 必须在白名单内。

`/cdp`、`/client`、`/shutdown` 要求 URL 令牌，并拒绝带 Origin 的浏览器请求。`Host` 检查发生在所有入口之前，因此攻击页面把域名解析到 `127.0.0.1` 时，仍会因 Host 是攻击者域名被拒绝。

| 入口 | 认证条件 | 谁在使用 | 允许后发生什么 |
| --- | --- | --- | --- |
| `GET /browsermcp/status` | 仅允许本机 Host，返回 CORS 头给扩展 | 扩展探测 | 返回版本、协议范围、PID，不泄露令牌 |
| `WS /extension` | 扩展 Origin 加 ID 白名单 | 扩展后台 | 进入 `hello` 与 `welcome`，随后交换请求与事件 |
| `WS /client` | 令牌，且无 Origin | Thin 进程 | 一个 MCP 会话对应一个 WebSocket |
| `WS /cdp` | 令牌，且无 Origin | 本机 Playwright | 按 `browser` 参数挂到某个槽位的 CDP 桥 |
| `POST /shutdown` | 令牌，且无 Origin | 新版 Thin | 等待在飞调用结束，再停止 Daemon |

`ExtensionConnection` 为每个请求分配递增 ID，并给 `cdp` 设 5 分钟超时，其他请求 30 秒。

这不是“越长越安全”：Playwright 的 `waitForFunction` 可能在页面里等待很久，超时太短会误杀；普通 attach 超时太长，会让模型等一个已死的扩展。

`packages/mcp/src/relay/extension-connection.ts` 的 `send`（节选，注释为讲解补充）：

```ts
send<M extends ExtensionRequestMethod>(
  method: M,
  params: ExtensionRequestMap[M]["params"],
  callback: (error: Error | null, result?: ExtensionRequestMap[M]["result"]) => void,
  timeoutMs = this.options.requestTimeoutMs ??
    (method === "cdp" ? CDP_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
) {
  if (this.closed) {
    callback(new Error("The browser disconnected"));
    return;
  }
  const id = this.nextId++;
  const timer = setTimeout(() => {
    if (this.pending.delete(id)) {
      // pending 删除成功才回调，保证超时与真实响应只到达一次
      callback(
        new Error(
          `The browser didn't answer ${method === "cdp" ? (params as { method: string }).method : method} in time`,
        ),
      );
    }
  }, timeoutMs);
  this.pending.set(id, (error, result) => {
    clearTimeout(timer);
    (callback as Callback)(error, result);
  });
  const message = { type: "request", id, method, params } as DaemonMessage;
  this.ws.send(JSON.stringify(message));
}
```

`send` 的同步回调设计有额外原因：CDP 响应之后紧跟着的事件不能因为 Promise 微任务被推迟，否则事件时序会排在响应前面。这类“协议实现细节”往往不在接口上体现，却直接决定了 Playwright 能否正确建立执行上下文。

**设计与实践（组件）**

- **核心设计**：认证、协议版本、超时和断线责任集中在入口；`ExtensionConnection` 只做请求关联与状态维护。
- **不变量与防故障**：每条请求只结算一次；断线时所有 pending 请求失败；未配对时扩展不得向 Daemon 上报任何标签。
- **迁移实践**：适用“本机多客户端共享有权限的外部连接”；代价是请求 ID、超时与心跳；更简替代是单客户端管道；最小契约是入口鉴权、版本协商与可取消请求。
- **边界测试**：同时制造真实响应与超时，断言回调只执行一次；中断连接，断言 pending 全部失败且不泄漏。

#### 组件：RelayBackend

**RelayBackend** 把多个 Chrome 配置抽象成 `BrowserSlot`。每个槽位各有 CDP 桥、可选的扩展连接、一个 Playwright `Browser` 和一组公共标签 ID。

它要解决两个问题：不同 Chrome 进程的标签 ID 都从 1 开始，不能直接暴露；浏览器重连后，旧 ID 既不能指向新标签，也不能因一次断线全部失效。

```mermaid
flowchart TD
    accTitle: 公开标签编号如何避开跨浏览器冲突
    A([浏览器上报标签]):::entry --> B{已有公开编号}:::core
    B -->|是| C[沿用旧编号]:::ok
    B -->|否| D{编号已占用}:::core
    D -->|是| E[分配高位编号]:::warn
    D -->|否| F[沿用 Chrome 编号]:::core
    C --> G[[写入引用表]]:::store
    E --> G
    F --> G
```

`RelayBackend` 的 `refs` 是公共 ID 到 `{slot, tabId}` 的引用表。标签首次出现时优先沿用 Chrome 标签 ID；若该数字已被另一个浏览器占用，就分配 `100001` 起的备用编号。

编号一旦发出就写入 `refs`，标签关闭后也不删除，因此旧编号不会被另一个标签重新使用。这牺牲了部分编号空间，换来“旧 ID 不会静默指错标签”的不变量。

`packages/mcp/src/relay/backend.ts` 的 `publicId`（节选，注释为讲解补充）：

```ts
private publicId(slot: BrowserSlot, tabId: number): number {
  const known = slot.publicIds.get(tabId);
  if (known !== undefined) {
    return known;
  }
  let id = tabId;
  if (this.refs.has(id)) {
    // 另一个浏览器的标签可能也从这个数字开始，换高位编号避免覆盖
    while (this.refs.has(this.nextSpareId)) {
      this.nextSpareId++;
    }
    id = this.nextSpareId++;
  }
  slot.publicIds.set(tabId, id);
  this.refs.set(id, { slot, tabId });
  return id;
}
```

```mermaid
flowchart TD
  accTitle: 重连时如何回到旧槽位
  N0["扩展"]
  N1["hello"]
  N2["browserId"]
  N3["旧槽位"]
  N4["旧扩展"]
  N5["浏览器名 UA 窗口 ID"]
  N6["第一次 state"]
  N0 -->|"发送 hello"| N1
  N1 -->|"新扩展携带"| N2
  N2 -->|"优先回到旧槽位"| N3
  N0 -->|"旧扩展"| N4
  N4 -->|"用浏览器名 UA 窗口 ID 猜测"| N5
  N5 -->|"等待第一次 state 确认"| N6
  N6 -->|"确认后回到旧槽位"| N3
```

扩展在 `hello` 中带每个 profile 持久的 `browserId`，重连时优先按它回到旧槽位；旧扩展则用浏览器名、UA 和窗口 ID 猜测，再等第一次 `state` 确认。

槽位最多同时连八个，Daemon 记住最近十六个；超出后忘掉离开最久的槽位，但旧标签 ID 仍保留引用，不会被其他浏览器复用。

**设计与实践（组件）**

- **核心设计**：公共句柄与浏览器内部编号分离；槽位按 `browserId` 复用，标签按 URL 核验后决定保留或退役。
- **不变量与防故障**：公共 ID 一旦退役只返回“标签已关闭”，不能解析到另一个浏览器的同名 Chrome 标签。
- **迁移实践**：适用“多个上游命名空间会冲突”；代价是引用表与回收策略；更简替代是给 ID 加前缀；最小契约是分配、稳定、退役三种语义互不混淆。
- **边界测试**：两个浏览器各有一个标签 ID 为 1，断言模型看到两个不同公共 ID；关闭旧标签后，旧 ID 不指向新标签。

#### 组件：CdpBridge

**CdpBridge** 是协议翻译层：Playwright 连上 `/cdp` 后期望 `Browser.*` 与 `Target.*`，扩展提供的只有 `chrome.debugger` 的按标签会话。

桥必须实现 `Browser.getVersion`、`Target.setAutoAttach`、`Target.getTargets`、`Target.attachToTarget` 等命令，并把其余命令转发给扩展。

```mermaid
flowchart TD
    accTitle: CDP 桥如何处理根命令
    A([根命令]):::entry --> B{方法域}:::core
    B -->|浏览器域| C[本地应答]:::async
    B -->|Target| D[虚拟目标管理]:::async
    B -->|其他| E[选择已认领标签]:::warn
    E --> F[经扩展转发]:::async
    F --> G([返回命令结果]):::ok
```

桥只把 `claim()` 过的标签作为 target 宣布给 Playwright；没有认领的标签对 Playwright 不存在。`Target.setAutoAttach` 收到后，桥先发送 `Target.attachedToTarget` 再回复，模拟 Chrome 在回复前宣布目标的行为。

`Target.attachToBrowserTarget` 为 Playwright 的 `newCDPSession()` 提供浏览器级会话；没有目标可用的根命令会明确失败，而不是随便挑一个页面执行。

事件路由也有所有权规则：`Target.*` 与 `Inspector.*` 事件给主会话；其他域只发给启用了该域的会话，没有会话启用时退回主会话。这样原始 `cdp` 会话和 Playwright 的会话可以同时存在，某一个关闭域不会把另一个还在用的域关掉。

`packages/mcp/src/relay/bridge.ts` 的 `forward`（节选，注释为讲解补充）：

```ts
if (message.method?.startsWith("Input.")) {
  // Chrome 可能把 mouseMoved 挂到下一帧；页面不调度帧时，定时推一次 rAF
  const nudge = setInterval(() => {
    extension.send("cdp", {
      tabId: target.tabId,
      sessionId: childSessionId,
      method: "Runtime.evaluate",
      params: { expression: "void requestAnimationFrame(() => {})" },
    }, () => {});
  }, INPUT_FRAME_NUDGE_MS);
  const [originalReply, originalFail] = [reply, fail];
  reply = (result) => { clearInterval(nudge); originalReply(result); };
  fail = (error) => { clearInterval(nudge); originalFail(error); };
}
```

“帧推动”不是重试输入：命令已经发出，页面没有下一帧时 `mouseMoved` 可能不回包；另发一个无副作用的 `requestAnimationFrame` 只推动它完成，不会重复点击。

**设计与实践（组件）**

- **核心设计**：只对受控标签暴露 target，用会话级状态承担协议差异和事件转发。
- **不变量与防故障**：未认领标签不可见；命令响应与事件顺序不被破坏；原始 CDP 会话不能关闭 Playwright 正在使用的域。
- **迁移实践**：适用“下游能力不足，需要模拟上游对象模型”；代价是桥要理解目标生命周期与订阅；更简替代是使用下游原生协议并接受功能缺口；最小契约是目标白名单、会话隔离与显式能力边界。
- **边界测试**：让原始会话关闭某个域，断言 Playwright 会话仍能收到同名域事件。

#### 设计与实践（子系统：浏览器中继）

- **分工**：RelayServer 决定谁可以连，RelayBackend 决定连到哪个浏览器、标签叫什么，CdpBridge 决定命令如何落到受控标签。
- **共同保证**：模型看到的是有边界、有命名、可断线恢复的浏览器抽象，而不是 Chrome 的全部调试能力。
- **设计取舍**：接受桥与 Playwright CDP 用法的耦合，换取不修改 Playwright 就能接入扩展，并保留多浏览器隔离。
- **迁移实践**：理念是“在边界处虚拟化”；适用已有成熟客户端协议、底层能力更窄；代价是桥跟随 Playwright 的 CDP 用法；更简替代是直接写专用客户端；最小契约是 target 白名单、会话所有权与错误可见。
- **边界测试**：同时连接原始 CDP 会话与 Playwright，验证一方 `disable` 不影响另一方。

### 子系统三：浏览器执行

这个子系统跨两个进程：Daemon 中的 CommandEngine 负责“决定做什么”，扩展中的 BrowserControl 负责“能不能做、怎么做”。两者都持有部分状态，因此也会出现“引擎以为还能操作、扩展已经拒绝”的正常竞态；设计上宁可让命令失败并给出明确消息，也不让失败被重试掩盖。

#### 组件：BrowserControl

**BrowserControl** 是扩展后台的浏览器控制实现。它维持与 Daemon 的连接，响应 `attach`、`cdp`、`createTab`、`closeTab`、`activateTab`、`groupTab`。

```mermaid
sequenceDiagram
  accTitle: BrowserControl 的执行方式
  participant N0 as "Daemon"
  participant N1 as "BrowserControl"
  participant N2 as "本地执行"
  N0 ->> N1 : 下发指令
  N1 ->> N2 : 先校验再执行
  N2 ->> N1 : 返回执行结果
  N1 ->> N0 : 执行后复核并回复
```

它在本地执行配对、暂停、URL、CDP 方法、标签分组规则；与 Daemon 的关系不是“信任并执行”，而是“先校验、再执行、执行后复核”。

```mermaid
flowchart TD
    accTitle: 扩展本地授权的三道闸门
    A([守护进程请求]):::entry --> B{已配对}:::core
    B -->|否| X([返回配对提示]):::danger
    B -->|是| C{未暂停}:::core
    C -->|否| Y([返回暂停提示]):::danger
    C -->|是| D{标签与 URL 可暴露}:::core
    D -->|否| Z([拒绝访问]):::danger
    D -->|是| E[[执行并复核]]:::ok
```

配对检查在 `#runRequest()` 开头，暂停检查在 `attach` 前后各做一次，标签检查同时看当前 URL 与加载中的 `pendingUrl`。

因此即使 Daemon 在 `attach` 过程中才发请求，或页面在附加后导航到 `chrome://`，扩展仍会拒绝或主动断开。`Stop` 更彻底：先置暂停标记，再断开所有已附加标签并发 `detached`。

| 规则 | 检查位置 | 被拒绝时的可见结果 |
| --- | --- | --- |
| 未配对 | `#runRequest()` 与 `#requireExposedTab()` | 工具结果返回 `Click Allow...` 和六位码 |
| 已按 Stop | `#runRequest()`、`attach()` 的复核 | 返回暂停提示，不附加调试器 |
| 隐身窗口未授权 | `isExposedTab()` | 工具结果说明该标签为隐身且扩展未获授权 |
| 浏览器页、扩展页、商店、已丢弃标签 | `isExposedUrl()`、`getTabUrls()` | 从 `state` 中消失；已附加的会被断开 |
| 越界 CDP 方法 | `getDeniedCdpMessage()` | 返回“不允许，因为会触达其他站点或标签” |

`packages/extension-core/src/background/browser-control.ts` 的 `#requireExposedTab`（节选，注释为讲解补充）：

```ts
async #requireExposedTab(tabId: number): Promise<Browser.tabs.Tab> {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) {
    throw new Error(`Tab ${tabId} doesn't exist`);
  }
  const [rules, normalTabs] = await Promise.all([
    getExposureRules(),
    browser.tabs.query({ windowId: tab.windowId, windowType: "normal" }),
  ]);
  if (isExposedTab(tab, rules)) {
    if (!normalTabs.some((normal) => normal.id === tabId)) {
      throw new AgentBlockedError(
        "pageNotAllowed",
        `Agents can't use tab ${tabId}: it isn't in a normal window`,
      );
    }
    return tab;
  }
  throw new AgentBlockedError(
    "pageNotAllowed",
    `Agents can't use tab ${tabId}: ${tab.incognito && !rules.incognitoAccess
      ? "it's incognito, and the extension isn't allowed in incognito"
      : "it's discarded or a browser page"}`,
  );
}
```

这段代码里的“正常窗口”检查不是冗余：`getState()` 只上报普通窗口的标签，但 `tabs.get()` 仍能拿到弹窗里的标签；如果只检查 URL，Daemon 就可以对一个从未出现在 `state` 中的弹窗标签发起 `attach`。扩展在请求入口重新查询普通窗口，确保“上报过”和“可操作”是同一套条件。

**设计与实践（组件）**

- **核心设计**：把用户同意放在被控制方；每个请求进入时都按不可信输入重新检查。
- **不变量与防故障**：未配对、已暂停、不可暴露标签、越界 CDP 方法永远不能到达 `chrome.debugger`。
- **迁移实践**：适用“控制面可能被替换、执行方拥有用户资源”；代价是策略在两处维护；更简替代是只做入口鉴权；最小契约是执行方不能跳过本地复核。
- **边界测试**：伪造已配对但已按 Stop 的请求，断言调试器不附加、标签状态不被改变；再请求隐身或浏览器页标签，断言被拒绝。

#### 组件：CommandEngine

**CommandEngine** 把一个 `browser` MCP 工具展开成一批命令：`goto`、`click`、`fill`、`snapshot`、`eval` 等。它通过 `BrowserBackend` 取 `Page`，再交给 Playwright 与 CDP。

它最值得借鉴的是调用内部的执行边界：整批预检、会话串行、标签锁、动作失败不重放、只读步骤在 Page 被替换后可重试。

```mermaid
flowchart TD
    accTitle: 一条 browser 调用内的预检与加锁
    A([browser 调用]):::entry --> B[[预检全部命令行]]:::core
    B -->|有错| X([整批不执行]):::danger
    B -->|通过| C[获取会话锁]:::core
    C --> D[逐步持有标签锁]:::core
    D --> E{步骤成功}:::core
    E -->|失败| F([停止并回传]):::danger
    E -->|还有| D
    E -->|最后| G([汇总输出]):::ok
```

预检发生在任何点击和输入之前：未知命令、缺少参数、能力未开启等问题会让整批命令一个都不执行。这解决的是“第三行拼错，前两行已经把表单改了”的半成品状态。执行阶段，同一会话的调用串行；每一步还会按住当前标签的锁，切换标签时先放旧锁再取新锁，所以两个 AI 应用即使同时操作同一个标签，也不会在步骤中间交错。

指令失败时引擎直接停止后续步骤并返回错误，==动作失败不自动重放==。唯一的例外是标记为 `reads` 的只读步骤：如果标签还在、只是 Playwright 的 `Page` 因渲染进程切换而被替换，引擎会重跑读取；点击、输入等动作即使失败了也不会重试，因为无法证明第一次没有生效。

`packages/mcp/src/commands/engine.ts` 的 `callTool`（节选，注释为讲解补充）：

```ts
const parsed = parseCommands(input);
// 先校验整批命令，避免后一行拼错时前几行已经产生副作用
const checked = parsed.map((line) => checkLine(line, session.capabilities));
const invalid = checked.filter((line) => typeof line === "string");
if (invalid.length) {
  return errorResult([
    ...invalid,
    `Nothing ran: fix ${invalid.length > 1 ? "these lines" : "this line"} and send the call again`,
  ].join("\n"));
}
const lines = checked as CheckedLine[];
this.inFlight++;
session.lastCall = Date.now();
// 同一会话的调用串行；每一步再按当前标签加锁，避免跨会话交错
const releaseSession = await this.acquire(`session:${session.id}`);
const tabLock: TabLock = { tabId: null, release: null };
try {
  return await this.run(session, lines, tabLock);
} finally {
  tabLock.release?.();
  releaseSession();
  this.inFlight--;
}
```

引擎还在标签状态里记录对话框。JavaScript 对话框阻塞页面时，步骤被标记为“被放弃”，引擎提前返回并提示用 `dialog accept` 或 `dialog dismiss`。

下一次调用由处理对话框的命令持有标签锁，再完成保留下来的步骤；这避免了让 `Page.click` 无限等待。

**设计与实践（组件）**

- **核心设计**：把计划与执行分开；整批预检、会话串行，并让每个有副作用的步骤持有标签锁。
- **不变量与防故障**：预检失败无副作用；动作失败不重放；同一标签的步骤不交错；只有只读步骤允许恢复性重试。
- **迁移实践**：适用“模型一次提交多条有副作用操作”；代价是锁与状态机复杂度；更简替代是一次只允许一条命令；最小契约是整批校验、资源级串行、失败停止。
- **边界测试**：让第二行命令非法，断言第一行未执行；让同一标签上的两个调用并发，断言步骤不交错。

#### 设计与实践（子系统：浏览器执行）

- **分工**：扩展保留“本地否决权”，引擎拥有“全局编排权”；一个决定动作能不能做，一个决定批次按什么顺序做。
- **共同保证**：模型可在一个调用里批量操作，但每一步都受配对、暂停、标签可见性和 CDP 白名单约束；失败由引擎停止批次，由扩展断开违规标签。
- **设计取舍**：接受策略在两处维护与拒绝消息设计，换取执行方拥有最终否决权、编排器专注批处理语义。
- **迁移实践**：适用“编排器与资源所有者分离”；代价是策略在两处维护、拒绝消息必须具体；更简替代是编排器独占资源并做全部校验；最小契约是资源所有者保留否决权、编排器负责停止语义。
- **边界测试**：批次执行中按 Stop，断言当前动作失败、后续步骤不执行、标签仍保持打开。

## 核心运行链路

### 启动、签约到第一次调用

AI 客户端启动 Thin 后，Thin 通过 `daemon.json` 查找现成 Daemon；没有可用实例时才启动一个，再连接 `/client`。

扩展独立探测 `/browsermcp/status`，再连接 `/extension`。首次连接时 Daemon 证明密钥，扩展显示六位码，用户点击 Allow 后才上报标签。

```mermaid
sequenceDiagram
    accTitle: 首次启动与首次工具调用
    participant A as AI 应用
    participant T as Thin 进程
    participant D as Daemon
    participant E as 扩展
    participant U as 用户
    A->>T: 启动 MCP 并 initialize
    T->>T: 查找 daemon.json
    alt 已有可用守护
        T->>D: ws client hello
    else 需要启动
        T->>D: 启动并等待端口
        D->>D: 写入端口与令牌
        T->>D: ws client hello
    end
    D-->>T: welcome
    E->>D: ws extension hello
    D-->>E: welcome 与签名
    E->>U: 显示六位码
    U->>E: 点击 Allow
    E->>D: state 已配对
    A->>T: tools/call
    T->>D: tools/call
    D-->>T: CallToolResult
    T-->>A: 工具结果
```

这条链路的提交点是顺序发生的：`daemon.json` 在 Daemon 监听成功后写入；Thin 的会话在 `hello` 被接受后建立；扩展的配对状态在用户点击 Allow 后才从 `pending` 变为 `paired`，并立刻补发包含标签的完整 `state`。在此之前，Daemon 不会把任何标签交给模型，工具调用也只会收到“点击 Allow，并核对六位码”的提示。

`packages/mcp/src/thin/daemon-client.ts` 的 `open`（节选，注释为讲解补充）：

```ts
ws.once("open", () => {
  const hello: ClientHello = {
    type: "hello",
    protocol: CLIENT_PROTOCOL_VERSION,
    version: this.options.version,
    client: this.options.client(),
    capabilities: this.options.capabilities,
    pid: process.pid,
    // 把本进程看到的开发扩展 ID 也带给 Daemon，改配置不必重启 Daemon
    extensionIds: extensionIdsFromEnv(),
    // 之前连过 Daemon：让它知道浏览器可能马上也会重连
    reconnect: this.wasConnected,
  };
  ws.send(JSON.stringify(hello));
});
```

### 典型成功链路：一次批处理调用

成功路径的关键不是命令本身，而是三条异步链路的交汇：引擎先确保有可用的 `Page`，桥把目标宣布给 Playwright，扩展才把页面命令送到 Chrome。三者的顺序不能交换，否则要么 Playwright 看不到目标，要么扩展收到未认领标签的命令。

```mermaid
sequenceDiagram
    accTitle: 一次 browser 调用如何到达页面
    participant A as AI 应用
    participant T as Thin 进程
    participant D as Daemon
    participant B as CDP 桥
    participant E as 扩展
    participant P as Playwright
    A->>T: tools/call
    T->>D: tools/call
    D->>D: 预检并加锁
    D->>B: page 标签
    B->>E: attach
    E-->>B: targetInfo
    D->>P: 建立 CDP 会话
    P->>B: setAutoAttach
    B-->>P: attachedToTarget
    D->>P: goto 读取并 fill
    P->>B: 页面命令
    B->>E: cdp
    E-->>B: 结果
    B-->>P: 结果
    D-->>T: CallToolResult
    T-->>A: 工具结果
```

图中 `page()` 是同步等待：它先让桥 `claim()` 标签，触发扩展 `attach`；随后等待该槽位的 Playwright 连接看到目标，才返回 `Page`。`get text`、`goto` 与 `fill` 都在拿到 `Page` 之后执行，每一步仍持有标签锁。工具结果同时包含文本、可能的图片与截断提示，Daemon 的最后一步只负责把它封装成 MCP 的 `CallToolResult`。

Thin 调 Daemon 的方向只有两个方法，分层非常清楚。`packages/mcp/src/contracts.ts` 的 `ClientToDaemonMethods`（节选，注释为讲解补充）：

```ts
export type ClientToDaemonMethods = {
  // Thin 不自行缓存工具定义，每次都取 Daemon 当前的工具列表
  "tools/list": { params: Record<string, never>; result: { tools: Tool[] } };
  "tools/call": {
    params: { name: string; arguments?: Record<string, unknown> };
    result: CallToolResult;
  };
};
```

### 失败与恢复：浏览器掉线之后

失败路径要区分“当前调用”和“下一次调用”。扩展掉线时，当前调用中的待处理请求会失败，CDP 桥释放已认领标签；但 Daemon 不删除槽位和公共标签 ID。扩展重连并带上相同的 `browserId` 时，会回到旧槽位；下一次工具调用会在 `whenReady()` 中最多等约 10 秒，然后重新 `page()`。

```mermaid
sequenceDiagram
    accTitle: 浏览器掉线后的失败与下一次调用恢复
    participant A as AI 应用
    participant T as Thin 进程
    participant D as Daemon
    participant E as 扩展
    A->>T: tools/call
    T->>D: tools/call
    D->>E: attach
    E--xD: 心跳超时或断线
    D->>D: 释放声明并保留槽位
    D-->>T: 本次调用失败
    T-->>A: 明确错误
    E->>D: 重连 hello
    D->>D: 同 browserId 回槽位
    A->>T: 下一次 tools/call
    T->>D: tools/call
    D->>D: whenReady 等待恢复
    E-->>D: 新 state
    D-->>T: 新调用结果
    T-->>A: 工具结果
```

这里没有“自动重放上一次动作”。如果动作已经发出而连接中断，引擎无法证明它是否在页面上生效，重放会造成重复提交；所以当前调用只返回错误，恢复由模型显式发起下一次调用完成。这与引擎只对只读步骤重试的规则一致。

`packages/mcp/src/relay/backend.ts` 的 `disconnected`（节选，注释为讲解补充）：

```ts
private disconnected(slot: BrowserSlot, connection: ExtensionConnection) {
  if (slot.connection !== connection) return;
  // 记住离开时各标签的 URL，重连时据此判断 Chrome 是否复用了 tabId
  slot.urlsWhenLeft = new Map(slot.tabs().map((tab) => [tab.tabId, tab.url]));
  slot.connection = null;
  slot.unconfirmed = false;
  slot.disconnectedAt = Date.now();
  // 当前 CDP 会话随扩展连接失效；槽位与公共 ID 保留，等浏览器回来
  slot.bridge.releaseAll("disconnected");
  this.emit("connection", { connected: this.connected });
}
```

Daemon 退出是另一条恢复路径：新版 Thin 通过 `/shutdown` 让旧 Daemon 等在飞请求结束后退出，下一次调用再启动新 Daemon。

旧 Thin 遇到更高版本的 `daemon.starting.json` 会等待；扩展会重试到新 Daemon，配对密钥保留在 `identity.json`，升级无需重新 Allow。

## 关键机制与设计取舍

### 机制：六位配对码为何足以授权本机守护进程

读图目标：看清挑战、承诺、揭示三步如何把配对码绑到本次连接和用户点击上，而不是把六位码本身当作密码。

```mermaid
sequenceDiagram
    accTitle: 六位配对码如何绑定本机端口
    participant E as 浏览器扩展
    participant D as 守护进程
    participant U as 用户
    E->>D: hello 带随机挑战
    D-->>E: welcome 公钥与承诺
    E->>D: pairingNonce
    D-->>E: pairingReveal
    E->>E: 校验承诺并算码
    E-->>U: 弹窗显示六位码
    U->>E: 核对后点击 Allow
```

**配对码**的安全性不来自数字长度：==六位码的强度来自承诺顺序==。Daemon 在发出 `welcome` 前生成一次性随机 nonce，先把它的 SHA-256 承诺放进去，再用 ECDSA P-256 签下“挑战 + 端口 + 承诺”。

扩展验证签名、发出自己的 `pairingNonce` 后，才收到 Daemon 的 nonce 并核对承诺。中间人无法在不知道 nonce 时把承诺定成与另一侧匹配的值；源码注释的结论是每次尝试只有百万分之一机会显示相同六位码，而每次连接都换码。

端口写进签名，是为了挡住“另一个本机端口把挑战转发给真 Daemon”的路径；扩展校验实际拨号的端口，签名不能从 `9011` 搬到 `9012`。

用户点击 Allow 前，`state.tabs` 为空、`pairing` 为 `pending`，所有请求都会被拒绝；扩展发来 nonce 后，工具结果才带出六位码。

`packages/protocol/src/index.ts` 的 `pairingPayload` 与 `pairingCode`（节选，注释为讲解补充）：

```ts
export function pairingPayload(challenge: string, port: number, pairingCommitment: string): string {
  // 端口也在签名内：别的端口不能把挑战转发给真 Daemon 再借回签名
  return `${RELAY_PRODUCT}-pair-v1:${port}:${challenge}:${pairingCommitment}`;
}

export async function pairingCode(
  publicKey: string,
  extensionNonce: string,
  daemonNonce: string,
): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      `${RELAY_PRODUCT}-pair-code-v1:${publicKey}:${extensionNonce}:${daemonNonce}`,
    ),
  );
  const digits = String(
    new DataView(digest).getUint32(0, false) % 1_000_000,
  ).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}
```

::warning[配对只保护“谁在跟谁握手”，不防用户看错弹窗后点 Allow，也不防同用户进程直接读本机文件]

### 机制：用帧树顺序补齐 Runtime.enable 的执行上下文竞态

读图目标：理解为什么 `Runtime.enable` 不能立刻转发，而必须等 `Page.getFrameTree` 的回复先到。

```mermaid
sequenceDiagram
    accTitle: Runtime.enable 为何等待帧树
    participant P as Playwright
    participant B as CDP 桥
    participant X as 扩展中继
    participant C as Chrome 标签
    P->>B: Page.getFrameTree
    B->>X: 转发查询
    X->>C: 读取帧树
    C-->>X: 帧树
    X-->>B: 返回
    B-->>P: 返回
    P->>B: Runtime.enable
    B->>X: 延后发送
    X->>C: 开启运行时
    X-->>B: 上下文事件
    B-->>P: 按序送达
```

Chrome 在 `Runtime.enable` 时立刻上报已有执行上下文；Playwright 要先拿到帧树，才能把上下文挂到正确 frame 上。

如果扩展转发的上下文事件抢在 `Page.getFrameTree` 回复前到达，Playwright 会丢掉未知 frame 的上下文。桥在 `forward()` 里为 `Page.getFrameTree` 登记 promise，收到 `Runtime.enable` 时先等对应会话的帧树完成。

规则必须按 session 记录，而不是按标签：同一标签可能有多个会话，原始 `cdp` 也可能查帧树。`frameTrees` 以 `sessionId` 为键；没有对应 promise 时直接发送，无关命令不排队。

`packages/mcp/src/relay/bridge.ts` 的 `forward`（节选，注释为讲解补充）：

```ts
if (message.method === "Page.getFrameTree") {
  // 记住这个会话的帧树请求，Runtime.enable 要等它完成
  let delivered = () => {};
  const pending = new Promise<void>((resolve) => (delivered = resolve));
  this.frameTrees.set(key, pending);
  const done = () => {
    if (this.frameTrees.get(key) === pending) {
      this.frameTrees.delete(key);
    }
    delivered();
  };
  // ...
}

const frameTree = message.method === "Runtime.enable"
  ? this.frameTrees.get(key)
  : undefined;
if (frameTree) {
  // 上下文事件不能跑在帧树前面，否则 Playwright 会丢弃未知 frame 的上下文
  void frameTree.then(send);
} else {
  send();
}
```

机制用一个很小的阻塞换掉“页面事件偶发丢失”。`done()` 在回复与失败时都会 resolve 并清理，避免留下永不完成的 promise；帧树慢或失败会顺延 `Runtime.enable`，桥不在这里自动重发。

### 机制：多浏览器下让标签 ID 稳定又不指错

读图目标：区分“浏览器内部的 Chrome tabId”和“模型看到的公共标签 ID”，并看清重连时为什么要核验 URL。

```mermaid
stateDiagram-v2
    accTitle: 公开标签编号的生命周期
    state "未映射" as Unmapped
    state "活跃" as Active
    state "待核验" as Verifying
    state "已关闭" as Closed
    state "已退役" as Retired
    [*] --> Unmapped
    Unmapped --> Active: 首次上报
    Active --> Verifying: 浏览器重连
    Verifying --> Active: URL 一致
    Verifying --> Retired: URL 不同
    Active --> Closed: 标签关闭
    Closed --> [*]
    Retired --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未映射 | 浏览器首次上报标签 | 分配公共 ID，优先沿用 Chrome ID；冲突时用高位编号 | 写入 `slot.publicIds` 与 `refs` |
| 活跃 | 标签在已配对浏览器中 | 模型可以按此 ID 调 `page`、`snapshot`、`closeTab` | 正常操作；浏览器断线后进入待核验 |
| 待核验 | 带旧标签的浏览器重连 | 公共 ID 暂时保留，等待第一次包含标签的 `state` | 浏览器上报后按 URL 比较 |
| 已关闭 | 浏览器仍连接且配对，但不再上报该标签 | 旧 ID 保留在 `refs`，不会分配给新标签 | 再调用返回“标签已关闭” |
| 已退役 | 重连后同一 Chrome tabId 显示了不同 URL | 旧公共 ID 指向哨兵，不再解析为任何标签 | 旧调用失败；新标签获得新 ID |

Chrome 重启或渲染进程切换后可能重新编号标签，仅凭 tabId 不能判断“还是原来那个标签”。

源码记录浏览器离开时每个标签的 URL：重连后相同则沿用公共 ID；不同则说明数字现在指向另一个页面，旧 ID 退役。URL 为空时证据不足，留到下一次 `state`。

`packages/mcp/src/relay/backend.ts` 的 `retireReused`（节选，注释为讲解补充）：

```ts
private retireReused(slot: BrowserSlot, tabs: ExposedTab[]) {
  for (const tab of tabs) {
    if (!slot.unverified.has(tab.tabId)) continue;
    const before = slot.urlsWhenLeft.get(tab.tabId);
    // URL 为空时证据不足，留到下一次 state 再判断
    if (before === "" || tab.url === "") continue;
    slot.unverified.delete(tab.tabId);
    const publicId = slot.publicIds.get(tab.tabId);
    if (publicId !== undefined && before !== tab.url) {
      // 同一数字现在指向另一个页面：宁可让旧 ID 失效，也不能让它改名
      slot.publicIds.delete(tab.tabId);
      this.refs.set(publicId, { slot, tabId: RETIRED_TAB });
    }
  }
}
```

这个策略的代价很明确：如果用户在浏览器断线期间让原标签导航到新 URL，旧公共 ID 会失效，即使底层可能还是同一个标签。源码选择了“宁可失去稳定 ID，也不让旧 ID 指向错误标签”，因为调度器可能拿着旧 ID 去执行 `fill` 或 `closeTab`，指错的代价远高于重新 `tab list`。

### 机制：后台标签的焦点仿真与输入护栏

读图目标：区分“仿真让标签可见”和“输入前再次确认可见”这两层保护，理解为什么后者不能省略。

```mermaid
flowchart TD
    accTitle: 后台标签的焦点仿真与输入护栏
    A([首次认领标签]):::entry --> B[开启焦点仿真]:::core
    B --> C{需要输入或截图}:::core
    C --> D{标签可见}:::core
    D -->|是| G([放行操作]):::ok
    D -->|否| E[重新开启仿真]:::warn
    E --> F{仍然隐藏}:::core
    F -->|否| G
    F -->|是| X([拒绝操作]):::danger
```

Agents 的标签是在用户窗口里创建的后台标签，Chrome 不会为它渲染帧：`requestAnimationFrame` 为 0，定时器逐渐被节流，`Input.*` 会挂起并在可见时补发点击，截图为空白或过期帧。

源码在认领标签时发送 `Emulation.setFocusEmulationEnabled`，让后台标签按前台方式渲染，同时不抢走用户当前窗口的焦点。

仿真可能被其他调试器关掉，或标签在认领后被切到隐藏。引擎在每次输入和截图前读取 `document.visibilityState`，不可见就重新开启仿真并轮询。

多次仍不可见时直接抛出 `HIDDEN_TAB_MESSAGE`，不发送输入。扩展侧还有第二道保护：`Input.*` 串行并在 5 秒后超时，避免挂起命令堵住同一标签。

`packages/mcp/src/commands/hidden-tabs.ts` 的 `ensureVisible`（节选，注释为讲解补充）：

```ts
async ensureVisible(page: Page): Promise<void> {
  if (await this.isVisible(page)) return;
  await this.emulateFocus(page);
  for (let i = 0; i < 10; i++) {
    if (await this.isVisible(page)) return;
    await sleep(50);
  }
  // 宁可失败，也不能把输入发进隐藏标签：事件会挂起并在可见时补发
  throw new StepError(
    "Chrome isn't rendering this background tab, so it can't take clicks, keys or screenshots. Read it with `snapshot` or `get text`, or ask the user to switch to the tab",
  );
}
```

::warning[焦点仿真会在附加期间让后台标签持续渲染并触发 focus 事件；源码没有测量其 CPU 成本]

- **实测条件**：`spikes/hidden-tabs/RESULTS.md` 记录 macOS、Chrome 155、M1 Max；覆盖窗口、最小化窗口和长时间隐藏标签都验证过。
- **材料缺口**：材料未说明 Windows/Linux 覆盖窗口行为与仿真运行时 CPU 开销，迁移前应按同样方法重测。
- **边界**：Playwright 连接使用 `noDefaults: true`，避免默认覆盖落到用户其他标签；引擎只对认领的标签开启焦点仿真。

## 实践建议与设计启示

### 最小接入与运行边界

如果要在本机复现，需要两类产物：`packages/mcp` 构建出的 `dist/index.js` 与 `dist/daemon.js`，以及 `apps/extension` 构建出的 Chrome MV3 扩展目录。下面的部署关系把“构建产物”和“运行时进程”分开，也标出了 Daemon 唯一持有的状态目录。

```mermaid
flowchart TD
    accTitle: 构建产物与本机运行时边界
    subgraph SRC[构建产物]
        M[Thin 入口]:::core
        D[Daemon 入口]:::core
        E[扩展构建目录]:::core
    end
    subgraph RUN[本机运行时]
        A[AI 客户端]:::entry
        T[Thin 进程]:::core
        DM[Daemon 进程]:::core
        EX[Chrome 扩展]:::core
        S[(状态目录)]:::store
    end
    A -->|stdio| T
    M -->|启动| T
    D -->|启动| DM
    E -->|加载| EX
    T -->|RPC| DM
    DM -->|扩展协议| EX
    DM -->|读写| S
```

源码照抄即可运行的部分如下。根 `README` 要求 Node.js 24+、pnpm 和 Chromium 浏览器；复制自 `README.md` 的 MCP 配置只负责启动 Thin，扩展需要另外从 Chrome 扩展页加载：

```bash
pnpm install
pnpm build
# Chrome 打开 chrome://extensions，启用开发者模式，
# 加载 apps/extension/.output/chrome-mv3
```

```json
{
  "mcpServers": {
    "browsermcp": {
      "command": "npx",
      "args": ["@browsermcp/mcp@latest"]
    }
  }
}
```

JSON 中的 `command` 是 AI 应用启动 Thin 的方式，`args` 里的 npm 包来自本仓库；运行本地构建时改成 `node` 加 `packages/mcp/dist/index.js` 的绝对路径。

`packages/mcp` README 写 Node 20+，根 `package.json` 的 `engines` 要求 `>=24.0.0`；材料未说明这一口径差异，复现时按根约束更稳妥。

### 选型：什么时候用 BrowserMCP

```mermaid
flowchart TD
    accTitle: 浏览器自动化方案的选型条件
    A([需要浏览器自动化]):::entry --> B{复用登录态}:::core
    B -->|是| C{只用 Firefox}:::core
    B -->|否| D([独立方案]):::external
    C -->|是| E([不支持]):::danger
    C -->|否| F[BrowserMCP]:::ok
    F --> G{多配置隔离}:::core
    G -->|是| H[每配置装扩展]:::ok
```

选择的最大分水岭是“是否需要用户的登录态”。需要时，BrowserMCP 直接复用真实 profile 和扩展，而不是重新登录；不需要时，独立浏览器上下文更容易清理、并发和复现。

即使选择 BrowserMCP，也要接受它只支持 Chromium（Firefox 没有 `debugger` API）、最多同时连接八个浏览器配置，以及调试提示会出现在浏览器中。多配置隔离不是多租户隔离：一个 Daemon 仍能按槽位操作多个浏览器，配对、Stop 和标签组按浏览器分别管理。

### 排障：先定位到哪一层

```mermaid
flowchart TD
    accTitle: browser 工具报错的分层排查
    A([browser 调用失败]):::entry --> B{浏览器已连接}:::core
    B -->|否| C[检查扩展与版本]:::warn
    B -->|是| D{等待 Allow}:::core
    D -->|是| E[核对工具结果六位码]:::warn
    D -->|否| F{已按 Stop}:::core
    F -->|是| G[点 Resume]:::warn
    F -->|否| H[检查标签可见性]:::warn
```

排查时先读错误消息，而不是先重装。不同层的错误已经编码了责任方：Thin 层会提示 Daemon 中途停止，需重跑；配对层会带六位码；扩展策略层会明确说标签是隐身、浏览器页或已被暂停；引擎层会提示标签不可见、需要切到该标签或改用 `snapshot`。下面的对照表可以直接当排障清单用。

| 可观察消息 | 责任层 | 下一步检查 | 预期结果 |
| --- | --- | --- | --- |
| `No browser is connected` | 扩展连接 | `chrome://extensions` 是否有 2.x 扩展；是否只装了只连 9009 的 1.x 版本 | 更新扩展，或安装本仓库构建 |
| `Click Allow ... The code is ...` | 配对 | 弹窗与工具结果中的六位码是否一致；是否在正确的 Chrome profile 点击 | 点击 Allow 后标签出现，工具可重试 |
| `The user paused Browser MCP` | 扩展策略 | 弹窗是否显示 Stop；Chrome 调试栏是否被取消 | 点击 Resume，重新调用 |
| `Chrome isn't rendering this background tab` | 引擎可见性 | 标签是否被最小化/覆盖；`snapshot` 是否可用 | 切到标签或改用读取命令 |
| `protocol version` 或 update 提示 | 版本协商 | 扩展与 `@browsermcp/mcp` 版本是否匹配 | 升级后重启 MCP 客户端 |
| `another browser` 或浏览器被拒绝 | 槽位上限 | 是否超过八个浏览器配置；是否有同 `browserId` 的复制 profile | 关闭不用的配置或复制 profile |

::warning[文件访问与页面权限没有额外沙箱：README 明确提示，页面注入的 agent 可以上传用户可读的任何文件，截图、PDF、下载也可覆盖用户可写路径]

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 每用户一个 Daemon，每个 AI 应用一个 Thin | 有状态资源只允许一个写者，客户端可随时重连 | 多租户部署要把“每用户”改成按租户或会话隔离，不能把本机令牌当全局令牌 | 并发启动多个客户端，断言只有一个写者；杀掉写者后下一次请求能恢复 |
| 扩展独立执行同意与标签规则 | 控制面可以请求，但执行方必须复核 | 如果无可信本地扩展，控制面本身要承担鉴权；此时不要假称有第二道防线 | 伪造已配对但被用户拒绝的请求，断言副作用不发生 |
| 公共标签 ID 与浏览器内 ID 分离 | 对外句柄要稳定、可退役、不可复用到错误对象 | 单浏览器场景可沿用原生 ID，但仍保留“关闭后不复用”的语义 | 让两个上游产生相同 ID，断言下游看到不同句柄；关闭后旧句柄失败 |
| 后台标签需要焦点仿真和输入前检查 | 对待副作用操作先确认资源处于可操作状态 | 无头浏览器或可见标签可省去仿真，但不能省去输入前的可见性判断 | 强制标签隐藏后发送点击，断言命令失败而不是延迟补发 |
| 一批命令先预检，再按标签串行 | 先验证后产生副作用，动作失败不自动重放 | 只读 API 可以批量并发；有副作用 API 需要幂等键或版本校验 | 让第二行非法，断言第一行没有执行；并发操作同一资源，断言步骤不交错 |
| 六位码配对用承诺顺序限制中间人 | 短认证串可以安全，前提是协议顺序和带外核对 | 如果已有 TLS 客户端认证，可简化为设备码或 OAuth；不要只保留六位码而丢掉承诺顺序 | 重放旧 `welcome` 的签名或承诺，断言扩展拒绝 |

### 已知限制与复现注意

这套架构的代价不是“多几个进程”，而是把不确定性分散到了 Chrome 调试会话、扩展 service worker 生命周期和 Playwright 的 CDP 用法。

`CdpBridge` 依赖 Playwright 发送哪些 `Browser.*`、`Target.*` 与 `Page.getFrameTree`；升级 `playwright-core` 后，桥的测试和 `pnpm smoke` 比类型检查更重要。

源码明确依赖 Chromium 的 `chrome.debugger` 与 `chrome.tabs` 分组，Firefox 不在支持范围；后台标签实验只覆盖 macOS。

材料未说明 CPU 占用、长时间运行内存与 Windows/Linux 覆盖窗口行为，迁移前应按 `spikes/hidden-tabs` 重新测量。

```mermaid
flowchart TD
  accTitle: 兼容讨论的前置顺序
  N0["资源所有权"]
  N1["失败语义"]
  N2["协议兼容"]
  N3["桥"]
  N4["用户同意"]
  N0 -->|"先固定"| N1
  N1 -->|"再谈"| N2
  N3 -->|"翻译命令"| N2
  N3 -->|"不能替用户补上同意"| N4
```

::principle[先固定资源所有权与失败语义，再谈协议兼容；桥可以翻译命令，但不能替用户补上同意]

## 参考来源

### 相关高星 GitHub 仓库

- [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp)：同样通过 MCP 暴露浏览器，但以独立浏览器上下文和可访问性快照为主，可用于对照 BrowserMCP 复用真实 Chrome 的取舍。
- [microsoft/playwright](https://github.com/microsoft/playwright)：`connectOverCDP` 与 `noDefaults` 的所属项目，理解 Daemon 为什么需要一个完整的 CDP 端点可以读它。
- [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk)：Thin 进程使用其 `Server` 与 `StdioServerTransport`，可对照 MCP 工具列表、调用与指令的接口。
- [modelcontextprotocol/servers](https://github.com/modelcontextprotocol/servers)：官方参考服务器集中说明 stdio 与 Streamable HTTP 的运行差异，帮助判断哪些进程边界是 MCP 本身带来的。

### 相关深度文章与官方资料

- [Chrome Extensions `chrome.debugger` API](https://developer.chrome.com/docs/extensions/reference/api/debugger)：说明调试器附加、目标与会话、受限域和用户调试条，是理解扩展中继能力的直接依据。
- [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/)：`Browser`、`Target`、`Page`、`Runtime`、`Input` 等域的定义，对应 CDP 桥要模拟或转发的命令。
