---
slug: css-middle-truncate-source-guide
title: 纯 CSS 的中间省略：css-middle-truncate 源码与排版机制导读
summary: 拆解 53 行 CSS 如何用隐藏竖排副本、尺寸容器查询和第二行裁剪窗，在不切分文本的前提下保留文件名首尾，并说明四个 add-on 的边界、代价与迁移方法。
topics:
- open-source
tags:
- css
- html
- i18n
- architecture
- container-queries
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/uzoway/css-middle-truncate
  references: []
  generated_at: 2026-12-24T03:09:33.598Z
---

# 纯 CSS 的中间省略：css-middle-truncate 源码与排版机制导读

## 核心结论

`css-middle-truncate` 解决的问题很窄：让文件名在单行中同时保留开头和结尾，只有在放不下时才把中间换成省略号。它只有 53 行核心 CSS，没有 JavaScript，也不在脚本里切割字符串。

| 结论 | 证据 |
| --- | --- |
| 视觉截断，文本不截断 | `README.md` 明确把“复制、页内查找、读屏拿到完整名称”列为设计目标；DOM 中保留完整文本节点 |
| 判定不是脚本测量 | `middle-truncate.css` 用竖排隐藏副本把名称宽度变成高度，再由 `@container mt (orientation: portrait)` 比较宽高 |
| 省略号由第二行产生 | `::before` 先放第一份名称，真实文本再放第二份；RTL 段落让第二行拼成“前缀…尾段”，`1lh` 窗口只露出这一行 |
| 成本被拆成可选层 | 方向、窄行、CJK 单位、紧行高分别放在 `add-ons/`，核心只承担默认 LTR 单行场景 |

==真正可复用的不是某个 CSS 属性，而是“让布局系统自己产生尺寸差，再用这个尺寸差驱动下一次样式计算”的思路。== **核心概念**是把 CSS 排版当成只读计算：不读取文本长度，只读取浏览器已经算好的盒子宽高。

## 背景

文件名末尾通常承载区分信息：扩展名、版本号、日期。`text-overflow: ellipsis` 只能从尾部裁剪，`budget-v3.xlsx` 和 `budget-v4-after-venue-call.xlsx` 很容易被截成同一个样子。

| 时间 | 事件 | 对实现的影响 |
| --- | --- | --- |
| 2019 | CSSWG issue #3937 讨论字符串中间省略 | 提出复用 `text-overflow` 的方向 |
| 2024 | CSSWG 决议启动 `text-overflow: middle` 相关工作 | 仓库 README 记录了这一节点 |
| 2026 | Middle Truncation 草案进入 Overflow 5，issue #3937 关闭 | 规范方向更清晰，但本轮在 Chrome 159 中 `CSS.supports("text-overflow", "ellipsis middle")` 仍为 `false` |

现有 workaround 多是把字符串拆成两段 DOM，或用 `ResizeObserver` 检测溢出后用脚本改写字符串。W3C 的 Middle Truncation 草案指出，它们会带来复制内容变化、可访问名称缺失，以及额外渲染周期和持续监听的开销。

## 深入分析

下面先给出系统全景和组件职责，再沿一条文件行从标记到绘制的链路追踪。每组图都围绕一个具体问题，源码路径与符号随对应段落标注；阅读顺序可以按图单独跳读。

## 系统全景

### 典型用例与约束

一个文件列表有两列：名称列和日期列。名称列可以从 300px 缩到 90px，要求扩展名和版本号始终可辨认，同时满足四个约束：不执行 JavaScript；复制、查找和读屏得到完整名称；省略号只在溢出时出现；不对 emoji 和组合字符做半字符切割。

```mermaid
flowchart TD
  accTitle: 从接入标记到浏览器绘制的组件全景
  subgraph Access[接入层]
    HTML([三段式标记]):::entry
    CSS[/核心样式入口/]:::entry
  end
  subgraph Core[核心规则层]
    BOX[[单行裁剪壳]]:::core
    PROBE[[隐藏双探针]]:::core
  end
  subgraph Optional[扩展层]
    ADDON[[按需 add-on]]:::core
  end
  subgraph Engine[浏览器排版进程]
    CONTAINER[(尺寸容器)]:::store
    LINE[[双副本排版]]:::core
    PAINT([裁剪与绘制]):::ok
  end
  HTML --> BOX
  CSS --> BOX
  ADDON --> BOX
  BOX --> PROBE
  PROBE --> CONTAINER
  CONTAINER --> LINE
  LINE --> PAINT
```

箭头表示数据生效与依赖方向：add-on 依赖核心规则，不替代它。接入层只提供名称和属性，扩展层只叠加可选规则，真正的测量、重排和绘制都发生在浏览器同一个渲染进程内。仓库没有服务端、外部 API、数据库或持久化状态；唯一运行时状态是 DOM 对应的样式与布局树。

| 子系统 | 主要功能 | 组件 | 调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 接入层 | 提供三份名称 | 三段式标记 | 作者或模板 | 名称 → 文本与两个属性 | DOM 属性 | `README.md` 的 Usage |
| 核心层 | 单行占位与裁剪 | `.mt` | 列表或网格父级 | 名称宽度 → `1lh` 盒 | 布局树 | `middle-truncate.css` 的 `.mt` |
| 核心层 | 无脚本测宽测高 | `::before`、`::after` | CSS 布局 | `data-name` → 名称宽与高 | 布局树 | `.mt::before`、`.mt::after` |
| 核心层 | 判定是否超宽 | 尺寸容器 | 尺寸容器查询 | 行宽与名称宽 → orientation | 容器状态 | `.mt > *` |
| 核心层 | 生成可见行 | 双副本段落 | 容器查询 | 两份名称 → 第二行文本 | 布局树 | `@container mt` 规则块 |
| 扩展层 | 处理方向、窄行、CJK、紧行高 | 四个 add-on | 页面按需加载 | 方向、宽度、字体 → 变体 | 布局树 | `add-ons/*.css` |

### 为什么这样划分职责

