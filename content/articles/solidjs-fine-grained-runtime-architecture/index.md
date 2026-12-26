---
slug: solidjs-fine-grained-runtime-architecture
title: SolidJS 2.0 源码导读：编译模板、信号图与 Owner 树
summary: 从一次待办列表点击出发，拆解 SolidJS 2.0 如何用编译期模板、推拉式信号图、暂存提交的 keyed 列表和流式 SSR/hydration，把组件函数变成可局部更新的运行时。
topics:
- open-source
tags:
- architecture
- runtime
- rust
- typescript
- reactivity
language: zh
status: published
access: free
published_at: 2026-12-26T08:30:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/solidjs/solid
  references:
  - https://deepwiki.com/solidjs/solid
  generated_at: 2026-12-26T08:59:55.110Z
---

# SolidJS 2.0 源码导读：组件只跑一次，更新发生在哪里

> 本文基于 `solidjs/solid` 的 `main` 分支提交 `0f7af14`（`solid-js` 2.0.6、`@solidjs/web` 2.0.6、`@solidjs/compiler` 2.0.5）。源码路径均以仓库根目录为基准。

## 核心结论

- **组件是装配函数，不是更新单元。** 编译器把静态结构压成模板字符串，把动态位置变成 `insert` 等调用；==组件函数只在挂载时执行一次==，之后重跑的是读取信号的表达式、memo 和 effect。
- **更新先暂存，再统一提交。** `setSignal` 把新值放进 `_pendingValue`，标记订阅者并调度微任务；`flush()` 先重算派生值，再运行渲染副作用和用户副作用。
- **生命周期由 Owner 树管理。** memo、effect 和 cleanup 都挂在创建它们的 Owner 下；父级销毁时先清理子级，再执行自身 cleanup，脱离父级必须显式 `runWithOwner(null, ...)`。
- **Keyed 列表按身份复用行，并保证强中止。** `mapArray` 先把新行和待删除行放进暂存区，只有所有映射回调都成功才提交；回调抛错时只释放本轮新建的行，旧映射保持可用。
- **SSR 与 hydration 复用同一组信号 API。** `renderToStream` 先发壳，再按边界补片段；`hydrate` 认领服务端节点并恢复绑定，客户端采用序列化值、不重新发请求。

## 背景

```mermaid
flowchart TD
  accTitle: Solid 2.0 的职责如何拆分
  N0["Solid 2.0"]
  N1["solidjs/signals"]
  N2["solidjs/web"]
  N3["solidjs/compiler"]
  N4["solid-js"]
  N5["组件与控制流"]
  N6["类型入口"]
  N0 -->|"管信号与调度"| N1
  N0 -->|"管 DOM、SSR、hydration"| N2
  N0 -->|"管 JSX 转换"| N3
  N0 -->|"保留 solid-js"| N4
  N4 -->|"保留组件与控制流"| N5
  N4 -->|"保留类型入口"| N6
```

Solid 1.x 常被理解为 `solid-js/web` 里的一个运行时；Solid 2.0 把职责拆成三个可独立发布的包：`@solidjs/signals` 管**细粒度响应式**信号与调度，`@solidjs/web` 管 DOM、SSR 与 hydration，`@solidjs/compiler` 管 JSX 到 DOM/SSR 代码的转换。`solid-js` 则保留渲染器无关的组件、控制流和类型入口。

这个拆分决定了阅读顺序：先看**编译期模板**产出什么，再看信号图如何跟踪和提交，最后看 Web 运行时如何把结果写进真实 DOM 与 HTML。下文所有机制都围绕同一条待办列表用例展开。

本文只追到源码可证的行为；SSR writer 内部的逐块写入时序与完整 hydration 序列化格式，材料未说明，涉及处按公开契约描述。

## 深入分析

下面按“全景、组件、链路、机制”四层展开：先用待办列表用例划定边界，再进入每个组件，最后把可迁移的设计压缩成对照表。源码片段中的中文注释均为讲解补充，路径与符号在代码块首行标注。

## 系统全景

设想一个待办页：服务端先返回可读的 HTML，浏览器在脚本到达后接管事件；用户勾选一项时，只更新这一行的复选框，不重建整张列表。这个用例同时约束编译产物、信号图、列表协调和 SSR/hydration 四条边界。

```mermaid
flowchart TD
    accTitle: SolidJS 2.0 的编译期、浏览器运行时与服务端边界
    subgraph Build[编译期入口]
        C([编译入口]):::entry
    end
    subgraph Client[浏览器]
        W[Web 运行时]:::core
        D[(真实 DOM)]:::store
    end
    subgraph Core[响应式内核]
        S[信号依赖图]:::core
        O[(Owner 树)]:::store
        L[列表协调器]:::core
    end
    subgraph Server[服务端输出]
        R[SSR 渲染器]:::core
        H[/HTML 与流/]:::external
    end
    C -->|编译产物| W
    W --> S
    W --> L
    W --> O
    S --> O
    L --> O
    W --> D
    R --> S
    R --> H
    H -->|接管| W
```

读图目标：先看编译产物如何进入浏览器运行时，再看服务端与浏览器如何共享 API 边界。

```mermaid
flowchart TD
  accTitle: 服务端渲染如何复用 API 并进入状态
  N0["solidjs/signals"]
  N1["服务端渲染"]
  N2["server/signals.ts"]
  N3["浏览器调度"]
  N4["pending/ready"]
  N1 -->|"复用同一组 API"| N0
  N1 -->|"采用拉取式实现"| N2
  N2 -->|"替代浏览器调度"| N3
  N2 -->|"读取进入"| N4
```

图中把编译期、浏览器和服务端分成三个边界：编译器只产出模块代码，不持有运行时状态；`@solidjs/signals` 是渲染器无关的图；`@solidjs/web` 才接触 DOM 与 HTML。服务端渲染复用同一组 API，但 `packages/solid/src/server/signals.ts` 用拉取式实现替代浏览器调度；服务端读取也会进入 pending/ready 状态，而不是另写一套数据层。

| 子系统 | 主要功能 | 核心接口与入口 | 调用方 | 依赖 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 编译期 | 把 JSX 转成 DOM 或 SSR 代码 | `transform`、`@solidjs/compiler` | Vite/Babel 集成 | Oxc、目标运行时模块名 | JSX 源码到模块代码 | 无运行时状态 | `packages/compiler/src/lib.rs`、`packages/compiler/src/dom/static_template.rs` |
| 响应式内核 | 信号、派生、批处理、生命周期 | `createSignal`、`createMemo`、`flush`、`createRoot` | 组件、JSX 绑定、控制流 | 无外部运行时依赖 | 写入值到通知与重算 | 依赖图、Owner 树、调度队列 | `packages/signals/src/core/core.ts`、`scheduler.ts`、`owner.ts` |
| 列表控制流 | 按 key 复用行并暂存提交 | `For`、`mapArray` | 用户 JSX | 响应式内核的 computed、Owner、signal | 数组到行映射 | 行 Owner、行信号、新旧映射 | `packages/signals/src/map.ts`、`packages/solid/src/client/flow.ts` |
| Web 运行时 | 挂载、DOM 绑定、事件委托 | `render`、`hydrate`、`insert`、`template` | 应用入口、编译产物 | 响应式内核、编译产物、DOM 平台 | 模板与 accessor 到 DOM | DOM 节点、根事件容器 | `packages/web/src/client.ts`、`packages/solid/src/client/component.ts` |
| 服务端渲染 | 输出壳、流式片段、hydration 数据 | `renderToStream`、`renderToString` | 服务端 handler | 响应式内核、序列化器、平台流 | 组件树到 HTML 或流 | 请求上下文、边界状态、序列化记录 | `packages/web/src/server.ts`、`packages/solid/src/client/hydration.ts` |

把边界合并会立刻付出两类代价：

| 合并方式 | 直接后果 |
| --- | --- |
| 编译器并入 Web 运行时 | 服务端和 universal 渲染器重复实现模板生成，构建期无法裁剪 |
| signals 并入 DOM | 自定义渲染器无法复用，信号与异步边界被 DOM 细节污染 |
| SSR 并入客户端入口 | 服务端 bundle 带入 DOM 全局访问，hydration 协议难以单独演进 |

```ts
// 构建边界：编译器只产出目标运行时代码，不执行组件
import { transform } from "@solidjs/compiler";

const source = `
  import { createSignal } from "solid-js";
  export function App() {
    const [n, setN] = createSignal(0);
    return <button onClick={() => setN(v => v + 1)}>{n()}</button>;
  }
`;
const { code } = transform(source, { filename: "App.jsx", generate: "dom" });
// code 导入 @solidjs/web 的 template、insert、delegateEvents 等原语
console.log(code);
```

