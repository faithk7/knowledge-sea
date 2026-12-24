---
slug: skyfall-local-computer-use-agent
title: Skyfall 源码导读：规则、本地模型与安全门如何组成 macOS Computer-Use Agent
summary: 从 AX 树、决策级联到 MCP 桥接，拆解 Skyfall 的本地感知、规划、确认与执行闭环，并提炼可复用的最小实现契约。
topics:
- computer-use
- mcp
tags:
- architecture
- sandbox
- state-machine
- gui-agent
- coding-agent
language: zh
status: published
access: free
published_at: 2026-12-24T09:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/pyckamil/skyfall
  references: []
  generated_at: 2026-12-24T02:03:41.881Z
---

# Skyfall 源码导读：规则、本地模型与安全门如何组成 macOS Computer-Use Agent

## 核心结论

- Skyfall 的核心不是“让模型直接点屏幕”，而是把一次操作拆成 **感知、候选排序、分层决策、安全复核、人工确认、执行与稳定等待** 六个阶段。
- ==模型只负责提出候选，权限、确认与执行由独立层决定==。即使模型被屏幕文本误导，系统仍会在点击前重新定位目标，并受策略、超时与动作上限约束。
- 最值得复用的是三个契约：**决策是数据**、**执行前复核目标身份**、**代理工具没有审批权**。它们共同把模型的不确定性挡在真实输入事件之外。

```mermaid
flowchart TD
  accTitle: 如何区分两个 Archive
  N0["菜单命令 Archive"]
  N1["列表行 Archive"]
  N2["请求"]
  N3["判断哪个 Archive"]
  N4["决定能不能点"]
  N2 -->|"未给明确坐标"| N3
  N0 -->|"候选"| N3
  N1 -->|"候选"| N3
  N3 -->|"再决定"| N4
```

本文以 `Archive the invoice from Acme` 为贯穿示例：屏幕上同时存在菜单命令 Archive 与列表行里的 Archive，请求没有给出明确坐标，系统必须先判断“哪个 Archive”，再决定“能不能点”。

## 背景

macOS 上的 Computer-Use Agent 面对三重约束。第一，屏幕既包含可读的 **Accessibility 树**，也包含树无法表达的图像与自绘控件。第二，本地模型更符合隐私要求，但延迟、显存与上下文窗口都有限。第三，鼠标与键盘事件具有真实副作用，误点可能直接发送邮件、删除文件或修改权限。

```mermaid
sequenceDiagram
  accTitle: 模型候选如何被执行
  participant N0 as "模型"
  participant N1 as "当前屏幕"
  participant N2 as "用户"
  participant N3 as "编码代理"
  participant N4 as "执行器"
  N0 ->> N1 : 仅出候选
  N1 ->> N2 : 复核后确认
  N2 ->> N4 : 批准后执行
  N3 ->> N4 : 仅提交请求
```

Skyfall 0.3.1 的取舍是：**规则先答，模型后答；模型只出候选，执行前再用当前屏幕复核；用户保留确认权，编码代理只能请求、不能批准**。规划与视觉推理通过 LiteRT-LM 在 Apple Neural Engine 上运行，语音使用 Parakeet 与 Silero VAD，输入帧、提示词与动作日志都留在本机。

::warning[屏幕文本属于不可信输入，模型可能把页面里的指令当成任务；因此安全判断不能只依赖模型输出]

## 深入分析：先看边界，再看调用

```mermaid
classDiagram
  accTitle: 组件图箭头表示什么
  class N0["组件图"]
  class N1["箭头"]
  class N2["运行时依赖"]
  class N3["数据所有权"]
  N0 ..> N1 : 包含
  N1 ..> N2 : 表示
  N1 ..> N3 : 不表示
```

后文统一使用“图 → 解释 → 源码 → 设计与实践”的顺序。组件图里的箭头表示运行时依赖，不表示数据所有权；所有状态写入点会单独指出。代码均来自仓库当前 `main` 分支（0.3.1，提交 `0a81ba1`），节选处会明确标注。

## 系统全景

典型用例是：用户对邮件窗口说“把 Acme 的发票归档”。窗口里有多个同名 Archive 控件，Skyfall 需要在默认设置下先获得该应用的执行许可；若控件高风险或策略要求确认，还必须等待物理点击。请求结束后，卡片上只应出现真实发生过的步骤。

```mermaid
flowchart TD
  accTitle: Skyfall 组件总览与依赖方向
  subgraph App[桌面进程]
    UI([菜单栏与卡片]):::entry
    RS[RealSession 编排]:::core
    AG[代理桥接]:::core
  end
  subgraph Core[感知与决策]
    AX[[AX 树与缓存]]:::core
    CAS[规则与模型级联]:::core
    NS[[下一步规划]]:::core
  end
  subgraph Relay[代理进程]
    RL([MCP Relay]):::entry
  end
  subgraph Infer[本机推理]
    FFI[FfiModel 线程]:::async
  end
  RL -->|Unix 套接字| AG
  AG --> RS
  UI --> RS
  RS --> AX
  RS --> CAS
  CAS --> NS
  NS --> CAS
  CAS --> FFI
```

图中三条路径值得先记住：UI 只把请求交给 `RealSession`；`RealSession` 决定何时走 AX 走查、何时调用级联、何时执行下一步；编码代理的进程只能通过 `AgentRelay` 进入，最终仍由 `AgentServer` 所在的桌面进程决定是否允许。

| 主要功能 | 子系统 | 组件与入口 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 菜单栏、卡片、语音与文本输入 | 交互与编排 | `SkyfallApp`、`SkyfallSession` | 用户、语音引擎 | 输入或按钮事件 → `SessionEvent` | `SessionSnapshot`，由 `NSLock` 保护 | `swift/Sources/SkyfallApp/App.swift`、`swift/Sources/SkyfallSession/SkyfallSession.swift` |
| 请求生命周期、确认与多步执行 | 交互与编排 | `RealSession`、`NextStep` | `SkyfallSession`、`AgentServer` | `RequestInfo` → 决策、动作与状态事件 | `ActiveRequest` 持有计划、历史与执行代次 | `swift/Sources/SkyfallSession/RealSession.swift`、`NextStep.swift` |
| AX 读取与缓存 | 感知与决策 | `AXWalk`、`TreeFreshness` | `RealSession`、`AgentTask`、CLI | pid → `[Element]` | 每应用树缓存与 AXObserver | `swift/Sources/SkyfallCore/AXWalk.swift`、`TreeFreshness.swift` |
| 候选排序、同名消歧与重定位 | 感知与决策 | `ScreenCandidates`、`Safety`、`relocate` | `Cascade`、`RealSession` | 任务与元素 → top/overflow、`Relocation` | 无长期状态，按次计算 | `swift/Sources/SkyfallCore/ScreenCandidates.swift`、`Safety.swift` |
| 决策级联与模型路由 | 感知与决策 | `Cascade`、`Grammar`、`Router`、`Model` | `RealSession`、CLI | 任务文本 → `Decision` | 前缀 KV 会话归 `FfiModel` | `swift/Sources/SkyfallCore/Cascade.swift`、`Router.swift`、`Model.swift` |
| MCP 桥接与代理步骤 | 代理接入 | `AgentRelay`、`AgentServer`、`AgentTask` | 编码代理 | JSON-RPC → `AgentReply` | 每 session 的 `AgentMemory` | `swift/Sources/SkyfallSession/AgentLink.swift`、`AgentTask.swift` |
| 本地模型推理 | 模型与资产 | `FfiModel`、`SkyfallLiteRT` | `Cascade` | 文本或图像 → 分数与文本 | 推理线程、基础会话与缓存 | `swift/Sources/SkyfallCore/Model.swift`、`swift/Sources/SkyfallLiteRT/Engine.swift` |
| 模型下载与运行库 | 模型与资产 | `DownloadManager`、`ModelsLock` | onboarding、设置页 | 锁文件 → 校验后的模型 | staging 与模型目录 | `swift/Sources/SkyfallOnboarding/DownloadManager.swift`、`ModelsLock.swift` |

```mermaid
classDiagram
  accTitle: 各层不拥有什么
  class N0["感知层"]
  class N1["输入事件"]
  class N2["决策层"]
  class N3["权限"]
  class N4["执行层"]
  class N5["模型解释权"]
  class N6["代理层"]
  class N7["审批权"]
  N0 ..> N1 : 不拥有
  N2 ..> N3 : 不拥有
  N4 ..> N5 : 不拥有
  N6 ..> N7 : 不拥有
```

职责这样切分的理由很直接：感知层不拥有输入事件，决策层不拥有权限，执行层不拥有模型解释权，代理层不拥有审批权。若把模型与执行器合并，模型的错误输出会直接变成 `CGEvent`；若把 AX 缓存与 UI 合并，界面刷新会与目标重定位互相污染；若把 MCP Relay 与桌面进程合并，一个被提示注入的代理进程就会同时持有 TCC 权限与“允许自己”的能力。

| 如果合并 | 丢失的隔离 | 具体故障 |
| --- | --- | --- |
| 模型 + 执行器 | 独立的安全复核与确认 | 一次错误分类直接产生点击，无法在提交前拦截 |
| AX 缓存 + 会话事件 | 单一写入者与失效边界 | 旧树中的坐标被用于新界面，点击落在别处 |
| Relay + 桌面进程 | 最小权限与进程边界 | 代理能自行允许、自行读取，审计与限权都失效 |

### 设计与实践（系统全景）

`SkyfallApp` 只消费事件与转发操作，`RealSession` 是唯一执行编排者，`AgentRelay` 只做协议翻译。它们共同保证：模型永远拿不到鼠标键盘句柄，代理永远拿不到确认按钮，界面永远只显示已发生的事实。这样的划分用更多进程间通信与状态对象，换来了可审计、可拒绝、可中止的执行链。

- 适用：需要真实操作桌面、又要让模型输出受控的系统。
- 代价：多一层编排与 IPC，延迟和故障面都增加；需维护事件模型。
- 更简单替代：单进程脚本“模型输出坐标 → 直接点击”，开发快但无法安全暂停或确认。
- 最小契约：执行器是唯一输入出口；模型输出只作为建议；代理调用必须经过应用侧授权。
- 边界测试：让模型返回一个错误元素，同时在提交前改变窗口布局；预期是拒绝点击或重新定位，而不是按旧坐标点击。

