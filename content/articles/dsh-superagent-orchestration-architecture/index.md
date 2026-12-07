---
slug: dsh-superagent-orchestration-architecture
title: dsh-superagent 源码导读：触发器、工单与执行器的编排架构
summary: 以 deepseek-ai/dsh-superagent-prototype 的源码为中心，解析
  Source→Trigger→Eval→Ticket→Assignment 的编排架构、持久副作用队列、两层准入、事实回调协议与每 Ticket 独立
  Session 的执行模型。
topics:
  - kimi-code
tags:
  - coding-agent
  - workflow
  - setup
language: zh
status: published
access: free
published_at: 2026-12-07T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
    - https://github.com/deepseek-ai/dsh-superagent-prototype
  references:
    - https://deepwiki.com/deepseek-ai/dsh-superagent-prototype
  generated_at: 2026-12-07T07:59:43.489Z
---

一个团队真正需要的往往不是“再快一点的代码生成”，而是有人替它接住 Issue、PR 评论和 IM 里的请求，判断这件事该不该做、由谁做、做完把结果放回哪里。`dsh-superagent` 就是这样一个把“主动式编程 Agent”拆成可审计流程的研究原型：它监听 GitHub，可选监听 Feishu，把外部事件变成 Trigger，经过准入评估后变成 Ticket，再为每个 Ticket 启动独立的 DSH Session 去执行，最后把结果送回原对话。

本文以仓库 commit `6337fc8` 为准，重点回答三个问题：系统由哪些真实组件构成，一次请求如何跨组件流动，以及哪些机制体现了作者最关键的设计取舍。DeepWiki 的仓库概览用于定位线索；关键结论都回到源码与仓库文档核对，文末列出主要依据。

## 核心结论

- **它不是“更长的 Agent 循环”，而是一层事件编排器。** Source、Trigger、Thread、Eval、Decision、Mandate、Ticket、Assignment、Executor 各有明确职责；模型只出现在准入研判和执行两个边缘位置，核心生命周期由确定性代码控制。
- **最重要的工程取舍是“同步领域事务 + 持久副作用队列”。** Engine 在 SQLite 事务里改领域状态，同时把“要做的外部动作”写进 `effect` 表；事务提交后才由 Effects 执行。这样既避免“状态已改、消息没发”，也让崩溃后的工作可以继续。
- **授权被拆成两层。** 第一层是确定性的 gate：谁在允许列表里、是否 @ 了 Agent、是否在已订阅的 Thread 里；第二层才是模型评估。显式请求与推断候选走不同路径，`auto` 模式只影响推断候选，不会把任意文本变成授权。
- **Ticket 的状态独立于 DSH Session。** Executor 通过 `assignmentStarted`、`inputsDelivered`、`inputsRead`、`turnEnded`、`report` 等“事实回调”推进 Ticket，而不是让 Ticket 直接跟随 Session 的 running/idle。这让重启、换执行器、恢复中断成为可能。
- **隔离是逻辑隔离，不是安全隔离。** 每个 Ticket 有独立 Session 和目录，但它们都运行在同一个 DSH profile 进程里，以操作者 OS 用户身份、`danger-full-access` 权限执行。真正的隔离要靠独立 OS 账号或容器。
- **适用边界很明确。** 单 GitHub 仓库、团队级允许列表、愿意维护规则和 Prompt、能接受轮询延迟的场景很合适；多仓库、多租户、强隔离、要求 Webhook 实时性的场景不适合当前原型。

## 背景：为什么需要一个“编排层”

`dsh-superagent` 的 README 把它定义为“面向一个 GitHub 仓库的主动式编程 Agent”，以 DeepSeek Harness（DSH）bundle 的形式运行：它监听 GitHub，可选监听 Feishu；当允许的人请求工作时，它开一个工作项，在独立的 Agent Session 和目录里执行，再回到原对话回复，例如给出一个 Pull Request。项目同时明确标注这是研究原型，不是官方产品，也不是生产就绪软件。

它要解决的问题不是“如何让模型写代码”，而是下面这组更接近团队协作的问题：

- **入口分散。** 请求可能来自 Issue、PR 评论、代码审查评论、CI 失败，或者 Feishu 群聊。
- **权限复杂。** 谁能发起工作、谁只能提供上下文、机器人能不能触发、什么情况下可以“主动”做事，需要可审计的规则。
- **执行异步。** 一次请求可能运行几分钟到几十分钟，期间会收到新消息、CI 结果、人工追问，不能用一个同步 HTTP 请求串起来。
- **注意力稀缺。** 项目文档反复强调“尽可能少占用人的注意力”：只在被请求或被书面规则允许时行动，只在人必须行动或能使用结果时说话。
- **失败是常态。** 模型超时、网络中断、宿主重启、CLI 登录失效、频道消息发不出去，都必须有明确的恢复路径。

因此，这个项目的核心不是某个 Agent 框架，而是一套围绕 DSH 的“外骨骼”：DSH 提供 Session、工具、模型、持久化和工作区；`dsh-superagent` 提供事件入口、授权、工单生命周期、执行器调度、频道回复和管理面板。

一个典型场景是：团队成员在 Issue 里评论 `@agent 修复这个颜色问题`。GitHub Source 在下一次轮询时把评论变成 Trigger；Intake 把它记录到对应的 Thread，并判断有没有 Ticket 已经拥有这条消息；没有的话进入 Eval，主 Session 收到候选卡片并决定接单；接单后创建 Ticket、Mandate 和第一个 Assignment；Executor 为这个 Ticket 准备工作目录、启动 `worker-<ticketId>` Session，把任务和上下文投递进去；Worker 完成后报告 `ready`，主 Session 通过 `orchestrator_reply` 把结果发回 Issue，或者由 Worker 直接开 PR。面板则把“等待人工回答”“等待 review”“失败待重试”的 Ticket 排在最前面。

## 深入分析

### 1. 全局架构：一个进程里的编排层

先看静态关系。下图把运行组件、外部依赖和状态位置放在一张图里；读图时重点关注三件事：谁写 SQLite、谁在事务内登记副作用、Worker Session 与插件是否在同一个进程边界内。

```mermaid
flowchart TD
  accTitle: dsh-superagent 全局组件与边界
  subgraph P["DSH profile 进程"]
    RT["Runtime<br/>组合根与生命周期"]
    PA["Passes<br/>2 秒轮询"]
    EN["Engine<br/>同步领域事务"]
    EF["Effects<br/>持久副作用队列"]
    SE["Sessions<br/>Session 装饰与投递"]
    EX["DshExecutor<br/>槽位与目录"]
    OB["Outbox<br/>回执与顺序"]
    AS["MasterAssessor<br/>候选投递"]
    ST[("SQLite<br/>orchestrator.sqlite")]
  end
  SRC["Source 插件<br/>GitHub / Feishu"]
  MS["主 Session"]
  WS["Worker Session<br/>worker-TICKET"]
  EXT["外部依赖<br/>gh / lark-cli / 模型"]
  WD["工作目录<br/>stateDir/work"]
  SRC -->|"Trigger"| RT
  RT --> PA
  PA --> EN
  EN --> ST
  EN -->|"事务内 enqueue"| EF
  EF --> EX
  EF --> OB
  EF --> AS
  RT --> SE
  SE --> MS
  SE --> WS
  MS -->|"工具命令"| EN
  WS -->|"工具与报告"| EX
  EX -->|"事实回调"| EN
  EX --> WD
  AS --> MS
  OB --> SRC
  SRC --> EXT
```

这张图里最容易被误读的是“Executor”和“Worker Session”。它们不是两个操作系统进程：`DshExecutor` 是插件里的调度类，Worker Session 是 DSH 宿主里的一个 Agent 会话；二者与插件同处一个 DSH profile 进程。真正的外部进程只有 `gh`、`lark-cli`、prepare 命令等子进程，以及模型提供方的网络调用。

#### 1.1 组件与目录映射

