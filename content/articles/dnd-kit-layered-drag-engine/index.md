---
slug: dnd-kit-layered-drag-engine
title: dnd-kit 源码导读：分层拖拽引擎、碰撞回执与乐观排序
summary: 从 React 看板拖拽的真实链路出发，拆解 dnd-kit 的抽象核心、DOM 传感器与测量、碰撞回执、乐观排序和渲染屏障，并给出可迁移的实现约束与最小复刻路径。
topics:
- open-source
tags:
- react
- typescript
- state-machine
- architecture
- ui
language: zh
status: published
access: free
published_at: 2026-12-25
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/clauderic/dnd-kit
  references:
  - https://deepwiki.com/clauderic/dnd-kit
  generated_at: 2026-12-25T11:31:55.201Z
---

# dnd-kit 源码导读：分层拖拽引擎、碰撞回执与乐观排序

## 核心结论

- dnd-kit 把拖拽拆成四层：`@dnd-kit/abstract` 只定义 Manager、会话、实体、插件、传感器和碰撞协议；`@dnd-kit/dom` 把浏览器事件、DOM 测量、滚动和视觉反馈接进来；`@dnd-kit/react` 只负责把 React 的异步提交变成可等待的边界；`@dnd-kit/state` 与 `@dnd-kit/geometry` 提供信号和几何基元。
- 一次拖拽的归属由 **`AbortController`** 和 `DragSession` 唯一确定。==旧会话的异步完成即使晚到，也不能释放新会话的待办或改写它认领的目标==。
- 碰撞不是一次纯函数调用，而是一条响应式管线：观察位置与形状、按目标过滤、调用 per-droppable 检测器、按优先级排序、派发 `collision`、再通过 `setDropTarget` 进入 `dragover` 与渲染等待。**放置回执**把“这次落点由哪次输入、哪个布局产生”记录下来，防止陈旧命中反复改目标。
- 乐观排序会直接移动 DOM，但会给受控状态一次渲染机会。应用如果在渲染中改了 `index` 或 `group`，插件就退出；拖动取消时，插件只回滚自己改过的 DOM 顺序和排序索引。==业务数据是否回滚、何时持久化，仍由宿主应用决定==。
- 仓库没有把拖拽做成服务，也没有后端存储或 Web Worker：Manager、注册表、碰撞状态和排序快照都在浏览器内存里；外部依赖主要是 DOM API、React 和 `@preact/signals-core`。

## 背景

用例是一个 React 看板：卡片 `A` 从 `Todo` 拖到 `Doing`，拖动中要看到占位变化，松手前确定落点，按 `Escape` 恢复原顺序。约束是指针、触摸、键盘可用，且嵌套目标与异步渲染不能互相干扰。

常见做法把监听、碰撞和业务写入塞进一个组件。引入异步提交、重叠目标和取消后，竞态出现：指针已抬起，上一帧计算还在跑；旧拖动已取消，渲染回调却在新拖动后才完成。

dnd-kit 把职责拆开：传感器翻译动作，会话写状态，碰撞观察器产出候选，适配器回答渲染何时完成，排序插件只做不覆盖受控状态的乐观反馈。代价是跨层要传递所有权与完成信号。

本文核对 `main` 提交 `5fb553a`，核心包 `0.5.4`。源码或测试能确认的称源码事实，对动机的归纳是设计推断。`packages/abstract/model` 的四个 TLA+ 模型把生命周期、完成、移动和放置的不变量写成可检查约束。

## 深入分析

下面四章沿着同一条看板拖拽链路展开：先看系统边界和组件依赖，再逐个拆解组件，然后把组件放回启动、移动、落点和失败恢复的时序里，最后抽出四个最影响行为的机制。每一节都尽量把“谁写状态、谁等待、失败时谁接手”落到具体符号上。

## 系统全景

### 典型用例与约束

源是 `Todo` 列中的卡片 `A`，目标是 `Doing` 列。用户按下卡片、拖动、越过列边界、松手。系统必须同时满足四个约束：输入可以来自鼠标、触摸或键盘；页面上存在嵌套 droppable 和滚动容器；React 的提交与布局测量是异步的；取消时不能留下半改过的 DOM 或索引。

这里没有服务端参与，也没有需要持久化的拖拽状态。需要被管理的“状态”分成两类：一类是库自己的运行期状态，例如当前会话、实体注册表、碰撞结果、排序快照；另一类是宿主应用的业务状态，例如 `items` 数组。后者可以驱动 React 重新渲染，但库不应该直接改它。

### 分层组件与依赖

读图：先看依赖方向，再看每个子系统把什么留在自己边界内。入口是 React 适配层，真正的协调中心在抽象 Manager，DOM 层只负责浏览器相关实现。

```mermaid
flowchart TD
  accTitle: dnd-kit 的分层组件与依赖方向
  subgraph App[框架适配]
    Provider[React适配]:::entry
  end
  subgraph DOM[DOM实现]
    Sortable[排序扩展]:::core
    Entities[拖拽实体]:::core
    Sensors[指针键盘]:::core
    DomMgr[DOM Manager]:::core
  end
  subgraph Core[抽象核心]
    AbsMgr[抽象Manager]:::core
    Pipeline[动作与碰撞]:::core
  end
  subgraph Base[基础层]
    State[状态与几何]:::store
  end
  Provider --> Sortable
  Provider --> DomMgr
  Sortable --> Entities
  Entities --> DomMgr
  Sensors --> DomMgr
  DomMgr --> AbsMgr
  AbsMgr --> Pipeline
  Pipeline --> State
```

图中的箭头表示“依赖并调用”，不是数据流的全部。`Provider` 只创建 Manager、注入 React 渲染器和事件回调；`Sortable` 组合 `Draggable` 与 `Droppable`，两者注册进 DOM Manager；`Sensors` 绑定实体，把浏览器事件翻译成 `actions.start/move/stop`；DOM Manager 继承抽象 Manager，并额外注入 `CollisionGeometry`、滚动和样式插件；抽象 Manager 再把动作、会话、碰撞观察器和注册表组织起来。

```mermaid
classDiagram
  accTitle: 三层组件如何依赖 Renderer
  class N0["抽象核心"]
  class N1["Renderer"]
  class N2["DOM 层"]
  class N3["React 适配层"]
  N0 ..> N1 : 委托完成时机
  N2 ..> N1 : 提供平台渲染器
  N3 ..> N0 : 提交完成后通知
```

之所以在这里划线，是因为每一条边界都对应一个会变化的平台假设。抽象核心里没有 `Element`、`getBoundingClientRect` 或 React，因此可以被别的前端实现复用；代价是它必须把“操作何时算完成”交给平台提供的 `Renderer`。DOM 层承担真实元素测量，因此能处理滚动、iframe 坐标和样式反馈；代价是它必须处理那些只在浏览器里出现的生命周期，例如元素卸载、观察器断开和指针捕获失败。React 适配层只关心提交完成，因此不把 React 的状态模型泄漏进核心；代价是核心的很多写操作要延迟到微任务或 `rendering` Promise 之后。

读图：把职责合并后，三类失败会同时出现；它们不是风格问题，而是状态所有权被破坏。

```mermaid
flowchart TD
  accTitle: 合并职责会破坏哪些责任
  A[传感器直接写坐标]:::danger --> B[无法先拦截移动]
  C[组件持有Manager]:::danger --> D[重挂载丢会话]
  E[排序插件写业务数组]:::danger --> F[取消难分乐观与确认]
```

如果把这几条边界合并，问题会立刻出现：传感器直接写坐标，`dragmove` 监听器就无法先 `preventDefault`；组件自己持有 Manager，重挂载会丢会话；排序插件直接写业务数组，取消时无法区分“DOM 乐观移动”和“应用已确认状态”。==边界不是代码组织偏好，而是竞态责任归属的分界线==。

::principle[边界划分的目标是让每类状态只有一个写入者，异步完成只能由当前 owner 提交]

### 运行边界与状态归属

读图：这张图只回答“状态放在哪里、谁有权写、外部服务在哪里”。所有运行期节点都在浏览器页面里。

```mermaid
flowchart TD
  accTitle: 运行边界与状态归属
  subgraph Page[浏览器页面 单进程]
    DomState[DOM状态]:::core
    Runtime[(运行期状态)]:::store
    Manager[拖拽Manager]:::core
    React[React渲染]:::core
  end
  subgraph Host[宿主应用]
    Business[(业务状态)]:::store
  end
  subgraph External[外部服务]
    None[无]:::external
  end
  Manager --> Runtime
  Manager --> DomState
  React --> Manager
  Business --> React
  React --> Business
  Manager -. 不调用 .-> None
```

`Runtime` 是 Manager 内存里的 `dragOperation`、注册表、碰撞状态和排序初始值；`DomState` 是页面上的元素、样式和焦点；`Business` 是应用自己的 `items`、数据库请求和缓存。Manager 只读写前两者，对 `Business` 没有引用。因此“取消拖动后数据回到原位”并不是库的原子事务，而是插件回滚 DOM 与索引、应用再根据 `dragend.canceled` 决定是否回滚业务状态的组合结果。

```mermaid
sequenceDiagram
  accTitle: 运行期状态由谁持有
  participant N0 as "拖拽主链路"
  participant N1 as "内存响应式状态"
  participant N2 as "宿主应用"
  participant N3 as "页面刷新"
  N0 ->> N1 : 读写运行期状态
  N2 ->> N1 : 负责持久化与合并
  N3 ->> N1 : 刷新后状态不恢复
```

外部服务在拖拽主链路中是不存在的。源码里没有网络请求、WebSocket、`localStorage` 或 Worker；`@dnd-kit/state` 是内存响应式状态，`WeakStore` 也只是按 Manager 键控的内存表。刷新页面后，运行期状态不会恢复；持久化、跨标签同步和冲突合并都必须由宿主应用自己解决。

### 功能到组件映射

下表把系统全景中的主要功能落到具体组件、调用方、输入输出、状态归属和源码位置。表中“状态归属”只指拖拽运行期状态，不包含业务数据。

| 功能 | 子系统 | 组件与符号 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 管理一次拖拽会话 | 抽象核心 | `DragDropManager`、`DragActions`、`DragSession` | DOM Manager、传感器、插件 | source 与坐标 → `AbortController`、事件、最终状态 | `dragOperation`、当前 `DragSession` | `packages/abstract/src/core/manager/` |
| 注册实体与扩展 | 抽象核心 | `DragDropRegistry`、`EntityRegistry`、`Entity` | 实体构造函数、框架 Hook、插件 | entity、plugin、sensor、modifier → cleanup 函数 | 注册表 Map、每个实体的 effects | `packages/abstract/src/core/manager/registry.ts`、`packages/abstract/src/core/entities/entity/registry.ts` |
| 计算并选择落点 | 抽象核心 + 碰撞 | `CollisionObserver`、`CollisionNotifier`、`CollisionDetector` | 响应式 effect、`CollisionState` | 位置、形状、droppable → 排序后的 `Collision[]`、目标 ID | `collisionObserver.collisions`、`CollisionState.applied` | `packages/abstract/src/core/collision/`、`packages/collision/src/` |
| 把输入变成动作 | DOM 实现 | `PointerSensor`、`KeyboardSensor`、`ActivationController` | 实体绑定、`Draggable` 的注册 effect | PointerEvent、KeyboardEvent → `start/move/stop` | 传感器本地激活状态、指针捕获 | `packages/dom/src/core/sensors/` |
| 测量元素并渲染反馈 | DOM 实现 | `Draggable`、`Droppable`、`PositionObserver`、`Feedback`、`CollisionGeometry` | Manager、实体、React 渲染器 | `Element` → `DOMRectangle`、样式与占位节点 | `Droppable.shape`、反馈插件状态 | `packages/dom/src/core/entities/`、`packages/dom/src/core/plugins/` |
| 执行排序与乐观重排 | 排序扩展 | `Sortable`、`OptimisticSortingPlugin`、`SortableKeyboardPlugin` | `useSortable`、`dragover`/`dragend` 监听器 | index、group、dragover → DOM 顺序、索引、目标回执 | `Sortable.index/group`、`WeakStore` 初始值 | `packages/dom/src/sortable/`、`packages/helpers/src/move.ts` |
| 连接 React 生命周期 | 框架适配 | `DragDropProvider`、`Renderer`、`useInstance` | React 组件树、Hooks | props、children → Manager、渲染 Promise、实体注册 | Manager 实例、Renderer Promise | `packages/react/src/core/` |
| 保存历史与几何 | 基础层 | `ValueHistory`、`Position`、`Rectangle`、`WeakStore` | 所有上层包 | 坐标、形状写入 → signal 与历史值 | 内存 signal、历史 `initial/current/previous` | `packages/state/src/`、`packages/geometry/src/` |

读表时先看“状态归属”：`DragOperation` 只由 Manager 创建、由会话推进；`EntityRegistry` 只由注册表维护；`shape` 来自 DOM 测量；`index/group` 的初始值放在 `WeakStore`。

## 核心组件逐一拆解

### 子系统：抽象核心

抽象核心定义的是协议而不是平台实现：它不知道元素怎样测量、React 何时提交，也不知道 DOM 的样式规则。它只负责三件事：谁拥有当前拖拽、哪些实体和扩展被注册、碰撞结果怎样被计算并通知。下面的三个组件分别对应这三件事。

#### 组件：DragDropManager 与注册表

`DragDropManager` 是唯一协调者，持有动作、操作状态、注册表、事件监听和碰撞观察器；`DragDropRegistry` 按类型注册实体、插件、传感器与修饰器。DOM Manager 继承它，只额外注入默认传感器、插件和 DOM 测量器。

读图：看 Manager 持有什么、Registry 注册什么，以及哪些关系是类型继承、哪些是运行时注册。

```mermaid
classDiagram
  accTitle: 管理器与实体注册的类型关系
  class DragDropManager {
    +actions
    +dragOperation
    +registry
    +monitor
    +collisionObserver
  }
  class DragDropRegistry {
    +draggables
    +droppables
    +plugins
    +sensors
    +modifiers
  }
  class DragOperation {
    +status
    +sourceIdentifier
    +targetIdentifier
    +position
  }
  class Entity {
    +id
    +manager
    +data
  }
  class Draggable
  class Droppable
  class CollisionObserver
  class CollisionNotifier
  DragDropManager *-- DragDropRegistry : 持有
  DragDropManager *-- DragOperation : 持有
  DragDropManager *-- CollisionObserver : 持有
  DragDropRegistry o-- Entity : 注册
  DragDropRegistry o-- CollisionNotifier : 注册
  Entity <|-- Draggable
  Entity <|-- Droppable
```

图上的组合关系对应源码里的构造函数赋值：Manager 在构造时创建 `DragDropRegistry`、`DragOperation` 和 `CollisionObserver`，因此它们的生命周期不超过 Manager。继承关系只约束“实体具有 id、manager、data 和 effects”这一层；`Draggable` 与 `Droppable` 的差异由各自的 `accepts`、`collisionDetector`、`status` 等成员承担，而不是靠类型系统保证所有语义。

```mermaid
flowchart TD
  accTitle: 批量换 id 如何避免中间态
  N0["Entity.id setter"]
  N1["pendingIdChanges"]
  N2["微任务 batch"]
  N3["批量刷新 signal"]
  N4["注册 effect"]
  N5["重新注册"]
  N0 -->|"暂存新 id"| N1
  N1 -->|"等待微任务"| N2
  N2 -->|"一次性 batch 刷新"| N3
  N3 -->|"触发注册 effect"| N4
  N4 -->|"重新注册实体"| N5
```

