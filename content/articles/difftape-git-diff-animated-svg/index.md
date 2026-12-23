---
slug: difftape-git-diff-animated-svg
title: DiffTape 源码导读：把一次 git diff 编译成可回读的 SVG 动画
summary: 沿着一次从串行请求改为 Promise.all 的真实重构，拆解 DiffTape 如何把统一 diff 变成单 hunk 场景、词法匹配与跨行轨迹，并用共享时间轨道生成可分享且可回读的 SVG。
topics:
- open-source
tags:
- animation
- cli
- architecture
- animated-svg
- code-animation
language: zh
status: published
access: free
published_at: 2026-12-23T11:52:13Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/hugohong258/difftape
  references: []
  generated_at: 2026-12-23T12:17:32.652Z
---

`git diff` 能说明改了什么，却不容易让读者一眼看出哪几行代码“搬”到了哪里。DiffTape 的处理方式是把统一 diff 编译成一组带轨迹的 SVG 节点：浏览器负责编辑与导出，Node CLI 负责管道与文件，二者共享同一个无 DOM 的核心。

## 核心结论

DiffTape 的核心不是“录制”一段动画，而是把一次代码改动编译成 **Scene**：每个 token 有位置、角色与轨道，背景、节点和元数据分开生成。于是同一个 Scene 可以同时驱动可编辑 SVG、分享 SVG、静态帧、PNG 和 GIF。

- **统一 diff** 是唯一输入语义。`parsePatch` 保留每个 `@@` 的边界，`compare` 用有界 LCS 生成 hunk；==一次导出只承载一个 hunk==，因此不会把同一文件的其他改动或别的文件带进动画。
- **token 级移动** 不是逐行替换。匹配器在同一个改动块内按文本、邻接符号和位置打分，再检查移动路径是否相交；==冲突的移动会降级成淡出加淡入==，而不是让两个词穿过彼此。
- **时间轨道** 是单一事实来源。`tracks` 同时生成 CSS 关键帧和静态帧插值，`player` 只是暂停 CSS 动画后改写 `currentTime`；==旧内容在新内容进入前先离开，循环边界只在不可见时重置==。
- 可编辑 SVG 与分享 SVG 是同一个 Scene 的两种投影。前者把 patch 和 options 放进 `<metadata id="difftape-v1">`，后者只删掉工程数据；==分享版仍然包含两版 token 文本和文件标签，不能当作脱敏输出==。
- 回读采用 **数据化回读**：把导入的 SVG 当文本，只取出标签内的 JSON，经过大小、补丁和选项校验后重建 Scene；不会把导入的 SVG 挂到 DOM，也不会执行其中的标记。
- 适用边界清晰：单份输入最多 2 MiB，修改前后任一侧的画面最多 36 行、160 显示列，总 token 最多 1600 个，链接工程最多 5600 字节。它优化的是“一处可讲清楚的改动”，不是整文件 AST diff。

::warning[分享版或 GIF 仍会显示删除行、上下文和文件名；公开前需要检查两版代码，而不只是检查有没有 `<metadata>`。]

## 背景

