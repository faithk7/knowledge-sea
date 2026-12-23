---
slug: meowsora-bloub-svg-avatar-runtime
title: Bloub 源码导读：可采样、可中断的 SVG 头像动画运行时
summary: 拆解 Bloub 如何用纯时间采样引擎、共享播放时钟、纹理资源闸门与五套薄适配器，构建可中断、可服务端渲染的 SVG 与 Plush 头像。
topics:
- open-source
tags:
- architecture
- runtime
- animation
- react
- avatar
language: zh
status: published
access: free
published_at: 2026-12-23T08:12:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/meowsora/bloub
  references: []
  generated_at: 2026-12-23T08:39:04.202Z
---

## 核心结论

Bloub 把“头像怎么动”和“什么时候画”拆开：`BotEngine` 只接收秒数与配置，返回一份 `BotFrame`；播放器持有唯一时钟、调度、指针追踪和回调重排。

==同一次采样只由时间决定，异步结果只有在仍是当前请求时才能提交。== 这条不变量让首帧能在 Node 中计算，让冻帧可重现。

`BotEngine` 的**径向轮廓**、`createPlayer` 的**播放运行时**和 Plush 的**最新请求胜出**，分别守住几何、时间与资源三条边界。::success[保留引擎实例，用同一个时间点重复调用 sample(t)，应得到相同的路径与眼睛矩阵]

五套框架包只是薄适配器：Vanilla 管理 SVG 所有权，React 与 Vue 渲染原生节点，Solid 与 Svelte 保留根节点后委托给 DOM 渲染器。

## 背景

Bloub 是 meowsora 维护的动画头像库，仓库提供 Vanilla、React、Vue、Solid 与 Svelte 五套包，每套又分平面 `BloubBot` 和带纹理的 `PlushBot`。本导读核对 `main` 分支提交 `83cfdbc`。

它要解决的不是“画一个 SVG”。聊天助手空闲时要跟随指针，思考时要变成三点，回复到达时要弹出徽标；服务端还要先给出一帧，Plush 的 WebP 慢加载或动画连续被打断时都不能闪烁跳变。

上游把形状测成径向轮廓，并证明 `engine.sample(t)` 可以脱离框架；Bloub 补上浏览器播放、纹理加载、颜色染色、WebGL 过渡与多框架接入。**几何采样**与**呈现调度**因此被刻意拉开。

## 深入分析

```mermaid
flowchart TD
  accTitle: 状态到一帧的展开路径
  N0["应用状态如何变成一帧"]
  N1["分层与职责"]
  N2["六个组件"]
  N3["三条运行链路"]
  N4["三项可复用机制"]
  N0 -->|先看| N1
  N1 -->|再拆| N2
  N2 -->|随后追踪| N3
  N3 -->|最后抽出| N4
```

下面沿“应用状态如何变成一帧”的真实路径展开：先看分层与职责，再拆六个组件，随后追踪三条运行链路，最后抽出三项可复用的机制。源码事实与设计推断在文中分别标注。

## 系统全景

设想一个客服聊天页：助手空闲时，幽灵头像跟随鼠标；请求发出后切到 `thinking`，头像变成三点；回复到达后切到 `notify`，出现蓝色徽标。页面还要在服务端输出首帧，避免水合前出现空洞。

约束有三条：SSR 没有 DOM 和动画循环；指针与 `requestAnimationFrame` 只在浏览器存在；Plush 的 WebP 可能延迟、失败或被连续替换。系统要在这些约束下，对同一个 `state` 给出可重复的几何结果。

```mermaid
flowchart TD
  accTitle: Bloub 从应用状态到头像像素的组件边界
  subgraph L1[接入层]
    A([应用状态]):::entry --> B[框架适配器]:::core
  end
  subgraph L2[核心层]
    B --> C[播放运行时]:::core
    C --> D[几何引擎]:::core
    C --> E[SVG 渲染器]:::core
  end
  subgraph L3[纹理层]
    B --> F[Plush 播放器]:::core
    F --> C
    F --> G[(纹理资源层)]:::store
  end
  G --> H[浏览器能力]:::external
  E --> H
```

业务依赖单向指向内核：应用只认识适配器，适配器把属性交给播放器；只有播放器调用引擎并订阅帧，只有渲染器与纹理层越过边界访问 DOM、Canvas 与 WebGL。Plush 没有另造时钟，而是把纹理状态折回同一份核心播放器配置。

因此换框架不会改变引擎行为，换渲染目标也不必重写形变逻辑。**边界越靠内，状态越少**：引擎不持有定时器，播放器不持有图片，纹理层不决定最终 SVG 结构。

| 子系统 | 主要功能 | 组件与入口 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 接入层 | 属性合并、挂载、卸载 | `BloubBot`、`PlushBot`、`usePlayer` | 应用、框架 | props 到播放器实例 | 根 SVG、订阅、面板生命周期 | `packages/vanilla/src/components/BloubBot.ts`、`packages/react/src/components/runtime.ts` |
| 核心层 | 状态、形状、表情与眼睛采样 | `BotEngine` | 播放器、自定义渲染器 | state 与 time 到 `BotFrame` | `cur`、`prev`、morph、look | `packages/core/src/engine/engine.ts` |
| 核心层 | 时钟、周期、回调和指针 | `createPlayer` | 适配器、Plush 播放器 | 属性与 RAF 到帧和事件 | `clock`、`index`、`elapsed`、`revision` | `packages/core/src/runtime/player.ts` |
| 核心层 | 帧率分组与同频调度 | `subscribeFrames` | 播放器 | fps 到 tick | 模块级 cadence 表 | `packages/core/src/runtime/scheduler.ts` |
| 核心层 | SVG 生成、遮罩与差量写入 | `renderAvatar`、`patch` | 适配器、播放器 | frame 与 props 到 SVG 节点 | 节点树、`uid`、错误监听 | `packages/core/src/runtime/render.ts`、`packages/core/src/dom/svg.ts` |
| 纹理层 | 角色与颜色解析、状态映射、过渡 | `createPlushPlayer` | 适配器 | props 到 `PlushFrame` | `change`、`fallback`、`status` | `packages/plush/src/player.ts`、`packages/plush/src/appearance.ts` |
| 纹理层 | 请求竞争、眼睛贴图、染色、WebGL | `createResources`、`transitionFrame`、`createWarp` | Plush 播放器 | 纹理键与进度到图片或画布 | `pending`、`result`、缓存、GL 上下文 | `packages/plush/src/resources.ts`、`packages/plush/src/transition.ts`、`packages/plush/src/warp.ts` |

这样切分是因为四类变化原因不同：姿态公式、交互调度、素材加载与框架生命周期。合并引擎与播放器会让 SSR 伪造时钟；把 Plush 并入核心会让平面入口带上纹理；让适配器自己驱动引擎，五套实现的暂停与回调顺序迟早分叉。

::principle[依赖只能向内，状态尽量留在最了解它的层]

**设计与实践｜系统级**

- 核心设计：帧计算与帧提交分离，渲染目标只读不可变帧。
- 可迁移：先定义无宿主采样函数，再让宿主持有时间与调度；适用于图表、地图与数字人。
- 代价：每帧多一份帧描述；更简单的替代是直接在 DOM 回调中重算。
- 最小契约：同一输入得到同一帧。
- 边界测试：采样 `t` 后暂停再恢复，`t` 处的路径必须不变。

## 核心组件逐一拆解

```mermaid
flowchart TD
  accTitle: 组件拆解说明什么
  N0["六个组件"]
  N1["承担责任"]
  N2["触发方式"]
  N3["状态变化"]
  N4["失败接管"]
  N0 -->|先说明| N1
  N1 -->|再展示| N2
  N2 -->|再展示| N3
  N3 -->|再展示| N4
```

六个组件分属三层。每个组件先说明它替谁承担责任，再展示触发方式、状态变化与失败接管。

### 子系统：集成层

集成层不实现动画，它只解决“宿主什么时候挂载、什么时候更新、什么时候清理”。各框架的响应式系统不同，但最终都要把一份完整属性交给共享播放器。

#### 组件：框架适配器

用途是把框架 props 变成播放器可消费的完整配置，并把根 SVG 的生命周期交给正确的所有者。**适配器拥有宿主绑定，播放器拥有播放状态**，两者在 `mount(element)` 处交接。

