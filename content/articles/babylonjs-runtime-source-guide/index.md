---
slug: babylonjs-runtime-source-guide
title: Babylon.js 运行时源码导读：Scene、Engine 与可恢复渲染链路
summary: 从浏览器运行边界出发，拆解 Babylon.js 的场景调度、图形后端、资源加载、输入组合、FrameGraph 与 WebGPU 设备丢失恢复。
topics:
- open-source
tags:
- architecture
- webgpu
- webgl2
- typescript
- runtime
language: zh
status: published
access: free
published_at: 2026-12-26
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/babylonjs/babylon.js
  references:
  - https://deepwiki.com/babylonjs/babylon.js
  generated_at: 2026-12-26T02:12:10.656Z
---

## 核心结论

- **Scene 管世界，Engine 管设备。** `Scene` 汇聚节点、相机、材质与动画，`AbstractEngine` 负责帧心跳、GPU 上下文与资源缓存；每帧通过 `scene.render()` 会合。==渲染不是请求响应，而是把同一帧的状态提交给 GPU==。
- **加载协议与格式解析分离。** Core 定义 `SceneLoader` 协议和注册表，格式包提供插件实现；`AssetContainer` 把“资产归属”与“是否加入场景”分开。==加载失败也必须释放 pending 令牌==，否则 ::warning[令牌泄漏会让场景永远不就绪]。
- **观察者可以改写帧内状态。** 相机、输出目标与渲染路径都能在回调中被替换，因此 Scene 在绘制前要 settle 目标，并对相机切换做有界重校验。
- **WebGPU 恢复靠世代与所有权隔离。** `_initGeneration`、`_lostDevices` 和单个 `_contextLostRecovery` 阻止旧设备事件覆盖新设备；恢复重建的是 GPU 资源，不自动恢复业务状态。

## 背景

Babylon.js 是跨 WebGL 与 WebGPU 的浏览器 3D 引擎，核心运行时位于 `packages/dev/core`。

仓库还包含 `packages/dev/loaders` 加载器、`packages/dev/gui`、`packages/dev/serializers`，以及 Playground、Viewer、Sandbox 和编辑器。

本文聚焦浏览器端运行核心，依据 `master` 提交 `0eaa817`（2026-12-25，`@babylonjs/core` 9.40.0）核对源码；GUI、序列化器与工具产品只在边界处提及。

运行时的硬约束来自浏览器：所有 JS 逻辑在同一个标签页内共享主线程与帧源，GPU 资源通过 WebGL 或 WebGPU 上下文创建；模型、贴图与 WASM 编译器由外部 HTTP 服务提供。`Scene`、`Engine`、`Loaders` 之间没有独立进程，所谓“边界”主要是模块、对象所有权与异步生命周期边界。

仓库外围包沿一条单向依赖消费核心：GUI 把控件绘制到纹理或网格，serializers 读取场景对象导出格式，工具产品提供编辑与预览界面。它们不改变核心运行时模型，因此本文只在系统全景中标注其位置，不展开逐文件导读。

文中源码摘录保留原标识符与行为，中文注释为讲解补充或译文；标为“节选/简化”的片段不应直接当作完整文件。

## 系统全景

### 典型用例：一次可恢复的模型浏览

设想一个产品详情页：浏览器加载一个 `.glb` 模型，用户用鼠标环绕观察，页面以 60 fps 渲染；若 WebGPU 设备丢失，页面应暂停绘制、尝试重建资源，并在恢复后继续显示。应用要得到的结果不是一次 HTTP 响应，而是“画布上持续可见、交互可响应、资源可释放”的运行态。

这个用例把约束暴露得很清楚：场景状态必须跨帧保存；资源加载是异步的，且可能失败；渲染回调可以被用户代码改写；GPU 设备可能在任意帧丢失。下面的组件总图按“状态、设备、编排、扩展、外部资源”分层，箭头指向依赖或写入方向。

### 分层组件图

```mermaid
flowchart TD
    accTitle: Babylon.js 浏览器运行时组件总览
    subgraph Browser[浏览器标签页]
        subgraph App[应用层]
            A([浏览器应用]):::entry
        end
        subgraph Runtime[运行时核心]
            S[Scene 场景图]:::core
            E[图形引擎]:::core
            R[渲染编排]:::core
            I[输入与相机]:::core
        end
        subgraph Ext[可选扩展]
            L[格式加载器]:::core
        end
    end
    subgraph Out[外部边界]
        G[WebGL 与 WebGPU]:::external
        F[/模型与贴图地址/]:::external
    end
    A --> S
    A --> E
    A --> L
    S --> E
    S --> R
    R --> E
    I --> S
    L --> S
    L --> F
    E --> G
```

图中最关键的依赖是 `Scene -> 图形引擎` 与 `RenderingManager -> 图形引擎`：前者持有每帧世界状态，后者把状态翻译成绘制调用。`Loaders` 从外部取数据，再把资产写回 `Scene`；它不被 `Scene` 反向依赖，所以移除某个格式包不会改变核心渲染路径。

`输入与相机` 只改写相机对象，不直接触碰 GPU；`渲染编排` 只消费相机、网格与材质，不拥有世界状态。这样的分工让同一套场景对象可以在 WebGL、WebGPU 与 `NullEngine` 上运行，也让测试可以绕过真实画布。

### 系统全景的最小组合

`Scene` 的构造函数把 engine 注入运行时，并立即建立 `RenderingManager` 与输入挂载。以下节选展示“场景不创建后端、只接收后端”的所有权关系，注释为讲解补充。

```ts
// packages/dev/core/src/scene.pure.ts · Scene 构造函数
constructor(engine: AbstractEngine, options?: SceneOptions) {
    // 场景只接收后端，不负责创建 WebGL 或 WebGPU 上下文
    this.activeCameras = [] as Camera[];
    this._uniqueId = this.getUniqueId();

    const fullOptions = {
        useGeometryUniqueIdsMap: true,
        useMaterialMeshMap: true,
        useClonedMeshMap: true,
        virtual: false,
        defaultCameraLayerMask: 0x0fffffff,
        defaultRenderableLayerMask: 0x0fffffff,
        ...options,
    };

    engine = this._engine = engine || EngineStore.LastCreatedEngine;
    if (fullOptions.virtual) {
        engine._virtualScenes.push(this);
    } else {
        EngineStore._LastCreatedScene = this;
        engine.scenes.push(this);
    }

    // 渲染编排与场景同时建立，后续 render 只调用这个管理器
    this._renderingManager = new RenderingManager(this);

    if (IsWindowObjectExist()) {
        // 有 DOM 时才挂载输入；NullEngine 测试可以走无 DOM 路径
        this.attachControl();
    }
    // 其余初始化省略：默认图层掩码、图像处理配置、UBO 等
}
```

### 组件与职责映射

| 子系统 | 组件 | 主要功能 | 调用方 | 接口与输入输出 | 依赖方向 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 场景与图形运行时 | `Scene`、`AbstractEngine`、`EngineFactory` | 汇聚世界状态，驱动帧循环，选择图形后端 | 应用、渲染编排、输入 | `Scene.render()`、`CreateAsync()`；相机与场景对象进，绘制调用与 Observable 出 | `Scene -> AbstractEngine`；`RenderingManager -> AbstractEngine` | 节点、相机、动画、帧号；GPU 上下文与缓存 | `packages/dev/core/src/scene.pure.ts`、`Engines/abstractEngine.pure.ts`、`Engines/engineFactory.ts` |
| 资源加载 | `SceneLoader`、插件适配器、`AssetContainer` | 注册与选择插件，读取数据，管理资产集合 | 应用、SceneLoader API | `LoadAssetContainerAsync()`、`RegisterSceneLoaderPlugin()`；URL、File 或 buffer 进，容器与场景对象出 | 加载器 -> Core API；Core 不依赖格式包 | pending 令牌、加载插件名、容器内资产 | `Loading/sceneLoader.ts`、`assetContainer.ts` |
| 输入与相机 | `InputManager`、`CameraInputsManager`、`ICameraInput` | 把 DOM 输入收集为短期状态，在相机更新时消费 | 应用、相机 | `Camera.attachControl()`、`inputs.add()`；键盘、指针、触屏事件进，相机运动出 | `InputManager -> Scene Observable`；`ICameraInput -> Camera` | 按键集合、指针捕获、观察者订阅 | `Inputs/scene.inputManager.ts`、`Cameras/cameraInputsManager.ts` |
| 渲染编排 | `RenderingManager`、`RenderingGroup`、`FrameGraph` | 分组排序子网格，组织渲染目标与可替换帧图 | Scene、RenderTargetTexture | `dispatch()`、`render()`、`buildAsync()`；活动网格与任务进，draw 与渲染纹理出 | `Scene -> RenderingManager`；`FrameGraph -> Engine` | 渲染队列、渲染组、帧图纹理 | `Rendering/renderingManager.ts`、`FrameGraph/frameGraph.ts` |
| 设备恢复 | `WebGPUEngine`、`AbstractEngine`、`AssetContainer` | 监听设备丢失，重建 GPU 资源与容器内资产 | 浏览器设备事件、引擎观察者 | `device.lost`、`onContextRestoredObservable`；丢失事件进，重建与恢复事件出 | `WebGPUEngine -> AbstractEngine`；`AssetContainer -> Engine Observable` | init 世代、丢失设备集合、恢复 Promise | `Engines/webgpuEngine.pure.ts`、`assetContainer.ts` |

仓库外围的 `packages/dev/gui`、`packages/dev/serializers` 与 `packages/tools/*` 都是核心运行时的消费者。它们有各自的 UI 或构建入口，但不启动独立渲染进程；把它们画进核心类图会混淆“库内模块”与“产品外壳”。

### 为什么在这里划分职责

合并 `Scene` 与 `Engine` 会让场景对象绑定某个具体后端，WebGL、WebGPU 与 `NullEngine` 的测试路径随之分叉；更现实的问题是设备丢失恢复必须替换 GPU 资源，而场景实体不应被整体重建。把二者分开，恢复逻辑才能只重建 `AbstractEngine` 与资源包装层。

把加载器并入 `Scene` 则会让核心随格式解析器膨胀，并破坏按需加载。当前设计把“选择插件、生命周期、错误归责”留在 Core，把“格式语义”放进独立包；代价是调用方必须先注册插件，未注册时会在加载阶段失败。

### 设计与实践：子系统边界

| 维度 | 设计决策 | 必须保持的不变量 | 防住的故障 |
| --- | --- | --- | --- |
| 状态与设备 | `Scene` 持有世界状态，`AbstractEngine` 持有上下文与 GPU 缓存 | 场景渲染只通过注入的 engine 触达 GPU | 场景与后端耦合，无法替换或测试 |
| 扩展方向 | 格式插件依赖 Core API，Core 不依赖具体格式包 | 未注册插件时加载拒绝，已注册插件可异步创建 | 打包体积失控，或核心被格式细节污染 |
| 所有权 | `AssetContainer` 与 `Scene` 分离，加入与销毁分开 | 移出场景不等于销毁资产 | 切换模型时误释放共享资源 |

```mermaid
flowchart TD
  accTitle: 多后端扩展如何取舍并保留契约
  N0["状态写入者"]
  N1["设备写入者"]
  N2["扩展点"]
  N3["注册表与生命周期对象"]
  N4["单场景单引擎内联"]
  N5["核心协议"]
  N6["可选实现"]
  N7["明确失败"]
  N0 -->|"固定后再引入"| N2
  N1 -->|"固定后再引入"| N2
  N2 -->|"代价是额外对象"| N3
  N2 -->|"更简单替代"| N4
  N2 -->|"最小实现保留"| N5
  N5 -->|"允许可选实现"| N6
  N6 -->|"失败需明确"| N7
```

**可迁移实践：** 适用于多后端或需要无 GPU 测试的项目。先固定“谁写状态、谁写设备”，再引入扩展点。代价是需要额外的注册表与生命周期对象；更简单的替代是单场景单引擎直接内联。最小实现仍要保留“核心协议 + 可选实现 + 明确失败”的契约。

**边界测试：** 只导入 `@babylonjs/core`、不调用 `registerBuiltInLoaders()`，用 `LoadAssetContainerAsync` 加载 `.glb`；预期 Promise 拒绝，且 `scene.isLoading` 回到 `false`。这同时验证插件边界和 pending 令牌释放。

## 核心组件逐一拆解

运行时核心可以按“场景与图形、资源加载、输入与相机、渲染编排、设备恢复”五块拆开。下面每个组件先说明用途与边界，再给出典型用法、类图或流程图、关键实现和设计实践；子系统末尾再收束一次。

### 场景与图形运行时

`Scene` 是每帧的世界状态与调度中心，`AbstractEngine` 是帧心跳与 GPU 资源的拥有者，`EngineFactory` 决定实例化哪一个后端。三者的边界决定了 Babylon.js 能否同时支持 WebGL、WebGPU 与无渲染测试。

#### Scene：世界状态与帧内调度

`Scene` 保存网格、相机、灯光、材质、动画与渲染目标，并在 `render()` 中依次推进动画、更新相机、通知观察者、渲染目标、调用 `RenderingManager`。它不创建 GPU 上下文，只通过构造函数接收 `AbstractEngine`；这使它成为可替换后端的运行时容器。

