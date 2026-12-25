---
slug: shift-parallel-agent-arena
title: Shift 源码导读：工作树隔离、DAG 调度与测试证据门禁
summary: 从 Shift 的真实入口、并行调度器、Git 工作树隔离、测试证据门禁与崩溃恢复，解剖一个本地优先的并行编码 Agent 运行时，并给出可复现的简化实现路径。
topics:
- agent-orchestration
- ai-coding
tags:
- multi-agent
- architecture
- runtime
- workflow
- coding-agent
language: zh
status: published
access: free
published_at: 2026-12-25T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/chen9965/shift
  references: []
  generated_at: 2026-12-25T08:48:49.687Z
---

## 核心结论

- Shift 把并行编码的单位从“多开几个对话”变成“可独立验收的候选补丁”：每个候选在自己的 **Git 工作树** 上改动，测试结果绑定精确的 Git tree，系统只给出审查结论，不自动合并。
- 核心控制面分成三层：`Teams` 负责 **DAG 调度** 与工作区互斥，`Engine` 负责单个会话回合与工具执行，`Store` 用 SQLite 事件日志保存可恢复状态；Web、桌面和 MCP 都是这些状态的投影。
- 并发有明确上限：每个自动或对话派工的 run 最多同时运行 4 个 **attempt**，同一执行席位一次只跑一个任务；共享工作区上的原生写入按路径重叠串行化。
- 证据门禁不相信模型自述：**arenaVerdict** 要求候选存在且有补丁、所有候选基线一致、终审标记唯一且 `POLISH_NEEDED: NO`，Full Arena 还要 verifier `VERDICT: PASS`；测试回执必须绑定当前树，且所有出现过的 `testId` 最新结果全部通过。
- 复现最小版本时，优先保留“干净基线、工作树归属、同树测试回执、显式恢复检查”四个契约；UI、技能市场和全部模型协议可以后补。

## 背景

README 用一个示意性的缓存缺陷开场：配置项 `ttl` 为零时，`ttl || 60` 会错误地回退到 60，而 `ttl ?? 60` 能保留显式的 0。两个补丁都可能通过常规用例，真正能区分它们的是一个只根据需求写出的边界测试。

这类任务的约束很具体：目标仓库必须是有提交、无未提交改动的 Git 根目录；两个候选要各自改一份代码；测试作者被要求不看候选实现；终审只比较差异和证据；最后必须由人决定是否应用。Shift 的 Arena 正是围绕这条约束设计的。

本文核对的是 `chen9965/shift` 默认分支提交 `0bcef7b`（2026-12-24，`package.json` 版本 0.4.0）。仓库 README 记录了历史 HARD-51 结果，但明确说明没有在 v0.4.0 重跑，也缺少匹配的单代理对照；下文把它当作动机，不当作普遍性能结论。

下面从系统全景、核心组件、运行链路和关键机制四个层面展开深入分析。

## 系统全景

把上面的缓存缺陷交给 `shift arena --tier fast`：入口要创建一个运行，生成“侦察、两个候选、盲写测试、终审”的任务图，让两个候选在不同工作树里并行，最后把可核对的差异和测试记录交回给人。谁持有状态、谁允许写文件、谁决定完成，是这张图要回答的问题。

```mermaid
flowchart TD
  accTitle: Shift 的进程边界与核心依赖
  subgraph Entry[入口边界]
    UI[Web 与桌面 UI]:::entry
    Headless[MCP 与 CLI 无头]:::entry
  end
  subgraph Core[本机编排进程]
    Service[本地服务入口]:::core
    Teams[Teams 调度器]:::core
    Engine[Engine 执行器]:::core
  end
  subgraph Data[状态与隔离]
    Store[(SQLite 事件库)]:::store
    Worktree[(Git 工作树)]:::store
  end
  LLM[模型提供方]:::external
  UI --> Service
  Service --> Teams
  Headless --> Teams
  Teams --> Engine
  Teams --> Store
  Engine --> Store
  Engine --> Worktree
  Engine --> LLM
```

图里有两个进程形态：Web 进程通过本机 HTTP/WebSocket 进入 `startShift`，桌面应用则在 Electron 主进程中直接调用 `startShift`；`shift mcp` 和 `shift arena` 通过 stdio 或无头运行时进入 `HeadlessShift`。两条路使用同一套 `Teams` 与 `Store` 实现；默认数据目录不同，只有显式传同一个 `--data-dir` 时才共享运行记录。

==同一数据目录只能有一个编排进程==，这是启动时用 **runtime-lock.sqlite** 获取独占锁保证的。锁必须先于 `Store.recover()` 取得，否则新进程会在旧进程仍在运行时把活跃回合标记为中断；跨入口与重启共享靠 SQLite 事件日志，而不是共享内存。

::warning[同一数据目录不能同时运行两个编排进程]

| 主要功能 | 子系统 | 核心组件 | 调用方 | 输入与输出 | 状态归属 | 源码位置与符号 |
| --- | --- | --- | --- | --- | --- | --- |
| 入口适配与运行装配 | 接入与编排 | CLI、MCP 处理器、HTTP 服务、`HeadlessShift` | 用户、外部 Agent 主机 | goal、workspace、模型选择 → `TeamRun` 或事件流 | 数据目录、`runtime-lock.sqlite` | `src/cli.ts`；`src/mcp/runtime.ts` 的 `HeadlessShift.open`；`src/server/index.ts` 的 `startShift` |
| 生成与校验 DAG | 接入与编排 | `team-plan.ts` | `Teams.create`、`runParallel` | preset 或规划结果 → workers、tasks、finalArtifactTaskId | 无状态纯函数；结果写入 `team_runs` | `buildPresetPlan`、`validatePlan`、`readyByDependencyDepth` |
| 调度与并发控制 | 接入与编排 | `Teams` | `create`、`act`、`schedule` | `team_runs` 行 → attempt 与子会话 | `team_runs`、`team_commands`、`sessions` | `src/server/teams.ts` 的 `schedule`、`launch`、`mutate` |
| 模型调用与工具回环 | 执行与工具 | `Engine`、`dispatch`、`tools` | Teams、Engine 上下文 | 会话事件 → 模型响应、工具调用、审批结果 | 会话事件与 `tool.result` | `src/server/engine.ts`；`src/server/dispatch.ts`；`src/server/tools.ts` |
| 工作树隔离 | 隔离、证据与恢复 | `worktree.ts`、`git.ts` | `Teams`、`apply` | 仓库根与基线 → 独立 checkout 与分支 | Git worktree 注册、`refs/worktree/shift-owner` | `addWorktree`、`verifyOwner`、`isolate`、`cleanupWorktree` |
| 证据门禁与审查 | 隔离、证据与恢复 | `team-arena.ts`、`git-index.ts` | `Teams`、MCP 状态投影 | 会话事件与候选树 → `ArenaReview` | `TeamRun.arenaReview`、`tool.result` | `candidateSnapshot`、`arenaVerdict`、`withGitSnapshot` |
| 事件存储与恢复 | 隔离、证据与恢复 | `Store`、`Teams.recover` | 服务、无头运行时、Teams | 请求、命令、事件 → SQLite 与可恢复投影 | `shift.sqlite`、`requests`、`team_runs` | `src/server/store.ts` 的 `atomic`、`recover`；`src/server/teams.ts` 的 `recover` |

```mermaid
classDiagram
  accTitle: 组件职责如何切分
  class N0["计划器"]
  class N1["不可变任务表"]
  class N2["调度器"]
  class N3["执行器"]
  class N4["工作树"]
  class N5["证据模块"]
  class N6["Git"]
  class N7["文件系统"]
  N0 ..> N1 : 只产出
  N2 ..> N3 : 只做派发
  N4 ..> N6 : 只相信
  N5 ..> N6 : 只相信
  N4 ..> N7 : 只相信
  N5 ..> N7 : 只相信
```

职责这样切分，是因为它们的变化频率和失败方式不同。计划器只产出不可变任务表，失败时直接拒绝；调度器只做派发和状态转换，不调用模型；执行器不知道全局 DAG，只处理一个会话回合；工作树和证据模块只相信 Git 与文件系统。

如果把这些边界合并，最直接的后果是“完成”变得不可信：调度器若直接相信模型返回的 `PASS`，就无法区分旧树上的测试和当前树上的测试；UI 若持有任务状态，换一个入口或进程重启就会丢失进度；工作树归属若只靠路径约定，错误删除或恢复会破坏用户仓库。

## 核心组件逐一拆解

以下源码片段均为节选，源码原有的英文注释已译为简体中文，额外解释性注释为讲解补充；片段只保留与当前机制相关的分支。

### 子系统 A：接入与编排

这一子系统把外部请求变成一条可持久化的 `TeamRun`，再由 `Teams` 按依赖推进。它不执行模型调用，也不直接修改候选文件。

#### A1 入口与运行时装配

