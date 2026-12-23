---
slug: barecn-zero-react-ui-architecture
title: barecn：零 React 原语、原生浮层与 shadcn 注册表的单二进制架构
summary: 沿着一次 shadcn 安装到移动端菜单打开的链路，拆解 barecn 的 13 KB 浏览器运行时、组件目录投影、Go 文档服务与缓存降级边界。
topics:
- open-source
tags:
- architecture
- runtime
- ui
- html
- shadcn
language: zh
status: published
access: free
published_at: 2026-12-23T11:50:05Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/kitze/barecn
  references: []
  generated_at: 2026-12-23T13:23:39.204Z
---

## 核心结论

- barecn 由三层组成：Tailwind v4 + Basecoat 的样式层、原生 `<dialog>` 与 Popover API 的浏览器运行时、以及把组件目录投影成注册表与文档的 Go 单进程。
- ==运行时的状态留在 DOM 与 `WeakMap` 控制器里==：服务端不保存会话，页面刷新、HTMX/Turbo 替换片段或再次调用 `init` 都不会创建第二套状态。
- 30 个组件的分发物来自同一个 `catalog`；`/c/{slug}`、`/r/{slug}.json`、`/og/{slug}.png` 与 `BotSpec` 是它的四个投影。`dist/metrics.json` 实测 JS 为 13,393 B gzip，CSS 为 31,749 B gzip，体积主项其实是样式。
- 原生浮层的复用是核心技巧：桌面端用 `popover`/`showPopover`，移动端把同一批子节点迁入临时 `<dialog>` 底部抽屉，关闭时原样归还。
- 兼容层直接写进运行时：`data-kitze-*`、`<kitze-*>`、`window.kitzeUI` 与双事件并存。==兼容性应是加性的，但选择器与事件契约会随之翻倍==。
- 最值得迁移的工程约束有三条：幂等挂载、单一目录多投影、非关键外部依赖的缓存降级。

## 背景

barecn 是 Kitze 发布的零 React UI 原语集合，仓库同时包含浏览器运行时、Go 文档与注册表服务、构建脚本和 30 个组件的目录。

仓库文案里同时出现 12 KB 与 13 KB 两种说法；`dist/metrics.json` 实测 JS 为 13,393 B gzip、CSS 为 31,749 B gzip，体积承诺应以构建产物为准。

它的样式基座是 `basecoat-css`，后者把 shadcn/ui 的语义类与设计令牌带到原生 HTML。

barecn 在此基础上补齐 shadcn CLI 注册表、响应式浮层、移动端抽屉与文档站；Tailwind v4 负责 `@import`、`@layer` 与 `@starting-style` 等现代 CSS 能力。

先记住三个边界：浏览器里的 `src/kitze-ui.js`、Go 服务进程、以及读取注册表的 shadcn CLI。其余文件都可以看作它们的构建输入或投影。

```text
src/kitze-ui.js    浏览器运行时：挂载、浮层、选择器、命令面板、主题、Toast
src/kitze-ui.css   Tailwind v4 + Basecoat 组件层与 barecn 原语样式
components.go      30 个组件的目录：文案、预览、片段、API 行
registry.go        /r/*.json 注册表投影
component_page.go  /c/{slug} 文档页模板
og.go              /og/{slug}.png 动态图像与缓存
sponsors.go        赞助商 API 的缓存与降级
main.go            HTTP 路由、嵌入资源、哈希版本与 gzip
```

阅读源码时把 `src/kitze-ui.js` 当作唯一客户端运行时、`components.go` 当作唯一内容目录，其余 Go 文件都是它们的投影或边缘适配。

## 深入分析

本文用一个贯穿示例：开发者在服务端渲染项目里安装 `responsive-dropdown-menu`，页面加载后点击 Actions，再删除项目。示例会依次经过注册表、静态资源、运行时自动挂载、popover 或移动端 sheet、二次确认五段链路。

## 系统全景

### 用例与约束

典型约束有三条：项目使用 Go 模板、Rails、HTMX 一类服务端渲染栈，不能引入 React；鼠标与触屏设备共用同一份 HTML；页面片段会被框架动态替换。

用户要的结果是：移动端点开是底部抽屉，桌面端是锚定菜单，删除必须二次确认。

读图目标：确认浏览器、CLI 与 Go 单进程之间只有静态资源与 JSON 两种跨边界数据，目录只在服务端内存中。

```mermaid
flowchart TD
    accTitle: 从安装到交互的系统边界与依赖方向
    subgraph Client[客户端]
        CLI([shadcn CLI]):::entry
        UI[浏览器运行时]:::core
    end
    subgraph Server[Go 单进程]
        HTTP[HTTP 路由]:::core
        REG[注册表生成]:::core
        DOC[文档与图像]:::core
        CAT[(组件目录)]:::store
    end
    subgraph Remote[外部与产物]
        SPO[赞助商接口]:::external
        DIST[(压缩资源)]:::store
    end
    CLI -->|拉取条目| HTTP
    HTTP --> REG
    HTTP --> DOC
    REG --> CAT
    DOC --> CAT
    DOC --> SPO
    HTTP --> DIST
    UI -->|加载脚本| DIST
    REG -->|读取内容| DIST
```

实线从入口指向依赖：`shadcn CLI` 只访问 `/r/`，浏览器只加载 `/dist/` 并执行运行时，Go 路由把注册表与文档请求都归约到 `catalog`。

`/r/barecn.json` 内嵌的 CSS/JS 也来自嵌入资源，而不是磁盘上的可变文件。

```go
// main.go：构建产物、演示页与素材随二进制发布；这里节选两条指令
//go:embed demo/index.html demo/demo.min.css demo/llms.txt demo/llms-full.txt
//go:embed dist/barecn.min.js dist/barecn.min.css dist/kitze-ui.min.js dist/kitze-ui.min.css dist/metrics.json
var assets embed.FS
```

| 主要功能 | 子系统 | 组件 / 符号 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 自动挂载与控制器查找 | 浏览器运行时 | `SELECTORS`、`init`、`INIT`、`CTRL` | `DOMContentLoaded`、`MutationObserver`、`<bare-*>` | DOM 子树 → 已增强节点与控制器 | DOM、`WeakSet`、`WeakMap` | `src/kitze-ui.js` 的 `init`、`boot` |
| 响应式对话框 | 浏览器运行时 | `initResponsiveDrawer`、`openDialog` | `[data-bare-open]`、`barecn.dialog()` | 配置或静态 `<dialog>` → 模态框或可下滑抽屉 | `dialog[open]`、`data-closing` | `src/kitze-ui.js` 的 `initResponsiveDrawer` |
| 共享浮层与菜单 | 浏览器运行时 | `initPopover`、`initSelect`、`wireMenu`、`openSurfaceAsSheet` | `[data-bare-dropdown]`、选择器、上下文菜单 | 点击触发器 → popover 或 sheet、确认事件 | surface 节点、`sheet`、`SAVED` 克隆 | `src/kitze-ui.js` 的 `initPopover`、`openSurfaceAsSheet` |
| 命令与反馈原语 | 浏览器运行时 | `initCommand`、`initTabs`、`kitzeToast`、`setTheme` | 快捷键、点击、`barecn.toast()` | 输入/选项 → 过滤结果、通知、主题类 | `aria-selected`、`hidden`、toaster DOM、`html.dark` | `src/kitze-ui.js` 的 `initCommand`、`kitzeToast` |
| 组件目录 | 目录与注册表 | `Component`、`catalog`、`init` | 注册表、文档页、OG、BotSpec | 编译期字面量 → 元数据、HTML 片段、Markdown | 只读内存 | `components.go` 的 `Component`、`catalog`、`init` |
| 注册表投影 | 目录与注册表 | `handleRegistry` | shadcn CLI、浏览器 | slug → `registry.json` 或 `registry-item.json` | 请求期派生，无持久化 | `registry.go` 的 `handleRegistry` |
| 静态资源与路由 | 文档服务 | `newHandler`、`serveEmbedded`、`writeBytes` | 浏览器、健康检查、爬虫 | URL → 嵌入资源、重定向或 405 | 编译期 `embed.FS` | `main.go` 的 `newHandler`、`writeBytes` |
| 组件文档页 | 文档服务 | `handleComponentPage`、`componentPageTmpl` | 浏览器、社交爬虫 | slug → 含预览、代码与 BotSpec 的 HTML | 模板结果，无会话状态 | `component_page.go` 的 `handleComponentPage` |
| 动态 OG 图 | 文档服务 | `ogRenderer.Render` | `/og/` 路由、社交爬虫 | `Component` → 1200×630 PNG 与 ETag | `sync.Map` 进程缓存 | `og.go` 的 `Render` |
| 赞助商缓存 | 文档服务 | `sponsorsStore.List`、`refresh` | 首页与组件页渲染 | 外部 JSON → 净化后的赞助商列表 | `RWMutex`、`fetchedAt`、`inflight` | `sponsors.go` 的 `List`、`refresh` |

边界按变化频率切：组件内容变、运行时行为变、展示模板变、外部赞助数据变。四类变化落在不同文件，避免改一个组件文案时动到 HTTP 层。

| 合并方案 | 直接后果 | 证据 |
| --- | --- | --- |
| 把组件 HTML 写进 `component_page.go` 模板 | 注册表、文档、OG 各自维护文案，30 个组件出现多处同步点 | `catalog` 同时被 `handleRegistry`、`handleComponentPage`、`og.Render` 读取 |
| 运行时绑定 React 或组件框架 | 服务端渲染页面无法只靠两行标签接入，必须引入打包链路 | `src/kitze-ui.js` 无外部 import，README 给出 drop-in HTML 用法 |
| 注册表读取磁盘上的 `dist/` | 镜像必须携带构建产物目录，单二进制失效 | `main.go` 用 `//go:embed` 嵌入 `dist/*`，`handleRegistry` 直接接收 `cssBytes/jsBytes` |
| 赞助商数据同步渲染 | 外部接口抖动会拖慢首页与文档页，甚至让页面失败 | `sponsors.List` 的缓存、超时与 `inflight` |

## 核心组件逐一拆解

以下按三个子系统拆。每个组件先给用途与读图目标，再给图，随后说明触发、输出与失败边界，最后用源码与「设计与实践」收束。

### 子系统一：浏览器运行时

浏览器运行时是 `src/kitze-ui.js` 单个 ES module，无外部 import；样式约定来自 `src/kitze-ui.css` 的 `.bare-*` 类与 Basecoat 的语义类。它不创建 Shadow DOM，也不保存组件树，所有增强结果都落在原 DOM 属性和 WeakMap 上。

#### 组件：自动挂载与控制器注册表

本组件把声明式属性映射为可重放的控制器；读图目标：确认一次 DOM 变化如何到达绑定函数，以及重复扫描为何不会重复绑定。

