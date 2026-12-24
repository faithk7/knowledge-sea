---
slug: pixel-grove-code-sprite-architecture
title: Pixel Grove 源码导读：20,000 个代码精灵的生成、懒加载与浏览器内导出
summary: 以 goemon-labs/pixel-grove 为样本，拆解 4,000 个主题、5 种画风的代码化精灵如何经清单分片、批次加载、12fps 调度与浏览器内 GIF/ZIP 编码完成从浏览到下载的闭环，并标明帧周期、共享画布与静态 OGP 的工程边界。
topics:
- open-source
tags:
- animation
- canvas
- cc0
- gamedev
- javascript
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/goemon-labs/pixel-grove
  references: []
  generated_at: 2026-12-24T09:19:34.999Z
---

## 核心结论

Pixel Grove 的核心不是“会画像素”，而是把一个 20,000 项的素材库拆成可增量加载的静态图：**清单先行、批次按需、画布共享、导出留在浏览器**。

- ==运行时零位图，不等于仓库零图片==。页面绘制不读取精灵 PNG，但仓库仍保存 4,000 张 OGP 卡片和 2 张站点预览 PNG。
- ==首屏只下载当前视口附近的批次脚本==，而不是 186.2 MB 的全部精灵代码。
- ==每个精灵都是一个 `draw(frame)` 函数==；它返回工厂内部的同一张画布，调用方必须立即消费。
- ==浏览、分享和导出共用同一套精灵工厂==；区别只在入口、缓存和输出容器。

::principle[先索引后按需加载，最后在浏览器内完成导出]

## 背景

