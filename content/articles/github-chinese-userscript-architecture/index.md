---
slug: github-chinese-userscript-architecture
title: github-chinese 源码导读：用户脚本如何翻译 GitHub 动态界面
summary: 从注入、路由识别、词库懒加载、DOM 翻译到 React 水合与 Turbo 导航，拆解 github-chinese 的单管线架构、关键状态边界与可迁移实现。
topics:
- open-source
tags:
- architecture
- runtime
- react
- greasyfork
- macaque
language: zh
status: published
access: free
published_at: 2026-12-27T08:45:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/maboloshi/github-chinese
  references:
  - https://deepwiki.com/maboloshi/github-chinese
  generated_at: 2026-12-27T08:58:05.928Z
---

# github-chinese 源码导读：用户脚本如何翻译 GitHub 动态界面

`maboloshi/github-chinese` 是一个注入 GitHub 页面的用户脚本。它没有后端、没有数据库，所有状态都活在浏览器闭包与 GM 存储里；真正的难点不是查词，而是**在 GitHub 的 React 水合、Turbo 换页和持续 DOM 变更之间，找到安全且可复用的写入时机**。

本文以当前 HEAD `5f09173` 为准，按运行时组件、数据流与发布边界拆解。DeepWiki 摘要仍保留了一些旧行为，例如 `pageConfig` 在未知路由会置空、远程请求已改为 reject 并配置 `timeout`，这些均以仓库源码核对为准。

文中代码片段均为源码节选或简化示意，中文注释为讲解补充；标识符、字符串与行为保持原样。

## 核心结论

- 架构的核心是**单管线**：初始遍历、MutationObserver、Turbo 换页都落到 `applyPage → traversePage → traverseNode`，不再为 React 头部维护旁路引擎。
- 状态分成三层：`State.pageConfig` 跟页面类型走，`State.pendingMutations` 跟帧走，`featureSet` 与 `missedTerms` 通过 GM API 跨页面持久化。
- 性能主要靠三件事：词库按页面 getter 懒构建、正则先用必然字面量预过滤、单页翻译结果缓存；缓存连未命中结果一起存。
- 最脆弱的边界是时序：React 描述按钮要等 `react-root:commit`，恢复访问依赖 body 身份判断，超时处理则存在未注册 `ontimeout` 的待验证缺口。

## 背景

GitHub 的界面不是静态 HTML。仓库页由 SSR HTML 加 React 19 接管，站内导航由 Turbo 替换 body，弹层还会继续追加 DOM。用户脚本只能作为第三方代码运行，既不能改 GitHub 的构建，也不能要求它提供稳定 API；它必须在现有 DOM 上翻译写回，并避开代码、用户名、输入框和用户内容。

```mermaid
timeline
    accTitle: 翻译管线从多入口走向单管线
    1.9.3 : 引入字符数据监听与忽略规则
    1.9.4 : 拆分 CONFIG 与 State
    1.9.4.5 : 拆除 React 旁路引擎
    1.9.4.6 : 懒加载词库与帧批处理
```

版本记录显示，项目从早期的多入口翻译逐步收敛到单管线：1.9.4 拆出 `CONFIG` 与 `State`，1.9.4.5 拆除 React GlobalNav 旁路，1.9.4.6 引入懒加载词库、帧批处理与正则预过滤。这个演进方向决定了后文的组件边界。

仓库同时维护简体开发版、繁体版、GreasyFork 稳定版和南大镜像版。它们是独立用户脚本，不是共享模块；发布版通过工作流同步词库，但脚本逻辑并不自动合并。

## 深入分析

### 系统全景

典型用例：已登录用户打开仓库页，期望导航、议题和 About 描述变成中文；他随后点开 Issues，再返回仓库首页，期间页面还会被 React 改写。

读图：浏览器内只有脚本管理器、主脚本、词库、页面 DOM 与 GM 存储五个角色；浏览器外是发布工作流、词库产物和讯飞接口。

```mermaid
flowchart TD
    accTitle: 用户脚本系统的进程与依赖边界
    subgraph Browser[浏览器进程]
        Manager([脚本管理器]):::entry
        Script[主脚本]:::core
        Dict[(I18N 词库)]:::store
        DOM[GitHub 页面]:::core
        GM[(GM 存储)]:::store
    end
    subgraph Outside[浏览器之外]
        CI[发布工作流]:::async
        Pages[(词库产物)]:::store
        Ifly[讯飞翻译接口]:::external
    end
    Manager --> Script
    Script --> Dict
    Script --> DOM
    Script --> GM
    Script --> Ifly
    CI --> Pages
    Pages -.-> Dict
```

**主脚本**是唯一编排者：它从 `I18N` 读取当前页面词块，遍历并改写 DOM，把功能开关写入 GM 存储；只有用户点击简介“翻译”时，才通过 `GM_xmlhttpRequest` 跨域访问讯飞接口。**词库**是远程 `@require` 的静态数据。==脚本不拥有页面的组件状态，只拥有自己写下的译文与开关==，任何写入都必须能被下一轮遍历或 React 重渲染识别。

```js
// main.user.js 节选：运行态集中在闭包，只有功能开关与未命中记录持久化
const State = {
    featureSet: {
        enable_RegExp: GM_getValue("enable_RegExp", true),
        enable_transDesc: GM_getValue("enable_transDesc", true),
        enable_missedTerms: GM_getValue("enable_missedTerms", false),
        enable_onurlchange: false,
    },
    pageConfig: null,        // 当前页面配置；null 表示当前路由没有可用词块
    currentURL: window.location.href,
    transEngine: 'iflyrec',
    mutationObserver: null,
    observedBody: null,
    visitAction: null,
    pendingMutations: [],
    mutationFlush: null,
    lastTraversal: null,
};
```

| 子系统 | 主要功能与组件 | 调用方 | 输入与输出 | 接口 / 依赖 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| A 注入与路由 | 启动、开关与菜单：`init`、`State`、`setupInitTrans` | 脚本管理器、DOMContentLoaded | 页面环境与 GM 开关 → 监听器与配置 | GM API、`I18N` 全局 | `featureSet` 持久化；`pageConfig` 运行态 | `main.user.js` |
| A 注入与路由 | 页面识别与配置：`detectPageType`、`updatePageConfig`、`buildPageConfig` | `applyPage` | URL、元数据、`I18N` → 页面配置 | `I18N.conf`、`I18N[LANG]` | `State.pageConfig`、`transCache` | `main.user.js` |
| B 翻译与适配 | DOM 遍历与查词：`traverseNode`、`transText`、`fetchTransResult` | 初始化遍历、观察器、菜单 | DOM 文本与属性 → 译文或 `false` | `I18N` 词块、`TreeWalker` | `pageConfig.transCache`、`MissedTermsManager` | `main.user.js` |
| B 翻译与适配 | 动态适配：`MutationObserver`、`applyPage`、`handleUrlChange` | DOM 变更、Turbo、URL 事件 | 变更记录与导航事件 → 局部或全量翻译 | `MutationObserver`、Turbo 事件 | `pendingMutations`、`observedBody`、`lastTraversal` | `main.user.js` |
| C 远程与发布 | 远程简介翻译：`transDesc`、`requestRemoteTrans`、`showTransResult` | 用户点击 | 简介文本 → 译文或错误 | `GM_xmlhttpRequest`、讯飞 API | 按钮 DOM 状态、结果节点 | `main.user.js` |
| C 远程与发布 | 词库懒加载：`defineI18nPage`、`defineI18nAlias` | `buildPageConfig` | 页面类型 → 页面词块 | getter、`I18N` | getter 闭包中的 `value` / `ready` | `locals.js` |
| C 远程与发布 | 发布流水线：GitHub Actions、OpenCC、`t2s-convert.pl` | 定时任务、手动触发 | `locals.js` → 多语言与多镜像产物 | Actions、OpenCC、Git | Git 提交、`gh-pages` 文件 | `.github/workflows/*.yaml`、`script/` |

