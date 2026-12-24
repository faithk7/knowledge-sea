---
slug: motion-animation-engine-source-guide
title: Motion 动画引擎源码导读：从 React 组件到共享时钟与双后端
summary: 沿一张可拖拽任务卡片的真实链路，拆解 motiondivision/motion 的组件工厂、MotionNode、MotionValue、共享时钟、WAAPI 与 JS 双后端、手势、布局投影和 Presence 退出机制，并给出可迁移的工程实践。
topics:
- open-source
tags:
- architecture
- react
- animation
- runtime
- animation-js
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/motiondivision/motion
  references:
  - https://deepwiki.com/motiondivision/motion
  generated_at: 2026-12-24T02:44:36.095Z
---

# Motion 动画引擎源码导读：从 React 组件到共享时钟与双后端

## 核心结论

- Motion 是运行在调用方 JavaScript 进程中的动画库，不是独立服务；React、DOM 引擎与工具被拆成四个包，状态主要保存在内存对象里。
- 真正连接 React 与命令式 API 的是“每个 DOM 元素一个 `MotionNode`”的约定：组件、`animate()`、手势与渲染器共享同一批 `MotionValue`。
- 动画是否交给 WAAPI 由属性、元素、回调、重复参数与浏览器能力共同决定；失败时回落到 JS 轨道，而不是向上抛错。

## 背景

```mermaid
classDiagram
  accTitle: 包依赖方向
  class N0["motion"]
  class N1["framer-motion"]
  class N2["motion-dom"]
  class N3["motion-utils"]
  N0 ..> N1 : 依赖
  N1 ..> N2 : 依赖
  N2 ..> N3 : 依赖
```

本文基线为 `motiondivision/motion` 提交 `95c12c662dafdc03a923567d930a132b33e585f4`，包版本 `15.0.3`。仓库用 Yarn workspaces 组织，依赖方向是 `motion → framer-motion → motion-dom → motion-utils`。

公开入口 `motion/react` 重导出 React API，`motion` 只做组合与转发；`motion-dom` 承载值、动画、DOM 渲染、手势、投影与帧循环。`motion-utils` 提供数学、订阅和缓动工具，React 与 React DOM 是宿主提供的 peer dependency。

仓库源码把 `motion/react` 的 `motion` 组件接到 `framer-motion/async` 入口：动画和手势随组件初始加载，布局与拖拽代码在首次需要时按需拉取。这解释了 `preloadFeatures` 与 `LazyMotion` 为何同时存在。

## 深入分析

下面从一张任务卡片的真实交互出发，先看系统边界，再拆组件、追链路，最后把可复用的约束提炼成迁移建议。

## 系统全景

### 从一个任务卡片用例开始

假设 React 应用里有一张可拖拽任务卡片：点击“完成”后卡片向右移动；用户拖动时卡片跟随指针；列表重排时卡片用 `layout` 保持连续；卡片被移除时用 `exit` 淡出。

```mermaid
flowchart TD
  accTitle: Motion 的分层组件与运行边界
  subgraph APP[应用进程]
    App([任务卡片]):::entry
    Factory[组件工厂]:::core
    VE[VisualElement]:::core
    Feature[Feature 状态]:::core
    Engine[动画引擎]:::core
    MV[(MotionValue)]:::store
    DOM[(页面样式)]:::store
  end
  subgraph HOST[浏览器宿主]
    Browser[DOM 与 WAAPI]:::external
  end
  App --> Factory --> VE
  VE --> Feature --> Engine
  Engine --> MV --> VE
  VE --> DOM
  Engine --> Browser
```

卡片声明“想要什么”，组件工厂把声明接到 `VisualElement`，Feature 根据 props 解析当前活动状态，动画引擎把目标写入 `MotionValue`，后者再驱动 DOM 样式。

浏览器只提供 DOM、Pointer Events、`requestAnimationFrame` 与 WAAPI，不参与 Motion 的内部状态管理。

这张图里最重要的边界是 **React 渲染循环** 与 **帧循环** 的分离。React 负责提交 props 与挂载节点；进入动画后，逐帧写样式由 `VisualElement` 和帧循环完成，不再触发 React 重渲染。==高频更新不回到 React，是整套拆分成立的前提==。

### 组件职责与源码映射

| 子系统 | 核心组件 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| React 接入 | 组件工厂与挂载桥 | `motion.div`、`motion.create` | MotionProps → React 元素与 ref | 组件缓存、`VisualElement` 引用 | `packages/framer-motion/src/render/components/create-proxy.ts`、`motion/index.tsx`、`motion/utils/use-visual-element.ts` |
| React 接入 | Feature 与 AnimationState | `VisualElement.updateFeatures`、React effect | props → 活动状态与动画目标 | `features` Map、`state[type]` | `packages/motion-dom/src/render/utils/animation-state.ts`、`packages/framer-motion/src/motion/features/definitions.ts` |
| 值与渲染 | MotionNode 与 VisualElement | React、`animate()`、手势 | MotionValue 变化 → 批量 DOM 写入 | `latestValues`、`values`、`bindings` | `packages/motion-dom/src/node/MotionNode.ts`、`render/VisualElement.ts`、`render/dom/DOMVisualElement.ts` |
| 值与渲染 | MotionValue | `VisualElement`、hooks、动画 | 目标值 → 当前值、速度、事件 | `current`、`prev`、`animation`、订阅者 | `packages/motion-dom/src/value/index.ts` |
| 动画执行 | 动画引擎 | `AnimationState`、`animate()` | keyframes 与 transition → 轨道与完成 Promise | `MultiValueRef`、`ValueTrack`、native 动画 | `packages/motion-dom/src/animation/interfaces/visual-element-target.ts`、`animation/animate/multi-value.ts`、`animation/MultiValueAnimation.ts` |
| 交互与布局 | 手势与拖拽 | `drag`、`onPan`、`DragControls` | PointerEvent → `PanInfo` → x/y MotionValue | `PanSession`、拖拽控制器、投影阻塞标记 | `packages/motion-dom/src/gestures/pan/PanSession.ts`、`gestures/drag/VisualElementDragControls.ts` |
| 交互与布局 | 布局投影 | `layout`、`layoutId`、`LayoutGroup` | 旧/新布局 → delta 与投影 transform | 投影树、snapshot、共享节点栈 | `packages/framer-motion/src/motion/features/layout/MeasureLayout.tsx`、`packages/motion-dom/src/projection/node/create-projection-node.ts` |
| 交互与布局 | Presence 与退出 | `AnimatePresence`、`usePresence` | key diff → 暂留、完成、移除 | `exitComplete` Map、`PresenceContext` | `packages/framer-motion/src/components/AnimatePresence/index.tsx`、`PresenceChild.tsx`、`motion/features/animation/exit.ts` |
| 交互与布局 | Scroll 时间线 | `useScroll`、`scroll()` | 滚动进度 → MotionValue 或动画时间线 | `scrollInfo`、`accelerate` 配置 | `packages/framer-motion/src/value/use-scroll.ts`、`render/dom/scroll/attach-animation.ts` |

