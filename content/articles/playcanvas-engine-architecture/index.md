---
slug: playcanvas-engine-architecture
title: PlayCanvas Engine 源码导读：浏览器 3D 引擎的边界、资源与帧图
summary: 沿一次模型加载、场景装配和每帧提交的真实链路，拆解 PlayCanvas Engine 的应用壳层、ECS、资源管线、帧图与图形设备，解释关键不变量、失败边界和可迁移的实现方式。
topics:
- open-source
tags:
- architecture
- runtime
- entity-component-system
- frame-graph
- webgl-context-loss
language: zh
status: published
access: free
published_at: 2026-12-25T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/playcanvas/engine
  references:
  - https://deepwiki.com/playcanvas/engine
  generated_at: 2026-12-25T11:30:07.169Z
---

## 核心结论

PlayCanvas Engine 的核心不是“把场景画出来”这一件事，而是把浏览器里三类不同寿命的状态拆开：**场景状态**由 `Entity` 与 `ComponentSystem` 持有，**外部资源状态**由 `AssetRegistry` 与 `ResourceLoader` 转换，**GPU 状态**由 `GraphicsDevice` 持有。

- ==生产入口应默认选择 `AppBase`，把 `Application` 视作兼容层==。前者等待异步设备创建，并按 `AppOptions` 只注册需要的系统和处理器；后者的同步构造与全量注册会影响 WebGPU 接入和 `tree-shaking`。
- ==组件数据写入由系统集中持有，实体只是按 id 暴露组件对象==。`ComponentSystem.addComponent` 同时写入 `store[entity.guid]`、`entity[componentId]` 与 `entity.c[componentId]`，失败前置条件在 `Entity.addComponent` 就已经拦截。
- ==同一 URL 与类型的并发加载只抓取一次，失败不会进入缓存==。`ResourceLoader` 用 `_requests` 合并等待者，用 `_cache` 保存成功结果；失败时只广播错误并清理请求表。
- ==失败资产仍会被标记为 `loaded=true`，调用方必须依赖 `error` 事件而不是 `loaded` 布尔值==。这是当前源码的真实行为，也是资源状态最容易被误判的边界。
- ==帧图先确定 pass 拓扑，再把剔除结果填入 pass 读取的数据==。`AppBase.renderComposition` 依次调用 `renderer.update`、`buildFrameGraph`、`cull` 和 `FrameGraph.render`，把“结构”与“可见性”分开处理。

## 背景

PlayCanvas Engine 是一个运行在浏览器或 worker 环境中的 ES Module 引擎，不是由独立后端服务组成的系统。`README` 与官方手册把它定位为基于 WebGPU 和 WebGL 2 的 Web 3D 引擎，同时提供 ECS、资源系统、动画、物理、声音、输入、XR 与高斯泼溅等能力。

本文以 2026-12-25 的 `dev` 分支快照 `c76b6ff`（`2.26.0-beta.5`）为准，借助 DeepWiki 的源码检索线索，再回到仓库源码、测试和官方文档核对。材料未说明的设计意图，本文会标注为“架构解读”。

## 深入分析

下面沿“系统全景 → 核心组件 → 核心运行链路 → 关键机制”展开，每一节先给出关系图，再回到源码核对不变量和失败边界。

## 系统全景

### 一个真实用例与约束

设想一个家具产品配置器：页面加载一个 GLB 模型和几张贴图，创建相机与平行光，用户切换材质时继续异步加载新的 `material` 和 `texture`；窗口缩放、标签页切后台后继续渲染，低端设备可能触发 GPU 上下文丢失。

这个用例里，业务代码要的是“场景每帧可见”，资源管线要的是“URL 最终变成 `Asset.resource`”，渲染管线要的是“相机、图层和材质变成 GPU 命令”。三者共享同一个应用实例，但失败方式和生命周期完全不同。

```mermaid
flowchart TD
    accTitle: PlayCanvas 应用内的主要子系统与依赖方向
    subgraph App[应用与场景]
        A([AppBase]):::entry
        B[组件系统注册表]:::core
        C[(实体与组件)]:::store
    end
    subgraph Assets[资源管线]
        D[资产注册表]:::core
        E[资源加载器]:::core
    end
    subgraph Render[渲染管线]
        F[渲染器与帧图]:::core
    end
    subgraph Platform[平台边界]
        G[图形设备]:::core
        H[浏览器图形层]:::external
    end
    A --> B --> C
    A --> D --> E
    A --> F --> G
    E -->|创建资源| G
    G --> H
```

图中的实线表示持有或调用，不表示 import 只能单向流动。`AppBase` 聚合注册表、资源加载器、场景与帧图；资源处理器在打开纹理或模型时使用图形设备；帧图最终通过设备提交。==职责按状态寿命拆分，而不是按目录拆分==。

### 组件与职责边界

| 子系统 | 主要功能 | 组件与入口 | 调用方 | 输入 → 输出 | 状态归属 | 源码路径或符号 |
| --- | --- | --- | --- | --- | --- | --- |
| 应用与场景 | 初始化、启动、帧循环、生命周期销毁 | `AppBase`、`Application`、`AppOptions` | 业务代码、Editor 导出应用 | `canvas` 与选项 → 运行中的应用实例 | `root`、`scene`、`systems`、`assets`、`loader`、`frameGraph` | `src/framework/app-base.js`、`src/framework/application.js` |
| 场景行为 | 层级变换、组件挂载与更新 | `Entity`、`ComponentSystemRegistry`、`ComponentSystem` | 业务代码、脚本、场景加载器 | 组件类型与数据 → 实体上的组件对象 | `entity.c`、`system.store`、层级启用状态 | `src/framework/entity.js`、`src/framework/components/system.js`、`src/framework/components/registry.js` |
| 资源管线 | 下载、解析、依赖补丁、缓存与事件 | `AssetRegistry`、`ResourceLoader`、`ResourceHandler`、`ResourceParser` | 业务代码、组件、`AppBase.preload` | URL 与类型 → `Asset.resource` / `resources` | `asset.loaded/loading`、`loader._cache/_requests`、handler 状态 | `src/framework/asset/asset-registry.js`、`src/framework/handlers/loader.js`、`src/framework/handlers/handler.js` |
| 渲染管线 | 图层组合、剔除、pass 构建、帧图执行 | `ForwardRenderer`、`FrameGraph`、`RenderPassForward` | `AppBase.renderComposition`、相机自定义 pass | `Scene` 与 `LayerComposition` → 渲染通道 → GPU 提交 | `frameGraph.passes`、渲染目标操作、剔除结果 | `src/scene/renderer/forward-renderer.js`、`src/scene/frame-graph.js`、`src/scene/renderer/render-pass-forward.js` |
| 图形后端 | 统一 WebGL 2 / WebGPU 资源与命令接口 | `GraphicsDevice`、`WebglGraphicsDevice`、`WebgpuGraphicsDevice` | 渲染器、纹理、缓冲区、帧图 | 资源描述与命令 → 底层上下文状态 | `textures`、`buffers`、`targets`、`shaders`、`contextLost` | `src/platform/graphics/graphics-device.js`、`src/platform/graphics/webgl/webgl-graphics-device.js`、`src/platform/graphics/webgpu/webgpu-graphics-device.js` |

这里的划分依据是“状态失效方式”而不是目录结构。场景状态可以在每帧被脚本读写；资源状态由网络和解析器决定，可能跨多帧完成；GPU 状态在上下文丢失时整体失效，但 CPU 侧的场景图仍应保留。

合并边界的代价很直接：如果资源加载器直接操作场景组件，网络失败会污染实体行为；如果图形设备持有场景语义，上下文恢复就必须理解业务对象；如果帧图依赖渲染器内部临时状态，pass 就无法独立测试。当前源码把“谁创建、谁持有、谁销毁”写在对象字段和方法里，而不是交给全局管理器。

### 设计与实践

- **核心设计**：单一应用实例内用“组合 + 事件 + 显式注册”组织子系统；`AppBase` 负责装配顺序，子系统之间通过对象引用和事件协作。
- **必须守住的不变量**：设备必须在 `AppBase.init` 前创建；系统和资源处理器必须在 `start` 前注册；资源释放由持有者负责，GPU 资源的恢复入口集中在 `GraphicsDevice`。
- **依赖层级的文档约定**：仓库 `AGENTS.md` 规定 `core → platform → scene → framework` 的分层，低层不得 import 高层；文档记录了一个已知例外：`CameraComponent` 在 `scene` 层被使用。这是开发约定，本次核对没有发现运行时强制检查。
- **可迁移实践**：适合需要按需打包、多后端或可恢复运行时的前端引擎/编辑器。代价是装配代码变长、跨系统调试需要沿事件追踪；更简单的替代是单页 demo 直接使用 `Application` 或手写一个渲染循环。最小契约是“显式注册表 + 可重复销毁 + 设备丢失事件”，不要把它做成隐式单例。边界测试可以写：只注册 `RenderComponentSystem`，再调用 `entity.addComponent('sound')`，预期返回 `null` 并看到调试错误，而不是静默创建空组件。

## 核心组件逐一拆解

### 1. 应用壳层：AppBase 与 Application

`AppBase` 负责“装配并驱动一帧”，`Application` 是把全部内置系统和资源处理器一次性注册进去的便利子类。官方文档明确新代码优先使用 `AppBase`，`Application` 的同步构造无法创建 WebGPU 设备，并会把完整引擎带进包体。