核心层只承诺“默认 LTR、单行、可容纳尾段”的主路径，因为这条路径已经需要三份副本、两个伪元素和一个尺寸容器。把 RTL 镜像、窄行兜底、CJK 单位和紧行高放进 add-on，页面可以按内容选择能力，也避免让每个列表都承担额外规则。

==接入层和排版层不能合并。== CSS 需要同时从元素外层的属性和可见元素自身的属性读取名称，`data-name` 必须出现在两个不同层级的元素上；浏览器又要从真实文本节点读取完整名称。把名称只放在一处，会破坏宽度探针、Safari 18 的 `attr()` 读取，或复制与读屏的完整性中的至少一项。

#### 设计与实践

这里的设计原则是**用声明式标记承载多份用途不同的副本，把文本完整性固定在 DOM，把展示差异留给 CSS**。必须保持的不变量是：真实文本、外层属性和内层属性来自同一个变量，且属性值经过 HTML 转义。合并三个位置会让可访问性或 Safari 兼容性退化。

可迁移实践是把三处展开收进只接收 `name` 的组件，禁止调用方分别传值；代价是多一层模板封装，静态页仍可手写。最小契约是同一字符串、完整文本节点、两个同名属性和 `dir="auto"`；边界测试比较复制结果与原名称。

## 核心组件逐一拆解

### 子系统一：接入层与三份名称

#### 组件：三段式名称标记

这个组件解决“完整名称从哪里来”的问题。真实文本节点负责复制、查找和读屏；外层 `data-name` 给两个隐藏探针读取；内层 `data-name` 给可见行的 `::before` 读取。三者不是三份独立数据，而是同一个值的三个落点。

```mermaid
flowchart TD
  accTitle: 三份名称副本各自服务的读取方
  S([单一名称变量]):::entry --> T[真实文本节点]:::core
  S --> O[外层 data-name]:::core
  S --> I[内层 data-name]:::core
  T --> A([复制查找与读屏]):::ok
  O --> P[隐藏探针]:::core
  I --> V[可见行前缀副本]:::core
```

外层属性只服务于布局探针，内层属性只服务于溢出时的可见副本。真实文本节点始终留在 DOM 中，所以复制、查找和读屏不需要理解 CSS 的视觉裁剪；可见行的生成内容通过 `content: ... / ""` 声明空替代文本，意图是降低视觉副本被重复播报的风险，实际播报仍取决于浏览器与读屏组合。

README 记录的 Safari 18 兼容约束是：`attr()` 会从使用它的元素读取，而不是从祖先读取。因此内层元素必须自带 `data-name`，不能只在外层写一次；这是三份副本存在的直接原因，而不是为了多写一次 HTML。

| 用法 | 触发 | 输入 | 输出 | 容易失败的边界 |
| --- | --- | --- | --- | --- |
| 静态 HTML | 手写列表项 | 名称字面量 | 文本与两个属性 | 漏掉内层属性，或属性中的引号未转义 |
| 模板渲染 | 数据循环 | 同一个变量 | 三处展开 | 三处分别取值，或插入时未做 HTML 转义 |

最小标记如下，结构来自 `README.md` 的 Usage：

```html
<span class="mt" data-name="budget-v3.xlsx">
  <span>
    <span dir="auto" data-name="budget-v3.xlsx">budget-v3.xlsx</span>
  </span>
</span>
```

`dir="auto"` 让每个名称按自身首个强方向字符决定方向，避免 RTL 名称被外层页面的 LTR 默认方向拉直。模板层只需要保证三处展开的是同一个已转义字符串；不要让数据库字段直接拼进属性。

**组件设计与实践**：不变量是单一来源、三处一致、属性转义，防止复制内容分叉、属性注入和 Safari 读不到内层名称。可迁移为只接收 `name` 的组件；代价是多一层封装。边界测试检查复制结果与页内查找。

::principle[把可访问性锚定在真实文本节点，CSS 只负责视觉副本]

#### 子系统设计与实践

接入层用最小的 HTML 结构把三个读取方分开，核心设计是**让完整文本留在 DOM，视觉副本由 CSS 生成**。这避免了脚本改写字符串，也让无 CSS 时仍有可读内容。代价是名称必须在标记中出现三次，模板层需要防止三处不一致。更简单的替代是只做尾部省略；若场景必须保留结尾，这个成本无法省掉。

### 子系统二：测量、判定与可见行

#### 组件：网格壳与隐藏探针

`.mt` 是一个单格网格：两个伪元素和可见行共用 `grid-area: 1 / 1`。`::before` 高度设为 0，用正常横排文本提供固有宽度；`::after` 被转成竖排，于是它的高度等于名称宽度。可见行所在的中间层被网格撑到同一高度，成为后续查询的尺寸容器。

```mermaid
classDiagram
  accTitle: 五个 CSS 盒角色与组成关系
  class MtBox {
    display grid
    height 1lh
    overflow clip
    minWidth 0
  }
  class CopyWidth {
    content attr data-name
    visibility hidden
    height 0
  }
  class CopyHeight {
    content attr data-name
    writingMode vertical-lr
    textOrientation sideways
    marginBottom -0.02px
  }
  class MeasureBox {
    container mt size
    width rowWidth
    height nameWidth
  }
  class VisibleLine {
    direction rtl
    textIndent computed
    lineHeight 1lh plus 2em
  }
  MtBox ..> CopyWidth : 宽度探针
  MtBox ..> CopyHeight : 高度探针
  MtBox ..> MeasureBox : 同格项目
  MeasureBox ..> VisibleLine : 可见文本
```

图中名字是 CSS 盒角色，不是源码类。`MtBox` 对应 `.mt`，`CopyWidth` 是 `.mt::before`，`CopyHeight` 是 `.mt::after`，`MeasureBox` 是 `.mt > *`，`VisibleLine` 是 `.mt > * > *`。连线表示网格同格占位，不是继承。

