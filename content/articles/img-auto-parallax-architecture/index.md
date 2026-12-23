---
slug: img-auto-parallax-architecture
title: img-auto-parallax 架构与源码导读：把一张照片变成可交互的深度场景
summary: 从自定义元素、端侧深度估计、共享缓存到 WebGPU 视差着色，拆解 img-auto-parallax 如何把普通照片变成可交互的深度场景，并给出可复用的实现路径。
topics:
- open-source
tags:
- architecture
- typescript
- animation
- depth-estimation
- photo-gallery
language: zh
status: published
access: free
published_at: 2026-12-23T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/made-in-common/img-auto-parallax
  references: []
  generated_at: 2026-12-23T05:39:33.698Z
---

# img-auto-parallax 架构与源码导读：把一张照片变成可交互的深度场景

## 核心结论

- `img-auto-parallax` 把 `<img>` 替换成**自定义元素**，但把**端侧深度估计**、深度后处理、视差渲染和运动输入拆成独立管线；元素只做生命周期和编排。==真正决定效果的，不是模型单点，而是深度图到屏幕坐标的视差反解与边界处理。==
- 深度图在项目里被统一成 **近远值**（nearness，0 为远、1 为近），不是物理距离。相对深度按当前图片自动归一化，metric 模型按对数映射；随后还要做联合双边放大、闭运算和边缘锐化，否则视差会把软边拉成鬼影。
- 深度结果共享在 96 MiB 的 **共享缓存**里，同一键的并发请求只跑一次；失败不缓存，被淘汰的结果用 `isDisposed` 标记，让元素重试。
- 运行时有两条深度来源：在线模型（WebGPU 与 ONNX Runtime Web）和构建期**预计算**（`src-depth`）。WebGL 只接预计算图与 `layer="image"`，景深和前景/背景分层需要 WebGPU。
- 最值得迁移的不是 WGSL 细节，而是三个契约：能力协商、**单飞缓存**、GPU 资源生命周期。

## 背景

一个摄影作品集首页通常只有一张主视觉和几张卡片。作者希望访客在桌面用鼠标扫过照片时，前景和背景以不同速度错开；在手机上倾斜或滚动时也有同样的纵深感。照片不能上传到服务器，页面在弱网下还要先看到原图。

这个用例同时施加了四类约束：模型文件有几十 MB，不能每个访客都重新下载；WebGPU 和陀螺仪都需要安全上下文与权限；跨域图片可能无法读取像素；离屏图片如果一直持有 GPU 资源，会拖垮多图页面。项目因此把工作拆成构建期和运行期两条路径。

| 约束 | 具体表现 | 设计后果 |
| --- | --- | --- |
| 模型体积 | 内置 Depth Anything V2 small 约 19 MB，回退 q4 约 27 MB | 支持 `src-depth` 预计算，支持模型与深度图持久缓存 |
| GPU 能力 | WebGPU 不可用时不能做在线推理 | 预计算图可降级到 WebGL；否则保留纯图 |
| 图片可读性 | 跨域图片会污染 canvas，无法 `getImageData` | 先尝试快照，失败则加载 CORS 副本，再失败进 `error` |
| 输入权限 | iOS Safari 需要用户手势才能开启设备运动 | 点击图片时请求权限；`auto` 在读数到达前用滚动兜底 |
| 显存预算 | 每个模型结果含 GPU 深度与 RGBA 颜色 | 96 MiB 共享 LRU；离屏 1 秒后释放视图 |
| 推理并发 | WASM asyncify 不能并发重入 | 会话创建和推理共用一条串行队列 |

## 系统全景

### 从一个真实用例开始

假设页面首屏有一张 1600×2400 的山湖照片，下面还有三张卡片。桌面访客用鼠标控制主图，手机访客用倾斜或滚动控制；主图需要景深，卡片只需要轻量视差。作者还希望同一张照片在堆叠 `foreground` 与 `background` 图层时只估计一次深度，离开视口后释放显存。

```mermaid
flowchart TD
    accTitle: img-auto-parallax 组件全景与运行边界
    subgraph Build[构建期]
        B2[(深度 PNG)]:::store
    end
    subgraph Page[浏览器主线程]
        E([自定义元素]):::entry
        M[运动控制器]:::core
        P[渲染管线]:::core
        S[模型会话]:::core
    end
    subgraph Device[GPU 设备]
        G[深度与视差]:::core
    end
    C[(持久缓存)]:::store
    X[模型与 WASM]:::external

    E --> B2
    S --> X
    E --> M
    E --> P
    E --> S
    E --> C
    P --> G
```

这张图把系统分成三段：构建期把可预知的深度固化；页面主线程只负责元素生命周期、输入和模型会话；GPU 设备承担深度后处理与逐帧视差。`B2` 是预计算命令的产物，`S` 是模型会话，`C` 是跨页面缓存，`X` 是模型与 WASM 的下载源。 ::principle[元素只编排，计算与渲染各自可替换]

入口本身只有注册和替换标签，真正的复杂度在后面的组件边界里。`defineImgAutoParallax` 支持换标签名，避免和页面已有元素冲突。

```ts
// 节选：src/index.ts 中的 defineImgAutoParallax。注释为讲解补充。
export function defineImgAutoParallax(tag: string = DEFAULT_TAG): CustomElementConstructor {
  const existing = customElements.get(tag)
  if (existing)
    return existing
  // 自定义元素要求每个标签对应一个独立构造器，不能直接复用同一个类
  const ctor = tag === DEFAULT_TAG
    ? ImgAutoParallaxElement
    : class extends ImgAutoParallaxElement {}
  customElements.define(tag, ctor)
  return ctor
}
```

### 组件职责与边界

表内未特别说明的 `src/` 均指 `packages/img-auto-parallax/src/`，构建工具路径从仓库根目录写起。

| 主要功能 | 子系统 | 组件与接口 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 页面接入与生命周期 | 接入 | `ImgAutoParallaxElement`，依赖 `ParallaxMotion`、`ParallaxPipeline`、`ModelSession` | 页面、框架、`defineImgAutoParallax` | 属性与事件 → Shadow DOM、`parallax-ready` | `#view`、`#motion`、`#stats` | `packages/img-auto-parallax/src/element.ts` |
| 输入解析与平滑 | 输入 | `createParallaxMotion`，依赖 `resolveTrigger`、`gyro`、`scroll` | 元素 | pointer、gyro、scroll → `ParallaxMotionFrame` | 闭包内 `pointer`、`target`、`follow`、`blur` | `src/motion.ts` |
| 模型会话与设备 | 深度 | `getModelSession` 与 `ModelSession`，依赖 ONNX Runtime WebGPU、`vgpu` | 元素 | `DepthModelOption` → GPU 原始深度 | `sessions`、`sharedGpu`、`queue` | `src/runtime.ts`、`src/ort.ts` |
| 深度后处理 | 深度 | `createDepthProcessor`，依赖 WGSL compute | `ParallaxPipeline` | 原始深度或近远数组 → `DepthData` | `nearness` 缓冲、`version` | `src/depth-processor.ts` |
| 共享与持久缓存 | 深度 | `getDepth`、`readDepthMap`、`writeDepthMap` | 元素 | 键 → `CachedDepth` | 模块级 `entries` Map、IndexedDB、sessionStorage | `src/depth-cache.ts`、`src/storage.ts` |
| 视差渲染与降级 | 渲染 | `createParallaxRenderer`、`createParallaxPipeline`、`createWebGLRenderer` | 元素 | 颜色、深度、`ParallaxDrawParams` → canvas | 纹理、`filledKey`、`focusState` | `src/renderer.ts`、`src/pipeline.ts`、`src/webgl.ts` |
| 构建期预计算 | 构建 | `precompute`、`depthMaps`，依赖 Node、ONNX Runtime WASM | CLI、Vite | 图片文件 → 灰度 PNG、缓存清单 | 文件系统与缓存 JSON | `packages/img-auto-parallax-build/src/node.ts`、`vite.ts` |

划分的核心是让“何时算”“算什么”“怎么画”互不污染。元素知道 DOM 和生命周期，深度层知道模型与 GPU 缓冲，渲染层只接受颜色、深度和参数；这样 WebGL 降级、静态模式、堆叠图层才能共用同一套上层逻辑。

| 合并边界 | 看似省掉 | 实际代价 |
| --- | --- | --- |
| 元素直接做推理和绘制 | 接口层 | WebGL 与静态模式无法按能力替换，离屏释放和事件处理缠在一起 |
| 缓存并入元素 | 全局 Map | 堆叠图层重复推理，没有 LRU，显存不可控 |
| 运动并入着色器 | JS 控制器 | 无法处理陀螺仪权限、滚动兜底、reduced motion 和 CSS 变量 |
| 构建代码与浏览器代码混用 | 共享工具 | Node 的 `fs`、`crypto` 进入浏览器包，平台边界被破坏 |