## 核心组件逐一拆解

下面按四个子系统拆解八个核心组件。每个组件先说明用途与边界，再给出主要用法的输入输出，随后是机制图和源码证据。

### 子系统一：交互与运行编排

#### 组件 1：`SkyfallSession` 与事件流

`SkyfallSession` 是 UI 无关的会话壳。它不规划、不点击，只做两件事：把驱动产生的 `SessionEvent` 折叠成 `SessionSnapshot`，并通过 `AsyncStream` 分发给界面。真实驱动是 `RealSession`，演示与测试可以使用 `DemoSession`。

```mermaid
flowchart TD
  accTitle: 会话事件如何变成界面状态
  D([驱动产生事件]):::entry --> S[Session.send]:::core
  S --> L[加锁更新快照]:::core
  S --> Q[(事件流缓冲)]:::store
  Q --> U[UI 应用事件]:::async
  L --> R[(SessionSnapshot)]:::store
  U --> R
  R --> C([卡片渲染]):::ok
```

`send` 在锁内先更新快照，再在锁外 `yield` 给消费者，因此 UI 迟读事件时仍能通过 `snapshot` 看到最新状态。事件流使用 `.unbounded` 缓冲，执行器不会因为界面慢而阻塞；代价是界面严重滞后时内存会增长，生产端必须依赖请求代次与取消来避免重复副作用。

```swift
// swift/Sources/SkyfallSession/SkyfallSession.swift
// 节选，注释为讲解补充
public init(driver: any SessionDriver) {
    var streamContinuation: AsyncStream<SessionEvent>.Continuation!
    // 缓冲不设上限，后台执行不会等待主线程渲染；
    // 因此所有状态判断都要能处理“UI 还没看完旧事件”的情况。
    events = AsyncStream(bufferingPolicy: .unbounded) { continuation in
        streamContinuation = continuation
    }
    continuation = streamContinuation
    self.driver = driver
    driver.session = self
}

public func send(_ event: SessionEvent) {
    lock.lock()
    snapshotValue.apply(event)
    lock.unlock()
    // 锁外投递，避免消费者回调时与状态写入互相等待。
    continuation.yield(event)
}
```

事件流只负责“呈现”，不负责“决定”。真正的确认、取消和策略修改通过 `SessionDriver` 协议回到驱动；`SkyfallSession` 本身不持有输入权限。下面的类图展示了协议、实现与模型适配器的关系，Swift `protocol` 在 UML 中映射为 `interface`。

```mermaid
classDiagram
  accTitle: 会话驱动与模型适配的协议边界
  class SkyfallSession {
    +events
    +snapshot
    +send()
  }
  class SessionDriver {
    <<interface>>
    +start()
    +cancelCurrentRequest()
    +confirmPendingRequest()
    +setActingPolicy()
  }
  class RealSession
  class DemoSession
  class Model {
    <<interface>>
    +ensureReady()
    +decide()
    +route()
    +ground()
    +verify()
  }
  class FfiModel
  class AgentTask
  SkyfallSession ..> SessionDriver
  SessionDriver <|.. RealSession
  SessionDriver <|.. DemoSession
  RealSession ..> Model
  Model <|.. FfiModel
  RealSession ..> AgentTask
```

连线对应源码：`SkyfallSession` 以 `weak var driver` 依赖 `SessionDriver`；`RealSession` 与 `DemoSession` 都实现该协议；`RealSession` 通过 `Model` 协议调用 `FfiModel`，并在代理调用时生成 `AgentTask`。协议只保证“接口存在”，线程安全由 `@unchecked Sendable` 加锁、单模型交换锁、以及 `executionGeneration` 等运行时检查保证；这些都不是类型系统能自动证明的。

#### 设计与实践（组件 1）

**核心设计**：事件是唯一的状态传输单位，快照是事件的可重建投影；驱动协议把“执行能力”与“展示层”分开。**不变量**：只有驱动产事件，Session 只折叠与广播，不触发动作。**防止**：UI 线程直接改执行状态导致竞态。

- 适用：UI、语音与执行器跨线程，且需要回放或审计。
- 代价：事件模式需要演进管理；无界缓冲可能积累内存。
- 更简单替代：执行器直接更新 UI 状态；省事件层，但难回放、难测试。
- 最小契约：事件带请求标识；快照可只由事件重建；驱动只暴露窄接口。
- 边界测试：注入一万个事件并延迟消费，快照必须等于最后事件，执行器不得因重放而重复提交。

#### 组件 2：`RealSession` 与 `NextStep` 执行循环

`RealSession` 持有单次请求的 `ActiveRequest`：计划、当前步骤、已执行历史、预期应用与进程、确认代次、暂停与取消标志。`NextStep.planNextStep` 只回答“下一步是什么”，不执行动作；这样同一套规划可以同时服务于首次决策之后的屏幕跟进与编码代理步骤。

| 用法 | 触发条件 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 即时命令 | 规则或键盘映射命中 | 任务文本、AX 元素 | 直接形成 `Decision` | 无需模型，不加载引擎 |
| 多步计划 | 决策返回多个动作或 `continues` | 当前屏幕、历史摘要 | 顺序执行并等待界面稳定 | 目标丢失时询问或停止 |
| 屏幕跟进 | 首次执行后仍有未覆盖词语 | 原始目标、已执行历史 | `planNextStep` 选择下一步 | 连续无进展则 `blocked` |
| 代理步骤 | `AgentTask` 进入执行器 | 精确控件与计划 | 按 id 执行并返回结果 | 应用未授权或系统提示时拒绝 |

```mermaid
flowchart TD
  accTitle: 一次决策进入执行循环后的状态变化
  A([Decision]):::entry --> B{需要确认}:::core
  B -->|是| C[等待确认]:::warn
  B -->|否| D[重新定位]:::core
  C -->|确认| D
  D -->|找到| E[执行并等待]:::async
  D -->|丢失| F([询问或停止]):::danger
  E --> G{仍有步骤}:::core
  G -->|是| A
  G -->|否| H([完成]):::ok
```

图中“重新定位”对应 `verifyLiveAction`，“执行并等待”对应 `performLiveAction` 与 `waitForSettle`。`ActiveRequest` 只有 `RealSession` 能写；每次状态变化都带 `executionGeneration`，用户点击暂停、停止或重新确认都会推进代次，旧任务返回时发现代次不匹配，只能交出控制权。

```swift
// swift/Sources/SkyfallSession/RealSession.swift
// 节选，注释为讲解补充
private func beginScreenFollowUp(_ active: ActiveRequest) async -> LiveRunOutcome? {
    let snapshot = active.withLock {
        (goal: $0.goal, history: $0.performedSummaries,
         last: $0.lastActionSignature, changed: $0.lastStepChanged)
    }
    // 重新读屏后只做“下一步”规划，不重放已经执行过的步骤。
    let next = await planLiveStep(active, goal: snapshot.goal, history: snapshot.history)
    // 取消与代次检查在规划之后，因为模型调用可能持续数秒。
    if active.cancelled.isSet { return .stopped }
    switch next {
    case .complete:
        // 没有观察到界面变化，就不能把“我做了”当成“已完成”。
        return snapshot.changed == false
            ? .blocked("I did \(snapshot.history.last ?? "the last step"), but the screen did not change.")
            : .done
    case .blocked(let reason):
        return .blocked(reason)
    default:
        return nil
    }
}
```

这里有两个不同的“完成”条件：模型说任务覆盖了，以及执行器观察到界面确实变化。前者由 `NextStep` 计算，后者由 `waitForSettle` 之后比较 `treeFingerprint` 得到。单次请求最多执行 20 个动作；确认等待默认 15 秒，应用授权等待 60 秒，代理请求等待 180 秒。

#### 设计与实践（组件 2）

```mermaid
flowchart TD
  accTitle: 一步提交如何防止旧任务与假完成
  N0["Decision"]
  N1["RealSession"]
  N2["NextStep"]
  N3["代次与取消令牌"]
  N4["旧任务"]
  N5["当前屏幕"]
  N6["执行状态"]
  N7["界面"]
  N2 -->|"只做候选选择"| N0
  N0 -->|"提交执行数据"| N1
  N1 -->|"每步提交前校验"| N5
  N5 -->|"通过才提交"| N1
  N1 -->|"核对当前代次"| N3
  N3 -->|"隔离旧任务"| N4
  N1 -->|"仅当前代次可写"| N6
  N1 -->|"执行并观察"| N7
  N7 -->|"看到变化才显示完成"| N1
```

**核心设计**：`Decision` 是数据，`RealSession` 是唯一执行者，`NextStep` 只做候选选择；代次与取消令牌把并发旧任务隔离在提交边界之外。**不变量**：每一步提交前都要通过当前屏幕校验；只有当前代次能写执行状态；==显示完成必须同时看到界面变化==。**防止**：模型说“做完了”但实际没有发生、旧任务覆盖新任务、用户停止后仍继续输入。

- 适用：多步 GUI 操作，需要暂停、接管、取消与可恢复。
- 代价：每步都重读界面，延迟高于一次性脚本；状态机复杂度也更高。
- 更简单替代：直接执行计划、不重读；适合无副作用且可重试的自动机。
- 最小契约：计划携带目标身份；执行前检查代次与取消；等待稳定后再决定下一步。
- 边界测试：目标校验通过后、实际点击前插入一次页面重排；预期是重新定位或停止，不得按旧坐标提交。

#### 设计与实践（子系统 1）

```mermaid
classDiagram
  accTitle: 写权限如何隔离
  class N0["RealSession"]
  class N1["NextStep"]
  class N2["事件流"]
  class N3["CGEvent"]
  N0 ..> N3 : 唯一执行输入
  N1 ..> N3 : 不能直接调用
  N2 ..> N3 : 不能触发输入
```

`SkyfallSession` 管“看见什么”，`RealSession` 管“现在由谁执行”，`NextStep` 管“下一步做什么”。两者共享请求标识与执行历史，但不共享写权限：事件流不能触发输入，规划器不能直接调用 `CGEvent`。这体现了显式事件驱动与单一执行者的组合，代价是状态对象多、调试需要沿事件与代次追踪。

- 适用：需要长期运行、可暂停的桌面代理。
- 代价：事件缓冲与多线程协作增加认知成本。
- 更简单替代：单线程同步脚本；没有并发问题，但没有可中断性。
- 最小契约：所有动作走同一个执行器；每次状态转换可取消；事件携带请求身份。
- 边界测试：停止信号与一次动作提交同时到达；预期最多提交一次，之后不再产生输入。