```mermaid
classDiagram
    accTitle: 应用壳层的关键类型与所有权
    class Application
    class AppBase {
        +root Entity
        +scene Scene
        +systems ComponentSystemRegistry
        +assets AssetRegistry
        +loader ResourceLoader
        +frameGraph FrameGraph
        +init(options)
        +start()
        +update(dt)
        +render()
    }
    class AppOptions {
        +graphicsDevice GraphicsDevice
        +componentSystems Array
        +resourceHandlers Array
    }
    class ComponentSystemRegistry {
        +list Array
        +add(system)
    }
    class AssetRegistry {
        +load(asset)
    }
    class ResourceLoader {
        +load(url, type, callback)
    }
    class Entity {
        +guid string
        +c object
        +addComponent(type, data)
    }
    class FrameGraph {
        +passes Array
        +compile()
        +render(device)
    }
    Application --|> AppBase
    AppBase *-- ComponentSystemRegistry : systems
    AppBase *-- AssetRegistry : assets
    AppBase *-- ResourceLoader : loader
    AppBase *-- Entity : root
    AppBase *-- FrameGraph : frameGraph
    AppBase ..> AppOptions : init
    AssetRegistry ..> ResourceLoader : 使用
```

这里最决定行为的是 `AppBase` 对注册表和资源的组合。`AppOptions` 是 `init` 的参数，不是全局配置；`Application` 在构造函数中创建设备并填充选项，而 ==`AppBase` 可以接收外部设备，也能只注册部分系统==。

| 入口 | 构造行为 | 注册内容 | 适用场景 | 主要失败方式 |
| --- | --- | --- | --- | --- |
| `Application` | 同步创建默认 `WebglGraphicsDevice`，也可传入已有设备 | 全部内置 `ComponentSystem` 与 `ResourceHandler` | 旧项目、Editor 导出、需要全量能力的原型 | 无法创建 WebGPU 设备；包体包含未使用系统 |
| `AppBase` | 只构造应用和 `root`，等待 `init` | 只注册 `AppOptions` 列出的系统和处理器 | 新项目、按需裁剪、WebGPU 优先 | 漏注册系统时 `addComponent` 返回 `null`；漏注册处理器时加载报错 |

```mermaid
sequenceDiagram
  accTitle: 构造函数如何装配依赖
  participant N0 as "Application 构造函数"
  participant N1 as "AppOptions"
  participant N2 as "图形设备、组件系统、资源处理器、输入设备"
  participant N3 as "声音、光照烘焙、批处理、XR 管理器"
  N0 ->> N1 : 先创建
  N0 ->> N2 : 再填充
  N0 ->> N3 : 并填充
```

`Application#constructor` 会先创建 `AppOptions`，再填充图形设备、组件系统、资源处理器、输入设备以及声音、光照烘焙、批处理、XR 管理器。下面的片段只保留决定接入方式的几行；注释为讲解补充。

```js
// src/framework/application.js — Application#constructor（节选）
constructor(canvas, options = {}) {
    super(canvas);
    const appOptions = new AppOptions();
    // 同步创建默认 WebGL 设备；WebGPU 设备需要先 await createGraphicsDevice
    appOptions.graphicsDevice = options.graphicsDevice ?? this.createDevice(canvas, options);
    this.addComponentSystems(appOptions);
    this.addResourceHandles(appOptions);
    appOptions.soundManager = new SoundManager();
    appOptions.lightmapper = Lightmapper;
    appOptions.batchManager = BatchManager;
    appOptions.xr = XrManager;
    this.init(appOptions);
}
```

```mermaid
sequenceDiagram
  accTitle: AppBase.init 初始化与注册顺序
  participant N0 as "AppBase.init"
  participant N1 as "设备"
  participant N2 as "Scene"
  participant N3 as "默认图层"
  participant N4 as "ForwardRenderer"
  participant N5 as "处理器"
  participant N6 as "系统"
  N0 ->> N1 : 获取设备
  N0 ->> N2 : 创建 Scene
  N0 ->> N3 : 创建默认图层
  N0 ->> N4 : 创建 ForwardRenderer
  N0 ->> N5 : 注册处理器
  N0 ->> N6 : 注册系统
```

`AppBase#init` 先拿到设备、创建 `Scene`、默认图层与 `ForwardRenderer`，再按处理器、系统的顺序完成注册。

```js
// src/framework/app-base.js — AppBase#init（节选）
resourceHandlers.forEach((resourceHandler) => {
    const handler = new resourceHandler(this);
    this.loader.addHandler(handler.handlerType, handler);
});
this.loader.enableRetry(); // 默认给每个处理器开启 5 次重试
componentSystems.forEach((componentSystem) => {
    this.systems.add(new componentSystem(this));
});
```

#### 设计与实践

- **核心设计**：把“设备创建”和“引擎装配”分离，让异步后端选择和按需打包同时成立；`Application` 只是预配置模板。
- **必须守住的不变量**：`init` 之前必须有 `graphicsDevice`；注册表变更必须发生在 `start` 之前；`destroy` 按“先根实体、再系统、再资源、最后设备”的方向释放。
- **可迁移实践**：适用于多入口、可裁剪的框架或游戏引擎。代价是调用方要理解注册顺序；更简单的替代是一个固定的 `bootstrap()`。最小契约是“注册表在启动后不可变、缺失依赖时快速失败、销毁可重复调用”。边界测试可以写：用不含 `SoundComponentSystem` 的 `AppOptions` 启动，给实体添加 `sound` 组件应返回 `null`；再注册 `SoundHandler` 并加载音频资源，确认缺少处理器时走 `error` 回调而不是悬挂。

### 2. 场景行为：Entity 与组件系统

`Entity` 是带层级和 GUID 的场景对象，行为由组件提供；每种组件由一个 `ComponentSystem` 管理。注册表按 id 索引系统并转发事件，系统负责创建、初始化、启用与批量更新。

```mermaid
classDiagram
    accTitle: Entity 与组件系统的职责分离
    class Entity {
        +guid string
        +c object
        +enabled boolean
        +addComponent(type, data)
        +removeComponent(type)
    }
    class Component {
        +entity Entity
        +system ComponentSystem
        +enabled boolean
        +onEnable()
        +onDisable()
    }
    class ComponentSystem {
        +id string
        +store object
        +addComponent(entity, data)
        +removeComponent(entity)
    }
    class ComponentSystemRegistry {
        +list Array
        +add(system)
        +remove(system)
    }
    class ModelComponent
    class ModelComponentSystem
    Entity "1" *-- "0..*" Component : c
    Component --> ComponentSystem : system
    ComponentSystem --> Entity : store keyed by guid
    Component <|-- ModelComponent
    ComponentSystem <|-- ModelComponentSystem
    ComponentSystemRegistry *-- "0..*" ComponentSystem : list
```

这是“组件对象 + 系统集中状态”的实现，不是纯数据 ECS。`Entity#c` 是组件对象索引，`ComponentSystem.store` 以 `entity.guid` 为键；组件仍持有 `entity` 与 `system` 反向引用，具体属性由子类扩展。

```mermaid
flowchart TD
    accTitle: 添加组件时的检查与状态写入
    A([添加组件]):::entry --> B{系统已注册}:::core
    B -->|否| C([返回空并报错]):::danger
    B -->|是| D{类型已存在}:::core
    D -->|是| E([返回空并警告]):::warn
    D -->|否| F[写入存储与实体]:::core
    F --> G[初始化数据并启用]:::core
    G --> H([触发添加事件]):::ok
```

`Entity#addComponent` 先检查目标系统与同类型组件是否存在，通过后把工作委托给系统。图中第一道分支在实体方法，后两道在 `ComponentSystem#addComponent`；==每个实体对每种组件最多一个实例==，可观察结果是 `entity.model`、`entity.c.model` 和系统 `store[guid]` 指向同一对象，并触发添加事件。

```js
// src/framework/components/system.js — ComponentSystem#addComponent（节选）
addComponent(entity, data = {}) {
    const component = new this.ComponentType(this, entity);
    // 引擎内置组件不再定义 DataType，空对象保留旧 data 访问路径
    const componentData = this.DataType ? new this.DataType() : {};
    // store 以 guid 为键；实体属性与 entity.c 是同一组件的两个入口
    this.store[entity.guid] = { entity, data: componentData };
    entity[this.id] = component;
    entity.c[this.id] = component;
    this.initializeComponentData(component, data);
    this.fire('add', entity, component);
    return component;
}
```

```mermaid
flowchart TD
  accTitle: 组件移除顺序与索引一致性
  N0["移除实体组件"]
  N1["beforeremove"]
  N2["两处索引与系统记录"]
  N3["remove"]
  N4["系统表与实体索引一致"]
  N0 -->|"先触发"| N1
  N1 -->|"再删除"| N2
  N2 -->|"最后触发"| N3
  N3 -->|"保持一致"| N4
```

中心不变量是“每个实体对每种组件最多一个实例，且系统表与实体索引同时存在”。移除时先触发 `beforeremove`，再删除两处索引与系统记录，最后触发 `remove`；组件启用还受父级层级影响。

#### 设计与实践