隐藏探针的关键在于 `visibility: hidden` 而不是 `display: none`：前者保留布局参与，后者会让宽高消失。`::before` 的 `height: 0` 让宽度探针只贡献宽度、不撑高行盒；`::after` 的竖排则把同一个名称从横向尺寸转换成纵向尺寸。

`middle-truncate.css` 的 `.mt`、`.mt::before`、`.mt::after`（节选，注释已翻译并补充）：

```css
/* 两个隐藏副本与可见行共用同一个网格单元；注释已翻译并补充 */
.mt {
  display: grid;
  min-width: 0;
  height: 1lh;
  overflow: clip;
  white-space: pre-wrap;
  line-break: anywhere;
}
.mt::before,
.mt::after,
.mt > * {
  grid-area: 1 / 1;
}
.mt::before,
.mt::after {
  content: attr(data-name) / "";
  visibility: hidden;
}
.mt::before {
  height: 0;
}
.mt::after {
  writing-mode: vertical-lr;
  text-orientation: sideways;
  white-space: pre;
  margin-bottom: -.02px; /* 名称刚好放下时不误判 */
}
```

`white-space: pre-wrap` 保留名称里的双空格，`line-break: anywhere` 允许后续在整字符边界换行。`min-width: 0` 让 `.mt` 作为 flex 或 grid 子项时可以收缩；空间足够时它的宽度按名称固有宽度分配，空间不足时才被压到行宽。

**组件设计与实践**：不变量是探针仍参与布局、`.mt` 高度仍为 `1lh`、`::after` 高度仍等于名称宽；改成 `display: none` 或固定行高会破坏测量。

可迁移实践是用隐藏副本提供尺寸，代价是每行多两个布局盒。边界测试检查名称恰好等于行宽时不误截，并核对 `margin-bottom: -.02px` 的亚像素保护。

#### 组件：尺寸容器查询

中间层 `.mt > *` 同时是网格项和尺寸容器。它的宽度是行宽，高度由竖向探针撑开为名称宽度；当高度大于宽度时，`orientation: portrait` 成立，CSS 才会应用可见行的重排规则。也就是说，**容器查询在这里承担布尔比较器的角色**。

```mermaid
flowchart TD
  accTitle: 容器查询决定是否进入重排
  A([布局完成]):::entry --> B{高度大于宽度}:::warn
  B -->|否| C[保留基础单行]:::ok
  B -->|是| D[应用重排规则]:::core
  D --> E[生成可见副本]:::core
  E --> F([显示中间省略]):::ok
```

没有 JavaScript 的 resize 监听，也没有测量回调：浏览器在某次布局后发现名称比行宽长，方向变成 portrait，样式重算随即把可见行切成多行。行宽恢复时，容器回到 landscape，查询块不匹配，基础单行样式重新生效，省略号也随之消失。

| 条件 | 中间层宽高 | 查询结果 | 可观察结果 |
| --- | --- | --- | --- |
| 名称不宽于行 | 宽 ≥ 高 | landscape | 不生成可见副本，显示完整名称 |
| 名称宽于行 | 宽 < 高 | portrait | 生成副本，应用多行重排与裁剪 |

`middle-truncate.css` 的 `.mt > *` 与查询入口（节选，注释已翻译）：

```css
/* 中间层既是网格项，也是命名尺寸容器；注释已翻译 */
.mt > * {
  container: mt / size;
}
/* 只有名称宽于行时，方向才是 portrait；注释已翻译 */
@container mt (orientation: portrait) {
  .mt > * > * {
    display: block;
    direction: rtl;
  }
}
```

```mermaid
flowchart TD
  accTitle: 尺寸容器查询缺失时的退化路径
  A([浏览器进入页面]):::entry --> B{尺寸容器查询可用}:::warn
  B -->|是| C[进入正常截断]:::ok
  B -->|否| D[查询规则被忽略]:::danger
  D --> E[保留基础单行裁剪]:::warn
  E --> F[无省略号无报错]:::danger
```

失败路径也在这里分叉：浏览器不支持尺寸容器查询时，`@container` 整块不会生效，基础样式仍把名称裁成一个 `1lh` 高的盒子，但不会生成省略号；它不会报错，也不会执行脚本兜底。仓库没有提供 `@supports` 回退，README 直接给出了最低浏览器版本。

**组件设计与实践**：不变量是容器高度真实反映名称宽度，查询名称与容器名称一致；它把溢出判定交给布局，避免脚本测量的滞后。

可迁移实践是用 `@container` 做宽度布尔判断，代价是浏览器能力门槛和双轴尺寸要求。边界测试在临界宽度两侧各移 1px，检查查询切换且没有额外空白。

#### 组件：可见行重排

真正产生“前缀…尾段”的不是脚本，而是第二行。`::before` 把第一份完整名称和省略号放在真实文本之前，RTL 段落让第一份名称的前缀落在第一行，第二份名称的开头落到第二行左侧；第二行右侧接着第一份名称的尾段，中间是省略号。

```mermaid
flowchart TD
  accTitle: 第二行如何由两份名称拼成
  A([第一份名称]):::entry --> B[第一行用掉前缀]:::core
  B --> C[尾段留给次行]:::core
  D([第二份名称]):::entry --> E[开头补入次行]:::core
  C --> F[中间插入省略号]:::core
  E --> F
  F --> G([次行合成结果]):::ok
```

第一行不是最终结果，只是把第一份名称“用掉”到只剩尾段。第二行右侧接住这段尾巴，左侧开始第二份名称；因为两份字符串相同，左侧露出的是名称开头。最后一行继续第二份名称的剩余部分，但会被裁剪窗挡住。

`::before` 里的隔离符也属于这个组件。U+2068 和 U+2069 把名称作为独立方向片段包裹，避免名称内部的 LTR/RTL 字符与省略号、外层段落方向互相重排。RTL 名称需要镜像规则时，`add-ons/rtl.css` 才会把段落方向改回 `ltr`。

`middle-truncate.css` 的 `@container mt` 规则块（节选，注释已翻译并补充）：