### 为什么这样划分

入口层只处理“把声明变成组件与挂载桥”，值层只处理“值如何变化与通知”，动画层只处理“如何按时间产生值”，DOM 层只处理“值如何落到样式”。`animate()` 因此不依赖 React，布局与手势也只需读写节点。

如果合并这些边界，代价会立刻出现：逐帧写样式放进 React 会触发协调；WAAPI 选择写进渲染器会产生两套加速规则；Presence 暂留塞进动画引擎会让“值是否完成”与“子树何时移除”互相污染。Motion 选择用组合隔离这些变化。

## 核心组件逐一拆解

下图把关键类型与真实依赖放在一起；连线对应源码中的继承、聚合与启动关系，而不是概念上的“可能调用”。

```mermaid
classDiagram
  accTitle: 关键类型与所有权关系
  class MotionValue {
    +get()
    +set(v)
    +run(start)
    +stop()
  }
  class MotionNode {
    +latestValues
    +values
    +bind
    +render()
    +flush()
  }
  class VisualElement {
    +props
    +features
    +projection
    +mount(instance)
    +updateFeatures()
  }
  class DOMVisualElement
  class HTMLVisualElement
  class SVGVisualElement
  class MultiValueAnimation
  class ValueTrack
  MotionNode <|-- VisualElement
  VisualElement <|-- DOMVisualElement
  DOMVisualElement <|-- HTMLVisualElement
  DOMVisualElement <|-- SVGVisualElement
  VisualElement o-- MotionValue
  MotionValue ..> MultiValueAnimation : run()
  MultiValueAnimation *-- ValueTrack
  ValueTrack --> MotionValue
```

`VisualElement` 继承 `MotionNode`，`HTMLVisualElement` 与 `SVGVisualElement` 都经由 `DOMVisualElement` 继承；`MotionValue.run()` 启动 `MultiValueAnimation`，后者持有多个 `ValueTrack`。

类型系统保证子类提供 DOM 读取与渲染实现，却保证不了“ref 一定指向 DOM 节点”或“WAAPI 一定可用”。这些边界由 `invariant`、`instanceof` 与能力检测在运行时检查。

本文源码片段均标注路径与符号；代码中的原注释已翻译为简体中文，并补充了必要的讲解性注释。

### React 接入子系统

#### 组件：组件工厂与挂载桥

**用途与边界**：把 `motion.div` 这样的声明转成缓存过的 React 组件，并在客户端创建、挂载 `VisualElement`；它不决定动画目标，也不负责逐帧渲染。

| 用法 | 触发条件 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| `motion.div` | 访问代理属性 | 标签名与 `MotionProps` | 缓存的组件、DOM ref、`VisualElement` |
| `motion.create(Component)` | 包装自定义组件 | 组件与选项 | 带 motion 能力的组件；ref 必须转发到 DOM |
| `m.div` + `LazyMotion` | 需要更小的初始包 | feature bundle | 显式加载 renderer 与 Feature，首包更小 |

```mermaid
flowchart TD
  accTitle: 组件工厂如何缓存标签组件
  A([访问 motion.div]):::entry --> B{缓存命中}:::core
  B -->|命中| C[复用组件]:::ok
  B -->|未命中| D[按标签创建]:::core
  D --> E[写入组件缓存]:::store
  E --> C
  C --> F[挂载 VisualElement]:::core
  F --> G[注册 Feature]:::async
```

代理第一次访问某个标签时创建组件并写入 `componentCache`，后续复用同一组件身份；挂载阶段再由 `useVisualElement` 创建实例、接上 ref，并在布局 effect 里调用 `updateFeatures()`。

如果每次渲染都重新创建组件，React 会把它当成新类型并卸载重挂，动画状态与 DOM 引用都会丢失。源码用 `Map` 守住组件身份，再由 `createMotionComponent` 选择 HTML/SVG 与客户端挂载路径。

源码：`packages/framer-motion/src/render/components/create-proxy.ts` 的 `createMotionProxy`。

```ts
// packages/framer-motion/src/render/components/create-proxy.ts，createMotionProxy，节选
const componentCache = new Map<string, any>()

const factory = (Component: string, options?: MotionComponentOptions) =>
  createMotionComponent(
    Component,
    options,
    preloadedFeatures,
    createVisualElement,
    useFeatures
  )

return new Proxy(deprecatedFactoryFunction, {
  get: (_target, key: string) => {
    if (key === "create") return factory
    // 标签组件只创建一次；否则组件身份变化会让 React 卸载重挂
    if (!componentCache.has(key)) {
      componentCache.set(key, factory(key))
    }
    return componentCache.get(key)!
  },
}) as MotionProxy
```

这段代码保障的是 **组件身份稳定**，不是动画值稳定。它防住的是父组件重渲染时 `motion.div` 被重新定义、子树被卸载的问题；真正的动画状态由挂载后的 `VisualElement` 持有。

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计 | 代理缓存 + 客户端挂载桥；同一标签只生成一个组件类型 |
| 必须守住 | 相同 key 返回相同引用；静态路径不创建客户端节点 |
| 迁移实践 | 适用：包装器只依赖标签与固定配置；代价：缓存不释放；替代：调用方传稳定组件类型；测试：连续读取 `motion.div` 应返回同一引用 |

#### 组件：Feature 与 AnimationState

**用途与边界**：Feature 是挂在节点上的可选行为单元；`AnimationState` 把 `animate`、`whileHover`、`whileDrag`、`exit` 等声明解析成“哪些键要动画、从哪来、到哪去”。它只产生目标与动画调用，不直接写 DOM。

| 用法 | 触发条件 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| `animate` 与 variants | 挂载或 props 变化 | 目标对象、variant 名 | 启动目标动画 |
| `whileHover`、`whileTap`、`whileDrag` | 手势开始或结束 | 状态名与布尔值 | 调用 `setActive`，切换活动层 |
| `exit` | Presence 变为 false | 退出目标 | 返回可等待的退出 Promise |

```mermaid
flowchart TD
  accTitle: 活动状态层如何决定动画目标
  A([props 更新]):::entry --> B[解析活动状态层]:::core
  B --> C{键已被占用}:::core
  C -->|是| D[跳过该键]:::warn
  C -->|否| E{目标值变化}:::core
  E -->|是| F[启动目标动画]:::ok
  E -->|否| G[标记受保护键]:::warn
```

`AnimationState` 按 `variantPriorityOrder` 的反序扫描，先处理高优先级状态并收集已占用的键；后续低优先级状态遇到同一键就跳过。

数组从低到高是 `animate`、`whileInView`、`whileFocus`、`whileHover`、`whileTap`、`whileDrag`、`whilePinch`、`exit`，所以退出与拖拽状态可以压过基础动画。