| 典型用法 | 触发条件 | 调用入口 | 输入 | 可观察输出或副作用 | 失败与边界 |
| --- | --- | --- | --- | --- | --- |
| 单相机每帧渲染 | 渲染循环回调 | `scene.render()` | 活动相机、场景对象 | 帧号递增、相机更新、绘制、Observable 通知 | 无相机时抛 `No camera defined` |
| 多相机输出 | 设置 `activeCameras` | `_renderFrame()` 内循环 | 相机数组 | 逐相机绑定视口与输出目标 | 相机为空或未绑定到场景时跳过或报错 |
| 自定义渲染 | 设置 `customRenderFunction` | `_renderFrame()` 分支 | 回调函数 | 标准渲染被整体替换 | 回调必须自行处理目标与清理 |
| FrameGraph 接管 | 设置 `frameGraph` | `frameGraph` setter | `FrameGraph` 实例 | 保存旧自定义函数并替换为 `_renderWithFrameGraph` | 取消时恢复旧函数；活动相机可被清空 |
| 加载中渲染 | `_pendingData` 非空 | `scene.isReady()` | 加载令牌 | `isLoading` 为真，`isReady` 返回假 | 令牌泄漏会让场景一直不就绪 |

```mermaid
classDiagram
    accTitle: Scene 组合的核心对象
    class Scene {
        +activeCamera
        +render()
        -_engine
        -_renderingManager
    }
    class AbstractEngine {
        -_activeRenderLoops
        -_frameHandler
        +runRenderLoop()
        +beginFrame()
    }
    class RenderingManager {
        -_renderingGroups
        +render()
        +dispatch()
    }
    class Camera {
        +update()
    }
    class CameraInputsManager {
        +attached
        +checkInputs()
    }
    class InputManager {
        +pointerX
        +attachControl()
    }
    Scene o-- AbstractEngine
    Scene *-- RenderingManager
    Scene o-- Camera
    Camera *-- CameraInputsManager
    Scene *-- InputManager
```

类图把 `Scene` 放在组合中心：`RenderingManager` 与 `InputManager` 由场景创建，`AbstractEngine` 与 `Camera` 由外部注入或持有。`Camera` 再组合 `CameraInputsManager`，因此输入状态属于相机，而不是场景全局变量。

这条所有权链决定了两件事：渲染队列随 `Scene` 销毁，输入订阅随相机生命周期释放；而 GPU 资源不归 `Scene` 直接管理，必须通过 `AbstractEngine` 的重建路径恢复。`Scene` 只负责在正确时机调用它们。

```ts
// packages/dev/core/src/scene.pure.ts · Scene.render
public render(updateCameras = true, ignoreAnimations = false): void {
    if (this.isDisposed) {
        return;
    }

    // 保存并恢复渲染嵌套深度，保证重入调用后状态仍可回到调用前
    const renderingMeshEvaluationDepth = this._renderingMeshEvaluationDepth;
    this._renderFrameDepth++;
    try {
        this._renderFrame(updateCameras, ignoreAnimations);
    } finally {
        // 即使相机更新或观察者抛错，也必须回退深度，避免下一帧误判重入
        this._renderFrameDepth--;
        this._renderingMeshEvaluationDepth = renderingMeshEvaluationDepth;
    }
}
```

这段包装把真正的帧逻辑集中到 `_renderFrame`，并用 `try/finally` 守住重入深度。注意它没有捕获异常：相机缺失或观察者抛错会继续向上冒泡，调用方必须把渲染循环视为可能中断的同步调用。

**设计与实践（Scene）：** 核心设计是“状态在场景、设备在引擎、顺序在 `_renderFrame`”。

必须保持深度递增与回退成对、活动相机稳定；否则重入会污染评估深度。更简单的替代是内联渲染循环，代价是失去组件阶段与复用。

**可迁移实践（Scene）：** 多相机或多后端适合保留“状态容器 + 注入式执行器”。代价是多一层注入；单后端可内联渲染。最小契约是 `render` 只通过注入的 engine 触达 GPU。

```mermaid
stateDiagram-v2
  accTitle: 无相机渲染异常后如何恢复
  state "无相机场景" as N0
  state "抛出 No camera defined" as N1
  state "已添加相机" as N2
  state "渲染成功" as N3
  N0 --> N1 : 调用 scene.render()
  N1 --> N2 : 未卡错误深度并添加相机
  N2 --> N3 : 再次调用 render()
```

**边界测试：** 用 `NullEngine` 创建场景，不添加相机时调用 `scene.render()`，预期抛出 `No camera defined`；随后添加相机并再次调用，预期成功返回。该测试验证异常不会让 `Scene` 卡在错误的渲染深度。

#### EngineFactory 与 AbstractEngine：后端选择与帧心跳

`EngineFactory.CreateAsync` 负责一次性选择 WebGPU、WebGL 或 `NullEngine`；`AbstractEngine` 负责所有后端的共享帧循环，`ThinEngine`、`Engine`、`ThinWebGPUEngine`、`WebGPUEngine` 分别实现具体上下文与资源操作。

| 典型用法 | 触发条件 | 调用入口 | 输入 | 输出或副作用 | 失败与边界 |
| --- | --- | --- | --- | --- | --- |
| 自动选择后端 | 应用启动 | `EngineFactory.CreateAsync(canvas, options)` | canvas、后端选项 | 返回 `AbstractEngine` 实例 | 适配器取得后初始化失败不会回退 WebGL |
| 直接使用 WebGPU | 已知浏览器支持 | `new WebGPUEngine(canvas)` 后 `initAsync()` | canvas、选项 | 异步初始化 GPU 设备 | 初始化失败需调用方处理并释放 |
| 直接使用 WebGL | 需要兼容旧环境 | `new Engine(canvas)` | canvas、选项 | 同步创建 WebGL 上下文 | WebGL 不可用时抛出 |
| 无渲染测试 | CI 或无 GPU 环境 | `new NullEngine(options)` | 选项 | 提供帧回调与场景 API | 不产生真实像素 |
| 自定义帧源 | WebXR 或外部调度 | 设置 `customAnimationFrameRequester` | `requestAnimationFrame` 风格对象 | 替代浏览器 RAF | 必须同时提供取消函数 |

```mermaid
flowchart TD
    accTitle: EngineFactory 的后端选择与回退边界
    A([CreateAsync]):::entry --> B{WebGPU 可用}:::core
    B -->|是| C[创建 WebGPU 后端]:::ok
    B -->|否| D{显式 featureLevel}:::warn
    D -->|否| E{WebGL 可用}:::core
    D -->|是| F[探测兼容适配器]:::warn
    F -->|有适配器| C
    F -->|无适配器| E
    E -->|是| G[创建 WebGL 后端]:::ok
    E -->|否| H([回退 NullEngine]):::warn
```

图中的关键边界是 `WebGPU 可用` 与 `有适配器` 两条路径：只要 WebGPU 适配器已被取得，画布就可能已被 WebGPU 接管，后续初始化错误必须向调用方抛出，不能再尝试 WebGL。`NullEngine` 只在 WebGL 也不可用时兜底，适合无 GPU 环境，不能拿来承诺真实渲染。

`featureLevel` 分支是为了兼容模式设备：默认探测只请求 core adapter，兼容模式设备可能返回空；显式传入 `featureLevel` 时，工厂先探测对应适配器，但不构造临时引擎，避免触发引擎销毁通知或污染调用方选项。

```ts
// packages/dev/core/src/Engines/engineFactory.ts · EngineFactory.CreateAsync（节选）
public static async CreateAsync(canvas: HTMLCanvasElement, options?: WebGPUEngineOptions | EngineOptions | NullEngineOptions): Promise<AbstractEngine> {
    const supported = await WebGPUEngine.IsSupportedAsync;
    if (supported) {
        return await WebGPUEngine.CreateAsync(canvas, options as WebGPUEngineOptions);
    }

    const webgpuOptions = options as WebGPUEngineOptions | undefined;
    if (webgpuOptions?.featureLevel && typeof navigator !== "undefined" && navigator.gpu) {
        // 兼容模式设备：先探测适配器，不创建临时引擎，避免污染全局状态或改写调用方选项
        const adapterOptions: GPURequestAdapterOptions = { featureLevel: webgpuOptions.featureLevel };
        if (webgpuOptions.powerPreference !== undefined) {
            adapterOptions.powerPreference = webgpuOptions.powerPreference;
        }
        if (webgpuOptions.forceFallbackAdapter !== undefined) {
            adapterOptions.forceFallbackAdapter = webgpuOptions.forceFallbackAdapter;
        }
        if (webgpuOptions.xrCompatible !== undefined) {
            adapterOptions.xrCompatible = webgpuOptions.xrCompatible;
        }
        let adapter: GPUAdapter | null;
        try {
            adapter = await navigator.gpu.requestAdapter(adapterOptions);
        } catch {
            adapter = null;
        }
        if (adapter) {
            // 适配器存在即表示 WebGPU 已接管画布，后续初始化错误应向上抛出
            return await WebGPUEngine._CreateAsync(canvas, webgpuOptions, adapter);
        }
    }

    // WebGPU 路径不可用，才允许回退 WebGL；最后才是无渲染测试用的 NullEngine
    if (Engine.IsSupported) {
        return new Engine(canvas, undefined, options as EngineOptions);
    }
    return new NullEngine(options as NullEngineOptions);
}
```

```mermaid
classDiagram
    accTitle: 图形引擎的继承与工厂依赖
    class AbstractEngine {
        -_activeRenderLoops
        -_frameHandler
        +runRenderLoop()
        +beginFrame()
    }
    class ThinEngine
    class Engine
    class NullEngine
    class ThinWebGPUEngine
    class WebGPUEngine
    class EngineFactory {
        +CreateAsync()
    }
    AbstractEngine <|-- ThinEngine
    ThinEngine <|-- Engine
    Engine <|-- NullEngine
    AbstractEngine <|-- ThinWebGPUEngine
    ThinWebGPUEngine <|-- WebGPUEngine
    EngineFactory ..> WebGPUEngine : 探测
    EngineFactory ..> Engine : 回退
```

类图对应真实的继承关系：`NullEngine` 继承 `Engine`，共享 `ThinEngine` 分支但不创建真实 GPU 上下文；`WebGPUEngine` 走 `ThinWebGPUEngine` 分支，二者最终都继承 `AbstractEngine`。帧循环因此只需在抽象基类实现一次，具体后端只覆盖上下文、资源与提交细节。

`AbstractEngine` 的 `_processFrame` 在每个被触发的帧里维护 `beginFrame -> 回调 -> endFrame` 的边界；上下文丢失、页面后台或未到 `maxFPS` 时间时，整段渲染会被跳过。帧号在 `endFrame` 递增，因此“跳过渲染”与“结束一帧”是两件不同的事。

```ts
// packages/dev/core/src/Engines/abstractEngine.pure.ts · AbstractEngine._processFrame
protected _processFrame(timestamp?: number) {
    this._frameHandler = 0;

    // 上下文丢失或限帧未到时不进入帧心跳，避免把无效绘制提交给 GPU
    if (!this._contextWasLost && !this._isOverFrameTime(timestamp)) {
        let shouldRender = true;
        if (this.isDisposed || (!this.renderEvenInBackground && this._windowIsBackground)) {
            shouldRender = false;
        }

        if (shouldRender) {
            this.beginFrame();
            // skipFrameRender 只保留心跳，不执行渲染，适用于截图等场景
            if (!this.skipFrameRender && !this._renderViews()) {
                this._renderFrame();
            }
            this.endFrame();
        }
    }
}
```

**设计与实践（Engine）：** 把帧循环放进 `AbstractEngine`，让多个 `Scene` 可以共享同一个引擎帧；把后端选择收进 `EngineFactory`，让应用只依赖抽象接口。必须保持“一个引擎同一时刻只有一个已排队帧”，以及“回调列表为空时不续排”；否则停止渲染后会继续空转，或在帧内重排导致双帧。

**可迁移实践（Engine）：** 多场景共享帧源时适合保留“工厂选一次 + 调度器唯一所有”。代价是回调异常要隔离；单场景可自管 RAF。最小契约是停止后不续排下一帧。

**边界测试：** 在渲染回调中调用 `engine.stopRenderLoop()`，预期当前帧的 `endFrame` 仍执行、帧号加一，但下一次帧请求不再排队；随后重新 `runRenderLoop` 应恢复调度。另一个测试让 WebGPU 适配器存在但初始化抛错，预期 `CreateAsync` 拒绝且不调用 WebGL 构造。

### 设计与实践：场景与图形运行时

| 关注点 | 组件如何分工 | 共同保证 | 取舍与代价 |
| --- | --- | --- | --- |
| 帧调度 | `EngineFactory` 只决定一次后端；`AbstractEngine` 管帧心跳；`Scene` 管帧内顺序 | 帧边界清晰，多场景可共享引擎 | 回调抛错会越过 `endFrame`，应用需自行隔离 |
| 状态与恢复 | `Scene` 保存世界对象；`AbstractEngine` 保存 GPU 上下文与缓存 | 设备恢复时可重建资源而不重建场景实体 | 两套生命周期需要显式同步 |
| 可测试性 | `NullEngine` 复用引擎与场景逻辑 | 无 GPU 也能跑帧与加载测试 | 不能验证真实像素与驱动的边界 |

**可迁移实践：** 适用于多场景共享帧源或需要替换帧源的项目。把“调度器”和“世界状态”做成两个可独立替换的对象，调度器只持有回调与帧源，世界状态只暴露 `render`。代价是对象间多一层注入；更简单的替代是单场景应用直接内联。最小实现要保留“帧开始/帧结束成对”和“停止后不续排”两个契约。

**边界测试：** 用自定义 `customAnimationFrameRequester` 驱动 `NullEngine`，手动触发两帧并检查渲染回调次数与 `frameId`；在回调内停止循环后，再触发帧源不应执行回调。这验证帧源替换与停止语义在真实浏览器之外也成立。

### 资源加载

Babylon.js 的加载层由 Core 协议、格式插件和资产容器三部分组成。Core 不解析 glTF、OBJ 或 USD，只负责选择插件、管理异步边界与错误归责；格式包实现具体语法，`AssetContainer` 决定资产何时进入场景。