`HeadlessShift` 是无头路径的组合根：它把 `Store`、`Connections`、`SkillMarket`、`Engine` 和 `Teams` 装配在一起，CLI 的 `arena`、stdio MCP 服务器都复用它。Web 和桌面走 `startShift`，但使用相同的锁与恢复顺序。

先看无头运行时由哪些对象组成，以及独占锁为什么在恢复之前。

```mermaid
classDiagram
  accTitle: 无头运行时的组合关系
  class HeadlessShift {
    +dataDir: string
    +store: Store
    +connections: Connections
    +engine: Engine
    +teams: Teams
    +open(options) HeadlessShift
  }
  class Store {
    +db
    +listeners
    +atomic(work)
    +recover()
  }
  class Connections {
    +list()
    +get(id)
    +selection(id, model)
  }
  class SkillMarket {
    +available()
    +employees()
  }
  class Engine {
    +send()
    +cancel()
    +decide()
  }
  class Teams {
    +create()
    +act()
    +schedule()
  }
  HeadlessShift *-- Store
  HeadlessShift *-- Connections
  HeadlessShift *-- SkillMarket
  HeadlessShift *-- Engine
  HeadlessShift *-- Teams
  Teams --> Engine
  Engine --> Store
  Teams --> Store
```

图中的组合关系对应源码里的构造顺序：`HeadlessShift.open` 先创建 `Store`，再创建 `Connections`、`SkillMarket`、`Engine`，最后把 `Teams` 接上。`Teams` 依赖 `Engine` 来跑子会话，`Engine` 与 `Teams` 都直接读写 `Store`；它们之间没有共享的可变内存队列。

```ts
// 节选：src/mcp/runtime.ts 中 HeadlessShift.open
static async open(options: HeadlessShiftOptions): Promise<HeadlessShift> {
  await mkdir(options.dataDir, { recursive: true });
  const dir = await realpath(options.dataDir);
  // 先拿独占锁，再执行 Store.recover；否则会把另一个进程的运行中任务误判为中断。
  const lock = new DatabaseSync(path.join(dir, 'runtime-lock.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner(pid INTEGER)');
  } catch {
    lock.close();
    throw new Error('Another Shift process is using this data directory. Close it before resuming.');
  }
  let store: Store | undefined;
  try {
    store = new Store(dir);
    store.recover(); // 只将活跃回合标记为中断，不自动重放请求
  } catch (err) {
    try { store?.close(); } finally { lock.close(); }
    throw err;
  }
  // 后续：Connections、SkillMarket、Engine、Teams 共用这个 store 与锁
}
```

```mermaid
flowchart TD
  accTitle: 第二个实例为何启动失败
  N0["独占锁"]
  N1["事件日志"]
  N2["数据目录"]
  N3["第二个实例"]
  N4["第一个实例"]
  N4 -->|"先拿锁"| N0
  N0 -->|"再恢复"| N1
  N0 -->|"独占数据目录"| N2
  N3 -->|"同时尝试拿锁"| N0
  N0 -->|"拒绝启动"| N3
```

**设计与实践**：适合单机、多入口共享状态的工具，核心设计是独占锁加事件日志，防止双进程误恢复。代价是同一数据目录只能有一个进程。更简单替代是内存状态加文件快照；必须保留“先拿锁、再恢复”的契约。边界测试：同时打开两个实例，第二个应失败，关闭第一个后可重开。

#### A2 计划生成与 DAG 校验

```mermaid
flowchart TD
  accTitle: Arena 两种模式波次有何差异
  N0["Arena Fast"]
  N1["侦察"]
  N2["两个候选与盲写测试"]
  N3["终审"]
  N4["Arena Full"]
  N5["第三个候选"]
  N6["独立 verifier"]
  N7["差分测试作者"]
  N0 -->|"第1波"| N1
  N1 -->|"第2波"| N2
  N2 -->|"第3波"| N3
  N4 -->|"增加第三个候选"| N5
  N4 -->|"增加独立 verifier"| N6
  N4 -->|"增加差分测试作者"| N7
```

`team-plan.ts` 负责把 preset 展开成固定任务图，也负责解析规划模型返回的 JSON 分工。Arena Fast 是 5 个席位、3 波：侦察 → 两个候选与盲写测试 → 终审；Arena Full 是 12 个席位、4 波，增加第三个候选、独立 verifier 和差分测试作者。

下图只画 Fast 的依赖骨架，重点看“盲写测试”和“终审”分别依赖谁。

```mermaid
flowchart TD
  accTitle: Fast Arena 的五席三波依赖
  A([快速侦察]):::entry --> B[候选 A 最小改动]:::core
  A --> C[候选 B 边界处理]:::core
  A --> D[盲写规格测试]:::async
  B --> E[终审比较]:::warn
  C --> E
  D --> E
```

候选 A、B 只共享侦察结果，不共享彼此的实现；`spec_tester` 的提示词要求它不读取候选代码，只根据目标和接口契约设计断言。终审节点依赖 A、B 和规格测试，因此它在结构上不可能先于候选完成而启动。`validatePlan` 把每个任务初始化为 `queued`，并拒绝重复编号、未知席位、缺失依赖和环。

```ts
// 节选：src/server/team-plan.ts 中 validatePlan
export function validatePlan(tasks: Assignment[], workers: Worker[]): TeamTask[] {
  const ids = new Map(tasks.map((t) => [t.id, t]));
  if (ids.size !== tasks.length) fail(400, 'task_id', '每项工作需要独立的编号。');
  for (const t of tasks) {
    if (!workers.some((w) => w.id === t.workerId))
      fail(400, 'worker_id', '请为每项工作选择已有的执行席位。');
    if (new Set(t.dependsOn).size !== t.dependsOn.length || t.dependsOn.some((id) => !ids.has(id)))
      fail(400, 'dependency', '前置任务重复或不存在。');
  }
  const done = new Set<string>(), path = new Set<string>();
  function visit(id: string) {
    if (done.has(id)) return;
    if (path.has(id)) fail(400, 'cycle', '任务之间存在循环依赖。');
    path.add(id);
    for (const parent of ids.get(id)!.dependsOn) visit(parent);
    path.delete(id);
    done.add(id);
  }
  for (const t of tasks) visit(t.id);
  return tasks.map((t) => ({ ...t, status: 'queued', attempts: [] }));
}
```

**设计与实践**：适合可提前枚举波次的并行任务，核心设计是显式 DAG，防止不可调度或重复派工。代价是固定席位会限制探索空间。更简单替代是手写任务表；最小契约是依赖无环、编号唯一、只读任务不写文件。边界测试：提交循环依赖应被拒绝，两个就绪任务中依赖链更长的先启动。

#### A3 Teams 调度器

`Teams` 负责绝大多数 `team_runs` 状态写入（删除会话时服务入口会单独清理外键引用）。它从 SQLite 读出运行，按依赖深度选出就绪任务，检查席位与共享工作区，再启动子会话；任务结束、失败、取消或恢复也由它推进状态。

先看运行、任务与尝试之间的聚合关系，再看一轮调度如何决定“现在能启动谁”。

```mermaid
classDiagram
  accTitle: 并行运行的核心类型
  class TeamRun {
    +id: string
    +goal: string
    +status: TeamStatus
    +mode: Mode
    +preset: TeamPreset
    +revision: number
    +arenaReview: ArenaReview
  }
  class Worker {
    +id: string
    +connectionId: string
    +model: string
    +skillId: string
  }
  class TeamTask {
    +id: string
    +workerId: string
    +access: string
    +dependsOn: string[]
    +status: JobStatus
    +attempts: Attempt[]
  }
  class Attempt {
    +sessionId: string
    +turnId: string
    +status: JobStatus
    +result: string
    +arenaTree: string
    +usage: object
  }
  class ArenaReview {
    +status: string
    +winner: string
    +checks: number
    +patchSha256: string
  }
  TeamRun "1" *-- "1..*" Worker
  TeamRun "1" *-- "1..*" TeamTask
  TeamTask "1" *-- "0..*" Attempt
  TeamRun "0..1" *-- "0..1" ArenaReview
```

`TeamRun` 是**聚合根**，`Worker` 是执行席位，`TeamTask` 保存依赖和访问级别，`Attempt` 保存一次实际派工。重试不会覆盖旧 attempt，而是追加一条新记录；`revision` 随每次保存递增，`mutate` 用请求指纹和 `team_commands` 表实现幂等。

```mermaid
flowchart TD
  accTitle: 调度器如何为就绪任务分配执行席位
  S([调度轮次]):::entry --> C{就绪且席位可用}:::core
  C -->|否| Q[保持排队]:::warn
  C -->|是| W{共享工作区冲突}:::core
  W -->|是| Q
  W -->|否| L[[启动尝试]]:::async
  L --> E{仍有运行中}:::core
  E -->|是| S
  E -->|否| F([保存终态]):::ok
```

