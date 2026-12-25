---
slug: tanstack-table-v9-architecture
title: TanStack Table v9 架构导读：表格状态、行模型与渲染边界
summary: 从 Feature 显式装配、原子状态所有权、惰性行模型流水线和 React 提交边界四条线索，读懂 TanStack Table v9 如何在无 UI 的前提下协调表格行为。
topics:
- open-source
tags:
- architecture
- state-machine
- typescript
- react
language: zh
status: published
access: free
published_at: 2026-12-26
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/tanstack/table
  references:
  - https://deepwiki.com/tanstack/table
  generated_at: 2026-12-25T11:20:35.666Z
---

## 核心结论

本文以 TanStack Table v9.3.8（commit `1c9b275`）为基线。它不是一个带样式的表格组件，而是一个**headless 的状态协调器**：把用户交互、状态切片、数据变换和框架渲染拆成可组合的层。

- **能力是显式声明的。** `tableFeatures` 决定哪些状态、API 和类型进入表实例；行模型工厂是独立槽位，Feature 提供状态与入口，但不自动执行客户端计算。
- **状态切片有唯一所有者。** 每个 slice 在内部 `baseAtom`、受控 `state` 和外部 `atoms` 之间按固定优先级读取；==一个 slice 最好只有一个事实来源==。
- **行模型是惰性、可回退的流水线。** 顺序固定为 core → filter → group → sort → expand → pagination；工厂缺失或 `manual*` 开启时，该阶段直接返回上一阶段。
- **渲染订阅必须等到提交之后。** React 适配器在 render 阶段暂存新 options，用 layout effect 发布捕获到的受控状态，避免废弃渲染污染订阅者。
- **对象方法共享、实例状态分离。** v9 把 Row、Column、Cell、Header 的方法放到表级原型上，只把 id、数据和缓存留在实例上，这是大表内存下降的关键。

这些边界共同支撑一个结果：表实例可以在 React、Vue、Solid、Svelte、Angular 或纯 JavaScript 中复用同一套核心，而 DOM、样式、网络、缓存和错误恢复由应用或外围库负责。

## 背景

TanStack Table 长期坚持 headless 定位：库只管理表格状态与数据处理，标记、样式、无障碍和交互外观由应用决定。v8 把大部分功能放在一个核心包里，新增能力会同时增加所有使用者的体积与运行分支。

v9 的应对方式是把能力拆成显式 Feature：核心只保留表格、列、表头、行、单元格和基础行模型；排序、过滤、分页、选择等按需注册，并各自携带状态、默认值、生命周期钩子和 API。这个改动奠定了本文后续讨论的组件边界：Feature 负责声明能力，行模型负责数据变换，适配器负责渲染调度。

下面从系统边界、组件、运行链路和设计机制四个层次展开深入分析。

## 系统全景

设想一个 2 万行的订单表：列为订单号、状态、金额；用户已经翻到第 4 页，在筛选框输入“已付款”，期望只看到匹配订单，并自动回到第 1 页。数据可能全部在浏览器，也可能来自服务端。

这个用例里同时存在三份责任：应用负责请求与渲染，表实例负责“用户想看哪些行”，**行模型**负责把当前数据折叠成可渲染结果。表库必须在不拥有 DOM、也不拥有网络的前提下，让这三份责任可组合、可替换。

```mermaid
flowchart TD
  accTitle: 表格库的分层组件与依赖方向
  subgraph App[浏览器应用]
    UI[应用渲染器]:::entry
  end
  subgraph Adapter[同进程适配器]
    USE[useTable 入口]:::core
    BIND[响应性绑定]:::core
  end
  subgraph Core[同进程 table-core]
    CT[表格构造器]:::core
    PLUG[Feature 与槽位]:::core
    STORE[(原子状态库)]:::store
    PIPE[[行模型流水线]]:::async
  end
  REQ[远程数据源]:::external
  UI --> USE
  REQ -. 提供数据 .-> UI
  USE --> BIND
  USE --> CT
  CT --> PLUG
  CT --> STORE
  PLUG --> PIPE
  STORE --> PIPE
  PIPE -->|行模型| UI
```

依赖方向从应用渲染器指向适配器，再指向 `table-core`；行模型结果反向回到渲染器。适配器与核心在同一浏览器进程内，`远程数据源` 才是跨进程边界。数据源不在调用链上，它只通过应用把数据交给表实例，这正是服务端模式能成立的前提。

| 子系统 | 主要组件与职责 | 调用方与入口 | 输入到输出 | 状态归属 | 源码位置与符号 |
| --- | --- | --- | --- | --- | --- |
| 实例装配 | `tableFeatures` 声明能力；`constructTable` 合并默认值、建立状态与 API | 适配器 `useTable`、vanilla 的 `constructTable` | `features`、`columns`、`data` 到 `Table` 实例 | `initialState`、`options`、实例级缓存 | `packages/table-core/src/core/table/constructTable.ts` 的 `constructTable`；`packages/table-core/src/helpers/tableFeatures.ts` |
| 原子状态 | `baseAtoms`、只读 `atoms`、`store` 与受控状态同步 | Feature 的 setter、适配器订阅、外部 atom | 状态更新到切片快照和订阅通知 | 每个切片一个内部 base atom，可被外部 atom 接管 | `packages/table-core/src/core/table/coreTablesFeature.utils.ts` 的 `table_syncExternalStateToBaseAtoms`、`table_publishExternalState` |
| 对象模型 | 构造 Row、Column、Header、Cell，维护表级原型与行缓存 | 行模型工厂、`getHeaderGroups`、渲染器 | 数据行与列定义到对象树 | Row 的 `original`、`subRows`、值缓存；Column 的 `columnDef` | `packages/table-core/src/core/rows/constructRow.ts`、`core/columns/constructColumn.ts`、`core/headers/buildHeaderGroups.ts` |
| 行模型 | 解析阶段、缓存工厂、生成过滤/排序/分页等 `RowModel` | `getRowModel` 与各 `get*RowModel` API | 上一阶段模型与状态到下一阶段模型 | `_rowModels` 工厂缓存；每个工厂内部 memo | `packages/table-core/src/core/row-models/coreRowModelsFeature.utils.ts`；`packages/table-core/src/features/*/create*RowModel.ts` |
| 框架适配 | 把表实例绑定到框架生命周期与订阅机制，提供渲染辅助 | 应用组件 | `TableOptions` 与 selector 到 `table.state` 和 React 节点 | React 根订阅、`RenderPhaseSource` 提交基线 | `packages/react-table/src/useTable.ts` 的 `useTable`；`Subscribe.ts`、`FlexRender.tsx` |

职责这样划分，是因为三者有不同的变化频率。Feature 集合是静态配置，状态随交互变化，行模型随数据与状态变化，DOM 则由应用决定。

合并任何两层都会引入可见代价：把行模型并进适配器，服务端模式也会被迫携带客户端计算；把状态交给渲染器，外部 atom 与受控 state 就会争夺所有权；把所有 Feature 内置，则未使用的能力也会进入 bundle。

### 设计与实践：系统边界

