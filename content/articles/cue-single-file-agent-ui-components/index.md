---
slug: cue-single-file-agent-ui-components
title: Cue 单文件组件库：从 AgentBudget 到 AgentFleet 的架构与运行时拆解
summary: 拆解 Cue 的 77 个单文件组件如何分发、隔离样式与驱动命令式引擎，并以 AgentBudget、ThinkingBot、AgentFleet 还原受控模式、演示隔离与清理边界。
topics:
- agent-ui
- open-source
tags:
- architecture
- runtime
- react
- animation
- typescript
language: zh
status: published
access: free
published_at: 2026-12-26T16:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/madewithcue/cuedesign
  references: []
  generated_at: 2026-12-26T08:30:04.616Z
---

## 核心结论

- Cue 不是应用框架，而是 **77 个组件文件夹的分发库**：绝大多数文件夹由组件源码、`PROMPT.md` 规格与 `preview.jpg` 预览组成，仓库没有 `package.json`、测试与 CI。
- 三个 Agent 组件分别覆盖预算、步骤反馈与多代理分支；共同架构是 **React 壳 + 命令式引擎 + 宿主回调**，React 只负责挂载、卸载与少量配置。
- 演示模式与真实模式被显式隔离：AgentBudget 用 `user`/`ghost`，AgentFleet 用 `TOURING` 与 `simulate`，==演示自动播放不得调用任何宿主回调==。
- 高频动画状态留在引擎闭包里，避免每帧触发 React 重渲染；组件卸载时通过 `destroy()` 清理 RAF、观察器与全局监听。
- 代码是参考实现，`PROMPT.md` 是跨栈重建规格；76 份含源码的规格中 45 份逐字内嵌源码，2 份近似、25 份有差异、4 份没有代码块，规格漂移需要额外校验。
- UI 只负责展示与询问；`PROMPT.md` 明确要求宿主真正停止 agent，并由服务端持有同一限额。==界面不是限额的执行者==。

## 背景

Cue 由 Alok Srivastava 维护，仓库创建于 2026-12-25，采用 MIT 许可证；README 将其定位为“可复制到 React 与 Web 的免费 UI 组件”，每个组件同时提供代码与重建提示。许可证覆盖组件代码，头像、Cue 名称与 logo 以及演示中的第三方图片不在 MIT 范围内。

| 仓库事实 | 数值或说明 |
|---|---|
| 组件目录 | 77 个，均含 `PROMPT.md` 与 `preview.jpg` |
| 组件代码 | 74 个 `.tsx`，2 个独立 `index.html`，1 个目录仅含 `PROMPT.md` |
| 依赖策略 | 73 个 `.tsx` 从 `react` 导入；8 个导入 `three`，2 个导入 `gsap`，1 个导入 `lenis`，1 个导入 `framer-motion`，1 个导入 `react-dom` |
| 构建与测试 | 无 `package.json`、`tsconfig.json`、测试、CI 配置 |
| 仓库规模 | 233 个受版本控制文件，其中 230 个位于 `components/` |
| 组件约定 | 61/74 个 `.tsx` 顶部有 `"use client"`；72/74 处理 `prefers-reduced-motion`；56 个声明 `backdrop` 属性 |

**典型用例**：一个 3 人团队在现有 React 18 控制台里管理三个 agent，共享 20 美元预算，只复制三个组件文件，不引入设计系统或状态库。

- AgentBudget 展示总花费，并在达到 20 美元时停掉任务。
- ThinkingBot 跟随 agent 事件显示当前步骤。
- AgentFleet 展示三分支、花费与审批点，由宿主回传真实状态。
- 演示模式必须能自动播放给客户看，但不得触发真实的停止或审批。

下面进入深入分析，先看这三个组件在宿主应用中的位置与职责边界。

## 系统全景

```mermaid
classDiagram
  accTitle: 组件依赖方向与渲染资源
  class N0["宿主页面"]
  class N1["AgentBudget"]
  class N2["ThinkingBot"]
  class N3["AgentFleet"]
  class N4["命令式引擎"]
  class N5["Canvas"]
  class N6["SVG"]
  class N7["Shadow DOM"]
  N0 ..> N1 : 渲染
  N0 ..> N2 : 渲染
  N0 ..> N3 : 渲染
  N1 ..> N4 : 创建各自引擎
  N2 ..> N4 : 创建各自引擎
  N3 ..> N4 : 创建各自引擎
  N4 ..> N5 : 写入
  N4 ..> N6 : 写入
  N4 ..> N7 : 写入
```

先从一个真实接入动作看起：宿主页面渲染 AgentBudget、ThinkingBot 与 AgentFleet，组件源码在浏览器里创建各自的命令式引擎，引擎再写入 Canvas、SVG 或 Shadow DOM。下图按“分发—运行时—宿主”画出依赖方向与外部资源。

```mermaid
flowchart TD
  accTitle: Cue 组件如何从仓库进入宿主应用
  subgraph Host[宿主应用]
    H([页面入口]):::entry
  end
  subgraph Repo[组件文件夹]
    C[组件源码]:::core
    P[PROMPT 规格]:::core
    V[预览图]:::core
  end
  subgraph Runtime[浏览器运行时]
    E[命令式引擎]:::core
    B[渲染后端]:::core
  end
  F[Google Fonts]:::external
  S[(DOM 与 Canvas)]:::store
  H --> C
  C --> E
  P -.-> C
  V -.-> H
  E --> B
  B --> S
  C -.-> F
```

这张图里有两个容易混淆的边界。**组件源码**被复制进宿主工程后，和宿主一起打包、在同一个浏览器进程里运行；**PROMPT 规格**与**预览图**不参与运行时，只服务于“复制源码”和“让 AI 重建”两条路径。命令式引擎依赖浏览器 API，字体与图片可能来自外部网络；组件本身不访问任务服务端，真实任务状态与限额由宿主和服务端持有。

| 主要功能 | 子系统 | 组件 / 符号 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
|---|---|---|---|---|---|---|
| 组件分发与规格 | 分发契约 | `components/<slug>/`、`PROMPT.md`、`preview.jpg` | 宿主开发者、AI coding agent | 选定组件 → 复制源码或粘贴规格 | 无运行时状态 | `README.md`、`components/*/` |
| 预算与限额 | Agent 交互 | `AgentBudget`、`mount()`、`EngineHandle` | 宿主页面 | `models/limit/running/done` → Canvas/DOM 与回调 | 引擎持有 `lim/open/run/cost/waves`；React 持有 `side` | `components/agent-budget/AgentBudget.tsx` |
| 步骤反馈 | Agent 交互 | `ThinkingBot`、`go()`、`play()` | 宿主页面、agent 事件 | `state/states` → SVG 标签与机器人动画 | 引擎持有 `idx/face/stepAt` | `components/thinking-bot/ThinkingBot.tsx` |
| 多代理分支与审批 | Agent 交互 | `AgentFleet`、`mount()`、`api.apply` | 宿主页面 | `agents/providers/simulate` → Shadow DOM 分支树与回调 | 引擎持有 `A/lead/running`；宿主持有真实任务 | `components/agentfleet-branch-tree/AgentFleet.tsx` |
| 运行时支撑 | 运行时 | React 壳、命令式引擎、渲染后端、观察器 | 三个组件 | props 与事件 → RAF/Canvas/SVG/DOM | 引擎实例与 DOM | 各组件 `useEffect`、`mount`、`destroy` |
| 外部资源与执行 | 运行时 / 宿主 | Google Fonts、Web Audio、指针键盘、宿主服务端 | 浏览器、宿主 | 字体/声音/输入/预算状态 | 浏览器与宿主 | `loadFont`、`AudioContext`、`onLimitReached` |

划分职责的核心原因是**变化频率不同**：拖拽、涟漪、插值每帧都在变，适合留在命令式引擎；组件配置与主题变化较少，留在 React；真实任务与限额必须跨页面、跨进程生效，留在宿主和服务端。如果把这些边界合并，会出现下表的问题。

| 合并边界 | 后果 | 证据或推断 |
|---|---|---|
| 把每帧状态放进 React state | 拖拽与动画每帧触发重渲染，组件更难保持 60fps | 源码事实：三个组件都把高频状态放在 `mount()` 闭包；性能数据材料未说明 |
| 把演示逻辑与真实回调合并 | 自动巡演会误触发 `onLimitReached`、`onApprove`，演示可能真的停掉任务 | 源码事实：AgentBudget 用 `user/ghost`，AgentFleet 用 `TOURING` |
| 把样式隔离交给宿主全局 CSS | Tailwind reset 或全局按钮样式会破坏组件布局 | 源码事实：AgentFleet 用 Shadow DOM，AgentBudget 用作用域类名与 `kit-shield` |
| 把 PROMPT 与源码当成同一份真相 | 规格与实现漂移，AI 重建结果与预览不一致 | 实测：45/76 逐字内嵌，2 份近似，25 份有差异，4 份没有代码块 |
| 把限额执行交给 UI | 刷新页面、绕过 UI 或直接调用任务 API 时限额失效 | 文档事实：`PROMPT.md` 要求宿主与服务端持有同一限额 |

因此，仓库把系统切成三层：**分发契约**保证组件可被复制或重建，**组件运行时**保证交互与视觉，**宿主与服务端**保证任务执行与限额。任何一层被合并，都会让高频动画、演示隔离或安全限额中的一项失效。

| 系统全景的设计与实践 | 结论 |
|---|---|
| 核心设计 | 分发、组件、运行时三层分离；组件内部再分 React 壳、命令式引擎与渲染后端 |
| 设计理念 | 代码所有权归宿主，事件驱动交互，执行责任归宿主与服务端 |
| 必须保持的不变量 | 组件不直接执行任务；演示不触发真实回调；高频状态不进入 React 渲染 |
| 防住的故障 | 依赖锁定、样式污染、演示误触发、每帧重渲染、UI 限额被绕过 |
| 可迁移实践 | 先定义宿主、组件、服务端三层职责，再决定哪些状态进入引擎；适用条件：同时支持演示与生产；代价：更多边界代码；更简单替代：只做受控组件；最小契约：props、callbacks、`destroy()`；边界测试：演示模式全程不触发任何宿主回调 |
| 适用边界 | 仓库不是运行时框架，没有统一编排器与服务端；跨组件状态同步材料未说明 |

## 核心组件逐一拆解

这一节按子系统展开：先看分发契约，再看三个 Agent 组件，最后看它们共享的运行时支撑。每个组件先给用法与边界，再给类型图、源码与“设计与实践”小结。

### 子系统 A：分发与规格

一个组件文件夹同时承载两种交付物：可复制的源码，以及可粘贴给 AI coding agent 的 `PROMPT.md`。README 的用法是复制 `.tsx`、安装顶部依赖、用 `backdrop={false}` 渲染。

```mermaid
flowchart TD
  accTitle: 两种使用路径如何共享同一份组件规格
  A([选定组件]):::entry --> B{接入方式}:::core
  B -->|复制源码| C[拷贝单文件]:::core
  B -->|提示重建| D[粘贴规格文档]:::core
  C --> E[安装顶部依赖]:::core
  E --> F[关闭演示背景]:::ok
  D --> G[生成目标栈组件]:::core
  G --> H[对照预览与回调]:::warn
```

两条路径共享同一份“期望行为”，但验证方式不同：复制源码时，组件本身就是实现，宿主只需安装文件顶部导入的包；提示重建时，规格是唯一输入，生成结果必须对照预览图、props 表与回调语义人工核对。仓库没有自动校验来保证这两条路径一致，因此 `PROMPT.md` 是否内嵌源码、内嵌的源码是否与 `.tsx` 同步，成为使用前必须检查的边界。

