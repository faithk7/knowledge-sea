---
slug: t3code-durable-orchestration-guide
title: T3 Code 源码导读：把编码 Agent 变成可恢复的本地编排系统
summary: 沿着一条消息从客户端到 Provider 再到 checkpoint 的真实链路，拆解 T3 Code 的命令回执、单事务 Outbox、事件写入围栏、连接恢复与桌面进程边界。
topics:
- open-source
- agent-orchestration
tags:
- architecture
- runtime
- typescript
- orchestration
- state-machine
language: zh
status: published
access: free
published_at: 2026-12-25T04:25:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/pingdotgg/t3code
  references:
  - https://deepwiki.com/pingdotgg/t3code
  generated_at: 2026-12-25T05:06:11.566Z
---

## 核心结论

T3 Code 的定位不是“在浏览器里包一层模型调用”，而是一个**本地控制面**：环境服务持有工作区、Provider 进程和 SQLite 状态，Web、桌面与移动端只是受认证的控制器。==执行权始终留在拥有工作区的环境服务。==

- **命令先落事务，副作用后执行。** Orchestrator 串行决定事件，EventSink 把事件、投影、命令回执和待执行副作用放进同一个事务；EffectWorker 在提交后调用 Provider、Git 或清理服务。
- **回执解决“重复调用”，围栏解决“旧者晚到”。** 同一个 `commandId` 只会产生一个成功回执；Provider 事件写入时还要核对当前 attempt 与线程归属，避免旧进程覆盖新状态。
- **完成是分阶段的。** Provider turn 结束与 checkpoint 结算不是同一个里程碑；客户端看到 `run.completed` 时，工作区快照可能还在 Outbox 里排队。
- **连接恢复与写操作重试是两件事。** 客户端连接监督器独占传输重试，重连后恢复订阅与游标，但不会自动重放 mutation。

::principle[把可恢复意图放进事务，把不可控的外部等待留在事务之外]

## 背景

```mermaid
classDiagram
  accTitle: T3 Code 的组件关系
  class N0["T3 Code 控制面"]
  class N1["Agent"]
  class N2["用户机器或服务器"]
  class N3["桌面"]
  class N4["Web"]
  class N5["移动端"]
  class N6["thread"]
  N0 ..> N1 : 支持 Claude Code 等
  N1 ..> N2 : 运行于
  N3 ..> N6 : 共享同一批
  N4 ..> N6 : 共享同一批
  N5 ..> N6 : 共享同一批
```

T3 Code 是一个开源编码 Agent 控制面，支持 Claude Code、Codex、OpenCode、Grok Build、Antigravity、Kiro、Pi、Muse Code、fx、GitHub Copilot 以及任意 ACP Agent；Agent 运行在用户自己的机器或服务器上，桌面、Web 和移动端共享同一批 thread。

文章只围绕与“可靠执行”直接相关的核心路径展开，不逐个罗列 UI 功能。相关目录与职责可以先按下面这张映射理解：

```text
apps/web、apps/desktop、apps/mobile   控制端与桌面宿主
packages/client-runtime               连接、会话、订阅与本地缓存
packages/contracts                    跨端 wire 契约与 schema
apps/server                           环境服务
  ├─ orchestration-v2                 命令、事件、投影、Outbox、Provider 运行时
  ├─ persistence                      SQLite、迁移与事件存储
  └─ auth、project、git、mcp 等领域服务
packages/provider-core                适配器契约与宿主抽象
packages/provider-*                  各 Provider 的协议实现
```

本文贯穿一个用例：**用户在桌面端给一个已经存在的 thread 追加一条消息，希望看到流式输出、turn 完成，并最终得到可回滚的 checkpoint**。客户端不能直接打开工作区文件，也不能把自己的 Provider 凭据交给远端；它只能把一条命令送到拥有该 thread 的环境服务。

## 系统全景

先看进程和职责边界，再看服务端内部如何把一次命令拆成同步提交与异步副作用。

```mermaid
flowchart TD
  accTitle: 客户端与环境服务的进程边界
  subgraph Desk[桌面应用]
    subgraph Renderer[渲染进程]
      UI[React 界面]:::entry
      CR[连接运行时]:::core
    end
    DM[Electron 主进程]:::core
  end
  subgraph Server[环境服务进程]
    WS[传输与启动门]:::core
    OR[编排与领域服务]:::core
    DB[(SQLite 与工作区)]:::store
  end
  C[Contracts 契约]:::core
  UI --> CR
  CR --> WS
  DM -->|拉起| WS
  C -.-> CR
  C -.-> WS
  WS --> OR
  OR --> DB
```

读图重点：渲染进程里的 `连接运行时` 与主进程里的 `Electron 主进程` 是两个不同角色；桌面主进程负责拉起环境服务，真正的工作区和数据库归环境服务。共享的 `Contracts` 只是类型与协议边界，不是可执行状态的拥有者。把 UI 或客户端缓存当成权威状态，会让离线窗口覆盖新数据。

服务端内部则分成两条时间上解耦的路径：命令沿 `Orchestrator → EventSink → SQLite` 同步提交；副作用沿 `EventSink 通知 → EffectWorker → Provider / 工作区` 异步展开。

```mermaid
flowchart TD
  accTitle: 服务端职责与副作用路径
  subgraph Server[环境服务进程]
    WS[传输与启动门]:::core
    OR[Orchestrator]:::core
    ES[EventSink]:::core
    WK[EffectWorker]:::async
    PA[Provider 适配器]:::core
    DB[(SQLite 事件与投影)]:::store
    WG[工作区与 Git]:::core
  end
  P[Provider CLI]:::external
  WS --> OR
  OR --> ES
  ES --> DB
  ES -->|通知| WK
  WK --> PA
  PA --> P
  WK --> WG
```

读图时注意：`Orchestrator` 只做命令决策，不执行外部 I/O；`EventSink` 才拥有事务写入权；`Provider 适配器` 在服务进程内运行，`Provider CLI` 是外部进程。Provider 的能力读取会回到 `Orchestrator`，但真正的 `startTurn`、`steerTurn`、`rollbackThread` 都在提交后的 worker 路径上发生。

| 子系统 | 组件 | 调用方与入口 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 客户端接入 | 客户端连接运行时 | Web、桌面渲染器、移动端 UI | 环境、会话与游标 → RPC 会话、thread 流与缓存 | 客户端缓存与订阅作用域 | `packages/client-runtime/src/connection/supervisor.ts`、`rpc/client.ts`、`state/environmentThreads.ts` |
| 客户端接入 | 契约、传输与启动门 | 客户端 RPC、HTTP 入口 | wire 请求 → 类型化解码、授权、启动排队与流式响应 | 进程内 command gate | `packages/contracts/src/orchestrationV2.ts`、`apps/server/src/ws.ts`、`serverRuntimeStartup.ts` |
| 服务端编排 | Orchestrator | WS handler、后台反应器、worker 回写 | `DispatchCommand` → 领域事件、待执行 effects、回执 | 只读投影，不拥有写事务 | `apps/server/src/orchestration-v2/Orchestrator.ts` |
| 服务端编排 | EventSink 与持久化 | Orchestrator、ProviderEventIngestor | 事件与 effects → 存储事件、投影、命令回执、Outbox 行 | SQLite 事务内的权威状态 | `EventSink.ts`、`persistence/Migrations/055_OrchestrationV2.ts` |
| 服务端编排 | EffectWorker 与 Outbox | 启动器、EventSink 通知 | 待执行 effect → Provider、checkpoint、清理结果 | `orchestration_v2_effect_outbox` 行与租约 | `EffectOutbox.ts`、`EffectWorker.ts` |
| Provider 边界 | 适配器与事件入口 | worker、RunExecutionService | turn 请求 → 原生 prompt；原生事件 → 领域事件 | Provider 原生会话与不可变事件 | `packages/provider-core/src/server/ProviderAdapter.ts`、`ProviderEventIngestor.ts` |
| 桌面宿主 | Desktop 主进程与后端管理 | 用户启动桌面应用 | 设置与 bootstrap → 本地服务子进程、窗口 | Electron 主进程生命周期 | `apps/desktop/src/app/DesktopApp.ts`、`backend/DesktopBackendManager.ts` |

边界按**谁有权写状态**划分：环境服务拥有工作区、SQLite 与 Provider 进程，客户端只有可重建缓存。合并编排与副作用会拉长事务；合并传输与领域服务会让 WS、MCP、CLI 各自实现重试与幂等。

::warning[客户端缓存可以离线可读，但不能证明环境在线，也不能覆盖重连后的新数据]

## 核心组件逐一拆解

下面按“客户端接入与 Wire 契约、服务端编排、Provider 边界、桌面宿主”四个子系统拆解。每个组件先回答一个具体行为问题，再给可迁移的契约；源码路径均相对仓库根目录。以下源码片段均为节选；代码中的中文注释为讲解补充，非上游原文，简化示意会另行标注。

### 类型与依赖：Service 标签把边界写进类型

读图目标：看清哪些依赖由 Effect 的服务类型强制，哪些约束只能留给运行时。

```mermaid
classDiagram
  accTitle: 编排与 Provider 边界的服务依赖
  class OrchestratorV2 {
    <<service>>
    +dispatch(command)
  }
  class EventSinkV2 {
    <<service>>
    +commitCommand(input)
    +writeIfRunCurrent(input)
  }
  class CommandReceiptStoreV2 {
    <<service>>
    +insertIfAbsent(receipt)
  }
  class EffectOutboxV2 {
    <<service>>
    +enqueue(effects)
    +claimNext(options)
  }
  class OrchestrationEffectWorkerV2 {
    <<service>>
    +runOnce()
  }
  class ProviderAdapter {
    <<service>>
    +getCapabilities()
    +startTurn(input)
    +rollbackThread(input)
  }
  class ProviderEventIngestorV2 {
    <<service>>
    +normalize(input)
    +ingestNormalized(input)
  }
  class SqlClient {
    <<service>>
    +withTransaction(effect)
  }
  OrchestratorV2 ..> CommandReceiptStoreV2
  OrchestratorV2 ..> EventSinkV2
  OrchestratorV2 ..> ProviderAdapter
  EventSinkV2 ..> CommandReceiptStoreV2
  EventSinkV2 ..> EffectOutboxV2
  EventSinkV2 ..> SqlClient
  ProviderEventIngestorV2 ..> EventSinkV2
  OrchestrationEffectWorkerV2 ..> EffectOutboxV2
```

这些不是面向对象意义上的实现继承，而是 Effect 的 `Context.Service` 标签。`OrchestratorV2.dispatch` 需要回执存储、EventSink 与 Provider 能力；把这些依赖放进函数的环境类型后，缺少服务实现时在类型检查阶段就会失败，而不是到运行时才找不到单例。

但类型只能保证“依赖被提供”，不能保证“当前 attempt 仍是所有者”。例如 `writeIfRunCurrent` 的调用方可以选择传入任意 `runId`，真正的拒绝发生在事务内的 SQL 条件检查里。下文的写入围栏就是这类**类型之外的运行时契约**。