主要用法有五种，触发条件都是组件挂载或属性变化，差别在根节点归属与更新通道：

| 适配器 | 入口 | 根 SVG 归属 | 更新方式 | 需要守住的约束 |
| --- | --- | --- | --- | --- |
| Vanilla | `new BloubBot({ target })` | 适配器创建并追加 | `update` 合并，`destroy` 移除 | 显式 `undefined` 才重置字段 |
| React | `<BloubBot />` | React 创建原生节点 | `useSyncExternalStore` 订阅帧，`useLayoutEffect` 更新播放器 | `getSnapshot` 返回缓存帧，避免无限重渲染 |
| Vue | `<BloubBot />` | Vue 渲染 VNode | `watch` 更新，`shallowRef` 接帧 | 多个 Vue 应用要避免 `uid` 冲突 |
| Solid | `<BloubBot />` | Solid 保留根节点 | 根节点挂载后，子树交给 DOM 渲染器 | 水合时必须保留同一节点 |
| Svelte | `<BloubBot />` | Svelte snippet 保留根节点 | `bind:this` 取根，属性更新时转发 | 根节点移除可能早于首次挂载回调 |

```mermaid
flowchart TD
  accTitle: 五种适配器如何汇入同一播放器
  A([应用组件]):::entry --> B[框架绑定]:::core
  B --> C[共享播放器]:::core
  B --> D[宿主 SVG]:::external
  E([服务端渲染]):::core --> F[/SVG 字符串/]:::core
  F --> D
  C --> G[几何引擎]:::core
```

两条边分别对应客户端与服务端：前者经适配器进入播放器并挂到宿主 SVG，后者直接输出 SVG 字符串再交给宿主。适配器不复制状态机，只交接根节点。

卸载时适配器切断订阅，所以 `onStateChange` 里同步卸载也不会留下悬挂监听；`disconnect` 到 `mount` 之间的安全窗口则接住首次回调早于挂载返回的情况。

`packages/react/src/components/runtime.ts` 中的 `usePlayer` 展示了最短的桥接方式；注释为讲解补充：

```ts
function usePlayer<Props extends PlaybackOptions, Frame>(props: Props, player: Player<Props, Frame>) {
  const { element, attach } = useElement<SVGSVGElement>()
  // 订阅外部帧存储；快照必须稳定，否则每次渲染都会得到新对象。
  const frame = useSyncExternalStore(player.subscribe, player.frame, player.frame)
  const frozen = props.frozenAt !== undefined

  // 属性变化只更新播放器，不重建已有播放时钟。
  useLayoutEffect(() => player.update(props), [player, props])
  useLayoutEffect(() => player.mount(element.current!), [player, element])
  useLayoutEffect(() => {
    if (!frozen) {
      return player.observe(element.current!)
    }
  }, [player, element, frozen])

  return { element, attach, frame }
}
```

这里没有把时钟放进 React state，父组件重新渲染不会重置动画。`getSnapshot` 直接使用播放器缓存的 `currentFrame`，满足 `useSyncExternalStore` 对快照引用的要求。

`observe` 只在非冻结时注册，冻结预览不会因为可见性观察而多挂一层循环。

::warning[适配器若自行创建订阅却在卸载时忘记释放，离屏暂停与 RAF 取消都会失效]

**设计与实践｜组件**

- 核心设计：宿主拥有存在期，播放器拥有运行期。
- 可迁移：把 Canvas、音视频或地图嵌入多框架时，只让适配器接触宿主生命周期。
- 代价：适配器要处理各框架的水合与调度差异；更简单的替代是只维护一个框架。
- 最小契约：`mount` 返回幂等清理函数。
- 边界测试：子组件在首次 `onStateChange` 中卸载后，再调用 `seek` 不应改变任何 SVG 节点。

**设计与实践｜集成层**

- 核心设计：五套宿主收敛到同一个 `Player` 接口，框架层只拥有节点，不拥有动画时间。
- 可迁移：多框架组件库把节点生命周期留在适配器，核心只暴露可订阅的 `Player`。
- 代价：每个框架都要验证服务端输出和 ref 语义；更简单的替代是只提供 Web Component。
- 最小契约：根节点只被一个所有者释放。
- 边界测试：React 严格模式重复挂载后只保留一个 RAF 订阅。

### 子系统：核心动画层

核心层包含几何引擎、播放运行时和 SVG 渲染器。它们共同保证一件事：任意时刻的可见结果都可以由时间和最后接受的请求重建。

#### 组件：几何引擎

`BotEngine` 解决的是“给定状态、形状、表情、视线和时间，返回什么”。它不读系统时钟，不访问 DOM，也不发请求。

调用方把秒数传进来，得到身体路径、眼睛矩阵、粒子、轨道与徽标；因此同一套引擎在浏览器、Node 测试和 SSR 中都能运行。

主要用法是：`setState` 切换动作并启动过渡，`setShape` 与 `setExpression` 替换轮廓和基础脸，`setLook` 叠加视线，`sample` 取帧，`quiet` 判断是否安定。

```mermaid
flowchart TD
  accTitle: 一次采样如何生成帧描述
  N0["采样"]
  N1["姿态混合"]
  N2["轮廓与眼睛"]
  N3["帧描述"]
  N4["过渡记录"]
  N0 -->|进入姿态混合| N1
  N1 -->|生成轮廓与眼睛| N2
  N2 -->|形成帧描述| N3
  N0 -->|写入过渡记录| N4
```

一次采样沿“姿态混合 → 轮廓与眼睛 → 帧描述”前进，副作用只写在引擎自己的过渡记录里，不落到输出帧上：

```mermaid
flowchart TD
  accTitle: 一次采样如何从状态时间变成可用帧
  A[/状态与时间/]:::entry --> B[混合状态姿态]:::core
  A --> C[混合径向轮廓]:::core
  B --> D[透视投影眼睛]:::core
  C --> D
  C --> E[[生成身体路径]]:::core
  D --> F[/BotFrame/]:::ok
  E --> F
  F --> G[SVG 或几何调用方]:::external
```

`blendedPose` 先取目标状态在 `posePhase` 处的姿态，再由 `prev` 与 `tCur` 构造来源姿态，按 `morph` 时长缓动。`blendPose` 同时混合轮廓、眼睛、粒子与轨道；被中断时，`origin` 优先返回冻结的起始姿态。

身体路径按需惰性计算：`bodyPath` 是 getter，只有渲染器读取时才把轮廓点转成闭合路径。眼睛先比较深度决定可见性，再按轮廓角度拟合偏移；`RenderedEye.matrix` 已把位置、旋转和缩放合成一个 SVG 矩阵。

从类型看，引擎只依赖 `BotExpression`、`Silhouette`、`Pose` 等值对象；播放器依赖 `Player` 接口，而 `PlushProps` 与 `AvatarProps` 共享 `PlaybackOptions`。下面把 TypeScript 接口映射为 UML 接口，把 `createPlayer` 的依赖画成虚线：

```mermaid
classDiagram
  accTitle: 引擎类型与播放器接口的所有权关系
  class PlaybackOptions {
    <<interface>>
    +paused
    +frozenAt
    +follow
  }
  class AvatarProps {
    <<interface>>
    +shape
    +expression
    +state
    +cycle
  }
  class PlushProps {
    <<interface>>
    +character
    +transition
    +assetBase
  }
  class Player {
    <<interface>>
    +frame()
    +update()
    +mount()
    +observe()
  }
  class BotEngine {
    -cur
    -prev
    -tCur
    -turnOffset
    +setState()
    +setShape()
    +setExpression()
    +setLook()
    +sample()
  }
  class BotFrame {
    +bodyPath
    +bodyAlpha
    +eyes
    +dots
    +arcs
  }
  class PlushFrame {
    +view
    +frame
  }
  PlaybackOptions <|-- AvatarProps
  PlaybackOptions <|-- PlushProps
  Player ..> BotEngine : 采样
  BotEngine ..> BotFrame : 生成
  PlushFrame *-- BotFrame : 持有
```

图中 `PlaybackOptions` 被 `AvatarProps` 与 `PlushProps` 继承，即两个 `extends PlaybackOptions`；`Player ..> BotEngine` 对应 `createPlayer` 调用 `engine.sample`，`PlushFrame *-- BotFrame` 对应 `createPlushPlayer` 返回的 `{ view, frame }`。

