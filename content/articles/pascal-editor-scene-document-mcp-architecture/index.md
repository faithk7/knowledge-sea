---
slug: pascal-editor-scene-document-mcp-architecture
title: Pascal Editor 源码导读：场景文档、节点注册表与 MCP 写入边界
summary: 从一次 Agent 修改墙体厚度的真实链路出发，拆解 Pascal Editor 的 SceneDocument 事务、注册表驱动渲染，以及跨进程版本化保存与 SSE 同步。
topics:
- open-source
- mcp
tags:
- architecture
- state-machine
- streaming
- ai-agents
- cli
language: zh
status: published
access: free
published_at: 2026-12-23T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/pascalorg/editor
  references:
  - https://deepwiki.com/pascalorg/editor
  generated_at: 2026-12-23T11:50:59.537Z
---

## 核心结论

- Pascal Editor 把建筑保存为**语义场景图**：节点、父子关系、集合与材质是权威数据，Three.js 网格、2D 平面图和 MCP 写入都围绕它工作。==文档是事实来源，几何只是可重建的投影==。
- 浏览器侧写入收口到 `SceneDocument`：事务先执行写入与派生回合，再校验、生成补丁与逆补丁，最后推进 revision 并通知订阅者；`useScene` 保留 React 侧 API，但底层已是这套文档内核。
- 3D 展示与交互由 **NodeDefinition 注册表**分派。一个节点可以组合 `geometry`、`renderer`、`system`、`tool` 等扩展点，内建节点与第三方插件使用同一条合同，Viewer 不需要认识 Editor 的工具状态。
- Agent 写入不共享浏览器内存：MCP 侧维护自己的 `SceneBridge`，通过 `SceneStore` 的 `expectedVersion` 保存，再追加 `scene_events`，浏览器用 SSE 拉取。它提供的是**乐观并发加最终可见**，不是跨进程事务。

## 背景

一个常见场景是：设计师在浏览器里打开已保存项目，Agent 在另一个终端用 MCP 修改同一面墙的厚度；浏览器最终要显示新几何，而且浏览器保存与 Agent 保存不能悄悄覆盖对方的新版本。

| 约束 | 设计后果 | 代码落点 |
| --- | --- | --- |
| 浏览器要连续交互 | 拖动不逐帧提交文档，提交后再标脏 | `useLiveTransforms`、`GeometrySystem` |
| Agent 没有浏览器 | 核心逻辑不依赖 Three.js 运行时 | `packages/core`、`SceneBridge` |
| 同一场景有多个写入方 | 保存必须带预期版本，冲突显式失败 | `expectedVersion`、`If-Match` |
| 旧场景要持续可开 | schema 变更配迁移，加载被视为数据边界 | `packages/core/src/ingress`、E-003 |
| 插件要与内建同权 | 框架按注册表分派，不新增 kind 分支 | `NodeDefinition`、`nodeRegistry` |

本文按 commit `297a880`（2026-12-21）核对当前源码。仓库早期文档仍能看到 Zustand 持久化到 IndexedDB 的描述，但当前浏览器保存路径以 `useAutoSave` 与 `SceneDocument` 为准。

仓库是 Turborepo monorepo；本文聚焦 `core`、`viewer`、`editor`、`nodes`、`mcp` 与 `apps/editor` 这条链路，CLI 与 IFC 转换不在同墙用例的主路径上。

## 系统全景

先看贯穿全文的用例：浏览器里一位设计师打开已保存项目，Agent 通过 MCP 把一面墙的 `thickness` 改为 `0.2`，浏览器要最终呈现新几何，且两边都不能覆盖对方基于更新版本写入的结果。

```mermaid
flowchart TD
  accTitle: Pascal Editor 浏览器、服务与 Agent 的组件边界
  subgraph Browser[浏览器进程]
    UI[编辑器 UI]:::entry
    V[Viewer 渲染]:::core
    Doc[(场景文档)]:::store
    Reg[节点注册表]:::core
  end
  subgraph Next[Next 服务进程]
    API[场景 API]:::core
  end
  subgraph McpProc[MCP 进程]
    MCP[MCP 服务与桥]:::core
  end
  DB[(SQLite)]:::store
  Agent[MCP 客户端]:::external
  Agent --> MCP
  UI --> Doc
  UI -->|自动保存| API
  V --> Doc
  V --> Reg
  API -->|读写版本| DB
  MCP -->|版本化保存| DB
  DB -->|轮询事件| API
```

浏览器内，`useScene` 把编辑动作落到 `SceneDocument`，Viewer 再从同一文档读节点、从注册表取节点定义；==两者共享文档，不共享 React 状态树==。Node 侧，Next API 负责 HTTP、SSE 与存储调用，MCP 服务则用无头 store 和 `SceneBridge` 执行同一套领域操作。

下面两行是同一语义在两个进程的调用示意，**注释为讲解补充**。

```ts
// 浏览器：useScene facade 把字段差异写入 SceneDocument
useScene.getState().updateNode(wallId, { thickness: 0.2 })

// Agent：SceneBridge 把同类修改包成补丁，在事务内写入
bridge.applyPatch([{ op: 'update', id: wallId, data: { thickness: 0.2 } }])
```

两者共享的是**领域语义和补丁形状**，不是内存对象。浏览器与 MCP 若各自打开同一 SQLite 场景，协调发生在存储层：版本号决定谁能写成功，事件表负责让浏览器发现变化。

| 子系统 | 组件 | 调用方与入口 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 文档内核 | `SceneDocument` | `useScene`、工具、`SceneBridge` 调 `transact`/`apply` | 事务回调或补丁 → `DocumentCommit` | 节点、顺序、历史、预览 | `packages/core/src/document/scene-document.ts` |
| 扩展内核 | `NodeRegistry` 与 `builtinPlugin` | 宿主导入 → `registerNode`/`loadPlugin` | `Plugin`/`NodeDefinition` → 已注册定义 | 模块级注册表 | `packages/core/src/registry/registry.ts`、`packages/nodes/src/index.ts` |
| 浏览器编辑 | Editor 与 `ToolManager` | 工具栏、键盘、画布事件 | 工具状态 → 场景 mutation | `useEditor`、交互作用域 | `packages/editor/src/components/tools/tool-manager.tsx` |
| 浏览器展示 | Viewer 与 `GeometrySystem` | React 根节点 → `Canvas` | 脏节点与只读上下文 → `Object3D` | `useViewer`、`sceneRegistry` | `packages/viewer/src/systems/geometry/geometry-system.tsx` |
| 浏览器保存 | `useAutoSave` | Editor 挂载 → `onSave` | 提交 → `SceneGraph` 与保存状态 | Hook 内 refs、宿主版本 | `packages/editor/src/hooks/use-auto-save.ts` |
| Agent 接口 | `SceneBridge` 与 `SceneOperations` | MCP 工具调用 | `Patch[]` → 结果与持久化状态 | MCP 会话内场景、存储 facade | `packages/mcp/src/bridge/scene-bridge.ts`、`operations/scene-operations.ts` |
| HTTP 宿主 | Scene API 与 SSE | 浏览器 `fetch`/`EventSource` | JSON 图与 `If-Match` → 元数据/事件 | Next 进程单例、事件游标 | `apps/editor/app/api/scenes/[id]/route.ts`、`events/route.ts` |
| 持久化 | `SceneStore`（SQLite） | API 与 MCP 操作 | `SceneSaveOptions` → `SceneMeta`、修订与事件 | SQLite 文件、WAL | `packages/mcp/src/storage/sqlite-scene-store.ts` |

- 渲染可换：替换 renderer 不必改存储，增加 MCP 工具也不必把 Three.js 带进 Node。
- 存储可换：旧场景迁移发生在加载边界，不必经过 UI。
- 合并有代价：`SceneDocument` 进 Viewer 会让 MCP 与 worker 加载 WebGL；Viewer 直接绑定 `useEditor` 会污染只读嵌入。

## 核心组件逐一拆解

### 子系统一：文档与扩展内核

这一层回答两个问题：一次修改如何安全落地，以及一种新节点如何进入系统。前者由 `SceneDocument` 负责，后者由注册表和插件合同负责。

#### SceneDocument 与 useScene

`SceneDocument` 把节点写入收拢为**可回滚、可撤销、可回放的提交**。它不依赖浏览器，也不直接创建 Three.js 对象；`useScene` 是把这套文档接口包装成 React/Zustand 风格 store 的 facade。

```mermaid
flowchart TD
  accTitle: 一次文档事务从写入到提交的路径
  A([开始写入]):::entry --> B[执行事务回调]:::core
  B --> C{存在派生写入}:::warn
  C -->|有写入| D[[派生补丁回合]]:::async
  D --> C
  C -->|已稳定| E{拓扑与引用校验}:::warn
  E -->|失败| F[逆序回滚]:::danger
  E -->|通过| G[(记录补丁与逆补丁)]:::store
  G --> H([通知订阅者]):::ok
```

`run` 先暂存写入，再以 settler 多轮补齐派生节点；每一轮都能看到前面轮次的结果。稳定后才校验拓扑，并生成正向补丁与逆补丁，写入历史后一次性通知订阅者。任一步抛错都会逆序执行回滚，**失败的事务不会留下节点、顺序或索引**。

