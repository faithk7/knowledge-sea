---
slug: mose-web-components-gallery-architecture
title: Mose 源码导读：元数据驱动的 Web Components 组件库与单文件 Studio
summary: 拆解 hemoouren/mose 的 102 个零依赖 Web Components、构建期代码生成、单文件 Gallery 与可选 SQLite 账户同步，重点解释契约、事件边界、版本闸门与身份命名空间。
topics:
- open-source
tags:
- architecture
- ui
- web-components
- shadow-dom
language: zh
status: published
access: free
published_at: 2026-12-26T08:40:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/hemoouren/mose
  references: []
  generated_at: 2026-12-26T08:44:14.813Z
---

## 核心结论

Mose 的核心不是某个前端框架，而是一套 **组件源码、元数据契约与构建期生成** 组成的静态分发系统。仓库里有 102 个 `motion-*` 自定义元素，每个组件都能单独复制运行，也可以被 Gallery 动态注册、调参、预览和打包。

- **一份元数据驱动多类产物**：`meta/*.json` 同时生成 Studio 数据、React 适配器、单组件 JS、demo、README、AI 提示词、registry 与 ZIP。==元数据是唯一的发布契约==。
- **组件零依赖且自带边界**：全部组件使用开放 Shadow DOM，自定义事件统一设置 `bubbles` 与 `composed`，素材在注册或打包时替换成 data URL。
- **静态优先，服务端可选**：`docs/index.html` 是可直接打开的单文件离线站；`server.cjs` 只追加账户、会话与收藏同步，不参与组件浏览与下载。
- **客户端同步有版本闸门**：本地先改标记，再用串行队列提交；==服务端快照只能在没有更新本地变更时覆盖界面==。
- **身份按命名空间隔离**：邮箱密码、Google `sub` 与手机号各自对应独立账户，不按邮箱合并；一次性挑战在服务端只保存摘要。

::warning[README 宣称支持 MCP，但截至提交 1c6d5f3，仓库内未发现 MCP 服务端或工具注册实现；可核验的 AI 产物是 `prompt.txt`、`AI-Prompts.md` 与 `registry.json`]

## 背景

Mose 面向三类使用者：想把现成交互组件嵌入站点的开发者、想批量下载并二次分发的设计/前端团队，以及用提示词让代码生成工具复刻组件的 AI 使用者。仓库把这三类需求收束到同一条流水线：组件作者维护 `src/<slug>.js` 与 `meta/<slug>.json`，构建脚本生成所有交付物。

典型用例是 `task-card`：开发者在 Gallery 把 `checked` 调到 2，复制 HTML 或 React 用法，或下载含 JS、TSX、demo、README 与提示词的 ZIP；登录后收藏还能跨设备同步。

这个用例带来三条硬约束。第一，组件要能被直接复制到任意站点，不能要求消费者安装运行时或构建工具。第二，Gallery 要能静态托管并离线打开，因此页面不能依赖服务端渲染或在线接口。第三，账户同步只能是增强能力，未登录访客仍要能完成浏览、调参与下载。

```text
仓库目录与运行角色
mose/
├── src/*.js              102 个自定义元素源码
├── meta/*.json           组件契约、示例与提示词
├── media/ thumbs/        组件素材与 Gallery 缩略图
├── build.cjs             构建编排入口
├── core.js               浏览器与构建期共用的代码生成器
├── index.tpl site.js     单文件 Studio 的模板与运行时
├── server.cjs            可选账户与收藏服务
├── boards/               设计总览生成器与清单
├── hosting/build.mjs     平台 Worker 适配
└── docs/ dist/           构建产物与交付目录
```

## 系统全景

Mose 的进程边界可以分成四层：构建进程、浏览器 Studio、可选 Node 服务，以及仅在配置后参与的外部身份提供方。下面的组件图按依赖方向画出这些边界与数据归属。

```mermaid
flowchart TD
  accTitle: Mose 的构建、运行与同步边界
  V([访客]):::entry
  subgraph Build[构建进程]
    B[build.cjs 编排]:::core
    C[core.js 生成器]:::core
  end
  subgraph Data[仓库输入]
    D[(meta 与 src)]:::store
  end
  subgraph Browser[浏览器 Studio]
    E[site.js 运行时]:::core
  end
  subgraph Server[可选 Node 服务]
    F[server.cjs 接口]:::core
    G[(SQLite)]:::store
  end
  H[Google 与 Twilio]:::external
  D --> B
  B --> C
  B --> E
  V --> E
  E --> F
  F --> G
  F --> H
```

构建进程读取 `meta` 与 `src`，通过 `core.js` 生成页面与组件包，再把可静态托管的产物交给浏览器。浏览器中的 `site.js` 只依赖嵌入的数据和 `JSZip`；只有登录、收藏同步等动作才访问 `server.cjs`。服务端把状态写入 SQLite，并只在 Google 或短信登录被配置时调用外部提供方。

| 功能 | 子系统 | 组件与入口 | 调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 组件实现 | 组件运行时 | `src/*.js` 中的 `motion-*` | 浏览器、Studio | 属性与交互事件，输出 DOM 与 CustomEvent | 元素实例内 | `src/task-card.js` 等 |
| 组件契约 | 组件运行时 | `meta/*.json` | `build.cjs`、`core.js`、Studio | JSON 记录，输出 props、events、example、prompt | 仓库文件 | `meta/task-card.json` |
| 构建编排 | 构建交付 | `build.cjs` | 开发者、CI | 读取源码与元数据，输出页面、注册表与 ZIP | 构建产物 | `build.cjs` |
| 代码生成 | 构建交付 | `core.js` 的 `sourceFor`、`jsx`、`filesFor` | 构建脚本、浏览器 | 数据记录，输出 JS、TSX、demo、README | 无状态 | `core.js` |
| 单页 Studio | 浏览器运行时 | `index.tpl` 与 `site.js` | 访客 | 地址与表单输入，输出预览、代码与 ZIP | `localStorage` 与内存 | `site.js` |
| 账户与收藏接口 | 可选服务 | `server.cjs` 的 `createStudio` | `site.js` | JSON 请求，输出会话 Cookie 与收藏列表 | SQLite | `server.cjs` |
| 持久化 | 可选服务 | `account`、`login`、`identity`、`challenge`、`library` 表 | `server.cjs` | SQL 读写与过期清理 | SQLite 文件 | `server.cjs` |
| 托管适配 | 交付 | `hosting/build.mjs`、CI 工作流 | 平台与运维 | 静态 HTML，输出 Worker 或 Pages 站点 | 平台侧 | `hosting/build.mjs` |

这样划分职责的理由是让每条边界都能单独成立。组件不依赖 Studio，复制 `task-card.js` 就能工作；Studio 不依赖服务端，静态托管即可浏览与下载；服务端不参与内容生成，升级认证逻辑不会影响组件包。

| 边界 | 划分理由 | 合并后的问题 |
| --- | --- | --- |
| 构建期与浏览器运行期 | 构建期完成校验、素材内嵌与适配器生成 | 离线页面需要 Node 或构建工具，React 适配器无法预生成 |
| 组件源码与 Studio | 组件可脱离 Gallery 单独分发 | 组件会携带 Gallery 逻辑，无法作为独立文件复制 |
| 静态页面与账户服务 | 未登录访客也能浏览、调参与下载 | 必须部署数据库才能查看组件 |
| 服务端与外部身份提供方 | 服务端只保存 `provider` 与 `subject` 映射 | 直接按邮箱合并会带来账号归属与冒用风险 |

## 核心组件逐一拆解

### 组件契约与运行时子系统

#### 元数据契约 `meta/*.json`

每条元数据描述一个组件的对外契约：标题、中文名、说明、提示、提示词、属性表、事件表、示例 HTML，以及可选的来源系列、分组和图标。`build.cjs` 按文件名排序读取 `meta`，把记录展开成 Studio 使用的 `data` 项；`core.js` 再把同一份记录翻译成文档与 React 适配器。

```mermaid
classDiagram
  accTitle: 元数据记录如何约束生成产物
  class MetaRecord {
    +string slug
    +string title
    +string prompt
    +string example
    +PropSpec props
    +EventSpec events
  }
  class PropSpec {
    +string name
    +string type
    +string default
    +string help
  }
  class EventSpec {
    +string name
    +string description
  }
  class StudioItem {
    +string src
    +string group
    +string icon
  }
  class MotionAdapter {
    +MotionAdapterProps props
    +createElement()
  }
  MetaRecord "1" *-- "0..*" PropSpec
  MetaRecord "1" *-- "0..*" EventSpec
  StudioItem ..> MetaRecord : 展开字段
  MotionAdapter ..> MetaRecord : 读取属性与事件
```

图上这些类并非源码里的面向对象类型，而是对 JSON 记录、数组元组与生成函数的映射。`props` 每项是 `[name, type, default, help]`，`events` 每项是 `[name, description]`；`StudioItem` 是记录追加 `src`、`group`、`icon` 后的对象。

`example` 与 `prompt` 是两条容易忽略的约束：示例必须含 `<motion-slug>`，提示词也必须提到同一标签。构建脚本会检查这两点，并把属性与事件接口补进提示词。没有显式分组的 19 个基础组件由 `build.cjs` 的 `sections` 表决定分组，其余 83 个自带 `group` 与 `origin`。

```json
{
  "title": "Task Card",
  "zh": "折叠任务卡片",
  "hint": "勾选剩余任务，或点击分组标题展开清单。",
  "props": [
    ["heading", "string", "Today", "今日分组标题"],
    ["tasks", "JSON", "内置三项", "任务名称的 JSON 字符串数组，最多 20 个"],
    ["checked", "number", "1", "初始完成的前几项"]
  ],
  "events": [
    ["task-change", "勾选变化，detail 为 { index, label, checked, completed, total }，index 从 0 开始"],
    ["group-change", "切换分组，detail.group 取 today、upcoming、completed 或 null"]
  ],
  "example": "<motion-task-card heading=\"Today\" checked=\"1\"></motion-task-card>"
}
```

上面的 JSON 是 `meta/task-card.json` 节选。`props` 第三列是默认值，第四列进入 API 面板与提示词；`events` 描述写进 README 与提示词。示例只写两个属性，`tasks` 用内置默认值。构建脚本还会把可配置属性与事件要求追加到提示词末尾。

```javascript
// 以下节选注释为讲解补充，源码位于 build.cjs 的组件遍历循环
const src = js(slug).trim();
// 标签必须同时出现在源码与示例中，否则发布包会带着错误示例
if (!src.includes('motion-' + slug) || !d.example.includes('motion-' + slug)) throw Error(slug);
// 只做语法编译校验，不执行组件；运行时行为由浏览器测试覆盖
new Function(src);
for (const m of src.matchAll(/media\/[\w.-]+\.(?:webp|png|mp3|jpg|wav)/g)) {
  const ext = path.extname(m[0]).slice(1);
  // 离线页面与下载包都把素材转成 data URL，避免复制后丢图
  assets[m[0]] = 'data:' + (ext === 'mp3' ? 'audio/mpeg' : 'image/' + ext) + ';base64,' +
    fs.readFileSync(m[0]).toString('base64');
}
if (!d.prompt.includes('motion-' + slug)) d.prompt = '编写可独立引入的 <motion-' + slug + '> 组件。\n\n' + d.prompt;
```

这段代码说明构建期的契约检查是“弱校验”：只确认标签出现、源码能通过语法编译、提示词提到组件名，并不检查 `props` 与 `events` 是否真的在组件里实现。它挡住的是示例与源码脱节、语法错误和提示词缺名，挡不住“元数据多写了一个属性而组件没有读取”的契约漂移。

##### 设计与实践

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 元数据是发布契约；`slug`、`example`、`prompt` 与源码标签必须一致。 |
| 防住的故障 | 示例缺组件标签、源码语法错误、提示词未指名组件会在构建期直接失败。 |
| 可迁移实践 | 适用多产物代码分发；代价是维护一份 JSON 契约；更简单的替代是手写模板；最小契约保留 `slug`、`example`、`prompt` 与标签校验；边界测试是删掉示例中的 `<motion-task-card>` 后运行构建，预期抛错且不写出产物。 |

#### Web Component 运行时 `src/*.js`

每个组件文件在注册前检查 `customElements.get(tag)`，再通过 `customElements.define` 注册 `motion-<slug>`。组件用 `observedAttributes` 声明属性，变化时重建 Shadow DOM；交互状态保存在实例内，通过 `CustomEvent` 向外报告。

