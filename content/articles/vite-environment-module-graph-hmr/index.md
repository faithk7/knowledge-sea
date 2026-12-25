---
slug: vite-environment-module-graph-hmr
title: Vite 源码架构：环境级模块图、失效时间戳与热更新边界
summary: 沿着一次 src/main.ts 修改，拆解 Vite 的配置插件装配、DevEnvironment、模块图缓存、依赖预构建、HMR 传播与 Builder 构建，并给出可迁移的最小实现契约。
topics:
- open-source
tags:
- architecture
- runtime
- typescript
- state-machine
language: zh
status: published
access: free
published_at: 2026-12-25T05:03:53Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/vitejs/vite
  references:
  - https://deepwiki.com/vitejs/vite
  generated_at: 2026-12-25T05:09:26.296Z
---

## 核心结论

- Vite 的开发服务器不是单个 HTTP handler，而是按 **环境** 组织的运行时：每个 `DevEnvironment` 拥有自己的插件容器、模块图、热通道与依赖优化器。==模块图与插件管线不是全局共享状态==。
- 浏览器请求的缓存正确性不只靠“先查缓存”。`transformRequest` 会合并同 URL 的 pending 请求，并用请求开始时间与 `lastInvalidationTimestamp` 比较，阻止旧结果覆盖新缓存。
- HMR 先在环境模块图上寻找“可接受的模块边界”。能找到边界就发送 `update`，找不到、遇到 HTML 入口或模块被销毁时才退回 `full-reload`。
- 依赖优化器把“发现新依赖”当成一次可回滚的批处理：先登记 `discovered`，防抖重跑；产物不兼容时提交元数据、失效模块图并整页刷新；失败时清空发现项，等待下次发现。
- 生产构建走另一条路径：`ViteBuilder` 为每个环境准备构建配置，`buildEnvironment` 调用 Rolldown 执行 `write` 或 `generate`，并在 `finally` 中关闭 bundle。

## 背景

