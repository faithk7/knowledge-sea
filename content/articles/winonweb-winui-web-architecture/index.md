---
slug: winonweb-winui-web-architecture
title: WinOnWeb 源码导读：把 WinUI 3 变成令牌、Web Components 与生成式框架包装
summary: 沿着一个 Windows 11 设置页用例，拆解 WinOnWeb 如何用构建期令牌、单一宿主契约、顶层浮层生命周期与元素清单生成，把 WinUI 3 控件带到 React、Vue 与原生 HTML。
topics:
- open-source
tags:
- architecture
- ui
- sdk
- react
- typescript
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/winuihub/winonweb
  references: []
  generated_at: 2026-12-24T09:16:44.670Z
---

## 核心结论

- WinOnWeb 用四层分工：**设计令牌**负责数值，Lit **自定义元素**负责行为，清单驱动的生成器负责 React 与 Vue 绑定，Gallery 与 CDN 负责交付。

- 数值来自 WinAppSDK WinUI 2.3.9 的资源快照与手写令牌定义；当前构建输出 228 个令牌，其中 140 个颜色、123 个带主题值、120 个带高对比度映射。==令牌引用在构建期校验，CSS 输出保留变量引用==。

- 每个 `win-*` 控件只有一个可聚焦宿主；ARIA、状态与表单参与通过 **ElementInternals** 和平台表单机制承载，而不是在 light DOM 上散布属性。

- 浮层、对话框和列表动效都把取消、焦点归还与失效动画当作协议处理；==新的变更必须先让旧动画或旧关闭流程失效==。

- React 与 Vue 包装由 `custom-elements.json` 生成：39 个入口文件、57 个自定义元素、97 个事件处理器，无需逐个手写。==清单、生成物与检查脚本必须一起提交==。

## 背景

WinOnWeb 面向的是一类很具体的约束：Electron、Tauri 或 WebView2 应用要在 Windows 11 上拥有原生观感，同一个设置页还要能在浏览器里做原型，并让设计稿顺利交给编码代理或原生 WinUI 开发者。

它选择复刻 Windows 原生控件，而不是 Microsoft 365 的 Web 风格；后者可以直接使用 Fluent UI。仓库把每条约束都落成了可检查的结构。

| 约束 | 设计后果 |
| --- | --- |
| 颜色、尺寸、动效与 WinUI 对齐 | 构建期从 WinUI 资源快照生成令牌，浏览器只读 CSS 变量 |
| React、Vue、Angular 与纯 HTML 都要能用 | 交互实现在 Lit 自定义元素里，框架层由清单生成 |
| 运行时依赖越少越好 | 组件运行时只依赖 Lit 3 与令牌包，样式用原生 CSS |
| 需要浅色、深色、高对比度与任意强调色 | 令牌同时携带两套主题值、系统色映射与作用域重算 |
| 键盘、焦点、表单行为也要对齐 | 共享 `WinElement`、`WinButtonBase`、`WinFlyoutBase` 等基类，并在三种浏览器内核上测试 |
| 原型要能成为原生 WinUI 的说明书 | 保持 XAML 命名邻近性，并导出元素清单供工具与编码代理读取 |

## 系统全景

设想一个 Windows 11 设置页：用户切换 Wi-Fi 开关，页面显示保存成功的 InfoBar，再弹出 ContentDialog 确认重启。它要跟随系统深浅色，能在 React 与 Vue 中受控使用，还要在 Electron、Tauri 与普通浏览器里保持同样的键盘行为和表单语义。

### 系统组件图

读图目标：先分清哪些工作发生在构建时，哪些角色在浏览器里运行。

```mermaid
flowchart TD
    accTitle: 构建时与运行时的系统分层
    subgraph BUILD[构建时]
        TOK[令牌构建]:::async
        COMP[控件构建]:::async
        WRAPGEN[包装生成]:::async
    end
    subgraph RUN[运行时]
        APP([应用页面]):::entry
        WRAP[框架包装]:::core
        ELEM[控件基础层]:::core
        CSS[(令牌样式)]:::store
    end
    TOK --> CSS
    COMP --> ELEM
    COMP --> WRAPGEN
    WRAPGEN --> WRAP
    APP --> WRAP
    APP --> ELEM
    WRAP --> ELEM
    ELEM --> CSS
```

构建发生在 Node 进程，运行时全部位于浏览器或 WebView 的渲染进程，没有外部服务调用。三个构建器与四个运行时角色各司其职：令牌构建只产出样式与数据，控件构建产出带基础层的元素代码，包装生成读取元素清单后产出框架绑定。应用只接触框架包装或控件元素，从不直接读取 WinUI 源值；控件通过继承的 CSS 变量获得外观。

```text
winonweb/
├─ packages/tokens/        WinUI 快照、令牌定义、CSS/JS/JSON 发射器与主题助手
├─ packages/components/    Lit 控件、base 基类、测试与规范化后的 custom-elements.json
├─ packages/react/         由清单生成的 React 包装与运行时桥接 control.js
├─ packages/vue/           由清单生成的 Vue 包装与 v-model 桥接 control.js
├─ gallery/                覆盖全部控件的示例站、API 表与设计页
├─ scripts/                跨包生成器、一致性校验与发布脚本
├─ cdn/ 与 site/           CDN 与项目主页的部署配置
└─ plugins/                面向编码代理的 winui-prototype 插件
```

### 组件职责与源码映射

| 子系统 | 组件 | 主要功能 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 设计令牌 | 令牌定义与来源快照 | 把 WinUI 资源与派生定义成带类型的令牌对象 | 令牌构建 | WinUI 快照与定义 → 令牌对象数组 | 无运行时状态 | `packages/tokens/src/tokens/`、`src/winui/snapshot.mjs` |
| 设计令牌 | 构建模型与多目标发射 | 校验引用、解析主题并生成三类产物 | 包构建脚本 | 令牌数组 → CSS、JS 引用表、DTCG JSON | 构建产物只读 | `packages/tokens/scripts/lib/model.mjs`、`scripts/emit/css.mjs` |
| 设计令牌 | 运行时主题与强调色 | 持久化主题选择、派生并写入七级强调色 | 应用与设置页 | 主题名、hex → 根属性、localStorage、七个变量 | 根元素属性与 localStorage | `packages/tokens/src/js/theme.mjs`、`accent.mjs` |
| 基础宿主 | WinElement 与 WinFormElement | 提供可聚焦宿主、ARIA、自定义状态与表单参与 | 所有 `win-*` 控件 | 属性、禁用、表单 → 可聚焦宿主、ARIA 与表单值 | 宿主 DOM、`ElementInternals` | `packages/components/src/base/win-element.ts` |
| 基础宿主 | WinButtonBase 激活契约 | 统一鼠标、空格与回车的激活和取消顺序 | Button、CheckBox、ToggleSwitch 等 | 鼠标与键盘 → `click` 事件与可选默认动作 | `#keyPressed` 与自定义状态 | `packages/components/src/base/button-base.ts` |
| 基础宿主 | WinFlyoutBase 浮层生命周期 | 管理顶层浮层的展示、放置、轻量关闭与焦点归还 | Flyout、MenuFlyout、TeachingTip 等 | 锚点、坐标、placement → 顶层浮层与 `open`/`close` | `#shown`、`#target`、`#restoreFocus` | `packages/components/src/base/flyout-base.ts` |
| 控件实现 | ListView 与 ListMotion | 在行增删重排时计算并播放过渡动效 | 页面对列表的增删改 | 行集合变化 → 平移、离场与入场动画 | `#before`、`#joined`、动画列表 | `packages/components/src/list-view/list-motion.ts`、`win-list-view.ts` |
| 控件实现 | 共享基类与控件族 | 为文本、选择、展开、按钮家族复用交互与生命周期 | 39 个入口文件 | 家族语义 → 具体控件 | 各控件自身状态 | `packages/components/src/base/picker-base.ts`、`expander-base.ts`、`selector-base.ts` |
| 绑定与交付 | 清单驱动的 React 与 Vue 包装 | 从清单生成属性、事件、插槽与 `v-model` 绑定 | 应用模板 | `custom-elements.json` → 组件、属性与类型 | 包装内部的 `before` 与监听器 | `scripts/lib/controls.mjs`、`packages/react/src/control.js`、`packages/vue/src/control.js` |
| 绑定与交付 | 元素清单、校验与交付 | 生成清单、校验注册一致性并发布示例站与 CDN | CI、示例站与 CDN 构建 | 源码与 JSDoc → 清单、检查结果、静态站点 | 构建产物 | `packages/components/custom-elements.json`、`scripts/check-controls.mjs`、`gallery/src/main.ts` |

### 职责边界为何这样切

| 若合并的边界 | 直接好处 | 会失去的保证 | WinOnWeb 的选择 |
| --- | --- | --- | --- |
| 令牌构建与运行时 | 少一个包 | 无法在保留原值的前提下按子树覆盖，也无法离线生成 DTCG 产物 | 构建期解析，运行时只改变量 |
| 控件与框架包装 | 少一层生成物 | 每个框架手写一套属性与事件桥接，行为容易漂移 | 元素承载行为，包装只做桥接 |
| 控件与元素清单 | 少一个构建步骤 | API 表、类型与示例站无法同源，新增控件容易漏注册 | 清单作为接口单一来源，并在 CI 校验 |

::principle[把数值、行为与绑定分开，各自只保留一个真相来源，再用清单把它们连接起来。]

### 子系统：设计令牌

`packages/tokens` 是唯一持有 WinUI 数值的包，其他包只消费 `--win-*` 变量。它由定义、构建发射与运行时助手三个组件组成。

#### 组件：令牌定义与来源快照

**用途与边界**：把 WinUI 资源与派生关系整理成带来源的令牌数据；不生成 CSS，也不在运行时读取 WinUI 文件。

读图目标：看清 WinUI 数值如何先进入快照，再变成令牌定义，而不是散落在组件样式中。

```mermaid
flowchart TD
    accTitle: 令牌定义如何从 WinUI 快照生成
    SNAP[(WinUI 快照)]:::store --> COLOR[主题色与强调色]:::core
    SNAP --> METRIC[尺寸与动效]:::core
    COLOR --> DEFS[令牌定义对象]:::core
    METRIC --> DEFS
    DEFS --> BUILD[[令牌构建]]:::async
    BUILD --> DIST[(CSS 与 JSON)]:::store
```