`PlushFrame` 的组合关系来自它同时保存 `view` 和 `frame`，纹理外观与几何姿态必须成对读取。类型系统保证共享字段不漏，但**不能保证时间合法**：`setLook` 用 `Number.isFinite` 拒绝 `NaN`，`blockAt` 对空周期兜底，`setState` 对同状态直接返回。

`packages/core/src/engine/engine.ts` 的 `setState` 是状态交接的核心；注释已翻译：

```ts
  setState(id: StateId, now: number, posePhase = 0) {
    if (id === this.cur) {
      return
    }

    const current = STATE_BY_ID.get(this.cur)!
    const next = STATE_BY_ID.get(id)!
    const interrupted = this.prev !== null && now - this.tCur < current.morph
    // 过渡未完成时先冻结可见帧，后续从这一帧重定基，避免回跳。
    this.frozenStart = interrupted ? this.blendedPose(now) : null
    this.frozenOffset = interrupted ? this.blendedOffset(now, this.lookAtTime(now)) : null

    if (this.frozenStart) {
      // 退场特效之后只会继续淡出，先丢掉已经不可见的项。
      this.frozenStart.arcs = this.frozenStart.arcs.filter((arc) => arc.opacity > VISIBLE)
      this.frozenStart.dots = this.frozenStart.dots.filter((dot) => dot.opacity > VISIBLE)
    }

    // 最短旋转只在入口选一次，两个端点都可继续越过半圈。
    const source =
      this.frozenStart?.sil.rot ?? rotationAt(this.cur, Math.max(0, now - this.tCur + this.posePhase))
    const target = rotationAt(id, Math.max(0, posePhase))
    this.turnOffset = TAU * Math.round((source - target) / TAU)

    this.prev = this.cur
    this.tPrev = this.tCur
    this.previousPosePhase = this.posePhase
    this.posePhase = posePhase
    this.cur = id
    this.tCur = now
```

`interrupted` 只在本段过渡尚未结束时成立；`frozenStart` 保存的是**已经混合后的可见姿态**，所以新过渡不会跳回旧状态。旋转方向在入口固定后不再重算，避免跨过半圈时突然反转。

**设计与实践｜组件**

- 核心设计：动画是“随时间求值的纯函数”，中断时对可见帧重定基。
- 可迁移：图表、地图标记或需要冻帧回放的场景都可保留 `sample(t)` 与重定基。
- 代价：必须保留来源姿态和权重；更简单的替代是每帧直接重算目标状态。
- 最小契约：`sample(t)` 不推进内部时间，早于切换时刻也能重建姿态。
- 边界测试：过渡中途中止后立刻采样，路径和眼睛矩阵应连续且无新增跳变。

#### 组件：播放运行时与帧调度

播放器负责把“应用的一次状态变化”变成“浏览器中的一串帧”。每个头像有自己的时钟、块下标、块内耗时、修订号和预览状态；不同头像共享按 `fps` 分组的调度器，而不是同一个时钟。

播放器有活跃、休眠、离屏和销毁几种可观察的调度状态。下图把 `paused`、`autoPause` 与 `IntersectionObserver` 合并为生命周期视图：

```mermaid
stateDiagram-v2
  accTitle: 播放器从挂载到销毁的调度状态
  [*] --> 未挂载
  未挂载 --> 活跃: mount
  活跃 --> 休眠: 暂停且稳定
  休眠 --> 活跃: 请求重绘
  活跃 --> 离屏: 不可见
  离屏 --> 活跃: 恢复可见
  活跃 --> 已销毁: destroy
  休眠 --> 已销毁: destroy
  离屏 --> 已销毁: destroy
  已销毁 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未挂载 | 创建后尚未 `mount` | 控件可先选择播放位置，但还不驱动帧 | 可 `seek` 或 `renderAt`；断开后失效 |
| 活跃 | 已挂载且需要调度 | 按 `fps` 订阅共享 cadence；回调可能同步改状态 | `update`、`seek`、`renderAt`、指针追踪 |
| 休眠 | `paused`、无重绘且 `quiet` | 停止订阅 RAF，时钟不前进 | 指针、`hold`、`update` 可重新唤醒 |
| 离屏 | 不可见或标签页隐藏 | `autoPause` 为真时暂停调度 | 重新可见后由 `sync` 恢复 |
| 已销毁 | `destroy` 或宿主卸载 | 移除指针监听、取消观察、控件失效 | 保存的引用不再产生效果 |

`scheduler.ts` 用 `Map` 按帧率复用 RAF：第一个订阅者启动同频循环，最后一个退订时停止并删除 cadence。`tick` 先快照监听器，再统一测量，最后才绘制，避免某个头像的布局读取污染其他头像。

播放器用 `revision` 标记“这次更新是否已被更晚动作取代”。三个回调之间都会检查修订号；回调里若同步 `seek`、切状态或卸载，后续通知会被丢弃。`renderAt` 另用 `preview` 与 `currentFrame` 防止旧预览覆盖新帧。

`packages/core/src/runtime/scheduler.ts` 的 `tick` 节选；注释已翻译：

```ts
function tick(cadence: Cadence, ms: number) {
  if (!cadence.listeners.size) return
  const { next, budget } = cadence
  if (next - ms > FRAME_EPSILON) {
    scheduleFrame(cadence, next - ms)
    return
  }
  // 保留小数帧间隔；卡顿后跳过错过的帧，避免补帧风暴。
  cadence.next = (ms - next >= budget ? ms : next) + budget
  scheduleFrame(cadence, cadence.next - ms)
  let error: { value: unknown } | null = null
  const listeners = Array.from(cadence.listeners.keys())
  // 先读完全部测量，再让任一订阅者绘制，避免布局读取互相污染。
  for (const listener of listeners) {
    try {
      cadence.listeners.get(listener)?.()
    } catch (value) { error ??= { value } }
  }
  for (const listener of listeners) {
    if (!cadence.listeners.has(listener)) {
      continue
    }
    try {
      listener(ms)
    } catch (value) { error ??= { value } }
  }
  if (error) {
    throw error.value
  }
}
```

新订阅者在快照之后才加入，不会在同一 tick 中插队；某个监听器抛错也不会中断其他头像，错误会在循环结束后重抛。指针监听在销毁时由 `detach` 一并移除，避免离屏实例继续吃事件。

**设计与实践｜组件**

- 核心设计：时钟归播放器，节奏归调度器，RAF 按帧率复用。
- 可迁移：页面同时存在多个动效或图表时，可按刷新率共享调度。
- 代价：回调顺序与重入需要显式修订号保护；更简单的替代是每实例独立 RAF。
- 最小契约：退订后不再触发回调。
- 边界测试：同一 tick 内一个头像 `seek` 并卸载自己，另一个头像仍收到当前帧且不抛错。

#### 组件：SVG 渲染器

渲染器把 `BotFrame` 变成可绘制的 SVG。`renderAvatar` 用小型 `h` 工厂服务 React 节点、Vue VNode 和 DOM 构造器；`core/dom` 负责 `patch` 差量、字符串序列化和自定义图层。

它不逐帧重建 DOM，而用 `<mask>` 把白色身体、黑色眼孔与黑色徽标缺口一次裁成身体；粒子、徽标、轨道弧和自定义层再按顺序叠加：

```mermaid
flowchart TD
  accTitle: BotFrame 如何变成可复用的 SVG 结构
  A[/BotFrame/]:::entry --> B[生成遮罩]:::core
  B --> C[裁出身体颜色]:::core
  A --> D[绘制粒子与徽章]:::core
  A --> E[绘制前后轨道]:::core
  C --> F([根 SVG]):::ok
  D --> F
  E --> F
  G[自定义图层]:::warn --> F