```text
components/
  agent-budget/
    AgentBudget.tsx     # 可直接复制的 React 组件
    PROMPT.md           # 重建规格，多数内嵌完整源码
    preview.jpg         # 线上预览截图
  thinking-bot/
    ThinkingBot.tsx
    PROMPT.md
    preview.jpg
  agentfleet-branch-tree/
    AgentFleet.tsx
    PROMPT.md
    preview.jpg
```

```ts
// 节选：AgentBudget.tsx 的对外契约，PROMPT.md 中的 Props 表与它对应
export type BudgetModel = {
  id: string;
  name: string;
  logo: string;       // 图片地址或 data URI
  cost: number;       // 已花费金额
  color?: string;     // 该模型在额度条中的颜色
  detail?: string;    // 名称后的灰色说明
  mono?: boolean;     // 黑色 logo 在深色主题下反色
};
export type AgentBudgetProps = {
  title?: string;
  models?: BudgetModel[];   // 不传则进入内置演示任务
  limit?: number;           // 默认 5
  minutes?: number;
  running?: boolean;
  done?: boolean;
  onLimitReached?: (limit: number) => void; // 到这里必须真正停掉 agent
  onLimitChange?: (limit: number) => void;
  onPause?: () => void;
  onResume?: () => void;
  onStop?: () => void;
  backdrop?: boolean;       // false 时只保留组件本身
};
```

- **契约在类型里**：`AgentBudgetProps` 把数据、控制与通知分开；`models` 缺失会切换到演示任务，这是最容易误用的分支。
- **规格是文字化的契约**：`PROMPT.md` 里的 Props 表、精确尺寸与行为描述，是跨栈重建时唯一能约束 AI 的输入。
- **实测同步率**：76 个含源码目录中，45 份 `PROMPT.md` 逐字内嵌源码，2 份相似度不低于 0.99，25 份代码块有差异，4 份没有代码块；另有 1 个目录只有 `PROMPT.md`。这是文本比对结果，不是仓库自带的检查。
- **无源码目录**：`burn-reveal-text-scene` 只有 `PROMPT.md` 与 `preview.jpg`，README 仍把它列入 77 个组件；它的规格要求输出 `burn-reveal/index.html`，但仓库未包含该文件，只能按规格重建或查看线上预览。

| 子系统 A 的设计与实践 | 结论 |
|---|---|
| 核心设计 | 一个文件夹 = 源码 + 规格 + 预览；README 提供索引与分类 |
| 设计理念 | 代码所有权归宿主，AI 提示用于跨栈重建而不进入运行时 |
| 必须保持的不变量 | 每个 `.tsx` 可单文件编译；依赖只在文件顶部显式声明；规格与源码的差异可检测 |
| 防住的故障 | 规格漂移、隐式共享依赖、包版本冲突、安装整套设计系统 |
| 可迁移实践 | 在私有组件库中保留 `PROMPT.md` 与 `verify:prompt` 脚本；适用条件：组件需要跨栈重建或由 Agent 维护；代价：双份维护与人工核对；更简单替代：只保留 README 与示例；最小契约：源码、props 类型、可运行示例、预览；边界测试：删除 `PROMPT.md` 中的代码块后，校验脚本必须报错 |
| 适用边界 | 仓库无 `package.json`、测试、CI、版本标签；不能假设自动发布或语义化版本；README 列出的 77 个组件中 1 个没有源码文件 |

### 子系统 B：Agent 交互组件

三个组件都面向 Agent 控制台，但各自只负责一段体验：AgentBudget 回答“还能花多少、到限了怎么办”，ThinkingBot 回答“现在在做什么”，AgentFleet 回答“有哪些分支、谁在等审批”。它们之间没有共享状态或直接调用，组合方式由宿主决定。

#### AgentBudget

AgentBudget 是一个可折叠的花费卡：胶囊显示已用比例，展开后显示每个模型的花费、可拖动的限额线与停止/加钱按钮。真实用法是传入 `models`、`limit`、`running`、`done` 与回调；`pill={false}` 可变成固定仪表盘瓦片；不传 `models` 则进入内置演示任务。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败行为 |
|---|---|---|---|---|
| 真实任务 | 传入 `models`，`backdrop={false}`，`autoplay={false}` | `models`、`limit`、`minutes`、`estimate`、`running`、`done` | 额度条与模型行更新；松手触发 `onLimitChange`；首次越界触发 `onLimitReached` | 宿主不真正停 agent 时，界面显示已暂停但任务继续花钱 |
| 固定瓦片 | `pill={false}` | 同上，可设 `width` | 卡片常开，无胶囊，可作为仪表盘一格 | 不适用折叠交互；`onOpenChange` 不再有实际意义 |
| 演示任务 | 不传 `models`，`autoplay` 默认开启 | 仅 `limit` 等少量配置 | 自动展开、暂停、拖限额、加钱、收起；不调用宿主回调 | 演示中 `onLimitReached` 只在用户接管后才可能触发 |
| 减少动态 | 系统开启 `prefers-reduced-motion` | 无额外输入 | 不自动播放、不做掉落与涟漪，卡片直接打开 | 动画相关回调与视觉反馈减少 |

下面的类图映射 React 壳、props、引擎句柄与内部闭包的关系；AgentBudget 不是面向对象实现，`MountEngine` 对应 `mount()` 闭包，`EngineHandle` 对应它返回的对象，`LiveProps` 对应 `live` ref。

```mermaid
classDiagram
  accTitle: AgentBudget 的 React 壳与命令式引擎
  class AgentBudget {
    +props AgentBudgetProps
    +render() JSX
  }
  class AgentBudgetProps {
    +models BudgetModel
    +limit number
    +running boolean
    +backdrop boolean
    +onLimitReached()
  }
  class BudgetModel {
    +id string
    +cost number
    +color string
  }
  class EngineHandle {
    +begin()
    +sync()
    +running(v)
    +show(v)
    +destroy()
  }
  class MountEngine {
    <<function>>
    +mount(R, live)
    +loop(t)
    +add()
    +stop()
  }
  class LiveProps {
    <<ref>>
    +current AgentBudgetProps
  }
  AgentBudget ..> AgentBudgetProps : 接收
  AgentBudget ..> BudgetModel : 渲染
  AgentBudget *-- EngineHandle : 持有引用
  AgentBudget ..> MountEngine : useEffect 创建
  MountEngine ..> LiveProps : 读取最新 props
  EngineHandle ..> MountEngine : 转发命令
```

这张图的关键是所有权：`AgentBudget` 只持有几个 ref 与一个 `side` 主题 state；额度、开关、运行状态、花费数组、涟漪队列都在 `mount()` 闭包里。`useEffect` 在依赖 `backdrop/pill/autoplay/!models` 变化时重建引擎，其余 props 通过 `live.current` 在下一帧被读取，避免每次渲染都重挂载。

```ts
// 节选，已简化：AgentBudget.tsx 的 mount 句柄与初始化
function mount(R: HTMLElement, live: { current: AgentBudgetProps }) {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  // lim、open、run、cost、waves 等高频状态都在这个闭包里
  const ro = new ResizeObserver(size);
  ro.observe(R.parentElement!);
  const io = new IntersectionObserver(([e]) => {
    seen = e.isIntersecting;
    if (seen) wake(); // 回到视口才允许排下一帧
  });
  io.observe(R);
  function begin() {
    size(); reset();
    if (demo()) tour(); // 只有无 models 且未减少动态才自动巡演
    else { turn++; ghost = false; open = !(fixed() || (P().open ?? (still && demoJob()))); show(!open); }
  }
  return { begin, size, wake, sync, running, show, destroy };
}
```

- **挂载只做一次重活**：尺寸测量、观察器创建与字体就绪后的重测都在 `mount()` 与 `size()` 中完成。
- **React 不参与逐帧渲染**：`loop()` 直接改 DOM 与 Canvas；React 渲染主要由主题切换等少量 state 触发。
- **卸载由 `destroy()` 收口**：取消 RAF、清掉 idle 定时器、断开观察器、移除 `document` 与根元素监听。

另一个关键边界是“什么时候通知宿主停 agent”。源码只在总花费达到限额、尚未结束、且不是拖拽中时进入判定，并用 `hit` 保证一次越界只通知一次；演示 `ghost` 永远不通知，真实任务即使还没人操作也会通知。

```mermaid
flowchart TD
  accTitle: 达到限额时是否通知宿主
  A([总花费达到限额]):::entry --> B{已经触发过}:::core
  B -->|是| C[保持静默]:::warn
  B -->|否| D{演示 ghost}:::core
  D -->|是| C
  D -->|否| E{真实任务或已接管}:::core
  E -->|是| F[调用上限回调]:::ok
  E -->|否| C
```

这段判定对应 `AgentBudget.tsx` 的 `loop()`：`full()` 同时检查总花费、`ended` 与 `done()`；`hit` 在 `add()`、`setLimit()` 使限额不再满、`reset()` 时复位。拖动过程中即使已经越界也不会触发，松手后由 `letGo()` 提交 `onLimitChange`，下一次帧检查再决定是否通知 `onLimitReached`。用户拖动的限额不能低于已花费，`setLimit()` 用 `lo = ceil(total() / step) * step` 夹住下界；但外部 `limit` 通过 `sync()` 直接写入，不经过这个夹取，源码没有阻止宿主传入低于已花费的值。

```ts
// 节选：AgentBudget.tsx 的上限通知与限额夹取
if (full() && !hit && !drag) {
  hit = true;
  if (!ghost && (user || !demoJob())) P().onLimitReached?.(lim);
}
// setLimit 中：限额不能低于已经花掉的钱
const lo = Math.ceil(total() / s - 1e-6) * s;
const n = +C(d, Math.min(lo, max), max).toFixed(4);
```

- **一次越界一次通知**：`hit` 防止动画帧重复调用；加钱或调高限额后才可能再次触发。
- **拖拽期间不提交**：拖动只改本地 `lim` 与 `limV`，松手才调用 `onLimitChange`，避免每移动一像素都写服务端。
- **服务端仍需复核**：源码没有网络请求；`PROMPT.md` 明确要求宿主真正停止 agent，服务端持有同一限额。

| AgentBudget 的设计与实践 | 结论 |
|---|---|
| 核心设计 | React 壳只负责挂载与主题；`mount()` 闭包持有高频状态；Canvas 画额度条与涟漪，DOM 负责文本和按钮 |
| 设计理念 | 高频动画不进入 React 渲染；宿主通过 props 驱动，引擎通过回调通知 |
| 必须保持的不变量 | 用户拖动的限额不低于已花费；每次越界只触发一次 `onLimitReached`；演示 ghost 不调用宿主回调；卸载清理 RAF、观察器与全局监听 |
| 防住的故障 | 每帧 `setState` 卡顿、拖拽与外部 prop 回写互相覆盖、离屏空转、演示误触发真实停 agent |
| 可迁移实践 | 把动画状态放进命令式句柄，React 只传配置与命令；适用条件：高频 Canvas/SVG 动画；代价：手动同步 props 与清理；更简单替代：CSS 过渡 + React state；最小契约：`mount()` 返回 `sync/running/show/destroy`；边界测试：拖拽中把 `limit` 从 5 改为 8，松手后限额不应跳回 5；卸载后改 props 不应再触发回调 |
| 适用边界 | 只负责展示与询问；真正停止与限额由宿主和服务端执行；无性能基准，帧率与内存数据材料未说明 |

#### ThinkingBot