事务是同步的。回调与 settler 若返回 Promise，`assertSynchronous` 会直接拒绝；派生回合最多 32 轮，超过后抛出未收敛错误。这个选择换来可预测的提交边界，代价是长时间计算不能放进事务，需要在事务外先算好结果。

`SceneDocument` 的入口包括 `transact`、`apply`、`load`、`snapshot` 与订阅方法。下面节选展示事务入口和补丁回放的版本检查，**注释为讲解补充**。

```ts
// packages/core/src/document/scene-document.ts 的 transact / apply（节选）
transact<T>(
  meta: CommitMeta,
  run: (tx: DocumentTx) => T,
): { result: T; commit: DocumentCommit | null } {
  return this.run(meta, run, true)
}

apply(patch: DocumentPatch, base: Revision, meta: CommitMeta): DocumentCommit | null {
  this.assertIdle()
  if (
    base.epoch !== this.currentRevision.epoch ||
    base.sequence !== this.currentRevision.sequence
  )
    throw new RevisionConflictError(base, this.currentRevision)
  // 回放补丁不重跑 settler：派生写入已在原提交中固化
  return this.run(meta, () => this.writePatch(patch), false).commit
}
```

`apply` 只接受与当前 `epoch`/`sequence` 完全匹配的补丁，这与后面存储层的 `expectedVersion` 是两套不同层级的保护：==前者保护内存文档，后者保护跨进程持久化==。`load` 是另一条边界，它重置 revision、历史和预览，而不是把加载伪装成一次普通编辑。

`SceneDocument` 与事务、历史的关系可以从类型直接读出。图中节点映射到真实接口和类，没有虚构继承关系。

```mermaid
classDiagram
  accTitle: SceneDocument、事务与历史的接口关系
  class DocumentReader {
    <<interface>>
    +get(id) AnyNode
    +children(id) AnyNodeId
    +roots() AnyNodeId
  }
  class DocumentTx {
    <<interface>>
    +createNode(node, parentId)
    +updateNode(id, data, removeFields)
    +deleteNode(id)
  }
  class SceneDocument {
    -currentRevision Revision
    +history DocumentHistory
    +transact(meta, run)
    +apply(patch, base, meta)
  }
  class DocumentCommit {
    +kind CommitKind
    +patch DocumentPatch
    +inverse DocumentPatch
  }
  class DocumentHistory {
    +undo()
    +redo()
  }
  class DocumentTransient {
    +publish(owner, preview)
    +clear(owner)
  }
  DocumentTx ..|> DocumentReader
  SceneDocument ..|> DocumentReader
  SceneDocument *-- DocumentHistory
  SceneDocument *-- DocumentTransient
  SceneDocument ..> DocumentCommit : 产生
```

`DocumentTx` 与 `SceneDocument` 都实现只读的 `DocumentReader`，所以事务里的读取和事务外的查询共享同一套索引语义。`DocumentCommit` 同时携带 `patch` 与 `inverse`，撤销时不必重新推导差异；**`DocumentHistory` 最多 50 步，`DocumentTransient` 只存预览**。

类型系统只约束方法签名与字段形状；`RevisionConflictError`、父环校验与同步回调检查都在 `SceneDocument` 运行时执行。

```ts
// packages/core/src/document/types.ts 的 DocumentCommit
export type DocumentCommit = CommitMeta & {
  kind: CommitKind
  id: string
  base: Revision
  revision: Revision
  patch: DocumentPatch
  inverse: DocumentPatch
  changedIds: ReadonlySet<AnyNodeId>
}
```

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 单次编辑 | `useScene.updateNode` 或 `transact` | 字段差异 | 一条提交、一个历史步骤、相关节点标脏 |
| 补丁回放 | 远端提交或 `apply` | `DocumentPatch` 与 `base` | 版本匹配则提交，否则抛 `RevisionConflictError` |
| 撤销/重做 | `history.undo`/`redo` | 历史 token | 重放逆补丁或正补丁，不重跑加载迁移 |
| 整图加载 | `load(snapshot)` | 规范化快照 | 重置 revision、历史与预览；只跑重放 settler |

##### 设计与实践

| 项 | 结论 |
| --- | --- |
| 核心设计 | 文档独占节点表与历史，调用方通过事务提交意图，不直接改内部 Map。 |
| 必须不变量 | 写入先过校验与派生回合，再推进 revision 并记录逆补丁；失败逆序回滚。 |
| 防住的问题 | 半写入节点、派生节点漏提交、撤销重做与旧场景迁移不一致。 |
| 迁移实践 | 适用于需要撤销、回放或多入口写入的文档状态；代价是要生成补丁与逆补丁，简单场景可用不可变快照替代；最小契约是“带 base revision 的补丁 + 逆补丁”。 |
| 边界测试 | 以 `base.sequence=1` 的补丁调用 `apply`，当前为 2；预期抛出 `RevisionConflictError`，`snapshot()` 与历史长度保持不变。 |

#### NodeRegistry 与内置插件

`NodeRegistry` 把 `kind` 映射到一份 `NodeDefinition`；这份定义同时声明 schema、默认值、能力、3D/2D 构建器、渲染器、系统、工具与 MCP 描述。内置节点和外部插件都按这份合同注册，框架只在注册表上分派。

```mermaid
sequenceDiagram
  accTitle: 内建节点同步注册与外部插件异步加载
  participant H as 宿主应用
  participant B as bootstrap
  participant R as nodeRegistry
  participant P as 外部插件
  H->>B: 导入入口模块
  B->>R: registerNode 内建节点
  B-->>H: 同步注册完成
  B->>P: discoverPlugins
  P->>R: loadPlugin 插件清单
  alt 版本或冲突错误
    R-->>P: 抛错且不提交
  else 校验通过
    R->>R: 整批提交并通知
  end
```

内置节点在模块导入时同步注册，避免 SSR 首屏与 hydration 看到空注册表；外部插件通过 `discoverPlugins` 异步加载，注册完成后用 `onRegistryChange` 通知订阅者。==`loadPlugin` 先校验 API 版本、重复 kind 与扩展定义，全部通过才提交==，因此一个被拒绝的插件不会留下半套状态。

以下为 `packages/core/src/registry/registry.ts` 中 `loadPlugin` 的节选（省略 inspectorExtensions 分支），**注释为讲解补充**。

```ts
export async function loadPlugin(plugin: Plugin): Promise<void> {
  if (plugin.apiVersion !== HOST_API_VERSION) {
    throw new Error(
      `[registry] plugin "${plugin.id}" requires apiVersion ${plugin.apiVersion}; host supports ${HOST_API_VERSION}`,
    )
  }
  const nodes = plugin.nodes ?? []
  const kinds = new Set<string>()
  for (const def of nodes) {
    assertValidDefinition(def)
    if (!isDevMode() && (kinds.has(def.kind) || nodeRegistry.has(def.kind))) {
      throw duplicateKindError(def.kind)
    }
    kinds.add(def.kind)
  }
  // 先校验、再整体提交，监听器只会看到完整插件
  registryImpl._commit(nodes)
  for (const def of nodes) pluginIdsByKind.set(def.kind, plugin.id)
  if (nodes.length > 0) notifyRegistryChanged()
}
```

`NodeDefinition` 的扩展点不是一层抽象基类，而是一组可选字段。下面的 classDiagram 是 TypeScript 类型到 UML 的映射：`RendererSource` 实际是联合类型，`NodeDefinition` 是带泛型 schema 的对象类型，不是传统类。

```mermaid
classDiagram
  accTitle: 插件、节点定义与运行时扩展点
  class Plugin {
    +id string
    +apiVersion 1
    +nodes NodeDefinition[]
  }
  class NodeDefinition {
    +kind string
    +schema ZodObject
    +defaults() object
    +capabilities Capabilities
  }
  class NodeRegistry {
    +get(kind) NodeDefinition
    +has(kind) boolean
    +schemas() ZodObject[]
  }
  class GeometryContext {
    +resolve(id) AnyNode
    +children AnyNode[]
    +siblings AnyNode[]
  }
  class RendererSource {
    <<union>>
    +kind parametric
  }
  class SystemContribution {
    +module LazyComponent
    +priority number
  }
  Plugin "1" o-- "*" NodeDefinition : nodes
  NodeRegistry ..> NodeDefinition : 查找与分派
  NodeDefinition ..> GeometryContext : geometry
  NodeDefinition ..> RendererSource : renderer
  NodeDefinition ..> SystemContribution : system
```

类型层只保证字段形状；运行时仍要检查重复 kind、插件 API 版本、schema 解析、能力开关与安装列表。`geometry` 接收的是只读 `GeometryContext`，避免 builder 直接读 store；`system` 与 `renderer` 都使用动态导入，按需加载。==`Plugin` 保持稳定的 v1 形状，扩展通过 `NodeDefinition` 贡献==。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 内建同步注册 | 宿主导入 bootstrap | `NodeDefinition[]` | 首屏渲染前注册表已可用 |
| 外部插件加载 | `discoverPlugins` 返回插件 | `Plugin` | 校验通过后整批提交并通知 |
| 开发热替换 | 开发模式重复 kind | 新定义 | 替换旧定义并告警 |
| 生产冲突 | API 版本不匹配或重复 kind | 插件 | 抛错，注册表不提交该批 |

##### 设计与实践

