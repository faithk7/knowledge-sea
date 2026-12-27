---
slug: assistant-ui-runtime-architecture
title: assistant-ui 源码导读：可替换 Runtime、消息树与流式命令协议
summary: 从 React 原语、scope 订阅、消息仓库到 LocalRuntime 与 AssistantTransport，拆解 assistant-ui 如何把 UI、状态所有权和 Agent 协议解耦，并给出可迁移的并发与接入实践。
topics:
- agent-ui
tags:
- react
- typescript
- runtime
- streaming
- architecture
language: zh
status: published
access: free
published_at: 2026-12-27T05:30:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/assistant-ui/assistant-ui
  references:
  - https://deepwiki.com/assistant-ui/assistant-ui
  generated_at: 2026-12-27T05:48:25.872Z
---

## 核心结论

- **Runtime 是唯一状态出口。** 组件只通过 `useAuiState` 读取快照、通过 `append` 等动作提交修改，不直接认识 AI SDK、LangGraph 或自研 Agent。
- **Store 把 Runtime 投影成作用域，并按读取建立依赖。** 一次 `useAuiState` 只订阅 selector 实际读到的 signal，流式 token 不会让整棵组件树重渲染。
- **消息是树，不是数组。** `MessageRepository` 用 `parentId`、`children` 与 `head` 保存分支，`getMessages()` 只返回从 `head` 回溯出的当前路径。
- **流式更新必须校验所有权。** `AbortController` 只负责通知，真正决定能否写入的是 `syncOwnedMessage` 对仓库当前对象的核对。
- **双向 Agent 用单飞命令队列连接状态快照。** `AssistantTransport` 一次只跑一个请求，运行中到达的命令进入下一轮；首个状态变化或流正常结束被当作送达确认。

## 背景

设想一个售后助手：用户要求修改收货地址，模型流式给出说明，并在中途调用订单查询工具。用户可能取消、编辑上一条消息或切换会话，前端要立刻显示增量。

约束很明确：后端保留工具执行权和密钥，同一套 UI 还要能换接 AI SDK、LangGraph 或自研 Agent；协议差异不能渗透到每个消息组件。

## 系统全景

下图按“谁拥有状态、谁负责传输”划出三条边界：React UI、前端 Runtime，以及浏览器之外的后端与存储。

```mermaid
flowchart TD
  accTitle: 一次对话跨越哪些组件与进程边界
  subgraph UI["浏览器 UI"]
    P[组件与 Primitives]:::entry
    S[Provider 与 Store]:::core
  end
  subgraph RT["前端 Runtime"]
    F[Runtime 门面]:::core
    A[Runtime 适配器]:::core
  end
  subgraph EXT["外部边界"]
    B[API Route 或 Agent]:::external
    M[模型与工具]:::external
    D[(线程列表与历史)]:::store
  end
  P --> S
  S --> F
  F --> A
  A --> B
  B --> M
  A -.-> D
```

组件表把图中的主要组件落到真实入口、输入输出、状态归属和源码位置。

| 子系统 | 核心组件 | 入口与调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| React 接入 | `AssistantRuntimeProvider`、`AuiProvider` | 应用页面挂载 | `AssistantRuntime` + config → `threads` 等作用域 | 只保存投影与订阅，不拥有消息 | `packages/core/src/react/AssistantProvider.tsx`、`packages/store/src/AuiProvider.tsx` |
| React 接入 | `ThreadPrimitive`、`MessagePrimitive`、`ComposerPrimitive` | 应用 UI 组合 | selector 快照 → 视图；用户动作 → Runtime | 无领域状态 | `packages/core/src/react/primitives/thread/ThreadMessages.tsx` 等 |
| Runtime API | `AssistantRuntime`、`ThreadRuntime`、`ThreadRuntimeCore` | Store、各 Runtime 实现 | `append`、`startRun`、`cancelRun` → state 与事件 | 由具体 core 实现 | `packages/core/src/runtime/api/`、`packages/core/src/runtime/interfaces/` |
| 本地运行 | `LocalThreadRuntimeCore` + `ChatModelAdapter` | `useLocalRuntime` | 模型结果 Promise 或异步生成器 → 消息 parts | 每个 thread 的消息、分支、运行状态 | `packages/core/src/runtimes/local/local-thread-runtime-core.ts` |
| 外部存储 | `ExternalStoreThreadRuntimeCore` + `ExternalStoreAdapter` | `useExternalStoreRuntime`、AI SDK Runtime | 应用快照 → Runtime 视图；回调 → 应用 | 应用 store 是权威 | `packages/core/src/runtimes/external-store/external-store-thread-runtime-core.ts` |
| AI SDK 适配 | `useChatRuntime`、`useChatThread`、`AssistantChatTransport` | 应用页面 | thread 消息 + model context → 请求；UI stream → 快照 | AI SDK `Chat` 承载会话状态 | `packages/ai-sdk/src/runtime/`、`packages/ai-sdk/src/transport/AssistantChatTransport.ts` |
| Agent 状态流 | `useAssistantTransportRuntime`、命令队列、RunManager | 自研 Agent 应用 | 命令 → 请求；状态快照 → UI 消息 | 服务端 Agent state 是权威 | `packages/core/src/react/runtimes/assistant-transport/` |
| 会话与持久化 | `useRemoteThreadListRuntime` + 历史适配器 | 各 Runtime hook、应用配置 | thread CRUD、消息历史 ↔ 适配器 | 线程元数据、远程 ID；持久化在适配器 | `packages/core/src/react/runtimes/useRemoteThreadListRuntime.ts`、`packages/core/src/adapters/thread-history.ts` |

划分依据是状态所有权，而不是目录结构。UI 和 Store 都不保存消息，所以更换协议时不必改组件；`LocalRuntime` 可以独占浏览器内的消息树，`ExternalStore` 则把写权限留给应用自己的 Redux 或 Zustand store。

```mermaid
classDiagram
  accTitle: 如何隔离协议变化
  class N0["Runtime 门面"]
  class N1["适配器"]
  N0 ..> N1 : 窄接口
```

==把 UI、Runtime 和协议适配合并成一个模块，分支、取消和持久化就会同时依赖某个后端格式==，换协议只能重写整个对话层。图里保留了 `Runtime 门面 → 适配器` 这条窄接口，正是为了让变化停留在最后一段。

```mermaid
flowchart TD
  accTitle: 组件边界如何确定
  N0["确定谁有权写状态"]
  N1["决定组件边界"]
  N0 -->|"然后"| N1
```

::principle[先确定谁有权写状态，再决定组件边界。]

## 深入分析

下面把“可替换 Runtime”拆成三个可验证问题：状态如何被订阅、写入如何被保护、协议边界如何收敛。先看组件职责，再沿两条链路追踪，最后抽出三个机制；源码事实与设计推断分开标注。

## 核心组件逐一拆解

下面的小节省略与当前问题无关的语音、附件和生成式 UI 分支，只保留消息、运行、工具和线程四条主线。源码片段均为节选，注释为讲解补充，标识符、字符串和协议字段保持原样。

### 子系统一：React 接入与响应式状态

接入层只做三件事：把 Runtime 挂进 React、把状态切成作用域、把动作委托给 Runtime。它不保存消息，也不解释任何后端协议。

#### UI Primitives：按消息建立局部作用域

`ThreadPrimitive` 负责列表和布局，`MessagePrimitive` 负责单条消息，`ComposerPrimitive` 负责输入与发送。它们的使用方式是组合或 render prop：外层给数据，内层只拿到当前消息或 part 的局部状态。

```mermaid
flowchart TD
  accTitle: 消息如何从状态快照变成可见节点
  A([消息快照]):::entry --> B[订阅消息 ID 列表]:::core
  B --> C[按索引建立消息作用域]:::core
  C --> D[消息原语]:::core
  D --> E[分发文本与工具 Part]:::core
  E --> F([文本或工具卡片]):::ok
```

列表组件先订阅 ID 数组，再为每个 ID 建立消息作用域。这里有一个容易忽略的细节：React 的 `key` 使用稳定消息 ID，而 `MessageByIndexProvider` 的查询仍按当前索引解析；分支切换时，key 负责复用正确的行，索引负责把作用域指向新位置。

`MessageByIndexProvider` 还处理一种短暂不一致：流式占位消息收缩或切换分支时，索引可能在一个微任务内越界。它用 last-valid cache 撑过这一帧；下一个微任务仍无效才抛错，而不是让用户看到空白。