```mermaid
flowchart TD
    accTitle: 运行时如何幂等挂载并找到控制器
    A([页面就绪]):::entry --> B[[init 扫描选择器]]:::core
    C([新增节点]):::entry --> D[[监听新增节点]]:::async
    D --> B
    B --> E{已初始化}:::core
    E -->|是| F[跳过重复绑定]:::warn
    E -->|否| G[绑定控制器]:::ok
```

页面就绪时 `boot()` 对整棵树调用 `init(document)`，之后 `MutationObserver` 把每个新增元素交给同一个 `init`。每个初始化函数先查 `INIT.has(el)`，已处理就返回；同一节点无论被扫描多少次，监听器与控制器都只创建一次。

```js
// src/kitze-ui.js：属性选择器到初始化函数的映射（节选，注释为讲解补充）
const SELECTORS = [
  ["[data-bare-responsive-drawer], [data-kitze-responsive-drawer]", (e) => initResponsiveDrawer(e)],
  ["[data-bare-dropdown], [data-bare-popover], [data-bare-picker-popover], [data-kitze-dropdown], [data-kitze-popover], [data-kitze-picker-popover]", initPopover],
  ["[data-bare-context-menu], [data-kitze-context-menu]", initContextMenu],
  ["[data-bare-select], [data-kitze-select]", initSelect],
  ["[data-bare-command], [data-kitze-command]", (e) => initCommand(e)],
  // 其余条目省略：multi-select、tooltip、tabs、theme-switch 等
];
```

##### 设计与实践

- 核心设计：属性即契约，初始化函数只增强既有 DOM，不替换节点，因此服务端渲染的 HTML 与运行时增强后的 HTML 可以共用同一份标记。
- 不变量与故障：`INIT` 防止同一节点双绑，`CTRL` 让 `barecn.open(id)` 与 `<bare-*>` 共享同一入口；绕过 `init` 手动复制的节点不会有行为。
- 可迁移实践：适用于模板或 HTMX 增量替换的页面；代价是每个初始化函数都必须检查幂等并保存清理钩子；更简替代是页面级一次性 `querySelectorAll`；最小契约是 `init(root)` 可在子树重复调用且不重复绑定。
- 边界测试：把同一个 `[data-bare-dropdown]` 插入两次，断言只出现一个 `bare:open` 事件，且 `CTRL.get(el)` 返回同一控制器。

#### 组件：ResponsiveDialog

本组件用一个 `<dialog>` 承载桌面模态框与移动端抽屉；读图目标：跟踪点击如何进入原生对话框，并找出所有关闭入口的共同出口。

```mermaid
flowchart TD
    accTitle: 从点击触发到打开对话框的路径
    A([点击触发]):::entry --> B{找到目标}:::core
    B -->|否| C[忽略点击]:::warn
    B -->|是| D[[openKitze 查控制器]]:::core
    D --> E{有控制器}:::core
    E -->|是| F[[调用 open]]:::core
    E -->|否| G[原生 showModal]:::ok
    F --> H([进入已打开]):::ok
    G --> H
```

点击 `[data-bare-open]` 后，全局委托解析 id 并调用 `openKitze`；它先查 `CTRL`，有控制器就走组件的 `open()`，否则对原生 `<dialog>` 调 `showModal()`。声明式按钮与命令式 `barecn.open()` 因此汇合到同一个控制器。

关闭有三条入口：点击遮罩、`[data-bare-close]`、以及 `cancel` 事件即 Esc；`cancel` 被 `preventDefault()` 后统一走 `close()`，所以三种入口共享同一段退场动画。

```js
// src/kitze-ui.js：ResponsiveDialog 的打开与关闭（节选，注释为讲解补充）
const open = (opts = {}) => {
  if (dialog.open) return;
  if (opts.forceMobile === true) { dialog.dataset.forceMobile = "true"; dialog.dataset.forceMobileTemp = "true"; }
  delete dialog.dataset.closing; // 清除上次关闭残留，否则 CSS 仍停在关闭态
  dialog.style.setProperty("--drawer-swipe-y", "0px");
  dialog.style.setProperty("--drawer-swipe-progress", "0");
  dialog.showModal(); // 打开即进入顶层，焦点与 Esc 由浏览器负责
  emitDual(eventTarget, "open", undefined, true);
};

const close = () => {
  if (!dialog.open || dialog.dataset.closing !== undefined) return;
  dialog.dataset.closing = ""; // 先标记关闭态，让 CSS 过渡接管
  const finish = () => {
    if (dialog.open) dialog.close();
    delete dialog.dataset.closing;
    if (dialog.dataset.forceMobileTemp === "true") { // 临时移动端标记不泄漏到下次打开
      delete dialog.dataset.forceMobile;
      delete dialog.dataset.forceMobileTemp;
    }
    dialog.style.setProperty("--drawer-swipe-y", "0px");
    dialog.style.setProperty("--drawer-swipe-progress", "0");
    emitDual(eventTarget, "close", undefined, true);
  };
  window.matchMedia("(prefers-reduced-motion: reduce)").matches ? finish() : setTimeout(finish, 260);
};
```

| 用法 | 入口 | 输入 | 可观察结果 |
| --- | --- | --- | --- |
| 声明式打开 | `[data-bare-open="id"]` | 静态 `<dialog data-bare-responsive-drawer>` | `open()`、`bare:open` |
| 命令式对话框 | `barecn.dialog({...})` | `title`、`description`、`html` 或 `content`、`footer`、`size`、`forceMobile` | 生成并挂载 `dialog`，返回 `{ dialog, body, close }` |
| 确认与告警 | `barecn.alert`、`confirm`、`confirmDelete` | 标题、描述、确认词等 | 返回 `Promise<boolean>`，关闭时 resolve |

##### 设计与实践

- 核心设计：用原生 `<dialog>` 取代自造遮罩，焦点、惰性、顶层与 Esc 行为由浏览器保证；运行时只负责在它与底部抽屉外观之间切换。
- 不变量与故障：`data-closing` 只能由 `close()` 写入，防止连点触发两次退场；临时 `forceMobile` 必须在 `finish()` 清理。直接调 `dialog.close()` 会跳过退场动画，也不会广播 `bare:close`。
- 时序边界：JS 写死 `setTimeout(..., 260)`，而 CSS 的 `--drawer-duration` 是 `280ms`；两者是隐式契约，改动画时长必须同步改脚本，否则关闭会被提前截断。
- 可迁移实践：适用于需要同时兼顾桌面模态框与移动端手势抽屉的页面；代价是 JS 与 CSS 共享时长时间；更简替代是用 `transitionend` 事件驱动清理；最小契约是幂等的 `open/close/toggle` 与一次性关闭广播。
- 边界测试：在第 100ms 连按两次 Esc，等待 300ms 后断言只收到一次 `bare:close`，且 `data-closing` 已清除、动态创建的 `dialog` 已不在 DOM。

#### 组件：Popover、Dropdown 与 Select 的共享浮层

本组件让下拉、选择器与菜单共享同一套浮层和移动端迁移；读图目标：看清同一份内容如何在桌面浮层与底部抽屉之间迁移，以及事件和节点归谁所有。

```mermaid
sequenceDiagram
    accTitle: 移动端把浮层内容迁入生成的对话框
    participant T as 触发按钮
    participant R as 运行时
    participant P as 原浮层
    participant S as 生成对话框
    T->>R: 点击打开
    R->>R: 判断移动端
    alt 移动端
        R->>P: 取出全部子节点
        R->>S: openSurfaceAsSheet
        S->>S: showModal
        S-->>R: 关闭事件
        R->>P: 归还子节点
    else 桌面端
        R->>P: showPopover
        R->>P: 定位到触发器
    end
```

桌面端 `open()` 调 `showPopover()` 并用 `placeAnchored` 做 8px 视口夹取与上下翻转；移动端对 dropdown、picker 调 `openSurfaceAsSheet`，把 `surface.childNodes` 迁入新生成的 `<dialog>`。`select` 走同样的分支，只是它用 `box` 变量指向当前事件根。

读图目标：确认二次确认的状态转换与关闭后的重置条件。

```mermaid
stateDiagram-v2
    accTitle: 菜单删除项的二次确认状态
    [*] --> 待确认
    待确认 --> 确认中: 首次点击
    待确认 --> 已确认: 修饰键点击
    确认中 --> 已确认: 再次点击
    确认中 --> 待确认: 菜单关闭重置
    已确认 --> 待确认: 关闭后重置
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待确认 | 命中 `[data-confirm-inline]` 的第一次点击 | 不关闭菜单；保存子节点克隆并改写文案 | 普通点击进入确认中；⌘/Ctrl 点击直接确认 |
| 确认中 | 已处于二次确认 | 再次点击恢复原子节点并派发 `bare:confirmed-delete` | 点击、修饰键、关闭菜单 |
| 已确认 | 事件派发完成 | `detail` 为 `{ bypassed, item }`；若菜单项已迁入 sheet，事件会在 item 与 owner 两处派发 | 业务监听器执行删除 |
| 重置动作 | surface 关闭或 sheet 关闭 | `resetConfirmItem` 丢弃克隆，恢复初始文案 | 下次打开可重新确认 |

首次点击只改写文案并保存克隆，第二次才派发事件；修饰键绕过确认。关键边界是移动端节点已经离开 owner，`owner.contains(item)` 为假，因此代码显式向 owner 补发一次事件。

```js
// src/kitze-ui.js：wireMenu 的点击处理器内的二次确认（节选，注释为讲解补充）
const item = e.target.closest("[data-confirm-inline]");
if (item) {
  const bypass = e.metaKey || e.ctrlKey;
  if (!bypass && item.dataset.confirming !== "true") {
    e.preventDefault();
    e.stopPropagation(); // 第一次点击不能触发外部关闭
    if (!SAVED.has(item)) SAVED.set(item, Array.from(item.childNodes).map((n) => n.cloneNode(true)));
    item.dataset.confirming = "true";
    item.textContent = item.dataset.confirmLabel || "Sure? Click again";
    return;
  }
  resetConfirmItem(item);
  const detail = { bypassed: bypass, item };
  if (owner.contains(item)) emitDual(item, "confirmed-delete", detail, true);
  else {
    // 移动端 item 已迁入 sheet，owner.contains 为 false，必须让 owner 也收到事件
    emitDual(item, "confirmed-delete", detail, false);
    emitDual(owner, "confirmed-delete", detail, true);
  }
  return closeFn();
}
```

| 用法 | 触发与入口 | 桌面行为 | 移动行为 |
| --- | --- | --- | --- |
| Dropdown | `[data-bare-dropdown]` 加触发器 | `showPopover`，`placeAnchored` 定位 | `openSurfaceAsSheet` 菜单模式 |
| Select | `[data-bare-select]` 加触发器 | popover 内搜索与键盘选择 | sheet 内重绑 `box` |
| 删除确认 | `[data-confirm-inline]` 菜单项 | 二次点击派发事件 | 同一逻辑，向 owner 补发事件 |

##### 设计与实践

- 核心设计：一个 surface 在桌面与移动端两种宿主之间迁移，桌面菜单与移动抽屉不维护两份 DOM。
- 不变量与故障：迁移期间 `box` 必须指向当前节点树，关闭时节点完整归还；`SAVED` 克隆只在当前打开周期有效。若在 sheet 内只依赖 `owner.contains(item)`，确认事件会丢失。
- 迁移边界：`resetConfirmItem` 用 `cloneNode(true)` 恢复子节点，保留属性与内联处理，但不会复制 `addEventListener` 绑定的监听器。嵌套在菜单项内的命令式监听需要自行重绑或改用事件委托。
- 可迁移实践：适用于同一内容需以 popover 与 modal 两种容器呈现的场景；代价是 DOM 迁移会触发观察器与监听器重绑；更简替代是始终使用 `<dialog>` 并只在桌面端改变定位样式；最小契约是节点所有权可逆、事件在迁移后仍能到达 owner。
- 边界测试：在移动视口打开菜单，点一次删除再点一次，断言 owner 收到一次 `bare:confirmed-delete`；关闭后 childNodes 回到原 surface，`[data-confirming]` 不再存在。

#### 组件：Command、Tabs 与反馈原语

本组件把命令面板、标签页与反馈原语统一成 DOM 属性状态；读图目标：看命令面板如何把输入、过滤、键盘游标与空态收敛为属性。

```mermaid
flowchart TD
    accTitle: 命令面板的过滤与键盘选择
    A([按下快捷键]):::entry --> B[打开面板并聚焦]:::core
    B --> C[/输入关键字/]:::entry
    C --> D[[按文本和关键字过滤]]:::core
    D --> E{有匹配项}:::core
    E -->|否| F[显示空态]:::warn
    E -->|是| G[高亮首项并回车执行]:::ok