划分依据是状态生命周期，而不是函数数量：`pageConfig` 随页面类型重建，`transCache` 挂在 `pageConfig` 上，`pendingMutations` 按帧清空，`featureSet` 跨页面存活。把不同生命周期的状态放进同一个对象，会让“换页”与“换帧”互相误清。

如果合并边界，例如让词库构建直接写 DOM，页面切换时无法复用规则，远程翻译失败也会污染静态翻译；如果让观察器自己直接遍历而不经过 `applyPage`，就会绕过配置更新、恢复访问与重复遍历保护。

### 核心组件逐一拆解

按三个子系统拆：A 注入与路由配置、B DOM 翻译与动态适配、C 远程翻译与词库发布。源码是单个 IIFE，下面的“组件”是逻辑职责，不是 ES class。

#### 子系统 A：注入、状态与页面配置

##### 组件 A1：注入与状态容器

```mermaid
flowchart TD
    accTitle: 脚本启动与首次翻译的入口
    A([脚本注入]):::entry --> B{词库可用}:::core
    B -->|否| C([抛出错误]):::danger
    B -->|是| D[注册监听与菜单]:::core
    D --> E{文档已就绪}:::core
    E -->|是| F[[应用当前页面]]:::core
    E -->|否| G[等待文档就绪]:::warn
    G --> F
    F --> H([开始遍历]):::ok
```

脚本在 `document-start` 注入，但**不假设 body 已存在**：`init()` 先检查 `I18N`，再设置语言、样式、菜单、React 提交监听、首次翻译、URL 监听与 Turbo 事件。`setupInitTrans()` 用 `document.readyState` 判断是立即 `applyPage` 还是等 `DOMContentLoaded`；这解决了管理器冷启动或晚注入时事件已经错过的问题。

```js
// main.user.js：初始化只注册入口；把“事件已发生”与“尚未发生”合并为一个分支
function init() {
    checkI18NLoaded();
    initLangEnv();
    injectStyles();
    setupMenuCommands();
    watchReactCommits();
    setupInitTrans();
    setupUrlChangeListener();
    setupTurboEvents();
}

function setupInitTrans() {
    function doInitTrans() {
        applyPage('首次载入');
    }
    // @run-at document-start 不保证脚本一定早于 DOMContentLoaded，冷启动时事件可能已过
    if (document.readyState === 'interactive' || document.readyState === 'complete') {
        doInitTrans();
    } else {
        window.addEventListener('DOMContentLoaded', doInitTrans, { once: true });
    }
}
```

| 菜单动作 | 调用路径 | 状态变化 | 失败行为 |
| --- | --- | --- | --- |
| 切换正则 | `createMenuCommand` → `resetTransCache` → `traversePage` | `featureSet.enable_RegExp` 与 GM 存储 | 遍历异常被 `traversePage` 捕获并记录 |
| 切换描述翻译 | `createMenuCommand` → `mountDescButton` / 移除按钮 | `featureSet.enable_transDesc` 与 GM 存储 | 选择器缺失时不挂载 |
| 记录未命中 | `MissedTermsManager.record` / `cleanup` | 按 pathname 写入 `missedTerms` | 非开发者模式不注册菜单 |

**设计与实践**

- 核心设计：初始化只注册入口与监听，不在顶层访问 body；所有页面写入都推迟到 `applyPage`。
- 不变量：`I18N` 未加载就抛错并停止；`document.body` 为空时 `applyPage` 直接返回，不建立配置。
- 可迁移：把“事件已发生”与“事件未发生”统一到 `readyState` 分支。适用条件是脚本注入时机不可控；代价是多一次状态判断；更简单的替代是只监听 `DOMContentLoaded`，但会漏掉晚注入；最小契约是入口幂等。
- 边界测试：在 `readyState=complete` 时注入脚本，仍应翻译标题与正文；`I18N` 缺失时应抛错而不是静默跳过。

##### 组件 A2：页面识别与页面配置

```mermaid
flowchart TD
    accTitle: 页面类型识别与页面配置构建
    A([当前 URL]):::entry --> B{元数据可用}:::core
    B -->|是| C[按元数据分类]:::core
    B -->|否| D{仓库路径回退}:::core
    D -->|是| G{词库有页面块}:::core
    D -->|否| F[按站点路径匹配]:::core
    F --> G
    C --> G
    G -->|是| H[[构建页面配置]]:::ok
    G -->|否| X([配置置空]):::danger
```

`detectPageType()` 先看站点域名、`body` class 与 `analytics-location` 元数据；Turbo 导航期间元数据会短暂缺失，此时才用 `isFallbackRepositoryPath()` 按路径回退，并用 `RESERVED_ROOTS` 排除 `settings`、`notifications` 等固定首段。识别结果必须同时满足路径匹配和 `I18N[LANG][pageType]` 存在，否则返回 `false`；==失败时 `pageConfig` 必须置空==。

```js
// main.user.js：页面类型变化才重建配置；同类型翻页只更新路径，复用词库与缓存
function updatePageConfig(trigger) {
    const newType = detectPageType();
    if (!newType) {
        State.pageConfig = null; // 未知路由不能沿用旧配置
    } else if (newType !== State.pageConfig?.currentPageType) {
        State.pageConfig = buildPageConfig(newType);
    } else {
        State.pageConfig.currentPath = window.location.pathname;
    }
    console.log(`【Debug】${trigger}触发, 页面类型为 ${State.pageConfig?.currentPageType}`);
}
```

```mermaid
classDiagram
    accTitle: 运行时对象与页面配置的依赖关系
    class I18N {
        +conf
        +locale
    }
    class Locale {
        +public
        +pageBlocks
    }
    class PageConfig {
        +currentPageType
        +staticDict
        +regexpRules
        +regexpPrefilters
        +transCache
    }
    class State {
        +featureSet
        +pageConfig
        +pendingMutations
        +observedBody
    }
    class MissedTermsManager {
        +data
        +record()
        +cleanup()
        +save()
    }
    I18N *-- Locale
    Locale ..> PageConfig : buildPageConfig
    State o-- PageConfig
    State ..> MissedTermsManager : 未命中记录
```

图映射的是 IIFE 内的运行时对象与函数，不是 ES class：`Locale` 对应 `I18N[CONFIG.LANG]`，`pageBlocks` 是实际页面词块的集合；`PageConfig` 由 `buildPageConfig` 返回；`State.pageConfig` 持有它；`MissedTermsManager` 是单例对象，仅在未命中记录开关启用时被调用，菜单只在开发者模式暴露。类型约束主要靠这些对象的字段约定，运行时检查集中在 `pageType` 存在性与 `I18N` 页面块存在性。

