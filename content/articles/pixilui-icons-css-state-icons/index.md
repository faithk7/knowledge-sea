---
slug: pixilui-icons-css-state-icons
title: PixilUI Icons：把 Agent 状态写进 CSS 的自包含图标架构
summary: PixilUI Icons 把动画、状态与无障碍封装进单个 SVG：宿主元素设置属性，CSS 选择器与自定义属性完成切换，React、Vue、Svelte 只做薄包装。本文沿一条 Agent 工具运行链路，拆解其资产、组件、生成器与校验链，并给出可迁移的接入与排障方案。
topics:
- open-source
- agent-ui
tags:
- css
- react
- sdk
- architecture
language: zh
status: published
access: free
published_at: 2026-12-25T09:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/pixilui/pixilui-icons
  references: []
  generated_at: 2026-12-25T09:08:25.438Z
---

## 核心结论

- **自包含图标**是系统的基本单位：一个 SVG 同时携带路径、CSS、状态规则与减少动态保护，浏览器直接执行，不需要动画库。
- **宿主状态协议**把状态放在图标外：`data-state`、`data-working`、`aria-expanded` 等属性写在祖先元素上，图标只负责把 DOM 属性映射成视觉状态。
- **按图标子路径导出**：`react/*`、`vue/*`、`svelte/*`、`svg/*` 各自独立，没有聚合入口；构建器只解析被导入的图标模块。
- **静态约束校验**：`check.mjs` 在浏览器外检查作用域、关键帧、动效媒体查询、颜色与几何；`preview.mjs` 补足肉眼判断。
- 主要边界：仓库内是上游生成后的发布产物；可见 CI 只对 React 19 做 SSR 冒烟，Vue、Svelte 编译与视觉回归不在工作流内。

## 背景

AI 产品里的图标经常要回答“现在发生了什么”：工具调用在等待、执行、完成还是失败，复制按钮是否已经变成勾选，菜单是否展开。传统图标库提供静态字形，团队往往再引入动画库或为每个业务状态写组件，结果把状态判断散落在组件树里。

PixilUI Icons 走的是另一条路：让 SVG 自己携带 CSS，让父元素只声明状态，让框架包装只负责渲染。它的核心不是“画了 1,490 个图标”，而是把图标变成一种**可声明、可组合、可静态检查的状态化资产**。

| 维度 | 核对结果 | 证据位置 |
| --- | --- | --- |
| 动画图标 | 1,490 个 | `svg/` |
| 静态图标 | 1,490 个 | `still/` |
| 品牌徽标 | 163 个，其中 125 个带品牌色开关 | `logos/`、`icons.json` |
| 清单记录 | 1,653 条，含主图标与品牌徽标 | `icons.json`、`package/icons.json` |
| 带状态交互 | 84 个：57 个 `data-state`、8 个 ARIA 钩子、26 个 `data-working`，取并集 | `icons.json`、`README.md` |
| 四态 Agent 图标 | 24 个，支持 `waiting`、`working`、`done`、`failed` | `icons.json`、`README.md` |
| 组件文件 | React、Vue、Svelte 各 1,653 个 | `package/{react,vue,svelte}/` |

这些数字来自对提交 `3541405` 的本地统计；清单里 1,653 条记录包含 163 条品牌徽标，因此主图标是 1,490 个。README 所说的“84 个带状态”正好等于三类交互钩子的并集，而不是 57 个 `data-state` 图标的简单计数。

## 系统全景

```mermaid
stateDiagram-v2
  accTitle: 工具调用与复制按钮的状态变化
  state "waiting" as N0
  state "working" as N1
  state "done" as N2
  state "failed" as N3
  state "复制按钮" as N4
  state "copied" as N5
  N0 --> N1 : 随后进入
  N1 --> N1 : 循环执行
  N1 --> N2 : 成功结束
  N1 --> N3 : 失败结束
  N4 --> N5 : 点击复制
```

设想一个 Agent 运行面板：一次工具调用先进入 `waiting`，随后 `working` 循环，最后落在 `done` 或 `failed`；旁边有复制按钮，点击后切换到 `copied`。界面会被频繁重渲染，构建要尽量小，还要照顾开启“减少动态”的用户。图标系统需要在这些约束下，让状态变化只依赖声明式属性，而不是额外的动画实例管理。

```mermaid
flowchart TD
    accTitle: PixilUI Icons 的子系统与进程边界
    subgraph UP["上游生成"]
        GEN[上游生成与发布]:::external
    end
    subgraph REPO["仓库资产与工具"]
        ASSET[(SVG 与静态资产)]:::store
        MAN[(清单文件)]:::store
        TOOL[[校验与生成脚本]]:::core
    end
    subgraph PKG["运行时包"]
        COMP[三框架组件包]:::core
    end
    subgraph CLIENT["消费端浏览器"]
        APP([应用界面]):::entry
        HOST[宿主状态属性]:::core
        DOM[图标 DOM 与 CSS]:::core
    end
    GEN -->|生成| ASSET
    GEN -->|生成| MAN
    GEN -->|发布| COMP
    ASSET -->|校验| TOOL
    MAN -->|检索| TOOL
    TOOL -->|生成源码| APP
    COMP -->|导入| APP
    APP -->|设置属性| HOST
    HOST -->|级联| DOM
```

这张图把两类边界放在一起：仓库内的资产、清单、工具链与运行时包，以及浏览器里的应用、宿主元素和图标 DOM。上游生成器不在浏览器进程里，也不在本仓库里；`COMP` 是发布产物，`TOOL` 既校验仓库资产，也能为消费端生成单个组件源码。

| 功能 | 子系统 | 组件或符号 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 自包含绘制 | 图标资产 | SVG 根元素、内联 `<style>`、`<path>` | 浏览器、组件生成器 | 路径与关键帧 → 可渲染图标 | 宿主属性与 CSS 变量 | `svg/tool.svg`、`svg/copy-check.svg` |
| 语义清单 | 图标资产 | `icons.json` 记录数组 | `find.mjs`、文档、接入流程 | 查询或过滤 → 候选与钩子 | 无运行时状态 | `icons.json` |
| 跨框架渲染 | 组件包装 | `inside`、`icon`、`Icon.svelte`、生成的 React 组件 | 应用 | props → `svg.pxi-*` | props 局部；业务状态仍归宿主 | `package/lib/markup.js`、`package/lib/vue.js`、`package/lib/Icon.svelte`、`package/react/*.js` |
| 检索与生成 | 接入工具链 | `searchIcons`、`iconComponent`、`innerToJsx` | Agent skill、贡献者 | 查询或 SVG → 候选或 TSX | 无持久状态 | `skills/pixilui-icons/scripts/find.mjs`、`component.mjs` |
| 校验与发布 | 质量与发布 | `check.mjs`、`package.json` 的 `exports`、GitHub Actions | CI、npm 消费者 | 变更 → 检查结果、模块与包 | 无运行时状态 | `skills/pixilui-icons/scripts/check.mjs`、`package/package.json`、`.github/workflows/check.yml` |

划分职责的理由很直接：SVG 负责“图形与动效”，清单负责“语义与发现”，组件包负责“框架适配”，工具链负责“准入”。如果清单合进 SVG，检索就必须解析 CSS；如果组件包装合进 SVG，状态逻辑会泄漏到 React、Vue、Svelte 三套实现；如果校验搬进浏览器，CI 就无法在没有页面的情况下拦截回归。

还需注意一条资料边界：仓库中的 `svg/`、`still/` 与 `package/` 是发布产物，CONTRIBUTING 明确说仓库在每次发布时由上游源写出，但上游生成器本身没有随仓库提供。`component.mjs` 是消费端把单个 SVG 转成 TSX 的工具，不是这批资产的批量生成器；上游生成器的内部实现材料未说明。

## 核心组件逐一拆解

下面按三个子系统拆解：自包含图标资产、跨框架组件包装、接入校验与发布。每个组件先说明用途与边界，再沿一张图解释数据变化、状态归属和失败路径，最后给出源码证据与“设计与实践”小结。

### 子系统一：自包含图标资产

这个子系统只有两类东西：可执行的 SVG 文件和描述它们的 JSON 清单。SVG 拥有视觉与动效，清单拥有语义与状态词汇；两者通过同一个 `id` 对齐。

#### 组件一：自包含 SVG 资产

