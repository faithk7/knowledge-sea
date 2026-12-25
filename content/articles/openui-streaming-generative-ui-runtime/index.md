---
slug: openui-streaming-generative-ui-runtime
title: OpenUI 源码导读：把模型输出变成可执行的流式 UI
summary: 以 thesysdev/openui 当前源码为线索，拆解组件契约、流式解析、查询缓存与聊天传输如何协作，并给出可复现的最小接入和边界测试。
topics:
- agent-ui
- open-source
tags:
- streaming
- runtime
- react
- typescript
- protocol
language: zh
status: published
access: free
published_at: 2026-12-25
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/thesysdev/openui
  references:
  - https://deepwiki.com/thesysdev/openui
  generated_at: 2026-12-25T11:33:42.235Z
---

## 核心结论

- OpenUI 的主体不是模型编排，而是一套 **组件契约编译器 + 流式运行时**：同一份 Zod 组件定义同时约束提示、JSON Schema、解析和 React 渲染。
- 生成与执行被刻意分开。模型只在生成期出现；`Query()`、`Mutation()` 和 `@Set` 在浏览器里由运行时执行，这些交互不会重新调用模型。
- 流式解析接受暂态不完整，但 `meta.incomplete` 不是成功。完整语句进入缓存，尾部可以自动闭合；流结束后仍必须核对 `unresolved`、`incomplete` 和 `orphaned`。
- **查询管理器**用 `toolName + args + deps` 组成缓存键。旧键请求晚到时会被核对并丢弃；`invalidate` 在请求在途时只记下待重取，不取消已发出的底层调用。
- `react-headless` 是事件归并器，不是工具调度器。`TOOL_CALL_END` 只表示参数完整，真正执行工具、给出结果和做鉴权的是宿主应用或其 Agent 服务。
- 本文以提交 `10e7c709`（2026-12-24）的 `main` 为准，核心包为 `@openuidev/lang-core@1.4.2`、`@openuidev/react-lang@1.4.2`、`@openuidev/react-headless@0.20.8`。Gateway 与托管 Autofix 的内部算法不在仓库证据内。

## 背景

**生成式 UI** 的常见做法，是让模型直接返回一段 HTML、JSON 或某种界面描述，再由前端解释。真正的难点通常不在第一个画面，而在四个边界：组件集合能否关住模型、半截文本如何解释、点击之后谁来执行、流断了状态归谁。

OpenUI 的路线是把这四件事拆开，并用一门很小的赋值语言把它们串起来。它不要求模型写 JavaScript，也不把渲染器绑定到某一个模型提供商。

```mermaid
timeline
    accTitle: OpenUI Lang 三个版本把能力从静态组件扩展到可执行应用
    v0.1 : 组件语句与流式渲染
    v0.5 : 响应式状态与查询变更
    1.0 : 入口规则与自定义动作
```

版本演进说明，语言层逐步把“数据从哪来”和“点击后做什么”纳入同一份程序。当前规范把 `Query()`、`Mutation()`、`@Set`、`@Reset`、`@Run` 与库函数统一到赋值语句和 `@` 调用中，流式渲染仍是底层假设。相关规则可见官方 1.0 规范中的 entry、action 与 error code 章节。

需要先划清证据边界：仓库能证明客户端如何解析、缓存和归并事件，不能证明托管服务的路由、纠错或数据保留策略。

| 判断 | 性质 | 依据或边界 |
| --- | --- | --- |
| 同一份 Zod 定义生成提示与 JSON Schema | 源码事实 | `packages/lang-core/src/library.ts` 中 `prompt()`、`toSpec()`、`toJSONSchema()` 共用构建逻辑 |
| 完整语句缓存，未完成尾部自动闭合 | 源码事实 | `packages/lang-core/src/parser/parser.ts` 中 `createStreamParser` |
| 旧缓存键结果不得覆盖新键快照 | 源码事实 | `packages/lang-core/src/runtime/queryManager.ts` 的 `executeFetch` |
| Gateway 在流中修复非法语言 | 官方文档声明 | 具体校验、纠错与回退算法未在仓库出现，材料未说明 |
| `AgentInterface` 的自动 GenUI 未传 `toolProvider` | 源码事实 | `packages/react-ui/src/components/OpenUIChat/GenUIAssistantMessage.tsx`；是否有意留待后续未说明 |

## 系统全景

先看一个真实用例。产品要求“工单列表支持按状态筛选，并能新建工单”。用户点筛选和提交表单时，期望立即得到反馈；模型只应负责把界面和交互连接关系写出来。

约束也很具体：模型输出不可信，文本按 token 到达，查询参数来自界面状态，写入可能失败，浏览器不能持有服务端密钥。系统必须在这组约束下给出可交互结果。

**读图目标**：先分清一次请求里哪些对象负责生成、哪些在浏览器执行、哪些位于外部服务。

```mermaid
flowchart TD
    accTitle: OpenUI 把生成阶段与执行阶段放在不同进程边界
    subgraph Build[应用与构建]
        L[组件库]:::core
        G[提示与规范]:::core
    end
    subgraph Browser[浏览器运行时]
        P[流式解析器]:::core
        S[状态与查询]:::core
        R[React 视图]:::ok
    end
    subgraph Ext[外部服务]
        M[(模型服务)]:::external
        T[(工具与 MCP)]:::external
    end
    L -->|导出契约| G
    G -->|请求补全| M
    M -->|文本增量| P
    P -->|状态与声明| S
    P -->|渐进节点| R
    S -->|查询与变更| T
    R -->|动作事件| S
```

图左侧是生成准备：组件库先变成提示和模式，模型服务是外部依赖。右侧是执行：解析器产出节点与数据声明，状态与查询层调用工具，React 视图只消费已求值的组件树。这里的 **组件契约** 同时包含模型可写的语法、Schema 能接受的形状和前端可渲染的映射。

==生成一次，执行多次== 是这张图的中心约束。`Query()` 和 `Mutation()` 的每次调用由 `toolProvider` 承接，模型不参与；因此“界面生成错了”和“工具执行失败”必须进入不同的恢复路径。

**读图目标**：为什么语言核心不把 React、聊天状态或传输层纳入自身。

```mermaid
flowchart TD
    accTitle: 语言核心独立让三类消费方共享同一套解析能力
    L[语言核心]:::core --> R[React 视图]:::ok
    L --> C[Channels 输出]:::ok
    L --> S[服务端校验]:::ok
    U[UI 与协议依赖]:::warn -.->|并入内核时扩散| L
```

职责划分还有一个直接收益：`lang-core` 不依赖 React、Vue 或 Svelte，后端、Edge、CLI 和消息渠道都能复用它。若把 React 渲染、聊天状态与传输适配合并进语言核心，所有消费方都会被拖入同一套 UI 依赖和协议假设；反过来，把解析塞进 React，服务端校验和 Channels 也无法复用同一份解析结果。

**核心组件与状态归属**

| 子系统 | 组件 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 契约与语言 | `Library`、`generateSystemPrompt` | 应用构建端、CLI | Zod 组件定义到提示、spec、JSON Schema | 无运行时状态 | `packages/lang-core/src/library.ts`、`parser/prompt.ts` |
| 契约与语言 | `createStreamingParser` | React、Vue/Angular 等框架绑定 | 文本增量到 `ParseResult` | 解析器实例内的缓冲与水位 | `packages/lang-core/src/parser/parser.ts` |
| 执行与数据 | `evaluateRoot`、`createStore` | React | 解析树与状态到求值树 | 每个 Renderer 挂载一份 | `packages/lang-core/src/runtime/evaluator.ts`、`store.ts` |
| 执行与数据 | `createQueryManager` | React | Query/Mutation 与工具到快照 | 查询缓存、定时器、变更状态 | `packages/lang-core/src/runtime/queryManager.ts` |
| React 集成 | `Renderer`、`useOpenUIState` | 应用页面 | response、library、工具到 React 树 | 每次挂载解析器、仓库与查询管理器 | `packages/react-lang/src/Renderer.tsx`、`hooks/useOpenUIState.ts` |
| Agent 会话 | `ChatStore`、协议适配器 | 自定义 UI、`AgentInterface` | `Response` 到线程消息 | zustand 线程仓库；持久化在外部 | `packages/react-headless/src/store/createChatStore.ts`、`stream/processStreamedMessage.ts` |
| 渠道输出 | Channels 引擎 | Bot 服务 | 源文本与快照到平台消息 | `{source, state}` 由调用方存储 | `packages/channels/src/core/engine.ts` |
| 可选外壳 | `AgentInterface` | 应用页面 | llm、storage、library 到完整聊天界面 | 业务状态在 headless，布局在本地 | `packages/react-ui/src/components/AgentInterface/README.md` |
| 可选服务 | Server Autofix | 应用后端 | 生成结果到修复结果或流 | 外部服务，SDK 不持久化 | `packages/server/src/autofix/create-autofix.ts` |

前七行是后文逐一拆解的核心；`AgentInterface` 与 Autofix 是接入外壳或可选服务。`AgentInterface` 把 `react-headless` 的线程、消息和流，以及 `react-lang` 的自动 UI 渲染组合起来，自身不保存聊天业务状态。

## 核心组件逐一拆解

### 语言与契约子系统

#### 组件库与提示契约

`defineComponent` 接收名称、Zod props、描述和框架渲染器，`createLibrary` 把它们整理成 `components` 字典，并派生出提示、可序列化 spec 与 JSON Schema。它是模型可用组件集合的唯一入口。

**读图目标**：一份组件定义如何在构建期分叉成模型契约、解析模式和渲染映射。

```mermaid
flowchart TD
    accTitle: 同一份组件定义如何生成运行期需要的三种契约
    A([Zod 组件定义]):::entry --> B[创建组件库]:::core
    B --> C[系统提示]:::core
    B --> D[JSON Schema]:::store
    B --> E[渲染映射]:::core
    C --> G[(模型服务)]:::external
    G -->|语言文本| P[解析器]:::core
    D -->|参数表| P
    P -->|组件节点| H([组件树]):::ok
    E -->|组件映射| H
```