```

遮罩以身体路径填白，再以眼睛路径和徽标缺口填黑；随后一个覆盖 viewBox 的 `rect` 用墨色填充并引用遮罩，于是轮廓内是身体色，眼睛处被挖空、透出 `paper`。粒子深度还会用 `color-mix` 混合 `paper` 与 `ink`。

`patch` 只按位置匹配子节点，`key` 变化会替换槽位而不是重排；每帧结构稳定，所以不需要键控 diff。各适配器为 `uid` 使用不同来源，目的都是避免多个实例的遮罩和渐变 ID 相撞。

`packages/core/src/runtime/render.ts` 的身体遮罩节选；注释为讲解补充：

```ts
    const mask = [
      h('path', { d: frame.bodyPath, fill: '#fff' }),
      ...frame.eyes.map((eye) =>
        h('path', { key: eye.side, d: eye.d, transform: eye.matrix, opacity: r4(eye.alpha), fill: '#000' }),
      ),
    ]

    if (notch) {
      mask.push(h('circle', { cx: r2(notch.x), cy: r2(notch.y), r: r4(notch.r), fill: '#000' }))
    }

    defs.push(h('mask', { id: maskId, maskUnits: 'userSpaceOnUse', ...bounds }, ...mask))

    const body = h(
      'g',
      { key: 'body', opacity: frame.bodyAlpha },
      // 先铺一层纸色，眼睛与徽标的孔会透出它。
      h('path', { d: frame.bodyPath, fill: paper }),
      h('g', { mask: `url(#${maskId})` }, h('rect', { ...bounds, fill: ink })),
    )
```

`r2` 与 `r4` 取整不是造型选择，而是减少服务端与客户端浮点序列化差异，避免水合时属性字符串不一致。渲染器不持有动画状态，颜色、尺寸和标签变化即使没有新帧，也会由适配器触发重绘。

**设计与实践｜组件**

- 核心设计：单帧描述加声明式遮罩，一次裁剪生成可换色、可挖孔的头像。
- 可迁移：图标、头像系统需要稳定换色或镂空时，可把材质和孔洞都交给遮罩。
- 代价：遮罩与渐变 ID 必须全局唯一；更简单的替代是叠多个 `<path>` 并用 `fill-rule` 挖孔。
- 最小契约：同一帧对象生成相同节点结构。
- 边界测试：两个实例的 `uid` 相同时，遮罩必须互不影响且孔洞正确。

**设计与实践｜核心层**

- 核心设计：几何、时间与 SVG 输出分离，引擎脱离浏览器，播放器脱离框架。
- 可迁移原则：可采样核心 + 受控时钟 + 纯输出渲染。
- 代价：多一层帧对象和订阅协议；更简单的替代是直接用 CSS 或 Web Animations。
- 最小契约：任何时刻只由配置与时间决定画面。
- 边界测试：在 Node 采样同一时间，再与浏览器播放结果逐字段对比。

### 子系统：纹理层

Plush 复用核心播放器，但在其上增加了“外观从哪来、纹理何时可用、两个身体怎么过渡”三件事。它因此拥有独立的资源状态和更复杂的失败路径。

#### 组件：Plush 播放器

```mermaid
flowchart TD
  accTitle: 自定义形状何时替换身体
  N0["自定义形状"]
  N1["url为null的身体"]
  N2["浏览器染色"]
  N3["替换"]
  N0 -->|先得到| N1
  N1 -->|等待染色| N2
  N2 -->|就绪后替换| N3
```

`createPlushPlayer` 把 Plush 属性解析成 `BodySpec`，再推导出核心 `AvatarProps`。角色覆盖形状与颜色并提供默认脸；自定义形状先得到 `url: null` 的身体，等浏览器染色就绪后再替换。

它返回的 `PlushFrame` 里，`view` 携带纹理、过渡与回退信息，`frame` 是同一时刻的 `BotFrame`。`character` 走角色纹理，`shape` 或 `color` 走染色，`state` 映射到引擎状态并驱动装饰，`transition` 决定切换方式：

```mermaid
flowchart TD
  accTitle: Plush 外观如何解析并决定回退
  A([Plush 属性]):::entry --> B{指定角色}
  B -->|是| C[角色外观]:::core
  B -->|否| D[形状与颜色]:::core
  C --> E[BodySpec]:::core
  D --> E
  E --> F{纹理就绪}
  F -->|是| G[启动纹理过渡]:::ok
  F -->|否| H[剪影或旧头像]:::warn
```

首次加载时 `loaded` 为假，Plush 会先解码整帧；没有就绪资源就返回扁平剪影，避免先露出半张纹理。已经显示过头像后，`replaceBody` 在资源或眼睛未就绪时直接返回，`current()` 继续给出旧 `before/after`。

`state` 不直接传给引擎：`thinking`、`asleep`、`failed` 先映射为 `idle`、`sleep`、`idle`，再由 Plush 叠加点、Z 字和失败表情。`targetEyes` 独立采样目标眼睛，避免把旧角色的眼睛位置带进新贴图。

`packages/plush/src/appearance.ts` 中的 `describeBody`；注释为讲解补充：

```ts
function describeBody(props: PlushProps, assets: Readonly<Record<string, string>>) {
  const character = props.character ? PLUSH_CHARACTER_BY_ID.get(props.character) : undefined
  const shape = character?.shape ?? props.shape ?? 'circle'
  const ink = character?.ink ?? inkColor(props.color).toLowerCase()
  const base = props.assetBase
  const href = (file: string) => (base ? `${base}${file}` : (assets[file] ?? ''))
  const source = href(character?.body ?? shapeBody(shape))
  const body: BodySpec = {
    // 键由颜色与源文件组成，任何一项变化都视为新的身体。
    key: `${ink}|${source}`,
    ink,
    href,
    url: character ? source : null,
    shape,
    radii: SHAPE_BY_ID.get(shape)?.radii ?? [],
    pads: character?.pads ?? genericPads,
    face: character?.face ?? null,
  }

  return { body, source, character }
}
```

`url: null` 是自定义形状的关键：它让资源层先走 `tinted(source, ink, 'body')`，而不是直接使用未着色的 `shape-*.webp`；角色则直接给 URL。

`key` 同时编码颜色和源文件，快速拖动颜色选择器时，每次新颜色都会产生新键，旧键结果即使返回也会被资源层拒绝。

**设计与实践｜组件**

- 核心设计：外观描述先于纹理请求，所有视觉差异收敛到 `BodySpec` 的键与字段。
- 可迁移：主题皮肤、角色换装或可染色插画都可先建立稳定资源键。
- 代价：描述与资源必须严格同键；更简单的替代是每个颜色预生成整张图。
- 最小契约：同一 `BodySpec` 对应同一 `key`，就绪前不覆盖旧外观。
- 边界测试：角色纹理延迟一秒，期间画面应完整保留旧角色，而不是新旧各半。

#### 组件：纹理资源与过渡

资源层解决异步所有权：图片解码、Canvas 染色和 WebGL 初始化都可能比下一次操作晚。它用按 key 标识的 `resource<T>` 保存 `pending`、`key` 与 `result`，只有当前 `pending` 对应的 Promise 完成才允许写入并刷新。

对一个资源请求而言，状态只有空闲、加载中、就绪、失败和过期。这里的“过期”不是定时器状态，而是新 key 到来后旧请求不再有提交权：

```mermaid
stateDiagram-v2
  accTitle: 单个纹理请求的失效与重试边界
  [*] --> 空闲
  空闲 --> 加载中: get
  加载中 --> 已就绪: 最新完成
  加载中 --> 已失败: 最新失败
  加载中 --> 已过期: 新请求
  已就绪 --> 加载中: 新目标
  已失败 --> 加载中: 切换重试
  已过期 --> [*]
  已失败 --> [*]
```

| 状态 | 进入条件 | 表现与约束 | 可执行动作 |
| --- | --- | --- | --- |
| 空闲 | 尚未请求或已 `clear` | 没有可复用结果 | 任意 `get` |
| 加载中 | 新 key 触发 `load` | 旧 Promise 仍可能完成，但不写入 | 新请求可覆盖 `pending` |
| 已就绪 | 最新请求成功 | 结果可复用，可用于淡出 | `deactivate` 保留结果 |
| 已失败 | 最新请求失败 | `failed()` 为真，等待重入 | 换目标再切回可重试 |
| 已过期 | 新请求取代旧请求 | 旧结果无提交权 | 无需清理，完成时被丢弃 |

`deactivate` 保留成功结果、清空失败结果；这就是“换目标再切回”能重试、正常回来能复用图片的原因。`selectEyes` 清理不再被当前或目标身体引用的眼睛请求，但保留共享 URL；`warp` 用 `JSON.stringify([before, after])` 作为双纹理请求键。

过渡层把可见身体与纹理就绪解耦：`flip` 与 `pop` 在 `switched` 翻转时一起换身体和眼睛；`warp` 与 `dissolve` 始终同时画两侧，只有被中断时才按混合权重决定保留哪一侧：

```mermaid
flowchart TD
  accTitle: 过渡中断时保留哪一侧身体
  A([新目标到达]):::entry --> B{过渡类型}
  B -->|直接| C[cut 立即切换]:::ok
  B -->|翻转| D[保留当前可见侧]:::core
  B -->|混合| E{权重已过半}
  E -->|是| F[保留目标侧]:::core
  E -->|否| G[保留来源侧]:::core
  F --> H[从保留侧再过渡]:::ok
  G --> H
  D --> H
