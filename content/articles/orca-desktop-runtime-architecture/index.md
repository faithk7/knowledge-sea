---
slug: orca-desktop-runtime-architecture
title: Orca 桌面运行时拆解：主进程、Backend 子进程与三条 RPC 数据面
summary: 以 stablyai/orca 的 Electron 主进程、Backend utilityProcess 与 Preload 桥为线索，拆解它的端口准入、信用式流控、incarnation 所有权与调度准入，并给出可复现的最小实现路径。
topics:
- open-source
tags:
- architecture
- protocol
- runtime
- typescript
- ai-agents
language: zh
status: published
access: free
published_at: 2026-12-13T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/stablyai/orca
  references:
  - https://deepwiki.com/stablyai/orca
  generated_at: 2026-12-12T16:45:50.690Z
---

## 核心结论

Orca 是一个用 Electron 承载「Agent 集群」的 IDE：它要让多个 Claude Code / Codex 之类的 CLI 智能体在各自的 worktree 里并行跑，还要能从手机和远端主机接管同一批会话。仓库当前版本 `1.4.214`，`src` 下约 4.2 万个文件，仅 `src/main` 就有约 1.9 万个，靠约定维持边界是不可能的，所以它把边界做成了协议。

- **两个进程域，而不是一个。** 主进程只管窗口、单实例、深链和 IPC 组合；PTY、Store、编排数据库、Agent 会话都搬进名为 `Orca backend` 的 utilityProcess（`src/main/backend-desktop/backend-supervisor-child.ts` 中的 `BACKEND_UTILITY_PROCESS_NAME`）。
- **三条数据面。** 渲染进程的正常调用走 `ipcRenderer.invoke('runtime:call')`，由主进程转发到控制端口；用量查询走每个文档一条独立 `MessagePort`；手机与 CLI 走 `orcad` 的 WebSocket。三者在 backend 内汇到同一个 `RpcDispatcher`。
- **所有权用 `incarnation` 表达。** 子进程启动时 `randomUUID()` 生成实例代号，写进每条响应的 `_meta.runtimeId`；端口准入、响应校验、文档投递都拿它对齐，旧连接不可能把新实例的结果交回旧文档。
- **可靠性靠「有界」。** 启动与停滞各 30 秒、关停宽限 15 秒、5 分钟内最多重启 3 次、用量子进程空闲 2 分钟回收、每个通道独立信用额度，空闲时不挂定时器。
- **可迁移的是结构，不是代码。** 同一份信封、同一个调度器在「主进程自持」和「子进程持有」两种形态下复用，切换只靠环境变量 `ORCA_DESKTOP_CORE_OWNER`，这让一次跨进程迁移退化成一次装配改动。

## 背景

README 把产品定义为「Bots inside your agent IDE」：任务从 Slack、Linear、GitHub 进来，Bot 在你自己的 Claude Code 或 Codex 上执行，产物是 PR；桌面、手机、远端主机看到的是同一批会话。`package.json` 的描述更直接：`Next-gen IDE for parallel agentic development`。

这类产品天然会产生三种互相冲突的压力：

1. **长任务与崩溃。** 一个 Agent 会话可能跑几十分钟，期间要持续读写数据库、拉起 PTY、解析 CLI 输出。把这些放进主进程，一次原生模块崩溃就是整个应用消失。
2. **响应性。** `docs/development.md` 明确写了 Node 版本分层：服务器、worker 与打包依赖面向 Node 24，兼容启动器和 CLI 仍以 Node 18 为目标。运行时既然要新 Node、要原生模块，就不能和窗口生命周期绑死。
3. **多端同构。** 手机端是独立的 Expo 工程（`mobile/package.json` 自带 `rpc:record` / `rpc:diff` 脚本），CLI 有独立的 `RuntimeClient`。如果每端各写一套调用协议，行为分叉只是时间问题。

所以这里真正的设计题不是「要不要拆进程」，而是：**拆开之后，用什么把权限、生命周期和版本这三件事重新绑在一起。**

## 系统全景

先看整体：桌面侧是「渲染进程 → 预加载层 → 主进程 → 后端进程」的四段式，远端与手机从另一侧接入同一个后端内核。

```mermaid
flowchart TD
    accTitle: Orca 进程边界与依赖方向

    subgraph Desktop[桌面进程边界]
        R[渲染进程]:::entry
        P[预加载层]:::core
        M[主进程组合根]:::core
        B[后端进程]:::async
    end

    R -->|窗口 API| P
    P -->|进程调用| M
    M -->|控制端口| B
    M -.->|投递端口| P
    M <-->|配对通道| O[远端 orcad]:::external
    C[手机与 CLI]:::external -->|远程连接| O
```

图中实线是调用方向，虚线是「主进程把一条 `MessagePort` 交给渲染端」这一特殊动作：端口本身才是后续高频通信的通道，主进程只做一次媒人。远端 `orcad` 与桌面共享同一个运行时内核，手机和 CLI 则连到 `orcad`。

组件职责与状态归属如下。注意「状态归属」一列：凡是会被并发改写的东西，都只放在一个进程里。

| 组件 | 职责 | 接口 | 状态与存储归属 | 源码位置 |
| --- | --- | --- | --- | --- |
| 主进程组合根 | 单实例锁、窗口、深链、启动期 IPC、退出编排 | `ipcMain`、`BrowserWindow`、`app` 生命周期 | 窗口引用、启动状态、深链缓冲（`mainProcessState`） | `src/main/index.ts`、`src/main/startup/main-process-ready.ts` |
| Backend 监督器 | 拉起/重启子进程、端口准入与投递、连接状态广播 | `MessageChannelMain`、`backend:connect`、`backend:port` | 子进程句柄、`incarnation`、文档表、失败窗口 | `src/main/backend-desktop/backend-supervisor.ts` |
| Backend 运行时宿主 | 装配 Store/PTY/编排库，把控制端口方法分派给调度器 | 控制端口方法表（`runtime-call.dispatch` 等） | Store、编排数据库、PTY 会话、订阅表、实例锁 | `src/main/backend/backend-entry.ts`、`backend-runtime-host.ts` |
| 渲染端桥接面 | 暴露静态 `window.api`，维护两条数据面的客户端 | `contextBridge`、`runtime:call`、文档端口 | 每文档 `MessagePort`、订阅控制器 | `src/preload/index.ts`、`src/preload/api/runtime/runtime-bridge.ts` |
| 共享契约层 | 定义信封、准入 schema、通道限额 | zod schema 与常量 | 无状态，纯契约 | `src/shared/backend/`、`src/shared/remote-runtime/rpc/runtime-rpc-envelope.ts` |
| 远端与多端出口 | 用同一套 RPC 服务 CLI、手机与远端主机 | WebSocket + 同一信封 | `runtimeId`、配对凭据、E2EE 会话 | `src/main/orcad/host-runtime/orcad-runtime-rpc.ts`、`src/cli/`、`mobile/` |

