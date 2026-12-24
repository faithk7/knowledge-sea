---
slug: chartjs-canvas-render-pipeline
title: Chart.js 源码导读：Canvas 图表库的布局、缩放与插件流水线
summary: 以一张双轴订单看板为线索，拆解 Chart.js 4.6 的 Chart 主循环、DatasetController 数据同步、Scale 与布局求解、插件和动画链路。
topics:
- open-source
tags:
- architecture
- canvas
- chart
- graph
- html5
language: zh
status: published
access: free
published_at: 2026-12-24T02:47:06Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/chartjs/chart.js
  references: []
  generated_at: 2026-12-24T03:21:38.723Z
---

## 核心结论

- Chart.js 4.6.4 的核心是一条**单线程、依赖排序的更新流水线**：控制器与解析 → 布局与比例尺 → 元素像素与动画 → 渲染。
- 四个边界最关键：`DatasetController` 拥有数据语义，`Scale` 同时是布局盒子与像素映射，`Layouts` 独占 `chartArea` 写入权，`PluginService` 负责可取消的扩展钩子。
- 动画不阻塞更新：`Animations` 只把目标值写入元素，`Animator` 用共享 rAF 循环逐帧推进并触发 `chart.draw()`。
- 可复用的不是 Canvas 绘制代码，而是**状态所有权清晰 + 批处理同步 + 可取消钩子 + 集中式帧调度**。代价是插件异常不隔离、更新不可中断、自定义布局盒必须保证测量稳定。

## 背景

Chart.js 是运行在 Canvas 2D 上的图表库，本文基线为 4.6.4（commit `abc0d4e`）。它把图表类型、坐标轴、元素和插件拆成可注册单元，适合观察一个中等规模前端运行时如何组织更新与绘制。

本文不按目录逐文件走读，而是围绕一张订单看板，沿着 `new Chart(...)`、`update()`、`render()`、事件和 resize 五条线索取证。除源码外，只引用本轮核验过的官方文档与生态仓库。

材料未使用 DeepWiki 仓库上下文；未在源码或文档中出现的行为不作推断，无法确认处标注为材料未说明。下面先建立系统边界，再把组件放回真实更新链路，最后提炼可迁移的设计；图中名称均沿用源码符号。

## 深入分析

以下四节从系统边界走到具体组件、接口与运行链路，再归纳影响行为的机制与取舍。

| 分析维度 | 要回答的问题 | 对应章节 |
| --- | --- | --- |
| 边界与职责 | 谁拥有数据语义、值域、几何与帧？ | 系统全景、核心组件逐一拆解 |
| 接口与契约 | 哪些约束由类型保证，哪些只能靠运行时？ | 接口与实现 |
| 运行链路 | 一次更新、一帧动画、一次悬停和一次 resize 如何走完？ | 核心运行链路 |
| 机制与取舍 | 为什么迭代 fit 与数据批处理是必要复杂度？ | 关键机制与设计取舍 |

## 系统全景

读图目标：把 7 天订单看板放回浏览器，确认组件边界与调用方向。

```mermaid
flowchart TD
  accTitle: 订单看板在浏览器内的组件边界
  subgraph Browser[浏览器主线程]
    subgraph Host[宿主页面]
      DOM[DOM 平台]:::entry
      Canvas[(Canvas 2D)]:::store
    end
    subgraph Runtime[核心运行时]
      Chart[Chart 主循环]:::core
      DS[数据控制器]:::core
      Scale[比例尺]:::core
      Layout[布局服务]:::core
    end
    subgraph Ext[扩展与呈现]
      Plugins[插件服务]:::core
      Anim[动画调度器]:::async
    end
    DOM -->|事件| Chart
    Chart -->|更新与绘制| DS
    Chart -->|构建与布局| Scale
    Chart -->|盒布局| Layout
    Chart -->|钩子| Plugins
    DS <-->|值域与像素| Scale
    Layout -->|更新比例尺| Scale
    Anim -->|帧回调| Chart
    Chart -->|提交帧| Canvas
  end
```

假设要做一个 7 天订单看板：自然流量与付费流量用堆叠柱共用左轴，转化率折线走右轴；容器从 1200px 缩到 720px；每 5 秒向订单数组 `push` 一个点；鼠标悬停触发 tooltip；点击图例隐藏任一数据集。

这张图把订单看板放在浏览器主线程内：没有服务端图表进程，也没有外部存储，`Canvas 2D` 是唯一的结果落点。`Chart` 是总调度者，`DatasetController` 与 `Scale` 之间存在双向依赖——控制器需要比例尺把值变成像素，比例尺又需要控制器提供数据范围。

| 子系统 | 核心组件 | 主要功能 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 核心运行时 | `Chart` 与 `Config` | 生命周期、选项解析、更新编排、渲染与事件分发 | 用户、`DOM 平台` | `config`/`data` → 渲染结果、`chartArea`、事件 | `_options`、`_metasets`、`boxes`、`_active`、`_hiddenIndices` | `src/core/core.controller.js` 的 `Chart`；`src/core/core.config.js` 的 `Config` |
| 数据层 | `DatasetController` 与控制器族 | 数据同步、解析、范围计算、元素更新与绘制 | `Chart`、具体控制器 | dataset + scales → `meta.data`、`_parsed` | `meta`、`_cachedMeta`、`chart._stacks` | `src/core/core.datasetController.js`；`src/controllers/` |
| 几何层 | `Scale` 比例尺族 | 值域、刻度、标签、尺寸测量、像素映射、轴绘制 | `Chart`、`Layouts`、控制器、`Interaction` | 数据范围 + options → `ticks`、像素 | `ticks`、`min`/`max`、`_startPixel` 等 | `src/core/core.scale.js`；`src/scales/` |
| 几何层 | `Layouts` 布局服务 | 盒子排序与堆叠、迭代 fit、提交 `chartArea`、层列表 | `Chart`、插件、比例尺 | boxes + 画布尺寸 + padding → 盒子坐标与 `chartArea` | 写 box 几何与 `chart.chartArea` | `src/core/core.layouts.ts` 的 `layouts`、`fitBoxes`、`updateDims` |
| 扩展层 | `PluginService` 与内置插件 | 插件安装、缓存失效、钩子广播、能力开关 | `Chart` | hook + args + options → `false`/`true` | `_init`、`_cache`、`_oldCache` | `src/core/core.plugins.ts`；`src/plugins/` |
| 呈现层 | `Animator` 与 `Animations` | 全局 rAF 循环、补间、完成回调、动画配置 | `Chart`、控制器 | targets + values + cfg → 每帧属性 | `_charts` Map、元素 `$animations` | `src/core/core.animator.js`、`src/core/core.animations.js`、`src/core/core.animation.ts` |
| 入口层 | `DomPlatform` 与 `Interaction` | 获取/释放上下文、DOM 事件、ResizeObserver、DPR、命中测试 | `Chart`、用户 | DOM 事件/容器尺寸 → `ChartEvent`、active items | DOM expando、observers、`_listeners`、`_active` | `src/platform/platform.dom.js`；`src/core/core.interaction.ts` |

为什么按“运行时 / 数据 / 几何 / 扩展 / 呈现 / 入口”切分，而不是把逻辑都塞进 `Chart`？因为每一层只拥有一类可变状态，合并边界会立刻制造第二写者。

| 如果合并 | 直接后果 |
| --- | --- |
| 把 `Scale` 放进 `DatasetController` | 多数据集共享轴、混合图、响应式刻度拟合都要跨控制器协调；`Layouts` 无法把轴当作普通盒子测量 |
| 把 `Layouts` 放进 `Chart` | 图例、标题等插件无法通过 `addBox` 注册盒子；递归重配逻辑会散落在主循环 |
| 把 `PluginService` 塞进 `Animator` | 插件既参与布局又参与绘制，钩子的可取消语义与帧循环生命周期耦合 |
| 把 `DomPlatform` 写死在 `Chart` 里 | 无法用 `BasicPlatform` 支持 `OffscreenCanvas`，事件绑定、DPR 观察和测试注入都难以替换 |

==这套划分的实质是让每个阶段只拥有一类状态：数据语义、值域、几何、扩展、帧。== 任意两类合并，都会出现一个组件同时掌握多个可变状态，难以解释谁在什么时候覆盖谁。全景的读图顺序是：`DOM 平台` 提供事件与尺寸，`Chart` 按依赖调用各服务，最终把一帧提交给 `Canvas 2D`。

## 核心组件逐一拆解

下面按三个子系统展开。每个组件先给读图目标与图，再解释数据流和状态归属，然后给出已核验的源码片段与用法表；组件末尾和子系统末尾各有一个「设计与实践」小结。

### 子系统 A：核心运行时

#### A1 `Chart` 与 `Config`

读图目标：一次 `update()` 如何在不依赖调用方排序的情况下，把配置、数据、布局和动画串起来。

```mermaid
flowchart TD
  accTitle: Chart.update 的依赖顺序
  A([update 入口]):::entry --> B[解析配置与比例尺]:::core
  B --> C{beforeUpdate}:::core
  C -->|中止| X([本次更新结束]):::danger
  C -->|继续| D[构建控制器与解析数据]:::core
  D --> E[[布局更新比例尺]]:::core
  E --> F[更新元素像素与动画]:::core
  F --> G([提交渲染]):::ok
```

`Chart` 是唯一的总调度者：`update(mode)` 的可选 `mode` 只影响数据集更新方式，阶段顺序仍由内部固化；插件只能观察，或在 cancelable 钩子上返回 false，不能重排依赖。比例尺实例在 `beforeUpdate` 前已建好，但刻度生成发生在 `Layouts` 调用 `Scale.update` 时。

数据在 `buildOrUpdateElements` 中完成解析，随后 `Layouts` 才能向比例尺要范围；元素像素在布局之后才写入，因此 ==布局完成前任何元素坐标都不应被当作最终值==。更新没有事务回滚，阶段抛错会直接向上传播。

```js
// src/core/core.controller.js 中的 Chart.update（节选，注释为讲解补充）
update(mode) {
  this.config.update(); // 清空选项缓存，下一次读取重新解析 scope
  const options = this._options = this.config.createResolver(
    this.config.chartOptionScopes(), this.getContext()
  );
  this._updateScales(); // 先创建比例尺并注册为布局盒子
  this._plugins.invalidate();
  if (this.notifyPlugins('beforeUpdate', {mode, cancelable: true}) === false) {
    return; // 取消本次更新，后续 afterUpdate 与 render 都不会执行
  }
  const newControllers = this.buildOrUpdateControllers();
  for (let i = 0; i < this.data.datasets.length; i++) {
    const {controller} = this.getDatasetMeta(i);
    const reset = !this._animationsDisabled && newControllers.indexOf(controller) === -1;
    controller.buildOrUpdateElements(reset); // 数据解析与元素同步
  }
  this._updateLayout(this._minPadding); // 在这里调用 Scale.update、生成 ticks 并 fit
  this._updateDatasets(mode); // 写入元素像素与动画目标值
  this.notifyPlugins('afterUpdate', {mode});
  this.render(); // 有动画则交给 Animator，否则同步 draw
}
```