```css
@container mt (orientation: portrait) {
  .mt > * > * {
    display: block;
    direction: rtl;
    text-align: end;
    line-height: calc(1lh + 2em);
    margin-top: calc(-1lh - 1em);
    text-indent: calc(
      100cqi - 100cqb + max(1px, min(var(--end, 12ch), 100cqi - 2.5em))
    );
  }
  .mt > * > *::before {
    content: "\2068" attr(data-name) "\2069\2026\2068" / "";
  }
}
```

这段规则只在 portrait 内生效，`display: block` 让可见行可以接受缩进和多行排版。`text-indent` 的值不是装饰性留白，它精确决定了第一行能消耗第一份名称的多少个字宽，下一节会拆开公式。

**组件设计与实践**：不变量是两份名称相同、段落方向与名称方向相反、隔离符完整；任一破坏都会让第二行错序或重复。

可迁移实践是让重复内容参与排版、真实节点进入可访问性，代价是选区行为受视觉重排影响。边界测试覆盖混合方向名称和组合 emoji，确认省略号落在整字符边界。

#### 组件：裁剪窗口

可见行只允许露出第二行。`.mt` 固定为 `1lh`，并设置 `overflow: clip`；可见行用 `line-height: 1lh + 2em` 拉开行距，再用负 `margin-top` 把第二行移入这个 `1lh` 窗口。第一行被推到窗口上方，后续行留在窗口下方。

```mermaid
flowchart TD
  accTitle: 1lh 裁剪窗如何只留下第二行
  A([多行文本]):::entry --> B[拉大行距]:::core
  B --> C[负上边距上移]:::core
  C --> D[第一行退出窗口]:::warn
  C --> E[第二行落入窗口]:::ok
  C --> F[余行留在窗下]:::warn
```

`line-height` 比 `1lh` 多出的 `2em` 让各行不会相互覆盖；负边距上移 `1lh + 1em` 后，第二行的字形正好落在 `.mt` 的可见高度内。只要 `.mt` 仍是 `1lh`、`overflow` 仍是 `clip`，隐去首行和后续行就不需要额外的遮罩或背景色。

`middle-truncate.css` 的裁剪窗口声明（节选，注释已翻译并补充）：

```css
/* 只保留一个行高的窗口；注释已翻译并补充 */
.mt {
  height: 1lh;
  overflow: clip;
}
.mt > * > * {
  line-height: calc(1lh + 2em);
  margin-top: calc(-1lh - 1em);
}
```

这里的裁剪不会影响布局尺寸：`.mt` 仍按单行高度占位，列表行高不会因为内部有多行文本而撑开。代价是行高和 `overflow` 变成了强契约，外部样式一旦把 `.mt` 改成自动高度，第一行和后续行就会重新出现。

**组件设计与实践**：不变量是 `height: 1lh`、`overflow: clip` 与行距偏移成组出现，防止多行同时可见。

可迁移实践是把视觉窗口做成显式契约，不依赖背景覆盖，代价是行高不可随意覆盖。边界测试在行高 1.4 以下检查裁切，再加载 `add-ons/tight.css` 验证留白恢复。

#### 子系统设计与实践

测量层把名称宽度变成容器高度，判定层把宽高比较变成样式开关，可见行再把两份名称排成多行。三者共同保证：==只有名称宽于行时才会出现省略号，且可见结果只占一个行高==。取舍是把“能否截断”交给 CSS 布局而不是脚本状态，因此没有 resize 回调，但每行多出两个隐藏盒，浏览器能力也成为硬前提。

```mermaid
flowchart TD
  accTitle: 容器查询如何切换与降级
  N0["布局产生尺寸"]
  N1["容器查询"]
  N2["切换展示"]
  N3["完整文本"]
  N4["视觉副本"]
  N5["尾部省略"]
  N6["文件名结尾"]
  N0 -->|"提供尺寸"| N1
  N1 -->|"支持时切换展示"| N2
  N1 -->|"不支持时保留"| N3
  N1 -->|"更简单的替代"| N5
  N4 -->|"不可替代数据源"| N3
  N5 -->|"丢失结尾"| N6
```

可迁移的工程实践是先用布局产生尺寸、再用容器查询切换展示。浏览器不支持时保留完整文本，不要把视觉副本当数据源；更简单的替代是尾部省略，但会丢失文件名结尾。最小实现要保留双轴容器、参与布局的隐藏副本和单行裁剪窗口。

### 子系统三：可选扩展层

#### 组件：四个 add-on

四个 add-on 各自解决一个核心不覆盖的边界：RTL 名称的镜像方向、极窄行的尾段优先、CJK 字体下的尾段单位，以及紧行高下的上下留白。它们都只增加 CSS，不改变 HTML 结构或数据流；页面按需加载即可。

```mermaid
flowchart TD
  accTitle: 四个可选规则如何叠加到核心
  R[方向镜像]:::core --> C([核心中间省略]):::entry
  N[窄行只留尾段]:::warn --> C
  W[放宽尾段单位]:::core --> C
  T[紧行高上下留白]:::core --> C
  C --> O([按需组合]):::ok
```

| add-on | 触发条件 | 改动 | 可观察结果与代价 | 源码 |
| --- | --- | --- | --- | --- |
| 方向镜像 | 名称自身方向为 RTL | 在查询内把可见行改回 `ltr` | 前缀显示在右、尾段在左；只影响 RTL 名称 | `add-ons/rtl.css` |
| 窄行兜底 | 已溢出且行宽小于 `--end + 2.5em` | 固定可见块高度，在省略号后强制换行 | 只显示省略号与尾段；前缀被放弃 | `add-ons/narrow.css` |
| 放宽尾段 | 列表主要是 CJK 或 emoji | `--end: 12ic` | 尾段保留约 12 个 CJK 字宽；前缀空间减少 | `add-ons/wide-end.css` |
| 紧行高留白 | 行高低于 1.4 | 上下各加 `0.25em` 内边距，再用负外边距抵消 | 字形不被上下裁切；外边距为负，密集行要检查重叠 | `add-ons/tight.css` |