| 对象 | 核心设计或不变量 | 防住的具体故障 | 可迁移实践、代价与替代 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 子系统层 | 核心只协调表状态与内存中的数据变换，不接管 DOM、请求和缓存 | 把服务端排序逻辑误塞进核心，导致库与后端协议绑定 | 先画出“UI、状态、数据所有者和数据变换”四条边界；代价是多一层适配代码。更简单的替代是只做一两个 Feature 的薄封装。最小契约是“状态输入、行模型输出、订阅通知”。 | mock 一个网络层，调用 `getRowModel` 和筛选 API，断言没有网络请求；请求只能由应用侧发生。 |
| 组件层：装配 | Feature 决定 API 与状态，工厂决定是否做客户端处理 | 以为注册了 `rowSortingFeature` 就会自动排序 | 新项目可先注册空特征集，再按页面需求增量添加。代价是显式配置更多；更简单的替代是直接内置固定功能集。最小实现需保留“特征槽、行模型槽、函数表”三者的分离。 | 只注册 `rowSortingFeature` 而不注册 `sortedRowModel`，`getSortedRowModel` 应回退到上一阶段，而不是偷偷排序。 |
| 组件层：适配 | 适配器拥有订阅调度，核心只暴露原子与 store | React 渲染期发布通知导致废弃渲染覆盖新状态 | 迁移到其他框架时只替换 reactivity 绑定；代价是要实现原子、批量、提交与调度语义。更简单的替代是直接用 vanilla 的 store 绑定并手动重绘。 | 在受控状态改变但组件尚未提交时，断言订阅回调没有提前收到通知。 |

## 核心组件逐一拆解

以下源码片段均为核对后的节选或教学简化，注释为中文转译或讲解补充；删节处会标注“节选”。

### 子系统一：实例装配

#### 组件：tableFeatures 与 constructTable

`tableFeatures` 负责“声明”，`constructTable` 负责“装配”。前者几乎不产生运行时副作用，后者则固定了选项、状态、原子、store 与 Feature 钩子的先后顺序。

读图目标：看清一次建表为什么必须按这个顺序发生。

```mermaid
flowchart TD
  accTitle: 表格实例从选项到可调用 API 的构造顺序
  A([传入选项]):::entry --> B[合并默认选项]:::core
  B --> C[合并初始状态]:::core
  C --> D[(创建基础原子)]:::store
  D --> E[派生只读原子与 store]:::core
  E --> F[[运行 Feature 钩子]]:::async
  F --> G([返回 Table 实例]):::ok
```

选项必须先合并，默认初始状态才能据此计算；基础原子只能由初始状态创建；只读原子、`store` 和 Feature 钩子都在这之后。把 Feature 钩子提前，钩子可能读取一个尚未存在的状态 slice 或 API。

```ts
// packages/table-core/src/core/table/constructTable.ts · constructTable（节选）
// 非 Feature 槽位不参与 _features 装配：工厂、函数表和仅类型 meta 会被剥离
const {
  filteredRowModel, sortedRowModel, // 省略其余行模型槽位
  filterFns, sortFns, tableMeta: _tableMeta, // 省略其余函数表和类型槽位
  ...features
} = tableOptions.features

const table = {
  _features: { ...coreFeatures, ...features },
  _rowModels: {},
  baseAtoms: {},
  atoms: {},
} as unknown as Table_Internal<TFeatures, TData>

// 默认选项先合并，用户选项覆盖；Feature 可以贡献自己的默认 options
const featuresList = Object.values(table._features)
const defaultOptions = featuresList.reduce(
  (obj, feature) => Object.assign(obj, feature.getDefaultTableOptions?.(table)),
  {},
)
const mergedOptions = { ...defaultOptions, ...tableOptions }

// 初始状态先于原子；原子先于 store；store 先于 Feature 的 API 钩子
table.initialState = getInitialTableState(table._features, mergedOptions.initialState)
// 后续依次创建 baseAtoms、只读 atoms、store，再执行 initTableInstanceData 与 constructTableAPIs
```

对同一份 `constructTable`，不同模式只差“注册了哪些槽位”。`tableFeatures` 本身只是返回传入对象，真正的运行时分支发生在读取 Feature 和行模型槽位时。

| 主要用法 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 声明静态能力集 | 模块初始化时调用 `tableFeatures` | Feature 对象、行模型工厂、`filterFns` 等 | 返回同一个对象；类型层校验槽位依赖，运行时没有建表行为 |
| 建立客户端表 | `useTable` 或 `constructTable` | 携带行模型工厂的 `features`、列和数据 | 得到状态原子、API 与缓存；首次读取时才计算行模型 |
| 建立服务端表 | 保留 Feature、省略客户端工厂或设置 `manual*` | 只声明状态/API 的 `features` | 表仍能维护排序、分页状态，相关阶段回退到上一模型 |

```mermaid
flowchart TD
  accTitle: 初始化钩子的执行顺序
  N0["Feature 初始化钩子"]
  N1["initTableInstance"]
  N2["constructTableAPIs"]
  N0 -->|"先执行"| N1
  N1 -->|"再执行"| N2
```

`constructTable` 的初始化钩子是逐 Feature 执行的：先 `initTableInstanceData`，再 `constructTableAPIs`。这样后注册的 Feature 能读取前面已经写入的实例数据，同时避免把 API 构造和状态构造混成一个阶段。

#### 设计与实践：实例装配

| 对象 | 核心设计或不变量 | 防住的具体故障 | 可迁移实践、代价与替代 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 组件层：`tableFeatures` | 用类型系统把槽位与 Feature 绑定 | 声明了 `sortedRowModel` 却忘记 `rowSortingFeature` | 新插件系统可把前置条件声明在类型映射里；代价是类型体操较重。更简单的替代是运行时断言。最小契约是“槽位声明不通过则无法编译”。 | 删除 `rowSortingFeature` 保留 `sortedRowModel`，期望类型检查报错并指出缺少的 Feature。 |
| 组件层：`constructTable` | 固定“选项 → 状态 → 原子 → store → 钩子”顺序 | Feature 钩子读到未初始化的切片 | 表库或表单库都可先构造状态图，再挂载插件 API；代价是初始化路径更长。更简单的替代是直接在构造函数里完成初始化。最小实现要保留依赖顺序，而不是把所有初始化塞进构造函数。 | 在 Feature 钩子中读取另一个 Feature 的状态，期望能读到初始值而不是 `undefined`。 |
| 子系统层 | 静态能力声明与实例装配分离 | 把所有能力内置，导致 bundle 与运行分支膨胀 | 适合插件式前端基础设施；代价是调用方需要理解特性组合。更简单的替代是为单一场景写死功能集。最小实现需保留“能力清单可静态分析”。 | 统计两个不同 `features` 构建产物，确认未注册 Feature 的代码可被 tree-shaking 移除。 |

### 子系统二：原子状态与对象模型

#### 组件：原子状态层

状态层把每个表状态 slice 变成可独立读写、订阅和派生的原子。`baseAtoms` 是内部写入面，`atoms` 是只读派生面，`store` 再把所有切片合成一个快照。

```mermaid
classDiagram
  accTitle: 表状态与原子类型的组合关系
  class Table_Internal {
    +options
    +baseAtoms
    +atoms
    +store
  }
  class TableFeature {
    <<interface>>
    +getInitialState()
    +constructTableAPIs()
  }
  class Atom {
    +get()
    +set()
  }
  class ReadonlyAtom {
    +get()
    +subscribe()
  }
  class ReadonlyStore {
    +state
    +subscribe()
  }
  Table_Internal *-- Atom : baseAtoms
  Table_Internal *-- ReadonlyAtom : atoms
  Table_Internal *-- ReadonlyStore : store
  Table_Internal o-- Atom : options.atoms
  TableFeature ..> Table_Internal : 注入状态与 API
  ReadonlyAtom ..> Atom : 读取基础值
  ReadonlyStore ..> ReadonlyAtom : 汇总切片
```