#### SceneLoader：插件协议、适配与失败归责

`SceneLoader` 是 Core 侧的加载入口。它根据扩展名、MIME 或直接加载内容选择已注册插件，读取数据后调用插件的 `importMeshAsync`、`loadAsync` 或 `loadAssetContainerAsync`。插件可以通过工厂按次创建，以便接收每次加载的 `pluginOptions`。

| 典型用法 | 触发条件 | 调用入口 | 输入 | 输出或副作用 | 失败与边界 |
| --- | --- | --- | --- | --- | --- |
| 加载资产容器 | 需要先检查再入场景 | `LoadAssetContainerAsync` | URL、File、buffer、场景 | 返回未加入场景的容器 | 插件不支持容器加载时抛出明确错误 |
| 追加整个场景 | 直接填充当前场景 | `AppendSceneAsync` | 资源来源、场景 | 网格、灯光、相机等追加到场景 | 失败时可能留下部分已创建对象 |
| 只导入网格 | 需要筛选节点 | `ImportMeshAsync` | `meshNames`、场景 | `ISceneLoaderAsyncResult` | 未注册插件时拒绝 Promise |
| 注册自定义格式 | 新增扩展名 | `RegisterSceneLoaderPlugin` | 插件或工厂 | 写入全局注册表 | 扩展名冲突时后注册者覆盖先注册者 |
| 使用同步旧插件 | 兼容旧格式包 | `toAsyncPlugin` 内部适配 | 同步插件 | 统一成 Promise 接口 | 返回假值或 `onError` 转为拒绝 |

```mermaid
classDiagram
    accTitle: 加载插件协议与资产容器
    class SceneLoader {
        <<module>>
        +ImportMeshAsync()
        +AppendSceneAsync()
        +LoadAssetContainerAsync()
    }
    class ISceneLoaderPluginAsync {
        <<interface>>
        +importMeshAsync()
        +loadAssetContainerAsync()
    }
    class ISceneLoaderPluginFactory {
        <<interface>>
        +createPlugin()
    }
    class GLTFFileLoader
    class AssetContainer {
        +addAllToScene()
        +dispose()
    }
    class Scene
    SceneLoader ..> ISceneLoaderPluginFactory : 选择
    ISceneLoaderPluginFactory ..> ISceneLoaderPluginAsync : 创建
    ISceneLoaderPluginAsync <|.. GLTFFileLoader
    ISceneLoaderPluginFactory <|.. GLTFFileLoader
    ISceneLoaderPluginAsync ..> AssetContainer : 返回
    AssetContainer --> Scene : 关联
```

图中的 `SceneLoader` 是模块映射而非单个 class；`GLTFFileLoader` 同时实现异步插件与工厂，因此既能被直接注册，也能按次创建并接收选项。`ISceneLoaderPluginFactory.createPlugin` 可以同步返回插件，也可以返回 Promise，Core 会统一等待。

异步边界在 Core 与插件之间：`loadDataAsync` 取到数据和响应 URL，插件把字节解析成场景对象；如果插件定义了 `rewriteRootURL`，Core 会在导入前改写资源根路径。错误则由 `toAsyncPlugin` 与 `toLoadError` 收口，避免回调和 Promise 两种失败形式并存。

```ts
// packages/dev/core/src/Loading/sceneLoader.ts · toAsyncPlugin（节选）
function toAsyncPlugin(plugin: SceneLoaderPlugin, fileInfo: IFileInfo): ISceneLoaderPluginAsync {
    // 已经是异步插件就直接返回，不做无谓包装
    if (!isSyncPlugin(plugin)) {
        return plugin;
    }

    const runSync = <T>(invoke: (onError: (message?: string, exception?: any) => void) => T): NonNullable<T> => {
        let pluginError: { message?: string; exception?: any } | undefined;
        const result = invoke((message, exception) => {
            pluginError = { message, exception };
        });
        // 同步插件用假值表示失败；这里转成异常，让调用方只处理 Promise 拒绝
        if (!result) {
            throw createLoadError(fileInfo, pluginError?.message, pluginError?.exception);
        }
        return result;
    };

    return {
        name: plugin.name,
        extensions: plugin.extensions,
        importMeshAsync: async (meshesNames, scene, data, rootUrl) => {
            const meshes: AbstractMesh[] = [];
            const particleSystems: IParticleSystem[] = [];
            const skeletons: Skeleton[] = [];
            runSync((onError) => plugin.importMesh(meshesNames, scene, data, rootUrl, meshes, particleSystems, skeletons, onError));
            // 同步接口没有返回的字段补空数组，保持结果结构稳定
            return { meshes, particleSystems, skeletons, animationGroups: [], transformNodes: [], geometries: [], lights: [], spriteManagers: [] };
        },
        loadAsync: async (scene, data, rootUrl) => {
            runSync((onError) => plugin.load(scene, data, rootUrl, onError));
        },
        loadAssetContainerAsync: async (scene, data, rootUrl) => {
            return runSync((onError) => plugin.loadAssetContainer(scene, data, rootUrl, onError));
        },
    };
}
```

**设计与实践（SceneLoader）：** 核心设计是“Core 定义协议，格式包提供实现，工厂按次创建”。必须保持异步入口的失败形式一致，并让进度回调的异常只记录日志、不打断加载；`wrapProgress` 正是为此存在。更简单的替代是所有格式直接硬编码进 Core，代价是包体不可裁剪、扩展名冲突难隔离。

**可迁移实践（SceneLoader）：** 多格式或按需打包时适合保留“核心协议 + 插件工厂”。代价是注册与版本管理；单格式可内联。最小契约是失败可分类、错误上下文不丢失。

```mermaid
flowchart TD
  accTitle: 同步插件报错与进度异常如何处理
  N0["注册同步插件"]
  N1["ImportMeshAsync"]
  N2["importMesh 调 onError"]
  N3["返回 false"]
  N4["SceneLoaderError 拒绝"]
  N5["onProgress 抛错"]
  N6["加载继续并警告"]
  N0 -->|"调用"| N1
  N1 -->|"触发同步插件"| N2
  N2 -->|"onError 后返回 false"| N3
  N3 -->|"预期拒绝而非空结果"| N4
  N1 -->|"再让 onProgress 抛错"| N5
  N5 -->|"继续并只产生警告"| N6
```

**边界测试：** 注册一个同步插件，让它的 `importMesh` 调用 `onError("bad", new Error("x"))` 并返回 `false`；调用 `ImportMeshAsync` 预期得到 `SceneLoaderError` 拒绝，而不是返回空结果。再让 `onProgress` 抛错，预期加载继续并只产生警告。

#### AssetContainer：资产所有权与恢复重建

`AssetContainer` 把一组网格、材质、纹理、相机、灯光和动画组织成可复用资产包。加载阶段资源已经创建并关联到场景，但默认不进入场景的活动集合；只有调用 `addAllToScene()` 才参与渲染与拾取。

| 典型用法 | 触发条件 | 调用入口 | 输入 | 输出或副作用 | 失败与边界 |
| --- | --- | --- | --- | --- | --- |
| 预加载但不显示 | 模型下载完成 | `LoadAssetContainerAsync` | 资源来源与场景 | 返回容器，场景不包含其网格 | 容器仍占用 GPU 与内存 |
| 加入场景 | 需要显示 | `container.addAllToScene()` | 无 | 资产进入场景，移除容器的恢复监听 | 重复调用由 `_wasAddedToScene` 防抖 |
| 移出场景 | 切换模型 | `container.removeAllFromScene()` | 无 | 资产移出场景但未销毁 | 之后可以再次加入 |
| 复用模板 | 多实例场景 | `instantiateModelsToScene()` | 实例名与克隆选项 | 返回克隆出的根节点、骨骼与动画组 | 需自行管理克隆资源 |
| 销毁容器 | 不再复用 | `container.dispose()` | 无 | 释放容器内资产与监听 | 已加入场景的资产也会被 dispose |

```mermaid
flowchart TD
    accTitle: AssetContainer 的所有权与恢复边界
    A([LoadAssetContainer]):::entry --> B[(容器持有资产)]:::store
    B --> C{加入场景}:::core
    C -->|否| D[监听恢复并重建]:::async
    C -->|是| E[场景接管并移除监听]:::core
    E --> F([移除或释放]):::ok
    B --> G([dispose 释放资产]):::danger
    D --> H([恢复后继续使用]):::ok
```

容器构造时订阅 `onContextRestoredObservable`，对几何、网格、粒子、纹理与精灵管理器调用 `_rebuild` 或 `rebuild`。资产加入场景后监听被移除，恢复责任转交引擎的底层资源重建路径；==容器只负责未入场景资产==。

注意 `addAllToScene()` 会移除监听，而 `removeAllFromScene()` 不会重新订阅；::warning[移出场景后容器不再自动重建]。`removeAllFromScene` 不调用 `dispose`，再次加入无需重新下载；`dispose` 则不可逆地释放资产。

```ts
// packages/dev/core/src/assetContainer.ts · AssetContainer 构造函数（节选）
this._onSceneDisposedObserver = scene.onDisposeObservable.add(() => {
    // 尚未加入场景的容器没有其他所有者，随场景一起销毁
    if (!this._wasAddedToScene) {
        this.dispose();
    }
});

this._onContextRestoredObserver = scene.getEngine().onContextRestoredObservable.add(() => {
    // 容器里的对象不依赖场景的自动恢复，需要逐个重建 GPU 侧资源
    for (const geometry of this.geometries) {
        geometry._rebuild();
    }
    for (const mesh of this.meshes) {
        mesh._rebuild();
    }
    for (const system of this.particleSystems) {
        system.rebuild();
    }
    for (const texture of this.textures) {
        texture._rebuild();
    }
    for (const spriteManager of this.spriteManagers) {
        spriteManager.rebuild();
    }
});
```

**设计与实践（AssetContainer）：** “资产集合”与“场景活动集合”分离，是对象池与模板复用的基础。必须保持“移除不等于销毁”和“加入后容器不再监听恢复”两条不变量，否则会重复注册或在恢复时重建已销毁纹理。更简单的替代是加载后直接 append，代价是无法预检。

**可迁移实践（AssetContainer）：** 预加载、对象池与模板复用适合保留“资产集合与活动集合分离”。代价是显式 add/remove；简单场景可直接加载。最小契约是 remove 不 dispose。

**边界测试：** 加载容器但不加入场景，断言 `scene.meshes` 不包含其网格；`addAllToScene()` 后包含；再 `removeAllFromScene()`，断言不包含但 `container.meshes` 仍非空。

再触发 `onContextRestoredObservable`，验证未入场景容器内的重建被调用。

### 设计与实践：资源加载

| 关注点 | 组件如何分工 | 共同保证 | 取舍与代价 |
| --- | --- | --- | --- |
| 格式解耦 | Core 管注册、选择与读取；格式包管解析 | 未注册格式时失败点明确，插件可动态导入 | 调用方必须先执行注册入口 |
| 失败归责 | `toAsyncPlugin` 统一同步失败；`toLoadError` 包装插件错误 | 调用方只处理 Promise 与 `SceneLoaderError` | 早期选择/读取错误仍可能是普通 Error |
| 所有权 | 容器持有资产；场景持有活动对象 | 移除可逆、销毁不可逆，容器监听在加入后移除 | 调用方必须显式决定加入与释放时机 |

**可迁移实践：** 适用于多格式或按需加载。用“协议 + 注册表 + 生命周期对象”接入可替换格式，并给每次异步操作分配独立令牌；令牌在 `finally` 释放，加载完成信号由令牌集合变化驱动。代价是注册表和令牌管理；更简单的替代是固定一种格式直接内联。最小实现要保留“注册失败可见、错误可分类、释放后可重试”的契约。

**边界测试：** 连续发起两个加载，让第一个失败、第二个成功；预期第一个令牌被移除后 `isLoading` 仍为真，直到第二个也完成才触发 `onDataLoadedObservable`。再让插件在读取中 `dispose`，预期请求被 abort、Promise 拒绝且令牌被释放。

### 输入与相机

```mermaid
sequenceDiagram
  accTitle: DOM 事件如何跨帧驱动相机
  participant N0 as "DOM 事件"
  participant N1 as "InputManager"
  participant N2 as "ICameraInput"
  participant N3 as "短期状态"
  participant N4 as "Camera.update()"
  participant N5 as "FreeCamera"
  N0 ->> N1 : 接收 DOM 事件
  N1 ->> N2 : 翻译为场景事件
  N2 ->> N3 : 收集短期状态
  N3 ->> N4 : 下一帧读取
  N4 ->> N5 : 输入检查阶段消费
```

输入层不直接改相机位置。`InputManager` 先把 DOM 事件翻译为场景事件，各 `ICameraInput` 再收集短期状态；下一帧 `Camera.update()` 调用输入检查，`FreeCamera` 等具体相机在此阶段消费状态。这样事件频率与帧频率解耦。

#### CameraInputsManager：订阅生命周期与动态检查链

`CameraInputsManager` 管理一个相机上的输入集合，负责把输入附加/移除、在 DOM 挂载时批量 `attachControl`，以及在每帧调用所有输入的 `checkInputs`。具体输入只关心“如何监听”和“如何把当前状态转成相机运动”。

| 典型用法 | 触发条件 | 调用入口 | 输入 | 输出或副作用 | 失败与边界 |
| --- | --- | --- | --- | --- | --- |
| 挂载输入 | 相机需要响应键鼠 | `camera.attachControl()` | 可选 `noPreventDefault` | 输入订阅 DOM 与场景 Observable | 重复挂载由输入自身防抖 |
| 添加输入 | 扩展控制方式 | `camera.inputs.add(input)` | `ICameraInput` | 绑定 `input.camera`，必要时立即挂载 | 同 simpleName 已存在时只警告 |
| 移除输入 | 切换控制方案 | `remove` 或 `removeByType` | 输入实例或类名 | 解绑、清空 `camera`、重建检查链 | 未找到时无操作 |
| 每帧消费 | 相机更新 | `Camera.update()` → `checkInputs()` | 按键、指针等短期状态 | 改写相机方向、旋转或位置 | 未挂载时输入不应产生运动 |
| 失焦清理 | 窗口失焦 | `onCanvasBlurObservable` | 无 | 清空按键集合 | 依赖具体输入自己订阅并清理 |