RTL 名称的方向与页面默认方向可能相同，也可能相反；这个 add-on 不判断页面，只判断名称元素自身的 `:dir(rtl)`。`wide-end.css` 把默认的 `12ch` 换成 `12ic`，原因不是“12 个字符”，而是 `ch` 量的是数字 0 的宽度，`ic` 量的是“水”字的宽度；在 CJK 字体里两者可以差出不少。

`add-ons/rtl.css` 的完整规则（注释已翻译）：

```css
/* add-ons/rtl.css：RTL 名称的裁剪方向镜像；注释已翻译 */
@container mt (orientation: portrait) {
  .mt > * > :dir(rtl) {
    direction: ltr;
  }
}
```

`add-ons/tight.css` 的完整规则（注释已翻译）：

```css
/* add-ons/tight.css：为字形上下留出空间；注释已翻译 */
.mt {
  box-sizing: content-box;
  padding-block: .25em;
  margin-block: -.25em;
}
```

`tight.css` 用 `content-box` 让内边距加到可见区域而不改变原来的高度算法，再用等量负外边距抵消布局占位。它不改变可见行的多行结构，只是把裁剪边缘上下各推开一点，代价是视觉盒与布局盒不再完全重合。

**组件设计与实践**：每个文件只修一个边界，不变量是核心在默认 LTR、足够行宽下独立成立。它让页面只为需要的场景支付规则，代价是自行判断加载哪些文件。

可迁移实践是按内容特征加载样式补丁。边界测试在同一列表混排拉丁、CJK、阿拉伯文和极窄行，逐个开关 add-on，确认只有目标行改变。

#### 子系统设计与实践

扩展层把实现边界变成可组合能力：方向、宽度、单位和行高分别由独立文件处理，核心不需要知道页面语言或字体。==核心与 add-on 的契约是后者只在核心进入 portrait 后生效==，关闭某个 add-on 不会破坏基本截断。取舍是规则分散；更简单的替代是只服务单一语言和足够宽的行。

## 核心运行链路

下面沿一条文件行追踪从标记到可见结果的路径。整条链路是同步的样式计算与布局过程，没有网络请求、定时器、事件回调或异步交接；`alt` 分支只表示同一套布局在不同宽度条件下的结果。

```mermaid
sequenceDiagram
  accTitle: 从标记到中间省略的同步主链路
  participant L as 列表页面
  participant B as 浏览器
  participant E as 排版引擎
  L->>B: 提供三段式标记
  B->>E: 解析网格与伪元素
  E->>E: 计算名称宽度
  E->>E: 计算容器方向
  Note over B,E: 同步样式计算与布局
  alt 行宽足够
    E-->>B: 保留单行
    B-->>L: 显示完整名称
  else 名称超宽
    E->>E: 重排为多行
    E-->>B: 第二行落入窗口
    B-->>L: 显示前缀省略尾段
  end
```

主链路中，浏览器先把网格、伪元素和可见行放进同一个布局单元，再计算名称宽度和容器方向。行宽足够时，可见行不匹配查询，DOM 中的真实文本按原样显示；名称超宽时，查询命中，样式重算把可见行变成 RTL 多行，`1lh` 窗口只留下第二行。整个过程没有状态提交点，所谓“状态”就是当前布局结果。

极窄行暴露了核心的取舍。没有 `narrow.css` 时，`text-indent` 的尾部预算被压到 `1px`，第二行仍要放省略号和尾段，前缀会被挤没，尾段也可能被裁掉；README 把“非常窄的行可能完全丢掉开头”列为已知限制。加载 `narrow.css` 后，规则改为在省略号后强制换行，让第二行只承担尾段。

```mermaid
sequenceDiagram
  accTitle: 极窄行丢失前缀与窄行规则恢复
  participant L as 列表页面
  participant C as 核心规则
  participant N as 窄行规则
  L->>C: 行宽继续收窄
  C->>C: 次行容不下前缀
  C-->>L: 前缀消失
  L->>N: 加载窄行规则
  N->>C: 叠加窄行规则
  N->>N: 固定块高并强换行
  Note over C,N: 恢复由窄行规则参与
  N-->>L: 只显示省略与尾段
```

```mermaid
stateDiagram-v2
  accTitle: 行宽驱动的三种显示状态
  [*] --> 完整显示: 名称不超宽
  完整显示 --> 中间省略: 行宽不足
  中间省略 --> 仅留尾段: 窄行规则且更窄
  仅留尾段 --> 中间省略: 行宽回升
  中间省略 --> 完整显示: 行宽足够
  仅留尾段 --> 完整显示: 行宽足够
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 完整显示 | 名称宽 ≤ 行宽 | 基础单行，无省略号；查询不匹配 | 继续缩窄到溢出 |
| 中间省略 | 名称宽 > 行宽，且未触发窄行阈值 | 第二行显示前缀、省略号、尾段；可见区固定为 `1lh` | 继续缩窄或回调 `--end` |
| 仅留尾段 | 已溢出，且 `narrow.css` 生效、行宽 < `--end + 2.5em` | 第二行只放省略号和尾段；前缀被放弃 | 恢复行宽，或卸载窄行规则 |

状态可以压缩成三种：完整显示、中间省略、仅留尾段。前两者是核心自带状态，第三种需要 `narrow.css`；宽度回升时状态反向迁移。状态之间没有重试或超时，因为裁剪是宽度的纯函数，没有异步任务需要恢复。

```js
// 测试辅助脚本，非仓库源码：在浏览器控制台观察某一行处于哪条分支
const row = document.querySelector(".mt");
const visible = row.querySelector(":scope > * > *");
const style = getComputedStyle(visible);
console.log({
  direction: style.direction,   // 截断时为 rtl
  textIndent: style.textIndent, // 随行宽变化，可观察缩进是否被夹紧
  lineHeight: style.lineHeight, // 截断时为 1lh 加 2em
  height: visible.offsetHeight, // 接近 1lh 说明仍在单行
});
```

## 关键机制与设计取舍

### 机制：用竖排副本构造尺寸比较器

读图目标：看一个隐藏的竖排副本如何把名称宽度变成可查询的高度。

```mermaid
flowchart TD
  accTitle: 隐藏竖排副本如何生成名称高度
  A([名称字符串]):::entry --> B[横向隐藏副本]:::core
  A --> C[竖排隐藏副本]:::core
  B --> D[提供固有宽度]:::core
  C --> E[高度即名称宽]:::core
  D --> F[(同一网格单元)]:::store
  E --> F
  F --> G[尺寸容器高度确定]:::ok