划分职责的原则可以归纳成三条，而且每条都能在源码里找到对应的强制点：

- **崩溃域隔离**：会加载原生模块、会跑第三方 CLI 的部分放子进程。子进程死了，主进程只是收到 `exit`，然后按预算重启。
- **权限域收敛**：渲染进程永远拿不到「任意通道」句柄。`src/preload/api-types.ts` 里没有 `invoke` 或 `channel` 成员，唯一动态通道 `runtime:subscription:<id>` 的 id 由 preload 自己用 `crypto.randomUUID()` 生成。
- **生命周期域单一**：窗口和退出由主进程拥有，工作与实例锁由 backend 拥有。backend 启动时用 `acquireOrcadInstanceLock` 抢 `backend-service` 锁，主进程退出时通过 `desktopOwner` 观察点让子进程自己收尾。

## 核心组件逐一拆解

### 主进程组合根

**缺了它会怎样：** 没有人决定「backend 什么时候起、窗口什么时候开、退出先停谁」，这三件事会在不同模块里各写一遍，然后顺序互相打架。

启动路径在 `app ready` 之后分成两条，但只有一个判定点：

```mermaid
flowchart TD
    accTitle: 主进程启动分叉

    A([进程启动]):::entry --> B{单实例锁}:::core
    B -->|已有实例| X[激活旧窗口]:::warn
    B -->|获得锁| C[app ready]:::core
    C --> D{核心归属}:::core
    D -->|主进程| E[自持运行时]:::ok
    D -->|子进程| F[启动后端进程]:::async
    E --> G([打开窗口]):::ok
    F --> G
```

判定读的是 `ORCA_DESKTOP_CORE_OWNER`，源码默认返回 `main`，且 `src/shared/backend/desktop-core-owner-switch.ts` 顶部写着这是一次内部迁移开关，翻转后要删掉主进程自持的那条路径。这不是永久的双轨设计，而是有退出条件的兼容层。

`src/main/startup/main-process-ready.ts` 中的 `initializeMainProcessReady` 是分叉本体：

```ts
// 简化示意：省略 launchOptions 包装与动态 import 之外的细节
export async function initializeMainProcessReady(
  launchOptions: MainProcessRuntimeLaunchOptions
): Promise<void> {
  const options: MainProcessRuntimeLaunchOptions = {
    ...launchOptions,
    openMainWindow: releaseDesktopActivationAfter(
      state.desktopActivationGate,
      launchOptions.openMainWindow
    )
  }
  try {
    if (ORCA_DESKTOP_CORE_OWNER_IS_BACKEND && !state.isServeMode) {
      const { initializeBackendOwnedMainProcessReady } = await import(
        './main-process-ready-backend'
      )
      await initializeBackendOwnedMainProcessReady(options)
      return
    }
    await initializeReadyFoundation()
    await state.wslMoveStartupRewriteReady
    await initializeReadyRuntimeServices()
    // Window creation can proceed while translations and the native menu initialize.
    const i18nAndMenuReady = initializeMainProcessI18nAndMenu()
    state.mainProcessI18nReady = i18nAndMenuReady.catch(() => {})
    const results = await Promise.allSettled([
      i18nAndMenuReady,
      initializeMainProcessRuntimeLaunch(options)
    ])
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
    }
  } catch (error) {
    markHostShuttingDown()
    state.desktopActivationGate = null
    await state.backend?.stop().catch(() => {})
    state.backend = null
    // ...关闭 core、释放 profile 准入后重新抛出
    throw error
  }
}
```

这段代码保障了两条不变量：其一，**serve 模式永不走子进程路径**（`!state.isServeMode`），因为无头服务本来就没有窗口可保；其二，**启动失败必须先释放子进程与 profile 写入权**，再抛给上层，否则下次启动会撞上一个还在退出的旧实例。`state` 是模块级单例 `mainProcessState`，也是主进程侧唯一的组合根状态。

自己实现时不必照抄这个规模：先定义 `startCore()`、`openWindow()`、`stopCore()` 三个接口，再让启动函数只做「按开关选一条路径」和「失败时逆序回滚」。最小的验证边界是：让 `startCore()` 抛错，确认窗口没有打开、子进程没有残留、锁已释放。

### Backend 监督器

**缺了它会怎样：** 子进程崩了没人拉起，卡住了没人探测，重启风暴会把 CPU 打满，而渲染进程只能看到一个永远 pending 的 Promise。

监督器持有四类东西：子进程句柄、控制端口客户端、`incarnation`、文档端口表。

```mermaid
classDiagram
    accTitle: 监督器与端口协作对象

    class BackendSupervisor {
        -child
        -control
        -incarnation
        -documents
        +ensureReady(explicit)
        +stop()
    }
    class BackendDocumentPortBroker {
        +handlePortRequest(event, token, purpose)
        +notifyConnectionChanged(connected, unavailable)
    }
    class BackendPortRpc {
        +call(method, params, signal)
        +close()
    }
    class spawnBackendChild {
        <<function>>
    }

    BackendSupervisor --> BackendDocumentPortBroker
    BackendSupervisor --> BackendPortRpc
    BackendSupervisor ..> spawnBackendChild
```