源码：`packages/motion-dom/src/render/utils/animation-state.ts` 的 `animateChanges`。

```ts
// packages/motion-dom/src/render/utils/animation-state.ts，animateChanges，节选
const reversePriorityOrder = [...variantPriorityOrder].reverse()

reversePriorityOrder.forEach((type, i) => {
  const typeState = state[type]
  typeState.protectedKeys = encounteredKeys

  // 高优先级状态已经占用的键，低优先级状态不能再改目标
  if (key in encounteredKeys) continue

  // 只把当前活动状态的解析结果并入占用集合
  if (typeState.isActive) {
    encounteredKeys = { ...encounteredKeys, ...resolvedValues }
  }
})
```

这段代码保证的是 **同一键在同一时刻只有一个目标来源**。它防住的是 `animate` 把 `whileDrag` 的 `scale` 覆盖回去，或退出过程中被基础状态重新拉动；代价是优先级被写死在数组顺序里，扩展新状态时要明确它相对 `exit` 的位置。

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计 | 状态层优先级 + 受保护键；先占用、后写入 |
| 必须守住 | 高优先级占用后低优先级不得写入；活动状态变化才重解析 |
| 迁移实践 | 适用：状态数量有限且优先级稳定；代价：新增状态需改表；替代：互斥状态机；测试：`animate` 与 `whileDrag` 同时设置 `x` 时只启动拖拽目标 |

#### 子系统小结：React 接入

| 维度 | 内容 |
| --- | --- |
| 分工 | 组件工厂复用组件；挂载桥创建节点与 ref；Feature 决定行为；`AnimationState` 决定目标 |
| 共同保证 | 声明式更新不侵入逐帧渲染；布局、拖拽、退出按需加载 |
| 迁移实践 | 适用：框架适配层较薄；代价：维护 ref 与 Feature 注册顺序；替代：组件直接管理命令式动画；测试：SSR 不创建客户端节点，客户端 `updateFeatures()` 只创建所需 Feature |

### 值与渲染子系统

#### 组件：MotionNode 与 VisualElement

**用途与边界**：`MotionNode` 是“一个可渲染对象的值与写入集合”，`VisualElement` 在它之上补充 props、Feature、presence 与 projection。它不决定动画曲线，只负责把值变化合并成一次或多次受控写入。

```mermaid
flowchart TD
  accTitle: 多个值变化如何合并为一次样式提交
  A([多个值变化]):::entry --> B[更新 latestValues]:::core
  B --> C{写同一属性}:::core
  C -->|是| D[共享写入排队一次]:::ok
  C -->|否| E[各键分别排队]:::core
  D --> F[帧末批量 flush]:::async
  E --> F
  F --> G[(一次样式提交)]:::store
```

`MotionNode.set()` 为每个键保存一个绑定和写函数；值变化时先更新 `latestValues`，再按该键的写函数排程。`x`、`scale` 等多个 transform 键共用同一个 `transform` 写函数，并用 `shared` 标记去重，所以一帧只重建一次 transform 字符串。

源码：`packages/motion-dom/src/node/MotionNode.ts` 的 `set` 与 `flush`；`nodeStore` 保证每个 DOM 元素只有一个节点。

```ts
// packages/motion-dom/src/node/MotionNode.ts，set，节选
set(name: string, value?: MotionValue, render?: NodeRender): VoidFunction {
  this.unbind(name)
  const { latestValues, isSync, onChange: notify } = this
  const binding: NodeBinding = { render, value, onChange: undefined }
  this.bindings[name] = binding
  if (value) {
    this.values.set(name, value)
    const latest = value.get()
    if (latest !== undefined) {
      latestValues[name] = latest
      render && !this.isSilent && this.schedule(render)
    }
    value.addChangeSubscriber(
      (binding.onChange = (v: AnyResolvedKeyframe) => {
        // 帧内同步写只交给 render，避免每个值都修改 latestValues
        if (isSync && frameData.isProcessing) {
          render?.(v)
        } else {
          latestValues[name] = v
          notify?.call(this, name)
          // 只排程这个键的写函数；共享 transform 写入会在这里去重
          render && this.schedule(render)
        }
      })
    )
  } else if (render) this.schedule(render)
  return () => { /* 省略解绑分支 */ }
}
```

`nodeStore` 是 `WeakMap`，`animate(element, ...)` 与 React 组件会拿到同一个 `MotionNode`，因此不会出现两套值互相覆盖。

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计 | 值归节点，节点按帧批量写；`shared` 写函数合并同类属性 |
| 必须守住 | 一个 DOM 元素一个节点；同一共享写函数每帧只执行一次 |
| 迁移实践 | 适用：画布或 3D 场景；代价：维护绑定与取消；替代：每属性各自写；测试：同时改 `x` 与 `scale`，`transform` 只写一次 |

#### 组件：MotionValue

**用途与边界**：`MotionValue` 保存单个可动画值、前值、时间戳、速度、订阅者与当前动画；它是动画与渲染之间的唯一数据源。它不负责 DOM 读写，也不决定使用哪个动画后端。

| 用法 | 调用入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 读取当前值 | `get()` | 无 | 返回当前值；WAAPI 时可读合成线程值 |
| 直接赋值 | `set(v)` | 目标值 | 触发 `change`，可被 passive effect 拦截 |
| 启动动画 | `run(startAnimation)` | 启动函数 | 接管当前动画并注册完成回调 |
| 组合派生 | `useTransform` | 源值、映射函数 | 生成随源值变化的派生值 |

```mermaid
flowchart TD
  accTitle: 新动画如何接管 MotionValue
  A([run 新动画]):::entry --> B[停止当前动画]:::core
  B --> C[注册新动画]:::core
  C --> D{旧动画稍后完成}:::warn
  D -->|是| E[比较引用后不清空]:::ok
  D -->|否| F[正常完成清空]:::ok
```

`run()` 先 `stop()` 旧动画，再启动新动画；完成回调只有在 `this.animation === animation` 时才清空当前引用。

这个比较防住的是“旧动画在 `stop()` 内同步完成，随后把新动画引用清掉”的竞态，仓库测试也覆盖了这条边界。

源码：`packages/motion-dom/src/value/index.ts` 的 `run`；WAAPI 播放时 `get()` 会读取 `liveValue()`。

```ts
// packages/motion-dom/src/value/index.ts，run，节选
run(startAnimation: StartValueAnimation, onComplete?: VoidFunction) {
  this.stop()
  this.hasAnimated = true

  let isComplete = false
  let animation: MotionValueAnimation | undefined
  // 先声明再赋值，因为动画可能在 startAnimation 返回前就同步完成
  animation = startAnimation(() => {
    isComplete = true
    this.events?.animationComplete?.notify()
    // 只有当前动画才能清空引用；旧动画不能覆盖新动画
    if (this.animation === animation) this.animation = undefined
    onComplete?.()
  })

  if (!isComplete) this.animation = animation
  this.events?.animationStart?.notify()
}
```