```

先把“名称有多宽”变成“盒子有多高”。CSS 没有 `text-width` 这样的可查询值，但横向文本的宽度与竖排文本的高度在字体度量上等价，于是隐藏的竖排副本可以充当宽度传感器。

横向副本负责“固有宽度”，竖排副本负责“名称高度”，两者都设置了 `visibility: hidden`，所以仍参与布局但不绘制。中间层在网格中与它们同格，自动获得名称高度；再把中间层声明成 `size` 容器，就得到了一个可以比较宽高的对象。

`middle-truncate.css` 的 `.mt::after` 与 `.mt > *`（节选，注释已翻译）：

```css
/* 竖排后，名称宽度变成元素高度；注释已翻译 */
.mt::after {
  writing-mode: vertical-lr;
  text-orientation: sideways;
  white-space: pre;
  margin-bottom: -.02px;
}
/* 中间层作为命名的尺寸容器；注释已翻译 */
.mt > * {
  container: mt / size;
}
```

设计选择是“用布局关系代替数字测量”。它不需要 `getBoundingClientRect` 或 `ResizeObserver`，也没有脚本测量到样式更新之间的时间差；代价是每个名称多一个竖排布局盒，而且 `writing-mode` 与 `@container` 必须同时可用。

`margin-bottom: -.02px` 是为了抵消刚好放下时的亚像素误差，这是边界实现细节，不是通用规则。迁移到其他场景时，可把横向尺寸映射为竖排尺寸来检测文本宽度；适用条件是文本允许竖排、容器有明确双轴尺寸。更简单的替代是父级给定固定宽度，但那样无法随字体和内容自适应。

### 机制：用 `text-indent` 把两份名称对齐到同一行

读图目标：看 `text-indent` 如何把第一行容量改写成“名称宽减尾段预算”。

```mermaid
flowchart TD
  accTitle: 缩进值如何决定第一行断点
  W([行宽 W]):::entry --> I[计算缩进]:::core
  N([名称宽 N]):::entry --> I
  E([尾段预算 E]):::entry --> I
  I --> A[首行容量]:::core
  A --> B[容量等于 N 减 E]:::ok
  B --> C[第一份留下尾段]:::warn
  C --> D[第二行右侧接尾段]:::core
```

第一份名称要恰好“用掉”除尾段之外的部分，第二行才能右侧接尾段、左侧接第二份名称的开头。决定这个断点的是 `text-indent`，它把第一行起始边向内推，从而把第一行可用宽度改写成“名称宽减尾段预算”。

设行宽为 `W`、名称宽为 `N`、尾段预算为 `E`。缩进为 `W - N + E`，于是第一行容量为 `N - E`：第一份名称只剩宽度 `E` 没被消耗，正好在第二行开头等待拼接。缩进可以是负数；名称远宽于行时，第一行会溢出容器，但它本来就在裁剪窗上方。

`middle-truncate.css` 的 `text-indent` 片段（节选，注释为讲解补充）：

```css
.mt > * > * {
  /* 第一行容量 = 行宽 - 缩进 = 名称宽 - 尾段预算 */
  text-indent: calc(
    100cqi - 100cqb +
    max(1px, min(var(--end, 12ch), 100cqi - 2.5em))
  );
}
```

`max(1px, min(...))` 优先取 `--end`，但不超过 `行宽 - 2.5em`，且至少为 `1px`。上界预留 `2.5em` 给省略号和至少一点前缀；下界让极窄行长时仍有一个非零尾段。当行宽连“尾段 + 省略号”都容不下时，这个夹紧也无法创造空间，这正是 `narrow.css` 要处理的边界。

设计取舍是“用排版参数精确控制断点”，而不是用额外 DOM 或脚本切分。它依赖 `cqi`/`cqb` 引用查询容器的 inline/block 尺寸，因此容器必须同时有确定的宽和高；如果中间层被设置 `container-type: inline-size`，`cqb` 会回退到视口单位，断点就会失真。

### 机制：窄行时放弃前缀，优先完整尾段

读图目标：看极窄行如何在省略号后强制换行，把可见窗口让给尾段。

```mermaid
flowchart TD
  accTitle: 窄行规则如何把窗口让给尾段
  A([溢出已触发]):::entry --> B{宽于兜底高度}:::warn
  B -->|是| C[保留前缀与尾段]:::ok
  B -->|否| D[省略号后强制换行]:::core
  D --> E[首行藏前缀]:::warn
  E --> F[次行留省略与尾段]:::ok