- **核心设计**：实体管层级与能力组合，系统管类型级逻辑和存储；组件既保留行为，又保留引擎/Editor 兼容的实例属性。
- **必须守住的不变量**：`Entity#addComponent` 的前置检查不可绕过；`store`、实体字段、`entity.c` 三者的生命周期必须一致；移除组件前先通知监听方。
- **可迁移实践**：适用于需要脚本扩展、编辑器属性面板和类型级批处理的场景。代价是组件对象与数据记录双份索引，清理路径容易漏；更简单的替代是纯对象继承或纯 ECS 数据表。最小契约是“唯一类型挂载、显式移除钩子、系统级更新订阅”。边界测试可以写：给实体添加 `model` 后再添加一次，第二次应返回 `null` 且不覆盖原组件；销毁实体后，原系统 `store[guid]` 应与相关事件订阅一起消失。

### 3. 资源管线：AssetRegistry、ResourceLoader 与 ResourceHandler

资源管线把“资产记录”和“运行时资源”分开：`Asset` 保存 id、类型、URL、加载状态与事件，`resource` 保存真正的纹理或模型。`AssetRegistry` 管索引与编排，`ResourceLoader` 管 URL 级去重，处理器管解析与依赖补丁。

```mermaid
stateDiagram-v2
    accTitle: 资产加载状态如何变化
    [*] --> 未加载
    未加载 --> 加载中: load
    加载中 --> 已打开: open成功
    加载中 --> 加载失败: 网络或解析失败
    已打开 --> 未加载: unload
    已打开 --> 加载中: force重载
    加载失败 --> 加载中: force重载
    加载失败 --> 未加载: unload
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未加载 | 从未加载，或已 `unload` | `loaded=false`、`loading=false`、无资源 | 调用 `load` 或 `loadFromUrl` 开始加载 |
| 加载中 | `AssetRegistry#load` 找到文件 URL 或 bundle 引用 | `loading=true`，重复 `load` 默认被跳过 | 等待 `load` / `error` 事件；必要时传 `force` |
| 已打开 | 处理器成功 `open` 并完成 `patch` | `loaded=true`、`loading=false`，`resource` 或 `resources` 就绪 | 使用资源、`unload`、强制重载 |
| 加载失败 | 下载、解析或 `open` 抛错 | `loaded=true`、`loading=false`、无资源，发出 `error` | 修正 URL 或处理器；用 `force` 重载或先 `unload` |

状态图是按可观察字段归纳的“运行时状态”，源码里没有单独的 `AssetState` 枚举。最重要的是“加载失败”并不等于 `loaded=false`：`AssetRegistry#load` 的 `_loaded` 回调在判断 `err` 之前就把两个布尔值写完了。

```mermaid
sequenceDiagram
    accTitle: 一次资产加载的成功与失败路径
    participant C as 调用方
    participant R as AssetRegistry
    participant L as ResourceLoader
    participant H as ResourceHandler

    C->>R: 加载资产
    R->>R: 标记 loading 并取 URL
    R->>L: 提交加载请求
    L->>L: 查缓存与同键请求
    L->>H: load 与 open
    alt 成功
        H-->>L: resource
        L-->>R: 返回资源
        R->>R: loaded 为真并 patch
        R-->>C: asset load 事件
    else 失败
        H-->>L: error
        L-->>R: 返回错误
        R->>R: loaded 为真且 loading 为假
        R-->>C: asset error 事件
    end
```

成功时，`AssetRegistry` 写入 `resource`、调用 `patch`，再触发注册表与资产两级 `load` 事件。失败时，`ResourceLoader` 把错误分发给全部等待者并删除请求，`AssetRegistry` 发出 `error` 事件，但 ==`loaded` 已被置为 `true`==。

```js
// src/framework/asset/asset-registry.js — AssetRegistry#load（节选）
if ((asset.loading || asset.loaded) && !options?.force) {
    return;
}
// ...
const _loaded = (err, resource, extra) => {
    asset.loaded = true;
    asset.loading = false;
    if (err) {
        // 失败也会把 loaded 置为真；调用方必须依据 error 事件判断结果
        this.fire('error', err, asset);
        this.fire(`error:${asset.id}`, err, asset);
        asset.fire('error', err, asset);
    } else {
        asset.loadFromUrlError = null;
        _opened(resource);
    }
};
```

`loadFromUrl` 还会把失败错误记录到 `asset.loadFromUrlError`，让同一 URL 的再次请求可以直接返回旧错误。`loadFromUrlAndFilename` 在 `asset.loaded` 为真时走这个分支，而不是重新发起网络请求。

```mermaid
flowchart TD
    accTitle: 失败资产再次请求时返回什么
    A([地址加载失败]):::entry --> B[(记录错误并保持已加载)]:::store
    B --> C{下一次请求}:::core
    C -->|再次请求| D([回调旧错误]):::warn
    C -->|强制成功| E[清除错误]:::ok
    C -->|卸载后| F([重新加载]):::ok
```

强制重载成功或 `unload` 后，错误才会被清除。测试 `test/framework/asset/asset-registry.test.mjs` 覆盖了“失败后再请求仍报告同一错误”“强制重载成功后不再报告”和“卸载后重载成功”三种情况。

```js
// src/framework/asset/asset-registry.js — AssetRegistry#loadFromUrlAndFilename（节选）
let asset = this.getByUrl(url);
if (!asset) {
    asset = new Asset(name, type, file);
    this.add(asset);
} else if (asset.loaded) {
    // 失败资产也满足 loaded；直接返回上次记录的错误
    callback(asset.loadFromUrlError || null, asset);
    return;
}
```

`ResourceLoader` 自身不重试。`AppBase#init` 默认调用 `enableRetry()`，把处理器 `maxRetries` 设为 5；处理器再把值交给 `http.get` 或自己的重试逻辑。

```mermaid
flowchart TD
    accTitle: 处理器重试与加载器错误的层次
    A([处理器请求]):::entry --> B{网络或HTTP失败}:::core
    B -->|是| C[指数退避重试]:::async
    C --> D{达到上限}:::core
    D -->|否| B
    D -->|是| E([加载器广播错误]):::danger
    B -->|否| F([加载器广播成功]):::ok
```

因此 `AssetRegistry` 收到的一次错误，可能是 HTTP 层多次退避后的最终结果。部分处理器（例如 bundle）有独立的重试路径；扩展自定义处理器时，需要自己读取 `maxRetries` 或使用 `ResourceHandler#fetch`。

```js
// src/framework/handlers/loader.js — ResourceLoader#enableRetry（节选）
enableRetry(maxRetries = 5) {
    maxRetries = Math.max(0, Math.floor(maxRetries)) || 0;
    for (const key in this._handlers) {
        this._handlers[key].maxRetries = maxRetries;
    }
}
```

#### 设计与实践

- **核心设计**：`Asset` 作为稳定记录、`ResourceLoader` 作为按 URL+type 的去重与缓存层、`ResourceHandler` 作为格式扩展点；三层各自拥有状态。
- **必须守住的不变量**：成功结果才能进入 `_cache`；同键并发回调列表只能被调用一次；失败必须通知全部等待者并删除请求表；`loaded` 不能被当作成功布尔值。
- **可迁移实践**：适用于多个组件共享同一资源、网络不稳定、需要按类型扩展解析器的应用。代价是两层状态和两套事件（registry 与 asset）增加调试难度；更简单的替代是每个组件各自 `fetch` 并自己缓存。最小契约是“key 至少包含 URL 与类型、等待者共享终止结果、失败不缓存、强制刷新语义明确”。边界测试可以写：两个组件同时请求同一贴图，只触发一次 HTTP；让请求失败后检查两个等待者都收到错误、缓存为空；再以 `force` 重载并确认只有旧请求的错误回调执行过一次。

### 4. 渲染管线：ForwardRenderer、FrameGraph 与 RenderPass

`ForwardRenderer` 把场景、相机、图层和灯光转换成一组 pass；`FrameGraph` 负责编译这些 pass 对渲染目标的操作并依次执行；`RenderPassForward` 是默认的主渲染通道，按相机与图层步进提交网格。它们的边界是“渲染结构”和“GPU 命令”之间的缓冲层。

```mermaid
classDiagram
    accTitle: 帧图与渲染通道的类型关系
    class ForwardRenderer {
        +device GraphicsDevice
        +scene Scene
        +update(comp)
        +buildFrameGraph(frameGraph, comp)
        +cull(comp)
    }
    class FrameGraph {
        +passes Array
        +addPass(pass)
        +compile()
        +render(device)
    }
    class FramePass {
        +enabled boolean
        +executeEnabled boolean
        +beforePasses Array
        +afterPasses Array
        +render()
    }
    class RenderPass {
        +renderTarget RenderTarget
        +colorArrayOps Array
        +depthStencilOps object
    }
    class RenderPassForward {
        +cameraComponent CameraComponent
        +layerRenderSteps Array
        +addLayer(layer, transparent)
    }
    class LayerComposition {
        +isEnabled(layer, transparent)
    }
    class GraphicsDevice {
        +frameStart()
        +frameEnd()
    }
    ForwardRenderer ..> FrameGraph : 构建
    ForwardRenderer ..> LayerComposition : 读取
    FrameGraph *-- "0..*" FramePass : passes
    FramePass <|-- RenderPass
    RenderPass <|-- RenderPassForward
    RenderPassForward ..> GraphicsDevice : 提交
    ForwardRenderer ..> GraphicsDevice : 使用
```

`FrameGraph` 只保存扁平的 `passes` 数组和多视图包装器；`RenderPass` 把渲染目标、颜色附件操作和深度模板操作变成可预判的数据。