自包含 SVG 解决的是“图标的行为跟着图标走”。它不引入外部样式表、脚本或动画库；把文件复制进页面，动效就在文件里。对于 React 或 Vue 模板，必须改用组件，因为模板编译会丢掉 `<style>`。

```mermaid
flowchart TD
    accTitle: 一个 SVG 如何响应宿主属性
    A([宿主元素属性]):::entry --> B{匹配哪类选择器}:::core
    B -->|悬停聚焦| C[播放一次动效]:::async
    B -->|状态| D[设置状态变量]:::store
    B -->|循环| E[循环播放动效]:::async
    B -->|无匹配| F[保持静止图形]:::warn
    D --> G[切换状态图层]:::ok
```

读图时先看入口：宿主元素上的属性是唯一输入，图中四条分支对应四类选择器。悬停与键盘焦点使用同一套精确选择器，`data-pxi-play` 让非指针环境也能重放；`data-state` 写入 CSS 变量；`data-working` 或 `aria-busy="true"` 进入循环；没有属性匹配时回到静止图形。

状态分支不会触发 JavaScript，也不会修改业务数据。它只让 `[data-state=...]` 规则改变几个自定义属性，再由 `opacity: var(--pxi-...)` 控制状态图层；未知状态名不会报错，只是没有规则可匹配。状态提交点始终是宿主元素的属性，而不是图标内部。

```html
<!-- 节选自 svg/copy-check.svg；为排版换行，路径与部分规则省略 -->
<svg class="pxi pxi-copy-check" viewBox="0 0 24 24" width="24" height="24"
     fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"
     aria-hidden="true">
  <style>
    .pxi-copy-check { stroke-width: var(--pxi-stroke, 1.5); overflow: visible; }
    .pxi-copy-check * { transform-box: fill-box; transform-origin: center; }
    .pxi-copy-check .y { stroke-dasharray: 1; }
    .pxi-copy-check .y,
    [data-state=copied] .pxi-copy-check .x { opacity: 0; }
    [data-state=copied] .pxi-copy-check .x { scale: .5; }
    [data-state=copied] .pxi-copy-check .y { opacity: 1; }
  </style>
  <g class="x"><path class="b" d="M5.6 15.35A3.5 3.5 0 0 1 3 12V6.5A3.5 3.5 0 0 1 6.5 3H12A3.5 3.5 0 0 1 15.35 5.6"/><path class="f" d="M8.5 12.25A3.75 3.75 0 0 1 12.25 8.5L17.25 8.5A3.75 3.75 0 0 1 21 12.25L21 17.25A3.75 3.75 0 0 1 17.25 21L12.25 21A3.75 3.75 0 0 1 8.5 17.25Z"/></g>
  <path class="y" pathLength="1" d="M5 13L9.5 17.5L19 7"/>
</svg>
```

```mermaid
classDiagram
  accTitle: copy-check 的契约结构与勾选绘制
  class N0["copy-check SVG"]
  class N1["viewBox/currentColor"]
  class N2["pxi-copy-check 规则"]
  class N3["data-state 属性"]
  class N4["copied 状态"]
  class N5["pathLength"]
  class N6["stroke-dasharray 1"]
  class N7["stroke-dashoffset"]
  N0 ..> N1 : 固定
  N0 ..> N2 : 规则统一前缀
  N2 ..> N3 : 状态效果置于其下
  N3 ..> N4 : copied 时生效
  N0 ..> N5 : 设置
  N5 ..> N6 : 配合
  N6 ..> N7 : 驱动勾选线绘制
```

这段源码保留了 `copy-check` 的根契约：固定的 `viewBox` 与 `stroke="currentColor"`，所有规则以 `.pxi-copy-check` 开头，所有状态效果放在 `[data-state=copied]` 下（关键帧与悬停选择器在节选中省略）。`pathLength="1"` 配合 `stroke-dasharray: 1` 让勾选线可以通过 `stroke-dashoffset` 绘制出来。

```mermaid
classDiagram
  accTitle: 悬停触发器如何降低宿主特异性
  class N0[":is 触发器"]
  class N1[":where 宿主匹配"]
  class N2["button, a 宿主"]
  class N3["data-pxi 宿主"]
  class N4["hover/focus-visible"]
  class N5["宿主特异性为零"]
  class N6["图标规则"]
  class N7["应用样式"]
  N0 ..> N1 : 宿主取自 :where
  N0 ..> N4 : 触发条件为悬停或焦点
  N1 ..> N2 : 匹配按钮与链接
  N1 ..> N3 : 匹配 data-pxi
  N1 ..> N5 : 宿主匹配部分贡献归零
  N5 ..> N6 : 约束图标规则
  N6 ..> N7 : 避免压过应用样式
```

真正决定边界的是选择器与媒体查询，而不是某个特定图标。仓库的 hover 触发器固定为 `:is(:where(button, a, [role=button], [data-pxi]):is(:hover, :focus-visible), [data-pxi-play])`，其中 `:where(...)` 的作用是把宿主匹配部分对特异性的贡献降为零，避免图标规则反过来压过应用自己的样式。

图标内部只负责图层，::principle[把状态写在共同祖先上，CSS 变量沿 DOM 继承]。

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计 | 一个 SVG 同时保存路径、样式和状态图层；宿主只写属性。 |
| 不变量与防错 | 规则与关键帧按 `pxi-{id}` 作用域；动效包在 `prefers-reduced-motion: no-preference` 内；减少动态下状态形状仍生效，防 CSS 泄漏和状态丢失。 |
| 迁移实践 | 适用于状态有限、动画能用 CSS 表达的图标。代价是每个图标重复少量 CSS，且没有动画完成事件；更简单的替代是静态 SVG 加 class 切换。最小契约是唯一根 id、宿主状态属性、动效媒体门。边界测试：在 `reduce` 下设置 `data-state=done`，期望无动画但勾选图形可见。 |

#### 组件二：图标清单 icons.json

`icons.json` 是图标系统的语义索引：它不参与浏览器运行，却决定 Agent 如何找到图标、文档如何生成、接入代码需要哪些属性。1,653 条记录按数组平铺，品牌徽标也在其中，用 `brand` 字段区分。

```mermaid
flowchart TD
    accTitle: 清单记录如何变成运行时钩子
    R[(清单记录)]:::store --> C[组件名与路径]:::core
    R --> S[状态表]:::core
    R --> A[aria 交互钩子]:::core
    R --> W[循环标记]:::core
    R --> B[品牌与颜色标记]:::warn
```

图里把同一条记录拆成五类消费者信息：`id` 和 `component` 决定导入路径与导出名；`states` 决定可写的 `data-state` 值；`aria` 决定 `aria-expanded` 或 `aria-pressed` 这类语义钩子；`working` 标示是否响应 `data-working`；`brand` 和 `color` 则把商标与品牌色边界单独标出。清单只描述“有哪些能力”，不保存当前处于哪个状态。

```json
{
  "id": "tool",
  "title": "Tool call",
  "component": "IconTool",
  "group": "Everyday",
  "move": "Turn",
  "states": ["waiting", "working", "done", "failed"],
  "aria": [],
  "working": true,
  "brand": false,
  "color": false
}
```

```mermaid
flowchart TD
  accTitle: states 的复用路径与校验缺口
  N0["icons.json 的 tool 记录"]
  N1["states 列表"]
  N2["find --state 过滤"]
  N3["文档状态表"]
  N4["working: true"]
  N5["检索结果"]
  N6["SVG 选择器"]
  N7["交叉校验缺失"]
  N0 -->|"包含"| N1
  N1 -->|"作为过滤条件"| N2
  N1 -->|"作为状态来源"| N3
  N0 -->|"包含字段"| N4
  N4 -->|"额外显示 data-working"| N5
  N0 -->|"共享 id"| N6
  N1 -->|"缺少校验"| N7
  N6 -->|"缺少校验"| N7
```

