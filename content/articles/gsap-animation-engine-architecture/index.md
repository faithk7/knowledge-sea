---
slug: gsap-animation-engine-architecture
title: GSAP 源码导读：单时钟、时间轴与插件管线
summary: 以 greensock/gsap 3.15.1 为样本，拆解 Ticker、Timeline、Tween/PropTween、CSSPlugin、ScrollTrigger 与 Flip 的职责边界、运行链路和可迁移的工程设计。
topics:
- open-source
tags:
- animation
- architecture
- runtime
- css
- react
language: zh
status: published
access: free
published_at: 2026-12-24
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/greensock/gsap
  references: []
  generated_at: 2026-12-24T02:44:52.579Z
---

```mermaid
classDiagram
  accTitle: GSAP 行为依赖哪四层
  class N0["GSAP 行为"]
  class N1["Ticker"]
  class N2["树形时间轴"]
  class N3["PropTween"]
  class N4["插件与 DOM 边界"]
  N0 ..> N1 : 依赖 Ticker
  N0 ..> N2 : 依赖树形时间轴
  N0 ..> N3 : 依赖 PropTween
  N0 ..> N4 : 依赖插件与 DOM 边界
```

GSAP 的表面 API 很轻：`gsap.to()`、`gsap.timeline()`、一个 `scrollTrigger` 配置。真正决定行为的是四层：单一 Ticker、树形时间轴、属性级 PropTween，以及插件与 DOM 的边界。本文以 3.15.1 的 `src/` 为证据，围绕一个产品卡片页的动画需求，逐层拆开这条链路。

## 核心结论

- GSAP 的核心是“**单一时间源 + 树形时间轴 + 属性链表**”。`gsap.to()` 不是独立定时器，而是把 Tween 挂到 `_globalTimeline`，由 `_ticker` 每帧调用 `Timeline.updateRoot`。
- 插件不是装饰器。`registerPlugin` 把配置对象包装成带 `init/render` 的构造器并登记到 `_plugins`；Tween 首次渲染时按属性名实例化插件，把 `plugin.render` 包成 `PropTween`。
- CSSPlugin 持有元素的 `_gsap` 缓存，把 `x/rotation/scale` 等拆成组件 PropTween，最后用一个优先级为 -1 的 PropTween 合成 `transform` 字符串。==元素一旦进入 transform 管线，后续写入必须走同一份缓存==。
- ScrollTrigger 不是“滚动时跑回调”那么简单。它把滚动位置映射为 `progress`，再驱动被暂停的 animation；`refresh()` 必须先撤销 pin、测量自然流布局、再恢复，否则测量会被自己制造的布局污染。
- 迁移时最值得保留的是边界与事务：单时钟、显式插件契约、快照-修改-反演、可回滚的刷新；最不该照搬的是把所有逻辑塞进一个全局对象。

## 背景

GSAP（GreenSock Animation Platform）是框架无关的 JavaScript 动画库。仓库 `package.json` 标明版本 3.15.1，`module` 指向 `esm/index.js`，`main` 指向 `dist/gsap.js`；`src/` 核心与插件约 1.9 万行，零运行时依赖。

它解决的不是“补间公式”本身，而是浏览器里一组更难的问题：多个动画共享时钟、任意嵌套与变速、DOM 样式读取昂贵、滚动与布局互相影响、动画需要可回滚。`package.json` 的 `license` 字段注明 Standard “no charge” license，而不是 MIT；引用源码时应保留文件头与许可信息。

本文把仓库分成四层：核心运行时、属性与插件层、滚动驱动层、状态捕获层。示例统一使用一个产品卡片页：入场时间线、滚动固定与推进、点击后网格重排。DeepWiki 的条目摘要只作为术语线索，本文的类关系、符号与行为均回到仓库源码核对。

## 深入分析

下面四节按“全景 → 组件 → 链路 → 机制”展开。先看全景图和组件表，再沿一条真实调用链读源码；每个机制小节都先给图，再给解释和代码。

## 系统全景

先固定一个用例：产品卡片页要完成三件事——卡片按错落时间线入场；滚动到卡片区时固定视口并随滚动推进横向轨道；点击“展开”后，卡片在网格与详情布局间重排。所有效果都发生在浏览器页面主线程，最终写向同一份 DOM 与样式。

```mermaid
flowchart TD
  accTitle: GSAP 从调用到 DOM 的分层结构
  subgraph Page[页面主线程]
    subgraph App[业务代码]
      A([调用 gsap.to]):::entry
    end
    subgraph Core[核心运行时]
      B[Ticker]:::core
      C[全局时间轴]:::core
      D[插件注册表]:::core
    end
    subgraph Plugins[插件层]
      E[CSS 插件]:::core
      F[滚动触发器]:::core
      G[布局快照]:::core
    end
  end
  H[(浏览器 DOM)]:::store
  A --> C
  A --> D
  B --> C
  C --> E
  D --> E
  D --> F
  D --> G
  F --> C
  G --> C
  E --> H
  F --> H
  G --> H
```

业务代码只做两件事：调用 `gsap.to/timeline` 创建动画，或用 `registerPlugin` 注册插件。==所有动画最终都挂到 `_globalTimeline`==，由 `_ticker` 的 `Timeline.updateRoot` 驱动；插件实例由 Tween 在首次初始化属性时创建。

```mermaid
classDiagram
  accTitle: 插件注册表如何映射与接入
  class N0["插件注册表"]
  class N1["_plugins"]
  class N2["_createPlugin"]
  class N3["CSSPlugin"]
  class N4["ScrollTrigger"]
  class N5["Flip"]
  class N6["DOM"]
  class N7["页面主线程"]
  N0 ..> N1 : 映射模块变量
  N0 ..> N2 : 映射函数
  N3 ..> N0 : 同一协议接入
  N4 ..> N0 : 同一协议接入
  N5 ..> N0 : 同一协议接入
  N3 ..> N6 : 副作用落点
  N6 ..> N7 : 唯一进程边界
```

图中的“插件注册表”映射到 `src/gsap-core.js` 的模块级 `_plugins` 与 `_createPlugin`，不是源码里的类；`CSSPlugin`、`ScrollTrigger`、`Flip` 都通过同一协议接入。页面主线程是唯一进程边界，DOM 是共享可变存储，也是所有副作用的最终落点。这样划分的依据是状态所有权：时钟归 Ticker，排程归 Timeline，属性写值归 Tween/PropTween，目标差异归插件；合并边界会让核心依赖 DOM，或让多个动画各自计时。

| 主要功能 | 子系统 | 组件 | 调用方 | 输入 → 输出 | 状态归属 | 源码路径或符号 |
| --- | --- | --- | --- | --- | --- | --- |
| 时钟驱动 | 核心运行时 | Ticker | 浏览器 RAF、手动 `tick()` | 时间增量 → 全局时间 | `_ticker.time/frame/_listeners` | `src/gsap-core.js` 的 `_ticker` |
| 时间线编排 | 核心运行时 | Timeline | `gsap.timeline()`、嵌套时间线 | 子动画 + position → 可渲染树 | `_first/_last/_start/_tDur` | `Timeline.add`、`_addToTimeline` |
| 属性插值 | 核心运行时 | Tween / PropTween | `gsap.to/from/set` | 目标 + vars → 按比例写值 | `_targets/_pt/_ptLookup` | `Tween.render`、`PropTween` |
| CSS 与 transform | 属性与插件层 | CSSPlugin | Tween 初始化 | CSS vars → style 与缓存 | `target._gsap` | `CSSPlugin.init`、`_renderCSSTransforms` |
| 滚动驱动 | 滚动驱动层 | ScrollTrigger | `scrollTrigger` 配置、`ScrollTrigger.create` | 滚动位置 → progress 与 pin | `start/end/progress/isActive` | `ScrollTrigger.update/refresh/revert` |
| 布局过渡 | 状态捕获层 | Flip | `Flip.getState/from` | 旧/新布局 → Timeline | `FlipState/ElementState` | `Flip.js` 的 `_fit`、`_fromTo` |
| 生命周期清理 | 核心运行时 | Context / MatchMedia | `gsap.context()`、`matchMedia()` | 回调 → 可回滚上下文 | `Context.data/_r` | `Context.kill`、`MatchMedia` |

源码证据：`src/index.js` 的入口注册逻辑（节选）。它在入口处注册 CSSPlugin，并用 `|| gsap` 防止打包器把注册调用当成无副作用代码摇掉。注释为讲解补充。

```js
import { gsap, Power0, Power1, Power2, Power3, Power4, Linear, Quad, Cubic, Quart, Quint, Strong, Elastic, Back, SteppedEase, Bounce, Sine, Expo, Circ, TweenLite, TimelineLite, TimelineMax } from "./gsap-core.js";
import { CSSPlugin } from "./CSSPlugin.js";

const gsapWithCSS = gsap.registerPlugin(CSSPlugin) || gsap, // 防止 tree shaking 把注册调用摇掉
  TweenMaxWithCSS = gsapWithCSS.core.Tween;

export {
  gsapWithCSS as gsap,
  gsapWithCSS as default,
  CSSPlugin,
  TweenMaxWithCSS as TweenMax,
  TweenLite,
  TimelineMax,
  TimelineLite
};
```