```mermaid
classDiagram
    accTitle: 输入从场景到相机的组合关系
    class Scene {
        +onKeyboardObservable
    }
    class InputManager {
        +attachControl()
    }
    class Camera {
        +update()
    }
    class FreeCamera {
        +_checkInputs()
    }
    class CameraInputsManager {
        +attached
        +add()
        +attachElement()
        +checkInputs()
    }
    class FreeCameraInputsManager {
        +addKeyboard()
    }
    class ICameraInput {
        <<interface>>
        +camera
        +attachControl()
        +detachControl()
        +checkInputs()
    }
    class FreeCameraKeyboardMoveInput {
        -_keys
    }
    Scene *-- InputManager
    Scene o-- Camera
    Camera <|-- FreeCamera
    Camera *-- CameraInputsManager
    CameraInputsManager <|-- FreeCameraInputsManager
    CameraInputsManager o-- ICameraInput
    ICameraInput <|.. FreeCameraKeyboardMoveInput
```

类图对应两条组合链：`Scene` 拥有 `InputManager` 并把 DOM 事件转换为场景 Observable；`Camera` 拥有 `CameraInputsManager`，后者聚合多个 `ICameraInput`。`FreeCameraInputsManager` 只是给 `FreeCamera` 提供默认输入的便捷子类，不改变接口契约。

`checkInputs` 在每次 `add` 时重写为“旧检查 + 新检查”的链，避免每帧遍历 `attached`。移除输入时必须调用 `detachControl`，否则场景 Observable 仍持有回调；失焦则清空按键，防止持续移动。

```ts
// packages/dev/core/src/Cameras/cameraInputsManager.ts · CameraInputsManager.add
public add(input: ICameraInput<Tcamera>): void {
    const type = input.getSimpleName();
    if (this.attached[type]) {
        // 同一相机不允许同类型输入重复挂载，避免同一按键被消费两次
        Logger.Warn("camera input of type " + type + " already exists on camera");
        return;
    }

    this.attached[type] = input;
    input.camera = this.camera;

    // 动态拼接检查函数，渲染循环中无需遍历 attached 表
    if (input.checkInputs) {
        this.checkInputs = this._addCheckInputs(input.checkInputs.bind(input));
    }

    // 若控件已挂到 DOM，新增输入需要立即接上，而不是等下一次 attachElement
    if (this.attachedToElement) {
        input.attachControl(this.noPreventDefault);
    }
}

private _addCheckInputs(fn: () => void) {
    const current = this.checkInputs;
    return () => {
        current();
        fn();
    };
}
```

**设计与实践（输入与相机）：** 核心设计是“事件采集”和“帧更新”分离：事件回调只记录状态，相机运动在 `checkInputs` 中按帧计算。

必须保持一个输入对应一个观察者、`detachControl` 完整移除订阅并清空状态；否则会失焦漂移或无法回收。更简单的替代是每帧轮询，代价是额外遍历。

**可迁移实践（输入与相机）：** 多输入组合适合保留“订阅型状态 + 每帧消费”。代价是生命周期管理；单输入可直接监听 DOM。最小契约是 attach/detach 对称。

**边界测试：** 给 `FreeCamera` 挂载键盘输入，发送对应 keydown，调用 `camera.update()` 预期位置变化；调用 `detachControl()` 后再次发送 keydown 并更新，预期位置不变，且场景键盘观察者数量回到挂载前。

### 设计与实践：输入与相机

| 关注点 | 组件如何分工 | 共同保证 | 取舍与代价 |
| --- | --- | --- | --- |
| 事件入口 | `InputManager` 把 DOM 事件翻译为场景 Observable | 输入逻辑不直接绑定 DOM 细节 | 事件仍依赖主线程与浏览器焦点 |
| 状态归属 | 每个 `ICameraInput` 持有自己的按键或指针状态 | 多输入可独立启停 | 失焦、切页时每个输入都要清理 |
| 每帧消费 | `CameraInputsManager` 组合检查链，`Camera.update` 调用 | 不遍历输入集合即可执行 | 动态链在增删输入时需要重建 |

**可迁移实践：** 适用于多输入组合。把输入适配器做成“订阅型状态机 + 每帧消费函数”，并用组合而非继承叠加能力；每个适配器提供对称的 attach/detach。代价是状态分散在各适配器；更简单的替代是集中式输入表。最小实现要保留“挂载/卸载对称”和“失焦清空”两个契约。

**边界测试：** 同时挂载键盘与指针输入，移除其中一个后只触发另一个；预期移除的输入不再改变相机，且其观察者不再被调用。再让窗口失焦，预期按键集合被清空。

### 渲染编排

`RenderingManager` 负责把活动子网格组织成可绘制的组队列，`FrameGraph` 则把整帧拆成显式的任务与资源依赖。前者是固定的相机中心流水线，后者是可以替换或叠加的 DAG；二者都只消费场景对象，不拥有世界状态。

#### RenderingManager：分组队列与绘制顺序

`RenderingManager` 维护 `renderingGroupId` 对应的 `RenderingGroup`。每个组内有透明度分类、深度预通道与排序队列；`Scene` 评估活动网格时调用 `dispatch(subMesh)` 入队，相机绘制阶段调用 `render()` 逐组提交。

| 典型用法 | 触发条件 | 调用入口 | 输入 | 输出或副作用 | 失败与边界 |
| --- | --- | --- | --- | --- | --- |
| 网格入队 | 活动网格评估 | `dispatch(subMesh, mesh, material)` | 子网格、网格与材质 | 写入对应渲染组队列 | `maintainStateBetweenFrames` 下重复 dispatch 被跳过 |
| 逐组绘制 | 相机绘制阶段 | `render()` | 队列与排序规则 | 清深度、绘制不透明/透明对象 | 组为空时跳过 |
| 自定义排序 | 设置比较函数 | `scene.setRenderingOrder(...)` | 排序函数 | 改变对应组内队列顺序 | 透明物体仍受 `alphaIndex` 约束 |
| 帧间保留队列 | 开启 `maintainStateBetweenFrames` | 管理器属性 | 无 | 队列跨帧复用，减少重排 | 需正确重置 `_wasDispatched` 标记 |
| 外部渲染目标 | RTT 调用同一接口 | `renderTarget.render()` | 目标相机 | 复用组队列与绘制逻辑 | 目标释放后不得回退到屏幕 |

```mermaid
flowchart TD
    accTitle: Scene 固定渲染管线的主阶段
    A([Scene.render]):::entry --> B[动画与相机更新]:::core
    B --> C[场景级自定义目标]:::core
    C --> D[评估活动网格]:::core
    D --> E[[相机目标与预通道]]:::core
    E --> F[按渲染组排序绘制]:::core
    F --> G[后处理与呈现]:::ok
```

固定管线以相机为中心：先更新动画与相机，再渲染场景级自定义目标；进入相机后先评估活动网格，再渲染该相机的目标与预通道，最后按组绘制并做后处理。`RenderingManager` 的 `dispatch` 可以在评估阶段被多次调用，队列顺序由添加顺序与排序比较函数共同决定。

组内顺序不是简单的“先不透明后透明”：`RenderingGroup.render` 还会处理深度预通道、alpha test、精灵与粒子、透明排序及边线渲染器，并在每组开始时按需清除深度/模板。`RenderingManager.render` 只负责遍历组并触发这些阶段，真正的排序与状态切换在组内完成。

```ts
// packages/dev/core/src/Rendering/renderingManager.ts · RenderingManager.render（节选）
const engine = this._scene.getEngine();
engine._beginRenderingGroups();

for (let index = RenderingManager.MIN_RENDERINGGROUPS; index < RenderingManager.MAX_RENDERINGGROUPS; index++) {
    this._depthStencilBufferAlreadyCleaned = index === RenderingManager.MIN_RENDERINGGROUPS;
    const renderingGroup = this._renderingGroups[index];
    // 空组不产生清屏与绘制，避免无意义的 GPU 状态切换
    if (!renderingGroup || renderingGroup._empty) {
        continue;
    }

    // 按组自动清理深度/模板，组间状态不会互相污染
    if (RenderingManager.AUTOCLEAR) {
        const autoClear = this._useSceneAutoClearSetup ? this._scene.getAutoClearDepthStencilSetup(index) : this._autoClearDepthStencil[index];
        if (autoClear && autoClear.autoClear) {
            this._clearDepthStencilBuffer(autoClear.depth, autoClear.stencil);
        }
    }

    // 组内再处理深度预通道、不透明、alpha test、透明与边线
    renderingGroup.render(
        customRenderFunction,
        renderSprites,
        renderParticles,
        activeMeshes,
        renderDepthOnlyMeshes,
        renderOpaqueMeshes,
        renderAlphaTestMeshes,
        renderTransparentMeshes,
        customRenderTransparentSubMeshes
    );
}
engine._endRenderingGroups();
```

**设计与实践（RenderingManager）：** 用“组 + 队列 + 排序函数”编码绘制顺序，让场景、RTT 与后处理复用同一套排序逻辑。必须保持组间深度清理和队列帧归属；否则透明物体会穿透或旧帧残留。更简单的替代是单队列按材质排序，代价是无法表达渲染组。

**可迁移实践（RenderingManager）：** 多材质与透明排序适合保留“队列 + 可替换排序策略”。代价是排序成本；简单场景可单队列。最小契约是队列的帧归属明确。

**边界测试：** 开启 `maintainStateBetweenFrames`，对同一 `SubMesh` 连续 `dispatch` 两次，预期队列只保留一项；关闭后再次 dispatch，预期每帧重新入队。

#### FrameGraph：声明式帧图与 Scene 接管

`FrameGraph` 把渲染任务声明为 DAG：任务在 `record()` 中声明输入/输出资源，`buildAsync()` 统一分配纹理并初始化 pass，`execute()` 按任务顺序执行。纹理资源由 `FrameGraphTextureManager` 管理，可以在任务间复用，且默认不跨帧保留。

| 典型用法 | 触发条件 | 调用入口 | 输入 | 输出或副作用 | 失败与边界 |
| --- | --- | --- | --- | --- | --- |
| 替代场景渲染 | 需要完全自定义管线 | `scene.frameGraph = fg` | 已构建的帧图 | 替换 `customRenderFunction`，清空活动相机 | 取消时恢复旧自定义函数 |
| 叠加使用 | 保留现有渲染循环 | `fg.execute()` | 帧图与纹理 | 把结果纹理交给现有流程 | 不自动接管 Scene 的相机与 Observable |
| 任务声明 | 添加任务 | `fg.addTask(task)` | 任务实例 | 登记任务并触发异步初始化 | 任务构建期间禁止再 add |
| 等待就绪 | 任务或着色器异步 | `await fg.buildAsync()` | 可选等待就绪 | 分配纹理、检查任务、等待 ready | 超时默认 10 秒后 reject |
| 释放图 | 不再使用 | `fg.dispose()` | 无 | 释放纹理管理器和渲染上下文 | 任务与纹理不应再被访问 |

```mermaid
flowchart TD
    accTitle: FrameGraph 的构建与执行边界
    A([添加任务]):::entry --> B[record 声明读写]:::core
    B --> C[build 分配纹理]:::core
    C --> D{任务就绪}:::warn
    D -->|否| E[按间隔重试]:::async
    E --> D
    D -->|是| F[execute 逐任务执行]:::ok
    C --> G([构建失败清空任务]):::danger
```

`record` 阶段会依次调用每个任务的 `record()`，让它声明对纹理、相机、对象列表的读写；`buildAsync` 随后统一分配纹理、检查任务并初始化 pass。`execute` 只做执行，不再解释资源依赖，因此帧图可以在构建后反复执行。

Scene 通过替换 `customRenderFunction` 接管：设置 `frameGraph` 时保存旧回调，指向 `_renderWithFrameGraph`；写回 `null` 时恢复。启用后 `activeCamera` 被清空，依赖它的拾取代码需改设 `cameraToUseForPointers`。

```mermaid
classDiagram
    accTitle: FrameGraph 的组合与任务接口
    class FrameGraph {
        -_tasks
        -_passContext
        -_renderContext
        +addTask()
        +buildAsync()
        +execute()
    }
    class FrameGraphTask {
        <<abstract>>
        +record()
        +_execute()
    }
    class FrameGraphTextureManager {
        +_allocateTextures()
    }
    class FrameGraphContext {
        +renderUnmanaged()
    }
    class FrameGraphRenderContext
    FrameGraph *-- FrameGraphTask
    FrameGraph *-- FrameGraphTextureManager
    FrameGraph *-- FrameGraphContext
    FrameGraph *-- FrameGraphRenderContext
    FrameGraphContext <|-- FrameGraphRenderContext
```

类图对应真实组合：`FrameGraph` 持有任务、纹理管理器与两个上下文，`FrameGraphRenderContext` 继承公共上下文能力。任务只通过 `record()` 声明资源，真正的纹理分配与执行由帧图统一调度。