ThinkingBot 是一行“AI 正在工作”的指示器：三个点、一个滚动的标签，以及从中间点弹出的机器人。它有两种用法：不传 `state` 时按 `stepDuration` 自走；传入 `state` 时完全跟随外部索引。`onStepChange`、`onFace`、`onBotHide` 只通知，不反向写内部状态。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败行为 |
|---|---|---|---|---|
| 自走演示 | 不传 `state` | `states`、`stepDuration`、`paused` | 按周期切换标签与机器人动作，触发 `onStepChange` | `paused` 只停自动推进，不停止标签微光与悬停 |
| 受控步骤 | 传入 `state` | `state`、`states`、`onStepChange` | 索引变化时切换标签并播放对应脸；同一索引不重复触发 | `states` 文本改变但 `state` 不变时，标签不会自动刷新 |
| 悬停互动 | `hoverFaces` 非空 | 鼠标进入 SVG | 随机弹出 `wink/happy/squint/surprised`，触发 `onFace` | 已有脸在表演时，非强制悬停会被忽略 |
| 减少动态 | 系统开启 `prefers-reduced-motion` | 无 | 不启动 RAF、不弹出机器人，只替换标签 | `onFace` 与 `onBotHide` 不触发 |

类型图把 `ThinkingBotProps`、`BotStep`、引擎句柄与时间轴常量分开；`Engine` 对应 effect 里创建的 `engine` 对象，`Timeline` 对应 `T_IN/T_ACT/T_OUT` 与 `ACT` 表，`LiveState` 对应 `live` ref。

```mermaid
classDiagram
  accTitle: ThinkingBot 的受控输入与内部时间轴
  class ThinkingBot {
    +props ThinkingBotProps
    +render() JSX
  }
  class ThinkingBotProps {
    +states BotStep
    +state number
    +stepDuration number
    +paused boolean
    +onStepChange()
  }
  class BotStep {
    +text string
    +face BotFace
  }
  class Engine {
    +go(i, animate)
    +play(face)
  }
  class Timeline {
    +T_IN 420
    +T_ACT 1500
    +T_OUT 380
  }
  class LiveState {
    <<ref>>
    +current props
  }
  ThinkingBot ..> ThinkingBotProps : 接收
  ThinkingBot ..> BotStep : 渲染
  ThinkingBot *-- Engine : 持有引用
  Engine ..> LiveState : 读取
  Engine ..> Timeline : 驱动
  Engine ..> BotStep : 切换标签
```

受控与非受控的分流发生在两处：`go()` 负责把索引归一化、替换标签、触发 `onStepChange` 并按需播放脸；`frame()` 只在 `state === undefined && !paused` 时推进索引。React 侧的 `useEffect` 只监听 `state`，变化时调用 `engine.current.go(state, true)`；因为 `go()` 对相同索引直接返回，宿主回传同一索引不会造成循环。

```ts
// 节选：ThinkingBot.tsx 的受控与非受控入口
const go = (i: number, animate: boolean) => {
  const L = live.current;
  if (i === idx && animate) return; // 同一索引不重复触发步骤回调
  idx = ((i % L.steps.length) + L.steps.length) % L.steps.length;
  const st = L.steps[idx];
  setLabel(st.text, animate && !reduce);
  L.onStepChange?.(idx, st);
  if (L.botOnStep && st.face) { face = null; play(st.face, true); }
};
// 自走模式：没有 state 才按 stepDuration 推进
if (L.state === undefined && !L.paused && L.steps.length > 1) {
  if (!stepAt) stepAt = now + L.stepDuration + 600;
  if (now > stepAt) { stepAt = now + L.stepDuration; go(idx + 1, true); }
} else stepAt = 0;
// 受控模式：state 变化才触发
useEffect(() => { if (state !== undefined && engine.current) engine.current.go(state, true); }, [state]);
```

- **同一索引不重放**：`if (i === idx && animate) return` 避免宿主重复传入当前值时重置机器人。
- **标签先换，脸后播**：`setLabel` 负责旧字母上移、新字母上移入场；`play` 只在步骤有 `face` 时启动。
- **自走与受控互斥**：`state !== undefined` 时 `stepAt` 归零，内部计时器不再推进；`paused` 对受控模式无效。

机器人动作不是多组 `setTimeout`，而是一条 2300ms 的时间轴：进入 420ms、表演 1500ms、退出 380ms。每一帧把经过时间映射成弹出缩放 `g` 与表演进度 `p`。

```mermaid
stateDiagram-v2
  accTitle: 机器人脸部的时间轴状态
  [*] --> 收起
  收起 --> 弹出: 新步骤或悬停
  弹出 --> 表演: 进入完成
  表演 --> 收起: 时间轴结束
  表演 --> 弹出: 新步骤强制
  表演 --> 收起: 减少动态
  收起 --> [*]: 卸载
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
|---|---|---|---|
| 收起 | 初始、时间轴结束、卸载 | 三个点静止；`face === null` | 悬停、步骤切换、卸载 |
| 弹出 | `play()` 被调用 | `g` 按 `back()` 过冲；侧点让位并消失 | 新步骤强制、减少动态直接回收起 |
| 表演 | `T_IN` 结束到 `TOTAL - T_OUT` | `p` 驱动 `ACT`；`onFace` 已触发 | 时间轴结束、强制换脸、卸载 |
| 减少动态 | 系统设置命中 | 不启动 RAF、不播放脸；标签直接替换 | 仅替换标签、卸载 |

`play()` 只创建一个 `face`；`go()` 与悬停都走同一个入口，强制换脸会重置 `t0`。减少动态时 `play()` 直接返回，状态从收起直接结束。

```ts
// 节选：ThinkingBot.tsx 的时间轴与脸部状态
const T_IN = 420, T_ACT = 1500, T_OUT = 380, TOTAL = T_IN + T_ACT + T_OUT;
const play = (name?: BotFace, force = false) => {
  if (reduce || (face && !force)) return; // 减少动态或已有脸时不叠加
  const f = name || pick(); if (!f) return;
  face = { name: f, t0: performance.now() };
  live.current.onFace?.(f);
};
// 每帧把时间映射成进入/表演/退出的进度
const p = now - face.t0;
const gi = seg(p, 0, T_IN), go2 = seg(p, TOTAL - T_OUT, TOTAL);
const g = (gi < 1 ? back(gi) : 1) * (1 - io(go2));
const s = ACT[face.name](seg(p, T_IN, T_IN + T_ACT));
if (p >= TOTAL) { face = null; idleAt = 0; }
```

- **强制换脸**：`play(face, true)` 允许新步骤打断当前脸，`face.t0` 重置，避免旧动画继续写属性。
- **完成通知**：`frame()` 检测到 `wasOut` 且当前没有脸时调用 `onBotHide`，只通知一次。
- **减少动态**：effect 在 `reduce` 时不排 RAF；`setLabel` 走无动画分支，`play` 直接返回。

| ThinkingBot 的设计与实践 | 结论 |
|---|---|
| 核心设计 | 单 RAF 时间轴驱动 SVG 属性与标签交叉淡入；`live.current` 读取最新 props；`state` 受控时只跟随外部索引 |
| 设计理念 | 用一个时钟推进“进入—表演—退出”，避免多个 `setTimeout` 竞争；回调只通知，不反向写状态 |
| 必须保持的不变量 | 同一时刻只有一个 `face`；已有脸且未 `force` 时忽略新的 `play`；减少动态不启动 RAF；卸载取消 RAF 并清除计时器 |
| 防住的故障 | 多计时器叠加、标签切换抖动、悬停与步骤动画冲突、卸载后仍回调 |
| 可迁移实践 | 用 `T_IN/T_ACT/T_OUT` 三段常量描述一次性动画，所有视觉属性由进度 `p` 派生；适用条件：短时角色或图标动画；代价：时间轴与 SVG 属性耦合；更简单替代：CSS keyframes + 状态类名；最小契约：`go(i, animate)`、`play(face)`、`onBotHide`；边界测试：`state` 从 0 跳到 2 时旧标签应在 700ms 内移除，`onStepChange` 只收到一次；减少动态时 `onFace` 不应触发 |
| 适用边界 | 受控模式下 `states` 文本变化不会自动刷新标签（`useMemo` 只初始化一次，effect 只依赖 `state`）；材料未说明这是否有意；无测试 |

#### AgentFleet

```mermaid
flowchart TD
  accTitle: AgentFleet 的分支树如何展开
  N0["Goal"]
  N1["Lead"]
  N2["agent 分支"]
  N3["Ship"]
  N0 -->|"进入"| N1
  N1 -->|"每个 agent 一个分支"| N2
  N2 -->|"流向 Ship"| N3
```

AgentFleet 是一个可拖拽的多代理分支树：Goal → Lead → 每个 agent 一个分支 → Ship。每张卡显示模型、任务、实时花费、耗时与状态；点击卡片可改名称、任务、供应商、模型、限额与“Ask me before”规则；Run fleet 在演示模式下内部模拟，在受控模式下只上报事件。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败行为 |
|---|---|---|---|---|
| 演示巡演 | `simulate` 默认 true，`backdrop` 默认 true | `agents`、`providers`、`budget` 等 | 内部推进 Lead 与分支，自动打开 Writer、切模型、运行、审批 | 演示期间 `TOURING` 阻止全部宿主回调；首次真实输入停止巡演 |
| 受控运行 | `simulate={false}`，`backdrop={false}` | `agents`（含 `st/spent/t/why`）、`providers`、回调 | Run/Stop/Approve 只调用回调；宿主回传 `agents` 后由 `apply` 合并并重绘 | 宿主不更新 `agents` 时界面停在当前状态，组件没有超时或重试 |
| 编辑与布局 | 点击卡片、拖拽节点或空白画布 | 用户输入 | 内部修改 `A` 并防抖调用 `onChange`；拖拽只改布局 | 未保存的本地编辑在引擎重建时可能丢失 |
| 主题与尺寸 | `theme`、`backdrop={false}`、`height` | 配置 | Shadow DOM 内切换深浅色；容器宽度决定树形或单列布局 | 宿主全局 CSS 不能直接覆盖内部样式 |

类型图把宿主契约、`Agent` 实体、`Provider`、状态枚举与影子 DOM 引擎分开；`Engine` 对应 `mount()` 闭包，`ShadowRoot` 是浏览器 API，不是自定义类。

```mermaid
classDiagram
  accTitle: AgentFleet 的类型契约与 Shadow DOM 引擎
  class AgentFleet {
    +props AgentFleetProps
    +render() div
  }
  class AgentFleetProps {
    +agents Agent
    +providers Provider
    +simulate boolean
    +onApprove()
    +onChange()
  }
  class Agent {
    +id string
    +st AgentStatus
    +spent number
    +why string
  }
  class Provider {
    +n string
    +c string
    +models tuple
  }
  class AgentStatus {
    <<enumeration>>
    idle
    work
    ask
    done
  }
  class Engine {
    <<function>>
    +mount(sr, o, T, PR, api)
    +apply(list)
  }
  class ShadowRoot {
    +innerHTML string
  }
  AgentFleet ..> AgentFleetProps : 接收
  AgentFleetProps *-- Agent : 包含
  AgentFleetProps *-- Provider : 包含
  Agent ..> AgentStatus : 使用
  AgentFleet ..> Engine : useEffect 创建
  Engine ..> ShadowRoot : 写入
