---
slug: sketch-svg-match-source-walkthrough
title: sketch-svg-match 源码导读：零依赖 SVG 图标匹配引擎的位图、描述子与索引设计
summary: 从两笔手绘加号到 3 万图标的 Top-K 匹配：拆解 sketch-svg-match 的纯 TS 光栅化、跨风格轮廓归一化、四种描述子、Int8 量化余弦检索、SKM1 二进制索引与 Worker 零拷贝交付，并给出可迁移的工程实践与边界测试。
topics:
- open-source
tags:
- typescript
- architecture
- freehand
- icon-search
- matching
language: zh
status: published
access: free
published_at: 2026-12-23T12:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/made-in-common/sketch-svg-match
  references: []
  generated_at: 2026-12-23T11:59:55.739Z
---

## 核心结论

sketch-svg-match 是 Anthony Fu 从 Icônes 抽出的零依赖 TypeScript 库，MIT 许可，源码只有 9 个文件、约 3,958 行。它把手绘笔迹或 SVG 图标统一成 32×32 墨迹位图，轮廓化后用 4 种描述子编码，再以 Int8 向量或 512 位 dHash 存入紧凑索引。

- **一条流水线，五个阶段**：输入适配 → 纯 TS 光栅化 → 归一化与轮廓提取 → 描述子与量化 → Top-K 检索；`createIndex` 与 `match` 复用同一条预处理链。
- **两条硬约束**：==索引与查询必须使用同一算法与维度==，否则 `scorePrepared` 直接抛错；==查询侧始终先归一化再轮廓化==，`extractContours: false` 只影响索引侧。
- **分数不是概率**：向量算法返回 `(cos + 1) / 2`，dHash 返回 `1 - hamming / 512`；`0.5` 大致等于“无关”，`1` 才是完全相同。
- **性能来自数据布局**：32×32 位图、连续 Int8 向量、预计算范数、8 路展开点积与阈值剪枝；README 实测默认查询 16,860 个图标约 2.11 ms，镜像加旋转升到 23.69 ms。
- **最该记住的边界**：dHash 对空 SVG 查询不会返回空数组，而会给出 0.5–0.7 的假匹配；`deserializeIndex` 与输入缓冲共享内存；Iconify 的 `aliases` 不会进入索引。

## 背景

图标浏览器里的“画一笔找图标”有一个现实约束：用户留在画布上的点列，与 SVG 图标并不在同一个表示空间。传统做法依赖 DOM 或 Canvas 2D 把图标栅格化，再把笔迹也画上去；这既难以放进 Web Worker，也无法在 Node 里预生成索引。

sketch-svg-match 的选择是把两者压到同一张 32×32 浮点位图上：SVG 由自带的零依赖光栅器渲染，手绘点列由几何栅格化器直接绘制，之后走完全相同的归一化、轮廓提取与描述子流程。这个决定贯穿了仓库的模块划分。

| 现实约束 | 设计回应 | 源码或文档依据 |
| --- | --- | --- |
| 浏览器、Worker、Node 同构运行 | 全部用 TypeScript 实现，不触碰 DOM、Canvas 与原生绑定 | README Features；`src/` 无 DOM 依赖 |
| 手绘、描边、实心、双色图标外观差异大 | 统一位图 + 形态学轮廓 + 峰值归一化 | `src/preprocess.ts` 的 `extractContours` |
| 图标集大、下发带宽紧 | Int8 量化 + `SKM1` 二进制索引 + 预计算范数 | `src/descriptors.ts`、`src/binary.ts` |
| 建索引会阻塞主线程 | Worker RPC、同步回退、Transferable 转移 | `src/worker.ts` |
| 图标集渐进加载、多集合并存 | 可复用的 `PreparedQuery`、`mergeMatches`、`mergeIndexes` | `src/matcher.ts` |

## 系统全景

### 典型用例与约束

```mermaid
flowchart TD
  accTitle: 工作台如何把 plus 排到第一
  N0["工作台"]
  N1["笔迹坐标"]
  N2["查询"]
  N3["索引"]
  N4["plus"]
  N0 -->|画两笔| N1
  N1 -->|输入坐标| N2
  N3 -->|按需下发| N2
  N2 -->|把 plus 排第一| N4
```

用户在工作台里画两笔：竖线 `[50,12] → [51,88]` 与横线 `[14,51] → [87,49]`，希望从 lucide 的 2,275 个图标中把 `plus` 排到第一。笔迹坐标来自任意画布且带抖动；图标既可能是描边（lucide），也可能是实心（mdi）或双色；查询要快速返回，索引则要能预生成并按需下发。

```mermaid
flowchart TD
  accTitle: 从图标集到手绘查询的分层组件与依赖
  subgraph Entry[公开入口]
    A[创建索引]:::entry
    B[匹配入口]:::entry
  end
  subgraph Core[核心流水线]
    C[SVG 光栅化]:::core
    D[归一化与轮廓]:::core
    E[描述与量化]:::core
    F[TopK 检索]:::core
  end
  subgraph Edge[交付边界]
    G[Worker 索引器]:::async
    H[(SKM1 缓冲)]:::store
  end
  A --> C
  B --> C
  C --> D
  D --> E
  E --> F
  G --> A
  A --> H
  H -.->|反序列化| B
```

图中两个入口都进入同一条“光栅化 → 归一化与轮廓 → 描述与量化”链：`createIndex` 把向量写进 `SketchIndex`，并可由 `serializeIndex` 落入 `SKM1` 缓冲；`match` 生成 `PreparedQuery` 交给 Top-K 检索。Worker 索引器只是把 `createIndex` 搬到另一个线程，不改变流水线形状。

### 组件与职责映射

| 子系统 | 组件 | 主要功能（输入 → 输出） | 调用方 | 状态归属 | 源码路径与符号 |
| --- | --- | --- | --- | --- | --- |
| 光栅化 | SVG 解析与形状展平 | `<svg>` 或 Iconify body → `Polyline[]` | `parseSvgString`、`rasterizeIconSvg` | 无，纯函数；正则 `lastIndex` 用后复位 | `src/svg-rasterizer.ts`、`src/svg-path.ts` |
| 光栅化 | 样式、变换与掩膜 | 标签属性 + 父样式 → `DrawStyle` 与 mask 位图 | `rasterizeElement` | 单次调用的 `stack`、`maskBodies`、`maskCache` | `src/svg-rasterizer.ts` 的 `resolveDrawStyle`、`resolveMaskBuffer` |
| 光栅化 | 扫描线填充与描边合成 | 折线 + 样式 → 32×32 墨迹位图 | `paintPolylines` | 模块级 `scratchLayer`、`fillIntersections`、`fillDirs` | `src/svg-rasterizer.ts` 的 `fillPolylines`、`paintStroke`、`compositeLayer` |
| 预处理 | 手绘清洗与栅格化 | `Stroke[]` → 规范 32 方形位图 | `prepareQuery` | 无，使用局部缓冲 | `src/preprocess.ts` 的 `cleanStrokes`、`rasterizeStrokes` |
| 预处理 | 归一化与轮廓提取 | 任意位图 → 规范位图 → 轮廓位图 | `createIndex`、`prepareBitmapQuery` | 输出缓冲由调用方传入并复用 | `src/preprocess.ts` 的 `normalizeBitmap`、`extractContours` |
| 特征描述 | 描述子与量化 | 规范位图 → Float32 向量 → Int8 向量 + 范数 | `createIndex`、`prepareBitmapQuery` | 模块级 scratch 缓冲、`expLutCache`、`hogColumnCache` | `src/descriptors.ts` 的 `computeHybridDescriptor`、`computeDistanceField`、`quantizeVector` |
| 检索 | 索引构建与查询准备 | 图标集或查询 → `SketchIndex` / `PreparedQuery` | 公开 API、`match`、`matchById` | `SketchIndex` 的 `ids`、`vectors`、`norms`；`idLookupCache` | `src/matcher.ts` 的 `createIndex`、`prepareQuery` |
| 检索 | Top-K 评分与结果合并 | 索引 + 查询 → `SketchMatch[]` | `match`、`matchById`、`mergeMatches` | 单次调用局部的 `top` 与阈值对象 | `src/matcher.ts` 的 `scorePrepared`、`insertTopK`、`mergeMatches` |
| 交付 | SKM1 序列化与 Worker | `SketchIndex` ↔ `ArrayBuffer`；图标集 → 缓冲 | 用户、`createWorkerIndexer` | `pendingRequests`、`workerInstance` 闭包状态 | `src/binary.ts` 的 `serializeIndex`、`deserializeIndex`；`src/worker.ts` 的 `createWorkerIndexer` |

职责按**可独立测试的数据形态**划分：光栅化只产出位图，预处理只改位图，描述子只读位图，检索只认向量与算法标签。这样每个阶段都能用固定输入快照验证，也能让 Worker 与 Node 只打包自己需要的层。

| 如果合并边界 | 直接后果 | 源码依据 |
| --- | --- | --- |
| 光栅化并入预处理 | 手绘路径不需要 SVG 解析器，却被迫依赖样式栈与标签扫描 | `rasterizeStrokes` 只调用 `drawSegment` |
| 轮廓提取并入索引构建 | 查询侧无法复用同一轮廓逻辑，`prepareBitmapQuery` 需重复实现 | `prepareBitmap` 同时服务索引与查询 |
| 描述子并入检索 | 四种算法散落在评分分支，`mergeIndexes` 无法只校验 `algorithm/dims` | `ALGORITHM_DIMS` 与 `computeDescriptor` 独立 |
| SKM1 并入检索 | 内存索引与磁盘格式耦合，`filterIndex` 被迫感知字节布局 | `binary.ts` 只依赖 `SketchIndex` |
| Worker 并入检索 | Node 端会带入 `Worker` 分支，测试要伪造全局对象 | `worker.ts` 是独立导出子路径 |

```mermaid
flowchart TD
  accTitle: 先统一数据形态再谈算法差异
  N0["统一数据形态"]
  N1["算法差异"]
  N0 -->|之后再讨论| N1
```

::principle[先统一数据形态，再谈算法差异]

**设计与实践**

- 核心设计：以 `RasterBitmap` 作为唯一跨子系统媒介，所有算法都围绕同一张 32×32 位图工作。
- 必须保持：索引与查询走同一套 `prepareBitmap`；`SketchIndex` 与 `PreparedQuery` 的 `algorithm/dims` 一致。
- 可迁移实践：把昂贵预处理写成无状态纯函数，状态只留在索引对象与闭包。适用于多端复用；代价是自研光栅器与格式的维护成本；更简单替代是 Canvas 生成位图；最小契约是 `RasterBitmap` 与 `SketchIndex` 两个形状。
- 边界测试：用 3 图标小集建 `hybrid` 索引，查询两笔正交线，预期 `plus` 得 0.989 排第一，`arrow-right` 0.780，`circle` 0.505。

## 核心组件逐一拆解

### 共享类型与接口契约

读图目标：先看清 `SketchIndex`、`PreparedQuery`、`RasterBitmap` 三个契约，后面所有组件都在生产或消费它们。

```mermaid
classDiagram
  accTitle: 索引、查询与位图的核心类型关系
  class SketchIndex {
    +algorithm
    +dims
    +ids
    +vectors
    +norms
  }
  class PreparedQuery {
    +algorithm
    +dims
    +variantCount
    +vectors
    +norms
  }
  class RasterBitmap {
    +width
    +height
    +data
  }
  class Stroke {
    +points
    +width
  }
  class SvgPathParser {
    +parse() Polyline[]
  }
  class Polyline {
    +points
    +closed
  }
  class SketchMatch {
    +id
    +score
  }
  SketchIndex "1" --> "*" SketchMatch : 检索产出
  PreparedQuery ..> SketchIndex : 同算法同维度
  RasterBitmap ..> PreparedQuery : 描述子来源
  Stroke ..> RasterBitmap : 栅格化
  SvgPathParser ..> Polyline : 产出
```

图中的 `PreparedQuery` 与 `SketchIndex` 没有继承关系，只有 `algorithm/dims` 必须相等的运行时契约；`RasterBitmap`、`Stroke → RasterBitmap` 等虚线是数据流简化，不是对象持有。类型系统只保证字段存在，==算法与维度的匹配由 `scorePrepared` 在评分前检查==。

| 约束 | 由类型保证 | 靠运行时检查 |
| --- | --- | --- |
| 向量长度等于 `ids.length * dims` | 否，`ids` 与 `vectors` 是平行数组 | 建索引时按循环写入；装载时校验字节长度 |
| 向量元素宽度由算法决定 | 否，字段类型是 `Int8Array` 或 `Uint8Array` | `filterIndex` 用 `instanceof Uint8Array` 区分 dHash |
| 查询与索引算法一致 | 否，两个对象都携带 `algorithm` | `scorePrepared` 不一致即抛错 |
| 空位图、零向量不参与评分 | 否 | 评分循环里判断 `norm < 1e-8` |
| 位图取值在 `[0, 1]` | 否，`Float32Array` 不约束范围 | 绘制与合成阶段逐像素截断 |