后文始终用同一条待办列表：`<For each={todos()} keyed={t => t.id}>` 渲染行，勾选时用新数组替换 `todos`；服务端用 `<Loading>` 包住待办区，`renderToStream` 先发壳，客户端 `hydrate` 接管。

## 核心组件逐一拆解

### 子系统 A：编译期

在本文关注的链路里，编译期只做一件事：把一段 JSX 变成目标运行时的调用序列。它不执行组件，也不创建信号，因此同一份源码可以分别编译成浏览器 DOM、服务端 HTML 和自定义渲染器代码。

#### 组件：JSX 编译器

读图目标：看同一份 JSX 如何在不同 `generate` 下落到不同后端。

```mermaid
flowchart TD
    accTitle: JSX 编译器如何选择目标后端
    A([JSX 模块]):::entry --> B[transform 解析]:::core
    B --> C{目标后端}:::core
    C -->|DOM| D[DOM 模板与绑定]:::ok
    C -->|SSR| E[SSR 字符串拼接]:::ok
    C -->|通用| F[通用渲染器调用]:::ok
    C -->|动态| G[按标签路由]:::ok
```

编译器解决的是“运行时不要每次遍历 JSX 再决定怎么做”的问题，核心手段是**模板克隆**。它用 Rust 实现的 Oxc 前端解析源码，再由 `generate` 选择 DOM、SSR、universal 或 dynamic 后端；输出只依赖目标运行时，不依赖具体应用状态。DOM 后端把静态节点写成模板字符串，动态位置写成 `insert`；SSR 后端把同一结构写成字符串拼接；universal 后端把标签、属性和子节点交给调用方提供的渲染器。`transform` 的 Node 接口是稳定公共契约，Rust 的 `compile` API 仍标注为不稳定，集成方应固定版本。编译失败时 `transform` 抛出错误，调用方按构建失败处理。

| 用法 | 触发条件 | 输入 | 输出或副作用 | 失败表现 |
| --- | --- | --- | --- | --- |
| DOM | `generate: "dom"` | JSX 与目标运行时 | `template`、`insert` 等调用 | 编译错误抛出，不生成可运行模块 |
| SSR | `generate: "ssr"` | 同一份 JSX | 字符串渲染函数 | 同上 |
| universal | `generate: "universal"` | 自定义 `moduleName` | 渲染器原语调用 | 同上 |
| dynamic | `generate: "dynamic"` | 多渲染器配置 | 按标签路由的调用 | 配置错误时抛出 |

```js
// 编译器输出节选：packages/compiler/__tests__/fixtures/dom/textInterpolation/output.js
import { template as _$template } from "r-dom";
import { insert as _$insert } from "r-dom";

var _tmpl$ = /* @__PURE__ */ _$template(`<span>Hello `);
var _tmpl$2 = /* @__PURE__ */ _$template(`<span> John`);

const trailing = _tmpl$();
_$insert(trailing, name, null); // 动态文本只在这个位置建立更新

const leading = _tmpl$2();
var _el$7 = leading.firstChild;
_$insert(leading, greeting, _el$7); // 静态文本留在模板中，不参与更新
```

```mermaid
flowchart TD
  accTitle: 编译产物如何分离静态与动态
  N0["JSX 源码"]
  N1["编译器"]
  N2["template"]
  N3["克隆函数"]
  N4["insert"]
  N5["动态绑定"]
  N0 -->|"解析 JSX 与 hydration"| N1
  N1 -->|"生成静态骨架一次"| N2
  N2 -->|"返回克隆函数"| N3
  N1 -->|"提升 name 与 greeting"| N4
  N4 -->|"建立动态绑定"| N5
```

这段产物说明了编译器的取舍：`Hello ` 和 ` John` 留在模板里，只有 `name`、`greeting` 被提升为 `insert` 调用。`template` 返回一个克隆函数，==静态骨架只生成一次==，模块加载时解析模板；`insert` 才负责建立动态绑定。代价是编译器要理解 JSX 结构、属性、子节点和 hydration 标记，好处是运行时不再做整棵树的结构比较。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 编译期把“静态结构”和“动态位置”分开；运行时只保存模板克隆函数和少量绑定 |
| 必须保持的不变量 | 同一份 JSX 的静态骨架在服务端与客户端必须一致；动态位置要有稳定标记，不能靠运行时猜测 |
| 防止的故障 | 每次更新重建整棵 DOM、在模板里执行用户分支、hydration 时找不到对应节点 |
| 可迁移实践 | 适用条件：模板结构可静态判定、需要把同一视图编译到多个目标。代价：编译器复杂度和构建步骤。更简单的替代：小项目用运行时 `h()` 或模板字符串。最小契约：静态部分只生成一次，动态部分有稳定槽位。边界测试：编译 `<div>Hello {name}</div>`，改变 `name` 后只有文本节点更新，模板克隆函数不重新创建 |
| 验证方法 | 对 `generate: "dom"` 与 `"ssr"` 的同一输入做快照比对；检查输出是否只导入目标运行时，且编译过程不访问 DOM 全局 |

**设计与实践：编译期子系统**

| 项目 | 内容 |
| --- | --- |
| 分工与共同保证 | Oxc 解析、DOM/SSR/universal 后端和 `transform` 入口分层；共同保证一份源码可编译到多个目标，且构建期不引入运行时状态 |
| 设计理念 | 把能静态决定的事情前移，把动态绑定留给信号图；后端只负责代码形态，不负责调度 |
| 可迁移实践 | 适用条件：多种渲染目标共享同一套组件源码。代价：快照测试与编译器维护成本。更简单的替代：只支持一个目标时直接写目标代码。最小契约：`transform` 输入输出稳定，后端可插拔。边界测试：同一 JSX 分别编译到 DOM 与 SSR，都能独立加载且不依赖对方全局 |
| 验证方法 | 用同一输入跑 DOM/SSR 快照；在无 `document` 的 Node 进程中完成编译；确认控制流组件被自动导入到目标模块 |

### 子系统 B：浏览器运行时

浏览器运行时由三块组成：信号图决定“哪些计算要重跑”，列表协调器决定“哪些行能复用”，Web 运行时决定“DOM 的哪个位置要改”。它们共享 Owner 树，但各自不持有对方的生命周期。

#### 组件：响应式内核

读图目标：看一个计算节点为什么同时是“值”和“所有者”。

```mermaid
classDiagram
    accTitle: 响应式内核的核心类型与依赖
    class RawSignal {
        +_value: T
        +_pendingValue: T
        +_subs: ReactiveLink
        +_equals: Function
        +_config: number
    }
    class Computed {
        +_fn: Function
        +_deps: ReactiveLink
        +_depsTail: ReactiveLink
        +_flags: number
        +_statusFlags: number
    }
    class Owner {
        +_parent: Owner
        +_firstChild: Owner
        +_nextSibling: Owner
        +_disposal: Disposable
        +_cleanup: Function
    }
    class Root {
        +_root: true
        +dispose()
    }
    class ReactiveLink {
        +_dep: RawSignal
        +_sub: Computed
        +_nextDep: ReactiveLink
        +_prevSub: ReactiveLink
    }
    class Accessor {
        <<type>>
        +call() T
    }
    class Setter {
        <<type>>
        +call(value) T
    }
    class Signal {
        <<type>>
        +get: Accessor
        +set: Setter
    }
    RawSignal <|-- Computed
    Owner <|-- Computed
    Owner <|-- Root
    RawSignal "1" --> "*" ReactiveLink : _subs
    Computed "1" --> "*" ReactiveLink : _deps
    ReactiveLink --> Computed : _sub
    Signal --> Accessor
    Signal --> Setter
```

```mermaid
classDiagram
  accTitle: 信号类型如何映射运行时节点
  class N0["RawSignal"]
  class N1["Owner"]
  class N2["Computed"]
  class N3["Link"]
  class N4["Signal 元组"]
  class N5["Accessor"]
  class N6["Setter"]
  class N7["T"]
  N2 ..> N0 : 继承
  N2 ..> N1 : 继承
  N3 ..> N0 : _dep 指向被读节点
  N3 ..> N2 : _sub 指向读取者
  N4 ..> N5 : get 成员
  N4 ..> N6 : set 成员
  N7 ..> N4 : 泛型参数
```

响应式内核解决的问题是：状态变化后，如何只重跑依赖它的计算，而不是重跑组件，核心结构是一张**依赖图**。`createSignal` 返回一个零参 getter 和一个 setter；getter 在跟踪作用域内读取时建立依赖，setter 把新值暂存并通知下游。`Computed` 同时继承 `RawSignal` 与 `Owner`：它既是被下游读取的节点，也是它内部创建的 memo、effect 和 cleanup 的父级。`Link` 是依赖边，`_dep` 指向被读节点，`_sub` 指向读取者；`_deps` 和 `_subs` 两条链让写入时能顺订阅者走，重算时能顺依赖走。`Accessor`、`Setter`、`Signal` 是类型层面的契约，运行时真正保证的是 `_flags`、`_statusFlags` 和 Owner 链上的不变量。这张类图是源码类型的映射：`RawSignal` 是运行时节点接口，公开的 `Signal<T>` 是 `[get, set]` 元组，图中把元组与节点分开画；`Accessor`、`Setter` 是函数类型，`T` 表示泛型参数。