```js
// main.user.js 节选：合并公共块与页面块，并为每条正则生成前置字面量
function buildPageConfig(pageType) {
    const conf = I18N.conf;
    const dict = I18N[CONFIG.LANG];
    const pageDict = dict[pageType] || {};
    const pickSelectors = key => [...(conf[key]['*'] || []), ...(conf[key][pageType] || [])];
    const regexpRules = [
        ...(pageDict.regexp || []),
        ...(dict.public.regexp || []),
    ];
    return {
        currentPageType: pageType,
        currentPath: window.location.pathname,
        staticDict: { ...dict.public.static, ...(pageDict.static || {}) },
        regexpRules,
        regexpPrefilters: regexpRules.map(([pattern]) => getRequiredLiteral(pattern)),
        ignoreMutationSelectors: pickSelectors('ignoreMutationSelectorPage').join(', '),
        ignoreSelectors: pickSelectors('ignoreSelectorPage').join(', '),
        characterData: (conf.characterDataPage || []).includes(pageType),
        transSelectors: [...(dict.public.selector || []), ...(pageDict.selector || [])],
        transCache: new Map(),
    };
}
```

**设计与实践**

- 核心设计：页面类型是词库选择键，公共块与页面块在构建时合并；同类型翻页只更新 `currentPath`。
- 不变量：未知页面必须 `pageConfig=null`；`transCache` 与页面类型绑定，不能跨类型复用。
- 可迁移：把“路由识别”和“规则构建”分开。适用条件是页面类型多、规则大；代价是每次导航多一次轻量识别；更简单的替代是每次导航都重建，但会重新展开词库；最小契约是识别失败返回 `null`。
- 边界测试：从已识别仓库页跳到未知路由，旧配置必须清空；随后到来的 mutation 不应继续翻译；同类型仓库之间跳转不应重新调用 `buildPageConfig`。

**子系统 A 的设计与实践**

A1 负责生命周期入口与全局开关，A2 负责把 URL 变成可执行的页面配置；两者共同保证“翻译只在有效配置下发生”。这里的设计理念是**把不确定性收敛到入口**：事件何时来、body 是否存在、页面是否认识，都在 A 子系统解决，后面的遍历器不必重复判断。

```mermaid
flowchart TD
  accTitle: 入口归一化如何统一页面配置
  N0["触发源"]
  N1["入口归一化"]
  N2["配置对象"]
  N3["applyPage"]
  N4["未知路由"]
  N5["幂等契约"]
  N0 -->|"初始化、导航或菜单触发"| N1
  N1 -->|"选择页面配置"| N2
  N2 -->|"应用配置"| N3
  N3 -->|"未知路由清空配置"| N4
  N3 -->|"同 URL 仅全量遍历一次"| N5
```

可迁移的工程实践是用“入口归一化 + 配置对象”替代分散的 if 判断。适用条件是触发源多（初始化、导航、菜单）；代价是配置对象字段较多、需要维护失效规则；更简单的替代是每个事件各自翻译；最小实现要保留 `applyPage` 幂等与“未知路由清空配置”两条契约。边界测试：同一 URL 连续触发 `DOMContentLoaded` 与 `turbo:load`，只全量遍历一次。

#### 子系统 B：DOM 翻译与动态适配

##### 组件 B1：DOM 翻译引擎

```mermaid
flowchart TD
    accTitle: DOM 遍历中的过滤与节点分派
    A([根节点]):::entry --> B[遍历节点树]:::core
    B --> C{命中忽略规则}:::core
    C -->|是| X[跳过整棵子树]:::danger
    C -->|否| D{节点类型}:::core
    D -->|文本| E[翻译文本节点]:::core
    D -->|元素| F[翻译属性与时间]:::core
    E --> G([写回 DOM]):::ok
    F --> G
```

`traverseNode` 用 `TreeWalker` 一次走过元素与文本节点；过滤器对命中 `ignoreSelectors` 的元素返回 `FILTER_REJECT`，直接跳过整棵子树，还会跳过面包屑里的账号名/仓库名链接。文本节点超过 500 字符、位于 `TEXTAREA` 子节点时直接返回；元素节点按标签分派，只改界面属性与 `RELATIVE-TIME` 的 shadowRoot。

```js
// main.user.js 节选：按标签分派，输入框只碰界面属性，文本域子文本由文本节点分支拦截
function handleElementNode(node) {
    switch (node.tagName) {
        case "RELATIVE-TIME":
            if (node.shadowRoot) transTimeElement(node.shadowRoot);
            return;
        case "INPUT":
        case "TEXTAREA":
            transElementAttrs(node, 'ariaLabel');
            if (/^(?:button|submit|reset)$/.test(node.type)) {
                transElementAttrs(node.dataset, 'confirm');
                transElementAttrs(node, 'value');
            } else {
                transElementAttrs(node, 'placeholder');
            }
            return;
        case "BUTTON":
            transElementAttrs(node, ['title', 'cancelConfirmText']);
            transElementAttrs(node.dataset, ['confirm', 'confirmText', 'confirmCancelText', 'disableWith', 'visibleText']);
            break;
        case "A":
        case "SPAN":
            transElementAttrs(node, 'title');
            transElementAttrs(node.dataset, 'visibleText');
            break;
    }
    if (typeof node.className === 'string' && node.className.includes('tooltipped')) {
        transElementAttrs(node, 'ariaLabel');
    }
}
```

**设计与实践**

- 核心设计：先过滤再分派，写回目标限定在文本节点与界面属性。
- 不变量：不翻译代码、用户名、用户内容与输入值；按钮型 `input` 的 `value` 是例外，因为它是界面文案。
- 可迁移：把“选择器过滤”放进 TreeWalker 过滤器，而不是遍历后再判断。适用条件是子树级忽略多；代价是过滤器要正确理解 `FILTER_REJECT`；替代是遍历后判断，简单但会走更多节点；最小契约是只对确定不需要后代的子树返回 `FILTER_REJECT`。
- 边界测试：README 正文里的英文不应被翻译；导航按钮的 `aria-label` 应被翻译；`TEXTAREA` 的默认值不应被改写。

##### 组件 B2：动态页面适配

```mermaid
flowchart TD
    accTitle: DOM 变更的帧批处理路径
    A([DOM 变更]):::entry --> B[观察器回调]:::core
    B --> C{已排期}:::core
    C -->|是| D[追加批次]:::warn
    C -->|否| E[安排帧末处理]:::warn
    D --> F[(待处理批次)]:::store
    E --> F
    F --> G[过滤并祖先去重]:::core
    G --> H([遍历顶层节点]):::ok
```

MutationObserver 回调不直接遍历：它先把记录 push 进 `pendingMutations`，用 `requestAnimationFrame` 合并到帧末；`processMutations` 只取新增节点、变化的属性，以及页面开启 `characterData` 时的文本节点，按忽略选择器过滤后做祖先去重。`flushMutationBatch` 在 `finally` 里 `takeRecords()`，丢掉本次同步写入产生的回流记录；==同一帧只处理一次，脚本写入不得回流==。