```ts
// apps/server/src/orchestration-v2/ProviderEventIngestor.ts
// 节选并简化：省略写入条件字段，保留两个核心能力。
export interface ProviderEventIngestorV2Shape {
  readonly normalize: (input: ProviderEventIngestInput) =>
    Effect.Effect<ReadonlyArray<OrchestrationV2DomainEvent>, ProviderEventIngestorV2Error>;
  readonly ingestNormalized: (input: ProviderEventIngestInput) =>
    Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, ProviderEventIngestorV2Error>;
}

export class ProviderEventIngestorV2 extends Context.Service<
  ProviderEventIngestorV2,
  ProviderEventIngestorV2Shape
>()("t3/orchestration-v2/ProviderEventIngestor/ProviderEventIngestorV2") {}
```

### 子系统：客户端接入与 Wire 契约

这一子系统要解决的是“客户端如何发现环境、保持连接并把命令送进去”，而不是“客户端如何执行 Agent”。两者的状态归属不同，因此重试策略也必须不同。

#### 组件：客户端连接运行时

用户切回前台、网络从 Wi-Fi 切到蜂窝网络，或者一个请求长时间没有响应时，客户端必须先判断旧会话是否还活着，而不是立刻新建 socket。否则多个页面和后台任务会各自重连，形成重试风暴。

读图目标：连接异常时，谁有权把旧会话替换成新会话。

```mermaid
flowchart TD
  accTitle: 连接失败时由谁决定替换会话
  A([唤醒或请求无响应]):::entry --> B[探测现有会话]:::core
  B --> C{探测成功}:::core
  C -->|是| D[保留现有订阅]:::ok
  C -->|否| E{可以重试}:::core
  E -->|是| G[新建替换会话]:::async
  E -->|否| F([等待显式唤醒]):::warn
  G --> H[重新绑定持久订阅]:::ok
```

`packages/client-runtime/src/connection/supervisor.ts` 是唯一的传输重试所有者。端点解析和建立 RPC 会话都只做一次尝试；瞬态失败才进入带抖动和上限的指数退避，认证失败或离线状态则等待显式唤醒。唤醒、网络变化、显式重试和“请求发出后 socket 沉默”都会先走探测，只有探测失败才替换 socket。

```mermaid
sequenceDiagram
  accTitle: 会话替换与重连如何处理
  participant N0 as "rpc/client.ts"
  participant N1 as "Stream.switchMap"
  participant N2 as "supervisor 会话引用"
  participant N3 as "旧 stream"
  participant N4 as "新会话"
  participant N5 as "客户端 thread 状态"
  participant N6 as "服务端"
  N0 ->> N1 : 使用
  N1 ->> N2 : 跟随会话引用
  N1 ->> N3 : 取消旧 stream
  N1 ->> N4 : 重读输入并开流
  N5 ->> N6 : 重连发送成对字段
  N6 ->> N5 : 决定回放或快照
```

会话替换不等于数据替换。`rpc/client.ts` 的 `subscribeDynamicMapped` 用 `Stream.switchMap` 跟随 supervisor 的会话引用：旧 stream 被取消，新会话重新读取输入并开流。客户端的 thread 状态则把 `sequence` 与 `eventLogId` 成对保存；重连时二者一起发送，服务端据此决定增量回放还是下发快照。

```ts
// packages/client-runtime/src/rpc/client.ts 中的 subscribeDynamicMapped
// 节选并简化错误恢复分支：会话变化时切到新订阅。
return sessions.pipe(
  Stream.switchMap(
    Option.match({
      onNone: () => Stream.empty,
      onSome: (session) => {
        // 会话对象更换后，旧 stream 被取消；这里重新读取输入并开流。
        const method =
          tag === WS_METHODS.subscribeServerConfig
            ? session.subscribeServerConfig
            : session.client[tag];
        return Stream.unwrap(
          Effect.gen(function* () {
            const input = yield* makeInput(session);
            return mapStream(session, input, Stream.suspend(() => method(input)));
          }),
        );
      },
    }),
  ),
);
```

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 每个环境只有一个 supervisor 负责传输重试；探活成功保留 socket 和订阅；缓存与 `(sequence, eventLogId)` 一起提交。 |
| 防住的故障 | 多个组件各自重连造成重试风暴；旧会话的流继续写入；取消时把未应用的游标写进缓存。 |
| 适用条件 | 存在前后台切换、网络切换、多路由或多端连接。 |
| 代价与更简替代 | 需要维护探活、替换与恢复状态机；单端点且常驻前台时，一个简单重连循环就足够。 |
| 最小契约 | `probe` 返回健康与否；会话替换后 `switchMap` 重新订阅；游标必须成对持久化。 |
| 边界测试 | 延迟旧会话事件并取消订阅，断言旧作用域不能覆盖新缓存，且游标没有越过已应用数据。 |

#### 组件：契约、传输与启动门

服务端启动要迁移数据库、恢复 Provider 会话、恢复委派任务并启动 worker。客户端在这期间仍可能发来 `launchThread`；如果 handler 直接进入业务逻辑，命令会在半恢复状态上执行。

读图目标：启动阶段的哪些工作必须先完成，才允许命令进入。

```mermaid
flowchart TD
  accTitle: 启动阶段何时允许接收命令
  A([启动]):::entry --> B[导入旧 shell]:::core
  B --> C[恢复会话]:::core
  C --> D[恢复委派任务]:::core
  D --> E[启动 Worker]:::async
  E --> F{启动是否成功}:::core
  F -->|是| G([welcome 后开闸]):::ok
  F -->|否| H([失败并拒绝命令]):::danger
```

`apps/server/src/serverRuntimeStartup.ts` 的 `runOrderedV2StartupPhases` 先导入 legacy shell，再恢复 Provider runtime 与委派任务，然后启动 `EffectWorker.runDaemon` 和 awareness relay，最后才等待 HTTP listener。HTTP 已监听仍不等于可以接收命令：服务端先发布 welcome，执行 activation，再调用 `commandGate.signalCommandReady`，之后才发布 ready 事件。

```mermaid
flowchart TD
  accTitle: 启动门如何处理启动失败
  N0["makeCommandGate"]
  N1["启动期间命令"]
  N2["队列"]
  N3["commandReady"]
  N4["启动阶段"]
  N5["finalizer"]
  N6["failCommandReady"]
  N7["等待中的命令"]
  N1 -->|"到达"| N0
  N0 -->|"入队"| N2
  N0 -->|"等待同一个 Deferred"| N3
  N3 -->|"等待启动结果"| N4
  N4 -->|"抛错时执行"| N5
  N5 -->|"调用"| N6
  N6 -->|"以启动错误结束"| N7
```

`makeCommandGate` 让启动期间到达的命令进入队列，并等待同一个 `commandReady` Deferred。若启动阶段抛错，finalizer 会调用 `failCommandReady`，所有等待中的命令以启动错误结束，而不是无限期挂起。`ws.ts` 的 RPC handler 负责解码请求并调用领域服务；业务状态机与重试留在领域层。

```ts
// apps/server/src/serverRuntimeStartup.ts 中的命令闸门
const enqueueCommand = Effect.fn("serverRuntimeStartup.enqueueCommand")(function* (effect) {
  const readinessState = yield* Ref.get(commandReadinessState);
  if (readinessState === "ready") {
    return yield* effect;
  }
  if (readinessState !== "pending") {
    // 启动已经失败时，直接返回同一个启动错误，避免调用方永久等待。
    return yield* readinessState;
  }

  const result = yield* Deferred.make<A, E | ServerRuntimeStartupError>();
  yield* Queue.offer(commandQueue, {
    run: Deferred.await(commandReady).pipe(
      // 命令必须等 ready 后才执行；失败时 Deferred 会把错误传给调用方。
      Effect.flatMap(() => effect),
      Effect.exit,
      Effect.flatMap((exit) => settleQueuedCommand(result, exit)),
    ),
  });
  return yield* Deferred.await(result);
});
```

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 启动恢复完成前命令只排队不执行；失败时所有等待中的命令收到启动错误；wire 帧受 schema 约束。 |
| 防住的故障 | 半恢复状态下执行命令；启动失败后请求永久挂起；协议版本不兼容却继续通信。 |
| 适用条件 | 服务端启动要迁移数据库、恢复 Provider 会话或启动后台 worker。 |
| 代价与更简替代 | 多一个队列与失败传播；单进程一次性初始化且没有并发连接时，直接阻塞到 ready 即可。 |
| 最小契约 | `enqueueCommand` 在 `ready` 前挂起；`failCommandReady` 使等待者失败；协议不兼容返回明确错误。 |
| 边界测试 | 延迟 recovery 阶段后提交命令，断言命令未执行；让 recovery 失败，断言等待中的调用以启动错误结束。 |

**设计与实践：子系统**

| 维度 | 内容 |
| --- | --- |
| 分工与共同保证 | 连接运行时独占重试与缓存；契约和传输门保证请求在正确的时间、以正确的类型进入；共同保证客户端不持有权威状态、服务端不被半初始化请求污染。 |
| 设计理念 | 客户端是控制器，服务端是状态所有者；重试与恢复责任不能分散。 |
| 适用条件 | 多端、前后台切换、远端连接和服务端需要恢复。 |
| 代价与更简替代 | 多一层状态机与启动门；单机单窗口工具可以省掉多环境注册和重连状态机。 |
| 最小契约 | 连接会话可替换、订阅可重绑；命令 decode 与授权先于领域调用；启动门提供 ready 与 failed 两种结果。 |
| 边界测试 | 断开 socket 后重连，断言 thread 订阅按游标续接，且客户端不会自动重放上一次 mutation。 |

### 子系统：服务端编排

这是 T3 Code 最核心的部分：它不把“用户点了发送”直接翻译成一次 Provider 调用，而是把命令、事件、投影、回执和副作用拆成可恢复的阶段。Orchestrator 做决策，EventSink 做原子提交，EffectWorker 做提交后的执行。

#### 组件：Orchestrator

同一条消息可能因为网络超时被客户端重试，也可能被 worker、定时任务或另一个入口重复投递。Orchestrator 的第一职责不是“执行”，而是判断这条命令是否已经处理过、在哪个 thread 上串行处理、会产生哪些事件和副作用。

读图目标：一个命令在 Orchestrator 内如何从“收到”走到“接受”或“拒绝”。

```mermaid
flowchart TD
  accTitle: 一个命令如何在 Orchestrator 内被接受或拒绝
  A([Dispatch 命令]):::entry --> B{已有回执}:::core
  B -->|是| C([重放旧结果]):::ok
  B -->|否| D[串行规划事件]:::core
  D --> E{规划成功}:::core
  E -->|否| F([写拒绝回执]):::danger
  E -->|是| G[调用 EventSink]:::core
  G --> H([返回 ACK]):::ok
```