一个值同一时刻只被一个动画驱动；中断时必须同步提交当前值，否则 WAAPI 的合成状态与 JS 值会短暂不一致。

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计 | 值对象持有当前动画引用，完成时按引用核对 |
| 必须守住 | 新 `run` 先停旧动画；只有当前动画能清空引用 |
| 迁移实践 | 适用：异步任务可能晚于新任务返回；代价：每个值多一次引用比较；替代：调用方自行取消；测试：旧动画在 `stop()` 内同步完成后再启动第二个动画 |

#### 子系统小结：值与渲染

| 维度 | 内容 |
| --- | --- |
| 分工 | `MotionNode` 负责写，`MotionValue` 负责观察与中断，`VisualElement` 连接 React props 与 DOM |
| 共同保证 | 逐帧更新不经过 React；`animate()` 与组件共享同一份状态 |
| 迁移实践 | 适用：需要命令式与声明式共用值；代价：处理绑定与销毁顺序；替代：直接维护组件 state；测试：卸载后 `nodeStore` 不再持有该元素 |

### 动画执行子系统

#### 组件：动画引擎

**用途与边界**：把 `animateTarget` 解析出的目标、transition 与当前速度变成动画轨道，按能力选择 WAAPI 或 JS 驱动，并返回可等待的播放控制对象。它不解析 React props，也不决定 Presence 的移除时机。

| 入口 | 触发 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| `motion.div animate` | React effect | props 目标与 transition | 逐属性启动动画并写 DOM |
| `animate(element, target)` | 命令式调用 | 元素或选择器、目标 | 播放控制与 DOM 变化 |
| `animate(value, target)` | 单值调用 | `MotionValue` 或数字 | 播放控制对象与值变化 |

```mermaid
flowchart TD
  accTitle: 属性动画的后端选择与回退
  A([目标属性]):::entry --> B[解析关键帧]:::core
  B --> C{可加速且可用}:::core
  C -->|是| D[WAAPI 池]:::async
  C -->|否| E[JS 帧驱动]:::core
  D --> F{创建成功}:::warn
  F -->|是| G[(浏览器动画)]:::external
  F -->|否| E
  E --> H[(值更新)]:::store
```

`animateTarget` 为每个属性取得 `MotionValue`，把 transition 组合好后调用 `value.run(startValueAnimation(...))`；同一调用里的多个值共享一个 `MultiValueRef`，最后由 `MultiValueAnimation` 统一启动。

WAAPI 只是候选路径：可加速属性、DOM 元素、无逐帧回调、无 `repeatDelay`、非 `mirror`、弹簧阻尼不为零等条件同时满足时才会尝试。

源码：`packages/motion-dom/src/animation/animate/multi-value.ts` 的 `resolve` 与 `startValueAnimation`。

```ts
// packages/motion-dom/src/animation/animate/multi-value.ts，resolve，节选
if (
  canAnimateValue &&
  !track.composition &&
  supportsBrowserAnimation(options as any)
) {
  replaceTransitionType(options, keyframesType)
  const timing =
    options.type === keyframesType
      ? (plan.waapi ??= waapiTiming(options, plan.base.ease))
      : waapiTiming(options, plan.base.ease)

  if (track.isStopped || (parent as any).isStopped) return
  if (timing) {
    try {
      return parent.pool(track, value.owner!.current as Element, timing)
    } catch {}
  }
}

// 原生创建失败或条件不满足时，落到 JS 轨道逐帧采样
track.init()
```

单个属性创建 WAAPI 失败时捕获异常并调用 `track.init()`，其余属性继续。代价是原生失败时可能已产生部分副作用，因此只适合幂等的样式写入。

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计 | 先共享时钟，再按轨道选择后端；原生失败落到 JS |
| 必须守住 | 同一调用共享一个时钟；任一轨道失败不影响其他轨道 |
| 迁移实践 | 适用：批量导出、音视频或图表；代价：原生失败需幂等清理；替代：全部走 JS；测试：模拟 `Element.prototype.animate` 抛错，`x`、`opacity` 仍到终值 |

#### 子系统小结：动画执行

| 维度 | 内容 |
| --- | --- |
| 分工 | `animateTarget` 解析目标，`MultiValueAnimation` 管时钟，`ValueTrack` 管单值采样与后端 |
| 共同保证 | 一次调用的多个属性共享时间线；单条轨道失败不拖垮整组 |
| 迁移实践 | 适用：批量动画或数据回放；代价：原生与 JS 两条路径分别验证；替代：全部 JS；测试：模拟 WAAPI 抛错后其余轨道仍完成 |

### 交互与布局子系统

#### 组件：手势与拖拽

**用途与边界**：把手势原语产生的 `PointerEvent` 转成 `PanInfo`，再更新 x/y `MotionValue`；拖拽结束时启动惯性、约束回弹或回原点动画。它不负责布局测量本身，但在拖拽期间会阻塞投影动画。

| 入口 | 触发 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| `drag` prop | 元素上的 `pointerdown` | 指针事件、约束、弹性 | x/y 值更新与 `onDrag` |
| `DragControls.start` | 外部元素触发 | 指针事件、选项 | 复用同一拖拽控制器 |

```mermaid
sequenceDiagram
  accTitle: 拖拽从指针按下到释放的跨组件时序
  participant U as 用户
  participant E as 卡片元素
  participant P as PanSession
  participant C as DragControls
  participant V as MotionValue
  U->>E: pointerdown
  E->>C: start
  C->>P: 创建会话
  P->>P: 注册窗口监听
  U->>P: pointermove
  P->>C: onMove 偏移
  C->>V: set x y
  V-->>E: change 触发渲染
  U->>P: pointerup
  P->>C: onSessionEnd
  C->>V: 启动惯性或回弹
```

`PanSession` 在构造时把监听器挂到 `contextWindow` 的捕获阶段，而不是只挂在元素上；这样即使子元素调用 `stopPropagation()`，手势也能收到 `pointerup`。

移动事件先按帧节流，再在 `pointerup` 前补处理最后一次合并事件，避免快速甩动丢失位移。

源码：`packages/motion-dom/src/gestures/pan/PanSession.ts` 的 `handlePointerUp`。

```ts
// packages/motion-dom/src/gestures/drag/VisualElementDragControls.ts，start/onMove，节选
const onStart = (event: PointerEvent, info: PanInfo) => {
  // 拖拽期间禁止投影节点同时做布局动画，避免两套位移叠加
  this.isDragging = true
  this.resolveConstraints()
  if (this.visualElement.projection) {
    this.visualElement.projection.isAnimationBlocked = true
    this.visualElement.projection.target = undefined
  }
  this.visualElement.animationState?.setActive("whileDrag", true)
}

const onMove = (event: PointerEvent, info: PanInfo) => {
  this.updateAxis("x", info.offset)
  this.updateAxis("y", info.offset)
  // 立即写一次，否则紧随其后的布局重排会读不到最新位置
  this.visualElement.render()
  const { onDrag } = this.getProps()
  if (onDrag) frame.update(() => onDrag(event, info), false, true)
}
```