片段省略了 `_checkEventBindings`、`_updateHiddenIndices`、`beforeElementsUpdate`、`minPadding`、新控制器 reset、`_layers.sort` 与 `_replayActive`。

读图目标：选项缓存何时失效，为什么必须在每次更新开头清空。

```mermaid
flowchart LR
  accTitle: 选项解析何时失效
  A[/用户配置或 defaults/]:::entry --> B[Config.update 清空缓存]:::core
  B --> C[createResolver 惰性读取]:::core
  C --> D[比例尺与插件取新值]:::ok
```

`Chart.update` 的另一个关键点是选项缓存：`Config.update()` 先清空 resolver 与 scope 缓存，否则下一次绘制仍会读到旧配置。`options` 不是深拷贝，而是 `createResolver()` 包装 scope 列表得到的惰性代理，下一次读取时重新跟随用户配置与 defaults。

```js
// src/core/core.config.js 中的 Config.update（节选，注释为讲解补充）
update() {
  const config = this._config;
  this.clearCache(); // 旧 resolver 不能跨 update 复用
  this._scaleSources = initOptions(config, this._scaleRecords);
  this._derived = undefined; // 下次读取 options.scales 时再派生
}
```

| 主要用法 | 触发条件 | 调用入口 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- | --- |
| 首次创建 | 页面拿到 canvas | `new Chart(canvas, config)` | canvas + 完整配置 | 获取上下文；`_initialize()`；已挂载时立即 `update()` |
| 数据或选项更新 | 数据变更、options 替换 | `chart.update(mode)` | 可选动画 mode | 重新解析选项、同步数据、布局、更新元素、渲染 |
| 容器缩放 | `ResizeObserver` 或手动调用 | `chart.resize(width, height)` | 宽高或容器实际尺寸 | 更新 canvas 像素尺寸、DPR、`chartArea`；动画中会暂存待处理尺寸 |
| 销毁与复用 | 组件卸载 | `chart.destroy()` | 无 | 停止动画、释放上下文、从 `Chart.instances` 删除，canvas 才可再次使用 |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 一个编排器固化依赖顺序，具体工作委托给可替换的控制器、比例尺、布局和插件服务。 |
| 必须保持的不变量 | `config.update()` 先于 resolver 重建；解析先于布局；布局先于元素像素写入；cancelable 钩子返回 false 后不得执行对应 after 钩子与渲染。 |
| 防住的故障 | 未注册 controller/scale 在构建阶段抛出明确错误；同一 canvas 重复建图直接拒绝；上下文获取失败时记录错误并提前返回。 |
| 可迁移实践 | 适用：多阶段同步流水线、需要插件观察点；代价：没有事务回滚，插件异常会中断；更简单替代：单函数 render；最小契约：固定阶段顺序、单一 `chartArea` 写者、可取消的 before 钩子；边界测试：注册 `beforeUpdate` 返回 false 的插件，断言 `afterUpdate` 与 `draw` 均未触发，修复后再次 `update` 可恢复。 |

#### A2 `DatasetController` 与控制器族

读图目标：一次数组变更怎样被排队、解析，最后映射成元素，同时尽量保留已有元素身份。

```mermaid
flowchart TD
  accTitle: 数据变更如何批处理成元素
  A([数组变更后 update]):::entry --> C[[_resyncElements]]:::core
  C --> D[重放同步队列]:::core
  D --> E[解析旧数据与新数据]:::core
  E --> F{长度差}:::core
  F -->|新增| G[插入并 reset]:::ok
  F -->|删除| H[移除并清栈]:::warn
  F -->|不变| I[复用原元素]:::warn
```

`DatasetController` 负责把用户数据变成 `meta._parsed` 与 `meta.data`，并实现 `parse`、`getMinMax`、`updateElements`、`draw` 等扩展点。它不拥有比例尺和画布，只通过 `meta.iScale`/`vScale` 取值与映射。

数组监听器只把结构操作记入 `_syncList`，下一次 `update()` 的 `_resyncElements` 先重放操作，再解析旧区间并补齐或删除元素。`meta._parsed` 与 `meta.data` 由控制器写入，跨数据集的堆叠表 `chart._stacks` 由 `updateStacks` 维护。

```js
// src/core/core.datasetController.js 中的 _resyncElements（节选，注释为讲解补充）
_resyncElements(resetNewElements) {
  const data = this._data;
  const elements = this._cachedMeta.data;
  const newElements = this._newElements = [];
  for (const [method, arg1, arg2] of this._syncList) {
    this[method](arg1, arg2); // 先重放全部结构修改，保证顺序与用户操作一致
  }
  this._syncList = [];
  this._newElements = undefined;
  const numMeta = elements.length;
  const numData = data.length;
  const count = Math.min(numData, numMeta);
  if (count) {
    this.parse(0, count); // 直接赋值索引无法被监听，所以旧区间也要重解析
  }
  if (numData > numMeta) {
    this._insertElements(numMeta, numData - numMeta, resetNewElements);
  } else if (numData < numMeta) {
    this._removeElements(numData, numMeta - numData);
  }
  this._resetElements(newElements); // 新元素等到整批解析后再 reset
}
```

读图目标：数据解析如何按输入形状分派，以及 `parsing: false` 走哪条捷径。

```mermaid
flowchart TD
  accTitle: 数据解析走哪条路径
  A[/dataset.data/]:::entry --> B{parsing 为 false}:::core
  B -->|是| C[直接使用内部格式]:::ok
  B -->|否| D{首项类型}:::core
  D -->|二维数组| E[parseArrayData]:::core
  D -->|对象| F[parseObjectData]:::core
  D -->|原始值| G[parsePrimitiveData]:::core
```

`parse` 根据数据形状选择路径，`parsing: false` 则直接把内部格式当作已解析数据。解析结果还会被比例尺的 `getMinMax` 读取，因此数据控制器与比例尺之间是双向依赖，而不是单向调用。

```js
// src/core/core.datasetController.js 中的 parse 分派（节选，注释为讲解补充）
if (this._parsing === false) {
  meta._parsed = data; // 用户承诺已排序且符合内部格式
  meta._sorted = true;
  parsed = data;
} else {
  if (isArray(data[start])) {
    parsed = this.parseArrayData(meta, data, start, count);
  } else if (isObject(data[start])) {
    parsed = this.parseObjectData(meta, data, start, count);
  } else {
    parsed = this.parsePrimitiveData(meta, data, start, count);
  }
  const _parsed = meta._parsed;
  if (_parsed.length < start + count) {
    _parsed.length = start + count; // 一次扩容，避免逐项赋值时反复增长
  }
  for (i = 0; i < count; ++i) {
    _parsed[i + start] = cur = parsed[i];
    // 只有整段有序时 _sorted 才保持为真，交互二分查找依赖该标记
  }
}
```

| 数据形态 | 解析入口 | 使用的轴 | 结果与约束 |
| --- | --- | --- | --- |
| 原始值数组 + labels | `parsePrimitiveData` | 索引轴取 labels，值轴取数据 | 横轴标签只负责索引，不能替代数值轴解析 |
| 二维数组 | `parseArrayData` | `xScale`/`yScale` | 第一项给 x，第二项给 y；空值用 `null` |
| 对象数组 | `parseObjectData` | `_parsing.xAxisKey`/`yAxisKey` | 支持嵌套键与转义点号；雷达图仍需 labels |
| 已解析内部格式 | `parsing: false` | 直接读取轴属性 | 数据必须有序；否则交互的二分查找与范围计算会失真 |
| 结构变更 | 数组监听器 → `_syncList` | 控制器内部 | 保留未变元素；新增元素延迟 reset 以参与动画 |

不同图表类型复用同一套基类，只覆盖与几何相关的步骤：

| 控制器 | 复用的基类职责 | 自己负责的几何与状态 | 关键入口 |
| --- | --- | --- | --- |
| `LineController` | 元素同步、解析、样式解析、动画解析 | 线元素与点元素、可见区间、`spanGaps` 与分段 | `src/controllers/controller.line.js` 的 `update`、`updateElements` |
| `BarController` | 同上 | 堆叠布局、`ruler`、baseline/head、圆角与边框跳过 | `src/controllers/controller.bar.ts` 的 `_getRuler`、`_calculateBarValuePixels`、`updateElements` |
| `DoughnutController` | 同上 | 单比例尺、总量、扇区角度与环权重 | `src/controllers/controller.doughnut.js` 的 `parse`、`updateElements` |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 基类管理数据生命周期与元素同步，子类只负责“这组数据如何变成几何”。 |
| 必须保持的不变量 | `_syncList` 必须按用户操作顺序重放；`_newElements` 必须等整批解析后再 reset；`_parsed` 与 `meta.data` 的长度和索引必须一致。 |
| 防住的故障 | 数组 `splice` 后旧元素索引错位；直接替换数据数组后残留旧监听器；多步修改时新元素在解析前被错误 reset。 |
| 可迁移实践 | 适用：可编辑列表、时间序列、拖拽画布等需要保留元素身份的场景；代价：队列与新旧元素追踪增加复杂度；更简单替代：每次重建元素，代价是丢失动画和焦点；最小契约：结构操作有序、解析后统一 reset、数组替换时解绑旧监听；边界测试：`data.length = 2; data.splice(1, 0, inserted); update('none')`，断言首尾元素仍是原对象、中间插入新元素且 `_parsed` 与数据等长。 |

#### 子系统 A 的「设计与实践」

| 分工 | 共同保证 | 取舍与迁移 |
| --- | --- | --- |
| `Chart` 负责顺序与总状态，`Config` 负责选项解析；`DatasetController` 负责数据语义与元素 | 任何一次更新都先有可解析数据，再有可测量布局，最后才有元素像素与渲染 | 这套“编排器 + 场景控制器”适合多类型共存；若只有单一图表类型，可用一个函数替代多层分派，但要保留固定阶段顺序与可释放资源。 |
| 控制器族通过继承复用数据生命周期，只覆盖几何 | 新图表类型可以共享解析、样式、动画和堆叠能力，同时保持 Canvas 绘制自由 | 当几何差异大于共性时，继承会变成“覆盖基类一半方法”；更简单替代是组合一个 `parse` 函数和一个 `draw` 函数；最小契约是元素数组、解析结果和绘制入口。 |
| 可迁移实践 | 适用：需要保留元素身份、按阶段扩展的编辑器或数据看板；代价：多层分派与状态缓存增加调试成本 | 更简单替代：单函数“数据 → 几何 → 绘制”；最小契约：固定阶段顺序、`before*` 可取消、控制器独占解析与元素；边界测试：注册 `beforeUpdate` 返回 false 的插件后更新，断言未绘制；移除插件再更新，断言布局与绘制恢复。 |