`OrchestratorV2.dispatch` 先调用 `commandReceipts.getByCommandId`；如果存在回执，直接返回原来的 `sequence` 与 `storedEvents`，并标记 `replayed`。没有回执时，它按 thread 取锁并运行 `dispatchOnce`，由领域规则产出 `events` 与 `effects`。这一步只读取投影和 Provider 声明能力，不执行外部 I/O。

规划失败时，大多数错误会被写成 rejected 回执，避免重试反复触发同一错误；但模式上限、运行策略上限、被开放问题阻塞等“用户可以通过修改状态解决”的错误不会落拒绝回执。命令 ID 可跨 thread 复用，提交后还要核对回执所属 thread。

```ts
// apps/server/src/orchestration-v2/Orchestrator.ts 中的 dispatchCommandWithReceipt
// 节选：省略逐命令规划与错误映射，保留幂等入口和提交边界。
const existingReceipt = yield* commandReceipts.getByCommandId(command.commandId).pipe(
  Effect.mapError(
    (cause) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause,
      }),
  ),
);
if (Option.isSome(existingReceipt)) {
  return yield* replayCommandReceipt(command, existingReceipt.value);
}

// 规划阶段只读取投影和声明能力；外部调用留给 commit 后的 effect。
const plan = yield* dispatchOnce(command, cascadeIds, pendingRestartStop);
const committed = yield* eventSink.commitCommand({
  commandId: command.commandId,
  threadId: commandThreadId(command),
  commandType: command.type,
  acceptedAt: plan.events.at(-1)?.occurredAt ?? (yield* DateTime.now),
  events: plan.events,
  effects: plan.effects,
});
```

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 先查回执再规划；同一 thread 的决策串行；规划只返回 events 与 effects；回执状态是 accepted 或 rejected。 |
| 防住的故障 | 重试产生重复副作用；并发命令基于旧投影覆盖；在决策阶段调用外部 I/O 拖住锁。 |
| 适用条件 | 命令可能跨重连重试，或同一 thread 会被多个入口并发修改。 |
| 代价与更简替代 | 需要持久化回执、线程锁与错误分类；单进程、无重试、单写者时，一个内存队列即可。 |
| 最小契约 | `commandId` 全局唯一；重复 ID 返回旧结果；规划基于当前投影；拒绝也要留下可重放的回执。 |
| 边界测试 | 同一 `commandId` 并发提交到两个 thread，只允许一个事务成功，另一个得到 `OrchestratorCommandIdConflictError`；胜者投影只变更一次。 |

#### 组件：EventSink 与持久化

命令被 Orchestrator 规划出来后，还只是一组内存中的事件和副作用意图。EventSink 要把它们变成一个可恢复的事实：要么事件、投影、回执和 Outbox 一起存在，要么都不存在。

读图目标：一次命令提交在事务内完成哪些写入，通知发生在什么时候。

```mermaid
flowchart TD
  accTitle: 一次命令提交在事务内完成哪些写入
  A([提交批次]):::entry --> B[开始事务]:::core
  B --> C{回执已存在}:::core
  C -->|是| D[读取旧结果]:::warn
  C -->|否| E[追加事件与投影]:::core
  E --> F[(写 Outbox 行)]:::store
  F --> G[提交事务]:::store
  G --> H[事务后通知订阅者]:::async
```

`EventSinkV2.commitCommand` 用 `sql.withTransaction` 包住回执抢占、事件追加、投影应用、取消未结算 effect、Outbox 入队和 accepted 回执 upsert。事务内的 `insertIfAbsent` 是并发重试的胜负手：唯一主键只允许一个事务继续；失败者读取已有回执并返回，不重复应用事件。

```mermaid
sequenceDiagram
  accTitle: 提交后如何有序发布
  participant N0 as "commitThenPublish"
  participant N1 as "事务"
  participant N2 as "Outbox"
  participant N3 as "publishLane"
  participant N4 as "订阅者"
  N0 ->> N1 : 完成事务与提交
  N0 ->> N2 : publish 回调通知
  N2 ->> N3 : 提交已提交事件
  N3 ->> N4 : 串行广播
```

提交后并不会立刻向订阅者广播。`commitThenPublish` 先完成事务与提交，再由 `publish` 回调通知 Outbox 并发布已提交事件；发布本身由单许可 `publishLane` 串行化，避免先提交的后一个批次先被看到。事件日志只保留有界回放窗口，因此投影是当前读取来源，不能假设可以从头重放全量历史。

```ts
// apps/server/src/orchestration-v2/EventSink.ts 中的 publishInOrder
// 节选：保留提交后发布与单许可串行化，省略 span 注释。
const publishLane = yield* Semaphore.make(1);
const publishInOrder = <A, E, R>(
  commit: (
    takeLane: Effect.Effect<void>,
    restore: typeof Effect.interruptible,
  ) => Effect.Effect<A, E, R>,
  publish: (committed: A) => Effect.Effect<void>,
) =>
  Effect.uninterruptibleMask((restore) => {
    let holdsLane = false;
    const takeLane = publishLane.take(1).pipe(
      Effect.andThen(
        Effect.sync(() => {
          holdsLane = true;
        }),
      ),
      Effect.uninterruptible,
    );
    // 取消可以回滚事务；一旦提交，必须先让订阅者收到事件，写者才能退出。
    return commit(takeLane, restore).pipe(
      Effect.tap(publish),
      Effect.ensuring(
        Effect.suspend(() => (holdsLane ? publishLane.release(1) : Effect.void)),
      ),
    );
  });
```

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | `commandId` 唯一主键；事件、投影、回执、Outbox 同事务；事务提交后才发布事件；条件写在同一事务里复核所有权。 |
| 防住的故障 | 事件写了但副作用没入队；副作用执行了但事件没提交；订阅者先收到后回滚的事件；重复命令产生两份投影。 |
| 适用条件 | 有外部副作用，且需要崩溃恢复、重放或跨入口一致。 |
| 代价与更简替代 | 多张表与 Outbox 维护成本；不需要恢复时，直接调用 Provider 并在内存中更新状态更简单。 |
| 最小契约 | 唯一 `command_id`；同一 DB 事务；按 `sequence` 发布；回执保存结果序列号；投影与事件同事务。 |
| 边界测试 | 在事务提交前中断进程，重启后断言事件与 Outbox 要么都存在要么都不存在；重放同一 `commandId` 返回原 `storedEvents`。 |

#### 组件：EffectWorker 与 Outbox

Provider 调用可能持续数分钟，Stop 和清理却必须尽快得到响应；如果所有副作用都在一个 FIFO 队列里，一个挂起的 turn 会堵住整个系统。Outbox 因此不只负责“之后再做”，还负责“按类型分道，但同一 thread 保持顺序”。

读图目标：分道执行如何在并行与线程内顺序之间取舍。

```mermaid
flowchart TD
  accTitle: 分道 Worker 如何同时保证并行与线程顺序
  A([提交后唤醒]):::entry --> B{前序未结算}:::core
  B -->|是| C([阻塞后续]):::warn
  B -->|否| D[按 lane 领取]:::core
  D --> E[control 控制]:::async
  D --> F[turns 执行]:::async
  D --> G[清理通道]:::async
  E --> H([回写结果]):::ok
  F --> H
  G --> H
```

`EffectOutbox.ts` 把 effect 类型分成 `control`、`turns`、`titles`、`housekeeping` 四道。`provider-turn.interrupt`、`runtime-request.respond` 和 session detach 在 control 道；`provider-turn.start`、`start` 的 restart 与 steer 在 turns 道；`checkpoint.capture`、回滚与清理在 housekeeping 道。每道有自己的 worker 池，慢调用不会占满其他道的槽位。

同一 thread 只要还有更早的 pending 或 running effect，后续普通 effect 就不能被领取；标题生成单独豁免。领取时原子改状态并写入 `lease_owner`，只有领取者能 settle 自己的行；重启后的恢复必须判断它是否与丢失的 Provider 进程绑定，而不是盲目重放。

```ts
// apps/server/src/orchestration-v2/EffectOutbox.ts 中的 lane 规划
// 注释为讲解补充：类型到 lane 的映射决定了哪些调用可以并行。
export const EFFECT_LANES = ["control", "turns", "titles", "housekeeping"] as const;
const EFFECT_LANE_BY_TYPE = {
  "provider-turn.interrupt": "control",
  "runtime-request.respond": "control",
  "provider-session.detach": "control",
  "provider-turn.start": "turns",
  "provider-turn.restart": "turns",
  "provider-turn.steer": "turns",
  "thread-title.generate": "titles",
  "checkpoint.capture": "housekeeping",
  "provider-thread.rollback": "housekeeping",
  "terminal.cleanup": "housekeeping",
} as const satisfies Record<OrchestrationEffectRequestV2["type"], EffectLane>;
```

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 按四道分池执行；同一 thread 的前序 pending 或 running 会阻塞后续普通 effect；只有领取者能结算自己的行。 |
| 防住的故障 | 慢 Provider 调用饿死 Stop 或清理；多 worker 重复执行同一个 effect；后一个 effect 越过前一个先执行。 |
| 适用条件 | 副作用延迟差异大，且有取消、清理和恢复需求。 |
| 代价与更简替代 | 需要租约、重试、分道与阻塞规则；副作用都很快且可丢弃时，单 worker FIFO 更简单。 |
| 最小契约 | 领取时原子改状态与租约；执行后回写成功或失败；重启时处理 running 行；同 thread 顺序不被分道破坏。 |
| 边界测试 | 让 `provider-turn.start` 长时间阻塞，再提交 `run.interrupt`，断言 control 道仍能执行；模拟领取后崩溃，断言恢复路径不会盲目重放。 |

**设计与实践：子系统**

| 维度 | 内容 |
| --- | --- |
| 分工与共同保证 | Orchestrator 决定事件，EventSink 把意图原子落库，EffectWorker 在提交后执行副作用并把结果反馈为命令；共同保证“接受命令”不依赖 Provider 即时可用。 |
| 设计理念 | 决策、持久化和执行分离；ACK 只承诺可恢复意图，不承诺外部工作完成。 |
| 适用条件 | 命令需要重试、外部调用可能挂起、多个客户端或后台 worker 共享状态。 |
| 代价与更简替代 | 多出事件日志、投影、回执、Outbox 与 worker；没有恢复需求时，事务内直接调用 Provider 更省代码。 |
| 最小契约 | 事件、投影、回执、Outbox 同事务；回执按命令 ID 幂等；worker 至少一次执行且可安全重试。 |
| 边界测试 | 提交命令后在 worker 执行前杀掉服务，重启后断言只执行一次且结果写回投影；再次提交同一命令，断言返回原回执而不是重复执行。 |

::warning[事件日志只有有界回放窗口，不能假设从零重建所有投影；保留事件必须能跨版本解码]

### 子系统：Provider 边界

