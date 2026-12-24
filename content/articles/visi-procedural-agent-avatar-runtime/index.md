---
slug: visi-procedural-agent-avatar-runtime
title: visi 源码导读：Agent 连续表情如何从 PAD 状态走到 WebGL 像素
summary: 拆解 visi 的三层结构：可序列化的头像状态、PAD 情绪与角色几何编译、每画布渲染运行时。它用三行宽度表和单三角形解析 SDF 画出全部角色，并把声音、手势与弹簧留在状态之外。
topics:
- agent-ui
tags:
- react
- typescript
- animation
- avatar
- voice-agents
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/joshkim456/visi
  references: []
  generated_at: 2026-12-24T08:56:34.953Z
---

# visi 源码导读：Agent 连续表情如何从 PAD 状态走到 WebGL 像素

## 核心结论

- visi 把“可存档的头像状态”和“只持续一帧或一次动作的运行状态”分开：前者是纯 JSON，后者是每个画布自己的时钟、弹簧和手势队列。
- 情绪不是一组 switch 分支，而是**PAD 情绪空间**中的连续点；十一处命名情绪作为锚点，按距离权重混合成可插值的表情参数。
- 角色也不是模型文件，而是 512 个宽度样本编译出的**宽度表**；一个全屏三角形里的**解析式 SDF**片元着色器完成所有绘制。
- 对 Agent 的适配器只有一个不抛异常的 `express` 工具；调用方仍掌握活动、音频电平和时序。==状态对象可跨越 WebSocket，但声音与手势不会跟着它走==。

## 背景

`visi-react` 是一个给 Agent 用的程序化头像组件。调用方设置“现在是什么情绪、正在做什么、说到哪个重音”，它就在透明 Canvas 上画出一张会眨眼、会跟随、会点头的脸。项目没有角色贴图、没有模型文件，也没有音频播放器。

| 核验项 | 事实 | 证据 |
|---|---|---|
| 发布形态 | `visi-react` 0.3.0，MIT | `package.json` |
| 宿主约束 | React 18 或 19，浏览器 WebGL | `README.md`、`src/react/visi.tsx` |
| 核心依赖 | 核心层不依赖 React 或 DOM | `src/core/*.ts` 文件头与导入 |
| 角色数量 | 7 个命名 figure、8 个头、7 个身体，共 56 对组合 | `src/core/parts/heads.ts`、`figure.ts`、测试 |
| 语义数量 | 11 种 feeling、5 种 activity、15 种 accent | `src/core/feelings.ts`、`activities.ts`、`accents.ts` |
| 明确不做的部分 | 不录音、不播音频、不存数据库、不访问网络 | `README.md`、`src/core/express.ts` |

这组约束决定了架构的优先级：**把可验证的语义放在纯函数里，把依赖浏览器的绘制放在边缘**。因此核心测试可以在 Node 里直接跑 TypeScript 源码，React 只负责生命周期与外部存储订阅。

## 系统全景

语音对话页面里，用户说完一句，应用调用 `visi.listen()` 与 `visi.feel('curious')`；模型发起工具调用后切到 `visi.think()`；另一件工具运行超过 0.6 秒时，头像收成球；语音播放时应用传入 `visi.voice(level)`。

**图 1：应用、共享状态与每画布运行时**

```mermaid
flowchart TD
  accTitle: 应用如何驱动共享状态与画布
  subgraph Page["浏览器页面"]
    subgraph Access["接入边界"]
      App["应用逻辑"]:::entry
      Tool["expressTool"]:::core
    end
    subgraph Domain["领域核心"]
      Store[("VisiStore")]:::store
    end
    subgraph Runtime["渲染运行时"]
      View["Visi 组件"]:::core
      Loop["渲染循环"]:::async
    end
  end
  LLM["语言模型"]:::external
  Audio["音频电平"]:::external
  GL["WebGL 画布"]:::external
  LLM -->|工具调用| App
  App -->|加载工具| Tool
  App -->|活动与情绪| Store
  Tool -->|设置情绪| Store
  Audio -->|voice| Store
  View -->|订阅| Store
  View -->|挂载| Loop
  Loop -->|逐帧读取| Store
  Loop -->|绘制| GL
```

这里有三条不同方向的依赖。应用和模型工具都只向 `VisiStore` 发命令；`Visi` 订阅状态，但不解释情绪；每块画布从商店读取最新快照，再用自己的时钟决定“这一帧画成什么样”。**共享的是输入状态，独立的是表现时间轴**，所以同一个 store 可以给头像、侧边栏小头像或调试视图各挂一块画布。

**图 2：存档状态如何变成一帧像素**

```mermaid
flowchart TD
  accTitle: 存档状态如何变成一帧像素
  subgraph Core["纯数据核心"]
    State[("VisiState")]:::store
    Feel["情绪与活动编译"]:::core
    Cast["角色几何编译"]:::core
    Table[("宽度表")]:::store
  end
  subgraph Browser["浏览器运行时"]
    Loop["每画布循环"]:::async
    Shader[["片元着色器"]]:::core
    Frame(["透明画布"]):::ok
  end
  State --> Feel --> Loop
  State --> Cast --> Table --> Loop
  Loop -->|uniforms| Shader --> Frame
```

从 `VisiState` 到像素没有“构造场景图”这一步。情绪编译成一组标量参数，角色编译成三行宽度样本，二者都变成 uniform 或纹理；运行时只推进弹簧、手势和聚球进度，最后让同一个片元着色器求值。没有网格、蒙皮、材质图或逐角色着色器。

| 子系统 | 主要功能 | 组件与入口 | 调用方 | 依赖 | 输入与输出 | 状态归属 | 源码路径与符号 |
|---|---|---|---|---|---|---|---|
| 接入边界 | React 生命周期与订阅 | `Visi`、`useVisi` | 应用组件 | `VisiStore`、`mount`、React | `VisiStore` 与 props → Canvas 与重渲染 | 无领域状态 | `src/react/visi.tsx` |
| 接入边界 | 模型工具适配 | `expressTool` | 应用或工具执行器 | `VisiStore`、PAD 与手势校验 | PAD、手势 → 结果字符串 | 无状态 | `src/core/express.ts` |
| 领域状态 | 校验、合并、调度 | `createVisi` | 应用、工具、React 间接 | 语义编译、角色编译、手势表 | 命令 → 新 `VisiState` | 唯一写入者 | `src/core/state.ts` |
| 语义编译 | 情绪、活动、颜色 | `sharesAt`、`feelingAt`、`layered` | store、运行时 | PAD 锚点、`Feeling` 表 | PAD 与 activity → `Feeling` | 无状态 | `src/core/pad.ts`、`feelings.ts`、`activities.ts` |
| 角色编译 | 头、身体、眼睛与约束 | `figureFor`、`tableFor` | store 校验、运行时 | 头身数据、约束函数 | 角色选项 → `Figure` 与宽度表 | 无状态 | `src/core/parts/*` |
| 渲染运行时 | 每帧分层与生命周期 | `mount` | React 挂载 | `VisiStore`、角色、手势、`gl.ts` | 状态与 live → RAF 与 uniforms | 每画布独立 | `src/core/render.ts` |
| 渲染运行时 | 注意力与手势 | `think`、`accenting`、`melting` | `mount` 每帧调用 | 气质参数、手势表、时间轴 | 指针或目标 → `Mind` 与偏移 | 每画布独立 | `src/core/attention.ts`、`accents.ts`、`melt.ts` |
| 运行时与 GPU | 头、身体、眼睛、尖刺 | `createProgram` 与片元着色器 | `mount` | uniforms、`uOutline` 纹理 | uniforms 与宽度表 → RGBA 帧 | 无状态 | `src/core/gl.ts`、`src/core/shader/*` |

划分职责的核心依据是“**变化频率与可恢复性**”。如果按传统前端习惯把动画也塞进 React state，每帧弹簧、眨眼、声音都会变成重渲染；如果按传统图形做法把情绪塞进着色器分支，情绪混合与角色自定义又会互相牵制。

| 边界 | 当前分工 | 合并后会出现的具体问题 |
|---|---|---|
| store 与运行时 | 状态可序列化，运行时只读并推进本地时钟 | 必须把所有弹簧、眨眼相位、每画布手势写进 JSON，多视图无法各自拥有时间轴 |
| 情绪与角色 | 情绪给语义参数，角色给基础几何 | 一个头型要重写十一套表情；自定义头无法复用同一套情绪混合 |
| React 与核心 | 核心纯函数，React 只订阅与挂载 | 核心测试必须带 DOM，SSR 需要额外分支，非 React 宿主无法复用 |
| CPU 与 GPU | 角色编译一次，之后只更新 uniform 与一张纹理 | 每个角色或每帧重建着色器失去“所有角色共用一个程序”的简单性 |
| 工具与 store | 工具做不可信输入归一化，store 守住领域不变量 | 模型传入缺失字段或非法手势时绕过校验，错误直接变成运行时异常 |