`ForwardRenderer#buildFrameGraph` 遍历渲染动作：相机自带 `framePasses` 就直接采纳，否则把同一相机、同一目标的连续动作合成一个 `RenderPassForward`。

```mermaid
flowchart TD
    accTitle: renderComposition 从图层到帧图的处理流程
    A([执行渲染组合]):::entry --> B[更新图层与光照]:::core
    B --> C[构建帧图]:::core
    C --> D{相机自带通道}:::core
    D -->|是| E[采纳相机通道]:::core
    D -->|否| F[创建主渲染通道]:::core
    E --> G[剔除可见对象]:::core
    F --> G
    G --> H([编译并提交帧图]):::ok
```

构建阶段只确定 pass 拓扑、目标与回调；剔除阶段才把当前相机可见的网格与阴影投射者填进 pass。==`buildFrameGraph` 必须早于 `cull`==，预编译才能复用同一套构建逻辑。

```js
// src/framework/app-base.js — AppBase#renderComposition
renderComposition(layerComposition) {
    this.renderer.update(layerComposition);                         // 汇总相机、灯光与图层
    this.renderer.buildFrameGraph(this.frameGraph, layerComposition); // 先确定 pass 拓扑
    this.renderer.cull(layerComposition);                           // 再把剔除结果填入 pass
    this.frameGraph.render(this.graphicsDevice);                    // 编译并依次执行 pass
}
```

`AppBase#render` 还负责 `frameStart`、`prerender`、`root.syncHierarchy`、批处理更新、`postrender` 与 `frameEnd`。`renderComposition` 可单独用于自定义目标，但帧的 GPU 边界仍由 `AppBase` 管理。

```js
// src/scene/frame-graph.js — FrameGraph#render（节选）
render(device) {
    this.compile(); // 决定哪些 pass 共享渲染目标、哪些可以合并
    for (let i = 0; i < this.passes.length; i++) {
        this.passes[i].render();
    }
}
```

`FrameGraph#compile` 的内部取舍集中在渲染目标的附件操作上。若相邻 pass 写同一个目标，后一个不清屏，前一个就必须把颜色、深度或模板保留下来；若两个 pass 之间插入 `before` / `after` 或回调，就不能合并它们的 GPU render pass 边界。下一节会把这套规则单独展开。

#### 设计与实践

- **核心设计**：用 `FramePass` 表示“可调度的工作单元”，把清屏、存储、合并条件提前编码为数据；`RenderPassForward` 只负责把图层步进变成绘制。
- **必须守住的不变量**：`buildFrameGraph` 与 `cull` 的顺序不能交换；同一个 `RenderTarget` 上的“不清屏”依赖前序 pass 的 store；相邻 pass 合并不能跨过回调或清屏。
- **可迁移实践**：适用于后处理链、离屏渲染、XR 多视图和需要按目标复用的渲染器。代价是调试要同时看 pass 拓扑和运行时剔除结果；更简单的替代是固定顺序调用几个 render pass。最小契约是“pass 显式声明读写目标、编译阶段可判定合并、执行阶段不修改拓扑”。边界测试可以写：构造两个写同一 `RenderTarget` 的 pass，第二个不清屏，编译后断言第一个的 `store` 为 `true`；再给第一个加 `onAfter` 回调，断言两 pass 不再合并。

### 5. 图形后端：GraphicsDevice 与上下文生命周期

`GraphicsDevice` 是渲染器与底层 API 之间的适配层。它跟踪纹理、缓冲区、渲染目标与 shader，统一帧边界和资源生命周期；WebGL 与 WebGPU 子类实现具体创建、丢失和恢复。

```mermaid
classDiagram
    accTitle: 图形设备如何追踪 GPU 资源
    class GraphicsDevice {
        +textures Set
        +buffers Set
        +targets Set
        +shaders Shader[]
        +contextLost boolean
        +loseContext()
        +restoreContext()
    }
    class WebglGraphicsDevice {
        +gl WebGL2RenderingContext
        +loseContext()
        +restoreContext()
    }
    class WebgpuGraphicsDevice {
        +loseContext()
        +restoreContext()
    }
    class Texture {
        +loseContext()
        +restoreContext()
    }
    class RenderTarget {
        +loseContext()
    }
    class Shader {
        +loseContext()
        +restoreContext()
    }
    GraphicsDevice <|-- WebglGraphicsDevice
    GraphicsDevice <|-- WebgpuGraphicsDevice
    GraphicsDevice *-- "0..*" Texture : textures
    GraphicsDevice *-- "0..*" RenderTarget : targets
    GraphicsDevice *-- "0..*" Shader : shaders
```

设备用集合而不是垃圾回收管理 GPU 生命周期，这是它能响应上下文丢失的前提。`textures`、`buffers`、`targets` 与 shader 都在基类登记；WebGL 子类在丢失时额外处理动态缓冲与 mipmap renderer，恢复时重新编译 shader 并重建 backbuffer。

`createGraphicsDevice` 是异步工厂，允许调用方按优先级传入 `deviceTypes`。源码会自动把 WebGL 2 追加到尝试列表末尾；未包含 `DEVICETYPE_NULL` 时不会尝试空设备。WebGPU 只有在 canvas 能拿到 `navigator.gpu` 时才会加入尝试。

```mermaid
flowchart TD
    accTitle: createGraphicsDevice 的后端尝试顺序
    A([创建设备]):::entry --> B{WebGPU可用}:::core
    B -->|是| C[创建WebGPU]:::core
    B -->|否| F[创建WebGL]:::core
    C --> D{创建成功}:::core
    D -->|是| E([返回设备]):::ok
    D -->|否| F
    F --> G{创建成功}:::core
    G -->|是| E
    G -->|否| H([汇总并拒绝]):::danger
```

返回的成败是“每个尝试的 Promise 结果”而不是一次同步判断：WebGPU 初始化失败会被捕获，然后继续尝试 WebGL；所有候选都失败时，`createGraphicsDevice` 才以 `AggregateError` 拒绝，并在 `errors` 中保留每个后端的错误。

```mermaid
sequenceDiagram
    accTitle: WebGL 上下文丢失与恢复的调用时序
    participant B as 浏览器
    participant D as WebglGraphicsDevice
    participant R as GPU资源对象
    participant A as AppBase

    B->>D: webglcontextlost
    D->>D: preventDefault
    D->>R: loseContext
    D-->>A: devicelost
    B->>D: webglcontextrestored
    D->>D: 重建状态与缓冲
    D->>R: shader 与 backbuffer 恢复
    D-->>A: devicerestored
```

图中 `devicelost` 在资源释放之后发出，`devicerestored` 在缓冲与 shader 恢复之后发出。`AppBase#tick` 随后按 `contextLost` 跳过本帧工作；==丢失期间循环继续，但更新和渲染被跳过==，恢复后不必重启循环。

#### 设计与实践

- **核心设计**：设备层封装 API 差异和资源集合，应用层只感知 `contextLost` 与设备事件；创建流程是“按优先级尝试 + 捕获后回退”，不是单一后端绑定。
- **必须守住的不变量**：所有需要恢复的 GPU 资源必须能被设备枚举；丢失期间不得执行渲染；恢复后 backbuffer 和 shader 必须重新建立；事件必须在恢复动作之后发出。
- **可迁移实践**：适用于需要 WebGL/WebGPU 双后端或长期运行的 Web 图形应用。代价是资源生命周期要显式登记，漏登记的纹理或缓冲无法恢复；更简单的替代是只支持 WebGL 并在丢失时整页刷新。最小契约是“设备可枚举资源、丢失与恢复事件成对、恢复后重新创建上下文相关对象”。边界测试可以写：调用 `device.loseContext()` 后修改 canvas 尺寸，再 `restoreContext()`，断言 backbuffer 按新尺寸重建；模拟 `webglcontextlost`，断言应用帧不再执行更新。

## 核心运行链路

### 启动：从 createGraphicsDevice 到首帧

```mermaid
sequenceDiagram
  accTitle: 启动路径与首次帧请求
  participant N0 as "业务代码"
  participant N1 as "图形设备"
  participant N2 as "AppBase.init"
  participant N3 as "系统与处理器"
  participant N4 as "AppBase.start"
  participant N5 as "首帧"
  N0 ->> N1 : 等待创建
  N1 ->> N0 : 创建完成
  N0 ->> N2 : 调用 init 不启动帧循环
  N0 ->> N3 : 注册系统与处理器
  N0 ->> N4 : 最后调用 start
  N4 ->> N3 : 广播初始化事件
  N4 ->> N5 : 请求第一帧
```

典型启动路径由业务代码发起：先等待图形设备创建，再构造 `AppBase`、调用 `init`、注册系统与处理器，最后 `start`。`AppBase#init` 本身不启动帧循环，`start` 才广播初始化事件并请求第一帧。

```mermaid
sequenceDiagram
    accTitle: 应用启动到请求首帧的调用顺序
    participant U as 调用方
    participant G as 图形设备
    participant A as AppBase
    participant S as 组件系统

    U->>G: createGraphicsDevice
    G-->>U: device
    U->>A: 创建应用
    U->>A: 传入应用选项
    A->>S: 注册资源处理器
    A->>S: 注册组件系统
    U->>A: 启动
    A->>S: initialize
    A->>A: 请求动画帧
```