图中的组合关系对应源码字段：`Table_Internal` 直接持有 `baseAtoms` 映射、`atoms` 映射和 `store`；一个 `TableFeature` 通过 `getInitialState` 与 `constructTableAPIs` 注入状态和 API。

`ReadonlyAtom` 不是简单复制 `Atom`，而是在每次读取时重新计算优先级。

```ts
// packages/table-core/src/core/table/constructTable.ts · atoms 创建（节选）
// baseAtom 保存内部可写状态，初始值来自 initialState 的对应切片
table.baseAtoms[key] = _reactivity.createWritableAtom(table.initialState[key])

// 只读 atom 每次读取时解析优先级：外部 atom > 受控 state > 内部 baseAtom
table.atoms[key] = _reactivity.createReadonlyAtom(() => {
  const externalAtom = table.options.atoms?.[key]
  const reactiveState = externalAtom
    ? externalAtom.get()
    : table.baseAtoms[key].get()

  if (externalAtom) return reactiveState

  const controlledState = table.options.state
  if (controlledState && hasOwn(controlledState, key)) {
    const value = controlledState[key]
    // 显式 undefined 回退初始值，避免受控切片把快照变成 undefined
    return value === undefined ? table.initialState[key] : value
  }
  return reactiveState
})
```

这里同时存在类型约束和运行时检查。类型上，`BaseAtoms<TFeatures>` 与 `Atoms<TFeatures>` 只映射 `TableState<TFeatures>` 的键，未注册 Feature 的 slice 不会出现在公开类型里；运行时则用 `hasOwn` 判断受控对象是否真的拥有该键。

类型不能保证外部传入的 `state` 一定合法，因此优先级冲突只能在运行时按既定顺序裁决。

| 主要用法 | 触发条件 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 内部状态 | 调用 `setSorting`、`setPagination` 等 Feature API | updater 或新值 | 写入对应 `baseAtom`，只读 `atoms` 与 `store` 按依赖更新 |
| 受控状态 | 传入 `state` 与对应的 `on*Change` | 由宿主维护的 slice 值 | 读取时受控值覆盖内部值；React 提交后同步进 `baseAtom` |
| 外部 atom | 传入 `atoms.pagination` 等 | 外部可写 atom | 外部 atom 优先；默认 Feature 更新器也优先写外部 atom |

```ts
// packages/table-core/src/core/table/coreTablesFeature.utils.ts · table_publishExternalState（节选）
export function table_publishExternalState(
  table,
  state,
  compare = (currentState, externalState) => currentState === externalState,
) {
  table._reactivity.batch(() => {
    // 受控状态先同步进 baseAtom，让原子图与派生 store 看到一致快照
    table_syncExternalStateToBaseAtoms(table, state, compare)
    // 即使 baseAtom 没变，也要递增提交版本，让只依赖 options.state 的 atom 重新求值
    table._reactivity.commit?.()
  })
}
```

这两个函数解决的是“受控状态不是响应式变量”的问题。React 的 `state` 是普通对象，只有在宿主提交后，适配器才会调用发布函数；在此之前，读取 `options.state` 的原子不会被订阅者观察到。

::warning[同一个 slice 同时放在 state 与外部 atoms 中时，外部 atom 会赢，冲突不会抛错，只会表现为更新不生效]

#### 设计与实践：原子状态

| 对象 | 核心设计或不变量 | 防住的具体故障 | 可迁移实践、代价与替代 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 组件层：原子状态 | 一个 slice 一个所有者，读取优先级固定 | 内部写与受控写互相覆盖，产生读后不一致 | 任何状态库都可先定义“可写源、只读视图、聚合快照”三层。代价是要管理发布时机。更简单的替代是单一 store 加 selector。最小契约是“读路径明确、写入只经过所有者”。 | 同一 slice 同时提供外部 atom 和受控 state，写入受控值后应仍读到外部 atom，直到外部 atom 被更新。 |

#### 组件：对象模型与核心行模型

行模型产出的不是原始对象数组，而是带 id、层级、访问器和缓存的 `Row` 对象。`RowModel` 同时保留树形视图、扁平视图和按 id 的索引，渲染器通常只读 `rows`，查找和状态计算则用另外两份视图。

```mermaid
classDiagram
  accTitle: 行模型与行、列、表头对象的关联
  class Table_Internal {
    +getRowId()
    +getCoreRowModel()
    +getHeaderGroups()
  }
  class RowModel {
    +rows
    +flatRows
    +rowsById
  }
  class Row {
    +id
    +original
    +subRows
    +getValue()
  }
  class Column {
    +id
    +accessorFn
    +getLeafColumns()
  }
  class HeaderGroup {
    +id
    +headers
  }
  Table_Internal ..> RowModel : 生成
  RowModel o-- Row : rows
  Row --> Column : 读取访问器
  Row --> Table_Internal : 关联
  Table_Internal ..> HeaderGroup : 聚合列头
```

图中 `Table_Internal ..> RowModel` 对应 `getCoreRowModel` 的生成关系，`RowModel o-- Row` 对应 `rows`、`flatRows`、`rowsById` 三份视图，`Row --> Column` 对应 `row_getValue` 查到列后调用 `accessorFn`。

`HeaderGroup` 是另一棵由列定义生成的树，`buildHeaderGroups` 会跳过不可见列并计算 `colSpan`、`rowSpan`；它和行模型共享列对象，但不共享行状态。

```ts
// packages/table-core/src/core/row-models/createCoreRowModel.ts · _createCoreRowModel（节选）
const rowModel: RowModel = {
  rows: [],
  flatRows: [],
  // null 原型字典：用户可控的 id 如 __proto__ 也只是普通键
  rowsById: makeObjectMap(),
}

rowModel.rows = accessRows(table, rowModel, data)
if (!rowModel.flatRows.length) {
  // 没有 getSubRows 时，每行都是根行，扁平视图就是根行数组的浅拷贝
  rowModel.flatRows = rowModel.rows.slice()
}
```

```mermaid
flowchart TD
  accTitle: 树形行数据如何同时生成树与扁平索引
  A([遍历原始行]):::entry --> B[构造 Row]:::core
  B --> C[(写入 rowsById)]:::store
  C --> D{有 getSubRows}:::core
  D -->|否| E[结束当前分支]:::ok
  D -->|是| F[写入 flatRows 并递归]:::async
  F --> B
```

树形模式在 `accessRows` 里递归：每构造一行先写入 `rowsById`，如果提供 `getSubRows`，再把当前行推进 `flatRows` 并递归构造子行。默认 id 是根行的位置字符串、子行的 `父id.索引`；如果自定义 `getRowId` 返回重复值，后写入的同一 id 会覆盖前一个索引项，源码没有在核心层去重或抛错。

`RowModel` 类型只保证三个字段存在；`rowsById` 的唯一性、列 id 能否被访问器解析，都要靠运行时检查。

| 主要用法 | 触发条件 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 扁平行 | 未提供 `getSubRows` | 行数组 | `rows` 与 `flatRows` 内容相同，`rowsById` 按 id 建索引 |
| 树形行 | 提供 `getSubRows` | 嵌套行数组 | `rows` 保留树形，`flatRows` 深度优先展开，`rowsById` 收录所有节点 |
| 表头分组 | 渲染前调用 `getHeaderGroups` | 列定义与可见性状态 | 按深度生成 `HeaderGroup`，占位表头保留 `colSpan`、`rowSpan` 信息 |

#### 设计与实践：对象模型

