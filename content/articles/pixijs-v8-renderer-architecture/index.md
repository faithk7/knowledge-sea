---
slug: pixijs-v8-renderer-architecture
title: PixiJS v8 渲染架构导读：从场景树到批处理指令集
summary: 以可点击地图为统一用例，拆解 PixiJS v8 的异步装配、RenderGroup 指令缓存、批处理纹理槽、资源加载与事件命中边界，并给出可复现的核心源码与迁移建议。
topics:
- open-source
tags:
- architecture
- runtime
- webgpu
- canvas
- javascript
language: zh
status: published
access: free
published_at: 2026-12-24
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/pixijs/pixijs
  references:
  - https://deepwiki.com/pixijs/pixijs
  generated_at: 2026-12-24T12:19:09.317Z
---

## 核心结论

- PixiJS v8 的核心不是“每帧遍历场景树并立即绘制”，而是把场景变化压缩成**渲染指令集**，再交给与后端解耦的 **RenderPipe** 与 **Batcher**。`Application` 只负责装配，`Renderer` 负责生命周期，二者都不拥有场景对象的业务状态。
- **RenderGroup** 是缓存与变换边界：==子节点结构不变时复用指令集，根节点平移缩放只更新一个组矩阵==；结构增删或新纹理源进入批次会触发组级重建。它适合整体移动的大子树，不适合每帧增删节点的列表。
- 每个可渲染对象都可以为不同渲染器保存独立的 **GPU 数据**。贴图切换先看纹理源是否已在当前批次：在则只重打包顶点，不在则让整组指令失效。==批次判断依据是 `TextureSource.uid`，不是 `Texture` 对象本身==。
- 资源加载被拆成解析、加载、缓存三段。==只有加载流程返回后，`Assets` 才把结果写入 `Cache`==；默认失败即抛出，`skip` 会把 `undefined` 当成结果写入缓存。错误恢复代码需要检查返回值，不能只依赖 `catch`。
- 输入系统依赖最近一次画到主画布的场景根。首次渲染前，`rootTarget` 为空，事件会被静默丢弃；`eventMode` 与 `interactiveChildren` 会在命中测试时剪掉整棵子树。==先完成首帧，再期待点击事件==，是延迟初始化与多画布程序最容易踩的时序约束。

## 背景

统一场景取一个“可点击的赛事地图”：数千个标记精灵，贴图来自 CDN，地图层整体平移缩放，HUD 单独覆盖，用户点击标记查看详情。约束是：60 FPS 下不能每帧全量遍历所有对象；同一份代码要能落到 WebGL 或 WebGPU；资源加载必须异步且支持失败重试；点击命中要与最近一次渲染结果一致。