`await createGraphicsDevice` 是异步等待，`app.init` 是同步装配。`start` 返回时首帧尚未执行，只是把 tick 交给浏览器的 `requestAnimationFrame`。

没有 `requestAnimationFrame` 的 Node 环境不会自动启动循环，需要调用方按需要的频率调用 `app.update(dt)`。

```mermaid
sequenceDiagram
  accTitle: 启动阶段如何排序
  participant N0 as "AppBase.start"
  participant N1 as "系统初始化"
  participant N2 as "应用初始化"
  participant N3 as "帧循环"
  N0 ->> N1 : 先广播
  N0 ->> N2 : 后广播
  N2 ->> N3 : 进入帧循环
```

启动顺序对应 `AppBase#start` 的事件广播；它把初始化阶段固定为“系统先、应用后”，再进入帧循环。

```js
// src/framework/app-base.js — AppBase#start（节选；注释为讲解补充）
start() {
    this.frame = 0;
    this.fire('start', { timestamp: now(), target: this });
    if (!this._librariesLoaded) {
        this.onLibrariesLoaded();
    }
    // 系统先初始化，脚本组件此时才能安全查找其他系统
    this.systems.fire('initialize', this.root);
    this.fire('initialize');
    this.systems.fire('postInitialize', this.root);
    this.systems.fire('postPostInitialize', this.root);
    this.fire('postinitialize');
    this.requestAnimationFrame(); // 首帧由浏览器调度，不在这里同步执行
}
```

### 每帧：更新、剔除与提交

```mermaid
flowchart TD
  accTitle: 一帧如何更新并提交 GPU
  N0["更新广播"]
  N1["组件系统"]
  N2["应用"]
  N3["同步层级"]
  N4["构建帧图"]
  N5["GPU"]
  N0 -->|"广播更新"| N1
  N0 -->|"广播更新"| N2
  N1 -->|"更新完成"| N3
  N2 -->|"更新完成"| N3
  N3 -->|"再执行"| N4
  N4 -->|"提交"| N5
```

一帧由更新和渲染两段组成：先广播组件系统与应用的更新，再同步层级、构建帧图并提交 GPU。

```mermaid
sequenceDiagram
    accTitle: 每帧从更新到图形提交的顺序
    participant A as AppBase
    participant S as 组件系统
    participant R as ForwardRenderer
    participant F as FrameGraph
    participant G as GraphicsDevice

    A->>S: update
    A->>S: animationUpdate与postUpdate
    A->>A: 触发update事件
    A->>G: frameStart
    A->>R: renderComposition
    R->>R: update与buildFrameGraph
    R->>R: cull
    R->>F: render
    F->>G: 提交通道
    A->>G: frameEnd
```

`renderComposition` 的返回发生在所有 pass 提交之后，`frameEnd` 才是应用可见的一帧边界。`autoRender=false` 时仍执行更新，只有 `renderNextFrame=true` 才进入渲染分支。

`timeScale=0` 只冻结按 `dt` 推进的逻辑，脚本的 `update` 仍会以 `dt=0` 被调用。

帧循环里，`update` 只负责推进状态，`render` 才建立 GPU 帧边界；两者之间由 `tick` 的 `autoRender` 分支连接。

```js
// src/framework/app-base.js — AppBase#update / render（节选；注释为讲解补充）
update(dt) {
    this.frame++;
    this.graphicsDevice.update();
    // 先更新脚本与动画，再发应用 update，保证监听者看到的是本帧结果
    this.systems.fire(this._inTools ? 'toolsUpdate' : 'update', dt);
    this.systems.fire('animationUpdate', dt);
    this.systems.fire('postUpdate', dt);
    this.fire('update', dt);
    this.inputUpdate(dt);
}

render() {
    this.updateCanvasSize();
    this.graphicsDevice.frameStart();
    this.fire('prerender');
    this.root.syncHierarchy(); // 把本帧的变换写入世界矩阵
    this._batcher?.updateAll(); // 动态批处理要在视锥剔除前完成
    this.renderComposition(this.scene.layers);
    this.fire('postrender');
    this.graphicsDevice.frameEnd(); // 一帧的 GPU 边界在这里结束
}
```

### 资源：从 URL 到组件可见的材质

组件不直接下载资源，而是订阅资产事件并等待 `AssetRegistry`。以 `ModelComponent#materialAsset` 为例：组件先按 id 查询注册表，找不到就监听 `add:<id>`；找到后绑定资产的加载与移除事件，并在启用状态下调用 `assets.load`。

```mermaid
sequenceDiagram
    accTitle: 材质资源异步到达后如何应用到组件
    participant C as ModelComponent
    participant R as AssetRegistry
    participant L as ResourceLoader
    participant M as MaterialAsset

    C->>R: 查询材质标识
    R-->>C: 尚未注册
    C->>R: 监听 add 事件
    C->>C: 先使用默认材质
    R-->>C: add 事件
    C->>M: 绑定 load 等事件
    alt 资产已有 resource
        M-->>C: load 事件
        C->>C: 应用材质
    else 资产尚未加载
        C->>R: 加载材质资产
        R->>L: 提交加载请求
        L-->>R: resource
        R->>M: 写入 resource
        M-->>C: load 事件
        C->>C: 应用材质
    end
```

`_onMaterialAssetAdd` 把监听转到资产对象，并检查 id 是否仍是当前目标，避免已切换掉的旧材质在晚到通知里被重新绑定。加载成功后组件把 `asset.resource` 交给模型，资产 `unload` 或移除时回退到默认材质。

组件把“加载完成”变成一次回调，而不是在每帧轮询资源；监听切换时必须先解绑旧资产，否则一个组件可能同时被多个材质通知。

```js
// src/framework/components/model/component.js — materialAsset（节选；注释为讲解补充）
set materialAsset(value) {
    let _id = value instanceof Asset ? value.id : value;
    const assets = this.system.app.assets;
    if (_id !== this._materialAsset) {
        if (this._materialAsset) {
            assets.off(`add:${this._materialAsset}`, this._onMaterialAssetAdd, this);
            const prev = assets.get(this._materialAsset);
            if (prev) this._unbindMaterialAsset(prev);
        }
        this._materialAsset = _id;
        if (this._materialAsset) {
            const asset = assets.get(this._materialAsset);
            if (!asset) {
                this._setMaterial(this.system.defaultMaterial);
                assets.on(`add:${this._materialAsset}`, this._onMaterialAssetAdd, this);
            } else {
                this._bindMaterialAsset(asset);
            }
        } else {
            this._setMaterial(this.system.defaultMaterial);
        }
    }
}
```

### 失败与恢复：上下文丢失

```mermaid
sequenceDiagram
  accTitle: 上下文丢失如何处理
  participant N0 as "浏览器"
  participant N1 as "WebglGraphicsDevice"
  participant N2 as "preventDefault()"
  participant N3 as "loseContext()"
  N0 ->> N1 : 发送 webglcontextlost
  N1 ->> N2 : 先调用
  N1 ->> N3 : 再调用
```

WebGL 上下文丢失不是应用抛出的异常，而是浏览器在驱动重置、进程崩溃或资源压力下发出的异步事件。`WebglGraphicsDevice` 监听 `webglcontextlost` 后先 `preventDefault()`，再调用 `loseContext()`。

```mermaid
sequenceDiagram
    accTitle: 上下文丢失期间帧循环与恢复的交互
    participant A as AppBase
    participant D as GraphicsDevice
    participant R as 资源对象
    participant B as 浏览器

    B->>D: webglcontextlost
    D->>R: 释放上下文资源
    D-->>A: devicelost
    loop 丢失期间
        A->>A: 请求下一帧
        A->>A: 检测到丢失后返回
    end
    B->>D: webglcontextrestored
    D->>R: 重建缓冲与 shader
    D-->>A: devicerestored
    A->>A: 恢复更新与渲染
```

`AppBase#tick` 在丢失检查前已经请求下一帧，所以循环不会停；它只是在检查后直接返回，不更新也不渲染。恢复时 WebGL 子类重初始化扩展与状态，基类重建缓冲，子类重编译 shader、恢复 backbuffer，最后发出 `devicerestored`。

设备文档明确提示恢复不保证发生，恢复后 GPU 生成的内容仍需应用重新生成。

```js
// src/framework/app-base.js — AppBase#tick（节选；注释为讲解补充）
// 先请求下一帧，保证上下文恢复后循环仍在运行
this.requestAnimationFrame();
if (this.graphicsDevice.contextLost) {
    return; // 跳过本帧更新与渲染，避免向失效上下文提交
}
this._inFrameUpdate = true;
```

### 设计与实践

- **核心设计**：把“每帧调度”“资源等待”“设备异常”分成三条独立链路，用事件连接；异常不打断帧循环的存在性，只跳过无效工作。
- **必须守住的不变量**：`start` 只调用一次；帧内创建/销毁请求要延迟到帧尾；设备丢失时不能继续提交渲染；资源事件只触发一次终止结果。
- **可迁移实践**：适用于浏览器内长期运行、网络与 GPU 都可能失效的应用。代价是生命周期状态分散在多个对象上，需要严格的测试覆盖；更简单的替代是出错即整页重载。最小契约是“帧循环可暂停/恢复、资源事件有终止态、设备丢失有明确跳过路径”。边界测试可以写：在帧循环中调用 `destroy()`，验证销毁推迟到帧尾；再模拟上下文丢失，验证 tick 仍被调用但不执行 `renderer.update`。