```ts
// packages/dev/core/src/scene.pure.ts · frameGraph setter（节选）
public set frameGraph(value: Nullable<FrameGraph>) {
    if (this._frameGraph) {
        this._frameGraph = value;
        if (!value) {
            // 取消帧图时恢复之前的自定义渲染函数
            this.customRenderFunction = this._currentCustomRenderFunction;
        }
        return;
    }

    this._frameGraph = value;
    if (value) {
        // 保存旧回调，用帧图执行器替换标准渲染入口
        this._currentCustomRenderFunction = this.customRenderFunction;
        this.customRenderFunction = this._renderWithFrameGraph;
        // 帧图里没有固定主相机，目标相机由任务自己选择
        this.activeCamera = null;
    }
}
```

```ts
// packages/dev/core/src/FrameGraph/frameGraph.ts · FrameGraph.buildAsync（节选）
public async buildAsync(waitForReadiness = true): Promise<void> {
    this.textureManager._releaseTextures(false);
    // 构建期暂停 execute，避免应用提交尚未完成 record 的半成品
    this.pausedExecution = true;
    try {
        await this._importPromise;
        await this._whenAsynchronousInitializationDoneAsync();

        for (const task of this._tasks) {
            task._reset();
            this._currentProcessedTask = task;
            this.textureManager._isRecordingTask = true;
            task.record();
            this.textureManager._isRecordingTask = false;
            this._currentProcessedTask = null;
        }

        this.textureManager._allocateTextures(this.optimizeTextureAllocation ? this._tasks : undefined);
        for (const task of this._tasks) {
            task._checkTask();
        }
        for (const task of this._tasks) {
            task.onTexturesAllocatedObservable.notifyObservers(this._renderContext);
        }
        for (const task of this._tasks) {
            task._initializePasses();
        }
        if (waitForReadiness) {
            await this.whenReadyAsync();
        }
    } catch (e) {
        // 失败后清空任务，下一次 build 不会混入半成品
        this._tasks.length = 0;
        this._currentProcessedTask = null;
        this.textureManager._isRecordingTask = false;
        throw e;
    } finally {
        this.pausedExecution = false;
    }
}
```

**设计与实践（FrameGraph）：** 核心是“声明与执行分离、资源统一分配”。必须保持构建期 `pausedExecution` 为真、失败清空任务、执行前全部 ready；否则半成品会提交错误纹理。更简单的替代是只在后处理处用自定义回调。

**可迁移实践（FrameGraph）：** 多 pass、纹理复用与可视化编辑适合保留“声明资源 + 统一分配”。代价是构建阶段；简单后处理可只用自定义回调。最小契约是失败清空、执行前 ready。

**边界测试：** 添加 `record()` 抛错的任务，调用 `buildAsync()` 预期 reject、`tasks.length === 0`、`pausedExecution === false`；再加入正常任务重新 build 应可执行。

### 设计与实践：渲染编排

| 关注点 | 组件如何分工 | 共同保证 | 取舍与代价 |
| --- | --- | --- | --- |
| 固定管线 | `Scene` 决定阶段顺序，`RenderingManager` 组队列，`RenderingGroup` 排序 | 大量现有特性无需改写即可复用 | 阶段顺序固定，扩展依赖 Observable |
| 可替换管线 | `FrameGraph` 声明任务与资源，`Scene.frameGraph` 接管入口 | 纹理可复用，管线可可视化编辑 | 需要重新实现部分固定管线特性 |
| 资源生命周期 | `FrameGraphTextureManager` 管纹理；`RenderingManager` 管队列 | 执行时不再解析依赖，失败可清空重建 | 任务和 Scene 的相机语义需要调用方适配 |

```mermaid
flowchart TD
  accTitle: 显式任务图如何落地
  N0["固定阶段"]
  N1["显式任务图"]
  N2["任务"]
  N3["资源管理器"]
  N4["构建阶段"]
  N5["执行任务"]
  N6["失败清空"]
  N0 -->|"跑稳后做成"| N1
  N1 -->|"包含"| N2
  N2 -->|"只声明资源,不分配纹理"| N3
  N1 -->|"需要资源管理器"| N3
  N1 -->|"需要构建阶段"| N4
  N4 -->|"禁执行, ready 后放行"| N5
  N5 -->|"失败清空"| N6
```

**可迁移实践：** 适用于多 pass 或纹理复用。先用固定阶段把 80% 路径跑稳，再把“可变部分”做成显式任务图；任务只声明资源，不直接分配纹理。代价是需要一个资源管理器与构建阶段；更简单的替代是直接替换渲染循环。最小实现要保留“构建期禁执行、执行前必须 ready、失败清空”三个契约。

```mermaid
flowchart TD
  accTitle: 边界测试如何覆盖删除输出声明
  N0["两个任务"]
  N1["线性帧图"]
  N2["清屏"]
  N3["绘制"]
  N4["输出纹理"]
  N5["删除输出声明"]
  N6["构建阶段"]
  N7["依赖错误"]
  N0 -->|"构造"| N1
  N1 -->|"首个任务"| N2
  N2 -->|"第二个任务"| N3
  N3 -->|"执行后检查非空像素"| N4
  N4 -->|"再测删除声明"| N5
  N5 -->|"触发构建"| N6
  N6 -->|"报依赖错误"| N7
```

**边界测试：** 用两个任务构造线性帧图（清屏 → 绘制），执行后检查输出纹理有非空像素；再在第一个任务中删掉输出声明，预期构建阶段报依赖错误而不是运行时随机采样。

### 设备丢失恢复

WebGPU 设备丢失不是一次普通异常：旧的 `GPUDevice` 与它创建的所有 buffer、texture、pipeline 都可能失效。Babylon.js 把恢复拆成两层：`AbstractEngine` 重建 GPU 资源，`AssetContainer` 等持有者再按恢复事件重建高层对象。

#### WebGPUEngine：单次恢复与资源重建

`WebGPUEngine` 监听 `device.lost`，确认事件属于当前世代后标记 `_contextWasLost`、通知丢失，再重新初始化并重建资源；成功后触发 `onContextRestoredObservable`。

| 典型用法 | 触发条件 | 调用入口 | 输入 | 输出或副作用 | 失败与边界 |
| --- | --- | --- | --- | --- | --- |
| 正常设备丢失 | 当前设备触发 `lost` | `device.lost.then` 回调 | `GPUDeviceLostInfo` | 标记丢失、通知、启动一次恢复 | 旧世代或已释放事件被忽略 |
| 恢复成功 | 新设备初始化完成 | `_rebuildGraphicsResources` | 新 device | 重建缓存、恢复状态、通知 restored | 资源重建依赖各对象实现 |
| 恢复失败 | 初始化或重建抛错 | `_onContextRestoreFailed` | 错误 | 记录日志、结束恢复 Promise | 不会自动通知 restored |
| 启动中丢失 | 初始化尚未完成 | `_initWithStartupRetryAsync` | 初始化尝试 | 内部重试，不提前通知恢复 | 最多 5 次，仍失败则抛出 |
| 禁用处理 | 设置 `doNotHandleContextLost` | 设备丢失回调 | 无 | 不启动恢复 | 由应用自己接管 |

```mermaid
flowchart TD
    accTitle: 设备丢失恢复的组件分工
    A([device.lost]):::entry --> B[WebGPUEngine 单次恢复]:::core
    B --> C[重建 GPU 资源]:::core
    B --> D[GPU 设备与缓存]:::external
    C --> E[恢复成功事件]:::ok
    E --> F[容器与持有者重建]:::core
    F --> G([下一帧继续绘制]):::ok
    B --> H([恢复失败记录错误]):::danger
```

图中的恢复所有权在 `WebGPUEngine`，但资源重建由 `AbstractEngine` 的共享路径完成；`Scene` 不订阅恢复事件，`AssetContainer` 才订阅并重建自己持有的未入场景资产。这样 WebGL 与 WebGPU 可以共享“重建缓存、重建纹理、恢复状态”的骨架，后端只负责重新创建上下文与设备对象。

```mermaid
flowchart TD
  accTitle: 恢复流程如何执行与失败退出
  N0["备份深度/模板状态"]
  N1["重新初始化引擎"]
  N2["_rebuildGraphics"]
  N3["恢复状态"]
  N4["_flagContextRestored"]
  N5["中途对象被释放"]
  N6["旧路径直接返回"]
  N7["成功事件"]
  N0 -->|"先备份"| N1
  N1 -->|"随后调用"| N2
  N2 -->|"重建资源后"| N3
  N3 -->|"最后触发"| N4
  N2 -->|"中途释放"| N5
  N5 -->|"直接返回"| N6
  N5 -->|"不发布成功事件"| N7
```

恢复流程先备份深度/模板状态，再重新初始化引擎，随后调用 `_rebuildGraphicsResources()` 重建效果、缓冲区、纹理与渲染目标包装，最后恢复状态并触发 `_flagContextRestored()`。如果中途对象被释放，旧路径会直接返回，不发布成功事件。

```ts
// packages/dev/core/src/Engines/abstractEngine.pure.ts · _restoreEngineAfterContextLost（节选）
protected _restoreEngineAfterContextLost(initEngine: () => void | Promise<void>): void {
    setTimeout(async () => {
        if (this._isDisposed) {
            return;
        }
        try {
            this._clearEmptyResources();
            if (this._lazyClearPending) {
                this._cancelLazyClear();
            }

            // initEngine 和 wipeCaches 会重置状态，先备份再恢复
            const depthTest = this._depthCullingState.depthTest;
            const depthFunc = this._depthCullingState.depthFunc;
            const depthMask = this._depthCullingState.depthMask;
            const stencilTest = this._stencilState.stencilTest;

            await initEngine();
            // 等待期间可能已被 dispose，不能再重建或通知 recovered
            if (this._isDisposed) {
                return;
            }
            this._rebuildGraphicsResources();

            this._depthCullingState.depthTest = depthTest;
            this._depthCullingState.depthFunc = depthFunc;
            this._depthCullingState.depthMask = depthMask;
            this._stencilState.stencilTest = stencilTest;

            this._flagContextRestored();
        } catch (error) {
            Logger.Error(`${this.name}: context restoration failed: ${String(error)}`);
            this._onContextRestoreFailed(error);
        }
    }, 0);
}
```

**设计与实践（设备恢复）：** 核心设计是“引擎负责设备，持有者负责对象，恢复事件负责解耦”。必须保持恢复只在当前存活引擎上完成、成功后才发布 restored、失败不伪装成成功；否则订阅者会在失效设备上继续重建资源。更简单的替代是让应用监听丢失后重新创建整个引擎与场景，代价是丢失所有场景状态与交互上下文。

**可迁移实践（WebGPUEngine）：** 可替换设备或会话适合保留“世代 + 单恢复拥有者”。代价是状态字段与竞态测试；简单应用可整引擎重建。最小契约是旧事件丢弃、成功事件只发一次。

**边界测试：** 在恢复等待期间调用 `engine.dispose()`，预期恢复 Promise 被结算且不触发 `onContextRestoredObservable`；再让 `initEngine` 抛错，预期记录错误、调用失败钩子、不发布 restored。另一个测试发送旧设备的迟到 `lost` 事件，预期被世代校验忽略。

### 设计与实践：设备恢复

| 关注点 | 组件如何分工 | 共同保证 | 取舍与代价 |
| --- | --- | --- | --- |
| 设备协商 | `WebGPUEngine` 管理世代、单次恢复与重试 | 迟到事件不会覆盖新设备 | 状态机复杂，需测试竞态 |
| 资源重建 | `AbstractEngine` 重建缓存、纹理与渲染目标 | WebGL 与 WebGPU 共享恢复骨架 | 只有实现 `_rebuild` 的对象能恢复 |
| 对象恢复 | `AssetContainer` 与部分资源类订阅 restored 事件 | 未入场景资产与专用 GPU 资源重新绑定 | 应用自定义资源需自行注册恢复 |

**可迁移实践：** 适用于可替换设备或会话。给每个异步资源绑定“会话世代 + 所有权”，并让恢复流程只有一个拥有者；新会话建立后，旧会话的事件只能被丢弃。代价是额外的版本字段和 Promise 记账；更简单的替代是失败后整页刷新。最小实现要保留“旧事件可丢弃、单次恢复可等待、成功事件只发一次”三个契约。

**边界测试：** 制造两次快速设备丢失，让第一次恢复尚未完成时第二次事件到达；预期最终只产生一个恢复结果，且期间没有并发重建两套资源。再在恢复成功后检查旧设备创建的对象不再被引用。

## 核心运行链路

下面沿同一条产品详情页用例，把入口、异步边界、状态提交点和失败责任方串起来。启动、正常帧、加载、输入与设备恢复分别用 UML 时序图追踪；设备生命周期再用状态图与状态矩阵补足。

### 启动：从画布到引擎

应用首先调用 `EngineFactory.CreateAsync`，工厂探测 WebGPU；适配器存在时直接创建 `WebGPUEngine` 并初始化，只有适配器缺失才回退 WebGL。场景创建是同步的，真正的异步点是 `initAsync` 与后续资源加载。

```mermaid
sequenceDiagram
    accTitle: 应用如何选择并创建图形后端
    participant App as 应用
    participant F as EngineFactory
    participant G as WebGPU 后端
    participant W as WebGL 后端
    App->>F: CreateAsync(canvas, options)
    F->>F: 探测 WebGPU 适配器
    alt 适配器可用
        F->>G: CreateAsync 并初始化
        G-->>F: WebGPUEngine
    else 无适配器
        F->>W: new Engine
        W-->>F: Engine
    end
    F-->>App: AbstractEngine
    Note over App: 之后创建 Scene 与资源
```

这里有两个容易混淆的边界：`WebGPUEngine.CreateAsync` 失败时会先 `dispose()` 已构造的引擎再抛出，避免半初始化实例泄漏；而 `EngineFactory` 一旦把适配器交给 `_CreateAsync`，就不会在初始化失败后改走 WebGL，因为 canvas 可能已经被 WebGPU 接管。