## 核心组件逐一拆解

这一节按三个子系统展开：核心运行时负责时间，属性与插件层负责把时间变成属性变化，滚动与状态层负责把外部输入和布局变化接入时间轴。每个组件先给用法对照，再给图、源码与设计与实践。

### 子系统：核心运行时

核心运行时只做三件事：报时、排程、写值。Ticker 拥有唯一时钟；Timeline 用双链表管理子动画的起始时间；Tween 把一条动画的进度换算成 0 到 1 的比例，再交给 PropTween 链表写目标属性。

```mermaid
classDiagram
  accTitle: 核心运行时类型与所有权
  class Animation {
    +vars
    +parent
    +_start
    +_tDur
    +totalTime()
    +render()
    +revert()
  }
  class Timeline {
    +_first
    +_last
    +labels
    +add()
    +totalDuration()
    +updateRoot()
  }
  class Tween {
    +_targets
    +_pt
    +_ptLookup
    +render()
  }
  class PropTween {
    +t
    +p
    +s
    +c
    +r
    +set
  }
  class GSCache {
    +target
    +harness
    +get
    +set
  }
  class Ticker {
    +time
    +frame
    +add()
    +wake()
  }
  class PluginMap {
    <<module>>
    +_plugins
    +_createPlugin()
  }
  class CSSPlugin {
    <<plugin>>
    +name
    +targetTest()
    +init()
  }
  Animation <|-- Timeline
  Animation <|-- Tween
  Tween *-- PropTween
  Tween ..> GSCache
  GSCache ..> PluginMap : harness
  Timeline ..> Ticker : updateRoot
  PluginMap ..> CSSPlugin : wraps
  CSSPlugin ..> GSCache : owns
```

这张类图只画源码里真实存在的类：`Animation` 是 `Timeline` 与 `Tween` 的基类，`Tween` 组合 `PropTween` 链表，`GSCache` 挂在目标对象上。`PluginMap` 不是类，而是 `_plugins` 模块对象的映射；`CSSPlugin` 也不是类，而是导出对象加 `_createPlugin` 生成的构造器。

类型只保证 `Timeline` 与 `Tween` 共享播放头接口；`Timeline.add` 仍要在运行时用 `instanceof Animation` 分流数组、标签、回调或非法值，插件是否存在也由 `_plugins` 查表决定。`Timeline.updateRoot` 依赖 `_ticker`，`CSSPlugin` 写 `GSCache`。

源码证据：`src/gsap-core.js` 的 `Timeline.updateRoot` 与 `_ticker.add`。全局时间轴是 Ticker 的唯一入口；没有活跃子动画且监听者不足两个时，Ticker 会休眠。注释为讲解补充。

```js
static updateRoot(time) {
  if (_globalTimeline._ts) { // 全局时间轴未暂停才渲染
    _lazySafeRender(_globalTimeline, _parentToChildTotalTime(time, _globalTimeline));
    _lastRenderedFrame = _ticker.frame;
  }
  if (_ticker.frame >= _nextGCFrame) { // 每 120 帧检查一次是否可休眠
    _nextGCFrame += _config.autoSleep || 120;
    let child = _globalTimeline._first;
    if (!child || !child._ts) if (_config.autoSleep && _ticker._listeners.length < 2) {
      while (child && !child._ts) child = child._next;
      child || _ticker.sleep(); // 没有活跃动画，也没有额外监听者
    }
  }
}
```

#### 组件：Ticker

用途：为整棵动画树提供统一时钟，不解释属性也不碰 DOM。读图目标：看清一次 RAF 回调如何变成全局时间轴的一次渲染。

```mermaid
flowchart TD
  accTitle: Ticker 如何把 RAF 回调变成全局时间
  A([wake 唤醒]):::entry --> B{核心已就绪}:::core
  B -->|是| C[注册 RAF 或定时器]:::core
  B -->|否| D[等待初始化]:::warn
  C --> E[计算经过时间]:::core
  E --> F{超过帧间隔}:::core
  F -->|是| G[[更新全局时间轴]]:::async
  F -->|否| C
  G --> H([预约下一帧]):::ok
```

`_tick` 用 `Date.now()` 计算 elapsed，超过 `_gap` 才派发；`lagSmoothing` 在单帧超过 500ms 时把内部时钟只推进约 33ms，避免所有动画一起跳跃。`wake()` 在核心初始化后注册 RAF，`autoSleep` 在没有活跃子动画且监听者不足两个时休眠。

所有 Timeline、Tween、delayedCall 共用这一个时钟，所以暂停、变速、卡顿平滑会同时影响整棵动画树；这也是 `gsap.ticker` 能作为游戏循环入口的原因。

| 用法 | 触发条件 | 调用入口 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- | --- |
| 自定义每帧逻辑 | 需要与 GSAP 同帧执行 | `gsap.ticker.add(fn)` | 回调、`once`、`prioritize` | 每帧收到 `time/deltaTime/frame` |
| 限帧 | 目标帧率低于屏幕刷新率 | `gsap.ticker.fps(30)` | fps | 跳过部分节拍，接近 30fps |
| 卡顿平滑 | 单帧超过阈值 | `gsap.ticker.lagSmoothing(500, 33)` | 阈值、调整后的 lag | 内部时钟只前进 33ms |
| 手动步进 | 无 RAF 或测试环境 | `gsap.ticker.tick()` | 无 | 立即派发一次 tick |

```mermaid
sequenceDiagram
  accTitle: Ticker 的 _tick 如何执行
  participant N0 as "Ticker._tick"
  participant N1 as "下一帧"
  participant N2 as "监听者"
  N0 ->> N1 : 先预约下一帧
  N0 ->> N2 : 再派发监听者
```

源码证据：`src/gsap-core.js` 的 `_ticker` 闭包中 `_tick`。先预约下一帧，再派发监听者，避免回调耗时拖慢计时。注释为讲解补充。

```js
_tick = v => {
  let elapsed = _getTime() - _lastUpdate,
      manual = v === true,
      overlap, dispatch, time, frame;
  (elapsed > _lagThreshold || elapsed < 0) && (_startTime += elapsed - _adjustedLag);
  _lastUpdate += elapsed;
  time = _lastUpdate - _startTime;
  overlap = time - _nextTime;
  if (overlap > 0 || manual) {
    frame = ++_self.frame;
    _delta = time - _self.time * 1000;
    _self.time = time = time / 1000;
    _nextTime += overlap + (overlap >= _gap ? 0 : _gap - overlap);
    dispatch = 1;
  }
  manual || (_id = _req(_tick)); // 先预约下一帧，再派发回调
  if (dispatch) {
    for (_i = 0; _i < _listeners.length; _i++) { // 监听者可能在回调中增删
      _listeners[_i](time, _delta, frame, v);
    }
  }
};
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 只维护一份时间；`time` 单调、`frame` 递增；卡顿调整只改内部时钟。防止多个动画各自计时造成漂移。 |
| 迁移实践 | 适用：多个动画、物理或渲染循环要同帧驱动。代价：全局单点，测试需可注入时钟。更简单替代：单动画用 RAF 或 CSS transition。最小契约：`add/remove/wake/sleep` 加可注入的 `now()`。边界测试：模拟 2 秒卡顿后 `time` 只前进 33ms，两个动画仍保持同一比例。 |
| 防止的故障 | 后台标签页恢复后所有动画瞬间跳完；自定义循环与 GSAP 各自计时导致错位。 |

#### 组件：Timeline

用途：把子动画排成可暂停、变速、嵌套的时间树，边界是不直接写目标属性。读图目标：看清子动画如何被放进时间线并按起始时间渲染。

```mermaid
flowchart TD
  accTitle: Timeline 如何排程子动画
  A([timeline.to]):::entry --> B[解析 position]:::core
  B --> C[计算 start 与 end]:::core
  C --> D[插入排序双链表]:::core
  D --> E[(子动画链)]:::store
  E --> F{播放头到达}:::core
  F -->|是| G[[按 start 渲染子节点]]:::async
  F -->|否| H[保持当前帧]:::warn