## 关键机制与设计取舍

### 机制：同键资源请求的合并与失败传播

读图：两个调用方如何共享一次资源加载，以及错误为何不进入缓存。

```mermaid
sequenceDiagram
    accTitle: 两个调用方如何共享一次同键加载
    participant A as 调用方A
    participant B as 调用方B
    participant L as ResourceLoader
    participant M as 缓存与请求表
    participant H as ResourceHandler

    A->>L: 提交加载请求
    L->>M: 查 key
    M-->>L: 未命中且无请求
    L->>M: 建立等待队列
    L->>H: load与open
    B->>L: 提交加载请求
    L->>M: 查 key
    M-->>L: 已有请求
    L->>M: 追加回调
    alt 成功
        H-->>L: resource
        L->>M: 写入缓存并清空请求
        L-->>A: 返回结果
        L-->>B: 返回结果
    else 失败
        H-->>L: error
        L->>M: 删除请求且不缓存
        L-->>A: 返回错误
        L-->>B: 返回错误
    end
```

`ResourceLoader` 把同一 `url` 与 `type` 的调用者挂到同一个请求的回调列表：缓存命中同步返回，进行中的请求追加等待者，只有首个请求调用处理器。==成功结果共享，失败结果不缓存==，第二个调用方不会触发网络，也不会拿到新解析的资源。

成功缓存以 `result !== null` 为条件，`null` 结果会被删除，避免“空结果被误当缓存命中”。

请求合并的分支集中在 `load` 开头；缓存、进行中请求与新请求三条路径决定了谁真正发起加载。

```js
// src/framework/handlers/loader.js — ResourceLoader#load（节选）
const key = ResourceLoader.makeKey(url, type);
if (this._cache[key] !== undefined) {
    callback(null, this._cache[key]); // 命中缓存，同步返回
} else if (this._requests[key]) {
    this._requests[key].push(callback); // 同键合并，追加等待者
} else {
    this._requests[key] = [callback]; // 只有首个请求会真正发起加载
    // 后续把 handler.load / open 的结果统一交给 _onSuccess 或 _onFailure
}
```

```js
// src/framework/handlers/loader.js — ResourceLoader#_onSuccess / _onFailure（节选）
_onSuccess(key, result, extra) {
    if (result !== null) {
        this._cache[key] = result;
    } else {
        delete this._cache[key];
    }
    for (let i = 0; i < this._requests[key].length; i++) {
        this._requests[key][i](null, result, extra);
    }
    delete this._requests[key];
}

_onFailure(key, err) {
    console.error(`Failed to load resource [${key}]: ${err?.message ?? err}`, err);
    if (this._requests[key]) {
        for (let i = 0; i < this._requests[key].length; i++) {
            this._requests[key][i](err);
        }
        delete this._requests[key];
    }
}
```

这里没有锁，也没有“正在加载”状态对象，去重依赖 JavaScript 单线程：第一次 `load` 同步写入 `_requests[key]` 后，同键后续调用才能看到它。处理器若在内部同步再次调用同一 key，会看到进行中的请求；源码没有专门检测这种重入。

| 选择 | 收益 | 代价与边界 |
| --- | --- | --- |
| 共享同一资源实例 | 降低带宽与解析开销 | 就地修改纹理或材质会影响其他使用者；需要独立实例时要克隆 |
| 失败不缓存 | 一次网络抖动不会永久失败 | 重试责任落在调用方或 HTTP 层；每次失败后重新发起 |

### 机制：FrameGraph 的渲染目标编译与 pass 合并

读图：一次编译如何决定附件保留与相邻通道合并。

```mermaid
flowchart TD
    accTitle: FrameGraph 编译单轮如何判断保留与合并
    A([编译帧图]):::entry --> B{同目标前序}:::core
    B -->|有| C{当前不清屏}:::core
    B -->|无| E{相邻通道条件}:::core
    C -->|是| D[前序标记保留]:::warn
    C -->|否| E
    D --> E
    E -->|可合并| F[跳过两次边界]:::core
    E -->|不可合并| G([保留独立通道]):::ok
    F --> G
```

`FrameGraph#_compilePasses` 不决定画什么，而是决定相邻 pass 如何共享一次 GPU render pass 生命周期。它按渲染目标记住前一个写者，再判断前序是否 `store`、相邻 pass 能否合并。

当后一个 pass 使用同一目标且不在颜色、深度或模板上 clear 时，==前一个 pass 必须 store 内容==；否则后续 pass 会读到未定义内容。源码对每个附件分别设置 `store`，而不是做一次全局标记。

```js
// src/scene/frame-graph.js — FrameGraph#_compilePasses（节选）
const prevPass = renderTargetMap.get(renderTarget);
if (prevPass) {
    // 当前 pass 不清屏，前一个写同一目标的 pass 必须保留内容
    const count = pass.colorArrayOps.length;
    for (let j = 0; j < count; j++) {
        const colorOps = pass.colorArrayOps[j];
        if (!colorOps.clear) {
            prevPass.colorArrayOps[j].store = true;
        }
    }
    if (!pass.depthStencilOps.clearDepth) {
        prevPass.depthStencilOps.storeDepth = true;
    }
    if (!pass.depthStencilOps.clearStencil) {
        prevPass.depthStencilOps.storeStencil = true;
    }
}
renderTargetMap.set(renderTarget, pass);
```

```mermaid
flowchart TD
    accTitle: 相邻通道合并的判定条件
    A([检查相邻通道]):::entry --> B{同一目标}:::core
    B -->|否| G([保持独立]):::warn
    B -->|是| C{都执行}:::core
    C -->|否| G
    C -->|是| D{后一个清屏}:::core
    D -->|是| G
    D -->|否| E{有边界回调}:::core
    E -->|是| G
    E -->|否| F([跳过两次边界]):::ok
```

第二组判断保证结构边界：合并必须同时满足同一目标、两个 pass 的 `executeEnabled` 都为真、后一个不清屏，且没有会阻断合并的边界回调。`afterPasses`、`beforePasses`、`internalBeforePasses`、`onAfter` 或 `onBefore` 任意存在，都会保留两次 GPU 边界。

```js
// src/scene/frame-graph.js — FrameGraph#_compilePasses 的合并条件（节选）
if (firstRT !== secondRT || firstRT === undefined) continue;
if (!firstPass.executeEnabled || !secondPass.executeEnabled) continue;
if (secondPass.depthStencilOps.clearDepth ||
    secondPass.depthStencilOps.clearStencil ||
    secondPass.colorArrayOps.some(colorOps => colorOps.clear)) continue;
if (firstPass.afterPasses.length > 0) continue;
if (secondPass.beforePasses.length > 0 || secondPass.internalBeforePasses.length > 0) continue;
if (firstPass.onAfter || secondPass.onBefore) continue;
firstPass._skipEnd = true;
secondPass._skipStart = true;
```

| 选择 | 收益 | 代价与边界 |
| --- | --- | --- |
| 合并相邻 pass | 减少 GPU render pass 开关次数，利于 tile-based GPU | 必须读懂附件操作与边界回调；`executeEnabled=false` 的 pass 不参与合并 |
| 显式声明 store / load | 跨 pass 内容可见性可预测 | 新增自定义 pass 时必须设置 `colorArrayOps` / `depthStencilOps`，并避免隐含回读 |

### 机制：WebGL 上下文丢失后的资源重建边界

读图：图形设备如何在运行、丢失、恢复失败与销毁之间迁移。

