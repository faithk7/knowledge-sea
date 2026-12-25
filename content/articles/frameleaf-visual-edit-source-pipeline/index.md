---
slug: frameleaf-visual-edit-source-pipeline
title: Frameleaf 源码导读：把可视化编辑编译成最小源码补丁
summary: 以“改一个真实按钮的圆角”为主线，拆解 Frameleaf 如何用双 iframe 隔离预览、把 CSS 胜出声明回指到源码、把草稿折叠成源码补丁，并通过基线校验与选择性补丁安全写回。
topics:
- open-source
tags:
- architecture
- sandbox
- typescript
- react
- vue
language: zh
status: published
access: free
published_at: 2026-12-25T08:55:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/jasper-jiang01/frameleaf
  references: []
  generated_at: 2026-12-25T09:15:52.278Z
---

```mermaid
flowchart TD
  accTitle: 如何将可视化修改写回源码
  N0["已有工程"]
  N1["运行页面"]
  N2["选中元素"]
  N3["修改样式与文本"]
  N4["写回真实源码"]
  N0 -->|"打开工程"| N1
  N1 -->|"选中元素"| N2
  N2 -->|"修改样式与文本"| N3
  N3 -->|"写回源码"| N4
```

Frameleaf 是本地优先的可视化工作台：打开已有 React 19、Vue 3 或 HTML/CSS 工程，在运行页面上选中元素、修改样式与文本，再把改动写回真实源码，而不是生成脱离代码的设计稿。本文依据仓库 `1.0.3` 与提交 `fbfbf58` 的源码展开。

## 核心结论

- **双视图隔离**是安全与精确的前提：Vue/React 在 `sandbox="allow-scripts"` 的不透明源 iframe 中执行，宿主只接收 DOM 字符串快照，再在惰性 iframe 中测量、标注和编辑。==执行态不能触碰宿主，编辑态不执行项目脚本==。
- **样式不靠自研层叠计算**：`styleIndex` 在每个受支持声明旁追加 `--fl-source-<prop>` 标记，浏览器仍按 specificity、媒体查询、源码顺序与 `!important` 计算胜出声明，`readStyles` 只需读取计算样式里的标记。
- **可视化修改先成为草稿动作，不立即改源码**：`DraftAction` 在惰性页面上叠加预览，提交时由 `compileDraftActions` 折叠为净效果，再调用 `stylePatch` 生成源码范围替换。==未提交的视觉草稿与已提交的源码历史是两套状态==。
- **写回以基线为契约**：本地桥与 File System Access API 都要求调用方校验 `Source.original` 基线，全部文件一致后才写入；桥接冲突返回 409，目录写出返回冲突列表；多文件中途失败则逆序回滚。
- **选择性交付不是简单过滤 diff**：`buildSelectiveTexts` 在完整历史坐标中维护被跳过跨度的长度变化，再平移保留编辑的偏移；重叠或依赖编辑会被明确报告为冲突。

## 背景

Frameleaf 把自身定位为“编辑运行中的页面，再交接真实源文件”的本地工具，而不是低代码站点搭建器。它明确不做云账号、实时多人协作、内置 LLM 包装或服务端 SSR 沙箱；这些非目标决定了架构必须把“浏览器内编辑”和“可信本地运行”分开处理。

```mermaid
flowchart TD
  accTitle: 工作台承载的闭环流程
  N0["Web 工作台"]
  N1["打开真实工程"]
  N2["可视化修改"]
  N3["最小差异写回"]
  N0 -->|"打开真实工程"| N1
  N1 -->|"可视化修改"| N2
  N2 -->|"最小差异写回"| N3
```

仓库同时含设计画布与 Web 工作台；本文聚焦后者，因为它承载“打开真实工程 → 可视化修改 → 最小差异写回”的完整闭环，也是 `useProject`、`buildPage`、`visualDraft`、`deliver` 与 `mergeProject` 的协作现场。

DeepWiki 本次返回 429，未作为证据；文中的路径、符号、行为与限制均直接对照仓库 `1.0.3` 的源码、`README.md`、`docs/guide.md` 与测试目录核对。外部资料只用于对照同类工具与浏览器规范，不替代源码事实。

## 深入分析

下面的分析按“先建立边界，再解释局部，再追踪链路，最后抽象机制”的顺序展开。每个层次都围绕同一个按钮圆角用例：哪些状态属于源码、哪些属于预览、谁有权写回，以及失败时由谁接手。

| 分析层次 | 要回答的问题 | 关键机制 | 主要证据 |
| --- | --- | --- | --- |
| 系统边界 | 为什么同一页面要有惰性画布与脚本沙箱两个 iframe | 执行与测量分离，快照经 postMessage 回传 | `src/web/render.ts`、`src/web/vuePreview.ts`、`src/features/studio/Studio.tsx` |
| 局部组件 | 每个组件用什么输入产生什么输出，失败时如何降级 | 项目模型、静态渲染、沙箱编译、本地桥、样式映射、草稿与投递 | `src/web/*` 对应模块与组件表 |
| 运行链路 | 一次改圆角如何从点击走到源码，以及写回冲突如何发生 | 草稿叠加、前缀编译、历史范围、基线校验与回滚 | 三张 `sequenceDiagram` 与源码片段 |
| 可迁移机制 | 哪些约束导致当前选择，换场景时保留什么 | 双视图隔离、CSS 胜出回指、净效果折叠、选择性坐标位移 | 关键机制小节与迁移对照表 |

## 系统全景

典型用例来自 `examples/vue-trails`：打开工程，选中 “Save trail”，把 `TrailCard.vue` 中 `.save` 的 `border-radius` 从 `12px` 改成 `24px`。页面要真实运行，点击要定位到 scoped CSS，导出只应包含这一处差异且不覆盖磁盘新内容。

这个动作把系统拉成两条必须分开的路径：一条负责“把应用跑起来并观察真实渲染”，另一条负责“把观察结果变成可编辑、可撤销、可写回的源码差异”。把两条路径混在一起，风险不是抽象的，而是会直接导致脚本越权、偏移失效或覆盖新文件。

```mermaid
flowchart TD
  accTitle: Frameleaf 系统全景与依赖方向
  subgraph Host[浏览器宿主]
    UI([工作台 Studio]):::entry
    PM[(项目模型)]:::store
    SR[[静态页面渲染]]:::core
    MAP[[图层与样式映射]]:::core
    HIST[[编辑历史]]:::core
    OUT[[差异投递与同步]]:::core
  end
  subgraph Sandbox[隔离运行时]
    RT[[框架沙箱]]:::async
  end
  subgraph Local[本机边界]
    BR[(本地桥与工程)]:::external
  end
  UI --> PM
  PM -->|构建| SR
  PM -->|编译| RT
  RT -->|快照| SR
  SR -->|定位| MAP
  MAP -->|修改| HIST
  HIST -->|差异| OUT
  OUT -->|写回| BR
```

图中的依赖方向从 `Project` 出发：静态渲染和运行时编译都只读它；运行时沙箱把 DOM 字符串交回宿主，静态渲染再生成带 `data-fl-node` 的惰性页面；图层与样式映射从惰性页面读取布局和计算样式，编辑历史只保存最小文本范围，投递层最后才接触磁盘或补丁。这样划分的核心原因是权限与状态归属不同：运行时 iframe 执行不可信项目代码，必须保持不透明源；惰性 iframe 需要宿主读取 `contentDocument` 来测量元素，所以不能允许脚本；`Project` 与 `source.original` 是差异和合并的唯一基线；磁盘是外部真相，任何写入都必须先核对基线。==沙箱与宿主之间没有直接 DOM 引用，只有受校验的消息与字符串==；若合并运行时与编辑画布，宿主要么拿不到 DOM，要么必须授予同源访问权，项目脚本就可能读取工作台状态。

| 子系统 | 核心组件与符号 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 工作台与项目状态 | `useProject`、`Project`、`importTree` | `AppShell`、打开项目入口 | 文件/ZIP/IndexedDB → `Project` 与最近草稿 | 内存 `Project`；IndexedDB 草稿 | `src/features/studio/useProject.ts`、`src/web/project.ts`、`src/web/importTree.ts` |
| 静态渲染 | `buildPage` | `Studio` 的画布刷新 | `Project` 与资源 URL → 惰性 `srcdoc`、`Layer[]`、`StyleIndex` | 每次构建的派生结果 | `src/web/render.ts` |
| 运行时沙箱 | `buildVue`、`buildReact`、`previewLayers.js` | `Studio.compile` | 源码 → 运行时 `srcdoc` 与 DOM 快照 | 沙箱内应用状态；每次构建的 nonce | `src/web/vuePreview.ts`、`src/web/reactPreview.ts`、`src/web/previewLayers.js` |
| 样式映射 | `styleIndex`、`readStyles`、`stylePatch` | `Studio`、`StyleInspector` | DOM、CSS 与 `Layer` → `Fields`、`Patch` | 目录与偏移为派生值 | `src/web/styleSource.ts` |
| 草稿与提交 | `DraftAction`、`compileDraftActions`、`flushDraft` | 检查器、画布拖拽、快捷键 | 视觉动作 → DOM 叠加与源码更新 | `draftPast`/`draftFuture`、`EditNote` | `src/web/visualDraft.ts`、`src/features/studio/Studio.tsx` |
| 本地桥 | `connectBridge`、`applyChangesToBridge`、`bridge.mjs` | `Studio` 的桥接模式 | 源码目录、写回载荷 → `Project`、文件系统结果 | 磁盘；请求内校验与回滚 | `src/web/bridgeClient.ts`、`scripts/bridge.mjs` |
| 历史与投递 | `projectHistory`、`buildSelectiveTexts`、`createUnifiedPatch` | `Studio`、`ChangesDialog` | 编辑记录 → 差异、补丁、工程包 | `past`/`future`、`source.original` | `src/web/history.ts`、`src/web/deliver.ts` |
| 同步与交接 | `planProjectSync`、`applyProjectSync`、`buildAiPrompt` | `SyncDialog`、`AiHandoffDialog` | 外来工程 → 合并计划、冲突、交接提示 | 合并后的基线；提示文本 | `src/web/mergeProject.ts`、`src/web/aiHandoff.ts` |

## 核心组件逐一拆解

### 核心类型与依赖

先看支撑全链路的数据契约，再看各组件如何消费它们。下面的类图把 TypeScript 接口按 UML 形式映射，节点与字段都来自源码；它们不是运行时类，也没有虚构继承关系。