提示决定模型“能写什么”，JSON Schema 决定解析器“接受什么”，渲染映射决定运行期“能画出什么”。三份产物来自同一组组件，但服务不同阶段：提示给模型，模式给解析器，组件对象给 Renderer。

==组件库是提示、Schema、解析和渲染的唯一事实源==。这能解释为什么后端必须使用与前端一致的 spec：名称、props 顺序或枚举一旦漂移，模型写出的合法语句在客户端就可能变成 `unknown-component` 或 `type-mismatch`。

主要用法可以直接对照：

| 用法 | 触发入口 | 输出 | 典型消费方 |
| --- | --- | --- | --- |
| `prompt(options)` | 已持有 React 库的进程调用 | 系统提示字符串 | 前端或同构路由 |
| `toSpec()` | 构建期或服务端导出 | 不含 Zod 运行时的 `LibrarySpec` | 后端 `generateSystemPrompt` |
| `toJSONSchema()` | 创建解析器前调用 | 组件 `$defs`、函数与动作模式 | `createParser` 或 `createStreamingParser` |

库构建在 `root` 不存在，或函数/动作与内置、组件重名时立即抛错；它不会等到运行期才暴露这类配置问题。

以下组件定义据官方文档整理，省略导入和布局；注释为讲解补充。

```tsx
// 官方 Defining Components 文档的教程代码，注释为讲解补充
const StatCard = defineComponent({
  name: "StatCard",
  description: "显示指标名称与数值", // 描述会进入模型提示
  props: z.object({ label: z.string(), value: z.string() }), // 键顺序即位置参数顺序
  component: ({ props }) => (
    <div><strong>{props.label}</strong><span>{props.value}</span></div>
  ),
});

export const library = createLibrary({ root: "StatCard", components: [StatCard] });
const schema = library.toJSONSchema(); // 与 prompt() 共用同一组件定义
const prompt = library.prompt({ toolCalls: false, bindings: false });
```

位置参数是这套契约最敏感的边界。解析器按 Zod 对象键顺序，把 `Type(a, b)` 映射成 `{ propA: a, propB: b }`；因此重排 props 不只是代码风格变化，而是改变模型与解析器之间的线协议。

`packages/lang-core/src/parser/materialize.ts` 中的 `nameArgs` 与 `mapCallArgs` 展示了这一约束和失败降级。

```ts
// packages/lang-core/src/parser/materialize.ts — nameArgs 与 mapCallArgs 节选，注释已翻译
export function nameArgs(args: ASTNode[], params: ParamDef[]): Record<string, ASTNode> {
  const named: Record<string, ASTNode> = {};
  // 只按参数表顺序映射；多余参数被丢弃，不会作为额外 prop 透传
  for (let i = 0; i < params.length && i < args.length; i++) named[params[i]!.name] = args[i]!;
  return named;
}

// mapCallArgs 循环体内：必填无效时调用降为 Null；可选无效则按默认值或省略
let next = validateSchemaValue(lit.v, p.schema, name, `/${p.name}`, ctx);
if (next === INVALID) next = resolveInvalidValue(p.required, p.defaultValue);
if (next === INVALID) invalid = true;
else if (next === undefined) delete mapped[p.name];
else if (next !== lit.v) mapped[p.name] = toLiteralAST(next);
```

这段实现同时保障了“位置参数可预测”和“无效值不进入渲染树”。代价也很明确：模型不能自由使用命名参数，组件作者必须把 Zod 键顺序当作公开接口管理。

> **设计与实践**
> - 可迁移实践：模型只能使用受控组件时，把组件定义做成提示、模式与渲染共用的唯一源；适用条件是模型输出必须落在已知组件集合内。
> - 代价：位置参数绑定 Zod 键顺序，重排字段等于破坏线协议；Zod v4 是硬约束。
> - 更简替代：只维护 JSON Schema 和手写提示也能工作，但需要自己防止两份声明漂移。
> - 最小契约：组件名、参数表、必填项与渲染器映射必须同源；后端只拿可序列化 spec。
> - 防止：提示和前端 schema 版本不一致时，模型写出客户端不认识的组件或 props。
> - 边界测试：把 `label:string, count:number` 改成 `count:number, label:string`，按旧顺序解析 `Type("open", 12)`，期望判为类型错误并丢弃节点。

#### 流式解析器

解析器把赋值语句文本变成 `ElementNode` 树、状态声明、查询声明和变更声明。它不执行查询，也不调用模型；职责边界止于“解析、验证和降级”。

**读图目标**：完整语句缓存与未完成尾部如何在同一批增量中协作。

```mermaid
sequenceDiagram
    accTitle: 流式解析器如何复用完整语句并重解析尾部
    participant C as 调用方
    participant P as 流式解析器
    participant K as 已完成缓存
    participant A as 自动闭合
    C->>P: 传入累积文本
    P->>P: 重新预处理文本
    P->>K: 扫描完整语句
    K-->>P: 合并已解析结果
    P->>A: 自动闭合未完成尾部
    A-->>P: 补全括号与引号
    P->>P: 叠加暂态语句
    P-->>C: 返回 ParseResult
```

`set(fullText)` 先比较累积缓冲：若新文本不是旧文本的追加，就重置解析器；否则只取增量。完整语句通过水位线进入缓存，只有尾部语句会重新 tokenize、解析和自动闭合。

这带来两个可观察结果。第一，前向引用在定义尚未到达时只记录到 `meta.unresolved`，不报错；后续语句到达后重新物化即可补齐。第二，未完成的后续重定义不能覆盖同名完整语句，避免“刚渲染出的卡片被半截赋值抹掉”。

`createStreamParser` 的核心在于水位线与尾部叠加，源码节选如下。

```ts
// packages/lang-core/src/parser/parser.ts — scanNewCompleted 与 currentResult 节选，注释已翻译
// completedEnd 是已处理前缀在 cleaned 文本中的水位，只扫描新增后缀
for (let i = completedEnd; i < cleaned.length; i++) {
  // 省略字符串、括号与三元嵌套跟踪；只有深度 0 的换行才结束语句
  if (c === "\n" && depth <= 0 && ternaryDepth <= 0) {
    const t = cleaned.slice(stmtStart, i).trim();
    if (t) addStmt(t); // 完整语句进入缓存，后续 chunk 不重复解析
    stmtStart = i + 1;
    completedEnd = i + 1;
  }
}
// 尾部自动闭合；同名完整语句仍存在时，暂态重定义不覆盖它
const { text: closed, wasIncomplete } = autoClose(pendingText);
for (const s of split(tokenize(closed))) {
  if (completedStmtMap.has(s.id) && wasIncomplete) continue;
  // ... 解析并叠加暂态语句
}
```

这段实现保障了渐进渲染的可用性，但暂态树不是最终答案。`useOpenUIErrors` 在 `isStreaming` 为真时清空并暂缓 `onError`，流结束后才把解析、运行时和查询错误统一上报；这正是避免把半截括号当成用户可见错误。

> **设计与实践**
> - 可迁移实践：文本按 token 到达时，保留已完成语句缓存，只重解析尾部；适用条件是增量前缀基本稳定。
> - 代价：每个 chunk 仍要扫描尾部和重新物化引用；过长的单条语句会放大增量开销。
> - 更简替代：每次全量解析实现更短，但丢掉了长对话中的增量成本优势。
> - 最小契约：`set` 只接受整段文本并正确处理非追加替换；流结束必须给出 `incomplete` 终态。
> - 防止：半截重定义覆盖已展示的组件，或把暂态未闭合括号当成最终错误。
> - 边界测试：先推送完整 `a = Title("x")`，再推送半截 `a = Title("y`，期望旧树仍是 `x`；补上 `")` 后期望变成 `y`。

**子系统设计与实践：语言与契约**

- 分工：组件库负责“允许什么”，解析器负责“文本如何合法化”，两者通过同一份 JSON Schema 对接。
- 共同保证：未知组件不会进入渲染树，位置参数按固定顺序解释，暂态流不覆盖已完成内容。
- 可迁移实践：模型输出必须受控且文本流式到达时，把模型可见契约做成构建期可序列化产物。
- 代价：构建期要维护 spec 与前端库的版本一致；解析器还要承担暂态容错。
- 更简替代：手写 JSON Schema 加全量解析即可；最小契约是组件集合、参数顺序、错误码与降级规则稳定。
- 边界测试：删掉一个已注册组件但保留旧提示，期望解析器记录 `unknown-component` 并丢弃节点，而不是渲染空白元素。

### 执行与数据子系统

#### 求值器与状态仓库

`evaluateRoot` 把解析树中的 AST 节点求值为具体 props，`createStore` 保存 `$variable` 和表单字段。求值过程无 React 依赖，React 只负责订阅快照并重绘。

**读图目标**：一次状态写入如何穿过快照、求值上下文和组件树。

```mermaid
flowchart TD
    accTitle: 状态变化如何到达 React 组件属性
    A([用户输入]):::entry --> B[写状态仓库]:::core
    B --> C[生成快照]:::store
    C --> D[组装求值上下文]:::core
    Q[(查询快照)]:::store --> D
    D --> E[求值根组件]:::core
    E --> F[映射 React 节点]:::ok
    F --> G([组件重绘]):::ok
```

状态写入只更新仓库；`useSyncExternalStore` 让 React 拿到新快照，`useOpenUIState` 再用实时 `getState` 与 `resolveRef` 组装求值上下文。查询快照是第二个订阅源，因此数据返回也会触发重绘。

`ActionPlan` 不会被提前执行。求值时它保持为 `{steps: [...]}` 数据，等按钮回调进入 `triggerAction` 才按顺序运行 `@Set`、`@Reset`、`@Run` 等步骤；这保证了“声明界面”和“执行点击”在不同时间发生。