| 用法 | 触发条件 | 示例输入 | 输出或副作用 | 错误边界 |
| --- | --- | --- | --- | --- |
| 读信号 | 跟踪作用域内调用 accessor | `count()` | 建立依赖并返回当前值 | 顶层读取在开发构建中警告 |
| 写信号 | 调用 setter | `setCount(c => c + 1)` | 暂存、标脏、调度 | 开发构建在拥有作用域内写入抛错 |
| 派生 | `createMemo(fn)` | `() => count() * 2` | 缓存结果，相等值不传播 | 异常进入最近错误边界 |
| 副作用 | `createEffect(compute, apply)` | `() => id()` | apply 在提交后运行 | apply 异常进入最近错误边界 |
| 同步提交 | 调用 `flush()` | 无 | 立即排空待处理队列 | 开发构建在 action 内调用抛错 |

```ts
// packages/signals/src/core/core.ts 中的 setSignal，节选并简化
export function setSignal<T>(el: Signal<T> | Computed<T>, v: T | ((prev: T) => T)): T {
  const currentValue = el._pendingValue === NOT_PENDING ? el._value : (el._pendingValue as T);
  if (typeof v === "function") v = (v as (prev: T) => T)(currentValue);

  const valueChanged =
    !!((el as Computed<T>)._statusFlags & STATUS_UNINITIALIZED) ||
    !isSame(el, currentValue, v);
  if (!valueChanged) return v; // 相等值不进入通知路径

  const wasStaged = el._pendingValue !== NOT_PENDING;
  if (!wasStaged) queuePendingNode(el);
  el._pendingValue = v; // 先暂存；已提交的 _value 保持不变
  insertSubs(el); // 遍历订阅者并标记脏
  schedule(); // 微任务或同步 flush 统一处理
  return v;
}
```

这段实现守住两个边界：相等值不通知下游；==写入只暂存，提交由 flush 统一完成==，新值落到 `_pendingValue`，读取者在 flush 前仍看到已提交值。代价是“写入后立刻读”会读到旧值，需要 `flush()` 或放进跟踪作用域。节选省略了开发期检查、快照捕获和异步 lane 分支。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 用 `_value` 保存已提交值、`_pendingValue` 保存暂存值；写入只标脏和调度，提交由 flush 统一完成 |
| 必须保持的不变量 | 相等值不传播；一次 flush 内所有计算看到同一版暂存值；读依赖只能在跟踪作用域内建立 |
| 防止的故障 | 同一事件里多次写入触发多次渲染、旧值覆盖新值、组件函数被反复执行 |
| 可迁移实践 | 适用条件：多个状态更新需要合并成一次提交。代价：读写之间出现短暂延迟，测试和命令式代码要显式 flush。更简单的替代：每次写入同步通知。最小契约：写入暂存、读取有明确提交点、flush 可同步排空。边界测试：连续 `setCount(1)`、`setCount(2)` 后先读仍是旧值，`flush()` 后读到 2，且下游只重算一次 |
| 验证方法 | 断言 setter 返回后、微任务前的读取值；断言 flush 后派生值和 effect 都只运行一次；用抛错比较器验证错误不会被当成普通变更 |

#### 组件：Keyed 列表协调器

读图目标：看一行在更新中如何进入暂存、提交或释放。

```mermaid
stateDiagram-v2
    accTitle: 列表行在更新中的生命周期
    [*] --> 已挂载
    已挂载 --> 暂存新行: 新键出现
    已挂载 --> 待释放: 旧键消失
    暂存新行 --> 已提交: 回调成功
    暂存新行 --> 已释放: 回调抛错
    待释放 --> 已释放: 本轮提交
    待释放 --> 已挂载: 本轮回滚
    已提交 --> 已挂载: 提交完成
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已挂载 | 行存在且键命中 | DOM 与行 Owner 保留，内部状态不丢 | 读取、更新行信号 |
| 暂存新行 | 新键没有旧行 | 已创建 Owner，但还没进入正式映射 | 等待全部回调成功 |
| 待释放 | 旧键在新列表消失 | 只登记，不立即 dispose，仍可回滚 | 等待本轮提交 |
| 已提交 | 新映射落定 | 新行可见，旧行退出 | 读取新列表 |
| 已释放 | 提交完成或回调失败 | cleanup 执行，行不可复活 | 无 |

列表协调器解决的是“数组换新后，哪些 DOM 行可以保留”的问题，核心策略是**Keyed 行复用**。`<For>` 只是 `mapArray` 的薄封装；默认按引用比较，传 `keyed={t => t.id}` 时按提取的键比较。行不是普通数组元素，而是各自拥有 Owner 的子树，因此复用行等于复用它的 DOM、事件和内部状态。

这张状态图的关键是“待释放”不是终态。`mapArray` 在映射回调可能抛错时不能先销毁旧行，否则回调失败后列表会留下空洞；它把删除延迟到提交点，失败时只释放本轮新建的行。这样做的代价是峰值内存略高，但换来了失败后的可恢复性。

| 用法 | key 策略 | 回调参数 | 行为差异 | 失败边界 |
| --- | --- | --- | --- | --- |
| 默认 `For` | 元素引用 | 原始元素、索引 accessor | 新对象视为新行 | 行回调抛错回滚本轮 |
| `keyed={false}` | 位置索引 | 元素 accessor、稳定索引 | 按位置复用行 | 同上 |
| `keyed={t => t.id}` | 自定义键 | 元素 accessor、索引 accessor | 同键复用行与内部状态 | 同上 |

```ts
// packages/solid/src/client/flow.ts 中的 For，节选并简化
export function For(props) {
  const options =
    "fallback" in props
      ? { keyed: props.keyed, fallback: () => props.fallback }
      : { keyed: props.keyed };
  // 只转发 key 策略；行状态由 mapArray 内的 Owner 与信号持有
  return mapArray(() => props.each, props.children, options);
}
```

`For` 自己不做 diff，也不保存行状态；它把 `each`、`children` 和 key 策略交给 `mapArray`。真正决定“按引用还是按键”的是 `options.keyed`：默认 key 是元素本身，所以每次 `map` 返回新对象都会被视为新行；传入 `t => t.id` 后，同一个 id 的新对象会更新行信号而不是重建行。

::success[同键行复用 Owner 与 DOM]

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 行有独立 Owner；更新分“暂存”和“提交”两段，删除延迟到提交点 |
| 必须保持的不变量 | 同键行复用同一个 Owner 和 DOM；回调失败时旧映射不被破坏；释放只发生一次 |
| 防止的故障 | 更新中途抛错导致列表半提交、旧行提前销毁、复用行丢失内部状态 |
| 可迁移实践 | 适用条件：列表项有稳定身份且行内有状态。代价：需要维护键索引和暂存数组。更简单的替代：每次全量重建（数据少、无行内状态时更简单）。最小契约：键函数稳定、提交前不销毁旧行、失败只回滚本轮新建。边界测试：在 `mapArray` 回调中对第二项抛错，断言第一项旧行仍在、旧映射未变、没有残留的新 Owner |
| 验证方法 | 用同键新对象替换一项，断言行 Owner 和 DOM 节点不变；在回调抛错后重试，断言旧列表仍可读；检查删除行的 cleanup 只运行一次 |

#### 组件：Web 运行时

读图目标：看静态模板和动态插槽在运行时如何分叉。

```mermaid
flowchart TD
    accTitle: Web 运行时如何把编译产物接到 DOM
    A([编译产物]):::entry --> B[克隆静态模板]:::core
    B --> C[绑定动态槽位]:::core
    C --> D{值是函数}:::core
    D -->|否| E[直接写入 DOM]:::ok
    D -->|是| F[计算阶段]:::async
    F --> G[写入阶段]:::ok