`src/types.ts` 中的索引契约如下。`norms` 为可选字段：dHash 索引没有范数，向量算法在构建或装载时预计算。

```ts
// src/types.ts · SketchIndex（节选，注释为讲解补充）
export interface SketchIndex {
  readonly algorithm: SketchAlgorithm
  readonly dims: number
  readonly ids: readonly string[]
  /**
   * 连续排列的描述子：
   * - 向量算法（hybrid / distance-grid / hog）：Int8Array，长度 ids.length * dims
   * - dhash：Uint8Array，按位打包，dims 为每个哈希的字节数
   */
  readonly vectors: Int8Array | Uint8Array
  /** 量化后 Int8 向量的 L2 范数，用于精确余弦相似度 */
  readonly norms?: Float32Array
}
```

**设计与实践**

- 核心设计：用“并行数组 + 算法标签”描述索引，避免为 dHash 与向量算法各建一套类层级。
- 必须保持：`ids`、`vectors`、`norms` 三者等长且顺序一致；`dims` 来自 `ALGORITHM_DIMS`。
- 可迁移实践：热路径用扁平 TypedArray，按 `i * dims` 寻址。适用于海量打分；代价是边界检查要手写；更简单替代是 `number[][]`；最小契约是 `ids/vectors/dims` 与装载时的长度校验。
- 边界测试：构造 `ids` 数量与 `vectors` 长度不匹配的缓冲喂给 `deserializeIndex`，预期抛出 `expected ... ids` 或 `truncated descriptor payload`。

### 子系统一：SVG 光栅化

这一层把 `<svg>` 字符串或 Iconify 的 `body` 变成 32×32 墨迹值，不依赖浏览器。输入是受控的：Iconify 工具链产出的图标通常已清理掉脚本、远程资源与文本；但 `<mask>`、`fill-rule`、`<g transform>` 与透明度仍会出现在真实图标集中。

#### 组件：SVG 解析与形状展平

```mermaid
flowchart TD
  accTitle: SVG 输入如何变成统一折线
  N0["SVG字符串"]
  N1["IconSvgInput"]
  N2["形状展平"]
  N3["Polyline"]
  N0 -->|作为输入| N2
  N1 -->|作为输入| N2
  N2 -->|统一为折线| N3
```

用途是确定坐标系并把可见形状转成折线。输入是 SVG 字符串或 `IconSvgInput`，输出是带 `left/top/width/height` 的 `IconSvgInput`；`elementToPolylines` 再把 `path`、`circle`、`ellipse`、`rect`、`line`、`polyline`、`polygon` 统一成 `Polyline`。

```mermaid
flowchart TD
  accTitle: SVG 文本如何变成折线集合
  A([SVG 字符串]):::entry --> B{存在 svg 根}:::core
  B -->|是| C[读取 viewBox 与尺寸]:::core
  B -->|否| D[回退 24 方框]:::warn
  C --> E[逐标签扫描 body]:::core
  D --> E
  E --> F[[形状转折线]]:::core
  F --> G[/Polyline 数组/]:::ok
```

分支 `是` 对应 standalone `<svg>`：`parseSvgString` 读 `viewBox`，缺失时回退 `width/height` 属性，再缺失时用 24×24。分支 `否` 把整段字符串当作 Iconify body 直接按 24×24 处理；这一步没有 XML 校验，格式错误不会报错，只会得到空折线并继续向下走。

```ts
// src/svg-rasterizer.ts · parseSvgString（节选，注释为讲解补充）
export function parseSvgString(svg: string, id = 'svg'): IconSvgInput {
  const rootMatch = SVG_ROOT_RE.exec(svg)
  if (!rootMatch) {
    // 没有 svg 外壳时按裸 body 处理，viewBox 回退到 24×24
    return { id, body: svg, width: 24, height: 24, left: 0, top: 0 }
  }
  const attrs = parseAttributes(rootMatch[1])
  let left = 0, top = 0, width = 0, height = 0
  if (attrs.viewBox) {
    const parts = attrs.viewBox.trim().split(/[\s,]+/).map(Number)
    if (parts.length === 4 && parts.every(Number.isFinite)) {
      [left, top, width, height] = parts
      // viewBox 决定坐标系；后续按最长边等比映射到 32×32
    }
  }
  if (width <= 0) width = parsePositiveFloat(attrs.width)
  if (height <= 0) height = parsePositiveFloat(attrs.height)
  return {
    id, body: rootMatch[2], left, top,
    width: width > 0 ? width : 24,
    height: height > 0 ? height : 24,
  }
}
```

- `parsePath` 用字符级状态机处理 `M/L/H/V/C/S/Q/T/A/Z` 及相对命令，曲线与圆弧被离散成折线；`makeEllipsePolyline` 默认 24 段，圆角矩形每角 4 段。
- 失败行为是“跳过而非抛错”：无法解析的标签返回空数组，`NaN` 参数的形状不进入折线。

**设计与实践**

- 核心设计：所有形状先折线化，后续填充、描边、掩膜与变换只需处理一种几何表示。
- 必须保持：`viewBox` 映射保持宽高比；`Polyline.points` 始终是交替的 `[x0, y0, ...]`。
- 可迁移实践：先把形状统一成折线，再施加变换。适用于有限 SVG 子集；代价是不支持 `<use>`、渐变与 CSS；更简单替代是 canvg 或 Canvas；最小契约是 `Polyline` 与 viewBox 四项。
- 边界测试：传入只有 `viewBox="0 0 16 16"` 的 `<svg>`，预期坐标系为 16×16；传入裸 `<path>` 字符串，预期按 24×24 处理。

#### 组件：样式继承、变换与亮度掩膜

这个组件解决“同一图标里不同元素的画法不同”。它用样式栈处理 `<g>` 继承，用 2×3 矩阵累积变换，用独立离屏位图解析 `<mask>` 的亮度。输入是标签属性与父级 `DrawStyle`，输出是当前元素的样式与可选的 mask 位图。

```mermaid
flowchart TD
  accTitle: 样式、变换与掩膜如何汇入一次绘制
  A([形状标签]):::entry --> B[解析属性]:::core
  B --> C[[合并父级样式]]:::core
  C --> D[累积变换矩阵]:::core
  D --> E{引用 mask}:::core
  E -->|是| F[离屏渲染亮度遮罩]:::async
  E -->|否| G[直接绘制到目标位图]:::core
  F --> G
```

样式按“呈现属性 → 内联 `style` → 父级”取值，透明度逐层相乘，变换矩阵按“父级 × 当前”左乘。注意 `attrs.fill ?? inlineStyle.fill ?? parent.fill` 让呈现属性优先于 `style` 属性，这与 CSS 规范中 `style` 优先的规则相反，读真实图标时应以源码行为为准。

```mermaid
flowchart TD
  accTitle: mask 如何参与主图层合成
  N0["mask定义"]
  N1["maskBodies"]
  N2["递归渲染"]
  N3["独立位图"]
  N4["主图层"]
  N0 -->|抽取定义| N1
  N1 -->|取出定义| N2
  N2 -->|启用maskMode| N3
  N3 -->|按亮度相乘| N4
```

`<mask>` 走另一条支线：`resolveMaskBuffer` 从 `maskBodies` 取出 `mask="url(#id)"` 的定义，以 `maskMode = true` 递归渲染到独立位图并按亮度写入 0–1；主图层合成时再乘上它。`<defs>`、`<clipPath>`、`<mask>` 等标签本身被跳过，但 mask 定义会先被 `MASK_BLOCK_RE` 抽取。

```ts
// src/svg-rasterizer.ts · resolveDrawStyle（节选，注释为讲解补充）
function resolveDrawStyle(parent: DrawStyle, attrs: Record<string, string>): DrawStyle {
  const inlineStyle = attrs.style ? parseStyleAttr(attrs.style) : EMPTY_STYLE
  const swAttr = attrs['stroke-width'] ?? inlineStyle['stroke-width']
  // fillRule 解析略
  return {
    fill: attrs.fill ?? inlineStyle.fill ?? parent.fill,
    stroke: attrs.stroke ?? inlineStyle.stroke ?? parent.stroke,
    strokeWidth: swAttr != null ? (Number.parseFloat(swAttr) || parent.strokeWidth) : parent.strokeWidth,
    fillRule,
    // 透明度逐层相乘，父级 opacity 会传给子元素
    opacity: parent.opacity * parseOpacity(attrs.opacity ?? inlineStyle.opacity, 1),
    fillOpacity: parseOpacity(attrs['fill-opacity'] ?? inlineStyle['fill-opacity'], parent.fillOpacity),
    strokeOpacity: parseOpacity(attrs['stroke-opacity'] ?? inlineStyle['stroke-opacity'], parent.strokeOpacity),
    maskId: extractMaskId(attrs.mask ?? inlineStyle.mask) ?? parent.maskId,
    // 左乘父矩阵：先应用子变换，再应用父变换
    matrix: attrs.transform ? multiplyMatrix(parent.matrix, parseTransform(attrs.transform)) : parent.matrix,
  }
}
```

**设计与实践**

- 核心设计：样式是值对象栈，mask 是按 `id` 缓存的独立图层，主位图只接收合成结果。
- 必须保持：`opacity` 与 `fillOpacity` 分账相乘；mask 缓存按 `id` 复用且仅在单次图标解析内有效。
- 可迁移实践：把“继承样式 + 图层合成”拆成两段，合成统一走 `dst = src * a + dst * (1 - a)`。适用于有限 SVG 子集；代价是与浏览器行为有偏差；更简单替代是预处理阶段把 SVG 扁平化；最小契约是 `DrawStyle` 与 `maskCache`。
- 边界测试：构造 `<g opacity="0.5"><rect fill-opacity="0.5"/></g>`，预期该矩形有效 alpha 为 0.25；构造含 `<mask>` 的双色图标，预期两段明暗不同的形状都能进入位图。

#### 组件：扫描线填充与描边合成

用途是把折线变成像素覆盖率。填充采用扫描线：每条像素行取 0.25 与 0.75 两个子扫描行，收集边交点后按 `nonzero` 或 `evenodd` 配对区间；描边把所有线段画成抗锯齿胶囊，再按图层与 mask 合成。

```mermaid
flowchart TD
  accTitle: 扫描线填充如何决定每个像素的覆盖率
  A([闭合折线]):::entry --> B[求纵向范围]:::core
  B --> C[每条扫描线取两子行]:::core
  C --> D[收集交点与方向]:::core
  D --> E{填充规则}:::core
  E -->|非零| F[按绕数配对区间]:::core
  E -->|奇偶| G[奇偶配对区间]:::core
  F --> H[/像素覆盖率/]:::ok
  G --> H
```

交点收集用半开区间 `y0 <= y && y1 > y` 判定边的上下行，避免扫描线穿过顶点时被算两次；`nonzero` 用方向 +1/−1 累加绕数，`evenodd` 直接两两配对。每个子扫描行贡献一半覆盖率，所以 `paintSpan` 里乘的是 `0.5`，结果截断在 1。

```ts
// src/svg-rasterizer.ts · paintScanline（节选，注释为讲解补充）
function paintScanline(data: Float32Array, rowOffset: number, size: number, isNonZero: boolean): void {
  const len = fillIntersections.length
  if (len < 2) return
  if (isNonZero) {
    sortIntersectionsWithDirs(len)
    let winding = 0
    for (let k = 0; k < len - 1; k++) {
      winding += fillDirs[k]
      // 绕数非零即位于形状内部；方向来自边的上下行
      if (winding !== 0)
        paintSpan(data, rowOffset, size, fillIntersections[k], fillIntersections[k + 1])
    }
    return
  }
  sortIntersectionsOnly(len)
  // evenodd：排序后两两成对，区间内部即填充
  for (let k = 0; k < len - 1; k += 2)
    paintSpan(data, rowOffset, size, fillIntersections[k], fillIntersections[k + 1])
}
```

代码要点如下；`paintStroke` 与 `compositeLayer` 负责紧随其后的描边与合成，完整实现可在同文件核对。

- 描边半径不是原始 `stroke-width`，而是 `max(0.75, min(2.2, strokeWidth * scale / 2))`，以保住细描边又避免粗描边糊成实心。
- 无 mask 且 alpha 为 1 时直接写目标位图，否则先写入 `scratchLayer`，再按 `dst = luminance * a + dst * (1 - a)` 混合。