```

命令面板把过滤结果同时写入 `hidden` 与 `aria-selected`；回车先关闭面板，再对当前高亮项调用 `click()`，因此业务方只需在菜单项上挂普通点击处理。`data-shortcut` 或自定义元素的 `shortcut` 会让窗口级 `⌘K`/`Ctrl+K` 切换面板。

```js
// src/kitze-ui.js：initCommand 的过滤与快捷键（节选，注释为讲解补充）
const ITEM_SEL = ".bare-command-item, .kitze-command-item";
const filter = () => {
  const q = input.value.trim().toLowerCase();
  let n = 0;
  $$(ITEM_SEL, dialog).forEach((e) => {
    // 关键词字段让“显示文案”与“检索词”解耦
    const m = !q || `${e.textContent} ${e.dataset.keywords || ""}`.toLowerCase().includes(q);
    e.hidden = !m;
    if (m) n++;
  });
  if (empty) empty.hidden = n > 0;
  setActive(0);
};
input.addEventListener("input", filter);
input.addEventListener("keydown", (e) => {
  if (e.key === "Escape") return (e.preventDefault(), close());
  const list = vis();
  // c 是当前高亮项下标，由 setActive 维护，省略计算
  if (e.key === "Enter") (e.preventDefault(), close(), list[c]?.click());
});
if (dialog.hasAttribute("data-shortcut") || host.hasAttribute("shortcut")) {
  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); ctrl.toggle(); }
  });
}
```

| 原语 | 输入与触发 | 可观察状态 | 实现位置 |
| --- | --- | --- | --- |
| Tabs | 点击 tab、方向键、Home/End；或内部 segmented control 的 `bare:change` | `aria-selected`、`tabIndex`、面板 `hidden` | `initTabs` |
| Toast | `barecn.toast({ title, description, category, action, duration })` | `role`、`aria-live`、`.toast` 栈与 `--toast-index` | `kitzeToast`、`layoutToaster` |
| Theme | `barecn.setTheme()`、主题开关、`bare:theme-change` | `html.dark`、`aria-pressed`、localStorage 双键 | `setTheme`、`initThemeSwitch` |
| Segmented | 点击分段、方向键 | 滑块位置与 `aria-selected` | `initSegmentedControl` |

##### 设计与实践

- 核心设计：所有原语只读写 DOM 可见状态，如 `hidden`、`aria-selected`、`aria-expanded`，不建立影子状态树。
- 不变量与故障：命令面板始终只有一个活动项；Toast 的错误态使用 `role="alert"`；若外部框架复用节点却不重置这些属性，会出现可见性与 ARIA 不一致。
- 可迁移实践：适用于服务端渲染与增量替换页面；代价是 DOM 成为唯一真相后调试依赖属性；更简替代是原生 `<details>`、`<input type="search">`；最小契约是过滤器保持纯函数、渲染只改属性。
- 边界测试：输入不存在的关键词，断言没有可见项且空态出现；清空后首项重新获得 `aria-selected="true"`。另测 Toast 在 `hover` 后超过 4 秒仍不消失。

#### 子系统小结：设计与实践

- 分工：自动挂载管入口，ResponsiveDialog 与共享浮层管宿主，Command/Tabs/Toast 管交互状态。
- 共同保证：所有增强都经 `init` 幂等进入；事件统一带 `bare:` 前缀；打开中的临时状态在关闭时清理。
- 设计理念：不持有第二棵状态树，把焦点、顶层、Esc 与 light dismiss 交给浏览器原生状态机。
- 已知边界：`MutationObserver` 只观察 `childList` 新增，没有销毁钩子；`initCommand` 的窗口级 `keydown` 监听在节点移除后不会解除（`src/kitze-ui.js:1094-1101`）。
- 可迁移实践：适用于 SSR 片段与动态插入混用；代价是生命周期约束多；更简替代是一次性绑定；最小契约是进入 `init` 幂等、移除后可清理；边界测试是插入、移除、再插入后只产生一个控制器，且移除后按 ⌘K 无响应。

### 子系统二：组件目录与注册表

`components.go` 用 1283 行 Go 字面量描述 30 个组件；`registry.go` 把它们投影成 shadcn CLI 能消费的 JSON。两个文件之间没有运行时数据库，目录在 `init()` 时建立索引后就固定下来。

#### 组件：Component 目录模型

本组件把 30 个组件的内容与安装片段收敛为可编译的数据结构；读图目标：看目录条目的类型关系与投影方式。

运行时是闭包与对象字面量，没有可命名的类；因此运行时关系用流程图表达，类型关系用下面这张 Go 侧类图表达，避免虚构不存在的类。

```mermaid
classDiagram
    accTitle: 组件目录与注册表条目的类型关系
    class Component {
        +string Slug
        +string Name
        +string CategorySlug
        +string SnippetAttr
        +APIRow[] APIRows
        +SnippetLanguage() string
        +RegistryHTML() string
        +BotSpec() string
    }
    class APIRow {
        +string Name
        +string Values
        +string Description
    }
    class CategoryGroup {
        +string Name
        +string Slug
        +Component[] Components
    }
    class shadcnRegistryItem {
        +string Name
        +string Type
        +string[] RegistryDependencies
        +shadcnRegistryFile[] Files
    }
    class shadcnRegistryFile {
        +string Path
        +string Content
        +string Type
        +string Target
    }
    Component "1" *-- "many" APIRow
    CategoryGroup "1" o-- "many" Component
    shadcnRegistryItem "1" *-- "many" shadcnRegistryFile
    Component ..> shadcnRegistryItem : 投影
```

`catalog` 是包级切片，`init()` 遍历它建立 `catalogBySlug` 与按 `CategorySlug` 分组的有序 `catalogGroups`。`Component` 同时携带展示字段与安装片段；`RegistryHTML()` 与 `BotSpec()` 是挂在类型上的纯函数。

- 连线落点：`Component` 与 `APIRow` 的包含关系来自 `Component.APIRows` 与 `catalog` 字面量；`CategoryGroup` 的聚合由 `components.go` 的 `init()` 填充；`shadcnRegistryItem` 与 `shadcnRegistryFile` 的嵌套来自 `handleRegistry` 的字面量。
- 类型保证：编译器只保证字段名与类型一致，以及 `RegistryHTML()`、`BotSpec()` 的方法签名。
- 运行时检查：`Slug` 唯一性没有被检查，`catalogBySlug[c.Slug] = i` 会静默后写覆盖；`SnippetLanguage()` 用字符串比较决定是否包 `<script>`；`CategorySlug` 的分组顺序依赖字面量顺序。这些约束目前靠约定与测试。

```go
// components.go：目录条目与安装片段生成（节选，注释为讲解补充）
type Component struct {
	Slug         string
	Name         string
	CategorySlug string
	Description  string
	Behavior     string
	Responsive   bool
	PreviewHTML  string
	SnippetAttr  string
	SnippetTag   string
	APIRows      []APIRow
	// 其余字段：ShortName、Category、Keywords、DemoScript 省略
}

func (c Component) SnippetLanguage() string {
	if c.Slug == "ui-alert" || c.Slug == "toast" {
		return "js" // 这两个原语的入口是 window.barecn 调用，不是 HTML 结构
	}
	return "html"
}

func (c Component) RegistryHTML() string {
	var b strings.Builder
	b.WriteString(fmt.Sprintf("<!-- barecn component: %s (%s) -->\n", c.Name, c.Slug))
	b.WriteString(fmt.Sprintf("<!-- Docs: https://barecn.kitze.io/c/%s -->\n", c.Slug))
	b.WriteString("<!-- Requires barecn/barecn.min.css and barecn/barecn.min.js loaded once per page -->\n\n")
	if c.SnippetLanguage() == "js" {
		b.WriteString("<script type=\"module\">\n" + c.SnippetAttr + "\n</script>\n")
	} else {
		b.WriteString(c.SnippetAttr + "\n")
	}
	return b.String()
}
```

##### 设计与实践

- 核心设计：目录即 schema；新增组件只写一条 `Component`，页面、注册表、OG 与 BotSpec 自动获得内容。
- 不变量与故障：`Slug` 必须唯一，否则 `catalogBySlug` 被覆盖、注册表与文档页错配，而 `buildSitemapXML` 仍按切片重复输出 URL；`APIRows` 的顺序就是文档顺序。
- 可迁移实践：适用于内容驱动的多投影站点；代价是目录继续膨胀会变成大而全的结构体；更简替代是 YAML/JSON 文件加生成器；最小契约是稳定 slug 与单一字段源。
- 边界测试：构造两个相同 slug 的条目并调用 `findComponent`，断言返回索引唯一或启动报错；当前实现会静默返回最后一个，这个测试可直接暴露缺口。

#### 组件：shadcn 注册表投影

本组件把目录投影成 shadcn CLI 可消费的注册表；读图目标：确认三种 URL 分别生成什么，以及组件条目如何带出运行时依赖。

```mermaid
flowchart TD
    accTitle: 注册表条目如何从目录物化
    A([GET 注册表 JSON]):::entry --> B{条目类别}:::core
    B -->|索引| C[汇总核心与全部组件]:::core
    B -->|核心| D[内嵌压缩资源]:::store
    B -->|组件| E[查目录并写片段]:::core
    C --> F[(JSON 响应)]:::store
    D --> F
    E --> F
    E --> G[声明核心依赖]:::warn
    G --> F