| 目录或包 | 运行组件 | 主要职责 | 依赖方向与边界 |
|---|---|---|---|
| `src/index.ts` | Cordis 插件入口 | 声明插件名、注入的 DSH 服务，构造 `Runtime`，等待 `runtime.ready` | DSH Host → 插件 |
| `src/app/runtime.ts` | `Runtime` | 组合根：锁目录、开 Store、组装所有部件、启动/关闭 | 构造所有组件；通过窄接口暴露 `SourceHost` |
| `src/core/*` | `Engine` 与 `Intake`、`Evals`、`Tickets`、`Assignments`、`Replies` | 领域规则、命令事务、状态机 | 只依赖 `Repositories`、`Policy`、`SourceScope`、`Assessor`、`Executor`、`Outbox` 等端口，不做 I/O |
| `src/app/store.ts` | `Store` | SQLite schema、领域仓储、读查询、KV、Outbox 回执 | Engine 写领域聚合；Source 写自己的 `meta` 与游标 |
| `src/app/effects.ts` | `Effects` | 持久副作用队列、并发限制、退避重试、健康状态 | 被 Engine 的端口在事务内调用；提交后执行 handler |
| `src/app/passes.ts` | `Passes` | 2 秒定时器、接收 Trigger、驱动 `evaluateDue` | Engine ↔ Effects |
| `src/app/sessions.ts` | `Sessions` | 创建/装饰 DSH Agent，注册提示词、工具、技能，幂等投递 | DSH `sessionController`、`agents`、`sessionPersistence` |
| `src/app/outbox.ts` | `Outbox` | 回执、每 Ticket/会话的顺序、通过 Source 发送 | `SourceRegistry` + `Effects` |
| `src/app/assessment.ts` | `MasterAssessor` | 候选卡片投递、受限上下文读取、评估决策 | 主 Session ↔ Engine |
| `src/executor/dsh.ts` | `DshExecutor` | 每 Ticket 的 Session/目录、槽位、启动、投递、恢复 | Engine + Sessions + 文件系统 + 子进程 |
| `src/sources/*` | Source 插件 | `SourceKind` 契约、GitHub/Feishu 适配、轮询、上下文读取、频道发送 | 只通过 `SourceHost` / `SourceContext` 访问应用 |
| `src/client/*` | 管理面板 | Overview、Source、Trigger、Eval、Ticket、Settings、Prompts | 只通过本地 HTTP API |
| `src/infra/*` | 基础设施 | CLI 调用、执行环境、健康板、路径、文本处理 | 被适配器使用 |
| `prompts/*`、`skills/*` | 模型指令 | 主 Session / Worker 的提示词段落与技能 | 由 `Sessions` 注入 |
| `cordis.patch.yml` | Bundle patch | 插入主插件、GitHub Source、可选 Feishu Source，以及两个 Agent preset | DSH profile 加载 |

这张表对应的是“目录到组件”的映射，不是简单的文件清单。比如 `src/app` 里既有 Store 这种状态适配器，也有 Effects、Passes 这种运行时基础设施，还有 Outbox、Sessions、Assessment 这种边界适配器；它们共同把 `src/core` 的纯领域逻辑托起来。

#### 1.2 依赖方向：领域核心不向下依赖适配器

项目文档把依赖规则写得很明确：`src/core` 不做 I/O，`src/sources` 不导入 `src/app`；每个类接收一个只包含自己所需方法的窄接口，通常是其他类的 `Pick` 类型。`Runtime` 只通过 `SourceHost` 暴露给 Source 插件，主 Session 和 Worker 拿到的也是按角色裁剪过的 `EngineForMainSession`、`EngineForExecutor` 等接口。

这带来两个直接结果：

- **领域层可测试。** `tests/core-engine.spec.ts` 用内存仓储跑领域规则，不需要 SQLite、DSH 或网络。
- **适配器可以替换。** Executor、Assessor、Outbox 都是端口；DSH 只是当前实现，不是领域模型的一部分。

但依赖并不是单向瀑布。Assessor 和 Executor 需要回调 Engine 来报告事实，Engine 又需要它们来投递候选或启动 Assignment。`Runtime` 用 getter 解决构造顺序：

```ts
this.executor = new DshExecutor({ ..., get engine() { return runtime.engine }, ... })
this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, ... })
```

这样既避免循环构造，也没有让 `src/core` 直接依赖运行时。读源码时可以把 `Runtime` 当成“接线板”，把 `Engine` 当成“唯一写领域状态的事务入口”。

#### 1.3 运行边界与状态位置

| 状态 | 位置 | 写入者 | 生命周期 |
|---|---|---|---|
| Trigger、Thread、Ticket、Decision、Assignment | `orchestrator.sqlite` 的 `trigger`、`thread`、`ticket`、`decision` 等表 | Engine | 持久；当前版本不删除旧记录 |
| 副作用队列 | `effect` 表 | Effects / Engine 端口 | 持久；成功即删除，失败保留并退避 |
| 频道回执 | `outbox` 表 | Outbox | 持久；`pending`、`sent`、`dropped` |
| 设置、Prompt 版本、Source 游标 | `kv` 表 | Settings / Prompts / Sources | 持久 |
| 主 Session / Worker Session 历史与 inbox | DSH 的 session persistence | Sessions / DSH | 持久；由 DSH 管理 |
| Ticket 工作目录 | `stateDir/work/<ticket>` 或配置的 `executor.directory` | prepare 命令 / Worker | 持久 |
| Eval 读取缓存、Source 链接缓存 | 进程内存 | MasterAssessor / Runtime | 重启丢失 |
| 单实例锁 | `stateDir` 目录锁 | `proper-lockfile` | 进程生命周期 |

`Runtime` 在打开数据库之前先 `mkdirSync(stateDir)` 并 `lockSync`，防止另一个进程同时迁移或写入同一个 state directory。数据库使用 WAL 和 `synchronous=FULL`，`Store` 负责 schema 11 的建表与从 schema 10 的一次性迁移。`effect`、`outbox`、`ticket`、`thread` 上还有生成列和部分索引，让 Passes 只扫描“活跃工作”，而不是每次全表扫描。

外部依赖可以分成四类：

- **DSH 宿主**：Agent、Session、工具注册、系统提示词、技能、工作区、模型目录、subprocess。
- **GitHub**：通过 Agent 账号的 `gh` 包装脚本读写 Issue、PR、评论、CI。
- **Feishu（可选）**：通过 `lark-cli` 包装脚本接收事件、读历史、发消息。
- **执行环境**：Node.js 22.19+/24、pnpm、git、tmux、Python 3.8+，以及一个可用的模型提供方。

#### 1.4 仓库地图

下图把目录关系压缩成“入口 → 组合根 → 四类适配器 → 状态”的短连接图，适合先建立方向感，再回到具体文件。

```mermaid
flowchart LR
  accTitle: 仓库目录到运行组件
  PATCH["cordis.patch.yml<br/>插件与 preset"] --> IDX["src/index.ts<br/>插件入口"]
  IDX --> RT["src/app/runtime.ts<br/>组合根"]
  RT --> CORE["src/core<br/>Engine 与领域规则"]
  RT --> APP["src/app<br/>Store / Effects / Passes / Outbox / Sessions"]
  RT --> SRC["src/sources<br/>SourceKind / Registry / GitHub / Feishu"]
  RT --> EXE["src/executor/dsh.ts<br/>Worker 执行"]
  APP --> DB[("SQLite")]
  CLI["src/client<br/>管理面板"] --> HTTP["src/app/http.ts<br/>本地 API"]
  HTTP --> RT
  PROMPT["prompts / skills<br/>模型指令"] --> APP
  INFRA["src/infra<br/>CLI / 环境 / health"] --> SRC
  INFRA --> EXE
```

### 2. 五条核心链路

下面五张时序图分别覆盖启动、请求接入、接单到启动、工具回调与结果回复、重启恢复。它们不是“所有可能路径”的枚举，而是五条最能解释系统行为的真实链路。这个项目没有 token 级的流式输出；它所说的“异步”主要体现在 GitHub 轮询、DSH Session 事件回调和持久副作用队列上。

#### 2.1 启动：先锁目录，再开数据库，最后才开循环

读图目标：看清“为什么 setup 未完成时插件仍然活着，但后台循环不启动”。

```mermaid
sequenceDiagram
  accTitle: 启动与就绪
  participant H as DSH Host
  participant R as Runtime
  participant S as Setup
  participant D as Store
  participant X as Sessions
  participant E as DshExecutor
  participant P as Passes
  participant F as Effects
  H->>R: new Runtime(ctx, machine, restart)
  R->>R: mkdir + lock stateDir
  R->>D: open orchestrator.sqlite
  R->>R: 构造 Sources / Engine / ...
  R->>R: initialize()
  R->>R: registerHttp()
  R->>S: run(settings)
  alt setup 未完成
    S-->>R: false
    R-->>H: health = paused / setupPending
  else setup 完成
    S-->>R: true
    R->>X: install(); ensure(masterId)
    R->>E: install(); resume()
    R->>P: start()
    R->>F: start()
    R-->>H: health = ready
  end
```

`Runtime` 构造函数先创建 state directory 并加锁，再打开 `Store`。这个顺序很关键：如果先打开数据库再加锁，两个进程可能同时执行 schema 迁移。锁失败或数据库打开失败时，构造函数会关闭已打开的 Store 并释放锁，避免“进程还活着但目录被锁死”。

`initialize()` 的第一件事是注册管理 HTTP 路由，而不是运行 setup。这样即使 setup 失败，操作者仍然可以通过面板看到缺失项并修复。`setup.run(settings)` 会探测 GitHub CLI、Feishu bot、仓库权限，写入 Worker 的执行环境和命令 shim；失败时只记录 `SetupProblem`，`Runtime` 把健康状态设为 `paused/setupPending` 并返回。`apply()` 仍然会 `await runtime.ready` 成功，所以插件保持挂载，但 `Passes.pump`、launch、delivery、assessment、reply 等都会因为 `paused()` 为真而不启动或限制为 0。