```

Web 运行时把编译产物接到真实 DOM，核心机制是**动态插槽**。`render` 创建根 Owner，克隆模板并挂载；`hydrate` 复用服务端节点；`insert` 负责把动态值写进一个槽位；`delegateEvents` 把事件监听挂到根容器而不是每个节点。它不决定何时重算，只负责把计算结果落到 DOM。`template` 只克隆一次模板；`insert` 遇到非函数值直接写入，遇到 accessor 则建立 effect，把“读取依赖”和“写 DOM”拆成 compute/apply 两段。`render` 和 `hydrate` 都走这套原语，区别只在初始 DOM 是新建还是认领。编译器通常对组件调用生成 `createComponent(Comp, props)`，常规路径在 `untrack` 内执行组件函数，组件体读取不会让父计算订阅；订阅只发生在 JSX 动态槽位。

| 用法 | 入口 | 输入 | 输出或副作用 | 失败表现 |
| --- | --- | --- | --- | --- |
| 新建挂载 | `render` | 组件函数、容器 | 创建根 Owner，返回 disposer | 开发构建中容器不存在时抛错 |
| 接管 HTML | `hydrate` | 组件函数、已有 DOM | 认领节点并绑定事件 | 结构不匹配或键未命中 |
| 动态槽位 | `insert` | 父节点、accessor | 只更新对应 DOM 范围 | effect 异常进入错误边界 |
| 事件委托 | `delegateEvents` | 事件名列表 | 在根容器挂监听 | 根销毁时移除监听 |

```ts
// packages/web/src/client.ts 中的 insert，节选并简化
export function insert(parent, accessor, marker, current, options) {
  const multi = marker !== undefined;
  if (hydrationRt !== null) current = hydrationRt.claimInitial(parent, multi, current);
  if (typeof accessor !== "function") {
    accessor = normalize(accessor, current, multi, true);
    if (typeof accessor !== "function") {
      insertExpression(parent, accessor, current, marker); // 静态值直接落盘
      return;
    }
  }
  effect(
    () => {
      if (hydrationRt !== null) current = hydrationRt.reclaimRegion(current, parent, marker);
      return normalize(accessor(), current, multi, true); // compute：读取依赖并归一化
    },
    value => {
      current = insertExpression(parent, value, current, marker); // apply：只改这个插槽
    },
    options
  );
}
```

这里的 `effect` 来自 `packages/web/src/render.ts`，内部调用 `createRenderEffect`；渲染副作用使用 `sync: true`，所以它在 `flush` 的渲染阶段同步写入，而用户 `createEffect` 排在后面的用户阶段。

```mermaid
flowchart TD
  accTitle: DOM 写入流程与异常去向
  N0["normalize"]
  N1["insertExpression"]
  N2["compute"]
  N3["apply"]
  N4["DOM 槽位"]
  N5["Errored 边界"]
  N0 -->|"处理数组函数空值"| N1
  N1 -->|"替换节点"| N3
  N2 -->|"只读依赖"| N3
  N3 -->|"写入槽位"| N4
  N3 -->|"effect 异常进入"| N5
```

这段代码把 DOM 写入限制在一个槽位内：`normalize` 处理数组、函数和空值，`insertExpression` 负责替换节点；compute 阶段只读依赖，apply 阶段才写 DOM。这样，一个列表行里的文本变化不会触发整行模板重绘，也解释了为什么组件函数不需要重跑。失败时，effect 的异常会进入最近的 `Errored` 边界，而不是留在 DOM 写入函数里。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 模板克隆与动态绑定分离；动态槽位用 compute/apply 两段 effect；事件委托归属根容器 |
| 必须保持的不变量 | 一个动态槽位只改自己对应的 DOM 范围；compute 阶段不写 DOM；apply 阶段不建立新依赖 |
| 防止的故障 | 更新整棵模板、effect 内写状态造成反馈循环、事件监听在根销毁后泄漏 |
| 可迁移实践 | 适用条件：模板结构稳定、更新点可枚举。代价：每个动态槽位有计算节点开销。更简单的替代：直接 `textContent` 赋值或整块重绘。最小契约：读依赖与写副作用分开、槽位有稳定边界、根销毁时释放监听。边界测试：在 effect 的 compute 中读取信号、在 apply 中写 `textContent`，改变信号后只触发一次 apply；在 apply 中抛错，断言最近的错误边界收到错误 |
| 验证方法 | 用两个相邻动态文本验证只更新对应节点；在 `render` 返回的 dispose 后触发事件，断言监听已移除；hydration 后检查节点身份未变 |

**设计与实践：浏览器运行时子系统**

| 项目 | 内容 |
| --- | --- |
| 分工与共同保证 | 信号图负责“哪些计算重跑”，列表协调器负责“哪些行复用”，Web 运行时负责“DOM 哪个位置改”；三者共享 Owner 树，共同保证更新局部、释放可追踪 |
| 设计理念 | 把“值的变化”“行的身份”“DOM 的写入”分开建模；每一层只做自己可控的提交，不把整棵树交给一个 diff 器 |
| 可迁移实践 | 适用条件：高频局部更新、列表项有状态、需要可预测的释放。代价：需要维护依赖图、行 Owner 和暂存区。更简单的替代：小页面直接全量重绘。最小契约：依赖边可追踪、行有稳定键、提交点明确。边界测试：一次点击同时改两个信号，断言只触发相关槽位；删除一行后断言其 Owner cleanup 已执行，其他行仍可交互 |
| 验证方法 | 在列表行内放一个计时器，删除行后断言计时器停止；替换同键对象后断言行内输入框未被重建；批量写入后断言 effect 只运行一次 |

### 子系统 C：服务端渲染与 hydration

```mermaid
sequenceDiagram
  accTitle: 服务端输出如何被客户端接管
  participant N0 as "组件树"
  participant N1 as "renderToString"
  participant N2 as "renderToStream"
  participant N3 as "客户端 hydrate"
  participant N4 as "DOM 节点"
  participant N5 as "节点绑定"
  N0 ->> N1 : 同步渲染
  N0 ->> N2 : 流式渲染
  N1 ->> N3 : 返回 HTML 或 fallback
  N2 ->> N3 : 先发壳再追加片段
  N3 ->> N4 : 按键认领节点
  N4 ->> N5 : 恢复绑定
```

服务端渲染把同一棵组件树输出成 HTML。`renderToString` 同步返回字符串，遇到未就绪的异步边界就输出 fallback；`renderToStream` 先发壳，再在边界就绪时追加片段和替换脚本。客户端 `hydrate` 不重建 DOM，而是按服务端分配的键认领节点并恢复绑定。

#### 组件：SSR 流式渲染器

读图目标：看壳和片段的分界如何由 `<Loading>` 边界决定。

```mermaid
flowchart TD
    accTitle: 流式 SSR 如何输出壳与边界片段
    A([流式入口]):::entry --> B[同步渲染壳]:::core
    B --> C{边界是否就绪}:::core
    C -->|是| D[写入完整片段]:::ok
    C -->|否| E[写入占位内容]:::warn
    E --> F[等待异步源]:::async
    F --> G[写入替换脚本]:::ok
    G --> H([浏览器接管]):::external
    D --> H
```

SSR 渲染器解决的问题是：首屏不必等所有异步数据就绪，核心手段是**流式边界**。它把组件树分成“壳”和“边界片段”：壳包含同步内容和 fallback，边界片段在 Promise 完成后追加；每个片段携带自己的替换脚本，浏览器收到后替换占位内容。`renderToStream` 同时提供 `pipe`、`pipeTo`、`readable` 和可等待对象，调用方只能选一种消费方式。同步内容在壳里一次发出；未就绪的边界先输出 fallback 和占位标记，等 Promise 完成后追加“片段 + 替换脚本”。`deferStream: true` 可以反过来让壳等待某个源，适合决定状态码或响应头的场景；它牺牲首字节时间，换取响应头可以晚定。

| 用法 | 入口 | 输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 同步字符串 | `renderToString` | 组件树 | 返回 HTML，异步边界输出 fallback | 异步值无法序列化时抛错 |
| 流式响应 | `renderToStream` | 组件树、选项 | 可等待对象、管道或可读流 | 中止时关闭流，错误走 `onError` |
| 响应头 | `httpStatus`、`httpHeader` | 状态或头字段 | 在壳阶段写入响应 | 流式消费下壳后冻结，冻结后变成 no-op |

```ts
// packages/web/src/server.ts 中 renderToStream 的返回契约，节选
export function renderToStream<T>(fn: () => T, options?: {
  renderId?: string;
  signal?: AbortSignal;
  onError?: ServerErrorHook;
}): {
  then(onfulfilled?: (html: string) => unknown): Promise<string>;
  pipe(writable: { write: (v: string) => void; end: () => void }): void;
  pipeTo(writable: WritableStream): Promise<void>;
  readonly readable: ReadableStream<Uint8Array>;
}
```

```mermaid
flowchart TD
  accTitle: 同一渲染如何选择消费与中止
  N0["调用方"]
  N1["渲染流"]
  N2["pipe"]
  N3["readable 或 pipeTo"]
  N4["await"]
  N5["混用抛错"]
  N6["signal 中止"]
  N7["onCompleteAll"]
  N0 -->|"选择一种消费方式"| N1
  N1 -->|"Node 响应"| N2
  N1 -->|"Web 响应"| N3
  N1 -->|"等待完整字符串"| N4
  N2 -->|"与其他方式混用"| N5
  N3 -->|"与其他方式混用"| N5
  N4 -->|"与其他方式混用"| N5
  N1 -->|"signal 触发中止"| N6
  N6 -->|"以 reason 拒绝"| N4
  N6 -->|"停止写入并关闭"| N1
  N6 -->|"不再调用"| N7
