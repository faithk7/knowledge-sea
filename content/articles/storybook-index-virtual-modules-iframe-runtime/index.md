---
slug: storybook-index-virtual-modules-iframe-runtime
title: Storybook 源码导读：索引、虚拟模块与 iframe 运行时
summary: 从 Story Index、按需导入的虚拟模块、Preview 运行时和跨 iframe Channel 四条主线，拆解 Storybook 如何连接 Node 控制面与浏览器渲染面，并给出可迁移的实现契约与边界测试。
topics:
- open-source
tags:
- architecture
- runtime
- typescript
- react
- ui
language: zh
status: published
access: free
published_at: 2026-12-05T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/storybookjs/storybook
  references:
  - https://deepwiki.com/storybookjs/storybook
  generated_at: 2026-12-24T02:46:33.251Z
---

## 核心结论

- Storybook 的运行时有三块清晰边界：**Node 控制面**负责配置、索引和构建；**Manager**负责导航与插件 UI；**Preview iframe**负责真正执行并渲染 story。
- ==Story Index 是按需加载的路由表，不是故事执行结果的集合==。Node 只提取 `id/title/importPath/tags` 等元数据，浏览器选中条目后才 `import()` 对应的 CSF。
- 两条一致性边界决定正确性：索引侧用 `revision` 丢弃过期计算结果，渲染侧用 `currentRender` 与 `AbortController` 拒绝过期渲染提交状态。

::principle[先索引、后执行]

## 背景