| 对象 | 核心设计或不变量 | 防住的具体故障 | 可迁移实践、代价与替代 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 组件层：对象模型 | 行对象引用原数据，行模型提供 `rows`、`flatRows`、`rowsById` | 重复 `getRowId` 导致索引后写覆盖前写；页面按 id 取错行 | 需要稳定标识时可让后端返回主键；代价是索引要保证唯一。更简单的替代是只用位置索引。最小实现需保留“树结构 + 扁平索引”两种视图。 | 构造两行并使用相同自定义 `getRowId`，断言 `rowsById` 只保留后写入的对象，进而决定是否应在开发期校验唯一性。 |

#### 设计与实践：状态与对象子系统

| 对象 | 核心设计或不变量 | 防住的具体故障 | 可迁移实践、代价与替代 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 子系统层 | 状态变化与对象构造解耦，对象共享原型、实例只存数据 | 每行复制方法闭包，数据量放大时内存爆炸 | 大表或图形对象可复用表级原型；代价是方法依赖 `this`。更简单的替代是每实例方法。最小契约是“方法在原型、可变数据在实例”。 | 构造大量行后检查 `row.getValue` 是否为同一函数引用，并确认实例上只有数据与缓存。 |

### 子系统三：行模型流水线

#### 组件：阶段解析与过滤模型

行模型把“原始数据”逐阶段变成“当前可见行”。每个阶段都接收上一阶段结果，并为下一阶段提供同样的 `RowModel` 三件套：`rows`、`flatRows`、`rowsById`。

```mermaid
flowchart TD
  accTitle: 从原始数据到最终可见行的固定阶段顺序
  A([原始 data]):::entry --> B[[核心行模型]]:::core
  B --> C[[过滤行模型]]:::core
  C --> D[[分组行模型]]:::core
  D --> E[[排序行模型]]:::core
  E --> F[[展开行模型]]:::core
  F --> G[[分页行模型]]:::core
  G --> H([最终行模型]):::ok
```

数据从左到右穿过阶段，但调用是从右向左逐级解析：`getRowModel` 先请求分页模型，分页再请求展开模型，直到核心模型。任一阶段没有注册工厂，或者对应 `manual*` 为真，就返回上一阶段的结果。

```ts
// packages/table-core/src/core/row-models/coreRowModelsFeature.utils.ts · getStageRowModel（节选）
function getStageRowModel(table, key, manualKey, previousKey) {
  const { _rowModels } = table
  // 工厂只创建一次；没有注册就保持 undefined，后面走回退
  _rowModels[key] ??= table.options.features[key]?.(table)

  // 工厂可能替换 table.options，因此必须重新读取，而不是复用上面的 options 快照
  return table.options[manualKey] || !_rowModels[key]
    ? table[previousKey]()
    : _rowModels[key]()
}
```

这个解析器把“开关”和“实现”分开了：`manualPagination` 只负责让阶段回退，不会发请求，也不会改数据；真正的请求在应用侧。工厂函数本身负责缓存与依赖比较，例如核心行模型只依赖 `table.options.data` 的引用。

```mermaid
flowchart TD
  accTitle: 过滤行模型如何比较依赖并触发页索引复位
  A([调用过滤工厂]):::entry --> B[取预过滤模型]:::core
  B --> C{过滤条件变化}:::core
  C -->|否| D[返回缓存模型]:::ok
  C -->|是| E[逐行计算匹配标记]:::core
  E --> F[生成过滤模型]:::ok
  F --> G[[调度页索引复位]]:::async
```

过滤工厂的 memo 依赖是三个引用：预过滤模型、`columnFilters`、`globalFilter`。依赖变化才重算；重算完成后的 `onAfterUpdate` 被 `skipFirstRun` 包住，因此首次读取不会误触发页复位，后续变化才通过调度器异步复位。

```ts
// packages/table-core/src/features/column-filtering/createFilteredRowModel.ts · createFilteredRowModel（节选）
return tableMemo({
  feature: 'columnFilteringFeature',
  table,
  fnName: 'table.getFilteredRowModel',
  // 任一项引用变化都会重算；预过滤模型本身也是 memo 结果
  memoDeps: () => [
    table.getPreFilteredRowModel(),
    table.atoms.columnFilters?.get(),
    table.atoms.globalFilter?.get(),
  ],
  fn: () => _createFilteredRowModel(table),
  // 首次计算只是读取，不是“变化”，不能清掉用户设置的页索引
  onAfterUpdate: skipFirstRun(() => autoResetPageIndex(table)),
})
```

例如传入 `columnFilters=[{ id: 'status', value: '已付款' }]`、且 `globalFilter` 为空时，工厂按该列的 `filterFn` 逐行计算匹配标记，返回只含“已付款”订单的 `RowModel`，并在需要时把页索引复位。

过滤阶段还有一个边界：没有任何列过滤条件且没有全局过滤时，`_createFilteredRowModel` 会清理旧标记并直接返回预过滤模型，而不是复制一份新对象。==“条件为空”是零成本旁路，不是另一条过滤分支==。

| 主要用法 | 触发条件 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 客户端过滤 | 注册过滤工厂且未开启 `manualFiltering` | 预过滤模型、列过滤与全局过滤状态 | 返回过滤后的 `RowModel`；依赖变化时触发页索引复位 |
| 手动过滤 | 开启 `manualFiltering` 或未注册工厂 | 上一阶段模型 | 原样返回预过滤模型，不执行客户端过滤 |
| 空条件旁路 | `columnFilters` 为空且没有全局过滤 | 预过滤模型 | 清理旧过滤标记后直接返回输入模型，不复制行数组 |

#### 设计与实践：行模型流水线

| 对象 | 核心设计或不变量 | 防住的具体故障 | 可迁移实践、代价与替代 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 组件层：阶段解析 | 阶段工厂可缺省，缺省即回退 | 服务端模式误用客户端分页，导致只切当前页 | 数据处理可做成“可插拔阶段”；代价是必须严格定义每阶段输入输出。更简单的替代是固定管线。最小契约是“每阶段只依赖上一阶段和本阶段状态”。 | 在 `manualPagination=true` 时调用 `getRowModel`，期望返回未分页的上一阶段模型。 |
| 组件层：过滤模型 | 依赖引用比较，空条件直接返回输入 | 每次渲染都复制大数组，或首次读取就重置页码 | 缓存派生结果时使用不可变引用；代价是调用方不能原地修改数据。更简单的替代是每次重算。最小契约是“依赖可枚举、输入不可变”。 | 原地 `push` 一条数据不改变 `data` 引用，期望行模型不重算；换成新数组后行数更新。 |
| 子系统层 | 行模型只读数据与状态，不写业务状态 | 行模型里夹带请求、重试或持久化，导致测试不可控 | 把 pipeline 当成纯变换层，副作用放到外层；代价是调用方要自己编排请求。更简单的替代是让服务端直接返回完整结果。最小契约是“给定输入，输出确定”。 | 连续调用两次 `getRowModel`，期望返回同一个缓存对象，直到任一依赖变化。 |

### 子系统四：React 适配器

#### 组件：useTable、Subscribe 与 FlexRender

React 适配器只做三件事：把 `reactReactivity()` 注入核心，把表状态投影成 React 可订阅的 `table.state`，以及把列定义中的 renderer 变成 React 节点。它不决定表格的 DOM 结构。

```mermaid
flowchart TD
  accTitle: React 适配器在渲染与提交阶段的分工
  A([组件渲染]):::entry --> B[useTable 建表]:::core
  B --> C[暂存 options]:::warn
  C --> D[selector 投影]:::ok
  D --> E[[提交布局更新]]:::async
  E --> F[发布受控状态]:::ok
  A --> G[局部订阅]:::async
  G --> B
```