| 状态 | 写入入口 | 存储形态 | 主要用途 |
| --- | --- | --- | --- |
| `$variable` 绑定 | 组件经 `useStateField`，动作经 `@Set` 或 `@Reset` | Store 顶层原始值 | 查询参数、条件渲染 |
| 表单字段 | `setFieldValue` / `getFieldValue` | 顶层或 `formName` 下 `{ value, componentType }` | 校验与持久化 |
| 查询/变更快照 | `QueryManager` 内部提交 | 独立 `QuerySnapshot` | 数据、加载与错误 |

`Store.initialize` 明确了持久化值与新默认值的优先级。源码注释指出，流式读取半截声明时得到的默认值不应被当作持久化结果；已持久化的值也不会被后续默认值覆盖。

```ts
// packages/lang-core/src/runtime/store.ts — initialize 节选，注释已翻译
// 默认值只覆盖尚未被用户改动的 pristine 键；用户输入与持久化值优先
function initialize(defaults: Record<string, unknown>, persisted: Record<string, unknown>) {
  let changed = false;
  for (const key of Object.keys(persisted)) {
    pristine.delete(key);
    if (!state.has(key) || !Object.is(state.get(key), persisted[key])) {
      state.set(key, persisted[key]);
      changed = true;
    }
  }
  for (const key of Object.keys(defaults)) {
    if (!state.has(key)) {
      state.set(key, defaults[key]);
      pristine.add(key);
      changed = true;
    } else if (pristine.has(key) && !Object.is(state.get(key), defaults[key])) {
      state.set(key, defaults[key]);
      changed = true;
    }
  }
  if (changed) { rebuildSnapshot(); notify(); }
}
```

这段实现防住的是“流式重解析把用户输入改回去”。它不负责跨刷新持久化；是否保存、保存成什么格式，由外层 `onStateUpdate`、消息协议或存储适配器决定。

> **设计与实践**
> - 可迁移实践：需要表单回填与脚本化交互时，让状态仓库独立于 UI 框架，求值器读取实时值；适用条件是状态需要跨组件共享或持久化。
> - 代价：任何状态或查询快照变化都可能触发整棵树重算，依赖 `React.memo` 和 `rendersSame` 降低重复渲染。
> - 更简替代：把状态放在组件 `useState` 里在小型 UI 可行，但难以持久化表单和复用求值器。
> - 最小契约：`$variable` 默认值、用户输入、持久化值三者优先级必须明确，且默认值不能覆盖用户值。
> - 防止：流式重解析产生的默认值把用户已经填写的表单改回去。
> - 边界测试：先用半截流写入默认值，再完成后重新解析；期望用户已经修改的字段保持不变。

#### 查询与变更管理器

`createQueryManager` 负责把 `QueryStatementInfo` 和 `MutationStatementInfo` 变成可订阅快照。它处理缓存键、在途去重、自动刷新、等待依赖、失效、错误分类和变更单飞，是交互期的核心状态机。

**读图目标**：一个查询条目从等待依赖到可重试的概念状态，以及对应的边界。

```mermaid
stateDiagram-v2
    accTitle: 查询条目从依赖等待到可重试的状态流转
    [*] --> 等待依赖: 求值
    等待依赖 --> 待取数: 依赖就绪
    待取数 --> 加载中: 无缓存
    加载中 --> 已就绪: 成功
    加载中 --> 加载失败: 失败
    加载中 --> 待重取: 在途失效
    待重取 --> 加载中: 请求结束
    已就绪 --> 待取数: 键变化
    加载失败 --> 待取数: 重试
    已就绪 --> [*]: 移除
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 等待依赖 | `waitFor` 引用的查询尚无结果 | 不发起调用，`getResult` 返回默认值 | 等待上游完成或重试上游 |
| 待取数 | 缓存无数据且依赖已就绪 | 由 `runDue` 调度，可立即拉取 | 等待调度 |
| 加载中 | `executeFetch` 正在执行 | 旧键同缓存键的并发请求共享 `inFlight` | 可失效，结束后再取 |
| 已就绪 | 数据写入缓存 | 快照含数据；旧键不再被引用时清理 | 改参数、失效、移除 |
| 加载失败 | 工具抛错 | 错误写入快照；有旧数据时仍可读取旧数据 | 重试查询或修复工具 |
| 待重取 | 请求在途时收到失效 | `loading` 仍为真，`needsRefetch` 记下补取 | 等当前请求结束自动再取 |

源码没有显式枚举这些状态，而是用 `loading`、`due`、`needsRefetch`、`waiting` 和 `prevCacheKey` 等字段表达。概念状态有助于读懂 `applyNodes`、`runDue` 与 `invalidate` 的分工，不能当作源码中的正式类型。

`Query` 和 `Mutation` 共用管理器但语义不同：

| 用法 | 触发条件 | 输入到输出 | 失败与约束 |
| --- | --- | --- | --- |
| `Query("list_tickets", {state: $state}, {rows: []})` | 流结束后、依赖变化、失效或定时刷新 | 工具名、参数、默认值到查询快照 | 失败保留默认值并分类；旧键返回被丢弃 |
| `Mutation("create_ticket", {title: $title})` | 仅由 `@Run(createResult)` 触发 | 工具名、参数到 `{status, data 或 error}` | `loading` 时拒绝并发；失败返回 `false` 中止计划 |

`invalidate(ids)` 把条目转为待重取，或在无请求时立即执行；它不会取消已经发出的工具调用，因为 `ToolProvider.callTool` 没有接收 `AbortSignal`。

这条边界非常关键：失效的语义是“结果到达后不采用”，不是“停止副作用”。下图把缓存键与返回核对分开，下一节的时序会把它落到一次筛选变化上。

```ts
// packages/lang-core/src/runtime/queryManager.ts — buildCacheKey 与 executeFetch 节选，注释已翻译
function buildCacheKey(toolName: string, args: unknown, deps: unknown): string {
  const depsKey = deps != null ? "::" + stableStringify(deps) : "";
  // 工具名、参数和显式依赖都进入键；对象键顺序不影响结果
  return toolName + "::" + stableStringify(args) + depsKey;
}

// executeFetch 返回时重新核对当前键
const current = queries.get(statementId);
if (!current || current.cacheKey !== fetchKey) {
  entry.inFlight = false;
  return; // 不写 cache，不通知订阅者，不覆盖新键
}
entry.data = data ?? null;
entry.failure = undefined;
```

这段实现防住的是“旧查询晚到覆盖新查询”。它不等于取消：底层工具调用可能已经产生日志、计费或外部副作用，应用仍需把读查询设计成可重放、可丢弃的操作。

> **设计与实践**
> - 可迁移实践：有筛选联动或并发查询时，缓存键覆盖工具、参数与依赖，返回时校验当前键；适用条件是同一查询可能因输入变化反复执行。
> - 代价：没有请求取消信号，旧调用仍会占资源；缓存生命周期依赖引用清理，长时间页面需要关注定时器和条目移除。
> - 更简替代：只有一个查询且无并发筛选时，可以省略缓存，只保留“返回前核对参数”的检查。
> - 最小契约：查询键必须包含所有影响结果的显式输入；变更必须拒绝并发；失败要能区分工具不存在、MCP 错误和普通工具错误。
> - 防止：旧筛选的查询晚到，覆盖新筛选已经渲染的数据。
> - 边界测试：先发起 `{state:"open"}` 的查询，返回前把状态改为 `"closed"` 并让两个 Promise 乱序完成；期望最终快照只包含 `"closed"` 的结果，旧结果被丢弃。

**子系统设计与实践：执行与数据**

- 分工：求值器负责把 AST 变成值，状态仓库保存可变输入，查询管理器维护异步数据及其失败状态。
- 共同保证：状态变化可预测地重算，异步结果不会因竞态覆盖新输入，新到的查询与变更不会在生成流结束前提交。
- 可迁移实践：存在筛选联动时，把“读”做成带键缓存、可失效的查询，把“写”做成显式触发且单飞的命令。
- 代价：要维护缓存键、依赖和生命周期；没有取消信号时旧调用仍会占资源。
- 更简替代：单查询且无并发时可删缓存与定时器；最小契约是返回前核对当前键、写操作拒绝并发。
- 边界测试：在 `isStreaming=true` 时传入带 `Query()` 的程序，期望工具不被调用；流结束后再调用一次，期望只调用一次。

### React 集成与 Agent 会话子系统

#### React 渲染器

`Renderer` 把解析器、状态仓库、查询管理器和 React 组件树装进一个上下文。它接收原始文本而不是已解析树，因此在流式期间可以自行决定何时求值、何时提交查询。

**读图目标**：Renderer 的公开契约、运行时对象与解析结果之间的关系。

```mermaid
classDiagram
    accTitle: React 渲染器依赖的公开契约与运行时对象
    class RendererProps {
      +response
      +library
      +isStreaming
      +toolProvider
      +initialState
    }
    class Library {
      +components
      +root
      +prompt()
      +toJSONSchema()
    }
    class ToolProvider {
      <<interface>>
      +callTool(toolName, args)
    }
    class McpClientLike {
      <<interface>>
      +callTool(params)
    }
    class QueryManager {
      +evaluateStatements()
      +fireMutation()
      +getSnapshot()
    }
    class ParseResult {
      +root
      +meta
      +queryStatements
      +mutationStatements
    }
    class ElementNode {
      +typeName
      +props
      +statementId
    }
    RendererProps ..> Library
    RendererProps ..> ToolProvider : 归一化
    RendererProps ..> McpClientLike : 可选输入
    QueryManager ..> ToolProvider
    ParseResult *-- ElementNode
    RendererProps ..> ParseResult : 产出
