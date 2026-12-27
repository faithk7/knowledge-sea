---
slug: json-render-generative-ui-spec-runtime
title: json-render 源码导读：把生成式 UI 收敛为可验证的 Spec 运行时
summary: 从 Catalog 契约、扁平 Spec 与 RFC 6902 补丁流，到 React 渲染、状态与动作、静态求值、MCP App 与 TUI 状态机，拆解 vercel-labs/json-render 如何建立模型与组件之间的可验证边界，并给出可迁移的最小实现路径。
topics:
- open-source
- agent-ui
tags:
- architecture
- streaming
- state-machine
- typescript
- react
language: zh
status: published
access: free
published_at: 2026-12-27T05:43:26Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/vercel-labs/json-render
  references:
  - https://deepwiki.com/vercel-labs/json-render
  generated_at: 2026-12-27T05:48:56.655Z
---

# json-render 源码导读：把生成式 UI 收敛为可验证的 Spec 运行时

## 核心结论

- **核心判断**：json-render 让模型提交受 **Catalog** 约束的 JSON Spec，组件实现、动作处理器、模型调用与持久化都由宿主提供；`README.md` 与 `packages/core/src/schema.ts` 均以此为边界。
- **两层校验互补**：`catalog.validate()` 检查形状、组件 props、事件与动作名；`validateSpec()` 检查 root、children/slots 引用、repeat 与 visible。`autoFixSpec()` 只修一部分问题，lossy 剪枝可关闭。==生成合同、结构校验与修复反馈必须分开设计==。
- **流式协议很薄**：SpecStream 把每条 RFC 6902 JSON Patch 当作一行，跨 chunk 保留残行，应用成功后浅拷贝 Spec。HTTP hook、AI SDK transform、YAML 围栏各自适配 wire format，不能假定可以互换。
- **状态所有权在宿主**：`StateStore` 以 JSON Pointer 寻址、以引用相等检测变化；`ActionProvider` 负责确认、内置状态写入与 `onSuccess`/`onError`，`executeAction` 用共享步数预算截断链式循环。
- **多目标不等于全平台等价**：Core 不依赖 React 或 AI SDK；React Renderer、静态求值、MCP App、TUI 只共享 Spec 与表达式语义。静态求值默认拒绝 `on`/`watch`/双向绑定，==同一份 Spec 能否运行取决于目标平台的能力边界==。

## 背景

生成式 UI 常见的捷径是让模型直接产出 JSX、HTML 或任意组件树。它灵活，却把组件实现和可执行逻辑暴露给生成方，宿主很难做组件白名单、SSR 安全检查和跨端复用。json-render 的选择是把“生成什么”压缩成数据协议，由宿主把协议映射到平台组件。

| 设计问题 | json-render 的回应 | 源码依据 |
| --- | --- | --- |
| 模型能否引入任意组件或脚本 | Spec 只允许引用 Catalog 中声明的 `type` 与 action | `packages/core/src/schema.ts`、`packages/react/src/schema.ts` |
| Token 到达时如何渐进显示 | 一行一个 JSON Patch，客户端维护残行与当前 Spec | `packages/core/src/types.ts` |
| 点击按钮后改什么 | 元素事件绑定到动作，内置写状态或调用宿主 handler | `packages/core/src/actions.ts`、`packages/react/src/contexts/actions.tsx` |
| 已有 Redux/Zustand 等状态系统 | `StateStore` 接口隔离读写与订阅，适配器桥接 | `packages/core/src/state-store.ts` |
| 同一份 Spec 如何服务不同目标 | Core 只保留解析、校验与静态求值，各平台自带 renderer | `packages/core/src/static-eval.ts`、各 `packages/*/src` |

本文基于提交 `6907fa9944d22878bb3b62eb36b4dc1963d45f0b`、Core `0.24.0`（共 35 个包）。证据来自实际检出；未逐一展开所有渲染器，未核对的行为写作材料未说明。

注：DeepWiki 提到的 `spec-stream.ts` 在当前提交不存在，流式实现位于 `types.ts`；仓库也没有 `useJsonRenderStream`，React 包提供 `useUIStream` 与 `useChatUI`。

## 深入分析

以下四节按“系统全景 → 组件 → 运行链路 → 机制”展开。贯穿全文的原则是 ::principle[生成合同放 Core，执行与权限留在宿主]。每个技术解释单元先给图，再沿图中的命名连线和分支解释，随后给出对应的源码节选与迁移提示。

## 系统全景

### 典型用例：从一句提示到可交互看板

运营输入“Show revenue”，期望页面逐步出现营收卡片和刷新按钮。约束很具体：模型不得创建 Catalog 之外的组件；流未完成时已到达的节点应能显示，缺失引用不能把整页打崩；点击刷新只能触发宿主动作或内置 `setState`；同一份 Spec 之后还要被服务端、MCP 客户端或终端会话消费。

后文的图与代码统一使用这组元素：`card-1` 为 `Card`，`text-1` 用 `{$state: "/revenue"}` 读收入，`button-1` 为 `Button`，`on.press` 把 `/refreshing` 置为 `true`；状态含 `/revenue` 与 `/transactions`。

```mermaid
flowchart TD
    accTitle: json-render 组件全景与依赖方向
    subgraph Access[宿主接入层]
        U([应用入口]):::entry
        M[模型服务]:::external
    end
    subgraph Core[Core 共享核心库]
        C[Catalog 与校验]:::core
        S[Spec 与表达式]:::core
        P[[流式与静态求值]]:::core
    end
    subgraph Runtime[运行时与目标输出]
        R[平台 Renderer]:::core
        O[集成与目标适配]:::async
        D[(StateStore)]:::store
    end
    U -->|定义组件| C
    C -->|生成约束| M
    M -->|流式补丁| P
    P -->|增量 Spec| S
    S -->|解析渲染| R
    R -->|组件树| O
    R -->|读写| D
    D -.->|通知| R
```

先看这张组件全景，再看表。图中的核心分界是“共享核心 / 宿主运行时 / 目标适配”：Core 只依赖 Zod，是可被所有目标复用的 npm 库；模型服务、MCP Host 与应用状态都在宿主侧；`StateStore` 是运行时状态归属点，Core 不提供持久化。

| 子系统 | 组件 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置与符号 |
| --- | --- | --- | --- | --- | --- |
| 契约与流式核心 | Catalog | 应用构建期、API 路由、MCP | `schema` + `catalogData` → prompt、JSON Schema、Zod 校验器 | 无状态；校验器可缓存 | `packages/core/src/schema.ts`：`defineCatalog`、`createCatalogFromSchema` |
| 契约与流式核心 | Spec 与校验 | Renderer、流式层、MCP、静态求值 | 任意 JSON → 通过的 Spec / issues / 修复副本 | 无状态；`spec.state` 是可选初始值 | `packages/core/src/types.ts`：`Spec`、`UIElement`；`spec-validator.ts`：`validateSpec`、`autoFixSpec` |
| 契约与流式核心 | SpecStream 与传输 | 生成接口、`useUIStream`、YAML transform | 文本 chunk → `{result, newPatches}` / `data-spec` | 每个请求/编译器独立持有行缓冲 | `packages/core/src/types.ts`：`createSpecStreamCompiler`、`createJsonRenderTransform`；`packages/yaml/src/transform.ts` |
| 交互运行时 | React Renderer 与 Registry | 宿主页面 | Spec + registry → React 元素 | 不拥有业务状态；从 store 读取快照 | `packages/react/src/renderer.tsx`：`Renderer`、`defineRegistry`；`packages/react/src/schema.ts` |
| 交互运行时 | StateStore 与动作 | Renderer、ActionProvider、TUI | 事件/动作 → 新 state 快照、handler 副作用 | 宿主 store；默认是内存实现 | `packages/core/src/state-store.ts`；`packages/react/src/contexts/actions.tsx` |
| 交互运行时 | 静态求值 | Next/TanStack Start、React/Vue/Svelte/Solid 的服务端渲染入口 | Spec + state + options → `ResolvedNode` 树或 fatal | 无状态；读取传入的 state | `packages/core/src/static-eval.ts`：`evaluateStaticSpec` |
| 宿主协议与终端 | MCP App 桥接 | MCP Host/Client | 工具参数 `{spec}` → `isError` 或 Spec 文本；resource 提供 HTML | 服务端无状态；iframe 保存连接与当前 Spec | `packages/mcp/src/server.ts`；`packages/mcp/src/use-json-render-app.ts` |
| 宿主协议与终端 | TUI Session | 终端应用 | `stream.*`/动作事件 → status、Spec、outcome | session 持有 Spec、dirty 集合、确认状态 | `packages/tui/src/machine.ts`：`createSession`、`reduceStatus` |

| 边界 | 为什么分开 | 如果合并会怎样 |
| --- | --- | --- |
| Core 与平台 Renderer | Core 只依赖 Zod；React、Vue、Svelte、Solid、TUI 各自处理平台差异 | 让 Core 依赖某个 UI 框架，会迫使 PDF、Email、MCP 等目标也拖入该运行时 |
| Renderer 与 StateStore | 视图解析和状态归属解耦；外部 store 可实现同一接口 | 状态被锁进某个 React hook，Redux/Zustand/Jotai/XState 适配与 TUI 复用都要重写 |
| MCP Server 与 iframe | 两者跨宿主/沙箱边界；Server 不能直接操作 DOM | 绕过 MCP Apps 的 tool/result 与 resource 协议，安全边界和宿主兼容性都会被破坏 |
| Static Eval 与客户端 Renderer | 服务端没有事件与交互上下文；客户端特性需要显式策略 | 服务端渲染可能静默丢掉交互，或被迫加载客户端 hooks |
| TUI Session 与 React Renderer | 终端没有 DOM，需要明确的流生命周期、退出与恢复语义 | 把 React 的 effect/订阅模型硬套进 TUI，难以处理取消、关闭与脏状态保护 |

这一划分的代价是包与概念更多，收益是同一条生成链路可以复用到浏览器、服务端和 MCP，而每层都能独立测试。对使用者的直接要求是：**不要把 Core 当作完整 UI 运行时，也不要把 Renderer 当作校验器**。

## 核心组件逐一拆解

下面按三个子系统拆 8 个核心组件。每个组件的组织顺序是：职责边界 → 配图 → 沿关键分支解释 → 主要用法表 → 源码节选 → 设计与实践。

### 子系统一：契约与流式核心

Core 是唯一被所有目标共享的依赖。它只依赖 Zod，不调用模型，也不依赖 React；它定义“模型能提交什么”和“这些数据怎样排队进入渲染”。

#### 组件 1：Catalog——生成约束与运行时校验的同源合同

Catalog 把 Spec 的 schema 与组件/动作目录编译成一个对象，同时承担系统提示词、JSON Schema 导出、运行时 Zod 校验和类型推断；它不执行组件，也不保管业务权限。

```mermaid
flowchart TD
    accTitle: Catalog 从一份定义生成四类产物
    A([defineCatalog]):::entry --> B[编译组件与动作表]:::core
    B --> C[构建基础 Zod 校验器]:::core
    C --> D[/catalog.prompt/]:::ok
    C --> E[/catalog.jsonSchema/]:::ok
    C --> F[[catalog.validate]]:::core
    G[自定义指令]:::warn -->|重建| F
```

图中 `G → F` 是易忽略的分支：基础 Zod 校验器只在构造 Catalog 时编译一次；调用 `validate` 时显式传入非空 `directives`，才会用指令注册表重建临时校验器，避免重复编译与误报自定义表达式。`prompt()` 与 `jsonSchema()` 也读取同一份 `schema.definition` 与 `catalogData`，因此提示与运行时校验不会因两处手写而漂移。但合同只约束形状与组件白名单；handler 能做什么、是否写数据库、是否有权限仍由宿主决定，==Catalog 是 allowlist，不是授权系统==；::warning[动态表达式只校验形状，解析后的值类型仍由组件承担]。