调度从 `readyByDependencyDepth` 开始：先筛出所有依赖已完成的 `queued` 任务，再按未完成依赖链长度从长到短排序。循环里同时检查三件事：自动或对话派工运行时，该 run 内已占用席位数是否达到 4；该 worker 是否已在跑；共享路径是否与另一个原生写入任务重叠。三者都通过才调用 `launch`，否则保留在队列里等下一次 `wake`。

```ts
// 节选：src/server/teams.ts 中 Teams.schedule
const occupied = new Set(run.tasks.filter((t) => t.status === 'running').map((t) => t.workerId));
let waitingForWorkspace = false;
for (const t of readyByDependencyDepth(run.tasks)) {
  if (occupied.size >= 4 && (run.automatic || run.dispatched)) break; // 自动或对话派工最多四个并发
  if (occupied.has(t.workerId)) continue; // 一个席位同时只跑一个 attempt
  const worker = run.workers.find((w) => w.id === t.workerId)!;
  const shared = this.sharedPath(run, t);
  const nativeWrites = !this.taskIsolated(run, t) && run.mode !== 'plan' && t.access !== 'read' && this.nativeWrites(worker);
  if (shared && [...this.jobs.values()].some((j) => j.sharedPath && (nativeWrites || j.nativeWrites) && pathsOverlap(j.sharedPath, shared))) {
    waitingForWorkspace = true;
    continue; // 共享工作区的原生写入重叠，宁可等待也不并行落盘
  }
  this.launch(run, t, worker);
  occupied.add(t.workerId);
}
if (!this.hasLive(run.id) && !waitingForWorkspace) {
  const summaryFailed = run.plannerDelivery === deliveryVersion(run) && run.planning.at(-1)?.status !== 'completed';
  run.status = !summaryFailed && workerOutcome(run) === 'completed' ? 'completed' : 'failed';
  this.save(run);
}
```

**设计与实践**：适合多个独立写入共享同一仓库，核心设计是依赖排序加工作区互斥，防止共享目录并发覆盖。代价是调度、工作区锁和状态保存更复杂。更简单替代是单任务顺序执行；最小契约是调度只读持久状态、同一席位单跑、共享写入先查冲突。边界测试：在自动派工中构造 5 个就绪任务，预期最多 4 个运行。

**子系统设计与实践**：计划器、调度器和入口只共享持久数据，不各自维护“当前任务”，防止状态分叉。适合任务可 DAG 化且模型调用昂贵的场景；代价是调度状态和恢复逻辑更多。更简单替代是固定顺序脚本；最小契约是就绪只由已完成依赖推导、调度决策可重放。边界测试：A、B 并行、C 依赖两者，C 必须等两者完成后才开始。

### 子系统 B：执行与工具

执行子系统只关心“一个会话**回合**怎么跑完”：加载上下文、调用模型或本机 CLI、执行工具、处理审批并把事件写回。全局 DAG 由 `Teams` 决定，`Engine` 只通过注入的回调暴露委派与验证能力。

#### B1 Engine、工具与模型网关

`Engine.send` 为一次请求创建 `turnId`，把 `user.message` 和 `status=running` 写入事件库，再交给 `dispatch` 选择协议实现。工具调用由 `tools.ts` 执行，写入和命令都经过 `withMutation` 与审批；模型连接可以来自四种 API 协议或本机 CLI。

下图追踪一次“模型请求写文件”的回合，重点看同步调用、审批等待和事件落盘的位置。

```mermaid
sequenceDiagram
  accTitle: 一次带审批的工具调用
  participant U as 用户
  participant E as Engine
  participant M as 模型
  participant T as 工具运行时
  participant A as 审批规则
  participant S as SQLite
  U->>E: 提交请求
  E->>S: 写入请求与 turn
  E->>M: 发送会话上下文
  M-->>E: 返回工具调用
  E->>T: 执行 write_file
  T->>E: ctx.approve 请求审批
  E->>A: evaluateApproval
  A-->>E: 评估结果
  alt 自动放行
    E-->>T: allow
    T->>T: 写文件并记录结果
  else 需要确认
    E->>S: 写入 approval.request
    E-->>T: 挂起等待 Promise
    U->>E: 提交决定
    E->>S: 写入 approval.resolved
    E-->>T: 返回 allow 或 deny
    T->>T: 允许才执行
  end
  T-->>E: 工具结果
  E->>M: 带工具结果继续
  M-->>E: 返回 assistant 文本
  E->>S: 写入 assistant.message 与 status
```

审批请求本身也是一条事件：`Engine` 的 `approve` 回调评估规则并写入 `approval.request`，会话状态变为 `awaiting_approval`，工具调用挂在一个 Promise 上；人工通过 HTTP 或桌面端提交决定后，`Engine.decide` 写 `approval.resolved` 并恢复 Promise，工具才继续执行或返回错误。工具结果返回后，`Engine` 会再次调用模型，直到生成最终 `assistant.message`。MCP 路径不转发或代签审批，只返回等待摘要；人工需先停止 MCP 进程，再用同一数据目录打开 Web。

```mermaid
flowchart TD
  accTitle: 写文件与命令如何避免并发破坏
  A([工具调用]):::entry --> B{写文件或命令}:::core
  B -->|写文件| C{哈希一致}:::core
  C -->|否| D([拒绝并保留原文]):::danger
  C -->|是| E[临时文件落盘后原子替换]:::ok
  B -->|命令| F[清理密钥后占用目录]:::ok
```

`write_file` 在真正落盘前要求 `expectedHash` 与当前文件一致，随后在临时文件写完、`fsync`、再次核对哈希，最后用 `rename` 或 `link` 原子替换。`run_command` 用 `scrubCommandEnv` 清掉密钥环境变量，并用 `withMutation` 占用工作目录，避免并发命令与文件写入交错。模型路由在 `dispatch` 中按连接类型选择 `apiTurn`、`sdkTurn` 或 `runnerTurn`。

```ts
// 节选：src/server/tools.ts 中 write_file 的提交点
await withMutation(target, ctx.signal, async () => {
  await checked(root, parts, true);
  await mkdir(path.dirname(target), { recursive: true });
  const parent = await checked(root, parts.slice(0, -1));
  const temp = path.join(parent, '.shift-write-' + randomUUID());
  const h = await open(temp, 'wx', expectedHash ? (await lstat(target)).mode : 0o600);
  try {
    try { await h.writeFile(content, 'utf8'); await h.sync(); }
    finally { await h.close(); }
    await checked(root, parts, true);
    // 审批或等待期间文件可能已变，替换前再核对一次，避免覆盖新内容
    if ((await currentHash(target)) !== expectedHash)
      throw new Error('审批期间文件已改变，原文件已保留。');
    ctx.signal.throwIfAborted();
    if (expectedHash === null) await link(temp, target); // 新建文件不覆盖已有路径
    else await rename(temp, target); // 已存在文件走原子替换
  } finally {
    await rm(temp, { force: true });
  }
});
```

```ts
// 节选：src/server/approval-policy.ts 中 evaluateApproval 的优先级
for (const rule of rules) { // 1. 显式 deny 永远最先
  if (rule.effect !== 'deny') continue;
  if (matchPermissionRule(rule.pattern, {
    action: params.action, commandText: params.commandText,
    filePath: params.filePath, effectForCompound: 'deny',
  })) return { autoAllow: false, denied: true, risk, reason: `已被权限规则拦截：${rule.pattern}` };
}
if (risk === 'dangerous') { // 2. 高危红线不被 auto 策略绕过
  return { autoAllow: false, risk: 'dangerous', reason: params.riskReason || '高危操作已触发安全拦截，需手动确认' };
}
// 此处省略 3–5 的 ask、只读放行和 allow 规则分支，直接看 6. 会话策略兜底
if (params.policy === 'ask') return { autoAllow: false, risk };
if (params.policy === 'auto-edit' && params.action === 'write_file')
  return { autoAllow: true, risk: 'write', reason: '自动编辑策略已放行工作区写入' };
if (params.policy === 'auto' && (params.action === 'write_file' || params.action === 'run_command'))
  return { autoAllow: true, risk, reason: '全自动策略已放行（已通过高危指令拦截校验）' };
```

```ts
// 节选：src/server/engine.ts 中 Engine.execute 的审批等待
const decision = evaluateApproval({ policy, action: meta?.action ?? 'other', commandRisk: meta?.risk,
  riskReason: meta?.riskReason, commandText: meta?.commandText, filePath: meta?.filePath, rules });
if (decision.denied) return Promise.resolve({ allow: false, reason: decision.reason });
if (decision.autoAllow) return Promise.resolve({ allow: true });
return new Promise<ApprovalOutcome>((resolve) => {
  live.decisions.set(approvalId, { name, detail, meta, choose: resolve });
  this.store.atomic(() => {
    this.store.event(id, turnId, 'approval.request', { id: approvalId, name, detail, risk: decision.risk });
    this.store.setStatus(id, turnId, 'awaiting_approval');
  });
});
```

