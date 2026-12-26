---
slug: svelte-5-compiler-runtime-architecture
title: Svelte 5 源码架构导读：编译期 runes、推拉式响应式与 SSR 渲染树
summary: 以 Counter 组件为贯穿用例，拆解 sveltejs/svelte 5.63.0 从 preprocess、compile 到客户端信号图、事件委托、SSR Renderer 与 hydration 的实现边界，并给出可迁移的最小实现契约。
topics:
- open-source
tags:
- architecture
- runtime
- frontend
- javascript
language: zh
status: published
access: free
published_at: 2026-12-26T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/sveltejs/svelte
  references:
  - https://deepwiki.com/sveltejs/svelte
  generated_at: 2026-12-26T01:56:26.752Z
---

## 核心结论

- **编译期生成调用，运行时收集依赖**：`compile` 把 `$state`、`$derived`、`$effect` 和模板改写成内部运行时调用；实际读取了哪些信号，由执行时的 `get` 记录。==编译器生成读写方式，运行时决定依赖关系==。
- **响应式采用推拉式（push-pull）**：写入递增版本号、标记脏并调度 effect；派生值在读取时按版本校验、按需重算，值相等时版本不变，下游不会重复执行。
- **更新按批次提交**：同一轮写入进入 `Batch`，由微任务或 `flushSync` 统一处理；模板更新先于用户 `$effect`，顺序由调度器保证。
- **事件委托有明确白名单**：只有 `DELEGATED_EVENTS` 中的事件走根监听器，捕获事件和非冒泡事件走直接监听；根监听同时挂在 target 与 document 上。
- **SSR 与客户端是两套生成目标**：服务端把组件编译成向 `Renderer` 树 push 字符串的代码，请求级状态放在 `SSRState`；`hydrate` 校验起止注释，不匹配时默认清空并回退到 `mount`。

## 背景

```mermaid
flowchart TD
  accTitle: Svelte 5 为何改为运行时建图
  N0["Svelte 4 对象级失效"]
  N1["响应式依赖静态化"]
  N2["Svelte 5 重写"]
  N3["运行时读取时建图"]
  N4["derived 与 effect"]
  N5["执行时收集依赖"]
  N0 -->|"导致重写"| N2
  N1 -->|"导致重写"| N2
  N2 -->|"改为运行时建图"| N3
  N4 -->|"执行时收集"| N5
  N5 -->|"读取时建图"| N3
```