上面是 `icons.json` 中 `tool` 的真实记录；JSON 不支持注释，这里用文字说明字段。`states` 列表同时是 `find --state` 的过滤条件和文档状态表的来源；`working: true` 让检索结果额外显示 `data-working`。清单与 SVG 共享 `id`，但可见脚本里没有把 `states` 与 SVG 选择器做交叉校验——这是一个需要上游生成器或额外测试兜底的漂移点，材料未说明上游是否已经检查。

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计 | 视觉资产与语义索引分离；索引可被无浏览器环境检索，也能驱动接入提示。 |
| 不变量与防错 | `id` 必须同时对齐文件名、组件名与 CSS 根类；`states` 必须与 SVG 中的 `[data-state=...]` 一致。当前仓库的 CI 没有显式验证后者，防的是“可搜索但不可用”的漂移。 |
| 迁移实践 | 适用条件是图标数量大到需要检索，或接入者包含 Agent。代价是维护第二份真相，必须加一致性测试；更简单的替代是从 SVG 选择器自动派生清单。最小契约是稳定 `id` 与状态词汇；边界测试：在清单里删掉 `failed` 但保留 SVG 规则（或反向操作），期望一致性检查失败，而不是运行时静默无效。 |

#### 子系统一的设计与实践

| 设计与实践 | 结论 |
| --- | --- |
| 分工 | SVG 负责绘制与动效，清单负责语义、分组与接入提示；二者只共享 `id` 和状态名。 |
| 共同保证 | 每个图标可独立复制、独立加载、独立检索；减少动态下仍保留状态图形。代价是两份数据可能漂移。 |
| 可迁移实践 | 适用于需要语义检索与多贡献者的图标库；代价是维护双份真相，图标少时可省掉清单、直接从 SVG 派生；最小契约是稳定 `id` 与状态词汇一致。边界测试：给同一图标增加一个新状态名，断言清单、CSS 与文档同时出现，缺失任一即失败。 |

### 子系统二：跨框架组件包装

组件包装层尽量薄：它把 React、Vue、Svelte 的 props 统一成同一份 DOM 契约，不接管业务状态。框架差异被限制在“如何创建 SVG、把样式放到哪里、如何转发属性”这三件事上。

#### 组件三：框架组件与共享渲染

这个组件解决的是“同一份 SVG 如何进入三种框架”。React 走完全生成路线，每个图标一个模块，直接输出 `<style>` 与 JSX 形状；Vue 和 Svelte 走共享运行时路线，分别通过 `icon` 工厂与 `Icon.svelte` 接收 `css`、`shapes` 字符串。

```mermaid
classDiagram
    accTitle: 三框架包装共享的 DOM 契约
    class IconProps {
        <<interface>>
        +size
        +still
    }
    class Icon {
        <<type>>
    }
    class ReactIconModule {
        <<generated>>
        +css
        +stillCss
        +IconCopyCheck
    }
    class VueIconFactory {
        <<factory>>
        +icon()
    }
    class SvelteIcon {
        +id
        +css
        +shapes
        +size
        +still
    }
    class MarkupInside {
        <<module>>
        +inside()
    }
    Icon ..> IconProps
    ReactIconModule ..> Icon
    VueIconFactory ..> Icon
    SvelteIcon ..> Icon
    VueIconFactory ..> MarkupInside
    SvelteIcon ..> MarkupInside
```

这张类图映射的是真实符号，而不是虚构继承：`IconProps` 对应 `package/types/{react,vue,svelte}.d.ts` 的公共 props 接口，三份 `Icon` 类型别名分别把它包装成框架组件类型；`ReactIconModule` 对应 `package/react/*.js` 的生成模块，以 `copy-check` 为例列出 `css`、`stillCss` 与 `IconCopyCheck`；`VueIconFactory` 对应 `package/lib/vue.js` 的 `icon`；`SvelteIcon` 对应 `package/lib/Icon.svelte`；`MarkupInside` 对应 `package/lib/markup.js` 的 `inside`。连线表示类型契约与实现依赖，而不是运行期继承：只有 Vue 与 Svelte 在运行期依赖 `inside`，React 生成模块内联同样的拼接逻辑但走样式提升。

```js
// package/lib/markup.js（原文；注释为讲解补充）
const stillCss = ".pxi[data-pxi-still] *{animation:none!important;transition:none!important}";

// 把 CSS 与形状放进同一个 <style>，still 时追加关闭动效的规则
export const inside = (css, shapes, still) =>
  "<style>" + css + (still ? stillCss : "") + "</style>" + shapes;
```

```js
// package/lib/vue.js（节选；注释为讲解补充）
import { h } from "vue";
import { inside } from "./markup.js";

export function icon(name, id, css, shapes) {
  const Icon = (props, { attrs }) => {
    const { class: className, ...rest } = attrs;
    // 只有显式命名时才暴露 img 语义，否则默认对读屏隐藏
    const named = rest["aria-label"] != null || rest["aria-labelledby"] != null;
    return h("svg", {
      viewBox: "0 0 24 24",
      width: props.size,
      height: props.size,
      fill: "none",
      stroke: "currentColor",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": named ? undefined : "true",
      role: named ? "img" : undefined,
      ...rest,
      "data-pxi-still": props.still ? "" : undefined,
      class: ["pxi", "pxi-" + id, className],
      innerHTML: inside(css, shapes, props.still),
    });
  };
  Icon.displayName = name;
  Icon.inheritAttrs = false;
  Icon.props = { size: { type: [Number, String], default: 24 }, still: { type: Boolean, default: false } };
  return Icon;
}
```

```mermaid
flowchart TD
  accTitle: Vue 版本如何保持 DOM 同构
  N0["inside"]
  N1["still"]
  N2["Vue 版本"]
  N3["class 合并"]
  N4["attrs 透传"]
  N5["aria 属性决策"]
  N6["inheritAttrs: false"]
  N7["SVG 输出"]
  N2 -->|"采用 inside"| N0
  N2 -->|"采用 still"| N1
  N2 -->|"合并 class"| N3
  N2 -->|"透传剩余 attrs"| N4
  N2 -->|"按 aria 条件决策"| N5
  N2 -->|"关闭 attrs 继承"| N6
  N0 -->|"保证 style 在 SVG 内"| N7
  N1 -->|"追加 stillCss"| N7
  N3 -->|"生成 pxi 类名"| N7
  N4 -->|"写入 SVG"| N7
  N5 -->|"决定 aria 与 role"| N7
  N6 -->|"防止重复落根"| N4
```

`inside` 保证了 Vue 与 Svelte 的 DOM 输出同构：`<style>` 始终在 SVG 内部，`still` 只在后面追加 `stillCss`。Vue 版本另外处理了三件事：把 `class` 合并为 `pxi pxi-{id}`、把剩余 attrs 透传到 SVG、根据是否传入 `aria-label` 或 `aria-labelledby` 决定 `aria-hidden` 与 `role="img"`；`inheritAttrs: false` 防止 Vue 再把 attrs 重复落到组件根节点。

排查样式丢失时先看样式标签去了哪里：::warning[React 与 Vue、Svelte 的样式落点不同]。

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计 | 用同一份 DOM 契约约束三种框架：根类、尺寸、线宽、ARIA 规则、`still` 状态属性一致。 |
| 不变量与防错 | `still` 必须同时设置 `data-pxi-still` 并追加关闭动效规则；未命名图标默认 `aria-hidden`；Vue/Svelte 的 `innerHTML` 或 `{@html}` 只接收静态生成字符串，不能接收用户输入。 |
| 迁移实践 | 适用条件是同一资产要发多个框架。代价是要维护两条实现路径，且 Vue/Svelte 的样式随实例进入 DOM；更简单的替代是只支持一个框架，或让所有框架都使用生成代码。最小契约是相同的根属性与 ARIA 策略。边界测试：分别渲染 Vue 与 Svelte 的 `IconTool`，传入 `size=20`、`still` 和 `aria-label`，断言根类、`data-pxi-still`、`role` 与 `aria-hidden` 完全一致。 |

#### 子系统二的设计与实践

| 设计与实践 | 结论 |
| --- | --- |
| 分工 | 共享 helper 负责 Vue/Svelte 的字符串拼接；生成的 React 模块负责自己的样式提升；类型声明负责公共 props。 |
| 共同保证 | 跨框架输出同一个 `pxi pxi-{id}` 根节点和同一套可访问性规则；业务状态从不进入包装层。 |
| 可迁移实践 | 适用于同一资产跨 React、Vue、Svelte 分发；代价是两条实现路径与一致性测试，小团队可只支持单框架并直接生成；最小契约是相同根类、ARIA 规则与 `still` 属性。边界测试：同 props 分别渲染 Vue 与 Svelte，断言 DOM 契约一致；当前 CI 只覆盖 React。 |

### 子系统三：接入、校验与发布