```mermaid
flowchart TD
  accTitle: 自动分支如何先写事件再返回
  N0["自动拒绝分支"]
  N1["自动放行分支"]
  N2["approval.auto 事件"]
  N3["返回"]
  N0 -->|"先写事件"| N2
  N1 -->|"先写事件"| N2
  N2 -->|"再返回"| N3
```

上段省略了自动拒绝与自动放行分支里的 `approval.auto` 事件写入；完整实现中这两条分支也会先落事件再返回。

**设计与实践**：适合模型可执行任意 shell 的编码代理，核心设计是分层审批，防止危险命令绕过人工确认。代价是审批等待会拉长回合。更简单替代是只开放固定测试命令白名单；最小契约是 deny 与危险红线先于 auto 策略，审批结果落事件。边界测试：auto 模式下执行 `rm -rf`，预期仍进入人工确认而不是自动放行。

```mermaid
flowchart TD
  accTitle: 审批如何决定工具去留
  N0["执行器（单回合）"]
  N1["工具（受控读写与命令）"]
  N2["审批"]
  N3["会话收到失败原因"]
  N0 -->|"调用前审批"| N2
  N2 -->|"放行后执行"| N1
  N2 -->|"拒绝后返回原因"| N3
```

**子系统设计与实践**：执行器只跑一个回合，工具只做受控读写与命令，审批在调用前决定去留，防止绕过人工闸门。适合会自动改代码又要保留闸门的场景；代价是审批可能阻塞并发。更简单替代是只读模式或固定命令白名单；最小契约是高风险动作不可被自动策略绕过。边界测试：审批拒绝后，预期工具不执行且会话继续收到失败原因。

### 子系统 C：隔离、证据与恢复

这一子系统回答“候选的改动在哪里发生、凭什么相信它、进程重启后还能不能接着判断”。工作树负责物理隔离，Git 快照负责证据绑定，SQLite 负责恢复。

#### C1 工作树隔离与归属

`isolate` 只在干净、有提交的 Git 根目录创建独立 checkout；`addWorktree` 在 `.shift-worktrees` 下建立 `shift/task-<id>` 分支并记录基线。`verifyOwner` 在重开和清理时核对归属，避免误用目录。

下图按“建立隔离”到“清理前核对”的顺序展示工作树生命周期。

```mermaid
flowchart TD
  accTitle: 候选工作树的建立与清理
  A([Arena 写入]):::entry --> B{仓库可隔离}:::core
  B -->|否| X([拒绝隔离]):::danger
  B -->|是| C[建立并登记工作树]:::core
  C --> D[(候选工作树)]:::store
  D --> E{路径与归属一致}:::core
  E -->|否| F[拒绝删除]:::warn
  E -->|是| G([强制移除工作树]):::ok
```

`verifyOwner` 不只看目录是否存在。它核对 `gitdir` 反向链接、当前分支名，以及工作树私有的 `refs/worktree/shift-owner` 引用；引用内容是一个 Git blob，包含 `workerId`、`branch` 和 `baseCommit`。创建时用 `git update-ref ... 0000...` 以“旧值必须不存在”的方式认领，避免并发重开时重复登记。

```ts
// 节选：src/server/git.ts 中 isolate
export async function isolate(dir: string, id: string) {
  const top = await rootOf(dir);
  if (!top || path.relative(top, dir) !== '')
    fail(409, 'git_root_required', '隔离模式需要选择有提交记录的 Git 仓库根目录。');
  await clean(dir);
  const originalRef = (await git(dir, ['symbolic-ref', 'HEAD'])).trim();
  const baseline = await headCommit(dir);
  const tree = await addWorktree(dir, id, 'shift/task-' + id, baseline);
  return { executionPath: tree.dir, baseline, originalRef };
}
```

**设计与实践**：适合多候选并行写同一仓库，核心设计是工作树加归属引用，防止误清理别的工作树。代价是 worktree 注册、分支和清理，且删除会话会强制移除候选工作树。更简单替代是复制目录或串行执行；最小契约是基线与归属可验证，需保留的改动应先提交或复制。边界测试：改分支后校验归属，预期报错且拒绝删除。

#### C2 证据门禁：测试必须绑定精确树

`tools.ts` 在团队隔离会话或获准验证的 verifier 会话里识别测试命令，执行前后各生成一次 Git tree；树一致时记录 `checkedTree`，输出通过时 `testsPassed` 才为真，两者都满足才是有效回执。`arenaVerdict` 再按当前候选树核对，模型自述的 `PASS` 不算证据。

下图是一次测试命令从执行到形成回执的路径，注意失败分支仍会留下记录，只是不能通过门禁。

```mermaid
flowchart TD
  accTitle: 测试命令如何生成同树回执
  A([测试命令]):::entry --> B{隔离或验证会话}:::core
  B -->|否| C([普通输出]):::warn
  B -->|是| D[执行前后快照]:::core
  D --> E{树一致}:::core
  E -->|否| G[(无效回执)]:::danger
  E -->|是| H{输出通过}:::core
  H -->|否| G
  H -->|是| F[(有效回执)]:::ok
```

**withGitSnapshot** 使用临时 `GIT_INDEX_FILE` 和临时对象目录，把 tracked、untracked 和二进制文件都写成一个 tree，同时不污染用户真实 index。`testTree` 对无法观测的树返回 `null`，`arenaVerdict` 会把 `checkedTree` 不是当前树的回执视为无效；同一 `testId` 的后续失败还会覆盖先前成功。

```ts
// 节选：src/server/tools.ts 中 run_command 的测试回执
const record = !!ctx.session.teamId && (ctx.session.mode === 'isolated' || ctx.allowVerifyCommands) &&
  testRunner(program, args);
if (record) testEvidence = { testId: createHash('sha256').update(JSON.stringify([program, args])).digest('hex') };
const before = record ? await testTree(root) : null;
const output = await command(root, program, args, ctx.signal);
if (testEvidence) {
  const after = before && await testTree(root);
  // 命令前后树不一致时 checkedTree 为 null，终审不会把它算作证据
  testEvidence.checkedTree = before && before === after ? before : null;
  testEvidence.testsPassed = output.exitCode === 0 && !output.timedOut && !output.truncated &&
    testOutputPassed(output.stdout + '\n' + output.stderr);
}
```

```mermaid
stateDiagram-v2
  accTitle: 修改测试文件后为何变为 needs-review
  state "回执与精确 Git tree 一致" as N0
  state "文件已修改" as N1
  state "Git tree 不一致" as N2
  state "needs-review" as N3
  N0 --> N1 : 测试后修改文件
  N1 --> N2 : 树与回执不再匹配
  N2 --> N3 : 查状态得到
```

**设计与实践**：适合把“模型说通过”降级为“命令证据通过”的任务，核心是回执绑定精确树，防止旧树或自述通过。代价是只接受可解析输出，会误伤自定义 runner。更简单替代是人工测试；最小契约是回执绑定执行前后一致的 Git tree 与最新命令结果。边界测试：测试后修改文件再查状态，预期 `needs-review`。

#### C3 状态恢复与结果投影

**Store** 把会话、事件、请求、团队运行和命令幂等记录放在同一个 SQLite 文件；`Store.atomic` 在一个事务中写事件，提交后才通知监听者。UI 与 MCP 不保存权威状态，只做投影。

下图是 `TeamRun` 的生命周期；注意“完成”不是进程退出，而是所有任务结束且没有未收束的审批或写入。

