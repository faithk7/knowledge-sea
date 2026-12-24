---
slug: e2e-agentic-testing-architecture
title: e2e 源码导读：能力契约、隔离 Worker 与可回放 Agent 运行时
summary: 从一次会员升级用例追踪 e2e 的测试收集、Worker 调度、引擎契约、Agent 动作预算与 trace 延迟提交，解释它如何把自然语言步骤落到可隔离、可重放、可验证的 E2E 运行链路。
topics:
- open-source
- computer-use
tags:
- agent
- runtime
- ui
- agentic-testing
- ai-testing
language: zh
status: published
access: free
published_at: 2026-12-05T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/e2e-inc/e2e
  references:
  - https://deepwiki.com/e2e-inc/e2e
  generated_at: 2026-12-24T11:47:28.575Z
---

## 核心结论

- `e2e` 的关键不只是让模型点击界面，而是把 `agent.act` 放进一条可隔离、可验证、可回放的测试运行时。
- 主链路分为四层：测试声明与收集、调度与 Worker、core 引擎契约、平台引擎；Agent 执行与 Trace 缓存横跨在 Worker 内部。
- 两条硬边界决定了很多实现：==Worker 协议只传 JSON 安全身份，测试函数和引擎句柄留在本地==；引擎只做即时单次查询与动作，轮询、重试和策略由 harness 掌握。
- ==只有 attempt 级证据确认后才提交 trace==。这让一个 `agent.act` 可以先在内存中暂存，等后续断言或尝试结果确认，再决定写入还是淘汰。

## 背景

Agentic E2E 同时追求三件互相拉扯的事：自然语言步骤能适应 UI 变化，CI 结果要可重复，运行成本又要可控。Playwright 一类框架把自动等待与 locator 重试封装在引擎内；`e2e` 则把“模型如何找到控件”和“断言如何证明结果”拆成两种步骤，再用回放缓存把前者的不确定性收束到一次录制中。

| 步骤类型 | API | 是否调用模型 | 结果依赖什么 |
| --- | --- | --- | --- |
| 目标 | `agent.act` | 默认调用；命中回放时不调用 | 动作序列、最终检查与后续断言 |
| 语义断言 | `agent.assert`、`agent.waitFor`、`agent.extract` | 默认调用；部分断言检查可复用 | 当前屏幕与判断结果 |
| 确定性步骤 | `screen`、`expect` | 不调用 | locator、轮询与严格匹配 |

以仓库当前 commit `0a7948c`（`e2e@0.26.1`）为准，`e2e` 把平台控制抽象成 **Engine 契约**，把一次测试尝试放进隔离 Worker，把 Agent 步骤拆成“观察—预算—动作—结算”。本文只展开这条主线；移动、桌面与 Electron 引擎的内部驱动细节材料未逐一展开，平台侧以 Web 引擎为例。

## 系统全景

### 典型用例与约束

一个发布前的 CI 任务要在 Web 目标上验证：会员进入账单页，把工作区升级到 Pro，账单预览出现按比例计费，最终状态徽标显示 Pro。作者希望同一 commit 每次给出同样结论，CI 最好不依赖模型 key；但页面文案和布局会随设计迭代变化。

```mermaid
flowchart TD
    accTitle: e2e 的分层组件与依赖方向
    subgraph Entry[入口层]
        A([测试与配置]):::entry
    end
    subgraph Runner[运行编排]
        B[[调度器]]:::core
        C[[隔离 Worker]]:::async
        D[[引擎宿主]]:::core
    end
    subgraph Core[Core 运行时]
        E[[Agent 执行]]:::core
        F[(Trace 缓存)]:::store
    end
    subgraph Platform[平台边界]
        G[[平台引擎]]:::external
        H[(浏览器或设备)]:::store
    end
    A --> B
    B --> C
    C --> E
    C --> D
    D --> G
    G --> H
    E -->|读写| F
```

这条用例正好横跨图中的四条依赖：测试文件先被收集成身份，调度器把身份交给隔离 Worker，Worker 内的 Agent 执行器读取 Trace 缓存并调用引擎宿主，引擎宿主再把单步观察与动作转给平台引擎。下面把入口写成测试文件本身。

```ts
// tests/upgrade.e2e.ts
import { test, expect } from 'e2e';

test('a member upgrades to Pro', async ({ agent, screen }) => {
  await screen.navigate('/settings/billing');

  await agent.act('upgrade the workspace to the Pro plan');
  await agent.assert('the invoice preview shows a prorated amount');

  await expect(screen.getByRole('status')).toContainText('Pro');
});
```

第一次运行时，`agent.act` 与 `agent.assert` 可以调用模型；后续命中回放时，`agent.act` 不再调用模型，而 `expect(locator)` 从头到尾都是确定性步骤。配置、收集、Worker 和引擎把这条用例拆成四种可分别演进的变化。

| 子系统 | 主要功能 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 入口与收集 | 加载配置，导入测试，选择 target 与 agent 组合 | CLI、`run()` | 配置文件、测试文件 → `Collection`、`Selection` | 模块 registry 在导入方本地 | `packages/e2e/src/config/`、`packages/e2e/src/collect/` |
| 调度器 | 分配 work unit，管理 worker 槽位、超时、失败与重排 | `runner.ts::run` | `WorkUnit` → 结果与 run 事件 | 主进程的 worker 与 attempt 状态 | `packages/e2e/src/run/scheduler.ts::runUnits` |
| 隔离 Worker | 串行执行 target 的 unit，管理 attempt 与结果上报 | 调度器 | `run-unit` → `result` 与进度 | 子进程内的队列、执行器与句柄 | `packages/e2e/src/run/worker/session.ts::TargetWorker`、`run/execute.ts::TargetExecutor` |
| 引擎宿主 | 启动 runtime，打开与关闭 handle，恢复 storage，处理清理失败 | Worker 执行器 | runtime 与会话计划 → `TargetSession` | runtime、handle、清理错误 | `packages/core/src/run/engine-host.ts::EngineHost` |
| 平台引擎 | 把语义查询与节点动作落到浏览器、设备或桌面窗口 | 引擎宿主 | locator 与动作 → 语义树与副作用 | 浏览器进程、设备或 app 实例 | `packages/web/`、`packages/mobile/` 等 |
| Agent 执行 | 管理观察、动作预算、工具调用与回放 | Worker 执行器 | 指令、参数 → `StepVerdict` 与步骤记录 | step 预算、动作队列、观察历史 | `packages/core/src/agent/act.ts::ActDispatch`、`step-execution.ts` |
| Trace 缓存 | 生成键、回放、暂存、确认或淘汰录制 | Agent 执行器、attempt 结算 | 步骤上下文与检查 → 回放或录制 | `.e2e/cache` 与内存暂存区 | `packages/core/src/agent/step-cache.ts::StepTraceSession`、`cache/context.ts::settleStagedTraces` |
| 会话与报告 | 保存加密会话，汇总步骤、产物与 run 事件 | 执行器、reporter | attempt 记录 → 报告与磁盘产物 | `sessions/`、`results/` 与报告文件 | `packages/e2e/src/run/sessions.ts::SessionStore`、`report/build.ts::buildReport` |

### 为什么这样划分

如果把调度器与 Worker 合并，一个挂起的 UI 调用就会占住整个队列，崩溃也会顺带丢掉其他 target 的结果。分开后，调度器能隔离地址空间，但也必须承担身份重解析与故障合成的责任。

如果把引擎宿主与平台引擎合并，core 就要导入具体平台包，重试、超时、capability 检查可能出现平台各写一份的局面。分开后，平台差异被收进 handle，代价是 capability 组合只能在打开期做运行时检查。

如果把 Agent 执行与缓存合并，一个 `agent.act` 刚通过就写文件，后续 `expect` 失败时就会留下“看起来成功”的脏记录。分开后，缓存必须等 attempt 结束再结算。

如果把 runner 与测试 realm 合并，测试函数、闭包和 live handle 会跨进程边界，既无法可靠序列化，也会扩大凭据与对象生命周期的影响面。分开后，Worker 需要重新加载配置与测试，并靠身份把函数配回来。

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 让测试意图、执行进程、平台控制、模型规划沿不同边界变化，任何一层替换都不要求其他层知道其内部实现。 |
| 必须保持 | Worker 协议不含函数与 live 对象；引擎只做即时的单次查询与动作；缓存只在 attempt 确认后落盘。 |
| 防住的故障 | 一个 Worker 崩溃不会拖垮整轮；过期 UI 节点不会被继续操作；失败的步骤不会污染后续回放。 |
| 迁移实践 | 先固定身份协议、单步引擎契约和 attempt 结算点，再引入模型；更简单的单进程实现可先合并 Worker 与调度器，但必须保留身份重绑定与故障隔离测试。 |
| 边界测试 | 用 fake engine 跑两条测试，第一条运行后杀掉 Worker，确认第二条不会继承半初始化会话；再断言只读 cache 命中时模型调用数为零。 |