Storybook 是前端的组件工作台：它把组件与 story 放进独立的 iframe 中渲染，同时提供侧边栏、Controls、Docs 和测试入口。官方 [Builder API](https://storybook.js.org/docs/builders/builder-api) 把它描述为可插拔的编译与预览服务，而不是单一打包器。

理解源码前先区分三个扩展点。它们经常被混用，但职责完全不同：

| 概念 | 职责 | 例子 | 本文对应位置 |
| --- | --- | --- | --- |
| Renderer | 把框架组件挂到 DOM，提供 `renderToCanvas` | React、Vue、Web Components | Preview 运行时 |
| Builder | 编译并服务 preview iframe，实现 `start`、`build`、`bail` | Vite、Webpack | 预览构建面 |
| Framework | 组合 renderer、builder 与框架配置 | `@storybook/react-vite` | preset 解析 |

本文按仓库 `next` 分支当前源码核对，主线是 `core-server`、Story Index、Preview 运行时和 Vite builder。Webpack builder 与各框架 preset 的内部实现材料未展开，只在共享契约层讨论。

## 深入分析

接下来沿一个调用链读系统：先看组件和进程边界，再拆七个核心组件，然后用四条时序链路把它们串起来，最后抽出四个可迁移的机制。

读的时候可以一直问三个问题：**谁拥有状态**，**谁有权提交结果**，**失败后谁负责清理**。这三个问题比记住文件名更重要。

## 系统全景

先看一个真实用例：开发者在本地执行 `storybook dev -p 6006`，修改 `Button.stories.tsx` 并保存，期望 Manager 侧边栏更新 title/tags，Preview 画布显示新 args 的渲染结果，同时不重启 Node 进程。

```mermaid
flowchart TD
  accTitle: Storybook 本地运行时的组件与进程边界
  subgraph Node[Node 进程]
    CLI([CLI 启动]):::entry
    CORE[core-server]:::core
    INDEX[(Story Index)]:::store
    VITE[Vite builder]:::core
  end
  subgraph Browser[浏览器]
    MANAGER[Manager UI]:::entry
    CHANNEL[Channel 传输]:::async
    PREVIEW[Preview]:::core
    RENDERER[Renderer]:::external
  end
  CLI -->|加载配置| CORE
  CORE -->|生成索引| INDEX
  CORE -->|托管预览| VITE
  CORE <-->|事件| CHANNEL
  CORE -->|HTTP| MANAGER
  VITE -->|生成页面| PREVIEW
  MANAGER <-->|消息| CHANNEL
  CHANNEL <-->|消息| PREVIEW
  PREVIEW -->|渲染| RENDERER
```

这个用例同时受三条约束。浏览器不能直接读磁盘，所以文件匹配与 CSF 索引必须留在 Node；Manager 与 Preview 可能不同源，还会被 Composition 嵌进多个 iframe，不能靠共享内存传状态；侧边栏只需要元数据，不能为了列目录就执行全部 story 模块。

因此 Storybook 把“发现故事”和“执行故事”拆开。Node 产出可序列化的 `StoryIndex`，浏览器拿到条目后再用生成的 `importFn` 加载单个 CSF。Manager 与 Preview 之间只传可序列化事件，不互相依赖模块实例。

| 子系统 | 组件 | 主要功能 | 调用方 → 输入输出 | 状态归属 | 源码 |
| --- | --- | --- | --- | --- | --- |
| Node 控制面 | `loadStorybook`、`buildDevStandalone`、`buildStaticStandalone` | 解析配置、两轮 preset、产出 `Options` | 嵌入式调用 / CLI → `configDir` 与参数 → `Options` | `Options`、`globalThis.FEATURES`、channel 槽 | `code/core/src/core-server/load.ts`、`.../build-dev.ts`、`.../build-static.ts` |
| Node 控制面 | `storybookDevServer`、`registerIndexJsonRoute` | HTTP 服务、中间件、索引路由、watcher | CLI → `Options` 与请求 → HTML/JSON、失效事件 | HTTP server、watcher、change detection | `code/core/src/core-server/dev-server.ts`、`.../utils/index-json.ts` |
| Node 控制面 | `StoryIndexGenerator` | 把文件切成 story/docs 条目并排序 | dev server / Vite codegen → specifiers 与文件 → `StoryIndex` | per-file slots、`revision`、`settled`、`pending` | `code/core/src/core-server/utils/StoryIndexGenerator.ts` |
| 预览构建面 | `builder-vite` | 编译并在 dev 服务 iframe，生产输出静态文件 | `storybookDevServer` → `Options` → 中间件、虚拟模块、构建产物 | Vite dev server、模块图 | `code/builders/builder-vite/src/index.ts` |
| 浏览器运行时 | `PreviewWeb`、`StoryStore`、`StoryRender` | 首次加载、按需取 story、准备与渲染 | iframe bootstrap / Channel 事件 → 渲染 DOM 与阶段事件 | `StoryStore`、`StoryRender`、args 与 globals | `code/core/src/preview-api/modules/preview-web/`、`.../store/StoryStore.ts` |
| 浏览器运行时 | `Channel`、`PostMessageTransport`、`WebsocketTransport` | 在 manager、preview、server 之间转发事件 | Manager / Preview / server → 事件 → 监听器 | 未就绪缓冲、连接集合 | `code/core/src/channels/main.ts`、`.../postmessage/index.ts`、`.../websocket/index.ts` |
| 浏览器运行时 | `ManagerProvider`、`AddonStore` | 组合管理端 API、渲染面板与插件 | manager 入口 / addon 注册回调 → React UI 与 API | manager store、addon registry | `code/core/src/manager-api/root.tsx`、`.../lib/addons.ts` |

这里的职责划分不是按技术栈切的。`core-server` 不关心框架组件怎么挂载，Preview 不关心文件系统与 glob，builder 不关心侧边栏怎么排序。合并任何一条边界都会立刻引入一种具体故障：

| 如果合并边界 | 直接后果 | 当前替代 |
| --- | --- | --- |
| Node 为建索引直接执行 story 模块 | 慢、需要运行时依赖，还会触发模块顶层副作用 | 索引器只读 AST / 源码，运行时才 `import()` |
| Manager 与 Preview 共用 JS 环境 | 框架运行时、组件代码与侧边栏耦合，Composition 无法隔离 | iframe + PostMessage / WebSocket |
| Builder 写死在 core-server 里 | 无法切换 Vite / Webpack，也无法让框架贡献构建配置 | `Builder` 接口 + preset 链 |
| Manager 直接调用 Preview 的函数 | 跨源、跨进程、跨 iframe 都不可行 | `Channel` + transport |

## 核心组件逐一拆解

下面按三个子系统展开。每个组件先说职责边界，再看图和源码，最后就地收束设计与实践。

### 子系统 A：Node 控制面

它负责“把配置变成可执行环境”，不负责写 Storybook 的 DOM。三块组件共享 `Options` 与 `Channel`，但各自持有不同的运行时状态。

#### 组件：`loadStorybook`

`loadStorybook` 把 `main.ts`、preset、CLI 参数合并成可复用的 `Options`。它不创建 HTTP 服务，也不启动 builder，供嵌入式调用者与测试插件复用；CLI 另有内联的两轮编排，并额外创建 server、channel 与 builder。

```mermaid
flowchart TD
  accTitle: 两轮 preset 如何解析 builder
  A([读取 main 配置]):::entry --> B[第一轮 presets]:::core
  B --> C[解析 builder]:::core
  C --> D[加入构建预设]:::core
  D --> E[第二轮 presets]:::core
  E --> F[返回最终配置]:::ok
```

图里第一轮只解析 `renderer` 和 `builder`，因为 builder 可能自带 preset；只有先知道 builder，才能把它的 preset 加入第二轮。第二轮才固化完整 preset 链、features 与 channel。若合并成一轮，builder 贡献的配置就会来不及进入 `Options`。

`code/core/src/core-server/load.ts` 中的 `loadStorybook`（节选；注释为讲解补充）。CLI 的 `buildDevStandalone` 在第二轮前还会先创建 HTTP server，并用 `getServerChannel` 建真实 channel。

```ts
// 节选：code/core/src/core-server/load.ts
const config = await loadMainConfig(options);
const { framework } = config;
const corePresets = [];
const frameworkName = typeof framework === 'string' ? framework : framework?.name;
if (frameworkName) corePresets.push(join(frameworkName, 'preset'));

// 第一轮只解析 renderer 与 builder，避免在 builder 尚未加入时冻结配置。
let presets = await loadAllPresets({ corePresets, ...options, isCritical: true, channel });
const { renderer, builder } = await presets.apply('core', {});
const resolvedRenderer = renderer && resolveAddonName(options.configDir, renderer, options);
const builderName = typeof builder === 'string' ? builder : builder?.name;

if (builderName) {
  // 路径解析省略；builderPresetDir 指向已安装 builder 的包目录。
  // 找到 builder 自己的 preset，第二轮才能把其插件与默认值合并进来。
  const builderPreset = safeResolveModule({ specifier: join(builderPresetDir, 'preset.js') });
  if (builderPreset) corePresets.push(builderPreset);
}

const commonPreset = join(resolvePackageDir('storybook'), 'dist/core-server/presets/common-preset.js');
presets = await loadAllPresets({
  corePresets: [commonPreset, ...(resolvedRenderer ? [resolvedRenderer] : []), ...corePresets],
  ...options,
  channel,
});
const features = await presets.apply('features');
globalThis.FEATURES = features;
return { ...options, channel, presets, features } as Options;
```

```mermaid
flowchart TD
  accTitle: loadStorybook 的输入、输出与副作用
  N0["configDir 与 CLI 参数"]
  N1["loadStorybook"]
  N2["Options"]
  N3["globalThis.FEATURES"]
  N4["全局 channel 槽"]
  N0 -->|"传入配置与参数"| N1
  N1 -->|"返回完整 preset 链"| N2
  N1 -->|"写入 FEATURES"| N3
  N1 -->|"写入 channel 槽"| N4
```

它保证两个不变量：调用方传入的 `channel` 不会被替换；返回的 `Options` 已经包含完整 preset 链。输入是 `configDir` 与 CLI 参数，输出是 `Options`，副作用只是写入 `globalThis.FEATURES` 和全局 channel 槽。

##### 设计与实践

- **核心设计**：用两轮 preset 将“发现 builder”和“加载完整配置”分开。
- **不变量**：第一轮必须产出 `builder`；最终 `Options` 必须携带完整 preset 链和同一个 `channel`。
- **防住故障**：避免 builder 自带 preset 尚未加入时配置就被冻结，也避免调用方自建 channel 被悄悄替换。
- **迁移实践**：适用于插件会贡献下一阶段配置的系统；代价是启动多一次解析，更简单的替代是单轮加载。最小契约是第一轮只读元数据，第二轮才允许合并。
- **边界测试**：让 builder preset 在第二轮注入一个配置键，断言最终 `Options` 包含该键。

#### 组件：`storybookDevServer` 与 `registerIndexJsonRoute`

`storybookDevServer` 是 Node 侧的编排器：它创建 Polka 应用，挂安全与缓存中间件，注册 `/index.json`，再让 manager builder 与 preview builder 接入同一个 router。它不解析 story，也不负责 React 面板。

```mermaid
flowchart TD
  accTitle: 开发服务器如何启动并回收失败资源
  A([dev server]):::entry --> B[注册安全与缓存中间件]:::core
  B --> C[挂索引路由]:::core
  C --> D[启动 Manager]:::core
  D --> E[启动 Preview]:::core
  E --> F{预览启动成功}:::warn
  F -->|否| G[回收并抛错]:::danger
  F -->|是| H([监听端口并启动变更检测]):::ok
```

图中 `/index.json` 与 manifests 都注册在 preview builder 之前。源码注释说明，这是为了防止 builder 的 catch-all 中间件先响应这些请求。启动顺序则是 manager builder 先、preview builder 后，因为 Manager 页面必须先能被 serving。

preview 启动失败时，`catch` 会设置 `process.exitCode = 1`，清理 change detection，再分别 `bail()` manager 与 preview，最后重新抛出错误。若 `app.listen` 或索引初始化失败，另一个 `catch` 也会做同样的清理。重抛保证调用方仍能看到失败原因。

`code/core/src/core-server/dev-server.ts` 的失败清理（节选；注释为讲解补充）：

```ts
// 节选：code/core/src/core-server/dev-server.ts
previewResult = await previewBuilder
  .start({ startTime: process.hrtime(), options, router: app, server, channel: options.channel })
  .catch(async (e: unknown) => {
    process.exitCode = 1;
    // 先停掉 watcher 与 builder，避免失败后进程还持有文件句柄或端口。
    await disposeChangeDetectionRuntime();
    await managerBuilder?.bail().catch(() => undefined);
    await previewBuilder?.bail().catch(() => undefined);
    throw e;
  });
```

| 失败点 | 可观察结果 | 本函数中的责任方 |
| --- | --- | --- |
| preview builder `start` 拒绝 | 退出码变为 1，错误继续抛出 | `catch` 清理 change detection 与两个 builder |
| `listen` 或索引 promise 拒绝 | 启动流程失败，错误继续抛出 | 启动后的 `catch` 清理两个 builder |
| manager builder `start` 拒绝 | 函数直接拒绝 | 本函数未单独 catch，材料未说明调用方清理策略 |
| `SIGINT` / `SIGTERM` | 清理后退出 | 信号处理器调用 dispose 后 `process.exit(0)` |

索引失效不是每次文件事件都立即广播：`registerIndexJsonRoute` 先做 100ms debounce，且 `watchConfig` 只在 preview 配置变化时 `invalidateAll()`。

`code/core/src/core-server/utils/index-json.ts` 的失效监听（节选；注释为讲解补充）：

```ts
// 节选：registerIndexJsonRoute
const maybeInvalidate = debounce(
  () => channel.emit(STORY_INDEX_INVALIDATED),
  DEBOUNCE,
  { edges: ['leading', 'trailing'] }
);

watchStorySpecifiers(normalizedStories, { workingDir }, async (path, removed) => {
  // 文件事件只让对应 specifier 的 slot 失效；预览配置变化才 invalidateAll。
  (await startedGenerator)?.invalidate(path, removed);
});
```

##### 设计与实践

- **核心设计**：用“编排器”集中管理 HTTP 生命周期，把真正的编译委托给 builder。
- **不变量**：任何已启动的 builder 或 watcher 在启动失败时都必须被回收；索引路由必须先于 catch-all 中间件。
- **防住故障**：避免 preview 失败后留下 Vite 服务、文件 watcher 或未关闭端口，导致下次启动端口占用。
- **迁移实践**：适用于一个请求入口要协调多个可插拔服务的场景；代价是需要为每个服务约定 `bail`，更简单的替代是单服务进程。最小契约是 `start` 返回可关闭句柄，失败路径统一释放。
- **边界测试**：让 preview builder 的 `start` 抛出错误，断言 manager 与 preview 的 `bail` 都被调用，且进程退出码非零。

#### 组件：`StoryIndexGenerator`

`StoryIndexGenerator` 负责把 glob 匹配到的文件切成 story/docs 条目。它不执行 story，也不关心侧边栏；输出是一个可序列化的 `StoryIndex`，包含 `id`、`title`、`importPath`、`tags` 等路由信息。

```mermaid
flowchart TD
  accTitle: 文件如何变成 Story Index
  A([匹配故事文件]):::entry --> B[逐文件 extract]:::core
  B --> C{文件类型}:::core
  C -->|故事| D[CSF indexer]:::core
  C -->|文档| E[MDX 分析]:::core
  C -->|异常| F[抛索引错误]:::danger
  D --> G[去重与排序]:::core
  E --> G
  G --> H[(StoryIndex)]:::store
```

`extract` 捕获异常后返回 `ErrorEntry`，但 `buildIndex` 会收集所有错误，只要 `errors.length > 0` 就抛出 `MultipleIndexingError`。所以当前实现不是“部分可用索引”：`/index.json` 会返回 500，直到文件被修好或再次失效。 ::warning[当前索引是 fail-fast 的，一个坏文件会让整个 index.json 失败]

`code/core/src/core-server/utils/StoryIndexGenerator.ts` 的缓存字段（节选；注释为讲解补充）：

```ts
// 节选：StoryIndexGenerator 的实例字段
private specifierToSlots = new Map<NormalizedStoriesSpecifier, Map<Path, Slot>>();
private revision = 0;
private settled?: { revision: number } & ({ value: IndexAndStats } | { error: Error });
private pending?: Promise<IndexAndStats>;
private nextInvalidation = Promise.withResolvers<void>();

// 每个文件一个 slot；invalidate 只清空对应 slot，下一次计算重新提取该文件。
type Slot = { extracted?: Promise<Extracted> };
```

状态归属很集中：`slots` 缓存每个 specifier 下的文件提取结果，`revision` 是逻辑版本，`settled` 保存已提交结果或错误，`pending` 让并发请求共享计算。输入文件的失败不会变成一条坏条目，而会变成一个失败快照。

##### 设计与实践

- **核心设计**：用 per-file slot 做增量缓存，用 revision 做提交闸门，用 `pending` 合并并发请求。
- **不变量**：只有 `revision` 仍一致时结果才能写入 `settled`；一个失败文件不能被包装成“可用条目”混进索引。
- **防住故障**：避免构建中删除/修改文件后，旧索引被缓存覆盖；避免并发访问重复提取与重复报错。
- **迁移实践**：适用于构建结果可序列化、失效粒度较细的系统；代价是任何错误都会让整份快照不可用，更简单的替代是每次请求全量重算。最小契约是版本号、共享 Promise、失败也按版本缓存。
- **边界测试**：在 `buildIndex` 期间删除一个 story 文件，断言旧修订的结果不会提交，下一次 `getIndex` 返回删除后的条目集合。

### 子系统 A 的设计与实践

- **分工**：`loadStorybook` 解析配置，`storybookDevServer` 管 HTTP 与生命周期，`StoryIndexGenerator` 管元数据快照。
- **共同保证**：builder 只在完整 `Options` 上启动；preview 启动失败会回收已启动资源；索引只提交修订号一致的结果。
- **设计取舍**：索引失败是全局 fail-fast，而不是部分可用；这换来快照一致性，但牺牲了单文件容错。
- **迁移实践**：适用于控制面必须稳定、数据面按需执行的系统；代价是运行时状态分散在多个组件，更简单的替代是控制面与渲染同进程。最小契约是 `Options` 可复现、索引有版本号、启动失败可回收。
- **边界测试**：删除 story 文件的同时触发索引构建，旧结果不得提交；下一次请求必须看到删除后的条目。

### 子系统 B：预览构建面

它只负责把 Storybook 的 preview 应用编译出来并接到 Node 服务上。它不决定侧边栏结构，也不执行 story 的 `play` 函数。

#### 组件：`builder-vite`

`builder-vite` 实现 `Builder` 契约：dev 模式下创建一个 middleware 模式的 Vite server，生产模式下调用 Vite build。它同时承担故事导入、虚拟模块、HMR 和静态输出的适配。

```mermaid
flowchart TD
  accTitle: Vite builder 的开发与生产分支
  A([构建器启动]):::entry --> B[创建 Vite 服务]:::core
  B --> C{命令类型}:::core
  C -->|开发| D[注册 iframe]:::async
  C -->|构建| E[页面作为入口]:::core
  D --> F([加载 iframe]):::ok
  E --> G[(静态输出目录)]:::store
```

dev 分支调用 `createViteServer`，把 Vite 设为 `middlewareMode: true`，然后执行 `router.get('/iframe.html', iframeHandler)` 与 `router.use(server.middlewares)`。Vite 不自己监听端口，所有请求都经过 Storybook 的 Polka 应用。生产分支把 `iframe.html` 作为 build entry，并设置 `emptyOutDir: false`，因为 Storybook 已经把 manager 与静态资源放进输出目录。

Builder 把打包器差异收敛成一组生命周期方法，Vite 适配器只需要实现这些入口：

```mermaid
classDiagram
  accTitle: Builder 契约与 Vite 适配器
  class Builder {
    <<interface>>
    +start()
    +build()
    +bail()
  }
  class BuilderVite {
    <<module>>
    +start()
    +build()
    +bail()
  }
  class Options
  class Presets {
    +apply()
  }
  class Channel
  class StoryIndexGenerator
  class StoryIndex
  Builder <|.. BuilderVite
  Builder ..> Options
  Options o-- Presets
  Options --> Channel
  Presets ..> StoryIndexGenerator : apply
  StoryIndexGenerator ..> StoryIndex
```

契约里最关键的是 `start` 可返回 `{ stats, totalTime, bail }`，`build` 可返回 stats；`bail` 则是独立方法，供启动失败时调用。`Presets` 通过 `apply('storyIndexGenerator')` 提供索引生成器，builder 的虚拟模块再读取该生成器。

图中 `BuilderVite` 是模块占位，对应 `code/builders/builder-vite` 入口，不是源码类；`ViteBuilder` 是该入口使用的类型别名。模块只列启动路径实际调用的方法。`Builder` 类型还声明 `getConfig` 等成员，当前入口未导出它，本文不将其视为已核验的 Vite 行为。

`code/builders/builder-vite/src/plugins/code-generator-plugin.ts` 的虚拟模块加载（节选；注释为讲解补充）：

```ts
// 节选：codeGeneratorPlugin 的 load 钩子
case getResolvedVirtualModuleId(SB_VIRTUAL_FILES.VIRTUAL_STORIES_FILE): {
  const storyIndexGenerator = await storyIndexGeneratorPromise;
  const index = await storyIndexGenerator?.getIndex();
  // 每次请求虚拟模块都读取当前索引；索引生成器自己负责缓存与失效。
  return generateImportFnScriptCode(index, await getModuleImporter(options));
}
```

```mermaid
flowchart TD
  accTitle: 开发时文件变化为何触发 HMR
  N0["文件变化"]
  N1["索引失效"]
  N2["虚拟模块重建"]
  N3["HMR"]
  N0 -->|"导致索引失效"| N1
  N1 -->|"触发虚拟模块重建"| N2
  N2 -->|"更新并触发 HMR"| N3
```

这段代码把路径到模块的映射固化在构建期，把导入动作留到运行时。开发时 `configureServer` 监听 `onInvalidated`，让 Vite 重新生成 `importFn`；因此“文件变化 → 索引失效 → 虚拟模块重建 → HMR”是一条链。

##### 设计与实践

- **核心设计**：用 `Builder` 接口隔离打包器，dev 走中间件、生产走入口构建，但共享同一套虚拟模块生成逻辑。
- **不变量**：`importFn` 只能映射当前 Story Index 中出现的路径；静态构建不能清掉 Storybook 已放入输出目录的资源。
- **防住故障**：避免所有故事被急切打进一个包；避免 Vite 的 build 清理把 manager 资源删掉；避免 dev 与 build 行为分叉。
- **迁移实践**：适用于同一应用需要两种编译目标、且外部工具要接入固定入口的场景；代价是为每个打包器写适配器，更简单的替代是只支持一种构建器。最小契约是 `start`、`build`、`bail` 与内容寻址的虚拟模块。
- **边界测试**：dev 请求 `/iframe.html` 返回 HTML 且能加载虚拟 stories 模块；build 后输出目录同时包含 `index.html`、`iframe.html` 与按需加载的 chunk。

### 子系统 B 的设计与实践

- **分工**：`core-server` 决定何时启动、挂在哪里；`builder-vite` 决定如何编译、如何提供 iframe 与 HMR；`StoryIndexGenerator` 提供条目来源。
- **共同保证**：预览入口在 dev 与 build 中语义一致，story 模块始终按索引导入，输出目录不被 Vite 误清空。
- **设计取舍**：builder 接口把复杂度从 core 推给适配器，换来多打包器支持；代价是 builder 必须自己实现 HMR、配置合并和静态输出约定。
- **迁移实践**：适用于工具链可插拔的 CLI；代价是接口面较大，更简单的替代是把构建逻辑内聚到一个模块。最小契约是统一的 `start` / `build` / `bail` 与稳定的虚拟模块 ID。
- **边界测试**：用一个只被索引、但从未被选中的 story 构建项目，断言它没有进入首屏入口 chunk，而是由动态 import 请求。

### 子系统 C：浏览器运行时与通信

Manager 与 Preview 在浏览器内是两个独立上下文：Manager 负责导航与插件 UI，Preview 负责 story 执行。两者不共享状态，只通过 Channel 传事件。

#### 组件：Preview 运行时

`PreviewWeb` 是 iframe 内的运行时入口。它从 URL 解析选择、请求 `index.json`、按需加载 CSF，再把 story 交给 `StoryRender`。`StoryStore` 保存已加载的定义与 args，`StoryRender` 保存一次渲染的生命周期。

```mermaid
classDiagram
  accTitle: Preview 运行时的类型关系
  class Preview {
    +importFn
    +channel
    +storyRenders
    +initialize()
    +onUpdateArgs()
  }
  class PreviewWithSelection {
    +selectionStore
    +currentRender
    +selectSpecifiedStory()
    +renderSelection()
  }
  class StoryStore {
    +storyIndex
    +projectAnnotations
    +args
    +loadStory(storyId)
  }
  class StoryRender {
    +id
    +phase
    +prepare()
    +render()
    +teardown()
  }
  class Channel {
    +emit()
    +on()
  }
  class ArgsStore
  class StoryIndexStore
  class PreparedStory
  Preview <|-- PreviewWithSelection
  Preview *-- StoryStore
  Preview o-- StoryRender
  Preview --> Channel
  StoryStore *-- ArgsStore
  StoryStore *-- StoryIndexStore
  StoryStore ..> PreparedStory
  StoryRender ..> StoryStore
```

图中的组合关系对应源码里的字段所有权：`Preview` 持有可选的 `StoryStore`，`StoryStore` 持有 `ArgsStore` 与 `StoryIndexStore`；`Preview` 用数组跟踪多个 `StoryRender`，所以是聚合而不是组合。`PreparedStory` 是 TS 类型，不是运行时类，这里用类图表示“被依赖的返回值形状”。

类型只覆盖结构，状态边界仍靠运行时检查：

| 约束 | 类型保证 | 运行时检查 |
| --- | --- | --- |
| `PreviewWithSelection` 继承 `Preview` | 是，继承与重写签名在编译期检查 | 不涉及 |
| `Builder` 有 `start` / `build` / `bail` | 是，适配器导入时检查形状 | `MissingBuilderError` 等启动期错误 |
| Channel 事件字段 | 是，`ChannelEvent` 限定 `type/args/from` | origin、token、`page` 角色与事件方向 |
| 只有当前 render 能提交状态 | 否，TS 不表达“这次调用是否已被接管” | `currentRender !== render`、`torndown` 与 `AbortSignal` |

| 触发条件 | 入口 | 可观察结果 |
| --- | --- | --- |
| 首次打开 iframe URL | `selectSpecifiedStory` | 从 `selectionSpecifier` 选中条目，发出 `STORY_SPECIFIED` 与 `CURRENT_STORY_WAS_SET` |
| Manager 切换故事 | `onSetCurrentStory` | 更新 selection，`renderSelection` 重建 render |
| Manager 修改 args | `onUpdateArgs` | 更新 `ArgsStore`，对匹配的 render 执行 `rerender` 或 `remount`，再发 `STORY_ARGS_UPDATED` |
| HMR 或索引失效 | `onStoriesChanged` | 更新 store 的 index 与 importFn，重新渲染当前选择 |

`code/core/src/preview-api/modules/preview-web/Preview.tsx` 的 `onUpdateArgs`（节选；注释为讲解补充）：

```ts
// 节选：Preview.onUpdateArgs
async onUpdateArgs({ storyId, updatedArgs }: { storyId: StoryId; updatedArgs: Args }) {
  if (!this.storyStoreValue) {
    throw new CalledPreviewMethodBeforeInitializationError({ methodName: 'onUpdateArgs' });
  }
  this.storyStoreValue.args.update(storyId, updatedArgs);

  await Promise.all(
    this.storyRenders
      .filter((r) => r.id === storyId && !r.renderOptions.forceInitialArgs)
      .map((r) =>
        // 使用 mount 的 story 需要重新挂载；普通 story 只需要用新 args 重渲染。
        r.story && r.story.usesMount ? r.remount() : r.rerender()
      )
  );

  // 等 render 结束后再确认，Manager 拿到的是已经应用过的 args。
  this.channel.emit(STORY_ARGS_UPDATED, {
    storyId,
    args: this.storyStoreValue.args.get(storyId),
  });
}
```

```mermaid
flowchart TD
  accTitle: 确认事件为何只在 render 成功后发出
  N0["Manager"]
  N1["ArgsStore"]
  N2["onUpdateArgs"]
  N3["render"]
  N4["确认事件"]
  N0 -->|"事件请求修改 args"| N2
  N2 -->|"先写 store"| N1
  N2 -->|"再驱动 render"| N3
  N3 -->|"render 抛错中止"| N2
  N2 -->|"成功后发确认"| N4
```

这段代码把 args 的所有权留在 `ArgsStore`：Manager 只能通过事件请求修改，不能直接改 Preview 内存。`onUpdateArgs` 先写 store，再驱动 render，最后发确认事件；若 render 抛错，确认事件不会发出。

##### 设计与实践

- **核心设计**：把“故事定义”“实时参数”“一次渲染”拆成 `StoryStore`、`ArgsStore`、`StoryRender` 三个对象。
- **不变量**：args 状态只由 `ArgsStore` 写入；阶段推进经过 `StoryRender.runPhase`，异常由 `catch` 收敛到 `errored`；`StoryStore` 不能被 Manager 直接修改。
- **防住故障**：避免 Manager 与 Preview 各存一份 args 后漂移；避免旧 render 的异步回调覆盖新 render 的阶段；避免 HMR 后继续使用过期 CSF。
- **迁移实践**：适用于长生命周期 UI 同时存在“定义数据”和“每次渲染上下文”的场景；代价是对象多、异步链长，更简单的替代是每次选择重建整个 store。最小契约是 args 单一写入点、render 身份标识、异步回调可取消。
- **边界测试**：同时触发两次 `UPDATE_STORY_ARGS`，让第一次的 `rerender` 慢于第二次；最终 DOM 必须反映第二次 args，且 `STORY_ARGS_UPDATED` 的 payload 与 store 一致。

#### 组件：Channel

`Channel` 是 EventEmitter 与 transport 的组合。它不解释业务事件，只负责把 `{ type, args, from }` 送给本端监听器，并交给每个 transport 发往对端。transport 决定载体是 PostMessage 还是 WebSocket。

```mermaid
flowchart TD
  accTitle: 事件如何经过 Channel 到达对端
  A([emit 事件]):::entry --> B{存在 transport}:::core
  B -->|是| C[发送对端]:::async
  B -->|否| D[仅本地监听]:::core
  C --> E[对端接收]:::core
  E --> F[触发本地监听]:::ok
  D --> F
```

`emit` 先构造事件信封，再对每个 transport 调用 `send`，最后处理本地监听器。事件里没有共享引用，跨端只传可序列化值；源码为此使用 `telejson`，并限制深度。`ServerChannelTransport` 还会校验 token、Origin、`page` 角色，并依据 `CORE_EVENT_SENDERS` 拒绝方向不对的事件。

`code/core/src/channels/websocket/index.ts` 的缓冲逻辑（节选；注释为讲解补充）：

```ts
// 节选：WebsocketTransport
send(event: any) {
  if (this.isClosed) return;
  // 连接尚未 open 时先入队，避免 Manager 在 iframe 初始化前发出的订阅事件丢失。
  if (!this.isReady) this.sendLater(event);
  else this.sendNow(event);
}

private flush() {
  const { buffer } = this;
  this.buffer = [];
  buffer.forEach((event) => this.send(event));
}
```

WebSocket 关闭时，transport 注入 `CHANNEL_WS_DISCONNECT`，payload 含 `wasOpen`。Manager 用 `wasOpen` 区分“连接丢失”与“从未连上”，前者会探测服务器并重载；这样“通道断开”不会被误认为“故事加载失败”。

##### 设计与实践

- **核心设计**：把事件语义与传输载体分离，用 transport 统一 `send` 与 `setHandler`。
- **不变量**：事件只携带可序列化数据；未就绪的发送必须缓冲；连接关闭必须显式产生断开事件。
- **防住故障**：避免 iframe 尚未挂载时丢事件；避免把 WebSocket 断开显示成 story 异常；避免未授权页面向 Manager 注入事件。
- **迁移实践**：适用于跨 iframe、跨源、跨进程的事件总线；代价是序列化、异步时序和调试复杂度，更简单的替代是同进程 EventEmitter。最小契约是事件信封、缓冲与 flush、断开事件、发送方校验。
- **边界测试**：在 WebSocket 尚未 open 时连续 `send` 三条事件，open 后断言按入队顺序全部发出；错误 Origin 的连接不得进入 handler。

#### 组件：Manager 运行时

`ManagerProvider` 是管理端的插件宿主。它不解析 story，也不渲染 canvas；它把 addon 模块的 `state` 与 `api` 合并成一个 `API`，再运行 addon 注册回调。Manager 的界面由这些 API 驱动，Preview 只通过事件告知状态。

```mermaid
flowchart TD
  accTitle: Manager 如何在首次渲染前完成 API 组合
  A([管理页加载]):::entry --> B[创建通道]:::core
  B --> C[安装 Channel]:::core
  C --> D[创建 Provider]:::core
  D --> E[合并状态与 API]:::core
  E --> F[执行 handleAPI]:::core
  F --> G[执行插件注册]:::async
  G --> H([渲染界面]):::ok
```

`ManagerProvider` 在构造函数里初始化所有 module，合并每个 module 返回的 `state` 与 `api`，最后调用 `provider.handleAPI(this.api)`。`handleAPI` 再执行 `AddonStore.loadAddons(api)`。因此 addon 注册回调里既能读到完整的 API，也能在首次 render 前写入过滤条件等状态。

`code/core/src/manager-api/root.tsx` 的同构组合（节选；注释为讲解补充）：

```ts
// 节选：ManagerProvider 构造函数
this.modules = [
  provider, channel, addons, layout, notifications, settings, shortcuts,
  stories, refs, globals, url, version, whatsnew, openInEditor,
].map((m) => m.init({ ...routeData, ...optionsData, ...apiData, state: this.state, fullAPI: this.api }));

const state = getInitialState(this.state, ...this.modules.map((m) => m.state!));
const api: API = Object.assign(this.api, { navigate }, ...this.modules.map((m) => m.api));
this.state = state;
this.api = api;

// API 组合完成后再执行 addon 注册，避免回调读到半成品 API。
props.provider.handleAPI(this.api);
```

```mermaid
flowchart TD
  accTitle: AddonStore 重复注册与 channel 缺失
  N0["AddonStore"]
  N1["重复注册"]
  N2["后注册回调"]
  N3["getChannel"]
  N4["一次性 mock"]
  N0 -->|"再次注册同 id"| N1
  N1 -->|"先发出警告"| N0
  N0 -->|"接收后注册回调"| N2
  N2 -->|"覆盖已有配置"| N0
  N0 -->|"调用 getChannel"| N3
  N3 -->|"真实 channel 未安装"| N4
  N3 -->|"返回且不缓存"| N0
```

`AddonStore` 是全局单例，按 `id` 保存 loader、elements 与 config；重复注册会先警告，然后由后注册的回调覆盖。真实 channel 未安装时，`getChannel` 返回一次性 mock 且不缓存，避免早期读取“毒化”运行时。

##### 设计与实践

- **核心设计**：以 module 为单位组合 state 与 API，addon 只通过注册回调扩展。
- **不变量**：`API` 必须先组合完成，再执行 `loadAddons`；真实 channel 必须在首次 render 前安装，mock 不能被缓存。
- **防住故障**：避免 addon 在构造阶段读到不存在的 API；避免早期读取 mock channel 导致真实 channel 永远无法接管；让重复注册至少发出警告，而不是完全静默。
- **迁移实践**：适用于插件需要扩展统一 API 的前端宿主；代价是全局单例与初始化顺序耦合，更简单的替代是显式依赖注入。最小契约是模块 `init` 返回 `state` 与 `api`，并在 API 完成后才加载插件。
- **边界测试**：注册一个在回调中调用 `api.setFilter` 的 addon，断言首次 render 就带上该 filter；在 `setChannel` 前读取 `getChannel`，断言设置后 `ready()` 返回真实 channel。

### 子系统 C 的设计与实践

- **分工**：Preview 拥有“渲染什么、何时能提交”，Manager 拥有“如何展示、如何发命令”，Channel 只负责把事件跨边界送达。
- **共同保证**：Manager 不直接改 `StoryStore`；Preview 不直接渲染 Manager 的 React 树；所有跨边界状态变化都能以事件或请求-响应追踪。
- **设计取舍**：严格分界带来最终一致性，而不是同步共享状态；源码没有承诺所有 transport 的全局排序或去重，材料未说明这些保证。
- **迁移实践**：适用于 iframe / 插件式 UI 的宿主系统；代价是异步状态同步复杂，更简单的替代是单页应用内直接共享 store。最小契约是单向数据流、事件信封、渲染身份与取消信号。
- **边界测试**：让旧 story 的 `play` 函数在新 selection 之后才 resolve，断言旧 render 不会把阶段事件写到新 render；Manager 最终显示新 story 的 args。

## 核心运行链路

下面四条链路分别回答：进程怎么起来、首屏怎么选中并渲染、args 怎么从 Manager 到 Preview、索引失效后怎么刷新。

### 链路一：启动服务与失败收尾

先看 `storybook dev` 从配置到监听的同步顺序，以及 preview 失败时谁负责收尾。

```mermaid
sequenceDiagram
  accTitle: CLI 启动时两轮解析与失败清理
  participant CLI as CLI 入口
  participant DEV as buildDevStandalone
  participant PRE as Presets
  participant MB as Manager 构建器
  participant VB as Vite builder

  CLI->>DEV: 解析构建参数
  DEV->>DEV: 创建 HTTP server
  DEV->>PRE: 第一轮 preset
  PRE-->>DEV: renderer 与 builder
  DEV->>DEV: 创建 channel
  DEV->>PRE: 第二轮 preset
  PRE-->>DEV: Options
  DEV->>DEV: storybookDevServer
  DEV->>DEV: 注册安全中间件与索引路由
  DEV->>MB: start
  MB-->>DEV: managerResult
  DEV->>VB: start
  alt 预览启动失败
    VB-->>DEV: reject
    DEV->>MB: bail
    DEV->>VB: bail
    DEV-->>CLI: 抛出错误
  else 预览启动成功
    VB-->>DEV: previewResult
    DEV->>DEV: listen 并启动变更检测
  end
```

Manager builder 先于 preview builder 启动，因为 Manager 页面必须先能被访问；`listen` 又排在两者之后。preview 启动失败时，已启动的 manager 与 preview 都会被 `bail`，change detection 也会被 dispose，错误继续抛给调用方。listen 或索引初始化失败时走另一个同样的清理分支。

这张时序图走的是 `buildDevStandalone` 的真实 CLI 路径；`loadStorybook` 是同一两轮编排的嵌入式复用入口。图里没有展示 manager builder 启动失败的分支：源码在那里直接 `await`，没有单独的 `catch`，材料未说明调用方是否清理。

`code/core/src/core-server/build-dev.ts` 的启动顺序（节选；注释为讲解补充）：

```ts
// 节选：buildDevStandalone；commonPreset 与 commonOverridePreset 为内置 preset 路径
const server = await getServer(options);
// corePresets 已按 framework 组装；第一轮只用占位 channel 解析 core。
let presets = await loadAllPresets({
  corePresets, ...options, isCritical: true, channel: placeholderChannel,
});
const { allowedHosts, renderer, builder } = await presets.apply('core', {});
if (!builder) throw new MissingBuilderError();

const resolvedPreviewBuilder = typeof builder === 'string' ? builder : builder.name;
const [previewBuilder, managerBuilder] = await Promise.all([
  getPreviewBuilder(resolvedPreviewBuilder), getManagerBuilder(),
]);
// 真实 channel 绑定到 HTTP server，第二轮 preset 才能收到它。
const channel = getServerChannel(server, {
  token: getWsToken(), host: options.host, allowedHosts,
});

const resolvedRenderer = renderer && resolveAddonName(options.configDir, renderer, options);
presets = await loadAllPresets({
  corePresets: [
    commonPreset,
    ...(managerBuilder.corePresets || []),
    ...(previewBuilder.corePresets || []),
    ...(resolvedRenderer ? [resolvedRenderer] : []),
    ...corePresets,
  ],
  overridePresets: [...(previewBuilder.overridePresets || []), commonOverridePreset],
  ...options, channel,
});
const features = await presets.apply('features');
const { managerResult, previewResult } = await buildOrThrow(() =>
  storybookDevServer({ ...options, presets, features, channel }, server)
);
```

它把“server 先存在、channel 后创建、第二轮 preset 最后跑”的依赖顺序固定在入口，避免 addon 在 preset 阶段拿到一个尚未连接 HTTP 的 channel。

### 链路二：首屏加载与选中 Story

再看 iframe 如何拿到索引、选中 `Button--Primary`，并按需导入 CSF 后渲染。这里 `Button.stories.tsx` 是贯穿全文的示例。

```mermaid
sequenceDiagram
  accTitle: 首屏从 index.json 到 renderToCanvas
  participant M as Manager
  participant P as Preview
  participant N as Node 服务
  participant S as StoryStore
  participant R as StoryRender
  participant RW as Renderer

  M->>P: 打开 iframe URL
  P->>N: GET ./index.json
  N-->>P: StoryIndex
  P->>S: 创建 store
  P->>S: loadStory Button--Primary
  S->>N: 动态导入 CSF
  N-->>S: CSF 模块
  S-->>P: PreparedStory
  P->>R: prepare
  R-->>P: 准备完成
  P-)R: renderToElement 异步
  R->>RW: renderToCanvas
  RW-->>R: teardown 函数
  R--)M: 经 Channel 发送阶段事件
```

`./index.json` 是相对 iframe 的路径；`Preview.getStoryIndexFromServer` 只把 HTTP 200 当作成功，其他状态会转成 `StoryIndexFetchError`。选择本身先由 URL 解析成 `storySpecifier`，再映射到 `StoryIndex` 条目；真正加载 CSF 发生在 `StoryStore.loadStory`，而不是首屏初始化时。

```mermaid
sequenceDiagram
  accTitle: 新 selection 如何接管并淘汰旧 render
  participant N0 as "renderSelection"
  participant N1 as "StoryRender"
  participant N2 as "currentRender"
  participant N3 as "旧 render"
  N0 ->> N1 : 创建 StoryRender
  N0 ->> N2 : 先设置 currentRender
  N0 ->> N1 : 再 await prepare()
  N2 ->> N1 : 准备阶段接管所有权
  N3 ->> N2 : 异步回调检查
  N2 ->> N3 : 已变则判过期
```

`renderSelection` 创建 `StoryRender` 后先设置 `currentRender`，再 `await prepare()`。新 selection 因此在准备阶段就能接管所有权；旧 render 的异步回调会被 `currentRender !== render` 判为过期。

`code/core/src/preview-api/modules/preview-web/PreviewWithSelection.tsx` 的所有权提交（节选；注释为讲解补充）：

```ts
// 节选：renderSelection
const lastRender = this.currentRender;
this.currentRender = render;
// 判断“我是否已被更新的选择取代”，而不是比较 storyId。
const isSuperseded = () => this.currentRender !== render || render.torndown;

try {
  await render.prepare();
} catch (err) {
  // 准备阶段被接管时直接退出，不清理新 render 的状态。
  if (isSuperseded()) return;
  await this.teardownBeforeError(lastRender);
  // teardown 是异步的，期间可能又有新选择，失败展示前再核对一次。
  if (isSuperseded()) return;
  this.shownRender = undefined;
  return;
}

// prepare 后、提交前仍可能被更新选择接管。
if (isSuperseded()) {
  if (!render.torndown) await this.teardownRender(render);
  return;
}
```

```mermaid
sequenceDiagram
  accTitle: 先 prepare 后设 currentRender 的竞态
  participant N0 as "prepare()"
  participant N1 as "currentRender"
  participant N2 as "并发选择 A"
  participant N3 as "并发选择 B"
  participant N4 as "提交"
  N2 ->> N0 : 先 prepare()
  N3 ->> N0 : 并发 prepare()
  N0 ->> N2 : 可能通过准备
  N0 ->> N3 : 可能通过准备
  N2 ->> N1 : 后才设置
  N3 ->> N1 : 后才设置
  N2 ->> N4 : 争抢提交
  N3 ->> N4 : 争抢提交
```

这段顺序是关键：若先 `prepare()` 再设置 `currentRender`，两个并发选择都可能通过准备并争抢提交。

### 链路三：Manager 修改 args 到 Preview 重渲染

第三个链路看一次 args 更新如何穿过 Channel，以及 mount 与普通 story 的差异。

```mermaid
sequenceDiagram
  accTitle: args 更新如何横跨 Manager 与 Preview
  participant M as Manager
  participant C as Channel
  participant P as Preview
  participant A as ArgsStore
  participant R as StoryRender

  M->>C: UPDATE_STORY_ARGS
  C->>P: 转发事件
  P->>A: update story args
  alt story 使用 mount
    P->>R: remount
  else 普通 story
    P->>R: rerender
  end
  R-->>P: 渲染结束
  P->>C: STORY_ARGS_UPDATED
  C->>M: 转发事件
  M->>M: 更新当前 args
```

`UPDATE_STORY_ARGS` 只携带 `storyId` 与 `updatedArgs`，不会传送整个 story 对象；Manager 也不能直接访问 `ArgsStore`。Preview 更新 store 后，选择 `remount` 或 `rerender`，等渲染结束后再发 `STORY_ARGS_UPDATED`。Manager 收到确认时，payload 来自 store 当前值，而不是它自己刚发送的 delta。

如果 story 使用 `mount` 并把它放在 `play` 函数里，重新挂载是必要的：args 变化可能改变挂载参数，单纯 rerender 不会重走 `mount`。

`code/core/src/preview-api/modules/store/ArgsStore.ts` 的写入点（节选；注释为讲解补充）：

```ts
// 节选：ArgsStore.update
update(storyId: StoryId, argsUpdate: Partial<Args>) {
  if (!(storyId in this.argsByStoryId)) {
    throw new Error(`No args known for ${storyId} -- has it been rendered yet?`);
  }
  // 只允许已渲染过的 story 更新，并用 undefined 删除旧键，避免字典键残留。
  this.argsByStoryId[storyId] = deleteUndefined({
    ...this.argsByStoryId[storyId],
    ...argsUpdate,
  });
}
```

`ArgsStore` 不负责调度渲染，也不关心 Channel；它只维护每个 story 的当前 args。Preview 的 `onUpdateArgs` 把“存值”和“重渲染”串起来，Manager 的 UI 永远只是这个 store 的镜像。

### 链路四：索引失效与刷新

最后一个链路看“新增或删除文件”如何触发索引重算，以及刷新失败时由谁显示错误。

```mermaid
sequenceDiagram
  accTitle: 文件变化如何触发索引失效与刷新
  participant W as Watcher
  participant G as StoryIndexGenerator
  participant N as Node 服务
  participant C as Channel
  participant P as Preview
  participant S as StoryStore

  W->>G: invalidate path
  G->>G: revision 递增
  G-)N: onInvalidated 回调
  N->>C: STORY_INDEX_INVALIDATED
  C->>P: 转发事件
  P->>N: GET ./index.json
  alt 重新获取成功
    N-->>P: StoryIndex
    P->>S: onStoriesChanged
    S-->>P: 完成
    P->>P: renderSelection
  else 返回 500
    N-->>P: 500
    P->>P: renderPreviewEntryError
  end
```

失效事件由 `registerIndexJsonRoute` 监听 generator，经过 100ms debounce 后发 `STORY_INDEX_INVALIDATED`；如果变化的是 `preview.*` 配置，则调用 `invalidateAll()` 而不是单文件失效。Preview 收到事件后重新请求索引，成功则更新 store 并重新渲染当前选择，失败则显示 index loading error。

```mermaid
flowchart TD
  accTitle: 索引失效排查顺序
  N0["排障起点"]
  N1["/index.json 响应"]
  N2["IndexingError"]
  N3["WebSocket"]
  N4["Preview"]
  N0 -->|"先查"| N1
  N1 -->|"失败时查看"| N2
  N0 -->|"再看"| N3
  N3 -->|"是否送达失效事件"| N4
```

源码没有在 `onStoryIndexChanged` 里展示自动重试策略：请求失败会显示错误并抛出，材料未说明是否会定时重试。因此排障时不要把“最终自动恢复”当作保证；先看 `/index.json` 的响应和 IndexingError，再看 WebSocket 是否把失效事件送到了 Preview。

`code/core/src/preview-api/modules/preview-web/PreviewWithSelection.tsx` 的刷新分支（节选；注释为讲解补充）：

```ts
// 节选：PreviewWithSelection.onStoriesChanged
await super.onStoriesChanged({ importFn, storyIndex });

if (this.selectionStore.selection) {
  // 已选过 story：保留当前选择，用新索引与新 importFn 重新渲染。
  await this.renderSelection();
} else {
  // 初始化时 index 先失败、后来恢复：此时才第一次解析 URL 选择。
  await this.selectSpecifiedStory();
}
```

这段逻辑让“从未成功选中”与“选中过但索引变了”走不同分支；前者可以重新解析 URL，后者必须保留当前 selection。

## 关键机制与设计取舍

下面四个机制分别覆盖索引一致性、按需导入、渲染取消和跨边界请求响应。它们也是把 Storybook 思路迁移到其他项目时最值得保留的部分。

### 机制：版本号驱动的索引重算

读图目标：看清一次索引请求如何复用缓存、共享计算，以及失效如何让旧结果作废。

```mermaid
sequenceDiagram
  accTitle: 修订号如何阻止旧索引结果提交
  participant C as 调用方
  participant G as StoryIndexGenerator
  participant I as 失效源

  C->>G: getIndexAndStats
  alt 修订号与缓存一致
    G-->>C: 返回 settled 结果
  else 需要重算
    G->>G: pending 复用或新建计算
    G->>G: 提取文件并构建索引
    I-->>G: invalidate 并递增 revision
    alt 构建期间发生失效
      G->>G: 丢弃本轮结果并从循环重来
    else 修订号仍一致
      G->>G: settled 记录新结果
      G-->>C: 返回 StoryIndex
    end
  end
```

`getIndexAndStats` 先用 `settled.revision === revision` 判断能否命中；否则用 `pending ??= ...` 让并发调用共享同一个 Promise。计算过程中，`Promise.race` 把 `extractAll` 与 `nextInvalidation` 放在一起，失效事件可以立刻唤醒等待，不必等慢文件读完。

每次实际触发失效都会递增 `revision` 并 resolve 旧的 `nextInvalidation`；`computeIndexAndStats` 在读取 preview tags 后、提取后、`buildIndex` 后都检查修订号，只有一致才提交 `settled`。 ::warning[构建期间发生失效时，旧结果必须丢弃]

`code/core/src/core-server/utils/StoryIndexGenerator.ts` 的提交循环（节选；注释为讲解补充）：

```ts
// 节选：computeIndexAndStats
try {
  while (true) {
    const { revision, nextInvalidation } = this;

    const files = await Promise.race([this.extractAll(projectTags), nextInvalidation.promise]);
    // 失效事件可能让 extractAll 还没结束就返回；此时直接进入下一轮。
    if (!files || this.revision !== revision) continue;

    const outcome = await this.buildIndex(files, projectTags).then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );

    // buildIndex 内部 await 了排序，期间仍可能被 invalidate，所以提交前再核对一次。
    if (this.revision !== revision) continue;

    this.settled = { revision, ...outcome };
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }
} finally {
  // 先清空 pending，避免后来的调用加入一个已经结束的计算。
  this.pending = undefined;
}
```

这是无锁的乐观并发控制：写者不阻塞文件变化，只在提交时核对版本号。代价是失效频繁时会重复做提取与排序；收益是不会出现“新文件已删除、旧索引却被缓存”的混合快照。

### 机制：按需导入的虚拟模块

读图目标：看 Story Index 如何变成一份只在构建期生成的模块映射，并让运行时按需加载。

```mermaid
flowchart TD
  accTitle: Story Index 如何生成按需导入映射
  A([stories glob]):::entry --> B[索引生成器]:::core
  B --> C[(StoryIndex)]:::store
  C --> D[[虚拟故事模块]]:::async
  D --> E[导入映射]:::core
  E --> F[按需导入]:::core
  F --> G[CSF 模块]:::external
```

Builder 在虚拟模块的 `load` 钩子里读取当前索引，用 `getUniqueImportPaths` 去重，再为每个路径生成 `() => import(...)`。生成的模块只导出 `importFn`，浏览器拿到 `importPath` 后才真正加载 CSF；Vite 因此可以把 story 模块拆成按需加载的 chunk。

`code/builders/builder-vite/src/codegen-importfn-script.ts` 的生成逻辑（节选；注释为讲解补充）：

```ts
// 节选：generateImportFnScriptCode
const objectEntries = getUniqueImportPaths(index).map((importPath) => {
  if (importPath.startsWith('virtual:')) {
    return [importPath, genDynamicImport(importPath)];
  }
  const absolutePath = normalize(join(process.cwd(), importPath));
  return [toImportPath(importPath), genDynamicImport(absolutePath)];
});

const importers = `const importers = ${genObjectFromRawEntries(objectEntries)};`;
return dedent`
  ${importers}
  export async function importFn(path) {
    return await importers[path]();
  }
`;
```

这段代码把“路径到模块”的映射固化在构建期，但把导入动作推迟到运行时。它防住的是“为了列 sidebar 执行所有 story”的成本，代价是索引与模块映射必须同步失效，否则会出现选中条目后找不到 chunk 的问题。

```mermaid
flowchart TD
  accTitle: 虚拟模块更新失败时如何保留旧导入映射
  A([文件变更]):::entry --> B[Vite 更新模块]:::core
  B --> C{新模块可加载}:::core
  C -->|是| D[刷新导入映射]:::ok
  C -->|否| E[保留旧映射]:::warn
```

开发环境还有一个细节：Vite HMR 接受虚拟 stories 模块时，如果 `newModule` 为 `undefined`（例如新版本文件有语法错误），回调直接返回，保留旧的 `importFn`。这保证一次失败的编辑不会把当前可用的预览卸载掉；源码位于 `codegen-modern-iframe-script.ts`。

### 机制：渲染所有权与取消

读图目标：看一次渲染如何从准备走到结束，以及新选择到来时旧渲染何时失去写权限。

```mermaid
stateDiagram-v2
  accTitle: StoryRender 的阶段推进与接管
  [*] --> 准备中
  准备中 --> 加载中: 模块就绪
  加载中 --> 渲染中: 加载完成
  渲染中 --> 播放中: 自动播放
  渲染中 --> 收尾中: 不自动播放
  播放中 --> 收尾中: 播放完成
  收尾中 --> 已结束: 事件发完
  准备中 --> 已中止: 新选择接管
  加载中 --> 已中止: 新选择接管
  渲染中 --> 已中止: 新选择接管
  播放中 --> 已中止: 取消播放
  渲染中 --> 已出错: 渲染异常
  播放中 --> 已出错: 播放抛错
  收尾中 --> 已出错: 报告失败
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 准备中 `preparing` | `StoryRender.prepare` | 按需导入 CSF 并加载 story；被取消时抛 `PREPARE_ABORTED` | 等待或选择新 story |
| 加载中 `loading` | `applyLoaders` | 写 `context.loaded`，之后检查 abort | 等待或取消 |
| 前置中 `beforeEach` | `applyBeforeEach` | 注册清理回调，之后检查 abort | 等待或取消 |
| 渲染中 `rendering` | `context.mount` | 调用 `renderToCanvas`，保存 teardown 句柄 | 更新 args 或切换选择 |
| 播放中 `playing` | `playFunction` | 可被 abort；未真正挂载会抛 `NoStoryMountedError` | 等待或取消 |
| 收尾中 `completing` / `completed` / `afterEach` | 动画等待、发 `STORY_RENDERED`、执行 `afterEach` | 完成清理与效果报告 | 等待 |
| 已结束 `finished` | 发射 `STORY_FINISHED` | 终态；`status` 为 `success` 或 `error` | 无 |
| 已中止 `aborted` | 新选择或 teardown 触发 abort | 旧渲染不再推进 | 重新选择 |
| 已出错 `errored` | loader / render / play 异常 | `phase = 'errored'`，显示异常并上报 | 修复后重试 |

为保持可读性，上图把 `completing`、`completed`、`afterEach` 合并为“收尾中”，把 `finished` 映射为“已结束”，并省略 `beforeEach` 独立状态；源码中的精确阶段名以表中为准。

```mermaid
sequenceDiagram
  accTitle: 新选择如何接管旧渲染
  participant U as 用户
  participant P as PreviewWithSelection
  participant O as 旧 StoryRender
  participant N as 新 StoryRender

  U->>P: 选择新 Story
  P->>N: 创建并 prepare
  Note over P: currentRender 先指向 N
  P->>O: teardown
  alt 旧渲染三拍内结束
    O-->>P: 清理完成
    P->>N: renderToElement
  else 旧渲染仍 pending
    O-->>P: 未结束
    P->>P: 重载 iframe
  end
```

`currentRender` 是渲染所有权的令牌：`renderSelection` 在 `prepare()` 之前就把它指向新 render，之后每个 `await` 都用 `currentRender !== render` 或 `torndown` 判断自己是否已被接管。被接管的 render 不允许继续提交阶段状态； ::success[旧渲染不能写入新 render 的状态]

```mermaid
flowchart TD
  accTitle: 渲染清理与重载兜底
  N0["StoryRender.teardown"]
  N1["cancelRender()"]
  N2["清理 story"]
  N3["setTimeout(0) 等待"]
  N4["仍有 pending"]
  N5["location.reload()"]
  N6["永不resolve的Promise"]
  N0 -->|"先调用"| N1
  N1 -->|"并清理"| N2
  N2 -->|"最多三次"| N3
  N3 -->|"仍 pending"| N4
  N4 -->|"重载页面"| N5
  N5 -->|"再冻结渲染"| N6
```

`StoryRender.teardown` 先 `cancelRender()` 并清理 story；随后最多等三次 `setTimeout(0)`，仍 pending 就 `window.location.reload()`，再用永不 resolve 的 Promise 冻结渲染。源码无法强杀用户代码，只能用重载兜底。

`code/core/src/preview-api/modules/preview-web/render/StoryRender.ts` 的 teardown 循环（节选；注释为讲解补充）：

```ts
// 节选：StoryRender.runTeardown
this.torndown = true;
this.cancelRender();
if (this.story && this.canvasElement) {
  await this.store.cleanupStory(this.story);
}

for (let i = 0; i < 3; i += 1) {
  if (!this.isPending()) {
    if (!keepRenderedDom) await this.teardownRender();
    return;
  }
  // 给 abort 与清理回调几个事件循环；同一 story 重渲染时保留旧 DOM 以免滚动位置归零。
  await new Promise((resolve) => setTimeout(resolve, 0));
}

// 用户代码卡住时无法安全复用页面，整页重载是最后的清理手段。
window?.location?.reload?.();
await new Promise(() => {});
```

这里的取舍很明确：正常路径用 `AbortController` 和 `currentRender` 做细粒度取消，极端路径用 reload 兜底。前者保留页面状态，后者牺牲状态换确定性；源码通过注释承认无法控制用户代码，因此没有声称 abort 一定能停止所有异步工作。

### 机制：跨边界 Channel 与请求响应

读图目标：看 Manager 如何用请求 id 在异步总线上拿到匹配的结果，以及这条协议依赖什么。

```mermaid
sequenceDiagram
  accTitle: 请求响应如何通过 Channel 匹配 id
  participant M as Manager
  participant C as Channel
  participant P as Preview

  M->>C: emit 请求 id=abc
  C->>P: 转发请求
  Note over M: 随后才注册 response 监听
  P->>P: loadStory 准备 argTypes
  alt 在超时前返回
    P-->>C: 响应 success true
    C-->>M: 回调 id=abc
    M->>M: resolve payload
  else 返回失败
    P-->>C: 响应 success false
    C-->>M: 回调 id=abc
    M->>M: reject 错误
  else 超过 5000ms
    M->>M: reject 超时
  end
```

Channel 只负责把事件送出去；请求-响应语义由 `experimental_requestResponse` 在 manager 侧实现：每次请求生成随机 `id`，响应监听只接受同 `id`，成功 resolve payload，失败或超时 reject。Preview 的 `onRequestArgTypesInfo` 则等待 store 初始化、加载 story，再用同一个 `id` 发回 `success` 或 `error`。

`code/core/src/manager-api/lib/request-response.ts` 的请求辅助（节选；注释为讲解补充）：

```ts
// 节选：experimental_requestResponse
let timeoutId: ReturnType<typeof setTimeout>;
return new Promise((resolve, reject) => {
  const request = { id: Math.random().toString(16).slice(2), payload };

  const responseHandler = (response: ResponseData<ResponsePayload, ErrorPayload>) => {
    if (response.id !== request.id) return;
    clearTimeout(timeoutId);
    channel.off(responseEvent, responseHandler);
    if (response.success) resolve(response.payload);
    else reject(new RequestResponseError(response.error, response.payload));
  };

  // 注意顺序：先 emit，后 on。跨 iframe / WebSocket 时响应是异步回来的，当前实现依赖这个假设。
  channel.emit(requestEvent, request);
  channel.on(responseEvent, responseHandler);

  timeoutId = setTimeout(() => {
    channel.off(responseEvent, responseHandler);
    reject(new RequestResponseError('Timed out waiting for response'));
  }, timeout);
});
```

```mermaid
flowchart TD
  accTitle: 同步回包为什么会错过响应监听
  A([emit 请求]):::entry --> B{响应已同步返回}:::core
  B -->|是| C[监听错过响应]:::danger
  B -->|否| D[注册监听]:::core
  D --> E([收到异步响应]):::ok
```

这里有一个真实的边界：源码先 `emit` 再 `on`。在 PostMessage / WebSocket transport 上，响应通常在后续事件循环到达，所以监听器来得及注册；但若把 channel 换成同步回包的实现，响应可能在注册前就发出。 ::warning[请求 helper 的 emit 早于 listener，正确性依赖异步 transport]

所以 Channel 不能只看接口：`send` 时序、transport 同步性、超时与 id 过滤共同构成协议。`ServerChannelTransport` 还校验 token、Origin 与 `page` 角色，并限制事件方向；这些检查针对“谁有权发”，不针对内容是否合法。

## 实践建议与设计启示

### 最小接入与运行边界

```mermaid
flowchart TD
  accTitle: 开发与构建后的运行边界
  N0["开发时"]
  N1["Node 服务"]
  N2["Manager"]
  N3["Vite 中间件"]
  N4["构建后"]
  N5["静态目录"]
  N6["HTTP 服务"]
  N7["浏览器"]
  N0 -->|"运行"| N1
  N1 -->|"同时托管"| N2
  N1 -->|"同时托管"| N3
  N4 -->|"输出"| N5
  N5 -->|"由HTTP提供"| N6
  N6 -->|"浏览器访问"| N7
```

先看接入后的运行边界。开发时 Node 服务同时托管 Manager 与 Vite 中间件；构建后输出静态目录，浏览器只需要 HTTP 服务，不再需要 Node 进程。

```mermaid
flowchart TD
  accTitle: Storybook 开发与静态部署的边界
  subgraph Browser[浏览器]
    M[Manager]:::core
    P[Preview]:::core
    M <-->|消息| P
    M <-->|WS| N
    P <-->|WS| N
  end
  subgraph Local[本机 Node]
    N[dev server]:::core
    V[Vite 中间件]:::core
    N --> M
    N --> V
    V --> P
  end
  B([构建命令]):::entry --> S[(static 目录)]:::store --> C[CDN]:::external
```

最小接入只需要两份配置。目录结构可以保持如下：

```text
project/
  .storybook/
    main.ts
  src/
    Button.tsx
    Button.stories.tsx
```

`.storybook/main.ts` 的最小配置如下：

```ts
// .storybook/main.ts
import type { StorybookConfig } from '@storybook/react-vite';

const config: StorybookConfig = {
  framework: '@storybook/react-vite',
  stories: ['../src/**/*.stories.@(ts|tsx)'],
};

export default config;
```

```json
{
  "scripts": {
    "storybook": "storybook dev -p 6006",
    "build-storybook": "storybook build"
  }
}
```

`stories` 是内容入口，`framework` 把 React renderer 与 Vite builder 组合起来。开发时 Manager 通过 `./index.json` 取索引，Preview 选中后才导入 `Button.stories.tsx`。

构建后 `iframe.html` 与动态 chunk 成为静态文件。选型时不要只看打包器速度，要看现有工程的 loader、Vite 插件与 CI 浏览器运行条件。

### 最小可运行检查

下面这段 Vitest 风格测试只保留断言结构，不依赖仓库内部 mock；它对应 `PreviewWeb.test.ts` 中“旧选择在 teardown 期间被 supersede”的测试思路。

```ts
// 简化示意：验证旧渲染无法提交状态
it('旧渲染晚于新渲染返回时不得提交', async () => {
  const gate = Promise.withResolvers<void>();
  const old = slowPlay(gate.promise);
  const next = startNewSelection();

  gate.resolve();
  await Promise.all([old, next]);

  // 只看到新 story 的完成事件；旧 story 不应再发 STORY_PREPARED。
  expect(events).not.toContainEqual({ type: 'STORY_PREPARED', id: 'old' });
  expect(events).toContainEqual({ type: 'STORY_PREPARED', id: 'new' });
});
```

### 选型决策

```mermaid
flowchart TD
  accTitle: Builder 选择的判断顺序
  A([已有工程]):::entry --> B{主构建器是 Vite}:::core
  B -->|是| C{依赖 Vite 插件}:::core
  C -->|是| D[选 Vite]:::ok
  C -->|否| E[仍可选 Vite]:::warn
  B -->|否| F{依赖 Webpack}:::core
  F -->|是| G[选 Webpack]:::ok
  F -->|否| H[评估迁移成本]:::warn
```

如果工程已经围绕 Vite 插件与配置构建，优先复用 `@storybook/react-vite`，否则同一套插件在 Storybook 里会重复配置甚至行为不一致。若项目强依赖 Webpack loader，则保留 `builder-webpack5`，不要为了“统一工具链”先迁移构建器；这会放大 Storybook 迁移与业务构建迁移的风险。

### 排障路径

把“索引失败”“HMR 失败”“渲染失败”分开看，比在控制台里同时猜三条链路更有效。下面这张图处理的是最常见的“保存后没有更新”。

```mermaid
flowchart TD
  accTitle: 保存 story 后界面不更新的排查路径
  A([保存后无更新]):::entry --> B{新增或删除文件}:::core
  B -->|是| C[查看索引]:::core
  C --> D{收到失效事件}:::core
  D -->|否| E[查 WS 断开通知]:::warn
  D -->|是| F[查索引刷新]:::warn
  B -->|否| G[查模块更新]:::warn
  G --> H[查渲染阶段错误]:::warn
```

| 可观察症状 | 先检查 | 下一步 |
| --- | --- | --- |
| 页面提示 index loading error | `/index.json` 的 HTTP 状态与响应 body | 500 通常对应 `MultipleIndexingError`，按错误里的文件路径修语法或重复 id |
| 新增 story 不在 sidebar | WebSocket 是否断开、是否出现连接丢失提示 | 检查 manager 的 `CHANNEL_WS_DISCONNECT` 与 server channel 连接 |
| 保存已有 story 不刷新 | Vite HMR 是否接受虚拟 stories 模块 | 看浏览器是否有模块转换错误；`newModule` 为 `undefined` 时源码会保留旧 `importFn` |
| 画布卡住或白屏 | 当前 render 的 `phase` 事件与 iframe 是否重载 | 检查 `play` 是否一直 pending；teardown 超时会触发整页重载 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换场景要调整 | 验证方法 |
| --- | --- | --- | --- |
| 插件自带 preset，必须先发现再加载 | 两阶段配置；第一阶段只读元数据，第二阶段再合并 | 若插件不会贡献下一阶段配置，可合并成一轮 | 让插件在第二阶段注入配置键，断言最终配置包含它 |
| 索引与模块映射必须同步 | 索引快照 + 版本号 + 按需导入 | 失效粒度与重试策略可按业务调整，但要保留版本检查 | 构建中失效，旧结果不得提交；选中后才加载模块 |
| UI 更新可能并发、旧任务可能晚到 | render 身份令牌 + AbortSignal + 清理 | 不管理异步副作用的场景可省略 abort | 旧任务晚于新任务返回，断言旧写入被拒绝 |
| iframe 初始化前会丢事件 | 未就绪缓冲 + flush + 显式断开事件 | 同进程场景可换成直接调用 | 连接前发送多条事件，就绪后按序收到 |
| 请求响应可能延迟或失败 | 请求 id + 超时 + 错误响应 | 同步 RPC 可简化，但要明确回包时序 | 注入延迟响应与错误响应，断言只接受同 id 结果 |

### 边界测试清单

- **索引版本**：在 `buildIndex` 期间触发 `invalidate`，预期旧结果不写入 `settled`，下一次请求读取新索引。
- **启动回收**：让 preview builder 的 `start` 拒绝，预期 manager 与 preview 的 `bail` 都被调用，进程退出码非零。
- **渲染接管**：让旧 `play` 在新 selection 之后 resolve，预期旧 render 不再发阶段事件，页面保留新 story。
- **请求匹配**：向 response event 注入错误 id 和超时，预期 helper 忽略错误 id，并在超时后 reject。
- **通道缓冲**：在 WebSocket `onopen` 前发送事件，预期 `flush` 后全部发出；错误 Origin 不进入监听器。

## 参考来源

### 相关高星 GitHub 仓库

- [vitejs/vite](https://github.com/vitejs/vite)：理解 Storybook 的虚拟模块、`resolveId` / `load` 钩子与 dev server middleware 的宿主实现。
- [modernweb-dev/web](https://github.com/modernweb-dev/web)：官方 Builder API 文档列出的替代 builder 来源，适合对照同一契约下的不同实现。

### 相关深度文章与官方资料

- [Builder API](https://storybook.js.org/docs/builders/builder-api)：说明 builder 在 dev 与 build 中的职责、`start` / `build` / `bail` 契约和虚拟模块要求。
- [indexers](https://storybook.js.org/docs/api/main-config/main-config-indexers)：解释 Story Index 的输入、`importPath`、`exportName` 与自定义索引器。
- [Sidebar & URLS](https://storybook.js.org/docs/configure/user-interface/sidebar-and-urls)：说明 `index.json` 如何服务侧边栏、story id 与 URL 如何生成。
- [Vite Plugin API](https://vite.dev/guide/api-plugin)：解释虚拟模块 ID、`\0` 前缀、`resolveId` 与 `load` 的约定。
