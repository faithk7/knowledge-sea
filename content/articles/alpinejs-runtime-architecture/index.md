---
slug: alpinejs-runtime-architecture
title: Alpine.js 运行时架构：属性指令、作用域代理与微任务调度
summary: 从 Alpine.js 3.17.6 源码出发，拆解入口装配、指令分派、作用域求值、响应式调度、DOM 变更观察与 CSP 变体，并用时序图和可复现代码说明关键不变量。
topics:
- open-source
tags:
- architecture
- runtime
- frontend
- reactivity
- csp
language: zh
status: published
access: free
published_at: 2026-12-26T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/alpinejs/alpine
  references:
  - https://deepwiki.com/alpinejs/alpine
  generated_at: 2026-12-26T02:23:48.284Z
---

# Alpine.js 运行时架构导读

## 核心结论

```mermaid
flowchart TD
  accTitle: 状态变化如何写回同一 DOM
  N0["HTML 属性"]
  N1["指令处理器"]
  N2["响应式状态"]
  N3["DOM 节点"]
  N4["微任务调度"]
  N0 -->|"解析成指令"| N1
  N1 -->|"绑定状态"| N2
  N2 -->|"挂到节点"| N3
  N2 -->|"变化入队"| N4
  N4 -->|"写回同一 DOM"| N3
```

Alpine.js 3.17.6 是一个 **DOM 优先**的浏览器运行时：它不维护虚拟 DOM，而是把 HTML 属性解析成指令处理器，把响应式状态挂到 DOM 节点上，再用微任务调度把状态变化写回同一个 DOM。

- **核心概念：属性指令**。`x-data`、`x-on`、`x-model`、`x-for` 等属性既是模板语法，也是运行时事件源；`MutationObserver` 让运行时能感知动态插入、移动和移除的节点。
- **核心概念：作用域代理**。组件数据挂在元素的 `_x_dataStack` 上，表达式通过 `mergeProxies()` 生成的 Proxy 链读取；读取命中最近作用域。
- ==没有虚拟 DOM，DOM 既是模板也是状态承载面==。优势是渐进增强和低接入成本，代价是 DOM 变更、指令清理与观察器自触发必须显式管理。
- ==结构更新先于普通视图更新，且同一 flush 中每个 job 至多执行一次==。调度器按函数引用去重，再按当前 DOM 深度和创建顺序排序 `x-if`、`x-for` 的结构 effect。
- ==节点移动或包裹必须保留 marker，真正移除节点才清理 effect 与监听器==。这套生命周期依赖 `_x_marker`、cleanup 注册表和 `mutateDom()` 的暂停观察。
- **核心概念：键控复用**。`x-for` 先把旧 key 迁移到新 `lookup`，再销毁未被认领的旧节点；复用节点刷新 scope，而不是重建 DOM。
- **核心概念：可替换求值器**。默认求值器用 `AsyncFunction` 和 `with(scope)` 换取完整 JavaScript 语法；`@alpinejs/csp` 用自研 AST 解释器换取 `unsafe-eval` 豁免，同时限制表达式语法。

这些约束共同回答一个问题：当 HTML 本身是可编程介质时，如何让声明式属性与命令式 DOM 变更共存，而不互相触发、重复绑定或泄漏副作用。

## 背景

```mermaid
classDiagram
  accTitle: 仓库的 workspace 组成
  class N0["npm workspaces"]
  class N1["alpinejs 核心"]
  class N2["插件与 CSP 变体"]
  class N3["packages/docs"]
  class N4["tests"]
  N0 ..> N1 : 包含核心
  N0 ..> N2 : 包含插件与变体
  N0 ..> N3 : 包含文档
  N0 ..> N4 : 包含测试
```

仓库是 npm workspaces monorepo：核心在 `packages/alpinejs/src`，插件与 CSP 变体在 `packages/*`，文档与测试在 `packages/docs`、`tests`。本文对应 `alpinejs@3.17.6`，提交 `5e024b4`，依赖 `@vue/reactivity ~3.5.40`。

Alpine 没有服务端进程、内部 RPC 或数据库，运行时完全在浏览器主线程：DOM、事件、`MutationObserver`、Promise 微任务，以及 Persist 插件可选的 `localStorage`。部署只是加载静态资源，复杂度集中在组件、动态节点与浏览器变更的协作。

仓库目录可以直接映射到运行时角色：

```text
packages/alpinejs/src/       核心运行时与内建指令
packages/alpinejs/builds/    CDN 自动启动与模块导出
packages/csp/src/            CSP tokenizer、parser、evaluator
packages/docs/src/           官方文档
tests/                       Cypress 集成测试与 Vitest 单元测试
```

## 深入分析

下面的四个部分按“系统全景、组件拆解、运行链路、机制取舍”展开，始终围绕一个带表单和动态列表的页面组件。

## 系统全景

一个任务面板用 `x-data` 声明状态，用 `x-model` 绑定输入，用 `x-on` 处理提交与点击，用 `x-for` 渲染带 key 的列表，用 `x-if` 显示详情；第三方拖拽库还会插入、移动和移除节点。开发者只想写 HTML 属性，让输入、提交和重排后的 DOM 自动更新；页面也可能启用严格 CSP。

这个用例的约束有三层：浏览器会在任意微任务里修改 DOM；组件状态可能被事件、异步请求和嵌套作用域同时写入；每次 DOM 写入又可能被观察器看见。Alpine 必须同时回答“谁有权初始化节点”“谁有权写状态”“谁负责清理”，否则会出现重复绑定、过期副作用或自触发回环。

读图：浏览器主线程内，入口装配把求值器、响应式引擎和指令注册好；运行时由生命周期驱动，指令通过求值器和调度器读写 DOM，观察器把外部 DOM 变更送回生命周期。

```mermaid
flowchart TD
    accTitle: Alpine 页面运行时的分层组件与依赖
    subgraph Page[浏览器页面主线程]
        Entry[入口装配]:::entry
        Life[生命周期]:::core
        Dir[指令注册分派]:::core
        Eval[作用域求值]:::core
        Sched[响应式调度]:::core
        Mut[变更观察]:::warn
    end
    subgraph Boundary[浏览器与依赖]
        DOM[(DOM 与事件)]:::store
        Vue[[Vue 响应式引擎]]:::external
    end
    Entry --> Life
    Life --> Dir
    Dir --> Eval
    Dir --> Sched
    Sched --> Vue
    Entry --> Vue
    Life -->|注册回调| Mut
    Mut -->|变更通知| Life
    Life --> DOM
    Eval --> DOM
```

| 子系统 | 组件 | 调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 装配 | 入口装配 | 构建入口、应用代码 | 求值器与响应式引擎配置，输出 `Alpine` 公共对象 | 模块级 evaluator/engine 引用 | `src/index.js`、`src/alpine.js` |
| 装配 | 生命周期与变更观察 | `Alpine.start()`、观察器回调、结构指令 | 根节点或变更批，输出 `initTree()` / `destroyTree()` | `_x_marker`、`_x_ignore`、cleanup 表 | `src/lifecycle.js`、`src/mutation.js` |
| 装配 | 指令注册与分派 | `initTree()`、属性新增回调 | 属性名值，输出按优先级排序的 handler | `directiveHandlers`、`directiveOrder` | `src/directives.js` |
| 求值 | 作用域与求值 | 各指令 | 表达式加元素，输出 receiver 值 | `_x_dataStack`、magics | `src/scope.js`、`src/evaluator.js` |
| 求值 | 响应式与调度 | 指令 effect、全局 store | 响应式写入，输出微任务中的 effect 执行 | `queue`、`transactionActive` | `src/reactivity.js`、`src/scheduler.js` |
| 指令 | 状态与视图 | `x-data`、`x-text`、`x-show` | 状态，输出文本与显示状态 | 组件 reactive 对象、`_x_isShown` | `src/directives/x-data.js` 等 |
| 指令 | 事件与表单 | `x-on`、`x-model` | 事件或控件值，输出状态写入与控件回写 | `_x_model`、`_x_pendingModelUpdates` | `src/directives/x-on.js`、`x-model.js` |
| 指令 | 结构指令 | `x-if`、`x-for` | 条件或集合，输出节点树 | `_x_currentIfEl`、`_x_lookup` | `src/directives/x-if.js`、`x-for.js` |
| 扩展 | 插件与 CSP 变体 | 应用代码、CDN 插件 | 共享 Alpine 对象，输出新指令、magic 或求值器 | 与核心共享同一 Alpine 对象 | `src/plugin.js`、`packages/csp` |

```mermaid
flowchart TD
  accTitle: 为何写 DOM 要经 mutateDom()
  N0["mutateDom()"]
  N1["观察器暂停"]
  N2["写入 DOM"]
  N3["观察器恢复"]
  N4["绕过直接写"]
  N5["观察器"]
  N6["指令层"]
  N0 -->|"暂停观察"| N1
  N1 -->|"写入"| N2
  N2 -->|"写入后恢复"| N3
  N4 -->|"直接写入"| N5
  N5 -->|"当成外部变更送入"| N6
```

读图：Alpine 自己写 DOM 时，`mutateDom()` 先暂停观察，写入后恢复；若绕过它直接写，观察器会把这次写入当成外部变更再次送进指令层。

```mermaid
flowchart TD
    accTitle: 自观察如何造成指令回环
    A([指令写 DOM]):::entry --> B{经 mutateDom}:::core
    B -->|是| C[先暂停观察]:::ok
    C --> D[写入后恢复]:::ok
    D --> E([只处理外部变更]):::ok
    B -->|否| F[观察器收到记录]:::warn
    F --> G[再次触发指令]:::danger
    G --> H[写入回环]:::danger
```

`mutateDom()` 是 Alpine 写 DOM 的约定入口。它先停止观察，再用 `try/finally` 执行回调并恢复观察；这样 `x-text`、`x-bind`、`x-show` 写完 DOM 后不会把自己的写入当成新的属性或节点变化。`_x_marker` 只能阻止节点重新初始化，不能阻止属性级回环。

把“谁观察 DOM”与“谁修改 DOM”分开，是这套架构能稳定运行的前提。生命周期负责“何时绑定”，指令负责“绑定什么”，求值负责“怎么读”，调度负责“何时刷新”，观察器负责“外部变化怎么回流”；把其中任意两层合并，都会让内部写入与外部变更难以区分，也会切断 CSP 替换求值器的入口。

#### 设计与实践

- **核心设计**：六个组件各自持有单一触发源，入口只注入默认实现，不直接参与节点处理。
- **不变量**：每个副作用都必须注册 cleanup，每次内部 DOM 写入都必须隔离观察；没有这两条，移动节点或移除组件就会留下幽灵监听器。
- **防住故障**：把内部写入误判为外部变更、节点移动导致二次初始化、组件销毁后 effect 继续更新已脱离文档的节点。
- **迁移实践**：适合需要增强已有 HTML 的项目；代价是维护标记与清理协议；更简单的替代是只在局部绑定事件监听；最小契约是“每个节点有唯一生命周期所有者”。
- **边界测试**：给节点绑定 `x-text` 后移除容器，等待一个微任务，确认副作用不再执行，且再次插入新节点时才重新初始化。

## 核心组件逐一拆解

下面按四个子系统展开，每个小节只保留理解行为所需的成员与分支。图中名称与全景图一致；源码路径相对 `packages/alpinejs/src`，CSP 变体单独标注。

### 子系统一：装配与生命周期