```

AgentFleet 与另外两个组件的最大差异是**样式与 DOM 完全放进 Shadow Root**：React 只渲染一个宿主 `div`，`useEffect` 调用 `attachShadow({ mode: "open" })`，再让 `mount()` 把 `<style>` 与整棵面板写进去。这样宿主的 Tailwind reset、按钮样式或全局 `.top` 类都命中不到内部；代价是宿主不能再用普通选择器主题化内部，组件只暴露有限的 `colors` 与 `theme` 配置。

```ts
// 节选，已简化：AgentFleet.tsx 的回调门、审批与受控同步
const cb = (name, ...a) => {
  if (dead || TOURING || !o.live) return; // 演示与卸载后不通知宿主
  try { return PR.current[name]?.(...a) } catch (e) { console.error(e) } // 宿主回调抛错不拖垮面板
};
function answer(a, ok) {
  cb("onApprove", snap1(a), ok);
  if (!o.simulate) return; // 受控模式：只上报，等宿主回传 agents
  // ... 模拟模式下才内部推进 work/done
}
api.apply = (list) => {
  list.forEach((x) => {
    let a = A.find((y) => y.id === x.id);
    if (!a) { a = mk(JSON.parse(JSON.stringify(x))); A.push(a); }
    Object.assign(a, { st: x.st ?? a.st, spent: x.spent ?? a.spent, t: x.t ?? a.t, why: x.why ?? a.why });
  });
  A = A.filter((a) => list.some((x) => x.id === a.id));
  // ... 重新绘制并更新 running
};
// 受控模式下 agents 变化才合并；providers 等变化会重建引擎
useEffect(() => { if (!simulate && api.current.apply) api.current.apply(agents) }, [agents, simulate]);
```

- **回调门**：`cb` 同时检查 `dead`、`TOURING` 与 `o.live`；演示与卸载后宿主收不到通知，回调抛错被捕获并记录。
- **受控返回**：`answer()` 在 `simulate=false` 时只调用 `onApprove` 就返回，卡片状态等待宿主通过 `agents` 回传。
- **合并边界**：`apply()` 只合并 `st/spent/t/why`，并按 `id` 增删；`name/role/prov/model/limit/ask/custom` 不会从 props 更新。这是受控模式的真实限制，材料未说明是否为有意设计。

单个 agent 的状态在 `idle`、`work`、`ask`、`done` 之间流转。演示模式下由内部 `work()/needs()/answer()/check()` 推进；受控模式下由宿主的 `agents` 回传推进，组件只负责把状态画出来。

```mermaid
stateDiagram-v2
  accTitle: 单个 Agent 的四种状态
  [*] --> idle
  idle --> work: Run 或宿主更新
  work --> ask: 命中提问规则
  work --> done: 任务完成
  ask --> done: Approve 或 Skip
  work --> idle: Stop
  ask --> idle: Stop
  done --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
|---|---|---|---|
| idle | 初始、Stop、宿主回传 | 虚线圆环；花费与耗时归零或保持宿主值 | Run、编辑、移除 |
| work | Run 或宿主回传 `st="work"` | 圆环饼图按花费比例填充；分支线有流动光 | 命中规则转 `ask`、完成转 `done`、Stop |
| ask | 演示命中 `ask.email`，或宿主回传 `st="ask"` 与 `why` | 卡片内展开问题与 Skip/Approve；分支线转琥珀色 | Approve、Skip、Stop |
| done | 演示完成，或宿主回传 `st="done"` | 圆环对勾；分支线变墨色 | 仅编辑或移除 |

```ts
// 节选：AgentFleet.tsx 的受控模式开关与审批
function answer(a, ok) {
  cb("onApprove", snap1(a), ok);
  if (!o.simulate) return; // 只上报，状态由宿主回传
  // ... 模拟模式才把 a.st 推进到 done
}
// 运行按钮：受控模式只上报，不启动内部计时器
$("run").onclick = () => {
  if (!o.simulate) { cb(running ? "onStop" : "onRun", snap()); return; }
  // ... 演示模式才 start()/stop()
};
```

| 回调 | 演示模式 | 受控模式 | 备注 |
|---|---|---|---|
| `onRun` / `onStop` | 点击 Run/Stop 时调用 | 点击时调用，不内部推进 | `TOURING` 期间不调用 |
| `onApprove` | 审批时调用，然后内部推进 | 审批时调用，等宿主回传 | `ok=false` 表示 Skip |
| `onChange` | 编辑后防抖 120ms 调用 | 同左 | 名称、任务、供应商、模型、限额、规则、增删 |
| `onAdd` / `onRemove` | 增删时调用 | 同左 | 最多 6 个 agent，最少 1 个 |
| `onDone` | 全部分支完成后调用 | 不调用 | 受控模式由宿主判断完成；模拟只检查 `ask.email`，其余规则仅保存 |
| `onThemeChange` | 用户切换主题时调用 | 同左 | 通过 `theme` prop 设置不触发 |

| AgentFleet 的设计与实践 | 结论 |
|---|---|
| 核心设计 | React 壳只创建 Shadow Root 并传配置；`mount()` 在影子 DOM 内用命令式 DOM 维护 `A/lead/running`；`simulate` 决定内部模拟还是只上报 |
| 设计理念 | 复杂面板用 Shadow DOM 隔离宿主 CSS；状态归宿主或内部，由 `simulate` 明确切换 |
| 必须保持的不变量 | `simulate=false` 时 Run/Stop/Approve 只调用回调；`apply` 只合并 `st/spent/t/why` 并按 `id` 增删；回调异常被 `cb` 捕获；卸载清理监听器、定时器与观察器 |
| 防住的故障 | Tailwind reset 破坏布局、演示巡演触发真实审批、回调异常拖垮面板、宿主回传缺失导致状态卡住 |
| 可迁移实践 | 用 `simulate` 开关把演示与受控分开，宿主通过 `agents` 回传运行字段；适用条件：同时支持销售演示与真实任务；代价：两条路径都要维护；更简单替代：只做受控模式，演示用静态截图；最小契约：`id/st/spent/t/why`、`onRun/onStop/onApprove/onChange`；边界测试：`simulate=false` 时点击 Approve 后宿主不更新 `agents`，卡片应保持 `ask`；`apply` 传入新 `name` 不应覆盖已渲染名称 |
| 适用边界 | `onDone` 只在演示路径触发；`apply` 不更新元数据；`mount` 依赖变化会重建引擎，未保存的本地编辑可能丢失；无超时与重试 |

| 子系统 B 的设计与实践 | 结论 |
|---|---|
| 分工 | AgentBudget 管预算与限额，ThinkingBot 管步骤反馈，AgentFleet 管分支、花费与审批 |
| 共同保证 | 高频状态在引擎；React 只持有配置；演示与受控分离；卸载清理；减少动态降级 |
| 设计理念 | 组件是“可观察的视图 + 事件源”，不是任务执行器；执行与限额归宿主与服务端 |
| 取舍 | 单文件复制避免依赖锁定，但缺少共享类型、版本与测试；跨组件一致性靠约定，不靠包 |
| 可迁移实践 | 宿主侧定义 `AgentRuntime` 适配层，把三个组件的回调翻译成真实任务操作；适用条件：多组件共享同一任务状态；代价：适配层代码；更简单替代：只接一个组件；最小契约：任务 `id`、状态、花费、限额、审批结果；边界测试：AgentBudget 触发 `onLimitReached` 后，AgentFleet 运行中的分支应全部暂停，ThinkingBot 停止滚动 |
| 适用边界 | 三个组件之间没有共享状态或直接调用；材料未提供统一编排器；不要假设它们会自动同步 |

### 子系统 C：运行时支撑

三个组件没有共享运行时，但重复了同一套支撑模式：React 壳负责挂载与卸载，命令式引擎负责动画与 DOM，样式各自隔离，系统减少动态时降级。理解这套支撑，才能解释为什么复制单个文件就能工作，以及为什么卸载清理必须逐项核对。

```mermaid
flowchart TD
  accTitle: 三个组件如何隔离宿主样式
  A([组件样式]):::entry --> B{是否复杂 DOM}:::core
  B -->|是| C[影子 DOM 隔离]:::ok
  B -->|否| D[作用域类名]:::core
  D --> E[重置宿主元素样式]:::core
  D --> F[局部 style 标签]:::core
  C --> G[宿主选择器难命中内部]:::warn
  E --> H[避免重置破坏布局]:::ok
```

AgentFleet 用 Shadow Root 把整棵 DOM 与 `<style>` 隔离；AgentBudget 用 `.agb` 前缀与 `kit-shield` 先重置宿主可能影响内部的基础样式；ThinkingBot 主要依赖内联样式与一个局部 `<style>`。仓库中 10 个 `.tsx` 使用 `dangerouslySetInnerHTML`，AgentBudget 用它注入 CSS，ThinkingBot 用它写入初始标签 HTML。隔离强度与可主题化程度成反比：Shadow DOM 最稳，但宿主难以深度改样式；作用域 CSS 更开放，但依赖组件自己压住宿主 reset。

```tsx
// 源码节选：AgentFleet.tsx 把组件挂到 Shadow Root
useEffect(() => {
  const el = host.current; if (!el) return;
  const sr = el.shadowRoot || el.attachShadow({ mode: "open" });
  const stop = mount(sr, { agents, providers, /* ... */ simulate, theme, dark: theme === "dark", backdrop, autoplay: autoplay ?? backdrop }, T, P, api.current);
  return stop; // mount 返回 cleanup，卸载时移除监听器与定时器
}, [providers, rules, budget, leadBudget, goal, goalNote, simulate, themeSwitch, backdrop, autoplay, autoplayIdle]);
```

```css
/* 源码节选：AgentBudget.tsx 的 kit-shield，先压住宿主 reset */
.agb-page,.agb,.agb *{box-sizing:border-box}
.agb :where(b,span,div,ul,li,img,svg,canvas,button,em,i){margin:0;padding:0}
.agb :where(button){border:0;background:none;color:inherit;font:inherit;letter-spacing:inherit;box-shadow:none;appearance:none}
.agb :where(img,svg,canvas){display:block;max-width:none}
.agb :where(em,i){font-style:normal}
.agb :where(ul){list-style:none}
```

- **Shadow DOM 的代价**：宿主不能用普通 CSS 选择器覆盖内部；AgentFleet 只暴露 `colors`、`theme` 等有限配置，材料未说明是否支持 `::part`。
- **作用域 CSS 的代价**：AgentBudget 必须显式重置 `box-sizing`、按钮、列表与图片，否则宿主 reset 会改变布局。
- **重复而非共享**：三个组件各自带样式与引擎，复制即用，但同一类修复需要在多个文件重复。