工具链面向两类用户：人和 Agent。前者需要校验、预览与体积提醒，后者需要无网络的语义检索、单文件转换和可复现的接入步骤。发布链则把“能通过静态规则”与“能渲染出 SVG”作为最低门槛。

#### 组件四：语义检索与组件生成

```mermaid
flowchart TD
  accTitle: Agent skill 查找、安装与绘制
  N0["Agent skill"]
  N1["find.mjs"]
  N2["候选图标"]
  N3["安装"]
  N4["单个 SVG"]
  N5["component.mjs"]
  N6["同契约 TSX"]
  N0 -->|"提交自然语言查询"| N1
  N1 -->|"本地映射不联网"| N2
  N2 -->|"返回候选图标"| N0
  N0 -->|"找到则安装"| N3
  N0 -->|"找不到才画"| N4
  N4 -->|"输入单个 SVG"| N5
  N5 -->|"转成同契约 TSX"| N6
```

`find.mjs` 把自然语言查询映射为候选图标，不调用网络；`component.mjs` 把单个 SVG 转成与包内组件同契约的 TSX。两者合起来支撑 Agent skill 的“先找、再装、找不到才画”的流程。

```mermaid
flowchart TD
    accTitle: 检索与组件生成的入口分流
    A([查询或单个 SVG]):::entry --> B{走哪条入口}:::core
    B -->|语义查询| C[[find 检索]]:::core
    B -->|单个 SVG| D[[组件转换]]:::core
    C --> E[/候选图标/]:::ok
    D --> F{白名单校验}:::core
    F -->|通过| G[/TSX 组件/]:::ok
    F -->|拒绝| X[抛出错误]:::danger
```

图里两条入口的输出不同：检索只打印候选与钩子，不改文件；转换只接受一个 SVG，校验失败就抛错，不产出一份“差不多能用”的 TSX。检索内部先做短语扩展与词干化，再按字段权重打分；转换内部先锁根标签和 CSS 注释，再把形状、属性与 style 映射成 JSX。

```js
// skills/pixilui-icons/scripts/find.mjs（节选；注释为讲解补充）
const fields = [
  { weight: 8, words: name },                                      // id 与 title 优先级最高
  { weight: 4, words: new Set(tokenize(icon.states.join(" "))) },  // 状态名次之
  { weight: 2, words: new Set(tokenize(`${icon.group} ${icon.move}`)) }, // 分组与动作描述
];
// 查询词命中越高分字段得分越高；同义词表与精确 id 另有加分
let score = [...asked].reduce(
  (sum, w) => sum + Math.max(0, ...fields.map((f) => (f.words.has(w) ? f.weight : 0))),
  0
);
```

```js
// skills/pixilui-icons/scripts/component.mjs（节选；注释为讲解补充）
const ALLOWED_TAGS = new Set(["g", "path", "circle", "ellipse"]);
const ALLOWED_ATTRS = new Set(["class", "d", "pathLength", "style", "cx", "cy", "r", "rx", "ry"]);

if (!ALLOWED_TAGS.has(tag)) {
  throw new Error(`${id}: <${tag}> is new; teach scripts/lib/icons.ts about it`);
}
if (/[{}<>&]/.test(value)) {
  throw new Error(`${id}: ${name} has a character JSX would change`);
}
```

把工具链的四个入口放在一起看，输入输出与失败行为如下。

| 入口 | 触发方式 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| `find.mjs` | `node skills/pixilui-icons/scripts/find.mjs "copy" --state copied` | 自然语言查询、状态、分组、`--working` | 标准输出候选与可用钩子；不写文件 | 无匹配时提示换词或绘制 |
| `component.mjs` | `node skills/pixilui-icons/scripts/component.mjs icons/x.svg > x.tsx` | 单个 SVG 文件 | 与包内同契约的 TSX | 根标签、CSS 注释、标签或属性不合规时抛错 |
| `preview.mjs` | `node skills/pixilui-icons/scripts/preview.mjs icons/x.svg` | 单个 SVG | 多尺寸、亮暗、十帧与状态静图的 HTML；装了 Playwright 则额外截图 | 找不到图标或浏览器不可用时提示手动打开 |
| `check.mjs` | `node skills/pixilui-icons/scripts/check.mjs svg/*.svg` | 一组 SVG | 逐项 `fix` 与 `look`；硬错误时退出码 1 | 存在 `fix` 时判定失败 |

```mermaid
flowchart TD
  accTitle: 两个白名单的标签范围差异
  N0["component.mjs 白名单"]
  N1["check.mjs 白名单"]
  N2["circle"]
  N3["ellipse"]
  N4["path"]
  N5["g"]
  N6["仓库图标与示例"]
  N0 -->|"比 check.mjs 略宽"| N1
  N0 -->|"额外允许"| N2
  N0 -->|"额外允许"| N3
  N0 -->|"允许 path"| N4
  N0 -->|"允许 g"| N5
  N6 -->|"实际只用"| N4
  N6 -->|"实际只用"| N5
```

检索的字段权重与转换的白名单共同体现一个选择：让 Agent 在本地得到可解释的候选，再把“能不能生成组件”交给确定性规则。`component.mjs` 的标签白名单比仓库的 `check.mjs` 略宽（额外允许 `circle`、`ellipse`），但仓库图标与示例实际都只用 `path` 和 `g`；这属于工具边界上的小差异，材料没有说明更宽白名单的使用场景。

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计 | 语义检索与源码转换分离：检索给候选与理由，转换给严格的结构校验。 |
| 不变量与防错 | 转换前锁根标签与 CSS 注释；拒绝未知标签、未知属性与可能被 JSX 改写的字符；检索离线运行，不依赖站点。失败时返回错误或“无匹配”，不产生半成品文件。 |
| 迁移实践 | 适用于给 Agent 或贡献者提供“找图标 + 加图标”入口。代价是要维护词表和白名单；更简单的替代是让用户直接浏览静态列表。最小契约是稳定 id、可解释排序、转换失败即拒绝。边界测试：给 `component.mjs` 传入含 `<rect>`、反引号或 `${` 的 SVG，期望非零退出且标准输出为空。 |

#### 组件五：静态校验与发布链

```mermaid
flowchart TD
  accTitle: 发布工作流如何依次把关
  N0["全部 svg 文件"]
  N1["check.mjs"]
  N2["阻断条件"]
  N3["package/"]
  N4["tarball"]
  N5["React 组件"]
  N6["SSR 渲染"]
  N0 -->|"纯 Node 解析 SVG 与 CSS"| N1
  N1 -->|"规则转为阻断"| N2
  N2 -->|"通过后打包"| N3
  N3 -->|"打成 tarball"| N4
  N4 -->|"逐个导入"| N5
  N5 -->|"做 SSR 渲染"| N6
```

这个组件负责把规则变成阻断条件。`check.mjs` 用纯 Node 解析 SVG 与 CSS，不启动浏览器；发布工作流先对全部 `svg/*.svg` 跑校验，再把 `package/` 打成 tarball，最后逐个导入 React 组件并做 SSR 渲染。

```mermaid
flowchart TD
    accTitle: 从资产校验到可发布包
    A([svg 资产]):::entry --> B[[静态规则校验]]:::core
    B -->|fix 错误| X[阻断提交]:::danger
    B -->|通过| C[(npm 包)]:::store
    C --> D[[React 冒烟]]:::core
    D -->|缺图标| X
    D -->|全部产图| E([发布候选]):::ok
```

`check.mjs` 对每个文件输出两类结论：`fix:` 是硬错误，进程以 1 退出；`look:` 是建议，不阻断。它检查根标签是否逐字匹配、文件名的 id 格式、CSS 是否只在减少动态媒体查询内动、是否含有颜色字面量、关键帧是否按 id 命名、是否只动画 `transform`、`opacity`、`stroke-dashoffset` 等。发布链再检查“包能打包、React 能渲染每个图标”。