```

这个契约把“怎么消费流”交给调用方：Node 响应可以用 `pipe`，Web 标准响应可以用 `readable` 或 `pipeTo`，需要完整字符串时可以 `await`。同一渲染只能选一种消费方式，混用会抛错；这个限制避免两个消费者同时争夺同一个写入序列。`signal` 中止时，`await` 以 `signal.reason` 拒绝，流式形式则停止写入并正常关闭，不再调用 `onCompleteAll`。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 以 `<Loading>` 为边界切分壳与片段；片段完成后用脚本替换占位；流式消费时响应头在壳发送时冻结，await 形式在完成时冻结 |
| 必须保持的不变量 | 壳中的结构必须与客户端 hydration 的初始结构一致；一个渲染只有一个消费者；流式消费下壳发出后不再改状态码 |
| 防止的故障 | 首屏被慢数据阻塞、片段与壳结构错位、多个消费者写乱响应 |
| 可迁移实践 | 适用条件：首屏可拆成同步壳和可延迟区域。代价：流式脚本、边界占位和错误处理更复杂。更简单的替代：`renderToString` 输出完整字符串。最小契约：边界有稳定 id、片段可独立替换；流式消费时响应头在壳阶段冻结，await 形式在完成时冻结。边界测试：壳先发出并含 fallback，Promise 完成后流中出现片段和替换脚本；在壳后 abort，流关闭且不再写入 |
| 验证方法 | 用慢 Promise 验证首字节早于数据完成；断言 `await renderToStream` 返回完整 HTML；abort 后断言所有消费者都结束，且 `onCompleteAll` 不被调用 |

#### 组件：Hydration 接管层

读图目标：看 hydration 如何带着现有节点进入渲染流程。

```mermaid
flowchart TD
    accTitle: hydrate 如何接管服务端节点
    A([hydrate 入口]):::entry --> B[开启水合模式]:::core
    B --> C[安装水合运行时]:::core
    C --> D{解析器仍在壳中}:::core
    D -->|是| E[等待壳结束标记]:::warn
    D -->|否| F[用现有节点挂载]:::core
    E --> F
    F --> G[按 id 认领节点]:::ok
    G --> H([事件与信号恢复]):::ok
```

hydration 解决的问题是：浏览器拿到服务端 HTML 后，如何把事件和信号绑定接回去，而不是重新创建节点，核心动作是**节点认领**。`hydrate` 先打开 hydration 模式、安装运行时钩子，再调用 `render`，但把现有 `childNodes` 作为初始节点传入；组件和动态槽位通过服务端分配的 id 认领节点。如果入口脚本是 `async`，可能在解析器还没走完服务端壳时执行；此时 `hydrate` 会先挂起，等壳结束标记或 `DOMContentLoaded`，避免只认领到部分节点。随后 `sharedConfig` 提供节点查找、资源加载和序列化值读取钩子，组件按 id 认领。

| 用法 | 入口 | 输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 根接管 | `hydrate` | 组件函数、容器 | 认领节点、绑定事件、返回 disposer | 结构不匹配或键未命中 |
| 采用异步值 | 内部钩子 `sharedConfig.load` | 服务端键 | 读取序列化值，不重新请求 | 键缺失或序列化失败 |
| 多根隔离 | `renderId` | 不同根标识 | 隔离 hydration 键空间 | 标识不一致导致键未命中 |

```ts
// packages/web/src/client.ts 中的 hydrate，节选并简化
export function hydrate(code, element, options = {}) {
  enableHydration();
  installHydrationRuntime();
  const hy = globalThis._$HY;
  const id = options.renderId || "";
  // 解析器仍在服务端壳中时，先挂起，等壳结束标记或 DOMContentLoaded
  if (hy.s && !hy.s[id] && !hy.s[""] && !hy.done && document.readyState === "loading") {
    // ...注册 start 回调并返回 disposer
  }
  const mount = () => render(code, element, [...element.childNodes], options);
  if (hy.done) return mount();
  options.renderId ||= "";
  sharedConfig.completed = hy.completed;
  sharedConfig.gather = root => gatherHydratable(element, root);
  sharedConfig.load = id => globalThis._$HY.r[id];
  return mount();
}
```

```mermaid
flowchart TD
  accTitle: Hydration 接管节点与异步值
  N0["element.childNodes"]
  N1["render"]
  N2["根 Owner"]
  N3["insert 与模板克隆"]
  N4["HY.r"]
  N5["客户端依赖跟踪"]
  N6["服务端异步值"]
  N7["输入变化或 refresh()"]
  N0 -->|"传入现有节点"| N1
  N1 -->|"新建并挂载"| N2
  N1 -->|"hydration 模式"| N3
  N3 -->|"认领现有节点"| N0
  N6 -->|"服务端写入"| N4
  N4 -->|"读取并采用"| N5
  N7 -->|"触发重新计算"| N5
```

关键动作是把 `element.childNodes` 传给 `render`。`render` 本来负责新建根 Owner 和挂载树；在 hydration 模式下，`insert` 和模板克隆会改为认领现有节点。服务端已经解析的异步值通过 `_$HY.r` 读取，客户端采用该值并只做依赖跟踪；只有输入变化或显式 `refresh()` 才会重新计算。

::warning[跟踪窗口内创建的 Promise 与 fetch 是永不 settle 的替身，缓存它会让后续读取一直等待]

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 复用 `render` 主流程，通过 hydration 模式和 `sharedConfig` 注入节点认领与序列化值读取 |
| 必须保持的不变量 | 服务端与客户端初始结构一致；一个根使用稳定的 `renderId`；解析未完成时不能开始认领 |
| 防止的故障 | 客户端重建 DOM 导致事件丢失、异步数据重复请求、多根 hydration 键冲突 |
| 可迁移实践 | 适用条件：服务端已输出可复用 HTML。代价：结构不一致会产生键未命中，调试成本高于纯客户端渲染。更简单的替代：客户端 `render` 全量挂载。最小契约：节点有稳定键、入口在壳解析后启动、序列化值可按 key 读取。边界测试：服务端输出后立即 `hydrate`，断言节点身份不变；把入口改为 `async` 并提前执行，断言会等待壳结束标记；改动结构后断言开发构建报告键未命中 |
| 验证方法 | 比较 hydration 前后的 DOM 节点引用；点击服务端渲染的按钮验证事件已绑定；在 `onHydrationEnd` 后检查客户端状态 |

**设计与实践：服务端渲染与 hydration 子系统**

| 项目 | 内容 |
| --- | --- |
| 分工与共同保证 | SSR 渲染器负责壳、片段和响应头，hydration 层负责认领节点和恢复绑定；两者共享信号 API 与序列化协议，共同保证首屏可读且接管后不重建 |
| 设计理念 | 把“生成 HTML”和“恢复交互”分开，但让它们使用同一套组件结构和信号语义；异步值随 HTML 传递，而不是让客户端重新请求 |
| 可迁移实践 | 适用条件：需要首屏速度与交互接管。代价：服务端/客户端结构必须同步，流式错误和取消路径复杂。更简单的替代：纯客户端渲染或 `renderToString`。最小契约：边界有稳定 id、壳与片段可拼接、hydration 能按 id 找到节点。边界测试：慢数据下壳先到、片段后到，最终 DOM 与纯客户端渲染一致；abort 后不残留写入 |
| 验证方法 | 对同一组件分别跑 `renderToString` 与 `renderToStream`，比较最终 HTML 结构；hydration 后点击事件验证绑定；abort 测试断言流关闭且资源释放 |

## 核心运行链路

### 链路一：点击复选框，只有一行更新

读图目标：看 setter 的同步返回与微任务提交之间的分界。

```mermaid
sequenceDiagram
    accTitle: 点击复选框后的成功更新路径
    participant U as 用户
    participant D as 页面
    participant S as 信号
    participant Q as 调度器
    participant M as 列表
    participant R as 行绑定
    U->>D: 点击复选框
    D->>S: setTodos 新数组
    S->>Q: 暂存写入并调度
    Q->>Q: 微任务 flush
    Q->>M: 重算派生
    M->>R: 同键复用行
    R->>D: 写入 checked
    Note over S,Q: 同步 flush 可立即提交
```

失败路径单独看：

```mermaid
sequenceDiagram
    accTitle: 行回调抛错时的回滚路径
    participant M as 列表
    participant E as 错误边界
    participant D as 页面
    M->>M: 回调抛错
    M->>M: 释放本轮新建行
    M-->>E: 抛出错误
    E->>D: 渲染 fallback