[goemon-labs/pixel-grove](https://github.com/goemon-labs/pixel-grove) 是一个纯静态的动画像素素材目录：4,000 个主题，每个主题 5 种画风，共 20,000 个精灵；CC0 许可，12fps，无框架依赖。当前快照为 `0e55412`，仓库没有 `package.json`，也没有可见的构建脚本。

站点同时服务三类读者。游戏开发者要找到某个精灵，预览、复制 JS 或下载 GIF；社交爬虫要读取分享链接的标题与图片；编码 Agent 则可通过根目录的 `llms.txt` 枚举主题和用法。三者被压在同一个静态站点里，这是架构的第一约束。

| 静态资产 | 数量 | 体积 | 作用 |
| --- | --- | --- | --- |
| `collection/*.js` | 2,000 个批次脚本 | 186.2 MB（不含清单） | 20,000 个精灵工厂 |
| `collection/catalog.js` | 1 | 233 KB | 400 个批次、4,000 个主题的清单 |
| `ogp/*.png` | 4,000 | 121.9 MB | 分享卡片图 |
| `s/*/index.html` | 4,000 | 12.8 MB | 静态分享页 |
| `llms.txt` | 1 | 370 KB | 面向编码 Agent 的主题索引 |

核心矛盾很直接：不能把 20,000 张图或 186.2 MB 的 JS 一次塞给浏览器，又没有服务端可以按请求裁剪。项目用“静态清单 + 分片脚本 + `IntersectionObserver`”把加载推迟到真正需要时，再用浏览器内编码器补齐下载能力。

==没有服务端时，加载与编码都必须发生在浏览器==

## 系统全景

先看一个真实用例。开发者打开目录，搜索 `fox`，进入「森のキツネ」的 16-bit 详情，复制 JS 或导出动图；同一时间，社交爬虫访问 `/s/fox/`，在不执行 JavaScript 的前提下需要拿到标题和预览图。站点只有静态文件，所有计算都必须发生在浏览器或预生成阶段。

**系统边界**因此被切成三块：静态站点只读地提供入口、清单、批次和分享资产；浏览器运行时拥有全部交互状态与导出逻辑；本地磁盘只承接最终 Blob。下面的组件图只画依赖方向，不画调用次数。

```mermaid
flowchart TD
  accTitle: 静态资产与浏览器运行时的边界
  subgraph Static[静态站点]
    Page[入口页]:::entry
    Data[(清单与批次)]:::store
    Share[静态分享页]:::core
    OGP[(OGP 图片)]:::store
  end
  subgraph Browser[浏览器]
    Runtime[目录运行时]:::core
  end
  Disk[(本地磁盘)]:::external
  Page -->|启动| Runtime
  Runtime -->|清单先行| Data
  Runtime -->|批次按需| Data
  Share -->|跳转| Page
  Share -->|预览| OGP
  Runtime -->|导出| Disk
```

静态部分无状态，因此可以长期缓存；浏览器运行时持有搜索、选择、缓存和播放状态；磁盘只接收导出产物。`Page --> Runtime` 表示入口页里的内联脚本开始执行，不是一次网络请求。

启动时，入口页先加载较小的清单和可选的 `showcase.js`，等用户滚动后再加载批次。`catalog.js` 失败会显示“素材加载失败”；`showcase.js` 失败则被静默忽略，因为画廊不是主功能。

以下源码节选来自当前快照；中文注释为讲解补充，非仓库原文。

```js
// index.html: 启动顺序（节选）
renderStaticText();
syncRoute();
loadScript("showcase.js").catch(() => {});
loadScript("collection/catalog.js").catch(() => {
  $("#notice").hidden = false;
  $("#notice").textContent = t().loadErr;
});
```

| 子系统 | 功能 | 核心组件与入口 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 发现层 | 目录索引 | `pixelCatalog` | 入口页启动 | 批次清单 → 4,000 行条目 | `allItems` | `collection/catalog.js` |
| 发现层 | 分享入口 | 静态页 | 爬虫、浏览器 | 主题 key → meta 或重定向 | 无 | `s/<key>/index.html` |
| 素材层 | 像素生成 | `make` / `draw(frame)` | 渲染、详情、导出 | 帧号 → Canvas | 工厂内 canvas | `collection/*.js` |
| 素材层 | 批次加载 | `fetchBatch` | 渲染、详情、导出 | 批次号与画风 → makers | `batchCache` | `index.html` |
| 运行时 | 目录渲染 | `renderPage` | 搜索、筛选、翻页 | 当前页条目 → 卡片与画布 | `filtered`、`painted` | `index.html` |
| 运行时 | 详情与深链 | `openModal`、`openFromUrl` | 点击、URL 参数 | key 与 style → 弹窗与历史 | `activeRow`、`activePart` | `index.html` |
| 导出层 | 静态导出 | `canvasToSvg`、`canvasToPngBytes` | 详情、批量 | Canvas → SVG 或 PNG 字节 | `activePart` | `index.html` |
| 导出层 | 动图归档 | `encodeAnimatedGif`、`makeZip` | 批量下载 | 帧数组、条目 → GIF 或 ZIP | 局部数组 | `index.html` |

这样划分是为了让“可缓存内容”和“可变状态”分开：`collection/` 与 `s/` 可以整目录替换，浏览器状态则在刷新后归零。若把目录索引放进页面 HTML，125 KB 的入口会膨胀，且每次新增素材都要改入口；若把渲染和导出放到服务端，就失去纯静态托管的前提。

::success[首屏只请求清单与视口附近的批次，不下载全量精灵]

## 核心组件逐一拆解

### 子系统一：静态目录与发现层

这个子系统只回答两个问题：“有哪些精灵”和“分享某个精灵时给别人看什么”。前者由一份生成好的 JS 清单承担，后者由 4,000 个预生成 HTML 页承担。

#### 清单与索引

读图目标：只存索引的清单如何把 400 个批次摊平成 4,000 行。

```mermaid
flowchart TD
  accTitle: 批次清单如何展开成可搜索条目
  A([目录清单]):::entry --> B[遍历批次]:::core
  B --> C[按偏移补编号]:::core
  C --> D[合并画风版本]:::core
  D --> E[(条目数组)]:::store
  E --> F[搜索排序分页]:::core
```

`from` 是批次内第一个条目的全局编号，`offset` 决定条目的 `n = from + offset`；这使 10 个精灵共享一份批次脚本，又能保持 1 到 4,000 的连续 ID。`ready` 中的时间戳既判断某个画风是否存在，也直接拼进脚本 URL 的 `?v=` 参数。

每个条目都持有同一个 `group` 对象，因此 5 个画风、版本号和文件名不会复制 4,000 份。`terms` 经过 NFKC、大小写归一与日文假名折叠，供后续的 `words.every(...)` 多词搜索使用；搜索不查询服务端。清单加载失败时，页面只显示错误提示，不会伪造空目录。

::principle[清单只保存索引与版本，不承担渲染]

```js
// collection/catalog.js: pixelCatalog 载荷（节选，单行 JSON 已重排）
window.pixelCatalog({
  batches: [{
    from: 1,
    items: [
      ["knight", "緋羽の騎士", "人物"],
      ["fox", "森のキツネ", "動物"]
      // 同一批次共 10 个主题
    ],
    ready: {
      "16bit": 1797484440221, "8bit": 1797484440368,
      "mono": 1797484440532, "hi": 1797484440706,
      "iso": 1797484440859
    }
  }],
  updated: 1797974273752
});
```

| 用法 | 触发 | 输入 | 可观察输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 初始索引 | 启动时加载清单 | 400 个批次 | 4,000 个 `allItems` | 显示加载失败，无卡片 |
| 搜索 | 输入关键词 | 归一化后的多个词 | 过滤并重排 `filtered` | 空结果提示 |
| 画风切换 | 点击画风页签 | `activeStyle` | 只保留该画风可用的条目 | 当前页归零 |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 用一份可整文件替换的清单，把“目录数据”从页面逻辑中剥离。 |
| 必须保持 | 每个条目的 `n` 唯一，`group.ready` 与实际脚本文件一致；失败必须可重试。 |
| 防住故障 | 避免把 20,000 个精灵写进入口 HTML，也避免客户端拼接文件名时丢失版本。 |
| 迁移实践 | 多对象目录可复用“清单 + 版本号”；代价是清单与文件需一起发布，简单替代是单文件小目录。最小契约是清单无副作用、失败可重载。 |
| 边界测试 | 删除一个批次文件后刷新，再重新筛选；预期卡片显示失败占位，重试时重新发起请求。 |

#### 静态分享页

读图目标：4,000 个独立分享页如何同时服务爬虫与浏览器。

```mermaid
sequenceDiagram
  accTitle: 分享页如何同时服务爬虫与浏览器
  participant C as 社交爬虫
  participant S as 静态分享页
  participant O as OGP 图片
  participant B as 浏览器
  participant R as 目录运行时
  C->>S: 请求分享链接
  S-->>C: 返回固定 meta
  C->>O: 拉取预览图
  B->>S: 打开分享链接
  S-->>B: JS 重定向
  B->>R: 打开 item 参数
```

爬虫不需要执行脚本，因为元数据在 HTML 响应里；浏览器则被送到真正可交互的目录。没有 JavaScript 时，页面仍保留 `<img>` 与“在目录中打开”的链接，至少不会白屏。`?style=` 只有在值属于 5 个合法画风时才会被复制到重定向 URL。这也是 [Open Graph 协议](https://ogp.me/) 要求把元数据写进初始响应的原因。

::warning[元数据若只在客户端写入，社交抓取器通常看不到]

```html
<!-- s/fox/index.html: 初始 HTML 与降级内容（节选） -->
<meta property="og:title" content="森のキツネ (Fox) — 動くドット絵 5画風 | Pixel Grove">
<meta property="og:image" content="https://goemon-labs.github.io/pixel-grove/ogp/fox.png">
<meta name="twitter:card" content="summary_large_image">
...
<body>
  <img src="../../ogp/fox.png" alt="森のキツネ (Fox)">
  <a href="../../?item=fox">Pixel Grove 図鑑で開く</a>
</body>
```

| 访问者 | 读取内容 | 是否执行 JS | 结果 |
| --- | --- | --- | --- |
| 社交爬虫 | 初始 HTML 的 meta | 否 | 生成带图卡片 |
| 普通浏览器 | 重定向脚本 | 是 | 进入目录并打开详情 |
| 禁用 JS 的浏览器 | 静态降级内容 | 否 | 可看预览并手动进入 |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 把社交抓取所需的元数据预生成成静态页面，交互留在目录页。 |
| 必须保持 | 初始 HTML 必须自带绝对 URL 的 OGP 字段，且 key 与 `s/`、`ogp/`、清单一致。 |
| 防住故障 | 避免只在客户端设置 meta 导致分享卡片无图，也避免为每个精灵启动 SSR。 |
| 迁移实践 | 对象少且更新频率低时，静态预生成最简单；代价是文件数线性增长。更简单的替代是只保留首页默认卡片。最小契约是每个分享 URL 返回独立 meta。 |
| 边界测试 | 用 `curl` 且不跟随重定向访问 `/s/fox/`；预期直接看到 `og:image` 与标题。 |

#### 设计与实践：子系统小结

| 维度 | 结论 |
| --- | --- |
| 组件分工 | 清单负责“找得到”，分享页负责“发出去”；两者都不依赖浏览器运行时。 |
| 共同保证 | 主题 key 在索引、脚本路径、分享页和 OGP 图片之间保持稳定映射。 |
| 设计取舍 | 用静态文件的冗余换取无服务端、无构建依赖和可缓存。 |
| 迁移实践 | 内容型站点可先做清单与预生成页；代价是发布原子性，简单替代是动态路由。最小契约是 URL 稳定。 |
| 边界测试 | 新增一个主题后校验清单、`s/`、`ogp/` 三处是否同时存在；预期缺一处即可被脚本发现。 |

### 子系统二：代码化素材与按需加载

这一层把像素存成 JavaScript 里的字符串与绘制函数。浏览器不下载位图，而是下载“如何画”的代码。20,000 个精灵被切成 2,000 个批次文件，再由清单告诉页面何时取哪一片。

#### 精灵工厂

读图目标：无图片请求的工厂如何用固定画布生成一帧。

```mermaid
flowchart TD
  accTitle: 一次 draw 调用如何生成一帧像素
  A([draw frame]):::entry --> B[清空共享画布]:::core
  B --> C[按帧算位移]:::core
  C --> D[逐字符填像素]:::core
  D --> E[(返回同一画布)]:::store
  E --> F[调用方立即绘制]:::ok
```

`tail`、`body`、`head` 等部件各自保存 `x`、`y` 和若干行 ASCII 像素；`dot` 把字符映射为调色板颜色，遇到 `.` 直接跳过。`frame` 不是外部状态，而是帧号：`frame % 32` 决定尾巴摆动，`frame % 48` 决定眨眼。工厂只负责“这一帧长什么样”，12fps 的节奏由调用方决定。

同一主题在 5 种画风下是 5 个独立工厂，不是缩放或换色。以 `fox` 为例，8-bit 画布 20×20，16-bit 为 74×74，mono 为 149×149，hi 为 164×164，iso 为 78×78。分辨率、调色板和像素行都不同，因此清单必须按主题加画风定位，不能只按主题缓存一个函数。

::warning[工厂返回的 canvas 是共享可变对象，不是每帧快照]

```js
// collection/1-16bit.js: fox_16bit 的绘制闭包（节选，注释为讲解补充）
const canvas = document.createElement("canvas");
canvas.width = canvas.height = 74;
const ctx = canvas.getContext("2d");
const palette = { K: "#251728", I: "#fff0cc" /* 其余颜色省略 */ };
const tail = { x: 10, y: 24, rows: [/* 38 行像素图省略 */] };

function dot(x, y, color) {
  if (color === ".") return;
  ctx.fillStyle = palette[color];
  ctx.fillRect(x, y, 1, 1);
}

return function(frame = 0) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const sway = Math.round(4 * Math.sin((frame % 32) * Math.PI / 16 - 0.8));
  // 省略按 sway 逐行偏移 tail 的循环，以及 paint 与像素数组定义
  paint(body);
  paint(head);
  const blink = frame % 48;
  paint(blink === 31 || blink === 32 ? closed : eye);
  return canvas; // 每次返回同一张可变画布
};
```

| 用法 | 触发 | 示例输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 目录预览 | 卡片进入预加载区 | `draw(0)` | 画布插入卡片 | 批次失败显示感叹号 |
| 详情预览 | 打开主题 | `draw(tick)` | 弹窗画布随 12fps 刷新 | 共享画布被后续帧覆盖 |
| 游戏循环 | 调用方自驱 | `ctx.drawImage(draw(frame), x, y)` | 调用方画布出现一帧 | 持有返回引用会被下一次绘制改写 |
| 代码导出 | 点击复制 JS | 源码字符串 | 独立函数文件 | 格式变化可能导致截取失败 |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 把“图形数据”与“帧函数”写进同一文件，运行时不需要加载图片。 |
| 必须保持 | `draw` 返回同一画布时，调用方必须在下次 `draw` 前完成绘制或复制。 |
| 防住故障 | 避免每帧新建 canvas 带来的分配与 GC，也避免误以为返回画布可长期保存。 |
| 迁移实践 | 小尺寸、高频、多状态的精灵适合代码化；代价是源码体积和单调工作面。简单替代是预渲染 PNG 图集。最小契约是 `draw(frame)` 同步返回可用画布。 |
| 边界测试 | 连续调用 `draw(0)`、`draw(1)`，保存第一次返回值；预期引用相同且内容已变，复制后的快照才保持不变。 |

#### 批次加载器

读图目标：每个只含 10 个工厂的批次如何被缓存、去重和重试。

```mermaid
flowchart TD
  accTitle: 批次请求命中缓存还是加载脚本
  A([请求批次]):::entry --> B{缓存有 Promise}:::warn
  B -->|有| C[复用 Promise]:::ok
  B -->|没有| D[注入脚本标签]:::core
  D --> E{加载成功}:::warn
  E -->|成功| F[(写入缓存)]:::store
  E -->|失败| G[删除缓存并抛出]:::danger
```

URL 中的 `?v=` 来自清单的 `ready` 时间戳。时间戳变化时，浏览器视为新资源，旧缓存也不会被误命中。缓存最多保留 120 个条目，超出后删除最早插入的键；这是按“批次文件数量”而不是“精灵数量”计算的上限。

`loadScript` 依赖 `document.currentScript` 把 makers 挂到当前 `<script>` 元素，因此批次文件必须以经典脚本执行，不能当作 ES Module 直接调用。`loadSpritePart` 再用 `row.n - row.group.from` 在 10 个函数中定位，这一步没有越界检查。

::warning[失败 Promise 必须从缓存删除，否则 404 会被永久记住]

```js
// index.html: 批次脚本加载与 FIFO 缓存（节选）
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => { s.remove(); resolve(s.makers); };
    s.onerror = () => { s.remove(); reject(new Error("Load error: " + src)); };
    document.head.append(s);
  });
}

window.pixelBatch = (key, makers) => {
  if (document.currentScript) document.currentScript.makers = makers;
};

function fetchBatch(group, styleKey) {
  const ver = group.ready[styleKey] || 1;
  const path = `collection/${group.from}-${styleKey}.js?v=${ver}`;
  if (!batchCache.has(path)) {
    const p = loadScript(path).catch(err => { batchCache.delete(path); throw err; });
    batchCache.set(path, p);
    if (batchCache.size > 120) batchCache.delete(batchCache.keys().next().value);
  }
  return batchCache.get(path);
}
```

==批次 URL 用 ready 时间戳做版本，资源更新即换键==

| 使用场景 | 请求的画风数 | 依赖的缓存键 | 失败后的表现 |
| --- | --- | --- | --- |
| 卡片懒加载 | 1 | `from-style` | 卡片显示 `!`，重新渲染可重试 |
| 详情初始化 | 5 | 5 个画风 | 主画风失败后弹窗无内容，源码未捕错 |
| 批量导出 | 由选择决定 | 选中主题的画风并集 | 批量框显示保存失败 |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 用 Promise 去重合并并发请求，用 `ready` 时间戳做资源版本。 |
| 必须保持 | 失败 Promise 必须从缓存删除；批次内 makers 顺序必须与 `items` 顺序一致。 |
| 防住故障 | 避免 100 张卡片重复请求同一脚本，也避免 404 被永久缓存。 |
| 迁移实践 | 分片资源可复用“键 + Promise + 失败剔除”；代价是缓存容量与版本键管理。简单替代是一次性打包。最小契约是同一键只发一次请求。 |
| 边界测试 | 同时触发同一批次的两次加载，断言 Network 只有一次请求；再让该 URL 返回 404，重试时应重新发出请求。 |

#### 设计与实践：子系统小结

| 维度 | 结论 |
| --- | --- |
| 组件分工 | 工厂负责“怎么画”，加载器负责“何时取、取哪一片”。 |
| 共同保证 | 同一主题加画风只有一条资源路径；一个批次只下载一次。 |
| 设计取舍 | 以 2,000 个文件换取按需下载和自然缓存，代价是发布时文件多、请求多。 |
| 迁移实践 | 精灵或图表数量大时，按固定桶大小分片；代价是跨桶更新与版本一致性。更简单的替代是单包。最小契约是键可预测、失败可重试。 |
| 边界测试 | 清空缓存后只滚动一屏，统计请求的批次文件数；预期只覆盖视口附近的批次，而不是全部 2,000 个。 |

### 子系统三：交互运行时与深链

运行时把清单变成可操作页面。它不把 4,000 个条目全部渲染成节点，只渲染当前页，再用两个观察器分别控制“何时加载”和“何时动画”。

#### 懒渲染与动画调度

读图目标：当前页卡片如何按视口加载，并在离开视口时停止播放。

```mermaid
flowchart TD
  accTitle: 视口观察器如何决定加载与播放
  A([页面或筛选变化]):::entry --> B[重建当前页卡片]:::core
  B --> C{进入预加载区}:::warn
  C -->|否| D[保留占位]:::warn
  C -->|是| E[加载批次并创建画布]:::core
  E --> F{进入播放区}:::warn
  F -->|否| G[暂停该画布]:::warn
  F -->|是| H[按 12fps 重绘]:::ok
```

每次 `renderPage` 先递增 `renderId`，再清空 `painted`、断开旧观察器。异步加载完成后，如果 `token !== renderId`，说明用户已经翻页、筛选或切换画风，旧结果必须丢弃；只有当前令牌才允许把画布插入 DOM。

`animObserver` 只改 `cv.inView`，不负责加载；`lazyObserver` 触发一次后就 `unobserve`，不负责持续播放。这个分工让“加载”不会因滚回视口而重复，也让“播放”可以随可见性暂停。页面隐藏（`document.hidden`）或用户点击暂停时，定时器直接跳过整轮。

::principle[异步结果只有持有当前渲染令牌才有提交权]

```js
// index.html: renderPage 的懒加载与过期令牌守卫（节选，简化示意）
function renderPage() {
  const token = ++renderId;
  // ...构建当前页卡片...
  card._loadSprite = async () => {
    try {
      const part = await loadSpritePart(row, activeStyle);
      if (token !== renderId) return; // 旧页请求晚到，禁止写回当前 DOM
      const draw = part.make();
      const cv = draw(tick);
      cv.inView = true;
      stage.replaceChildren(cv);
      painted.push({ draw, cv });
      animObserver.observe(cv);
    } catch {
      if (token !== renderId) return;
      stage.innerHTML = `<span style="font-size:11px;color:var(--dim)">!</span>`;
    }
  };
  lazyObserver.observe(card);
}
```

| 状态变化 | 触发者 | 结果 | 约束 |
| --- | --- | --- | --- |
| 渲染新页 | 搜索、筛选、翻页 | `renderId` 递增，旧观察器断开 | 旧请求不得写 DOM |
| 进入预加载区 | 滚动 | 请求一个批次并创建画布 | 每张卡只触发一次 |
| 离开播放区 | 滚动 | `inView` 变为 `false` | 保留画布，不重载 |
| 页面隐藏 | 浏览器 | 定时器跳过重绘 | 返回后继续使用旧帧号 |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 用观察器把“数据加载”和“绘制开销”都限制在视口附近。 |
| 必须保持 | 任何异步加载完成后都必须检查 `renderId`；旧观察器必须在重建前断开。 |
| 防住故障 | 避免 300 张卡片同时创建 Canvas、同时每帧重绘，也避免旧页结果覆盖新页。 |
| 迁移实践 | 长列表可复用“预加载区 + 播放区 + 渲染令牌”；代价是两套观察器与状态。简单替代是分页全量渲染。最小契约是过期结果不可提交。 |
| 边界测试 | 快速翻到第 2 页再回第 1 页，让第 2 页请求延迟返回；预期新页没有第 2 页的画布。 |

#### 详情、深链与分享

读图目标：详情如何先显示主画风，再并行补齐其余四种。

```mermaid
sequenceDiagram
  accTitle: 打开详情时主画风先到其余并行
  participant U as 用户
  participant R as 目录运行时
  participant L as 批次缓存
  participant M as 详情弹窗
  participant H as 浏览器历史
  U->>R: 点击卡片或带参访问
  R->>H: replaceState 写入参数
  R->>L: 请求主画风
  L-->>R: 返回绘制函数
  R->>M: 显示主画风
  R->>L: 并行请求其余四画风
  L-->>R: 返回四份绘制函数
```

详情页有两套 URL 语义。浏览器地址栏用 `?item=fox&style=iso` 表示应用状态，`replaceState` 不刷新页面；对外分享用 `https://.../s/fox/?style=iso`，让爬虫读到 meta。`buildShareUrl` 只对非 16-bit 附加参数。

`openFromUrl` 接受 `item`、`sprite`、`id` 三种参数，先按 key 查，再按数字 ID 查。画风参数非法时回退到 16-bit，再回退到该主题任意可用画风；如果主题不存在，直接忽略，不弹出提示。

::principle[内部状态用查询参数，对外分享用静态路径]

```js
// index.html: 深链解析与分享 URL（节选，顺序有调整）
const params = new URLSearchParams(location.search);
const raw = (params.get("item") || params.get("sprite") || params.get("id") || "").trim();
const row = rowByKey.get(raw.toLowerCase())
  || (/^\d+$/.test(raw) ? rowByNum.get(Number(raw)) : null);
const reqStyle = (params.get("style") || "").trim().toLowerCase();
const targetStyle = (STYLE_MAP[reqStyle] && row.group.ready[reqStyle])
  ? reqStyle
  : (row.group.ready["16bit"] ? "16bit" : CMP_STYLES.find(sk => row.group.ready[sk]));

function buildShareUrl(row, styleKey) {
  const base = `${SHARE_ORIGIN}/s/${row.key}/`;
  return styleKey && styleKey !== "16bit"
    ? `${base}?style=${encodeURIComponent(styleKey)}`
    : base;
}
```

| 入口 | 输入 | 输出 | 失败行为 |
| --- | --- | --- | --- |
| 卡片点击 | `row`、`style` | 弹窗与 5 画风缩略图 | 主画风批次失败时未捕错 |
| 数字深链 | `?item=2` | 对应主题详情 | 不存在则忽略 |
| 画风深链 | `?item=fox&style=iso` | 指定画风详情 | 非法画风回退到 16-bit |
| 分享按钮 | 当前主题与画风 | 静态分享 URL | 不受当前筛选影响 |

::warning[详情路径主画风失败时没有可见错误态]

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 应用状态用查询参数，对外分享用静态路径；两者分离但指向同一主题。 |
| 必须保持 | `activeRow` 只能在当前主题上写 `modalStyleParts`；分享 URL 必须始终能解析到主题。 |
| 防住故障 | 避免旧详情请求覆盖新选择，也避免把 SPA 内部 URL 直接丢给爬虫。 |
| 迁移实践 | 详情页可复用“内部状态 + 对外 canonical”双 URL；代价是路由维护。简单替代是只用一套 URL。最小契约是 canonical 返回独立 meta。 |
| 边界测试 | 打开 A 的详情后立即打开 B，让 A 的慢请求最后返回；预期弹窗仍显示 B，A 的缩略图不出现。 |

#### 设计与实践：子系统小结

| 维度 | 结论 |
| --- | --- |
| 组件分工 | 渲染器控制“何时加载与播放”，详情层控制“选中谁、向哪里分享”。 |
| 共同保证 | 异步结果只在当前页或当前主题上提交；同一主题在详情内只加载 5 个批次。 |
| 设计取舍 | 以两套观察器和两套 URL 语义，换取大目录的响应速度与可分享性。 |
| 迁移实践 | 长列表和详情页可复用“可视区优先级 + 令牌”；代价是更多状态。简单替代是路由驱动整页刷新。最小契约是旧请求不可提交。 |
| 边界测试 | 连续点击多个主题并快速切换画风，断言最终弹窗与分享 URL 始终属于最后一个主题。 |

### 子系统四：浏览器内导出

导出层不依赖服务器，也不引入 GIF 或 ZIP 库。它把 Canvas 转成 PNG、SVG、精灵表，再在需要时编码 GIF 或用存储模式组装 ZIP。

#### 静态帧与矢量导出

读图目标：同一帧如何变成 PNG、SVG 与横向精灵表。

```mermaid
flowchart TD
  accTitle: 一帧画布如何变成 PNG SVG 与精灵表
  A([当前精灵]):::entry --> B[取第零帧]:::core
  B --> C[按倍率放大]:::core
  C --> D{目标格式}:::warn
  D -->|PNG| E[(toBlob 字节)]:::store
  D -->|SVG| F[按行游程编码]:::core
  D -->|精灵表| G[横向拼接帧]:::core
```

SVG 转换读取一次像素矩阵，但不把像素逐格写进产物：它扫描每一行、跳过透明像素、合并连续同色像素，生成 `M{x} {y}h{len}v1h-{len}z`。最终 `<svg>` 带 `shape-rendering="crispEdges"`。

PNG 使用 `imageSmoothingEnabled = false`，因此 2x/4x 放大不会引入插值。`toBlob` 是异步回调且可能返回 `null`；源码没有在单个导出路径里对 `null` 做显式重试，批量路径则把整个流程包进 `try/catch`。`toBlob` 的返回与异常语义见 [MDN 文档](https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/toBlob)。

::warning[toBlob 可能返回 null，导出调用方要处理空结果]

```js
// index.html: canvasToSvg 的逐行游程编码（节选）
for (let y = 0; y < h; y++) {
  let x = 0;
  while (x < w) {
    const i = (y * w + x) * 4;
    if (data[i + 3] < 128) { x++; continue; }
    const r = data[i], g = data[i + 1], b = data[i + 2];
    let end = x + 1;
    while (end < w) {
      const j = (y * w + end) * 4;
      if (data[j + 3] < 128 || data[j] !== r || data[j + 1] !== g || data[j + 2] !== b) break;
      end++;
    }
    const color = "#" + hex2(r) + hex2(g) + hex2(b);
    let arr = byColor.get(color);
    if (!arr) { arr = []; byColor.set(color, arr); }
    arr.push(`M${x} ${y}h${end - x}v1h-${end - x}z`);
    x = end;
  }
}
```

::success[PNG 与 SVG 都由同一帧 Canvas 序列化，不维护第二套图形数据]

| 格式 | 输入 | 输出 | 上限或边界 |
| --- | --- | --- | --- |
| PNG | 当前帧，倍率 1x/2x/4x | 位图 Blob | `toBlob` 可能返回 `null` |
| 精灵表 | 0 到 `frames-1` 帧 | 横向拼图 PNG | 最多 72 帧 |
| SVG | 第 0 帧像素 | 按颜色分组的 path | 单帧，不保留动画 |
| HTML/JS | 工厂源码 | 独立可运行文件 | 依赖源码格式稳定 |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 复用同一张 Canvas，按输出格式做不同序列化，不保存第二套图形数据。 |
| 必须保持 | 导出的第 0 帧必须在读取像素前重绘；放大必须关闭平滑。 |
| 防住故障 | 避免 SVG 为每个像素写一个矩形，也避免透明区域被涂成黑色。 |
| 迁移实践 | 图标或像素画可复用“Canvas 为单一真源 + 多序列化器”；代价是格式覆盖测试。简单替代是只导出 PNG。最小契约是导出不改变源画布。 |
| 边界测试 | 导出带透明像素的 2x PNG 与 SVG，检查背景仍透明、边缘无插值；预期 PNG 尺寸翻倍且 alpha 不变。 |

#### 动图与批量归档

读图目标：批量任务如何逐项生成 GIF 或 PNG，再收束为 ZIP。

```mermaid
sequenceDiagram
  accTitle: 批量导出如何逐项生成并打包
  participant U as 用户
  participant D as 批量任务
  participant L as 批次缓存
  participant E as 编码器
  participant Z as ZIP 构建器
  participant B as 浏览器下载
  U->>D: 选择范围与格式
  D->>D: 计算任务与限额
  loop 每个素材
    D->>L: 加载绘制函数
    L-->>D: 返回 make 与帧数
    D->>E: 生成 PNG 或 GIF
    E-->>D: 返回字节
  end
  D->>Z: 汇总文件条目
  Z-->>D: 返回 ZIP Blob
  D->>B: 触发下载
```

GIF 先统计所有帧中 alpha≥128 的 RGB 频次，按出现次数取前 255 色，索引 0 留给透明；随后用最近邻匹配未出现的颜色，消除同一帧内不同颜色映射不一致的问题。LZW 从 9 位码长开始，字典满 4096 时发清除码并重置。

GIF 的每帧延迟写为 8 厘秒，即 80ms，对应 12.5fps，略快于站点宣称的 12fps（约 83.3ms）。图形控制扩展的 packed 字段写入 `0x09`，表示“恢复背景 + 使用透明色”；循环扩展写 `NETSCAPE2.0` 与无限循环。

::success[实测 48 帧 fox GIF 与含 2 个文件的 ZIP 均可被标准工具读取]

```js
// index.html: encodeAnimatedGif 的 LZW 核心（节选）
let dict = new Map(), nextCode = 258, codeSize = 9;
emit(clearCode, codeSize);
let prefix = indices[0];
for (let i = 1; i < indices.length; i++) {
  const k = indices[i], key = (prefix << 8) | k, found = dict.get(key);
  if (found !== undefined) {
    prefix = found;
  } else {
    emit(prefix, codeSize);
    if (nextCode < 4096) {
      dict.set(key, nextCode++);
      if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
    } else {
      emit(clearCode, codeSize);
      dict = new Map(); nextCode = 258; codeSize = 9;
    }
    prefix = k;
  }
}
emit(prefix, codeSize); emit(eoiCode, codeSize);
```

==GIF 索引 0 固定透明，1 到 255 存储不透明颜色==

ZIP 路径直接以 `compression method = 0` 写入原始字节，只计算 CRC32 与长度；文件名使用 UTF-8 标志位 `0x800`。这使它足以打包 PNG/GIF/JS，但不会减小体积，也没有实现 ZIP64，因此条目数与单文件大小受 16 位/32 位字段约束。

```js
// index.html: makeZip 的条目写入（节选）
for (const [nameStr, raw] of entries) {
  const name = enc.encode(nameStr);
  const data = typeof raw === "string" ? enc.encode(raw) : raw;
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = table[(crc ^ data[i]) & 255] ^ (crc >>> 8);
  const hdr = [u16(20), u16(0x800), u16(0), time, day, u32(~crc),
    u32(data.length), u32(data.length), u16(name.length), u16(0)];
  parts.push(u32(0x04034b50), ...hdr, name, data);
  central.push(u32(0x02014b50), u16(20), ...hdr, u16(0), u16(0), u16(0),
    u32(0), u32(offset), name);
  offset += 30 + name.length + data.length;
}
```

==ZIP 只存储不压缩，体积接近原始文件之和==

| 导出格式 | 批量上限 | 实际限制来源 | 失败反馈 |
| --- | --- | --- | --- |
| JS | 无硬上限 | 逐项加载与文件数 | 批量层显示保存失败 |
| PNG / 精灵表 | 300 | `PNG_BULK_LIMIT` | 超限时按钮禁用 |
| GIF | 30 | `GIF_BULK_LIMIT` | 超限时按钮禁用 |
| 直接多文件下载 | 10 | `DIRECT_DL_LIMIT` | 超出自动回到 ZIP |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 用最小实现覆盖“透明动画、批量归档”两个长尾需求，避免引入运行时依赖。 |
| 必须保持 | GIF 调色板第一项透明、索引从 1 开始；ZIP CRC 与长度必须和实际字节一致。 |
| 防住故障 | 避免透明像素被当作黑色、文件头长度错位、失败后按钮永久禁用。 |
| 迁移实践 | 小文件、低帧数可复用浏览器内编码；代价是主线程 CPU 与格式兼容面。简单替代是引入 worker 库或服务端。最小契约是输出可被标准解码器读取。 |
| 边界测试 | 用 30 帧透明 GIF 与 2 个文件 ZIP 实测：GIF 应为 30 帧、ZIP 应通过 `unzip -t`；本仓库实测 48 帧 fox GIF 可被 Pillow 解码。 |

#### 设计与实践：子系统小结

| 维度 | 结论 |
| --- | --- |
| 组件分工 | 静态序列化负责单帧与矢量，动图/归档负责多帧与多文件。 |
| 共同保证 | 输出格式有明确边界，所有字节都来自当前选中精灵或本批次加载结果。 |
| 设计取舍 | 用自写编码器换取零依赖和离线可用，代价是格式覆盖与主线程阻塞。 |
| 迁移实践 | 导出需求集中在少量格式时可自写；代价是测试成本。简单替代是成熟库。最小契约是标准解码器可打开。 |
| 边界测试 | 导出超过上限的 301 张 PNG，按钮应禁用；再直接调用批量函数，预期当前实现不会二次拦截。 |

## 深入接口与实现

读图目标：清单记录、运行时状态与导出器之间谁依赖谁。

```mermaid
classDiagram
  accTitle: 清单记录运行时状态与导出器的关系
  class CatalogBatch {
    +number from
    +Array items
    +Object ready
  }
  class CatalogRow {
    +number n
    +string key
    +string name
    +string category
    +Object group
    +string terms
  }
  class SpritePart {
    +Function make
    +string id
    +string style
    +number frames
    +string code
  }
  class CatalogRuntime {
    +Array allItems
    +Map rowByKey
    +Map batchCache
    +fetchBatch()
    +loadSpritePart()
  }
  class RenderState {
    +number renderId
    +Array painted
    +Map selectedItems
    +renderPage()
  }
  class DetailState {
    +Row activeRow
    +string activeVariant
    +SpritePart activePart
    +openModal()
  }
  class Exporter {
    +canvasToSvg()
    +encodeAnimatedGif()
    +makeZip()
  }
  CatalogBatch "1" *-- "10" CatalogRow : items
  CatalogRuntime ..> CatalogBatch : ready
  CatalogRuntime ..> SpritePart : 生成
  RenderState ..> SpritePart : make
  DetailState ..> SpritePart : 读取
  Exporter ..> DetailState : activePart
```

项目没有 TypeScript 或编译期类型。图中的类名是对记录与函数簇的映射；组合关系 `CatalogBatch "1" *-- "10" CatalogRow` 表示每批 10 个主题，`CatalogRow` 通过 `group` 指回批次对象。

`CatalogRuntime.loadSpritePart` 把 `ready` 与 `n` 转成 `SpritePart`。后者是 `make`、`id`、`code`、`frames` 的普通对象，不是有方法契约的接口。

| 约束 | 保证方式 | 证据与边界 |
| --- | --- | --- |
| 每个主题有唯一 key | 运行时 Map | `rowByKey` 在 `pixelCatalog` 中按小写 key 建表，没有重复检测 |
| 批次内偏移正确 | 运行时算术 | `fns[row.n - row.group.from]`，越界会得到 `undefined` 并在调用时报错 |
| `draw` 同步可用 | 约定 | `make` 返回函数，无类型签名；异步或返回 Promise 的实现不会被拦截 |
| 旧异步结果不提交 | 运行时令牌 | 目录用 `renderId`，详情用 `activeRow`；两套守卫互不覆盖 |
| 批量上限生效 | UI 状态 | 只通过 `#dlGo.disabled` 禁用按钮；`runBulkDownload` 内部没有二次检查 |
| 画布可变引用 | 约定 | `draw` 返回同一 canvas；没有冻结、克隆或版本号保护 |

这些约束大多靠运行时检查或调用约定，而不是类型系统。迁移到 TypeScript 时，`SpritePart` 与 `CatalogRow` 可以直接建模；但 `renderId`、`activeRow` 这类跨异步的竞态约束仍然需要在运行时显式校验。

## 核心运行链路

### 链路一：从分享链接到五画风详情

读图目标：分享链接如何经过静态页进入运行时并打开详情。

```mermaid
sequenceDiagram
  accTitle: 从分享链接到五画风详情的成功路径
  participant U as 用户
  participant S as 静态分享页
  participant R as 目录运行时
  participant C as 批次缓存
  participant M as 详情弹窗
  U->>S: 打开 s fox
  S-->>U: JS 重定向
  U->>R: 打开 item 参数
  R->>R: 查询 key 并选画风
  R->>C: 请求主画风批次
  C-->>R: 返回 makers
  R->>M: 渲染主画风
  R->>C: 并行请求其余四画风
  C-->>R: 返回四份 makers
```

链接先满足爬虫，再把浏览器送到 `?item=`；静态页不持有状态。运行时的关键提交点是 `activeRow` 与 `activeStyle`，它们决定弹窗显示哪一行、哪个画风。

```js
// index.html: openFromUrl 的查找与回退（节选）
const params = new URLSearchParams(location.search);
const reqStyle = (params.get("style") || "").trim().toLowerCase();
const raw = (params.get("item") || params.get("sprite") || params.get("id") || "").trim();
if (!raw) return;
const row = rowByKey.get(raw.toLowerCase())
  || (/^\d+$/.test(raw) ? rowByNum.get(Number(raw)) : null);
if (!row) return;
const targetStyle = (STYLE_MAP[reqStyle] && row.group.ready[reqStyle])
  ? reqStyle
  : (row.group.ready["16bit"] ? "16bit" : CMP_STYLES.find(sk => row.group.ready[sk]));
```

### 链路二：批次失败与缓存重试

读图目标：批次失败后，谁删除缓存、谁显示占位、谁负责重试。

```mermaid
sequenceDiagram
  accTitle: 批次失败后卡片如何重试
  participant U as 用户
  participant R as 渲染器
  participant C as 批次缓存
  participant N as 静态主机
  U->>R: 滚动到卡片
  R->>C: 请求批次
  C->>N: GET 批次脚本
  N-->>C: 返回 404
  C->>C: 删除失败 Promise
  C-->>R: 抛出错误
  R->>U: 卡片显示感叹号
  U->>R: 翻页或重新筛选
  R->>C: 再次请求
  C->>N: 再次 GET
  N-->>C: 返回 200
  C-->>R: 返回 makers
  R->>U: 重绘画布
```

失败责任按层划分：静态主机负责返回资源，`fetchBatch` 负责缓存失败与重试，`renderPage` 负责局部占位。详情路径没有对应的 `catch`，因此 `openModal` 中的 `loadOne` 拒绝不会显示弹窗级错误；批量路径会捕获并写入状态栏。

```mermaid
stateDiagram-v2
  accTitle: 批次请求的缓存生命周期
  [*] --> 未请求
  未请求 --> 加载中: 首次请求
  加载中 --> 已缓存: 成功
  加载中 --> 失败: 失败
  失败 --> 加载中: 再次请求
  已缓存 --> 已缓存: 命中
  已缓存 --> 淘汰: 超过 120
  淘汰 --> 未请求
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未请求 | 初次渲染或淘汰后 | 只有卡片占位符 | 滚动触发加载 |
| 加载中 | 首次请求或重试 | Promise 存入 Map，必须保持待定 | 等待；无取消接口 |
| 已缓存 | 脚本成功执行 | 返回 10 个 makers | 后续请求直接复用 |
| 失败 | 网络错误 | Promise 被删除，调用方收到拒绝 | 重新渲染即可重试 |
| 淘汰 | 超过 120 个键 | 删除最早插入的键 | 旧条目重新请求 |

本生命周期没有超时、主动取消或 `AbortController`：请求挂起时 Promise 会一直待在缓存中，直到脚本加载完成或页面关闭。state 图和矩阵中的“失败”只覆盖网络错误，不覆盖这种悬挂。

```js
// index.html: fetchBatch 的错误剔除与 FIFO 淘汰（节选）
const p = loadScript(path).catch(err => {
  batchCache.delete(path); // 让下一次调用重新请求，而不是永久缓存失败
  throw err;
});
batchCache.set(path, p);
if (batchCache.size > 120) batchCache.delete(batchCache.keys().next().value);
return batchCache.get(path);
```

### 链路三：批量导出如何收束

读图目标：批量任务如何加载、编码，并在失败时收口。

```mermaid
sequenceDiagram
  accTitle: 批量导出中的加载编码与失败收口
  participant U as 用户
  participant D as 批量任务
  participant C as 批次缓存
  participant E as 编码器
  participant N as 静态主机
  U->>D: 点击开始
  loop 每个任务
    D->>C: 请求精灵
    C->>N: 可能触发批次加载
    N-->>C: 脚本或 404
    C-->>D: 返回 part 或拒绝
    D->>E: 生成目标格式
    E-->>D: 字节
  end
  alt 全部成功
    D-->>U: 保存 ZIP 或逐个下载
  else 任一失败
    D-->>U: 状态栏显示保存失败
  end
```

任务数超过 1 且在 10 以内时，用户可选直接逐个下载；超过 10 就回到 ZIP。PNG/精灵表超过 300 或 GIF 超过 30 时，启动按钮被禁用，但 `runBulkDownload` 本身没有再次检查，这是界面层约束而非 API 层约束。

```js
// index.html: 批量路径的失败收口（节选）
try {
  for (const [row, sk] of tasks) {
    const part = await loadSpritePart(row, sk);
    const { filename, raw } = await buildSingleFilePayload(row, part);
    entries.push([`${num(row.n)}_${row.key}/${filename}`, raw]);
  }
  const zip = makeZip(entries);
  triggerDownload(/* ... */);
} catch {
  status.textContent = t().dlErr; // 局部失败会终止整批，但不会卡死按钮
} finally {
  btnGo.disabled = false;
  btnCancel.disabled = false;
}
```

## 关键机制与设计取舍

### 机制：代码即素材与帧契约

读图目标：为什么两个周期会让 48 帧导出在首尾相接时跳变。

```mermaid
flowchart TD
  accTitle: 多周期动画的帧数推断边界
  A([尾摆源码]):::entry --> B[周期 32]:::core
  C([眨眼源码]):::entry --> D[周期 48]:::core
  B --> E[取最大模数]:::warn
  D --> E
  E --> F[按 48 帧导出]:::core
  F --> G{首尾相接}:::warn
  G -->|有跳变| H[真实周期 96]:::danger
```

`detectFrames` 先找源码里的“N コマ”注释，再收集所有 `frame % N`，最后取最大值。它假设所有帧相关周期是同一个数；一旦出现两个不同周期，取最大值不等于组合周期，最小公倍数才是。`fox_16bit` 就属于这种情况。

这不是肉眼不可见的细节。无头浏览器中，`fox_16bit` 的 `draw(96)` 与 `draw(0)` 像素一致，`draw(47)` 与 `draw(0)` 有 694 个通道字节不同；`detectFrames` 返回 48。在线预览不按帧数截断，所以不暴露接缝；导出 GIF 却只写 48 帧，循环时第 47 帧会直接跳回第 0 帧。

```js
// index.html: detectFrames（节选）
function detectFrames(code) {
  const comment = code.match(/(\d+)\s*コマ/);
  if (comment) {
    const c = Number(comment[1]);
    if (c >= 6 && c <= 96) return c;
  }
  const mods = [...code.matchAll(/frame\s*%\s*(\d+)/g)]
    .map(m => Number(m[1])).filter(n => n >= 4 && n <= 96);
  return mods.length ? Math.max(...mods) : 24; // 取最大模数，不是最小公倍数
}

// 浏览器控制台验证脚本，非仓库文件
const part = await loadSpritePart(rowByKey.get("fox"), "16bit");
const draw = part.make(), cv = draw(0);
const snap = f => { draw(f); return cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data; };
const diff = (a, b) => {
  const x = snap(a), y = snap(b);
  let n = 0;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) n++;
  return n;
};
console.log(part.frames, diff(47, 0), diff(96, 0)); // 48 694 0
```

```mermaid
sequenceDiagram
  accTitle: canvas 复用与帧内限制
  participant N0 as "调用方"
  participant N1 as "工厂"
  participant N2 as "同一 canvas"
  N0 ->> N1 : 初始化 createElement
  N1 ->> N2 : 创建同一 canvas
  N0 ->> N1 : 每帧调用 draw
  N1 ->> N2 : 清空并重绘
  N2 ->> N0 : 返回同一对象
  N0 ->> N2 : 下一帧前 drawImage
```

另一个契约是返回同一张 canvas。工厂只在初始化时调用一次 `createElement("canvas")`，之后每次 `draw` 都清空并重绘同一对象。它减少了每帧分配，却要求调用方在下一帧前完成 `drawImage`，也不能把返回对象存进数组期待它保留历史帧。

::warning[适用边界：单周期或显式声明帧数时可直接用；多周期应取最小公倍数并设总帧数上限，代价是导出体积与编码时间上升。]

### 机制：切页竞态与渲染令牌

读图目标：切页后旧批次返回时，谁有权写回当前页面。

```mermaid
sequenceDiagram
  accTitle: 切页后旧批次为何不能写回新页面
  participant U as 用户
  participant R as 渲染器
  participant C as 批次缓存
  U->>R: 切到第二页
  R->>R: renderId 加一
  U->>R: 立即切回第一页
  R->>R: renderId 再加一
  C-->>R: 第二页旧请求返回
  alt 令牌不一致
    R->>R: 丢弃旧画布
  else 令牌一致
    R->>U: 注入当前页
  end
```

`renderPage` 在函数入口递增 `renderId`，并把这个值闭包到每张卡片的 `_loadSprite`。加载返回后先比较 `token !== renderId`；不相等就直接返回，不创建 Canvas、不写 `painted`。旧观察器已经在重建前断开，因此也不会继续监听旧节点。

这个守卫只覆盖目录页。详情弹窗使用另一套 `activeRow` 比较，二者不共享令牌。批量导出则没有令牌：它在自己的循环里顺序等待任务，用户改变当前页面筛选不会影响已计算的 `tasks`。

::principle[提交前先核对令牌，而不是给每个请求加锁]

```js
// index.html: renderPage 的过期结果守卫（节选）
const token = ++renderId;
card._loadSprite = async () => {
  try {
    const part = await loadSpritePart(row, activeStyle);
    if (token !== renderId) return; // 旧页结果晚到，不能进入当前 DOM
    const draw = part.make();
    const cv = draw(tick);
    stage.replaceChildren(cv);
    painted.push({ draw, cv });
  } catch {
    if (token !== renderId) return;
    stage.textContent = "!";
  }
};
```

这里的取舍是“最后写入者获胜，但过期写入者被拒绝”。如果没有令牌，快速翻页会让旧页的 20 张卡片插入新页的网格，随后 `painted` 也只能看到其中一部分，画面与计数都会错乱。最低成本的复用方式是把令牌放在“渲染函数入口递增、异步回调入口比较”的位置，而不是给每个请求加锁。

### 机制：GIF 与 ZIP 的浏览器内编码

读图目标：多帧像素与批量文件如何分别变成 GIF 和 ZIP。

```mermaid
flowchart TD
  accTitle: 帧像素如何编码成 GIF89a
  A([多帧像素]):::entry --> B[统计颜色频次]:::core
  B --> C[(255 色调色板)]:::store
  C --> D[索引化与透明]:::core
  D --> E[LZW 变长编码]:::core
  E --> F[GCE 与图像块]:::core
  F --> G([GIF89a Blob]):::ok
```

GIF 编码器先建立一个 256 项全局调色板：索引 0 固定为透明，1 到 255 是出现次数最多的不透明颜色。每帧像素在写入前先查 `colorToIdx`，未命中就做最近邻搜索并缓存结果。帧延迟参数是厘秒，调用处传 8，即 80ms。

LZW 使用 GIF 的变长码：清除码 256、结束码 257、第一个可用码 258；码长从 9 位增长到 12 位。字典达到 4096 时发出清除码并重置。[GIF89a 规范](https://www.w3.org/Graphics/GIF/spec-gif89a.txt)建议编码器在图像数据前写清除码、结束码放在最后，并允许表满时清表；这里的实现与规范一致。

```mermaid
flowchart TD
  accTitle: 批量导出如何组装不压缩的 ZIP
  A([文件名与字节]):::entry --> B[计算 CRC32]:::core
  B --> C[本地文件头]:::core
  C --> D[(原始字节)]:::store
  D --> E[中央目录项]:::core
  E --> F([ZIP Blob]):::ok
```

ZIP 则更简单：每个条目写本地文件头、文件名、原始数据和中央目录项，压缩方法固定为 0。文件名标记 UTF-8，CRC32 由 256 项查找表逐字节计算。没有压缩意味着 ZIP 体积接近原始文件之和，也没有 ZIP64 支持。

```js
// index.html: makeZip 的中央目录字段（节选）
const hdr = [u16(20), u16(0x800), u16(0), time, day, u32(~crc),
  u32(data.length), u32(data.length), u16(name.length), u16(0)];
parts.push(u32(0x04034b50), ...hdr, name, data);
central.push(u32(0x02014b50), u16(20), ...hdr, u16(0), u16(0), u16(0),
  u32(0), u32(offset), name);
offset += 30 + name.length + data.length;
```

这两个编码器的共同取舍是“用最少代码覆盖最常见路径”：GIF 只有全局调色板，没有抖动；ZIP 不压缩，也不支持 ZIP64。

实测 `fox_16bit` 在 1x 下 GIF 为 43,677 字节、48 帧、80ms，2x 下为 99,798 字节；小型 ZIP 通过 `unzip -t`；超过 30 个 GIF 或 300 个 PNG 时按钮禁用。

::warning[批量上限只在界面层生效，函数入口没有二次校验]

### 机制：静态分享页与查询参数深链

读图目标：没有服务端时，一条分享链接如何分别服务爬虫与浏览器。

```mermaid
flowchart TD
  accTitle: 一条分享链接的两种访问路径
  A([访问分享链接]):::entry --> B{访问者类型}:::warn
  B -->|爬虫| C[读取静态 meta]:::ok
  B -->|浏览器| D[执行 JS 重定向]:::core
  C --> E[(读取 OGP 图片)]:::store
  D --> F[目录运行时打开详情]:::ok
```

爬虫路径完全静态：`s/fox/index.html` 的 `<head>` 已含 `og:title`、`og:description`、`og:image` 与 `twitter:card`。浏览器路径多一步脚本：读取 `?style=`，校验后拼成 `?item=fox&style=...`，再重定向到入口页。

这套结构把“分享”与“应用”解耦，但带来两个成本。第一是文件数量：4,000 个主题对应 4,000 个 HTML 与 4,000 张 PNG，合计约 134.7 MB，发布和同步都比单页重。第二是生成链：仓库没有包含生成 `s/`、`ogp/` 的脚本，材料未说明它们如何与 `catalog.js` 保持同步。

::warning[4,000 个分享页与 OGP 图必须和清单同步发布]

```html
<!-- s/fox/index.html: 分享页的 JS 重定向（节选） -->
<script>
(function(){
  var q = new URLSearchParams(location.search);
  var st = q.get("style");
  var ok = {"8bit":1,"16bit":1,"mono":1,"hi":1,"iso":1};
  var p = new URLSearchParams();
  p.set("item", "fox");
  if (st && ok[st]) p.set("style", st);
  var base = location.protocol === "file:" ? "../../index.html" : "../../";
  location.replace(base + "?" + p.toString());
})();
</script>
```

对没有服务端的项目，静态预生成是更简单的选择：无需运行时、CDN 友好、每个主题都有稳定 canonical。若主题数继续增长、更新频繁，预生成会变成发布瓶颈，此时可改为边缘函数按请求注入 meta；代价是引入运行时与缓存失效策略。

## 实践建议与设计启示

如果只带走一条经验，那就是：==把目录、渲染和导出拆成三条独立的时间线==。目录在启动时确定“有什么”，渲染在视口附近决定“画什么”，导出在用户点击后决定“输出什么”。

### 最小接入：在自己的页面里使用一个批次

```mermaid
flowchart TD
  accTitle: 在自己的页面里接入一个代码精灵
  A([定义 pixelBatch 接收器]):::entry --> B[加载批次脚本]
  B --> C[取出 fox 工厂]
  C --> D[调用 make 得到 draw]
  D --> E[按帧绘制到目标画布]
```

批次文件只调用 `window.pixelBatch`，不会自动暴露全局 `fox_16bit`。直接写 `<script src="collection/1-16bit.js">` 前，必须先提供接收器；否则钩子不存在，脚本抛错，`makers` 为 `undefined`。

::warning[缺少 pixelBatch 接收器时，onload 仍可能触发，缓存会留下 undefined 结果]

```html
<!-- 简化示意，非仓库原文件；需通过 HTTP 打开 -->
<script>
  window.__batches = {};
  window.pixelBatch = (key, makers) => { window.__batches[key] = makers; };
</script>
<script src="collection/1-16bit.js"></script>
<canvas id="stage" width="296" height="296"></canvas>
<script>
  const fox = window.__batches["1-16bit"][1]; // batch 1 的第 2 项是 fox
  const draw = fox();
  const ctx = document.querySelector("#stage").getContext("2d");
  let frame = 0;
  ctx.imageSmoothingEnabled = false;
  setInterval(() => {
    ctx.clearRect(0, 0, 296, 296);
    ctx.drawImage(draw(frame++), 0, 0, 296, 296); // 4x 显示 74x74 原图
  }, 1000 / 12);
</script>
```

运行 `python3 -m http.server 8899` 后访问本页可见 12fps 狐狸。最小契约有三条：先定义 `pixelBatch`，`draw` 后立即 `drawImage`，不跨帧保存画布。

若改用详情页导出的单个 JS 文件，则不需要接收器，因为文件会直接定义 `fox_16bit`。

```mermaid
flowchart TD
  accTitle: 最小接入的步骤顺序
  N0["注册接收器"]
  N1["加载批次"]
  N2["按帧绘制"]
  N0 -->|"注册完成后"| N1
  N1 -->|"批次加载完成后"| N2
```

::success[先注册接收器，再加载批次，最后按帧绘制]

### 部署边界

```mermaid
flowchart TD
  accTitle: 纯静态部署的进程与文件边界
  subgraph Host[GitHub Pages 或静态主机]
    H[入口页]:::entry
    C[(清单与批次)]:::store
    S[(分享页与 OGP)]:::store
  end
  subgraph Browser[用户浏览器]
    R[目录运行时]:::core
    E[导出编码器]:::core
  end
  D[(本地磁盘)]:::external
  H --> R
  R --> C
  R --> E
  E --> D
  S --> R
```

==静态主机只提供文件，所有交互状态都在浏览器==

部署只需静态主机，没有应用服务器、数据库或服务端会话。`index.html`、`collection/`、`s/`、`ogp/` 与 `.nojekyll` 一起发布即可。

README 的“零依赖”指精灵与编码器，入口仍引用 Google Fonts；字体请求挂起时样式表可能拖住首屏脚本。自托管或延迟加载更稳。

`.nojekyll` 让 Pages 原样提供以下划线开头的路径，当前仓库没有这类路径。

```bash
# 当前仓库无构建步骤，任意静态文件服务器均可
python3 -m http.server 8899
# 打开 http://127.0.0.1:8899/
```

### 选型与排障要分开看

```mermaid
flowchart TD
  accTitle: 什么时候适合复用分片目录
  A([需要展示多少精灵]):::entry --> B{超过一百个}:::warn
  B -->|否| C[内联少量工厂]:::ok
  B -->|是| D{允许客户端多请求}:::warn
  D -->|否| E[预构建单体包或图集]:::warn
  D -->|是| F[清单加分片加载]:::ok
```

选型先看规模与请求预算，而不是先看代码复杂度。只有十几个精灵时，直接内联函数或打一个包更省心；数量上千、又允许浏览器按视口取片时，清单 + 分片才值得。代价是请求数、版本键和缓存容量管理；更简单的替代是预生成一个精灵图集，用 CSS 或 Canvas 裁剪。

```mermaid
flowchart TD
  accTitle: 精灵不显示时先查哪一层
  A([画布空白]):::entry --> B{控制台有异常}:::warn
  B -->|有| C[查 pixelBatch 与 make]:::danger
  B -->|无| D{Network 有 404}:::warn
  D -->|有| E[查批次路径与版本]:::danger
  D -->|无| F{画布在视口内}:::warn
  F -->|否| G[滚动后重试]:::warn
  F -->|是| H[查尺寸与绘制范围]:::ok
```

排障顺序从最近的可观察症状开始：控制台异常通常指向接入契约，Network 404 指向路径或版本，画布空白但资源正常则回到视口与尺寸。这个顺序也适用于详情弹窗：`openModal` 没有弹出错误，必须先在控制台和 Network 定位，而不是盯着空白画布。

::principle[先定位资源加载，再定位视口与尺寸]

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 纯静态托管，不能按请求渲染 | 预生成索引与分享元数据，运行时只做读与计算 | 分享页数量大时改用边缘函数注入 meta | `curl` 不跟随重定向，校验初始 HTML 的 OGP 字段 |
| 20,000 个精灵、首屏不能全载 | 清单分片 + 视口预加载 + Promise 去重 | 桶大小、缓存容量、失败重试与超时 | 统计首屏请求的批次数与重复 URL 数 |
| 代码即素材，运行时不取图 | 统一 `draw(frame)` 契约与共享画布 | 复杂动效改用元数据 + 独立渲染器 | 保存旧帧引用，验证下一次绘制不会改写快照 |
| 浏览器内多格式导出 | 复用单一 Canvas 真源，按格式序列化 | 大文件移至 Web Worker / OffscreenCanvas | 用标准解码器检查 PNG、GIF、ZIP |

### 已知限制与建议

| 限制 | 证据 | 影响 | 建议 |
| --- | --- | --- | --- |
| 帧数只取最大模数 | `detectFrames` 与 `fox_16bit` 的 32/48 周期 | 多周期 GIF 循环有接缝 | 取最小公倍数，并为总帧数设上限 |
| 共享画布无保护 | `draw` 返回工厂内同一 canvas | 保存引用会读到后续帧 | 调用方立即 `drawImage` 或复制，必要时返回快照 |
| 详情加载无 `catch` | `openModal` 等待 `loadOne` | 批次失败时弹窗空白 | 为详情增加失败占位与重试按钮 |
| 批量上限只在 UI 层 | `#dlGo.disabled` 而函数内无复核 | 直接调用函数可绕过限制 | 在 `runBulkDownload` 入口再校验任务数 |
| 目录与 OGP 生成链不在仓库 | 没有构建脚本或生成器 | 三处数据可能漂移 | 发布前用脚本校验 key 集合与 `ready` |
| 外部字体请求 | `<head>` 引用 Google Fonts | 网络受限时入口脚本可能等待样式表 | 自托管字体或改为非阻塞加载 |
| 单文件体积大 | 186.2 MB 批次 JS、121.9 MB OGP | 克隆、发布、缓存均重 | 考虑按需拆包、图像压缩或 CDN 分层 |

值得迁移的是“静态索引 + 延迟加载 + 浏览器导出”的组合，而不是具体实现细节。若项目只有几十个对象，完全可以退回一个文件；若对象上万且更新频繁，则应优先引入发布校验和生成链，而不是继续手工维护三份数据。

## 参考来源

### 相关高星 GitHub 仓库

- [jnordberg/gif.js](https://github.com/jnordberg/gif.js)：浏览器 GIF 编码库，使用 Web Worker 与类型化数组；可对照本文自写编码器在并发、调色板和主线程开销上的取舍。
- [Stuk/jszip](https://github.com/Stuk/jszip)：通用 JavaScript ZIP 库，支持压缩、读取与流式生成；可对照本文只做存储模式的极简 `makeZip`。
- [1j01/jspaint](https://github.com/1j01/jspaint)：浏览器像素编辑器，大量使用 Canvas 与像素操作；可用于比较“编辑”与“代码生成”两种素材工作流。

### 相关深度文章与官方资料

- [GIF89a Specification](https://www.w3.org/Graphics/GIF/spec-gif89a.txt)：GIF 文件结构、LZW 变长码与图形控制扩展的原始规范，帮助核对自写编码器的块顺序与字典重置。
- [MDN: Intersection Observer API](https://developer.mozilla.org/en-US/docs/Web/API/Intersection_Observer_API)：解释 `rootMargin` 与可见性回调，对应本文两个观察器的加载区和播放区。
- [MDN: HTMLCanvasElement.toBlob()](https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/toBlob)：说明 PNG Blob 导出、异步回调与 `null` 边界，对应静态帧导出路径。
- [The Open Graph Protocol](https://ogp.me/)：解释 `og:title`、`og:image`、`og:url` 等基础字段，对应静态分享页的元数据设计。
- [and factory: 動的 OGP エンドポイントで Twitter Card の書影表示を解決した記録](https://andfactory.co.jp/techblog/posts/ogp-twitter-card-debug-fix.html)：记录静态导出站点为什么必须预生成 OGP，以及如何用 UA 分流验证爬虫视角；可对照本文的 `s/` 预生成方案。