```

图中是 TypeScript 接口、组件 props 与解析树的映射，不是继承体系。`McpClientLike` 和函数表都只是输入形状；Renderer 会把它们归一化成内部 `ToolProvider`，再把统一错误交给查询管理器。类型只保证 `RendererProps` 与 `ElementNode` 的结构；组件名是否在 `library.components` 中、props 能否通过 Zod 校验、工具返回是否满足预期，都要靠解析期和运行期检查。

**读图目标**：流式阶段为什么只渲染而不提交查询。

```mermaid
flowchart TD
    accTitle: 流式响应期间查询提交的拦截条件
    A([文本增量]):::entry --> B{可提交}:::core
    B -->|否| C[解析与暂态渲染]:::warn
    B -->|是| D[提交查询声明]:::core
    D --> E[查询管理器]:::store
    E --> F([工具提供方]):::external
```

`useOpenUIState` 在 `isStreaming` 为真、响应包未完成或 `bundle.error` 存在时设置 `blocked`，阻止查询提交；这是“半截 Query 参数先打到后端”的直接防线。流结束后，它调用 `evaluateStatements`，再由 `evaluateRoot` 生成新的求值树。

```ts
// packages/react-lang/src/hooks/useOpenUIState.ts — 节选，注释已翻译
const blocked = isStreaming || !bundle.complete || !!bundle.error;

useEffect(() => {
  if (blocked) return;
  // 流结束后才提交查询，避免未完成的参数或声明先行执行
  queryManager.evaluateStatements(result?.queryStatements ?? [], evaluationContext, {
    extraDeps: scriptDeps,
  });
}, [blocked, result?.queryStatements, queryManager, evaluationContext, scriptDeps, storeSnapshot]);

const evaluatedResult = useMemo(() => {
  if (!result?.root && !result?.rootExpression) return result;
  const errors: OpenUIError[] = [];
  const evalCtx: EvalContext = { ctx: evaluationContext, library, store, errors };
  try {
    const evaluatedRoot = evaluateRoot(result, evalCtx);
    runtimeErrorsRef.current = errors;
    return { ...result, root: evaluatedRoot }; // 不改写原始 ParseResult
  } catch (e) {
    // 异常兜底：回退到未求值的 result（错误收集已省略）
    return result;
  }
}, [result, evaluationContext, library, store, storeSnapshot, querySnapshot]);
```

Renderer 同时把工具输入统一成稳定对象：`toolProviderInputRef` 每次渲染更新引用，但 `stableToolProvider` 只创建一次。这样函数表更新、闭包变化或 provider 替换不会导致 QueryManager 重建，旧查询也不会因为对象身份变化被清空。

```ts
// packages/react-lang/src/Renderer.tsx — stableToolProvider 节选，注释已翻译
const toolProviderInputRef = useRef(toolProvider);
toolProviderInputRef.current = toolProvider;

const stableToolProvider = useRef<ToolProvider>({
  async callTool(toolName, args) {
    const current = toolProviderInputRef.current ?? null;
    if (current == null) throw new Error("[openui] toolProvider is null");
    // MCP：转换调用形状，并把 MCP 信封归一化为业务数据
    if (typeof (current as McpClientLike).callTool === "function") {
      const result = await (current as McpClientLike).callTool({ name: toolName, arguments: args });
      return extractToolResult(result);
    }
    // 函数表：缺工具时进入 tool-not-found 分支，而不是静默返回 undefined
    const fn = (current as Record<string, (a: Record<string, unknown>) => Promise<unknown>>)[toolName];
    if (!fn) throw new ToolNotFoundError(toolName, Object.keys(current));
    return fn(args);
  },
});
```

这种设计也决定了渲染错误的恢复方式：`ElementErrorBoundary` 会保留上一次成功渲染的 children，等新的 children 到来后自动退出错误态；它不会把一个组件崩溃扩散成整页白屏。

> **设计与实践**
> - 可迁移实践：在 React 中承载生成式 UI 时，把解析、状态与查询放进同一挂载生命周期；适用条件是工具调用没有副作用或可由宿主自行约束。
> - 代价：`Renderer` 上下文较大，整树重算依赖 memo 与节点比较；组件作者需要遵守 `renderNode` 和 `useStateField` 等约定。
> - 更简替代：直接调用 `createParser` 和 `evaluate`，自己管理状态，可以裁剪依赖，但需要重做查询生命周期与错误边界。
> - 最小契约：`response` 变化必须驱动解析更新，`isStreaming` 必须阻断查询，`toolProvider` 身份变化不能重建状态。
> - 防止：流未结束时提交半截查询参数，或 provider 引用变化清空正在进行的查询。
> - 边界测试：让 `response` 停在未闭合的 `Query(` 上并保持 `isStreaming`，期望没有工具调用；补全并结束流后，期望查询只调用一次。

#### 聊天状态与协议适配

`react-headless` 不规定聊天 UI，而把请求、流解析、线程存储和消息归并拆成四个契约，由 `ChatProvider` 装配。`processStreamedMessage` 是 **事件归并器**，只消费规范事件，不理解某个 provider 的 SSE 格式。

**读图目标**：协议、传输、存储和线程状态各自被哪个接口拥有。

```mermaid
classDiagram
    accTitle: 聊天客户端把传输存储与状态归并拆成三个契约
    class ChatProvider {
      +llm ChatLLM
      +storage ChatStorage
    }
    class ChatStore {
      +messages
      +isRunning
      +processMessage()
      +cancelMessage()
    }
    class ChatLLM {
      <<interface>>
      +send()
      +streamProtocol
    }
    class StreamProtocolAdapter {
      <<interface>>
      +parse()
    }
    class ChatStorage {
      <<interface>>
      +thread ThreadStorage
      +artifact ArtifactStorage
    }
    class ThreadStorage {
      <<interface>>
      +listThreads()
      +createThread()
      +getMessages()
    }
    ChatProvider *-- ChatStore
    ChatProvider ..> ChatLLM
    ChatProvider ..> ChatStorage
    ChatLLM ..> StreamProtocolAdapter
    ChatStorage *-- ThreadStorage
    ChatStore ..> ChatLLM
```

`ChatLLM.send` 只负责发出请求并返回 `Response`；`StreamProtocolAdapter.parse` 把 SSE 或 JSON 流规范化成 AG-UI 事件。`ChatStorage` 用 Promise 接口管理线程与消息；未传 `storage` 时使用内存实现，不跨刷新持久化。

**读图目标**：一条用户消息如何进入线程仓库，并在事件层被归并为助手消息与工具消息。

```mermaid
sequenceDiagram
    accTitle: 一条聊天流如何归并为线程消息
    box 浏览器
        participant U as 聊天界面
        participant S as 聊天仓库
        participant A as 协议适配器
    end
    participant L as 模型服务
    U->>S: 提交用户消息
    S->>S: 乐观追加并置运行态
    S->>L: 发送消息与信号
    L-->>S: 响应流
    S->>A: 解析响应流
    A-->>S: AG-UI 事件
    S->>S: 归并文本与工具调用
    Note over S: 只归一化事件，不执行工具
    alt 收到运行错误
        S->>S: 清理执行态并写入线程错误
    else 正常结束
        S->>S: 清理运行态
    end
    S-->>U: 提交更新后的消息
```

`createChatStore.processMessage` 在入口拒绝重入：已有 `isRunning` 时直接返回；否则创建 `AbortController`，先乐观追加用户消息，必要时创建线程，再调用 `llm.send`。非 2xx 响应进入错误路径，流事件则交给 `processStreamedMessage`。

`processStreamedMessage` 按 `toolCallId` 累积参数，`TOOL_CALL_END` 只把调用标为等待结果，`TOOL_CALL_RESULT` 再更新同一条工具消息并清除执行态。`RUN_ERROR` 会清除未完成调用的执行标志，但不伪造空结果；已经交付的结果会保留。

```ts
// packages/react-headless/src/stream/processStreamedMessage.ts — TOOL_CALL_RESULT 与 RUN_ERROR 节选，注释已翻译
case EventType.TOOL_CALL_RESULT: {
  clearToolExecuting(event.toolCallId);
  inFlightToolCallIds.delete(event.toolCallId);
  // 先发布被帧节流延迟的助手消息，确保结果能配到工具调用
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
    updateMessage(currentMessage);
  }
  // 失败标记会映射到 ToolMessage.error（此处省略字段拼装）
  const existing = toolMessagesByCallId.get(event.toolCallId);
  if (existing) {
    const updated: ToolMessage = { ...existing, content: event.content };
    toolMessagesByCallId.set(event.toolCallId, updated);
    updateMessage(updated); // 同一调用的结果原地覆盖，不新增消息
  } else {
    const toolMessage: ToolMessage = {
      id: crypto.randomUUID(), role: "tool", toolCallId: event.toolCallId, content: event.content,
    };
    toolMessagesByCallId.set(event.toolCallId, toolMessage);
    createMessage(toolMessage);
  }
  continue;
}