```js
// skills/pixilui-icons/scripts/check.mjs（节选；注释为讲解补充）
const moving = (head) => /^@media\s*\(prefers-reduced-motion:\s*no-preference\)$/.test(head);
const motion = blocks.filter(([head]) => moving(head)).map(([, rule]) => rule).join("");
if (!motion) wrong.push("no @media (prefers-reduced-motion:no-preference) block: nothing moves");

for (const [head, rule] of blocks) {
  if (moving(head)) continue;
  if (head.startsWith("@")) wrong.push(`${head.slice(0, 40)} belongs inside the reduced-motion block`);
  else if (/(?:^|;)\s*(?:animation|transition)\s*:/.test(rule)) wrong.push(`"${head}" moves outside the reduced-motion block`);
  // 只有状态变量切换和包含本图标根类的规则可以留在媒体查询外
  const switches = /^\[data-state=[a-z]+\]$/.test(head) && rule.split(";").every((d) => !d.trim() || d.trim().startsWith("--pxi-"));
  if (!head.startsWith("@") && !switches && !head.split(/,(?![^(]*\))/).every((s) => s.includes(own))) {
    wrong.push(`"${head}" does not name ${own}, so it reaches other icons`);
  }
}
```

```mermaid
flowchart TD
  accTitle: 静态校验与人工预览如何分工
  N0["静态校验器"]
  N1["look"]
  N2["preview.mjs"]
  N3["十帧动效"]
  N4["人看"]
  N0 -->|"只判断结构问题"| N1
  N1 -->|"不做审美决策"| N4
  N2 -->|"拆成十帧"| N3
  N3 -->|"并排展示供人看"| N4
```

这里值得单独记住的是“两类闸门”：静态校验器只判断可证明的结构问题，`look` 不会替人做审美决策；`preview.mjs` 则把动效拆成十帧、并排展示 16、20、24、64 px 以及状态静图，最终仍需人看。当前 CI 只跑了 `check.mjs`、打包和 React 19 SSR 冒烟，没有执行 Vue、Svelte 编译，也没有浏览器视觉回归或性能基准。

这条流水线的分工是：::principle[能静态证明的规则交给校验器，审美判断留给预览]。

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计 | 结构规则硬阻断，视觉质量软提示；发布前再验证包可打包、React 可渲染。 |
| 不变量与防错 | 每个 `svg/*.svg` 必须通过静态规则；包内每个 `icons.json` 记录都必须能导入并渲染出 `<svg>`。看不到的 Vue/Svelte 与浏览器行为是当前闸门的缺口。 |
| 迁移实践 | 适用于资产规模大、由 Agent 或社区贡献的仓库。代价是静态检查无法判断好看与否；更简单的替代是小规模仓库只做人工评审。最小契约是“阻断规则 + 冒烟渲染 + 人工预览”三层。边界测试：把一条 `animation` 规则移出媒体查询，或删除某个组件的导出，期望 CI 在发布前失败。 |

#### 子系统三的设计与实践

| 设计与实践 | 结论 |
| --- | --- |
| 分工 | 检索负责发现，转换负责单文件落地，校验负责结构门槛，发布链负责打包与 React 冒烟。 |
| 共同保证 | 进入界面的图标有稳定 id、有限状态和可复现的接入方式；错误在源文件或构建阶段暴露，而不是等用户看到坏动画。 |
| 可迁移实践 | 适用于大规模、由 Agent 或社区贡献的资产库；代价是维护规则与白名单，小项目可只保留 `check` 与人工评审；最小契约是阻断规则、冒烟渲染、人工预览三层。边界测试：移出媒体查询或删除组件导出，断言 CI 失败；另建议补清单状态交叉校验与 Vue/Svelte 渲染测试。 |

## 核心运行链路

```mermaid
stateDiagram-v2
  accTitle: Agent 工具面板图标的状态如何变化
  state "Agent 工具面板" as N0
  state "IconTool" as N1
  state "等待" as N2
  state "处理中" as N3
  state "完成" as N4
  state "IconCopyCheck" as N5
  state "copied" as N6
  N0 --> N1 : 展示
  N0 --> N5 : 旁边展示
  N1 --> N2 : 先展示
  N2 --> N3 : 进入
  N3 --> N4 : 最终完成
  N5 --> N6 : 复制后进入
```

沿用开头的 Agent 工具面板：应用导入 `IconTool`，先展示等待，再进入处理中，最终完成；旁边的 `IconCopyCheck` 在复制后进入 `copied`。下面追踪从组件渲染到状态可见的完整时序。

```mermaid
sequenceDiagram
    accTitle: 工具图标从导入到完成状态的时序
    participant APP as 应用
    participant ICON as 图标组件
    participant HOST as 宿主元素
    participant CSS as 样式引擎
    participant DOM as 图标 DOM
    APP->>ICON: 导入并渲染图标
    ICON-->>APP: 返回 svg 节点
    APP->>DOM: 提交 svg 与样式节点
    APP->>HOST: 设置 data-state=waiting
    HOST-->>CSS: 匹配后代选择器
    CSS-->>DOM: 显示等待轮廓
    APP->>HOST: 设置 data-state=working
    CSS-->>DOM: 循环处理中动效
    APP->>HOST: 设置 data-state=done
    CSS-->>DOM: 隐藏循环层并显示勾选
    Note over CSS,DOM: CSS 动画没有 JS 完成事件，下一步状态仍由应用写入
```

这条链路没有跨进程请求，也没有异步返回值。应用调用图标组件拿到一个 SVG 节点，框架把节点与样式提交到 DOM；真正改变视觉的是应用随后写入宿主元素的 `data-state`。等待、处理中、完成三个状态各自对应一组 CSS 规则，样式引擎重新匹配选择器后改变图层显隐，动效由浏览器推进。

状态提交点是 `HOST` 上的属性写入，而不是 CSS 动画的结束。图标不回调应用，也不保存“上一步是什么”；如果应用需要在动画结束后自动切到下一个状态，必须由应用自己的状态机或定时器写入属性。这个边界让图标可以完全无状态，但也意味着它不能替代业务流程编排。

```mermaid
sequenceDiagram
    accTitle: 嵌套状态与减少动态的恢复时序
    participant APP as 应用
    participant OUT as 外层宿主
    participant IN as 内层宿主
    participant CSS as 样式引擎
    participant DOM as 图标 DOM
    APP->>OUT: 设置 data-state=done
    APP->>IN: 设置 data-state=failed
    IN-->>CSS: 最近祖先覆盖变量
    alt 允许动画
        CSS-->>DOM: 播放失败动效
    else 减少动态
        CSS-->>DOM: 直接显示失败形状
    end
    APP->>IN: 移除 data-state
    IN-->>CSS: 变量回落到外层 done
    CSS-->>DOM: 显示完成勾选
```

失败恢复的核心是自定义属性的继承。一个已完成的 Agent 运行里，某个工具步骤失败时，最近的内层宿主设置 `data-state=failed` 会覆盖外层 `done` 传下来的变量；移除内层属性后，变量回落到外层的 `done`，图标重新显示完成形状。`reduce` 分支则说明降级不是隐藏状态，而是跳过关键帧、直接呈现失败形状。

嵌套时请记住：::warning[最近祖先的状态会覆盖外层]，因此外层 `done` 里出现内层 `failed` 是预期行为。

```mermaid
flowchart TD
  accTitle: 严格串行步骤该如何改造
  N0["业务需要严格串行"]
  N1["单一应用层状态机"]
  N2["宿主属性"]
  N0 -->|"状态提升到"| N1
  N1 -->|"逐级投影到"| N2
```

没有证据表明图标会自行合并或排队多个状态：多个祖先同时写状态时，最近祖先的变量生效；同一宿主上的属性更新立即改变匹配。若业务需要严格的串行步骤，应把状态提升到单一应用层状态机，再逐级投影到宿主属性。

## 关键机制与设计取舍

### 机制：属性即状态，CSS 变量合成四态

读图目标：看清 `tool` 图标的四态如何由宿主属性切换，以及状态切换并不要求经过某个内部事件队列。