| 项 | 结论 |
| --- | --- |
| 核心设计 | 注册表是唯一分派点，节点把自身能力声明在定义里，框架不写 kind 分支。 |
| 必须不变量 | 生产环境 kind 唯一、插件 API 版本匹配、整批提交；外部插件异步注册后必须通知。 |
| 防住的问题 | 插件覆盖内建节点、半加载插件、hydration 首屏节点消失。 |
| 迁移实践 | 适用于多节点类型或第三方扩展平台；代价是定义集中、懒加载与注册时序更复杂；只有两三种固定节点时静态分派更简单；最小契约是稳定的 `kind`、schema 与扩展点字段。 |
| 边界测试 | 生产模式下注册两个同 `kind` 的插件，预期第二个 `loadPlugin` 抛错且注册表数量不变；开发模式下允许替换并告警。 |

### 设计与实践：文档与扩展内核

| 项 | 结论 |
| --- | --- |
| 分工 | `SceneDocument` 管状态与提交，`NodeDefinition` 管类型与能力，注册表只做查找与通知。 |
| 共同保证 | 一个节点类型可以贡献几何、工具与系统，但其写入仍必须经过同一文档事务。 |
| 设计理念 | 把“数据是什么”和“如何展示/编辑”分开，让 headless 与浏览器路径共用一套语义。 |
| 可迁移实践 | 建插件平台时，先定义最小节点合同与提交边界，再把 UI 和渲染作为可替换贡献；代价是额外间接层，简单应用可先静态分派。 |
| 边界测试 | 构造一个只声明 schema 与 geometry 的节点，不写 renderer/system；预期 Viewer 能通过通用路径渲染，编辑工具不出现也不报错。 |

### 子系统二：展示与编辑运行时

这一层把用户操作变成文档提交，再把文档变化变成画面。Editor 负责“正在做什么”，Viewer 负责“如何显示”，`useAutoSave` 负责“何时写回宿主”。

#### Editor 与 ToolManager

Editor 组件组合 Viewer，并在挂载时初始化空间网格同步、空间检测与音效总线；卸载时取消订阅并清空共享状态。工具选择由 `ToolManager` 完成，优先查注册表，找不到才回退到旧工具表。

```mermaid
flowchart TD
  accTitle: 构建工具从注册表到组件的选择路径
  A([选择工具并进入构建态]):::entry --> B{模式为构建}:::warn
  B -->|否| C[不挂载构建工具]:::warn
  B -->|是| D{有放置定义}:::core
  D -->|是| E[[统一放置流程]]:::core
  D -->|否| F{有工具定义}:::core
  F -->|是| G[[懒加载定义工具]]:::async
  F -->|否| H[旧工具回退表]:::warn
```

==只有 `mode === 'build'`、`tool` 非空且插件已启用时，构建工具才会挂载==。带 `placement` 的定义进入统一放置流程；否则懒加载 `def.tool`；两者都没有时才查 `tools` 回退表。当前回退表只剩少数特例，说明迁移是按 kind 逐步完成的，不是一次性重写。

```ts
// packages/editor/src/components/tools/tool-manager.tsx（节选）
function getRegistryTool(tool: Tool | null): ComponentType | null {
  if (!tool) return null
  const def = nodeRegistry.get(tool)
  if (def?.placement) return PlacementFamilyTool
  if (!def?.tool) return null
  const cached = lazyToolCache.get(def.tool)
  if (cached) return cached
  const Comp = lazy(async () => {
    await preloadRegistryToolModules(tool)
    return def.tool!() as Promise<{ default: ComponentType }>
  })
  lazyToolCache.set(def.tool, Comp)
  return Comp
}

const showBuildTool = mode === 'build' && tool !== null && registeredToolEnabled
const RegistryToolComponent = showBuildTool ? getRegistryTool(tool) : null
const useRegistryTool = RegistryToolComponent != null
const BuildToolComponent = showBuildTool && !useRegistryTool ? tools[tool] : null
```

懒加载前会**预热 preview、renderer、system、parametrics 与 affordance 模块**，避免首次点击卡在开发态编译。拖动通过 live transforms/overrides 发布，提交时才写文档，避免每帧提交与历史膨胀。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 统一放置 | 构建态且定义含 `placement` | 工具与定义 | 挂载 `PlacementFamilyTool` |
| 定义工具 | 构建态且含 `tool` | 工具 ID | 懒加载并预热对应组件 |
| 旧路径回退 | 注册表无工具定义 | 工具 ID | 查 `tools` 回退表 |
| 非构建态 | `mode` 不是 `build` | 任意工具 | 不挂载构建工具 |

##### 设计与实践

| 项 | 结论 |
| --- | --- |
| 核心设计 | 工具选择由当前模式、插件启用状态和注册表共同决定，旧分支只作迁移回退。 |
| 必须不变量 | 无构建态或无启用插件时不挂载构建工具；瞬时变换不能进入提交历史。 |
| 防住的问题 | 错误工具抢占画布、拖动每帧写 store 导致卡顿与历史膨胀。 |
| 迁移实践 | 适用于工具随节点类型增长的编辑器；代价是预加载与回退路径；工具很少时静态映射更简单；最小契约是“kind → 懒加载工具 + 启用条件”。 |
| 边界测试 | 在 `mode='select'` 且 `tool='wall'` 时渲染 `ToolManager`，预期不挂载墙体工具；切到 `mode='build'` 后应挂载。 |

#### Viewer 与 GeometrySystem

Viewer 用 R3F 与 **WebGPU/WebGL 渲染后端**建立画布，把场景根节点递归渲染为 `NodeRenderer`。节点定义有自定义 `renderer` 时优先使用它；否则如果声明了 `geometry`，就挂载一个空 `Group`，由 `GeometrySystem` 每帧消费脏节点并填入局部几何。

```mermaid
flowchart TD
  accTitle: 脏节点如何变成场景组中的几何子节点
  A([帧读取脏节点]):::entry --> B[筛选几何节点]:::core
  B --> C[按类型与父级分批]:::core
  C --> D[[预计算同层数据]]:::async
  D --> E[调用纯几何构建器]:::core
  E --> F{场景组已挂载}:::warn
  F -->|否| G[保留脏标记]:::warn
  F -->|是| H([替换子节点并清标]):::ok
```

系统按 `kind + parentId` 分批，先对声明 `computeLevelData` 的 kind 计算一次同层数据，再为每个脏节点构造只读 `GeometryContext`。构建器返回的 `Object3D` 只提供局部子节点，系统替换已注册 `Group` 的 children 并清除脏标记。==每帧最多花约 6ms 在重建循环上，未处理完的节点留到下一帧==。

以下为 `packages/viewer/src/systems/geometry/geometry-system.tsx` 的循环体节选，**注释为讲解补充**。

```ts
for (const id of dirtyIds) {
  if (performance.now() - buildStarted >= 6) break
  const node = nodes[id]
  if (!node) continue
  const def = nodeRegistry.get(node.type)
  const builder = def?.geometry
  if (!builder) continue
  const group = sceneRegistry.nodes.get(id) as Group | undefined
  if (!group) continue // 组尚未挂载，保留脏标记到下一帧
  const effectiveNode = getEffectiveNode(node)
  const parentId = (node.parentId ?? null) as AnyNodeId | null
  const ctx = buildGeometryContext(
    effectiveNode, nodes, levelDataByBatch.get(`${node.type}::${parentId ?? ''}`), sceneMaterials,
  )
  const built = timeSpan(
    'geometry',
    () => (builder as (
      n: AnyNode, c: GeometryContext, shading: RenderShading,
      textures: boolean, colorPreset: ColorPreset, sceneTheme: string,
    ) => { children: unknown[] })(
      effectiveNode, ctx, shading, textures, colorPreset, sceneTheme,
    ) as unknown as Group,
    { name: `geometry:${node.type}`, properties: [['node', id]] },
  )
  disposeChildren(group)
  for (const child of [...built.children]) {
    markGeometryBuildOutput(child)
    group.add(child)
  }
  liveBuildIds.current.delete(id as AnyNodeId)
  if (dirtyNodes.has(id)) clearDirty(id as AnyNodeId)
}
```

这里的关键边界是**组变换不由几何系统写**。`ParametricNodeRenderer` 用 JSX 绑定 `position`/`rotation`，拖动时读取 live transform；几何系统只替换 children。==若重建时把组位置清零，会覆盖正在拖动或已提交的变换==，而 R3F 不一定会重新套用属性。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 声明式渲染 | 节点有 `renderer` | `node` | 自定义 React/Three 组件挂载 |
| 纯几何路径 | 节点只有 `geometry` | `node`、`GeometryContext` | 空组被填入局部 `Object3D` |
| 同层批处理 | 多种同 kind 节点同时脏 | 兄弟节点数组 | `ctx.levelData` 共享预计算结果 |
| 缓存跳过 | 提供 `geometryKey` 且输入未变 | 几何输入键 | 跳过 dispose 与重建 |

##### 设计与实践

| 项 | 结论 |
| --- | --- |
| 核心设计 | 节点定义声明几何，系统负责调度与所有权，React 负责组变换与事件。 |
| 必须不变量 | builder 只读上下文、输出局部坐标；重建不得改写组的 position/rotation；组未挂载时不清脏标记。 |
| 防住的问题 | 拖动被重建打断、重复构建、几何资源泄漏、父级变换与局部几何混写。 |
| 迁移实践 | 适用于大量参数化对象共享一套重建流程的场景；代价是每帧预算、缓存键和 dispose 责任；对象很少时直接 React 渲染更简单；最小契约是“纯构建器 + 显式 owner + 清标时机”。 |
| 边界测试 | 给一个节点标脏但不注册场景组，跑一帧；预期脏标记仍在。注册组后再跑一帧，预期只构建一次并清除标记。 |