## 核心组件逐一拆解

### 3.1 声明、配置与收集层

这一层把作者写的 `test(...)` 与配置转换成可调度的 `TestIdentity`、`TestTargetPair`。它解决的问题是“哪些测试在哪个 target、哪个 agent 上跑”，不负责启动浏览器，也不执行测试体。

```mermaid
flowchart TD
    accTitle: 测试声明如何变成可调度的工作单元
    A([e2e.config.ts]):::entry --> B[加载配置与目标]:::core
    C([test 文件]):::entry --> D[[导入并注册用例]]:::async
    B --> D
    D --> E[收集 TestIdentity]:::core
    E --> F{选择与过滤}:::core
    F -->|通过| G[生成 TestTargetPair]:::ok
    F -->|跳过| H([记录跳过原因]):::warn
```

配置先决定 target 与引擎，测试文件导入时把声明登记到模块 registry，选择阶段再生成 pair。`TestTargetPair` 只带身份、agent、重复次数与解析后的选项；真正的测试函数留在模块 realm 里，等 Worker 按身份重新匹配。

```ts
// packages/e2e/src/run/records.ts：不含测试函数，只保留跨 IPC 所需身份
export interface TestIdentity {
  readonly kind: 'test' | 'setup';
  readonly title: string;
  readonly titlePath: readonly string[];
  readonly declarationIndex: number;
  readonly sessions: readonly string[];
  readonly tags: readonly string[];
  readonly source: SourceLocation | undefined;
  readonly file: string;
  readonly id: string;
  readonly serialId: string | undefined;
}

// packages/e2e/src/run/worker/protocol.ts
export interface WirePair {
  readonly test: TestIdentity;
  readonly agent: string;
  readonly repeat: number;
  readonly options: ResolvedTestOptions;
}
```

`TestIdentity` 是跨进程的最小充分信息：稳定 id、文件、标题路径、session 声明和声明顺序。它没有 `fn`，也没有 `ResolvedTarget` 里的 live engine，因此 Worker 只能在本进程重新解析配置后把 id 映射回本地函数。

| 入口 | 触发 | 输出与边界 |
| --- | --- | --- |
| `collect()` | CLI 或 `run()` 读取磁盘上的配置与测试 | 生成 `Collection`，导入失败的文书记录为 uncollected |
| `collectInMemory()` | 测试由调用方直接传入，例如 MCP 或 explore 路径 | 复用内存 registration，不重新读测试文件 |
| `select()` | 配置、过滤器和 shard 已确定 | 输出 `Selection` 与每个 pair 的 disposition |

**设计与实践（组件）**：核心设计是把“可执行函数”与“可调度身份”拆开，==身份可跨进程，函数不跨进程==。它防住的是闭包、engine 对象与凭据跨 IPC 后失真或被意外序列化。

迁移时先固定“可序列化身份 + 本地重绑定”契约；代价是每个 Worker 都要重新加载配置与测试。更简单的替代是全进程内运行，但进程崩溃会带走整个队列。边界测试：让 Worker 只收到 id，断言它拿不到原始函数但能按 id 找到本地用例。

| 子系统实践 | 内容 |
| --- | --- |
| 分工 | 配置决定 target 与 agent，收集器只生成身份与 pair，选择器只决定 disposition。 |
| 共同保证 | 同一个测试在 runner、Worker 与报告里都使用同一个稳定 id，过滤和重试不会改变身份。 |
| 取舍 | 模块 registry 避免重复导入，但每个 realm 都要维护自己的注册表；跨进程必须重新加载。 |
| 迁移实践 | 适用于测试文件与执行进程分离的 runner。代价是重复解析配置；更简单的替代是单进程 runner，但需接受崩溃域扩大。最小契约是稳定 id、文件路径与标题路径；边界测试是“配置文件被 Worker 重新解析后 digest 不一致时拒绝运行”。 |

### 3.2 调度与隔离执行层

调度器在主进程维护 target 队列与 worker 槽位，Worker 在子进程内串行执行一个 target 的 unit。两者共同解决“并行但不共享可变状态”的问题。

```mermaid
flowchart TD
    accTitle: 工作单元如何在调度器与隔离 Worker 之间流转
    A([WorkUnit 队列]):::entry --> B[调度器派发]:::core
    B --> C[[Worker 串行执行]]:::async
    C --> D[执行 attempt]:::core
    D --> E([结果与事件]):::ok
    C --> F([崩溃或超时]):::danger
    F -->|挂起重排| A
    F --> G([记录崩溃]):::danger
```

调度器把 `WirePair` 随 `run-unit` 发给 Worker；Worker 先 bootstrap 出 `TargetExecutor`，再用内部队列串行消费 unit。正常路径把结果与事件回传主进程；异常路径分成两类：挂起后被杀掉的 Worker 会把未开始用例重排，意外退出的 Worker 只记录崩溃并按 unit 边界收尾。

```ts
// packages/e2e/src/run/worker/handle.ts：子进程边界与 IPC 入口
this.child = fork(entry.path, [], {
  cwd: spawn.projectRoot,
  execArgv: workerExecArgv(spawn.env, entry.execArgv),
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  env: { ...spawn.env, [WARNED_TSCONFIGS_ENV]: warnedTsconfigs() },
});

this.child.on('message', (message) => {
  const outbound = message as ChildProcessOutbound;
  if (outbound.type === 'service-call') {
    const view = spawn.targetViews.get(outbound.target) ?? NO_SERVICES;
    void view.call(outbound.call, outbound.args).then((reply) => this.post({
      type: 'service-reply',
      requestId: outbound.requestId,
      reply,
    }));
    return;
  }
  events.onMessage(outbound);
});
```

`service-call` 是少见的反向调用：Worker 没有服务实例，只把调用交回主进程。其他消息都只是单向下发或上报，避免把服务对象与连接句柄复制进子进程。

#### 调度器

调度器的入口是 `runUnits()`。它接收每个 target 的 `setupUnits`、`fileUnits`、worker 上限、失败上限与时间预算，输出 `ResultRecord`、串行组记录与 run 错误。状态主要是 target 队列、worker 槽位、当前 unit、尝试列表与挂起探活定时器。

它的失败边界有三类：Worker 启动失败达到上限后跳过该 target 剩余 unit；执行超过 attempt deadline 后发送 `ping`，无响应则杀死 Worker；运行被中断时按外层信号与 grace 收敛。调度器不解释 UI 错误，只把 Worker 合成好的结果映射为最终状态。

```mermaid
flowchart TD
  accTitle: Worker 失败后如何回收槽位
  N0["主进程"]
  N1["Worker"]
  N2["槽位"]
  N3["unit"]
  N4["retired Worker"]
  N0 -->|"调度"| N1
  N0 -->|"失败后回收"| N2
  N1 -->|"占用槽位"| N2
  N1 -->|"一次只跑一个"| N3
  N1 -->|"进入 retired"| N4
  N4 -->|"禁止继续占用"| N2
```

**设计与实践（组件）**：核心设计是“一个 Worker 一次只跑一个 unit，失败后按可解释的边界回收”。不变量是主进程不直接持有引擎 handle；防住旧 Worker 在 retired 后继续占用槽位。迁移到浏览器池时，应保留按槽位回收与上限约束；代价是必须处理启动与清理的竞态。边界测试：Worker 在 unit 开始时退出，确认未开始用例被标记为 infrastructure-unavailable，running 用例得到 `WORKER_CRASH`。

#### 隔离 Worker

```mermaid
flowchart TD
  accTitle: TargetWorker 如何启动并处理 run-unit
  N0["TargetWorker.start()"]
  N1["bootstrap 配置"]
  N2["导入测试"]
  N3["TargetExecutor"]
  N4["Promise 队列"]
  N5["RunUnitMessage"]
  N6["AttemptRecord"]
  N0 -->|"启动时执行"| N1
  N1 -->|"随后导入"| N2
  N2 -->|"构造"| N3
  N0 -->|"内部串行处理"| N4
  N4 -->|"接收 RunUnitMessage"| N5
  N4 -->|"按序执行 run-unit"| N3
  N3 -->|"失败装入 AttemptRecord"| N6
```

`TargetWorker.start()` 在同一子进程里 bootstrap 配置、导入测试、构造 `TargetExecutor`，然后通过内部 Promise 队列串行处理 `run-unit`。它接收 `RunUnitMessage`，输出 `result`、`attempt`、`progress` 与 cleanup 事件；失败时由 `TargetExecutor` 把当前 attempt 的 failure evidence 和清理结果装入 `AttemptRecord`。

Worker 的职责不是“跑一个测试函数”这么简单，而是维护 target 的会话生命周期：每次 attempt 都重新打开 handle，重试不能复用上一次的失败状态。它还把测试文件导入、fixture scope 和 engine runtime 绑定在同一个 realm 里，避免跨进程重建对象图。