```

Timeline 不执行补间，只管理子动画的 `_start`、`_end`、播放头与总时长。`add()` 解析 `position`（数字、label、`<`、`>`、百分比），`_addToTimeline` 把子节点插入按 `_start` 排序的双链表，并更新 `_recent` 与父级缓存。

`totalDuration()` 会遍历子节点，发现负起始时间时整体平移；`smoothChildTiming` 让子动画在播放中改变 duration 或 delay 时自动对齐父播放头。==子节点的 `_start` 决定它在父时间线上的位置==。链表让插入和删除只改邻居，但排序插入仍需 O(n) 查找。

| 用法 | 触发条件 | 调用入口 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- | --- |
| 顺序编排 | 多个动画要串行或重叠 | `gsap.timeline()` | `vars` | 返回 Timeline，默认挂到全局时间轴 |
| 精确插入 | 指定时间、label 或相对位置 | `tl.add(child, position)` | Tween/Timeline、position | 子节点进入 `_first/_last` 链表 |
| 相对定位 | 基于上一个子动画 | `position: "<"`、`">"`、`"<+=0.2"` | 相对偏移 | 起始时间按最近子节点计算 |
| 标签跳转 | 需要语义化时间点 | `tl.addLabel("end", 2)` | label、position | `labels` 表记录秒数 |

源码证据：`src/gsap-core.js` 的 `_addToTimeline` 与 `_addLinkedListItem`。代码为节选，完整实现还会对 `from()` 和 `startAt` 做 O(1) 插入特判。注释为讲解补充。

```js
_addToTimeline = (timeline, child, position, skipChecks) => {
  child.parent && _removeFromParent(child);
  // 简化示意：完整源码会跳过 from/startAt 的 _parsePosition，避免脏时间线全量遍历
  child._start = _roundPrecise(_parsePosition(timeline, position, child) + child._delay);
  child._end = _roundPrecise(child._start + ((child.totalDuration() / Math.abs(child.timeScale())) || 0));
  _addLinkedListItem(timeline, child, "_first", "_last", timeline._sort ? "_start" : 0);
  _isFromOrFromStart(child) || (timeline._recent = child);
  skipChecks || _postAddChecks(timeline, child);
  timeline._ts < 0 && _alignPlayhead(timeline, timeline._tTime);
  return timeline;
};
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 子节点按 `_start` 排序；`_end` 必须与 `_tDur/timeScale` 一致；父播放头变化要能触发子节点重渲染。防止插入顺序错乱和时长缓存失真。 |
| 迁移实践 | 适用：需要嵌套、变速、暂停和精确相对定位的动画编排。代价：树遍历和 `_dirty` 缓存管理复杂。更简单替代：固定顺序用数组加 `delay` 或 `async` 队列。最小契约：有序子节点、`start/duration`、`render(t)`、`add/remove`。边界测试：插入一个 `start` 为负的子动画，时间线总时长应自动扩展，且不丢失已有子节点。 |
| 防止的故障 | 子动画起点早于 0 时总时长错误；播放中修改 duration 后父子播放头错位。 |

#### 组件：Tween 与 PropTween

用途：把一条动画的比例写进目标属性，边界是不决定全局时间。读图目标：看清 Tween 首次渲染如何分派 vars 并落到 PropTween 链表。

```mermaid
flowchart TD
  accTitle: Tween 首次渲染如何分派属性
  B([首次 render]):::entry --> C{属性是插件}:::core
  C -->|是| D{init 成功}:::core
  C -->|否| E{属性可写}:::core
  D -->|是| F[接入 PropTween]:::core
  D -->|否| G[跳过写入]:::danger
  E -->|是| H[普通 PropTween]:::core
  E -->|否| G
  F --> I[(目标对象)]:::store
  H --> I
```

Tween 是“目标 + vars + 时间”的执行器。首次渲染时 `_initTween` 遍历每个目标，把 vars 中的每个属性交给 `_checkPlugin` 或 `_addPropTween`，最终生成一条 `PropTween` 链表；之后每帧只按 ratio 遍历链表写值。

PropTween 用 `t/p/s/c/r/set` 表示目标、属性、起点、变化量、渲染器和 setter；复杂字符串、颜色、transform 都由不同 renderer 处理。==首次渲染只初始化一次属性链表==，`_ptLookup` 让 overwrite 和 kill 能按属性定位节点，而不必扫描整棵动画树。

| 用法 | 触发条件 | 调用入口 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- | --- |
| 补间 | 属性从当前值变到目标值 | `gsap.to(target, vars)` | 目标、vars | 创建 Tween，挂到父时间轴 |
| 反向补间 | 先记录终点，再倒推起点 | `gsap.from(target, vars)` | 目标、vars | 生成 `startAt` 与 runBackwards 状态 |
| 立即设置 | 只要结果，不要动画 | `gsap.set(target, vars)` | 目标、vars | 零时长 Tween，立即渲染 |
| 快速写入 | 高频更新单个属性 | `gsap.quickSetter(target, "x")` | 目标、属性 | 复用 setter，避免每次建 Tween |

源码证据：`src/gsap-core.js` 的 `_checkPlugin`。插件按属性名实例化；只有 `init` 返回非 `false` 才把 `plugin.render` 包成 PropTween，并登记到 `_ptLookup`。注释为讲解补充。

```js
_checkPlugin = (property, vars, tween, index, target, targets) => {
  let plugin, pt, ptLookup, i;
  if (_plugins[property] && (plugin = new _plugins[property]()).init(
    target,
    plugin.rawVars ? vars[property] : _processVars(vars[property], index, target, targets, tween),
    tween, index, targets
  ) !== false) {
    tween._pt = pt = new PropTween(tween._pt, target, property, 0, 1, plugin.render, plugin, 0, plugin.priority);
    if (tween !== _quickTween) {
      ptLookup = tween._ptLookup[tween._targets.indexOf(target)];
      i = plugin._props.length;
      while (i--) ptLookup[plugin._props[i]] = pt; // 让 overwrite 能按属性找到插件节点
    }
  }
  return plugin;
};
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 每个属性最终对应一个 PropTween；`_ptLookup` 必须与链表节点同步；首次渲染只初始化一次。防止重复初始化覆盖起点或漏掉 overwrite。 |
| 迁移实践 | 适用：属性种类多、需要插件扩展的补间引擎。代价：首次渲染要读值、建链表，初始化成本高。更简单替代：单一属性用 `requestAnimationFrame` 加 lerp，或直接用 Web Animations API。最小契约：`init(target, vars)`、`render(ratio)`、可按属性 kill/overwrite。边界测试：对同一目标同一属性连续创建两个 Tween 并开启 overwrite，旧写入应停止，新 Tween 接管。 |
| 防止的故障 | 旧 Tween 在覆盖后继续写属性；同一属性被多个插件重复写入。 |

#### 组件：Context 与 MatchMedia

用途：收集作用域内的动画并统一清理，边界是不改变动画的时间语义。读图目标：看清作用域如何收集动画，并在卸载时选择回滚或只移除。

```mermaid
flowchart TD
  accTitle: Context 如何收集并回滚动画
  A([gsap.context 回调]):::entry --> B[记录 Tween 与 Timeline]:::core
  B --> C{作用域结束}:::core
  C -->|revert| D[按创建顺序反向回滚]:::core
  D --> E[调用 cleanup 函数]:::core
  E --> F[(DOM 与样式恢复)]:::store
  C -->|kill| G[只移除动画]:::warn
  G --> H[保留已写样式]:::danger
```

Context 是 `gsap.context()` 返回的作用域对象；`_context` 全局指针在回调执行期间收集新建的 Tween 和 Timeline，`Context.data` 保存它们，`_r` 保存回调返回的清理函数。MatchMedia 为每组媒体查询条件创建一个 Context，条件切换时先 `revert()` 再重建。

`context.revert()` 不是简单 `kill()`：它按 `globalTime` 从后往前回滚 Tween，Flip 时间轴特殊处理为跳到终态，Timeline 还会先 revert 其 ScrollTrigger，最后执行清理函数。`context.kill(false)` 只移除动画，不恢复已经写入的样式。

| 用法 | 触发条件 | 调用入口 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- | --- |
| 作用域收集 | 组件初始化或页面进入 | `gsap.context(fn, scope)` | 回调、scope | 返回 Context，自动收集动画 |
| 响应式 | 媒体查询变化 | `gsap.matchMedia()` | 条件、回调 | 条件匹配时创建或重建 Context |
| 回滚清理 | 组件卸载或页面离开 | `ctx.revert()` | 无 | 回滚动画，执行 cleanup 函数 |
| 仅移除动画 | 不需要恢复样式 | `ctx.kill(false)` | false | 移除动画，保留已写样式 |

源码证据：`src/gsap-core.js` 的 `Context.kill`。Flip 时间轴被特殊处理为跳到终态，普通 Tween 按创建时间倒序回滚，最后执行 `_r` 中的清理函数。代码为节选，省略 `kill(false)` 分支与 MatchMedia 监听移除。注释为讲解补充。

```js
kill(revert, matchMedia) {
  if (revert) {
    let tweens = this.getTweens(), i = this.data.length, t;
    while (i--) {
      t = this.data[i];
      if (t.data === "isFlip") {
        t.revert();
        t.getChildren(true, true, false).forEach(tween => tweens.splice(tweens.indexOf(tween), 1));
      }
    }
    tweens.map(t => ({g: t._dur || t._delay || (t._sat && !t._sat.vars.immediateRender) ? t.globalTime(0) : -Infinity, t}))
      .sort((a, b) => b.g - a.g || -Infinity)
      .forEach(o => o.t.revert(revert));
    i = this.data.length;
    while (i--) {
      t = this.data[i];
      if (t instanceof Timeline) {
        if (t.data !== "nested") {
          t.scrollTrigger && t.scrollTrigger.revert();
          t.kill();
        }
      } else {
        !(t instanceof Tween) && t.revert && t.revert(revert);
      }
    }
    this._r.forEach(f => f(revert, this));
    this.isReverted = true;
  }
  this.clear();
}
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 作用域内创建的动画自动归属；回滚顺序与创建顺序相反；cleanup 只在 revert 时执行。防止组件卸载后旧动画继续写 DOM。 |
| 迁移实践 | 适用：组件化 UI、SPA 页面切换、需要随媒体查询重建动画。代价：创建动画的代码要放进作用域，全局 `_context` 是隐式上下文。更简单替代：手动保存 Tween 数组，在卸载时逐个 kill。最小契约：作用域收集、回滚、cleanup。边界测试：在作用域内创建 Tween 后卸载，旧 Tween 不应再触发 `onUpdate`，DOM 恢复初始样式。 |
| 防止的故障 | 页面切换后旧动画继续运行；媒体查询切换后旧条件动画未清理；Flip 时间线被普通倒回而不是跳到终态。 |