```tsx
// packages/core/src/react/primitives/thread/ThreadMessages.tsx（节选）
// 只订阅 ID 列表，单个消息的流式内容变化不会重渲染整个列表
const messageIds = useAuiState(
  useShallowSelector((s) => s.thread.messages.map((message) => message.id)),
);

return messageIds.map((messageId, index) => (
  // key 用稳定 ID，避免分支切换时把旧组件状态复用到另一条消息
  <MessageByIndexProvider key={messageId} index={index}>
    <RenderChildrenWithAccessor
      getItemState={(aui) => aui.thread.message({ index }).getState()}
    >
      {(getItem) => children({ get message() { return getItem(); } })}
    </RenderChildrenWithAccessor>
  </MessageByIndexProvider>
));
```

**设计与实践**

- 核心设计：列表只订阅 ID，每条消息经 Provider 获得局部作用域。适用消息列表、工具卡片和分支切换；代价是每条消息多一层 Provider 与 accessor。
- 更简单的替代：列表很小时直接用 `useAuiState((s) => s.thread.messages)` 一次读取，代价是任一 token 都会重渲染整表。
- 必须保持的不变量：消息 ID 在重排和分支切换中保持稳定；selector 只返回窄字段，不返回新对象字面量。
- 防住与验证：防止旧分支工具状态串行；切换分支后再删除当前 head，预期回退到兄弟分支且状态不串。

#### Provider 与 Store：把 Runtime 投影成作用域

```mermaid
sequenceDiagram
  accTitle: Runtime 如何投影成作用域
  participant N0 as "RuntimeProvider"
  participant N1 as "RuntimeAdapter"
  participant N2 as "runtime.threads"
  participant N3 as "threads 作用域"
  participant N4 as "modelContext 作用域"
  participant N5 as "runtime 注册接口"
  participant N6 as "AuiProvider"
  participant N7 as "父级 client"
  N0 ->> N1 : 投影 Runtime
  N1 ->> N2 : 包装 threads
  N2 ->> N3 : 生成作用域
  N0 ->> N4 : 接入
  N4 ->> N5 : 注册
  N0 ->> N6 : 交给
  N6 ->> N7 : 扩展父级 client
```

`AssistantRuntimeProvider` 并不把 Runtime 塞进一个普通 Context 就结束。它通过 `RuntimeAdapter` 把 `runtime.threads` 包装成 `threads` 作用域，把 `modelContext` 作用域接到 `runtime.registerModelContextProvider(...)`，再交给 `AuiProvider` 扩展父级 client。

```mermaid
flowchart TD
  accTitle: Provider 如何把 Runtime 变成可订阅的作用域
  A([Runtime]):::entry --> B[适配器]:::core
  B --> C[threads 作用域]:::core
  C --> D[Provider]:::core
  D --> E[Client]:::core
  E --> F[状态钩子]:::core
  F --> G([仅读取者重渲染]):::ok
```

`RuntimeAdapter` 还负责一个生命周期细节：它用 scope effect 注册 `runtime.registerModelContextProvider(...)`，并在卸载时释放。这样模型上下文不是消息状态的一部分，却能在组件树内被动态增删。

源码在 Provider 内刻意加了 `"use no memo"`。Runtime 的身份稳定但会原地变更，每次 commit 都要重新创建 `<RenderComponent />`，才能让它内部的无条件 effect 把最新选项推给 Runtime；否则 React Compiler 的缓存可能让选项更新失效。

```tsx
// packages/core/src/react/AssistantProvider.tsx（节选）
const merged = AuiConfig({
  ...config,
  threads: RuntimeAdapter(runtime), // 把 runtime.threads 投影成 threads 作用域
});

return (
  <AuiProvider extends={aui} config={merged}>
    {RenderComponent && <RenderComponent />}
    {children}
  </AuiProvider>
);
```

作用域建好之后，状态读取由 `useAuiState` 完成。它不订阅整个 Store，而是在 selector 执行时收集读到的 signal。

```mermaid
sequenceDiagram
  accTitle: useAuiState 如何只跟随被读取的状态
  participant C as 组件
  participant H as useAuiState
  participant S as Store
  C->>H: 选择 thread.isRunning
  H->>S: 读取并记录依赖 signal
  S-->>H: 当前快照
  H-->>C: 渲染
  S->>H: 仅相关 signal 变更
  H->>C: 重新求值并比较
```

`collectReads` 把 selector 读到的 signal 与版本号记在 `readsRef` 中，`useSyncExternalStore` 的订阅随后只跟随这组 signal。若 selector 读不到任何可追踪内容，代码会退回全量订阅，优先保证正确性。

```ts
// packages/store/src/utils/scoped-signal.ts（节选）
export const trackSignal = (signal: ScopedSignal | undefined) => {
  if (!active) return;
  if (!signal) active.untracked = true;
  else if (!active.signals.includes(signal)) {
    active.signals.push(signal);
    active.versions.push(signal.version);
  }
};

// collectReads 内部：执行 selector，并记录它实际读到的 signal
const value = read();
if (collector.untracked || collector.signals.length === 0) {
  // 读不到可追踪内容时退回全量订阅，避免静默漏更新
  readsRef.current = null;
}
```

**设计与实践**

- 核心设计：Provider 把 Runtime 投影成 scope，selector 按读取建立依赖。适用同一页面分区订阅；代价是 scope 生命周期、缓存和依赖追踪的调试成本。
- 更简单的替代：单 Context + 整对象读取，适合页面只有一个聊天窗且消息量很小的场景。
- 必须保持的不变量：一处状态只由一个 scope 拥有；selector 返回稳定引用；scope 卸载后旧 reader 不再被唤醒。
- 防住与验证：防止无关写入引起全树重渲染与旧订阅泄漏；连续写 `composer.text`，只读取 `isRunning` 的组件不应重渲染。

#### Runtime API 与核心类型：稳定门面，适配器承担差异

`AssistantRuntime` 是 UI 和 Store 看到的外层对象，真正的状态在 `AssistantRuntimeCore` 和 `ThreadRuntimeCore` 里。门面负责把动作转成 core 调用，并把状态规整成稳定形状；具体协议差异全部留在实现类。

```mermaid
classDiagram
  accTitle: Runtime 门面、核心接口与消息仓库
  class AssistantRuntime {
    <<interface>>
    +threads
    +thread
  }
  class AssistantRuntimeImpl {
    -_core
    +threads
    +thread
  }
  class AssistantRuntimeCore {
    <<interface>>
    +threads
    +registerModelContextProvider
  }
  class ThreadRuntimeCore {
    <<interface>>
    +append
    +startRun
    +cancelRun
    +capabilities
  }
  class BaseThreadRuntimeCore {
    <<abstract>>
    -repository
    +messages
    +state
  }
  class LocalThreadRuntimeCore {
    -abortController
    -_activeRun
  }
  class ExternalStoreThreadRuntimeCore {
    -_toolInvocations
  }
  class MessageRepository {
    -head
    -messages
    +addOrUpdateMessage
    +switchToBranch
  }
  AssistantRuntime <|.. AssistantRuntimeImpl
  AssistantRuntimeImpl ..> AssistantRuntimeCore
  AssistantRuntimeCore ..> ThreadRuntimeCore : threads
  ThreadRuntimeCore <|.. BaseThreadRuntimeCore
  BaseThreadRuntimeCore <|-- LocalThreadRuntimeCore
  BaseThreadRuntimeCore <|-- ExternalStoreThreadRuntimeCore
  BaseThreadRuntimeCore *-- MessageRepository
```

图中 `<|..` 对应 `AssistantRuntimeImpl implements AssistantRuntime` 与 `BaseThreadRuntimeCore implements ThreadRuntimeCore`；`*--` 对应 `BaseThreadRuntimeCore` 的 `protected repository`。`AssistantRuntimeCore` 到 `ThreadRuntimeCore` 的依赖经由 `threads` 列表间接成立，图中按“持有”关系简化。

状态汇总在 `getThreadState` 完成。它冻结返回值，并把 `capabilities`、`messages`、`isRunning`、`runState` 一次算好，订阅者不需要在渲染时反复推导。

```ts
// packages/core/src/runtime/api/thread-runtime.ts（节选）
export const getThreadState = (
  runtime: ThreadRuntimeCore,
  threadListItemState: ThreadListItemRuntimeState,
) => {
  const isRunning = getThreadRuntimeCoreIsRunning(runtime);
  return Object.freeze({
    threadId: threadListItemState.id,
    metadata: threadListItemState,
    capabilities: runtime.capabilities, // 能力由具体适配器声明
    isRunning,
    canResume: runtime.canResume ?? false,
    runState: getThreadRunState(
      isRunning,
      runtime.messages,
      runtime.__internal_replyRunState,
    ),
    messages: runtime.messages, // 当前 head 对应的可见路径
  });
};
```