### 子系统 B：几何求解

#### B1 `Scale` 比例尺族

读图目标：`Scale.update` 如何把数据范围变成刻度、标签尺寸和最终的像素映射。

```mermaid
flowchart TD
  accTitle: Scale.update 从数据范围到像素
  A([Scale.update]):::entry --> B[清空刻度缓存]:::core
  B --> C{范围已缓存}:::core
  C -->|否| D[计算数据范围]:::core
  C -->|是| E[生成刻度]:::core
  D --> E
  E --> F[生成标签与旋转]:::core
  F --> G[自动跳过与测量]:::core
  G --> H([写入像素映射]):::ok
```

`Scale` 把数据值映射成像素，同时作为布局盒子测量宽高；它解决共享轴与响应式刻度拟合，但不解析数据，也不拥有元素。`update` 由 `fitBoxes` 调用，依次算范围、生成 ticks、转换标签、旋转、autoSkip、fit，最后由 `configure()` 设置像素区间。

数据范围只在 `beforeLayout` 重置的 `_dataLimitsCached` 之后计算一次，避免同一轮布局中反复遍历数据集；`ticks` 在 `update` 结束后被视作只读，绘制、交互和控制器都通过 `getPixelForValue`/`getValueForPixel` 读写映射。

```js
// src/core/core.scale.js 中的 Scale.update（节选，注释为讲解补充）
update(maxWidth, maxHeight, margins) {
  const {beginAtZero, grace, ticks: tickOpts} = this.options;
  this.beforeUpdate();
  this.maxWidth = maxWidth;
  this.maxHeight = maxHeight;
  this._margins = margins = Object.assign({left: 0, top: 0, right: 0, bottom: 0}, margins);
  this.ticks = null;
  this._labelSizes = null;
  this._gridLineItems = null;
  this._labelItems = null;
  this.beforeSetDimensions();
  this.setDimensions();
  this.afterSetDimensions();
  if (!this._dataLimitsCached) {
    this.beforeDataLimits();
    this.determineDataLimits();
    this.afterDataLimits();
    const range = _addGrace(this, grace, beginAtZero);
    const {minDefined, maxDefined} = this.getUserBounds();
    this._range = {min: minDefined ? this.min : range.min, max: maxDefined ? this.max : range.max};
    this._dataLimitsCached = true; // 本轮布局只算一次，避免重复扫描数据集
  }
  this.beforeBuildTicks();
  this.ticks = this.buildTicks() || [];
  this.afterBuildTicks();
  this._convertTicksToLabels(this.ticks);
  this.configure();
  this.calculateLabelRotation();
  if (tickOpts.display && (tickOpts.autoSkip || tickOpts.source === 'auto')) {
    this.ticks = autoSkip(this, this.ticks); // 跳过重叠标签并返回新数组
  }
  this.fit(); // 此时才根据标签和旋转算出盒子厚度
}
```

片段省略了采样、`afterAutoSkip`、`beforeFit`/`afterFit` 与缓存重置，完整实现见 `core.scale.js`。

读图目标：哪些能力由基类共享，哪些由具体比例尺覆盖。

```mermaid
classDiagram
  accTitle: 比例尺族的继承关系
  class Scale {
    +parse(raw, index)
    +determineDataLimits()
    +buildTicks()
    +fit()
  }
  class CategoryScale
  class LinearScale
  class LogarithmicScale
  class TimeScale
  class RadialLinearScale
  Scale <|-- CategoryScale
  Scale <|-- LinearScale
  Scale <|-- LogarithmicScale
  Scale <|-- TimeScale
  Scale <|-- RadialLinearScale
```

比例尺族只在 `parse`/`determineDataLimits`/`buildTicks` 上分叉；`fit`、像素映射、网格和标签绘制由基类共享。图中五条继承线对应 `src/scales/` 的分类、线性、对数、时间与径向比例尺，共享实现来自 `core.scale.js`。

| 类型 | `parse` 的输入 | 值域与刻度 | 典型用途 |
| --- | --- | --- | --- |
| `CategoryScale` | 字符串、数字或数组标签 | 映射为 `0..n-1` 的索引；`offset` 控制半格偏移 | 离散分类轴、柱状图分类 |
| `LinearScale` | 数字或可转数值的字符串 | `generateTicks` 生成“好看”的步长与边界 | 连续数值、双轴 |
| `LogarithmicScale` | 正数 | 对数空间，按数量级生成刻度 | 跨数量级数据 |
| `TimeScale`/`TimeSeriesScale` | 日期适配器解析后的时间值 | 按时间单位与间隔生成刻度 | 时间序列、不规则时间点 |
| `RadialLinearScale` | 距离与角度 | 径向距离映射，角度用于极区图 | 雷达图、极区图 |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 把“值域 + 刻度 + 盒尺寸 + 像素映射”集中在一个可替换对象中，控制器只依赖映射接口。 |
| 必须保持的不变量 | `beforeLayout` 必须重置范围缓存；`ticks` 生成后到 fit 结束前不得被外部改写；`getPixelForValue` 与 `getValueForPixel` 必须互逆。 |
| 防住的故障 | 布局重配时重复扫描数据造成抖动；自定义 scale 忘记调用 `fit` 导致厚度为 0；交互命中测试与绘制使用不同映射。 |
| 可迁移实践 | 适用：地图坐标、时间轴、对数轴、甘特图刻度；代价：每类 scale 都要实现范围与格式；更简单替代：固定线性映射；最小契约：解析、范围、刻度、像素互逆、盒子测量；边界测试：同一数据在 1200px 与 720px 宽度下各更新一次，断言 `getPixelForValue` 往返误差小于 1px，且刻度标签不重叠或按 `autoSkip` 减少。 |

#### B2 `Layouts` 布局服务

读图目标：多个轴、图例、标题和 `fullSize` 盒子如何反复测量，最终得到唯一的 `chartArea`。

```mermaid
flowchart TD
  accTitle: Layouts 如何求解盒子与区域
  A([layout.update]):::entry --> B[收集并排序盒子]:::core
  B --> C[fit 全尺寸盒子]:::core
  C --> D[fit 垂直盒子]:::core
  D --> E[fit 水平盒子]:::core
  E --> F{可用区域变化}:::core
  F -->|是| G[重配垂直盒子]:::warn
  F -->|否| H[放置并写 chartArea]:::ok
  G --> H
```

`Layouts` 是一个无全局状态的服务：它读取 `chart.boxes`，把盒子按 `position`、`weight`、`stack` 排序后反复调用 `box.update()`。比例尺、图例、标题都是盒子；布局服务只认 `LayoutItem` 结构，不关心盒子的具体类型。

`fitBoxes` 逐个调用 `box.update`，用 `updateDims` 调整区域；厚度变化时递归重配前面的非 `fullSize` 盒子，水平盒子改变高度时再 fit 一次垂直盒子。`placeBoxes` 写入坐标并提交 `chartArea`。==这条路径上 `chartArea` 的写者只有 `Layouts`。==

```ts
// src/core/core.layouts.ts 中的 fitBoxes（节选，注释为讲解补充）
function fitBoxes(boxes: LayoutBox[], chartArea: LayoutArea, params: LayoutParams, stacks: Record<string, LayoutStack>): boolean {
  const refitBoxes: LayoutBox[] = [];
  let i, ilen, layout, box, refit, changed;
  for (i = 0, ilen = boxes.length, refit = 0; i < ilen; ++i) {
    layout = boxes[i];
    box = layout.box;
    box.update(
      layout.width || chartArea.w,
      layout.height || chartArea.h,
      getMargins(layout.horizontal, chartArea)
    );
    const {same, other} = updateDims(chartArea, params, layout, stacks);
    // 厚度方向变化且前面已有非全尺寸盒子：这些盒子的可用区域被改了
    refit |= same && refitBoxes.length;
    // 正交方向变化会影响另一组盒子，由调用方决定是否重配
    changed = changed || other;
    if (!box.fullSize) {
      refitBoxes.push(layout);
    }
  }
  return refit && fitBoxes(refitBoxes, chartArea, params, stacks) || changed;
}
```

::warning[源码未见递归深度上限，材料未说明是否有外部保护；自定义盒子的 update 必须在相同输入下稳定给出尺寸。]

| 盒子/用法 | 位置属性 | 如何参与布局 | 典型副作用 |
| --- | --- | --- | --- |
| 左/右 Y 轴 | `position: 'left' \| 'right'` | 进入垂直盒子栈，共享 `vBoxMaxWidth` 配额 | 决定 `chartArea.left/right` |
| 上/下 X 轴 | `position: 'top' \| 'bottom'` | 进入水平盒子栈，厚度由标签、旋转和标题决定 | 决定 `chartArea.top/bottom` |
| 图例/标题 | `fullSize: true` | 先于普通盒子 fit，按 `weight` 排序 | 占用整行或整列，不参与栈内宽度分配 |
| 径向轴 | `position: 'chartArea'` | 在 `chartArea` 确定后更新，填入整个区域 | 不改变外框，只更新自身几何 |
| 多层轴 | `stack` + `stackWeight` | 同一位置同一栈按权重分配空间 | 空间不足时所有盒子变薄，标签可能被跳过 |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 用“可测量盒子”统一轴、图例、标题和插件装饰，布局服务通过多轮 fit 解决相互依赖的尺寸。 |
| 必须保持的不变量 | `chartArea` 只能由布局服务提交；`fitBoxes` 返回前必须让被影响的盒子重测；`fullSize` 盒子不参与普通栈的递归重配。 |
| 防住的故障 | 轴标签变长后不重排导致图例越界；水平轴变高后垂直轴仍按旧高度缩放；插件直接写 `chartArea` 导致局部更新不一致。 |
| 可迁移实践 | 适用：工具栏、侧边栏、时间轴、编辑器面板等相互挤压的布局；代价：多轮测量和重配成本；更简单替代：CSS Grid/Flex 一轮布局；最小契约：盒子测量稳定、区域唯一写者、变化可标记；边界测试：构造左侧两条轴与顶部图例，宽度从 1200px 缩到 720px，断言所有盒子不重叠、`chartArea.width > 0`，且重配轮数有上界。 |

#### 子系统 B 的「设计与实践」