`snapshot.mjs` 由 `scripts/sync-winui.mjs` 生成，文件头注明来源为 WinAppSDK WinUI 2.3.9 的 `generic.xaml`；颜色保留 `#AARRGGBB` 与高对比度系统色键，度量保留原始字符串。`define.mjs` 只做命名转换与读取，例如 `kebab`、`ref`、`metric`、`thickness`、`duration`；缺失度量会直接抛出错误，避免静默生成错误尺寸。

```js
// packages/tokens/src/tokens/color.mjs —— 主题色令牌定义（节选，注释为讲解补充）
const themeColors = Object.entries(colors).map(([key, c]) => ({
  name: kebab(key),                 // WinUI 键名直接转成 kebab-case 令牌名
  type: 'color',
  light: argbToHex(c.light),        // #AARRGGBB 转成 CSS 的 #RRGGBBAA
  dark: argbToHex(c.dark),
  hc: hcFor(key, c.hc),             // 高对比度颜色来自系统色，而不是主题色
  winui: key,                       // 保留资源键，方便审查与回溯到 WinUI
}));
const accentPalette = ACCENT_STEPS.map(([step, name, winui]) => ({
  name, group: ['color', 'accent'], type: 'color', value: DEFAULT_ACCENT[step], winui,
}));
```

- 触发：同步脚本重新生成快照；`npm run build -w @winonweb/tokens` 读取定义。

- 输入：WinUI 资源键、Light 与 Dark 值、HighContrast 系统色键、度量字符串。

- 输出：纯对象数组，不含 CSS 与运行时副作用。

- 边界：仓库不包含外部 `ref/winui3` 参考库，构建只读已提交的快照。

**设计与实践（组件）**

| 核心设计 | 必须保持的不变量 | 防止的故障 | 可迁移实践 |
| --- | --- | --- | --- |
| 令牌是带来源的纯数据，构建器与发射器都不认识 WinUI 文件格式。 | 每个令牌都有名称、分组、类型与主题值或派生引用，并尽量保留来源键。 | 组件里出现无法回溯的字面色值，或缺少深色值直到运行时才暴露。 | 条件是需要对齐外部设计系统；代价是维护快照生成器；更简单的替代是手写一张语义变量表；最小契约是名称、类型、分组、主题值、来源；边界测试是删除快照中的一个度量后构建应失败。 |

#### 组件：构建模型与多目标发射

**用途与边界**：校验令牌模型，并把同一份模型发射成 CSS、JS 与 DTCG JSON；不包含运行时逻辑，也不决定组件如何使用变量。

读图目标：一个令牌模型如何同时产出浏览器样式、类型引用与设计工具格式。

```mermaid
flowchart TD
    accTitle: 一个令牌模型如何生成三类产物
    DEFS[/令牌定义数组/]:::entry --> MODEL[校验并解析引用]:::core
    MODEL -->|有错| FAIL[构建失败并列出问题]:::danger
    MODEL --> CSS[CSS 变量与主题]:::ok
    MODEL --> JS[JS 引用表与类型]:::ok
    MODEL --> JSON[DTCG JSON]:::ok
```

`createModel()` 在一次遍历中检查名称、类型、主题双值、引用是否存在，并在构建期把每个令牌解析一次以暴露引用环。三个发射器共享同一个模型：CSS 生成 `--win-*` 变量，JS 生成带类型的 `cssVars` 引用，DTCG JSON 供外部设计工具消费。2026 年 12 月的快照输出 228 个令牌，其中 140 个颜色、123 个带主题值、120 个带高对比度映射。

```js
// packages/tokens/scripts/emit/css.mjs —— 主题与派生令牌声明（节选，注释为讲解补充）
const modern = (t) => {
  if (!t.themed) return decl(t, v(t, t.value));
  const l = v(t, t.light); // 浅色值
  const d = v(t, t.dark);  // 深色值
  // 两个主题取值相同就不包 light-dark，减少变量体积
  return decl(t, l === d ? l : `light-dark(${l}, ${d})`);
};
// 派生令牌在 :root 与作用域选择器上重新声明
rule(`:root,\n  ${scope}`, derived.filter(constant), modern);
rule(`:root,\n  ${anyTheme},\n  ${scope}`, derived.filter(follows), modern);
```

- 入口是 `npm run build -w @winonweb/tokens`，内部调用 `scripts/build.mjs`。

- 校验失败时集中抛错，消息包含令牌名与原因；引用环会打印完整路径。

- 产物写入 `dist/css`、`dist/js` 与 `dist/json`，发布前由脚本删除旧目录。

**设计与实践（组件）**

| 核心设计 | 必须保持的不变量 | 防止的故障 | 可迁移实践 |
| --- | --- | --- | --- |
| 一个经过校验的模型同时供给 CSS、JS 与 DTCG JSON 三个发射器。 | ==引用必须可解析且无环==；主题色同时有 light 与 dark；构建期暴露所有校验问题。 | 运行时才发现拼错的令牌名或循环引用，导致部分变量失效。 | 条件是产物要同时服务浏览器、类型系统与设计工具；代价是构建步骤与额外产物；替代是只生成一份 CSS；契约是构建失败即阻断发布并给出令牌名与原因；边界测试是添加 `a -> b -> a` 的引用后构建失败并打印环路。 |

#### 组件：运行时主题与强调色

**用途与边界**：提供显式的主题选择、持久化与子树强调色；默认跟随系统时不需要调用这些函数。

读图目标：默认跟随系统时什么都不用做，只有用户明确选择时才写属性与存储。

```mermaid
sequenceDiagram
    accTitle: 用户选择主题后发生了什么
    participant P as 设置页
    participant T as theme.mjs
    participant R as 根元素
    participant L as localStorage
    P->>T: applyTheme dark
    T->>R: 写入 data-win-theme
    T->>L: 保存选择
    R-->>P: 令牌随 color-scheme 切换
    Note over T,L: 存储不可用时只保留本次选择
```

`theme.mjs` 不参与默认主题：令牌的 `color-scheme` 已经跟随系统。只有用户明确选择时，`applyTheme` 才在根元素写入 `data-win-theme` 并把选择存入 `localStorage`；`themeScript` 生成一段内联脚本，在首次绘制前恢复选择以减少闪烁。存储不可访问时，选择只在本次页面生命周期内生效。

```mermaid
flowchart TD
    accTitle: 任意强调色如何派生七级色阶
    HEX[/输入十六进制颜色/]:::entry --> OKLCH[转换到 OKLCH]:::core
    OKLCH --> CAL[按默认蓝校准步进]:::core
    CAL --> PAL[生成七级调色板]:::core
    PAL --> VARS[写入七个变量]:::core
    VARS --> SCOPE[子树重算派生令牌]:::ok
```

`applyAccent` 把输入颜色转换到 OKLCH，再按 Windows 默认蓝校准出的亮度、色度与色相偏移生成七级色阶。源码注释明确说明这不是 Windows 私有算法的复刻；它先让默认蓝还原真实调色板，再把相同关系用于其他色相。七个值写到目标元素的 `--win-accent-*`，非根元素还会加上 `data-win-scope`，让派生令牌在子树内重算。

```js
// packages/tokens/src/js/accent.mjs —— 把强调色写到页面或子树（节选，注释为讲解补充）
export function applyAccent(accent, { target = document.documentElement, prefix = 'win' } = {}) {
  const palette = typeof accent === 'string' ? accentPalette(accent) : accent; // 也可直接传七级调色板
  for (const [step, prop] of Object.entries(PROPS)) {
    if (palette[step]) target.style.setProperty(`--${prefix}-${prop}`, palette[step]);
  }
  // 非根元素加上作用域标记，派生令牌才会在这里重新从七个原语算起
  if (target !== target.ownerDocument.documentElement) target.setAttribute(`data-${prefix}-scope`, '');
  return palette;
}
```

- 读取与监听：`savedTheme()`、`actualTheme()` 与 `onThemeChange()` 提供当前值和变更通知。

- 可逆性：`clearAccent({ target })` 移除七个变量与作用域标记，子树重新继承外部强调色。

- 兼容边界：`systemAccentColor()` 依赖 CSS `AccentColor` 系统色；Chromium 可能因隐私隐藏它，此时返回 `null`，调用方应回退到默认或用户配置。

**设计与实践（组件）**

| 核心设计 | 必须保持的不变量 | 防止的故障 | 可迁移实践 |
| --- | --- | --- | --- |
| 默认跟随系统，显式选择才写属性；强调色在运行时派生七级色阶并限作用域生效。 | 主题选择要能持久化且可清除；非根作用域的强调色不得污染外部；存储异常不阻断渲染。 | 首屏主题闪烁、强调色覆盖整个页面，或浏览器不暴露 `AccentColor` 时取到错误色值。 | 条件是产品提供主题设置或品牌换肤；代价是处理作用域与持久化；替代是只支持跟随系统；契约是主题与强调色都留下可逆状态；边界测试是在子树调用 `applyAccent`，验证子树派生令牌变化而根不变，`clearAccent` 后恢复。 |

**设计与实践（子系统：设计令牌）**

| 分工 | 共同保证 | 体现的设计理念 | 可迁移实践 |
| --- | --- | --- | --- |
| 定义组件产出数据，构建组件校验并发射，运行时助手只改 CSS 变量与少量属性。 | 浏览器只读取 `--win-*`，所有数值都能追到快照或派生关系；主题、强调色与高对比度不互相覆盖。 | 把数值与解析留在构建期，把可覆盖性与用户状态留在运行时。 | 条件是多主题或换肤；代价是多一层构建；替代是单主题静态 CSS；契约是运行时只写变量不写色值；边界测试是子树覆盖一个原色后检查派生令牌是否重算。 |

### 子系统：基础宿主层

控件不直接继承 LitElement，而是从两个基类出发：`WinElement` 管宿主与无障碍，`WinFormElement` 管表单与禁用。按钮与浮层再把激活和顶层生命周期收敛成可复用基类。

#### 组件：WinElement 与 WinFormElement

**用途与边界**：定义所有控件的宿主契约，包括焦点、ARIA、自定义状态与表单参与；不实现具体控件的业务语义。

读图目标：确认继承链与持有关系，并分清哪些约束由类型、平台或运行时分别保证。