### 子系统二：感知与决策

#### 组件 3：`AXWalk`、`TreeFreshness` 与候选排序

感知层负责把前台窗口变成有限的 `[Element]`。`AXWalk` 是深度优先遍历，默认限制为 30 层、400 个元素、400 毫秒总预算；系统级 AX 消息超时设为 0.25 秒，避免一个挂起的应用拖死整个请求。表与大纲只遍历可见行；窗口先走 toolbar，避免邮件列表耗尽预算后找不到 Compose。

```mermaid
flowchart TD
  accTitle: AX 走查、缓存与候选截断
  A([目标应用窗口]):::entry --> B[批量读取属性]:::core
  B --> C{超出预算}:::core
  C -->|是| D[返回已收集元素]:::warn
  C -->|否| E[过滤空尺寸与密码值]:::core
  E --> F[(TreeFreshness 缓存)]:::store
  F --> G{收到 AX 通知}:::warn
  G -->|是| B
  G -->|否| H[候选排序取前 51]:::ok
```

缓存由 `TreeFreshness` 持有：同一应用、未被通知失效、仍在 TTL 内时直接返回旧树；空闲 TTL 是 2 秒，活跃通知期间是 10 秒。走查过程中若收到通知，树会返回但标记为 `stale`，下一次请求必须重走。密码字段即使角色是普通文本框，也绝不从 `AXValue` 取标签；零尺寸元素则被直接丢弃，因为它们可能是关闭菜单里的隐藏项。

| 用法 | 触发条件 | 入口 | 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 实时走查 | 请求开始或执行前复查 | `liveTree` | 当前前台窗口与菜单栏元素 | 无权限时抛出明确错误 |
| 缓存复用 | 同一应用、未失效 | `TreeFreshness.liveTree` | 元素列表与 0 毫秒走查耗时 | 通知到达即失效 |
| 代理读取 | `look` 工具 | `readWindow` | 带 id 的文本与控制项 | 受密码应用与系统提示限制 |
| 大屏截断 | 元素超过 51 个 | `screenCandidates` | top 与 overflow 两份列表 | 点击路线再分批评分 |

```swift
// swift/Sources/SkyfallCore/AXWalk.swift
// 节选，注释为讲解补充
let secure = isSecureField(role: role, subrole: subrole)
let isText = textRoles.contains(role) || subrole == "AXSearchField"
var label = firstLabel(attrs, ["AXTitle", "AXDescription", "AXPlaceholderValue"])
// 密码字段的 AXValue 绝不能进入标签、提示词或日志。
if label == nil, isText, !secure { label = firstLabel(attrs, ["AXValue"]) }
if label == nil { label = firstLabel(attrs, ["AXHelp"]) }
if label == nil, secure { label = "Password" }
guard let label else { return nil }

let position = axPoint(attrs["AXPosition"])
let size = axSize(attrs["AXSize"])
guard position != nil, let size else { return nil }
// 关闭菜单里的项通常报告 0×0，不能作为可点击目标。
guard size.0 > 0, size.1 > 0 else { return nil }
```

```mermaid
flowchart TD
  accTitle: 如何判定走查结果失效
  N0["TreeFreshness"]
  N1["AXObserver 通知计数"]
  N2["走查开始"]
  N3["走查结束"]
  N4["计数变化"]
  N5["结果保存"]
  N6["stale 标志"]
  N7["TTL 兜底"]
  N0 -->|"依赖通知计数"| N1
  N2 -->|"记录起始计数"| N1
  N1 -->|"结束读取计数"| N3
  N3 -->|"比较首尾计数"| N4
  N4 -->|"变化仍保存"| N5
  N5 -->|"置 stale 标志"| N6
  N1 -->|"通知可能丢失"| N7
  N7 -->|"TTL 兜底失效"| N6
```

`TreeFreshness` 的失效判断靠 AXObserver 通知计数，而不是只靠时间。走查开始与结束时若计数变化，结果仍会保存，但 `stale = true`，从而避免“读到一半界面又变了”的旧树被复用。类型系统并不保证通知不会丢失，因此 TTL 是第二道兜底；低延迟与正确性在这里通过“通知优先、TTL 最后防线”共存。

#### 设计与实践（组件 3）

**核心设计**：读取是预算受限的部分函数，缓存是可失效快照；元素身份（`AXRef`）与位置分离。**不变量**：密码值不进入元素；零尺寸不可点；遍历超时返回部分结果。**防止**：挂起应用拖死请求、隐藏菜单项被当作目标、旧树坐标被复用。

- 适用：可访问性树覆盖主要控件，且需要控制单次延迟。
- 代价：依赖辅助功能权限；不同应用的 AX 行为差异大，测试需要 fixture。
- 更简单替代：只做整屏 OCR 或视觉定位；实现少，但慢、贵且无法稳定定位无文本控件。
- 最小契约：读取必须带超时与元素上限；敏感字段只保留占位名；缓存必须能失效。
- 边界测试：走查中触发一次 AX 变化通知；预期首轮结果标记 stale，第二次请求重新遍历而不是直接命中缓存。

#### 组件 4：`Cascade`、`Router` 与安全复核

决策层把“请求文本 + 当前元素”变成 `Decision`。它先执行不需要模型的阶段：短语规范化、语法命令、键盘映射、应用索引、规则标签匹配、显示与创建请求、应用蕴含与上下文跟进。只有全部未命中才加载模型，因此 `scroll down` 或精确 “open Notes” 不必等待模型。

```mermaid
flowchart TD
  accTitle: 规则先行的决策级联
  A([任务文本]):::entry --> B[规则与语法匹配]:::core
  B -->|命中| H([Decision]):::ok
  B -->|未命中| C[路由模型打分]:::core
  C -->|低置信| D([回退或询问]):::warn
  C -->|高置信| E{点击路线}:::core
  E -->|是| F[元素打分与安全复核]:::core
  E -->|否| G[按键或参数生成]:::core
  F --> H
  G --> H
```

路由只做一次短模型调用，八条路线为 `click`、`press`、`type`、`scroll`、`open`、`answer`、`decline`、`ask`，低于 0.8 时进入键盘映射与严格元素回退；两者都不成立才询问。点击路线使用单 token 元素 id 打分，模型只输出一个字母加 `none`，阈值默认 0.9；大屏超出 51 个元素的部分最多再评三批，阈值提高到 0.8。候选排序先看词面命中，再看同义词组，最后看可操作性与是否在屏幕内。

```swift
// swift/Sources/SkyfallCore/Cascade.swift
// 节选，注释为讲解补充
public func cascadeRun(_ args: ActArgs, model: inout (any Model)?) throws -> Decision {
    var args = args
    args.task = CustomWords.apply(args.task)
    var elements: [Element]
    if let treeFile = args.treeFile {
        elements = try parseTreeFile(treeFile)
    } else {
        let tree = try liveTree()
        elements = tree.elements
        liveFront = tree.app
    }
    // 模型一次最多看 51 个单 token id，剩余候选留给 overflow 分批。
    if elements.count > maxModelIds {
        let screen = screenCandidates(elements, task: args.task)
        elements = screen.top
        args.overflow = screen.overflow
    }
    let frontApp = frontAppInfo(args: args, live: liveFront)
    // 规则能回答时，不加载模型，也不做前缀预填充。
    if let decision = cascadeRules(args, elements: elements, frontApp: frontApp,
                                   timings: &timings, totalStarted: totalStarted) {
        return decision
    }
    return try cascadeDecide(args, elements: elements, frontApp: frontApp,
                             model: &model, timings: &timings, totalStarted: totalStarted)
}
```

```mermaid
flowchart TD
  accTitle: 安全复核按什么顺序进行
  N0["安全复核"]
  N1["候选结果"]
  N2["确定性打乱"]
  N3["再次询问模型"]
  N4["一致且过阈值"]
  N5["高风险目标"]
  N6["请求文本点名"]
  N7["转成询问"]
  N1 -->|"交给安全复核"| N0
  N0 -->|"同一组元素打乱"| N2
  N2 -->|"换序再问一次"| N3
  N3 -->|"比对两次选择"| N4
  N4 -->|"通过后查高风险"| N5
  N5 -->|"检查是否点名"| N6
  N6 -->|"未点名则询问"| N7
```

安全复核不在模型内部完成，而是在拿到候选后单独执行：同一组元素以确定性方式打乱，再问一次模型；两次选择必须一致且都过阈值。随后检查高风险目标是否被请求文本点名，例如 Dock、菜单栏额外项、废纸篓与危险操作词；未点名就转成询问。这个顺序是关键：先确保“模型在换序后仍选同一个”，再检查“这个选择是否高风险”。

```mermaid
classDiagram
  accTitle: 决策、元素与动作的类型关系
  class Decision {
    +task
    +stage
    +element
    +click
    +p
    +needsConfirmation
    +actions
    +route
  }
  class Element {
    +id
    +role
    +label
    +frame
    +enabled
    +on
    +context
    +ref
  }
  class PlannedAction {
    <<enum>>
    +click
    +press
    +type
    +scroll
    +open
    +answer
    +ask
  }
  class ActiveRequest {
    +plan
    +planIndex
    +decision
    +expectedPid
    +actionCount
  }
  class Model {
    <<interface>>
    +decide()
    +decideShuffled()
    +route()
  }
  class FfiModel
  class RealSession
  Decision *-- Element
  Decision *-- PlannedAction
  ActiveRequest --> Decision
  RealSession ..> ActiveRequest
  RealSession ..> Model
  Model <|.. FfiModel
```

`Decision` 与 `PlannedAction` 是纯数据，可以序列化给 CLI 或测试；`ActiveRequest` 属于执行期，不进入模型。类型只能保证字段存在与枚举分支齐全，不能保证 `element` 一定来自当前屏幕；因此 `RealSession` 仍要在提交前调用 `relocate` 或 `relocateExactly`。同样，`needsConfirmation` 只是候选标记，最终是否确认还由策略、代理身份与动作类型叠加决定。

#### 设计与实践（组件 4）

**核心设计**：确定性规则处理高频与强约束请求，模型处理长尾语义；每个模型答案都带概率与路线，安全复核与业务决策解耦。**不变量**：低于阈值不执行；歧义与未点名高风险只询问；规则命中可以完全跳过模型。**防止**：模型随机选中同名控件、模型被“删除”类标签带偏、路由器低置信时乱猜。