拖拽中显式 `render()`，释放时用最后速度启动惯性；这防住的是拖拽与布局投影同时改写 transform。`PanSession` 还会跟踪可滚动祖先的滚动偏移并做补偿。

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计 | 元素监听启动、窗口监听维持、释放时交给动画 |
| 必须守住 | 窗口级监听必须清理；拖拽期间阻塞布局动画 |
| 迁移实践 | 适用：手势可能移出元素；代价：多指针与滚动补偿；替代：只在元素上监听；测试：子元素 `stopPropagation()` 后释放仍触发 `onDragEnd` |

#### 组件：布局投影

**用途与边界**：在 React 提交前后测量 DOM 的真实布局，用 transform 把元素从旧位置“投影”到新位置，从而避免动画 `width`、`height` 与 `top`。它不预测布局，也不从 props 推导几何；必须读取浏览器测量值。

| 用法 | 触发条件 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| `layout` | 元素的尺寸或位置变化 | 旧快照、新测量 | 生成 delta 并写入投影 transform |
| `layoutId` | 共享节点出现或离开 | 同一布局标识 | 节点栈交接与跨元素过渡 |
| `LayoutGroup` | 一组节点需要协调 | 组上下文 | 统一命名空间与退出收尾 |

```mermaid
sequenceDiagram
  accTitle: 布局更新前后如何完成快照与投影
  participant R as React
  participant M as MeasureLayout
  participant P as ProjectionNode
  participant D as DOM
  R->>M: getSnapshotBeforeUpdate
  M->>P: willUpdate
  P->>D: 读取旧布局快照
  R->>D: 提交新布局
  R->>M: componentDidUpdate
  M->>P: root.didUpdate
  P->>P: 微任务计算差量
  P->>D: 写入投影 transform
```

`MeasureLayout` 在 DOM 变更前调用 `projection.willUpdate()` 保存旧布局；提交后再由 `componentDidUpdate()` 调用 `root.didUpdate()`，后者把测量与写 transform 排到微任务。

这样同一帧里的读写被拆开，避免读取布局后立刻写入造成强制同步布局。

源码：`packages/framer-motion/src/motion/features/layout/MeasureLayout.tsx` 的 `getSnapshotBeforeUpdate`。

```ts
// packages/framer-motion/src/motion/features/layout/MeasureLayout.tsx，节选
getSnapshotBeforeUpdate(prevProps: MeasureProps) {
  const { layoutDependency, layoutId, drag, isPresent } = this.props
  this.attach()
  const projection = this.node
  if (!projection) return null
  projection.isPresent = isPresent
  this.takeOver = prevProps.layoutId !== layoutId
    ? (projection.willUpdate(), switchLayoutId(projection, layoutId))
    : undefined
  if (drag || prevProps.layoutDependency !== layoutDependency ||
      layoutDependency === undefined || prevProps.isPresent !== isPresent) {
    // 在 React 提交新布局之前保存旧快照
    projection.willUpdate()
  } else this.safeToRemove()
  return null
}
componentDidUpdate() {
  const projection = this.node
  if (projection) {
    this.takeOver?.()
    // 把测量与写入排到微任务，避免同一帧读写交错
    projection.root!.didUpdate()
  }
}
```

旧快照一定早于新布局提交；代价是测量必须等待真实 DOM，SSR 与 JSDOM 无法提供同样的几何结果。

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计 | React 提交前快照、提交后测量、微任务写入 |
| 必须守住 | 快照与提交的顺序；读写分阶段 |
| 迁移实践 | 适用：虚拟列表、表格重排、图表过渡；代价：需要真实布局；替代：直接过渡 `width`、`height`；测试：记录 `willUpdate` 与 `didUpdate` 顺序 |

#### 组件：Presence 与退出

**用途与边界**：`AnimatePresence` 在 React 子树中暂留被移除的 key，等待其 `exit` 动画完成后再提交卸载；它不直接播放动画，而是通过 `PresenceContext` 把“是否仍在场”传给子树。

| 模式 | 行为 | 适用场景 |
| --- | --- | --- |
| `sync` | 进出子节点同时存在 | 默认，多元素交错 |
| `wait` | 先等退出完成再渲染进入 | 单子节点切换 |
| `popLayout` | 退出节点脱离布局流 | 列表重排 |

```mermaid
sequenceDiagram
  accTitle: 退出动画完成后如何安全移除
  participant P as 父组件
  participant A as AnimatePresence
  participant C as PresenceChild
  participant E as ExitFeature
  participant D as DOM
  P->>A: 移除带 key 子节点
  A->>A: 对比 presentKeys
  A->>C: 暂留退出子节点
  C->>E: isPresent 变为 false
  E->>D: 播放 exit 动画
  E-->>C: 退出完成
  C-->>A: onExit 标记
  A->>D: 全部完成后卸载
```

`AnimatePresence` 用 `exitComplete` 记录每个 key 是否完成，用 `exitingComponents` 防止重复回调；`PresenceChild` 把退出参与者登记到 `presenceChildren`，全部完成才触发父级 `onExit`。

如果退出期间组件重新进入，`ExitAnimationFeature` 会比较当前 `exit` Promise 引用，旧 Promise 完成时不会误触发移除。

源码：`packages/framer-motion/src/components/AnimatePresence/index.tsx` 的 `onExit`。

```ts
// packages/framer-motion/src/components/AnimatePresence/index.tsx，onExit，节选
const onExit = () => {
  if (exitingComponents.current.has(key)) return
  if (!exitComplete.has(key)) return

  exitingComponents.current.add(key)
  exitComplete.set(key, true)

  let isEveryExitComplete = true
  exitComplete.forEach((isExitComplete) => {
    if (!isExitComplete) isEveryExitComplete = false
  })

  if (isEveryExitComplete) {
    forceRender?.()
    // 触发重新 diff，避免使用已经过期的 children
    setDiffedChildren([])
    propagate && safeToRemove?.()
    pendingExitComplete.current = onExitComplete
  }
}
```

`onExitComplete` 记录在 ref 中，由 `renderedChildren` 变化的 effect cleanup 触发，因此它在移除提交之后执行。代价是暂留期间布局可能变化。

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计 | key diff + 完成登记 + 提交后回调 |
| 必须守住 | 每个退出 key 只完成一次；重新进入可使旧退出失效 |
| 迁移实践 | 适用：路由切换、通知列表、对话框；代价：暂留占用 DOM；替代：立即卸载；测试：退出中重新插入同一 key，旧 Promise 不删除新节点 |

#### 组件：Scroll 时间线