```ts
// src/svg-rasterizer.ts · paintStroke 与 compositeLayer（节选，注释为讲解补充）
// 把描边宽度限制在 0.75 到 2.2 像素，细图标不会消失，粗描边不会糊成实心块
const radius = Math.max(0.75, Math.min(2.2, (style.strokeWidth * scale) * 0.5))
function compositeLayer(dst: Float32Array, layer: Float32Array, alpha: number, luminance: number, mask: Float32Array | null): void {
  const n = dst.length
  if (mask) {
    for (let i = 0; i < n; i++) {
      const cov = layer[i]
      if (cov <= 0) continue
      const a = cov * alpha * mask[i] // 亮度遮罩直接作为额外 alpha
      if (a > 0) dst[i] = luminance * a + dst[i] * (1 - a)
    }
    return
  }
  for (let i = 0; i < n; i++) {
    const cov = layer[i]
    if (cov <= 0) continue
    const a = cov * alpha
    dst[i] = luminance * a + dst[i] * (1 - a)
  }
}
```

**设计与实践**

- 核心设计：填充与描边各自生成 0–1 覆盖率，再由 `compositeLayer` 统一做透明度与亮度遮罩合成。
- 必须保持：交点去重的半开区间；覆盖率累加后截断到 1；描边半径夹在 `[0.75, 2.2]`。
- 可迁移实践：光栅化拆成“几何 → 覆盖率 → 合成”，用覆盖率而非二值像素保留抗锯齿。适用于 32 像素级小图；代价是只有纵向 2 倍超采样，斜边精度有限；更简单替代是 Canvas 抗锯齿；最小契约是取值为 `[0,1]` 的 `Float32Array`。
- 边界测试：对同心双矩形分别用 `nonzero` 与 `evenodd` 填充，预期 `evenodd` 中心为空洞；在 24×24 viewBox 中绘制 `stroke-width="1"` 的线，预期 32×32 上半径约 0.75 而非缩到不可见。

**子系统一 设计与实践**

- 分工：解析器只认文本与折线，样式组件只认属性栈与 mask，绘制组件只认折线与覆盖率；三者共享的唯一结构是 `Float32Array` 位图。
- 共同保证：受支持的 SVG 子集都会被映射到 `[0, 1]` 的 32×32 墨迹位图，不抛异常、不依赖 DOM。
- 设计理念：以“够用即可”的解析器换取零依赖与同构运行；代价是 `style` 优先级、`<use>`、渐变、`clipPath` 等语义与浏览器不完全一致（源码未实现，材料未说明其兼容性承诺）。
- 可迁移实践：为自研小渲染器建立“输入子集清单 + 位图快照测试”。适用于图标经过工具链清理；代价是每遇到新 SVG 特性都要补解析；更简单替代是 canvg 或浏览器 Canvas；最小契约是位图尺寸、`[0,1]` 值域与若干快照。
- 边界测试：用 `test/svg-rasterizer.test.ts` 的同心圆环用例验证 `evenodd/nonzero` 差异；给 `rasterizeIconSvg` 传入已用满的 32×32 输出缓冲，预期函数先清零再写入，不残留上一次结果。

### 子系统二：预处理

光栅化后的位图都是 32×32，但手绘与 SVG 的墨迹占比、线宽和对比度并不一致。预处理层负责两件事：把墨迹摆到同一几何位置，再把实心、描边、双色等画法拉到同一视觉域。

#### 组件：手绘清洗与栅格化

用途是把任意坐标系的点列变成规范位图。触发条件是 `prepareQuery` 收到手绘输入；输入是 `Stroke[]`，输出是 `{ width: 32, height: 32, data }`。空输入在 `prepareQuery` 里就被拦下并返回 `null`，单点笔迹则画成一个半径为 `max(0.85, 32 / 30)` 的圆点。

```mermaid
flowchart TD
  accTitle: 手绘笔迹如何被清洗并映射到 32 方图
  A([原始笔迹]):::entry --> B[求整体包围盒]:::core
  B --> C[按跨度去重]:::core
  C --> D[密集段三点平滑]:::core
  D --> E[保留主导转角]:::core
  E --> F[统一缩放并居中]:::core
  F --> G[/32 方墨迹位图/]:::ok
```

图中的去重、平滑、简化都按整幅笔迹的跨度取相对阈值：去重取 2.5% 跨度，平滑只对相邻两点间距都不超过 14% 跨度的密集段做两遍三点均值，简化保留转角不小于 12° 的点。少于 3 点的笔迹原样返回，所以一条直线和单个点不会被平滑改变。

```ts
// src/preprocess.ts · cleanStrokes（节选，注释为讲解补充）
const STROKE_MIN_STEP_RATIO = 0.025
const STROKE_SMOOTH_MAX_SEG_RATIO = 0.14
const STROKE_SMOOTH_PASSES = 2
const STROKE_DOMINANT_ANGLE = (12 * Math.PI) / 180

export function cleanStrokes(strokes: readonly Stroke[]): Stroke[] {
  const bounds = computeStrokesBounds(strokes)
  if (!bounds) return []
  // 阈值按整体跨度归一，不依赖画布是 100 还是 1000 像素
  const span = Math.max(1e-3, bounds.maxX - bounds.minX, bounds.maxY - bounds.minY)
  const minStepSq = (span * STROKE_MIN_STEP_RATIO) ** 2
  const maxSmoothSegSq = (span * STROKE_SMOOTH_MAX_SEG_RATIO) ** 2
  return strokes.map((stroke) => {
    if (stroke.points.length < 3) return stroke
    const dedup = deduplicateStrokePoints(stroke.points, minStepSq)
    const smoothed = smoothStrokePoints(dedup, maxSmoothSegSq, STROKE_SMOOTH_PASSES)
    const simplified = simplifyDominantPoints(smoothed, STROKE_DOMINANT_ANGLE)
    return { ...stroke, points: simplified }
  })
}
```

- `rasterizeStrokes` 用统一缩放因子 `usable / max(spanX, spanY)` 保持宽高比，短边居中；padding 是 `3 + radius`，让笔刷最外缘仍落在预留区内。
- 手绘在此处已居中，`prepareQuery` 会用 `needsCanonicalPrepare = false` 跳过第二次 `normalizeBitmap`；SVG 路径则必须归一化。

```ts
// src/preprocess.ts · rasterizeStrokes（节选，注释为讲解补充）
export function rasterizeStrokes(strokes: readonly Stroke[], size = CANONICAL_SIZE): RasterBitmap {
  const data = new Float32Array(size * size)
  const cleaned = cleanStrokes(strokes)
  const bounds = computeStrokesBounds(cleaned)
  if (!bounds) return { width: size, height: size, data }
  const spanX = Math.max(1e-3, bounds.maxX - bounds.minX)
  const spanY = Math.max(1e-3, bounds.maxY - bounds.minY)
  const radius = Math.max(0.85, size / 30)
  const padding = CANONICAL_PADDING + radius
  const usable = Math.max(1, size - padding * 2)
  // 横纵使用同一缩放因子，避免手绘被拉伸变形
  const scale = usable / Math.max(spanX, spanY)
  const offsetX = (size - spanX * scale) / 2 - bounds.minX * scale
  const offsetY = (size - spanY * scale) / 2 - bounds.minY * scale
  for (const stroke of cleaned)
    drawStrokeSegments(data, size, stroke, scale, offsetX, offsetY, radius)
  return { width: size, height: size, data }
}
```

**设计与实践**

- 核心设计：所有清洗阈值都相对于整幅笔迹跨度，栅格化则先缩放后画圆头笔刷。
- 必须保持：横纵同缩放因子；`padding = 3 + radius`；少于 3 点的笔迹不过度处理。
- 可迁移实践：手绘先“去重 → 条件平滑 → 保留拐点”，再等比居中。适用于触摸与鼠标输入；代价是可能削掉小转角；更简单替代是只做去重；最小契约是跨度无关与横纵同比例。
- 边界测试：输入一个 `[0,0]→[100,100]` 的 2 点笔迹与一段 200 点密集曲线，预期前者点列不变，后者点数减少但首尾点保留；输入空数组，预期 `prepareQuery` 返回 `null`。

#### 组件：归一化与轮廓提取

`normalizeBitmap` 负责把任意位图裁到墨迹包围盒、等比缩放到 32×32 并留 3 像素边距；`extractContours` 再把实心区域变成轮廓。两者都在 `prepareBitmap` 里串联，默认总会执行轮廓化。

```mermaid
flowchart TD
  accTitle: 位图归一化与轮廓化的处理顺序
  A([光栅位图]):::entry --> B{存在墨迹}:::core
  B -->|否| C[全零位图]:::warn
  B -->|是| D[裁剪并重采样]:::core
  D --> E[内部梯度求轮廓]:::core
  E --> F{峰值偏暗}:::core
  F -->|是| G[峰值归一化]:::core
  F -->|否| H[/规范位图/]:::ok
  G --> H
```

图中的“裁剪并重采样”以 0.08 为墨迹阈值找包围盒，放大系数是 `(32 - 6) / max(cropW, cropH)`，再用双线性插值重采样。没有墨迹时直接返回全零位图，不抛错。轮廓阶段先算内部像素、再算边界像素，求出全图最大值；当最大值落在 `(0.05, 0.99)` 区间时整体除以它，让半透明双色图标与全对比图标处在同一强度范围。

```ts
// src/preprocess.ts · computeContourValue 与 extractContours（节选，注释为讲解补充）
function computeContourValue(v: number, minN: number, edgeGain: number, interiorWeight: number): number {
  // 与 3×3 邻域最小值的差形成边缘；内部本身保留 0.08 的微弱信号
  const clampedEdge = Math.min(1, (v - minN) * edgeGain)
  return Math.min(1, clampedEdge + minN * interiorWeight)
}
export function extractContours(bitmap: RasterBitmap, interiorWeight = 0.08, outBuf?: Float32Array, edgeGain = 1.8): RasterBitmap {
  const { width, height, data } = bitmap
  const out = outBuf && outBuf.length === width * height ? outBuf.fill(0) : new Float32Array(width * height)
  // 内部像素与边界像素分开扫描，求出真正的全局峰值
  const interiorMax = extractInteriorContours(data, out, width, height, edgeGain, interiorWeight)
  const maxVal = extractBorderContours(data, out, width, height, edgeGain, interiorWeight, interiorMax)
  // 半透明或双色图标整体偏暗，峰值归一化后与全对比图标可比较
  if (maxVal > 0.05 && maxVal < 0.99) {
    const inv = 1 / maxVal
    for (let i = 0; i < width * height; i++) out[i] *= inv
  }
  return { width, height, data: out }
}
```

- 归一化只在 SVG 路径执行：`prepareBitmap` 先 `normalizeBitmap` 再 `extractContours`。
- `rasterizeStrokes` 的输出已自带 3 像素级留白，`prepareQuery` 用 `needsCanonicalPrepare = false` 跳过第二次归一化。这个差异是查询与索引能对齐的关键。

**设计与实践**

- 核心设计：先几何归一化再形态学轮廓化；`edgeGain = 1.8` 放大边缘，`interiorWeight = 0.08` 保留微弱内部信息。
- 必须保持：`normalizeBitmap` 的 3 像素边距与等比缩放；`extractContours` 的峰值归一化区间 `(0.05, 0.99)`。
- 可迁移实践：把“画法差异”转成“边缘差异”，让实心与描边落入同一特征域。适用于查询与目标风格混杂；代价是丢失“实心还是空心”的区分；更简单替代是同类图标不做轮廓化；最小契约是“轮廓化只作用一次”。
- 边界测试：实心矩形与同尺寸空心矩形框的轮廓应高度相似；把 `createIndex` 的 `extractContours` 设为 `false`、查询仍走默认轮廓化时，用实心图标做自匹配，预期分数会明显低于 1，说明两侧必须同时开关。

**子系统二 设计与实践**

- 分工：手绘组件负责“点列→位图”，归一化组件负责“任意位图→规范位图”，轮廓组件负责“实心或半透明→统一轮廓”。三者仅以 `RasterBitmap` 交接。
- 共同保证：所有进入描述子的位图都是 32×32、居中、有 3 像素边距、轮廓强度归一。
- 设计理念：不追求保留原始色彩与细节，只保留“形状和位置”；这让手绘、描边、实心、双色四类输入共享同一匹配空间。
- 可迁移实践：把预处理做成可独立单测的纯函数链，并用“画法不同但形状相同”的图标组做回归。适用于跨风格检索；代价是极淡图层（低于 0.05）被跳过；更简单替代是只做缩放；最小契约是尺寸、居中线、边距、强度范围四项。
- 边界测试：对 `lucide` 的描边 `heart`、`mdi` 的实心 `heart` 与手绘心形分别生成 32×32 位图，预期两两匹配分数显著高于随机图标；构造仅含 `opacity="0.03"` 的图层，预期轮廓化后仍接近全零。

### 子系统三：特征描述

描述子层把位图压成定长向量。它不关心图标长什么样，只负责把“轮廓朝向”和“轮廓的空间位置”编码成可做点积或汉明比较的数字。

#### 组件：描述子与量化

```mermaid
flowchart TD
  accTitle: 位图如何变成量化描述子
  N0["RasterBitmap"]
  N1["Float32Array"]
  N2["四种算法"]
  N3["归一化"]
  N4["量化向量"]
  N5["Int8 与范数"]
  N0 -->|生成描述子| N1
  N1 -->|分派| N2
  N2 -->|先归一| N3
  N3 -->|再量化| N4
  N4 -->|输出| N5
```