这一层决定 Alpine 何时启动、扫描哪些节点、按什么顺序执行指令，以及节点离开时由谁清理。

#### 组件：入口装配

入口装配把默认求值器、Vue 响应式引擎和内建指令、magic 接入同一个 Alpine 运行时。它不处理具体指令，只负责装好运行时能力，并把“自动启动”或“手动启动”的选择留给构建入口。

读图：CDN 脚本走自动启动，模块导入走手动启动；两条路径最终都进入同一个 `Alpine.start()`。

```mermaid
flowchart TD
    accTitle: CDN 与模块构建如何进入同一个运行时
    subgraph Cdn[CDN 构建]
        A([固定版本脚本]):::entry --> B[写入全局并排队]:::core
    end
    subgraph Module[模块构建]
        C([应用导入]):::entry --> D[注册扩展]:::core --> E[调用 start]:::core
    end
    B --> F([Alpine.start]):::ok
    E --> F
    F --> G[[扫描并初始化页面]]:::async
    G --> H[(DOM 指令与状态)]:::store
```

CDN 入口用 `defer` 保证 DOM 已解析，并用微任务把 `start()` 推迟到当前脚本之后；它不等待后续 defer 脚本，因此插件脚本必须排在核心之前，或由更早的脚本监听 `alpine:init`。模块入口只导出对象，应用要在 `Alpine.start()` 前注册插件；两者最终进入同一个 `Alpine.start()`。

| 用法 | 触发条件 | 启动方式 | 扩展注册时机 |
| --- | --- | --- | --- |
| CDN 脚本 | 浏览器加载 `cdn.min.js` | `queueMicrotask(() => Alpine.start())` | 监听 `alpine:init`，或在核心脚本前加载插件脚本 |
| npm 模块 | 应用 `import Alpine from 'alpinejs'` | 显式调用 `Alpine.start()` | 在 `import` 之后、`start()` 之前调用 `Alpine.plugin()` 或 `Alpine.directive()` |

> **源码证据**：`packages/alpinejs/builds/cdn.js`、`builds/module.js` 与 `src/index.js` 的 `setEvaluator`、`setReactivityEngine`（节选，注释为讲解补充）。

```js
// packages/alpinejs/builds/cdn.js
import Alpine from './../src/index'
window.Alpine = Alpine
queueMicrotask(() => { Alpine.start() }) // 当前脚本任务结束后再扫描

// packages/alpinejs/builds/module.js 只做导出，不自动启动
// import Alpine from './../src/index'
// export default Alpine
// export { Alpine }
```

```js
// packages/alpinejs/src/index.js 节选
import Alpine from './alpine'
import { normalEvaluator, normalRawEvaluator } from './evaluator'
import { reactive, effect, stop, toRaw } from '@vue/reactivity'
Alpine.setEvaluator(normalEvaluator) // 注入默认动态函数求值器
Alpine.setRawEvaluator(normalRawEvaluator)
Alpine.setReactivityEngine({ reactive, effect, release: stop, raw: toRaw })
import './magics/index' // 副作用导入：注册 $el、$store 等
import './directives/index' // 副作用导入：注册 x-data、x-on 等
export default Alpine
```

```mermaid
flowchart TD
  accTitle: 两种构建的启动与重复调用
  N0["CDN 自动启动"]
  N1["script defer"]
  N2["微任务"]
  N3["start()"]
  N4["模块构建"]
  N5["注册插件"]
  N6["重复调用"]
  N0 -->|"依赖"| N1
  N1 -->|"DOM 解析后执行"| N2
  N2 -->|"排到当前脚本后"| N3
  N4 -->|"扫描前注册"| N5
  N5 -->|"手动调用"| N3
  N3 -->|"再次调用"| N6
  N6 -->|"警告后继续"| N3
```

CDN 自动启动依赖 `<script defer>` 在 DOM 解析后执行，再用微任务把启动排到当前脚本之后；模块构建不自动启动，应用因此可以在扫描页面前注册插件。`start()` 不是幂等函数：重复调用会先警告，然后继续执行，因此入口层必须保证每页只调用一次。

#### 设计与实践

- **核心设计**：构建入口只决定启动时机，核心通过 `setEvaluator`、`setReactivityEngine`、`plugin` 暴露装配点。
- **不变量**：扩展注册严格早于 `start()` 扫描页面；同一页面只调用一次 `start()`。
- **防住故障**：CDN 在 DOM 未就绪时扫描空页面、模块构建与自动启动冲突、插件在指令已执行后才注册。
- **迁移实践**：适合同时提供脚本标签与 SDK 两种接入方式的产品；代价是入口分叉与重复启动风险；更简单的替代是只提供一个显式初始化函数；最小契约是“注册完成后才能启动”。
- **边界测试**：仅导入模块时，DOM 不会自动初始化；显式调用 `start()` 后组件才绑定；第二次调用产生警告。

#### 组件：生命周期与变更观察

生命周期组件负责把 DOM 子树变成“已初始化”或“已销毁”的节点。`initTree()` 遍历节点、解析属性并执行指令；`destroyTree()` 逐个释放 effect、清理属性处理器并删除标记。变更观察组件把浏览器送来的 `MutationRecord[]` 归类成节点增删和属性变化，再调用同一套生命周期函数。

读图：外部 DOM 变化先被观察器记录，再按“属性清理、属性新增、移除节点、新增节点”的顺序回流到生命周期；同一批里的移动与包裹会被识别并跳过清理重建。

```mermaid
flowchart TD
    accTitle: 外部 DOM 变更如何进入生命周期
    A([外部修改 DOM]):::entry --> B[观察器记录]:::core
    B --> C{微任务批处理}:::core
    C -->|同一批| D[归类属性增删]:::core
    D --> E{移动或包裹}:::warn
    E -->|是| F([保留原节点]):::ok
    E -->|否| G[初始化或销毁]:::danger
    G --> H[(指令与副作用)]:::store
```

`MutationObserver` 在微任务中把记录数组交给 `onMutate`。同一批里同时出现在移除和新增集合的节点被视为 move；被新增 wrapper 包含的旧节点被视为 wrap；两者都保留 `_x_marker`，既不清理也不重建。

只有真正消失的节点才进入 `destroyTree`；属性变化则先执行旧 cleanup，再解析新增属性。清理顺序是 `cleanupElement`、`cleanupAttributes`、删除 marker：前一步把待执行的 effect 从调度队列移除，后一步保证节点以后可以重新初始化。

> **源码证据**：`packages/alpinejs/src/lifecycle.js` 的 `initTree`、`destroyTree`（节选，注释为讲解补充）。

```js
export function initTree(el, walker = walk, intercept = () => {}) {
    if (findClosest(el, i => i._x_ignore)) return // 忽略树整棵不进入
    deferHandlingDirectives(() => {
        walker(el, (el, skip) => {
            if (el._x_marker) return // 已初始化节点不重复绑定
            intercept(el, skip)
            initInterceptors.forEach(i => i(el, skip))
            directives(el, el.attributes).forEach(handle => handle())
            if (! el._x_ignore) el._x_marker = markerDispenser++
            el._x_ignore && skip()
        })
    })
}

export function destroyTree(root, walker = walk) {
    walker(root, el => {
        cleanupElement(el) // 先从调度队列移除 effect，再执行 cleanup
        cleanupAttributes(el) // 再清理属性级处理器
        delete el._x_marker // 最后移除标记，允许重新初始化
    })
}
```

::warning[节点移除后的 cleanup 要等下一批变更处理，不能假设 remove() 返回时副作用已经停止]

```mermaid
flowchart TD
  accTitle: 如何防止移除节点后的DOM竞态
  N0["mutateDom()"]
  N1["观察器"]
  N2["Alpine写入"]
  N3["cleanupElement()"]
  N4["dequeueJob()"]
  N5["_x_cleanups"]
  N6["微任务写DOM竞态"]
  N0 -->|"写入前停止观察"| N1
  N1 -->|"暂停观察后写入"| N2
  N2 -->|"写入后恢复观察"| N0
  N3 -->|"移出待执行effect"| N4
  N4 -->|"按LIFO顺序执行"| N5
  N0 -->|"防止竞态"| N6
  N3 -->|"防止竞态"| N6
```

`mutateDom()` 在 Alpine 主动写入前停止观察，写入后恢复；`cleanupElement()` 会先用 `dequeueJob()` 把该元素尚未执行的 effect 移出队列，再以 LIFO 顺序执行 `_x_cleanups`。这两个动作共同防止“节点已经移除，但 effect 仍在微任务里写 DOM”的竞态。

#### 设计与实践

- **核心设计**：用 DOM expando 保存 `_x_marker`、`_x_dataStack`、`_x_effects` 和 cleanup 表，让状态与节点同生共死。
- **不变量**：同一节点在任一批变更中最多初始化或销毁一次；move 与 wrap 不改变 marker；清理总是先 effect 后属性、最后 marker。
- **防住故障**：移动节点导致组件状态重建、包裹节点导致 effect 泄漏、重复插入导致监听器翻倍、移除后仍写入已脱离文档的节点。
- **迁移实践**：适合需要观察第三方 DOM 的运行时；代价是变更处理延迟到微任务且依赖标记协议；更简单的替代是由框架独占 DOM 写入；最小契约是“外部变化可合并，内部写入可隔离”。
- **边界测试**：把一个带 `x-text` 的节点移动到新父容器，文本与 scope 保持不变；删除节点后等待微任务，确认原 effect 不再执行。

#### 组件：指令注册与分派

指令层把 HTML 属性转成 `{ type, value, modifiers, expression, original }`，按 `directiveOrder` 排序后交给 handler。每个 handler 都拿到元素级的 `effect`、`cleanup`、`evaluate`、`evaluateLater`，清理逻辑因此可复用。

读图：属性先经过缩写变换，再解析成类型、参数、修饰符与表达式，最后按优先级排序并绑定元素级 utilities。

```mermaid
flowchart TD
    accTitle: 属性从字符串到指令处理器的分派路径
    A([元素属性]):::entry --> B[变换 @ 与 : 缩写]:::core
    B --> C[解析类型与修饰符]:::core
    C --> D[按优先级排序]:::core
    D --> E[绑定元素 utilities]:::core
    E --> F{节点被忽略}:::warn
    F -->|是| G([跳过处理器]):::danger
    F -->|否| H[[执行指令处理器]]:::ok
```

`@click` 被变换成 `x-on:click`，`:` 被变换成 `x-bind:`；解析器把 `.stop` 等后缀抽成 modifiers，把 `original` 保留为属性原名，供属性清理时定位。排序后，`data` 早于 `bind` 和 `init`，`for` 早于 `model`，`show` 早于 `if`，`teleport` 最后执行；未知类型落到 `DEFAULT`。

```mermaid
flowchart TD
  accTitle: 指令入栈、执行与清理
  N0["initTree()"]
  N1["handler 栈"]
  N2["walk"]
  N3["FIFO 执行"]
  N4["x-data 作用域"]
  N5["x-init 与视图指令"]
  N6["getDirectiveHandler"]
  N7["cleanup"]
  N0 -->|"deferHandling 入栈"| N1
  N1 -->|"walk 遍历"| N2
  N2 -->|"完成后 FIFO 执行"| N3
  N3 -->|"先建立"| N4
  N4 -->|"随后运行"| N5
  N5 -->|"属性移除时触发"| N7
  N6 -->|"注册"| N7
```