需要运行时检查的地方比类型图更多。`DragDropRegistry.register` 用 `instanceof Draggable/Droppable`、`input.prototype instanceof Plugin/Sensor/Modifier` 分支，传入错误类型会抛 `Invalid instance type`；`Entity` 的 id setter 不立即写 signal，而是放进 `Entity.pendingIdChanges`，微任务里一次性 `batch` 刷新，并在注册 effect 中重新注册，避免批量换 id 时出现中间态。`DragOperation.source` 在实体暂时从注册表消失时会回退到 `#previousSource`，这是为了桥接 React 重挂载或跨列移动时的短暂空窗；代价是调用方不能把 `source` 当作“当前一定在注册表中”的强引用。

源码证据：`packages/dom/src/core/manager/manager.ts` 的 `DragDropManager` 构造函数（节选，注释为讲解补充）。

```ts
const plugins = resolveCustomizable(input.plugins, defaultPreset.plugins);
const sensors = resolveCustomizable(input.sensors, defaultPreset.sensors);
const modifiers = resolveCustomizable(input.modifiers, defaultPreset.modifiers);

super({
  ...input,
  // 基础设施插件排在用户插件之前：先测量，再让业务扩展观察同一次提交
  plugins: [
    CollisionGeometry,
    ScrollListener,
    Scroller,
    StyleInjector,
    ...plugins,
  ],
  sensors,
  modifiers,
});

// 把测量插件设为 action 的渲染器，动作完成前必须看到最新 DOM 布局
DragDropManager.setActionRenderer?.(
  this,
  this.registry.plugins.get(CollisionGeometry)
);
```

配置项传函数时会收到默认值并返回新数组；直接传数组则完全替换默认值，因此定制插件时必须显式保留默认项。

```mermaid
flowchart TD
  accTitle: 碰撞计算如何拿到最新布局
  N0["CollisionGeometry"]
  N1["应用渲染器"]
  N2["批量刷新候选矩形"]
  N3["碰撞计算"]
  N4["React 提交后布局"]
  N0 -->|"等待渲染完成"| N1
  N1 -->|"批量刷新矩形"| N2
  N2 -->|"提供最新矩形"| N3
  N3 -->|"使用提交后布局"| N4
```

`CollisionGeometry` 在 `rendering` getter 里先等应用渲染器完成，再批量刷新候选目标矩形；因此碰撞计算看到的是 React 提交后的布局，而不是旧矩形。

| 用法 | 触发与入口 | 输入 → 输出 | 状态归属与失败边界 |
| --- | --- | --- | --- |
| 创建 Manager | `new DragDropManager(options)` | `plugins`、`sensors`、`modifiers`、`renderer` → 已装配的 Manager | 创建注册表、操作、动作、碰撞观察器；`plugins` 构造器错误由 `instanceof` 校验 |
| 注册实体 | `new Draggable({id, element}, manager)` 或 `registry.register(entity)` | 实体 → 清理函数 | 实体进入 `draggables`/`droppables`；同 id 新实例覆盖旧实例并清理旧 effects，旧键上的幽灵注册会被移除 |
| 批量改 id | `entity.id = nextId` | 新 id → 微任务批量重注册 | `Entity.pendingIdChanges` 暂存，flush 时原子更新；若中途注销，注册 effect 的 cleanup 负责清理 |
| 销毁 | `manager.destroy()` | 无 → 释放全部监听器、插件和实体 | 先中止活动会话，再销毁修饰器、注册表和碰撞观察器；清理函数必须可重复调用 |

**设计与实践（组件：DragDropManager 与注册表）**

| 设计要点 | 内容 |
| --- | --- |
| 核心设计 | 把“操作所有权”和“资源注册”分开：Manager 负责前者，Registry 负责后者；插件和实体都通过可逆的 effects 接入。 |
| 必须保持的不变量 | 同一 Manager 最多只有一个活动会话；注册表里的每个实体都有且仅有一个有效注册键；清理函数幂等。 |
| 防止的故障 | 重复注册、id 批量变更留下幽灵键、旧会话在销毁后继续回调、用户替换默认插件时漏掉测量插件。 |
| 可迁移实践 | 条件：有多个长生命周期对象和异步回调；代价：需要额外的注册表和归属检查；更简单替代：单对象手工管理生命周期；最小契约：注册返回幂等 cleanup，异步回调执行前检查 owner token；边界测试：旧 controller 晚完成后尝试写状态，预期被拒绝且新会话不受影响。 |
| 边界测试（预期） | `packages/abstract/tests/drag-lifecycle.test.ts` 已覆盖未知源抛错、旧渲染晚到不启动旧会话、销毁后不再向监听器派发事件。 |

#### 组件：DragActions 与 DragSession

`DragActions` 是外部唯一可调用的写操作入口，暴露 `start`、`move`、`stop`、`setDropTarget` 和 `setDragSource`；`DragSession` 是每次拖拽的单一所有者，维护内部 `phase`、`AbortController`、停止事件和挂起句柄。

读图：重点看 `start` 的同步返回与异步 `dragstart` 之间的分界，以及失败时由谁回收。

```mermaid
flowchart TD
  accTitle: 会话启动与失败回收
  A([start]):::entry --> B{可启动}:::core
  B -->|否| X[拒绝并回收]:::danger
  B -->|是| C[初始化待定]:::core
  C --> D{宿主允许}:::warn
  D -->|否| X
  D -->|是| E[等待渲染]:::async
  E --> F{会话仍当前}:::warn
  F -->|否| X
  F -->|是| G([进入拖动]):::ok
```

`actions.start` 在同步阶段完成三件事：拒绝竞争会话、创建 `DragSession` 并把 `dragOperation.controller` 指向它、写入 `InitializationPending` 和初始坐标。随后 `session.start` 同步派发可阻止的 `beforedragstart`；宿主一旦调用 `preventDefault`，会话立即 `reset`，控制器保持中止，传感器不会看到 `dragstart`。如果没有被阻止，会话进入 `Initializing`，然后等待 `manager.renderer.rendering`，期间允许外部调用 `abort` 或 `stop`。

```mermaid
flowchart TD
  accTitle: 启动返回与失败回收如何分流
  N0["start"]
  N1["session.start"]
  N2["AbortController"]
  N3["渲染 Promise"]
  N4["dragstart"]
  N5["beforedragstart 阻止"]
  N6["reset"]
  N7["stop(true)"]
  N0 -->|"启动会话"| N1
  N1 -->|"立刻返回"| N2
  N3 -->|"兑现后派发"| N4
  N3 -->|"拒绝或取消时"| N7
  N5 -->|"阻止时回收"| N6
```

`start` 在 `session.start` 之后立刻返回 `AbortController`，并不等待渲染完成；真正的 `dragstart` 在渲染 Promise 兑现后派发。这个分界让传感器可以在启动被阻止时同步清理，也让 React 的异步提交不会阻塞事件回调。失败处理分两层：宿主在 `beforedragstart` 阻止时由 `reset` 回收；渲染 Promise 拒绝或在 `Initializing` 阶段被取消时由 `stop(true)` 进入取消流程。旧会话的渲染 Promise 即使晚到，也会因为 `isCurrent()` 和 `phase` 检查而被忽略。

源码证据：`packages/abstract/src/core/manager/lifecycle.ts` 的 `DragSession.start`（节选，注释为讲解补充）。

```ts
start(nativeEvent?: Event): void {
  const {manager, controller} = this;
  const {dragOperation, monitor} = manager;
  const before = defaultPreventable({operation: dragOperation.snapshot()});
  monitor.dispatch('beforedragstart', before);

  if (before.defaultPrevented) {
    this.reset(); // 宿主拒绝时同步释放控制器，绝不进入初始化
    return;
  }
  if (!this.isCurrent()) return;

  this.phase = StatusValue.Initializing;
  dragOperation.status.set(this.phase);
  if (controller.signal.aborted) return;

  // 渲染提交可能晚于本次调用返回；回调里必须再次确认会话所有权
  manager.renderer.rendering.then(
    () => {
      if (!this.isCurrent() || this.phase !== StatusValue.Initializing) return;
      batch(() => {
        this.phase = StatusValue.Dragging;
        dragOperation.status.set(this.phase);
        monitor.dispatch('dragstart', {
          nativeEvent,
          operation: dragOperation.snapshot(),
          cancelable: false,
        });
      });
    },
    () => this.stop(true)
  );
}
```

正常 `stop` 不立刻重置，而是进入排空：等待 `actions.pending` 归零、碰撞计算深度归零、`Entity.pendingIdChanges` 清空，并在 dirty 时刷新碰撞。

取消跳过排空，但仍派发 `dragend` 并等待渲染，随后进入 `Dropped`。这让“取消要快”和“放下要准”成为两条不同路径。

| 用法 | 触发与入口 | 输入 → 输出 | 状态归属与失败边界 |
| --- | --- | --- | --- |
| 开始 | `actions.start({source, coordinates, event})` | 来源与起点 → `AbortController` | 写入当前会话；非 idle 时抛错，未知来源抛错，`beforedragstart` 阻止时返回已中止控制器 |
| 移动 | `actions.move({to})` 或 `{by}` | 绝对坐标或相对位移 → 位置变更、可拦截的 `dragmove` | 只有 `Dragging` 阶段接受；监听器可 `preventDefault`，相对命令会排队，绝对命令可越过前一条 |
| 正常停止 | `actions.stop()` | 无 → 排空、`dragend`、`Dropped`、`Idle` | 等待异步监听器、碰撞和 id 变更；渲染完成后再落状态 |
| 取消 | `actions.stop({canceled: true})` 或 `controller.abort()` | 事件 → 取消事件、`dragend.canceled` | 跳过排空，仍等待渲染并进入 `Dropped`；旧控制器的 abort 不能影响后续会话 |
| 挂起放下 | `dragend` 事件里的 `suspend()` | 返回 `resume`/`abort` 句柄 | 所有句柄都 resume 才进入 `drop`；任一 abort 走重置 |

**设计与实践（组件：DragActions 与 DragSession）**

| 设计要点 | 内容 |
| --- | --- |
| 核心设计 | 用一个会话对象而非全局布尔值表示所有权；动作只负责发事件和排队，真正的状态推进由会话和完成队列协作。 |
| 必须保持的不变量 | 当前会话的 `controller` 与 `dragOperation.controller` 必须一致；`pending` 归零前不能提交正常放下；取消后不能再接受输入。 |
| 防止的故障 | 异步渲染期间开始第二次拖拽、旧 `dragend` 释放新会话待办、取消后仍提交旧目标、放置动画未结束就重置状态。 |
| 可迁移实践 | 条件：异步任务有明确生命周期且可能被取消；代价：需要维护阶段机、完成计数和挂起句柄；更简单替代：同步事件 + 立即写状态；最小契约：唯一 owner、取消能中止所有等待、完成回调带 generation；边界测试：两条相对移动排队时取消，预期只派发第一条且后续不写位置。 |
| 边界测试（预期） | `packages/abstract/tests/action-completion.test.ts` 覆盖“取消丢弃未派发相对命令”“drop 等待已接受工作”“监听器抛错后取消”；`packages/abstract/tests/drag-lifecycle.test.ts` 覆盖挂起、恢复和中止。 |

#### 组件：碰撞观测器与通知器

`CollisionObserver` 是继承 `Plugin` 的响应式观察器，在微任务里合并位置、形状和候选目标，产出排序后的 `Collision[]`。`CollisionNotifier` 是 Manager 自动附加的核心插件，监听碰撞结果并决定是否派发 `collision` 或调用 `setDropTarget`。

读图：先看一次碰撞 pass 的输入和过滤，再看从 `collision` 事件到 `setDropTarget` 的分支。

```mermaid
flowchart TD
  accTitle: 碰撞计算与目标提交流程
  A([位置或形状变化]):::entry --> B[合并重算与过滤]:::core
  B --> C[调用检测器并排序]:::core
  C --> D[派发碰撞事件]:::warn
  D --> E{未被阻止}:::warn
  E -->|是| F([设置落点目标]):::async
  E -->|否| G[保持原目标]:::danger
```

`CollisionObserver` 的 effect 只在 `status.initialized` 且有 `shape` 时订阅候选目标的 `shape`、检测器和优先级；它先对每个目标检查 `disabled` 与 `accepts(source)`，再在微任务里调用检测器。检测器签名是 `({droppable, dragOperation}) => Collision | null`，返回的 `value` 越大越优先，`priority` 和 `type` 再参与排序；因此“指针命中优先于形状重叠”不是硬编码在调用方，而是 `CollisionPriority`、`CollisionType` 和排序函数共同产生的。`computeCollisions` 对检测器使用 `untracked`，避免用户函数里的读取反向污染观察器依赖；如果检测器抛错，异常会向调用方传播，若此时正处于待放下流程，`CollisionState.evaluate` 会把会话标记为取消而不是带着旧目标提交。

```mermaid
sequenceDiagram
  accTitle: 候选命中如何经校验写入 targetIdentifier
  participant N0 as "CollisionNotifier"
  participant N1 as "targetIdentifier"
  participant N2 as "collision 监听器"
  participant N3 as "state.applied"
  participant N4 as "setDropTarget"
  participant N5 as "渲染"
  N0 ->> N2 : 派发可阻止 collision
  N2 ->> N0 : 阻止或失效则退出
  N0 ->> N3 : 通过后写候选
  N0 ->> N4 : 调用 setDropTarget
  N4 ->> N5 : 派发 dragover 并等渲染
  N5 ->> N4 : 渲染完成
  N4 ->> N1 : finally 写实际命中
```

`CollisionNotifier` 不直接写 `targetIdentifier`，它先派发可阻止的 `collision`；监听器如果阻止、取消、销毁 Manager 或读脏了代际，通知器就退出。只有通过检查后，它才把候选写入 `state.applied` 并调用 `setDropTarget`。真正写 `targetIdentifier` 的是 `DragActions.setDropTarget`，它在派发 `dragover` 后等待渲染，并在 `finally` 里把“这次布局之后的实际命中”写回回执。

::warning[目标提交前必须同时校验输入代际与回执归属，否则旧布局会覆盖新落点]

源码证据：`packages/abstract/src/core/collision/notifier.ts` 的 `reconcile`（节选，注释为讲解补充）。

```ts
const reconcile = () =>
  state.evaluate(() => {
    scheduled = false;
    if (!canNotify()) return;
    const {collisionObserver, dragOperation, monitor} = manager;
    if (state.dirty) {
      collisionObserver.forceUpdate();
      if (!canNotify()) return;
    }
    const {collisions} = collisionObserver;
    if (collisions === previousCollisions) return;
    previousCollisions = collisions;

    const {generation, serial, input} = state;
    const event = defaultPreventable({collisions});
    monitor.dispatch('collision', event);

    // 监听器可能取消、改目标或禁用观测器；任一情况都不能再落目标
    if (event.defaultPrevented || destroyed || state.generation !== generation ||
        state.serial !== serial || state.dirty || collisionObserver.disabled ||
        !dragOperation.status.dragging || dragOperation.controller?.signal.aborted)
      return;

    const id = collisions[0]?.id ?? null;
    if (id === dragOperation.targetIdentifier) {
      // 记录已接受回执，避免同一布局重复触发目标切换
      if (applied?.acknowledgment !== id || applied.input !== input) {
        state.applied = {input, source: dragOperation.sourceIdentifier, target: id};
      }
      return;
    }
    state.applied = {input, source: dragOperation.sourceIdentifier, target: id};
    manager.actions.setDropTarget(id).catch(() => {});
  });
```

`generation` 在重置时递增，用于拒绝跨会话结果；`serial` 在每次 `setDropTarget` 开始时递增，用于拒绝被后续目标覆盖的回调。

`input` 在位置或 transform 变化时递增，用于区分同一次输入和新的指针输入；三者一起防止旧碰撞结果被当成新决定。