```mermaid
classDiagram
    accTitle: 宿主基类与平台接口之间的关系
    class WinElement {
        internals
        customStates
        setState(name, on)
    }
    class WinFormElement {
        disabled
        name
        isDisabled
        syncFocusability()
    }
    class WinButtonBase {
        activate(e)
        afterClick(e, action)
    }
    class WinFlyoutBase {
        open
        showAt(anchor, options)
    }
    class ElementInternals {
        form
        states
        ariaDisabled
    }
    class CustomStateSet
    WinElement <|-- WinFormElement
    WinFormElement <|-- WinButtonBase
    WinElement <|-- WinFlyoutBase
    WinElement *-- ElementInternals : 构造时创建
    WinElement ..> CustomStateSet : 长期持有
```

`WinElement` 在构造时调用 `attachInternals()`，把宿主的角色、状态与名称放进 `ElementInternals`，而不是在 light DOM 上散布 `aria-*` 属性；宿主本身就是焦点元素。`WinFormElement` 再打开 `formAssociated`，让 `disabled`、`name`、`:disabled`、`FormData` 与祖先 `<fieldset disabled>` 交给平台处理。`WinButtonBase` 继承表单基类，`WinFlyoutBase` 只继承 `WinElement`，因为浮层不需要表单值语义。

- 类型保证：`disabled`、`name` 的声明与继承关系由 TypeScript 检查。

- 平台保证：`formAssociated`、`:disabled`、`FormData`、`<label for>` 与 `<fieldset disabled>` 由浏览器处理。

- 运行时检查：`delegatesFocus`、`isConnected`、`isDisabled`、`isTabStop` 与 `shadowRootOptions` 会随 DOM 和配置变化。

```ts
// packages/components/src/base/win-element.ts —— 宿主状态与表单焦点（节选，注释为讲解补充）
export class WinElement extends LitElement {
  constructor() {
    super();
    this.internals = this.attachInternals(); // 角色与 ARIA 状态挂到宿主，不在 light DOM 上重复
    // WebKit 会回收临时取出的包装对象，导致 has() 与 :state() 不一致，因此长期持有
    this.customStates = this.internals.states as CustomStateSet | undefined;
  }
}

export class WinFormElement extends WinElement {
  static formAssociated = true; // 平台据此把元素纳入 form、validity 与 FormData
  protected syncFocusability(): void {
    const disabled = this.isDisabled; // 直接 disabled 或祖先 fieldset 禁用
    this.internals.ariaDisabled = disabled ? 'true' : null;
    // 委托焦点的控件由内部 input 当 Tab 停靠点，宿主不能再抢 tabindex
    if ((this.constructor as typeof LitElement).shadowRootOptions.delegatesFocus) return;
    if (disabled) { this.removeAttribute('tabindex'); if (this.matches(':focus')) this.blur(); }
    else this.setAttribute('tabindex', this.#authorTabIndex ?? (this.isTabStop ? '0' : '-1'));
  }
}
```

**设计与实践（组件）**

| 核心设计 | 必须保持的不变量 | 防止的故障 | 可迁移实践 |
| --- | --- | --- | --- |
| 宿主是唯一的可聚焦无障碍节点，表单与禁用语义交给平台，控件内部只补焦点与命名转交。 | ==禁用控件不可聚焦、不进入 FormData、不响应点击==；委托焦点时页面设置的名称必须转交内部元素。 | 读屏出现重复节点或丢标签；禁用控件仍能被点击激活；祖先 fieldset 禁用失效。 | 条件是需要原生表单语义的自定义控件；代价是依赖 ElementInternals 与平台差异测试；替代是只用内部原生 input；契约是一个控件对应一个语义节点，并支持 reset、validity 与 labels；边界测试是在 `<fieldset disabled>` 内放多个控件，验证无 tabindex、点击无事件、提交不含字段。 |

#### 组件：WinButtonBase 激活契约

**用途与边界**：统一可点击控件的鼠标与键盘激活、取消顺序；切换、提交或导航的具体动作留给子类。

读图目标：键盘按下与释放如何汇入同一次点击，取消又发生在哪一步。

```mermaid
sequenceDiagram
    accTitle: 键盘激活如何只产生一次点击
    participant U as 用户
    participant B as 按钮宿主
    participant L as 页面监听器
    U->>B: 按下空格
    B->>B: 标记 pressed 状态
    U->>B: 释放空格
    B->>B: 清除状态并调用 click
    B->>L: 派发 click 事件
    alt 监听器取消
        L-->>B: preventDefault
        B->>B: 不执行默认动作
    else 未取消
        L-->>B: 传播结束
        Note over B: 下一任务执行 afterClick
        B->>B: 执行默认动作
    end
```

`WinButtonBase` 只把 `keydown` 当作 pressed 状态的开始，把 `keyup` 当作点击提交；它调用宿主自身的 `click()`，因此鼠标、空格与回车都汇入同一个 `click` 事件。切换型控件在 `activate()` 中同步改变状态，监听器读到的就是新值；提交、导航这类默认动作放进 `afterClick()`，推迟到下一任务执行，从而给页面 `preventDefault()` 的机会。

```ts
// packages/components/src/base/button-base.ts —— 键盘激活与默认动作（节选，注释为讲解补充）
protected afterClick(e: MouseEvent, action: () => void): void {
  setTimeout(() => {
    // 只有整轮 click 派发结束且无人取消时才执行默认动作
    if (!e.defaultPrevented && !this.isDisabled) action();
  });
}
#onKeyDown = (e: KeyboardEvent): void => {
  // 只处理宿主自己的按键；嵌套菜单里的空格不能触发外层按钮
  if (e.target !== this || this.isDisabled || e.altKey || e.ctrlKey || e.metaKey) return;
  const key = e.key === ' ' ? 'Space' : e.key === 'Enter' ? 'Enter' : null;
  if (!key) return;
  e.preventDefault();
  if (e.repeat) return; // 长按不重复激活
  this.#keyPressed = key;
  this.setState('pressed', true);
};
```

| 用法 | 触发与入口 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| 普通动作按钮 | 鼠标点击、空格或回车 → `activate()` | 点击事件、禁用状态 | 派发 `click`；子类在 `activate` 中执行动作 |
| 切换按钮与开关 | 点击后同步切换状态再派发 `click` | 初始 `checked` | 监听器可读到新的 `checked`，随后才收到 `click` |
| 默认动作 | `afterClick()` 包裹的动作 | 监听器是否调用 `preventDefault()` | 下一任务执行；被取消或处于禁用时不执行 |

**设计与实践（组件）**

| 核心设计 | 必须保持的不变量 | 防止的故障 | 可迁移实践 |
| --- | --- | --- | --- |
| 键盘只负责 pressed 状态，click 统一提交，默认动作推迟到整轮派发之后。 | ==一次激活只产生一次 click，且只能被尚未结束的监听器取消==；嵌套子控件的按键不得激活外层。 | 空格在嵌套菜单里同时触发两层按钮；监听器读到切换前的旧值；`preventDefault()` 无效。 | 条件是有多种激活路径的复合控件；代价是一次 `setTimeout` 延迟默认动作；替代是直接监听 `click`；契约是状态切换同步、默认动作可取消、按键仅在宿主自身处理；边界测试是在祖先监听器调用 `preventDefault()`，验证没有提交或导航，再验证嵌套按钮按空格不触发外层。 |

#### 组件：WinFlyoutBase 浮层生命周期

**用途与边界**：管理顶层浮层的展示、放置、轻量关闭与焦点去向；子类只决定内容、语义与键盘动作。

读图目标：一次点外关闭如何避免同一次点击把浮层重新打开，焦点又由谁保管。

```mermaid
sequenceDiagram
    accTitle: 浮层打开、点外关闭与焦点归还
    participant U as 用户
    participant A as 锚点
    participant F as 浮层
    participant D as 文档
    U->>A: 点击锚点
    A->>F: showAt
    F->>F: 记录焦点并展示顶层
    F->>D: 监听外部按下与滚动
    U->>D: 点击浮层外部
    D->>F: 捕获 pointerdown
    F->>F: 记录被点锚点并隐藏
    F->>D: 焦点仍在内部才归还
    D-->>F: 同一次点击落到锚点
    F->>F: showAt 忽略这一次
```

打开时，基类先记住最内层聚焦元素，再用 `showPopover()` 把 `.popup` 放进顶层，随后按锚点矩形或坐标定位，并在 `place()` 中按需要翻转方向。点外按下、Escape、焦点离开、锚点随滚动移动、窗口尺寸变化或失焦都会关闭它。关闭时，只有焦点原本在浮层内才把焦点还给打开前的元素；点击锚点关闭时，`#dismissedBy` 会吞掉同一次点击触发的重新打开。

```ts
// packages/components/src/base/flyout-base.ts —— 打开与关闭时的焦点交接（节选，注释为讲解补充）
#show(): void {
  const active = focusPath()[0];
  this.#restoreFocus = active instanceof HTMLElement ? active : null; // 记住最内层焦点
  if (supportsPopover && !popup.matches(':popover-open')) popup.showPopover();
  popup.style.left = '0px';
  popup.style.top = '0px'; // 先在原点量出尺寸，再定位，避免靠边时提前换行
  this.reposition();
  document.addEventListener('pointerdown', this.#onOutsidePointerDown, true);
  document.addEventListener('scroll', this.#onScroll, true);
  window.addEventListener('resize', this.#onViewportChange);
}

#hide(): void {
  // 必须在隐藏前判断：display:none 之后已经无法可靠判断焦点是否在内部
  const focusInside = focusPath().includes(this);
  if (popup && supportsPopover && popup.matches(':popover-open')) popup.hidePopover();
  if (focusInside && this.#restoreFocus?.isConnected) this.#restoreFocus.focus({ preventScroll: true });
  this.#restoreFocus = null;
  this.#target = null;
}
```

| 用法 | 触发条件 | 输入 | 输出与副作用 |
| --- | --- | --- | --- |
| 点击打开 | `trigger="click"`，点击 `anchor` 指定的元素 | 锚点 id、`placement` | 顶层浮层；锚点写入 `aria-haspopup` 与 `aria-expanded` |
| 右键菜单 | `trigger="contextmenu"` | 指针坐标或键盘焦点 | 指针模式按坐标打开，键盘模式靠 `bottom-start` |
| 脚本打开 | `flyout.showAt(anchor, { x, y, placement })` | 元素或坐标 | 立即打开或重定位；派发 `open` |
| 关闭 | 点外按下、Escape、失焦、滚动位移、视口变化、`hide()` | 焦点位置与是否移动 | 顶层关闭；必要时归还焦点；派发 `close` |

**设计与实践（组件）**