```mermaid
stateDiagram-v2
  accTitle: AgentBudget 引擎的生命周期
  [*] --> 已创建: mount
  已创建 --> 按需帧: begin 与 wake
  按需帧 --> 按需帧: 仍有动画
  按需帧 --> 静止: 无动画
  静止 --> 按需帧: wake
  按需帧 --> 离屏休眠: 离开视口
  离屏休眠 --> 按需帧: 回到视口
  按需帧 --> 已销毁: 卸载
  静止 --> 已销毁: 卸载
  离屏休眠 --> 已销毁: 卸载
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
|---|---|---|---|
| 已创建 | `mount()` 执行 | DOM 与内部状态就绪；尚未排帧 | `begin()`、卸载 |
| 按需帧 | `begin()` 或 `wake()` 且 `seen` | 每帧插值、绘制；无动画时在帧尾停止排帧 | 继续排帧、转静止、离屏、卸载 |
| 静止 | 帧尾 `on` 与 `drag` 均为假 | `raf === 0`；等待指针、键盘、字体或观察器唤醒 | `wake()`、卸载 |
| 离屏休眠 | `IntersectionObserver` 报告不可见 | `seen === false`；`wake()` 不再排帧 | 回到视口、卸载 |
| 已销毁 | 组件卸载或挂载依赖变化 | `dead === true`；RAF、观察器、全局监听已移除 | 无 |

AgentBudget 的引擎最完整：`IntersectionObserver` 记录 `seen`，离屏后不排帧，回到视口由 `wake()` 恢复；`loop()` 在没有动画且没有拖拽时停帧。ThinkingBot 的 RAF 持续到卸载；AgentFleet 没有离屏休眠，绘制按需启动。

```ts
// 节选：AgentBudget.tsx 的按需帧与销毁清单
function wake() { if (!raf && !dead && seen) { last = performance.now(); raf = requestAnimationFrame(loop); } }
function loop(t: number) {
  const dt = Math.min(0.032, Math.max(0.001, (t - last) / 1000));
  last = t; raf = 0; if (dead) return;
  // ... 只在仍有动画或拖拽时继续排帧
  if ((on || drag) && seen && !raf) raf = requestAnimationFrame(loop);
}
destroy: () => {
  dead = true; turn++; cancelAnimationFrame(raf); clearTimeout(idle);
  ro.disconnect(); io.disconnect();
  document.removeEventListener("keydown", esc); document.removeEventListener("pointerdown", out);
  R.removeEventListener("pointermove", passing, true); R.removeEventListener("pointerdown", passing, true); R.removeEventListener("keydown", stir, true);
}
```

- **清理清单**：RAF、idle 定时器、`ResizeObserver`、`IntersectionObserver`、`document` 的键盘与指针监听、根元素上的捕获监听，缺一项都会留下泄漏或幽灵回调。
- **卸载后的旧流程**：`turn++` 让演示巡演的异步流程失效；`rest()` 中的 `setTimeout` 仍会运行到触发，但不会写入状态。材料未说明是否需要在销毁时逐一清除这些计时器。
- **全局字体链接**：AgentBudget 与 ThinkingBot 都通过 `document.head` 插入 Google Fonts `<link>`，按属性去重；它们不随组件卸载移除，这是全局资源的取舍。

::success[卸载后不残留 RAF、观察器与全局监听]

| 子系统 C 的设计与实践 | 结论 |
|---|---|
| 核心设计 | 每个组件自带引擎与样式隔离；React 只负责挂载与卸载；RAF、观察器、全局监听按需创建并清理 |
| 设计理念 | 单文件可移植性优先于共享运行时；代价是重复代码与不一致的失败边界 |
| 必须保持的不变量 | 卸载后不残留 RAF、观察器与全局监听；减少动态时降级；样式不依赖宿主全局 CSS |
| 防住的故障 | 样式污染、离屏空转、卸载后回调、全局键盘监听泄漏 |
| 可迁移实践 | 为命令式引擎写一份 `destroy()` 清单，逐项核对 RAF、observer、document/window listener、timer 与媒体资源；适用条件：任何在 `useEffect` 中创建外部资源的组件；代价：清理代码；更简单替代：纯 CSS 动画；最小契约：幂等 `destroy()`；边界测试：React StrictMode 下挂载两次，旧实例的 `onLimitReached` 不应再触发；卸载后 `document` 上不应残留 `keydown` 监听 |
| 适用边界 | 字体 `<link>` 全局去重且不随卸载移除；AgentBudget 的巡演计时器用 `turn` 令牌失效而非全部清除；ThinkingBot 与 AgentFleet 没有离屏休眠 |

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 宿主挂载后各组件显示什么
  N0["宿主"]
  N1["AgentBudget"]
  N2["20 美元总预算"]
  N3["ThinkingBot"]
  N4["agent 步骤"]
  N5["AgentFleet"]
  N6["三个分支"]
  N0 -->|"挂载"| N1
  N0 -->|"挂载"| N3
  N0 -->|"挂载"| N5
  N1 -->|"显示 20 美元总预算"| N2
  N3 -->|"跟随 agent 步骤"| N4
  N5 -->|"以受控模式展示"| N6
```

沿用前面的控制台用例：宿主挂载三个组件，AgentBudget 显示 20 美元总预算，ThinkingBot 跟随 agent 步骤，AgentFleet 以受控模式展示三个分支。下面按挂载、限额、步骤、审批与异常拆成五条链路。

### 挂载与首帧

宿主渲染 AgentBudget 后，React 壳在 `useEffect` 中创建引擎；引擎同步测量尺寸、建立观察器、启动按需帧。首帧的可见结果是胶囊与卡片完成布局，Canvas 画出额度条；卸载时由同一个 effect 的清理函数调用 `destroy()`。

```mermaid
sequenceDiagram
  accTitle: AgentBudget 从挂载到首帧
  participant H as 宿主页面
  participant R as React 壳
  participant E as mount 引擎
  participant B as 浏览器 API
  participant V as Canvas 与 DOM
  H->>R: 渲染 AgentBudget
  R->>E: mount 传入 live ref
  E->>B: 创建尺寸与可见性观察器
  E->>E: size 与 reset
  alt 减少动态
    E->>E: 直接落位 不播放动画
  else 正常
    E->>B: 请求下一帧
    B-->>E: 下一帧时间戳
    E->>E: 插值与状态推进
    E->>V: 写 Canvas 与 DOM
  end
  Note over R,E: 卸载时 destroy 取消 RAF 并断开观察器
```

这条链路里，`mount()` 是同步调用，RAF 是异步交接；`ResizeObserver` 与 `IntersectionObserver` 的回调可能在任意帧到达，因此引擎用 `seen` 与 `raf` 两个布尔值防止离屏排帧和重复排帧。`mount()` 还会在字体就绪后通过 `document.fonts.ready` 重新 `size()`，避免字体加载前后宽度测量不一致。

```tsx
// 简化示意：宿主挂载 AgentBudget，关闭演示并传入真实数据
<AgentBudget
  backdrop={false}
  autoplay={false}
  models={providerCosts}
  limit={20}
  estimate={20}
  running={!paused}
  done={done}
  onLimitReached={() => pauseFleetOnServer()}
  onLimitChange={(limit) => saveLimit(limit)}
/>
```

- **同步边界**：`mount()` 返回句柄后，React 不再等待动画；后续状态通过 `sync/running/show` 命令进入引擎。
- **异步边界**：观察器与 RAF 回调都可能在卸载后到达，`dead` 与 `raf` 检查负责丢弃它们。
- **失败责任**：如果 `mount()` 内部抛错，`useEffect` 不会返回清理函数，之前已创建的观察器或监听器也可能留在页面上；材料没有错误边界，宿主需要自行隔离。

### 限额拖拽与停止任务

用户拖动限额线时，组件只改本地 `lim` 与 `limV`，不调用宿主；松手时才触发 `onLimitChange`。当总花费达到限额，引擎在帧检查中触发一次 `onLimitReached`，宿主暂停真实任务，再把 `running=false` 传回，组件用涟漪与置灰反馈。

```mermaid
sequenceDiagram
  accTitle: 拖拽限额到宿主停 agent
  participant U as 用户
  participant C as AgentBudget
  participant E as 引擎
  participant H as 宿主任务
  participant V as Canvas
  alt 用户操作
    U->>C: pointerdown
    C->>E: setPointerCapture
    U->>C: pointermove
    C->>E: setLimit 更新本地限额
    Note over C,E: 拖动中不触发 onLimitChange
    U->>C: pointerup
    C->>H: onLimitChange 当前限额
    E->>E: 每帧检查是否达到上限
    E->>H: onLimitReached
    H->>H: 暂停真实 agent
    H-->>C: running 传回 false
    C->>E: running false
    E->>V: 涟漪与置灰
  else 演示 ghost
    E->>E: 自动拖动与加钱
    Note over E,H: 不触发任何宿主回调
  end
```

这里有两个提交点：松手时提交限额，首次越界时提交停止通知。拖动中的 `setLimit()` 只更新本地值，`letGo()` 才比较 `lim !== from` 并调用 `onLimitChange`；`onLimitReached` 由帧检查触发，且 `hit` 保证同一轮越界只通知一次。演示分支里 `user=false`、`ghost=true`，即使自动拖到限额也不会通知宿主。

```tsx
// 简化示意：宿主收到上限回调后，先停真实任务，再把 running 传回
const [paused, setPaused] = useState(false);
const onLimitReached = async () => {
  setPaused(true);                 // 先让 UI 反映暂停
  await pauseFleetOnServer();      // 再让服务端停止真实 agent
};
<AgentBudget running={!paused} onLimitReached={onLimitReached} ... />
```

- **UI 不是执行者**：只设置 `paused` 不会停止服务端任务；必须先调用真实停止接口，再依赖 `running` 反馈。
- **服务端复核**：`PROMPT.md` 明确要求服务端持有同一限额；材料没有给出服务端实现。
- **回调抛错**：`onLimitReached` 在 `loop()` 中直接调用，没有 `try/catch`；如果宿主回调抛错，当前帧中断，需要下一次能触发 `wake()` 的交互或观察器回调才能恢复（见后文异常链路）。

### 受控步骤更新

Agent 事件到达宿主后，宿主更新 `step`，ThinkingBot 的 `state` prop 变化触发 `go()`；`go()` 替换标签、按需播放机器人脸，并通知 `onStepChange`。这条链路的关键是宿主拥有步骤状态，组件不自行推进。

```mermaid
sequenceDiagram
  accTitle: 受控步骤如何驱动标签与机器人
  participant A as Agent 事件
  participant H as 宿主状态
  participant T as ThinkingBot
  participant E as 引擎
  participant V as SVG 与标签
  A->>H: 新步骤事件
  H->>T: state 更新
  T->>E: go 新索引
  E->>V: 切换标签字母
  E->>E: play 脸部时间轴
  E-->>H: onStepChange 通知
  E->>V: 每帧写 SVG 属性
  Note over E,V: 减少动态时不启动 RAF 只换标签
```

`go()` 先归一化索引，再调用 `setLabel`，随后触发 `onStepChange`，最后按 `st.face` 播放机器人；如果索引没变，`go()` 直接返回，所以宿主重复传入当前步骤不会重启动画。`frame()` 只在 `state === undefined` 时推进索引，受控模式下 `stepAt` 被清零，内部计时器不会与宿主事件竞争。

```tsx
// 简化示意：Agent 事件推进步骤，ThinkingBot 只跟随 state
const [step, setStep] = useState(0);
useEffect(() => {
  const off = agentEvents.on("step", (i: number) => setStep(i));
  return off; // 卸载时取消订阅，避免旧事件写入
}, []);
<ThinkingBot backdrop={false} state={step} states={steps} onStepChange={(i) => logStep(i)} />
```

- **单向数据流**：宿主事件 → `state` → 引擎 → 视觉；`onStepChange` 用于日志或分析，不应再反向设置同一个 `state`。
- **受控刷新限制**：如果只改 `states` 文案而 `state` 不变，标签不会更新；需要同时改变 `state` 或重新挂载。
- **减少动态**：`frame()` 不启动，`play()` 直接返回，标签用无动画分支替换。

### 多代理审批与宿主回传

受控模式下，AgentFleet 不内部推进任务：点击 Run 触发 `onRun`，点击 Approve 触发 `onApprove`，宿主执行真实操作后把新的 `agents` 传回，`apply()` 按 `id` 合并 `st/spent/t/why` 并重绘。回调抛错时，`cb` 捕获并记录，面板保持待审批，用户可以重试。

```mermaid
sequenceDiagram
  accTitle: 受控审批与宿主回传状态
  participant U as 用户
  participant H as 宿主
  participant F as AgentFleet
  participant E as Shadow 引擎
  participant S as 宿主任务
  participant V as 分支视图
  H->>F: agents 与 simulate false
  F->>E: mount 与 apply
  E->>E: 按 id 合并运行字段
  U->>V: 点击 Run
  V->>E: 运行按钮
  E->>H: onRun
  H->>S: 启动真实任务
  S-->>H: 状态变为 work
  H->>F: agents 更新
  F->>E: apply
  U->>V: 点击 Approve
  V->>E: answer 接受
  E->>H: onApprove
  alt 回调正常
    H->>S: 执行审批动作
    S-->>H: 更新任务状态
    H->>F: agents 更新
    F->>E: apply
    E->>V: 重绘 done
  else 回调抛错
    E->>E: cb 捕获并记录
    Note over E,V: 保持待审批 可重试
  end
```