| 用法 | 触发与入口 | 输入 → 输出 | 状态归属与失败边界 |
| --- | --- | --- | --- |
| 默认检测 | 未指定 `collisionDetector` 时使用 `defaultCollisionDetection` | 指针与形状 → 先指针命中，否则形状重叠 | 检测器只读；结果进入 `collisions` signal |
| 自定义检测 | `droppable.collisionDetector = fn` | 自定义评分 → `Collision` 或 `null` | 检测器抛错会传播；检测器内可取消拖拽，观察器在下一个目标前检查 abort |
| 优先级覆盖 | `droppable.collisionPriority = High` | 数值优先级 → 排序变化 | 目标可覆盖默认优先级；同优先级按 `type`、`value` 排序 |
| 拦截碰撞 | `monitor.addEventListener('collision', e => e.preventDefault())` | 事件 → 跳过默认目标提交 | 监听器可取消/禁用观测器；通知器通过代际检查放弃旧结果 |

**设计与实践（组件：碰撞观测器与通知器）**

| 设计要点 | 内容 |
| --- | --- |
| 核心设计 | 把“算碰撞”和“改目标”拆成观察器与通知器；观察器只产出排序结果，通知器在完整校验后通过动作提交目标。 |
| 必须保持的不变量 | 一次碰撞 pass 在微任务里合并；`targetIdentifier` 只能由 `setDropTarget` 写；提交前必须检查代际、串行号和输入号。 |
| 防止的故障 | 同一帧多次指针移动触发多次全量扫描、检测器取消后仍提交目标、监听器改目标后被旧回调覆盖、放置布局变化后仍使用旧命中。 |
| 可迁移实践 | 条件：多个异步生产者竞争同一个选中值；代价：需要保存输入版本和回执；更简单替代：单生产者同步计算；最小契约：写选中值前校验版本与 owner，读取者只消费已确认结果；边界测试：一次 `batch` 更新 20 个目标形状，预期只触发一次碰撞回调和一次检测循环。 |
| 边界测试（预期） | `packages/collision/tests/collision-pass.test.ts` 验证批处理合并为一次 pass；`packages/collision/tests/action-completion.test.ts` 验证检测器抛错、检测器取消和监听器取消。 |

**设计与实践（子系统：抽象核心）**

| 分工 | 共同保证 | 取舍理念 | 可迁移实践 |
| --- | --- | --- | --- |
| Manager/Registry 管资源与所有权；Actions/Session 管生命周期与完成队列；Collision 管线管目标选择。 | 单一活动会话、注册可逆、异步完成受代际约束、目标选择有回执；TLA+ 模型把 `SourceOwned`、`EndOnce`、`DrainBeforeEnd`、`CountOwnedJobs`、`NoLateStart` 写成可检查的不变量。 | 用显式的状态机、队列和版本号换取可插拔与异步安全；不把 React 或 DOM 假设写进核心，因而核心更抽象但调用链更长。 | 适用条件：需要并发异步任务和多个可替换实现；代价：状态和代际字段增多，调试要观察事件顺序；更简单替代：同步请求-响应式流程；最小契约：唯一 owner、幂等清理、完成回调携带 generation；边界测试：`beforeDragStart` 阻止启动后旧渲染 Promise 才完成，预期不触发 `dragstart` 且新会话可以立即开始。 |

### 子系统：DOM 实现与输入

DOM 层把“浏览器里发生了什么”翻译成抽象核心能理解的动作和几何。它分成两半：传感器负责把手势变成 `start/move/stop`，实体与测量负责把真实元素变成可排序的 `Shape`，并在渲染后刷新。两部分都不直接决定业务结果，只把事实和动作交给 Manager。

#### 组件：PointerSensor 与 KeyboardSensor

`PointerSensor` 处理鼠标、触摸和触控笔的 Pointer Events，`KeyboardSensor` 处理键盘启动、移动与结束。它们都是绑定在具体 `Draggable` 上的插件实例：实体注册时调用 `sensor.bind`，注销时执行 cleanup。

读图：先看 pointerdown 的过滤与激活，再看捕获失败如何回收，最后看成功后的移动/结束入口。

```mermaid
flowchart TD
  accTitle: 指针从按下到捕获
  A([pointerdown]):::entry --> B{过滤通过}:::core
  B -->|否| X[不进入拖动]:::danger
  B -->|是| C[计算约束与坐标]:::core
  C --> D{约束满足}:::warn
  D -->|否| X
  D -->|是| E[start 并捕获指针]:::core
  E --> F{捕获成功}:::warn
  F -->|否| X
  F -->|是| H([move 或 stop]):::ok
```

`handlePointerDown` 先做一串同步拒绝：传感器被禁用、已有激活控制器、不是主指针、不是左键、目标不是元素、源被禁用、事件已被另一个传感器捕获、Manager 不空闲，任何一个成立都直接返回。默认的 `preventActivation` 还会检查事件目标是否位于交互元素内，避免在按钮或输入框上误触发拖拽。随后它用 `getFrameTransform` 把屏幕坐标校正到源元素所在 frame 的坐标系，再创建 `ActivationController`，把 `pointermove`、`pointerup`、`pointercancel` 和 `dragstart` 监听器绑定到当前文档集合。

```mermaid
flowchart TD
  accTitle: 激活约束如何触发或中止启动
  N0["鼠标约束"]
  N1["触摸约束"]
  N2["文本输入约束"]
  N3["其他指针约束"]
  N4["ActivationController"]
  N5["handleStart"]
  N6["abort 整个激活"]
  N7["handleCancel"]
  N4 -->|"分发事件"| N0
  N4 -->|"分发事件"| N1
  N4 -->|"分发事件"| N2
  N4 -->|"分发事件"| N3
  N0 -->|"handle 上立即激活"| N5
  N1 -->|"250ms 且移动不超 5px"| N5
  N2 -->|"200ms 后激活"| N5
  N3 -->|"200ms 或移动超 5px"| N5
  N0 -->|"中止"| N6
  N1 -->|"中止"| N6
  N2 -->|"中止"| N6
  N3 -->|"中止"| N6
  N5 -->|"document.body 捕获失败"| N7
```

激活约束是“或”的关系：默认鼠标在 handle 上立即激活；触摸需要 250ms 延迟且移动不超过 5px；文本输入需要 200ms 延迟；其他指针既可以在 200ms 后激活，也可以在移动超过 5px 时激活。`ActivationController` 把事件分发给每个约束，任一约束触发 `activate` 就进入 `handleStart`，任一约束中止则 `abort` 整个激活。`handleStart` 调用 `actions.start` 后，把指针捕获设到 `document.body`，而不是源元素本身；捕获失败会走 `handleCancel`，不会留下一个半初始化的会话。

```mermaid
flowchart TD
  accTitle: 移动事件如何合并并收尾清理
  N0["移动监听器"]
  N1["pointermove"]
  N2["帧合并"]
  N3["pointerup"]
  N4["flush"]
  N5["stop"]
  N6["cleanup"]
  N7["激活控制器"]
  N0 -->|"只接受同一 pointerId"| N1
  N1 -->|"按帧合并"| N2
  N0 -->|"只接受同一 pointerId"| N3
  N3 -->|"先 flush"| N4
  N4 -->|"再 stop"| N5
  N6 -->|"移除监听器"| N0
  N6 -->|"中止"| N7
```

移动监听器只接受同一 `pointerId` 的事件；`pointermove` 按帧合并，`pointerup` 先 flush 再 `stop`。`cleanup` 移除监听器、清空最新坐标并中止激活控制器；捕获由浏览器释放。

源码证据：`packages/dom/src/core/sensors/pointer/PointerSensor.ts` 的 `handlePointerDown` 与 `handleStart`（节选，注释为讲解补充）。

```ts
if (this.disabled || this.controller || !event.isPrimary || event.button !== 0 ||
    !isElement(event.target) || source.disabled || isCapturedBySensor(event) ||
    !this.manager.dragOperation.status.idle) return;

const {pointerId} = event;
// 只跟踪发起激活的指针；第二根手指不能移动、放下或取消当前拖拽
const forPointer = (listener: (event: PointerEvent) => void) => (event: PointerEvent) => {
  if (this.controller === controller && event.pointerId === pointerId) listener(event);
};

// ... 省略激活约束和文档监听器绑定

try {
  pointerCaptureTarget.setPointerCapture(event.pointerId);
} catch {
  // 捕获失败时不能留下一个半初始化的会话
  this.handleCancel(event);
  return;
}
```

键盘路径共用同一组 `actions`，但默认只允许焦点在 handle 或 element 上，避免在内部按钮按空格误启动。启动键、方向键和结束/取消键都可通过 `keyboardCodes` 覆盖，`Shift` 会把步长乘以 5。

```mermaid
sequenceDiagram
  accTitle: 传感器如何接管与释放输入
  participant N0 as "PointerSensor"
  participant N1 as "AutoScroller"
  participant N2 as "document"
  participant N3 as "actions"
  participant N4 as "cleanup"
  N0 ->> N1 : 启动后关闭
  N0 ->> N2 : capture 阶段监听
  N0 ->> N3 : 释放输入后 stop
  N0 ->> N4 : 滚动恢复交给
```

启动后它关闭 `AutoScroller`，把监听放到 document capture 阶段；结束时先释放输入，再调用 `actions.stop`，滚动恢复交给 cleanup。

| 维度 | 指针路径 | 键盘路径 |
| --- | --- | --- |
| 触发 | `pointerdown` 后满足延迟/距离约束 | 焦点位于 handle/element 时按启动键 |
| 初始坐标 | 事件坐标经 frame transform 校正 | 元素 `DOMRectangle` 的中心点 |
| 移动 | 记录最新坐标，按帧合并后 `actions.move({to})` | 方向键映射为 `actions.move({by})`，支持 Shift 加速 |
| 结束/取消 | `pointerup` 结束；`Escape`、`pointercancel`、捕获失败取消 | 结束键结束；`Escape` 取消；document capture 监听 |
| 附加约束 | 只跟踪发起指针；捕获到 body；阻止点击与触摸滚动 | 启动时禁用 AutoScroller；结束或 cleanup 时恢复 |

**设计与实践（组件：PointerSensor 与 KeyboardSensor）**

| 设计要点 | 内容 |
| --- | --- |
| 核心设计 | 传感器只读取浏览器事件并调用动作，不直接改坐标或目标；把“何时算拖拽开始”做成可组合约束，把“哪个指针拥有会话”做成显式过滤。 |
| 必须保持的不变量 | 一次激活只对应一个 `pointerId`；每个监听器都必须有 cleanup；捕获失败或提前释放时必须取消会话。 |
| 防止的故障 | 第二根手指抢占拖拽、按钮内长按误启动、捕获失败后监听器泄漏、`pointerup` 早于帧导致最后一次移动丢失。 |
| 可迁移实践 | 条件：需要支持多种输入设备且共享同一业务动作；代价：输入适配层要管理约束、捕获和清理；更简单替代：只做鼠标事件并允许偶尔误触；最小契约：激活返回取消句柄、事件绑定返回幂等 cleanup、每个事件携带 owner/pointerId；边界测试：在 250ms 延迟内抬起手指，预期不调用 `start` 且不残留 document 监听。 |
| 边界测试（预期） | `packages/dom/tests/pointer-sensor.test.ts` 覆盖延迟激活、提前取消、窗口 touchmove 引用计数；`packages/dom/tests/keyboard-sensor.test.ts` 覆盖键位匹配和结束后 `AutoScroller` 恢复。 |

#### 组件：DOM 实体与测量反馈

DOM 实体在抽象实体上增加 `element`、`handle` 和 DOM effects：Draggable 注册时绑定传感器，Droppable 在条件满足时启动 `PositionObserver` 测量矩形；`Feedback` 读写样式与占位，`CollisionGeometry` 在渲染后刷新形状。

读图：看一次目标形状从“目标可用”到“碰撞观察器读到新形状”的路径，注意测量只在满足条件时启动。

```mermaid
sequenceDiagram
  accTitle: 目标形状如何被观察与刷新
  participant M as 管理器
  participant S as 拖拽源
  participant D as 放置目标
  participant O as 位置观察器
  participant C as 碰撞观测器

  M-->>S: 进入已初始化
  S-->>D: 接受判断
  D->>O: 启动观察
  O-->>D: 返回矩形
  D->>D: 写入形状
  D-->>C: 形状变化信号
  C->>C: 合并重算
```

`Droppable` 的 effect 只有在 `source` 存在、`status.initialized`、`element` 存在、未禁用且 `accepts(source)` 时为真，才把 `observePosition` 设为 true 并创建 `PositionObserver`。`PositionObserver` 用 `IntersectionObserver` 判断可见性，用 `ResizeNotifier` 监听尺寸，并用 75ms 节流合并位置变化；元素不可见或脱离文档时，它以 `null` 回调，`Droppable` 随即把 `shape` 置空，避免碰撞继续命中一个已经不在布局中的元素。观察器的 cleanup 也会清空 `shape`，所以卸载或切换目标不会留下幽灵矩形。

```mermaid
flowchart TD
  accTitle: 拒绝嵌套 droppable 的条件
  N0["Droppable.accepts"]
  N1["accept 配置"]
  N2["嵌套 droppable"]
  N3["同一 sortable"]
  N4["isStrictDescendant"]
  N0 -->|"检查 accept 配置"| N1
  N0 -->|"跨边界向上查找"| N4
  N4 -->|"判定严格位于内部"| N2
  N2 -->|"默认拒绝"| N0
  N0 -->|"同一 sortable 例外"| N3
  N3 -->|"允许"| N0
```

`Droppable.accepts` 还有一条容易忽略的约束：除了检查 `accept` 配置，它还会拒绝那些严格位于拖拽源元素或源代理元素内部的 droppable，除非目标就是同一个 sortable 的自身。这样，拖动一个包含嵌套可放置区域的卡片时，不会把卡片放进自己的子树。源码在 `isStrictDescendant` 中跨 ShadowRoot 和 frame 边界向上查找；`ProxiedElements` 用来处理 Feedback 把源元素移动后留下的占位代理。`CollisionGeometry` 则把“应用渲染完成”与“目标测量”串起来：它的 `rendering` getter 先等应用渲染器，再在 `batch` 中刷新所有未禁用且接受当前源的目标形状，确保碰撞使用的是提交后的布局。

源码证据：`packages/dom/src/core/entities/droppable/droppable.ts` 的 `Droppable` 构造函数（节选，注释为讲解补充）。

```ts
const observePosition = signal(false);
super({
  ...input,
  collisionDetector,
  effects: () => [
    () => {
      const {element, manager} = this;
      if (!manager) return;
      const {source} = manager.dragOperation;
      // 只有当前源接受、未禁用且处于已初始化阶段的目标才值得测量
      observePosition.value = Boolean(
        source && manager.dragOperation.status.initialized && element &&
        !this.disabled && this.accepts(source)
      );
    },
    () => {
      const {element} = this;
      if (observePosition.value && element) {
        const positionObserver = new PositionObserver(element, updateShape);
        return () => {
          positionObserver.disconnect();
          this.shape = undefined; // 观察器断开时必须清掉旧形状，避免幽灵落点
        };
      }
    },
  ],
});
```

`Feedback` 根据 `feedback` 选项选择原元素、克隆节点或 overlay，创建 placeholder、写入 `data-dnd-*` 属性，并用 CSS 变量控制位移与缩放。

它会改变 DOM 结构，所以 `Droppable.accepts` 必须同时检查源元素和代理元素，`CollisionGeometry` 必须在渲染后重新测量。`Droppable` 负责形状，`Feedback` 负责观感，观测器只消费形状。