| 用法 | 触发条件与入口 | 示例输入 | 可观察输出或边界 |
| --- | --- | --- | --- |
| 生成提示词 | API 路由设置 `system` | `catalog.prompt({ mode: "standalone" })`，组件含 Card/Text/Button | 生成组件、props、动作与 Spec 规则的系统提示；不调用模型 |
| 结构化输出 | 使用支持 JSON Schema 的模型或工具时 | `catalog.jsonSchema({ strict: true })` | 严格模式下每个对象 `additionalProperties: false`；`record` 结构会退化成封闭空对象，支持依赖提示词描述动态键 |
| 服务端校验 | API、MCP、生成后检查 | 含 `button-1` 的 Spec；给 `button-1.props.label` 传数字 `123` | 返回 `{success:true,data}` 或 `{success:false,error}`，不抛异常；传入非空 `directives` 时重建校验器 |
| 组件类型推断 | `defineRegistry` 或宿主代码 | `catalog` 的泛型 | 组件 props 与 Spec 在编译期得到类型，但运行期未知输入仍需 `validate` |

`packages/core/src/schema.ts` 中的 `Catalog.validate`（节选；注释为讲解补充）：

```ts
    validate(
      spec: unknown,
      options?: ValidateOptions,
    ): SpecValidationResult<InferSpec<TDef, TCatalog>> {
      // 只有调用方显式传入自定义指令时才重建校验器
      const activeSchema = options?.directives?.length
        ? buildZodSchemaFromDefinition(
            schema.definition,
            catalogData,
            createDirectiveRegistry(options.directives),
            schema.builtInActions ?? [],
          )
        : zodSchema;
      const result = activeSchema.safeParse(spec);
      if (result.success) {
        return {
          success: true,
          data: result.data as InferSpec<TDef, TCatalog>,
        };
      }
      return { success: false, error: result.error };
    },
```

- 这段实现保障的是“基础校验器可缓存、自定义指令可扩展”，代价是每次带新指令列表调用都会重新编译。
- `validate` 用 `safeParse` 把失败当数据返回，宿主可以把它映射成 HTTP 400、MCP `isError` 或修复提示，而不是依赖异常流。
- 动态 props 表达式会绕过具体 prop 类型检查；它只保证表达式形状，解析后的值类型仍由宿主组件承担。

**设计与实践**

核心设计是把生成约束与校验器同源编译，不变量是提示、Schema 与校验共享同一 Catalog，防止提示与实现漂移。

- 最小契约：组件表 + 动作表 + 每个组件的 Zod props，统一由一个 Catalog 编译提示、Schema 与校验器。
- 适用条件：组件集合由应用控制且模型会生成 UI；代价是要维护 Zod 描述，并且自定义指令需要在运行时再注册一次。
- 更简替代：单页应用、只有一个生成入口且不需要 JSON Schema/MCP 导出时，可直接 `defineCatalog` + 手写 registry；但不要因此跳过运行时校验。
- 边界测试：`Button.props.label` 为 `{ $state: "/label" }` 时应通过 Catalog 校验；传入具体数字 `123` 时应返回 `success:false`；同一组件 props 使用自定义 `$format` 时，不传 `directives` 应失败、传注册表后应通过。

#### 组件 2：Spec 与校验——扁平引用树，结构风险交给第二层

Spec 是 `{ root, elements, state? }` 的扁平映射，`children` 与 `slots` 保存元素 key 的引用。它让模型可以逐元素增量补丁，也带来了单元素 Zod schema 看不到的风险：悬空引用、repeat 没有模板、可见性条件畸形、元素字段被写进 props。

```mermaid
classDiagram
    accTitle: Spec 与渲染契约的关键类型关系
    class Catalog {
      +schema
      +data
      +prompt()
      +validate()
    }
    class Spec {
      +root: string
      +elements: Record
      +state
    }
    class UIElement {
      +type: string
      +props
      +children: string[]
      +slots
      +visible
      +on
      +repeat
      +watch
    }
    class StateStore {
      <<interface>>
      +get(path)
      +set(path, value)
      +update(updates)
      +subscribe(listener)
    }
    class ComponentRegistry
    class StaticEvalResult
    class ResolvedNode
    Catalog ..> Spec : 校验
    Spec *-- UIElement : elements
    ComponentRegistry ..> UIElement : 映射类型
    UIElement ..> StateStore : 读取状态
    StaticEvalResult *-- ResolvedNode : root
```

这张类图按 TypeScript 接口与类型映射，不是虚构的继承体系。`Spec` 聚合 `UIElement`，`children` 不是对象引用而是 key；`ComponentRegistry` 把 `type` 映射到实现；`StateStore` 为 `$state`/`$bindState` 提供读写契约；`StaticEvalResult.root` 指向 `ResolvedNode` 树。TypeScript 只保证静态字段合法；`catalog.validate()` 检查组件、props 与事件是否匹配；`validateSpec()` 检查跨元素引用与作用域。类图中的 `Catalog ..> Spec : 校验`、`ComponentRegistry ..> UIElement : 映射类型` 分别对应 `schema.ts` 的 `validate` 与 `renderer.tsx` 的 `registry[type]` 查表。

| 用法 | 触发条件与入口 | 输入 | 输出或失败行为 |
| --- | --- | --- | --- |
| 类型层约束 | 编写组件与 Spec | `Spec`、`UIElement` | 编译期发现字段名与静态形状问题；运行时未知输入仍需校验 |
| 结构校验 | 生成结束、MCP 校验、测试 | 同一 Spec 但删除 `button-1`；`{ checkOrphans: true }` | 返回 `valid` 与 issues；根缺失/空 Spec 提前返回；缺失引用与 repeat 问题记为 error；孤儿元素仅在显式 `checkOrphans:true` 时告警，不影响 valid |
| 自动修复 | 修复循环仍有重试预算时 | `autoFixSpec(spec, { lossy: false })` | 只把错位 `visible/on/repeat/watch` 移回元素层；不剪枝 |
| 有损修复 | 最后兜底 | 上述缺引用 Spec，调用 `autoFixSpec(spec)` | 额外删除悬空 children/slots 引用，逐条标记 `lossy: true` |
| 修复提示 | 返回给模型重生成 | `formatSpecIssues(issues)` | 把 error 级 issues 拼成可读提示；不包含 warning |

`packages/core/src/spec-validator.ts` 中的 `autoFixSpec`（节选；注释已翻译）：

```ts
  // 删除指向未定义元素的引用。渲染器运行时本来也会跳过缺失子节点，
  // 因此剪枝后渲染输出不变，但 Spec 能通过校验而不是硬失败。
  if (applyLossy)
    for (const [key, element] of Object.entries(fixedElements)) {
      if (!element.children || element.children.length === 0) continue;
      const present = element.children.filter(
        (child) => child in fixedElements,
      );
      if (present.length === element.children.length) continue;
      if (element.repeat !== undefined && present.length === 0) {
        // 把 repeat 容器的子节点全部剪掉，只会把 missing_child 换成
        // repeat_without_children；保留悬空引用，让修复针对真正的模板缺失。
        continue;
      }
      // 省略逐个记录被移除引用的循环
      fixedElements[key] = { ...element, children: present };
    }
```

- `present` 只保留存在于 `elements` 的 key；有损修复默认开启，`lossy:false` 时整段不执行。
- repeat 容器若会被剪到 0 个子节点，代码刻意保留悬空引用，避免用一个错误掩盖另一个错误。
- 剪枝不会补回模型漏掉的 UI 内容；它只是让 Spec 过校验。==有损修复应在重试预算用尽后才启用==，否则会静默丢失内容。

**设计与实践**

核心设计是把形状校验与引用校验分层，不变量是显示节点必须能从根到达，防止模型生成悬空引用或错位字段。

- 最小契约：`validateSpec` 至少覆盖 root 存在、children/slots 引用存在、repeat 有子模板、visible 形状合法；`autoFixSpec` 必须标出哪些修复有损。
- 适用条件：Spec 由多个补丁拼成，或可能被模型、MCP、人工编辑共同修改；代价是两层校验的错误信息需要在 UI 里合并解释。
- 更简替代：若一次性生成完整 Spec 且没有 repeat/可见性，可直接用 Catalog 的 Zod 校验加一次引用遍历，不必实现完整修复器。
- 边界测试：`children:["button-1"]` 但缺少 `button-1` 时，`validateSpec` 返回 `missing_child`；`autoFixSpec({lossy:false})` 保留该引用，`autoFixSpec()` 才删除并标记 lossy；repeat 容器失去全部子节点时仍保留悬空引用。

#### 组件 3：流式编译与传输适配——三种 wire format，同一种补丁语义

模型输出是任意切片的文本。SpecStream 要解决的是“什么时候算一条完整变更”：跨 chunk 的残行、散文与补丁混排、尾行 flush，以及不同 SDK 的流格式。它只负责把文本变成 patch 并应用到 Spec，不负责在每次补丁后跑完整校验。

```mermaid
flowchart TD
    accTitle: 三种流式入口如何汇聚为 Spec 补丁
    A([模型文本流]):::entry --> B{协议形态}:::core
    B -->|JSONL| C[[行缓冲编译]]:::async
    B -->|混合文本| D[[扫描文本与补丁]]:::core
    B -->|YAML块| E[[围栏转换]]:::async
    C --> F[/JSON Patch/]:::ok
    D --> F
    E --> F
    F --> G[(Spec 快照)]:::store
```

图中三条路径最终都产出 JSON Patch，但它们的入口和失败语义不同。`createSpecStreamCompiler` 只处理完整行并保留尾部；共享的 `createStreamScanner` 还要识别 `spec` 代码围栏与散文；YAML transform 额外支持 `yaml-edit` 的合并后 diff、`yaml-patch` 的逐行回放和 `diff` 围栏。

| 用法 | 触发条件与入口 | 输入 | 输出与状态边界 |
| --- | --- | --- | --- |
| 纯 JSONL HTTP 流 | `createSpecStreamCompiler` 或 React `useUIStream` | `{"op":"add","path":"/root","value":"card-1"}` 行 | 编译器/hook 各自保存行缓冲与当前 Spec；无效行被跳过 |
| AI SDK 混合流 | `createJsonRenderTransform()` / `pipeJsonRender()` | AI SDK `StreamChunk` | 在文本块之间插入 `data-spec` patch，非文本 chunk 原样透传 |
| YAML 围栏 | `createYamlTransform()` / `pipeYamlRender()` | 含 `yaml-spec` 围栏的 UI message stream | `yaml-spec` 流式编译；`yaml-edit` 闭栏后合并 diff；`yaml-patch` 直接回放；`diff` 转 patch |
| 消息回放 | `buildSpecFromParts` / `useJsonRenderMessage` | `UIMessage.parts` | 从历史 data parts 重建 Spec；材料见 `packages/react/src/hooks.ts` |

`packages/core/src/types.ts` 中的 `createStreamScanner.classifyLine`（节选；注释为讲解补充）：

```ts
    if (!inSpecFence && trimmed.startsWith(SPEC_FENCE_OPEN)) {
      inSpecFence = true;
      return;
    }
    if (inSpecFence && trimmed === SPEC_FENCE_CLOSE) {
      inSpecFence = false;
      return;
    }
    if (inSpecFence) {
      if (!trimmed) return;
      const patch = parseSpecStreamLine(trimmed);
      if (patch) {
        emitPending();
        handlers.onPatch(patch);
      } else {
        handlers.onInvalidLine?.(raw);
      }
      return;
    }
    // 围栏外：先尝试把整行识别为补丁，否则留作散文
    if (trimmed) {
      const patch = parseSpecStreamLine(trimmed);
      if (patch) {
        emitPending();
        handlers.onPatch(patch);
        return;
      }
    }
    pending += raw + lineBreak;
```

- 围栏开关只认 trim 后的开头与单独一行关闭围栏；围栏内非法行交给 `onInvalidLine`，不会混进散文。
- 围栏外只有可能成为补丁的行才延迟输出，普通文字立即前进，避免缩进泄漏到正文或让长段等待。
- 这三条路径不是同一个 wire format：`useUIStream` 自己按行解析并只处理 Spec 路径，YAML 对 `copy` 有独立的字节预算。==不要把某个 transport 的容错行为当作所有 transport 的保证==。