```mermaid
stateDiagram-v2
  accTitle: 自定义元素实例的生命周期
  [*] --> 已注册: 注入脚本
  已注册 --> 已挂载: 插入文档
  已挂载 --> 已挂载: 属性变更重挂
  已挂载 --> 已卸载: 移出文档
  已卸载 --> 已挂载: 再次插入
  已挂载 --> [*]: 页面销毁
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已注册 | 脚本执行并调用 `define` | 同名标签只注册一次，重复注入被 `customElements.get` 跳过 | 插入元素、设置属性 |
| 已挂载 | `connectedCallback` 或构造后插入文档 | 建立 Shadow DOM、绑定事件、启动动画或定时器 | 交互、改属性、监听事件 |
| 已挂载重挂 | 被观察属性变化 | 多数组件清空 Shadow DOM 后重新 `mount`，旧定时器先 `dispose` | 更新属性、触发事件 |
| 已卸载 | `disconnectedCallback` 或元素被移除 | 有定时器、观察器或动画帧的组件释放资源 | 重新插入、重新挂载 |
| 页面销毁 | 文档卸载 | 实例与监听器随页面回收 | 无 |

并不是所有组件都实现完整生命周期。`task-card`、`ai-button` 等使用 `connectedCallback`、`disconnectedCallback` 与 `attributeChangedCallback`。

`action-cluster`、`file-pocket` 等直接在构造函数里建 DOM，只保留 `attributeChangedCallback`。无论哪种写法，实例都不把业务状态写到全局对象，宿主只需监听事件。

```mermaid
sequenceDiagram
  accTitle: task-card 交互后如何更新并通知宿主
  participant N0 as "交互事件"
  participant N1 as "done 数组"
  participant N2 as "DOM 重排"
  participant N3 as "task-change"
  participant N4 as "宿主"
  N0 ->> N1 : 更新 done 数组
  N1 ->> N2 : 按完成状态重排
  N2 ->> N3 : 派发事件
  N3 ->> N4 : detail 提供字段
```

`task-card` 的 `mount()` 展示了两条关键路径：解析 JSON 属性时容错，交互后先更新内部 `done` 数组，再按完成状态重排 DOM，最后派发 `task-change`。`detail` 带 `index`、`label`、`checked`、`completed`、`total`，宿主不必读取 Shadow DOM。

```javascript
// 以下节选注释为讲解补充，源码位于 src/task-card.js 的 mount 方法
let tasks = ['Choose photos', 'Review the edit', 'Prepare the album'];
try {
  const names = JSON.parse(attr('tasks', '[]'));
  // 非法 JSON、空数组或非字符串项都回退到内置任务，避免示例直接崩溃
  if (Array.isArray(names) && names.length && names.every(v => typeof v === 'string' && v.trim()))
    tasks = names.slice(0, 20);
} catch { /* 保留示例任务 */ }
const done = tasks.map((_, i) => i < Math.trunc(Number(attr('checked', '1'))));
const emit = (type, detail) => host.dispatchEvent(
  new CustomEvent(type, { bubbles: true, composed: true, detail })
);
row.onclick = () => {
  done[index] = !done[index];
  row.setAttribute('aria-pressed', String(done[index]));
  const completed = updateSummary();
  // 先重排再派发，宿主在事件回调里读到的是已经提交的新状态
  emit('task-change', { index, label, checked: done[index], completed, total });
};
```

事件使用 `bubbles: true` 与 `composed: true`，可以穿过开放 Shadow DOM 冒泡到宿主。宿主在 `motion-task-card` 上监听即可，不需要了解内部类名；Studio 也利用开放 Shadow Root 查询内部表面，把鼠标移动转发给懒加载预览。

`ai-button` 展示了另一类边界：定时器在 `mount()` 里创建，在 `dispose()` 里清理；`attributeChangedCallback` 只在元素已连接且 `ready` 时重挂载。按钮处于 `busy` 或 `done` 时直接忽略点击，避免连续触发覆盖上一次计时。

```javascript
// 以下节选注释为讲解补充，源码位于 src/ai-button.js 的 mount 方法
const duration = Math.max(200, Math.min(30000, Number(attr('duration', 1400)) || 1400));
let timer;
function show(state, text) {
  // done 状态复用时替换 label 节点，保证入场动画可以重新播放
  if (button.className === 'done' && !state) $('.label').replaceWith($('.label').cloneNode(false));
  button.className = state;
  button.setAttribute('aria-busy', String(state === 'busy'));
  button.setAttribute('aria-disabled', String(!!state));
  button.setAttribute('aria-label', text);
  $('.label').textContent = text;
}
button.onclick = () => {
  if (button.className) return; // 忙碌或完成态锁住重复触发
  button.style.width = button.offsetWidth + 'px';
  show('busy', 'Working…');
  timer = setTimeout(() => {
    show('done', done);
    timer = setTimeout(() => { show('', label); button.style.width = ''; }, 1050);
    emit('ai-complete', { duration }); // 仅代表本地动画结束，不代表模型已返回
  }, duration);
  emit('ai-request', { label });
};
host.dispose = () => clearTimeout(timer); // 卸载或重挂载前释放计时器
```

`ai-button` 的 `ai-complete` 明确不代表模型返回，真正接入 AI 时宿主仍需自己管理请求与取消。这种“组件只负责交互与视觉状态，业务状态交给宿主”的边界，是整套组件可以独立复制的前提。

##### 设计与实践

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 组件自带 Shadow DOM 与生命周期；事件必须冒泡且穿过 Shadow DOM；属性解析失败要有默认值。 |
| 防住的故障 | 重复注册、非法 JSON 导致空白、定时器泄漏、连续点击覆盖上一次状态。 |
| 可迁移实践 | 适用可复制 Web Components；代价是每个组件重复模板与生命周期代码；更简单的替代是共用基类或框架；最小契约保留 `observedAttributes`、`connectedCallback`、`disconnectedCallback`、事件 `composed`；边界测试是把 `tasks` 设为 `not-json`，预期组件仍渲染内置三项并派发事件。 |

#### 设计与实践（组件契约与运行时子系统）

组件契约与运行时共同保证“可发现、可配置、可监听、可单独复制”。元数据负责对外声明，源码负责真实行为；构建期把两者拼进 Gallery 与下载包，运行期由浏览器原生自定义元素机制接管生命周期。

| 维度 | 内容 |
| --- | --- |
| 分工与共同保证 | 元数据提供 props、events、example 与 prompt；源码实现标签、属性和事件；构建脚本保证示例与源码标签一致。 |
| 设计理念 | 用平台能力替代运行时框架；用声明式契约驱动文档、适配器与提示词；把业务状态留在宿主。 |
| 取舍与缺口 | 契约是弱校验，`props` 与 `events` 没有与真实行为对账；浏览器交互测试不在默认 CI 中；部分组件绕过 `connectedCallback` 直接在构造器建 DOM。 |
| 可迁移实践 | 适用组件库或设计系统；代价是需要维护契约与契约测试；更简单的替代是手写文档；最小契约保留 `slug`、`props`、`events`、`example`；边界测试是新增一个组件未实现的 `meta` 属性后运行构建，预期当前仍会通过，从而暴露需要补运行时契约测试。 |

::principle[元数据负责对外承诺，源码负责兑现承诺，构建脚本负责在发布前让两者至少不互相矛盾]

### 构建与交付子系统

#### 构建编排 `build.cjs`

```mermaid
flowchart TD
  accTitle: build.cjs 如何生成组件目录
  N0["build.cjs"]
  N1["vendor/asset-parts"]
  N2["media/prism.webp"]
  N3["meta 与 src"]
  N4["组件目录"]
  N5["data URL 映射"]
  N0 -->|"读取分片"| N1
  N0 -->|"拼成 media/prism.webp"| N2
  N0 -->|"读取 meta 与 src"| N3
  N3 -->|"按 sections 分组组装"| N4
  N0 -->|"检查标签与语法"| N4
  N3 -->|"收集素材引用"| N5
```

`build.cjs` 是唯一构建入口。它先把 `vendor/asset-parts` 中的分片拼成 `media/prism.webp`，再读取 `meta` 与 `src`，按 `sections` 与元数据分组组装组件目录。每个组件都要通过标签与语法检查，素材引用会被收集成 data URL 映射。

```mermaid
flowchart TD
  accTitle: 构建脚本从输入到产物的顺序
  A([node build.cjs]):::entry --> B[读取元数据与源码]:::core
  B --> C{标签与语法校验}:::warn
  C -->|失败| D[抛错并中止]:::danger
  C -->|通过| E[内嵌素材与缩略图]:::core
  E --> F[生成页面与注册表]:::core
  F --> G[打包组件 ZIP]:::core
  G --> H([写入 docs 与 dist]):::ok
```

校验失败会在写产物前抛错，避免半成品进入 `docs`。校验通过后，`build.cjs` 把 `data`、`assets`、`icons`、`thumbs`、许可证与字体嵌入模板；`page(true)` 生成离线版，`page(false)` 生成引用 `./media` 与 `./thumbs` 的在线版。`--site-only` 写出页面、注册表与设计总览后提前退出，不生成 ZIP。

```javascript
// 以下节选注释为讲解补充，源码位于 build.cjs 的组件遍历循环
const js = slug => read('src/' + slug + '.js');
for (const [group, items] of Object.entries(sections)) {
  for (const [slug, symbol] of Object.entries(items)) {
    let d = JSON.parse(read('meta/' + slug + '.json'));
    icon(symbol);
    const src = js(slug).trim();
    // 示例和源码必须指向同一个自定义元素标签
    if (!src.includes('motion-' + slug) || !d.example.includes('motion-' + slug)) throw Error(slug);
    new Function(src);
    for (const m of src.matchAll(/media\/[\w.-]+\.(?:webp|png|mp3|jpg|wav)/g)) {
      const ext = path.extname(m[0]).slice(1);
      // 构建时就把素材变成 data URL，离线页面与复制出的 JS 都不再依赖相对路径
      assets[m[0]] = 'data:' + (ext === 'mp3' ? 'audio/mpeg' : 'image/' + ext) + ';base64,' +
        fs.readFileSync(m[0]).toString('base64');
    }
    // action-cluster 依赖其他基础控件，单独打包时把依赖源码一起拼进去
    const support = slug === 'action-cluster' ? sets.map(s => js(s).trim()).join('\n') + '\n' : '';
    d.prompt = d.prompt.trim().replaceAll('；', '，').replace('。 用', '。用');
    if (!d.prompt.includes('motion-' + slug)) d.prompt = '编写可独立引入的 <motion-' + slug + '> 组件。\n\n' + d.prompt;
    data.push({ ...d, slug, group: group === '基础控件' ? '按钮与控件' : group, icon: symbol, src: src + '\n' + support });
  }
}
```

```mermaid
flowchart TD
  accTitle: 新增基础组件如何进入 Gallery
  N0["sections"]
  N1["19 个基础组件"]
  N2["meta"]
  N3["带 origin 的组件"]
  N4["src"]
  N5["新增基础组件"]
  N6["Gallery"]
  N0 -->|"预置分组与图标"| N1
  N2 -->|"筛选 origin"| N3
  N3 -->|"加入对应分组"| N0
  N1 -->|"进入 Gallery"| N6
  N3 -->|"进入 Gallery"| N6
  N4 -->|"提供组件实现"| N6
  N5 -->|"补充元数据"| N2
  N5 -->|"新增组件源码"| N4
  N5 -->|"维护 group 与图标"| N0
  N5 -->|"三处齐备才进入"| N6
