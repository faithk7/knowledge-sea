---
slug: liquidglass-vue-webgl-render-engine
title: LiquidGlass-Vue 渲染架构：一个 WebGL2 上下文如何驱动全页玻璃
summary: 沿着照片卡片与透明度滑杆的真实用例，拆解 LiquidGlass-Vue 的共享 WebGL2 引擎、DOM 背景快照、材质解析与降级路径，并提炼可迁移到自研渲染层的设计。
topics:
- open-source
tags:
- architecture
- typescript
- vue
- webgl2
language: zh
status: published
access: free
published_at: 2026-12-25T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/tudoupn/liquidglass-vue
  references: []
  generated_at: 2026-12-25T09:00:09.269Z
---

# LiquidGlass-Vue 渲染架构：一个 WebGL2 上下文如何驱动全页玻璃

## 核心结论

- **共享上下文是架构主线**：全页玻璃共用一个离屏 WebGL2 上下文，每个视图只留自己的 2D `<canvas>` 作为结果画布，避免上下文数量上限。
- **折射不是“给元素加滤镜”**：WebGL 读不到页面像素，`dom-snapshot.ts` 把 DOM 子树重画成 Canvas2D 纹理；==快照采集时机决定主要性能成本==。
- **降级是主路径的一部分**：无 WebGL2、SSR、宿主不可快照或上下文丢失时，组件保留 CSS 磨砂，交互不依赖首帧绘制。
- **两种渲染器各有边界**：`GlassLayer.vue` 服务卡片与按钮等表面，`popup.ts` 与 `glass-sweep.ts` 在其上实现弹层与转场；滑块、开关、单选与复选走按设计单位绘制的独立运行时。
- **最值得迁移的是职责切分**：Vue 管属性与 DOM，快照管像素来源，引擎管绘制与帧调度，三者通过 `GlassView` 连接。

```mermaid
flowchart TD
  accTitle: 回退与交互保护的先后顺序
  N0["可读回退"]
  N1["接管外观"]
  N2["保护交互"]
  N3["优化像素"]
  N0 -->|"先于"| N1
  N2 -->|"先于"| N3
```

::principle[先暴露可读回退，再接管外观；先保护交互，再优化像素]

## 背景