Vite 把开发期和构建期拆成两条路径。开发期让浏览器通过原生 ESM 按需请求源码，由 Node 进程完成解析、转换与热更新；构建期把入口与环境配置交给打包器，生成可部署产物。Vite 8 的官方发布说明确认，构建与依赖预构建已经统一到 Rust 实现的 [Rolldown](https://rolldown.rs/)。

```mermaid
classDiagram
  accTitle: 版本与稳定性边界
  class N0["Vite 8.5.0-beta.0"]
  class N1["Environment API"]
  class N2["release candidate"]
  class N3["builder 选项"]
  class N4["实验标记"]
  class N5["稳定承诺"]
  N0 ..> N1 : 涉及
  N1 ..> N2 : 官方文档标记
  N0 ..> N3 : 涉及
  N3 ..> N4 : 部分选项带
  N2 ..> N5 : 尚不能视为
  N4 ..> N5 : 尚不能视为
```

本文依据 `vitejs/vite` 主线提交 `744c1c3`，当前包版本为 `8.5.0-beta.0`。重点放在影响行为的边界：请求如何失效、HMR 何时能局部更新、优化器何时刷新、构建环境如何隔离。Environment API 在官方文档中仍标为 release candidate，部分 builder 选项也带实验标记，不能把它们当作已经冻结的稳定承诺。

## 系统全景

先看一个真实用例：浏览器已经打开应用，页面加载过 `src/main.ts` 和 CSS；开发者保存 `src/main.ts`，其中导入了一个新的 CommonJS 依赖；浏览器还持有旧模块的 HTTP 缓存，HMR 客户端保持 WebSocket 连接。

这个用例同时受三类约束。第一，浏览器只有 URL，服务端必须把它解析成模块 ID，并保留导入关系。第二，转换可能并发发生，文件也可能在处理期间被修改，缓存不能写入过期结果。第三，依赖集合变化可能让已生成的预构建产物失效，此时局部 HMR 不够安全，必须整页刷新。

```mermaid
flowchart TD
  accTitle: Vite 开发与构建的进程和组件边界
  subgraph Entry[入口与配置]
    CLI([CLI 与 JS API]):::entry
  end
  subgraph Node[Node 进程]
    subgraph Dev[开发服务器]
      HTTP[HTTP 中间件]:::core
      ENV[环境与模块图]:::core
      OPT[(依赖优化器缓存)]:::store
    end
    subgraph Build[生产构建]
      BLD[Builder]:::core
      RD[Rolldown]:::external
    end
  end
  subgraph Runtime[外部运行时]
    BROWSER[浏览器]:::external
    SSR[SSR 运行时]:::external
  end
  CLI --> HTTP
  HTTP --> ENV
  ENV --> OPT
  CLI --> BLD
  BLD --> RD
  BROWSER <-->|HTTP 与 WS| HTTP
  SSR <-->|fetchModule| ENV
```

图中只有 `浏览器`、`SSR 运行时`、`Rolldown` 位于 Vite 的 Node 进程之外；浏览器通过 HTTP 取模块、通过 WebSocket 收热更新，SSR 默认可以与 Vite 同进程，也可以经自定义 transport 调用 `fetchModule`。优化器把预构建产物与 metadata 写到 `cacheDir`，模块图、pending 请求和 HMR 时间戳则留在内存中。`Builder` 不在 HTTP 链路上，它只负责把环境配置交给 Rolldown。

| 能力 | 核心组件 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 启动与生命周期 | `_createServer` | CLI、JS API | `InlineConfig` 到 `ViteDevServer` | server、环境集合、watcher | `packages/vite/src/node/server/index.ts` |
| 配置与插件装配 | `resolveConfig`、`resolvePlugins` | CLI、server、builder | 用户配置到 `ResolvedConfig` 与环境插件 | resolved config、插件列表 | `config.ts`、`plugins/index.ts`、`plugin.ts` |
| 请求接入 | `transformMiddleware` | 浏览器 | URL 到模块响应、304 或 504 | HTTP 响应与缓存头 | `server/middlewares/transform.ts` |
| 转换与缓存 | `DevEnvironment`、`EnvironmentModuleGraph` | 中间件、Module Runner | URL 到 `TransformResult` | 每环境模块节点、pending map | `server/environment.ts`、`transformRequest.ts`、`moduleGraph.ts` |
| 依赖优化 | `DepsOptimizer` | 环境初始化、导入分析 | 裸导入到预构建产物与 metadata | `cacheDir` 与内存 metadata | `node/optimizer/` |
| 热更新 | `handleHMRUpdate`、`updateModules` | watcher | 文件事件到 `update` 或 `full-reload` | 模块图节点、客户端状态 | `server/hmr.ts` |
| 生产构建 | `ViteBuilder`、`BuildEnvironment` | CLI、插件 | 环境配置到 Rolldown 输出 | outDir、bundle 生命周期 | `node/build.ts` |

职责划分的核心依据是“谁拥有可变状态”。模块图属于环境，所以不同运行目标不会互相污染缓存；HTTP 属于接入层，所以 middleware mode 可以把请求入口让给宿主；优化器拥有磁盘缓存，所以它能独立完成预构建、哈希比较和刷新决策。把这些边界合并，会直接制造下面这些故障。

| 如果合并边界 | 直接后果 | 保留边界的收益 |
| --- | --- | --- |
| 所有环境共享一张模块图 | client 与 SSR 的解析条件、插件和导入分析结果不同，同一文件会写错缓存 | 每环境独立解析，跨环境只共享明确允许的配置 |
| 把 HTTP 与转换逻辑合成一个函数 | middleware mode、宿主服务器、WS 升级和错误状态码都被绑死 | 接入层可替换，转换管线仍可被 SSR runner 复用 |
| 优化器缓存与源码转换缓存共用失效规则 | 依赖产物变化会无差别清空源码模块，或源码变化误伤依赖缓存 | 磁盘预构建与内存转换各自失效 |
| 开发与构建共享插件实例 | 开发插件面向多环境并发，构建插件通常假设一次只处理一个 bundle | 构建默认重新解析环境配置，显式 opt-in 才共享 |

```mermaid
flowchart TD
  accTitle: 如何决定组件边界
  N0["状态所有权"]
  N1["组件边界"]
  N0 -->|"先确定后再决定"| N1
```

::principle[先确定状态所有权，再决定组件边界]

### 设计与实践：系统边界

- **核心设计**：`ViteDevServer` 负责编排，`DevEnvironment` 负责运行目标，`Builder` 负责产物生成；三者共享配置类型，但不共享“正在处理的状态”。
- **必须保持**：server 级的 `moduleGraph`、`pluginContainer` 只是兼容门面，真实状态在具体环境内；新代码不应把兼容门面当数据源。
- **迁移实践**：当系统同时服务浏览器、SSR、测试运行时，先按“执行目标”切分模块图与缓存。代价是插件初始化和内存增加；如果只有单一运行时，用 runtime 字段打标签更简单。最小契约是“缓存键包含 runtime 与版本”，边界测试是让同一模块 ID 在 client 与 server 各转换一次，确认缓存不互相命中。

## 核心组件逐一拆解

下面按子系统和组件展开。每个组件先给出职责与用法，再看图理解数据如何流动，最后用源码片段核对关键不变量。组件级的“设计与实践”放在每节末尾，子系统级的收束放在各组最后。

### 子系统一：配置与插件接入

#### 组件：配置解析与插件装配

```mermaid
flowchart TD
  accTitle: 配置如何归一化并生成插件列表
  N0["CLI 参数"]
  N1["配置文件"]
  N2["模式"]
  N3["环境变量"]
  N4["ResolvedConfig"]
  N5["内建插件"]
  N6["用户插件 pre/normal/post"]
  N7["最终插件列表"]
  N0 -->|"归一化"| N4
  N1 -->|"归一化"| N4
  N2 -->|"归一化"| N4
  N3 -->|"归一化"| N4
  N4 -->|"resolvePlugins 先组装"| N5
  N4 -->|"resolvePlugins 分组"| N6
  N5 -->|"configResolved 后"| N7
  N6 -->|"applyToEnvironment"| N7
```

配置层把 CLI 参数、配置文件、模式和环境变量归一化成 `ResolvedConfig`，并把用户插件与内建插件排成一条确定的流水线。`resolveConfig` 接收 `command: 'serve' | 'build'`；`resolvePlugins` 先组装内建插件，再把用户插件按 `enforce` 分成 pre、normal、post 三段；`configResolved` 跑完后，才按环境调用 `applyToEnvironment` 生成最终插件列表。

```mermaid
flowchart TD
  accTitle: 配置到环境插件容器的装配路径
  A([InlineConfig]):::entry --> B[resolveConfig]:::core
  B --> C[resolvePlugins]:::core
  C --> D[按钩子排序]:::core
  D --> E{按环境过滤}:::core
  E -->|保留| F[环境插件列表]:::ok
  E -->|返回新插件| F
  E -->|剔除| G[不加载]:::warn
  F --> H[[创建插件容器]]:::core
```

图中的 `resolveConfig` 不直接执行转换，它只产出配置与插件集合；真正的“按环境过滤”发生在 `configResolved` 之后。`applyToEnvironment` 返回 `true` 时保留原插件，返回 `false` 时剔除，返回新插件对象时用新对象替换原插件。这个顺序让框架可以先修改 resolved config，再决定哪些插件进入哪个环境，而不是在配置解析中途猜测环境。

| 用法 | 入口 | 输入到输出 | 失败或回退 |
| --- | --- | --- | --- |
| 启动开发服务器 | `createServer` 到 `resolveConfig(serve)` | inline config 到 serve 配置与环境插件 | 配置加载失败时启动中止，CLI 记录错误 |
| 启动多环境构建 | `createBuilder` 到 `resolveConfigToBuild` | build 配置到 builder 与各环境配置 | 环境配置解析失败时构建创建失败 |
| 按环境裁剪插件 | `resolveEnvironmentPlugins` | 环境对象到最终插件数组 | 返回插件中带 Vite 专用钩子时发出告警并忽略这些钩子 |

`resolvePlugins` 中内建插件的位置就是行为契约的一部分：解析器必须早于普通用户插件，`importAnalysisPlugin` 必须接近最后，才能看到最终导入并改写模块图。下面只保留决定相对顺序的片段；省略号代表被裁掉的内建插件。

```ts
// 节选：packages/vite/src/node/plugins/index.ts 的 resolvePlugins
// 注释为讲解补充；省略号处是其他内建插件
return [
  optimizedDepsPlugin(),
  preAliasPlugin(config),
  // ...别名等解析前插件
  ...prePlugins,
  // ...解析、CSS、资源等内建插件
  ...normalPlugins,
  definePlugin(config),
  cssPostPlugin(config),
  buildHtmlPlugin(config),
  ...postPlugins,
  // ...构建期插件
  clientInjectionsPlugin(config),
  importAnalysisPlugin(config),
].filter(Boolean)
```

```mermaid
flowchart TD
  accTitle: 插件执行顺序如何覆盖转换过程
  N0["用户 pre 插件"]
  N1["解析器改写 ID"]
  N2["normal 插件"]
  N3["post 插件"]
  N4["importAnalysisPlugin"]
  N5["importedModules"]
  N6["acceptedHmrDeps"]
  N0 -->|"先于解析器改写"| N1
  N1 -->|"大多数转换之后"| N2
  N2 -->|"靠近导入分析"| N3
  N3 -->|"末尾读取全部转换结果"| N4
  N4 -->|"写回"| N5
  N4 -->|"写回"| N6
```

这段代码保障的是一条可预测的覆盖关系：用户 `pre` 插件能先于解析器改写 ID，`normal` 插件在大多数转换之后工作，`post` 插件靠近导入分析但不越过它。`importAnalysisPlugin` 放在末尾，是因为它要读取前面所有转换的结果并写回 `importedModules`、`acceptedHmrDeps` 等模块图字段。

**设计与实践**

- **核心设计**：把“插件执行顺序”拆成“内建锚点 + 用户 enforce 排序”两层，既保留稳定位置，也给扩展留入口。
- **必须保持**：同一钩子内的相对顺序必须稳定；`importAnalysisPlugin` 必须能看到最终代码；环境过滤必须发生在 `configResolved` 之后。
- **迁移实践**：若你的工具也有核心流程和用户扩展，保留“固定锚点 + 每钩子三段排序”的契约。代价是排查顺序问题更难；简单场景直接用显式数组即可。边界测试是注册两个 `enforce: 'pre'` 插件，确认它们按注册顺序执行，且都早于解析器。

#### 组件：开发服务器与 HTTP 中间件

```mermaid
classDiagram
  accTitle: ViteDevServer 如何组装与选择入口
  class N0["_createServer"]
  class N1["配置与环境"]
  class N2["watcher"]
  class N3["WebSocket"]
  class N4["Connect 中间件"]
  class N5["ViteDevServer"]
  class N6["HTTP 服务"]
  class N7["宿主框架"]
  N0 ..> N1 : 读取
  N0 ..> N2 : 接入
  N0 ..> N3 : 接入
  N0 ..> N4 : 挂载
  N0 ..> N5 : 组装
  N0 ..> N6 : 正常模式创建
  N7 ..> N5 : middleware mode 接管
```

`_createServer` 把配置、环境、watcher、WebSocket 与 Connect 中间件组装成一个长期运行的 `ViteDevServer`。它解决的不是“如何转换一个文件”，而是“多个入口、多个环境、多个生命周期事件如何共享同一个服务对象”。正常模式下 Vite 自己创建 HTTP 服务；middleware mode 下 `httpServer` 可以为 `null`，由宿主框架接管请求入口。

```mermaid
flowchart TD
  accTitle: 开发服务器中间件的请求顺序
  A([HTTP 请求]):::entry --> B[安全与用户中间件]:::core
  B --> C[代理与公共资源]:::core
  C --> D{需要转换}:::core
  D -->|是| E[transformMiddleware]:::core
  D -->|否| F[静态文件与 HTML]:::core
  E --> G[错误处理]:::warn
  F --> G
```

图里的顺序不是随意排列的。安全校验和 `configureServer` 用户钩子先运行，代理与 `base` 处理随后，`public` 文件在转换前直接返回，`transformMiddleware` 只处理需要转换的模块请求，HTML fallback 与 `indexHtmlMiddleware` 位于其后，最后才是 404 与错误收口。这个顺序解释了为什么在 `configureServer` 中直接 `use` 的中间件能先于 Vite 的转换逻辑，而 `postHooks` 又能插到 HTML 处理之前。

| 用法 | 触发条件 | 输入到输出 | 失败或边界 |
| --- | --- | --- | --- |
| 普通开发服务器 | `createServer` 后 `listen` | config 到 HTTP、WS、watcher、环境 | 初始化失败时 `server.close()` 清理已启动资源 |
| middleware mode | `server.middlewareMode` 为真 | 复用宿主 HTTP 服务，`httpServer` 为 `null` | 不能调用 `server.listen`，WS 需要宿主或独立服务 |
| 配置变更重启 | watcher 命中配置文件、配置依赖或 env 文件 | 旧 server 到新 server 实例 | 新 server 创建失败时保留旧 server 并记录错误 |
| 关闭服务器 | `server.close()` | 并行关闭 watcher、WS、环境与 HTTP 服务 | 使用 `Promise.allSettled`，单个资源失败不阻塞其余释放 |

```mermaid
sequenceDiagram
  accTitle: restartServer 如何保留已挂载中间件
  participant N0 as "restartServer"
  participant N1 as "新 server"
  participant N2 as "旧实例"
  participant N3 as "资源并行释放"
  participant N4 as "closeServer 插件钩子"
  participant N5 as "原 ViteDevServer 对象"
  participant N6 as "Connect 实例"
  participant N7 as "外部 app"
  N0 ->> N1 : 创建新 server
  N1 ->> N0 : 创建成功
  N0 ->> N2 : 以 restart 原因关闭
  N2 ->> N3 : 并行释放资源
  N3 ->> N4 : 执行 closeServer 钩子
  N0 ->> N5 : 赋新实例属性
  N0 ->> N6 : 保留 stack 引用
  N7 ->> N6 : 已挂载 middlewares
```

运行中的 `close` 先并行释放资源，再执行 `closeServer` 插件钩子。`restartServer` 则先创建新 server，成功后以 `restart` 原因关闭旧实例，再把新实例属性赋给原对象，并保留原 Connect 实例的 `stack` 引用。这样外部已经挂载的 `app.use(vite.middlewares)` 不会因为重启而指向旧栈。

```ts
// 节选：packages/vite/src/node/server/index.ts 的 applyMiddlewares
// 注释为讲解补充；条件分支与部分内建中间件已省略
middlewares.use(rejectInvalidRequestMiddleware())
// 依次挂载 CORS、Host 校验等安全中间件
middlewares.use(hostValidationMiddleware(allowedHosts, false))

// configureServer 在这里执行：用户中间件可插入转换链之前
for (const hook of config.getSortedPluginHooks('configureServer')) {
  postHooks.push(await hook.call(configureServerContext, reflexServer))
}

// 代理、base、公共资源、转换与静态资源随后挂载
middlewares.use(transformMiddleware(server))

// postHooks 可在 index.html 之前插入自己的响应
postHooks.forEach((fn) => fn && fn())
middlewares.use(indexHtmlMiddleware(root, server))
middlewares.use(notFoundMiddleware())
middlewares.use(errorMiddleware(server, !!middlewareMode))
```

对中间件链来说，最危险的失败不是抛错，而是“既不响应也不调用 `next()`”。Vite 把错误处理放在最后，并让转换中间件把过期优化依赖、已关闭服务器分别映射为 504，把模块访问拒绝映射为访问检查结果。这样浏览器在整页刷新衔接期间看到的是可重试的超时，而不是普通 500。

**设计与实践**

- **核心设计**：用顺序明确的 Connect 栈隔离接入层，再把真正的模块工作委托给环境。
- **必须保持**：每个中间件要么结束响应，要么调用 `next()`；用户钩子与内部中间件的相对位置不能随意打乱。
- **迁移实践**：若接入层同时服务框架、代理和静态资源，保留“安全校验、可插拔钩子、内部处理、错误收口”的顺序。代价是顺序耦合；简单场景用单一路由表更直接。边界测试是在 `configureServer` 中注册一个返回标记的中间件，确认它先于模块转换命中，并能被 `postHooks` 正确放在 HTML 处理前。

### 子系统二：模块运行时与增量维护

#### 组件：环境、模块图与转换管线

```mermaid
classDiagram
  accTitle: DevEnvironment 的组件与对外能力
  class N0["DevEnvironment"]
  class N1["ModuleGraph"]
  class N2["PluginContainer"]
  class N3["NormalizedHotChannel"]
  class N4["DepsOptimizer"]
  class N5["transformRequest"]
  class N6["fetchModule"]
  N0 ..> N1 : 持有
  N0 ..> N2 : 持有
  N0 ..> N3 : 持有
  N0 ..> N4 : 可选持有
  N0 ..> N5 : 提供
  N0 ..> N6 : 提供
```

`DevEnvironment` 是单个运行目标的运行时容器。它持有 `EnvironmentModuleGraph`、`EnvironmentPluginContainer`、`NormalizedHotChannel` 与可选的 `DepsOptimizer`，对外提供 `transformRequest(url)` 与 `fetchModule(id, importer)`。`EnvironmentModuleGraph` 不是文件清单，它同时承担 URL 到 ID 的映射、导入边、HMR 接受关系、转换缓存和失效状态。

```mermaid
classDiagram
  accTitle: 开发环境对象的所有权与依赖
  class BaseEnvironment
  class DevEnvironment {
    +moduleGraph
    +pluginContainer
    +depsOptimizer
    +hot
    +_pendingRequests
    +transformRequest(url)
    +fetchModule(id)
  }
  class ViteDevServer {
    <<interface>>
    +environments
    +middlewares
    +watcher
    +close()
  }
  class EnvironmentPluginContainer {
    +resolveId()
    +load()
    +transform()
  }
  class EnvironmentModuleGraph {
    +urlToModuleMap
    +idToModuleMap
    +etagToModuleMap
    +invalidateModule()
    +updateModuleInfo()
  }
  class EnvironmentModuleNode {
    +url
    +id
    +importedModules
    +importers
    +acceptedHmrDeps
    +transformResult
    +lastInvalidationTimestamp
  }
  class DepsOptimizer {
    <<interface>>
    +initState
    +metadata
    +registerMissingImport()
  }
  class NormalizedHotChannel {
    <<interface>>
    +send()
  }
  ViteDevServer *-- DevEnvironment
  BaseEnvironment <|-- DevEnvironment
  DevEnvironment *-- EnvironmentPluginContainer
  DevEnvironment *-- EnvironmentModuleGraph
  DevEnvironment *-- DepsOptimizer
  DevEnvironment *-- NormalizedHotChannel
  EnvironmentModuleGraph o-- EnvironmentModuleNode
```

图中的所有权关系对应源码里的字段：`ViteDevServer.environments` 聚合 `DevEnvironment`，`DevEnvironment` 构造时创建 `EnvironmentModuleGraph`，`init()` 时创建插件容器，构造函数里创建优化器与热通道。`EnvironmentModuleGraph` 通过 `urlToModuleMap`、`idToModuleMap` 和 `fileToModulesMap` 维护多个索引，但真正的状态在 `EnvironmentModuleNode` 上：`transformResult` 是缓存，`importedModules` 与 `importers` 是图边，`acceptedHmrDeps` 与 `isSelfAccepting` 是 HMR 边界信息。

```mermaid
flowchart TD
  accTitle: 运行时检查如何补足类型系统
  N0["类型系统"]
  N1["updateModuleInfo"]
  N2["importers"]
  N3["importedModules"]
  N4["updateTransform"]
  N5["etagToModuleMap"]
  N6["HMR 事务"]
  N7["快照比较"]
  N0 -->|"不保证对称性"| N1
  N1 -->|"维护"| N2
  N1 -->|"成对维护"| N3
  N1 -->|"共同运行时检查"| N4
  N4 -->|"替换时删旧 ETag"| N5
  N0 -->|"不保证重启后同一对象"| N6
  N6 -->|"比较快照"| N7
```

类型系统能保证字段存在，却无法保证图的对称性。例如 `importers` 与 `importedModules` 必须成对维护，`etagToModuleMap` 要在缓存替换时删除旧 ETag，这些都由 `updateModuleInfo` 和 `updateModuleTransformResult` 在运行时检查与修正。`ViteDevServer.environments` 的类型只承诺“有这些环境”，不承诺环境在重启后仍是同一对象；HMR 事务必须自己比较快照。

| 用法 | 入口 | 输入到输出 | 失败或回退 |
| --- | --- | --- | --- |
| 浏览器模块请求 | `environment.transformRequest(url)` | URL 到 `{ code, map, etag }` | 并发请求合并；失效时 abort 旧请求并重建 |
| SSR / Module Runner | `environment.fetchModule(id, importer)` | URL 或 ID 到 runner 可消费的模块数据 | 转换错误原样抛给 runner，由其映射栈帧 |
| 预热与预转换 | `warmupRequest`、`preTransformRequests` | 入口 URL 到提前填充模块图与缓存 | 过期优化依赖或关闭错误被静默跳过 |

```mermaid
flowchart TD
  accTitle: 转换结果何时写入缓存
  N0["moduleGraph"]
  N1["比较请求时间与失效时间"]
  N2["当前请求"]
  N3["缓存"]
  N4["插件和文件系统"]
  N5["环境"]
  N4 -->|"产出代码"| N5
  N5 -->|"提交转换结果"| N0
  N0 -->|"写入前比较"| N1
  N1 -->|"已失效仍返回结果"| N2
  N1 -->|"未失效写入缓存"| N3
```

转换成功的提交点是 `moduleGraph.updateModuleTransformResult`。它在写入前比较请求开始时间与 `mod.lastInvalidationTimestamp`；如果模块在转换期间被失效，结果仍返回给当前请求，但不会进入缓存。这里的责任方很清楚：插件和文件系统负责产出代码，环境负责判断代码是否仍然新鲜，模块图负责保存结果与失效标记。

```ts
// 节选：packages/vite/src/node/server/transformRequest.ts 的 loadAndTransform
// 注释为讲解补充
const result = environment.config.dev.moduleRunnerTransform
  ? await ssrTransform(code, normalizedMap, url, originalCode, {
      json: {
        stringify:
          topLevelConfig.json.stringify === true &&
          topLevelConfig.json.namedExports !== true,
      },
    })
  : ({
      code,
      map: normalizedMap,
      etag: getEtag(code, { weak: true }),
    } satisfies TransformResult)

// 只有模块在处理期间未被失效，结果才允许进入缓存；
// 否则下一次请求会重新转换，避免旧结果覆盖新状态。
if (timestamp > mod.lastInvalidationTimestamp)
  moduleGraph.updateModuleTransformResult(mod, result)

return result
```

这段代码展示了一个重要取舍：**即使结果过期，也要先返回给当前请求**。因为当前请求已经执行到一半，直接丢弃会让浏览器收到错误；但缓存必须保持为空，让后续请求重新处理。这个“返回但不提交”的语义，比简单抛错更能维持页面可用性。

**设计与实践**

- **核心设计**：环境拥有状态，模块图拥有索引与失效标记，插件容器只负责执行钩子。
- **必须保持**：模块图的导入边与反向边成对；缓存写入必须经过失效时间检查；环境之间的图不能共享节点。
- **迁移实践**：若系统有“读取、转换、缓存”三步，保留“请求开始版本 + 提交前校验”。代价是每次写入多一次比较；简单场景用单飞锁也可以，但需要能取消旧任务。边界测试是让请求 A 开始后被失效，再让 A 晚于新请求完成，确认 A 没有写回缓存。

#### 组件：依赖优化器

```mermaid
flowchart TD
  accTitle: 依赖优化器如何发现依赖
  N0["依赖优化器"]
  N1["缓存 metadata"]
  N2["项目依赖"]
  N3["optimizeDeps.include"]
  N4["discovered"]
  N5["未优化的裸导入"]
  N6["登记缺失导入"]
  N7["防抖重跑"]
  N0 -->|"初始化读取缓存"| N1
  N1 -->|"缓存不可用时扫描"| N2
  N2 -->|"扫描结果加入"| N4
  N3 -->|"显式依赖加入"| N4
  N0 -->|"运行期导入分析"| N5
  N5 -->|"登记缺失导入"| N6
  N6 -->|"防抖后重跑"| N7
```

依赖优化器解决开发期的两个现实问题：把 CommonJS / UMD 依赖转换成浏览器可用的 ESM，并把深层依赖合并成较少请求。它在环境初始化时读取缓存 metadata；缓存不可用时扫描项目依赖，并把 `optimizeDeps.include` 中的显式依赖加入 `discovered`。运行期间如果导入分析遇到未优化的裸导入，就调用 `registerMissingImport` 登记，再防抖重跑。

```mermaid
flowchart TD
  accTitle: 新依赖从发现到提交或整页刷新的路径
  A([解析到裸导入]):::entry --> B[登记 discovered]:::core
  B --> C{初始化已完成}:::core
  C -->|否| D[等待静态爬取结束]:::warn
  C -->|是| E[防抖重跑优化器]:::async
  D --> E
  E --> F{优化产物有变化}:::warn
  F -->|否| G[原地提交元数据]:::ok
  F -->|是| H[失效并整页刷新]:::danger
```

图中的“优化产物有变化”不是比较源码文本，而是比较 `metadata.hash`、每个依赖的 `fileHash` 以及 ESM/CJS interop 结果。只要有变化，浏览器当前持有的预构建 URL 就可能失效，服务端必须先使整个模块图失效，再发送 `full-reload`。如果没有变化，优化器只更新 metadata 和 `browserHash`，页面可以继续使用旧状态。

| 用法 | 触发条件 | 输入到输出 | 失败或回退 |
| --- | --- | --- | --- |
| 冷启动发现 | 首次 `init()` 且无缓存 | 项目入口到扫描依赖与首批预构建 | 扫描失败记录错误，后续请求仍可触发发现 |
| 显式依赖 | `optimizeDeps.include` | 指定包名到预构建与 metadata | 包无法解析时优化失败，错误写入日志 |
| 运行时缺失依赖 | `registerMissingImport` | 裸导入与解析结果到 `OptimizedDepInfo` | 每批发现防抖重跑；失败时清空 `discovered` |
| 关闭自动发现 | `optimizeDeps.noDiscovery` | 只优化 include 中的依赖 | 未列入的 CJS 依赖可能无法在浏览器直接运行 |

`holdUntilCrawlEnd` 是这里最明显的取舍。源码默认把它设为 `true`，并在初始化注释里说明：冷启动时先等待首次请求的静态导入爬取结束，再决定是否把预构建结果交给浏览器，以减少“扫描漏掉依赖导致重优化和整页刷新”。代价是首屏要等更久；关闭它可以让浏览器更早并行请求，但漏扫的依赖可能触发一次额外刷新。

```ts
// 节选：packages/vite/src/node/optimizer/optimizer.ts 的 runOptimizer
// 注释为讲解补充
const newData = processingResult.metadata
const needsInteropMismatch = findInteropMismatches(
  metadata.discovered,
  newData.optimized,
)

// 产物哈希或 interop 结果变化时，旧浏览器缓存不可继续使用
const needsReload =
  needsInteropMismatch.length > 0 ||
  metadata.hash !== newData.hash ||
  Object.keys(metadata.optimized).some((dep) => {
    return metadata.optimized[dep].fileHash !== newData.optimized[dep].fileHash
  })

if (!needsReload) {
  await commitProcessing()
} else if (newDepsDiscovered) {
  // 还有新依赖正在排队，先丢弃本轮结果，避免提前刷新
  processingResult.cancel()
} else {
  await commitProcessing()
  fullReload()
}
```

```mermaid
flowchart TD
  accTitle: 优化期间新依赖与异常如何处理
  N0["本轮优化"]
  N1["发现新依赖"]
  N2["取消本轮结果"]
  N3["等待下一轮提交"]
  N4["发生异常"]
  N5["解析排队 Promise"]
  N6["metadata.discovered"]
  N7["后续请求重新发现"]
  N0 -->|"优化中发现新依赖"| N1
  N1 -->|"取消本轮结果"| N2
  N2 -->|"等待下一轮提交"| N3
  N0 -->|"优化发生异常"| N4
  N4 -->|"解析排队的 Promise"| N5
  N5 -->|"清空 discovered"| N6
  N6 -->|"后续请求重新发现"| N7
```

这段代码保障的是“刷新只发生在该刷新的时候”。如果本轮优化期间又发现了新依赖，直接 `fullReload()` 会把下一轮结果也打断，所以源码选择取消本轮结果并等待下一轮提交。失败路径同样保守：异常后解析排队的处理 Promise，并清空 `metadata.discovered`，让后续请求重新发现依赖，而不是把半成品 metadata 留在缓存中。

**设计与实践**

- **核心设计**：把依赖发现、优化、提交和刷新拆成可取消的批处理，刷新由哈希比较决定。
- **必须保持**：未提交的 metadata 不能覆盖旧 metadata；有新增发现时不能提前刷新；失败后必须清理 `discovered`。
- **迁移实践**：若系统会异步重建共享产物，保留“先生成新版本，再比较，再提交；有新增变更则延迟发布”。代价是可能多跑一轮；简单场景可以全量重建，但要承受更长停顿。边界测试是在优化进行中再登记一个新依赖，确认旧结果被取消、页面只收到一次最终刷新。

#### 组件：HMR 与热通道

```mermaid
flowchart TD
  accTitle: 热更新如何确定更新边界
  N0["handleHMRUpdate"]
  N1["当前环境集合"]
  N2["插件 hotUpdate"]
  N3["updateModules"]
  N4["importers 上游传播"]
  N5["找到边界"]
  N6["Update"]
  N7["FullReloadPayload"]
  N0 -->|"快照环境集合"| N1
  N1 -->|"按文件查找模块"| N2
  N2 -->|"过滤后由环境调用"| N3
  N3 -->|"沿 importers 传播"| N4
  N4 -->|"isSelfAccepting 或接受者"| N5
  N5 -->|"找到边界发送 Update"| N6
  N5 -->|"未找到发送 FullReload"| N7
```

HMR 负责把“文件发生了变化”翻译成“哪些模块需要更新，更新到哪里”。`handleHMRUpdate` 先对当前环境集合做快照，再按文件查找各环境的模块；插件可以通过 `hotUpdate` 过滤模块列表。随后每个环境调用 `updateModules`，从变更模块沿 `importers` 向上游传播，寻找 `isSelfAccepting` 模块或接受该依赖的导入者；找到边界就发送 `Update`，否则发送 `FullReloadPayload`。

```mermaid
flowchart TD
  accTitle: 文件变更到热更新或整页刷新的分支
  A([文件变更]):::entry --> B[快照当前环境]:::core
  B --> C[hotUpdate 过滤]:::core
  C --> D[updateModules 传播]:::core
  D --> E{可达接受边界}:::core
  E -->|是| F[发送 update]:::ok
  E -->|否| G[发送全量刷新]:::warn
```

图中的“可达接受边界”包含两种情形：变更模块自己是 self-accepting，或者某个导入者声明接受它。若模块没有任何导入者，或者传播走到一个不接受更新、却仍被外部使用的死端，`updateModules` 会令 `needFullReload` 成立。循环导入中的接受边界也会被视为不稳定，因为无法保证重新执行的顺序，所以客户端在补丁导入失败时会整页刷新来重置执行顺序。

| 用法 | 触发条件 | 输入到输出 | 失败或回退 |
| --- | --- | --- | --- |
| 局部模块更新 | 变更模块可达 self-accept 或 accepted dep | 模块列表到 `update` payload | 客户端补丁导入失败时记录错误并刷新 |
| HTML 或入口变化 | 客户端 HTML 文件变化，或没有可更新模块 | 文件到 `full-reload` | 页面状态会丢失，但能保证模板一致 |
| 配置变更 | 配置文件、配置依赖或 env 文件变化 | 文件到服务器重启 | 创建新 server 失败时保留旧 server |
| 插件热更新异常 | `hotUpdate` 抛错 | 错误到 `error` payload | 错误通过热通道发给浏览器，不继续发送局部更新 |

```mermaid
sequenceDiagram
  accTitle: 重启后 HMR 事务如何失效
  participant N0 as "handleHMRUpdate"
  participant N1 as "server.environments"
  participant N2 as "server.restart()"
  participant N3 as "isStale()"
  participant N4 as "旧事务"
  participant N5 as "更新发送"
  N0 ->> N1 : 保存引用
  N2 ->> N1 : 替换环境集合
  N1 ->> N3 : 提供当前集合
  N3 ->> N4 : 命中过期
  N4 ->> N5 : 不再发送
```

还有一个容易被忽略的边界：HMR 事务必须对“服务器重启”保持敏感。`handleHMRUpdate` 在开始时保存 `server.environments` 引用；如果插件在 `hotUpdate` 期间调用 `server.restart()`，新 server 会替换环境集合，后续 `isStale()` 检查就会命中，旧事务不再发送更新。测试 `packages/vite/src/node/server/__tests__/hmr.spec.ts` 验证了这一点，包括自定义 `hotUpdateEnvironments` 调度器也不会收到过期调用。

```ts
// 节选：packages/vite/src/node/server/hmr.ts 的 handleHMRUpdate
// 注释为讲解补充；省略了插件遍历与错误处理细节
const environmentSnapshot = server.environments
const environments = Object.values(environmentSnapshot)
// 插件钩子可能触发 server.restart，从而替换整个 environments 对象
const isStale = () => server.environments !== environmentSnapshot

for (const environment of environments) {
  const mods = new Set(environment.moduleGraph.getModulesByFile(file))
  // 新增文件时，还要把之前解析失败的模块纳入检查
  if (type === 'create') {
    for (const mod of environment.moduleGraph._hasResolveFailedErrorModules) {
      mods.add(mod)
    }
  }
  // ...调用 hotUpdate 过滤，并在每个 await 之后检查 isStale
}

if (isStale()) return

// 默认并行更新所有环境；配置可替换调度策略
const hotUpdateEnvironments =
  server.config.server.hotUpdateEnvironments ??
  ((server, hmr) =>
    Promise.all(Object.values(server.environments).map((environment) => hmr(environment))))

await hotUpdateEnvironments(server, hmr)
```

这里的 `isStale()` 是一个运行时栅栏，类型系统无法阻止一个已经过期的 Promise 继续执行。它的设计价值在于把“重启”从特殊流程变成了普通的快照比较：任何插件在任何 await 点触发重启，后续代码都能识别旧事务并退出，不需要每个插件自己维护取消标志。

**设计与实践**

- **核心设计**：HMR 事务用环境快照保证隔离，更新决策用模块图边界传播，客户端只负责应用补丁或回退。
- **必须保持**：快照不等就放弃；无法到达接受边界时宁可整页刷新；插件过滤后的模块列表必须重新计算传播。
- **迁移实践**：若系统会异步推送增量更新，保留“事务快照 + 边界计算 + 无边界回退全量”。代价是回退会丢状态；简单场景可以直接全量刷新。边界测试是让 `hotUpdate` 钩子触发重启并抛错，确认旧环境的客户端不收到更新，也不会调用自定义调度器。

#### 子系统收束：模块运行时与增量维护

| 项目 | 小结 |
| --- | --- |
| 分工 | `DevEnvironment` 持有状态，`EnvironmentModuleGraph` 存图和缓存，优化器管理磁盘预构建，HMR 计算更新边界。 |
| 共同保证 | 同一模块的旧转换不能覆写新缓存；依赖变化能触发可控刷新；HMR 只在边界明确时局部更新。 |
| 设计理念 | 用状态所有权隔离并发写入，用“不可局部更新就全量刷新”换取正确性。 |
| 迁移实践 | 适用于存在共享缓存、异步重建和增量更新的系统。代价是多套状态与版本协调；简单场景可只保留版本号与全量刷新。最小契约是“每次写入都带版本，每次刷新都能取消旧批次”；边界测试是并发重建期间晚到的旧任务不能提交，且只触发一次最终刷新。 |

### 子系统三：生产构建

#### 组件：Builder 与构建环境

```mermaid
flowchart TD
  accTitle: 生产构建如何编排环境
  N0["createBuilder"]
  N1["BuildEnvironment"]
  N2["buildApp"]
  N3["buildApp 钩子"]
  N4["buildEnvironment"]
  N5["Rolldown 选项"]
  N6["rolldown"]
  N7["write/generate"]
  N0 -->|"解析配置并创建"| N1
  N1 -->|"组成有序构建"| N2
  N2 -->|"按 pre normal post 执行"| N3
  N3 -->|"无环境被构建时回退"| N4
  N4 -->|"整理入口与插件配置"| N5
  N5 -->|"生成 bundle"| N6
  N6 -->|"write 或 generate"| N7
```

`ViteBuilder` 把生产构建从“一个 bundle”提升为“多个环境的有序构建”。`createBuilder` 解析生产配置，为每个环境创建 `BuildEnvironment`；`buildApp` 先按 `pre`、normal、`post` 顺序执行 `buildApp` 钩子，再在没有任何环境被构建时回退为逐环境构建。`buildEnvironment` 把 HTML、SSR、lib 等入口与插件配置整理成 Rolldown 选项，调用 `rolldown` 生成 bundle，然后执行 `write` 或 `generate`。

```mermaid
flowchart TD
  accTitle: 多环境生产构建的编排顺序
  A([vite build]):::entry --> B[createBuilder]:::core
  B --> C[逐环境解析配置]:::core
  C --> D[buildApp 钩子]:::core
  D --> E{环境已构建}:::core
  E -->|否| F[buildEnvironment]:::core
  E -->|是| H[跳过]:::warn
  F --> G[Rolldown 写入产物]:::ok
```

图中的“逐环境解析配置”是构建与开发的关键差异。开发服务器默认让多个环境共享配置与插件实例；构建默认重新解析每个环境，因为生态插件通常假设一次只处理一个 bundle。`BuilderOptions` 的 `sharedConfigBuild` 与 `sharedPlugins` 默认都是 `false`，只有显式开启或插件标记 `sharedDuringBuild` 时才复用。这个取舍牺牲了初始化成本，换来更强的插件隔离。

| 用法 | 入口 | 输入到输出 | 失败或回退 |
| --- | --- | --- | --- |
| 传统单环境构建 | `build` | 配置到单个 client 或 SSR 输出 | 构建异常丰富错误信息后抛出 |
| 多环境应用构建 | `createBuilder`、`buildApp` | 各环境配置到多个 `RolldownOutput` | 没有环境被构建时回退为逐环境构建 |
| watch 构建 | `build.watch` | 配置到 `RolldownWatcher` | 监听事件中错误会记录并关闭本次结果 |
| 插件编排 | `buildApp` 钩子与 `builder.build` | builder 到自定义构建顺序 | 已构建环境用 `isBuilt` 避免重复 |

```mermaid
flowchart TD
  accTitle: 构建异常如何清理与报错
  N0["bundle 声明"]
  N1["try"]
  N2["finally"]
  N3["write/generate"]
  N4["bundle 关闭"]
  N5["enhanceRollupError"]
  N6["调用方"]
  N0 -->|"在 try 外声明"| N1
  N1 -->|"执行 write 或 generate"| N3
  N3 -->|"正常或抛错后进入"| N2
  N2 -->|"关闭构建实例"| N4
  N3 -->|"抛错时增强"| N5
  N5 -->|"重新抛出"| N6
```

`buildEnvironment` 的清理路径比成功路径更值得借鉴。它把 `bundle` 声明在 `try` 外，在 `finally` 中关闭；即使 `write` 或 `generate` 抛错，Rolldown 的构建实例也不会悬挂。错误会先经 `enhanceRollupError` 补上插件名、文件位置和代码帧，再重新抛出，调用方拿到的是可定位的构建错误。

```ts
// 节选：packages/vite/src/node/build.ts 的 buildEnvironment
// 注释为讲解补充
let bundle: RolldownBuild | undefined
try {
  const rolldownOptions = resolveRolldownOptions(environment, chunkMetadataMap)
  const { rolldown } = await import('rolldown')
  bundle = await rolldown(rolldownOptions)

  const res: RolldownOutput[] = []
  for (const output of arraify(rolldownOptions.output!)) {
    // write 为真时写盘，否则只在内存生成，供插件或 API 消费
    res.push(await bundle[options.write ? 'write' : 'generate'](output))
  }
  return Array.isArray(rolldownOptions.output) ? res : res[0]
} catch (e) {
  enhanceRollupError(e)
  throw e
} finally {
  // 无论成功还是失败都释放构建资源，避免 watcher 或原生资源悬挂
  if (bundle) await bundle.close()
}
```

**设计与实践**

- **核心设计**：构建以环境为单位重新解析配置，`buildApp` 只负责调度，具体产物交给 Rolldown。
- **必须保持**：每个 `RolldownBuild` 都要关闭；`isBuilt` 只在成功后设置；共享插件必须显式 opt-in。
- **迁移实践**：若构建包含多个产物或运行时，保留“按产物隔离插件状态，先成功再标记完成，最后统一关闭”。代价是重复解析与内存开销；简单场景单环境顺序构建即可。边界测试是让 Rolldown 在 `write` 时失败，确认错误被增强并抛出，`bundle.close()` 仍被调用，环境不会留下已构建标记。

#### 子系统收束：生产构建

| 项目 | 小结 |
| --- | --- |
| 分工 | `createBuilder` 解析环境，`buildApp` 调度顺序，`buildEnvironment` 转换成 Rolldown 选项并执行输出。 |
| 共同保证 | 环境间默认隔离插件实例；构建有统一错误增强；无论成功失败都关闭 bundle。 |
| 设计理念 | 用显式共享选项换取可预测的插件行为，把“生产构建”看成环境编排而不是单次打包。 |
| 迁移实践 | 适用于多目标产物构建。代价是重复初始化；简单项目可保留单环境。最小契约是“每个环境有独立配置与插件生命周期，构建结束必须释放”；边界测试是并行构建两个环境，确认一个环境的插件状态不会泄露到另一个环境。 |

## 核心运行链路

下面的时序图沿用系统全景中的名称。启动链路强调组件如何就绪，模块请求链路强调缓存与失败，HMR 链路强调异步推送与回退，构建链路强调环境编排与资源关闭。

### 启动：配置到监听

```mermaid
sequenceDiagram
  accTitle: 启动开发服务器时各组件如何就绪
  participant CLI as CLI
  participant SRV as DevServer
  participant ENV as DevEnvironment
  participant PC as PluginContainer
  participant HTTP as HTTP 服务
  CLI->>SRV: createServer
  SRV->>ENV: 按名称创建环境
  SRV->>ENV: init 与 watcher
  ENV->>PC: 创建环境插件容器
  PC-->>ENV: 容器就绪
  SRV->>ENV: listen
  ENV->>ENV: 启动优化器与预热
  SRV->>HTTP: 监听端口
  HTTP-->>CLI: 服务可用
```

启动链路里，`createServer` 返回之前不会直接开始监听。`_createServer` 先创建所有环境并调用 `init`，随后调用 `initServer`：在非 bundledDev 路径下先执行 client 环境的 `buildStart`，再并行调用各环境的 `listen`，最后由 HTTP 服务真正开始监听。优化器初始化与 warmup 属于环境 `listen` 的一部分，因此“端口可访问”意味着环境初始化已经完成，而不是只创建了空 server。

```ts
// 节选：packages/vite/src/node/server/index.ts 与 environment.ts
// 注释为讲解补充；Promise.all 的并行细节保持原样
const environment = await environmentOptions.dev.createEnvironment(name, config, { ws })
environments[name] = environment
await environment.init({ watcher, previousInstance })

// 兼容行为：client 环境的 buildStart 在 server 初始化时触发
if (!config.experimental.bundledDev) {
  await environments.client.pluginContainer.buildStart()
}

await Promise.all(Object.values(environments).map((e) => e.listen(server)))
```

这里的关键提交点是 `environment.init` 与各环境 `listen` 完成。失败时 `_createServer` 会调用 `server.close()` 清理已经启动的 watcher、WS 和环境，避免调用者拿不到 server 对象却留下后台资源。启动链路的责任方是 `_createServer`，不是某个插件。

### 首次模块请求：缓存命中与重建

```mermaid
sequenceDiagram
  accTitle: 浏览器模块请求与缓存重建
  participant BR as 浏览器
  participant MW as transformMiddleware
  participant ENV as DevEnvironment
  participant G as ModuleGraph
  participant PC as PluginContainer
  BR->>MW: GET /src/main.ts
  MW->>ENV: transformRequest
  ENV->>G: 查询 URL 与 ID
  alt 缓存命中
    G-->>ENV: transformResult
    ENV-->>MW: code 与 etag
  else 缓存未命中
    ENV->>PC: resolveId 与 load
    PC-->>ENV: 源码与依赖
    ENV->>PC: transform
    PC-->>ENV: code 与 map
    ENV->>G: 提交缓存与导入边
  end
  MW-->>BR: 200 或 304
```

图中的 `transformMiddleware` 只处理需要转换的请求；普通静态资源与 HTML 文档会走别的中间件。缓存命中时，环境直接返回 `TransformResult`；未命中时才进入插件容器的 `resolveId`、`load`、`transform`。命中后，中间件会用 ETag 返回 304，或在优化依赖请求中返回带长期缓存头的模块响应。这里的提交点只有 `moduleGraph.updateModuleTransformResult`，导入边则由 `importAnalysisPlugin` 在 transform 阶段写回。

```ts
// 节选：packages/vite/src/node/server/middlewares/transform.ts
// 注释为讲解补充
const result = await environment.transformRequest(url)
if (result) {
  const isDep =
    DEP_VERSION_RE.test(url) || depsOptimizer?.isOptimizedDepUrl(url)
  return send(req, res, result.code, type, {
    etag: result.etag,
    // 预构建依赖可长期缓存；源码模块每次校验 ETag
    cacheControl: isDep ? 'max-age=31536000,immutable' : 'no-cache',
    headers: server.config.server.headers,
    map: result.map,
  })
}
```

```mermaid
flowchart TD
  accTitle: 失败路径如何分流处理
  N0["错误码"]
  N1["三类衔接错误"]
  N2["504 响应"]
  N3["浏览器重试"]
  N4["模块访问被拒绝"]
  N5["中间件访问检查"]
  N6["拒绝响应"]
  N7["语法错误或解析失败"]
  N0 -->|"命中三类错误"| N1
  N1 -->|"映射为 504"| N2
  N2 -->|"应重试而非 500"| N3
  N0 -->|"模块访问被拒绝"| N4
  N4 -->|"重新做访问检查"| N5
  N5 -->|"返回拒绝响应"| N6
  N0 -->|"由插件和请求方负责"| N7
```

失败路径按错误码分流。过期优化依赖 `ERR_OUTDATED_OPTIMIZED_DEP`、优化处理错误 `ERR_OPTIMIZE_DEPS_PROCESSING_ERROR`、已关闭服务器 `ERR_CLOSED_SERVER` 都映射为 504，因为它们通常发生在整页刷新或重启的衔接窗口，浏览器应该重试而不是显示普通 500。模块访问被拒绝时，中间件会重新做访问检查并返回拒绝响应。这里没有证据表明所有错误都能自动恢复；对于语法错误或解析失败，责任仍在插件和请求方。

### 文件变更：热更新或刷新

```mermaid
sequenceDiagram
  accTitle: 文件变更后服务端到客户端的更新路径
  participant W as Watcher
  participant S as HMR 调度
  participant E as DevEnvironment
  participant C as 热通道
  participant B as 浏览器
  W->>S: handleHMRUpdate
  S->>S: 快照环境并运行 hotUpdate
  alt 环境仍有效
    S->>E: updateModules
    alt 可达接受边界
      E->>C: send update
      C-->>B: 推送 update
      B->>B: 加载补丁并执行回调
    else 无边界或 HTML 变化
      E->>C: send full-reload
      C-->>B: 推送 full-reload
      B->>B: 整页刷新
    end
  else 期间服务器重启
    S->>S: 放弃过期事务
  end
```

图中的同步调用只发生在服务端内部：watcher 触发 `handleHMRUpdate`，插件过滤是 `await`，`updateModules` 同步计算边界并调用 `hot.send`。真正的跨进程交接是热通道把 payload 推给浏览器，浏览器再通过 HTTP 拉取更新后的模块并执行 accept 回调。局部更新的提交点是客户端调用边界回调；整页刷新的提交点是浏览器重新加载文档，两者都会触发 `vite:beforeUpdate` 或 `vite:beforeFullReload`。

```ts
// 节选：packages/vite/types/hmrPayload.d.ts 的 Update
// 注释为讲解补充；内部字段用于循环导入与失效来源追踪
export interface Update {
  type: 'js-update' | 'css-update'
  /** HMR 边界模块的 URL */
  path: string
  /** 被接受的模块 URL */
  acceptedPath: string
  timestamp: number
  explicitImportRequired?: boolean
  isWithinCircularImport?: boolean
  firstInvalidatedBy?: string
  invalidates?: string[]
}
```

```mermaid
flowchart TD
  accTitle: 热更新字段如何驱动客户端
  N0["path"]
  N1["acceptedPath"]
  N2["HMR 更新"]
  N3["App.tsx"]
  N4["Child.tsx"]
  N5["timestamp"]
  N6["循环导入标记"]
  N7["整页刷新"]
  N2 -->|"边界字段"| N0
  N2 -->|"实际替换依赖"| N1
  N3 -->|"示例边界"| N0
  N4 -->|"示例替换依赖"| N1
  N3 -->|"接受更新"| N4
  N2 -->|"附加到重新导入 URL"| N5
  N2 -->|"标识循环导入"| N6
  N6 -->|"补丁失效时回退"| N7
```

`path` 与 `acceptedPath` 的差异表达了 HMR 的核心语义：`path` 是边界，`acceptedPath` 是实际被替换的依赖。例如 `App.tsx` 接受 `Child.tsx` 的更新，`path` 是 `App.tsx`，`acceptedPath` 是 `Child.tsx`。`timestamp` 会被附加到浏览器重新导入的 URL 上，避免命中旧模块缓存；`isWithinCircularImport` 让客户端在循环导入场景下知道补丁可能无法正确执行，从而回退刷新。

### 生产构建：环境到产物

```mermaid
sequenceDiagram
  accTitle: 多环境生产构建的编排与落盘
  participant CLI as CLI
  participant B as Builder
  participant E as BuildEnvironment
  participant R as Rolldown
  participant FS as 文件系统
  CLI->>B: createBuilder
  B->>E: 逐环境初始化
  CLI->>B: buildApp
  B->>B: 执行 buildApp 钩子
  B->>E: build
  E->>R: rolldown
  R-->>E: bundle
  E->>R: write 或 generate
  R->>FS: 写入 outDir
  E->>R: close
  E-->>B: RolldownOutput
```

图中的构建链路没有 HTTP 与 HMR。`createBuilder` 先解析生产配置并为每个环境创建 `BuildEnvironment`；`buildApp` 负责调度，默认在所有 `buildApp` 钩子都没有构建任何环境时逐环境调用 `builder.build`。每个 `buildEnvironment` 独立调用 Rolldown，`write` 为真时写入 `outDir`，否则只在内存生成。提交点是 `write` 或 `generate` 的返回，构建成功后才把 `environment.isBuilt` 设为 `true`。

```ts
// 节选：packages/vite/src/node/build.ts 的 createBuilder
// 注释为讲解补充；省略了插件钩子的参数构造
for (const p of config.getSortedPlugins('buildApp')) {
  // pre 与 normal 钩子先运行；post 钩子前才调用配置中的 buildApp
  if (!configBuilderBuildAppCalled && typeof p.buildApp === 'object' && p.buildApp.order === 'post') {
    configBuilderBuildAppCalled = true
    await configBuilder.buildApp(builder)
  }
  await getPluginHookHandler(p, 'buildApp').call(pluginContext, builder)
}

// 插件与配置都没有构建任何环境时，回退为逐环境构建
if (Object.values(builder.environments).every((environment) => !environment.isBuilt)) {
  for (const environment of Object.values(builder.environments)) {
    await builder.build(environment)
  }
}
```

这个回退保证了“只声明环境、不写自定义 `buildApp`”的常见项目仍然能产出全部环境。它也解释了为什么插件可以只构建自己关心的环境：只要至少有一个环境被构建，回退逻辑就不会再重复构建其他环境。责任划分是插件决定顺序，builder 负责调用，`buildEnvironment` 负责单个环境的产物与清理。

## 关键机制与设计取舍

前面的组件展示了“有哪些部件”，这一节拆开四个真正决定正确性的机制。每个机制都先给图，再解释约束、竞态与可迁移的实现方式。

### 机制：同 URL 请求合并与失效时间戳

读图目标：看清两个并发请求如何在同一个 URL 上合并，以及模块失效后旧请求为什么不能写回缓存。

```mermaid
sequenceDiagram
  accTitle: 并发请求与失效竞态如何避免旧结果回写
  participant R1 as 请求一
  participant R2 as 请求二
  participant E as DevEnvironment
  participant G as ModuleGraph
  R1->>E: transformRequest A
  E->>E: 记录 timestamp 并启动转换
  R2->>E: transformRequest A
  E->>G: 比较 pending 与失效时间
  alt pending 仍有效
    G-->>E: 复用同一 Promise
  else 模块已失效
    E->>E: abort 旧请求并重新转换
  end
  Note over E,G: 完成时仅在 timestamp 大于失效时间时提交
```

`_pendingRequests` 的键是去掉时间戳 query 后的 URL，值包含请求 Promise、开始时间和 `abort` 回调。第二个请求到来时，先查模块的 `lastInvalidationTimestamp`：如果 pending 的时间更新，就复用同一个 Promise；否则说明在第一个请求开始后模块已被失效，此时调用 `abort()` 清掉 pending 项并重新执行 `transformRequest`。这避免了“旧请求还在跑，新请求却复用了旧 Promise”的死锁式错误。

```ts
// 节选：packages/vite/src/node/server/transformRequest.ts 的 transformRequest
// 注释为讲解补充
const pending = environment._pendingRequests.get(url)
if (pending) {
  return environment.moduleGraph.getModuleByUrl(url).then((module) => {
    // pending 仍晚于最后一次失效，才允许复用
    if (!module || pending.timestamp > module.lastInvalidationTimestamp) {
      return pending.request
    } else {
      // 旧请求已经被失效，必须清掉，否则新请求会继续拿到旧结果
      pending.abort()
      return transformRequest(environment, url, options)
    }
  })
}

const request = doTransform(environment, url, options, timestamp)
environment._pendingRequests.set(url, {
  request,
  timestamp,
  abort: clearCache,
})
return request.finally(clearCache)
```

```mermaid
flowchart TD
  accTitle: 时间戳不变量如何保证正确
  N0["_pendingRequests"]
  N1["timestamp"]
  N2["开始处理"]
  N3["失效"]
  N4["失效时间戳"]
  N5["提交"]
  N6["monotonicDateNow()"]
  N7["系统时钟回拨"]
  N0 -->|"仅保证字段存在"| N1
  N2 -->|"处理前取得"| N1
  N3 -->|"失效时单调递增"| N4
  N1 -->|"提交时比较"| N5
  N4 -->|"提交时再次比较"| N5
  N6 -->|"替代 Date.now() 生成"| N1
  N6 -->|"避免回拨误判"| N7
```

这里的类型只能保证 `_pendingRequests` 里有这些字段，不能保证时间戳比较正确。真正的不变量是：`timestamp` 必须在开始处理前取得，`lastInvalidationTimestamp` 必须在失效时单调递增，提交时再比较一次。源码使用 `monotonicDateNow()` 而不是普通 `Date.now()`，正是为了避免系统时钟回拨造成误判。代价是每个模块都要保存时间戳，且每次提交都要比较；更简单的方案是用单飞锁加版本号，但同样需要能取消旧任务。

### 机制：HMR 边界传播与整页刷新

读图目标：看清一个变更模块如何沿导入关系向上寻找边界，以及何时必须放弃局部更新。

```mermaid
flowchart TD
  accTitle: 变更模块如何寻找 HMR 接受边界
  A([变更模块]):::entry --> B{自接受}:::core
  B -->|是| C[记录更新边界]:::ok
  B -->|否| D{接受全部导出}:::core
  D -->|是| C
  D -->|否| E{仍有导入者}:::core
  E -->|否| G[要求整页刷新]:::warn
  E -->|是| F[沿导入者传播]:::core
  F --> C
  F --> G
```

`propagateUpdate` 从变更模块开始，先检查 `isSelfAccepting`；如果是，当前模块就是边界。否则检查它是否通过 `acceptedHmrExports` 接受导出；若没有导入者，立即返回死端。接下来遍历 `importers`：如果某个导入者通过 `acceptedHmrDeps` 接受当前模块，该导入者成为边界，`acceptedPath` 指向被接受的模块；否则继续向上游递归。传播会记录已遍历模块和当前链，避免循环导入无限递归。

```ts
// 节选：packages/vite/src/node/server/hmr.ts 的 propagateUpdate
// 注释为讲解补充；省略了循环导入标记的完整构造
if (node.isSelfAccepting) {
  boundaries.push({
    boundary: node as EnvironmentModuleNode & { type: 'js' | 'css' },
    acceptedVia: node,
    isWithinCircularImport: isNodeWithinCircularImports(node, currentChain),
  })
  return false
}

if (node.acceptedHmrExports) {
  // 部分接受全部导出时，行为上等价于自接受
  boundaries.push({
    boundary: node as EnvironmentModuleNode & { type: 'js' | 'css' },
    acceptedVia: node,
    isWithinCircularImport: isNodeWithinCircularImports(node, currentChain),
  })
} else if (!node.importers.size) {
  return true
}

for (const importer of node.importers) {
  if (importer.acceptedHmrDeps.has(node)) {
    boundaries.push({
      boundary: importer as EnvironmentModuleNode & { type: 'js' | 'css' },
      acceptedVia: node,
      isWithinCircularImport: isNodeWithinCircularImports(importer, subChain),
    })
    continue
  }
  if (!currentChain.includes(importer) &&
      propagateUpdate(importer, traversedModules, boundaries, subChain)) {
    return true
  }
}
```

```mermaid
flowchart TD
  accTitle: 何时选择全量刷新
  N0["updateModules"]
  N1["导入链"]
  N2["模块"]
  N3["循环导入"]
  N4["full-reload"]
  N5["浏览器运行时"]
  N6["页面状态"]
  N0 -->|"传播"| N1
  N1 -->|"无接受者"| N4
  N0 -->|"传播"| N2
  N2 -->|"无导入者"| N4
  N0 -->|"传播"| N3
  N3 -->|"顺序无法恢复"| N4
  N4 -->|"恢复一致性"| N5
  N4 -->|"丢失状态"| N6
```

这段代码的取舍是用“可证明的边界”换取局部更新，而不是尽量猜。只要传播到一个没有接受者的导入链、没有导入者的模块，或者循环导入导致执行顺序无法恢复，`updateModules` 就会选择 `full-reload`。代价是页面状态丢失、用户输入可能被打断；但相比让模块图与浏览器运行时进入不一致状态，全量刷新是更便宜的错误恢复。设计上可以迁移的是“边界显式声明 + 无法证明则全量回退”，而不是具体的 HMR API。

### 机制：依赖优化器的状态机

读图目标：看清优化器从冷启动、等待爬取、优化、提交到刷新或失败重试的状态边界。

```mermaid
stateDiagram-v2
  accTitle: 依赖优化器从冷启动到提交或重跑的状态
  [*] --> Idle
  Idle --> Initializing: init
  Initializing --> WaitingCrawl: 无缓存
  Initializing --> Ready: 缓存命中
  WaitingCrawl --> Optimizing: 爬取结束
  Optimizing --> Committing: 产物生成
  Committing --> Reloading: 哈希变化
  Committing --> Ready: 兼容
  Reloading --> Ready: 已发送刷新
  Optimizing --> Failed: 优化异常
  Failed --> Ready: 清空发现项
  Ready --> Optimizing: 新缺失依赖
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `Idle` | 环境刚创建，尚未 `init` | 尚无有效 metadata | 等待 `init`；不要在此状态登记依赖 |
| `Initializing` | `init()` 开始 | 读取缓存或准备扫描/显式依赖 | 不允许并发 `init` |
| `WaitingCrawl` | 冷启动且无缓存 | 持有首轮结果，等待首次请求的静态导入爬取 | 可以登记新依赖，暂不提交 |
| `Optimizing` | 扫描或缺失依赖触发重跑 | 调用 Rolldown 生成新产物 | 新发现会加入下一批，当前结果可取消 |
| `Committing` | 产物生成完毕 | 比较哈希并写入 metadata | 无新增发现时才允许继续刷新 |
| `Reloading` | 哈希或 interop 变化 | 使模块图失效并发送整页刷新 | 旧请求会得到 504 或空 sourcemap |
| `Ready` | 已提交且无需刷新 | 浏览器继续使用当前预构建 | 新缺失依赖可再次触发优化 |
| `Failed` | 优化抛错 | 清空 `discovered`，保留旧 metadata | 后续请求可重新发现并重试 |

状态名是内部实现的归纳，不是公开协议；公开可见的是 `initState` 的 `idle`、`initializing`、`initialized`，以及 `metadata`、`scanProcessing` 等字段。源码里 `initState` 在初始化流程末尾就变为 `initialized`，所以优化可能仍在后台运行，状态机里的 `Optimizing` 不能简单等同于公开的 `initState`。这个差异提醒我们：设计可迁移的状态机时，应把“对外可见状态”和“内部处理中标记”分开，否则 API 会泄露实现细节。

```ts
// 节选：packages/vite/src/node/optimizer/optimizer.ts 的 registerMissingImport
// 注释为讲解补充
function registerMissingImport(id: string, resolved: string): OptimizedDepInfo {
  const optimized = metadata.optimized[id]
  if (optimized) return optimized
  const chunk = metadata.chunks[id]
  if (chunk) return chunk
  let missing = metadata.discovered[id]
  if (missing) return missing

  missing = addMissingDep(id, resolved)
  // 初始化前或仍在等待 crawl 结束时，不启动重跑；
  // 否则可能和 init 重置 metadata 或首批爬取产生竞态。
  if (depsOptimizer.initState === 'initialized' && !waitingForCrawlEnd) {
    debouncedProcessing()
  }
  return missing
}
```

```mermaid
flowchart TD
  accTitle: 优化器失败后的回退
  N0["runOptimizer"]
  N1["catch"]
  N2["排队Promise"]
  N3["metadata.discovered"]
  N4["下一批请求"]
  N5["旧metadata"]
  N6["浏览器"]
  N0 -->|"异常进入"| N1
  N1 -->|"解析处理Promise"| N2
  N1 -->|"清空discovered"| N3
  N3 -->|"下一批重新发现"| N4
  N4 -->|"保留旧metadata"| N5
  N5 -->|"避免半提交状态"| N6
```

这里最重要的是“什么时候不启动重跑”。如果 `init()` 还没完成，或者冷启动的静态爬取还没结束，立即重跑会与初始化或首轮优化竞态，造成 metadata 被覆盖或页面提前刷新。失败处理也不是简单重试：`runOptimizer` 的 `catch` 会解析排队的处理 Promise，并清空 `metadata.discovered`，让下一批请求重新发现依赖。这样旧 metadata 保留，浏览器不会看到半提交状态。

### 机制：插件排序与按环境裁剪

读图目标：看清同一个插件集合如何先按钩子排序，再按环境过滤或替换，最终进入不同环境的插件容器。

```mermaid
flowchart TD
  accTitle: 插件从全局配置到环境容器的裁剪路径
  A([配置插件]):::entry --> B[resolvePlugins 排序]:::core
  B --> C{applyToEnvironment}:::core
  C -->|保留| D[保留原插件]:::ok
  C -->|剔除| E[剔除插件]:::warn
  C -->|替换| F[替换插件]:::ok
  D --> G[进入环境容器]:::core
  F --> G
  E --> H[不进入容器]:::warn
```

`resolvePlugins` 先按 `enforce` 将用户插件分成三段，再与内建插件一起形成全局数组。之后 `resolveEnvironmentPlugins` 遍历全局插件，对声明了 `applyToEnvironment` 的插件执行回调：返回 `true` 保留，返回 `false` 删除，返回插件或插件数组则替换当前插件。被返回的新插件如果带有 `configureServer`、`config` 等全局钩子，会被忽略并告警，因为这些钩子已经在环境创建之前运行过。

```ts
// 节选：packages/vite/src/node/plugins/index.ts 的 getSortedPluginsByHook
// 注释为讲解补充；排序索引由 pre、normal、post 三段维护
export function getSortedPluginsByHook(hookName, plugins) {
  const sortedPlugins = []
  let pre = 0
  let normal = 0
  let post = 0

  for (const plugin of plugins) {
    const hook = plugin[hookName]
    if (!hook) continue
    if (typeof hook === 'object') {
      if (hook.order === 'pre') {
        sortedPlugins.splice(pre++, 0, plugin)
        continue
      }
      if (hook.order === 'post') {
        sortedPlugins.splice(pre + normal + post++, 0, plugin)
        continue
      }
    }
    sortedPlugins.splice(pre + normal++, 0, plugin)
  }
  return sortedPlugins
}
```

```mermaid
flowchart TD
  accTitle: 环境裁剪如何检查钩子
  N0["环境裁剪"]
  N1["applyToEnvironment"]
  N2["环境插件"]
  N3["被忽略钩子"]
  N4["warnOnce"]
  N0 -->|"调用"| N1
  N1 -->|"返回插件"| N2
  N2 -->|"包含被忽略钩子"| N3
  N0 -->|"检查钩子"| N3
  N3 -->|"触发warnOnce"| N4
```

上面这段代码只负责“同一钩子的顺序”，不负责“哪些插件进入哪个环境”。两件事分开做的好处是全局钩子仍然只运行一次，环境插件可以独立替换；代价是插件作者必须区分“全局钩子”和“环境钩子”，否则会出现钩子被忽略的困惑。`resolveEnvironmentPlugins` 的源码里还专门检查了 `applyToEnvironment` 返回的插件是否包含被忽略的钩子，并通过 `warnOnce` 告警。

```ts
// 节选：packages/vite/src/node/plugin.ts 的 resolveEnvironmentPlugins
// 注释为讲解补充；省略了钩子告警分支
for (const plugin of environment.getTopLevelConfig().plugins) {
  if (plugin.applyToEnvironment) {
    const applied = await plugin.applyToEnvironment(environment)
    if (!applied) continue
    if (applied !== true) {
      const appliedPlugins = (await asyncFlatten(arraify(applied))).filter(Boolean)
      environmentPlugins.push(...appliedPlugins)
      continue
    }
  }
  environmentPlugins.push(plugin)
}
```

```mermaid
flowchart TD
  accTitle: 排序与过滤如何分工
  N0["插件排序"]
  N1["环境过滤"]
  N2["client容器"]
  N3["ssr容器"]
  N4["插件集合固定"]
  N0 -->|"启动期异步过滤"| N1
  N1 -->|"client返回true"| N2
  N1 -->|"ssr返回false"| N3
  N2 -->|"创建后固定"| N4
  N3 -->|"创建后固定"| N4
```

这两段代码合起来说明一个边界：插件排序是静态的、与请求无关；环境过滤是启动期的异步决策，一旦容器创建完成，插件集合就不再变化。这个设计适合“同一份配置，按运行时裁剪解析器或 CSS 插件”的场景。代价是环境插件不能动态增删；更简单的替代方案是在每个钩子内部判断 `this.environment.name`，但会把分支散落到所有插件中。最小契约是“排序稳定、过滤只发生一次”；边界测试是让同一个插件在 client 返回 `true`、在 ssr 返回 `false`，确认两个环境的容器只包含各自应有的插件。

### 事实、推断与证据边界

| 结论 | 依据 | 性质 |
| --- | --- | --- |
| 同 URL 的 pending 请求会复用 Promise，失效后 abort 重建 | `transformRequest` 源码与 `moduleGraph` 测试 | 源码事实 |
| 转换结果提交前比较请求开始时间与失效时间 | `loadAndTransform` 源码 | 源码事实 |
| HMR 事务在环境集合被替换后放弃 | `handleHMRUpdate` 源码与 `hmr.spec.ts` | 源码事实 |
| 等待静态爬取是为了减少整页刷新 | 优化器注释与 `holdUntilCrawlEnd` 文档 | 源码注释与文档说明 |
| “环境隔离是为了长期支持多种运行时” | Environment API 文档与结构 | 合理推断，不是作者逐字陈述 |
| `bundledDev` 下的 HMR 语义与普通模式一致 | 源码中 `bundledDev` 分支有 TODO，且客户端自行计算边界 | 不能这样断言；行为不同 |

## 实践建议与设计启示

### 接入：最小项目与运行边界

```mermaid
flowchart TD
  accTitle: 最小项目各文件由谁处理
  N0["vite.config.ts"]
  N1["createServer"]
  N2["index.html"]
  N3["HTML 中间件"]
  N4["src/main.ts"]
  N5["DevEnvironment"]
  N0 -->|"配置进入"| N1
  N2 -->|"入口 HTML 被重写"| N3
  N4 -->|"源码模块被转换"| N5
```

下面把系统全景中的组件映射到一个最小项目。`vite.config.ts` 只改变端口、一个显式预构建依赖和构建输出；`index.html` 提供模块入口；`src/main.ts` 是浏览器请求的实际模块。配置文件进入 `createServer`，入口 HTML 在 HTML 中间件中被重写，源码模块由 `DevEnvironment` 转换。

```mermaid
flowchart TD
  accTitle: 一个最小 Vite 项目的接入路径
  subgraph Project[项目文件]
    HTML[index.html]:::entry
    MAIN[src/main.ts]:::entry
    CFG[vite.config.ts]:::entry
  end
  subgraph Node[Node 进程]
    CLI[vite 命令]:::core
    SRV[createServer]:::core
    ENV[client 环境]:::store
  end
  BR([浏览器]):::external
  CFG --> CLI
  CLI --> SRV
  HTML --> SRV
  SRV --> ENV
  MAIN --> ENV
  BR -->|GET 模块| SRV
```

图中 `vite` 命令读取 `vite.config.ts` 并调用 `createServer`；`createServer` 创建 client 环境与中间件。HTML 作为入口被服务端读取并注入 HMR 客户端，`main.ts` 则不是启动参数，而是浏览器请求后由环境转换。这个区别决定了修改 `vite.config.ts` 会触发服务器重启，而修改 `main.ts` 只触发模块图上的 HMR 或刷新。

```text
my-app/
├── index.html
├── package.json
├── src/main.ts
└── vite.config.ts
```

```bash
pnpm add -D vite
pnpm exec vite
```

```ts
// vite.config.ts
import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    port: 5173,
    strictPort: true,
  },
  // 仅用于演示：显式加入一个需要预构建的依赖
  optimizeDeps: {
    include: ['some-cjs-only-lib'],
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
})
```

```html
<!-- index.html -->
<div id="app"></div>
<script type="module" src="/src/main.ts"></script>
```

```ts
// src/main.ts
const el = document.querySelector<HTMLDivElement>('#app')!
el.textContent = 'hello vite'