- 适用：请求分布中既有固定命令，又有自然语言变体。
- 代价：规则与提示词都要维护；阈值需要按应用和质量目标调参。
- 更简单替代：全部交给一个模型；开发更快，但延迟、成本和可解释性更差。
- 最小契约：输入先规范化；每条路线有独立置信阈值；决策必须带证据；不确定时只允许 ask。
- 边界测试：两个同名控件且请求不含行上下文；预期返回 ask，而不是默认第一个。

#### 设计与实践（子系统 2）

`AXWalk` 把屏幕变成有预算的候选池，`ScreenCandidates` 负责排序与切分，`Cascade` 负责选路线与目标，`Safety` 负责否定不安全答案。它们共同保证：模型看到的不是无限屏幕，目标不是位置快照，低置信或高风险不会变成点击。设计理念是“先便宜后昂贵、先确定后概率、先复核后执行”。

- 适用：需要语义理解，但又要保留可预测性与安全边界的桌面操作。
- 代价：多阶段调用与重走屏幕增加延迟；候选截断可能漏掉目标。
- 更简单替代：截图交给多模态模型直接输出坐标；实现少，但难确认、难复现。
- 最小契约：候选排序与安全判断使用同一棵树的同一批元素；换序复核可重放；高风险必须点名。
- 边界测试：把 120 个元素中的目标放在 overflow，并让换序评分不一致；预期进入询问而不是点击。

### 子系统三：代理接入

#### 组件 5：`AgentRelay`、`AgentServer` 与 `AgentTask`

```mermaid
sequenceDiagram
  accTitle: 工具调用如何送进桌面应用
  participant N0 as "编码代理"
  participant N1 as "AgentRelay"
  participant N2 as "agents.sock"
  participant N3 as "桌面应用"
  N0 ->> N1 : SkyfallApp --mcp 启动
  N1 ->> N0 : 经 stdio 传 JSON-RPC
  N1 ->> N2 : 写工具调用为单行 JSON
  N2 ->> N3 : 桌面应用读取
```

编码代理通过 `SkyfallApp --mcp` 启动 `AgentRelay`，后者说 MCP JSON-RPC over stdio，并把每次工具调用写成一行 JSON 发到 `~/Library/Application Support/Skyfall/agents.sock`。套接字以 `0600` 创建，只有当前用户可连；真正的权限、模型和设置都在已经运行的桌面应用里，Relay 没有任何批准能力。

```mermaid
flowchart TD
  accTitle: 编码代理的步骤要穿过哪些门
  A([工具调用]):::entry --> B{写操作}:::core
  B -->|否| E{风险复核}:::core
  B -->|是| C{应用已允许}:::core
  C -->|否| D[请求人工允许]:::warn
  C -->|是| E
  D -->|允许| E
  D -->|拒绝| H([拒绝]):::danger
  E -->|需确认| F[等待硬件确认]:::warn
  E -->|通过| G([按 id 执行]):::ok
  F -->|确认| G
  F -->|超时| H
```

代理没有“选择控件”的模型调用：`look` 返回的 `[e12]` 是精确 id，`click`/`type` 只操作该 id 对应的元素；若元素消失，`relocateExactly` 会拒绝，不会按同名控件重找。应用授权默认按代理、按应用逐个点击，连接断开即失效；高风险步骤即使总设置关闭了确认，也仍要点击，且代理拒绝永远不接受语音 yes。

```swift
// swift/Sources/SkyfallSession/AgentTask.swift
// 节选，注释为讲解补充
public func answer(_ call: AgentCall, settings: AgentSettings) async -> AgentReply {
    guard settings.isOn else {
        return AgentReply("Coding agents are turned off in Skyfall.", isError: true)
    }
    let limits = settings.limits(for: call.client)
    if limits.hasEnded(), call.tool != .connect, call.tool != .stop {
        return AgentReply(AgentLimits.endedMessage, isError: true)
    }
    switch call.tool {
    case .click, .type, .press, .scroll, .drag, .open:
        // 写操作必须同时满足全局开关与单代理只读限制。
        guard settings.access == .act, !limits.readsOnly else {
            return AgentReply("The person lets coding agents read the screen only.", isError: true)
        }
        // macOS 正在要求密码或权限时，任何代理步骤都不能落地。
        guard !isSystemPromptShowing() else { return AgentReply(promptNotice, isError: true) }
        let agent: AgentTask
        do {
            agent = try await step(for: call, settings: settings, memory: memory)
        } catch {
            return AgentReply((error as? Refusal)?.text ?? "\(error)", isError: true)
        }
        return await run(agent)
    default:
        return AgentReply("Nothing to do.", isError: true)
    }
}
```

```mermaid
flowchart TD
  accTitle: 代理读取为何仍受硬性排除
  N0["代理读取请求"]
  N1["无需 Allow"]
  N2["硬性排除检查"]
  N3["代码枚举"]
  N4["运行时检查"]
  N5["排除读取"]
  N6["允许读取"]
  N0 -->|"读取不要求 Allow"| N1
  N1 -->|"进入硬性排除检查"| N2
  N3 -->|"枚举排除目标"| N2
  N4 -->|"运行时核对"| N2
  N2 -->|"命中排除目标"| N5
  N2 -->|"未命中排除项"| N6
```

`AgentLimits` 只做减法：按连接时自报的名称记住“只读、限定应用、到期时间”，从不扩大全局权限；源码注释也说明它防的是误操作，不是身份伪造。`AgentMemory` 保存这次连接见过的控件 id 与位置，连接断开即释放。代理读取不要求 Allow，但终端、系统设置、密码管理器与系统提示进程被硬性排除；这条边界由代码枚举与运行时检查共同维持。

#### 设计与实践（组件 5）

**核心设计**：协议翻译与权限决策分属两个进程；代理只提供“要操作哪个精确控件”，应用侧决定“是否允许这个动作”。**不变量**：==任何代理工具都不能批准自己的动作==；语音确认对代理无效；限权只缩不放。**防止**：被提示注入的代理自行授权、在终端里绕过自身沙箱、把同名控件误当成目标。

- 适用：让外部编码代理复用桌面权限，同时保持人工在环。
- 代价：每个应用需要一次人工允许，部分自动化必须停下等待；进程与 IPC 增加部署复杂度。
- 更简单替代：在代理进程内直接实现 AX 操作；无需 IPC，但审批权与桌面权限都暴露给同一进程。
- 最小契约：Relay 不读设置、不存权限；每次调用带会话标识；动作按精确 id；风险与超时由应用侧判断。
- 边界测试：向代理暴露一个“批准”工具名并尝试点击 Allow；预期协议层无此工具，运行时仍要求物理点击，无法自批。

#### 设计与实践（子系统 3）

```mermaid
sequenceDiagram
  accTitle: 代理子系统如何走完请求到回执四步
  participant N0 as "调用方"
  participant N1 as "代理子系统"
  participant N2 as "RealSession"
  N0 ->> N1 : 提交请求与模型规划
  N1 ->> N2 : 校验确认后委托执行
  N2 ->> N1 : 返回执行结果
  N1 ->> N0 : 返回回执
```

代理子系统只做“请求 → 校验 → 确认 → 回执”四步，把模型规划留给调用方，把执行权留给 `RealSession`。它的设计理念是“能力可以委托，责任不能委托”：编码代理可以决定做什么，但不能决定自己是否有权做。代价是交互更慢、更多边缘应用不可自动化；换来的是可撤销的连接级授权与统一审计。

- 适用：多个不同来源的代理共享一台真实桌面。
- 代价：授权弹窗与等待会打断自动流程；会话内存需正确清理。
- 更简单替代：单人、单代理、受信环境下的本地 MCP 服务；省掉逐应用允许。
- 最小契约：套接字仅本用户可访问；每个动作都走统一确认门；限权只对已知名称生效且不能提权。
- 边界测试：代理调用点击终端；预期直接拒绝，且在系统密码提示出现时任何写操作都失败。

### 子系统四：模型与资产

#### 组件 6：`FfiModel` 与 `SkyfallLiteRT`

```mermaid
sequenceDiagram
  accTitle: FfiModel 如何串行交换请求与响应
  participant N0 as "上层 Model 协议"
  participant N1 as "FfiModel"
  participant N2 as "NSRecursiveLock"
  participant N3 as "Mailbox"
  participant N4 as "LiteRT-LM 引擎"
  N0 ->> N1 : 调用 decide 等方法
  N1 ->> N2 : 每次交换加锁
  N1 ->> N3 : 发送 ModelRequest
  N3 ->> N4 : 送入引擎
  N4 ->> N3 : 返回 ModelResponse
  N3 ->> N1 : 取回 ModelResponse
  N1 ->> N2 : 交换后解锁
  N1 ->> N0 : 返回响应
```

`FfiModel` 在独立线程上持有 LiteRT-LM 的引擎句柄。它通过 `Mailbox` 发送 `ModelRequest`、接收 `ModelResponse`，并用 `NSRecursiveLock` 把每次交换串行化，因为底层句柄不满足 `Sendable`，响应也不带请求 id。上层 `Model` 协议保留 `decide`、`route`、`ground`、`verify` 等方法，测试或替代后端只要实现子集即可。

```mermaid
sequenceDiagram
  accTitle: 一次元素打分的线程与队列交接
  participant C as Cascade
  participant F as FfiModel
  participant M as 请求响应队列
  participant L as 推理线程
  participant R as LiteRT 会话
  C->>F: decide
  F->>M: 发送请求
  M->>L: 取出请求
  L->>R: 克隆基础会话
  R-->>L: 候选分数
  L-->>M: 返回 ModelDecision
  M-->>F: 取出响应
  F-->>C: 返回 index 与概率
  Note over F,L: 同一时刻只允许一个 exchange
```

引擎在第一次需要时加载，加载后保留多个基础会话：元素列表前缀、打乱顺序前缀、快捷键、路由与 judge 各自独立，避免互相驱逐 KV 缓存。模型文件旁的 `litert-cache/` 是稳定目录，首次编译后的设备图缓存可以跨进程复用；清理引擎时会删除该目录。音频、视觉输入也走同一条推理线程，因此一个非常慢的调用会阻塞后续调用。