`initTree()` 用 `deferHandlingDirectives()` 把整棵树的 handler 先入栈，walk 完成后再按 FIFO 执行；因此 `x-data` 先建立作用域，`x-init` 与视图指令随后运行。属性被移除时，`getDirectiveHandler` 注册的 cleanup 会被触发。

> **源码证据**：`packages/alpinejs/src/directives.js` 的 `directiveOrder`、`getDirectiveHandler`（节选，注释为讲解补充）。

```js
const DEFAULT = 'DEFAULT'
let directiveOrder = [
    'ignore', 'ref', 'id', 'data', 'anchor', 'bind', 'init', 'for', 'model',
    'modelable', 'transition', 'show', 'if', DEFAULT, 'teleport',
]

export function getDirectiveHandler(el, directive) {
    let handler = directiveHandlers[directive.type] || (() => {})
    let [utilities, cleanup] = getElementBoundUtilities(el)
    onAttributeRemoved(el, directive.original, cleanup) // 属性移除时释放 effect 与监听器
    let fullHandler = () => {
        if (el._x_ignore || el._x_ignoreSelf) return
        handler.inline && handler.inline(el, directive, utilities)
        handler = handler.bind(handler, el, directive, utilities)
        // 整棵树扫描期间先入栈，walk 完成后再统一执行
        isDeferringHandlers
            ? directiveHandlerStacks.get(currentHandlerStackKey).push(handler)
            : handler()
    }
    return fullHandler
}
```

优先级表不是装饰：`x-data` 必须先于 `x-init`，否则 `init()` 里读不到组件状态；`x-for` 必须先于列表项上的 `x-model`，否则新克隆的节点执行顺序会错位；`x-if` 必须在 `DEFAULT` 之前，才能先决定节点是否存在。把顺序交给一张显式数组，比在每个指令里互相判断更可预测。

#### 设计与实践

- **核心设计**：指令是“描述符 + handler + 元素级 utilities”的三件套，注册表与执行顺序分离。
- **不变量**：`data` 先于 `init` 与 `bind`；每个属性 handler 只注册一次 cleanup；被 `_x_ignore` 标记的节点不执行处理器。
- **防住故障**：`x-init` 读到未初始化的数据、动态属性反复绑定时旧 effect 未释放、嵌套组件被重复初始化。
- **迁移实践**：适合 DSL 或插件系统；代价是排序规则需要长期维护；更简单的替代是固定执行顺序；最小契约是“描述符稳定、工具集统一、清理可追溯”。
- **边界测试**：同一元素同时有 `x-init="count = 1"` 与 `x-text="count"`，初始文本应为 `1`；移除该属性后，对应副作用应停止。

#### 设计与实践：装配与生命周期

- **分工**：入口装配决定“何时启动、用什么求值器”；生命周期决定“哪些节点需要绑定”；指令层决定“按什么顺序、用什么工具绑定”。
- **共同保证**：页面只初始化一次、节点移动不丢状态、属性移除会释放资源、内部写 DOM 不回流到观察器。
- **取舍**：用 DOM expando 保存状态，换取零额外对象和随节点生命周期存活的便利；代价是状态不在类型系统里，必须靠命名约定与 cleanup 纪律维护。
- **迁移实践**：适合插件式前端运行时；代价是调试需追踪 DOM 属性；更简单的替代是集中式组件实例表；最小契约是“节点即生命周期所有者”。边界测试：移动已初始化节点到新父容器，文本仍正确且不新增监听器。

### 子系统二：求值与响应式

这一层把“表达式里的名字”解析成作用域链上的值，再把响应式写入合并成有序的 DOM 更新。

#### 组件：作用域与表达式求值

作用域组件解决变量来源：沿父链找到最近的 `_x_dataStack`，把 magic 与各层组件数据合并成 Proxy。求值器把表达式编译成函数，注入 magics 和参数后执行，再把结果交给 receiver。

读图：这是对象角色映射，不是类继承；实际实现由函数、Proxy trap 和普通对象组成。

```mermaid
classDiagram
    accTitle: 作用域、求值器与响应式引擎的协作对象
    class Alpine {
        <<公共对象>>
        +setEvaluator(fn)
        +setReactivityEngine(engine)
    }
    class Evaluator {
        <<函数模块>>
        +normalEvaluator(el, expression)
        +evaluateLater(el, expression)
    }
    class ScopeProxy {
        <<代理对象>>
        +objects Array
        +get(target, name, receiver)
        +set(target, name, value, receiver)
    }
    class DirectiveUtilities {
        <<元素工具>>
        +effect(callback)
        +cleanup(callback)
        +evaluateLater(expression)
    }
    class ReactiveEngine {
        <<外部引擎>>
        +reactive(target)
        +effect(callback)
        +release(effect)
    }
    Alpine ..> Evaluator
    Alpine ..> ReactiveEngine
    Evaluator --> ScopeProxy
    DirectiveUtilities ..> Evaluator
    DirectiveUtilities ..> ReactiveEngine
```

图中 `ScopeProxy` 由 `mergeProxies()` 返回，trap 定义在 `mergeProxyTrap`；`Evaluator` 是函数模块，`DirectiveUtilities` 是每个指令 handler 收到的工具对象，`ReactiveEngine` 由 `setReactivityEngine()` 注入。这些名字是阅读映射，源码中没有对应的类层级；作用域遮蔽、marker 去重与 CSP 访问限制都由运行时检查保证。

`normalEvaluator` 生成 `[overriddenMagics, ...closestDataStack(el)]` 的 dataStack，表达式通过 `with(scope)` 读取变量；返回函数时自动调用，Promise 在 resolve 后回传。异常交给 `tryCatch`，默认处理器打印警告后异步抛出。

> **源码证据**：`packages/alpinejs/src/evaluator.js` 的 `generateFunctionFromString`（节选，注释为讲解补充）。

```js
let evaluatorMemo = {}

function generateFunctionFromString(expression, el) {
    if (evaluatorMemo[expression]) return evaluatorMemo[expression]
    let AsyncFunction = Object.getPrototypeOf(async function() {}).constructor
    let func = new AsyncFunction(
        ["__self", "scope"],
        // with 让 scope 上的属性成为自由变量，因此 $el、count 可直接书写
        `with (scope) { __self.result = ${expression} }; __self.finished = true; return __self.result;`
    )
    evaluatorMemo[expression] = func // 同一表达式只编译一次
    return func
}
```

默认求值器按表达式字符串缓存编译结果，并用 `func.finished` 判断是否同步完成；同步则立刻交给 receiver，含 `await` 时等 Promise resolve。未在 dataStack 命中的变量会落到全局对象，因此默认构建可以直接写 `console`，CSP 构建则要阻断这条路径。

#### 设计与实践

- **核心设计**：作用域是 Proxy 链，求值器是可注入函数，表达式编译结果按字符串缓存。
- **不变量**：读取命中最近作用域；magic 位于数据栈最前；Promise 结果按 resolve 时机回传；错误必须携带元素与表达式上下文。
- **防住故障**：嵌套组件读错父级数据、重复编译同一表达式、异步表达式结果丢失、错误无处定位。
- **迁移实践**：适合把用户表达式限制在受控作用域内的工具；代价是 `with` 与动态函数要求 `unsafe-eval`；更简单的替代是只支持路径访问；最小契约是“求值器只接受元素、表达式和 receiver”。
- **边界测试**：定义 `count: 0` 后执行 `count++`，读取应为 `1`；执行 `await Promise.resolve(2)`，receiver 应收到 `2`。

#### 组件：响应式与调度

响应式组件把 Vue 的 `effect` 适配成 Alpine 的调度器：依赖变化时不立即执行 DOM 写入，而是把 effect 排进队列，等当前调用栈清空后统一 flush。调度器负责去重、事务门控和结构优先级。

读图：响应式写入先进入队列，事务期间暂不排微任务；普通 job 保持 FIFO，结构 job 会被提前并按 DOM 深度重排。

```mermaid
flowchart TD
    accTitle: 响应式写入如何进入微任务队列
    A([响应式写入]):::entry --> B[Vue 触发 effect]:::external
    B --> C[调度器引用去重]:::core
    C --> D{事务进行中}:::warn
    D -->|是| E[(暂存在队列)]:::store
    D -->|否| F[排入单个微任务]:::async
    E --> G[提交事务后刷新]:::core
    F --> G
    G --> H[按结构深度执行]:::ok
```

`queueJob` 用 `queue.includes(job)` 做引用去重；在整批 `flushJobs` 结束前，已执行的 job 不会被移出数组，所以自触发或互相触发只会被忽略一次。事务只阻止新的微任务排队，不取消已经排定的 flush，也不阻塞 job 入队。

`x-if` 与 `x-for` 的 effect 带 `{ priority: 'structural' }`。`elementBoundEffect` 在创建 effect 时分配递增的 `order`，调度器再比较当前 DOM 深度：浅的父节点先于子节点，同深度按创建顺序。这样父级列表先更新，子级条件与绑定就不会提前读旧 scope。

> **源码证据**：`packages/alpinejs/src/reactivity.js` 的 `elementBoundEffect`、`transaction`（节选，注释为讲解补充）。

```js
let wrappedEffect = (callback, options) => {
    // 结构 effect 在创建时拿 order，父级先创建，通常也先排到
    let priority = options?.priority === 'structural' ? nextStructuralEffectOrder++ : undefined
    let effectReference = effect(callback)
    if (priority !== undefined) effectReference._x_schedulerPriority = { el, order: priority }
    if (! el._x_effects) { el._x_effects = new Set; el._x_runEffects = () => el._x_effects.forEach(i => i()) }
    el._x_effects.add(effectReference)
    cleanup = () => {
        el._x_effects.delete(effectReference)
        release(effectReference) // 元素销毁时释放订阅
    }
    return effectReference
}

export async function transaction(callback) {
    startTx()
    try { await callback(); await Promise.resolve() } // 让 mutation cleanup 先排空
    finally { commitTx() } // 回调抛错也要提交已入队的 job
}
```

`transaction()` 是调度批处理，不是持久化事务：它把回调期间发生的所有响应式写入攒到 `commitTx()` 之后统一刷新，并在回调抛错时仍然提交。若回调永远不 resolve，队列会一直停在事务中；因此事务边界应只包住明确的同步或短异步批处理。

#### 设计与实践

- **核心设计**：Vue 负责依赖追踪，Alpine 负责队列、事务与结构排序；effect 与元素双向登记，销毁时可精确释放。
- **不变量**：同一 job 在一次 flush 中最多执行一次；结构 job 先于普通 job；父节点结构更新先于子节点。
- **防住故障**：一次事件里多次写状态触发多次 DOM 更新、父级 `x-for` 重排时子级仍读旧 scope、组件销毁后 effect 继续排队。
- **迁移实践**：适合批量 UI 或任务调度；代价是调试要看微任务边界；更简单的替代是每次写入同步刷新；最小契约是“job 以引用去重、队列可排序、事务可提交”。
- **边界测试**：先注册子节点结构 job，再注册后创建的父节点结构 job，flush 后父节点先执行；同一 job 在回调内再次入队，本轮只执行一次。

#### 设计与实践：求值与响应式