| 核心设计 | 必须保持的不变量 | 防止的故障 | 可迁移实践 |
| --- | --- | --- | --- |
| 顶层展示、焦点快照、输入方式判断与点外关闭集中在一个基类，子类只实现放置与键盘钩子。 | ==打开前焦点只在关闭时仍在浮层内才归还==；同一次点外按下触发的 click 不得重开浮层。 | 点锚点关闭后立刻又打开；焦点被错误拉回；滚动后浮层与锚点分离。 | 条件是锚定浮层、菜单或提示；代价是依赖 Popover 与全局监听器的清理；替代是原生 `<details>` 或受控弹出组件；契约是关闭时释放所有全局监听器并可复现焦点去向；边界测试是打开后点击锚点一次，验证关闭且不重开，再点一次才打开；Escape 后焦点回到原元素。 |

**设计与实践（子系统：基础宿主层）**

| 分工 | 共同保证 | 体现的设计理念 | 可迁移实践 |
| --- | --- | --- | --- |
| WinElement 管宿主与 ARIA，WinFormElement 管表单与禁用，WinButtonBase 管激活，WinFlyoutBase 管顶层生命周期。 | 所有控件的焦点、禁用、取消与事件顺序一致；子类只补业务语义。 | 平台能力优先，运行时只补平台不提供的部分；交叉行为放进基类而不是复制。 | 条件是一组控件共享键盘或表单规则；代价是基类成为关键路径；替代是给每个控件复制一小段逻辑；契约是基类只通过受保护钩子与子类通信；边界测试是把按钮放进禁用 fieldset 并嵌套菜单，验证不可聚焦、不可激活，且内部菜单按键不冒泡激活。 |

### 子系统：控件实现层

控件层在共享基类之上实现具体语义。最值得细读的是列表动效与家族基类，因为它们把“状态变化到 DOM 变化再到视觉过渡”拆成了可测试的边界。

#### 组件：ListView 与 ListMotion

**用途与边界**：在行集合变化后播放增删与重排过渡；不负责数据渲染、分页或虚拟化。

读图目标：一次行集合变化后，哪些动画会播放、什么时候跳过，以及旧动画何时失效。

```mermaid
flowchart TD
    accTitle: 列表行变化后是否播放动效
    CHG([行集合变化]):::entry --> SNAP[记录变更前快照]:::core
    SNAP --> JOIN{同一帧内已有变更}:::core
    JOIN -->|是| MERGE[沿用首帧快照]:::core
    JOIN -->|否| BASE[以当前快照为基准]:::core
    MERGE --> PLAY{最近一秒内有变更}:::core
    BASE --> PLAY
    PLAY -->|是| SKIP[直接落位不播放]:::warn
    PLAY -->|否| ANIM[播放移动与增删动画]:::ok
```

`ListView` 把行作为 light DOM 槽位接收，在 `updated()` 里调用 `ListMotion.update()`。`ListMotion` 保存上一轮稳定后的行位置，与新一轮位置对比；同一帧内的多次变更沿用第一份基准快照，距上次变化不足 1 秒时直接落位。被删除的行由宿主复制一份放进 `win-leaving` 槽位，淡出后再移除，因此页面可以立即把原行拿走。

```ts
// packages/components/src/list-view/list-motion.ts —— ListMotion.update（节选，注释为讲解补充）
const now = performance.now();
if (!this.#joined) {
  this.#previous = this.#changed;
  this.#changed = now;
  this.#joined = this.#before; // 同一帧的多次变更共享一份变更前快照
  requestAnimationFrame(() => (this.#joined = null));
}
const before = this.#joined; // 此时必有基准：本轮或上一轮快照
this.#stop(); // 新变更先取消上一轮动画，避免旧动画把行拉回旧位置
this.#before = this.#take();
if (animate && now - this.#previous >= FAST && !still() && typeof this.host.holder.animate === 'function') {
  this.#play(before, this.#before);
}
```

- 成功输出：仍存在的行平移，新行延迟淡入并从 0.9 倍放大到 1，离场副本缩小淡出；最终 DOM 只保留真实行。

- 边界：`prefers-reduced-motion` 或页面隐藏时不动画；列表初次填满或整体替换时跳过；上次变化不足 1 秒时直接落位。

- 限制：ListView 不做虚拟化，所有项目都在页面里；README 明确说明很长的列表会变慢。

**设计与实践（组件）**

| 核心设计 | 必须保持的不变量 | 防止的故障 | 可迁移实践 |
| --- | --- | --- | --- |
| 用变更前后快照计算位移，再用 Web Animations 播放；离场用副本，真实 DOM 立即更新。 | ==变更前快照必须来自稳定布局；新变更必须先取消旧动画==；同帧内多次变更共享一份基准。 | 连续更新时旧动画把行拉回旧位置；快速增删出现闪烁；用户偏好减少动效时仍播放。 | 条件是列表有增删或重排且行数可控；代价是布局测量与离场副本；替代是只用 CSS 过渡处理颜色和位移；契约是动画结束后才提交新快照，并且隐藏或减少动效时直接落位；边界测试是在一帧内连续两次增删，验证最终位置正确且只播放一轮动画，再在动画中插入新行验证旧结算不清理新动画。 |

#### 组件：共享基类与控件族

**用途与边界**：把输入、选择、展开与按钮家族的共同流程固定在基类；新增控件应优先复用而不是复制。

读图目标：哪些控件族共享同一条继承链，新增控件应该接到哪个基类上。

```mermaid
classDiagram
    accTitle: 控件族如何复用共享基类
    class WinElement
    class WinFormElement
    class WinButtonBase
    class WinTextControl
    class WinPickerBase
    class WinExpanderBase
    class WinSelectorBase
    WinElement <|-- WinFormElement
    WinFormElement <|-- WinButtonBase
    WinFormElement <|-- WinTextControl
    WinFormElement <|-- WinPickerBase
    WinElement <|-- WinExpanderBase
    WinElement <|-- WinSelectorBase
```

输入类控件复用 `WinTextControl`，它把原生 `<input>`、表单有效性、header 与 description 槽位及清除按钮包进统一的 Shadow DOM；DatePicker 与 TimePicker 共用 `WinPickerBase`，固定“按钮显示字段、浮层选列、Accept 才提交”的流程。

`ExpanderBase` 服务 Expander 与 SettingsExpander，`SelectorBase` 服务 Segmented 与 SelectorBar；README 统计的 39 个控件入口由这些基类与少量独立实现组成，实际注册出 57 个自定义元素，包含菜单项、列表项等子元素。

```ts
// packages/components/src/base/picker-base.ts —— 选择器的模板方法（节选，注释为讲解补充）
export abstract class WinPickerBase extends WinFormElement {
  static override shadowRootOptions: ShadowRootInit = { ...WinFormElement.shadowRootOptions, delegatesFocus: true };
  protected abstract pickerColumns(): PickerColumn[]; // 浮层要显示哪些列
  protected abstract buttonCells(): PickerCell[];      // 关闭时按钮上显示哪些字段
  protected abstract acceptPicked(): boolean;          // 点击 Accept 才提交，返回是否发生变化
  protected abstract get formValue(): string | null;   // 提交给表单的值
  // 打开浮层、定位、滚动吸附与滚轮都由基类统一完成，子类只提供上面的语义
}
```

| 家族 | 共享基类 | 代表控件 | 共同行为 | 差异点 |
| --- | --- | --- | --- | --- |
| 文本输入 | WinTextControl | TextBox、PasswordBox、NumberBox、AutoSuggestBox | 输入框外观、header 与 description、表单校验、清除按钮 | 遮罩字母、表达式解析、建议列表 |
| 日期时间 | WinPickerBase | DatePicker、TimePicker | 按钮字段、浮层列选择、Accept 才提交 | 列内容与显示格式 |
| 展开与选择 | ExpanderBase、SelectorBase | Expander、SettingsExpander、Segmented、SelectorBar | 键盘导航、展开或选中状态、过渡动效 | 方向、选择模式与内容布局 |
| 按钮家族 | WinButtonBase、WinLinkButtonBase | Button、ToggleButton、SplitButton、DropDownButton、AppBarButton、HyperlinkButton | 点击与键盘激活、禁用、焦点 | 切换、菜单、导航与下划线 |

**设计与实践（组件）**

| 核心设计 | 必须保持的不变量 | 防止的故障 | 可迁移实践 |
| --- | --- | --- | --- |
| 把家族共有的键盘、浮层、校验、提交与动效放进抽象基类，子类只提供语义钩子。 | ==子类只实现家族语义钩子，不复制浮层生命周期==；改基类要回归全部子类。 | 多个控件各自实现相似逻辑后行为漂移；修一个浮层问题要改十几处。 | 条件是有三个以上控件共享同一交互流程；代价是抽象基类会形成耦合；替代是组合一个小型控制器类；契约是基类只依赖抽象钩子与受保护成员；边界测试是给 WinPickerBase 新增一个键盘分支后，DatePicker 与 TimePicker 的同一按键测试都要通过。 |

**设计与实践（子系统：控件实现层）**

| 分工 | 共同保证 | 体现的设计理念 | 可迁移实践 |
| --- | --- | --- | --- |
| ListMotion 处理列表状态过渡，WinPickerBase、ExpanderBase、SelectorBase 等固定家族流程，其余控件独立实现 WinUI 语义。 | 视觉动效、选择与展开行为在同类控件间一致，变更集中在基类。 | 把复杂时序从声明式模板里剥出来，按“稳定状态加过渡”建模。 | 条件是多步过渡或可取消交互；代价是更多单元与集成测试；替代是让 CSS 处理所有状态；契约是过渡期间与结束后的状态都可观察且可取消；边界测试是动画进行中触发第二次变更，验证旧动画被取消且最终状态与最后一次输入一致。 |

### 子系统：绑定与交付层

绑定与交付层不自带行为，它解决两个问题：让框架用户以熟悉的接口使用元素；让 39 个入口、57 个自定义元素、API 文档与示例站在每次改动后仍然互相对齐。

#### 组件：清单驱动的 React 与 Vue 包装

**用途与边界**：把自定义元素桥接成 React 与 Vue 组件；不复制控件行为，也不为单个控件手写包装。

读图目标：属性如何写入元素实例、事件如何回到框架，以及“只写变化项”发生在哪里。