```ts
// packages/dev/core/src/Engines/webgpuEngine.pure.ts · CreateAsync 与 _CreateAsync
public static async CreateAsync(canvas: HTMLCanvasElement, options: WebGPUEngineOptions = {}): Promise<WebGPUEngine> {
    return await WebGPUEngine._CreateAsync(canvas, options);
}

public static async _CreateAsync(canvas: HTMLCanvasElement, options: WebGPUEngineOptions = {}, adapter?: GPUAdapter): Promise<WebGPUEngine> {
    const engine = new WebGPUEngine(canvas, options);
    try {
        await engine._initAsync(options.glslangOptions, options.twgslOptions, adapter);
        return engine;
    } catch (error) {
        // 初始化失败不能留下半构造引擎，先释放已创建的资源再抛给调用方
        engine.dispose();
        throw error;
    }
}
```

### 正常帧：从 runRenderLoop 到 GPU 提交

读图目标：看清帧心跳、场景同步渲染与 WebGPU 提交的先后。

```mermaid
sequenceDiagram
    accTitle: 正常帧从引擎心跳到 GPU 提交
    participant App as 应用
    participant E as AbstractEngine
    participant S as Scene
    participant C as Camera
    participant R as RenderingManager
    participant G as GPU
    App->>E: runRenderLoop(callback)
    loop 每个动画帧
        alt 上下文正常
            E->>E: beginFrame
            E->>App: 调用渲染回调
            App->>S: render()
            S->>S: 动画与帧号
            S->>C: update()
            S->>R: render()
            R->>E: 编码绘制命令
            E->>E: endFrame
            E->>G: 提交命令
        else 上下文丢失
            E->>E: 跳过本帧
        end
    end
```

`runRenderLoop` 只把回调放进活动列表并请求一次帧源；之后每帧由 `_processFrame` 包裹 `beginFrame` 与 `endFrame`，在中间执行所有回调。`scene.render()` 同步执行并记录绘制命令，WebGPU 后端在 `endFrame` 调用 `flushFramebuffer(true)` 后才 `queue.submit`，GPU 完成时间由后端决定。

帧内状态提交点在 `Scene._renderFrame`：帧号、相机、活动网格与绘制命令都在同一同步调用中推进，跨设备提交在 `endFrame`。观察者可在此改写相机或渲染目标，所以绘制前还要 settle 目标。

```ts
// packages/dev/core/src/scene.pure.ts · Scene._renderFrame（节选）
this._frameId++;
this._defaultFrameBufferCleared = false;

this.onBeforeAnimationsObservable.notifyObservers(this);
if (!ignoreAnimations) {
    this.animate();
}
for (const step of this._beforeCameraUpdateStage) {
    step.action();
}

// 相机更新同样发生在同步帧内，必须在绘制前完成
if (updateCameras) {
    if (this.activeCameras && this.activeCameras.length > 0) {
        for (let cameraIndex = 0; cameraIndex < this.activeCameras.length; cameraIndex++) {
            const camera = this.activeCameras[cameraIndex];
            camera.update();
            // rig 相机逐个更新，省略细节
        }
    } else if (this.activeCamera) {
        this.activeCamera.update();
    }
}

if (this.customRenderFunction) {
    // 自定义渲染或 FrameGraph 接管时，标准相机绘制不会执行
    this.customRenderFunction(updateCameras, ignoreAnimations);
} else {
    this.onBeforeRenderObservable.notifyObservers(this);
    // 后续进入渲染目标、渲染组与后处理
}
```

### 加载：LoadAssetContainerAsync 的成功与失败

```mermaid
flowchart TD
  accTitle: 加载链路如何登记与释放令牌
  N0["登记 pending 令牌"]
  N1["异步 I/O"]
  N2["finally 移除令牌"]
  N3["插件抛错"]
  N4["Core 包装加载错误"]
  N5["场景就绪"]
  N0 -->|"先登记后进入"| N1
  N1 -->|"成功或失败都执行"| N2
  N2 -->|"令牌移除后"| N5
  N1 -->|"插件抛错"| N3
  N3 -->|"包装错误"| N4
  N4 -->|"仍须移除"| N2
```

加载链路的关键是“先登记 pending 令牌，再进入异步 I/O，最后在 `finally` 释放”。插件抛错时，Core 把插件错误包装成加载错误；但无论成功还是失败，令牌都必须移除，否则场景永远不就绪。

```mermaid
sequenceDiagram
    accTitle: 加载资产容器的成功与失败路径
    participant App as 应用
    participant L as SceneLoader
    participant P as 格式插件
    participant S as Scene
    participant C as AssetContainer
    App->>L: LoadAssetContainerAsync(url, scene)
    L->>S: addPendingData(token)
    L->>L: 选择插件并读取数据
    L->>P: loadAssetContainerAsync(...)
    alt 成功
        P-->>L: AssetContainer
        L->>C: populateRootNodes()
        L->>S: loadingPluginName 赋值
        L-->>App: AssetContainer
    else 失败
        P-->>L: 抛出异常
        L->>L: toLoadError 包装
        L-->>App: 拒绝 Promise
    end
    L->>S: removePendingData(token)
```

成功路径的提交点是 `assetContainer.populateRootNodes()` 与 `scene.loadingPluginName` 赋值；它们只说明资产已创建，不代表资产已加入场景。失败路径由 `finally` 负责释放令牌，但已经创建的部分对象仍可能留在容器或场景中，调用方需要在失败后检查并销毁。

```ts
// packages/dev/core/src/Loading/sceneLoader.ts · loadAssetContainerCoreAsync（节选）
const loadingToken = {};
scene.addPendingData(loadingToken);
const progressHandler = wrapProgress(onProgress);

try {
    const { plugin, data } = await loadDataAsync(fileInfo, scene, progressHandler, pluginExtension ?? null, name, pluginOptions);
    const asyncPlugin = toAsyncPlugin(plugin, fileInfo);
    if (!asyncPlugin.loadAssetContainerAsync) {
        throw createLoadError(fileInfo, loadAssetContainerNotSupportedMessage);
    }

    let assetContainer: AssetContainer;
    try {
        // 插件导入失败统一包装成带文件上下文的 SceneLoaderError
        assetContainer = await asyncPlugin.loadAssetContainerAsync(scene, data, fileInfo.rootUrl, progressHandler, fileInfo.name);
    } catch (error) {
        throw toLoadError(fileInfo, error);
    }

    // 根节点在返回前补齐；此时容器仍可暂不加入场景
    assetContainer.populateRootNodes();
    scene.loadingPluginName = plugin.name;
    return assetContainer;
} finally {
    // 所有路径都必须释放令牌，否则 scene.isReady() 永远为假
    scene.removePendingData(loadingToken);
}
```

### 输入：从键盘事件到相机位移

输入链路分成两段：事件回调只把按键码写入 `_keys`，下一帧 `FreeCamera._checkInputs()` 才调用 `inputs.checkInputs()` 计算运动。这种“事件收集 + 帧消费”的结构避免了高频 DOM 事件直接改矩阵，也让失焦清理有了明确位置。

```mermaid
sequenceDiagram
    accTitle: 键盘输入如何进入相机状态
    participant D as DOM
    participant I as SceneInputManager
    participant S as Scene
    participant K as 键盘输入组件
    participant C as FreeCamera
    participant M as CameraInputsManager
    D->>I: keydown
    I->>S: 通知 onKeyboardObservable
    S->>K: 回调写入 _keys
    Note over S: 下一帧
    S->>C: render 中 update()
    C->>M: checkInputs()
    M->>K: 链式检查
    K->>C: 修改相机运动
```

输入组件在 `attachControl` 时同时订阅场景键盘 Observable 与引擎失焦 Observable；`detachControl` 必须成对移除并把 `_keys` 清空。若只移除键盘订阅而忘了失焦清理，用户按住按键切出页面再回来时，相机仍会继续移动。

```ts
// packages/dev/core/src/Cameras/Inputs/freeCameraKeyboardMoveInput.ts · attachControl 与 detachControl（节选）
this._onCanvasBlurObserver = this._engine.onCanvasBlurObservable.add(() => {
    // 失焦时清空按键，避免切页后仍保持按下状态
    this._keys.length = 0;
});

public detachControl(): void {
    if (this._scene) {
        if (this._onKeyboardObserver) {
            this._scene.onKeyboardObservable.remove(this._onKeyboardObserver);
        }
        if (this._onCanvasBlurObserver) {
            this._engine.onCanvasBlurObservable.remove(this._onCanvasBlurObserver);
        }
        this._onKeyboardObserver = null;
        this._onCanvasBlurObserver = null;
    }
    // 清空状态，重新挂载时不能沿用旧按键
    this._keys.length = 0;
}
```

### 设备丢失：恢复、重建与失败边界

WebGPU 设备丢失由浏览器事件触发，恢复流程重新请求设备、重建引擎缓存，再通过引擎 Observable 通知容器等订阅者。这里的失败责任方是引擎：它记录错误并结束恢复；各对象的重建失败发生在各自的 `_rebuild` 中，已核对路径未显示统一回滚，完整回滚协议材料未说明。

```mermaid
sequenceDiagram
    accTitle: WebGPU 设备丢失后的恢复时序
    participant G as GPU
    participant E as WebGPUEngine
    participant A as 应用
    participant C as AssetContainer
    G-->>E: device.lost
    E->>E: 校验世代与当前设备
    E->>E: 标记 _contextWasLost
    E-->>A: onContextLostObservable
    E->>E: 启动一次恢复任务
    E->>G: 重新请求设备并初始化
    alt 重建成功
        E->>E: _rebuildGraphicsResources
        E-->>C: onContextRestored 事件
        C->>C: 重建几何与纹理
    else 重建失败
        E->>E: _onContextRestoreFailed
    end
```

丢失期间 `_processFrame` 会跳过绘制，但应用代码仍可运行；这正是为什么 `onContextLostObservable` 应该用于暂停业务逻辑，而不是等待渲染回调不再触发。恢复事件之后，`AssetContainer` 只重建自己仍持有的未入场景资产；已经加入场景的对象由引擎的底层资源重建与显式订阅恢复事件的资源类处理。

```ts
// packages/dev/core/src/Engines/webgpuEngine.pure.ts · device.lost.then（简化节选）
device.lost?.then((info) => {
    isAcquiredDeviceLost = true;
    this._lostDevices.add(acquiredDevice!);
    if (this._isDisposed) {
        this._settleContextLostRecovery(this._contextLostRecovery);
        return;
    }
    // 旧世代事件直接丢弃，不能覆盖新设备
    if (this._initGeneration !== initGen || this._device !== acquiredDevice) {
        return;
    }
    this._contextWasLost = true;
    this._deviceLossCount++;
    this._notifySubmitted();
    Logger.Warn("WebGPU context lost. " + info);

    // 已有恢复任务时只唤醒它，避免并发重建两套设备
    if (this._contextLostRecovery) {
        if (!attemptForThisInit.lost) {
            attemptForThisInit.lost = true;
            attemptForThisInit.notifyLost();
        }
        return;
    }
    const recovery = this._createContextLostRecovery();
    this._contextLostRecovery = recovery;
    this.onContextLostObservable.notifyObservers(this);
    // 省略启动重试、快照保存与释放检查，只保留核心重建与失败结算
    this._restoreEngineAfterContextLost(async () => {
        try {
            await this._initWithRecoveryRetryAsync(recovery);
        } catch (err) {
            this._settleContextLostRecovery(recovery, err);
        }
    });
});
```

### 状态矩阵：上下文生命周期

```mermaid
stateDiagram-v2
    accTitle: WebGPU 上下文生命周期
    [*] --> 运行中: 初始化完成
    运行中 --> 恢复中: 设备丢失
    恢复中 --> 运行中: 重建成功
    恢复中 --> 恢复中: 新设备再丢失
    恢复中 --> 恢复失败: 重建异常
    运行中 --> 已释放: dispose
    恢复中 --> 已释放: dispose
    恢复失败 --> 已释放: dispose
    恢复失败 --> [*]
    已释放 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 运行中 | 初始化完成，上下文未丢失 | 帧循环可提交绘制 | 正常渲染、dispose、触发设备丢失 |
| 恢复中 | 当前世代 `device.lost` | `_contextWasLost` 为真，帧循环跳过；只有单个恢复任务 | 等待，替换设备再丢失会重试 |
| 恢复失败 | 重建异常或重试耗尽 | 记录错误，恢复 Promise 拒绝，不通知 restored | 上层终止或重建引擎 |
| 已释放 | `dispose()` 被调用 | 后续丢失事件被忽略，恢复 Promise 被结算 | 不再使用该引擎 |

状态矩阵里最值得记住的是 `恢复中 -> 恢复中`：新设备在初始化期间再次丢失时，恢复任务不会重启，而是唤醒当前尝试继续请求下一个设备。恢复任务最多尝试 5 次，超过后才进入恢复失败；这避免了驱动持续掉线时的无限循环。

## 关键机制与设计取舍

这一节只保留四个最能体现 Babylon.js 取舍的机制：帧循环的排队权、观察者改写状态后的帧内提交、加载令牌与错误归责、WebGPU 设备丢失的世代隔离。每项先给读图目标与图，再给实现与边界。

### 机制：帧循环的排队权与取消

读图目标：看清“谁有权请求下一帧”，以及回调内停止循环时当前帧如何收尾。

```mermaid
sequenceDiagram
    accTitle: 帧循环的排队权与停止条件
    participant F as 浏览器帧源
    participant E as AbstractEngine
    participant R as 渲染回调
    F->>E: 触发帧
    E->>E: beginFrame
    E->>R: 执行活动回调
    R-->>E: 返回
    E->>E: endFrame
    alt 活动列表为空
        E->>E: 不排队下一帧
    else 仍有回调
        E->>F: 请求下一帧
    end