`useTable` 的首次渲染用 `useState` 建表，此后每次渲染只更新 options 快照和 selector 结果。此时订阅者还不会收到通知；`layoutEffect` 在提交后把本次渲染捕获的受控状态发布出去，并让根订阅源把这次已提交的快照记为基线。

```ts
// packages/react-table/src/useTable.ts · useTable（节选）
const [{ table, rootSource }] = useState(() => {
  // 只在首次渲染建表；React 适配器把响应性绑定注入 core
  const tableInstance = constructTable({
    ...tableOptions,
    features: { coreReactivityFeature: reactReactivity(), ...tableOptions.features },
  })
  // 根订阅源只接受已提交的基线，避免渲染期读取影响通知判断
  return {
    table: tableInstance,
    rootSource: createRenderPhaseSource(tableInstance.store, shallow),
  }
})

// 渲染期只暂存 options，不向订阅者发布通知
table_setOptions(coreTable, (prev) => ({ ...prev, ...tableOptions }), {
  syncExternalState: false,
})
const controlledState = coreTable.options.state
const renderSnapshot = rootSource.get()
const state = useSelector(rootSource, selector, { compare: shallow })

useIsomorphicLayoutEffect(() => {
  // 先推进已提交基线，再发布受控状态，避免当前组件重复渲染
  rootSource.markCommitted(renderSnapshot)
  table_publishExternalState(coreTable, controlledState ?? null, shallow)
})
```

注意图中 `Subscribe` 与 `useTable` 是两条订阅路径：前者订阅 `table.store` 或单个 atom，只重渲染其子树；后者把 selector 结果放到 `table.state`，驱动当前组件。

`FlexRender` 不参与状态订阅，只负责在 cell、header、footer 三种上下文里选择正确的 renderer。

```ts
// packages/react-table/src/FlexRender.tsx · FlexRender 的 cell 分支（节选）
const cell = props.cell
const def = cell.column.columnDef
// 分组 Feature 未注册时这些方法不存在，因此按可选成员读取
const groupingCell = cell as typeof cell & {
  getIsAggregated?: () => boolean
  getIsPlaceholder?: () => boolean
}
const groupingDef = def as typeof def & { aggregatedCell?: typeof def.cell }
// 聚合单元格使用 aggregatedCell，占位单元格直接不渲染
if (groupingCell.getIsAggregated?.()) {
  return flexRender(groupingDef.aggregatedCell ?? def.cell, cell.getContext())
}
if (groupingCell.getIsPlaceholder?.()) return null
// 普通单元格把 columnDef.cell 传入上下文，兼容字符串、函数和 React 组件
return flexRender(def.cell, cell.getContext())
```

`getIsAggregated` 和 `getIsPlaceholder` 只在分组 Feature 注册后存在，因此源码用可选调用保留“未注册也能工作”的兼容性。

::principle[适配器可以知道分组能力，但核心渲染辅助不应强制依赖它]

| 主要用法 | 触发条件 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 根选择器订阅 | 调用 `useTable` 并传入 selector | 整表状态、selector 投影 | 结果写入 `table.state`，投影变化时重渲染当前组件 |
| 局部订阅 | 渲染 `table.Subscribe` 或独立 `Subscribe` | store 或单个 atom、selector | 订阅本身只重渲染其子树；根组件是否重渲染取决于它自己的 selector |
| 渲染辅助 | 渲染 header、cell、footer | 表对象、列定义中的 renderer | 返回 React 节点；不建立订阅，也不修改表状态 |

#### 设计与实践：React 适配层

| 对象 | 核心设计或不变量 | 防住的具体故障 | 可迁移实践、代价与替代 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 组件层：`useTable` | 渲染期只读、提交后发布 | 废弃的并发渲染结果覆盖已提交状态 | 自定义 Hook 或状态库接入时，先捕获本次渲染快照，再在 commit 阶段发布；代价是初始化代码更绕。更简单的替代是同步写入并接受多余渲染。最小契约是“提交前不通知”。 | 人为让一次渲染不提交，再触发正常提交，断言订阅者只看到后一次快照。 |
| 组件层：`Subscribe` 与 `FlexRender` | 订阅粒度可下沉；renderer 与状态读取解耦 | 父组件因整表状态重渲染，或 renderer 依赖隐藏的响应式读取 | 大表把订阅下沉到单元格/工具栏；代价是组件树更碎。更简单的替代是整表订阅。最小契约是“source 与 selector 明确”。 | 修改某一行选择状态，期望只有该行的 `Subscribe` 子树重渲染，表格根组件不重渲染。 |
| 子系统层 | 框架调度留在适配器，核心保持无框架假设 | 核心依赖 React 生命周期，无法复用到其他框架 | 写适配器时只实现 reactivity 绑定与渲染辅助；代价是每个框架都要实现提交语义。更简单的替代是只支持单一框架。最小契约是“原子、批量、调度、提交”。 | 用 vanilla 的 `storeReactivityBindings` 建同一张表，断言核心行模型结果与 React 版本一致。 |

## 核心运行链路

以下沿用全景图名称：`应用渲染器`、`useTable`、`表格构造器`、`原子状态库`、`行模型流水线`。先看 React 首次渲染，再看筛选触发的行模型重算，最后把服务端请求放回它应在的边界。

### 链路一：React 建表与提交

读图目标：确认表实例只创建一次，状态发布发生在宿主提交之后。

```mermaid
sequenceDiagram
  accTitle: React 首次渲染如何建表并提交受控状态
  participant UI as 应用渲染器
  participant H as useTable
  participant C as 表格构造器
  participant S as 原子状态库

  UI->>H: 传入 features 与数据
  H->>C: 注入 reactReactivity 并建表
  C->>S: 创建初始原子与 store
  C-->>H: 返回 Table 实例
  H-->>UI: 返回 table 与 state
  UI->>C: 调用 getRowModel
  C-->>UI: 返回行模型
  UI->>H: 提交后触发 layoutEffect
  H->>S: 发布受控状态与 commit
```

首次渲染中，`useTable` 把 `rootSource` 也创建一次；它包装的是 `table.store`，但订阅判断使用“已提交快照”而不是“最后一次读取”。因此同一组件刚渲染过的状态不会被自己的提交通知再次触发，其他隔离订阅者仍能在绘制前收到更新。

```ts
// packages/table-core/src/core/reactivity/renderPhaseReactivity.ts · createRenderPhaseSource（节选）
return {
  get: source.get,
  // 只有真正提交的渲染才能推进通知基线，废弃渲染的读取不改变它
  markCommitted: (snapshot) => {
    committedSnapshot = snapshot
    hasCommittedSnapshot = true
  },
  subscribe: (listener) => source.subscribe((value) => {
    // 与最后一次已提交快照相同就不通知，避免当前组件因自己的提交而重复渲染
    if (!hasCommittedSnapshot || !compare(committedSnapshot, value)) {
      listener(value)
    }
  }),
}
```

### 链路二：筛选重算、手动回退与页索引复位

读图目标：分清同步的行模型计算与异步的页索引复位，并看到手动模式在哪里截断链路。

```mermaid
sequenceDiagram
  accTitle: 筛选行模型重算如何触发页索引复位
  participant UI as 应用渲染器
  participant T as 表格构造器
  participant R as 行模型流水线
  participant F as 过滤工厂
  participant P as 原子状态库

  UI->>T: getRowModel
  T->>R: 从分页阶段逐级解析
  alt 工厂缺失或 manualFiltering
    R-->>UI: 返回上一阶段模型
  else 正常执行过滤
    R->>F: 调用 filteredRowModel
    F->>F: 比较模型与过滤状态
    F-->>R: 返回缓存或新模型
    F-)P: 异步调度页索引复位
    R-->>UI: 返回最终行模型
  end
  Note over F,P: skipFirstRun 让首次读取不触发复位
```