```

`/r/registry.json` 返回目录索引，`/r/barecn.json` 返回内嵌完整 CSS/JS 的核心条目，`/r/{slug}.json` 返回单个组件。组件条目的 `registryDependencies` 指回 `/r/barecn.json`，因此 CLI 安装任何组件都会同时落盘运行时与样式。

`registryBaseURL` 在 `localhost`、`127.0.0.1`、`[::1]` 时改用当前 `http://` Host，方便本地 CLI 拉取；生产环境固定 `canonicalOrigin`，避免把内部 Host 写进 JSON。响应统一带 `Access-Control-Allow-Origin: *` 与 300 秒缓存。

```go
// registry.go：handleRegistry 的三个分支（节选，注释为讲解补充）
switch slug {
case "registry":
	items := make([]shadcnRegistryItem, 0, len(catalog)+1)
	items = append(items, shadcnRegistryItem{
		Name: "barecn", Type: "registry:lib",
		Files: []shadcnRegistryFile{
			{Path: "barecn/barecn.min.css", Type: "registry:file", Target: "~/barecn/barecn.min.css"},
			{Path: "barecn/barecn.min.js", Type: "registry:file", Target: "~/barecn/barecn.min.js"},
		},
	})
	for _, c := range catalog {
		items = append(items, shadcnRegistryItem{
			Name: c.Slug, Type: "registry:component", Title: c.Name, Categories: []string{c.CategorySlug},
			RegistryDependencies: []string{baseURL + "/r/barecn.json"},
			Files: []shadcnRegistryFile{{Path: "barecn/components/" + c.Slug + ".html", Type: "registry:file", Target: "~/barecn/components/" + c.Slug + ".html"}},
		})
	}
	payload = shadcnRegistry{Schema: "https://ui.shadcn.com/schema/registry.json", Name: "barecn", Homepage: canonicalOrigin, Items: items}
case "barecn":
	payload = shadcnRegistryItem{ /* 两个文件都内嵌完整 Content，见 registry.go:107-131 */ }
default:
	c, _, ok := findComponent(slug)
	if !ok { http.NotFound(w, r); return }
	payload = shadcnRegistryItem{
		Name: c.Slug, Type: "registry:component",
		RegistryDependencies: []string{baseURL + "/r/barecn.json"},
		Files: []shadcnRegistryFile{{Path: "barecn/components/" + c.Slug + ".html", Content: c.RegistryHTML(), Type: "registry:file", Target: "~/barecn/components/" + c.Slug + ".html"}},
	}
}
```

##### 设计与实践

- 核心设计：注册表不落盘文件，按请求从目录与嵌入资源生成，避免 `dist` 产物与 JSON 内容不一致。
- 不变量与故障：组件条目必须带 core 依赖，否则 CLI 只写 HTML 不写运行时；未知 slug 必须返回 404；核心包必须内嵌 `Content`，不能只给路径。
- 可迁移实践：适用于想接入 shadcn CLI 的任意前端栈；代价是 `/r/barecn.json` 每次都要序列化完整运行时，靠 gzip 与 300 秒缓存抵消；更简替代是构建期预生成静态 JSON；最小契约是 `registry-item.json` 的 `files[].target` 与 `registryDependencies`。
- 边界测试：请求 `/r/responsive-dropdown-menu.json`，断言 `files[0].content` 含 `data-bare-dropdown`，`registryDependencies[0]` 指向 `/r/barecn.json`；再请求未知 slug 断言 404。仓库的 `main_test.go` 已遍历所有 `catalog` 条目检查页面与注册表响应。

#### 子系统小结：设计与实践

- 分工：`Component` 定义内容形状，`handleRegistry` 负责协议适配，`init()` 只建立索引。
- 共同保证：30 个组件的文档页、单条注册表与索引同源；`main_test.go` 对每个目录条目验证页面可渲染、注册表条目可解析。
- 取舍：所有生成在请求期完成，省掉了代码生成步骤，代价是目录只能在 Go 编译期变更；核心条目含完整资源，响应体较大。
- 已知漂移：`demo/llms.txt` 与 `demo/llms-full.txt` 是静态嵌入文件，不由 `catalog` 生成；新增组件若不同步更新，这两个 Agent 入口不会出现新条目。
- 可迁移实践：适用于内容固定、产物多样的组件站；代价是目录变更要重编译并手工同步静态清单；更简替代是目录 JSON 加构建期生成；最小契约是单一条目对应所有投影。边界测试是遍历 `catalog` 校验三条路由，并断言 `llms.txt` 条目数与 `len(catalog)` 一致；当前会暴露静态清单漂移。

### 子系统三：文档服务与边缘能力

Go 服务把同一份目录变成文档页与社交预览图，并把静态资源、字体和缓存全部收进一个进程。它只有两类持久状态：编译进二进制的 `embed.FS`，和进程内的 OG 缓存、赞助商缓存。

#### 组件：静态资源与 HTTP 路由

本组件把静态资源、路由与缓存头收进单二进制；读图目标：确认一个静态资源请求怎样被解析到嵌入文件，以及缓存策略由什么触发切换。

```mermaid
flowchart TD
    accTitle: 静态资源的哈希版本与缓存路径
    A([HTTP 请求]):::entry --> B{路径合法}:::core
    B -->|否| C[返回 404]:::danger
    B -->|是| D[[读取嵌入资源]]:::store
    D --> E{带版本参数}:::warn
    E -->|是| F[长期不可变缓存]:::ok
    E -->|否| G[默认短期缓存]:::ok
```

嵌入资源在启动时计算 8 位十六进制 SHA-256 片段，重写首页中的 CSS、JS 与 metrics 引用为 `?v=`；带版本参数的请求返回一年 immutable，其余走默认缓存。`writeBytes` 负责 HEAD、文本 gzip 与 `Vary: Accept-Encoding`。

```go
// main.go：文本响应压缩与首页版本重写（节选，注释为讲解补充）
func writeBytes(w http.ResponseWriter, r *http.Request, data []byte, ctype, cacheControl string) {
	w.Header().Set("Content-Type", ctype)
	if cacheControl != "" { w.Header().Set("Cache-Control", cacheControl) }
	w.Header().Add("Vary", "Accept-Encoding")
	if r.Method == http.MethodHead { w.WriteHeader(http.StatusOK); return }
	// 二进制资源不压缩；文本资源按 Accept-Encoding 实时 gzip
	if !isBinaryContentType(ctype) && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		w.Header().Set("Content-Encoding", "gzip")
		gz, err := gzip.NewWriterLevel(w, gzip.BestCompression)
		if err != nil { _, _ = w.Write(data); return }
		defer gz.Close()
		_, _ = gz.Write(data)
		return
	}
	_, _ = w.Write(data)
}

cssHash := hashAsset(assets, "demo/demo.min.css")
jsHash := hashAsset(assets, "dist/barecn.min.js")
// metricsHash 由 hashAsset(assets, "dist/metrics.json") 得到，省略
versionedIndex := strings.NewReplacer(
	`href="/demo.min.css"`, `href="/demo.min.css?v=`+cssHash+`"`,
	`src="/dist/barecn.min.js"`, `src="/dist/barecn.min.js?v=`+jsHash+`"`,
	`src="/dist/kitze-ui.min.js"`, `src="/dist/barecn.min.js?v=`+jsHash+`"`,
	`fetch("/dist/metrics.json")`, `fetch("/dist/metrics.json?v=`+metricsHash+`")`,
).Replace(string(rawIndex))
```

##### 设计与实践

- 核心设计：单二进制自包含，运行时只依赖 `embed.FS`；资源版本由启动时哈希注入，HTML 与资源同源发布。
- 不变量与故障：`?v=` 存在即返回 `public, max-age=31536000, immutable`；未带版本走短期缓存。哈希只取 SHA-256 前 4 字节，够做变更检测，不是安全摘要。
- 缓存边界：`serveEmbedded` 只判断 `r.URL.Query().Get("v") != ""`，不校验值是否等于当前哈希；任意 `?v=x` 也会触发不可变缓存。错误版本链接可能被浏览器长期固定。
- 可迁移实践：适用于小站点、文档与工具分发；代价是更新要重发二进制；更简替代是静态托管或对象存储；最小契约是 HTML 引用的哈希与资源内容一致。
- 边界测试：请求 `/dist/barecn.min.js?v=任意值`，观察是否返回 immutable；若接受这一行为，就在测试中锁定它，否则改为校验哈希格式或只信任 HTML 生成的链接。

#### 组件：组件文档页

本组件按 slug 无状态渲染组件文档与复制片段；读图目标：看一个 `/c/{slug}` 请求如何组装页面。

```mermaid
sequenceDiagram
    accTitle: 组件文档页的渲染与复制路径
    participant B as 浏览器
    participant H as 路由处理
    participant C as 组件目录
    participant T as 页面模板
    B->>H: GET /c/条目
    H->>C: findComponent
    C-->>H: Component 与相邻项
    H->>T: 填入预览与脚本
    T-->>B: 文档 HTML
    B->>B: 复制片段或 BotSpec
```

文档页不是静态文件：`handleComponentPage` 每次请求从 `catalog` 找组件、取前后邻居、序列化 JSON 片段并执行 `html/template`。`PreviewHTML` 与 `DemoScript` 分别以 `template.HTML`、`template.JS` 注入，所以预览可直接使用组件。

`SnippetJSON` 与 `BotSpecJSON` 让 Copy HTML、Copy for Bot 无需再次请求服务端；Copy for Agents 仍在点击时 fetch 静态的 `/llms-full.txt`，失败会弹出错误 toast。