只有 setup 成功后，才依次安装 Sessions/Executor hooks、确保主 Session 存在、同步可同步的 Source Policy、调用 `executor.resume()`、启动 Passes 与 Effects。这里的顺序也有含义：先恢复中断的 Assignment，再开新循环；先启动 Passes，再启动 Effects，避免队列在引擎还没准备好时被消费。

关闭路径同样值得注意：设置 `closingFlag`，停止 Passes，取消主 Session 和所有 Worker Session 的 turn（`keepInbox: true`），等待 Passes、Effects drain、Agent idle，再 `executor.shutdown()` 停掉后台任务，最后 flush Session persistence、恢复进程环境、关闭 Store、释放目录锁。它不会强制杀死进程，也不会碰其他 profile 的 tmux 会话。

#### 2.2 请求接入：轮询 Source 如何变成候选

读图目标：看清一个 GitHub 事件从 Source 到主 Session 候选卡片之间，哪些步骤在事务内、哪些步骤在事务后。

```mermaid
sequenceDiagram
  accTitle: 从 GitHub 事件到候选
  participant G as GitHub Source
  participant C as SourceContext
  participant P as Passes
  participant E as Engine
  participant V as Evals
  participant A as MasterAssessor
  participant M as 主 Session
  participant F as Effects
  G->>C: receive(trigger)
  C->>P: Runtime.receive
  P->>E: Engine.receive (atomic)
  E->>E: Intake 去重 / 线程 / 扇出
  alt 没有 Ticket 拥有
    E->>V: queueForEval
  else 已由 Ticket 决定
    E-->>P: 留给 Ticket
  end
  P->>P: request()
  P->>E: evaluateDue()
  E->>V: start(thread)
  V->>V: gate + strongest
  V->>A: request(candidate)
  A->>F: enqueue assessment
  F->>A: run
  A->>M: deliver candidate card
  M-->>A: Session 接收并 flush
  A->>E: candidateDelivered(evalId)
```

GitHub Source 的 `watch` 会先等 `ctx.ready`，确认 setup 完成；未完成时报告 `paused/setupPending` 并返回，不开始轮询。轮询一轮包括通知、仓库级事件流、打开 Ticket 的 PR、已订阅 Thread；每个 Issue、PR、Thread 的读取独立失败，单次失败不会让整轮静默。读到的评论、Issue、PR、CI 转换被 `github-trigger.ts` 归一化成 `Trigger`，再通过 `SourceContext.receive` 进入应用。

`Runtime.receive` 只是把 Trigger 转给 `Passes.receive`；`Passes.receive` 调用 `Engine.receive`，如果结果是 `stored`，立即请求一次 pass，同时 2 秒定时器也会兜底。`Engine.receive` 用 `repo.atomic` 包住 `Intake.receive`，保证“存 Trigger、更新 Thread、扇出 Input、记录 disposition、入 Eval 队列”要么一起成功，要么一起回滚。

`Intake.receive` 的关键判断是：

1. **去重**：同一个 Trigger ID 只存一次。
2. **SourceScope 过滤**：`scope(trigger).listened` 为假时，记录 `filtered` disposition 并返回。
3. **Thread 关联**：每个 Trigger 至少属于一个 Thread；更新 `lastAt`、`correlated`，并把 Trigger 写入 Thread 时间线。
4. **订阅扇出**：对每个 Thread 的 subscriptions，把 Trigger 作为 Input 加到 Ticket；只有“人类写的、非 context-only、且 Ticket 不是被人停掉的”消息才允许唤醒已结束的 Ticket。
5. **决定谁来判断**：`owners(trigger)` 返回仍拥有这条人类 follow-up 的 Ticket；如果没有任何 Ticket 拥有，才 `queueForEval`。机器人消息和 CI 不受这个保护，会独立进入 Eval。

这就是为什么“同一条评论”可能有两种命运：如果它落在某个 Ticket 的 Thread 上，并且那个 Ticket 还活着，它由 Ticket 的 Worker 决定；否则它成为主 Session 的候选。这个规则把“继续已有工作”和“是否开始新工作”分开了。

`evaluateDue` 只做三件事：处理已到期 Eval、唤醒处理暂停期间收到人类消息的已结束 Ticket、启动有排队 Trigger 且不在评估中的 Thread。每个 Thread 同时最多一个 Eval；评估期间到达的 Trigger 留在 `pending`，合并成下一批。`Evals.start` 对批次里的每个 Trigger 跑 gate，选最强的一个作为 `primary`，生成 `Evaluation` 并调用 `assessor.request`。`MasterAssessor.request` 并不直接投递，而是 `effects.enqueue('assessment', ...)`；真正把候选卡片送进主 Session 的是 Effects 的 handler。

这里有一个容易忽略的细节：**Eval 的 deadline 不是从 `start` 开始算，而是从候选卡片送达主 Session 开始算。** `MasterAssessor` 的 handler 先 `deliver`，再调用 `engine.candidateDelivered(evalId)`；`Evals.delivered` 此时才设置 `deadline = now + evalTimeoutMs`。这样主 Session 忙、候选排队时，不会白白消耗评估时间。反过来，如果候选一直送不到，Eval 永远不会过期——这是“不丢请求”的取舍。

#### 2.3 接单到启动：一次 accept 的跨组件事务

读图目标：看清“接单”不是一个 HTTP 动作，而是一串在同一个事务里写下的领域事实和待执行副作用。

```mermaid
sequenceDiagram
  accTitle: 从接单到 Worker 启动
  participant M as 主 Session
  participant R as orchestrator_route
  participant E as Engine
  participant T as Tickets
  participant O as Outbox
  participant X as DshExecutor
  participant S as Sessions
  participant W as Worker Session
  M->>R: accept trigger
  R->>E: decide(triggerId, accept)
  E->>T: create(ticket, mandate, ...)
  T->>T: Mandate / Assignment / Subscriptions
  T->>O: acknowledgeAccepted
  O->>O: receipt + reply effect
  T->>X: start(ticket, assignment)
  X->>X: enqueue launch
  E-->>R: Decision
  R-->>M: ticket card
  X->>X: reserve slot + prepareDirectory
  X->>S: ensure(worker-TICKET)
  X->>S: prompt(assignment, queue)
  S->>W: followup / inbox
  X->>E: assignmentStarted
  E->>X: delivery effect
  X->>W: Input
```

主 Session 的 `orchestrator_route` 接受 1–20 个决策项，每项可以是 `accept`、`attach`、`stop`、`ignore`。每个 `accept` 都作为独立的 Engine 命令执行，所以一个非法项不会阻止其他项；返回值里会保留每个 item 的 `trigger_id`、`kind` 和拒绝原因。

`Engine.decide` 把请求交给 `Evals.decide`。后者先检查 Trigger 是否未知、`evalId` 是否已经结束、这条 Trigger 是否已经创建过 Ticket、是否仍由某个 Worker 拥有。对于 `accept`，它构造 `Mandate`：

- `strength`：`explicit` 或 `inferred`
- `policyVersion`：做出判断时的 Policy 版本
- `basis`：gate 记录的来源、范围、发送者、命中的规则
- `actor`：发起人的 Source 身份
- `scope`：这次接单允许的工作范围

然后 `Evals.accept` 生成 Decision，并调用 `Tickets.create`。`Tickets.create` 在同一个事务里完成：

- 用 `prepareTicket` 钩子让 `DshExecutor.prepare` 生成短名、目录和 assignment 文本；
- 创建第一个 `Assignment`（`pending`）；
- 把 Ticket 订阅到 Trigger 的所有 Thread；
- 如果 accept 带了 acknowledgement，调用 `Replies.acknowledgeAccepted`，由 Outbox 写回执并入 `reply` 队列；
- 调用 `executor.start`，由 `DshExecutor.start` 入 `launch` 队列；
- 发出 `ticket.created` 事件。

因此，`launch` 和 `reply` 都不是在事务里直接执行的，而是事务提交后由 Effects 消费。`Tickets.create` 返回后，`orchestrator_route` 再把 Ticket 卡片返回主 Session。

`launch` handler 的执行顺序是：检查 Ticket 仍然 open、Assignment 仍是最新且仍为 `pending`；调用 `WorkerSlots.reserve` 占槽；如果工作目录不存在，运行 `prepare` 命令（默认是 `sh -c`，10 分钟超时，在父目录执行）；用 `Sessions.ensure` 创建或复用 `worker-<ticketId>` Session；清掉 inbox 里可能残留的同 requestId 消息；把 assignment 文本和源 Trigger 卡片作为第一条消息投递；在消息被接收时和 flush 后各报告一次 `assignmentStarted`。最后这一步重复调用同一个 Assignment 的状态更新，不会创建新 Assignment，但事件可能重复发出，消费方需要容忍。