- **分工**：作用域决定“表达式读到谁”，求值器决定“表达式怎么执行”，响应式调度决定“变化后何时执行”。
- **共同保证**：嵌套组件按最近作用域取值；同一个 effect 不会在同一批中重复跑；父级结构更新完成后子级才读 scope。
- **取舍**：动态函数换来完整 JavaScript 语法，但把安全边界推给 CSP 变体；微任务批处理换来一致性，但让 DOM 更新不再是同步调用栈的一部分。
- **迁移实践**：适合需要表达式和批量更新的运行时；代价是求值安全与异步时序复杂；更简单的替代是预编译模板加同步赋值；最小契约是“求值可替换、调度可批处理、effect 可释放”。边界测试：在事务中连续改三次状态，flush 后 DOM 只更新一次且值为最终值。

### 子系统三：指令实现

这一层把通用框架落成具体行为：状态指令建立作用域，事件与表单指令连接浏览器输入，结构指令管理节点树的生灭与复用。

#### 组件：状态与视图指令

`x-data` 创建组件作用域，`x-text` 把表达式结果写进文本节点，`x-show` 切换显示状态。三者的共同点是：状态由当前元素的 dataStack 提供，写入由元素级 effect 驱动，销毁时统一释放。

读图：`x-data` 先建立作用域，子指令再各自创建 effect；`x-text` 与 `x-show` 都通过 `mutateDom` 写 DOM，但 `x-show` 额外暴露插件钩子。

```mermaid
flowchart TD
    accTitle: 组件状态如何驱动文本与显示
    A([x-data 表达式]):::entry --> B[创建 reactive 对象]:::core
    B --> C[写入 _x_dataStack]:::store
    C --> D[子指令读取作用域]:::core
    D --> E[x-text effect]:::core --> F[mutateDom 写文本]:::ok
    D --> G[x-show effect]:::core --> H[写 display 或插件钩子]:::ok
```

`x-data` 先注入 magics 与 data providers，再求值 provider，用 `reactive()` 包一层，`addScopeToNode()` 把它插到 `_x_dataStack` 最前；随后才调用对象上的 `init()`，所以 `init()` 能读到完整作用域。属性被移除或重写时，cleanup 会调用 `destroy()` 并撤销 scope。

`x-text` 与 `x-show` 都创建元素级 effect；`x-text` 把结果写入 `textContent`，`x-show` 调用 `_x_doShow` 或 `_x_doHide` 并维护 `_x_isShown`。Collapse 插件覆盖这两个显示钩子并登记 `_x_transition`，说明指令层把“行为”留成了可替换的 DOM 约定。

| 指令 | 写入方向 | 关键状态或钩子 | 销毁动作 |
| --- | --- | --- | --- |
| `x-data` | 创建并持有作用域 | `_x_dataStack`、`init()`、`destroy()` | 调用 `destroy()`，从 dataStack 撤销 |
| `x-text` | 状态到文本 | 元素级 effect、`mutateDom` | 释放 effect |
| `x-show` | 状态到 display | `_x_doShow`、`_x_doHide`、`_x_isShown` | 释放 effect |

> **源码证据**：`packages/alpinejs/src/directives/x-data.js` 的作用域建立与清理（节选，注释为讲解补充）。

```js
let reactiveData = reactive(data)
initInterceptors(reactiveData, cleanup)
let undo = addScopeToNode(el, reactiveData)

skipDuringClone(() => {
    reactiveData['init'] && evaluate(el, reactiveData['init']) // 先挂 scope，再调用 init
})()

cleanup(() => {
    reactiveData['destroy'] && evaluate(el, reactiveData['destroy'])
    undo() // 节点销毁或 x-data 属性变化时撤销作用域
})
```

同一批变更里 `x-data` 被替换时，旧对象会短暂留在 `el[dataForReconciliation]`，新指令执行时按键合并数据而不是重建作用域。这个优化避免子 effect 全量重跑，但合并只覆盖普通属性与访问器，最终仍以新表达式为准。

#### 设计与实践

- **核心设计**：组件状态挂在 DOM 节点的 `_x_dataStack`，视图指令用元素级 effect 订阅，显示行为通过 `_x_doShow`、`_x_doHide` 开放给插件。
- **不变量**：`init()` 在 scope 建立后执行；`destroy()` 与 `undo()` 在清理阶段执行；视图 effect 随节点释放。
- **防住故障**：组件渲染前读不到 `this`、嵌套组件互相覆盖数据、移除节点后文本 effect 继续更新、插件无法接管显示行为。
- **迁移实践**：适合在已有 DOM 上附加局部状态；代价是每个节点都携带状态与 effect；更简单的替代是单一根组件集中管理；最小契约是“状态所有者与 DOM 节点同一生命周期”。
- **边界测试**：子元素 `x-text` 在父组件 `x-data` 的 `init()` 之后初始化；移除根节点后修改原状态，不再触发文本写入。

#### 组件：事件与表单指令

`x-on` 把浏览器事件接到表达式，`x-model` 在此基础上维护控件值与作用域的双向同步。二者的难点不在“绑定监听器”，而在浏览器事件顺序、控件类型差异和写回时机。

读图：`x-model` 从控件事件读取值，转换后写回作用域；作用域变化再经 effect 写回控件。输入事件与写回路径共用 `mutateDom` 隔离观察器。

```mermaid
flowchart TD
    accTitle: 表单控件与组件状态的双向同步
    A([用户输入]):::entry --> B[input 或 change 事件]:::core
    B --> C[getInputValue 解析]:::core
    C --> D[setValue 写作用域]:::core
    D --> E[(reactive 状态)]:::store
    E --> F[effect 读取值]:::core
    F --> G[mutateDom 写控件]:::ok
```

`x-on` 把 `.prevent`、`.stop`、`.once`、`.window`、`.away` 等修饰符包装成中间件；`prevent` 与 `stop` 位于 debounce/throttle 外层，因此默认行为立即被拦截，用户回调可以节流。`x-model` 默认对文本监听 `input`，对选择类控件监听 `change`。

提交可能早于 `blur`：`x-model.blur` 把待同步函数登记到 `form._x_pendingModelUpdates`，`x-on` 的 submit 中间件在执行用户表达式前先 flush；表单 reset 则在 `nextTick` 后重新取控件值写回状态。

| 指令 | 数据方向 | 默认事件 | 关键边界 |
| --- | --- | --- | --- |
| `x-on` | 浏览器事件到表达式 | 由事件名决定 | 修饰符顺序、全局监听器清理、`submit` 前 flush |
| `x-model` | 控件与状态双向 | 文本 `input`，选择类 `change` | checkbox 数组、multiple select、`.number`、`.trim`、reset |

> **源码证据**：`packages/alpinejs/src/utils/on.js` 与 `src/directives/x-model.js` 的事件包装、控件事件选择（节选，注释为讲解补充）。

```js
// utils/on.js：prevent 与 stop 包在 debounce/throttle 外层
handler = addDebounceOrThrottle(modifiers, handler)
if (modifiers.includes('prevent')) {
    handler = wrapHandler(handler, (next, e) => { e.preventDefault(); next(e) })
}
if (modifiers.includes('stop')) {
    handler = wrapHandler(handler, (next, e) => { e.stopPropagation(); next(e) })
}
if (modifiers.includes('once')) {
    handler = wrapHandler(handler, (next, e) => {
        next(e)
        listenerTarget.removeEventListener(event, handler, options)
    })
}

// x-model.js：按控件类型选择默认事件，再把值写回作用域
let event = (el.tagName.toLowerCase() === 'select')
    || ['checkbox', 'radio'].includes(el.type) ? 'change' : 'input'
removeListener = on(el, event, modifiers, (e) => {
    setValue(getInputValue(el, modifiers, e, getValue()))
})
```

`x-on` 的中间件顺序让 prevent 与 stop 在外层立即生效，once 在首次触发后移除监听器；`x-model` 的文本事件与选择类事件差异，则由同一个 `getInputValue` 转换分支抹平。两者都通过 cleanup 收回监听器，避免节点移除后仍响应全局事件。

#### 设计与实践

- **核心设计**：`x-on` 用可组合中间件处理事件，`x-model` 用 get/set 表达式和控件类型分支处理双向绑定。
- **不变量**：事件监听器与表单 pending 回调都有 cleanup；提交表达式执行前 pending 值已写入状态；DOM 写回经 `mutateDom`。
- **防住故障**：`submit` 读到旧输入值、`blur` 未触发导致失步、checkbox 数组与多选值被转成字符串、表单 reset 后状态残留。
- **迁移实践**：适合受控与非受控混合的表单；代价是控件类型分支多；更简单的替代是只支持文本框；最小契约是“值转换幂等、提交前可 flush、监听器可移除”。
- **边界测试**：`x-model.blur` 输入 `hello` 后不手动 blur，直接 `requestSubmit()`，提交表达式应读到 `hello`；移除输入框后不能抛错。

#### 组件：结构指令

`x-if` 根据布尔值决定是否保留节点，`x-for` 根据集合渲染并复用带 key 的节点。结构指令直接创建和销毁子树，因此它们的 effect 被标记为结构优先级，且必须在 `mutateDom` 内完成 DOM 操作。

读图：`x-if` 在真值时克隆模板、继承父 scope 并初始化子树；假值时先销毁子树再移除节点。

```mermaid
flowchart TD
    accTitle: x-if 如何创建与销毁条件节点
    A([布尔值变化]):::entry --> B{值为真}:::core
    B -->|是| C[克隆模板首元素]:::core
    C --> D[挂 scope 并 initTree]:::core
    D --> E[(显示节点)]
    B -->|否| F[destroyTree 并移除]:::danger
    F --> G([隐藏节点])
```

`x-if` 只在值为真时克隆 `<template>` 的第一个元素，先用 `addScopeToNode(clone, {}, el)` 继承父作用域，再在 `mutateDom` 内插入并 `initTree`；隐藏时先 `destroyTree` 再移除。effect 带 `structural` 优先级，保证它先于节点内的普通绑定运行。

模板本身留在文档中作为锚点，`_x_currentIfEl` 记录当前实例，`_x_lastRenderedEl` 记录最后渲染节点，`_x_undoIf` 负责关闭；重复调用 `show()` 直接返回现有节点，避免重复克隆。这些标记既服务于关闭逻辑，也供 morph 定位已渲染节点。

> **源码证据**：`packages/alpinejs/src/directives/x-if.js` 的 `show`、`hide`（节选，注释为讲解补充）。

```js
let show = () => {
    if (el._x_currentIfEl) return el._x_currentIfEl
    let clone = el.content.cloneNode(true).firstElementChild
    addScopeToNode(clone, {}, el) // 继承父作用域，同时给克隆节点自己的挂载点
    mutateDom(() => {
        el.after(clone)
        initTree(clone)
    })
    el._x_currentIfEl = clone
    el._x_lastRenderedEl = clone // 供 morph 跳过已渲染节点
    el._x_undoIf = () => {
        mutateDom(() => { destroyTree(clone); clone.remove() })
        delete el._x_currentIfEl
        delete el._x_lastRenderedEl
    }
    return clone
}

effect(() => evaluate(value => value ? show() : hide()), { priority: 'structural' })
```

读图：`x-for` 先把旧 key 迁移到新 lookup，再销毁未被认领的旧节点，最后在同一个 `mutateDom` 中插入新节点并调整顺序。

```mermaid
flowchart TD
    accTitle: x-for 如何复用与销毁带 key 的节点
    A([items 变化]):::entry --> B[预计算并认领 key]:::core
    B --> C[销毁未认领旧节点]:::danger
    C --> D{条目已认领}:::core
    D -->|是| E[刷新复用 scope]:::ok
    D -->|否| F[克隆并挂 scope]:::core
    E --> G[按顺序移动节点]
    F --> G
    G --> H([初始化新节点]):::ok
```