case EventType.RUN_ERROR: {
  // 只清理未完成调用的执行态，不合成空结果；已交付结果不在集合中
  for (const toolCallId of inFlightToolCallIds) clearToolExecuting(toolCallId);
  inFlightToolCallIds.clear();
  throw new Error("stream failed"); // 实际抛出适配器给出的错误文本
}
```

- `processStreamedMessage` 不调用任何工具执行器；参数只保存在助手消息与 `executingToolCallIds` 中。
- 应用或 Agent 服务必须执行工具，再送回 `TOOL_CALL_RESULT` 或下一轮 `tool` 消息。
- Vercel AI 适配器明确不支持 provider-executed tools，因为 AG-UI 消息无法保留其执行语义。

> **设计与实践**
> - 可迁移实践：需要接多种 Agent 协议时，先拆开传输、解析、存储与归并契约，再按 `toolCallId` 幂等归并；适用条件是宿主自己负责工具执行。
> - 代价：桥接层无法保证工具被执行，应用必须补齐 agent loop 或后端编排；不同 provider 的工具语义并非等价。
> - 更简替代：只接一个模型提供商时，可以直接写一个 `AsyncIterable` reducer 并去掉 AG-UI 适配层。
> - 最小契约：`send` 返回可消费流；适配器只产出规范事件；错误与取消不能写出重复或空的最终消息。
> - 防止：工具结果重复插入、运行错误清空已交付结果，或取消被误记为线程错误。
> - 边界测试：发送 `TOOL_CALL_END` 但不给 `TOOL_CALL_RESULT`，再发 `RUN_ERROR`，期望执行态被清理且不出现空工具消息；若此前已交付结果，期望该结果保留。

`AgentInterface` 是可选外壳：线程、消息和流来自 headless，自动 UI 来自 `react-lang`，自身只处理布局、侧栏、工作区与插槽。

截至上述提交，自动 GenUI 的 `GenUIAssistantMessage` 调用 `Renderer` 时没有传 `toolProvider`。需要 `Query()` / `Mutation()` 时，应自定义 `AssistantMessage`，或直接使用 `Renderer` 接工具。

**子系统设计与实践：React 与会话**

- 分工：Renderer 管“程序到组件”，headless 管“协议到消息”，AgentInterface 管“消息到界面外壳”。
- 共同保证：解析与查询的生命周期可挂载、可释放；聊天流按事件归并且失败、取消有明确终态；UI 可以替换而不动协议。
- 可迁移实践：同时存在生成 UI 与聊天线程时，先把线程状态放进无 UI 的 store，再用组件库包外壳。
- 代价：多一层事件归并与上下文；跨 provider 的工具语义不能完全统一。
- 更简替代：只渲染单条消息时直接用 `Renderer`；最小契约是流可取消、工具结果按 ID 幂等、错误不覆盖已完成结果。
- 边界测试：在流进行中调用 `cancelMessage`，期望 `isRunning` 变回 false 且不写 `threadError`；再发一条消息，期望能正常开始新运行。

### 渠道输出子系统

#### 渠道引擎 Channels

Channels 把同一份 OpenUI Lang 编译成 Slack Block Kit、Teams Adaptive Cards、Discord 组件、Telegram 或 WhatsApp 的原生消息。它服务的是 Bot 进程，不是浏览器 DOM。

**读图目标**：一次点击如何在不调用模型的前提下，从源文本和状态快照重新得到平台消息。

```mermaid
flowchart TD
    accTitle: 渠道引擎在源文本状态与平台消息之间执行无状态链路
    A([源文本]):::entry --> P[解析程序]:::core
    S[(状态快照)]:::store --> I[合并并初始化]:::core
    P --> I
    I --> Q[运行查询]:::core
    Q --> E[求值并遍历]:::core
    E --> O[平台消息载荷]:::core
    O --> U([更新原消息]):::ok
```

`createEngine(channel)` 绑定平台 `ChannelLibrary` 与可选工具提供方，返回 `renderState`、`applyInteraction`、`applyAction`、`submitForm`。引擎不存储、不发网络请求；调用方发送 `output`，并把新状态写回 `MessageStore`。

一个交互的固定顺序是：解析源文本、用合并后的快照初始化状态、先运行全部查询、再执行按钮或输入对应的动作、再运行一次查询、求值并遍历渠道组件。查询失败时保留声明的默认值，UI 仍可渲染；这意味着 Bot 的卡片在工具不可用时会显示默认值，而不是空白。

如果源文本没有可用的 `root`，引擎直接返回 `channel.errorMessage()` 的结果；这时不会进入查询或动作执行。

**读图目标**：源文本不可渲染时，引擎在哪一步提前返回。

```mermaid
flowchart TD
    accTitle: 渠道引擎对入口缺失的提前返回路径
    A([源文本]):::entry --> B{root 可用}:::core
    B -->|否| C([返回错误消息]):::danger
    B -->|是| D[初始化与查询]:::core
    D --> E[执行交互]:::core
    E --> F([渲染输出]):::ok
```

```ts
// packages/channels/src/core/engine.ts — applyInteraction 节选，注释已翻译
const parsed = parseChecked(source);
const merged = patch ? { ...state, ...patch } : state;
if (!parsed.root) return errorResult(merged); // 没有入口时不执行查询或动作
const store = createStore();
store.initialize(parsed.stateDeclarations, merged);
const refs = new Map<string, unknown>();
const evalCtx = evalContextFor(store, refs);
await runQueries(parsed, evalCtx, refs); // 先取数，才能求值组件属性

if (actionId !== undefined) {
  const w = walkTree(evaluateElementProps(parsed.root, evalCtx), library, store.getSnapshot());
  const formAction = w.forms[actionId]?.action;
  const entry = w.actionMap[actionId] ?? (formAction ? { kind: "action", plan: formAction } : undefined);
  if (entry?.kind === "action") await executePlan(parsed, entry.plan, store, evalCtx, refs); // 注意：executePlan 当前不因 mutation 失败而中止
  else if (entry?.kind === "input") store.set(entry.target, value);
  await runQueries(parsed, evalCtx, refs); // 状态变了再取一次
}
return render(parsed, evalCtx, store);
```

这里没有复用 React 的 `QueryManager`：渠道引擎按交互逐次执行查询，不维护客户端缓存和在途键校验，换取更简单的无状态服务端实现。代价是并发交互缺少版本保护；`MessageStore` 只有 `get` 与 `save`，源码未提供 CAS 或版本号，调用方需要避免同一消息的并发写入。

::warning[渠道引擎的 executePlan 未在 mutation 失败后中止]

`runMutation` 只把错误写入结果表，`executePlan` 仍继续遍历后续步骤。规范与 React 的 `triggerAction` 都要求 `@Run` 失败后停止动作；材料未说明渠道引擎是遗漏还是有意简化。

> **设计与实践**
> - 可迁移实践：Bot 与 Web 复用同一套界面描述时，让服务端从 `{source, state}` 无状态重算并直接产出平台节点；适用条件是同一消息的交互由调用方串行化。
> - 代价：没有客户端缓存、细粒度更新和查询竞态保护；依赖调用方串行化同一消息的交互并持久化状态。
> - 更简替代：只要静态卡片、没有按钮和查询时，可以直接在服务端渲染一次，不必引入 MessageStore。
> - 最小契约：引擎不持久化状态；在工具结果相同的前提下，同一输入得到同一输出；查询失败保留默认值。
> - 防止：工具不可用时卡片变成空白，或旧交互快照覆盖新状态。
> - 边界测试：同一消息并发两次筛选点击，期望调用方用串行化或版本校验避免旧快照覆盖新快照；模型调用次数在整个交互中为 0。

**子系统设计与实践：多渠道输出**

- 分工：`lang-core` 提供解析、状态、求值和动作模型，渠道库提供组件到平台载荷的映射，`MessageStore` 提供每次消息的源与状态。
- 共同保证：模型只生成一次，点击可重算；平台差异被隔离在 `ChannelLibrary` 和 `finalize`；失败时仍有可渲染默认值。
- 可迁移实践：Web 与 Bot 共用同一套界面描述时，跨表面复用“程序 + 状态”，不要复用“DOM 节点”。
- 代价：服务端逐次重算，没有细粒度缓存；同一消息的并发写入需要调用方控制。
- 更简替代：纯展示卡片直接服务端渲染一次；最小契约是 `{source, state}` 确定性渲染、平台限制留在适配层。
- 边界测试：在同一源文本上连续执行两次 `applyAction`，期望查询以新状态重算、动作只执行一次；`MessageStore` 中保存的 `state` 与输出一致。

## 核心运行链路

下面沿用全景图中的参与者：应用路由、模型服务、React 视图、工具与 MCP，以及聊天仓库。重点看状态提交点与失败后的责任方。

### 典型成功路径：生成、首屏与首次查询

**读图目标**：模型文本何时变成可见界面，首次查询在哪个时间点提交。

```mermaid
sequenceDiagram
    accTitle: 一次工单界面的生成与首次查询时序
    participant U as 用户
    participant A as 应用路由
    participant M as 模型服务
    participant B as React 视图
    participant T as 工具与 MCP
    U->>A: 请求工单界面
    A->>M: 提示与工具
    M-->>A: 语言增量
    A-->>B: 转发增量
    B-->>U: 渲染界面
    B->>B: 结束后提交查询
    B->>T: list_tickets
    T-->>B: rows
    B-->>U: 填充表格
```

经典工单程序会先声明 `root`，再声明 `Query()` 和 `Mutation()`。流式阶段只渲染 `root` 能物化的部分；完整流结束后，`useOpenUIState` 才调用 `evaluateStatements`，查询管理器再用默认值先渲染、随后替换成真实数据。

页面能出现，不代表程序已经完整。未解析的引用可能只是定义尚未到达；因此“可见”与“有效”是两套判断。Renderer 在流结束前不提交查询，也不把暂态错误交给 `onError`。

```text
root = Stack([header, form, tbl])
tickets = Query("list_tickets", {}, {rows: []})
tbl = Table([Col("Title", tickets.rows.title)])
```

上例中 `tbl` 依赖 `tickets`。`getResult("tickets")` 在首次查询前返回默认 `{rows: []}`，表格先渲染空行；工具返回后才出现真实行。查询的结果、加载和错误共同进入快照，驱动同一棵树重绘。

### 写入、失败与后续动作

**读图目标**：一次提交如何写入、刷新列表，以及失败时为什么后续动作必须停止。

```mermaid
sequenceDiagram
    accTitle: 提交变更后刷新查询以及失败分支
    participant U as 用户
    participant B as React 视图
    participant T as 工具与 MCP
    U->>B: 点击创建
    B->>B: 求值 Mutation 参数
    B->>T: create_ticket
    alt 写入成功
        T-->>B: success
        B->>T: 失效并重取 list_tickets
        T-->>B: rows
        B->>B: 重置表单状态
        B-->>U: 新表格与清空后的表单
    else 写入失败
        T-->>B: error
        B->>B: 停止后续动作
        B-->>U: 显示错误提示
    end