:::principle[状态快照负责“是什么”，每画布运行时负责“正在怎么动”，着色器只负责“这一像素是什么颜色”]

## 核心组件逐一拆解

下面按接入、领域、渲染三条子系统拆解。每条先说明职责边界，再看一个典型输入如何改变数据，以及失败由谁接手。

### 子系统 A：接入边界

接入层只做两件事：把浏览器生命周期接起来，以及把不可信的模型输入翻译成合法命令。它不保存表情语义，也不参与逐帧计算。

#### 组件：`Visi` 与 `useVisi`

读图目标是看清“React 重渲染”和“画布逐帧绘制”为什么不是同一条线。

```mermaid
flowchart TD
  accTitle: Visi 如何把外部状态接到画布
  App["应用组件"]:::entry -->|传入 store| View["Visi"]:::core
  View -->|订阅| Store[("VisiStore")]:::store
  View -->|挂载| Mount["mount 实例"]:::async
  Mount -->|RAF| Canvas["WebGL 画布"]:::external
  View -->|卸载清理| Mount
```

`Visi` 对 store 的订阅只为屏幕阅读器标签取数，另用 `useSyncExternalStore` 监听系统减弱动态偏好；`useVisi` 才把整个状态交给业务组件按需重渲染。画布由 `useEffect` 挂载一次，之后 `mount` 自己跑 `requestAnimationFrame`，每帧直接读 `visi.state`。**这会刻意绕过 React 的更新路径**，因为它需要 60 帧级的平滑，而业务界面只在语义变化时更新。

挂载失败由组件吞掉并打印到控制台：没有 WebGL 或着色器出错时，Canvas 保持透明。视图选项通过 `live` 传给运行时，换目标或取景不会重建上下文；卸载时 `destroy()` 取消 RAF、解绑事件并退出手势通知集合。

`src/react/visi.tsx` 中的 `Visi`（节选，注释为讲解补充）：

```tsx
useEffect(() => {
  const canvas = canvasRef.current
  if (!canvas) return
  try {
    // 每个画布只挂载一次；之后的 props 变化走 update，不重建 WebGL 上下文
    mounted.current = mount(canvas, visi, live.current)
  } catch (error) {
    // 没有 WebGL 或着色器失败：让画布保持透明，组件树继续工作
    console.error(error)
    return
  }
  return () => {
    // 取消 RAF、移除指针监听，并退出 store 的手势通知集合
    mounted.current?.destroy()
    mounted.current = null
  }
}, [visi])
```

| 用法 | 触发与调用入口 | 输入与可观察结果 |
|---|---|---|
| 首次挂载 | `<Visi visi={...} />` 挂载到 DOM | `visi` 与 props 进入 `mount`，创建 RAF 并开始绘制 |
| 订阅状态 | 业务组件调用 `useVisi(visi)` | 新 `VisiState` 快照触发该组件重渲染 |
| 更新选项 | `target`、`framing` 或 `still` 变化 | `live` 更新后传给 `Mounted.update`，不重建 WebGL 上下文 |
| 卸载或失败 | 组件卸载；或 `mount` 抛错 | 正常卸载调用 `destroy`；失败时 `console.error` 且画布保持透明 |

#### 设计与实践

- 核心设计与不变量：订阅与绘制两条生命周期；同一个 `visi` 只有一个挂载实例，选项变化只走 `update`。
- 可迁移实践与代价：适合“低频业务状态 + 高频画布”；代价是自行管理订阅与清理，比把动画放进 `useEffect` 更重。
- 更简单替代：静态 SVG 或每帧 `setState`，但失去平滑度。
- 契约与验证：`mount` 返回幂等 `destroy()`；卸载后不再有 RAF，选项变化期间 `getContext` 只调用一次。

#### 组件：`expressTool`

读图目标是看清模型输入在什么位置被归一化，以及为什么“手势失败”不会撤销已经显示的情绪。

```mermaid
flowchart TD
  accTitle: expressTool 如何把模型输入变成表情
  A([模型工具调用]):::entry --> B{解析 JSON}:::core
  B -->|失败| X[返回说明文本]:::danger
  B -->|成功| C{校验 PAD}:::core
  C -->|缺失| X
  C -->|有效| D[截断并写入]:::core
  D --> E{允许手势}:::core
  E -->|否| F[仅保留表情]:::warn
  E -->|是| G[手势入队]:::ok
```

`run(input)` 接受对象或 JSON 字符串，先把数字、字符串数字和越界值归一化，再调用 `visi.feel`。三个轴缺失或不是有限数字时，它返回一句“没有显示情绪”的说明，不改变状态。情绪设置完成之后，才独立检查手势：未知手势、球形态、活动不允许都会返回原因，但不会回滚表情。

这种**部分成功**语义适合模型工具：PAD 正确而手势错误时，只少一个动作，不会让整张脸不更新。工具不决定活动，活动仍由应用按对话阶段设置；`run` 的外层捕获把 store 异常也转成字符串。

`src/core/express.ts` 中的 `expressTool.run`（节选，注释已翻译）：

```ts
let sent: unknown = input
if (typeof sent === 'string') {
  try {
    sent = JSON.parse(sent)
  } catch {
    sent = null // 模型可能发来非 JSON 文本，按缺失字段处理
  }
}
const fields = sent && typeof sent === 'object' ? (sent as Record<string, unknown>) : {}
// 数字字符串也接受；缺失或非有限值直接返回说明文本，不触发状态写入
const given = AXIS_NAMES.map((axis) => (
  typeof fields[axis] === 'string' && fields[axis].trim() !== ''
    ? Number(fields[axis])
    : fields[axis]
))
if (!given.every((value): value is number => typeof value === 'number' && Number.isFinite(value))) {
  return `No feeling was shown. ${needed}`
}
```

| 用法 | 触发与调用入口 | 输入与可观察结果 |
|---|---|---|
| 只显示情绪 | 模型调用 `run({ pleasure, arousal, dominance })` | PAD 被截断到 -1 至 1，写入 `feeling`，返回“Showing …”文本 |
| 情绪加手势 | 同上并带 `gesture` | 先提交情绪，再尝试 `visi.accent`；返回包含是否做成手势 |
| 仅非法输入 | `run` 收到缺字段、非数字或非 JSON 字符串 | 不写状态，返回“No feeling was shown.”及缺失说明 |

#### 设计与实践

- 核心设计与不变量：不可信输入先压成有限值，副作用只执行一步；`run` 永不抛出且返回字符串。
- 可迁移实践与代价：适合任何 LLM 工具适配层；错误信息要写成自然语言，程序化重试只能解析文本。
- 更简单替代：由工具执行器统一捕获异常，但会把坏数据带进核心。
- 契约与验证：缺字段、非 JSON 不写状态；非法手势保留情绪并说明原因。

#### 子系统小结：接入边界

#### 设计与实践

- 核心设计与不变量：`Visi` 接生命周期，`expressTool` 把模型输入压成合法命令；==store 收到的永远是合法值==。
- 可迁移实践与代价：适配器放在不变量入口之前；每个入口都要维护归一化与说明文本。
- 更简单替代：只做类型断言，但坏数据会进入核心。
- 契约与验证：未知字段拒绝、非法值有原因、可选能力失败不撤销主操作；先设情绪再传非法手势，断言情绪已变。

### 子系统 B：状态与语义编译

领域层回答两个问题：当前状态是什么，以及这些语义该编译成什么数值。它完全在内存里运行，不依赖 Canvas，也不读取浏览器全局对象。

#### 组件：`createVisi` 状态仓库

读图目标是看清一次调用如何分叉成“立即提交的状态”和“稍后触发的计时器”。

```mermaid
flowchart TD
  accTitle: 状态写入与短暂调度如何分离
  A([应用调用]):::entry --> B{校验参数}:::core
  B -->|非法| X[抛错并保持原样]:::danger
  B -->|合法| C[生成新状态]:::core
  C --> D[通知订阅者]:::core
  C --> E{是否需要计时}:::warn
  E -->|hold| F[预约表情归零]:::async
  E -->|work| G[预约聚球]:::async
```

所有改变 `VisiState` 的方法最终都走内部的 `change`：先把状态拼成一个新对象，再同步调用监听器。`state` 的 getter 永远返回当前快照，React 的 `useSyncExternalStore` 依赖这个“未变则同一引用、变了则新对象”的契约。`hold` 的截止时间放在 `feeling.until` 里，以便 JSON 恢复；真正的 `setTimeout` 句柄不放在状态里。