`x-for` 先在预扫描中计算每个元素的 key 与迭代 scope，并把旧 `_x_lookup` 命中的节点迁移到新 Map；预扫描结束后，未认领的旧节点在 `mutateDom` 中统一销毁。复用节点刷新 scope 后按目标顺序移动，新节点克隆、包成 `reactive(scope)`、挂载后统一 `initTree`。

重排通过 `prev.after(el)` 移动现有节点；如果列表项内部有 `x-if` 当前节点，也会把 `_x_currentIfEl` 一起移动。==同一个 key 先被认领，之后才销毁旧节点==，所以 DOM 实例、effect 和内部状态可以跨更新保留。

> **源码证据**：`packages/alpinejs/src/directives/x-for.js` 的 `loop`（节选，注释为讲解补充）。

```js
let oldLookup = templateEl._x_lookup
let lookup = new Map()
templateEl._x_lookup = lookup // 先切换查找表，避免旧节点被提前销毁

let scopeEntries = Object.entries(items).map(([index, item]) => {
    let scope = getIterationScopeVariables(iteratorNames, item, index, items)
    let key
    evaluateKey(innerKey => {
        if (oldLookup.has(innerKey)) {
            lookup.set(innerKey, oldLookup.get(innerKey)) // 认领复用节点
            oldLookup.delete(innerKey)
        }
        key = innerKey
    }, { scope: { index, ...scope } })
    return [key, scope]
})

mutateDom(() => {
    oldLookup.forEach(el => { destroyTree(el); el.remove() }) // 只清理未认领节点
    // 新节点克隆、挂 reactive scope 并 initTree；复用节点 refreshScope 后移动位置
})
```

#### 设计与实践

- **核心设计**：结构指令以 `<template>` 为锚点，先算 scope 与 key，再在单个 `mutateDom` 内完成移除、插入、移动与初始化。
- **不变量**：`x-if` 同一时刻只有一个实例；`x-for` 同一 key 只认领一个旧节点；销毁与初始化不能同时发生在同一节点上。
- **防住故障**：列表重排丢失内部状态、条件分支反复克隆导致监听器翻倍、旧作用域残留导致子文本显示旧值。
- **迁移实践**：适合模板驱动的列表与条件渲染；代价是 key 必须稳定且唯一；更简单的替代是全量重建；最小契约是“先认领、再销毁、后初始化”。
- **边界测试**：列表从 `[1, 2]` 变为 `[0, 1, 2]` 时，原 `1`、`2` 节点保留且 scope 刷新；再做范围平移，所有文本应更新到新 key 对应值。

#### 设计与实践：指令实现

- **分工**：状态与视图指令建立作用域并绑定文本/显示，事件与表单指令连接输入，结构指令负责子树生灭与 key 复用。
- **共同保证**：每个 effect 随节点释放；输入值与提交时序一致；条件与列表更新先于子级普通绑定。
- **取舍**：指令行为通过 DOM 属性与 expando 扩展，插件可在不修改核心的情况下接管显示；代价是隐式协议多，调试要看 `_x_` 属性与 cleanup 表。
- **迁移实践**：适合渐进增强和模板驱动 UI；代价是 DOM 即 API；更简单的替代是只保留文本/事件指令；最小契约是“结构更新先于子级、所有副作用可释放”。边界测试：`x-if` 反复开关后，内部 `x-on` 只触发一次；`x-for` 重排后，被复用节点不重新执行 `init()`。

### 子系统四：扩展边界

扩展层不引入新进程或服务，而是把同一个 Alpine 对象暴露给插件，并提供第二条求值路径给严格 CSP 场景。

#### 组件：插件与 CSP 变体

插件通过 `Alpine.plugin(callback)` 立即拿到 Alpine 对象，注册指令、magic、data 或覆盖 DOM 钩子；CSP 构建则把默认动态函数求值器换成自定义 tokenizer、parser 和 evaluator，并禁用 `x-html`。

读图：默认构建与 CSP 构建共享 Alpine 对象与指令层，核心分叉是求值器实现；CSP 路径多一个 AST 解释器与访问限制，并单独覆盖 `x-html`。

```mermaid
classDiagram
    accTitle: 两种构建共享同一 Alpine 对象但替换求值器
    class AlpineApi {
        +setEvaluator(fn)
        +plugin(callback)
        +directive(name, callback)
    }
    class NormalEvaluator {
        <<函数模块>>
        +normalEvaluator(el, expression)
        +normalRawEvaluator(el, expression)
    }
    class CspEvaluator {
        <<函数模块>>
        +cspEvaluator(el, expression)
        +cspRawEvaluator(el, expression)
    }
    class RuntimeFactory {
        <<函数模块>>
        +generateRuntimeFunction(expression)
    }
    class Tokenizer {
        <<解析类>>
        +tokenize()
    }
    class Parser {
        <<解析类>>
        +parse()
    }
    class Evaluator {
        <<解释类>>
        +evaluate(node, scope)
    }
    AlpineApi ..> NormalEvaluator : 默认注入
    AlpineApi ..> CspEvaluator : CSP 构建注入
    CspEvaluator --> RuntimeFactory
    RuntimeFactory --> Tokenizer
    RuntimeFactory --> Parser
    RuntimeFactory --> Evaluator
```

`Alpine.plugin()` 接受单个回调或回调数组，并立刻以 Alpine 对象调用；CDN 插件监听 `alpine:init`，模块插件则在 `import Alpine` 与 `Alpine.start()` 之间调用。插件共享同一个注册表，因此它扩展的是正在运行的实例，而不是创建独立容器。

CSP 构建替换 `setEvaluator` 与 `setRawEvaluator`：`cspEvaluator` 用 AST 解释表达式，禁止在 `iframe`、`script` 上求值，也禁止访问 `Document`、全局对象和危险成员。`x-html` 被报错指令覆盖，复杂逻辑移到 `Alpine.data()`。

> **源码证据**：`packages/alpinejs/src/plugin.js` 与 `packages/csp/src/directives/x-html.js`（节选，注释为讲解补充）。

```js
// packages/alpinejs/src/plugin.js
export function plugin(callback) {
    let callbacks = Array.isArray(callback) ? callback : [callback]
    callbacks.forEach(i => i(Alpine)) // 立即把全局 Alpine 对象交给插件
}

// packages/csp/src/directives/x-html.js
directive('html', (el, { expression }) => {
    handleError(new Error('Using the x-html directive is prohibited in the CSP build'), el)
})
```

这段覆盖是 CSP 变体的典型做法：不改指令表，只把有风险的指令替换成报错实现，让调用方在控制台得到明确失败，而不是静默写入 HTML。

```js
// packages/csp/src/index.js 节选
import Alpine from 'alpinejs/src/alpine'
import { cspEvaluator, cspRawEvaluator } from './evaluator'
Alpine.setEvaluator(cspEvaluator)
Alpine.setRawEvaluator(cspRawEvaluator)
import 'alpinejs/src/magics/index'
import 'alpinejs/src/directives/index'
import './directives/x-html' // 最后导入，覆盖核心 x-html
```

::warning[官方 CSP 文档仍把对象属性赋值列为不支持，但 3.17.6 的 csp-parser.spec.js 允许普通对象属性赋值，同时明确拦截 DOM 对象赋值]

源码与文档在边界能力上出现分歧时，应以对应版本的 parser 测试和实际构建为准。对迁移者而言，更稳妥的约定是：CSP 模式只写简单表达式，把复杂逻辑放进组件函数；不要依赖文档未承诺、只是 parser 恰好支持的语法。

#### 设计与实践

- **核心设计**：扩展接口只做注册与对象共享，求值器是唯一可替换的执行边界；CSP 用解释器替代动态函数。
- **不变量**：插件注册早于首次扫描；CSP 求值路径不调用 `Function` 或 `AsyncFunction`；危险 DOM 与全局访问在解释阶段被拒绝。
- **防住故障**：严格 CSP 下表达式被浏览器拦截、插件注册晚于组件初始化、`x-html` 在 CSP 场景绕过限制。
- **迁移实践**：适合需要安全策略与插件机制并存的运行时；代价是解析器和受限语法；更简单的替代是预编译模板或应用层禁用内联表达式；最小契约是“求值器只依赖 scope，且可在启动前替换”。
- **边界测试**：默认构建中 `console.log` 可用，CSP 构建中同表达式抛错；CSP 构建中 `$el.innerHTML = 'x'` 被拒绝，普通对象属性赋值按该版本 parser 行为执行。

#### 设计与实践：扩展边界

- **分工**：插件扩展指令、magic 与 DOM 钩子；CSP 变体只替换求值器并禁用不安全的 `x-html`。
- **共同保证**：二者都不修改核心调度与生命周期，扩展能力通过同一个 Alpine 对象生效；CSP 构建仍复用 Vue 响应式引擎和指令层。
- **取舍**：插件共享对象，接入简单但隔离性弱；CSP 换来安全策略兼容，代价是 1000 多行解析器和语法子集。
- **迁移实践**：适合需要多套构建或安全合规的前端运行时；代价是双路径测试；更简单的替代是单一 CSP 配置；最小契约是“求值器可注入、插件可注册、危险能力可关闭”。边界测试：同一组件在默认与 CSP 构建下运行，简单表达式结果一致，动态属性与 `x-html` 路径按预期拒绝。

## 核心运行链路

沿用全景图的名称，这里追踪四条真实链路：页面启动、点击更新、表单提交、外部 DOM 变更。每条链路都标出调用方向、返回、异步交接和状态提交点。

### 链路一：页面启动与首次绑定

```mermaid
flowchart TD
  accTitle: 页面启动与首次绑定流程
  N0["Alpine.start()"]
  N1["插件注册"]
  N2["观察器"]
  N3["根节点扫描"]
  N4["作用域"]
  N5["视图effect"]
  N0 -->|"先让插件注册"| N1
  N1 -->|"再启动观察器"| N2
  N1 -->|"启动根节点扫描"| N3
  N3 -->|"指令建立作用域"| N4
  N3 -->|"建立视图effect"| N5
```

读图：`Alpine.start()` 先让插件注册，再启动观察器与根节点扫描；指令在扫描过程中建立作用域和视图 effect。

```mermaid
sequenceDiagram
    accTitle: 页面启动如何完成首次绑定
    participant App as 应用
    participant Entry as 入口装配
    participant Tree as 树扫描
    participant Scope as 作用域求值
    App->>Entry: Alpine.start()
    Note over Entry: 向 document 派发初始化事件并启动观察
    Entry->>Tree: initTree 根节点
    Tree->>Scope: 求值 x-data
    Scope-->>Tree: 返回 reactive 数据
    Tree->>Tree: 写入 scope 并绑定视图
    Entry-->>App: 派发 alpine:initialized
```

对任务面板来说，这一轮扫描把 `x-data`、`x-for`、`x-if` 与 `x-text` 绑定起来。`start()` 只在最外层匹配根上调用 `initTree`，嵌套组件由父树 walker 在遍历时初始化；`alpine:init` 发生在扫描之前，插件必须在这个窗口或更早完成注册；`alpine:initialized` 发生在首轮扫描之后，但不等待通过 `deferInit` 挂起的树。

> **源码证据**：`packages/alpinejs/src/lifecycle.js` 的 `start`（节选，注释为讲解补充）。