在正常分支里，行模型计算是同步返回的；页索引复位通过调度器延后到微任务，避免在计算过程中修改另一个状态原子。

==首次读取不触发复位==，正是为了避免挂载时清掉初始页。若工厂缺失或 `manualFiltering` 为真，解析器直接返回上一阶段，`onAfterUpdate` 根本不会触发，因此“服务端过滤”不会假装执行客户端页复位。

```mermaid
stateDiagram-v2
  accTitle: 页索引自动复位在哪些条件下发生
  [*] --> 首页
  首页 --> 非首页: 翻页
  非首页 --> 检查中: 模型更新
  检查中 --> 首页: 自动复位
  检查中 --> 非首页手动: 手动分页
  首页 --> 首页: 更新跳过
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| 首页 | `pageIndex` 已经是 0 | 直接跳过复位，避免用户的分页回调因无变化而被调用 | 可继续筛选、排序或翻页 |
| 非首页 | 用户翻到大于 0 的页 | 下一次行模型更新会进入“检查中” | 可读取当前页；等待模型变化 |
| 检查中 | 行模型重算完成，已调度微任务 | 复位是异步的，且只在 `autoResetAll`、`autoResetPageIndex` 或非手动分页允许时发生 | 不要在同一同步栈里假设页码已归零 |
| 非首页手动 | `manualPagination` 为真且没有显式开启重置 | 默认不自动复位，由应用在状态变化回调中显式归零 | 在 `onSortingChange`、`onGlobalFilterChange` 等回调里重置页索引 |

```ts
// packages/table-core/src/features/row-pagination/rowPaginationFeature.utils.ts · table_autoResetPageIndex（节选）
if (
  table.options.autoResetAll ??
  table.options.autoResetPageIndex ??
  !table.options.manualPagination
) {
  const currentPageIndex = table.atoms.pagination?.get()?.pageIndex ?? 0
  // 已在首页就不走更新器，避免无意义地触发 onPaginationChange 与二次请求
  if (currentPageIndex === 0) return
  table_resetPageIndex(table, true)
}
```

这段判断同时解释了为什么手动分页默认不复位，以及为什么首页会跳过分页回调。

### 链路三：服务端模式的请求边界

读图目标：确认网络请求不属于表实例，表只接收已经处理好的当前页数据。

```mermaid
sequenceDiagram
  accTitle: 服务端模式下谁发起请求并拥有结果
  participant UI as 应用渲染器
  participant Q as Query 层
  participant API as 服务端
  participant T as 表格构造器

  UI->>T: 修改排序或筛选状态
  UI->>Q: 用受控状态组成查询键
  Q->>API: 发送已处理请求
  API-->>Q: 返回目标页与总数
  Q-->>UI: 提供 rows 与 rowCount
  UI->>T: 传入新 data 与 manual 选项
  T-->>UI: 构造当前页行模型
```

这张图对应官方文档中“TanStack Table 不获取数据”的说明。表实例不知道 HTTP、缓存、取消或重试；这些属于应用或 Query。`manualPagination` 默认关闭自动页复位，因此应用还要在排序、筛选或页大小变化时主动把页索引归零，否则服务端会继续返回旧页。

本链路没有“核心恢复失败”的分支：`table-core` 中没有请求错误、重试或取消代码。若要把请求失败做成表行为，应由应用层捕获错误、保留旧数据或展示错误态，再把结果作为新的 `data` 交给表。

```tsx
// 官方 Client-Side vs Server-Side Guide 的服务端示例（节选并简化）
const table = useTable({
  features, columns,
  data: query.data?.rows ?? [], // 表只接收目标页，不负责 fetch
  rowCount: query.data?.rowCount,
  state: { sorting, globalFilter, pagination },
  // manual 标志只让对应阶段回退，不会发请求
  manualFiltering: true, manualSorting: true, manualPagination: true,
  onSortingChange: (updater) => {
    setSorting(updater)
    // 排序变化后由应用明确把页索引归零，避免继续请求旧页
    setPagination((previous) => ({ ...previous, pageIndex: 0 }))
  },
  onGlobalFilterChange: (updater) => {
    setGlobalFilter(updater)
    setPagination((previous) => ({ ...previous, pageIndex: 0 }))
  },
  onPaginationChange: setPagination,
})
```

## 关键机制与设计取舍

### 机制：Feature 显式装配与类型守卫

读图目标：看清一个 `tableFeatures` 对象里，哪些键变成运行时 Feature，哪些键留作惰性工厂或函数表。

```mermaid
flowchart TD
  accTitle: tableFeatures 对象中的槽位如何分流
  A([特性声明对象]):::entry --> B{槽位类型}:::core
  B -->|特性| C[进入 _features]:::ok
  B -->|行模型| D[留在 options]:::warn
  B -->|函数表| E[进入 _rowModelFns]:::async
  C --> F[注入状态与 API]:::core
  D --> G[阶段解析时调用]:::async
  E --> G
```

Feature 是“状态与行为的声明”，行模型是“数据的变换实现”，函数表则只是按名字查找的过滤、排序或聚合实现。`tableFeatures` 在运行时只做类型推断与校验，真正拆分发生在 `constructTable`。

在 `constructTable` 里，Feature 被并入 `_features`，行模型槽位留在 `options.features` 等待工厂调用。

```ts
// packages/table-core/src/types/TableFeatures.ts · ValidateFeatureSlots（节选）
// 槽位键映射到它依赖的 Feature 名；缺失依赖时把属性类型变成错误字符串
export type ValidateFeatureSlots<TFeatures extends TableFeatures> = {
  [K in keyof TFeatures as K extends keyof FeatureSlotPrereqs ? K : never]:
    K extends keyof FeatureSlotPrereqs
      ? [Extract<FeatureSlotPrereqs[K], keyof TFeatures>] extends [never]
        ? `Error: '${K & string}' requires '${FeatureSlotPrereqs[K] & string}' to be included in this table's features.`
        : TFeatures[K]
      : never
}
```

这是类型层约束，不是运行时校验。`tableFeatures` 不会扫描对象并抛出“缺少 Feature”，它依赖 TypeScript 在调用点拒绝错误对象；如果绕过类型检查，运行时只会按槽位是否存在正常工作或回退。

::warning[在 JavaScript 或类型断言里漏注册 Feature，API 不会补出来，行模型工厂也可能被静默跳过]

### 机制：状态所有权与受控状态发布

读图目标：当同一个 slice 有多个潜在来源时，读取与写入分别落到哪里。

```mermaid
flowchart TD
  accTitle: 状态切片读取优先级的决策路径
  A([读取状态切片]):::entry --> B{外部原子存在}:::core
  B -->|是| C[返回外部原子值]:::ok
  B -->|否| D{受控 state 存在}:::core
  D -->|是| E[返回受控值]:::warn
  D -->|否| F[返回基础原子]:::ok
  E --> G[提交后同步基础原子]:::async
```

`atoms[key]` 的计算函数先看外部 atom，再看 `options.state` 是否拥有该键，最后回退到 `baseAtom`。

**受控状态**的覆盖发生在读取阶段，而不是靠改写内部原子实现。因此“外部 atom 接管所有权”是读取路径直接绕过内部值；受控状态则会被同步进 `baseAtom`，让依赖它的其他计算看到同一个快照。

```ts
// packages/table-core/src/core/table/coreTablesFeature.utils.ts · table_syncExternalStateToBaseAtoms（节选）
const state = capturedState === undefined ? table.options.state : capturedState