**用途与边界**：`useScroll` 把滚动位置与进度暴露为 `MotionValue`，并把需要随滚动播放的动画挂到原生时间线或 JS 观察器。它不负责元素是否在视口内，也不决定滚动容器布局。

| 用法 | 调用入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 读取滚动进度 | `useScroll(options)` | 容器、目标、轴、偏移 | 滚动值、进度值与长度值 |
| 订阅滚动 | `scroll(callback)` | 回调与选项 | 随滚动调用，返回清理函数 |
| 驱动动画 | `scroll(animation, options)` | 播放控制与选项 | 原生时间线或 JS 时间更新 |

```mermaid
flowchart TD
  accTitle: useScroll 如何选择原生时间线或 JS 观察
  A([useScroll]):::entry --> B{目标与偏移可映射}:::core
  B -->|是| C[原生时间线]:::async
  B -->|否| D[JS 观察]:::core
  C --> E[WAAPI 动画]:::external
  D --> F[(进度值)]:::store
  F --> G[派生样式]:::core
```

`useScroll` 在浏览器支持且参数可映射时给进度值挂上 `accelerate` 配置：无 `target` 且无 `offset` 时用 `ScrollTimeline`，有 `target` 且 `offset` 可转换时用 `ViewTimeline`；否则回到 JS 的 `scrollInfo`。

ref 尚未挂载时，它用微任务等待，而不是把 `window` 当成默认容器缓存下来。

源码：`packages/framer-motion/src/render/dom/scroll/attach-animation.ts` 的 `attachToAnimation`。

```ts
// packages/framer-motion/src/render/dom/scroll/attach-animation.ts，attachToAnimation，节选
const native =
  canUseNativeTimeline(target) && (target ? !!range : !options.offset)

const stops = [
  animation.attachTimeline({
    get timeline() {
      // 只有 WAAPI 动画才消费原生时间线
      return native ? getTimeline(options) : undefined
    },
    observe: (valueAnimation) => {
      valueAnimation.pause()
      observed.add(valueAnimation)
      stopObserving ||= scrollInfo((info) => {
        observed.forEach((observedAnimation) => {
          // JS 回退路径：按进度直接设置动画时间
          observedAnimation.time =
            observedAnimation.iterationDuration * info[axis].progress
        })
      }, options)
      return () => observed.delete(valueAnimation)
    },
  }),
]
```

`scrollInfo` 聚合同一容器的监听并在测量后通知，防住每个动画各自绑定滚动监听造成的重复测量。代价是原生与 JS 两条路径的更新频率不同。

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心设计 | 能力检测选原生，参数不满足走 JS |
| 必须守住 | ref 未就绪不绑定默认容器；原生时间线只交给 WAAPI |
| 迁移实践 | 适用：视差、进度条、滚动叙事；代价：两条路径分别测试；替代：监听 `scroll` 手动计算；测试：ref 延迟挂载不提前绑定 `window` |

#### 子系统小结：交互与布局

| 维度 | 内容 |
| --- | --- |
| 分工 | 手势产值，投影写 transform，Presence 管退出，Scroll 接时间线 |
| 共同保证 | 输入、布局、退出、滚动围绕同一节点协作，不互相覆盖 |
| 迁移实践 | 适用：多类交互共存；代价：明确阻塞与清理责任；替代：各功能直接改 DOM；测试：同时触发拖拽、重排与退出，投影阻塞、退出后卸载、监听释放 |

## 核心运行链路

### 主链路：React 挂载到样式可见

```mermaid
sequenceDiagram
  accTitle: React 卡片从挂载到样式提交的主链路
  participant U as 应用
  participant M as 组件工厂
  participant V as VisualElement
  participant A as Feature 状态
  participant E as 动画引擎
  participant D as 页面样式
  U->>M: 渲染 motion.div
  M->>V: 创建并挂载
  V->>A: 注册动画特性
  A->>E: animateChanges
  E->>E: 解析并选择后端
  E-->>V: MotionValue 变化
  V->>D: 批量写入样式
  D-->>U: 位移可见
```

入口是 `motion.div` 的首次渲染：组件工厂返回缓存组件，`useVisualElement` 在客户端创建并挂载 `VisualElement`，布局 effect 调用 `updateFeatures()` 注册 `AnimationFeature`。

随后 effect 调用 `animationState.animateChanges()`，把 `initial` 与 `animate` 解析为目标；`animateTarget` 逐属性启动动画，值变化经 `MotionNode` 批量写入 DOM。

这条链路里有两个提交点：React 提交 DOM 与 `VisualElement` 的帧末 flush。前者决定节点何时可测，后者决定样式何时可见；二者之间通过 `MotionValue` 与节点绑定解耦，所以 React 不需要等待动画完成。

```ts
// packages/framer-motion/src/motion/utils/use-visual-element.ts，节选
useIsomorphicLayoutEffect(() => {
  if (!visualElement) return
  // 先挂载 Feature，再让节点排程首帧渲染
  visualElement.updateFeatures()
  visualElement.scheduleRenderMicrotask()
})

useEffect(() => {
  if (!visualElement) return
  // props 已提交，开始把目标解析为动画
  visualElement.animationState?.animateChanges()
})
```

### 失败与恢复：WAAPI 不可用或创建失败

```mermaid
sequenceDiagram
  accTitle: WAAPI 创建失败后的回退时序
  participant E as 动画引擎
  participant W as WAAPI
  participant J as JS 驱动
  participant V as MotionValue
  E->>W: 尝试原生动画
  W-->>E: 不可用或抛错
  E->>J: 初始化轨道
  J->>J: 逐帧采样
  J->>V: 写入中间值
  J-->>E: 完成
```

当 `supportsBrowserAnimation` 返回 false，或 `parent.pool()` 创建原生动画抛错时，`resolve` 会落到 `track.init()`，由 JS 轨道继续采样。

失败不会冒泡到调用方，控制对象仍可用于等待或停止；但异常前已经启动的 WAAPI 轨道若产生副作用，清理责任仍在动画引擎。

```ts
// packages/motion-dom/src/animation/MultiValueAnimation.ts，ValueTrack.init，节选
init() {
  this.resolver = undefined
  if (this.isStopped) return
  this.isReady = true

  // WAAPI 创建失败后，resolve 会落到这里初始化 JS 轨道
  initTrack(this, this.canAccelerate)
  this.parent.onTrackReady(this)
}
```

### 生命周期：动画所有权与替换