| 分工 | 共同保证 | 取舍与迁移 |
| --- | --- | --- |
| `Scale` 解决值域与像素，`Layouts` 解决盒子与区域 | 任何轴在绘制前既有稳定刻度，又有稳定位置；控制器拿到的映射与布局最终区域一致 | 几何求解被拆成“测量”与“放置”两个阶段，适合响应式复杂的图表；若布局只受 CSS 控制，可直接用 DOM 布局替代递归 fit，但需保留“先测量后定位”的契约。 |
| 多个盒子共享栈与权重，比例尺只通过 `update/fit` 暴露厚度 | 图例、标题、多轴可以共存，新增装饰不必修改 Chart 主循环 | 递归 fit 的代价是自定义盒子必须可预测；更简单替代是给每个盒子固定尺寸；最小契约是 `update(maxWidth, maxHeight, margins)` 与 `draw(chartArea)`。 |
| 可迁移实践 | 适用：多轴、工具栏、侧栏等尺寸相互依赖的面板；代价：多轮测量与收敛风险 | 更简单替代：CSS Grid/Flex 一轮布局；最小契约：测量函数稳定、区域唯一写者、受影响盒可重配；边界测试：宽度 1200→720 且标签变长，断言轴宽变化、`chartArea.left` 同步、盒子不重叠且 fit 轮数有上界。 |

### 子系统 C：扩展与呈现

#### C1 `PluginService` 与内置插件

读图目标：插件钩子如何在“按顺序调用”和“可取消”之间取得确定行为。

```mermaid
flowchart TD
  accTitle: 插件钩子如何按顺序短路
  A([Chart 通知 hook]):::entry --> B{首次 beforeInit}:::core
  B -->|是| C[安装并启动插件]:::core
  B -->|否| D[读取缓存描述符]:::core
  C --> D
  D --> E[逐个调用插件钩子]:::core
  E --> F{返回 false 且可取消}:::core
  F -->|是| G([立即返回 false]):::danger
  F -->|否| H([继续后续插件]):::ok
```

`PluginService` 把全局与内联插件合成有序描述符，解析每个插件的 options，并在生命周期节点广播钩子。它不参与几何计算，但图例/标题通过 `layouts.addBox` 进入布局，tooltip 在 `afterEvent` 中设置 `args.changed` 请求重绘。

```mermaid
flowchart TD
  accTitle: 插件启停如何随生命周期变化
  N0["beforeInit"]
  N1["install"]
  N2["_init"]
  N3["_descriptors"]
  N4["_cache"]
  N5["_notifyStateChanges"]
  N6["afterDestroy"]
  N7["插件"]
  N0 -->|"服务执行"| N1
  N1 -->|"建立描述符"| N2
  N2 -->|"之后首次"| N3
  N3 -->|"生成"| N4
  N4 -->|"插件集合变化时"| N5
  N5 -->|"消失插件 stop"| N7
  N5 -->|"新出现插件 start"| N7
  N6 -->|"stop 后 uninstall"| N7
  N6 -->|"清空 _init"| N2
```

`beforeInit` 时服务执行 `install` 并建立 `_init` 描述符；首次 `_descriptors` 生成 `_cache` 后，若插件集合变化，`_notifyStateChanges` 对消失的插件调用 `stop`、对新出现的插件调用 `start`。`afterDestroy` 时再依次 `stop`、`uninstall` 并清空 `_init`。

```ts
// src/core/core.plugins.ts 中的 notify 与 _notify（节选，注释为讲解补充）
notify(chart: Chart, hook: string, args?: object, filter?: filterCallback): boolean {
  if (hook === 'beforeInit') {
    this._init = this._createDescriptors(chart, true);
    this._notify(this._init, chart, 'install');
  }
  if (this._init === undefined) { // install 之前不触发业务钩子
    return undefined;
  }
  const descriptors = filter ? this._descriptors(chart).filter(filter) : this._descriptors(chart);
  const result = this._notify(descriptors, chart, hook, args);
  if (hook === 'afterDestroy') {
    this._notify(descriptors, chart, 'stop');
    this._notify(this._init, chart, 'uninstall');
    this._init = undefined; // 卸载后不再响应
  }
  return result;
}

_notify(descriptors, chart, hook, args) {
  args = args || {};
  for (const descriptor of descriptors) {
    const method = descriptor.plugin[hook];
    const params = [chart, args, descriptor.options];
    if (callCallback(method, params, descriptor.plugin) === false && args.cancelable) {
      return false; // 第一个 false 直接短路，后续插件不再调用
    }
  }
  return true;
}
```

::warning[PluginService 不捕获钩子异常，插件抛错会中断 update 或 draw；需要在插件内部自行恢复、清理或由上层隔离。]

| 主要用法 | 入口 | 行为与边界 |
| --- | --- | --- |
| 全局插件 | `Chart.register(plugin)` | 进入注册表并失效所有活跃图表的插件缓存；插件对所有图生效 |
| 内联插件 | `plugins: [plugin]` | 只对当前图表生效；不会注册到全局，部分依赖全局注册的插件不能这样用 |
| 禁用插件 | `options.plugins[id] = false` | 该插件不会出现在描述符中；`options.plugins = false` 则禁用全部插件 |
| 插件选项 | `options.plugins[id]` + `plugin.defaults` | 选项经 scope resolver 解析后作为第三个参数传入；本地插件也会合并自身 defaults |
| 生命周期 | `beforeInit` / `afterDestroy` / 集合变化 | 执行 `install`、`start`、`stop`、`uninstall`；未安装时不触发后续钩子 |

内置插件也遵循同一套契约：`Legend` 在 `start` 中注册布局盒子，在 `beforeUpdate` 中跟随 options 更新位置；`Tooltip` 在 `afterEvent` 中处理事件并通过 `args.changed` 请求重绘；`Title` 用 `fullSize` 与 `weight` 参与布局。

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 用描述符缓存 + 有序广播 + 可取消标志，把扩展点做成可预测的流水线。 |
| 必须保持的不变量 | `beforeInit` 先 `install`；`afterDestroy` 先 `stop` 再 `uninstall`；只有 `args.cancelable` 为真时，`false` 才能短路；插件集合变化要触发对应 `start/stop`。 |
| 防住的故障 | 重复注册却重复启动；销毁后仍收到钩子；同一插件既全局又内联时被调用两次；非取消钩子返回 `false` 意外中止流程。 |
| 可迁移实践 | 适用：构建工具、编辑器、渲染后端的扩展点；代价：异常不隔离、插件顺序影响结果；更简单替代：固定 switch 分支；最小契约：稳定顺序、可取消 before、成对 start/stop；边界测试：插件 A 在 `beforeUpdate` 返回 `false`，断言 B 与 `afterUpdate` 未调用；修复 A 后再次 `update`，断言 B 被调用且渲染发生。 |

#### C2 `Animator` 与 `Animations`

读图目标：一个或一批属性动画从创建到完成/取消，状态如何变化，谁负责清理。

```mermaid
stateDiagram-v2
  accTitle: 单个动画项的生命周期
  [*] --> 待生效: 创建
  待生效 --> 进行中: 到达开始时间
  待生效 --> 已完成: 起止相同
  进行中 --> 进行中: 更新并延长
  进行中 --> 已完成: 到达时长
  待生效 --> 已取消: cancel
  进行中 --> 已取消: cancel
  已完成 --> [*]
  已取消 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待生效 | 动画刚创建，`delay` 尚未到期 | `_active` 为真；每次 tick 先把目标属性写回 `from`；Promise 未决 | 等待；调用 `cancel()` |
| 进行中 | `elapsed` 在 `[0, duration)` | 按 easing 插值；`update()` 可延长本次动画并重置起点 | `update()`；等待完成；`cancel()` |
| 已完成 | `elapsed >= duration` 或 `from === to` | `_active=false`；目标属性写成 `to`；Promise 全部 resolve | 由调度器从 `items` 移除 |
| 已取消 | `cancel()` 被调用 | 先 tick 当前值再置 `_active=false`；`_cancelled=true`；Promise 全部 reject | 由调度器从 `items` 移除 |

读图目标：动画配置如何变成逐帧绘制，谁负责推进和合并。

```mermaid
flowchart LR
  accTitle: 动画从目标值到帧绘制
  A[控制器写目标值]:::core --> B[Animations 建补间]:::core
  B --> C[(Animator 队列)]:::store
  C --> D[共享 rAF 推进]:::async
  D --> E[chart.draw]:::ok
```

`Animations` 把 `options.animations` 映射到元素属性，决定直接赋值还是创建 `Animation`；`Animator` 是单例调度器，用 `_charts` 保存每张图的活动项，`_refresh` 只保留一个 rAF 请求，每帧 tick 后按需调用一次 `chart.draw()`。

所有数据集在同一轮更新中共享 `_animationDate`，因此动画起点一致；不是每个数据集各起一个定时器，而是目标值先写入、帧循环统一推进。

```js
// src/core/core.animations.js 中的 _createAnimations（节选，注释为讲解补充）
const date = this._chart._animationDate || Date.now(); // 所有数据集共用同一动画起点
// ...
if (animation) {
  if (cfg && animation.active()) {
    animation.update(cfg, value, date); // 已有动画被重定向，不重新创建
    continue;
  } else {
    animation.cancel(); // 旧动画不再适用，先取消
  }
}
if (!cfg || !cfg.duration) {
  target[prop] = value; // 不参与动画的属性直接写入
  continue;
}
running[prop] = animation = new Animation(cfg, target, prop, value, date);
animations.push(animation);
```

```js
// src/core/core.animator.js 中的 _update（节选，注释为讲解补充）
this._charts.forEach((anims, chart) => {
  if (!anims.running || !anims.items.length) {
    return;
  }
  const items = anims.items;
  let draw = false;
  for (let i = items.length - 1; i >= 0; --i) {
    const item = items[i];
    if (item._active) {
      item.tick(date); // 按时间戳推进，不绑定帧率
      draw = true;
    } else {
      draw = draw || item._cancelled;
      items[i] = items[items.length - 1]; // 用尾元素覆盖再 pop，避免 splice 成本
      items.pop();
    }
  }
  if (draw) {
    chart.draw(); // 一帧只要求 chart 绘制一次
  }
  if (!items.length) {
    anims.running = false; // 本 chart 动画完成
    this._notify(chart, anims, date, 'complete');
    anims.initial = false;
  }
});
```

| 组件 | 职责 | 关键状态/接口 |
| --- | --- | --- |
| `Animations` | 解析属性级动画配置，创建/重定向/取消 `Animation` | `_properties` Map；`update(target, values)` |
| `Animation` | 插值、延迟、循环、Promise 完成/拒绝 | `_active`、`_cancelled`、`_from`、`_to`、`tick()`、`cancel()` |
| `Animator` | 单例 rAF 调度、跨图遍历、完成通知 | `_charts` Map、`_request`、`_running`；`add/start/stop/listen` |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 目标值与补间分离，配置解析与帧调度分离；一个全局调度器服务多张图。 |
| 必须保持的不变量 | 同一属性已有活动动画时必须 `update` 而不是新建；取消项必须从 `items` 清理；一帧最多触发一次 `chart.draw()`；`complete` 只在 items 清空时通知。 |
| 防住的故障 | 每帧多次重绘；重复动画叠加导致抖动；数据集更新耗时不均导致动画错峰；取消项永久留在队列。 |
| 可迁移实践 | 适用：列表重排、图形编辑器、拖拽反馈；代价：全局调度器与对象属性耦合；更简单替代：CSS transition 或直接重绘；最小契约：时间戳驱动、可取消、按帧合并绘制、完成通知；边界测试：同一元素连续两次 `update` 改目标值，断言只保留一个活动动画且最终值正确；调用 `stop` 后断言不再 `draw`、`complete` 仍只触发一次。 |

#### C3 `DomPlatform` 与 `Interaction`

读图目标：一次 DOM 悬停如何被归一化、命中测试、交给插件，并在有变化时触发重绘。

```mermaid
flowchart TD
  accTitle: 一次悬停如何变成 active 元素
  A([DOM 事件]):::entry --> B[归一化坐标]:::core
  B --> C[[Interaction 命中]]:::core
  C --> D[active 元素集]:::core
  D --> E[Tooltip 处理]:::external
  E --> F{有变化}:::core
  F -->|是| G([render]):::ok
  F -->|否| H([结束]):::warn