#### useAutoSave

`useAutoSave` 把文档提交转换成宿主保存。它订阅 `subscribeSceneCommits`，忽略加载中、预览中和非本地提交；本地提交经过 1 秒防抖后进入保存，同时保证同一时刻只有一笔保存落地。

```mermaid
stateDiagram-v2
  accTitle: 自动保存从空闲到成功、暂停与错误的状态
  [*] --> 空闲
  空闲 --> 待保存: 本地提交
  待保存 --> 保存中: 防抖到期
  保存中 --> 已保存: 写入成功
  保存中 --> 待保存: 保存后补存
  保存中 --> 错误: 写入失败
  待保存 --> 暂停: 版本预览
  暂停 --> 待保存: 恢复编辑
  错误 --> 待保存: 新提交
  已保存 --> 待保存: 本地提交
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 | 挂载后尚无本地变化 | 不发起请求 | 等待提交 |
| 待保存 | 本地提交或保存期间又有提交 | 防抖计时，记录最新 dirty commit | 到期开始保存 |
| 保存中 | 防抖到期 | 串行化；期间的新提交挂起为 pending | 等当前保存结束 |
| 已保存 | 宿主返回成功 | 更新基线节点数，清掉本地 dirty 意图 | 继续编辑 |
| 暂停 | 版本预览模式 | 不发保存，保留待保存意图 | 退出预览后恢复 |
| 错误 | 宿主抛错或守卫拦截 | 不发自动重试，保留 dirty 状态 | 下一次编辑再排队 |
| 加载中 | 场景装载尚未完成 | 提交回调直接返回，不改保存状态 | 等待加载完成 |

源码没有保存取消或超时状态；失败后不自动重试，下一次提交才重新排队，页面卸载由 `keepalive` flush 另走一条路径。

这套状态机防住了三个实际故障：加载过程中 store 可能短暂为空，直接保存会把空图写回服务端；保存期间的新编辑如果在当前保存结束时丢失，会形成静默丢改动；页面离开时普通 `fetch` 会被浏览器取消，所以==退出 flush 需要 `keepalive`==。

以下为 `packages/editor/src/hooks/use-auto-save.ts` 的订阅回调节选，**注释为讲解补充**。

```ts
const unsubscribe = subscribeSceneCommits((commit) => {
  if (observedCommits.has(commit.patch)) return
  observedCommits.add(commit.patch)
  if (isLoadingSceneRef.current) {
    storedNodeCount.trackLoadedGraph(useScene.document.nodeCount)
    return
  }
  if (isScenePreviewing() || commit.origin !== 'local') return
  if (isVersionPreviewModeRef.current) {
    setSaveStatus('paused')
    return
  }
  if (isSavingRef.current) {
    pendingSaveRef.current = true // 当前保存结束后再排一次
    return
  }
  if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current)
  saveTimeoutRef.current = setTimeout(() => {
    saveTimeoutRef.current = undefined
    executeSave()
  }, AUTOSAVE_DEBOUNCE_MS)
})
```

除了状态机，Hook 还有两个**防误删守卫**：内存中的场景从超过 4 个节点骤降到不超过 4 个且删掉多于 1 个时，阻止保存并置为 `error`；退出 flush 在 `isLoadingScene` 时直接跳过。这些是启发式策略，不是数据完整性证明，因此服务端 API 还会再检查空图覆盖。

##### 设计与实践

| 项 | 结论 |
| --- | --- |
| 核心设计 | 保存与编辑解耦，通过 debounce、串行化和 pending 标记把高频提交压缩为有序写入。 |
| 必须不变量 | 加载中与版本预览不保存；同一时刻最多一笔保存；写入失败不自动重试同一请求。 |
| 防住的问题 | 加载竞态清空服务端场景、并发保存互相覆盖、关闭页面丢最后一次修改。 |
| 迁移实践 | 适用于浏览器端文档编辑；代价是生命周期分支多、需要稳定序列化；不复杂时手动保存更简单；最小契约是“提交快照 + 保存状态 + 加载/预览暂停”。 |
| 边界测试 | 模拟加载中收到本地提交并触发退出，预期 `skip-loading`；再模拟从 6 个节点降到 2 个，预期保存被阻止且状态为 `error`。 |

### 设计与实践：展示与编辑运行时

| 项 | 结论 |
| --- | --- |
| 分工 | Editor 管交互意图，Viewer 管局部几何与展示，AutoSave 管持久化时机与失败状态。 |
| 共同保证 | 用户拖动不逐帧污染文档，画面只重建脏节点，保存不因加载或预览误写。 |
| 设计理念 | 把“正在编辑什么”“此刻怎么显示”“什么时候落盘”拆成独立时间尺度。 |
| 可迁移实践 | 做可视化编辑器时，区分瞬时状态与提交状态，给重建和保存都设上限与清标记时机；代价是状态机更多，简单场景可合并。 |
| 边界测试 | 在拖动过程中检查文档历史长度不变；提交后才增加一步，且 Viewer 下一帧只重建该节点。 |

### 子系统三：跨进程写入与持久化

这一层处理浏览器之外的写入者。MCP 工具、HTTP API 与 SQLite 存储各有职责：MCP 负责把工具参数变成领域补丁，API 负责 HTTP 语义，存储负责版本与事件。

#### MCP 的 SceneBridge 与 SceneOperations

`SceneBridge` 是无头场景适配器，内部驱动真实的 `@pascal-app/core` store；`SceneOperations` 在 bridge 之上再组合可选 `SceneStore`，对 MCP 工具提供统一 facade。没有 store 时场景仍可改，但保存类工具与持久化提示会明确说明“只改了内存”。

```mermaid
flowchart TD
  accTitle: apply_patch 的预检、应用与持久化边界
  A([MCP 工具调用]):::entry --> C{逐个补丁预检}:::warn
  C -->|失败| D[整批拒绝且不改场景]:::danger
  C -->|通过| E[单次历史步骤应用]:::core
  E --> F{可持久化到事件存储}:::warn
  F -->|否| G[仅改内存并警告]:::warn
  F -->|是| H[(保存并追加事件)]:::store
```

`applyPatch` 先按顺序模拟存在性，parse 每个 created node，记录稍后操作能看见前面创建的 id；==全部通过后才调用 store 的 create/update/delete==，并包在一个 settled step 与历史步骤里。它还会先规划墙体删除带来的派生变更，避免“更新后删除”把整墙边界误判成阳台。

以下为 `packages/mcp/src/bridge/scene-bridge.ts` 中 `applyPatchInScope` 的节选，**注释为讲解补充**。

```ts
for (let i = 0; i < patches.length; i++) {
  const p = patches[i]
  if (p.op === 'create') {
    const res = parseRegisteredNode(p.parentId ? { ...p.node, parentId: p.parentId } : p.node)
    if (!res.success) {
      throw new Error(`invalid patch: patches[${i}] create node failed schema: ${res.error.message}`)
    }
    if (p.parentId !== undefined && !simAvailable(p.parentId)) {
      throw new Error(`invalid patch: patches[${i}] create parentId "${p.parentId}" not found`)
    }
    parsedCreateNodes.set(i, res.data)
    simCreated.add(res.data.id)
  }
  // update / delete 分支继续更新模拟存在性
}

// 节选：省略材质 upsert 与墙面删除规划等分支
runAsSettledSceneStep(this.store, () => {
  pauseSpaceDetection()
  try {
    this.store.getState().createNodes([...createOps.values(), ...planned.create])
    this.store.getState().updateNodes([...updateOps].map(([id, data]) => ({ id, data })))
    this.store.getState().deleteNodes(planned.delete)
  } finally {
    resumeSpaceDetection()
  }
})
```

补丁在内存中是一个原子步骤，但**持久化发生在 bridge 变更之后**。若会话没有绑定保存场景，工具只改内存并警告；若存储不能追加事件，`publishLiveSceneSnapshot` 会在保存前返回 `events_unsupported`，同样不落盘。这两种情况都不算成功持久化。

版本冲突是另一种边界：存储返回冲突，MCP 工具报错，而 bridge 已经应用的内存修改不会被这段代码自动撤销。这是从调用顺序得出的边界，不是存储层事务能覆盖的范围。

HTTP 传输默认只绑定 `127.0.0.1`；绑定非回环地址必须提供 token，并会校验 `Origin`、限制 `/mcp` 路径、执行每客户端速率限制。==本地回环默认免认证，暴露到网络则必须认证==。::warning[非回环绑定缺少 token 会在启动时被拒绝]

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 批量建模 | 一个 `apply_patch` 多个 create/update | `Patch[]` | `appliedOps`、`createdIds`、`deletedIds` |
| 未绑定场景 | 未 `load_scene`/`save_scene` | 修改补丁 | 结果带 `persistence.status='unbound'` |
| 存储不支持事件 | store 无 `appendSceneEvent` | 修改补丁 | 结果带 `events_unsupported`，且保存被跳过 |
| 持久化版本冲突 | 存储版本不匹配 | 已应用补丁 | MCP `InvalidRequest`，存储不变，内存已变 |

##### 设计与实践

| 项 | 结论 |
| --- | --- |
| 核心设计 | 预检与领域应用在 bridge 内一次完成，保存和事件发布由上层显式协调。 |
| 必须不变量 | 任一预检失败不得写入任何节点；所有修改进入一个历史步骤；版本以绑定时元数据为准。 |
| 防住的问题 | 半套补丁、跨操作引用失效、保存前校验漏项。 |
| 迁移实践 | 适用于工具或 Agent 写文档；代价是预检模拟与持久化边界分离；单请求写入可省预检，但会失去批次语义；最小契约是“全量预检 + 单步应用 + 带版本保存”。 |
| 边界测试 | 提交 `[合法 create, 非法 update]`，预期没有节点写入；再以过期版本保存，预期存储不变、工具报 `live_sync_version_conflict`，并单独断言 bridge 内存仍含本次修改。 |

#### 场景 API 与 SSE

Next API 把 HTTP 请求转换为 `SceneOperations` 调用。保存入口解析 JSON、校验图、读取 `If-Match` 或 body 中的 `expectedVersion`，再由 store 执行版本检查；冲突映射为 409，成功返回新的 `SceneMeta` 与 `ETag`。

```mermaid
sequenceDiagram
  accTitle: 浏览器保存 SceneGraph 时如何检查版本
  participant E as 浏览器编辑区
  participant A as 场景 API
  participant O as SceneOperations
  participant D as SQLite
  E->>A: 提交图与版本头
  A->>A: 校验载荷与空图保护
  A->>O: 按版本保存
  O->>D: BEGIN IMMEDIATE
  alt 版本一致
    D-->>O: 写入新版本与修订
    O-->>A: 返回 SceneMeta
    A-->>E: 200 与 ETag
  else 版本过期
    D-->>O: version_conflict
    O-->>A: 抛出冲突
    A-->>E: 409 与当前版本
  end