| 约束 | 由谁保证 | 不满足时 |
| --- | --- | --- |
| `append`、`cancelRun` 等方法存在 | `ThreadRuntimeCore` 接口，编译期检查 | 实现编译失败 |
| 编辑、分支、续传是否允许 | 运行时 `capabilities` 与各实现 | 调用被拒绝或抛出 |
| `parentId` 指向的父节点存在 | `MessageRepository` 运行时查找 | 抛出 parent not found |

**设计与实践**

- 核心设计：门面收敛动作，core 实现状态，适配器声明能力。适用多后端共用 UI；代价是接口面大，适配器要正确实现取消、分支和错误边界。
- 更简单的替代：只暴露 `messages`、`send`、`stop` 三个方法，适合单一后端、无分支的场景。
- 必须保持的不变量：状态快照不可变；动作要么完成，要么明确抛出；能力标志与实现一致。
- 防住与验证：防止“界面以为支持、运行时其实不支持”；关闭 `onEdit` 后调用编辑，预期入口拒绝而不是改本地副本。

**子系统小结：React 接入层**

- 分工：Primitives 只读局部 scope，Provider 建立 scope 并注册 model context，Runtime API 提供与协议无关的动作。
- 共同保证：组件不依赖后端类型，状态写入只有一个入口，订阅按读取切片。
- 取舍：多一层 scope 和 selector 换协议解耦；代价是 accessor、缓存与依赖追踪更难调试。
- 可迁移实践：多协议共存时复用本层；代价是订阅与 scope 调试，简单场景可退回单 Context；最小契约是状态所有权与按字段订阅；测试：无关字段写入不触发渲染。

### 子系统二：运行与协议适配

四个 Runtime 不是四套组件 API。它们都把协议消息转成 `ThreadMessage`，把用户动作转成 core 调用；差异在于消息状态归谁、运行在哪结束、失败由谁负责。

#### LocalRuntime：浏览器持有消息，适配器负责一次模型调用

`useLocalRuntime` 接收一个 `ChatModelAdapter`，把消息、分支和运行状态放进 `LocalThreadRuntimeCore`。应用只实现一次模型调用，Runtime 负责消息入仓、运行状态和取消。

```mermaid
flowchart TD
  accTitle: ChatModelAdapter 的两种返回形态如何进入消息仓库
  A([适配器 run]):::entry --> B{返回类型}:::core
  B -->|Promise| C[一次性结果]:::core
  B -->|AsyncGenerator| D[逐块结果]:::async
  C --> E[写入消息仓库]:::store
  D --> E
  E --> F{仍持有消息}:::core
  F -->|是| G([通知订阅者]):::ok
  F -->|否| H([丢弃更新]):::danger
```

一次调用可以返回完整结果，也可以返回异步生成器逐块产出。两者共用同一条写入路径；区别只是前者在结束时写一次，后者每产出一块就更新消息并通知 UI。`abortSignal` 必须原样传给 `fetch`，否则 Runtime 的取消只能停在浏览器，网络请求仍会继续。

适配器抛错会进入 `incomplete/error`，取消会进入 `incomplete/cancelled`；如果返回的 part 是工具调用，Runtime 可能暂停为 `requires-action`，等待结果或人工恢复。失败不会被 Runtime 自动重试，重试策略应由应用决定。

| 返回形态 | 写入时机 | 取消或失败 | 适用 |
| --- | --- | --- | --- |
| `Promise` | 完成后写一次 | 已取消则跳过最终写（detach 除外）；抛错记为 `error` | 非流式 JSON 接口 |
| `AsyncGenerator` | 每个 yield 后写并通知 | 检查 `abortSignal` 后 break，最终写 `cancelled` | 文本与工具分块 |

```ts
// packages/core/src/runtime/utils/chat-model-adapter.ts（节选）
export type ChatModelRunOptions = {
  readonly messages: readonly ThreadMessage[];
  readonly runConfig: RunConfig;
  readonly abortSignal: AbortSignal; // 必须传给 fetch，取消才能到达网络层
  readonly context: ModelContext;
  unstable_getMessage(): ThreadMessage;
};

export type ChatModelAdapter = {
  run(
    options: ChatModelRunOptions,
  ): Promise<ChatModelRunResult> | AsyncGenerator<ChatModelRunResult, void>;
};
```

**设计与实践**

- 核心设计：适配器只负责一次模型调用，Runtime 持有消息树与运行状态。适用自有 REST 或 Agent；代价是消息留在浏览器，跨设备同步要另接历史适配器。
- 更简单的替代：单次 `fetch` 后 `setState`，不做流式和分支；需要流式但无双向状态时，优先看 DataStream。
- 必须保持的不变量：`run` 观察 `abortSignal`；最终写入 `complete`、`incomplete` 或 `requires-action`；流式更新不得绕过仓库。
- 防住与验证：防止取消后迟到分块污染消息；发送后立刻取消，再让假适配器产出一块，预期仍为 `cancelled` 且内容不追加。

#### ExternalStoreRuntime 与工具追踪：应用拥有权威状态

`useExternalStoreRuntime` 让 Redux、Zustand 或 TanStack Query 继续拥有消息。Runtime 只保存一份投影，用户动作通过 `onNew`、`onEdit`、`onCancel` 等回调交给应用；能力标志按这些回调是否存在开启，应用更新 store 后，下一次快照再同步回来。

```mermaid
flowchart TD
  accTitle: 外部存储的工具调用如何形成写回闭环
  A([adapter 快照]):::entry --> B{启用 tracker}:::core
  B -->|否| C[仅转换消息]:::warn
  B -->|是| D[Tracker 同步]:::core
  D --> E[执行工具]:::async
  E --> F[结果命令]:::core
  F --> G[结果写回应用]:::external
  G --> A
```

```mermaid
stateDiagram-v2
  accTitle: 工具调用从观察到写回经历哪些状态
  [*] --> 待执行: 快照出现
  待执行 --> 已跳过: 已有结果
  待执行 --> 执行中: 参数完整
  执行中 --> 待人工: 请求输入
  待人工 --> 执行中: 恢复输入
  执行中 --> 有结果: 返回或抛错
  已跳过 --> [*]
  有结果 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待执行 | 快照出现，参数未完整或归属未定 | 不调用 `execute`；等待参数或归属判定 | 等待下一个快照 |
| 执行中 | 参数完整且判定为客户端工具 | `execute` 或 `streamCall` 只跑一次 | 等待、取消 |
| 待人工 | 工具内部请求 human 输入 | 状态为 `interrupt`，payload 类型为 `human` | 恢复输入 |
| 已跳过 | 工具已有结果或归服务端执行 | 不执行本地回调，避免重复副作用 | 无 |
| 有结果 | 工具返回或抛错 | 形成 `add-tool-result` 命令 | 写回应用 store |

`ToolInvocationTracker` 默认不启用。源码注释说明得很直接：多数外部 store 要么在服务端执行工具，要么已有自己的前端 dispatch；Runtime 再执行一次就会造成副作用重复。启用后，追踪器保证同一个逻辑 `toolCallId` 的 `execute` 或 `streamCall` 只触发一次；唯一例外是参数在 `execute` 开始前被替换，此时释放后会重新开始一次。

如果工具调用需要人工输入，`resumeToolCall` 先让 tracker 内部恢复；没有命中才回退到适配器的 `onResumeToolCall`，两者都没有就抛错。这样内部工具和外部 dispatch 可以共存，但不会重复执行同一个调用。

```ts
// packages/core/src/runtimes/external-store/external-store-thread-runtime-core.ts（简化示意）
private _dispatchToolResult(command: AddToolResultCommand): void {
  const messageId = this._findMessageIdForToolCall(command.toolCallId);
  if (messageId === undefined) return; // 工具调用已被回滚，迟到结果必须丢弃
  void Promise.resolve(
    this._store.onAddToolResult?.({
      messageId,
      toolCallId: command.toolCallId,
      toolName: command.toolName,
      result: command.result,
      isError: command.isError,
    }),
  ).catch((error) => {
    // 回调可能是异步的，吞掉 rejection 会让 UI 永远停在执行中
    console.error("[ExternalStoreThreadRuntimeCore] onAddToolResult callback rejected", error);
  });
}
```

**设计与实践**

- 核心设计：应用 store 是权威，Runtime 只做投影和动作转发。适用已有消息 store 或服务端工具；代价是应用要实现动作回调，快照 ID 必须稳定。
- 更简单的替代：让 Runtime 持有消息（LocalRuntime），应用只在保存时读取；只有必须保留既有 store 时才用 ExternalStore。
- 必须保持的不变量：应用 store 是唯一权威；Runtime 不做隐藏写回；异步回调失败必须显式记录。
- 防住与验证：防止双写和重复执行；启用 tracker 后工具只跑一次；若构建快照时工具调用已删除，预期结果被丢弃。

#### AI SDK Runtime：把 AI SDK 的 Chat 状态映射成 Runtime

```mermaid
flowchart TD
  accTitle: Chat 状态如何映射成快照
  N0["useChatRuntime"]
  N1["线程列表适配器"]
  N2["Chat"]
  N3["useAISDKRuntime"]
  N4["ExternalStore"]
  N0 -->|"准备线程列表适配器"| N1
  N0 -->|"为每个 thread 创建"| N2
  N2 -->|"把 Chat 状态交给映射"| N3
  N3 -->|"生成 ExternalStore 快照"| N4