```

“过半”判断的是经过 `easeOutQuint` 的 `blend`，不是线性时间进度；所以混合过渡在很短时间内就可能进入目标侧。中断后玩家把 `change` 收敛为 `settled(..., 'cut')`，再从保留侧启动下一次过渡。

| 过渡 | 可见规则 | 中断时保留 | 失败或边界 |
| --- | --- | --- | --- |
| `cut` | 立即显示目标身体 | 没有中间态 | 冻结预览或加载失败也强制使用 |
| `flip` | 缓动过半前显示来源，之后显示目标 | 当前可见侧 | 依赖身体与可见眼睛同时就绪 |
| `pop` | 先缩小来源，再弹出目标 | 当前可见侧 | 总时长包含 `POP` 与收缩阶段 |
| `warp` | 双纹理在片元着色器中按径向轮廓混合 | 看 `blend` 是否过半 | WebGL 2 初始化失败则重绘目标图 |
| `dissolve` | 双纹理经 SVG 噪声遮罩混合 | 看 `blend` 是否过半 | 不依赖 WebGL |

```mermaid
flowchart TD
  accTitle: WebGL 初始化失败如何退回普通图片
  A([开始混合]):::entry --> B{WebGL2 可用}
  B -->|是| C[编译着色器]:::core
  B -->|否| F([重绘目标图片]):::warn
  C --> D{链接成功}
  D -->|是| E[绘制双纹理]:::ok
  D -->|否| F
```

WebGL 路径同样降级：`createWarp` 只在 `warp` 期间惰性申请 `webgl2`，上下文缺失、shader 编译或链接失败都会返回 `null`；`dom.ts` 的 `afterRender` 在首次失败时标记该次 change，并重绘回普通 SVG `image`。材料未说明运行中上下文丢失的逐帧恢复策略。

`packages/plush/src/warp.ts` 的片元着色器节选；注释为讲解补充：

```glsl
void main() {
  vec2 q = vec2(v.x, -v.y);
  float ang = atan(q.y, q.x);
  // 按角度找到轮廓采样点，两张纹理在相同角度上各自取半径。
  float t = fract(ang / TAU) * float(N);
  float aRadius = radius(ra, t);
  float bRadius = radius(rb, t);
  float r = mix(aRadius, bRadius, blend);
  // 以混合后的半径为基准，把两侧纹理的采样向量缩放到各自轮廓内。
  vec2 qa = q * aRadius / r;
  vec2 qb = q * bRadius / r;
  vec4 a = texture(ta, (qa + 1.0) * 0.5);
  vec4 b = texture(tb, (qb + 1.0) * 0.5);
  fragColor = mix(a, b, blend);
}
```

`packages/plush/src/resources.ts` 的 `resource` 是整套“最新请求胜出”的实现；注释为讲解补充：

```ts
function resource<T>(refresh: () => void) {
  let pending: Promise<T> | undefined
  let key: string | undefined
  let result: T | null | undefined

  function get(id: string, load: () => Promise<T>) {
    if (id !== key) {
      key = id
      result = undefined
      const request = load()
      pending = request

      function finish(value: T | null) {
        // 只有仍然代表当前请求的 Promise 才能更新结果。
        if (pending === request) {
          result = value
          pending = undefined
          refresh()
        }
      }

      void request.then(finish, () => finish(null))
    }

    return result
  }

  return { get, clear, deactivate, failed: () => result === null }
}
```

`finish` 的比较是原子性来源：它不取消已发出的图片解码，只保证过期结果不进入状态。代价是浏览器仍会完成旧图片的下载与解码，材料未说明大流量下的内存与网络限制。

**设计与实践｜组件**

- 核心设计：请求身份决定提交权，把取消问题转成所有权检查。
- 可迁移：搜索列表、图片画廊、地图瓦片和任何晚到响应都可用最新请求标识。
- 代价：旧请求仍消耗资源；更简单的替代是每个 key 配一个 `AbortController`。
- 最小契约：同一 key 只接受最后一个 Promise。
- 边界测试：A 未完成时发 B，A 之后成功也不能覆盖 B；B 失败后切回 A 应重新请求。

**设计与实践｜纹理层**

- 核心设计：外观切换是可中断的资源事务，角色、颜色、眼睛与装饰各自有键。
- 可迁移：先拆资源键再谈缓存，不要把全部图片塞进一个全局 Map。
- 代价：要维护失败重试和眼睛贴图的共享引用；更简单的替代是切换前预加载全部纹理。
- 最小契约：未就绪时保留旧视图，失败后可通过换目标重试。
- 边界测试：连续切换三个角色，只允许最后一个纹理进入画面，前两个晚到结果不能改变状态。

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 三条运行链路覆盖什么
  N0["三条运行链路"]
  N1["首次挂载"]
  N2["状态提交"]
  N3["纹理失败恢复"]
  N0 -->|覆盖| N1
  N0 -->|覆盖| N2
  N0 -->|覆盖| N3
```

三条链路分别覆盖首次挂载、状态提交和纹理失败恢复。参与者名称与全景图保持一致，调用与返回方向按代码实际顺序绘制。

### 链路一：首次挂载与首帧

```mermaid
sequenceDiagram
  accTitle: 首次挂载与首帧如何衔接
  participant N0 as 适配器
  participant N1 as 播放器
  participant N2 as 渲染器
  participant N3 as 布局副作用
  N0 ->> N1 : 创建实例
  N2 ->> N3 : 生成根SVG
  N1 ->> N3 : 采样首帧
  N3 ->> N1 : 挂载并接入监听
```

适配器先创建播放器实例，再由渲染器生成根 SVG，最后才在布局副作用中挂载。挂载前播放器已经能采样首帧，因此服务端渲染与客户端首屏使用同一份几何结果；`mount` 只负责把订阅、可见性观察和指针监听接上。

```mermaid
sequenceDiagram
  accTitle: 首次挂载如何从属性得到第一帧
  box 应用侧
    participant App as 应用组件
    participant Adapter as 适配器
  end
  box 核心
    participant Player as 播放器
    participant Renderer as SVG 渲染器
  end
  participant Browser as 浏览器

  App->>Adapter: 传入初始属性
  Adapter->>Player: createPlayer
  Player->>Player: 初始化引擎与首帧
  Adapter->>Renderer: renderAvatar
  Renderer->>Browser: 创建根 SVG
  Adapter->>Player: mount
  Player->>Browser: 启动帧调度
  Player-->>Adapter: 通知新帧
  Adapter->>Renderer: 更新根节点属性
  Renderer->>Browser: 提交差量
```

`createPlayer` 在构造时就计算 `currentFrame`，`renderAvatar` 用它生成第一份节点树；React 把这份树作为初始渲染结果，水合时无需先显示空壳。`mount` 成功后，未传 `cycle` 或 `playing` 的组件进入 `standalone`，只播放当前 `state`。

`useSyncExternalStore` 在服务端用同一个 `frame` 作为 `getServerSnapshot`，客户端初始快照因此与服务端一致。Vue 在多应用场景下检查 `uid` 冲突，Svelte 与 Solid 保留根节点后把子树交给 DOM 渲染器。材料未说明各框架在极端并发水合下的性能差异。

`packages/core/src/runtime/player.ts` 的 `createPlayer` 启动段节选；注释为讲解补充：