```

这组链路使用 `keyed={t => t.id}`，所以替换数组中的一项时，行 Owner 和 DOM 被复用。点击发生后，`setTodos` 只做暂存、标脏和调度，事件处理函数随即返回；浏览器继续处理其他任务。微任务到达后，调度器先重算派生值，再让 `mapArray` 比较新旧列表。由于 key 是 `todo.id`，`mapArray` 把旧行映射搬到新位置，只更新该行的 `checked` 绑定；列表结构没有变化，因此不会重建其他行。若行回调抛错，`mapArray` 释放本轮新建的行并保留旧映射，错误交给最近的 `Errored` 边界。

```tsx
// 应用示例：同键替换一项，行内状态不丢
import { createSignal, For } from "solid-js";

type Todo = { id: string; text: string; done: boolean };

export function TodoList() {
  const [todos, setTodos] = createSignal<Todo[]>([
    { id: "a", text: "读源码", done: false }
  ]);
  const toggle = (id: string) => {
    // 返回新数组，但 key 仍是 id；行 Owner 与 DOM 会被复用
    setTodos(list => list.map(t => t.id === id ? { ...t, done: !t.done } : t));
  };
  return (
    <For each={todos()} keyed={t => t.id}>
      {(todo) => (
        <label>
          <input
            type="checkbox"
            checked={todo().done}
            onChange={() => toggle(todo().id)}
          />
          {todo().text}
        </label>
      )}
    </For>
  );
}
```

### 链路二：流式 SSR 到 hydration

读图目标：看服务端壳、异步片段和客户端接管如何按时间顺序衔接。

```mermaid
sequenceDiagram
    accTitle: 流式 SSR 到 hydration 的时序
    participant B as 浏览器
    participant S as 服务端
    participant A as 数据源
    participant C as 客户端
    participant D as 页面
    B->>S: 请求页面
    S->>A: 读取列表
    A-->>S: 尚未就绪
    S-->>B: 壳与 fallback
    A-->>S: 列表就绪
    S-->>B: 片段与替换脚本
    B->>C: hydrate 启动
    C->>D: 认领既有节点
    alt 片段失败
        C->>D: 渲染 fallback
    else 成功
        C->>D: 绑定事件与信号
    end
```

服务端渲染时，`<Loading>` 把待办区切成一个边界：壳里先放 fallback 和占位标记，待办数据完成后追加片段与替换脚本。浏览器收到壳就能先显示页面，脚本加载后 `hydrate` 带着现有 `childNodes` 进入渲染流程，按服务端 id 认领节点并绑定事件。服务端已解析的列表值随 HTML 传到客户端；默认 `ssrSource: "server"` 下客户端采用序列化值、不重新发请求，并在 hydration 期间同步执行一次 compute 以记录依赖，结果被丢弃。若渲染在错误边界内失败，由该边界渲染 fallback。

```tsx
// 服务端入口：壳先写出，片段随后追加
import { renderToStream } from "@solidjs/web";
import { App } from "./App";

export function handleRequest(request: Request) {
  const stream = renderToStream(() => <App />, {
    onCompleteShell: () => {
      // 流式消费下壳已写出：状态码和响应头冻结，后续只追加片段
    }
  });
  return new Response(stream.readable, {
    headers: { "content-type": "text/html; charset=utf-8" }
  });
}
```

### 生命周期：中止与释放

读图目标：看流式渲染在断开或中止时如何结束。

```mermaid
stateDiagram-v2
    accTitle: 流式渲染的生命周期
    [*] --> 渲染中
    渲染中 --> 已发壳: 壳完成
    渲染中 --> 已失败: 渲染失败
    渲染中 --> 已中止: 提前中止
    已发壳 --> 已完成: 全部完成
    已发壳 --> 已中止: 客户端断开
    已发壳 --> 已失败: 写入失败
    已失败 --> [*]
    已完成 --> [*]
    已中止 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 渲染中 | 开始渲染，壳尚未发出 | 可继续等待；响应头尚未冻结 | 继续渲染或中止 |
| 已发壳 | 壳已写出 | 流式消费时状态码和响应头已冻结；await 形式在完成时冻结，片段可继续追加 | 只能继续写片段或关闭 |
| 已完成 | 所有边界完成 | 正常结束，不再写入 | 关闭流 |
| 已中止 | 客户端断开或 `signal` 中止 | 停止写入，释放进行中的工作 | 关闭流，不再改响应头 |
| 已失败 | 渲染或写入失败 | 交给错误钩子或调用方处理；同一流对象没有内置重试 | 按集成约定结束响应；重试需重新发起渲染 |

这些状态是按公开契约归纳的行为状态，不是源码枚举。测试 `packages/web/test/server/stream-signal-abort-settles-4646.spec.tsx` 验证了取消路径：壳前中止返回无响应体的 500；壳后中止返回 200 并结束响应体；`pipeTo` 正常关闭；`await renderToStream` 以 `signal.reason` 拒绝。==流式消费在壳发出后冻结响应头==，所以 `httpStatus`、`httpHeader` 在冻结后变成 no-op；await 形式在完成时冻结。

::warning[流式消费在壳发出后冻结响应头，状态码和响应头写入变成 no-op]

```mermaid
sequenceDiagram
  accTitle: 流提前结束时如何恢复
  participant N0 as "客户端流"
  participant N1 as "DOMContentLoaded"
  participant N2 as "片段账本"
  participant N3 as "hydration 边界"
  participant N4 as "hydration"
  N0 ->> N1 : 流提前结束
  N1 ->> N2 : 触发片段账本
  N2 ->> N3 : 按错误类写入拒绝
  N3 ->> N4 : 正常拒绝并结束等待
```

客户端还有一条对应的截断恢复：启用服务端组件 hydration 集成时，如果流在已声明的片段结算前结束，`DOMContentLoaded` 会触发片段账本把这些未结算片段按错误类写入拒绝，边界走正常拒绝路径，hydration 不会永久等待。测试 `packages/web/test/hydration/truncated-stream.spec.tsx` 覆盖了这条路径；它属于客户端流式 hydration 的恢复契约，不依赖服务端再次发送数据。

```tsx
// 中止路径：把请求信号接到渲染信号
import { renderToStream } from "@solidjs/web";
import { App } from "./App";

export function handleRequest(request: Request) {
  const controller = new AbortController();
  const stream = renderToStream(() => <App />, {
    signal: controller.signal,
    onError: err => console.error("SSR failed", err)
  });
  // 客户端断开或上游超时：停止写入并释放进行中的工作
  request.signal.addEventListener("abort", () => controller.abort(request.signal.reason));
  return new Response(stream.readable, {
    headers: { "content-type": "text/html; charset=utf-8" }
  });
}
```

## 关键机制与设计取舍

### 机制：编译期静态模板与动态插槽

读图目标：看编译器如何在静态骨架和动态位置之间划线。

```mermaid
flowchart TD
    accTitle: 编译器如何区分静态模板与动态插槽
    A([JSX 源码]):::entry --> B[Oxc 解析]:::core
    B --> C{节点是否静态}:::core
    C -->|静态| D[并入模板字符串]:::ok
    C -->|动态| E[生成 insert 调用]:::core
    D --> F[template 克隆]:::store
    E --> F
    F --> G([运行时真实 DOM]):::external
```

静态节点可以变成一段 HTML 字符串；一旦出现组件调用、动态属性或需要节点引用的目标，整棵子树就退回动态路径。静态模板的收益是创建快：浏览器只需解析一次 HTML，之后每次挂载克隆节点；动态插槽的收益是更新窄：每个 `insert` 只关心自己的值。代价是编译器必须知道哪些节点能安全内联。组件调用不能内联，因为它要执行用户函数并创建自己的 Owner；自定义元素也不能内联，因为它需要保留 owner 上下文；带动态属性的子树同样会退回动态路径。

```rust
// packages/compiler/src/dom/static_template.rs 中的 lower_static_native_template，节选
pub(crate) fn lower_static_native_template<'a>(
    ctx: &AstDomTransform<'a, '_>,
    element: &JSXElement<'a>,
    close_context: CloseTagContext,
) -> Result<Option<TemplateHtml>> {
    if is_component_name(&element.opening_element.name) {
        return Ok(None); // 组件调用不能内联成静态模板
    }
    let tag_name = element_name(&element.opening_element.name)?;
    if crate::dom::element::is_claim_target(&tag_name, &element.opening_element.attributes) {
        return Ok(None); // 需要节点引用的目标走动态路径
    }
    if ctx.should_capture_custom_element_context(element, &tag_name) {
        return Ok(None); // 自定义元素保留 owner 上下文
    }
    let mut template = TemplateHtml::open_tag(&tag_name);
    let Some(children_replacement) = ctx.try_append_planned_static_attributes(
        &element.opening_element.attributes,
        &tag_name,
        &mut template.html,
    )? else {
        return Ok(None); // 有动态属性时整棵子树退回动态路径
    };
    template.push_both(">");
    Ok(Some(template))
}
```