Provider 是差异最大的部分：有的支持 fork 和 rollback，有的只能重开会话；有的原生支持权限模式，有的只能由外部控制。T3 Code 把这些差异收敛到适配器与事件入口，而不是让编排层到处判断 Provider 品牌。

#### 组件：ProviderAdapter 与能力声明

同一个“回滚到某个 turn”的请求，在支持原生回滚的 Provider 上是一次会话操作，在不支持的 Provider 上则必须拒绝，而且必须在改动工作区之前拒绝。能力声明的作用就是让编排层在规划阶段知道该走哪条路。

读图目标：能力缺失时，适配器边界如何降级或拒绝。

```mermaid
flowchart TD
  accTitle: 能力缺失时适配器边界如何降级或拒绝
  A([请求 fork 或回滚]):::entry --> B{能力已声明}:::core
  B -->|是| C[调用适配器]:::core
  C --> D([收到原生事件]):::async
  B -->|否| E{请求是 fork}:::core
  E -->|是| F([按能力降级]):::warn
  E -->|否| G([未改文件先拒绝]):::danger
```

`ProviderAdapter` 把原生协议翻译成 T3 Code 的会话、线程、turn、事件与 runtime request 操作。适配器不导入 `apps/server`，宿主能力通过 `ProviderHost` 注入；抽象里保留了 `getCapabilities`、`startTurn`、`steerTurn`、`rollbackThread`、`forkThread` 等能力面。编排读取的是能力字段，不是 Provider 名称。

能力必须诚实：不支持的 rollback 不能假装支持，不支持的权限模式不能靠自动审批模拟。ACP 通用适配器不为单一 Agent 加特判，差异通过能力降级处理；原生权限、工具请求与会话身份都留在适配器内。

```ts
// apps/server/src/orchestration-v2/Adapters/CodexAdapterSupport.ts
// 节选：能力声明是编排能否启用某项操作的唯一依据。
export const CodexProviderCapabilities = {
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkWhileSourceRunning: true,
  },
  turns: {
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
} as const;
```

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 能力声明必须对应真实支持；适配器持有 Provider 原生会话转换；同一 driver 的多个实例不能共享凭据与可变状态。 |
| 防住的故障 | 声明支持 fork 或 rollback 却在运行时失败；用自动批准伪造权限模式；不同账号串用 session 或 catalog。 |
| 适用条件 | 多个 Provider、多个账号，或同一套编排要适配不同协议。 |
| 代价与更简替代 | 适配器接口与能力矩阵较大；只接一个 Provider 时，直接在领域服务里调用更省事。 |
| 最小契约 | `getCapabilities` 暴露可执行能力；缺失能力时降级或拒绝；原生工具请求按 Provider 身份隔离。 |
| 边界测试 | 同一个 driver 配置两个 Provider 实例，分别登录不同账号，断言 session、模型目录与凭据不会串用。 |

#### 组件：ProviderEventIngestor 与写入围栏

```mermaid
flowchart TD
  accTitle: 旧事件为何会覆盖新状态
  N0["旧 turn 残留事件"]
  N1["事件入口"]
  N2["归一化"]
  N3["无条件写入"]
  N4["新状态"]
  N0 -->|"迟到到达"| N1
  N1 -->|"先归一化"| N2
  N2 -->|"无条件写入"| N3
  N3 -->|"覆盖新状态"| N4
```

Provider 进程会退出、重连，也可能在新 attempt 已经开始后才吐出上一条 turn 的残留事件。如果事件入口只做“归一化 + 写入”，旧事件就会覆盖新状态；如果入口先归一化再无条件写入，同样会丢不掉旧事件。

读图目标：原生事件进入持久化前，哪些条件决定它是否应该被丢弃。

```mermaid
flowchart TD
  accTitle: Provider 事件如何从原生载荷进入持久化
  A([Provider 事件]):::entry --> B[归一化领域事件]:::core
  B --> C{带写入条件}:::core
  C -->|否| D[事务内写库]:::store
  C -->|是| E{归属仍匹配}:::core
  E -->|是| D
  E -->|否| G([丢弃旧事件]):::warn
  D --> F([提交并发布]):::ok
```

`ProviderEventIngestorV2.normalize` 把 `ProviderAdapterEvent` 转成 `OrchestrationV2DomainEvent`。`ingestNormalized` 根据事件类型和调用方提供的条件，选择普通 `write`、`writeIfRunCurrent` 或 `writeIfProviderThreadOwner`。判断不是基于事件里的“自报身份”，而是在事务里比较投影中的 `activeAttemptId`、`status` 或 `lastRunOrdinal`。

当 Provider 的 SQLite 锁超时发生时，归一化器会有限次重试整个写入，这是安全的：`write` 只有在事务提交后才会发布，锁超时发生在提交前，重试不会产生重复发布。真正的业务围栏则返回空数组，调用方看到的是“没有存储事件”，既不会更新 UI，也不会触发后续反应。

```ts
// apps/server/src/orchestration-v2/ProviderEventIngestor.ts 中的 ingestNormalized
// 节选：省略事件归一化与锁重试包装。
const events = yield* normalize(input, compareAtCommit);
if (events.length === 0) return [];

if (input.writeIfProviderThreadOwner !== undefined) {
  // 根 turn 已结束后，仍可能收到后台任务更新；用 attempt 和 ordinal 确认所有者。
  const ownerResult = yield* eventSink.writeIfProviderThreadOwner({
    ...input.writeIfProviderThreadOwner,
    events,
  });
  return ownerResult.storedEvents;
}
if (input.writeIfRunCurrent === undefined) {
  return yield* eventSink.write({ events });
}
// 运行中的普通事件必须仍然属于当前 attempt 与当前状态。
const result = yield* eventSink.writeIfRunCurrent({
  ...input.writeIfRunCurrent,
  threadId: input.threadId,
  events,
});
return result.storedEvents;
```

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 原生事件先归一化为领域事件；带条件的写入必须在事务内复核 attempt 或线程归属；被围栏拒绝时返回空结果，不发布。 |
| 防住的故障 | 旧 attempt 在新 attempt 之后写回状态；错误的子线程回合关闭父 run；锁超时被误判为业务失败；先发布后回滚。 |
| 适用条件 | Provider 进程可能晚到、重连或重启，且同一 thread 会快速切换 attempt。 |
| 代价与更简替代 | 事件需要携带 run、attempt、ordinal 等上下文；单一 attempt 且不会并发的场景可以省掉条件写。 |
| 最小契约 | 输入包含 `providerSessionId`、`threadId`、`providerInstanceId`；写入条件与事件在同一事务；条件不满足返回空。 |
| 边界测试 | 写入新 attempt 后再提交旧 attempt 的 provider thread 更新，断言返回 `committed=false`、投影保持新状态；再测旧 ordinal 同样被拒。 |

**设计与实践：子系统**

| 维度 | 内容 |
| --- | --- |
| 分工与共同保证 | 适配器负责协议差异与会话转换，事件入口负责归一化与写入围栏，worker 负责提交后的操作；共同保证 Provider 差异不泄漏到编排和客户端。 |
| 设计理念 | 能力诚实、协议边界严格、恢复由条件写而不是“相信事件顺序”保证。 |
| 适用条件 | 同时接入多个 Agent、多个账号，或 Provider 进程生命周期不受服务端控制。 |
| 代价与更简替代 | 要维护协议适配、能力矩阵与条件写；只接一个稳定 Agent 时，直接调用其 SDK 更轻。 |
| 最小契约 | 适配器不依赖 `apps/server`；能力声明可验证；事件写入在事务内检查 attempt 与归属。 |
| 边界测试 | 模拟旧 Provider 进程在新 attempt 开始后发送完成事件，断言投影保持新状态；让 Provider 不支持 rollback，断言回滚在改动工作区前被拒绝。 |

### 子系统：桌面宿主

桌面应用把 Web UI、Electron 主进程和环境服务打包在一起，但三者仍是不同的生命周期。主进程需要决定何时拉起本地服务、通过什么通道交付 bootstrap、以及窗口何时可以创建。

#### 组件：DesktopBackendManager 与窗口就绪

如果窗口在服务端完成数据库迁移前创建，用户会看到白屏或反复连接失败；如果主进程直接把原生能力全部加载进来，一个崩溃的辅助进程可能带倒整个应用。因此桌面壳把“后端生命周期”和“窗口生命周期”分开。

读图目标：桌面主进程如何确认本地服务就绪，以及失败时由谁承担。

```mermaid
sequenceDiagram
  accTitle: 桌面主进程如何等待本地服务就绪
  participant App as Electron 主进程
  participant Backend as 后端管理器
  participant Server as 环境服务
  participant Control as 控制 FD
  participant Window as 窗口
  App->>Backend: start
  Backend->>Server: spawn 并送 bootstrap
  Server->>Control: serverReady
  Control-->>Backend: 解码就绪
  Backend->>Window: handleBackendReady
  Window->>Window: 创建主窗口
  alt 等待超时
    Backend-->>App: 启动失败
  end
```

`runBackendProcess` 把 `DesktopBackendBootstrap` 编码成 JSON 行。默认走 FD3；WSL 会丢弃额外文件描述符，所以 WSL 路径改用 stdin。服务端启动后通过控制 FD 发出 `serverReady`；没有控制 FD 的后端（例如 WSL）则由主进程轮询 HTTP readiness 端点。

```mermaid
flowchart TD
  accTitle: 后端就绪与窗口显示如何解耦
  N0["DesktopApp.startup"]
  N1["前端"]
  N2["本地后端"]
  N3["bootstrap"]
  N4["handleBackendReady"]
  N5["backendReadyRef"]
  N6["主窗口"]
  N7["窗口保持关闭"]
  N0 -->|"并行启动"| N1
  N0 -->|"并行启动"| N2
  N0 -->|"启动 bootstrap"| N3
  N2 -->|"后端就绪"| N4
  N4 -->|"置为 true"| N5
  N4 -->|"就绪时创建"| N6
  N3 -->|"按设置决定是否打开"| N6
  N6 -->|"启动期间关闭后不重弹"| N7
```

`DesktopApp.startup` 并行启动前端与本地后端，`bootstrap` 根据设置决定是否打开窗口。`DesktopWindow.handleBackendReady` 把 `backendReadyRef` 置为 true，并只在后端就绪时创建主窗口；如果窗口在启动期间被关闭，则不会在 ready 后重新弹出。这个设计把“后端已启动”与“窗口可显示”分开，失败可以在启动阶段被捕获，而不是让 renderer 自己猜。