// 声明当前模块可自接受，便于观察 HMR 行为；实际项目通常在框架插件中注册
if (import.meta.hot) {
  import.meta.hot.accept()
}
```

```mermaid
flowchart TD
  accTitle: Vite 挂在宿主 Node 服务时如何分工
  N0["宿主 Node 服务"]
  N1["端口与连接"]
  N2["Vite"]
  N3["httpServer"]
  N4["中间件栈"]
  N5["WebSocket 升级"]
  N6["宿主 WS 入口"]
  N7["Vite 单独 WS 服务"]
  N0 -->|"负责端口与连接"| N1
  N0 -->|"挂载 Vite"| N2
  N2 -->|"httpServer 变为 null"| N3
  N2 -->|"只接管中间件栈"| N4
  N0 -->|"接收 WebSocket 升级"| N5
  N5 -->|"由宿主提供入口"| N6
  N5 -->|"由 Vite 单独建立"| N7
```

开发态与生产态的部署边界不同。开发态需要一个长期运行的 Node 进程托管 HTTP 与 WebSocket；生产态只需要静态服务器托管 `dist`，Vite 本身不参与运行时。若把 Vite 挂在宿主 Node 服务上，`httpServer` 会变成 `null`，宿主负责端口与连接，Vite 只接管中间件栈；这时 WebSocket 升级需要宿主提供对应入口，或者让 Vite 单独建立 WS 服务。

```mermaid
flowchart TD
  accTitle: 开发态与生产态的部署边界
  subgraph Dev[开发态]
    B[浏览器]:::external
    S[Vite Dev Server]:::core
    C[(cacheDir)]:::store
  end
  subgraph Prod[生产态]
    P[静态服务器]:::external
    D[(dist 产物)]:::store
  end
  B -->|HTTP 与 WS| S
  S --> C
  S -.->|vite build| D
  D --> P