### 设计与实践

- **核心设计**：元素是状态机，管线是计算图，渲染器只画；`#view` 是唯一组合点。不变量是离屏后必须释放 GPU 资源，防止显存常驻。
- **迁移条件**：同时有多种后端或输入源时保留这层边界；代价是异步启动和接口增多。只支持一种后端可以合并，但别把可见性判断散进渲染器。
- **最小契约**：`dispose` 必须幂等，过期结果必须可丢弃。边界测试：离屏 1 秒后释放，回屏重建并继续绘制。

## 核心组件逐一拆解

### 接入与输入子系统

#### 自定义元素 ImgAutoParallaxElement

这个组件的用途是把 `<img>` 的 DOM 语义、Shadow DOM、属性反射、可见性、深度请求、事件和渲染循环收在一个自定义元素里。它不实现模型，也不写着色器；它决定何时启动哪个后端，以及失败时退回纯图。

| 用法 | 触发条件 | 调用入口 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- | --- |
| 首次加载 | 元素连接且可见 | `#sync` → `#start` | `src`、`renderer`、`src-depth` | 加载模型或深度图，`data-state` 从 `loading` 到 `ready`，派发 `parallax-ready` |
| 离屏休眠 | IntersectionObserver 离开 1 秒 | `#hibernate` | 当前视图 | 释放 pipeline 与 viewport，状态回到 `static`，画布淡出 |
| 换图 | `src`、`srcset` 或 `sizes` 变化 | `attributeChangedCallback` | 新 URL | 旧深度清空，重新估计；失败进入 `error` |
| 手动刷新 | 调用 `refresh()` | `#restart` | 当前选项 | 绕过共享缓存，重新估计 |
| 降级 | 无 WebGPU、模型失败、图片不可读 | `#start` 或 `#estimate` | 错误对象 | `unsupported` 或 `error`，纯图保持可见 |

```mermaid
flowchart TD
    accTitle: 元素同步时如何决定启动、等待或释放
    A([元素连接]):::entry --> B{禁用或静态}:::core
    B -->|是| C[释放视图]:::warn
    B -->|否| D{当前可见}:::core
    D -->|否| E[等待进入视口]:::async
    D -->|是| F{已有深度}:::core
    F -->|是| G[请求重绘]:::ok
    F -->|否| H[启动渲染与估计]:::core
```

`#sync` 先处理禁用和静态，再释放当前配置已不再允许的后端，之后才检查可见性与失败模型。这样离屏元素不会启动模型，切换 `renderer` 也不会留下旧 GPU 视图；如果当前视图已经有深度，它只请求重绘，不重复估计。

观察器带 200px 的 `rootMargin`，图片在真正进入视口前就会开始准备；离开视口后要等 1 秒才释放，避免快速滚动时反复重建。

```ts
// 节选：src/element.ts 中的 #sync。注释为讲解补充。
if (!this.isConnected)
  return
if (this.#isStatic) {
  this.#stopLoop()
  this.#releaseView()
  this.#motion.reset()
  this.#writePointerVars()
  this.#setState('static')
  return
}
// 当前配置不再允许这个后端时，先释放，避免旧视图继续占用 GPU
if (this.#view && 'gpu' in this.#view && !this.#allowWebGpu) {
  this.#stopLoop()
  this.#releaseView()
}
// 离屏，或当前模型已经失败过，就停在原地等待下一次机会
if (!this.#visible || (!this.srcDepth && this.#failedModel === this.#modelName))
  return
```

```mermaid
flowchart TD
  accTitle: 迟到的旧估计如何处理
  N0["旧估计"]
  N1["estimate"]
  N2["stale"]
  N3["丢弃旧估计"]
  N0 -->|迟到返回| N1
  N1 -->|返回时检查| N2
  N2 -->|判为过期| N3
```

元素内部用 `#lifecycle` 和 `#estimateToken` 两个计数区分“元素换了一轮”和“估计换了一轮”。`#start` 的异步结果回到元素时，会先检查 `#canStart(lifecycle)`；`#estimate` 返回时会检查 `stale()`，因此换图或断开连接后迟到的深度不会覆盖新状态。 ::warning[旧估计晚到必须被丢弃，否则新图会短暂显示旧深度]

**设计与实践**

- **核心设计**：元素只编排，视图、运动和统计各自持有状态；`#lifecycle` 与 `#estimateToken` 保证过期结果不可提交，防止旧深度覆盖新图。
- **迁移条件**：需要多种后端或异步深度来源时保留这层边界；代价是启动链路变长。只支持一种后端可合并，但不能省掉可见性门控。
- **最小契约**：`dispose` 幂等、`data-state` 可观察、`parallax-error` 带原因。边界测试：换图后让旧估计晚到，确认旧结果不覆盖新状态。

#### 运动控制器 ParallaxMotion

`createParallaxMotion` 把 pointer、gyro、scroll、idle sway 和 manual 统一成 -1..1 的 target，再用指数平滑产生每帧的 `pointer`、`focusPoint`、`follow`、`blur`、`dt` 和 `active`。它不碰 GPU，只负责把输入变成渲染参数。

| 用法 | 触发条件 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 元素内悬停 | `trigger="hover"`，指针在元素内移动 | 元素内坐标 | 更新 target；写入 CSS 变量 |
| 页面悬停 | `trigger-hover-target="document"` 或选择器 | 页面坐标 | 以元素中心为基准计算位移 |
| 陀螺仪 | `trigger="gyro"`，设备有读数 | `beta`、`gamma` | 相对静止姿态的倾斜量，范围约 ±18° |
| 滚动 | `trigger="scroll"` | 元素位置或页面滚动进度 | 1 到 -1 的进度值 |
| 自动模式 | `trigger="auto"` | 设备是否触摸 | 触摸设备用 gyro 加 scroll 兜底，桌面用 hover |
| 手动控制 | `setPointer(x, y)` | -1..1 | 直接设置 target，`null` 释放 |

```mermaid
flowchart TD
    accTitle: 触发器如何解析为输入源与目标
    A([读取 trigger]):::entry --> B{包含 auto}:::core
    B -->|是| C{触摸设备}:::core
    C -->|是| D[陀螺仪加滚动]:::core
    C -->|否| E[悬停]:::core
    B -->|否| F[拆分输入词]:::core
    F --> G[解析目标选择器]:::core
    G --> H[平滑指针与焦点]:::ok
    D --> H
    E --> H
```

`resolveTrigger` 先把字符串拆成输入集合，再分别解析 hover 与 scroll 的目标。`auto` 在触摸设备上同时启用 gyro 和 scroll，但 `scrollFallback` 标记让滚动只在没有陀螺仪读数时生效；一旦收到第一个有效读数，滚动监听会被撤掉，避免两个输入源互相争夺 target。

```ts
// 节选：src/trigger.ts 中的 resolveTrigger。注释为讲解补充。
case 'auto':
  if (touch)
    inputs.add('gyro').add('scroll')
  else
    inputs.add('hover')
  break
// 其余分支省略，只保留 auto 的关键逻辑
return {
  inputs,
  // 只有 auto 带进来的 scroll 才是兜底；显式写 scroll 时始终生效
  scrollFallback: inputs.has('scroll') && !tokens.includes('scroll'),
  hoverTarget: parseTriggerTarget(targets.hover) ?? target ?? legacyHover,
  scrollTarget: parseTriggerTarget(targets.scroll) ?? target ?? 'self',
  deprecated: tokens.filter(token => token in DEPRECATED_TRIGGERS),
}
```

`step` 用 `1 - exp(-dt / tau)` 做与帧率无关的平滑，`dt` 被限制在 0.1 秒以内，避免切回标签页时一步跳过头。`active` 为 false 时元素停止 `requestAnimationFrame`，因此静止画面不会持续占用渲染循环。

**设计与实践**

- **核心设计**：输入源与渲染解耦，所有来源先归一到 target，再由同一套平滑和倍率规则处理，防止多个输入源互相争夺 target。
- **迁移条件**：有多个输入源或需要 per-source 倍率时保留这层；代价是多一套状态。单一鼠标悬停可简化为一个 pointer 事件，但仍要保留时间步长钳制。
- **最小契约**：`step(now)` 返回 `active`，`configure` 可热更新，`disconnect` 解绑监听。边界测试：触摸设备无陀螺仪读数时滚动可用，收到读数后滚动停用。