```mermaid
stateDiagram-v2
  accTitle: 一次动画从启动到替换的生命周期
  [*] --> 空闲
  空闲 --> 运行中: run 启动
  运行中 --> 运行中: run 抢占
  运行中 --> 已完成: 动画完成
  运行中 --> 已停止: stop 或 jump
  已完成 --> 运行中: 新目标
  已停止 --> 运行中: 新目标
  运行中 --> 已销毁: destroy
  已完成 --> [*]
  已停止 --> [*]
  已销毁 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 | 初始或停止后 | 无当前动画，`get()` 返回当前值 | `run()` 启动新动画 |
| 运行中 | `run()` 成功注册 | 同一时刻只有一个动画驱动该值 | `stop()`、`jump()`、再次 `run()` |
| 已完成 | 动画完成回调 | 只有当前动画引用能清空自己 | 以新目标再次 `run()` |
| 已停止 | `stop()` 或 `jump()` | 旧动画完成不得清掉新动画 | 以新目标再次 `run()` |
| 已销毁 | `destroy()` | 清空监听、停止动画、移除依赖 | 不再使用该值 |

这张状态图是分析用的抽象，源码里没有“已停止”字段；它对应 `animation` 引用被清空。==判断是否仍被驱动，应看 this.animation 的引用，而不是只看 Promise 是否完成==。

## 关键机制与设计取舍

### 机制：单一节点上的帧批处理

读图目标：看清 React 提交与动画帧为什么可以各自推进，却仍写同一个 DOM 元素。

```mermaid
sequenceDiagram
  accTitle: 组件渲染与动画帧如何解耦
  participant R as React
  participant V as VisualElement
  participant M as MotionValue
  participant F as 帧循环
  participant D as DOM
  R->>V: 提交 props
  V->>V: 更新 latestValues
  M->>V: change 事件
  V->>F: 排程本帧写入
  F->>V: flush
  V->>D: 写 transform
```

`VisualElement` 只在 React 提交时更新 props 与绑定；进入动画后，`MotionValue` 的变化直接触发节点的写函数，由 `frame.render` 统一 flush。

`MotionNode` 的 `getBatch` 把同一帧的节点收集到一个批次，`flush()` 逐个执行，避免每个节点单独调度一个回调。

```ts
// packages/motion-dom/src/node/MotionNode.ts，getBatch 与 flush，节选
const batches = new Map<Schedule, Batch>()

function getBatch(step: Schedule) {
  let batch = batches.get(step)
  if (!batch) {
    const created: Batch = {
      nodes: [],
      flush: () => {
        const { nodes } = created
        created.nodes = []
        for (let i = 0; i < nodes.length; i++) nodes[i].flush()
        // flush 期间新排入的节点留到下一帧，避免同帧无限循环
        created.nodes.length && step(created.flush)
      },
    }
    batches.set(step, (batch = created))
  }
  return batch
}
```

```mermaid
flowchart TD
  accTitle: 帧批处理如何用延迟写入换一致性
  N0["变化"]
  N1["收集变化"]
  N2["统一写DOM"]
  N3["样式计算"]
  N4["立刻读布局"]
  N5["显式 render()"]
  N6["拖拽 onMove"]
  N0 -->|"先收集"| N1
  N1 -->|"帧末统一写入"| N2
  N2 -->|"减少重复"| N3
  N4 -->|"必须"| N5
  N6 -->|"显式调用"| N5
```

关键取舍是“用帧换一致性”：先收集变化再统一写 DOM，能减少重复样式计算；代价是写入延迟到帧末，立刻读布局必须显式 `render()`。Motion 在拖拽 `onMove` 里显式调用 `visualElement.render()`，正是为此。

### 机制：共享时钟与双后端调度

读图目标：看清一次 `animate()` 的多个属性如何共享时间线，以及 WAAPI 失败后由谁接手。

```mermaid
sequenceDiagram
  accTitle: 一次多属性动画如何共享时钟并选择后端
  participant V as 目标值
  participant R as 多值动画
  participant T as ValueTrack
  participant W as WAAPI
  participant J as JS 驱动
  V->>R: run 启动
  R->>T: 添加轨道
  T->>T: 解析关键帧
  alt 可加速
    T->>W: 池化播放
  else 回退
    T->>J: 逐帧采样
  end
  W-->>T: 完成事件
  J-->>T: 完成事件
  T->>V: 写入终值
```

`animateTarget` 为一次调用创建 `MultiValueRef`，所有属性共用同一个 `MultiValueAnimation`；`ValueTrack` 只保存各自的 keyframes、generator 与延迟，时间由共享动画统一推进。

同一元素的多个可加速属性还会被 `pool()` 合并进一个 WAAPI 动画，减少浏览器启动成本。

```ts
// packages/motion-dom/src/animation/waapi/supports/waapi.ts，supportsBrowserAnimation，节选
export function supportsBrowserAnimation(options) {
  const { motionValue, name, repeatDelay, repeatType, damping, keyframes } =
    options
  const isAccelerated = Boolean(name && acceleratedValues.has(name))

  // 大多数属性无法加速，先看属性名，避免访问元素
  if (!isAccelerated && !(name && colorProperties.has(name))) {
    return false
  }

  const subject = motionValue?.owner?.current
  if (!(subject instanceof HTMLElement) && !(subject instanceof SVGElement)) {
    return false
  }

  return (
    supportsWaapi() &&
    (isAccelerated || hasBrowserOnlyColors(keyframes)) &&
    !repeatDelay &&
    repeatType !== "mirror" &&
    damping !== 0 &&
    canAccelerateOptions(options, name === "transform")
  )
}
```

WAAPI 不是“属性是 transform 就走”。`onUpdate`、`transformTemplate`、`repeatDelay`、`mirror`、零阻尼、非 DOM owner 都会让它退回 JS；浏览器独有颜色格式会被强制送到 WAAPI。::warning[WAAPI 不保证逐帧回调，依赖每帧 onUpdate 的逻辑须留在 JS 路径]。

### 机制：优先级状态层与退出交接

读图目标：看清“高优先级状态覆盖低优先级”如何与“退出完成才卸载”配合。

```mermaid
flowchart TD
  accTitle: 退出状态如何压过手势状态并完成交接
  A([卡片移出列表]):::entry --> B[AnimatePresence 暂留]:::core
  B --> C[ExitFeature 激活 exit]:::core
  C --> D{exit 占用键}:::core
  D -->|是| E[高优先级覆盖]:::warn
  D -->|否| F[启动退出动画]:::ok
  E --> F
  F --> G[全部子节点完成]:::core
  G --> H[提交卸载]:::ok
```

`variantPriorityOrder` 的反序扫描让 `exit` 先占用键，`whileDrag`、`whileTap` 等状态不能覆盖它。

`ExitAnimationFeature` 把 `setActive("exit", true)` 返回的 Promise 保存为 `this.exit`，完成时先比较引用，再通知 presence；优先级解决目标冲突，引用比较解决重入竞态。

```ts
// packages/framer-motion/src/motion/features/animation/exit.ts，update，节选
const exit = (this.exit = animationState.setActive("exit", true))