用途是把 `RasterBitmap` 变成 `Float32Array` 描述子，再量化成 Int8 与范数。四种算法由 `computeDescriptor` 分派，默认 `hybrid`。所有向量算法都先把向量归一到单位长度或零均值后归一，再进入 `quantizeVector`。

```mermaid
flowchart TD
  accTitle: hybrid 描述子的两路特征如何合并
  A([规范位图]):::entry --> B[高斯模糊]:::core
  A --> C[Chamfer 距离场]:::core
  B --> D[HOG 4x4x8 单元]:::core
  C --> E[6x6 网格均值]:::core
  D --> F[加权后单位化]:::core
  E --> F
  F --> G[/164 维向量/]:::ok
```

图中左路是 4×4 个 cell、每 cell 8 个无符号方向 bin 的 HOG，共 128 维；右路是距离场下采样到 6×6 的 36 维空间布局。两路各自零均值归一后，分别乘以 `sqrt(0.78)` 与 `sqrt(0.22)`，最后整体 L2 归一，因此 `hybrid` 的主次权重是 78% 朝向、22% 布局。

```ts
// src/descriptors.ts · computeHybridDescriptor（节选，注释为讲解补充）
export function computeHybridDescriptor(
  bitmap: RasterBitmap, hogWeight = 0.78, gridWeight = 0.22, out?: Float32Array,
): Float32Array {
  const hogLen = 128
  const gridLen = 36
  const buf = out && out.length === hogLen + gridLen ? out : new Float32Array(hogLen + gridLen)
  computeHogInto(bitmap, 4, 8, buf, 0)
  // 距离场 σ=2.8，下采样到 6×6 得到空间布局
  const field = computeDistanceField(bitmap, 2.8)
  downsampleGrid(field, bitmap.width, bitmap.height, 6, 6, buf, hogLen)
  zeroMeanNormalizeRange(buf, hogLen, gridLen)
  // 先开方再加权：平方后等价于 hogWeight 与 gridWeight
  const hw = Math.sqrt(hogWeight)
  const gw = Math.sqrt(gridWeight)
  for (let i = 0; i < hogLen; i++) buf[i] *= hw
  for (let i = hogLen; i < hogLen + gridLen; i++) buf[i] *= gw
  return l2NormalizeRange(buf, 0, hogLen + gridLen)
}
```

- `computeHogInto` 在 3×3 高斯模糊后计算 Sobel 梯度，按无符号方向投进 8 个 bin，并在 4×4 个 cell 间做双线性空间分配。
- 直方图先取平方根（Hellinger 压缩）再做零均值 L2 归一化，避免粗长的直边淹没内部细笔画，也让有符号 Int8 的负半区得到使用。

距离场是 `distance-grid`、`dHash` 与 `hybrid` 共用的基础。它在 32×32 整数网格上做两遍 Chamfer 扫描，再用指数查表变成软邻近场；`hybrid` 用 σ=2.8，`distance-grid` 用 2.6，dHash 用 1.4。

```mermaid
flowchart TD
  accTitle: Chamfer 距离场如何从轮廓生成软邻近场
  A([轮廓位图]):::entry --> B[阈值化种子]:::core
  B --> C[前向扫描]:::core
  C --> D[后向扫描]:::core
  D --> E[查表转指数场]:::core
  E --> F[/6x6 或 12x12 网格/]:::ok
```

图上的“阈值化种子”在代码里取 0.22：达到阈值的像素距离为 0，其余初始化为 `CHAMFER_INF = 1000000`。整数步长取 50（正交）与 71（对角），等价于以 1/50 像素为单位；指数表以同样的 50 为分辨率、最长覆盖 50 像素。这个近似让手绘的轻微错位被“距离越远、相似度越低”平滑吸收。

```ts
// src/descriptors.ts · computeDistanceField（节选，注释为讲解补充）
const threshold = 0.22
for (let i = 0; i < n; i++)
  dist[i] = data[i] >= threshold ? 0 : CHAMFER_INF
// 正向扫描：左、左上、上、右上
for (let y = 1; y < height; y++)
  chamferForwardRow(dist, y * width, (y - 1) * width, w1)
// 反向扫描：右、右下、下、左下
for (let y = h1 - 1; y >= 0; y--)
  chamferBackwardRow(dist, y * width, (y + 1) * width, w1)
const lut = getExpLut(sigma)
for (let i = 0; i < n; i++) {
  const d = dist[i]
  // d 以 1/50 像素计；超出 50 像素直接视为 0
  out[i] = d <= EXP_LUT_MAX ? lut[d] : 0
}
```

| 算法 | 维度与存储 | 组成 | 评分 | 最适合 | 代价与边界 |
| --- | --- | --- | --- | --- | --- |
| `hybrid`（默认） | 164 维 / 164 B Int8 | 4×4×8 HOG + 6×6 距离场 | 余弦 | 同时要结构朝向与空间布局 | 两路都要算，构建最慢 |
| `hog` | 128 维 / 128 B | 4×4×8 HOG | 余弦 | 细几何结构、直边图标 | 对笔迹整体偏移较敏感 |
| `distance-grid` | 144 维 / 144 B | 12×12 距离场均值 | 余弦 | 手绘抖动、线条错位 | 空间分辨率高但方向信息弱 |
| `dhash` | 512 bit / 64 B，无范数 | 距离场上 16×16 横纵差分 | 汉明 | 最小体积、最快扫描 | 只给相对排序，空查询有假匹配 |

- `dHash` 不在墨迹上直接比较相邻像素，而是在 σ=1.4 的距离场上先下采样出 17×16 与 16×17 两个网格，再分别比较左右、上下；左右各 256 位，共 512 位。
- 这种做法的效果是对细线条的轻微偏移更宽容，同时保持 64 字节的固定体积；代价是丢失绝对强度，只能做相对排序。

```mermaid
flowchart TD
  accTitle: 单位向量如何量化成 Int8
  A([Float32 向量]):::entry --> B{最大绝对值过小}:::core
  B -->|是| C[写零并返回零范数]:::warn
  B -->|否| D[按最大值放大到 127]:::core
  D --> E[四舍五入并截断]:::core
  E --> F[累加平方和]:::core
  F --> G[/Int8 向量与范数/]:::ok
```

量化不是固定乘 127，而是先找最大绝对值，把整个向量线性放大到 `[-127, 127]`，再做四舍五入与截断；返回的是量化后向量的真实 L2 范数。全零向量会写入全零并返回 0，评分时作为“无效图标”跳过，避免除零。

```ts
// src/descriptors.ts · quantizeVector（节选，注释为讲解补充）
export function quantizeVector(vec: Float32Array, out: Int8Array, offset: number): number {
  let maxAbs = 0
  for (let i = 0; i < vec.length; i++) {
    const a = Math.abs(vec[i])
    if (a > maxAbs) maxAbs = a
  }
  if (maxAbs < 1e-8) {
    out.fill(0, offset, offset + vec.length)
    return 0
  }
  // 缩放到向量自己的最大值，等价于最大化 8 位量化精度
  const scale = 127 / maxAbs
  let normSq = 0
  for (let i = 0; i < vec.length; i++) {
    let q = Math.round(vec[i] * scale)
    if (q > 127) q = 127
    else if (q < -127) q = -127
    out[offset + i] = q
    normSq += q * q
  }
  return Math.sqrt(normSq)
}
```

**设计与实践**

- 核心设计：两路互补特征加权合并；量化按向量自身峰值缩放并保存量化后范数。
- 必须保持：`ALGORITHM_DIMS` 与 `computeDescriptor` 的分派一致；零向量返回范数 0；模块级 scratch 缓冲只在单次调用内有效。
- 可迁移实践：低字节预算下优先考虑定长、可流式打分的描述子。适用于百万级粗排；代价是量化误差与语义丢失；更简单替代是存 Float32 或使用专门向量库；最小契约是 `dims`、`vectors`、`norms` 与稳定分派函数。
- 边界测试：把同一向量以 `Int8` 编码再计算余弦，预期与 Float32 结果在小数点后两位内一致；用空位图生成 `hybrid` 查询，预期范数为 0、评分返回空；对同一批图标切换 `hybrid` 与 `hog`，预期 `ALGORITHM_DIMS` 分别为 164 与 128。

**子系统三 设计与实践**

- 分工：描述子组件只负责“位图→向量”，量化组件只负责“向量→Int8 + 范数”；两者都不接触检索与存储。
- 共同保证：四种算法输出都可归约为定长向量或定长位串，且每种算法的 `dims` 固定、可被 `SKM1` 记录。
- 设计理念：用多个轻量描述子和可插拔分派覆盖不同场景，而不是训练模型；这让库保持零依赖，并可在任何 JS 运行时执行。
- 可迁移实践：给描述子定义“算法 ID → 维度 → 评分函数”的注册表，并用同一输入快照跑全部算法。适用于离线或浏览器内轻量检索；代价是每个算法都要维护；更简单替代是只保留 `hybrid`；最小契约是算法标签与维度不可变。
- 边界测试：同一查询分别用四种算法，预期 `prepareQuery` 的 `variantCount` 均为 1、`dims` 分别为 164/128/144/64；把 `hybrid` 查询喂给 `hog` 索引，预期抛出算法不匹配错误。

### 子系统四：索引、检索与交付

这一层把描述子组织成可查询、可序列化、可跨线程交付的索引。它不改进位图，只负责“数据放在哪、怎样快速打分、如何安全地跨界”。

#### 组件：索引构建与查询准备

`createIndex` 把三类输入统一成图标项并逐项走流水线；`prepareQuery` 从手绘、SVG 或已有索引的 `id` 生成 `PreparedQuery`。两者都输出“算法标签 + 连续向量”。

```mermaid
flowchart TD
  accTitle: 三种输入如何汇入同一个索引构建循环
  A([SVG 记录]):::entry --> D[统一为图标项]:::core
  B([SVG 数组]):::entry --> D
  C([Iconify 集合]):::entry --> D
  D --> E[逐项光栅化与轮廓化]:::core
  E --> F[计算描述子]:::core
  F --> G[(索引数组与范数)]:::store
```

图中三条输入路径在 `normalizeIndexSource` 汇合。SVG 字符串会被 `parseSvgString` 解析成 `{ id, body, left, top, width, height }`；Iconify 集合只遍历 `icons`，因此 `aliases` 不会进入索引。缺省尺寸按 `height → width → 16` 回退，这是 Iconify JSON 规范里的默认值。

```ts
// src/matcher.ts · normalizeIndexSource 与 createIndex（节选，注释为讲解补充）
if (isIconifyJSON(source)) {
  // Iconify 缺省尺寸按 height → width → 16 回退
  const defaultHeight = source.height ?? source.width ?? 16
  const defaultWidth = source.width ?? defaultHeight
  const defaultLeft = source.left ?? 0
  const defaultTop = source.top ?? 0
  return Object.entries(source.icons).map(([name, icon]) => ({
    id: includePrefix ? `${source.prefix}:${name}` : name,
    body: icon.body,
    width: icon.width ?? defaultWidth,
    height: icon.height ?? defaultHeight,
    left: icon.left ?? defaultLeft,
    top: icon.top ?? defaultTop,
  }))
  // aliases 未在这里展开；需要别名时请在调用前自行合并
}
export function createIndex(source: IndexSource, options: CreateIndexOptions = {}): SketchIndex {
  const icons = normalizeIndexSource(source, options.includePrefix ?? false)
  const algorithm = options.algorithm ?? 'hybrid'
  const useContours = options.extractContours ?? true
  const dims = ALGORITHM_DIMS[algorithm]
  const vectors = new Int8Array(icons.length * dims)
  const norms = new Float32Array(icons.length)
  const descBuf = new Float32Array(dims)
  for (let i = 0; i < icons.length; i++) {
    const bmp = prepareBitmap(rasterizeIconSvg(icons[i], 32, rawBuf), useContours, normBuf, contourBuf)
    const vec = computeDescriptor(bmp, algorithm, descBuf) as Float32Array
    norms[i] = quantizeVector(vec, vectors, i * dims)
    if (options.onProgress && (i & 255) === 255)
      options.onProgress(i + 1, icons.length) // 每 256 个图标回调一次
  }
  options.onProgress?.(icons.length, icons.length)
  return { algorithm, dims, ids: icons.map(i => i.id), vectors, norms }
}
```

查询准备有四种入口：手绘数组、SVG 字符串、`SvgQueryInput`、`{ index, id }`。前三者走栅格化与描述子，最后一个直接复制索引里已存的向量，不重新光栅化；`mirror` 与 `rotate` 只影响前三者，`id` 查询不会自动生成变体。

```mermaid
flowchart TD
  accTitle: 查询准备如何生成镜像与旋转变体
  A([查询输入]):::entry --> B{查询类型}:::core
  B -->|已有 id| C[复用已存向量]:::ok
  B -->|新输入| D[栅格化与轮廓化]:::core
  D --> E[按需生成旋转]:::core
  E --> F[按需镜像变体]:::core
  F --> G[/PreparedQuery/]:::ok
```