```mermaid
sequenceDiagram
    accTitle: React 包装如何写入属性并接收事件
    participant P as 应用组件
    participant R as React 包装
    participant E as 自定义元素
    participant U as 用户
    P->>E: 渲染 win-toggle-switch
    E-->>P: 元素完成升级
    P->>R: 传入 checked
    R->>E: 写入 checked 属性
    E->>E: 重新渲染内部开关
    U->>E: 点击开关
    E-->>R: 派发 change 事件
    R-->>P: 调用 onChange
    P->>R: 用同一个值重渲染
    R->>E: 跳过未变化属性
```

`scripts/lib/controls.mjs` 读取 `custom-elements.json`，得到每个标签的公开属性、事件与 `v-model` 绑定；React 与 Vue 的构建脚本据此各生成 39 个入口文件、57 个组件与 97 个事件处理器。运行时 `control()` 只负责桥接：React 把声明过的属性写到元素实例上，把事件映射为 `on*` 处理器；Vue 另外支持插槽与 `v-model`，并在写入前把数字字符串转成数字。

```js
// packages/react/src/control.js —— control() 返回的包装组件（节选，注释为讲解补充）
useCommit(() => {
  const el = element.current;
  const before = last.current;
  for (const key of new Set([...Object.keys(before.values), ...Object.keys(values)])) {
    if (Object.is(before.values[key], values[key])) continue; // 只写变化项，避免覆盖用户刚输入的值
    if (!(key in before.initial)) before.initial[key] = el[key]; // 记住初始值，供 undefined 回退
    el[key] = values[key] === undefined ? before.initial[key] : values[key];
  }
  before.values = values;
  before.handlers = handlers; // 监听器只注册一次，回调从 ref 读最新的处理器
});
return createElement(tag, attributes); // 其余键走 attribute；属性和事件由上面的提交阶段写入
```

- React：每个生成入口顶部都有 `'use client'`，供 Next.js 服务端组件直接导入；`useCommit` 在浏览器用 `useLayoutEffect`，服务端退化为 `useEffect`，避免服务端警告。

- 事件监听：挂载时注册一次，处理器从 `last.current.handlers` 读取最新值，重渲染不会反复解绑。

- Vue：props 默认值设为 `undefined`，避免布尔属性缺省时被当成 `false`；`v-model` 在事件里先同步内部 `before`，防止把元素刚产生的值再写回去。

- 约束：新增事件必须写进 `EVENTS`，新增 `v-model` 必须写进 `MODELS`，否则生成直接失败。

**设计与实践（组件）**

| 核心设计 | 必须保持的不变量 | 防止的故障 | 可迁移实践 |
| --- | --- | --- | --- |
| 组件清单生成类型与包装代码，运行时桥接只写变化属性并保持事件处理器最新。 | ==清单是属性、事件与类型的唯一来源==；用户交互造成的值变化不得被未变化的受控值覆盖。 | React 把布尔值当字符串写进属性；重渲染覆盖用户输入；监听器重复绑定或读到旧闭包。 | 条件是同一套元素要服务两个以上框架；代价是构建顺序与清单同步成本；替代是手写少量包装；契约是属性只在变化时写、事件只在挂载时绑、生成器遇到未知事件即失败；边界测试是受控开关在用户点击后父组件以相同值重渲染，验证状态不回退。 |

#### 组件：元素清单、校验与交付

**用途与边界**：生成并校验接口清单，保证注册点、示例与打包产物一致；不改变控件的运行时行为。

读图目标：哪些产物必须互相对齐，哪一步失败会阻断发布。

```mermaid
flowchart TD
    accTitle: 交付前哪些产物必须互相对齐
    SRC[控件源码]:::core --> CEM[(元素清单)]:::store
    SRC --> ENTRY[独立入口与样式表]:::core
    CEM --> WRAP[框架包装]:::async
    CEM --> GAL[示例站页面]:::core
    WRAP --> CHK{一致性校验}:::warn
    ENTRY --> CHK
    GAL --> CHK
    CHK -->|通过| CI([发布产物]):::ok
    CHK -->|失败| FAIL[阻断发布]:::danger
```

`custom-elements.json` 由 Custom Elements Manifest Analyzer 从类声明与 JSDoc 生成，构建后再经 `sort-manifest.mjs` 排序；CI 用 `git diff --exit-code` 确认它跟源码同步。`check-controls.mjs` 反向扫描源码中的 `customElements.define`，逐个检查导出、Vite 入口、`sideEffects`、示例、Gallery 页面、README 与标签类型映射；`check:bundle` 则在真实生产打包后确认没有控件因摇树而失去注册副作用。

```yaml
# .github/workflows/test.yml —— 构建与一致性校验（节选，注释为讲解补充）
- run: npm run build
- name: custom-elements.json is current
  run: git diff --exit-code packages/components/custom-elements.json
- run: npm run check:controls   # 控件是否在导出、入口、示例、清单与 API 表中
- run: npm run check:bundle     # 生产打包后控件是否仍然全部存在且已注册
- run: npm run check:packages   # npm 包内容、许可证与版本
- run: npm test -w @winonweb/tokens
```

- 交付面：`@winonweb/components` 提供按控件入口与全量入口；`dist/cdn/winonweb.js` 与 `.css` 把全部控件、Lit 与令牌打包在一起，README 标注全部控件约 141 kB gzip。

- 校验面：Linux 作业跑一致性、包内容、令牌测试与 axe 无障碍检查；Windows 矩阵在 Chromium、Firefox、WebKit 上跑组件、React 与 Vue 测试。

- 已知边界：ListView 没有虚拟化；TreeView、DataGrid、ColorPicker 等尚未实现；真实读屏与真实移动设备尚未验证。

**设计与实践（组件）**

| 核心设计 | 必须保持的不变量 | 防止的故障 | 可迁移实践 |
| --- | --- | --- | --- |
| 源码、清单、包装、示例站与 CDN 都由构建与检查脚本串联。 | ==清单必须与提交同步，注册清单必须覆盖全部入口==；生产打包不得摇掉元素注册副作用。 | 新增控件只在源码存在，却漏掉导出、示例、类型或打包入口，用户导入后没有渲染。 | 条件是多人维护多个入口；代价是 CI 时间与三浏览器矩阵；替代是少量手工检查清单；契约是每个控件都能从一条命令找到全部注册点；边界测试是删除 `package.json` 中的一个逐控件导出或 `sideEffects` 项，验证 `check:controls` 或 `check:bundle` 失败。 |

**设计与实践（子系统：绑定与交付层）**

| 分工 | 共同保证 | 体现的设计理念 | 可迁移实践 |
| --- | --- | --- | --- |
| 生成器读清单产出 React 与 Vue 代码，运行时 `control()` 负责属性与事件桥接，检查脚本负责注册与产物一致。 | 清单变化能传导到包装、文档与示例；运行时只做桥接，不复制控件行为。 | 把接口事实生成化、可检查化，手写只保留框架特有的语义。 | 条件是接口多、框架多；代价是生成步骤与构建顺序；替代是只维护一个框架的手写包装；契约是生成物不手改、清单在 CI 中可复现；边界测试是给组件的事件改名后不更新 `EVENTS`，生成应失败而不是产生不响应的处理器。 |

## 核心运行链路

下面沿用设置页用例，把三条链路拆开：一次开关交互如何穿过包装与 Shadow DOM，一次对话框确认如何取消与恢复，一次列表更新如何结算动效。

### 链路一：开关从 React 到元素再回到 React

读图目标：属性写入、内部渲染、事件回传与受控回写分别在什么时机发生。

```mermaid
sequenceDiagram
    accTitle: 开关从 React 到元素再回到 React
    participant P as 设置页
    participant R as React 包装
    participant E as 开关元素
    participant C as 令牌样式
    participant U as 用户
    P->>R: 渲染 ToggleSwitch
    R->>E: 创建元素并写入 checked
    E->>E: Lit 更新并渲染内部
    Note over C,E: CSS 变量沿继承进入 Shadow DOM
    U->>E: 点击或按空格
    E->>E: 先更新 checked 再派发 change
    E-->>R: change 事件
    R-->>P: 调用 onChange
    P->>R: 回写同一个值
    R->>E: 比较后跳过写入
```

页面只渲染包装组件并传入 `checked`，包装入口的副作用导入先注册 `win-toggle-switch`。元素升级后，包装在布局提交前把属性写到元素实例；元素由 Lit 完成渲染，令牌变量沿继承进入 Shadow DOM。用户点击后，控件先更新 `checked` 再派发 `change`，包装调用 `onChange`；若页面回写同一个值，包装用 `Object.is` 跳过写入，因此不会打断正在进行的手势。

- 同步点：属性写入是同步的，Lit 渲染在微任务中完成；`change` 派发时元素属性已经是新值。

- 失败边界：入口未导入时标签不会升级，元素没有内部渲染；若页面期望的事件不在生成器白名单中，构建阶段就已经失败。

- 依赖：`@winonweb/react` 与 `@winonweb/vue` 依赖同版本的 `@winonweb/components`，包装生成前必须先完成组件构建。

### 链路二：ContentDialog 的打开、取消与关闭

读图目标：取消分别发生在按钮事件、`closing` 事件与浏览器强制关闭三个位置时，Promise 由谁收尾。

```mermaid
sequenceDiagram
    accTitle: 对话框打开、取消与关闭的时序
    participant P as 页面
    participant D as 对话框
    participant N as 原生对话框
    participant U as 用户
    P->>D: 调用 show
    alt 已有其他对话框
        D-->>P: reject InvalidStateError
    else 可以打开
        D->>D: 记录占用并设置 shown
        D-->>P: 返回未决 Promise
        D->>N: showModal
        D->>D: 聚焦初始元素并播入场动画
        D-->>P: 动画结束派发 opened
        U->>D: 点击主按钮
        D->>P: 派发 primarybuttonclick
        alt 监听器取消
            D-->>P: 保持打开
        else 未取消
            D->>P: 派发可取消的 closing
            alt closing 被取消
                D->>D: 恢复 open 为 true
            else closing 通过
                D->>N: 退场动画后 close
                D-->>P: resolve 并派发 closed
            end
        end
    end
```

`show()` 先检查全局是否已有另一个打开的对话框，再用原生 `<dialog>` 的 `showModal()` 获得顶层与模态语义，背景不可交互由浏览器负责。点击主按钮时，对话框先派发可取消的 `primarybuttonclick`，再派发可取消的 `closing`，两次都通过才播放退场动画。Promise 在动画结束、原生对话框关闭、全局占用释放之后才成功返回，`closed` 事件与返回结果使用同一个 `result`。