```mermaid
flowchart TD
  accTitle: 静态化判定如何分支
  N0["静态化判定"]
  N1["调用方"]
  N2["动态子节点路径"]
  N3["静态模板"]
  N0 -->|"返回 None 或 Some"| N1
  N1 -->|"None 走动态路径"| N2
  N1 -->|"Some 拼进模板"| N3
```

这段函数只做“能不能静态化”的判定，不负责生成完整 JSX。它返回 `None` 时，调用方会走动态子节点路径；返回 `Some` 时，静态部分继续拼进模板。这里的取舍是明确的：编译器宁愿放弃内联，也不把需要运行时上下文的节点塞进模板，否则 Owner 关系和 hydration 键都会错位。

### 机制：依赖图推拉与微任务批处理

读图目标：看一次写入如何从 setter 走到 effect。

```mermaid
flowchart TD
    accTitle: 信号写入到 effect 提交的路径
    A([setSignal]):::entry --> B{值相等}:::core
    B -->|是| Z([不通知]):::warn
    B -->|否| C[暂存待提交值]:::core
    C --> D[标记订阅者]:::core
    D --> E[调度微任务]:::async
    E --> F[重算派生值]:::core
    F --> G[提交并运行效果]:::ok
```

写入只更新暂存值并标记订阅者；真正的重算发生在 flush 的纯计算阶段，副作用排在后面。`schedule()` 在普通情况下把 `flush` 排到微任务；显式调用 `flush()` 可以同步排空。`GlobalQueue.flush` 的顺序是：先回收无人观察的惰性节点，再用堆重算脏的派生值，然后 `settle()` 提交暂存值，最后依次运行渲染 effect 和用户 effect。这个顺序保证了 effect 看到的是同一版已提交状态，而不是计算到一半的中间值。

```ts
// packages/signals/src/core/scheduler.ts 中的 GlobalQueue.flush，节选
flush() {
  if (this._running) return;
  this._running = true;
  try {
    sweepDormant(); // 先回收无人观察的惰性节点
    runHeap(dirtyQueue, GlobalQueue._update); // 1. 重算派生值
    this.settle(); // 2. 提交暂存并处理挂起
    this.run(EFFECT_RENDER); // 3. 渲染副作用
    this.run(EFFECT_USER); // 4. 用户副作用
  } finally {
    this._running = false;
  }
}
```

这个设计把“计算”和“副作用”分开：计算可以安全地重跑，副作用只在提交后执行一次。代价是写入后不能立即读到新值，测试和命令式代码需要 `flush()`；收益是同一事件里的多次写入可以合并，effect 不会看到撕裂状态。

::principle[计算阶段只读依赖，副作用阶段才写外部世界]

### 机制：Keyed 列表的暂存提交

读图目标：看 `mapArray` 如何同时处理复用、创建和释放。

```mermaid
flowchart TD
    accTitle: Keyed 列表如何暂存并提交变化
    A([新旧列表]):::entry --> B{裁剪公共前后缀}:::core
    B --> C{旧键命中}:::core
    C -->|是| D[暂存旧行映射]:::ok
    C -->|否| E[登记待释放]:::warn
    D --> F{全部回调成功}:::core
    E --> F
    F -->|是| G([提交映射并释放]):::ok
    F -->|否| H([释放新行并回滚]):::danger
```

它先裁掉公共前后缀，再只为变化的窗口建键索引。窗口内的旧行如果命中新键，就把 `_mappings[i]` 和对应 Owner 搬到新位置；没命中的旧行只放进 `removed` 列表，不立即 dispose。新键则创建新的 Owner 并运行映射回调。只有所有回调都成功，才提交 `_mappings`、`_items`、`_len`，然后释放 `removed`；任一回调抛错，只释放本轮 `created` 的行，旧数组和旧映射保持不变。

```ts
// packages/signals/src/map.ts 中的 updateKeyedRows，节选
newIndices = new Map<Item, number>();
for (j = newEnd; j >= start; j--) {
  item = newItems[j];
  key = this._key ? this._key(item) : item;
  i = newIndices.get(key)!;
  newIndicesNext[j - start] = i === undefined ? -1 : i;
  newIndices.set(key, j);
}

for (i = start; i <= end; i++) {
  item = this._items[i];
  key = this._key ? this._key(item) : item;
  j = newIndices.get(key)!;
  if (j !== undefined && j !== -1) {
    temp[j] = this._mappings[i]; // 同键旧行直接搬到新位置
  } else {
    (removed ??= []).push(this._nodes[i]); // 只登记，不在这里销毁
  }
}

try {
  for (j = start; j <= newEnd; j++) {
    if (tempNodes[j - start] !== undefined) continue;
    (created ??= []).push((tempNodes[j - start] = createOwner()));
    temp[j] = runWithOwner(tempNodes[j - start], mapper)!;
  }
} catch (err) {
  if (created) for (i = 0; i < created.length; i++) disposeChildren(created[i], true);
  throw err; // 只释放本轮新建行，旧列表仍可回滚
}
```

这段实现的核心不变量是“提交前不破坏旧映射”。它让列表更新具备事务性：回调成功才切换可见结果，失败时旧列表仍然完整。代价是每个变化窗口要额外保存 `temp`、`tempNodes` 和键索引；对于没有稳定 key 的列表，复用率会下降，但正确性不依赖 key 的稳定性。

::principle[提交前不破坏旧映射：失败只回滚本轮新建行]

### 机制：Owner 树与作用域释放

读图目标：看一次组件卸载如何沿 Owner 树释放计算和副作用。

```mermaid
flowchart TD
    accTitle: Owner 树如何释放计算与副作用
    A([createRoot]):::entry --> B[创建 Owner]:::core
    B --> C[挂到父 Owner]:::core
    C --> D[创建计算与副作用]:::core
    D --> E{父级销毁}:::core
    E -->|是| F[先销毁子 Owner]:::warn
    F --> G[再执行自身清理]:::warn
    G --> H([节点失效]):::ok
```

Owner 是生命周期边界：memo、effect 和 cleanup 都在创建时挂到当前 Owner 下；父级销毁时先清理子级，再执行自己的 cleanup。`createRoot` 创建一个 Owner 并立即运行初始化函数；如果它在另一个 Owner 内创建，默认仍归父级所有，脱离父级要用 `runWithOwner(null, ...)`。`cleanup` 把回调挂到当前 Owner 的 `_disposal` 上；`disposeChildren` 先递归处理子节点，再执行当前节点的清理。这个顺序保证了子计算不会在父级资源已经释放后继续运行。

```ts
// packages/signals/src/core/owner.ts 中的 cleanup 与 createRoot，节选
export function cleanup(fn: Disposable, owner: Owner | null = context): Disposable {
  if (!owner) return fn; // 没有 owner，cleanup 不会被自动调用
  if (!owner._disposal) owner._disposal = fn;
  else if (Array.isArray(owner._disposal)) owner._disposal.push(fn);
  else owner._disposal = [owner._disposal, fn];
  return fn;
}

export function createRoot<T>(init, options?): T {
  const owner = createOwner(options);
  return (runWithOwner as any)(owner, init, disposeRootSelf.bind(owner, true));
}
```

```mermaid
flowchart TD
  accTitle: Owner 如何保证自动释放
  N0["组件"]
  N1["Owner"]
  N2["Owner 销毁"]
  N3["自动清理"]
  N4["事件回调/定时器/异步续体"]
  N5["捕获 Owner"]
  N6["runWithOwner"]
  N7["无人释放的节点"]
  N0 -->|"在 Owner 内创建"| N1
  N1 -->|"Owner 销毁"| N2
  N2 -->|"自动清理"| N3
  N4 -->|"先捕获 Owner"| N5
  N5 -->|"用 runWithOwner 进入"| N6
  N6 -->|"进入当前 Owner"| N1
  N4 -->|"否则创建无人释放的节点"| N7
```

这套机制把“释放”从组件 API 下沉到运行时：组件不需要显式取消订阅，只要在创建它的 Owner 内创建，销毁时会自动清理。代价是事件回调、定时器和异步续体不在当前 Owner 内执行，需要先捕获 Owner 再用 `runWithOwner` 进入；否则会创建无人释放的节点。

::success[子级先释放，同级 cleanup 逆序]