**写入权只属于 store**。`feel` 负责清除旧的 `returning` 定时器，`act` 负责清除 `gathering` 定时器；同一活动重复调用会被直接丢弃，这样音频流每收到一个词调用 `speak()` 也不会重置聚球等待。`voice` 和 `accent` 不进入 `VisiState`，因为前者每秒变多次，后者只影响某一块画布的队列。

`src/core/state.ts` 中的 `change` 与 `playing`（节选，注释已翻译）：

```ts
const change = (next: Partial<VisiState>, over = EASED.over, settleMotion = false) => {
  // 活动真正变化时，通知每个画布丢弃上一轮尚未播放的手势
  if (next.activity !== undefined && next.activity !== state.activity) {
    live.voice = null
    live.turn++
  }
  // 只有情绪或静止情绪变化才改写本次缓动参数；随后同步发布新快照
  if (next.feeling !== undefined || (next.restingMood !== undefined && state.feeling === null)) {
    live.over = over
    live.settleAt = settleMotion && next.feeling ? Date.now() + over * 1000 : null
  }
  state = { ...state, ...next }
  for (const listener of listeners) listener()
}
const playing = (feeling: FeelingName | Pad | null, until: number | null): Partial<VisiState> => {
  if (returning) clearTimeout(returning)
  returning = null
  if (feeling === null) return { feeling: null }
  if (until !== null) {
    returning = setTimeout(() => {
      returning = null
      change({ feeling: null }) // 到点只清空当前情绪，静止情绪仍是底
    }, Math.max(0, until - Date.now()))
  }
  return { feeling: { ...padFor(feeling), until } }
}
```

| 用法 | 触发与调用入口 | 输入与可观察结果 |
|---|---|---|
| 立即换情绪 | `feel(name, { over })` | 新 `feeling` 快照立即发布；`over` 决定 0.2 至 2 秒的缓动 |
| 限时情绪 | `feel(name, { hold })` | `feeling.until` 写入时间戳，到期回调清空当前情绪 |
| 批量加载 | `load(name)`、`load(preset)` 或 `load(VisiState)` | 先完整校验与合并，再只发布一次新快照 |
| 高频声音 | `voice(level)` | 只写 `live.voice`，不发布快照、不触发 React 重渲染 |

#### 设计与实践

- 核心设计与不变量：公开命令先校验，内部 `change` 单点发布；每次变化一个快照、一次通知，旧计时器先清，防旧 `hold` 清掉新情绪。
- 可迁移实践与代价：适合需要超时恢复的可序列化 UI 状态；代价是每个计时器都要手动清理。
- 更简单替代：在 `useEffect` 里处理 `hold`，但多视图会各自计时。
- 契约与验证：提交前校验、提交后一次通知、重设计时前先清旧计时；连续两次 `feel` 时旧 `hold` 不清空新情绪。

#### 组件：PAD 情绪编译

读图目标是看清一个连续点怎样变成十一组参数的混合，而不是落到某个离散分支。

```mermaid
flowchart TD
  accTitle: 一个 PAD 点如何变成表情参数
  A([PAD 点]):::entry --> B[计算十一个距离]:::core
  B --> C[按四次幂归一权重]:::core
  C --> D[混合数值参数]:::core
  D --> E[叠加活动层]:::core
  E --> F[按表现力收束]:::core
  F --> G[/着色器参数/]:::core
```

`sharesAt` 先检查输入是否正好落在某个命名锚点上：如果是，该锚点权重为 1；否则用距离四次方的倒数归一化。选择四次幂让锚点附近保持“纯”，离开后才逐渐混入邻居。`feelingAt` 对数值字段和颜色数组按权重求和；但 `sproutCount`、`sproutSpread` 这类“结构种类”字段不能插值，于是整体取自当前吐芽份额最大的那个情绪。

活动层是独立的加法与乘法叠加：`listening` 让头更前、眼睛更大、色相转 40 度并减慢流色；`thinking` 把视线推到一侧、加快流色并把色相反向转 40 度；`speaking` 只微调。`curious + listening` 与 `curious + thinking` 因此是同一情绪的两个姿态。

`src/core/pad.ts` 中的 `sharesAt`（节选，注释已翻译）：

```ts
export function sharesAt(at: Pad): Record<FeelingName, number> {
  const shares = {} as Record<FeelingName, number>
  // 正落在命名点上就直接 one-hot，避免浮点误差让相邻锚点渗出
  const on = FEELING_NAMES.find((name) => distance(at, PAD_POINTS[name]) < ON_POINT)
  let total = 0
  for (const name of FEELING_NAMES) {
    shares[name] = on ? (name === on ? 1 : 0) : 1 / Math.pow(distance(at, PAD_POINTS[name]), POWER)
    total += shares[name]
  }
  for (const name of FEELING_NAMES) shares[name] /= total
  return shares
}
```

| 用法 | 触发与调用入口 | 输入与可观察结果 |
|---|---|---|
| 命名情绪 | 传入 `calm` 等锚点 | `sharesAt` 给出 one-hot 权重，参数直接取该情绪 |
| 锚点之间 | 传入任意 -1 至 1 的 PAD 点 | 数值与颜色按距离四次方权重混合，结构字段取吐芽份额最大者 |
| 叠加活动 | 运行时调用 `layered(base, activity, feel)` | 在混合结果上做加法与乘法，不改写原始情绪表 |
| 收束表现力 | 运行时调用 `restrain(feel, neutral, strength)` | 只压低脸部、头肩与吐芽的偏移，不改变颜色与发光 |

#### 设计与实践

- 核心设计与不变量：连续数值混合，离散结构取主型；权重始终归一，命名点不被邻居稀释，防锚点抖动与结构被平均。
- 可迁移实践与代价：适合连续输入驱动多通道表现；代价是吐芽类型切换可能小跳，需要弹簧或淡入掩盖。
- 更简单替代：最近邻情绪，但失去“介于好奇与惊讶之间”的表达。
- 契约与验证：数值线性混合、结构整体选主、活动层不写回；取两个锚点的中点，权重和为 1，吐芽只来自一方。

#### 组件：角色与几何编译

读图目标是看清一个角色选项如何变成着色器能直接读取的数表，而不需要每换一次头型就重编译程序。

```mermaid
flowchart TD
  accTitle: 角色选项如何编译成 SDF 宽度表
  A([角色选项]):::entry --> B[castFor 校验]:::core
  B --> C[读取头与身体]:::core
  C --> D[求解几何约束]:::core
  D --> E[512 个宽度样本]:::core
  E --> F[编码三行纹理]:::store
  F --> G[写入 uOutline]:::external
```

每个头由几条宽度曲线生成 512 个半宽样本；`full` 是同一头型“下颌最饱满”的版本，用来给惊讶、愤怒等情绪做下巴形变。身体也有 512 个半宽样本，但只占表的一行。`figureFor` 在产出 `Figure` 前还要通过脖子、身体顶部与眼睛的几何约束，具体不等式见「用几何不等式决定头身兼容性」。

这张**宽度表**只有三行：头、头的饱满下颌、身体。每行用 16 位存储归一化值，头行存的是宽度的平方，因此靠近头顶和下巴时可以直接线性插值而不出现尖角。着色器只接收一张 `uOutline` 纹理和若干范围 uniform，所有角色共用同一个程序；换头或换身体只是换数值，然后在 0.5 秒内逐样本混合。

`src/core/parts/figure.ts` 中的 `tableFor`（节选，注释已翻译）：

```ts
export function tableFor(figure: Figure, bytes = new Uint8Array(SAMPLES * 3 * 4)): Table {
  let headRange = 1e-6
  let bodyRange = 1e-6
  // 先求每行的最大值，再用同一个尺度归一化，保证解码端只需乘回范围
  for (let i = 0; i < SAMPLES; i++) {
    headRange = Math.max(headRange, figure.head[i] * figure.head[i], figure.full[i] * figure.full[i])
    bodyRange = Math.max(bodyRange, figure.body[i])
  }
  const rows = [
    { values: figure.head, range: headRange, power: 2 },
    { values: figure.full, range: headRange, power: 2 },
    { values: figure.body, range: bodyRange, power: 1 },
  ]
  rows.forEach(({ values, range, power }, row) => {
    for (let i = 0; i < SAMPLES; i++) {
      const packed = Math.round(Math.min(Math.max(values[i] ** power / range, 0), 1) * 65535)
      const at = (row * SAMPLES + i) * 4
      bytes[at] = packed >> 8 // 高 8 位进红通道
      bytes[at + 1] = packed & 255 // 低 8 位进绿通道
      bytes[at + 3] = 255
    }
  })
  return { width: SAMPLES, height: 3, bytes, headRange, bodyRange }
}
```