Svelte 5 是**编译器优先**的框架：关键变化不是新增一个 API，而是把响应式从“编译器猜测依赖”改成“运行时读取时建图”。官方在 [Svelte 5 is alive](https://svelte.dev/blog/svelte-5-is-alive) 中把这次重写归因于 Svelte 4 的对象级失效与 `$:` 的依赖静态化问题；[Introducing runes](https://svelte.dev/blog/runes) 则解释了为什么 `$derived` 和 `$effect` 要在执行时收集依赖。

本文以 `sveltejs/svelte` 仓库的 `2185d00`（`svelte@5.63.0`）为准，围绕一个计数器组件追踪编译产物、客户端运行时、事件路径与服务端渲染；关键结论均对照源码和官方文档核对。

需要先划定边界：本文只讨论 `packages/svelte` 这个框架包。路由、数据加载、构建部署与生产服务器由 SvelteKit 或应用自身负责；包内没有常驻服务进程，也没有数据库或持久化存储。文中出现的 `Store` 是内存订阅协议，而 `SSRState` 只在一次 `render` 调用中存在。

## 系统全景

### 一个计数器用例

首屏需要服务端输出可索引的 HTML，浏览器接管后点击按钮要立即更新数字，且服务端不能执行 `console.log` 这类浏览器副作用。构建期、浏览器与服务端之间的**进程边界**，集中体现在这个组件上：

```svelte
<script>
	let count = $state(0);
	const doubled = $derived(count * 2);
	$effect(() => {
		console.log('doubled', doubled);
	});
</script>

<button onclick={() => count++}>+1</button>
<p>{count} / {doubled}</p>
```

下图按进程边界与构建阶段画出从源码到两类运行时的组件关系；实线表示源码级调用或生成依赖，`preprocess` 是可选前置步骤。

```mermaid
flowchart TD
  accTitle: Svelte 从编译到运行的组件边界
  subgraph Build[构建期]
    pre[[预处理器]]:::core
    comp[编译器]:::core
  end
  subgraph Browser[浏览器]
    rt[挂载与响应式]:::core
    dom[DOM 与事件]:::core
  end
  subgraph Server[服务端]
    render[SSR 渲染]:::core
  end
  pre -->|标准化源码| comp
  comp -->|客户端| rt
  comp -->|服务端| render
  rt --> dom
```

图中构建期的 `pre[预处理器]` 不是必由之路：没有使用预处理器时，构建器可以直接把源码交给 `comp[编译器]`。`comp` 不执行组件，它只生成目标 JavaScript；客户端产物在浏览器里由 `mount`/`hydrate` 建立根 effect 与组件上下文，服务端产物则由 `render` 在一次调用内执行并收集字符串。两侧共享同一份分析结果，但不共享运行时状态，这正是它们能在不同进程中分别运行的原因。

```mermaid
flowchart TD
  accTitle: 条件导出如何解析到不同实现
  N0["import svelte"]
  N1["包 exports 配置"]
  N2["browser 条件"]
  N3["default 与 worker 条件"]
  N4["客户端入口"]
  N5["服务端入口"]
  N6["svelte/server 子路径"]
  N7["render"]
  N0 -->|"按条件解析"| N1
  N1 -->|"browser 条件"| N2
  N2 -->|"映射客户端入口"| N4
  N1 -->|"default 与 worker 条件"| N3
  N3 -->|"映射服务端入口"| N5
  N1 -->|"单独子路径"| N6
  N6 -->|"导出 render"| N7
```

包根导出进一步固定了这条分界：`packages/svelte/package.json` 的 `exports["."]` 把 `browser` 映射到客户端入口，把 `default` 和 `worker` 映射到服务端入口；`svelte/server` 单独导出 `render`。因此同一个 `import 'svelte'` 在不同条件解析下可能拿到不同实现。

下表把主要功能映射到子系统、入口、输入输出、状态归属和源码位置；`Store` 是可选互操作层，因此没有画进上面的主链路图。

| 子系统 | 组件与入口 | 调用方 | 输入到输出 | 状态归属 | 源码位置与符号 |
| --- | --- | --- | --- | --- | --- |
| 编译链路 | 预处理器 `preprocess` | 构建插件、CLI、工具链 | 源码与处理器组 → 标准化 code、sourcemap、dependencies | `PreprocessResult` 局部状态，单次调用 | `packages/svelte/src/compiler/preprocess/index.js` |
| 编译链路 | 编译器 `compile` | 构建插件、工具链 | 源码与选项 → JS、CSS、warnings、metadata、AST | 编译器状态每次 `reset`；不保留运行状态 | `packages/svelte/src/compiler/index.js`、`phases/3-transform/index.js` |
| 客户端运行时 | 挂载器 `mount`、`hydrate` | 应用入口 | 组件、target、props、context → exports | `component_root` effect 树、`Boundary`、hydration 游标 | `packages/svelte/src/internal/client/render.js` |
| 客户端运行时 | 响应式图 | 生成代码、`.svelte.js` 中的 runes | 读写信号 → 派生值、effect 调度 | `Source`、`Derived`、`Effect` 的依赖与版本 | `internal/client/reactivity/sources.js`、`deriveds.js`、`runtime.js` |
| 客户端运行时 | 批量调度器 `Batch` | 写入信号、创建 effect | 脏 effect 集合 → DOM 提交与 effect 运行 | `current`、`previous`、`records`、调度队列 | `internal/client/reactivity/batch.js` |
| 客户端运行时 | 事件委托 | 浏览器事件、生成代码 | DOM Event 与处理器映射 → 用户回调 | 元素上的 `event_symbol` 映射、根监听引用计数 | `internal/client/dom/elements/events.js` |
| 服务端渲染 | `render`、`Renderer`、`SSRState` | 应用服务器、SvelteKit | 服务端组件、props → `head`、`body`、CSP hashes | 每请求 `Renderer` 树与 `SSRState`；`ssr_context` 栈 | `internal/server/index.js`、`renderer.js` |
| 状态管理 | `Store` 与 runes 互操作 | 应用代码、旧版组件 | `subscribe`、`set`、`update` → 通知 | 闭包中的订阅者集合、通知队列、`stop` | `store/shared/index.js`、`store/index-client.js` |

这样切分的核心依据是“变化频率”和“可运行环境”不同；合并相邻边界会把代价转移给所有调用方。

| 被切开的边界 | 当前边界的职责 | 如果合并会怎样 |
| --- | --- | --- |
| 预处理与编译 | `preprocess` 异步、可组合，负责语言和工具链适配；`compile` 同步、只接收标准 Svelte 源码 | 编译器会依赖 Sass、Pug 等预处理生态，`compile` 不得不变成异步函数，未使用预处理器的调用方也要承担等待成本 |
| 编译器与运行时 | 编译器知道语法但不执行组件；运行时不知道模板，只处理信号、effect 与 DOM 操作 | 模板解析会进入浏览器包，SSR 也要携带无用的解析逻辑；客户端与服务端更难共享同一分析结论 |
| 挂载器与响应式图 | 挂载器管理根 effect、组件上下文和 hydration；信号图只关心读写与版本，不依赖 DOM | `.svelte.js` 中的 runes 和 `$effect.root` 会被迫依赖组件生命周期或 DOM；自定义渲染器也更难接入 |
| 客户端与 SSR | 两个编译目标、两个入口、两套运行环境；共享分析结果和转义工具 | 要么把 DOM 带进服务端，要么让客户端重复实现模板解释器，最终导致两端输出漂移 |

## 核心组件逐一拆解

### 编译链路子系统

编译链路是一条**三阶段流水线**：`preprocess` 把非标准源码标准化，`compile` 再解析、分析并生成客户端或服务端 JavaScript。前者异步、可组合，后者同步且不调用预处理器；这一差异直接决定了它们不能塞进同一个函数。

下图把两阶段的数据契约映射为 UML 类图。这里没有 data class 的继承关系，表达的是 TypeScript 接口与普通内部对象的结构关系；`PreprocessResult` 是实际存在的类，其余多为类型定义。

```mermaid
classDiagram
  accTitle: 编译链路的数据契约
  class Root {
    +fragment
    +instance
    +module
    +css
  }
  class ComponentAnalysis {
    +root
    +instance
    +template
    +css
    +runes
  }
  class PreprocessResult {
    -source
    +sourcemap_list
    +dependencies
    +to_processed()
  }
  class Processed {
    +code
    +map
    +dependencies
    +attributes
  }
  class CompileResult {
    +js
    +css
    +warnings
    +metadata
    +ast
  }
  PreprocessResult ..> Processed : to_processed
  Root ..> ComponentAnalysis : analyze_component
  ComponentAnalysis ..> CompileResult : transform_component
```

图中的三条虚线是真实函数调用而不是继承：`PreprocessResult.to_processed()` 产出 `Processed`；`Root` 经过 `analyze_component` 变成 `ComponentAnalysis`；`ComponentAnalysis` 经过 `transform_component` 变成 `CompileResult`。类型定义保证字段形状与返回值契约，例如 `CompileResult` 必须带 `js`、`css`、`warnings`、`metadata`；选项合法性、源码语法、runes 模式推断和诊断则由 `validate_component_options`、解析器与分析阶段在运行时检查。

`compile` 的主体没有隐藏的全局解析器，流程就是清理输入、验证选项、解析、分析、转换、挂回 AST：

```js
// 节选：packages/svelte/src/compiler/index.js 中的 compile
// 注释为讲解补充，省略了自定义渲染器选项合并与 TypeScript 节点移除
export function compile(source, options) {
	source = remove_bom(source);
	state.reset({ warning: options.warningFilter, filename: options.filename });
	const validated = validate_component_options(options, '');
	let parsed = _parse(source); // 1. 模板、脚本、样式变成 Root AST

	// ...合并 <svelte:options> 与编译器选项...

	const analysis = analyze_component(parsed, source, combined_options);
	const result = transform_component(analysis, source, combined_options);
	result.ast = to_public_ast(source, parsed, options.modernAst);
	return result;
}
```

`transform_component` 内部按 `options.generate` 选择客户端或服务端生成器；`generate: false` 时跳过打印，只保留 warnings 和 metadata。这个边界让分析只做一次，两种运行时各自生成，避免客户端与服务端语义漂移。

#### 预处理器

`preprocess` 解决的是“源文件里出现 Svelte 不认识的语言”这一问题：它把 `<script>`、`<style>` 和整个 markup 交给外部处理器，按组顺序执行，并维护 **sourcemap 链**与依赖列表。它不是 `compile` 的必经步骤，而是构建插件在调用 `compile` 之前单独调用的异步函数。

下图按一个处理器组内的顺序画出钩子与产物；每个钩子都可选，多个处理器组会重复整轮。

```mermaid
flowchart TD
  accTitle: 预处理器如何串起三类钩子
  A([源码与处理器组]):::entry --> B[markup 钩子]:::core
  B --> C[script 钩子]:::core
  C --> D[style 钩子]:::core
  D --> E[合并 sourcemap]:::store
  E --> F[/Processed/]:::ok
  E --> G[(依赖列表)]:::store
```

`PreprocessResult.update_source` 每次收到新代码都会重置定位器，并把新 sourcemap `unshift` 到列表头部；`to_processed` 再用 `combine_sourcemaps` 合并。依赖会去重后随 `Processed` 返回，供构建器监听。钩子返回空值时表示不修改源码；返回 `attributes` 时，`processed_tag_to_code` 会同时重写标签属性并修正偏移。失败路径就是异常向上传播，没有编译器内部的回滚状态。

```js
// 节选：packages/svelte/src/compiler/preprocess/index.js 中的 preprocess
// 注释为讲解补充
export default async function preprocess(source, preprocessor, options) {
	const filename = (options && options.filename) || preprocessor.filename;
	const preprocessors = Array.isArray(preprocessor) ? preprocessor : [preprocessor];
	const result = new PreprocessResult(source, filename);

	for (const preprocessor of preprocessors) {
		if (preprocessor.markup) {
			result.update_source(await process_markup(preprocessor.markup, result));
		}
		if (preprocessor.script) {
			result.update_source(await process_tag('script', preprocessor.script, result));
		}
		if (preprocessor.style) {
			result.update_source(await process_tag('style', preprocessor.style, result));
		}
	}

	return result.to_processed();
}
```

这里的关键不变量是“每轮转换后的代码、定位器和 sourcemap 必须一一对应”；`PreprocessResult` 把这三者放在同一个对象里，防止处理器链把位置映射弄丢。`dependencies` 的收集则保证构建器在外部文件变化时重新编译，而不是只盯着 `.svelte` 文件的时间戳。

##### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 可迁移实践 | 把语言适配做成异步、可组合的前置钩子，编译器只接收标准化源码。 |
| 适用条件与代价 | 源文件包含 TypeScript、Sass、Pug 等多语法时适用；代价是 sourcemap 链和依赖跟踪更复杂。 |
| 更简单替代 | 只支持原生 JS/CSS，或把预处理放到 Svelte 之前；可减少映射合并，但会失去 Svelte 专用的 markup 钩子。 |
| 最小契约与防故障 | 按组顺序执行 `markup → script → style`，保留 `map` 与 `dependencies`；防止编辑后位置漂移和构建器漏掉依赖。 |
| 边界测试与预期 | 连跑两组预处理器，断言最终 sourcemap 能定位回原始行，且 `dependencies` 去重后包含两个外部文件。 |

#### 编译器

```mermaid
flowchart TD
  accTitle: compile 如何产出结果并隔离差异
  N0["源码与选项"]
  N1["compile"]
  N2["js 与 css"]
  N3["warnings 与 metadata"]
  N4["AST 与分析结果"]
  N5["前两阶段"]
  N6["第三阶段"]
  N7["客户端与服务端差异"]
  N0 -->|"输入"| N1
  N1 -->|"先执行"| N5
  N5 -->|"共享"| N4
  N4 -->|"进入"| N6
  N6 -->|"仅在此产生差异"| N7
  N1 -->|"输出"| N2
  N1 -->|"输出"| N3
  N1 -->|"输出 AST"| N4
```

`compile` 负责把标准 Svelte 组件变成目标 JavaScript，并处理作用域、runes 模式、CSS 裁剪和代码打印。它接收源码与选项，输出 `js`、`css`、`warnings`、`metadata` 和 AST；失败时抛出编译错误，警告则进入结果数组。客户端与服务端的差异被限制在第三阶段，前两阶段共享 AST 和分析结果。

下图按控制流画出三个阶段与 `generate` 分支；`generate: false` 只做检查，不打印代码。

```mermaid
flowchart TD
  accTitle: compile 的三个阶段
  A([源码输入]):::entry --> B[解析 parse]:::core
  B --> C[分析 analyze]:::core
  C --> D{生成模式}:::core
  D -->|客户端| E[客户端生成]:::core
  D -->|服务端| F[服务端生成]:::core
  D -->|仅检查| G[跳过打印]:::warn
  E --> H[/JS 与 CSS/]:::ok
  F --> H
```

解析阶段产出 `Root`，其中分别保存 `fragment`、`instance`、`module`、`css`；分析阶段建立作用域、识别绑定类型、推断 runes 模式、收集事件委托元数据并计算 CSS 作用域；转换阶段把 AST 上的每个节点交给对应 visitor，最后用 `esrap` 打印并合并预处理 sourcemap。`generate` 在转换入口处分支，因此分析阶段的结论对两种目标完全一致。

```js
// 节选：packages/svelte/src/compiler/phases/3-transform/index.js 中的 transform_component
// 注释为讲解补充，省略了 sourcemap 细节
export function transform_component(analysis, source, options) {
	if (options.generate === false) {
		return { js: null, css: null, warnings: state.warnings, metadata: { runes: analysis.runes }, ast: null };
	}

	const program = options.generate === 'server'
		? server_component(analysis, options)
		: client_component(analysis, options);

	const js = print(program, ts({ comments: analysis.comments }), {
		sourceMapContent: source,
		sourceMapSource: js_source_name
	});
	merge_with_preprocessor_map(js, options, js_source_name);

	const css = analysis.css.ast && !analysis.inject_styles
		? render_stylesheet(source, analysis, options)
		: null;

	return { js, css, warnings: state.warnings, metadata: { runes: analysis.runes }, ast: null };
}
```

::principle[共享分析结果，按目标生成代码]

同一份 `Counter.svelte` 在两个目标下的形态差异很明显：

| 能力 | 客户端生成 | 服务端生成 |
| --- | --- | --- |
| `$state` | `$.state(0)` 信号对象，读取要走 `$.get` | 普通局部变量 `let count = 0` |
| `$derived` | `$.derived(() => ...)`，按需重算 | `$.derived(() => ...)`，在一次渲染内记忆化 |
| 模板 | `$.template_effect` 与 `set_text` 等 DOM 操作 | `$$renderer.push` 字符串与 `$.escape` |
| `$effect` | `$.user_effect`，在浏览器挂载后运行 | 生成代码中直接省略，不在 SSR 执行 |
| 事件 | `$.delegated` 登记，模块末尾 `$.delegate` 注册事件名 | 不输出事件处理器，HTML 中只保留静态标记 |

##### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 可迁移实践 | 把目标运行时的差异下沉到代码生成器，共享同一份分析与 AST。 |
| 适用条件与代价 | 同时支持浏览器、SSR 或自定义渲染器时适用；代价是每个 visitor 要维护目标差异，快照测试成本上升。 |
| 更简单替代 | 只生成客户端代码，SSR 另写模板解释器；实现快，但两套语义容易漂移。 |
| 最小契约与防故障 | `generate` 只决定生成目标，不改分析结果；两种产物必须来自同一 `ComponentAnalysis`，防止 rune、模板和转义规则在两端不一致。 |
| 边界测试与预期 | 对同一 `Counter` 分别以 `client`、`server` 编译：客户端含 `$.state`、`$.derived` 与 `$.user_effect`；服务端不含 `$effect`，模板输出转义后的 `0 / 0`。 |

### 子系统总结：编译链路

预处理器负责把输入标准化，编译器负责把标准化源码生成目标模块；两者通过 `Processed` 和 `Root` 两个数据契约衔接，不共享可变状态。==分析只做一次，生成按目标分叉==，同一份组件语义因此能在构建期被验证并投影到两个运行时。

#### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 分工 | `preprocess` 处理外部语言与 sourcemap；`compile` 处理解析、分析、转换和打印。 |
| 共同保证 | 客户端与服务端共享分析结论；源文件位置可通过 sourcemap 追溯；诊断随编译结果返回。 |
| 设计取舍 | 选择“编译器优先”而非“运行时模板解释器”：构建期多次生成换取更小的运行时和更确定的输出。 |
| 可迁移实践 | 先定义中间数据契约，再拆阶段；每个阶段只消费上一个阶段的产物。 |
| 条件与代价 | 适合需要多目标生成或静态检查的框架；代价是阶段边界多、快照与错误信息维护成本高。 |
| 最小契约与边界测试 | 契约是 `Root → ComponentAnalysis → CompileResult` 可重复、无隐藏状态；测试连续编译两个组件，断言警告和结果互不污染。 |

### 客户端运行时子系统

客户端运行时负责把编译产物变成可交互的页面。它由四个职责不同的部分构成：挂载器建立根 effect 与组件上下文，响应式图维护信号与依赖，批量调度器决定何时提交更新，事件委托把浏览器事件路由回元素处理器。四者共享浏览器内存中的 effect 树，但不共享 DOM 之外的持久状态。

#### 挂载与 Hydration

`mount` 与 `hydrate` 都从应用入口调用，但前者创建 DOM，后者复用 SSR 节点。两者共用 `_mount` 和 `_mount_inner` 的根 effect、组件上下文与事件委托安装逻辑；`hydrate` 额外维护全局游标和失败恢复。

下图追踪一次成功的 `mount`：组件先执行并登记委托处理器，挂载器最后安装根监听器；用户 `$effect` 则推迟到后续微任务。

```mermaid
sequenceDiagram
  accTitle: mount 创建根 effect 与委托监听的时序
  box 浏览器
    participant App as 应用入口
    participant Render as 挂载器
    participant Comp as 组件
    participant DOM as DOM
    participant Events as 事件表
  end
  App->>Render: mount 组件与 target
  Render->>Render: 创建 component_root
  Render->>Comp: 传入 anchor 与 props
  Comp->>DOM: 创建节点并插入
  Comp->>Events: 登记委托处理器
  Comp-->>Render: 返回 exports
  Render->>Events: 安装根监听器
  Render-->>App: 返回 exports
  Note over Render,Events: 用户 Effect 在后续微任务中运行
```

挂载器在 `component_root` 内创建**根 effect**，再用 `Boundary` 包住组件执行；`push` 建立组件上下文，合并 `context` 与 `events` 后调用编译生成的组件函数。组件成功返回后才调用 `listen_to_delegated_events(target)`，因此挂载抛错时不会留下根监听器；卸载函数则会停止监听并移除 anchor。需要注意，`mount` 返回 exports 不代表用户 effect 已执行；官方文档明确说明 effect、`onMount` 回调和 action 不会在 `mount` 期间运行，测试中可以用 `flushSync` 或 `tick` 等待。

```js
// 节选：packages/svelte/src/internal/client/render.js 中的 _mount_inner
// 注释为讲解补充，省略了 hydration 结束标记检查与清理细节
var unmount = component_root(() => {
	var anchor_node = anchor ?? append_child(target, create_anchor());

	new Boundary(anchor_node, { pending: () => {} }, (anchor_node) => {
		push({});
		var ctx = component_context;
		if (context) ctx.c = context;
		if (events) props.$$events = events;
		if (hydrating) assign_nodes(anchor_node, null);

		should_intro = intro;
		component = Component(anchor_node, props) || mark_as_component();
		should_intro = true;
		pop();
	}, transformError);

	// 组件成功返回后再安装，失败时不会留下根监听器
	var stop_listening = renderer ? null : listen_to_delegated_events(target);
	return () => {
		stop_listening?.();
		// 移除 anchor 节点
	};
});
```

```mermaid
stateDiagram-v2
  accTitle: hydrate 如何校验并处理错位
  state "hydrate" as N0
  state "SSR 起始注释" as N1
  state "组件复用节点" as N2
  state "游标校验" as N3
  state "游标错位" as N4
  state "可恢复错误分支" as N5
  N0 --> N1 : 先找到
  N1 --> N2 : 找到后复用
  N2 --> N3 : 校验
  N3 --> N4 : 发现错位
  N4 --> N5 : 进入
```

`hydrate` 多了一层**校验与恢复状态机**：它先找到 SSR 输出的起始注释，再驱动组件复用节点；任何游标错位都进入可恢复错误分支。

```mermaid
stateDiagram-v2
  accTitle: hydrate 的校验与回退状态
  [*] --> 查找标记
  查找标记 --> 水合中: 找到标记
  查找标记 --> 遇错: 未找到
  水合中 --> 成功: 标记匹配
  水合中 --> 遇错: 标记不匹配
  水合中 --> 失败: 诊断错误
  遇错 --> 回退挂载: 可恢复
  遇错 --> 失败: 禁止恢复
  成功 --> [*]
  回退挂载 --> [*]
  失败 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 查找标记 | 调用 `hydrate` | 扫描 `target` 首个子节点，寻找 `<!--[-->`；找不到即抛 `HYDRATION_ERROR` | 检查服务端是否输出 hydration 标记；不要对普通 HTML 调用 `hydrate` |
| 水合中 | 找到起始标记 | 设置 `hydrating` 与 `hydrate_node` 游标，`_mount` 复用现有节点；默认不播放入场动画 | 需要动画时显式传 `intro: true` |
| 成功 | 组件执行后游标停在 `<!--]-->` | 保留服务端 DOM，绑定事件与 effect，返回 exports | 用 `tick` 或 `flushSync` 等待 effect |
| 遇错 | 游标不匹配或组件抛出非 Svelte 错误 | 发出 hydration mismatch 警告并抛 `HYDRATION_ERROR` | 测试中可用 `recover: false` 让失败直接暴露 |
| 回退挂载 | `recover` 不为 `false` | 清空 `target`，改走 `mount`；原有 DOM 状态和输入会丢失 | 仅在可以接受整块重挂载时使用 |
| 失败 | `recover: false` 或 Svelte 自身诊断错误 | 抛错并停止；`recover: false` 时不会先清空 `target` | 修复服务端与客户端的分支差异或标记 |

::warning[默认恢复会清空 target，已有 DOM 状态和用户输入会丢失]

```mermaid
flowchart TD
  accTitle: hydrate 异常的分流与恢复
  N0["hydrate"]
  N1["Svelte 诊断错误"]
  N2["直接重抛"]
  N3["普通错误"]
  N4["console.warn"]
  N5["recover"]
  N6["hydration_failed"]
  N7["恢复 hydrating 与游标"]
  N0 -->|"URL 匹配诊断错误"| N1
  N1 -->|"直接重抛"| N2
  N2 -->|"finally 收尾"| N7
  N0 -->|"其他错误"| N3
  N3 -->|"先警告"| N4
  N4 -->|"随后判断"| N5
  N5 -->|"抛 hydration_failed"| N6
  N5 -->|"回退后 finally"| N7
  N6 -->|"finally 恢复"| N7
  N0 -->|"成功或 finally"| N7
```

`hydrate` 的异常处理有三个层次：Svelte 自身的诊断错误（URL 以 `https://svelte.dev/e/` 开头）直接重抛；普通错误先 `console.warn`；随后按 `recover` 决定回退还是抛 `hydration_failed`。无论成功失败，`finally` 都恢复进入前的 `hydrating` 状态与游标，避免污染同一页面中的后续挂载。

```js
// 节选：packages/svelte/src/internal/client/render.js 中的 hydrate
// 注释为讲解补充，省略 async 批次提交与自定义渲染器细节
try {
	var anchor = get_first_child(target);
	while (anchor && (node_type(anchor) !== COMMENT_NODE || get_node_value(anchor) !== HYDRATION_START)) {
		anchor = get_next_sibling(anchor);
	}
	if (!anchor) throw HYDRATION_ERROR;

	set_hydrating(true);
	set_hydrate_node(anchor);
	const instance = _mount(component, { ...options, anchor });
	set_hydrating(false);
	return instance;
} catch (error) {
	// Svelte 自己的诊断错误不当作 hydration 失败处理
	if (error instanceof Error && error.message.split('\n').some((line) => line.startsWith('https://svelte.dev/e/'))) {
		throw error;
	}
	if (error !== HYDRATION_ERROR) console.warn('Failed to hydrate: ', error);
	if (options.recover === false) e.hydration_failed();

	clear_text_content(target);
	set_hydrating(false);
	return mount(component, options);
} finally {
	set_hydrating(was_hydrating);
	set_hydrate_node(previous_hydrate_node);
}
```

##### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 可迁移实践 | 让服务端与客户端共享一份可见的边界标记，失败时在边界内显式降级，而不是静默补丁。 |
| 适用条件与代价 | 需要 SSR 首屏且能接受 hydration 校验成本；代价是模板必须保留注释标记，失败回退会丢失已有 DOM 状态。 |
| 更简单替代 | 纯客户端用 `mount`，或 SSR 后只输出静态 HTML 而不 `hydrate`；实现更简单，但没有交互接管。 |
| 最小契约与防故障 | 起止标记必须成对且游标对齐；回退前清空 `target`；`recover: false` 必须抛错；防止半水合页面、重复事件绑定和状态错位。 |
| 边界测试与预期 | 构造 SSR 标记与客户端分支不一致的组件：默认 `hydrate` 清空并回退成可交互页面；`recover: false` 抛错且不重挂载；成功后点击按钮只触发一次处理器。 |

#### 响应式图

响应式图采用**推拉式响应式**，把“值”和“读取值的计算过程”分开：`Source` 保存可变值，`Derived` 保存惰性计算结果，`Effect` 保存需要重新执行的副作用。三者不是继承自同一套类库，而是共享字段形状和标志位的普通对象；下面的 UML 类图映射了 TypeScript 接口关系。

```mermaid
classDiagram
  accTitle: 客户端响应式对象的类型关系
  class Signal {
    <<interface>>
    +f
    +wv
  }
  class Value {
    <<interface>>
    +v
    +equals
    +reactions
    +rv
  }
  class Reaction {
    <<interface>>
    +fn
    +deps
    +dv
    +edges
  }
  class Derived {
    <<interface>>
    +parent
    +effects
    +mv
  }
  class Effect {
    <<interface>>
    +teardown
    +nodes
    +first
    +last
  }
  class Batch {
    +current
    +previous
    +records
  }
  class BatchValue {
    <<interface>>
    +v
    +wv
    +e
    +assigned
  }
  class BatchRecord {
    <<interface>>
    +deps
    +dv
  }
  Signal <|-- Value
  Signal <|-- Reaction
  Value <|-- Derived
  Reaction <|-- Derived
  Reaction <|-- Effect
  Batch o-- BatchValue
  Batch o-- BatchRecord
  Batch ..> Effect : schedule
```

`Derived` 同时连到 `Value` 和 `Reaction`，表示它既能被其他 reaction 读取，又能作为 reaction 被标记和调度；`Effect` 只继承 `Reaction`，所以它不是可读的值。`Source` 在源码中是 `Value` 的类型别名，图中没有重复列出。类型只保证“有 `deps` 就能存依赖、有 `first/last` 就能挂子 effect”；真正约束行为的是 `is_current` 对 `deps` 与 `dv` 的版本比较、`is_dirty` 对标志位的检查，以及 `check_mutation` 对派生内写入的拒绝。

`source` 结构非常小，但 `get` 会在读取瞬间把信号登记到当前 reaction 的读栈；当前读栈支持复用上一次的前缀，避免每次重跑都重建整张依赖数组。

```js
// 简化示意：sources.js 中的 source 与 runtime.js 中的 get
// 注释为讲解补充，省略 destroyed、current_sources 等保护分支
export function source(v, stack) {
	return { f: 0, v, reactions: null, equals, rv: 0, wv: 0 };
}

export function get(signal) {
	var flags = signal.f;
	var is_derived = (flags & DERIVED) !== 0;

	// 当前有 reaction 且不在 untrack 中：把读取位置记入依赖前缀
	if (active_reaction !== null && !untracking) {
		var deps = active_reaction.deps;
		if ((active_reaction.f & REACTION_IS_UPDATING) !== 0 && signal.rv < read_start) {
			if (read_start !== 1) read_stack.push(signal.rv);
			signal.rv = read_end++;
			if (new_deps !== null) new_deps.push(signal);
			else if (deps === null || deps[signal.rv - read_start] !== signal) new_deps = [signal];
		}
	}

	// 读取派生值：必要时在这里按依赖版本重算
	if (is_derived) update_derived(signal);
	if ((signal.f & ERROR_VALUE) !== 0) throw signal.v;
	return signal.v;
}
```

```mermaid
flowchart TD
  accTitle: deps 如何裁剪旧依赖
  N0["deps"]
  N1["读到的版本"]
  N2["new_deps"]
  N3["实际读取的信号"]
  N4["条件分支切换"]
  N5["旧依赖被裁剪"]
  N0 -->|"每个依赖对应"| N1
  N3 -->|"写入 new_deps"| N2
  N2 -->|"更新依赖集"| N0
  N4 -->|"切换后裁剪"| N5
  N5 -->|"裁剪后更新"| N0
```

这段代码守住了两个不变量：`deps` 中每个依赖都对应一个读到的版本，`new_deps` 只记录本次运行实际读取的信号；因此条件分支切换后，旧的依赖会被裁剪，不会留下幽灵订阅。`check_mutation` 还会在 runes 模式下阻止在 `$derived` 内写入它没有读取的状态，避免派生值在重算过程中制造新的写入源。

##### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 可迁移实践 | 把值对象与计算对象分离，让计算对象同时具备“可被读取的值”和“可被调度的 reaction”两种身份。 |
| 适用条件与代价 | 依赖图大、更新频率高时收益明显；代价是 flags、版本数组、读栈等隐式状态调试困难。 |
| 更简单替代 | 状态变化后重跑整个组件，或用不可变整树 diff；实现简单，但大组件和频繁局部更新成本高。 |
| 最小契约与防故障 | `deps` 与 `dv` 同序等长；读栈在重跑时可复用前缀；`untrack` 不登记依赖；防止旧依赖残留、漏更新和派生内写状态引发的循环。 |
| 边界测试与预期 | effect 按条件只读取 `a` 或 `b`；切换分支后修改未读取的那个信号，effect 不应重跑；修改当前读取的信号必须重跑。 |

#### 批量调度器

```mermaid
flowchart TD
  accTitle: Batch 如何合并写入与提交
  N0["Batch"]
  N1["同一轮写入与 effect 调度"]
  N2["批次提交"]
  N3["DOM"]
  N4["写入记账"]
  N5["mark"]
  N6["脏状态"]
  N7["flush"]
  N0 -->|"收集同轮任务"| N1
  N0 -->|"采用"| N2
  N2 -->|"避免每次赋值刷新"| N3
  N1 -->|"写入先记账"| N4
  N4 -->|"触发标记"| N5
  N5 -->|"沿反应边推送"| N6
  N6 -->|"驱动重算"| N7
  N7 -->|"完成提交"| N2
```

`Batch` 把同一轮的写入与 effect 调度收集起来，用**批次提交**避免每个赋值都立即刷新 DOM。写入先记账，`mark` 只负责把脏状态沿反应边推下去，真正的重算与提交在 `flush` 中完成。下面的流程图对应默认同步模式；开启 `experimental.async` 后，批次会拆成多个视图，但 `capture → mark → flush` 的主骨架不变。

```mermaid
flowchart TD
  accTitle: 写入到 Batch 提交流程
  A([写入 Source]):::entry --> B[记录新值与旧值]:::core
  B --> C[标记为脏]:::core
  C --> D[收集 Effect]:::core
  D --> E[微任务批量提交]:::async
  E --> F[按树检查版本]:::core
  F --> G[提交 DOM 并运行]:::ok
```

`internal_set` 在值确实变化时调用 `Batch.ensure()`；如果当前没有批次，`ensure` 会创建 `Batch` 并排队一个微任务。`capture` 把新值、旧值、版本号写进 `current` 和 `previous`，然后把源标记为脏；`mark` 递归遍历 `reactions`，对派生的传播使用 `mv` 戳避免菱形依赖被重复标记。`flushSync` 会跳过微任务直接调用 `flush_sync`，在测试或需要同步读 DOM 时使用。

```js
// 简化示意：packages/svelte/src/internal/client/reactivity/batch.js 中的 capture 与 mark
// 注释为讲解补充，省略 previous、assigned、async 等记账字段
capture(source, value, same, error = false, updated_during_traversal = null) {
	var entry = {
		v: value,
		wv: same ? source.wv : increment_write_version(),
		e: error
	};
	this.current.set(source, entry);
	if (same) return;
	mark_version++;
	this.mark(source, DIRTY, updated_during_traversal);
}

mark(signal, status, updated_during_traversal = null) {
	var reactions = signal.reactions;
	if (reactions === null) return;
	for (var i = 0; i < reactions.length; i++) {
		var reaction = reactions[i];
		var flags = reaction.f;
		if ((flags & DERIVED) !== 0) {
			if ((flags & DIRTY) === 0) set_signal_status(reaction, status);
			if (reaction.mv !== mark_version) {
				reaction.mv = mark_version;
				this.mark(reaction, MAYBE_DIRTY, updated_during_traversal);
			}
		} else if ((flags & DIRTY) === 0) {
			this.schedule(reaction, status);
		}
	}
}
```

```mermaid
flowchart TD
  accTitle: flush 如何提交并防止死循环
  N0["flush 遍历"]
  N1["提交回调（分支进出）"]
  N2["模板更新"]
  N3["用户 effect"]
  N4["effect_update_depth"]
  N5["错误边界"]
  N6["effect 互相写入"]
  N0 -->|"遍历后先执行"| N1
  N1 -->|"再执行"| N2
  N2 -->|"最后执行"| N3
  N0 -->|"超过 1000 次"| N4
  N4 -->|"交给错误边界"| N5
  N3 -->|"可能造成"| N6
  N6 -->|"造成死循环"| N0
```

`flush` 的提交点在一次完整遍历之后：先执行提交回调（分支的进入/退出），再执行模板更新，最后运行用户 effect。遍历超过 1000 次会触发 `effect_update_depth_exceeded` 并交给错误边界，防止 effect 互相写入造成死循环。

```mermaid
flowchart TD
  accTitle: effect 抛错后如何恢复与接管
  N0["effect"]
  N1["update_reaction"]
  N2["错误处理"]
  N3["读栈与当前 reaction"]
  N4["调度器"]
  N5["错误边界"]
  N0 -->|"抛出错误"| N1
  N1 -->|"先走错误处理"| N2
  N2 -->|"再恢复"| N3
  N2 -->|"异常交给错误边界"| N5
  N4 -->|"不回滚已完成写入"| N5
```

错误从 effect 内部抛出时，`update_reaction` 会先走错误处理，再恢复读栈与当前 reaction；因此一次失败的 effect 不会把运行时上下文留给下一次更新。::warning[调度器不会回滚已完成的写入，错误边界只能接管异常]

##### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 可迁移实践 | 写入先记前值/新值与版本，再统一 flush；把同一事件循环中的多次写入合并成一次提交。 |
| 适用条件与代价 | 一个事件或异步回调会连续修改多个状态时适用；代价是写入后 DOM 不会立刻变化，调用方必须用 `tick` 或 `flushSync` 等待。 |
| 更简单替代 | 每次写入同步更新 DOM，或直接重渲染整个组件；实现简单，但容易抖动、重入和出现中间态。 |
| 最小契约与防故障 | `current` 与 `previous` 可回放；派生传播用版本去重；模板更新先于用户 effect；防止中间态、菱形重复执行和无限循环。 |
| 边界测试与预期 | 事件处理器连续两次 `count++`：未 `await tick` 前 DOM 仍是旧值，`await tick` 后只变一次；`$effect` 只观察到最终值。effect 内持续写回同一状态时应抛 `effect_update_depth_exceeded`。 |

#### 事件委托

**事件委托**把“每个元素一个监听器”改成“应用根一个监听器，按事件路径查处理器”。编译器只对 `DELEGATED_EVENTS` 白名单中的事件生成 `$.delegated`，其余事件保留直接监听。下图给出一次点击从目标冒泡到根监听器、再到元素处理器的路径。

```mermaid
flowchart TD
  accTitle: 委托事件如何从根监听器到达元素处理器
  A([点击按钮]):::entry --> B[事件冒泡到根]:::core
  B --> C[根与文档监听]:::core
  C --> D[查元素事件表]:::core
  D --> E[按路径调用处理器]:::core
  E --> F{传播被截断}:::warn
  F -->|是| G([标记停止边界]):::danger
  F -->|否| H([继续上层]):::ok
```

根监听器同时挂在 `target` 与 `document`：`target` 上的监听器保证事件在到达 `target` 后被外层内容截断时仍能被捕获，`document` 上的监听器兜住被手工移出 `target` 的节点（例如 portal）。`delegated` 只把处理器写进元素上的 `event_symbol` 映射；真正的执行发生在 `handle_event_propagation`，它用 `composedPath()` 逐层查找，遇到 `cancelBubble` 就停下并记录停止边界。嵌套挂载的应用用 `event_symbol` 标记已处理节点，避免同一事件被重复分发。

::warning[手动 stopPropagation 会截断委托链，优先使用 svelte/events 的 on]

```js
// 简化示意：packages/svelte/src/internal/client/dom/elements/events.js 中的 listen_to_delegated_events
// 注释为讲解补充，省略引用计数递减细节
export function listen_to_delegated_events(target) {
	var registered_events = new Set();

	var event_handle = (events) => {
		for (var i = 0; i < events.length; i++) {
			var event_name = events[i];
			if (registered_events.has(event_name)) continue;
			registered_events.add(event_name);

			// 目标监听器防止外层截断；document 监听器兜住被移出 target 的节点
			for (const node of [target, document]) {
				var counts = delegated_listeners.get(node) ?? new Map();
				delegated_listeners.set(node, counts);
				var count = counts.get(event_name) ?? 0;
				if (count === 0) {
					node.addEventListener(event_name, handle_event_propagation, { passive: is_passive_event(event_name) });
				}
				counts.set(event_name, count + 1);
			}
		}
	};

	event_handle(array_from(all_registered_events));
	root_event_handles.add(event_handle);
	return () => root_event_handles.delete(event_handle);
}
```

哪些事件走委托、哪些走直接监听，由编译器在分析阶段决定：

| 场景 | 生成方式 | 原因 |
| --- | --- | --- |
| `click`、`input`、`keydown` 等白名单事件 | `$.delegated` + 模块末尾 `$.delegate([...])` | 可冒泡，且数量多，适合根上统一处理 |
| `onclickcapture` 这类捕获事件 | `$.event` 直接监听 | 捕获阶段在目标前发生，不能等根监听 |
| `mouseenter`、`scroll` 等不在白名单的事件 | `$.event` 直接监听 | 不冒泡或传播语义不同，委托会改变触发时机 |
| 手动 `addEventListener` 与 `stopPropagation` | 可能绕过或截断委托链 | 官方文档建议改用 `svelte/events` 的 `on` 来保持顺序 |

##### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 可迁移实践 | 对高频冒泡事件用根监听加元素映射，其他事件保留直接监听。 |
| 适用条件与代价 | 页面有大量重复元素或频繁挂载列表时适用；代价是事件顺序、截断、非冒泡与 portal 边界更复杂。 |
| 更简单替代 | 每个元素直接 `addEventListener`，或统一用 `on()`；更直观，但监听器数量和初始化成本更高。 |
| 最小契约与防故障 | 根监听引用计数、target 与 document 双挂、停止传播标记、处理器执行时清空 active reaction；防止卸载残留、嵌套应用重复触发和事件改动运行时上下文。 |
| 边界测试与预期 | 子元素处理器调用 `stopPropagation`，父级委托处理器不执行；把元素移到 `target` 外再派发可冒泡事件，document 兜底仍调用一次；卸载后计数归零。 |

### 子系统总结：客户端运行时

挂载器负责根生命周期与 hydration，响应式图负责依赖与版本，`Batch` 负责调度和提交，事件委托负责把浏览器事件送回元素处理器。四者共同保证的是：==effect 只在根建立后运行，写入按批次提交==，事件处理器不在另一个 reaction 的上下文中执行，卸载能回收监听与 effect。

#### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 分工 | `mount/hydrate` 建根与上下文；`Source/Derived/Effect` 建图；`Batch` 排队与提交；事件系统分发 DOM 事件。 |
| 共同保证 | 生命周期顺序、更新合并、事件执行上下文干净、卸载清理。 |
| 设计取舍 | 选择运行时的细粒度图而不是编译期静态依赖；选择白名单委托而不是全部事件委托。 |
| 可迁移实践 | 把“生命周期、状态调度、事件分发”拆成可替换层，层间只通过显式的 root、queue 和 handler 表通信。 |
| 条件与代价 | 适合交互复杂、多实例挂载的页面；代价是更新跨微任务，调试时要理解 flush 与 hydration 游标。 |
| 最小契约与边界测试 | 根 effect 拥有全部子 effect；卸载必须移除根监听并销毁 effect；测试挂载后 effect 不立即运行，`tick` 后运行，卸载后计数归零。 |

### 服务端渲染子系统

```mermaid
flowchart TD
  accTitle: render 如何收集渲染树输出
  N0["render"]
  N1["Renderer 渲染树"]
  N2["节点"]
  N3["head/body 字符串"]
  N4["子节点"]
  N5["请求结束"]
  N6["head、body 与 CSP"]
  N0 -->|"创建"| N1
  N1 -->|"组成"| N2
  N2 -->|"收集"| N3
  N2 -->|"等待"| N4
  N4 -->|"同步或 Promise 返回"| N2
  N1 -->|"请求结束时"| N5
  N5 -->|"收集生成"| N6
```

服务端渲染的入口是 `svelte/server` 的 `render(component, options)`。它不挂载 DOM，而是创建一棵 **Renderer 渲染树**：每个节点负责收集自己 `type` 为 `head` 或 `body` 的字符串，子节点可以同步返回，也可以返回 Promise。请求结束时，树被收集成 `head`、`body` 和 CSP hashes。

下图把渲染树和请求级状态映射成 UML 类图；`Renderer` 的组合关系表示它的 `#out` 中可以继续挂 `Renderer`。

```mermaid
classDiagram
  accTitle: SSR 渲染树与请求级状态
  class RenderResult {
    +head
    +body
    +hashes
    +then()
  }
  class Renderer {
    +type
    +global
    +local
    +promise
    +child()
    +push()
    +head()
  }
  class SSRState {
    +mode
    +csp
    +uid
    +css
    +title
  }
  class SSRContext {
    +p
    +c
    +r
    +i
  }
  RenderResult ..> Renderer : 创建渲染树
  Renderer *-- Renderer : out 子节点
  Renderer --> SSRState : 共享 global
  Renderer ..> SSRContext : 请求栈
```

`RenderResult` 把同步与异步两条路径都包装成 thenable：读取 `body` 会触发同步路径，`await render(...)` 在异步标志开启时触发异步路径。`Renderer` 自身只保存内容数组、类型、共享的 `global` 与浅拷贝的 `local`；`child` 创建子节点时会把 `ssr_context` 复制成 `{ ...ssr_context, p, c: null, r: child }`，因此嵌套组件能访问父上下文，但不会继承兄弟组件的局部 context。类型保证 `#out` 只会收到字符串或 `Renderer`，而“子函数是否返回 Promise”只能由运行时用 `instanceof Promise` 判断；同步模式遇到 Promise 会直接抛 `await_invalid`。

```js
// 简化示意：packages/svelte/src/internal/server/renderer.js 中的 RenderResult 与 Renderer
// 注释为讲解补充，省略部分错误处理分支
static render(component, options = {}) {
	return new RenderResult(
		() => Renderer.#render(component, options),
		() => init_render_context().then(() =>
			with_render_context(() => Renderer.#render_async(component, options))
		)
	);
}

static #render(component, options) {
	var previous_context = ssr_context;
	const renderer = Renderer.#create('sync', options);
	let result, render_error, failed = false;
	try {
		try {
			Renderer.#open_render(renderer, component, options);
			result = Renderer.#close_render(renderer.#collect_content(), renderer);
		} catch (error) {
			render_error = error;
			failed = true;
		}
		renderer.#run_on_destroy(failed);
		if (failed) throw render_error;
		return result;
	} finally {
		renderer.global.abort();
		set_ssr_context(previous_context);
	}
}
```

```mermaid
flowchart TD
  accTitle: Renderer 如何收集内容并清理
  N0["SSRState"]
  N1["Renderer"]
  N2["collect_content"]
  N3["close_render"]
  N4["head"]
  N5["run_on_destroy"]
  N6["清理回调"]
  N7["渲染错误"]
  N0 -->|"提供 title 与 CSS"| N3
  N1 -->|"递归拼接字符串"| N2
  N1 -->|"收集后调用"| N3
  N3 -->|"注入 title 与 CSS"| N4
  N1 -->|"内容收集后调用"| N5
  N5 -->|"按组件深度倒序执行"| N6
  N6 -->|"不覆盖渲染错误"| N7
```

`SSRState` 是每次 `render` 的**请求级状态**：`mode`、CSP、`uid` 生成器、CSS 集合、标题、待处理 Promise 集合与中止控制器都在这里。`Renderer` 的 `#collect_content` 递归拼接字符串，`#close_render` 再把 `title` 与 CSS 注入 `head`；`#run_on_destroy` 在所有内容收集后按组件深度倒序执行清理，清理回调的错误不会覆盖已经发生的渲染错误。

##### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 可迁移实践 | 把一次请求的内容收集建成树，而不是一个全局字符串缓冲；每个子树都能独立等待、失败和替换。 |
| 适用条件与代价 | 需要同时支持同步/异步组件、局部错误边界和嵌套 head 时适用；代价是每个节点要跟踪 Promise、context 与清理回调。 |
| 更简单替代 | 全同步字符串拼接；实现简单，但无法等待异步子组件，错误边界也只能整体失败。 |
| 最小契约与防故障 | 每个 `Renderer` 拥有独立的 `out` 与 `type`，`global` 只在请求内共享；收集完成后执行 `onDestroy`；失败先 abort 再 settle；防止请求串状态与异步悬挂。 |
| 边界测试与预期 | 并发 `render` 同一组件两次、props 不同，断言 `head`/`body` 相互隔离；子组件抛错并配置 `failed` 时，只替换该子树，其余内容保留。 |

### 子系统总结：服务端渲染

```mermaid
classDiagram
  accTitle: 一次 render 如何保证输出与隔离
  class N0["render"]
  class N1["Renderer"]
  class N2["SSRState"]
  class N3["SSRContext"]
  class N4["输出"]
  class N5["组件树和 props"]
  class N6["异步工作"]
  class N7["错误边界"]
  N0 ..> N1 : 把请求交给
  N0 ..> N2 : 只共享本次 SSRState
  N1 ..> N5 : 负责内容树
  N1 ..> N6 : 等待子树
  N2 ..> N6 : 中止
  N3 ..> N5 : 负责嵌套组件上下文链
  N5 ..> N4 : 决定输出
  N5 ..> N7 : 错误停留在最近边界
```

`render` 负责把请求交给 `Renderer`，`Renderer` 负责内容树与子树等待，`SSRState` 负责请求级资源，`SSRContext` 负责嵌套组件的上下文链。它们共同保证：==一次 render 只共享该次调用的 SSRState==，输出由当前组件树和 props 决定，异步工作可以被等待、被中止，错误可以停留在最近的边界而不污染整棵树。

#### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 分工 | `render` 建入口；`Renderer` 收集内容；`SSRState` 管请求资源；`RenderResult` 统一同步/异步消费方式。 |
| 共同保证 | 请求隔离、标题/CSS 汇总、异步错误边界、清理顺序。 |
| 设计取舍 | 用树形累积换取局部错误处理和异步等待，而不是用全局字符串缓冲换取更少对象。 |
| 可迁移实践 | 请求级资源集中放到一个 `state`，内容与生命周期放到树节点，入口只负责组装与收尾。 |
| 条件与代价 | 适合会混用同步/异步数据、需要 SSR 错误边界的应用；代价是异步路径的上下文恢复和清理顺序更难验证。 |
| 最小契约与边界测试 | 同一请求共享 `SSRState`，不同请求不共享；渲染失败也要执行清理；测试一个异步子组件拒绝后，兄弟内容仍出现在 `body`，且所有 Promise 已 settle。 |

### 状态管理子系统

`Store` 是 Svelte 保留下来的**订阅协议**，与 runes 并行存在。它不是数据库，也没有持久化：`writable` 在闭包里保存当前值、订阅者集合和 stop 函数，通知通过一个模块级队列串行化，以避免重入时订阅者看到不一致的中间值。

下图画出首次订阅、写入和最后退订三条路径；`start` 只在订阅者数量从 0 变 1 时执行，`stop` 只在最后一个订阅者离开时执行。

```mermaid
flowchart TD
  accTitle: Store 的订阅与通知生命周期
  A([首次订阅]):::entry --> B[启动并推送当前值]:::core
  C([写入 set]):::entry --> D{值改变}:::core
  D -->|是| E[入队后通知]:::store
  D -->|否| F[跳过通知]:::warn
  G([最后退订]):::entry --> H[调用 stop]:::ok
```

`subscribe` 先加入订阅者，如果是第一个订阅者就调用 `start(set, update)`，然后立即 `run(value)`；因此 `start` 里的写入不会通知尚未收到初始值的订阅者。退订时先删除订阅者，再把 `stop` 置空并调用，允许清理函数内部重新建立新订阅。`set` 用 `safe_not_equal` 判断变化；变化时先调用每个订阅者的 `invalidate`，再把 `[run, value]` 追加到 `subscriber_queue`，最后统一刷新。`derived` store 利用 `invalidate` 记录待更新位，等所有上游商店都完成后再计算，避免组合依赖出现半更新。

```js
// 简化示意：packages/svelte/src/store/shared/index.js 中的 set，位于 writable 闭包内
// 注释为讲解补充，省略 update 与返回对象
function set(new_value) {
	if (!safe_not_equal(value, new_value)) return;
	value = new_value;
	if (!stop) return;
	const run_queue = !subscriber_queue.length;
	for (const subscriber of subscribers) {
		subscriber[1](); // 先 invalidate，让 derived 知道上游将变
		subscriber_queue.push(subscriber, value);
	}
	if (run_queue) {
		for (let i = 0; i < subscriber_queue.length; i += 2)
			subscriber_queue[i][0](subscriber_queue[i + 1]);
		subscriber_queue.length = 0;
	}
}
```

```js
// 简化示意：packages/svelte/src/store/shared/index.js 中的 subscribe，位于 writable 闭包内
// 注释为讲解补充
function subscribe(run, invalidate = noop) {
	const subscriber = [run, invalidate];
	subscribers.add(subscriber);
	if (subscribers.size === 1) stop = start(set, update) || noop;
	run(value);
	return () => {
		subscribers.delete(subscriber);
		if (subscribers.size === 0 && stop) {
			const cleanup = stop;
			stop = null; // 先置空：清理函数里允许重新订阅
			cleanup();
		}
	};
}
```

客户端入口另外提供 `toStore`/`fromStore` 做双向桥接，上层 API 的差异如下：

| API | 主要行为 | 与 runes 的关系 |
| --- | --- | --- |
| `writable` / `readable` | 首订阅启动、末退订清理，`set`/`update` 通知订阅者 | 独立订阅协议，可在 `.svelte.js` 中使用 |
| `derived` | 组合多个 store，等所有上游 invalidate 后计算 | 借鉴了批处理思想，但与 `$derived` 调度不同 |
| `toStore` | 用 `effect_root` + `render_effect` 监听 rune 读取并写入 store | 把 runes 暴露给只认 `subscribe` 的消费者 |
| `fromStore` | 返回带 `current` getter 的对象，被追踪时才订阅 | 把 store 接入 runes 的依赖收集 |

##### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 可迁移实践 | 订阅协议用闭包保存状态，首订阅启动、末退订清理；通知走队列，避免重入乱序。 |
| 适用条件与代价 | 需要兼容订阅式状态或跨框架桥接时适用；代价是 Store 与 runes 两套调度语义并存，模块级队列会影响通知时序。 |
| 更简单替代 | 新项目全部使用 runes；旧代码只在边界保留 Store，不需要维护双套响应式语义。 |
| 最小契约与防故障 | `subscribe` 立即推送当前值；`start` 只在首个订阅者进入时调用；`stop` 只在最后退订时调用；`set` 先 invalidate 再通知；防止内存泄漏、初始值丢失和重入乱序。 |
| 边界测试与预期 | 两个订阅者依次订阅，`start` 只调用一次；退订一个不调用 `stop`，退订最后一个才调用；在订阅回调中再次 `set`，最终值必须送达且不出现死循环。 |

### 子系统总结：状态管理

`writable` 负责单值订阅，`derived` 负责组合与去中间态，`toStore`/`fromStore` 负责与 runes 互操作；它们共同保证==首订阅启动、末退订清理、通知串行==，最后一个退订者负责释放资源。这套实现的价值不在性能极限，而在兼容旧接口时仍保持可预测的通知顺序和清理语义。

#### 设计与实践

| 项目 | 内容 |
| --- | --- |
| 分工 | `writable` 管理值与订阅者；`derived` 管理组合依赖；`toStore`/`fromStore` 做两套响应式接口的桥接。 |
| 共同保证 | 首订阅启动、末退订清理、通知串行、当前值立即可见。 |
| 设计取舍 | 保留旧的订阅协议并用队列模拟批处理，而不是把 Store 直接改造成信号图。 |
| 可迁移实践 | 对外保留稳定协议，对内用闭包与队列实现生命周期；不要在协议层暴露调度细节。 |
| 条件与代价 | 适合逐步迁移的代码库；代价是两套响应式系统并存，开发者需要知道当前值来自哪一套。 |
| 最小契约与边界测试 | 最后退订只调用一次 `stop`；重新订阅必须重新调用 `start`；测试重入 `set` 与并发订阅，最终通知次数和最终值都符合订阅协议。 |

## 核心运行链路

下面沿用 `Counter.svelte`，分别追踪构建期、浏览器交互和服务端到 hydration 三条链路。时序图只画源码能证明的调用与返回；预处理器是否启用、异步渲染是否开启属于配置差异，在图后单独说明。

### 编译入口到产物

```mermaid
sequenceDiagram
  accTitle: 编译入口到产物
  participant N0 as "构建插件"
  participant N1 as "preprocess"
  participant N2 as "compile"
  participant N3 as "生成器"
  participant N4 as "构建工具"
  participant N5 as "产物"
  N0 ->> N1 : 调用可选 preprocess
  N1 ->> N2 : 交处理后的源码
  N2 ->> N3 : 按 generate 选择
  N3 ->> N5 : 生成客户端或服务端产物
  N2 ->> N4 : 失败时抛出 CompileError
  N4 ->> N5 : 展示并终止产物写入
```

构建插件通常先调用可选的 `preprocess`，再把处理后的源码交给同步的 `compile`。编译器依次解析、分析、转换，按 `generate` 选择客户端或服务端生成器；失败时抛出 `CompileError`，由构建工具展示并终止本次产物写入。

```mermaid
sequenceDiagram
  accTitle: 从保存组件到产出双端模块
  participant Dev as 开发者
  participant Build as 构建插件
  participant Pre as 预处理器
  participant Comp as 编译器
  participant Out as 产物
  Dev->>Build: 保存 Counter.svelte
  Note over Build,Pre: 预处理器按配置启用
  Build->>Pre: preprocess 源码
  Pre-->>Build: code map 依赖
  Build->>Comp: compile code options
  Note over Comp: compile 同步执行
  Comp->>Comp: parse analyze transform
  alt 编译通过
    Comp-->>Build: js css warnings
    Build->>Out: 写客户端与服务端模块
  else 编译失败
    Comp-->>Build: CompileError
    Build-->>Dev: 构建失败并定位
  end
```

这条链路没有运行时状态提交点：`compile` 在 `state.reset` 后开始，在返回 `CompileResult` 时结束；警告进入结果数组，错误直接抛出。客户端与服务端模块都从同一个 `ComponentAnalysis` 生成，因此客户端模板里的 `$.get` 与服务端模板里的 `$.escape` 对同一个表达式采用相同的求值顺序。

```js
// 调用入口：packages/svelte/src/compiler/index.js 中的 compile
// 节选：实际调用由构建插件完成，这里展示输入输出关系
const result = compile(source, {
	generate: 'client', // SSR 时改为 'server'
	filename: 'Counter.svelte',
	runes: true
});
// result.js.code 交给 bundler；result.css、warnings 与 metadata 一并返回
```

### 点击到 DOM 更新

点击事件先在委托路径中被路由到按钮处理器，处理器执行 `$.update(count)` 写入信号；写入只把 `Batch` 的 `current` 与脏标记更新，微任务 flush 时才重新读取 `doubled` 并调用 `set_text`。最后，用户 `$effect` 在 DOM 更新之后运行。

```mermaid
sequenceDiagram
  accTitle: 点击后从信号写入到 DOM 与 effect 的顺序
  participant U as 用户
  participant B as 按钮
  participant R as 根监听
  participant Bat as Batch
  participant D as Derived
  participant T as 模板
  participant E as 用户 Effect
  participant DOM as DOM
  U->>B: 点击
  B->>R: 冒泡到根
  R->>R: 查事件表并调用
  R->>B: onclick
  B->>Bat: set count
  Bat->>D: 标记 MAYBE_DIRTY
  Note over Bat: 同步返回，微任务 flush
  Bat->>T: flush 运行模板
  T->>D: get doubled
  D-->>T: 2
  T->>DOM: set_text
  Bat->>E: 运行用户 effect
```

点击处理器运行前，`handle_event_propagation` 会把 `active_reaction` 与 `active_effect` 置空，结束后再恢复；因此事件处理器里读写信号不会被错误地归因到某个正在运行的 effect。`Batch.ensure()` 在首次写入时创建批次并排队微任务，所以同步代码里刚执行完 `click()` 时 DOM 仍是旧值；`await tick()` 后 DOM 才变成 `1 / 2`，`$effect` 只观察到 `doubled` 的最终值 `2`。==写入与 DOM 提交之间隔着一个批次边界==，这是调试 Svelte 更新时最需要记住的时间点。

```js
// Counter.svelte 客户端生成代码的关键两行，节选
// 注释为讲解补充
$.template_effect(() => $.set_text(text, `${$.get(count) ?? ''} / ${$.get(doubled) ?? ''}`));
$.delegated('click', button, () => $.update(count));
```

用 JSDOM 挂载上述编译结果可以复现这个顺序：挂载后首次 `tick()` 输出 `0 / 0`，点击并再次 `tick()` 后输出 `1 / 2`，`console.log` 只记录 `doubled 0` 与 `doubled 2`，不会出现中间值。

::success[JSDOM 实测：点击后 tick 得到 1 / 2，effect 只记录 0 与 2]

### SSR 输出到 hydration

服务端 `render` 返回带起止注释的 HTML；浏览器端 `hydrate` 找到起始注释后复用节点，驱动组件完成挂载。若标记缺失或游标错位，默认路径会清空 `target` 并回退到 `mount`。

```mermaid
sequenceDiagram
  accTitle: 从服务端 HTML 到 hydration 成功或回退
  participant Entry as 服务端入口
  participant Renderer as Renderer
  participant Browser as 浏览器
  participant Hydrate as hydrate
  participant Comp as 组件
  participant DOM as DOM
  Entry->>Renderer: render Counter
  Renderer-->>Entry: head 与 body
  Entry->>Browser: 返回 HTML
  Browser->>Hydrate: hydrate Counter target
  Hydrate->>DOM: 查找起始标记
  alt 标记匹配
    Hydrate->>Comp: _mount 复用节点
    Comp->>DOM: 绑定事件与效果
    Comp-->>Hydrate: 到达结束标记
    Hydrate-->>Browser: 返回 exports
  else 标记缺失或不匹配
    Hydrate->>DOM: 清空 target
    Hydrate->>Comp: mount 重新创建
    Comp-->>Browser: 返回 exports
  end
```

服务端生成的根标记来自 `Renderer.#open_render` 推入的 `BLOCK_OPEN` 与 `BLOCK_CLOSE`，实际输出为 `<!--[-->...<!--]-->`；`hydrate` 正是在 `target` 的第一个子节点中寻找这个起始注释。成功路径不会清空现有节点，失败路径的 `clear_text_content(target)` 则是不可逆的，因此生产环境若更希望暴露问题，应使用 `recover: false` 并配合监控，而不是默默接受重挂载。

```js
// 服务端：packages/svelte/src/server/index.js 中的 render
const { head, body } = render(Counter, { props: {} });
// 浏览器：packages/svelte/src/index-client.js 导出的 hydrate
hydrate(Counter, { target: document.getElementById('app') });
```

### 失败与恢复对照

不同阶段的失败由不同责任方收尾；这张表把上面的成功路径与异常路径放在一起核对。

| 失败点 | 可观察现象 | 责任方与收尾 | 结果 |
| --- | --- | --- | --- |
| 预处理器抛错 | 构建中断，带处理器堆栈 | 构建插件；不会进入 `compile` | 没有新产物 |
| 解析或分析失败 | 抛 `CompileError`，带位置 | `compile`；调用方展示并终止 | 没有新产物 |
| 挂载组件抛错 | `mount` 抛错，target 可能已有部分节点 | `component_root` 销毁根 effect；根监听未安装 | 不留下监听器，调用方处理错误 |
| hydration 标记缺失或不匹配 | 警告并抛 `HYDRATION_ERROR` | `hydrate`；默认清空并 `mount`，`recover: false` 时抛 `hydration_failed` | 默认得到客户端重挂载页面；严格模式失败 |
| 事件处理器抛错 | 路径中其余处理器仍执行，遍历结束后抛第一个错误 | `handle_event_propagation`；错误未回滚已写入状态 | 调用方或上层错误边界处理，状态保持已写入值 |
| 异步 SSR 子组件拒绝 | 同步模式抛 `await_invalid`；异步模式由边界或 `render` 抛错 | `Renderer`；中止、等待 pending 结束并执行清理 | 局部 `failed` 片段替换，或整次渲染失败 |

## 关键机制与设计取舍

前文按组件拆解了职责，下面抽取四项会直接决定行为边界的机制。每项先给结构图，再解释数据如何变化、谁有权写状态，最后给出可迁移的核心代码。

### 机制：编译期 runes 到运行时信号

读图目标：看清 `$state`、`$derived`、`$effect`、模板表达式和事件属性分别被编译成什么内部调用。

```mermaid
flowchart TD
  accTitle: 编译期如何把 runes 变成内部调用
  A[/Counter 源码/]:::entry --> B[[声明转换]]:::core
  A --> C[[模板转换]]:::core
  A --> D[[事件转换]]:::core
  B --> E["$.state"]:::core
  B --> F["$.derived"]:::core
  C --> G[模板 Effect]:::core
  D --> H[delegated]:::core
```

编译器先通过作用域分析识别 rune 调用，再在客户端生成器里把声明改写为内部函数：`$state` 变成 `$.state(v)`，`$derived(expr)` 变成 `$.derived(() => expr)`，`$effect(fn)` 变成 `$.user_effect(fn)`；模板中的表达式进入 `$.template_effect`，事件属性进入 `$.delegated`。这里生成的只是“如何读写”的代码，依赖仍然是空的；`$.derived` 的 `deps` 要等 `$.get(doubled)` 第一次执行时才建立。服务端生成器走另一条路径：`$state` 退化为普通局部变量，`$derived` 变成带记忆化的函数，`$effect` 被省略——SSR 不需要响应式图，只需要一次确定的快照。

```js
// 由 Counter.svelte 实际编译得到的客户端模块，节选，注释为讲解补充
import * as $ from 'svelte/internal/client';

export default function Counter($$anchor, $$props) {
	$.push($$props, true);

	let count = $.state(0); // 源码中的 $state
	const doubled = $.derived(() => $.get(count) * 2);

	$.user_effect(() => {
		console.log('doubled', $.get(doubled)); // 读取时才登记依赖
	});

	// ...创建 fragment、button、p 与文本节点...
	$.template_effect(() =>
		$.set_text(text, `${$.get(count) ?? ''} / ${$.get(doubled) ?? ''}`)
	);
	$.delegated('click', button, () => $.update(count));
	$.append($$anchor, fragment);
	$.pop();
}

$.delegate(['click']);
```

服务端编译结果短得多，`$effect` 不会出现在代码里，文本也被转义后直接拼进 HTML：

```js
// 同一组件以 generate: 'server' 编译，节选
import * as $ from 'svelte/internal/server';

export default function Counter($$renderer, $$props) {
	$$renderer.component(($$renderer) => {
		let count = 0;
		const doubled = $.derived(() => count * 2);
		$$renderer.push(`<button>+1</button> <p>${$.escape(count)} / ${$.escape(doubled())}</p>`);
	});
}
```

服务端的 `$.derived` 在渲染期间用 `once` 包住求值函数，多个读取共享一次计算；它不建立跨请求状态。客户端则把依赖建立推迟到执行时，这解释了为什么重构 `doubled` 的表达式不需要重新编译依赖表，也解释了为什么 `$derived` 内不能有状态写入。

### 机制：push-pull 响应式与版本校验

读图目标：看清一次写入如何经“推”标记脏，再在“拉”时按版本决定是否重算和向下游传播。

```mermaid
flowchart TD
  accTitle: 写入推送脏标记，读取拉取最新值
  A([写入 Source]):::entry --> B[递增版本并记录]:::core
  B --> C[标记 Derived 脏]:::core
  C --> D[微任务 flush]:::core
  D --> E[读取 Derived]:::core
  E --> F{值相等}:::core
  F -->|是| G[跳过下游]:::warn
  F -->|否| H[更新版本与 DOM]:::ok
```

写入路径只负责“通知可能变脏”：`internal_set` 比较旧值，值不变就提前返回；值变化则调用 `Batch.capture`，后者分配新的写版本并调用 `mark`。`mark` 沿 `reactions` 把派生标成 `MAYBE_DIRTY`，把 effect 标成 `DIRTY` 或 `MAYBE_DIRTY` 并调度；同一个 `mark_version` 保证菱形依赖里的派生只被访问一次。读取路径负责“确认是否真的变了”：`get` 对派生调用 `update_derived`，`is_current` 逐个比较依赖的当前版本与上次记录的 `dv`；只要有一个版本不一致就重算。重算后若值相等，`set_derived_value` 保留旧版本号，下游读取时发现版本没变，就跳过更新。

```js
// 简化示意：sources.js 中的 internal_set，省略 active view 与 dev 分支
// 注释为讲解补充
export function internal_set(source, value, updated_during_traversal = null) {
	var same = source.equals(value) && (source.f & ERROR_VALUE) === 0;
	var entry = batch_values?.get(source);
	if (!same || (entry !== undefined && (entry.e || !source.equals.call(entry, value)))) {
		var batch = Batch.ensure();
		batch.capture(source, value, same, false, updated_during_traversal);
		// ...
	}
	return value;
}

// 节选：packages/svelte/src/internal/client/runtime.js 中的 is_current
// 注释为讲解补充
export function is_current(deps, dv, owner = null) {
	if (deps !== null) {
		for (var i = 0; i < dv.length; i++) {
			var version = version_of(deps[i]);
			if (is_destroyed(owner)) return true;
			if (version !== dv[i]) return false;
		}
	}
	return true;
}
```

==版本比较而不是值比较，才是“是否要重算”的判据==：值比较决定是否分配新版本，版本比较决定下游是否重算。这样既能让 `count > 10` 这种布尔派生在越过阈值前不触发 DOM 更新，也能保证多个派生共享依赖时不会出现“先看到新值、后看到旧值”的中间状态。

代价是每个 reaction 要保存依赖数组与对应版本数组，`experimental.async` 还会为不同批次保存视图记录；这是以更多元数据换取可预测的更新。

### 机制：事件委托的命中与截断

读图目标：看清一次冒泡事件如何从目标元素到根监听器，以及 `stopPropagation` 为什么会改变后续处理器。

```mermaid
sequenceDiagram
  accTitle: 事件委托中的查找、调用与截断
  participant B as 按钮
  participant R as 根监听器
  participant H as 用户处理器
  participant Doc as document
  B->>R: click 冒泡到根
  R->>R: 按路径查元素事件表
  R->>H: 调用 onclick
  alt 调用 stopPropagation
    H-->>R: cancelBubble 置位
    R->>R: 标记停止边界并退出
  else 正常返回
    H-->>R: 返回
    R->>Doc: 事件继续冒泡
    Doc->>Doc: 已处理则该监听器跳过
  end
```

`handle_event_propagation` 从 `composedPath()` 的第一个节点开始，沿路径找 `current_target[event_symbol][event_name]`；为了不暴露内部节点，它用 `define_property` 把 `event.currentTarget` 代理成当前元素。处理器调用前清空 `active_reaction` 与 `active_effect`，所以事件里修改状态会开启新的批次，而不是挂到某个正在运行的 effect 上。若某个处理器调用 `stopPropagation()`，循环看到 `event.cancelBubble` 后把停止位置记录到 `propagation_stopped_at` 并跳出；同元素上的直接监听器也会检查这个标记，避免在委托处理器之后再次执行。处理器抛错不会阻止同路径其他处理器，错误会在遍历结束后重新抛出。

```js
// 简化示意：dom/elements/events.js 中的 handle_event_propagation
// 注释为讲解补充，省略 currentTarget 代理、错误收集与嵌套应用处理
export function handle_event_propagation(event) {
	var handler_element = this;
	var event_name = event.type;
	var path = event.composedPath?.() || [];
	var current_target = path[0] || event.target;

	// ...嵌套应用已处理、Firefox 事件对象保活等边界...

	for (; current_target !== null; current_target = path[++path_idx]) {
		var delegated = current_target[event_symbol]?.[event_name];
		if (delegated != null) {
			delegated.call(current_target, event);
		}
		if (event.cancelBubble) {
			event[propagation_stopped_at] = handler_element;
			break;
		}
	}
	// ...
}
```

```mermaid
flowchart TD
  accTitle: stopPropagation 如何截断事件委托
  N0["事件冒泡"]
  N1["target 监听器"]
  N2["stopPropagation"]
  N3["document 根监听器"]
  N4["事件被截断"]
  N0 -->|"冒泡到达 target"| N1
  N1 -->|"调用 stopPropagation"| N2
  N1 -->|"未调用时冒泡到根"| N3
  N2 -->|"截断事件传播"| N4
```

==委托只在“事件可冒泡且处理器顺序与根监听一致”时成立==。这也是编译器维护 `DELEGATED_EVENTS` 白名单、运行时同时监听 `target` 与 `document` 的原因：前者避免把非冒泡/捕获事件错误延迟，后者覆盖被手工移出容器的节点。手动 `addEventListener` 若在元素上调用 `stopPropagation`，事件就到不了根监听器；官方因此建议用 `svelte/events` 的 `on` 来保留顺序和截断语义。

### 机制：SSR 同步/异步收集与错误边界

读图目标：看清同一个 `render` 如何按调用方式走同步或异步收集，以及异步错误为何能在局部被替换。

```mermaid
flowchart TD
  accTitle: render 的同步与异步收集路径
  A([调用 render]):::entry --> B[创建渲染结果]:::core
  B --> C{消费方式}:::core
  C -->|同步| D[同步 Renderer]:::core
  C -->|异步| E[异步 Renderer]:::async
  D --> F[收集头部与正文]:::core
  E --> G[等待子树与边界]:::core
  F --> H[/返回渲染结果/]:::ok
  G --> H
```

`RenderResult` 是惰性的：不读取 `body` 也不 `await` 时不会启动渲染。同步路径 `#render` 用 `#collect_content` 递归拼接字符串，遇到子组件返回 Promise 会在 `child` 中抛 `await_invalid`；异步路径 `#render_async` 先 `#collect_content_async` 等待每个节点，再收集 hydratable，失败时调用 `SSRState.abort()` 并 `settle()` 等待所有 pending Promise 结束。局部错误边界的子 `Renderer` 带有 `#boundary`，收集时使用独立累加器；子内容抛错时丢弃该累加器，调用 `transformError`，再渲染 `failed` 片段并把失败标记序列化到 HTML，供客户端恢复。

```js
// 简化示意：internal/server/renderer.js 中的 #collect_content_async
// 注释为讲解补充，省略 title、失败边界标记序列化与 block 标记
async #collect_content_async(content = { head: '', body: '' }) {
	await this.promise;
	for (const item of this.#out) {
		if (typeof item === 'string') {
			content[this.type] += item;
		} else if (item.#boundary) {
			const boundary_content = { head: '', body: '' };
			try {
				await item.#collect_content_async(boundary_content);
				content.head += boundary_content.head;
				content.body += boundary_content.body;
			} catch (error) {
				const { context, failed, transformError } = item.#boundary;
				const transformed = await with_ssr_context(context, () => transformError(error));
				const failed_renderer = new Renderer(item.global, item);
				failed_renderer.type = item.type;
				with_ssr_context(context, () => failed(failed_renderer, transformed, noop));
				await failed_renderer.#collect_content_async(content);
			}
		} else {
			await item.#collect_content_async(content);
		}
	}
	return content;
}
```

边界一：同步与异步由 `async_mode_flag` 与调用方式共同决定；只有开关开启且调用方 `await render(...)` 时，`then` 才走 `#render_async`，否则 thenable 只是把同步结果包装成 Promise。

边界二：错误边界只保护“边界子树”，兄弟内容和已完成的 `head` 不会被推翻；`onDestroy` 仍会在收集后执行，清理错误不覆盖渲染错误。当前 `render` 收集完整字符串后再返回，官方文档把流式渲染列为未来计划。

::principle[每次 render 使用独立 SSRState，渲染结束必须 abort 与清理]

## 实践建议与设计启示

如果要把 Svelte 5 的做法迁移到自己的编译型 UI 框架、响应式状态库或 SSR 引擎，建议先分清“必须保留的契约”和“可以替换的实现”。下面的接入、选型与排障图都只覆盖本文核对过的行为，不把 SvelteKit 的生产能力混入框架包本身。

### 接入与运行边界

**最小手动接入**需要构建期生成客户端与服务端两个模块，浏览器入口调用 `mount` 或 `hydrate`，服务端入口调用 `render`。下图把构建期、浏览器与服务端三个边界分开；`Store` 与外部数据源不属于这个最小闭环。

```mermaid
flowchart TD
  accTitle: 最小接入与运行边界
  subgraph Build[构建期]
    C[编译器]:::core
    O[(双端模块)]:::store
  end
  subgraph Browser[浏览器]
    E[入口模块]:::entry
    M[挂载或水合]:::core
  end
  subgraph Server[服务端]
    R[render]:::core
  end
  C --> O
  O -->|浏览器| E --> M
  O -->|服务端| R
```

构建插件（如 `vite-plugin-svelte`）负责在构建期串起 `preprocess` 与 `compile`，产物再按 `browser`/`default` 条件进入浏览器或 Node。浏览器里的状态只存在于内存和 DOM，页面刷新即丢失；服务端的 `SSRState` 在一次 `render` 结束后销毁。包内没有数据库、队列或常驻服务，所以不要把这里的 `Store` 或 `SSRState` 当作持久化层。

```js
// vite.config.js
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
	plugins: [svelte()]
});
```

```js
// src/main.js：浏览器入口
import { mount } from 'svelte';
import App from './App.svelte';
mount(App, { target: document.getElementById('app') });

// server.js：服务端入口
import { render } from 'svelte/server';
import App from './App.svelte';
const { head, body } = render(App); // 启用异步组件时用 await render(App)
```

```mermaid
flowchart TD
  accTitle: render 与 hydrate 的接入边界
  N0["render"]
  N1["文档 head"]
  N2["body 目标容器"]
  N3["hydrate"]
  N4["SSR 输出"]
  N5["Svelte hydration 标记"]
  N6["默认回退或严格报错"]
  N0 -->|"head 写入文档 head"| N1
  N0 -->|"body 进入目标容器"| N2
  N3 -->|"仅用于 SSR 输出"| N4
  N4 -->|"检查 hydration 标记"| N5
  N5 -->|"缺失时回退或报错"| N6
  N5 -->|"存在时执行 hydration"| N3
```

接入时只需记住两个边界：`render` 的 `head` 要进入文档的 `<head>`，`body` 要进入 `<body>` 的目标容器；`hydrate` 只能用于包含 Svelte hydration 标记的 SSR 输出，否则会走默认回退或严格报错。路由、数据加载、构建适配器和部署编排由 SvelteKit 或应用服务器负责，不在本文讨论的框架包内。

### 选型决策

客户端渲染、SSR 和 hydration 的选择只看两个条件：是否已有服务端 HTML，以及是否需要浏览器交互。下图从左到右给出最小决策路径，不涉及数据加载策略。

```mermaid
flowchart TD
  accTitle: 客户端渲染与 SSR 选型
  A{已有 SSR HTML}:::core -->|是| B{需要交互}:::core
  A -->|否| C([mount 客户端]):::ok
  B -->|是| D([hydrate 接管]):::ok
  B -->|否| E([仅 render]):::ok
```

没有服务端 HTML 时用 `mount`；已有 Svelte 输出的 HTML 且需要交互时用 `hydrate`；只需要静态 HTML 时用 `render`。三个入口都要求组件按对应目标编译：`hydrate`/`mount` 用客户端产物，`render` 用服务端产物。

### 排障决策

```mermaid
flowchart TD
  accTitle: 点击无响应的排查主路径
  N0["点击无响应"]
  N1["Svelte 处理器路径"]
  N2["组件已挂载"]
  N3["事件类型"]
  N4["委托白名单"]
  N5["根监听器"]
  N6["卸载移除"]
  N0 -->|"事件未进入"| N1
  N1 -->|"先确认"| N2
  N2 -->|"再确认"| N3
  N3 -->|"是否属于"| N4
  N4 -->|"最后检查"| N5
  N5 -->|"是否因卸载移除"| N6
```

点击无响应通常不是“状态没更新”，而是事件没有进入 Svelte 的处理器路径。先确认组件已挂载，再确认事件类型是否属于委托白名单，最后检查根监听器是否因卸载被移除。下图只覆盖点击无响应的主路径；选型问题不要和排障混在一起看。

```mermaid
flowchart TD
  accTitle: 点击无响应时的排查路径
  A([点击无响应]):::entry --> B{组件已挂载}:::core
  B -->|否| C[检查挂载目标]:::danger
  B -->|是| D{事件在委托白名单}:::core
  D -->|否| E[检查事件绑定]:::warn
  D -->|是| F{根监听已注册}:::core
  F -->|否| G[检查挂载与卸载]:::danger
  F -->|是| H[检查处理器与边界]:::warn
```

症状与下一步检查的对应关系如下：

| 可观察症状 | 优先检查 | 预期与下一步 |
| --- | --- | --- |
| 点击后处理器完全不执行 | 事件类型是否在 `DELEGATED_EVENTS`；是否被手动 `stopPropagation` 截断 | 非委托事件改用 `on()` 或直接监听；不要用 `addEventListener` 抢在根监听前截断 |
| 状态变了但 DOM 没变 | 是否在同步代码里立刻读 DOM；是否用了 `await tick` 或 `flushSync` | 等待微任务 flush 后再断言 DOM；检查 effect 是否写入同一状态导致循环 |
| 首次交互与 SSR 结果不一致 | hydration 起止标记、分支条件、随机/时间值 | 用 `recover: false` 暴露不匹配；随机值改用 `hydratable` 或服务端注入 |
| SSR 渲染报错或挂起 | 异步子组件是否返回 Promise；是否设置 `transformError`/`failed` | 检查 `await render` 是否为异步模式；用错误边界替换局部子树并确认 pending 已 settle |
| 事件触发两次 | 是否嵌套 `mount` 了同一组件；是否同时用了直接监听与委托 | 检查 `event_symbol` 与根监听计数；卸载后再重新挂载应只保留一组监听器 |

### 迁移对照表

最值得复用的是“编译期生成调用、运行时保留少量不变量”的组合，而不是 Svelte 的具体函数名。下表按原项目约束、可保留原则、迁移调整和验证方法汇总。

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 组件语法需要同时生成浏览器与 SSR 代码 | 分析只做一次，生成器按目标分支；共享 AST 与诊断 | 新目标语言/运行时需要独立 printer 与运行时 API；sourcemap 合并要跟着换 | 对同一输入生成两端快照，检查 rune/转义/事件语义一致 |
| 派生链与频繁局部写入需要避免全量重算 | 写入推脏、读取按版本校验、值相等不传播 | 单线程之外要加锁或分片；异步视图要用批次记录隔离 | 旧任务晚于新任务返回时，旧写入被拒绝；`count > 10` 未越界前 DOM 不更新 |
| 同一事件循环内多次写入需要合并提交 | `capture → mark → flush`，渲染先于用户 effect | 调度器可换成微任务/时间片/帧调度，但必须保留提交点与循环保护 | 同一 tick 内两次写入只提交一次；effect 内自写触发 `effect_update_depth_exceeded` |
| 大量重复元素需要少绑监听器 | 根监听 + 元素处理器表 + 引用计数 + 停止边界 | Shadow DOM、非冒泡事件、手工 portal 需要额外路径；不要委托捕获事件 | 子处理器 `stopPropagation` 后父处理器不执行；移出容器的节点仍由 document 兜底一次 |
| SSR 需要局部错误处理与异步等待 | 请求级状态隔离，内容以树累加，边界独立收集 | 流式输出要把“收集完成”改成“分块提交”；多租户要隔离 `SSRState` | 并发两个请求 props 不同，输出互不污染；异步子组件失败只替换该子树 |
| 旧代码仍使用订阅式 Store | 首订阅启动、末退订清理、通知串行化 | 新项目可只用 runes；桥接层要明确两套调度语义，避免同时依赖两者 | 最后退订只调用一次 `stop`；订阅回调内重入 `set` 不丢最终值 |

### 已知限制与适用边界

| 限制 | 源码或文档依据 | 对使用与迁移的影响 |
| --- | --- | --- |
| 框架包不提供路由、数据加载和生产部署拓扑 | 本文只覆盖 `packages/svelte`；SvelteKit 是独立仓库 | 不要把最小接入图当成生产架构；需要路由/适配器时引入 SvelteKit 或自建服务 |
| `experimental.async` 默认关闭且属于实验特性 | `validate-options.js` 默认 `async: false`；官方 await 文档明确标注实验性 | 开启后批次会拆成多视图，部分 effect 顺序变化；迁移前单独做时序回归 |
| 当前 `render` 收集完整 `head`/`body` 后返回 | `Renderer` 的同步/异步收集都返回完整字符串；官方文档将流式列为未来计划 | 不要依赖流式响应或分块 hydration；大页面需自行评估首字节时间 |
| hydration 默认失败会清空并重挂载 | `hydrate` 的 catch 分支执行 `clear_text_content(target)` 后调用 `mount` | 可能丢失用户输入与 DOM 状态；生产建议 `recover: false` 配合监控，或修好标记 |
| Store 仅提供内存订阅与兼容桥接 | `store/shared/index.js` 没有持久化；`toStore`/`fromStore` 依赖 effect | 不能把 Store 当数据库；跨请求共享状态需要应用层存储 |

### 最小实现清单

如果要从零实现一个可运行的简化版，可以按下面四层验收；每层都保留一个可观察契约，再往上叠加功能。

| 层次 | 最小契约 | 最小验证 |
| --- | --- | --- |
| 编译 | 解析成 AST，识别声明与模板表达式，生成 `state/derived/effect` 调用 | 同一组件生成客户端与服务端两段代码，快照通过 |
| 运行时 | `Source` 有值/版本/反应集合；`Derived` 惰性重算并校验版本；`Effect` 按批次执行 | 写入两次只 flush 一次；派生值不变时 effect 不执行 |
| 事件 | 根监听维护引用计数；元素保存处理器；截断与卸载能清理 | `stopPropagation` 生效；卸载后计数归零；portal 仍可触发 |
| SSR | 请求级 state 与树形 Renderer；异步子树可等待、可替换 | 并发 render 隔离；局部失败不污染兄弟内容 |

## 参考来源

### 相关高星 GitHub 仓库

- [sveltejs/kit](https://github.com/sveltejs/kit)：Svelte 官方应用框架，可对照路由、数据加载、SSR 与适配器如何在上层编排本文的 `compile`、`render` 与 `hydrate`。
- [sveltejs/vite-plugin-svelte](https://github.com/sveltejs/vite-plugin-svelte)：官方 Vite 插件，可对照 `preprocess`/`compile` 如何进入构建流水线，以及浏览器/服务端条件如何被选择。

### 相关深度文章与官方资料

- [Svelte 5 is alive](https://svelte.dev/blog/svelte-5-is-alive)：官方发布说明，解释 Svelte 5 为什么重写为信号驱动，以及它要解决的旧问题。
- [Introducing runes](https://svelte.dev/blog/runes)：官方设计文章，解释 runes 与编译期依赖分析的差异，是理解“运行时收集依赖”的背景材料。
- [$state](https://svelte.dev/docs/svelte/$state)：说明 `$state` 的声明方式与响应式状态的基础语义，是阅读 `$.state` 与状态代理实现的前置材料。
- [$derived](https://svelte.dev/docs/svelte/$derived)：说明推拉式响应式、依赖收集、值相等时跳过下游更新的官方语义。
- [$effect](https://svelte.dev/docs/svelte/$effect)：说明 effect 生命周期、微任务批处理、teardown 与 `$effect` 边界。
- [svelte/compiler](https://svelte.dev/docs/svelte/svelte-compiler)：核对 `compile`、`preprocess`、`CompileOptions`、`CompileResult` 与 AST 的公开契约。
- [svelte/server](https://svelte.dev/docs/svelte/svelte-server)：核对 `render` 的 `head`/`body`/`hashes` 返回类型与 thenable 形态。
- [Basic markup](https://svelte.dev/docs/svelte/basic-markup)：核对事件委托白名单、`stopPropagation` 与 `on()` 的使用边界。
- [Imperative component API](https://svelte.dev/docs/svelte/imperative-component-api)：核对 `mount`/`hydrate`/`render` 的入口用法与 effect 尚未运行的时序说明。
- [await expressions](https://svelte.dev/docs/svelte/await-expressions)：核对 `experimental.async`、异步 SSR、同步更新与 effect 顺序变化。