`onRun` 与 `onApprove` 都是同步通知，宿主可以异步执行任务，但必须通过 `agents` 回传结果；组件没有轮询、超时或重试。`apply()` 只合并运行字段，不更新 `name/role/prov/model/limit/ask/custom`，因此宿主若在外部改了名称或限额，需要重新挂载或扩展组件。

```tsx
// 简化示意：受控模式下宿主回传 agents，AgentFleet 只合并运行字段
const approve = async (agent: Agent, ok: boolean) => {
  await answerOnServer(agent.id, ok);
  setAgents((prev) => prev.map((a) => a.id === agent.id ? { ...a, st: "done", why: "" } : a));
};
<AgentFleet backdrop={false} simulate={false} agents={agents}
  onRun={() => startFleet()} onApprove={approve} onChange={(list) => saveAgents(list)} />
```

- **成功路径**：`onApprove` → 服务端执行 → 宿主更新 `agents` → `apply` → 卡片从 `ask` 变为 `done`。
- **失败恢复**：`cb` 捕获异常，卡片保持 `ask`，用户可再次点击 Approve；组件不会自动重试。
- **责任缺口**：宿主若忘记回传 `agents`，界面永久停在 `work/ask`；材料未说明组件是否应提供超时提示。

### 回调异常与恢复边界

三个组件对宿主回调的异常处理并不一致：AgentFleet 的回调都经过 `cb` 的 `try/catch`；AgentBudget 的 `onLimitReached` 在 `loop()` 中直接调用；ThinkingBot 的 `onStepChange` 在 `go()` 中直接调用。

```mermaid
flowchart TD
  accTitle: 回调抛错时引擎是否还能继续
  A([宿主回调抛错]):::entry --> B{引擎是否捕获}:::core
  B -->|是| C[记录错误并继续]:::ok
  B -->|否| D[当前帧中断]:::danger
  C --> E[界面保持可重试]:::ok
  D --> F{能否再次唤醒}:::core
  F -->|预算卡| G[指针或键盘唤醒]:::warn
  F -->|步骤指示| H[自动模式需重挂载]:::danger
```

AgentFleet 的 `cb` 捕获后 `console.error` 并返回，面板继续运行；AgentBudget 的 `onLimitReached` 抛错会让 `loop()` 提前退出，`raf` 停在 0，下一次能调用 `wake()` 的交互（如点击胶囊、拖动限额、键盘调整）或观察器回调才恢复；ThinkingBot 在自动模式下由 `frame()` 调用 `go()`，回调抛错会中断帧且没有 `wake()` 入口，只能重新挂载；受控模式下由 `state` effect 调用，错误抛给 React，若宿主有错误边界保住组件，RAF 循环仍在运行，下一次 `state` 变化可重试，否则组件会被卸载。以上是按源码调用路径推断的行为，仓库没有错误处理测试。

::warning[宿主回调抛错会中断当前动画帧]

```ts
// 源码节选：三处回调调用点的异常处理差异
// AgentBudget.tsx：onLimitReached 在 loop 内直接调用，没有 try/catch
if (full() && !hit && !drag) {
  hit = true;
  if (!ghost && (user || !demoJob())) P().onLimitReached?.(lim);
}
// ThinkingBot.tsx：onStepChange 在 go 内直接调用，没有 try/catch
L.onStepChange?.(idx, st);
// AgentFleet.tsx：所有宿主回调都经过 cb 包裹
const cb = (name, ...a) => {
  if (dead || TOURING || !o.live) return;
  try { return PR.current[name]?.(...a) } catch (e) { console.error(e) }
};
```

| 组件 | 回调示例 | 是否捕获 | 抛错后果 | 恢复方式 |
|---|---|---|---|---|
| AgentFleet | `onRun`、`onApprove`、`onChange` | 是，`cb` 内 `try/catch` | 记录错误，界面继续 | 用户重试或宿主再次回传 |
| AgentBudget | `onLimitReached` | 否，`loop()` 内直接调用 | 当前帧中断，`raf` 停在 0 | 点击胶囊、拖动限额、键盘调整或观察器回调触发 `wake()` |
| ThinkingBot | `onStepChange`、`onFace` | 否，`go()`/`play()` 内直接调用 | 自动模式中断帧；受控模式抛给 React | 自动模式重新挂载；受控模式有错误边界时下一次 `state` 变化可重试 |

- **工程建议**：宿主回调不要抛错；如果无法保证，组件应把回调放进 `try/catch` 或 `queueMicrotask`，避免动画循环被业务异常打断。
- **测试建议**：用 fake timers 与 mock RAF 写边界测试，分别验证“回调抛错后仍可重试”和“卸载后旧回调不再触发”。

| 运行链路的设计与实践 | 结论 |
|---|---|
| 核心设计 | 挂载用同步 `mount()`，后续用命令方法；限额与审批通过回调提交给宿主；状态回传走 props |
| 设计理念 | 组件只负责可观察反馈；真实任务、限额与审批由宿主和服务端执行 |
| 必须保持的不变量 | 拖拽中不提交限额；首次越界只通知一次；受控模式不内部推进；回调异常不破坏宿主状态 |
| 防住的故障 | 拖动时频繁写服务端、重复停止任务、宿主漏回传、业务回调打断动画 |
| 可迁移实践 | 为每个回调写“失败后谁负责恢复”的契约；适用条件：组件与真实任务解耦；代价：宿主需要适配层；更简单替代：组件直接调用任务 API，但会把执行责任耦合进 UI；最小契约：回调幂等、状态可回传、卸载后不回调；边界测试：`onApprove` 抛错后卡片保持 `ask` 且可再次点击；`onLimitReached` 抛错后下一次指针事件能恢复动画 |
| 适用边界 | 材料没有服务端实现、超时、重试与错误边界；`onDone` 只在演示模式触发 |

## 关键机制与设计取舍

这一节挑出四个最能体现取舍的机制：单文件分发与规格同步、React 壳与命令式引擎的职责分离、演示自动播放与真实回调的隔离、受控与非受控双模式。每个机制先给图，再给源码与取舍。

### 机制：单文件分发与 PROMPT 规格同步

这个机制要回答的问题是：当组件既要能直接复制，又要能被 AI 在另一套技术栈重建时，哪一份是权威，如何发现漂移。下图画出规格与源码的校验路径：把 `PROMPT.md` 中的代码块提取出来，与同目录的参考源码逐字比较。

```mermaid
flowchart TD
  accTitle: 规格文档与参考实现如何校验同步
  A([组件文件夹]):::entry --> B[PROMPT 规格]:::core
  A --> C[参考 tsx]:::core
  B --> D{是否内嵌代码块}:::core
  D -->|是| E[提取代码块]:::core
  E --> F{与 tsx 逐字一致}:::core
  F -->|是| G[通过]:::ok
  F -->|否| H[记录漂移并人工核对]:::warn
  D -->|否| H
```

源码事实：仓库没有同步脚本或测试；`PROMPT.md` 的作者在多数文件里把完整源码放在最后一节，并写明“当任何地方不清楚时，文件说了算”。这意味着**参考源码是权威**，规格是重建用的说明。实测 45 份逐字内嵌、2 份近似、25 份代码块有差异、4 份没有代码块、1 个目录无源码；因此不能假设所有规格都与代码同步，使用前应做一次比对。

```python
# 简化示意：核对 PROMPT.md 是否逐字内嵌了参考源码
import re, pathlib
for d in sorted(pathlib.Path("components").iterdir()):
    code = next(iter(d.glob("*.tsx")), None) or next(iter(d.glob("*.html")), None)
    if not code:
        continue
    prompt = (d / "PROMPT.md").read_text()
    blocks = re.findall(r"```(?:tsx|ts|javascript|jsx|js|html|css)\n(.*?)```", prompt, re.S)
    src = code.read_text().strip()
    if not any(b.strip() == src for b in blocks):
        print("DRIFT", d.name)  # 45/76 逐字一致，其余需人工核对
```

- **为什么要保留两份**：源码给直接复制的开发者；规格给没有同栈代码、需要用 AI 重建的开发者；两者服务不同入口。
- **代价**：规格与源码是双份维护，组件改动后容易忘记更新 `PROMPT.md`；仓库当前没有 CI 检查。
- **更简单的替代**：只保留源码与 README，不承诺跨栈重建；或者在构建时从源码生成规格，而不是手写。
- **设计推断**：这种分发方式把“组件库”变成“可被 Agent 读取的代码资产”，但仓库没有把同步做成可验证的契约；这是材料中能看到的最大维护缺口。

### 机制：React 壳与命令式引擎的职责分离

这个机制要回答：为什么 React 组件里还要写一个命令式引擎，二者如何交换数据。下图画出两条路径：配置从宿主 props 进入 `live.current`，事件从 React 进入引擎命令，引擎把结果写到渲染后端，再通过回调通知宿主更新 props。

```mermaid
flowchart TD
  accTitle: React 壳与命令式引擎之间的数据路径
  A([宿主 props]):::entry --> B[最新 props]:::core
  B --> C[引擎每帧读取]:::core
  C --> D[(内部可变状态)]:::store
  E([React 事件]):::entry --> F[引擎命令方法]:::core
  F --> D
  D --> G[渲染后端]:::store
  D --> H([引擎回调]):::warn
  H --> A
```

AgentBudget 用 `mount(R, live)` 创建闭包，React 只保留 `eng` ref；`live.current = props` 每次渲染更新，引擎在帧内通过 `P()` 读取最新值。`sync()`、`running()`、`show()` 是三个命令入口：`sync()` 在非演示、非拖拽时同步 `limit` 并重新缩放；`running()` 只在非演示时接受外部运行状态；`show()` 在外部 `open` 变化时切换卡片，并临时把 `user` 置为 false，避免触发 `onOpenChange` 回声。

```ts
// 节选：AgentBudget.tsx 的 React 壳与引擎同步
useEffect(() => {
  const R = root.current!;
  const e = (eng.current = mount(R, live)); // live.current 始终是最新 props
  return () => { eng.current = null; e.destroy(); }; // 卸载时取消 RAF、断开观察器
}, [backdrop, pill, autoplay, !models]);

useEffect(() => { if (!first.current) eng.current?.sync(); }, [limit, models, done, props.minutes, props.estimate, props.max]);
useEffect(() => { if (!first.current && running != null) eng.current?.running(running); }, [running]);
useEffect(() => { if (!first.current && open != null) eng.current?.show(open); }, [open]);

// 引擎侧：拖拽中或演示中不接受外部限额，避免抢写
sync: () => { if (ghost) return; const l = P().limit; if (l != null && l !== lim && !drag) { lim = l; hit = false; } scale(); wake(); },
running: (v) => { if (!ghost && v !== run) { run = v; if (v) ended = false; ripple($("hold"), v ? 0 : 1); wake(); } },
```

- **类型保证的部分**：`AgentBudgetProps` 约束输入形状与回调签名；React 的 `ref` 约束句柄非空检查；但“引擎内部状态是否与 props 一致”只能靠运行时同步。
- **竞态边界**：拖拽中外部 `limit` 变化会被 `sync()` 忽略，松手后以本地值为准；这是有意的优先级选择，避免外部回写打断手势。
- **回声边界**：`show()` 在外部控制时把 `user` 置 false，防止 `onOpenChange` 被再次调用；代价是外部控制与用户操作共享同一个 `show()`，阅读时需要留意 `user` 的保存与恢复。
- **清理边界**：`destroy()` 是唯一清理入口；`mount` 依赖变化时会先执行旧清理，再创建新引擎，避免旧观察器与新实例并存。