```

`sections` 先放 19 个基础组件的分组与图标，再遍历 `meta` 把带 `origin` 的组件加入对应分组。基础组件的 `group` 不在各自 JSON 里，而由构建脚本维护；新增基础组件必须同时改 `meta`、`src` 与 `sections`，否则不会进入 Gallery。

`page(offline)` 把同一份模板渲染成两种资产策略。离线版把字体、CSS、JSZip、组件数据、素材和缩略图全部内联；在线版只内联数据与代码，把素材与缩略图换成相对路径，便于 `server.cjs` 或静态托管按文件缓存。

```javascript
// 以下节选注释为讲解补充，源码位于 build.cjs 的 page 函数
function page(offline) {
  const urls = Object.fromEntries(Object.keys(assets).map(k => [k, './' + k]));
  const previews = Object.fromEntries(Object.keys(thumbs).map(k => [k, './thumbs/' + k + '.webp']));
  // 同一套模板只切换 assets 与 thumbs 的取值，避免离线与在线页面分叉
  const declarations = { data, assets: offline ? assets : urls, icons, offline, thumbs: offline ? thumbs : previews, projectLicense: license, notices: credits };
  const block = {
    TYPE: fs.readFileSync('InterTight.ttf').toString('base64'),
    OFL: read('INTER-OFL.txt'), CSS: read('site.css'), JSZIP: read('vendor/jszip.min.js'),
    DATA: 'const ' + Object.entries(declarations).map(([name, value]) => name + '=' + JSON.stringify(value)).join(', ') + ';',
    ELEMENTS: '', CORE: read('core.js'), APP: read('site.js'), CREDIT: credits.replaceAll('--', '—')
  };
  // 防止嵌入的脚本内容提前闭合 script 标签
  return gallery.replace(/%%(\w+)%%/g, (_, key) => block[key].replace(/<\/script/ig, '<\\/script'));
}
```

在提交 1c6d5f3 上，`node build.cjs --site-only` 输出 102 个组件与 102 张预览：离线 `docs/index.html` 约 8.9 MB，在线 `dist/public/index.html` 约 2.3 MB。离线体积主要来自内联源码、缩略图与素材；能接受多文件请求时在线版更小。

##### 设计与实践

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 单入口构建、先校验后写入、离线与在线页面共用模板；`data` 与 `assets` 必须覆盖每个组件。 |
| 防住的故障 | 缺标签示例、语法错误、素材路径丢失、脚本内容提前闭合模板。 |
| 可迁移实践 | 适用需要同时产出静态页与下载包的组件库；代价是全量构建与较大的单文件；更简单的替代是只产出在线页面；最小契约保留 `meta`、`src`、`media`、`index.tpl` 的占位符；边界测试是删除一个缩略图后构建，预期构建仍通过但 Gallery 该卡片无预览，提醒补资源校验。 |

#### 代码生成器 `core.js`

`core.js` 是构建期与浏览器共用的生成器。构建时 `build.cjs` 通过 `new Function` 取出 `contents`、`widget`、`docs`；浏览器里同一个文件被嵌入页面，提供 `sourceFor`、`filesFor`、`contents` 等函数，用于注册、复制与下载。

```mermaid
classDiagram
  accTitle: 元数据如何生成 React 适配器
  class MetaRecord
  class MotionAdapterProps {
    +string className
    +string style
    +string id
    +ReactNode children
    +props
    +onEvent
  }
  class MotionAdapter {
    +useRef()
    +useEffect()
    +createElement()
  }
  class ComponentElement {
    +observedAttributes()
    +mount()
    +dispose()
  }
  MetaRecord ..> MotionAdapterProps : 属性映射
  MetaRecord ..> MotionAdapter : 事件映射
  MotionAdapter ..> ComponentElement : 导入脚本并渲染标签
```

适配器把 `props` 映射成 TypeScript 属性类型，把 `events` 映射成 `onXxx` 回调。组件属性只接受字符串，所以数字与布尔被生成为 `number | string`、`boolean | string`；JSON 属性同样以字符串传入，调用方需要 `JSON.stringify`。事件监听在 `useEffect` 中添加并在清理函数中移除。

```tsx
// 由 core.js 的 jsx 函数生成，注释为讲解补充；实际文件名为 MotionTaskCard.tsx
"use client";

import { createElement, useRef, useEffect, type ReactNode, type CSSProperties } from "react";
import "./task-card.js";

export interface MotionTaskCardProps {
  className?: string;
  style?: CSSProperties;
  id?: string;
  children?: ReactNode;
  "heading"?: string;
  "tasks"?: string;
  "checked"?: number | string;
  onTaskChange?: (event: CustomEvent) => void;
  onGroupChange?: (event: CustomEvent) => void;
}

export default function MotionTaskCard(props: MotionTaskCardProps) {
  const ref = useRef<HTMLElement | null>(null);
  const { onTaskChange, onGroupChange, children, className, id, style, ...attributes } = props;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (onTaskChange) el.addEventListener("task-change", onTaskChange as EventListener);
    if (onGroupChange) el.addEventListener("group-change", onGroupChange as EventListener);
    return () => {
      if (onTaskChange) el.removeEventListener("task-change", onTaskChange as EventListener);
      if (onGroupChange) el.removeEventListener("group-change", onGroupChange as EventListener);
    };
  }, [onTaskChange, onGroupChange]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    for (const key of ["heading", "tasks", "checked"] as const) {
      const val = attributes[key];
      if (val == null) el.removeAttribute(key);
      else if (el.getAttribute(key) !== String(val)) el.setAttribute(key, String(val));
    }
  }, [attributes]);
  return createElement("motion-task-card", { id, style, ref, class: className }, children);
}
```

```mermaid
flowchart TD
  accTitle: checked 如何同步并避免无效写入
  N0["React 渲染"]
  N1["新 attributes"]
  N2["effect 比对"]
  N3["值未变"]
  N4["不重挂载"]
  N5["String(val)"]
  N6["DOM"]
  N7["组件内部"]
  N0 -->|"新建对象"| N1
  N1 -->|"每次渲染比对"| N2
  N2 -->|"先比较"| N3
  N3 -->|"跳过写入"| N4
  N2 -->|"值变化"| N5
  N5 -->|"写入字符串"| N6
  N6 -->|"Number(...) 解析"| N7
```

类型只保证编译期：`checked` 在 React 侧可以是数字，但写入 DOM 时会被 `String(val)` 转成字符串，组件内部再 `Number(...)` 解析。属性同步 effect 的依赖是每次渲染新建的 `attributes` 对象，因此每次渲染都会比对，但先比较再写入，值没变时不会触发重挂载。

`filesFor` 与 `contents` 把生成能力组合成发布包。`filesFor` 产出一个组件的五类文件，`contents` 再补上 `registry.json` 与 `AI-Prompts.md`，并把组件文件放进 `components/<slug>/`；浏览器下载全部组件时调用同一套函数，保证结构一致。

```javascript
// 以下节选注释为讲解补充，源码位于 core.js 的 filesFor 与 contents
function filesFor(d, assets, base = '') {
  return {
    ['' + d.slug + '.js']: sourceFor(d, assets), // 内嵌素材后的独立脚本
    [widget(d) + '.tsx']: jsx(d),                // 由 props 与 events 生成的适配器
    'demo.html': demoPage(d, base),              // 可直接双击的示例页
    'prompt.txt': d.prompt,                      // 给代码生成工具的提示词
    'README.md': docs(d)                         // 属性、事件与用法文档
  };
}
function contents(data, assets) {
  const files = { 'registry.json': catalog(data), 'AI-Prompts.md': promptBook(data) };
  for (const d of data) {
    for (const [key, value] of Object.entries(filesFor(d, assets, '../../'))) {
      files['components/' + d.slug + '/' + key] = value;
    }
  }
  return files;
}
```

##### 设计与实践

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 同一份生成函数同时服务构建与浏览器；生成文件集合由 `filesFor` 统一决定。 |
| 防住的故障 | 适配器漏移除事件监听、属性重复写入触发重挂载、下载包与构建包结构不一致。 |
| 可迁移实践 | 适用组件分发与代码生成；代价是模板字符串可读性较差；更简单的替代是手写模板文件；最小契约保留 `sourceFor`、`jsx`、`filesFor` 与 `registry.json` 字段；边界测试是把 `checked` 传为 `null`，预期适配器调用 `removeAttribute` 而不是写入字符串 `"null"`。 |

#### 设计与实践（构建与交付子系统）

构建与交付子系统把“组件作者写什么”与“消费者拿到什么”分开：作者只维护源码与元数据，构建脚本负责校验、内嵌、分叉页面与打包，`core.js` 负责把同一份数据翻译成 JS、TSX、文档与提示词。

| 维度 | 内容 |
| --- | --- |
| 分工与共同保证 | `build.cjs` 管流程与文件系统，`core.js` 管纯生成，`boards` 与 `thumbnails` 管展示层；共同保证每个组件都有源码、示例、提示词与下载文件。 |
| 设计理念 | 构建期尽量多做确定性工作，运行期只做选择与展示；离线与在线共用模板，减少分叉。 |
| 取舍与缺口 | 全量构建、单文件较大；没有增量构建；`core.js` 通过字符串拼接生成代码，类型与模板的改动需要靠测试兜底。 |
| 可迁移实践 | 适用需要把组件分发给外部项目的团队；代价是维护生成器；更简单的替代是发布 npm 包；最小契约保留 `meta` 记录到产物文件的映射表；边界测试是运行 `node build.cjs --site-only` 后断言 `dist/registry.json` 存在而 ZIP 不存在，验证站点模式不会误打包。 |

::success[同一份 `core.js` 在构建期生成发布包、在浏览器里生成下载包，产物结构一致，减少了两套代码漂移]

### 浏览器 Studio 运行时子系统

#### 预览挂载与按需注册

Studio 是一个单文件单页应用：`index.tpl` 提供骨架，`site.js` 负责路由、预览、文档、调参与下载。页面启动时从嵌入的 `data` 读取 102 条组件记录，但不一次性注册全部组件；只有路由命中的组件或 Gallery 中进入视口的卡片才会注入脚本。

```mermaid
flowchart TD
  accTitle: Studio 如何按地址挂载一个组件
  A([打开 Studio 页面]):::entry --> B{地址命中组件}:::core
  B -->|否| C[进入组件网格]:::ok
  B -->|是| D{脚本已注册}:::core
  D -->|是| F[克隆示例到舞台]:::core
  D -->|否| E[注入脚本注册]:::core
  E --> F
  F --> G([预览与事件可用]):::ok
```

`route()` 解析 `location.hash` 或 `?embed=`，找不到对应组件时回到 Gallery；找到后调用 `mount()`。`register()` 先查 `customElements.get('motion-'+slug)`，未注册才把 `sourceFor(d, assets)` 写入 `<script>` 并插入 `document.head`，插入后立即移除脚本节点。

`mount()` 清空舞台、调用 `sizing()` 设置缩放类，再注册并把 `current.example` 通过 `<template>` 克隆进舞台。

```javascript
// 以下节选注释为讲解补充，源码位于 site.js 的 register 与 mount
function register(d) {
  // 自定义元素注册不可逆，重复注入会被浏览器忽略；先查再注入避免重复编译
  if (!d.src || customElements.get('motion-' + d.slug)) return;
  const s = document.createElement('script');
  s.textContent = sourceFor(d, assets); // 把 media 路径替换为 data URL 或相对地址
  document.head.append(s);
  s.remove(); // 脚本执行完即可移除，元素定义留在注册表中
}
function mount() {
  host.replaceChildren();
  sizing(host, current); // 设置 data-widget 与缩放类，供 CSS 与 frame 使用
  register(current);
  const temp = document.createElement('template');
  temp.innerHTML = current.example; // example 来自构建期元数据，属于受信任目录
  host.append(temp.content.cloneNode(true));
  stage.dataset.widget = current.slug;
}
```

Gallery 的懒加载是同一机制的另一种用法：`IntersectionObserver` 判断卡片进入视口，鼠标移入时创建 `.mini` 容器并调用 `frame()`，把组件缩放到封面尺寸。

`frame()` 渲染 `d.example`，用 `ResizeObserver` 计算缩放；它阻止组件合成事件触发链接跳转，并把指针移动转发给 Shadow DOM 内的交互表面。

这种按需注册让首屏不必编译 102 个脚本，代价是首次打开某个组件或首次悬停卡片时有轻微延迟。`embed` 模式跳过侧栏与文档，只保留预览，适合被其他页面用 iframe 嵌入；`prefers-reduced-motion` 下跳过入场动画与部分预览动画。

##### 设计与实践

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 注册幂等、按需注入、示例来自受信任元数据；预览容器必须隔离组件事件对链接的影响。 |
| 防住的故障 | 重复注册、首屏编译全部脚本、组件内点击误触发卡片跳转、缩放容器与组件尺寸不同步。 |
| 可迁移实践 | 适用单页展示大量自定义元素的场景；代价是首次注册延迟与缩放适配逻辑；更简单的替代是一次性加载全部脚本；最小契约保留 `register` 幂等检查与 `example` 克隆；边界测试是连续两次进入同一组件路由，预期 `customElements.get` 已有定义且不重复注入脚本。 |

#### 参数编辑与代码下载

参数面板由元数据的 `props` 动态生成：字段类型决定输入控件，`bounds` 与 `choices` 表限制数字范围与枚举值，`JSON` 类型使用多行文本并做结构校验。提交后，Studio 用当前示例属性与表单值重建 `current.example`，把实例配置追加到提示词，再重新挂载预览。

```mermaid
flowchart TD
  accTitle: 参数面板如何重建示例
  A([点击调整参数]):::entry --> B[解析示例属性]:::core
  B --> C[生成字段与校验]:::core
  C --> D{提交值合法}:::warn
  D -->|否| E[字段报错]:::danger
  D -->|是| F[重建示例并重挂载]:::ok