```go
// component_page.go：页面数据结构与渲染入口（节选，字段合并排版）
type componentPageData struct {
	Component    Component
	Groups       []CategoryGroup
	Prev, Next   *Component
	CSSHash, JSHash, MetricsHash string
	BotSpecJSON  template.JS
	SnippetJSON  template.JS
	PreviewHTML  template.HTML
	DemoScript   template.JS
	SponsorsHTML template.HTML
}

func handleComponentPage(cssHash, jsHash, metricsHash string, sponsors *sponsorsStore) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		slug := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/c/"), "/")
		c, idx, ok := findComponent(slug)
		if !ok { http.NotFound(w, r); return }
		// prev、next 由 catalog 相邻项计算，Groups、哈希与赞助商字段省略
		snipBytes, _ := json.Marshal(map[string]string{"attr": c.SnippetAttr, "tag": c.SnippetTag})
		botBytes, _ := json.Marshal(c.BotSpec())
		var buf bytes.Buffer
		err := componentPageTmpl.Execute(&buf, componentPageData{
			Component: c, Prev: prev, Next: next,
			SnippetJSON: template.JS(snipBytes), BotSpecJSON: template.JS(botBytes),
			PreviewHTML: template.HTML(c.PreviewHTML), DemoScript: template.JS(c.DemoScript),
		})
		if err != nil { http.Error(w, "render component page", http.StatusInternalServerError); return }
		writeBytes(w, r, buf.Bytes(), "text/html; charset=utf-8", "public, max-age=60, must-revalidate")
	}
}
```

##### 设计与实践

- 核心设计：模板按 slug 无状态渲染；页面同时内嵌预览、两套安装片段与 BotSpec JSON，复制 HTML 与 BotSpec 不依赖二次请求。
- 不变量与信任边界：`template.HTML` 与 `template.JS` 跳过转义，当前安全的前提是 `catalog` 为编译期常量；若目录改为用户可编辑内容，必须重新转义或做白名单清洗。
- 可迁移实践：适用于内容来自代码内目录的静态文档；代价是模板与 Go 结构强耦合；更简替代是前端渲染或静态生成；最小契约是预览与代码片段同源、复制失败可见。
- 边界测试：`component_page_regression_test.go` 锁定复制失败时的 toast 文案；可再加一条浏览器级测试：禁用剪贴板后点击 Copy HTML，断言出现错误提示而不是静默失败。

#### 组件：动态 OG 图

本组件把目录条目渲染成社交预览图并复用缓存；读图目标：确认首次生成、进程缓存与条件请求三条路径如何汇合。

```mermaid
sequenceDiagram
    accTitle: OG 图像的生成缓存与条件请求
    participant B as 浏览器
    participant O as OG 路由
    participant R as 渲染器
    participant C as 内存缓存
    B->>O: GET /og/条目.png
    O->>R: Render
    R->>C: 按 slug 查找
    alt 命中缓存
        C-->>R: PNG 与 ETag
    else 未命中
        R->>R: 绘制并编码 PNG
        R->>C: 写入缓存
    end
    R-->>O: PNG 与 ETag
    alt ETag 相同
        O-->>B: 返回 304
    else 首次请求
        O-->>B: 返回 PNG
    end
```

`/og/{slug}.png` 先校验路径只含文件名且以 `.png` 结尾，再查组件。`Render` 复制 1200×630 底板，按 58 到 36 的字号循环自适应标题，绘制分类胶囊、描述与 CLI 安装条，最后编码 PNG。

ETag 取 PNG 字节 SHA-256 前 8 字节；命中 `If-None-Match` 返回 304，未命中返回 PNG 并设置一天缓存。

```go
// og.go：进程缓存与内容哈希 ETag（节选，注释为讲解补充）
func (r *ogRenderer) Render(c Component) ([]byte, string, error) {
	if v, ok := r.cache.Load(c.Slug); ok {
		entry := v.(ogCacheEntry)
		return entry.data, entry.etag, nil // 同一 slug 只渲染一次
	}
	dst := image.NewRGBA(r.template.Bounds())
	copy(dst.Pix, r.template.Pix) // 复制底板，避免并发请求互相涂改
	// 绘制分类胶囊、标题、描述与 CLI 安装条，省略
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&buf, dst); err != nil { return nil, "", err }
	out := buf.Bytes()
	sum := sha256.Sum256(out)
	etag := `"` + hex.EncodeToString(sum[:8]) + `"`
	r.cache.Store(c.Slug, ogCacheEntry{data: out, etag: etag})
	return out, etag, nil
}
```

##### 设计与实践

- 核心设计：用模板底图加服务端字体绘制生成 1200×630，无需浏览器截图；每个 slug 只渲染一次，ETag 由 PNG 内容生成。
- 不变量与故障：字体与底图随二进制嵌入，渲染结果不受部署机字体影响；缓存只增不删但有 30 个 slug 上限；任一绘制或编码错误返回 500，不写缓存。
- 可迁移实践：适用于数量有界的社交卡片图；代价是标题需要字号自适应与两行约束；更简替代是构建期预生成 PNG 或截图服务；最小契约是同 slug 同 ETag、不同 slug 不共享缓存键。
- 边界测试：用超长组件名请求 OG，断言仍返回 1200×630 PNG；连续请求同一 slug，断言 ETag 相同且带 `If-None-Match` 返回 304。`main_test.go` 已覆盖尺寸、ETag 与 304。

#### 组件：赞助商缓存

本组件防止外部赞助商接口拖慢页面；读图目标：看清缓存状态、首次等待上限与后台刷新如何协作。