```mermaid
classDiagram
  accTitle: 项目、图层、字段与草稿的类型关系
  class Project {
    +sources: Source[]
    +assets: Asset[]
    +entry: string
    +active: string
    +width: number
    +height: number
  }
  class Source {
    +path: string
    +text: string
    +original: string
    +created: boolean
  }
  class Layer {
    +id: string
    +path: string
    +from: number
    +to: number
    +inline: InlineSpan
    +text: TextSpan
    +instances: number
    +owners: ComponentOwner[]
  }
  class Field {
    +css: string
    +computed: string
    +block: Block
    +entry: Entry
    +matches: number
    +shared: boolean
  }
  class DraftAction {
    +kind: string
    +layerId: string
    +templateId: string
    +scope: Scope
    +edits: DraftStyleEdit[]
  }
  Project "1" *-- "0..*" Source : 保存
  DraftAction ..> Layer : 选中目标
  DraftAction ..> Field : 记录依据
```

`Source.original` 是“会话开始或上次写回后的基线”，`Source.text` 是当前编辑结果；`Edit` 只记录 `[start, start + removed.length)` 的替换。`Layer` 的 `inline`/`text` 与 `Field` 的 `block`/`entry` 都直接指向原始文本。==预览里增加的属性绝不进入源码==。类型只保证字段形状，基线是否一致、偏移是否仍匹配、动态绑定是否可写，都靠运行时检查。

### 子系统一：工作台与项目状态

工作台只做两件关键事：把导入结果规范化为 `Project`，以及用修订号保护异步草稿保存。它不负责渲染语义，也不决定某个样式应该写到哪条规则，因此状态模型可以独立于 Vue/React/HTML 三种输入形态存在。

#### 组件一：项目模型与草稿保存

用途是把不同来源统一成同一份 `Project`，并让刷新或切换模式后的草稿可恢复。`useProject` 负责入口调度、最近的草稿索引与 350 ms 防抖保存；`importProject` 负责把 Vue/React/HTML 文件归类为 `sources` 与 `assets`，并推断入口文件。

```mermaid
flowchart TD
  accTitle: 项目草稿如何避免旧快照覆盖新修改
  A([导入或打开草稿]):::entry --> B[构建项目模型]:::core --> C[(内存项目状态)]:::store
  C --> D[递增修订号]:::core --> E{保存前校验修订}:::warn
  E -->|已过期| F[丢弃过期快照]:::danger
  E -->|仍是最新| G[(写入本地草稿)]:::store --> H([标记已保存]):::ok
```

图的关键在 `E`：保存不是“把当前对象丢给异步存储”就结束，而是先捕获 `revisionRef.current`，进入队列后再比对一次。用户连续输入时，后一次修改会递增修订号；旧快照即使稍后才完成序列化，也会在写入前被识别为过期。==保存动作必须知道自己对应哪一版状态==。

下面的 `save` 还体现了另一个边界：只有“捕获时”和“写入后”都仍是最新修订，界面才显示已保存。否则宁可提示“未保存，请下载 ZIP”，也不把旧结果当成成功。注意这个机制只保护单个标签页内的异步保存；仓库指南明确说明多个标签页仍可能互相覆盖草稿，材料未说明跨标签页锁。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- |
| 导入文件夹或 ZIP | “导入项目”或选择多文件 | `File[]`、路径元数据 | 生成 `Project`，自动识别框架入口与资源 | 超过 1000 文件或 40 MB、路径非法、编码文件被跳过时给出明确错误 |
| 恢复草稿 | 点击最近项目 | IndexedDB 中的 `Project` 快照 | 恢复 `sources`、`assets` 与当前入口；Vue 仍需重新信任 | 草稿不存在则提示重新导入 |
| 自动保存 | `touchProject` 后 350 ms | 当前 `Project`、当前修订号 | `structuredClone` 后写入草稿索引并更新“已保存” | 修订号过期则丢弃旧保存；存储失败提示下载 ZIP |

```ts
// src/features/studio/useProject.ts · save（节选，注释为讲解补充）
const save = useCallback(() => {
  window.clearTimeout(timerRef.current)
  const id = revisionRef.current          // 记住这次保存对应的修订号
  queueRef.current = queueRef.current
    .then(async () => {
      const cur = currentRef.current
      const proj = projectRef.current
      // 进入异步队列后再次核对：期间用户可能又改了，旧快照不能落盘
      if (id !== revisionRef.current || !cur || !proj) return
      const changedCount = proj.sources.filter((f) => f.original !== f.text).length
      const item = { ...cur, updated: Date.now(), changed: changedCount }
      // 克隆一份快照，避免后续编辑修改正在序列化的对象
      const list = await updateDraft(item, structuredClone(proj))
      recentRef.current = list
      setRecent(list)
      if (id === revisionRef.current) {
        savedRef.current = savedLabel
        setSaved(savedLabel)                 // 只有仍是最新修订才宣告成功
      }
    })
    .catch(() => {
      if (id === revisionRef.current) {
        savedRef.current = '未保存，请下载 ZIP'
        setSaved('未保存，请下载 ZIP')
      }
    })
  return queueRef.current
}, [])
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与防故障 | 以修订号门控的串行保存队列为核心设计，防止旧快照覆盖新修改、保存失败被误报成功。 |
| 可迁移实践 | 为异步持久化增加单调修订号与串行队列，提交前校验“我保存的是不是当前版本”。 |
| 适用条件 | 本地草稿、自动保存、保存耗时可能超过用户输入间隔的场景。 |
| 代价与更简替代 | 代价是每次保存复制整份项目快照；若只保存单文件且数据很小，可用版本号加 `localStorage` 简化。 |
| 最小契约 | 保存函数必须捕获修订号；异步完成后先校验再写；过期结果不得更新“已保存”状态。 |
| 边界测试与预期 | 先触发版本 1 的保存，在它完成前修改并触发版本 2；让版本 1 延迟返回，应观察到版本 1 被丢弃、草稿内容是版本 2，且不会显示两次成功。 |

#### 子系统设计与实践

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | `importProject`/`importTree` 负责把异构输入规范化为 `Project`，`useProject` 负责入口切换、资源 URL 与草稿持久化；两者共同保证“源码文本与导入基线成对保存”。 |
| 设计理念与取舍 | 选择本地 IndexedDB 与无后端模型，换来实现简单、隐私边界清晰；代价是多标签页冲突与浏览器存储配额不在范围内。 |
| 可迁移实践 | 把“外部输入归一化”和“会话状态持久化”拆成两层，导入器保持纯函数式，保存层持有修订号。 |
| 适用条件 | 浏览器本地优先工具、需要恢复会话但暂不引入协作后端的产品。 |
| 代价与更简替代 | 整包快照的写入成本高于增量日志；若草稿很小，可只保存变更文件与元数据。 |
| 最小契约 | 任何恢复出的 `Project` 必须同时带有 `original` 基线；自动保存必须可被最新修订取消。 |
| 边界测试与预期 | 导入含 `.env`、`node_modules` 与超大文件的目录，应跳过敏感/排除项并在超限时整体失败；恢复草稿后 `original` 不变，修改计数从恢复文本与基线的差异重新计算。 |

### 子系统二：预览运行时

这一子系统解决“既要真实运行，又要把运行结果变成可编辑的惰性页面”。三条路径分别面向静态 HTML、受支持的 Vue/React 源码，以及已有本地开发服务器的完整工程；它们的隔离强度与能力范围并不相同。

#### 组件二：静态渲染器 `buildPage`

`buildPage` 是宿主侧唯一的页面编译器：它接收 `Project`、资源 URL 和可选的 `VueSnapshot`，用 `parse5` 带源码位置重新解析 HTML，在文档进入 iframe 之前删除脚本、事件属性、表单目标和外部引用，并把本地 CSS、图片、字体解析为内联资源。

```mermaid
flowchart TD
  accTitle: 静态渲染如何把源码变成惰性编辑页面
  A[/HTML 与 CSS/]:::entry --> B[parse5 解析]:::core
  B --> C[剥离脚本与事件]:::core
  C --> D[内联本地资源]:::core
  D --> E[注入样式标记]:::core
  E --> F[(惰性页面快照)]:::store
  F --> G[图层索引与测量]:::ok
```

`parse5` 保留每个元素的源码偏移，`buildPage` 据此生成 `Layer.from/to` 与文本范围。脚本、事件属性和外部资源被剥离，页面有真实布局却不执行应用逻辑。==编辑画布只承担样式与测量，不承担应用逻辑==。

下面的节选展示三个不可退让的动作：用源码位置解析、设置严格 CSP、只把映射到的元素加入图层。`blocked` 列表还包含 `foreignObject`、`template`、`animate*` 等可能绕过普通元素模型的标签；这是“预览可编辑范围”与“导出源码完整范围”分离的边界。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- |
| 静态 HTML 页面 | 入口是 HTML，或切换多页 HTML 标签 | `index.html`、CSS、资源 | 惰性 `srcdoc`、`Layer[]`、`missing` 列表 | 本地引用找不到时记入 `missing`，状态栏提示 |
| 框架快照渲染 | Vue/React 沙箱返回 `body` 后 | `VueSnapshot` 中的 `html`、`styles`、`targets` | 带 `data-fl-node` 的惰性页面，只显示映射到的标签 | 解析或样式注入异常时抛出，宿主提示无法更新 |
| 资源重写 | 页面含 `link`、`img`、`url(...)` | 相对路径、`public/`、`src/` 别名 | 图片/字体转成 data URL 或 `none` | 不发起网络请求；缺失资源被置空或记录 |

```ts
// src/web/render.ts · buildPage（节选，注释为讲解补充）
const policy =
  "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'"
const blocked =
  /^(script|iframe|frame|frameset|object|embed|base|meta|foreignobject|template|animate.*|set|noscript|portal|noembed|applet)$/i