```

`narrow.css` 不再追求“同时显示首尾”，而是承认行宽已经不足，优先保证省略号与尾段可见。它让可见行自己成为尺寸容器，并设置一个阈值高度；当行宽低于这个高度时，在省略号后强制换行，把前缀挤到第一行，第二行只留下省略号和尾段。

阈值高度是 `var(--end) + 2.5em`，它把 `--end` 和省略号、少量前缀的预算一起算进去。可见行只有在核心查询已经把它变成块之后，`height` 才会生效；因此短名称即使行很窄，也不会因为兜底规则而被误截。

`add-ons/narrow.css` 全文（注释已翻译）：

```css
/* add-ons/narrow.css：为已经溢出的行设置兜底阈值；注释已翻译 */
.mt > * > * {
  container-type: size;
  height: calc(var(--end, 12ch) + 2.5em);
}
@container (orientation: portrait) {
  .mt > * > *::before {
    content: "\2068" attr(data-name) "\2069\2026\A" / "";
  }
}
```

`\A` 是强制换行，它让 `::before` 在省略号后结束一行，第二行不再接收第二份名称的前缀。代价是前缀信息被主动放弃；如果用户需要同时看到版本号和名称开头，应该回退到正常宽度或使用详情展示，而不是继续压缩行宽。

这个机制说明了一个更大的取舍：**中间省略并非在所有宽度下都能同时保留三端信息**。项目把极窄行作为独立状态，而不是让核心公式硬扛，使默认路径保持简单。可迁移实践是给展示组件定义最低可读宽度，并在达到下限时切换信息优先级；更简单的替代是直接尾部省略，但会丢掉尾段。

## 接入与运行边界

接入只需要一个核心 CSS、按需的 add-on，以及三段式标记。下面的最小目录可以把页面跑起来；没有构建步骤、没有运行时依赖，`index.html` 只是可拖拽的验证宿主。

```text
middle-truncate.css
add-ons/
  rtl.css
  narrow.css
  wide-end.css
  tight.css
index.html
```

读图目标：看静态资源如何跨过 HTTP 边界进入浏览器排版。

```mermaid
flowchart TD
  accTitle: 静态部署到浏览器渲染的运行边界
  subgraph Static[静态站点]
    FILES[(HTML 与 CSS)]:::store
  end
  subgraph Client[浏览器渲染进程]
    DOM[DOM 与伪元素]:::core
    Q[[尺寸容器查询]]:::async
    PAINT([文件行输出]):::ok
  end
  FILES -->|HTTP| DOM
  DOM --> Q --> PAINT
```

静态站点只负责把 HTML 与 CSS 送到浏览器，之后没有任何网络调用或服务端状态。部署边界因此很薄：CSS 文件必须与 HTML 同源可访问，字体必须已加载或可回退；如果字体晚到，名称宽度会重新计算，`@container` 也会重新判定。仓库没有规定缓存策略、CDN 或字体加载方案，这些属于宿主的运行环境。

读图目标：看仓库文件、`link` 标签和三段式标记各自承担哪一步接入。

```mermaid
flowchart TD
  accTitle: 最小接入需要哪些文件与标记
  subgraph Repo[仓库文件]
    CORE[核心 CSS]
    ADD[按需扩展]
  end
  subgraph Page[页面]
    LINKTAG[link 标签]
    MARK[三段式标记]
    OUT([文件行结果])
  end
  CORE --> LINKTAG
  ADD --> LINKTAG
  LINKTAG --> OUT
  MARK --> OUT
```

核心 CSS 必须加载；扩展只在对应边界出现时加载，加载后作用于同一批 `.mt` 标记。`link` 与标记之间没有脚本初始化，也没有顺序依赖；只要样式先于绘制到达，浏览器就会在一次布局中完成判定。

最小接入片段（HTML 与 CSS 同页，简化示意）：

```html
<link rel="stylesheet" href="middle-truncate.css">
<link rel="stylesheet" href="add-ons/narrow.css">
<style>
  .file-list .mt { --end: 16ch; }
</style>

<span class="mt" data-name="budget-v3.xlsx">
  <span><span dir="auto" data-name="budget-v3.xlsx">budget-v3.xlsx</span></span>
</span>
```

### 浏览器能力表

| 依赖 | 用途 | 仓库给出的最低版本 |
| --- | --- | --- |
| 尺寸容器查询、`cqi`/`cqb` | 让中间层自己判断宽高 | Chrome/Edge 109、Safari 17.4、Firefox 128 |
| `lh` | 1lh 盒高与行距 | 同上，README 合并列出 |
| `content: attr() / ""` | 生成内容并提供空替代文本 | 同上，README 合并列出 |
| `:dir()`、`ic` | RTL 与 CJK add-on | README 未单独列出，需按目标浏览器核验 |

核心没有 `@supports` 回退。缺少尺寸容器查询时，查询块不生效，基础样式仍会裁剪，但不会生成省略号；缺少 `content` 的替代文本支持时，视觉副本可能被读屏重复读取。

::warning[缺少尺寸容器查询时不会报错，而是退化为没有省略号的裁剪]

README 的兼容性结论来自 MDN 数据与作者在 Chrome、Firefox、Safari 及 iPhone 上的测试；本轮只独立复核了 Chrome 159 的能力，其他浏览器的具体版本未重新逐项验证。

### 选型决策

```mermaid
flowchart TD
  accTitle: 何时选择 css-middle-truncate
  A([需要中间省略]):::entry --> B{单行标识符}:::warn
  B -->|否| X([改用尾部省略或脚本]):::danger
  B -->|是| C{接受三份标记}:::warn
  C -->|否| X
  C -->|是| D{目标浏览器支持}:::warn
  D -->|否| X
  D -->|是| E([采用此方案]):::ok
```

如果需求是多行文本、任意段落或标题，这个方案不适用：它从设计上只保留一行，内部多行只是构造。如果产品已经在使用 JavaScript 并且能接受一次测量，拆分字符串并做精确的 grapheme 截断可能更容易控制前后保留的字符数。

### 排障路径

```mermaid
flowchart TD
  accTitle: 省略号异常时的排查路径
  A([观察到异常]):::entry --> B{浏览器版本}:::warn
  B -->|过旧| C[升级或改用 JS]:::danger
  B -->|支持| D{省略号是否出现}:::warn
  D -->|有但错位| E[检查方向规则]:::core
  D -->|没有| F[检查 data-name]:::core
  E --> G[核对扩展与字体]:::ok
  F --> G