图中“按需生成旋转”先产出 0°/90°/180°/270° 四个变体；“按需镜像变体”再对现有全部变体逐个水平翻转。因此 `mirror` 单独开启是 2 个变体，`rotate` 单独开启是 4 个，两者都开是 8 个——代码与实测的 `variantCount` 都是 1/2/4/8。

```ts
// src/matcher.ts · buildQueryVariants（节选，注释为讲解补充）
function buildQueryVariants(base: RasterBitmap, mirror: boolean, rotate: boolean): RasterBitmap[] {
  const variants: RasterBitmap[] = [base]
  if (rotate) {
    const r90 = rotateBitmap90CW(base)
    const r180 = rotateBitmap90CW(r90)
    const r270 = rotateBitmap90CW(r180)
    variants.push(r90, r180, r270)
  }
  if (mirror) {
    // 先旋转再镜像：两者同开时得到 4 个旋转 × 2 个镜像 = 8 个变体
    const len = variants.length
    for (let i = 0; i < len; i++)
      variants.push(mirrorBitmapHorizontal(variants[i]))
  }
  return variants
}
// prepareBitmapQuery：先归一化与轮廓化，再生成变体，最后逐个算描述子与量化
const prepared = needsCanonicalPrepare ? prepareBitmap(bitmap, true) : bitmap
const variants = buildQueryVariants(prepared, mirror, rotate)
```

**设计与实践**

- 核心设计：索引只存规范方向；镜像与旋转在查询侧即时生成，`id` 查询直接复用已存向量。
- 必须保持：`includePrefix` 只影响 Iconify 输入的 ID；缺省 viewBox 规则与 Iconify 规范一致；变体顺序固定以便多索引比较。
- 可迁移实践：索引只存规范方向，镜像与旋转在查询侧按需展开。适用于姿态能力可选、查询量可控；代价是变体数线性放大打分成本；更简单替代是只支持默认方向；最小契约是 `algorithm/dims/variantCount`。
- 边界测试：同一查询分别开启 `mirror`、`rotate`、两者，预期变体数为 2/4/8；对 `lucide` 的 `arrow-right` 查 `arrow-left` 并开启 `mirror: true`，预期前者进入结果前列；用 `prepareQuery({ index, id })` 时 `variantCount` 恒为 1。

#### 组件：Top-K 评分与结果合并

用途是把 `PreparedQuery` 与一个或多个同算法索引比较，返回按分数降序的 `SketchMatch[]`。`match` 默认返回 60 条，`matchById` 默认 12 条且排除自身；`mergeMatches` 对两个已排序列表去重合并，保留每个 ID 的最高分。

```mermaid
flowchart TD
  accTitle: 单次查询的 TopK 评分与剪枝
  A([PreparedQuery]):::entry --> B{算法与维度一致}:::core
  B -->|否| C[抛出错误]:::danger
  B -->|是| D[逐图标点积或汉明]:::core
  D --> E{超过当前阈值}:::core
  E -->|否| D
  E -->|是| F[插入 TopK 并收紧阈值]:::core
  F --> D
  D --> G[/排序后的匹配/]:::ok
```

图上“逐图标点积或汉明”按算法分派：向量算法先取点积，再乘 `1 / qNorm` 与 `1 / norm` 得到余弦；dHash 直接对字节做 XOR 后查 256 项 popcount 表。阈值在余弦空间维护为 `minTopScore * 2 - 1`，因此每轮只需比较余弦，不必先映射到 `[0, 1]`；只有超过阈值才真正插入并可能收紧阈值。

```ts
// src/matcher.ts · scoreIndexVectorsSingle（节选，注释为讲解补充）
let minCos = minTopScoreRef.value > -Infinity ? minTopScoreRef.value * 2 - 1 : -Infinity
for (let i = 0; i < count; i++) {
  if (hasFilters && shouldSkipId(ids[i], filter)) continue
  const norm = norms[i]
  if (norm < 1e-8) continue // 零向量（空图标）直接跳过，避免除零
  const dot = dotInt8Single(qVecs, vecs, i * dims, dims, dims8)
  const cos = (dot * invQNorm) / norm
  if (cos > minCos) {
    const sim = (cos + 1) * 0.5
    const nextMin = insertTopK(top, limit, ids[i], sim)
    if (nextMin > minTopScoreRef.value) {
      minTopScoreRef.value = nextMin // 阈值只在结果变好时收紧
      minCos = nextMin * 2 - 1
    }
  }
}
```

`insertTopK` 在列表未满时直接追加，填满的那一刻排序一次；已满后从末尾向前挪位插入并挤出最后一名，返回新的第 K 名分数。`mergeMatches` 假定输入按分数降序，用双指针归并并按 `id` 去重，因此它的结果与直接合并索引再查询一致。

```ts
// src/matcher.ts · insertTopK（节选，注释为讲解补充）
function insertTopK(top: SketchMatch[], limit: number, id: string, score: number): number {
  const len = top.length
  if (len < limit) {
    top.push({ id, score })
    if (len + 1 === limit) {
      top.sort((a, b) => b.score - a.score) // 第一次填满时排序
      return top[limit - 1].score
    }
    return -Infinity // 未满时不设阈值
  }
  // 已满：从后向前找插入位置，更差的项被挤出
  let pos = limit - 1
  while (pos > 0 && top[pos - 1].score < score) {
    top[pos] = top[pos - 1]
    pos--
  }
  top[pos] = { id, score }
  return top[limit - 1].score
}
```

**设计与实践**

- 核心设计：一次遍历完成 Top-K 插入与阈值收紧；未满时不做剪枝，填满后阈值只增不减。
- 必须保持：`limit` 先被钳到 `min(limit, totalCount)`；算法与维度不一致立即抛错；`matchById` 排除自身 ID。
- 可迁移实践：把“候选打分”和“阈值维护”分开写，阈值与返回分数保持同一量纲。适用于全量扫描加小 K；代价是每个候选仍至少做一次点积；更简单替代是全部打分后排序；最小契约是 `insertTopK` 返回新的第 K 名分数。
- 边界测试：索引含 3 个图标、`limit` 设为 10，预期返回 3 条并按降序；`limit: 0` 预期返回空数组；`minScore` 设为 0.999999 时结果只包含真正达到阈值的条目；`matchById('plus')` 结果不含 `plus`。

#### 组件：SKM1 序列化

`serializeIndex` 把 `SketchIndex` 写成 `ArrayBuffer`，`deserializeIndex` 反向恢复，`isSketchIndexBuffer` 只检查头部。它在装载时重算范数，并直接以视图方式共享输入缓冲。

```mermaid
flowchart TD
  accTitle: SKM1 索引的装载与校验顺序
  A([ArrayBuffer]):::entry --> B{长度与魔数}:::core
  B -->|失败| C[抛出格式错误]:::danger
  B -->|通过| D[校验版本与算法]:::core
  D --> E[校验 ID 数与向量长度]:::core
  E --> F[零拷贝切出向量视图]:::store
  F --> G[重算 L2 范数]:::core
  G --> H[/SketchIndex/]:::ok
```

图的顺序与 `deserializeIndex` 一致：先查长度与 `SKM1` 魔数，再查版本 1 与算法码，然后解码换行分隔的 ID 并核对数量，最后核对向量字节数是否足够。校验只保证“可读”，不保证“未被篡改”：文件里没有校验和或签名，材料未提供完整性机制。

```text
偏移   长度        字段
0      4           magic = "SKM1"（小端 0x314D4B53）
4      1           version = 1
5      1           algorithm 码（hybrid=0, distance-grid=1, hog=2, dhash=3）
6      2           dims（uint16 小端）
8      4           icon 数量（uint32 小端）
12     4           ID 文本字节数（uint32 小端）
16     idsPadded   UTF-8 换行分隔 ID，补齐到 4 字节
16+..  count*dims  连续向量（Int8Array 或 dHash 的 Uint8Array）
```

```ts
// src/binary.ts · serializeIndex 与 deserializeIndex（节选，注释为讲解补充）
const idsBytes = encoder.encode(index.ids.join('\n'))
const idsPaddedLen = (idsBytes.byteLength + 3) & ~3 // ID 区补齐到 4 字节
const vecBytes = new Uint8Array(index.vectors.buffer, index.vectors.byteOffset, index.vectors.byteLength)
const buffer = new ArrayBuffer(16 + idsPaddedLen + vecBytes.byteLength)
const view = new DataView(buffer)
view.setUint32(0, SKETCH_INDEX_MAGIC, true)
view.setUint8(4, VERSION)
view.setUint8(5, ALGO_TO_CODE[index.algorithm])
view.setUint16(6, index.dims, true)
view.setUint32(8, index.ids.length, true)
view.setUint32(12, idsBytes.byteLength, true)
out.set(idsBytes, 16)
out.set(vecBytes, 16 + idsPaddedLen)

// 装载侧：向量直接映射到输入缓冲，不做拷贝
const vectors = new Int8Array(bytes.buffer, bytes.byteOffset + vecOffset, expectedVecBytes)
// 范数不入盘，装载时逐向量重算，以换取更小的文件
for (let i = 0; i < count; i++) { /* 累加 vectors[i*dims + j] 的平方，再开方 */ }
```

**设计与实践**

- 核心设计：固定 16 字节头、换行分隔的 ID 区、连续向量区；范数不落盘，装载时重算。
- 必须保持：头部字段的小端序与偏移；`idsPaddedLen` 的 4 字节补齐；向量字节数等于 `count * dims`。
- 可迁移实践：把“格式校验”和“数据完整性校验”分开设计。适用于自己生成、自己加载的可信索引；代价是输入缓冲被索引长期引用；更简单替代是装载时复制向量；最小契约是魔数、版本、算法、维度、数量、长度六个字段。
- 边界测试：构造 `byteOffset` 非 0 的 `Uint8Array` 子数组调用 `deserializeIndex`，预期仍能正确读出向量；把缓冲中首个向量字节改为 `42`，预期已装载索引的 `vectors[0]` 随之变化——这验证零拷贝别名；截断任意 1 字节，预期抛出 `truncated descriptor payload`。

#### 组件：Worker 索引客户端

当图标集很大时，`createWorkerIndexer` 把“建索引 + 序列化”放进 Web Worker，并在 Worker 不可用或构造失败时回退到主线程同步构建。它暴露的唯一状态是懒创建的 Worker 实例与挂起请求表。

```mermaid
stateDiagram-v2
  accTitle: Worker 索引器生命周期
  [*] --> 未启动
  未启动 --> 构建中: 首次构建
  构建中 --> 已就绪: 返回缓冲
  已就绪 --> 构建中: 再次构建
  构建中 --> 已就绪: 业务错误
  构建中 --> 未启动: 崩溃重置
  构建中 --> 已销毁: dispose
  已就绪 --> 已销毁: dispose
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未启动 | 首次 `build` 前，或 Worker 崩溃、构造失败后 | 没有 Worker 实例；构造失败时改用主线程同步构建 | 调用 `build` |
| 构建中 | 请求已 `postMessage` 且未收到响应 | 请求登记在 `pendingRequests`；没有超时与取消协议 | 等待响应、调用 `dispose` |
| 已就绪 | 收到缓冲，或收到带 `error` 的业务错误响应 | Worker 实例保留，可继续复用 | 继续 `build`、调用 `dispose` |
| 已销毁 | `dispose` 被调用 | Worker 被 `terminate`，挂起请求全部以 `Sketch worker disposed` 拒绝 | 重新创建 indexer |

```mermaid
sequenceDiagram
  accTitle: 主线程如何通过 Worker 构建并转移索引
  box 主线程
    participant App as 应用
    participant Idx as WorkerIndexer
  end
  box Worker
    participant W as 作用域
    participant Core as 索引流水线
  end
  App->>Idx: build 图标集
  alt Worker 可用
    Idx->>W: 发送带 requestId 的请求
    W->>Core: createIndex
    Core-->>W: SketchIndex
    W->>W: serializeIndex
    W-->>Idx: transfer SKM1 缓冲
    Idx-->>App: 返回 ArrayBuffer
  else Worker 不可用
    Idx->>Core: 主线程同步构建
    Core-->>Idx: SketchIndex
    Idx->>Idx: serializeIndex
    Idx-->>App: 返回 ArrayBuffer
  end