**设计与实践**

核心设计是把 token 流降为按行补丁，不变量是残行不提前应用、成功才发布新引用，防止半行 JSON 或跨 chunk 更新丢内容。

- 最小契约：保留未完成行；只在完整行或显式 flush 时应用；坏行不能中断流；每次成功更新产生新的 Spec 引用。
- 适用条件：模型 token 流需要渐进渲染；代价是要定义行边界、围栏规则与“非法输入是否报错”的策略。
- 更简替代：如果 API 返回完整 JSON，直接 `JSON.parse` 后跑 `catalog.validate` 与 `validateSpec` 即可，没有必要引入 patch 协议。
- 边界测试：把两行 patch 在每个字符边界切开送入编译器：第一行只应用一次，第二行在补齐换行前不生效，流结束后尾行被 `getResult()`/flush 应用；无效 JSON 行被跳过且不影响后续行。

#### 子系统一：设计与实践

Catalog 决定“允许什么”，Spec 校验决定“引用是否成立”，流式层决定“何时算一条完整变更”；三者都不调用模型。它们共同保证模型只能提交数据，并且每条增量变更仍要经过结构与 Catalog 的校验。

| 维度 | 收束 |
| --- | --- |
| 分工与理念 | 生成合同放在 Core，模型调用与执行放在宿主；可验证性优先于表达自由。 |
| 共同保证 | 生成方只能提交 Catalog 允许的组件与动作，流式增量按序落入 Spec，结构问题在校验/修复阶段显式暴露。 |
| 可迁移实践 | 把生成合同、传输协议、结构校验做成三个可独立测试的纯函数或小模块，用同一 Catalog 驱动提示与校验；代价是模块更多，收益是每层都能单测。 |
| 适用条件 | 模型输出会进入 UI 且组件集合由应用控制；需要流式或跨端复用时收益最大。 |
| 代价 | 需要维护 Zod 描述、正确注册自定义指令，并设计修复/重试循环；模型也必须被提示约束。 |
| 更简替代 | 单端、非流式、组件很少时，只用 `defineCatalog` + `catalog.validate` + 一次引用检查即可。 |
| 最小契约 | 同一 Catalog 同时产出提示、JSON Schema、Zod 与类型推断；流式层保留残行并在结束时 flush；Catalog 校验与结构校验分层。 |
| 边界测试 | 把含两行补丁的流按单字符切片：第一行只应用一次，残行不提前生效；未知组件返回可读 issue 而不是让页面空白。 |

### 子系统二：渲染与交互运行时

这一层把 Spec 变成平台节点，并管理交互状态。React Renderer、StateStore/Action 与 Static Eval 共享 Core 的表达式和可见性语义，但各自面对不同的运行环境：浏览器有事件，服务端没有。

#### 组件 4：React Renderer 与 Registry——按 Catalog 查表，按元素隔离失败

`Renderer` 从 `spec.root` 开始递归，`defineRegistry` 把 Catalog 里的组件名映射到 React 组件。它不直接写状态：点击、输入等事件只把绑定交给 ActionProvider。

```mermaid
flowchart TD
    accTitle: React Renderer 如何解析一个元素节点
    A([进入节点]):::entry --> B{组件已注册}:::core
    B -->|否| Z[跳过或回退]:::warn
    B -->|是| C{可见性通过}:::core
    C -->|否| Z
    C -->|是| D[[解析属性与绑定]]:::core
    D --> E{存在 repeat}:::core
    E -->|是| F[[逐项展开]]:::async
    E -->|否| G[[渲染子节点与插槽]]:::ok
```

图中的两条失败路径都会落到 `Z`：未注册组件先查 `fallback`，没有 fallback 就只告警并返回 `null`；不可见节点直接返回 `null`。正常路径里，Renderer 先解析 `$bindState`/`$bindItem` 得到写回路径，再解析动态 props；如果元素带 `repeat`，会把子节点模板按 state 数组逐项展开，并把 `$item`/`$index` 放入 RepeatScope。

每个元素外面还有独立的 `ElementErrorBoundary`，单个组件抛错不会拖垮整棵树；缺失的子元素只在非 `loading` 状态下告警并返回 `null`。`useElementSignatures` 用元素结构与子节点版本做 memo，避免流式补丁只改一个按钮时重渲染整张看板；这块是性能实现，不是正确性前提。

| 用法 | 触发条件与入口 | 输入 | 输出与边界 |
| --- | --- | --- | --- |
| 渲染整棵树 | `<Renderer spec registry loading fallback />` | Revenue 看板 Spec + 含 Card/Text/Button 的 registry | React 元素；`spec` 为空、无 `root` 或根元素缺失时返回 `null` |
| 声明注册表 | `defineRegistry(catalog, { components })` | Catalog 与组件函数 | registry；Catalog 声明动作时类型层要求同时给 actions；运行时找不到 action 会告警 |
| 重复列表 | 元素含 `repeat.statePath` | `state.transactions` 数组 + 一行卡片模板 | 每项一个作用域；支持 `$item` 过滤，原始索引保留 |
| 可见性、插槽 | `visible`、`slots` | state/item/index 条件 | 隐藏节点不渲染；`slots.default` 与未声明槽位会告警 |
| 事件绑定 | 组件调用 `emit(event)` | `element.on[event]` | 进入动作链；Renderer 不直接改状态 |

`packages/react/src/renderer.tsx` 中的 `ReactiveElementRenderer`（节选；注释为讲解补充）：

```ts
  // 先抽取 $bindState/$bindItem，得到 props 到 state 路径的写回映射
  const rawProps =
    (element.props as Record<string, unknown> | undefined) ??
    EMPTY_ELEMENT_PROPS;
  const elementBindings = stabilizeRecord(
    resolveBindings(rawProps, fullCtx),
    stableBindingsRef,
  );
  const metadata = registryMetadata.get(registry)?.[element.type];
  warnUnknownProps(element.type, rawProps, metadata);

  // 再解析 $state/$item/$index/$cond/$computed 等动态表达式
  const resolvedProps = shareResolvedValue(
    stableResolvedPropsRef.current,
    resolveElementProps(rawProps, fullCtx),
  ) as Record<string, unknown>;
  stableResolvedPropsRef.current = resolvedProps;

  const resolvedElement =
    resolvedProps !== element.props
      ? { ...element, props: resolvedProps }
      : element;

  // registry 未命中时先查 fallback，再告警并跳过
  const Component = registry[resolvedElement.type] ?? fallback;
  if (!Component) {
    console.warn(`No renderer for component type: ${resolvedElement.type}`);
    return null;
  }
```

- `shareResolvedValue` 复用未变化的子对象，减少下游组件重渲染；这是纯优化，不改变解析结果。
- `registry[type] ?? fallback` 是运行时最后一道类型映射；`warnUnknownProps` 只做开发期提示，生产构建会禁用。
- 组件拿到的 `bindings` 是 `prop 名 → state 路径`，真正的写回由组件调用宿主提供的 setter 或通过动作完成。

**设计与实践**

核心设计是按类型查表并隔离节点失败，不变量是未知组件或隐藏节点只影响自身，防止单个坏节点拖垮整页。

- 最小契约：每个 Spec `type` 有唯一 registry 或显式 fallback；缺子元素只影响该分支；repeat 必须提供可解析的 `statePath` 与至少一个子模板。
- 适用条件：React 客户端需要从 Spec 组合组件；代价是每个组件都要实现 props/emit 到 React 的适配，重复列表还需正确传 `key`。
- 更简替代：只有三五个受控页面时可用一个 `switch` 直接渲染，不必引入 `defineRegistry`；但应保留 fallback 与错误边界。
- 边界测试：registry 缺少 `Chart` 且提供 fallback 时应渲染 fallback；不提供时应返回 `null` 并告警。`loading` 期间缺失子元素不刷告警，加载结束后同一 Spec 应触发告警。

#### 组件 5：StateStore 与动作执行——状态有主，写入有门

`StateStore` 是跨框架状态契约：`get`/`set`/`update`/`getSnapshot`/`subscribe` 让 React、外部状态库与 TUI 共享表达式语义。`ActionProvider` 把事件翻译成内置状态写入或宿主 handler，并负责确认与动作链。

```mermaid
flowchart TD
    accTitle: 动作从事件到状态写入的路径
    A([组件 emit 事件]):::entry --> B{内置动作}:::core
    B -->|是| C[(直接写 StateStore)]:::store
    B -->|否| D{需要确认}:::warn
    D -->|取消| E[拒绝并返回]:::danger
    D -->|确认或无需| F[[执行处理器与回调]]:::core
    F --> G[(写入或外部副作用)]:::store
```

图中的内置动作分支在确认判断之前短路：`setState`、`pushState`、`removeState`、`validateForm`、`push`、`pop` 由 React `ActionProvider` 直接执行，不会弹出确认框；只有自定义 handler 才经过 `resolved.confirm`。TUI 的 `triggerOne` 则先统一处理 `confirm`，再进入内置或自定义动作，所以内置 `removeState` 也能被确认保护，且确认时会核对目标是否变化。取消时 React Promise 以 `Action cancelled` 拒绝，handler 不执行，也不进入 loading 状态。

`StateStore.set` 用 `===` 判断旧值和新值，相同引用直接返回；`update` 批量应用后只通知一次。默认内存实现不可变写入并生成新快照，所以 ==原地修改嵌套对象不会触发订阅者==；::warning[修改必须换引用，否则不会重渲染]。

| 用法 | 触发条件与入口 | 输入 | 输出与边界 |
| --- | --- | --- | --- |
| 读写状态 | `StateStore.get/set/update` | `/refreshing` 写入 `true` | 生成新快照；无变化或被拒路径不通知；`update` 单次通知 |
| 接入已有 store | `createStoreAdapter` 或 `JSONUIProvider store` | `getSnapshot`、`setSnapshot`、`subscribe` | 外部 store 成为唯一数据源；受控模式忽略 `initialState` |
| 执行动作 | 组件 `emit` → `ActionProvider.execute` | `button-1` 的 `on.press` binding | 内置动作或 handler；失败且无 `onError` 时向上抛出 |
| 确认 | binding 带 `confirm` | `removeState` 删除星标交易，带 `{ title, message }` | 渲染确认框；取消拒绝；并发确认的覆盖语义材料未说明 |
| 链式回调 | `onSuccess` / `onError` | steps 数组 | 按顺序执行；共享 64 步预算；预算耗尽告警并停止 |

`packages/core/src/state-store.ts` 中的 `createStateStore.set`（节选；注释已翻译）：

```ts
    set(path: string, value: unknown): void {
      // 引用相等即视为无变化；数组追加 token“-”是例外
      if (!isArrayAppend(state, path) && getByPath(state, path) === value) {
        return;
      }
      const next = immutableSetByPath(state, path, value);
      // 被拒路径返回同一 snapshot，无需发布也不通知订阅者
      if (next === state) return;
      state = next;
      notify();
    },
```

`packages/react/src/contexts/actions.tsx` 中的 `ActionProvider.execute` 确认分支（节选；注释为讲解补充）：

```ts
        // 需要确认时挂起 Promise，用户选择后再继续执行
        if (resolved.confirm) {
          return new Promise<void>((resolve, reject) => {
            setPendingConfirmation({
              action: resolved,
              handler,
              resolve: () => {
                setPendingConfirmation(null);
                resolve();
              },
              reject: () => {
                setPendingConfirmation(null);
                reject(new Error("Action cancelled"));
              },
            });
          }).then(async () => {
            // 确认后才进入 loading 并调用 handler
            // 省略 executeAction 调用与 finally 清理
          });
        }
```

- `ActionProvider` 在确认前就完成参数解析，确认框展示的是触发时的 action 与 params；`resolve`/`reject` 都会先清掉 pending。
- `StateStore` 被拒路径包括畸形数组下标、`__proto__` 与非法 append；这些路径返回同一快照，不产生通知。
- React 的 `emit` 对每个带 params 的 binding 都用 `getSnapshot()` 重新构造上下文，因此链中前一个动作写入后，后一个动作的 `$state` 能读到新值；这段逻辑在 `renderer.tsx` 的 `emit` 中。