```mermaid
flowchart TD
  accTitle: 失败重试如何切换 handle
  N0["target"]
  N1["Worker"]
  N2["unit"]
  N3["attempt 0"]
  N4["handle 0"]
  N5["attempt 1"]
  N6["handle 1"]
  N0 -->|"绑定 Worker"| N1
  N1 -->|"串行 unit"| N2
  N2 -->|"首次 attempt"| N3
  N3 -->|"打开 handle"| N4
  N3 -->|"失败后按 retries 重试"| N5
  N5 -->|"打开第二个 handle"| N6
  N4 -->|"id 对齐"| N3
  N6 -->|"id 对齐"| N5
  N4 -->|"禁止失败句柄泄漏"| N5
```

**设计与实践（组件）**：核心设计是“target 绑定 Worker、unit 串行、attempt 独立”。不变量是 Worker 不接收测试函数与 live engine；防住一个 attempt 的失败句柄泄漏到下一次尝试。迁移时可把队列换成 actor，但必须保留 attempt 级 handle 开关。边界测试：给同一个测试配置 `retries: 1`，断言第一次失败后打开第二个 handle，且两个 handle 的 id 与 attempt id 对齐。

| 子系统实践 | 内容 |
| --- | --- |
| 分工 | 调度器决定何时派发、何时回收、何时重排；Worker 决定如何加载测试并串行执行 attempt。 |
| 共同保证 | 一个 target 不会并发进入两个 attempt；失败或超时都能产出一个可报告的结果，而不是让整轮悬空。 |
| 取舍 | 进程隔离提高了容错，但启动、配置解析和模块加载都要重复；挂起后的重排也只覆盖尚未开始的用例。 |
| 迁移实践 | 适用于浏览器或设备启动昂贵的场景。代价是 IPC 与日志通道复杂；更简单的替代是线程池或单进程事件循环，但会共享内存状态。最小契约是 JSON 安全的 `run-unit`、显式 attempt 边界与可回收槽位；边界测试是“一个 Worker 卡住时，另一个 target 仍能继续产出结果”。 |

### 3.3 引擎契约与平台层

```mermaid
classDiagram
  accTitle: core 如何依赖引擎契约
  class N0["core"]
  class N1["Engine"]
  class N2["EngineRuntime"]
  class N3["EngineSessionHandle"]
  class N4["TargetSession"]
  class N5["平台引擎"]
  class N6["defineEngine"]
  N0 ..> N1 : 依赖契约
  N0 ..> N2 : 依赖契约
  N0 ..> N3 : 依赖契约
  N0 ..> N4 : 适配后依赖
  N5 ..> N6 : 使用 defineEngine
  N5 ..> N1 : 实现契约
  N5 ..> N2 : 实现契约
  N5 ..> N3 : 实现契约
  N5 ..> N4 : 实现契约
```

core 不依赖任何平台包。它只认识 `Engine`、`EngineRuntime`、`EngineSessionHandle` 与适配后的 `TargetSession`；平台引擎通过 `defineEngine` 实现这些契约。核心约束是：一个 handle 声明什么，target 就能做什么；缺失能力必须显式失败，不能静默降级。

```mermaid
classDiagram
    accTitle: 引擎契约、运行时与适配器的真实类型关系
    class Engine {
        +start()
        +provision()
    }
    class EngineRuntime {
        +launch()
        +dispose()
    }
    class EngineSessionHandle {
        +observe()
        +locate()
        +perform()
        +storage
        +artifacts
    }
    class TargetSession {
        +observe()
        +locateNodes()
        +perform()
        +settle()
        +close()
    }
    class HandleSession {
        +session
        +open()
    }
    class EngineHost {
        +start()
        +launchSession()
        +settleAttempt()
        +closeSession()
    }
    Engine ..> EngineRuntime : start 返回
    EngineRuntime ..> EngineSessionHandle : launch 返回
    HandleSession *-- TargetSession : 暴露
    HandleSession ..> EngineSessionHandle : open 包装
    EngineHost ..> HandleSession : 创建
    EngineHost ..> TargetSession : 返回
```

图中 `Engine` 是工厂与生命周期描述，`EngineRuntime.launch()` 返回隔离的 handle，`HandleSession` 把可选的 handle 成员适配成 `TargetSession`。类型上能保证的是方法签名与返回形状；capability 组合是否完整，要在打开 handle 时由运行时检查。

```ts
// packages/core/src/engine/surface.ts：适配后的会话表面
export interface TargetSession {
  readonly baseUrl: NormalizedBaseUrl | undefined;
  readonly fileApp: boolean;
  readonly hasObserve: boolean;
  readonly verbs: ReadonlySet<GrammarVerb>;
  readonly reportsLogs: boolean;
  readonly reportsErrors: boolean;
  observe(operation: SessionCall, options?: EngineObserveOptions): Promise<Observation>;
  locateNodes(expression: LocatorExpression, operation: SessionCall): Promise<readonly SemanticNode[]>;
  perform(ref: NodeRef, action: LocatorAction, operation: EngineCall): Promise<void>;
  readonly appLog: AppLogRoute;
  readonly screens: ScreenRoute;
  readonly environment: EnvironmentFacts;
  readonly downloads: DownloadRoute;
  settle(operation: EngineCall, options?: { readonly refreshFacts: boolean }): Promise<void>;
  close(operation: EngineCall): Promise<void>;
}
```

这是 core 与平台之间真正的窄腰：引擎只返回一次语义树或一次节点动作，core 在其上补 revision、能力检查、日志路由、下载与清理。`TargetSession` 的 `settle` 和 `close` 把平台清理从测试体中分离出来，attempt 失败时仍能收尾。

#### 引擎宿主

`EngineHost` 负责 runtime 的启动、复用、退役与释放。它把引擎的 `start()` 结果缓存为 runtime，每个 attempt 调 `runtime.launch()` 打开 handle；如果某个 attempt 在打开期失败，宿主会 `retire()` runtime，避免继续在未知状态上开新 handle。

`launchSession()` 还负责 storage 恢复、视频启动和清理错误收敛。能力缺失不是“忽略后继续”，而是抛 `UNSUPPORTED_CAPABILITY`：例如恢复会话时 handle 没有 `storage`，attempt 在启动期直接失败。

```mermaid
stateDiagram-v2
  accTitle: 两级生命周期如何处理失败
  state "runtime 可复用" as N0
  state "handle 独立" as N1
  state "启动失败" as N2
  state "禁止新 handle" as N3
  state "dispose() 超时" as N4
  state "隔离失败" as N5
  N0 --> N1 : 每 attempt 独立
  N1 --> N2 : start() 抛错
  N2 --> N3 : 进入
  N1 --> N4 : 清理时
  N4 --> N5 : 隔离 runtime
```

**设计与实践（组件）**：核心设计是把 runtime 与 handle 做成两级生命周期，runtime 可跨 attempt 复用，handle 每 attempt 独立。不变量是打开失败不能继续开新 handle；清理失败要能隔离 runtime。迁移到设备池时，先保留“启动失败”和“隔离失败”两种状态，否则一次坏资源会持续污染后续 attempt。边界测试：让 `start()` 抛错，断言一个 handle 都没打开；再让第一次 `dispose()` 超时，断言运行时被退役而不是继续复用。

#### 平台引擎

```mermaid
classDiagram
  accTitle: 平台引擎封装哪些平台差异
  class N0["平台引擎"]
  class N1["浏览器 context"]
  class N2["设备 session"]
  class N3["桌面窗口"]
  class N4["可访问性树"]
  class N5["defineEngine"]
  class N6["start()"]
  class N7["launch 与 dispose"]
  N0 ..> N1 : 控制
  N0 ..> N2 : 控制
  N0 ..> N3 : 控制
  N0 ..> N4 : 控制
  N5 ..> N0 : 声明固定元数据
  N6 ..> N0 : 启动
  N6 ..> N7 : 返回
```

平台引擎只做平台控制：浏览器 context、设备 session、桌面窗口与可访问性树。它以 `defineEngine` 声明固定元数据（`name`、`version`、`platform`、`appIdentity`），并在 `start()` 中返回 `{ launch, dispose }`。平台差异集中在这里，core 的 Agent、locator、expect 不需要知道当前是 Chromium 还是 iOS。

| 引擎包 | 平台 | 驱动边界 | 状态归属 |
| --- | --- | --- | --- |
| `@e2e-dev/web` | Web | Chromium、Firefox、WebKit，经 CDP 连接 | 浏览器进程、context 与 page |
| `@e2e-dev/mobile` | iOS、Android | 模拟器、模拟器与真机，经 agent-device | 设备与 app 会话 |
| `@e2e-dev/desktop` | macOS、Windows，实验性 | 自有 Rust 可访问性驱动 | 原生 app 进程 |
| `@e2e-dev/electron` | Electron，实验性 | Chromium 可访问性树 | Electron 窗口 |