export function buildPage(project: Project, urls: Map<string, string>, snapshot?: VueSnapshot) {
  const path = project.entry
  const sources = snapshot?.sources ?? new Map(project.sources.map((f) => [f.path, f.text]))
  const html = snapshot?.html ?? (project.vue || project.react ? '' : (sources.get(path) ?? ''))
  // 关键：保留每个节点的源码偏移，后续才可能回写到准确范围
  const doc = parse(html, { sourceCodeLocationInfo: true })
  const styles = styleIndex()
  // ……删掉 blocked 标签、解析本地链接、把 CSS/URL 内联……
  // 以下位于 visit 内部：只有映射到的元素才进入惰性页面的图层表
  const visible = inBody && !!loc && tag !== 'title' && (!snapshot || target?.tag === tag)
  if (visible) {
    const id = String(layers.length)
    // ……构造 Layer，并把 data-fl-node 只加到预览副本上……
  }
}
```

**设计与实践**

::principle[默认只让不透明源运行项目脚本，编辑画布保持惰性]

| 维度 | 结论 |
| --- | --- |
| 核心设计与防故障 | 以保留源码偏移的 parse5 重建为核心设计，防止预览脚本执行、外部网络请求和源码被插桩。 |
| 可迁移实践 | 让“可编辑副本”在进入沙箱前被显式剥离与标注，源码只提供偏移，不承担预览插桩。 |
| 适用条件 | 需要在浏览器中测量真实布局、又不想执行用户脚本的模板/页面编辑场景。 |
| 代价与更简替代 | 代价是必须处理资源重写与 CSS 注入，且动态脚本生成的 DOM 不在静态路径内；若只编辑静态 HTML，可省去 Vue/React 快照分支。 |
| 最小契约 | 预览副本可以删除节点、改属性、内联资源，但不能改写源码文本；每个可编辑节点必须带稳定节点 ID 与源码范围。 |
| 边界测试与预期 | 导入含 `<script>alert(1)</script>`、内联 `onclick` 与外链图片的 HTML，惰性页不应执行脚本、不应发出网络请求，图片位置变为空或占位，而导出的源文件保持原样。 |

#### 组件三：Vue/React 沙箱与 DOM 快照

用途是在隔离环境中把真实组件树运行起来，再把“当前渲染出的 DOM 与组件归属”送回宿主。Vue 侧由 `@vue/compiler-sfc` 编译 SFC，React 侧由 sucrase 转译 JSX/TSX；两者都只加载内置运行时或通过导入映射注入的本地依赖，不执行目标工程的 Vite 配置。

```mermaid
flowchart TD
  accTitle: 源码如何在沙箱中运行并返回快照
  A[/项目源码/]:::entry --> B[[编译单文件组件]]:::core
  B --> C[注入模块映射]:::core
  C --> D[运行时 iframe]:::async
  D --> E[采集 DOM 快照]:::core
  E --> F[附加模板与归属]:::core
  F --> G[宿主惰性页面]:::ok
```

`buildVue`/`buildReact` 用 `data:` URL 和 import map 提供运行时；iframe 只有 `sandbox="allow-scripts"`。宿主只接受校验来源、`origin` 与 `nonce` 的消息，快照上限约 1600 万字符。`previewLayers.js` 再把 `body` 克隆到惰性文档，写入模板 ID、元素 ID 与组件归属。==组件归属只用于导航与聚焦，不改变组件行为==。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- |
| Vue 应用预览 | 工程识别为 Vue 且有入口 | `.vue`、TS/JS、CSS、Pinia/Router | 运行时 iframe 启动，返回 `body`、`route`、组件映射 | 缺依赖、SFC 编译错误、12 秒未启动 |
| Vue 单组件预览 | 工具栏选择某个组件 | 单个 `.vue` 文件与内置 Vue/Pinia | 创建应用并注入 Pinia 后挂载该组件 | 缺 router 或依赖 props 时可能空白，属预期边界 |
| React 应用预览 | 工程识别为 React | `.tsx/.jsx`、CSS、内置 React 19 | 运行时 iframe 启动，返回 DOM 与 Fiber 归属 | 不支持的包、动态导入、编译错误 |
| 依赖注入 | `frameleaf-deps.json` 已加载 | 预打包的 JS/CSS | 通过 import map 替换裸模块名 | 超过 20 MB、出现额外 chunk 时拒绝 |

```js
// src/web/previewLayers.js · snapshotLayers（节选，注释为讲解补充）
function snapshotLayers() {
  const owners = new WeakMap()
  const seen = new WeakSet()
  // Vue 浏览器运行时把根 VNode 挂在挂载容器上，用于还原组件链
  const pending = Array.from(document.querySelectorAll('[data-v-app]'), (root) => [root._vnode, ''])
  while (pending.length) {
    const [node, chain] = pending.pop()
    if (!node || typeof node !== 'object' || seen.has(node)) continue
    seen.add(node)
    const instance = node.component
    if (instance) {
      const file = instance.type.__flSource
      const owner = file ? chain + file + ':' + instance.uid + ',' : chain
      pending.push([instance.subTree, owner])
    } else if (node.suspense) {
      pending.push([node.suspense.activeBranch, chain])
    } else {
      if (node.el instanceof Element) owners.set(node.el, chain)
      if (Array.isArray(node.children))
        for (const child of node.children) pending.push([child, chain])
    }
  }
  // ……克隆 body 并写入 data-fl-identity / data-fl-owners，见下……
}
```

```js
// 接上：只修改克隆副本，正在运行的应用 DOM 不被插桩
const inert = document.createElement('template').content.ownerDocument
const copy = inert.importNode(document.body, true)
const original = document.body.querySelectorAll('[data-fl-template]')
copy.querySelectorAll('[data-fl-template]').forEach((el, index) => {
  const live = original[index]
  if (!elementIds.has(live)) elementIds.set(live, ++nextElement)
  el.setAttribute('data-fl-identity', elementIds.get(live))
  el.setAttribute('data-fl-owners', owners.get(live) || reactOwners(live) || '')
})
return copy.innerHTML
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与防故障 | 以不透明源运行和字符串快照为核心设计，防止项目脚本访问宿主 DOM，并让模板归属不污染源码。 |
| 可迁移实践 | 把“执行用户代码”和“编辑用户界面”放进两个独立 browsing context，用消息传递快照而不是共享 DOM。 |
| 适用条件 | 需要运行真实组件、同时又要给编辑器提供稳定源码范围的 Web 工具。 |
| 代价与更简替代 | 代价是引入编译器、运行时构建和快照序列化；若只编辑静态 HTML，可直接用 `buildPage`，无需沙箱编译。 |
| 最小契约 | 执行态 iframe 不得拥有同源权限；宿主必须校验消息来源、origin 与构建期 nonce；快照属性不得进入源码。 |
| 边界测试与预期 | 在组件中故意读取 `parent.document` 或 `localStorage`，应被不透明源源策略阻断；若组件含 `v-for` 的三个实例，快照中三个元素应共享同一 `templateId` 且 `instances` 为 3。 |

#### 组件四：本地桥与真实开发服务器

当工程依赖目标项目的 Vite 配置、私有 UI 库、Sass/CSS Modules 或真实接口时，沙箱会降级。本地桥 `bridge.mjs` 在回环地址提供 `/bundle`、`/write`、`/patch` 与 dev server 代理，并注入 overlay 完成选取与实时样式预览。

```mermaid
flowchart TD
  accTitle: 本地桥的读取、代理与写回路径
  A([Studio]):::entry --> B{操作类型}:::core
  B -->|读取| C[拉取源码清单]:::core
  C --> D[(本地工程)]:::store
  B -->|写回| E{基线一致}:::warn
  E -->|否| F[返回冲突]:::danger
  E -->|是| G[逐文件写入]:::core
  G -->|成功| D
  G -->|失败| H[逆序回滚]:::danger
```

读取路径只扫描文本源码，排除隐藏目录、`node_modules`、`dist` 与密钥文件。写回路径先全量验证再逐个写入：新增文件用 `open(..., 'wx')`，更新要求 `expected` 与磁盘全文相等；中断时只回滚仍等于本次写入内容的文件，其余列入 `unrecovered`。

桥接模式的源码定位比沙箱弱：overlay 只能从浏览器里的 React debug source 或 Vue 组件名/文件名推断，`matchBridgeComponentFile` 再在工程源码中做路径或名称匹配；它不等同于沙箱中由编译器注入的模板偏移。==桥接模式优先保证“真实运行”，精确写回仍需人工核对目标文件==。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- |
| 读取项目 | 连接本地桥 | `GET /bundle` + `X-Frameleaf-Token` | 返回源码清单与 `targetUrl`，生成 `Project` | 缺少/错误 token 返回 401 |
| 代理页面 | `--url` 指向本机 dev server | 浏览器请求 / 转发到目标 | 注入 overlay，剥离 `X-Frame-Options` 与上游 CSP，改为 `frame-ancestors` | 非回环 `--url` 直接拒绝；上游错误透传 |
| 写回 | 点击应用变更 | `POST /write` + 每个文件的 `expected`/`next` | 全部校验通过后写入，返回 `written`；否则 409 | 新增文件存在、基线不一致、写入中断 |
| 选区同步 | overlay 中点击元素 | `postMessage` 到宿主 | 返回组件名、类名、文本、边界与源文件线索 | 组件名/文件启发式匹配可能选错，需人工确认 |

```js
// scripts/bridge.mjs · POST /write（节选，注释为讲解补充）
for (const item of files) {
  const full = safeTarget(item.path)
  if (!full || typeof item.next !== 'string') return send(400, { error: 'Invalid file entry: ' + String(item?.path) })
  if (item.created) {
    try {
      await stat(full)
      conflicts.push(item.path)          // 新增文件必须不存在，不能覆盖已有路径
      continue
    } catch (err) {
      if (err?.code !== 'ENOENT') return send(500, { error: `Failed to inspect ${item.path}: ${err?.message || err}` })
    }
    verified.push({ path: item.path, full, next: item.next, created: true, prevText: '' })
  } else {
    if (typeof item.expected !== 'string') return send(400, { error: 'Missing expected baseline for update: ' + String(item.path) })
    try {
      const disk = await readFile(full, 'utf8')
      if (disk !== item.expected) {
        conflicts.push(item.path)        // 磁盘不再是用户看到的基线，立即停下来
        continue
      }
      verified.push({ path: item.path, full, next: item.next, created: false, prevText: disk })
    } catch {
      conflicts.push(item.path)          // 读不到也按冲突处理，不能猜旧内容
    }
  }
}
if (conflicts.length) return send(409, { error: 'Conflict: target path exists or disk content no longer matches expected baseline', conflicts })
// 全部验证通过后才写入；写入中断时按 committed 逆序恢复，省略回滚循环
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与防故障 | 以基线全量预检与逆序回滚为核心设计，防止覆盖他人修改、新增文件覆盖已有路径和多文件半写。 |
| 可迁移实践 | 把“乐观并发”做成写接口的第一等契约：客户端提交上次读取的全文或版本，服务端在事务内比对。 |
| 适用条件 | 本地工具写回用户目录、或任何“读取-修改-写回”可能被其他进程打断的场景。 |
| 代价与更简替代 | 代价是传输整份文件、冲突时需用户重新载入；若文件小且只允许单实例，可用文件锁简化，但无法防止外部编辑器修改。 |
| 最小契约 | 写接口必须接收基线；全部目标验证通过前不得改动磁盘；中断回滚必须校验目标仍是本次写入内容。 |
| 边界测试与预期 | 先在 Studio 读取文件，再用外部编辑器改同一文件，然后点击写回；应收到 409、磁盘内容保持外部编辑后的版本、内存中的改动仍可用于导出补丁。 |

::warning[写回会修改真实文件，必须在用户确认目标路径后再执行]

#### 子系统设计与实践

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | `buildPage` 保证编辑画布惰性可测，`buildVue`/`buildReact` 保证组件真实运行但只能通过快照通信，`bridge.mjs` 用真实 dev server 补足复杂工具链；三者共同保证“源码不被预览改写”。 |
| 设计理念与取舍 | 沙箱优先，能力不足时再显式升级到桥接；代价是预览能力分档，收益是默认不执行不可信工程配置。 |
| 可迁移实践 | 把“安全但受限”的默认路径与“真实但需要信任”的增强路径分开，且让升级条件可诊断。 |
| 适用条件 | 需要运行第三方或用户工程的前端编辑、预览、教学或审查工具。 |
| 代价与更简替代 | 沙箱编译器和运行时打包体积大；若产品只服务单一框架，可只保留一条编译链。 |
| 最小契约 | 两条路径都必须输出同一 `Project` 形态；任何预览路径都不能修改 `source.text`，只有写回接口能碰磁盘。 |
| 边界测试与预期 | 分别用静态 HTML、Vue SFC 与桥接工程改同一按钮：沙箱路径应产生最小补丁，桥接路径应通过 dev server 热更新；若桥接不可访问，应回退给出诊断而不是假装预览成功。 |

### 子系统三：源码映射与编辑

这一子系统回答“用户看到的是浏览器计算后的样式，为什么最后能写到正确的文件与声明”。它把“当前哪个声明胜出”“这个改动应该写行内还是原规则”“提交时如何合并多次修改”拆成三步，避免用一个正则同时猜测所有事情。

#### 组件五：样式回指与写入范围

`styleIndex` 负责给预览副本中的 CSS 声明加标记，`readStyles` 负责从计算样式读出胜出声明并统计选择器共享数，`stylePatch` 负责把一次属性修改路由到原规则、行内样式、JSX `style` 对象或 Tailwind class。

```mermaid
flowchart TD
  accTitle: 一次样式修改如何选择写入范围
  A([选中元素]):::entry --> B{写入范围}:::core
  B -->|自动| C{选择器共享}:::warn
  C -->|否| D[写回原规则]:::ok
  C -->|是| E[写回行内样式]:::ok
  B -->|仅此元素| E
  B -->|原规则| D
  B -->|仅此实例| F{实例数为一}:::danger
  F -->|否| G[阻止写入]:::danger
  F -->|是| E