```

`useChatRuntime` 负责三件事：准备线程列表适配器、为每个 thread 创建 `Chat`、把 `Chat` 的状态通过 `useAISDKRuntime` 映射成 ExternalStore 快照。传输层通常由 `AssistantChatTransport` 接管，它把 assistant-ui 的 model context、工具定义和线程 ID 注入 AI SDK 请求。

```mermaid
flowchart TD
  accTitle: AI SDK 请求如何组装并回到 Runtime 快照
  A([Thread 发送]):::entry --> B[AI SDK Chat]:::core
  B --> C[Chat 传输]:::core
  C --> D[读取模型上下文]:::core
  D --> E[初始化线程 ID]:::warn
  E --> F[POST 消息与工具]:::external
  F --> G([UI 消息流]):::async
  G --> H[外部存储快照]:::store
```

请求体里除了 `messages`，还带 `system`、`callSettings`、`config` 和转成 JSON Schema 的 `tools`。线程首次发送时会先 `initialize()` 线程列表项，拿到远程 ID 再发请求；初始化失败会阻止请求发出。

```mermaid
flowchart TD
  accTitle: 流事件如何变成 UI 消息
  N0["AI SDK 流"]
  N1["UI message stream 协议"]
  N2["useAISDKRuntime"]
  N3["ExternalStore 消息快照"]
  N4["UI"]
  N5["ThreadMessage"]
  N0 -->|"输出 start 等事件"| N1
  N1 -->|"交给 useAISDKRuntime"| N2
  N2 -->|"转成消息快照"| N3
  N3 -->|"提供消息快照"| N4
  N4 -->|"只看到 ThreadMessage"| N5
```

AI SDK 的流遵循自己的 UI message stream 协议，以 `start`、`text-delta`、`tool-input-available`、`finish` 等事件组成。assistant-ui 不复制这套事件模型，而是让 `useAISDKRuntime` 把它转成 ExternalStore 的消息快照，因此 UI 仍只看到 `ThreadMessage`。

```ts
// packages/ai-sdk/src/transport/AssistantChatTransport.ts（节选）
prepareSendMessagesRequest: async (options) => {
  const context = this.runtime?.thread.getModelContext();
  const item = this.getThreadListItem?.() ?? this.runtime?.threads.mainItem;
  const id = (await item?.initialize())?.remoteId ?? options.id;

  const body = {
    callSettings: context?.callSettings,
    system: context?.system,
    config: context?.config,
    tools: toToolsJSONSchema(context?.tools ?? {}),
    ...options?.body,
  };
  const prepared = await rest.prepareSendMessagesRequest?.({ ...options, id, body });
  return {
    ...prepared,
    body: prepared?.body ?? {
      ...body,
      id,
      messages: options.messages,
      trigger: options.trigger,
      messageId: options.messageId,
      metadata: options.requestMetadata,
    },
  };
},
```

**设计与实践**

- 核心设计：AI SDK 管流与 Chat，assistant-ui 只做请求增强和消息投影。适用已用 AI SDK 的项目；代价是两套消息模型之间多一层转换。
- 更简单的替代：只用 `useLocalRuntime` 调自己的接口，消息模型只有一套；代价是放弃 AI SDK 提供的传输与工具生态。
- 必须保持的不变量：`threadId` 和 model context 进入请求体，`abortSignal` 传给 `fetch`；密钥与工具授权留在服务端。
- 防住与验证：防止旧线程流写进新线程；删除运行中的线程后，预期请求被取消且旧快照不再写入。

#### AssistantTransport Runtime：命令上行，状态快照下行

当 Agent 有自己的状态和命令协议时，只流消息 parts 不够。`useAssistantTransportRuntime` 建立在 ExternalStore 之上：前端把用户动作转成命令，服务端应用命令并流回完整状态快照，再由 converter 把状态映射成 UI 消息。

```mermaid
flowchart TD
  accTitle: AssistantTransport 由哪些部件组成
  subgraph B["浏览器"]
    A[入口 Hook]:::core --> B1[命令队列]:::store
    B1 --> C[调度器]:::core
    C --> D[解码与累积]:::async
    D --> E[状态转换器]:::core
    E --> F[外部存储]:::core
  end
  C --> G[Agent 服务]:::external
  G --> D
```

命令队列只做三件事：入队、整批取出、标记送达。整批取出会把 `queued` 移到 `inTransit`，所以同一时刻的“待发”和“在途”是两份清晰的状态；UI 可以把二者合并成 `pendingCommands` 展示，但服务端只收到其中已经 flush 的那一批。

`useRunManager` 保证同一时刻只有一个请求。运行中再有命令入队，只把一个 `pending` 标志置真；当前请求结束后再启动下一轮。resume 不携带命令，它的任务是续上已有运行，不是发送新输入。

```ts
// packages/core/src/react/runtimes/assistant-transport/commandQueue.ts（节选）
const flush = (): QueuedCommand[] => {
  if (queueStateRef.current.queued.length === 0) return [];
  const queued = queueStateRef.current.queued;
  queueStateRef.current = {
    queued: [],
    // 整批转入在途；调用方据此在错误回调里判断哪些命令尚未确认
    inTransit: [...queueStateRef.current.inTransit, ...queued],
  };
  rerender((prev) => prev + 1);
  return queued;
};
```

**设计与实践**

- 核心设计：命令上行、状态快照下行，单飞运行串行化。适用 Agent 有内部状态或自定义命令；代价是应用要写 converter，服务端要校验命令。
- 更简单的替代：只有文本流时用 DataStream；只需消息历史且后端简单时用 LocalRuntime。
- 必须保持的不变量：命令按入队顺序整批发送；服务端状态快照是权威；取消只中止当前请求，不回滚已确认状态。
- 防住与验证：防止并发请求互相覆盖状态；同一 tick 连发两条命令只发一个请求，运行中再发一条则结束后补一轮。

**子系统小结：运行与协议适配**

- 分工：Local 管浏览器内状态，ExternalStore 把写权限留给应用，AI SDK 适配既有传输，AssistantTransport 承载完整 Agent 状态。
- 共同保证：UI 始终只读 `ThreadMessage` 和 `ThreadRuntimeState`；取消、分支和工具结果都有明确的归属方。
- 取舍：适配器越通用，能力声明和边界转换越多；Local 简单但持久化弱，AssistantTransport 强但协议和 converter 成本高。
- 可迁移实践：需要换后端时再抽象适配器；代价是能力映射和边界转换，简单项目可直接实现回调；最小契约是状态所有权与取消语义；测试：取消后注入迟到分块，状态不变。

### 子系统三：线程列表与持久化

#### Thread List 与 History Adapter：把会话和消息分开持久化

生产应用最终要回答三个问题：当前在哪个线程、消息从哪里加载、运行结果什么时候写回。assistant-ui 把这三件事放在可替换的线程列表与历史适配器里，而不是塞进消息 Runtime。

```mermaid
flowchart TD
  accTitle: 线程列表与历史适配器如何分担持久化
  A([Runtime 入口]):::entry --> B[线程列表 Runtime]:::core
  B --> C[消息 Runtime]:::core
  B --> D[列表适配器]:::external
  D --> E[(持久化)]:::store
  C --> F[历史适配器]:::external
  F --> E