```

排队权属于 `AbstractEngine`，不属于 `Scene`：`_activeRenderLoops` 保存多个渲染回调，`_frameHandler` 保存当前帧请求句柄。只有列表非空且句柄为 0 时才续排，避免帧内重排或停止后仍空转；`stopRenderLoop` 移除回调并在列表为空时取消已排队的帧。

回调在帧内停止时，当前帧仍会执行 `endFrame`，但 `_renderLoop` 随后看到列表为空，不再请求下一帧。这个设计让“停止”是幂等的：多次调用只会取消一次句柄，也允许在回调中先 stop 再 run，不会产生悬挂的双帧请求。

```ts
// packages/dev/core/src/Engines/abstractEngine.pure.ts · stopRenderLoop 与 _renderLoop（节选）
public stopRenderLoop(renderFunction?: () => void): void {
    if (!renderFunction) {
        this._activeRenderLoops.length = 0;
        this._cancelFrame();
        return;
    }
    const index = this._activeRenderLoops.indexOf(renderFunction);
    if (index >= 0) {
        this._activeRenderLoops.splice(index, 1);
        // 只有最后一个回调被移除时才取消待执行帧
        if (this._activeRenderLoops.length === 0) {
            this._cancelFrame();
        }
    }
}

public _renderLoop(timestamp?: number): void {
    this._processFrame(timestamp);

    // 停止渲染中不再排队；句柄非 0 说明本帧内已经重新排过程，不能重复排队
    if (this._activeRenderLoops.length > 0 && this._frameHandler === 0) {
        this._queueNewFrameForRenderLoop();
    }
}
```

取舍在于把“何时渲染”集中在引擎，Scene 只负责“渲染什么”。代价是引擎无法替应用捕获回调异常：源码里 `_renderFrame` 直接循环调用，异常会跳过 `endFrame` 并冒泡到帧源；需要隔离的应用应在回调外层自行 try/catch，或为每个 Scene 包一层保护。

### 机制：观察者改写状态后的帧内提交

读图目标：看清相机观察者修改输出目标或切换相机后，帧如何避免画到已释放目标。

```mermaid
flowchart TD
    accTitle: 观察者改写相机与输出目标后的提交检查
    A([进入相机渲染]):::entry --> B[通知相机观察者]:::core
    B --> C{目标已变化}:::warn
    C -->|否| E[绑定并绘制]:::core
    C -->|是| D[有界重校验目标]:::warn
    D --> E
    D --> F{目标已释放}:::danger
    F -->|是| G([跳过绘制]):::danger
    F -->|否| E
    E --> H([后处理并完成]):::ok
```

`onBeforeCameraRenderObservable` 与 `onAfterRenderTargetsRenderObservable` 允许用户代码换相机、换输出目标或调整预通道。Scene 在通知之后读取 `camera.outputRenderTarget`，把它 settle 为本帧的目标；如果 RTT 渲染期间目标被释放，后续绘制会跳过，而不是回退到屏幕 framebuffer。

```mermaid
flowchart TD
  accTitle: 相机切换的有界检查流程
  N0["检查目标与预通道"]
  N1["达到 8 次上限"]
  N2["当前帧不绘制相机"]
  N3["留到下一帧"]
  N4["预通道就绪且原相机在场景"]
  N5["固定原相机完成本帧"]
  N6["帧末应用新选择"]
  N0 -->|"未稳定继续检查"| N1
  N1 -->|"到上限仍未稳定"| N2
  N2 -->|"延迟最终选择"| N3
  N0 -->|"第四次检查后满足"| N4
  N4 -->|"先固定原相机"| N5
  N5 -->|"帧末应用新选择"| N6
```

相机切换则用有界循环处理：每次切换都重新检查目标与预通道，最多检查 8 次；若到上限仍未稳定，当前帧不绘制相机，把最终选择留到下一帧。第四次检查后若预通道已就绪且原相机仍在场景，实现会先固定该相机完成本帧，再在帧末应用观察者的新选择。

```ts
// packages/dev/core/src/scene.pure.ts · Scene._renderForCamera（节选）
const settledOutputRenderTarget = camera.outputRenderTarget;
const outputTargetSwappedBeforeRenderTargets = settledOutputRenderTarget !== initialOutputRenderTarget;
let needRebind = outputTargetSwappedBeforeRenderTargets;

// ……渲染目标可能在此期间被观察者改写或释放……

const settledOutputDisposed = () => !!settledOutputRenderTarget && !settledOutputRenderTarget.renderTarget;

// 渲染目标结束后重绑被 settle 的目标，若它已释放则不能回退到默认帧缓冲
if (needRebind && !this.prePass && !settledOutputDisposed()) {
    if (needClearOnRebind) {
        this._bindCameraOutputFrameBufferWithClearPolicy(this._activeCamera, settledOutputRenderTarget);
    } else {
        this._bindFrameBuffer(this._activeCamera, false, settledOutputRenderTarget);
    }
    this.updateTransformMatrix();
}

this.onAfterRenderTargetsRenderObservable.notifyObservers(this);

// 目标在帧内被释放时，跳过相机绘制与后处理，避免误画到屏幕
if (!settledOutputDisposed()) {
    // ……准备后处理并调用 RenderingManager.render……
}
```

取舍是“允许观察者侵入帧内”换来了扩展性，代价是渲染前的 settle 与重校验逻辑变得复杂。若项目不需要帧内改相机或 RTT，完全可以去掉这些分支，把相机选择放在 `render()` 之前；但一旦保留观察者扩展点，就必须守住“目标释放后不绘制”和“相机选择有界收敛”两条不变量。

### 机制：加载令牌与错误归责

读图目标：看清一次加载从登记到清理的完整边界，以及失败时谁负责移除令牌。

```mermaid
flowchart TD
    accTitle: 加载令牌与插件适配的失败清理
    A([调用加载]):::entry --> B[(登记 pending 令牌)]:::store
    B --> C[选择插件并读取数据]:::core
    C --> D[[适配同步与异步插件]]:::core
    D --> E{导入成功}:::warn
    E -->|是| F([返回资源并移除令牌]):::ok
    E -->|否| G([拒绝并移除令牌]):::danger
```

令牌是每次加载新建的空对象，按引用加入 `Scene._pendingData`；`isLoading` 只看数组长度，`isReady` 在数组非空时直接返回假。`removePendingData` 在移除最后一个令牌时通知 `onDataLoadedObservable` 并重启快速就绪检查，因此它既是清理点，也是加载完成信号的提交点。

插件失败有两类：同步插件用 `onError` 或假值报告，由 `toAsyncPlugin` 转为拒绝；异步插件抛错由 `toLoadError` 包装。无论哪类，`finally` 都会释放令牌；但插件选择阶段可能抛普通 Error，不能假设都是 `SceneLoaderError`。

```ts
// packages/dev/core/src/Loading/sceneLoader.ts · importMeshCoreAsync（节选）
const loadingToken = {};
scene.addPendingData(loadingToken);

try {
    const { plugin, data, responseURL } = await loadDataAsync(fileInfo, scene, progressHandler, pluginExtension ?? null, name, pluginOptions);

    if (plugin.rewriteRootURL) {
        fileInfo.rootUrl = plugin.rewriteRootURL(fileInfo.rootUrl, responseURL);
    }

    let result: ISceneLoaderAsyncResult;
    try {
        result = await toAsyncPlugin(plugin, fileInfo).importMeshAsync(meshNames, scene, data, fileInfo.rootUrl, progressHandler, fileInfo.name);
    } catch (error) {
        // 插件错误补上文件与 URL 上下文，调用方只需识别 SceneLoaderError
        throw toLoadError(fileInfo, error);
    }

    // 成功后才更新场景的加载元数据，避免失败加载污染统计
    scene.loadingPluginName = plugin.name;
    scene.importedMeshesFiles.push(fileInfo.url);
    return result;
} finally {
    // 成功、失败或取消都必须移除令牌，isLoading 才能回落
    scene.removePendingData(loadingToken);
}
```

取舍是 Core 只提供“令牌生命周期”，不提供通用的取消句柄：调用方不能让一次加载 Promise 自动中止，除非插件在 `dispose` 时主动 abort 请求。这保持了协议简单，也意味着业务层若要支持取消，需要在插件或请求层自行补一层 AbortSignal 映射。

### 机制：设备丢失的世代隔离与恢复所有权

读图目标：看清迟到的 `device.lost` 为什么不能覆盖新设备，以及为什么只能有一个恢复任务。

```mermaid
flowchart TD
    accTitle: 设备丢失事件的世代校验与单次恢复
    A([device.lost 事件]):::entry --> B{仍是当前世代}:::core
    B -->|否| C([忽略旧事件]):::danger
    B -->|是| D[标记上下文丢失]:::warn
    D --> E{已有恢复任务}:::warn
    E -->|是| F([唤醒当前恢复]):::async
    E -->|否| G[创建恢复并重建]:::core
    G --> H([通知上下文已恢复]):::ok
```

`_initGeneration` 在每次初始化尝试时递增，`device.lost` 回调闭包捕获本次 `initGen`；回调先比较世代、再比较 `_device` 与 `acquiredDevice`，最后检查 `_isDisposed`。任一不满足就丢弃事件，避免旧设备丢失把新设备标记为丢失，或在释放后继续重建。

恢复所有权收在单个 `_contextLostRecovery` 上。替换设备在恢复期间再丢失时，新事件只唤醒当前尝试，由原循环继续请求下一个设备；恢复 Promise 由 `_settleContextLostRecovery` 统一结算，等待者只会收到一次 resolve 或 reject。

```ts
// packages/dev/core/src/Engines/webgpuEngine.pure.ts · 世代判断与恢复结算（节选）
const initGen = ++this._initGeneration;
attemptForThisInit.initGen = initGen;

const isCurrentInitActive = () =>
    !this._isDisposed &&
    !isAcquiredDeviceLost &&
    !attemptForThisInit.lost &&
    this._initGeneration === initGen &&
    this._device === acquiredDevice;

// …在初始化等待点，Promise.race 之后检查是否仍为当前尝试……
if (this._initGeneration !== initGen) {
    throw WebGPUEngine._InitSuperseded;
}

private _settleContextLostRecovery(recovery: WebGPUEngine["_contextLostRecovery"], error?: unknown): void {
    if (!recovery) {
        return;
    }
    if (this._contextLostRecovery === recovery) {
        this._contextLostRecovery = null;
    }
    if (recovery.settled) {
        return;
    }
    // 只结算一次：成功 resolve，失败 reject
    recovery.settled = true;
    if (error !== undefined) {
        recovery.reject(error);
    } else {
        recovery.resolve();
    }
}
```

取舍是用更多状态字段换取可证明的单次恢复，覆盖旧事件、并发恢复、释放竞态与恢复失败。代价是测试必须覆盖竞态；更简单的替代是失败后重建整个引擎，代价是丢失场景状态。

## 实践建议与设计启示

```mermaid
classDiagram
  accTitle: 迁移时应复用的四条边界
  class N0["Babylon.js 设计"]
  class N1["帧的所有权"]
  class N2["异步令牌的生命周期"]
  class N3["资源所有权"]
  class N4["异步资源的世代"]
  N0 ..> N1 : 可复用边界
  N0 ..> N2 : 可复用边界
  N0 ..> N3 : 可复用边界
  N0 ..> N4 : 可复用边界
```

把 Babylon.js 的设计迁移到自己的项目时，最值得复用的不是某个类名，而是四条边界：帧的所有权、异步令牌的生命周期、资源所有权、异步资源的世代。下面先给出最小接入，再给出部署、选型、排障与迁移对照。

### 接入路径：模块、初始化与最小运行

最小应用需要四个模块组：创建后端与场景、安装相机与灯光、注册动态加载器、加载模型并启动渲染循环。下图按初始化顺序串联这些模块，模型地址是唯一的外部输入。

```mermaid
flowchart TD
    accTitle: 最小应用的模块与初始化顺序
    A([renderCanvas]):::entry --> B[注册动态加载器]:::core
    B --> C[引擎与场景]:::core
    C --> D[[加载资产容器]]:::async
    D --> E[加入场景]:::core
    E --> F([runRenderLoop]):::ok
    G[/BoomBox.glb/]:::external --> D
    C --> H[WebGL 或 WebGPU]:::external