```

`Field.shared` 由匹配数不为 1、选择器含逗号或伪类、或多页规则不来自当前 HTML 决定。`stylePatch` 用 `isLocal` 选行内或规则路径，能原地替换就改 `field.entry`，否则追加声明；动态绑定会阻止行内写入。==能改原声明就不新增重复声明，能写当前模板就不改全局规则==。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- |
| 自动作用域 | 检查器默认 | 命中声明、共享数 | 共享选择器写行内覆盖，独占选择器写原规则 | 动态绑定阻止行内写入 |
| 仅此元素/当前模板 | 用户选择行内范围 | 元素 `style` 或 Vue 模板行内 | 修改该模板元素的 `style`，所有实例同步 | JSX 动态表达式 / 无法解析的样式对象拒绝 |
| 原规则/共享样式 | 用户选择规则范围 | 胜出 `block` 与声明偏移 | 替换声明值或追加声明，可能影响所有匹配元素 | 动态类名绑定在无法确认 class 属性时拒绝 |
| 仅此实例 | 多实例且选择隔离 | `layer.instances` | 只有可隔离时写入；共享模板直接阻止 | 提示改用 props 或独立 class |

```ts
// src/web/styleSource.ts · stylePatch（节选：省略 Tailwind 与 JSX 分支，注释为讲解补充）
const local = isLocal(field, scope)
// 行内改写不能覆盖动态表达式，否则预览与真实运行会分裂
if (local && layer.bound) {
  throw Error('此元素使用动态样式绑定，无法写入行内样式，请在源码中修改')
}
const path = local ? (layer.path ?? project.entry) : field.block!.path
const text = project.sources.find((f) => f.path === path)!.text
const entry = field.entry
const original = local ? (layer.inline?.css ?? '') : text
const direct = entry && !entry.appendOnly && (!local || entry.block.inline !== undefined)
const important = entry?.important ? ' !important' : ''
// 能直接替换值就不追加新声明；否则按原格式在块尾/行内追加
const edit = direct
  ? { from: entry.valueStart, to: entry.valueEnd, insert: value }
  : append(original, local ? original.length : field.block!.end, prop + ': ' + value + important + ';', local)
if (!local) return { path, ...edit }
// ……行内分支把修改写进 HTML/Vue/React 的对应属性范围……
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与防故障 | 以浏览器胜出声明回指为核心设计，防止共享选择器误写、动态绑定冲突和重复声明。 |
| 可迁移实践 | 不要重写浏览器擅长的层叠算法；在副本里注入可回指的标记，让浏览器告诉你“谁赢了”。 |
| 适用条件 | 目标载体是 CSS，且需要支持媒体查询、`!important`、scoped 样式等真实层叠规则。 |
| 代价与更简替代 | 代价是必须同时维护预览注入与源码偏移，伪元素/嵌套规则可能需要额外处理；若只支持单文件内联样式，可绕开 CSS 映射。 |
| 最小契约 | 每个标记只能指向一个确定的源码声明；无法回指时必须退到可解释的基础规则或计算值，不得凭选择器猜测。 |
| 边界测试与预期 | 同一按钮被 `.btn` 与 `@media` 规则同时命中，桌面改 `border-radius` 应写到当前胜出的声明；切到移动端再改，应写到移动端规则。共享 `.btn` 在“自动”下应写行内，切换“原规则”后才修改共享 CSS。 |

#### 组件六：视觉草稿与提交生命周期

`Studio` 把“还没决定写回源码的修改”保存在 `draftPast`/`draftFuture` 中，动作类型只有样式与文本两种；每次动作都记录 `layerId`、`templateId`、`scope` 与原始 `Field`。预览阶段只把这些动作叠加到惰性 DOM 上，提交阶段才调用 `compileDraftActions`。

```mermaid
stateDiagram-v2
  accTitle: 视觉草稿从修改到撤销的生命周期
  [*] --> 草稿中: 视觉修改
  草稿中 --> 草稿中: 继续修改
  草稿中 --> 已回退: 撤销全部动作
  已回退 --> 草稿中: 重做动作
  草稿中 --> 已提交: 切换或查看
  已提交 --> 已撤销: 全局撤销
  已撤销 --> 已提交: 全局重做
  已撤销 --> 草稿中: 再次修改
  已提交 --> [*]
  已回退 --> [*]
```

| 状态 | 进入条件 | 源码是否变化 | 可执行操作 |
| --- | --- | --- | --- |
| 草稿中 | 至少一个未提交动作 | 否，仅惰性 DOM 变化 | 继续修改、撤销到空、切换或查看修改时提交 |
| 已回退 | 草稿动作全部被撤销 | 否 | 重做动作或重新修改 |
| 已提交 | `flushDraft` 编译成功并写入历史 | 是，`source.text` 与 `original` 出现差异 | 全局撤销、继续产生新草稿、交付 |
| 已撤销 | 已提交历史被撤销 | 文本恢复到上一步 | 重做或重新开始编辑 |

提交不是把最后的预览 DOM 序列化，而是对动作序列逐步求值：`flushDraft` 对每个前缀调用 `compileDraftActions`，再依次写入 `history.write`。一次拖拽同时改 `width` 与 `height` 会作为同批处理。==草稿可以低成本叠加，提交必须精确且可撤销==。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- |
| 改样式/尺寸 | 检查器输入、画布拖拽、缩放手柄 | 属性、值、作用域、基线 `Field` | 先生成 `DraftAction` 并更新 DOM 外观 | 干跑 `stylePatch` 校验失败则拒绝入草稿 |
| 改文本 | 双击画布文本或检查器输入 | 文本范围、新值 | 替换惰性页面文本，多实例同步 | 共享模板隔离或动态插值拒绝 |
| 未提交撤销/重做 | 草稿非空时 Cmd/Ctrl+Z | `draftPast` 栈 | 只改预览 DOM，源码与历史不变 | 无动作时回退到已提交历史 |
| 提交 | 切换模式、查看修改、定位源码、运行预览等 | 当前草稿列表 | 逐动作编译为源码更新并压入 `Edit[]` | 编译失败恢复 DOM 叠加并提示，源码不变 |