**设计与实践：核心运行时**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | Ticker 提供唯一时间，Timeline 把时间分配给子节点，Tween/PropTween 把比例写进目标，Context 负责作用域清理。它们共同保证暂停、变速、嵌套、延迟和卸载一致。 |
| 迁移实践 | 适用：多个异步动画要统一控制。代价：树形结构和缓存增加实现复杂度。更简单替代：单层动画用 RAF 或 CSS。最小契约：一个时钟、一棵有序时间树、一条属性写值链。边界测试：暂停父 Timeline 后，子 Tween 不应再渲染；恢复后应从原位置继续。 |
| 设计理念与取舍 | 用链表和缓存换高频插入与渲染性能；用运行时插件表换核心与 DOM 解耦。代价是初始化路径复杂，且所有时间行为都受单点时钟影响。 |

### 子系统：属性与插件层

插件层把“属性名”变成“可执行渲染器”。核心不 import CSS 或 DOM 细节；它只认 `_plugins` 表、`init/render` 契约和 `PropTween` 包装。CSSPlugin 是最重要的内置实现，同时承担 DOM 样式、transform 缓存和回滚。

#### 组件：CSSPlugin

用途：把 CSS 与 transform 属性写进 DOM，边界是只处理带 `style` 的目标。读图目标：看清 CSS 属性如何进入缓存并最终合成 `style.transform`。

```mermaid
flowchart TD
  accTitle: CSSPlugin 如何接管 transform
  A([x 或 rotation]):::entry --> B{目标有 style}:::core
  B -->|是| C[读取 transform 缓存]:::core
  B -->|否| D[走普通 setter]:::warn
  C --> E[建立分量 PropTween]:::core
  E --> F[按 ratio 更新缓存]:::core
  F --> G[合成 transform 字符串]:::core
  G --> H[(目标属性)]:::store
  D --> H
```

CSSPlugin 的 `init` 逐个处理 CSS 变量、普通样式、transform 组件和特殊属性。transform 相关属性不会直接写 `style`，而是写入 `target._gsap` 缓存，再由一个优先级为 -1 的 `transformPropTween` 在链表末尾合成完整 `transform` 字符串。

```mermaid
flowchart TD
  accTitle: transform 如何解析、合成与恢复
  N0["计算样式"]
  N1["_parseTransform"]
  N2["transform 分量"]
  N3["_renderCSSTransforms"]
  N4["inline style"]
  N5["_getStyleSaver"]
  N0 -->|"反解各分量"| N1
  N1 -->|"写入缓存"| N2
  N2 -->|"按固定顺序拼接"| N3
  N3 -->|"合成一次字符串"| N4
  N4 -->|"记录原始 inline style"| N5
  N5 -->|"revert 恢复"| N4
```

`_parseTransform` 首次从计算样式反解 `x/y/rotation/scale/skew`，`_renderCSSTransforms` 按固定顺序拼接；`force3D:"auto"` 在动画中段用 `translate3d`。==transform 分量先写缓存，最终只合成一次字符串==。`_getStyleSaver` 记录原始 inline style，`revert()` 时恢复。

| 用法 | 触发条件 | 调用入口 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- | --- |
| transform 补间 | 目标含 `x/rotation/scale` | `gsap.to(el, {x: 100, rotation: 45})` | DOM 元素、vars | 写 `_gsap` 缓存，最后写 `style.transform` |
| 普通样式补间 | 目标含 `opacity/width` | `gsap.to(el, {opacity: 0})` | DOM 元素、vars | 直接写 `style`，并按需做单位转换 |
| 显隐别名 | 需要同时控制透明度和可见性 | `gsap.to(el, {autoAlpha: 1})` | `autoAlpha` | 联动 `opacity` 与 `visibility` |
| 回滚 | 上下文销毁或手动 revert | `tween.revert()` | 无 | 恢复保存的 inline style 与 transform 缓存 |

源码证据：`src/CSSPlugin.js` 的 `CSSPlugin.init` 与 `_renderCSSTransforms`。首次进入 transform 管线时解析矩阵；优先级 -1 的 PropTween 保证最后合成。注释为讲解补充。

```js
if (!transformPropTween) {
  cache = target._gsap;
  // 首次进入 transform 管线：从计算样式反解矩阵，缓存到 _gsap
  (cache.renderTransform && !vars.parseTransform) || _parseTransform(target, vars.parseTransform);
  smooth = (vars.smoothOrigin !== false && cache.smooth);
  // 优先级 -1：让所有分量先更新，最后再合成 transform 字符串
  transformPropTween = this._pt = new PropTween(this._pt, style, _transformProp, 0, 1, cache.renderTransform, cache, 0, -1);
  transformPropTween.dep = 1;
}
// 后续每个分量各自创建一个 PropTween，写入 cache；渲染顺序由 priority 控制
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 一个元素只有一个 transform 缓存；所有 transform 分量先写缓存，再由单个 renderer 合成；回滚必须恢复原始 inline style。防止分量互相覆盖和样式污染。 |
| 迁移实践 | 适用：DOM 元素有多个 transform 分量、需要频繁更新。代价：首次读取计算样式并反解矩阵，缓存失效要显式处理。更简单替代：只动 `opacity` 或单个 `translate` 时用 CSS transition 或 WAAPI。最小契约：`parse(target)`、`renderTransform(cache)`、style 快照与 `revert()`。边界测试：同时动画 `x` 和 `rotation` 后回滚，两个分量都应恢复，且不残留内联 transform。 |
| 防止的故障 | 直接写 `style.transform` 导致缓存过期；多个 Tween 各写一个 transform 分量，最后一个把前一个覆盖。 |

::warning[直接写 style.transform 会让 GSAP 的缓存失真；需要 `parseTransform:true` 重新解析，或改走 `gsap.set`。]

**设计与实践：属性与插件层**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 核心只负责按属性名查插件、把 `render` 包进 PropTween；插件负责读值、建节点、写目标。CSSPlugin 用缓存和优先级保证 transform 的最终一致性。 |
| 迁移实践 | 适用：需要把多种目标类型统一成“属性动画”的系统。代价：插件生命周期、属性冲突和回滚都要设计。更简单替代：目标类型单一就直接写 setter。最小契约：注册表、`init/render`、可按属性 kill、可回滚。边界测试：未注册插件时，控制台应出现明确警告，其他属性仍能正常动画。 |
| 设计理念与取舍 | 核心保持小，把 DOM、SVG、Pixi 等差异下沉到插件；代价是属性名成为运行时协议，必须处理冲突和注册顺序。 |

### 子系统：滚动驱动层

滚动层把浏览器滚动位置变成动画进度。ScrollTrigger 通过 Observer 的滚动读取函数拿到 `scroll`，用 `start/end/change` 计算 `progress`；它既可以按进度 scrub 一个被暂停的 animation，也可以按 `toggleActions` 播放、暂停或反转。

#### 组件：ScrollTrigger

用途：把滚动位置映射为进度，边界是不自己写属性，而交给 animation。读图目标：看清 `update()` 与 `refresh()` 两条路径的差异。

```mermaid
flowchart TD
  accTitle: ScrollTrigger 的更新与刷新两条路径
  A([scroll 或 resize]):::entry --> B{事件类型}:::core
  B -->|滚动| C[update 计算进度]:::core
  B -->|尺寸变化| D[refresh 回滚 pin]:::warn
  D --> E[测量自然流布局]:::core
  E --> F[重算 start 与 end]:::core
  F --> G[恢复 pin 并更新]:::ok
  C --> G
  G --> H[(进度与 DOM 状态)]:::store