`inconsistency` 最容易被写错的地方是「await 之后再使用旧句柄」。`src/main/backend-desktop/backend-supervisor.ts` 的 `invokeControl` 在等待就绪之后重新校验了控制端口的身份：

```ts
private async invokeControl(
  method: string,
  params: unknown,
  signal: AbortSignal | undefined,
  ensureStart: boolean,
  options?: { idleExempt?: boolean }
): Promise<unknown> {
  this.idleStop.clear()
  this.activeControlCalls += 1
  try {
    const ready = ensureStart ? this.ensureReady(true) : this.ready
    const control = this.control
    if (!ready) throw new Error(backendRoleMessages(this.role).disconnected)
    await ready
    // 关键：await 期间子进程可能已被重启，旧 control 不能再服务新请求
    if (!this.desiredRunning || !control || this.control !== control) {
      throw new Error(backendRoleMessages(this.role).disconnected)
    }
    return await control.call(method, params, signal, options)
  } finally {
    this.activeControlCalls -= 1
    this.scheduleIdleStopIfUnused()
  }
}
```

这里同时锁住三件事：`control` 快照与当前值相等（防止把请求发给已死的子进程）、`desiredRunning` 仍为真（防止退出过程中新开工作）、`activeControlCalls` 在 `finally` 里归还（空闲回收的计数不会泄漏）。

监督器还有两个不对称设计：**runtime 角色在构造时就主动启动**（`void this.ensureReady(false)`），因为窗口一起来就要用；**usage 角色按需启动并允许空闲回收**，只有在文档表为空、活跃调用为零、且角色不是 runtime 时才排 2 分钟定时器。这不是随手写的优化，而是「谁被 UI 直接需要」这个事实决定的。

### Backend 运行时宿主

**缺了它会怎样：** 子进程里塞满服务初始化代码，却没有一张稳定的对外方法表；主进程只能靠猜调用，任何一个方法改名都是全链路回归。

子进程的引导是一段显式状态推进，中间任何一步失败都走同一条退出路径：

```mermaid
flowchart TD
    accTitle: 子进程引导阶段

    A([spawn]):::entry --> B[等待引导消息]:::core
    B --> C{能力集合受支持}:::core
    C -->|不支持| X([上报失败并退出]):::danger
    C -->|通过| D[抢实例锁]:::store
    D --> E[激活服务]:::async
    E --> F([上报就绪与实例代号]):::ok
    F --> G[接纳文档端口]:::core
```

`src/main/backend/backend-entry.ts` 中的 `bootstrap` 先校验能力，再抢锁，最后激活服务，三阶段各自通过 `progress(stage)` 上报——只有 runtime 角色才上报 `startup-progress`，因为监督器把它当作「还在启动」的心跳来重置超时：

```ts
const config = BackendBootstrapSchema.parse(raw)
if (
  config.requiredCapabilities.some(
    (capability) => !BACKEND_CAPABILITIES.some((offered) => offered === capability)
  )
) {
  throw new Error('Backend contract is unsupported.')
}
const isRuntime = config.services.includes('runtime')
const progress = (stage: string): void => {
  if (isRuntime && !stopping) {
    parent!.postMessage({ type: 'startup-progress', incarnation, stage })
  }
}
progress('bootstrap')
await watchDesktopOwner(config.desktopOwner, () => {
  console.error(`[backend ${incarnation}] Desktop process is gone; stopping.`)
  void stop()
})
// ...
progress('service-lock')
const lock = await acquireServiceLock(config.paths.userData)
progress('activate')
await activateBackendServices({ /* ... */ })
parent!.postMessage({
  type: 'ready',
  protocol: 1,
  capabilities: BACKEND_CAPABILITIES,
  incarnation,
  build: config.build
})
```

注意 `ready` 消息里带了 `incarnation` 与 `protocol`，而 `capabilities` 是**子进程自报**的，不是主进程想象的。这让「能力协商」变成双向事实：主进程在引导里声明 `requiredCapabilities`，子进程校验自己是否全都支持，不支持就拒绝启动，而不是跑到一半才发现缺功能。

控制端口的方法表是这套设计的中枢，都是短字符串常量，集中定义在 `src/shared/backend/backend-runtime-contract.ts`：

| 方法 | 处理者 | 作用 |
| --- | --- | --- |
| `runtime-call.dispatch` | `RpcDispatcher.dispatch` | 单次运行时调用，按方法名查注册表 |
| `runtime-subscribe.start` | `RpcDispatcher.dispatchStreamingObjects` | 建立订阅，事件另行回传 |
| `runtime-stream.event` | 主进程 `handleRuntimeControl` | 子进程把流事件送回主进程 |
| `runtime-cleanup.connection` | `cleanupSubscriptionsForConnection` | 连接级释放订阅与终端/核心 IPC |
| `runtime-terminal.invoke` | `BackendTerminalIpcHost.invoke` | 终端类调用转发 |
| `runtime-ipc.invoke` | `BackendCoreIpcHost.invoke` | 允许列表内的核心 IPC |
| `usage.public` | usage 分析入口 | 用量查询的公共入口 |
| `backend.stop` | `stop()` | 优雅停机 |

### 文档端口准入

**缺了它会怎样：** 任何窗口里的任意页面都能 `invoke('backend:connect')`。如果不校验来源帧和角色，一个被注入的 iframe 就能拿到特权端口，绕过整条 IPC 白名单。

这份状态机描述的是「一个文档从请求端口到被注销」的全过程，注意它有四种注销触发：