```ts
// src/features/studio/Studio.tsx · flushDraft（节选，注释为讲解补充）
const actions = draftPastRef.current
const undone = draftFutureRef.current
if (!actions.length && !undone.length) return false
const doc = iframeRef.current?.contentDocument
if (doc) restoreStaticDom(doc, draftCacheRef.current)   // 先把预览还原到基线
const baselineTexts = new Map(project.sources.map((f) => [f.path, f.text]))
const prefixStates = []
try {
  // 每个前缀都编译一次，得到每个动作对应的源码快照，供逐动作历史使用
  for (let i = 0; i < actions.length; i++) {
    prefixStates.push(compileDraftActions(project, baseIndexRef.current, actions.slice(0, i + 1)))
  }
} catch (err) {
  onNotice((err as Error).message)
  // 编译失败时保留草稿，把 DOM 叠加恢复回来，源码没有被触碰
  if (doc && actions.length) applyDraftToStaticDom(doc, baseIndexRef.current, actions, draftCacheRef.current)
  return false
}
draftPastRef.current = []       // 到这里才清空草稿，避免失败路径丢修改
draftFutureRef.current = []
// ……对每个前缀变化写入 history，并处理被撤销分支的未来差异……
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与防故障 | 以草稿动作日志与按前缀提交为核心设计，防止预览状态污染源码、编译失败丢修改和一次拖拽产生错位 patch。 |
| 可迁移实践 | 把“预览态”设计成可折叠的动作日志，提交时再编译成最小源码变化；不要把 DOM 序列化当作源码。 |
| 适用条件 | 需要即时视觉反馈、又必须保持源码 diff 很小的编辑器或配置工具。 |
| 代价与更简替代 | 代价是维护两套状态并处理提交时的偏移/共享实例问题；若每次修改都很小且可立即写回，可直接走“修改-写入-重渲染”。 |
| 最小契约 | 预览动作引用基线图层与字段；提交必须能按动作前缀重建历史；编译失败不得清空草稿或改动源码。 |
| 边界测试与预期 | 连续把圆角改为 16、再改为 24，然后未提交撤销一次；预览应回到 16、源码仍为 12，提交后只产生一条从 12 到 16 的历史。再在提交后撤销，源码应回到 12 且可重做。 |

#### 子系统设计与实践

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 样式映射回答“写哪里”，草稿生命周期回答“何时写、如何撤销”，两者共同保证预览无需改源码、提交只改最小范围。 |
| 设计理念与取舍 | 把“写回目标”和“写回时机”解耦，换来共享实例提示、草稿预览与按动作撤销；代价是中间状态和偏移一致性需要额外测试。 |
| 可迁移实践 | 先建立“目标解析器”，再建立“延迟提交层”；两者通过明确的 `Field` 与 `DraftAction` 契约连接，而不是互相读取 DOM。 |
| 适用条件 | 任何“用户操作 → 结构化补丁”的编辑器，例如表单生成器、报表样式编辑器、低代码属性面板。 |
| 代价与更简替代 | 双状态模型会增加实现复杂度；若目标格式是 JSON 而非文本，可直接用不可变对象 diff 取代坐标变换。 |
| 最小契约 | 接收修改前必须验证目标可写；提交失败必须能回滚预览；共享选择器不能静默按单实例处理。 |
| 边界测试与预期 | 两个实例共用同一按钮模板，选中其中一个改圆角：自动范围应写“当前模板/共享规则”并显示实例数；选择“仅此实例”应被阻止。若模板被改为动态 `:style`，写入应提示去源码修改，而不是生成重复属性。 |

::success[同一共享选择器在“自动”下写入当前模板，只有切到“原规则”才修改共享 CSS]

### 子系统四：历史、投递与同步

这一子系统决定“改动如何离开工作台”。它既要生成人类能审阅的差异，也要生成 `git apply` 能接受的补丁、可下载的工程包，以及在新版工程到达时能自动或人工合并的计划。核心约束是：任何“只交付一部分修改”的操作，都不能破坏剩余历史对当前文本的解释。

#### 组件七：编辑历史与选择性投递

`projectHistory` 只保存 `[start, removed, inserted]` 范围与说明；`buildSelectiveTexts` 逆向恢复基线后只重放未排除编辑；`createUnifiedPatch` 以 `Source.original` 为旧侧生成补丁。`applyToLocal` 才真正写回。

```mermaid
flowchart TD
  accTitle: 选择性投递如何只重放勾选的编辑
  A([会话编辑记录]):::entry --> B[按文件分组]:::core
  B --> C[逆向重建会话基线]:::core
  C --> D{排除项与保留项重叠}:::warn
  D -->|是| E[报告冲突]:::danger
  D -->|否| F[位移重放保留项]:::core
  F --> G[生成补丁或工程包]:::ok
  G --> H[(交付文件)]:::store
```

`Edit.start` 记录完整历史坐标；跳过修改会改变长度。`buildSelectiveTexts` 用 `skipped` 跨度与 `delta` 平移保留编辑，重叠则判冲突；写回后 `rebaseHistoryAfterApply` 把未写回编辑重锚到新基线。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- |
| 查看差异/摘要 | 打开“查看修改” | `past`、`excludedEdits`、`source` | 分组 diff 与中文修改摘要 | 历史与文本不一致时报告冲突 |
| 导出 `.patch` | 勾选部分步骤后导出 | 选择性文本、`original` | `git apply` 兼容补丁，新建文件用 `/dev/null` | 重叠/依赖步骤导致无法拆分时列出冲突 |
| 下载工程 | 点击下载或 Cmd/Ctrl+S | 当前完整 `Project` | ZIP 包含源码与资源，不含预览依赖 | 无 |
| 写回本地 | 本地目录或桥接模式 | 选择性文本、目录句柄/桥配置 | 写回选中文件，重定位剩余历史 | 基线冲突、写回中断、未恢复文件 |

```ts
// src/web/deliver.ts · createUnifiedPatch（节选，注释为讲解补充）
export function createUnifiedPatch(project: Project, selectedTexts: Map<string, string>): string {
  const chunks: string[] = []
  for (const file of project.sources) {
    const next = selectedTexts.get(file.path)
    if (next === undefined || next === file.original) continue
    // 空文件不等于新文件：是否新建必须由导入/创建元数据明确标记
    const isNew = Boolean(file.created)
    const oldName = isNew ? '/dev/null' : 'a/' + file.path
    const body = createTwoFilesPatch(oldName, 'b/' + file.path, file.original, next, '', '', {
      context: 3
    })
    const clean = body.replace(/^(?:Index:[^\n]*\n)?=+\n/, '')
    const modeLine = isNew ? 'new file mode 100644\n' : ''
    chunks.push(`diff --git a/${file.path} b/${file.path}\n${modeLine}${clean}`)
  }
  return chunks.join('\n')
}
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与防故障 | 以坐标位移和重叠判冲突为核心设计，防止跳过步骤后的偏移错位、重复写回和补丁与摘要不一致。 |
| 可迁移实践 | 用“范围编辑日志 + 逆放基线 + 跨度位移”支持选择性交付，而不是对当前全文做 diff 再凭运气拆块。 |
| 适用条件 | 用户需要在一次会话中挑选部分修改提交、导出或写回，且改动可能落在同一文件的不同位置。 |
| 代价与更简替代 | 代价是坐标变换与冲突判定复杂；若一次只允许全量导出，可省去选择性重放，只保留普通 unified diff。 |
| 最小契约 | 每个历史步骤必须能在当前文本上校验 `inserted` 仍存在；跳过步骤要么可安全位移，要么明确冲突；不得在不一致时生成补丁。 |
| 边界测试与预期 | 同一文件先在第 2 行插入、再在第 20 行修改，然后只导出第二次修改；补丁应只含第 20 行附近的 hunk，且跳过第一次修改不导致第 20 行偏移错位。再构造一次与跳过区间重叠的编辑，应得到冲突而不是错误补丁。 |

#### 组件八：项目同步与 AI 交接

`planProjectSync`/`applyProjectSync` 用三路合并对齐“当前草稿”“会话基线”“外来新版”；`buildAiPrompt` 把选中元素、组件路径、关键样式与验收清单拼成交接提示。Frameleaf 不内置模型调用，交接产物只是文本。

```mermaid
flowchart TD
  accTitle: 新版工程同步与 AI 交接两条出口
  A([用户意图]):::entry --> B{同步或交接}:::core
  B -->|同步| C[三路合并聚类]:::core
  C --> D{同簇产生冲突}:::warn
  D -->|是| E[人工选择保留侧]:::warn
  D -->|否| F[更新基线与合并文本]:::ok
  B -->|交接| G[生成结构化提示]:::ok
  E --> H[(源码与交接产物)]:::store
  F --> H
  G --> H
```

三路合并以行级 hunk 为单位；两边 hunk 相邻或插入点落在另一侧替换块边界时，会被扩进同一 cluster，只有替换结果相同才自动合并，否则生成 `incoming`/`draft` 冲突。它保证文本合并的保守正确性，不是 AST 语义；草稿改过但新版删除的文件也会成为冲突。==自动合并只在双方结果可证一致时发生==。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- |
| 同步完整新版工程 | 丢入新版 ZIP/目录 | 当前 `Project`、新版 `Project` | 自动合并、更新、增加、删除或冲突计划 | 双方修改同簇且不同则列出冲突供选择 |
| 同步局部补丁/单文件 | 丢入只含部分文件的工程 | 当前与外来文件 | 只处理出现文件，不推断删除 | 同名文件重叠仍按三路合并 |
| AI 交接 | 选中元素后填写目标与验收项 | `Layer`、`Fields`、`componentPath`、源码上下文 | 可复制提示，含目标文件/行号、实例数、验收清单 | 没有选中元素时退化为工程级上下文 |

```ts
// src/web/mergeProject.ts · threeWayMerge（节选，类型标注从略，注释为讲解补充）
while (di < draftHunks.length || ii < incHunks.length) {
  const nextD = draftHunks[di]
  const nextI = incHunks[ii]
  // 从 base 中更靠前的 hunk 开始建簇
  let clusterStart, clusterEnd
  const cDraft = [], cInc = []
  if (nextD && (!nextI || nextD.baseStart <= nextI.baseStart)) {
    clusterStart = nextD.baseStart; clusterEnd = nextD.baseEnd; cDraft.push(nextD); di++
  } else {
    clusterStart = nextI.baseStart; clusterEnd = nextI.baseEnd; cInc.push(nextI); ii++
  }
  // 只要还有 hunk 与当前簇重叠或相接，就继续并入，避免把相邻修改误判为独立
  let expanded = true
  while (expanded) {
    expanded = false
    while (di < draftHunks.length && draftHunks[di].baseStart <= clusterEnd) {
      const h = draftHunks[di++]; cDraft.push(h)
      if (h.baseEnd > clusterEnd) { clusterEnd = h.baseEnd; expanded = true }
    }
    while (ii < incHunks.length && incHunks[ii].baseStart <= clusterEnd) {
      const h = incHunks[ii++]; cInc.push(h)
      if (h.baseEnd > clusterEnd) { clusterEnd = h.baseEnd; expanded = true }
    }
  }
  // ……只有一个侧有变化就直接采用；两侧都有则比较整簇替换结果，不同即冲突……
}
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与防故障 | 以保守三元聚类与冲突显式化为核心设计，防止相邻修改被误拆、删除覆盖草稿和自动合并掩盖分歧。 |
| 可迁移实践 | 文本合并要保守地按“簇”判定冲突，宁可多报冲突，也不要把相邻插入与替换拆成两个互不影响的 hunk。 |
| 适用条件 | 用户可能在浏览器里改源码，同时外部编辑器或上游分支也在改同一工程。 |
| 代价与更简替代 | 行级合并不懂语法，复杂模板可能把语义相关修改拆开；若只有单用户，可跳过同步，只保留基线写回。 |
| 最小契约 | 冲突必须保留三方文本与位置；自动合并只能产生双方一致或单边变化的结果；删除与修改相遇时不得静默删掉草稿。 |
| 边界测试与预期 | 当前草稿在函数尾插入一行，新版在同一函数头插入一行，两处互不重叠应自动合并；若两边都在相邻两行替换不同内容，应落入同一冲突簇而不是各自保留。把新版中已删除但草稿改过的文件同步进来，应产生删除冲突。 |

#### 子系统设计与实践

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 历史记录提供可逆的步骤，投递层负责“选哪些步骤”和“写成什么格式”，同步层负责“基线前进后如何合并”；共同保证任何写回或合并都有可解释的基线。 |
| 设计理念与取舍 | 用文本级、范围级算法保持实现可移植，不依赖语言服务器或 AST；代价是遇到结构性依赖时只能报冲突，不能做语义合并。 |
| 可迁移实践 | 所有交付动作都从同一个“选择性文本”函数取输入，避免补丁、ZIP、写回三条路径各自计算 diff。 |
| 适用条件 | 本地优先、需要导出补丁与同步上游，但不希望引入中心服务的编辑工具。 |
| 代价与更简替代 | 历史范围与冲突 UI 的实现成本较高；若只面向个人、无并发编辑，可只保留“全量 ZIP + 基线校验写回”。 |
| 最小契约 | `Source.original` 始终是已交付基线；选择性计算不得修改 `past`；写回成功后必须重定位未写回编辑；补丁必须使用同一份选择性文本。 |
| 边界测试与预期 | 导出部分补丁后检查剩余历史：未勾选修改仍能对当前文本正确撤销；把新版工程同步进来后，冲突选择为 `draft` 时当前文本保留草稿侧，选择 `incoming` 时基线与文本都指向新版。 |

## 核心运行链路

### 链路一：信任后首屏预览与快照

先看从“信任并预览”到惰性画布出现的跨边界交互。读图重点在于：编译、执行、快照和重建分别发生在哪个上下文，以及错误如何回到用户可见的位置。

```mermaid
sequenceDiagram
  accTitle: 信任后 Vue 预览如何生成惰性画布
  actor U as 用户
  participant S as Studio
  participant R as 沙箱页面
  participant P as buildPage
  U->>S: 信任并预览
  S->>S: 编译模块与 nonce
  S->>R: 注入 srcdoc 与 nonce
  R->>R: 执行组件并快照
  alt 启动成功
    R-->>S: postMessage 快照
    S->>P: 重建惰性页面
    P-->>S: srcdoc 与图层
  else 运行失败
    R-->>S: error 文本
    S-->>U: 显示问题与重试
  end