```

图中两条路径的出口相同：都返回 `SKM1` 缓冲。区别是同步回退会占住主线程，而 Worker 路径允许同时挂起多个 `build` 请求，靠递增的 `requestId` 关联响应。Worker 崩溃时，`error` 监听器会拒绝**所有**挂起请求并丢弃实例；业务错误只拒绝对应请求，实例继续可用。源码没有实现请求超时、重试与单请求取消，材料未说明这些能力。

```ts
// src/worker.ts · registerSketchWorker 与 createWorkerIndexer（节选，注释为讲解补充）
target.addEventListener('message', (event) => {
  const { requestId, source, options } = event.data
  try {
    const index = createIndex(source, options)
    const buffer = serializeIndex(index)
    // Transferable：缓冲所有权移交主线程，不再复制
    target.postMessage({ requestId, buffer }, [buffer])
  }
  catch (error) {
    // 构建失败只回错误对象，避免 Worker 作用域未捕获异常
    target.postMessage({ requestId, error: error instanceof Error ? error.message : String(error) })
  }
})
// 客户端：Worker 崩溃时所有挂起请求一起失败，并允许下次重建
workerInstance.addEventListener('error', (err) => {
  for (const pending of pendingRequests.values())
    pending.reject(new Error(err.message || 'Sketch worker crashed'))
  pendingRequests.clear()
  workerInstance = null
})
```

**设计与实践**

- 核心设计：懒创建 Worker；请求用 `requestId` 关联；失败按“业务错误保留实例、崩溃丢弃实例、销毁拒绝全部”处理。
- 必须保持：`build` 返回的永远是已序列化的 `ArrayBuffer`；`dispose` 之后不得有静默悬挂的 Promise。
- 可迁移实践：给跨线程 RPC 明确三条失败路径——远端业务错误、远端崩溃、本地销毁，并为每条路径定义 pending 表的清理责任。适用于构建耗时明显大于消息往返；代价是缺少超时与取消；更简单替代是主线程直接 `createIndex`；最小契约是 `requestId`、`error`、`dispose`。
- 边界测试：在 `Worker` 未定义的 Node 环境调用 `build`，预期不创建 Worker 并成功返回 `SKM1` 缓冲；让 `createWorker` 抛错，预期同样回退；伪造一个永久不回的 Worker，`dispose` 后预期挂起 Promise 被拒绝；让 Worker 返回业务错误，预期 `build` 拒绝且下一次 `build` 仍复用实例。

**子系统四 设计与实践**

- 分工：索引组件负责“输入→向量”，评分组件负责“查询 + 索引→Top-K”，交付组件负责“索引→字节→线程”。评分只依赖 `SketchIndex` 与 `PreparedQuery`，不感知文件格式与 Worker。
- 共同保证：所有检索入口最终都汇聚到 `scorePrepared`，算法与维度校验只有这一处；所有跨线程数据都是 `SKM1` 缓冲。
- 设计理念：把可变状态压到最小（Worker 闭包与查询局部变量），让索引对象尽量只读、可共享；代价是缓冲别名与无超时 RPC 需要调用方自律。
- 可迁移实践：把检索库定义成“内存索引对象 + 稳定字节格式 + 传输层”三层，并让传输层可退化为同步调用。适用于浏览器与 Node 共用；代价是维护格式版本与线程协议；更简单替代是只在主线程、只保留内存索引；最小契约是 `SketchIndex`、`SKM1` 与 `build/dispose`。
- 边界测试：对同一图标集分别走 `createIndex` 直查、`serializeIndex` 后 `deserializeIndex` 再查、Worker 构建后再查，预期三条路径的 Top-K 结果与分数一致；多索引场景下一个索引算法不同，预期评分抛出 `Query algorithm ... does not match index`。

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 缩小图标集后的分支复现
  N0["两笔加号用例"]
  N1["图标集"]
  N2["默认参数"]
  N3["分支"]
  N4["本机复现"]
  N0 -->|缩小到 3 个图标| N1
  N0 -->|保持默认| N2
  N0 -->|覆盖每个分支| N3
  N3 -->|几秒内复现| N4
```

沿用前面的两笔加号用例，只是把图标集缩小到 3 个图标（`plus`、`circle`、`arrow-right`），其余参数保持默认：`hybrid`、`extractContours: true`、`limit: 3`。这样每个分支都可以在本机几秒内复现。

### 链路一：启动时建索引

读图目标：看清一次同步建索引中谁调用谁、数据在哪一步变成向量。

```mermaid
sequenceDiagram
  accTitle: 启动时如何把图标集构建成索引
  participant App as 应用
  participant M as createIndex
  participant R as 光栅化
  participant P as 预处理
  participant D as 描述子
  App->>M: 传入图标集与选项
  loop 每个图标
    M->>R: 解析并绘制 32 方图
    R-->>M: 墨迹位图
    M->>P: 归一化与轮廓化
    P-->>M: 规范位图
    M->>D: 计算并量化描述子
    D-->>M: Int8 向量与范数
  end
  M-->>App: SketchIndex
```

链路从 `createIndex(source, { algorithm: 'hybrid' })` 开始，全部调用同步执行。`normalizeIndexSource` 先把图标集变成 `IconSvgInput[]`，随后每个图标依次经过 `rasterizeIconSvg → prepareBitmap → computeDescriptor → quantizeVector`，产物写入同一个 `vectors` 与 `norms` 数组。

```mermaid
flowchart TD
  accTitle: 建索引如何提交与失败
  N0["建索引"]
  N1["ids 元素"]
  N2["向量块 i dims"]
  N3["异常向上抛"]
  N4["已处理项丢弃"]
  N5["整体替换引用"]
  N0 -->|写入元素| N1
  N0 -->|写入位置| N2
  N0 -->|失败时| N3
  N3 -->|已处理项丢弃| N4
  N0 -->|需原子发布| N5
```

这里的“状态提交点”只有两处：`ids[i]` 与向量块的 `i * dims` 位置；`rawBuf`、`normBuf`、`contourBuf`、`descBuf` 是复用缓冲，不会进入索引。失败行为是“异常向上抛、已处理项丢弃”，因此建索引不是事务性的；需要原子发布时应先建完再整体替换引用。

```ts
// 示例：构建并序列化（对应 src/matcher.ts 的 createIndex 与 src/binary.ts 的 serializeIndex）
import { createIndex, serializeIndex } from 'sketch-svg-match'

const index = createIndex(iconifySet, { algorithm: 'hybrid', includePrefix: true })
const buffer = serializeIndex(index)
console.log(index.ids.length, buffer.byteLength) // 用于确认索引规模与字节数
```

### 链路二：查询成功路径

读图目标：两笔手绘坐标如何变成 `PreparedQuery`，再变成排序后的匹配。

```mermaid
sequenceDiagram
  accTitle: 两笔手绘加号如何得到 TopK 匹配
  participant App as 工作台
  participant M as match
  participant Q as prepareQuery
  participant D as 描述子
  participant S as scorePrepared
  App->>M: 两笔手绘坐标
  M->>Q: 指定算法与变体开关
  Q->>Q: 清洗并栅格化为 32 方图
  Q->>Q: 归一化与轮廓化
  Q->>D: 计算 hybrid 描述子
  D-->>Q: 164 维向量
  Q-->>M: PreparedQuery
  M->>S: 传入索引与查询
  S-->>M: TopK 与分数
  M-->>App: plus 排第一
```

`match` 先决定算法：若输入是 `PreparedQuery` 就直接评分，否则从索引用 `algorithm` 发起 `prepareQuery`。两笔手绘先由 `rasterizeStrokes` 画到 32×32 位图（此时已居中），再被轮廓化，最后生成 164 维 `hybrid` 向量；`scorePrepared` 只在索引内的三个图标上逐一点积。

本次实测输出为 `plus: 0.989`、`arrow-right: 0.780`、`circle: 0.505`。注意“状态提交”只发生在 `prepareQuery` 返回的 `PreparedQuery` 上，评分阶段不改索引；`top` 与阈值对象是 `scorePrepared` 的局部变量，调用结束即丢弃。

```ts
// 示例：查询与可观察输出（对应 src/matcher.ts 的 match）
const matches = match(index, [
  [[50, 12], [51, 88]],
  [[14, 51], [87, 49]],
], { limit: 3 })
console.log(matches)
// 实测 3 图标小集：plus 0.989 / arrow-right 0.780 / circle 0.505
```

::success[3 图标小集上 plus 得分 0.989，排序符合预期]

### 链路三：空输入与算法不匹配

读图目标：空输入和算法标签不一致时，责任落在哪个函数。

```mermaid
sequenceDiagram
  accTitle: 查询阶段的空输入与算法不匹配
  participant App as 应用
  participant M as match
  participant Q as prepareQuery
  participant S as scorePrepared
  App->>M: 空笔画数组
  M->>Q: 准备查询
  Q-->>M: null
  M-->>App: 空数组
  App->>M: hog 的 PreparedQuery
  M->>S: 直接评分
  S-->>M: 抛出算法不匹配
  M-->>App: Error
```

空手绘在 `prepareQuery` 里被判为 `!strokes.length || !strokes.some(s => s.points.length > 0)`，`match` 收到 `null` 后返回 `[]`；算法不匹配则由 `scorePrepared` 抛出 `Query algorithm (hog) does not match index (hybrid)`。需要单独纠正的是：空 SVG 字符串不会被这一步拦下，而是继续走完预处理。

```ts
// src/matcher.ts · match（节选，注释为讲解补充）
export function match(index: SketchIndex | readonly SketchIndex[], query: MatchQuery, options: MatchOptions = {}): SketchMatch[] {
  if (isPreparedQuery(query))
    return scorePrepared(index, query, options) // 预计算查询直接进入评分
  const algorithm = getAlgorithmFromTarget(index)
  if (!algorithm)
    return []
  const prepared = prepareQuery(query, { algorithm, mirror: options.mirror, rotate: options.rotate })
  if (!prepared)
    return [] // 空手绘会走到这里
  return scorePrepared(index, prepared, options)
}
```

空 SVG 在不同算法下的行为并不一致：向量算法会得到零范数查询并被评分循环跳过，dHash 却没有范数守卫，全零哈希仍会与每个图标比较汉明距离。

```mermaid
flowchart TD
  accTitle: 空 SVG 查询在不同算法下的分支
  A([空 SVG 查询]):::entry --> B{算法有范数守卫}:::core
  B -->|向量算法| C[零范数被跳过 返回空]:::danger
  B -->|dhash| D[全零哈希参与汉明比较]:::warn
  D --> E[/返回虚假高分/]:::danger
```

实测 3 图标小集上，`hybrid`、`hog`、`distance-grid` 对空 SVG 都返回空数组；`dhash` 则返回 `square: 0.711`、`plus: 0.609`、`circle: 0.547`。 ==dHash 没有零范数守卫，空输入必须由调用方过滤==，否则界面会把“什么都没画”展示成一组看似可信的匹配。

::warning[空 SVG 查询在 dHash 下会返回 0.5 到 0.7 的假匹配]

```ts
// 建议在调用侧补的守卫（基于源码行为，并非仓库现有 API）
function hasDrawableInput(input: string | { svg?: string, body?: string }): boolean {
  const svg = typeof input === 'string' ? input : input.svg ?? input.body ?? ''
  // dHash 没有零范数守卫，空 SVG 会得到全零哈希并产生假匹配
  return /<(path|circle|ellipse|rect|line|polyline|polygon)\b/i.test(svg)
}
```

### 链路四：Worker 构建失败与恢复

读图目标：区分“业务错误”与“Worker 崩溃”两种失败，并看清挂起请求由谁清理。

```mermaid
sequenceDiagram
  accTitle: Worker 构建失败与恢复的责任划分
  participant App as 应用
  participant Idx as WorkerIndexer
  participant W as Worker
  App->>Idx: build 损坏图标集
  Idx->>W: 发送请求
  W-->>Idx: 返回 error
  Idx-->>App: reject 具体错误
  Note over Idx: 实例保留 可再次构建
  App->>Idx: build 新图标集
  Idx->>W: 复用实例
  W-->>Idx: 返回 SKM1 缓冲
  Idx-->>App: resolve 缓冲
  Note over Idx: 若收到 error 事件则清空挂起并丢弃实例
```

业务错误由 Worker 内的 `try/catch` 转成 `{ requestId, error }`，只拒绝对应请求；Worker 级 `error` 事件则让 `createWorkerIndexer` 拒绝所有挂起请求、清空 `pendingRequests` 并置空实例，下一次 `build` 重新创建。`dispose` 走同一清理路径，错误信息换成 `Sketch worker disposed`；源码没有超时、重试与单请求取消，材料未说明这些能力。

```ts
// src/worker.ts · createWorkerIndexer（节选，注释为讲解补充）
workerInstance.addEventListener('message', (event) => {
  const { requestId, buffer, error } = event.data
  const pending = pendingRequests.get(requestId)
  if (!pending) return
  pendingRequests.delete(requestId)
  if (error || !buffer)
    pending.reject(new Error(error || 'Empty worker response')) // 业务错误只拒绝当前请求
  else
    pending.resolve(buffer)
})
// dispose：先终止 Worker，再拒绝全部挂起请求，避免 Promise 悬挂
dispose() {
  if (workerInstance) { workerInstance.terminate(); workerInstance = null }
  for (const pending of pendingRequests.values())
    pending.reject(new Error('Sketch worker disposed'))
  pendingRequests.clear()
}
```