`prepare` 命令失败会抛 `PrepareFailed`，Ticket 被标记 `failed`，**不会自动重试**。原因是“目录已存在”会被视为已经准备好；如果失败命令留下了半个目录，自动重试可能把残留物当成准备好的工作区。这是“失败恢复”里少见的保守选择：宁可等人，也不在不确定的目录上继续。

#### 2.4 工具回调：Worker 报告如何回到主 Session 和频道

读图目标：看清 Worker 的工具调用、Engine 的事实记录、主 Session 的转述和 Outbox 的最终发送之间，为什么需要四层而不是一层。

```mermaid
sequenceDiagram
  accTitle: Worker 报告、主 Session 回复与频道发送
  participant W as Worker Session
  participant T as orchestrator_report
  participant E as Engine
  participant A as Assignments
  participant S as Sessions
  participant M as 主 Session
  participant O as Outbox
  participant G as SourceRegistry / GitHub
  W->>T: report ready / attention
  T->>E: report(ticketId, report)
  E->>A: Assignments.report
  A->>A: 记录 report / attention
  alt ready 且没有 follow 线程
    A->>A: 结束 Ticket 为 completed
  else 仍有 follow 线程未完成
    A->>A: 保持 open，等待 followsDone
  end
  T->>S: relay(reportRelay)
  S->>M: steer worker_report / worker_attention
  M->>E: reply(result / answer / attention)
  E->>O: send(message)
  O->>O: receipt + reply effect
  O->>G: channel send
  G-->>O: sent / gone
```

Worker 的默认工具面只有六个应用工具：`orchestrator_read`、`orchestrator_ack`、`orchestrator_report`、`orchestrator_thread_unrelated`、`orchestrator_thread_follow`、`orchestrator_trigger_handback`。它没有“直接给频道发结果”的工具；结果、回答和 attention 走主 Session 的 `orchestrator_reply`。唯一的直接写频道是 `orchestrator_ack`：它调用 `Engine.reply({ purpose: 'acknowledgement' })`，由 Outbox 排队。

`orchestrator_report` 的处理顺序很值得注意：

1. 重新读取 Ticket，确认仍然 open；否则直接报错，防止 Worker 在 Ticket 结束后继续动外部状态。
2. 如果给了 `pr_number`，先 `readPull`，再尝试 `claimPull`；PR 归属规则不通过就拒绝整个报告。
3. 在 `host.store.atomic` 里调用 `Engine.report`，把报告、attention、answers 和随后的 relay 放在同一个事务里。这样“报告已记录”和“主 Session 会收到通知”不会一半成功一半失败。
4. `Assignments.report` 记录 `assignment.report`，处理 attention 的创建/替换/清除；`blocked` 或 `failed` 会暂时扣住自动 Input；`ready` 在没有 follow 线程时直接把 Ticket 结束为 `completed`，有 follow 线程时则等 `followsDone`；`dropped` 结束为 `dropped` 或 PR 的最终结果。
5. `reportRelay` 决定是否通知主 Session：`progress` 且没有 `answers` 的报告留在 Ticket 上；attention 产生 `worker_attention`；其他状态产生 `worker_report`。
6. 主 Session 看到 relay 后，决定是否调用 `orchestrator_reply`。`Replies.reply` 会检查 purpose 的规则：`result` 只允许 `ready`、`completed`、`merged`、`dropped`；`answer` 必须对应一个人类问题；`attention` 必须匹配当前 Ticket 的 attention 文本。然后 `Outbox.send` 写回执、入 `reply` 队列。
7. `reply` handler 检查 Source 是否启用、同一 Ticket/会话是否有更早的待发消息、频道是否仍可回复；通过后调用 `SourceRegistry.send`，把 `sent`/`gone` 结算到回执。

这里的设计取舍是：**Worker 不直接拥有“对人说话”的权力。** 它只能报告事实，由主 Session 统一决定如何措辞、发到哪里。这减少了重复消息和越权发言，但也意味着结果回复多了一次主 Session 调度；如果主 Session 忙，回复会延迟。

#### 2.5 失败恢复：中断的 Assignment 与新启动的边界

读图目标：看清“重启”不是简单地把所有 Worker 重新跑一遍，而是按 Assignment 的既定状态分流。

```mermaid
sequenceDiagram
  accTitle: 重启后的 Assignment 恢复
  participant R as Runtime
  participant X as DshExecutor
  participant S as Sessions
  participant E as Engine
  participant A as Assignments
  participant T as Tickets
  R->>X: resume()
  loop 每个 open Ticket，按创建时间
    X->>X: 读取 running / latest Assignment
    alt 存在 running Assignment
      X->>S: cancel(keepInbox)
      X->>E: assignmentInterrupted
      E->>A: interrupted
      A->>T: 读取 report 与 deliveredAt
      alt 已 settled 且没有更新 Input
        T-->>A: 保留 Session，补投未送达 Input
      else 运行中或报告后有新 Input
        T->>T: restart + recovery note
        T->>X: start(new assignment)
      end
    else latest 为 pending 且不等待人
      X->>X: start(ticket, latest)
    end
  end
```

`DshExecutor.resume()` 只遍历 open Ticket，按 `createdAt` 从旧到新处理。对 running Assignment，它先取消当前 Agent turn（`keepInbox: true`），再停掉该 Ticket 的后台 shell job 和 subagent，最后调用 `Engine.assignmentInterrupted`。`Assignments.interrupted` 的判断是：

- 取当前 running Assignment 的 `report` 和 `deliveredAt`；
- `busy = deliveredAt >= report.at`，表示报告之后又有 Input 送达；
- 如果 report 是 `waiting`、`ready`、`blocked`、`failed` 且不 busy，说明 Worker 已经在一个稳定状态，保留 Session，只补投尚未送达的 Input；
- 否则调用 `Tickets.restart`，结束旧 Assignment，把未读的 Trigger Input 放回队首，创建新 Assignment，并追加一条 recovery note，要求 Worker 先检查 worktree、git 历史和 GitHub 状态，不要重复已完成的外部操作。

对于 latest 为 `pending` 的 Ticket，只要不是 `waitsForPerson`，就重新入 `launch` 队列。`waitsForPerson` 的定义是“最新 Assignment 报告了 blocked/failed，且此后没有新的人类消息”；在这种状态下，自动 Input 和失败的 launch 都会被扣住，直到人来处理或显式 retry。

其余失败路径分层处理：

- **Effect 失败**：普通错误按 2 秒起步、指数退避到 60 秒；`reply` 是 5 秒到 300 秒；`launch` 是 5 秒到 300 秒。
- **临时性模型/网络错误**：launch 或 Worker turn 识别 408、429、5xx、连接重置等，最多重试 3 次；Worker turn 的间隔是 15、30、60 秒。
- **`Later`**：表示“现在不能做”，例如暂停、没有槽位、Source 未安装、前面还有同会话消息；它只延迟，不增加失败计数。
- **prepare 失败**：直接标记 failed，不自动重试。
- **频道消息**：Source 关闭时等待；频道被忽略时 `channelIgnored`；目标永久不存在时 `channelGone`；同一 Ticket 同一会话的较早消息未完成时，后面的消息等待。

这套恢复逻辑的核心不是“保证只执行一次”，而是“保证状态可解释、重复执行有守卫”。后文会看到，守卫主要来自 Assignment 身份、消息 requestId、Outbox 回执和 Effect 的 `seq + generation`。

### 机制：事务内写意图，提交后执行副作用

读图目标：看清“领域状态”和“外部动作”如何在同一个事务里登记，又如何在提交后分开执行。

```mermaid
flowchart TD
  accTitle: 事务内登记与提交后执行
  CMD["Engine 命令"] --> TX["repo.atomic 事务"]
  TX --> AGG["写领域聚合"]
  TX --> Q["effect 表<br/>kind + key + payload"]
  TX --> COMMIT["commit"]
  COMMIT --> DISP["Effects.dispatch"]
  DISP --> LAUNCH["launch → DshExecutor"]
  DISP --> REPLY["reply → Outbox"]
  DISP --> ASSESS["assessment → MasterAssessor"]
  DISP --> RELAY["relay / notice → Sessions"]
  LAUNCH --> OK["成功：删除行"]
  LAUNCH --> RETRY["失败：attempts+1<br/>指数退避"]
  RETRY --> DISP
  LAUNCH --> LATER["Later：延迟，不计数"]
```

这是整个项目最值得借鉴的机制，也是理解所有“异步”行为的钥匙。

`Engine` 的方法都是同步的，每个命令用 `repo.atomic` 包住。端口调用（`executor.start`、`outbox.send`、`assessor.request`）并不直接做 I/O，而是调用 `Effects.enqueue`，把 `kind`、`key`、`payload` 写进 `effect` 表。`enqueue` 是一个 upsert：

- 同一个 `kind + key` 只有一行；
- 重复入队会替换 payload、`generation + 1`、`attempts` 归零、`due` 立即到期；
- 但 `seq` 不变，所以它在队列里的位置不变；
- 旧的一次执行如果还在跑，完成时会用 `kind/key/seq/generation` 匹配，不会误删新 payload。