```

`buildVue` 先完成所有模块的解析与编译，再返回 `srcdoc`、`nonce`、`imports` 与 `targets`；宿主设置 iframe 后不会同步等待，而是靠 `postMessage` 收取快照。成功时 `Studio` 把 `body` 拼进 `VueSnapshot` 再调用 `updateFrame`，最终触发 `buildPage`；失败时 12 秒超时计时器会给出“未能启动”的诊断，缺依赖则提示加载 `frameleaf-deps.json` 或转桥接。==宿主从不直接读取沙箱 iframe 的 DOM==。

```ts
// src/features/studio/Studio.tsx · receive（节选，注释为讲解补充）
const receive = (event: MessageEvent) => {
  const bundle = compiledRef.current
  if (
    problemRef.current ||
    !bundle ||
    !runtimeRef.current ||
    event.source !== runtimeRef.current.contentWindow ||   // 必须来自当前运行时 iframe
    event.origin !== 'null' ||                            // 不透明源，拒绝其他来源
    event.data?.token !== bundle.nonce                     // 绑定本次构建，防止旧消息串入
  )
    return
  const { body, error } = event.data
  window.clearTimeout(timeoutRef.current)
  buildingRef.current = false
  setBuilding(false)
  if (typeof error === 'string') {
    problemRef.current = error.slice(0, 500)
    setProblem(problemRef.current)
    return
  }
  if (typeof body !== 'string' || body.length > 16000000) {
    problemRef.current = '预览内容过大'
    setProblem(problemRef.current)
    return
  }
  // 这里只把 body 字符串交给 buildPage，而不是挂载运行时 DOM
  updateFrame({ ...bundle, html: bundle.sheet + '<body>' + body + '</body>' })
}
```

### 链路二：修改圆角并提交为源码差异

第二个链路把一次检查器输入拆成“干跑校验、草稿叠加、提交编译、历史写入”四段。读图重点是：哪一步开始改变源码，失败时谁负责保留草稿，以及为什么一次输入可以在未提交前廉价撤销。

```mermaid
sequenceDiagram
  accTitle: 修改圆角后草稿如何落成源码
  actor U as 用户
  participant S as Studio
  participant F as 惰性页面
  participant H as 编辑历史
  U->>S: 圆角输入 24
  S->>S: 校验并压入草稿
  S->>F: 叠加草稿 DOM
  U->>S: 切换模式或查看修改
  S->>F: restoreStaticDom 还原
  S->>S: compileDraftActions
  alt 编译通过
    S->>H: write 增量修改
    H-->>S: 更新当前文本
    S->>F: 重新渲染页面
  else 编译失败
    S->>F: 恢复草稿叠加
    S-->>U: 提示并保留源码
  end
```

`changeStyle` 在对基线 `Field` 做一次 `stylePatch` 干跑校验后，才把动作压入 `draftPast`；真正改源码发生在 `flushDraft`。提交时先把惰性 DOM 还原到基线，避免把预览中的行内 `style` 当成源码；`compileDraftActions` 返回每个文件的目标文本后，`history.write` 记录最小范围，`Source.text` 才更新。编译失败路径会重新应用草稿叠加，用户不会因为一次无效提交丢失预览。

```ts
// src/features/studio/Studio.tsx · changeStyle（节选，注释为讲解补充）
const baseLayer = baseIndexRef.current.elements.get(curLayer.id)?.layer ?? curLayer
// 即使 DOM 已经叠加了草稿样式，也要从“未被草稿污染”的基线字段读取写入依据
const baseFields = readUntouchedStyles(doc, curLayer.id, frameRef.current.styles, project, draftCacheRef.current) ?? curFields
const baseField = baseFields[name]
try {
  // 先对真实源码偏移做一次干跑：偏移不存在、值非法或绑定冲突在这里就失败
  stylePatch(project, baseLayer, name, value, baseField, scope)
  pushDraftAction({
    kind: 'style',
    layerId: curLayer.id,
    templateId: templateKey(baseLayer),
    scope,
    edits: [{ prop: name, value, field: baseField }],
    label: propertyLabel(name)
  })
} catch (e) {
  onNotice((e as Error).message)  // 校验失败不产生草稿，也不触碰源码
}
```

### 链路三：写回磁盘时的基线校验与失败恢复

第三个链路只发生在用户明确选择“写回本地”或桥接模式之后。读图重点是三个失败分支：磁盘已被别人修改、追加文件已存在、以及多文件写到一半失败；它们分别对应“拒绝覆盖”“拒绝新建”“逆序恢复”。

```mermaid
sequenceDiagram
  accTitle: 本地桥写回如何阻止覆盖新内容
  participant S as Studio
  participant B as 本地桥
  participant D as 项目磁盘
  S->>B: POST /write 基线 与 新文本
  B->>D: 读取并比对基线
  alt 全部一致
    B->>D: 逐文件写入
    B-->>S: 200 written
    S->>S: 重定位剩余历史
  else 基线不一致
    B-->>S: 409 conflicts
    S->>S: 保留内存修改与补丁
  else 写入中断
    B->>D: 逆序恢复旧文本
    B-->>S: 500 与回滚结果
  end
```

桥客户端会把每个选中文件转成 `{ path, expected, next, created? }`，其中 `expected` 来自 `Source.original`；服务端只要发现任何一个文件不匹配，就在写第一个文件之前返回 409。写回成功后，`Studio` 还要调用 `rebaseHistoryAfterApply`，让未选中的旧编辑重新对齐到新的基线；否则下一次写回会重复应用已提交的改动。失败时内存中的 `Project` 和补丁仍保留，用户可以用 ZIP 或 `.patch` 兜底。仓库明确记录：若回滚时文件已被第三方改写，会被列入 `unrecovered`，需要人工核对。

```ts
// src/web/bridgeClient.ts · applyChangesToBridge（节选，注释为讲解补充）
const payload: { path: string; expected: string; next: string; created?: boolean }[] = []
for (const file of project.sources) {
  const next = selectedTexts.get(file.path)
  if (next === undefined || next === file.original) continue
  payload.push({
    path: file.path,
    expected: file.original,        // 把用户看到并编辑的基线一并提交
    next,
    ...(file.created ? { created: true } : {})
  })
}
if (!payload.length) return { ok: false, written: [], error: '请至少保留一项有效修改后再写回' }
const res = await fetch(bridge.url + '/write', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Frameleaf-Token': bridge.token },
  body: JSON.stringify({ files: payload })
})
const data = await res.json().catch(() => ({}))
if (!res.ok || !data.ok) {
  const detail =
    Array.isArray(data.conflicts) && data.conflicts.length
      ? `以下本地路径存在冲突，已阻止覆盖：${data.conflicts.join('、')}`
      : Array.isArray(data.unrecovered) && data.unrecovered.length
        ? `写回中断，待人工核对：${data.unrecovered.join('、')}`
        : data.error || `写回失败（HTTP ${res.status}）`
  return { ok: false, written: [], error: detail }
}
```

## 关键机制与设计取舍

### 机制：双 iframe 与快照通道

读图目标：区分“执行项目代码的沙箱”和“供宿主测量与编辑的惰性页面”，以及消息如何被绑定到一次构建。

```mermaid
flowchart TD
  accTitle: 双视图隔离如何保护宿主页面
  P[注入策略与随机数]:::warn --> R1[[编译项目]]:::core
  subgraph Sandbox[脚本沙箱 不透明源]
    R1 --> R2[执行组件]:::async
    R2 --> R3[采集 DOM 快照]:::core
  end
  R3 -->|快照消息| H1[校验来源与令牌]:::entry
  subgraph Host[宿主页面]
    H1 --> H2[[重建惰性页面]]:::core
    H2 --> H3[测量与标注]:::ok
  end
```

源码可证：运行时 iframe 只有 `allow-scripts`；CSP 以 `default-src 'none'` 为底，只放行带 nonce 的内联脚本与 `data:` 模块；宿主校验 `event.source`、`origin === 'null'` 与构建期 `nonce`。由此推断，设计意图是限制项目脚本接触工作台状态，同时只把可解析的 DOM 字符串交给宿主；这不是完整的沙箱证明。

桥接模式是另一条路径：它嵌入真实开发服务器，不具备这套不透明源隔离，安全边界主要依赖回环监听、随机 token 与用户主动信任。

```ts
// src/web/vuePreview.ts · buildVue（节选，模板内容简化，注释为讲解补充）
const nonce = crypto.randomUUID()
const policy =
  "default-src 'none'; script-src 'nonce-" +
  nonce +
  "' data:; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'"
const cssText = styles.join('\n').replace(/<\/style/gi, '<\\/style')
const sheet = '<style>' + cssText + '</style>'
const srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">
  ${sheet}<script nonce="${nonce}" type="importmap">${JSON.stringify({ imports }).replaceAll('<', '\\u003c')}</script>
  <body><div id="${mount}"></div><script nonce="${nonce}" type="module">
  // ……注入 previewLayers、资源映射与 ${start} 启动代码……
  </script></body>`
```

| 约束 | 当前选择 | 代价与边界 |
| --- | --- | --- |
| 项目脚本不可信 | 不透明源 iframe + CSP + nonce | 不能直接访问宿主，必须序列化快照；复杂依赖需预打包 |
| 宿主需要测量 DOM | 单独的同源惰性 iframe，禁止脚本 | 动态运行的 DOM 不会直接出现，必须经由快照同步 |
| 真实工具链需求 | 本地桥代理 dev server | 隔离强度下降，只应对可信工程使用 |