### 机制：演示自动播放与真实回调的隔离

这个机制要回答：组件如何在不调用宿主回调的前提下自动演示完整流程，并在用户第一次真实操作时把控制权交还。下图是 AgentBudget 的状态：无 `models` 且开启 `autoplay` 时进入演示；首次可信输入后进入已接管；停止输入一段时间后回到演示；卸载进入已销毁。

```mermaid
stateDiagram-v2
  accTitle: 演示自动播放与用户接管的状态
  [*] --> 演示中: 无真实数据且自动播放
  演示中 --> 演示中: 自动巡演
  演示中 --> 已接管: 首次真实输入
  已接管 --> 空闲: 输入停止
  空闲 --> 演示中: 静默超时
  演示中 --> 已销毁: 卸载
  已接管 --> 已销毁: 卸载
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
|---|---|---|---|
| 演示中 | 无 `models`、`autoplay` 为真、未减少动态 | `ghost=true`、`user=false`；自动巡演不调用宿主回调 | 真实输入接管、卸载 |
| 已接管 | 首次 `pointerdown`、`keydown` 或有效 `pointermove` | `ghost=false`；后续操作会调用宿主回调 | 继续操作、空闲超时、卸载 |
| 空闲 | 已接管后停止输入 | 启动 `idleDelay` 计时器；若仍聚焦或拖拽则重新计时 | 静默超时回演示、卸载 |
| 已销毁 | 卸载 | 清除 idle 计时器；`turn++` 让旧巡演失效 | 无 |

AgentBudget 用 `user` 与 `ghost` 两个布尔值隔离回调：`show()`、`add()`、`stop()`、`hold()` 只在 `user` 为真时调用宿主回调；`loop()` 中的 `onLimitReached` 额外排除 `ghost`，但真实任务即使 `user=false` 也会通知。

`tour()` 以 `user=false; ghost=true` 启动，`stir()` 在任何真实输入时先 `halt()` 停止巡演，再在静默 `idleDelay` 后重新开始。

```ts
// 节选：AgentBudget.tsx 的用户/演示隔离
function show(v: boolean) { /* ... */ if (user) P().onOpenChange?.(v); wake(); }
function add() { /* ... */ if (user) { P().onAdd?.(a); P().onLimitChange?.(lim); } wake(); }
function stop() { /* ... */ if (user) P().onStop?.(); wake(); }
async function tour() {
  const me = ++turn; user = false; ghost = true; // 演示：所有回调被 user 挡住
  const ok = () => me === turn && !dead;
  // ... 自动 show/hold/slide/add/light，最后 tour() 循环
}
function stir() { halt(); clearTimeout(idle); if (demo()) idle = setTimeout(() => { /* ... */ tour(); }, P().idleDelay ?? 3000); }
```

- **可信输入**：AgentFleet 更进一步，`touch` 用 `e.isTrusted` 过滤脚本合成事件，避免演示自己的 `el.click()` 触发接管；AgentBudget 的 `passing` 只对真实 `pointermove` 的位移或非 `pointermove` 事件调用 `stir`。
- **两套计时**：AgentBudget 的 `idleDelay` 默认 3000ms；AgentFleet 的 `autoplayIdle` 默认 6000ms；两者都只在 `autoplay` 为真时恢复演示。
- **真实任务例外**：AgentBudget 在真实任务模式下，即使没有人操作，达到限额也会通知 `onLimitReached`；演示任务只有在用户接管后才通知。这是由 `!ghost && (user || !demoJob())` 决定的。

::warning[演示自动播放期间不得调用任何宿主回调]

### 机制：受控与非受控双模式

这个机制要回答：同一个组件如何同时支持“自己转”和“听宿主的”。下图把状态所有权分开：传入受控状态时，宿主持有状态、组件只发通知、宿主回传新状态；不传受控状态时，组件内部推进并直接渲染。

```mermaid
flowchart TD
  accTitle: 受控与非受控模式的状态归属
  A([组件挂载]):::entry --> B{传入受控状态}:::core
  B -->|是| C[宿主持有状态]:::core
  B -->|否| D[组件内部推进]:::core
  C --> E[组件只发通知]:::warn
  E --> F[宿主回传新状态]:::core
  F --> C
  D --> G[内部计时器与动画]:::core
  G --> H[状态变更即渲染]:::ok
```

三个组件的受控入口分别是：AgentBudget 的 `models`/`limit`/`running`/`done`（不传 `models` 即演示）、ThinkingBot 的 `state`（不传即自走）、AgentFleet 的 `simulate={false}` + `agents`（默认 `simulate=true` 即内部模拟）。共同约束是：受控时组件只调用回调，不内部推进；宿主回传后，组件通过 `sync/apply/go` 合并或跟随。

```ts
// 节选：两个组件的受控分支
// ThinkingBot.tsx：只有非受控时才自走；受控时等待 state
if (L.state === undefined && !L.paused && L.steps.length > 1) { /* 按 stepDuration 推进 */ } else stepAt = 0;
useEffect(() => { if (state !== undefined && engine.current) engine.current.go(state, true); }, [state]);

// AgentFleet.tsx：受控模式只上报，不内部推进
function answer(a, ok) {
  cb("onApprove", snap1(a), ok);
  if (!o.simulate) return;
  // ... 模拟模式才内部 work/done
}
```

- **受控的契约**：宿主必须回传状态；AgentFleet 只合并 `st/spent/t/why`，不合并元数据；ThinkingBot 只跟随 `state`，不跟随 `states` 文案变化。
- **非受控的代价**：内部计时器与动画由组件自己管理，宿主只能通过回调观察，不能精确控制每一步的时序。
- **设计推断**：这种双模式让组件既能作为演示组件独立运行，又能作为受控视图嵌入真实应用；代价是接口语义随模式变化，文档必须明确每种模式下的回调时机。仓库通过 `PROMPT.md` 的“In a real product”“Read this first”等段落承担了部分说明，但没有类型层面的模式区分。

::principle[状态归宿主，组件只发事件]

## 实践建议与设计启示

要把这三个组件迁移到自己的项目，最值得保留的不是具体动画，而是三层边界：组件文件夹的契约、React 壳与命令式引擎的分工、宿主与服务端的执行责任。下面的接入图、部署图、选型图与排障图分别回答“怎么接”“边界在哪”“什么时候用”“出问题先查什么”。

### 接入图与最小代码

接入只涉及三个文件与宿主回调；不需要安装设计系统，也不需要构建配置。三个组件都只从 `react` 导入，字体通过 Google Fonts 加载，演示背景通过 `backdrop={false}` 关闭。

```mermaid
flowchart TD
  accTitle: 最小接入需要哪些文件与步骤
  A([现有 React 应用]):::entry --> B[复制三个 tsx 文件]:::core
  B --> C[安装顶部导入依赖]:::core
  C --> D[关闭演示背景]:::core
  D --> E[传入真实数据与回调]:::core
  E --> F[宿主接管停止逻辑]:::warn
  F --> G[(服务端保存限额)]:::store
```

接入顺序建议是：先复制文件并关闭演示，跑通静态展示；再传入真实数据与回调；最后把停止与限额落到服务端。不要先接回调再关演示，否则自动巡演可能在联调时触发真实操作。下面的命令只复制三个文件，实际使用时按项目目录调整目标路径。

```bash
# 简化示意：只复制三个单文件组件，路径来自仓库 components/
mkdir -p src/components/cue
cp components/agent-budget/AgentBudget.tsx src/components/cue/
cp components/thinking-bot/ThinkingBot.tsx src/components/cue/
cp components/agentfleet-branch-tree/AgentFleet.tsx src/components/cue/
# 这三个组件只依赖 react；若使用 3D 组件，再安装 three
```

```tsx
// 简化示意：宿主持有真实任务状态，三个组件只做视图与事件源
const [step, setStep] = useState(0);
const [agents, setAgents] = useState(initialAgents); // 每个 agent 含 id/st/spent/t/why
const [paused, setPaused] = useState(false);

<AgentBudget
  backdrop={false} autoplay={false} pill={false}
  models={providerCosts} limit={20} estimate={20} minutes={minutes}
  running={!paused} done={done}
  onLimitReached={() => { setPaused(true); pauseFleetOnServer(); }}
  onLimitChange={(limit) => saveLimit(limit)} // 服务端也要校验
  onAdd={(amount) => { setPaused(false); resumeFleetOnServer(amount); }}
/>
<ThinkingBot backdrop={false} state={step} states={steps} onStepChange={(i) => logStep(i)} />
<AgentFleet
  backdrop={false} height={640} simulate={false} agents={agents} providers={providers} budget={20} leadBudget={4}
  onRun={() => startFleet()} onStop={() => stopFleet()}
  onApprove={(agent, ok) => approveOnServer(agent.id, ok)} // 宿主更新 agents 后由 apply 合并
  onChange={(list) => saveAgents(list)}
/>
```

- **`pill={false}`**：把 AgentBudget 固定成仪表盘瓦片；如果希望保留胶囊，去掉该属性。
- **`autoplay={false}`**：虽然传入 `models` 已关闭演示，显式关闭更安全，避免后续误改数据源。
- **`simulate={false}`**：AgentFleet 只上报，不内部推进；宿主必须回传 `agents`。
- **服务端**：`onLimitReached` 与 `onLimitChange` 都要落到服务端；`PROMPT.md` 明确要求服务端持有同一限额。

::principle[UI 只展示与询问，服务端执行限额]

### 部署边界

仓库只提供浏览器端组件，没有服务端代码。部署时，组件源码与宿主一起打包进浏览器；真实任务状态、预算与审批结果在宿主服务端；字体从 Google Fonts 拉取；Web Audio、指针、观察器都在浏览器进程内。下面的部署图标出构建、浏览器与服务端三个边界。

```mermaid
flowchart TD
  accTitle: 运行边界在构建 浏览器 与服务端之间
  subgraph Build[宿主构建]
    B[打包器与 React]:::core
    C[三个组件文件]:::core
  end
  subgraph Browser[浏览器进程]
    R[React 运行时]:::core
    E[命令式引擎]:::core
    D[(DOM 与 Canvas)]:::store
    W[音频与指针]:::external
    F[Google Fonts]:::external
  end
  subgraph Server[宿主服务端]
    S[(预算与任务状态)]:::store
  end
  B --> R
  C --> R
  R --> E
  E --> D
  E --> W
  R -.-> F
  E -.->|回调| S
```

| 边界 | 所在位置 | 组件 / 宿主责任 | 证据 |
|---|---|---|---|
| 构建时 | 宿主打包器 | 编译组件文件，解析 `react` 与可选 `three/gsap` 导入 | `README.md` 的“Install any package imported at the top” |
| 浏览器渲染 | 浏览器进程 | React 壳、命令式引擎、Canvas/SVG/DOM、Shadow DOM | 三个组件的 `useEffect` 与 `mount()` |
| 浏览器 API | 浏览器进程 | RAF、观察器、指针/键盘、Web Audio | 组件源码 |
| 外部字体 | Google Fonts | `loadFont` 插入 `<link>`，全局去重 | AgentBudget、ThinkingBot 的字体 effect |
| 任务与限额 | 宿主服务端 | 真实任务状态、预算、审批、停止 | `PROMPT.md` 的“your server should hold the same limit” |

- **没有服务端实现**：材料只给出要求，没有给出接口、存储或鉴权；迁移时需要自行设计幂等停止与限额校验。
- **字体是外部依赖**：离线或受限网络下，字体加载失败不会阻止组件运行，但排版可能回退到系统字体；材料未说明字体加载失败的回退细节。
- **没有版本边界**：仓库没有 `package.json` 与版本标签，复制后升级需要手动比对；如果团队需要集中升级，应改为包或私有 registry。

### 选型决策

什么时候直接复制源码，什么时候改用依赖包？下面的决策图给出两条判断：是否需要深度改视觉与行为，以及是否只做展示。需要 3D 或滚动库时，再单独评估 `three`、`gsap` 等依赖。

```mermaid
flowchart TD
  accTitle: 什么时候复制源码 什么时候改用依赖
  A([需要 Cue 组件]):::entry --> B{要改视觉与行为}:::core
  B -->|是| C[复制源码并接管]:::ok
  B -->|否| D{只做展示}:::core
  D -->|是| E[评估现有依赖包]:::warn
  D -->|否| C
  C --> F{需要 3D 库}:::core
  F -->|是| G[安装额外依赖]:::warn
  F -->|否| H[保持 React 单依赖]:::ok