#### 接入与输入子系统：设计与实践

元素把 DOM 生命周期和输入源隔开：元素决定何时可见、何时释放；Motion 决定输入如何变成目标值。二者共同保证纯图先可见、效果后接管，并且离屏不跑循环。这种取舍把平台差异留在控制器和状态机里，核心渲染保持统一。

- **核心设计**：接入层是状态机，输入层是纯控制器；二者只通过 `onChange` 和配置对象通信。
- **迁移条件**：页面有懒加载、多种输入或降级需求时保留这层；代价是事件和生命周期代码变多。只做鼠标视差可省掉触发器和陀螺仪，但必须保留可见性门控。
- **最小契约**：`data-state`、CSS 变量和 `parallax-ready` 是外部可观察面。边界测试：元素离屏时暂停，回到视口后恢复；触摸设备在无陀螺仪时滚动兜底。

### 深度估计与缓存子系统

#### 模型会话 ModelSession

`ModelSession` 把 ONNX Runtime WebGPU 的加载、设备获取、会话缓存、输入预处理和推理串行化包在一起。`getModelSession` 按模型 URL 复用会话；`estimate` 把图片变成 NCHW float32，推理后把 GPU 输出交给回调。

| 用法 | 触发条件 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 预加载 | 调用 `preload()` | 模型选项 | 下载模型、创建会话并缓存 |
| 在线估计 | 元素可见且没有可用深度 | 图片与 `resolution` | GPU 原始深度、显示用 RGBA |
| 仅深度 | 调用 `estimateDepth` | 图片 | 深度缓冲与尺寸，不读回颜色 |
| F16 回退 | GPU 不支持 `shader-f16` | 模型规格 | 使用 `fallback` 指向的模型 |
| 失败重试 | 会话创建失败 | — | 从 `sessions` 删除，下一次重新尝试 |

```mermaid
flowchart TD
    accTitle: 模型会话如何创建、复用与重试
    A([请求模型]):::entry --> B{已有会话}:::core
    B -->|是| C[复用会话]:::ok
    B -->|否| D[解析模型与 F16]:::core
    D --> E[读取缓存或下载]:::async
    E --> F[入队创建会话]:::core
    F --> G[(写入会话表)]:::store
    G --> H[返回 ModelSession]:::ok
    F -->|失败删除| B
```

会话创建和推理都经过同一个 `enqueue`。源码注释给出的原因是 WASM asyncify 不能并发重入；同时所有模型共享一个 `GPUDevice`，避免多设备上下文。`resolveModel` 会在创建前检查 `shader-f16`，不支持时切到 fallback，而不是等到推理时才失败。

```ts
// 节选：src/runtime.ts 中的 getModelSession。注释为讲解补充。
const { ort, supportsF16 } = await getCore()
const model = resolveModel(option, supportsF16)
const key = String(model.url)
let session = sessions.get(key)
if (!session) {
  // 同一个模型只保留一个会话；失败时删除，允许下一次重试
  const slot = typeof option === 'string'
    ? option
    : key
  session = createModelSession(ort, model, key, supportsF16, cache, slot)
  sessions.set(key, session)
  session.catch((error) => {
    sessions.delete(key)
    console.warn(`[img-auto-parallax] model ${key} unavailable, images stay static:`, error)
  })
}
return session
```

```mermaid
sequenceDiagram
  accTitle: 如何避免底层张量被回收
  participant N0 as GPUBuffer
  participant N1 as 临时包装
  participant N2 as vgpu Buffer
  participant N3 as 消费者
  participant N4 as queue.flush
  N0 ->> N1 : 传入
  N1 ->> N2 : 包成
  N2 ->> N3 : 消费
  N3 ->> N4 : 提交 GPU 命令
  N4 ->> N1 : 之后释放包装
```

`createSession` 使用 `executionProviders: ['webgpu']` 与 `preferredOutputLocation: 'gpu-buffer'`，让输出留在 GPU。`withWrappedTensor` 把 ORT 的 `GPUBuffer` 临时包成 `vgpu` 的 `Buffer`，在 `queue.flush()` 之后才释放包装，避免消费者还没提交 GPU 命令，底层张量就被回收。

**设计与实践**

- **核心设计**：模型是字节源，会话是设备上的执行器；推理输出留在 GPU，渲染与推理共享设备，防止重复创建会话和设备上下文分裂。
- **迁移条件**：模型加载和推理需要串行、输出要被其他 GPU 管线消费时保留这层；代价是吞吐受限。单一模型且无并发可省掉会话表，但仍要串行推理。
- **最小契约**：`ModelSession.estimate` 的 `consume` 必须同步消费缓冲；失败会话必须可重试。边界测试：两个元素同时请求同一模型，只创建一个会话。

#### 深度后处理 DepthProcessor

`createDepthProcessor` 把模型输出、预编译图和持久缓存图统一成 `DepthData`：0..1 的 nearness、f32 storage buffer、`r16float` texture 和单调递增的 `version`。它负责归一化、联合双边放大、闭运算与边缘锐化。

| 用法 | 调用入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 模型输出 | `fromModelBuffer` | GPU 原始深度、模型输出规格 | 归一化，必要时放大与锐化，`version` 加一 |
| 近远数组 | `fromNearness` | `Float32Array` | 上传，必要时放大与锐化 |
| 预编译图 | `fromImage` | `CanvasImageSource` | 取红通道作为 nearness |
| 跳过 refine | `options.refine = false` | 合成深度 | 走原始路径，GPU 成本更低 |
| 低分辨率输入 | 提供 `guide` 颜色纹理 | 深度与颜色 | 联合双边放大，边缘跟随照片 |

```mermaid
flowchart TD
    accTitle: 深度结果如何变成可采样的近远图
    A[/模型原始深度/]:::entry --> B[归约最小最大值]:::core
    B --> C[归一化为近远值]:::core
    C --> D{需要放大}:::core
    D -->|是| E[联合双边上采样]:::core
    D -->|否| F[保留原始尺寸]:::core
    E --> G[闭运算与锐化]:::core
    F --> G
    G --> H[(近远纹理)]:::store
```

相对深度模型输出的是“越大越近”的逆深度，GPU 先用 `reduce-range.wgsl` 求最小值和最大值，再按 `(value - lo) / (hi - lo)` 归一化；metric 模型则按 `1 - log(d / near) / log(far / near)` 映射。归一化后，如果颜色纹理比深度大，就做联合双边放大，让深度边缘贴着照片边缘走。

```ts
// 节选：src/depth-processor.ts 中的 fromModelBuffer。注释为讲解补充。
const refine = options?.refine ?? true
const sharpen = options?.sharpen ?? refine
const shouldUpsample = refine && !!guide && (guide.size[0] !== size[0] || guide.size[1] !== size[1])
let targetBuffer: Buffer
if (shouldUpsample) {
  ensureLow(size)
  targetBuffer = lowNearness
}
else {
  ensureNearness(size)
  targetBuffer = sharpen ? fullNearness : nearness
}
range.write(bytes(new Uint32Array([0xFFFFFFFF, 0])))
reducer.set({ uniforms: { count }, depth, range })
reducer.dispatch(1)
const metric = model.output.kind === 'metric' ? model.output : undefined
normalizer.set({
  uniforms: { count, mode: metric ? 0 : 1, near_meters: metric?.near ?? 0.35, far_meters: metric?.far ?? 10 },
  depth, range, nearness: targetBuffer,
})
normalizer.dispatch(Math.ceil(count / 64))
if (shouldUpsample)
  upsample(size, guide!, sharpen)
else if (sharpen)
  sharpenFull()
else
  updateTexture()
```

```mermaid
flowchart TD
  accTitle: 顺序颠倒时为何出现鬼影
  N0["深度图"]
  N1["锐化"]
  N2["闭运算"]
  N3["混合像素"]
  N4["鬼影"]
  N0 -->|先锐化| N1
  N1 -->|再闭运算| N2
  N2 -->|留在背景| N3
  N3 -->|移动时形成| N4
```

`sharpenFull` 先做一次闭运算填补深度图里的细缝，再把大跳变处的像素吸附到局部极值，并让近侧向远侧扩一圈。这个顺序很重要：如果先锐化再闭运算，前景边缘的混合像素仍会被留在背景上，移动时形成一圈鬼影。

**设计与实践**

- **核心设计**：所有深度来源都收敛到同一种 `nearness` 格式；`version` 让渲染器能判断背景填充是否过期，防止软边拉出鬼影和旧填充复用。
- **迁移条件**：深度分辨率低于颜色分辨率、或边缘质量影响观感时保留这条链；代价是多次 compute pass。只做固定分辨率深度可简化为双线性采样。
- **最小契约**：nearness 必须 0..1、`version` 必须单调；`guide` 必须与颜色同尺寸。边界测试：颜色硬边处的深度跳变应明显大于同侧平滑区。