```js
// main.user.js：一帧只排一次；换 body 时取消旧批次，避免处理已断开的节点
function scheduleMutationFlush() {
    if (State.mutationFlush) return;
    if (typeof window.requestAnimationFrame === 'function') {
        const id = window.requestAnimationFrame(flushMutationBatch);
        State.mutationFlush = {
            cancel() {
                window.cancelAnimationFrame?.(id);
            },
        };
    } else {
        flushMutationBatch();
    }
}

function resetMutationBatch() {
    State.pendingMutations = [];
    if (State.mutationFlush) {
        State.mutationFlush.cancel();
        State.mutationFlush = null;
    }
}
```

**设计与实践**

- 核心设计：回调只攒批，帧末统一处理；换 body 必须取消旧批次并断开旧观察器。
- 不变量：同一帧的多次回调只处理一次；脚本自身写入不能回流成下一批突变。
- 可迁移：帧批处理适合高频 DOM 写入。适用条件是变更密集且翻译成本高；代价是译文晚一帧；更简单的替代是回调内同步遍历；最小契约是批次有界、可取消、能丢弃自写记录。
- 边界测试：同一帧两次回调只处理一次；换 body 后旧批次不得处理；脚本写入译文后下一帧不应再次遍历同一节点。

**子系统 B 的设计与实践**

B1 负责“怎么翻”，B2 负责“什么时候翻、翻哪些”；两者共同保证增量变更不会重复遍历，脚本自身写入不会形成死循环。这里的设计理念是**把写入频率与 DOM 事件解耦**：观察器只收集事实，帧末再决定处理哪些顶层节点。

可迁移的工程实践是“过滤器 + 批次调度”。适用条件是页面由框架高频更新；代价是延迟一帧与自写回流处理；更简单的替代是每次回调同步遍历；最小实现要保留批次取消与自写丢弃两条契约。边界测试：脚本写入后下一帧不应再次遍历同一节点；换页时旧观察器必须断开。

#### 子系统 C：远程翻译与词库发布

##### 组件 C1：远程简介翻译

```mermaid
stateDiagram-v2
    accTitle: 描述翻译按钮的请求与失败恢复
    [*] --> 可点击
    可点击 --> 请求中: 点击
    请求中 --> 已显示: 成功
    请求中 --> 可点击: 失败或空文本
    请求中 --> 请求中: 超时未决
    已显示 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 可点击 | 初始、失败或空文本 | 按钮可用，点击才发请求 | 点击翻译 |
| 请求中 | 文本非空，点击后 | `disabled=true`，阻止重复点击 | 等待响应 |
| 已显示 | Promise resolve | 移除按钮，插入结果节点 | 重新加载或重新挂载 |
| 请求中 | 10 秒超时且无 `ontimeout` | 可能一直 disabled，状态停在请求中 | 需实测并补超时回调 |

`transDesc` 为每个描述元素在 `after` 插入按钮，并用 `nextElementSibling` 检查 `.translate-button` 或 `.translation-result`，避免 React 重渲染后重复挂载。点击后按钮先 `disabled`，空文本直接恢复；非空则请求讯飞，成功时 `showTransResult` 用 `textContent` 插入译文并移除按钮，失败时 catch 恢复按钮；==同一按钮在请求中不可重复点击==。

```js
// main.user.js：请求失败以 reject 结束；但只注册了 onerror，超时走独立回调
async function requestRemoteTrans(text) {
    const { url_api, method, headers, getRequestData, responseIdentifier } =
        CONFIG.TRANS_ENGINES[State.transEngine];
    const requestData = getRequestData(text);

    const responseText = await new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
            method,
            url: url_api,
            headers,
            data: method === 'POST' ? JSON.stringify(requestData) : null,
            params: method === 'GET' ? requestData : null,
            timeout: 10000,
            onload: res => resolve(res.responseText),
            onerror: reject,
        });
    });

    const result = getNestedProperty(JSON.parse(responseText), responseIdentifier);
    if (!result) throw new Error('翻译结果无效');
    return result;
}
```

**设计与实践**

- 核心设计：用户触发、按钮级互斥、结构模板与不可信文本分离。
- 不变量：同一按钮请求中不可重复点击；API 文本只用 `textContent` 写入，不能当 HTML 解析。
- 可迁移：把“请求状态”放在按钮元素上，而不是全局变量。适用条件是单元素单请求；代价是 UI 与逻辑耦合；更简单的替代是全局 loading；最小契约是失败后恢复可点击。
- 边界测试：连续点击两次只发一次请求；响应含 HTML 时按文本显示；超时后按钮应恢复可点击（当前实现需先补 `ontimeout`）。

##### 组件 C2：懒加载词库

```mermaid
flowchart TD
    accTitle: 页面词块的按需构建
    A([访问页面词块]):::entry --> B{已构建}:::core
    B -->|是| C([返回缓存对象]):::ok
    B -->|否| D[执行 build 函数]:::core
    D --> E[(缓存构建结果)]:::store
    E --> C
```

`locals.js` 有 290 个可枚举词块键（含公共块与别名）、约 2.2 MB；如果求值时就展开全部对象，启动成本会落在每次页面加载上。`defineI18nPage` 用 `Object.defineProperty` 的 getter 登记 builder，首次访问才执行 `build()` 并把结果缓存在闭包；`defineI18nAlias` 让别名页面共享目标对象。`buildPageConfig` 访问 `dict[pageType]` 与 `dict.public` 时才触发构建。

```js
// locals.js：把页面词块从“求值时展开”改为“首次访问时构建”
function defineI18nPage(locale, name, build) {
    let value;
    let ready = false;
    Object.defineProperty(locale, name, {
        enumerable: true,
        configurable: true,
        get() {
            if (!ready) {
                value = build();
                ready = true;
            }
            return value;
        },
    });
}
```

**设计与实践**

- 核心设计：词库是数据，构建是惰性的；页面类型是构建键。
- 不变量：同一个页面块只构建一次；别名共享对象，不能各自修改。
- 可迁移：大字典按页面分块 + getter 懒加载。适用条件是启动时只用一小部分数据；代价是首次访问抖动；更简单的替代是构建期拆文件按需加载，但需要额外请求；最小契约是 getter 幂等。
- 边界测试：首次访问返回对象，第二次访问同一引用；别名与目标引用相等；未访问页面块不会在脚本求值时展开。

##### 组件 C3：发布流水线

```mermaid
flowchart TD
    accTitle: 词库从开发版到多语言产物的发布路径
    A([词库变更]):::entry --> B{检测到变更}:::core
    B -->|否| X([结束]):::warn
    B -->|是| C[更新开发版版本]:::core
    C --> D[OpenCC 转繁体]:::core
    D --> E[提交多语言产物]:::core
    C --> F[镜像站脚本]:::core
    F --> E
    E --> G([gh-pages 发布]):::ok
```

开发版、南大镜像、繁体版和 GreasyFork 稳定版不是运行时互相调用，而是发布流水线生成的独立产物。周一（北京时间）的 `main.user.js_version_update_and_sync_zh-TW.yaml` 检测 `locals.js` 是否变化，用文件日期更新版本号，复制出南大镜像脚本，再用 OpenCC 与 `script/t2s-convert.pl` 生成繁体词库；另一条 `locals(greasyfork).js_update.yaml` 在周四 UTC（北京时间周五凌晨）把上一次开发版词库同步到 GreasyFork。

```yaml
# .github/workflows/main.user.js_version_update_and_sync_zh-TW.yaml 节选
- name: Sync locals.js -> locals_zh-TW.js
  run: |
    opencc -i locals.js -o locals_zh-TW.js -c s2tw.json
    perl ./script/t2s-convert.pl -v locals_zh-TW.js