```mermaid
stateDiagram-v2
    accTitle: 赞助商缓存状态流转
    [*] --> 冷启动
    冷启动 --> 首次拉取: 请求到达
    首次拉取 --> 新鲜: 拉取成功
    首次拉取 --> 空结果: 超时或失败
    新鲜 --> 陈旧: 超过十分钟
    陈旧 --> 后台刷新: 命中缓存
    后台刷新 --> 新鲜: 刷新成功
    后台刷新 --> 陈旧: 刷新失败
    空结果 --> 首次拉取: 下个请求
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 冷启动 | 没有 `fetchedAt` 且没有 `inflight` | 启动一次拉取，最多等 2.5 秒 | 请求方等待或主动取消 |
| 首次拉取 | 持锁创建 `inflight` 通道 | 后来请求复用同一通道，不重复发请求 | 等待 done 或 context 取消 |
| 新鲜 | `time.Since(fetchedAt) < 10min` | 直接返回缓存，不阻塞 | 无 |
| 陈旧 | 快照超过十分钟 | 先返回旧列表，再启动后台刷新 | 继续服务页面 |
| 后台刷新 | `inflight` 非空时去重 | 成功替换快照并更新时间 | 失败则保留旧快照 |
| 空结果 | 首次拉取失败 | 返回空列表；下个请求重新尝试 | 页面继续渲染 |

首次请求只等 2.5 秒并启动一次拉取；已有快照且超过十分钟时，先返回旧列表，再在后台刷新。`inflight` 通道保证同一时刻只有一个 refresh，失败时旧快照继续服务。

```go
// sponsors.go：缓存优先与首次访问超时（节选，注释为讲解补充）
func (s *sponsorsStore) List(ctx context.Context) []kitzeSponsor {
	if s.apiURL == "disabled" { return nil }
	s.mu.Lock()
	if !s.fetchedAt.IsZero() {
		defer s.mu.Unlock()
		if time.Since(s.fetchedAt) >= s.ttl {
			// 陈旧但可用：先返回旧值，后台刷新由 inflight 去重
			s.startRefreshLocked(context.Background())
		}
		return s.sponsors
	}
	if s.inflight == nil {
		// 首次访问只等 2.5 秒，超时返回空列表，不让页面被外部接口拖住
		fetchCtx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
		defer cancel()
		s.startRefreshLocked(fetchCtx)
	}
	done := s.inflight
	s.mu.Unlock()
	select {
	case <-done:
	case <-ctx.Done():
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.sponsors
}
```

##### 设计与实践

- 核心设计：把页面依赖的第三方数据变成缓存优先、后台刷新；请求路径不因外部接口变慢而线性阻塞。
- 不变量与故障：`inflight` 在持锁状态下创建与清空，同一时刻最多一个 refresh；失败不更新 `fetchedAt`，旧快照继续服务，下个请求会再触发刷新。
- 输入清理：`safeHTTPURL` 只接受 `http`/`https` 且有 Host 的地址，`withRefParam` 仅在缺少 `ref` 时补 `ref=barecn`；测试覆盖了 `javascript:` 链接被丢弃、已有 `utm_source` 与新 `ref` 共存。
- 可迁移实践：适用于文档页嵌入非关键第三方内容；代价是首次请求最多等 2.5 秒，上游故障时赞助商区缺席；更简替代是构建期拉取或前端异步加载；最小契约是 TTL、单飞、超时上限与旧值兜底。
- 边界测试：让上游先成功一次再持续超时，断言第二次请求快速返回旧列表且只发起一次后台刷新；首次就超时，断言约 2.5 秒返回空列表。

#### 子系统小结：设计与实践

- 分工：`main.go` 负责边界与缓存头，`component_page.go` 负责页面，`og.go` 负责图像，`sponsors.go` 负责外部数据。
- 共同保证：所有读路径在无数据库、无外部存储时也能返回；唯一出站依赖是赞助商 API，且失败可降级。
- 取舍：服务端按请求拼装文档页与注册表，换来单二进制与一致性；代价是放弃 CDN 静态缓存与多实例共享缓存，OG 与赞助商缓存都只存在于单进程。
- 可迁移实践：适用于小团队的内容站、组件目录与开发工具门户；代价是进程重启后缓存冷启动；更简替代是静态站点生成；最小契约是“内容进二进制、可变数据进缓存”这一分离。边界测试是在赞助商 API 不可达时启动服务，断言首页、`/c/{slug}`、`/r/{slug}.json`、`/og/{slug}.png` 都返回 200，且首页在 3 秒内完成。

## 核心运行链路

沿用全景图的命名，把贯穿示例拆成两段：CLI 拉取与浏览器执行；再用状态图补上关闭、取消与资源释放。

### 链路一：从 shadcn CLI 到本地文件

读图目标：确认组件条目与核心运行时条目之间的依赖如何让 CLI 一次写齐四种文件。

```mermaid
sequenceDiagram
    accTitle: shadcn 安装组件时如何拉取依赖
    participant D as 开发者
    participant C as shadcn CLI
    participant R as 注册表路由
    participant F as 本地项目
    D->>C: 安装组件 JSON
    C->>R: GET /r/组件.json
    R-->>C: 组件条目与核心依赖
    C->>R: GET /r/barecn.json
    R-->>C: CSS 与 JS 全文
    C->>F: 写入资源与组件 HTML
    alt 找不到条目
        R-->>C: 404
        C-->>D: 安装失败
    end
```

CLI 先取组件 JSON，看到 `registryDependencies` 中的 `/r/barecn.json` 后再取核心条目，最后按 `files[].target` 写入 `~/barecn/`。未知 slug 由 `handleRegistry` 返回 404，此时没有组件文件可写；核心条目里的 `content` 是嵌入的完整压缩产物。

```json
{
  "$schema": "https://ui.shadcn.com/schema/registry-item.json",
  "name": "responsive-dropdown-menu",
  "type": "registry:component",
  "title": "ResponsiveDropdownMenu",
  "author": "kitze (https://kitze.io)",
  "description": "Anchored Popover API dropdown menu on desktop, swipeable bottom sheet menu on mobile, with 2-step inline delete confirmation.",
  "categories": ["responsive"],
  "registryDependencies": ["https://barecn.kitze.io/r/barecn.json"],
  "docs": "https://barecn.kitze.io/c/responsive-dropdown-menu",
  "files": [
    {
      "path": "barecn/components/responsive-dropdown-menu.html",
      "type": "registry:file",
      "target": "~/barecn/components/responsive-dropdown-menu.html",
      "content": "<!-- barecn component: ResponsiveDropdownMenu (responsive-dropdown-menu) --> ..."
    }
  ]
}
```

字段形状与 `handleRegistry` 的默认分支一致；`content` 已截断为示意，实际响应包含完整的 `RegistryHTML()` 输出。`registryDependencies` 使用完整 URL，这是 shadcn 规范支持的远程条目写法。

### 链路二：页面启动到第一次打开

读图目标：区分同步 DOM 调用与异步事件，并确认初始化与首次交互由谁触发。

```mermaid
sequenceDiagram
    accTitle: 页面加载后首次打开下拉菜单
    participant B as 浏览器
    participant R as 运行时
    participant D as DOM
    participant N as 原生浮层
    B->>R: 加载模块并执行 boot
    R->>D: init 扫描 data 属性
    R->>D: 注册 MutationObserver
    B->>D: 点击触发按钮
    D-->>R: click 事件
    alt 桌面端
        R->>N: showPopover 并定位
    else 移动端
        R->>N: 迁移节点并 showModal
    end
    N-->>R: toggle 或 close 事件
    R->>D: 同步 aria-expanded
```

首屏阶段 `boot()` 扫描选择器并挂上 `MutationObserver`；点击触发器后，`initPopover` 的 click 监听决定 `open()`，同步调用 `showPopover()` 或生成 sheet。`showPopover()` 与 `showModal()` 是同步 DOM 调用，后续的 `toggle`、`click`、`bare:close` 事件与退场定时器才是异步边界。

```js
// src/kitze-ui.js：点击切换与原生 toggle 后的资源管理（节选，注释为讲解补充）
trigger.addEventListener("click", (e) => {
  e.stopPropagation();
  sheet || surface.matches(":popover-open") ? close() : open();
});
surface.addEventListener("toggle", (e) => {
  const on = e.newState === "open";
  trigger.setAttribute("aria-expanded", String(on));
  if (on) {
    place();
    window.addEventListener("scroll", onVP, true); // 打开期间跟随滚动，关闭时移除
    window.addEventListener("resize", onVP);
    $('[role="menuitem"], input, button, a', surface)?.focus();
  } else {
    window.removeEventListener("scroll", onVP, true);
    window.removeEventListener("resize", onVP);
    $$("[data-confirming='true']", surface).forEach(resetConfirmItem);
  }
});
```

::warning[运行时没有对 Popover API 或 `<dialog>` 做特性检测与 polyfill]；在不支持 `showPopover()` 的浏览器里会直接抛错。需要覆盖旧浏览器时，应在业务入口先检测并降级到 `showModal()` 或关闭响应式抽屉。

### 链路三：关闭、取消与一次清理

读图目标：补齐从已打开到已移除的所有出口，确认定时器、取消与动态节点清理只执行一次。

```mermaid
stateDiagram-v2
    accTitle: 响应式对话框的完整生命周期
    [*] --> 已关闭
    已关闭 --> 已打开: open 调用 showModal
    已打开 --> 下滑中: 指针拖动
    下滑中 --> 已打开: 未达阈值
    下滑中 --> 关闭中: 达到阈值
    已打开 --> 关闭中: 关闭请求
    关闭中 --> 已关闭: 定时器到期
    关闭中 --> 已关闭: 减少动效
    关闭中 --> 已移除: 动态生成
    已移除 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已关闭 | 初始或 `finish()` 之后 | `<dialog>` 不在顶层；静态元素仍留在 DOM | `open()` |
| 已打开 | `open()` 调用 `showModal()` 后 | 浏览器接管焦点与 Esc；`bare:open` 已广播 | 关闭、下滑、点击遮罩 |
| 下滑中 | 指针按在把手、头部或滚动顶部 | 写 `--drawer-swipe-y` 与 progress；`data-swiping` 禁用过渡 | 释放、取消 |
| 关闭中 | 遮罩、关闭键、Esc、下滑超阈值 | 写 `data-closing` 播放退场；`close()` 本身幂等 | 无，等待 `finish()` |
| 已移除 | 动态对话框收到 `bare:close` | `onClose` 先执行，再 `dialog.remove()` | 无，终态 |

`close()` 是唯一把状态推进到关闭的入口：它先写 `data-closing` 触发 CSS 退场，再在 260ms 后调用原生 `dialog.close()` 并广播 `bare:close`。动态 `openDialog` 只在收到 `bare:close` 后移除节点，并有 `done` 一次性守卫。

```js
// src/kitze-ui.js：openDialog 的清理与返回值（节选，注释为讲解补充）
let done = false;
dialog.addEventListener("bare:close", () => {
  if (done) return; // 一次性守卫：关闭事件与移除不会触发两次 onClose
  done = true;
  onClose?.(body, dialog);
  dialog.remove(); // 动态生成的 dialog 不留在 DOM；静态对话框不经过这里
}, { once: true });

onMount?.(body, ctrl, dialog);
ctrl.open();
return { dialog, body, close: ctrl.close };
```

| 失败或边界 | 责任方 | 可观察结果 |
| --- | --- | --- |
| `onMount` 抛错 | `openDialog` 调用方 | 源码未捕获异常，`ctrl.open()` 不执行，`dialog` 留在 `document.body` 但未打开 |
| 动态对话框关闭 | `openDialog` 的 `bare:close` 监听 | `onClose` 执行一次，随后节点移除 |
| 静态对话框关闭 | `initResponsiveDrawer` | 节点留在 DOM，可再次 `open()` |
| 确认对话框取消 | `kitzeConfirm` 的 `settled` 守卫 | `Promise` 只 resolve 一次，关闭回调不会二次改写结果 |

## 关键机制与设计取舍

下面四项机制决定了 barecn 的边界与可迁移性。每项先给读图目标，再给源码证据与取舍。

### 机制：属性驱动的幂等挂载

读图目标：确认动态插入的子树如何只挂载一次，以及哪些变化根本不会被观察。

```mermaid
sequenceDiagram
    accTitle: 动态插入节点只挂载一次
    participant H as 页面脚本
    participant M as MutationObserver
    participant R as init
    participant W as WeakSet 与 WeakMap
    H->>M: 插入新菜单节点
    M->>R: 对新增子树调用 init
    R->>W: 查询 INIT 是否已有节点
    alt 未标记
        W-->>R: false
        R->>W: 写入 INIT 与控制器
    else 已标记
        W-->>R: true
        R-->>M: 直接返回
    end
```

挂载机制依赖两个全局容器：`INIT` 记录已挂载节点，`CTRL` 记录控制器；`init(root)` 对根节点自身与后代分别匹配选择器。`boot()` 在 `DOMContentLoaded` 或立即执行，并只观察 `childList` 新增，所以属性变化与移除都不会触发重新绑定。

```js
// src/kitze-ui.js：幂等入口与新增节点观察（节选，注释为讲解补充）
export function init(root = document) {
  if (!root || (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11)) return;
  for (const [sel, fn] of SELECTORS) {
    if (root.nodeType === 1 && root.matches(sel)) fn(root);
    root.querySelectorAll?.(sel).forEach(fn);
  }
  // 末尾还会同步移动端切换按钮的 aria-pressed，省略
}

const boot = () => {
  init(document);
  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    new MutationObserver((ms) => {
      // 只观察新增节点：移除、属性变化不会触发重新挂载或清理
      for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) init(n);
    }).observe(document.documentElement, { childList: true, subtree: true });
  }
};
document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", boot, { once: true }) : boot();
```

取舍在于把生命周期压缩成一次性的标记：节点增强后不再变化，换来零依赖与可预测的挂载，但也意味着没有销毁与重配入口。

::warning[这种挂载模型默认节点一旦增强就长期有效]，并不支持运行期改 `data-*` 配置。它适合模板替换与 HTMX，但不适合需要重复利用同一节点切换配置的编辑器；后者需要额外的 `destroy` 与强制重挂接口。

- 对照参考：Basecoat 的运行时公开 `init(name, { force: true })`、`initAll`、`deferMutations()` 与内部 `destroy` 钩子，用于缓存 DOM 恢复与动态更新；barecn 当前只覆盖“新增即初始化”这一半生命周期。
- 可迁移实践：若在新项目中复刻，保留 `init(root)` 幂等与“属性即输入”，同时把清理函数与副作用登记在同一个控制器对象里；边界测试为“插入、移除、按快捷键、断言无响应”。
- 最小实现契约：`init` 可重复调用、每个节点一个控制器、控制器可被 `WeakMap` 反查；这三点比 30 个原语本身更重要。

### 机制：原生浮层与移动端 Sheet 的同一性

读图目标：确认一份内容如何在两个宿主之间可逆迁移，以及迁移后谁负责触发原浮层的事件。

```mermaid
flowchart TD
    accTitle: 浮层内容在桌面与移动宿主间的迁移
    A([打开请求]):::entry --> B{移动端}
    B -->|否| C[复用原浮层]:::core
    B -->|是| D[生成对话框宿主]:::core
    D --> E[[迁移子节点并重绑事件]]:::core
    C --> F{关闭}
    E --> F
    F -->|桌面| G[hidePopover]:::ok
    F -->|移动| H[归还子节点并移除宿主]:::ok
```

`openSurfaceAsSheet` 不克隆 DOM，而是把 `surface.childNodes` 移入新 `dialog` 的 body；表单值、节点身份与已绑定监听器都保留。关闭时反向迁移，并在归还前重置当前打开周期里的确认状态。迁移产生的节点新增会被 MutationObserver 再次扫描，但 `INIT` 让挂载函数直接返回。

```js
// src/kitze-ui.js：内容迁移与可逆归还（节选，注释为讲解补充）
function openSurfaceAsSheet(owner, surface, opts = {}) {
  const nodes = Array.from(surface.childNodes);
  return openDialog({
    title: opts.title || owner.dataset.title || "",
    forceMobile: true,
    menuMode: opts.menuMode,
    onMount: (body, ctrl) => {
      body.append(...nodes); // 迁移真实节点而非克隆，保留表单值与已有绑定
      opts.onOpen?.(body, ctrl.close);
    },
    onClose: (body) => {
      $$("[data-confirming='true']", body).forEach(resetConfirmItem);
      surface.append(...Array.from(body.childNodes)); // 归还给原 surface，供桌面端再次使用
      opts.onClose?.();
    },
  });
}
```

- 设计取舍：同一份内容只维护一套 DOM 与样式，避免“桌面菜单”和“移动抽屉”两套结构漂移；代价是事件根会改变，所有依赖 `owner.contains(item)` 或局部闭包的逻辑都要重新确认。
- 迁移证据：`wireMenu` 在 item 不在 owner 内时，先向 item 派发不冒泡事件，再向 owner 派发冒泡事件，正是为迁移后的删除项保留业务监听入口。
- 可迁移实践：适用于同一个浮层需要两种宿主容器的交互；更简替代是始终使用 `<dialog>` 并只改变桌面端定位；最小契约是节点所有权可逆、事件出口不依赖固定父子关系。
- 边界测试：在移动视口打开、关闭、再切回桌面视口重新打开，断言菜单项只存在于一个宿主内、`aria-expanded` 正确、删除确认第一次不会触发事件。

### 机制：单一目录到四个投影

读图目标：看一个 `Component` 如何在不生成中间文件的情况下投影到站点、注册表、图像与 Agent 文本。

```mermaid
flowchart TD
    accTitle: 单一组件目录的四个投影
    CAT[(catalog 条目)]:::store --> RHTML[[注册表 HTML]]:::core
    CAT --> BOT[[BotSpec 文本]]:::core
    CAT --> PAGE[[文档页模板]]:::core
    CAT --> OG[[OG 渲染器]]:::core
    PAGE --> DOC[文档页]:::ok
    OG --> PNG[预览图]:::ok
    BOT --> AGENT[Agent 片段]:::ok
```

`Component` 是唯一内容记录：`RegistryHTML` 生成可安装片段，`BotSpec` 生成给 Agent 的 Markdown，页面模板消费 `PreviewHTML`、`SnippetAttr`、`DemoScript`，OG 只消费标题、分类、描述。所有投影在进程内完成，没有生成文件、没有构建插件。

```go
// components.go：BotSpec 把目录条目输出为 Agent 可复制的 Markdown（节选，注释为讲解补充）
func (c Component) BotSpec() string {
	lang := c.SnippetLanguage()
	var b strings.Builder
	b.WriteString(fmt.Sprintf("# %s — barecn (Zero-React)\n", c.Name))
	b.WriteString(fmt.Sprintf("Docs: https://barecn.kitze.io/c/%s\n", c.Slug))
	b.WriteString(fmt.Sprintf("shadcn CLI: npx shadcn@latest add https://barecn.kitze.io/r/%s.json\n", c.Slug))
	b.WriteString("Full spec: https://barecn.kitze.io/llms-full.txt\n\n")
	b.WriteString("## Install (once per page)\n")
	b.WriteString(`<link rel="stylesheet" href="https://barecn.kitze.io/dist/barecn.min.css" />` + "\n")
	b.WriteString(`<script type="module" src="https://barecn.kitze.io/dist/barecn.min.js"></script>` + "\n\n")
	b.WriteString("## Behavior\n" + c.Behavior + "\n\n## Attributes & API\n")
	for _, row := range c.APIRows {
		b.WriteString(fmt.Sprintf("- `%s` (%s): %s\n", row.Name, row.Values, row.Description))
	}
	b.WriteString("\n## Copy-Paste Snippet\n```" + lang + "\n" + c.SnippetAttr + "\n```\n")
	if c.SnippetTag != "" {
		b.WriteString("\n## Optional Custom Element Alias\n```html\n")
		b.WriteString(c.SnippetTag)
		b.WriteString("\n```\n")
	}
	return b.String()
}
```

- 设计取舍：内容与代码同仓，编译器保证字段名与类型合法，测试可遍历全部条目；代价是目录膨胀到 1283 行，新增组件必须重编译，内容编辑不如 Markdown 文件直观。
- 已知缺口：==`demo/llms.txt` 与 `demo/llms-full.txt` 是静态文件，不是目录投影==。README 与文档页都把它们当作 Agent 入口，但新增组件不会自动出现在其中；这是单一目录原则的明显例外。
- 可迁移实践：适用于组件数量在几十个、每个组件有多份派生产物的站点；更简替代是“目录 JSON 加构建期生成静态文件”；最小契约是每个投影只读目录、不反向写目录。
- 边界测试：遍历 `catalog`，为每个 slug 断言注册表、文档页与 OG 都可达，并校验 `llms.txt` 中列出的组件数与 `len(catalog)` 相等；最后一项在当前实现会提醒手工同步。

### 机制：双命名兼容层

读图目标：确认新旧命名在属性、事件、全局 API 三层如何并存，以及状态是否只有一份。

```mermaid
flowchart TD
    accTitle: bare 与 kitze 两套命名的汇合
    A([data-bare 属性]):::entry --> R[[init 控制器]]:::core
    B([bare 自定义元素]):::entry --> R
    R --> E[[emitDual 事件]]:::core
    E --> X[bare: 事件]:::ok
    E --> Y[kitze: 事件]:::ok
    R --> API[window.barecn]:::core
    API --> ALIAS[window.kitzeUI]:::ok