```ts
const firstState = props.state ?? props.cycle[index]?.state ?? 'idle'
const fromCycle =
  !props.standalone &&
  props.cycle.length > 0 &&
  props.state === undefined &&
  props.block === undefined &&
  props.elapsed === undefined
const phase = fromCycle ? offsetOf(props.cycle, index) + elapsed : initialPhase
const engine = engineAt(firstState, fromCycle ? index : undefined)

if (!fromCycle) {
  engine.reset(firstState, phase - elapsed)
}

// 挂载前先同步算出一帧，服务端与客户端首屏才能一致。
let frameAt = props.frozenAt ?? phase
let currentFrame =
  props.frozenAt === undefined ? engine.sample(phase) : snapshot(firstState, frameAt)
```

### 链路二：thinking 状态提交

用户点击“发送”后，应用只改变 `state`。播放器不等下一帧才处理属性：它在 `update` 中同步把引擎切到 `thinking`、计算新起点并请求重绘；真正的 SVG 变化发生在下一次调度帧。

```mermaid
sequenceDiagram
  accTitle: thinking 状态如何提交到 SVG
  participant App as 应用
  participant Adapter as 适配器
  participant Player as 播放器
  participant Engine as 几何引擎
  participant Renderer as 渲染器
  participant Browser as 浏览器

  App->>Adapter: state 改为 thinking
  Adapter->>Player: update
  Player->>Engine: setState
  Player->>Player: requestRedraw
  Player-->>Adapter: update 返回
  Note over Player: 等下一动画帧
  Player->>Engine: sample
  Engine-->>Player: BotFrame
  Player->>Renderer: 通知订阅者
  Renderer->>Browser: 提交 SVG
```

`setState` 只记录目标状态和过渡起点，不在 `update` 里生成完整帧；`reset` 用于同一状态重新进入的周期边界。状态属性变化本身不触发 `onStateChange`，真正的帧变化留给下一次 `tick`。

`requestRedraw` 把 `stirring` 置真并调用 `sync`，即使 `paused` 已休眠也会重新订阅调度。下一次 `tick` 更新时钟后调用 `engine.sample`，`draw` 再通知订阅者；提交点是 `currentFrame` 赋值和随后的订阅回调，回调中再次改状态会开启新一轮修订。

`packages/core/src/runtime/player.ts` 的 `update` 状态提交分支节选；注释为讲解补充：

```ts
if (engine.state !== selected) {
  // 冻结预览要硬切；实时播放则从当前时钟开始过渡。
  if (props.frozenAt === undefined) {
    engine.setState(selected, clock)
  } else {
    engine.reset(selected, clock)
  }
}

// 即使状态已匹配，也要重绘暂停中的预览。
requestRedraw()
```

### 链路三：纹理失败后的保留与重试

Plush 切换角色时，最危险的状态不是“加载慢”，而是“慢的旧加载在新选择之后完成”。资源层在 `finish` 中比较 `pending`，播放器在 `replaceBody` 中比较目标键与当前键，两道检查共同阻止旧纹理覆盖新角色。

```mermaid
sequenceDiagram
  accTitle: 纹理加载失败时旧头像如何保留并重试
  participant App as 应用
  participant Plush as Plush 播放器
  participant Res as 纹理资源
  participant Img as 图片加载
  participant Core as 核心播放器

  App->>Plush: 切换 character
  Plush->>Res: get 新纹理
  Res->>Img: 解码 WebP
  alt 加载成功
    Img-->>Res: 图片元素
    Res-->>Plush: 刷新就绪状态
    Plush->>Core: hold 过渡时长
    Plush-->>App: onTextureStatus ready
  else 加载失败
    Img-->>Res: 解码失败
    Res-->>Plush: 错误并刷新
    Note over Plush,Core: 未就绪时不覆盖当前外观
    Plush-->>App: onTextureStatus error
    App->>Plush: 换目标再切回
    Plush->>Res: 重新 get
  end
```

成功分支里，`replaceBody` 只有在目标身体与可见眼睛都就绪时才写入 `change`，然后调用 `player.hold(...)` 告诉核心播放器不要休眠；`onTextureStatus('ready')` 只在挂载后状态变化时发出。

失败分支里，错误的 `href` 会被记录为 `failure`，但只有它不是正在退场的 `before.url` 才算数；首次失败退回扁平剪影，已显示过头像时保留旧头像。重试不靠轮询：换目标再切回会让 `failed.superseded` 成立，重新请求纹理。

`packages/plush/src/player.ts` 的 `replaceBody` 节选；注释为讲解补充：

```ts
const mode = frozen || failed ? 'cut' : transition
const warp = mode === 'warp'
const images = resources.loadBodies(body.url, warp ? previous.url : null)

// 身体或可见眼睛任一未就绪，都不覆盖当前外观。
if (!images || !eyesReady) {
  return
}

if (mode === 'cut') {
  change = settled(body, mode)
} else if (change.startTime === -Infinity) {
  player.hold(DURATION[mode])
  change = {
    before: previous,
    after: warp ? { ...body, crossOrigin: 'anonymous' } : body,
    ...(warp && { textures: { before: images[0]!, after: images[1]! } }),
    transition: mode,
    startTime: player.clock(),
    switched: transitionFrame(mode, 0).switched,
  }
}
```

## 关键机制与设计取舍

三项机制分别回答“形状如何连续变化”“中断如何不跳变”“异步结果如何不越权”。它们都不依赖具体框架，可以直接迁移到别的动画系统。

### 机制：径向轮廓把形状形变降为数组插值

读图目标：看清任意形状如何被统一成等角半径采样，从而让过渡只需逐项插值。

```mermaid
flowchart TD
  accTitle: 径向轮廓如何把形状形变降为数组插值
  A([目标形状]):::entry --> B[等角采样半径]:::core
  B --> C[(半径数组)]:::store
  C --> D[逐项线性插值]:::core
  D --> E[重算轮廓点]:::core
  E --> F[[闭合路径]]:::core
  F --> G([SVG 身体]):::ok
```

Bloub 不对任意 SVG 路径做点对应，而把所有身体表示成从中心出发、按固定角度采样的半径数组。圆、云、三角形和章鱼共享采样角度，所以 `blend` 可以逐项 `lerp`，数组位置天然对应。

这要求轮廓相对中心是星形可见的：从中心向任意方向只与边界交一次。它不适合带孔、强凹或自交路径，但适合头像、图标和布尔并集生成的形状。`closedPath` 用三次贝塞尔闭合，身体路径只在首次读取 `bodyPath` 时生成。

`packages/core/src/engine/contour.ts` 中的 `blend` 与 `closedPath` 节选；注释为讲解补充：

```ts
function blend(a: Silhouette, b: Silhouette, t: number, turnOffset: number): Silhouette {
  return {
    // 采样角度一一对应，形状切换退化成两个等长数组的逐项插值。
    radii: ANGLES.map((_, i) => lerp(a.radii[i] ?? 1, b.radii[i] ?? 1, t)),
    rot: lerp(a.rot, b.rot + turnOffset, t),
    cx: lerp(a.cx, b.cx, t),
    cy: lerp(a.cy, b.cy, t),
    sx: lerp(a.sx, b.sx, t),
    sy: lerp(a.sy, b.sy, t),
  }
}
function closedPath(pts: Point[], tension = 1 / 6): string {
  const n = pts.length
  if (n < 3) return ''
  // 每个控制点由前后相邻点推出，整条路径闭合回起点。
  const first = pts[0]!
  let d = `M${r2(first.x)} ${r2(first.y)}`
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n]!
    const p1 = pts[i]!
    const p2 = pts[(i + 1) % n]!
    const p3 = pts[(i + 2) % n]!
    const c1x = p1.x + (p2.x - p0.x) * tension
    const c1y = p1.y + (p2.y - p0.y) * tension
    const c2x = p2.x - (p3.x - p1.x) * tension
    const c2y = p2.y - (p3.y - p1.y) * tension
    d += `C${r2(c1x)} ${r2(c1y)} ${r2(c2x)} ${r2(c2y)} ${r2(p2.x)} ${r2(p2.y)}`
  }
  return `${d}Z`
}
```

取舍很明确：牺牲任意路径的表达力，换取可预测、可缓动、可并行的过渡。相比 flubber 这类按路径重采样的库，它不需要求点对应，也更容易在服务端生成；代价是不能把带孔洞的图形直接当身体。