```

`edit()` 先解析当前示例 HTML 的属性，再为每个 `prop` 创建输入框、下拉框或文本域；`fields-form` 提交时只处理与初始值不同的字段，空值会删除属性。

JSON 字段会校验数组非空，并针对 `images`、`tasks`、`messages` 做额外限制；`page-rail` 与 `photo-deck` 还有跨字段夹取，避免 `current` 超过 `pages` 或 `index` 超过图片数量。

```javascript
// 以下节选注释为讲解补充，源码位于 site.js 的 fields-form 提交处理
const tag = 'motion-' + current.slug;
// 重新拼接示例时对属性值做 HTML 转义，防止表单内容破坏标签结构
current.example = '<' + tag + Object.entries(attrs).map(([key, v]) => ' ' + key + '="' + esc(v) + '"').join('') + '></' + tag + '>';
const start = defaults.get(current.slug);
// 只有偏离默认示例时才追加实例配置，避免提示词无谓膨胀
current.prompt = start.prompt + (current.example === start.example ? '' : '\n\n请按这个实例的配置输出可运行示例。\n' + current.example);
sync(); // 关闭面板、重新 mount 并刷新文档面板
message('已更新预览和用法');
```

```mermaid
flowchart TD
  accTitle: 下载链路如何生成两类包
  N0["embedFiles()"]
  N1["fetch 转 data URL"]
  N2["filesFor()"]
  N3["contents()"]
  N4["JSZip"]
  N5["单组件包"]
  N6["全部包"]
  N7["许可证与字体"]
  N0 -->|"在线模式取回素材"| N1
  N1 -->|"按范围生成文件表"| N2
  N1 -->|"按范围生成文件表"| N3
  N2 -->|"交给 JSZip"| N4
  N3 -->|"交给 JSZip"| N4
  N4 -->|"写入素材与 editable.js"| N5
  N4 -->|"写入全部素材"| N6
  N5 -->|"附带许可证与字体"| N7
  N6 -->|"附带许可证与字体"| N7
```

下载走另一条链路：先调用 `embedFiles()` 收集素材，在线模式下通过 `fetch` 取回并转成 data URL；再按范围调用 `filesFor()` 或 `contents()` 生成文件表，用 `JSZip` 打包。单组件包额外写入素材与 `editable.js`，全部包写入全部素材，二者都附带许可证与字体。

```mermaid
flowchart TD
  accTitle: 下载时如何生成组件包
  A([点击下载]):::entry --> B[收集素材引用]:::core
  B --> C[嵌入 data URL]:::core
  C --> D{下载范围}:::core
  D -->|单组件| E[filesFor 生成文件]:::core
  D -->|全部| F[contents 生成清单]:::core
  E --> G[打包并触发下载]:::store
  F --> G
  G --> H([释放对象 URL]):::ok
```

下载时先把素材内嵌，再按单组件或全部调用 `filesFor()` 与 `contents()`，最后用 `JSZip` 以 `STORE` 方式打包并触发浏览器下载。失败时按钮恢复可用并提示重试，不会留下半个 ZIP。

```javascript
// 以下节选注释为讲解补充，源码位于 site.js 的 download 函数
async function download(complete) {
  const d = current, button = complete ? $('#download-all') : $('#download');
  try {
    button.disabled = true;
    const rows = complete ? data : [d];
    await embedFiles(rows); // 在线模式下把 media 文件转成 data URL，失败会抛出到 catch
    const files = complete ? contents(rows, assets) : filesFor(d, assets);
    const zip = new JSZip();
    for (const [name, value] of Object.entries(files)) zip.file(name, value);
    if (!complete && d.src.includes('media/')) zip.file('editable.js', sourceFor(d, {})); // 保留可改路径的版本
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = (complete ? 'Motion-Kit-Components' : d.slug) + '.zip';
    body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000); // 给浏览器留出下载启动时间后释放
  } catch (err) { message('打包失败，请重新下载'); console.error(err); }
  finally { button.disabled = false; }
}
```

```mermaid
flowchart TD
  accTitle: 复制源码如何回退
  N0["copy"]
  N1["embedFiles()"]
  N2["sourceFor(d, assets)"]
  N3["剪贴板"]
  N4["素材暂时不可用"]
  N5["execCommand"]
  N6["可选中的文本框"]
  N0 -->|"await embedFiles"| N1
  N1 -->|"传入 assets"| N2
  N2 -->|"写入剪贴板"| N3
  N3 -->|"失败时提示"| N4
  N3 -->|"API 不可用"| N5
  N5 -->|"再次失败时弹出"| N6
```

复制源码与下载使用同一套素材内嵌逻辑：在线模式下 `#copy` 先 `await embedFiles([d])`，再把 `sourceFor(d, assets)` 写入剪贴板；失败时提示“素材暂时不可用”。剪贴板 API 不可用时退回 `execCommand('copy')`，再失败则弹出可选中的文本框。

##### 设计与实践

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 表单只重建示例，不修改元数据；下载前必须完成素材内嵌；ZIP 生成后延迟释放对象 URL。 |
| 防住的故障 | JSON 非法或超长、示例属性未转义、复制或下载的源码仍带相对素材路径、对象 URL 过早释放。 |
| 可迁移实践 | 适用组件预览与代码分发；代价是每个组件的表单规则与校验散落在 `bounds`、`choices` 与特例分支；更简单的替代是只提供静态示例；最小契约保留 `props` 到表单、`example` 重建、`filesFor` 打包；边界测试是提交 `tasks` 为 `[]`，预期字段报错且预览不重挂载。 |

#### 标记同步与账户状态

```mermaid
sequenceDiagram
  accTitle: 喜欢与收藏如何同步
  participant N0 as "localStorage"
  participant N1 as "服务端"
  participant N2 as "changeLike()"
  participant N3 as "toggleSaved()"
  participant N4 as "本地 Set"
  participant N5 as "界面"
  participant N6 as "syncMark()"
  participant N7 as "串行队列"
  N2 ->> N4 : 修改本地 Set
  N3 ->> N4 : 修改本地 Set
  N4 ->> N5 : 更新界面
  N4 ->> N0 : 未登录写入 localStorage
  N5 ->> N6 : 调用 syncMark()
  N6 ->> N7 : 排入串行队列
  N7 ->> N1 : 提交标记请求
  N1 ->> N6 : 用 markRevision 校验
```

喜欢与收藏在未登录时写入 `localStorage`，登录后改为提交到服务端。`changeLike()` 与 `toggleSaved()` 都先修改本地 `Set` 并更新界面，再调用 `syncMark()`；后者把请求排进串行队列，并用 `markRevision` 判断响应是否仍是最新操作的结果。

```mermaid
sequenceDiagram
  accTitle: 标记同步与过期响应的处理
  participant U as 访客
  participant UI as Studio
  participant Q as 串行队列
  participant S as 服务端
  participant DB as SQLite
  U->>UI: 点击收藏
  UI->>UI: 先改本地标记
  UI->>Q: syncMark 新版本
  Q->>S: POST /api/library
  S->>DB: 幂等写入
  DB-->>S: 当前列表
  S-->>Q: likes 与 saved
  alt 仍是最新版本
    Q->>UI: 采用服务端快照
  else 已有更新操作
    Q->>UI: 丢弃旧响应
  end
```

`markQueue` 保证请求按触发顺序发出，`markRevision` 保证只有最后一次操作的响应可以覆盖本地状态。

`refresh()` 在拉取 `/api/me` 前记录 `version = markRevision`，并在 `request !== refreshRevision` 时放弃过期刷新；只有 `version === markRevision` 时才用服务端快照覆盖本地标记。

```javascript
// 以下节选注释为讲解补充，源码位于 site.js 的 syncMark 与 refresh
function syncMark(kind, slug, active) {
  if (offline || !member.authenticated) return Promise.resolve();
  const rev = ++markRevision; // 每次本地操作都推进版本
  markQueue = markQueue.then(async () => {
    try {
      const result = await api('library', { kind, slug, active });
      if (rev === markRevision) acceptMarks(result); // 旧响应直接丢弃
    } catch (err) {
      if (err.status === 401) { message('登录已过期，请重新登录。'); await refresh(false).catch(() => {}); return; }
      if (rev !== markRevision) return;
      const saved = await api('library').catch(() => null);
      if (rev !== markRevision) return;
      if (saved) acceptMarks(saved);
      else {
        const set = kind === 'likes' ? likes : favorites;
        if (active) set.delete(slug); else set.add(slug); // 无法重拉时回滚本次切换
        paintMarks();
      }
      message('标记未能同步，请稍后重试。');
    }
  }).catch(() => message('标记未能同步，请稍后重试。'));
  return markQueue;
}
async function refresh(waitForMarks = true) {
  if (offline) return;
  const request = ++refreshRevision;
  if (waitForMarks) await markQueue;
  const version = markRevision, state = await api('me');
  if (request !== refreshRevision) return;
  member = state;
  if (version === markRevision) {
    if (state.authenticated) acceptMarks(state);
    else if (wasLoggedIn) acceptMarks({ likes: store('likes') || [], saved: store('saved') || [] });
  }
}
```

这条链路有三个边界。`syncMark` 只在已登录时入队，未登录时由调用方写 `localStorage`；网络失败且重拉失败时只回滚本次切换，不重放历史；401 会让 `refresh(false)` 把成员状态切回未登录，并按 `localStorage` 恢复本地标记。

若用户登录期间从未在本地缓存标记，401 后界面可能显示本地旧值或空列表，重新登录后才会从服务端恢复。

##### 设计与实践

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 本地乐观更新、请求串行化、版本闸门；服务端快照不能覆盖更新的本地操作。 |
| 防住的故障 | 乱序响应覆盖新标记、刷新与点击竞态、同步失败后本地状态与服务端长期不一致。 |
| 可迁移实践 | 适用带乐观更新的收藏/点赞/开关；代价是每次点击都发请求且客户端需维护版本号；更简单的替代是禁用乐观更新、等服务端返回再改 UI；最小契约保留单飞队列、版本比较与失败回滚；边界测试是连续点击两次收藏并延迟第一次响应，预期界面最终与第二次操作一致，第一次响应被丢弃。 |

#### 设计与实践（浏览器 Studio 运行时子系统）

Studio 把状态分成四类：组件目录来自构建期 `data`，当前示例只在内存，主题与未登录标记存 `localStorage`，登录后的标记以服务端为准。

按需注册与预览缩放降低首屏成本，表单与下载复用 `core.js`，同步队列把网络不确定性限制在标记层。

| 维度 | 内容 |
| --- | --- |
| 分工与共同保证 | 路由决定挂载对象，`register` 与 `mount` 负责渲染，表单与下载负责生成，`syncMark` 与 `refresh` 负责同步；共同保证浏览、调参、下载不依赖服务端。 |
| 设计理念 | 把最常用的浏览与下载放在纯静态路径，把账户能力做成可降级增强；组件目录视为只读数据，用户操作只改当前示例与个人标记。 |
| 取舍与缺口 | 单文件较大；没有路由级服务端渲染；401 回退本地缓存可能短暂显示旧标记；同步请求没有合并或防抖。 |
| 可迁移实践 | 适用静态优先的组件工作台；代价是客户端状态与版本逻辑；更简单的替代是每次操作后整页刷新；最小契约保留 `register` 幂等、`example` 重建、`markQueue` 串行与 `markRevision` 闸门；边界测试是模拟刷新请求晚于收藏点击返回，预期旧快照不覆盖新标记。 |

### 账户与同步服务子系统

#### 会话与身份账户

`server.cjs` 的 `createStudio()` 同时提供 HTTP 接口、SQLite 连接与过期清理函数，便于测试注入内存库与模拟第三方响应。默认启用邮箱密码；Google 与短信仅在对应环境变量齐全时启用。三种方式各自对应独立账户，服务端不会因为邮箱相同而合并。