LiquidGlass-Vue 是 Bilal Abdullah Gürşen 的 [Liquid Glass UI](https://github.com/bilalgursen/liquid-glass) 的 Vue 3 移植版，基于上游提交 `476bd84`。当前版本 `0.9.0` 提供 26 组组件和 `sweepPage()` 页面转场，依赖 Vue `^3.5.0`，构建产物是 ESM 包与类型声明。

它要同时满足三类约束：玻璃必须在照片、渐变和动态内容上产生真实边缘弯折；页面可以同时放很多块玻璃且保持可交互；在不支持 WebGL2 或开启减少动态效果时仍能使用。

本文聚焦渲染主链和代表性场景，不逐个展开全部组件 API。外部知识图谱页面在核对时无法访问，因此未作为证据；以下结论均以仓库源码、配置和官方文档为准。

## 深入分析

分析按四个问题展开：系统由哪些边界组成；每个组件的输入输出与失败行为；真实用例的时序与状态；以及为什么在上下文、快照和降级上做这些取舍。每一层都先给出图，再对应源码。

## 系统全景

假设页面把一张风景照铺满背景，照片上放一张 `GlassCard`，卡片里放一个 `GlassSlider` 调节透明度。用户拖动滑杆时，滑杆自身的玻璃拇指要跟手，卡片的 tint 与 blur 要随 `v-model` 变化并重新折射照片；背景切换、滚动、图片晚加载都不能让玻璃显示过期像素。

```mermaid
flowchart TD
  accTitle: 系统由组件、渲染管线与进程边界组成
  subgraph Main[浏览器主线程]
    subgraph App[应用页面]
      Card([GlassCard]):::entry
      Slider([GlassSlider]):::entry
    end
    subgraph Render[渲染管线]
      Layer[GlassLayer]:::core
      Engine[共享 WebGL2 引擎]:::core
      Snap[(DOM 快照)]:::store
      Runtime[控件运行时]:::core
    end
    CSS[(CSS 回退)]:::warn
  end
  subgraph Proc[GPU 进程]
    GPU[(WebGL2 上下文)]:::external
  end
  Card --> Layer
  Slider --> Runtime
  Layer --> Engine
  Layer --> Snap
  Runtime --> GPU
  Engine --> GPU
  Layer -.-> CSS
```

`GlassCard` 把属性交给 GlassLayer；GlassLayer 把宿主 DOM、材质参数和画布包装成一个 `GlassView` 注册到共享引擎，并在需要时调用 DOM 快照。`GlassSlider` 不经过 `GlassLayer`，而是由控件运行时按设计单位绘制。两者都依赖浏览器提供的 WebGL2 上下文；主渲染器在无法绘制时退回 CSS 样式。

| 子系统 | 组件与入口 | 调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 材质解析 | `GlassSurfaceProvider`、`useGlassSurface`、`faceOf` | `GlassCard`、`GlassButton` 等 | 输入 `surface`、`look`；输出材质类型与 `GlassFace` | Provider 的 `computed`；材质参数是纯函数结果 | `src/components/upstream/glass-surface.ts` |
| 组件封装 | `GlassCard`、`GlassButton`、`GlassSlider` | 业务页面 | props 与插槽输入；输出宿主 DOM、`GlassLayer` 或独立画布 | Vue props、`v-model`、组件局部状态 | `src/components/GlassCard.vue`、`GlassButton.vue`、`GlassSlider.vue` |
| 渲染桥接 | `GlassLayer` | 组件封装 | 输入宿主 DOM 与 props；输出 `GlassView` 注册、背景采样、就绪标记 | 页面快照缓存、弹簧、观察器与事件监听 | `src/components/upstream/GlassLayer.vue` |
| 渲染引擎 | `getGlassEngine`、`createEngine` | GlassLayer、弹层、转场 | 输入 `GlassView`；输出 GPU 绘制并拷贝到各视图画布 | 共享 WebGL 资源、视图集合、rAF 与光照状态 | `src/components/upstream/engine.ts` |
| 背景采集 | `drawDom`、`drawAround` | GlassLayer、弹层 | 输入 DOM 子树、区域与跳过规则；输出 Canvas2D 像素与可见性标记 | 每个视图的 `page` 缓存，模块级 `WeakMap` | `src/components/upstream/dom-snapshot.ts` |
| 控件渲染 | `useGlassCanvas`、`getGlassRuntime` | GlassSlider、Switch、Radio、Checkbox | 输入 `GlassViewSpec`；输出独立画布与就绪状态 | 运行时内部视图、纹理与 rAF | `src/components/upstream/controls/glass/` |
| 场景扩展 | `useGlassPopup`、`sweepPage` | `GlassMenu`、`GlassPopover`、`GlassSelect`、`GlassActionButton` | 输入触发器、面板或 `work`/`change`；输出 morph 弹层与页面转场 | 转场 DOM 状态、弹簧与临时视图 | `src/components/upstream/popup.ts`、`glass-sweep.ts` |

职责按三条边界切开：Vue 响应式不进入渲染帧，布局与属性变化由 `GlassLayer` 翻译成命令式调用；DOM 像素来源与透镜绘制分离，快照可以缓存、跳过或降级；通用玻璃与控件玻璃分成两个运行时，避免控件的高频拖动把整页渲染器拖入复杂几何分支。

- 如果把快照合并进组件，任意玻璃变化都会重读整页布局，滚动与动画也难以复用。
- 如果每块玻璃各自创建 WebGL 上下文，组件越多越容易触发浏览器上下文上限；共享上下文则把“上下文丢失”变成影响全页的单点，必须在降级上补偿。
- 如果让 Vue 直接驱动每帧矩阵，帧内顺序会被响应式调度打散；当前设计把“谁先 step、谁后 draw”收拢到引擎循环里。

```text
src/components/
├── GlassCard.vue, GlassButton.vue, GlassSlider.vue   组件封装
├── upstream/GlassLayer.vue                           视图适配
├── upstream/engine.ts                                共享 WebGL2 引擎
├── upstream/dom-snapshot.ts                          DOM 背景快照
├── upstream/controls/glass/                          控件专用运行时
└── upstream/glass-surface.ts, popup.ts, glass-sweep.ts  材质、弹层、转场
```

**设计与实践**

- **核心设计与不变量**：`data-glass-ready` 出现前宿主保有可读 CSS 回退；卸载后不残留视图与监听器，防首帧空白与资源泄漏。
- **可迁移实践**：把浏览器能力检测放在副作用边界，而不是业务模板里。
- **适用条件与代价**：适用于能力差异大的浏览器端渲染；代价是要维护回退样式与清理路径。
- **更简单的替代**：只在支持 WebGL2 的环境提供玻璃，可省去回退与清理校验。
- **最小契约**：无引擎时不注册视图，绘制成功后才写就绪标记。
- **边界测试**：禁用 WebGL2 后页面仍可操作，卸载后监听器归零。

## 核心组件逐一拆解

下面按子系统和组件展开。每个组件先给出职责与边界，再用图说明关键分支，最后给出可对照的源码证据。

### 子系统一：Vue 封装与材质解析

#### 组件：材质解析与宿主封装

材质解析层用 `GlassSurfaceProvider`、`useGlassSurface` 与 `faceOf` 表达不同材质；组件封装层只传 `surface`、`tint`、`blur`、`look` 等意图，不直接拼 shader 参数。

```mermaid
flowchart TD
  accTitle: 材质从调用方到玻璃层的解析优先级
  A([组件显式 surface]):::entry --> B{是否传入}:::core
  B -->|是| D([使用显式材质]):::ok
  B -->|否| C[读最近 Provider]:::core
  C --> E{是否存在}:::core
  E -->|是| D
  E -->|否| F([默认 liquid]):::ok
  F --> G[计算 kind]:::core
  D --> G
  G --> H[faceOf 采样]:::warn
```

显式 `surface` 优先于最近的 `GlassSurfaceProvider`，两者都没有时落到 `liquid`。Provider 通过 `Symbol` 作为注入键并传递 `computed`，所以切换 Provider 时后代材质会响应式重算；`material="tinted"` 会把 `kind` 固定为 `liquid`，避免磨砂面与宿主底色同时着色。

`src/components/upstream/glass-surface.ts` 中的 `GlassSurfaceProvider` 与 `useGlassSurface`（节选，注释为讲解补充）：

```ts
const surfaceKey: InjectionKey<ComputedRef<GlassSurface>> = Symbol('GlassSurface')

export const GlassSurfaceProvider = defineComponent({
  name: 'GlassSurfaceProvider',
  props: { surface: { type: String as PropType<GlassSurface>, required: true } },
  setup(props, { slots }) {
    // 用 computed 提供材质，后代切换 Provider 时会重新求值
    provide(surfaceKey, computed(() => props.surface))
    return () => slots.default?.()
  },
})

export function useGlassSurface(own?: MaybeRefOrGetter<GlassSurface | undefined>, otherwise: MaybeRefOrGetter<GlassSurface> = DEFAULT_SURFACE) {
  const inherited = inject(surfaceKey, null)
  // 显式值优先，其次最近 Provider，最后默认 liquid
  return computed(() => toValue(own) ?? inherited?.value ?? toValue(otherwise))
}
```

`src/components/GlassCard.vue` 的宿主与回退结构（节选，注释为讲解补充）：

```vue
<template>
  <!-- 宿主先带 CSS 回退类，首帧绘制完成后由 data-glass-ready 接管 -->
  <div data-glass-host="" :class="[corners(), fallback[material]]" :style="look">
    <GlassLayer :surface="kind" :look="faceLook" :material="material"
      :tint="tint ?? TINT" :blur="blur ?? BLUR" :live="live"
      :swell="swell" :pull="false" :optics="glass" :except="except" />
    <span v-if="kind === 'liquid' || kind === 'hybrid' || material !== 'clear'"
      aria-hidden="true" class="pointer-events-none absolute inset-0 rounded-[inherit]"
      :style="{ zIndex: -2, boxShadow: `var(--glass-card-shadow, ${SHADOW})` }" />
    <slot />
  </div>
</template>
```

不同组件复用同一材质入口，但触发条件与输出不同：

| 用法 | 入口与输入 | 可观察输出 | 失败或边界 |
| --- | --- | --- | --- |
| 照片上的默认卡片 | `GlassCard`，`surface="liquid"`，`tint`、`blur` | 透过背景细节并在边缘弯折，宿主带阴影与文字色调 | WebGL2 不可用时保留 `backdrop-blur` 回退样式 |
| 磨砂卡片 | `GlassCard`，`tintAmount` 或 `surface="frosted"` | 背景被柔化、色调被抬起，文字更易读 | 强磨砂不显示清晰细节，适合信息层而非照片展示 |
| 按钮与分组控件 | `GlassButton`，默认 `surface` 继承 Provider，`pull` 默认开启 | 悬停膨胀、按压跟随指针并带按压光 | 禁用或 `pull=false` 时不拖动，仅保留材质 |
| 无磨砂清透卡片 | `GlassCard`，`surface="clear"` | 默认只保留边缘折射、色散与高光，无磨砂 | 可读性依赖背景；深浅色调由 `data-glass-tone` 切换 |

**设计与实践**

- **核心设计与不变量**：`Surface` 是稳定 API，`GlassFace` 是数值包；`material="tinted"` 始终走液态玻璃，防止磨砂与底色双染。
- **可迁移实践**：用 `provide/inject` 加 `computed` 建立局部主题作用域，显式参数覆盖上下文。
- **适用条件与代价**：适合组件树深处共享材质；代价是注入链不如 props 直观，调试需看组件层级。
- **更简单的替代**：全部用显式 props，或少数组件直接传一个材质对象。
- **最小契约**：显式值优先于最近 Provider，Provider 只影响后代。
- **边界测试**：外层为 `liquid`、内层为 `frosted`，切换内层材质时只有内层重算。

#### 组件：GlassLayer 渲染桥接

`GlassLayer` 是 Vue 组件与命令式引擎之间唯一的适配层。它接收 props 和宿主元素，创建自己的 2D 画布，注册 `GlassView`；每帧返回几何与材质描述，并在引擎触发 `drawn()` 时加上 `data-glass-ready`。它还负责页面快照缓存、滚动监听、指针弹簧、可见性观察和卸载清理。

```mermaid
flowchart TD
  accTitle: GlassLayer 从挂载到释放的生命周期
  A([组件挂载]):::entry --> B{引擎与画布可用}:::core
  B -->|否| C([保留 CSS 回退]):::danger
  B -->|是| D[创建并注册视图]:::core
  D --> E[引擎首帧调用 lens]:::async
  E --> F[采样背景并绘制]:::core
  F --> G([标记就绪]):::ok
  G --> H([卸载时清理]):::warn
  C --> H
```

注册前先检查 `canvas`、`host`、2D 上下文和 `engine` 是否齐全；任一为空就直接返回，宿主 CSS 回退保持可见。首帧成功后 `drawn()` 写入 `data-glass-ready`，==只有这个标记出现，宿主样式才交给玻璃接管==；上下文丢失时 `lost()` 删除该标记，回退立即重现。

`src/components/upstream/GlassLayer.vue` 的注册、清理与首帧回调（节选并简化，注释为讲解补充）：

```ts
const host = canvas?.parentElement
const ctx = canvas?.getContext('2d')
const engine = disabled ? null : getGlassEngine()
// 能力不齐时不做任何副作用：CSS 回退就是当前可用状态
if (!canvas || !host || !ctx || !engine) return

// ...构建 view：包含 step、lens、drawn、lost 等回调
const view: GlassView = {
  canvas, ctx, dirty: true, visible: false,
  step: (dt, still) => { /* 推进弹簧与过渡 */ },
  lens: (refresh) => { /* 读取尺寸、材质并采样背景 */ },
  drawn: () => {
    layerRedraws.get(canvas)?.()
    if (ready) return
    ready = true
    host.dataset.glassReady = '' // 只有真正画到画布后才撤掉回退
  },
  lost: () => {
    ready = false
    delete host.dataset.glassReady
    view.grow = 1
  },
}
engine.add(view)

onCleanup(() => {
  engine.remove(view)
  // 同时断开 IntersectionObserver、ResizeObserver、滚动与指针监听
})
```

主要触发条件可以按“谁改状态”来理解：

| 触发 | 入口 | 状态变化与可观察结果 |
| --- | --- | --- |
| 首次挂载 | `watch` 回调 | 创建 `GlassView`，`engine.add` 唤醒首帧；绘制后加 `data-glass-ready` |
| props 或 `look` 变化 | 前置 `watch` 调用 `poke()` | 标记 `page.stale = true` 并 `dirty`，下一帧重新采样背景 |
| 指针按下、悬停、拖动 | 宿主或 `trigger` 上的指针事件 | 更新弹簧与 `pressed/hovered`；`engine.wake()` 驱动帧；膨胀会写 `--glass-bend` 给内容跟随 |
| 进入或离开视口 | `IntersectionObserver` | 更新 `view.visible`；不可见时引擎跳过绘制 |
| 滚动 | `window` 捕获监听或容器滚动 | 页面滚动标记 `page.scrolled`，内部滚动更新 `page.under` 并唤醒 |
| 卸载 | `onCleanup` | `engine.remove`、断开观察器、移除监听器，清理宿主上的瞬态样式 |

**设计与实践**

- **核心设计与不变量**：引擎注册、观察器、事件与 `data-*` 标记同属一个清理域；`data-glass-ready` 只由首帧写入，防未就绪接管。
- **可迁移实践**：把领域对象注册与资源释放成对封装在组件作用域里。
- **适用条件与代价**：适合命令式渲染器嵌入响应式框架；代价是适配层变厚、缓存与事件需要自己维护。
- **更简单的替代**：每个组件自己管理 canvas，但会重复处理观察器与清理。
- **最小契约**：`GlassView` 的 `step`、`lens`、`drawn`、`lost` 四个回调；卸载必须移除视图。
- **边界测试**：模拟挂载、首帧、卸载，断言引擎集合回到基线且宿主不再带就绪标记。

**子系统小结与设计取舍**：材质解析层把 `surface` 归一为材质与参数，组件封装层提供宿主 DOM 与 CSS 回退。它们与 `GlassLayer` 共同保证重采样、首帧前可读与卸载清理；取舍是每块玻璃各持快照与定时器。

**设计与实践**

- **核心设计与不变量**：适配器只翻译属性与 DOM，不拥有着色器；注册必须返回清理函数。
- **可迁移实践**：在框架生命周期内成对管理“注册、首帧就绪、资源释放”三个动作。
- **适用条件与代价**：适合命令式渲染器；代价是适配层要处理缓存、观察器与异步资源。
- **更简单的替代**：让框架每帧重读全部布局，实现更短但成本更高。
- **最小契约**：绘制完成后再暴露 UI 就绪态，卸载时释放所有注册。
- **边界测试**：模拟 `getGlassEngine()` 返回 `null`，断言不调用 `engine.add` 且宿主仍保有回退类。

### 子系统二：共享渲染管线

#### 组件：共享 WebGL2 引擎

`engine.ts` 中的 `createEngine` 负责整个页面的通用玻璃绘制。它创建一个离屏 WebGL2 画布，维护视图集合、着色器程序、纹理、每帧调度与交互光效，并把结果拷贝到每个视图自己的 2D 画布。`getGlassEngine` 是懒加载单例入口：SSR 返回 `null`，浏览器首次调用时创建。

```mermaid
classDiagram
  accTitle: 引擎与视图的静态契约
  class GlassEngine {
    <<interface>>
    +add(view)
    +remove(view)
    +wake()
    +drive(step)
    +prepare()
    +light(view, how)
    +lit(view)
    +resolveColor(css)
  }
  class GlassView {
    <<interface>>
    +canvas
    +ctx
    +dirty
    +visible
    +step(dt, still)
    +lens(refresh)
    +lost()
  }
  class GlassLayer {
    +view
    +step()
    +lens()
    +drawn()
    +lost()
  }
  class GlassLens {
    +width
    +height
    +hx
    +hy
    +face
    +refraction
  }
  class GlassFace {
    +gamma
    +bezel
    +frost
    +tint
  }
  class GlassSurfaceProvider {
    +surface
  }
  GlassView <|.. GlassLayer
  GlassLayer ..> GlassEngine : 注册
  GlassLayer ..> GlassLens : 返回
  GlassLens *-- GlassFace : 组合
  GlassLayer ..> GlassSurfaceProvider : 注入读取
```

`GlassEngine` 定义命令式控制面，`GlassView` 定义每块玻璃的绘制面：引擎调用 `step` 推进物理状态，再调用 `lens` 取得本帧几何。`GlassLayer` 在结构上实现 `GlassView`，由 `const view: GlassView = {...}` 在编译期做结构化校验；但 `lens` 何时返回 `null`、`visible` 何时更新、`lost` 后由谁重注册，都靠运行时逻辑保证，类型系统并不约束。

图中 `<<interface>>` 对应 `GlassView`、`GlassEngine` 两个 TypeScript 对象类型，`GlassLayer` 与 `GlassSurfaceProvider` 是 Vue 组件；连线表示结构约束与注入依赖，不是运行时继承。

```mermaid
flowchart TD
  accTitle: 引擎何时运行以及如何只画变化部分
  A([wake 被调用]):::entry --> B[请求下一帧]
  B --> C[步进视图]:::core
  C --> D{可见且需绘制}:::core
  D -->|否| E[跳过]:::warn
  D -->|是| F[绘制并拷贝]:::store
  F --> G{仍有运动}:::core
  G -->|是| B
  G -->|否| H([停止 rAF]):::ok
```

`wake()` 只在没有排队帧且引擎未死亡时调用 `requestAnimationFrame`；帧循环先推进外部驱动与各视图弹簧，再决定哪些视图需要绘制。不可见或未变化的视图不会进入 `draw`，只在光照或周边镜像变化时走轻量重绘路径；当所有弹簧静止、没有脏状态和光效时，循环停止。

`src/components/upstream/engine.ts` 的着色器懒加载逻辑（节选，注释为讲解补充）：

```ts
const programFor = <T>(source: string, init: (program: WebGLProgram) => T) => {
  let program: WebGLProgram | null = null; let result: T | null | undefined
  let complete: () => boolean; let checked = -1
  const start = () => {
    if (program || result !== undefined) return
    // 真正需要该程序时才编译，避免首屏为所有材质付编译成本
    const shader = compile(gl.FRAGMENT_SHADER, source)
    program = gl.createProgram()
    if (!shader || !program) { result = null; return }
    gl.attachShader(program, vs)
    gl.attachShader(program, shader)
    gl.bindAttribLocation(program, attr, 'a')
    complete = linkWhenReady(gl, program)
    gl.deleteShader(shader)
  }
  const poll = () => {
    start()
    if (result !== undefined || !program) return result
    if (checked === frameId) return // 每帧最多查询一次完成状态，避免阻塞
    checked = frameId
    if (!complete()) return
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      if (!gl.isContextLost()) console.warn('[liquid-glass] shader failed to link', gl.getProgramInfoLog(program))
      gl.deleteProgram(program)
      result = null
      return result
    }
    return (result = init(program))
  }
  return { start, poll, disable: () => { result = null } }
}
```

**设计与实践**

- **核心设计与不变量**：未唤醒不排帧，不可见不绘制，每帧最多查询一次着色器状态，防止空转与编译阻塞。
- **可迁移实践**：用 `KHR_parallel_shader_compile` 或等价分帧轮询，避免主线程编译停顿。
- **适用条件与代价**：适合多视图共享 GPU 资源的页面；代价是首帧前需容忍程序未就绪。
- **更简单的替代**：同步编译链接，代码更短，但低端设备上可能出现可见卡顿。
- **最小契约**：视图只返回几何，不自己调用 GL；引擎独占帧循环。
- **边界测试**：100 个视图只创建一个 WebGL 上下文，静止后不再排 `requestAnimationFrame`。

#### 组件：DOM 背景快照

`dom-snapshot.ts` 解决 WebGL 不能读取页面像素的问题：`drawDom` 把目标 DOM 子树按屏幕位置重画进 Canvas2D，作为折射纹理。它不追求成为浏览器渲染器，只覆盖玻璃折射所需的常见视觉元素。

```mermaid
flowchart TD
  accTitle: drawDom 如何遍历 DOM 并处理固定定位
  A([目标元素]):::entry --> B{不可见或命中跳过}:::core
  B -->|是| X[跳过该子树]:::danger
  B -->|否| C[按层叠顺序遍历子节点]:::core
  C --> D{是否固定或粘性定位}:::core
  D -->|是| E[延后到最后绘制]:::warn
  D -->|否| F[绘制背景文字与图标]:::core
  E --> G[(写入画布并回报标记)]:::store
  F --> G
```

固定与粘性元素会延后绘制，并在 `found` 中报告 `pinned`、`touched`、`loose` 与 `text`，调用方据此判断快照在滚动后是否仍成立。`drawDom` 会在图片或 SVG 尚未就绪时调用 `onStale`，让 `GlassLayer` 标记过期并重新唤醒；它还会把被玻璃遮挡的自身宿主、`data-glass-skip` 或 `except` 命中的节点排除掉。

`src/components/upstream/GlassLayer.vue` 调用 `drawDom` 的契约（节选，注释为讲解补充）：

```ts
const found = {
  pinned: [] as Element[], touched: false, loose: false, text: false,
  within: { left: lx, top: ly, right: lx + w, bottom: ly + h },
}
drawDom(pc2, snapshotRoot(r), {
  shareLayout,
  origin: { left: lx, top: ly }, // 玻璃在视口中的位置，决定画布坐标原点
  region: reach,                // 只采集玻璃及 slack 扩展后的范围
  pinnedIn: region,             // 固定元素只画在玻璃真正读取的区域内
  skip: (el) => el === host || el.hasAttribute('data-glass-skip') || !!view.near?.includes(el) || (!!except && el.matches(except)),
  onStale: () => {
    page.stale = true
    view.dirty = true
    engine.wake() // 异步图片/SVG 加载完成后再拍一张
  },
  found,
})
```

它更像“为玻璃折射服务的专用光栅化器”，而不是浏览器渲染器：

| 能力 | 源码事实 | 对设计的影响 |
| --- | --- | --- |
| 背景、渐变、图片、圆角、文字、SVG | `paintBackgrounds`、`drawText`、`drawSvg` 等函数覆盖 | 常见营销页与卡片场景不必额外截图 |
| 单渐变遮罩、`backdrop-filter` | 代码只处理一种 mask 渐变与有限 backdrop 分支 | 复合遮罩需自行补充或避免依赖 |
| 跨域图片 | `isClean` 用 1×1 画布读回像素探测 | 无 CORS 的图片被排除，避免纹理污染 |
| 固定/粘性元素、滚动 | 输出 `pinned`、`touched`、`loose` 标记 | 快照能否跨滚动复用由这些标记决定 |
| 不支持的 CSS | 阴影、锥形渐变、旋转、伪元素未实现 | 这些内容在玻璃下可能缺失，需要降级或改用真实截图 |

**设计与实践**

- **核心设计与不变量**：跨域资源先探测再绘制，快照结果可判定是否过期，防止画布污染与过期像素。
- **可迁移实践**：给自研快照器配齐“跳过规则、过期回调、可见性元数据”三件套。
- **适用条件与代价**：适合背景以常见 CSS 视觉为主的页面；代价是维护一个受限的 CSS 子集。
- **更简单的替代**：要求背景使用单张图片或 canvas，可完全跳过 DOM 遍历。
- **最小契约**：`drawDom` 只负责画，不负责调度与缓存。
- **边界测试**：无 CORS 图片应被安全跳过，不能导致 WebGL 纹理上传失败。

#### 组件：控件运行时

Slider、Switch、Radio 与 Checkbox 不经过通用 `GlassView`，而是用 `useGlassCanvas` 延迟导入控件专用运行时。它们把尺寸换算成设计单位，用专用着色器绘制轨道与透镜。

```mermaid
flowchart TD
  accTitle: 控件运行时的异步挂载与恢复
  A([控件挂载]):::entry --> B[动态导入运行时]:::async
  B --> C{WebGL2 可用}:::core
  C -->|否| D([显示 CSS 回退]):::danger
  C -->|是| E[等待首帧]:::core
  E --> F([隐藏回退显示画布]):::ok
  F --> G[上下文丢失]:::warn
  G -->|1 秒| D
  G -->|恢复| H([重新绘制]):::ok
```

`useGlassCanvas` 在 `canvasRef` 出现后才动态加载运行时，加载完成前 `ready` 为 `false`，模板继续显示轻量 CSS 轨道和拇指。运行时创建视图时先调用 `onGone(true)` 隐藏画布，真正完成首帧后才 `onGone(false)`；监听 `webglcontextlost` 后启动 1 秒计时，超时仍不可用就回到 CSS 外观，`webglcontextrestored` 时重建程序与纹理。

`src/components/upstream/controls/glass/useGlassCanvas.ts` 的挂载与释放（节选，注释为讲解补充）：

```ts
watch(canvasRef, (canvas, _, cleanup) => {
  if (!canvas) return
  let disposed = false
  import('./runtime') // 只有页面真的出现控件时才加载专用着色器
    .then(({ getGlassRuntime }) => getGlassRuntime())
    .then(runtime => runtime.createView(canvas, () => viewSpec.value, gone => {
      if (disposed) return
      canvas.style.visibility = gone ? 'hidden' : '' // 未就绪前隐藏画布，露出 CSS 回退
      ready.value = !gone
    }))
    .then(view => {
      if (disposed) view.dispose()
      else {
        handle = view
        view.invalidate()
      }
    })
    .catch(() => { if (!disposed) ready.value = false })

  cleanup(() => {
    disposed = true // 异步导入还没有结束时，防止晚到的 view 泄漏
    handle?.dispose()
    handle = undefined
    ready.value = false
  })
}, { flush: 'post' })
```

两个渲染器的差异是理解项目结构的关键：

| 维度 | 通用引擎 `engine.ts` | 控件运行时 `controls/glass/runtime.ts` |
| --- | --- | --- |
| 服务对象 | `GlassLayer`、弹层、扫幕转场 | Slider、Switch、Radio、Checkbox |
| 几何输入 | `GlassLens`，支持 face、镜像、拉拽、液滴等复杂形状 | `GlassViewSpec` 与 `LensState`，按设计单位描述轨道与透镜 |
| 着色器 | 通用透镜程序，按材质组合参数 | 控件专用程序，尽量减少 uniform 分支 |
| 加载方式 | `getGlassEngine` 同步懒创建 | `import('./runtime')` 动态加载 |
| 上下文丢失 | 调用 `lost()` 清标记、释放引擎引用，现有视图回到 CSS | 1 秒后回退，恢复事件触发重绘与重建 |
| 适用场景 | 数量较多、形状多样、需统一光效的玻璃表面 | 高频拖动、需要精确跟手与固定尺寸的控件 |

**设计与实践**

- **核心设计与不变量**：异步 `createView` 晚到必须销毁，`ready` 只能在首帧后为真，防止空白画布与视图泄漏。
- **可迁移实践**：高频控件使用懒加载专用渲染器，并把 `invalidate`、`dispose` 收进句柄。
- **适用条件与代价**：适合拖动频繁、几何相对固定的控件；代价是两套 shader 需要同步维护。
- **更简单的替代**：全部复用通用引擎，实现统一但控件拖动时几何计算更重。
- **最小契约**：创建返回句柄，句柄提供 `invalidate` 与 `dispose`。
- **边界测试**：运行时加载完成前立即卸载组件，断言没有遗留视图或隐藏画布。

**子系统小结与设计取舍**：通用引擎、控件运行时与快照器分别负责通用绘制、控件绘制与像素来源；共同保证资源上限、按需绘制与可预测降级。取舍是接受两套渲染器与受限快照器。

**设计与实践**

- **核心设计与不变量**：绘制器不读取业务 DOM，快照器不决定何时绘制，快照结果带失效语义。
- **可迁移实践**：把最贵的步骤（像素采集）从渲染循环中建模出来，用失效标记与元数据驱动复用。
- **适用条件与代价**：适合多块玻璃共享视觉体系、浏览器能力不一的页面；代价是维护快照子集与失效规则。
- **更简单的替代**：每块玻璃直接用 `backdrop-filter`，实现简单但无法产生真实折射。
- **最小契约**：快照可复用、可作废，绘制只消费结果。
- **边界测试**：60 个静态卡片切到 `live=true`，确认只有需要跟随背景的视图进入高频重采样。

### 子系统三：场景扩展

#### 组件：弹层 Morph 与扫幕转场

`useGlassPopup` 与 `sweepPage` 把共享引擎用于形态变化和页面切换。弹层支持 `stretch`、`morph`、`grow` 三种打开方式；扫幕在 `work` 完成后执行 `change`。

```mermaid
sequenceDiagram
  accTitle: 弹层如何从触发器长成玻璃面板
  participant U as 用户
  participant A as GlassPopupAnchor
  participant P as GlassPopup
  participant E as 共享引擎
  participant S as GlassPopupSurface
  U->>A: 打开菜单
  A->>P: setTrigger 绑定画布
  P->>E: add triggerView
  U->>S: 面板挂载并打开
  S->>P: setPanel 绑定画布
  P->>E: add panelView
  loop 每一帧
    E->>P: step 与 lens
    P-->>S: 形状与背景
  end
  P->>E: 卸载时移除视图
```

`GlassPopupAnchor` 和 `GlassPopupSurface` 只负责在挂载后把 `<canvas>` 交给 `setTrigger` / `setPanel`，真正的形状插值由 `popup.ts` 中的弹簧与 `shape` 函数完成。关闭时玻璃缩回触发器；绑定清理时，控制器返回的清理函数才把视图从引擎移除；`setTempo` 与 `setSurface` 允许在打开期间切速度与材质，而不重启整个 morph。

```mermaid
flowchart TD
  accTitle: 扫幕转场在什么条件下真正启动
  A([调用 sweepPage]):::entry --> B{环境允许转场}:::core
  B -->|否| R([返回 false]):::danger
  B -->|是| C{WebGL2 可用}:::core
  C -->|否| R
  C -->|是| D{波浪路径可用}:::core
  D -->|是| W[波浪转场]:::core
  D -->|否| E[色带转场]:::warn
  W --> T([返回 true]):::ok
  E --> T
```

`canSweep()` 要求页面可见、浏览器提供 `document.startViewTransition`、没有开启减少动态效果且当前没有转场在播放；在此之上还需要 `getGlassEngine()` 返回可用引擎。条件不满足时 `sweepPage` 返回 `false`，调用方必须自己执行一次 `change`，否则页面不会更新。README 也明确提示了这一契约，这是使用扫幕时最容易踩的边界。

::warning[sweepPage 返回 false 时调用方必须自行执行页面更新]

`src/components/upstream/GlassPopupSurface.vue` 与 `glass-sweep.ts` 暴露的接入契约（节选，注释为讲解补充）：

```ts
// GlassPopupSurface.vue：把面板画布、占位元素与阴影绑定给弹层控制器
watch(() => [canvas.value, hold.value, shadow.value, props.popup] as const, ([element, hold, shadow, popup], _, cleanup) => {
  if (element && hold && shadow) cleanup(popup.setPanel(element, hold, shadow))
}, { flush: 'post' })

// glass-sweep.ts：work 完成后执行 change；返回 false 时调用方必须兜底
const started = sweepPage({ ...sweepFrom(button), work, change })
if (!started) {
  await change() // 例如执行一次路由更新，保证页面只更新一次
}
```

**设计与实践**

- **核心设计与不变量**：`sweepPage` 返回 `false` 时页面更新归调用方；弹层与转场视图在绑定解除时移出引擎，防悬挂。
- **可迁移实践**：把“动画是否可播放”做成显式返回值，并让调用方处理失败分支。
- **适用条件与代价**：适合依赖新浏览器 API 的可选增强；代价是测试矩阵与调用方分支变多。
- **更简单的替代**：不提供转场，直接切换页面，或使用 CSS 过渡。
- **最小契约**：启动函数返回布尔值，仅在 `true` 时接管页面变化。
- **边界测试**：强制 `startViewTransition` 不存在，断言 `sweepPage` 返回 `false` 且 `change` 只执行一次。

**子系统小结与设计取舍**：场景扩展把共享引擎复用于弹层与页面转场，共享弹簧、着色与快照能力；共同保证活动视图在绑定解除后退出引擎。取舍是复杂度留在弹层与转场的时序里。

**设计与实践**

- **核心设计与不变量**：可选场景独立入口，启动返回布尔结果；失败时业务更新不被跳过。
- **可迁移实践**：把形态变化封装成插件式场景，不让主渲染器知道业务路由。
- **适用条件与代价**：适合需要统一观感的强动效场景；代价是场景模块长、浏览器要求高。
- **更简单的替代**：使用 CSS 过渡或路由自带过渡，但会失去逐帧玻璃形变。
- **最小契约**：启动进入前检查能力，退出后恢复 DOM。
- **边界测试**：减少动态效果模式下调用 `sweepPage`，确认返回 `false` 且页面仍按业务更新。

## 核心运行链路

继续使用“照片上的卡片 + 透明度滑杆”这一用例。下面把首帧、状态生命周期、拖动更新与降级分别展开，所有参与者名称与系统全景图保持一致。

先看首次挂载：卡片必须先于滑杆完成首帧吗？并不要求，两者各自注册，但卡片只有等到引擎绘制完成才会显示玻璃外观。

```mermaid
sequenceDiagram
  accTitle: 首次挂载时玻璃如何就绪
  participant App as 应用
  participant Card as GlassCard
  participant Layer as GlassLayer
  participant Engine as 共享引擎
  participant Snap as DOM 快照
  participant GPU as WebGL2
  App->>Card: 挂载并传入 surface 与 tint
  Card->>Layer: 渲染宿主与 canvas
  Layer->>Engine: getGlassEngine
  Engine-->>Layer: 返回单例引擎
  Layer->>Engine: add view
  Engine->>Engine: wake 安排首帧
  Engine->>Layer: step 与 lens
  Layer->>Snap: drawDom 采集背景
  Snap-->>Layer: 返回 Canvas2D 像素
  Layer-->>Engine: 返回背景与 GlassLens
  Engine->>GPU: 绘制透镜
  GPU-->>Engine: 返回合成结果
  Engine->>Layer: 拷贝到视图画布
  Layer-->>Card: 写入 glassReady
```

时序中的“引擎调用 `lens`”不是同步返回一次就结束：`lens` 内部会刷新尺寸与材质、决定是否重拍页面快照、按需返回 `GlassLens`；引擎拿到几何后才组织 uniform 并绘制。`GlassCard` 只在帧末通过 `drawn()` 得到就绪通知，Vue 的响应式更新并不参与这一帧的调度。

视图在注册后并不是立刻处于“就绪”，它还要经过可见性、绘制、离屏和降级几个状态：

```mermaid
stateDiagram-v2
  accTitle: 一个玻璃视图的生命周期
  [*] --> 已注册: 挂载且引擎可用
  [*] --> 回退: 无 WebGL2
  已注册 --> 就绪: 首帧 drawn
  就绪 --> 离屏: 离开视口
  离屏 --> 就绪: 回到视口
  已注册 --> 回退: 上下文丢失
  已注册 --> [*]: 卸载
  就绪 --> 回退: 上下文丢失
  离屏 --> 回退: 上下文丢失
  回退 --> [*]: 卸载
  就绪 --> [*]: 卸载
  离屏 --> [*]: 卸载
```

| 状态 | 进入条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已注册 | `engine.add(view)` 成功 | 观察到 `visible` 后等待首帧；`data-glass-ready` 尚不存在 | 触发重绘、修改 props；不能假定玻璃已出现 |
| 就绪 | 引擎首次调用 `drawn()` | `data-glass-ready` 写入，CSS 回退隐藏；可接收指针拖动与弹簧 | 交互、改材质、触发 `poke()` |
| 离屏 | `IntersectionObserver` 报告不可见 | 引擎跳过绘制；画布保留最后一帧；`visible=false` | 回到视口时 `dirty` 并重绘 |
| 回退 | 启动时无引擎或 `webglcontextlost` | `lost()` 删除就绪标记，2D 画布被清空，CSS 外观显示 | 仍可点击、输入；主引擎现有视图不自动重注册 |
| 卸载 | 组件作用域销毁 | 从引擎移除视图、释放纹理、断开监听器 | 不再参与任何帧 |

接着拖动滑杆。这里有两个并行更新：滑杆自己的运行时即时重绘拇指；卡片通过 `v-model` 派生出的 `tint` 与 `blur` 属性变化，再由 `GlassLayer` 的 watcher 触发背景重采样。

```mermaid
sequenceDiagram
  accTitle: 拖动滑杆后卡片如何跟随重绘
  participant U as 用户
  participant S as GlassSlider
  participant R as 控件运行时
  participant V as Vue 状态
  participant L as GlassLayer
  participant E as 共享引擎
  U->>S: 拖动滑杆
  S->>R: 更新 fraction 并 invalidate
  R->>R: 步进弹簧并绘制滑杆
  S->>V: 更新 transparency
  V-->>L: 传入新的 tint 与 blur
  L->>L: watcher 触发 poke
  L->>E: dirty 与 wake
  E->>L: 下一帧 lens refresh 采样
  L->>E: 新背景与透镜
  E->>E: 绘制并拷贝
```

滑杆与卡片没有直接函数调用，二者只通过 Vue 状态耦合；这保证了滑杆运行时可以独立加载，也意味着卡片何时重采样由 `GlassLayer` 的 watcher 决定。`poke()` 会把 `page.stale` 置真并 `dirty`，因此即使只是 tint 改色，也会走一次完整的背景重拍，而不是只更新 uniform。

如果 WebGL2 不可用或运行中丢失上下文，责任方如下：

```mermaid
sequenceDiagram
  accTitle: 引擎不可用或丢失时如何回退
  participant U as 用户
  participant L as GlassLayer
  participant E as 共享引擎
  participant G as WebGL2
  participant C as CSS 回退
  alt 启动时无 WebGL2
    L->>E: getGlassEngine
    E-->>L: 返回 null
    L->>C: 保留回退样式
  else 运行中上下文丢失
    G-->>E: webglcontextlost
    E->>L: 调用 lost 清除 glassReady
    L->>C: 显示回退样式
    E->>E: 标记 dead 并释放引擎引用
    E->>E: 外部驱动继续 coast
  end
  U->>U: 仍可点击与输入
```

启动时 `getGlassEngine` 返回 `null`，`GlassLayer` 的初始化检查直接退出，宿主原本的 CSS 类完整保留；运行中 `webglcontextlost` 会把引擎标记为 `dead`，清空所有视图画布并释放引擎引用。==主引擎没有恢复监听器，已有玻璃不会自动回到 GPU 外观==，而控件运行时会在恢复事件后重绘；这是两套渲染器在可靠性上的实际差异。

::warning[主引擎上下文丢失后不会自动为已有视图重建，需重新挂载或由业务层处理]

## 关键机制与设计取舍

### 机制：单 WebGL2 上下文的多视图合成

**读图目标**：看清多个玻璃视图如何共享一个上下文，同时各自得到可显示的结果画布。

```mermaid
sequenceDiagram
  accTitle: 多个玻璃视图如何共用一个上下文
  participant L1 as 视图一
  participant L2 as 视图二
  participant E as 共享引擎
  participant G as GPU
  participant C as 各自画布
  E->>L1: step 与 lens
  L1-->>E: 形状与背景
  E->>L2: step 与 lens
  L2-->>E: 形状与背景
  loop 每个需要重绘的视图
    E->>G: 绘制到离屏画布
    G-->>E: 返回像素结果
    E->>C: drawImage 拷贝到该视图
  end
```

浏览器对同时存活的 WebGL 上下文数量有限制，而玻璃组件在页面上可能很多。项目只创建一个 `glCanvas`，所有透镜都画到它上面，再按每个视图的矩形拷贝进各自的 2D 画布。这样每个组件仍然只是一个普通 2D 画布，但 GPU 侧共享程序、纹理缓存和绘制管线；代价是每帧多一次读回拷贝，且上下文丢失会同时影响所有视图。

`src/components/upstream/engine.ts` 的共享上下文与结果拷贝（节选，注释为讲解补充）：

```ts
const glCanvas = document.createElement('canvas')
const gl = glCanvas.getContext('webgl2', {
  alpha: true, premultipliedAlpha: true, antialias: false,
  depth: false, stencil: false, // 玻璃只需要 2D 合成，不要深度与模板缓冲
})
if (!gl) return null

// 每个视图独立绘制后，把本次结果区域拷入该视图自己的 2D 画布
const only = bottom < devH ? { x: 0, y: 0, w: devW, h: bottom } : shownOf(m, dpr, devW, devH, count, !!glow?.halo)
if (only) {
  gl.enable(gl.SCISSOR_TEST)
  gl.scissor(only.x, devH - only.y - only.h, only.w, only.h) // 只清与只拷该视图的有效区域
}
gl.drawArrays(gl.TRIANGLES, 0, 3)
v.ctx.clearRect(0, 0, devW, bottom)
if (only) {
  gl.disable(gl.SCISSOR_TEST)
  // WebGL 原点在左下，2D canvas 在左上，拷贝前翻转 y
  v.ctx.drawImage(glCanvas, only.x, glCanvas.height - devH + only.y, only.w, only.h, only.x, only.y, only.w, only.h)
} else {
  v.ctx.drawImage(glCanvas, 0, glCanvas.height - devH, devW, devH, 0, 0, devW, devH)
}
```

| 方案 | 优点 | 代价 | 适用 |
| --- | --- | --- | --- |
| 单个共享上下文加逐视图拷贝 | 规避上下文数量限制，统一光照与资源缓存 | 上下文丢失影响全页；拷贝占带宽 | 多块玻璃、统一材质体系 |
| 每块玻璃独立上下文 | 故障隔离好，代码直观 | 很快撞上浏览器上限，重复编译着色器 | 玻璃数量很少的页面 |
| CSS `backdrop-filter` | 无 WebGL 成本，实现简单 | 无法做真实边缘折射、色散与交互形变 | 回退层或纯磨砂场景 |

**设计取舍**：共享上下文是“用受控的耦合换资源上限”，因此必须用上下文丢失降级、按需拷贝和帧循环停歇来补偿。类型上 `GlassView` 把“每帧要返回什么”固定下来，运行时则保证只有可见且脏的视图参与绘制；源码没有为每个视图维护单独上下文，所以“上下文隔离”不是这个设计的承诺。

### 机制：背景快照的复用与失效

**读图目标**：理解哪些情况可以直接复用上一张页面快照，哪些情况必须重拍。

```mermaid
flowchart TD
  accTitle: GlassLayer 何时重拍页面背景
  A([请求背景]):::entry --> B{page.stale}:::core
  B -->|是| P[(drawDom 重拍)]:::store
  B -->|否| C{holds 成立}:::core
  C -->|是| D{仅颜色变化}:::core
  D -->|是| P
  D -->|否| K([复用旧快照]):::ok
  C -->|否| E{moved 或 aged}:::core
  E -->|是| P
  E -->|否| K
```

每个 `GlassLayer` 持有一份 `page` 状态：画布缓存、上次采样时的位置与滚动偏移、是否仍可复用、是否有固定元素、是否因内部滚动而需要跟随。`page.stale` 是强制作废信号，props 变化、图片加载完成、主题切换等都会置真；其余情况走空间复用判断。

```mermaid
flowchart TD
  accTitle: 滚动与动画如何影响快照复用
  A([滚动或动画更新]):::entry --> B{页面整体滚动}:::core
  B -->|是| C[玻璃随页面滚动]:::core
  B -->|否| D{容器下滚动}:::core
  D -->|是| E[跟随并高频重拍]:::warn
  D -->|否| F{开启 live 模式}:::core
  F -->|是| G[按 12ms 节拍重拍]:::warn
  F -->|否| H([静止后补拍]):::ok
```

滚动时玻璃和它背后的页面一起移动，位置差 `dx/dy` 接近零且页面整体刚性滚动，快照仍然有效；若玻璃不动而下方容器滚动，`page.under` 会让它按 `live` 的节奏跟随。`slack` 给玻璃预留移动空间后，静止页面上的玻璃在预留范围内移动可以直接复用旧图，直到离开范围或静止超过 120ms 再重拍。

==快照可复用不等于永远正确：位置、时间、滚动来源任一不成立都要重拍==。

`src/components/upstream/GlassLayer.vue` 的 `again` 判定（节选，注释为讲解补充）：

```ts
const still = !live && (
  scrollX === page.sx && scrollY === page.sy
    ? touching.every((el) => page.painted.includes(el))
    : page.rigid && !touching.length && !page.pins.some((b) => b.right > dx - padX && b.left < dx + w + padX && b.bottom > dy - padTop && b.top < dy + h + padBottom)
)
const rides = still && page.size === `${target.width}:${target.height}` && Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05
// holds：快照为 slack 预留了空间，且玻璃仍完全落在快照范围内
const holds = page.ex + page.ey > 0 && still && at.a === page.a && at.d === page.d
  && dx - padX > page.box.left - 0.05 && dy - padTop > page.box.top - 0.05
  && dx + w + padX < page.box.right + 0.05 && dy + h + padBottom < page.box.bottom + 0.05
const following = page.under > 0 && now - page.under < 80
const byScroll = page.scrolled
page.scrolled = false
// 仅当以下任一条件成立时才重新采集
const aged = now - page.at > (live || following ? 12 : 120)
const carried = rides && byScroll
// recoloured 由当前填充色与上次 page.fill 比较得出
const again = !!page.ctx && (page.stale || ((holds && !following) ? recoloured : (moved && !rides) || (aged && !carried)))
```

| 变量 | 含义 | 对重拍的影响 |
| --- | --- | --- |
| `page.stale` | 外部强制过期：props、图片、主题、near 变化 | 立即重拍，不看其他条件 |
| `holds` | 预留了 `slack` 空间且玻璃仍在框内 | 可复用；只检查 `recoloured` |
| `rides` | 页面整体滚动带着玻璃走，位置差小于 0.05px | 可复用，滚动结束后再补拍 |
| `following` | 玻璃下有容器正在滚动 | 按高频节拍重拍，阻止 `slack` 复用 |
| `aged` | 超过 120ms，或 `live` 下超过 12ms | 静止/动画场景分别控制采样率 |
| `carried` | 页面整体滚动携带玻璃 | 避免滚动中每 120ms 重拍造成卡顿 |

**设计取舍**：状态机从空间、时间、滚动来源判断快照是否可信，避免滚动与 `slack` 场景反复重拍。代价是条件密集，维护者要同时理解布局、滚动与 `IntersectionObserver`；没有动态背景时可简化为“props 变化或 120ms 后重拍”。

### 机制：材质解析与无 WebGL 降级

**读图目标**：看清 `kind`、`face` 与引擎可用性如何共同决定玻璃走折射、磨砂还是 CSS 回退。

```mermaid
flowchart TD
  accTitle: 材质解析如何决定采样与着色路径
  A([挂载玻璃层]):::entry --> B{引擎与画布可用}:::core
  B -->|否| C([保留 CSS 回退]):::danger
  B -->|是| D{是否液态玻璃}:::core
  D -->|是| E[DOM 折射路径]:::store
  D -->|否| F[预置 GlassFace]:::core
  E --> G([统一透镜绘制]):::ok
  F --> G
```

`liquid` 不生成 `GlassFace`，走“采样 DOM 背景 + 透镜弯折”的路径；`frosted`、`hybrid` 与 `clear` 会先由 `faceOf` 算出一组着色数值，再交给同一个 `GlassLens`。`hybrid` 在浅色页上引入跟随指针的高光，在深色页上改用 `kitLight` 并去掉外发丝线；`clear` 默认把磨砂与抬色归零，只留下边缘折射、色散与高光；显式传入 `tintColor` 时仍可着色。

```mermaid
flowchart TD
  accTitle: 降级触发与责任方
  A([出现异常或能力缺失]):::entry --> B{触发类型}:::core
  B -->|无引擎| C[保留 CSS 外观]:::warn
  B -->|上下文丢失| D[清除就绪标记]:::danger
  B -->|宿主不可快照| E[不接管宿主样式]:::warn
  C --> F([组件仍可交互]):::ok
  D --> F
  E --> F
```

无 WebGL2 时 `getGlassEngine()` 返回 `null`，`GlassLayer` 不注册、不写 `data-glass-ready`；上下文丢失时引擎调用 `lost()` 并清空画布。宿主如果含有无法快照的背景图或没有可读填充/边框，`unpaintable` 会令 `lens` 返回 `null`，同样不接管样式。这三种情况最终都保留组件原有的 CSS 外观，而不是显示一块空白画布。

`src/components/upstream/engine.ts` 的上下文丢失处理与单例入口（节选，注释为讲解补充）：

```ts
glCanvas.addEventListener('webglcontextlost', () => {
  dead = true
  for (const v of views) {
    v.lost() // 通知视图删除 data-glass-ready
    v.ctx.clearRect(0, 0, v.canvas.width, v.canvas.height)
  }
  // 引擎写过的宿主位移与缩放要还原，否则交互后宿主会停在偏移位置
  for (const [v, p] of pulls) {
    const host = hostOf(v)
    v.held = false
    if (host && p.moved) host.style.translate = ''
    if (host && p.scaled) host.style.scale = ''
  }
  pulls.clear()
  startCoast() // 外部运动驱动仍要继续，不能因为不绘制就冻结交互
  engine = undefined // 后续 getGlassEngine 会为新挂载重新创建
})

export function getGlassEngine(): GlassEngine | null {
  if (typeof window === 'undefined') return null // SSR 不创建 WebGL
  if (engine === undefined) engine = createEngine()
  return engine
}
```

| 触发 | 可观察结果 | 责任方 |
| --- | --- | --- |
| 启动时无 WebGL2 | 玻璃外观不接管，CSS 磨砂可见；滑杆等仍可操作 | `GlassLayer` 的初始化检查 |
| `webglcontextlost` | 所有通用视图 `lost()`、画布清空、引擎引用释放 | `createEngine` 的丢失监听 |
| 控件运行时上下文丢失 | 1 秒后显示 CSS 回退；恢复事件后重建并重绘 | `controls/glass/runtime.ts` |
| 宿主有背景图或不可读样式 | `unpaintable` 为真，`lens` 返回 `null` | `GlassLayer` 的材质读取 |
| SSR 渲染 | 不调用 WebGL，只输出带回退类的标记 | `getGlassEngine` 与 Vue 生命周期 |

**设计取舍**：主引擎选择“丢失即清理”，不自动重建已有视图，避免 GPU 不稳定时反复抖动；代价是已有玻璃需要重新挂载。控件运行时选择恢复后重建，因为它需要持续跟手且视图结构单一。

### 机制：交互弹簧与帧内顺序

**读图目标**：理解一次交互如何进入唯一帧循环，并在同一帧内完成“先更新、后测量、再绘制”。

```mermaid
flowchart TD
  accTitle: 一帧内交互与绘制的先后顺序
  A([wake 安排帧]):::entry --> B[先步进外部驱动]:::core
  B --> C[再步进各视图弹簧]:::core
  C --> D[更新拉拽与光照]:::core
  D --> E[只绘制可见且变动的视图]:::core
  E --> F{仍在运动或需要过渡}:::core
  F -->|是| A
  F -->|否| G([停止帧循环]):::ok
```

帧循环的顺序不是随意的：外部驱动（例如 `followGlass` 里逐帧测量高度变化的 DOM）必须先步进，随后才调用每个视图的 `step` 与 `lens`，否则玻璃会用到上一帧的布局。拉拽与光照在 `step` 之后处理，让本帧的 `grow` 和按压状态参与几何计算；绘制结束后才根据是否仍有运动决定是否续帧。

`src/components/upstream/engine.ts` 的帧入口（节选并简化，注释为讲解补充）：

```ts
const frame = (now: number) => {
  raf = 0
  if (dead) return
  frameId++
  if (pending?.()) pending = undefined // 上帧 GPU 工作若已排空就清理 fence，不忙等
  const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60
  last = now
  const still = reduced.matches // 减少动态效果：弹簧直接落到目标
  let running = pointer.mix !== target
  if (stepDrivers(dt)) running = true // 外部驱动的布局先更新，本帧绘制才能跟上
  for (const v of views) {
    const stepped = v.step(dt, still)
    if (!v.visible) continue // 离屏视图不参与绘制，但仍先完成自己的状态步进
    if (stepped || v.dirty || v.repaint) draw(v, v.dirty, /* ... */)
  }
  ranLast = running
  if (running) wake()
  else last = 0
}
```

| 触发 | 是否启动帧循环 | 说明 |
| --- | --- | --- |
| 弹簧仍在运动 | 是，且每帧续排 | 指针、按压、液滴分离等由 `step` 返回真 |
| 视图 `dirty` 或需要重采样 | 是 | 仅绘制该视图需要的部分 |
| 按压光效或周边镜像渐变 | 是 | 光照也可能单独触发重绘 |
| 没有任何变化 | 否 | `wake` 不再排帧，`last` 归零 |

**设计取舍**：单 rAF 让所有玻璃共享时间基准，顺序确定、易于离屏裁剪与全局降级；代价是单个 `lens` 过重会拖慢所有玻璃。源码用“可见才绘制、静止即停、减少动态效果时冻结弹簧”缓解，材料未说明有 OffscreenCanvas 计划。

## 实践建议与设计启示

### 最小接入与运行边界

**读图目标**：看清从安装到首帧实际经过哪些文件与组件，以及服务端和浏览器的分界。

```mermaid
flowchart TD
  accTitle: 接入组件库需要的最小路径
  A([main.ts]):::entry --> B[导入风格样式]:::core
  B --> C[挂载 App]
  C --> D[Provider 包裹]:::core
  D --> E[卡片与滑杆]:::entry
  E --> F[注册渲染层]:::core
  F --> G([GPU 或 CSS 回退]):::ok
```

接入只需要三步：在入口导入 `@thegw/liquidglass-vue/style.css`，用 `GlassSurfaceProvider` 声明默认材质，然后在有真实背景的容器里放组件。`Provider` 不渲染额外 DOM，只通过 `provide/inject` 向下传递材质；`GlassCard` 自带回退样式，不需要业务方额外写加载态。

`src/main.ts`（按 README 示例整理，注释为讲解补充）：

```ts
import { createApp } from 'vue'
import App from './App.vue'
// 库的样式包含玻璃宿主、回退外观与基础动画规则
import '@thegw/liquidglass-vue/style.css'

createApp(App).mount('#app')
```

`src/App.vue`（在 README 最小示例上补充 Provider 与背景，简化示意）：

```vue
<script setup lang="ts">
import { computed, ref } from 'vue'
import { GlassCard, GlassSlider, GlassSurfaceProvider } from '@thegw/liquidglass-vue'

const transparency = ref(50)
const tint = computed(() => 1 - transparency.value / 100)
</script>

<template>
  <GlassSurfaceProvider surface="liquid">
    <div class="scene">
      <GlassCard class="panel" :tint="tint" :blur="3 * tint">
        <GlassSlider v-model="transparency" label="透明度 (%)" :max="100" />
      </GlassCard>
    </div>
  </GlassSurfaceProvider>
</template>

<style scoped>
.scene { display: grid; place-items: center; min-height: 20rem;
  background: linear-gradient(120deg, #81d8ff 36%, #a596ff 36% 58%, #ffbf91 58%); }
.panel { box-sizing: border-box; width: min(90%, 22rem); padding: 1.5rem; }
</style>
```

```mermaid
flowchart TD
  accTitle: 服务端与浏览器的运行边界
  subgraph SSR[服务端]
    R([Vue 渲染]):::entry
    N[不创建 WebGL2]:::warn
  end
  subgraph Browser[浏览器]
    H([水合与挂载]):::entry
    L[注册玻璃层]:::core
    G[WebGL2 引擎]:::core
    C[(CSS 回退)]:::store
  end
  R --> N --> C
  H --> L --> G
  L -.-> C
```

服务端只输出带回退类的 HTML，`getGlassEngine` 在 `typeof window === 'undefined'` 时返回 `null`；浏览器水合后才创建引擎并注册视图。因此首屏不会因为等待 GPU 而空白，但玻璃折射一定发生在客户端，不能期待 SSR 输出最终折射像素。部署上这是纯静态前端资源包，没有额外服务端进程；要检查的是浏览器是否允许 WebGL2、图片是否带 CORS 头，以及 CSP 是否拦截运行时注入的 `<style>`。

### 选型与排障

**选型读图目标**：在写代码前决定材质、动态采样和降级策略。

```mermaid
flowchart TD
  accTitle: 材质与采样模式如何选型
  A([需要玻璃效果]):::entry --> B{背景是否持续变化}:::core
  B -->|是| C[开启 live 采样]:::warn
  B -->|否| D{需要柔化背景吗}:::core
  D -->|是| E[选择磨砂材质]:::core
  D -->|否| F[选择清透材质]:::core
  E --> G([检查深浅色对比与回退]):::ok
  F --> G
```

静态背景上的卡片优先保持默认 `live=false`，让快照按 120ms 或位置变化复采；只有背景视频、轮播或持续动画时才按层开启 `live`。需要文字可读性时选 `frosted`，需要边缘高光与指针跟随选 `hybrid`，要透出照片细节选 `liquid`，只保留折射与高光选 `clear` 并接受更弱的文字对比。

**排障读图目标**：按可观察症状定位是能力缺失、快照失败还是采样过频。

```mermaid
flowchart TD
  accTitle: 玻璃不显示或卡顿时如何排查
  A([观察症状]):::entry --> B{完全没有折射}:::core
  B -->|是| C{WebGL2 可用吗}:::core
  C -->|否| D([确认回退设计]):::warn
  C -->|是| E[检查宿主样式]:::core
  B -->|否| F{只在滚动或交互时卡顿}:::core
  F -->|是| G([检查采样频率]):::warn
  F -->|否| H([检查图片与上下文]):::danger
```

完全没有折射时，先看是能力问题还是宿主被判定为不可快照：前者会保留 CSS 回退且控制台可能没有报错，后者通常与宿主背景图、非 solid 边框或透明填充有关。只在滚动或交互时卡顿，优先排查 `live`、内部滚动容器与 `slack` 是否让快照每帧重拍；如果只在特定图片附近异常，检查图片是否跨域且缺少 CORS，导致 `isClean` 跳过或画布读取失败。

### 迁移对照与简化路径

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 多块玻璃共享 GPU 资源，但不能耗尽上下文 | 一个上下文加视图结果画布 | 若改用 Canvas2D/WebGPU，需要替换 `Engine` 内部与拷贝路径 | 创建 50 个视图，断言只初始化一个 GPU 上下文 |
| WebGL 无法读取页面像素 | 快照与绘制分离，快照带失效判定 | 若背景只是单张图片/画布，删除 DOM 遍历，只保留纹理上传 | 比较 `drawDom` 调用次数与截图一致性 |
| 无 WebGL2、SSR、减少动态效果都需可用 | 能力门控加 CSS 回退，不阻塞交互 | 可根据产品接受度去掉动态采样或复杂材质 | 禁用 WebGL2，验证关键操作仍可完成 |
| 引擎需要临时写宿主 `translate`/`scale` | 引擎独占瞬态样式，卸载时全部还原 | 若已有动画库操作同一属性，需要改成 transform 组合或代理层 | 拖动中卸载，断言宿主没有残留内联位移 |
| 控件高频拖动需要精确跟手 | 高频控件使用窄契约与专用运行时 | 若控件很少，可合并到通用引擎，减少两套 shader | 拖动滑杆时统计帧耗时与视图数量 |
| 弹层/转场是可选增强 | 可选场景独立入口，启动返回布尔值 | 若不用 View Transition API，需移除扫幕或提供纯 CSS 方案 | 禁用 `startViewTransition`，断言 `sweepPage` 返回 false |

```mermaid
flowchart TD
  accTitle: 从零实现保留哪些层
  N0["从零实现"]
  N1["材质解析器"]
  N2["单一 WebGL2 渲染器"]
  N3["页面快照器"]
  N4["CSS 回退层"]
  N5["暂不做扩展功能"]
  N6["跑通"]
  N7["按状态机补采样策略"]
  N0 -->|"保留"| N1
  N0 -->|"保留"| N2
  N0 -->|"保留"| N3
  N0 -->|"保留"| N4
  N0 -->|"先不做 slack 等"| N5
  N0 -->|"先跑通"| N6
  N6 -->|"跑通后补采样"| N7
```

从零实现可只保留四层：材质解析器、单一 WebGL2 渲染器、页面快照器、CSS 回退层。先不做 `slack`、内部滚动跟随、弹层与控件专用运行时，跑通后再按状态机补采样策略。

**设计与实践**

- **核心设计与不变量**：能力差异挡在视图层，昂贵像素采集尽量推迟，每种失败都有可见降级。
- **可迁移实践**：保留 `GlassView` 的注册与释放、首帧就绪标记、以及 `sweepPage` 式布尔失败返回。
- **适用条件与代价**：适合自研 WebGL/Canvas 叠加层；代价是处理快照子集、上下文生命周期与帧内顺序。
- **更简单的替代**：直接用 CSS 磨砂，开发成本低，但没有真实边缘折射与交互形变。
- **最小契约**：异步资源完成后必须通过 `stale` 重新进入快照，不能绕过失效标记。
- **边界测试**：用慢加载图片配合快速切换背景，验证图片完成后快照被标为 `stale` 且新图最终出现。

::success[禁用 WebGL2 后页面仍可操作，卸载后无视图与监听器残留]

## 参考来源

### 相关高星 GitHub 仓库

- [bilalgursen/liquid-glass](https://github.com/bilalgursen/liquid-glass)：本项目的上游 React 实现，可对照透镜常量、物理参数、组件组织与原始设计说明。
- [0kzh/glisse](https://github.com/0kzh/glisse)：`GlassOptics.bendMode: 'bezel'` 的设计来源，适合进一步理解 bezel 折射、边缘高光与暗色处理。
- [unzoid/liquid-glass](https://github.com/unzoid/liquid-glass)：`FROSTED` 材质数值与磨砂着色思路的来源，可用于比较磨砂与清透玻璃的参数边界。

### 相关深度文章与官方资料

- [MDN: WebGL best practices](https://developer.mozilla.org/en-US/docs/Web/API/WebGL_API/WebGL_best_practices)：解释上下文丢失处理、避免同步查询、`texStorage` 与并行着色器编译等本文涉及的 WebGL 工程约束。
- [MDN: View Transition API](https://developer.mozilla.org/en-US/docs/Web/API/View_Transition_API)：说明 `startViewTransition`、旧新页面快照与过渡伪元素，帮助理解 `sweepPage` 依赖的浏览器能力及失败回退。
- [Vue: Provide / Inject](https://vuejs.org/guide/components/provide-inject.html)：解释本文材质 Provider 的注入键、最近祖先解析与响应式 `computed` 传递方式。