- name: Update version in main_zh-TW.user.js
  run: |
    locals_js_date="${{ needs.update_main.outputs.locals_js_date }}"
    sed -i -E "
      s/(@version\s*([0-9]+\.){2,3}[0-9]+)(-[0-9]{4}-[0-9]{2}-[0-9]{2})?/\1-$locals_js_date/
      s/(@require.+locals_zh-TW\.js\?v([0-9]+\.){2,3}[0-9]+)(-[0-9]{4}-[0-9]{2}-[0-9]{2})?/\1-$locals_js_date/
    " main_zh-TW.user.js
```

**设计与实践**

- 核心设计：词库与脚本分离发布，版本号由词库日期驱动；开发版与繁体版同源。
- 不变量：修改 `locals.js` 后，开发版与繁体版版本号同步更新；稳定版只在下次同步时变化。
- 可迁移：用 CI 生成多语言、多镜像产物。适用条件是产物多、发布频繁；代价是变体脚本逻辑复制；更简单的替代是单脚本内联词库，体积大但少一次请求；最小契约是版本号可追溯到词库提交。
- 边界测试：修改 `locals.js` 后，开发版与繁体版 `@require` 版本一致；稳定版词库与上一次开发版提交一致。

**子系统 C 的设计与实践**

C1 处理人工远程翻译，C2 负责运行时词库按需展开，C3 负责把词库变成多语言/多镜像产物；三者共同保证“静态翻译不依赖网络，远程失败不污染静态词库，发布产物可追溯”。

可迁移的工程实践是“数据发布与运行时加载分离”。适用条件是词库大、更新频繁；代价是产物与脚本版本耦合；更简单的替代是词库内联；最小实现要保留版本号与词库同源、词块懒构建两条契约。边界测试：词库更新后，开发版脚本 `@require` 的版本号与词库日期一致。

### 核心运行链路

下面沿用全景图的角色名称，追踪三条真实入口：首次载入、Turbo 导航、用户点击简介翻译。

#### 链路一：首次载入

```mermaid
sequenceDiagram
    accTitle: 首次载入从注入到写回译文
    participant M as 脚本管理器
    participant S as 主脚本
    participant I as 词库
    participant D as DOM
    M->>S: 注入脚本并加载词库
    S->>S: init 注册监听
    alt 文档尚未就绪
        D-->>S: DOMContentLoaded
    else 文档已就绪
        S->>S: 直接执行
    end
    S->>S: applyPage
    S->>I: 读取页面词块
    I-->>S: static 与 regexp
    S->>D: TreeWalker 遍历写回
    Note over S,D: 同步遍历；成功后 markPageTraversed
    S->>D: 挂载 MutationObserver
    Note over S: 后续变更由观察器异步回调
```

首次载入从管理器注入开始，`init` 只注册监听；真正翻译在 `applyPage`。如果 `DOMContentLoaded` 已经错过，`readyState` 分支直接执行；`applyPage` 识别页面、构建配置、挂观察器，然后全量遍历。`traversePage` 只有在遍历成功后才 `markPageTraversed`，失败留给下一次导航重试。

```js
// main.user.js：先做字符白名单，再压缩空白；只替换匹配段，保留前后空白
function transText(text) {
    if (!/[a-zA-Z,.]/.test(text)) {
        return false;
    }
    const trimmedText = text.trim();
    const cleanedText = trimmedText.replace(/\s+/g, ' ');
    const result = fetchTransResult(cleanedText);
    if (result && result !== cleanedText) {
        return text.replace(trimmedText, result);
    }
    return false;
}
```

`transText` 只替换匹配段并保留前后空白，不重建节点，降低对 React 文本节点的破坏。失败时 `traversePage` 捕获异常并记录，不会把失败页面标记为已遍历。

#### 链路二：Turbo 导航与恢复

```mermaid
sequenceDiagram
    accTitle: Turbo 换页与恢复访问的时序
    participant T as Turbo
    participant S as 主脚本
    participant D as DOM
    participant O as 观察器
    T->>S: turbo:visit 记录动作
    T->>S: turbo:before-render 新 body
    S->>O: 预挂到新 body
    T->>D: 替换 body
    T->>S: turbo:render 与 turbo:load
    S->>S: applyPage
    Note over S: 配置与观察器在此提交
    alt restore 且 body 未换
        S->>S: 安排空闲补扫
    else 新页面或 advance
        S->>D: 全量遍历
    end
    S->>D: 翻译标题与选择器
```

Turbo 换页时，`turbo:before-render` 先把观察器挂到尚未插入的新 body，这样 React 水合产生的第一帧变更不会漏掉；`turbo:render` 与 `turbo:load` 都进入 `applyPage`，由 `hasFreshTraversal` 避免同一 URL 与 body 重复全量遍历。恢复访问（`restore`）时，如果 body 仍是上次观察的那一个，就不做同步全量遍历，改为 `requestIdleCallback` 空闲补扫。

```js
// main.user.js：先挂观察器再让 Turbo 替换 body，render/load 复用同一入口
function setupTurboEvents() {
    document.addEventListener('turbo:visit', event => {
        State.visitAction = event.detail?.action || null;
    });
    document.addEventListener('turbo:before-render', event => {
        const newBody = event.detail?.newBody;
        if (newBody) attachMutationObserver(newBody);
    });
    document.addEventListener('turbo:render', () => handleTurboLoad());
    document.addEventListener('turbo:load', () => {
        handleTurboLoad();
        State.visitAction = null;
    });
}
```

`handleUrlChange` 对同路由且 body 未更换的情况直接返回，这覆盖了 bfcache 原样恢复；只有 body 换了才走 `handleTurboLoad`。因此“是否同一页面”判断的是观察目标身份，不是缓存命中。

#### 链路三：远程简介翻译

```mermaid
sequenceDiagram
    accTitle: 简介翻译请求的成功与失败分支
    participant U as 用户
    participant B as 翻译按钮
    participant S as 主脚本
    participant A as 讯飞接口
    participant D as DOM
    U->>B: 点击翻译
    B->>S: handleTransClick
    S->>B: 禁用按钮
    Note over S: 异步单次请求；成功才移除按钮
    S->>A: POST 简介文本
    alt 响应有效
        A-->>S: 返回 JSON
        S->>D: 插入译文文本
        S->>B: 移除按钮
    else 响应无效或网络错误
        A-->>S: 错误
        S->>B: 恢复可点击
    end
    Note over S: 超时未注册 ontimeout，可能停在请求中