```

Local、AI SDK 和 AssistantTransport 这些托管入口都经过 `useRemoteThreadListRuntime`。不传 Cloud 时，默认适配器是内存实现；传入 Cloud 或自定义 `RemoteThreadListAdapter` 时，线程 ID、标题和归档状态才真正跨会话保存。线程列表与消息历史是两条适配器链：前者管“有哪些会话”，后者管“某个会话里有哪些消息”。

删除消息时，LocalRuntime 先调用历史的 `delete`，成功后才从本地仓库删除；`delete` 失败会恢复被抑制的写，并保留本地消息。这个顺序让“服务器删了、界面还在”与“界面删了、服务器还在”不会悄悄分叉。

```ts
// packages/core/src/adapters/thread-history.ts（节选）
export type ThreadHistoryAdapter = {
  scopeId?: string; // 作用域变化时，LocalRuntime 会取消旧加载并切换历史
  load(): Promise<ExportedMessageRepository & { state?: ReadonlyJSONValue }>;
  // append/update 都应按消息 id 做幂等写入，重试或延迟写不得产生重复消息
  append(item: ExportedMessageRepositoryItem): Promise<void>;
  update?(item: ExportedMessageRepositoryItem): Promise<void>;
  delete?(items: ExportedMessageRepositoryItem[]): Promise<void>;
};
```

**设计与实践**

- 核心设计：线程列表与消息历史分成两条适配器链。适用多会话、跨设备恢复；代价是远程 ID、初始化竞态、写顺序和删除回滚都要处理。
- 更简单的替代：内存线程列表，刷新即丢失；在原型阶段足够，但不要把内存适配器当成持久化。
- 必须保持的不变量：`append`、`update`、`delete` 按消息 ID 幂等；保留 `parentId` 与 `headId`；旧作用域写不得落到新线程。
- 防住与验证：防止半提交和串线程；让历史 `delete` 拒绝，预期消息仍在且后续写未被永久抑制。

**子系统小结：线程与持久化**

- 分工：线程列表管元数据与远程 ID，历史适配器管消息内容和分支；消息 Runtime 只处理当前线程。
- 共同保证：切换线程先完成历史加载或初始化；删除以持久化为先；旧作用域的写回会被代际检查拦截。
- 取舍：把持久化完全外置换来了可选 Cloud 和自有数据库，但每个适配器都要自己处理幂等和失败恢复。
- 可迁移实践：需要多会话或跨设备时引入；代价是适配器要自己处理幂等与失败恢复，单会话可退回内存；最小契约是加载屏障与写幂等；测试：延迟删除后消息仍在。

## 核心运行链路

下面沿用售后助手的场景，只追踪“用户发送修改地址”这一轮。先看状态由浏览器持有的 LocalRuntime，再看通过 AI SDK 发请求的路径。

### 链路一：LocalRuntime 从提交到完成

`ComposerPrimitive.Send` 最终调用 `thread.append`。Runtime 把用户消息写进仓库，创建一条 `status` 为 `running` 的助手消息，再把上下文和取消信号交给适配器。

```mermaid
sequenceDiagram
  accTitle: 本地运行如何从提交走到完成
  participant UI as 界面
  participant R as Runtime
  participant A as 适配器
  participant M as 仓库
  UI->>R: 提交修改地址
  R->>M: 写入用户消息
  R->>R: startRun 创建助手
  R->>A: run 消息与取消信号
  loop 流式分块
    A-->>R: content 更新
    R->>M: addOrUpdateMessage
    M-->>UI: 显示增量
  end
  A-->>R: 返回完成
  R->>M: 写入完成
  R-->>UI: isRunning 为 false
```

`startRun` 先创建内存中的助手消息，并把它标成“尚未写入历史”。流式阶段只更新内存和 UI，不把每个 token 追加到历史；等运行进入终态或可恢复暂停时，才按适配器能力写一次最终消息。

```ts
// packages/core/src/runtimes/local/local-thread-runtime-core.ts（节选）
const id = generateId();
const message: ThreadAssistantMessage = {
  id,
  role: "assistant",
  status: { type: "running" },
  content: [],
  metadata: {
    unstable_state: this.state,
    unstable_annotations: [],
    unstable_data: [],
    steps: [],
    custom: {},
  },
  createdAt: new Date(),
};
this._unwrittenMessages.add(id); // 等终态或暂停才写入历史
const run = this._runLoop(parentId, message, runConfig, runCallback);
```

```mermaid
stateDiagram-v2
  accTitle: 一次运行如何进入终态
  state "running" as N0
  state "等待工具结果" as N1
  state "complete" as N2
  state "取消终态" as N3
  state "异常终态" as N4
  state "队列" as N5
  state "子分支" as N6
  state "isRunning" as N7
  N0 --> N1 : 工具调用等待结果
  N1 --> N2 : 结果返回后完成
  N0 --> N3 : 取消
  N0 --> N4 : 异常
  N5 --> N7 : 影响 isRunning
  N6 --> N7 : 影响 isRunning
  N7 --> N0 : 表示运行中
```

一次运行并不是简单的 `running → complete`。工具调用需要等待结果，取消和异常会落在不同的终态，`isRunning` 还受队列和子分支影响。

```mermaid
stateDiagram-v2
  accTitle: 本地运行的生命周期与取消边界
  [*] --> 运行中: append 启动
  运行中 --> 已完成: 流正常结束
  运行中 --> 已取消: cancelRun
  运行中 --> 已失败: 适配器抛错
  运行中 --> 待处理: 需要工具
  待处理 --> 运行中: 恢复运行
  待处理 --> 已取消: 新消息取代
  已完成 --> [*]
  已取消 --> [*]
  已失败 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 运行中 | `append` 或 `startRun` | 助手消息 `status.type = running`；`abortController` 指向本轮 | 追加分块、取消、等待 |
| 待处理 | 工具调用或人工输入未完成 | 消息为 `requires-action`；运行可能暂停 | 提交工具结果、恢复、替换消息 |
| 已完成 | 流正常结束 | 消息为 `complete`；终态 | 编辑、重生成、继续发问 |
| 已取消 | 用户取消或消息被新运行取代 | 消息为 `incomplete/cancelled`；已写内容保留 | 重生成、编辑、继续发问 |
| 已失败 | 适配器抛错 | 消息为 `incomplete/error`；错误写入状态 | 重试、编辑、上报 |

==取消不会回滚已经写入的消息内容，它只把未完成的消息标成 `cancelled` 并停止后续写入。== 如果模型请求本身没有超时，Runtime 也不会凭空生成终态；超时只能由适配器把 `fetch` 或业务超时转成抛错，再进入“已失败”分支，材料未说明存在统一的模型超时配置。

`startRun` 会先等待线程初始化和历史加载屏障。这个等待是必要的：如果历史加载随后替换了消息树，运行可能落在已经被替换的旧消息上；代码在屏障之后再次检查代际和消息归属，不满足就退出。这里的责任方很清晰：Runtime 保证不会写错分支，适配器保证自己遵守取消信号。

### 链路二：AI SDK 流式响应与断线恢复

AI SDK 路径多了两层：AI SDK 的 `Chat` 持有流状态，`AssistantChatTransport` 负责请求体，assistant-ui Runtime 只作为 ExternalStore 的投影。

```mermaid
sequenceDiagram
  accTitle: AI SDK 路径如何把流写回 Thread UI
  participant RT as Runtime
  participant CH as Chat
  participant TR as 传输
  participant API as API Route
  RT->>CH: sendMessage
  CH->>TR: sendMessages
  TR->>API: POST 消息与上下文
  API-->>TR: UI 消息流
  TR-->>CH: 消息分块
  CH-->>RT: Chat 状态更新
  RT->>RT: 刷新界面
```

`useChatThread` 在挂载时创建或接管 `Chat`，把 transport 绑定回当前线程；`useAISDKRuntime` 再把 `Chat` 的消息和状态转换成 ExternalStore 快照。流结束后，`finish` 事件会清理可恢复检查点；如果中途断开，检查点是否保留由 `canResume` 和恢复结果决定。