| 用法 | 触发与调用入口 | 输入与可观察结果 |
|---|---|---|
| 命名角色 | `createVisi({ figure: "visitor" })` | 查 `FIGURES` 得到头、身体、下沉量，编译出合法 `Figure` |
| 自定义头 | `head: { from, width, height, roundness }` | `headFor` 重算 512 个宽度样本，再按同一流程约束 |
| 自定义眼睛 | `eyes: { size, spacing, colour }` | `fittedEyes` 收进脸面，同时计算发光强度 |
| 角色缓动 | 运行时检测到 cast 变化 | 生成新 `Figure` 与宽度表，在 `MORPH_TIME` 内逐样本混合 |

#### 设计与实践

- 核心设计与不变量：角色是数据，渲染器是解释器；一份数表只描述一个合法组合，脖子和眼睛不越界。
- 可迁移实践与代价：适合低维参数生成几何；代价是表现力受参数模型限制，无法表达任意拓扑。
- 更简单替代：每个角色做独立网格，但存储、切换与加载状态更重。
- 契约与验证：选择与约束分开，约束编译期一次算完；遍历头身组合，脖子不超转动空间，眼睛保留 0.008 单位边距。

#### 子系统小结：状态与语义编译

#### 设计与实践

- 核心设计与不变量：store 唯一写入，PAD 与角色编译无状态；==同一 JSON 状态总能编译出同一套参数==。
- 可迁移实践与代价：适合存档、回放或多端一致；代价是派生结果每次重算，极大规模下需要缓存。
- 更简单替代：把派生值也存进状态，但状态膨胀且要处理缓存失效。
- 契约与验证：状态只含输入、派生只依赖状态、编译无副作用；自定义角色序列化后 `load` 回来，参数逐项一致。

### 子系统 C：渲染运行时与 GPU

运行时是唯一知道“现在这一帧”的地方：它把共享快照与每块画布的弹簧、手势、声音叠在一起，然后把结果交给着色器。它不修改 `VisiState`。

#### 组件：每画布渲染循环 `mount`

读图目标是看清一帧内部的计算顺序，以及为什么状态变化不需要直接驱动绘制。

```mermaid
flowchart TD
  accTitle: 一帧内各层如何叠加
  A[("state 与 live")]:::store --> B[同步手势]:::core
  B --> C[推进注意力]:::core
  C --> D[缓动情绪]:::core
  D --> E[叠加手势]:::core
  E --> F[推进聚球]:::async
  F --> G[写入 uniforms]:::core
  G --> H[/绘制一帧/]:::entry
```

`mount` 每帧先读 `visi.state`，再同步共享的手势队列，然后按固定顺序推进：注意力、情绪缓动、活动层、手势与声音、聚球与吐芽。它把结果写入向量 uniform，最后只调用一次 `drawArrays`。`dt` 被限制在 0.1 秒，防止标签页切回时一次跳过所有缓动；`still` 模式则跳过弹簧，直接把状态落到目标值。

每块画布有自己的 `Mind`、手势队列、聚球状态与颜色位移；它们含积分器和时钟，不能共享。store 通过 `live.asked` 回调把请求推给画布，但不持有画布；活动变化时 `live.turn` 递增，画布下一帧清空待播队列。

`src/core/render.ts` 中的 `step` 与 `whole` 判断（节选，注释为讲解补充）：

```ts
const step = (dt: number) => {
  const state = visi.state
  const still = live.still ?? false
  const speaking = state.activity === 'speaking'
  // form 为 ball 或正在融形时，不接收新的手势；等回到完整人形再恢复
  const whole = state.form === 'figure' && melt.amount < 0.02
  if (still) {
    restAccents(accents)
    waiting.length = 0
  } else if (!whole) {
    calmAccents(accents)
    waiting.length = 0
  }
  // 每帧顺序：注意力、情绪、活动层、手势与声音、聚球与吐芽，最后写 uniforms
}
```

| 用法 | 触发与调用入口 | 输入与可观察结果 |
|---|---|---|
| 正常播放 | 首次 `mount` 后每帧回调 | 读取快照，推进弹簧与聚球，写入 uniforms，再 `drawArrays` |
| 静态渲染 | `still: true` 或系统减弱动态 | 跳过弹簧，把状态直接落到目标值后绘制 |
| 更新视图 | React props 变化调用 `update` | 替换目标、取景与参数，不重建程序与上下文 |
| 销毁 | 组件卸载调用 `destroy` | 取消 RAF，移除指针事件与手势通知回调 |

#### 设计与实践

- 核心设计与不变量：每视图一个时间轴，共享输入快照；store 不存积分器，画布不写状态。
- 可迁移实践与代价：适合多实例可视化；代价是每个实例一份 RAF 与 GPU 上下文，实例多了会争用主线程。
- 更简单替代：只允许单实例或共用全局时间轴，但失去每视图独立构图。
- 契约与验证：每帧只读快照、销毁释放 RAF、活动变化取消待播队列；两画布共享 store 时旧手势不出现。

#### 组件：注意力与手势调度

读图目标是看清“眼睛先到、头与身体后到”的层级，以及指针与显式目标如何竞争注意力。

```mermaid
flowchart TD
  accTitle: 指针或元素如何吸引注意力
  A([指针或目标]):::entry --> B[换算到头部坐标]:::core
  B --> C[兴趣随速度上升]:::core
  C --> D[焦点追随并前瞻]:::core
  D --> E[眼睛先追焦点]:::core
  E --> F[头与身体延迟跟随]:::core
  F --> G[/视线与姿态/]:::core
```

注意力不是状态机，而是一组连续微分方程。指针移动越快，兴趣上升越快；指针停下，兴趣回落到一个静止值；有显式目标时，目标直接成为注视点，不需要先“被吸引”。`focus` 以取决于兴趣的速率靠近目标，并叠加指针速度的前瞻；头、身体、眼睛分别用不同固有频率和阻尼的弹簧追同一个焦点，所以眼睛先到、头再跟、肩最后摆。眨眼由独立随机间隔触发，闭眼速度比睁眼快，且大动作之后可能追加一次眨眼。

手势是叠加层，不改变 `Feelings` 基础值，只维护从 0 出发的偏移通道：点头、抬升、滚动、视线、肩部下沉。每个通道有独立弹簧，时间轴以 24 帧记录目标值。活动允许性是硬边界：倾听只收 4 种具名手势，说话收全部 15 种；空闲、思考、工作和球形态直接丢弃。

`src/core/attention.ts` 中的 `tick`（节选，注释已翻译）：

```ts
// 兴趣随指针速度上升，随静止下降；移动越快，吸引得越快
const floor = seen || target ? t.rest : 0
mind.interest += (t.notice * speed * (1 - mind.interest) - t.bore * (mind.interest - floor)) * dt
mind.interest = clamp(mind.interest, 0, 1)

// 显式目标立即生效；指针要先积累兴趣。注意力带一点速度前瞻
const held = clamp(mind.interest / 0.3, 0, 1)
const want = target ?? (seen
  ? { x: (seen.x + mind.drift.x * t.lead) * held, y: (seen.y + mind.drift.y * t.lead) * held }
  : { x: 0, y: 0 })
const rate = t.focusRate * pace * (target ? 2 : 0.2 + mind.interest)
mind.focus.x = approach(mind.focus.x, clamp(want.x, -1.2, 1.2), dt, rate)

// 头与身体各追一部分焦点，剩下的交给眼睛；弹簧频率和阻尼决定谁先到
springVec(mind.head, mind.headSpeed, { x: mind.focus.x * t.head.gain, y: mind.focus.y * t.head.gain }, t.head, pace, dt)
springVec(mind.body, mind.bodySpeed, { x: mind.focus.x * t.body.gain, y: mind.focus.y * t.body.gain }, t.body, pace, dt)
```

```mermaid
flowchart TD
  accTitle: 手势从请求到退场的条件
  A([accent 调用]):::entry --> B{活动与形态允许}:::core
  B -->|否| X[直接丢弃]:::warn
  B -->|是| D[写入队列]:::async
  D --> J{活动切换}:::core
  J -->|是| E[清空队列]:::danger
  J -->|否| F[到达主拍]:::core
  F --> G[弹簧归零回静止]:::ok
```

手势请求先过活动与形态门禁，再进入每画布队列；活动切换由代际号清空队列。`canAccent` 只决定入口，`whole` 决定此刻能否播放，两者不能互相替代。