| 用法 | 触发与入口 | 输入 → 输出 | 状态归属与失败边界 |
| --- | --- | --- | --- |
| 创建可拖拽元素 | `new Draggable({id, element, handle})` | 元素与手柄 → 绑定传感器 | 元素/手柄是 signal；注册时绑定，注销时解绑 |
| 创建可放置元素 | `new Droppable({id, element, accept})` | 元素与接受规则 → 可测量目标 | `shape` 由 `PositionObserver` 写；不满足条件时清空 |
| 选择反馈模式 | `Feedback.configure({feedback: 'move' / 'clone' / 'none'})` | 源元素 → placeholder、克隆或 overlay | 反馈插件拥有样式状态；移动源元素时 droppable 代理参与接受判断 |
| 渲染后刷新几何 | `CollisionGeometry.rendering` | 应用渲染完成 → 批量刷新 `shape` | 只有拖动中且当前源仍有效时刷新；渲染失败由动作完成链取消 |

**设计与实践（组件：DOM 实体与测量反馈）**

| 设计要点 | 内容 |
| --- | --- |
| 核心设计 | 让实体只暴露“形状”和“接受规则”，把 DOM 测量、可见性观察和样式反馈隔离在 DOM 包内；测量只在目标可能成为落点时启动。 |
| 必须保持的不变量 | 不可见或已卸载的目标不能保留旧 `shape`；源元素的严格子孙不能成为目标，除非是 sortable 自身；测量结果必须来自最新布局。 |
| 防止的故障 | 滚动或隐藏元素留下幽灵落点、拖动嵌套卡片时命中自己的子区域、Feedback 移动 DOM 后使用旧矩形、大量目标在每次渲染时重复扫描。 |
| 可迁移实践 | 条件：UI 状态依赖实时几何且元素会移动、隐藏或重挂载；代价：观察器、节流和清理逻辑较多；更简单替代：只在开始时测一次矩形；最小契约：观察器返回幂等 disconnect，形状在失效时显式清空，刷新与渲染提交绑定；边界测试：拖动包含内层 droppable 的卡片经过其子区域，预期 `accepts` 对内层目标返回 false。 |
| 边界测试（预期） | `packages/dom/tests/droppable-eligibility.test.ts` 验证嵌套目标过滤；`packages/dom/tests/collision-geometry.test.ts` 验证渲染后批量刷新；`packages/dom/tests/animation-measurement.test.ts` 验证动画期间的测量。 |

**设计与实践（子系统：DOM 实现与输入）**

| 分工 | 共同保证 | 取舍理念 | 可迁移实践 |
| --- | --- | --- | --- |
| 传感器把浏览器事件转成动作；实体与观察器把 DOM 变成形状；Feedback 和 CollisionGeometry 只处理渲染与测量副作用。 | 输入不直接写状态、测量只对有效目标发生、清理覆盖监听器与观察器、坐标统一到 frame 坐标系。 | 把浏览器复杂性留在 DOM 层，抽象核心保持可移植；代价是 DOM 层要自己处理 pointer capture、iframe、滚动、可见性和样式。 | 适用条件：同一业务逻辑要支持多种输入和框架；代价：适配层代码量和清理路径增加；更简单替代：单一框架下用组件内事件和 `getBoundingClientRect`；最小契约：输入→动作、测量→形状、失效→清空、注销→幂等 cleanup；边界测试：在 `pointerdown` 后 100ms 内触发 `pointercancel`，预期会话不启动且 document 监听器数为 0。 |

### 子系统：排序扩展与框架适配

排序扩展是 DOM 层之上的组合层：`Sortable` 把 `Draggable` 与 `Droppable` 绑成条目，`OptimisticSortingPlugin` 直接改 DOM 顺序提供即时反馈。框架适配层则把“何时渲染完成”翻译成 Promise；一个管顺序，一个管提交时机。

#### 组件：Sortable、OptimisticSortingPlugin 与 move

`Sortable` 创建 `SortableDraggable` 与 `SortableDroppable`，共享 manager 和实例，因此源、目标与索引同步。默认插件是 `SortableKeyboardPlugin` 与 `OptimisticSortingPlugin`；初始值存在 `WeakStore`。

读图：`Sortable` 同时拥有拖拽源、放置目标、初始快照和默认插件；后面每次 `dragover` 都围绕这个组合展开。

```mermaid
flowchart TD
  accTitle: Sortable 的实体组合与初始快照
  A([useSortable]):::entry --> B[Sortable]:::core
  B --> C[拖拽实体]:::core
  B --> D[放置实体]:::core
  B --> E[(排序初始值)]:::store
  B --> F[乐观排序插件]:::core
  B --> G[键盘排序插件]:::core
  C --> H[注册到Manager]:::async
  D --> H
```

`OptimisticSortingPlugin` 是 Default Plugin 之一。收到 `dragover` 时，它先确认源和目标都是 sortable，且不是同一个 sortable，然后通过 `createDragTasks` 把工作放到事件派发后的微任务里。`task.current` 会同时检查插件未禁用、源 id 未变、controller 仍是当前 controller、会话仍处于拖动中且未取消；任务先等待一次 `manager.renderer.rendering`，给受控的 React 更新一个提交机会。如果应用在这轮渲染里改了任意 sortable 的 `index` 或 `group`，`hasChanged` 返回 true，插件就退出，不覆盖应用的状态。

```mermaid
flowchart TD
  accTitle: 取消拖动时如何回滚排序
  N0["dragend"]
  N1["controller 仍是原值"]
  N2["canceled 为真"]
  N3["等待渲染"]
  N4["应用未修改状态"]
  N5["还原 DOM"]
  N6["还原 initialIndex"]
  N7["还原 initialGroup"]
  N0 -->|"检查 controller"| N1
  N1 -->|"且 canceled 为真"| N2
  N2 -->|"条件成立"| N3
  N3 -->|"检查应用状态"| N4
  N4 -->|"还原"| N5
  N4 -->|"还原"| N6
  N4 -->|"还原"| N7
```

只有应用没有接管时，插件才用 `move(state, event)` 计算新顺序，直接 `reorder` DOM，并在 `batch` 里更新所有受影响条目的 `index` 与 `group`。随后它调用 `actions.setDropTarget(source.id)`，把落点从“目标条目”改成“源条目自身”；这样做不是笔误，而是向核心确认“这次排序已经被插件接收”，让下一次碰撞通知基于新的 DOM 布局重新判断。拖动取消时，`dragend` 处理函数只在 controller 仍是原 controller 且 `canceled` 为真时回滚：等待渲染、检查应用没有再次修改状态，再把 DOM 和所有 sortable 的 `initialIndex`/`initialGroup` 还原。

源码证据：`packages/dom/src/sortable/plugins/OptimisticSortingPlugin.ts` 的 `dragover` 任务（节选，注释为讲解补充）。

```ts
return tasks.run(async (task) => {
  const current = () => task.current && dragOperation.target?.id === target.id;
  if (!current() || event.defaultPrevented) return;

  // 先让受控状态完成一次渲染；若应用自己改了 index/group，就绝不覆盖
  if (!(await task.waitFor(manager.renderer.rendering))) return;
  if (!current() || event.defaultPrevented) return;

  const newInstances = getSortableInstances();
  if (hasChanged(sortableIndices, instances, newInstances)) return;

  const sourceElement = source.sortable.element;
  const targetElement = target.sortable.element;
  if (!targetElement || !sourceElement) return;

  if (!sameGroup && target.id === source.sortable.group) return;
  const orderedSourceSortables = sort(sourceInstances);
  const orderedTargetSortables = sameGroup ? orderedSourceSortables : sort(targetInstances);
  const state = {
    [sourceGroup]: orderedSourceSortables,
    [targetGroup]: orderedTargetSortables,
  };
  const newState = move(state, event);
  if (state === newState) return;

  reorder(sourceElement, sourceIndex, targetElement, targetIndex);
  batch(() => { /* 把新顺序写回每个 sortable 的 index 与 group */ });
  await task.waitFor(manager.actions.setDropTarget(source.id));
});
```

`move` 是纯数据变换：给定 `items` 和 `dragover`/`dragend` 事件，返回新数组或分组记录，不修改输入。它不依赖 `@dnd-kit/dom`，而是运行时检查 `initialIndex/index`，避免 helpers 与 dom 循环依赖。

它先按 id 在数据中找源和目标；找不到时退回 `initialIndex/group`。取消或没有目标时通常返回原 `items` 并调用 `preventDefault`，便于直接放进受控更新。

| 用法 | 触发与入口 | 输入 → 输出 | 状态归属与失败边界 |
| --- | --- | --- | --- |
| 单列表排序 | `useSortable({id, index})` + `onDragEnd` 中 `move(items, event)` | 条目数组 → 新数组 | 乐观插件负责拖动中的 DOM；应用负责最终数组 |
| 多列排序 | `useSortable({id, index, group})` | 分组记录 → 新分组记录 | `initialGroup/group` 驱动跨组回滚；`move` 用记录键查找父组 |
| 取消回滚 | `dragend.canceled` | 取消事件 → DOM 与索引还原 | 只有原 controller 能回滚；应用若已改状态则放弃回滚 |
| 完全手工状态 | `onDragEnd` 中读取 `initialIndex/index` | 业务自定义结构 → 自定义更新 | 需要自己根据 `canceled` 分支；`isSortable` 只负责类型收窄 |

**设计与实践（组件：Sortable、OptimisticSortingPlugin 与 move）**

| 设计要点 | 内容 |
| --- | --- |
| 核心设计 | 把“视觉顺序”与“业务顺序”分开：插件保留即时 DOM 重排和初始快照，业务数据仍由应用通过 `move` 或手动逻辑提交。 |
| 必须保持的不变量 | 乐观更新前必须让受控渲染完成；应用改了 index/group 时插件必须退出；取消回滚只能针对原 controller 和仍是当前会话的 drag。 |
| 防止的故障 | 覆盖 React 已确认的顺序、跨列移动后回滚到错误列、拖动刚取消就被下一次拖动误回滚、`move` 在计算 id 上找不到源。 |
| 可迁移实践 | 条件：需要低延迟视觉反馈但数据由外部状态机控制；代价：要记录初始快照、等待渲染并检测外部变更；更简单替代：每次 `dragover` 都走受控更新；最小契约：先渲染再接管、写前检查版本、取消只回滚自己写过的部分；边界测试：在 `dragover` 中把 index 改成应用期望值并渲染，预期插件不执行第二次 DOM 重排。 |
| 边界测试（预期） | `packages/dom/tests/optimistic-sorting-plugin.test.ts` 覆盖受控提交、缺失实体、非连续 index；`packages/dom/src/sortable/plugins/__tests__/sorting-lifecycle.test.ts` 覆盖取消回滚、旧 controller 不复用、渲染失败；`packages/helpers/tests/move.test.ts` 覆盖同组与跨组变换。 |

#### 组件：DragDropProvider、Renderer 与 useInstance

`@dnd-kit/react` 是薄适配层：`DragDropProvider` 创建或接收 Manager、同步配置、把事件回调接到 `monitor`，并包装 React 渲染完成；`useInstance` 让实体在布局阶段注册、卸载时注销；各 Hook 只负责实例创建、属性同步和 ref 转发。

读图：看一次受控回调如何触发 React 提交，以及提交完成如何反过来释放 Manager 的等待。

```mermaid
sequenceDiagram
  accTitle: React 提交如何成为动作完成边界
  participant P as Provider
  participant M as Manager
  participant R as Renderer
  participant H as Hook实例
  participant T as React树

  P->>M: 创建并注入渲染器
  T->>H: 渲染并绑定 ref
  H->>M: 注册实体
  M->>P: 派发事件
  P->>R: trackRendering 包装回调
  R->>T: startTransition 提交
  T-->>R: 布局效果完成
  R-->>M: rendering Promise 兑现
```

`Renderer` 组件本身不渲染 UI，它只维护一个 `rendering` Promise 和一个 `transitionCount`。`trackRendering(callback)` 在没有待处理 Promise 时创建一个，然后把 `callback()` 和 `setTransitionCount(count + 1)` 放进 `startTransition`；React 完成提交后，`useIsomorphicLayoutEffect` 触发，`resolver.current()` 兑现 Promise 并把 `rendering.current` 置空。这样，Manager 等待的不是“回调返回”，而是“宿主框架已经提交这一轮更新”。

```mermaid
classDiagram
  accTitle: Provider 如何装配 Manager 与回调
  class N0["DragDropProvider"]
  class N1["useStableInstance"]
  class N2["Manager"]
  class N3["useInsertionEffect"]
  class N4["useEffect"]
  class N5["useLatest"]
  class N6["trackRendering"]
  class N7["useInstance"]
  N0 ..> N1 : 首次渲染创建
  N1 ..> N2 : 创建 Manager
  N0 ..> N3 : 注册卸载 cleanup
  N3 ..> N2 : 卸载时销毁
  N0 ..> N4 : useEffect 赋值
  N4 ..> N2 : 赋给 manager.renderer
  N0 ..> N5 : 保持最新引用
  N0 ..> N6 : 包裹四类回调
  N0 ..> N7 : 绑定实体生命周期
  N7 ..> N2 : instance.register
```

`DragDropProvider` 用 `useStableInstance` 在首次渲染创建 Manager，并通过 `useInsertionEffect` 的 cleanup 在卸载时销毁它；`rendererRef` 在 `useEffect` 中赋给 `manager.renderer`。事件回调通过 `useLatest` 保持最新引用，并在 `beforeDragStart`、`dragover`、`dragmove`、`dragend` 上用 `trackRendering` 包住，因此这些回调里触发的 `setState` 会被纳入 `rendering` 等待。`collision` 和 `dragstart` 直接调用回调，不包 `trackRendering`，因为它们通常只观察，不要求等待提交。`useInstance` 则在 `useIsomorphicLayoutEffect` 中运行 `instance.register`，把实体的生命周期绑定到当前 Manager。

源码证据：`packages/react/src/core/context/renderer.ts` 的 `trackRendering` 与提交收尾（节选，注释为讲解补充）。

```ts
trackRendering(callback) {
  if (!rendering.current) {
    rendering.current = new Promise<void>((resolve) => {
      resolver.current = resolve;
    });
  }

  startTransition(() => {
    callback();
    setTransitionCount((count) => count + 1); // 触发一次提交，供 layout effect 收尾
  });
}

// ...
useIsomorphicLayoutEffect(() => {
  resolver.current?.();
  rendering.current = null; // 布局效果已提交，才允许动作完成
}, [children, transitionCount]);
```

`ref` 回调在元素变为 `null`、旧元素仍连接且拖拽未空闲时拒绝清空 `element`，用于桥接重挂载或跨列移动的短暂卸载；否则 Feedback 和测量会失去目标。

`useDeepSignal` 用 Proxy 记录组件实际读过的属性，只在这些属性变化时重渲染；`isDragSource` 从 true 变 false 时同步刷新，保证 drop 动画结束后 UI 及时更新。

| 用法 | 触发与入口 | 输入 → 输出 | 状态归属与失败边界 |
| --- | --- | --- | --- |
| 创建上下文 | `<DragDropProvider plugins sensors modifiers>` | 配置与 children → Manager、Renderer、Context | Manager 由 Provider 持有；卸载时销毁 |
| 创建拖拽源 | `useDraggable({id, element, handle})` | 输入 props → `ref`、`handleRef`、状态访问器 | 实例通过 `useInstance` 布局注册；ref 回调保护活动拖拽中的元素 |
| 创建放置目标 | `useDroppable({id, element, accept})` | 输入 props → `ref`、isDropTarget | 同实体，注销时清理 effects |
| 创建排序条目 | `useSortable({id, index, group})` | 输入 props → `ref`、`sourceRef`、`targetRef` | 排序属性与 Sortable 实例同步；初始值在拖动开始时快照 |
| 订阅事件 | `<DragDropProvider onDragEnd={...}>` | 事件对象与 Manager → 宿主回调 | 回调返回的 Promise 会被动作完成链等待；`collision`/`dragstart` 不包装渲染等待 |