```mermaid
stateDiagram-v2
    accTitle: 文档端口生命周期

    [*] --> 已登记: 收到连接请求
    已登记 --> 已投递: 校验通过
    已登记 --> 已注销: 校验失败
    已投递 --> 已注销: 导航或崩溃
    已投递 --> 已注销: 被新文档替换
    已注销 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已登记 | `backend:connect` 到达，token 与 purpose 合法 | 记录 `WebContents`、主帧、frame token、角色；同一 `contents.id` 的旧文档立即注销 | 等待就绪或直接失败 |
| 已投递 | 子进程就绪且 `incarnation` 可用 | 一对 `MessageChannelMain`：port1 给子进程，port2 给该帧 | 渲染端开始发请求 |
| 已注销 | 导航、`render-process-gone`、窗口销毁、被替换、校验失败 | 从文档表删除，并通知子进程 `retire` | 重新走一次 `backend:connect` |

`src/main/backend-desktop/backend-document-port-broker.ts` 的 `handlePortRequest` 在 `await ready` 之后做了一串身份复核，这是整个准入逻辑里最值钱的部分：

```ts
const { ready, child } = this.deps.acquireReady(admitted.purpose)
if (!ready) throw new Error('Usage is unavailable. Try refreshing the usage view.')
await ready
const incarnation = this.deps.getIncarnation()
if (
  this.documents.get(sender.id) !== document ||   // 同窗口已被新文档替换
  !this.deps.isDesiredRunning() ||                // 正在退出
  !child || this.deps.getCurrentChild() !== child || // 子进程已被换掉
  !incarnation || !document.isCurrent()           // 帧已导航或销毁
) {
  if (this.documents.get(sender.id) === document && !document.isCurrent()) {
    document.retire()
  }
  throw new Error('The document was replaced before Orca connected.')
}
this.deliverPort(child, document, incarnation)
return document.token
```

五个条件里没有一个是多余的：`documents.get` 挡「同窗口重新加载」，`getCurrentChild` 挡「等待期间子进程重启」，`document.isCurrent()` 挡「等待期间导航」。缺任一条件，就会出现「端口投给了已经不在的页面」或者「新页面拿到了旧实例的端口」。

自己实现时的最小版本：用 `Map<number, Document>` 按 `webContents.id` 建表，记录主帧引用与 frame token；在 `did-start-navigation`、`render-process-gone`、`destroyed` 上注销；投递前把上面五个判断抄成断言。验证边界：在 `await ready` 期间手动 reload 页面，确认请求以错误结束而不是把端口交出去。

### 共享契约层

**缺了它会怎样：** 主进程和子进程各自升级、各自重启，字段一漂移就变成「运行时才炸」的静默错误。

契约层只做三件事：给跨边界数据定形状、给信封定语义、给通道定额度。

```mermaid
classDiagram
    accTitle: 响应信封与准入结构

    class RuntimeRpcResponse {
        <<union>>
    }
    class RuntimeRpcSuccess {
        id
        ok
        result
        _meta
    }
    class RuntimeRpcFailure {
        id
        ok
        error
        _meta
    }
    class RuntimeRpcKeepalive {
        _keepalive
    }
    class BackendDocumentAdmission {
        type
        incarnation
        document
    }

    RuntimeRpcResponse <|.. RuntimeRpcSuccess
    RuntimeRpcResponse <|.. RuntimeRpcFailure
    RuntimeRpcResponse <|.. RuntimeRpcKeepalive
```

`src/shared/remote-runtime/rpc/runtime-rpc-envelope.ts` 把三态定义成互斥联合，未知字段一律 `strip` 掉，注释写得很清楚：独立升级的两端可能新增字段，校验已知字段、丢弃未知字段，才不会互相打死。

```ts
const Success = lazyZodSchema(() =>
  z.object({
    id: z.string(),
    ok: z.literal(true),
    result: z.unknown(),
    _meta: MetaSuccess            // { runtimeId: string }
  }).strip()
)

const Failure = lazyZodSchema(() =>
  z.object({
    id: z.string(),
    ok: z.literal(false),
    error: z.object({ code: z.string(), message: z.string(), data: z.unknown().optional() }).strip(),
    _meta: MetaFailure            // 失败时 runtimeId 允许为 null
  }).strip()
)

export const RuntimeRpcEnvelopeSchema = lazyZodSchema(() =>
  z.union([Success, Failure, Keepalive])
)
```

而同目录的 `backend-service-contract.ts` 给「谁能拿端口」定义了更窄的形状：

```ts
export const BackendDocumentAdmissionSchema = lazyZodSchema(() =>
  z.object({
    type: z.literal('client'),
    incarnation: z.string().min(1).max(128),
    document: z.object({
      id: z.string().uuid(),
      role: BackendDocumentRoleSchema   // 'main' | 'space' | 'popout'
    }).strip()
  }).strip()
)
```

两层校验的位置不同：信封在每条消息上跑，准入只在端口投递时跑一次。这个分工让高频路径保持轻量，而把重校验放在低频的所有权转移点——这是可迁移的经验，不要在每个请求上重复做一次身份认证。

### 远端与多端出口

**缺了它会怎样：** 桌面、远端 daemon、手机各写一套调用约定，同一句「列出工作区」在不同端会有三种返回形状。

三端在结构上是同构的：同一个 `RpcDispatcher`，只是入口和暴露策略不同。

```mermaid
flowchart TD
    accTitle: 三种入口汇入同一调度器

    A[桌面渲染进程]:::entry -->|控制端口| D[[调度器]]:::async
    B[文档端口]:::store --> U[用量服务]:::core
    C[手机与 CLI]:::external --> S[orcad 服务端]:::external --> D
    D --> R[运行时服务]:::core
    U -.-> R