PixiJS v8 用“只更新变化对象，再构建并执行指令集”回应这些约束；官方资料同时说明，WebGPU 是核心后端之一，但不保证所有场景都比 WebGL 快（[PixiJS v8 Beta](https://pixijs.com/blog/pixi-v8-beta)、[v8 发布文](https://pixijs.com/blog/pixi-v8-launches)）。

本文以 [`pixijs/pixijs` v8.24.0、提交 `faa85b9`](https://github.com/pixijs/pixijs/tree/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b) 为准。DeepWiki 的组件线索都用仓库源码重新核对；源码事实与设计推断分开表述，无法直接证明的动机标为推断。

## 系统全景

典型用例在页面主线程完成：调用方初始化 `Application`，用 `Assets` 载入图集，把地图与 HUD 挂到场景树，由 `Ticker` 每帧触发 `render`。地图平移时 `RenderGroup` 复用指令集；点击标记时，`EventSystem` 用最近一次渲染的根容器做命中测试。

```mermaid
flowchart TD
  accTitle: 典型场景中的 PixiJS 子系统与依赖方向
  subgraph Setup[调用与装配]
    A([应用初始化]):::entry
    B[渲染器抽象]:::core
    C[资源加载]:::core
  end
  subgraph Runtime[场景与渲染]
    D[事件系统]:::core
    E[场景树容器]:::core
    F[(指令集分组)]:::store
    G[(批处理缓冲)]:::store
  end
  subgraph Host[进程外宿主]
    H[浏览器与 CDN]:::external
  end
  A -->|装配| B
  A -->|加载| C
  A -->|挂载| E
  B -->|调度| F
  C -->|纹理| E
  C -->|拉取| H
  D -->|命中| E
  E -->|缓存| F
  F -->|入批| G
  G -->|绘制| H
```

图中最值得先看清的是两条依赖方向。`Application` 向下装配 `Renderer` 与场景树，属于调用侧编排；`Renderer` 只调度 `RenderGroup` 与批次，不反向拥有场景对象的业务含义。`Assets` 把纹理交给调用方，再由调用方挂进场景树，加载系统因此不需要知道 Sprite 的存在。事件系统从场景树读取命中结果，也不参与绘制数据的生成。库内没有独立服务与持久化存储；圆柱体表示内存中的指令集与批次缓冲。

图里没有画成“渲染器拥有所有对象”的树，而是让场景树、资源与输入各自持有状态。原因是它们的变化频率和失效条件不同：场景结构在增删节点时变化，渲染装置在切换纹理源或后端时变化，资源缓存在成功加载后变化，输入状态在指针移动时变化。合并这些边界会让一次网络失败或一次贴图切换牵动整个场景树。

| 子系统 | 主要功能 | 代表组件 | 调用方 | 接口与数据流 | 主要依赖 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 运行编排 | 异步初始化、插件装配、帧回调注册与时间推进 | `Application`、`TickerPlugin`、`Ticker` | 业务入口 | 选项、时间 → 已初始化应用与帧回调 | 渲染抽象、扩展表 | `stage`、`renderer`、插件状态、监听器链表 | `src/app/Application.ts`、`src/app/TickerPlugin.ts`、`src/ticker/Ticker.ts` |
| 渲染抽象 | 选择后端、管理系统与管道生命周期 | `autoDetectRenderer`、`AbstractRenderer`、`WebGLRenderer`、`WebGPURenderer` | Application 或直接调用 | 选项 → 可渲染 `Renderer` | 环境适配器、扩展表、GPU API | `systems`、`renderPipes`、GPU 资源 | `src/rendering/renderers/` |
| 指令缓存 | 分组缓存、GPU 变换、结构失效 | `Container.enableRenderGroup`、`RenderGroup`、`RenderGroupSystem` | Renderer | 根容器 → 指令集 | 场景树、批处理 | `instructionSet`、`structureDidChange` | `src/scene/container/` |
| 批处理 | 按纹理源合批、顶点打包与上传 | `SpritePipe`、`BatchableSprite`、`BatcherPipe`、`Batcher` | RenderGroupSystem | 可渲染对象 → 批次元素 | 指令缓存、GPU API | `_gpuData`、批处理缓冲 | `src/scene/sprite/`、`src/rendering/batcher/` |
| 资源 | 别名解析、格式选择、加载与缓存 | `Assets`、`Resolver`、`Loader`、`Cache` | 业务入口 | 别名、选项 → 资源 | 环境适配器、扩展解析器 | 解析表、Promise 缓存、资源缓存 | `src/assets/` |
| 输入 | DOM 事件归一、命中测试、传播 | `EventSystem`、`EventBoundary` | 浏览器 | 原生事件 → 联邦事件 | 渲染器最近根、场景树 | `rootBoundary`、悬停与按下状态 | `src/events/` |
| 环境与扩展 | DOM 能力适配、系统与管道注册 | `DOMAdapter`、`extensions` | 所有子系统 | 适配器、扩展声明 → 全局能力 | 宿主 API | 当前适配器、全局扩展表 | `src/environment/adapter.ts`、`src/extensions/Extensions.ts` |

```mermaid
flowchart TD
  accTitle: 合并边界有哪些代价
  N0["Sprite"]
  N1["渲染逻辑"]
  N2["渲染后端"]
  N3["显示对象"]
  N4["批处理"]
  N5["解析下载缓存"]
  N6["别名失效并发去重失败重试"]
  N7["职责分层"]
  N0 -->|"放回"| N1
  N1 -->|"每增一种后端"| N2
  N2 -->|"需改所有显示对象"| N3
  N1 -->|"批处理无法跨对象共享"| N4
  N5 -->|"合并后互相污染"| N6
  N1 -->|"职责分层推断"| N7
  N5 -->|"职责分层推断"| N7
```

这张表也解释了合并边界的代价。若把渲染逻辑放回 `Sprite`，每增加一种后端都要改所有显示对象，批处理也无法跨对象共享；若把解析、下载与缓存揉成一个对象，别名失效、并发去重和失败重试就会互相污染。从依赖方向看，这是一种职责分层推断；源码与官方架构文档都把扩展、渲染系统和渲染管道列为独立扩展点（[架构文档](https://pixijs.com/8.x/guides/concepts/architecture)）。

::principle[让结构缓存、设备数据和网络缓存各有所有者，失效范围才能被局部化]

## 核心组件逐一拆解

下面按子系统拆解全景表中的每个核心组件。每节先给“主要用法”，再按“图 → 状态与边界 → 源码证据”的顺序展开；最后用“设计与实践”收束，分别标出组件层与子系统层。

### 运行编排子系统

#### Application 与 TickerPlugin：异步装配与帧循环

`Application` 解决的是“按正确顺序装配依赖”的问题：它持有场景根，创建渲染器，再把渲染回调交给帧循环。`TickerPlugin` 解决“何时调用 render”的问题。二者的职责边界是初始化顺序与时间顺序，不负责加载资源、不负责命中测试，也不决定渲染器内部如何绘制。

| 触发场景 | 调用入口 | 输入 → 输出 | 失败或边界 |
| --- | --- | --- | --- |
| 页面启动时 | `new Application()` 后 `await app.init(options)` | 选项 → 就绪的 `app.stage`、`app.renderer`、`app.canvas`、`app.ticker` | `autoDetectRenderer` 失败时 Promise 拒绝，插件不会执行，`app.renderer` 不可用 |
| 自带帧调度 | `await app.init({ autoStart: false })` 后调用 `app.render()` | 显式调用 → 同步提交一次渲染 | 不调用 `render()` 就没有画面；调用方要自行安排帧调度 |
| 绕开应用层 | `await autoDetectRenderer(options)` | 选项 → `Renderer` | 跳过 Application 与插件，需要自己管理 canvas、resize 与销毁 |

```mermaid
flowchart TD
  accTitle: 应用初始化如何装配渲染器与插件
  A([创建应用]):::entry --> B[复制初始化参数]:::core
  B --> C[[自动选择渲染器]]:::core
  C --> D{实例创建成功}:::core
  D -->|是| E[执行插件初始化]:::core
  E --> F[注册帧渲染回调]:::async
  F --> G([初始化完成]):::ok
  D -->|否| X[抛出错误]:::danger
```

图中从创建应用到初始化完成只有一条成功路径，但节点顺序是契约而不是装饰：`stage` 在构造阶段已经存在，`renderer` 必须在插件初始化前赋值，插件才能把 `render` 挂到 ticker 上。若实例创建失败，流程直接到抛出错误，后面的插件初始化不会发生。调用方在 `await app.init()` 完成前访问 `app.canvas` 或 `app.renderer` 属于读取尚未提交的状态。

```mermaid
sequenceDiagram
  accTitle: 帧循环如何安排更新与异常中断
  participant N0 as "TickerPlugin"
  participant N1 as "业务回调"
  participant N2 as "场景"
  participant N3 as "渲染回调"
  participant N4 as "帧"
  participant N5 as "Ticker"
  participant N6 as "后续监听器"
  participant N7 as "下一帧请求"
  N0 ->> N3 : 以LOW注册
  N5 ->> N1 : 触发业务回调
  N1 ->> N2 : 先更新场景
  N5 ->> N3 : 随后触发渲染
  N3 ->> N4 : 提交这一帧
  N1 ->> N6 : 抛异常时跳过
  N1 ->> N3 : 抛异常时跳过
  N5 ->> N7 : 有监听器且无异常才请求
```

`TickerPlugin` 把 `app.render` 以 `UPDATE_PRIORITY.LOW` 注册，业务回调先更新场景，再由渲染回调提交这一帧。`Ticker` 维护 `started` 与帧句柄，只有存在监听器才继续请求下一帧。源码没有在监听器外层捕获异常，若业务回调抛出，后续监听器与渲染回调都会跳过，循环也不会自动请求下一帧（`src/ticker/Ticker.ts`、`src/ticker/TickerListener.ts`）。

::warning[业务回调抛错会中止本轮帧调度，需要调用方捕获]

> 注释为讲解补充，代码保留原标识符与行为。来自 [`src/app/Application.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/app/Application.ts) 的 `Application.init`：

```ts
// Application.init：先等渲染器，再安装插件；顺序本身就是契约
public async init(options?: Partial<ApplicationOptions>)
{
    options = { ...options };

    this.stage ||= new Container();
    this.renderer = await autoDetectRenderer(options as ApplicationOptions) as R;

    // 插件可能访问 this.renderer，因此不能提前调用
    Application._plugins.forEach((plugin) =>
    {
        plugin.init.call(this, options);
    });
}
```

#### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 用一次异步 `init` 把“后端就绪”与“插件装配”排成严格顺序；渲染只是 ticker 的一个低优先级监听器 |
| 必须维持的不变量 | `renderer` 赋值先于任何插件 `init`；`app.render()` 内部只提交 `stage`；初始化 Promise 完成前不读取派生属性 |
| 防止的故障 | 插件拿到未初始化渲染器、忘记等待 `init` 导致空 canvas、业务回调先于插件绑定而丢帧 |
| 可迁移实践 | 适用于需要按环境加载实现或初始化较慢的装配；代价是调用方必须异步等待。更简单的替代是构造函数内同步创建，但会失去按需加载；最小契约是“依赖完成后才注册观察者” |
| 边界测试 | 让渲染器选择函数返回拒绝，断言插件 `init` 调用次数为 0、`app.renderer` 仍是未赋值状态，并确认失败后再次 `init` 的行为符合预期 |

```mermaid
flowchart TD
  accTitle: 如何保证先有后端再挂帧回调
  N0["Application"]
  N1["依赖顺序"]
  N2["TickerPlugin"]
  N3["时间顺序"]
  N4["后端"]
  N5["帧回调"]
  N0 -->|"管依赖顺序"| N1
  N2 -->|"管时间顺序"| N3
  N1 -->|"先完成后端"| N4
  N4 -->|"依赖完成后注册"| N2
  N3 -->|"再挂帧回调"| N5
  N4 -->|"先于"| N5
```

运行编排子系统的分工是 `Application` 管依赖顺序、`TickerPlugin` 管时间顺序，共同保证“先有后端，再挂帧回调”。迁移时保留“依赖完成后再注册”的契约，并测试初始化和重复启动的边界。

#### 运行编排子系统：设计与实践

| 维度 | 结论 |
| --- | --- |
| 组件分工 | `Application` 负责依赖装配，`TickerPlugin` 负责把渲染排进时间顺序 |
| 共同保证 | 任何观察者都在依赖就绪后注册；空场景没有监听器时不继续请求帧 |
| 设计取舍 | 用异步初始化换按需后端与清晰顺序，代价是同步代码无法立即拿到 `renderer` |
| 可迁移实践 | 适用于插件式或按环境加载实现的装配；代价是调用方必须等待。更简单的替代是构造函数内同步工厂；最小契约是“依赖完成后才允许注册观察者” |
| 边界测试 | 让渲染器选择拒绝，断言插件未执行；成功初始化后连续调用两次 `start`，断言每帧仍只触发一次渲染 |

### 渲染子系统

渲染子系统把“描述要画什么”与“如何落到某种 GPU API”分开。`Renderer` 提供共享生命周期，`RenderGroup` 缓存场景指令，`SpritePipe` 与 `Batcher` 把对象翻译成后端可执行的数据。三者共同保证的场景契约是：场景对象不感知 WebGL、WebGPU 或 Canvas 的差异。

#### Renderer：Systems 与 Pipes 的后端抽象

```mermaid
classDiagram
  accTitle: Renderer如何抽象后端并共享场景逻辑
  class N0["Renderer"]
  class N1["Systems"]
  class N2["RenderPipes"]
  class N3["RendererConfig"]
  class N4["WebGLRenderer"]
  class N5["WebGPURenderer"]
  class N6["场景与精灵逻辑"]
  class N7["系统实现与批处理适配器"]
  N0 ..> N1 : 长期服务
  N0 ..> N2 : 按对象类型生成指令
  N0 ..> N3 : 通过配置组合
  N3 ..> N1 : 组合
  N3 ..> N2 : 组合
  N4 ..> N0 : 后端实现
  N5 ..> N0 : 后端实现
  N4 ..> N6 : 共享场景与精灵逻辑
  N5 ..> N6 : 共享场景与精灵逻辑
  N4 ..> N7 : 系统与批处理分叉
  N5 ..> N7 : 系统与批处理分叉
```

`Renderer` 的职责是管理后端资源与绘制阶段，而不是描述某个精灵。它把长期存在的服务放进 **Systems**，把按对象类型生成指令的策略放进 **RenderPipes**，再通过 `RendererConfig` 组合起来。由此，`WebGLRenderer` 与 `WebGPURenderer` 可以共享同一套场景与精灵逻辑，只在系统实现与批处理适配器上分叉。

| 触发场景 | 调用入口 | 输入 → 输出 | 失败或边界 |
| --- | --- | --- | --- |
| 目标设备未知 | `await autoDetectRenderer(options)` | 选项 → 已初始化 `Renderer` | 没有可用后端时抛出；选中的后端若在 `init` 中失败，不会自动换下一个 |
| 目标后端已确定 | `new WebGLRenderer()` 后 `await renderer.init(options)` | 选项 → 指定后端 | 调用方承担后端选择责任，适合测试或明确目标环境 |
| 绘制到纹理 | `renderer.render({ container, target? })` | 容器与目标 → 一次渲染提交 | 目标默认是主画布；渲染到纹理不会更新事件系统的最近主场景根 |

```mermaid
classDiagram
  accTitle: 渲染器如何组合系统与指令管道
  class AbstractRenderer {
    +init(options) Promise~void~
    +render(options) void
    +lastObjectRendered Container
  }
  class RendererConfig {
    +systems
    +renderPipes
    +loaders
  }
  class System {
    <<interface>>
    +init(options) void
  }
  class RenderPipe {
    <<interface>>
    +addRenderable(renderable, set) void
    +updateRenderable(renderable) void
    +validateRenderable(renderable) boolean
  }
  class WebGLRenderer
  class WebGPURenderer
  class SpritePipe
  AbstractRenderer *-- RendererConfig
  AbstractRenderer o-- System
  AbstractRenderer o-- RenderPipe
  AbstractRenderer <|-- WebGLRenderer
  AbstractRenderer <|-- WebGPURenderer
  RenderPipe <|.. SpritePipe
```

这张类图里，`AbstractRenderer` 组合配置、持有系统与管道，具体后端通过继承补齐系统集合；`SpritePipe` 实现 `RenderPipe`，但不继承具体渲染器。类型层保证的是“渲染器至少能列出系统与管道、管道必须提供添加入口”；`validateRenderable` 的布尔返回值则把“能否复用旧指令”交给运行时判断，类型本身无法保证批次一定可复用。

```mermaid
flowchart TD
  accTitle: Renderer 如何组织渲染与初始化
  N0["Renderer"]
  N1["render()"]
  N2["清屏色与根变换"]
  N3["RenderGroup"]
  N4["渲染事件"]
  N5["init()"]
  N6["环境扩展与后端加载器"]
  N7["系统与管道"]
  N0 -->|"执行 render"| N1
  N1 -->|"先处理"| N2
  N2 -->|"确保根容器启用"| N3
  N3 -->|"依次发出五个事件"| N4
  N0 -->|"执行 init"| N5
  N5 -->|"先加载"| N6
  N5 -->|"再实例化并初始化"| N7
```

`render()` 的骨架也体现了这个分工：它先处理清屏色、目标与根变换，确保根容器启用 RenderGroup，然后依次发出 `prerender`、`renderStart`、`render`、`renderEnd`、`postrender`。`init()` 则先加载环境扩展与后端加载器，再实例化系统、管道并逐个执行初始化。系统掌管纹理、缓冲、着色器等长生命周期资源；管道在每帧的指令构建阶段被调用。

> 来自 [`src/rendering/renderers/shared/system/AbstractRenderer.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/rendering/renderers/shared/system/AbstractRenderer.ts) 的 `init` 节选；注释为讲解补充：

```ts
public async init(options: Partial<OPTIONS> = {})
{
    const skip = options.skipExtensionImports === true ? true : options.manageImports === false;

    await loadEnvironmentExtensions(skip);

    if (!skip && this.config.loaders)
    {
        // 后端专属 system 与 pipe 在创建前异步注册，全部加载完成后再实例化
        await Promise.all(this.config.loaders.map((loader) => loader.value.load()));
    }

    this._addSystems(this.config.systems);
    this._addPipes(this.config.renderPipes, this.config.renderPipeAdaptors);

    // ... 合并默认选项后逐个初始化系统
    for (let i = 0; i < this.runners.init.items.length; i++)
    {
        await this.runners.init.items[i].init(options);
    }

    this._initOptions = options as OPTIONS;
}
```

#### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 共享基类管阶段与生命周期，具体后端只补系统、管道与适配器；`RenderPipe` 定义可复用、可校验的契约 |
| 必须维持的不变量 | 环境和后端加载器先于系统创建；根容器渲染前启用 RenderGroup；渲染事件顺序固定 |
| 防止的故障 | 具体 API 细节泄漏到场景对象、扩展注册早于系统枚举、渲染生命周期顺序颠倒 |
| 可迁移实践 | 适合多后端或可插拔渲染器；代价是接口分层与异步加载复杂度。更简单的替代是只做单一后端并直接绘制；最小契约是“资源服务先就绪，再构建按类型分派的管道” |
| 边界测试 | 注册一个自定义 `RendererLoader`，让它延迟注册一个系统，断言系统在 `init` 完成前已被加入且初始化顺序按 priority 执行 |

#### RenderGroup：指令集的复用边界

`RenderGroup` 把一棵子树包装成独立指令集，并让组根的位置、缩放、旋转与透明度作为 GPU 侧的一次变换处理。它不是“更快的 Container”，而是一个缓存边界：结构稳定时省掉重复遍历与指令重建，结构频繁变化时反而要反复重建。全景用例里的地图层适合它，逐帧增删的弹幕列表不适合。

| 触发场景 | 调用入口 | 输入 → 输出 | 失败或边界 |
| --- | --- | --- | --- |
| 每次渲染入口 | `renderer.render(stage)` | 根容器 → 自动启用 RenderGroup 后生成指令 | 每次渲染的根都会被转换；不需要手动再包一层 |
| 划出稳定子树 | `new Container({ isRenderGroup: true })` 或 `enableRenderGroup()` | 子树 → 独立指令集与 GPU 组变换 | 组与组之间不会合批；频繁增删子节点会触发重建 |
| 子树静态但代码常重绘 | `container.cacheAsTexture(true)` 或 `updateCacheTexture()` | 静态子树 → 一张缓存纹理 | 增加显存并受纹理尺寸限制；更新需显式失效，本次不展开实现 |

```mermaid
flowchart TD
  accTitle: RenderGroup 在稳定结构与变化之间如何选择路径
  A([开始渲染分组]):::entry --> B{结构已变化}:::warn
  B -->|是| C[重建指令集]:::core
  B -->|否| D[校验可渲染对象]:::core
  D --> E{需要重建}:::warn
  E -->|是| C
  E -->|否| F[增量更新数据]:::core
  C --> G[(批次数据)]:::store
  F --> G
  G --> H([执行绘制]):::ok
```

图中真正的分叉在“校验可渲染对象”之后：结构已经变化时，`_buildInstructions` 会清空并重建整组指令；结构未变化时，先调用各对象的 `validateRenderable`，只要有一个返回“需要重建”，就重新走整组重建，否则走 `_updateRenderables` 做增量更新。`structureDidChange` 归 `RenderGroup` 所有，`didViewUpdate` 归可渲染对象所有，系统只负责读取并推动状态迁移。==结构稳定走增量，结构失效退回整组重建==。

```mermaid
stateDiagram-v2
  accTitle: RenderGroup 何时整组重建
  state "指令可复用" as N0
  state "返回需重建" as N1
  state "整组退回重建" as N2
  state "精灵换批次外贴图" as N3
  state "旧指令不可复用" as N4
  state "系统标脏" as N5
  state "下一帧重新收集" as N6
  N0 --> N1 : 校验返回需重建
  N1 --> N2 : 整组退回
  N0 --> N3 : 精灵切换贴图
  N3 --> N4 : 批次纹理数组之外
  N4 --> N5 : 系统标脏
  N5 --> N6 : 下一帧重新收集
```

`validateRenderable` 返回“需要重建”时，失败并不表现为局部重绘，而是整组退回重建。精灵换到批次纹理数组之外的贴图时，旧指令不能再安全复用，系统会标脏并在下一帧重新收集。官方指南也建议把 RenderGroup 用在整体移动的大而稳定子树上，并提醒不要过度分组（[Render Groups](https://pixijs.com/8.x/guides/concepts/render-groups)）。

> 来自 [`src/scene/container/RenderGroupSystem.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/scene/container/RenderGroupSystem.ts) 的 `_updateRenderGroups` 节选；注释为讲解补充：

```ts
if (!renderGroup.structureDidChange)
{
    // 结构稳定时先校验哪些可渲染对象不能复用旧指令
    validateRenderables(renderGroup, renderPipes);
}
else
{
    clearList(renderGroup.childrenRenderablesToUpdate.list, 0);
}

updateRenderGroupTransforms(renderGroup);

if (renderGroup.structureDidChange)
{
    renderGroup.structureDidChange = false;
    this._buildInstructions(renderGroup, renderer);
}
else
{
    this._updateRenderables(renderGroup);
}

// 无论走重建还是增量，脏批次都在这里上传
renderer.renderPipes.batch.upload(renderGroup.instructionSet);
```

#### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 把“结构”（哪些对象、哪些批次）与“数据”（矩阵、颜色、顶点）分离；结构变化才重建指令 |
| 必须维持的不变量 | `structureDidChange` 为真时不得复用旧指令；组根变换走组矩阵；组之间不承诺合批 |
| 防止的故障 | 旧指令引用已删除对象、换纹理后沿用错误纹理槽、平移整棵子树时逐节点重算矩阵 |
| 可迁移实践 | 适合会整体移动的大而稳定的子树；代价是额外指令集内存与结构变更重建。更简单的替代是直接渲染普通容器；最小契约是“结构缓存有明确的失效信号，数据更新不触碰结构” |
| 边界测试 | 先让地图组平移多帧，断言没有重建；再每帧增删一个子节点，断言重建次数上升但画面仍正确，并把两组耗时对比 |

#### SpritePipe 与 Batcher：纹理槽与批次重建

`SpritePipe` 把一个 `Sprite` 翻译成可批处理对象，`BatcherPipe` 与 `Batcher` 则把多个对象合并成带纹理槽的批次。二者的职责边界是：`SpritePipe` 只处理精灵的视图数据与后端缓存，`Batcher` 只处理批次内的顶点布局、纹理索引与绘制分段，不关心业务层级。

| 触发场景 | 调用入口 | 输入 → 输出 | 失败或边界 |
| --- | --- | --- | --- |
| 精灵首次入场景 | `container.addChild(sprite)` 后渲染 | Sprite + 指令集 → `BatchableSprite` + 批次元素 | 首次渲染时按 `renderer.uid` 懒创建后端数据 |
| 精灵逐帧运动 | 修改 `x`、`y`、`rotation` 后渲染 | 视图更新标记 → 重打包顶点 | 不重建指令，只更新属性缓冲；未变化的帧不重复打包 |
| 切换精灵贴图 | 修改 `sprite.texture` 后渲染 | 新纹理 → 优先复用纹理槽，否则重建组 | 同一纹理源的不同帧可复用；新 `TextureSource` 需要重建 |
| 批次类型变化 | 渲染不同 `batcherName` 的对象 | 当前批中断 → 新批开始 | 批次中断会增加绘制调用；分母应尽量按类型聚簇 |

```mermaid
flowchart TD
  accTitle: 一个精灵如何进入批次
  A([精灵视图变化]):::entry --> B[标记视图更新]:::core
  B --> C{已有渲染器缓存}:::warn
  C -->|否| D[创建批处理对象]:::core
  C -->|是| E{纹理源在批次}:::warn
  E -->|是| F[更新顶点与槽位]:::core
  E -->|否| G[重建整组指令]:::danger
  D --> H[(批次缓冲)]:::store
  F --> H
  G --> H
```

图中“已有渲染器缓存”对应 `sprite._gpuData[this._renderer.uid]`。每个渲染器 UID 拥有自己的 `BatchableSprite`，其中保存 `transform`、`bounds`、`texture` 与所属 `_batcher`。所以同一个 `Sprite` 可以同时存在于多个渲染器的场景里，而不会把某个后端的批处理元数据直接当成全局唯一状态。

```mermaid
flowchart TD
  accTitle: 批次如何构建并上传
  N0["buildStart"]
  N1["专属批处理表"]
  N2["addToBatch"]
  N3["batcherName 变化"]
  N4["当前批"]
  N5["buildEnd"]
  N6["几何缓冲"]
  N7["upload"]
  N0 -->|"按 uid 取得"| N1
  N0 -->|"开始添加批次"| N2
  N2 -->|"名称变化时"| N3
  N3 -->|"中断当前批"| N4
  N4 -->|"切换或新建批后"| N5
  N5 -->|"写入索引与顶点"| N6
  N6 -->|"仅上传 dirty 批次"| N7
```

`BatcherPipe.buildStart` 会按 `instructionSet.uid` 取得该指令集专属的批处理表，并归还上一帧的批次；`addToBatch` 在 `batcherName` 变化时先中断当前批，再切换或新建批处理。`buildEnd` 把索引与顶点数据写入几何缓冲，`upload` 只上传 `dirty` 的批次。换言之，批次是帧内产物，跨帧复用靠指令集与批处理对象，而不是复用“上一帧的批次对象”。

> 来自 [`src/scene/sprite/SpritePipe.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/scene/sprite/SpritePipe.ts) 的 `addRenderable`、`updateRenderable` 与 `_getGpuSprite`；注释为讲解补充：

```ts
public addRenderable(sprite: Sprite, instructionSet: InstructionSet)
{
    const gpuSprite = this._getGpuSprite(sprite);

    if (sprite.didViewUpdate) this._updateBatchableSprite(sprite, gpuSprite);

    this._renderer.renderPipes.batch.addToBatch(gpuSprite, instructionSet);
}

public updateRenderable(sprite: Sprite)
{
    const gpuSprite = this._getGpuSprite(sprite);

    if (sprite.didViewUpdate) this._updateBatchableSprite(sprite, gpuSprite);

    gpuSprite._batcher.updateElement(gpuSprite);
}

private _getGpuSprite(sprite: Sprite): BatchableSprite
{
    // 后端隔离：每个 renderer 持有自己的 BatchableSprite
    return sprite._gpuData[this._renderer.uid] || this._initGPUSprite(sprite);
}
```

#### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 对象侧缓存与批次侧缓冲分离；后端数据按渲染器 UID 隔离，批次按纹理源组织 |
| 必须维持的不变量 | 一个批次只绑定同一种 `batcherName`；纹理索引必须存在于该批次的纹理数组；每个渲染器读取自己的 `_gpuData` |
| 防止的故障 | 跨后端复用一个后端对象、贴图切换后引用旧纹理槽、每帧重分配批次导致 GC 抖动 |
| 可迁移实践 | 适合大量同类对象的二维渲染；代价是状态分散在对象、管道与批次三处。更简单的替代是逐对象绘制或按对象类型直接提交；最小契约是“设备数据有设备键，批次数据有明确归属，纹理槽变更可校验” |
| 边界测试 | 用同一图集两张帧切换贴图，断言只重打包而不重建；再换一张不同源纹理，断言批次重建且最终画面使用新纹理 |

```mermaid
classDiagram
  accTitle: 渲染子系统各组件负责什么
  class N0["渲染子系统"]
  class N1["Renderer"]
  class N2["RenderGroup"]
  class N3["SpritePipe"]
  class N4["Batcher"]
  class N5["场景对象"]
  N1 ..> N0 : 管生命周期
  N2 ..> N0 : 管指令复用
  N3 ..> N0 : 管设备数据
  N4 ..> N0 : 管设备数据
  N0 ..> N5 : 保证不感知后端
```

渲染子系统的分工可以压成一句话：`Renderer` 管生命周期，`RenderGroup` 管指令复用，`SpritePipe` 与 `Batcher` 管设备数据。三者共同保证场景对象不感知后端；代价是结构变更会触发整组重建、不同组之间无法合批。迁移时保留“结构缓存、数据增量、设备隔离”三条契约，先以每帧增删子节点压测重建成本，再决定是否值得加 RenderGroup。

#### 渲染子系统：设计与实践

| 维度 | 结论 |
| --- | --- |
| 组件分工 | `Renderer` 管生命周期，`RenderGroup` 管指令缓存，`SpritePipe` 与 `Batcher` 管设备数据与批次 |
| 共同保证 | 场景对象不感知具体后端；结构未变时复用指令，结构或纹理槽越界时退回重建 |
| 设计取舍 | 用分组缓存换稳定子树的低 CPU 开销，代价是额外内存与组间不合批 |
| 可迁移实践 | 适用于整体移动的大而稳定子树；代价是结构变更会重建、纹理源切换会失效。更简单的替代是不分组直接绘制；最小契约是“结构失效信号明确、对象与设备数据分离、纹理槽可校验” |
| 边界测试 | 平移地图组多帧断言不重建；每帧增删子节点断言仍能正确重建；再分别验证同源换帧与换源贴图 |

### 资源子系统

#### Assets：别名解析、加载与缓存

`Assets` 把资源问题拆成三段：`Resolver` 决定“这个键指向哪个地址与格式”，`Loader` 决定“怎样并发加载并解析”，`Cache` 决定“成功后如何按别名取回”。它不负责场景挂载，也不负责渲染器纹理上传；这些发生在调用方创建 `Sprite` 时。

| 触发场景 | 调用入口 | 输入 → 输出 | 失败或边界 |
| --- | --- | --- | --- |
| 首次加载资源 | `await Assets.load('hero')` | 别名或地址 → 解析后的资源 | 未注册的字面地址会自动注册为别名与地址相同 |
| 一次加载多项 | `await Assets.load(['hero', 'map'])` | 键数组 → 以键为字段的对象 | 并行加载；默认任一失败即拒绝整批 |
| 失败策略 | `Assets.load(url, { strategy: 'retry', retryCount: 3 })` | 选项 → 成功资源或 `undefined` / 抛出 | `skip` 仍走成功返回路径并可能写入 `undefined`；`throw` 默认拒绝 |
| 预取非关键资源 | `Assets.backgroundLoad(urls)` | 地址数组 → 进入后台队列 | 只调度 `Loader`；`Cache` 的写入仍发生在 `Assets.load` 链路 |

```mermaid
classDiagram
  accTitle: 资源子系统的职责分解
  class Assets {
    +load(urls, options)
    -_mapLoadToResolve(results)
  }
  class Resolver {
    +add(asset) void
    +resolve(keys)
  }
  class Loader {
    +load(assets, options)
    +promiseCache
  }
  class Cache {
    +set(keys, asset) void
    +get(key)
  }
  class BackgroundLoader {
    +active boolean
  }
  class LoaderParser {
    <<interface>>
    +test(url) boolean
    +load(url) Promise~unknown~
  }
  Assets *-- Resolver
  Assets *-- Loader
  Assets o-- Cache
  Assets *-- BackgroundLoader
  Loader o-- LoaderParser
```

这张类型图强调“一个类只拥有一种可变状态”：`Resolver` 拥有别名到候选资源的表，`Loader` 拥有按 URL 去重的 Promise 缓存，`Cache` 拥有成功资源及其派生的缓存键，`BackgroundLoader` 只拥有队列与活跃标记。`LoaderParser` 是扩展点，测试与解析都在它内部完成；`Assets` 只负责把结果按解析后的键整理并写入缓存。公开文档把 `Assets` 的职责描述为解析、加载、缓存与格式检测（[Assets](https://pixijs.com/8.x/guides/components/assets)），与这里的类型分配一致。

```mermaid
flowchart TD
  accTitle: 资源加载在成功跳过与抛出时如何提交缓存
  A([Assets.load]):::entry --> B[解析资源别名]:::core
  B --> C[Loader 并发去重]:::core
  C --> D{结果状态}:::warn
  D -->|成功| E[(写入 Cache)]:::store
  D -->|跳过| F[写入 undefined]:::danger
  D -->|抛出| G[清理缓存并抛出]:::danger
  E --> H([返回资源]):::ok
  F --> H
```

图中 `Cache` 的提交点位于整批返回之后：`_loadAssetWithRetry` 先删除失败 URL 的 Promise 缓存与暂存结果，再按策略重试、跳过或抛出；`skip` 会让该 URL 以 `undefined` 走成功返回路径，于是外层仍执行 `Cache.set`，这是源码可见的语义差异。==成功后才写缓存，跳过仍走成功返回路径==。

::warning[BackgroundLoader 只调用 Loader，不写 Cache；后台加载完成后仍要经过 Assets.load 才进入缓存]

> 来自 [`src/assets/Assets.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/assets/Assets.ts) 的 `_mapLoadToResolve` 节选；注释为讲解补充：

```ts
const resolveArray = [...new Set(Object.values(resolveResults))] as ResolvedAsset[];

this._backgroundLoader.active = false;
const loadedAssets = await this.loader.load<T>(resolveArray, progressOrLoadOptions);
this._backgroundLoader.active = true;

const out: Record<string, T> = {};
resolveArray.forEach((resolveResult) =>
{
    const asset = loadedAssets[resolveResult.src];
    const keys = [resolveResult.src];
    if (resolveResult.alias) keys.push(...resolveResult.alias);

    keys.forEach((key) => { out[key] = asset; });
    Cache.set(keys, asset); // 只有 Loader 成功返回后才写缓存
});
return out;
```

#### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 解析、加载、缓存三段分离；Promise 缓存按规范化 URL 去重，资源缓存按解析后的键与别名建立索引 |
| 必须维持的不变量 | 未成功的 Promise 不得留在 Promise 缓存中；缓存写入发生在加载结果返回之后；同一 URL 只保留一个在途加载 |
| 防止的故障 | 重复下载同一资源、失败结果被长期缓存、别名与 `src` 不同步、后台队列与高优先级加载同时抢占 |
| 可迁移实践 | 适合资源格式多、需要预加载与别名管理的客户端；代价是三层状态与选项合并。更简单的替代是用 `fetch` 加一个 Map；最小契约是“规范化键去重、成功后才写缓存、失败后可重试” |
| 边界测试 | 首次让解析器抛错，断言 `Cache` 无条目且 Promise 缓存已清理；第二次成功，断言同一 URL 只产生一次成功结果，并用 `strategy: 'skip'` 单独断言返回 `undefined` 的语义 |

```mermaid
sequenceDiagram
  accTitle: 资源加载如何提交缓存
  participant N0 as "Assets.load"
  participant N1 as "Resolver"
  participant N2 as "Loader"
  participant N3 as "Cache"
  N0 ->> N1 : 发起加载
  N1 ->> N2 : 按别名解析后转交
  N2 ->> N3 : 按同一键查询
  N3 ->> N2 : 命中返回已有实例
  N3 ->> N2 : 未命中
  N2 ->> N0 : 成功返回资源
  N2 ->> N0 : 失败不提交缓存
  N0 ->> N3 : 返回后提交缓存
```

资源子系统的协作顺序是 `Resolver → Loader → Cache`，共同保证“同一键对应同一实例、失败不污染缓存、别名不重复下载”。代价是“加载成功”与“写入缓存”之间存在时间窗口，后台加载不能绕过 `Assets.load` 直接变成可查询缓存；迁移时应把缓存提交点放在成功返回之后，并用 `try/finally` 保护暂停/恢复类状态。

#### 资源子系统：设计与实践

| 维度 | 结论 |
| --- | --- |
| 组件分工 | `Resolver` 管别名与地址，`Loader` 管并发与解析，`Cache` 管成功结果，`BackgroundLoader` 管低优先级队列 |
| 共同保证 | 同一规范化 URL 共享在途 Promise；失败项清理；成功结果才进入资源缓存 |
| 设计取舍 | 用三层状态换格式选择与并发去重，代价是缓存提交时机和选项合并需要额外约定 |
| 可迁移实践 | 适用于格式多、别名多且要预加载的客户端；代价是托管并行与失败策略。更简单的替代是 `fetch` 加一个 Map；最小契约是“规范化键去重、成功提交、失败可重试、跳过可见” |
| 边界测试 | 同一 URL 并发只触发一次解析；首次失败后重试成功；`skip` 时断言返回 `undefined`，并单独确认缓存中写入的值 |

### 输入子系统

#### EventSystem 与 EventBoundary：命中测试与传播

`EventSystem` 负责把浏览器事件归一成联邦事件，并在主画布上设置当前事件根；`EventBoundary` 负责在场景树里找到目标、建立传播路径并执行捕获、目标、冒泡三个阶段。职责边界是输入与场景；它们不参与绘制，但依赖最近一次渲染留下的根容器。

| 触发场景 | 调用入口 | 输入 → 输出 | 失败或边界 |
| --- | --- | --- | --- |
| 固定对象接收点击 | 设置 `sprite.eventMode = 'static'` 并监听 `pointerdown` | 指针位置 → 命中目标与传播路径 | 首次渲染前根为空，事件被忽略 |
| 运动对象接收悬停 | `eventMode = 'dynamic'` | 指针静止时也能发现移动对象 | 每帧增加命中检查成本，静止对象不要滥用 |
| 子树不可交互或形状特殊 | `interactiveChildren = false` / `hitArea` | 跳过子树或替换几何命中 | `none` 会连同子树忽略；`hitArea` 覆盖具体对象的包围盒测试 |
| 独立场景或多画布 | `new EventBoundary(scene)` | 局部场景 → 独立命中与传播 | 多画布、多场景时应显式管理边界，不能只依赖全局根 |

```mermaid
flowchart TD
  accTitle: 指针事件如何找到目标并决定是否继续下钻
  A([原生指针事件]):::entry --> B{已有根目标}:::warn
  B -->|否| C[静默忽略]:::danger
  B -->|是| D{通过剪枝}:::warn
  D -->|否| E[跳过子树]:::warn
  D -->|是| F[逆序命中子节点]:::core
  E --> G([返回父级继续]):::ok
  F -->|未命中| G
  F -->|命中| H([目标进入传播]):::ok
```

图中“逆序命中子节点”对应从子节点列表尾部向前遍历，保证后添加、视觉上更靠前的对象先被命中。剪枝先看可见性、可渲染性与可测量性，再看 `eventMode` 与 `interactiveChildren`，然后按 `hitArea` 或效果区域判断是否整棵子树都不可能命中。命中链回到根后，事件在目标、祖先与根之间按捕获、目标、冒泡顺序传播，交互模式决定哪些节点能收到回调（[Events](https://pixijs.com/8.x/guides/components/events)）。

```mermaid
flowchart TD
  accTitle: 为何画面已画出仍点击无效
  N0["原生事件"]
  N1["lastObjectRendered"]
  N2["主画布视图"]
  N3["更新 rootTarget"]
  N4["离屏或首帧未发生"]
  N5["保留旧 rootTarget"]
  N6["其他容器"]
  N7["命中测试"]
  N0 -->|"处理事件前读取"| N1
  N1 -->|"最近渲染是主画布"| N2
  N2 -->|"设置事件根"| N3
  N1 -->|"离屏或首帧未发生"| N4
  N4 -->|"事件根不更新"| N5
  N1 -->|"最后渲染其他容器"| N6
  N6 -->|"事件根指向该容器"| N3
  N5 -->|"点击按旧根命中"| N7
  N3 -->|"点击按新根命中"| N7
```

`EventSystem` 在处理每个原生事件前，把 `rootBoundary.rootTarget` 设为 `renderer.lastObjectRendered`。这个值只在 `render` 的目标是主画布视图时更新；若只渲染到纹理，事件根不会改变，若最后渲染的是另一个容器，下一次点击会以那个容器为目标。这解释了为什么“画面已经画出来但点击无效”通常不是监听器写错，而是首帧尚未发生或根被其他离屏渲染覆盖。

> 来自 [`src/events/EventBoundary.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/events/EventBoundary.ts) 的 `_interactivePrune`；注释为讲解补充：

```ts
private _interactivePrune(container: Container): boolean
{
    // 不可见、不可渲染或不可测量时，整棵子树都不参与命中
    if (!container || !container.visible || !container.renderable || !container.measurable)
    {
        return true;
    }

    // none 不只是自己不可交互，还会阻断子树
    if (container.eventMode === 'none')
    {
        return true;
    }

    // passive 且不允许交互子节点时，同样可以整体剪枝
    if (container.eventMode === 'passive' && !container.interactiveChildren)
    {
        return true;
    }

    return false;
}
```

#### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 把 DOM 事件归一为场景事件，用根边界做命中与传播；根目标由渲染结果提供，而不是由场景树主动注册 |
| 必须维持的不变量 | `rootTarget` 必须指向当前主画布最近一次渲染的容器；剪枝条件决定子树是否可达；目标必须属于当前边界 |
| 防止的故障 | 首帧前误以为监听器失效、离屏渲染改变点击根、`none` 容器阻断子节点、动态对象静止时漏掉 hover |
| 可迁移实践 | 适合画布内 UI 与自绘命中；代价是渲染与输入的时序耦合。更简单的替代是让每个 DOM 元素自己接收事件；最小契约是“先有场景根，再有命中；剪枝规则可预测” |
| 边界测试 | 在首次 `render` 前触发 `pointerdown`，断言监听器未调用；完成首帧再触发，断言命中；再渲染到一张纹理并断言事件根没有改变 |

```mermaid
sequenceDiagram
  accTitle: 输入命中如何依赖渲染上下文
  participant N0 as "DOM"
  participant N1 as "EventSystem"
  participant N2 as "EventBoundary"
  participant N3 as "Container"
  participant N4 as "最近画布渲染"
  N0 ->> N1 : 原生输入事件
  N1 ->> N2 : 传入事件根
  N2 ->> N3 : 执行命中测试
  N3 ->> N2 : 返回命中节点
  N2 ->> N1 : 传播事件
  N4 ->> N1 : 提供渲染上下文
```

输入子系统的协作顺序是 `DOM → EventSystem → EventBoundary → Container`，共同保证“命中结果与最近一次画布渲染一致”。代价是输入不是独立系统，必须有渲染成果作为上下文；迁移到多画布或多场景时，应显式创建并切换边界，而不是假设全局只有一个根。

#### 输入子系统：设计与实践

| 维度 | 结论 |
| --- | --- |
| 组件分工 | `EventSystem` 负责 DOM 监听与根目标刷新，`EventBoundary` 负责命中、剪枝与传播 |
| 共同保证 | 命中结果与最近一次主画布渲染一致；不可见或不可交互的子树被一致剪掉 |
| 设计取舍 | 复用渲染根避免维护第二棵索引树，代价是输入依赖首帧，且多画布需要显式边界 |
| 可迁移实践 | 适用于画布内 UI 与自绘命中；代价是时序耦合。更简单的替代是让 DOM 元素自己接收事件；最小契约是“先有根目标，再有命中；剪枝规则可预测” |
| 边界测试 | 首帧前触发点击断言无回调；首帧后命中；再渲染到纹理并断言事件根未变 |

### 基础设施子系统

#### DOMAdapter 与 extensions：环境适配与扩展注册

`DOMAdapter` 抽象 PixiJS 需要的 DOM 能力，`extensions` 负责把系统、管道、资源解析器、应用插件等登记到全局表。二者共同构成“可替换运行环境”的基础，但不是每个 Application 私有的容器：适配器与扩展表都是全局状态，这个设计决定了多实例与 SSR 场景必须谨慎初始化。

| 触发场景 | 调用入口 | 输入 → 输出 | 失败或边界 |
| --- | --- | --- | --- |
| 切入 Worker 或测试环境 | `DOMAdapter.set(adapter)` | 适配器实现 → 后续 DOM 调用走新实现 | 全局生效，通常必须在创建渲染器前设置 |
| 增加系统或管道能力 | `extensions.add(MySystem)` | 带 `extension` 元数据的类 → 后续渲染器实例可用 | 模块必须被实际导入与执行，只声明类型不会注册 |
| 拆分后端包体积 | 注册 `WebGLLoader` 或 `WebGPULoader` | 加载钩子 → 渲染器初始化时动态导入并登记 | 设 `skipExtensionImports` 后不会自动加载默认扩展 |

```mermaid
flowchart TD
  accTitle: 扩展注册如何进入渲染器初始化
  A([模块导入]):::entry --> B[登记到扩展表]:::core
  B --> C{扩展类型}:::warn
  C -->|系统| D[渲染系统]:::core
  C -->|管道| E[渲染管道]:::core
  C -->|加载器| F[异步加载钩子]:::async
  D --> G[[渲染器初始化]]:::core
  E --> G
  F --> G
  G --> H([系统与管道就绪]):::ok
```

图中“模块导入”是关键前置条件：`extensions.add` 只在模块代码执行时发生，若构建工具没有导入某个扩展模块，仅靠类型或文档无法让它进入扩展表。环境加载器在渲染器初始化早期执行，先决定当前环境适配器，再等待后端加载器注册系统与管道；扩展优先级决定同一类型中的排列顺序。

```mermaid
classDiagram
  accTitle: 多个应用如何共享适配器
  class N0["Application"]
  class N1["DOMAdapter"]
  class N2["currentAdapter"]
  class N3["BrowserAdapter"]
  class N4["Web Worker"]
  class N5["Node"]
  class N6["自定义实现"]
  N0 ..> N1 : 通过 get() 访问
  N1 ..> N2 : 模块级持有
  N2 ..> N3 : 默认指向
  N2 ..> N4 : 初始化前替换
  N2 ..> N5 : 初始化前替换
  N2 ..> N6 : 初始化前替换
```

`DOMAdapter` 的实现是模块级 `currentAdapter`，默认指向 `BrowserAdapter`，通过 `get()` 与 `set()` 访问。它不是每个 Application 独立持有的对象；多个应用共享同一适配器，而切换到 Web Worker、Node 或自定义实现时必须在初始化前替换。核心代码因此无需到处传环境参数，但初始化顺序变成了使用者必须遵守的约束。

> 来自 [`src/environment/adapter.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/environment/adapter.ts) 的 `Adapter` 契约与 `DOMAdapter`；注释为讲解补充：

```ts
export interface Adapter
{
    createCanvas: (width?: number, height?: number) => ICanvas;
    createImage: () => ImageLike;
    getWebGLRenderingContext: () => typeof WebGLRenderingContext;
    getNavigator: () => { userAgent: string; gpu: GPU | null };
    fetch: (url: RequestInfo, options?: RequestInit) => Promise<Response>;
    parseXML: (xml: string) => Document;
}

let currentAdapter: Adapter = BrowserAdapter;

export const DOMAdapter = {
    get(): Adapter { return currentAdapter; },
    set(adapter: Adapter): void { currentAdapter = adapter; },
};
```

#### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 用接口收敛平台差异，用扩展表收敛模块装配；环境、系统、管道、解析器都通过同一注册机制接入 |
| 必须维持的不变量 | 适配器在创建渲染器前设置；扩展模块在目标渲染器初始化前执行；同一扩展类型内的顺序由优先级决定 |
| 防止的故障 | 核心代码直接访问 `document`、Worker 中创建 canvas 失败、按需加载模块未真正注册、测试环境误用浏览器适配器 |
| 可迁移实践 | 适合需要支持浏览器、Worker 或测试环境的核心库；代价是全局单例与初始化顺序。更简单的替代是把环境对象显式传给构造函数；最小契约是“环境能力接口稳定、注册先于实例化” |
| 边界测试 | 在未替换适配器的环境中断言 `DOMAdapter.get()` 为浏览器实现；替换为自定义适配器后创建渲染器，断言 `createCanvas` 被调用且不触碰 `document` |

基础设施子系统的共同保证是“核心逻辑不直接依赖某个宿主或某个具体模块”。代价是全局状态与执行顺序成为隐式契约；在测试、SSR 与多实例场景里，应把这些顺序写成初始化检查，而不是依赖模块导入的副作用。

#### 基础设施子系统：设计与实践

| 维度 | 结论 |
| --- | --- |
| 组件分工 | `DOMAdapter` 收敛宿主能力，`extensions` 收敛模块注册与优先级 |
| 共同保证 | 核心逻辑只依赖稳定接口；具体环境与扩展在实例化前完成装配 |
| 设计取舍 | 用全局注册表换零参数调用，代价是多实例、测试和 SSR 需要隔离全局状态与顺序 |
| 可迁移实践 | 适用于跑在浏览器、Worker 与测试环境的核心库；代价是隐式初始化顺序。更简单的替代是把环境与实现显式传参；最小契约是“能力接口稳定、注册先于实例化、可移除” |
| 边界测试 | 自定义适配器断言 `createCanvas` 被调用且不触碰 `document`；注册再移除扩展后，断言新实例不再获得该能力 |

## 核心运行链路

下面沿用全景图中的名称，从真实入口追到结果可见。启动链解释“谁先就绪”，单帧链解释“一帧如何走到绘制”，资源链解释“异步结果何时成为缓存”，输入链解释“点击为何依赖首帧”。

### 启动链路：Application 等待后端后安装插件

```mermaid
sequenceDiagram
  accTitle: 应用初始化如何等待渲染器后执行插件
  box 页面主线程
    participant U as 调用方
    participant A as Application
    participant D as autoDetectRenderer
    participant R as Renderer
    participant P as TickerPlugin
  end
  U->>A: new Application
  U->>A: await init options
  A->>D: 传入选项
  alt 有可用后端
    D->>D: 检测并动态导入
    D->>R: init options
    R-->>D: 初始化完成
    D-->>A: renderer 实例
    A->>P: init options
    P->>P: 注册低优先级渲染
    A-->>U: Promise 完成
  else 无可用后端
    D-->>A: 抛出错误
    A-->>U: init 被拒绝
  end
```

启动过程有两个同步等待点：`Application` 等待 `autoDetectRenderer`，`autoDetectRenderer` 等待所选渲染器的 `init`。插件阶段是同步的，但它依赖前一步已经给 `this.renderer` 赋值。失败时责任方在渲染器选择函数：它抛出“无可用渲染器”，Application 没有捕获，因而调用方的 `await` 会拒绝，插件不会得到执行机会。

```mermaid
flowchart TD
  accTitle: 启动链的可观察边界
  N0["启动链"]
  N1["app.canvas"]
  N2["app.renderer"]
  N3["ticker"]
  N4["具体后端的系统列表"]
  N5["renderer.name"]
  N6["扩展注册结果"]
  N0 -->|"可观察：可用"| N1
  N0 -->|"可观察：可用"| N2
  N0 -->|"可观察：已绑定渲染"| N3
  N0 -->|"不可观察"| N4
  N4 -->|"需查看"| N5
  N4 -->|"需查看"| N6
```

材料没有展示浏览器底层 GPU 进程的实现细节；这里的“页面主线程”是 PixiJS 调用与状态所在位置，WebGL、WebGPU 与 Canvas 都是宿主 API。启动链的可观察结果是 `app.canvas` 与 `app.renderer` 可用、ticker 已绑定渲染；不可观察的内部状态是具体后端的系统列表，需要看 `renderer.name` 或扩展注册结果。

> 来自 [`src/app/TickerPlugin.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/app/TickerPlugin.ts) 的 `init` 中 ticker setter 与启动段节选；注释为讲解补充：

```ts
// 更换 ticker 前先解除旧订阅，避免同一个 render 被两个 ticker 驱动
set(ticker)
{
    if (this._ticker)
    {
        this._ticker.remove(this.render, this);
    }
    this._ticker = ticker;
    if (ticker)
    {
        // 渲染排在 LOW，让业务更新先执行
        ticker.add(this.render, this, UPDATE_PRIORITY.LOW);
    }
}

// init 末尾：默认自动启动，sharedTicker 可复用全局帧循环
this._ticker = null;
this.ticker = options.sharedTicker ? Ticker.shared : new Ticker();
if (options.autoStart) this.start();
```

### 单帧链路：Ticker 到指令执行

```mermaid
sequenceDiagram
  accTitle: 单帧如何从 Ticker 走到批次执行
  box 页面主线程
    participant T as Ticker
    participant U as 业务回调
    participant A as Application
    participant R as Renderer
    participant G as RenderGroupSystem
    participant S as SpritePipe
    participant B as BatcherPipe
  end
  T->>U: update delta
  U-->>T: 更新场景属性
  T->>A: 触发 render 回调
  A->>R: render stage
  R->>R: 记录根并启用分组
  R->>G: 发出 render
  G->>G: 重建指令或增量更新
  G->>S: 校验或添加入口
  S->>B: addToBatch
  G->>B: upload 脏批次
  G->>B: execute batch
  B-->>G: 绘制返回
  G-->>R: render 返回
  R-->>A: render 返回
```

单帧链里，`Ticker` 先执行业务回调，再执行业务注册的普通优先级更新与 `Application.render`。`Renderer.render` 负责把根对象记录为最近渲染对象、启用 RenderGroup，并把控制权交给渲染生命周期的 `render` 阶段；`RenderGroupSystem` 在这个阶段决定重建还是增量，随后通过批处理管道上传并执行。

```mermaid
flowchart TD
  accTitle: 三类失败分别由谁接手
  N0["对象校验失败"]
  N1["RenderGroupSystem"]
  N2["整组重建"]
  N3["批次数据错误"]
  N4["批处理层"]
  N5["下一帧重建指令"]
  N6["业务回调抛错"]
  N7["调用方捕获"]
  N0 -->|"由它接手"| N1
  N1 -->|"执行"| N2
  N3 -->|"由它接手"| N4
  N4 -->|"下帧生成"| N5
  N6 -->|"无组件接手"| N7
```

状态提交点分布在三处：业务回调提交场景属性，`SpritePipe` 把视图变化写入 `BatchableSprite`，`BatcherPipe` 把顶点与索引写入几何缓冲。失败的接手方也在不同层：对象校验失败由 `RenderGroupSystem` 接手并整组重建；批次数据错误由批处理层在下一帧重建指令；业务回调抛错则没有组件接手，需要调用方捕获。

> 来自 [`src/app/Application.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/app/Application.ts) 的 `render` 与 [`src/rendering/renderers/shared/system/AbstractRenderer.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/rendering/renderers/shared/system/AbstractRenderer.ts) 的 `render` 节选；注释为讲解补充：

```ts
public render(): void
{
    this.renderer.render({ container: this.stage });
}

// AbstractRenderer.render 中真正进入场景渲染前的处理
if (!options.container.visible) return;

// 根容器必须成为 RenderGroup，才能拥有自己的指令集
options.container.enableRenderGroup();

this.runners.prerender.emit(options);
this.runners.renderStart.emit(options);
this.runners.render.emit(options);
this.runners.renderEnd.emit(options);
this.runners.postrender.emit(options);
```

### 资源链路：成功之后的缓存提交

```mermaid
sequenceDiagram
  accTitle: 资源加载如何解析别名并在成功后写缓存
  box 页面主线程
    participant U as 调用方
    participant A as Assets
    participant R as Resolver
    participant L as Loader
    participant P as Parser
    participant C as Cache
  end
  U->>A: load alias options
  A->>A: 未初始化则 init
  A->>R: resolve keys
  R-->>A: ResolvedAsset 列表
  A->>L: load resolved options
  L->>L: 按 URL 去重并发
  L->>P: load url data
  alt 解析成功
    P-->>L: asset
    L-->>A: 结果记录
    A->>C: set source 与别名
    A-->>U: 返回 asset
  else 失败且跳过
    P-->>L: 抛出异常
    L->>L: 记录错误并返回
    L-->>A: 结果含 undefined
    A->>C: 写入 undefined
    A-->>U: 返回 undefined
  else 失败且抛出
    P-->>L: 抛出异常
    L->>L: 清理 Promise 后按策略处理
    L-->>A: reject
    A-->>U: 抛出
  end
```

资源链的成功路径中，`Resolver` 不发起网络请求，`Loader` 不解释别名，`Cache` 也不在下载过程中写入；`Cache` 的提交点位于 `Assets` 收到整批结果之后。失败路径分成“跳过”和“抛出”：跳过仍走结果返回，所以外层会写入 `undefined`；抛出则不写缓存，并删除该 URL 的 Promise 缓存，让下一次调用可以重新尝试。

```mermaid
flowchart TD
  accTitle: retryCount 如何决定重试次数
  N0["_loadAssetWithRetry"]
  N1["retryDelay"]
  N2["retryCount"]
  N3["attempt"]
  N4["isLast 判断"]
  N5["首次尝试"]
  N6["重试"]
  N7["结束"]
  N0 -->|"开始加载"| N5
  N5 -->|"失败后自增"| N3
  N3 -->|"计算 isLast"| N4
  N2 -->|"用于 isLast 判断"| N4
  N4 -->|"isLast 为否"| N1
  N1 -->|"等待后重试"| N6
  N6 -->|"仍失败"| N3
  N4 -->|"isLast 为真"| N7
```

重试策略由 `Loader._loadAssetWithRetry` 单独实现，默认 `retryDelay` 为 250 毫秒、`retryCount` 为 3。源码里的 `attempt` 在每次失败后自增，`isLast` 用 `attempt > retryCount` 判断，因此 `retryCount: 3` 表示首次尝试加三次重试。若加载过程中调用 `Assets.load`，后台加载器会被暂停；但源码在 `_mapLoadToResolve` 中没有用 `try/finally` 包住暂停与恢复，抛出时 `active` 的恢复需要调用方或后续版本关注（`src/assets/Assets.ts`）。

> 来自 [`src/assets/loader/Loader.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/assets/loader/Loader.ts) 的 `load` 节选；注释为讲解补充：

```ts
const total = assetsToLoad.reduce((sum, asset) => sum + (asset.progressSize || 1), 0);

const promises: Promise<void>[] = assetsToLoad.map(async (asset: ResolvedAsset) =>
{
    const url = path.toAbsolute(asset.src);

    if (assets[asset.src]) return;

    // 每个资源独立进入重试封装，再由 Promise.all 一次性等待
    await this._loadAssetWithRetry(
        url,
        asset,
        { onProgress, onError, strategy, retryCount, retryDelay },
        assets
    );

    count += (asset.progressSize || 1);
    if (onProgress) onProgress(count / total);
});

await Promise.all(promises);
return singleAsset ? assets[assetsToLoad[0].src] : assets;
```

### 输入链路：最近渲染根决定可点击性

```mermaid
sequenceDiagram
  accTitle: 指针点击如何命中场景对象并触发监听
  box 页面主线程
    participant D as 画布 DOM
    participant S as EventSystem
    participant B as EventBoundary
    participant C as Container
    participant L as 监听器
  end
  D->>S: pointerdown
  S->>S: 设为最近画布渲染根
  S->>S: 归一为联邦事件
  S->>B: mapEvent
  B->>C: 从根逆序命中
  alt 命中可交互目标
    C-->>B: 传播路径
    B->>L: capture 阶段
    B->>L: 目标阶段
    B->>L: bubble 阶段
    B-->>S: 分派完成
    S-->>D: 返回
  else 未命中
    C-->>B: 无目标
    B-->>S: 直接返回
    S-->>D: 返回
  end
```

输入链的入口是浏览器原生事件，出口是场景对象上的监听器。`EventSystem` 在归一之后设置根目标，`EventBoundary` 从根目标向下命中，再沿父链建立传播路径并依次执行捕获、目标、冒泡。命中不到目标时，`EventBoundary` 直接返回，不会触发任何监听器；此时责任不在监听器，而在场景结构、交互模式或根目标。

```mermaid
flowchart TD
  accTitle: 首帧与离屏渲染的事件根
  N0["rootTarget"]
  N1["mapEvent"]
  N2["命中"]
  N3["lastObjectRendered"]
  N4["画布视图"]
  N5["渲染到纹理"]
  N6["事件根"]
  N0 -->|"为空时入口返回"| N1
  N0 -->|"有根目标才命中"| N2
  N3 -->|"目标是画布视图时更新"| N4
  N4 -->|"更新事件根"| N6
  N3 -->|"渲染到纹理时不更新"| N5
  N5 -->|"不改变事件根"| N6
```

最关键的时序缺口是首帧：`rootTarget` 为空时，`mapEvent` 入口直接返回。==没有根目标就没有命中==。另一个缺口是离屏渲染：`lastObjectRendered` 只在渲染目标是画布视图时更新，渲染到纹理不会改变事件根。材料未说明多画布并存的完整官方方案；源码注释也把“事件系统处理多个 canvas”列为待解问题，因此多画布应把事件边界当作显式资源来设计。

> 来自 [`src/events/EventSystem.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/events/EventSystem.ts) 的 `_onPointerDown` 与 [`src/events/EventBoundary.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/events/EventBoundary.ts) 的 `mapEvent` 节选；注释为讲解补充：

```ts
// EventSystem 的每个 DOM handler 在 mapEvent 前刷新根目标
this.rootBoundary.rootTarget = this.renderer.lastObjectRendered;

const events = this._normalizeToPointerData(nativeEvent);
for (let i = 0, j = events.length; i < j; i++)
{
    const federatedEvent = this._bootstrapEvent(this._rootPointerEvent, events[i]);
    this.rootBoundary.mapEvent(federatedEvent);
}

// EventBoundary.mapEvent：没有根目标时静默丢弃
public mapEvent(e: FederatedEvent): void
{
    if (!this.rootTarget) return;
    // ... 继续按事件类型调用映射器
}
```

## 关键机制与设计取舍

下面四项机制都围绕同一个问题：如何在“只更新变化部分”与“保持结果正确”之间划出可验证的边界。每项先给图，再给源码与取舍。

### 机制：RenderGroup 的结构缓存与失效

RenderGroup 的收益来自指令集复用，风险也来自复用：一旦组内对象集合、批次划分或纹理槽发生变化，旧指令就不能继续使用。读图目标是看清三种状态之间的迁移，以及哪条路径必须退回重建。

```mermaid
stateDiagram-v2
  accTitle: RenderGroup 指令集状态
  [*] --> 结构脏
  结构脏 --> 稳定: 构建完成
  稳定 --> 稳定: 仅根变换
  稳定 --> 更新中: 视图变化
  更新中 --> 稳定: 顶点打包
  稳定 --> 结构脏: 子节点增删
  稳定 --> 结构脏: 纹理越界
  稳定 --> 结构脏: 校验失败
  结构脏 --> 结构脏: 持续变更
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 结构脏 | 子节点增删、纹理越界、校验要求重建 | 下一次渲染必须重新收集并生成指令 | 把多次增删合并到同一帧后提交；避免每帧改结构 |
| 稳定 | 无结构变化 | 复用指令集，只更新组变换与必要数据 | 平移、缩放、旋转组根；动画子对象自身的矩阵 |
| 更新中 | 子对象视图属性变化、纹理槽仍在批次内 | 只重打包顶点，不重建整组指令 | 保持对象数量、批次类型与纹理源稳定 |

这张图把“结构”和“数据”分开：`稳定 → 稳定` 的根变换只改组矩阵，`稳定 → 更新中` 的子对象变化只改顶点，`稳定 → 结构脏` 才是真正的结构失效。源码通过 `RenderGroup.structureDidChange` 与 `RenderGroupSystem.validateRenderables` 实现这条边界；后者只要发现一个对象不能复用旧批次，就把整组推回重建。

> 来自 [`src/scene/container/Container.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/scene/container/Container.ts) 的 `enableRenderGroup` 节选；注释为讲解补充：

```ts
public enableRenderGroup(): void
{
    if (this.renderGroup) return;

    const parentRenderGroup = this.parentRenderGroup;
    parentRenderGroup?.removeChild(this);

    this.renderGroup = BigPool.get(RenderGroup, this);

    // 组根的变换交给 GPU，子节点的 groupTransform 不再累积根矩阵
    this.groupTransform = Matrix.IDENTITY;

    parentRenderGroup?.addChild(this);
    this._updateIsSimple();
}
```

```mermaid
flowchart TD
  accTitle: RenderGroup 何时复用与重建
  N0["RenderGroup"]
  N1["structureDidChange"]
  N2["addChild"]
  N3["enableRenderGroup"]
  N4["复用"]
  N5["重建"]
  N0 -->|"检查"| N1
  N2 -->|"置真"| N1
  N3 -->|"先摘除再挂回"| N0
  N1 -->|"为假时复用"| N4
  N1 -->|"为真时重建"| N5
```

这个机制的设计取舍很明确：用“结构稳定时复用”换“结构变化时重建”，用“组间不合批”换“组根变换只算一次”。它适合地图、HUD 这类大而稳定的子树；读取或写入频繁变化的列表不应按子节点数量切组。源码中 `enableRenderGroup` 先摘除再挂回，`addChild` 会把 `structureDidChange` 置真，这也是结构变化会立刻失效的原因。

### 机制：批处理纹理槽与整组重建

Sprite 的贴图切换是“只更新数据”还是“重建指令”，取决于纹理源是否已经在该批次的纹理数组中。读图目标是看清 `_gpuData`、`BatchableSprite` 与批次纹理槽三者的关系。

```mermaid
flowchart TD
  accTitle: 纹理切换何时只更新顶点何时重建批次
  A([精灵换贴图]):::entry --> B[标记视图更新]:::core
  B --> C{同一渲染器缓存}:::warn
  C -->|否| D[新建批处理对象]:::core
  C -->|是| E{纹理源已在批次}:::warn
  E -->|是| F[替换纹理槽并重打包]:::core
  E -->|否| G[整组指令重建]:::danger
  D --> H[(进入渲染器批次)]:::store
  F --> H
  G --> H
```

`SpritePipe.validateRenderable` 的返回值是“是否需要重建”。它调用 `Batcher.checkAndUpdateTexture`，后者用 `texture._source.uid` 在 `_batch.textures.ids` 中查槽位；找到就写入 `_textureId` 与 `texture` 并返回 `true`，找不到则返回 `false`，于是 `SpritePipe` 返回 `true`，触发该 RenderGroup 整组重建。==同一纹理源只改数据，新纹理源让整组失效==。注意索引 0 是合法纹理槽，所以判空写作 `!textureId && textureId !== 0`。

> 来自 [`src/scene/sprite/SpritePipe.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/scene/sprite/SpritePipe.ts) 与 [`src/rendering/batcher/shared/Batcher.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/rendering/batcher/shared/Batcher.ts) 的校验路径；注释为讲解补充：

```ts
public validateRenderable(sprite: Sprite): boolean
{
    const gpuSprite = this._getGpuSprite(sprite);

    // 返回 true 表示“旧指令不可复用”，RenderGroup 将整组重建
    return !gpuSprite._batcher.checkAndUpdateTexture(gpuSprite, sprite._texture);
}

public checkAndUpdateTexture(batchableObject: BatchableElement, texture: Texture): boolean
{
    const textureId = batchableObject._batch.textures.ids[texture._source.uid];

    // 索引 0 是合法槽位，不能只用真值判断
    if (!textureId && textureId !== 0) return false;

    batchableObject._textureId = textureId;
    batchableObject.texture = texture;

    return true;
}
```

```mermaid
flowchart TD
  accTitle: Batcher 换帧与换图集
  N0["Batcher"]
  N1["同一图集"]
  N2["改纹理坐标与槽位"]
  N3["新图集"]
  N4["组失效"]
  N5["同源换帧"]
  N6["不同源换图"]
  N0 -->|"同一图集"| N1
  N0 -->|"新图集"| N3
  N1 -->|"只改坐标与槽位"| N2
  N3 -->|"组失效"| N4
  N5 -->|"覆盖同一图集"| N1
  N6 -->|"覆盖新图集"| N3
```

这个机制的取舍是“尽量增量、必要时整组重建”：同一图集内换帧只改纹理坐标与槽位，新图集才让组失效。它把批次约束集中在 `Batcher.checkAndUpdateTexture`，避免 `SpritePipe` 自己维护一份纹理索引；代价是批次边界会向上影响整组，且批次的纹理数组必须仍然有效。迁移时应把“纹理源 ID 查槽位”作为验证入口，并用同一源换帧、不同源换图两类输入覆盖。

### 机制：后端选择的两种 preference 语义

`preference` 是字符串还是数组，决定了“回退”还是“白名单”。读图目标是区分默认顺序、单值回退与数组排除，并标出初始化失败不会继续回退的边界。

```mermaid
flowchart TD
  accTitle: preference 字符串与数组的不同回退语义
  A([自动选择后端]):::entry --> B{偏好参数类型}:::warn
  B -->|字符串| C[首选后接默认顺序]:::core
  B -->|数组| D[仅尝试列出后端]:::core
  B -->|未设置| E[按默认顺序尝试]:::core
  C --> F{支持并导入成功}:::warn
  D --> F
  E --> F
  F -->|是| G([初始化所选渲染器]):::ok
  F -->|否| H[抛出无可用错误]:::danger
```

选择循环只做能力检测与动态导入，真正的 `renderer.init` 在循环之外。因此“检测失败”会继续尝试下一个候选，“选中后初始化失败”会直接把异常抛出，不会换到下一个后端。默认顺序是 WebGL、WebGPU、Canvas；单字符串会把首选放在最前，再接默认顺序；数组只尝试列出的后端，未列出的类型等于被排除。

> 来自 [`src/rendering/renderers/autoDetectRenderer.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/rendering/renderers/autoDetectRenderer.ts) 的选择循环节选；注释为讲解补充：

```ts
for (let i = 0; i < preferredOrder.length; i++)
{
    const rendererType = preferredOrder[i];

    if (rendererType === 'webgpu' && (await isWebGPUSupported()))
    {
        const { WebGPURenderer } = await import('./gpu/WebGPURenderer');
        RendererClass = WebGPURenderer;
        finalOptions = { ...options, ...options.webgpu };
        break;
    }

    // webgl 与 canvas 分支同样先检测、再动态导入，此处省略重复分支
}

if (!RendererClass) throw new Error('No available renderer for the current environment');

// 初始化在循环外；这里失败不会自动回退到下一个候选
const renderer = new RendererClass();
await renderer.init(finalOptions);
return renderer;
```

::warning[preference 只影响候选顺序；选中后 init 失败不会回退到下一个后端]

这个机制用按需加载换取更小的初始包。官方把 WebGL 标为推荐、WebGPU 与 Canvas 标为实验性，并提醒 WebGPU 不保证更快（[Rendering 文档](https://pixijs.com/8.x/guides/components/renderers)、[v8 发布文](https://pixijs.com/blog/pixi-v8-launches)）。严格限制候选用数组；接受默认回退用字符串，并单独处理 `init` 失败。

### 机制：单资源重试与缓存提交

重试不是“再调用一次加载函数”，而是围绕 Promise 缓存的一组状态迁移：失败必须清理缓存，成功必须保留结果，跳过则走另一条返回路径。读图目标是看清 `retry`、`skip`、`throw` 三种策略在哪一步分叉。

```mermaid
stateDiagram-v2
  accTitle: Loader 单资源重试状态
  [*] --> 待加载
  待加载 --> 加载中: 创建缓存
  加载中 --> 已成功: 解析完成
  加载中 --> 已失败: 抛出异常
  已失败 --> 清理缓存: 清失败项
  清理缓存 --> 加载中: 可重试
  清理缓存 --> 已跳过: 跳过
  清理缓存 --> 已失败终态: 抛出或耗尽
  已成功 --> [*]
  已跳过 --> [*]
  已失败终态 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待加载 | 首次请求该 URL | 创建或复用 `promiseCache[url]` | 等待同一 Promise 的所有调用方 |
| 加载中 | 解析器执行中 | 同 URL 并发调用共享 Promise | 不重复发起请求；无内建取消 |
| 已成功 | 解析器返回资源 | Promise 留在缓存，供后续复用 | 可继续使用，直到卸载或重置 |
| 已失败 | 解析器抛出异常 | 删除 Promise 与暂存结果 | 由策略决定重试、跳过或抛出 |
| 清理缓存 | 删除失败项的 Promise 与暂存结果 | 新请求不会命中旧失败 Promise | 由 `retry`、`skip`、`throw` 决定去向 |
| 已跳过 | `strategy` 为 `skip` | 返回 `undefined`，外层可能写入缓存 | 调用方检查 `undefined`，不要把失败当成功 |
| 已失败终态 | `throw` 或重试耗尽 | 包裹错误并保留原堆栈 | 由调用方处理错误与降级 |

重试次数与延迟由 `LoadOptions` 控制。源码没有在 `promiseCache` 上做“取消”或“超时”；如果底层解析器一直挂起，等待方也会一直等待。另一个边界是并发失败：多个调用方共享同一个 Promise，失败后它们都可能进入清理与重试路径，从而互相删除对方刚创建的 Promise。源码当前没有引用计数或互斥锁，这一点在多处并发重试时应特别小心。

> 来自 [`src/assets/loader/Loader.ts`](https://github.com/pixijs/pixijs/blob/faa85b9db4656c4cfcca7ad21a2d0049b18ff85b/src/assets/loader/Loader.ts) 的 `_loadAssetWithRetry`；注释为讲解补充：

```ts
while (true)
{
    try
    {
        if (!this.promiseCache[url])
        {
            this.promiseCache[url] = this._getLoadPromiseAndParser(url, asset);
        }

        assets[asset.src] = await this.promiseCache[url].promise as T;
        return;
    }
    catch (e)
    {
        // 失败项不得留在 Promise 缓存里，否则下一次无法重试
        delete this.promiseCache[url];
        delete assets[asset.src];

        attempt++;
        const isLast = strategy !== 'retry' || attempt > retryCount;

        if (strategy === 'retry' && !isLast)
        {
            if (onError) onError(e as Error, asset);
            await new Promise((r) => setTimeout(r, retryDelay));
            continue;
        }

        if (strategy === 'skip')
        {
            if (onError) onError(e as Error, asset);
            return;
        }

        // throw 或 retry 耗尽：保留原堆栈并抛出
        if (onError) onError(e as Error, asset);
        throw new Error(`[Loader.load] Failed to load ${url}.\n${e}`, { cause: e });
    }
}
```

```mermaid
flowchart TD
  accTitle: 缓存去重的收益与代价
  N0["调用者"]
  N1["缓存去重"]
  N2["共享结果"]
  N3["取消能力缺失"]
  N4["并发失败"]
  N5["清理互相覆盖"]
  N6["可重复资源"]
  N7["请求上下文 API"]
  N0 -->|"发起资源请求"| N1
  N1 -->|"共享结果"| N2
  N1 -->|"代价"| N3
  N1 -->|"并发时"| N4
  N4 -->|"可能互相覆盖"| N5
  N6 -->|"适用"| N1
  N7 -->|"不适用"| N1
```

这个机制用缓存去重换取并发调用者共享结果，代价是取消能力缺失、并发失败清理可能互相覆盖。它适合图片、字体与图集等可重复资源，不适合依赖请求上下文的 API。迁移时保留“失败清理、成功保留、策略分支显式”三条契约，并测试并发失败后重试。

## 实践建议与设计启示

### 最小接入：从安装到可交互首帧

```mermaid
flowchart TD
  accTitle: 最小接入的依赖顺序
  N0["canvas"]
  N1["渲染器"]
  N2["纹理"]
  N3["场景"]
  N4["监听器"]
  N5["首帧"]
  N0 -->|"先具备后加载纹理"| N2
  N1 -->|"先具备后加载纹理"| N2
  N2 -->|"再挂场景"| N3
  N0 -->|"监听器可以早挂"| N4
  N4 -->|"首帧后命中生效"| N5
```

接入顺序由依赖决定：先有 canvas 与渲染器，再加载纹理，再挂场景与监听器；事件监听器可以早挂，但命中需要首帧完成后才生效。

```mermaid
flowchart TD
  accTitle: 从安装到可交互画面的最小接入
  A([安装依赖]):::entry --> B[创建应用实例]:::core
  B --> C[等待初始化选后端]:::core
  C --> D[挂载输出画布]:::core
  D --> E[加载首张纹理]:::async
  E --> F[创建精灵并挂载]:::core
  F --> G[设置交互并监听]:::core
  G --> H([首帧渲染后可交互]):::ok
```

下面是最小可运行示例的骨架，假设站点公共目录存在 `map.png`。它使用默认后端选择，并显式把地图与 HUD 分成两个 RenderGroup；点击发生在首帧之后，因为 `Application` 默认会自动启动 ticker。

```ts
import { Application, Assets, Container, Sprite, Texture } from 'pixi.js';

const app = new Application();
// 默认自动启动 ticker；需要手动控制时传 autoStart: false
await app.init({ width: 960, height: 540, backgroundColor: 0x0b1220 });

const world = new Container({ isRenderGroup: true });
const hud = new Container({ isRenderGroup: true });
app.stage.addChild(world, hud);

const texture = await Assets.load<Texture>('map.png');
const marker = new Sprite(texture);
marker.eventMode = 'static'; // 只有可交互对象会进入命中目标
marker.cursor = 'pointer';
marker.on('pointerdown', () => console.log('marker', marker.x, marker.y));
world.addChild(marker);

const panel = new Sprite(Texture.WHITE);
panel.width = 180;
panel.height = 32;
panel.tint = 0x1e293b;
hud.addChild(panel);

// 画布必须先进入 DOM，指针事件才有可监听的目标
document.body.appendChild(app.canvas);
```

::success[按此顺序完成后首帧已渲染，点击标记会输出坐标]

### 运行边界：状态在谁的内存里

运行边界不是独立服务：默认路径全部落在页面主线程，GPU 资源由浏览器图形 API 管理，PixiJS 只保存 JavaScript 对象与设备句柄。

```mermaid
flowchart TD
  accTitle: 运行边界与资源归属
  subgraph Page[页面主线程]
    A[应用实例]:::core
    B[场景树与资源]:::store
    C[画布元素]:::entry
  end
  subgraph Api[浏览器图形API]
    D[图形 API]:::external
  end
  subgraph Device[图形设备]
    E[(纹理与缓冲区)]:::store
  end
  A --> B
  A --> C
  C --> D
  D --> E
```

这里没有加 Web Worker 节点，因为默认的浏览器路径不在 Worker 中运行；若要使用 Worker 或离屏 canvas，需要替换 `DOMAdapter` 并确认 `OffscreenCanvas`、渲染器与事件绑定都满足目标环境。这个边界也决定了销毁责任：场景对象、纹理与渲染器各自有 `destroy` 或 `unload`，宿主页面的 DOM 与浏览器上下文则由调用方管理。

### 选型决策：默认、WebGPU 与 Canvas

```mermaid
flowchart TD
  accTitle: 选型如何确定回退与白名单
  N0["兼容性约束"]
  N1["实验性后端"]
  N2["preference"]
  N3["单值回退"]
  N4["数组白名单"]
  N5["初始化失败"]
  N6["不再回退"]
  N0 -->|"再看接受度"| N1
  N1 -->|"据此选择"| N2
  N2 -->|"单值"| N3
  N2 -->|"数组"| N4
  N2 -->|"失败时"| N5
  N5 -->|"不再回退"| N6
```

选型先看兼容性约束，再看是否愿意接受实验性后端。`preference` 的语义已在源码中固定：单值回退，数组白名单；初始化失败不会再回退。

```mermaid
flowchart TD
  accTitle: 渲染后端如何按目标与兼容性选择
  A([目标环境]):::entry --> B{需要最广兼容}:::warn
  B -->|是| C[优先稳妥后端]:::ok
  B -->|否| D{接受新后端实验性}:::warn
  D -->|是| E[新后端优先验证]:::ok
  D -->|否| F{需要无显卡降级}:::warn
  F -->|是| G[二维兜底核对功能]:::warn
  F -->|否| H[保持稳妥后端]:::ok
```

如果目标是生产兼容性，保持默认的 WebGL 最稳；如果目标浏览器明确支持 WebGPU、且团队愿意验证设备差异，可用字符串让 WebGPU 优先并保留默认回退；如果必须限制到某些后端，用数组，但要知道数组同时排除了未列出的类型。Canvas 适合作为无 GPU 时的降级，但官方把它标为实验性、功能面更窄，不能假设它与 WebGL/WebGPU 完全等价。切换前先记录 `renderer.name`，并在目标设备上观察初始化失败、设备丢失或功能缺失等现象，再决定是否保留该后端。

### 排障路径：先分症状，再查边界

```mermaid
flowchart TD
  accTitle: 排障如何逐层缩小
  N0["画布可见性"]
  N1["初始化与首帧"]
  N2["交互模式"]
  N3["性能结构"]
  N4["渲染组或批处理"]
  N0 -->|"先查"| N1
  N1 -->|"再查"| N2
  N2 -->|"逐层缩小"| N3
  N0 -->|"不要一上来改"| N4
```

排障从“画布可见性 → 初始化与首帧 → 交互模式 → 性能结构”逐层缩小；不要一上来改渲染组或批处理。

```mermaid
flowchart TD
  accTitle: 按症状定位 PixiJS 集成问题
  A([画面空白或点击无效]):::entry --> B{画布已挂载可见}:::warn
  B -->|否| C[检查挂载与尺寸]:::danger
  B -->|是| D{初始化与首帧完成}:::warn
  D -->|否| E[等待初始化查异常]:::danger
  D -->|是| F{帧率下降或卡顿}:::warn
  F -->|是| G[检查分组与批次]:::danger
  F -->|否| H[检查交互与根目标]:::danger
```

画面空白先查 canvas 是否挂载可见与尺寸是否为零；canvas 可见但没有画面，下一步查 `app.init` 是否被等待、ticker 是否启动、业务回调是否抛错；画面有但点击无效，下一步查首次主画布渲染是否发生、目标是否 `static` 或 `dynamic`、祖先是否 `none` 或 `interactiveChildren: false`；帧率下降则查 RenderGroup 子节点是否每帧增删、是否在批次间频繁切换纹理源，而不是先怀疑 GPU。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 后端初始化可能异步，且要按需加载 | 依赖完成后再注册观察者，初始化保持单次 Promise | 框架封装中处理重复挂载与卸载；把 `app.renderer` 视为就绪后才存在的资源 | 让初始化拒绝，断言插件未执行、后续挂载可重试 |
| 场景结构稳定时复用指令，结构变化时重建 | 结构缓存必须显式失效；组根变换与子对象数据分开 | 不为每帧增删的列表加 RenderGroup；多摄像机场景把分组放在大层而非每个实体 | 平移多帧断言不重建；每帧增删断言重建次数上升但画面正确 |
| 批次按纹理源组织，后端数据按渲染器隔离 | 设备键隔离缓存；纹理槽变化要校验后才复用 | 多 canvas 或多 GPU 上下文时，设备键不能只用一个全局 ID；跨源切换要准备重建 | 同源换帧断言不重建；换源断言重建且纹理正确 |
| 资源解析、加载、缓存三段分离 | 去重键规范化；成功后才写缓存；失败可重试 | 接入 AbortSignal 或超时；暂停/恢复状态用 `try/finally` 保护；区分 `skip` 的 `undefined` 与成功资源 | 同一 URL 并发只加载一次；首个失败后成功；`skip` 返回值单独断言 |
| 输入根来自最近一次主画布渲染 | 先有渲染结果，再做命中；剪枝规则可预测 | 多画布显式管理 `EventBoundary` 与根目标；离屏渲染不要污染事件根 | 首帧前点击无效；首帧后点击有效；渲染到纹理不改变根 |
| 环境与扩展是全局注册表 | 环境接口先设置，扩展先注册，再实例化 | SSR、多实例、测试之间隔离适配器与扩展；不要依赖模块导入的隐式副作用 | 替换适配器后断言不触碰 `document`；单独注册/移除扩展后实例化 |

## 参考来源

### 相关高星 GitHub 仓库

- [pixijs/pixi-react](https://github.com/pixijs/pixi-react)：把 PixiJS v8 的 Application、场景对象与 `extend` 组件目录接入 React，适合对照“声明式框架如何包装命令式渲染器”的边界。
- [pixijs/filters](https://github.com/pixijs/filters)：PixiJS 的社区滤镜集合，可对照自定义渲染流程如何作为扩展接入渲染器与管道体系。
- [pixijs-userland/pixi-viewport](https://github.com/pixijs-userland/pixi-viewport)：PixiJS 的视口与 2D 相机实现，可对照相机变换、事件交互与场景裁剪在真实库中的组合方式；升级引入前需自行确认与 v8 的兼容性。

### 相关深度文章与官方资料

- [PixiJS Architecture](https://pixijs.com/8.x/guides/concepts/architecture)：官方组件图与扩展类型清单，帮助核对 Renderer、Container、Assets、Ticker 与扩展系统的职责边界。
- [PixiJS Render Groups](https://pixijs.com/8.x/guides/concepts/render-groups)：解释 RenderGroup 的 GPU 变换、结构稳定时复用指令，以及“不要过度使用”的性能约束。
- [PixiJS Rendering](https://pixijs.com/8.x/guides/components/renderers)：核对 WebGL、WebGPU、Canvas 的状态与自动选择契约，以及渲染目标、销毁与设备恢复的限制。
- [PixiJS Assets](https://pixijs.com/8.x/guides/components/assets)：核对别名加载、并发缓存、重试选项与后台加载的公开语义。
- [PixiJS Events](https://pixijs.com/8.x/guides/components/events)：核对事件模式、`interactiveChildren`、`hitArea` 与捕获阶段的公开行为。
- [PixiJS v8 Beta](https://pixijs.com/blog/pixi-v8-beta)：作者对 v7 到 v8 渲染循环、指令复用与上传阶段的架构说明，适合理解“只更新变化部分”的由来。
- [PixiJS v8 Launches](https://pixijs.com/blog/pixi-v8-launches)：v8 发布文，包含异步渲染器初始化、RenderGroup 与 WebGPU 定位，以及官方公布的场景对比数据。