```ts
// apps/desktop/src/backend/DesktopBackendManager.ts 中的 runBackendProcess
// 节选：省略输出采集与 WSL 分支，保留 bootstrap 交付和 readiness 等待。
const bootstrapJson = yield* encodeBootstrapJson(options.bootstrap);
const bootstrapStream = Stream.encodeText(Stream.make(`${bootstrapJson}\n`));
const command = ChildProcess.make(options.executablePath, options.args, {
  cwd: options.cwd,
  // WSL 会丢额外 FD，因此这条路径改用 stdin 交付 bootstrap。
  stdin: options.bootstrapDelivery === "stdin" ? bootstrapStream : "ignore",
  ...(options.bootstrapDelivery === "fd3"
    ? { additionalFds: { fd3: { type: "input", stream: bootstrapStream } } }
    : {}),
});
const handle = yield* spawner.spawn(command);
const serverReady = yield* Deferred.make<void>();
// 控制 FD 上的 serverReady 与服务端 HTTP listener 就绪相对应。
yield* handle.getOutputFd(options.bootstrap.desktopTelemetryControlFd!).pipe(
  Stream.decodeText(),
  Stream.splitLines,
  Stream.filter((line) => line.trim().length > 0),
  Stream.runForEach((line) =>
    decodeDesktopTelemetryControlLine(line).pipe(
      Effect.flatMap((message) =>
        message.type === "serverReady"
          ? Deferred.succeed(serverReady, undefined)
          : Effect.void,
      ),
    ),
  ),
);
const awaitReady = Deferred.await(serverReady);
```

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 主进程不承载会崩溃或卡住的原生能力；bootstrap 通过受控通道传入；窗口只在后端 ready 后创建。 |
| 防住的故障 | 窗口先于服务端出现白屏；WSL 丢额外文件描述符导致 bootstrap 丢失；退出时留下孤儿后端进程。 |
| 适用条件 | 桌面应用内置服务端，或需要在 WSL、远程与本地后端间切换。 |
| 代价与更简替代 | 多进程管理与就绪握手；只发布单一 Web 服务、没有桌面壳时不需要这层。 |
| 最小契约 | bootstrap 可编码为 JSON 行并通过 stdin 或 FD 交付；后端提供 ready 信号；超时与退出有明确错误。 |
| 边界测试 | 让后端不发送 ready，断言超过 readiness 超时后启动失败且不创建主窗口；发送 ready 后再断言窗口创建。 |

**设计与实践：子系统**

| 维度 | 内容 |
| --- | --- |
| 分工与共同保证 | Electron 主进程管理窗口与应用生命周期，后端管理器拉起并监督服务子进程，窗口服务等待 ready；共同保证 UI 只在可用的后端上出现。 |
| 设计理念 | 把会崩溃的能力放到子进程或 worker，主进程只做生命周期与窗口编排。 |
| 适用条件 | 桌面应用内含服务端，且需要支持 WSL、本地与远程后端。 |
| 代价与更简替代 | 需要 bootstrap 协议、控制 FD 与超时处理；纯 Web 部署不需要桌面宿主。 |
| 最小契约 | 子进程可被启动、停止与重启；bootstrap 和 ready 有明确传输通道；窗口创建受 ready 状态约束。 |
| 边界测试 | 在服务端启动中途退出，断言不创建主窗口且错误可诊断；模拟 WSL 无额外 FD，断言 stdin 路径仍能完成 bootstrap。 |

## 核心运行链路

下面沿用“给已有 thread 追加一条消息”的用例，从四个入口追踪：命令如何被接受，Provider 事件如何回写，turn 结束后 checkpoint 如何结算，以及断线后客户端如何续接。

### 链路一：launchThread 从客户端到可恢复命令

读图目标：命令 ACK 之前发生了什么，Provider 的 `startTurn` 又发生在什么时候。

```mermaid
sequenceDiagram
  accTitle: launchThread 从客户端命令到 Provider 启动
  participant Runtime as 客户端运行时
  participant WS as 传输与启动门
  participant Launch as 线程启动服务
  participant Orch as Orchestrator
  participant Sink as EventSink
  participant DB as SQLite
  participant Worker as EffectWorker
  participant Provider as Provider 进程
  Runtime->>WS: launchThread 命令
  WS->>WS: 等待命令闸门
  WS->>Launch: 解析工作区策略
  Launch->>Orch: dispatch thread.create
  alt 规划被拒
    Orch->>Sink: commitRejectedCommand
    Sink->>DB: 写拒绝回执
    Orch-->>Launch: 返回拒绝错误
  else 规划通过
    Orch->>Sink: commitCommand
    Sink->>DB: 同事务写事件 投影 回执
    DB-->>Sink: 事务提交
    Sink->>Worker: 唤醒 Outbox
    Note over Worker,Provider: 提交后即可并发启动
    Sink-->>Orch: 回执与存储事件
    Orch-->>Launch: dispatch 结果
    Launch-->>WS: threadId 与 projection
    WS-->>Runtime: 返回已接受 ACK
    Worker->>Provider: startTurn
    Provider-->>Worker: 原生事件
  end
```

`ws.ts` 的 `launchThread` handler 先把调用塞进启动门，再解析工作区策略并进入 `ThreadMessageIntake.launchThread`。启动服务会先读 `commandId` 对应的回执；如果上次请求已经创建了 thread，它复用回执里的 thread ID，而不是再分配一个新 ID。随后它用 `thread.create` 命令把 thread 与可选的初始消息提交给 Orchestrator。

因此，ACK 返回时 Provider 可能还没有收到 prompt；Worker 在提交后即可并发启动，并不等待客户端收到 ACK。若规划被拒绝，拒绝回执会先落库，调用方收到结构化错误；附件 claim 的释放则更保守：只有在错误能够证明 dispatch 未被接受时才释放，避免把已经提交消息引用的附件删掉。

```ts
// apps/server/src/orchestration-v2/ThreadLaunchService.ts 中的 launch
// 节选：省略工作区与标题细节，保留回执复用和初次提交。
const launchReceipt = yield* readReceipt(input, input.commandId);
const reusableLaunchReceipt =
  input.threadId === undefined &&
  Option.isSome(launchReceipt) &&
  launchReceipt.value.status === "accepted" &&
  launchReceipt.value.commandType === "thread.create"
    ? launchReceipt.value
    : undefined;
const candidateThreadId =
  input.threadId ??
  reusableLaunchReceipt?.threadId ??
  (yield* ids.allocate.thread({ projectId: input.projectId }));

// 同一个 commandId 重试时复用回执里的 thread，避免创建两条线程。
const claimDispatch = threads.dispatch({
  type: "thread.create",
  commandId: input.commandId,
  threadId: candidateThreadId,
  projectId: input.projectId,
  title: input.title,
  modelSelection: input.modelSelection,
  runtimeMode: input.runtimeMode,
  interactionMode: input.interactionMode,
  // 省略其余创建字段与 initialMessage。
});
const claimed = yield* claimDispatch;
const threadId =
  claimed.storedEvents.find((stored) => stored.event.type.startsWith("thread."))?.event.threadId ??
  candidateThreadId;
```

### 链路二：Provider 事件到实时流

读图目标：一条原生工具事件如何经过归一化、条件写入与提交流，最后变成客户端可见状态。

```mermaid
sequenceDiagram
  accTitle: Provider 事件如何写入投影并到达客户端
  participant Provider as Provider 进程
  participant Run as RunExecutionService
  participant Ingest as ProviderEventIngestor
  participant Sink as EventSink
  participant DB as SQLite
  participant Stream as 线程订阅
  participant Client as 客户端运行时
  Provider-->>Run: turn_item.updated
  Run->>Ingest: ingestNormalized
  Ingest->>Ingest: normalize 领域事件
  Ingest->>Sink: writeIfRunCurrent
  alt 仍是当前 attempt
    Sink->>DB: 校验并提交事件与投影
    DB-->>Sink: committed true
    Sink->>Stream: 发布已提交事件
    Stream-->>Client: thread stream item
    Client->>Client: 更新投影与游标
  else 已被新 attempt 取代
    Sink->>DB: 校验归属
    DB-->>Sink: committed false
    Sink-->>Ingest: 返回空事件
  end
```

`RunExecutionService` 从适配器接收事件，并在调用 `ingestNormalized` 时带上条件：根 Provider thread 在根 turn 结束前使用 `writeIfRunCurrent`，要求 `activeAttemptId` 与 `status` 仍匹配；根 turn 结束后仍可能收到后台任务更新，此时改用 `writeIfProviderThreadOwner`，同时比较 `runId`、`activeAttemptId` 与 `expectedLastRunOrdinal`。普通子事件则不附加写入围栏。

这条链路的关键不是“按顺序读事件”，而是“在事务里确认自己仍有权写”。即使事件到达顺序正确，只要 attempt 已被替换，写入就应该返回空；反过来，只要条件仍成立，SQLite 锁超时可以有限次重试整个写入，因为事务尚未提交，不会发布半成品。

```ts
// apps/server/src/orchestration-v2/RunExecutionService.ts 中的 ingestDelivered
// 节选：根据根线程是否已经结束选择写入围栏。
const isRootProviderThreadUpdate =
  event.type === "provider_thread.updated" &&
  event.providerThread.id === input.providerThread.id;

const storedEvents = yield* providerEventIngestor.ingestNormalized({
  providerSessionId: input.providerSessionId,
  providerInstanceId: input.run.providerInstanceId,
  threadId: input.run.threadId,
  runId: input.run.id,
  nodeId: input.rootNode.id,
  event: deliveredEvent,
  ...(isRootProviderThreadUpdate
    ? rootTerminalAlreadySeen
      ? {
          writeIfProviderThreadOwner: {
            providerThreadId: input.providerThread.id,
            runId: input.run.id,
            activeAttemptId: input.attempt.id,
            expectedLastRunOrdinal: input.run.ordinal,
          },
        }
      : {
          writeIfRunCurrent: {
            runId: input.run.id,
            activeAttemptId: input.attempt.id,
            expectedStatus: "running" as const,
          },
        }
    : {}),
});
```

### 链路三：Turn 完成与 Checkpoint 结算

读图目标：Provider turn 结束后，为什么队列不立即启动下一条消息。

```mermaid
sequenceDiagram
  accTitle: Turn 完成后 Checkpoint 如何阻塞后续队列
  participant Provider as Provider 进程
  participant Run as RunExecutionService
  participant Sink as EventSink
  participant DB as SQLite
  participant Worker as EffectWorker
  participant Check as Checkpoint 服务
  participant Orch as Orchestrator
  Provider-->>Run: turn.terminal
  Run->>Sink: run.updated 与 checkpoint effect
  Sink->>DB: 同事务提交
  DB-->>Sink: 事务提交
  Sink->>Worker: 唤醒 housekeeping
  Worker->>Check: checkpoint.capture
  Check->>Sink: checkpoint.captured
  Sink->>DB: 写入快照事件
  Sink->>Orch: 经事件流通知
  Orch->>Orch: 解除队列阻塞
  alt 捕获失败
    Worker->>DB: 记录 effect 失败
    Sink->>DB: 保留已有完成事件
  end
```