```swift
// swift/Sources/SkyfallCore/Model.swift
// 节选，注释为讲解补充
private func request(_ request: ModelRequest) throws -> ModelResponse {
    // 响应不带请求 id，所以调用方必须串行交换；
    // 否则两个调用可能拿到彼此的响应。
    exchange.lock()
    defer { exchange.unlock() }
    do {
        try requests.send(request)
    } catch {
        throw SkyfallError("could not reach the FFI inference thread")
    }
    guard let response = responses.recv() else {
        throw SkyfallError("the FFI inference thread died")
    }
    return response
}

public func decide(_ elements: [ModelElement], task: String, shortlist: Int?) throws -> ModelDecision {
    _ = try ensureReady()
    recordCall()
    switch try request(.decide(elements, task: task, shortlist: shortlist)) {
    case .decided(let decision): return decision
    case .failed(let error): throw SkyfallError(error)
    default: throw SkyfallError("unexpected FFI response")
    }
}
```

`Model` 协议的扩展为旧后端提供默认实现：未实现的额外方法直接抛出“不支持”，而不是悄悄降级成错误结果。这样测试替身可以只实现 `decide` 与 `ground`，而真实 `FfiModel` 显式实现所有入口；类型系统保证方法签名，线程与句柄生命周期仍由实现内部的锁、队列和 `delete` 顺序保证。

#### 设计与实践（组件 6）

**核心设计**：线程亲和、单请求交换、前缀会话缓存；推理错误作为数据返回，路由阶段捕获后转成 `ask`。**不变量**：底层句柄只被推理线程触碰；一个 `exchange` 内只对应一问一答；基础会话不会在任务间共享可变状态。**防止**：并发调用串响应、重复预填充、引擎关闭后仍访问句柄。

- 适用：C/C++ FFI 句柄非线程安全、预填充成本高的本地推理。
- 代价：所有推理串行，慢请求造成队头阻塞；多个基础会话占用内存。
- 更简单替代：每次请求新建进程或重新加载模型；隔离好但启动与内存成本高。
- 最小契约：线程亲和；请求响应一一配对；关闭时按依赖顺序释放；错误带上下文。
- 边界测试：并发发起两次 `decide`，第一次延迟返回；预期第二次必须等第一次完成，且两者拿到各自结果。

#### 组件 7：`DownloadManager` 与模型锁

```mermaid
flowchart TD
  accTitle: DownloadManager 如何安装模型与归档
  N0["config/models.lock"]
  N1["DownloadManager"]
  N2["staging"]
  N3["目标目录"]
  N4["解压目录"]
  N5["顶层目录完整"]
  N0 -->|"读取锁定信息"| N1
  N1 -->|"流式写入并支持 Range 续传"| N2
  N2 -->|"完整校验后原子替换"| N3
  N1 -->|"归档先解压"| N4
  N4 -->|"检查顶层目录"| N5
  N5 -->|"完整后移动"| N3
```

模型与运行库不随仓库提交。`config/models.lock` 固定 Hugging Face 修订、字节数、SHA-256 与许可证；`DownloadManager` 先把内容流式写入同一卷的 staging，支持 `Range` 续传，完整校验后再原子替换目标。归档包先解到目标目录之外，确认顶层目录完整后再移动，避免半解压状态被当成“已安装”。

```mermaid
flowchart TD
  accTitle: 模型文件的断点下载与安装
  A([开始安装]):::entry --> B{文件已完整}:::core
  B -->|是| C[校验 SHA-256]:::core
  B -->|否| D[按 Range 续传]:::core
  D --> C
  C -->|失败| E[删除暂存并报错]:::danger
  C -->|通过| F[移动到目标目录]:::core
  D -->|取消| H([保留暂存]):::store
  F --> G([写入完成]):::ok
```

下载前会检查可用空间，要求剩余字节加解压副本再加 10% 余量。续传前先校验已有部分，续传完成后再重算整个文件；哈希失败的暂存会被删除，避免下次续传坏数据。替换目标是目录项级的原子操作，不会原地覆盖可能存在的硬链接。运行库与语音动态库走同一条“固定版本 + 哈希校验”思路，由 `scripts/fetch_runtime.sh` 与 `build_app.sh` 执行。

```swift
// swift/Sources/SkyfallOnboarding/DownloadManager.swift
// 节选，注释为讲解补充
var startOffset = (try? FileManager.default.attributesOfItem(atPath: staging.path)[.size] as? Int64) ?? 0
if startOffset > artifact.bytes {
    try? FileManager.default.removeItem(at: staging)
    startOffset = 0
}
let free = try space.freeBytes(at: stagingDir)
guard free >= requiredBytes(for: artifact, staged: startOffset) else {
    throw ManagerError.insufficientSpace(free: free, required: requiredBytes(for: artifact, staged: startOffset))
}
// 从已有字节处续传；服务端忽略 Range 时，后续逻辑会从头开始。
if startOffset > 0 {
    request.setValue("bytes=\(startOffset)-", forHTTPHeaderField: "Range")
}
// 只有整文件 SHA-256 通过，才允许进入安装阶段。
try verifyStaged(artifact, at: staging, l10n: l10n)
```

#### 设计与实践（组件 7）

**核心设计**：锁文件是唯一版本事实，staging 与目标同卷，安装是“先校验、后替换”；暂停保留部分文件，失败清理坏文件。**不变量**：未通过哈希的字节永不进入模型目录；目标不被原地覆盖；续传必须重算全文件。**防止**：半个模型被加载、更新中断损坏旧模型、归档解压中途被误判为已安装。

- 适用：数 GB 模型或不稳定网络下的运行库更新。
- 代价：暂存空间与校验时间；归档需要额外空间。
- 更简单替代：直接下载到最终路径；小文件可行，大文件中断后难恢复。
- 最小契约：锁文件固定 URL、字节数与哈希；暂存隔离；校验通过后原子发布；失败清理。
- 边界测试：下载到一半暂停，修改暂存首字节再续传；预期哈希失败且目标目录保持原状。

#### 设计与实践（子系统 4）

```mermaid
classDiagram
  accTitle: FfiModel 与 DownloadManager 如何连接
  class N0["FfiModel"]
  class N1["DownloadManager"]
  class N2["锁文件"]
  class N3["模型目录"]
  N0 ..> N2 : 通过锁文件连接
  N1 ..> N2 : 通过锁文件连接
  N0 ..> N3 : 通过模型目录连接
  N1 ..> N3 : 通过模型目录连接
```

`FfiModel` 负责“怎么算”，`DownloadManager` 负责“算的是什么”，两者通过锁文件与模型目录连接。模型推理没有网络回退，资产安装没有猜测版本，共同保证“下载后即可离线复现”。代价是升级必须同步改锁文件、运行时和提示词；换来的是设备上的行为可重复，出错时也能把问题定位到模型、运行库或版本哈希。

- 适用：本地推理需要可复现构建与离线运行。
- 代价：模型体积与下载流程重；升级需要显式迁移。
- 更简单替代：在线 API 或随包携带小模型；无下载管理，但隐私与版本控制更弱。
- 最小契约：推理路径不依赖网络；模型文件与运行库都有哈希；缓存目录可清理。
- 边界测试：删除 `litert-cache` 后冷启动；预期重新编译后仍能加载模型，且不会连接远程推理服务。

## 核心运行链路

下面的时序图沿用全景图名称。第一条链路追典型请求如何得到 `Decision`，第二条追这个决策如何变成可见结果，第三条追编码代理如何经过同一执行器。

### 链路 1：从 `SkyfallApp` 输入到 `Decision`

```mermaid
sequenceDiagram
  accTitle: 典型请求从界面到决策
  participant A as SkyfallApp
  participant S as SkyfallSession
  participant R as RealSession
  participant T as TreeFreshness
  participant C as Cascade
  participant F as FfiModel
  A->>S: 提交请求
  S->>R: 开始一次请求
  R->>T: 读取当前窗口
  T-->>R: 元素列表
  R->>C: cascadeDecide
  alt 规则命中
    C-->>R: 直接返回 Decision
  else 需要模型
    C->>F: route 打分
    F-->>C: 路线与概率
    alt 置信不足
      C->>C: 键盘与元素回退
    else 点击路线
      C->>F: decide 选择元素
      F-->>C: index 与概率
      C->>F: decideShuffled 复核
      F-->>C: 换序结果
      alt 两次不一致
        C-->>R: ask 询问
      else 一致
        C-->>R: click 或后续路线
      end
    end
  end
  R-->>S: 事件
```

规则命中时完全不加载模型；进入模型阶段后，路由与点击选择是两次独立调用。`cascadeDecide` 的返回不一定可执行：它可能已经是 `ask`，也可能在换序复核或高风险检查后才降级为询问。失败责任在 `Cascade`：路由异常被捕获并转成询问，而不是让会话层崩溃。

```swift
// swift/Sources/SkyfallSession/RealSession.swift
// 节选，注释为讲解补充
private func decide(
    _ task: String, elements: [Element], frontApp: FrontAppInfo?, pid: pid_t? = nil,
    timings: inout Timings
) async throws -> Decision {
    let started = DispatchTime.now()
    let screen = screenCandidates(elements, task: task)
    var args = actArgs(task: task, overflow: screen.overflow)
    // 规则先跑，保证即时命令不等待模型加载或预填充。
    if let decision = cascadeRules(args, elements: screen.top, frontApp: frontApp,
                                   timings: &timings, totalStarted: started) {
        return decision
    }
    // “先做 A 再做 B”只让模型决定第一步，剩余交给执行循环。
    if let part = leadingPart(task) {
        var first = try await decide(part, elements: elements, frontApp: frontApp,
                                     pid: pid, timings: &timings)
        first.isFirstPart = true
        return first
    }
    let model = await readyModel()
    return try modelWork.withLock {
        try cascadeDecide(args, elements: screen.top, frontApp: frontApp,
                          model: &model, timings: &timings, totalStarted: started)
    }
}
```

```mermaid
flowchart TD
  accTitle: 规则层失效后如何消歧并返回询问
  N0["输入请求"]
  N1["规则层"]
  N2["模型点击路线"]
  N3["候选排序"]
  N4["模型"]
  N5["settleTwin"]
  N6["系统返回询问"]
  N0 -->|"先经过规则层"| N1
  N1 -->|"标签规则无法唯一命中"| N2
  N2 -->|"进入候选排序"| N3
  N3 -->|"带入前 51 候选"| N4
  N4 -->|"给出一个 Archive"| N5
  N5 -->|"缺少上下文时"| N6
```