#### 共享缓存 DepthCache

`getDepth(key, create)` 是页面级共享缓存：相同键的并发请求复用同一个 Promise，完成后按字节预算做 LRU，`forgetDepth` 主动失效，`isDisposed` 让元素发现结果已被淘汰并重试。持久缓存则把深度量化成 8 位灰度，按模型、分辨率和图片 URL 组合键存放。

| 用法 | 调用入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 共享估计 | `getDepth` | 键与创建函数 | 同一键只调用一次创建函数 |
| 多元素同图 | 相同键 | — | 堆叠图层复用同一 GPU 结果 |
| 淘汰 | `trim` | 96 MiB 预算 | 释放最久未用的已完成条目 |
| 主动刷新 | `forgetDepth` 或 `refresh()` | 键 | 标记失效并从 Map 删除 |
| 跨页面复用 | `readDepthMap`、`writeDepthMap` | 缓存类型与键 | sessionStorage 或 IndexedDB，失败静默 |

```mermaid
stateDiagram-v2
    accTitle: 共享深度条目的生命周期
    [*] --> 计算中: 首次请求
    计算中 --> 已缓存: 结果完成
    计算中 --> 失败: 创建抛错
    失败 --> [*]
    已缓存 --> 已释放: 淘汰或刷新
    已释放 --> [*]
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| 计算中 | 首次请求写入占位条目 | 后续请求复用同一 Promise，不重复调用创建函数 | 等待结果，或换键重新请求 |
| 已缓存 | 创建函数完成且条目仍未被淘汰 | 计入字节预算，命中时移到 Map 末尾 | 读取、`forgetDepth`、被 LRU 淘汰 |
| 失败 | 创建函数抛错 | 条目被删除，不保留失败结果 | 下一次请求可重试 |
| 已释放 | 淘汰或主动刷新 | 值被标记进 `disposedValues`，GPU 缓冲已释放 | 元素检查后重新请求 |

`disposedValues` 是一个 `WeakSet`，只记录已经释放的值，不阻止垃圾回收。元素拿到 `CachedDepth` 后不会立刻使用，而是先检查 `isDisposed`；如果结果在排队期间被别的元素挤出预算，它会清掉 `#estimatedKey` 并重新走一次估计。

```ts
// 节选：src/depth-cache.ts 中的 dispose 与 isDisposed。注释为讲解补充。
const disposedValues = new WeakSet<CachedDepth>()
function dispose(entry: Entry): void {
  entry.disposed = true
  if (!entry.value)
    return
  // 先标记再释放，避免持有者把已释放的 GPU 缓冲交给渲染器
  disposedValues.add(entry.value)
  if (entry.value.kind === 'model') {
    try {
      entry.value.depth.dispose()
    }
    catch {}
  }
}
export function isDisposed(value: CachedDepth): boolean {
  return disposedValues.has(value)
}
```

**设计与实践**

- **核心设计**：单飞（single-flight）合并请求，LRU 控制显存，失效标记隔离已释放结果；失败不缓存，防止重复推理和悬空缓冲。
- **迁移条件**：多个组件共享昂贵结果时保留这层；代价是键设计和失效逻辑变复杂。单组件私有缓存可简化，但必须保留并发合并和失败重试。
- **最小契约**：键必须包含所有影响结果的输入；消费者必须检查 `isDisposed`。边界测试：两个并发请求只调用一次创建函数，淘汰后旧引用被拒绝。

#### 深度子系统：设计与实践

ModelSession 解决“在哪里算、如何排队”，DepthProcessor 解决“算什么格式”，DepthCache 解决“算一次给谁用”。三者共同保证同一张图只推理一次、GPU 结果不离开显存、缓存淘汰后不会把已释放缓冲交给渲染器。这种取舍把模型差异留在会话层，把格式统一成 nearness。

- **核心设计**：会话、格式、生命周期分离；模型是可替换的字节源，深度统一成 nearness。
- **迁移条件**：同一资源被多个组件复用、且生成成本高时保留这层；代价是内存预算和失效策略。单次生成可省掉 LRU，但要保留失败不缓存。
- **最小契约**：键稳定、结果可失效、设备可共享。边界测试：并发请求合并、淘汰后重试、换模型后不命中旧键。

### 渲染与降级子系统

#### 视差渲染器 ParallaxRenderer

```mermaid
flowchart TD
  accTitle: 渲染器如何合成画布
  N0["颜色纹理"]
  N1["DepthData"]
  N2["每帧参数"]
  N3["渲染器"]
  N4["canvas"]
  N0 -->|输入| N3
  N1 -->|输入| N3
  N2 -->|每帧传入| N3
  N3 -->|合成到| N4
```

`createParallaxRenderer` 把颜色纹理、`DepthData` 和每帧的 `ParallaxDrawParams` 合成到 canvas。`createParallaxPipeline` 把 `DepthProcessor` 与渲染器组合成单源元素使用的管线；`createWebGLRenderer` 是只读预计算图的降级实现。

| 用法 | 调用入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 图像层 | `draw`，`layer=0` | pointer、strength、focus、zoom | 逐像素反解深度，可选景深 |
| 前景与背景 | `layer=1` 或 `layer=3` | `cutoff` | 前景裁切，背景推拉填充 |
| 平面层 | `layer=2` | 与前景相同平均深度 | 整图刚性移动，配合前景叠放 |
| 深度视图 | `view="depth"` | — | 以灰度显示 nearness |
| WebGL 降级 | `createWebGLRenderer` | 预计算帧 | 12 步固定循环，仅 `image` 层 |

```mermaid
flowchart TD
    accTitle: 同一张照片如何按图层模式分流
    A([绘制参数]):::entry --> B{图层模式}:::core
    B -->|图像| C[深度分层反解]:::core
    B -->|前景| D[按阈值裁切]:::core
    B -->|平面| E[整图刚性移动]:::core
    B -->|背景| F[推拉填充背景]:::core
    C --> G[合成到画布]:::ok
    D --> G
    E --> G
    F --> G
```

图像层用 `parallax_uv` 沿深度层反解；前景层按 `cutoff` 裁切；平面层和前景共享同一个平均深度，因此叠在一起时不会互相穿帮；背景层先用 push-pull 把前景区域填成背景颜色，再让前景从上面滑过。背景填充只在 `layer=3` 时懒分配，并用 `colourVersion:depth.version:cutoff` 作为缓存键。

```ts
// 节选：src/renderer.ts 中的 draw。注释为讲解补充。
const blur = params.blur ?? 0
const layer = resolveLayer(params.layer)
const cutoff = params.cutoff ?? 0.6
const nextFillKey = `${colourVersion}:${depth.version}:${cutoff}`
if (depth.hasDepth && layer === 3 && filledKey !== nextFillKey)
  fill(depth, cutoff)
view.set({
  uniforms: {
    resolution: output.size,
    depth_size: depth.size,
    colour_size: colourSize,
    pointer: params.pointer,
    strength: params.strength,
    focus: params.focus,
    has_result: depth.hasDepth ? 1 : 0,
    view: params.depthView ? 1 : 0,
    blur,
    layer,
    cutoff,
    zoom: parallaxZoom(params.zoom ?? 'auto', params.pointer, params.strength, params.focus, colourSize[0] / Math.max(colourSize[1], 1)),
  },
  nearness: depth.texture,
  colour: activeColour,
  focus_state: focusState,
  filled: layer === 3 && filled ? filled : activeColour,
  bilinear,
})
frame(gpu, current => current.pass({ target: output }, pass => pass.draw(view)))
```

`parallaxZoom` 根据当前 pointer 和 `focus` 计算最小放大倍数，`auto` 让静止帧与原图一致，`fixed` 用最大位移预留空间，`none` 则重复边缘像素。它和深度反解共享同一个“以图像高度为单位”的位移定义，所以不同宽高比的图片看起来位移速度一致。

**设计与实践**

- **核心设计**：渲染器不持有业务状态，只接受颜色、深度和参数；背景填充按版本号懒失效，防止切换图层后复用旧填充。
- **迁移条件**：同一深度要驱动多种合成模式时保留这层；代价是着色器分支和纹理预算。单一图像层可省掉分层，但仍要保留版本号与 `hasDepth` 门控。
- **最小契约**：所有位移以图像高度为单位，`filledKey` 必须包含颜色、深度和阈值。边界测试：切换 `layer`、改变 `cutoff`、修改颜色纹理后，背景填充应重新生成。