```

点击后按钮先禁用，空文本直接恢复；请求成功才移除按钮并插入结果，失败则 catch 恢复按钮。`showTransResult` 把配置里的引擎名和 URL 放进模板，但 API 返回的译文只用 `textContent` 写入，避免把响应当 HTML 解析。`requestRemoteTrans` 的 `timeout` 只设置了 10 秒，没有注册 `ontimeout`；按管理器文档，超时是独立回调，因此超时分支存在未决风险。::warning[未注册 ontimeout 时按钮可能一直禁用]

```js
// main.user.js 节选：结构模板由常量拼接，API 文本只走 textContent
const resultContainer = document.createElement('div');
resultContainer.className = 'translation-result';
// ... 这里插入由常量 name/url 组成的说明节点
resultContainer.querySelector('.translation-content').textContent = result;
button.remove();
element.after(resultContainer);
```

这段代码把“结构模板”和“不可信文本”分开：模板由常量拼接，译文走 `textContent`。代价是结果容器仍用 `innerHTML`，如果未来把 URL 或引擎名改成用户可控值，需要改为 DOM API。

## 关键机制与设计取舍

下面四项机制决定系统行为；源码事实与设计推断分开标注。

### 机制：静态优先、正则后置与负缓存

读图目标：看清一次文本查询如何结束，以及缓存和预过滤在哪些分支生效。

```mermaid
flowchart TD
    accTitle: 静态词表优先的翻译查找链
    A([文本进入]):::entry --> B{缓存命中}:::core
    B -->|是| Z([返回结果]):::ok
    B -->|否| C{静态词表}:::core
    C -->|命中| H[写入缓存]:::core
    C -->|未命中| D{正则开启}:::core
    D -->|关闭| H
    D -->|开启| E{预过滤}:::core
    E -->|跳过| H
    E -->|执行| F[正则替换]:::core
    F --> H
    H --> Z
```

查找顺序是静态词表 → 正则 → 写缓存；==缓存同时存命中和未命中（`false`）==，规则或开关变化时必须失效。正则前先用 `regexpPrefilters` 做字面量预过滤：只有长度至少 4、无 `i`、无 `|`、无前后向断言、未被可选量词修饰的连续字母段才会被提取；提取失败就返回 `null`，规则照常执行。

```js
// main.user.js 节选：false 也是有效缓存值，必须用 !== undefined 判断
function fetchTransResult(text) {
    if (!State.pageConfig) return false;
    const pageConfig = State.pageConfig;
    const cache = State.featureSet.enable_missedTerms ? null : pageConfig.transCache;
    if (cache) {
        const cached = cache.get(text);
        if (cached !== undefined) return cached;
    }
    let result = false;
    const staticResult = pageConfig.staticDict[text];
    if (typeof staticResult === 'string') {
        result = staticResult;
    } else if (State.featureSet.enable_RegExp) {
        for (let index = 0; index < pageConfig.regexpRules.length; index += 1) {
            const required = pageConfig.regexpPrefilters?.[index];
            if (required && !text.includes(required)) continue;
            const [pattern, replacement] = pageConfig.regexpRules[index];
            const translated = text.replace(pattern, replacement);
            if (translated !== text) {
                result = translated;
                break;
            }
        }
    }
    if (cache) {
        if (cache.size >= TRANS_CACHE_LIMIT) cache.clear();
        cache.set(text, result);
    }
    return result;
}
```

负缓存把未命中文本也记住，避免重复跑完整规则链；代价是规则或开关变化后必须失效。`enable_RegExp` 切换时调用 `resetTransCache`，未命中记录模式则完全绕开缓存以保证每次查询都记账。

源码事实是 `test/regexp-prefilter.test.cjs` 用真实词库语料对比过滤前后结果；设计推断是缓存上限 5000 后整表清空，而非 LRU，说明作者优先实现简单与内存有界，接受突发重算。预过滤必须保守：任何可能不出现的字面量都不能当作必要条件，否则会漏翻。

### 机制：React 提交后再挂描述按钮

读图目标：对比提交前插入与水合完成后挂载的结果差异。

```mermaid
sequenceDiagram
    accTitle: React 水合与描述按钮挂载时机
    participant R as React
    participant D as DOM
    participant S as 主脚本
    participant P as PerformanceObserver
    alt 提交前插入
        S->>D: 插入翻译按钮
        D-->>R: 水合结构不一致
        R->>D: 重渲染并移除按钮
    else 提交后挂载
        R->>D: 写入 commit mark
        P-->>S: 收到 react-root commit
        S->>D: 插入翻译按钮
    end
    D-->>S: 浮层新增描述节点
    S->>D: 批次补挂按钮
    Note over S: 提交后挂载；浮层由批次补挂
```

仓库页是 SSR HTML + React 19。若在 hydration 前插入按钮，React 发现结构不一致会丢弃 SSR 树并客户端重渲染，按钮消失；源码注释与 `docs/github-react.md` 记录了实测。脚本改用 `PerformanceObserver` 监听 `react-root:commit:` 前缀的 performance mark，==按钮必须等 React 提交后再挂==；浮层/下拉不触发 root commit，由 mutation 批次里的 `batchAddedDesc` 补挂。

```js
// main.user.js：只监听单个 type 才能回放注册前的 mark；前缀匹配兼容不同 root 名
function watchReactCommits() {
    if (typeof PerformanceObserver !== 'function') return;
    try {
        new PerformanceObserver((list) => {
            if (list.getEntries().some(entry => entry.name.startsWith('react-root:commit:'))) {
                safe(mountDescButton, '描述翻译')();
            }
        }).observe({ type: 'mark', buffered: true });
    } catch (e) {
        console.error('[GitHub 中文化插件] React 提交监听失败:', e);
    }
}
```

```js
// main.user.js：只有新增节点里包含描述时才补挂，移除节点不触发
function batchAddedDesc(batch, selector) {
    return batch.some(({ addedNodes }) =>
        [...addedNodes].some(node =>
            node.nodeType === 1 &&
            (node.matches(selector) || node.querySelector(selector))));
}
```

这是典型的“利用宿主内部信号”的取舍：commit mark 不是公开 API，GitHub 改埋点就会静默失效；降级路径是 `PerformanceObserver` 不可用时在载入时挂载，代价是可能触发一次 mismatch 重渲染。源码没有为这个开关暴露用户选项。

源码事实是仓库用 `docs/github-react.md` 记录了探针与实测对照；设计推断是作者宁可依赖内部 mark，也不接受每次载入都触发 hydration mismatch。这个取舍适合高频更新的第三方页面，但需要监控宿主升级并准备降级。

### 机制：帧批处理与自写回流抑制

读图目标：看清一帧内的变更如何合并，以及脚本自己的写入为何不会回流。

```mermaid
sequenceDiagram
    accTitle: 一帧内的变更合并与自写记录丢弃
    participant D as DOM
    participant O as 观察器
    participant S as 主脚本
    participant F as 帧回调
    D->>O: 多次 DOM 变更
    O->>S: 回调 push 批次
    S->>F: requestAnimationFrame
    F-->>S: 帧末触发 flush
    S->>D: 遍历并写入译文
    D-->>O: 自写变更进入队列
    S->>O: takeRecords 取走并丢弃
    Note over S: 页面异步渲染在回调后仍会被观察
```

MutationObserver 回调只负责 push 与排期；`flushMutationBatch` 在帧末一次性处理。`processMutations` 过滤忽略区域后，只保留没有祖先也在集合里的顶层节点；`flushMutationBatch` 在 `finally` 里 `takeRecords()`，把本次遍历同步写入产生的记录从队列里取走，避免下一帧再次翻译自己的译文；==自写记录不能回流成下一批==。

```js
// main.user.js：先处理批次，再在 finally 丢弃本次同步写入产生的记录
function flushMutationBatch() {
    State.mutationFlush = null;
    if (!State.pendingMutations.length) return;
    const batch = State.pendingMutations;
    State.pendingMutations = [];
    if (!State.pageConfig) return;
    try {
        processMutations(batch);
        if (State.pageConfig.currentPageType === 'repository' &&
            batchAddedDesc(batch, CONFIG.DESC_SELECTORS.repository)) {
            mountDescButton();
        }
    } finally {
        State.mutationObserver?.takeRecords();
    }
}