```

`src/main/orcad/host-runtime/orcad-runtime-rpc.ts` 体现了「同一内核、不同暴露面」：

```ts
export function createOrcadRuntimeRpcServer(
  runtime: OrcaRuntimeService,
  userDataPath: string,
  options: OrcadOptions,
  bindHost: string,
  onRemoteRuntimeClientReady?: () => void
): OrcaRuntimeRpcServer {
  clearDesktopRuntimeFallbackPort(userDataPath)
  return new OrcaRuntimeRpcServer({
    runtime,
    userDataPath,
    enableWebSocket: true,
    fenceUntilCommitted: orcadCandidateUncommitted(),
    // Pin operator exposure across restarts; pairing must not silently widen a loopback bind.
    pinnedBindHost: bindHost,
    onRemoteRuntimeClientReady: onRemoteRuntimeClientReady && {
      notify: onRemoteRuntimeClientReady,
      includeForwardedPairings: Boolean(options.pairingAddress)
    },
    serveNetworkSources: {
      allowPublic: options.allowPublic === true,
      refusePublic: options.refusePublic === true,
      pairingAddress: options.pairingAddress ?? null
    },
    webClientRoot: resolveOrcadWebClientRoot(options.webClientRoot),
    ...orcadWsPortOptions(options.port)
  })
}
```

三个参数值得单独看：`fenceUntilCommitted` 让服务在候选状态提交前不接受客户端；`pinnedBindHost` 把监听地址钉死，避免重启后被配对流程悄悄放宽；`serveNetworkSources` 把「允许公网」「拒绝公网」变成显式选项而不是默认行为。桌面端不需要这些，因为它只有本机回环；远端需要，因为它的默认值就是安全边界。

## 核心运行链路

下面五条链路按真实入口走一遍，组件名沿用全景表。

### 链路一：启动与端口握手

要回答的问题是：从渲染进程一句「我要用量端口」到它真正能发请求，中间经过谁，凭什么相信对方。

```mermaid
sequenceDiagram
    accTitle: 文档端口握手
    box 桌面
        participant R as 渲染进程
        participant P as 预加载层
        participant M as 主进程
        participant S as 监督器
    end
    participant B as 后端进程

    R->>P: 取用量端口
    P->>P: 先挂投递监听
    P->>M: backend:connect 带随机串
    M->>M: 校验主帧与页面角色
    M->>S: 请求就绪
    S->>B: spawn 并发引导
    B-->>S: ready 带实例代号
    S-->>M: 实例代号
    M->>B: 转交 port1 与准入
    M-->>P: backend:port 带 port2
    P-->>R: 端口可用
```

不变量有三条：**先监听后请求**（否则投递可能抢在监听之前）、**token 回环匹配**（渲染端生成的随机串必须原样回来）、**实例代号固定**（投递时绑定的 `incarnation` 之后不能变）。`src/preload/backend/acquire-backend-port.ts` 把前两条写在了同一个函数里：

```ts
ipc.on(responseChannel, onDelivery)          // 必须先于 invoke
signal?.addEventListener('abort', onAbort, { once: true })

void ipc.invoke(requestChannel, nonce, purpose).catch((error: unknown) => {
  finishReject(error instanceof Error ? error : new Error(String(error)))
})

function onDelivery(
  event: { ports: readonly MessagePort[] },
  data: Partial<BackendPortDelivery> | undefined
): void {
  if (data?.token !== nonce) return               // 不是给我的投递，丢弃
  const [port, ...surplus] = event.ports
  for (const extra of surplus) extra.close()
  if (typeof data.error === 'string' && data.error.length > 0) {
    port?.close()
    finishReject(new BackendPortAcquisitionError(data.error, data.fatal === true))
    return
  }
  if (!port || typeof data.incarnation !== 'string' || data.incarnation.length === 0) {
    port?.close()
    finishReject(new Error(`Backend port response '${responseChannel}' did not include a port.`))
    return
  }
  finishResolve({ port, incarnation: data.incarnation })
}
```

反直觉的一点：**nonce 由渲染端生成，不是主进程下发**。主进程只校验它的形状（`/^[0-9a-f-]{36}$/i`），然后把它连同端口一起投回**发起请求的那个帧**。安全性来自「投递目标是 `event.senderFrame` 本身」加上「帧必须仍是主帧」，而不是来自 token 的保密性；token 在这里是防串线的关联键，不是凭据。

### 链路二：一次运行时调用

要回答的问题是：`status.get` 这样一句调用，怎么从 React 组件走到运行时服务，又怎么把错误原样带回来。

```mermaid
sequenceDiagram
    accTitle: 单次运行时调用
    participant R as 渲染进程
    participant P as 预加载层
    participant M as 主进程
    participant H as 服务宿主
    participant D as 调度器

    R->>P: 调用运行时方法
    P->>M: runtime:call
    M->>M: 校验主帧
    M->>H: runtime-call.dispatch
    H->>D: dispatch
    D->>D: 准入与路由
    D-->>H: 成功或失败信封
    H-->>M: 信封
    M-->>P: 信封
    P-->>R: 结果
    alt 后端不可用
        M-->>P: backend_unavailable
    end
```

关键事实：主进程侧有**两套同构实现**。默认（`main` 自持）由 `src/main/ipc/runtime.ts` 里的 `registerRuntimeHandlers` 直接 `new RpcDispatcher({ runtime, methods: EAGER_RPC_METHODS, lazyGroups: DEFAULT_LAZY_RPC_METHOD_GROUPS })`；切到 `backend` 后换成 `createBackendRuntimeForwarder`，把同样的参数经控制端口转给子进程，由子进程里的 `startDesktopBackendRuntimeHost` 构造调度器。两边都校验 `event.senderFrame !== event.sender.mainFrame`，两边都返回同一种信封。

调度器内部的路由顺序，是这套系统里最容易在写作时被说错的一段，代码在 `src/main/runtime/rpc/dispatcher.ts` 的 `invokeUnary`：

```ts
const { runtime, pinnedCallerScope: scope } = this
const context = guardedRpcCallContext(runtime, request, options, scope, caller, params)
// 1) 先给「客户端托管的浏览器」和「桌面浏览器桥」机会
const clientHostedBrowser = await (runtime.routeClientHostedBrowserRpc?.(
  request.method, params, context.caller
) ?? { handled: false as const })
if (clientHostedBrowser.handled) return clientHostedBrowser.result

// 2) 再走编排兼容与远端归属路由
const { compatibility, legacyCoordinator } = await this.orchestrationRouting.resolveLegacy(
  request, params, caller, context.signal
)
if (compatibility.handled) return compatibility.result
const effectiveParams = compatibility.params ?? params
const remote = await this.orchestrationRouting.routeRemoteOwned(
  method, request, effectiveParams, context
)
if (remote.handled) return remote.result