```js
export function start() {
    if (started) warn('Alpine has already been initialized on this page. Calling Alpine.start() more than once can cause problems.')
    started = true
    if (! document.body) warn('Unable to initialize. Trying to load Alpine before `<body>` is available. Did you forget to add `defer` in Alpine\'s `<script>` tag?')

    dispatch(document, 'alpine:init') // 插件最先拿到 Alpine 对象
    dispatch(document, 'alpine:initializing')
    startObservingMutations()
    onElAdded(el => initTree(el, walk))
    onElRemoved(el => destroyTree(el))
    onAttributesAdded((el, attrs) => {
        if (queueAttributesForDeferredTree(el, attrs)) return // 挂起树先暂存属性变化
        directives(el, attrs).forEach(handle => handle())
    })

    let outNestedComponents = el => ! closestRoot(el.parentElement, true)
    Array.from(document.querySelectorAll(allSelectors().join(',')))
        .filter(outNestedComponents)
        .forEach(el => initTree(el)) // 嵌套组件交给父树遍历

    dispatch(document, 'alpine:initialized')
    setTimeout(() => warnAboutMissingPlugins())
}
```

`onElRemoved(el => destroyTree(el))` 在源码中重载了两种签名：第二个参数不是函数时，它把回调注册为全局移除监听器，而不是给当前元素注册 cleanup。这个 API 形态说明生命周期回调是模块级注册表，`start()` 只负责把默认回调接上。

### 链路二：点击事件到 DOM 更新

读图：用户点击任务面板的添加按钮后，事件先进入 `x-on`，表达式写入响应式状态；DOM 写入被推迟到调度器的微任务批次，由绑定 effect 完成。

```mermaid
sequenceDiagram
    accTitle: 点击如何经过求值器与调度器写回 DOM
    participant B as 浏览器
    participant On as x-on
    participant State as 响应式状态
    participant Sched as 调度器
    participant Eff as x-text effect
    B->>On: 点击按钮
    Note over On: evaluateLater 执行 count++
    On->>State: 读取并写入 count
    State-->>Sched: 通知依赖 effect
    Sched->>Sched: 微任务去重与排序
    Sched->>Eff: flushJobs 执行
    Eff->>State: 重新求值 count
    State-->>Eff: 返回新值
    Eff->>B: mutateDom 写文本
```

事件监听器只做两件事：把 `$event` 传入求值作用域，并把表达式交给 `evaluateLater`；真正的 DOM 更新发生在 effect flush 里。因此同一事件里连续写多个字段不会同步写多次，只有最后一个微任务批次看到最终状态。

`x-on` 的 cleanup 移除原生 listener，`x-text` 的 effect 在节点销毁时 `release`。表达式抛错时，`tryCatch` 把错误交给错误处理器，默认处理器打印警告后异步抛出；状态写入若在异常前已经发生，就不会被回滚。

> **源码证据**：`packages/alpinejs/src/directives/x-on.js` 与 `x-text.js`（节选，注释为讲解补充）。

```js
// x-on.js 节选：监听器只负责把事件送进求值器
directive('on', skipDuringClone((el, { value, modifiers, expression }, { cleanup }) => {
    let evaluate = expression ? evaluateLater(el, expression) : () => {}
    let removeListener = on(el, value, modifiers, (e) => {
        evaluate(() => {}, { scope: { '$event': e }, params: [e] })
    })
    cleanup(() => removeListener()) // 属性或节点移除时解绑
}))

// x-text.js：表达式结果在 effect 内写入文本节点
directive('text', (el, { expression }, { effect, evaluateLater }) => {
    let evaluate = evaluateLater(expression)
    effect(() => {
        evaluate(value => {
            mutateDom(() => { el.textContent = value })
        })
    })
})
```

这条链路的“返回”不是网络响应，而是 receiver 回调：`evaluateLater` 生成的函数接收一个值回调，表达式完成后调用它。Promise 表达式要等 resolve 后才进入 receiver，所以异步结果仍会走同一套 effect 更新路径。

### 链路三：表单输入与提交竞态

读图：用户在任务面板输入标题后直接回车时，`blur` 与 `submit` 的顺序不固定；两条分支都通过“提交前 flush pending model”收敛到最新值。

```mermaid
sequenceDiagram
    accTitle: 表单提交与 blur 的先后竞态
    participant Input as 输入控件
    participant Model as x-model
    participant Form as 表单
    participant On as x-on
    participant State as 响应式状态
    alt 先 blur 后 submit
        Input->>Model: blur 事件
        Model->>State: 写入新值
        Form->>On: submit 监听器
        On->>State: 执行提交表达式
    else submit 先于 blur
        Form->>On: submit 监听器
        On->>Model: 刷新 pending 更新
        Model->>State: 写入新值
        On->>State: 执行提交表达式
    end
    State-->>Input: effect 写回控件
```

两条分支最终都让提交表达式读到最新值；关键不是阻止 `blur`，而是在 `submit` 阶段执行表单的 pending 列表。`x-model.blur` 登记同步函数，`x-on` 的 submit 中间件在用户表达式之前逐一调用它。

这个协议只覆盖表单内的 `blur` 输入；没有 `form` 归属的控件不会被登记，也不会被 submit 中间件刷新。移除输入时 cleanup 必须从 form 列表删除回调，否则后续提交会调用已卸载控件的同步函数。

> **源码证据**：`packages/alpinejs/src/directives/x-model.js` 与 `src/utils/on.js`（节选，注释为讲解补充）。

```js
// x-model.js：把 blur 同步函数登记到最近的表单
if (hasBlurModifier) {
    listeners.push(on(el, 'blur', modifiers, syncValue))
    if (el.form) {
        let form = el.form
        let syncCallback = () => syncValue({ target: el })
        if (! form._x_pendingModelUpdates) form._x_pendingModelUpdates = []
        form._x_pendingModelUpdates.push(syncCallback)
        cleanup(() => {
            if (form._x_pendingModelUpdates) {
                form._x_pendingModelUpdates.splice(form._x_pendingModelUpdates.indexOf(syncCallback), 1)
            }
        })
    }
}

// utils/on.js：submit 先刷新 pending model，再执行用户表达式
if (event === 'submit') {
    handler = wrapHandler(handler, (next, e) => {
        if (e.target._x_pendingModelUpdates) e.target._x_pendingModelUpdates.forEach(fn => fn())
        next(e)
    })
}
```

测试 `x-model.blur syncs value before form submit handler runs` 覆盖了这条竞态：输入 `hello` 后不手动失焦，直接 `form.requestSubmit()`，提交表达式应读到 `hello`；测试也覆盖输入移除后不抛错的清理路径。

### 链路四：外部 DOM 变更与恢复

读图：拖拽库把任务卡片移动到另一个容器时，观察器把记录交给 `onMutate` 批处理；真正移除的节点走销毁，新增且已连接的节点走初始化，移动与包裹被跳过。

```mermaid
sequenceDiagram
    accTitle: 外部 DOM 变更如何触发销毁与初始化
    participant P as 页面脚本
    participant DOM as DOM
    participant Obs as 变更观察
    participant L as 生命周期
    participant N as 节点与效应
    P->>DOM: 移除、移动或包裹节点
    DOM-->>Obs: MutationRecord 数组
    Obs->>L: onMutate 批处理
    L->>L: 抵消 move 与 wrap
    opt 节点真正移除
        L->>N: dequeue effect 并执行 cleanup
    end
    opt 节点新增且已连接
        L->>N: 绑定指令并登记 effect
    end
    Note over L,N: 清理与初始化都在微任务批次内完成
```

观察器回调先归类节点与属性，再执行清理和初始化；`_x_marker` 过滤已初始化节点。因为清理不是同步执行，测试通常要等一个微任务再断言副作用消失。移动与包裹会制造“同时移除加新增”的记录，`onMutate` 通过抵消 `removedNodes` 与 `addedNodes`、以及 `added.contains` 检查跳过它们；否则拖拽库每次移动都会销毁并重建组件。

> **源码证据**：`packages/alpinejs/src/mutation.js` 的 `onMutate` 节点过滤（节选，注释已翻译）。

```js
if (mutations[i].type === 'childList') {
    mutations[i].removedNodes.forEach(node => {
        if (node.nodeType !== 1) return
        if (! node._x_marker) return // 未初始化的节点无需清理
        removedNodes.add(node)
    })
    mutations[i].addedNodes.forEach(node => {
        if (node.nodeType !== 1) return
        if (removedNodes.has(node)) { // 同一批中的 move，抵消移除记录
            removedNodes.delete(node)
            return
        }
        if (node._x_marker) return // 已初始化节点不重复加入
        addedNodes.push(node)
    })
}

for (let node of removedNodes) {
    if (addedNodes.some(i => i.contains(node))) continue // wrap 时跳过清理
    onElRemoveds.forEach(i => i(node))
}
```

### 元素生命周期状态

读图：元素在 `initTree` 成功后进入已初始化；插件给 `_x_ignore` 的节点不会进入该状态。属性移除只清理对应 handler，节点移除才销毁整个元素。

```mermaid
stateDiagram-v2
    accTitle: 元素从初始化到清理的状态
    [*] --> 未初始化
    未初始化 --> 已初始化: initTree 成功
    已初始化 --> 已初始化: 移动或包裹
    已初始化 --> 属性已清理: 属性移除
    属性已清理 --> 已初始化: 属性重新添加
    已初始化 --> 已销毁: 节点移除
    已销毁 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未初始化 | 节点插入或页面启动 | 没有 `_x_marker`，没有元素级 effect | 通过 `initTree` 绑定 |
| 已初始化 | `initTree` 完成 | 持有 marker、scope、effect 与监听器 | 正常求值与更新 |
| 已初始化 | 节点移动或被包裹 | 标记与状态保留，不清理也不重建 | 无需处理，继续使用 |
| 属性已清理 | 某个属性被移除 | 对应 handler 的 cleanup 已执行，其他属性仍在 | 重新添加属性可重建 handler |
| 已销毁 | `destroyTree` 或节点移除 | effect 出队，cleanup 执行，marker 删除 | 不应再求值或写入 |

这张状态图是从 `_x_marker`、`_x_ignore` 和 cleanup 行为反推的运行模型，源码没有显式状态枚举。属性清理与节点销毁是两条不同路径：前者只释放某个 handler，后者释放整个元素及其子树。

#### 链路小结

- **启动**：`alpine:init` 是插件窗口，最外层根扫描避免嵌套组件重复初始化。
- **事件**：DOM 写入发生在微任务 flush，同一个批次只看到最终状态；错误不自动回滚已写入的状态。
- **表单**：提交前 flush pending model 解决 `submit` 先于 `blur` 的竞态；无表单归属的控件不在协议内。
- **变更**：移动与包裹保留 marker；清理后可安全重新初始化，但清理时机是下一批变更处理。

## 关键机制与设计取舍

下面四项机制决定了 Alpine 的行为边界：作用域如何解析，更新如何排队，DOM 写入如何不回流，以及不使用动态函数时如何求值。

以下分析以 3.17.6 源码与测试为准；“为什么这样取舍”的表述是架构推断，不是作者原话。

### 机制：作用域代理的读写不对称

读图：表达式里的自由变量通过 `with(scope)` 进入 Proxy；读取从当前组件开始，沿 dataStack 向外找第一个命中的对象。

```mermaid
flowchart TD
    accTitle: 表达式读取如何在作用域链上命中
    A([表达式 count++]):::entry --> B[with 构建作用域]:::core
    B --> C[[ScopeProxy 读取]]:::core
    C --> D{当前组件有 count}:::core
    D -->|是| E[返回当前值]:::ok
    D -->|否| F[继续向父作用域]:::warn
    F --> G[命中父组件或 Magic]:::ok