`Effects` 在微任务里 `dispatch`，因此 `enqueue` 返回后，当前同步事务已经提交；如果事务回滚，`effect` 行也一起消失。`dispatch` 按 kind 处理：

- `assessment`：并发 4，暂停时为 0；
- `launch`：并发数等于当前空闲 Worker 槽；
- `delivery`：并发 4；
- `relay`、`notice`：有序，实际并发 1；
- `reply`：并发 1，暂停时为 0。

失败时，普通错误按 `retry[0] * 2^attempts` 退避，上限 `retry[1]`；`Later` 只把 `due` 推到 `now + retry[0]`，不增加 `attempts`。每一类 effect 在健康板上有一个条目，连续失败达到阈值（`FAILURES_BEFORE_ERROR = 3`）就报 `error`，成功一次后恢复。

这个机制的代价是**至少一次执行**，不是 exactly-once。重复执行可能来自：Effect 执行成功但删除行之前崩溃、Source 重复投递、Worker 重复报告、主 Session 重试工具调用。因此每个 handler 都必须自带守卫：

- `launch` 检查 Ticket 是否仍 open、Assignment 是否仍是最新且为 `pending`；
- `reply` 用 Outbox 回执的确定性 ID 去重，并用 `behind` 保证同一会话顺序；
- `assessment` 用 `candidate.evalId` 比对，候选已经被替换就直接返回；
- `relay`/`notice` 用 requestId 和 `AgentDelivery` 的历史扫描去重；
- `delivery` 每投一条都重新读 Ticket，Ticket 结束或 Assignment 换人就停止。

另一个代价是**队列会增长**。当前版本没有对 `effect` 历史做定期清理；成功的行会删除，但失败或长期等待的行会保留。`trigger`、`decision`、`outbox`、`kv` 也是只增不减。对长期运行的部署来说，备份、监控和未来的保留策略是必须的。

### 机制：Thread 串行 Eval 与两层准入

读图目标：看清一个 Thread 的 Trigger 如何排队、何时进入评估、何时被判定为不可用，以及暂停和 Policy 变更如何影响它。

```mermaid
stateDiagram-v2
  accTitle: Thread 内 Eval 的生命周期
  state "排队" as Queued
  state "评估中" as Evaluating
  state "评估中（候选已送达）" as Delivered
  state "已决定" as Decided
  state "已忽略" as Ignored
  state "不可用" as Unavailable
  [*] --> Queued: Trigger 入队
  Queued --> Ignored: gate 拒绝或批次已被接受
  Queued --> Evaluating: pass 启动且 gate 通过
  Evaluating --> Delivered: candidate 进入主 Session
  Delivered --> Decided: accept / stop / ignore
  Delivered --> Expired: 超过 deadline
  Expired --> Queued: 前两次重排
  Expired --> Unavailable: 第三次
  Evaluating --> Queued: Policy 版本变化
  Delivered --> Queued: Policy 版本变化
  Decided --> [*]
  Ignored --> [*]
  Unavailable --> [*]
  note right of Evaluating
    暂停时记录 pausedAt
    恢复后 deadline 顺延
  end note
```

Thread 是 Eval 的并发单位。一个 Thread 同时最多一个 `evaluating`，其余 Trigger 留在 `pending`；评估期间到达的 Trigger 不丢，而是合并成下一批。这个选择牺牲了同一 Thread 的并行度，换来一致的上下文和顺序决策：如果两条评论几乎同时到达，系统不会用两个互相不知道对方存在的 Eval 分别接单。

`Evals.start` 的步骤可以概括为：

1. 如果 `pending` 里有仍被 Ticket Worker 拥有的 follow-up（旧版本可能留下），把它们移出队列并发出 `trigger.followup`，不产生 Decision。
2. 用 `accepted(thread.key)` 找出已经创建过 Ticket 的 Trigger；这些 Trigger 不能再给新 Eval 提供授权，也不能重复开 Ticket。
3. 对剩余每个 Trigger 跑 `policy.gate`，收集 `admissible`、`strength`、`basis`；不可接受的记录 reason；可接受的按“explicit 优先、同强度取更晚”选 `primary`。
4. 如果一个可接受的都没有，整批 `ignore` 并记录原因。
5. 否则创建 `Evaluation`，写入 `thread.evaluating`，清空 `pending`，给每个 Trigger 的 disposition 写上 `evalId`，发出 `eval.started`，调用 `assessor.request`。

Gate 是确定性的第一层：

- 允许列表里的人直接 @ Agent：`explicit`，basis 为 `addressed`。
- 允许列表里的人在没有 @ 的 Thread 里 follow-up：通常是 `explicit`；未列的人则可能是 `inferred`，取决于准入表和 accept mode。
- 非人类消息：只有 Source bot 列表里的机器人能产生 `inferred` 候选，其他机器人不接收。
- 未 @ 的消息只有在 Source 明确“接收全部消息”的范围内才进入准入表；否则直接忽略。

第二层是模型评估。`MasterAssessor` 把候选卡片投递给主 Session，主 Session 通过 `orchestrator_eval` 读取有界上下文，通过 `orchestrator_eval_read` 展开被截断的消息或图片，通过 `orchestrator_eval_decide` 提交判断。评估结果必须覆盖每个启用的规则，给出方向、证据和 scope；`assessmentOutcome` 会把它转换成 Engine 的 outcome。对于 `inferred` 候选，只有 `auto` 模式、且命中至少一个启用规则时才允许 accept；`observe` 模式只记录“would accept”。

这个机制的设计取舍是：

- **串行换一致性**：同一 Thread 不会并发决策，但热点 Thread 会有队头阻塞。
- **两层换可审计性**：模型可以判断语义，但不能绕过允许列表和准入表；显式请求可以走 `orchestrator_route` 的直接决策，推断请求必须经过评估。
- **延迟 deadline 换公平性**：候选送达后才开始计时，主 Session 忙不会把候选判死；代价是候选可能长期排队，需要 `evals` 健康项暴露。
- **两次重排换韧性**：过期 Eval 的 Trigger 会重新排队两次，第三次才记 `unavailable`；暂停期间 deadline 顺延，恢复后不会因为“暂停了很久”而集体超时。

Policy 版本变化时，正在进行的 Eval 不会继续用旧规则做决定：`Evals.policyChanged` 会把它们 reassess 成 `unavailable` 并把批次重新排队。已经接受的 Ticket 不会因为 Policy 变化被立即取消，而是收到一条 `policy-changed` Input，说明哪条规则变了、发起人是否还可以继续、主动工作是否还被接受。这个选择避免了“规则一改，半成品工作被切断”，但也意味着运行中的 Ticket 可能短暂地按旧规则继续。

### 机制：Ticket 与 Assignment 的事实回调协议

读图目标：看清 Ticket 的生命周期为什么不能直接复制 DSH Session 的 running/idle，以及“已送达”和“已读”为什么要分开。

```mermaid
stateDiagram-v2
  accTitle: Ticket 与 Assignment 的状态
  state "待启动" as Pending
  state "执行中" as Running
  state "等待触发" as Waiting
  state "等待回答" as Attention
  state "受阻或失败" as Blocked
  state "已结束" as Ended
  [*] --> Pending: accept 创建 Assignment
  Pending --> Running: assignmentStarted
  Running --> Waiting: report waiting
  Running --> Attention: report 带问题
  Running --> Blocked: report blocked / failed
  Waiting --> Running: 人类消息或 Input
  Attention --> Running: 回答或新 Input
  Blocked --> Running: 人类消息 / retry
  Running --> Ended: ready / dropped / PR close / stop
  Ended --> Pending: 人类消息且 Mandate 复核通过
  Ended --> [*]: 人工 stop 或复核失败
  note right of Running
    Ticket 的 open/ended 独立于
    DSH Session 的 running/idle
  end note
```

Ticket 是一个“被授权的工作单元”，Assignment 是“这个 Ticket 与某个 Executor 实例的绑定”。一个 Ticket 可以先后有多个 Assignment：首次启动、retry、重启恢复、人类消息唤醒，都会创建新的 Assignment。Assignment 自己走 `pending → running → ended`，但 Ticket 的 open/ended 是独立的；这正是为什么 DSH Session 被删掉、被重启、被换模型，Ticket 仍然能继续。

Executor 通过一组“事实回调”推进 Ticket：

| 回调 | 含义 | Engine 的处理 |
|---|---|---|
| `assignmentStarted(ticketId, assignmentId)` | Assignment 开始运行 | 标记 running、记录 `startedAt`，如果有等待 Input 就触发 delivery |
| `inputsDelivered(ticketId, assignmentId, inputIds)` | Input 已到 Worker Session 的 inbox | 从 `undelivered` 移除，记录 `deliveredAt` 和 `deliveredTo`，清除上一次 delivery 错误 |
| `inputsRead(ticketId, inputIds)` | Worker Session 把消息取进了 history | 记录 `readAt`；只有 `user/message` 且 source 为 `dsh-superagent` 才算 |
| `turnEnded(ticketId, assignmentId)` | 一轮 turn 结束 | 记录 `idleAt` |
| `deliveryFailed(ticketId, assignmentId, error)` | 投递失败 | 在 Ticket 上显示错误，等待重试或人工处理 |
| `report(ticketId, report)` | Worker 报告状态、问题、答案 | 更新 report/attention/answers，必要时结束 Ticket |
| `assignmentInterrupted(ticketId, assignmentId)` | 宿主停止时 Assignment 仍在运行 | 根据 report 与 deliveredAt 决定保留 Session 还是 restart |