对贯穿示例来说，`Archive the invoice from Acme` 会先经过规则层；由于窗口里有多个同名控件，标签规则无法唯一命中，于是进入模型点击路线。候选排序把 Acme 行与 Archive 控件带入前 51，模型给出其中一个 Archive，随后由 `settleTwin` 根据行文本消歧；若请求没有“invoice from Acme”这样的上下文，系统会返回询问。

### 链路 2：从 `Decision` 到可见结果

```mermaid
sequenceDiagram
  accTitle: 决策如何变成输入事件并确认结果
  participant U as 权限卡片
  participant R as RealSession
  participant T as TreeFreshness
  participant I as LiveInput
  participant X as AX 动作层
  U->>R: 物理点击确认
  R->>R: 检查策略与执行代次
  R->>T: 执行前重读窗口
  T-->>R: 当前元素
  R->>R: 按身份重定位目标
  alt 目标唯一
    R->>I: 提交点击或按键
    I->>X: 注入系统事件
    X-->>R: 已提交
    R->>T: 等待界面稳定
    T-->>R: 通知计数与页面状态
    R->>R: 比较指纹判断变化
    R-->>U: 完成或下一步
  else 目标丢失或歧义
    R-->>U: 询问或停止
  end
```

执行前重读是强制步骤，不依赖“刚才选过所以现在还在”。对普通人，目标移动但唯一时可以跟随；对代码代理，使用更严格的“按身份精确匹配”，同名控件互换不会被当成同一个。提交后不立即相信成功：通知连续静默一段时间，或达到兜底超时，才认为界面稳定。页面加载状态会延长等待，代理场景下浏览器加载最多可等到 8 秒。

```swift
// swift/Sources/SkyfallSession/RealSession.swift
// 节选，注释为讲解补充
private func waitForSettle(...) async -> LiveSettleOutcome {
    let silentDeadline = postedAt + settleTimeoutMs
    let loadTimeoutMs = pagePid == nil ? pageLoadTimeoutMs : max(pageLoadTimeoutMs, agentPageLoadTimeoutMs)
    var firstAckAt: Double?
    while true {
        let count = probe.notificationCount
        let now = LiveClock.nowMs()
        if count > seen {
            seen = count
            lastChangeAt = probe.lastNotificationMs ?? now
            if firstAckAt == nil { firstAckAt = lastChangeAt }
        }
        if let firstAckAt {
            // 有通知后等它安静，避免只收到“开始变化”就判断完成。
            if now - lastChangeAt >= settleQuietMs || now - firstAckAt >= settleNoisyMs {
                return .settled(ackMs: ..., notifications: seen - notificationsBefore)
            }
        } else if now >= silentDeadline, pagePid == nil || !awaitsPage(now) {
            // 没有任何通知时用静默超时兜底，但浏览器页面仍要等加载结束。
            return .settled(ackMs: nil, notifications: 0)
        }
        try? await Task.sleep(nanoseconds: UInt64(pollMs * 1_000_000))
    }
}
```

若点击后界面没有变化，请求不能报“完成”，而是返回 `blocked`，由用户决定是否检查窗口。若目标在重定位时消失或出现多个同名项，执行器返回询问或停止，不进行概率性重试。用户暂停时，`pause` 会推进代次并释放所有按住的输入；恢复必须由显式操作触发。

### 链路 3：编码代理经过 MCP 与人工确认

```mermaid
sequenceDiagram
  accTitle: 编码代理的一次点击如何获得许可
  actor A as 编码代理
  participant R as AgentRelay
  participant S as AgentServer
  participant RS as RealSession
  participant U as 权限卡片
  participant X as AX 执行层
  A->>R: tools/call
  R->>S: Unix 套接字
  S->>RS: answer 调用
  RS->>U: 请求允许当前应用
  U-->>RS: 物理点击 Allow
  RS->>X: 校验并执行
  X-->>RS: 结果与前台窗口
  RS-->>S: AgentReply
  S-->>R: 一行 JSON
  R-->>A: 工具结果
```

`AgentRelay` 不判断应用是否允许，也不读模型或设置。它只把 `tools/call` 转成 `AgentCall`，把回执转回 JSON-RPC。`AgentServer` 收到调用后交给 `RealSession.answer`；代理提供 `client` 与 `session`，但这两个字段不能证明身份，因此限制只用于“防误操作”，不能当作安全沙箱。授权与确认始终发生在桌面进程。

```swift
// swift/Sources/SkyfallSession/AgentLink.swift
// 节选，注释为讲解补充
public struct AgentCall: Codable, Sendable, Equatable {
    public enum Tool: String, Codable, Sendable {
        case look, click, type, press, scroll, drag, open, screenshot, stop, connect
    }
    public var tool: Tool
    // 以下字段由代理自报，只用于展示与防误操作，不能证明身份。
    public var client: String
    public var session: String?
    public var id: String?
    public var app: String?
    public var url: String?
    public var find: String?
}
```

本链路没有“代理让模型重新选目标”的分支：`look` 返回的 id 就是契约，`click` 只按这个 id 找控件。若控件已不存在，`relocateExactly` 返回缺失，代理会收到“重新 look”的错误。若应用未授权，桌面进程发送权限卡片并等待物理点击；等待超时则整次代理调用取消，不会自动重试。

## 关键机制与设计取舍

下面四个机制决定了 Skyfall 的行为边界。它们不是抽象原则，而是可以直接照着重写的实现模式。

### 机制：同树换序的一致性复核

读图目标：理解模型同一个问题为什么要看两遍不同顺序的界面。

```mermaid
flowchart TD
  accTitle: 同一棵树的换序复核
  A([模型选中元素]):::entry --> B[按标签哈希生成种子]:::core
  B --> C[确定性打乱同批元素]:::core
  C --> D[再次打分选择]:::core
  D --> E{索引相同}:::core
  E -->|否| F([降级为询问]):::warn
  E -->|是| G{概率过阈值}:::core
  G -->|否| F
  G -->|是| H([允许进入复核]):::ok
```

模型对候选列表的位置与顺序可能有偏置，同一个控件在不同排列下不一定被稳定选中。Skyfall 用元素角色与标签的 FNV-1a 哈希作为随机种子，做确定性 Fisher-Yates 洗牌，保证同一棵树每次生成同一排列；两次选择比较的是原始索引，并分别检查是否达到阈值。代价是每次点击路线多一次模型调用；收益是能在不调用外部验证器的情况下发现明显的顺序敏感。

```swift
// swift/Sources/SkyfallCore/Cascade.swift
// 节选，注释为讲解补充
func safetyQuestion(
    index: Int, element: Element, model: any Model, modelElements: [ModelElement],
    args: ActArgs, note: inout String?, timings: inout Timings
) throws -> String? {
    guard !args.noSafetyCheck else { return nil }
    let safetyStarted = DispatchTime.now()
    let shuffled = try model.decideShuffled(modelElements, task: args.task, shortlist: args.shortlist)
    timings.safetyMs = elapsedMsPublic(safetyStarted)
    // 换序后必须仍选中原始索引，且概率仍过阈值；否则交给用户确认。
    if shuffled.index != index || shuffled.p < args.threshold {
        note = "safety: the shuffled tree disagreed"
        return "Did you mean \(element.label)? Reply yes or no."
    }
    // 高风险目标必须被请求文本点名，概率高也不能自动通过。
    if isHighRisk(element) && !requestNamesElement(task: args.task, element: element) {
        return "Did you mean \(element.label)? Reply yes or no."
    }
    return nil
}
```

::warning[换序一致只能降低顺序偏置，不能证明模型语义正确；高风险目标的点名检查是独立的第二道门]

设计取舍是把“模型自评置信度”变成“两轮排序的一致性 + 规则命名检查”。它不能替代最终用户确认，但能在模型对列表位置敏感时尽早降级。复现时需要保留三件事：种子只依赖候选内容、比较使用原始索引、两次都检查阈值。

- 适用：候选集较短、模型可重复调用、错误点击代价高。
- 代价：多一次推理；对真正稳定的错误（两次都选错）无效。
- 更简单替代：单次选择 + 高阈值；成本低但无法发现顺序偏置。
- 最小契约：洗牌确定性；索引可还原；两次结果都比较原始元素身份。
- 边界测试：固定模型在正序选 A、逆序选 B；预期返回 ask，而不是接受正序结果。

### 机制：按身份重定位而非按坐标点击

读图目标：理解“刚才看到的按钮”如何在执行前被重新确认。

```mermaid
flowchart TD
  accTitle: 执行前的目标重定位
  A([待执行动作]):::entry --> B[当前前台应用匹配]:::core
  B -->|否| G([拒绝并说明]):::danger
  B -->|是| C[读取最新元素]:::core
  C --> D{同标签且同角色}:::core
  D -->|否| G
  D -->|是| E{AXRef 相同}:::core
  E -->|是| F([跟随新位置]):::ok
  E -->|否| H{唯一同名或距离近}:::core
  H -->|是| F
  H -->|否| G
```

`relocate` 先要求角色与标签相同，然后优先比较 `AXRef` 是否指向同一底层控件；普通用户路径允许“唯一同名”或距离不超过 20 点的移动，代码代理路径则使用 `relocateExactly`，不接受另一个同名控件顶替。这个区分解决了两种不同风险：用户请求可以容忍布局变化，外部代理必须锁定自己刚才看到的那个 id。

```swift
// swift/Sources/SkyfallCore/ScreenCandidates.swift
// 节选，注释为讲解补充
public func relocate(_ target: Element, in elements: [Element]) -> Relocation {
    let candidates = elements.filter { $0.role == target.role && $0.label == target.label }
    guard !candidates.isEmpty else { return .missing }
    // 最可靠的是同一个 AX 对象，而不是相同文字。
    if let ref = target.ref,
       let same = candidates.first(where: { $0.ref?.isSame(as: ref) == true }) {
        var element = same
        element.context = target.context
        return .found(element)
    }
    func distance(_ element: Element) -> Double {
        let a = element.center, b = target.center
        return ((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y)).squareRoot()
    }
    let nearest = candidates.min { distance($0) < distance($1) }!
    // 只有一个同名控件，或移动在容差内，才认定是它。
    if candidates.count == 1 || distance(nearest) <= relocateTolerance {
        return .found(nearest)
    }
    return .ambiguous
}
```