```

`triggerAction` 按顺序遍历 `ActionPlan.steps`。当步骤是 `@Run(mutation)` 时，它读取 `mutationStatements` 的 AST 并求值参数，然后等待 `fireMutation`；返回 false 就立即停止整个计划，因此后面的 `@Run(query)` 或 `@Reset` 不会执行。

`fireMutation` 先发布 `loading`，成功后写 `success`；同一 `statementId` 在 `loading` 时拒绝再次提交。失败把 `m.result` 置为 `error`，并把 `code` 写入 `m.error`。

**读图目标**：单次 Mutation 的状态与拒绝并发的位置。

```mermaid
stateDiagram-v2
    accTitle: 单次变更从触发到成功或失败的边界
    [*] --> 空闲
    空闲 --> 加载中: 触发变更
    加载中 --> 成功: 工具返回
    加载中 --> 失败: 工具报错
    加载中 --> 加载中: 拒绝重复提交
    成功 --> 加载中: 再次触发
    失败 --> 加载中: 再次触发
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 | 注册但未触发 | `status` 为 `idle` | 可由 `@Run` 触发 |
| 加载中 | `fireMutation` 发出工具调用 | `status` 为 `loading`，并发提交返回 `false` | 等待成功或失败 |
| 成功 | 工具正常返回 | 保存 `data`，动作计划继续 | 刷新查询或再次触发 |
| 失败 | 工具抛错 | 保存错误文本与错误码 | 停止后续步骤，允许重试 |

`triggerAction` 只在 mutation 成功后执行后续步骤；失败会立即结束计划，避免“创建失败但表单已清空”。==写入失败必须停止后续动作==，否则会出现假成功。

`fireMutation` 只有调用方传入 `refreshQueryIds` 才主动失效；React 的 `triggerAction` 把刷新写在下一步 `@Run(tickets)`；Channels 在每个动作后重跑全部查询。

### 取消与流错误

**读图目标**：用户取消和流内错误如何结束一次聊天运行，以及它们对线程错误的不同处理。

```mermaid
sequenceDiagram
    accTitle: 取消与流错误如何结束一次聊天运行
    participant U as 聊天界面
    participant S as 聊天仓库
    participant L as 模型服务
    U->>S: processMessage
    S->>L: send 并携带取消信号
    alt 用户取消
        U->>S: cancelMessage
        S->>L: abort
        S->>S: 清理运行态且不写 threadError
    else 流内错误
        L-->>S: RUN_ERROR
        S->>S: 清理执行中工具并写入 threadError
    end
    S-->>U: isRunning 变为 false
```

`cancelMessage` 调用当前 `_abortController.abort()`；abort 监听器先清 `_abortController` 与 `isRunning`，`finally` 再清空 `executingToolCallIds`。

外层 `catch` 只在 `!abortController.signal.aborted` 时写 `threadError`，因此用户取消不会被当成错误。

`RUN_ERROR` 则由适配器转成事件，`processStreamedMessage` 抛错，外层写 `threadError`；它只清执行标志，不为没有结果的工具调用合成空消息。已经到达的 `TOOL_CALL_RESULT` 会先被移出 `inFlightToolCallIds`，因此不会被晚到的运行错误追溯污染。

错误后的重试是新的 `processMessage`，不是对旧流的续读。若应用自己实现了工具执行，它还需要在下一轮请求中补齐工具结果消息，否则大多数模型提供商会拒绝悬挂的 `tool_call`。

## 关键机制与设计取舍

### 机制：组件库即协议

**读图目标**：模型输出的结构错误如何被校验、记录并回到修复循环，而不是变成运行时异常。

```mermaid
flowchart TD
    accTitle: 组件库校验如何把生成错误变成可修正反馈
    A([模型输出]):::entry --> B{库校验}:::core
    B -->|未知组件| C[记录错误并丢弃]:::danger
    B -->|必填缺失| C
    B -->|通过| D[求值并渲染]:::ok
    C --> E[结构化错误]:::warn
    E --> F[宿主修复或重生成]:::async
    F --> A
```

`createLibrary` 不只收集组件，它也决定提示中可见的签名、`toJSONSchema()` 的 `$defs` 以及解析时参数表的顺序。生成、校验和执行因此共享同一个组件库对象；错误码则把“模型写法不对”翻译成可定位到语句和属性的反馈。

**读图目标**：宿主可以按 `source` 如何分流错误；这是一条设计建议，SDK 只提供字段，不强制处理策略。

```mermaid
flowchart TD
    accTitle: 不同来源的错误分别进入修复展示或重试
    A([解析或渲染]):::entry --> B{错误来源}:::core
    B -->|语言| C[解析错误]:::danger
    B -->|执行| D[运行时错误]:::danger
    B -->|查询| E[查询错误]:::warn
    B -->|组件| F[渲染错误]:::danger
    C --> G[宿主修复]:::async
    D --> H([展示或上报]):::warn
    E --> H
    F --> H
```

`OpenUIError` 包含 `source`、`code`、`statementId`、`component`、`path` 与 `hint`。这使宿主可以把解析错误发回模型修复，也可以用 `hint` 展示可用组件或可用工具名；但查询执行错误也被放进同一错误数组，不能一律触发重新生成。

官方文档建议对数据源错误重试查询，而不是把每个查询错误都当成程序错误。这个区分在运行时尤其重要：`tool-not-found` 是接线问题，`tool-error` 是业务或网络失败，`parse-failed` 才更接近语言生成问题。

```ts
// packages/lang-core/src/library.ts — createLibrary 返回对象节选，注释已翻译
prompt(options?: PromptOptions): string {
  const spec: PromptSpec = {
    root: input.root,
    components: buildComponentSpecs(componentsRecord, reg), // 同一组 Zod 组件
    componentGroups: input.componentGroups,
    ...callSpecs(), // 库函数与自定义动作也进入提示
    ...promptSchema(),
    ...options,
  };
  return generatePrompt(spec);
},
toJSONSchema(): LibraryJSONSchema {
  return buildJSONSchema(); // 解析器、校验器和提示共享的 Schema
},
```

**源码事实**：提示、Schema 和参数映射由同一 `Library` 生成；未知组件和无效 props 会被记录并丢弃。**设计推断**：这种同源性降低了跨进程漂移，但把兼容性压力转移到组件作者身上，尤其是字段顺序、默认值和枚举变更。

**取舍**：与“让模型写任意组件代码”相比，这个边界牺牲了一部分表达力，换来可预测的组件集合和可校验的错误。若应用场景是固定文档或只读报表，保留组件目录仍然有用，但不必引入查询与动作系统。

### 机制：流式解析的水位线与尾部闭合

**读图目标**：文本增量的哪一部分进入缓存，哪一部分需要每轮重新解释。

```mermaid
flowchart TD
    accTitle: 流式解析如何维护已完成水位和未完成尾部
    A([新文本]):::entry --> B{前缀稳定}:::core
    B -->|否| C[清空水位与缓存]:::warn
    B -->|是| D[扫描完整语句]:::core
    C --> D
    D --> E[前移水位]:::store
    E --> F[自动闭合尾部]:::core
    F --> G[叠加暂态结果]:::ok
```

`refreshCleaned` 先对完整缓冲做 fences、注释和空白预处理；如果先前的水位前缀不再成立（例如开头突然出现代码围栏），缓存会被清空。否则 `scanNewCompleted` 只从 `completedEnd` 往后扫描，在深度零换行处调用 `addStmt`。

尾部处理是另一条路径：`autoClose` 只补未闭合的引号和括号，不猜测缺失的语义；随后 `split` 与 `parseExpression` 仍可能产生 `Ph` 占位或 `unresolved`。这些暂态节点被标记为 `partial`，供 Renderer 决定是否展示。

==完整语句一旦进入缓存，不完整的后续重定义不能覆盖它==。源码用 `completedStmtMap.has(s.id) && wasIncomplete` 明确保证了这一点，并用 `tailName` 避免把正在增长的 `$di` 当成已完成变量。

```ts
// packages/lang-core/src/parser/parser.ts — currentResult 节选，注释已翻译
const { text: closed, wasIncomplete } = autoClose(pendingText);
const stmts = split(tokenize(closed));

if (!stmts.length) {
  // 没有新语句时，缓存结果仍是可渲染的，只是标记未完成
  return buildResult(completedStmtMap, [...completedStmtMap.values()], wasIncomplete, completedCount, cat, rootName);
}

// 新 ID 可以渐进出现；已有 ID 只有在尾部不再需要自动闭合时才替换
const allStmtMap = new Map(completedStmtMap);
for (const s of stmts) {
  if (completedStmtMap.has(s.id) && wasIncomplete) continue;
  allStmtMap.set(s.id, classifyStatement(s, parseExpression(s.tokens)));
}
```

**源码事实**：完整语句缓存、尾部自动闭合、`set` 在非追加时重置，以及未完成重定义不覆盖完整语句。**设计推断**：这适合 token 级输出，但代价是消费方必须区分“展示快照”和“最终核对”。

**取舍**：全量解析更简单，也更容易保证流结束与一次性解析完全一致；但每次 token 都重跑整段程序，在长程序中成本更高。当前实现把复杂度放在“缓存 + 尾部”两段，换来渐进首屏。

### 机制：查询键、依赖与在途失效

**读图目标**：为什么旧查询在晚到时不能写入快照，以及“失效”与“取消”的边界。

```mermaid
sequenceDiagram
    accTitle: 旧键查询晚到为何不能覆盖新键结果
    participant U as 界面
    participant Q as 查询管理
    participant T as 工具服务
    U->>Q: 首次查询
    Q->>T: 调用旧键
    U->>Q: 键变为新值
    Q->>T: 调用新键
    T-->>Q: 返回新键数据
    Q->>Q: 核对当前键
    Q-->>U: 发布新快照
    T-->>Q: 返回旧键数据
    Q->>Q: 键不符并丢弃
```