其中最重要的是 **delivered 与 read 的区分**。`inputsDelivered` 只证明消息进了 Session 的 inbox；如果 Worker 的 step 在把消息取进 history 之前被取消或失败，模型其实没看到它。`inputsRead` 由 DSH 的 `session/event`（`user/message`）触发，只有消息真正进入 Session history 才记录 `readAt`。这样一来，Ticket 结束时可以区分：

- 从未送达的消息：放回 Eval 或等待下次 resume；
- 已送达但未读的消息：如果 Worker 没有 ack/answer/handback，也放回 Eval；
- 已读但没处理的消息：视为 Worker 已经看过，不再自动重放。

`waitsForPerson` 是另一个关键谓词：最新 Assignment 报告了 `blocked` 或 `failed`，且此后没有新的人类 Trigger；此时自动 Input 会被扣住，失败的 launch 也不会自动重试。这个判断完全从存储的 Report 和 Input 推导，所以重启后仍然成立。

Ticket 结束时，`Tickets.end` 会做一次“放手”：

- 找出所有未送达的 Trigger；
- 找出已送达但未读、且 Worker 没有 ack/answer/handback 的人类消息；
- 把这些消息从 Ticket 的 fanout 中移除；
- 对没有其他 Ticket 拥有、也没有被 Decision 结算的消息，重新入 Eval。

这就是“结束一个 Ticket 不等于丢掉它没处理的消息”。同时，Ticket 保留自己的 Subscriptions，所以后续人类评论可以在原 Mandate 下唤醒它，而不需要重新走一次完整的接单流程。

这个协议的代价是复杂度：状态多、回调多、顺序敏感。好处是领域层不依赖 DSH Session 的内部状态，Executor 可以替换，重启可以精确恢复。对想要复刻这套架构的团队来说，最值得抄的不是状态表，而是“命令用祈使句、适配器事实用过去式、每种状态只有一个 writer”的纪律。

### 机制：每 Ticket 一个 Session 与槽位调度

读图目标：看清一次 launch 从 effect 到 Worker 消息投递之间，槽位、目录、Session 和幂等消息如何配合。

```mermaid
flowchart TD
  accTitle: Worker 启动、投递与恢复
  A["launch effect"] --> B{"仍是最新 Assignment?"}
  B -->|否| X["丢弃"]
  B -->|是| C{"有空闲 worker 槽?"}
  C -->|否| W["Later：5 秒后重试"]
  C -->|是| D["prepare 目录 + ensure Session"]
  D -->|prepare 失败| F["标记 failed<br/>等待人工重试"]
  D --> E["prompt assignment<br/>requestId 幂等"]
  E --> G["assignmentStarted"]
  G --> H["delivery effect"]
  H --> I["逐条投递 Input<br/>inputsDelivered"]
  I --> J["Session 取入 history<br/>inputsRead"]
  J --> K["turnEnded / report"]
  K --> L{"重启时是否 settled?"}
  L -->|是| M["保留 Session<br/>补投未送达 Input"]
  L -->|否| N["新 Assignment<br/>+ recovery note"]
```

`DshExecutor` 为每个 Ticket 生成固定的 Session ID `worker-<ticketId>` 和目录名。目录由 `ticketExecution` 计算：短名来自 accept 的 `worktree_name`，后面拼上 Ticket ID 前 12 位；默认根目录是 `<stateDir>/work`，也可以通过 `executor.directory` 配置。`prepare` 命令在父目录执行，接收一组 `DSH_SUPERAGENT_*` 环境变量，例如仓库、Agent 账号、commit email、Issue/PR 编号、PR head ref。默认示例用 `git worktree` 为每个 Ticket 创建工作树。

`WorkerSlots` 是并发控制的核心：

- `used()` 是“正在运行的 Worker”与“正在启动的预留”并集；
- `launches()` 是 `maxWorkers - 正在运行 - wake 预留`；
- `reserve` 在启动前同步占位，避免两个 launch 同时拿到最后一个槽；
- 人类消息的 wake 可以使用 `maxWorkers + 1` 的额外槽，并且优先于新 launch；
- 没有槽时抛 `Later`，由 Effects 延迟重试，不增加失败计数。

`launch` handler 占槽后依次做：准备工作目录、确保 Session、等前一个 Assignment 的后台任务停止、清掉 inbox 里可能残留的同 requestId 消息、组装第一条 assignment 消息、调用 `Sessions.prompt`。`Sessions.prompt` 通过 `AgentDelivery` 做幂等投递：

- 消息 ID 是 `dsh-superagent:<requestId>`；
- 先扫描 Session 历史与 inbox，已存在就不重复投；
- 消息 source 标记为 `dsh-superagent`，不是 `user`，这样 Worker 能区分“人写的”与“系统投递的”；
- `queue` 走 `followup`，`steer` 走 `steer`，notice 走 `inject`；
- 投递后 flush session persistence，确保重启后还能看到。

投递 Input 时，`deliverQueued` 每投一条都重新读 Ticket，确认 Assignment 没换、Ticket 没结束；如果 Worker 不在运行，它会为这次 wake 预留槽位。`deliverInput` 会把 Trigger 渲染成卡片，超过 1500 字符就截断并给出 `ticket/<id>/input/<id>` 读取路径；然后 `Sessions.prompt` 以 `steer` 模式送入。投递成功后 `inputsDelivered`，Session 真正取入 history 后 `inputsRead`。

后台工作也有明确的边界：turn 结束后如果还有 shell job 或 subagent 在跑，Ticket 继续持有槽位，最多 30 分钟；超过后 shell job 被 kill，Ticket 报告 `waiting`，subagent 可以继续。如果 Worker 是在 `ready`、有 attention、或 `blocked/failed` 状态下 handoff，槽位立即释放；它留下的 shell job（例如给人看的服务器）可以继续运行，但不占槽，完成时也不会唤醒 Worker，Worker 下次 turn 自己读结果。

这套机制的取舍是：

- **逻辑隔离换实现简单**：每 Ticket 一个 Session + 目录，已经能避免大部分上下文污染和文件冲突；但它不是 OS 隔离，Worker 仍以同一个用户、`danger-full-access` 运行。
- **槽位换资源可控**：`maxWorkers` 限制并发，人类消息有额外槽；但长 prepare、后台任务会占住槽位，热点时会出现排队。
- **幂等消息换重启安全**：requestId、历史扫描、inbox 清理共同保证“同一条消息不会因为重试被模型看到两遍”；但消息被 Worker 看到不等于被处理，仍需 report/read 语义配合。

## 接入与运行

### 最小接入

读图目标：看清从零到一个可工作的 Ticket，最少需要哪些文件、配置和组件。

```mermaid
flowchart TD
  accTitle: 最小接入路径
  A["读 SETUP.md"] --> B["docs/006-deployment.md"]
  B --> C["创建 profile<br/>~/.dsh/profiles/superagent"]
  C --> D["profile cordis.patch.yml<br/>stateDir + webserver.port"]
  D --> E["pnpm build + dsh plugin add"]
  E --> F["scripts/dsh-superagent start"]
  F --> G{"setup 完成?"}
  G -->|否| H["面板补 GitHub CLI / 仓库"]
  H --> G
  G -->|是| I["Settings: Sources / Policy / Execution / Prompts"]
  I --> J["@agent 发起 Issue 评论"]
  J --> K["Ticket 出现在 Overview"]
```

最小接入可以按下面顺序做：