```mermaid
stateDiagram-v2
    accTitle: 工具图标的典型四态切换
    state "常态" as Idle
    state "等待" as Waiting
    state "处理中" as Working
    state "完成" as Done
    state "失败" as Failed
    [*] --> Idle
    Idle --> Waiting: waiting
    Waiting --> Working: working
    Working --> Done: done
    Working --> Failed: failed
    Done --> Working: 重试
    Failed --> Working: 重试
    Done --> Idle: 清除状态
    Failed --> Idle: 清除状态
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 常态 | 无状态属性 | 基础图形；悬停或聚焦播放一次；循环钩子未开启时静止 | 写入任一状态或移除循环属性 |
| 等待 | `data-state="waiting"` | 等待图层与虚线轮廓；动作幅度小 | 进入处理中、失败或完成，或清除状态 |
| 处理中 | `data-state="working"` 或 `data-working` | 循环动效；`data-pxi-paused` 可冻结；`aria-busy="true"` 也可触发循环 | 进入完成或失败，或移除循环属性 |
| 完成 | `data-state="done"` | 勾选绘制后保持；状态图形在减少动态下仍可见 | 重试到处理中，或清除状态 |
| 失败 | `data-state="failed"` | 叉号绘制后保持；可有短促错误动效 | 重试到处理中，或清除状态 |

图中画出的是典型运行路径；实际 CSS 允许宿主直接跳到任意状态，不要求逐级经过。状态不是由图标内部的事件队列推进，而是由五个自定义属性的组合决定。每个 `[data-state=...]` 规则都会把五个变量一次性写全，这样内层宿主才会完整覆盖外层，而不是只覆盖其中一个子集。

```css
/* 节选自 svg/tool.svg；为阅读换行，选择器与声明保持原样；注释为讲解补充 */
[data-state=waiting] { --pxi-re: 0; --pxi-wa: 1; --pxi-wo: 0; --pxi-do: 0; --pxi-fa: 0; }
[data-state=working] { --pxi-re: 0; --pxi-wa: 0; --pxi-wo: 1; --pxi-do: 0; --pxi-fa: 0; }
[data-state=done]    { --pxi-re: 0; --pxi-wa: 0; --pxi-wo: 0; --pxi-do: 1; --pxi-fa: 0; }
[data-state=failed]  { --pxi-re: 0; --pxi-wa: 0; --pxi-wo: 0; --pxi-do: 0; --pxi-fa: 1; }

/* 先默认隐藏所有状态图层，再用更强的根类规则按变量打开 */
.pxi-tool .do, .pxi-tool .dofa, .pxi-tool .fa,
.pxi-tool .wa, .pxi-tool .wo { opacity: 0; }
svg.pxi-tool .do   { opacity: var(--pxi-do, 0); }
svg.pxi-tool .dofa { opacity: calc(var(--pxi-do, 0) + var(--pxi-fa, 0)); }
svg.pxi-tool .fa   { opacity: var(--pxi-fa, 0); }
svg.pxi-tool .wa   { opacity: var(--pxi-wa, 0); }
svg.pxi-tool .wo   { opacity: var(--pxi-wo, 0); }
```

```mermaid
flowchart TD
  accTitle: 状态图层为何要先隐藏再打开
  N0["状态图层"]
  N1["先隐藏"]
  N2["svg.pxi-tool"]
  N3["更强规则"]
  N4["静止图"]
  N5["全部叠加"]
  N0 -->|"先隐藏"| N1
  N1 -->|"交给 svg.pxi-tool"| N2
  N2 -->|"采用更强规则"| N3
  N3 -->|"打开后正常显示"| N4
  N0 -->|"未隐藏时"| N5
  N5 -->|"同时叠入静止图"| N4
```

这些变量名对应“重置、等待、处理中、完成、失败”五个语义；它们只存在于 CSS 中，不需要 TypeScript 枚举或运行时对象。先隐藏、再用 `svg.pxi-tool` 的更强规则打开，是一条容易被忽略的防错：否则所有状态图层会同时叠在静止图里。

==状态由宿主属性直接提交，图标不保存历史，也不发出完成事件==。这换来了极小的运行时和可预测的终态，代价是业务若要按顺序播放，必须由应用层负责下一步。设计迁移时，若你的场景需要取消、重试或串行队列，应该让应用状态机拥有这些逻辑，只把最终状态投影成 DOM 属性。

### 机制：减少动态只关闭过渡，不关闭状态

读图目标：区分系统级 `prefers-reduced-motion` 与组件级 `still`，以及它们对状态形状的不同影响。

```mermaid
flowchart TD
    accTitle: 两种仍图方式如何关闭动效
    A([渲染图标]):::entry --> B{系统减少动态}:::core
    B -->|是| E[跳过所有动效]:::warn
    B -->|否| C[动效规则生效]:::ok
    C --> D{still 属性}:::core
    D -->|是| E
    D -->|否| F[悬停与循环播放]:::ok
    E --> G[状态形状仍生效]:::ok
```

系统开启减少动态时，整个 `@media (prefers-reduced-motion: no-preference)` 块都不进入匹配，关键帧与过渡被跳过；状态变量规则位于媒体查询外，因此图形仍会切换。组件传入 `still` 时，根节点多了 `data-pxi-still`，`stillCss` 用 `!important` 禁用所有动画与过渡，但同样保留状态形状。`still/*.svg` 文件则是第三种东西：它是没有 CSS、没有状态钩子的纯静态图。

```js
// package/lib/markup.js（再次节选，聚焦 still）
const stillCss = ".pxi[data-pxi-still] *{animation:none!important;transition:none!important}";
export const inside = (css, shapes, still) =>
  "<style>" + css + (still ? stillCss : "") + "</style>" + shapes;
```

```mermaid
flowchart TD
  accTitle: stillCss 如何让内部元素静止
  N0["stillCss"]
  N1["内部所有元素"]
  N2["动画与过渡"]
  N3["静止态"]
  N0 -->|"选择并应用"| N1
  N1 -->|"设为 none 并覆盖"| N2
  N1 -->|"压成静止态"| N3
```

`stillCss` 选择 `.pxi[data-pxi-still] *`，用 `animation: none` 和 `transition: none` 把内部所有元素压成静止态。因为它带有 `!important`，即使图标自身有关键帧或状态过渡，也会被这条规则覆盖；代价是它只能在组件层显式传入，无法由外部 CSS 自动感知“这张图应该静下来”。

验收标准是：::success[关闭动效后四态仍可由图形区分]，而不只是“看起来不动了”。

```mermaid
flowchart TD
  accTitle: 如何验证状态仍可读
  N0["reduce 验证"]
  N1["waiting 到 failed"]
  N2["四个静止轮廓"]
  N3["copy-check"]
  N4["勾选图形"]
  N5["still 静态文件"]
  N6["无状态切换"]
  N0 -->|"依次写入四个状态"| N1
  N1 -->|"得到不同轮廓"| N2
  N0 -->|"加 still 并设 copied"| N3
  N3 -->|"显示勾选"| N4
  N0 -->|"使用静态文件"| N5
  N5 -->|"没有状态规则"| N6
```

这个机制最重要的验证不是“看起来不动了”，而是“状态仍然读得出来”。在 `reduce` 下依次写入 `waiting`、`working`、`done`、`failed`，应得到四个不同的静止轮廓；把 `still` 加在 `copy-check` 上并设置 `data-state=copied`，应看到勾选而不是复制图形。若使用 `still/*.svg` 文件，则不应期待状态切换，因为它根本没有状态规则。

### 机制：单图标子路径与零运行时封装

读图目标：看清一次 `import` 如何只拉起一个图标模块，以及三种框架把样式放在不同位置。

```mermaid
flowchart TD
    accTitle: 单图标子路径与框架样式落点
    A([应用导入]):::entry --> B{解析子路径}:::core
    B -->|未命中| X[构建报错]:::danger
    B -->|命中| C[加载单图标模块]:::core
    C --> D{框架类型}:::core
    D -->|React| E[样式提升去重]:::store
    D -->|其他框架| F[实例内样式]:::warn
    E --> G([渲染到界面]):::ok
    F --> G
```

`package.json` 的 `exports` 只开放 `./react/*`、`./vue/*`、`./svelte/*`、`./svg/*`、`./still/*` 等模式匹配，没有 `./react` 聚合入口；再配合 `"sideEffects": false`，打包器可以只保留真正被导入的图标模块。React 模块把 CSS 放进带 `href` 与 `precedence` 的 `<style>`，由 React 做提升与同 `href` 去重；Vue 与 Svelte 在每次渲染时把 `<style>` 放进 SVG 内部，当前实现没有跨实例去重。

下面是 `package/package.json` 的 `exports` 节选，省略了 `./types/*` 与 `./package.json` 自身导出。

```json
{
  "type": "module",
  "sideEffects": false,
  "exports": {
    "./react/*": { "types": "./react/*.d.ts", "default": "./react/*.js" },
    "./vue/*": { "types": "./vue/*.d.ts", "default": "./vue/*.js" },
    "./svelte/*": { "types": "./svelte/*.svelte.d.ts", "svelte": "./svelte/*.svelte", "default": "./svelte/*.svelte" },
    "./svg/*": "./svg/*",
    "./still/*": "./still/*",
    "./icons.json": "./icons.json"
  }
}
```

```jsx
// package/react/copy-check.js（节选；注释为讲解补充）
const IconCopyCheck = forwardRef(function IconCopyCheck({ size = 24, still = false, className, ...props }, ref) {
  const named = props["aria-label"] != null || props["aria-labelledby"] != null;
  return (
    <>
      <style href="pxi-copy-check" precedence="pixilui-icons">{css}</style>
      {still && <style href="pxi-still" precedence="pixilui-icons">{stillCss}</style>}
      <svg
        ref={ref}
        className={className ? `pxi pxi-copy-check ${className}` : "pxi pxi-copy-check"}
        aria-hidden={named ? undefined : true}
        role={named ? "img" : undefined}
        /* 其余 SVG 属性与形状由生成器写入 */
      />
    </>
  );
});
```

```mermaid
flowchart TD
  accTitle: 图标样式如何只加载一次
  N0["href 与 precedence"]
  N1["React"]
  N2["样式只加载一次"]
  N3["Vue/Svelte"]
  N4["每实例 style"]
  N5["运行时单例"]
  N0 -->|"提供标识与排序组"| N1
  N1 -->|"按 href 去重并提升"| N2
  N3 -->|"每个 SVG 内嵌一份"| N4
  N3 -->|"无需"| N5