```

`init` 会解析 `trigger/scroller/start/end/pin/scrub/snap`，把 animation 暂停并挂上 `animation.scrollTrigger`。滚动事件经 `_onScroll` 合批到 `_updateAll`，再调用每个实例的 `update()`；`update()` 只比较进度、设置 pin 和触发回调，不重新测量布局。

```mermaid
flowchart TD
  accTitle: refresh() 的执行顺序
  N0["refresh()"]
  N1["撤销 pin"]
  N2["暂停 scrub"]
  N3["记录滚动位置"]
  N4["在自然流测量 start/end"]
  N5["恢复 pin"]
  N6["按新进度渲染"]
  N0 -->|"先撤销"| N1
  N1 -->|"暂停"| N2
  N2 -->|"记录"| N3
  N3 -->|"自然流中测量"| N4
  N4 -->|"恢复"| N5
  N5 -->|"渲染"| N6
```

`refresh()` 是另一条路径：先撤销 pin、暂停 scrub、记录滚动位置，再在自然流中测量 `start/end`，最后恢复 pin 并按新进度渲染。==`refresh()` 只重算区间，`update()` 只消费进度==。`refresh` 与 `update` 的边界是 ScrollTrigger 最重要的不变量；布局变化后只调用 `update` 不会修正位置。

| 用法 | 触发条件 | 调用入口 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- | --- |
| 滚动触发 | 进入或离开区间时播放动作 | `scrollTrigger: {trigger, start, end, toggleActions}` | 元素、区间、动作 | 回调、播放/暂停/反转 animation |
| 滚动擦洗 | 进度直接绑定滚动位置 | `scrub: true` 或数字 | 滚动位置 | `animation.totalProgress(progress)` |
| 固定元素 | 区间内锁定视口位置 | `pin: true` | 触发元素 | 包一层 spacer，切换 fixed/transform |
| 刷新测量 | 布局变化后重算区间 | `ScrollTrigger.refresh()` | 无 | 重新计算所有 start/end 并更新 |

源码证据：`src/ScrollTrigger.js` 的 `self.update`。它把滚动位置裁剪成 0 到 1，更新 `progress` 和 `direction`，再把进度交给 scrubTween 或 animation。代码为节选，省略 pin、snap 与回调分支。注释为讲解补充。

```js
self.update = (reset, recordVelocity, forceFake) => {
  let scroll = _refreshingAll === true ? prevScroll : self.scroll(),
      p = reset ? 0 : (scroll - start) / change,
      clipped = p < 0 ? 0 : p > 1 ? 1 : p || 0,
      prevProgress = self.progress,
      isActive, stateChanged;
  if (clipped !== prevProgress && self.enabled) {
    isActive = self.isActive = !!clipped && clipped < 1;
    self.direction = clipped > prevProgress ? 1 : -1;
    self.progress = clipped; // 进度提交点：后续 pin、回调都读这个值
    if (!isToggle) {
      if (scrubTween && !_refreshing && !_startup) {
        scrubTween.resetTo("totalProgress", clipped, animation._tTime / animation._tDur);
      } else if (animation) {
        animation.totalProgress(clipped, !!(_refreshing && (lastRefresh || reset)));
      }
    }
  }
};
```

状态边界：`refresh()`、`revert()`、`kill()` 会改变实例的生命周期，不能只当成普通的 `update()`。

```mermaid
stateDiagram-v2
  accTitle: ScrollTrigger 实例的状态边界
  [*] --> 已启用: 注册成功
  [*] --> 已禁用: 插件未启用
  已启用 --> 刷新中: refresh
  刷新中 --> 已启用: 测量完成
  已启用 --> 激活: 进入区间
  激活 --> 已启用: 离开区间
  已启用 --> 已回滚: revert
  已回滚 --> 已启用: 恢复
  已启用 --> 已销毁: kill
  已禁用 --> [*]
  已销毁 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已启用 | 初始化成功且 `_enabled` 为真 | `start/end` 已计算，监听滚动 | `update()`、`refresh()`、`revert()` |
| 激活 | `0 < progress < 1` | `isActive` 为真，pin 生效 | 更新进度、触发回调 |
| 刷新中 | `refresh()` 被调用 | 暂停 scrub，临时撤销 pin；禁止重入测量 | 等待测量完成，或延迟到 `scrollEnd` |
| 已回滚 | `revert(true, true)` | pin 回到自然流，marker 隐藏 | `revert(false, true)` 恢复 |
| 已禁用 | 插件未启用或 `disable()` | `update/refresh/kill` 变为空操作 | 重新注册或重新创建 |
| 已销毁 | `kill()` | 从 `_triggers` 移除，释放监听 | 不可复用，需重新创建 |

源码证据：`src/ScrollTrigger.js` 的 `self.revert`（节选）。临时回滚会保存滚动位置与动画进度，撤销 pin 后先 `update` 到自然位置，再恢复 pin 状态。注释为讲解补充。

```js
self.revert = (revert, temp) => {
  if (!temp) { return self.kill(true); }
  let r = revert !== false || !self.enabled,
      prevRefreshing = _refreshing;
  if (r !== self.isReverted) {
    if (r) {
      prevScroll = Math.max(scrollFunc(), self.scroll.rec || 0);
      prevProgress = self.progress;
      prevAnimProgress = animation && animation.progress();
    }
    markerStart && [markerStart, markerEnd, markerStartTrigger, markerEndTrigger].forEach(m => m.style.display = r ? "none" : "block");
    if (r) {
      _refreshing = self;
      self.update(r); // 先把 pin 放回自然位置，再测量
    }
    if (pin && (!pinReparent || !self.isActive)) {
      if (r) _swapPinOut(pin, spacer, pinOriginalState);
      else _swapPinIn(pin, spacer, _getComputedStyle(pin), spacerState);
    }
    r || self.update(r);
    _refreshing = prevRefreshing;
    self.isReverted = r;
  }
};
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | `refresh` 只改 `start/end/change`，`update` 只消费它们；刷新时必须先让 DOM 回到自然流。防止 pin 自己改变测量结果。 |
| 迁移实践 | 适用：滚动、拖拽或其他外部输入要驱动复杂动画。代价：刷新昂贵、需要批处理，且依赖布局稳定。更简单替代：简单显隐用 IntersectionObserver，短动效用 CSS scroll-driven animations。最小契约：`measure()`、`update(input)`、`revert()/restore()`。边界测试：在 pin 区间后插入内容并 `refresh()`，所有 trigger 的 start/end 应更新，pin 不残留旧偏移。 |
| 防止的故障 | 布局变化后不刷新导致区间错位；刷新过程中测量到被 pin 撑开的布局。 |

```mermaid
flowchart TD
  accTitle: 回滚、测量与恢复的先后顺序
  N0["回滚"]
  N1["测量"]
  N2["恢复"]
  N0 -->|"先回滚再测量"| N1
  N1 -->|"先测量再恢复"| N2
```

::principle[先回滚再测量，先测量再恢复。]

**设计与实践：滚动驱动层**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | Observer 负责读滚动和速度，ScrollTrigger 负责区间、进度和 pin，animation 负责最终属性。三者共同把外部输入变成可回滚的时间线进度。 |
| 迁移实践 | 适用：滚动驱动的叙事、视差、固定面板。代价：测量、pin 与刷新顺序容易互相污染。更简单替代：只做一次进入动画时用 IntersectionObserver 加普通 Tween。最小契约：输入读取、区间映射、pin 事务、显式刷新。边界测试：快速滚动经过多个 trigger 时，回调顺序应稳定，pin 不闪烁。 |
| 设计理念与取舍 | 把“滚动位置”抽象成 0 到 1 的进度，复用现有 animation 引擎；代价是刷新要理解布局，且与 ScrollSmoother 等主从刷新协议耦合。材料未说明 ScrollSmoother 的完整主从时序，本文不推断其全部细节。 |

### 子系统：状态捕获与布局过渡

```mermaid
flowchart TD
  accTitle: Flip 如何形成布局过渡动画
  N0["记录视口坐标快照"]
  N1["浏览器完成布局变化"]
  N2["差异编码"]
  N3["transform 动画"]
  N0 -->|"记录后触发布局变化"| N1
  N1 -->|"比较前后差异"| N2
  N2 -->|"编码为 transform 动画"| N3