`src/core/accents.ts` 中的 `canAccent` 与 `src/core/state.ts` 中的门禁（节选，注释为讲解补充）：

```ts
export function canAccent(activity: Activity, kind?: AccentName) {
  // 说话接受全部十五种；倾听必须点名四种允许的手势
  return activity === "speaking" || (activity === "listening" && kind !== undefined && LISTENING_ACCENTS.includes(kind))
}

// 在 state.accent 内：参数校验通过后，再检查是否人形与活动是否允许
if (state.form !== "figure" || !canAccent(state.activity, kind)) return
```

| 用法 | 触发与调用入口 | 输入与可观察结果 |
|---|---|---|
| 指针跟随 | 窗口 `pointermove` 或 `pointerdown` | 指针坐标换算成头部空间，兴趣、注视、眼、头、身依次响应 |
| 指定元素 | `target` 传入元素或 ref | 元素中心每帧换算；显式目标不依赖兴趣累积 |
| 说话手势 | `speak()` 后调用 `accent()` 或具名手势 | 15 种均可入队；主拍由手势时间轴驱动 |
| 倾听手势 | `listen()` 后调用 `accent(name)` | 只接受 `soft-nod`、`tilt`、`shake`、`glance` |
| 不可播放状态 | 空闲、思考、工作、球形态、减弱动态 | 手势被静默丢弃，不抛错、不写状态 |

#### 设计与实践

- 核心设计与不变量：分层弹簧加能力门禁；眼、头、身只追同一焦点，但不共享速度。
- 可迁移实践与代价：适合需要注视与微动作的界面；代价是参数多、调参依赖观感。
- 更简单替代：CSS transition 或直接设角度，但做不出先看后转的跟随。
- 契约与验证：显式目标优先、各部位独立弹簧、活动切换取消待播动作；手势 `lead` 期间切活动，主拍不发生。

#### 组件：解析 SDF 着色器

读图目标是看清一个像素如何从宽度表得到头部距离，再决定它是否属于脸、眼睛或轮廓。

```mermaid
flowchart TD
  accTitle: 头部像素如何由距离场求出
  A([像素坐标]):::entry --> B[换算图形坐标]:::core
  B --> C[查宽度表求距离]:::core
  C --> D[射线步进求交点]:::core
  D --> E{命中头部}:::core
  E -->|是| F[法线与颜色]:::core
  E -->|否| G[边缘软透明]:::warn
  F --> H[/合成眼睛与尖刺/]:::ok
  G --> H
```

头部是一个解析距离场：给定高度，查表得到该层半宽，再用椭圆截面算到表面的近似距离。片元着色器从 `z=0.38` 向里步进，最多 160 次，每次至少走 0.008，直到距离小于阈值；若射线没有命中，就用沿途最近点给出软边。身体则是二维 SDF：脖子、肩膀、呼吸、聚球时的收口都由同一张身体宽度表推出。眼睛不是贴图，而是在头部表面坐标上求两个圆角矩形或椭圆，再用上下眼睑的半平面做平滑截断。

角色复杂度被转移到片元计算：整个角色只有一张 512×3 纹理和几十个 uniform，但每个头部像素最多走 160 步。==换角色不重编译着色器，换情绪不切换管线==。代价是性能取决于覆盖面积与 GPU；源码把 DPR 上限设为 2，但没有帧率或设备基准，材料未说明低端移动设备的表现。

`src/core/shader/shader.ts` 中的步进循环（节选，注释为讲解补充）：

```glsl
// 从头部平面前方起步；步长有下限，掠射射线也能在循环内越过头部
const float START = 0.38;
const float STRIDE = 0.008;
float headReach = 1.2 * length(vec2(uHead.x * max(uWide.x, 1.04 * uHead.w), uHead.y * max(uTall, 1.0)))
  + 0.4 * abs(uHead.z) + uFur + 0.04;
bool nearHead = dot(ro.xy, ro.xy) < headReach * headReach;
if (nearHead) {
  for (int i = 0; i < 160; i++) {
    local = turn * (ro - vec3(0.0, 0.0, t) - pivot) + pivot;
    float d = figureDistance(local) + EDGE;
    if (d < nearest) { nearest = d; closest = local; } // 记录最近点，未命中时用于软边
    if (d < 0.0004) { hit = true; break; }
    t += max(d * 0.6, STRIDE); // 最小步长防止贴着表面无限徘徊
    if (t > 2.0 * START) break;
  }
}
```

| 用法 | 触发与调用入口 | 输入与可观察结果 |
|---|---|---|
| 完整半身 | `framing: "bust"`，`form = "figure"` | 头部解析步进加二维身体 SDF，合成眼睛、尖刺与软边 |
| 只画脸 | `framing: "face"` | `uFace > 0.5` 时跳过身体层，仍保留头、眼睛与吐芽 |
| 聚球 | `form = "ball"` 且融形推进 | 头部收成旋转球，尖刺波从球面扫过，仍走同一个程序 |
| 自定义角色 | 修改 `head` 或 `body` | 只更新 `uOutline` 纹理与 uniform，着色器不重编译 |

#### 设计与实践

- 核心设计与不变量：数据小、着色器大；宽度表解码与几何求值同一范围，射线步进有最小步长。
- 可迁移实践与代价：适合超轻量程序化图形；代价是每像素成本高，难以表达复杂拓扑。
- 更简单替代：预生成网格或 SVG，但引入资源与加载状态。
- 契约与验证：程序只编译一次、几何由 uniform 驱动、循环有硬上限；56 个头身组合都能挂载且不报着色器错误。

#### 子系统小结：渲染运行时

#### 设计与实践

- 核心设计与不变量：注意力决定看哪里，情绪与活动决定长什么样，手势和声音决定这一拍怎么动；==语义一致，时序独立==。
- 可迁移实践与代价：适合多视图同步语义、各自播放动画；代价是表现逻辑留在主线程，没有 Worker 卸载或自适应画质。
- 更简单替代：全局单调度器，但会失去每视图独立构图。
- 契约与验证：状态只读、视图可销毁、手势可取消；同一 store 挂一块 `still` 与一块正常画布，只有后者推进 RAF。

## 深入分析

下图把主要类型映射成 UML 类图。它们不是运行时类：`VisiStore`、`Mounted`、`ExpressTool` 是 TypeScript 类型别名，这里用接口与依赖框表示契约；`VisiState` 是纯数据快照；`Pad` 是被两个情绪字段复用的值对象。

```mermaid
classDiagram
  accTitle: 状态、工具与挂载实例的接口关系
  class VisiStore {
    <<interface>>
    +state VisiState
    +subscribe(listener)
    +feel(feeling, options)
    +accent(kind, settings)
  }
  class VisiState {
    +head
    +headShape
    +body
    +eyes
    +restingMood
    +feeling
    +activity
    +form
    +spikiness
    +expressiveness
  }
  class Mounted {
    +update(options)
    +destroy()
  }
  class ExpressTool {
    +name
    +description
    +schema
    +run(input)
  }
  class Pad {
    +pleasure
    +arousal
    +dominance
  }
  ExpressTool ..> VisiStore : run 调用
  Mounted ..> VisiStore : 每帧读取
  VisiStore *-- VisiState : 持有快照
  VisiStore ..> Pad : 读写
  ExpressTool ..> Pad : 校验
```

`VisiStore` 的 `state` 是只读 getter，所有写操作都必须经过方法；`Mounted` 只暴露 `update` 与 `destroy`，不能直接改 store；`ExpressTool` 只依赖 `feel`、`accent` 和读取 `state` 的少量字段。轮询关系由 `Mounted` 自己完成，而不是 store 反向持有画布引用，这让 store 可以跨 React 根和页面复用。图上的 `ExpressTool ..> VisiStore` 对应 `expressTool.run` 里的 `visi.feel` 与 `visi.accent`；`Mounted ..> VisiStore` 对应 `mount` 每帧读取 `visi.state`；`VisiStore *-- VisiState` 对应 getter 与 `change` 的唯一快照；`ExpressTool ..> Pad` 对应工具层的 `padFor` 与 `clampPad`。

`src/core/render.ts` 与 `src/core/state.ts` 中的接口形状（节选，注释已翻译）：

```ts
export type Mounted = {
  /** 替换当前挂载选项。 */
  update: (options: MountOptions) => void;
  /** 停止绘制并释放指针监听。 */
  destroy: () => void;
};
export type VisiStore = {
  readonly state: VisiState;
  subscribe: (listener: () => void) => () => void;
  // 其余写方法见状态仓库小节
};
```