```mermaid
stateDiagram-v2
  accTitle: 并行运行的生命周期
  [*] --> 规划中: 需要规划
  [*] --> 运行中: 已生成 DAG
  规划中 --> 运行中: 分工就绪
  规划中 --> 失败: 规划失败
  运行中 --> 已暂停: 进程中断
  运行中 --> 已完成: 全部任务完成
  运行中 --> 失败: 有任务失败
  运行中 --> 已取消: 用户停止
  已暂停 --> 运行中: 显式恢复
  已暂停 --> 已取消: 用户停止
  失败 --> 运行中: 重试
  失败 --> 规划中: 重新规划
  已暂停 --> 规划中: 重新规划
  已取消 --> 规划中: 重新规划
  规划中 --> 已取消: 用户停止
  已完成 --> [*]
  失败 --> [*]
  已取消 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 规划中 | 自动运行有 planner，尚未产出任务表 | 不派发执行任务；规划 attempt 在跑 | 等待、查看规划原文、停止 |
| 运行中 | 任务表已就绪或有可调度任务 | 调度器按依赖与并发上限启动 attempt | 停止、重试失败任务、查看子会话 |
| 已暂停 | 进程重启或中断，仍有未完成尝试 | 保留已完成节点与回执；不自动重放模型 | 核对基线后恢复；未尝试任务时可重新规划；也可停止 |
| 已完成 | 所有任务完成，Arena 还需有终审 | 可读取 diff、审查状态与使用量 | 人工审阅并应用，或忽略 |
| 失败 | 存在失败任务，或 Arena 缺少终审 | 保留失败原因与已有结果 | 重试、改派；无已尝试任务且存在 planner 时重新规划 |
| 已取消 | 用户停止运行 | 排队任务被取消；运行中任务中断 | 新建任务；无已尝试任务且存在 planner 时重新规划 |

- `Teams.recover` 扫描 `running`、`planning`、`cancelled`、`paused` 的运行。
- 对仍标记为 `running` 的 attempt，读取已有事件和最后状态。
- 只有 Arena 的候选与终审节点额外检查回执；缺少 `arenaTree` 或 `arenaReview` 的 `completed` 会降级为 `interrupted`，其他任务只认终态。
- 无活跃 attempt 的 `running` 或 `planning` 运行仍会被重算为 `completed`、`failed` 或 `paused`；崩溃前刚写进 SQLite 的模型文本不会被当成可验收结果。

```ts
// 节选：src/server/teams.ts 中 Teams.recover
for (const id of [null, ...run.tasks.map((t) => t.id)]) {
  const a = attemptFor(run, id);
  if (a?.status !== 'running') continue;
  const turnId = a.turnId || this.store.db
    .prepare('SELECT turnId FROM requests WHERE sessionId=? AND requestId=?')
    .get(a.sessionId, a.sessionId)?.turnId;
  const events = turnId ? this.turnEvents(a.sessionId, String(turnId)) : [];
  const last = events.filter((e) => e.kind === 'status').at(-1)?.data;
  const status = last?.status as JobStatus;
  // 模型文本可能先写入 SQLite；缺少工作树快照或终审回执时，绝不能晋级为完成。
  const unfinishedReceipt = arenaRun(run) && status === 'completed' && id !== null &&
    ((id === run.finalArtifactTaskId && !run.arenaReview) ||
      (run.mode !== 'plan' && /^candidate_[abc]$/.test(id) && !a.arenaTree));
  this.record(run, id, !unfinishedReceipt && terminal.has(status) ? status : 'interrupted',
    last?.message ? String(last.message) : terminal.has(status) ? null : '上次派工中断。', events);
}
if (run.status === 'running' || run.status === 'planning') {
  run.tasks.length && run.tasks.every((t) => t.status === 'completed')
    ? arenaRun(run) && !run.arenaReview ? 'failed' : 'completed' : 'paused';
  run.status = run.tasks.length && run.tasks.every((t) => t.status === 'completed')
    ? arenaRun(run) && !run.arenaReview ? 'failed' : 'completed' : 'paused';
}
```

**设计与实践**：适合可能被中断的长任务，核心设计是回执校验加显式恢复，防止崩溃后把文本误当完成。代价是恢复要人工触发且受基线约束。更简单替代是每次从头重跑；最小契约是未完成回执绝不标完成、恢复前核对基线与候选树。边界测试：让候选停在运行中且未写入 `arenaTree`，重启后预期中断。

**子系统设计与实践**：工作树保存候选，Git 快照保存证据，Store 保存恢复状态，把“完成”定义为可复核产物，防止证据脱节。适合高风险任务；代价是快照与恢复开销。更简单替代是单会话直接改；最小契约是证据随候选变化失效、恢复不重放模型。边界测试：候选已应用后再恢复旧 run，预期因基线或候选树不一致被拒。

## 核心运行链路

```mermaid
classDiagram
  accTitle: 成功路径包含哪些参与者
  class N0["系统全景"]
  class N1["入口"]
  class N2["无头运行时"]
  class N3["调度器"]
  class N4["执行器"]
  class N5["模型"]
  class N6["Git 工作树"]
  N1 ..> N0 : 属于系统全景
  N2 ..> N0 : 属于系统全景
  N3 ..> N0 : 属于系统全景
  N4 ..> N0 : 属于系统全景
  N5 ..> N0 : 属于系统全景
  N6 ..> N0 : 属于系统全景
```

下面沿着 `shift arena --tier fast` 走完一条成功路径，再对照人工应用和中断恢复。图中的参与者与系统全景一致：入口、无头运行时、调度器、执行器、模型和 Git 工作树。

### 启动、并行与收束

```mermaid
sequenceDiagram
  accTitle: 并行任务的启动与调度流程
  participant N0 as "CLI"
  participant N1 as "HeadlessShift"
  participant N2 as "Teams.create"
  participant N3 as "固定 DAG"
  participant N4 as "调度器"
  participant N5 as "候选 A、B"
  participant N6 as "wake"
  N0 ->> N1 : 传入 goal 与模型选择
  N1 ->> N2 : 调用 Teams.create
  N2 ->> N3 : 生成固定 DAG
  N3 ->> N4 : 启动就绪任务
  N4 ->> N5 : 在不同工作树并行
  N5 ->> N6 : 写回完成事件
  N6 ->> N4 : wake 触发下一轮调度
```

CLI 把 goal、workspace 和模型选择交给 `HeadlessShift.runParallel`；后者调用 `Teams.create`，先生成固定 DAG，再让调度器启动就绪任务。候选 A、B 在不同工作树中并行，完成事件写回后由 `wake` 触发下一轮调度。

```mermaid
sequenceDiagram
  accTitle: Arena Fast 从创建到候选并行
  participant C as CLI 或 MCP
  participant H as HeadlessShift
  participant T as Teams
  participant E as Engine
  participant W as Git 工作树
  participant M as 模型
  C->>H: runParallel 提交目标
  H->>T: create 传入 arena-fast
  T->>T: 校验干净仓库与基线
  T->>T: 生成五席 DAG
  H-->>C: CLI 输出 runId
  T->>E: schedule 启动候选 A 与 B
  par 候选 A
    E->>W: 在独立工作树执行
    E->>M: 发送任务上下文
    M-->>E: 工具调用与结果
    E-->>T: 子会话结束
  and 候选 B
    E->>W: 在独立工作树执行
    E->>M: 发送任务上下文
    M-->>E: 工具调用与结果
    E-->>T: 子会话结束
  end
  T->>T: finish 写入回执
  T->>T: 满足依赖后启动终审
```

`runParallel` 默认等待终态；如果调用方传 `wait: false`，它立即返回当前状态，后续用 `shift_run_status` 轮询。CLI 通过 `onCreated` 先把 runId 输出到标准错误，因此即使进程在等待中被中断，用户仍有恢复凭据；MCP 路径不传这个回调，异步调用方要保存返回的 `run_id`。`Teams.launch` 在派发前把 attempt 标为 `running` 并保存，再异步调用 `Engine.send`；失败会被 `finish` 统一收口。

```ts
// 节选：src/mcp/runtime.ts 中 HeadlessShift.runParallel
const created = await this.teams.create({
  id: runId, goal: cleanGoal, automatic: true,
  ...(preset ? { preset } : {}),
  ...(options.readOnly ? { readOnly: true } : {}),
  approvalPolicy: options.approvalPolicy ?? 'auto-edit',
  selection, mode: 'ask', workspacePath,
}, grant);
options.onCreated?.(created.id);
if (options.wait === false) return this.getRunStatus(created.id, false);
await this.waitForTerminal(created.id, options.timeoutMs ?? 15 * 60 * 1000, options.stopOnApproval);
return this.getRunStatus(created.id, true);
```

### 证据门禁与人工应用

候选完成后，`arenaSnapshots` 读取候选树与补丁哈希；终审结束后，`arenaVerdict` 核对标记、基线、静态风险和测试回执。下图展示从审查到人工应用，以及 CLI/MCP 投影如何复核旧结论。

```mermaid
sequenceDiagram
  accTitle: 测试证据如何通过门禁并交给人工应用
  participant T as Teams
  participant G as Git 快照
  participant V as 证据门禁
  participant P as CLI 或 MCP
  participant W as Web API
  participant U as 用户
  T->>G: candidateSnapshot 读取候选树
  G-->>T: tree 与 patch 哈希
  T->>V: arenaVerdict 核对终审与回执
  V->>V: 检查基线、标记、测试树
  alt 证据齐全
    V-->>T: checks-passed
  else 缺失或变化
    V-->>T: needs-review
  end
  U->>P: 查询 run 状态
  P->>G: getRunStatus 复核候选树
  alt 树或基线变化
    P-->>U: needs-review 与原因
  else 原审查通过
    P-->>U: checks-passed 与 diff
  else 原审查未通过
    P-->>U: 保持 needs-review
  end
  U->>W: 人工 apply
  W->>G: 校验基线后 apply