**设计与实践**

核心设计是状态写入口唯一化、危险动作先确认，不变量是新快照才通知、未确认不执行、链式步骤有界，防止原地修改不刷新、确认前后竞态与无限回调。

- 最小契约：`set` 必须发布新快照并通知；`subscribe` 返回取消函数；需要确认的动作在确认前不得执行 handler；链式动作要有步数上限。
- 适用条件：生成 UI 需要交互且状态可能来自外部 store；代价是调用方必须遵守不可变更新，确认与动作链也增加状态复杂度。
- 更简替代：只读看板可去掉 ActionProvider 与确认，只保留 StateStore 读取；单页小工具可用默认内存 store，不必接 Redux/Zustand。
- 边界测试：`set("/a", sameRef)` 不触发订阅；`update({"/a": x, "/b": y})` 只通知一次；取消带 confirm 的删除动作后 handler 调用次数为 0，确认后恰好为 1。

#### 组件 6：静态求值——把客户端 Spec 收敛为服务端可物化的树

`evaluateStaticSpec` 复用 Core 的表达式、可见性与 repeat 规则，把 Spec 求值成 `ResolvedNode` 树，供 Next/TanStack Start 与服务端入口物化。PDF、Image 等输出包各有自己的渲染器。

```mermaid
flowchart TD
    accTitle: 静态求值的成功路径与拒绝分支
    A([Spec 与状态]):::entry --> B{结构合法}:::core
    B -->|否| C[返回 fatal]:::danger
    B -->|是| D{含客户端特性}:::warn
    D -->|error| E[拒绝求值]:::danger
    D -->|strip| F[剥离交互后继续]:::warn
    D -->|无| G[[解析属性与重复]]:::core
    F --> G
    G --> H([ResolvedNode 树]):::ok
```

图中的 `fatal` 与节点级 `error` 不同：顶层输入不合法或预算超限返回 `fatal`，单节点缺组件、props 不合法或含客户端特性只让该节点失败，兄弟节点继续。默认预算为深度 128、访问节点 10,000、值条目 100,000，单字符串 1,048,576、累计文本 8,388,608 字符，超限转 `limit` fatal。`clientFeatures` 默认为 `"error"`：props/visible 深处出现 `$bindState`/`$bindItem`，或元素带非空 `on`/`watch`，该节点报 `client_feature`；设为 `"strip"` 才剥掉交互继续并追加 warning。

| 用法 | 触发条件与入口 | 输入 | 输出与边界 |
| --- | --- | --- | --- |
| 服务端求值 | `evaluateStaticSpec(spec, options)` | Revenue 看板 Spec，`state: { revenue: 1200 }` | `ok` + root/warnings/nodeCount；或 `fatal` + issue |
| 控制客户端能力 | `clientFeatures: "error" \| "strip"` | 带 `on.press` 的 `button-1` | 默认拒绝节点；strip 告警并省略事件/watch |
| 平台物化 | `materializeSpec` / `renderPage` | `ResolvedNode` | 生成 React 或框架节点；不接收 `emit`/`on` 回调 |
| 安全边界 | 任何不可信 Spec | 深度/节点/文本/重复预算 | 超限 `fatal`，不会无限展开 |

`packages/core/src/static-eval.ts` 中的客户端特性检查（节选；注释为讲解补充，条件分支保留原文）：

```ts
          const found = { unsafe: false, client: false, visits: 0 };
          if (
            !scanExpr(element.props, 0, found, env) ||
            !scanExpr(element.visible, 0, found, env)
          ) {
            return fail("resolution_failed", "Deep expressions");
          }
          if (found.unsafe)
            return fail("unsafe_prop_key", `Unsafe "__proto__" key`);
          const hasClient =
            found.client ||
            (isPlainRecord(element.on) && Object.keys(element.on).length > 0) ||
            (isPlainRecord(element.watch) &&
              Object.keys(element.watch).length > 0);
          if (hasClient) {
            if ((env.options.clientFeatures ?? "error") === "error") {
              return fail("client_feature", "Client-only features");
            }
            env.warnings.push({
              code: "client_feature",
              message: `Element "${elementKey}" uses client features`,
              elementKey,
              elementType: element.type,
              path: env.trail.join("/"),
            });
          }
```

- 该检查同时拦截 `__proto__` 与过深表达式；节点级失败不会阻止同层其他节点求值。
- `on`/`watch` 即使为空对象也不触发；`$bindState`/`$bindItem` 出现在 props 或 visible 中都会被 `scanExpr` 标记。
- 服务端求值得到的树只包含 resolvable 的 props/children/slots；交互状态与事件不能靠静态树跨进程传递。

**设计与实践**

核心设计是共享表达式语义但分离执行环境，不变量是客户端特性显式拒绝或剥离、预算超限 fatal，防止服务端静默丢掉交互或无限展开。

- 最小契约：与客户端共享表达式/可见性语义；明确声明客户端特性策略；所有遍历都有预算；区分顶层 fatal 与节点 error。
- 适用条件：SSR 或需要在服务端预检 Spec；代价是维护第二套求值路径，要防止它和客户端 renderer 漂移。
- 更简替代：纯客户端应用可以不做静态求值；纯 SSR 快照则可以跳过 StateStore 与 ActionProvider，只保留静态求值与物化。
- 边界测试：带 `on.press` 的元素在默认配置下应得到 `client_feature` 错误节点；设为 `strip` 后节点可渲染且 warnings 有一条记录；构造超过 `maxNodes` 的 Spec 应返回 `fatal`。

#### 子系统二：设计与实践

Renderer 负责视图选择，StateStore 负责数据所有权，Static Eval 负责服务端快照。三者共享 Spec 语义但不共享执行环境，因此“同一个组件类型”在浏览器与服务端允许的能力不同。

| 维度 | 收束 |
| --- | --- |
| 分工与理念 | 视图、状态、服务端求值分离；Renderer 只读 store，动作才写 store；状态写入必须可追踪、可确认、可截断。 |
| 共同保证 | 视图形状由 registry 决定，状态变化经 store 快照传播，确认与步数预算限制副作用，服务端只物化通过静态能力检查的子树。 |
| 可迁移实践 | 把状态读写契约与视图解耦，给 handler 加确认和预算边界，再用“取消确认”和“旧任务迟到”的测试验证。 |
| 适用条件 | 交互式生成 UI，需要外部 store、确认动作或 SSR；代价是 registry、store 与动作链都要遵守契约。 |
| 更简替代 | 无交互看板可去掉 ActionProvider；纯客户端可去掉 Static Eval；无外部状态时直接用默认内存 store。 |
| 最小契约 | registry 有 fallback；store 以引用变化驱动订阅；危险动作先确认；静态求值显式处理客户端特性并设预算。 |
| 边界测试 | 同一元素先取消确认再确认：handler 只执行一次，取消期间 state 不变；服务端对 `$bindState` 默认拒绝，设为 `strip` 后只产生 warning 而不执行写回。 |

### 子系统三：宿主协议与终端会话

MCP App 与 TUI 都不在浏览器 DOM 中渲染，但它们复用 Core 的 Spec、校验和补丁应用。区别在于：MCP 的边界是 host/iframe 协议，TUI 的边界是显式会话状态机。

#### 组件 7：MCP App 桥接——服务端生成工具，iframe 端解析结果

`createMcpApp` 注册由 Catalog 编译的 `render-ui` 工具与 `ui://` resource；结果仍是一份 Spec。`useJsonRenderApp` 在 iframe 内通过 MCP Apps 的 `App` 连接宿主，接收流式参数、结果与取消事件。

```mermaid
flowchart TD
    accTitle: MCP 工具调用到 iframe 渲染的职责划分
    A([Host 调用工具]):::entry --> B[[编译工具 Schema]]:::core
    B --> C{输入与结构校验}:::core
    C -->|失败| D[返回 isError]:::danger
    C -->|通过| E[[返回 Spec 文本]]:::ok
    E --> F[Host 交付 iframe]:::external
    F --> G[解析文本或结构结果]:::core
    G --> H([Renderer 渲染]):::ok
```

图中 `Host 交付 iframe` 是协议边界：Server 不直接访问 DOM，而是把工具结果与 resource URI 交给 Host，由 Host 把事件送进 iframe。服务端先由 `inputSchema` 校验形状，再由 `evaluateSpec` 调 `validateSpec` 查结构；失败返回 `isError` 与问题文本。iframe 端优先采用首个 text block 中的合法 UI Spec；文本不是 Spec 时，`isError` 直接拒绝，否则回退到 `structuredContent`。`isElementSpec` 检查 `root` 存在且每个元素有字符串 `type` 与对象 `props`；失败保留旧 Spec。`callServerTool` 用代际号丢弃过期结果，`ontoolinputpartial` 提供 `partialSpec`。

| 用法 | 触发条件与入口 | 输入 | 输出与边界 |
| --- | --- | --- | --- |
| 创建 MCP App | `createMcpApp({ name, version, catalog, html })` | 营收 Catalog 与 iframe HTML | 返回 `McpServer`；默认工具 `render-ui`，resource 为 `ui://render-ui/view.html` |
| 调用工具 | `tools/call` | `{ spec: Revenue 看板 }`，对象或 JSON 字符串 | 通过 schema 与 `validateSpec`；失败返回 `isError`；成功返回 Spec JSON 文本 |
| 消费结果 | `useJsonRenderApp()` | host 发来的 `CallToolResult`、取消或关闭事件 | `spec`、`partialSpec`、`loading`、`connected`；结果无效则保留旧值 |
| 主动刷新 | `callServerTool` | 工具名与参数 | 代际号匹配时才 dispatch 结果 |
| 失败边界 | 非法 JSON、未知 props、缺失引用 | — | 工具层 `isError`；iframe 层不渲染无效 spec |

`packages/mcp/src/server.ts` 中的 `registerJsonRenderTool`（节选；注释为讲解补充）：

```ts
  registerAppTool(
    server,
    name,
    {
      title,
      description: description ?? compiled.description,
      inputSchema: createSpecInputSchema(compiled.built),
      _meta: { ui: { resourceUri } },
    },
    async (args: { spec?: unknown }) => {
      const outcome = evaluateSpec(compiled.built, args.spec);
      return outcome.status === "invalid"
        ? {
            isError: true,
            content: [{ type: "text" as const, text: outcome.message }],
          }
        : {
            content: [
              { type: "text" as const, text: JSON.stringify(outcome.spec) },
            ],
          };
    },
  );
```

- `compiledTools` 用 `WeakMap<Catalog, CompiledTool>` 缓存工具 schema，同一 Catalog 只编译一次；工具描述与输入 schema 均来自 Catalog。
- `createSpecInputSchema` 兼容 `spec` 传 JSON 字符串：先 `JSON.parse`，解析失败返回 path 为 `spec` 的 issue；这解释了为什么客户端可以接收字符串化 Spec。
- 对 `custom` schema，`evaluateSpec` 不再调用 `validateSpec`；材料显示结构约束此时由自定义 schema 自行承担，接入方不应假设还有第二层兜底。

**设计与实践**

核心设计是把工具输入 schema 与校验放在服务端、把结果形状检查放在 iframe，不变量是失败返回 `isError`、无效结果不覆盖旧 Spec，防止坏 Spec 进入宿主页面。

- 最小契约：工具输入 schema 与 Catalog 同源；校验失败返回可读 `isError`；iframe 只在结果通过元素形状检查后替换当前 Spec。
- 适用条件：需要把生成的 UI 嵌入支持 MCP Apps 的宿主；代价是服务端 tool 与 iframe 两侧都要维护，且宿主测试往往需要 InMemoryTransport 或 mock。
- 更简替代：不需要宿主集成时跳过 `@json-render/mcp`，直接按 HTTP 流渲染；只需要图片预览时用 image 模式而不是交互 UI。
- 边界测试：同样的 Spec 中带未知 prop 应返回 `isError`；文本块是合法 Spec、`structuredContent` 是另一个 Spec 时应采用文本块；`isError:true` 且带 `structuredContent` 时不得更新 UI。
- 核验范围：真实 MCP Host 的握手行为本轮未做端到端核验，材料未说明其兼容性细节。