```mermaid
stateDiagram-v2
    accTitle: 图形设备上下文的生命周期
    [*] --> 运行中
    运行中 --> 上下文丢失: devicelost
    上下文丢失 --> 运行中: devicerestored
    上下文丢失 --> 恢复失败: devicerestorefailed
    运行中 --> 已销毁: destroy
    上下文丢失 --> 已销毁: destroy
    恢复失败 --> 已销毁: destroy
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 运行中 | 设备创建成功，或恢复完成 | `contextLost=false`，帧循环正常提交 | 正常渲染；监听 `devicelost` |
| 上下文丢失 | 浏览器发出 `webglcontextlost`，或调试用 `loseContext()` | `contextLost=true`，资源 GPU 句柄失效，帧工作被跳过 | 停止提交；释放/清理应用自有的 GPU 工作；等待恢复 |
| 恢复失败 | 仅 WebGPU 文档声明 `devicerestorefailed`，WebGL 不报告不可恢复 | 设备保持丢失，不保证再发出恢复事件 | 记录错误；重建应用或更换设备 |
| 已销毁 | `destroy()` 完成 | 监听器移除，资源集合解散 | 不再使用该设备 |

上下文丢失会把 WebGL 对象变成无效句柄，但不会销毁 JavaScript 对象。PlayCanvas 保留上层场景与资源对象，由设备层标记 GPU 侧实现失效，恢复时再按类型重建。

WebGL 子类在丢失时还会让未完成的 readback copy 失败，避免调用方把旧缓冲区内容误认成新结果；它还会释放 shader、动态 uniform buffer 和 mipmap renderer。基类释放纹理、缓冲和渲染目标，但保留对象引用，让恢复阶段能遍历重建。

```js
// src/platform/graphics/webgl/webgl-graphics-device.js — 构造器中的监听器（节选）
this._contextLostHandler = (event) => {
    event.preventDefault(); // 取消默认行为，浏览器才会排队触发 restored
    this.loseContext();
};
this._contextRestoredHandler = () => {
    this.restoreContext();
};
canvas.addEventListener('webglcontextlost', this._contextLostHandler, false);
canvas.addEventListener('webglcontextrestored', this._contextRestoredHandler, false);
```

`preventDefault()` 不是可选的清理动作。WebGL 规范规定，浏览器触发 `webglcontextlost` 后，只有事件被取消，才会把后续“恢复 drawing buffer”任务排入队列；否则 `webglcontextrestored` 可能不会到来。

```js
// src/platform/graphics/graphics-device.js — GraphicsDevice#loseContext / restoreContext（节选）
loseContext() {
    this.contextLost = true;
    this.backBufferSize.set(-1, -1);
    for (const texture of this.textures) texture.loseContext();
    for (const buffer of this.buffers) buffer.loseContext();
    for (const target of this.targets) target.loseContext();
    this.gpuProfiler?.loseContext();
}
restoreContext() {
    this.contextLost = false;
    this.initializeRenderState();
    this.initializeContextCaches();
    for (const buffer of this.buffers) buffer.restoreContext();
    this.gpuProfiler?.restoreContext?.();
}
```

恢复的边界在源码注释里写得很清楚：==引擎重建缓冲与 shader，应用重绘 GPU 生成内容==。

| 资源或状态 | 恢复后的状态 | 责任方 |
| --- | --- | --- |
| 顶点与索引缓冲 | 从 CPU 存储重新上传 | `GraphicsDevice` 与缓冲实现 |
| Shader 与 backbuffer | 重编译 shader，按当前尺寸重建 backbuffer | WebGL 子类 |
| Storage buffer | GPU 内容为空 | 应用重新生成 |
| 渲染目标与运行时烘焙结果 | GPU 内容丢失 | 应用重新渲染或重新生成 |

设备事件文档也说明恢复不保证成功，`devicerestored` 可能永远不来；WebGL 没有“恢复失败”事件，WebGPU 才有 `devicerestorefailed`。

| 策略 | 收益 | 代价与边界 |
| --- | --- | --- |
| 保留 JavaScript 对象 | 资源引用稳定，不必重建场景 | 设备必须维护完整资源注册表 |
| 仅自动重建引擎资源 | 上层可继续使用原对象 | GPU 生成内容需应用重绘；恢复不保证发生 |

本次检索看到了 WebGL backbuffer 恢复与部分资源恢复测试，但没有看到覆盖所有资源类型的完整套件；不能把恢复完整性推广到任意第三方 GPU 资源，材料未说明所有扩展资源都能自动重建。

### 机制：组件与资源的异步绑定生命周期

读图：组件在材质资源晚到、切换和移除时如何保持绑定一致。

```mermaid
stateDiagram-v2
    accTitle: 材质资产与组件的绑定生命周期
    [*] --> 未绑定
    未绑定 --> 等待注册: 指定材质标识
    等待注册 --> 已绑定: 资产加入注册表
    已绑定 --> 等待加载: 资源尚未就绪
    等待加载 --> 已应用: 加载成功
    已绑定 --> 已应用: 已有资源
    已应用 --> 已绑定: 卸载或移除
    等待注册 --> 未绑定: 切换为空或销毁
    已绑定 --> 未绑定: 切换为空或销毁
    已应用 --> 未绑定: 切换为空或销毁
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未绑定 | 未指定材质，或旧绑定已解除 | 使用默认材质，不持有资产监听 | 设置新的 `materialAsset` |
| 等待注册 | 指定了资产 id，但注册表尚无该资产 | 监听 `add:<id>`，仍使用默认材质 | 注册资产后自动进入绑定 |
| 已绑定 | 资产已注册，组件已绑定加载与移除事件 | 已有资源则立即应用，否则触发加载；`unload` 或 `remove` 后回退默认材质并留在此状态 | 加载、切换材质或销毁组件 |
| 等待加载 | 资产存在但 `resource` 尚未就绪 | 监听资产 `load`，启用状态下调用 `assets.load` | 等待回调，或解除绑定 |
| 已应用 | 资产资源已写入模型实例 | 使用 `asset.resource`；重新绑定或卸载时回退 | 变更材质、`unload` 或销毁 |

`ModelComponent` 处理 `materialAsset` 时，要面对“资源未注册、未加载、稍后被移除”三种时序。组件先监听“资产加入注册表”，再监听资产自身的加载与移除，并在切换或销毁时解绑旧监听。

组件只订阅 `load`、`unload`、`remove`、`change`，没有订阅 `error`；因此加载失败不会自动切回默认材质或触发重试，仍停留在等待状态，材料中也没有组件层的自动恢复逻辑。

```mermaid
flowchart TD
  accTitle: 晚到通知如何避免重新绑定
  N0["_onMaterialAssetAdd"]
  N1["取消 add:id 监听"]
  N2["检查 id 当前目标"]
  N3["绑定材质"]
  N4["避免重新绑定"]
  N0 -->|"先"| N1
  N1 -->|"再"| N2
  N2 -->|"是"| N3
  N2 -->|"否"| N4
```

`_onMaterialAssetAdd` 先取消 `add:<id>` 监听，再检查 id 是否仍是当前目标，避免旧的“晚到通知”把已经切换掉的材质重新绑回来。==回调晚到时必须复核当前目标==。

```js
// src/framework/components/model/component.js — _bindMaterialAsset / _unbindMaterialAsset（节选）
_bindMaterialAsset(asset) {
    asset.on('load', this._onMaterialAssetLoad, this);
    asset.on('unload', this._onMaterialAssetUnload, this);
    asset.on('remove', this._onMaterialAssetRemove, this);
    asset.on('change', this._onMaterialAssetChange, this);

    if (asset.resource) {
        this._onMaterialAssetLoad(asset);
    } else if (this.enabled && this.entity.enabled) {
        this.system.app.assets.load(asset);
    }
}

_unbindMaterialAsset(asset) {
    asset.off('load', this._onMaterialAssetLoad, this);
    asset.off('unload', this._onMaterialAssetUnload, this);
    asset.off('remove', this._onMaterialAssetRemove, this);
    asset.off('change', this._onMaterialAssetChange, this);
}
```

`_unbindMaterialAsset` 按 handler 与 context 精确解绑，而不是清空资产事件表。测试验证销毁或重置组件后，`load`、`remove`、`change` 监听已不存在；`unload` 仍有 1 个其他订阅者，测试用计数校验避免误删共享订阅。

**取舍**：事件订阅让组件创建顺序与资源加载顺序解耦，但订阅关系必须和组件生命周期对齐，否则会出现组件已销毁、回调仍执行的泄漏。每帧轮询 `asset.resource` 的实现更简单，但会引入无效检查并延后应用时机。

## 实践建议与设计启示

### 最小接入：让一个盒子出现在屏幕上

官方推荐的最小工程是 Vite + `playcanvas`，入口只需要一个 canvas 和一份 `main.js`。下面的文件布局只表达职责，不包含构建配置细节。

```text
playcanvas-demo/
├── index.html    # 提供 canvas#application
├── main.js       # 创建设备、注册系统、搭建场景
└── package.json  # playcanvas 依赖与 vite 脚本
```

```mermaid
flowchart TD
    accTitle: 最小应用从文件到首帧的接入顺序
    A([入口页面]):::entry --> B[应用脚本]:::core
    B --> C[创建设备]:::core
    C --> D[应用选项]:::core
    D --> E[初始化应用]:::core
    E --> F[组件与处理器]:::core
    F --> G([启动应用]):::ok
```

接入顺序的关键是“设备先行、注册表随后、最后启动”。`createGraphicsDevice` 异步，所以最小示例使用顶层 `await`；`AppOptions` 中的系统与处理器决定包体和可用能力，少注册一个就会在对应入口失败。

下面的代码是 `main.js` 的最小示例，节选并省略了窗口 resize 和错误处理。它创建一个带相机、平行光和盒子的场景；注释为讲解补充。

```js
// main.js — 最小可运行入口（节选；注释为讲解补充）
import {
    AppBase, AppOptions, CameraComponentSystem, Color, ContainerHandler,
    createGraphicsDevice, DEVICETYPE_WEBGPU, Entity, LightComponentSystem,
    RenderComponentSystem, TextureHandler
} from 'playcanvas';
const canvas = document.getElementById('application');
const device = await createGraphicsDevice(canvas, {
    deviceTypes: [DEVICETYPE_WEBGPU] // 失败时工厂会继续尝试 WebGL2
});
const options = new AppOptions();
options.graphicsDevice = device;
options.componentSystems = [RenderComponentSystem, CameraComponentSystem, LightComponentSystem];
options.resourceHandlers = [TextureHandler, ContainerHandler];
const app = new AppBase(canvas);
app.init(options);
const camera = new Entity('camera');
camera.addComponent('camera', { clearColor: new Color(0.1, 0.1, 0.12) });
camera.setPosition(0, 2, 6);
app.root.addChild(camera);
const light = new Entity('light');
light.addComponent('light');
light.setEulerAngles(45, 30, 0);
app.root.addChild(light);
const box = new Entity('box');
box.addComponent('render', { type: 'box' });
box.setEulerAngles(30, 45, 0);
app.root.addChild(box);
app.start();
```

### 运行边界：页面、图形层与资源服务