```mermaid
stateDiagram-v2
    accTitle: 对话框从打开到关闭的状态
    [*] --> 已关闭
    已关闭 --> 打开中: show
    打开中 --> 已打开: opened
    打开中 --> 已关闭: 已有对话框
    已打开 --> 关闭中: 按钮或 Esc
    关闭中 --> 已打开: closing 被取消
    关闭中 --> 已关闭: 动画结束
    已打开 --> 已关闭: 浏览器强制关闭
    已关闭 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已关闭 | 初始状态或关闭完成 | `open` 为 `false`，没有全局占用 | 调用 `show()` 或设置 `open` |
| 打开中 | `show()` 通过唯一性检查 | `showModal()` 后聚焦初始元素并播入场动画，`opened` 尚未派发 | 等待 `opened`，或点击按钮进入关闭流程 |
| 已打开 | 入场完成或关闭被取消 | 背景 inert，`#shown` 为真，Promise 尚未结算 | 点击按钮、按 Escape、设置 `open=false` |
| 关闭中 | 关闭请求未被 `closing` 取消 | 播放退场动画，`#closing` 为真，重复关闭被忽略 | 等待 `closed`，或由浏览器强制关闭收尾 |

状态机的关键是“关闭中可取消”和“关闭请求幂等”：`#requestClose` 在未显示或已在关闭中时直接返回；取消 `closing` 会把 `open` 写回 `true` 并停留在已打开状态；浏览器强制关闭会走 `#onNativeClose` 收尾，避免 Promise 永久挂起。

```ts
// packages/components/src/content-dialog/win-content-dialog.ts —— 可取消的关闭（节选，注释为讲解补充）
#requestClose(result: ContentDialogResult): void {
  if (!this.#shown || this.#closing) return; // 未显示或已有关闭流程：忽略，保证幂等
  const closing = new CustomEvent('closing', { cancelable: true, detail: { result } });
  if (!this.dispatchEvent(closing)) { // 页面取消：保持打开
    this.open = true;
    return;
  }
  this.#closing = true;
  this.#result = result;
  // 播放退场动画，结束后由 #finishClose 统一关闭原生对话框、resolve 并派发 closed
}
```

- 失败与恢复：已有对话框时 `show()` 以 `InvalidStateError` 拒绝；监听器取消 `primarybuttonclick` 或 `closing` 时保持打开；重入的关闭请求被忽略。

- 测试对应：仓库测试覆盖“按钮被取消仍保持打开”“Escape 以 none 关闭”“浏览器强制关闭后收敛”“同一时间只允许一个对话框”。

### 链路三：ListView 更新与动效结算

读图目标：更新、快照、动画和下一轮基准之间的先后顺序，以及旧动画如何失去清理权。

```mermaid
sequenceDiagram
    accTitle: 列表更新与动效结算的时序
    participant P as 页面
    participant L as 列表视图
    participant M as ListMotion
    participant W as 浏览器动画
    P->>L: 插入或删除行
    L->>M: update
    M->>M: 对比前后快照并处理同帧合并
    alt 动画可以播放
        M->>W: 播放平移与增删动画
        W-->>M: 动画全部结束
        M->>M: 提交新的稳定快照
    else 一秒内再次变化
        M->>M: 取消旧动画并直接落位
    end
```

页面插入或删除行时，ListView 的子元素槽先变化，Lit 更新完成后才调用 `ListMotion.update()`；后者取新快照、处理同帧合并，并在允许时播放移动、入场与离场动画。动画全部结束后才把新位置提交为下一轮基准；若期间又有更新，新调用会先取消旧动画，旧 Promise 结算时发现动画数组引用已变，于是不再清理新状态。

```ts
// packages/components/src/list-view/list-motion.ts —— 旧动画结算的保护（节选，注释为讲解补充）
const mine = this.#animations;
void Promise.allSettled(mine.map((a) => a.finished)).then(() => {
  // 动画期间若又有变更，this.#animations 已是新数组；旧结算不得清理新动画
  if (this.#animations !== mine) return;
  this.#stop();
  this.#before = this.#take(); // 真正稳定后才提交下一轮基准
});
```

- 成功结果：真实 DOM 立即反映新列表，视觉过渡由 Web Animations 完成，离场副本被移除。

- 失败与竞争：动画期间再次变更时旧动画被取消、旧结算被忽略；页面隐藏或用户要求减少动效时不播放。

- 限制：所有行都会参与测量与快照，长列表需要先评估是否改用分页或虚拟化。

### 链路结果对照

| 链路 | 成功提交点 | 失败或竞争 | 责任方 |
| --- | --- | --- | --- |
| 开关交互 | `change` 事件派发时元素属性已是新值 | 入口未导入，或事件未进入生成白名单 | 包装生成器与页面 |
| 对话框 | `closed` 事件与 `show()` 的 Promise 结果 | 已有对话框、按钮监听器取消、`closing` 被取消 | 对话框宿主与页面 |
| 列表动效 | 动画结束后提交新的稳定快照 | 动画中再次更新，旧动画被取消、旧结算被忽略 | ListMotion 与列表宿主 |

## 关键机制与设计取舍

前面按组件走过了实现；这里把四个贯穿全仓的决策单独抽出来，它们决定了系统在扩展、复用和出错时的行为。

### 机制：令牌引用解析与运行时覆盖

读图目标：校验、回退与三种主题输出路径之间的关系。

```mermaid
flowchart TD
    accTitle: 令牌校验与三种输出路径
    DEF[令牌定义]:::entry --> CHECK{引用存在且无环}:::core
    CHECK -->|否| FAIL[构建失败并给出路径]:::danger
    CHECK -->|是| VAL[解析主题与透明度]:::core
    VAL --> MODERN[现代主题输出]:::ok
    VAL --> LEGACY[旧浏览器选择器回退]:::warn
    VAL --> HC[强制颜色系统色]:::warn
```

令牌定义允许用 `ref('name', alpha)` 引用另一个令牌。构建期 `createModel()` 检查引用是否存在、是否成环，并把每个令牌在 light 主题下完整解析一次；CSS 发射器则把引用保留为 `var(--win-*)`，带透明度的引用变成 `color-mix()`。保留引用而不是内联字面量，使子树覆盖一个原语后，派生令牌能在该子树重新计算；源码注释给出的现实理由是 Vite、Next、Nuxt 等构建会改写 `light-dark()`，所以派生与主题令牌还要在选择器上重新声明。

```js
// packages/tokens/scripts/lib/model.mjs —— 引用解析与构建期环检测（节选，注释为讲解补充）
resolve(t, theme, stack = []) {
  if (stack.includes(t.name)) throw new Error(`Reference cycle: ${[...stack, t.name].join(' -> ')}`);
  return resolveValue(model.raw(t, theme), theme, [...stack, t.name]);
}
// 构建期先解析一遍，使未知引用、引用环与非颜色透明度在这里失败
for (const t of model.tokens) model.resolve(t, 'light');

// packages/tokens/scripts/emit/css.mjs —— CSS 中的引用（节选，注释为讲解补充）
if (isRef(v)) {
  const call = `var(--${prefix}-${v.ref})`; // 保留变量，覆盖原语时派生值自动重算
  return v.alpha == null ? call : `color-mix(in srgb, ${call} ${pct(v.alpha)}, transparent)`;
}
```

这是一次“可覆盖性优先于最小 CSS 体积”的取舍：代价是更多变量与重复声明，换来子树换肤、旧浏览器回退与 `forced-colors` 系统色共存。

若产品只有单一主题且不做换肤，内联字面量会更小；一旦需要子树主题、主题持久化或向设计工具导出，保留引用层更稳。

- 构建边界：给令牌添加未知引用或环形引用，构建应失败并打印令牌名与路径。

- 运行时边界：在子树设置 `data-win-theme` 与强调色，检查派生令牌是否在该子树重算，而根元素保持不变。

::principle[把引用关系留在产物里，把解析错误前移到构建期。]

### 机制：宿主即控件

读图目标：一次焦点同步如何依次处理禁用、委托焦点与 Tab 停靠点。

```mermaid
flowchart TD
    accTitle: 焦点可见性与禁用状态如何同步
    EVT([属性或禁用变化]):::entry --> ARIA[同步禁用状态]:::core
    ARIA --> DIS{直接或外部禁用}:::core
    DIS -->|是| NEG[移除 tabindex]:::warn
    DIS -->|否| DEL{委托内部焦点}:::core
    DEL -->|是| KEEP[保留宿主焦点项]:::core
    DEL -->|否| TAB[写入零或负一]:::ok
```

是否写入宿主 `tabindex` 由 `syncFocusability()` 决定：直接禁用或祖先 `<fieldset disabled>` 禁用时移除宿主 `tabindex` 并失焦；否则若 Shadow Root 委托焦点，就交给内部 `<input>` 当 Tab 停靠点；其余控件按 `isTabStop` 写入 `0` 或 `-1`。同一次同步还会写 `aria-disabled`，而禁用状态的点击在构造器里以捕获阶段监听器拦截，保证页面后注册的监听器也收不到激活。

```ts
// packages/components/src/base/win-element.ts —— 名称转交与禁用拦截（节选，注释为讲解补充）
protected hostLabel(): string | undefined {
  if (!this.isConnected) return undefined;
  // 依次尝试 aria-labelledby、aria-label，最后读取平台关联的 label 元素
  const label = referencedText(this, 'aria-labelledby') || this.getAttribute('aria-label')?.trim();
  if (label) return label;
  return [...this.internals.labels].map((l) => accessibleText(l as Element, this)).filter(Boolean).join(' ') || undefined;
}
// 禁用控件在捕获阶段吞掉 click，先于页面在宿主上注册的监听器
this.addEventListener('click', (e) => {
  if (this.isDisabled) { e.preventDefault(); e.stopImmediatePropagation(); }
}, { capture: true });
```

```mermaid
flowchart TD
  accTitle: 三层约束如何作用于宿主
  N0["TypeScript"]
  N1["平台"]
  N2["运行时"]
  N3["宿主"]
  N0 -->|"保证属性与继承存在"| N3
  N1 -->|"保证表单语义"| N3
  N2 -->|"检查随 DOM 变化的条件"| N3
```

约束分三层：TypeScript 保证属性与继承存在；平台通过 `formAssociated`、`:disabled`、`FormData` 与 `<label for>` 保证表单语义；运行时检查 `delegatesFocus`、`isConnected`、`isDisabled` 与 `isTabStop` 等会随 DOM 变化的条件。委托焦点时，宿主名称与描述必须转交给内部可聚焦元素，否则读屏会丢失标签。