```

Flip 把“布局变化”从逐帧计算变成一次性快照和反演。它先记录元素在视口坐标系中的矩阵、边界、透明度和可见性，再让浏览器完成布局变化，最后把差异编码成 transform 动画。

#### 组件：Flip

用途：捕获布局差异并反演为动画，边界是不决定业务布局。读图目标：看清 Flip 的捕获、修改布局、比较、按帧反演四个阶段。

```mermaid
sequenceDiagram
  accTitle: Flip 如何从旧布局过渡到新布局
  participant U as 业务代码
  participant F as FlipState
  participant E as ElementState
  participant T as Timeline
  participant D as DOM
  U->>F: getState 目标
  F->>E: 记录矩阵与边界
  E-->>F: 元素快照
  U->>D: 修改布局
  U->>F: from 旧状态
  F->>D: 读取新布局
  F->>T: 创建补间时间轴
  T->>D: 按帧写回 transform
```

==旧状态必须在布局修改前捕获==：`Flip.getState` 返回 `FlipState`，内部是 `ElementState` 列表；每个元素用 `data-flip-id` 或自动 id 对齐。`ElementState` 记录 `matrix/bounds/isVisible/opacity` 等，`FlipState.compare` 把元素分为 changed、unchanged、enter、leave。

`Flip.from` 调用 `_fromTo`，用 `_fit` 把元素临时放回旧位置，再创建 Timeline 把 transform 补间到新位置；`simple:true` 会跳过旋转和缩放的额外矩阵计算。若目标上有进行中的 Flip，`getState` 默认先强制完成旧动画，避免旧 inline style 污染新快照。

| 用法 | 触发条件 | 调用入口 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- | --- |
| 捕获布局 | DOM 改变前 | `Flip.getState(targets, vars)` | 元素、`props/simple/batch` | 返回 `FlipState`，不改变布局 |
| 过渡到新布局 | DOM 改变后 | `Flip.from(state, vars)` | 旧状态、时长/ease | 返回 Timeline，反演并播放 |
| 直接对齐 | 两个元素或状态要对齐 | `Flip.fit(target, state, vars)` | 目标、状态 | 立即或按动画贴合位置 |
| 批量动画 | 多个动作要共享状态 | `Flip.batch("id")` | 批次 id | 合并状态，统一触发 |

源码证据：`src/Flip.js` 的 `_fit`。它从目标矩阵反解旋转、缩放、斜切，再按 `scale` 决定缩放或直接改宽高。代码为节选，省略 SVG 与 fitChild 分支。注释为讲解补充。

```js
_fit = (fromState, toState, scale, applyProps, fitChild, vars) => {
  let { element, cache, parent, x, y } = fromState,
      { width, height, scaleX, scaleY, rotation, bounds } = toState,
      dimensionState = fromState,
      { e, f } = toState.matrix,
      deep = fromState.bounds.width !== bounds.width || fromState.bounds.height !== bounds.height || fromState.scaleX !== scaleX || fromState.scaleY !== scaleY || fromState.rotation !== rotation,
      simple = !deep && fromState.simple && toState.simple && !fitChild,
      skewX, parentMatrix, matrix;
  if (simple || !parent) {
    scaleX = scaleY = 1;
    rotation = skewX = 0;
  } else {
    parentMatrix = _getInverseGlobalMatrix(parent);
    matrix = parentMatrix.clone().multiply(toState.ctm ? toState.matrix.clone().multiply(toState.ctm) : toState.matrix);
    rotation = _round(Math.atan2(matrix.b, matrix.a) * _RAD2DEG);
    skewX = _round(Math.atan2(matrix.c, matrix.d) * _RAD2DEG + rotation) % 360;
    scaleX = Math.sqrt(matrix.a ** 2 + matrix.b ** 2);
    scaleY = Math.sqrt(matrix.c ** 2 + matrix.d ** 2) * Math.cos(skewX * _DEG2RAD);
    // 后续把 rotation/skewX 写回 cache
  }
  if (scale) {
    scaleX *= width === dimensionState.width || !dimensionState.width ? 1 : width / dimensionState.width;
    scaleY *= height === dimensionState.height || !dimensionState.height ? 1 : height / dimensionState.height;
    cache.scaleX = scaleX;
    cache.scaleY = scaleY;
  } else {
    element.style.width = _closestTenth(width * scaleX / dimensionState.scaleX, 0) + "px";
    element.style.height = _closestTenth(height * scaleY / dimensionState.scaleY, 0) + "px";
  }
};
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 先捕获旧状态，再让浏览器自然布局到新状态；反演只写 transform 和必要的宽高。防止在每一帧重新测量布局。 |
| 迁移实践 | 适用：列表重排、卡片展开、共享元素过渡。代价：捕获时强制同步布局，动画期间要处理中断和嵌套 transform。更简单替代：简单的 hover/展开用 CSS transition；支持 View Transitions 的场景可用浏览器原生过渡。最小契约：稳定 id、快照、比较、反演、按帧播放。边界测试：先启动一次 Flip，未结束时再次 `getState`，旧动画应先完成，新快照从完成态开始。 |
| 防止的故障 | 旧 Flip 的 inline style 污染新快照；旋转或缩放容器下用 `simple` 导致位置偏移。 |

**设计与实践：状态捕获与布局过渡**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | `FlipState` 管理元素集合与匹配，`ElementState` 记录单个元素矩阵和边界，`_fit` 把差异转成 transform，Timeline 负责播放。共同保证布局变化只测量一次。 |
| 迁移实践 | 适用：同一批元素在两个布局间过渡。代价：快照和矩阵计算有一次性成本。更简单替代：单元素移动用 CSS transition 加 `getBoundingClientRect`。最小契约：稳定标识、旧/新快照、反演、播放和中断处理。边界测试：从列表插入或删除元素后执行 Flip，enter/leave 集合应正确，已有元素不跳变。 |
| 设计理念与取舍 | 用“先测量再反演”换每帧低成本；代价是首次捕获可能触发布局，且必须处理中断。FLIP 原始文章也把 100ms 响应窗口视为预算边界。 |

## 核心运行链路

下面沿两条链路走：一次普通 Tween 如何从调用走到 DOM；插件缺失时如何降级。两条链路都从真实入口出发，标出状态提交点和责任方。

### 链路一：一次 Tween 从调用到 DOM

读图目标：看清创建、排程、首次初始化、按帧渲染四个阶段。

```mermaid
sequenceDiagram
  accTitle: 一次 Tween 从调用到 DOM 的时序
  participant App as 业务代码
  participant T as Ticker
  participant G as 全局时间轴
  participant L as Timeline
  participant W as Tween
  participant C as CSSPlugin
  participant D as DOM
  App->>L: timeline.to 目标
  L->>G: 加入全局时间轴
  T->>G: updateRoot
  G->>L: render 时间
  L->>W: 按 start 渲染
  W->>C: 首次初始化属性
  C->>D: 写入样式
  W-->>App: onUpdate 回调
  Note over T,G: 每个 RAF 帧同步调用
  Note over W,C: 首次渲染才建立 PropTween
```

创建时 Tween 构造函数把自身加入父 Timeline；真正写 DOM 发生在第一次渲染。`_ticker` 调用 `Timeline.updateRoot`，把秒级时间换算成全局时间轴时间；Timeline 再按子节点 `_start` 和 `timeScale` 换算，Tween 用 ease 得到 ratio，最后遍历 `_pt` 调用 `PropTween.r`。

这条链路里没有独立定时器：`gsap.delayedCall`、ScrollTrigger 的 scrub、Flip 的时间轴都走同一个 `_globalTimeline`。因此暂停、变速、延迟才会一致；代价是任何阻塞都会影响整棵树。

```mermaid
flowchart TD
  accTitle: Tween.render 如何写入 ratio
  N0["Tween.render"]
  N1["首次初始化与重复/回放时间"]
  N2["每个 PropTween"]
  N0 -->|"先处理"| N1
  N1 -->|"再写入 ratio"| N2
```

源码证据：`src/gsap-core.js` 的 `Tween.render`。它先处理首次初始化与重复/回放时间，再把 `ratio` 写入每个 PropTween。代码为节选，省略 repeat、yoyo 与回调分支。注释为讲解补充。

```js
render(totalTime, suppressEvents, force) {
  let prevTime = this._time,
      tDur = this._tDur,
      dur = this._dur,
      isNegative = totalTime < 0,
      tTime = (totalTime > tDur - _tinyNum && !isNegative) ? tDur : (totalTime < _tinyNum) ? 0 : totalTime,
      time, pt, ratio;
  time = tTime;
  if (!this._initted) {
    if (_attemptInitTween(this, isNegative ? totalTime : time, force, suppressEvents, tTime)) {
      this._tTime = 0; // 延迟初始化：等真正需要时再建 PropTween
      return this;
    }
  }
  this.ratio = ratio = this._ease(time / dur);
  if (this._from) this.ratio = ratio = 1 - ratio;
  this._tTime = tTime;
  this._time = time;
  pt = this._pt;
  while (pt) {
    pt.r(ratio, pt.d); // 每个 PropTween 自己决定怎么写目标
    pt = pt._next;
  }
  return this;
}
```

### 链路二：插件缺失时如何降级