```

`mergeProxies` 的 `get` 用 `objects.find(obj => Reflect.has(obj, name))` 取第一个命中；因为当前组件和 `$event` 放在数组前部，它们可以遮蔽父级。`ownKeys` 返回各层键的并集，`toJSON` 则把代理折叠成普通对象，方便调试与序列化。

写入规则与读取并不对称：`set` 先在原型链上找声明该键的对象，找不到时把值写到数组最后一个对象。也就是说，读取是“最近命中”，写入是“写回已声明处”，未声明变量会落到最外层 dataStack。

| 操作 | 查找规则 | 写入或返回目标 | 边界 |
| --- | --- | --- | --- |
| 读取 | 第一个 `Reflect.has` 命中的对象 | 该对象上的值 | 无命中返回 `undefined` |
| 写入 | 第一个原型链上声明该键的对象 | 该对象上的 setter 或属性 | 无声明时写数组尾部 |
| 枚举 | 各对象自有键的并集 | 返回新数组 | 不包含继承键 |

> **源码证据**：`packages/alpinejs/src/scope.js` 的 `mergeProxyTrap`（节选，注释为讲解补充）。

```js
let mergeProxyTrap = {
    get({ objects }, name, thisProxy) {
        if (name == "toJSON") return collapseProxies
        // 读取取第一个命中对象，当前组件因此可以遮蔽父级
        return Reflect.get(
            objects.find(obj => Reflect.has(obj, name)) || {},
            name,
            thisProxy
        )
    },
    set({ objects }, name, value, thisProxy) {
        let target
        for (const obj of objects) {
            target = keyInPrototypeChain(obj, name)
            if (target) break
        }
        if (! target) target = objects[objects.length - 1] // 未声明则写栈尾
        const descriptor = Object.getOwnPropertyDescriptor(target, name)
        if (descriptor?.set && descriptor?.get) {
            return descriptor.set.call(thisProxy, value) || true // 保留 getter/setter 的 this
        }
        return Reflect.set(target, name, value)
    },
}
```

这种设计避免为每个组件复制父作用域，嵌套组件只追加一层数组；代价是每次读取线性扫描 dataStack，且“未声明变量写栈尾”对初学者并不直观。迁移时若作用域层级很深，可以扁平化数据或缓存 lookup，但最小契约仍是“读取最近优先、写入落到声明处”。

### 机制：单次 flush 的调度不变量

读图：响应式写入被去重后进入队列；事务期间只入队不排微任务；flush 时结构 effect 先执行，执行中再次入队的同一个 job 被忽略。

```mermaid
sequenceDiagram
    accTitle: 微任务 flush 如何去重并重排结构任务
    participant State as 响应式状态
    participant Sched as 调度器
    participant Queue as 任务队列
    participant Eff as effect
    State->>Sched: 写入触发 effect
    Sched->>Queue: 引用去重后入队
    alt 事务进行中
        Sched->>Sched: 只入队不排微任务
        Note over Sched: commit 后统一刷新
    else 普通写入
        Sched->>Sched: 只排一个微任务
    end
    Sched->>Queue: flushJobs
    Queue->>Eff: 结构任务优先
    Eff->>Eff: 写 DOM 并可能写回状态
    Eff->>State: 再次写入
    State->>Sched: 再次通知同一 effect
    Sched-->>Sched: 已在队列，忽略
```

`queueJob` 用函数引用去重，flush 结束前已执行的 job 仍留在数组里，所以自触发、互相触发在同一个 flush 中只执行一次。事务门控只阻止 `queueFlush` 排新的微任务，不阻止 job 入队，也不会取消已经排定的 flush。

真正决定执行顺序的是 `compareJobs`：结构 job 排普通 job 之前；两个结构 job 先比当前 DOM 深度，再比创建时分配的 `order`。深度计算会沿 `_x_teleportBack`、`ShadowRoot.host` 和 `parentElement` 向上走，因此 teleport 出去的节点仍按逻辑归属排序。

> **源码证据**：`packages/alpinejs/src/scheduler.js` 的 `queueJob`、`flushJobs` 与 `compareJobs`（节选，注释为讲解补充）。

```js
function queueJob(job) {
    if (! queue.includes(job)) { // 同一 flush 内按函数引用去重
        queue.push(job)
        if (job._x_schedulerPriority !== undefined) queueNeedsSort = true
    }
    queueFlush()
}

export function flushJobs() {
    flushPending = false
    flushing = true
    for (let i = 0; i < queue.length; i++) {
        if (queueNeedsSort) sortPendingJobs(i) // 只重排尚未执行的尾部
        queue[i]()
        lastFlushedIndex = i
    }
    queue.length = 0 // 整批结束后才允许同一 job 再次入队
    lastFlushedIndex = -1
    queueNeedsSort = false
    flushing = false
}
```

```js
function compareJobs(a, b, depths) {
    if (! isStructural(a)) return isStructural(b) ? 1 : 0 // 普通 job 永远排后
    if (! isStructural(b)) return -1
    let depthDifference = getElementDepth(a._x_schedulerPriority.el, depths)
        - getElementDepth(b._x_schedulerPriority.el, depths)
    // 深度相同才用创建顺序打破平局，保证稳定的父子顺序
    return depthDifference || a._x_schedulerPriority.order - b._x_schedulerPriority.order
}
```

::warning[flushJobs 没有 try/finally 复位 flushing；自定义 effect 若在 flush 中抛错，后续调度可能停摆，核心未提供恢复]

整批去重防止了自触发循环，但也意味着“在 effect 内再次调度自己”不会在本轮重跑；需要连续求值的逻辑应放到下一次微任务，或把状态拆分到不同 effect。这个取舍换来了确定性，代价是调试时必须意识到当前 DOM 可能仍是上一轮的值。

### 机制：观察器批处理与自观察隔离

读图：`mutateDom` 在写入前停止观察并收走未交付记录，写入后无论成功或抛错都恢复观察；外部变更仍由观察器批量回调。

```mermaid
sequenceDiagram
    accTitle: 写入 DOM 时如何隔离自观察
    participant Alpine as Alpine
    participant Obs as 变更观察
    participant DOM as DOM
    participant Effects as 效应
    Alpine->>Alpine: mutateDom 写入
    Alpine->>Obs: stopObservingMutations
    Obs-->>Alpine: takeRecords 封存未交付记录
    Alpine->>DOM: 执行写入
    alt 写入成功
        Alpine->>Obs: startObservingMutations
    else 写入抛错
        Alpine->>Obs: finally 恢复观察
        Alpine-->>Alpine: 重新抛出
    end
    DOM->>Obs: 外部插入节点
    Note over Obs: 浏览器交付 MutationRecord 数组
    Obs->>Alpine: onMutate 批处理
    Alpine->>Effects: 清理或初始化
```

正常外部变更由浏览器把 `MutationRecord[]` 交给 `onMutate`；`mutateDom` 调用 `stopObservingMutations` 时，`flushObserver` 用 `takeRecords()` 收走尚未交付的记录，把它们封装进 `queuedMutations`，并利用队列长度判断当前微任务是否是最后一批，统一 drain。`try/finally` 保证回调抛错后观察器仍然恢复。

观察器监听整个 `document` 的 `subtree`、`childList` 与 `attributes`，所以第三方库的 DOM 修改也会进入批处理；`onMutate` 必须足够便宜，并且只对带 Alpine 标记的节点或加载指令的元素做工作。`_x_ignoreMutationObserver` 给特殊节点提供了退出开关。

> **源码证据**：`packages/alpinejs/src/mutation.js` 的 `flushObserver`、`mutateDom`（节选，注释为讲解补充）。

```js
export function flushObserver() {
    let records = observer.takeRecords()
    queuedMutations.push(() => records.length > 0 && onMutate(records))
    let queueLengthWhenTriggered = queuedMutations.length
    queueMicrotask(() => {
        // 长度相等说明这是本轮事件循环最后一次排队，统一处理全部批次
        if (queuedMutations.length === queueLengthWhenTriggered) {
            while (queuedMutations.length > 0) queuedMutations.shift()()
        }
    })
}

export function mutateDom(callback) {
    if (! currentlyObserving) return callback()
    stopObservingMutations()
    try { return callback() }
    finally { startObservingMutations() } // 抛错也必须恢复观察
}
```

::warning[DOM 移除后的 cleanup 在下一批变更处理时执行，不能假设 remove() 同步停止了 effect 或监听器]

若没有这层隔离，`x-bind` 修改属性会再次触发属性新增回调，`x-show` 修改 `style` 也会被当成外部变更，最终形成“指令写 DOM、观察器再触发指令”的回环。把观察范围放到整个文档，同时把自写入包进暂停窗口，是“实现简单”与“边界可控”之间的折中。

### 机制：无 eval 的受限解释器

读图：默认构建把字符串编译成 `AsyncFunction`，CSP 构建改用 tokenizer、parser 和 evaluator 解释 AST；两条路径共用 receiver 与指令层。

```mermaid
flowchart TD
    accTitle: 默认求值与 CSP 求值的分叉
    A([x-text 表达式]):::entry --> B{构建类型}:::core
    B -->|默认| C[AsyncFunction 编译]:::core
    C --> D[with scope 执行]:::ok
    B -->|CSP| E[Tokenizer 生成 AST]:::core
    E --> F[Evaluator 解释]:::core
    F --> G{访问受限对象}:::warn
    G -->|是| H([抛出错误]):::danger
    G -->|否| D
```

`@alpinejs/csp` 在启动时用 `cspEvaluator` 替换 `normalEvaluator`，并覆盖 `x-html` 为报错指令。==CSP 变体以替换求值器为轴心，并封禁 x-html==；它的求值路径不调用 `Function` 或 `AsyncFunction`，而是在运行时对表达式分词、建 AST、逐节点求值。代价是 `packages/csp/src/parser.js` 约千行代码、语法子集受限，以及每次求值都要走解释路径。

支持范围以源码和测试为准：字面量、算术与逻辑、条件、方法调用、作用域变量赋值可用；箭头函数、模板字面量、解构、展开、全局对象访问会被拒绝，DOM 对象赋值也会被拦截。文档与 3.17.6 parser 测试对普通对象属性赋值说法不同，升级时以对应版本测试为准。

> **源码证据**：`packages/csp/src/parser.js` 的访问检查与 `generateRuntimeFunction`（节选并简化，注释为讲解补充）。

```js
// Evaluator 类方法节选：按属性名阻断危险入口
const dangerousKeywords = new Set([
    'constructor', 'prototype', '__proto__', 'setAttribute', 'appendChild', // 仅列节选
])
class Evaluator {
    checkForDangerousKeywords(keyword) {
        if (typeof keyword !== 'symbol') keyword = String(keyword)
        if (dangerousKeywords.has(keyword)) {
            throw new Error(`Accessing "${keyword}" is prohibited in the CSP build`)
        }
        return keyword
    }
}