`QueryNode` 的 `deps` 在解析时从参数 AST 的 `$variable` 收集，`waitFor` 收集被读取的其他查询。`buildCacheKey` 把工具名、稳定序列化后的参数和显式依赖拼在一起；args 对象键顺序不同但语义相同时，得到同一个键。

`executeFetch` 在工具返回后重读 `queries.get(statementId)`，只有 `current.cacheKey === fetchKey` 才提交数据。键已变化时，它复位 `entry.inFlight` 后直接返回，旧结果不写入缓存。

`prevCacheKey` 让旧数据在新键加载期间暂时显示，避免筛选切换时表格闪空。

::success[旧查询结果被拒绝，新键快照保持可读]

==查询返回时必须重新核对当前缓存键==。在途失效的处理则是：`invalidate` 若发现同键请求还在飞，只设置 `needsRefetch`，等 `finally` 再把 `due` 置真并重跑。因为 `ToolProvider.callTool` 没有取消参数，底层调用无法被中止。

```ts
// packages/lang-core/src/runtime/queryManager.ts — executeFetch 节选，注释已翻译
const fetchKey = cacheKey;
const toolName = q.toolName;
const args = q.args;
let entry = cache.get(fetchKey); // 实际函数会先补齐缺失条目
try {
  const data = await toolProvider.callTool(toolName, (args as Record<string, unknown>) ?? {});
  if (disposed) return;
  const current = queries.get(statementId);
  // 条目已删除或键已变：结果属于旧代，不能覆盖新快照
  if (!current || current.cacheKey !== fetchKey) {
    entry.inFlight = false;
    return;
  }
  entry.data = data ?? null;
  entry.failure = undefined;
  current.everFetched = true;
} catch (err) {
  // 分类为 tool-not-found、mcp-error 或 tool-error，写入共享失败状态
}
```

**源码事实**：缓存键包含工具、参数、依赖；返回时核对缓存键；在途失效延迟补取；同一缓存键共享请求。**设计推断**：这能在没有取消协议的情况下阻止 UI 被旧结果覆盖，但不能撤销已经发生的外部副作用。

**取舍**：如果把“取消”实现成向工具传递信号，就需要扩展 `ToolProvider` 契约和所有适配器；当前方案保持接口最小，代价是旧调用仍消耗资源。对只读查询可接受；对计费、写日志的查询，应避免把副作用放在 `Query` 中。

### 机制：传输事件归并与工具责任

**读图目标**：不同模型协议的流如何被归一为同一事件，工具状态在哪一层改变。

```mermaid
flowchart TD
    accTitle: 流式事件归并中的工具状态与失败边界
    A([工具事件]):::entry --> B{事件类型}:::core
    B -->|参数| C[累积调用参数]:::core
    B -->|结束| D[标记等待结果]:::warn
    B -->|结果| E[归并工具消息]:::ok
    B -->|错误| F[清理未完成调用]:::danger
    F --> G[抛出运行错误]:::danger
    D --> E
```

`openAIAdapter` 把 Chat Completions 的 `tool_calls` 增量转成 `TOOL_CALL_START`、`TOOL_CALL_ARGS`，并在 `finish_reason === "tool_calls"` 时发出 `TOOL_CALL_END`。

`vercelAIAdapter` 与 `agUIAdapter` 最终也产出 `AGUIEvent`，后续归并逻辑不感知 provider。

`processStreamedMessage` 对 `TOOL_CALL_END` 只调用 `markToolExecuting`，不执行工具；对 `TOOL_CALL_RESULT` 按 `toolCallId` 创建或更新工具消息。

这对应 AG-UI 1.0 的事件语义：`END` 只建立参数完整性，结果可能来自同一次运行的 agent 工具，也可能来自下一轮请求的客户端工具结果。

```ts
// packages/react-headless/src/stream/adapters/openai-completions.ts — 节选，注释已翻译
if (delta.tool_calls) {
  for (const toolCall of delta.tool_calls) {
    const index = toolCall.index;
    if (toolCall.id) {
      toolCallIds[index] = toolCall.id;
      yield {
        type: EventType.TOOL_CALL_START,
        toolCallId: toolCall.id,
        toolCallName: toolCall.function?.name || "",
      };
    }
    if (toolCall.function?.arguments) {
      const toolCallId = toolCallIds[index];
      if (toolCallId) {
        yield {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId,
          delta: toolCall.function.arguments,
        };
      }
    }
  }
}

// finish_reason 为 stop 的分支省略；参数结束只发 END，不执行工具
if (choice?.finish_reason === "tool_calls") {
  for (const toolCallId of Object.values(toolCallIds)) {
    yield { type: EventType.TOOL_CALL_END, toolCallId };
  }
}
```

==工具参数完整不等于工具已执行==。这一区分让 SDK 可以在不绑定特定 agent 框架的情况下展示工具调用进度；但它也意味着 `react-headless` 不会自动完成“执行工具、追加结果、继续对话”的循环。应用必须自己承担这段编排，或把循环交给 LangGraph 等 agent 运行时。

**源码事实**：适配器只做事件归一化；归并器维护工具消息与执行集合；`RUN_ERROR` 清理未完成状态但保留已交付结果。**设计推断**：协议层最小化换取跨框架复用，代价是工具执行没有统一语义。

**取舍**：把工具执行放进 headless 会让协议层直接拥有权限和副作用，跨框架复用变难；把它留在外部则要求宿主补齐 agent loop。OpenUI 选择了后者，所以它更适合作为 UI 与传输层，而不是完整的工具调度器。

## 实践建议与设计启示

### 最小接入与部署边界

**读图目标**：最少需要哪些进程和存储，哪些调用必须经过应用后端。

```mermaid
flowchart TD
    accTitle: 最小接入的进程边界与数据流
    subgraph Browser[浏览器]
        B[生成 UI 运行时]:::entry
    end
    subgraph App[应用服务]
        A[模型代理路由]:::core
        T[工具与鉴权]:::core
    end
    subgraph External[外部依赖]
        M[(模型服务)]:::external
        D[(业务数据)]:::store
    end
    B -->|提示请求| A
    A -->|流式文本| B
    A -->|系统提示| M
    M -->|语言流| A
    B -->|查询与变更| T
    T -->|校验后读写| D
```

模型密钥、工具副作用和业务数据都在服务端；浏览器只持有生成文本和可公开的 UI 状态。工具提供方可以放在浏览器，也可以指向 API 路由或 MCP 客户端，但鉴权必须在服务端完成。

```text
src/
  library.tsx              # Zod 组件库，导出 library 与 promptOptions
  generated/spec.json      # CLI 从组件库生成的 spec
app/
  api/chat/route.ts        # 系统提示 + 模型调用 + 文本流
  page.tsx                 # 累积流并交给 Renderer
```

以下用 Next.js App Router 和 Vercel AI SDK 举例，其他路由可等价替换。先安装依赖并生成 spec：

```bash
pnpm add @openuidev/react-lang @openuidev/lang-core ai @ai-sdk/openai zod@^4
npx @openuidev/cli@latest generate ./src/library.tsx --spec --out src/generated/spec.json
```

`src/library.tsx` 可以复用上一节的 `StatCard`，并导出 `promptOptions = {}`。后端只读取生成的 spec，不导入 React 组件。

```ts
// app/api/chat/route.ts — 最小接入，注释为讲解补充，省略鉴权与错误日志
import spec from "@/generated/spec.json";
import { generateSystemPrompt } from "@openuidev/lang-core";
import { createOpenAI } from "@ai-sdk/openai";
import { streamText } from "ai";

const { promptOptions, ...library } = spec;
const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

export async function POST(request: Request) {
  const { prompt } = await request.json();
  const result = streamText({
    model: openai(process.env.OPENAI_MODEL ?? "gpt-4.1-mini"),
    system: generateSystemPrompt({ library, promptOptions }),
    prompt,
    abortSignal: request.signal,
  });
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      for await (const chunk of result.textStream) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
```

客户端读取纯文本流并累积到 `response`，交给 `Renderer`。流未结束时 `isStreaming` 为真；调用方应在 `finally` 中把它复位，并在卸载时中止请求。

```tsx
// app/page.tsx — 最小接入，注释为讲解补充，省略错误重试
"use client";
import { library } from "@/library";
import { Renderer } from "@openuidev/react-lang";
import { useEffect, useState } from "react";

export default function Page() {
  const [text, setText] = useState("");
  const [streaming, setStreaming] = useState(true);

  useEffect(() => {
    const ctrl = new AbortController();
    (async () => {
      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Show one metric: open tickets = 12" }),
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) throw new Error(await res.text());
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          setText((prev) => prev + decoder.decode(value, { stream: true }));
        }
      } catch (err) {
        if (!ctrl.signal.aborted) console.error(err);
      } finally {
        setStreaming(false); // 取消或失败也要退出流式态，否则查询会被一直阻断
      }
    })();
    return () => ctrl.abort();
  }, []);

  return <Renderer library={library} response={text} isStreaming={streaming} />;
}
```

要接入 `Query()` / `Mutation()`，在 `Renderer` 上传 `toolProvider`，函数里调用你自己的 API 路由；不要在前端直接持有数据库或模型密钥。

::warning[浏览器内的 toolProvider 不能代替服务端鉴权]

`toolProvider` 由应用注入，函数 map 在浏览器执行；它只能决定调用哪个 API，不能保护 API。鉴权、输入校验和授权必须在服务端再次检查。