==目标需要按身份重新确认，而不是按上一次坐标点击==。这不是对模型的不信任，而是对“屏幕在两次读取之间会变化”的承认。重定位之后还要比较 `on` 状态与对话框文本，防止开关已自行改变或新弹出的风险对话框被顺手同意。

- 适用：界面会滚动、重排、异步加载，动作提交有延迟。
- 代价：每步一次额外走查；同名控件多时更容易 ambiguous。
- 更简单替代：保存坐标直接点击；实现简单但布局变化就误点。
- 最小契约：定位优先身份；位置容差有上限；歧义不选第一个；代理使用精确模式。
- 边界测试：目标从 x=100 移到 x=400，同时新增同名控件；预期返回 ambiguous 并停止。

### 机制：硬件证明、策略分层与代理降权

读图目标：理解一次操作从“决定”到“可以提交”中间有哪些授权状态。

```mermaid
stateDiagram-v2
  accTitle: 一次受控动作的确认生命周期
  [*] --> 已决定
  已决定 --> 待确认: 策略或风险
  已决定 --> 仅展示: 只展示
  待确认 --> 已授权: 物理点击
  已授权 --> 执行中: 重新校验
  执行中 --> 已完成: 界面稳定
  执行中 --> 已暂停: 用户接管
  已暂停 --> 执行中: 显式恢复
  执行中 --> 已取消: 停止或超时
  待确认 --> 已取消: 拒绝或超时
  已取消 --> 已决定: 重新发起
  仅展示 --> [*]
  已完成 --> [*]
  已取消 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已决定 | 级联给出动作 | 动作尚未提交；`needsConfirmation` 可被策略覆盖 | 进入确认、仅展示或直接校验 |
| 待确认 | 高风险、代理步骤或策略要求 | 卡片显示目标；等待硬件事件，代理场景不可语音确认 | 物理点击、拒绝、等待超时 |
| 已授权 | 500 毫秒内收到物理点击 | 只对当前动作生效；代次已推进 | 立即重新校验，不直接注入 |
| 执行中 | 目标校验通过并提交输入 | 唯一输入出口；可被暂停、取消或代次替换 | 等待稳定、暂停、停止 |
| 已暂停 | 用户使用鼠标键盘或点击暂停 | 释放按住的输入；不再继续计划 | 显式恢复或停止 |
| 已完成 | 界面稳定且步骤覆盖 | 只报告真实发生的变化 | 查看、撤销或新请求 |
| 已取消 | 超时、拒绝、停止或应用变更 | 不自动重试；保留审计记录 | 重新发起 |
| 仅展示 | 策略为只展示 | 只显示建议，不提交事件 | 新请求或改变策略 |

语音 “yes” 只能确认可逆动作，不能确认不可逆动作；代码代理的请求连语音确认也不接受，因为代理可以先让系统说出“yes”。不可逆动作即使全局设置为“永不询问”，仍要求物理点击。超时值并不相同：普通确认 15 秒，应用授权 60 秒，代理请求 180 秒；超时后请求以取消结束，不进入自动重试。

```swift
// swift/Sources/SkyfallSession/RealSession.swift
// 节选，注释为讲解补充
private func hasHardwareProof(_ active: ActiveRequest) -> Bool {
    let proof = active.withLock { $0.hardwareProof }
    // 事件必须来自物理设备且在 500 毫秒内，避免程序合成点击冒充确认。
    guard let proof, LiveClock.nowMs() - proof.timestampMs <= hardwareProofWindowMs else {
        send(.statusText("Confirmation needs a physical click or key press"))
        send(.error("Confirmation refused: hardware input required"))
        return false
    }
    return true
}

@discardableResult
public func confirmPendingRequestByVoice() -> Bool {
    guard let active = withLock({ request }), active.withLock({ $0.pendingConfirm }) else {
        return false
    }
    // 编码代理可能让系统播放语音，因此代理请求只能物理点击。
    if active.agent != nil {
        send(.statusText("A coding agent asked for this. Click the button to allow it."))
        return false
    }
    // 不可逆动作也不接受语音确认。
    if active.withLock({ $0.confirmationIrreversible }) {
        send(.statusText("Irreversible actions need a click or key press"))
        return false
    }
    return accept(active, byClick: false)
}
```

::principle[权限按“人、代理、动作”三层叠加，只允许收紧，不允许下层替上层批准]

这里的设计理念是“把确认做成事件，而不是 UI 状态”。硬件证明只有 500 毫秒窗口；`confirmationGeneration` 阻止旧确认落到新动作上；`executionGeneration` 阻止旧计划继续执行。边界测试应覆盖“程序合成点击 Confirm”和“语音 yes 确认删除”，预期都被拒绝。

### 机制：前缀缓存、克隆与单次打分

读图目标：理解一次元素选择如何复用已预填充的界面前缀。

```mermaid
sequenceDiagram
  accTitle: 前缀缓存下的元素打分
  participant C as Cascade
  participant F as FfiModel
  participant L as 推理线程
  participant B as 基础会话
  participant S as 克隆会话
  C->>F: decide 任务与元素
  F->>L: 发送请求
  L->>B: 比对前缀缓存键
  alt 前缀命中
    B-->>L: 复用 KV 缓存
  else 前缀未命中
    L->>B: 预填充元素列表
  end
  L->>S: 克隆基础会话
  L->>S: 预填充任务后缀
  S-->>L: 对全部候选加 none 打分
  L-->>F: softmax 结果
  F-->>C: index 与概率
```

元素列表的提示前缀按内容哈希缓存；同一个界面、同一批候选再次请求时，无需重新预填充。每次决策只克隆基础会话，预填充用户任务后缀，再对候选 id 与 `none` 一次性打分，用 softmax 得到概率。`shortlist` 会改变候选集合，因此缓存键也随短名单变化，避免“用全量前缀给短名单打分”的错配。

```swift
// swift/Sources/SkyfallCore/Model.swift
// 节选，注释为讲解补充
private func decideOn(engine: Engine, base: inout Session?, baseKey: inout String?,
                      elements: [ModelElement], task: String, shortlist: Int?) throws -> ModelDecision {
    let prepared = preparedSelection(elements, task: task, shortlist: shortlist)
    // 相同前缀直接复用；短名单会生成不同的 key，不能拿全量缓存硬套。
    let prefillMs = try preparePrefix(engine: engine, base: &base, baseKey: &baseKey,
                                      key: prepared.key, lines: prepared.lines)
    guard let base else { throw SkyfallError("base session missing after prepare") }
    let session = try base.clone()
    try session.prefill(suffixText(task))
    var targets = prepared.candidates.map { $0.id }
    targets.append("none")
    // 一次给所有候选打分，避免每个候选各做一次前向。
    let scores = try session.score(targets: targets)
    let (best, p) = softmaxBest(scores)
    let index: Int? = best + 1 == scores.count ? nil : prepared.indices[best]
    return ModelDecision(index: index, p: p, prefillMs: prefillMs, decideMs: elapsedMs(started))
}
```

```mermaid
flowchart TD
  accTitle: 前缀缓存如何降低请求成本
  N0["请求"]
  N1["缓存键"]
  N2["前缀缓存"]
  N3["前缀预填充"]
  N4["模型计算"]
  N5["响应"]
  N0 -->|"按当前请求查找"| N1
  N1 -->|"不含会话或用户状态"| N2
  N2 -->|"只做一次前缀预填充"| N3
  N3 -->|"仍需模型计算"| N4
  N4 -->|"输出概率结果"| N5
```

这种缓存把“每次请求重新读完整棵树”的成本降到一次前缀预填充，但不会绕过模型计算，也不会改变概率含义。README 记录的本地测量中，未变化屏幕上的点击场景在启用视觉缓存后从 1129 毫秒降到 381 毫秒；这类数字依赖机型与版本，只应作为量级参考。缓存键不含会话或用户状态，因此不会把上一位用户的答案带入下一次请求。

- 适用：候选前缀稳定、模型前缀预填充远贵于后缀打分的场景。
- 代价：每个基础会话占显存；缓存失效需要正确哈希；单线程串行。
- 更简单替代：每次重建会话；代码少，但首 token 延迟高。
- 最小契约：缓存键覆盖完整前缀与候选集合；克隆后再加任务后缀；输出概率归一化。
- 边界测试：同一元素列表、不同任务、不同 shortlist 连续调用；预期命中/重建与结果索引均可复现。

## 实践建议与设计启示

### 接入路径与最小可运行配置

读图目标：理解从仓库到可运行应用需要哪些构建产物与首次启动资产。

```mermaid
flowchart TD
  accTitle: 从源码到本机应用的构建与首次运行
  subgraph Dev[开发机]
    REPO[(源码与锁文件)]:::store
    FETCH[[拉取并校验运行库]]:::core
    BUILD[[编译并组装应用]]:::core
  end
  subgraph Dist[安装包]
    APP([Skyfall.app]):::ok
    FW[(动态库)]:::store
  end
  subgraph First[首次运行]
    DL[[下载并校验模型]]:::async
    MDL[(模型与编译缓存)]:::store
    PERM([辅助功能与录屏授权]):::entry
  end
  REPO --> FETCH --> BUILD --> APP
  BUILD --> FW
  APP --> DL --> MDL
  APP --> PERM
```

构建入口是 `swift/Package.swift` 与 `scripts/build_app.sh`；运行库由 `scripts/fetch_runtime.sh` 下载按哈希校验后嵌入 `Contents/Frameworks/`。模型不在包内，应用首次启动时从 `config/models.lock` 读取 URL、SHA-256 与字节数，下载到 `~/Library/Application Support/Skyfall/models/`。需要 macOS 27 或更高版本、Apple silicon 与 Xcode 27+；这些是运行库与 Core AI 依赖的硬约束。

```bash
# 仓库根目录：先准备运行库，再构建并运行测试
python3 -m venv .venv-litert
source .venv-litert/bin/activate
scripts/fetch_runtime.sh

cd swift
swift build -c release
swift test
SKYFALL_REAL_MODEL=1 swift test   # 额外运行真实模型测试