读图目标：看清未注册插件时，警告由谁发出、动画是否继续、如何恢复。

```mermaid
sequenceDiagram
  accTitle: 插件缺失时的降级路径
  participant App as 业务代码
  participant W as Tween
  participant R as 插件表
  participant C as CSSPlugin
  participant D as DOM
  App->>W: 创建带滚动配置的 Tween
  W->>R: 查找 ScrollTrigger
  alt 未注册
    R-->>W: 未找到
    W->>W: 警告并跳过绑定
    W->>C: 仍按普通属性初始化
    C->>D: 写入样式
  else 已注册
    R-->>W: 创建滚动触发器
    W->>W: 暂停动画交给滚动
  end
```

`_scrollTrigger` 在 Tween 构造阶段执行：如果 `_globals.ScrollTrigger` 不存在，调用 `_missingPlugin` 打印警告并返回假值，动画仍按普通 Tween 播放；只有插件已注册时才创建 ScrollTrigger 并暂停 animation。

这类降级是“可观察的失败”而不是静默忽略：控制台有 `Missing plugin? gsap.registerPlugin()` 提示，属性仍然可能被其他插件处理。恢复路径是注册插件后重新创建动画；已创建的 Tween 不会自动补挂 ScrollTrigger。

源码证据：`src/gsap-core.js` 的 `_missingPlugin` 与 `_scrollTrigger`。注释为讲解补充，代码做了换行格式化。

```js
_missingPlugin = (property, value) => console.warn(
  "Invalid property", property, "set to", value,
  "Missing plugin? gsap.registerPlugin()"
);

_scrollTrigger = (animation, trigger) =>
  (_globals.ScrollTrigger || _missingPlugin("scrollTrigger", trigger)) &&
  _globals.ScrollTrigger.create(trigger, animation);
```

::success[注册插件后重新创建动画，滚动绑定才会生效。]

## 关键机制与设计取舍

下面三个机制分别对应时间、扩展和布局边界。每节都先给机制图，再给源码证据与取舍分析；源码事实与设计推断会分开写。

### 机制：单一时间源与树形换算

读图目标：看清一个 tick 的时间如何沿着父子时间线逐级换算成 Tween 比例。

```mermaid
flowchart TD
  accTitle: 单一时间源如何向子树传播
  A([Ticker.time]):::entry --> B[全局时间轴]:::core
  B --> C[父时间线换算]:::core
  C --> D[子时间线换算]:::core
  D --> E[Tween 比例]:::core
  E --> F[PropTween 写入]:::core
  F --> G[(目标属性)]:::store
  H[暂停或变速]:::warn -.-> C
```

`_ticker` 只把时间交给 `_globalTimeline`；每个子动画用 `_parentToChildTotalTime` 从父时间换算：`(parentTime - child._start) * child._ts`，反向播放时还要加上总时长。`_setEnd` 则把 `_tDur / |timeScale|` 加到起始时间上，决定父时间线的边界。

这套模型让嵌套时间线、repeat/yoyo、timeScale 递归组合；但 `totalDuration()` 要遍历子节点，`_dirty` 缓存失效是性能与正确性的交界。源码注释提到大量 `from()` 时间线可能退化为 O(n²)，因此 `_addToTimeline` 对 `_from/_startAt` 做了 O(1) 特判。

源码证据：`src/gsap-core.js` 的 `_parentToChildTotalTime` 与 `_setEnd`。注释为讲解补充。

```js
_parentToChildTotalTime = (parentTime, child) =>
  (parentTime - child._start) * child._ts +
  (child._ts >= 0 ? 0 : (child._dirty ? child.totalDuration() : child._tDur)),
_setEnd = animation => (animation._end = _roundPrecise(
  animation._start + ((animation._tDur / Math.abs(animation._ts || animation._rts || _tinyNum)) || 0)
));
```

设计推断：GSAP 选择“每帧按需换算”而不是缓存每个节点的绝对时间，换取嵌套与变速时的正确性；代价是深树每帧递归，需要 `_dirty`、`_tDur` 缓存兜底。这不是作者原话，而是从实现与注释推出的取舍。

### 机制：插件协议与属性分派

读图目标：看清 `registerPlugin` 如何把配置对象变成 `_plugins` 里的构造器，并在首次渲染时被 Tween 实例化。

```mermaid
sequenceDiagram
  accTitle: 插件从注册到首次渲染的协议
  participant App as 业务代码
  participant G as gsap
  participant P as 插件表
  participant W as Tween
  participant X as 插件实例
  App->>G: registerPlugin 插件
  G->>P: 包装并登记
  App->>W: 创建属性动画
  W->>P: 按属性名查找
  P-->>W: 返回构造器
  W->>X: 实例化并 init
  X-->>W: 提供 render
  W->>X: 每帧 render 比例
```

插件协议只有三个关键点：`registerPlugin` 把配置对象包装成构造器并写入 `_plugins`；Tween 初始化时用属性名查表；`init` 返回非 `false` 时，核心把 `plugin.render` 包成 `PropTween` 并挂到 `_pt` 链表。

插件可以声明 `targetTest` 成为 harness，用来选择 `GSCache.get/set`；`rawVars` 决定是否预处理函数值；`priority` 决定在链表中的渲染顺序。CSSPlugin 用 `priority:-1` 的 transform PropTween 保证所有分量先更新、最终字符串最后合成。

源码证据：`src/gsap-core.js` 的 `_createPlugin`。它把配置对象的静态方法和实例方法拆到构造器与原型上，再登记到 `_plugins`。代码为节选，省略部分默认字段；注释为讲解补充。

```js
_createPlugin = config => {
  if (!config) return;
  config = (!config.name && config.default) || config;
  if (_windowExists() || config.headless) {
    let name = config.name,
        isFunc = _isFunction(config),
        Plugin = (name && !isFunc && config.init) ? function () { this._props = []; } : config,
        instanceDefaults = {init: _emptyFunc, render: _renderPropTweens, add: _addPropTween, kill: _killPropTweensOf, modifier: _addPluginModifier, rawVars: 0},
        statics = {targetTest: 0, get: 0, getSetter: _getSetter, aliases: {}, register: 0};
    _wake();
    if (config !== Plugin) {
      if (_plugins[name]) return; // 同名插件只注册一次
      _setDefaults(Plugin, _setDefaults(_copyExcluding(config, instanceDefaults), statics));
      _merge(Plugin.prototype, _merge(instanceDefaults, _copyExcluding(config, statics)));
      _plugins[(Plugin.prop = name)] = Plugin;
      if (config.targetTest) {
        _harnessPlugins.push(Plugin);
        _reservedProps[name] = 1;
      }
      name = (name === "css" ? "CSS" : name.charAt(0).toUpperCase() + name.substr(1)) + "Plugin";
    }
    _addGlobal(name, Plugin);
    config.register && config.register(gsap, Plugin, PropTween);
  } else {
    _registerPluginQueue.push(config); // 无 window 时延后初始化
  }
};
```

设计推断：这套协议把“属性名到渲染器”的解析放在运行时，核心不需要知道 CSS、SVG、Pixi 的类型；代价是插件必须先注册，且属性名冲突要靠 `_plugins` 与 `_reservedProps` 协调。

### 机制：ScrollTrigger 的事务式刷新

读图目标：看清 refresh 为什么必须先撤销 pin，再测量，再恢复。

```mermaid
sequenceDiagram
  accTitle: 刷新期间如何撤销并恢复固定元素
  participant R as refresh
  participant S as ScrollTrigger
  participant P as pin 元素
  participant A as 动画
  participant D as DOM
  R->>S: 进入刷新
  S->>S: 暂停 scrub
  S->>P: 撤销固定与间距
  S->>D: 读取自然流位置
  S->>S: 重算 start 与 end
  S->>P: 恢复固定状态
  S->>A: 按新进度渲染
  Note over S,D: 测量期间 DOM 必须处于自然流
```

`refresh()` 不是“重新算一下 start/end”，而是一个事务：记录滚动位置、暂停 scrub、撤销 pin 与 spacer、在自然流中测量、恢复 pin、用新进度渲染。==测量期间 DOM 必须处于自然流==。`_refreshAll` 还会先对所有 trigger 调 `_revertAll()`，再逐个 `refresh()`，最后统一 `_updateAll(2)`。

`refresh()` 与 `update()` 的职责边界是：前者改变 `start/end/change`，后者只消费它们。`refresh` 内部如果发现 `_refreshing` 或 disabled，会直接返回；pin 加 soft refresh 在滚动中会延迟到 `scrollEnd`。这些早退避免了重入测量和 pin 状态互相污染。

源码证据：`src/ScrollTrigger.js` 的 `self.refresh`（简化示意）。代码省略 start/end 的具体测量与 pin 状态复制，只保留重入保护、滚动中延迟刷新与恢复顺序；注释为讲解补充。