```

`DomPlatform` 把浏览器差异关在平台层：获取 2D context、映射 `pointer*`/`touch*` 事件、计算相对坐标；父容器挂 `ResizeObserver` 并监听 DPR。容器为 `0×0` 时跳过 resize，canvas 移出/插入 DOM 时用 `MutationObserver` 触发 detach/attach。

`Interaction` 只接收归一化事件与模式名，返回 `{element, datasetIndex, index}`；命中优先用 `inRange`，有序数据用二分查找。`_eventHandler` 前后广播 `beforeEvent`/`afterEvent`，插件可取消或置 `args.changed` 请求重绘。

```js
// src/platform/platform.dom.js 中的 createResizeObserver（节选，注释为讲解补充）
const resize = throttled((width, height) => {
  listener(width, height);
  // 若容器在 resize 期间变小，可能是滚动条出现，再按可见滚动条重算一次
}, window);
const observer = new ResizeObserver(entries => {
  const {width, height} = entries[0].contentRect;
  if (width === 0 && height === 0) {
    return; // display:none 时不要把图表压成 0 尺寸
  }
  resize(width, height); // 外层 throttled，避免每帧重复布局
});
observer.observe(container);
```

```js
// src/core/core.controller.js 中的 _eventHandler（节选，注释为讲解补充）
_eventHandler(e, replay) {
  const args = {event: e, replay, cancelable: true, inChartArea: this.isPointInArea(e)};
  const eventFilter = (plugin) => (plugin.options.events || this.options.events).includes(e.native.type);
  if (this.notifyPlugins('beforeEvent', args, eventFilter) === false) {
    return; // 插件可以取消这次事件
  }
  const changed = this._handleEvent(e, replay, args.inChartArea);
  args.cancelable = false;
  this.notifyPlugins('afterEvent', args, eventFilter);
  if (changed || args.changed) {
    this.render(); // tooltip 等插件通过 args.changed 请求重绘
  }
  return this;
}
```

| 主要用法 | 触发 | 平台/交互动作 | 结果与边界 |
| --- | --- | --- | --- |
| 悬停/点击 | 指针事件 | 归一化事件、`Interaction.modes` 命中 | `_active` 变化；`beforeEvent` 可取消；`afterEvent.changed` 可请求重绘 |
| 容器缩放 | 父容器尺寸变化 | `ResizeObserver` + throttled 回调 | canvas 渲染尺寸、DPR 与 `chartArea` 更新；动画中会暂存待处理尺寸 |
| 移出/插入 DOM | 节点变更 | `MutationObserver` 触发 detach/attach | detach 时停止动画并折叠尺寸；attach 后重新 resize/update |
| 触摸/指针兼容 | `touch*`、`pointer*` | 映射到 Chart.js 事件类型 | 事件坐标仍以 canvas 相对坐标为准 |
| Web Worker | 传入 `OffscreenCanvas` | `BasicPlatform` 获取 context 并关闭动画 | 无 DOM 事件与自动 resize；需要手动调用 `chart.resize()` |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 平台层适配宿主，交互层只做纯几何命中，Chart 负责把事件、插件和渲染串起来。 |
| 必须保持的不变量 | DOM 事件进入核心前必须完成坐标归一化；0×0 容器不得触发破坏性 resize；命中模式必须返回 `datasetIndex` 与 `index`；更新后的 replay 使用最终位置。 |
| 防住的故障 | `display:none` 容器把图表压成不可恢复的 0 尺寸；指针事件坐标与 canvas 像素不一致；tooltip 处理事件后不触发重绘；动画中命中位置与视觉位置错位。 |
| 可迁移实践 | 适用：画布编辑器、地图、图表 SDK；代价：平台适配与事件归一化代码量大；更简单替代：只支持鼠标事件；最小契约：坐标归一化、命中结果稳定、可取消 before、changed 驱动重绘；边界测试：把 canvas 父容器 `display:none` 再恢复，断言 resize 被跳过且恢复后尺寸与 `chartArea` 正确；在动画进行中发送 mousemove，断言 active 元素基于最终位置。 |

#### 子系统 C 的「设计与实践」

| 分工 | 共同保证 | 取舍与迁移 |
| --- | --- | --- |
| `PluginService` 管扩展顺序，`Animator` 管帧，`DomPlatform`/`Interaction` 管入口 | 扩展可以介入更新、布局、绘制和事件，但所有绘制最终都要经过 Chart 的 render/draw；动画和事件都不会直接改 `chartArea` | 这种“核心只管编排、能力从外注入”的结构适合可插拔 SDK；若只服务单一产品，可将插件与平台硬编码以换取更少间接层，但要保留可取消钩子和平台适配接口。 |
| 图例/标题通过布局盒子参与排版，tooltip 通过事件与重绘参与交互 | 扩展既能改变布局，也能改变交互，但不会拥有比例尺和数据 | 代价是钩子顺序和异常边界需要文档化；更简单替代是固定插件列表；最小契约是 `start/stop`、`before/after`、`args.cancelable/changed`。 |
| 可迁移实践 | 适用：需要插件化渲染后端或交互层的 SDK；代价：钩子顺序、异常隔离与平台分支 | 更简单替代：固定回调列表 + 单一鼠标事件；最小契约：成对生命周期、可取消 before、`changed` 触发重绘、入口坐标归一化；边界测试：`beforeDraw` 返回 false 后动画仍可推进下一帧，`beforeEvent` 返回 false 时 `_active` 不变。 |

## 接口与实现

读图目标：核心对象之间谁持有谁，控制器如何通过比例尺读写值域与像素。

```mermaid
classDiagram
  accTitle: 核心对象的组合与依赖
  class Chart {
    +config: Config
    +scales: object
    +chartArea: object
    +update(mode)
    +draw()
  }
  class Config {
    +update()
    +createResolver(scopes, context)
  }
  class DatasetController {
    +_cachedMeta
    +buildOrUpdateElements(resetNewElements)
    +parse(start, count)
    +update(mode)
  }
  class Scale {
    +ticks
    +min
    +max
    +update(maxWidth, maxHeight, margins)
    +getPixelForValue(value)
  }
  class Element {
    +x
    +y
    +getProps(props, final)
  }
  class Animator {
    +add(chart, items)
    +start(chart)
    +stop(chart)
  }
  Chart *-- Config : config
  Chart *-- DatasetController : meta.controller
  Chart *-- Scale : scales
  DatasetController *-- Element : meta.data
  DatasetController ..> Scale : 读值与映射
  Element <|-- Scale : 继承
  Animator ..> Chart : 帧回调
```

`Chart` 持有 `Config`、`DatasetController`、`Scale` 与 `PluginService`，`Scale` 继承 `Element`，因此带有 `x/y` 与 `$animations` 等字段。

`Chart` 构造时创建 `Config`、`PluginService` 和 `scales`；`buildOrUpdateControllers` 通过 `registry.getController(type)` 找到具体类并写入 `meta.controller`。

控制器与比例尺的连线对应 `linkScales()` 写入的 `iScale`/`vScale`，以及 `getMinMax()` 与 `getPixelForValue()` 的双向读取。`Scale` 继承 `Element`，但布局只依赖 `LayoutItem` 结构。

读图目标：扩展点与平台抽象各自只依赖什么最小接口。

```mermaid
classDiagram
  accTitle: 扩展点与平台抽象
  class Chart {
    +notifyPlugins(hook, args)
  }
  class PluginService {
    +notify(chart, hook, args, filter)
    +invalidate()
  }
  class Plugin {
    <<interface>>
    +id: string
    +beforeUpdate(chart, args, options)
    +afterDraw(chart, args, options)
  }
  class BasePlatform {
    <<abstract>>
    +acquireContext(canvas, aspectRatio)
    +addEventListener(chart, type, listener)
    +getDevicePixelRatio()
  }
  class DomPlatform {
    +acquireContext(canvas, aspectRatio)
    +addEventListener(chart, type, listener)
  }
  Chart *-- PluginService : _plugins
  Chart *-- BasePlatform : platform
  PluginService ..> Plugin : 钩子调用
  BasePlatform <|-- DomPlatform : 继承
```

扩展点的抽象层次更薄：`PluginService` 只依赖插件对象上的可选方法与 `id`，`BasePlatform` 定义获取上下文、监听事件、读取 DPR 的最小接口，`DomPlatform` 负责浏览器实现。`Chart` 通过组合持有这两类能力。

哪些约束由类型系统保证，哪些只能靠运行时？这张表给出边界：

| 约束 | 类型系统保证 | 运行时检查或后果 |
| --- | --- | --- |
| 控制器类型 | `ChartMeta.controller` 的类型是 `DatasetController` | `registry.getController(type)` 找不到时抛出 `"x" is not a registered controller.` |
| 比例尺与盒子 | `Scale` 继承 `Element`；`LayoutItem` 描述 `update/draw` 等结构 | `fitBoxes` 直接调用 `box.update`；缺少方法或测量不稳定会在运行时失败/放大递归 |
| 插件钩子 | `Plugin` 接口声明可选钩子与 `id` | 服务按 `plugin[hook]` 动态读取；未知钩子只是 no-op；是否短路取决于 `args.cancelable` |
| 平台能力 | `BasePlatform` 的子类实现签名 | `config.platform` 可注入；`acquireContext` 返回空时构造函数提前返回且不注册实例 |

类型系统能阻止大部分“形状不对”的调用，却阻止不了生命周期错误：插件在 `afterDestroy` 后继续持有 chart 引用、自定义盒子在相同输入下反复改变尺寸、控制器在 `parsing: false` 时给出未排序数据，这些都要靠测试和文档约束。

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 首次 update 如何排好三项目标
  N0["首次 update"]
  N1["数据"]
  N2["布局"]
  N3["动画目标值"]
  N0 -->|"排好"| N1
  N0 -->|"排好"| N2
  N0 -->|"排好"| N3
```