```mermaid
classDiagram
  accTitle: handle 如何声明并校验能力组
  class N0["handle"]
  class N1["perform"]
  class N2["actions"]
  class N3["打开期校验"]
  class N4["缺失能力显式失败"]
  class N5["ENGINE_FAILURE"]
  N0 ..> N1 : 声明
  N0 ..> N2 : 声明
  N3 ..> N0 : 能力组检查
  N3 ..> N4 : 缺失能力时
  N3 ..> N5 : 缺 actions 时
```

**设计与实践（组件）**：核心设计是“平台能力靠 handle 成员声明，而不是靠平台类型分支”。不变量是缺失能力显式失败，能力组必须成对出现。代价是类型系统无法完全保证运行时组合，必须在打开期校验。迁移到单一平台时可简化为一个具体类，但仍应保留 `UNSUPPORTED_CAPABILITY` 与能力组检查。边界测试：声明 `perform` 却不声明 `actions`，断言打开期报 `ENGINE_FAILURE`。

| 子系统实践 | 内容 |
| --- | --- |
| 分工 | `EngineHost` 管生命周期与资源，`TargetSession` 管单会话语义，平台引擎只管 UI 平台本身。 |
| 共同保证 | 无论平台如何变化，上层只看到一次查询、一次动作和统一的错误类别；每次 attempt 都有可关闭的 handle。 |
| 取舍 | capability 模型让同一引擎可开出不同能力的 handle，但把不少错误从编译期推迟到打开期或调用期。 |
| 迁移实践 | 适用于多端 UI 自动化。代价是契约层要精确描述每个可选成员；更简单的替代是为每个平台写独立适配器，但测试层会重复策略。最小契约是 `observe`、单次 `locate`、`perform` 与 `dispose`，并为缺失能力定义稳定错误；边界测试是“无 `storage` 的 handle 在恢复会话时失败，且不打开后续 handle”。 |

### 3.4 Agent 执行与 Trace 缓存层

Agent 执行把一个自然语言步骤拆成观察、模型调用、动作与验证；Trace 缓存则决定这一步能否在下次用零模型调用重放。两者共享同一个步骤索引与 attempt 结算点。

```mermaid
flowchart TD
    accTitle: 一个 Agent 步骤内部的观察预算与动作路径
    A([agent.act 指令]):::entry --> B[StepTraceSession 查键]:::core
    B --> C{命中可回放}:::core
    C -->|是| D[[重放动作]]:::async
    C -->|否| E[ObservationFeed 读屏]:::core
    E --> F[执行器与模型]:::external
    F --> G[ActionDispatcher 校验]:::core
    G --> H[(步骤记录与 trace)]:::store
    D --> H
```

`ObservationFeed` 是步骤内唯一的读屏入口，保存观察历史、红化后的视图与变化等待；`ActionDispatcher` 校验目标、解析参数、占用动作预算并记录动作。模型调用只负责提出动作，真正提交由共享预算和操作队列约束。

```ts
// packages/core/src/agent/step-execution.ts：观察、动作与工具共享同一组预算约束
const accounting = new StepAccounting(runtime, options.accounting);
const queue = new OperationQueue();
const feed = new ObservationFeed(runtime, accounting, queue, {
  ...options.observation,
  instructionBytes:
    tokenUpperBound(options.actions.instruction) +
    (options.actions.params === undefined ? 0 : tokenUpperBound(JSON.stringify(options.actions.params))),
});
const dispatcher = new ActionDispatcher(runtime, accounting, feed, queue, options.actions);
const runTool: ToolRunner = (call, body) => dispatcher.runTool(call, body);
const bindings: StepExecutionBindings = {
  budgets: {
    maxActions: accounting.maxActions,
    maxModelCalls: accounting.maxModelCalls,
    actionsUsed: () => accounting.metrics.actionSteps,
    remainingMs: () => accounting.remainingMs(),
    recordModelCall: (usage) => accounting.recordModelCall(usage),
    runTool: (call, body) => runTool({ name: call.name, mutates: call.mutates }, body),
  },
  observe: (observeOptions) => feed.observe(observeOptions),
  actions: dispatcher.actions,
};
```

`StepAccounting` 同时限制动作数、模型调用数和截止时间；`OperationQueue` 让变更动作按顺序进入，即使调用方已经不再等待前一个操作，队列里正在运行的那一个仍会占住自己的轮次。这防止模型并行发出两个点击，导致第一个操作提交后第二个操作作用在过期屏幕上。

#### Agent 执行

```mermaid
flowchart TD
  accTitle: ActDispatch 如何处理调用并收尾
  N0["agent.act/assert"]
  N1["ActDispatch"]
  N2["参数红化"]
  N3["StepTraceSession"]
  N4["createStepExecution"]
  N5["StepVerdict"]
  N6["AgentError"]
  N7["finally 收尾"]
  N0 -->|"调用入口"| N1
  N1 -->|"先做"| N2
  N2 -->|"返回"| N1
  N1 -->|"创建步骤记录与 trace"| N3
  N3 -->|"会话就绪"| N1
  N1 -->|"调用组装"| N4
  N4 -->|"返回组装结果"| N1
  N1 -->|"返回 StepVerdict"| N5
  N5 -->|"失败时转换"| N6
  N5 -->|"结束前收尾"| N7
  N6 -->|"始终收尾"| N7
```

`ActDispatch` 的入口来自 `agent.act`、`agent.assert` 等 API。它先做参数红化，再创建步骤记录与 `StepTraceSession`，然后调用 `createStepExecution()` 组装预算、观察源与动作调度器。返回值是一个 `StepVerdict`，失败则转成稳定的 `AgentError`，并且始终 `finally` 收尾。

主要用法有两种：`act` 允许动作和工具，`assert` 只允许只读语法，并默认带验证语义。它们共用 `ObservationFeed` 与 `ActionDispatcher`，差异在预算和 `readOnly` 开关上；这保证了断言阶段不能偷偷改变 UI。

```mermaid
sequenceDiagram
  accTitle: 模型动作如何受预算与校验约束
  participant N0 as "模型"
  participant N1 as "预算与校验"
  participant N2 as "工具"
  participant N3 as "记录"
  N0 ->> N1 : 提出下一步动作
  N1 ->> N2 : 仅启动一个变更调用
  N2 ->> N1 : 返回观察结果
  N1 ->> N3 : 记录全部副作用
  N1 ->> N0 : 拒绝并发与迟到动作
```

**设计与实践（组件）**：核心设计是让模型只提出“下一步动作”，所有副作用都经过同一套预算、校验和记录。不变量是步骤结束后不能再发起工具调用；防住模型并发变更与超时后的迟到动作。迁移到自建 Agent 时，先保留 `maxActions` 与单步截止时间，再考虑工具循环；代价是模型需要更多显式观察。边界测试：让模型同一轮返回两个变更工具调用，断言只启动一个且预算被耗尽。

#### Trace 缓存

Trace 缓存以“测试、目标、指令、参数、Agent、引擎与 app identity”生成键；一个 `agent.act` 先尝试读键，命中则按录制动作回放，未命中才实时执行。回放需要完整语义树与最终检查，二者缺一不可。

```mermaid
stateDiagram-v2
    accTitle: 一个 act 步骤从查键到确认或淘汰的状态
    [*] --> 查键
    查键 --> 回放: 命中
    查键 --> 实时: 未命中
    回放 --> 通过: 检查成立
    回放 --> 交接: 记录失配
    交接 --> 实时: 模型接管
    实时 --> 暂存: 有检查
    暂存 --> 确认: 尝试通过
    暂存 --> 淘汰: 尝试失败
    通过 --> [*]
    确认 --> [*]
    淘汰 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 查键 | 步骤开始 | 键由身份与摘要组成，不匹配即 miss | 读记录或进入实时执行 |
| 回放 | 读到有效记录 | 动作仍走 dispatcher，结束后校验检查 | 通过或交回模型 |
| 交接 | 目标、路径或检查不匹配 | 已回放前缀可交给执行器继续 | 在严格模式下直接失败 |
| 实时 | 无记录或交接 | 需要模型或自定义 executor | 产出动作与 verdict |
| 暂存 | 通过且有合法检查 | 尚未写盘，等待 attempt 结算 | 等待确认或淘汰 |
| 确认 | attempt 通过或到达确认检查 | 写入新记录或保留旧记录 | 完成 |
| 淘汰 | 尝试失败且记录被牵连 | 删除旧记录；模型不可达等无 verdict 不淘汰 | 完成 |

这张状态图最重要的边界是“暂存不等于写入”：步骤通过只把 trace 放入内存区，attempt 结束才决定文件命运。因此一个后续 `expect` 失败，仍有机会淘汰刚回放的坏记录。

```ts
// packages/core/src/cache/identity.ts：键覆盖哪些身份
return {
  specVersion: '0.1',
  cacheSchema: TRACE_SCHEMA_VERSION,
  project: parts.project,
  testId: parts.testId,
  targetId: parts.target.targetId,
  platform: parts.target.platform,
  engineName: parts.target.engineName,
  kind: parts.signature.kind,
  callIndex: parts.callIndex,
  instructionDigest: parts.signature.instructionDigest,
  paramsDigest: parts.signature.paramsDigest,
  appIdentity: parts.target.appIdentity,
  agent: parts.agent.name,
  agentContextDigest: sha256Hex(parts.agent.context ?? ''),
  policyVersion: parts.policyVersion,
  ...(parts.actor === undefined ? {} : { actor: parts.actor }),
};
```

键里没有 engine 版本、模型名或测试文件路径，这些变化不会让已有回放失效；但指令、参数、Agent 上下文、target 与 app identity 变化会让键失配。`callIndex` 与 `previousKey` 让同一次测试里前一个 `act` 变化时，后续步骤也重新录制。

```mermaid
flowchart TD
  accTitle: Trace 缓存如何验证并淘汰
  N0["缓存键"]
  N1["Trace 缓存"]
  N2["回放检查"]
  N3["expect 结果"]
  N4["旧缓存"]
  N0 -->|"键覆盖测试目标与上下文"| N1
  N1 -->|"按行为结果缓存"| N2
  N2 -->|"回放验证预期变化"| N3
  N3 -->|"expect 失败"| N4
  N4 -->|"淘汰且不写新记录"| N1