- 边界测试：一组开关放进 `<fieldset disabled>`，期望 `isDisabled` 为真、无 `tabindex`、`FormData` 不含字段、点击不触发；再验证 `<label for>` 与 `aria-label` 都能成为控件名称。

::principle[把平台已经会做的事交给平台，只在边界处补运行时检查。]

### 机制：浮层生命周期与焦点归还

读图目标：浮层关闭后，如果点外按下落在锚点上，会短暂保留一个抑制重开的标记。

```mermaid
stateDiagram-v2
    accTitle: 浮层打开、抑制重开与关闭的状态
    [*] --> 已关闭
    已关闭 --> 已显示: showAt 成功
    已显示 --> 已显示: 重新定位
    已显示 --> 已关闭且抑制: 落在锚点
    已显示 --> 已关闭: 其他位置
    已显示 --> 已关闭: Escape
    已显示 --> 已关闭: 焦点离开
    已显示 --> 已关闭: 滚动位移
    已显示 --> 已关闭: 视口变化
    已关闭且抑制 --> 已关闭: 点击派发后
    已关闭且抑制 --> 已显示: 其他锚点
    已关闭 --> [*]
```

| 状态 | 进入条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已关闭 | 初始状态或关闭完成 | `open` 为 `false`、`#shown` 为 `false`，文档监听器已移除 | `showAt()` 或设置 `open` |
| 已显示 | `showAt()` 找到锚点或坐标，顶层展示与定位完成 | 监听点外按下、滚动、窗口变化与失焦；滚动仅在锚点移动时关闭 | `hide()`，或再次 `showAt()` 重定位 |
| 已关闭且抑制 | 点外按下落在当前锚点，`hide()` 已执行 | 视觉上已关闭，但 `#dismissedBy` 暂存锚点，直到该次点击派发完 | 该锚点上的 `showAt()` 被忽略一次；其他锚点可打开 |

基类只有一个公开布尔量 `open`，内部用 `#shown` 区分“已显示”，打开与关闭集中在 `#show()` 和 `#hide()`。滚动时并不无条件关闭：只有 `movedSince()` 或 `movedSinceAt()` 判断锚点或浮层确实移动时才关闭，因此浮层内部滚动可以继续操作；再次 `showAt()` 会在已显示时直接重定位。

```ts
// packages/components/src/base/flyout-base.ts —— 点外关闭与重新打开抑制（节选，注释为讲解补充）
#onOutsidePointerDown = (e: PointerEvent): void => {
  const path = e.composedPath();
  if (path.includes(this)) return; // 浮层内部的点击不关闭
  const target = this.#target;
  if (target && path.includes(target)) {
    this.#dismissedBy = target; // 这次 pointerdown 落在锚点上
    // 等同一轮的 pointerup 与 click 走完，再清除抑制标记
    const end = (): void => {
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
      setTimeout(() => { if (this.#dismissedBy === target) this.#dismissedBy = null; });
    };
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
  }
  this.hide();
};
```

```mermaid
flowchart TD
  accTitle: 关闭浮层时焦点何时归还
  N0["打开前焦点"]
  N1["关闭浮层"]
  N2["焦点仍在浮层内且原元素仍连接"]
  N3["归还焦点"]
  N4["不归还焦点"]
  N0 -->|"作为一次性凭证"| N1
  N1 -->|"检查"| N2
  N2 -->|"条件成立"| N3
  N2 -->|"条件不成立"| N4
```

这套实现把打开前焦点当作一次性凭证：只有关闭时焦点仍在浮层内且原元素仍连接，才归还焦点。代价是依赖浏览器事件顺序与 `showPopover()`；对不支持的引擎，源码用 `supportsPopover` 退回普通定位。Flyout 测试覆盖了三条关键路径：Escape 归还焦点、点锚点关闭不重开、下一次点击仍能打开。

- 设计权衡：把“点外按下”和“点击”拆开处理，避免在 pointerdown 关闭后，同一次点击又把浮层打开；代价是要在窗口上临时挂两个监听器等这一轮事件结束。

::warning[若把焦点恢复做成无条件 focus，可能在点外关闭时把用户从新目标处拉走。]

### 机制：清单驱动的跨框架绑定与少写

读图目标：元素清单如何经过白名单与生成器，变成框架包装与类型文件。

```mermaid
flowchart TD
    accTitle: 元素清单如何生成框架包装
    CEM[(元素清单)]:::store --> READ[读取属性与事件]:::core
    READ --> EVT{事件在白名单内}:::core
    EVT -->|否| FAIL[构建失败]:::danger
    EVT -->|是| GEN[[生成包装与类型]]:::async
    GEN --> REACT[React 包装]:::core
    GEN --> VUE[Vue 包装]:::core
    REACT --> ELEM[共用自定义元素]:::ok
    VUE --> ELEM
```

包装生成器不让任何控件单独写 React 或 Vue 代码：`readControls()` 从清单里挑选带 `tagName` 的声明，只把公开字段、带属性的字段或带描述的字段当作 props，把事件映射成处理器；事件名必须出现在手写的 `EVENTS` 白名单里，`v-model` 关系必须写进 `MODELS`，否则 `fail()` 直接中断构建。这样清单、类型、文档与运行时桥接共享同一份接口事实。

```js
// scripts/lib/controls.mjs —— readControls 对事件与 v-model 的约束（节选并简化，注释为讲解补充）
const events = (d.events ?? []).filter((e) => e.name !== 'click').map((e) => {
  // 事件名必须在 EVENTS 白名单里，否则生成器无法得到稳定的 onXxx 处理器名
  const camel = EVENTS.find((word) => word.toLowerCase() === e.name) ?? fail(`write the event ${e.name} of ${name} in EVENTS`);
  return { name: e.name, camel, handler: `on${capital(camel)}`, type: e.type?.text ?? 'Event' };
});
// v-model 引用的属性与事件必须都真实存在，否则在生成阶段失败而不是运行时静默
for (const [prop, ...after] of Object.values(MODELS[name] ?? {})) {
  if (!props.some((p) => p.name === prop)) fail(`${name} has no property ${prop}`);
  for (const event of after) if (!events.some((e) => e.name === event)) fail(`${name} has no event ${event}`);
}
```

```mermaid
flowchart TD
  accTitle: 生成式绑定为何固定构建顺序
  N0["组件与清单"]
  N1["生成包装"]
  N2["清单与提交同步"]
  N3["CI 检查"]
  N0 -->|"先构建再生成"| N1
  N0 -->|"必须保持同步"| N2
  N2 -->|"git diff --exit-code"| N3
```

生成式绑定省去了 57 个组件与 97 个事件的重复维护，并且只写变化的属性，避免覆盖用户输入。代价是构建顺序固定：先构建组件与清单，再生成包装，且清单必须与提交同步；这也是 CI 检查 `git diff --exit-code` 的原因。若只支持一个框架且控件很少，手写包装更直接；跨两个以上框架时，清单与白名单能防止事件漏绑和类型漂移。

- 生成器约束：`readControls()` 只把公开字段、带属性或有描述的字段当作 props；`role`、`ariaHasPopup`、`ariaOrientation` 被排除。

- React 运行时：监听器只注册一次，最新处理器放在 ref 中；`suppressHydrationWarning` 用于元素自行写 `tabindex` 造成的服务端与客户端属性差异。

- Vue 运行时：命名插槽通过带 `slot` 属性的节点投射；`v-model` 读取元素当前属性并向父组件发出 `update:*`。

::warning[生成器必须失败得早：未知事件或缺失属性应在构建期报错，而不是生成一个不会响应的包装。]

## 实践建议与设计启示

### 最小接入：从两个包到一张设置页

读图目标：把包、入口文件、主题属性与组件串成最小可用路径。

```mermaid
flowchart TD
    accTitle: 最小接入需要哪些步骤
    PKG([安装令牌与包装]):::entry --> CSS[引入令牌样式]:::core
    CSS --> REG[导入包装注册元素]:::core
    REG --> APP[渲染设置页]:::core
    APP --> Q{需要固定主题}:::warn
    Q -->|否| SYS([跟随系统]):::ok
    Q -->|是| ATTR[设置主题属性]:::ok
    ATTR --> ACC[按需设置强调色]:::core
```

最小接入只有三步：安装令牌包与目标框架包装或组件包，在应用入口引入一次令牌样式，再导入包装并渲染。元素注册由包装入口的副作用导入完成；只使用令牌时不需要安装组件包。需要固定主题时写根属性或作用域属性，需要品牌强调色时在根或子树调用 `applyAccent`。

```tsx
// 应用入口与设置页（按 README 用法整理的简化示意，注释为讲解补充）
import '@winonweb/tokens/index.css'; // 令牌样式只需引入一次
import { useState } from 'react';
import { Button, InfoBar, ToggleSwitch } from '@winonweb/react';

export function WiFiSettings() {
  const [wifi, setWifi] = useState(true);
  const [saved, setSaved] = useState(false);
  return (
    <>
      <ToggleSwitch header="Wi-Fi" checked={wifi}
        onChange={(e) => setWifi(e.currentTarget.checked)} />
      <Button appearance="accent" disabled={!wifi} onClick={() => setSaved(true)}>保存</Button>
      <InfoBar open={saved} severity="success" heading="已保存" />
    </>
  );
}
```

- Vue：`<ToggleSwitch v-model="wifi" header="Wi-Fi" />`；Vue 3.4 及以上，包装自动处理属性与事件。

- 无构建：引入 CDN 的 `winonweb.css` 与 `winonweb.js` 两个标签，再直接写 `<win-toggle-switch>` 与 `<win-button>`。

- 防闪烁：在 `<head>` 执行 `themeScript()` 的返回值，让已保存主题在首次绘制前生效。

### 运行边界与部署

读图目标：构建机、发布端与运行端各自持有什么，以及运行时依赖落在哪里。

```mermaid
flowchart TD
    accTitle: 产物在构建端、发布端与运行端之间如何流动
    subgraph BUILD[构建机]
        TOK[令牌构建]:::async
        COMP[控件构建]:::async
    end
    subgraph PUB[发布端]
        NPM[(npm 包)]:::store
        CDN[(CDN 静态资源)]:::store
    end
    subgraph RUN[运行端]
        APP([应用页面]):::entry
        WEB[浏览器或 WebView]:::core
    end
    TOK --> NPM
    COMP --> NPM
    TOK --> CDN
    COMP --> CDN
    NPM --> APP
    APP --> WEB
    CDN --> WEB
```