```

部署图上最重要的是不要把 `cacheDir` 当成生产资源。优化器缓存只服务于开发期的模块请求，生产产物由 `Builder` 写入 `outDir`。也不要把 middleware mode 当成“没有服务器”：它只是没有 Vite 自己创建的 `httpServer`，宿主仍然承担监听、连接和 WebSocket 升级。

### 选型：何时用哪一层

```mermaid
flowchart TD
  accTitle: 根据运行目标选择 Vite 的接入层
  A([是否需要浏览器开发]):::entry -->|是| B{已有宿主 HTTP}:::core
  A -->|否| C{自定义运行时}:::core
  B -->|是| D[middleware mode]:::ok
  B -->|否| E[createServer]:::ok
  C -->|是| F[Environment 接口]:::ok
  C -->|否| G[使用 Builder]:::ok
```

如果目标是普通浏览器开发，且没有现成 HTTP 服务，直接用 `createServer` 最省事；已有 Express、Fastify 或其他宿主时，用 middleware mode 复用连接与中间件。若运行目标不是 Node 或需要独立 worker，应优先看 Environment API 的 `RunnableDevEnvironment` / `FetchableDevEnvironment` 与自定义 transport，而不是假设 `fetchModule` 一定跨进程。只关心产物时用 `Builder`，不要为了构建启动 dev server。

### 排障：整页刷新与 504

```mermaid
flowchart TD
  accTitle: 页面整页刷新或 504 时的排查路径
  A([整页刷新或 504]):::entry --> B{改动类型}:::core
  B -->|源码| C{有 HMR 边界}:::core
  B -->|依赖| D{优化器重跑}:::core
  C -->|无| E[检查 accept 与传播]:::warn
  C -->|有| F[检查插件过滤]:::warn
  D -->|是| G[检查哈希与提交]:::warn
  D -->|否| H[检查 include 与爬取]:::warn