目标仓库是 [hugohong258/difftape](https://github.com/hugohong258/difftape)，本文基于 `v1.1.0`（`9a5e2d3`）。项目采用 MIT 许可，提供浏览器单页编辑器、Node CLI 与 ESM API；运行时不依赖后端、数据库或远程字体，编辑器可打包为单个 HTML 离线打开。

它要解决的约束可以用下面这张表概括。表中的数值不是宣传参数，而是源码里的硬限制，决定了哪些改动能进入动画、哪些会被拒绝。

| 边界 | 数值或行为 | 源码依据 |
| --- | --- | --- |
| 单份输入 | 2 MiB UTF-8 文本 | `src/patch.js` 的 `MAX_INPUT`、`clean`；`bin/difftape.js` 的 `input` |
| 单帧单侧行数 | 最多 36 行；hunk 原始行数上限为 72 | `src/render.js` 的 `LIMITS.lines`、`createScene`、`prepare` |
| 单帧宽度 | 最多 160 个显示列 | `src/render.js` 的 `LIMITS.columns`、`prepare` |
| token 数 | 最多 1600 个 | `src/render.js` 的 `prepare` |
| 两段文本比较 | 中间段 `m * n` 超过 4,000,000 即拒绝 | `src/patch.js` 的 `editScript` |
| 动画时长 | 2–15 秒 | `src/project.js` 的 `normalizeOptions` |
| 边距 | 0–160 像素 | `src/project.js` 的 `normalizeOptions` |
| 编辑链接 | 5600 字节以内的未压缩 JSON | `src/project.js` 的 `maxLinkBytes`、`editLink` |
| GIF 尺寸 | 最长边按 1050 × 900 等比缩小 | `studio/raster.js` 的 `gif` |

DeepWiki 页面在本次访问时返回 HTTP 429，未作为证据使用；下文结论以仓库 `v1.1.0` 的源码、测试和官方文档核对为准。仓库只提供了当前快照，早期版本演进材料未说明。

## 深入分析

```mermaid
flowchart TD
  accTitle: 深入分析按什么顺序展开
  N0["系统分工"]
  N1["组件工作"]
  N2["一次运行"]
  N3["决定行为的机制"]
  N0 -->|再看组件如何工作| N1
  N1 -->|沿真实入口追运行| N2
  N2 -->|抽出决定行为的机制| N3
```

接下来的顺序是“先看系统如何分工，再看每个组件如何工作，然后沿真实入口追一次运行，最后抽出决定行为的机制”。同一段 `parallel` 改动会反复出现，用来对照架构图、组件表、时序图和迁移建议。

## 系统全景

典型用例：把 `src/profile.ts` 里两个串行 `await` 改成 `Promise.all`，再导出一张能贴进 README 的 `change-share.svg`。

```mermaid
flowchart TD
  accTitle: DiffTape 的组件、进程与数据边界
  subgraph Cli[CLI 进程]
    CLI([命令行]):::entry
  end
  subgraph Web[浏览器标签页]
    WEB([浏览器工作台]):::entry
  end
  subgraph Core[纯 ESM 核心]
    P[[补丁与词法]]:::core
    T[[场景布局]]:::core
    M[[轨道渲染]]:::core
    J[[工程编解码]]:::core
  end
  subgraph Data[工程状态]
    D[(工程数据)]:::store
  end
  O([SVG 与动图产物]):::ok
  CLI --> P
  WEB --> P
  P --> T --> M --> O
  T --> J
  J --> D
```

这张图把两个入口进程、共享的纯 ESM 核心和工程状态分开画。命令行和浏览器都只调用核心；核心不依赖 DOM、不发网络请求，因此同一个 `createScene` 既能在 Node 里生成 SVG，也能在浏览器里生成预览帧。`P` 聚合了 `patch` 与 `tokens` 两个模块，`T` 对应 `render`，`M` 对应 `motion`，`J` 对应 `project`。状态只存在于输入文件、输出文件，以及可编辑 SVG 和 URL 片段里的序列化数据，项目没有服务端存储。

```mermaid
flowchart TD
  accTitle: 为什么拆分职责
  N0["职责拆分"]
  N1["可复用确定性"]
  N2["职责并进渲染器"]
  N3["Node CLI"]
  N4["分享版"]
  N5["每个导出器自己排版"]
  N6["版面分叉"]
  N0 -->|围绕| N1
  N0 -->|若并进| N2
  N2 -->|浏览器状态拖累| N3
  N2 -->|难降级| N4
  N0 -->|若自己排版| N5
  N5 -->|版面分叉| N6
```

从导入关系看，拆分围绕“可复用的确定性”：`patch` 选改动，`tokens` 管词法与移动，`render` 排版，`motion` 管时间，`project` 管校验。若把职责并进渲染器，Node CLI 会被浏览器状态拖累，分享版也难只靠删除一个 metadata 节点降级；若每个导出器自己排版，SVG、PNG 和 GIF 的版面会分叉。

| 子系统 | 组件 | 主要功能 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 编译器核心 | 补丁编译 | 解析补丁、比较两段文本、约束 hunk 边界 | CLI、浏览器、工程编解码 | patch 或两段文本 → `Hunk[]` | 无，纯函数 | `src/patch.js`：`parsePatch`、`compare`、`toPatch` |
| 编译器核心 | 词法与匹配 | 高亮 token、测量显示宽度、匹配移动项、消除交叉 | 场景布局 | 行文本 + 文件名 → token、宽度、匹配对 | 无 | `src/tokens.js`：`tokenize`、`cells`、`matchTokens`、`avoidCrossings` |
| 编译器核心 | 场景布局 | 校验限制、排版、生成 Scene 与 SVG | CLI、浏览器、播放器、栅格导出 | `Hunk` + options → `Scene` 或 SVG | Scene 创建后不修改 | `src/render.js`：`prepare`、`layers`、`createScene`、`renderSVG` |
| 编译器核心 | 时间轨道 | CSS 关键帧、静态帧插值、播放器时钟 | 场景渲染、播放器 | duration 或 progress → CSS 或 SVG 节点 | 无 | `src/motion.js`：`tracks`、`pose`、`styleSheet`、`animate` |
| 编译器核心 | 工程编解码 | 嵌入和读取项目、生成编辑链接、校验选项 | CLI、浏览器、URL | `Hunk` 或 SVG 或 URL → `Project` | 文件、URL、浏览器设置 | `src/project.js`：`metadata`、`readProject`、`editLink`、`normalizeOptions` |
| 交互与分发 | 命令行 | 解析输入、选择 hunk、保护输出文件、提示隐私风险 | 用户或脚本 | 参数、stdin、文件 → SVG、链接、文件 | 输出文件 | `bin/difftape.js`：`main` |
| 交互与分发 | 浏览器工作台 | 编辑、导入、预览、导出、撤销 | 用户 | 粘贴、文件、链接 → 预览、下载 | `hunks`、`selection`、`scene`、`settings` | `studio/app.js`、`studio/editor.js`、`studio/player.js` |
| 交互与分发 | 栅格导出与离线打包 | SVG 转 PNG/GIF、生成单文件编辑器与示例 | 用户、构建者 | Scene 或源码 → PNG、GIF、`docs/index.html` | 浏览器 Blob、构建产物 | `studio/raster.js`、`scripts/build.js` |

```mermaid
flowchart TD
  accTitle: 改动如何变成渲染结果
  N0["改动"]
  N1["hunk"]
  N2["Scene"]
  N3["GIF"]
  N4["静态帧"]
  N0 -->|收敛成hunk| N1
  N1 -->|冻结成Scene| N2
  N2 -->|按模式渲染| N3
  N2 -->|按模式渲染| N4
```

核心 API 只有三步：先把一段改动收敛成 hunk，再冻结成 Scene，最后按模式渲染。下面的 `share` 不含工程数据，`scene` 仍可继续用于 GIF 或静态帧。

```js
import { compare, createScene, renderSVG } from 'difftape'

// 示例节选：取 parallel 例子的两行，一次只把一段改动交给 createScene
const [hunk] = compare(
  'const user = await getUser(id)\nconst posts = await getPosts(id)',
  'const [user, posts] = await Promise.all([getUser(id), getPosts(id)])',
  { name: 'src/profile.ts' },
)
const scene = createScene(hunk, { background: 'lagoon', duration: 4 })
const share = renderSVG(scene, { editable: false }) // 无 metadata 的动画 SVG
```

## 核心组件逐一拆解

### 子系统一：编译器核心

这一层没有 DOM、没有网络、没有全局状态；输出是确定性的 Scene 或字符串。阅读时把每个组件当成“输入校验 + 纯变换”，真正需要盯住的是错误边界。

#### 1. 补丁编译：先确定“只讲哪一个改动”

`parsePatch` 把 Git 或普通统一 diff 变成 `Hunk`，`compare` 把前后两段文本变成同样结构的 hunk，`toPatch` 再把单个 hunk 写回规范补丁。它解决的是“把文本改动变成可选择的、坐标可靠的单元”，而不是直接生成动画。

```mermaid
flowchart TD
  accTitle: 补丁与两段文本如何汇合为 hunk 列表
  A([输入补丁或两段文本]):::entry --> B{来源}:::core
  B -->|补丁| C[[校验 hunk 行数]]:::core
  B -->|两段文本| D[[裁剪公共前后缀]]:::core
  D --> E[[有界 LCS]]:::core
  C --> F{是否存在文本改动}:::warn
  E --> F
  F -->|否| X([拒绝并提示]):::danger
  F -->|是| G[(Hunk 列表)]:::store
```

`parsePatch` 按 `@@` 里的旧/新行数逐行核对：`+` 只计入新侧，`-` 只计入旧侧，空格两侧都计入；任一侧计数不符或最后多出代码行都会报错，这样 hunk 坐标不会在布局前漂移。`compare` 先剪掉相同头尾，只对中间段建 LCS 表，再按 `context` 切出多个可选 hunk。

补丁路径把“计数不符”视为输入损坏，两段文本路径还可能因中间段过大而拒绝。这里没有共享状态；失败由调用方处理，不留下半成品 Scene。

| 用法 | 入口 | 输入 | 输出 | 典型失败 |
| --- | --- | --- | --- | --- |
| 解析 Git 补丁 | `parsePatch(text)` | 统一 diff 或裸 hunk | `Hunk[]` | `@@` 行数不符、缺少前导空格、无文本改动 |
| 比较两段代码 | `compare(before, after, { name, context })` | 两段 UTF-8 文本 | `Hunk[]` | 无改动、上下文越界、LCS 表超限 |
| 回写单个片段 | `toPatch(hunk)` | 一个 `Hunk` | 规范补丁字符串 | 文件名含非法控制字符 |

`src/patch.js` 的 `compare`（第 184–217 行，节选；注释为讲解补充）：

```js
// 只从有改动的行起算窗口；纯上下文行不单独生成 hunk
for (let i = 0; i < rows.length; i++) {
  if (rows[i][0] === ' ') continue
  const start = Math.max(i - context, 0)
  let end = i + context + 1
  // 相邻改动的上下文若接触，就合并成一个可选 hunk
  for (let j = i + 1; j < rows.length && j <= end + context; j++) {
    if (rows[j][0] !== ' ') end = j + context + 1
  }
  while (cursor < start) {
    // 推进旧/新行游标，保证 hunk 的 oldStart/newStart 是真实行号
    if (rows[cursor][0] !== '+') old++
    if (rows[cursor][0] !== '-') next++
    cursor++
  }
  const part = rows.slice(start, end)
  hunks.push({
    name: file,
    oldStart: old + Number(part.some((x) => x[0] !== '+')),
    newStart: next + Number(part.some((x) => x[0] !== '-')),
    rows: part,
  })
  i = end - 1
}
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 先定边界，再算差异：补丁路径做严格语法校验，文本路径做有界 LCS；两条路径汇合到同一个只含统一行前缀的 `Hunk`。 |
| 必须保持的不变量 | 每个 hunk 的 `rows` 能精确还原旧侧和新侧；`parsePatch(toPatch(h))` 往返后行号与行内容不变；不同 hunk 不合并。 |
| 可迁移实践 | 当输入来自外部 diff 或用户粘贴时，先验证 hunk 计数和坐标，再进入可视化。适用条件是“一个片段只展示一处改动”；代价是多一次解析和往返校验，简单替代是只接受 git diff 而放弃两段文本比较；最小契约是保留原始行前缀与两侧起始行号；边界测试是“一处文件里有两处分开的修改，期望得到两个 hunk，且只导出第二个时输出不含第一处内容”。 |
| 防住的故障 | 错误行数导致的错位高亮；多个 hunk 混合后分享 SVG 泄漏其他改动；LCS 表在长文本上耗尽内存。 |

#### 2. 词法与匹配：几何先于动画

`tokens.js` 不下载语法包，也不执行代码。它用一个小型词法正则切分 token、计算显示列宽和角色，再为两侧同文本 token 建立移动配对。它解决的是“代码如何被切分、测量，哪些词应该移动”。

```mermaid
flowchart TD
  accTitle: 代码行如何变成可布局的 token 流
  A([代码行与文件名]):::entry --> B[[词法切分]]:::core
  B --> C[[测量字素宽度]]:::core
  C --> D[(token 与列宽)]:::store
  D --> E[[匹配可移动 token]]:::core
  E --> F[(移动与淡入淡出)]:::store
```

词法阶段用文件扩展名决定 `#` 或 `--` 是否开启行注释，遇到注释起点就把剩余整行收成一个 `comment` token，避免注释里的关键字被染色。宽度阶段不能用 JavaScript 字符串长度：`南京👋` 在等宽字体里不是 4 列，`e` 加组合重音符也不是 2 列。`cells` 用 `Intl.Segmenter` 按字素切分，宽字符按 2 列，其余按 1 列；制表符按 4 列停靠推进。

token 只生成 `role`、`col`、`length` 和文本，不决定轨迹。`matchTokens` 只在同一个 `block` 内配对，未配对的旧/新 token 分别变成 `exit`/`enter`；配对结果是纯数据，布局器不改写它。

| 用法 | 触发 | 输入 | 输出 | 失败或边界 |
| --- | --- | --- | --- | --- |
| 着色与 token 化 | `createScene` 调 `tokenize(row, hunk.name)` | 单行文本、文件名 | token 数组、行宽 | 过宽/过长在 `prepare` 拒绝；控制字符在 `checkText` 拒绝 |
| 显示宽度测量 | `cells`、`shorten`、`prepare` | 任意 Unicode 文本、列宽上限 | 显示列数或截断标签 | emoji 序列、组合字符、CJK 宽字符 |
| 移动配对 | `layers` 调 `matchTokens` | 旧 token 列表、新 token 列表 | `[旧, 新]` 配对及未配对项 | 跨上下文块不移动；路径冲突改淡入淡出 |

`src/tokens.js` 的 `cells` 与 `tokenize` 注释分支（节选；注释为讲解补充）：

```js
// ASCII 快路径：没有制表符、CJK 或 emoji 时，字符数就是列数
export function cells(text) {
  if (/^[\x20-\x7e]*$/.test(text)) return text.length
  let size = 0
  for (const { segment } of segmenter.segment(text))
    size += wide.test(segment) ? 2 : 1 // CJK 与 emoji 按两列
  return size
}
// 命中注释起点后，把剩余整行作为一个 comment token
if (
  (word === '//' && !hash && !sql) ||
  word === '/*' ||
  (word === '#' && (hash || (!file.includes('.') && !css))) ||
  (word === '--' && sql)
) {
  const rest = text.slice(match.index).replaceAll('\t', '    ')
  const length = cells(rest)
  tokens.push({ text: rest, col, length, role: 'comment' })
  col += length
  break
}
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 把“文本长度”换成“显示列宽”，把“语法高亮”做成有限词法，把“移动”做成只在同块内发生的纯配对。 |
| 必须保持的不变量 | 所有可见字符都落在 `160` 列以内；每个 token 的 `col + length` 不越界；旧侧与新侧的 token 各自在配对结果中出现一次。 |
| 可迁移实践 | 只要输出依赖等宽排版，就应先用字素和东亚宽度计算列坐标，再用列坐标布局。适用条件是“等宽代码、少量语言、无完整语法树”；代价是复杂语法可能着色不准，简单替代是只做纯文本着色；最小契约是“输入字符串 → 稳定列宽”，边界测试是 `南京👋` 为 6 列、家庭 emoji 为 2 列、`ab\tcd` 的宽度按 4 列制表位计算。 |
| 防住的故障 | 用 UTF-16 长度排版导致的错位；CJK 与 emoji 超出画面；注释里的关键字被误染色；重复 token 被重复使用。 |

#### 3. 场景布局：把 hunk 固定成可复用的 Scene

`prepare` 校验行数、列宽和 token 总量，`layers` 把 token 放到具体坐标并分配 `exit`、`enter`、`move` 轨道，`createScene` 输出一个可以反复渲染的 Scene。它解决的是“同一份改动只布局一次，之后所有输出都基于同一组节点”，避免播放器、SVG、PNG 各自计算出一套版面。

```mermaid
flowchart TD
  accTitle: 一个 hunk 如何变成不可变的 Scene
  A([Hunk 与选项]):::entry --> B{限制校验}:::core
  B -->|失败| X([拒绝并提示]):::danger
  B -->|通过| C[[词法化与排版]]:::core
  C --> D[[匹配并分层]]:::core
  D --> E[(Scene 节点)]:::store
  E --> F[[renderSVG]]:::core
  F --> G([动画或静态 SVG]):::ok
```

`prepare` 先按 `rows` 前缀统计两侧行数，再逐行 `tokenize`，把任一侧超过 36 行、任一行超过 160 列、总 token 超过 1600 的情况挡在布局前。`layers` 给每一行算旧侧/新侧行号，较短一侧垂直居中；数字、行底色和 `+/-` 标记是装饰节点，正文 token 是字节点，最后拼成 Scene 的 `nodes`。

Scene 返回后不再修改；改时长或主题时必须重新 `createScene`。`player` 是工作台内部选项，公开类型只暴露 `progress` 与 `editable`，外部调用不能依赖这个开关。

| 用法 | 触发 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 创建动态场景 | `createScene(hunk, settings)` | 一个 `Hunk`、部分选项 | 完整 Scene，含背景和节点 | 超过行数/列宽/token、非法行、未知主题均抛错 |
| 可编辑动画 SVG | `renderSVG(scene)` | Scene | 含 CSS、`<metadata>`、完整节点 | 非布尔 `editable` 抛错 |
| 分享或静态 SVG | `renderSVG(scene, { editable: false })` 或 `{ progress }` | Scene | 无工程数据的动画或单帧 | 进度越界、非数字抛错 |
| 预览播放器 | `renderSVG(scene, { player: true })` | Scene | 暂停态 CSS，供 `getAnimations` 驱动 | 不写工程数据；这是内部选项，未出现在公开类型声明中 |

`src/render.js` 的 `createScene`（第 175–205 行，节选；注释为讲解补充）：

```js
export function createScene(input, settings = {}) {
  const options = normalizeOptions(settings)
  if (!input || !Array.isArray(input.rows) || input.rows.length > LIMITS.lines * 2)
    throw new Error('Select a hunk of at most 36 lines per frame.')
  if (input.rows.some((row) => typeof row !== 'string' || !/^[ +\-][^\r\n]*$/.test(row)))
    throw new Error('Invalid patch row.')
  const patch = toPatch(input)
  checkText(patch) // 控制字符和方向覆盖在排版前拒绝
  const [hunk] = parsePatch(patch) // 单一 hunk 是 Scene 的硬边界
  const info = prepare(hunk) // 行数、列宽、token 预算在这里一次性校验
  const pad = options.padding
  const palette = themes[options.theme]
  const digits = String(
    Math.max(hunk.oldStart + info.before - 1, hunk.newStart + info.after - 1),
  ).length
  const left = options.numbers ? 72 + 11 * Math.max(0, digits - 2) : options.highlight ? 44 : 32
  const w = Math.max(678, Math.ceil(left + info.width * CELL + 35))
  const h = BAR + 54 + Math.max(3, info.length) * STEP
  const layout = { w, h, x: pad + left, pad, width: w + 2 * pad, height: h + 2 * pad }
  const label = shorten(hunk.name, Math.floor((w - 300) / 10.8))
  return {
    width: layout.width, height: layout.height, options, hunk, label,
    base: backdrop(layout, options, palette, label),
    nodes: layers(hunk, info, layout, options, palette),
  }
}
```

`src/render.js` 的 `renderSVG`（第 208–225 行，节选；注释为讲解补充）：

```js
export function renderSVG(scene, { progress, player = false, editable = true } = {}) {
  const { width, height, hunk, options, base, nodes } = scene
  if (typeof editable !== 'boolean') throw new Error('Expected a boolean for editable.')
  const still = progress !== undefined
  if (still && (!Number.isFinite(progress) || progress < 0 || progress > 1))
    throw new Error('Progress must be between 0 and 1.')
  const { added, removed } = counts(hunk)
  // 分享版标题只能用画面上已经截断的 label，避免泄漏未显示的长路径
  const title = `${editable ? hunk.name : scene.label} · ${removed} removed, ${added} added`
  const meta = editable && !still && !player ? metadata(hunk, options) : ''
  const css = still ? '' : `<style>${styleSheet(options.duration, player)}</style>`
  const body = nodes.map((node) => animate(node, still ? progress * 100 : undefined)).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, Liberation Mono, monospace" font-size="${FONT}" font-variant-ligatures="none" xml:space="preserve">
<title>${escapeXml(title)}</title>${meta}${css}
${base}
${body}
</svg>`
}
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 校验一次、布局一次、复用多次；所有导出器都从不可变 Scene 取节点，不重新分词或排版。 |
| 必须保持的不变量 | `createScene` 失败时不产生可用 Scene；分享版不含 `<metadata>`；静态图只含当前进度可见的节点；标题中的路径不能比画面显示得更完整。 |
| 可迁移实践 | 需要同时输出多种格式时，先定义一个与渲染器无关的中间 Scene，再让各导出器只消费 Scene。适用条件是输出共享同一版面；代价是 Scene 可能比直接渲染更占内存，简单替代是每种格式各写一次布局；最小契约是“Scene → 字符串”不依赖 DOM；边界测试是“同一 Scene 在分享模式下移除 metadata，但 `readProject` 必须抛错，且静态 65% 帧只出现新 token”。 |
| 防住的故障 | 播放器、SVG、PNG 行宽不一致；分享版泄漏未显示路径；静态图残留删除 token；无效设置进入布局后才失败。 |

#### 4. 时间轨道：一套阶段，三种驱动方式

`motion.js` 定义 `exit`、`enter`、`move` 三条轨道，每条轨道是 `[百分比, 透明度, 位移倍率, 下一段缓动]` 的停靠点。它解决的是“CSS 动画、预览拖动和 GIF 静帧必须表现同一件事”，而不是分别为三种输出写三套时间逻辑。

```mermaid
flowchart TD
  accTitle: 一个场景如何产生三种时间驱动
  A([Scene 节点]):::entry --> B{输出路径}:::core
  B -->|动画 SVG| C[[styleSheet 与 animate]]:::core
  B -->|预览播放| D[[暂停 CSS 与时钟]]:::core
  B -->|静态帧| E[[pose 插值]]:::core
  C --> F[(同一组关键帧)]:::store
  D --> F
  E --> F
  F --> G([CSS 或 SVG 帧]):::ok
```

`styleSheet` 把停靠点转成 `@keyframes`，默认包在 `@media(prefers-reduced-motion:no-preference)` 里；`player` 模式不包媒体查询，而是给动画加 `paused`，让播放器通过 `getAnimations` 设置 `currentTime`。`animate` 在动态模式下输出带 CSS 变量位移的 `<g>`，在静态模式下调用 `pose` 计算透明度和位移并内联。

这层没有持久状态，`pose` 是纯函数；播放器只改 CSS 动画的 `currentTime`。浏览器不支持动画或启用减少动态时，`.dt-exit{opacity:0}` 让旧节点隐藏，`getAnimations` 为空则回退到静态进度帧。

| 用法 | 触发 | 输入 | 输出或副作用 | 边界 |
| --- | --- | --- | --- | --- |
| 动图 SVG | `renderSVG` 无 `progress` | Scene 的 `duration` | 带关键帧的 CSS，循环播放 | 减少动态或静态阅读器只看到终态 |
| 预览拖动 | 播放器 `seek`、`toggle` | 归一化进度 0–1 | 改写动画 `currentTime` | 无动画对象时静态重绘 |
| 静态帧 | `renderSVG` 带 `progress` | 0–1 进度 | 无 CSS 的单帧 SVG | 65% 代表完成态，100% 回到起点 |

`src/motion.js` 的 `styleSheet`（第 50–66 行，节选；注释为讲解补充）：

```js
export function styleSheet(seconds, player = false) {
  let css = '.dt-exit{opacity:0}'
  let motion = ''
  for (const [key, stops] of Object.entries(tracks)) {
    const frames = stops
      .map(([time, alpha, offset, curve = 'smooth']) => {
        const move = offset ? 'translate(var(--x),var(--y))' : 'translate(0,0)'
        const easing = `cubic-bezier(.33333,${curves[curve][0]},.66667,${curves[curve][1]})`
        // 关键帧只描述阶段；实际像素位移来自节点的 --x/--y
        return `${time}%{opacity:${alpha};transform:${move};animation-timing-function:${easing}}`
      })
      .join('')
    motion += `@keyframes dt-${key}{${frames}}.dt-${key}{animation:dt-${key} ${seconds}s infinite${player ? ' paused' : ''}}`
  }
  if (player) return css + motion
  // 非动画 SVG 阅读器与减少动态用户默认落在完成态
  return css + `@media(prefers-reduced-motion:no-preference){${motion}}`
}
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 用一张静态停靠点表同时生成 CSS 和 JS 插值；CSS 负责常规播放，JS 负责拖动、静帧和 GIF。 |
| 必须保持的不变量 | 每条轨道在 0% 与 100% 的透明度、位移倍率相同；`pose` 在任意百分比都返回 0–1 的透明度和位移倍率；同一节点在 CSS 与静态帧中终点一致。 |
| 可迁移实践 | 有多个播放器或多格式导出时，把时间语义抽成数据表，而不是散落在 CSS 和 JS 里。适用条件是“阶段数量少、缓动可枚举”；代价是新轨道要同时兼容 CSS 和 JS 两套求值，简单替代是只做 CSS 而放弃拖动；最小契约是“停靠点对两端闭环”；边界测试是“`pose(track, 0)` 等于 `pose(track, 100)`，65% 时 `exit` 已隐藏、`enter` 可见、`move` 已到终点”。 |
| 防住的故障 | 循环边界突然倒放；拖动时位置正确但透明度错误；GIF 与 SVG 的停顿点不同；减少动态用户停在空帧。 |

#### 5. 工程编解码：把 Scene 变成可回读的数据

`project.js` 管三条进出路径：把 `patch` 和 `options` 嵌进 SVG 的 `<metadata id="difftape-v1">`，把同样数据编进 URL 的 `#edit=` 片段，再从两处读回校验。这样没有后端也能保存和继续编辑，不可信 SVG 被限制在数据层。

```mermaid
flowchart TD
  accTitle: 同一个 Scene 的三种可携带形态
  A([Scene]):::entry --> B{导出形态}:::core
  B -->|可编辑| C[(metadata 工程数据)]:::store
  B -->|分享| D[(仅动画节点)]:::store
  B -->|链接| E[(URL 片段)]:::store
  C --> F([可回读工程]):::ok
  D --> G([只读动画 SVG]):::ok
  E --> H([可回读链接]):::ok
```

可编辑 SVG 用 `metadata(hunk, options)` 把 `{ patch, options }` 序列化成 JSON 并做 XML 转义；分享版只删除 metadata，不删除节点，动画和两版代码仍可见。编辑链接用同样的 JSON，只做无填充 base64url、不压缩；超过 5600 字节就要求改用可编辑 SVG。

状态归属明确：文件或 URL 持有工程数据，浏览器只持有解出的 `Project` 与 Scene。读取失败时调用方不修改原文件或当前草稿；`normalizeOptions` 用 `Object.hasOwn` 和值域检查挡住 `constructor`、非法背景与非布尔开关。

| 用法 | 入口 | 输入 | 输出 | 失败或副作用 |
| --- | --- | --- | --- | --- |
| 嵌入可编辑工程 | `metadata(hunk, options)` | 一个 hunk、已校验选项 | `<metadata>` 字符串 | 只负责序列化，校验由调用方前置完成 |
| 生成编辑链接 | `editLink(scene)` | Scene | 指向 `#edit=` 的编辑 URL | 超过 5600 字节抛错；URL 可能留在浏览器历史 |
| 读回 SVG | `readProject(source)` | SVG 文本 | `{ patch, options }` | 找不到标签、补丁不唯一、选项非法均抛错 |
| 解析链接 | `fromFragment(hash)` | `#edit=...` | `{ patch, options }` | 格式、长度、base64、UTF-8、补丁任一失败都拒绝 |

`src/project.js` 的 `metadata` 与 `editLink`（第 33–53 行，节选；注释为讲解补充）：

```js
export function metadata(hunk, options) {
  const json = JSON.stringify({ patch: toPatch(hunk), options })
  // 工程数据是文本里的文本；XML 实体必须转义，不能直接拼标签
  return `<metadata id="difftape-v1">${escapeXml(json)}</metadata>`
}

export function editLink({ hunk, options }) {
  const data = JSON.stringify({ patch: toPatch(hunk), options: normalizeOptions(options) })
  const bytes = new TextEncoder().encode(data)
  if (bytes.length > maxLinkBytes)
    throw new Error('This edit is too large for a link. Use an editable SVG to keep the project.')
  // 无填充 base64url：避免 +、/、= 破坏 URL 片段
  const str = btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  return playground + '#edit=' + str
}
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 把可编辑性做成“文件内嵌数据”，不依赖本地存储或服务端；分享版通过删除数据节点降级。 |
| 必须保持的不变量 | 可编辑 SVG 与链接往返后 `patch` 是规范化的单个 hunk、`options` 通过白名单；分享版无 `<metadata>` 且无法 `readProject`；链接长度在 5600 字节内。 |
| 可迁移实践 | 需要在离线文件中携带状态时，把状态放进一个可识别、带版本、可校验的文本节点，并让读取端只信校验后的数据。适用条件是“状态小、需要单文件携带”；代价是数据会随文件复制、可被查看，简单替代是导出纯数据文件再另存工程；最小契约是“版本标签 + 大小上限 + 白名单字段”；边界测试是“把 `<script>` 拼在 metadata 外，仍只读出原工程且不执行；把 background 改成 `url(fake)`，读取必须因未知背景而失败”。 |
| 防住的故障 | 分享版仍可读回完整工程；链接过长被截断后打开错误片段；导入伪造 SVG 时执行脚本；未知选项绕过主题白名单。 |

#### 接口与类型：模块依赖和运行时校验各管什么

关键数据对象只有四类：`Hunk` 保存一个改动的统一行，`Project` 保存可携带的补丁字符串和选项，`Scene` 保存布局后的不可变节点，`RenderOptions` 约束主题、时长等设置。它们的关系决定了哪些约束能在类型层表达，哪些必须留到运行时。

```mermaid
classDiagram
  accTitle: Hunk、Project、Scene 与选项的数据关系
  direction TB
  class Hunk {
    +string name
    +number oldStart
    +number newStart
    +string[] rows
  }
  class RenderOptions {
    +string theme
    +number duration
    +boolean numbers
  }
  class Project {
    +string patch
    +RenderOptions options
  }
  class Scene {
    +number width
    +number height
    +Hunk hunk
    +RenderOptions options
  }
  Project ..> Hunk : 补丁经解析还原
  Project ..> RenderOptions : 保存设置
  Scene *-- Hunk : 冻结当前片段
  Scene *-- RenderOptions : 冻结渲染设置
```

`Project` 里只有补丁文本而不是 `Hunk`，因为保存格式要能跨版本阅读，读回时由 `parsePatch` 重建 `Hunk`；`Scene` 直接持有 `Hunk` 和 `RenderOptions`，因为它是内存中的布局结果，不再经过文本往返。`src/index.d.ts` 用 `readonly` 标出 `Scene` 的公开字段，但 `readonly` 只在编译期有效，实际运行时的不可变性靠 `createScene` 不再修改已返回对象来维持。

`src/index.d.ts` 的公开类型节选：

```ts
export interface Hunk {
  name: string
  oldStart: number
  newStart: number
  rows: string[]
}
export interface RenderOptions {
  theme: 'night' | 'paper' | 'ocean'
  background: 'sunset' | 'alpine' | 'iris' | 'lagoon' | 'graphite' | 'grid' | 'clear'
  duration: number
  padding: number
  numbers: boolean
  highlight: boolean
}
export interface Project { patch: string; options: RenderOptions }
export interface Scene {
  readonly width: number
  readonly height: number
  readonly hunk: Hunk
  readonly options: Readonly<RenderOptions>
}
```

下面这张类图不虚构类，而是把 `src/*.js` 模块画成 `<<module>>`，只列影响调用关系的导出函数。箭头对应源码里的 `import` 或调用，阅读重点是：依赖方向是从外壳指向核心，核心内部再由 `render` 聚合 `patch`、`tokens`、`motion`、`project`。

```mermaid
classDiagram
  accTitle: 纯 ESM 模块的依赖方向
  direction TB
  class PatchModule {
    <<module>>
    +parsePatch()
    +compare()
    +toPatch()
  }
  class TokenModule {
    <<module>>
    +tokenize()
    +matchTokens()
  }
  class MotionModule {
    <<module>>
    +pose()
    +styleSheet()
  }
  class ProjectModule {
    <<module>>
    +readProject()
    +editLink()
  }
  class RenderModule {
    <<module>>
    +createScene()
    +renderSVG()
  }
  class CliModule {
    <<module>>
    +main()
  }
  class RasterModule {
    <<module>>
    +gif()
    +png()
  }
  RenderModule ..> PatchModule : 解析与计数
  RenderModule ..> TokenModule : 排版与匹配
  RenderModule ..> MotionModule : 关键帧
  RenderModule ..> ProjectModule : 选项与元数据
  ProjectModule ..> PatchModule : 重建补丁
  CliModule ..> RenderModule : 生成场景
  RasterModule ..> RenderModule : 逐帧渲染
```

类图中的 `PatchModule`、`TokenModule`、`MotionModule`、`ProjectModule`、`RenderModule`、`CliModule`、`RasterModule` 分别对应 `src/patch.js`、`src/tokens.js`、`src/motion.js`、`src/project.js`、`src/render.js`、`bin/difftape.js` 和 `studio/raster.js`；它们不是源码里的类，而是模块投影。

```mermaid
classDiagram
  accTitle: 渲染相关模块导入依赖
  class N0["render.js"]
  class N1["patch.js"]
  class N2["tokens.js"]
  class N3["motion.js"]
  class N4["project.js"]
  class N5["difftape.js"]
  class N6["renderSVG"]
  class N7["raster.js"]
  N0 ..> N1 : 导入
  N0 ..> N2 : 导入
  N0 ..> N3 : 导入
  N0 ..> N4 : 导入
  N5 ..> N6 : 导入
  N7 ..> N6 : 导入
```

连线对应 `src/render.js` 顶部对 `./patch.js`、`./tokens.js`、`./motion.js`、`./project.js` 的导入，`src/project.js` 对 `parsePatch` 的导入，`bin/difftape.js` 对 `createScene`、`renderSVG` 的导入，以及 `studio/raster.js` 对 `renderSVG` 的导入。

**类型声明**只约束调用形状，不会在运行时检查 `theme` 是否为 `constructor`、`rows` 是否多一行、`padding` 是否为整数。`normalizeOptions`、`createScene`、`parseProject` 与 `checkText` 负责这些检查。

| 约束 | 公开类型或接口承诺 | 运行时检查 | 结果 |
| --- | --- | --- | --- |
| Hunk 形状 | `Hunk` 要求 `name`、`oldStart`、`newStart`、`rows` | `createScene` 用正则检查每行前缀和 CR/LF；`parsePatch` 检查计数 | 非统一行不会进入布局 |
| 渲染选项 | `RenderOptions` 给出主题、背景、时长、边距、布尔开关 | `normalizeOptions` 做白名单、范围、整数和布尔校验 | 非法选项在构建 Scene 前失败 |
| 单 hunk 工程 | `Project.patch` 是字符串，公开 API 不承诺 hunk 数量 | `parseProject` 要求 `parsePatch` 恰好返回一个 hunk | 分享版不能夹带其他改动 |
| Scene 只读 | `Scene` 公开字段标为 `readonly`，`base`、`nodes` 也在 Scene 对象里 | `createScene` 每次返回新对象，渲染函数只读 | 改设置必须重建，避免旧节点混入新选项 |

#### 子系统小结：编译器核心

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 分工 | `patch` 把输入收敛为单 hunk；`tokens` 把行收敛为带列宽的 token 和移动配对；`render` 只布局并冻结 Scene；`motion` 只把 Scene 映射到时间；`project` 把 Scene 往返成文件和 URL 数据。 |
| 共同保证 | 单 hunk、自包含 SVG、共享时间语义、数据化回读；任何限制被违反都在进入下一层前失败，不产生半成品。 |
| 设计理念 | 纯核心加薄外壳；确定性优先于“让渲染器知道一切”；类型给形状，运行时校验给边界。 |
| 可迁移实践 | 当一个功能既要 CLI、又要浏览器、又要导出多种格式时，先抽出无 DOM 的 `Scene` 和纯函数，再让外壳只做输入输出。适用条件是“布局可以完全由输入决定”；代价是中间结构更显式、序列化格式要维护，简单替代是每个入口直接调用渲染库；最小契约是“Scene 不含 DOM、节点不含运行时状态”；边界测试是“同一 Hunk 经 CLI、浏览器 API、可编辑 SVG 回读后，Scene 的宽高和节点数相同；而分享版经 `readProject` 必须失败”。 |
| 验证案例 | 仓库测试共 24 个用例，覆盖补丁往返、400 次随机两段文本重建、Unicode 宽度、移动匹配不交叉、主题/背景确定性、分享版无 metadata、XML 注入字形、资源限制、CLI 独占写入与 GIF 帧调度；这些测试在 `node --test` 下全部通过。 |

### 子系统二：交互与分发

这一层把同一个纯核心接到不同入口：CLI 负责批处理与文件安全，浏览器工作台负责交互状态与本地隐私，栅格导出与构建负责 GIF/PNG 和离线单文件。它们共享核心，却不共享 UI 状态。

#### 6. 命令行：把选择、写入和隐私提示放在同一条路径

`bin/difftape.js` 是零运行时依赖的 Node 命令：它读 stdin 或文件，区分补丁、可编辑 SVG、两段源码和内置示例，按需列出/选择 hunk，最后输出 SVG、编辑链接或写文件。它让脚本和管道里的导出可复现，也让危险动作可预期。

```mermaid
flowchart TD
  accTitle: 命令行如何选择输入与输出
  A([位置参数与标准输入]):::entry --> B{两个文件}:::core
  B -->|是| C[[compare 生成 hunk]]:::core
  B -->|否| D{输入是 SVG 吗}:::core
  D -->|是| E[[readProject 还原]]:::core
  D -->|否| F[[parsePatch 解析]]:::core
  C --> G[[createScene 与渲染]]:::core
  E --> G
  F --> G
  G --> H([标准输出或文件]):::ok
```

输入先看位置参数：两个文件走 `compare`，默认上下文 3；否则读一个输入，若扩展名是 `.svg` 或内容以 `<svg` 开头，先用 `readProject` 取出 patch，再交给 `parsePatch`。多个 hunk 且无 `--hunk` 时直接拒绝，要求先 `--list`，把“单 hunk 输出”显式化。`--no-metadata` 不能和 `--link`、`--list` 同用，`--link` 不能和 `--still`、`--output` 同用。

```mermaid
flowchart TD
  accTitle: 写文件如何避免半截 SVG
  N0["输出阶段"]
  N1["完整 SVG 字符串"]
  N2["异步写文件"]
  N3["已存在文件"]
  N4["--force"]
  N5["EEXIST"]
  N6["无半截 SVG"]
  N0 -->|构造完整字符串| N1
  N1 -->|异步写入| N2
  N2 -->|flag wx 检查| N3
  N3 -->|返回 EEXIST| N5
  N3 -->|指定 --force| N4
  N4 -->|覆盖目标文件| N2
  N2 -->|失败也无半截| N6
```

输出阶段先把完整 SVG 字符串构造出来，再异步写文件；`flag: 'wx'` 让已存在的文件返回 `EEXIST`，`--force` 才改成覆盖。因此无效参数、非法输入或写失败都不会留下半截 SVG。交互式终端下，非静态导出会在 stderr 提醒“文件包含删除行和路径”；这个提示只影响体验，不改变输出，加不加由调用方决定。

| 用法 | 触发条件 | 输入 | 输出或副作用 | 失败 |
| --- | --- | --- | --- | --- |
| 管道补丁 | stdin 或单个 patch 文件 | 统一 diff | 默认可编辑 SVG；可 `--no-metadata` | 多个 hunk 未选、无文本改动 |
| 两段源码 | 两个位置参数 | 两个文件、可选 `--name`/`--context` | 比较后的单个 hunk SVG | 上下文越界、LCS 超限 |
| 改可编辑 SVG | 输入 `.svg` 或以 `<svg` 开头 | 上一轮保存的工程 | 套用新主题/时长后输出 | 无工程、工程非法、选项非法 |
| 链接或静态 | `--link` 或 `--still before/after` | 已选 hunk | URL 或单帧 SVG | 链接与 `--no-metadata`/文件输出冲突 |
| 写文件 | `-o FILE` | 完整 SVG | 独占创建；`--force` 覆盖 | `EEXIST` 时提示且原文件不变 |

`bin/difftape.js` 的 hunk 选择与写入（第 145–167 行，节选并省略选项合并；注释为讲解补充）：

```js
// 多个 hunk 不允许“默认全渲染”，必须显式选择
if (hunks.length > 1 && args.hunk === undefined)
  throw new Error(`Found ${hunks.length} hunks. Run --list, then select one with --hunk N.`)
const n = numeric(args.hunk ?? '1', 'hunk')
const hunk = hunks[n - 1]
if (!hunk) throw new Error(`Select a hunk from 1 to ${hunks.length}.`)
if (args.name !== undefined) hunk.name = displayName(args.name)
// ... 合并 theme/background/duration/padding 等选项
const scene = createScene(hunk, options)
if (process.stderr.isTTY && !args.still)
  console.error(editable
    ? 'DiffTape: The project includes deleted lines, context and the file path. Review before sharing.'
    : 'DiffTape: No project data. Both versions, including deleted code, remain readable.')
const svg = renderSVG(scene, { progress, editable }) + '\n'
if (!args.output || args.output === '-') return process.stdout.write(svg)
// wx 是独占创建；失败在 main 的 catch 里转成 EEXIST 提示
await writeFile(args.output, svg, { flag: args.force ? 'w' : 'wx' })
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 先解析全部参数和输入、再构造完整字符串、最后一次性写文件；多个 hunk 要求显式选择。 |
| 必须保持的不变量 | 无效参数不产生 stdout SVG；无 `--force` 时不覆盖已有文件；未选 hunk 时不偷偷渲染第一个；分享版不包含工程数据。 |
| 可迁移实践 | 给会覆盖文件的 CLI 加“显式选择 + 独占写入 + 完整构造后写”三件套。适用条件是需要脚本化和人工共用；代价是参数组合变多、需要维护帮助文本，简单替代是始终 stdout 并让 shell 重定向；最小契约是“失败不写目标路径、成功内容完整”；边界测试是“输出文件已存在时退出码为 1、原文件字节不变；加 `--force` 后才替换；多 hunk 无 `--hunk` 时 stdout 为空”。 |
| 防住的故障 | 管道重定向造成半文件；默认渲染第一个 hunk 导致分享错内容；无效参数在 stdout 留下半截 SVG；覆盖用户原稿。 |

#### 7. 浏览器工作台：本地状态与错误恢复

浏览器工作台由 `studio/editor.js`（输入与选择）、`studio/app.js`（Scene、设置、导出、对话框）和 `studio/player.js`（播放）组成。它让用户在浏览器里编辑、预览、导出，同时保持代码只在本地处理；页面的 CSP 把 `connect-src` 设为 `none`，没有上传端点。

```mermaid
flowchart TD
  accTitle: 浏览器工作台如何把输入变成可导出场景
  A([粘贴或导入]):::entry --> B[[解析并选 hunk]]:::core
  B --> C{校验是否通过}:::warn
  C -->|否| X([提示错误与修复]):::danger
  C -->|是| D[(Scene 草稿)]:::store
  D --> E([预览或暂停]):::ok
  D --> F([确认后导出工程]):::warn
  D --> G([栅格化导出]):::ok
```

编辑器分 patch 与 before/after 两种模式；输入先 `markDirty` 清空 `scene`、禁用导出，再以 100ms 或 320ms 防抖解析。成功后刷新路径、增删统计和 hunk 选择器；失败时显示错误，并只在“补丁模式、唯一 hunk、行数可重算”时提供修复按钮。

播放器不保存第二套时间状态：它把 `renderSVG(scene, { player: true })` 生成的暂停动画放进 `#screen`，用 `getAnimations` 取动画集合并改 `currentTime`；没有动画对象时直接渲染静态进度帧。

| 用法 | 触发 | 输入 | 输出或副作用 | 失败 |
| --- | --- | --- | --- | --- |
| 粘贴/编辑补丁 | 粘贴或 textarea 输入 | 统一 diff 文本 | 选中 hunk 的 Scene、预览、增删计数 | 错误区提示；可重算时提供修复 |
| 前后对比 | 切换模式或导入两文件 | 两段源码、文件名 | 调 `compare` 得到 hunk | 大比较、无改动、控制字符 |
| 打开可编辑工程 | 拖入 SVG 或打开 `#edit=` | SVG 文本或 URL 片段 | 恢复 patch、options、场景 | 无工程/格式错/超长链接 |
| 预览 | 播放、暂停、拖动、减少动态 | Scene、progress | 动效或静态回退 | 无动画对象时走静态帧 |
| 导出 | 分享 SVG、可编辑 SVG、GIF、PNG、链接、Markdown | 当前 Scene 或当前帧 | 下载、复制；可编辑导出与链接先确认 | 取消 GIF、链接过长、剪贴板失败 |

`studio/app.js` 的 Scene 状态与错误处理（第 95–121 行，节选；注释为讲解补充）：

```js
// 输入一变就作废旧 Scene 并禁用导出；这是“只能导出已成功解析内容”的闸门
function markDirty() {
  scene = null
  $('#export').disabled = true
  closeMenu()
}
function fail(error, repair = false) {
  markDirty()
  errorBox.hidden = false
  errorBox.querySelector('p').textContent = errorText(error)
  $('#repair').hidden = !repair
  viewer.load(null) // 错误时清空预览，避免旧画面被误认为新结果
  $('#dimensions').textContent = ''
  $('#expand').disabled = true
}
function render(hunk, rewind = false) {
  if (!hunk) return
  try {
    scene = createScene(hunk, settings) // 只有成功才恢复导出
    errorBox.hidden = true
    $('#export').disabled = false
    $('#expand').disabled = false
    $('#dimensions').textContent = `${scene.width} × ${scene.height}`
    viewer.load(scene, rewind)
  } catch (error) {
    fail(error)
  }
}
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 输入、Scene、预览、导出以 `scene` 是否为 null 为闸门；失败清空预览，成功才恢复导出；播放只对同一 Scene 改时间。 |
| 必须保持的不变量 | 导出永远针对当前 `scene`，不是旧草稿；导入的 SVG 只作为数据；成功重建后播放器拿到的是同一 Scene；错误不会覆盖用户输入。 |
| 可迁移实践 | 本地编辑器可以把“可导出”定义成“最近一次解析成功且输入未变”，用一个 Scene 引用作闸门，撤销时保存输入快照而不是撤销 Scene。适用条件是有解析成本和多个导出格式；代价是需要防抖、错误映射和撤销快照，简单替代是每次输入同步重建；最小契约是“输入变化立即失效旧产物”；边界测试是“先成功生成 Scene，再改坏 `@@` 计数，导出按钮必须禁用且预览清空；点修复后恢复，输出只含修复后的 hunk”。 |
| 防住的故障 | 导出旧 Scene；错误画面上仍可下载；导入 SVG 时执行脚本；多个 hunk 选择错位；播放器与 Scene 时长不同步。 |

#### 8. 栅格导出与离线打包：把同一 Scene 变成 GIF 和单文件编辑器

```mermaid
flowchart TD
  accTitle: Scene 如何变成可分享 GIF
  N0["Scene"]
  N1["SVG"]
  N2["Image"]
  N3["Canvas"]
  N4["RGBA"]
  N5["gifenc"]
  N6["GIF"]
  N0 -->|逐帧渲染| N1
  N1 -->|加载| N2
  N2 -->|绘制到 Canvas| N3
  N3 -->|读取像素| N4
  N4 -->|编码| N5
  N5 -->|输出 GIF| N6
```

`studio/raster.js` 把 Scene 逐帧渲染成 SVG，经 `Image` 和 Canvas 变成 RGBA，再用 `gifenc` 编码；`scripts/build.js` 在构建期用 esbuild 打包编辑器、字体、图标、许可证和示例，产出 `docs/index.html`。它解决的是“宿主不支持 SVG 动画时仍能分享”和“断网也能打开编辑器”。

```mermaid
flowchart TD
  accTitle: 动画 GIF 如何从场景帧生成
  A([Scene]):::entry --> B[[按时长取样]]:::core
  B --> C[[逐帧渲染为 SVG]]:::core
  C --> D[[Canvas 转 RGBA]]:::core
  D --> E[[两态采样共享调色板]]:::core
  E --> F[[未变像素标为透明]]:::store
  F --> G[(GIF 编码器)]:::store
  G --> H([GIF 文件]):::ok
```

GIF 时间不按帧率平均分：`frameTimes` 把动画分成四段，两个“停住”的边界只保留一帧，其他段按 duration 采样；所有时间点先对齐到 GIF 的 1/100 秒刻度，再以相邻差值算延迟，因此总时长不会因每帧取整而漂移。调色板从 0% 和 65% 两个静止态共同采样，避免丢失新态的绿色文字。

`markUnchanged` 把未变像素改为透明索引，配合 `dispose: 1` 只编码变化区域；`palette` 只在第一帧写入为全局表。输出尺寸按 `min(1, 1050/width, 900/height)` 缩小，每帧让出事件循环并检查 `AbortSignal`。

| 用法 | 触发 | 输入 | 输出或副作用 | 边界 |
| --- | --- | --- | --- | --- |
| PNG | 导出当前画面 | Scene、当前 progress | 2 倍分辨率 PNG | 只含当前帧，不含工程数据 |
| GIF | 导出动画 | Scene、duration、AbortSignal | 共享调色板的循环 GIF | 最大 1050×900；取消可中断 |
| 离线编辑器 | 点“保存离线版” | 页面初始 HTML 快照 | 单个 `difftape.html` | 快照在挂载编辑器前取得，避免把用户代码带进离线包 |
| 构建产物 | `npm run build` | 源码、字体、示例、许可证 | `docs/index.html`、`assets/example.svg`、`assets/after.svg` | 需要开发依赖，CLI 本身不需要 |

`studio/raster.js` 的 `frameTimes` 与 `markUnchanged`（第 49–93 行，节选；注释为讲解补充）：

```js
export function frameTimes(duration) {
  const ticks = Math.round(duration * 100) // 先对齐到 GIF 的 1/100 秒
  const times = []
  for (const [start, end] of [[0, 0.22], [0.22, 0.52], [0.52, 0.86], [0.86, 1]]) {
    // 0 和 0.52 是“停住”的边界，只放一帧；其他段按比例采样
    const count = start === 0 || start === 0.52
      ? 1
      : Math.max(2, Math.round((end - start) * Math.min(duration, 7) * 20))
    for (let i = 0; i < count; i++)
      times.push(Math.round((start + ((end - start) * i) / count) * ticks))
  }
  // 相邻绝对刻度的差值才是 delay，避免每帧独立取整累积误差
  return times.map((t, i) => ({ progress: t / ticks, delay: ((times[i + 1] ?? ticks) - t) * 10 }))
}

export function markUnchanged(indexed, previous, transparent) {
  for (let p = 0; p < indexed.length; p++) {
    if (previous[p] === indexed[p]) indexed[p] = transparent // 没变就让上一帧继续显示
    else previous[p] = indexed[p] // 变了才更新比较基准
  }
}
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 先预算时间刻度，再逐帧渲染；全局调色板 + 透明差分 + 可取消循环。 |
| 必须保持的不变量 | 所有帧延迟之和等于 `round(duration*100)*10` 毫秒；每帧延迟是 10ms 的整数倍且至少 20ms；相同像素不重复编码；取消后不返回半截 GIF。 |
| 可迁移实践 | 做动图导出时，把“绝对时间刻度”而不是“每帧 delay”作为采样源，并在开始前建立跨帧一致的颜色表。适用条件是变化区域少、颜色数少；代价是全局调色板可能牺牲少量色彩，简单替代是每帧自带调色板但容易闪烁；最小契约是“总时长守恒 + 调色板稳定 + 可中止”；边界测试是“2 秒到 15 秒每个 duration 的帧延迟求和等于 duration×1000ms，且第一帧和 0.52 附近各有一帧长停顿”。 |
| 防住的故障 | GIF 比 SVG 短/长；逐帧量化造成闪烁；透明差分把静态像素擦掉；取消后仍下载文件；离线包把编辑中的私密代码一起打包。 |

#### 子系统小结：交互与分发

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 分工 | CLI 负责无交互的输入选择、独占写入和管道；浏览器负责草稿状态、预览和多种导出；栅格/构建负责把同一 Scene 变成宿主可接收的格式与离线包。 |
| 共同保证 | 所有入口最终都落到 `createScene` 和 `renderSVG`；所有文件输出都来自完整构造后的数据；浏览器不依赖网络；错误不污染已有文件或当前草稿。 |
| 设计理念 | 外壳可以不同，核心只有一份；把“危险动作”显式化——多 hunk 要选、覆盖要 `--force`、可编辑导出与链接要确认、取消要可中断。 |
| 可迁移实践 | 把“输入适配、核心转换、输出适配”三层分开，并让每个外壳只做自己擅长的错误恢复。适用条件是同一功能要服务 CLI 和浏览器；代价是入口代码和错误映射要重复维护，简单替代是只保留一种入口；最小契约是“所有入口对同一输入得到同一 Scene”；边界测试是“同一补丁经 CLI、浏览器 API 和可编辑 SVG 回读，生成 SVG 的宽高与 token 文本一致；调用 `readProject` 时，只有可编辑版能还原工程”。 |
| 验证案例 | `test/cli.test.js` 验证 stdin 与 demo 输出一致、多 hunk 必须选择、`--no-metadata` 同时保留两版文本、已存在文件不被覆盖；`test/raster.test.js` 验证 GIF 帧调度总时长与差分重建；`test/links.test.js` 验证链接往返和超限拒绝。 |

## 核心运行链路

### 链路一：浏览器里把 parallel 补丁变成预览

```mermaid
flowchart TD
  accTitle: 补丁如何进入或清空预览
  N0["粘贴补丁"]
  N1["解析"]
  N2["预览"]
  N3["解析失败"]
  N0 -->|提交补丁| N1
  N1 -->|解析成功| N2
  N1 -->|解析失败| N3
  N3 -->|清空预览| N2
```

先看一次“粘贴补丁 → 解析 → 预览”的成功路径，以及解析失败时预览为什么会被清空。

```mermaid
sequenceDiagram
  accTitle: 浏览器把 parallel 补丁变成预览
  actor U as 用户
  box 浏览器标签页
    participant E as 编辑器
    participant P as 补丁编译
    participant S as 场景渲染
    participant V as 预览播放器
  end
  U->>E: 粘贴 parallel 补丁
  E->>P: 防抖后 parsePatch
  alt 解析成功
    P-->>E: 返回 Hunk 列表
    E->>S: createScene
    S-->>E: 返回 Scene
    E->>V: 载入 Scene
    V-->>U: 异步播放 SVG
  else 解析失败
    P-->>E: 抛出错误
    E->>U: 显示错误并保留草稿
    Note over E: 唯一 hunk 时可重算行数
  end
```

图中解析和建场景都在浏览器主线程同步完成，只有 CSS 动画由浏览器时钟异步播放。`parse` 成功后，`refresh` 把选中 hunk 交给 `app.render`，`createScene` 要么返回新 Scene 并启用导出，要么抛错进入 `fail`；`fail` 会清空预览并禁用导出，但不会清空用户输入。失败恢复的责任在编辑器：输入还在 textarea 里，用户修正 `@@` 行数后可以继续解析。

`studio/editor.js` 的 `parse`（第 97–119 行，节选并省略选择器更新；注释为讲解补充）：

```js
function parse(preferred = 0, rewind = true) {
  clearTimeout(timer)
  try {
    hunks = pair
      ? compare(before.value, after.value, { name: name.value.trim() || 'snippet.ts' })
      : parsePatch(patch.value)
    selection = Math.min(preferred, hunks.length - 1)
    // 其余代码更新 hunk 选择器
    refresh(rewind) // 只有解析成功才更新预览和导出状态
  } catch (error) {
    hunks = []
    refresh()
    // 只有补丁模式且能唯一重算行数时，才提供“修正片段行数”
    fail(error, !pair && !!recount(patch.value))
  }
}
```

```mermaid
flowchart TD
  accTitle: 为何导出按钮不指向旧内容
  N0["补丁内容变化"]
  N1["markDirty"]
  N2["scene"]
  N3["parse"]
  N4["新 Scene"]
  N5["导出按钮"]
  N0 -->|触发| N1
  N1 -->|先置空| N2
  N2 -->|再解析| N3
  N3 -->|成功生成| N4
  N4 -->|指向新内容| N5
```

补丁内容变化后，旧 Scene 不再可信；`markDirty` 先把 `scene` 置空，`parse` 再决定能否生成新 Scene。这个顺序保证了导出按钮不会在防抖窗口里指向旧内容。`recount` 只处理“一个 hunk、没有其他 `diff --`、每一行都是 `+/-/空格`”的情况，避免在合并 diff 或多文件补丁上猜错行数。

#### 编辑器状态矩阵

状态名不是源码里的枚举，而是根据 `scene`、`errorBox`、导出按钮和 hunk 选择器归纳出来的；它对应真实可观察的界面状态。

```mermaid
stateDiagram-v2
  accTitle: 编辑器草稿的三种可观察状态
  [*] --> 草稿
  草稿 --> 已就绪: 解析成功
  草稿 --> 待修复: 解析失败
  待修复 --> 已就绪: 修正或重算
  待修复 --> 草稿: 改写输入
  已就绪 --> 草稿: 输入变更
  已就绪 --> [*]: 关闭标签页
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 草稿 | 输入变化后 `markDirty` 执行 | `scene` 为空、导出禁用；旧预览可能留到下一次解析 | 继续输入；等待防抖解析 |
| 待修复 | `parse` 抛错且 `fail` 执行 | 预览清空、错误文案显示；仅唯一 hunk 显示重算按钮 | 修改输入或点重算 |
| 已就绪 | `createScene` 成功 | 导出与放大可用；预览加载新 Scene | 预览、改设置、导出 |

### 链路二：CLI 从管道到分享版 SVG

再看同一个 `parallel` 例子经 CLI 输出分享版的路径，重点看多 hunk 与写入冲突的处理。

```mermaid
sequenceDiagram
  accTitle: CLI 从 git diff 管道到分享版 SVG
  actor U as 用户
  box 本机 Node 进程
    participant CLI as CLI
    participant P as 补丁编译
    participant S as 场景渲染
  end
  participant F as 文件系统
  U->>CLI: git diff 管道
  CLI->>P: parsePatch
  P-->>CLI: 返回 Hunk 列表
  alt 多片段未选
    CLI-->>U: 提示 list 与 hunk
  else 片段已确定
    CLI->>S: createScene 与 renderSVG
    S-->>CLI: 返回分享版 SVG
    CLI->>F: 以 wx 独占写入
    alt 文件已存在
      F-->>CLI: 返回 EEXIST
      CLI-->>U: 提示 force 且文件不变
    else 写入成功
      F-->>CLI: 完成
      CLI-->>U: 退出码为 0
    end
  end
```

解析、建场景、生成 SVG 是同步 CPU 工作，写文件是异步等待；`main` 在把完整字符串交给 `writeFile` 前不产生 stdout 或目标文件。若目标是终端，非静态导出会向 stderr 打印隐私提示；管道或重定向不打印，避免破坏机器可读输出。失败时 `exitCode` 置 1，错误由 `main().catch` 统一加 `difftape:` 前缀。

`bin/difftape.js` 的互斥参数校验（第 105–118 行，节选；注释为讲解补充）：

```js
// 三个输入模式互斥，避免“既 --demo 又给文件”时语义不清
if (files.length > 2 || (args.demo && files.length))
  throw new Error('Use a patch, two files, or --demo. See --help.')
// --context 只对两文件比较有意义，补丁已经自带上下文
if (args.context !== undefined && files.length !== 2)
  throw new Error('--context requires two source files.')
const editable = !args['no-metadata']
// 分享版没有工程数据，就不能再要求“打印列表”或“生成可编辑链接”
if (!editable && (args.link || args.list))
  throw new Error('--no-metadata cannot be combined with --link or --list.')
// 链接不落盘，也不应和文件输出或单帧模式混用
if (args.link && (args.still || args.output || args.list))
  throw new Error('--link cannot be combined with --still, --output or --list.')
```

## 关键机制与设计取舍

### 机制：单 hunk 与有界 LCS

读图目标：看清“两段文本比较”为什么在进入布局前就收敛成多个互不合并的 hunk，以及 4,000,000 这个乘积限制守住了什么。

```mermaid
flowchart TD
  accTitle: 两段文本怎样生成互不合并的 hunk
  A([两段文本]):::entry --> B[[裁剪公共前后缀]]:::core
  B --> C{中间规模合规}:::core
  C -->|否| X([拒绝并提示]):::danger
  C -->|是| D[[LCS 动态规划]]:::core
  D --> E[[回溯生成增删]]:::core
  E --> F[[按上下文切成 hunk]]:::core
  F --> G[(每个 hunk 独立)]:::store
```

`editScript` 先去掉相同头尾，只对中间段建表，因此“大文件只改中间几行”不必为整份文件付 `m*n` 的代价；`m*n > 4000000` 就直接拒绝，要求改用 `git diff`。回溯时相同行写空格，旧侧未配上的写 `-`，新侧未配上的写 `+`。

`compare` 按 `context` 把改动聚成 hunk：上下文接触则合并，距离远则分开。`parsePatch` 与 `compare` 都不合并 hunk，`createScene` 只接受一个；源码注释明确写着渲染器和可编辑导出只拿到这一个选择。

`src/patch.js` 的 `editScript`（第 143–181 行，节选；注释为讲解补充）：

```js
function editScript(a, b) {
  let start = 0
  let endA = a.length
  let endB = b.length
  // 相同的头尾不参与 LCS；大文件只改中间时这一步很关键
  while (start < endA && start < endB && a[start] === b[start]) start++
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const m = endA - start
  const n = endB - start
  if (m * n > 4000000)
    throw new Error('Large comparison. Use git diff to generate the patch first.')
  const stride = n + 1
  const lcs = new Uint32Array((m + 1) * stride) // 预算有上界，表也必须是有界数组
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      const k = i * stride + j
      lcs[k] =
        a[start + i] === b[start + j]
          ? 1 + lcs[k + stride + 1]
          : Math.max(lcs[k + 1], lcs[k + stride])
    }
  }
  // 下面按 lcs 回溯：相等写空格，否则旧侧先写减号，再写加号
  const rows = a.slice(0, start).map((x) => ' ' + x)
  let i = 0
  let j = 0
  while (i < m || j < n) {
    const k = i * stride + j
    if (i < m && j < n && a[start + i] === b[start + j]) {
      rows.push(' ' + a[start + i++])
      j++
    } else if (j === n || (i < m && lcs[k + stride] >= lcs[k + 1])) {
      rows.push('-' + a[start + i++])
    } else rows.push('+' + b[start + j++])
  }
  for (let k = endA; k < a.length; k++) rows.push(' ' + a[k])
  return rows
}
```

代价是中间段最坏仍为 `O(mn)` 时间和内存；换来的是两段文本可以直接比较，不必先调用 `git diff`。超过 4,000,000 乘积就要求改用 git diff，这是明确的退化出口。

### 机制：跨行移动匹配与交叉消除

读图目标：看清一个 token 怎样从“候选池”变成移动节点，以及为什么“路径相交”时宁可用淡出/淡入代替移动。

```mermaid
flowchart TD
  accTitle: 移动匹配如何打分并消除路径交叉
  A([旧池与新 token]):::entry --> B{是否同一改动块}:::core
  B -->|否| C[淡出或淡入]:::warn
  B -->|是| D[[按邻居与距离打分]]:::core
  D --> E[[连成等距 run]]:::core
  E --> F{是否穿过已保留 run}:::warn
  F -->|是| G[拆成淡出淡入]:::core
  F -->|否| H[[保留移动节点]]:::core
```

`matchTokens` 只配文本相同且 `block` 相同的 token；左邻相同加 5 分，右邻相同再加 5 分，连续等距加 16 分，`dx`/`dy` 分别扣 0.09/0.65。标点和运算符若无相同邻居又离得远，就不允许跨行移动；因此 `getUser(id)` 的几段会连续配对。

`avoidCrossings` 把连续等距配对合成 run，先保留固定与更长的 run；其余 run 若与已保留 run 的时间区间相交，就整组拆成“旧项退出 + 新项进入”。相交检查反解同一缓动下的 x/y 重叠，因此看的是实际路径。

`src/tokens.js` 的 `matchTokens` 评分（第 108–151 行，节选；注释为讲解补充）：

```js
for (const dest of after) {
  let best
  let score = -Infinity
  for (const src of pools.get(dest.text) ?? []) {
    if (used.has(src) || dest.block !== src.block) continue // 不跨改动块，也不重复用
    const left = dest.left === src.left && !!dest.left
    const right = dest.right === src.right && !!dest.right
    const dx = Math.abs(dest.col - src.col)
    const dy = Math.abs(dest.row - src.row)
    // 标点和运算符不能脱离邻居单独远距离移动
    if ((dest.role === 'punctuation' || dest.role === 'operator') &&
        !left && !right && (dx > 3 || dy > 0)) continue
    const [previous, target] = pairs.at(-1) ?? []
    const together = previous &&
      src.row === previous.row && dest.row === target.row &&
      src.col - previous.col === dest.col - target.col &&
      dest.col - target.col <= target.length + 1
    // 邻接关系比绝对距离更重要；连续匹配再加一次奖励
    const value = (together ? 16 : 0) + Number(left) * 5 + Number(right) * 5 - dx * 0.09 - dy * 0.65
    if (value > score) { best = src; score = value }
  }
  if (best) used.add(best)
  pairs.push([best, dest])
}
```

`src/tokens.js` 的 `avoidCrossings`（第 200–215 行，节选；注释为讲解补充）：

```js
for (const run of runs) {
  // 固定不动的 run 与更长的 run 优先保留
  if (!run.fixed && kept.some((other) => crosses(run, other))) {
    for (const pair of run.items) fade.add(pair)
  } else kept.push(run)
}
// 冲突的配对拆成“旧项退出”和“新项进入”，而不是让两项交叉
return pairs.flatMap((pair) =>
  fade.has(pair)
    ? [[pair[0], undefined], [undefined, pair[1]]]
    : [pair],
)
```

贪心匹配不是全局最优：它可能为了保住连续短语而放弃另一个更短的运动。代价是场景节点和 CSS 略多；换来的是移动路径可读、不会出现两个词叠在一起的瞬间。对大多数“局部重构”片段，这个取舍比精确全局匹配更重要。

### 机制：共享时间轨道与可降级动画

读图目标：看清一个循环里旧态、移动、新态的交接顺序，以及为什么 CSS 与静态帧不会讲出两个版本的故事。

```mermaid
stateDiagram-v2
  accTitle: 动画循环的可见性交接
  [*] --> 旧态可见
  旧态可见 --> 旧态淡出: 达到 22%
  旧态淡出 --> 移动中: 达到 29%
  移动中 --> 新态进入: 达到 44%
  新态进入 --> 新态停留: 达到 52%
  新态停留 --> 新态淡出: 达到 86%
  新态淡出 --> 隐藏重置: 达到 93%
  隐藏重置 --> 旧态可见: 达到 100%
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 旧态可见 | 0–22% | 旧 token 不透明，移动项停在旧位置 | 播放、暂停、跳转 |
| 旧态淡出 | 22–29% | 退出轨道从 1 淡到 0，位移开始放大 | 拖动时间轴 |
| 移动中 | 29–44% | 退出与进入轨道均不可见；匹配项从旧位置滑向新位置 | 暂停查看中间态 |
| 新态进入 | 44–52% | 进入轨道从 0 淡到 1，移动项到终点 | 拖动到结果附近 |
| 新态停留 | 52–86% | 新 token 与移动项完全可见 | 截图、导出 PNG |
| 新态淡出 | 86–93% | 进入与移动轨道淡出，准备循环 | 关闭循环 |
| 隐藏重置 | 93–100% | 全部隐藏，移动项在不可见时重置 | 循环回到起点 |

这张图把三条轨道压成“可见性交接”：`exit` 先走，`move` 在 29–44% 完成位移，`enter` 在 44–52% 到达，52–86% 是完整结果，93–100% 在不可见时重置。`tracks` 的停靠点与图一致；`pose` 与 CSS 使用等价的缓动，所以两条路径可以对齐。

`src/motion.js` 的 `tracks` 与 `pose`（第 1–48 行，节选；注释为讲解补充）：

```js
// 每个停靠点是 [百分比, 透明度, 位移倍率, 到下一段的缓动]
const tracks = {
  exit: [[0, 1, 0], [22, 1, 0, 'in'], [29, 0, 1], [94, 0, 1, 'out'], [100, 1, 0]],
  enter: [[0, 0, 1], [44, 0, 1, 'out'], [52, 1, 0], [86, 1, 0, 'in'], [93, 0, 1], [100, 0, 1]],
  move: [[0, 1, 1], [29, 1, 1], [44, 1, 0], [86, 1, 0, 'in'], [93, 0, 0], [94, 0, 1, 'out'], [100, 1, 1]],
}
export function pose(track, percent) {
  const stops = tracks[track]
  let index = 0
  while (index < stops.length - 2 && stops[index + 1][0] < percent) index++
  const [from, opacity, offset, curve = 'smooth'] = stops[index]
  const [to, nextOpacity, nextOffset] = stops[index + 1]
  const t = (percent - from) / (to - from)
  const [c1, c2] = curves[curve]
  // 控制点取 1/3、2/3，使贝塞尔的时间分量成为线性函数
  const fraction = 3 * (1 - t) * (1 - t) * t * c1 + 3 * (1 - t) * t * t * c2 + t * t * t
  return {
    opacity: number(opacity + (nextOpacity - opacity) * fraction),
    offset: offset + (nextOffset - offset) * fraction,
  }
}
```

这种设计让 CSS 负责常规播放，让 JS 只负责“跳到某一帧”和“没有动画对象时回退”。代价是所有轨道必须共享同一套缓动与时间语义，新增轨道时必须同时改 `tracks`、`styleSheet` 和 `pose`；换来的是播放器、静帧和 GIF 不会出现三种不同的停顿点。

### 机制：把 SVG 当数据回读

读图目标：看清一个拖入的 SVG 为什么会先被当成不可信文本，只有通过大小、标签、JSON、补丁和选项校验后才可能成为 Scene。

```mermaid
flowchart TD
  accTitle: 不可信 SVG 如何被限制在数据层
  A([拖入 SVG 文本]):::entry --> B{大小与标签检查}:::core
  B -->|失败| X([拒绝或提示无工程]):::danger
  B -->|通过| D[[只取标签内文本]]:::core
  D --> E[[反转义并解析 JSON]]:::core
  E --> F{补丁与选项校验}:::core
  F -->|失败| X
  F -->|通过| G([重建 Scene]):::ok
```

`readProject` 先检查长度不超过 2 MiB，再在文本里找 `<metadata id="difftape-v1">` 和结束标签；它不解析整个 SVG，也不创建元素。取出的 JSON 只反转义项目写入的五种实体，再 `JSON.parse`；`parseProject` 强制 `parsePatch` 恰好返回一个 hunk，并调用 `normalizeOptions` 校验选项。任何一步失败都只抛错，调用方保留原草稿。

源码注释要求把拖入的 SVG 当成文本，绝不挂载、预览或执行导入 DOM；代码没有把导入内容赋给 `innerHTML`。`readProject` 不验证外层 SVG，因此 metadata 外的 `<script>` 会被忽略，也不会执行。

`src/project.js` 的 `readProject` 与 `parseProject`（第 74–104 行，节选；注释为讲解补充）：

```js
export function readProject(source) {
  if (typeof source !== 'string' || source.length > MAX_INPUT)
    throw new Error('Expected a DiffTape SVG under 2 MiB.')
  const start = source.indexOf(tag)
  const stop = source.indexOf(end, start + tag.length)
  if (start < 0 || stop < 0)
    throw new Error('No editable project found. Open an editable DiffTape SVG. Share copies and stills cannot be reopened.')
  const entities = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }
  // 只反转义项目写入的五种实体，不尝试解析整个 SVG DOM
  const json = source
    .slice(start + tag.length, stop)
    .replace(/&(lt|gt|amp|quot|apos);/g, (_, k) => entities[k])
  return parseProject(json)
}

function parseProject(json) {
  let data
  try {
    data = JSON.parse(json)
  } catch {
    throw new Error('Invalid DiffTape project data.')
  }
  if (!data || typeof data.patch !== 'string' || typeof data.options !== 'object' || !data.options)
    throw new Error('Incomplete DiffTape project data.')
  const hunks = parsePatch(data.patch)
  if (hunks.length !== 1) throw new Error('A saved project must contain one hunk.')
  const patch = toPatch(hunks[0])
  checkText(patch)
  return { patch, options: normalizeOptions(data.options) }
}
```

代价是它不是一个通用 SVG 编辑器：外层 SVG 被忽略，导入后只保留工程数据能表达的东西；好处是导入路径极窄，攻击面集中在 JSON、补丁和选项三个解析器上。对于“把代码动画当作品工程文件”的定位，这比支持任意 SVG 更符合单文件可回读的目标。

## 实践建议与设计启示

### 接入路径与最小可运行示例

读图目标：看清从仓库到 CLI 或离线编辑器的两条最短路径，以及哪些命令需要开发依赖。

```mermaid
flowchart TD
  accTitle: 从仓库到可运行产物的两条最短路径
  A([仓库源码]):::entry --> B{使用方式}:::core
  B -->|CLI| C[[node bin/difftape.js]]:::core
  B -->|编辑器| D[[npm ci 与 build]]:::core
  C --> E([SVG 或链接]):::ok
  D --> F[(docs/index.html)]:::store
  F --> G([离线编辑器]):::ok
```

直接跑 CLI 不需要 `npm install`，因为运行时代码只用 Node 内置模块；只有构建浏览器编辑器、运行 GIF 测试时才需要 `npm ci`。下面命令覆盖内置示例、两文件比较、分享版导出和编辑器构建；示例都指向同一个 `src/profile.ts` 重构。

```bash
# 直接从仓库运行 CLI，不需要安装运行时依赖（下同）
node bin/difftape.js --demo -o demo.svg

# 比较两个源文件，保留默认 3 行上下文
node bin/difftape.js before.ts after.ts --background lagoon -o change.svg

# 从 git diff 生成不含工程数据的分享版
git diff -- src/profile.ts | node bin/difftape.js --no-metadata -o change-share.svg

# 需要 GIF/PNG 或离线编辑器时，安装开发依赖并构建
npm ci --ignore-scripts
npm run build
```

下面演示从已保存的可编辑工程恢复：`readProject` 只能读取可编辑版，分享版和静帧没有工程数据；恢复后可继续渲染或生成编辑链接。

```js
import { readFileSync } from 'node:fs'
import { parsePatch, createScene, editLink, readProject } from 'difftape'

// 读取上一轮保存的可编辑 SVG，再恢复为同一个可渲染工程
const project = readProject(readFileSync('change.svg', 'utf8'))
const scene = createScene(parsePatch(project.patch)[0], project.options)
console.log(editLink(scene)) // 仍可分享为不含服务端的编辑链接
```

### 部署边界：没有运行时服务端

读图目标：看清 CLI、浏览器标签页、构建进程各自拥有什么，以及哪些文件是唯一持久化媒介。

```mermaid
flowchart TD
  accTitle: 本地进程与文件边界
  subgraph Node[Node 20 进程]
    CLI([命令行]):::entry
  end
  subgraph Browser[浏览器标签页]
    WEB([编辑器]):::entry
    RAST[[栅格导出]]:::core
  end
  subgraph Build[构建进程]
    BLD[[单文件构建]]:::core
  end
  CORE[[纯 ESM 核心]]:::core
  FS[(本地文件)]:::store
  CLI --> CORE
  WEB --> CORE
  WEB --> RAST --> CORE
  BLD --> CORE
  CLI --> FS
  WEB --> FS
  BLD --> FS
```

命令行输出到 stdout 或本地文件，浏览器用 `download` 创建 Blob 链接，构建进程写 `docs/` 与 `assets/`；没有运行时服务器。页面 CSP 明确写了 `connect-src 'none'`、`default-src 'none'`，只允许内联样式、data/blob 图片、内联脚本和 data 字体，这让“代码仅在本机处理”可被检查。

运行边界也写在 `package.json` 与页面约束里：CLI 只要求 Node 20 及以上，构建脚本才调用 esbuild，浏览器页面没有连接权限。

以下为字段节选：

```json
{
  "name": "difftape",
  "version": "1.1.0",
  "bin": { "difftape": "./bin/difftape.js" },
  "type": "module",
  "engines": { "node": ">=20" },
  "scripts": { "build": "node scripts/build.js", "test": "node --test" }
}
```

### 选型：什么时候值得用 DiffTape

读图目标：按“要展示什么”和“宿主允许什么”两个条件选输出，而不是默认选最重的格式。

```mermaid
flowchart TD
  accTitle: 按宿主能力选择输出格式
  A([要展示代码改动]):::entry --> B{需要逐词移动吗}:::core
  B -->|否| C([静态 diff 或截图]):::ok
  B -->|是| D{宿主支持 SVG 动画吗}:::warn
  D -->|是| E([SVG 或可编辑 SVG]):::ok
  D -->|否| F{能接受 GIF 体积吗}:::warn
  F -->|是| G([GIF]):::ok
  F -->|否| H([PNG 或短视频]):::danger
```

DiffTape 最适合“单侧 36 行以内、想把移动关系讲清楚”的 README/教程场景。若只要展示结果而不关心过程，`--still after` 或 PNG 更直接；若宿主禁止 SVG 动画，GIF 是兼容性退路，但会失去可编辑性和矢量清晰度，而且 GIF 同样暴露两版代码。若改动跨多个文件或需要逐字符 AST 级别解释，单 hunk 模型会成为限制，应改用结构化 diff 工具或拆成多个片段。

### 排障：先判断失败发生在哪一层

读图目标：用可观察症状定位是补丁、动画宿主、GIF 编码还是文件写入；这张图只给检查顺序，不替代源码错误信息。

```mermaid
flowchart TD
  accTitle: 预览或导出异常的排查顺序
  A([预览或导出异常]):::entry --> B{错误发生在输入吗}:::core
  B -->|是| C[检查 hunk 头与行数]:::warn
  B -->|否| D{只有动画不播放吗}:::warn
  D -->|是| E[检查宿主与减少动态]:::warn
  D -->|否| F{导出 GIF 失败吗}:::warn
  F -->|是| G[缩片段并检查取消]:::warn
  F -->|否| H[检查写入权限或 force]:::warn
```

输入类错误通常带 `@@`、`No text changes` 或 `Over 160 columns`；先看 hunk 行数和前导空格，再看是否需要 `git diff -U1` 缩短上下文。动画类问题先确认宿主是否允许 SVG 动画；`<img>` 会禁用脚本和外部资源，但 CSS 动画能否播放取决于宿主。GIF 失败先缩小片段；编码中取消会触发 `AbortSignal`，循环退出且不下载。文件写入失败则看是否 `EEXIST`，这是 `wx` 的保护而非权限问题。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| SVG 在 `<img>` 中不能执行脚本、不能加载外链 | 输出自包含，样式与资源内联 | 若需要交互，改用受控页面或带脚本的 SVG 宿主，并重新评估安全边界 | 扫描输出中无脚本标签、`href`、外部 URL；在禁用网络的页面打开 |
| 单侧 36 行、160 列、1600 token | 在入口做预算，失败就拒绝，不进入布局 | 大文件按 hunk 拆分或懒加载，不要把限制简单放大到内存 | 边界用例分别落在限制内外，期望内成功、外报错且无半成品 |
| 一次只导出一个 hunk | 输出单位是不可分割的 Project，避免多片段泄漏 | 多片段场景要让用户显式选择或分文件导出 | 两个 hunk 的补丁只导出第二个时，输出 SVG 不含第一个 hunk 的文本 |
| 把导入 SVG 当文本 | 不挂载不可信 DOM，只解析白名单数据 | 若换到其他格式，使用独立解析器和 schema 校验 | 在 metadata 外拼接脚本或事件属性，确认不执行、不改变工程 |
| CSS 与 JS 共享关键帧 | 时间语义来自维护在同一张表中的停靠点 | 视频/WebGL 场景可保留阶段表，但要把缓动映射到目标时间轴 | 对所有轨道检查 0 与 100 等价、65% 完成态正确 |
| GIF 使用全局调色板与绝对时间刻度 | 先预算总时长，再编码差分帧 | 换 APNG/WebP 时保留时间守恒，调色板策略按格式重算 | 每个 duration 的帧延迟求和等于 duration×1000ms，差分后画面不擦除静态像素 |
| 编辑链接把状态放在 URL 片段 | 无后端、可分享，但要限制大小并提示隐私 | 生产场景改用短期存储或签名 URL，片段只放不可信提示 | 超长链接被拒绝；检查链接载荷是否包含文件名、删除行等预期外内容 |

如果场景只需要最终截图，可以简化掉 LCS、移动匹配与 GIF，只保留“限制校验 + 布局 + 静态 SVG/PNG”；如果只需要 CLI，可以去掉浏览器状态机与栅格导出，但不要去掉单 hunk 边界和 `wx` 写入保护。

## 参考来源

### 相关高星 GitHub 仓库

- [mattdesl/gifenc](https://github.com/mattdesl/gifenc)：DiffTape 的 GIF 编码依赖；帮助理解索引位图、全局调色板、帧延迟和 `dispose` 的底层约定。
- [Wilfred/difftastic](https://github.com/Wilfred/difftastic)：基于语法树的 diff 对照；用来说明 DiffTape 为什么选择行级 LCS，以及行级模型在重构移动上的边界。
- [shikijs/shiki](https://github.com/shikijs/shiki)：基于 TextMate 语法的高亮器对照；帮助判断 DiffTape 的轻量词法在着色准确度和零依赖之间的取舍。

### 相关深度文章与官方资料

- [MDN: `prefers-reduced-motion`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/prefers-reduced-motion)：解释减少动态偏好的含义，以及为什么静态终态回退不只是样式细节。
- [MDN: SVG as an image](https://developer.mozilla.org/en-US/docs/Web/SVG/Guides/SVG_as_an_image)：说明 SVG 作为图片时脚本禁用、外部资源受限，支撑 DiffTape 的自包含输出约束。
- [MDN: Animation.currentTime](https://developer.mozilla.org/en-US/docs/Web/API/Animation/currentTime)：解释预览播放器为什么可以通过 Web Animations API 直接拖动暂停的 CSS 动画。
- [Git: git-diff documentation](https://git-scm.com/docs/git-diff)：统一 diff、hunk 头和组合 diff 的官方格式说明，帮助理解 `parsePatch` 接受与拒绝的文本边界。
- [James Coglan: The Myers diff algorithm, part 1](https://blog.jcoglan.com/2017/02/12/the-myers-diff-algorithm-part-1/)：用图搜索解释最短编辑脚本；与 DiffTape 的有界 LCS 对照，能看清“最小 diff”和“可动画匹配”不是同一个优化目标。