::warning[桥接模式不具备不透明源隔离，只应对可信本地工程启用]

### 机制：CSS 胜出声明的回指

读图目标：当浏览器已经完成层叠计算后，编辑器如何知道当前生效的声明来自源码哪一段。

```mermaid
flowchart TD
  accTitle: 样式回指如何找到胜出的声明
  A[/CSS 文本/]:::entry --> B[解析 CSS 声明]:::core
  B --> C[追加平行标记]:::core
  C --> D[浏览器计算层叠]:::core
  D --> E[读取计算样式标记]:::core
  E --> F{命中声明}:::warn
  F -->|是| G[回填偏移与共享数]:::ok
  F -->|否| H[回退基础规则]:::warn
```

`markerReset` 用 `@layer` 与 `:where(*)` 把 `--fl-source-*` 重置，避免子元素继承父标记；`styleIndex` 为每条受支持声明追加平行标记，`!important` 随之复制。

浏览器仍决定谁胜出；`readStyles` 用 `getComputedStyle` 读标记取 `entryId`，再查 `entries` 得 `Block` 与偏移，因此媒体查询、scoped 选择器和源码顺序无需重写。`font`/`background` 等简写标为 `appendOnly`，回退计算值后追加。

```ts
// src/web/styleSource.ts · styleIndex 内 mark（节选，注释为讲解补充）
function mark(container: Container, block: Block, base: boolean) {
  const marker = (prop: string, id: number, important = false) => {
    container.append({ prop: prefix + prop, value: String(id), important })
  }
  if (base) marker('rule', blocks.push(block) - 1)
  for (const decl of [...(container.nodes ?? [])]) {
    if (decl.type !== 'decl' || !decl.source?.end) continue
    const key = decl.prop.toLowerCase()
    const targets =
      key === 'background'
        ? ['background-color']
        : key === 'font'
          ? ['font-size', 'font-weight', 'line-height']
          : [key]
    if (!properties.includes(targets[0] as Property) || !CSS.supports(key, decl.value)) continue
    const valueStart = decl.source.start!.offset + decl.prop.length + (decl.raws.between ?? ':').length
    const raw = decl.raws.value?.raw ?? decl.value
    if (text.slice(valueStart, valueStart + raw.length) !== raw) continue
    const appendOnly = key === 'font' || (key === 'background' && !CSS.supports('background-color', decl.value))
    const id = entries.push({
      block, start: offset + decl.source.start!.offset, end: offset + decl.source.end!.offset,
      valueStart: offset + valueStart, valueEnd: offset + valueStart + raw.length,
      value: decl.value, important: !!decl.important, appendOnly
    }) - 1
    for (const prop of targets) marker(prop, id, decl.important)
  }
}
```

| 约束 | 当前选择 | 代价与边界 |
| --- | --- | --- |
| CSS 层叠语义复杂 | 用浏览器计算，编辑器只查标记 | 需要在预览副本上注入声明，源码不能被改动 |
| 共享选择器不能误写成单实例 | `shared` 统计匹配数与多页条件 | `:hover`、伪元素等匹配数可能为 0；复杂嵌套可能跳过 |
| 动态样式/类名不能硬写 | 检测 `bound`/`classBound` 并阻止 | 用户必须回到源码修改，体验上有摩擦但避免生成冲突表达式 |

::success[媒体查询与共享选择器同时命中时，编辑仍能回指到当前胜出的源码声明]

### 机制：草稿折叠与提交

读图目标：多次视觉修改如何在提交时折叠成净结果，并避免同一跨度内多次替换互相破坏。

```mermaid
flowchart TD
  accTitle: 草稿动作如何折叠成源码替换
  A([草稿动作列表]):::entry --> B[按模板与规则槽折叠]:::core
  B --> C[生成源码补丁]:::core
  C --> D{同跨度多属性}:::warn
  D -->|是| E[合并为单次替换]:::core
  D -->|否| F[按偏移降序应用]:::core
  E --> G[(源码文本与新历史)]:::store
  F --> G
```

`compileDraftActions` 第一阶段用 `local:${templateId}` 或 `rule:${path}:${block.start}` 加属性名构造槽位，同一槽位只保留最后值，“12 → 16 → 24”因此只产生一条源码修改。

第二阶段调用 `stylePatch` 得原子 `Patch`；同跨度多属性必须合并为一次替换，否则第二个 patch 会使用失效偏移；最后按偏移降序应用，区间重叠即抛错。==先折叠净效果，再按坐标降序落笔==。

```ts
// src/web/visualDraft.ts · compileDraftActions（节选，注释为讲解补充）
for (const action of actions) {
  const row = index.elements.get(action.layerId)
  if (!row) continue
  if (action.kind === 'text') {
    textSlots.set(action.templateId, { layer: row.layer, value: action.value })
  } else {
    for (const edit of action.edits) {
      const local = isLocal(edit.field, action.scope)
      // 共享规则按“文件 + 规则起点”合并；行内样式按“模板 ID”合并
      const blockKey =
        !local && edit.field.block
          ? `rule:${edit.field.block.path}:${edit.field.block.start}`
          : `local:${action.templateId}`
      styleSlots.set(`${blockKey}:${edit.prop}`, {
        layer: row.layer,
        prop: edit.prop,
        value: edit.value,
        scope: action.scope,
        field: edit.field
      })
    }
  }
}
// ……对每个净槽位生成源码补丁；同跨度 patch 合并为一次替换，再按偏移降序应用……
```

| 竞态/边界 | 当前处理 | 影响 |
| --- | --- | --- |
| 同一属性连续修改 | 槽位覆盖为最终值 | 源码只出现最终值，历史按动作前缀提交 |
| 同元素一次改多个属性 | 同跨度 patch 合并 | 避免第二个替换使用已失效偏移 |
| 两个 patch 区间重叠但不是同一跨度 | 抛错并保留草稿 | 不生成可能破坏语法的补丁 |
| 预览 DOM 已叠加草稿 | 提交前 `restoreStaticDom` | 防止把预览行内样式误写进源码 |

### 机制：选择性补丁的坐标对齐

读图目标：当用户只提交一部分历史步骤时，跳过的步骤如何改变后续步骤的字符偏移，以及何时必须报冲突。

```mermaid
flowchart TD
  accTitle: 跳过部分编辑时坐标如何重放
  A([重建会话基线]):::entry --> B[遍历全部编辑]:::core
  B --> C{编辑被排除}:::warn
  C -->|是| D[登记跳过跨度]:::warn
  C -->|否| E{与跳过区重叠}:::danger
  E -->|是| F[报告冲突]:::danger
  E -->|否| G[位移后应用]:::core
  G --> H[(目标文件文本)]:::store
  D --> B
```

`buildSelectiveTexts` 先从当前 `file.text` 逆向回放 `past` 恢复会话基线，避免把已保存草稿误当新修改；再只重放未排除编辑，维护按起点排序、互不重叠的 `skipped` 跨度与 `delta`。

登记跳过编辑时合并重叠或相接跨度；应用保留编辑时先减去之前的跳过位移，再验证旧文本仍匹配。若命中跳过跨度或同点插入，即判冲突。==位置可以平移，重叠不能猜测==。

```ts
// src/web/deliver.ts · buildSelectiveTexts（节选，跳过跨度合并从略，注释为讲解补充）
let current = sessionBase
const skipped = []                  // 跳过编辑在完整历史坐标中的区间与长度差
for (const { index, edit } of entries) {
  const editStart = edit.start
  const editEnd = edit.start + edit.removed.length
  const delta = edit.inserted.length - edit.removed.length
  if (excluded.has(index)) {
    // ……按完整历史坐标登记、合并跳过跨度，维护 start/end/delta……
    continue
  }
  // 保留编辑与跳过区间重叠时，无法安全重放，宁可报冲突
  for (const s of skipped) {
    const bothPoint = s.start === s.end && editStart === editEnd && s.start === editStart
    const rangeOverlap = editStart < s.end && editEnd > s.start
    if (bothPoint || rangeOverlap) { failed = true; break }
  }
  if (failed) break
  // 把完整历史坐标换算成跳过之后的当前坐标，再验证旧文本仍存在
  let shift = 0
  for (const s of skipped) if (s.end <= editStart) shift += s.delta
  const at = editStart - shift
  if (at < 0 || at + edit.removed.length > current.length) { failed = true; break }
  if (current.slice(at, at + edit.removed.length) !== edit.removed) { failed = true; break }
  current = current.slice(0, at) + edit.inserted + current.slice(at + edit.removed.length)
  // 保留编辑改变了长度，跳过区间中位于它之后的坐标要一起平移
  for (const s of skipped) {
    if (s.start >= editEnd) { s.start += delta; s.end += delta }
  }
}
```

| 约束 | 当前选择 | 代价与边界 |
| --- | --- | --- |
| 跳过编辑改变字符长度 | 维护 `delta` 并平移后续偏移 | 逻辑复杂，需覆盖插入点、替换重叠、删除等情形 |
| 历史与当前文本可能被手动改乱 | 先逆放校验，再逐步校验 `removed` | 校验失败时无法生成补丁，只能列出冲突 |
| 写回一部分后剩余历史仍要可用 | `rebaseHistoryAfterApply` 重锚定 | 若剩余编辑无法重放，退化为单条整体 diff，仍保证可继续写回 |

## 实践建议与设计启示

Frameleaf 最值得复用的不是某个具体 UI 组件，而是三条可迁移的边界：执行与编辑分离、目标解析与写入时机分离、差异计算与磁盘提交分离。下面把这几条放进不同场景，再说明怎样用最小配置接入、如何选路径以及如何排障。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 项目脚本不可信，宿主又要测量真实布局 | 执行态与编辑态分属不同 browsing context，用字符串快照通信 | 若场景是 Markdown/BI 白板而非 DOM，可把 iframe 换成 Web Worker + 结构化 AST | 在用户内容中注入读取父页面的脚本，确认被阻断；检查宿主只收到白名单字段 |
| CSS 层叠规则复杂 | 用目标运行时自己算胜出结果，再通过标记回指源码 | 目标若为 JSON 样式表或设计 token，不需要 PostCSS 标记，改为“路径 + 生效值”记录 | 构造 specificity、媒体查询、`!important` 同时命中的声明，验证写入落在正确文件行 |
| 编辑需即时反馈且可撤销 | 延迟提交：动作日志折叠成净效果，按前缀生成历史 | 单文件小配置可省掉草稿层，直接写结构化对象；但保留“每次提交可逆” | 连续改两次同一属性再撤销一次，确认预览与源码各自的状态符合预期 |
| 磁盘可能被其他编辑器修改 | 写回请求携带基线，全部校验通过后才动盘，失败可回滚 | 数据库场景用 `updated_at`/版本列或 ETag/If-Match 取代全文比对 | 读取后从外部改文件再写回，期望 409 且磁盘不变；再模拟第二个文件写入失败，确认第一个被恢复 |
| 用户只交付部分修改 | 选择性重放保留步骤，跳过步骤记录位移与冲突 | 若改动天然按对象/节点标识，可用 ID 重放取代字符偏移 | 同文件前后两处修改，只导出后一处，补丁上下文应正确；构造重叠修改应报冲突 |
| 上游工程会继续演进 | 三路合并，冲突显式暴露，自动合并只接受可证一致结果 | 结构化配置可用 schema-aware 合并；普通文本继续用行级保守策略 | 相邻行双方各改一处应报冲突；完全相同的修改应自动合并 |