| 约束 | 类型层能保证什么 | 运行时还必须检查什么 | 源码依据 |
|---|---|---|---|
| 名称合法 | `FeelingName`、`Activity`、`AccentName` 等字面量联合在编译期收窄 | JavaScript 调用、JSON、模型可能传入任意字符串，运行时检查必须存在 | `state.ts` 的 `own`、`includes` 与 `accent` |
| PAD 范围 | 类型只说明“三个 number”，不表达 -1 到 1 | 数值点用 `clampPad` 截断，命名点来自固定表 | `pad.ts` 的 `clampPad`、`PAD_POINTS` |
| 头身兼容 | 类型允许任意 `HeadName × BodyName` 组合 | `castFor` 与 `allowed` 用脖子宽度和头部空间判定 | `figure.ts` 的 `roomOf`、`allowed` |
| 眼睛不越界 | 类型不表达面部几何 | `fittedEyes` 按头部宽度、倾角、间距求出上限 | `figure.ts` 的 `fittedEyes` |
| 手势可播放 | `canAccent` 接受活动与可选名称 | 还要检查 `form` 是否人形、是否在聚球、是否被代际切换清空 | `state.ts` 的 `accent`、`render.ts` 的 `whole` |
| 快照稳定 | `useSyncExternalStore` 要求未变时同一引用 | store 只在 `change` 中创建新对象；`load` 先完整校验再提交 | `visi.tsx`、`state.ts` 的 `load` |

:::warning[类型是文档，不是安全边界：所有跨 JSON、跨模型、跨 JavaScript 调用的值都要在入口再过一次校验]

## 核心运行链路

### 场景一：一次工具调用如何变成可见表情

读图目标是分清“同步返回的状态提交”与“下一帧才发生的绘制”，以及返回给模型的结果由谁负责。

```mermaid
sequenceDiagram
  accTitle: 一次工具调用如何变成可见表情
  participant App as 应用
  participant Tool as expressTool
  participant Store as VisiStore
  participant Render as 渲染循环
  participant GL as WebGL
  Note over App: 模型返回工具调用
  App->>Tool: run
  Tool->>Tool: 校验
  alt 输入有效
    Tool->>Store: feel 和 accent
    Note over Store: 同步通知 React 订阅
    Store-->>Tool: 已提交
    Tool-->>App: 结果文本
  else 输入无效
    Tool-->>App: 说明文本
  end
  Note over App: 回传工具结果
  Note over Render: 下一帧
  Render->>Store: 读 state
  Render->>Render: 缓动
  Render->>GL: 写 uniforms
  GL-->>App: 更新画布
```

图中 `alt` 的两条分支对应 `run` 的两种返回：输入有效时先提交情绪、再视情况入队手势，最后回传成功文本；输入无效时只回传说明文本，`VisiState` 不变。这里没有同步绘制路径，`GL` 的更新由下一帧 `RAF` 触发。

`expressTool` 的 `feel` 同步提交：`state` 立刻换成新对象，监听器同步收到通知。头像要等 `mount` 的下一次 RAF 才读到新状态；==状态已变不等于像素已变==，调用方不要把工具返回当成绘制完成回执。

`src/core/render.ts` 中的每帧读取（节选，注释为讲解补充）：

```ts
const step = (dt: number) => {
  const state = visi.state // 每帧读最新快照，不订阅 React 重渲染
  const still = live.still ?? false
  const target = live.target
  const face = live.framing === 'face'
  const p = { ...DEFAULTS, ...live.params }
  // dt 在 frame 中已截到 0.1 秒；这里继续用状态决定是否允许手势与声音
  const speaking = state.activity === 'speaking'
  const whole = state.form === 'figure' && melt.amount < 0.02
  // ...推进注意力、情绪、手势、聚球，再写入 uniforms
}
```

### 场景二：`working` 的聚球、取消与返回

读图目标是看清 0.6 秒聚合窗口的所有权：谁预约、谁取消、谁决定返回人形。源码中的 activity 与 `form` 是正交的，下面的状态图把“正在工作但还没成球”的概念阶段显式画出来，便于阅读。

```mermaid
stateDiagram-v2
  accTitle: 工作聚球的生命周期
  [*] --> Figure
  Figure --> Waiting: work
  Waiting --> Figure: 取消
  Waiting --> Ball: 到点或手动
  Ball --> Figure: 离开工作或手动
  Figure --> Ball: 手动 form
```

| 状态 | 触发条件 | 内部表现与约束 | 下一步 |
|---|---|---|---|
| `Figure` | 初始、离开工作、手动 `form("figure")`，或 `load` 明确给出 form | `form = "figure"`；`gathering` 为空；关闭自动球时 `work()` 也停在此状态 | `work()` 进入等待，或手动切球 |
| `Waiting` | `work()` 且 `ballWhileWorking = true` 且当前不是球 | `activity = "working"`，`form` 仍为 `figure`；只持有一个 `gathering` 定时器 | 0.6 秒后提交球；切换活动则取消 |
| `Ball` | 计时到点，或手动 `form("ball")` | `form = "ball"`；`melt.amount` 等由运行时推进；不接手势 | 离开 `working` 或手动回人形 |

自动聚球的取消只发生在 `Waiting`：切活动会清 timer 且不改 form；`form()` 与显式 `load({ form })` 会先清 timer 再直接提交。关闭 `ballWhileWorking` 时，`work()` 不进入等待。

`act` 对相同活动直接丢弃，因此流式语音反复 `speak()` 不会重置聚球等待；`form()` 先清 `gathering`。`load` 若显式给了 `form` 就按值提交且不预约球，恢复 `activity: "working"` 的存档不会偷偷起计时器。

`src/core/state.ts` 中的 `acting`（节选，注释已翻译）：

```ts
const acting = (activity: Activity): Partial<VisiState> => {
  if (gathering) clearTimeout(gathering) // 新活动先撤销上一轮预约
  gathering = null
  if (!balls) return { activity }
  if (activity === 'working') {
    if (state.form !== 'ball') {
      // 0.6 秒内的短任务不应看到球；计时到点才提交 form
      gathering = setTimeout(() => {
        gathering = null
        change({ form: 'ball' })
      }, WORK_WAIT * 1000)
    }
    return { activity }
  }
  // 离开 working 时若已是球，回到人形；否则保持当前 form
  return { activity, form: state.activity === 'working' ? 'figure' : state.form }
}
```

`scripts/calls-test.mjs` 覆盖排队、短任务不聚球、手动 `form` 与手势丢弃。仓库没有跨浏览器 WebGL 兼容矩阵或性能基准，材料未说明低端设备表现；`prefers-reduced-motion` 只切静态帧，不改变 store 的 activity 与计时语义。

:::success[测试已覆盖：短任务不聚球、手动 form 取消预约、切换活动清空待播手势]

## 关键机制与设计取舍

### 机制：PAD 连续混合与离散结构分离

读图目标是看清“哪些字段插值、哪些字段整体选主”，这是连续情绪能稳定工作的关键。

```mermaid
flowchart TD
  accTitle: 连续情绪中哪些值可以插值
  A([输入 PAD 点]):::entry --> B{落在命名点}:::core
  B -->|是| C[命名权重为一]:::core
  B -->|否| D[距离四次方归一]:::core
  C --> E[数值字段加权和]:::core
  D --> E
  E --> F[结构字段整体取主]:::core
  F --> G[吐芽按份额淡入]:::ok
```

PAD 本身来自 Mehrabian 的三维情绪模型，但 visi 的十一个坐标是手工摆放的锚点，不是原量表的标准化分数：`calm` 被稍微拉进“愉悦且安静”的内部，`warm` 与 `unsure` 也是手放的位置。源码注释说明八个 PAD 角来自 Mehrabian 的八种情绪方位，这支撑的是“维度设计”，不应当作心理测量结论。

当点在命名情绪之间移动时，数值参数可以线性插值，但“吐芽有几根、扇形还是直立”没有自然中点。`feelingAt` 因此只对数值与颜色加权，结构字段整组复制自 `shares[name] * sprout` 最大的情绪。

`src/core/pad.ts` 中的结构选主（节选，注释已翻译）：

```ts
const SPROUT_KIND: (keyof Feeling)[] = [
  'sproutAt', 'sproutSpread', 'sproutTall', 'sproutFat', 'sproutBud',
  'sproutBeat', 'sproutDroop', 'sproutCount', 'sproutUp', 'sproutJolt',
]
// 先按权重混合所有数值与颜色
for (const key of Object.keys(first) as (keyof Feeling)[]) {
  const sample = first[key]
  if (typeof sample === 'number') {
    let sum = 0
    for (const name of FEELING_NAMES) sum += shares[name] * (feelings[name][key] as number)
    ;(out[key] as number) = sum
  } else {
    const list = out[key] as number[]
    for (let i = 0; i < sample.length; i++) {
      let sum = 0
      for (const name of FEELING_NAMES) sum += shares[name] * (feelings[name][key] as number[])[i]
      list[i] = sum
    }
  }
}
// 结构字段无法插值：取“当前吐芽份额最大”的那一个情绪，整组照搬
let most = 0
let from: Feeling | null = null
for (const name of FEELING_NAMES) {
  const showing = shares[name] * feelings[name].sprout
  if (showing > most) { most = showing; from = feelings[name] }
}
if (from) for (const key of SPROUT_KIND) (out[key] as number) = from[key] as number
```