```mermaid
stateDiagram-v2
  accTitle: 一次性挑战的生命周期
  [*] --> 已创建: 生成随机 secret
  已创建 --> 待验证: 写入 Cookie 与摘要
  待验证 --> 已消费: 回调或验证码通过
  待验证 --> 已过期: 超过十分钟
  待验证 --> 尝试耗尽: 短信尝试达五次
  已消费 --> [*]
  已过期 --> [*]
  尝试耗尽 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已创建 | 发起 Google 或短信登录 | 生成 32 字节随机 secret，数据库只存 SHA-256 摘要 | 写入挑战 Cookie |
| 待验证 | 浏览器携带 Cookie 回调或提交验证码 | 挑战 10 分钟过期；短信挑战记录 `attempts`，最多 5 次 | 提交回调或验证码 |
| 已消费 | 回调校验通过或验证码通过 | Google 挑战用 `DELETE ... RETURNING` 一次性取出；短信成功后删除 | 建立会话、绑定身份 |
| 已过期 | 超过 600 秒 | 查询条件带 `expires > now`，记录由 `sweep()` 清理 | 重新发起登录 |
| 尝试耗尽 | 短信尝试达到 5 次 | `attempts < 5` 不再返回挑战数据 | 重新请求验证码 |

邮箱密码走 `authenticate()`：校验邮箱格式与 10 至 128 位密码，用随机盐与 `scrypt` 计算摘要，参数为 `N=32768, r=8, p=3, maxmem=64MiB`，登录时用 `timingSafeEqual` 比较。并发哈希超过 4 个返回 429；注册用 `INSERT OR IGNORE` 保证唯一。

Google 登录走授权码 + PKCE：`googleStart()` 生成 `state`、`nonce` 与 `verifier`，把三者存入挑战，并把 `verifier` 的 S256 摘要作为 `code_challenge`。

```mermaid
sequenceDiagram
  accTitle: 回调如何校验身份
  participant N0 as "回调"
  participant N1 as "挑战存储"
  participant N2 as "verifier"
  participant N3 as "id_token"
  participant N4 as "校验"
  participant N5 as "JWKS"
  participant N6 as "Google 证书地址"
  N0 ->> N1 : 按摘要与 state 原子删除
  N1 ->> N2 : 取出 verifier
  N2 ->> N3 : 换取 id_token
  N3 ->> N4 : 校验 RS256 与声明
  N4 ->> N5 : 需要公钥
  N5 ->> N6 : 从固定地址获取
  N6 ->> N5 : 按 max-age 缓存
  N5 ->> N4 : 返回证书
```

回调时先按 Cookie 摘要与 `state` 原子删除挑战，再用 `verifier` 换 `id_token`，校验 RS256 签名、签发者、受众、有效期、`nonce` 与 `email_verified`。JWKS 只从固定的 Google 证书地址获取，缓存取 `max-age` 并封顶一天。

```javascript
// 以下节选注释已翻译，源码位于 server.cjs 的 challenge 与 googleCallback
function challenge(res, provider, subject, data) {
  const secret = token();
  // 数据库只保存摘要；即使数据库泄露，也无法直接复用浏览器里的挑战 Cookie
  exec('INSERT INTO challenge(hash,provider,subject,data,expires) VALUES(?,?,?,?,?)',
    sha(secret), provider, subject, JSON.stringify(data), seconds() + 600);
  res.setHeader('Set-Cookie', challengeCookie(provider, secret));
}
async function googleCallback(req, url) {
  const state = url.searchParams.get('state'), code = url.searchParams.get('code');
  if (!providers.google || !code || !state || code.length > 4096) error(400, '登录验证失败。');
  // 挑战只能消费一次：按 Cookie 摘要、provider 与 state 删除并取回数据
  const flow = one("DELETE FROM challenge WHERE hash=? AND provider='google' AND subject=? AND expires>? RETURNING data",
    challengeHash(req, 'google'), state, seconds());
  if (!flow) error(400, '请重新登录。');
  const { nonce, verifier } = JSON.parse(flow.data);
  const res = await providerFetch('https://oauth2.googleapis.com/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: callback, grant_type: 'authorization_code', code_verifier: verifier })
  });
  if (!res.ok) error(401, '登录验证失败。');
  // 后续继续解析 id_token，校验签名、签发者、受众、有效期与 nonce
}
```

```mermaid
sequenceDiagram
  accTitle: 短信登录如何发起校验
  participant N0 as "客户端"
  participant N1 as "/api/phone/start"
  participant N2 as "Twilio Verify"
  N0 ->> N1 : 提交 E.164 号码
  N1 ->> N2 : 限流后调用 Verifications
  N2 ->> N1 : 返回 pending 与 VE sid
```

短信登录通过 Twilio Verify 发起与校验：`/api/phone/start` 校验 E.164 号码，按 IP、号码与服务维度限流，调用 `Verifications` 并要求返回 `status=pending`、`channel=sms` 与 `VE` 开头的 `sid`。

```mermaid
sequenceDiagram
  accTitle: 验证码校验与存储边界
  participant N0 as "客户端"
  participant N1 as "/api/phone/verify"
  participant N2 as "Twilio Verify"
  participant N3 as "sid、to、channel 一致性"
  participant N4 as "服务端数据库"
  N0 ->> N1 : 提交挑战与验证码
  N1 ->> N2 : 增加 attempts 后调用
  N2 ->> N1 : 返回 approved 与 sid
  N1 ->> N3 : 核对 sid、to、channel
  N1 ->> N4 : 仅保存 sid 不存验证码
```

`/api/phone/verify` 先按挑战与手机号增加 `attempts`，再调用 `VerificationCheck`，要求 `status=approved` 且 `sid`、`to`、`channel` 与发起时一致。验证码不进入服务端数据库，只保存 Twilio 的验证 `sid`。

##### 设计与实践

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 挑战一次性、短时有效、只存摘要；外部身份以 `provider` 与 `subject` 为键；不同登录方式不按邮箱合并。 |
| 防住的故障 | 回调重放、验证码暴力尝试、跨站请求伪造、未验证邮箱控制外部身份、会话令牌以明文落库。 |
| 可迁移实践 | 适用多登录方式的小型站点；代价是要处理多个提供方的配置与限流；更简单的替代是只保留邮箱密码；最小契约保留一次性挑战、`HttpOnly` Cookie、`provider+subject` 唯一键；边界测试是用同一邮箱先注册再走 Google 登录，预期得到两个独立账户与两份收藏。 |

#### 收藏库 API 与静态边界

`/api/library` 是登录后唯一的写接口：GET 返回 `likes` 与 `saved`，POST 接收 `kind`、`slug` 与布尔值 `active`，按 `INSERT OR IGNORE` 或 `DELETE` 幂等更新。服务端不信任客户端传入的组件名，要求 `slug` 匹配 `^[a-z0-9][a-z0-9-]{0,70}$` 且缩略图存在。

```mermaid
flowchart TD
  accTitle: 收藏接口的校验与写入
  A([POST /api/library]):::entry --> B{已登录}:::warn
  B -->|否| C[返回 401]:::danger
  B -->|是| D{组件与类型合法}:::core
  D -->|否| E[返回 400]:::danger
  D -->|是| F[按 active 写入或删除]:::core
  F --> G[(library 表)]:::store
  G --> H([返回 likes 与 saved]):::ok