### 最小接入与运行边界

接入有两条路径：用 Vite 跑仓库，或用 `dist/` 加 `bin/frameleaf.mjs` 启动本地桥与 Studio。后者由 `127.0.0.1:5389` 提供 UI、`127.0.0.1:5390` 提供桥；目标工程有 dev server 时代理它，否则只做目录读写。

```mermaid
flowchart TD
  accTitle: 本地运行的进程与端口边界
  subgraph Browser[浏览器]
    UI([Studio 界面]):::entry
  end
  subgraph Loopback[仅回环地址]
    BR[[本地桥进程]]:::core
    DEV[目标开发服务器]:::external
  end
  DISK[(项目磁盘)]:::store
  UI -->|读取与写回| BR
  BR -->|代理并注入| DEV
  BR -->|读源码写回| DISK
  BR -->|返回代理页面| UI
```

`bin/frameleaf.mjs` 会先尝试探测 `5173/5174/3000/4173/3001/8080/8000` 上的 HTML 服务，也可用 `--url` 显式指定；它把桥地址与随机 token 放进自动打开 URL 的 query 参数，`App.tsx` 只在 host 是 `127.0.0.1`/`localhost` 时读取，并立即从地址栏移除参数。需要 Node.js 22+、npm、带 WebGL 的桌面浏览器；Vue 预览默认内置 Vue 3、Vue Router 4、Pinia 3，其他包要么用本地桥，要么用 `vue:deps` 预先打包。

```bash
# 方式一：在 Frameleaf 仓库内开发
git clone https://github.com/jasper-jiang01/frameleaf.git
cd frameleaf
npm ci
npm run dev

# 方式二：构建后启动本地桥，并用目标工程的开发服务器
npm run build
# 先在目标工程启动 dev server，例如 npm run dev
node bin/frameleaf.mjs /path/to/your-project --url http://localhost:5174
# 可选：打包目标工程已安装的额外浏览器依赖，输出 frameleaf-deps.json
npm run vue:deps -- /path/to/your-project @lucide/vue
```

| 文件或配置 | 作用 | 何时需要 |
| --- | --- | --- |
| `package.json` 的 `dev`/`build`/`test`/`bridge` | 开发、构建、Playwright 测试与单独启动桥 | 本地开发或 CI |
| `bin/frameleaf.mjs` | 启动 Studio UI 与桥；自动探测端口；生成自动连接 URL | 希望一条命令使用构建产物 |
| `scripts/bridge.mjs` | 回环 HTTP 桥、dev server 代理、overlay 注入与基线写回 | 复杂工程或写回真实目录 |
| `scripts/vue-deps.mjs` | 在目标工程内用 Vite 打包指定依赖，输出 `frameleaf-deps.json` | 沙箱预览缺少 npm 包时 |
| 目标工程的 `package.json`、`index.html`、`src/` | 被导入的 `Project` 源 | 所有真实工程；Vue/React 单组件可只导入 `.vue` |
| `dist/` | 构建后的 Studio 静态文件 | 使用 `bin/frameleaf.mjs` 的 UI 托管模式 |

### 选型：沙箱、依赖包还是本地桥

选择条件不是“哪个更强”，而是“目标工程在预览时需要多少真实工具链”。读图时先判断框架和依赖是否内置；若内置依赖足够，再检查是否存在预处理器、自定义 Vite 插件或 SSR；任何一项为“是”，都应升级到本地桥而不是在沙箱里伪造。

```mermaid
flowchart TD
  accTitle: 沙箱、依赖包与本地桥的选择条件
  A([导入工程]):::entry --> B{框架工程}:::core
  B -->|否| C([沙箱预览]):::ok
  B -->|是| D{依赖全内置}:::warn
  D -->|是| C
  D -->|否| E([本地桥]):::warn
  C --> F{含预处理器或插件}:::warn
  F -->|有| E
  F -->|无| G([可视化编辑]):::ok
```

| 条件 | 可观察症状 | 选择 | 下一步检查 |
| --- | --- | --- | --- |
| 纯 HTML/CSS 或 React/Vue 仅用内置运行时 | 预览成功、可选中、诊断项显示兼容 | 沙箱 | 打开诊断报告，确认依赖列表为空 |
| 出现未内置 npm 导入 | 诊断项为 `block`：“检测到 N 个未内置依赖” | `vue:deps` 或本地桥 | 运行 `npm run vue:deps -- <项目> <包名>`，或在目标工程启动 dev server 后接桥 |
| Sass/Less/CSS Modules 或自定义 Vite 插件 | 诊断项为 `warn`，预览样式不完整或编译失败 | 本地桥 | 确认目标工程自己的 `npm run dev` 可正常渲染 |
| SSR、Next/Nuxt、真实接口、私有 UI 库 | 沙箱空白、接口失败或组件缺失 | 本地桥 | 检查目标页面在浏览器直连 dev server 时是否正常 |
| 动态 `className={...}` / `:class` | 检查器显示只读，或提示动态类名 | 源码编辑或桥接 | 在模板/脚本中改表达式，确认静态类名可被替换 |

### 排障：从症状到下一步检查

```mermaid
flowchart TD
  accTitle: 排障如何按错误来源分流
  N0["用户首个症状"]
  N1["构建失败"]
  N2["资源缺失"]
  N3["运行环境不足"]
  N4["写回冲突"]
  N0 -->|"构建失败"| N1
  N0 -->|"资源缺失"| N2
  N0 -->|"运行环境不足"| N3
  N0 -->|"写回冲突"| N4
```

排障时先看用户能观察到的第一个症状，再按错误来源分流：构建失败、资源缺失、运行环境不足或写回冲突。下面的决策图不尝试替代日志，而是把“下一步检查什么”固定下来，避免在错误的层级反复重试。

```mermaid
flowchart TD
  accTitle: 从首个症状定位下一步检查
  A([预览或编辑异常]):::entry --> B{问题大类}:::core
  B -->|环境| C{环境症状}:::warn
  B -->|写回| G{提示冲突}:::danger
  C -->|依赖缺失| D[打包依赖或桥接]:::ok
  C -->|样式缺失| E[改用本地桥]:::warn
  C -->|接口失败| E
  G -->|是| H[重载后再写回]:::ok
  G -->|否| I[检查路径与权限]:::warn
```

| 症状 | 可能原因 | 下一步检查 |
| --- | --- | --- |
| 编译错误或“超过 12 秒未启动” | 入口推断错误、SFC/JSX 语法错误、缺失依赖 | 看错误文本中的文件路径与第一行；确认 `package.json` 中的入口与 `src/main.*` 是否存在 |
| “未提供依赖” | 裸模块不在内置列表，也没有已加载的依赖包 | 用 `vue:deps` 打包，或改走本地桥；确认包只有一个 JS chunk 且不超过 20 MB |
| 样式不生效或预览缺样式 | Sass/Less、CSS Modules、外部 CSS 未被沙箱编译 | 在目标工程运行 dev server，确认桥接代理页面样式完整；检查 `frameleaf-deps.json` 是否含 CSS |
| 动态类名/动态样式无法修改 | `classBound`/`bound` 检测到表达式 | 在源码中改模板或脚本；不要尝试强制写入行内，否则会与动态绑定冲突 |
| 写回返回 409 或列出冲突文件 | 磁盘内容已不是 `expected` 基线，或新增文件已存在 | 重新导入/重新拉取 bundle，确认外部编辑后再写回；保留当前内存修改并导出补丁 |
| 写回中断并提示 `unrecovered` | 回滚时文件又被第三方修改，无法安全恢复 | 按提示路径逐个核对，必要时用版本控制或备份恢复；不要重复提交同一批载荷 |
| 预览空白但源码可编辑 | SSR、自定义构建插件、后端接口或路由依赖未在沙箱中提供 | 启动目标 dev server 后使用本地桥；检查桥的 `/health` 与 token 是否被浏览器接受 |

## 参考来源

### 相关高星 GitHub 仓库

- [onlook-dev/onlook](https://github.com/onlook-dev/onlook)：同样是“在真实代码上做可视化设计”的工具，可对照它如何运行本地 dev server、组织画布与外部编程 Agent，理解 Frameleaf 选择“轻量本地桥 + 内置编译沙箱”的取舍。
- [stagewise-io/stagewise](https://github.com/stagewise-io/stagewise)：把浏览器选区、预览与编程 Agent 放在同一工作流中，适合对照“选区上下文如何交给 Agent”的另一种产品形态。
- [aidenybai/react-grab](https://github.com/aidenybai/react-grab)：聚焦于把 React 组件树与源文件位置复制给 Agent，可对照 Frameleaf 中 `__reactFiber$`、`__flSource` 与组件路径提示的实现思路。
- [open-pencil/open-pencil](https://github.com/open-pencil/open-pencil)：Frameleaf 设计模式使用其设计画布与代码生成能力；该仓库的 `.fig` 读取、设计到代码导出与 SDK 有助于理解两项目之间的边界。
- [vuejs/repl](https://github.com/vuejs/repl)：官方 Vue SFC REPL，可对照“编译 SFC + 浏览器内挂载 + import map”的实现方式与部署约束。

### 相关深度文章与官方资料

- [MDN：Content Security Policy (CSP)](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP)：解释 `default-src 'none'`、nonce 与 `data:` 脚本限制的作用，帮助判断 Frameleaf 运行时 iframe 的隔离边界。
- [MDN：`<iframe>` 元素](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe)：说明 `sandbox` 的 `allow-scripts`、`allow-same-origin` 与 `srcDoc` 行为，是理解双 iframe 权限差异的直接依据。
- [Git：git-apply 文档](https://git-scm.com/docs/git-apply)：解释 unified diff 的上下文、`--check` 与原子应用语义，可对照 Frameleaf 生成 `git apply` 兼容补丁时的边界。