**设计与实践（组件：DragDropProvider、Renderer 与 useInstance）**

| 设计要点 | 内容 |
| --- | --- |
| 核心设计 | 把框架提交时机封装成 `Renderer.rendering`，把实例生命周期封装成 `useInstance`，核心只依赖这两个窄接口。 |
| 必须保持的不变量 | 每轮 `trackRendering` 必须恰好兑现一次；Manager 在 Provider 卸载后不能再被使用；活动拖拽中不能把仍连接的源元素置空。 |
| 防止的故障 | 回调已返回但 React 尚未提交就提交落点、旧 Promise 永不兑现、重挂载时实体丢失、drop 动画结束后 UI 不刷新。 |
| 可迁移实践 | 条件：核心逻辑需要在框架提交后才能读取布局；代价：Promise 与 transition 计数增加复杂度；更简单替代：在 `requestAnimationFrame` 后固定等待一帧；最小契约：每次等待都有唯一 resolver，提交后清理 Promise，Hook 注册可逆；边界测试：在 `onDragOver` 中 `setState` 改变目标尺寸并等待渲染，预期碰撞读取的是新尺寸而不是旧矩形。 |
| 边界测试（预期） | 本次检索未定位到单独的 React 渲染边界测试文件；`packages/dom/tests/animation-measurement.test.ts` 与 `packages/dom/tests/collision-geometry.test.ts` 验证测量侧，`packages/dom/src/sortable/plugins/__tests__/sorting-lifecycle.test.ts` 用可控 `renderer.rendering` 验证等待与失败释放。 |

**设计与实践（子系统：排序扩展与框架适配）**

| 分工 | 共同保证 | 取舍理念 | 可迁移实践 |
| --- | --- | --- | --- |
| Sortable 组合实体；Optimistic 插件负责视觉重排与回滚；move 做纯数据变换；Provider/Renderer 把框架提交变成可等待边界。 | 拖动期间即时反馈、受控更新优先、取消可回滚、异步提交不抢跑；排序结果最终由应用状态确认。 | 不把业务状态放进库，也不要求应用放弃自己的状态机；代价是插件必须检测应用是否接管，适配器必须精确表达提交完成。 | 适用条件：视觉反馈与持久状态分离、框架渲染异步；代价：初始快照、渲染等待和退出检测；更简单替代：不做乐观更新，完全受控；最小契约：接管前等待、写前检测外部变更、取消回滚带 owner；边界测试：拖动到新列后取消，预期 DOM 回到原列且应用数组未变。 |

### 子系统：状态与几何基础

最底层只有两件事：保存随时间变化的值，以及描述位置和形状。`@dnd-kit/state` 基于 `@preact/signals-core` 提供信号、历史、快照与 WeakStore；`@dnd-kit/geometry` 用 `Point`、`Position`、`Rectangle` 描述几何。

#### 组件：ValueHistory、Position、Rectangle 与 WeakStore

`ValueHistory` 保存 `initial/previous/current`，首次写入固定 `initial`；`Position` 额外提供 `delta`、`direction`、`velocity`。`Rectangle` 实现 `Shape`，`WeakStore` 用嵌套 `WeakMap` 保存排序初始值。

读图：看历史值、位置、形状和拥有者之间的类型关系。

```mermaid
classDiagram
  accTitle: 状态历史与几何基元
  class ValueHistory~T~ {
    +current T
    +initial T
    +previous T
    +reset()
  }
  class Position {
    +current Point
    +delta Point
    +velocity Point
  }
  class Shape {
    <<interface>>
    +containsPoint()
    +intersectionArea()
  }
  class Rectangle {
    +left
    +top
    +width
    +height
  }
  class Point {
    +x
    +y
  }
  class WeakStore {
    +get()
    +set()
    +clear()
  }
  class Sortable
  ValueHistory <|-- Position
  Position *-- Point
  Shape <|.. Rectangle
  Rectangle *-- Point
  Sortable ..> WeakStore : 使用
```

`ValueHistory.current` 的 setter 用 `batch` 同时更新 `initial`、`previous` 和 `current`；如果新值与当前值通过 `equals` 判定相等，就直接返回，不产生任何信号写入。`Position` 覆写 setter，在调用父类之前计算 `delta` 和 `velocity`，因此读取 `position.delta` 的消费方看到的是相对本次拖拽起点的位移，而不是上一次 pointermove 的增量；`position.previous` 和 `position.direction` 则用来判断手势方向。`Rectangle.translate` 返回新矩形并保留 `scale`，这让 `ValueHistory<Shape>` 可以安全地保存历史形状而不必担心原地修改。

`ValueHistory.current` 用 `batch` 同时更新三个值；新值与当前值通过 `equals` 相等时直接返回，不产生信号写入。`Position` 在父类 setter 之前计算 `delta` 与 `velocity`，所以 `delta` 是相对拖拽起点的位移，不是帧间增量。

`Rectangle.translate` 返回新矩形并保留 `scale`，因此 `ValueHistory<Shape>` 保存历史形状时不必担心原地修改。

`snapshot()` 在 `untracked` 中复制可枚举属性；`shape` 读取返回 `{current, initial, previous}`，监听器拿到快照而非活 signal。`WeakStore` 不参与响应式依赖、不可迭代，适合保存随 Manager 消失的临时数据，例如排序初始值。

源码证据：`packages/state/src/history.ts` 的 `ValueHistory.current` setter（节选，注释为讲解补充）。

```ts
set current(value: T) {
  const current = this.#current.peek();

  if (value && current && this.equals(current, value)) {
    return;
  }

  batch(() => {
    if (!this.#initial.value) {
      this.#initial.value = value; // 第一次写入固定 initial
    }

    this.#previous.value = current; // previous 跟随上一次 current
    this.#current.value = value;
  });
}
```

| 用法 | 触发与入口 | 输入 → 输出 | 状态归属与失败边界 |
| --- | --- | --- | --- |
| 形状历史 | `dragOperation.shape` | 新 `Shape` → `current/initial/previous` | 首次写入固定 `initial`；`reset` 清空三者 |
| 位置与速度 | `dragOperation.position.current = {x, y}` | 坐标 → `delta`、`direction`、`velocity` | `velocity` 依据 `Date.now()` 估算，不是物理精确值 |
| 几何判断 | `Rectangle.containsPoint` / `intersectionArea` | 点或矩形 → 布尔或面积 | 只处理轴对齐矩形；自定义 `Shape` 可实现自己的交叠算法 |
| 临时排序状态 | `WeakStore.get(manager, id)` | Manager 与 id → 初始 `{initialIndex, initialGroup}` | 不持久化；Manager 不可达时随 GC 释放 |

**设计与实践（组件：ValueHistory、Position、Rectangle 与 WeakStore）**

| 设计要点 | 内容 |
| --- | --- |
| 核心设计 | 用 signal 承载单个值，用 `ValueHistory` 承载“初始/当前/上一次”语义；几何对象保持轻量、可比较、可复制。 |
| 必须保持的不变量 | 一次写入要么完整更新历史三元组，要么什么也不写；快照不建立响应式依赖；临时状态随 Manager 生命周期释放。类型系统只保证 `Rectangle` 实现 `Shape`，`equals`/`intersectionArea` 的语义由实现负责。 |
| 防止的故障 | 读取 `delta` 时误以为它是帧间增量、历史形状被原地修改、跨 Manager 共享排序初始值、快照持有活引用导致监听器看到后续变化。 |
| 可迁移实践 | 条件：需要区分“初始值/当前值/上次值”且消费方会订阅变化；代价：每个值多两个信号和一次比较；更简单替代：只保存当前值并让调用方自己记初始值；最小契约：批量写、相等短路、显式 reset、快照 untracked；边界测试：连续两次写入相同值，预期 `previous` 不更新且不触发订阅。 |
| 边界测试（预期） | `packages/state/tests/history.test.ts` 覆盖 initial/previous/current 语义；`packages/geometry/tests/position.test.ts` 覆盖 delta、方向与速度；`packages/geometry/tests/rectangle.test.ts` 覆盖包含与交叠。 |

**设计与实践（子系统：状态与几何基础）**

| 分工 | 共同保证 | 取舍理念 | 可迁移实践 |
| --- | --- | --- | --- |
| State 提供信号、历史、快照和 WeakStore；Geometry 提供点、位置、形状和距离。 | 上层只读快照、写状态走批量更新、几何比较无副作用、临时数据随 Manager 释放。 | 用少量通用原语支撑多层响应式逻辑，而不是为每种状态造专用容器；代价是读取时机和依赖追踪需要开发者自觉。 | 适用条件：多个模块共享可变状态且需要派生值；代价：调试依赖图和批处理边界更复杂；更简单替代：不可变对象 + 手动 diff；最小契约：写操作可批处理、派生值惰性计算、快照隔离；边界测试：在同一个 `batch` 中更新位置和形状，预期碰撞只观察一次最终状态。 |

## 核心运行链路

下面沿用卡片 `A` 从 `Todo` 拖到 `Doing` 的例子，把启动、移动、落下和失败恢复串起来。读时序图时重点看三件事：调用是同步返回还是异步交接；谁在等待渲染；状态提交点在哪里。

### 启动：按下到进入拖动

读图：`start` 在同步阶段返回控制器，但 `dragstart` 要等渲染提交之后才派发；阻止启动会在返回前回收会话。

```mermaid
sequenceDiagram
  accTitle: 卡片 A 从按下到开始拖动
  box 浏览器页面
    participant S as 指针传感器
    participant A as 动作与会话
    participant M as 管理器
    participant R as React渲染器
  end
  participant H as 宿主回调

  S->>A: start 坐标与来源
  A->>M: 校验空闲并写入待初始化
  A->>M: 派发 beforedragstart
  M->>H: 可阻止启动
  alt 启动被阻止
    H-->>A: preventDefault
    A->>A: reset 并中止
    A-->>S: 返回已中止控制器
  else 允许启动
    A-->>S: 返回控制器
    A->>R: 等待渲染完成
    R-->>A: 渲染已提交
    A->>M: 进入 dragging
    M->>H: 通知拖动开始
  end
```

启动链路的第一个提交点是 `InitializationPending`：`sourceIdentifier`、`activatorEvent`、`position` 和 `canceled` 在这里被批量写入。随后 `beforedragstart` 同步派发，它可以阻止启动、调用 `stop`、中止 controller，甚至销毁 Manager；`session.start` 在派发后再次检查 `isCurrent()`，所以这些重入操作不会留下一个已取消但仍在等待渲染的会话。第二个提交点是 `Dragging`：它只发生在 `manager.renderer.rendering` 兑现之后，React 的 `Renderer` 会在布局效果里兑现这个 Promise，非 React 环境可以用默认的已兑现 renderer。

```mermaid
sequenceDiagram
  accTitle: 启动控制器如何移交并避免误取消
  participant N0 as "actions.start"
  participant N1 as "AbortController"
  participant N2 as "PointerSensor"
  participant N3 as "session"
  participant N4 as "manager"
  N0 ->> N1 : 创建并返回
  N1 ->> N2 : dragstart 前移交句柄
  N2 ->> N1 : 检查中止并绑定
  N1 ->> N3 : 中止时触发 stop(true)
  N1 ->> N2 : 已中止则直接清理
  N2 ->> N4 : 读取当前 controller
  N4 ->> N2 : 返回当前 controller
  N2 ->> N3 : 一致时调用 stop
```

`actions.start` 返回的 `AbortController` 在 `dragstart` 之前就已经交给传感器，因此传感器可以把它作为本次拖拽的唯一句柄：启动被阻止时 controller 已中止，传感器直接清理；启动成功但之后被取消时，abort listener 触发 `session.stop(true)`。`PointerSensor.handleStart` 还会在拿到 controller 后检查它是否已中止，并把 `#drag` 指向它；后续的 `handleCancel` 只有在 `#drag === manager.dragOperation.controller` 时才会调用 `stop`，避免旧控制器误取消新会话。

### 移动：一次 pointermove 如何变成落点

读图：动作写入 position 后，碰撞观察器在微任务里合并计算；通知器拿到结果后，通过 `setDropTarget` 派发 `dragover`，并等待宿主渲染。

```mermaid
sequenceDiagram
  accTitle: 移动如何触发碰撞与落点切换
  participant S as 指针传感器
  participant A as 动作
  participant O as 碰撞观测器
  participant N as 碰撞通知器
  participant M as 管理器
  participant R as React渲染器

  S->>A: move 绝对坐标
  A->>M: 派发 dragmove
  M-->>A: 监听器可返回 Promise
  A->>A: 微任务写 position
  A-->>O: 位置变更信号
  O->>O: 合并计算并排序
  O-->>N: 新 collisions
  N->>A: setDropTarget 首选
  A->>M: 派发 dragover
  A->>R: 等待渲染完成
  R-->>A: 渲染完成
```

`PointerSensor` 的移动监听器只把最新坐标存到 `latest`，由 `scheduler` 在下一帧合并成一次 `actions.move({to})`。`DragActions.move` 先派发可阻止的 `dragmove`，再把实际的 `position.current` 写入推迟到微任务：所有监听器都有机会先执行、修改布局或调用 `preventDefault`。如果监听器阻止了默认行为，默认写入被跳过；如果监听器自己调用了 `actions.move`，写入队列会按顺序处理，后发的绝对移动不会被先发的相对移动覆盖。

```mermaid
flowchart TD
  accTitle: 绝对与相对移动如何调度
  N0["move"]
  N1["绝对移动"]
  N2["lastApplied"]
  N3["碰撞通知"]
  N4["相对移动"]
  N5["inputs 队列"]
  N6["监听器与渲染"]
  N0 -->|"绝对坐标"| N1
  N0 -->|"相对坐标"| N4
  N1 -->|"立即写入并标记"| N2
  N2 -->|"允许碰撞通知继续"| N3
  N4 -->|"进入 inputs 队列"| N5
  N5 -->|"前一条完成后调度"| N6
  N6 -->|"渲染完成后取下一条"| N5
  N6 -->|"sequence 未过期才写回"| N2
```

绝对移动和相对移动的完成语义不同。绝对坐标的 `move` 标记 `lastApplied`，位置一旦写入就允许碰撞通知继续，不必等监听器返回的 Promise 全部结束；相对移动则进入 `inputs` 队列，前一条的监听器和渲染完成后，才调度下一条。这样鼠标指针的高频绝对移动不会被慢监听器阻塞，而键盘方向键或连续命令仍保持串行顺序。代码里的 `sequence < actions.lastApplied` 检查防止一个已被更新的绝对移动越过的旧相对命令再写回位置。

源码证据：`packages/abstract/src/core/manager/actions.ts` 的 `DragActions.move` 中的写回逻辑（节选，注释为讲解补充）。

```ts
const apply = () => {
  try {
    // 已经被阻止、取消、换了来源或被更新的命令越过时，旧写回必须放弃
    if (failure || event.defaultPrevented || controller.signal.aborted ||
        dragOperation.controller !== controller ||
        dragOperation.sourceIdentifier !== sourceId ||
        sequence < actions.lastApplied) return;

    const coordinates = args.to ?? {
      x: dragOperation.position.current.x + (args.by?.x ?? 0),
      y: dragOperation.position.current.y + (args.by?.y ?? 0),
    };

    if (args.to) actions.lastApplied = sequence;
    dragOperation.position.current = coordinates;
  } finally {
    appliedInput();
    // 绝对输入在这里允许碰撞继续；相对输入要等监听器完成后再释放
  }
};
```