```mermaid
flowchart TD
  accTitle: Renderer 获取工具数据的路径
  N0["AgentInterface"]
  N1["自动 GenUI 路径"]
  N2["toolProvider"]
  N3["Renderer"]
  N4["线程消息"]
  N5["AssistantMessage"]
  N6["裸 Renderer"]
  N0 -->|"自动 GenUI"| N1
  N1 -->|"未透传 toolProvider"| N3
  N2 -->|"未透传"| N3
  N4 -->|"交给自定义组件"| N5
  N5 -->|"传入线程消息"| N3
  N6 -->|"先打通再上外壳"| N0
```

`AgentInterface` 能省掉聊天外壳，但当前自动 GenUI 路径没有把 `toolProvider` 透传给 `Renderer`。需要工具数据时，用自定义 `components.AssistantMessage` 把线程消息交给 `Renderer`，或先用裸 `Renderer` 打通再上外壳。

### 选型：什么时候用 OpenUI

**读图目标**：根据“组件是否受控”和“是否需要本地交互”，先做粗粒度选型，再决定是否引入查询运行时。

```mermaid
flowchart TD
    accTitle: 模型生成界面场景下的 OpenUI 选型路径
    A([模型生成 UI]):::entry --> B{组件受控}:::core
    B -->|否| X[自由 HTML 渲染]:::danger
    B -->|是| C{需局部交互}:::core
    C -->|否| Y[静态 JSON 渲染]:::warn
    C -->|是| D{工具与状态}:::core
    D -->|否| Z[纯状态 OpenUI]:::ok
    D -->|是| W[OpenUI 加运行时]:::ok
```

如果模型必须能画任意网页，组件目录会成为束缚，直接使用 HTML 沙箱或 iframe 方案更合适。若模型只输出一份结构化数据、页面由固定模板渲染，静态 JSON UI 更简单；OpenUI 的价值在“模型可组合组件，同时运行时能执行交互”。

| 方案 | 模型可见契约 | 本地状态/执行 | 与本文相关的差异 |
| --- | --- | --- | --- |
| OpenUI | 组件库生成提示、JSON Schema 与 OpenUI Lang 解析器 | 内置 `Query`、`Mutation`、`ActionPlan`；React、Channels 等多个渲染面 | 语言自带数据与动作语义，适合需要点击后不重新调用模型的场景 |
| `json-render` | catalog 约束的 JSON spec；流式使用 SpecStream 与 RFC 6902 补丁 | 通过 registry、data binding、actions 等能力接入 | 同样以 catalog 控住组件；其流格式是 JSON Patch 序列，和 OpenUI 的赋值语句不同 |
| AG-UI | 不是生成式 UI 规范，而是 agent 与应用的运行时事件协议 | 管理 run、消息、工具调用、状态、子代理等事件 | 负责“怎么传事件”，可承载 A2UI、MCP-UI 或自定义生成式 UI；不替代本地的组件目录与渲染器 |

这份对照不是排名。OpenUI 把语言、React 运行时和聊天适配一起提供，接入更快，但也会带来更多包和约定；`json-render` 的 catalog 加 JSON spec 更接近结构化数据流；AG-UI 解决的是另一层协议问题，常与生成式 UI 规范组合使用。

```mermaid
flowchart TD
  accTitle: 选型时先问什么
  N0["谁执行交互"]
  N1["用什么格式生成"]
  N0 -->|"再问"| N1
```

::principle[先问“谁执行交互”，再问“用什么格式生成”]

若交互需要实时性、可预测的本地状态和工具刷新，OpenUI 的运行时是主要收益点；若只需要一次性展示、之后由服务器整页重渲染，保留组件库但去掉 Query/Mutation 会更轻。

### 排障：先定位失败层

**读图目标**：从“生成后空白”出发，按可观察信号判断是入口、组件、查询还是渲染异常。

```mermaid
flowchart TD
    accTitle: OpenUI 页面空白时的分层排障路径
    A([生成后空白]):::entry --> B{存在 root}:::core
    B -->|否| C[检查入口与流结束]:::warn
    B -->|是| D{组件被丢弃}:::core
    D -->|是| E[检查名称与必填项]:::warn
    D -->|否| F{查询正在加载}:::core
    F -->|是| G[检查工具提供方]:::warn
    F -->|否| H[检查渲染异常]:::warn
```

| 可观察症状 | 更可能在哪一层 | 下一步检查 | 期望结果 |
| --- | --- | --- | --- |
| 流结束后仍无内容 | 入口或解析 | 看 `parseResult.meta` 是否有 `no-root`、`parse-failed` 或 `incomplete` | 出现 `root = 库根组件(...)`，且 `incomplete` 为假 |
| 某块内容消失但其他正常 | 组件校验 | 检查 `unknown-component`、`missing-required`、`type-mismatch` | 节点补齐必填 props 或改成库中存在的名称 |
| 页面一直转圈 | 查询或流状态 | 先看 `isStreaming`，再看 `toolProvider` 是否提供对应工具 | 流结束后发出一次调用，工具名命中 |
| 查询报错但界面还在 | 查询执行 | 查看 `tool-not-found`、`tool-error`、`mcp-error` 及 `hint` | 补工具、修接口；不应立刻重新生成 UI |
| 聊天工具一直显示执行中 | 传输或宿主 | 是否缺 `TOOL_CALL_RESULT`、是否发生 `RUN_ERROR` | 结果到达或运行结束，执行集合被清空 |
| 组件崩溃导致整页丢失 | React 渲染 | 看 `render-error` 与组件边界 | 错误边界保留上次成功 children，并上报错误 |

::warning[不要把 Query 错误当作重新生成 UI 的理由]

查询失败通常说明工具、网络或权限有问题，重新生成只会重复同一个 `Query()`。只有 `unknown-component`、`missing-required` 这类结构错误才适合进入“把错误发回模型修复”的循环；而 `tool-not-found` 应先检查库与 `toolProvider` 是否一致。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 模型输出可能不完整且不可信 | 组件目录生成契约；解析接受暂态、终态必须核对 | 语言换成 JSON Schema 或别的 DSL；自动闭合只保留在有流式文本的场景 | 构造半截流，确认不触发副作用；结束后检查未解析引用 |
| 点击必须即时响应 | 生成与执行分离；状态仓库独立于 UI 框架 | 不需要本地交互时，直接服务端渲染，不引入 Query/Mutation | 记录模型调用次数，点击前后应保持不变 |
| 查询会因筛选变化重跑 | 缓存键覆盖全部输入；返回时校验当前键 | 无并发或只有一个查询时，可删缓存，但保留返回时参数核对 | 让旧请求晚于新请求返回，确认旧结果被丢弃 |
| 多种模型/agent 协议并存 | 协议适配器只产出规范事件；归并器按 ID 幂等 | 单 provider 时可去掉适配层，直接用其 SDK 的事件循环 | 模拟 `RUN_ERROR`、取消、重复工具结果，检查消息不重复不置空 |
| 刷新后要恢复表单 | 程序文本与宿主上下文分开存储；上下文不进模型提示 | 无需恢复时省略消息协议；不要把上下文当作程序的一部分 | 刷新页面后表单值保留，发给模型的文本不含标记行 |
| Bot 与 Web 共用一套界面描述 | 组件渲染器与平台载荷解耦；状态随消息持久化 | 服务端无状态渲染要补并发控制；浏览器运行时不需要 | 同一源文本和状态渲染到两个平台，交互后状态一致 |

迁移时最值得复用的不是某个具体类，而是四个边界：组件契约的单源、流式与非流式状态的分离、异步结果的代际核对、工具执行与 UI 状态的责任划分。它们可以在不同语言、不同框架里用更小的代码重新实现，而不必复制整个仓库。

## 参考来源

### 相关高星 GitHub 仓库

1. [vercel-labs/json-render](https://github.com/vercel-labs/json-render)：另一个以组件 catalog 约束模型输出的生成式 UI 框架，可对照其 JSON Patch 式 SpecStream 与 OpenUI 的赋值语言。
2. [ag-ui-protocol/ag-ui](https://github.com/ag-ui-protocol/ag-ui)：AG-UI 协议与各语言 SDK 的主仓库，适合理解 OpenUI 聊天适配器所归并的事件模型。
3. [assistant-ui/assistant-ui](https://github.com/assistant-ui/assistant-ui)：React 聊天运行时与可组合原语的对照实现，可比较 headless 状态层与 UI 层的边界。
4. [CopilotKit/CopilotKit](https://github.com/CopilotKit/CopilotKit)：AG-UI 的发起与主要维护方之一，适合观察生成式 UI、共享状态和人机协作如何放在同一产品层。
5. [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk)：MCP 官方 TypeScript SDK，可核对 `toolProvider` 所对接的工具调用形状。

### 相关深度文章与官方资料

1. [OpenUI Architecture](https://www.openui.com/docs/openui-lang/architecture)：官方架构说明，解释“生成一次、执行多次”的产品边界与工具接入方式。
2. [OpenUI Lang Specification 1.0](https://www.openui.com/docs/openui-lang/specification)：入口语句、@ 调用、动作、存储消息与错误码的规范依据。
3. [OpenUI Gateway Reliability](https://www.openui.com/docs/gateway/reliability)：说明 Gateway 的流式纠错与 provider fallback 属于托管服务能力，不是仓库内运行时算法。
4. [AG-UI Core Architecture](https://docs.ag-ui.com/concepts/architecture)：解释事件驱动、传输无关和客户端-服务端交互的协议设计。
5. [AG-UI Tool Calls 1.0](https://docs.ag-ui.com/spec/1.0/events/tool-calls)：核对 `TOOL_CALL_END`、`TOOL_CALL_RESULT` 与前端工具跨 run 答复的语义。
6. [AG-UI Generative UI](https://docs.ag-ui.com/concepts/generative-ui-specs)：区分生成式 UI 规范与运行时交互协议，说明 A2UI、MCP-UI 等方案与 AG-UI 的关系。
7. [json-render Streaming](https://json-render.dev/docs/streaming)：用 RFC 6902 JSON Patch 构建 SpecStream 的对照实现，便于比较两类流式协议的取舍。