```

**设计与实践（组件）**：核心设计是“以行为结果而不是动作录制作缓存单位”，==回放检查必须能证明动作产生了预期变化==。不变量是缓存键必须覆盖测试、目标、指令、参数与 Agent 上下文；防住同一指令在不同页面或不同 agent 下错误复用。迁移到一般 Agent 工作流时，把 trace 的 checks 换成可验证的业务后置条件；代价是并非所有步骤都能缓存。边界测试：录制通过、后续 `expect` 失败，断言旧缓存被淘汰且新记录未写入。

| 子系统实践 | 内容 |
| --- | --- |
| 分工 | Agent 执行器产生动作与 verdict，Trace 缓存负责键、回放、暂存与淘汰；两者只在步骤边界共享身份。 |
| 共同保证 | 模型只规划一次，回放仍受同一动作预算、错误类别与验证规则约束；失败的步骤不会成为下次运行的“事实”。 |
| 取舍 | 延迟提交提高了安全性，但要求屏幕可观察、检查可表达，也意味着部分步骤永远只能实时执行。 |
| 迁移实践 | 适用于有重复执行与成本约束的 Agent 流程。代价是需要语义观察或等价校验；更简单的替代是无缓存实时执行，但每次都要承担模型成本。最小契约是稳定键、可验证后置条件与 attempt 级结算；边界测试是“严格模式下缺失记录直接 `REPLAY_MISSING`，且模型调用数为零”。 |

### 3.5 会话、产物与报告层

这一层把执行过程中的瞬时事件变成可回看的记录。`SessionStore` 保存跨测试的登录态，`ArtifactStore` 接收截图、视频、下载和日志，`buildReport()` 把 attempt、step、错误和产物汇总成 `report.json` 与 trace 页面。

```mermaid
flowchart TD
    accTitle: attempt 的结果与证据如何落到磁盘
    A([attempt 结束]):::entry --> B[汇总 steps 与缓存结果]:::core
    B --> C[(report.json)]:::store
    B --> D[(results 产物)]:::store
    A --> E[SessionStore 加密会话]:::store
    E --> F[(sessions 目录)]:::store
    B --> G[结构化 run 事件]:::core
    G --> H([reporter 与终端]):::ok
```

`SessionStore` 的密钥由主进程随机生成，Worker 通过 bootstrap 的 IPC 字段拿到；落盘文件只有加密 envelope、身份与过期时间，没有密钥本身。会话记录绑定 run、target、engine 版本、platform 与 app identity，任何一个不匹配都会在加载时失败。

```ts
// packages/e2e/src/run/sessions.ts：保存前把状态与秘密一起封装
const envelope: SessionEnvelope = sealSessionPayload(
  {
    schemaVersion: 'session-1' as const,
    runId: this.runId,
    name,
    targetId: identity.targetId,
    engine: { name: identity.engineName, version: identity.engineVersion },
    platform: identity.platform,
    appIdentity: identity.appIdentity,
    createdAt,
    expiresAt,
  },
  new Uint8Array(await state.data.arrayBuffer()),
  secrets,
  this.key,
);
const target = this.filePath(identity.targetId, name);
await writeFileAtomic(target, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o600 });
```

```mermaid
classDiagram
  accTitle: 会话与运行证据如何隔离存储
  class N0["会话状态"]
  class N1["运行证据"]
  class N2["storage"]
  class N3["engine 版本"]
  class N4["身份绑定"]
  class N5["密钥"]
  N0 ..> N2 : 跨 attempt 复用
  N1 ..> N2 : 按 attempt 追加
  N0 ..> N4 : 绑定身份并过期
  N3 ..> N0 : 版本不符报错
  N5 ..> N2 : 不落盘
```

**设计与实践（组件）**：核心设计是把“会话状态”和“运行证据”分开存储，前者要跨 attempt 复用，后者按 attempt 追加。不变量是密钥不落盘、会话绑定身份且会过期；防住错误版本的 storage 被灌进新引擎。迁移到需要持久登录态的 Agent 时，保留身份绑定与短期过期；若只是单进程测试可简化为内存 token。边界测试：用不同 engine 版本加载同一会话，断言 `SESSION_MISMATCH`，并确认磁盘上没有明文秘密。

| 子系统实践 | 内容 |
| --- | --- |
| 分工 | `SessionStore` 管可复用状态，产物存储管不可变证据，报告构建器管把事件折叠成用户可见结果。 |
| 共同保证 | 一次 attempt 的失败有证据可查，且证据不会反向改变已经确定的 verdict；清理错误进入 secondary errors。 |
| 取舍 | 加密会话增加生命周期复杂度，但避免了把凭据明文写入输出目录；代价是键必须在 Worker 间安全传递。 |
| 迁移实践 | 适用于需要跨测试保持登录、又要保留失败证据的 runner。代价是会话与 run 绑定导致不可跨 run 复用；更简单的替代是每次重新登录。最小契约是身份绑定、过期与加密存储；边界测试是“清理失败后结果仍保留，但 run 记为清理错误”。 |

## 核心运行链路

### 链路一：从 CLI 到一次 attempt

读图目标：看清一次运行如何从入口走到平台 handle，并在 attempt 结束时收尾。

```mermaid
sequenceDiagram
    accTitle: 一次测试运行如何从入口到达平台引擎
    participant R as run
    participant S as 调度器
    participant W as Worker
    participant X as 执行器
    participant H as 引擎宿主
    participant E as 平台引擎
    R->>S: 启动工作单元
    S->>W: run-unit 身份与选项
    W->>X: 执行 attempt
    X->>H: launchSession
    H->>E: runtime.launch
    E-->>H: handle
    H-->>X: TargetSession
    X->>E: observe 与 perform
    alt 通过
      X-->>W: 结果
      W-->>S: result
      S-->>R: 记录事件
    else 失败
      X-->>W: 结果与证据
      W-->>S: result
      S->>S: 重试或结束
    end
```

`run()` 先完成配置与收集，再启动服务与准备引擎，随后把 work plan 交给 `runUnits()`。Worker 收到 `run-unit` 后不是直接调用测试函数，而是先构造执行器与 fixture scope，再按 attempt 打开 handle；因此重试会得到新的 handle，不会复用失败边界上的状态。

```mermaid
stateDiagram-v2
    accTitle: 一次 attempt 的生命周期与重试边界
    [*] --> 启动
    启动 --> 执行: 会话就绪
    启动 --> 失败: 启动错误
    执行 --> 收尾: 正文结束
    执行 --> 失败: 抛出错误
    执行 --> 超时: 预算耗尽
    执行 --> 中断: 取消信号
    收尾 --> 通过: 无错误
    收尾 --> 失败: 收尾错误
    失败 --> 启动: 还有重试
    超时 --> 启动: 还有重试
    通过 --> [*]
    失败 --> [*]
    超时 --> [*]
    中断 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 后续动作 |
| --- | --- | --- | --- |
| 启动 | attempt 开始 | runtime 复用，handle 新建；storage 恢复需要能力 | 进入执行或失败 |
| 执行 | 会话就绪 | 测试体、hooks、Agent 步骤在截止时间内运行 | 收尾、失败或超时 |
| 收尾 | 测试体结束 | 先结算 attempt，再采集失败证据；清理有独立预算 | 通过或失败 |
| 通过 | 无主错误 | 失败账本为空，缓存可确认 | 进入结果 |
| 失败 | 启动、正文或收尾抛错 | 错误带 phase；清理错误进入 secondary errors | 有重试则再启动 |
| 超时 | 预算耗尽 | `TEST_TIMEOUT`，attempt 标记 timed-out | 有重试则再启动 |
| 中断 | 外部取消 | 结果标记 interrupted，已完成的步骤保留 | 结束，不再重试 |