```

仓库的依赖分布支持这个判断：74 个 `.tsx` 中 73 个从 `react` 导入；8 个导入 `three`，2 个导入 `gsap`，1 个导入 `lenis`，1 个导入 `framer-motion`，1 个导入 `react-dom`。这意味着多数组件可以保持 React 单依赖，3D 与滚动组件才需要额外包。复制源码适合需要改视觉、改交互、或需要把组件逻辑迁到其他框架的场景；如果只需要稳定展示且希望集中升级，依赖包或私有 registry 更合适。

| 场景 | 建议 | 代价 |
|---|---|---|
| 需要改动画、布局、回调语义 | 复制源码，保留 `destroy()` 与受控契约 | 需要自己维护与升级 |
| 只需要展示，接受默认行为 | 评估依赖包或封装为内部组件 | 定制空间小，受上游版本影响 |
| 需要 3D / 滚动联动 | 复制对应组件，显式安装 `three` / `gsap` / `lenis` | 包体积与运行时成本增加 |
| 需要集中升级与版本审计 | 私有 registry 或内部包 | 需要构建、测试与发布流程 |

### 排障：没有回调或状态不动

```mermaid
flowchart TD
  accTitle: 回调未触发如何排查
  N0["回调未触发"]
  N1["演示模式"]
  N2["首次越界"]
  N3["回调抛错"]
  N4["服务端执行"]
  N0 -->|"先确认演示模式"| N1
  N1 -->|"再确认首次越界"| N2
  N2 -->|"检查回调是否抛错"| N3
  N3 -->|"最后检查服务端执行"| N4
```

如果接入后 `onLimitReached`、`onApprove` 或 `onStepChange` 没有触发，先确认是不是演示模式，再确认是否首次越界、回调是否抛错，最后检查服务端是否真的执行。下面的决策图按这个顺序排查。

```mermaid
flowchart TD
  accTitle: 接入后没有回调时先查哪里
  A([现象 没有回调]):::entry --> B{是否传入 models}:::core
  B -->|否| C[组件在演示模式]:::warn
  B -->|是| D{是否首次达到上限}:::core
  D -->|是| E[检查上限回调]:::core
  D -->|否| F{回调是否抛错}:::core
  F -->|是| G[异常中断动画帧]:::danger
  F -->|否| H[检查服务端上限]:::warn
```

排查顺序对应源码分支：AgentBudget 没有 `models` 就进入演示任务，`onLimitReached` 只会在用户接管后触发；真实任务下，首次越界只通知一次，`hit` 会在加钱或调高限额后复位；如果回调抛错，动画帧可能中断；如果回调正常但任务没停，检查服务端限额是否真正生效。AgentFleet 的 `onApprove` 只在 `simulate=false` 时由宿主回传状态，`onDone` 只在演示模式触发；ThinkingBot 的 `onStepChange` 在 `state` 未变化时不会重复触发。

```tsx
// 简化示意：先确认走的是真实任务模式，而不是演示模式
<AgentBudget
  backdrop={false}
  autoplay={false}
  models={providerCosts} // 不传 models 会进入内置演示任务
  limit={20}
  onLimitReached={() => stopFleet()}
/>
```

- **先看数据源**：`models` 是否存在；`agents` 是否传入；`state` 是否变化。
- **再看时序**：限额是否首次达到；是否还在拖拽；审批是否在 `simulate=false` 下等待宿主回传。
- **最后看异常**：回调是否抛错；动画是否停止；是否需要下一次交互或重新挂载。

### 排障：样式错乱或服务端渲染报错

样式与渲染问题通常来自两个边界：组件是否在客户端运行，以及宿主全局 CSS 是否影响了内部。AgentBudget、ThinkingBot、AgentFleet 顶部都有 `"use client"`；仓库中 61/74 个 `.tsx` 有该指令。

```mermaid
flowchart TD
  accTitle: 样式或渲染异常先查什么
  A([样式错乱或报错]):::entry --> B{是否服务端渲染}:::core
  B -->|是| C{客户端指令}:::core
  C -->|否| D[改为客户端组件]:::warn
  C -->|是| E[检查全局 CSS 重置]:::core
  B -->|否| E
  E --> F{是否影子 DOM}:::core
  F -->|是| G[检查宿主容器尺寸]:::warn
  F -->|否| H[检查作用域类名]:::warn
```

AgentFleet 用 Shadow DOM，宿主 CSS 命中不到内部，优先检查宿主容器尺寸与 `height`；AgentBudget 用 `.agb` 作用域与 `kit-shield`，如果宿主有更强的 `!important` reset，仍可能覆盖；ThinkingBot 用内联样式与局部 `<style>`，受宿主影响较小。SSR 报错时，先把组件包进客户端组件，再检查是否在模块顶层访问了 `window`、`document` 或 `matchMedia`。组件内部对 `window` 的访问大多在 `useEffect` 或事件中，但 `mount()` 里的 `matchMedia` 是同步执行的，必须确保只在浏览器运行。

```tsx
"use client";
// 简化示意：宿主页面用客户端组件包一层，确保 hooks 与浏览器 API 可用
import AgentBudget from "./cue/AgentBudget";
export function BudgetTile(props: React.ComponentProps<typeof AgentBudget>) {
  return <AgentBudget {...props} backdrop={false} />;
}
```

- **SSR 边界**：组件文件的 `"use client"` 只对自身生效；宿主使用 hooks 的包装组件也需要客户端指令。
- **样式边界**：AgentFleet 的 Shadow DOM 隔离最强；AgentBudget 依赖组件自己的 reset；宿主若使用 `!important` 全局样式，需要显式排查。
- **尺寸边界**：AgentFleet 的 `height` 与容器宽度影响树形/单列布局；AgentBudget 的宽度会受父容器 `clientWidth` 限制。

### 迁移对照表

| 原项目约束 | 可保留原则 | 换到新场景要调整的部分 | 验证方法 |
|---|---|---|---|
| 77 个组件、单文件复制、无 `package.json` | 组件文件夹自包含；依赖在文件顶部显式声明 | 引入私有 registry 或内部包时保留单文件出口与版本号；增加构建与测试 | 删除 `node_modules` 后仅凭文件夹与 README 能编译；对 `PROMPT.md` 做同步校验 |
| 高频 Canvas/SVG 动画、React 18/19 | React 壳 + 命令式引擎 + latest props ref | 换框架时把引擎封装成框架无关的类或函数；用生命周期钩子对接 | StrictMode 双挂载后旧实例回调不触发；卸载后无 RAF 与监听器 |
| 演示自动播放与真实任务共存 | `ghost`/`TOURING` 门 + 首次真实输入接管 + 空闲恢复 | 生产环境关闭 `autoplay`；用 feature flag 控制演示；埋点区分演示与真实 | 演示全程不调用 `onLimitReached`/`onApprove`；真实模式首帧即可回调 |
| 多代理审批、受控状态回传 | `simulate` 开关；回调只上报；`apply` 合并运行字段 | 扩展 `apply` 为完整受控同步，或改为全量替换；明确超时与重试 | 宿主不更新 `agents` 时 UI 保持 `ask`；宿主更新 `name` 时按约定刷新或明确不支持 |
| 宿主样式不可控 | Shadow DOM、作用域 CSS、`kit-shield` | 需要深度主题化时改用 CSS 变量或 `::part`；避免过度隔离 | Tailwind preflight 下布局不变；宿主主题变量能穿透或按文档覆盖 |
| 无服务端代码，预算由宿主执行 | UI 只展示与询问；服务端持有同一限额 | 在服务端加幂等限额校验与审计；UI 只做乐观显示 | 绕过 UI 直接调用任务 API 时仍被限额拒绝 |
| 无测试、无 CI、无版本 | 用边界测试锁住不变量 | 加单元测试（fake timers、mock RAF）与视觉回归；把 PROMPT 同步放进 CI | 旧任务晚到、回调抛错、减少动态等用例通过 |
| `role="slider"`、`aria-live`、`inert` | 保留键盘与屏幕阅读器语义 | 增加焦点陷阱、RTL、高对比度测试 | 键盘可完成拖拽限额与审批；读屏能读到状态变化 |

### 最小落地顺序

```mermaid
flowchart TD
  accTitle: 最小落地顺序
  N0["复制文件并关闭演示"]
  N1["真实数据与回调"]
  N2["限额落到服务端"]
  N3["规格同步校验与边界测试"]
  N4["内部包"]
  N0 -->|"随后接入"| N1
  N1 -->|"再落地"| N2
  N2 -->|"最后补充"| N3
  N3 -->|"集中升级时"| N4
```

先复制文件并关闭演示，再接真实数据与回调，然后把限额落到服务端，最后补规格同步校验与边界测试；需要集中升级时再包成内部包。

## 参考来源

### 相关高星 GitHub 仓库

- [shadcn-ui/ui](https://github.com/shadcn-ui/ui)：同样是“代码归你所有”的复制式组件库，可用于对照 Cue 的单文件分发与 shadcn 的 registry/CLI 分发在升级与主题化上的差异。
- [magicuidesign/magicui](https://github.com/magicuidesign/magicui)：可复制粘贴的动画组件与效果集合，适合对照 Cue 的“单文件 + PROMPT”与 MagicUI 的动画组件组织方式。
- [ibelick/motion-primitives](https://github.com/ibelick/motion-primitives)：可定制的动画 UI 套件，可用于比较 Cue 的“React 单依赖、单文件”与“依赖动效库”的取舍。

### 相关深度文章与官方资料

- [You Might Not Need an Effect](https://react.dev/learn/you-might-not-need-an-effect)：解释 Effect 是同步外部系统的逃生舱，帮助理解 Cue 为什么把高频动画放进命令式引擎而不是 React state。
- [MDN: prefers-reduced-motion](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/prefers-reduced-motion)：说明减少动态偏好的语义与适用场景，对应 Cue 中 `still`/`reduce` 的降级路径。
- [MDN: Using shadow DOM](https://developer.mozilla.org/en-US/docs/Web/API/Web_components/Using_shadow_DOM)：解释 Shadow DOM 对 CSS 与 DOM 的封装边界，对应 AgentFleet 的样式隔离与主题化限制。
- [MDN: ResizeObserver](https://developer.mozilla.org/en-US/docs/Web/API/ResizeObserver)：说明尺寸观察器的回调时机与循环风险，对应 AgentBudget 的 `size()` 与容器测量。
- [WAI-ARIA APG: Slider Pattern](https://www.w3.org/WAI/ARIA/apg/patterns/slider/)：给出滑块的角色、键盘与 `aria-valuetext` 约定，对应 AgentBudget 中 `role="slider"` 与方向键调整限额的实现。