#### 渲染与降级子系统：设计与实践

Renderer 只负责“给定深度和参数，画出一帧”；Pipeline 负责把后处理结果接到 Renderer；WebGL 版本复用同一套输入，但只覆盖 `image` 层。它们共同保证 WebGPU 不可用时仍有可用降级，而不是整页失效。这种取舍把后端差异留在渲染器，上层只认帧参数。

- **核心设计**：按能力选择渲染器，按帧参数驱动绘制；WebGL 与 WebGPU 共享 pointer、strength、focus、zoom 的语义。
- **迁移条件**：有低端设备或旧浏览器时必须保留降级；代价是两套着色器。只支持 WebGPU 可省掉 WebGL，但要有纯图兜底。
- **最小契约**：降级路径必须明确支持哪些层和效果。边界测试：无 WebGPU 且提供 `src-depth` 时走 WebGL；切到 `foreground` 后应落到 `unsupported`。

### 构建期预计算子系统

#### 预计算 precompute 与 Vite 插件

`img-auto-parallax-build` 在构建期用 Node 上的 ONNX Runtime WASM 跑一次模型，输出灰度 PNG，近处更亮。CLI 与 Vite 插件共享 `precompute`；缓存键由内容哈希和模型、分辨率、输出设置组成。

| 用法 | 调用入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| CLI | `precompute <patterns>` | glob 与选项 | 图片旁生成 `.depth.png`，写缓存清单 |
| Vite 插件 | `depthMaps` | `include` glob | `buildStart` 时生成，早于 `public` 复制 |
| Node API | `generateDepthMap` | JPEG 或 PNG 字节 | 返回 PNG 字节与尺寸 |
| 增量构建 | `precompute` | 内容哈希与设置键 | 未变化时跳过生成 |
| 全尺寸图 | `mapSize: 'full'` | CPU 联合双边放大 | 1:1 深度图，体积更大 |

```mermaid
sequenceDiagram
    accTitle: 构建期如何生成并复用深度图
    participant CLI as 预计算命令
    participant N as Node 进程
    participant M as 深度模型
    participant F as 文件系统
    CLI->>N: 传入图片通配符
    N->>F: 读取图片与缓存清单
    N->>N: 计算内容与设置键
    alt 缓存命中
        N-->>CLI: 跳过生成
    else 需要生成
        N->>M: 缩放并归一化输入
        M-->>N: 原始深度
        N->>N: 归一化与量化
        N->>F: 写入灰度 PNG
        N-->>CLI: 报告生成数量
    end
```

默认输出的是模型分辨率深度图，而不是 1:1 全尺寸图。浏览器拿到 `src-depth` 后仍会做联合双边放大和锐化，所以几十 KB 的 PNG 就能得到与在线估计接近的边缘；只有需要人工修图或检查时才用 `mapSize: 'full'`。

```ts
// 节选：packages/img-auto-parallax-build/src/node.ts 中的 precompute。注释为讲解补充。
const settingsKey = `v3:${modelKey}:${options.resolution ?? 518}:${options.mapSize ?? 'model'}:${options.levels ?? 128}`
// 循环遍历匹配到的文件，下面只展示缓存键与写入
const bytes = new Uint8Array(await readFile(file))
const hash = `${settingsKey}:${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}`
const key = relative(cwd, file)
const exists = await stat(output).then(() => true, () => false)
if (!options.force && exists && cache[key] === hash) {
  result.cached.push(output)
  continue
}
const map = await generateDepthMap(bytes, options)
await writeFile(output, map.png)
cache[key] = hash
```

缓存键里的 `v3` 是算法版本，模型文件名、分辨率、输出尺寸和灰度级数也都在里面。只要换模型、换分辨率或升级输出算法，键就会变，旧缓存不会误命中；JPEG 的 EXIF 方向在解码后由 `orientJpeg` 处理，避免横竖图深度错位。

**设计与实践**

- **核心设计**：把“所有访客都要算的同一张图”前移到构建期；缓存键由内容与设置共同决定，防止换图或换模型后误用旧深度。
- **迁移条件**：图片在构建期已知、访客流量大或移动端明显时保留这条路径；代价是构建时间和产物管理。用户上传或即时换图只能在线估计。
- **最小契约**：输出路径与图片一一对应，nearness 近处为亮，缓存键包含算法版本。边界测试：换模型、换分辨率或改图片内容后必须重新生成。

#### 构建子系统：设计与实践

构建期把固定图片的深度提前算好，运行期只负责上传、放大和绘制。这样模型与 WASM 不进入首屏，但代价是构建时间、缓存清单和产物版本管理。这种取舍把成本前移到构建期，运行期保持轻量。

- **核心设计**：预计算与在线估计共享同一套归一化和上采样语义，输出格式统一为近处更亮的灰度图。
- **迁移条件**：站点图片固定、且首屏模型体积不可接受时采用；代价是构建链变重。图片数量很少或经常变化时，在线估计更简单。
- **最小契约**：图片与深度图同版本发布，缓存键包含设置。边界测试：缓存命中时不重算，设置变化时重算。

## 接口与类型约束

```mermaid
classDiagram
    accTitle: 元素依赖的运行时接口
    class ImgAutoParallaxElement {
        -view
        -motion
        -stats
        +state
        +stats
        +setPointer()
    }
    class ParallaxMotion {
        <<interface>>
        +configure()
        +step()
        +setPointer()
    }
    class ParallaxPipeline {
        <<interface>>
        +update()
        +setNearness()
        +draw()
    }
    class DepthProcessor {
        <<interface>>
        +fromModelBuffer()
        +fromNearness()
        +fromImage()
    }
    class ParallaxRenderer {
        <<interface>>
        +setColour()
        +draw()
    }
    class ModelSession {
        <<interface>>
        +estimate()
        +estimateDepth()
    }
    class WebGLRenderer {
        <<interface>>
        +setDepth()
        +draw()
    }
    ImgAutoParallaxElement *-- ParallaxMotion
    ImgAutoParallaxElement o-- ParallaxPipeline
    ImgAutoParallaxElement o-- WebGLRenderer
    ParallaxPipeline *-- DepthProcessor
    ParallaxPipeline *-- ParallaxRenderer
    ImgAutoParallaxElement ..> ModelSession
```

图上的组合关系来自源码：`ImgAutoParallaxElement` 在构造函数创建 `ParallaxMotion`，在 `#start` 中创建 `ParallaxPipeline` 或 `WebGLRenderer`；`createParallaxPipeline` 再组合 `DepthProcessor` 与 `ParallaxRenderer`。图中的 `-view` 对应源码的 `#view`；`..>` 表示元素在估计阶段调用 `getModelSession`，但不持有会话的所有权。

| 约束 | 保障方式 | 说明 |
| --- | --- | --- |
| `DepthData.version` 单调 | 类型与实现 | 每次 `updateTexture` 自增，渲染器用它判断背景填充是否过期 |
| `CachedDepth` 两种形态 | 类型 | `kind` 区分 `model` 与 `precompiled`，消费方必须窄化 |
| 过期估计不可提交 | 运行时 | `#lifecycle`、`#estimateToken` 与 `#canStart` 共同检查 |
| 已释放结果不可使用 | 运行时 | `disposedValues` 加 `isDisposed` 检查 |
| WebGL 只接预计算图 | 运行时 | `#canUseWebGL` 检查 `src-depth`、`layer` 与安全上下文 |
| ORT 缓冲生命周期 | 运行时 | `withWrappedTensor` 在 `queue.flush()` 后释放包装 |

```mermaid
classDiagram
  accTitle: 类型系统与运行时检查各自负责什么
  class N0["类型系统"]
  class N1["形状"]
  class N2["运行时检查"]
  class N3["生命周期"]
  class N4["GPU缓冲生命周期"]
  N0 ..> N1 : 保证
  N2 ..> N3 : 检查
  N2 ..> N4 : 检查
  N0 ..> N4 : 无法证明
```

类型保证的是形状：`ParallaxDrawParams` 的字段、`DepthData` 的 `buffer` 与 `texture`、`ModelSession.estimate` 的回调签名。运行时检查的是生命周期：连接状态、缓存有效性、图片可读性和 WebGL 上下文丢失。两者不能互相替代，尤其是 GPU 缓冲的生命周期，类型系统无法证明。

```ts
// 节选：src/pipeline.ts 中的 ParallaxPipeline 接口。注释为讲解补充。
export interface ParallaxPipeline {
  readonly hasResult: boolean
  readonly depth: DepthProcessor
  readonly renderer: ParallaxRenderer
  // 模型结果与预计算图走不同入口，但都会落到同一个近远纹理
  update: (depth: Buffer, model: DepthModelSpec, prepared: Omit<PreparedFrame, 'nchw'>) => void
  setNearness: (frame: PrecompiledFrame) => void
  draw: (output: Surface | Target, params: ParallaxDrawParams) => void
  dispose: () => void
}
```