// processMutations 的祖先去重：祖先也在集合里时只遍历祖先
const topNodes = new Set();
for (const node of nodesToProcess) {
    let ancestor = node.parentElement;
    while (ancestor && !nodesToProcess.has(ancestor)) ancestor = ancestor.parentElement;
    if (!ancestor) topNodes.add(node);
}
```

`takeRecords()` 的语义是取走当前所有待处理记录，不只是脚本自己的；源码假设页面异步渲染发生在回调之后。如果页面在同一回调栈里同步改 DOM，这些记录也可能被一起丢弃。::warning[takeRecords 会一并取走页面同步写入的记录] 材料未说明有额外保护；更稳妥的实现可以按写入前后打标或缩小批次范围。

从代码推断，设计取舍是用一次全量 `takeRecords()` 换取实现简单与死循环免疫；代价是对“同步页面变更”不够精确。这个模式适合脚本是主要 DOM 写入方的场景，若页面与脚本同时高频写入，应改为只丢弃已知自写节点产生的记录。

### 机制：导航生命周期与恢复访问

读图目标：看清 URL 变化、body 替换与恢复访问分别落到哪个状态。

```mermaid
stateDiagram-v2
    accTitle: 页面导航与恢复访问的生命周期
    [*] --> 未识别
    未识别 --> 已应用: 识别成功
    已应用 --> 观察中: 挂载观察器
    观察中 --> 已应用: URL 变化
    观察中 --> 恢复补扫: 恢复访问
    恢复补扫 --> 观察中: 补扫完成
    观察中 --> 已失效: body 被替换
    已失效 --> 已应用: 新页面载入
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未识别 | 路由未匹配或缺词块 | `pageConfig=null`，观察器仍可挂载 | 换页后重新识别 |
| 已应用 | `applyPage` 完成 | 页面配置存在，可能已全量遍历 | 等待增量或导航 |
| 观察中 | 观察器绑定当前 body | 增量变更进入批次 | DOM 变化或导航 |
| 恢复补扫 | `visitAction=restore` 且预挂观察器 | 不做同步全量遍历，空闲补扫 | 等待空闲回调 |
| 已失效 | body 被替换 | 旧观察器断开，批次取消 | `turbo:load` 重新应用 |

`applyPage` 是唯一入口：它先 `updatePageConfig`，再确保观察器挂在当前 body，然后决定是否全量遍历。恢复访问时，`visitAction === 'restore'` 且观察器已预挂，就跳过同步遍历，交给空闲补扫；`scheduleIdleTraversal` 会再次检查 `observedBody === document.body`，避免空闲回调落在已经换页的旧文档上。

```js
// main.user.js：统一入口；restore 且预挂观察器时让位给空闲补扫
function applyPage(reason) {
    if (!document.body) return;
    State.currentURL = window.location.href;
    updatePageConfig(reason);
    const preAttached = State.observedBody === document.body && !!State.mutationObserver;
    if (!preAttached) setupMutationObserver();
    const pageConfig = State.pageConfig;
    if (!pageConfig) return;
    if (State.visitAction === 'restore' && preAttached) {
        scheduleIdleTraversal();
    } else if (!hasFreshTraversal()) {
        traversePage('页面遍历');
    }
    safe(transTitle, '标题翻译')();
    safe(transBySelector, '选择器翻译')();
    if (pageConfig.currentPageType !== 'repository' || typeof PerformanceObserver !== 'function') {
        safe(mountDescButton, '描述翻译')();
    }
}
```

==body 身份决定观察器是否还有效==；判断“同一页面”用的是 body 身份与 URL，不是缓存命中；这能区分 Turbo 替换 body 与 bfcache 原样恢复。代价是页面如果只改 DOM 不换 body，仍会被当作同一页面，需要观察器接住变化。

从代码推断，设计取舍是让 body 身份承担“观察器是否还有效”的判据：body 换了，旧观察器就失效；body 没换，译文和观察器都还在。`test/navigation-history.test.cjs` 覆盖了 Turbo 换 body、前进后退、bfcache 原样恢复与连续历史操作。

## 实践建议与设计启示

### 迁移对照表

| 原项目约束 | 可保留原则 | 换场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 页面类型多、词库约 2.2 MB | 按页面类型懒构建，公共块与页面块合并 | 把页面键换成租户、路由或功能模块；别名共享只读 | 首次访问只构建目标块；同类型切换不重建 |
| DOM 高频变更 | 帧批处理、祖先去重、丢弃自写记录 | 批次要可取消；多写入方时改为精确标记 | 同帧多次回调只处理一次；脚本写入不回流 |
| React 水合会覆盖 DOM | 在宿主提交后写 DOM，保留 mutation 兜底 | 优先用框架公开生命周期；内部埋点要监控 | 注入按钮在重渲染后仍存在 |
| 词库远程加载 | 数据与逻辑分离，版本号绑定词库提交 | 用 CDN、包版本或哈希；CI 生成多语言产物 | 版本号与词库提交一致；旧版本可回滚 |
| 远程 API 可能失败 | 按钮互斥、文本安全写入、失败可重试 | 补 `ontimeout`、AbortController 与重试上限 | 超时后按钮恢复；重复点击只发一次 |

### 最小接入与运行边界

```mermaid
flowchart TD
    accTitle: 从安装到看到译文的最小接入路径
    A([安装脚本管理器]):::entry --> B[新建用户脚本]:::core
    B --> C[/脚本元数据/]:::core
    C --> D[(词库文件)]:::store
    D --> E[刷新 GitHub 页面]:::core
    E --> F{出现译文}:::warn
    F -->|是| G([接入完成]):::ok
    F -->|否| H([查控制台与页面类型]):::danger
```

最小接入只需要一个脚本管理器、一份脚本元数据和一份词库。`@require` 让管理器在脚本执行前加载 `I18N`；`@run-at document-start` 让脚本尽早注册监听；`@grant` 暴露 GM API；`@connect` 允许跨域访问讯飞。本地调试时把 `@require` 改成 `file:///.../locals.js`，并在管理器里允许访问本地文件。

```js
// main.user.js 节选：接入契约集中在元数据；本地调试只替换 @require 路径
// ==UserScript==
// @name         GitHub 中文化插件
// @version      1.9.4.6-2026-12-17
// @match        https://github.com/*
// @match        https://gist.github.com/*
// @require      https://raw.githubusercontent.com/maboloshi/github-chinese/gh-pages/locals.js?v1.9.4.6-2026-12-17
// @run-at       document-start
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        GM_notification
// @connect      fanyi.iflyrec.com
// ==/UserScript==
```

元数据是接入契约：`@require` 的版本号与词库日期绑定，`@run-at` 决定初始化时机，`@grant` 决定哪些 API 可用。少一个 grant，菜单或远程翻译就会在运行时失败；`@connect` 缺失则跨域请求被管理器拦截。