沿用订单看板：先看首次 `update` 如何把数据、布局和动画目标值排好，再看动画帧、悬停和容器缩放。图中的名称与系统全景一致。

### 首次更新：从配置到动画目标值

读图目标：一次构造加 `update` 如何依次经过插件、数据、布局与动画。

```mermaid
sequenceDiagram
  accTitle: 首次更新如何从配置走到动画
  participant Page as 页面
  participant Chart as Chart
  participant Plugins as 插件服务
  participant DS as 数据控制器
  participant Layout as 布局服务
  participant Scale as 比例尺
  participant Anim as 动画调度器
  Page->>Chart: new Chart(canvas, config)
  Chart->>Plugins: beforeInit
  Chart->>Chart: resize 并绑定事件
  Chart->>Plugins: afterInit
  Chart->>Chart: update()
  Chart->>Plugins: beforeUpdate
  alt 插件返回 false
    Plugins-->>Chart: 取消
    Chart-->>Page: 本次更新中止
  else 继续
    Chart->>DS: buildOrUpdateElements
    DS->>DS: parse 值
    Chart->>Layout: update
    Layout->>Scale: update 与 fit
    Scale->>DS: getMinMax 读范围
    DS-->>Scale: min 与 max
    Scale-->>Layout: 更新尺寸
    Layout-->>Chart: 提交 chartArea
    Chart->>DS: _update 元素
    DS->>Anim: add 动画项
    Chart->>Anim: start 调度
    Note over Chart,Anim: render 切换为异步帧循环
  end
```

`Chart.update` 是同步调用链：`buildOrUpdateElements` 先解析 `meta._parsed`，`Layouts` 再在 `fitBoxes` 中调用 `Scale.update` 取刻度和厚度，最后控制器写入元素坐标与动画目标。`chartArea` 在布局结束时提交，元素像素在它之后才确定。

取消路径由 `beforeUpdate` 承担：任一插件返回 `false` 时，`Chart.update` 直接返回，不执行 `afterUpdate`，也不进入 `render`。恢复方式是修复插件状态后再次调用 `chart.update()`，源码没有自动重试。

### 动画帧：绘制与逐帧取消

读图目标：一帧 rAF 回调如何穿过插件与数据控制器完成绘制。

```mermaid
sequenceDiagram
  accTitle: 动画帧如何绘制并处理取消
  participant Anim as 动画调度器
  participant Chart as Chart
  participant Plugins as 插件服务
  participant DS as 数据控制器
  participant Canvas as Canvas 2D
  Anim->>Chart: draw()
  Chart->>Canvas: clear()
  Chart->>Plugins: beforeDraw
  alt 插件返回 false
    Plugins-->>Chart: 取消
    Chart-->>Anim: 本帧不绘制
  else 继续
    Chart->>DS: draw()
    DS->>Canvas: 绘制元素
    Chart->>Plugins: afterDraw
    Chart-->>Anim: 本帧完成
  end
```

`Chart.draw` 先清空画布，再绘制 `z <= 0` 的层、所有数据集、`z > 0` 的层；`beforeDraw` 返回 `false` 只取消当前帧，`Animator` 下一帧仍会再次调用 `draw()`。真正停止动画要调用 `chart.stop()` 或 `chart.destroy()`，它们会取消活动项并让 `Animator` 清理队列。

### 悬停：事件、命中与重绘

读图目标：DOM 事件如何变成 active 元素并决定是否重绘。

```mermaid
sequenceDiagram
  accTitle: 悬停如何更新 active 并触发重绘
  participant DOM as DOM 平台
  participant Chart as Chart
  participant Plugins as 插件服务
  participant I as Interaction
  participant Tip as Tooltip 插件
  DOM->>Chart: 归一化事件
  Chart->>Plugins: beforeEvent
  alt 插件取消
    Plugins-->>Chart: false
    Chart-->>DOM: 结束
  else 继续
    Chart->>I: 计算 active
    I-->>Chart: active 元素
    Chart->>Chart: 更新 hover 样式
    Chart->>Plugins: afterEvent
    Plugins->>Tip: 处理事件
    Tip-->>Plugins: changed
    Plugins-->>Chart: args.changed
    Chart->>Chart: render()
  end
```

事件链路有两个取消点：`beforeEvent` 可阻止整次处理；`afterEvent` 是观察阶段，插件可设置 `args.changed = true` 请求重绘。tooltip 在 `afterEvent` 中处理事件，Chart 只在 `changed || args.changed` 时调用 `render`。

更新结束后，`Chart._replayActive` 会用最后一次事件重放一次，并把 `replay=true` 传给命中测试；此时 `useFinalPosition` 为真，元素按动画最终位置参与 `inRange`，避免用户在动画中悬停时反复计算每帧位置。

### 缩放：把 resize 推到安全边界

读图目标：容器尺寸变化如何避开动画进行中的布局写入。

```mermaid
sequenceDiagram
  accTitle: 容器缩放如何推迟到绘制边界
  participant DOM as DOM 平台
  participant Chart as Chart
  participant Anim as 动画调度器
  participant Canvas as Canvas 2D
  DOM->>Chart: 容器尺寸变化
  Chart->>Chart: resize 检查动画
  alt 动画运行中
    Chart->>Chart: 暂存待处理尺寸
    Note over Chart,Anim: 下一次 draw 先处理
  else 空闲
    Chart->>Chart: 立即 _resize
  end
  Chart->>Chart: 延迟 update 或仅 render
  Chart->>Canvas: 重设像素尺寸后绘制
```

`resize()` 在动画运行时把 `{width, height}` 存到 `_resizeBeforeDraw`，等 `draw()` 开始时先 `_resize`；这避免在动画中间插入完整布局。`_resize` 更新像素尺寸与 DPR，再通过 debounce 的 `_doResize` 决定只重绘还是 `update('resize')`。

::success[一次 update 完成后，chartArea、元素坐标和动画目标值相互一致；后续帧只改元素属性，不再改布局。]

| 阶段 | 同步/异步 | 状态提交点 | 失败或取消后的责任方 |
| --- | --- | --- | --- |
| 配置解析 | 同步 | `chart._options` resolver | `Chart` 负责重新解析；插件可在 `beforeUpdate` 取消 |
| 数据解析 | 同步 | `meta._parsed`、`meta.data` | `DatasetController` 负责重同步；解析异常直接向上抛出 |
| 布局与刻度 | 同步 | `chart.chartArea`、box 几何、`ticks` | `Layouts`/`Scale` 负责重算；`beforeLayout` 可取消 |
| 元素更新与动画目标 | 同步 | 元素坐标、`$animations` 目标 | 具体控制器负责；`update(mode)` 决定是否直接写入 |
| 动画与绘制 | 异步 rAF | 每帧元素属性、canvas 像素 | `Animator` 负责清理与完成通知；`beforeDraw` 只取消当前帧 |
| 事件与 active 状态 | 同步 | `chart._active`、hover 样式 | `Interaction` 产出候选；`Chart` 与插件决定是否重绘 |

## 关键机制与设计取舍

下面挑四个最影响行为的机制：布局如何迭代求解、数组变更如何批处理、插件钩子如何短路与恢复、刻度如何自动跳过并保持主刻度对齐。它们的共同点是：**约束不是靠“聪明的一次计算”，而是靠明确的阶段、缓存和只读边界**。

### 机制：布局盒子的迭代求解

读图目标：比例尺、图例和标题的厚度互相影响时，布局怎样稳定地得到 `chartArea`。

```mermaid
sequenceDiagram
  accTitle: 布局如何反复测量比例尺
  participant Chart as Chart
  participant L as 布局服务
  participant S as 比例尺
  Chart->>L: update(width, height)
  loop 尺寸变化时
    L->>S: update(maxWidth, maxHeight)
    S->>S: 生成刻度并测量标签
    S-->>L: 更新自身尺寸
    L->>L: 调整剩余区域
  end
  L-->>Chart: 提交 chartArea
```

布局服务在每一轮用当前 `chartArea` 测盒子；盒子可能改变自身厚度，进而改变剩余区域，所以必须重配前面已经测过的盒子。`updateDims` 先减去旧的 `layout.size`，再写入新的栈厚度，避免同一轮重配把旧占用重复计数。

==重复测量不能重复计数；重配前先撤销旧占用，再写入新厚度。== `same` 表示盒子厚度方向是否变化，`other` 表示正交方向是否变化；`fitBoxes` 用 `same` 决定是否重配前面的盒子，`layouts.update` 用 `other` 决定是否再 fit 另一组。

```ts
// src/core/core.layouts.ts 中的 updateDims（节选，注释为讲解补充）
function updateDims(chartArea: LayoutArea, params: LayoutParams, layout: LayoutBox, stacks: Record<string, LayoutStack>) {
  const {pos, box} = layout;
  const maxPadding = chartArea.maxPadding;
  if (!isObject(pos)) {
    if (layout.size) {
      chartArea[pos] -= layout.size; // 先撤销上一轮占用，避免重复计数
    }
    const stack = stacks[layout.stack] || {size: 0, count: 1};
    stack.size = Math.max(stack.size, layout.horizontal ? box.height : box.width);
    layout.size = stack.size / stack.count; // 同栈多个盒子按数量摊分
    chartArea[pos] += layout.size;
  }
  if (box.getPadding) {
    updateMaxPadding(maxPadding, box.getPadding());
  }
  const newWidth = Math.max(0, params.outerWidth - getCombinedMax(maxPadding, chartArea, 'left', 'right'));
  const newHeight = Math.max(0, params.outerHeight - getCombinedMax(maxPadding, chartArea, 'top', 'bottom'));
  const widthChanged = newWidth !== chartArea.w;
  const heightChanged = newHeight !== chartArea.h;
  chartArea.w = newWidth;
  chartArea.h = newHeight;
  return layout.horizontal
    ? {same: widthChanged, other: heightChanged}
    : {same: heightChanged, other: widthChanged};
}
```

这是“可测量盒子”的约束求解：盒子只回答“给定宽高里我要多厚”，布局服务负责迭代与扣减。代价是测量函数必须可重入、结果稳定；更简单的替代是固定尺寸。

若保留这套机制，至少要保证 `update()` 在相同输入下不振荡，并用收敛测试覆盖极端标签长度。

### 机制：数据同步批处理与元素身份

读图目标：数组的多次结构修改为什么能按原顺序落到同一批元素上。

```mermaid
sequenceDiagram
  accTitle: 数据变更如何排队并保留元素身份
  participant D as 数据数组
  participant C as 数据控制器
  participant E as 元素
  participant Chart as Chart
  D->>C: push 或 splice 回调
  C->>C: 记录 _syncList
  Note over C: 不立即修改元素
  Chart->>C: update 触发 _resyncElements
  C->>C: 重放队列并解析
  alt 长度增加
    C->>E: 插入并 reset
  else 长度减少
    C->>E: 移除并清理栈
  else 长度不变
    C->>E: 复用原元素
  end
  C-->>Chart: 提交 meta
```