if (onExitComplete) {
  exit.then(() => {
    // 退出期间重新进入时 this.exit 已被重置，旧 Promise 不能触发移除
    if (this.exit !== exit) return
    this.exit = true
    onExitComplete(this.id)
  })
}
```

如果卡片在退出期间重新进入，`update()` 会看到 `isPresent` 为 true，调用 `setActive("exit", false)` 并清空 `this.exit`；旧 Promise 完成时引用不相等，直接返回。旧回调不会误删新节点。

## 实践建议与设计启示

### 最小接入与运行边界

```mermaid
flowchart TD
  accTitle: 最小接入需要哪些文件和依赖
  A([安装 motion]):::entry --> B[package.json]:::store
  B --> C[App.tsx]:::core
  C --> D[motion.div]:::core
  D --> E[浏览器 DOM]:::external
```

最小接入只需要一个依赖和一个 React 组件文件；不需要额外服务、配置文件或构建插件。`motion` 包把 React 入口、动画引擎和 DOM 工具组合起来，React 由宿主应用提供。

```json
{
  "dependencies": {
    "motion": "^15.0.3",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  }
}
```

上面的 `dependencies` 是最小依赖集合；版本按仓库基线给出，实际项目可按所用 React 版本调整。

```bash
npm install motion
```

```tsx
// App.tsx，最小可运行示例
"use client"

import { AnimatePresence, motion } from "motion/react"

export function TaskCard({ visible }: { visible: boolean }) {
  return (
    <AnimatePresence>
      {visible && (
        <motion.article
          key="task"
          layout
          drag="x"
          dragConstraints={{ left: 0, right: 160 }}
          initial={{ opacity: 0, x: 0 }}
          animate={{ opacity: 1, x: 120 }}
          exit={{ opacity: 0, x: 160 }}
          transition={{ type: "spring", bounce: 0.2 }}
        />
      )}
    </AnimatePresence>
  )
}
```

```mermaid
flowchart TD
  accTitle: Motion 应用的构建与浏览器运行边界
  subgraph BUILD[构建阶段]
    Src[React 源码]:::entry --> Bundle[静态 JS 产物]:::store
  end
  subgraph PAGE[浏览器页面]
    React[React 应用]:::core
    Motion[Motion 运行时]:::core
    Host[(DOM 与 WAAPI)]:::external
  end
  Bundle --> React --> Motion --> Host
```

部署边界只有“构建产物”和“浏览器页面”两层：构建阶段把 `motion` 打进静态 JS，浏览器加载后由 React 应用调用 Motion 运行时，运行时直接操作 DOM 与 WAAPI。

没有 Motion 服务端，也没有数据库；SSR 只输出初始静态样式，动画在客户端发生。

### 选型决策

```mermaid
flowchart TD
  accTitle: 何时选择 Motion 或浏览器原生能力
  A([需要界面动画]):::entry --> B{需要手势或布局}:::core
  B -->|是| C[Motion]:::ok
  B -->|否| D{只做单次过渡}:::core
  D -->|是| E[CSS 过渡]:::ok
  D -->|否| F{整页快照切换}:::core
  F -->|是| G[View Transitions]:::ok
  F -->|否| H[Web Animations]:::ok
```

这是一张工程选型图，不是源码行为图：需要拖拽、布局投影、退出编排或弹簧中断时，Motion 的一体化抽象能省去大量状态管理；只有单次 hover/fade 时，CSS 过渡更轻；需要整页快照切换且能接受不可中断时，View Transitions 更合适；单元素关键帧可直接用 WAAPI。

### 排障路径

```mermaid
flowchart TD
  accTitle: 三类常见症状的排查路径
  A([动画表现异常]):::entry --> B{哪类现象}:::core
  B -->|不执行| C[检查运行环境]:::warn
  B -->|布局跳变| D[检查布局条件]:::warn
  B -->|退出卡住| E[检查 key 与回调]:::warn
  C --> F[浏览器 E2E 验证]:::ok
  D --> G[检查 display 与重渲染]:::ok
  E --> H[检查 usePresence]:::ok
```

排障时按症状分流：动画不执行，先检查是否在无 WAAPI 的 JSDOM 中运行，再用浏览器 E2E 验证；布局跳变，检查 `display: inline`、是否重渲染、是否需要 `layoutScroll`；退出卡住，检查稳定 `key` 与 `safeToRemove`。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 高频动画不能触发 React 重渲染 | 把逐帧值放在框架外的节点对象里，按帧批量写 | 新框架可能没有 `getSnapshotBeforeUpdate`，需找等价的提交前钩子 | 记录渲染次数，动画期间应保持为 0 |
| 一个元素只能有一套动画值 | 用 `WeakMap` 或节点注册表保证每元素一个节点 | 多窗口、多文档要按 `ownerDocument` 隔离节点表 | 同一元素先 `animate()` 再挂载组件，断言值对象相同 |
| 一个值同一时刻只能有一个动画 | `run()` 先停旧动画，完成回调按引用核对 | 分布式任务要用版本号或租约替代对象引用 | 旧任务晚于新任务返回，断言旧写入被拒绝 |
| 布局测量必须在 DOM 变更前发生 | 提交前快照、提交后测量、微任务写入 | 非 React 框架需在 DOM 更新前后各留一个钩子 | 重排时记录快照与测量顺序，旧几何必须早于新布局 |
| 退出动画完成前不能卸载 | 完成登记与提交卸载分离，重入使旧回调失效 | 路由库可能自行卸载，需要把暂留交给路由层 | 退出中重新进入，断言旧 Promise 不删除新节点 |
| 原生动画失败不能拖垮整组 | 先共享时钟，再按轨道选择后端并捕获失败 | 其他平台的原生动画 API 错误模型不同，需定义幂等清理 | 模拟原生 API 抛错，断言其余轨道与终值仍正常 |

## 参考来源

### 相关高星 GitHub 仓库

- [pmndrs/react-spring](https://github.com/pmndrs/react-spring)：弹簧物理优先的 React 动画库，可与 Motion 的混合时钟和后端选择对照阅读。
- [popmotion/popmotion](https://github.com/popmotion/popmotion)：函数式动画与弹簧、关键帧生成器实现，可与 Motion 的生成器与轨道设计对照阅读。
- [motiondivision/motion-vue](https://github.com/motiondivision/motion-vue)：Motion 的官方 Vue 集成，可观察同一套混合引擎如何接入另一套框架生命周期。

### 相关深度文章与官方资料

- [Motion 官方文档：React motion component](https://motion.dev/docs/react-motion-component)：核对 `motion` 组件的 props、SSR 输出、自定义组件与性能承诺。
- [Motion 官方文档：animate()](https://motion.dev/docs/animate)：核对 JS API、混合引擎、播放控制与 `onUpdate` 的行为边界。
- [Motion 官方文档：Layout animation](https://motion.dev/docs/react-layout-animations)：核对 FLIP 思路、`layoutId`、共享布局与 View Transitions 的取舍。
- [MDN：Web Animations API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Animations_API)：核对 WAAPI 的时间线、`Element.animate()` 与动画控制接口。