1. **准备环境**：Node.js 22.19+ 或 24+、pnpm、git 2.32+、tmux、Python 3.8+、GitHub CLI 2.48+、一个可用的 DSH 和模型提供方。
2. **创建专用 profile**：文档建议叫 `superagent`，从 DSH 的 Web profile 模板复制，和日常使用的 profile 分开，避免插件改进程级 `PATH`、git 配置或重启时影响个人 Session。
3. **配置 stateDir**：在 profile 的 `cordis.patch.yml` 里给 `dsh-superagent` 一个绝对路径，例如 `~/.dsh/state/superagent`。这个目录会放数据库、锁、Worker shim、Agent 的 git 配置和默认工作目录；升级前要备份。
4. **安装 bundle**：`pnpm install && pnpm build`，然后用 `dsh plugin --profile superagent add "link:$PWD"` 把当前 checkout 作为插件加入 profile。`cordis.patch.yml` 会插入主插件、GitHub Source、可选 Feishu Source，以及 `dsh-superagent-worker`、`dsh-superagent-router` 两个 preset。
5. **准备账号**：给 Agent 一个专用 GitHub 账号和只登录该账号的 `gh` 包装脚本；如果要 Feishu，再准备只属于 bot 的 `lark-cli` 配置和包装脚本。不要把个人 CLI 暴露给 Worker；在 Execution 设置里把个人 CLI 列为 blocked commands。
6. **启动并补 setup**：`scripts/dsh-superagent start` 会启动 tmux 会话并等待 ready 或 setup 提示。首次运行通常需要在面板里补仓库、Agent CLI、允许列表、执行目录和 prepare 命令。
7. **配置 Policy**：在 `Policy` 里填 GitHub 允许列表；没有允许的人时，任何请求都不会变成 Ticket。主动工作先用 `observe`，看过它“本来会做什么”之后再考虑 `auto`。
8. **验证**：用允许列表里的账号在 Issue 里评论 `@<agent> <request>`，一到两分钟内 Overview 应出现 Ticket；检查 `status` 退出码、`GET state` 的 health、Ticket 的 stage 和 Outbox 回执。

最小接入的关键文件不多，但每个都有明确职责：

| 文件或配置 | 作用 |
|---|---|
| `SETUP.md` | 给 Agent 读的安装流程：先探测、再逐题询问、最后一次性执行 |
| `docs/006-deployment.md` | 人工部署、账号、升级、排障的完整参考 |
| `~/.dsh/profiles/superagent/cordis.patch.yml` | profile 级配置：`stateDir`、端口、插件启用/禁用 |
| 仓库根 `cordis.patch.yml` | bundle 级配置：三个插件条目和两个 Agent preset |
| `package.json` | 导出 `.`、`./client`、`./github-watch`、`./feishu-watch`，以及 `engines.dsh` 版本约束 |
| `scripts/dsh-superagent` | start/stop/restart/status，退出码 0/1/2/3 分别表示正常、运行错误、部件错误、setup 未完成 |
| 面板 Settings | Sources、Policy、Execution、Prompts；大多数运行配置在这里改 |

### 部署边界

读图目标：看清哪些东西在同一个 OS 用户下、哪些在 DSH 进程内、哪些是真正的外部系统。

```mermaid
flowchart LR
  accTitle: 部署与信任边界
  subgraph OS["操作者 OS 用户"]
    subgraph DSH["DSH profile 进程"]
      PL["dsh-superagent 插件"]
      MS["主 Session"]
      WS["Worker Sessions"]
    end
    DB[("stateDir/orchestrator.sqlite")]
    WORK["stateDir/work/TICKET"]
    CLI["gh / lark-cli 子进程"]
  end
  GH["GitHub"]
  FS["Feishu"]
  LLM["模型提供方"]
  UI["浏览器 127.0.0.1:port"]
  PL --> DB
  PL --> MS
  PL --> WS
  WS --> WORK
  PL --> CLI
  CLI --> GH
  CLI --> FS
  MS --> LLM
  UI -->|"同源或 loopback"| PL
```

部署上要记住四件事：

- **一个 profile 一个实例。** `Runtime` 对 `stateDir` 加锁，防止两个进程同时迁移或写同一个数据库；脚本也会拒绝重复实例。它不是水平扩展的架构。
- **一个 SQLite 文件是状态中心。** `orchestrator.sqlite` 保存领域聚合、Effect、Outbox、KV；DSH 的 Session 历史在 DSH 的持久化里，不在这个文件里。备份时要同时考虑 `stateDir` 和 DSH 的 profile 数据。
- **Worker 不是安全沙箱。** 主 Session 和 Worker 都通过 `ctx.permissionPresets.set(..., 'danger-full-access')` 获得完全访问权限，以操作者 OS 用户运行；Worker 可以按绝对路径执行程序、读 home 目录。官方文档明确建议：需要隔离时，用只包含 Agent 凭据的独立 OS 账号，必要时再加容器。
- **面板是本地管理面。** 它监听 `127.0.0.1`，管理 API 要求 loopback host 和 `x-orchestrator-request: 1`，并检查 `Origin`；它不是公网服务。远程使用应通过 SSH 隧道或反向代理加认证，而不是直接暴露端口。

外部依赖也要分清：GitHub 和 Feishu 的读写不是插件直接发 HTTP，而是通过 `gh` / `lark-cli` 子进程；模型调用由 DSH 的 `llm` 服务处理；prepare 命令是 `sh -c` 子进程，拥有和 Worker 相同的环境变量，但不包含凭据。所谓“blocked commands”只是命令 shim 层面的默认限制，不是安全边界。

### 选型：先判断边界，再决定是否采用

读图目标：看清哪些条件会让这个原型不合适，以及合适时应该先开哪种模式。

```mermaid
flowchart TD
  accTitle: 采用条件与取舍
  A{"只服务一个<br/>GitHub 仓库?"} -->|否| NO["当前原型不适合"]
  A -->|是| B{"需要强 OS 隔离?"}
  B -->|是| ISO["使用独立 OS 账号或容器"]
  B -->|否| C{"团队愿意维护<br/>allow list 与规则?"}
  C -->|否| PILOT["先 observe 小范围试点"]
  C -->|是| D{"需要 Feishu?"}
  D -->|是| F["启用 feishu-watch<br/>配置 lark-cli"]
  D -->|否| G["GitHub-only 起步"]
  ISO --> OBS["accept mode = observe"]
  F --> OBS
  G --> OBS
  PILOT --> OBS
```

适合的场景：

- 团队主要在一个 GitHub 仓库里协作，请求天然落在 Issue、PR 或评论上。
- 愿意维护一份短允许列表，并为“主动工作”写少量规则，而不是让 Agent 自由发挥。
- 能接受 GitHub 轮询带来的延迟（默认轮询间隔至少 60 秒），不要求 Webhook 级实时。
- 有明确的人类 review/merge 流程，Agent 只负责准备可审查的 PR。
- 有运维 owner 能看 `status`、health、Effect 队列和 Ticket 面板。

不适合的场景：

- 多仓库、多租户、需要按团队隔离数据。
- 需要强安全隔离，或不能让 Agent 以操作者 OS 用户运行。
- 没有 DSH、没有 `gh`/`lark-cli`，或者无法提供模型提供方。
- 要求“所有消息都必须实时处理”，不能接受轮询和 Effect 重试。
- 希望 Agent 完全自主接单、开 PR、合并，而不需要人 review。

如果决定采用，建议的顺序是：**单仓库 → 短允许列表 → `observe` → 人工 review → 小范围 `auto` → 再考虑 Feishu**。不要一开始就开 `auto` 和 auto-merge；项目文档也建议先看“它本来会做什么”，再扩大授权。

### 排障：从可观察症状出发

读图目标：看清 `status` 的退出码、health 的部件和 Ticket 的 stage 分别对应哪条检查路径。

```mermaid
flowchart TD
  accTitle: 从症状到检查
  S["scripts/dsh-superagent status 非 0"] --> C{"退出码"}
  C -->|1| L["读最新 .artifacts 日志<br/>检查单实例、tmux、stateDir 锁"]
  C -->|2| H["GET state 的 health<br/>定位报错 part"]
  C -->|3| P["按 setup 提示补账户、仓库或 CLI"]
  H --> H1{"报错 part"}
  H1 -->|github / sync| G["检查 gh 登录、仓库权限、allow list"]
  H1 -->|launch / delivery| W["检查 maxWorkers、prepare 命令、目录"]
  H1 -->|reply| R["检查 Source 是否启用、频道是否仍可回复"]
  H1 -->|evals| V["检查候选是否送达主 Session、deadline 与 unavailable"]
```

| 症状 | 先看什么 | 下一步 |
|---|---|---|
| `status` 退出 1 | 最新 `.artifacts/dsh-superagent-*.log`、tmux 会话、是否有重复实例、stateDir 锁 | 修复进程/锁；必要时 `restart`，不要强杀 |
| `status` 退出 2 | `GET state` 的 `health`，找到具体 part | 按 part 修：Source 登录/权限、sync、launch、reply |
| `status` 退出 3 | `setup` 字段和面板提示 | 补仓库、Agent CLI、Feishu bot、stateDir 等；`Check again` |
| 一直没有候选 | `github` health、轮询间隔、`observe*` 开关、允许列表、是否 @、是否编辑了旧 Issue | 发一条新评论；检查 Source 配置和 Policy |
| Ticket 停在 queued | `maxWorkers`、`launch` effect 积压、prepare 命令、目录是否存在 | 看 launch 错误和 Worker 日志；修 prepare 或扩容 |
| Ticket blocked/failed | Ticket 的 report、attention、delivery 错误 | 读报告；补人类消息或 retry；不要反复重启 |
| 回复一直不发 | `reply` effect、Source 是否启用、频道是否仍可回复、同会话前面是否有失败消息 | 修 Source/频道；必要时 withdraw 或等前面消息失败三次 |
| Eval unavailable | 主 Session 是否收到候选、Eval deadline、Policy 版本变化 | 重新评估或 dismiss；检查主 Session 是否被长任务占住 |
| Worker 报错 | `worker` health、Agent 错误、是否临时网络/模型错误 | 临时错误会自动重试 3 次；否则修模型/网络/工具 |