```

重命名采用加性策略：新的 `bare` 命名是主名，旧的 `kitze` 命名在每一层同时保留，包括属性、标签、事件与全局对象。实现集中在 `emitDual`、`def` 的循环和文件末尾的 `api` 赋值；业务组件不需要知道当前用哪套名字。

```js
// src/kitze-ui.js：双事件、元素别名与全局 API（节选，注释为讲解补充）
const emitDual = (target, name, detail, bubbles = true) => {
  target.dispatchEvent(new CustomEvent(`bare:${name}`, { bubbles, detail }));
  target.dispatchEvent(new CustomEvent(`kitze:${name}`, { bubbles, detail })); // 旧名同发一份
};

const def = (t, c) => !customElements.get(t) && customElements.define(t, c); // 防止重复注册同名元素抛错
for (const prefix of ["bare", "kitze"]) {
  def(`${prefix}-responsive-drawer`, class extends HTMLElement {
    connectedCallback() {
      const d = $("dialog", this);
      if (!d) return;
      if (this.hasAttribute("size") && !d.dataset.size) d.dataset.size = this.getAttribute("size");
      if (this.hasAttribute("data-force-mobile") && !d.dataset.forceMobile) d.dataset.forceMobile = this.getAttribute("data-force-mobile");
      initResponsiveDrawer(d, this); // 自定义元素只是 data 属性挂载的薄壳
    }
    open(o) { getCtrl(this)?.open(o); }
    close() { getCtrl(this)?.close(); }
    toggle(o) { getCtrl(this)?.toggle(o); }
  });
  // 其余 6 组省略：theme-switch、segmented-control、tabs、popover、dropdown、command
}

const api = { init, isMobile, setForceMobile, toggleForceMobile, dialog: openDialog, alert: kitzeAlert,
  confirm: kitzeConfirm, confirmDelete: kitzeConfirmDelete, toast: kitzeToast, setTheme, toggleTheme,
  open: openKitze, close: closeKitze, toggle: toggleKitze, closeClosest };
window.barecn = api;
window.kitzeUI = api; // 同一对象两个全局名，避免两套状态
```

- 设计取舍：兼容层是加性的，不复制状态；代价是 CSS 选择器与初始化选择器变长、事件可能被两套命名各处理一次，文档与类型也要维护两份名字。
- 可迁移实践：适用于公开 API 更名或包名迁移；代价是永久保留旧名字或等待明确废弃窗口；更简替代是一次性破坏式升级；最小契约是“新旧入口指向同一状态与同一控制器”，而非两套实现。
- 边界测试：同时监听 `bare:open` 与 `kitze:open`，断言一次打开各收到一次且 `detail` 相同；只写旧属性 `data-kitze-dropdown` 的节点也应获得与主名一致的行为。
- ::principle[兼容层只增加入口，不复制状态]；如果无法保证同一控制器，宁可做版本化迁移，也不要维护两条逻辑路径。

## 实践建议与设计启示

如果要把这套结构迁移到自己的项目，先决定三件事：内容是否编译期固定、运行时是否允许原生浮层、外部依赖是否值得阻塞首屏。下面给出接入、部署、选型、排障与迁移对照。

### 最小接入：三个产物与两行标签

读图目标：确认一个页面从零到可交互需要的最小依赖，以及 CLI 安装不是必需项。

```mermaid
flowchart TD
    accTitle: 最小接入需要的产物与挂载点
    A([HTML 页面]):::entry --> B[link 样式表]:::core
    A --> C[module 脚本]:::core
    A --> D[组件标记]:::entry
    B --> E[(barecn.min.css)]:::store
    C --> F[(barecn.min.js)]:::store
    D --> G[[init 自动挂载]]:::core
    F --> G
    G --> H([可交互原语]):::ok
```

最小接入只需三个产物：CSS、ES module、带 data 属性的 HTML。CLI 不是必需项，它只是把同样的两个资源复制进项目，并写入组件的 HTML 片段。

```html
<!-- 样式负责外观，ES module 负责自动挂载；两者每页只加载一次 -->
<link rel="stylesheet" href="https://barecn.kitze.io/dist/barecn.min.css" />
<script type="module" src="https://barecn.kitze.io/dist/barecn.min.js"></script>

<!-- 任意服务端模板中放入原语；无需额外 init 标记 -->
<div data-bare-dropdown data-title="Actions">
  <button type="button" class="btn" data-variant="outline" data-popover-trigger aria-haspopup="menu">Actions</button>
  <div popover="auto" role="menu">
    <button type="button" class="bare-menu-item" role="menuitem">Duplicate</button>
    <button type="button" class="bare-menu-item" role="menuitem" data-variant="destructive" data-confirm-inline>Delete</button>
  </div>
</div>
```

```bash
# 等价方案：让 shadcn CLI 把资源与片段复制到项目
npx shadcn@latest add https://barecn.kitze.io/r/responsive-dropdown-menu.json
```

### 部署边界

读图目标：明确构建阶段与运行容器的分工，以及客户端只通过 HTTP 与注册表接触服务。

```mermaid
flowchart TD
    accTitle: 多阶段构建与部署边界
    subgraph Build[构建机]
        SRC([源码与素材]):::entry --> ASSETS[[Bun 资源构建]]:::core --> DIST[(压缩资源)]:::store
        DIST --> GO[[Go 静态编译]]:::core
    end
    subgraph Runtime[alpine 容器]
        BIN([单文件服务]):::core
    end
    subgraph Users[使用者]
        BROWSER[浏览器]:::entry
        CLI[shadcn CLI]:::entry
    end
    GO -->|复制产物| BIN
    BROWSER -->|HTTP| BIN
    CLI -->|拉取条目| BIN