**核心运行链路 设计与实践**

- 同步链路（建索引、评分）没有中间提交点，失败即整次调用失败；异步链路唯一的共享状态是 `pendingRequests`。
- 责任划分：空手绘由 `prepareQuery` 返 `null`，算法不匹配由 `scorePrepared` 抛错，Worker 业务错误由请求本身承担，崩溃与销毁由 `createWorkerIndexer` 统一清理。
- 可迁移实践：把“输入非法”“契约不匹配”“远端失败”“本地取消”四类失败分开建模，并为每类指定唯一的责任函数。适用于任何带 RPC 的索引构建；代价是要维护四套错误信息；更简单替代是统一 reject 一个错误；最小契约是“每个挂起请求最终必定 settle”。
- 边界测试：空手绘返回 `[]`；`hog` 查询对 `hybrid` 索引抛错；`dhash` 空 SVG 返回假匹配（应在调用侧补守卫）；Worker 崩溃后下一次 `build` 成功。

## 关键机制与设计取舍

### 机制：纯 TS 光栅化的覆盖率合成

读图目标：SVG 的颜色与透明度最终如何变成单一标量墨迹。

```mermaid
flowchart TD
  accTitle: 填充与描边如何合成为 0 到 1 的墨迹
  A([填充与描边]):::entry --> B[生成图层覆盖率]:::core
  B --> C{有遮罩或透明度}:::core
  C -->|是| D[乘亮度遮罩后混合]:::core
  C -->|否| E[直接写入位图]:::core
  D --> F[/最终墨迹值/]:::ok
  E --> F
```

这条路径把“颜色”剥离掉，只保留不透明度与亮度：普通图标中任何非 `none`、`transparent` 的颜色贡献都是 1，双色图标靠 `opacity` 衰减，`<mask>` 靠亮度乘进 alpha。因此 SVG 与手绘最终都只是 `[0,1]` 的墨迹强度，颜色语义不参与匹配。

代价是二义性：深色实心形状与浅色描边经过轮廓化后可能相似，源码没有颜色通道来区分它们。收益是跨风格匹配；源码只在单次绘制内维护 `scratchLayer`，没有并发保护，浏览器主线程或单 Worker 内同步执行是它成立的前提。

```ts
// src/svg-rasterizer.ts · paintPolylines（节选，注释为讲解补充）
const fillAlpha = style.opacity * style.fillOpacity
const strokeAlpha = style.opacity * style.strokeOpacity
const hasVisibleFill = isVisiblePaint(style.fill) && fillAlpha > 0
// line 与 polyline 不支持填充，只描边
const hasFill = hasVisibleFill && tag !== 'line' && tag !== 'polyline'
const hasStroke = isVisiblePaint(style.stroke) && strokeAlpha > 0
if (hasFill)
  paintFill(data, size, style, polylines, fillAlpha, maskMode, resolvedMask)
if (hasStroke || (!hasFill && !maskMode && hasVisibleFill))
  paintStroke(data, size, scale, style, polylines, hasStroke ? strokeAlpha : fillAlpha, maskMode, resolvedMask)
```

- **源码事实**：mask 通过 `parseColorLuminance` 支持命名色、十六进制与 `rgb()/rgba()`，未知颜色返回 1；渐变与 `url()` 填充在材料中未实现。
- **设计推断**：把图形统一成覆盖率而非颜色，是为了让“匹配”只关心形状；作者原意未在注释中说明，属于从行为反推。
- **边界**：`paintSpan` 乘 0.5 依赖“每条扫描线两个子行”，若改成单行扫描必须同步改系数，否则覆盖率整体翻倍并在截断处失真。

### 机制：跨风格轮廓归一化

读图目标：实心、描边、双色图标如何被压到同一个轮廓域。

```mermaid
flowchart TD
  accTitle: 不同画法如何被映射到同一轮廓域
  A([实心或描边图标]):::entry --> D[统一 32 方图]:::core
  B([双色半透明图标]):::entry --> D
  D --> E[内部梯度求轮廓]:::core
  E --> F[保留微弱内部值]:::core
  F --> G{峰值偏暗}:::core
  G -->|是| H[峰值归一化]:::core
  G -->|否| I[/轮廓位图/]:::ok
  H --> I
```

`extractContours` 用 3×3 腐蚀求内部梯度：填充区内部 `v - minN = 0`，只剩 `0.08 * v` 的微弱信号；边界处 `minN ≈ 0`，差值被 `edgeGain = 1.8` 放大并截断到 1。薄描边的像素周围通常存在 0 邻居，因此几乎原样保留。

对半透明双色图标，整图峰值低于 1 时按峰值反向缩放，避免“淡色图标”在余弦里永远打不过“实色图标”。==轮廓化只保留形状与位置，实心与空心的区别被压缩成 0.08 的权重==；这是跨风格匹配的代价，也是它能把手绘与实心图标放到一起的原因。

```ts
// 简化示意：按 src/preprocess.ts 的 extractContours 重写的最小版本
function contourize(src: Float32Array, size = 32, edgeGain = 1.8, interior = 0.08): Float32Array {
  const out = new Float32Array(size * size)
  let peak = 0
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x
      const v = src[i]
      if (v <= 0.01) continue
      let minN = v
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          // 真实源码对内部像素直接取 3×3 最小值，对边界像素做钳位
          const nx = Math.min(size - 1, Math.max(0, x + dx))
          const ny = Math.min(size - 1, Math.max(0, y + dy))
          minN = Math.min(minN, src[ny * size + nx])
        }
      }
      const value = Math.min(1, (v - minN) * edgeGain + minN * interior)
      out[i] = value
      if (value > peak) peak = value
    }
  }
  if (peak > 0.05 && peak < 0.99) {
    for (let i = 0; i < out.length; i++) out[i] /= peak // 双色图标按峰值归一
  }
  return out
}
```

- **源码事实**：查询侧始终轮廓化（`prepareBitmap(bitmap, true)`），索引侧可用 `extractContours: false` 关闭；这个开关不写进 `SKM1`。
- **设计推断**：README 明确说轮廓化是为了让描边、实心、双色与手绘进入同一视觉域；峰值归一化是为双色与半透明图标补对比度。
- **风险**：两侧开关不一致时自匹配分数不再恒为 1；空输入也不会被轮廓化拒绝，叠加 dHash 就会产生假匹配。

::principle[轮廓化只在查询与索引同时开启或同时关闭时成立]

### 机制：Int8 量化与余弦 Top-K 检索

读图目标：量化后的向量如何被评分，阈值在何时收紧。

```mermaid
flowchart TD
  accTitle: 余弦分数如何映射并收紧阈值
  A([量化点积]):::entry --> B[乘两个范数倒数得余弦]:::core
  B --> C[映射到 0 到 1]:::core
  D[(当前第 K 名分数)]:::store --> E{新分数更高}:::core
  C --> E
  E -->|否| F[丢弃该图标]:::warn
  E -->|是| G[插入并收紧阈值]:::core
  G --> D
```

向量算法把每个候选的 `dot * invQNorm * invNorm` 当作余弦，再线性映射到 `[0,1]`。`minTopScoreRef` 保存的是映射后的分数，`minCos` 则是它的逆映射；每轮只在 `cos > minCos` 时调用 `insertTopK`，所以阈值只会收紧、不会放松。

剪枝的正确性依赖 `insertTopK` 返回“新的第 K 名分数”：列表未满时返回 `-Infinity`，此时不更新阈值；填满后每次插入都会返回第 K 名，只有它变大才更新 `minTopScoreRef`。==未填满 K 条之前不剪枝==，因此小索引上的查询成本是线性全扫。

```ts
// 简化示意：按 src/matcher.ts 的 scoreIndexVectorsSingle 重写的最小 TopK 循环
function topK(
  query: { q: Int8Array, qNorm: number },
  idx: { vectors: Int8Array, norms: Float32Array, ids: string[] },
  dims: number,
  k: number,
) {
  const top: { id: string, score: number }[] = []
  let threshold = -Infinity // 映射后的分数，0.5 约等于无关
  for (let i = 0; i < idx.ids.length; i++) {
    const norm = idx.norms[i]
    if (norm < 1e-8 || query.qNorm < 1e-8) continue // 空图标不参与评分
    let dot = 0
    for (let j = 0; j < dims; j++) dot += query.q[j] * idx.vectors[i * dims + j]
    const score = ((dot / (query.qNorm * norm)) + 1) * 0.5
    if (top.length === k && score <= threshold) continue // 低于第 K 名就跳过
    top.push({ id: idx.ids[i], score })
    top.sort((a, b) => b.score - a.score)
    if (top.length > k) top.pop()
    if (top.length === k) threshold = top[k - 1].score // 只有填满后才收紧
  }
  return top
}
```

| 选择 | 收益 | 代价 | 何时需要重审 |
| --- | --- | --- | --- |
| Int8 按向量峰值缩放 | 每维 1 字节，精度按峰值分配 | 与 Float32 余弦存在量化误差 | 维度很低或需要严格保序时 |
| 预计算范数 | 每个候选少算一次平方和 | 索引多 4 字节/图标，装载要重算范数 | 索引来自只读 BLOB 时 |
| 单次遍历 + 阈值剪枝 | 毫秒级查询，无需堆结构 | 未满 K 时不剪枝；变体数线性放大 | 查询量极大且 K 固定时 |
| 余弦映射到 `[0,1]` | 与 dHash 的相似度同尺度 | 分数不是概率，0.5 不代表 50% 置信度 | 需要把分数当阈值语义时 |

### 机制：SKM1 零拷贝与 Worker 交接

读图目标：索引字节如何从 Worker 传到主线程，并在主线程被解析成可直接打分的结构。

```mermaid
sequenceDiagram
  accTitle: SKM1 缓冲如何跨 Worker 边界零拷贝交接
  participant App as 主线程
  participant Idx as WorkerIndexer
  participant W as Worker
  participant Core as 索引流水线
  App->>Idx: build 图标集
  Idx->>W: 请求带 requestId
  W->>Core: createIndex
  Core-->>W: SketchIndex
  W->>W: serializeIndex
  W-->>Idx: transfer SKM1 缓冲
  Idx-->>App: 返回 ArrayBuffer
  App->>App: deserializeIndex 共享视图
```

`serializeIndex` 只写头部、ID 与量化向量，不写范数，也不写颜色或轮廓选项；`deserializeIndex` 校验后直接把向量段映射为 `Int8Array` 或 `Uint8Array` 视图，范数重新计算。`worker.ts` 以 Transferable 方式把同一块 `ArrayBuffer` 交给主线程，主线程再用视图读取它。

因此索引与缓冲共享内存：==把 SKM1 缓冲交由不可变约定或复制一份，是调用方的责任==。文件格式也没有校验和与签名，::warning[SKM1 缓冲与装载后的索引共享内存，改写缓冲会改变索引]。它解决的是体积与装载速度，不是内容完整性。

```ts
// 简化示意：按 src/binary.ts 的 deserializeIndex 读取头部并切片向量
const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
if (bytes.byteLength < 16 || view.getUint32(0, true) !== 0x314D4B53 || view.getUint8(4) !== 1)
  throw new Error('Invalid sketch index')
const algorithm = ['hybrid', 'distance-grid', 'hog', 'dhash'][view.getUint8(5)]
const dims = view.getUint16(6, true)
const count = view.getUint32(8, true)
const idsLen = view.getUint32(12, true)
const vecOffset = 16 + ((idsLen + 3) & ~3)
const ids = new TextDecoder().decode(bytes.subarray(16, 16 + idsLen)).split('\n')
if (ids.length !== count || bytes.byteLength < vecOffset + count * dims)
  throw new Error('Truncated sketch index')
// 零拷贝：视图直接指向输入缓冲，修改缓冲会改变索引
const vectors = algorithm === 'dhash'
  ? new Uint8Array(bytes.buffer, bytes.byteOffset + vecOffset, count * dims)
  : new Int8Array(bytes.buffer, bytes.byteOffset + vecOffset, count * dims)
```

- **源码事实**：没有校验和、压缩与签名；版本固定为 1；ID 用换行分隔，因此 ID 本身不能含换行，否则装载时的数量校验会失败。
- **设计推断**：该格式面向“自己构建、自己加载”的静态资源，而不是不可信下载；这一点由无完整性校验推断而来。
- **边界**：Worker 没有超时、取消与重试；`dispose` 只保证拒绝挂起请求，不保证远端已停止计算（`terminate` 由浏览器执行）。

## 实践建议与设计启示

### 接入与运行边界

读图目标：最小接入需要哪些组件，以及 Node、浏览器主线程、Worker 三处的运行边界。

```mermaid
flowchart LR
  accTitle: 最小接入需要哪些文件和组件
  A([安装依赖]):::entry --> B[准备图标 JSON]:::entry
  B --> C[[createIndex 构建]]:::core
  C --> D[(序列化缓冲)]:::store
  D --> E[装载与查询]:::core
  E --> F([返回匹配]):::ok
```