```js
self.refresh = (soft, force, position, pinOffset) => {
  if ((_refreshing || !self.enabled) && !force) return; // 防止重入
  if (pin && soft && _lastScrollTime) {
    _addListener(ScrollTrigger, "scrollEnd", _softRefresh); // 滚动中延迟刷新
    return;
  }
  !_refreshingAll && onRefreshInit && onRefreshInit(self);
  _refreshing = self;
  scrubTween && scrubTween.pause();
  // 节选：此处撤销 pin，在自然流中测量 start/end，再恢复 pin
  self.start = start;
  self.end = end;
  self.revert(false, true); // 恢复 pin 状态
  lastRefresh = _getTime();
};
```

设计推断：这种事务式设计把“布局测量”与“滚动响应”解耦；代价是 refresh 昂贵、必须批处理，且要求调用方在 DOM 变化后显式触发。

## 实践建议与设计启示

把 GSAP 的边界迁移到自己的项目时，先决定哪些状态必须单点拥有，哪些变化必须事务化。下面的接入图、最小代码和迁移表给出一个可复现的起点。

### 最小接入与运行边界

读图目标：看清源码、打包产物与浏览器运行时之间的边界。

```mermaid
flowchart TD
  accTitle: 从源码到浏览器页面的接入边界
  subgraph Build[构建时]
    A[src/index.js]:::core --> B[打包器]:::core
    B --> C[(esm 或 dist)]:::store
  end
  subgraph Browser[浏览器主线程]
    D[gsap 实例]:::core --> E[CSS 插件]:::core
    E --> F[(DOM 样式)]:::store
  end
  G[CDN 或 npm]:::external --> C
  C --> D
```

源码经打包器生成 `esm` 或 `dist`，浏览器加载后创建 `gsap` 实例；`src/index.js` 默认注册 CSSPlugin，其他插件需要显式 `registerPlugin`。GSAP 本身没有外部服务，唯一的外部依赖是浏览器 DOM；CDN 只是分发路径。

最小可运行接入：`npm install gsap` 后，在入口文件注册插件，再创建动画。`gsap.set` 先给卡片一个起始状态，`scrollTrigger` 把时间线进度交给滚动。注释为讲解补充。

```js
import gsap from "gsap";
import ScrollTrigger from "gsap/ScrollTrigger";
import Flip from "gsap/Flip";

gsap.registerPlugin(ScrollTrigger, Flip);

const cards = gsap.utils.toArray(".card");
gsap.set(cards, { opacity: 0, y: 24 });

gsap.to(cards, {
  opacity: 1,
  y: 0,
  stagger: 0.08,
  scrollTrigger: {
    trigger: ".cards",
    start: "top 80%",
    end: "bottom 20%",
    scrub: true,
  },
});
```

### 选型：先问三个问题

读图目标：先排除不需要 GSAP 的场景，再决定用核心还是插件。

```mermaid
flowchart TD
  accTitle: 何时选择 GSAP 及其插件
  A([动画需求]):::entry --> B{需要时间轴编排}:::core
  B -->|是| C[GSAP 核心]:::ok
  B -->|否| D{需要滚动驱动}:::core
  D -->|是| E[ScrollTrigger]:::ok
  D -->|否| F{需要布局重排}:::core
  F -->|是| G[Flip]:::ok
  F -->|否| H[CSS 过渡]:::warn
```

如果只需要一次性 CSS 过渡，原生 CSS transition/animation 更简单；需要精确时间轴、暂停、反转、变速，或需要滚动驱动、布局重排，再引入 GSAP。`ScrollTrigger` 和 `Flip` 是独立插件，不应在只做基础补间时一起打包。

### 排障：先看症状，再查边界

读图目标：从控制台警告、滚动偏移、pin 跳动和 SPA 返回异常四条症状进入检查。

```mermaid
flowchart TD
  accTitle: 动画异常的排查路径
  A([动画异常]):::entry --> B{控制台有警告}:::core
  B -->|有| C[检查插件注册]:::warn
  B -->|无| D{滚动位置偏移}:::core
  D -->|是| E[布局变化后刷新]:::warn
  D -->|否| F{固定元素跳动}:::core
  F -->|是| G[检查固定顺序]:::warn
  F -->|否| H[检查 SPA 清理]:::warn
```

控制台出现 `Missing plugin` 先查注册顺序；滚动位置在内容变化后偏移，先查是否调用 `refresh()`；固定元素跳动，先查 pin 与 refresh 的先后以及 `scroll-behavior:smooth`；SPA 返回异常，先查组件卸载时是否 `kill` 或 `revert` 上下文。

| 可观察症状 | 优先检查 | 期望结果 |
| --- | --- | --- |
| `Missing plugin?` 警告 | 插件是否在创建动画前 `registerPlugin` | 警告消失，滚动绑定生效 |
| 内容变化后区间错位 | 是否调用 `ScrollTrigger.refresh()` | `start/end` 更新，pin 不残留旧偏移 |
| pin 切换时闪烁 | 是否在滚动中触发了软刷新、是否用了 `scroll-behavior:smooth` | 刷新延迟到 `scrollEnd`，测量时滚动位置为 0 |
| SPA 返回后动画叠加 | 组件卸载是否 `context.revert()` 或 `kill()` | 旧 Tween 与 ScrollTrigger 被清理 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 所有动画共享一个 Ticker | 单一时间源，统一暂停、变速、卡顿处理 | 把 `now()` 做成可注入依赖，测试中手动步进 | 模拟长卡顿后，所有动画仍按同一比例推进 |
| 插件按属性名登记，Tween 首次渲染时解析 | 核心不依赖具体目标类型，扩展点显式注册 | 改成强类型插件接口或注册表，明确生命周期 | 未注册插件应产生可观察错误，其他属性不受影响 |
| CSSPlugin 用缓存和优先级合成 transform | 目标状态由单一所有者维护，写入走同一缓存 | 换到 WebGL、Canvas 或原生视图时，缓存键和写入器要重设计 | 同时修改两个分量后回滚，状态完整恢复 |
| ScrollTrigger 用 revert-measure-restore 刷新 | 任何会改变布局的操作都先回到自然流再测量 | 虚拟列表、ResizeObserver、异步字体要合并刷新时机 | 在 pin 后插入内容并刷新，区间与 spacer 高度同步更新 |
| Flip 先快照再反演 | 先测量旧状态，再让浏览器布局到新状态 | 用框架 key 或稳定 id 替代 DOM 顺序，处理中断与进入/离开 | 中断中的 Flip 再次 `getState`，旧动画先完成 |

### 工程实践清单

- 用一个时钟驱动所有动画；把时钟注入测试，不要依赖真实 `Date.now()`。
- 插件在创建动画前注册；失败要打印明确警告，不要静默跳过。
- 布局测量前先撤销 pin 或 transform，测量后再恢复；不要在滚动中重入刷新。
- 快照使用稳定 id；DOM 变化后不要补拍旧状态，先完成或取消进行中的 Flip。
- 每个框架作用域绑定一个 `gsap.context()`；卸载时调用 `revert()`，避免旧动画在 SPA 中叠加。

## 参考来源

### 相关高星 GitHub 仓库

- [motiondivision/motion](https://github.com/motiondivision/motion)：现代 React/JavaScript 动画库，可对照其声明式 API 与 GSAP 的命令式时间轴。
- [pmndrs/react-spring](https://github.com/pmndrs/react-spring)：弹簧物理驱动的动画库，可对照“时间驱动”与“物理驱动”的取舍。
- [darkroomengineering/lenis](https://github.com/darkroomengineering/lenis)：平滑滚动库，其 README 给出了与 `ScrollTrigger.update` 同帧同步的接入方式。

### 相关深度文章与官方资料

- [GSAP gsap.ticker 文档](https://gsap.com/docs/v3/GSAP/gsap.ticker/)：解释单一时钟、卡顿平滑、帧率限制与休眠边界。
- [GSAP gsap.registerPlugin() 文档](https://gsap.com/docs/v3/GSAP/gsap.registerPlugin\(\)/)：解释插件注册、tree shaking 与“插件是什么”。
- [ScrollTrigger.refresh 文档](https://gsap.com/docs/v3/Plugins/ScrollTrigger/static.refresh\(\)/)：解释刷新步骤，以及 `refresh()` 与 `update()` 的职责差异。
- [Flip.getState 文档](https://gsap.com/docs/v3/Plugins/Flip/static.getState\(\)/)：解释状态捕获、进行中的 Flip 如何被完成，以及 `simple` 的适用边界。
- [ScrollTrigger tips & mistakes](https://gsap.com/resources/st-mistakes/)：解释 pin 顺序、动态内容刷新、SPA 清理与 `scroll-behavior` 的排障。
- [FLIP Your Animations](https://aerotwist.com/blog/flip-your-animations/)：解释 FLIP 的 First/Last/Invert/Play 原理与 100ms 响应窗口。