半径数组还承担眼睛定位：`radiusAtAngle` 在任意角度插值半径，保证脸贴在轮廓内部而不是越界。

::warning[把径向轮廓用于强烈内凹或带孔图形会得到错误的身体路径]

### 机制：可中断过渡先冻结可见帧

读图目标：看清一次新状态请求在过渡中到达时，系统如何保留当前画面并只改变目标与方向。

```mermaid
flowchart TD
  accTitle: 过渡被新状态打断时如何重定基
  A([新状态请求]):::entry --> B{正在过渡}
  B -->|否| C[从当前姿态出发]:::core
  B -->|是| D[冻结可见帧]:::warn
  D --> E[衰减来源权重]:::core
  E --> F[固定最短旋转方向]:::core
  C --> F
  F --> G[启动新过渡]:::ok
```

如果状态切换总是从“上一状态在时间零的姿态”出发，快速点击会看到画面先跳回上一个过渡的起点。Bloub 在 `setState` 中判断 `interrupted`：旧过渡未结束时，用 `blendedPose(now)` 与 `blendedOffset(now)` 冻结当前帧，再把它作为新过渡的 `origin`。

形状与表情还有来源权重。`retarget` 把旧来源权重按 `(1 - t)` 衰减，把已完成比例并入旧目标，再清理小于 `1e-9` 的项；`morphOffset` 加权求和后向新目标缓动。连续打断只让老来源渐隐。

`packages/core/src/engine/engine.ts` 的 `retarget` 节选；注释为讲解补充：

```ts
function retarget<T>(track: Morph<T>, to: T, now: number, visible: T) {
  if (track.to === to) {
    return
  }

  const t = progress(now, track.at)

  for (const [source, weight] of track.sources) {
    const remaining = weight * (1 - t)
    if (remaining > 1e-9) {
      track.sources.set(source, remaining)
    } else {
      track.sources.delete(source)
    }
  }

  // 把旧目标已经展示的部分并入来源，保持权重和约为 1。
  if (t > 0) {
    track.sources.set(track.to, (track.sources.get(track.to) ?? 0) + t)
  }

  track.from = visible
  track.to = to
  track.at = now
}
```

`frozenStart` 与 `sources` 记录历史：前者是整份姿态，后者是轮廓或表情的贡献集合。它们让中断变成一次合法的重新起跑；旋转方向也在入口通过 `turnOffset` 固定为最短弧，途中不再重算。

::principle[中断不是重置，而是从可见状态重新签订时间契约]

### 机制：异步结果提交前核对所有权

读图目标：看清两类异步提交——纹理加载完成与播放回调触发——如何在写入前确认自己仍代表当前状态。

```mermaid
flowchart TD
  accTitle: 异步提交如何确认自己仍代表当前状态
  A([异步事件到达]):::entry --> B{仍是当前请求}
  B -->|否| C[丢弃结果]:::danger
  B -->|是| D[执行宿主回调]:::core
  D --> E{回调改了修订号}
  E -->|是| F[丢弃剩余通知]:::danger
  E -->|否| G[(提交当前帧)]:::store
  G --> H([通知渲染]):::ok
```

两类事件共用一条规则。资源层在 `finish` 中比较 `pending === request`，只有仍代表当前请求的 Promise 才能写 `result`；播放器在 `report` 开头记录 `revision`，每发一个宿主回调后都重新比较，回调里同步 `seek`、切状态或卸载，剩余通知就不发。

`renderAt` 多一层比较：递增本地 `preview` 并保存进入前的 `currentFrame` 与 `frozenAt`；采样返回后只要三者之一变化，就放弃预览。`disconnect` 把 `svg` 置空并递增 `revision`，卸载后的控件不再产生效果。

`packages/core/src/runtime/player.ts` 的 `report` 与 `setPosition` 节选；注释为讲解补充：

```ts
  // 回调可以同步移动播放位置或卸载组件，所以每发一个通知都要重新核对修订号。
  function report(state: StateId, moved = false) {
    const active = revision

    if (moved) {
      props.onBlockChange?.(index)
    }

    if (active === revision) {
      props.onElapsedChange?.(elapsed)
    }

    if (active === revision) {
      props.onStateChange?.(state)
    }
  }

  function setPosition(i: number, from: number) {
    revision++
    index = i
    elapsed = Math.max(0, from)
    blockStart = clock - elapsed
    lastReportedBlock = -1
    previewState = undefined
  }
```

`revision++` 不与异步队列绑定，只标记“旧事件依赖的位置已过期”。代价是调用方不能依赖通知数量——可能只收到 `onBlockChange`，后两个被新动作吞掉；换来的是回调重入时不出现“位置已到新块，状态仍是旧块”。

::warning[不要在回调里依赖三个通知一定全部到达，修订号变化后剩余通知会被主动取消]

## 实践建议与设计启示

```mermaid
flowchart TD
  accTitle: 迁移建议如何展开
  N0["几何可采样"]
  N1["播放可重入"]
  N2["资源有提交权"]
  N3["迁移对照"]
  N4["最小接入"]
  N5["部署边界"]
  N6["选型"]
  N7["排障"]
  N0 -->|对照| N3
  N1 -->|对照| N3
  N2 -->|对照| N3
  N3 -->|串起| N4
  N4 -->|串起| N5
  N5 -->|串起| N6
  N6 -->|串起| N7
```

Bloub 最值得迁移的不是某个 SVG 数值，而是三条边界：几何可采样、播放可重入、资源有提交权。下面先给出迁移对照，再串起最小接入、部署边界、选型与排障。

### 最值得复用的设计

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| SSR 与浏览器都要同一首帧 | 用纯函数 `sample(t)` 产出可序列化帧 | 把 DOM、Canvas 或 WebGL 具体绘制留在宿主 | 同一 `t` 在 Node 与浏览器各采样一次，比较路径和矩阵 |
| 指针、回调与多次切换会打断动画 | 中断时冻结可见帧，再重定基 | 没有连续姿态的对象可省冻结，只保留目标权重 | 在过渡 30% 时切到新目标，检查首帧无回跳 |
| 纹理可能晚到、失败或被替换 | 用请求身份决定提交权，失败只清失败项 | 无缓存需求时可只保留当前请求，不做结果复用 | 旧请求晚于新请求成功，确认旧结果不进入状态 |
| 五种框架共享一套行为 | 适配器只拥有生命周期，核心持有时间 | 单框架项目可合并适配器与宿主绑定 | 严格模式双挂载后只存在一个 RAF 订阅 |
| 帧结构稳定但主题色频繁变化 | 单帧描述 + 遮罩/图层合成，避免逐帧重建树 | 非 SVG 渲染可换成离屏画布与合成缓存 | 两个实例并发渲染，检查 mask 与渐变 ID 不冲突 |

```mermaid
flowchart TD
  accTitle: 何时可简化、何时保留契约
  N0["迁移项目"]
  N1["简化径向轮廓与资源复用"]
  N2["保留纯采样契约"]
  N0 -->|仅有固定形状主题| N1
  N0 -->|存在服务端首帧或时间轴| N2
```

迁移时优先保留“选择可见帧”和“核对提交权”两件事，再决定要不要保留缓存与向量轮廓。若项目只有一种固定形状和一种固定主题，径向轮廓与资源复用都可以简化；若存在服务端首帧或可回溯时间轴，则纯采样契约不能省。

### 最小接入：文件、配置与组件

最短路径只涉及一个包入口、一个宿主节点和一份纹理目录。平面头像不需要纹理；Plush 在客户端可由打包器解析包内 WebP，但要让服务端首屏就出现角色，必须把 `dist/plush/assets/` 复制到静态目录并设置 `assetBase`：

```text
app/
├─ package.json                  # 安装 @meowsora/bloub-react@next
├─ public/avatars/               # 服务端首屏需要，客户端可交给打包器
├─ src/AssistantAvatar.tsx       # 只传 state、shape 与 ariaLabel
└─ src/server.tsx                # SSR 首帧与客户端使用同一组 props
```

```mermaid
flowchart TD
  accTitle: 最小接入涉及的文件与运行边界
  A[安装入口]:::entry --> B[组件属性]
  B --> C{需要纹理}
  C -->|是| D[复制纹理目录]:::core
  C -->|否| E[只引入主入口]:::core
  D --> F[设置 assetBase]:::core
  E --> G[挂载组件]:::core
  F --> G
  G --> H([首帧可见]):::ok
```