```

模块与职责的对应关系如下。`registerBuiltInLoaders` 只注册工厂元数据，真正的 glTF 解析器在第一次加载 `.glb` 时才动态导入；因此构建产物必须保留这些动态 chunk，不能把所有加载器都手动内联到一个入口。

```text
packages/dev/
├── core/src/
│   ├── Engines/engineFactory.ts
│   ├── scene.pure.ts
│   ├── Loading/sceneLoader.ts
│   └── assetContainer.ts
└── loaders/src/dynamic.ts
```

| 模块 | 作用 | 关键符号 |
| --- | --- | --- |
| `@babylonjs/core/Engines/engineFactory` | 选择 WebGPU、WebGL 或 `NullEngine` | `EngineFactory.CreateAsync` |
| `@babylonjs/core/scene` | 创建场景并挂载渲染编排 | `Scene` |
| `@babylonjs/core/Cameras/arcRotateCamera` | 提供环绕相机与输入 | `ArcRotateCamera.attachControl` |
| `@babylonjs/core/Loading/sceneLoader` | 加载资产容器 | `LoadAssetContainerAsync` |
| `@babylonjs/loaders/dynamic` | 注册按需加载的格式工厂 | `registerBuiltInLoaders` |
| `@babylonjs/core/Materials/standardMaterial` | 提供标准材质及其副作用注册 | `StandardMaterial` |

```ts
// 最小可运行示例：在已有 <canvas id="renderCanvas"> 的模块入口中执行
import { EngineFactory } from "@babylonjs/core/Engines/engineFactory";
import { Scene } from "@babylonjs/core/scene";
import { ArcRotateCamera } from "@babylonjs/core/Cameras/arcRotateCamera";
import { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight";
import { MeshBuilder } from "@babylonjs/core/Meshes/meshBuilder";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { LoadAssetContainerAsync } from "@babylonjs/core/Loading/sceneLoader";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { registerBuiltInLoaders } from "@babylonjs/loaders/dynamic";

const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
const engine = await EngineFactory.CreateAsync(canvas, { adaptToDeviceRatio: true });
const scene = new Scene(engine);

const camera = new ArcRotateCamera("camera", -Math.PI / 2, Math.PI / 3, 5, Vector3.Zero(), scene);
camera.attachControl(true);

const light = new HemisphericLight("light", new Vector3(0, 1, 0), scene);
light.intensity = 0.8;

const ground = MeshBuilder.CreateGround("ground", { width: 6, height: 6 }, scene);
const material = new StandardMaterial("groundMat", scene);
material.diffuseColor = new Color3(0.2, 0.35, 0.5);
ground.material = material;

// 必须先注册，再调用加载 API；解析器会在首次加载对应格式时动态导入
registerBuiltInLoaders();
const container = await LoadAssetContainerAsync("https://playground.babylonjs.com/scenes/BoomBox.glb", scene);
container.addAllToScene();

engine.runRenderLoop(() => scene.render());
window.addEventListener("resize", () => engine.resize());
```

这段代码把“加载完成”与“加入场景”分成两步，便于加入前检查包围盒、替换材质或做实例化。

追求最短路径时，用 `AppendSceneAsync` 替换容器两步；要彻底接管渲染，则在场景创建后构建 `FrameGraph` 并设置 `scene.frameGraph`。

### 部署边界：浏览器、GPU 与资源服务器

部署时真正需要规划的是三条边界：浏览器标签页内的运行时、设备侧的图形上下文、资源服务器。Babylon.js 本身不启动服务，也不缓存跨会话的模型；它把网络读取交给浏览器，把 GPU 资源交给 WebGL/WebGPU 上下文。

```mermaid
flowchart TD
    accTitle: 浏览器运行边界与外部依赖
    subgraph Tab[浏览器标签页]
        A[应用与 Babylon 运行时]:::core
        B[(Scene 与 GPU 资源)]:::store
    end
    subgraph Device[图形设备]
        C[WebGL 或 WebGPU]:::external
    end
    subgraph Server[资源服务器]
        D[/模型贴图与 WASM/]:::external
    end
    A --> B
    B --> C
    A -->|HTTP| D
    D -.->|CORS| A
```

资源服务器需要正确返回模型与贴图的 MIME、允许跨域读取，并为动态导入的加载器 chunk 保留独立文件。`loadDataAsync` 只在 URL 有扩展名但未注册对应插件时发 `HEAD` 请求按 `Content-Type` 再选；没有扩展名则直接失败。WebGPU 的 shader 编译依赖可选 WASM 工具链，生产环境应自托管这些资源，避免依赖公共 CDN。

依赖版本应以仓库当前发布包为准。本文核对时 `@babylonjs/core` 与 `@babylonjs/loaders` 均为 `9.40.0`；下面的 `package.json` 片段只声明这两个直接依赖，注释不支持 JSON，因此版本说明放在代码块外。

```json
{
  "dependencies": {
    "@babylonjs/core": "^9.40.0",
    "@babylonjs/loaders": "^9.40.0"
  }
}
```

### 选型决策：WebGPU、WebGL 与 NullEngine

选型的第一个问题是“是否需要真实 GPU 渲染”，第二个问题是“是否需要 WebGPU 独有能力”。`EngineFactory` 适合作为默认入口；需要计算着色器或明确的 WebGPU 行为时，应直接创建 `WebGPUEngine` 并在不支持时给出产品级降级，而不是让工厂悄悄切到 WebGL。

```mermaid
flowchart TD
    accTitle: 图形后端选型决策
    A([浏览器与需求]):::entry --> B{浏览器支持 WebGPU}:::core
    B -->|是| C{需要 WebGPU 特性}:::warn
    B -->|否| D{WebGL2 可用}:::warn
    C -->|是| E[WebGPUEngine]:::ok
    C -->|否| D
    D -->|是| F[Engine 即 WebGL]:::ok
    D -->|否| G([无渲染环境用 NullEngine]):::warn
```

读图时先看浏览器的 WebGPU 可用性，再看产品是否需要新特性；只有不需要新特性时才让 WebGL2 兜底。没有真实 GPU 的测试环境才落到 `NullEngine`，它不能替代生产渲染。

| 场景 | 选择 | 代价与注意事项 |
| --- | --- | --- |
| 通用产品页，希望尽量用新后端 | `EngineFactory.CreateAsync` | 自动回退；一旦适配器取得，WebGPU 初始化失败不再回退 |
| 需要计算着色器或 WebGPU 专属能力 | 直接 `WebGPUEngine` + `initAsync` | 必须在创建场景前决定；不支持时应明确提示用户 |
| 兼容旧浏览器或依赖 WebGL 扩展 | `new Engine(canvas)` | 只走 WebGL 路径，需自行检测扩展 |
| CI、单元测试、无 GPU 环境 | `new NullEngine()` | 不产生像素，不能验证 shader 与驱动行为 |

渲染管线也有类似取舍：固定管线足够时优先 `scene.render()`；需要在固定管线之外叠加少数 pass 时，单独创建 `FrameGraph` 并手动 `execute()`；要让帧图完全接管场景时，才设置 `scene.frameGraph`，并接受 `activeCamera` 被清空、指针相机需另设的语义变化。

### 排障决策：黑屏、加载失败与设备丢失

```mermaid
flowchart TD
  accTitle: 排障检查顺序与症状分类
  N0["排障"]
  N1["帧有没有跑"]
  N2["资源有没有进场景"]
  N3["相机有没有选中"]
  N4["检查材质与 shader"]
  N5["加载未完成"]
  N6["引擎报告设备丢失"]
  N7["相机或画布配置异常"]
  N0 -->|"先判断帧"| N1
  N1 -->|"再判断资源"| N2
  N2 -->|"再判断相机"| N3
  N3 -->|"再检查材质与 shader"| N4
  N0 -->|"区分症状"| N5
  N0 -->|"区分症状"| N6
  N0 -->|"区分症状"| N7
```

排障应先判断“帧有没有跑”“资源有没有进场景”“相机有没有选中”，再检查材质与 shader。下面这张决策图把最常见的三个可观察症状分开：加载未完成、引擎报告设备丢失、相机或画布配置异常。

```mermaid
flowchart TD
    accTitle: 黑屏、加载失败与设备丢失的排查路径
    A([画面异常]):::entry --> B{加载是否完成}:::core
    B -->|否| C[检查插件注册与网络]:::warn
    B -->|是| D{引擎是否报丢失}:::warn
    D -->|是| E[监听恢复并重建资产]:::warn
    D -->|否| F{相机与画布尺寸}:::core
    F -->|异常| G[检查相机与画布]:::warn
    F -->|正常| H[检查材质与着色器]:::ok
```

读图顺序是先确认加载与设备状态，再检查相机与画布，最后才怀疑材质与 shader。资源尚未进入场景时，调整 shader 不会改变画面。

| 可观察症状 | 下一步检查 | 处理原则 |
| --- | --- | --- |
| 抛出 `No camera defined` | `scene.activeCamera` 与 `activeCameras` 是否为空 | 设置活动相机；FrameGraph 模式改设 `cameraToUseForPointers` |
| 加载 Promise 拒绝，提示找不到插件 | 是否在加载前调用 `registerBuiltInLoaders()` | 注册后再加载；确认动态 chunk 可被服务器访问 |
| 模型加载成功但画面没有 | 是否调用了 `container.addAllToScene()` | 容器只持有资产，不自动加入场景活动集合 |
| 画面冻结但无异常 | 是否处于后台标签、`maxFPS` 是否限帧、上下文是否丢失 | 监听 `onContextLostObservable`；必要时开启后台渲染 |
| 切页后相机持续移动 | 输入是否在失焦时清空按键 | 保留 `onCanvasBlurObservable` 清理，并成对 attach/detach |
| 设备恢复后纹理发黑或着色器报错 | 自定义 GPU 资源是否监听 restored 并重建 | 为自定义资源注册 `onContextRestoredObservable` 重建钩子 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 多个 Scene 共享一个帧源，渲染回调可能中途停止 | 帧请求只由调度器拥有，停止后不续排 | 把 RAF 换成 WebXR、服务端时钟或测试帧源 | 回调内 stop，断言当前帧结束且下一帧不执行 |
| 观察者可在帧内改相机、RTT 与渲染路径 | 状态提交前 settle 目标，对重入设置有界检查 | 观察者模型换成事件总线或 ECS 系统时，要保留目标版本检查 | 在回调中释放输出目标，断言不落到屏幕缓冲 |
| 格式插件可静态或动态注册，旧插件同步返回 | Core 定义协议，适配器统一失败形式 | 接入第三方 SDK 时，把 callback 适配成 Promise 并保留错误上下文 | 同步失败插件应拒绝 Promise；未注册格式应可诊断 |
| 加载可能失败、并发、取消 | 每次操作一个令牌，`finally` 释放 | 用 AbortSignal 或请求上下文替换空对象令牌 | 并发两次加载，一次失败不提前置 ready |
| 设备丢失可能并发、迟到、发生在释放后 | 会话世代隔离旧事件，单次恢复拥有者 | 换成 WebSocket、Worker 或 GPU 会话时，保留 generation 字段 | 旧会话事件到达，断言不覆盖新会话 |
| 资产可在不显示时预加载、显示后复用 | 资产所有权与场景活动集合分离 | 换成 ECS 预制体时，保留 add/remove 与 dispose 的区别 | 移除后可再次加入；销毁后不可复用 |

### 设计原则与简化条件

- **先定所有权，再定接口。** `Scene` 不拥有 GPU 上下文、容器不拥有已入场景资产、恢复任务只属于当前世代；::principle[接口只暴露所有权允许的操作]。
- **异步操作必须有成对的开始与结束。** pending 令牌、恢复 Promise、帧句柄都只有一个提交点；==缺少释放路径的异步边界，最终都会变成状态泄漏==。
- **允许扩展，但给扩展设边界。** 观察者、插件、帧图都能改变行为，因此需要 settle、适配器与有界重试；没有这些边界，扩展点会变成不可预测的全局副作用。
- **恢复不是回滚。** 设备恢复只保证资源重新创建，不保证业务状态、GPU 计算结果或动画时间回到丢失前；应用需要自己保存可恢复的业务状态。

如果项目只有单个场景、单相机、固定渲染目标，并且设备丢失时直接刷新页面，可以省去有界重校验、FrameGraph 接管和完整恢复状态机。

但仍应保留“停止后不续排”“加载令牌 finally 释放”“旧异步结果不覆盖新会话”三条契约。它们与引擎规模无关，却能挡住常见竞态与泄漏。

## 参考来源

### 相关高星 GitHub 仓库

- [mrdoob/three.js](https://github.com/mrdoob/three.js) 是另一套浏览器 3D 库，适合对照其渲染循环、材质与后处理组织方式，理解 Babylon.js 为何把 Scene 与 Engine 分开。
- [playcanvas/engine](https://github.com/playcanvas/engine) 同样同时支持 WebGPU 与 WebGL2，可对照其设备抽象与资源生命周期设计，尤其是上下文恢复与渲染管线组织。
- [google/model-viewer](https://github.com/google/model-viewer) 展示了面向终端用户的 glTF 查看器如何封装加载、相机与交互，可对照本文的“资产容器 + 最小接入”路径。
- [KhronosGroup/glTF](https://github.com/KhronosGroup/glTF) 是 glTF 规范与工具仓库，帮助理解格式插件在解析与资源引用上的边界。

### 相关深度文章与官方资料

- [Babylon.js 官方文档](https://doc.babylonjs.com/) 是运行时 API、场景、相机、材质与工具的权威入口，适合作为源码走读后的查阅索引。
- [WebGPU Support](https://doc.babylonjs.com/setup/support/webGPU) 说明 Babylon.js 的 WebGPU 支持范围、异步初始化方式与 WebXR 限制，可用于核对本文的后端选择与初始化路径。
- [Loading Any File Type](https://doc.babylonjs.com/features/featuresDeepDive/importers/loadingFileTypes) 给出 `registerBuiltInLoaders`、`LoadAssetContainerAsync` 与 `AppendSceneAsync` 的官方用法，是本文加载章节的直接依据。
- [Asset Containers](https://doc.babylonjs.com/features/featuresDeepDive/importers/assetContainers) 解释容器的预加载、加入/移出场景与模板实例化语义，帮助理解资产所有权为何与场景活动集合分离。
- [Frame Graph](https://doc.babylonjs.com/features/featuresDeepDive/frameGraph/) 介绍 FrameGraph 的模块化目标、纹理复用与可视化编辑，可作为本文渲染编排章节的延伸。
- [Frame Graph Basic Concepts and Getting Started](https://doc.babylonjs.com/features/featuresDeepDive/frameGraph/frameGraphBasicConcepts) 说明 DAG、任务资源声明、`buildAsync` 与 `execute` 的关系，以及帧图接管 Scene 后活动相机的语义变化。
- [WebGPU 规范](https://www.w3.org/TR/webgpu/) 定义 `GPUDevice`、设备丢失与资源生命周期，适合在实现自定义恢复逻辑时核对浏览器行为。
- [MDN: GPUDevice.lost](https://developer.mozilla.org/en-US/docs/Web/API/GPUDevice/lost) 提供设备丢失 Promise 的接口说明，帮助理解为何恢复必须处理迟到事件与已释放设备。