`EngineHost.launchSession()` 把 runtime 启动、handle 打开、storage 恢复和清理失败收敛在同一个边界内；如果恢复失败，它会关闭当前 handle 并让 attempt 失败，而不是留下半打开的资源。

```ts
// packages/core/src/run/engine-host.ts：会话恢复先检查能力，再打开 handle
const { session, open } = createHandleSession({
  engine,
  targetName: this.target.name,
  artifactsDir,
  traced: plan.traced,
  onEvent: plan.onEvent ?? this.options.onEvent,
  redact: (text) => sessionLedger(session, this.config.allSecrets).redact(text),
});
await launch(`opening a handle on engine ${engine.name}`, async (launchSignal) => {
  await open(runtime, { id: plan.attemptId, signal: launchSignal });
});
if (restore !== undefined) {
  const { restoreState } = session;
  if (restoreState === undefined) {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `target "${this.target.name}" has no engine storage capability for session restore`,
    );
  }
  const saved = await restore();
  adoptSecrets(sessionLedger(session, this.config.allSecrets), saved.secrets);
  await launch('restoring the session', (launchSignal) =>
    restoreState(saved.state, diagnosticCall(this.op(launchSignal))));
}
```

这段代码体现了两个边界：handle 打开失败会把 runtime 标记为不可复用；storage 缺失时在恢复前就失败。源码事实是能力检查发生在打开 handle 之后、恢复状态之前；这意味着引擎必须先成功打开一个会话，才能知道它是否支持恢复。

### 链路二：一次可回放的 agent.act

读图目标：看清命中、失配、无记录三条路径，以及为什么写盘要等 attempt 结算。

```mermaid
sequenceDiagram
    accTitle: 回放命中失配与无记录三条路径
    participant T as 步骤追踪
    participant C as Trace 缓存
    participant E as 执行器
    participant A as 动作调度
    participant P as 平台引擎
    T->>C: 读取键
    alt 回放成立
      C-->>T: 记录与检查
      T->>A: 重放动作
      A->>P: observe 与 perform
      T->>T: 校验最终状态
      T->>C: 暂存保留
    else 回放失配
      C-->>T: 记录与检查
      T->>E: 交接待执行步骤
      E->>A: 继续动作
      A->>P: observe 与 perform
      E-->>T: 新 verdict
      T->>C: 暂存修复记录
    else 无记录
      T->>E: 实时执行
      E->>A: 工具与动作
      A->>P: observe 与 perform
      E-->>T: verdict
      T->>C: 暂存新记录
    end
```

回放动作仍然走同一个 `ActionDispatcher`，因此预算、ref 校验、红化和步骤记录不会因为“来自缓存”而跳过。失配时，宽松模式把剩余步骤交给执行器，严格模式则直接失败，不会在 CI 里偷偷调用模型。

```ts
// packages/core/src/agent/step-cache.ts：查键、回放与严格失败
async begin(): Promise<StepVerdict | undefined> {
  const read: EntryRead = this.cache.replayEligible
    ? await this.readEntry()
    : { status: 'miss', reason: 'retry' };
  if (read.status === 'miss') {
    if (this.recorder !== undefined) await this.captureStart();
    this.info = this.missed(read.reason, 0, undefined, read.detail);
    const unlisted = read.reason === 'no-entry' && (await this.failIfRekeyed()) === 'unlisted';
    this.failIfStrict(read.unavailable === true || unlisted);
    return undefined;
  }
  this.readEntryHit = true;
  this.host.replaying(true);
  const verdict = await this.replayEntry(read.entry);
  if (verdict === undefined) {
    this.host.replaying(false);
    this.failIfStrict();
  }
  return verdict;
}
```

严格模式只要求 `agent.act` 回放；`agent.assert` 仍可能在无法复用断言检查时调用 judge。因此“无模型 CI”要同时满足：所有 `agent.act` 有完整录制，且断言尽量用 `expect(locator)` 或可复用的断言检查。

### 链路三：失败后的重试与清理

```mermaid
flowchart TD
  accTitle: 失败后如何清理并重试
  N0["attempt 失败"]
  N1["执行器"]
  N2["failure evidence"]
  N3["清理并关闭 handle"]
  N4["launchSession()"]
  N5["secondaryErrors"]
  N6["verdict"]
  N0 -->|"进入失败处理"| N1
  N1 -->|"先捕获"| N2
  N2 -->|"再执行清理"| N3
  N3 -->|"重试时重新调用"| N4
  N3 -->|"清理错误追加"| N5
  N5 -->|"不改写"| N6
```

attempt 失败后，执行器先捕获 failure evidence，再执行清理并关闭 handle。重试不是复用同一个会话，而是重新走一次 `launchSession()`；清理错误会追加到 `secondaryErrors`，不会把已经确定的 verdict 改写为通过。

## 关键机制与设计取舍

### 机制：一次性查询与 revision 失效

读图目标：看清旧 `locate` 结果在哪一步被拒绝。

```mermaid
flowchart TD
    accTitle: 一次 locate 的 revision 如何阻止旧节点被操作
    A([locate 查询]):::entry --> B{节点仍存在}:::core
    B -->|是| C[生成 l 版本]:::ok
    B -->|否| D[抛出 NODE_STALE]:::warn
    C --> E([perform 旧 ref]):::entry
    E --> F{版本仍最新}:::core
    F -->|是| G[[转发给引擎]]:::async
    F -->|否| D
    D --> H([调用方重新定位]):::warn
```

引擎的 `locate` 被要求只返回“此刻的结果”，不轮询、不重试、也不拒绝多个匹配。适配器每次保留查询结果的最新 revision，并在 `perform` 前检查 ref 是否已被同一节点的更新查询取代；被取代就抛可重试的 `NODE_STALE`，让上层重新定位。

```ts
// packages/core/src/engine/session.ts：每次 locate 重新铸造版本
locateRevision += 1;
const locateRev = `${LOCATE_REVISION_PREFIX}${locateRevision}`;
for (const node of nodes) {
  match.ref = { id: node.ref.id, revision: locateRev };
  located.set(node.ref.id, locateRev);
}

const stale = (ref: NodeRef): EngineError =>
  new EngineError('NODE_STALE', `node ${ref.id} is stale; re-resolve`, { retryable: true });

const rejectSupersededLocate = (ref: NodeRef, operation: EngineCall): void => {
  if (!ref.revision.startsWith(LOCATE_REVISION_PREFIX)) return;
  const known = memory(operation).located.get(ref.id);
  if (known !== undefined && known !== ref.revision) throw stale(ref);
};
```

```mermaid
sequenceDiagram
  accTitle: 旧 ref 失效后的重新定位
  participant N0 as "调用方"
  participant N1 as "节点 id 与 revision 约定"
  participant N2 as "旧 ref perform"
  participant N3 as "重新定位"
  participant N4 as "perform 成功"
  N0 ->> N1 : 首次 locate
  N1 ->> N0 : 返回 ref
  N0 ->> N2 : 用旧 ref 执行
  N2 ->> N3 : 被拒绝
  N3 ->> N0 : 重新 locate
  N0 ->> N4 : 再次执行成功
```

迁移到自己的 UI 自动化时，可以只保留“节点 id + 单调递增 revision”的约定，不必复制 screen memory 的全部细节。代价是每次动作前多一次映射查询；更简单的替代是仅依赖平台 selector 重新定位，但会失去“同一次查询内一致性”的保证。边界测试：连续两次 `locate` 同一节点，拿第一次的 ref 去 `perform`，断言被拒绝；再确认重新定位后可以成功。

### 机制：动作预算与串行提交

读图目标：看清变更动作如何占用动作槽并与只读路径分开。

```mermaid
flowchart TD
    accTitle: 动作与变更工具如何共享预算和串行队列
    A([模型发出调用]):::entry --> B{会改变界面}:::core
    B -->|否| C[读观察或只读工具]:::async
    B -->|是| D{仍有动作槽}:::core
    D -->|否| E([预算耗尽失败]):::danger
    D -->|是| F[[占用动作槽并入队]]:::warn
    F --> G[执行并记录结果]:::core
    G --> H([释放槽并推进]):::ok
    C --> H
```

`StepAccounting.reserveAction()` 在变更前先消耗一个动作槽；`ActionDispatcher.runTool()` 对 `mutates: true` 的工具先授权、占槽、执行 `onBeforeAction`，再放入操作队列。只读工具不占变更槽，可以并行，但重叠期间的输入输出不会被当作可重放证据。