## 核心运行链路

### 首次加载：从图片到视差画布

典型成功路径是：桌面访客首次滚动到主图，WebGPU 可用，没有 `src-depth`，也没有持久缓存。元素等待图片加载，向共享缓存提交创建函数；模型会话排队推理；结果经后处理写入 `DepthData`；渲染器在下一帧读取。

```mermaid
sequenceDiagram
    accTitle: 首次进入视口时从图片到视差画布
    box 浏览器
        participant U as 用户
        participant E as 自定义元素
        participant I as 图片
        participant C as 深度缓存
        participant P as 渲染管线
    end
    box GPU
        participant M as 模型会话
        participant G as GPU 设备
    end
    U->>E: 图片进入视口
    E->>I: 等待加载完成
    I-->>E: 尺寸与像素
    E->>C: 请求深度并传入创建函数
    alt 缓存未命中
        C->>M: 执行创建函数
        M->>G: 串行推理
        G-->>M: 原始深度
        M-->>C: 共享深度结果
        C-->>E: 返回缓存对象
    else 缓存命中
        C-->>E: 返回已有结果
    end
    E->>P: 上传颜色与深度
    P->>G: 后处理并绘制
    E->>E: 记录 ready 状态
    E-->>U: 显示视差画布
```

时序图里有两个提交点：`getDepth` 在结果完成时把 `CachedDepth` 写入 LRU；元素在 `applyDepth` 之后才把状态切到 `ready`，并让 canvas 淡入。模型推理是异步的，但 `consume` 回调必须同步消费 GPU 缓冲，否则 ORT 会在回调返回后释放张量。

```ts
// 节选：src/element.ts 中的 #estimate。注释为讲解补充。
const token = ++this.#estimateToken
const stale = (): boolean => token !== this.#estimateToken || this.#view !== view
// 只有当前 token 和当前视图都匹配，迟到的结果才允许提交
const result = await getDepth(cacheKey, () => {
  if (session) {
    return this.#withSource(url, source => timed('model', async () => {
      const result = await estimateDepth(session, source, resolution)
      if (depthMapCache !== 'none') {
        readModelDepth(result)
          .then(map => writeDepthMap(depthMapCache, key, map))
          .catch(() => {})
      }
      return result
    }))
  }
  // 预计算与缓存分支走这里
  return this.#withSource(url, source => timed('precompiled', async () => ({
    kind: 'precompiled',
    frame: readPrecompiled(source, await loadImage(depthUrl!)),
  })))
})
if (stale())
  return
// 后续：isDisposed 检查后 applyDepth，再 setState('ready')
```

### 失败与降级：WebGPU 不可用时谁接手

WebGPU 不可用时，元素不会直接失败：如果 `src-depth` 存在且 `layer="image"`，它会新建一个 canvas 并创建 WebGL 渲染器；否则状态落到 `unsupported`，Shadow DOM 里的 `<img>` 仍然可见。WebGL 只实现 12 步固定循环，不支持景深、背景填充和分层。

```mermaid
sequenceDiagram
    accTitle: WebGPU 不可用时谁接手渲染
    participant U as 用户
    participant E as 自定义元素
    participant W as WebGL 渲染器
    participant G as GPU 设备
    U->>E: 图片进入视口
    E->>G: 请求 WebGPU 设备
    G-->>E: 无可用适配器
    alt 条件满足
        E->>W: 创建 WebGL 渲染器
        W->>W: 上传预计算深度
        W-->>U: 显示 12 步视差
    else 条件不足
        E->>E: 标记 unsupported
        E-->>U: 保留纯图
    end
```

这里的“条件满足”由 `#canUseWebGL` 决定：安全上下文、`src-depth` 存在、`layer` 为 `image`，三者缺一不可。`renderer="webgpu"` 时不会走 WebGL；`renderer="webgl"` 时则跳过 WebGPU，直接要求这三个条件。WebGL 上下文丢失后，元素释放渲染器并进入 `unsupported`，不会反复尝试重建。

```glsl
// 节选：src/webgl.ts 中的 fragmentSource。注释为讲解补充。
vec2 previous = centre - shift * (1.0 - focus);
float previousGap = texture2D(nearness, previous).r - 1.0;
// 固定 12 步，兼容 WebGL 1，不依赖浮点纹理扩展
for (int i = 1; i <= 12; i++) {
  float layer = 1.0 - float(i) / 12.0;
  vec2 candidate = centre - shift * (layer - focus);
  float gap = texture2D(nearness, candidate).r - layer;
  if (gap >= 0.0) {
    float fraction = -previousGap / max(gap - previousGap, 0.00001);
    source = mix(previous, candidate, fraction);
    break;
  }
  previous = candidate;
  previousGap = gap;
}
gl_FragColor = depthView
  ? vec4(vec3(texture2D(nearness, source).r), 1.0)
  : texture2D(colour, source);
```

### 生命周期：静态、加载、就绪与两个失败出口