数组监听器只把结构操作记入 `_syncList`，避免在 `push`/`splice` 回调里重入解析与动画。下一次 `update()` 的 `_resyncElements` 先重放操作，再解析旧区间，最后按长度差插入或删除元素；新增元素要等整批解析后再 `reset`。

`parsing` 为 `false` 时，`_sync` 会立即执行结构方法，因为此时没有“延迟解析”的必要；但无论哪种模式，它都会把变更写入 `chart._dataChanges`，供 Chart 在更新时平移 `_hiddenIndices`，避免隐藏状态跟着数据错位。

```js
// src/core/core.datasetController.js 中的 _sync 与数据监听（节选，注释为讲解补充）
_sync(args) {
  if (this._parsing) {
    this._syncList.push(args); // 先排队，保证一次重放按用户操作顺序执行
  } else {
    const [method, arg1, arg2] = args;
    this[method](arg1, arg2); // 已解析数据可以直接同步
  }
  this.chart._dataChanges.push([this.index, ...args]); // 供 Chart 调整隐藏索引
}

_onDataPush() {
  const count = arguments.length;
  this._sync(['_insertElements', this.getDataset().data.length - count, count]);
}

_onDataSplice(start, count) {
  if (count) {
    this._sync(['_removeElements', start, count]);
  }
  const newCount = arguments.length - 2;
  if (newCount > 0) {
    this._sync(['_insertElements', start, newCount]);
  }
}
```

批处理保留存活元素的身份，避免一次 `splice` 重置全部动画、悬停与映射。代价是队列顺序、旧数据重解析和新元素延迟 reset；更简单的替代是每次 `update` 重建元素。

```mermaid
flowchart TD
  accTitle: 迁移时最小契约如何执行
  N0["结构操作"]
  N1["有序队列"]
  N2["更新"]
  N3["重放"]
  N4["解析"]
  N5["元素数组与解析数组"]
  N0 -->|"有序入队"| N1
  N1 -->|"更新时"| N2
  N2 -->|"先重放"| N3
  N3 -->|"再解析"| N4
  N4 -->|"同步长度"| N5
```

迁移时最小契约是：结构操作有序入队、更新时先重放再解析、元素数组与解析数组同步长度。边界测试可用“先静默改 `length`，再 `splice` 插入”的组合。

### 机制：插件钩子的短路与恢复

读图目标：一个插件返回 `false` 时，谁停止、谁负责下一次重试，插件集合变化时又怎样启动和停止。

```mermaid
sequenceDiagram
  accTitle: 插件钩子如何短路与恢复
  participant Chart as Chart
  participant P as 插件服务
  participant A as 插件 A
  participant B as 插件 B
  Chart->>P: beforeUpdate
  P->>A: 调用
  A-->>P: false
  P-->>Chart: false
  Note over Chart: 跳过 afterUpdate 与绘制
  Note over A: 修复后再次 update
  Chart->>P: beforeUpdate
  P->>A: 调用
  A-->>P: true
  P->>B: 继续调用
```

`PluginService._notify` 按描述符顺序调用 `plugin[hook]`；一旦返回 `false` 且 `args.cancelable` 为真，就立即短路。服务不保存事务现场也不自动重试，恢复责任在调用方，修复插件状态后重新 `update()`。

插件集合也是动态的：`invalidate()` 把旧 `_cache` 移到 `_oldCache`，重算描述符时用 id 做 diff，对消失的插件调用 `stop`、对新出现的插件调用 `start`。

```ts
// src/core/core.plugins.ts 中的 _notifyStateChanges（节选，注释为讲解补充）
_notifyStateChanges(chart: Chart) {
  const previousDescriptors = this._oldCache || [];
  const descriptors = this._cache;
  const diff = (a, b) => a.filter(x => !b.some(y => x.plugin.id === y.plugin.id));
  this._notify(diff(previousDescriptors, descriptors), chart, 'stop'); // 被移除的插件先停
  this._notify(diff(descriptors, previousDescriptors), chart, 'start'); // 新出现的插件再启动
}
```

设计取舍是“有序 + 可取消 + diff 驱动生命周期”，适合开放第三方扩展；代价是顺序即语义、异常不隔离。更简单的替代是固定回调列表。

若保留可取消模型，至少要保证 before/after 成对、`args.cancelable` 只在需要的钩子上开启，并用“返回 false”与“移除插件触发 stop”两个测试固定行为。

### 机制：刻度自动跳过与主刻度对齐

读图目标：`autoSkip` 如何在有限像素里选出刻度，同时尽量让主刻度与等距标签保持对齐。

```mermaid
flowchart TD
  accTitle: 刻度自动跳过如何保持主刻度对齐
  A([全部刻度]):::entry --> B{有主刻度}:::core
  B -->|否| C[按等步长抽取]:::core
  B -->|是| D{主刻度超限}:::core
  D -->|是| E[压缩主刻度]:::warn
  D -->|否| F[求主刻度步长因子]:::core
  F --> G[从主刻度重复抽取]:::core
  C --> H([保留标签与网格]):::ok
  E --> H
  G --> H
```

`autoSkip` 先估计最多能放多少标签：`determineMaxTicks` 用 `_tickSize()`、轴长度与刻度覆盖的值域算容量，再与 `maxTicksLimit` 取较小值。主刻度本身超限时只压缩主刻度；没有主刻度时按统一步长等距抽取。

`calculateSpacing` 在主刻度等距时寻找“大于基础间距的最大真因子”，让次刻度把主刻度区间等分；主刻度不等距时回退到统一步长，`keepFromMajors` 对首尾多做一次边界处理。倒序刻度会先镜像索引再抽取，最后反转结果，因此 `reverse: true` 不会打破主刻度对齐。

```js
// src/core/core.scale.autoskip.js 中的 autoSkip（节选，注释为讲解补充）
export function autoSkip(scale, ticks) {
  const tickOpts = scale.options.ticks;
  const determinedMaxTicks = determineMaxTicks(scale, ticks);
  const ticksLimit = Math.min(tickOpts.maxTicksLimit || determinedMaxTicks, determinedMaxTicks);
  const majorIndices = tickOpts.major.enabled ? getMajorIndices(ticks) : [];
  const numMajorIndices = majorIndices.length;
  const newTicks = [];
  if (numMajorIndices > ticksLimit) {
    skipMajors(ticks, newTicks, majorIndices, numMajorIndices / ticksLimit);
    return newTicks; // 主刻度都放不下时，只保留一部分主刻度
  }
  const step = Math.ceil(calculateSpacing(majorIndices, ticks, ticksLimit));
  if (numMajorIndices === 0) {
    skip((i) => newTicks.push(ticks[i]), step, 0, ticks.length - 1);
    return newTicks; // 没有主刻度：按统一步长抽取
  }
  if (isDescending(ticks)) {
    const lastIndex = ticks.length - 1;
    mirror(majorIndices, ticks.length);
    keepFromMajors(ticks.length, majorIndices, step, (i) => newTicks.push(ticks[lastIndex - i]));
    return newTicks.reverse(); // 倒序轴按升序计算后再翻回
  }
  keepFromMajors(ticks.length, majorIndices, step, (i) => newTicks.push(ticks[i]));
  return newTicks;
}
```

这套算法把“放得下”与“主刻度对齐”分开：容量只是上限，主刻度间距决定实际抽样粒度。代价是分支多、边界条件密集；更简单的替代是固定 `maxTicksLimit` 等距抽样，但会打断时间轴的整点语义。

迁移时最小契约是“容量估计 + 主刻度优先 + 倒序镜像”，边界测试应覆盖单个主刻度、两个主刻度、间距不等、标签部分可见与倒序刻度。

## 实践建议

### 最小接入与运行边界

读图目标：从安装到第一帧，哪些文件、注册项和宿主条件缺一不可。

```mermaid
flowchart TD
  accTitle: 最小接入的组件与文件
  A([npm 安装 chart.js]):::entry --> B[选择按需导出]:::core
  B --> C[Chart.register 注册]:::core
  C --> D[准备 canvas 容器]:::entry
  D --> E[构造 config]:::core
  E --> F([new Chart]):::entry
  F --> G[数据变更后 update]:::ok
```

先给目录一个最小视图，三个文件足以跑起来：

```text
orders-chart/
  package.json      # 依赖 chart.js
  index.html        # 提供 #orders-shell 容器
  src/chart.ts      # 注册、配置、实例化
```