```ts
// packages/core/src/agent/action-dispatcher.ts：变更工具先占槽，再排队
const runTool = async <T>(call: { name: string; mutates: boolean }, body: () => Promise<T>): Promise<T> => {
  this.accounting.checkpoint();
  if (this.accounting.closed) throw new AgentError('CANCELLED', 'the step has ended');
  if (call.mutates) {
    this.assertAllowed('tool');
    this.accounting.reserveAction();
    await this.before();
    this.assertAllowed('tool');
    this.typedRun = [];
  }
  const trace = this.accounting.replayingTrace ? undefined : this.options.trace();
  if (call.mutates) {
    this.cutToolCalls();
    trace?.recordGap(call.name);
  }
  const timed = () => instrumentPhase(this.runtime, {
    api: this.accounting.api, kind: 'engine', phase: 'agent.action', name: call.name,
  }, body);
  const value = call.mutates ? await this.inFlight(timed) : await timed();
  return call.mutates ? this.queue.run(async () => value) : value;
};
```

```mermaid
sequenceDiagram
  accTitle: 占槽与排队为何同一执行体
  participant N0 as "并行调用"
  participant N1 as "变更工具"
  participant N2 as "run 闭包"
  participant N3 as "this.queue.run(run)"
  participant N4 as "队列槽位"
  N0 ->> N1 : 发起
  N1 ->> N2 : 先创建
  N2 ->> N3 : 传入 run
  N3 ->> N4 : 同一执行体占槽与排队
  N0 ->> N4 : 若先执行再排队则双占槽
```

严格说，节选里的最后一行是简化表达；真实实现会先创建 `run` 闭包，再对变更工具返回 `this.queue.run(run)`，确保占槽与排队在同一执行体内完成。这个顺序很重要：如果先执行再排队，两个并行调用都可能先占槽。

```mermaid
flowchart TD
  accTitle: 多工具 Agent 的串行与预算
  N0["是否变更声明"]
  N1["预算与队列"]
  N2["无法分类"]
  N3["全部串行"]
  N4["两个变更工具调用"]
  N5["只启动一个"]
  N6["第二个预算耗尽失败"]
  N0 -->|"建立可靠声明后"| N1
  N0 -->|"无法分类"| N2
  N2 -->|"宁可"| N3
  N1 -->|"同一轮发起"| N4
  N4 -->|"只允许"| N5
  N4 -->|"预算耗尽"| N6
```

迁移到多工具 Agent 时，先给“是否变更”建立可靠声明，再做预算与队列；如果工具无法分类，宁可全部串行。代价是吞吐下降；更简单的替代是单工具模式，不需要共享槽位。边界测试：让模型同一轮发起两个变更工具调用，断言只启动一个，第二个因预算耗尽失败。

::warning[把变更工具误标为只读，会绕过动作槽与串行化]

### 机制：Worker 故障隔离与接管

读图目标：看清截止时间、探活与重排之间的责任边界。

```mermaid
sequenceDiagram
    accTitle: Worker 失联后调度器如何判定并接管
    participant R as 调度器
    participant W as Worker
    participant F as 新 Worker
    R->>W: 截止时间到达
    R->>W: ping 探活
    alt 及时 pong
      W-->>R: pong
      R->>R: 等待收尾
    else 无响应
      R->>W: kill
      R->>R: 记超时与崩溃
      R->>F: 重排未开始用例
    end
    Note over R,W: 意外退出不自动重排同一文件
```

调度器在 attempt 到达 deadline 时发送 `ping`，等待至少 `graceMs` 或 5 秒；如果 Worker 及时 `pong`，它允许 Worker 继续完成收尾，超时结果仍由执行器给出。没有 `pong` 才杀死 Worker，把当前 attempt 标为 timed-out，并把同一文件中尚未开始的用例重排到新 Worker。

```ts
// packages/e2e/src/run/scheduler.ts：探活与强制终止
watch(message: AttemptDeadlineMessage): void {
  this.unwatch();
  this.watched = {
    pair: pairKey(message.testId, message.agent, message.repeat),
    index: message.attempt,
    id: message.attemptId,
    startedAt: message.startedAt,
    timeoutMs: message.timeoutMs,
  };
  const check = (): void => {
    if (this.watched === undefined || !this.runner.alive) return;
    if (this.awaitingPong) {
      this.hung = this.watched;
      this.killed = true;
      this.runner.kill();
      return;
    }
    this.awaitingPong = true;
    this.watchAfter(Math.max(message.graceMs, MIN_PING_REPLY_MS), check);
    this.runner.send({ type: 'ping' });
  };
  this.watchAfter(message.remainingMs ?? message.timeoutMs, check);
}
```

```mermaid
flowchart TD
  accTitle: Worker 退出后的用例接管
  N0["Worker 故障"]
  N1["非挂起意外退出"]
  N2["WORKER_CRASH"]
  N3["跳过未开始用例"]
  N4["确认无响应并被杀"]
  N5["新 Worker 接管"]
  N0 -->|"区分退出类型"| N1
  N1 -->|"运行中用例得到"| N2
  N1 -->|"infrastructure 不可用"| N3
  N0 -->|"确认无响应并被杀"| N4
  N4 -->|"转交剩余未开始用例"| N5
```

源码行为里有一个重要区分：非挂起的意外退出不会自动重排同一文件，运行中的用例得到 `WORKER_CRASH`，未开始的用例按 infrastructure-unavailable 跳过；只有“确认无响应并被杀”的 Worker，调度器才把剩余未开始用例交给新 Worker。前者避免在未知副作用上盲目重跑整份文件；后者已经确认旧进程被终止，剩余未开始用例的隔离性更强。这里的动机属于设计推断，代码没有写明作者理由。

```mermaid
sequenceDiagram
  accTitle: Worker 失效如何隔离与接管
  participant N0 as "长任务执行器"
  participant N1 as "Worker"
  participant N2 as "新 Worker"
  N0 ->> N1 : 截止后探活
  N1 ->> N0 : pong 并完成清理
  N0 ->> N1 : 无响应则强杀
  N0 ->> N2 : 重排剩余用例
```

迁移到长任务执行器时，至少要保留“截止时间—探活—强杀—重排”的顺序，而不是超时即杀。代价是可能多等一个 grace 周期；更简单的替代是直接杀进程，但会把可收尾的慢清理也判成崩溃。边界测试：让 Worker 收到 ping 后仍能 `pong` 并完成清理，断言不会被强杀；再让 Worker 卡住不响应，断言剩余用例在新 Worker 上继续。

### 机制：Trace 延迟提交与可验证回放

读图目标：看清一次暂存 trace 在 attempt 结束时如何确认或淘汰。

```mermaid
flowchart TD
    accTitle: attempt 结束时暂存 trace 如何确认或淘汰
    A([attempt 结束]):::entry --> B{确认条件满足}:::core
    B -->|是| F{流程与旧记录一致}:::core
    B -->|否| C{失败牵连记录}:::core
    C -->|是| D[删除旧记录]:::danger
    C -->|否| E([保留未确认状态]):::warn
    F -->|是| G([保留旧记录]):::ok
    F -->|否| H[写入新记录]:::store
```

`StepTraceSession` 在步骤通过时只把 trace 放进 `cache.staged`；`attempt` 结束后，`ContextRecordings.settle()` 才调用 `settleStagedTraces()`。确认条件是 attempt 通过，或后续某个检查已经到达该步骤的 `firstCheck`；如果记录被失败牵连，则删除旧文件，否则保留为未确认。

```ts
// packages/core/src/cache/context.ts：只有确认过的暂存 trace 才写盘
const confirmed = failure === undefined && Number.isFinite(firstCheck) &&
  (settlement.passed === true || firstCheck <= settlement.lastVerifiedStepIndex);
if (!confirmed) {
  const deletes = (failure?.implicates ?? settlement.implicatesUnconfirmed) && context.store.delete !== undefined;
  const deleted = deletes && await context.store.delete!(entry.keyHash).then(() => true, () => false);
  tell(entry.kind === 'keep' && deleted ? 'evicted' : 'unconfirmed');
  continue;
}
if (entry.kind === 'keep') {
  tell('kept');
  await completeProvenance(context.store, entry);
  continue;
}
if (await holdsSameFlow(context.store, entry.keyHash, entry.trace)) {
  tell('kept');
  continue;
}
const written = await writeRecording(context.store, entry, entry.trace);
tell(written === undefined ? 'not-written' : 'saved');
```

`no-verdict` 是一个特殊出口：模型不可达、hook 失败或取消导致的步骤没有结论时，不淘汰旧记录；取消整个 run 也不会结算暂存区。这与“测试失败就删缓存”的直觉不同，源码通过 `settlement` 为空和 `outcome === 'no-verdict'` 两条路径把这类情况排除。

```mermaid
flowchart TD
  accTitle: 写入与确认如何防止脏缓存
  N0["Agent 工具链"]
  N1["暂存"]
  N2["外层任务"]
  N3["attempt 级生命周期"]
  N4["文件"]
  N5["旧记录"]
  N0 -->|"先写入暂存"| N1
  N2 -->|"成功或显式检查确认"| N1
  N1 -->|"确认后提交"| N4
  N3 -->|"后续断言失败则删除"| N4
  N3 -->|"模型不可达时保留"| N5
```