```

请求进入处理器后先过全局检查：Host 必须与 `SITE_URL` 的主机一致；POST 必须来自同源且 `Content-Type` 为 `application/json`；请求体超过 8192 字节返回 413；除 GET/POST 外返回 405。

静态资源只白名单放行 `/`、`/index.html`、`/Motion-Kit-Boards.html` 以及 `/thumbs`、`/media` 下的指定扩展名，`/private/members.sqlite`、`server.cjs` 等路径不会通过静态路由暴露。

```javascript
// 以下节选注释已翻译，源码位于 server.cjs 的 /api/library 路由
if (route === '/api/library') {
  if (!user) error(401, '请先登录');
  rateLimit('library:' + user.id, 180); // 按账户限流，防止脚本刷写
  if (post) {
    const { slug, kind, active } = params;
    // 只接受真实存在的组件缩略图，避免把任意字符串写入收藏表
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,70}$/.test(slug) ||
      !fs.existsSync(path.join(root, 'public/thumbs', slug + '.webp')) ||
      !['likes', 'saved'].includes(kind) || typeof active !== 'boolean') error(400, '请选择有效组件和操作。');
    // 重复提交同一状态不会产生重复行，也不会报错
    if (active) exec('INSERT OR IGNORE INTO library(uid,kind,slug) VALUES(?,?,?)', user.id, kind, slug);
    else exec('DELETE FROM library WHERE uid=? AND kind=? AND slug=?', user.id, kind, slug);
  }
  return send(picks(user.id)); // 返回该账户当前的 likes 与 saved 两个数组
}
```

`picks(uid)` 读取 `library` 时按 `rowid` 排序，并再次检查缩略图是否存在；组件下架后，旧收藏不会引用不存在的卡片。会话 Cookie 为 `mk_session`，值 32 字节随机数，`HttpOnly`、`SameSite=Lax`，HTTPS 站点加 `Secure`，最长 14 天。

##### 设计与实践

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 写接口幂等、只接受目录内组件、会话与来源校验先于业务处理、静态路径白名单。 |
| 防住的故障 | 跨站写请求、伪造组件名、超大请求体、私有数据库或源码文件被静态路由读取、会话令牌明文落库。 |
| 可迁移实践 | 适用小型站点的个人收藏同步；代价是收藏校验与静态白名单需要随资源目录同步维护；更简单的替代是只做本地 `localStorage`；最小契约保留同源校验、会话校验、slug 存在性校验与幂等写入；边界测试是提交 `slug="../private"`，预期返回 400 且数据库无新增行。 |

#### 持久化模型

服务端只使用 Node 24 内置的 `node:sqlite`，不引入 ORM。`createStudio()` 打开数据库后设置 `busy_timeout`、WAL 与 `foreign_keys`，再用一次 `db.exec` 创建五张表与两个索引。`sweep()` 每分钟清理过期 `login` 与 `challenge`，并清掉过期的限流桶。

```mermaid
erDiagram
  accTitle: 账户、会话与收藏的关系
  account ||--o{ login : 拥有会话
  account ||--o| identity : 绑定外部身份
  account ||--o{ library : 收藏与喜欢
  identity ||--o{ challenge : 逻辑关联
  account {
    string id PK
    string email
    string salt
    string digest
  }
  login {
    string hash PK
    string uid FK
    int expires
  }
  identity {
    string uid PK
    string provider
    string subject
    string contact
  }
  challenge {
    string hash PK
    string provider
    string subject
    string expires
  }
  library {
    string uid PK
    string kind PK
    string slug PK
  }
```

`account` 同时承载邮箱账户与外部身份占位账户：外部账户的 `email` 写成 `google:<uid>` 或 `phone:<uid>`，`salt` 与 `digest` 为空，因此不会被邮箱密码登录命中。

`identity` 以 `uid` 为主键，`(provider, subject)` 唯一，负责把外部身份映射回 `account`。`challenge` 不设外键，按 `provider` 与 `subject` 与 `identity` 逻辑关联；挑战记录带 `expires` 与 `attempts`，由查询条件与清理任务共同约束。

```sql
-- 以下节选注释为讲解补充，源码位于 server.cjs 的 createStudio
PRAGMA busy_timeout=5000;
PRAGMA journal_mode=WAL;       -- 允许读写并发，避免读请求阻塞登录写入
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS account(
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login(
  hash TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES account(id), expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS identity(
  uid TEXT PRIMARY KEY REFERENCES account(id), provider TEXT NOT NULL, subject TEXT NOT NULL,
  contact TEXT NOT NULL, UNIQUE(provider, subject)
);
CREATE TABLE IF NOT EXISTS challenge(
  hash TEXT PRIMARY KEY, provider TEXT NOT NULL, subject TEXT NOT NULL,
  data TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS library(
  uid TEXT NOT NULL REFERENCES account(id), kind TEXT NOT NULL, slug TEXT NOT NULL,
  PRIMARY KEY(uid, kind, slug)  -- 同一账户对同一组件的同类标记只保留一行
);
```

Schema 没有迁移版本表，依赖 `CREATE TABLE IF NOT EXISTS` 与追加式变更；`DEPLOY.md` 明确说明升级时保留原有 `private/` 目录，旧版本额外建立的表会原样保留。这个选择降低了小站点的运维成本，但字段改名、约束变更或数据回填需要手动处理，材料中未提供迁移脚本。

##### 设计与实践

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 单一 SQLite 文件保存账户、会话、身份、挑战与收藏；会话与挑战只存摘要；外部账户不占用真实邮箱。 |
| 防住的故障 | 会话令牌明文泄露、挑战重放、跨账户收藏串读、并发写入锁死。 |
| 可迁移实践 | 适用单进程小站点；代价是缺少迁移框架与多实例共享；更简单的替代是只存本地标记；最小契约保留 `account`、`login`、`identity`、`library` 四张表与过期索引；边界测试是关闭数据库后重启服务，预期原有会话仍能读取收藏，过期会话被 `sweep()` 清理。 |

#### 设计与实践（账户与同步服务子系统）

账户与同步服务把“内容分发”与“个人状态”彻底分开：组件和 Gallery 不需要数据库，数据库只保存账户、会话、身份映射、挑战与收藏。多登录方式通过 `identity` 表汇入同一个 `account`，但各自保留独立命名空间；收藏接口只接受目录内组件，保证个人状态不会污染内容目录。

| 维度 | 内容 |
| --- | --- |
| 分工与共同保证 | 会话与挑战负责证明身份，收藏接口负责幂等写入，持久化模型负责隔离与过期清理；共同保证未登录可浏览、登录后可同步。 |
| 设计理念 | 小站点单进程、单数据库、少依赖；对身份做命名空间隔离，对挑战做一次性与短时约束，对写接口做来源与目录校验。 |
| 取舍与缺口 | 没有邮箱验证与密码重置；不同登录方式不合并账户；没有数据库迁移框架；`node:sqlite` 需要 Node 24 及以上；内存限流在多实例部署下不共享。 |
| 可迁移实践 | 适用需要可选账户同步的静态站；代价是要维护认证与数据库；更简单的替代是只保留本地标记或接入托管身份服务；最小契约保留一次性挑战、`HttpOnly` 会话、`provider+subject` 唯一键与幂等收藏；边界测试是重放同一个 Google 回调 `state`，预期第二次返回“请重新登录”且不建立新会话。 |

### 托管与交付子系统

#### 三种部署路径

仓库提供三条部署路径：静态托管、自托管 Node 24、平台 Worker。静态路径发布 `docs/`，适合 GitHub Pages 或直接打开离线包；自托管路径运行 `server.cjs` 并提供 `public/`，在静态能力之上增加账户与收藏同步。

平台 Worker 路径由 `hosting/build.mjs` 把 `index.html` 与 `Motion-Kit-Boards.html` 嵌进一个 JS 模块，只返回页面与 `/api/mose-identity`。

```mermaid
flowchart TD
  accTitle: 三种部署路径与运行边界
  subgraph Build[构建阶段]
    G[build.cjs 构建]:::core
  end
  subgraph Static[静态托管]
    A[(docs 静态站)]:::store
  end
  subgraph Self[自托管]
    C[server.cjs 服务]:::core
    D[(SQLite 数据库)]:::store
  end
  subgraph Edge[平台 Worker]
    E[hosting 构建]:::core
  end
  V([访客]):::entry
  G --> A
  V --> A
  V --> C
  V --> E
  C --> D
  E --> F[平台身份头]:::external
```

`server.cjs` 启动时校验 `SITE_URL` 必须是纯 HTTP(S) 源，不能带路径、查询、片段或凭据；非 HTTPS 只允许 `localhost`、`127.0.0.1` 与 `[::1]`。若监听地址不是回环地址而 `SITE_URL` 不是 HTTPS，启动直接抛错。

默认绑定 `127.0.0.1`，数据库默认位于 `public/` 同级的 `private/members.sqlite`，目录权限为 `0700`，文件写入时进程 `umask` 为 `077`。

```javascript
// 以下节选注释已翻译，源码位于 server.cjs 的启动入口
if (require.main === module) {
  process.umask(0o077); // 新建的数据库与目录默认只对当前用户可读写
  const service = createStudio();
  setInterval(() => service.sweep().catch(console.error), 60000).unref();
  const bind = process.env.BIND || '127.0.0.1';
  // 非回环地址必须配合 HTTPS 的 SITE_URL，避免 Cookie 明文传输
  if (!service.origin.startsWith('https:') && !['127.0.0.1', 'localhost', '::1'].includes(bind))
    throw Error('Public binding requires an HTTPS SITE_URL');
  http.createServer(service.handler).listen(service.port, bind, () => console.log('Motion Kit · ' + service.origin));
}
```

平台 Worker 路径不包含账户同步：它只实现 `/api/mose-identity`，从平台注入的请求头读取 `oai-authenticated-user-id` 与 `oai-authenticated-user-email`，返回 `{ site: 'mose', authenticated, email }`。

`site.js` 检测到该接口返回 `site: 'mose'` 后设置 `window.moseHosted`，登录按钮改为跳转 `/signin-with-chatgpt`；但 `/api/me` 与 `/api/library` 仍由平台返回 404，因此这条路径只做身份展示，不做收藏同步。

```javascript
// 以下节选注释为讲解补充，源码位于 hosting/build.mjs
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const index = fs.readFileSync(path.join(root, 'docs/index.html'), 'utf8');
const boards = fs.readFileSync(path.join(root, 'docs/Motion-Kit-Boards.html'), 'utf8');
// 把两个 HTML 作为字符串嵌入模块，部署时只需一个 JS 文件
const code = `const index=${JSON.stringify(index)},boards=${JSON.stringify(boards)};
export default { async fetch(request) {
  const url = new URL(request.url);
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
  if (url.pathname === '/api/mose-identity') return Response.json({
    site: 'mose', authenticated: !!request.headers.get('oai-authenticated-user-id'),
    email: request.headers.get('oai-authenticated-user-email') || null
  }, { headers: { 'Cache-Control': 'no-store' } });
  if (!['/', '/index.html', '/Motion-Kit-Boards.html'].includes(url.pathname)) return new Response('Not found', { status: 404 });
  return new Response(url.pathname === '/Motion-Kit-Boards.html' ? boards : index,
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
} };`;
```

CI 工作流在 Node 24 上执行 `node build.cjs --site-only`、`node test-gallery.cjs` 与 `node server-test.cjs`，然后上传 `docs/`。默认 CI 不运行 `test-gallery.cjs --browser`，真实浏览器交互、下载与移动端布局需要本地执行。

`test-gallery.cjs` 的静态部分只校验组件数量、注册表、示例与提示词标签、缩略图与产物一致性。

##### 设计与实践

| 维度 | 内容 |
| --- | --- |
| 核心设计与不变量 | 静态路径不依赖服务端；自托管路径必须显式配置 HTTPS 源；数据库与源码不进入公开目录；Worker 路径只做只读页面与身份展示。 |
| 防住的故障 | 非 HTTPS 站点签发会话 Cookie、私有数据库被静态路由读取、Worker 误以为支持收藏同步、CI 只跑静态检查却遗漏浏览器回归。 |
| 可迁移实践 | 适用需要同时支持离线演示与在线账户的静态站；代价是三条路径的测试与文档需要分别维护；更简单的替代是只保留静态托管；最小契约保留静态产物、可选服务端与平台适配三个入口；边界测试是用 `SITE_URL=http://example.com` 启动并绑定 `0.0.0.0`，预期启动抛错。 |

#### 设计与实践（托管与交付子系统）

托管与交付子系统把“可静态发布”作为默认能力，把账户同步作为可选服务，把平台身份作为第三种只读适配。三者共享同一份构建产物，但运行边界与能力集合不同；这种分层让项目既能作为 GitHub Pages 上的组件 Gallery，也能作为带 SQLite 的自托管小站点。

| 维度 | 内容 |
| --- | --- |
| 分工与共同保证 | 构建脚本产出统一页面，静态托管提供浏览与下载，自托管追加同步，Worker 提供平台身份展示；共同保证访客无需账户即可使用核心功能。 |
| 设计理念 | 静态优先、服务端可选、平台适配不侵入核心；用同一份 `docs/` 降低多环境差异。 |
| 取舍与缺口 | 三条路径能力不一致，Worker 路径不支持收藏同步；`docs/` 单文件较大；默认 CI 不覆盖真实浏览器交互。 |
| 可迁移实践 | 适用需要静态演示与可选后端的工具站；代价是多环境配置；更简单的替代是只部署一种模式；最小契约保留静态页面无服务端可运行、服务端只读公开目录、数据库在公开目录之外；边界测试是请求 `/private/members.sqlite`，预期返回 404。 |

## 核心运行链路

### 链路一：从源码到可发布产物

构建链路从终端开始，经过 `build.cjs` 的校验与 `core.js` 的生成，最后写入 `docs/`、`dist/` 与 ZIP。下面的时序图把站点模式与完整打包分支放在一起，标出同步调用与文件写入的责任方。

```mermaid
sequenceDiagram
  accTitle: 构建到发布的时序
  participant CLI as 终端
  participant B as build.cjs
  participant C as core.js
  participant FS as 文件系统
  CLI->>B: node build.cjs
  B->>FS: 读取 meta 与 src
  B->>B: 校验标签与语法
  B->>FS: 写入页面与注册表
  alt 完整打包
    B->>C: contents 生成文件表
    C-->>B: 组件文件与清单
    B->>FS: 写入 ZIP 与源码包
  end
  FS-->>CLI: 产物与退出码
```

提交点是文件写入：页面、注册表、缩略图与素材先落到 `docs/` 与 `dist/`，ZIP 只在完整打包时生成。`--site-only` 跳过 `contents()` 与 ZIP，因此 CI 与日常预览不会为打包付出时间。失败责任在构建脚本：任一组件缺标签或语法错误都会在写页面之前抛错，不会留下半套产物。

`build.cjs` 还会写入 `docs/index.html` 与 `docs/Motion-Kit-Boards.html`，并把设计总览里的 `Motion-Kit-Studio.html` 链接替换为 `index.html`。`docs/` 由 GitHub Pages 发布，`dist/public/` 由 `server.cjs` 读取。

### 链路二：访客预览并下载一个组件

访客打开 `#task-card` 后，Studio 注册并挂载组件；调整参数会重挂载预览；点击下载时先在浏览器内收集素材并生成 ZIP。下面的时序图对应这条主链路，并给出素材读取失败时的降级。

```mermaid
sequenceDiagram
  accTitle: 访客预览并下载一个组件
  participant U as 访客
  participant UI as Studio
  participant C as 组件
  participant Z as JSZip
  U->>UI: 打开组件地址
  UI->>C: 注册并克隆示例
  C-->>UI: 渲染预览
  U->>UI: 调整参数并应用
  UI->>C: 重挂载新示例
  U->>UI: 点击下载
  alt 素材读取成功
    UI->>Z: 写入源码与适配器
    Z-->>U: 下载 ZIP
  else 素材读取失败
    UI-->>U: 提示下载失败
  end
```

这里没有服务端参与：组件脚本、示例、提示词与素材都来自页面嵌入的数据或同源静态文件。状态提交点发生在 `mount()` 替换舞台内容与 `sync()` 关闭参数面板之后；下载的成败由浏览器内 `embedFiles()` 决定，失败时按钮恢复可用并提示重试，不会产生半个 ZIP 文件。

下载单组件时，ZIP 里的 `task-card.js` 已内嵌素材，`editable.js` 保留原始 `media/...` 路径，`demo.html` 可直接双击，`MotionTaskCard.tsx` 与 `task-card.js` 同目录即可被 React 引用。这个结构同时满足“直接可用”和“继续改造”。

### 链路三：登录后加载收藏并合并本地状态

Google 登录成功后，浏览器拿到会话 Cookie，再调用 `/api/me` 获取账户与收藏。下面的时序图把挑战校验、会话建立与本地快照合并放在同一条链路中，重点标出“本地没有更新时才采用服务端快照”的分支。

```mermaid
sequenceDiagram
  accTitle: 登录后如何加载并合并收藏
  participant B as 浏览器
  participant S as Node 服务
  participant DB as SQLite
  B->>S: POST /api/google/start
  S-->>B: 授权地址与挑战 Cookie
  B->>S: 回调 code 与 state
  S->>DB: 校验并绑定身份
  S-->>B: 设置会话 Cookie
  B->>S: GET /api/me
  S->>DB: 读取 login 与 library
  DB-->>S: 账户与标记
  S-->>B: 返回 likes 与 saved
  alt 本地没有更新操作
    B->>B: 采用服务端快照
  else 本地标记有更新
    B->>B: 保留本地标记
  end
```

`establish()` 是会话提交点：它先删除旧会话摘要，再插入新会话摘要并设置 `mk_session` Cookie；浏览器只有收到 `Set-Cookie` 才算登录成功。`/api/me` 返回的 `likes` 与 `saved` 只是快照，`refresh()` 在应用前检查 `markRevision`，登录跳转期间的收藏点击不会被覆盖。

```mermaid
flowchart TD
  accTitle: 同一邮箱为何收藏不互通
  N0["同一邮箱"]
  N1["密码注册"]
  N2["Google 登录"]
  N3["uid A"]
  N4["uid B"]
  N5["收藏 A"]
  N6["收藏 B"]
  N0 -->|"先密码注册"| N1
  N0 -->|"再 Google 登录"| N2
  N1 -->|"生成 uid A"| N3
  N2 -->|"生成 uid B"| N4
  N3 -->|"绑定收藏 A"| N5
  N4 -->|"绑定收藏 B"| N6
  N5 -->|"互不可见"| N6
```

登录方式不同对应不同账户：同一个邮箱先用密码注册、再走 Google 登录，会得到两个 `uid`，收藏互不可见。这是源码明确的设计选择，不是遗漏；`DEPLOY.md` 也提示用户使用原登录方式访问已有收藏。若产品需要合并账户，必须在服务端新增显式的账户绑定流程，材料中未提供。

### 链路四：会话过期后的标记恢复

同步请求可能遇到会话过期。下面的时序图从一次收藏点击开始，展示 401 之后如何重新查询身份、回退本地标记并提示用户。

```mermaid
sequenceDiagram
  accTitle: 会话过期后标记如何恢复
  participant U as 访客
  participant UI as Studio
  participant S as Node 服务
  U->>UI: 点击收藏
  UI->>UI: 先改本地标记
  UI->>S: POST /api/library
  S-->>UI: 401 会话过期
  UI->>S: GET /api/me
  S-->>UI: 未登录
  UI->>UI: 回退本地标记
  UI-->>U: 提示重新登录
```

`syncMark()` 遇到 401 时不重试写请求，而是调用 `refresh(false)` 重新拉取身份；`refresh()` 发现 `wasLoggedIn` 为真且本地没有更新版本时，用 `localStorage` 中的标记覆盖界面。界面不会停在“已登录”的假象里，但会暂时显示本地缓存；重新登录后 `/api/me` 返回服务端收藏再合并。

```mermaid
flowchart TD
  accTitle: 非 401 网络错误如何恢复
  N0["非 401 网络错误"]
  N1["syncMark()"]
  N2["重拉 /api/library"]
  N3["采用服务端快照"]
  N4["回滚本次切换"]
  N5["提示标记未能同步"]
  N6["用户再次点击"]
  N0 -->|"触发分支"| N1
  N1 -->|"先重拉"| N2
  N2 -->|"重拉成功"| N3
  N2 -->|"重拉失败"| N4
  N4 -->|"回滚并提示"| N5
  N5 -->|"不自动重试需再点击"| N6
```

如果网络错误不是 401，`syncMark()` 会先重拉 `/api/library`，重拉成功则采用服务端快照，失败则只回滚本次切换并提示“标记未能同步”。这条分支不会自动重试历史操作，用户需要再次点击；好处是避免重复请求放大故障，代价是弱网下需要手动重试。

## 关键机制与设计取舍

### 机制：一份元数据生成四类产物

读图目标：看清 `meta` 记录如何被构建期校验后分发到 Studio、适配器、组件包与提示词手册，而不是在每个消费端重复描述组件。

```mermaid
flowchart TD
  accTitle: 一份元数据如何生成四类产物
  A[(meta 记录)]:::store --> B[构建期校验]:::core
  B --> C[Studio 数据]:::core
  B --> D[React 适配器]:::core
  B --> E[组件包文件]:::core
  B --> F[提示词手册]:::core
  C --> G([单文件 Gallery]):::ok
  D --> H([发布 ZIP]):::ok
  E --> H
  F --> H
```

这套机制把“组件描述”集中到 JSON，再由 `build.cjs` 与 `core.js` 派生所有产物。Studio 的 API 面板渲染 `props` 与 `events`，React 适配器从同一份数组生成类型与监听器，README 与提示词也从同一份记录拼出。==任何一处描述变更都会在下次构建同步到所有产物==。

```javascript
// 以下节选注释为讲解补充，源码位于 core.js 的 filesFor 与 contents
function filesFor(d, assets, base = '') {
  return {
    ['' + d.slug + '.js']: sourceFor(d, assets),
    [widget(d) + '.tsx']: jsx(d),
    'demo.html': demoPage(d, base),
    'prompt.txt': d.prompt,
    'README.md': docs(d)
  };
}
function contents(data, assets) {
  // registry 把元数据变成可被外部工具读取的目录，保留 tag、entry、adapter 与 demo 路径
  const files = { 'registry.json': catalog(data), 'AI-Prompts.md': promptBook(data) };
  for (const d of data) {
    for (const [key, value] of Object.entries(filesFor(d, assets, '../../'))) {
      files['components/' + d.slug + '/' + key] = value;
    }
  }
  return files;
}
```

代价是生成器承担了模板、类型与文件布局的知识，修改产物结构需要同时理解 `core.js` 与 `build.cjs`。更简单的替代是为每个组件手写 TSX、demo 与 README，但 102 个组件会产生大量重复文件。最小实现保留 `slug`、`props`、`events`、`example` 与一个 `filesFor` 函数即可。

::warning[生成器只校验标签与语法，不会检查 `props` 是否在组件里真正生效；迁移时应补一条挂载后读写属性的契约测试]

### 机制：Shadow DOM 边界上的事件与素材

读图目标：看清示例如何被挂载到 Shadow DOM，用户交互如何通过 `composed` 事件回到宿主，以及 `media` 路径如何在构建或注册时变成 data URL。

```mermaid
flowchart TD
  accTitle: 素材与事件如何穿过 Shadow DOM 边界
  A[/example 示例/]:::entry --> B[注册自定义元素]:::core
  B --> C[Shadow DOM 渲染]:::core
  D[media 路径]:::store --> E[替换为 data URL]:::core
  E --> C
  C --> F[用户交互]:::core
  F --> G[派发 composed 事件]:::core
  G --> H[宿主监听并更新]:::ok
```

组件把样式与 DOM 封在开放 Shadow DOM 内，事件通过 `composed: true` 穿过边界，宿主只依赖标签、属性与事件名。

素材有两条内嵌路径：构建期 `build.cjs` 把 `assets` 映射写入页面数据；浏览器注册或下载时 `sourceFor()` 再把 `media/...` 替换成 data URL，离线页面、复制出的 JS 与下载包因此不依赖相对路径。

```javascript
// 以下节选注释为讲解补充，源码位于 core.js 的 sourceFor 与 site.js 的 register
function sourceFor(d, assets) {
  // 只在浏览器环境访问 customElements，生成文件在 Node 中可安全地做语法校验
  return "if (typeof window !== 'undefined' && window.customElements) {\n" +
    d.src.replace(/media\/[\w.-]+\.(?:webp|mp3|wav|png|jpg)/g, key => assets[key] || key) + "\n}\n";
}
function register(d) {
  if (!d.src || customElements.get('motion-' + d.slug)) return;
  const s = document.createElement('script');
  s.textContent = sourceFor(d, assets);
  document.head.append(s);
  s.remove();
}
```

开放 Shadow DOM 让 Studio 能查询内部表面并转发指针事件，也让调试更容易；代价是内部结构可被外部脚本访问，组件不能把敏感状态藏在 DOM 里。`media` 路径替换只匹配 `webp`、`mp3`、`wav`、`png`、`jpg`，新增素材格式时需要同步修改构建脚本与 `core.js` 的正则，否则下载包会留下相对路径。

::principle[组件边界用平台事件协议沟通，素材边界用构建期替换消除路径依赖]

### 机制：客户端标记同步的版本闸门

读图目标：看清一次本地切换如何进入串行队列、何时采用服务端快照、何时丢弃旧响应，以及失败时由谁回滚。

```mermaid
flowchart TD
  accTitle: 版本闸门如何丢弃过期响应
  A([本地切换标记]):::entry --> B[版本号自增]:::core
  B --> C[加入串行队列]:::core
  C --> D[提交收藏变更]:::core
  D --> E{响应仍是最新}:::warn
  E -->|是| F[采用服务端快照]:::ok
  E -->|否| G[丢弃旧响应]:::warn
  D -->|失败| H[重拉或回滚]:::danger
```

版本闸门的关键不是请求顺序，而是“响应是否仍对应当前最新操作”。`markQueue` 保证请求串行，避免两个写请求在服务端交叉；`markRevision` 在每次本地切换时自增，响应回来时只与最新版本比较。即使服务端按顺序返回，较早响应也可能在用户再点一次后到达，此时必须丢弃。

```javascript
// 以下节选注释为讲解补充，源码位于 site.js 的 acceptMarks 与 syncMark
function acceptMarks(state) {
  let changed = false;
  for (const [set, items] of [[likes, state.likes], [favorites, state.saved]]) {
    if (!Array.isArray(items) || items.length === set.size && items.every(s => set.has(s))) continue;
    set.clear();
    for (const slug of activeMarks(items)) set.add(slug); // 只接受目录中仍存在的 slug
    changed = true;
  }
  if (changed && (list.length || gallery.childElementCount || current)) paintMarks();
}
function syncMark(kind, slug, active) {
  if (offline || !member.authenticated) return Promise.resolve();
  const rev = ++markRevision;
  markQueue = markQueue.then(async () => {
    try {
      const result = await api('library', { kind, slug, active });
      if (rev === markRevision) acceptMarks(result); // 过期响应不覆盖新状态
    } catch (err) {
      if (err.status === 401) { await refresh(false).catch(() => {}); return; }
      if (rev !== markRevision) return;
      const saved = await api('library').catch(() => null);
      if (saved) acceptMarks(saved); // 重拉失败才进入回滚
    }
  });
  return markQueue;
}
```

```mermaid
flowchart TD
  accTitle: 乐观更新最小实现如何保持一致
  N0["点击"]
  N1["本地立即反馈"]
  N2["串行队列"]
  N3["单调版本号"]
  N4["发送请求"]
  N5["失败快照重拉或回滚"]
  N6["服务端最终一致"]
  N0 -->|"立即反馈"| N1
  N1 -->|"请求入队"| N2
  N2 -->|"分配版本号"| N3
  N3 -->|"发送请求"| N4
  N4 -->|"成功确认"| N5
  N4 -->|"失败"| N6
  N6 -->|"恢复一致"| N5
```

这个机制适用于收藏、点赞、开关等“本地立即反馈、服务端最终一致”的交互。代价是每次点击都发送请求，没有防抖或合并；更简单的替代是禁用乐观更新，点击后等服务端返回再改界面，但交互会明显变慢。最小实现要保留三件事：串行队列、单调版本号、失败后的快照重拉或单次回滚。

边界测试可以这样设计：连续触发两次收藏，第一次请求延迟 300 毫秒返回，第二次立即返回；预期界面最终等于第二次操作后的服务端状态，第一次响应被 `rev === markRevision` 拒绝，且不会触发额外重挂载。

### 机制：身份命名空间与一次性挑战

读图目标：看清外部登录如何按 `provider` 与 `subject` 找到或创建账户，以及一次性挑战如何在回调时被消费。

```mermaid
flowchart TD
  accTitle: 外部身份如何映射到独立账户
  A([外部登录回调]):::entry --> B{外部身份已存在}:::core
  B -->|是| C[复用已有 uid]:::core
  B -->|否| D[创建占位账户]:::core
  D --> E[写入 identity 记录]:::core
  C --> F[更新联系信息]:::core
  E --> G[建立会话]:::ok
  F --> G
  G --> H[(写入 SQLite)]:::store
```

`externalAccount()` 在 `BEGIN IMMEDIATE` 事务里按 `provider` 与 `subject` 查询 `identity`。找到就复用 `uid` 并更新 `contact`；找不到就创建 `account`，邮箱写成 `provider:uid` 占位，再写入 `identity`。

邮箱密码账户的 `email` 是真实邮箱，外部账户的占位邮箱不包含 `@`，因此不会与邮箱注册冲突，也不会被邮箱登录命中。

```javascript
// 以下节选注释已翻译，源码位于 server.cjs 的 externalAccount
function externalAccount(provider, subject, contact) {
  db.exec('BEGIN IMMEDIATE'); // 事务内完成查找与创建，避免并发回调重复建号
  try {
    let uid = one('SELECT uid FROM identity WHERE provider=? AND subject=?', provider, subject)?.uid;
    if (!uid) {
      uid = token();
      // 为没有密码的外部身份保留一个非邮箱占位值，防止被邮箱登录命中
      exec('INSERT INTO account(id,email,salt,digest) VALUES(?,?,?,?)', uid, provider + ':' + uid, '', '');
      exec('INSERT INTO identity(uid,provider,subject,contact) VALUES(?,?,?,?)', uid, provider, subject, contact);
    } else exec('UPDATE identity SET contact=? WHERE uid=?', contact, uid);
    db.exec('COMMIT');
    return uid;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
```

```mermaid
sequenceDiagram
  accTitle: 两类验证如何消费并删除一次性挑战
  participant N0 as "一次性挑战"
  participant N1 as "Google 回调"
  participant N2 as "id_token"
  participant N3 as "声明校验"
  participant N4 as "短信验证"
  participant N5 as "Twilio"
  N1 ->> N0 : DELETE RETURNING 消费
  N0 ->> N1 : 返回挑战
  N1 ->> N2 : 换取 id_token
  N2 ->> N1 : 返回 id_token
  N1 ->> N3 : 校验声明
  N4 ->> N0 : 增加 attempts
  N4 ->> N5 : 调用 Twilio
  N5 ->> N4 : 返回结果
  N4 ->> N0 : 成功后删除挑战
```

一次性挑战与身份映射配合：Google 回调先用 `DELETE ... RETURNING` 消费挑战，再换取 `id_token` 并校验声明；短信验证先增加 `attempts` 再调用 Twilio，成功后删除挑战。

挑战在数据库里只保存摘要，浏览器 Cookie 是原始 secret，两者通过 `sha(secret)` 对应；数据库只读泄露也不能直接重放挑战。

代价是不同登录方式无法自动合并：同一用户用邮箱注册后再用 Google 登录，会得到两个账户与两份收藏。更简单的替代是只支持一种登录方式；更完整的方案是增加账户绑定与已验证邮箱的合并流程，材料中未提供。

边界测试是重放同一个回调 `state`，预期第二次挑战查询为空并返回“请重新登录”。

::warning[同一邮箱走不同登录方式会得到不同账户，产品文案必须提前说明，不能把邮箱当作跨方式主键]

## 实践建议与设计启示

### 最小接入与运行边界

如果只想在本地看效果，克隆仓库后运行 `node build.cjs --site-only`，直接打开 `docs/index.html` 即可；组件浏览、调参、复制与下载都不需要服务端。需要收藏同步时，再运行 `node server.cjs`，并把浏览器地址与 `SITE_URL` 的主机端口对齐。

```mermaid
flowchart TD
  accTitle: 从克隆到本地运行的最小接入
  A([克隆仓库]):::entry --> B[准备 Node 24]
  B --> C[构建静态站点]
  C --> D[(docs 静态站)]:::store
  B --> E[启动服务]
  E --> F[(private SQLite)]:::store
  D --> G([浏览器体验]):::ok
  F --> G
```

本地自托管的最小配置如下。`SITE_URL` 必须与浏览器访问的源完全一致，否则登录后的 Cookie 与接口请求会被同源检查拒绝；数据库默认落在 `private/members.sqlite`，不要把它放进 `public/`。

```bash
# 生成静态站点与注册表，不打包 ZIP
node build.cjs --site-only

# 本地启动账户与收藏服务，默认监听 127.0.0.1:8080
SITE_URL=http://127.0.0.1:8080 PORT=8080 node server.cjs

# 完整打包，产出 Motion-Kit-Studio.zip 与源码包
node build.cjs
```

部署到公网时，把 `SITE_URL` 设为唯一的 HTTPS 根地址，数据库放到持久化目录，并用反向代理把请求转给同一个 Node 进程。`DEPLOY.md` 的 Nginx 示例会让代理覆盖 `X-Real-IP`；只有确认同机代理已覆盖该头，才设置 `TRUST_LOCAL_PROXY=1`，否则限流会按错误来源计算。

### 选型决策：静态、自托管还是平台 Worker

```mermaid
flowchart TD
  accTitle: 部署方式的选择条件
  A([需要跨设备同步]):::entry --> B{可运行 Node 24}:::core
  B -->|否| C[静态托管]:::ok
  B -->|是| D{需要第三方登录}:::core
  D -->|否| E[自托管邮箱登录]:::ok
  D -->|是| F[自托管配置 OAuth]:::ok
  C --> G[仅本地收藏]:::warn
```

如果不需要跨设备同步，静态托管或平台 Worker 最省运维；静态站把收藏放在浏览器 `localStorage`，平台 Worker 额外提供平台身份展示，但两者都不提供 `/api/library`。

如果需要同步，必须有可运行 Node 24 的进程与持久化磁盘；再按是否需要 Google/短信登录决定是否配置外部提供方。托管身份服务不是这条自托管链路的替代，除非重新实现 `site.js` 的 `api()` 适配。

### 排障路径：先分症状，再查边界

```mermaid
flowchart TD
  accTitle: 同步与预览异常的排查顺序
  A([同步或预览异常]):::entry --> B{页面离线}:::core
  B -->|是| C[检查本地模式]:::warn
  B -->|否| D{接口返回 401}:::core
  D -->|是| E[检查 Cookie 与 SITE_URL]:::warn
  D -->|否| F{构建后组件缺失}:::core
  F -->|是| G[检查 meta 与标签]:::warn
  F -->|否| H[查看服务端日志]:::warn
```

| 可观察症状 | 可能原因 | 下一步检查 |
| --- | --- | --- |
| 页面显示“收藏同步暂时不可用”，但组件正常 | 以离线模式打开，或 `/api/me` 不可达 | 确认打开的是 `server.cjs` 提供的地址；检查 `SITE_URL` 与端口 |
| 点击收藏后立即变回未收藏 | 请求 401，`refresh()` 回退到本地缓存 | 检查 `mk_session` 是否携带、HTTPS 是否让 Cookie 带 `Secure`、会话是否超过 14 天 |
| 构建后某组件在 Gallery 中消失 | `meta` 缺 `origin` 且未在 `build.cjs` 的 `sections` 中登记，或 `group` 不匹配 | 检查 `meta/<slug>.json` 与 `build.cjs` 的 `sections` |
| 下载的 JS 仍出现 `media/...` 路径 | 素材格式不在替换正则内，或在线模式下 `embedFiles` 失败 | 检查文件扩展名是否在 `webp/png/jpg/mp3/wav` 内，查看浏览器网络与提示 |
| 登录回调后跳回失败页 | 挑战过期、Cookie 被拦截、`state` 不匹配或 `id_token` 校验失败 | 检查 `SITE_URL`、回调 URI、Cookie 作用域与服务端日志；不要在日志中打印令牌 |
| 自托管启动直接退出 | `SITE_URL` 带路径或非 HTTPS，且绑定地址不是回环地址 | 改为纯源地址并配置 HTTPS，或仅绑定 `127.0.0.1` |

### 迁移对照表

| 原项目设计 | 原约束 | 可保留的原则 | 换到新场景要调整的部分 | 代价与更简单替代 | 验证方法 |
| --- | --- | --- | --- | --- | --- |
| 元数据驱动多产物 | 102 个组件、需要同时产出 HTML、React、文档与提示词 | 一份记录生成所有消费端 | 字段结构、目标框架与产物路径 | 需要维护生成器；更简单是手写模板 | 改一处 `props` 后构建，断言 API 面板、TSX 类型与 README 同步变化 |
| 构建期标签与语法校验 | 防止示例与源码脱节 | 发布前 fail fast | 校验强度与测试范围 | 增加契约测试有成本；更简单是只做语法检查 | 删除示例标签后构建，预期失败且不写出产物 |
| 单文件离线与在线双输出 | 需要双击打开离线包，也需要可缓存的在线站 | 同一模板切换资产策略 | 资源大小、字体与媒体策略 | 单文件较大；更简单是只做在线版 | 断网打开离线页面，断言无外部请求且组件可交互 |
| 乐观更新加版本闸门 | 收藏需要即时反馈，网络可能乱序 | 串行队列与单调版本号 | 冲突合并策略、批量操作与撤销 | 每次点击都发请求；更简单是禁用乐观更新 | 延迟第一次响应，连续点击两次，断言旧响应被丢弃 |
| 多登录方式命名空间隔离 | 不能按未验证邮箱合并账户 | `provider+subject` 唯一键与一次性挑战 | 是否需要账户绑定、邮箱验证与密码重置 | 用户可能拥有多个账户；更简单是只保留邮箱 | 同邮箱先注册再 Google 登录，断言两个账户与收藏隔离 |
| 静态优先、可选 SQLite 服务 | 访客无需登录即可浏览下载 | 内容分发与个人状态分离 | 数据库迁移、多实例限流与备份 | 单进程 SQLite 不适合多实例；更简单是纯本地存储 | 请求 `/private/members.sqlite` 返回 404，重启后会话与收藏仍在 |

### 已知限制与边界

- **MCP 能力未在仓库落地**：README 的徽章与文案提到 MCP，但仓库没有 MCP 服务端、工具定义或调用代码；实际可复用的是组件提示词与 `registry.json`，材料未说明 MCP 的实现计划。
- **契约校验偏弱**：`build.cjs` 只检查标签出现、源码语法与提示词组件名；`props`、`events`、默认值与真实行为的一致性依赖人工与浏览器测试，材料未提供自动对账。
- **浏览器测试不在默认 CI**：`test-gallery.cjs` 的 `--browser` 路径覆盖交互、下载与移动端布局，但 CI 只运行静态检查与 `server-test.cjs`；本次在 Node 26.15.1 上运行静态检查与 `server-test.cjs` 通过，浏览器路径未在本次执行。
- **设计总览覆盖 94 个组件**：`boards/manifest.json` 收录 94 个组件，比 Gallery 的 102 个少 8 个（`drift-voice`、`glass-star`、`contour-globe`、`laser-grid`、`matrix-wave`、`pearl-shell`、`pixel-garden`、`ribbon-vortex`）；测试只断言设计清单是注册表的子集，不要求全覆盖。
- **托管 Worker 不同步收藏**：`hosting/build.mjs` 只提供页面与 `/api/mose-identity`，没有 `/api/me` 与 `/api/library`；平台路径只适合只读展示与身份提示。
- **服务端能力边界**：邮箱注册不发送验证邮件，也没有密码重置；不同登录方式不合并账户；没有数据库迁移框架；内存限流只在单进程内有效。
- **安全加固空间**：服务端设置了 `nosniff`、`SAMEORIGIN`、同源 Referrer 与 CORP，但没有 `Content-Security-Policy`；单文件 Studio 内联脚本与样式较多，若增加 CSP 需要为内联块设计 nonce 或 hash。
- **规模与性能**：离线页面把 102 个组件的源码、缩略图与素材内联，体积约 8.9 MB；全量构建没有增量缓存。若组件数量继续增长，可考虑在线版为默认、离线包按分组裁剪。

::success[把“元数据契约、构建期 fail fast、客户端版本闸门、身份命名空间隔离”四件事拆开实现，再按需组合，就能用很小的工作量复刻 Mose 的核心体验]

## 参考来源

### 相关高星 GitHub 仓库

- [lit/lit](https://github.com/lit/lit)：Lit 是 Web Components 的基础类库，提供响应式属性与声明式模板；对照 Mose 的手写生命周期与零依赖分发，可以理解何时值得引入基类。
- [shadcn-ui/ui](https://github.com/shadcn-ui/ui)：shadcn/ui 采用“代码注册表 + 复制/安装到项目”的分发方式；对照 Mose 的 `registry.json` 与 ZIP 分发，可以比较两种组件分发模型的边界。

### 相关深度文章与官方资料

- [MDN: ShadowRoot](https://developer.mozilla.org/en-US/docs/Web/API/ShadowRoot)：解释开放与封闭 Shadow Root 的可访问性差异，帮助理解 Studio 为何依赖 `mode: 'open'` 查询组件内部表面。
- [MDN: Event.composed](https://developer.mozilla.org/en-US/docs/Web/API/Event/composed)：说明事件如何穿过 Shadow DOM 边界，以及 `bubbles` 与 `composed` 同时为真才是冒泡到宿主的必要条件。
- [Node.js SQLite 文档](https://nodejs.org/api/sqlite.html)：说明 `node:sqlite` 的同步 API、预处理语句与类型映射，帮助理解 `server.cjs` 不引入 ORM 的取舍与 Node 版本要求。
- [shadcn/ui Registry 文档](https://ui.shadcn.com/docs/registry)：介绍代码注册表的组织方式与消费流程，可与 Mose 的 `registry.json`、`components/<slug>/` 目录和提示词手册对照。
- [Google OpenID Connect 文档](https://developers.google.com/identity/openid-connect/openid-connect)：列出授权码流程、`state`、`nonce`、PKCE 与 ID Token 校验要求，帮助核对 `googleCallback()` 的校验项。
- [Twilio Verify 文档](https://www.twilio.com/docs/verify/api/verification)：说明 `Verifications` 与 `VerificationCheck` 的请求字段、状态与 SID 格式，帮助理解短信挑战的发起、校验与限流边界。