碰撞侧不在每个 `pointermove` 上同步扫描目标。`CollisionObserver` 订阅位置与 transform，位置变化时递增 `input` 并标脏；微任务里的 `forceUpdate` 把同批写入合并成一次 `computeCollisions`。

`CollisionNotifier` 等待 `pendingUpdates` 归零且没有待处理 id 变更，才派发 `collision`。首选目标变化时，`setDropTarget` 立刻写入 `targetIdentifier` 并派发 `dragover`，然后等待监听器 Promise 与宿主渲染，最后在 `finally` 里消费回执。

### 放下：排空、取消与挂起

读图：正常放下和取消都派发 `dragend`，区别在于是否等待待办排空；`suspend` 可以把落点推迟到宿主确认之后。

```mermaid
sequenceDiagram
  accTitle: 松手或取消后的排空与回滚
  participant S as 指针传感器
  participant A as 会话
  participant H as 宿主回调
  participant R as React渲染器
  participant O as 操作状态

  S->>A: stop canceled
  alt 取消
    A->>A: 跳过排空并中止
  else 正常放下
    A->>A: 进入排空
    A->>A: 等待待办与碰撞收敛
  end
  A->>H: 派发 dragend
  H-->>A: 可挂起或正常返回
  A->>R: 等待渲染
  R-->>A: 渲染完成
  A->>O: 进入 Dropped 后 reset
```

`PointerSensor.handlePointerUp` 在调用 `actions.stop` 前先 `handleMove` 一次，保证最后一次指针移动不会因为 frame 还没到而丢失。`stop` 在正常路径进入 `draining`：它把 `actions.onIdle` 设为 `drain`，等待 `actions.pending` 归零、碰撞计算深度归零、`Entity.pendingIdChanges` 清空；如果碰撞结果仍标记 dirty，再做一次 `forceUpdate`。如果这个过程里又有监听器启动了 placement 或修改了布局，`drain` 会重新检查并排队，直到稳定才 `finish(false)`。

```mermaid
flowchart TD
  accTitle: 取消路径如何进入 drop 或 reset
  N0["取消路径"]
  N1["finish(true)"]
  N2["dragend"]
  N3["event.suspend()"]
  N4["所有句柄 resume"]
  N5["任一 abort"]
  N6["reset"]
  N7["Dropped"]
  N0 -->|"跳过排空直接完成"| N1
  N1 -->|"中止 controller 并派发"| N2
  N2 -->|"可调用 suspend"| N3
  N3 -->|"全部 resume"| N4
  N3 -->|"任一 abort"| N5
  N4 -->|"进入 drop 渲染后设置"| N7
  N5 -->|"立即调用 reset"| N6
  N7 -->|"等 source.status idle"| N6
```

取消路径跳过排空，直接 `finish(true)`：先中止 controller，再设置 `canceled` 并派发 `dragend`。`dragend` 的监听器可以调用 `event.suspend()` 返回 `{resume, abort}`；所有句柄都 `resume` 才会进入 `drop`，任一 `abort` 会调用 `reset`。`drop` 在渲染完成后把状态设为 `Dropped`，如果拖拽源处于 `dropping`（例如 Feedback 的 drop 动画），还会等待 `source.status` 回到 `idle` 才 reset。因此 `dragend` 事件触发时并不等于所有视觉工作结束，应用如果要读取最终 DOM 布局，需要理解这段等待。

### 失败与恢复

读图：启动阶段的失败有三种来源，处理方式不同：宿主阻止会同步回收；`dragstart` 监听器抛错会取消；渲染拒绝会取消并释放会话。

```mermaid
sequenceDiagram
  accTitle: 启动阶段的失败与资源回收
  box 浏览器页面
    participant S as 指针传感器
    participant A as 会话
    participant H as 宿主回调
    participant R as 渲染器
  end

  S->>A: start
  A->>H: beforedragstart
  alt 宿主阻止
    H-->>A: preventDefault
    A->>A: reset 并中止
  else 拖动监听器抛错
    A->>H: dragstart
    H-->>A: throw
    A->>A: stop canceled
  else 渲染拒绝
    A->>R: 等待渲染
    R-->>A: reject
    A->>A: stop canceled
  end
```

`beforedragstart` 监听器如果抛错，`DragActions.start` 的 `try/catch` 会调用 `session.reset()` 并把错误继续抛出；此时还没有进入 `dragstart`，所以不会派发 `dragend`。`dragstart` 监听器抛错则不同：会话已经进入 `Dragging`，`DragSession.start` 的 Promise 回调用 `try/catch` 捕获后调用 `stop(true)`，于是会产生一次取消的 `dragend`，随后等待渲染并 reset。渲染 Promise 拒绝时，`start` 的 rejection 回调直接 `stop(true)`；这一分支在 `Initializing` 阶段，仍会按取消流程回收。

```mermaid
sequenceDiagram
  accTitle: 捕获失败如何触发取消
  participant N0 as "actions.start"
  participant N1 as "setPointerCapture"
  participant N2 as "handleStart"
  participant N3 as "handleCancel"
  participant N4 as "cleanup"
  participant N5 as "document 监听器"
  N0 ->> N2 : 返回 controller
  N2 ->> N1 : 调用 setPointerCapture
  N1 ->> N2 : 抛出异常
  N2 ->> N3 : 捕获后调用 handleCancel
  N3 ->> N4 : 当前 controller 时 stop
  N4 ->> N5 : 移除 document 监听器
```

`PointerSensor` 的捕获失败同样会走取消：`actions.start` 已经返回 controller 之后，`setPointerCapture` 可能因为浏览器策略或失效的 `pointerId` 抛出；`handleStart` 捕获异常后调用 `handleCancel`，后者只在 `#drag` 仍是当前 controller 时 `stop({canceled: true})`。监听器的 cleanup、`latest` 的清空和激活控制器的 abort 都在 `cleanup` 中完成，因此不会留下悬挂的 document 监听器。

### 生命周期状态与边界

读图：公开状态只有 `idle`、`initialization-pending`、`initializing`、`dragging`、`dropped`，而 `draining` 和 `ended` 是会话内部阶段，不对外暴露。

```mermaid
stateDiagram-v2
  accTitle: 拖拽会话的公开状态与内部排空
  state "空闲" as Idle
  state "初始化待定" as Pending
  state "初始化中" as Initializing
  state "拖动中" as Dragging
  state "排空中" as Draining
  state "结束待渲染" as Ended
  state "已放下" as Dropped
  [*] --> Idle
  Idle --> Pending: start
  Pending --> Idle: 阻止启动
  Pending --> Initializing: 允许启动
  Initializing --> Dragging: 渲染完成
  Initializing --> Draining: 停止或中止
  Dragging --> Draining: stop
  Draining --> Ended: 工作排空
  Ended --> Dropped: 渲染完成
  Draining --> Dropped: 取消跳过排空
  Dropped --> Idle: 重置
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 `idle` | 初始、reset 完成 | 无活动 controller；可以开始新拖拽 | `start`、注册/注销实体 |
| 初始化待定 `initialization-pending` | `start` 写入，`beforedragstart` 之前 | 已有会话与 controller；`dragstart` 尚未派发；`start` 即将同步返回 | 阻止启动、`stop`、`abort`；不能再 start 第二个 |
| 初始化中 `initializing` | 宿主未阻止，等待 renderer | 公开状态为 initializing；可被取消；传感器可记录移动但不会驱动位置 | `stop`、`abort`、销毁 Manager |
| 拖动中 `dragging` | renderer 兑现，`dragstart` 派发 | 接受 `move` 与 `stop`；碰撞观察器活跃；指针捕获生效 | `move`、`setDropTarget`、`stop`、`abort` |
| 排空中 `draining` | 正常 `stop` | 内部阶段；公开状态仍是 dragging；不再接受新输入；等待待办/碰撞/id 变更排空 | 只能等待；外部 abort 可转为取消 |
| 结束待渲染 `ended` | 排空完成或取消，`dragend` 已派发 | 内部阶段；公开状态仍是 dragging；controller 已中止；可被 `suspend` 挂起 | `resume`/`abort` 挂起句柄；渲染 |
| 已放下 `dropped` | `drop` 等待渲染完成 | 公开状态 dropped；若源正在 drop 动画则继续等待其回到 idle | 等待动画完成，随后 reset 回 idle |

读图：`draining` 和 `ended` 都藏在公开 `dragging` 后面，直到渲染完成才切换到 `dropped`。

```mermaid
flowchart LR
  accTitle: 公开状态与内部阶段的错位
  A[公开 dragging]:::core --> B[内部 draining]:::warn
  B --> C[内部 ended]:::warn
  C --> D[公开 dropped]:::ok
```

`stop` 之后，`dragOperation.status` 仍然是 `dragging`，但 `session.acceptsInput` 已变为 false，`actions.move` 会直接返回；直到 `drop` 才把公开状态改成 `dropped`。外部只看公开状态会以为还能移动；看 `controller.signal.aborted` 或内部 phase，才能知道输入已关闭。取消同样经过 `dragend` 和 `dropped`，只是跳过工作排空：不是立即回 idle，而是不再接受输入、仍等待收尾渲染。

## 关键机制与设计取舍

前面的组件拆解已经展示了职责划分，这一章只盯住四个最容易在自研实现里踩坑的机制。每个机制都按“问题—图—不变量—实现—取舍”展开，代码只保留决定行为的部分。

### 机制：动作完成与渲染屏障

问题：监听器可能返回 Promise，React 可能异步提交，旧的 Promise 又可能在新的拖拽开始后才完成；什么时候才能说“这次动作已经完成”？读图：事件派发后，完成门槛要同时等待监听器和渲染，并在释放前确认会话仍是当前会话。

```mermaid
flowchart TD
  accTitle: 动作完成如何等待监听器与渲染
  A([派发事件]):::entry --> B{监听器阻止}:::core
  B -->|是| C[跳过默认写入]:::warn
  B -->|否| D[写状态并收集]:::core
  C --> E[等待监听器与渲染]:::async
  D --> E
  E --> F{会话仍当前}:::warn
  F -->|否| G[释放旧工作]:::danger
  F -->|是| H([释放完成门槛]):::ok
```

完成链有两层。第一层是 `dispatchWithCompletion`：它在派发事件期间临时把订阅者返回的 Promise 收集到 `dispatches` 表里，派发结束后返回这个数组；`Monitor.dispatch` 还会在每次调用监听器后检查 Manager 是否被销毁、controller 是否被替换，避免继续调用已经失效的监听器。第二层是 `finishAction`：它把收集到的 Promise 和渲染器 Promise 一起 `Promise.allSettled`，即使其中某个失败，也会等全部 settle 后再抛出第一个错误；最后再 `await render()` 一次，覆盖“监听器里又触发了一次渲染”的情况。

```mermaid
flowchart TD
  accTitle: 数组代际如何隔离旧完成
  N0["ActionState"]
  N1["pending"]
  N2["pendingUpdates"]
  N3["begin()"]
  N4["complete"]
  N5["inputs 数组"]
  N6["碰撞通知器"]
  N7["applied()"]
  N0 -->|"维护计数"| N1
  N3 -->|"返回完成回调"| N4
  N0 -->|"reset 替换新数组"| N5
  N4 -->|"比较数组引用"| N5
  N4 -->|"当前引用才递减"| N1
  N7 -->|"位置写入后递减"| N2
  N2 -->|"供其选目标"| N6
  N4 -->|"完成时再调用"| N7
```

`ActionState` 用 `pending` 计数和 `pendingUpdates` signal 表示还有多少动作未完成。`begin()` 返回的 `complete` 只有在 `this.inputs === inputs` 时才减少 `pending`；`inputs` 数组在每次 `reset` 时会被替换成一个新数组，因此这个数组同时充当 generation token。旧会话晚到的 `complete` 拿着旧数组引用，无法减少新会话的计数。`pendingUpdates` 则单独给碰撞通知器用：`applied()` 在位置写入后递减它，让通知器可以在绝对移动的监听器还没结束时就开始选目标；`complete()` 会在整个动作完成时再调用一次 `applied()`，如果已经递减过就不会重复。

TLA+ 的 `DragLifecycle.tla` 与 `DropCompletion.tla` 把这些边界写成不变量：`EndOnce`、`DrainBeforeEnd`、`CountOwnedJobs` 分别约束 `dragend` 次数、放下前排空与 owner 任务计数，可作为自研实现的测试模板。

源码证据：`packages/abstract/src/core/manager/completion.ts` 的 `ActionState.begin`（节选，注释为讲解补充）。

```ts
begin() {
  const {inputs, pendingUpdates} = this;
  this.pending++;
  pendingUpdates.value = pendingUpdates.peek() + 1;
  let updating = true;
  let done = false;

  const applied = () => {
    if (updating && this.inputs === inputs) {
      updating = false;
      pendingUpdates.value = pendingUpdates.peek() - 1;
    }
  };

  return {
    applied,
    complete: () => {
      applied();
      if (done || this.inputs !== inputs) return; // 旧会话的完成不能释放新会话
      done = true;
      this.pending--;
      if (!this.pending && this.onIdle) queueMicrotask(this.onIdle);
    },
  };
}
```

| 约束 | 当前选择 | 代价 | 防住的竞态 |
| --- | --- | --- | --- |
| React 提交异步、监听器可异步 | 把监听器 Promise 与渲染完成一起纳入动作完成 | 动作完成更晚；调用方不能假设事件返回即落盘 | 落点早于最终布局、监听器返回 Promise 被忽略 |
| 旧会话可能晚完成 | 输入数组引用兼作 generation token | 需要理解引用语义；reset 必须替换数组 | 旧完成释放新会话待办、旧渲染启动旧会话 |
| 取消要立即生效 | 取消跳过 drain，但保留 `dragend` 与渲染等待 | 取消路径与正常路径不同，需要单独测试 | 取消后仍提交目标、取消后资源泄漏 |
| 多个异步监听器可能失败 | `allSettled` 后按注册顺序抛出第一个错误 | 失败不会中断其他监听器；错误聚合逻辑更复杂 | 一个监听器失败导致其他工作未完成、错误被吞 |

### 机制：输入代际与放置回执

问题：`collision` 之后要派发 `dragover`，`dragover` 可能让 React 或乐观排序改变布局；等渲染回来时，最初的“首选目标”可能已经不再正确。如果每次渲染回来都重新选目标，就会在 A/B 两个目标之间来回跳。读图：回执记录“哪次输入、哪个布局、哪个目标”，只有当前输入的回执能被消费。

```mermaid
flowchart TD
  accTitle: 放置回执如何避免重复改目标
  A([输入变化]):::entry --> B[合并重算并排序]:::core
  B --> C[首个碰撞目标]:::core
  C --> D{已接受该输入}:::warn
  D -->|是| E([保持当前目标]):::ok
  D -->|否| F[记录输入代际与目标]:::core
  F --> G[提交目标并渲染]:::async
  G --> H[渲染后消费回执]:::warn
```

`CollisionState` 里最容易被忽略的是四个版本字段：`generation` 在 `reset` 时递增，`input` 在位置或 transform 变化时递增，`serial` 在每次 `setDropTarget` 开始时递增，`applied` 保存 `{input, source, target, acknowledgment}`。`CollisionNotifier` 只在 `targetIdentifier` 与首选目标不同、且没有已接受回执时才调用 `setDropTarget`；如果首选目标就是当前目标，它只更新 `applied`，不重新派发事件。

```mermaid
flowchart TD
  accTitle: 旧回执如何被消费
  N0["setDropTarget"]
  N1["receipt"]
  N2["consumesCollision"]
  N3["acknowledgment"]
  N4["finally 校验"]
  N5["渲染后 collisions 首项"]
  N6["receipt.target"]
  N7["targetIdentifier"]
  N0 -->|"读取上一次回执"| N1
  N1 -->|"目标匹配且未确认"| N2
  N0 -->|"目标为源且上次非它"| N3
  N1 -->|"finally 校验状态与输入"| N4
  N4 -->|"校验通过且无新输入"| N5
  N5 -->|"写回 receipt.target"| N6
  N4 -->|"记录当前目标标识"| N7
  N7 -->|"记为 acknowledgment"| N3