#### 组件 8：TUI Session——把流、确认与退出收进一个状态机

`TuiSession` 是 Core 的显式状态拥有者，不依赖 React。它暴露 `dispatch`、`consumeStream`、`setValue`、`trigger` 与 `subscribe`，负责流式补丁、状态种子、确认与关闭；终端渲染器 `renderSession` 只消费它的状态。

```mermaid
stateDiagram-v2
    accTitle: TUI 会话生命周期与恢复边界
    [*] --> idle
    idle --> streaming: stream.start
    idle --> ready: spec.set
    idle --> closed: exit
    streaming --> streaming: stream.start
    streaming --> ready: stream.end
    streaming --> ready: spec.set
    streaming --> error: stream.error
    error --> ready: spec.set
    error --> streaming: stream.start
    ready --> ready: spec.set
    ready --> streaming: stream.start
    ready --> closed: exit
    streaming --> closed: exit
    error --> closed: exit
    closed --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| idle | 初始或尚未生成 | 无 Spec，patchCount 为 0 | `consumeStream`、`spec.set`、`exit` |
| streaming | `stream.start` 或流消费 | 接收 chunk，累计成功 patch 数；可被替换或取消 | `stream.chunk`、`stream.end`、`stream.error`、`exit` |
| ready | `stream.end` 或 `spec.set` | 有可渲染 Spec；可开始新流 | `spec.set`、`stream.start`、`setValue`、`trigger`、`exit` |
| error | `stream.error` | 保留 patchCount 与错误信息；onError 最多一次 | `spec.set` 恢复、`stream.start`、`exit` |
| closed | `exit` | 吸收态；进入时取消活动流、结算待确认动作、退订 store | 后续事件被忽略 |

源码没有自动超时或重试状态：错误恢复由 `spec.set` 或新的 `stream.start` 触发；`streaming --> streaming` 的 `stream.start` 表示替换当前流，失败后的重试策略由调用方决定。

`reduceStatus` 是纯迁移函数，`closed` 对任何事件原样返回；`createSession` 另包 `streamGen`、取消句柄、行缓冲、dirty 路径、确认与订阅。资源释放只在 `dispatch` 进入 `closed` 的 `commitStatus` 中；测试覆盖正常流、错误恢复与关闭后忽略事件。

| 用法 | 触发条件与入口 | 输入 | 输出与状态 |
| --- | --- | --- | --- |
| 消费流 | `consumeStream(stream)` / `dispatch(stream.start)` | Revenue 看板的 JSONL 流 | 新代际号；旧流的 chunk/end/error 被丢弃；`stream.end` 时 flush 尾行 |
| 应用单条补丁 | `dispatch({type:"stream.patch"})` | 替换 `/elements/text-1/props/content` 的 Patch | 先 clone Spec，再安全应用并 seedState；非法 patch 不计数 |
| 用户编辑 | `setValue(path, value)` | `/form/name` 写入 `Ada` | 写 store 并记录 dirty 路径；后续 seed 不覆盖 |
| 触发动作 | `trigger(binding)` | 动作绑定 | 支持确认、取消与链式步骤；closed 后不再执行 |
| 退出 | `exit()` 或动作调用 exit | code/result | 记录 outcome；进入 closed；清理资源 |

`packages/tui/src/machine.ts` 中的 `reduceStatus`（节选；注释为讲解补充）：

```ts
    case "exit":
      return {
        phase: "closed",
        exitCode: event.exitCode ?? 0,
        result: event.result,
      };
    case "stream.error":
      return {
        phase: "error",
        message: toError(event.error).message,
        patchCount: patches,
      };
    case "spec.set":
      return { phase: "ready", patchCount: patches };
    case "stream.start":
      return current.phase === "streaming"
        ? current
        : { phase: "streaming", patchCount: patches };
    case "stream.chunk":
    case "stream.patch":
      return current.phase === "streaming"
        ? { phase: "streaming", patchCount: count }
        : { phase: "ready", patchCount: count };
    case "stream.end":
      return current.phase === "streaming"
        ? { phase: "ready", patchCount: count }
        : current;
    case "confirm.accept":
    case "confirm.cancel":
      return current;
```

- `closed` 在函数开头直接返回，保证退出后不会回到其他状态；`confirm` 事件不改变 phase，确认只影响 session 的 pending 状态。
- `stream.chunk` 在非 streaming 状态下会落到 `ready`，并不只由 `spec.set` 恢复；测试只覆盖了 `spec.set` 恢复一条路径，这一差异材料未说明是否有意设计。
- `dispatch(exit)` 在调用 `commitStatus` 前记录 `outcome`；进入 closed 后 `clearPending("canceled")`、取消流、退订 store 都在 `commitStatus` 内完成。

**设计与实践**

核心设计是把流、状态与退出收进单一 session，不变量是旧流失效、dirty 不被覆盖、closed 吸收，防止迟到事件改写已退出或用户已编辑的状态。

- 最小契约：有限状态、closed 吸收；流分代，旧流不能提交；用户编辑过的路径不被新 Spec 的 state 覆盖；pending 确认在退出时结算。
- 适用条件：终端或 agent 会话需要交互与可恢复的流生命周期；代价是要自己处理流取消、状态 seed 与确认竞态。
- 更简替代：一次性输出 Spec 后退出，可直接用 `createSpecStreamCompiler` + `evaluateStaticSpec`；不需要 TUI Session 与确认机制。
- 边界测试：流进行中调用 `spec.set` 后，旧流后续 chunk 不得改变 spec/status；用户改过的 `/form/name` 在下一个含旧 state 的 Spec 到达后仍保持用户值；exit 后 `setValue`、`trigger` 与 `stream.start` 均 no-op。

#### 子系统三：设计与实践

MCP 把“工具输入/输出”当作协议消息，TUI 把“流、确认、退出”当作会话事件；两者都不复用 React hooks，但共享 Core 的校验与补丁应用，因此生成端不需要为宿主重复实现 Spec 协议。

| 维度 | 收束 |
| --- | --- |
| 分工与理念 | 协议边界交给 MCP host/iframe，终端生命周期交给显式状态机；关闭与污染必须可判定、可清理。 |
| 共同保证 | 两种宿主都只接收通过校验的 Spec，并以代际或关闭检查拒绝迟到写入；MCP 走工具结果与 resource，TUI 走会话状态机。 |
| 可迁移实践 | 为每个异步边界指定 owner 与失效令牌（controller 引用或 generation 号），测试“旧任务晚到”和“关闭后事件”。 |
| 适用条件 | 需要把生成 UI 嵌入 MCP 宿主或构建交互式终端；代价是宿主/协议测试与状态生命周期测试都要单独覆盖。 |
| 更简替代 | 无 MCP host 时跳过 MCP；无交互时用一次性 Spec 输出或静态求值，不引入会话状态机。 |
| 最小契约 | 工具失败返回结构化 `isError`；iframe 结果必须通过元素形状检查；TUI closed 后不接收事件、不写状态、不留订阅。 |
| 边界测试 | 服务端拒绝未知 prop 且 iframe 保留旧 Spec；TUI 旧流被 `spec.set` 作废后不覆盖新状态；exit 触发后活动流被取消且未来事件被忽略。 |

## 核心运行链路

下面用同一张营收看板串起四条链路。每张时序图只保留决定结果的责任方：调用、返回、异步交接和错误分支分开标注，状态提交点写在需要写状态的消息旁。

### 链路一：从 prompt 到渐进 UI

先看一次生成请求从用户到渲染器经过哪些责任方，以及补丁在哪里变成可见节点。

```mermaid
sequenceDiagram
    accTitle: 从 prompt 到渐进渲染的调用与返回
    participant U as 用户
    participant H as useUIStream
    participant A as API 路由
    participant M as 模型服务
    participant R as 平台 Renderer
    participant S as StateStore
    U->>H: send 生成请求
    H->>A: POST prompt 与 currentSpec
    A->>M: streamText
    M-->>A: 文本 chunk
    A-->>H: JSONL 行流
    loop 每个完整行
        H->>H: parseLine 与 applyPatch
        H->>R: setSpec 新引用
        R->>S: 读取 getSnapshot
        S-->>R: 状态快照
    end
    H-->>U: onComplete 后结束 loading
```

先看这张时序图：API 路由是宿主提供的，不属于 json-render；React 侧只负责收集行、更新 Spec 和触发重渲染。`send` 先把请求体写成 `{ prompt, context, currentSpec }`，路由把 `catalog.prompt()` 作为系统提示调用模型并返回文本流；hook 把每个字符 chunk 解码进 buffer，以换行切出完整行，再区分 `__meta: "usage"` 与 patch。

| 关键边界 | 源码行为 | 对看板的影响 |
| --- | --- | --- |
| 未换行残行 | 留在 `buffer`，流结束时再处理一次 | `button-1` 的最后一段补丁不会在 token 未结束时提前出现 |
| 无效 patch 行 | `parseLine` 返回 `null` 并跳过 | 生成过程继续，但需要接入方在结束后跑校验 |
| 自动校验 | `useUIStream` 不调用 `catalog.validate` 或 `validateSpec` | 未知组件/悬空引用不会自动被修复，必须由宿主补检查 |
| HTTP 非 2xx | 尝试读取 JSON 的 `message`/`error`，否则 `HTTP error: <status>` | 走 `error` 状态并回调 `onError` |

`packages/react/src/hooks.ts` 中的 `useUIStream` 读取循环（节选；注释已翻译）：

```ts
        while (true) {
          const { done, value } = await reader.read();
          if (controller.signal.aborted) return;
          if (done) break;

          buffer += decoder.decode(value, { stream: true });

          // 只处理完整行，尾段留在 buffer
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const result = parseLine(trimmed);
            if (!result) continue;
            if (result.type === "usage") {
              setUsage(result.usage);
            } else {
              setRawLines((prev) => [...prev, trimmed]);
              currentSpec = applyPatch(currentSpec, result.patch);
              setSpec({ ...currentSpec });
            }
          }
        }
```

- `currentSpec` 是循环内的本地可变对象；每次 patch 后通过 `setSpec({ ...currentSpec })` 发布新引用，React 才能观察到变化。
- 原始请求体里已经有 `currentSpec`；如果路由要实现“在已有看板上修改”，需要把它写入提示词。README 的最小路由只读 `prompt`，`core/prompt.ts` 的 `buildUserPrompt` 才支持 `currentSpec`，这一处常被忽略。
- 流式层只保证“补丁按到达顺序应用”，不保证生成结果完整或合法；`loading` 只控制加载态，不等于校验通过。

### 链路二：替换请求时，旧结果不能清掉新状态

先看新请求如何接管，以及旧请求的清理路径为什么不能清掉新请求的 loading。

```mermaid
sequenceDiagram
    accTitle: 新请求替换旧请求时谁清理流状态
    participant U as 用户
    participant H as useUIStream
    participant A as 旧请求
    participant B as 新请求
    U->>H: 再次 send
    H->>A: abort 旧请求
    H->>B: 新 controller 发起 POST
    A-->>H: AbortError 或排队 chunk
    H->>H: 检查 aborted 后返回
    A-->>H: finally 回调
    H->>H: 旧 controller 不清状态
    B-->>H: patch 与流结束
    H->>H: 清 ref 并结束 loading
    H-->>U: 完成新请求
```

这条链路解决的是竞态：旧请求的 `finally` 可能晚于新请求启动，如果它无条件执行 `setIsStreaming(false)`，新请求的加载态就会被错误清掉。源码把“写共享状态的权利”绑定到 controller 身份，而不是绑定到请求是否结束；同时，旧请求在每次 `read()` 后先检查 `aborted`，即使有一个 chunk 已排队也不会提交。

`packages/react/src/hooks.ts` 中的 `useUIStream` 错误与清理分支（节选；注释为讲解补充）：

```ts
      } catch (err) {
        // abort 引起的错误不进入业务错误流
        if (controller.signal.aborted || (err as Error).name === "AbortError") {
          return;
        }
        const error = err instanceof Error ? err : new Error(String(err));
        setError(error);
        onErrorRef.current?.(error);
      } finally {
        // 新请求已接管时，旧请求不能清掉 isStreaming
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          setIsStreaming(false);
        }
      }