#### 设计与实践

- 核心设计与不变量：连续场加离散表情型；权重归一，结构只在可见份额最大的情绪间切换，防结构被平均成小数。
- 可迁移实践与代价：适合部分参数可插值、部分参数是枚举的系统；代价是离散切换需要淡出或弹性掩盖。
- 更简单替代：命名情绪交叉淡化，但丢失锚点之间的细微差别。
- 契约与验证：权重和为 1、结构字段不插值、切换前先淡出；逐帧插值两种吐芽形态，`sproutCount` 始终为整数。

### 机制：用几何不等式决定头身兼容性

读图目标是看清“任意头配任意身体”不是类型允许，而是运行时算出的脖子空间证明。

```mermaid
flowchart TD
  accTitle: 头身兼容性由哪几个几何约束决定
  A([头型数据]):::entry --> B[采样头部截面]:::core
  B --> C[求转轴最小空间]:::core
  C --> D[减去安全边距]:::core
  D --> E{颈宽不超空间}:::core
  E -->|是| F[允许配对]:::ok
  E -->|否| G[创建时抛出]:::danger
```

`allowed(head, body)` 不是查一张人工维护的 8×7 表，而是比较身体颈宽与头部转动空间。`roomOf` 沿头部高度采样每一层椭圆截面，再从转轴周围 32 个角度找最小半径，最后乘以 0.8 的挤压安全系数并减去边缘厚度。直观上，它回答的是“如果脖子是一个以转轴为中心的圆柱，头转到任何方向、被情绪压扁到最坏情况，这个圆柱是否仍藏在头里”。

自定义头的尺寸限制也来自这里。`figureFor` 把脖子裁到 `roomOf(head)` 以内，并让身体顶部不超过转轴；头太小则脖子变细、肩宽不变。`fittedEyes` 再按局部头宽与倾角把眼宽、眼高收进脸面。

`src/core/parts/figure.ts` 中的 `roomOf` 与 `allowed`（节选，注释已翻译）：

```ts
export function roomOf(head: Head): number {
  let least = Infinity
  for (let i = 0; i < SAMPLES; i++) {
    const y = -head.half + (2 * head.half * i) / (SAMPLES - 1)
    const share = y / head.half
    const deep = head.depth * mix(SLICE.deep[0], SLICE.deep[1], smooth(SLICE.deepFrom, SLICE.deepTo, share))
    const back = head.drift * head.wide * mix(1, -1, smooth(SLICE.driftFrom, SLICE.driftTo, share))
    for (let k = 0; k < 32; k++) {
      const a = (2 * Math.PI * k) / 32
      // 转轴到该层椭圆表面的距离，取所有层与角度的最小值
      least = Math.min(least, Math.hypot(head.widths[i] * Math.cos(a), y - head.pivot, back + head.widths[i] * deep * Math.sin(a)))
    }
  }
  // 留出挤压系数和边缘厚度，确保最坏情况下脖子仍不露出
  return least * SQUASH - EDGE
}
export function allowed(head: HeadName, body: BodyName): boolean {
  return BODIES[body].neck <= roomOf(HEADS[head])
}
```

#### 设计与实践

- 核心设计与不变量：兼容性由空间约束计算，不由枚举表决定；通过的头身组合在最大挤压与任意转角下不露颈。
- 可迁移实践与代价：适合有连续几何边界的部件装配；代价是每次角色编译采样 512×32 次，极小头仍需裁细脖子。
- 更简单替代：手工维护允许表，但维护成本随组合数平方增长。
- 契约与验证：约束构造时一次证明、后续只读；遍历 8×7 组合满足 `neck <= roomOf(head)`，随机最大转头与挤压不露颈。

### 机制：活动代际号与手势队列的取消

读图目标是看清“过期手势为什么不会在新活动里补播”：取消不是靠比较时间戳，而是靠共享代际号和每画布本地队列。

```mermaid
stateDiagram-v2
  accTitle: 手势从请求到取消的概念状态
  [*] --> Idle
  Idle --> Queued: accent
  Queued --> Waiting: 加入队列
  Queued --> Playing: 无 lead
  Waiting --> Playing: lead 到点
  Playing --> Settling: 主拍结束
  Settling --> Idle: 弹簧归零
  Queued --> Canceled: 切活动
  Waiting --> Canceled: 切活动
  Playing --> Canceled: 切活动
  Canceled --> [*]
```

| 概念状态 | 触发条件 | 实际存储与约束 | 可执行操作 |
|---|---|---|---|
| `Idle` | 没有手势或已归零 | 每画布 `accents` 的偏移通道均为 0 | 接受新请求 |
| `Queued` | `accent()` 通过活动与形态检查 | 进入 `live.asked` 回调，画布在下一帧取走 | 可能被同帧的代际切换清空 |
| `Waiting` | 带 `lead`，主拍尚未开始 | 存放在画布本地 `waiting` 数组 | 活动切换或聚球时清空 |
| `Playing` | 到达主拍或立即播放 | 各通道弹簧追时间轴目标；活动切换时也可被整体取消 | 新动作可接管当前偏移 |
| `Settling` | 时间轴结束 | 弹簧回 0，颜色推力也衰减 | 可被下一动作覆盖 |
| `Canceled` | 活动代际变化或进入球形态 | `turn` 或 `whole` 触发清空，不写 state | 不进入播放 |

源码没有显式 `AccentState` 枚举，这张图只是概念映射；实现由数组、时间轴帧和弹簧组成。防竞态靠两点：活动变化时 `live.turn` 递增，画布用 `syncAccents` 清空 `asked` 与 `waiting`；`whole` 为假时球形态或融形中不接收新动作。

代际号跟踪的是活动变化，不是时间戳。同一秒内切两次活动再切回来时，旧手势若只比时间会误判有效；整数只增不减，画布只判等。代价是每画布保存 `lastTurn`，`live.turn` 则是跨视图同步但不存档的次状态。

`src/core/state.ts` 与 `src/core/render.ts` 中的代际取消（节选，注释已翻译）：

```ts
// store：活动真正变化时递增代际号，并交还声音控制权
if (next.activity !== undefined && next.activity !== state.activity) {
  live.voice = null
  live.turn++ // 每个画布下一帧据此丢弃旧手势
}

// render：每块画布保留自己上次看到的代际号
const syncAccents = () => {
  if (lastTurn === made?.live.turn) return
  lastTurn = made?.live.turn
  asked.length = 0 // 尚未被消费的请求
  waiting.length = 0 // 正在等待 lead 的手势
  calmAccents(accents) // 让已开始的偏移回到静止
}
```

#### 设计与实践

- 核心设计与不变量：用单调代际号取消跨层队列；活动变化后旧队列下一帧清空，每画布独立记录代际。
- 可迁移实践与代价：适合命令进异步队列、随后可能失效的系统；代价是每实例维护 `lastTurn`，逻辑要覆盖首次帧。
- 更简单替代：每个手势带活动版本并逐项比较，但每项都带版本。
- 契约与验证：代际只增、比较只判等、变化后先清队列；手势 `lead` 期间切活动再切回，旧动作仍不播放。

## 实践建议与设计启示

### 最小接入与运行边界

最小接入只有三件事：创建一次 store，把调用绑定到已有事件，给 `<Visi>` 一个明确尺寸的父容器。下面的边界图说明哪些状态只活在浏览器内存里，哪些外部系统需要应用自己接。

```mermaid
flowchart TD
  accTitle: 最小接入的进程与依赖边界
  subgraph Page["浏览器页面"]
    UI["React 页面"]:::entry
    Store[("内存 Store")]:::store
    Canvas["Visi 组件"]:::core
    Loop["每画布 RAF"]:::async
  end
  subgraph Host["外部宿主"]
    LLM["模型服务"]:::external
    Audio["音频播放"]:::external
  end
  LLM -->|工具调用| UI
  Audio -->|音量与词点| UI
  UI --> Store
  UI -->|传入| Canvas
  Canvas -->|挂载| Loop
  Loop -->|读取| Store
```