运行时没有服务端状态：令牌是全局 CSS 变量，控件是浏览器里的自定义元素，包装是普通的框架组件。

发布端只有两类静态产物：npm 包供应用打包器消费，CDN 目录供无构建页面直接加载；CDN 包内已经带上 Lit 与令牌样式。构建要求 Node 20 及以上，CDN 与 Gallery 各用一份 Wrangler 静态资源 Workers 配置部署，只托管文件。

- 进程边界：控件逻辑全部运行在页面主线程；原生 `<dialog>` 的 `showModal()` 与 Popover 负责模态和顶层，不产生新的 JS 进程。

- 外部依赖：运行时不需要网络；非 Windows 系统的图标使用令牌包内的图标字体，字体与 CSS 同目录发布。

- 兼容边界：README 声明支持当前 Chrome、Edge、Firefox、Safari，并在三种内核上测试；真实读屏、真实 Mac、iPhone 与 Android 尚未测试。

- 打包注意：`sideEffects` 与逐控件入口必须保留，否则打包器可能摇掉元素注册副作用；`check:bundle` 正是用来验证这一点。

### 选型：按约束选层

读图目标：从“是否需要现成控件”和“是否有框架、是否有构建步骤”三个条件选包。

```mermaid
flowchart TD
    accTitle: 按约束选择使用哪一层包
    START([需要 WinUI 外观]):::entry --> Q1{只要样式变量吗}:::core
    Q1 -->|是| TOK[只用 tokens]:::ok
    Q1 -->|否| Q2{使用框架吗}:::core
    Q2 -->|是| WRAP[安装框架包装]:::ok
    Q2 -->|否| Q3{有构建步骤吗}:::core
    Q3 -->|是| COMP[安装组件包]:::ok
    Q3 -->|否| CDN[两行标签走 CDN]:::ok
```

先判断你是否只想要数值：只要颜色、字号、间距与动效，安装 `@winonweb/tokens` 即可；需要现成控件时，按是否使用框架、是否有构建步骤分流。无构建页面走 CDN 会加载全部控件，适合原型与文档，不适合对首屏体积极敏感的应用。

| 选择 | 适用条件 | 代价或限制 |
| --- | --- | --- |
| 仅 tokens | 已有组件体系，只想要数值与主题 | 不提供行为、无障碍与键盘交互 |
| React 或 Vue 包装 | 对应框架与构建链 | React 18+ 或 Vue 3.4+，生成包装前要先构建组件与清单 |
| 原生 components | HTML、Angular、Svelte 或自定义打包 | 需要自己处理属性与事件桥接 |
| CDN 两标签 | 无构建原型、文档页 | 全量脚本与样式，全部控件约 141 kB gzip |

### 排障：外观与交互异常从哪里查

读图目标：先排查资源加载，再排查注册、主题作用域与重复定义。

```mermaid
flowchart TD
    accTitle: 控件外观与交互异常的排查顺序
    S0([控件显示异常]):::entry --> Q1{令牌样式已加载}:::core
    Q1 -->|否| A1[引入令牌样式]:::warn
    Q1 -->|是| Q2{标签已注册}:::core
    Q2 -->|否| A2[导入对应入口]:::warn
    Q2 -->|是| Q3{主题值符合预期}:::core
    Q3 -->|否| A3[检查主题属性与作用域]:::warn
    Q3 -->|是| A4[查重复定义与控制台]:::danger
```

- 控制台出现 `WinOnWeb: <win-x> is already defined...`：标签由页面中第一个定义它的库接管；避免同一版本或不同版本重复加载。

- 完全没有外观：确认入口已引入 `tokens/index.css`，并确认控件入口或包装包已导入；未定义的自定义元素不会渲染内部结构。

- 个别区域主题不对：README 说明带 `data-win-theme` 的元素拥有独立的一组颜色令牌，根元素上的自定义覆盖不会传入；请在同一个作用域内覆盖。

- 浮层或对话框无法关闭、位置偏移：确认浏览器支持 Popover 与 `<dialog>` 的 `showModal()`；确认 `anchor` 的 id 在当前 root 中可找到；检查锚点是否在滚动容器里移动。

- 生产构建缺控件：运行 `npm run check:bundle`，检查 `sideEffects` 与逐控件入口是否完整。

### 已知限制与适用边界

| 限制 | 影响 | 建议 |
| --- | --- | --- |
| ListView 不做虚拟化 | 很长的列表会变慢，所有行都参与测量与快照 | 大数据集先分页或改用虚拟列表，再评估 `ListMotion` 成本 |
| TreeView、DataGrid、ColorPicker 等尚未实现 | 复杂数据控件需要另行实现 | 以清单规划扩展，优先复用基础层与共享基类 |
| 真实读屏与真实移动设备尚未验证 | 无障碍结论目前来自 axe 与自动化测试 | 上线前补真实读屏与触屏测试 |
| 强调色派生不是 Windows 私有算法 | 品牌色阶与系统可能不完全一致 | 需要精确一致时，向 `applyAccent` 传入手工调好的七级调色板 |
| 版本处于 0.1.0 之前的 beta | 名称与 API 仍可能变化 | 固定版本并关注 CHANGELOG |
| 令牌快照来自 WinAppSDK WinUI 2.3.9 | 与更新版本 WinUI 可能存在差异 | 更新快照后重新跑像素、尺寸与交互测试 |

### 迁移对照表

| 设计 | 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- | --- |
| 令牌定义与快照 | WinUI 是唯一数值来源，截图与模板用于核对 | 单一来源、保留来源键、构建期校验 | 换成自己的设计规范导出或手写语义层；重写快照同步器 | 添加未知引用或缺失深色值，构建应失败并给出令牌名 |
| 令牌引用与主题输出 | 需要浅色、深色、高对比度与子树换肤 | 保留引用层，派生令牌在选择器上重新声明，主题值用 `light-dark()`，强制颜色单独映射 | 按目标浏览器决定是否保留旧版回退；确认构建器不会错误改写 `light-dark()` | 在子树覆盖原语或强调色，检查派生令牌重算；打开 `forced-colors` 检查系统色 |
| 宿主即控件 | 控件要参与表单、键盘与读屏 | 一个控件一个语义节点，交给 ElementInternals 与平台表单 | 委托焦点的输入类控件要单独处理名称转交与 Tab 停靠 | `<fieldset disabled>` 内验证无 `tabindex`、无点击、无表单值；检查 `<label for>` |
| 浮层生命周期 | 顶层展示、轻量关闭与焦点归还 | 打开前记录焦点，仅当焦点仍在内部时归还；点外按下与随后 click 分开处理 | 不支持 Popover 时提供降级；滚动容器与嵌套浮层要重新验证 | 点锚点关闭不重开；Escape 归还焦点；滚动移动后关闭 |
| 列表动效 | 增删与重排需要接近 WinUI 的过渡 | 先快照再播放，同帧合并，新变更取消旧动画，动画结束才提交新快照 | 虚拟化或大数据集需重新设计快照成本；离场副本要跟随真实行内容 | 一帧内两次更新只播一轮；动画中再更新，旧结算不清理新动画 |
| 生成式框架包装 | 同一套元素服务 React 与 Vue | 清单是唯一接口来源，属性只在变化时写，事件名称白名单化 | 为新框架实现自己的运行时桥接；调整 `v-model` 或表单绑定规则 | 事件改名后不更新白名单，生成应失败；用户操作后父组件回写同值不覆盖 |
| 构建与检查 | 多入口、多产物、多人维护 | 注册清单可枚举、检查可失败、源码与清单在 CI 中同步 | 增加自己的体积预算、设计令牌差异或 API 兼容检查 | 删除一个导出或 `sideEffects` 项，验证检查脚本失败 |

::success[可复用的最小闭环是：一份带来源的数值模型、一套宿主契约、一张接口清单，以及能在 CI 中失败的检查。]

## 参考来源

### 相关高星 GitHub 仓库

- [microsoft/microsoft-ui-xaml](https://github.com/microsoft/microsoft-ui-xaml) — WinUI 3 的控件模板、主题资源与行为源码；本文令牌与尺寸取值的上游依据。

- [microsoft/fluentui](https://github.com/microsoft/fluentui) — 官方 Fluent UI Web 组件与令牌，可与 WinOnWeb 复刻原生控件的外观路线对照。

- [CommunityToolkit/Windows](https://github.com/CommunityToolkit/Windows) — Segmented、SettingsCard、SettingsExpander 的来源项目。

- [microsoft/fluentui-system-icons](https://github.com/microsoft/fluentui-system-icons) — 非 Windows 系统下的图标形状来源。

- [webcomponents/custom-elements-manifest](https://github.com/webcomponents/custom-elements-manifest) — 元素清单规范，帮助理解 React 与 Vue 生成器读取的字段。

- [lit/lit](https://github.com/lit/lit) — Lit 3 响应式属性、模板渲染与 Web Components 基类的上游实现。

### 相关深度文章与官方资料

- [MDN: ElementInternals](https://developer.mozilla.org/en-US/docs/Web/API/ElementInternals) — 对照理解宿主如何参与表单、ARIA 语义与自定义状态。

- [MDN: Popover API](https://developer.mozilla.org/en-US/docs/Web/API/Popover_API) — 顶层展示、轻量关闭与 popover 与 dialog 的适用差异。

- [MDN: light-dark()](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/light-dark) — WinOnWeb 现代主题输出采用的 CSS 颜色函数。

- [MDN: forced-colors](https://developer.mozilla.org/en-US/docs/Web/CSS/@media/forced-colors) — 理解高对比度模式下的系统色、`box-shadow` 与属性强制行为。

- [Lit: Reactive properties](https://lit.dev/docs/components/properties/) — `static properties`、属性反射与更新周期，对应控件层的属性声明方式。

- [Design Tokens Format Module 2025.10](https://www.w3.org/community/reports/design-tokens/CG-FINAL-format-20251028/) — DTCG 令牌格式规范，对应令牌包的 JSON 输出。

- [Prototype WinUI 3 apps in HTML with WinOnWeb](https://winuihub.com/blog/prototype-winui-apps-in-html/) — 作者关于 Web 原型到原生 WinUI 交付的用例说明，与本文设置页用例互补。