```

- `packages/react/src/stream-request-lifecycle.test.ts` 对 `useUIStream` 与 `useChatUI` 都做了替换请求测试：旧请求被 abort，新请求保持 streaming，最后 `onComplete` 只调用一次且 `onError` 不调用。
- 这里的“代际”不是数字版本，而是 controller 引用身份；它简单有效，但只覆盖同一个 hook 实例内的请求，不解决跨组件共享状态或服务端重复写入。
- 要迁移到其他异步系统时，最小契约是：旧任务必须持有身份令牌；清理状态前比对当前令牌；旧任务在提交任何结果前再检查一次取消。

### 链路三：MCP 工具结果如何进入 iframe

先看 Host、MCP Server 与 iframe 之间一次工具调用如何完成，以及校验失败时责任落在哪一侧。

```mermaid
sequenceDiagram
    accTitle: MCP 工具结果如何经过校验进入 iframe
    participant H as MCP Host
    participant S as MCP Server
    participant B as iframe Hook
    participant R as 平台 Renderer
    H->>S: tools/call render-ui
    S->>S: inputSchema 与 validateSpec
    alt 校验失败
        S-->>H: isError 文本
    else 校验通过
        S-->>H: Spec JSON 文本
        H->>B: ontoolresult
        B->>B: 按优先级解析结果
        B->>R: 更新 Spec
        R-->>B: 组件树
    end
```

工具调用成功时，MCP Server 只把 Spec 作为 JSON 文本返回，不返回 React 组件或 HTML 片段；iframe 预先加载的 `ui://render-ui/view.html` 提供 renderer 和 registry，`useJsonRenderApp` 通过 MCP Apps 的连接接收结果并更新 Spec。校验失败时返回 `isError`；hook 在文本不是合法 UI Spec 时会因 `isError` 直接拒绝，不再回退到 `structuredContent`。

| 结果形态 | 解析顺序 | 处理结果 |
| --- | --- | --- |
| 首个 text block 是合法 Spec | 优先 | 采用文本中的 Spec；当前测试未覆盖 `isError:true` 同时携带合法文本 Spec 的组合 |
| text 非 UI JSON，`structuredContent` 合法 | 文本解析丢弃后回退 | 非错误时采用 `structuredContent` |
| text 非合法 Spec 且 `isError: true` | 直接拒绝 | 保留当前 Spec；不会用 `structuredContent` 覆盖界面 |
| 连接错误、取消或关闭 | 状态归位 | `loading`/`streaming` 结束；旧 `callServerTool` 结果按代际丢弃 |

`packages/mcp/src/use-json-render-app.ts` 中的 `parseSpecFromToolResult`（节选；注释为讲解补充）：

```ts
function parseSpecFromToolResult(result: {
  content?: ToolResultContent[];
  structuredContent?: unknown;
  isError?: boolean;
}): Spec | null {
  // 文本块优先：工具可以把 Spec 作为 JSON 文本返回
  const text = result.content?.find((item) => item.type === "text")?.text;
  if (text) {
    let parsed: Spec | null = null;
    try {
      parsed = readSpec(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed && isElementSpec(parsed)) return parsed;
  }
  // 错误结果不得被 structuredContent 翻盘
  if (result.isError) return null;
  const spec = readSpec(result.structuredContent);
  if (!spec || !isElementSpec(spec)) {
    return null;
  }
  return spec;
}
```

- `isElementSpec` 只做最小形状检查：`root` 必须在 `elements` 中，每个元素要有字符串 `type` 与对象 `props`；它不是 `catalog.validate` 或 `validateSpec` 的替代。
- 这层“先校验再替换”让坏结果保持旧 UI，而不是闪成空白；代价是服务端与 iframe 两侧各有一层校验，错误信息需要分别映射。`isError:true` 同时携带合法文本 Spec 时的优先级没有测试覆盖，材料未说明其意图。
- 本轮只用仓库测试与源码核对结果解析，未连接真实 MCP Host 做端到端握手；真实宿主对 `resourceUri`、CSP 与流式事件的具体处理材料未说明。

### 链路四：TUI 的流提交、编辑与退出

先看 TUI 的流从启动到退出由谁持有、谁提交、谁清理。

```mermaid
sequenceDiagram
    accTitle: TUI 会话消费流并响应编辑与退出
    participant C as 调用方
    participant S as TuiSession
    participant P as 补丁应用
    participant D as StateStore
    C->>S: consumeStream 流
    S->>S: streamGen 递增
    loop 每个 chunk
        S->>P: 按行解析补丁
        P-->>S: 新 Spec 或拒绝
        S->>D: seedState 跳过 dirty
    end
    C->>S: setValue 编辑字段
    S->>D: 写入并记录 dirty
    C->>S: exit
    S->>S: 取消流并清理订阅
    S-->>C: closed 与 outcome
```

TUI 没有 React 的 effect 清理，资源释放全靠 session。`consumeStream` 开始时递增 `streamGen`、取消前一个流、清空行缓冲；旧流在 chunk、end、error 前都检查 `stale()`，所以 `spec.set` 或新的 `stream.start` 之后旧流无法再提交。流结束时 `stream.end` 负责 flush 尾部残行，`exit` 记录 outcome 并在 `commitStatus` 中取消流、结算 pending 确认、退订 store。

`packages/tui/src/machine.ts` 中的 `consumeStream` 取消与代际保护（节选；注释为讲解补充）：

```ts
    const stale = (): boolean => myGen !== streamGen || isClosed();
    if (stale()) return;
    const maybeReadable = stream as Partial<ReadableLike>;
    if (typeof maybeReadable.getReader === "function") {
      const reader = maybeReadable.getReader();
      const cancel = (): void => {
        void reader.cancel().catch(() => {});
      };
      cancelActiveStream = cancel;
      try {
        while (!stale()) {
          const { done, value } = await reader.read();
          if (done || stale()) break;
          if (typeof value === "string")
            dispatch({ type: "stream.chunk", chunk: value });
        }
        if (!stale()) dispatch({ type: "stream.end" });
      } catch (error) {
        if (!stale()) dispatch({ type: "stream.error", error });
      } finally {
        if (cancelActiveStream === cancel) cancelActiveStream = null;
        reader.releaseLock();
      }
      return;
    }
```

- `stale()` 同时检查代际号与 closed；任一为真，后续 chunk/end/error 全部丢弃。
- `cancelActiveStream` 在替换流、`spec.set`、`stream.start` 或退出时被调用；ReadableStream 走 `reader.cancel()`，异步迭代器走 `iterator.return()`（源码后续分支）。
- 这条链路与 React hook 的“controller 身份”是同一类模式：**旧任务不能写新状态**；TUI 用单调递增的代际号实现，React 用对象身份实现。

## 关键机制与设计取舍

### 机制：Catalog 作为单一生成合同

先看同一份 Catalog 如何同时约束生成端与校验端。下面这张图把“提示/Schema”和“Zod 校验器”分成两条支路，最后在运行时汇合。

```mermaid
flowchart TD
    accTitle: 同一 Catalog 如何约束生成与运行时
    A([定义组件与动作]):::entry --> B[Catalog 实例]:::core
    B --> C[/提示与 Schema/]:::ok
    B --> E[[Zod 校验器]]:::core
    C --> F[模型生成 Spec]:::external
    F --> G{Catalog 校验}:::core
    E --> G
    G -->|通过| H([进入运行时]):::ok
    G -->|失败| I[返回问题列表]:::danger
```

模型看到的提示与 JSON Schema 来自 Catalog 数据，运行时 `validate` 又用同一个 Catalog 编译 Zod。新增一个组件或修改 props schema，生成入口与校验入口一起变化；这是它比“在 prompt 里手写组件列表、在 renderer 里再写一份 switch”更可靠的原因。图中的失败分支不只用于返回错误，也可以接入修复循环，把问题列表反馈给模型重生成。

`packages/core/src/schema.ts` 中的动态 props 校验豁免逻辑（节选；注释为讲解补充）：

```ts
function validatePropsAllowingExpressions(
  propsSchema: z.ZodType,
  props: unknown,
  directives?: DirectiveRegistry,
): z.ZodError["issues"][number][] {
  const parsed = propsSchema.safeParse(props);
  if (parsed.success) return [];
  // 找出最外层动态表达式路径，只豁免这些节点上的类型问题
  const expressionPaths = findExpressionPaths(props, directives);
  if (expressionPaths.length === 0) return parsed.error.issues;
  return parsed.error.issues.filter(
    (issue) => !isExpressionIssue(issue, expressionPaths),
  );
}
```

这段逻辑说明了两件事：动态表达式在生成期无法求值，所以其叶子不按具体 prop 类型检查；但表达式旁边缺失的必填字段、非法字面量仍然会报错。表达式本身是不是“合法形状”也由 `findExpressionPaths`/`isExpressionIssue` 的识别规则决定，畸形对象不会被当作表达式放过。

| 源码事实 | 设计推断 | 边界与代价 |
| --- | --- | --- |
| `prompt()`、`jsonSchema()`、`validate()` 都读取 `schema.definition` 与 `catalogData`；`validate` 只在传非空 `directives` 时重建。 | 让生成提示与运行时校验共享一个声明源，减少两处漂移。 | 动态表达式只保证形状；解析后的值类型不在 Catalog 校验范围，组件的运行时类型错误仍需自身防御。 |
| `validatePropsAllowingExpressions` 过滤表达式路径上的 issue。 | 把“生成期不可知”从“结构错误”中分离，避免逼迫模型写出无法校验的具体值。 | `strict` JSON Schema 对 `record` 会退化成封闭空对象；需要靠 prompt 描述动态键，不能只依赖 Schema。 |

### 机制：扁平树与 RFC 6902 增量补丁

再看补丁流的最小状态机。它只关心两件事：什么时候攒够一行，以及应用成功后如何生成新的快照引用。下面这张图只画单次 chunk 的处理，不重复完整链路。

```mermaid
flowchart TD
    accTitle: 流式补丁如何切行并生成新快照
    A([chunk 到达]):::entry --> B[拼接到行缓冲]:::core
    B --> C{有完整行}:::core
    C -->|否| D[保留尾部待续]:::warn
    C -->|是| E[[解析并应用补丁]]:::core
    E -->|失败| F[跳过坏行]:::danger
    E -->|成功| G[(新 Spec 快照)]:::store
    G --> H([通知渲染]):::ok
```

扁平 `elements` 让每条补丁都能用 `/elements/button-1/props/label` 这样的 JSON Pointer 精确落点，也让模型可以在生成本来还没结束时先输出 `card-1` 和空的 `elements`，随后再补 `text-1`、`button-1`。编译器按换行切分：完整行立即解析，最后一段残行留在 buffer；成功应用后浅拷贝 result，让 React 能看到新的对象引用。

`packages/core/src/types.ts` 中的 `createSpecStreamCompiler.push`（节选；注释已翻译）：

```ts
    push(chunk: string): { result: T; newPatches: SpecStreamLine[] } {
      buffer += chunk;
      const newPatches: SpecStreamLine[] = [];

      // 只处理完整行，最后一段残行留在缓冲区
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        const patch = parseSpecStreamLine(trimmed);
        if (patch) {
          applySpecStreamPatch(result as Record<string, unknown>, patch);
          appliedPatches.push(patch);
          newPatches.push(patch);
        }
      }

      // 浅拷贝以触发依赖引用的重渲染
      if (newPatches.length > 0) {
        result = { ...result };
      }

      return { result, newPatches };
    },
```