排障时不要只看日志。这个系统把状态分散在几个地方：SQLite 的 `effect`/`outbox`/`ticket`、DSH 的 Session 历史、Source 的 health、面板的 Ticket stage。一个“消息没发出去”的问题，可能是 Outbox 在等前一条消息、Source 被禁用、频道被忽略，也可能是主 Session 根本没有调用 `orchestrator_reply`。先定位是哪一层，再动手。

## 已知限制

- **研究原型，不是生产软件。** README 明确说代码来自团队日常开发，部分工程由 coding agent 完成，可能包含 bug、风格不一致；发布版也不同于内部版本和论文描述的实现。不要把“能跑通 demo”当成“可以无人值守”。
- **单仓库、单 GitHub 账号。** 当前 Source 面向一个 `owner/name` 仓库；GitHub Enterprise Server 不支持。多仓库需要改 Source/Deployment，不能只加配置。
- **轮询而非 Webhook。** GitHub 事件通过通知和仓库级轮询进入，默认间隔至少 60 秒；编辑已有 Issue 的正文来“补 @”不会触发新通知，需要发新评论。对实时性要求高的团队不适合。
- **没有 OS 级隔离。** 主 Session 和 Worker 都以操作者 OS 用户、`danger-full-access` 运行；每个 Ticket 的独立目录/Session 只解决上下文和文件冲突，不解决安全隔离。需要独立 OS 账号或容器。
- **单进程、单 SQLite。** 没有水平扩展；`stateDir` 锁保证单实例。Effect、Outbox、Passes 都在一个进程里，吞吐受 SQLite 和单 Node 进程限制。
- **历史记录只增不减。** `trigger`、`disposition`、`decision`、`outbox`、`kv` 的旧记录当前不会删除；长期运行需要自己做备份、归档和保留策略。
- **Policy 变化不立即撤销 Mandate。** 运行中的 Ticket 会收到 `policy-changed` Input，但不会被立刻取消；只有人 stop 或 resume 时 revalidation 失败才会撤销。这是为了避免半成品工作被切断，但也意味着规则变更有一个过渡窗口。
- **Prompt 不是硬约束。** 很多行为（何时回复、如何措辞、是否 auto-merge）写在 `prompts/*.md` 里，由模型遵循；真正的硬约束只在 Engine 的 gate、Mandate、工具权限和 Outbox 规则里。二者要分开评估。
- **可观测性偏粗。** health 是部件级的，Ticket stage 是聚合的；没有内建分布式追踪。排查跨 Effect、Session、Source 的问题需要结合日志、SQLite 和 DSH Session 历史。
- **DeepWiki 片段有边界。** 提供的 `runtime.ts` 概览只覆盖到初始化中段；本文以仓库 `6337fc8` 的完整文件为准。DSH 内部 Session 持久化的具体格式、真实 GitHub/Feishu API 的边缘行为、以及大规模并发下的表现，未在本文中验证。

## 实践建议

**对准备采用的团队：**

1. **先窄后宽。** 从一个仓库、一份短允许列表、`observe` 模式开始；观察它“本来会接什么”，再逐条加规则，最后才开 `auto`。
2. **给 Agent 独立身份。** 专用 GitHub 账号、专用 `gh` 配置目录、专用 Feishu bot；不要把个人 CLI 暴露给 Worker。需要隔离时，用独立 OS 账号或容器，而不是只依赖插件配置。
3. **先不要 auto-merge。** 默认让人类 merge；等 PR 稳定一段时间后，再考虑给另一个有 merge 权限的账号配置 auto-merge，并写进 Delivery requirements。
4. **把 stateDir 当数据库对待。** 定期备份，监控磁盘；升级前备份；不要手工改 SQLite；不要把两个实例指向同一个目录。
5. **监控四个量：** `status` 退出码、`health` 的 `evals/launch/delivery/reply`、Effect 队列积压、Worker 槽位占用。它们比“模型今天写了多少行”更能反映系统是否健康。
6. **限制 Prompt 和规则的数量。** 规则越多，评估越慢，越容易互相冲突；能写进团队 Prompt 的共同要求，不要拆成多条规则。

**对想复刻这套架构的开发者：**

- **先定义状态归属，再写代码。** 哪个组件是哪种状态的唯一 writer？在 dsh-superagent 里，Engine 写领域聚合，Outbox 写回执，Effects 写队列，Sources 只写自己的 `meta` 和游标。这个纪律比任何框架都重要。
- **把“要做的事”持久化，而不是把“正在做的事”放在内存。** Effect 队列、Outbox 回执、Assignment 身份，是这套系统能从崩溃中恢复的根本。
- **为每个异步动作设计幂等键。** requestId、messageId、Assignment ID、Eval ID、`kind + key`；没有幂等键的重试最终都会变成重复副作用。
- **区分“已送达”和“已处理”。** 这是 Ticket/Assignment 协议里最容易被简化掉、也最容易在重启时出错的部分。
- **用模拟宿主做集成测试。** 仓库的 `tests/fixtures/host.ts` 提供了一个模拟 DSH host；这比直接连真实 GitHub/Feishu 更适合验证状态机。
- **不要照搬安全模型。** 这个原型为了研究简洁，把 Worker 放在 `danger-full-access` 下；生产化时首先要补的是隔离、审计和凭据管理，而不是更多 Agent 能力。

如果要用一句话概括这个项目：**它把“主动式 Agent”从一次模型调用，变成了一个可审计的事件驱动系统；真正的难点不在生成代码，而在授权、状态、幂等和恢复。**

## 参考来源

- [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)：目标仓库，本文以 commit [`6337fc8`](https://github.com/deepseek-ai/dsh-superagent-prototype/commit/6337fc823ce20251c8de8085948165c81aaa701e) 为准。
- [README.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/README.md)：项目定位、研究原型声明、文档索引。
- [SETUP.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/SETUP.md)：Agent 驱动的安装流程与最小验证。
- [docs/000-philosophy.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/docs/000-philosophy.md)：注意力预算与“先窄后宽”的设计原则。
- [docs/001-domain.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/docs/001-domain.md)：Source、Trigger、Thread、Eval、Mandate、Ticket、Assignment、Subscription 的领域定义。
- [docs/002-authorization.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/docs/002-authorization.md)：gate、准入表、explicit/inferred、Policy 版本与 resume 规则。
- [docs/003-execution.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/docs/003-execution.md)：Ticket stage、Executor、并发、失败恢复、频道失败。
- [docs/006-deployment.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/docs/006-deployment.md)：安装、账号、stateDir、启动停止、管理 API、排障。
- [docs/007-architecture.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/docs/007-architecture.md)：类与模块映射、依赖规则、持久化、模型接口。
- [src/index.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/index.ts#L10-L24)：插件入口与 `Runtime` 挂载。
- [src/app/runtime.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/app/runtime.ts#L93)：目录锁、组合根、初始化与关闭。
- [src/core/engine.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/core/engine.ts#L48)：Engine 的事务入口与角色接口。
- [src/core/intake.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/core/intake.ts#L19)：Trigger 去重、Thread 关联、订阅扇出与 Eval 入队。
- [src/core/evals.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/core/evals.ts#L71)：Eval 批次、deadline、过期重排与 Decision。
- [src/core/tickets.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/core/tickets.ts#L37)：Ticket 创建、唤醒、结束与输入管理。
- [src/core/assignments.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/core/assignments.ts#L83)：中断恢复、报告与 attention。
- [src/app/effects.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/app/effects.ts#L61)：持久副作用队列、并发限制与退避。
- [src/app/outbox.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/app/outbox.ts#L27)：回执、顺序与频道发送。
- [src/executor/dsh.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/executor/dsh.ts#L424)：Worker Session、目录准备、launch 与 resume。
- [src/app/sessions.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/app/sessions.ts#L138)：Session 创建、装饰与幂等投递。
- [src/app/assessment.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/app/assessment.ts#L94)：候选投递、上下文读取与评估决策。
- [src/sources/kind.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/sources/kind.ts#L85)：SourceKind 契约。
- [src/sources/github.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/sources/github.ts#L127)：GitHub 轮询与事件转换。
- [src/policy.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/policy.ts#L190)：gate、admission、`admitsInferred` 与 revalidation。
- [src/app/store.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/src/app/store.ts#L51)：SQLite schema、仓储、KV 与回执。
- [cordis.patch.yml](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc8/cordis.patch.yml#L4-L12)：三个插件条目与两个 Agent preset。
- [DeepWiki 搜索记录](https://deepwiki.com/search/4be1877a-f91e-4b80-9be7-b13279e74762)：用于定位仓库结构与 runtime 线索；关键结论已回到源码核对。