```

==审查通过仍不等于已合入==。人工应用走 Web 的 HTTP API，不是 MCP 工具；它不是把 diff 字符串覆盖到工作区，而是再次走 `apply` 的检查：补丁必须对应当前 `baseline:tree`，原仓库 HEAD 和分支不能移动，未暂存和未跟踪文件必须为空，已有暂存改动只有在匹配上一次应用记录时才允许叠加。通过后才执行 `git apply --check --index` 和真正的 `git apply --index`。

```ts
// 节选：src/server/git.ts 中 apply 的基线校验
return withGitSnapshot(dir, base, tmp, async (tree, temp, env) => {
  if (expected !== base + ':' + tree) fail(409, 'stale_patch', '补丁已更新，请重新审阅。');
  if ((await headCommit(original)) !== base) fail(409, 'moved_base', '原分支基线已改变。');
  if ((await git(original, ['symbolic-ref', 'HEAD'])).trim() !== intent.originalRef)
    fail(409, 'moved_branch', '原工作区已经切换分支。');
  const ws = await inspectWorkspace(original);
  if (ws.hasUnstagedOrUntracked)
    fail(409, 'dirty_workspace', '原工作区已有改动，请先处理。隔离区中的改动会保留。');
  // 省略 ensurePatch 与暂存叠加校验，此时 patch 已生成
  await runGitApply(original, ['apply', '--check', '--index', '--binary', '--', patch]);
  recordIntent();
  await runGitApply(original, ['apply', '--index', '--binary', '--', patch]);
  return { applied: true, indexTree: (await git(original, ['write-tree'])).trim(), files };
});
```

```ts
// 节选：src/mcp/runtime.ts 中 getRunStatus 的审查有效性判断
const snapshot = await candidateSnapshot(session);
selectedTree = snapshot.baseline + ':' + snapshot.tree;
application = session.applied === selectedTree ? 'applied' : 'unapplied';
reviewValidity = snapshot.hasPatch && arenaReview.patchSha256 === snapshot.sha256 &&
  snapshot.baseline === run.arenaBaseline && snapshot.tree === task.attempts.at(-1)?.arenaTree &&
  run.workspacePath && !path.relative(run.workspacePath, await realpath(run.workspacePath)) &&
  await headCommit(run.workspacePath) === snapshot.baseline
    ? 'current' : 'changed';
```

### 中断与显式恢复

进程崩溃或重启后，未完成的运行会被收为 `paused`；已经完成的候选和它们的回执保留，未完成节点标为 `interrupted`。恢复不是自动重试，而是用户在 CLI 或 Web 显式选择“继续未完成任务”。

```mermaid
sequenceDiagram
  accTitle: 中断后恢复如何核对候选与基线
  participant C as CLI
  participant H as HeadlessShift
  participant T as Teams
  participant S as Store
  participant W as Git 工作树
  C->>H: 打开数据目录
  H->>S: 获取锁并 recover
  S-->>H: 活跃回合标记为中断
  H->>T: 构造 Teams 时恢复运行
  T->>S: 读取 team_runs 与事件
  S-->>T: 返回已完成与中断节点
  C->>H: arena --resume runId
  H->>T: act resume
  T->>W: checkArenaWorkspace
  alt 基线或候选变化
    W-->>T: 校验失败
    T-->>H: 抛出校验错误
    H-->>C: 返回校验错误
  else 状态一致
    W-->>T: 校验通过
    T->>S: 重置队列并继续
  end
```

`resumeArena` 只接受 `paused` 的 Fast 或 Full 运行，并调用 `Teams.act` 的 `resume` 分支。`act` 在真正改状态前先检查原仓库仍在同一提交、工作区干净、已完成的候选树仍等于记录的 `arenaTree`、候选尚未被应用；任何一项不满足都会返回 `arena_stale_workspace` 或 `arena_stale_candidate`。

```ts
// 节选：src/mcp/runtime.ts 中 HeadlessShift.resumeArena
async resumeArena(runId: string): Promise<RunStatusPayload> {
  const saved = this.teams.get(runId);
  if (!isArena(saved)) throw new Error('Only Fast or Full Arena runs can be resumed.');
  if (saved.status !== 'paused') throw new Error('Only a paused Arena run can be resumed. Status: ' + saved.status);
  // 不重新选模型、不重新生成计划、不替换审批策略，只让 Teams 核对并恢复。
  await this.teams.act(runId, { action: 'resume', requestId: randomUUID() });
  await this.waitForTerminal(runId, 0, true);
  return this.getRunStatus(runId, true);
}
```

## 关键机制与设计取舍

### 机制：独立工作树的成立条件

读图目标：看清系统在什么条件下把并行写入分叉到工作树，而不是共享目录。

```mermaid
flowchart TD
  accTitle: 何时为并行任务创建独立工作树
  A([需要并行写入]):::entry --> B{只读或计划}:::core
  B -->|是| C[共享工作区]:::warn
  B -->|否| D{候选或原生写入}:::core
  D -->|否| C
  D -->|是| E{仓库可隔离}:::core
  E -->|否| F{是否 Arena 写入}:::core
  F -->|是| G([拒绝创建]):::danger
  F -->|否| C
  E -->|是| H[(独立工作树)]:::store
```

::principle[先隔离再并行，先证据再采纳] **Teams** 不会无条件为所有任务建工作树。`worktreeEligible` 要求非只读、非计划、带 workspace，且是 Arena 或“有原生写入席位且 mode 为 ask”，并且 `canIsolate` 通过；随后只有 `hasParallelWrites` 为真，`isolatedWrites` 才为真。Arena 写入不满足会直接返回 `arena_isolation_required`；非 Arena 不满足则退回共享工作区。只读任务、单条写入链和普通问答继续共享工作区，减少不必要的分支和合并成本。

```ts
// 节选：src/server/teams.ts 中 Teams.create 与 useIndependentWorktrees
const worktreeEligible = !!(!readOnly && workspacePath && (isArena || (nativeWriter && data.mode === 'ask')) &&
  await canIsolate(workspacePath));
if (isArena && !readOnly && !worktreeEligible)
  fail(409, 'arena_isolation_required', '无法安全隔离候选。请选择已经提交、无待处理改动的 Git 分支根目录，或切换只读分析。');
const arenaBaseline = isArena && worktreeEligible && workspacePath ? await headCommit(workspacePath) : undefined;
// ... 保存 TeamRun 时记录 worktreeEligible 与 arenaBaseline
private useIndependentWorktrees(run: TeamRun) {
  run.isolatedWrites = !!run.worktreeEligible && this.hasParallelWrites(run);
}
```

代价是并发写入不再共享即时文件状态：下游任务必须通过声明的依赖读取上游交付，不能假设文件已经出现在自己的工作树里。对需要“大家边改边看”的强协作任务，工作树反而增加交接成本；这时更简单的方案是单写入者加共享工作区锁，或直接顺序执行。

### 机制：工作树归属与基线原子绑定

读图目标：看清重开或删除工作树前，系统如何证明它仍属于这个任务。

```mermaid
sequenceDiagram
  accTitle: 创建与清理时如何确认工作树归属
  participant I as 创建入口
  participant C as 清理入口
  participant Q as git.ts
  participant W as worktree.ts
  participant G as Git 管理目录
  I->>Q: isolate
  Q->>W: addWorktree
  W->>G: 读取 git-common-dir 与 HEAD
  G-->>W: 返回注册信息与分支
  W->>G: 读取 refs/worktree/shift-owner
  G-->>W: 返回 workerId 与 baseCommit
  alt 归属不符
    W-->>Q: 抛出 ShiftError
    Q-->>I: 返回隔离错误
  else 一致
    W-->>Q: 归属通过
    Q-->>I: 返回隔离信息
  end
  C->>Q: cleanupWorktree
  Q->>W: verifyOwner
  W->>G: 再查注册信息与分支
  G-->>W: 返回信息
  alt 归属一致
    W-->>Q: 归属通过
    Q-->>C: 允许移除
  else 归属不符
    W-->>Q: 抛出 ShiftError
    Q-->>C: 拒绝移除
  end