按需注册比 `chart.js/auto` 多写几行，但能把控制器、元素、比例尺和插件限制在实际使用的集合内；官方 [Integration](https://www.chartjs.org/docs/latest/getting-started/integration.html) 文档把这条路径列为 tree-shaking 的入口。订单看板同时使用柱、线、分类轴、线性轴、图例和 tooltip，因此需要注册以下模块。

```bash
npm install chart.js
```

```ts
// src/chart.ts（最小可运行示例，简化了业务数据）
import {
  Chart, BarController, LineController, BarElement, LineElement, PointElement,
  CategoryScale, LinearScale, Legend, Tooltip
} from 'chart.js';

Chart.register(
  BarController, LineController, BarElement, LineElement, PointElement,
  CategoryScale, LinearScale, Legend, Tooltip
);

const canvas = document.createElement('canvas');
canvas.id = 'orders';
canvas.setAttribute('role', 'img');
canvas.setAttribute('aria-label', '7 天订单量与转化率');
const shell = document.getElementById('orders-shell')!;
shell.append(canvas);
shell.style.position = 'relative';
shell.style.width = '100%';
shell.style.height = '360px';

new Chart(canvas, {
  type: 'bar',
  data: {
    labels: ['周一', '周二', '周三', '周四', '周五', '周六', '周日'],
    datasets: [
      {label: '自然流量', data: [120, 132, 101, 134, 90, 230, 210], type: 'bar', stack: 'orders', yAxisID: 'yOrders'},
      {label: '付费流量', data: [60, 72, 81, 94, 70, 110, 130], type: 'bar', stack: 'orders', yAxisID: 'yOrders'},
      {label: '转化率', data: [2.4, 2.8, 2.1, 3.0, 2.6, 4.1, 3.8], type: 'line', yAxisID: 'yRate', tension: 0.3}
    ]
  },
  options: {
    responsive: true,
    maintainAspectRatio: false,
    interaction: {mode: 'index', intersect: false},
    scales: {
      x: {type: 'category'},
      yOrders: {stacked: true, position: 'left'},
      yRate: {position: 'right', grid: {drawOnChartArea: false}}
    },
    plugins: {legend: {position: 'bottom'}}
  }
});
```

`maintainAspectRatio: false` 时，`#orders-shell` 必须有明确高度，否则 canvas 会在“高度由内容决定”和“内容按高度缩放”之间失去基准。这也是官方响应式文档要求容器相对定位且专用于图表的原因。

读图目标：主线程与 Worker 各自持有哪些运行资源，控制权在哪里转移。

```mermaid
flowchart TD
  accTitle: Chart.js 的运行边界
  subgraph Main[浏览器主线程]
    DOM[DOM 与尺寸观察]:::entry
    Chart[Chart 实例]:::core
    Anim[共享 rAF]:::async
    Canvas[(Canvas 2D)]:::store
  end
  subgraph Worker[可选 Web Worker]
    WChart[Chart 实例]:::core
    Offscreen[(OffscreenCanvas)]:::store
  end
  DOM --> Chart
  Chart --> Anim
  Anim --> Canvas
  Canvas -.->|转移控制| Offscreen
  WChart --> Offscreen
```

运行边界只有浏览器主线程和可选的 Web Worker：没有图表服务或数据库，数据与配置都在宿主内存。主线程用 `DomPlatform` + `ResizeObserver` + `rAF`；传入 `OffscreenCanvas` 时 `BasicPlatform` 关闭动画，也没有 DOM 事件与自动 resize。

一旦把 canvas 控制权转移给 Worker，主线程的 `Chart` 就不应再向该 canvas 绘制；二选一而不是双写。`BasicPlatform` 关闭动画是硬约束，材料未说明是否支持在 Worker 中自己实现调度器，实践上应把 Worker 方案视为“静态或手动刷新”的渲染路径。

::success[最小验证：页面出现堆叠柱与折线；改变容器宽度后 canvas 像素尺寸与 DPR 更新；点击图例能隐藏数据集；悬停出现 tooltip；在控制台确认没有未注册模块的错误。]

### 如何选型

读图目标：先排除不可妥协的宿主约束，再在 Chart.js、D3 与 Observable Plot 之间选择。

```mermaid
flowchart TD
  accTitle: 何时选择 Chart.js
  A([先确定不可妥协项]):::entry --> B{必须用 DOM 可访问}:::core
  B -->|是| C([D3 或 SVG 方案]):::warn
  B -->|否| D{需要标准图表与插件}:::core
  D -->|是| E([Chart.js]):::ok
  D -->|否| F{需要图层语法}:::core
  F -->|是| G([Observable Plot]):::external
  F -->|否| H([D3 自建]):::warn
```

Chart.js 强在 Canvas 上的标准图表、混合图、内置交互与布局；D3 强在低层 SVG/Canvas/HTML 组合；Observable Plot 强在图层语法与探索式 SVG。Canvas 内容不会成为屏幕阅读器可逐点浏览的 DOM，官方文档要求宿主用 ARIA 或 fallback 补充可访问性。

| 约束 | 更适合的选择 | 理由 |
| --- | --- | --- |
| 标准折线/柱/饼图，需要响应式与内置 legend/tooltip | Chart.js | 控制器、比例尺、布局、插件齐全，按需注册可控体积 |
| 需要任意图形、力导向、地理投影或自定义 DOM 交互 | D3 | 低层原语，不替用户决定图表结构 |
| 探索式数据分析，倾向声明式 marks 与 SVG | Observable Plot | 图层语法与 D3 比例尺，输出 SVG 便于检查 |
| 大数据量、Canvas 重绘、需要自定义插件 | Chart.js 或 D3 Canvas | 两者都能画 Canvas；Chart.js 提供现成生命周期，D3 提供更大自由度 |

### 如何排障

读图目标：按“可观察症状 → 最可能边界 → 下一步检查”排障，而不是先改配置碰运气。

```mermaid
flowchart TD
  accTitle: 图表空白或异常的排查顺序
  A([图表空白或异常]):::entry --> B{canvas 尺寸为 0}:::core
  B -->|是| C[检查容器尺寸与父级]:::warn
  B -->|否| D{控制台有注册错误}:::core
  D -->|是| E[补注册控制器或比例尺]:::warn
  D -->|否| F{before 钩子返回 false}:::core
  F -->|是| G[检查插件取消逻辑]:::danger
  F -->|否| H([检查数据格式与解析]):::ok
```

先分清“没画出来”和“画了但看不见”：前者查 canvas 尺寸、上下文、注册与 cancelable 钩子；后者查解析、轴范围、裁剪与颜色。`parsing: false` 时数据必须已排序且为内部格式；before 钩子返回 false 会让对应阶段静默跳过。

| 可观察症状 | 首选检查 | 预期修复结果 |
| --- | --- | --- |
| canvas 宽高为 0 或图表在隐藏后不恢复 | 容器是否有固定高度、是否 `display:none`、父级是否 `min-width:0` | 恢复显示后 `chartArea` 与轴宽正确，0×0 不触发破坏性 resize |
| 控制台出现 `is not a registered ...` | 是否漏注册 controller、scale、element 或 plugin | 按需注册后错误消失，图表类型可用 |
| 调用 `update` 后无变化 | 是否有插件在 before 钩子返回 false、动画是否被禁用 | 移除取消逻辑后 after 钩子与重绘恢复 |
| 轴标签重叠或轴挤在一起 | `ticks.autoSkip`、`sampleSize`、`maxRotation`、容器宽度 | 标签数量减少或旋转，轴宽度与 `chartArea` 同步变化 |
| 悬停高亮错位 | `interaction.mode`/`axis`、`parsing:false` 数据是否有序 | 命中索引与视觉位置一致，动画结束后 replay 仍正确 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整 | 代价与更简单替代 | 验证方法 |
| --- | --- | --- | --- | --- |
| 多数据集共享轴、Canvas 单节点 | 数据语义与像素映射分离，控制器不写布局 | WebGL/虚拟 DOM 需替换 `Element` 绘制和平台；不要保留 Canvas context 假设 | 代价是多一层控制器；若只有一张静态图，可用“数据 → 点 → 绘制”单函数 | 同一数据源接两个视图，检查共享 scale 下点击映射一致 |
| 轴、图例、标题相互挤压 | 测量盒 + 剩余区域 + 受影响盒重配 | CSS Grid/Flex 场景可去掉递归，只保留“测量后定位”契约 | 代价是自定义盒子需稳定测量；更简单替代是固定尺寸面板 | 宽度 1200→720，断言盒子不重叠、`chartArea` 收敛、无无限重配 |
| 插件可介入更新、布局、绘制、事件 | 可取消 before + 明确 after + start/stop 生命周期 | 若需要事务式扩展，必须自己隔离异常；不要把插件当纯函数 | 代价是顺序即语义；更简单替代是固定回调表 | 注册返回 false 的 before 插件，断言 after/绘制跳过；移除插件断言 stop 被调用 |
| 多图表共享动画时钟 | 目标值与补间分离，集中式帧调度，按帧合并绘制 | 多线程/离线渲染需换调度器，并处理 Worker 无动画的限制 | 代价是全局单例与对象属性耦合；更简单替代用 CSS transition | 同时更新 3 个 datasets，断言动画起点一致、每帧只 draw 一次、stop 后无额外绘制 |
| 实时数据持续 `push`/`splice` | 结构变更排队、更新时批处理、保留存活元素身份 | 不可扩展数组或自定义数据结构需自行发出同步信号 | 代价是队列与新旧元素追踪；更简单替代是每次重建元素 | 静默改长度后 `splice`，断言存活元素引用不变、`_parsed` 与数据等长 |

```mermaid
flowchart TD
  accTitle: 宿主环境不满足前提时如何迁移
  N0["更新路径可控"]
  N1["状态有明确所有者"]
  N2["错误可观察"]
  N3["前提任一不满足"]
  N4["引入更简单的替代方案"]
  N5["可取消钩子"]
  N6["集中调度"]
  N0 -->|"不满足"| N3
  N1 -->|"不满足"| N3
  N2 -->|"不满足"| N3
  N3 -->|"先引入"| N4
  N4 -->|"逐步加回"| N5
  N4 -->|"逐步加回"| N6
```

这五条迁移原则的共同前提是：更新路径可控、状态有明确所有者、错误可观察。若宿主环境无法满足其中任何一条（例如无法保证测量稳定、无法在渲染前收拢写入），应先引入更简单的替代方案，再逐步加回可取消钩子与集中调度。

## 参考来源

### 相关高星 GitHub 仓库

- [chartjs/chartjs-plugin-datalabels](https://github.com/chartjs/chartjs-plugin-datalabels)：展示插件如何在元素上下文中绘制数据标签，可对照本文的 `Element` 与插件钩子边界。
- [chartjs/chartjs-plugin-zoom](https://github.com/chartjs/chartjs-plugin-zoom)：通过修改比例尺范围实现缩放/平移，是理解 `Scale` 值域与 `update` 触发方式的直接案例。
- [chartjs/chartjs-plugin-annotation](https://github.com/chartjs/chartjs-plugin-annotation)：基于图表区域和比例尺绘制注释，适合观察插件注册、坐标换算与绘制时机。
- [observablehq/plot](https://github.com/observablehq/plot)：以图层语法和 SVG 为核心的探索式可视化库，可与 Chart.js 的控制器流水线对照。
- [d3/d3](https://github.com/d3/d3)：低层可视化原语库，适合对比“库决定图表生命周期”与“开发者组合数据驱动图形”的边界。

### 相关深度文章与官方资料

- [Plugins | Chart.js](https://www.chartjs.org/docs/latest/developers/plugins.html)：插件注册、选项、初始化/更新/绘制/事件钩子与取消语义的官方说明。
- [New Charts | Chart.js](https://www.chartjs.org/docs/latest/developers/charts.html)：`DatasetController` 接口、控制器注册与自定义图表类型的最小契约。
- [Integration | Chart.js](https://www.chartjs.org/docs/latest/getting-started/integration.html)：按图表类型列出的最小注册集合，以及 `chart.js/auto` 与按需导入的体积取舍。
- [Performance | Chart.js](https://www.chartjs.org/docs/latest/general/performance.html)：`parsing: false`、数据归一化、decimation、关闭动画与 Web Worker/OffscreenCanvas 的边界。
- [Responsive Charts | Chart.js](https://www.chartjs.org/docs/latest/configuration/responsive.html)：容器尺寸、`maintainAspectRatio`、`resizeDelay` 与 flex/grid `min-width` 的约束。
- [Data structures | Chart.js](https://www.chartjs.org/docs/latest/general/data-structures.html)：原始值、二维数组、对象数组与内部解析格式的输入契约。
- [Cartesian Axes | Chart.js](https://www.chartjs.org/docs/latest/axes/cartesian/)：轴位置、`offset`、`bounds`、`ticks.autoSkip`、`maxTicksLimit` 与多轴配置。
- [Accessibility | Chart.js](https://www.chartjs.org/docs/latest/general/accessibility.html)：Canvas 内容对屏幕阅读器的限制，以及 ARIA 与 fallback 内容的要求。