迁移到自己的 Agent 工具链时，把“写入”与“确认”拆成两次提交：先暂存，再由外层任务的成功或显式检查确认。代价是必须有 attempt 级生命周期；更简单的替代是每步立即写，但无法防止后续失败留下的脏缓存。边界测试：录制成功后让后续断言失败，断言文件被删除；让模型不可达但其前一步已成功，断言旧记录不被误删。

::warning[CI 默认把未显式声明的 cache 降为只读，严格模式还会让缺失记录直接失败]

## 实践建议与设计启示

### 最小接入：从零到一条可回放用例

读图目标：看清接入需要的最少文件、命令与输出位置。

```mermaid
flowchart TD
    accTitle: 最小接入需要哪些文件与命令
    A([e2e.config.ts]):::entry --> C[e2e run]:::core
    B([tests/upgrade.e2e.ts]):::entry --> C
    C --> D[[Web 引擎]]:::external
    D --> E[(浏览器)]:::store
    C --> F[(.e2e/cache)]:::store
    C --> G[(.e2e/report.json)]:::store
    H([CI 命令]):::entry --> C
```

配置里只保留 target、Agent 模型与可选的服务启动；测试文件只负责声明行为。第一次运行写入 `.e2e/cache` 与报告，后续 CI 以只读方式回放并上传 `.e2e/`。下面配置来自仓库的 Vite 示例，注释为讲解补充。

```ts
// e2e.config.ts（节选，来自 examples/with-vite）
import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { gateway } from 'ai';

export default {
  agents: {
    default: { model: gateway('openai/gpt-6-luna-fast') },
  },
  services: {
    app: server({
      executable: 'npm',
      args: ['run', 'dev'],
      port: 5173,
      host: 'localhost',
      reuseExisting: true,
    }),
  },
  targets: [{ engine: web({ app: { service: 'app' } }) }],
} satisfies E2EConfig;
```

```bash
pnpm add -D e2e @e2e-dev/web
pnpm exec e2e init
pnpm exec e2e run
git add .e2e/cache
git commit -m "record replay cache"
CI=1 pnpm exec e2e run --strict-cache
```

`server()` 让 runner 启动并等待开发服务；`web({ app: { service: 'app' } })` 把服务 URL 交给引擎；`agents.default` 决定 `agent.act` 使用哪个模型。只跑 locator 的套件可以不配置模型，也不需要模型 key。

### 部署边界

读图目标：看清一次 CI 运行中哪些部分在本机，哪些依赖外部服务。

```mermaid
flowchart TD
    accTitle: 运行时的本机进程与外部依赖边界
    subgraph CI[CI 运行器]
        A[CLI 与调度器]:::core
        B[[隔离 Worker]]:::async
        C[[Web 引擎]]:::external
    end
    subgraph Host[运行主机]
        D[(浏览器)]:::store
        E[(.e2e 输出)]:::store
    end
    F[模型网关]:::external
    G[浏览器下载源]:::external
    A --> B --> C --> D
    B -.-> F
    C -.-> G
    A --> E
```

调度器、Worker 与 Web 引擎都在 CI 运行器上，Worker 是独立子进程，浏览器由引擎启动；模型网关只在 live Agent 或无法复用检查的断言上被访问；首次运行时引擎还需要从下载源获取浏览器。CI 默认 `workers: 1`、失败重试一次，并把未显式配置的 cache 设为只读，可用 `--workers`、`--retries` 和显式 `cache: 'read-write'` 覆盖。

### 选型：先确定性，再 Agent

读图目标：看清什么时候用 locator，什么时候才把步骤交给 Agent。

```mermaid
flowchart TD
    accTitle: 怎样在确定性步骤与 Agent 步骤之间选择
    A([要测的行为]):::entry --> B{定位是否稳定}:::core
    B -->|稳定| C[locator 与 expect]:::ok
    B -->|易变| D{CI 能否调模型}:::core
    D -->|不能| E[act 加严格回放]:::ok
    D -->|能| F[act 实时执行]:::warn
    E --> G[提交 Trace 缓存]:::store
```

稳定、必须精确检查的交互优先 `screen` 与 `expect`；UI 变化大但结果可描述时，用 `agent.act` 规划路径，再配一个确定性断言。需要零模型 CI 时，把 `agent.act` 的录制提交到仓库，并用 `--strict-cache` 验证缺失与失配都会失败。视觉判断、探索式断言或带 `unique()` 参数的断言仍应准备实时模型回退。

### 排障：先看失败码，再看环境

读图目标：看清不同失败码对应的下一步，而不是盲目加超时。

```mermaid
flowchart TD
    accTitle: 从失败码定位回放引擎与超时问题
    A([步骤失败]):::entry --> B{失败码}:::core
    B -->|无记录| C[补录并提交]:::warn
    B -->|记录失配| D[核对界面与键后重录]:::warn
    B -->|引擎错误| E[doctor 与目标检查]:::warn
    B -->|超时| F[查预算与挂起]:::danger
    C --> G([只读重放]):::ok
    D --> G
    E --> H([修复后重跑]):::ok
    F --> H
```

`REPLAY_MISSING` 表示没有记录、记录不完整、存在 replay gap 或缺少检查：先看该步骤的 cache detail，再在读写模式补录并提交。`REPLAY_STALE` 表示记录在但键或交互不再匹配：核对是否改了指令、Agent 上下文、app identity 或 YAML 检查。`ENGINE_FAILURE`、`APP_UNREACHABLE` 与 `TEST_TIMEOUT` 则分别回到目标环境、引擎资源和预算/挂起路径。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 引擎只做即时查询，轮询与严格匹配归 harness | 把平台差异压进窄接口，策略集中在上层 | 单一平台可合并适配器类，但保留单次查询语义与错误类别 | 用一个 fake engine 返回一次性结果，断言多次匹配由 harness 报错 |
| Worker 经 JSON 协议接收身份与选项 | 不跨进程传递函数、闭包和 live handle | 浏览器启动昂贵时可复用 runtime，但每个 attempt 仍开新 handle | 杀 Worker 后确认结果收敛，且下一条用例不继承半初始化会话 |
| 变更动作与工具共享动作槽，经队列串行 | 副作用提交前先占预算并排队 | 工具少时可简化为单锁，但要保留“变更声明”与超时 | 并行触发两个变更工具，断言只启动一个且预算被耗尽 |
| Trace 先暂存，attempt 结束再确认或淘汰 | 写入前必须有独立于模型自述的验证证据 | 支付、下单等场景应把后置检查换成外部 API 对账 | `agent.act` 通过后让后续断言失败，断言旧记录被淘汰 |
| 会话加密并绑定 run、target、engine 版本 | 可复用状态必须有身份与过期边界 | 单进程无跨测试复用时可改为内存 token | 用错误 engine 版本加载会话，断言被拒绝且磁盘无明文秘密 |

```mermaid
classDiagram
  accTitle: 模型缓存与Worker的失败边界
  class N0["可验证的失败边界"]
  class N1["模型"]
  class N2["缓存"]
  class N3["后续检查"]
  class N4["Worker"]
  class N5["调度器"]
  N0 ..> N1 : 先定义再接入
  N1 ..> N0 : 不能独自决定结果可信
  N2 ..> N0 : 受同一失败边界约束
  N2 ..> N3 : 必须由后续检查证明
  N4 ..> N0 : 受同一失败边界约束
  N5 ..> N4 : 掌握可保留结果
```

这些实践背后是同一条判断：::principle[先定义可验证的失败边界，再接入模型]。模型可以规划路径，但不能独自决定结果是否可信；缓存可以复用动作，但必须由后续检查证明它仍然成立；Worker 可以被杀掉，但调度器必须知道哪些结果还能保留。

## 参考来源

### 相关高星 GitHub 仓库

- [microsoft/playwright](https://github.com/microsoft/playwright)：对照其 locator、自动等待与可重试断言模型，理解 e2e 为什么把轮询留在 harness，而让引擎只做单次查询。
- [browser-use/browser-use](https://github.com/browser-use/browser-use)：对照“模型写 Python 并在 REPL 执行”的宽行动空间，理解 e2e 为什么把动作限制在可记账、可回放的语义动词上。

### 相关深度文章与官方资料

- [Auto-waiting | Playwright](https://playwright.dev/docs/actionability)：说明 actionability 检查、自动重试与 `force` 的边界，是理解引擎/测试框架职责划分的直接对照。
- [Building effective agents | Anthropic](https://www.anthropic.com/engineering/building-effective-agents)：总结 agent 循环、工具设计与停止条件，可用来对照 e2e 的步骤预算与动作槽设计。
- [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/)：阅读 Web 引擎的 CDP 命令与事件时使用的官方协议参考。