| 操作 | 实现行为 | 边界 |
| --- | --- | --- |
| `add` / `replace` | `add` 创建下一段需要的容器；`replace` 目标不存在也写入 | 对流式乱序宽容，但不等价于严格 RFC 6902 的“目标必须存在” |
| `remove` / `move` / `copy` | 按路径读取后写回；缺少 `from` 的 move/copy 不执行 | 可能留下局部修改；没有事务或回滚 |
| `test` | 深度比较不匹配时抛错 | 编译器不捕获；TUI 的流消费会把它转成 `stream.error`，直接 `dispatch` 则同步抛出 |
| 非法行 / 未知 op | 非法行 `parseSpecStreamLine` 返回 `null`；未知 op 忽略 | 静默跳过，不产生错误事件 |

==补丁流没有事务回滚==：一个 chunk 中前面合法、后面非法的行会留下已应用前缀，所以宿主应把当前 Spec 当作草稿，完成后再跑校验与修复。选择“换行分隔”而不是长度前缀，贴合模型逐行输出、也便于人读，代价是 JSON 不能包含未转义换行、坏行默认静默跳过。

### 机制：动作确认与链式步骤预算

```mermaid
stateDiagram-v2
  accTitle: 带确认动作的状态流转
  state "动作挂起" as N0
  state "动作确认" as N1
  state "动作终止" as N2
  N0 --> N1 : 进入确认
  N1 --> N2 : 确认后终止
```

先看一次带确认的动作从挂起到终止要经过哪些状态，再看预算如何截断回调链。

```mermaid
stateDiagram-v2
    accTitle: 带确认的动作生命周期
    [*] --> 待确认: 需要确认
    [*] --> 执行中: 直接执行
    待确认 --> 执行中: 确认
    待确认 --> 已取消: 取消
    执行中 --> 成功: 返回
    执行中 --> 失败: 抛错
    成功 --> 已终止: onSuccess 完成
    失败 --> 已终止: onError 完成
    失败 --> 已终止: 无 onError 抛出
    已取消 --> [*]
    已终止 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待确认 | binding 带 `confirm` | 展示确认框；handler 未运行；params 已解析并冻结 | 确认、取消 |
| 执行中 | 直接执行或确认后 | 调用 handler 与 `onSuccess`/`onError` 步骤；共享步数预算 | 等待完成；步骤可链式调用动作 |
| 已取消 | 点击取消 | Promise 以 `Action cancelled` 拒绝；不进入 loading | 无 |
| 成功 | handler 返回 | 顺序执行 `onSuccess` 步骤 | setState、navigate、链式 action |
| 失败 | handler 或 onSuccess 抛错 | 有 `onError` 则执行；没有则继续向外抛出 | 写错误信息、链式 action |
| 已终止 | 回调完成或取消结束 | 不保留确认 UI；TUI 清 pending | 无 |

React 的确认分支把 Promise 挂在 `pendingConfirmation` 上；确认后执行，取消则拒绝。

TUI 不走 Promise，而用 session 的 pending 决策，并在确认时重新核对 `removeState` 的目标是否仍存在且值未变化。两边只共享“先冻结、后确认”的原则；源码没有动作超时或自动重试状态，重试需由 handler 或调用方显式安排。

`packages/core/src/actions.ts` 中的 `executeAction`（节选；注释为讲解补充，条件分支保留原文）：

```ts
  // 节选：takeStep 从共享预算中扣一步，耗尽后告警并返回 false
  try {
    await handler(action.params);

    // 成功时按顺序执行 onSuccess 步骤
    if (action.onSuccess) {
      for (const step of toSteps(action.onSuccess)) {
        if (!takeStep()) return;
        await runOnSuccessStep(step, budget, stepContext);
      }
    }
  } catch (error) {
    // 失败时有 onError 则消费异常，否则继续抛出
    if (action.onError) {
      for (const step of toSteps(action.onError)) {
        if (!takeStep()) return;
        await runOnErrorStep(step, error, budget, stepContext);
      }
    } else {
      throw error;
    }
  }
```

- 预算默认 `DEFAULT_MAX_ACTION_STEPS = 64`，通过 `WeakMap` 绑定到复制出的链式 step；嵌套链共享同一预算，`maxSteps` 只能收窄不能放宽。
- 预算耗尽是“告警并停止”，不是抛错；调用方无法从返回值区分“正常完成”和“被截断”，需要观察日志或后续状态。
- 读取 `pendingConfirmation` 的代码只保留单槽确认；如果在前一个确认未结算时触发第二个确认，前一个 Promise 的结局材料未说明，界面层应避免并发触发。

| 维度 | 结论 |
| --- | --- |
| 源码事实 | handler 成功后才跑 `onSuccess`；`onSuccess` 抛错会进入 `onError`；没有 `onError` 时重新抛出；链式步骤共享 64 步预算。 |
| 设计推断 | 用预算把可递归的动作链变成有界执行，防止 watch 或回调互相触发无限循环；代价是合法的长链也可能被截断。 |
| 可迁移做法 | 为事件驱动的回调链设置“每事务步数上限 + 显式截断信号”；比在业务代码里散落计数更可靠。 |

### 机制：会话恢复中的覆盖保护

最后看 TUI 如何处理“流式补丁重新带 state”与“用户正在编辑”的冲突。下面这张图只描述 seedState 的判定，不重复整个状态机。

```mermaid
flowchart TD
    accTitle: 新 Spec 到达时哪些 state 允许被覆盖
    A([新 Spec 到达]):::entry --> B[提取 state 叶子]:::core
    B --> C{路径已修改}:::core
    C -->|是| D[保留当前值]:::ok
    C -->|否| E{路径和值安全}:::warn
    E -->|否| F[丢弃该字段]:::danger
    E -->|是| G[(写入 StateStore)]:::store
    D --> H([通知界面]):::ok
    G --> H
```

`seedState` 只在路径没有被用户改过、路径合法且值未超预算时写入；`isDirty` 把 `/`、相等路径和任一方向的前缀都视为冲突。`handleStoreChange` 在 `isSeeding` 为真时不记录 dirty/watch，避免程序性的 seed 反过来把用户路径标脏。这样流式补丁重发旧 state 也不会覆盖正在编辑的输入框。

`packages/tui/src/machine.ts` 中的 `seedState`（节选；注释为讲解补充，条件分支保留原文）：

```ts
  function seedState(state: Record<string, unknown> | undefined): void {
    if (!state) return;
    const entries: Array<[string, unknown]> = [];
    const budget = { remaining: MAX_DIFF_NODES };
    for (const [key, value] of Object.entries(state)) {
      if (budget.remaining <= 0) break;
      collectLeafStateEntries(
        value,
        appendPointerSegment("", key),
        entries,
        budget,
      );
    }
    let wrote = false;
    isSeeding = true;
    try {
      for (const [path, value] of entries) {
        // dirty 路径代表用户或外部 store 的写入，seed 不得覆盖
        if (isDirty(path, dirtyPaths)) continue;
        if (!isSafeStatePath(store.getSnapshot(), path)) continue;
        if (!isSafeStateValue(value)) continue;
        store.set(path, value);
        wrote = true;
      }
    } finally {
      isSeeding = false;
    }
    if (wrote) notify();
  }
```

| 源码事实 | 设计推断 | 边界与代价 |
| --- | --- | --- |
| `dirtyPaths` 只增不减；`seedState` 跳过 dirty 路径；`isSeeding` 期间不记录 dirty/watch。 | 把“用户最后写入”当作权威，避免模型重发旧 state 覆盖正在编辑的字段。 | 源码未见清除 dirty 的公开 API；宿主若想重置字段，需要新建 session 或通过明确的用户动作清空。材料未说明是否计划提供 reset。 |
| `closed` 后 dispatch 原样返回，`setValue`/`trigger`/`consumeStream` no-op；进入 closed 时取消流、结算确认、退订 store。 | 把资源释放和状态拒绝放在同一个入口，避免关闭后的迟到回调继续写入。 | 迟到写入不会被报错，只会被静默丢弃；调试时需要观察 outcome 与日志，而不能只看返回值。 |

## 实践建议与设计启示

### 最小接入：四个文件与两条链路

把营收看板缩到最小，需要 Catalog、Registry、API 路由和客户端组件四块。Core/React 是库依赖；模型调用和接口路由都由宿主提供。

```mermaid
flowchart TD
    accTitle: 最小接入需要哪些文件与进程边界
    subgraph Server[服务端进程]
        A[lib/catalog.ts]:::entry --> B[生成路由]:::core
        B --> M[模型服务]:::external
    end
    subgraph Browser[浏览器进程]
        C[lib/registry.tsx]:::core --> D[界面组件]:::entry
        E[useUIStream]:::async --> D
        D --> F[渲染器与上下文]:::core
    end
    A -.共享类型.-> C
    B -->|补丁流| E
```

这张接入图只画四个文件与跨进程依赖：`lib/catalog.ts` 在服务端与客户端共享，`lib/registry.tsx` 只实现组件映射，`api/generate` 负责调用模型并返回文本流，`GeneratedUI` 用 `useUIStream` 收流、用 `Provider + Renderer` 渲染。下面的代码按 README 的最小形态裁剪，属于教学示例，不是仓库源码；注释为讲解补充。

`lib/catalog.ts`（最小示例）：

```ts
// lib/catalog.ts
import { defineCatalog } from "@json-render/core";
import { schema } from "@json-render/react/schema";
import { z } from "zod";

export const catalog = defineCatalog(schema, {
  components: {
    Card: {
      props: z.object({ title: z.string() }),
      slots: ["default"],
      description: "内容卡片",
    },
    Text: {
      props: z.object({ content: z.string() }),
      description: "文本",
    },
    Button: {
      props: z.object({ label: z.string() }),
      events: ["press"],
      description: "按钮，触发 press",
    },
  },
});
```

`lib/registry.tsx`（最小示例）：

```tsx
// lib/registry.tsx
import { defineRegistry } from "@json-render/react";
import { catalog } from "./catalog";

export const { registry } = defineRegistry(catalog, {
  components: {
    Card: ({ props, children }) => (
      <section>
        <h3>{props.title}</h3>
        {children}
      </section>
    ),
    Text: ({ props }) => <p>{props.content}</p>,
    Button: ({ props, emit }) => (
      <button onClick={() => emit("press")}>{props.label}</button>
    ),
  },
});
```

`app/api/generate/route.ts`（最小示例，沿用 README 的从零生成路由）：

```ts
// app/api/generate/route.ts
import { streamText } from "ai";
import { catalog } from "@/lib/catalog";

export async function POST(req: Request) {
  const { prompt } = await req.json();
  const result = streamText({
    model: "anthropic/claude-haiku-4.5",
    system: catalog.prompt(),
    prompt,
  });
  // 返回 JSONL 文本流，而不是完整 JSON
  return result.toTextStreamResponse();
}
```

`app/generated-ui.tsx`（最小示例，注释为讲解补充）：

```tsx
"use client";
import { JSONUIProvider, Renderer, useUIStream } from "@json-render/react";
import { registry } from "./registry";