// 3) 最后才落到方法表，并在主进程持有布局时等写入提交后再回答
return this.orchestrationRouting.runWithMutationReceipt(
  request, effectiveParams, context, legacyCoordinator,
  (callerFingerprint, mutation) => runWithActiveRpcCaller(context.caller, () =>
    answer(() => method.handler(effectiveParams, { ...context }))
  )
)
```

顺序本身就是语义：有些方法必须由「拥有那台浏览器或那个工作区」的一侧执行，所以路由优先于本地方法表；而布局类方法在 `ORCA_LAYOUT_OWNER_IS_MAIN` 为真时要先等请求写入提交（`afterRequestWrites`），否则客户端会读到「响应回来了但界面还没改」的中间态。

### 链路三：流式订阅与取消

要回答的问题是：一个订阅从建立到取消，事件走哪条路，取消时谁负责释放。

```mermaid
sequenceDiagram
    accTitle: 订阅建立与释放
    participant R as 渲染进程
    participant M as 主进程
    participant H as 服务宿主
    participant D as 调度器

    R->>M: runtime:subscribe
    M->>M: 建中止控制器
    M->>H: runtime-subscribe.start
    H->>D: dispatchStreamingObjects
    loop 每个事件
        D-->>H: 事件的成功信封
        H-->>M: runtime-stream.event
        M-->>R: 订阅通道
    end
    alt 用户取消
        R->>M: runtime:unsubscribe
        M->>M: 立即释放本地流表
        M->>H: 中止信号
        H->>D: 信号触发清理
    end
```

子进程侧有两个细节值得抄：**每订阅串行**和**保持调用直到取消**。`src/main/backend/backend-runtime-host.ts` 里用一条 `eventTail` 承诺链把事件排队：

```ts
let eventTail: Promise<void> = Promise.resolve()
await dispatcher.dispatchStreamingObjects(
  { id: rpc.subscriptionId, authToken: 'desktop-ipc', method: rpc.method, params: rpc.params },
  (response: RuntimeRpcResponse<unknown>) => {
    if (!response.ok) emittedError = true
    eventTail = eventTail.then(async () => {
      if (signal.aborted) return
      try {
        // 串行回传：一次订阅最多占用 1 份 stream 信用，突发不会打爆端口
        await control.call(
          BACKEND_RUNTIME_STREAM_EVENT_METHOD,
          { connectionId: rpc.connectionId, subscriptionId: rpc.subscriptionId, response },
          signal
        )
      } catch {}
    })
  },
  dispatchOptions(rpc.connectionId, signal)
)
if (emittedError) { await eventTail; return null }
// 把这次控制调用一直挂着，安装监听的处理器才能感知断开
if (!signal.aborted) {
  await new Promise<void>((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true })
  )
}
```

「串行」解决的是背压：如果每个 `emit` 都直接发一次控制调用，一个高频输出会瞬间吃掉多份信用，把同一个端口上的 secrets 读、终端调用挤到超限。「挂住」解决的是生命周期：调度器返回不代表流结束，只有中止信号才代表消费者不再需要。

### 链路四：退出与释放

要回答的问题是：用户关窗之后，谁先停、谁等谁、等不到怎么办。

```mermaid
flowchart TD
    accTitle: 退出释放顺序

    A([will-quit]):::entry --> B[置退出标志并封边]:::core
    B --> C[停渲染订阅与转发]:::core
    C --> D[通知后端停机]:::async
    D --> E{宽限内退出}:::warn
    E -->|是| F([进程结束]):::ok
    E -->|否| G[强杀并轮询确认]:::danger --> F