接入顺序先判断是否需要纹理：平面入口只引入主包；Plush 预设要复制纹理目录并设置 `assetBase`，自定义颜色仍需浏览器染色。

下图把构建期、服务端和浏览器分开，避免把“SSR 输出 HTML”误解成“SSR 已经生成纹理”。平面头像的 `renderToString` 直接输出带姿态的 SVG；Plush 预设只有在提供 `assetBase` 时才能把角色图片写进首屏 HTML，自定义颜色仍然需要浏览器 Canvas 染色。

```mermaid
flowchart TD
  accTitle: Bloub 在构建期与运行期的部署边界
  subgraph B1[构建期]
    PKG[(包内纹理)]:::store --> CDN[(静态资源)]:::store
  end
  subgraph B2[服务端]
    SSR[首帧渲染]:::core --> HTML[/HTML 字符串/]:::core
  end
  subgraph B3[浏览器]
    HTML --> Adapter[适配器]:::entry
    Adapter --> Player[播放器]:::core
    Player --> Engine[几何引擎]:::core
    Player --> Texture[纹理层]:::core
  end
  CDN --> Texture
```

服务端只负责把初始 props 变成 SVG 字符串，不加载浏览器图片；浏览器挂载后由适配器接管播放，纹理层通过 `assetBase` 或打包后的资源 URL 加载 WebP。若纹理由另一个源提供，染色与 `warp` 需要匿名 CORS 响应；冻结的预设仍可走普通 SVG `<image>`，但自定义颜色与实时混合仍受跨域限制。

下面是一个最小可运行 React 接入，触发条件是 `thinking` 布尔值变化，输出是可访问名称同步更新的头像；注释为讲解补充：

```tsx
import { BloubBot } from '@meowsora/bloub-react'

export function AssistantAvatar({ thinking }: { thinking: boolean }) {
  return (
    <BloubBot
      shape="ghost"
      color="#7561ee"
      expression="curious"
      size={96}
      // state 驱动动画，ariaLabel 跟随状态描述，避免只靠颜色传达状态。
      state={thinking ? 'thinking' : 'idle'}
      ariaLabel={thinking ? 'Assistant is thinking' : 'Assistant'}
      follow
    />
  )
}
```

Plush 预设只需把入口改为 `/plush` 并传 `character`；若想在服务端首屏就显示纹理，再传 `assetBase="/avatars/"` 并确保目录已发布。`onTextureStatus` 可用来恢复上一次可用选择，并在 `error` 时显示重试入口；材料没有提供自动重试或超时机制，不能依赖它自己恢复。

### 选型与排障

```mermaid
flowchart TD
  accTitle: 如何选择渲染引擎与适配器
  N0["选型"]
  N1["控制渲染循环"]
  N2["纹理"]
  N3["BotEngine"]
  N4["React等框架"]
  N5["适配器"]
  N6["应用"]
  N0 -->|先问| N1
  N1 -->|再问| N2
  N2 -->|只需几何帧| N3
  N2 -->|已经使用| N4
  N4 -->|直接选对应| N5
  N5 -->|避免重复实现播放时钟| N6
```

选型先问“是否需要自己控制渲染循环”，再问“是否需要纹理”。如果只需要一份几何帧，`BotEngine` 最轻；如果已经使用 React 等框架，直接选对应适配器，不要在应用里重复实现播放时钟。

```mermaid
flowchart TD
  accTitle: 从需求选择 Bloub 的入口
  A([选择入口]):::entry --> B{要自己渲染}
  B -->|是| C([BotEngine]):::ok
  B -->|否| D{需要纹理}
  D -->|是| E{使用现成角色}
  E -->|是| F([Plush 预设]):::ok
  E -->|否| G([Plush 自定义]):::ok
  D -->|否| H([Flat 组件]):::ok
```

| 选择条件 | 推荐入口 | 关键代价 | 下一步检查 |
| --- | --- | --- | --- |
| 已有 Canvas、WebGL 或原生渲染器 | `@meowsora/bloub-core` 的 `BotEngine` | 要自己处理时间、输入与缓存 | 用固定 `t` 验证采样可重复 |
| 只需要平面头像与状态切换 | 框架包的 `BloubBot` | 不包含 Plush 纹理与混合 | 检查根节点与服务端首帧 |
| 需要角色皮肤但不想自己画 | `PlushBot` 加 `character` | 需要发布纹理目录并处理加载失败 | 用 `onTextureStatus` 观察 `ready/error` |
| 只要自定义形状和颜色 | `PlushBot` 加 `shape` 与 `color` | 首次染色要等浏览器 Canvas | 在 `error` 后换目标再切回验证重试 |

排障按可观察症状走，不要先改动画参数。Plush 的问题先看 `onTextureStatus`：`error` 说明真实请求失败，`loading` 说明还在解码或染色；平面头像的问题则优先检查根节点是否被框架替换、`frozenAt` 是否把时钟停住。

```mermaid
flowchart TD
  accTitle: 头像不显示时按症状排查
  A([头像异常]):::entry --> B{纹理状态}
  B -->|error| C{使用自定义颜色}
  C -->|是| D[检查 CORS 与画布]:::warn
  C -->|否| E[检查 assetBase 路径]:::warn
  B -->|ready| F{切换后不更新}
  F -->|是| G[检查 WebGL 与过渡]:::warn
  F -->|否| H[检查尺寸与冻结]:::warn
```

| 症状 | 最可能原因 | 下一步检查 |
| --- | --- | --- |
| 角色一直显示剪影 | 纹理未发布或 `assetBase` 路径错误 | 直接访问目标 WebP，确认目录与尾斜杠 |
| 自定义颜色显示为未着色形状 | Canvas 染色被 CORS 或浏览器能力阻断 | 看控制台与 `onTextureStatus`，换同源资源验证 |
| 切换角色时只更新了一半 | 眼睛贴图未就绪或旧失败项未清 | 确认身体与可见眼睛都进入就绪，再切目标重试 |
| 冻结预览没有变化 | 传了 `frozenAt` 但只改了 `seek` | 用 `renderAt` 立即预览，或清除 `frozenAt` |
| 切到 `warp` 像硬切 | WebGL 初始化失败后退回目标图 | 检查 `webgl2` 上下文与 CORS，接受该降级 |

## 参考来源

### 相关高星 GitHub 仓库

- [jeremy-prt/bloub](https://github.com/jeremy-prt/bloub)：上游实现，展示了离线测得的轮廓、无时钟 `sample(t)` 和把眼睛作为遮罩孔洞的原始设计，适合对照本文的径向轮廓与 SVG 裁剪。
- [veltman/flubber](https://github.com/veltman/flubber)：通用 SVG 路径插值库，可用来理解任意路径点对应、重采样与 Bloub 固定等角半径数组之间的取舍。
- [Arrlindii/Shader-Image-Transition](https://github.com/Arrlindii/Shader-Image-Transition)：基于 SDF、噪声和纹理采样的 WebGL 图像过渡实现，适合对照 Plush 的 `warp` 着色器与简单 `flip`、`dissolve` 的边界。
- [chakra-ui/zag](https://github.com/chakra-ui/zag)：把同一套组件状态机接到 React、Vue、Solid、Svelte 等框架的实践，可对照 Bloub 的“框架无关核心 + 薄适配器”分层。

### 相关深度文章与官方资料

- [React `useSyncExternalStore`](https://react.dev/reference/react/useSyncExternalStore)：说明外部 store 的订阅、快照缓存与服务端快照约束，直接对应 React 适配器为何把帧放在 React 状态之外。
- [MDN Web Animations API 概念](https://developer.mozilla.org/en-US/docs/Web/API/Web_Animations_API/Web_Animations_API_Concepts)：区分时间模型与动画模型，帮助理解 Bloub 为什么自建 `sample(t)` 而不是把播放交给浏览器动画时间轴。
- [Codrops：WebGL Shader Techniques for Dynamic Image Transitions](https://tympanus.net/codrops/2025/01/22/webgl-shader-techniques-for-dynamic-image-transitions/)：从 SDF、噪声扭曲到纹理采样的过渡技术综述，可补充理解 `warp` 的片元着色器与降级策略。