export function GeneratedUI() {
  const { spec, isStreaming, send } = useUIStream({ api: "/api/generate" });

  return (
    <>
      <button disabled={isStreaming} onClick={() => send("Show revenue")}>
        Generate
      </button>
      <JSONUIProvider registry={registry} initialState={spec?.state}>
        <Renderer spec={spec} registry={registry} loading={isStreaming} />
      </JSONUIProvider>
    </>
  );
}
```

对应的生成 Spec 如下；它演示了 `$state` 读取、`on.press` 绑定内置动作与扁平结构（未包含 repeat 列表）：

```json
{
  "root": "card-1",
  "elements": {
    "card-1": {
      "type": "Card",
      "props": { "title": "Revenue" },
      "children": ["text-1", "button-1"]
    },
    "text-1": {
      "type": "Text",
      "props": { "content": { "$state": "/revenue" } },
      "children": []
    },
    "button-1": {
      "type": "Button",
      "props": { "label": "Refresh" },
      "children": [],
      "on": {
        "press": {
          "action": "setState",
          "params": { "statePath": "/refreshing", "value": true }
        }
      }
    }
  },
  "state": { "revenue": 0, "refreshing": false }
}
```

- 安装依赖：`npm install @json-render/core @json-render/react zod` 以及 `npm install ai`；模型提供方的密钥由宿主环境注入。`Button` 声明 `events: ["press"]` 后，`on` 的键会被 Catalog 限定为已声明事件。
- 版本对齐：README 写明 React 19 与 Zod 4；`packages/react/package.json` 的 React peer 允许 18 或 19。
- `JSONUIProvider` 当前实现声明了 `registry` 却没有在函数体内使用它；真正生效的是 `<Renderer registry={registry}>`。两个都传与 README 一致，单独依赖 Provider 不会完成注册。
- 要从零生成切换到“在现有看板上改”，把 `useUIStream` 请求体里的 `currentSpec` 纳入服务端提示构造；README 的最小路由只读 `prompt`，不会自动做这件事。
- ::success[最小路径的预期结果：点击 Generate 后卡片与按钮逐行出现，点击 Refresh 触发 setState，页面保持不空白]

### 运行边界：库在宿主进程，协议在边界上

```mermaid
flowchart TD
    accTitle: 运行边界与状态归属
    subgraph Browser[浏览器进程]
        UI[Renderer 与 Provider]:::core
        S[(内存 StateStore)]:::store
    end
    subgraph Server[应用服务进程]
        API[生成接口]:::core
        LIB[Core 与 YAML 库]:::core
    end
    subgraph MCPSide[MCP 侧]
        APP[MCP Server]:::core
        IFRAME[沙箱 iframe]:::warn
    end
    LLM[模型 API]:::external
    UI --> S
    UI --> API
    API --> LIB
    API --> LLM
    APP -.宿主桥接.-> IFRAME
```

json-render 不是常驻服务。Core、Renderer、YAML、state adapter 都以 npm 库运行在宿主进程；模型 API 是外部服务；MCP Server 与 iframe 是两个运行侧；TUI 运行在终端进程。默认 `createStateStore` 是内存实现，持久化、鉴权、审计和业务权限均由宿主负责；图中没有任何一条边表示 json-render 自带数据库。

| 运行侧 | 谁拥有状态 | 默认行为 | 宿主责任 |
| --- | --- | --- | --- |
| 浏览器 | React StateProvider 或外部 store | 组件挂载期间的内存快照 | 选择 store、持久化、处理刷新恢复 |
| 应用服务进程 | 无 | 生成接口与流式 transform | 模型密钥、输入校验、限流、鉴权 |
| MCP Server | 无 | 注册工具与 resource | 业务授权、HTML 资源可信性 |
| MCP iframe | `useJsonRenderApp` 的连接与工具状态 | 当前 Spec 与 loading 状态在内存 | iframe 安全策略与消息边界；resource 的 CSP 元数据由 MCP Server 声明 |
| TUI 进程 | `TuiSession` | Spec、dirty 集合、store、pending 确认 | 终端输入、退出码与存储 |

### 选型与排障

```mermaid
flowchart TD
  accTitle: 选型时如何判断交互与协议
  N0["选型"]
  N1["谁执行交互"]
  N2["是否需要生成协议"]
  N0 -->|"先问"| N1
  N1 -->|"再问"| N2
```

选型时先问“谁执行交互”，再问“是否需要生成协议”。下面的决策图只列运行目标的分流条件，不把具体框架版本写进判断。

```mermaid
flowchart TD
    accTitle: 目标运行环境如何选择渲染路径
    A([目标运行环境]):::entry --> B{需要客户端交互}:::core
    B -->|是| C[React 或 Vue 渲染]:::ok
    B -->|否| D{需要 SSR 预检}:::core
    D -->|是| E[静态求值后物化]:::ok
    D -->|否| F{宿主支持 MCP}:::core
    F -->|是| G[MCP App 资源]:::ok
    F -->|否| H[TUI 会话或流消费]:::ok
```

需要客户端事件时走平台 renderer；只需要 SSR 快照或服务端预检时，用静态求值加对应 materializer；PDF、Email、Image 等输出包直接消费 Spec，不依赖 `evaluateStaticSpec`；目标是 MCP Host 时用 MCP App；终端场景用 TUI 或自己消费补丁流。==不要只看 Core 能否解析，要确认目标平台是否支持该 Spec 用到的表达式与交互==，例如静态求值默认拒绝 `on`/`watch`/`$bindState`，TUI 的内置解析器也有自己的范围限制。

排障则沿着“哪一层没有把数据变成可见结果”逐层定位；下面的图从可观察症状走向下一步检查，不混入选型问题。

```mermaid
flowchart TD
    accTitle: 生成 UI 不更新时先定位哪一层
    A([界面没有更新]):::entry --> B{组件有告警}:::core
    B -->|是| C[查组件注册表]:::ok
    B -->|否| D{引用缺失}:::core
    D -->|是| E[校验并修复引用]:::ok
    D -->|否| F{流仍在进行}:::core
    F -->|是| G[检查流式缓冲]:::warn
    F -->|否| H[检查状态引用]:::ok
```

排查时从最外层症状往里查：空白页先看 `spec.root` 与 registry，图不全看引用与 `visible`，流式卡住看残行与 loading，交互不生效看动作名、handler 注册和状态路径，状态改了不渲染看有没有产生新引用。多数“静默空白”不是 renderer 抛错，而是组件未注册、根元素缺失或节点被 `visible` 隐藏。

| 可观察症状 | 优先检查 | 预期结果 |
| --- | --- | --- |
| 整页空白且只有 console 告警 | `spec.root` 是否在 `elements`；registry 是否有该 `type` 或 fallback | 补上注册或 fallback 后出现节点；否则保持 `null` 并告警 |
| 某个列表不出现 | `repeat.statePath` 是否为数组；repeat 容器是否有子模板；`visible` 是否把整表隐藏 | 运行 `validateSpec` 应报 `repeat_without_children` 或 `invalid_visible` |
| 流结束后页面不更新 | 是否有未换行尾段；HTTP 是否非 2xx；是否被新请求 abort；`isStreaming` 是否由活动请求清理 | 用完整流输入应得到完整 Spec；旧请求不应清 loading |
| 点击按钮没反应 | 组件是否真的调用 `emit`；binding 的 `action` 是否注册；reducer 是否抛错且无 `onError` | 控制台应出现未知 action 或 handler 日志；确认后 handler 调用一次 |
| 状态变了界面不变 | 是否原地修改对象/数组；外部 store 的 `getSnapshot` 是否稳定返回新引用；`subscribe` 是否通知 | 改为不可变写入后订阅触发，`useSyncExternalStore` 收到新快照 |
| Provider 传了 registry 仍报未知组件 | 当前 `JSONUIProvider` 未使用 `registry` 属性 | 把同一个 registry 也传给 `<Renderer>` |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 模型可能输出任意组件 | 用 Catalog 作为唯一生成合同，提示、Schema、校验同源 | 非 UI 场景可把 Catalog 换成工具/路由白名单，仍保留“生成合同 + 运行时校验” | 未知组件/未知工具必须返回可读错误，不能静默执行 |
| Token 流不完整、顺序不定 | 按行/记录缓冲，尾部显式 flush，坏行不拖垮后续 | 传输层可换 SSE、WebSocket 或消息队列；若协议有长度前缀，改用帧边界 | 把一条补丁在任意字节位置切开，结果应与完整输入一致 |
| 状态由宿主拥有 | 用接口隔离读写与订阅，写入产生新快照，拒绝非法路径 | 不必照搬 JSON Pointer；可换成领域命令与 reducer，但要保留可追踪写入口 | 同一引用写入不通知；批量更新只通知一次；旧流不能覆盖新状态 |
| 生成结果涉及危险动作 | 确认与执行分离，回调链有界，失败有显式路径 | 前端确认不能替代后端授权；权限校验要放在 handler 或服务端 | 取消确认后副作用为 0；无 `onError` 的失败必须向上可见；超预算链必须停止 |
| 同一份 Spec 服务多端 | 共享数据协议与静态/客户端能力分界 | 目标平台的表达式、插槽和交互能力不同，必须分别测试 | 用代表性 Spec 跑目标平台：静态端拒绝 `on.press`，客户端端可触发确认与写回 |

### 可以简化到什么程度

| 你的条件 | 可以删掉什么 | 仍要保留的最小契约 |
| --- | --- | --- |
| 单端、非流式、组件很少 | 可删掉 SpecStream、YAML、AI SDK transform，甚至 `autoFixSpec` 的修复循环 | 完整 JSON 校验、Catalog 白名单、缺失引用检查、明确的失败反馈 |
| 只读展示或只输出 PDF/Email/Image | 可删掉 StateStore、ActionProvider、确认与 TUI 会话 | 目标包自己的 Schema、节点/字符预算；若走 SSR，再加静态求值的客户端特性策略 |
| 只有浏览器单页、没有多端计划 | 可把 catalog、registry、renderer 放在一个包，不必拆多包 | 生成合同与运行时校验分层；registry fallback；错误边界不能省 |

```mermaid
classDiagram
  accTitle: 模型生成 UI 的最小契约
  class N0["模型生成 UI"]
  class N1["最小契约"]
  class N2["白名单"]
  class N3["结构校验"]
  class N4["显式失败语义"]
  class N5["有界执行"]
  N0 ..> N1 : 保留时要求
  N1 ..> N2 : 包含
  N1 ..> N3 : 包含
  N1 ..> N4 : 包含
  N1 ..> N5 : 包含
```

把这两张表放在一起，可以看到值得复用的不是某个包名，而是一条更一般的工程原则：==先定义生成方允许表达的数据合同，再为每种运行环境单独实现执行与物化==。当场景只有单端、非流式、无交互时，中间层可以删；但只要保留“模型生成 UI”，最小契约仍是白名单、结构校验、显式失败语义和有界执行。

## 参考来源

### 相关高星 GitHub 仓库

- [CopilotKit/CopilotKit](https://github.com/CopilotKit/CopilotKit)：Agent 前端与生成式 UI 的开源实现，可与 json-render 的 Catalog/Renderer 分层和 AG-UI 生态对照。
- [thesysdev/openui](https://github.com/thesysdev/openui)：面向生成式 UI 的开放标准与组件描述语言，帮助比较“JSON 组件协议”的不同设计取舍。
- [vercel/ai](https://github.com/vercel/ai)：AI SDK 的 UI message stream 生态，适合结合本文的 `text-delta`/`data-spec` 适配理解流协议。
- [ag-ui-protocol/ag-ui](https://github.com/ag-ui-protocol/ag-ui)：Agent 与前端的事件交互协议，可对照 MCP Apps 的工具输入、结果与取消事件模型。
- [modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps)：MCP Apps 的规范与 SDK，对应本文的 `registerAppTool`、`ui://` resource 与 iframe 生命周期。

### 相关深度文章与官方资料

- [MCP Apps - Model Context Protocol](https://modelcontextprotocol.io/docs/extensions/apps)：解释 MCP Apps 的 host/iframe 边界、资源与工具结果渲染生命周期。
- [AI SDK UI Stream Protocol](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol)：官方流协议说明，帮助理解 `text-delta`、data parts 与 transform 所在的位置。
- [RFC 6902: JavaScript Object Notation (JSON) Patch](https://www.rfc-editor.org/rfc/rfc6902)：`add`、`remove`、`replace`、`move`、`copy`、`test` 的规范语义，可与本文实现的宽容 `replace` 对照。
- [RFC 6901: JavaScript Object Notation (JSON) Pointer](https://datatracker.ietf.org/doc/html/rfc6901)：理解 `StateStore` 与补丁路径的转义和数组寻址规则。
- [Understanding JSON Schema](https://json-schema.org/understanding-json-schema/)：帮助理解 `additionalProperties`、对象约束与严格 JSON Schema 导出的边界。
- [React useSyncExternalStore](https://react.dev/reference/react/useSyncExternalStore)：解释 `StateStore.subscribe/getSnapshot` 为什么能驱动 React 订阅更新，以及快照引用必须稳定的原因。