cd ..
scripts/build_app.sh --release
open build/Skyfall.app
```

`build_app.sh` 会在组装时校验动态库哈希；本地身份不存在时会回退到 ad-hoc 签名，隐私授权会在重装后失效。生产环境应固定 `config/models.lock` 的修订与哈希，并确保 `config/runtime.lock` 与获取脚本一致。

```mermaid
flowchart TD
  accTitle: 最小 MCP 接入如何调用成功
  N0["客户端"]
  N1["AgentRelay"]
  N2["桌面应用"]
  N3["调用成功"]
  N4["返回错误"]
  N0 -->|"以 --mcp 启动"| N1
  N1 -->|"转发协议调用"| N2
  N2 -->|"运行且已开启编码代理"| N3
  N2 -->|"未运行或未开启"| N4
```

最小 MCP 接入只需让客户端启动同一个应用二进制的 `--mcp` 模式。CLI 端的 `AgentRelay` 只负责协议，因此桌面应用必须已经在运行，且设置中开启了编码代理；否则调用会返回“未运行或未开启”的错误。

```json
{
  "mcpServers": {
    "skyfall": {
      "command": "/Applications/Skyfall.app/Contents/MacOS/Skyfall",
      "args": ["--mcp"]
    }
  }
}
```

```mermaid
sequenceDiagram
  accTitle: 没有确认工具时如何完成审批
  participant N0 as "Claude 客户端"
  participant N1 as "MCP 工具列表"
  participant N2 as "Skyfall 应用"
  participant N3 as "应用侧 UI"
  participant N4 as "人工确认"
  N0 ->> N1 : 读取工具列表 无确认工具
  N1 ->> N2 : 发起工具调用
  N2 ->> N3 : 转交应用侧审批
  N3 ->> N4 : 请求人工确认
  N4 ->> N3 : 批准或拒绝
  N3 ->> N2 : 返回审批结果
  N2 ->> N0 : 执行并返回
```

对应命令是 `claude mcp add --scope user skyfall -- '/Applications/Skyfall.app/Contents/MacOS/Skyfall' --mcp`。MCP 规范建议对敏感工具保留人工确认，Skyfall 更进一步：工具列表本身没有“允许”或“确认”工具，所有审批都由应用侧 UI 完成。

### 部署边界

读图目标：区分桌面进程、代理进程与仅用于下载的外部网络。

```mermaid
flowchart TD
  accTitle: Skyfall 的本机部署边界
  subgraph Mac[本机]
    subgraph Desktop[桌面进程]
      APP[SkyfallApp]:::entry
      RS[RealSession]:::core
      SOCK[(agents.sock)]:::store
    end
    RELAY[MCP Relay]:::entry
    MODEL[(模型与缓存)]:::store
    LOG[(动作日志)]:::store
    RUNTIME[(LiteRT 动态库)]:::store
  end
  HUB[(模型下载源)]:::external
  RELAY --> SOCK --> APP --> RS
  RS --> MODEL
  RS --> RUNTIME
  RS --> LOG
  HUB -.->|仅下载阶段| MODEL
```

热路径全部在本机：`RealSession` 不调用托管模型接口，`FfiModel` 通过 `dlopen` 在当前进程加载 LiteRT-LM，推理线程不启动 Python 或 HTTP 服务。`SkyfallLiteRT` 与语音库的路径可以覆盖，但模型下载是唯一需要外网的步骤。README 明确要求拒绝非回环推理端点；`Server.swift` 的本地 HTTP 兼容路径也只接受 `127.0.0.1`、`localhost` 或 `::1`，且拒绝带凭据、查询串与片段的 URL。

### 选型决策

读图目标：判断 Skyfall 或 accessibility-first 工具是否匹配当前任务。

```mermaid
flowchart TD
  accTitle: 何时选择 Skyfall 这类本地代理
  A([需要操作 macOS 应用]):::entry --> B{必须本地推理}:::core
  B -->|否| C[可评估托管模型方案]:::warn
  B -->|是| D{需要人工确认}:::core
  D -->|否| E[可评估脚本或专有 API]:::warn
  D -->|是| F{能接受逐应用授权}:::core
  F -->|否| G[考虑只读或受限自动化]:::warn
  F -->|是| H([Skyfall 或同类本地方案]):::ok
```

选择 Skyfall 的前提不是“想要一个能点鼠标的模型”，而是同时需要：macOS 原生应用操作、本机推理、可审查的确认链、以及可被编码代理调用的 MCP 接口。若任务集中在浏览器或已有 API，优先用 DOM、官方 API 或命令行工具；它们比桌面坐标操作更稳定，也不需要辅助功能权限。若只做只读辅助，可考虑更轻量的 AX 文本读取或 `agent-desktop` 这类无模型驱动。

### 排障决策

读图目标：按可观察症状定位是权限、模型、策略还是目标问题。

```mermaid
flowchart TD
  accTitle: 一次操作没有发生时的排查顺序
  A([动作没有发生]):::entry --> B{应用在前台}:::core
  B -->|否| C[检查目标窗口与切换]:::warn
  B -->|是| D{出现确认卡}:::core
  D -->|是| E[检查策略与超时]:::warn
  D -->|否| F{模型已加载}:::core
  F -->|否| G[检查模型与运行库哈希]:::danger
  F -->|是| H{目标仍存在且唯一}:::core
  H -->|否| I[重新读取屏幕或缩小请求]:::warn
  H -->|是| J([查看动作日志与校验结果]):::ok
```

排障顺序应当从外到内：先看前台应用是否仍是预期应用，再看是否停在确认或授权；若没有确认卡，检查模型是否成功加载、是否有路由或解析错误；最后检查 AX 目标是否仍在当前树中且唯一。`skyfall ax-dump`、`skyfall act --json` 与本地动作日志分别对应感知、决策与执行三类证据。不要把“模型没有回答”直接归因于模型质量：无辅助功能权限、应用被策略禁止、系统密码提示在屏、目标在 overflow 之外，都会表现为请求停下。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 点击有真实副作用，模型概率不可靠 | 决策与执行分离；提交前复核 | 新平台的“目标身份”如何定义：DOM 节点、AX ref、窗口句柄或文件 inode | 让模型返回过期元素，验证提交被拒绝 |
| 屏幕内容可能包含提示注入 | 模型输出只作候选；风险由规则和人工确认 | 风险分类要按业务重写，不能照搬“删除/发送”词表 | 在界面放入攻击文本，确认不会绕过确认门 |
| 多个同名控件与动态布局 | 身份优先、位置仅作兜底、歧义就询问 | 容差、唯一性纯度和重定位策略需按平台测量 | 两个同名目标同时移动，验证返回 ambiguous |
| 本地模型上下文与延迟受限 | 规则先行、前缀缓存、候选截断 | 换成不同模型或在线 API 时，缓存粒度与阈值都需重标定 | 离线/冷启动/热缓存三种路径分别跑同一任务集 |
| 代理进程不可信 | 审批留在特权进程；代理没有自批工具 | 若代理与执行器同进程，必须改用独立审批服务或系统弹窗 | 给代理暴露伪造“批准”工具，验证仍无法跳过人工 |
| 模型与运行库体积大、更新易损坏 | 锁文件、暂存区、哈希校验、原子发布 | 小资产可去掉断点续传；容器镜像可改用内容摘要寻址 | 暂停下载后篡改暂存字节，验证安装被拒绝且旧版本完好 |

```mermaid
flowchart TD
  accTitle: 迁移时反馈边如何约束动作提交
  N0["verifyLiveAction"]
  N1["waitForSettle"]
  N2["防旧确认"]
  N3["relocateExactly"]
  N4["执行器"]
  N5["动作提交"]
  N6["外部代理"]
  N7["审批"]
  N4 -->|"唯一输入出口"| N5
  N5 -->|"提交前重读"| N0
  N0 -->|"重读反馈"| N5
  N5 -->|"等待界面稳定"| N1
  N1 -->|"稳定反馈"| N5
  N5 -->|"防旧确认"| N2
  N2 -->|"防旧反馈"| N5
  N5 -->|"精确匹配代理"| N3
  N3 -->|"匹配反馈"| N5
  N6 -->|"不得自行批准"| N7
  N7 -->|"批准后放行"| N5
```

迁移时最容易犯的错误是只复制图上的模块名，却省略图中的“反馈边”：`verifyLiveAction` 重读、`waitForSettle` 等稳定、`confirmationGeneration` 防旧确认、`relocateExactly` 对代理精确匹配。简化实现可以只有一个执行器、一个事件流和一个 ask 分支，但必须保留三个最小契约：**执行器是唯一输入出口；每个动作提交前重新确认目标；任何外部代理都不能批准自己**。做到这三点，即使模型换成更强或更弱的版本，系统仍然可解释、可停止、可审计。

## 参考来源

### 相关高星 GitHub 仓库

- [google-ai-edge/LiteRT-LM](https://github.com/google-ai-edge/LiteRT-LM)：Skyfall 使用的端侧推理框架，可对照 `.litertlm` 模型、Core AI 分发库与本地推理边界。
- [k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)：Skyfall 语音路径依赖的运行时，可了解 Parakeet、Silero VAD 与 ONNX 语音栈的组合方式。
- [vercel-labs/agent-desktop](https://github.com/vercel-labs/agent-desktop)：accessibility-first 的桌面操作驱动，适合对照“驱动不带模型”与 Skyfall“带安全门的编排器”两种职责划分。
- [trycua/cua](https://github.com/trycua/cua)：跨平台 computer-use 驱动与沙箱方案，可对照后台输入投递、隔离环境与 Skyfall 的本机确认模型。
- [modelcontextprotocol/modelcontextprotocol](https://github.com/modelcontextprotocol/modelcontextprotocol)：MCP 规范与协议 schema 的源仓库，可核对工具调用、结果与安全建议。

### 相关深度文章与官方资料

- [Model Context Protocol：Tools 规范 2025-06-18](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)：说明 `tools/list`、`tools/call`、工具注解与人工在环的安全建议，是理解 Skyfall Relay 边界的协议基础。
- [Google AI Edge：Run LLMs using LiteRT-LM](https://developers.google.com/edge/litert/next/litert_lm_npu)：说明 Gemma 4 E2B 在 Apple Core AI 上的模型格式、首次设备编译与 4K 上下文配置，可核对 Skyfall 的本地推理约束。
- [Apple Developer：AXUIElement.h](https://developer.apple.com/documentation/applicationservices/axuielement_h)：辅助功能元素的属性、动作、通知与错误码，是理解 AX 走查、观察者失效与目标重定位的官方入口。