```

| 可观察症状 | 优先检查 | 下一步 |
| --- | --- | --- |
| 完全没有省略号，但文本被裁 | 浏览器版本、CSS 是否加载、`@container` 是否命中 | 在开发者工具确认 `.mt > *` 的计算 `container-type` 与查询匹配 |
| 有省略号，但前缀或尾段错序 | `dir="auto"`、`rtl.css`、名称自身的 `:dir(rtl)` | 关闭 add-on 对照，核对可见行的 `direction` |
| 尾段在 CJK 列表里过短 | `--end` 是否仍为 `12ch` | 给列表加 `cjk-list` 或设置 `--end: 12ic`，再核对字体 |
| 极窄行扩展名被裁 | 是否加载 `narrow.css`、行宽是否低于阈值 | 加载 add-on，或提高列表最小宽度 |
| 上下字形被裁 | `line-height` 是否低于 1.4、是否加载 `tight.css` | 加载 `tight.css`，检查负外边距是否与相邻行重叠 |
| 读屏重复播报或复制异常 | 是否漏了 `content: ... / ""`、DOM 中是否仍是完整文本 | 恢复空替代文本，检查模板是否改写了真实节点 |

## 实践建议与设计启示

### 最值得迁移的设计

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 文件名首尾都重要 | 保留完整 DOM，只裁剪视觉 | 路径可按最后一段目录或扩展名确定保留区 | 复制、查找、读屏各验证一次 |
| 浏览器只能尾部裁剪 | 用布局尺寸差触发样式切换 | 非文本组件可换成固定宽度或 `aspect-ratio` 比较 | 临界宽度两侧各移动 1px |
| 不想写测量脚本 | 用尺寸容器查询做布尔判断 | 浏览器不支持时改用脚本测量或拆段 DOM | 关掉查询支持观察降级表现 |
| 名称需要两份视觉副本 | 单一数据源展开多处 | 高密度列表要测量额外布局盒的成本 | 1000 行列表做一次布局与滚动检查 |
| 尾段宽度与字体相关 | 把保留宽度做成变量 | CJK/emoji 改用 `ic`，不同字体重新校准 | 同一列表混排拉丁与 CJK 对照 |
| 极窄行无法同时保留首尾 | 显式定义低宽度优先级 | 若必须保留前缀，应切换为详情或换行布局 | 缩到最小宽度确认信息仍可辨 |

### 可以简化的条件

只展示少量静态名称、且结尾不重要时，直接使用 `text-overflow: ellipsis` 更简单，不需要三份副本和容器查询。行宽永远足够、或名称都很短时，也可以只保留基础文本样式。

已经引入 JavaScript 且需要精确控制“保留几个字符”时，脚本加 `Intl.Segmenter` 之类的 grapheme 切分可以省掉 CSS 的浏览器门槛，但要自行解决复制、读屏和 resize 性能。

不适合简化的条件是：必须保留尾段、不能执行脚本、必须保持完整文本节点，以及列表宽度需要随视口连续变化。此时，==把布局结果当作状态来源==比维护一个脚本测量状态更稳定；代价是理解成本转移到 CSS 的盒模型和容器查询。

### 验证清单

| 用例 | 预期 |
| --- | --- |
| 名称恰好等于行宽 | 显示完整名称，不出现省略号 |
| 行宽比名称少 1px | 进入 portrait，第二行出现省略号 |
| 双空格、括号、点文件 | `white-space: pre-wrap` 保留空格，名称不丢字符 |
| 组合 emoji 与分解重音 | 省略号落在整字符边界，不出现半字符 |
| 阿拉伯文或希伯来文名称 | 加载 `rtl.css` 后前缀与尾段按阅读方向镜像 |
| CJK 列表 | 加载 `wide-end.css` 后尾段宽度增加 |
| 行高小于 1.4 | 加载 `tight.css` 后上下字形完整 |
| 极窄行 | 加载 `narrow.css` 后只保留省略号与尾段 |

::success[名称恰好等于行宽时显示完整文本，再缩小 1px 才进入中间省略]

### 已知边界

这个方案只支持单行，不能处理多行段落；名称必须在标记中出现三次，模板必须保证三处同步；极窄行需要额外 add-on；Chrome 和 Safari 中双击裁剪名称最左侧时，选区可能从可见前缀的末尾开始，而不是按视觉顺序选中。仓库未提供性能基准，大列表仍应实测每个名称三次布局的成本。

## 参考来源

### 相关高星 GitHub 仓库

- [w3c/csswg-drafts](https://github.com/w3c/csswg-drafts)：CSS 工作组规范草案仓库，包含 Middle Truncation 的提案与方向、定位、双向文本处理规则，适合对照本文的规范背景与边界。
- [GoogleChrome/modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance)：Chrome 团队的现代 Web 指南，提供单行文本溢出的其他实现路径、可访问性建议与能力检测方案，可与本项目的纯 CSS 取舍对照。

### 相关深度文章与官方资料

- [CSSWG issue #3937：Ellipsizing of text in middle of string](https://github.com/w3c/csswg-drafts/issues/3937)：记录中间省略的需求、早期 workaround 与规范讨论，帮助理解为什么原生方案长期缺位。
- [CSS Overflow 5：Middle Truncation 草案](https://github.com/w3c/csswg-drafts/blob/main/css-overflow-5/middle-truncation.md)：给出 `text-overflow: ellipsis middle` 的语法、定位模型、双向文本示例与实现注意点。
- [MDN：CSS container queries](https://developer.mozilla.org/en-US/docs/Web/CSS/Guides/Containment/Container_queries)：解释尺寸容器、`cqi`/`cqb` 与查询上下文，是理解本文测量机制的基础。
- [MDN：`content`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/content)：说明伪元素生成内容、`attr()` 与斜杠后的替代文本，以及生成内容在可访问性树中的限制。
- [MDN：`<length>`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Values/length)：核对 `ch`、`ic`、`lh` 的准确定义，帮助理解尾段单位与行高单位。
- [Chrome for Developers：Single-line text overflow](https://developer.chrome.com/docs/modern-web-guidance/guides/ui-atoms/single-line-overflow)：对比尾部省略、遮罩、溢出检测与可访问性处理，适合作为替代方案的选型参考。
- [作者的可交互说明](https://uzookafor.com/middle-truncate/)：项目作者发布的在线演示与设计说明，可用于观察拖动宽度时的实际状态变化。