```

注意==条件保存是调用方责任==：请求省略 `If-Match` 且没有 `expectedVersion` 时，路由使用刚读到的 `existing.version` 调用保存，这不能防止基于更早版本的覆盖。自动保存客户端会显式发送 `If-Match`，真正的多写入方保护依赖显式版本前置条件。

```ts
// apps/editor/app/api/scenes/[id]/route.ts 的 PUT（节选）
const ifMatch = parseIfMatch(request.headers.get('If-Match'))
const expectedVersion = ifMatch ?? parsed.data.expectedVersion
const existing = await operations.loadStoredScene(id)
if (!existing) return sceneApiJson(request, { error: 'not_found' }, { status: 404 })
if (!parsed.data.force && isEmptyGraphOverwrite(countGraphNodes(parsed.data.graph), existing.nodeCount)) {
  return sceneApiJson(request, { error: 'empty_graph_rejected' }, { status: 409 })
}
const meta = await operations.saveScene({
  id,
  name: parsed.data.name ?? existing.name,
  graph: parsed.data.graph as never,
  expectedVersion: expectedVersion ?? existing.version,
})
return sceneApiJson(request, meta, { headers: { ETag: `"${meta.version}"` } })
```

浏览器通过另一条路由接收变更。SSE 路由每 250ms 轮询 `scene_events`，以 `after` 查询参数或 `Last-Event-ID` 作为起点，最多取 50 条；每条事件都带自增 `event_id`，作为浏览器断线重连的游标。

```mermaid
sequenceDiagram
  accTitle: MCP 写入后浏览器通过 SSE 游标看到变化
  participant C as MCP 服务
  participant D as SQLite
  participant A as SSE 路由
  participant B as 浏览器
  C->>D: 保存场景并追加事件
  B->>A: 建立 EventSource
  loop 每 250 毫秒
    A->>D: 按游标查询事件
    D-->>A: 最多 50 条事件
    A-->>B: id 与 scene 事件
  end