`RunExecutionService` 收到 `turn.terminal` 后，会在同一个提交中写 `run.updated`、根节点与 Provider thread 的最终状态，并把 `checkpoint.capture` effect 一并入队。Provider turn 的 `run.completed` 因此先可见；checkpoint 是随后由 housekeeping 道执行的另一个提交。`Orchestrator.awaitsCheckpointCapture` 只在 run 状态为 `completed`、`checkpointId` 仍为空，且对应 capture effect 还是 pending 或 running 时阻塞后续 steer、排队 turn 或 restore。

```mermaid
stateDiagram-v2
  accTitle: 捕获失败后的状态与队列
  state "pending" as N0
  state "running" as N1
  state "失败状态" as N2
  state "Outbox" as N3
  state "队列" as N4
  state "重试或显式处理" as N5
  N0 --> N1 : 开始捕获
  N1 --> N2 : 捕获失败
  N2 --> N3 : 保留错误
  N2 --> N4 : 失败态不阻塞
  N3 --> N5 : 重试或显式处理
```

这就解释了为什么客户端不应该用本地时钟推导“已经结算”：它看到的 `completed` 只是 Provider 侧里程碑，工作区快照可能还没提交。捕获失败时，effect 进入失败状态并保留错误；阻塞条件只看 pending 或 running，因此失败态不会永久卡住队列，但失败记录会留在 Outbox 中，后续需要重试或显式处理。

```ts
// apps/server/src/orchestration-v2/Orchestrator.ts 中的 awaitsCheckpointCapture
// 逻辑阶段：run 已完成，但对应 checkpoint effect 还没有结算。
const awaitsCheckpointCapture = (run: OrchestrationV2Run) =>
  run.status !== "completed" || run.checkpointId !== null
    ? Effect.succeed(false)
    : effectOutbox.get(`effect:checkpoint.capture:${run.id}`).pipe(
        Effect.map(
          Option.exists(
            (effect) => effect.status === "pending" || effect.status === "running",
          ),
        ),
        Effect.orElseSucceed(() => false),
      );
```

### 链路四：断线恢复与游标

读图目标：连接恢复后，客户端如何只续接没看过的数据，而不重放写操作。

```mermaid
sequenceDiagram
  accTitle: 断线后探活 会话替换与游标续流
  participant Runtime as 客户端运行时
  participant Sup as 连接监督器
  participant Server as 环境服务
  participant Store as 事件存储
  participant Cache as 本地缓存
  participant UI as 界面
  Runtime->>Sup: 唤醒或请求无响应
  Sup->>Server: 探测现有会话
  alt 探测成功
    Server-->>Sup: 会话健康
    Sup-->>Runtime: 保留会话与订阅
  else 探测失败
    Sup->>Server: 建立替换会话
    Server-->>Sup: 新会话就绪
    Sup-->>Runtime: 切换会话
    Runtime->>Server: subscribeThread 带游标
    Server->>Store: 校验游标
    alt 游标仍有效
      Store-->>Server: 增量事件
      Server-->>Runtime: 回放并续流
      Runtime->>Cache: 提交投影与游标
      Runtime->>UI: 更新视图
    else 游标失效
      Server-->>Runtime: 返回快照与新游标
      Runtime->>Cache: 整体替换并保存
      Runtime->>UI: 重建视图
    end
  end
```

客户端把 `afterSequence` 与 `eventLogId` 一起发送。服务端先检查 `holdsCursor`：数据库从备份恢复后，自增序号可能重新从相同数字开始，单看序号会误以为历史仍连续；`eventLogId` 标识这次事件日志运行，不匹配就退化为快照。之后服务端还会检查高水位、已裁剪边界、回放事件数与原始载荷字节，超过预算同样退回快照。

订阅恢复不是 mutation 重放。`subscribeDynamicMapped` 只为持久订阅重新挂接流；写命令是否重试、是否带同一个 `commandId`，仍由发起操作的那一层决定。这个边界让客户端不必维护一个“待重放写队列”，也避免了断线重连时重复发送用户消息。

```ts
// apps/server/src/ws.ts 中的 subscribeOrchestrationV2Thread
// 节选：游标失效或超出回放窗口时，改为快照加实时流。
if (input.afterSequence !== undefined) {
  if (
    !applicationEvents.holdsCursor({
      sequence: input.afterSequence,
      eventLogId: input.eventLogId,
    })
  ) {
    return yield* snapshotThenLive();
  }
  const highWater = yield* applicationEvents.latestAgentSequence(input.threadId);
  const prunedThrough = yield* applicationEvents.prunedThroughSequence;
  if (
    input.afterSequence > highWater ||
    (input.afterSequence < highWater && input.afterSequence < prunedThrough)
  ) {
    return yield* snapshotThenLive();
  }
  const stats = yield* applicationEvents.getAgentReplayStats({
    threadId: input.threadId,
    afterSequence: input.afterSequence,
    throughSequence: highWater,
    maxEvents: THREAD_RESUME_MAX_REPLAY_EVENTS,
  });
  if (stats.eventCount > THREAD_RESUME_MAX_REPLAY_EVENTS) {
    return yield* snapshotThenLive();
  }
}
```

## 关键机制与设计取舍

下面四项机制分别回答四个最容易在实现时踩坑的问题：命令与副作用如何原子提交、旧事件如何被拒绝、完成与结算如何分阶段、断线后如何判断游标是否仍然有效。每项都给出可迁移的最小实现，不把“作者意图”当成源码事实。

### 机制：单事务命令提交

```mermaid
flowchart TD
  accTitle: 两种错误提交顺序的崩溃后果
  N0["命令接受"]
  N1["先写事件"]
  N2["先调用 Provider"]
  N3["崩溃"]
  N4["forever pending 线程"]
  N5["无法追踪的外部工作"]
  N0 -->|"路径一"| N1
  N1 -->|"副作用未执行"| N3
  N3 -->|"留下"| N4
  N0 -->|"路径二"| N2
  N2 -->|"事件未落库"| N3
  N3 -->|"留下"| N5
```

这条机制要解决的是“命令被接受了，但副作用还没执行就崩溃”与“副作用执行了，但事件没有落库”。如果只写事件、随后再调用 Provider，崩溃会留下一个 forever pending 的 thread；如果先调用 Provider 再写事件，崩溃会留下一段无法追踪的外部工作。

```mermaid
flowchart TD
  accTitle: 为什么事件 投影 回执和 Outbox 必须同事务
  A([命令进入提交]):::entry --> B{唯一回执占用}:::core
  B -->|已存在| E([读取旧回执]):::warn
  B -->|成功| C[事件 投影 回执]:::core
  C --> D[(Outbox 行)]:::store
  D --> F[提交]:::store
  F --> G[通知并发布]:::async
  F --> H([返回 ACK]):::ok
```

`EventSinkV2.commitCommand` 用同一个事务完成回执抢占、事件追加、投影应用、取消未结算 effect、Outbox 入队和 accepted 回执 upsert。唯一主键 `command_id` 是并发胜负点：只有抢占成功的事务继续写；否则读取旧回执并返回 `committed: false`。事实上的事务边界由 `sql.withTransaction` 建立，发布与 worker 唤醒则放在提交后的回调里。

这里有一个重要的可观察结果：==事务提交是唯一允许对外发布已提交事件的时点==。如果事务回滚，投影不会改变，Outbox 不会多出待执行行，订阅者也不会看到那条事件；如果事务提交后进程崩溃，重启时可以从事件与 Outbox 恢复待执行意图。

```ts
// apps/server/src/orchestration-v2/EventSink.ts 中的 commitCommand
// 节选：省略 fork 来源检查、取消与发布回调。
const result = yield* commitThenPublish(
  [input.threadId, ...projectedThreadIds(input.events)],
  Effect.gen(function* () {
    // 唯一主键让并发重试只有一个事务能继续。
    const reserved = yield* commandReceipts.insertIfAbsent({
      commandId: input.commandId,
      threadId: input.threadId,
      commandType: input.commandType,
      acceptedAt: input.acceptedAt,
      resultSequence: 0,
      status: "accepted",
      error: null,
    });
    if (!reserved) {
      const existing = yield* existingCommandResult(input.commandId);
      return { ...existing, committed: false as const };
    }

    const storedEvents = yield* eventStore.append({
      commandId: input.commandId,
      events: yield* normalizeEvents(input.events),
    });
    const outcomes = yield* applyStoredEvents(storedEvents); // 事件与投影同事务
    yield* effectOutbox.enqueue(input.effects); // 只入队，不在事务里执行
    yield* commandReceipts.upsert({
      commandId: input.commandId,
      threadId: input.threadId,
      commandType: input.commandType,
      acceptedAt: input.acceptedAt,
      resultSequence: storedEvents.at(-1)?.sequence ?? 0,
      status: "accepted" as const,
      error: null,
    });
    return { storedEvents, outcomes, committed: true as const };
  }),
  (result) =>
    result.committed
      ? publishStoredEvents(result.storedEvents, result.outcomes)
      : Effect.void,
);
```

这组设计把**外部副作用变成可重试的数据库记录**：决策无需等待 Provider，客户端先拿到可恢复 ACK；代价是要维护 worker、租约与失败状态，UI 也必须区分 ACK 与完成。

```mermaid
flowchart TD
  accTitle: 意图提交与外部工作的顺序
  N0["提交可恢复意图"]
  N1["执行不可控的外部工作"]
  N0 -->|"先提交再执行"| N1
```

::principle[先提交可恢复意图，再执行不可控的外部工作]

### 机制：用 Attempt 围栏拒绝旧者晚到

事件顺序本身不足以证明写入者仍有资格。一个 Provider 进程可能在 Stop 之后才吐出旧 turn 的最终状态，也可能在新 attempt 已开始后才发出后台任务更新；如果写入方只检查“自己还活着”，它会覆盖新状态。

```mermaid
flowchart TD
  accTitle: 旧 attempt 的晚到事件为什么必须被拒绝
  A([旧进程吐出事件]):::entry --> B{仍属当前 attempt}:::core
  B -->|否| C([丢弃并返回空]):::warn
  B -->|是| D{仍持有线程}:::core
  D -->|否| C
  D -->|是| E[(写事件与投影)]:::store
  E --> F([发布给订阅者]):::ok
```

`writeIfRunCurrent` 在事务里读取 `orchestration_v2_projection_runs` 的 `status` 与 `payload_json.activeAttemptId`，与调用方声明值比较。`writeIfProviderThreadOwner` 还要比较 `last_run_ordinal`，用于根 turn 结束后的后台更新。条件不满足时，函数返回 `committed: false` 和空事件数组，而不是抛错；调用方可以正常结束，不会重试或发布。

约束是同一 attempt，而不是同一 runId：同一 run 可重启生成新 attempt，只比较 runId 会让旧进程误伤新 attempt。测试覆盖旧 attempt 与旧 ordinal 两种晚到顺序，断言投影保持新值。