```mermaid
stateDiagram-v2
  accTitle: 可恢复流的检查点生命周期
  [*] --> 无检查点
  无检查点 --> 已保存: 收到流 ID
  已保存 --> 无检查点: finish 到达
  已保存 --> 恢复中: 重新挂载
  恢复中 --> 已保存: 失败且可续传
  恢复中 --> 无检查点: 不可续传
  恢复中 --> 无检查点: 重放完成
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 无检查点 | 没有待续传流 | 正常发送；不会自动重连 | 发起新请求 |
| 已保存 | 响应头带 `x-resumable-stream-id` | 检查点按线程 ID 保存 | 刷新后恢复、继续发送 |
| 恢复中 | 页面重新挂载且存在检查点 | 调用 `resumeStream`；期间不重复标记已恢复 | 等待、取消 |
| 已保存（失败后） | 恢复失败且 `canResume` 为真 | 保留检查点，等待下次重试 | 手动重试、上报 |
| 无检查点（清理） | 恢复成功并完成、204/404 或不可续传 | 清理匹配的检查点 | 重新发送 |

恢复不是“重新执行一次用户请求”。它依赖服务端保留的流和检查点；如果服务端已经丢失该流，接口会返回 204/404 或恢复失败，此时继续保留检查点只会让界面反复重连，清理后重新发送才符合当前状态。

```ts
// packages/ai-sdk/src/runtime/useChatThread.ts（节选）
try {
  await resumeChatStream();
} catch (error) {
  try {
    onResumeErrorRef.current?.(error);
  } finally {
    // 只有允许继续恢复时才保留检查点；临时错误可重试，不可恢复时清理
    if (!canResume && storage.getStreamId(id) === streamId) {
      storage.clear(id);
    }
  }
  throw error;
}
```

## 关键机制与设计取舍

前三条链路的复杂度最终收敛到三个不变量：命令不能并发发送、消息树不能出现多父节点、流式写入不能落到已被替换的消息上。下面分别拆开。

### 机制：单飞命令队列与状态快照

```mermaid
sequenceDiagram
  accTitle: 命令与状态如何双向流转
  participant N0 as "UI"
  participant N1 as "AssistantTransport"
  participant N2 as "命令队列"
  participant N3 as "单飞运行"
  participant N4 as "服务端"
  N0 ->> N1 : 发送命令
  N1 ->> N2 : 先入队
  N2 ->> N3 : 批量取出
  N3 ->> N4 : 处理命令
  N4 ->> N1 : 返回状态快照
  N1 ->> N0 : 提供权威状态
```

AssistantTransport 把“发送命令”和“接收状态”解耦成两条方向相反的通路。命令不是请求-响应式的 RPC，而是先入队、再由单飞运行批量处理；服务端返回的状态快照才是 UI 的权威输入。

```mermaid
stateDiagram-v2
  accTitle: 命令在队列中的确认与失败边界
  [*] --> 待发
  待发 --> 传输中: 出队发送
  传输中 --> 已确认: 变化或结束
  传输中 --> 已失败: 请求失败
  传输中 --> 已取消: 用户取消
  已确认 --> [*]
  已失败 --> [*]
  已取消 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待发 | `enqueue` | 留在 `queued`；同一 tick 多次入队可合并到一轮 | 等待 flush、取消 |
| 传输中 | `flush` 整批取出 | 位于 `inTransit`；UI 仍算待确认 | 等待、取消 |
| 已确认 | 收到首个改变状态的快照，或流正常结束 | 清空 `inTransit`；后续失败不重放命令 | 继续发送 |
| 已失败 | 请求或流解码抛错 | `onError` 收到在途命令；未发命令随后由 `onCancel` 处理 | 由应用重新入队 |
| 已取消 | `cancelRun` 中止请求 | 保留最后已应用快照；不恢复已取出的命令 | 重新发送或继续 |

这个状态机没有“自动重试”状态，这是取舍而不是遗漏。命令可能已经触发服务端副作用，自动重放会带来重复写入；是否重试、如何幂等，应由 Agent 服务自己决定。

```mermaid
sequenceDiagram
  accTitle: 命令队列如何保证一次只跑一个请求
  participant UI as 界面
  participant Q as 队列
  participant R as 调度
  participant API as Agent
  UI->>Q: 入队
  Q->>R: schedule
  alt 当前空闲
    R->>Q: flush
    Q-->>R: 本批
    R->>API: POST 命令
    API-->>R: 状态快照
    R->>R: 应用并确认
  else 当前运行中
    R->>R: pending 置真
    Note over Q: 命令留队列
  end
  alt 又有命令
    R->>Q: 下一轮 flush
  end
```

`schedule()` 在空闲时立即启动，在运行时只把 `pending` 置真。`startRun` 把工作推迟到微任务，因此同一个同步批次里的多次入队只会产生一个请求；本轮结束后若 `pending` 仍为真，就再启动一轮。

::warning[首个改变状态的快照之后，或一次无状态变化的流正常结束后，命令被视为送达；之后断流不会再重放这一批命令。]

```mermaid
flowchart TD
  accTitle: 失败与取消时如何补发
  N0["命令失败"]
  N1["onError等待"]
  N2["幂等键"]
  N3["读取状态"]
  N4["后续运行落地"]
  N5["取消"]
  N6["onCancel"]
  N0 -->|"进入错误处理"| N1
  N1 -->|"方案一 携带幂等键"| N2
  N1 -->|"方案二 读取状态"| N3
  N3 -->|"筛选待补发命令"| N4
  N2 -->|"补发命令"| N4
  N1 -->|"等待期间收到取消"| N5
  N5 -->|"onError仍继续执行"| N1
  N4 -->|"onCancel可能晚到"| N6
```

这条规则避免了“服务端已应用、客户端却重放”的重复副作用，但也意味着 UI 不能在失败后简单恢复旧命令。应用应该让服务端命令携带幂等键，或在 `onError` 里重新读取状态、决定哪些命令仍需补发。取消发生在 `onError` 等待期间时，`onError` 仍会继续执行，`onCancel` 可能晚于后续运行落地；这也是源码注释明确指出的边界，不能用“取消即一切停止”来理解。

```ts
// packages/core/src/react/runtimes/assistant-transport/runManager.ts（节选，说明性补全 ac）
const schedule = useCallback(() => {
  if (stateRef.current.disposed) return;
  if (stateRef.current.abortController) {
    // 运行中只记一个标志，多次 schedule 合并成一次后续运行
    stateRef.current.pending = true;
    return;
  }
  startRun();
}, [startRun]);

// startRun 内部：把实际请求推迟到微任务，合并同一批同步入队
const ac = new AbortController();
stateRef.current.abortController = ac;
queueMicrotask(async () => {
  try {
    if (ac.signal.aborted) throw ac.signal.reason;
    await onRunRef.current(ac.signal);
    if (ac.signal.aborted) throw ac.signal.reason;
  } finally {
    if (!stateRef.current.disposed && stateRef.current.pending) startRun();
  }
});
```

### 机制：消息树与分支头

`MessageRepository` 不保存“消息数组”，而是保存节点图。每个节点记录 `prev`、`children`、`next` 和 `level`；`head` 指向当前分支的末端，`getMessages()` 从 `head` 沿 `prev` 回溯，按 `level` 填进数组。

```mermaid
flowchart TD
  accTitle: 编辑旧消息时如何产生并切换分支
  A([编辑旧消息]):::entry --> B{已有子分支}:::core
  B -->|是| C[挂到同一父节点]:::core
  C --> D[head 移向新分支]:::core
  B -->|否| E[追加子节点]:::core
  E --> D
  D --> F[从 head 回溯 prev]:::core
  F --> G([得到可见路径]):::ok
```

同一父节点下可以挂多个子节点，它们就是分支。`switchToBranch(messageId)` 会选到该分支的叶子，并把路径上的 `next` 重新接通；删除一条消息时，代码先把它的子节点重挂到替代父节点，再删除自身，避免兄弟分支变成孤儿。

```ts
// packages/core/src/runtime/utils/message-repository.ts（节选）
addOrUpdateMessage(parentId: string | null, message: ThreadMessage) {
  const prev = parentId ? this.messages.get(parentId) : null;
  if (prev === undefined) {
    // parentId 类型上合法，但父节点不存在必须在这里拦截
    throw new Error("MessageRepository(addOrUpdateMessage): Parent message not found.");
  }
  const existingItem = this.messages.get(message.id);
  if (existingItem) {
    this.performOp(prev, existingItem, "relink"); // 已有节点换父，需检查环
    existingItem.current = message;
    this._messages.dirty();
    return;
  }

  const newItem = { prev, current: message, next: null, children: [], level: prev ? prev.level + 1 : 0 };
  this.messages.set(message.id, newItem);
  this.performOp(prev, newItem, "link");
  // 只有新节点接在当前 head 下，才自动成为新的可见末端
  if (this.head === prev) {
    this.head = newItem;
    this.selectPathTo(newItem);
  }
  this._messages.dirty();
}
```

| 能力 | 线性数组 | 消息树 |
| --- | --- | --- |
| 普通追加 | 尾部 push | 挂到当前 head 下 |
| 编辑或重生成 | 覆盖或截断后缀 | 在同一父节点下增加兄弟 |
| 切换分支 | 额外保存分支快照 | 移动 head 后回溯路径 |
| 持久化格式 | 只需消息列表 | 需要 `parentId` 与 `headId` |
| 主要风险 | 历史被覆盖 | 父子环、孤儿和 head 漂移 |