```

构建阶段用 Bun 跑 Tailwind 与压缩，再由 Go 把 `dist`、演示页、字体和底图嵌入单文件；运行容器只有二进制、CA 证书与健康检查。进程内无数据库，唯一出站依赖是赞助商 API。

```dockerfile
# Dockerfile：资源构建、Go 编译与最小运行镜像（节选，注释为讲解补充）
FROM oven/bun:1-alpine AS assets
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY src ./src
COPY demo ./demo
COPY scripts ./scripts
COPY components.go component_page.go sponsors.go ./
# demo/demo.css 通过 @source 扫描 Go 文件中的 Tailwind 类名，所以必须复制它们
RUN bun run build:css && bun run build:js && bun run build:demo-css && bun scripts/measure.mjs

FROM golang:alpine AS builder
COPY --from=assets /app/dist ./dist
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /server .

FROM alpine:3.21
COPY --from=builder /server /usr/local/bin/server
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/api/health" || exit 1
ENTRYPOINT ["/usr/local/bin/server"]
```

构建边界的隐蔽耦合在 `demo/demo.css`：它显式 `@source "./index.html"`、`../components.go`、`../component_page.go`、`../sponsors.go`。

这解释了 Dockerfile 的 `assets` 阶段为何要复制三个 Go 文件；只复制 `src` 与 `demo` 时，文档页中由 `components.go` 预览片段使用的工具类不会被 Tailwind 生成。

### 选型决策

读图目标：用三个条件判断 barecn 是否合适；它不覆盖所有零 React 方案。

```mermaid
flowchart TD
    accTitle: 什么时候选择 barecn
    A([目标 shadcn 风格]):::entry --> B{已有 React}:::core
    B -->|是| C[用 shadcn/ui]:::ok
    B -->|否| D{可接受原生浮层}:::core
    D -->|否| E[选重运行时方案]:::warn
    D -->|是| F{需要复杂状态}:::core
    F -->|是| G[选框架方案]:::ok
    F -->|否| H([适合 barecn]):::ok
```

| 条件 | 建议 | 主要原因 |
| --- | --- | --- |
| 已有 React 与组件体系 | 直接用 shadcn/ui | 注册表与组件代码已在 React 生态内，避免并排维护两套交互运行时 |
| 无 React、可接受原生 `<dialog>` 与 Popover | barecn | 两行标签即可接入，30 个原语与注册表齐备 |
| 需要兼容不支持原生浮层的浏览器 | React 方案或自行补 polyfill | barecn 运行时不提供特性检测与回退 |
| 页面以低频表单为主 | 原生 `<details>`、表单控件加 Basecoat 样式 | 无需 JavaScript 也能完成，运行时体积为零 |
| 需要大量受控表单与跨组件状态 | 框架方案 | DOM 作为唯一状态源不适合复杂派生状态 |

### 排障决策

读图目标：按症状定位是资源加载、属性挂载、动态插入还是浏览器能力问题；与选型图分开使用。

```mermaid
flowchart TD
    accTitle: 菜单点不开时的排查顺序
    A([菜单点不开]):::entry --> B{脚本是否加载}:::core
    B -->|否| C[检查 module 路径与 CSP]:::danger
    B -->|是| D{节点是否带 data 属性}:::core
    D -->|否| E[补属性或改自定义元素]:::warn
    D -->|是| F{节点是否后插入}:::core
    F -->|是| G[确认已调用 init 或等待观察器]:::warn
    F -->|否| H[检查浏览器原生浮层支持]:::danger
```

| 可观察症状 | 先检查 | 下一步 |
| --- | --- | --- |
| 菜单点击无反应 | 控制台是否有模块加载或 `showPopover` 错误；节点是否有 `data-bare-dropdown` 或 `bare-dropdown` | 补 `type="module"`，检查路径与 CSP；动态插入节点确认经过 `init` 或等待观察器 |
| 桌面端也弹成底部抽屉 | `html[data-bare-force-mobile="true"]`、元素是否有 `data-force-mobile`；是否缺 `data-responsive="false"` | 清除强制移动端标记；给特殊浮层加 `data-mobile-view="keep"` 或 `data-responsive="false"` |
| 删除第一次点击就生效 | 元素是否有 `data-confirm-inline`；点击时是否按住了 ⌘/Ctrl | 去掉修饰键或补属性；修饰键点击是设计内的旁路 |
| `/r/{slug}.json` 返回 404 | slug 是否在 `catalogBySlug`；`/r/registry.json` 是否列出 | 检查 `components.go` 的 `Slug`；本地使用 `localhost` 时确认 `registryBaseURL` 生成的是当前 Host |
| 赞助商区缺失 | `/api/sponsors` 是否 200；外部 API 是否超时；链接是否被 `safeHTTPURL` 过滤 | 页面应继续可用；等 TTL 后重试，检查 `SPONSORS_API_URL` 与链接协议 |
| OG 图不更新 | 响应 ETag 与客户端 `If-None-Match`；slug 与 `Component` 字段是否变化 | 同 slug 且内容不变返回 304 属预期；用新 slug 或清缓存验证渲染路径 |
| 文档页复制失败 | `navigator.clipboard` 与 `execCommand` 是否可用；`/llms-full.txt` 是否可达 | 页面会 toast 提示；检查测试锁定的失败分支与资源路径 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 单 Go 二进制，资源靠 `embed.FS` | 内容与分发物同版本发布，不依赖磁盘路径 | 多实例或边缘部署时改为对象存储与 CDN；目录可移入 JSON 或数据库 | 断网启动容器，断言首页、文档页与注册表仍返回 200 |
| `data-*` 属性加 WeakSet 幂等挂载 | 属性即契约、`init(root)` 可重放 | 接入 React/Vue 时把绑定与清理放进 effect；补 `destroy` 与强制重挂 | 同一节点插入两次只绑定一次；移除后快捷键不再响应 |
| 原生 `<dialog>` 与 Popover 承载浮层 | 桌面与移动共用一套内容，移动端迁移节点 | 旧浏览器补 polyfill 或降级为 CSS 抽屉；事件根变化处改用委托 | 375px 与 1280px 视口各走一遍打开、Esc、遮罩、下滑 |
| 单一 `catalog` 投影出页面、注册表、OG、BotSpec | 一个字段源，投影只读 | 内容可编辑时迁出 Go 字面量，并在模板边界恢复转义 | 每个 slug 的三条路由可达；重复 slug 能被测试发现 |
| 赞助商 SWR 与 2.5 秒首访超时 | 非关键依赖缓存优先、单飞、旧值兜底 | 若数据变成关键路径，取消 stale-on-error 并显式暴露加载态 | 上游成功一次后持续超时，断言页面快速返回旧值且只刷新一次 |
| 双命名与双事件 | 新旧入口指向同一状态与控制器 | 新项目直接删掉旧名；包迁移用版本化入口代替永久双写 | 同时监听两套事件各收到一次，或新项目断言不存在 kitze 命名 |
| 内容哈希、gzip、ETag 与 Vary | 静态资源可长期缓存，动态图可条件请求 | 接 CDN 时只让 HTML 引用校验过的哈希；不要信任任意 `?v=` | 同 slug 的 OG 返回 304；带错误版本参数不产生长期缓存 |

### 可复现的最小实现

下面把机制 1 与机制 2 压缩成可运行的骨架，省略 30 个原语的具体细节，保留幂等挂载、控制器查找与原生浮层调用三个契约。

```js
// 简化示意，非仓库源码：最小可运行版本的挂载核心
const INIT = new WeakSet();
const CTRL = new WeakMap();
const SELECTORS = [["[data-bare-dropdown]", initMenu], ["[data-bare-responsive-drawer]", initDialog]];

export function init(root = document) {
  for (const [sel, fn] of SELECTORS) {
    if (root.nodeType === 1 && root.matches(sel)) fn(root);
    root.querySelectorAll?.(sel).forEach(fn);
  }
}
function once(el, fn) {
  if (INIT.has(el)) return; // 幂等边界：重复扫描不会重复绑定监听器
  INIT.add(el);
  return fn(el);
}
function initMenu(el) {
  return once(el, () => {
    const trigger = el.querySelector("[data-popover-trigger]");
    const surface = el.querySelector("[popover]");
    const ctrl = { open: () => surface.showPopover(), close: () => surface.hidePopover() };
    CTRL.set(el, ctrl);
    trigger.addEventListener("click", () => surface.matches(":popover-open") ? ctrl.close() : ctrl.open());
  });
}
function initDialog(el) {
  return once(el, () => {
    CTRL.set(el, { open: () => el.showModal(), close: () => el.close() });
  });
}
export const api = { init, open: (el) => CTRL.get(el)?.open(), close: (el) => CTRL.get(el)?.close() };
```

:::success[可验证的最小结果]：把两段带属性的 HTML 插入页面，调用一次 `api.init()`，菜单可在桌面打开、通过 `api.open` 可再次打开，且重复调用 `init` 不产生第二个控制器。再按“移除节点、重新插入、再次 init”的顺序测试，即可暴露当前实现缺少清理钩子的边界。

## 参考来源

### 相关高星 GitHub 仓库

- [hunvreus/basecoat](https://github.com/hunvreus/basecoat)：barecn 样式层直接使用的 `basecoat-css` 来源；对照其 `init`、`destroy` 与 `deferMutations` 生命周期，可以看清 barecn 运行时只覆盖了新增节点初始化。
- [shadcn-ui/ui](https://github.com/shadcn-ui/ui)：`registry.json` 与 `registry-item.json` 协议及 CLI 的来源，帮助理解 `registryDependencies` 与 `files[].target` 为什么能让一个 JSON 安装多个文件。
- [tailwindlabs/tailwindcss](https://github.com/tailwindlabs/tailwindcss)：Tailwind v4 的 CSS-first 配置与构建实现，对应 `src/kitze-ui.css` 的 `@import`、`@layer` 与 `@starting-style` 写法。

### 相关深度文章与官方资料

- [registry-item.json 规范](https://ui.shadcn.com/docs/registry/registry-item-json)：官方字段定义，说明 `registryDependencies` 支持完整 URL、`files[].target` 支持 `~` 项目根路径。
- [MDN Popover API](https://developer.mozilla.org/en-US/docs/Web/API/Popover_API)：解释 `showPopover()`、`hidePopover()`、top layer、light dismiss 与 `toggle` 事件，是共享浮层实现的基础。
- [MDN dialog 元素](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/dialog)：解释 `showModal()`、`cancel`、焦点管理与 `::backdrop`，对应 ResponsiveDialog 的原生行为。
- [MDN 使用自定义元素](https://developer.mozilla.org/en-US/docs/Web/API/Web_components/Using_custom_elements)：解释 `connectedCallback()` 与 `customElements.define()`，对应运行时末尾的 `<bare-*>`、`<kitze-*>` 薄壳。
- [Tailwind CSS v4.0 发布说明](https://tailwindcss.com/blog/tailwindcss-v4)：解释 `@import "tailwindcss"`、CSS-first 配置、`@starting-style` 与自动内容检测，对应本项目的构建与退场动画。