```ts
// apps/server/src/orchestration-v2/EventSink.ts 中的 writeIfRunCurrent
// 节选：在同一事务里先读当前状态，再决定是否继续写入。
const rows = yield* sql<{
  readonly status: string;
  readonly active_attempt_id: string | null;
}>`
  SELECT
    status,
    json_extract(payload_json, '$.activeAttemptId') AS active_attempt_id
  FROM orchestration_v2_projection_runs
  WHERE run_id = ${input.runId}
    AND thread_id = ${input.threadId}
  LIMIT 1
`;
const current = rows[0];
if (
  current === undefined ||
  current.status !== input.expectedStatus ||
  current.active_attempt_id !== input.activeAttemptId
) {
  // 旧 attempt 或旧状态：不写事件、不入队 effect、不发布。
  return { committed: false as const, storedEvents: [] };
}
```

```mermaid
flowchart TD
  accTitle: 写事件为何仍会写入旧事件
  N0["写事件"]
  N1["先读状态"]
  N2["新 attempt 开始"]
  N3["另一事务写事件"]
  N4["写入旧事件"]
  N5["写入事务内条件判断"]
  N6["没有提交"]
  N0 -->|"错误做法"| N1
  N1 -->|"中间开始"| N2
  N2 -->|"状态已变化"| N3
  N3 -->|"仍写入"| N4
  N0 -->|"正确做法"| N5
  N5 -->|"失败"| N6
```

一个常见的简化失败是“先读状态，再在另一个事务写事件”。即使两个操作紧挨着，新 attempt 也可能在中间开始，最终仍会写入旧事件。正确的做法是像这里一样，在写入所在的事务里执行条件判断，且把失败表示成“没有提交”，而不是依赖调用方重试。

::warning[回滚或取消之后，旧进程仍可能发送完成事件；围栏必须检查 attempt 与归属，而不只是事件序号]

### 机制：Turn 完成与 Checkpoint 结算分离

Provider turn 结束时，工作区可能已经不再变化，但 checkpoint 仍未捕获；如果此时立即启动下一条排队消息，新消息可能基于尚未保存的工作区状态工作。T3 Code 把两个里程碑拆开：run 先完成，checkpoint 作为提交后的 effect 继续执行。

```mermaid
stateDiagram-v2
  accTitle: 一次运行从启动到结算的状态
  [*] --> 排队中
  排队中 --> 运行中: 领取
  运行中 --> 运行中: 等待工具
  运行中 --> 已完成: turn 终止
  运行中 --> 已失败: Provider 失败
  运行中 --> 已中断: 用户停止
  已完成 --> 已结算: checkpoint 提交
  已失败 --> 已结算: checkpoint 提交
  已中断 --> 已结算: checkpoint 提交
  已结算 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 排队中 | 消息被接受，尚未开始 | 尚无活跃 Provider turn；可被 Stop 或删除取消 | 等待队列推进，或执行中断 |
| 运行中 | worker 领取并开始 turn；工具或请求未完成时自环 | 持有活跃 attempt，事件写入需要围栏检查；等待工具不等于已完成 | Stop、steer、回答请求、取消 |
| 已完成或失败或已中断 | 收到 `turn.terminal` 或等价终止事件 | run 状态已写入，但 checkpoint 可能仍 pending | 不能立即复用工作区做 restore |
| 已结算 | checkpoint effect 提交 `checkpoint.captured` | 工作区快照可读；队列阻塞解除 | 启动下一条消息、restore、查看 diff |

`writeFinalRunEvents` 把 run 完成与 `checkpoint.capture` 放入同一次提交；`awaitsCheckpointCapture` 在 capture 尚未结算时阻塞队列。客户端应渲染持久化状态，而不是用本地时钟推断工作区已保存。

```ts
// apps/server/src/orchestration-v2/RunExecutionService.ts 中的 writeFinalRunEvents
// 节选：完成事件与 checkpoint 副作用同一次提交。
const checkpointCaptureCommandId = CommandId.make(
  `command:effect:checkpoint.capture:${input.run.id}`,
);
const finalization = {
  keepStoredContextUsage: true,
  effects: [
    {
      id: `effect:checkpoint.capture:${input.run.id}`,
      commandId: checkpointCaptureCommandId,
      threadId: input.run.threadId,
      request: {
        type: "checkpoint.capture" as const,
        runId: input.run.id,
        scopeId: input.checkpointScope.id,
      },
    },
  ],
  events: [
    {
      id: yield* allocateEventId(),
      type: "run.updated" as const,
      threadId: input.run.threadId,
      runId: input.run.id,
      nodeId: input.rootNode.id,
      providerInstanceId: input.run.providerInstanceId,
      occurredAt: completedAt,
      payload: { ...finalizedRun, status: persistedStatus, completedAt },
    },
    // 省略节点、Provider thread、子代理与中断工具事件的收尾。
  ],
};
yield* eventSink.writeWithEffects(finalization);
```

这里要区分源码事实与设计推断：源码事实是 checkpoint 作为 Outbox effect 排在 run 完成之后，且队列会检查它是否尚未结算；从代码归纳出的设计意图是让“用户可见完成”与“工作区可恢复”解耦。客户端若把 Provider 完成当作工作区安全点，就会在慢磁盘或大仓库上产生竞态。

::success[正确行为：run 显示完成后仍可看到“正在保存检查点”，且此期间新消息排队等待]

### 机制：断线恢复用探活与游标配对

客户端重连最危险的不是断线，而是把旧状态当成新状态：旧 socket 的残余消息覆盖新会话，或者用一个自增序号去匹配另一个数据库历史。T3 Code 把“会话是否健康”和“数据从哪里续接”分开判断。

```mermaid
flowchart TD
  accTitle: 客户端续接时如何判断是否需要换快照
  A([带游标重新订阅]):::entry --> B{日志 ID 匹配}:::core
  B -->|否| S([改发快照]):::warn
  B -->|是| C{序列未被裁剪}:::core
  C -->|否| S
  C -->|是| D{回放预算足够}:::core
  D -->|否| S
  D -->|是| R([增量回放再续流]):::ok
```

连接层先探测，只有探测失败才替换 socket；探活成功时保留现有订阅，因为 socket 已经交付过此前的全部更新。替换会话后，`Stream.switchMap` 取消旧流并重新绑定新流；客户端本地缓存则把投影、`sequence` 与 `eventLogId` 一起保存，取消不能越过已应用数据推进游标。

```mermaid
sequenceDiagram
  accTitle: 游标校验与权限检查如何分工
  participant N0 as "客户端"
  participant N1 as "服务端"
  participant N2 as "holdsCursor"
  participant N3 as "事件日志"
  participant N4 as "裁剪边界与载荷预算"
  participant N5 as "认证"
  participant N6 as "viewer"
  N0 ->> N1 : 请求增量回放
  N1 ->> N2 : 校验游标
  N2 ->> N3 : 比对结束位置
  N3 ->> N2 : 返回边界与事件数
  N2 ->> N1 : 未知ID视为不存在
  N1 ->> N4 : 检查边界与预算
  N4 ->> N1 : 返回校验结果
  N1 ->> N5 : 检查权限
  N1 ->> N6 : 检查订阅
  N1 ->> N0 : 返回回放结果
```

服务端的 `holdsCursor` 记录每次启动的事件日志运行区间：`sequence` 小于或等于该 `eventLogId` 对应的结束位置才算有效；未知 ID 一律视为这段历史不存在。随后还检查裁剪边界、事件数与载荷预算。游标有效只保证可以增量回放，不保证客户端有权限或订阅仍在；权限和订阅生命周期分别由认证与 viewer 管理。

```ts
// apps/server/src/persistence/OrchestrationEventStore.ts 中的 makeEventStore
// 节选：每次启动记录事件日志运行区间，游标必须同时带日志 ID。
const eventLogId = runs.at(-1)!.id;
const runEnds = new Map(
  runs.map((run, index) => [run.id, runs[index + 1]?.startedAfter ?? Infinity] as const),
);
// 同一 sequence 在不同数据库恢复批次里可能指向不同历史。
holdsCursor: (cursor) =>
  cursor.eventLogId === undefined || cursor.sequence <= (runEnds.get(cursor.eventLogId) ?? -1),
```

```mermaid
flowchart TD
  accTitle: 游标失配为何返回快照
  N0["旧游标"]
  N1["游标身份+序列"]
  N2["事件日志ID"]
  N3["裁剪区间"]
  N4["失配判定"]
  N5["快照"]
  N0 -->|"携带旧配对"| N1
  N1 -->|"比对身份"| N2
  N1 -->|"比对序列"| N3
  N2 -->|"身份失配"| N4
  N3 -->|"区间已裁剪"| N4
  N4 -->|"返回快照"| N5
```

迁移到新项目时，如果没有备份恢复或多实例共享数据库，可以简化为单调递增的版本号；一旦可能从备份恢复，单独的数字就会指向错误历史。最小实现必须保留“游标身份 + 序列”的配对，并在失配时返回快照。测试时先制造一个旧游标，再改动事件日志 ID 或让其指向已裁剪区间，断言服务端选择快照而不是从错误位置续流。

```mermaid
flowchart TD
  accTitle: 两条恢复路径的取舍与适用条件
  A([需要恢复吗]):::entry --> B{有外部副作用}:::core
  B -->|否| C([内存状态即可]):::ok
  B -->|是| D{会从备份恢复}:::core
  D -->|否| E([单调版本号]):::ok
  D -->|是| F([日志 ID 配对游标]):::core
```

选择恢复方案时要看两个约束：是否有不可重放的外部调用，以及数据库是否可能从备份恢复。前者决定要不要 Outbox 与回执，后者决定要不要给游标加日志身份。把两者都做成可选，才不会为了一个小工具背上整套编排系统。

## 实践建议与设计启示

### 最小可运行组合与文件职责

读图目标：要在本机复现一个最小闭环，哪些文件和组件必须存在。

```mermaid
flowchart TD
  accTitle: 从仓库到最小可运行环境
  A([t3 CLI 或桌面入口]):::entry --> B[环境服务]:::core
  C[/t3.json 项目配置/]:::entry --> B
  B --> D[(SQLite 事件与投影)]:::store
  B --> E[Provider CLI]:::external
  F[Web 或桌面渲染器]:::entry -->|认证 RPC| B
```

这个最小组合不需要把 Web、桌面和移动端全部跑起来；一个服务进程、一个 SQLite 状态目录、一个已登录的 Provider CLI 就足以产生第一条 thread。`t3.json` 不是服务端运行的前提，而是项目级默认值和动作脚本的共享入口；没有它时使用内置默认值即可。

```mermaid
flowchart TD
  accTitle: 开发与生产如何启动
  N0["00_development.md"]
  N1["package.json"]
  N2["Vite+与Node版本"]
  N3["安装依赖"]
  N4["server与web"]
  N5["t3命令"]
  N6["生产服务"]
  N0 -->|"共同声明入口"| N1
  N1 -->|"锁定Node版本"| N2
  N2 -->|"满足后安装依赖"| N3
  N3 -->|"启动server与web"| N4
  N0 -->|"说明生产启动方式"| N5
  N5 -->|"启动服务"| N6