**取舍与边界**

- 适用：需要编辑、重生成、切换分支或保留不同回答路径。代价是每个写操作都要维护父子关系和 head，历史适配器也必须保存 `parentId`。
- 更简单的替代：没有分支的聊天直接用线性数组，持久化字段更少；但一旦需要“保留旧回答”，迁移成本会落在数据模型上。
- 最小契约：一条消息只有一个父节点；不能出现环；head 必须指向当前路径末端。
- 边界测试：在同一父节点下写入第二条助手消息并切换 head，预期可见路径只包含所选分支；删除带子节点的旧消息，预期子节点被重挂而不是丢失。

### 机制：运行所有权与取消边界

`AbortController.abort()` 只能告诉适配器“请停”，不能撤销已经进入 Promise 队列的分块或已经完整到达的响应体。因此 LocalRuntime 在每次写入前都检查：当前消息对象是否仍由本轮回调持有。

```mermaid
sequenceDiagram
  accTitle: 取消后迟到的分块由谁丢弃
  participant U as 用户
  participant R as Runtime
  participant A as 适配器
  participant M as 仓库
  U->>R: cancelRun
  R->>R: abortController.abort
  R->>A: 取消信号
  A-->>R: 迟到分块
  alt 仍归本轮
    R->>M: 标记取消
  else 已被替换
    R->>R: 丢弃旧分块
  end
```

判定由 `syncOwnedMessage()` 完成。它先检查作用域代际，再沿着 `_messageReplacements` 跟随对象替换链，最后比对仓库里同 ID 的当前对象是否仍是自己持有的那个；只要不是，写入就返回。

`_messageReplacements` 是一个 `WeakMap`，键是旧的助手消息对象，值是替换后的对象。这样即使 React 已经拿到新快照、旧对象仍被异步生成器引用，写入也能沿着替换链找到当前对象；如果代际变了、消息被删了、或对象不再属于当前运行，就静默丢弃，而不是抛错打断后续清理。

```ts
// packages/core/src/runtimes/local/local-thread-runtime-core.ts（节选，略去工具 ID 收集）
const syncOwnedMessage = () => {
  if (scopeGeneration !== this._loadGeneration) return false; // 已切换作用域
  if (!hasStoredMessage) return this._activeRun === run; // 新消息尚未入仓时看当前运行

  try {
    let ownedMessage = message;
    let replacement = this._messageReplacements.get(ownedMessage);
    while (replacement) {
      ownedMessage = replacement.message;
      replacement = this._messageReplacements.get(ownedMessage);
    }
    if (this.repository.getMessage(message.id).message !== ownedMessage) {
      return false; // 仓库已换成别的对象，旧流没有写权限
    }
    message = ownedMessage;
    return true;
  } catch {
    return false; // 消息已被删除
  }
};

const updateMessage = (m: Partial<ChatModelRunResult>) => {
  if (!syncOwnedMessage()) return; // 过期分块不能覆盖新状态
  // ...组装 content、status、metadata 并写回 repository
};
```

**取舍与边界**

- 适用：流式运行、取消、编辑、工具结果回填和线程切换同时发生。代价是每次更新多一次所有权判断，且运行时必须保留对象替换链。
- 更简单的替代：没有运行中编辑或工具回填时，只靠 `AbortController` 即可；但一旦外部可能替换消息，必须有所有权校验。
- 最小契约：每个异步更新都携带运行/消息身份；终态只能由当前持有者提交；旧运行的清理不能影响新运行。
- 边界测试：取消后让旧生成器再产出一块，预期 `status` 保持 `cancelled` 且内容不追加；用工具结果替换同一消息后再让旧结果返回，预期旧结果被丢弃。

::success[把“取消信号”和“写入所有权”分开实现，才能在网络已返回、消息已替换时仍保持状态一致。]

## 实践建议与设计启示

assistant-ui 最值得迁移的不是某个 React 组件，而是几条约束：状态有单一所有者、异步写入有所有权、命令有确认点、协议有终止边界。下面把它们压缩成可带走的决策表。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| UI 不能依赖后端协议 | Runtime 门面 + 适配器 | 自定义 adapter 要声明能力、取消和错误映射 | 同一 UI 分别接两个假 Runtime，渲染和动作结果一致 |
| 多分支消息需要保留 | `parentId` + `head` 的树模型 | 持久化表增加父节点和 head 字段，迁移旧线性数据 | 编辑旧消息后切换分支，旧回答仍可读；删除父节点后子节点可达 |
| 流式更新可能晚到 | 每次写入校验当前所有权 | 用版本号或对象身份替换 WeakMap，终态只由当前持有者提交 | 取消后注入迟到分块，状态仍为 `cancelled` |
| Agent 需要双向命令 | 单飞队列 + 状态快照 + 明确确认点 | 命令加幂等键，失败由业务决定重放还是补偿 | 运行中入队不并发；首快照后失败不重放已确认批 |
| 断线后需要继续 | 检查点与显式恢复策略 | 服务端保存 replay buffer，客户端决定何时清理 | 断线重连读到已保存状态；不可恢复时清检查点并重新发送 |
| 持久化必须可选 | 历史适配器与加载屏障 | 自有数据库实现幂等 upsert、删除顺序与作用域隔离 | 删除失败保留本地消息；旧作用域写延迟返回不污染新线程 |

### 最小接入：文件、配置与请求

下面的最小组合只使用 primitives，不依赖生成好的 styled components。它保留 Runtime 之外的页面接线和 AI SDK 服务端路由，足以验证“发送、流式返回、取消”三条路径。

```mermaid
flowchart TD
  accTitle: 最小接入涉及哪些文件与组件
  subgraph B["浏览器"]
    Page[页面文件]:::entry --> Provider[Provider]:::core
    Page --> Runtime[useChat]:::core
    Provider --> Thread[Thread 原语]:::core
    Runtime --> Transport[Chat 传输]:::core
  end
  subgraph S["服务端"]
    Route[API 路由]:::external
    Model[模型供应商]:::external
  end
  Transport --> Route
  Route --> Model
```

依赖安装与页面接线如下。示例使用 AI Gateway 的 `creator/model-name` 形式，`AI_GATEWAY_API_KEY` 只放在服务端环境变量，页面不读取任何模型密钥。

```bash
pnpm add @assistant-ui/react @assistant-ui/ai-sdk ai @ai-sdk/react
```

```tsx
// app/page.tsx（最小可运行，样式从略）
"use client";
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
} from "@assistant-ui/react";
import { AssistantChatTransport, useChatRuntime } from "@assistant-ui/ai-sdk";

function Thread() {
  const running = useAuiState((s) => s.thread.isRunning);
  return (
    <ThreadPrimitive.Root>
      <ThreadPrimitive.Viewport>
        <ThreadPrimitive.Messages>
          {() => (
            <MessagePrimitive.Root>
              <MessagePrimitive.Parts>
                {({ part }) => (part.type === "text" ? <p>{part.text}</p> : null)}
              </MessagePrimitive.Parts>
            </MessagePrimitive.Root>
          )}
        </ThreadPrimitive.Messages>
      </ThreadPrimitive.Viewport>
      <ComposerPrimitive.Root>
        <ComposerPrimitive.Input />
        {running ? (
          <ComposerPrimitive.Cancel>停止</ComposerPrimitive.Cancel>
        ) : (
          <ComposerPrimitive.Send>发送</ComposerPrimitive.Send>
        )}
      </ComposerPrimitive.Root>
    </ThreadPrimitive.Root>
  );
}

export default function Page() {
  const runtime = useChatRuntime({
    transport: new AssistantChatTransport({ api: "/api/chat" }),
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread />
    </AssistantRuntimeProvider>
  );
}
```

```ts
// app/api/chat/route.ts（节选；生产环境需加鉴权与限流）
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  streamText,
  toUIMessageStream,
  type UIMessage,
} from "ai";

export async function POST(req: Request) {
  const { messages }: { messages: UIMessage[] } = await req.json();
  const result = streamText({
    abortSignal: req.signal, // 浏览器取消或断开时，一并中止模型请求
    model: "openai/gpt-6-astra",
    messages: await convertToModelMessages(messages),
  });
  return createUIMessageStreamResponse({
    stream: toUIMessageStream({ stream: result.stream }),
  });
}
```

### 部署边界

部署时最重要的一条不是“前端连哪个端口”，而是密钥和工具执行权留在哪里。典型形态是浏览器运行 UI、Store 和 Runtime，服务端路由持有模型密钥并调用模型；消息持久化与 Cloud 都是可选的旁路。