```mermaid
flowchart TD
    accTitle: 运行边界与跨域调用
    subgraph Browser[浏览器进程]
        M[脚本管理器]:::entry
        S[主脚本]:::core
        D[GitHub 页面]:::core
        G[(GM 存储)]:::store
    end
    subgraph Remote[远程服务]
        L[(词库 CDN)]:::store
        A[讯飞接口]:::external
    end
    subgraph CI[发布环境]
        W[发布工作流]:::async
    end
    W --> L
    M --> S
    S --> D
    S --> G
    S --> A
    L -.-> S
```

运行边界只有浏览器进程与远程服务：浏览器内脚本直接读写 DOM，通过 GM API 访问存储与跨域请求；词库由 CDN/镜像提供，发布由 Actions 生成。没有自建后端，也没有数据库；这意味着已缓存的静态词库仍可用，远程简介翻译不可用。

```mermaid
sequenceDiagram
  accTitle: 扩展宿主如何注入脚本
  participant N0 as "扩展宿主"
  participant N1 as "词库与脚本"
  participant N2 as "CDP"
  participant N3 as "页面脚本"
  participant N4 as "GM 兼容层"
  participant N5 as "页面 CSP"
  N0 ->> N1 : 拉取词库与脚本
  N0 ->> N2 : 调用注入接口
  N2 ->> N3 : 改为 document-end 注入
  N3 ->> N5 : 规避页面 CSP
  N0 ->> N4 : 内置 GM 兼容层
```

`vscode-extension` 走另一条注入路径：扩展宿主拉取词库与脚本，通过 CDP `Page.addScriptToEvaluateOnNewDocument` 注入，并内置 GM 兼容层。它把 `document-start` 改成 `document-end` 语义，规避页面 CSP；这条路径不在用户脚本元数据里，而是另一套部署形态。

```mermaid
flowchart TD
    accTitle: 用户脚本扩展与构建期翻译的选择条件
    A([目标内容]):::entry --> B{第三方动态页面}:::core
    B -->|否| C([构建期生成]):::ok
    B -->|是| D{需要强隔离分发}:::core
    D -->|是| E([浏览器扩展]):::ok
    D -->|否| F([用户脚本]):::ok
```

选型时先看内容是否由第三方动态渲染，再看是否需要强隔离与团队分发。用户脚本适合快速接入和跨管理器；浏览器扩展适合需要 CDP、权限隔离或内置 GM 垫片的场景；构建期生成适合内容稳定、可预先生成译文的站点。

### 排障路径

```mermaid
flowchart TD
    accTitle: 页面翻译异常的排查顺序
    A([页面无译文或按钮消失]):::entry --> B{词库已加载}:::core
    B -->|否| C([查词库与网络]):::danger
    B -->|是| D{页面类型识别}:::core
    D -->|否| E([查 URL 与页面词块]):::danger
    D -->|是| F{观察器已挂载}:::core
    F -->|否| G([查页面与导航]):::danger
    F -->|是| H([查忽略规则与提交]):::warn
```

排障顺序从“数据是否加载”到“页面是否识别”再到“观察器是否挂上”，最后才查忽略规则与 React 提交。这样能避免一上来就改选择器，却忽略 `I18N` 未加载或 URL 未识别这类更早的失败。

远程翻译失败单独看：先看按钮是否一直 disabled（超时未回调），再看响应 JSON 是否有 `biz[0].sectionResult[0].dst`，最后看 `@connect` 与网络。`showTransResult` 只在 Promise resolve 后移除按钮，所以请求挂起会表现为按钮一直不可点。

**已知限制**

- 当前 HEAD 运行 `npm test`：128 项中 126 通过，2 项失败均指向 `main(nju.edu).user.js` 的镜像脚本断言；主脚本与镜像脚本由 CI 复制同步，说明测试契约与镜像同步之间存在滞后。
- 稳定版 `main(greasyfork).user.js` 仍为 1.9.2.4 结构、884 行，与开发版 1.9.4.6 不是同一套实现；发布版工作流只同步词库并更新版本号，不合并脚本逻辑。
- 没有浏览器级自动化测试进入 `npm test`；`tools/perf` 需要真实浏览器与登录态，属于手动基准。
- React commit mark 是 GitHub 内部埋点，材料未说明其稳定性承诺。
- `takeRecords` 可能丢弃回调期间页面同步写入的记录，多写入方场景需要更精确的标记。
- 远程翻译 `timeout` 未注册 `ontimeout`，存在超时后 Promise 未决风险；需在目标管理器实测。
- 讯飞接口的服务端协议、限流与返回字段稳定性不在仓库内，材料未说明；脚本只按 `biz[0].sectionResult[0].dst` 取值。

### 设计启示

- 把触发源归一化到一个入口，比在每个事件里复制翻译逻辑更可靠；`applyPage` 的价值在于让初始化、导航、菜单共享同一套配置与遍历判断。
- 大词库、DOM 写入、远程请求分别用懒加载、批处理、按钮互斥隔离；代价是状态更多，但每类状态的失效边界更清楚。
- 依赖宿主内部信号（React commit mark）时，必须保留降级路径并把假设写成可复现文档；否则宿主升级后只会静默失效。

## 参考来源

### 相关高星 GitHub 仓库

- [52cik/github-hans](https://github.com/52cik/github-hans)：原项目，帮助理解用户脚本翻译 GitHub 的起点与历史边界。
- [violentmonkey/violentmonkey](https://github.com/violentmonkey/violentmonkey)：用户脚本管理器实现，帮助理解 GM API 与脚本注入边界。
- [hotwired/turbo](https://github.com/hotwired/turbo)：Turbo Drive 的持久进程与 body 替换语义，对应本文的导航链路。
- [BYVoid/OpenCC](https://github.com/BYVoid/OpenCC)：简繁转换实现，对应发布流水线中的繁体词库生成。

### 相关深度文章与官方资料

- [MutationObserver - MDN](https://developer.mozilla.org/en-US/docs/Web/API/MutationObserver)：`observe`、`takeRecords` 与通知队列语义，是帧批处理与自写丢弃的基础。
- [Document: createTreeWalker() - MDN](https://developer.mozilla.org/en-US/docs/Web/API/Document/createTreeWalker)：`FILTER_REJECT` 的子树语义，解释遍历器为何能跳过忽略区域。
- [Window: requestIdleCallback() - MDN](https://developer.mozilla.org/en-US/docs/Web/API/Window/requestIdleCallback)：空闲补扫与 `timeout` 约束，对应恢复访问路径。
- [PerformanceObserver - MDN](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceObserver)：performance mark 观察机制，对应 React 提交监听。
- [Tampermonkey Documentation: GM_xmlhttpRequest](https://www.tampermonkey.net/documentation.php?q=GM_xmlhttpRequest)：`timeout`、`ontimeout` 与 `onerror` 是分开的回调，帮助判断远程翻译的超时边界。
- [Turbo Handbook: Introduction](https://turbo.hotwired.dev/handbook/introduction)：Turbo Drive 替换 body 的官方说明，对应 `turbo:before-render` 预挂观察器。
- [React hydrateRoot](https://react.dev/reference/react-dom/client/hydrateRoot)：hydration mismatch 的官方解释，对应“提交后再挂按钮”的取舍。
- [Violentmonkey Privileged APIs](https://violentmonkey.github.io/api/gm/)：GM API 的兼容实现与 `GM_xmlhttpRequest` 回调细节。