```

`setDropTarget` 开始时会检查上一次回执是否正被这次 placement 消费：`consumesCollision = receipt?.target === id && receipt?.acknowledgment == null`。如果目标是源自身，而且上一次 `applied.source` 也是这个 id、`applied.target` 不是它，就把 `applied.acknowledgment` 设为 id。这正是乐观排序 `setDropTarget(source.id)` 的路径：它用“目标设为源”告诉通知器“这次重排已经由我确认”，避免 `dragover` 之后再次把目标判成别的条目。`finally` 里只有在 `state.applied === receipt`、`state.input === receipt.input`、`sourceIdentifier` 未变时，才把渲染后的 `collisions[0]` 写回 `receipt.target`，并把当前 `targetIdentifier` 记成 `acknowledgment`；如果期间来了新的输入，这个旧回执不会被消费。

源码证据：`packages/abstract/src/core/manager/actions.ts` 的 `DragActions.setDropTarget` 收尾段（节选，注释为讲解补充）。

```ts
try {
  dragOperation.targetIdentifier = id;
  const event = defaultPreventable({operation: dragOperation.snapshot()});
  const work = dragOperation.status.dragging && !controller?.signal.aborted
    ? dispatchWithCompletion(event, () => this.manager.monitor.dispatch('dragover', event))
    : undefined;
  const completion = finishAction(work, () => this.#render(controller, sourceIdentifier));

  return completion.then(() => event.defaultPrevented).finally(() => {
    try {
      // 只有当前回执仍属于这次输入和这个来源，才能消费它的布局结果
      if (consumesCollision && receipt && state.applied === receipt &&
          state.input === receipt.input &&
          dragOperation.sourceIdentifier === receipt.source) {
        if (state.dirty) collisionObserver.forceUpdate();
        receipt.target = collisionObserver.collisions[0]?.id ?? null;
        receipt.acknowledgment = dragOperation.targetIdentifier ?? undefined;
      }
    } finally {
      release(); // 无论成功失败都要释放完成门槛，否则 drop 永远等不到 idle
    }
  });
} catch (error) {
  // 这里省略了 release 的 catch 路径
  throw error;
}
```

`setDropTarget` 返回 `Promise<boolean>`，把 `dragover` 是否被阻止告诉调用方；最终实际命中留在 `receipt.target`，供下一次通知比较。

通知器的 `generation/serial/input` 检查拒绝过期通知，`setDropTarget` 的回执检查拒绝过期布局；缺少任一层，回调里移动一下 DOM 就可能让目标在源与真实目标间抖动。

| 约束 | 当前选择 | 代价 | 防住的竞态 |
| --- | --- | --- | --- |
| 目标检测可以按目标定制 | 每个 droppable 自带 `collisionDetector` 与 `collisionPriority` | 目标之间排序语义需要统一约定 | 全局算法无法表达嵌套/特殊区域 |
| 布局在异步渲染中会变 | 回执记录 input/source/target/ack | 状态字段和不变式复杂 | 渲染后再次改目标导致抖动 |
| 排序插件需要确认自身重排 | 允许 `target = source` 作为 acknowledgment | 调用方必须理解“源也是合法目标”的语义 | 乐观排序与碰撞通知互相触发 |
| 检测器可能取消/抛错 | `state.evaluate` 捕获并转为取消，通知器检查 abort | 错误路径比正常路径更难追踪 | 失败后仍提交旧目标 |

### 机制：乐观排序的受控让渡与回滚

问题：拖动时如果每次都等 React 更新，排序会明显延迟；如果直接改 DOM 又不管应用状态，受控列表会被覆盖。读图：每次接管前先等待渲染，再检查应用有没有改过索引；取消时只回滚仍属于原 controller 的那一次。

```mermaid
flowchart TD
  accTitle: 乐观排序何时让位给受控渲染
  A([dragover 到达]):::entry --> B{源与目标可排序}:::core
  B -->|否| X[不接管]:::warn
  B -->|是| C[等待宿主渲染]:::async
  C --> D{索引或组已变化}:::warn
  D -->|是| X
  D -->|否| E[移动 DOM 并写索引]:::core
  E --> F[把落点设回源]:::core
  F --> G([等待渲染后完成]):::async
```

`createDragTasks` 把插件工作包成一个 task：它记录当前的 controller 和 source id，`current` 会检查这些值没有变化、会话仍在拖动且未取消；`waitFor` 用 `Promise.race` 等待目标 Promise 或 abort 取消。任务不是同步执行，而是在事件派发完成后的微任务里运行，这样后面的监听器仍可以先调用 `preventDefault` 或启动受控更新。等待 `renderer.rendering` 之后，插件重新收集 sortable 实例，并用 `hasChanged` 比较“任务开始时记录的 index/group”和“现在的 index/group、实体集合”。只要应用改过任意一项，插件就退出；它不会尝试合并或猜测应用想要什么。

```mermaid
flowchart TD
  accTitle: 乐观排序如何让渡与回滚
  N0["应用未接管"]
  N1["move 与重排 DOM"]
  N2["setDropTarget"]
  N3["dragend.canceled"]
  N4["controller 与回滚校验"]
  N5["应用已改顺序"]
  N6["放弃回滚"]
  N7["恢复初始顺序"]
  N0 -->|"未接管时 await move"| N1
  N1 -->|"重排并写入 index/group"| N2
  N2 -->|"取消路径"| N3
  N3 -->|"再次检查并等渲染"| N4
  N4 -->|"渲染后检查"| N5
  N5 -->|"已改 index/group"| N6
  N5 -->|"未改 index/group"| N7
```

只有确定应用没有接管时，插件才 `await move(state, event)`、`reorder` DOM 并批量写入 index/group，然后 `setDropTarget(source.id)`。这里的 `move` 是纯函数，返回新数组或新记录，不修改原对象；它不依赖 DOM 包，因此和被排序的数据结构解耦。取消回滚使用 `dragend.canceled`，并再次检查 controller、source id 和当前取消状态；它也要等待渲染，再检查一次应用有没有改过 index/group，确认没有才恢复 DOM 和所有 sortable 的 `initialIndex`/`initialGroup`。如果应用在取消前已经通过受控状态提交了新顺序，插件会放弃回滚，因为此时“取消”不能代表应用没有做别的更新。

::success[取消后 DOM 与排序索引回到拖动前，业务数组保持不变]

源码证据：`packages/dom/src/sortable/plugins/OptimisticSortingPlugin.helpers.ts` 的 `hasChanged` 与 `OptimisticSortingPlugin.ts` 的取消守卫（节选，注释为讲解补充）。

```ts
// packages/dom/src/sortable/plugins/OptimisticSortingPlugin.helpers.ts
export function hasChanged(
  snapshotIndices: SortableIndices,
  instances: SortableInstances,
  newInstances: SortableInstances
): boolean {
  for (const [group, sortables] of instances) {
    for (const sortable of sortables) {
      const index = snapshotIndices.get(sortable.id);
      if (sortable.index !== index ||
          sortable.group !== group ||
          !newInstances.get(group)?.has(sortable)) {
        return true; // 应用改了索引、组，或实体集合已变化
      }
    }
  }
  return false;
}

// packages/dom/src/sortable/plugins/OptimisticSortingPlugin.ts
const current = () =>
  !destroyed &&
  dragOperation.controller === controller &&
  dragOperation.source?.id === source.id &&
  dragOperation.canceled;
```

`hasChanged` 比较快照 index 与实体自身的 index/group，不比较 set 中的位置，因此非连续 index 不会误判；只要应用改了任一 sortable 的 index，即使数值恰好等于旧位置也算接管。

`current` 同时检查 `dragOperation.canceled`，取消后新开始的拖动不会触发旧任务回滚；测试专门覆盖了“旧 controller 的回滚不适用于新 controller”。

| 约束 | 当前选择 | 代价 | 防住的竞态 |
| --- | --- | --- | --- |
| 拖动反馈要即时 | 插件直接移动 DOM 并写 index/group | 需要自己回滚；DOM 与 React 树可能短暂不一致 | 每次 dragover 都重渲染导致卡顿 |
| 应用拥有最终数据 | 先等渲染，再检测应用是否改过状态 | 多一次等待；接管判断依赖 index/group 约定 | 插件覆盖受控更新 |
| 取消可能晚于下一次拖动 | 回滚前校验 controller、source id、canceled | controller 身份检查必须贯穿所有异步回调 | 旧取消回滚新拖动 |
| 数据结构多样 | `move` 用鸭子类型读取 sortable 属性，不依赖 dom 包 | 计算 id/非数组结构需要调用方理解回退规则 | 循环依赖、只支持固定数据结构 |

### 机制：指针激活、捕获与失联恢复

问题：触摸需要延迟，鼠标在 handle 上应该立即响应，文本输入要避免抢焦点；激活后还要处理多指针、捕获失败、`pointerup` 早于 frame 等情况。读图：状态机的关键不是“按下了”，而是“哪一个指针拥有这次激活”。

```mermaid
stateDiagram-v2
  accTitle: 指针从按下到取消的边界
  state "待激活" as Pending
  state "初始化中" as Initializing
  state "拖动中" as Dragging
  state "已取消" as Canceled
  state "已结束" as Ended
  [*] --> Pending
  Pending --> Pending: 未达阈值
  Pending --> Initializing: 约束满足
  Pending --> Canceled: 提前释放
  Pending --> Canceled: 启动被阻止
  Initializing --> Dragging: 渲染完成
  Initializing --> Canceled: 失败或中止
  Dragging --> Ended: 抬起
  Dragging --> Canceled: Esc或取消
  Canceled --> [*]
  Ended --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待激活 | `pointerdown` 已通过过滤，约束未满足 | 记录起始坐标与 pointerId；约束满足后进入 `actions.start`，`beforedragstart` 可同步阻止 | 继续接收同一指针的 move/up；abort |
| 初始化中 | `beforedragstart` 允许，等待渲染 | `actions.start` 返回后尝试 `setPointerCapture`；渲染拒绝、捕获失败或 abort 都会取消 | 等待渲染；捕获；取消 |
| 拖动中 | 渲染完成且捕获成功 | 接受 move；只跟踪原 pointerId；监听 document/body | move、pointerup、Escape、捕获取消 |
| 已取消 | 提前释放、启动被阻止、捕获失败、Escape/pointercancel | controller 中止；cleanup 移除监听器；捕获由浏览器释放；若已进入会话则派发 canceled `dragend` | 不再接受输入；回到空闲后重新开始 |
| 已结束 | `pointerup` 被当前 controller 接受 | 先 flush 最后一次移动，再 cleanup 并 `stop` | 等待排空/drop；不可再 move |

| 边界 | 实现方式 | 防御目的 |
| --- | --- | --- |
| 重复激活 | 过滤 `disabled`、非主指针、非左键、非空闲、已捕获事件 | 避免一个手势启动两个会话 |
| 约束组合 | `ActivationController` 任一满足即激活，任一 abort 即取消 | 延迟、距离与文本输入场景可组合 |
| 早停 | `actions.start` 返回后检查 controller，再设置 `#drag` | `beforeDragStart` 阻止后不再捕获或绑定监听 |
| 捕获与清理 | 捕获到 body；`setPointerCapture` 失败走 `handleCancel`；cleanup 幂等 | 元素卸载/移动后仍能收到事件，失败不泄漏监听器 |

指针捕获落在 `document.body` 而不是源元素，源元素被移动或卸载后事件仍可达；代价是监听器必须自行校验 pointerId 与 controller 归属。

源码证据：`packages/dom/src/core/sensors/pointer/PointerSensor.ts` 的捕获失败与 `handlePointerUp`（节选，注释为讲解补充）。

```ts
try {
  pointerCaptureTarget.setPointerCapture(event.pointerId);
} catch {
  // 浏览器拒绝捕获时立即取消，不留下半初始化会话
  this.handleCancel(event);
  return;
}

private handlePointerUp(event: PointerEvent) {
  const {dragOperation, actions} = this.manager;
  const drag = this.#drag;
  if (!drag || drag !== dragOperation.controller) return this.cleanup();

  const canceled = !dragOperation.status.initialized;
  try {
    // pointerup 可能早于已排队的 frame：先消费最后一次移动
    this.handleMove();
  } finally {
    this.cleanup();
    if (drag === dragOperation.controller) {
      actions.stop({event, canceled});
    }
  }
}
```

`canceled` 取决于 `status.initialized`：延迟约束满足前就松手时，即使已调用 `start` 也按取消处理；`handleMove` 只在 `dragging` 时真正移动，所以提前松手不会产生位移。

```mermaid
flowchart TD
  accTitle: 移动处理与清理的调用顺序
  N0["handleMove"]
  N1["cleanup/stop"]
  N2["drop位置"]
  N3["controller身份"]
  N4["倒序执行"]
  N0 -->|"先于清理调用"| N1
  N0 -->|"写入最新落点"| N2
  N1 -->|"保留 controller 身份"| N3
  N4 -->|"可能落后一帧"| N2
  N4 -->|"可能丢失身份"| N3
```

先 `handleMove` 再 cleanup/stop，能避免最后一次移动丢失并保证清理执行；顺序相反时，drop 位置会落后一帧，或丢失 controller 身份。

| 约束 | 当前选择 | 代价 | 防住的竞态 |
| --- | --- | --- | --- |
| 鼠标/触摸/文本输入行为不同 | 可组合的延迟与距离约束，按事件来源选择 | 约束之间可能互相 abort；调试要观察计时器 | 触摸误触、输入框抢焦点、handle 延迟 |
| 多指针同时存在 | 只接受激活时的 pointerId | 需要清理每个指针相关监听器 | 第二根手指移动/取消当前拖拽 |
| 源元素可能被移动/卸载 | 指针捕获到 body，实体用代理/占位保持连接 | 监听器需额外检查 owner；body 捕获可能被策略拒绝 | 元素卸载后事件丢失、捕获失败泄漏 |
| 帧调度可能晚于抬起 | pointerup 前主动 flush 最后一次 move | 需要区分“有待处理移动”和“已写入” | 最后一次移动丢失、drop 位置落后一帧 |

## 实践建议与设计启示

### 最小接入：从两个文件到一个可排序列表

单列表且不需要自定义碰撞/反馈时，接入面可以很小：两个文件即可，`App.tsx` 负责 Provider、列表和 `useSortable`。`@dnd-kit/react` 会自动安装核心包，`@dnd-kit/helpers` 提供 `move`。

```text
src/
  main.tsx
  App.tsx
```

```bash
npm install @dnd-kit/react @dnd-kit/helpers
```

读图：一个列表只需要 Provider、`useSortable` 和 `move` 三个接口；Manager 由 Provider 创建，列表项通过 ref 注册。

```mermaid
flowchart TD
  accTitle: 最小可排序看板的接入组件
  Main[入口挂载]:::entry --> Provider[React接入]:::core
  Provider --> List[列表组件]:::core
  List --> Hook[useSortable]:::core
  Hook --> Manager[DOM Manager]:::core
  List --> Helper[move辅助]:::core
  Helper --> Store[(items数组)]:::store
```

`App.tsx` 里，Provider 包住列表，`useState` 持有业务数组；每个条目用 `useSortable({id, index})` 得到 `ref`，把它挂到 `li`。拖动结束时，如果事件没有被取消，就把 `items` 和事件交给 `move`，返回新数组。拖动过程中的 DOM 重排由默认的 `OptimisticSortingPlugin` 负责，`onDragEnd` 里不需要再手动改 DOM。

```tsx
// src/App.tsx（节选，注释为讲解补充）
import {useState} from 'react';
import {DragDropProvider} from '@dnd-kit/react';
import {useSortable} from '@dnd-kit/react/sortable';
import {move} from '@dnd-kit/helpers';

function SortableItem({id, index}: {id: string; index: number}) {
  const {ref, isDragging} = useSortable({id, index});
  return <li ref={ref} data-dragging={isDragging}>{id}</li>;
}

export default function App() {
  const [items, setItems] = useState(['A', 'B', 'C']);

  return (
    <DragDropProvider
      onDragEnd={(event) => {
        if (event.canceled) return; // 取消时乐观排序已回滚 DOM，业务数组保持不动
        setItems((items) => move(items, event));
      }}
    >
      <ul>
        {items.map((id, index) => (
          <SortableItem key={id} id={id} index={index} />
        ))}
      </ul>
    </DragDropProvider>
  );
}
```

| 场景 | 写入时机 | 取消处理 |
| --- | --- | --- |
| 只在拖完后更新 | `onDragEnd` 中 `move(items, event)` | 插件回滚 DOM，数组保持不动 |
| 拖动过程中实时同步 | `onDragOver` 中更新，`onDragStart` 保存快照 | 必须在 `onDragEnd.canceled` 恢复快照 |
| 多列/自定义结构 | `Record<string, items[]>` 或手工逻辑 | 用 `initialGroup/group` 与快照自行回滚 |

### 部署与运行边界

读图：拖拽库随应用包一起下载到浏览器，在页面内创建 Manager 和 DOM 监听器；没有独立的拖拽服务、数据库或 Worker。

```mermaid
flowchart TD
  accTitle: 拖拽库的部署与运行边界
  subgraph Build[构建产物]
    Bundle[应用与dnd包]:::entry
    Styles[注入样式]:::core
  end
  subgraph Page[浏览器页面]
    UI[React界面]:::core
    Manager[拖拽Manager]:::core
    DOM[DOM与事件]:::core
    Mem[(运行期状态)]:::store
  end
  subgraph Server[服务端]
    None[无拖拽服务]:::external
  end
  Bundle --> UI
  Styles --> DOM
  UI --> Manager
  Manager --> DOM
  Manager --> Mem
  Manager -. 无调用 .-> None
```

`Bundle` 包含 React、dnd-kit 运行时和业务代码；`Styles` 是 `StyleInjector`/`Feedback` 在运行时注入的样式规则，不属于服务端资源。`UI` 与 `Manager` 在同一个页面主线程，`DOM` 包含事件监听、pointer capture、`getBoundingClientRect`、观察器和可选的 `iframe` 坐标变换；`Mem` 是注册表、操作、碰撞结果和排序初始值。服务端没有拖拽服务，也没有持久化；如果产品需要跨设备同步顺序，必须在 `onDragEnd` 之后由应用发请求，并自行处理版本冲突和失败回滚。

```mermaid
flowchart TD
  accTitle: 主线程拖拽延迟受什么影响
  N0["大量目标测量"]
  N1["同步布局读取"]
  N2["过长的 dragover 监听器"]
  N3["React 全树重渲染"]
  N4["主线程"]
  N5["拖拽手感"]
  N6["CollisionGeometry"]
  N0 -->|"增加主线程负担"| N4
  N1 -->|"增加主线程负担"| N4
  N2 -->|"增加主线程负担"| N4
  N3 -->|"增加主线程负担"| N4
  N4 -->|"影响拖拽手感"| N5
  N6 -->|"batch 合并刷新"| N4
```

这套部署方式意味着两件事。第一，拖拽的延迟预算主要花在主线程：大量目标测量、同步布局读取、过长的 `dragover` 监听器和 React 全树重渲染都会影响手感；`CollisionGeometry` 已经用 `batch` 合并刷新，但仍然需要控制目标数量和测量频率。第二，库的生命周期和页面生命周期绑定：刷新页面不会恢复拖拽，Manager 销毁后旧 Promise 必须被忽略；如果应用在卸载后继续等待拖拽回调，责任在宿主而不是库。

### 选型：先选层，再选插件

读图：先判断是否使用 React，再判断是否需要排序；只有确实需要脱离 DOM 或框架时，才下探到抽象核心。

```mermaid
flowchart TD
  accTitle: 选择接入层的判断路径
  A([需要拖拽]):::entry --> B{使用React}:::core
  B -->|是| C{需要排序}:::core
  B -->|否| D{需要DOM层}:::core
  C -->|是| E[useSortable]:::ok
  C -->|否| F[拖拽与放置]:::ok
  D -->|是| G[DOM Manager]:::ok
  D -->|否| H[抽象核心]:::ok
```

| 场景 | 推荐入口 | 理由 | 何时不要用 |
| --- | --- | --- | --- |
| React 列表/网格/多列 | `useSortable` + `move` | 已经处理实体注册、键盘、乐观排序和取消回滚 | 数据结构无法表示为数组或分组记录，且不想写适配层 |
| React 自由拖拽/画布 | `useDraggable` + `useDroppable` | 不强制排序语义，可自定义碰撞和反馈 | 需要列表排序但自己实现全部索引逻辑，成本更高 |
| 原生 DOM / 其他框架 | `@dnd-kit/dom` 的 `DragDropManager` | 复用 DOM 传感器、测量、滚动和反馈，不依赖 React | 只需要非常简单的鼠标拖拽，直接写 pointer 事件更轻 |
| 自定义渲染器/非 DOM 场景 | `@dnd-kit/abstract` | Manager、会话、实体、碰撞协议都可复用 | 没有真实几何测量和渲染器实现，需要自己补齐抽象 |

单列表优先用默认的 `PointerSensor`、`KeyboardSensor`、`defaultCollisionDetection` 和 `Feedback`。需要定制时先加 `collisionDetector` 或 `modifiers`，不要先替换整个传感器。

只有输入方式本身不同（例如游戏手柄、远程控制）时才值得写新的 `Sensor`；替换 `plugins` 数组会覆盖默认插件，必须显式保留仍需要的项。

### 排障：从症状回到边界

读图：先按“启动、落点、取消”三类症状定位，再进到对应的传感器、碰撞或渲染层；不要把三类问题混在一起调。

```mermaid
flowchart TD
  accTitle: 从症状定位拖拽边界
  A([遇到异常]):::entry --> B{无法启动}:::warn
  B -->|是| C[查传感器与约束]:::core
  B -->|否| D{落点抖动}:::warn
  D -->|是| E[查碰撞与回执]:::core
  D -->|否| F{取消异常}:::warn
  F -->|是| G[查渲染与回滚]:::core
  F -->|否| H[记录轨迹与最小复现]:::ok
```

排障时最有用的办法是记录事件时间线，而不是只断点看某一帧：`pointerdown → beforedragstart → dragstart → dragmove → collision → dragover → pointerup → dragend → dropped`。如果 `dragstart` 前断了，问题在启动和渲染；如果 `collision` 后目标不稳定，问题在碰撞或回执；如果 `dragend` 后 DOM 没恢复，问题在乐观排序或应用状态。

| 症状 | 先看什么 | 下一步检查 | 对照测试或源码 |
| --- | --- | --- | --- |
| 按下没反应 | `PointerSensor` 过滤条件、焦点是否在手柄、`disabled`、是否在交互元素内 | 在 `beforeDragStart` 打日志；确认 Manager 是否 idle；检查 `preventActivation` | `packages/dom/tests/pointer-sensor.test.ts`；`PointerSensor.defaults` |
| 按下后迟迟不进 dragging | `renderer.rendering` 是否兑现；`beforeDragStart` 是否阻止；`setPointerCapture` 是否失败 | 给自定义 `Renderer` 加兑现日志；检查 `renderer` 是否被业务覆盖 | `packages/abstract/src/core/manager/lifecycle.ts`；`packages/react/src/core/context/renderer.ts` |
| 落点来回跳 | 目标的 `collisionDetector`/`priority` 是否互相矛盾；`dragover` 是否改布局；回执是否被正确消费 | 监听 `collision` 与 `dragover` 的先后；确认 sortable 的 `source.id` 是否等于目标 | `packages/collision/tests/collision-pass.test.ts`；`packages/abstract/src/core/manager/actions.ts` |
| 取消后不恢复 | 应用是否在 `dragover` 改了受控状态；`dragend.canceled` 是否被处理；旧 controller 是否被误用 | 在 `onDragStart` 保存快照；检查 `hasChanged`；确认 index/group 是否真的回到初始值 | `packages/dom/tests/optimistic-sorting-plugin.test.ts`；`packages/dom/src/sortable/plugins/__tests__/sorting-lifecycle.test.ts` |
| 滚动/跨 frame 错位 | 是否在同一 frame；`getFrameTransform` 是否覆盖；滚动容器是否被 AutoScroller 处理 | 静态坐标 vs frame 坐标分开打日志；检查容器的 `overflow` 与 `position` | `packages/dom/src/utilities/frame/`；`packages/dom/src/core/plugins/scrolling/` |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 核心不能依赖 React/DOM，但完成时机又必须由平台提供 | 把“平台何时提交完成”抽象成 `Renderer.rendering`，核心只等待接口 | 非 React 场景实现自己的 renderer；没有异步渲染时也应保留可等待接口，避免未来换成异步框架时重写核心 | 用一个可控 Promise 替换 renderer，验证旧 Promise 晚到不会启动旧会话 |
| 传感器/插件/监听器可能启动多个异步任务 | 用唯一 owner + `AbortController` + 完成计数；所有异步回调先检查 owner | 接入自己的任务队列或 `AbortSignal`；把 generation 检查放进每个 `then` 回调 | 启动任务 A，取消后启动 B，再让 A 的 Promise 完成，预期 B 不被释放 |
| 目标可以嵌套、重叠、动态变化 | 目标自带检测器和优先级；碰撞只产出排序结果，目标提交单独走动作 | 如果目标数量很大，改用空间索引或按需注册；不要把业务规则写进全局检测器 | 批量更新 20 个目标形状，验证一次遍历和一次事件 |
| 异步布局会让“首选目标”过时 | 记录输入代际和放置回执；渲染后只消费当前输入的回执 | 不需要排序的简单场景可以省掉自指 acknowledgment，但仍要保留 input/serial 检查 | 在 `dragover` 中移动目标，验证不会重复触发目标切换 |
| 视觉反馈要快，但最终数据归应用 | 乐观更新前等待渲染；检测到应用状态变化就退出；取消只回滚自己写的部分 | 如果应用采用不可变数据结构，需把 `hasChanged` 改成比较不可变快照；虚拟列表要确认卸载元素的测量策略 | 在 `dragover` 中更新受控 index 并渲染，验证插件不执行第二次 DOM 重排 |
| 资源可能重挂载、销毁或批量改 id | 注册返回幂等 cleanup；清理覆盖监听器、观察器、样式和定时器；id 变更走批处理 | 把实体注册接到自己的框架生命周期；用 WeakMap/弱引用保存临时状态 | 卸载再挂载同一 id，验证旧监听器不重复触发，新实体正常工作 |

### 已知限制与简化建议

| 限制 | 对实现的影响 | 什么时候可以简化 |
| --- | --- | --- |
| 只在浏览器页面内运行 | 没有服务端协调、跨标签同步或 Worker 卸载；主线程测量和事件会影响性能 | 可以用静态 SPA 部署；如果需要服务端顺序，在 `dragend` 后自行提交并做冲突检测 |
| 不持久化拖拽状态 | 刷新后运行期状态丢失；业务数据由应用负责 | 简单列表可以用 `move` 直接更新本地 state；复杂协作需要自己加版本号或乐观更新队列 |
| React 渲染边界依赖异步 Promise | 自定义 renderer 若永不兑现，会卡住动作完成和 drop | 没有异步渲染时仍保留已兑现的 renderer；不要把 `renderer` 替换成不返回 Promise 的对象 |
| DOM 测量依赖元素可见且连接 | 虚拟列表、不可见容器、跨域 iframe 的测量存在边界 | 同页、非虚拟化场景可只用默认测量；虚拟化场景要确认目标节点在测量时仍挂载，跨域 iframe 本次未核验 |
| TLA+ 模型与单元测试不是全量证明 | 模型覆盖生命周期/放置/移动，测试覆盖关键路径；React 渲染边界缺少单独测试 | 自研实现可先复用 `DragLifecycle`、`Placement`、`Movement` 的边界用例，再补 UI 集成测试 |

跨域 iframe、所有框架适配器的完整生命周期细节与全浏览器组合，本次材料未逐一核验，材料未说明。

单列表的最小契约是：**实体注册可逆**、**会话有唯一 owner**、**动作完成等待渲染**、**`dragend` 前排空已接受工作**、**取消只回滚原 controller**。没有异步渲染时可以省乐观排序，但不要省 owner 检查。

## 参考来源

### 相关高星 GitHub 仓库

- [atlassian/react-beautiful-dnd](https://github.com/atlassian/react-beautiful-dnd)：对照另一种以 React 为中心的列表拖拽实现，理解 placeholder、排序状态与 dnd-kit 分层路线的差异。
- [react-dnd/react-dnd](https://github.com/react-dnd/react-dnd)：对照 backend 抽象与传感器/环境分层，思考如何把输入后端与业务组件解耦。
- [SortableJS/Sortable](https://github.com/SortableJS/Sortable)：对照无框架 DOM 排序库的触摸、拖拽与动画处理，比较“直接操作 DOM”与“核心会话”两种路线。
- [preactjs/signals](https://github.com/preactjs/signals)：理解 dnd-kit 状态层依赖的 signal、computed、effect 与批量更新语义。

### 相关深度文章与官方资料

- [dnd-kit: DragDropManager](https://dndkit.com/concepts/drag-drop-manager)：官方 Manager 文档，适合核对配置、默认传感器/插件与事件列表。
- [dnd-kit: Sortable](https://dndkit.com/concepts/sortable)：官方排序概念文档，解释乐观排序、`initialIndex/initialGroup` 与 `move` 的定位。
- [dnd-kit: Collision detection](https://dndkit.com/react/guides/collision-detection)：官方碰撞指南，说明 `defaultCollisionDetection`、per-droppable 检测器与 `collisionPriority` 的语义。
- [dnd-kit: Sensors](https://dndkit.com/extend/sensors)：官方传感器指南，核对 Pointer/Keyboard 的默认行为与自定义入口。
- [MDN: Pointer events](https://developer.mozilla.org/en-US/docs/Web/API/Pointer_events)：理解主指针、pointerId 与 pointer capture 的浏览器语义，对照 `PointerSensor` 的过滤与清理。
- [MDN: Element.setPointerCapture](https://developer.mozilla.org/en-US/docs/Web/API/Element/setPointerCapture)：核对捕获失败的可能原因，理解源码为什么在 `try/catch` 中走取消路径。
- [React: useInsertionEffect](https://react.dev/reference/react/useInsertionEffect)：理解 Provider 为什么在插入 effect 中绑定 Manager 销毁，以及它与布局/被动 effect 的时序差异。
- [React: startTransition](https://react.dev/reference/react/startTransition)：理解 `Renderer.trackRendering` 为什么用 transition 触发提交，并等待 layout effect 兑现 Promise。
- [Preact Signals: Guide](https://preactjs.com/guide/v10/signals/)：补充 signal、computed、effect 的基础模型，便于阅读 `@dnd-kit/state` 的装饰器和 `ValueHistory`。