```

仓库的开发和运行入口写在 `docs/operations/00_development.md` 与 `package.json` 中：需要 Vite+ 与 `package.json` 锁定的 Node 版本，先安装依赖再启动 server 与 web；生产环境则可由 `t3` 命令启动服务。下面的命令保留仓库的实际任务名，不额外引入不存在的脚本。

```bash
# 与仓库文档一致：安装 Vite+ 后安装依赖，启动 server 与 web
curl -fsSL https://vite.plus | bash
vp i
vp run dev

# 生产式启动：启动服务并打开 Web 控制端
t3

# 只启动服务，不自动打开浏览器
t3 serve
```

项目配置用仓库根目录的 `t3.json` 声明默认工作区模式和动作脚本。JSON 不支持注释，字段含义放在代码块后说明。

```json
{
  "$schema": "https://t3.codes/schema/t3.json",
  "defaultThreadEnvMode": "worktree",
  "scripts": [
    {
      "name": "Setup Worktree",
      "command": "pnpm install",
      "icon": "configure",
      "runOnWorktreeCreate": true,
      "async": false
    },
    {
      "name": "Dev",
      "command": "pnpm dev",
      "icon": "play",
      "stopOnSettle": true
    }
  ]
}
```

```mermaid
flowchart TD
  accTitle: thread配置如何约束启动与停止
  N0["defaultThreadEnvMode"]
  N1["主检出"]
  N2["独立worktree"]
  N3["runOnWorktreeCreate"]
  N4["setup脚本"]
  N5["async: false"]
  N6["Agent"]
  N7["stopOnSettle"]
  N0 -->|"默认使用主检出"| N1
  N0 -->|"默认使用worktree"| N2
  N2 -->|"创建worktree时运行"| N3
  N3 -->|"执行setup脚本"| N4
  N4 -->|"完成前不启动Agent"| N5
  N5 -->|"完成后启动Agent"| N6
  N6 -->|"结算后停止终端与子进程"| N7
```

`defaultThreadEnvMode` 决定新 thread 默认使用主检出还是独立 worktree；`runOnWorktreeCreate` 让 setup 脚本在创建 worktree 时运行；`async: false` 表示 setup 完成前不启动 Agent；`stopOnSettle` 在 thread 结算后停止该动作的终端与子进程。这些字段来自 `docs/user/t3-json.md`，应用于多 worktree 或依赖安装较重的项目；单目录小项目可以只保留默认值。

### 部署边界：谁执行，谁只是看和点

读图目标：控制端与服务端跨机器时，哪些资源仍然归环境服务所有。

```mermaid
flowchart TD
  accTitle: 控制端与执行环境的部署边界
  subgraph Host[执行环境]
    Srv[环境服务]:::core
    DB[(SQLite 与工作区)]:::store
    Prov[Provider CLI]:::external
  end
  Web[本机 Web 或桌面端]:::entry
  Remote[远端浏览器或手机]:::entry
  Web -->|本地 RPC| Srv
  Remote -->|远程连接| Srv
  Srv --> DB
  Srv --> Prov
```

无论是本机回环、局域网、Tailscale 还是 T3 Connect，控制端最终都连接持有工作区的环境服务；远程路径改变的是传输与认证，不改变文件系统和 Provider 凭据的归属。因此部署时最需要保护的是环境服务所在主机及其状态目录，而不是把工作区同步到每个客户端。

Electron 主进程负责窗口与本地后端，渲染进程加载 UI，环境服务作为独立子进程。`runBackendProcess` 在 WSL 改用 stdin 交付 bootstrap；窗口等后端就绪后再创建，避免原生崩溃拖垮主进程。

### 选型：什么时候需要这套编排

读图目标：从副作用与恢复需求出发，决定是否值得引入回执、Outbox 和连接游标。

```mermaid
flowchart TD
  accTitle: 按副作用与恢复需求选择编排深度
  A([开始设计任务系统]):::entry --> B{有外部副作用}:::core
  B -->|否| C([内存状态即可]):::ok
  B -->|是| D{需要崩溃恢复}:::core
  D -->|否| E([直接调用并记录错误]):::ok
  D -->|是| F{多入口并发写}:::core
  F -->|是| G([回执加 Outbox]):::core
  F -->|否| H([Outbox 加单写者]):::warn
```

如果任务只是调用一次接口并更新内存，引入事件日志、投影和 worker 只会增加维护成本；一旦存在“进程可能在外部调用中途退出”或“同一请求会被重试”，至少需要持久化意图与幂等键。多入口并发写同一聚合时，再加数据库唯一约束与事务内条件写；单写者可以先用简单队列，但要把执行结果写回持久状态。

| 选择条件 | 推荐最小方案 | 可以省掉的部分 | 不能省掉的契约 |
| --- | --- | --- | --- |
| 无外部副作用，进程内完成 | 内存状态机 | 事件日志、Outbox、worker | 状态转换单一写者 |
| 有外部调用，不允许重试 | 直接调用并记录失败 | 回执、Outbox | 失败可观察、可人工补偿 |
| 外部调用可重试，单入口 | 持久任务表加单 worker | 命令回执、分道 | 任务 ID 幂等、失败状态 |
| 多入口命令，需崩溃恢复 | 命令回执、事务 Outbox、分道 worker | 完整事件溯源也可省略，只存当前投影 | 同事务提交、事务内条件写、领取租约 |
| 客户端离线后恢复订阅 | 游标加快照回退 | 自动重放 mutation | `(日志身份, 序列)` 成对校验 |

### 排障：ACK 之后没有输出时先查哪里

读图目标：把“界面没反应”拆成可观察的阶段，避免一上来就怀疑模型或前端。

```mermaid
flowchart TD
  accTitle: ACK 后没有输出时的分段排查
  A([命令已返回 ACK]):::entry --> B{启动门已开}:::core
  B -->|否| C([检查启动阶段与失败日志]):::danger
  B -->|是| D{Outbox 已被领取}:::core
  D -->|否| E([检查 Worker 阻塞]):::warn
  D -->|是| F{事件已入库}:::core
  F -->|否| G([检查适配器 会话与围栏]):::danger
  F -->|是| H([检查订阅 游标与前端投影]):::warn
```

症状不同，责任方也不同。命令返回 ACK 只说明意图已提交，启动门未开时命令还在队列里；Outbox 没被领取时先看 `control` 或 `turns` 道是否被更早的 effect 占住；事件没入库时看适配器会话与写入围栏是否返回空；事件已入库但界面没变，则查订阅是否仍绑定在旧会话，以及缓存游标是否落后。每一步都应先读持久化状态，不要用日志时间戳猜顺序。

若 turn 已完成但看不到 checkpoint，先查 capture 行是 pending、running 还是 failed；failed 看 `last_error`，不要把 run 的 `completed` 改回运行中。具体重试分支未逐行展开，材料未说明。

### 迁移对照表：保留原则，替换载体

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 命令会被客户端重试 | `commandId` 唯一，重复请求返回原结果 | 单机可把回执换成内存幂等表，但崩溃后会丢失 | 并发提交同一命令，断言只提交一次，第二次返回第一次的序列 |
| Provider 调用慢且可能失败 | 决策与副作用分离，提交后再执行 | 不需要恢复时可直接调用，但要保留失败状态 | 在提交后、调用前杀进程，重启后断言待执行意图仍在 |
| 多个 Provider 能力不同 | 能力声明，缺失时降级或提前拒绝 | 单 Provider 可去掉能力矩阵，但仍不能假装支持回滚 | 让 Provider 不支持 rollback，断言文件系统未被修改 |
| Provider 进程会晚到或重启 | 写入时在事务内校验 attempt 与归属 | 简单单写者可用版本号 CAS 替代 attempt | 先写新 attempt，再提交旧 attempt，断言旧写入被拒 |
| 运行被备份恢复或日志裁剪 | 游标由日志身份与序列共同组成 | 永不恢复、永不裁剪时可只保留单调序号 | 更换日志 ID 后带旧游标续流，断言服务端返回快照 |
| Turn 完成不等于工作区已保存 | 把完成与 checkpoint 作为两个可观察里程碑 | 工作区很小且捕获同步完成时可合并展示 | 延迟 checkpoint 提交，断言期间新消息排队而不是复用旧快照 |
| 桌面应用内置服务端 | 窗口等待后端就绪，跨进程握手显式化 | 纯 Web 部署可省掉 Electron 与 bootstrap | 后端不发送 ready，断言窗口不创建且启动报错 |

这些原则的共同点是：==把无法回滚的外部动作转化为可查询、可重试、可拒绝的状态==。换数据库或消息系统时，仍要守住同事务提交意图、提交后执行副作用、写入前核对所有权。收窄到单进程小工具时，可以删掉事件重放与分道 worker，但不要删掉幂等键和失败可见性。

### 已知限制与核对边界

本文核对了编排、持久化、Provider 事件、连接恢复与桌面启动的核心路径；未逐函数核对全部 Provider 回调、MCP 工具注册、每条 WS scope 与 checkpoint 失败重试。超出证据处标为“材料未说明”。

## 参考来源

### 相关高星 GitHub 仓库

- [Effect-TS/effect](https://github.com/Effect-TS/effect)：T3 Code 用 `Context.Service`、`Layer`、`Stream`、`Deferred` 与 `Semaphore` 组织服务依赖、订阅和并发控制，阅读其服务与作用域文档有助于理解本文的类型边界。
- [agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol)：Agent Client Protocol 的规范与实现，对应 T3 Code 把多方 Agent 协议收敛到适配器边界的做法。
- [openai/codex](https://github.com/openai/codex)：一个具体的编码 Agent CLI，可作为理解原生会话、工具事件与能力差异的对照实现。
- [eventuate-tram/eventuate-tram-core](https://github.com/eventuate-tram/eventuate-tram-core)：事务性消息与 Outbox 思路的另一种实现，可用于比较“同事务写业务表与消息表”的工程取舍。

### 相关深度文章与官方资料

- [Transactional Outbox](https://microservices.io/patterns/data/transactional-outbox.html)：解释为何把数据库更新与消息发送放在同一事务中，以及独立消息中继如何避免双写不一致。
- [SQLite Write-Ahead Logging](https://www.sqlite.org/wal.html)：说明 WAL 的读写并发、检查点与备份恢复语义，帮助理解事件日志、游标身份与持久化边界。
- [Effect: Managing Services](https://effect.website/docs/v4/requirements-management/services)：官方文档对 Effect 服务与依赖注入的说明，可用于核对 `Context.Service` 与 `Layer` 的职责。
- [Effect: Semaphore](https://effect.website/docs/v4/concurrency/semaphore)：解释信号量如何串行化并发任务，对应客户端订阅与缓存写入互斥的实现基础。
- [Agent Client Protocol: Architecture](https://agentclientprotocol.com/get-started/architecture)：说明编辑器与 Agent 之间的协议分工，以及 MCP 在 ACP 体系中的位置。