// 把表达式解析成 AST，再返回可反复执行的解释函数
export function generateRuntimeFunction(expression) {
    const tokens = new Tokenizer(expression).tokenize()
    const ast = new Parser(tokens).parse()
    const evaluator = new Evaluator()
    return (options = {}) => evaluator.evaluate({ node: ast, scope: options.scope })
}
```

::warning[CSP 构建只解决 unsafe-eval，不能替代对用户 HTML 的净化，也不阻止组件函数内部的 DOM 写入]

与 `petite-vue` 的对照能把取舍说得更清楚：后者在 README 中明确不提供 CSP 构建，因为“附带表达式解析器会抵消轻量目标”，并建议严格 CSP 场景使用预编译模板的标准 Vue。Alpine 选择了相反方向：保留 HTML 内联表达式的开发体验，用额外解析器和语法限制换取 CSP 兼容。

### 取舍对照

| 约束 | Alpine 的选择 | 得到的收益 | 付出的代价 |
| --- | --- | --- | --- |
| 想直接写 HTML 表达式 | `AsyncFunction` 加 `with(scope)` | 完整 JavaScript 语法与渐进增强 | 需要 `unsafe-eval`，因此有 CSP 变体 |
| 一次事件里多次写状态 | 微任务批处理加引用去重 | 减少 DOM 写入，避免重复渲染 | DOM 更新不再同步，调试要看微任务 |
| 第三方库也会改 DOM | 全局 `MutationObserver` 加 `mutateDom` | 能感知动态节点，支持渐进增强 | 每次自写入都要隔离，观察器有全局成本 |
| 列表频繁重排 | key 先认领旧节点，再销毁剩余 | 保留 DOM 实例与内部状态 | key 必须稳定，scope 刷新要处理复用 |
| 严格 CSP | 自研 AST 解释器 | 不放开 `unsafe-eval` 也能运行 | 语法子集、解析器体积与双构建测试 |

## 实践建议与设计启示

### 最小接入

读图：两条接入路径分别是 CDN 自动启动与模块显式启动；无论走哪条，页面都需要一个 `x-data` 根，表单与列表指令才会生效。

```mermaid
flowchart TD
    accTitle: 两种接入路径如何汇总到页面初始化
    A([固定版本 script defer]):::entry --> B[CDN 自动启动]:::core
    C([npm install alpinejs]):::entry --> D[导入并显式启动]:::core
    B --> E[[扫描 x-data 根]]:::async
    D --> E
    E --> F[x-model 绑定表单]:::core
    F --> G[x-for 渲染列表]:::ok
    G --> H[(浏览器 DOM)]:::store
```

最小页面只需要 `index.html` 中的 Alpine 脚本和一个 `x-data` 根；使用打包器时再加一个入口模块 `main.js`，在其中 `import Alpine`、注册插件、调用 `start()`。CDN 路径要求脚本带 `defer`，生产环境固定版本；模块路径要求只调用一次 `start()`，并保证插件注册在其之前。

下面是一个可直接运行的简化示例：表单提交写入状态，`x-for` 渲染列表，`x-model` 同步输入。

```html
<!-- index.html：生产环境固定版本，脚本加 defer -->
<script defer src="https://cdn.jsdelivr.net/npm/alpinejs@3.17.6/dist/cdn.min.js"></script>

<div x-data="{ draft: '', items: ['读源码', '画时序图'],
             add() { if (this.draft) { this.items.push(this.draft); this.draft = '' } } }">
  <form @submit.prevent="add">
    <input x-model.trim="draft" placeholder="新增条目">
    <button type="submit">添加</button>
  </form>
  <ul>
    <template x-for="item in items" :key="item">
      <li x-text="item"></li>
    </template>
  </ul>
</div>
```

模块接入时用 `import Alpine from 'alpinejs'; window.Alpine = Alpine; Alpine.plugin(...); Alpine.start()`，不需要额外配置；若使用 CSP 构建，则把导入替换为 `@alpinejs/csp`，并在 CSP 头里移除 `unsafe-eval`。

### 运行边界

读图：Alpine 与 Vue 响应式引擎都运行在浏览器主线程，静态资源来自 CDN 或打包产物；核心不包含服务端进程，可选持久化由插件写到 `localStorage`。

```mermaid
flowchart TD
    accTitle: Alpine 应用的部署与运行边界
    subgraph Browser[浏览器主线程]
        Page[页面与 x-data]:::entry
        Runtime[Alpine 运行时]:::core
        Vue[[Vue 响应式引擎]]:::external
        DOM[(DOM 与事件)]:::store
        Storage[(localStorage)]:::store
    end
    subgraph Static[静态资源]
        CDN[CDN 或打包产物]:::external
    end
    CDN --> Page --> Runtime
    Runtime --> Vue
    Runtime --> DOM
    Runtime -. 可选持久化 .-> Storage
```

部署时只需要分发 HTML 与 JavaScript，没有额外服务进程或数据库；`@vue/reactivity` 被一起打进构建产物。浏览器主线程负责事件、微任务、DOM 观察与响应式刷新，任何阻塞主线程的长任务都会推迟 effect flush 与 cleanup。`localStorage` 只在启用 Persist 插件时出现，核心 store 只是页面内响应式 map，不等价于跨页面持久化。

### 选型决策

读图：先判断 CSP 约束，再判断是否需要更小体积和更接近 Vue 的语法；CSP 约束下若表达式不能受限，直接选择预编译模板的标准 Vue。

```mermaid
flowchart TD
    accTitle: Alpine 与相关方案的选型条件
    A([选择运行时]):::entry --> B{严格 CSP}:::warn
    B -->|是| C{可约束表达式}:::core
    C -->|是| D([CSP 构建]):::ok
    C -->|否| E([Vue 预编译]):::ok
    B -->|否| F{更小体积且近 Vue}:::core
    F -->|是| G([petite-vue]):::ok
    F -->|否| H([默认 Alpine]):::ok
```

需要严格 CSP 时，Alpine CSP 构建的前提是表达式能收敛到简单语法：复杂逻辑放进 `Alpine.data()` 组件函数，避开箭头函数、模板字面量、解构和全局对象。若无法约束表达式，预编译模板的标准 Vue 更合适，因为运行时不需要从 HTML 字符串解释 JavaScript。

没有 CSP 约束时，`petite-vue` 的 README 自述约 6kb、体积约为 Alpine 一半、没有 transition 系统，并且更贴近 Vue 语法；需要过渡、插件生态或 CSP 构建时，Alpine 更合适。这个选择不是“谁更强”，而是“把复杂度放在构建期还是运行时”。

### 排障路径

读图：先看控制台是否有 CSP 拦截，再按“动态节点不响应、提交值滞后、表达式或清理异常”逐层缩小范围。

```mermaid
flowchart TD
    accTitle: Alpine 页面异常的排查顺序
    A([页面行为异常]):::entry --> B{控制台 CSP 报错}:::warn
    B -->|是| C[换 CSP 构建或改策略]:::ok
    B -->|否| D{动态节点无响应}:::core
    D -->|是| E[检查根节点与标记]:::ok
    D -->|否| F{提交值滞后}:::core
    F -->|是| G[检查 blur 与 pending]:::ok
    F -->|否| H[检查表达式与 cleanup]:::ok
```

控制台出现 `unsafe-eval` 或 `x-html` 报错时，先确认是否误用了默认构建；动态节点不响应时，检查它是否位于 `x-data` 根内、是否被 `x-ignore` 跳过、是否因为移动或包裹保留了旧 marker；提交值滞后时，检查是否有 `x-model.blur`、控件是否在 `form` 内、提交处理是否在 `x-on` 的 submit 路径上。

若以上都不成立，再看表达式错误与清理：默认错误处理器会打印 `Alpine Expression Error` 并异步抛出；移除节点后仍看到更新，说明监听器或 effect 没走 cleanup，或数据又被污染。此时回到 cleanup 注册点，而不是加 `$nextTick` 掩盖时序。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 第三方库也会修改 DOM | 单一生命周期入口、marker 去重、cleanup 协议 | 若框架独占 DOM，改为显式挂载与卸载，不必保留全局观察器 | 移动节点不重建；移除节点后 effect 停止 |
| 行为写在 HTML 属性上 | 描述符解析、显式优先级、元素级工具 | 新场景改为插件 manifest 或中间件顺序表 | `data` 先于 `init`；移除属性释放 handler |
| 一次事件写多个状态 | 微任务去重、结构任务优先、事务提交 | 跨进程或异步任务不能只靠微任务，需要版本号或幂等键 | 同 job 只执行一次；父子结构顺序正确 |
| 表单输入与提交交错 | 控件事件与状态写回分离，提交前 flush | 富文本与 IME 场景要增加 composition 事件处理 | submit 先于 blur 时仍读到最新值 |
| 列表频繁重排 | 先认领旧 key，再销毁未认领节点 | 虚拟列表还要维护窗口与测量状态，key 必须稳定 | key 平移后节点实例保留、文本更新 |
| 严格 CSP 与内联表达式冲突 | 求值器可替换、默认与 CSP 双构建 | 若必须完整 JavaScript，改用预编译或沙箱隔离 | 同一组件双构建测试；危险访问被拒绝 |

### 已知限制与工程建议

- **没有虚拟 DOM**：`x-for` 会为集合中的每一项创建真实节点，选项很多时需要考虑分页或外部虚拟列表；核心不提供窗口化。
- **`x-html` 直接写 `innerHTML`**：只用于可信内容；默认构建允许动态函数，CSP 构建禁用 `x-html`，但两者都不替代对用户输入的净化。
- **`start()` 不是幂等操作**：重复调用会警告后继续执行；应用入口要保证单次启动，测试环境尤其要清理页面状态。
- **清理是批处理语义**：节点移除后要等下一批 mutation 处理，断言“副作用已停止”时应让出一个微任务；不要依赖同步清理。
- **调度器缺少异常复位**：自定义 effect 在 flush 中抛错可能让 `flushing` 卡住；把可能抛错的逻辑放在 effect 外，或用应用级错误边界兜住。

## 参考来源

### 相关高星 GitHub 仓库

- [vuejs/core](https://github.com/vuejs/core)：Alpine 默认响应式引擎 `@vue/reactivity` 的来源，可对照 Proxy、effect 与依赖追踪实现。
- [vuejs/petite-vue](https://github.com/vuejs/petite-vue)：同属渐进增强路线，README 的 Comparison with Alpine 与 Security and CSP 说明轻量、Vue 语法与 CSP 之间的取舍。

### 相关深度文章与官方资料

- [Alpine.js CSP Build](https://alpinejs.dev/advanced/csp)：说明标准构建为何违反 `unsafe-eval`，以及 CSP 构建的安装、支持与限制。
- [Alpine.js Reactivity](https://alpinejs.dev/advanced/reactivity)：解释 `Alpine.reactive()` 与 `Alpine.effect()` 的关系，以及依赖收集只发生在 effect 执行期间。
- [Alpine.js Extending](https://alpinejs.dev/advanced/extending)：给出插件、指令、magic、`deferInit` 的公开扩展契约，可与 `src/plugin.js`、`src/deferInit.js` 对照。
- [Alpine.js Installation](https://alpinejs.dev/essentials/installation)：说明 CDN 自动启动、模块手动启动，以及扩展注册必须位于 `import` 与 `start()` 之间。
- [Vue Reactivity API: Core](https://vuejs.org/api/reactivity-core.html)：解释 `reactive()` 的深层 Proxy 与 `effect()` 的依赖追踪模型，帮助理解 Alpine 复用部分的行为。
- [MDN: MutationObserver](https://developer.mozilla.org/en-US/docs/Web/API/MutationObserver)：核对观察器回调、`takeRecords()` 与 `disconnect()` 的浏览器语义。
- [MDN: Content Security Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP)：核对 `unsafe-eval`、nonce、CSP 作为 XSS 纵深防御而非净化替代品的定位。