```mermaid
stateDiagram-v2
    accTitle: 元素生命周期与降级出口
    [*] --> static: 连接或禁用
    static --> loading: 进入视口
    loading --> ready: 深度就绪
    loading --> unsupported: 无可用后端
    loading --> error: 读取失败
    ready --> loading: 换图或换模型
    ready --> error: 绘制失败
    ready --> static: 离开视口
    unsupported --> static: 换图或刷新
    error --> static: 换图或刷新
    static --> [*]: 断开连接
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| `static` | 禁用、`renderer="static"`、离屏休眠或断开 | 只显示纯图，canvas 隐藏；GPU 视图已释放 | 等待可见，或改回可渲染配置 |
| `loading` | 首次启动、换图、换模型、`refresh()` | 旧深度被清空或保留，等待图片与估计；canvas 不淡入 | 等待，或换图、调用 `refresh()` |
| `ready` | 深度已应用，绘制成功 | canvas 可见，派发 `parallax-ready`；开始响应输入 | `setPointer`、调参、`refresh()` |
| `unsupported` | 无 WebGPU 且无 WebGL 路径，或模型加载失败 | 纯图可见，派发 `parallax-error`；不反复重试同一模型 | 提供 `src-depth`、切换 `renderer`、`refresh()` |
| `error` | 图片不可读、预计算图加载失败、绘制失败 | 纯图可见，派发 `parallax-error`；旧视图可能已释放 | 修 CORS、换 `src`、`refresh()` |

`static` 不是“没有组件”，而是“当前只显示纯图”；`loading` 可能仍在等图片加载；`unsupported` 和 `error` 都保留纯图，但原因不同。`ready` 之后换图、换模型或离屏都会回到 `loading` 或 `static`，而不是继续用旧深度。 ::warning[unsupported 与 error 都保留纯图，但只有前者可能是能力问题]

```ts
// 节选：src/element.ts 中的 #setState。注释为讲解补充。
const renderer: ParallaxActiveRenderer = state === 'ready' && this.#view
  ? ('webgl' in this.#view ? 'webgl' : 'webgpu')
  : 'static'
this.#stats.renderer = renderer
this.dataset.renderer = renderer
if (this.dataset.state === state)
  return
this.dataset.state = state
if (state === 'ready') {
  this.dispatchEvent(new Event('parallax-ready'))
}
else if (state === 'error' || state === 'unsupported') {
  this.dispatchEvent(new CustomEvent<ParallaxErrorDetail>('parallax-error', {
    detail: { state, error },
  }))
}
```

## 关键机制与设计取舍

本节把源码注释明确说明的原因与基于实现的推断分开表述：前者直接引用，后者用“从实现看”标记。

### 机制：分层反解与遮挡填充

读图目标：一个输出像素为什么要沿深度层反解，而不是把整张图平移。

```mermaid
flowchart TD
    accTitle: 输出像素如何沿深度层找到真实表面
    A([输出像素]):::entry --> B[按位移取近层样本]:::core
    B --> C{近远值越过层}:::core
    C -->|未越过| D[向远层推进]:::core
    D --> C
    C -->|越过| E{相邻跳变}:::core
    E -->|小| F[插值命中表面]:::ok
    E -->|大| G[标记遮挡并填背景]:::warn
```

视差着色器把每个像素看成“某个深度表面在移动后出现在这里”。它从近层向远层推进，找到第一个满足 `nearness >= layer` 的表面；如果跨过一个大跳变，说明这个像素在原始照片里被前景挡住，需要从背景侧补色。`DISOCCLUSION_JUMP` 取 0.12，`hole_colour` 沿运动方向做扇形采样，把背景颜色延展出来。

```wgsl
// 节选：src/shaders/parallax.wgsl 中的 parallax_uv。注释为讲解补充。
let steps = clamp(i32(ceil(shift_px)), 4, MAX_STEPS);
var prev_s = u - o * (1.0 - uniforms.focus);
var prev_n = nearness_sample(prev_s);
var prev_diff = prev_n - 1.0;
if (prev_diff >= 0.0) {
  return hit(prev_s, prev_n);
}
var s = prev_s;
for (var i = 1; i <= steps; i = i + 1) {
  let h = 1.0 - f32(i) / f32(steps);
  s = u - o * (h - uniforms.focus);
  let n = nearness_sample(s);
  let diff = n - h;
  if (diff >= 0.0) {
    // 从远层突然跳到近层，说明这个像素原本被前景挡住
    if (n - prev_n > DISOCCLUSION_JUMP) {
      let away = (prev_s - s) * uniforms.depth_size;
      let len = max(length(away), 1e-4);
      return March(prev_s + away / len * 2.0 / uniforms.depth_size, prev_n, 1.0, prev_n);
    }
    let t = prev_diff / (prev_diff - diff);
    return hit(mix(prev_s, s, t), mix(prev_n, n, t));
  }
  prev_s = s;
  prev_n = n;
  prev_diff = diff;
}
return hit(s, prev_n);
```

从实现看，最多 64 步限制了每像素成本，也让遮挡检测有明确边界；代价是极大位移或极窄前景可能步进不足。 ::warning[遮挡填充不是图像修复，只是背景颜色的局部延展]

### 机制：共享缓存的请求合并与淘汰

读图目标：两个元素同时请求同一张图的深度时，谁真正调用模型。

```mermaid
flowchart TD
    accTitle: 并发请求如何共享一次深度估计
    A([请求深度键]):::entry --> B{已有条目}:::core
    B -->|是| C[复用同一 Promise]:::ok
    B -->|否| D[先写入占位条目]:::core
    D --> E[启动一次创建函数]:::async
    E --> F{完成前被失效}:::core
    F -->|是| G[释放结果并标记失效]:::warn
    F -->|否| H[(计入 LRU 预算)]:::store
```

`getDepth` 先写入一个带 `promise` 的占位条目，后续请求直接复用这个 promise，因此并发请求只触发一次 `create`。条目完成后才计算字节数并进入 LRU，失败则删除条目，下一次可以重试；命中时把条目移到 Map 末尾，近似最近最少使用。

```ts
// 节选：src/depth-cache.ts 中的 getDepth。注释为讲解补充。
const hit = entries.get(key)
if (hit) {
  entries.delete(key)
  entries.set(key, hit)
  return hit.promise
}
const entry: Entry = { promise: create(), bytes: 0, disposed: false }
entries.set(key, entry)
entry.promise.then((value) => {
  entry.value = value
  if (entry.disposed) {
    dispose(entry)
    return
  }
  entry.bytes = sizeOf(value)
  trim()
}, () => {
  // 失败不保留，下一次请求可以重试
  if (entries.get(key) === entry)
    entries.delete(key)
})
return entry.promise
```

淘汰发生在结果完成之后，`dispose` 会把值加入 `disposedValues`；已经拿到引用的元素在下一次 `isDisposed` 检查时发现并重新请求。如果条目在完成前被 `forgetDepth` 主动失效，`.then` 会释放结果并标记，避免调用方拿到已失效的 GPU 缓冲。

`BUDGET` 是 96 MiB，按插入顺序近似 LRU；从实现看，它简单，但不是精确的字节级 LRU，也不会在计算中淘汰未完成的条目。 ::success[同一键的并发请求只触发一次模型推理]

### 机制：单队列推理与设备共享

读图目标：多个元素、多个模型为什么共用一条队列。

```mermaid
sequenceDiagram
    accTitle: 多个模型请求为何排队执行
    participant E as 自定义元素
    participant R as 运行时
    participant Q as 推理队列
    participant O as ONNX 会话
    participant G as GPU 设备
    E->>R: 请求模型会话
    R->>Q: 入队创建会话
    Q->>O: 串行创建
    O-->>Q: 返回会话
    R-->>E: 复用会话
    E->>R: 提交推理任务
    R->>Q: 入队推理
    Q->>O: 串行执行
    O->>G: 写入 GPU 张量
    G-->>O: 完成计算
    O-->>Q: 返回深度缓冲
    Q-->>E: 交给消费回调
```

`runtime.ts` 只保留一个 `queue`，会话创建和 `session.run` 都通过 `enqueue` 串行。源码注释说明原因是 WASM asyncify 不能并发重入；同时所有模型共享一个 `GPUDevice`，避免多设备上下文。代价是吞吐量受限：两张图不会并行推理，第二张要等第一张完成。

```ts
// 节选：src/runtime.ts 中的 enqueue。注释为讲解补充。
let queue: Promise<unknown> = Promise.resolve()
function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const job = queue.then(work)
  // 前一个任务失败不能堵死后续任务
  queue = job.catch(() => undefined)
  return job
}
```

```mermaid
flowchart TD
  accTitle: 渲染与推理如何共用同一个队列
  N0["sharedGpu"]
  N1["GPUDevice"]
  N2["渲染"]
  N3["推理"]
  N4["队列"]
  N0 -->|复用| N1
  N0 -->|共享队列| N4
  N2 -->|提交命令| N4
  N3 -->|提交命令| N4
```

`sessions` 按模型 URL 缓存会话；创建失败会删除，下一次请求重新尝试。`sharedGpu` 通过 `adoptOrtDevice` 复用 ORT 的 `GPUDevice`，渲染和推理共享同一个队列；`withWrappedTensor` 在 `queue.flush()` 后才释放包装，保证 GPU 命令已经提交。 ::warning[单队列会放大首屏延迟，多图页面要预计算或控制并发]

### 机制：预计算与在线估计的双路径

读图目标：同一张图在什么条件下走预计算、缓存还是在线模型。

```mermaid
flowchart TD
    accTitle: 一张图片的深度从哪里来
    A([进入视口]):::entry --> B{有 src-depth}:::core
    B -->|是| C[读取预计算图]:::ok
    B -->|否| D{有持久缓存}:::core
    D -->|是| E[读取缓存图]:::ok
    D -->|否| F{WebGPU 可用}:::core
    F -->|是| G[在线推理]:::async
    F -->|否| H[静态纯图]:::danger
```

`#depthUrl` 优先于模型：只要设置了 `src-depth`，`#depthMapCache` 就被强制为 `none`，`model` 与 `resolution` 被忽略。没有 `src-depth` 时，先查 `cache-depth-map`；都没有才加载模型。三条成功路径最终都进入 `applyDepth`：模型结果走 `pipeline.update`，预计算与缓存结果走 `pipeline.setNearness`。

```ts
// 节选：src/element.ts 中的 #estimate。注释为讲解补充。
const depthUrl = this.#depthUrl
const key = depthUrl
  ? `depth ${depthUrl} ${url}`
  : this.#modelKey(url)
// 预计算图不需要模型，也不需要持久缓存
const depthMapCache = this.#depthMapCache
const storedKey = `stored ${key}`
let stored: StoredDepthMap | undefined
let useStored = false
if (!depthUrl && depthMapCache !== 'none') {
  if (this.#forceFresh) {
    forgetDepth(storedKey)
  }
  else if (hasDepth(storedKey)) {
    useStored = true
  }
  else {
    stored = await readDepthMap(depthMapCache, key)
    if (stale())
      return
    useStored = !!stored
  }
}
```

```mermaid
flowchart TD
  accTitle: 预计算图的两条输出路径
  N0["预计算图"]
  N1["灰度PNG"]
  N2["浏览器"]
  N3["联合双边放大"]
  N4["锐化"]
  N5["mapSize full"]
  N6["直接写图"]
  N7["人工修图"]
  N0 -->|默认输出| N1
  N1 -->|加载| N2
  N2 -->|执行| N3
  N2 -->|执行| N4
  N0 -->|全尺寸路径| N5
  N5 -->|输出| N6
  N6 -->|适合人工修图| N7
```

预计算图通常是模型分辨率的灰度 PNG，浏览器仍会做联合双边放大和锐化；`mapSize: 'full'` 则直接写 1:1 图，适合人工修图但体积更大。 ::principle[先决定能力，再决定降级]

## 实践建议与设计启示

### 最小接入