`visi-react` 只发布 `dist` 与类型声明，宿主需要自己安装 React 18/19 并提供 WebGL。Next.js App Router 中必须把 store 创建放在客户端组件里；服务端会渲染一个空 Canvas，浏览器挂载后才开始绘制。状态不会自动持久化，刷新就回到初始角色与 `idle`；如果需要恢复，调用方应保存 `visi.state` 的 JSON，再在客户端 `load`。

```tsx
'use client'

import { useRef, useState } from 'react'
import { Visi, createVisi } from 'visi-react'

export function Face() {
  // store 只创建一次；不要在每次渲染里 createVisi，否则画布会反复重建
  const [visi] = useState(() => createVisi({ figure: 'visitor' }))
  const button = useRef<HTMLButtonElement>(null)
  return (
    <div style={{ width: 160, height: 160 }}>
      {/* 父容器必须有宽高；Canvas 会填满它 */}
      <Visi visi={visi} target={button} framing="face" />
      <button ref={button} onClick={() => {
        visi.listen()
        visi.feel('warm', { hold: 2 })
        visi.accent('tilt')
      }}>打招呼</button>
    </div>
  )
}
```

这段代码对应三个真实入口：`createVisi` 建仓库，`Visi` 挂载循环，`target` 把按钮交给每帧换算。`listen()` 后的 `accent('tilt')` 能通过门禁；`hard-nod` 会被静默丢弃。`voice` 与 `accent` 需应用在播放时调用，visi 不测音量。

### 选型判断

```mermaid
flowchart TD
  accTitle: 什么时候适合采用 visi
  A([需要 Agent 头像]):::entry --> B{需要程序化表情}:::core
  B -->|否| X[考虑预渲染或模型]:::warn
  B -->|是| C{可以接受 WebGL}:::core
  C -->|否| Y[需要另选渲染器]:::danger
  C -->|是| D{需要模型或口型}:::core
  D -->|是| E[visi 不覆盖]:::danger
  D -->|否| F[可直接采用]:::ok
```

访问 `https://github.com/joshkim456/visi` 可以直接看到运行效果；判断是否采用它，重点不是“有没有更好的头像库”，而是“你是否接受程序化角色”。visi 的强项是零角色资源、状态可序列化、情绪可连续插值、手势与活动边界清楚；弱项是没有写实模型、没有口型同步、没有音频能力、没有非 WebGL 渲染器。下表只比较架构定位，不比较性能或视觉质量。

:::warning[当需求是写实角色、外部 3D 模型或逐音素口型时，visi 的当前 API 不提供这些输入；材料未说明其路线图]

| 方案 | 适合的问题 | 不适合的问题 | 与 visi 的关键差异 |
|---|---|---|---|
| visi | 需要轻量、无资源、按情绪与活动驱动的代理头像 | 需要任意 3D 模型、骨骼、表情 BlendShape 或口型 | 几何由代码生成，情绪是 PAD 混合，不是模型资产 |
| Rive | 需要设计师制作并带状态机的矢量动画 | 需要从数值情绪连续生成表情 | 以预制作动画图为输入，运行时播状态机 |
| three-vrm | 需要 VRM 人形模型、骨骼与标准表情 | 需要零资产、纯程序化手绘风格 | 以 glTF/VRM 模型为输入，依赖 three.js 场景图 |

### 排障路径

先分清“没有画面”和“动效不符合预期”。前者通常发生在浏览器挂载和 WebGL 上下文创建阶段；后者通常是活动门禁、球形态、减弱动态或调用时序造成的。

```mermaid
flowchart TD
  accTitle: 头像空白时按什么顺序排查
  A([头像空白]):::entry --> B{服务端首屏}:::core
  B -->|是| X[等待浏览器挂载]:::warn
  B -->|否| C{控制台有报错}:::core
  C -->|是| Y[检查着色器报错]:::danger
  C -->|否| D{父容器尺寸为零}:::core
  D -->|是| Z[设置明确宽高]:::warn
  D -->|否| E[继续查挂载与样式]:::ok
```

```mermaid
flowchart TD
  accTitle: 表情或手势无变化时检查什么
  A([手势没有出现]):::entry --> B{当前 form}:::core
  B -->|ball| X[球形态不接手势]:::warn
  B -->|figure| C{当前活动}:::core
  C -->|不匹配| Y[只允许说话或倾听]:::warn
  C -->|匹配| D{正在等待 lead}:::core
  D -->|是| Z[主拍尚未开始]:::warn
  D -->|否| E[检查动效开关]:::ok
```

`Visi` 在 `mount` 抛错时会 `console.error`，但没有可见错误界面，所以空白时先看控制台。父容器没有宽高时，Canvas 的 `clientWidth` 与 `clientHeight` 都是 0，WebGL 视口不会形成可见帧；`still` 或系统开启 `prefers-reduced-motion` 时只画静态帧，看起来会“不眨眼”。手势不出现时，按图从形态到活动再到 `lead` 排查：球形态下 `accent` 被跳过，思考和空闲不接受具名手势，倾听只接受 `soft-nod`、`tilt`、`shake`、`glance`。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
|---|---|---|---|
| 表情要跨视图共享，动画时钟不能共享 | 共享输入快照，运行时侧持有积分器 | 若只允许单实例，可以合并调度器；多实例则保留每视图 `Mounted` | 同一 store 挂两个视图，断言一个销毁不影响另一个 |
| 情绪来自模型，但状态要可存档 | 把不可信输入归一化后再提交；派生值不写入快照 | 若模型直接产生离散标签，可去掉 PAD 混合，只保留活动层 | 序列化状态再恢复，比较编译后的参数 |
| 角色数量少但要求任意组合 | 几何由数据生成，约束在构造时证明 | 若角色是外部模型，改为资源加载与骨骼绑定，不再用宽度表 | 遍历头身组合，检查脖子与眼睛约束 |
| 手势跨异步队列，活动切换必须取消 | 用单调代际号取消整批待播任务 | 若每个任务独立取消，改为任务级 generation 或取消令牌 | 在 `lead` 期间切换活动再切回，断言旧动作不补播 |
| 模型输出不可信，工具调用不能中断对话 | 适配器不抛异常，主操作与可选动作分开提交 | 若宿主能处理结构化错误，可返回错误码而非自然语言 | 缺字段、坏 JSON、非法手势、非法状态各测一次 |

```mermaid
flowchart TD
  accTitle: 状态快照与运行时简化判断
  N0["状态"]
  N1["跨进程或跨时间"]
  N2["快照"]
  N3["单视图且无手势、无声音"]
  N4["RAF"]
  N5["状态只读"]
  N6["绘制不写状态"]
  N0 -->|"先判断"| N1
  N1 -->|"需要时进入"| N2
  N3 -->|"可简化"| N4
  N4 -->|"保留"| N5
  N4 -->|"保留"| N6
```

最值得复用的是三个判断：先问状态是否需要跨进程或跨时间，再决定它进不进快照；连续参数与离散结构不要共用一种插值；异步播放要有明确取消边界，代际号优于时间戳。单视图且无手势、无声音时，可把运行时简化成一个 RAF，保留“状态只读、绘制不写状态”。

## 参考来源

### 相关高星 GitHub 仓库

- [pixiv/three-vrm](https://github.com/pixiv/three-vrm)：VRM 人形模型在 three.js 中的加载与表情运行时，适合对照“模型资产路线”与 visi 的“程序化几何路线”。
- [pmndrs/react-three-fiber](https://github.com/pmndrs/react-three-fiber)：把 three.js 场景声明式接入 React 的渲染器，适合比较 React 调度与画布循环的边界划分。
- [rive-app/rive-wasm](https://github.com/rive-app/rive-wasm)：带状态机的矢量动画运行时，适合对照预制作动画与数值驱动程序化动画的取舍。

### 相关深度文章与官方资料

- [React `useSyncExternalStore` 官方文档](https://react.dev/reference/react/useSyncExternalStore)：解释外部 store 的快照稳定性、订阅清理与服务端快照约束，对应本文的 React 接入层。
- [MDN WebGL API](https://developer.mozilla.org/en-US/docs/Web/API/WebGL_API)：核对 WebGL 上下文、着色器与绘制边界，对应本文的 GPU 层。
- [Inigo Quilez：Raymarching SDFs](https://iquilezles.org/articles/raymarchingdf/)：解释签名距离场与光线步进的基本原理，帮助理解 visi 为什么能用一张宽度表渲染整个头部。
- [Mehrabian PAD Emotion Scales](https://www.kaaj.com/psych/scales/emotion.html)：PAD 三维情绪模型的来源说明；注意 visi 的十一个锚点坐标是项目手工布置，并非该量表的标准化数值。