最小接入只需要三样东西：`sketch-svg-match` 包、一份 Iconify JSON 或 `Record<id, svg>`、以及一个存放 `SKM1` 缓冲的位置。构建期用 `createIndex` + `serializeIndex` 生成缓冲，运行期用 `deserializeIndex` 装载后 `match`；关键词匹配与向量检索都被封装在库内。

```mermaid
flowchart TD
  accTitle: 三种运行环境的进程边界与数据交接
  subgraph Browser[浏览器主线程]
    UI[查询与评分]:::entry
  end
  subgraph Worker[Web Worker]
    IDXW[索引构建]:::async
  end
  subgraph Build[Node 构建期]
    BLD[预生成 SKM1]:::core
  end
  UI -->|发送请求| IDXW
  IDXW -->|转移缓冲| UI
  BLD -->|静态文件| UI
```

运行边界有三处：Node 构建期只负责生成 `SKM1` 文件；浏览器主线程负责装载与查询；Web Worker 负责按需构建。三者之间只传递 `ArrayBuffer` 与纯数据结构，没有共享 DOM 或原生对象；因此同一份 `src/` 代码可以在三处复用。

```bash
# 安装（README 使用 pnpm；npm/yarn 亦可）
pnpm add sketch-svg-match
# 可选：仅在需要 Worker 构建时使用子路径
# import { registerSketchWorker } from 'sketch-svg-match/worker'
```

```ts
// 构建期：Node 脚本生成 public/sketch-index.bin（示例，非仓库文件）
import { icons as lucide } from '@iconify-json/lucide'
import { createIndex, serializeIndex } from 'sketch-svg-match'
import { writeFileSync } from 'node:fs'

const index = createIndex(lucide, { algorithm: 'hybrid', includePrefix: true })
writeFileSync('public/sketch-index.bin', new Uint8Array(serializeIndex(index)))
```

```ts
// 运行期：浏览器装载并查询（示例，非仓库文件）
import { deserializeIndex, isSketchIndexBuffer, match } from 'sketch-svg-match'

const buf = await (await fetch('/sketch-index.bin')).arrayBuffer()
if (!isSketchIndexBuffer(buf)) throw new Error('索引缓冲无效')
const index = deserializeIndex(buf)
const matches = match(index, [
  [[50, 12], [51, 88]],
  [[14, 51], [87, 49]],
], { limit: 10 })
console.log(matches[0]) // { id: 'lucide:plus', score: ... }
```

```text
接入所需的最小文件职责
public/sketch-index.bin   ← 构建期生成的 SKM1 缓冲，可由 Worker 构建替代
src/sketch-worker.ts      ← 调用 registerSketchWorker()，仅 Worker 构建时需要
src/main.ts               ← deserializeIndex() + match()
```

### 选型决策：四种描述子怎么选

```mermaid
flowchart TD
  accTitle: 描述子选型如何二选一
  N0["四种描述子"]
  N1["体积与速度"]
  N2["怕偏移"]
  N3["看细节"]
  N4["hybrid"]
  N0 -->|先筛选| N1
  N1 -->|怕偏移| N2
  N1 -->|看细节| N3
  N2 -->|最后落到| N4
  N3 -->|最后落到| N4
```

读图目标：先按体积与速度筛选，再按“怕偏移”还是“看细节”二选一，最后落到 `hybrid`。

```mermaid
flowchart TD
  accTitle: 四种描述子的选型决策
  A([选择算法]):::entry --> B{优先体积和速度}:::core
  B -->|是| C[dhash 64 字节]:::ok
  B -->|否| D{更怕笔迹偏移}:::core
  D -->|是| E[distance-grid]:::ok
  D -->|否| F{更看重细节结构}:::core
  F -->|是| G[hog 128 维]:::ok
  F -->|否| H[hybrid 164 维]:::ok
```

先用默认 `hybrid` 建立基线，再按约束收缩：带宽或首屏体积优先选 `dhash`，笔迹偏移大选 `distance-grid`，图标以细线几何为主选 `hog`。无论选哪种，==查询与索引必须同算法==，因为 `PreparedQuery` 的维度与算法标签会在评分前被核对；镜像与旋转是可选的查询侧成本。

| 约束或症状 | 选择 | 代价 | 验证方法 |
| --- | --- | --- | --- |
| 索引体积必须最小、查询最快 | `dhash` | 只有相对排序；空 SVG 有假匹配 | 先过滤空输入，再看 Top-5 命中；实测小集 `plus` 0.916 |
| 手绘抖动、笔画整体错位 | `distance-grid` | 方向信息弱，相似形状易混 | 对同一批图标加抖动重新查询，比较 Top-5 |
| 细线结构、直边图标为主 | `hog` | 对整体偏移敏感 | 用旋转或平移后的查询检查分数跌幅 |
| 没有明确偏好 | `hybrid` | 构建最慢、索引最大（164 B/图标） | 对真实图标集跑 README 的 accuracy 脚本 |

### 排障路径：从症状到检查

```mermaid
flowchart TD
  accTitle: 排障检查顺序
  N0["是否抛错"]
  N1["是否为空"]
  N2["分数与姿态开关"]
  N0 -->|再判断| N1
  N1 -->|最后检查| N2
```

读图目标：先判断是否抛错，再判断是否为空，最后才检查分数与姿态开关。

```mermaid
flowchart TD
  accTitle: 匹配异常的排查路径
  A([匹配结果异常]):::entry --> B{抛出错误}:::core
  B -->|是| C[核对算法与维度]:::warn
  B -->|否| D{结果为空}:::core
  D -->|是| E[检查空查询与过滤]:::warn
  D -->|否| F[检查坐标与变体开关]:::warn
```

先按是否抛错分叉：`Error: Query algorithm ... does not match index` 只可能来自查询与索引算法或维度不一致；结果为空的常见原因是空手绘、过滤集合过窄或 `limit: 0`。分数低但非空时，再查坐标尺度、是否开启镜像旋转、以及索引是否用过 `extractContours: false`。

| 可观察症状 | 源码依据或可能原因 | 下一步检查 |
| --- | --- | --- |
| 手绘查询返回空数组 | `prepareQuery` 对空笔迹返回 `null`，`match` 返回 `[]` | 打印笔画数、每笔点数与 `limit` |
| 抛出 `Query algorithm ... does not match index` | `scorePrepared` 比较 `algorithm` 与 `dims` | 核对 `prepareQuery` 的 `algorithm` 与索引是否一致 |
| dHash 对空 SVG 返回 0.5–0.7 | 全零哈希没有范数守卫；实测 `circle` 0.547、`square` 0.711 | 调用前过滤空字符串或空位图 |
| 相似图标不出现 | 未开启 `mirror` / `rotate`，索引只存规范方向 | 开启变体并确认查询来源方向 |
| 实心图标自匹配低于 1 | 索引 `extractContours: false`，查询默认轮廓化 | 两侧同时关闭或同时开启 |
| 主线程卡顿 | `createWorkerIndexer` 回退到同步构建（Worker 不可用或构造抛错） | 检查 `globalThis.Worker` 与打包后的 worker 入口 |
| SKM1 装载抛错 | 魔数、版本、ID 数或向量长度校验失败；ID 不能含换行 | 检查文件完整性与生成端版本 |
| 装载后索引内容变化 | 零拷贝视图与输入缓冲共享内存，缓冲被改写 | 复制缓冲，或约定缓冲不可变 |
| Worker `build` 永久不返回 | 源码没有超时与取消协议 | 在调用侧加超时，必要时 `dispose` 后重建 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 输入是受控的 Iconify SVG 子集 | 自研光栅器：形状→折线→覆盖率→位图 | 需要 `<use>`、渐变、CSS 时换用 canvg 或浏览器 Canvas | 用真实图标集跑位图快照与差异率 |
| 手绘、描边、实心、双色混杂 | 统一 32×32、3 像素边距、轮廓化与峰值归一 | 图标风格单一时可关闭轮廓，但查询与索引必须同时关；换分辨率要重调 padding 与 `edgeGain` | 同形状不同画法的 Top-1 命中率 |
| 低带宽、毫秒级查询 | Int8 按峰值量化 + 预计算范数 + 阈值剪枝 | 维度更高或需要精确排序时改 Float16/Float32，或交给专门向量库 | 与 Float32 精确 Top-K 的重合率 |
| 索引由自己构建、静态下发 | 16 字节头 + 连续向量 + 零拷贝视图 + Transferable | 不可信来源或持久缓存需加校验和/签名，或装载时复制向量 | 篡改单字节应能失败；修改缓冲不应影响索引（加复制后） |
| 索引只存规范方向，姿态可选 | 查询侧生成 1/2/4/8 个变体，`prepareQuery` 可跨索引复用 | 镜像查询占比高时改为预存变体或缓存 `PreparedQuery` | 变体数与耗时的线性关系 |
| 建索引会阻塞主线程 | 懒启动 Worker、业务错误保留实例、崩溃丢弃实例、销毁拒绝全部 | 需要取消、超时、重试时增加 AbortSignal 与请求租约 | 挂起时 `dispose` 必须 reject；崩溃后下一次 `build` 成功 |
| 零依赖是硬约束 | 纯 TS、无 DOM、可同构运行 | 允许依赖时可换 maturity 更高的解析器与向量检索库 | 对比体积、速度与 SVG 覆盖率 |

**可以简化的条件**

- 图标风格统一（全描边或全实心）且规模不大：关闭轮廓提取，甚至省掉光栅化，直接用现成位图或归一化坐标。
- 图标少于几千个：不必序列化，内存里 `createIndex` 后直接 `match`，也不必引入 Worker。
- 不需要镜像与旋转：保持 1 个变体；开启后变体数会变成 2、4 或 8，打分成本线性放大。
- 只匹配自己构建的索引：可跳过额外完整性校验，但仍建议保留 `deserializeIndex` 的长度检查。
- 只需要“找相似图标”而不是手绘：用 `matchById` 直接复用已存向量，避免重新光栅化。

```mermaid
flowchart TD
  accTitle: 迁移步骤
  N0["固定数据契约"]
  N1["替换实现"]
  N0 -->|再替换| N1
```

::principle[迁移时先固定数据契约，再替换实现]

## 参考来源

### 相关高星 GitHub 仓库

- [made-in-common/icones](https://github.com/made-in-common/icones)：sketch-svg-match 的宿主应用，README 列出 Draw-to-Search 与 Similar Icons，可对照本文匹配链路的真实落地场景。
- [kirel/detexify-next](https://github.com/kirel/detexify-next)：TypeScript/Svelte 的手写符号分类重建，含 Web Worker 与从 Haskell 移植的 DTW 分类器，可对照“笔画序列匹配”与“位图描述子匹配”两条路线。
- [kirel/detexify-hs-backend](https://github.com/kirel/detexify-hs-backend)：旧版 Detexify 的 Haskell 服务端分类器，可对照“服务端分类”与“浏览器内索引”的架构差异。
- [iconify/tools](https://github.com/iconify/tools)：导入、清理、校验并导出 Iconify JSON 的工具链，帮助理解本文光栅器为何只面对受控 SVG 子集。
- [iconify/iconify](https://github.com/iconify/iconify)：Iconify 通用图标框架，图标数据与渲染分离、按需加载，可与本文本地 `SKM1` 索引方案对照。
- [canvg/canvg](https://github.com/canvg/canvg)：在 Canvas 上解析并渲染 SVG 的 JavaScript 库，可对照自研零依赖光栅器与复用 Canvas 2D 的取舍。

### 相关深度文章与官方资料

- [IconifyJSON type](https://iconify.design/docs/types/iconify-json.html)：说明 `icons`/`aliases` 结构、默认 16×16 viewBox 与 `hFlip`/`vFlip`/`rotate` 语义，帮助理解索引构建的输入与变体来源。
- [MDN：fill-rule](https://developer.mozilla.org/en-US/docs/Web/SVG/Reference/Attribute/fill-rule)：给出 `nonzero` 与 `evenodd` 的判定规则，对应光栅器扫描线填充的两种配对方式。
- [Histograms of Oriented Gradients for Human Detection](https://inria.hal.science/inria-00548512)：HOG 原始论文页面，帮助理解梯度方向分箱与空间分箱的设计动机。
- [OpenCV：distanceTransform](https://docs.opencv.org/4.x/d7/d1b/group__imgproc__misc.html)：说明距离变换的精确定义与倒角近似，对应本文的 Chamfer 50/71 两遍扫描。
- [Kind of Like That](https://www.hackerfactor.com/blog/index.php?/archives/529-Kind-of-Like-That.html)：dHash 的原始说明，并指出它对缩放稳定、对旋转不稳定，解释了查询侧为何需要旋转变体。
- [MDN：Using Web Workers](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers)：说明 Worker 通信与 Transferable 零拷贝转移，对应 `SKM1` 缓冲跨线程交接。
</｜｜DSML｜｜ parameter>