## 实践建议与设计启示

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 组件函数只执行一次，状态变化由细粒度计算驱动 | 把“装配”和“更新”分开，更新点只绑定到具体表达式 | 若目标不是 DOM，需要把 `insert` 替换成目标渲染器的写入原语 | 在组件体里放计数器，改变信号后断言组件函数不重跑 |
| 写入先暂存，flush 时统一提交 | 读写分离，提供显式提交点 | 交互延迟敏感的场景要缩短批处理窗口，或提供同步 flush | 连续写入两次后断言只触发一次下游计算 |
| 行有稳定 key，删除延迟到提交 | 先暂存再提交，失败只回滚本轮新建 | 数据量很小或没有行内状态时，可以简化为全量重建 | 在行回调中抛错，断言旧列表仍完整 |
| Owner 树管理生命周期 | 计算和副作用都挂到明确的父级 | 事件回调和异步续体需要显式重新进入 Owner | 删除行后断言计时器和订阅已释放 |
| 流式 SSR 先壳后片段 | 用边界切分可延迟内容；流式消费时响应头在壳阶段冻结 | 若首屏必须等所有数据，直接用 `renderToString` 更简单 | 慢数据下断言壳先到，最终 DOM 与客户端渲染一致 |

### 接入与运行边界

读图目标：看一个最小应用在构建机、浏览器进程和服务端进程之间如何分工。

```mermaid
flowchart TD
    accTitle: Solid 2.0 最小应用的部署与运行边界
    subgraph Build[构建机]
        V[Vite 插件]:::core
        C[Oxc 编译器]:::core
    end
    subgraph Browser[浏览器进程]
        R[客户端入口]:::entry
        W[Web 运行时]:::core
    end
    subgraph Server[服务端进程]
        S[服务端入口]:::core
        A[数据源]:::external
    end
    V --> C
    C -->|客户端产物| R
    C -->|服务端产物| S
    S -->|读取| A
    S -->|响应| R
    R --> W
```

Vite 插件调用编译器，编译产物分别进入浏览器 bundle 和服务端 bundle；服务端读取数据源并把 HTML 与流发给浏览器，浏览器用 `render` 或 `hydrate` 接管。最小接入需要两个运行时包和一个构建插件。官方 README 给出的安装命令是 `npm i solid-js @solidjs/web` 与 `npm i -D vite @solidjs/vite-plugin`；Vite 配置启用插件，TypeScript 把 `jsxImportSource` 指向 `@solidjs/web`。服务端入口调用 `renderToStream`，浏览器入口在服务端 HTML 上调用 `hydrate`；纯客户端页面则用 `render`。打包器通过 `package.json` 的 `browser`、`node`、`worker`、`deno` 条件分别解析到客户端或服务端入口，因此同一份 `@solidjs/web` 导入在两端会得到不同实现；`@solidjs/web` 的 `exports` 把 `browser` 映射到 `dist/web.js`，把 `node`、`worker`、`deno` 映射到 `dist/server.js`。

```ts
// vite.config.ts
import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";

export default defineConfig({
  plugins: [solid()]
});
```

```json
{
  "compilerOptions": {
    "jsx": "preserve",
    "jsxImportSource": "@solidjs/web"
  }
}
```

```tsx
// 最小示例：客户端挂载
import { createSignal } from "solid-js";
import { render } from "@solidjs/web";

function Counter() {
  const [count, setCount] = createSignal(0);
  return <button onClick={() => setCount(c => c + 1)}>{count()}</button>;
}

render(() => <Counter />, document.getElementById("app")!);
```

```tsx
// server-entry.tsx：服务端流式入口
import { renderToStream } from "@solidjs/web";
import { App } from "./App";

export function handleRequest() {
  const stream = renderToStream(() => <App />);
  return new Response(stream.readable, {
    headers: { "content-type": "text/html; charset=utf-8" }
  });
}
```

```tsx
// client-entry.tsx：接管服务端 HTML
import { hydrate } from "@solidjs/web";
import { App } from "./App";

hydrate(() => <App />, document.getElementById("app")!);
```

完整文档还需要在应用标记之前放 `<HydrationScript />`（通常在 `<head>`），并让客户端入口在 hydration 记录脚本之后执行；这里只展示流式响应与接管入口。

### 选型决策

读图目标：先判断页面是否已有服务端 HTML，再决定客户端接管还是新建；服务端渲染再按是否需要流式片段选择入口。

```mermaid
flowchart TD
    accTitle: 渲染入口如何选择
    A([已有服务端 HTML]):::entry -->|是| H([hydrate]):::ok
    A -->|否| B{需要服务端渲染}:::core
    B -->|否| R([render]):::ok
    B -->|是| C{需要流式片段}:::core
    C -->|是| S([流式入口]):::ok
    C -->|否| T{可接受 fallback}:::core
    T -->|是| U([同步字符串入口]):::ok
    T -->|否| S
```

`hydrate` 的前提是服务端输出使用了相同的组件结构和 hydration 脚本；没有服务端 HTML 时用 `render`。服务端场景里，`renderToString` 最简单，适合同步树或能接受 fallback 的页面；只要希望慢数据不阻塞壳，就用 `renderToStream`，并把 `Loading` 放在需要延迟的区域。选型的关键不是“哪个更先进”，而是“首屏是否需要先于数据到达”。

### 排障路径

读图目标：按可观察症状定位边界。

```mermaid
flowchart TD
    accTitle: Solid 应用常见症状的排查路径
    A([页面异常]):::entry --> B{观察到的症状}:::core
    B -->|水合不匹配| C[核对结构与标识]:::warn
    B -->|首屏卡住| D[检查加载边界]:::warn
    B -->|点击无响应| E[检查水合脚本]:::warn
    B -->|值不更新| F[检查读取位置]:::warn
    C --> G([修正后重测]):::ok
    D --> G
    E --> G
    F --> G
```

水合不匹配先核对结构与 `renderId`；首屏卡住先看 `Loading` 放置；点击无响应先看 `HydrationScript`；值不更新先看读取位置。水合不匹配通常不是运行时 bug，而是服务端与客户端初始结构不同，或 `renderId` 不一致；首屏卡住通常是异步读取不在 `Loading` 内，导致壳等待；点击无响应常见于缺少 `HydrationScript`，首屏事件在脚本到达前丢失；值不更新常见于在组件体顶层直接读取信号，读取没有发生在跟踪作用域。每一项都应先用最小复现验证，再决定改结构、改边界还是改入口。

### 可以简化的地方

| 场景 | 可以简化 | 仍要保留的契约 |
| --- | --- | --- |
| 纯客户端小页面 | 不需要 `renderToStream`、`hydrate` 和 `Loading` 边界 | `render` 返回 disposer，根销毁时释放事件监听 |
| 列表没有行内状态 | 可以不传 `keyed`，或直接全量重建 | 行回调失败时不能破坏旧列表；若全量重建，要接受状态丢失 |
| 服务端数据都能同步完成 | 用 `renderToString` 代替流式 | 组件树在服务端和客户端结构一致 |
| 服务端不保存跨请求状态 | 不需要把状态提升到模块顶层或显式 `createRoot` | 每个请求的状态仍要在请求内创建，避免串请求 |
| 不需要自定义渲染器 | 不需要理解 universal 后端 | 仍要理解模板与动态槽位的边界 |

## 参考来源

### 相关高星 GitHub 仓库

- [preactjs/signals](https://github.com/preactjs/signals)：另一个将 signal、computed、effect 做成独立核心的成熟实现，可用于对照依赖跟踪与批处理边界。
- [vuejs/core](https://github.com/vuejs/core)：Vue 3 的响应式与编译系统，适合对照“细粒度依赖 + 模板编译”在框架层的不同取舍。
- [solidjs-community/solid-primitives](https://github.com/solidjs-community/solid-primitives)：Solid 生态的扩展原语集合，能帮助理解 Owner、cleanup 与自定义 primitive 的常见写法。
- [solidjs/templates](https://github.com/solidjs/templates)：官方 Vite 模板，提供 Solid 2.0 的最小工程结构与 SSR/客户端入口配置。

### 相关深度文章与官方资料

- [SolidJS Documentation: Overview](https://docs.solidjs.com/)：官方 2.0 文档入口，给出组件、信号、渲染模式与包拆分的整体地图。
- [SolidJS Documentation: Reactivity](https://docs.solidjs.com/concepts/reactivity/)：解释读取位置、memo、effect 两阶段、微任务批处理和 Owner 的官方说明。
- [SolidJS Documentation: Rendering and SSR](https://docs.solidjs.com/concepts/rendering-and-ssr/)：覆盖 `render`、`hydrate`、`renderToString`、`renderToStream`、hydration 控制与常见问题。
- [Thinking Granular: How is SolidJS so Performant?](https://dev.to/ryansolid/thinking-granular-how-is-solidjs-so-performant-4g37)：作者早期对编译、模板克隆、细粒度依赖图和组件生命周期的系统性解释，适合作为设计背景阅读。