```mermaid
flowchart TD
  accTitle: 典型部署中的进程与依赖边界
  subgraph C["浏览器进程"]
    UI[UI 与 Store]:::core
    RT[Runtime]:::core
  end
  subgraph S["应用服务"]
    API[API Route]:::core
  end
  subgraph D["数据边界"]
    DB[(会话数据库)]:::store
  end
  Model[模型供应商]:::external
  Cloud[Assistant Cloud]:::external
  UI --> RT
  RT --> API
  API --> Model
  RT -.-> Cloud
  API -.-> DB
```

如果 Runtime 直连 A2A、AG-UI 或自研 Agent 服务，浏览器到 Agent 之间也要做认证、限流和权限校验。不要因为 Agent 服务不调用模型供应商，就把它当成可信内网服务；它同样会执行工具、写入状态，边界应按“对外服务”处理。

### 运行时选型

```mermaid
flowchart TD
  accTitle: 运行时如何选型
  N0["后端形态"]
  N1["已有 AI SDK"]
  N2["已有 Redux 或 Zustand"]
  N3["标准 Agent 协议"]
  N4["选用其 Runtime"]
  N5["保留应用所有权"]
  N6["使用适配器"]
  N0 -->|"已有 AI SDK"| N1
  N1 -->|"选用其 Runtime"| N4
  N0 -->|"已有 Redux 或 Zustand"| N2
  N2 -->|"保留应用所有权"| N5
  N0 -->|"标准 Agent 协议"| N3
  N3 -->|"使用适配器"| N6
```

选型先看后端形态，再看状态归谁。已有 AI SDK 就用它的 Runtime；已有 Redux 或 Zustand 就保留应用所有权；标准 Agent 协议优先用适配器，不要自己重写事件映射。

```mermaid
flowchart TD
  accTitle: 根据后端形态选择运行时
  A{后端形态}:::entry -->|AI SDK| B[AI SDK 运行时]:::core
  A -->|应用存储| C[外部存储]:::core
  A -->|其他后端| E{协议或接口}:::core
  E -->|标准协议| D[协议适配]:::core
  E -->|自研接口| F{双向状态}:::core
  F -->|需要| G[状态流运行时]:::core
  F -->|不需要| H[本地运行时]:::core
```

| 选择条件 | 推荐入口 | 主要代价 |
| --- | --- | --- |
| 已用 AI SDK，需工具与线程 | `useChatRuntime` | 两套消息模型之间多一层转换 |
| 消息已在应用 store | `useExternalStoreRuntime` | 每个动作都要实现回调，快照 ID 要稳定 |
| 后端是 A2A、AG-UI、LangGraph 等 | 对应协议适配器 | 协议能力差异由适配器映射，需核对未支持分支 |
| 自有 REST，Runtime 可持有消息 | `useLocalRuntime` | 跨设备持久化要另接历史适配器 |
| 自研 Agent 有完整状态和命令 | `useAssistantTransportRuntime` | 要设计 converter、命令校验和状态快照 |

### 排障路径

```mermaid
flowchart TD
  accTitle: 排障如何定位边界
  N0["症状"]
  N1["状态没读对"]
  N2["动作发重了"]
  N3["流没结束"]
  N4["命令没送达"]
  N5["检查对应边界"]
  N0 -->|"定位状态读取"| N1
  N0 -->|"定位重复动作"| N2
  N0 -->|"定位流结束"| N3
  N0 -->|"定位命令送达"| N4
  N1 -->|"检查状态读取边界"| N5
  N2 -->|"检查重复动作边界"| N5
  N3 -->|"检查流结束边界"| N5
  N4 -->|"检查命令送达边界"| N5
```

排障先定位症状属于“状态没读对”“动作发重了”“流没结束”“命令没送达”哪一类，再检查对应边界，不要先改超时或放宽解码。

```mermaid
flowchart TD
  accTitle: 按可观察症状定位边界
  A([异常现象]):::entry --> B{症状}:::core
  B -->|界面不更新| C[查 selector 依赖]:::warn
  B -->|工具跑两次| D[查 tracker 开关]:::danger
  B -->|流提前结束| E[查结束标记]:::warn
  B -->|命令未生效| F[查单飞队列]:::warn
```

| 症状 | 下一步检查 | 常见原因 |
| --- | --- | --- |
| 界面不更新 | 组件是否在 Provider 内；selector 是否读取了正确 scope；自定义 Runtime 是否通知订阅者 | 直接读 `getState()` 没有订阅；selector 读到不可追踪对象；快照未变 |
| 工具执行两次 | 是否同时启用 `unstable_enableToolInvocations` 和应用自有 dispatch | 两套执行路径并存；provider-owned 工具未用 `unstable_isClientToolCall` 排除 |
| 流提前结束 | 是否收到 `[DONE]`；协议是否匹配 `protocol`；是否触发行长或 JSON 深度限制 | strict 模式下缺终止标记；SSE 与 data-stream 选错；异常 chunk 被丢弃 |
| 命令未生效 | 查看 `queued`/`inTransit`、`onError` 是否收到命令、是否已出现状态变化或流正常结束 | 运行中命令留到下一轮；确认后失败不重放；应用未重新入队 |
| 切换线程串数据 | 检查 `scopeId`、线程 ID 和旧请求的取消 | 旧作用域请求晚到；未把远程 ID 写入请求；历史作用域切换未取消旧加载 |

::warning[把 `strict` 调成 `false` 或拉长超时只能掩盖协议缺口，不能修复缺失的终止标记和失效的确认点。]

### 什么时候可以简化

- 只有单会话、无分支、刷新即丢：一个 `useLocalRuntime` 加内存消息足够，不必配置持久化线程列表和历史适配器。
- 只有文本流、没有 Agent 状态：优先 DataStream 或 `useLocalRuntime`，不要为“以后可能用”先写 AssistantTransport converter。
- 工具全部在服务端执行：保留 ExternalStore 的服务端工具路径，不要启用前端 tracker。
- 不需要断线续传：不要配置 `resumeApi` 或 `canResume`，避免留下无法清理的检查点。
- 只有一个后端且 UI 简单：可以直接 Context + 一个消息列表；但仍建议保留“取消时校验写入所有权”和“流必须有终止标记”这两个最小契约。

```mermaid
sequenceDiagram
  accTitle: 取消重发并切换分支后如何收敛
  participant N0 as "UI"
  participant N1 as "旧流"
  participant N2 as "新消息"
  participant N3 as "切换分支"
  participant N4 as "历史"
  participant N5 as "isRunning"
  N0 ->> N1 : 发送消息
  N1 ->> N0 : 首块到达
  N0 ->> N1 : 取消
  N0 ->> N2 : 再发送
  N0 ->> N3 : 切换分支
  N1 ->> N2 : 不得覆盖
  N2 ->> N4 : 仅保留已提交状态
  N0 ->> N5 : 最终收敛为 false
```

::success[一个可执行的验收场景是：发送消息 → 首块到达 → 取消 → 再发送 → 切换分支。预期旧流不覆盖新消息、历史只保留已提交状态、UI 的 `isRunning` 最终收敛为 `false`。]

## 参考来源

### 相关高星 GitHub 仓库

- [vercel/ai](https://github.com/vercel/ai)：AI SDK 的 `useChat`、UI message stream 与 transport 实现，是理解 `useChatRuntime` 请求和流转换的上下游参照。
- [ag-ui-protocol/ag-ui](https://github.com/ag-ui-protocol/ag-ui)：事件驱动的 Agent-User 交互协议，可与 AssistantTransport 的“命令 + 状态快照”模型对照。
- [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph)：有状态 Agent 编排框架，适合对照持久化运行、人工介入和状态图边界。

### 相关深度文章与官方资料

- [AI SDK UI Stream Protocols](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol)：说明 UI message stream 的文本流、数据流和工具调用分块协议。
- [AI SDK UI Transport](https://ai-sdk.dev/docs/ai-sdk-ui/transport)：说明 `useChat` 如何通过 transport 发送消息、自定义请求并接入不同端点。
- [AI Gateway](https://ai-sdk.dev/providers/ai-sdk-providers/ai-gateway)：说明 `creator/model-name` 写法、`AI_GATEWAY_API_KEY` 认证和服务端模型调用方式。
- [React `useSyncExternalStore`](https://react.dev/reference/react/useSyncExternalStore)：解释外部 store 的快照一致性、订阅和缓存要求，是理解 Store 选择器的基础。
- [AG-UI Core Architecture](https://docs.ag-ui.com/concepts/architecture)：说明 Agent 与前端之间的事件流、状态快照和工具调用边界。