```

事件载荷是完整的 `graph`，不是增量补丁：`appendSceneEvent` 写入整图，浏览器收到后按版本应用整个场景。==全图事件实现简单，但带宽与解析成本随场景大小线性增长==；浏览器还会忽略版本不高于当前的事件，并在自己的保存尚未返回时跳过对应的回声事件。

```ts
// apps/editor/app/api/scenes/[id]/events/route.ts 的轮询段
const poll = async () => {
  if (closed) return
  try {
    const events = await operations.listSceneEvents(id, {
      afterEventId: cursor,
      limit: MAX_EVENTS_PER_POLL,
    })
    for (const event of events) {
      cursor = event.eventId
      enqueue(`id: ${event.eventId}\n`)
      enqueue('event: scene\n')
      enqueue(`data: ${JSON.stringify(event)}\n\n`)
    }
  } catch (error) {
    enqueue('event: error\n')
    enqueue(`data: ${JSON.stringify({ message: String(error) })}\n\n`)
  } finally {
    if (!closed) pollTimer = setTimeout(poll, POLL_MS)
  }
}
```

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 条件保存 | 带 `If-Match`/`expectedVersion` | 图与版本 | 成功返回新版本与 ETag；过期返回 409 |
| 无条件保存 | 两个字段都省略 | 图 | 使用请求内读到的版本，无法防止更早基线覆盖 |
| 空图覆盖 | 现有场景非空、来图 0 节点 | 图 | 默认 409，`force: true` 才放行 |
| SSE 续传 | `Last-Event-ID` 或 `?after=` | 事件游标 | 从游标后继续发事件，每 15 秒心跳 |

##### 设计与实践

| 项 | 结论 |
| --- | --- |
| 核心设计 | HTTP 层只做校验与协议映射；版本比较在 store；变更通过事件表异步传播。 |
| 必须不变量 | 条件保存必须由调用方传入基线版本；事件 `event_id` 单调递增；空图覆盖默认拒绝。 |
| 防住的问题 | 旧页面覆盖新版本、加载竞态清空场景、断线重连重复消费事件。 |
| 迁移实践 | 适用于多进程共享一份文档；代价是轮询延迟、全图载荷与事件表增长；单机单客户端时可直接重载；最小契约是“带版本的保存 + 单调事件游标”。 |
| 边界测试 | 用同一 `If-Match` 并发发起两次 PUT，预期仅一次 200，另一次 409 且返回当前版本；用旧 `Last-Event-ID` 重连，预期不会再次收到更早事件。 |

#### SQLite SceneStore

`SceneStore` 是持久化抽象，SQLite 实现把当前场景、修订历史与实时事件放进三张表。`save` 在一个写事务里检查版本、递增版本、更新当前行并插入修订；`appendSceneEvent` 另行插入事件行。

```mermaid
erDiagram
  accTitle: SQLite 场景、修订与事件表
  SCENES ||--o{ SCENE_REVISIONS : "保存版本"
  SCENES ||--o{ SCENE_EVENTS : "追加事件"
  SCENES {
    string id PK
    string name
    int version
    string graph_json
  }
  SCENE_REVISIONS {
    string scene_id PK
    int version PK
    string graph_json
  }
  SCENE_EVENTS {
    int event_id PK
    string scene_id
    int version
    string kind
    string graph_json
  }
```

连接打开时启用 `WAL`、外键与 5 秒 `busy_timeout`；写事务用 `BEGIN IMMEDIATE` 先拿写锁，再检查 `expectedVersion`，所以==同一数据库文件的并发保存会在写锁上串行化==。默认场景图上限为 10 MiB，超限在写库前拒绝。

以下为 `packages/mcp/src/storage/sqlite-scene-store.ts` 中 `save` 的节选，**注释为讲解补充**。

```ts
async save(opts: SceneSaveOptions): Promise<SceneMeta> {
  return this.withWriteTransaction((db) => {
    const providedId = opts.id
    const id = providedId ? sanitizeSlug(providedId) : this.generateUniqueId(db)
    const existing = this.getRow(db, id)
    if (opts.expectedVersion !== undefined) {
      const currentVersion = existing?.version ?? 0
      if (currentVersion !== opts.expectedVersion) {
        throw new SceneVersionConflictError(
          `Scene "${id}" version mismatch: expected ${opts.expectedVersion}, got ${currentVersion}`,
        )
      }
    }
    const graphJson = serializeGraph(opts.graph)
    const sizeBytes = Buffer.byteLength(graphJson, 'utf8')
    if (sizeBytes > this.maxSceneBytes) {
      throw new SceneTooLargeError(
        `Scene "${id}" is ${sizeBytes} bytes, exceeds cap of ${this.maxSceneBytes} bytes`,
      )
    }
    const now = new Date().toISOString()
    const version = (existing?.version ?? 0) + 1
    const ownerId = opts.ownerId ?? existing?.owner_id ?? null
    // 真实实现会先 UPDATE/INSERT scenes，再写下面这条同版本修订快照
    db.query(
      `INSERT INTO scene_revisions (
         scene_id, version, graph_json, author_kind, author_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, version, graphJson, 'mcp', ownerId, now)
    // 真实实现继续 UPDATE/INSERT scenes，并返回完整 SceneMeta
  })
}
```

这段是节选：真实的 `scenes` 更新/插入与完整 `SceneMeta` 组装已省略。接口里的 `expectedGraphHash` 在 SQLite 实现中没有被检查：==本地实现每次保存都递增 `version`==，版本号已经足够；支持“草稿不升版本”的宿主存储才需要图哈希来区分同版本下的内容变化。

同理，当前 SQLite 实现未检查 `allowSceneWipe`；清空拒绝由宿主存储实现，MCP 层只负责响应这个错误。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 首次保存 | scene id 不存在 | `SceneSaveOptions` | 插入 `scenes` 与 `scene_revisions`，版本为 1 |
| 条件覆盖 | 存在且版本匹配 | 图与期望版本 | 版本加 1，当前行与修订各写一份 |
| 版本冲突 | 存在但版本不匹配 | 图与旧版本 | 抛 `SceneVersionConflictError`，事务回滚 |
| 追加事件 | MCP 保存成功后 | `graph`、`kind`、`version` | 插入 `scene_events`，返回自增 `eventId` |

##### 设计与实践

| 项 | 结论 |
| --- | --- |
| 核心设计 | 当前行、修订与事件分开；写事务负责版本与修订，事件由上层单独追加。 |
| 必须不变量 | 写事务内完成版本比较与递增；事件按自增 id 排序；场景图超限在写库前失败。 |
| 防住的问题 | 并发保存丢更新、半写修订、事件跨场景串线。 |
| 迁移实践 | 适用于本机单写者优先的多进程存储；代价是 WAL 文件、检查点与单写者瓶颈；简单应用可用单 JSON 文件；最小契约是“原子版本保存 + 单调事件游标”。 |
| 边界测试 | 两个连接同时对同一场景用同一 `expectedVersion` 调用 `save`，预期一个成功、一个抛出版本冲突；再查 `scene_events`，确认事件 id 严格递增。 |

### 设计与实践：跨进程写入与持久化

| 项 | 结论 |
| --- | --- |
| 分工 | MCP 把操作变成补丁，API 把 HTTP 变成存储调用，SQLite 负责版本、修订与事件。 |
| 共同保证 | 任何持久化写入都必须携带期望版本；浏览器通过事件游标最终看到新版本。 |
| 设计理念 | 接受“多进程不能共享内存”，用显式版本与事件日志换取可恢复的最终一致。 |
| 可迁移实践 | 做本地优先的多入口应用时，把保存协议和通知协议分开设计；代价是可能出现保存成功但通知失败；更强一致可用同一事务写 outbox，简单场景可轮询整图。 |
| 边界测试 | 在保存成功后让事件追加失败，确认场景版本已推进但浏览器暂时无新事件；重连或刷新后能读到新版本，且不会重放旧事件。 |

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 两条路径如何落到存储
  N0["浏览器操作"]
  N1["画面"]
  N2["Agent 工具调用"]
  N3["浏览器可见"]
  N4["文档或存储"]
  N0 -->|到达画面| N1
  N2 -->|到达浏览器可见| N3
  N1 -->|落到文档或存储| N4
  N3 -->|落到文档或存储| N4
```

把前面的组件串起来，可以看到两条完整路径：一条从浏览器操作到画面，一条从 Agent 工具调用到浏览器可见。两者最终都落到文档或存储，但状态提交点不同。

### 链路一：浏览器编辑到下一帧

```mermaid
sequenceDiagram
  accTitle: 浏览器从拖拽墙体到画面更新的主链路
  participant U as 用户
  participant T as 编辑工具
  participant S as 场景文档
  participant V as 几何系统
  participant R as 对象索引
  U->>T: 拖拽并提交
  T->>S: transact 更新节点
  S->>S: 派生写入与提交
  S-->>T: 返回提交
  V->>S: 下一帧读取脏节点
  V->>R: 取得节点组
  V->>V: 调用几何构建器
  V->>R: 替换局部子节点
  alt 节点组未挂载
    V->>S: 保留脏标记
  else 已挂载
    V->>S: 清除脏标记
    V-->>U: 下一帧显示新几何
  end
```

拖动期间，工具写的是 `useLiveTransforms` 或 `useLiveNodeOverrides`，不进入文档；用户提交时，工具才把最终字段写进 `SceneDocument`。==提交是链路里唯一的文档状态推进点==，提交后的 `changedIds` 驱动订阅与宿主/依赖失效，必要时再标脏。

画面不是提交的同义词。`GeometrySystem` 下一帧读取脏集合，从 `sceneRegistry` 取节点组；如果组还没挂载就保留脏标记。如果构建器抛错，当前实现没有在 system 内捕获，异常会上抛；文档已提交成功，失败责任不在事务。

| 数据/状态 | 产生者 | 谁有权写 | 何时可见 |
| --- | --- | --- | --- |
| 拖拽预览 | 工具 | `useLiveTransforms`/`useLiveNodeOverrides` | 当帧画面，不进入历史 |
| 文档节点与顺序 | `SceneDocument` | 事务内 `DocumentTx` | 提交后 |
| 脏集合 | store facade | 提交 settler 与系统 | 下一帧被消费 |
| `Object3D` 子节点 | `GeometrySystem` | `def.geometry` 返回树 | 消费脏节点后 |

为了让这条链路落回代码，下面看节点动作如何把变更写入 dirty 集合；它只标脏，不在这里重建几何。

```ts
// packages/core/src/store/actions/node-actions.ts 的 create 收尾（节选）
ops.forEach(({ node, parentId }) => {
  get().markDirty(node.id)
  if (parentId) get().markDirty(parentId)
  else if (node.parentId) get().markDirty(node.parentId as AnyNodeId)
})
for (const id of extraNodesToMarkDirty) get().markDirty(id)
for (const id of extraNodesToClearDirty) get().clearDirty(id)
```

### 链路二：Agent 写入到浏览器可见

```mermaid
sequenceDiagram
  accTitle: Agent 修改场景到浏览器可见的完整时序
  participant C as MCP 客户端
  participant M as MCP 工具
  participant B as SceneBridge
  participant D as SQLite
  C->>M: apply_patch
  M->>B: 预检并应用补丁
  B-->>M: 新场景图
  M->>D: 按版本保存
  alt 版本一致
    D-->>M: 新版本
    M->>D: 追加场景事件
    M-->>C: 返回持久化结果
  else 版本冲突
    D-->>M: version_conflict
    M-->>C: live_sync_version_conflict
    Note over B: 本次内存修改未回滚
  end
```

成功时，MCP 先改 bridge 内存，再保存并追加事件；浏览器经 SSE 按版本应用整图。==版本冲突时存储不写入，但 bridge 内存已领先==；若存储因“清空项目”抛 `SceneWipeBlockedError`，协调层会重读存储并 `loadJSON` 回 bridge。

还有一条不在图里的时间窗口：保存成功与追加事件不是同一事务。如果保存已提交而事件追加失败，工具返回 `live_sync_failed`，场景版本已经推进，但浏览器可能暂时收不到事件。刷新或下一次加载能看到新版本，说明这是**最终可见性**而非原子通知。

| 失败点 | 已发生的状态 | 责任方与恢复 |
| --- | --- | --- |
| 补丁预检失败 | 文档不变 | MCP 工具返回错误，调用方可修正后重试 |
| 保存版本冲突 | 存储不变，bridge 内存已改 | MCP 返回 `live_sync_version_conflict`；调用方需重新加载场景 |
| 清空被拒（宿主存储） | 存储不变，bridge 已恢复存储图 | MCP 返回拒绝码，会话回到存储版本 |
| 事件追加失败 | 存储已推进，事件缺失 | MCP 返回错误；浏览器需重连/刷新，事件重放取决于后续写入或重新加载 |

浏览器端的接收逻辑把版本与回声都过滤掉，避免把刚提交的同一张图再次套回编辑区。下面为 `apps/editor/components/scene-loader.tsx` 的节选，**注释为讲解补充**。

```ts
// apps/editor/components/scene-loader.tsx 的 SSE 监听（节选）
source.addEventListener('scene', (event) => {
  const payload = JSON.parse((event as MessageEvent<string>).data) as LiveSceneEvent
  if (payload.sceneId !== meta.id) return
  if (payload.version <= versionRef.current) return
  versionRef.current = payload.version
  serverNodeCountRef.current = countGraphNodes(payload.graph)
  const signature = sceneGraphSignature(payload.graph)
  // 自己的保存在 HTTP 响应前先经 SSE 回来时，不能再套一次图
  if (isPendingSceneGraphEcho(payload.graph, pendingGraphSignaturesRef.current)) return
  lastRemoteGraphJsonRef.current = signature
  applySceneGraphToEditor(payload.graph)
})
```

## 关键机制与设计取舍

### 机制：提交前收敛派生写入

读图目标：一次作者写入如何与关联派生写入在同一事务里收敛。

```mermaid
sequenceDiagram
  accTitle: 派生写入在同一事务内多轮收敛
  participant T as 写入方
  participant S as SceneDocument
  participant R as settler
  participant H as 历史
  S->>S: 暂存初始写入
  loop 最多 32 轮
    S->>R: 传入本轮补丁
    R->>S: 写入派生字段
  end
  alt 超过上限
    S-->>T: 抛错并回滚
  else 已收敛
    S->>H: 记录单个作者步骤
    S-->>T: 返回合并后的提交
  end
```

建筑编辑器里，改墙宽可能影响房间、楼板与相邻墙的拼接。Pascal 把这些变化放进同一个文档事务，通过 **settler** 多轮收敛，而不是提交后再异步补写。settler 在每一轮看到的是上一轮 delta，且同一轮内能读到已经暂存的写入；一旦某轮没有任何新写入，收敛结束。

==失败检查在每轮 settler 之后进行，任何一个失败都会毒化外层事务==，即使调用方捕获了异常也不能继续提交。作者写入只形成一条历史记录；==派生写入随同一提交生效，但历史保存的是作者投影，撤销时再重放派生==。

下面为 `packages/core/src/document/scene-document.ts` 中 `run` 的节选，**注释为讲解补充**。

```ts
const settlers = settle ? this.settlers : this.replaySettlers
if (settlers.size) {
  let delta = state
  for (let round = 0; ; round++) {
    const pending = this.commitOf(delta, meta, id, base, revision, kind)
    if (!pending) break
    // 简化：这里只展示 nodes 与 orders 的快照，真实代码会连同集合与材质一起复制
    const checkpoint = {
      ...state,
      nodes: new Map(state.nodes),
      orders: new Map([...state.orders].map(([key, writes]) => [key, new Map(writes)])),
    }
    const writes = state.writes
    for (const settler of [...settlers]) {
      this.assertSynchronous(settler(pending, state.tx))
      this.throwIfFailed(state)
    }
    if (state.writes === writes) break
    if (round >= 31) throw new Error('Document settlers did not converge')
    delta = this.roundDelta(state, checkpoint)
  }
}
```

这个机制用同步与有界轮数换来了确定性：不依赖微任务调度，不需要在提交后猜测哪些派生写属于哪一步。代价是 settler 必须快且幂等，不能做网络请求，也不能依赖外部时钟；否则会拖长事务或触发“未收敛”。::principle[派生写入要么与触发写入同批提交，要么显式进入下一事务]。

### 机制：几何构建与节点变换分离

读图目标：几何子节点与节点组变换分别由谁写入。

```mermaid
flowchart TD
  accTitle: 几何子节点与节点组变换的所有权分离
  subgraph React[React 声明层]
    R[参数化节点渲染]:::core
    G[(节点组变换)]:::store
  end
  subgraph Imperative[命令式构建层]
    S[几何系统]:::async
    B[def.geometry]:::core
    C[(局部子节点)]:::store
  end
  N[(场景文档)]:::store --> S
  S --> B
  B -->|局部坐标| C
  C -->|只替换子级| G
  R -->|JSX 写 position| G
```

几何重建经常发生，而拖动中的节点变换每帧都在变。Pascal 把这两类写入分给不同 owner：**geometry builder 只产出局部坐标的子对象，React 渲染器负责组自身的 `position` 与 `rotation`**。

`ParametricNodeRenderer` 用 JSX 绑定组变换，并订阅 `useLiveTransforms`/`useLiveNodeOverrides` 反映拖动；`GeometrySystem` 只拿 `sceneRegistry` 的组挂 children。==几何重建随时发生，不会把正在拖动的节点拉回旧位置==。

下面为 `packages/viewer/src/components/renderers/parametric-node-renderer.tsx` 的节选，**注释为讲解补充**。

```tsx
useLayoutEffect(() => {
  useScene.getState().markDirty(node.id as AnyNodeId)
  const group = ref.current
  return () => {
    if (group) disposeGeometryChildren(group)
  }
}, [node.id])

const position = liveTransform?.position ?? overridePosition ?? n.position ?? [0, 0, 0]
const rawRotation = overrideRotation ?? n.rotation
// 传给 R3F group 的 position/rotation 属于声明层，不由 GeometrySystem 维护
return (
  <group position={position} rotation={rotation} ref={ref} visible={n.visible !== false}>
    {Array.isArray(n.children) && n.children.map((childId) => (
      <NodeRenderer key={`${node.id}:${childId}`} nodeId={childId} />
    ))}
  </group>
)
```

这个拆分也解释了为什么 `def.geometry` 不能直接访问 store：builder 若读全局状态，就无法用只读上下文复现同一结果，Worker 或导出路径也很难复用。::warning[几何重建中不要重置节点组的变换，否则会覆盖拖动预览或已提交姿态]。

### 机制：版本检查与事件流

读图目标：MCP 内存版本、存储版本与事件确认分别处于什么状态。

```mermaid
stateDiagram-v2
  accTitle: MCP 绑定场景的版本与恢复状态
  [*] --> 未绑定
  未绑定 --> 已绑定: load_scene
  已绑定 --> 内存已改: apply_patch
  内存已改 --> 版本已推进: 保存成功
  版本已推进 --> 已持久化: 事件已追加
  版本已推进 --> 事件缺失: 事件失败
  事件缺失 --> 内存已改: 下一次补丁
  已持久化 --> 内存已改: 下一次补丁
  内存已改 --> 版本冲突: 保存被拒
  版本冲突 --> 已绑定: load_scene
  内存已改 --> 拒绝并回滚: 清空被拒
  拒绝并回滚 --> 已绑定: 已恢复存储图
```

| 状态 | 进入条件 | 约束与表现 | 可执行操作 |
| --- | --- | --- | --- |
| 未绑定 | 尚未加载或保存场景 | 修改只存在内存 | `load_scene`/`save_scene` 绑定 |
| 已绑定 | 有 `activeScene` 元数据 | 后续保存以当前版本为基线 | `apply_patch` |
| 内存已改 | 补丁应用成功 | 存储可能尚未更新 | 保存并追加事件 |
| 版本已推进 | 保存成功，事件尚未确认 | `active.version` 已是新值 | 追加事件或处理失败 |
| 已持久化 | 事件追加成功 | 存储与事件都已推进 | 下一次补丁 |
| 事件缺失 | 保存成功但事件追加失败 | 版本已推进，浏览器可能暂未更新 | 下一次补丁重存或浏览器刷新 |
| 版本冲突 | 存储版本高于基线 | 存储不变，bridge 内存保留本次修改 | 重新加载场景 |
| 拒绝并回滚 | 存储拒绝清空项目 | 代码会重读存储图并恢复 bridge | 返回拒绝，重新规划 |

跨进程路径没有共享内存，因此一致性被拆成两个动作：保存时用 `expectedVersion` 拒绝过期写入，保存后用事件流通知浏览器。==它只保证“存储不丢更新”和“变化最终可见”，不保证三方原子==。

`publishLiveSceneSnapshot` 是协调点：先导出图，按 active 版本保存，成功后更新 active 元数据，再追加事件。==保存与事件追加不是同一事务==：事件失败时版本已推进。版本冲突映射为 MCP `InvalidRequest`；清空被拒则尝试恢复会话内存到存储版本。

下面为 `packages/mcp/src/tools/live-sync.ts` 中 `publishLiveSceneSnapshot` 的节选，**注释为讲解补充**。

```ts
const graph = operations.exportSceneGraph()
try {
  const meta = await operations.saveScene({
    id: active.id,
    name: active.name,
    graph,
    expectedVersion: active.version,
    saveMode: 'draft',
  })
  operations.setActiveScene(meta)
  await operations.appendSceneEvent({
    sceneId: meta.id,
    version: meta.version,
    kind,
    graph,
  })
} catch (error) {
  if (error instanceof SceneWipeBlockedError) {
    const stored = await operations.loadStoredScene(active.id).catch(() => null)
    if (stored) operations.loadJSON(stored.graph)
    refuse('scene_wipe_blocked', 'This write would leave the project empty')
  }
  if (error instanceof SceneVersionConflictError) {
    throwMcpError(ProtocolErrorCode.InvalidRequest, 'live_sync_version_conflict')
  }
  throwMcpError(ProtocolErrorCode.InternalError, 'live_sync_failed')
}
```

这段代码值得迁移的是**责任边界**：版本检查在存储层，恢复策略在协调层，事件追加是保存后的独立步骤。::warning[版本冲突后 MCP 内存场景不会回滚，继续写入应先重新加载]。若要求保存与通知同时成功，需要 outbox 或同一数据库事务。

## 实践建议与设计启示

### 接入：最小可运行

如果只是把建筑以只读方式嵌入现有 React 应用，最小组合是 `Viewer`、`renderPlugin` 和一个场景读取租约。**`renderPlugin` 只注册渲染定义**，比 `builtinPlugin` 小；拿到只读租约后，文档写入系统会被抑制，Viewer 仍会从图重建几何。

```mermaid
flowchart TD
  accTitle: 最小接入的文件、插件与 Viewer 关系
  Main[宿主入口]:::entry --> Plugin[加载渲染插件]:::core
  Plugin --> Reg[节点注册表]:::core
  Main --> Lease[获取只读租约]:::warn
  Lease --> Store[(场景文档)]:::store
  Main --> Scene[设置场景图]:::core
  Scene --> Store
  Main --> Viewer[Viewer 组件]:::ok
  Viewer --> Store
  Viewer --> Reg
```

下面的片段按 `packages/viewer/README.md` 的用法裁剪，保留了接入所需的四个动作：配置资源源、加载渲染插件、设置场景、挂载 Viewer。`acquireSceneReadOnlyLease` 的释放必须发生在 Viewer 卸载之后。

```tsx
// 依赖 @pascal-app/core、@pascal-app/viewer、@pascal-app/nodes 与 React Three Fiber
import { acquireSceneReadOnlyLease, loadPlugin, useScene } from '@pascal-app/core'
import { renderPlugin } from '@pascal-app/nodes/render'
import { configureViewer, Viewer } from '@pascal-app/viewer'
import { OrbitControls } from '@react-three/drei'
import scene from './scene.json'

configureViewer({ assetsBaseUrl: 'https://editor.pascal.app' })
await loadPlugin(renderPlugin)
const releaseReadOnly = acquireSceneReadOnlyLease()
useScene.getState().setScene(scene.nodes, scene.rootNodeIds, {
  materials: scene.materials,
  collections: scene.collections,
  installedPlugins: scene.installedPlugins,
})

export function App() {
  return (
    <div style={{ width: '100vw', height: '100vh' }}>
      <Viewer><OrbitControls makeDefault target={[0, 1, 0]} /></Viewer>
    </div>
  )
}
```

实际宿主应在卸载 Viewer 后再调用 `releaseReadOnly()`；示例没有把它放进 React 清理函数，避免 StrictMode 的模拟卸载提前释放租约。

接入有三个边界：==一个页面只能有一个活跃场景==，`sceneRegistry`、loader 缓存与 Viewer store 都是共享单例；`renderPlugin` 与 `builtinPlugin` 二选一；只读租约期间不能把 Viewer 当编辑器写回。需要完整编辑时换用 `Editor` 与 `builtinPlugin`。

### 部署：运行边界

自托管形态是一个 Next 容器加一个 `/data` 持久卷。浏览器访问 3000 端口的 Next 服务；Agent 或脚本走 `/api/scenes`，把 `PASCAL_SCENE_API_TOKEN` 作为 Bearer 令牌；==场景与事件都落在 `/data/pascal.db`==。

```mermaid
flowchart TD
  accTitle: 自托管部署的进程、端口与持久卷边界
  subgraph Browser[浏览器]
    UI[编辑器页面]:::entry
  end
  subgraph Container[自托管容器]
    Next[Next 服务]:::core
  end
  subgraph Volume[卷 /data]
    DB[(pascal.db)]:::store
  end
  Agent[Agent 或脚本]:::external
  UI -->|HTTPS| Next
  Agent -->|Scene API 令牌| Next
  Next --> DB
```

官方 `docker-compose.yml` 把容器端口映射到宿主 `${PORT:-3000}`，并显式挂载 `pascal-data:/data`。**`PASCAL_ADMIN_PASSWORD` 在网络宿主上必需**；示例文件用 `${PASCAL_ADMIN_PASSWORD:?Set PASCAL_ADMIN_PASSWORD}` 强制提供。`PASCAL_PUBLIC_URL` 在请求时读取，同一镜像可以服务不同域名。

下面节选其核心服务定义，其余变量可在同一 `environment` 块补齐。

```yaml
services:
  editor:
    image: ghcr.io/pascalorg/pascal-editor:latest
    ports:
      - "${PORT:-3000}:3000"
    environment:
      PASCAL_ADMIN_PASSWORD: ${PASCAL_ADMIN_PASSWORD:?Set PASCAL_ADMIN_PASSWORD}
      PASCAL_PUBLIC_URL: ${PASCAL_PUBLIC_URL:-http://localhost:3000}
    volumes:
      - pascal-data:/data
volumes:
  pascal-data:
```

| 边界 | 现状 | 操作 |
| --- | --- | --- |
| 自托管 Agent 入口 | 公开容器没有 `/api/mcp` 路由 | 用 Bearer 令牌访问 `/api/scenes` |
| 托管 MCP 入口 | 托管服务另有 `/api/mcp`，公开仓库未包含 | 使用托管账号或独立 MCP 服务 |
| 本地 CLI | Next 与 MCP 是两个进程 | 指向 `PASCAL_HOME` 下同一 SQLite 文件 |
| 多 MCP 会话 | 每会话独立 bridge，共享存储 | 绑定同一场景并按版本保存 |

### 选型：Viewer、Editor 还是 MCP

```mermaid
flowchart TD
  accTitle: 按交付面选择 Viewer、Editor 或 MCP
  A([需要交付什么]):::entry --> B{只要看模型}:::warn
  B -->|是| C[Viewer 加渲染]:::ok
  B -->|否| D{需要交互编辑}:::warn
  D -->|是| E[Editor 加内建]:::ok
  D -->|否| F{需要程序写入}:::warn
  F -->|是| G[MCP 加场景存储]:::ok
  F -->|否| H[单独使用 core]:::ok
```

如果只需要展示，选 Viewer 可以避免把工具、面板和编辑 store 带进页面；如果需要人类编辑，Editor 提供现成的工具选择、2D/3D 组合和保存钩子；如果写入来自 Agent 或脚本，直接走 MCP 工具与 `SceneStore` 更稳，不需要伪造鼠标事件。==无论哪条路径，节点定义都要先注册==，否则注册表查不到 kind。

### 排障：浏览器看不到 Agent 修改

```mermaid
flowchart TD
  accTitle: 浏览器看不到 Agent 修改时的排查路径
  A([浏览器无更新]):::entry --> B{绑定同一场景}:::warn
  B -->|否| C[先加载场景再重试]:::danger
  B -->|是| D{共享数据目录}:::warn
  D -->|否| E[统一数据目录]:::danger
  D -->|是| F{工具报版本冲突}:::warn
  F -->|是| G[重新加载后再写入]:::danger
  F -->|否| H[检查 SSE 游标]:::ok
```

| 可观察症状 | 先检查的约束 | 下一步 |
| --- | --- | --- |
| 工具结果出现 `persistence.status='unbound'` | 会话没有绑定保存场景 | 先 `load_scene` 或 `save_scene` |
| 工具报 `live_sync_version_conflict` | 浏览器或另一个会话先保存 | 重新加载场景，再基于新版本重放修改 |
| 场景已更新但浏览器无事件 | 两端 `PASCAL_DATA_DIR` 或数据库文件不同 | 对齐数据目录，确认同一 `scene_events` 表 |
| 刷新后能看到，只有当前页不更新 | SSE 连接或游标异常 | 检查 `/api/scenes/:id/events` 与 `Last-Event-ID` |
| 保存返回 409 但工具未报错 | 浏览器自动保存发生冲突 | 查看刷新提示，避免继续在旧基线上写入 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 节点写入需要撤销与批量语义 | 以事务提交意图，保留补丁/逆补丁 | 若不需历史可只存快照；历史上限与节奏要重定 | 旧 base 提交被拒绝；失败写入后快照与历史不变 |
| 节点种类多、插件要与内建同权 | 注册表统一分派，定义携带能力与懒加载入口 | 插件发现方式与版本策略；简单项目可静态映射 | 重复 kind 在生产报错；未注册 kind 不渲染且不崩 |
| 几何依赖邻接与运行时状态 | 构建器纯函数、只读上下文、组变换与几何分离 | 若对象不共享邻接关系可改为 React 组件；预算与缓存键按场景重设 | 组未挂载时保留脏标记；重建不覆盖拖动位置 |
| 多进程写同一文档 | 保存携带期望版本，事件用单调游标 | 是否改为 outbox/事务表取决于一致性要求 | 并发保存仅一个成功；旧游标重连不重放旧事件 |
| 加载与预览期间可能产生空提交 | 保存前识别短暂状态，失败时保留 dirty | 守卫阈值需按业务调整，避免误拦合法删除 | 加载中退出不写；骤降节点被阻止并保留错误状态 |
| 只读嵌入不能污染编辑状态 | 读租约与单场景所有权显式化 | 多视图需进程/页面隔离或独立 store | 租约期间写入被抑制；卸载后再释放租约 |

```mermaid
flowchart TD
  accTitle: 哪些场景可以简化
  N0["单进程单写者"]
  N1["不需要历史"]
  N2["事件表与版本比较"]
  N3["快照"]
  N4["没有第三方节点"]
  N5["静态映射 kind"]
  N6["schema"]
  N7["渲染扩展点"]
  N0 -->|且不需要历史| N1
  N1 -->|可去掉| N2
  N1 -->|只保留快照| N3
  N4 -->|可先静态映射| N5
  N5 -->|保留 schema| N6
  N5 -->|保留渲染扩展点| N7
```

什么场景能简化？单进程单写者且不需要历史时，可去掉事件表与版本比较，只保留快照；没有第三方节点时，可先静态映射 `kind`，但保留 schema 与渲染扩展点。::principle[先保留最小的提交与所有权契约，再决定是否为多进程引入版本和事件]。

## 参考来源

### 相关高星 GitHub 仓库

- [pmndrs/react-three-fiber](https://github.com/pmndrs/react-three-fiber) — React 与 Three.js 的声明式桥接，帮助理解 Viewer 中“React 管组件、系统管几何”的边界。
- [pmndrs/zustand](https://github.com/pmndrs/zustand) — `useScene` facade 的订阅模型基础，适合对照选择器与外部 store 的读写方式。
- [colinhacks/zod](https://github.com/colinhacks/zod) — 节点 schema 与 `parseRegisteredNode` 的运行时校验来源，理解 schema 如何同时服务编辑与 MCP 写入。
- [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk) — Pascal MCP 服务使用的官方 TypeScript SDK，可对照工具注册、stdio 与 Streamable HTTP 的接入方式。
- [ThatOpen/engine_components](https://github.com/ThatOpen/engine_components) — 另一套浏览器 BIM 组件架构，可与 Pascal 的 Viewer/Editor 分层和 IFC 组件拆分对照。

### 相关深度文章与官方资料

- [Model Context Protocol — Transports](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) — stdio 与 Streamable HTTP 的规范边界，包括本地绑回环、Origin 校验与会话语义。
- [SQLite — Write-Ahead Logging](https://sqlite.org/wal.html) — 解释 WAL 下读写并发、单写者与检查点，是本文 SQLite 持久化取舍的背景。