```mermaid
flowchart TD
    accTitle: 最小接入的四个步骤
    A([安装运行时]):::entry --> B[注册自定义元素]:::core
    B --> C[替换图片标签]:::core
    C --> D{需要固定图片预计算}:::core
    D -->|是| E[安装构建工具]:::async
    D -->|否| F[直接部署]:::ok
    E --> G[生成并引用深度图]:::ok
```

最小文件结构只需要一个入口脚本和页面；如果站点图片固定，再加一个 Vite 插件配置。运行时负责注册元素，构建工具负责生成 `src-depth` 指向的灰度图。

```text
app/
├─ index.html
├─ src/main.ts
├─ vite.config.ts
└─ public/images/photo.jpg
```

```ts
// src/main.ts
import 'img-auto-parallax/define'

// 可选：改默认模型与缓存策略
import { configure } from 'img-auto-parallax'
configure({
  model: 'depth-anything',
  cacheModel: 'cache-api',
})
```

```html
<!-- index.html：没有 src-depth 时会在浏览器里估计深度 -->
<img-auto-parallax
  src="/images/photo.jpg"
  src-depth="/images/photo.depth.png"
  alt="山间湖泊"
  width="1280"
  height="853"
></img-auto-parallax>
```

```ts
// vite.config.ts：构建前生成并缓存深度图
import { depthMaps } from 'img-auto-parallax-build/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    depthMaps({
      include: 'public/images/*.{jpg,png}',
      model: 'depth-anything',
      resolution: 518,
    }),
  ],
})
```

### 部署边界

```mermaid
flowchart TD
    accTitle: 静态站点与浏览器之间的部署边界
    subgraph CDN[静态托管]
        H([HTML 与脚本]):::entry
        A[(图片与深度图)]:::store
        M[(模型与 WASM)]:::external
    end
    subgraph Browser[浏览器]
        E[自定义元素]:::core
        W[WebGPU 或 WebGL]:::core
        S[(站点缓存)]:::store
    end
    H --> E
    A --> E
    M --> E
    E --> W
    E --> S
```

部署只需要静态托管：HTML 与脚本、图片与可选深度图、模型与 WASM 文件。没有推理服务器，也没有上传图片的接口；代价是模型与 WASM 的带宽，以及缓存策略要跟着构建产物走。模型和 WASM 可以长缓存，深度图要随图片版本失效。

```http
# _headers：模型与 WASM 可长缓存，深度图跟随图片版本
# 路径按实际构建输出调整
/assets/*.onnx
  Cache-Control: public, max-age=31536000, immutable
/assets/*.wasm
  Cache-Control: public, max-age=31536000, immutable
/images/*.depth.png
  Cache-Control: public, max-age=86400, must-revalidate
```

### 选型决策

```mermaid
flowchart TD
    accTitle: 预计算与在线估计如何选择
    A([图片是否固定]):::entry --> B{构建期可知}:::core
    B -->|是| C{流量敏感}:::core
    C -->|是| D[预计算]:::ok
    C -->|否| E[在线估计]:::ok
    B -->|否| F{需要即时换图}:::core
    F -->|是| G[在线估计]:::ok
    F -->|否| D
```

| 条件 | 更适合 | 理由 |
| --- | --- | --- |
| 图片固定、访客多、移动端为主 | 预计算 | 首屏不下载 19 MB 模型，WebGL 也能降级 |
| 用户上传、CMS 即时换图 | 在线估计 | 构建期无法预知图片，必须运行时算 |
| 需要景深、前景/背景分层 | WebGPU | WebGL 只支持 `image` 层和预计算图 |
| 只需要基础视差且无 WebGPU | 预计算加 WebGL | 12 步降级仍能保留纵深感 |
| 内部工具、图片很少 | 在线估计 | 省掉构建链和深度图产物管理 |

### 排障决策

```mermaid
flowchart TD
    accTitle: 视差没有出现时按症状排查
    A([没有视差]):::entry --> B{控制台报错}:::core
    B -->|有| C[检查模型与 CORS]:::warn
    B -->|无| D{data-state}:::core
    D -->|加载| E[等待模型与推理]:::async
    D -->|不支持| F[检查 WebGPU 与降级]:::warn
    D -->|错误| G[检查图片可读性]:::danger
    D -->|就绪| H[检查触发与 CSS]:::core
```

| 可观察症状 | 优先检查 | 期望结果 |
| --- | --- | --- |
| 页面只有纯图 | `data-state` | `loading` 等结果；`unsupported` 查 WebGPU 与 `src-depth`；`error` 查图片与 CORS |
| 控制台出现 `[img-auto-parallax]` | 模型 URL、WASM 路径、跨域响应 | 模型可下载，图片可读，错误有明确 cause |
| `ready` 但鼠标扫过不动 | `trigger`、`setPointer`、`prefers-reduced-motion` | `manual` 可动；`auto` 有可用输入源 |
| 手机倾斜无反应 | `getGyroPermission()` | 返回 `prompt` 时需要在点击里请求权限 |
| 移动时边缘露底 | `zoom` | `auto` 或 `fixed` 应遮住位移；`none` 会重复边缘 |
| WebGL 不生效 | `src-depth` 与 `layer` | 两者同时满足，且页面处于安全上下文 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| WebGPU 不是所有设备都有 | 能力协商加纯图兜底 | 换后端列表与降级能力声明 | 禁用 WebGPU，确认纯图或 WebGL 可用 |
| 同一图片被多个元素复用 | 单飞缓存加 LRU | 键的维度、预算与失效策略 | 并发请求只创建一次，淘汰后旧引用被拒绝 |
| 推理运行时不可重入 | 单队列串行化 | 队列粒度与超时、取消 | 两个任务同时提交，执行顺序稳定 |
| 深度分辨率低于照片 | 低分辨率深度加颜色引导上采样 | 引导图、边缘阈值与放大核 | 颜色硬边处的深度跳变明显 |
| 站点图片固定 | 构建期预计算加内容寻址缓存 | 缓存键、产物目录与发布流程 | 改图、改模型、改分辨率都会重算 |
| 位移会露出被遮挡区域 | 遮挡检测加背景填充 | 填充半径、跳变阈值与合成方式 | 前景快速移动时没有明显拉丝 |

### 设计启示

- **先做能力协商，再做效果**。WebGPU、陀螺仪、跨域图片、安全上下文都可能失败；把失败变成可观察的状态和纯图兜底，比在渲染循环里捕获异常更可靠。
- **把昂贵结果变成可共享、可失效的资源**。缓存键、单飞、LRU、失效标记四件事一起做，缺一个就会出现重复推理或悬空 GPU 缓冲。
- **让 GPU 生命周期显式**。`version`、`dispose`、`queue.flush()`、`isDisposed` 都是为“什么时候可以释放”服务的；类型系统只能约束形状，不能证明生命周期。
- **预计算是产品决策，不只是性能优化**。它改变首屏体积、构建时间和降级能力；如果图片经常变化，在线估计的简单性可能更值钱。

## 参考来源

### 相关高星 GitHub 仓库

- [vercel-labs/vgpu](https://github.com/vercel-labs/vgpu)：提供 `Gpu` 上下文、WGSL 模块导入与 `initFromDevice`，帮助理解本项目如何复用 ONNX Runtime 的 GPU 设备。
- [microsoft/onnxruntime](https://github.com/microsoft/onnxruntime)：ONNX Runtime 的 WebGPU 执行提供程序与 GPU 张量生命周期，是理解模型输出为何留在显存上的上游依据。
- [DepthAnything/Depth-Anything-V2](https://github.com/DepthAnything/Depth-Anything-V2)：Depth Anything V2 的模型与推理说明，帮助理解相对深度输出、518 输入尺寸与模型选择。

### 相关深度文章与官方资料

- [Using the WebGPU Execution Provider](https://onnxruntime.ai/docs/tutorials/web/ep-webgpu.html)：说明 `onnxruntime-web/webgpu`、`preferredOutputLocation: 'gpu-buffer'` 以及 GPU 张量的创建、读取和销毁规则。
- [WebGPU specification](https://www.w3.org/TR/webgpu/)：WebGPU 的设备、队列、缓冲与 compute pass 规范，是理解本项目显式帧提交与资源生命周期的背景资料。
- [Joint Bilateral Upsampling](https://dl.acm.org/doi/10.1145/1275808.1276497)：联合双边上采样的原始论文，解释为什么深度边缘要借助高分辨率颜色图来对齐。
- [onnx-community/depth-anything-v2-small](https://huggingface.co/onnx-community/depth-anything-v2-small)：本项目默认模型对应的 ONNX 权重与 Transformers.js 用法，可用于核对模型输入输出与量化版本。