从部署角度看，引擎没有独立服务进程：业务代码、`AppBase` 和帧循环都在页面主线程；静态资源来自 HTTP 服务器或 CDN；WebGL/WebGPU 调用穿过浏览器图形层，最终由 GPU 驱动执行。跨出页面边界的只有资源请求和图形 API 调用。

```mermaid
flowchart TD
    accTitle: 浏览器应用的部署与运行边界
    subgraph Host[静态托管]
        CDN[(资源服务器)]:::store
    end
    subgraph Page[页面主线程]
        Code[业务代码]:::entry
        App[AppBase与场景]:::core
        Canvas[Canvas]:::store
    end
    subgraph Platform[浏览器图形层]
        API[WebGL或WebGPU]:::external
        GPU[GPU驱动]:::external
    end
    CDN -->|HTTP| Code
    Code --> App --> Canvas --> API --> GPU
```

这个边界决定错误归属：资源请求失败属于网络/解析域，应由 `AssetRegistry` 的 `error` 事件暴露；上下文丢失属于图形域，应由 `GraphicsDevice` 的 `devicelost` / `devicerestored` 暴露。

场景逻辑不应在资源或设备事件里直接修改渲染器内部状态。销毁但未释放的 WebGL 上下文会占用浏览器配额，官方建议对不再使用的 canvas 调用 `WEBGL_lose_context` 释放。

### 选型：可裁剪入口与兼容入口

如果项目从零开始，先判断是否需要按需打包；如果已有代码大量依赖 `new Application(canvas)` 和全量系统，迁移成本也要纳入决策。下面的选择图只覆盖入口选择，不涉及具体渲染后端。

```mermaid
flowchart TD
    accTitle: 选择 AppBase 或 Application 的决策条件
    A([新建应用]):::entry --> B{需要裁剪包体}:::core
    B -->|是| C[可裁剪入口]:::ok
    B -->|否| D{已有旧工程}:::core
    D -->|是| E[兼容入口]:::warn
    D -->|否| C
```

“可裁剪入口”是 `AppBase + AppOptions`，“兼容入口”是 `Application`。前者需要维护系统与处理器清单，但能配合 Vite/Rollup/esbuild 做 tree-shaking；后者代码更少，却会带入全部内置系统，且同步构造无法直接创建 WebGPU 设备。

一次性原型的迁移成本可能高于收益；若目标是移动端包体或 WebGPU，应优先把入口收敛到 `AppBase`。

### 排障：对象不显示时先查哪一层

```mermaid
flowchart TD
  accTitle: 对象不显示的排查顺序
  N0["对象不显示"]
  N1["组件是否存在"]
  N2["资源是否加载"]
  N3["设备是否丢失"]
  N4["相机图层"]
  N5["剔除和材质"]
  N0 -->|"先确认组件存在"| N1
  N1 -->|"存在则查资源加载"| N2
  N2 -->|"资源正常查设备"| N3
  N3 -->|"设备未丢查相机图层"| N4
  N4 -->|"最后查剔除和材质"| N5
```

对象不显示通常不是单一原因。先确认组件是否存在，再确认资源是否加载、设备是否丢失，最后才检查相机图层、剔除和材质；顺序错了就会在渲染器里追一个资源问题。

```mermaid
flowchart TD
    accTitle: 对象不显示时的分层排查路径
    A([对象不显示]):::entry --> B{组件存在}:::core
    B -->|否| C[检查系统注册]:::danger
    B -->|是| D{资源已加载}:::core
    D -->|否| E[检查错误与URL]:::warn
    D -->|是| F{上下文正常}:::core
    F -->|否| G[等待恢复并重建内容]:::warn
    F -->|是| H[检查相机图层与材质]:::warn
```

排查时用可观察信号：`entity.render` 是否存在判断系统注册；`asset.resource` 是否为空、是否收到 `error` 判断资源；`app.graphicsDevice.isContextLost()` 判断设备。

相机是否包含该图层、材质是否因 `unload` 回退到默认材质，属于最后一层检查。图中的“上下文正常”应同时看 `contextLost` 与 `isContextLost()`，后者还会查询底层 `gl.isContextLost()`。

### 迁移对照：把机制搬到自己的项目

| 原项目约束 | 可保留原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| GPU 上下文会丢失，CPU 侧的引用需要保留 | 资源对象集中登记，丢失时失效、恢复时重建 | 如果目标运行时没有可重建上下文，可删掉恢复路径；如果使用 WebGPU，需要处理 `devicerestorefailed` | 模拟丢失、修改尺寸、恢复，断言 backbuffer 重建且帧循环恢复 |
| 同一 URL 与类型会被多个组件同时请求 | 用 key 合并进行中请求，成功缓存，失败广播 | 新场景若允许用户强刷，要暴露 `force` / 清理缓存；若资源可能被就地修改，要改成实例隔离 | 两个并发请求只抓取一次；失败后不缓存；强制重载只回调一次 |
| 渲染管线需要复用渲染目标并减少 pass 切换 | 编译阶段判定 store / load 与 pass 合并 | 单 pass 场景可以直接顺序调用；有跨 pass 回读时必须禁用合并 | 两个同目标 pass，第二个不清屏，断言前一个 store；插入回调后不再合并 |
| 包体需要按功能裁剪 | 词法名到类的映射集中注册，缺失依赖快速失败 | 包体不敏感的工具类项目可以用全量注册；服务端无 DOM 环境要替换输入与设备 | 不注册系统时 `addComponent` 返回 `null`；不注册处理器时加载返回错误 |
| 组件可能在资源到达前就创建，也可能先被销毁 | 事件绑定必须与生命周期同寿，回调先校验当前状态 | 如果资源永远同步可用，可退化为直接赋值；但异步适配层仍应保留解绑接口 | 资源晚到后组件收到一次通知；组件销毁后旧回调不再触发 |

### 已知边界与简化条件

- **失败资产的 `loaded` 语义**：`AssetRegistry` 在错误分支也写入 `loaded=true`。如果你的上层代码用 `loaded` 判断成功，会得到错误结论；必须监听 `error` 或检查 `resource`。
- **恢复不保证完整**：`devicerestored` 之后，渲染目标内容、storage buffer 内容和运行时生成的 GPU 数据不会自动还原；需要应用重新生成。WebGL 不提供“恢复失败”事件，不能假设恢复一定发生。
- **事件订阅是双刃剑**：`ModelComponent` 的 `materialAsset` 依赖资产事件解耦加载顺序，但每个事件都必须在切换或销毁时精确解绑。共享资产上的订阅者可能不止一个，测试应验证“自己的回调被移除”，而不是“事件表为空”。
- **可简化的场景**：如果应用没有异步资源、只使用一种图形后端、对象生命周期与页面同寿，可以去掉资源缓存、帧图编译和上下文恢复；但仍建议保留“设备先行、注册显式、失败可观察”三个最小契约。
- **材料边界**：本次核对覆盖了应用、ECS、资源、帧图、WebGL/WebGPU 设备与部分测试；未逐一验证所有第三方资源处理器、所有 WebGPU 资源类型和所有浏览器在上下文恢复上的行为。与具体项目相关的性能数据、兼容性和恢复完整性，应以目标浏览器与目标版本的实测为准。

## 参考来源

### 相关高星 GitHub 仓库

- [mrdoob/three.js](https://github.com/mrdoob/three.js)：对照 WebGL/WebGPU 渲染器、场景对象与资源生命周期的另一种组织方式，帮助理解 PlayCanvas 把帧图和设备抽象放在什么位置。
- [BabylonJS/Babylon.js](https://github.com/BabylonJS/Babylon.js)：同样覆盖 WebGL 2 与 WebGPU 的完整引擎，可对照多后端设备、场景系统和扩展机制的设计取舍。
- [KhronosGroup/glTF](https://github.com/KhronosGroup/glTF)：理解 PlayCanvas 资源管线中 GLB/glTF 容器、材质和纹理依赖所遵循的运行时资产格式。

### 相关深度文章与官方资料

- [PlayCanvas Engine 官方手册](https://developer.playcanvas.com/user-manual/engine/)：概括引擎入口、`createGraphicsDevice`、`AppBase` 与 WebGPU/WebGL 2 双后端定位。
- [PlayCanvas ECS 官方手册](https://developer.playcanvas.com/user-manual/ecs/)：说明实体、组件、系统以及 `app.root` 场景树的公开语义，可与 `ComponentSystem` 源码对照阅读。
- [PlayCanvas Assets 官方手册](https://developer.playcanvas.com/user-manual/assets/)：解释 Asset 与 Resource 的区别、资产生命周期和加载/卸载入口。
- [Using the Engine Standalone](https://developer.playcanvas.com/user-manual/engine/standalone/)：给出 Vite 与 import map 两种最小接入方式，以及 `AppOptions` 的推荐装配步骤。
- [Bundle Size and Tree Shaking](https://developer.playcanvas.com/user-manual/engine/bundle-size/)：解释为什么 `AppBase` 需要显式注册组件系统和资源处理器，以及缺失依赖时的失败表现。
- [HTMLCanvasElement: webglcontextlost event](https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/webglcontextlost_event)：说明上下文丢失事件的触发条件、可观察信号与 `WEBGL_lose_context` 调试扩展。
- [WebGL Specification](https://registry.khronos.org/webgl/specs/latest/1.0/#5.15)：规范第 5.15 节给出上下文丢失/恢复的排队条件，支撑 `preventDefault()` 与恢复事件之间的因果关系。