```

创建子会话的路径经 `openWorkSession`、`isolate` 调 `addWorktree`；删除会话时 HTTP 路由经 `cleanupWorktree` 调 `verifyOwner`，再移除工作树。`addWorktree` 返回工作树引用，`verifyOwner` 没有返回值，只以抛错表示归属不符。`refs/worktree/shift-owner` 放在每个工作树自己的引用命名空间里，不污染主仓库分支；内容是一个 Git blob，记录任务 id、分支和基线提交。创建时用 `update-ref` 的“旧值为零”语义做一次原子认领，重开时再核对 `gitdir` 反向链接与当前分支，避免把用户手动切过分支的目录当成候选目录。

```ts
// 节选：src/core/worktree.ts 中 verifyOwner
const backlink = await readFile(path.join(admin, 'gitdir'), 'utf8');
const target = await realpath(path.resolve(admin, backlink.replace(/\r?\n$/, '')));
if (path.relative(target, path.join(dir, '.git')) !== '' ||
    await execOk('git', ['symbolic-ref', 'HEAD'], { cwd: dir }) !== 'refs/heads/' + branch) {
  throw new ShiftError('worker checkout registration or branch has changed: ' + dir);
}
const ownerRef = 'refs/worktree/shift-owner';
let stored = await exec('git', ['rev-parse', '--verify', '--quiet', ownerRef], { cwd: dir });
if (stored.code === 1 && baseCommit !== undefined) {
  const id = await execOk('git', ['hash-object', '-w', '--stdin'], {
    cwd: dir, input: JSON.stringify({ workerId, branch, baseCommit }),
  });
  const claim = await exec('git', ['update-ref', ownerRef, id, '0'.repeat(id.length)], { cwd: dir });
  if (claim.code === 0) return; // 旧值为零，只有引用不存在时认领才会成功
  stored = await exec('git', ['rev-parse', '--verify', '--quiet', ownerRef], { cwd: dir });
}
```

这条约束的代价是每个工作树多一个 ref 和一次 Git 调用，且要求 Git 版本支持 `refs/worktree/*`；但换来了清理、恢复和重试时不必信任目录名。如果项目没有 Git 或产物不是代码，应该把“归属”和“基线”换成内容寻址快照或数据库版本号，而不是保留 worktree 形式。

### 机制：测试证据绑定精确 Git Tree

读图目标：看清审查状态与人工应用如何变化；图中 `待审查` 与 `已应用` 是概念状态，不是 `ArenaReview.status` 的枚举值。

```mermaid
stateDiagram-v2
  accTitle: 候选审查状态如何随证据变化
  [*] --> 待审查
  待审查 --> 只读完成: 只读任务
  待审查 --> 需复核: 证据不完整
  待审查 --> 检查通过: 证据齐全
  检查通过 --> 需复核: 候选或基线变化
  需复核 --> 检查通过: 重新审查通过
  检查通过 --> 已应用: 人工应用
  已应用 --> [*]
  只读完成 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待审查 | 候选和终审已产出 | 尚未形成 `ArenaReview` 结论 | 等待终审、查看候选 |
| 检查通过 | 标记唯一、基线一致、无静态风险、回执齐全 | 仍不等于已合入，只说明本地检查通过 | 审阅 diff、人工 apply |
| 需复核 | 缺测试、树变化、模型标记冲突、基线漂移 | 拒绝采纳；错误信息给出下一步 | 重跑测试、重新审查、修复候选 |
| 只读完成 | 运行处于 plan 模式 | 没有文件修改，不产生验证声明 | 阅读分析结果 |
| 已应用 | 人工 apply 成功且基线仍匹配 | 记录 `applied` 与索引树 | 继续开发或回滚 |

- 先解析终审文本中唯一的 `WINNER` 与 `POLISH_NEEDED`，缺项或互相矛盾即拒绝。
- 再核对所有候选共享同一基线、选中候选没有静态 blocker；Full Arena 还要求独立 verifier 的 `VERDICT` 为 `PASS` 且不含 `REVISE`，终审须为 `POLISH_NEEDED: NO` 且无 `VERDICT: REVISE`。
- 最后按 `testId` 聚合回执；==只有当前候选树上的测试回执才能让审查进入检查通过==，且所有出现过的 `testId` 最新结果都必须通过，至少有一个；同 id 的旧树或失败结果会覆盖成功。

```ts
// 节选：src/server/team-arena.ts 中 arenaVerdict
const latest = new Map<string, boolean>();
for (const task of verifier ? [candidate, verifier] : [candidate]) {
  for (const e of events(task)) {
    const d = e.data;
    if (e.kind !== 'tool.result' || d.name !== 'run_command' || typeof d.testId !== 'string') continue;
    if (d.checkedTree === current.tree) latest.set(d.testId, d.ok === true && d.testsPassed === true);
    else latest.set(d.testId, false); // 其他树或执行前后树不一致，不能作为当前证据
  }
}
review.checks = [...latest.values()].filter(Boolean).length;
if (!review.checks || review.checks !== latest.size)
  return fail('缺少候选 ' + winner + ' 当前版本的完整测试通过记录。', '请在该候选工作树运行相关测试并检查失败项。');
```

```mermaid
flowchart TD
  accTitle: 测试门禁通过条件
  N0["测试命令"]
  N1["testRunner"]
  N2["testOutputPassed"]
  N3["testId 最新结果"]
  N4["同一 Git tree 记录"]
  N5["checks-passed"]
  N6["自定义 runner"]
  N0 -->|"必须可被识别"| N1
  N1 -->|"输出送交解析"| N2
  N2 -->|"解析 testId 结果"| N3
  N3 -->|"全部通过且至少有一个"| N4
  N4 -->|"进入 checks-passed"| N5
  N6 -->|"不被识别判证据不足"| N1
```

::success[同一 Git tree 上的可解析测试通过记录才会让检查进入 `checks-passed`] 这个门禁很保守：测试命令必须能被 `testRunner` 识别，输出必须能被 `testOutputPassed` 解析，所有出现过的 `testId` 最新结果都必须通过且至少有一个。自定义 runner 会被判证据不足；收益是模型无法用一句“测试全过”绕过真实命令。

### 机制：崩溃恢复与不自动重放

读图目标：看清启动恢复和用户恢复各自做什么，以及哪些状态会被拒绝。

```mermaid
flowchart TD
  accTitle: 启动恢复如何判定未完成任务
  A([进程启动]):::entry --> B{是否有活跃 attempt}:::core
  B -->|否| C[重算活跃 run]:::warn
  B -->|是| D{是否候选或终审}:::core
  D -->|否| E([保留终态]):::ok
  D -->|是| F{快照或终审存在}:::core
  F -->|是| E
  F -->|否| G([标记中断]):::warn
```

`Store.recover` 先把所有非外部会话中的 `running` 或 `awaiting_approval` 标成 `interrupted`，并拒绝未完成的审批；`Teams.recover` 再读取最后的事件状态重建 attempt 回执。对仍在运行的 attempt，==只有 Arena 候选与终审节点在对应 `arenaTree` 或 `arenaReview` 存在时，才承认模型文本写出的 `completed`==；其他任务只认终态。无活跃 attempt 的 `running` 或 `planning` 运行仍会重算为 `completed`、`failed` 或 `paused`。

```mermaid
flowchart TD
  accTitle: 显式恢复前的基线校验
  A([用户触发 resume]):::entry --> B{运行处于 paused}:::core
  B -->|否| C([拒绝恢复]):::danger
  B -->|是| D{基线与候选树一致}:::core
  D -->|否| E([409 拒绝恢复]):::danger
  D -->|是| F([重新排队继续]):::ok
```

显式恢复再经过第二道检查：只有 `paused` 的 Arena 才可继续，且原仓库基线、候选树和已应用状态都必须仍与记录一致。

```ts
// 节选：src/server/teams.ts 中 Teams.checkArenaWorkspace
private async checkArenaWorkspace(run: TeamRun) {
  const dir = run.workspacePath;
  if (!run.arenaBaseline || !dir || !run.isolatedWrites || path.relative(dir, await realpath(dir)) ||
      !await canIsolate(dir) || await headCommit(dir) !== run.arenaBaseline)
    fail(409, 'arena_stale_workspace', '原项目缺少恢复记录、有未提交更改或已切换版本。请恢复原项目状态或新建任务。');
  const saved = await this.arenaSnapshots(run);
  for (const t of run.tasks) {
    if (t.status !== 'completed' || !/^candidate_[abc]$/.test(t.id)) continue;
    const state = saved.get(t.id);
    const attempt = t.attempts.at(-1);
    if (!state || state.baseline !== run.arenaBaseline || state.tree !== attempt?.arenaTree ||
        this.store.session(attempt.sessionId).applied)
      fail(409, 'arena_stale_candidate', '已完成的候选已改变、已应用或无法核对。请检查工作树后新建任务。');
  }
}
```

这种“不自动重放”的选择牺牲了一点恢复体验：==恢复必须由用户显式触发==。它换来的是不会在模型、分支或审批策略已经变化时悄悄重跑并计费。对于可重复、低成本的只读分析，可以简化为自动重试；对于会写文件、消耗额度、可能应用补丁的 Arena，应保留显式恢复和基线校验。

| 取舍点 | Shift 的选择 | 代价 | 更简单的替代 |
| --- | --- | --- | --- |
| 并发写入隔离 | 只对并行写入建立工作树，自动或对话派工设并发上限 | 工作树管理、合并与清理成本 | 单写入者串行执行 |
| 证据判定 | 只接受精确树上的可解析测试回执 | 自定义 runner 可能被误判 | 人工测试或模型评审 |
| 状态持久化 | SQLite 事件日志 + 单进程独占锁 | 不能多实例并发，需要迁移与备份 | 进程内内存状态 |
| 中断恢复 | 人工触发，先校验基线与候选 | 需要用户介入 | 自动重试或从头重跑 |

## 实践建议与设计启示

### 接入与最小运行

最小接入分两条线：一条启动本地 Web 工作台，另一条把 Shift 作为 stdio MCP 工具挂到已有 Agent。两条线使用相同的 `Store` 与模型连接配置；默认数据目录不同，要让 Web 查看 CLI/MCP 运行需显式传同一个 `--data-dir`，且同一目录只能有一个进程。

```mermaid
flowchart TD
  accTitle: 本机接入与运行边界
  subgraph Local[本机]
    Host[已有 Agent 主机]:::entry
    CLI[Shift CLI]:::entry
    Web[Web 或桌面]:::entry
    Proc[Shift 编排进程]:::core
    DB[(数据目录)]:::store
    Repo[(Git 仓库)]:::store
    WT[(候选工作树)]:::store
  end
  Model[模型提供方]:::external
  Host -->|stdio| Proc
  CLI --> Proc
  Web --> Proc
  Proc --> DB
  Proc --> Repo
  Proc --> WT
  Proc --> Model
```

源码运行需要 Node.js 24+ 与 Git。从源码构建后，先运行 Web 或 CLI，再按需注册 MCP；Arena 写入要求干净 Git 根目录，执行前用 `git status --short` 确认没有待处理改动。`--no-open` 适合无桌面环境，`--print-url` 只输出带启动凭证的地址。

```bash
# 从源码构建 Web 与 CLI
git clone --branch v0.4.0 --depth 1 https://github.com/chen9965/shift.git
cd shift
npm ci
npm --prefix desktop ci
npm run build:web

# 显式固定数据目录，让 Arena、MCP 与 Web 指向同一份运行状态
DATA_DIR="$HOME/.shift-demo"

# 先运行 Fast Arena，结束时保存 runId
node dist/cli.js arena "Fix retry backoff edge case" --tier fast --data-dir "$DATA_DIR"

# CLI 结束后，再用同一目录打开 Web 查看审批与 diff
npm run web -- --no-workspace --no-open --data-dir "$DATA_DIR"

# 安装发布 tarball，并把 stdio MCP 挂到 Claude Code
curl -L -o /tmp/shift-run-cli-0.4.0.tgz \
  https://github.com/chen9965/shift/releases/download/v0.4.0/shift-run-cli-0.4.0.tgz
npm install --prefix "$HOME/.shift-cli" /tmp/shift-run-cli-0.4.0.tgz
claude mcp add shift -- "$HOME/.shift-cli/node_modules/.bin/shift" mcp --data-dir "$DATA_DIR"
```

CLI 的 Web 默认用系统应用目录，`arena` 和 `mcp` 默认用其下的 `mcp-runtime`。要让 Web 看到这些运行并处理审批，必须显式传同一个 `--data-dir`，并先停止占用该目录的 MCP/CLI 进程。MCP 运行工具默认等待终态，遇审批返回 `approvalRequired`，不转发详情。

### 选型决策

```mermaid
flowchart TD
  accTitle: 何时选择顺序执行或并行 Arena
  A([提交任务]):::entry --> B{需要改代码}:::core
  B -->|否| C[Chat 或 Plan]:::ok
  B -->|是| D{多个独立疑点}:::core
  D -->|否| E[单会话执行]:::ok
  D -->|是| F{需要独立验收}:::core
  F -->|否| G[Parallel Auto]:::ok
  F -->|是| H[Arena 两档]:::ok
```

只有一个明确修复点时，单会话最快；问题有多个可独立推进的子任务、且依赖清晰时，用 Parallel Auto 或显式任务表；同一缺陷存在多个合理实现、且错误修复代价高时，才值得用 Arena 让候选互相竞争。只读分析、方案评估或需求不清时，先走 Plan，不要为“看起来并行”而制造工作树和测试成本。

### 排障路径

```mermaid
flowchart TD
  accTitle: 并行任务异常的排查顺序
  A([任务异常]):::entry --> B{状态为 paused}:::core
  B -->|是| C[核对基线和工作树]:::warn
  B -->|否| D{审查需复核}:::core
  D -->|是| E[检查测试回执与候选树]:::warn
  D -->|否| F{存在待审批}:::core
  F -->|是| G[打开同目录 Web]:::warn
  F -->|否| H[查看事件与子会话日志]:::warn
```

看到 `paused` 先检查原仓库是否仍有同一提交、工作区是否干净、候选工作树是否被改动或应用；恢复接口会直接返回 `arena_stale_workspace` 或 `arena_stale_candidate`。看到 `needs-review` 先看 `summary` 指向的是缺测试、基线不一致还是终审标记冲突，再决定重跑测试还是重新审查。看到 `awaiting_approval` 说明模型或工具在等人工决定，必须先停止占用该目录的进程，再用同一数据目录打开 Web 处理。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 同一数据目录只能有一个编排进程 | 启动先拿锁、再恢复；状态落盘 | 多租户服务改为每租户独立库或分布式租约 | 同时启动两个实例，第二个应失败；重启后不重复执行 |
| 候选写入需要独立工作树 | 基线、归属、每候选隔离 | 无 Git 或非代码产物改为目录快照或内容寻址 | 改候选文件后重算快照，旧审查应失效 |
| 测试证据绑定精确 Git tree | 证据绑定产物摘要 | 非 Git 场景改用构建输入哈希或数据库版本 | 测试后改一行文件，门禁应拒绝旧结果 |
| 模型评审只是输入之一 | 不信任模型自述的 PASS | 弱模型或无测试场景改用人工验收 | 模型说通过但没有测试回执，应为 `needs-review` |
| MCP 不代签审批 | 高风险动作必须显式人工确认 | 无人值守流水线改用白名单和外部审批服务 | auto 模式下执行 `rm -rf`，仍应等待确认 |

### 已知限制与适用边界

- **单进程限制**：`runtime-lock.sqlite` 保证同一数据目录同一时刻只有一个编排进程；要查看其他入口的运行，先停止占用进程，再用同一个 `--data-dir` 打开。
- **Git 前置条件**：Arena 写入要求干净、有提交、位于仓库根的 Git 工作区；隔离会话不能从已有隔离工作树里再次发起 Arena 写入。
- **工作树清理**：删除会话触发的 `cleanupWorktree` 在核对路径与归属后强制移除候选工作树，未提交改动不会保留；需要保留的改动应在删除前于候选工作树提交或复制保存。
- **MCP 审批边界**：MCP 路径不会转发审批请求或命令参数，工具在审批阻塞时返回 `approvalRequired`；CLI 运行把 `stopOnApproval` 设为 true 时会直接报错退出。人工必须先停止 MCP 进程，再用同一数据目录打开 Web 处理。
- **恢复限制**：只有 `paused` 的 Fast 或 Full Arena 可以恢复；原仓库必须保持同一提交、干净且候选工作树未被改动或应用。README 也说明，旧版没有快照的写入运行无法验证。
- **Web 展示状态**：`reviewValidity` 只在 CLI/MCP 的 `getRunStatus` 中重新计算；Web 直接展示存储的 `arenaReview`，候选工作树在审查后被改动时不会由该路径自动降级。
- **状态声明未完全使用**：`ArenaReview.status` 的类型声明包含 `verified`，但当前 `arenaVerdict` 只产生 `read-only`、`checks-passed` 和 `needs-review`；`verified` 的触发条件材料未说明。`TeamStatus` 也声明了 `review`，当前调度路径没有把运行置为该状态。
- **基准声明边界**：README 报告的 HARD-51 结果属于历史运行，未在 v0.4.0 重跑，且没有匹配的单代理对照；它不能单独证明并行在一般任务上的净收益。

## 参考来源

### 相关高星 GitHub 仓库

- [generalaction/emdash](https://github.com/generalaction/emdash)：另一个把编码代理放进独立 Git 工作树并行运行的桌面应用，可用于对照工作树生命周期和 UI 交互。
- [open-kitty/spec-kitty](https://github.com/open-kitty/spec-kitty)：把规格、任务、审查和合并决策保存在 Git 仓库中，适合对照“先写验收再实现”的工作流。
- [OpenHands/OpenHands](https://github.com/OpenHands/OpenHands)：开源编码代理平台，可对照运行时沙箱、工具调用和代理执行边界。
- [SWE-bench/SWE-bench](https://github.com/SWE-bench/SWE-bench)：代码代理的仓库级评测框架，适合理解为什么补丁必须和测试结果一起验收。
- [scaleapi/SWE-bench_Pro-os](https://github.com/scaleapi/SWE-bench_Pro-os)：SWE-bench Pro 的代码与数据仓库，包含 HARD-51 子集，对应 Shift README 中长程软件工程任务评测的背景。

### 相关深度文章与官方资料

- [Git worktree 官方文档](https://git-scm.com/docs/git-worktree)：解释多工作树共享同一仓库对象库的语义，是理解 Shift 隔离与清理逻辑的基础。
- [Git 环境变量文档](https://git-scm.com/docs/git#Documentation/git.txt-codeGITINDEXFILEcode)：说明 `GIT_INDEX_FILE` 与临时对象目录如何让快照不污染用户索引。
- [Model Context Protocol 架构规范](https://modelcontextprotocol.io/specification/2025-06-18/architecture)：解释 host、client、server 与 stdio 工具服务器的边界，对应 Shift 的 MCP 接入方式。
- [Anthropic: How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)：讨论 orchestrator-worker、上下文隔离和多代理成本，可用于对照 Shift 的任务拆分与并发取舍。
- [Anthropic: Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)：区分 workflow 与 agent，并解释 orchestrator-workers、parallelization 等模式的适用条件。