```

`href` 为每个图标提供唯一标识，`precedence` 把所有图标样式放进同一排序组；React 文档说明它会按 `href` 去重并提升样式，也可能在组件卸载后保留节点。这个机制把“样式只加载一次”交给框架，而不是自建全局样式注册表。Vue/Svelte 没有这层提升，因此每个实例的 SVG 里都有一份 `<style>`，换来的是无需运行时单例。

==只有被 import 的图标模块会进入构建图，没有全局图标桶文件==。这避免了“只用一个图标却打包全部 1,653 个”的问题；代价是导入路径必须精确到 `@pixilui/icons/react/tool`，拼错的模块会在构建期直接失败。

需要留意版本边界：React 代码使用 React 19 文档中的 `href` 与 `precedence` 语义，而 `package.json` 的 `peerDependencies` 写的是 `react >=18`，CI 只安装 React 19 做 SSR 冒烟；React 18 下样式提升的行为材料未说明。

### 机制：静态规则与人工预览的双闸门

读图目标：看清“绘制、校验、预览、再接入”的闭环，以及为什么静态检查器不负责判断画得好不好。

```mermaid
flowchart TD
    accTitle: 从检索到预览的资产闭环
    A([找图标]):::entry --> B{图库有匹配}:::core
    B -->|有| C[安装或生成组件]:::core
    B -->|无| D[按规范绘制 SVG]:::warn
    D --> E[[静态校验]]:::core
    E -->|fix| D
    E -->|通过| F[[十帧预览]]:::core
    F --> G{肉眼确认}:::core
    G -->|否| D
    G -->|是| C
    C --> H([写入界面状态]):::ok
```

skill 要求先用不同关键词搜两次，仍未匹配才允许绘制新图标；绘制后先过 `check.mjs`，再用 `preview.mjs` 生成十帧、多个尺寸、亮暗主题以及全部状态静图。`check.mjs` 能证明根标签、作用域、媒体查询、关键帧和几何边界是否合规，但“像不像、读不读得出、动效是否自然”仍然要人看。`preview.mjs` 用 Web Animations API 暂停到归一化时间点，截图只是可选能力。

```js
// skills/pixilui-icons/scripts/preview.mjs（节选；注释为讲解补充）
const frames = Array.from({ length: 10 }, (_, n) =>
  `<div class="frame" data-pxi-play data-at="${n / 9}">${mine}</div>`
).join("");

// 在浏览器里把每个动画实例暂停并定位到 0 到 1 之间的时间点
for (const f of document.querySelectorAll("[data-at]")) {
  const moves = f.getAnimations({ subtree: true });
  const end = Math.max(...moves.map((a) => a.effect.getComputedTiming().endTime).filter(Number.isFinite), 1);
  for (const a of moves) {
    a.pause();
    a.currentTime = Math.min(f.dataset.at * end, end - 0.01);
  }
}
```

预览脚本把每个动画的 `currentTime` 拉到总时长的一个比例，所以不依赖真实等待就能看到中间帧；这也是它能一次生成十帧静图的原因。它不会自动判断“这一帧是否难看”，也不会把结果写回仓库；人工看片仍是闭环的一部分。

```mermaid
flowchart TD
  accTitle: look 提醒与硬规则如何配合
  N0["svg/tool.svg"]
  N1["硬规则"]
  N2["look 提醒"]
  N3["1438 bytes gzipped"]
  N4["CI 阈值"]
  N5["可读性与体积评估"]
  N0 -->|"通过全部硬规则"| N1
  N0 -->|"得到体积提醒"| N2
  N2 -->|"提示超过 1000"| N3
  N2 -->|"严格预算时可升级"| N4
  N4 -->|"单独评估取舍"| N5
```

本地校验还提供一个有用的对比：`svg/tool.svg` 通过全部硬规则，但会得到 `look: 1438 bytes gzipped; aim for under 1,000`。这说明 `look` 是提醒而非错误，避免为了体积阈值把有必要的动画细节一刀切掉；如果你的项目有严格体积预算，可以把这类 `look` 升级为 CI 阈值，但要单独评估可读性与体积的取舍。

## 实践建议与设计启示

### 最小接入：让宿主承载状态

接入的最小闭环只有三步：安装包、按子路径导入、把状态写到图标外面的元素上。

```mermaid
flowchart TD
    accTitle: 最小接入路径
    A([安装包]):::entry --> B[导入单图标子路径]:::core
    B --> C[渲染 svg 组件]:::core
    C --> D{需要状态}:::core
    D -->|是| E[宿主写状态属性]:::core
    D -->|否| F[仅悬停或 still]:::core
    E --> G[CSS 选择器切换]:::ok
    F --> G
```

如果只需要悬停动效，最少的写法就是一个按钮包住图标；如果图标旁已有文字，图标默认 `aria-hidden`，按钮的可访问名称来自文字即可。只有图标单独出现时才需要命名：给按钮补 `aria-label`，或给图标本身传 `aria-label`（组件会把后者转成 `role="img"` 并取消 `aria-hidden`）。

```bash
npm install @pixilui/icons
```

```tsx
// app/tool-row.tsx（简化示意）
import { IconTool } from "@pixilui/icons/react/tool";

type ToolState = "waiting" | "working" | "done" | "failed";

export function ToolRow({ state }: { state: ToolState }) {
  return (
    <button type="button" data-state={state} aria-label="Run tool">
      <IconTool size={20} />
    </button>
  );
}
```

```mermaid
flowchart TD
  accTitle: 不同场景的状态宿主配置
  N0["状态宿主"]
  N1["button"]
  N2["IconTool"]
  N3["工具调用卡片"]
  N4["data-pxi"]
  N5["data-state"]
  N6["still"]
  N0 -->|"放在 button 上"| N1
  N1 -->|"由 IconTool 渲染"| N2
  N0 -->|"非按钮可点击卡片"| N3
  N3 -->|"需要 hover"| N4
  N3 -->|"不需要 hover"| N5
  N0 -->|"表格、列表或降动效时传入"| N6
```

这段代码把状态放在 `<button>` 上：按钮天然是 hover 宿主，也是 `aria-label` 的承载者；`IconTool` 只负责渲染。对非按钮的可点击区域，例如一个工具调用卡片，需要在卡片上加 `data-pxi` 才能获得悬停触发；如果卡片不需要 hover，只写 `data-state` 也能切换状态。对表格、长列表或需要显式降低动效的场景，传入 `still`，状态图形仍然保留。

### 部署与运行边界

```mermaid
flowchart TD
    accTitle: 构建、发布与运行边界
    subgraph CI["仓库 CI"]
        CHECK[[静态规则校验]]:::core
        PACK[[打包冒烟]]:::core
    end
    subgraph BUILD["构建时"]
        RESOLVE[[子路径解析]]:::core
        PKG[(npm 包)]:::store
    end
    subgraph BROWSER["浏览器"]
        APP[应用组件树]:::core
        ICON[图标 SVG]:::core
    end
    NPM[外部 npm 注册表]:::external
    CHECK -->|通过| PACK
    PACK -->|发布| NPM
    NPM -->|安装| PKG
    PKG -->|解析| RESOLVE
    RESOLVE -->|打包| APP
    APP -->|渲染| ICON