```

子进程内部则用「逆序清理」保证依赖顺序：先注册的清理最后跑。`src/main/backend/service-composition.ts` 的 `BackendServiceLifetime.stop` 只有十几行，但定下了整条规则：

```ts
stop(): Promise<void> {
  this.stopping ??= Promise.resolve().then(async () => {
    const errors: unknown[] = []
    for (const cleanup of this.cleanups.splice(0).toReversed()) {
      try {
        await cleanup({ failed: errors.length > 0 })
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'backend_service_cleanup_failed')
    this.release()
  })
  return this.stopping
}
```

两个不变量：**清理全部尝试完再汇总错误**（不因为一个清理失败就跳过剩下的），**实例锁最后释放**（`release` 在循环之后）。第二条尤其关键——锁一旦先放，新实例可能在旧实例还在写数据库时就启动。

### 链路五：生命周期状态机

要回答的问题是：连接状态在哪些值之间迁移，每次迁移的触发条件和可观察结果是什么。

```mermaid
stateDiagram-v2
    accTitle: 后端连接生命周期

    [*] --> stopped
    stopped --> starting: 按需启动
    starting --> ready: 收到就绪
    starting --> unavailable: 启动超时
    ready --> reconnecting: 子进程退出
    reconnecting --> ready: 重启成功
    reconnecting --> unavailable: 超出预算
    unavailable --> starting: 显式重试
    ready --> stopped: 空闲回收
    reconnecting --> stopped: 主动停机
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `stopped` | 未启动、空闲回收、主动停机 | 无子进程，无 `incarnation` | 下次调用按需启动 |
| `starting` | 首次按需启动或显式重试 | 30 秒启动窗口；runtime 角色每收到一次进度就重置 | 等待，或看启动阶段日志 |
| `ready` | 收到 `ready` 且能力匹配 | 广播 `connected: true` 与实例代号 | 正常调用 |
| `reconnecting` | 子进程意外退出且仍有消费者 | 指数退避，250ms 起，逐次翻倍 | 等待自动恢复 |
| `unavailable` | 5 分钟内失败达 3 次，或启动超时 | 广播 `unavailable`，不再自动重启 | 显式重试，会清空失败窗口 |

`src/main/backend-desktop/backend-supervisor.ts` 的 `handleChildExit` 一次性算出目标状态，避免多处 `if` 各改一半：

```ts
private handleChildExit(candidate: UtilityProcess): void {
  if (this.child !== candidate) return
  this.control?.close()
  this.clearChildState()
  if (this.desiredRunning) this.failures.record('backend')
  const unavailable =
    this.desiredRunning &&
    this.failures.recent('backend').length >= (this.options?.maxRestartsInWindow ?? 3)
  const willRestart =
    this.desiredRunning && !unavailable && (this.role === 'runtime' || this.documents.size > 0)
  const phase = !this.desiredRunning
    ? 'stopped'
    : unavailable
      ? 'unavailable'
      : willRestart
        ? 'reconnecting'
        : 'stopped'
  this.connectionTracker.update({ connected: false, unavailable, phase, incarnation: null }, true)
  this.scheduleRestart()
}
```

注意 `willRestart` 里的角色差异：runtime 角色即使没有文档也会重启（它承载整个运行时），usage 角色没有文档就不重启（下一次请求会重新拉起）。同一套状态机，两种重启策略，靠一个布尔表达式表达。

## 关键机制与设计取舍

### 机制：信用式端口流控

要读懂的问题是：为什么响应回来之后信用不立刻归还，非要等一个 `ack`。

```mermaid
flowchart TD
    accTitle: 一次端口调用的信用流转

    A([发起调用]):::entry --> B{通道有信用}:::core
    B -->|无| X[拒绝并提示]:::danger
    B -->|有| C[扣信用并发送]:::core
    C --> D[收到响应]:::async
    D --> E[回 ack 释放信用]:::ok
    C --> F{中途取消}:::warn
    F -->|是| G[发取消保留信用]:::warn --> D
```

`src/shared/backend/backend-port-rpc.ts` 维护两张预算表：`pendingBudget` 管「我发出去还没回的」，`admittedBudget` 管「别人发给我还没回的」。关键分支在 `receive` 的 `ack` 处理：

```ts
const ack = readRpcControlField(message, 'ack')
if (ack !== null) {
  const entry = this.admitted.get(ack)
  if (entry?.state !== true) { this.close(); return }
  this.admitted.delete(ack)
  this.admittedBudget.release(entry.bucket)   // 只有收到 ack 才归还
  this.stallWatch.reset(this.isInFlight)
  return
}
```

而调用方在收到响应时会立刻回一个 `ack`：

```ts
this.pending.delete(reply.id)
this.pendingBudget.release(call.bucket)
call.release?.()
this.stallWatch.reset(this.isInFlight)
this.port.postMessage({ ack: reply.id })
```

这笔「额外一次消息」换到的是原生端口队列不会堆积：只要对端还没确认消费，信用就仍被占着，发送方就无法继续灌。取消路径同样刻意不提前归还——`abort` 只发 `{ cancel: id }`，注释写明「信用保持到对端回复并确认」，否则取消会成为绕开限流的后门。

| 取舍 | 结论 | 适用条件与代价 |
| --- | --- | --- |
| 用 ack 延长信用占用 | 慢消费者不会把原生端口队列灌满 | 多一次消息往返；发送端必须能容忍响应迟到 |
| 按通道分桶 | 高频流不会饿死 secrets 读与终端调用 | 需要提前知道通道名；额度静态，突发会早失败 |
| 取消不立即归还 | 取消不能绕过限流 | 对端失联时要靠 stall 探测收尾，不能只等 ack |

### 机制：incarnation 作为所有权凭据

要读懂的问题是：子进程重启后，旧端口、旧订阅、旧响应凭什么不可能「复活」。

```mermaid
flowchart TD
    accTitle: 实例代号校验的两道入口

    A([端口或响应到达]):::entry --> B{实例代号匹配}:::core
    B -->|不匹配| D[关闭端口]:::danger --> E([等待监督器重连]):::warn
    B -->|匹配| F{文档仍是当前}:::core
    F -->|否| D
    F -->|是| G([继续服务]):::ok
```

两处校验，一处防「旧响应进新端口」，一处防「旧端口进新实例」：

```ts
// 调用方：响应里的 runtimeId 必须等于建连时固定的那个
if (this.peerIncarnation !== undefined && reply._meta?.runtimeId !== this.peerIncarnation) {
  this.close()
  return
}
```

```ts
// 接收方：准入里的 incarnation 必须等于本进程的 incarnation
admit(message: unknown, port: BackendPort): boolean {
  const admission = BackendDocumentAdmissionSchema.safeParse(message)
  if (!admission.success || admission.data.incarnation !== this.incarnation) {
    port.close()
    return false
  }
  // ...
}
```

设计代价很直接：`close()` 是「整条端口作废」，不是「这一个请求失败」。选这个粒度是因为端口本来就和一个文档、一个实例绑定，一旦代号不匹配，说明两端对「现在是谁在服务」的认知已经分裂，继续复用只会产生更难查的错配。适用条件是**每个实例有稳定唯一标识**；如果实例代号会重复使用（比如自增 pid），这套机制就失效。

### 机制：双平面权限收敛

要读懂的问题是：既然已经有一条控制端口，为什么还要为用量单开一条每文档端口。

```mermaid
flowchart TD
    accTitle: 两条数据面的分流

    A([渲染进程调用]):::entry --> B{调用属于哪类}:::core
    B -->|运行时| C[主进程转发]:::core --> D[全量方法表]:::ok
    B -->|用量| E[文档端口]:::store --> F{提供者与动作合法}:::core
    F -->|是| G[仅用量方法]:::ok
    F -->|否| H[拒绝]:::danger
```

`src/main/backend/backend-document-peers.ts` 的白名单只认形如 `<provider>:<action>` 的方法名，且两个词都必须落在枚举里：

```ts
export function isBackendDocumentMethod(method: string): boolean {
  const [provider, action, ...rest] = method.split(':')
  return (
    rest.length === 0 &&
    UsageProviderSchema.safeParse(provider).success &&
    UsageActionSchema.safeParse(action).success
  )
}
```

而宿主侧的 `invokeDocument` 更彻底——它连文档绑定都不看：

```ts
async invokeDocument(_binding, method, params) {
  return invokeHostUsageAnalytics({ method, params })
}
```

这是源码事实，不是推断：**文档端口当前只承载用量分析，运行时能力全部走主进程转发**。收益是权限面被压到最小（一个被攻破的渲染帧最多能读用量），代价是双路径维护与能力分裂——用量类能力要在两处登记。这个取舍在「某个子系统调用频次高、权限面窄、且不希望它和主控制面抢信用」时成立；如果用量将来需要写操作或跨文档协调，这条窄通道就得重新设计。

## 实践建议与设计启示

### 接入与运行边界

要在本地跑起来，只需要记住三件事：Node 版本、开发实例隔离、以及核心归属开关。

```mermaid
flowchart TD
    accTitle: 本地运行边界

    subgraph Local[本机]
        A[主进程]:::core
        B[后端进程]:::async
    end
    C[远端 orcad]:::external
    D[手机与 CLI]:::external

    A -->|控制端口| B
    A <-->|配对| C
    C -->|远程连接| D
```

```bash
# 依赖与开发态；Node 24 面向服务器与 worker，兼容启动器仍以 Node 18 为目标
pnpm install
pnpm dev                 # 工作区内会分配独立的 profile、渲染端口与 CDP 端口

# 只跑受影响文件的测试，避免全量套件
pnpm test src/main/backend-desktop/backend-document-port-broker.test.ts --maxWorkers=2

# 可选：把核心运行时切到后端进程（源码读取 ORCA_DESKTOP_CORE_OWNER，默认 main）
ORCA_DESKTOP_CORE_OWNER=backend pnpm dev
```

最后一条是**按源码读取方式推导的用法**：`readDesktopCoreOwner` 读的就是这个环境变量，但仓库文档没有把它写成受支持的开发开关，构建脚本是否设置它「材料未说明」。切过去之后，主进程不再自持运行时，`runtime:call` 会经控制端口转发，这正是观察双进程行为最直接的方式。

### 选型：什么时候值得拆进程

```mermaid
flowchart TD
    accTitle: 是否拆出独立进程

    A([有一段重活]):::entry --> B{会崩溃或阻塞界面}:::core
    B -->|否| C[留在同进程模块]:::ok
    B -->|是| D{需要跨端复用}:::core
    D -->|否| E[用 utilityProcess]:::ok
    D -->|是| F[独立守护进程加远程通道]:::ok
```

判断顺序不能反：先问「不拆会不会伤到 UI」，再问「要不要跨端」。两个都否却硬拆，只会换来一次序列化和一堆生命周期问题；第二个为真时，`utilityProcess` 就不够了，因为手机和 CLI 根本不在这个 Electron 进程树里。

### 排障：从症状往回查

```mermaid
flowchart TD
    accTitle: 连接类问题排查路径

    A([界面显示未连接]):::entry --> B{子进程还在}:::core
    B -->|否| C[查启动失败与退出码]:::warn
    B -->|是| D{收到过就绪}:::core
    D -->|否| E[查启动阶段与超时]:::warn
    D -->|是| F{单次调用超时}:::core
    F -->|是| G[查停滞探测与通道信用]:::warn
    F -->|否| H([查文档端口准入]):::ok
```

对应的观察点都在源码里：启动失败看 `backend_process_exited` 面包屑的 `expected` 字段（`backend-supervisor-child.ts` 里记录，区分「主动停」与「意外崩」）；启动卡住看 `startup-progress` 的 `stage`（`bootstrap` / `service-lock` / `activate`）；单次调用超时看 30 秒停滞探测是否触发；端口拿不到则先确认当前页面是不是三个受信页面之一。

### 可迁移要点

| 要点 | 结论 | 适用条件与代价 |
| --- | --- | --- |
| 端口准入三要素 | 受信主帧 + 渲染端 nonce 回环 + 实例代号 | 需要能拿到 frame 身份；多标签页语义要自己想清楚 |
| 响应带实例代号 | 旧实例的迟到响应会被整条端口拒绝 | 每实例必须有稳定唯一 id；代价是重连而非重试 |
| 每订阅串行回传 | 一份信用撑住突发，不挤占其他通道 | 事件要能容忍排队；超高吞吐场景需另设专用通道 |
| 逆序清理 | 依赖关系不靠人工排序 | 注册顺序即销毁顺序，读代码时要顺着注册点看 |
| 开关式迁移 | 同一信封与调度器在两侧复用，切换只改装配 | 只适合有明确退出条件的迁移，否则会永久双轨 |

## 参考来源

### 相关高星 GitHub 仓库

- [microsoft/vscode](https://github.com/microsoft/vscode)：同样是 Electron 多进程架构，可对照它把扩展运行在独立 Extension Host 里的做法，理解 Orca 为什么也选择把重活移出主进程。
- [zed-industries/zed](https://github.com/zed-industries/zed)：非 Electron 的原生编辑器，用 Rust 自己实现渲染与协作协议，适合对照「不拆 Electron 进程树」时性能与复杂度的另一条路。
- [Eugeny/tabby](https://github.com/Eugeny/tabby)：Electron 终端类应用，可看它如何在主进程与渲染进程之间组织终端会话与插件，与 Orca 的 PTY 归属形成对照。
- [sst/opencode](https://github.com/sst/opencode)：把编码智能体做成客户端/服务端分离的运行时，适合对照 Orca 用 `orcad` 服务多端的同构思路。

### 相关深度文章与官方资料

- [Electron utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process)：说明 `utilityProcess.fork` 的能力边界与 `postMessage` 转移 `MessagePortMain` 的方式，是理解 Orca 子进程引导与端口转移的底座。
- [MessagePorts in Electron](https://www.electronjs.org/docs/latest/tutorial/message-ports)：解释端口如何在主进程、渲染进程之间转移，以及 `close` 事件语义，对应本文的文档端口准入与注销。
- [Electron Process Model](https://www.electronjs.org/docs/latest/tutorial/process-model)：主进程、渲染进程、预加载脚本与 utility process 的职责划分，是本文「系统全景」的框架依据。
- [VS Code Extension Host](https://code.visualstudio.com/api/advanced-topics/extension-host)：官方解释为何把扩展放进独立宿主进程以隔离启动性能与 UI 影响，可与 Orca 的监督器与崩溃退避策略对照阅读。
```

已跳过：未逐一读完 `src/main/runtime` 全部子系统（编排数据库、worktree 生命周期、Agent 会话录制），也未运行仓库代码验证重建结论；文中的行为判断均以所列源码路径与官方文档为准。风险：仓库处于快速迭代（写作时 `1.4.214`），行号会漂移，引用请以符号名为准。