```

可观察症状与下一步检查需要分开。整页刷新如果由源码改动触发，先看模块是否有 `accept` 边界、插件是否用 `hotUpdate` 过滤掉了关键模块；如果由依赖改动触发，先确认优化器是否真的重跑、`needsReload` 是否因为哈希或 interop 比较为真。收到 504 时，检查它是否来自 `ERR_OUTDATED_OPTIMIZED_DEP`、`ERR_OPTIMIZE_DEPS_PROCESSING_ERROR` 或 `ERR_CLOSED_SERVER`：前两者通常伴随依赖重优化，后者通常伴随重启或关闭。

另外，`optimizeDeps.include` 只解决“已知需要预构建的包”，不解决“插件过滤掉了模块”或“HMR 边界不可达”。把 504 简单归因于缓存、把整页刷新简单归因于优化器，都会漏掉模块图和插件层的原因。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 同一 URL 并发请求，文件可能中途变化 | 请求记录开始版本，提交前与失效版本比较 | 没有文件 watcher 时用显式 revision，不要依赖时间戳 | 旧请求晚于新请求完成，断言旧结果未写入缓存 |
| 增量更新必须能退回全量 | 更新边界显式声明，无法证明就回退 | 编辑器或文档系统可能只需要 revision diff，不需要 accept 回调 | 插入一个无接受者的更新，观察是否自动全量刷新 |
| 冷启动依赖发现不确定 | 等待主要发现阶段结束再提交，失败清空发现项 | 小依赖集可以关闭等待，换取更早可用 | 首屏请求期间注入新依赖，检查是否只刷新一次 |
| 多运行时共享插件但状态不能共享 | 默认隔离，显式 opt-in 共享 | 无状态插件可共享以节省初始化成本 | 同一插件实例在两个构建中运行，检查状态是否泄露 |
| 重启期间外部还持有中间件引用 | 新实例成功后关闭旧实例，替换内部栈 | 管理后台可持有 server handle，但要保证替换是原子的 | 重启期间触发 HMR，旧事务不应发送更新 |
| 关闭时要释放 watcher、WS、bundle | 并行关闭并汇总错误，成功路径也要清理 | 资源少的服务可顺序关闭，但要保留超时与错误汇总 | 在挂起请求或写入失败时调用关闭，断言资源被释放 |

::success[把图中的四个不变量写成测试，比记住组件名更有价值]

### 已知限制与验证边界

- 本文基于 `8.5.0-beta.0` 主线源码。Environment API 仍处 release candidate，`BuilderOptions` 的共享选项带实验标记；升级版本后需要重新核对类型与默认值。
- `experimental.bundledDev` 分支与普通逐模块开发服务器不同。该分支的 HMR 交由浏览器根据运行时状态计算边界，仓库内还有未完成的 TODO，不能把本文的普通 HMR 结论直接套用到它。
- `holdUntilCrawlEnd` 默认等待静态爬取，换来更少的整页刷新；它不保证“永不刷新”。扫描器漏掉的依赖仍可能在后续请求中触发重优化。
- 单文件转换不做完整类型检查。类型错误需要独立的语言服务或构建检查，不应期待 `transformRequest` 承担全图语义分析。
- SSR Module Runner 的内部执行与自定义 transport 细节，本文只核对到 `fetchModule` 委托接口和文档给出的运行时通信模式；具体 wire protocol 材料未说明，因此没有画细粒度时序。
- 测试证据方面，`packages/vite/src/node/server/__tests__/hmr.spec.ts` 覆盖了重启期间取消 HMR；`moduleGraph.spec.ts` 与 `transformRequest.spec.ts` 覆盖了属性变体、文件失效和 pending 解析共享。它们不等于对并发、超时和所有失败分支的完整覆盖。

## 参考来源

### 相关高星 GitHub 仓库

- [rolldown/rolldown](https://github.com/rolldown/rolldown)：Vite 8 的生产打包与依赖预构建都委托给 Rolldown；对照其 Rust 打包器实现，可以理解 `buildEnvironment` 的输入输出边界。
- [vitest-dev/vitest](https://github.com/vitest-dev/vitest)：Vitest 复用 Vite 的转换与插件体系，适合观察同一套模块图与插件容器如何被测试运行时再次包装。
- [vitejs/vite-plugin-react](https://github.com/vitejs/vite-plugin-react)：官方 React 插件展示了 `hotUpdate`、导入分析与 HMR 接受边界在真实框架插件中的用法。

### 相关深度文章与官方资料

- [Why Vite](https://vite.dev/guide/why.html)：官方对开发期按需服务、依赖预构建与生产打包分工的说明，是理解系统全景的出发点。
- [Dependency Pre-Bundling](https://vite.dev/guide/dep-pre-bundling.html)：解释 CommonJS/UMD 兼容、请求合并与 `optimizeDeps` 的缓存和刷新行为。
- [Environment API](https://vite.dev/guide/api-environment.html)：说明为什么每个环境需要独立的插件管线、模块图与 `transformRequest`，以及 `RunnableDevEnvironment` 的边界。
- [Environment API for Frameworks](https://vite.dev/guide/api-environment-frameworks.html)：从框架视角展示 `runner.import`、`fetchModule` 与多环境构建的组织方式。
- [HMR API](https://vite.dev/guide/api-hmr.html)：给出 `import.meta.hot` 的公开契约，可与本文的模块图边界和 `Update` 载荷互相对照。
- [Vite 8.0 is out](https://vite.dev/blog/announcing-vite8.html)：官方发布说明确认 Vite 8 将 Rolldown 作为统一的 Rust 打包器。
- [Rolldown 官方文档](https://rolldown.rs/)：查询构建 API、输出生命周期与插件接口，理解 `buildEnvironment` 为何要显式 `close` bundle。