table._reactivity.batch(() => {
  if (!state) return
  for (const key in state) {
    const baseAtom = table.baseAtoms[key]
    if (!baseAtom) continue // 非表状态切片不处理，避免污染原子图
    const rawExternalState = state[key]
    // 显式 undefined 回退 initialState，保证必需快照切片不缺失
    const externalState = rawExternalState === undefined
      ? table.initialState[key]
      : rawExternalState
    const currentState = table._reactivity.untrack(() => baseAtom.get())
    if (!compare(currentState, externalState)) {
      baseAtom.set(() => externalState)
    }
  }
})
```

| 所有权来源 | 写入入口 | 读取规则 | 重置行为 |
| --- | --- | --- | --- |
| 内部 `baseAtom` | Feature 的 setter 或直接写 base atom | 没有外部 atom、没有受控键时读取 | `table.reset()` 批量回到 `initialState` |
| 受控 `options.state` | 宿主回调 `on[State]Change` | 拥有该键时覆盖 base 值；`undefined` 回退初始值 | 需要宿主自己重置，或调用 Feature 的重置 API |
| 外部 `options.atoms` | 外部可写 atom | 永远优先于受控值与 base 值 | 默认 Feature 更新器会写外部 atom；核心 `table.reset()` 只重置 base |

```mermaid
flowchart TD
  accTitle: slice 改后无反应时的排查顺序
  N0["slice 改了没反应"]
  N1["外部 atom 或受控 state"]
  N2["onChange 交回宿主"]
  N3["宿主"]
  N0 -->|"先看是否接管"| N1
  N1 -->|"再看是否交回"| N2
  N2 -->|"交回更新"| N3
```

这张表也是排障依据：如果某个 slice “改了没反应”，先看它是否被外部 atom 或受控 state 接管，再看对应 `on*Change` 是否把更新交回宿主。优先级是设计选择，不是异常。

### 机制：行模型惰性流水线与手动回退

读图目标：一次 `getRowModel` 调用何时复用缓存、何时回退上一阶段、何时真正重算。

```mermaid
flowchart TD
  accTitle: 行模型阶段解析与缓存复用
  A([getRowModel 调用]):::entry --> B{阶段工厂已注册}:::core
  B -->|否| C[回退上一阶段]:::warn
  B -->|是| D{manual 标志}:::core
  D -->|是| C
  D -->|否| E[调用阶段工厂]:::ok
  E --> F{依赖是否变化}:::core
  F -->|是| G[重算行模型]:::ok
  F -->|否| H[返回缓存结果]:::ok
  C --> H
```

解析器先确保工厂函数存在，再检查手动标志；只有两者都允许，才调用工厂。工厂内部再用 memo 比较依赖：核心模型看 `data` 引用，过滤模型看预过滤模型与两个过滤状态。两个层次都以引用相等为默认判断，所以“数据内容变了但引用没变”不会触发重算。

```ts
// packages/table-core/src/core/row-models/createCoreRowModel.ts · createCoreRowModel（节选）
return tableMemo({
  feature: 'coreRowModelsFeature',
  table,
  fnName: 'table.getCoreRowModel',
  // 只把 data 当依赖：稳定引用是缓存命中的前提
  memoDeps: () => [table.options.data],
  fn: () => _createCoreRowModel(table, table.options.data),
  // 核心数据变化后，按各 Feature 自己的规则重置扩展、页索引、排序和单元格选择
  onAfterUpdate: skipFirstRun(() => {
    autoResetExpanded(table)
    autoResetPageIndex(table)
    autoResetSorting(table)
    autoResetCellSelection(table)
  }),
})
```

`skipFirstRun` 的存在解释了为什么“首次读取不能执行 reset”：用户可能在 `initialState` 里设置了第 3 页或已排序状态，第一次渲染只是把模型算出来，并不是一次数据变化。删除这层保护，挂载时就会把这些初始状态清掉。

### 机制：共享原型与动态 API

读图目标：理解为什么 Row 的方法能共享，而每个 Row 的数据仍然独立。

```mermaid
flowchart TD
  accTitle: 行实例如何复用表级原型与独立数据
  A([构造行实例]):::entry --> B{表级原型已存在}:::core
  B -->|否| C[按 Feature 建原型]:::core
  B -->|是| D[复用已有原型]:::ok
  C --> D
  D --> E[只写实例字段与缓存]:::ok
  E --> F([返回轻量对象]):::ok
```

v8 把方法和闭包直接写到每个 Row、Cell 上；行数达到百万级时，重复的函数对象和闭包作用域会显著放大内存。

v9 改为**共享原型**：每个表构造一次原型，Feature 通过 `assignRowPrototype`、`assignColumnPrototype` 等钩子把方法挂到原型上，实例只写 id、原始数据、子行和缓存。

```ts
// packages/table-core/src/utils.ts · assignPrototypeAPIs（节选）
prototype[fnKey] = function (this: any, depArgs?: any) {
  const memoKey = `_memo_${fnKey}`
  // 首次调用才为当前实例创建 memo；方法代码本身由所有实例共享
  if (!this[memoKey]) {
    const self = this
    this[memoKey] = instanceMemo(self, fn, memoDeps)
  }
  return this[memoKey](depArgs)
}
```

代价是方法依赖调用时的 `this`。官方在 v9 性能文章中明确记录了这一 breaking change：`const { getValue } = row` 之后单独调用会丢失接收者；方法也不再是对象自有属性，浅拷贝或展开对象不会复制方法。

::warning[把 row.getValue 解构出来单独调用会丢失 this，在严格模式下直接报错]

## 实践建议与设计启示

### 最小接入：从特性声明到渲染

读图目标：把最小接入拆成依赖明确的三步：先装包，再声明能力与数据，最后把表实例接到 React 渲染。

```mermaid
flowchart TD
  accTitle: 最小 React 表格接入步骤
  A([安装依赖]):::entry --> B[定义 features]:::core
  B --> C[定义 columns 与稳定 data]:::core
  C --> D[调用 useTable]:::core
  D --> E[渲染 header 与 row]:::ok
```

`features`、`columns` 尽量定义在组件外，`data` 保持稳定引用。最小可运行版本如下，省略了样式、工具栏和错误态，只保留当前数据、过滤、分页与渲染主路径。

```tsx
// 基于官方 React Quick Start 与 Features 指南整理（节选并简化）
import { columnFilteringFeature, createFilteredRowModel, filterFn_includesString, tableFeatures, useTable } from '@tanstack/react-table'
import { rowPaginationFeature, createPaginatedRowModel } from '@tanstack/react-table'
import type { ColumnDef } from '@tanstack/react-table'

type Order = { id: string; status: string }
const features = tableFeatures({
  columnFilteringFeature, rowPaginationFeature,
  filteredRowModel: createFilteredRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  filterFns: { includesString: filterFn_includesString },
})
const columns: Array<ColumnDef<typeof features, Order>> = [
  { accessorKey: 'id', header: '订单号' },
  { accessorKey: 'status', header: '状态', filterFn: 'includesString' },
]
// 模块级常量或来自 Query 的稳定引用，避免每次渲染生成新数组
const data: Array<Order> = [{ id: 'A-1001', status: '已付款' }, { id: 'A-1002', status: '待付款' }]