```

运行边界很清晰：浏览器只拿到组件代码、SVG 节点和样式节点，不需要 Node 服务或动画运行时；构建时负责把子路径解析成单个模块；CI 负责静态规则、打包与冒烟，npm 只承担分发。浏览器端没有网络请求，也没有由图标发起的存储写入。

交互库和浏览器扩展类项目若复用这个思路，需要区分“构建时解析”和“运行时执行”：样式提升、模块解析、tarball 冒烟都属于构建或发布边界，不能假定它们在运行时仍然存在。

当前工作流的可见范围只到 React 19 SSR 冒烟；Vue/Svelte 的编译兼容性与真实浏览器视觉表现，需要在采用方自己的流水线里补测。

### 选型：什么时候复用这一层

```mermaid
flowchart TD
    accTitle: 选择图标接入方式的决策路径
    A([需要图标]):::entry --> B{图库已有}:::core
    B -->|无| D([绘制本地使用]):::warn
    B -->|有| C{需要改源码}:::core
    C -->|是| E([shadcn 安装]):::core
    C -->|否| F{目标框架}:::core
    F -->|React| G([React 子路径]):::ok
    F -->|其他框架| H([对应框架子路径]):::ok
```

选择条件可以先收敛为三问：图库有没有语义合适的图标？你是否需要在项目里拥有并改写组件源码？目标框架是否已经在项目里？已有图标、想改源码时，`npx shadcn@latest add @pixilui-icons/<id>` 把组件复制进项目；只使用现成组件且框架是 React 时，走 npm 的 `react/<id>`；使用 Vue 或 Svelte 时走对应子路径。纯静态页面则直接粘贴 `svg/<id>.svg`，需要完全不动时使用 `still/<id>.svg`。

| 方案 | 适用条件 | 代价与边界 |
| --- | --- | --- |
| 粘贴 `svg/*.svg` | 纯 HTML、单次使用或设计稿 | `<style>` 必须留在 SVG 内，不能直接粘进 JSX 或 Vue 模板 |
| npm 框架子路径 | React、Vue、Svelte 应用，需要状态或统一更新 | 每个图标的 CSS 随模块进入包；必须使用精确子路径 |
| shadcn 安装 | 想拥有源码、改写样式或接入项目组件体系 | 源码由你维护，上游更新不会自动合并 |
| 自行绘制 | 图库无匹配，且能遵循绘制规范 | 要跑 `check.mjs` 与 `preview.mjs`，动画质量仍需人工评审 |

### 排障：从症状到检查点

```mermaid
flowchart TD
    accTitle: 图标异常的分诊路径
    A([图标异常]):::entry --> B{观察症状}:::core
    B -->|不触发| C[查宿主与选择器]:::warn
    B -->|状态错| D[查状态名与嵌套]:::warn
    B -->|样式丢| E[查粘贴方式]:::warn
    C --> F[补宿主标记]:::core
    D --> G[核对清单]:::core
    E --> H[改用组件或文件]:::ok
```

排障时先按可观察症状分诊，而不是先怀疑 CSS 写错。图标“不触发”通常不是动画坏了，而是宿主不匹配：既不是 `button`、`a`、`[role=button]`，也没有 `data-pxi`；也可能是系统开了减少动态，或组件传了 `still`。图标“状态错”先核对 `icons.json` 中该图标允许的 `states`，再检查是否有更近的祖先写了状态；“样式丢”则先看是不是把 SVG 直接粘进了 JSX 或 Vue 模板。

| 症状 | 先检查 | 修复或下一步 |
| --- | --- | --- |
| hover 不播放 | 外层是否按钮、链接、`role=button` 或带 `data-pxi` | 给卡片或行加 `data-pxi`；检查 `reduce` 与 `still` |
| 写了状态没变化 | 状态名是否在清单的 `states` 中；是否有更近祖先覆盖 | 改用合法状态名；用 `data-pxi-play` 或移除内层状态验证 |
| 循环停不下来 | 是否残留 `data-working`、`aria-busy` 或状态属性 | 在任务结束后移除属性；必要时用 `data-pxi-paused` 临时冻结 |
| 动画消失只剩轮廓 | 是否粘贴进 JSX/Vue 模板，或使用 `still/*.svg` | 改用框架组件；静态文件不承载状态与动效 |

如果使用品牌徽标，还要记住：::warning[品牌徽标不受 MIT 覆盖，使用前核对商标规范]。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| AI 产品的状态数量有限，但状态变化频繁 | 把状态词汇收敛为有限 `data-state`，视觉切换交给 CSS 变量 | 新场景若有几十个状态，应拆分组件而不是无限追加选择器 | 列出状态矩阵，逐个设置属性并截图对比 |
| 图标必须能局部加载，避免整套打包 | 用子路径导出和 `sideEffects: false`，禁止聚合入口 | 图标很少时可保留桶文件，减少导入路径负担 | 构建后检查产物是否只包含被引用的图标模块 |
| 需要照顾减少动态与静止场景 | 动效包在媒体查询内，状态规则放在媒体查询外；`still` 只关闭过渡 | 新场景若必须自动播放，要把“自动播放”做成显式上层能力，而不是破坏降级 | 在 `reduce` 与 `still` 两种条件下验证四态图形 |
| 视觉质量无法完全自动化 | 把结构规则写成阻断检查，把审美判断留给预览 | 新场景可加视觉回归或体积阈值，但要区分阻断与提醒 | 注入一条越界规则，确认 CI 失败；再检查 `look` 不误阻断 |
| 多框架共享同一资产 | 用统一 DOM 契约和薄包装隔离框架差异 | 只支持一个框架时可删掉共享 helper，直接生成组件 | 跨框架渲染同一图标，断言根类、ARIA 与 `still` 属性一致 |

### 适用边界与已知缺口

- 上游批量生成器未随仓库提供：`svg/`、`still/`、`package/` 由上游源在发布时写出，具体生成流程与工具链材料未说明。
- 可见 CI 只验证静态规则、npm 打包和 React 19 的 SSR 渲染；没有 Vue、Svelte 编译测试，也没有真实浏览器视觉回归或性能测试。
- 清单与 SVG 的状态名没有在可见脚本中交叉校验；状态漂移可能通过当前 CI，需要在接入方补一致性测试。
- `check.mjs` 的 `look` 是启发式提醒，不阻断发布；例如 `svg/tool.svg` 会提示 gzip 体积偏高但仍通过。体积预算严格的团队应自行设阈值。
- React 模块使用 `href` 与 `precedence` 的样式提升语义；`peerDependencies` 标注 `react >=18`，而 CI 使用 React 19，React 18 的实际去重行为材料未说明。
- 品牌徽标由 Simple Icons 轮廓衍生，MIT 只覆盖动画与代码，不覆盖商标；`data-pxi-color` 只影响品牌色显示，不改变授权边界。

## 参考来源

### 相关高星 GitHub 仓库

- [lucide-icons/lucide](https://github.com/lucide-icons/lucide)：另一个多框架图标工具包，可对照其 SVG 源文件、框架包与单图标分发方式，理解 PixilUI Icons 为何选择把 CSS 状态直接放进 SVG。
- [shadcn-ui/ui](https://github.com/shadcn-ui/ui)：shadcn 的组件与注册表体系；理解 `npx shadcn@latest add` 的“复制源码到项目”模式，有助于判断何时该用 npm 包、何时该拥有源码。

### 相关深度文章与官方资料

- [shadcn Registry 入门](https://ui.shadcn.com/docs/registry/getting-started)：说明自定义注册表的 `registry.json`、文件类型与 CLI 接入方式，帮助理解 `@pixilui-icons/<id>` 这类安装路径背后的分发模型。
- [React `<style>` 参考](https://react.dev/reference/react-dom/components/style)：解释 `href` 与 `precedence` 如何让 React 提升并去重样式，以及样式节点在卸载后的保留行为，对应本文的样式落点分析。
- [MDN `prefers-reduced-motion`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/prefers-reduced-motion)：说明减少动态偏好的语义与典型用法，帮助理解为什么动效必须包在 `no-preference` 媒体查询内。
- [MDN `:where()`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Selectors/:where)：解释 `:where()` 的零特异性规则，对应图标 hover 选择器为何不会被自身规则轻易覆盖。