export function OrderTable() {
  const table = useTable({ features, columns, data })
  return (
    <table><tbody>
      {table.getRowModel().rows.map((row) => (
        <tr key={row.id}>
          {row.getAllCells().map((cell) => <td key={cell.id}><table.FlexRender cell={cell} /></td>)}
        </tr>
      ))}
    </tbody></table>
  )
}
```

实际页面还需要渲染 `table.getHeaderGroups()`，并在筛选框里调用 `table.setColumnFilters([{ id: 'status', value: '已付款' }])`。注册了 `filteredRowModel` 与 `filterFn` 后，过滤状态变化会重算行模型并触发页索引复位。

### 部署边界：库在应用进程内，不在独立服务里

```mermaid
flowchart TD
  accTitle: TanStack Table 在浏览器与服务端之间的运行边界
  subgraph Browser[浏览器进程]
    UI[表格渲染器]:::entry
    TBL[Table 实例]:::core
    ATOM[(原子状态)]:::store
    Q[Query 缓存]:::external
  end
  subgraph Server[服务端进程]
    API[业务接口]:::external
  end
  UI --> TBL
  TBL --> ATOM
  Q --> API
  API -. 返回目标行 .-> Q
  Q -. 提供 data .-> UI
```

Table 实例是位于浏览器进程内的库代码，不连接数据库、不监听端口，也没有服务端部署单元。服务端只通过应用或 Query 返回数据；如果启用虚拟滚动，虚拟化由 TanStack Virtual 承担，仍然不是 Table 核心的职责。

### 选型：客户端处理还是服务端处理

```mermaid
flowchart TD
  accTitle: 选择客户端或服务端行处理
  A([准备接入表格]):::entry --> B{数据已全量在浏览器}:::core
  B -->|是| C[注册客户端行模型]:::ok
  B -->|否| D[保留 Feature 状态]:::warn
  D --> E[服务端执行排序筛选]:::external
  E --> F[传回目标页数据]:::ok
  C --> G([读取 getRowModel]):::ok
  F --> G
```

选择客户端处理的条件是数据已经完整、可承载地到达浏览器，且交互需要即时反馈；选择服务端处理的条件是查询、权限、聚合或数据新鲜度必须由后端控制。==手动标志只让阶段回退，不发起请求==；服务端已经分页后，再在客户端对当前页排序只会排当前页，不能代表全量结果。

| 场景 | 保留什么 | 调整什么 | 验证点 |
| --- | --- | --- | --- |
| 客户端模式 | Feature 状态、API、客户端工厂 | 让行模型工厂完成过滤/排序/分页 | 筛选后页索引自动回到 0，行数等于匹配数 |
| 服务端模式 | Feature 状态与 API；`manual*` 标志 | 省略客户端行模型或让 `manual*` 回退；请求由应用/Query 发起 | 表不发起请求；服务端返回目标页后 `getRowModel` 不二次切片 |
| 混合范围 | 仅对当前页或当前分组做局部操作 | 明确 UI 上的“当前页内排序”等范围 | 局部结果的排序不声称覆盖全量数据 |

### 排障：先分症状，再检查输入与所有权

```mermaid
flowchart TD
  accTitle: 表格异常症状到下一步检查
  A([出现异常症状]):::entry --> B{症状类型}:::core
  B -->|不刷新| C{data 引用已变}:::core
  C -->|否| D[换新引用再算]:::ok
  C -->|是| E[检查订阅与提交]:::warn
  B -->|API 缺失| F[补注册 Feature]:::ok
  B -->|页数异常| G[检查 manual 标志]:::warn
```

| 可观察症状 | 第一项检查 | 下一步 | 预期结果 |
| --- | --- | --- | --- |
| 数据已变，表格仍是旧行 | `data` 是否换了引用 | 不可变更新，或让 Query 返回新数组 | 核心行模型重算，行数更新 |
| 调用 `setSorting` 报不存在 | `features` 是否注册 `rowSortingFeature` | 注册 Feature；需要客户端排序时再注册 `sortedRowModel` | API 出现，排序状态可读写 |
| 服务端分页总显示整页或空页 | 是否设置 `manualPagination`，是否仍注册分页工厂 | 服务端模式省略工厂或开启 manual；在状态回调中复位页索引 | 当前页来自服务端，页码变化只触发一次预期请求 |
| 筛选后仍停在第 4 页 | 是否 `manualFiltering`，是否跳过自动复位 | 客户端模式保留过滤工厂；手动模式在筛选回调中归零 | 筛选后显示第 1 页匹配结果 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 能力集合在编译期确定，避免把未用功能打进产物 | 把“能力声明”与“实现工厂”分开，前置条件显式化 | 新插件注册表可以改成运行时注册，但仍要保留依赖检查 | 对缺少前置能力的声明做负向编译测试；检查构建产物的 tree-shaking |
| 状态 slice 可能由内部、表单或外部 store 拥有 | 每个 slice 单一所有者，读取优先级固定，写入走所有者 | 新框架要用自己的订阅原语实现 `createWritableAtom`、`batch` 与提交信号 | 同一 slice 同时提供受控值和外部 atom，验证外部优先；再撤销外部 atom，验证受控值生效 |
| 行模型需要按需计算，且服务端模式要能跳过 | 阶段化纯变换 + 依赖引用 + 明确的回退规则 | Worker 或服务端场景要把序列化边界和错误处理放到工厂外 | 原地修改输入不触发重算；替换引用后只重算受影响阶段 |
| 大表对象数量多，方法不应每实例复制 | 方法共享、数据实例化，缓存按实例懒创建 | 迁移到类或其他语言时要避免把闭包、方法绑定重新塞回每个实例 | 构造 N 个对象后比较方法引用是否一致；确认解构方法调用失败或需显式绑定 |

## 参考来源

### 相关高星 GitHub 仓库

- [TanStack/store](https://github.com/TanStack/store)：原子状态、派生与批量更新的基础库，适合对照本文的 `baseAtoms`、只读 `atoms` 和 `store`。
- [TanStack/query](https://github.com/TanStack/query)：服务端请求、缓存与失效协调器，可帮助理解为什么 Table 把请求和错误恢复留在外部。
- [TanStack/virtual](https://github.com/TanStack/virtual)：与 Table 互补的虚拟化库，适合理解大表渲染压力如何从行模型转移到视口渲染。

### 相关深度文章与官方资料

- [Features Guide](https://tanstack.com/table/latest/docs/guide/features)：解释 v9 的 Feature 显式注册、bundle 取舍以及 Feature、行模型与函数表的分工。
- [Row Models Guide](https://tanstack.com/table/latest/docs/guide/row-models)：给出阶段顺序、回退规则、行模型三件套和自定义工厂的官方约定。
- [Table State (React) Guide](https://tanstack.com/table/latest/docs/framework/react/guide/table-state)：说明 `baseAtoms`、`atoms`、`store` 的区别，以及受控状态与外部 atom 的所有权建议。
- [Client-Side vs Server-Side Guide](https://tanstack.com/table/latest/docs/guide/client-side-vs-server-side)：解释 `manual*` 的真实含义、为什么没有内置服务端行模型，以及手动分页下的重置责任。
- [React Quick Start](https://tanstack.com/table/latest/docs/framework/react/quick-start)：最小 `useTable` 接入与注册第一个 Feature 的官方示例，可用于核对本文的实践代码。
- [How an Underrated Refactor Saved 90% Memory Usage](https://tanstack.com/blog/tanstack-table-v9-memory-performance)：v9 共享原型重构的官方复盘，包含内存基准、方法解构失效等边界说明。
