---
slug: ag-ui-protocol-client-pipeline-source-guide
title: AG-UI 源码导读：把 Agent 事件流变成可信的客户端状态
summary: 沿退款审批用例拆解 AG-UI 1.0 的单请求事件流、TypeScript Client 处理管线、块展开、状态归并与中断恢复，并给出可复现的最小接入。
topics:
- agent-ui
- open-source
tags:
- protocol
- streaming
- sdk
- typescript
- state-machine
language: zh
status: published
access: free
published_at: 2026-12-27T05:30:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/ag-ui-protocol/ag-ui
  references:
  - https://deepwiki.com/ag-ui-protocol/ag-ui
  generated_at: 2026-12-27T05:44:26.433Z
---

# AG-UI 源码导读：把 Agent 事件流变成可信的客户端状态

## 核心结论

AG-UI 的定位是“Agent 与用户界面之间的协议与消费管线”，不是一个 Agent 运行时。它把一次交互建模为一次 `RunAgentInput` 请求加一条有序事件流，把文本、工具调用、状态、推理、子 Agent 与人工中断都放进同一个可录制、可验证的交换里。

沿仓库源码读下来，最值得记住的是四条：

- ==一次 POST 只开启它请求的 run，后续输入必须通过下一个 run 的 `messages` 或 `resume` 返回==。协议没有中途向生产端发消息的 side channel。
- 客户端把“未知材料”和“已知字段的错误值”分开处理：`::principle[中间件先看，强制校验后剥离]`，但 `messageId` 为数字这类已知字段错误必须失败。
- 状态由客户端持有，`STATE_SNAPSHOT` 全量替换、`STATE_DELTA` 原子打补丁、`MESSAGES_SNAPSHOT` 按 id 归并；`==threadId 只标识对话，不等于服务端会话==`。
- `RUN_FINISHED` 的 `success`、`interrupt`、`cancelled` 三种 outcome 是应用分支的依据；`::warning[HTTP 200 只表示响应流已建立，不代表 run 成功]`。

最小可复现实现只需要五块：可判别的输入/事件联合、单请求 SSE 或等价有序流、固定顺序的消费管线、消息/状态归并器、待回答中断的覆盖检查。代价是事件模型和管线复杂度；收益是框架、传输与界面解耦，录制一段输入与事件流就能重放可观察行为。

## 背景

本次核对基于 `main` 分支提交 `803a026` 和 `@ag-ui/client` 1.0.8。仓库同时包含规范、TS/Python/.NET SDK、适配器、参考应用与共享夹具；本文只走 **1.0 规范 + TypeScript Client + LangGraph 接入**。

AG-UI 不替代 MCP 或 A2A：**MCP** 解决 Agent 与工具/上下文的连接，**A2A** 解决 Agent 与 Agent 的协作，**AG-UI** 解决 Agent 与用户界面的交互。三者可以同时存在于一个产品中；AG-UI 的特别之处在于，它把“界面已经看到什么”也变成了协议的一部分。

| 协议 | 连接的两端 | 本文中的关系 |
| --- | --- | --- |
| MCP | Agent ↔ 工具与上下文 | 工具可以由 MCP 提供，AG-UI 仍负责把调用与结果同步到界面 |
| A2A | Agent ↔ Agent | 跨 Agent 任务与 AG-UI 的 `parentRunId`、子 Agent 事件是不同层次 |
| AG-UI | Agent ↔ 用户应用 | 本文主线：输入、事件流、状态、工具往返与中断恢复 |

## 深入分析

下面的系统全景先给出组件、边界与用例；核心组件拆解把职责落到源码；运行链路与关键机制再沿同一条用例追踪状态、失败和恢复。

## 系统全景

客服在退款工作台说“给订单 A-1024 做退款预审”。界面要在同一轮看到解释文本和表单草稿增量，再由前端工具打开补单表单；用户补全原因后结果回到 Agent，提交前还要停下来审批。这个用例同时压到流式文本、共享状态、前端工具和中断恢复。

```mermaid
flowchart TD
    accTitle: 退款工作台的端到端组件与依赖
    subgraph APP[应用端 浏览器]
        UI[退款工作台]:::entry
        C[AG-UI 客户端]:::core
        LS[(本地消息与状态)]:::store
    end
    subgraph SRV[服务端]
        E[智能体端点]:::entry
        B[LangGraph 桥接]:::core
        F[LangGraph 引擎]:::core
    end
    subgraph EXT[外部依赖]
        M[模型与工具]:::external
    end
    subgraph SPEC[共享契约]
        P[1.0 事件契约]:::external
    end
    UI --> C
    C --- LS
    C -->|提交运行输入| E
    E --> B
    B --> F
    F --> M
    E -->|有序事件流| C
    P -.约束.-> C
    P -.约束.-> B
```

图中的关键边界是：浏览器持有用户、`messages` 与 `state`；服务端只对一次输入作出事件流响应；`1.0 事件契约`同时约束两端。UI 不直接调用框架，桥接器也不决定用户是否同意工具执行。

| 能力 | 子系统 | 组件与源码入口 | 调用方 | 输入 → 输出 | 状态归属 |
| --- | --- | --- | --- | --- | --- |
| 线协议与生成类型 | 协议契约 | `spec/1.0/schema.json`；`core/src/generated/types.ts` | 所有 SDK、适配器 | JSON 输入/事件 → 判别联合与校验器 | 无 |
| 本地会话与运行编排 | 客户端运行时 | `AbstractAgent`；`client/src/agent/agent.ts` | UI、自定义 Agent | `RunAgentParameters` → `RunAgentResult` | `messages`、`state`、`pendingInterrupts` |
| HTTP 发送与解帧 | 客户端运行时 | `HttpAgent`；`client/src/agent/http.ts`；`transformHttpEventStream`；`client/src/transform/http.ts` | `runAgent` | `RunAgentInput` → `Observable<BaseEvent>` | `AbortController` |
| 事件处理管线 | 客户端运行时 | `runAgent` 的 RxJS `pipe`；`client/src/middleware/`、`enforce/`、`chunks/`、`verify/` | `AbstractAgent` | 原始事件 → 可信事件 | 运行内集合、lane、校验状态 |
| 消息与状态归并 | 客户端运行时 | `defaultApplyEvents`；`client/src/apply/default.ts` | 处理管线、订阅者 | 可信事件 → `AgentStateMutation` | 客户端 `messages`/`state` |
| 框架桥接与传输 | 生产端桥接 | `add_langgraph_fastapi_endpoint`；`lg/python/ag_ui_langgraph/endpoint.py`；`LangGraphAgent`；`lg/python/ag_ui_langgraph/agent.py` | HTTP 请求 | `RunAgentInput` → SSE 事件流 | 线程检查点由 LangGraph 部署决定 |
| 一致性验证 | 规范与测试 | `spec/1.0/conformance/streams/`；`client/src/**/__tests__` | CI、维护者 | 共享流夹具 → 行为判定 | 无 |

为控制表格宽度，路径以仓库根为基准，`core`、`client`、`lg` 分别代指 `sdks/typescript/packages/core`、`sdks/typescript/packages/client`、`integrations/langgraph`。

把传输和管线合并，自定义 WebSocket/in-process Agent 就无法复用校验与归并；把协议和服务端会话合并，录制交换就无法独立重放；把桥接和端点合并，一个适配器就要同时处理鉴权、HTTP 与业务事件。变化频率不同，是这三层分开的直接原因。

**设计与实践**

- 核心设计：协议只规定“可观察的交换”，不规定生产端内部存储；消费端管线负责把任意生产端的事件变成应用可消费的事件。
- 不变量：每个 run 有开始事件和终态；没有终态的流不是成功；所有后续输入跨 run 返回；客户端是消息、状态和待回答中断的权威持有者。
- 可迁移：把“协议/传输/运行时”拆成三层，适用于多框架、多端接入；代价是事件模型与管线复杂度。若只有一个框架、一个端，进程内回调或普通 JSON 更简单；至少保留判别联合、有序异步流、显式终态和错误路径。验证时发送一个未知事件和一个已知字段错误，确认前者不抵达订阅者、后者被拒绝。

## 核心组件逐一拆解

下面按“契约 → 客户端运行时 → 生产端桥接”三个子系统展开。每个组件都回答三个问题：它替谁解决了什么，输入与输出在哪里跨边界，失败时由谁接手；每个子系统末尾再把组件之间的分工收束成可迁移的工程原则。

### 子系统一：协议契约层

协议契约层由 `spec/1.0/schema.json` 与 `core` 生成代码组成。Schema 是语言无关的单一事实源，生成 TS 类型、Zod 校验器以及 Python/.NET 模型；TS 主入口不导出 Zod，校验器放在 `@ag-ui/core/schemas`。

#### 组件：Schema 与生成类型

它的职责是把“线上传什么”固定下来，而不是规定“收到之后怎么处理”。当前 schema 定义了 31 个事件类型，并以 `type` 作为判别字段；输入侧则是唯一的 `RunAgentInput`。

| 用法 | 触发条件 | 调用入口 | 可观察结果 |
| --- | --- | --- | --- |
| 编译期约束 | 生产者构造输入、消费者编写切换逻辑 | `RunAgentInput`、`BaseEvent`、`EventType` | 字段名或事件类型不匹配时在构建期失败 |
| 运行期校验 | 解析 wire 事件或出站输入 | `EventSchema.parse`、`RunAgentInputSchema.parse` | 合法则返回结构化值，已知字段非法则抛错 |
| 跨语言生成 | 修改 `spec/1.0/schema.json` | `pnpm --filter @ag-ui/spec generate` | 各语言类型与校验器同步更新 |

```mermaid
classDiagram
    accTitle: 协议契约如何连接输入、事件与中断
    class RunAgentInput {
        +string threadId
        +string runId
        +Message[] messages
        +Tool[] tools
        +unknown state
        +ResumeEntry[] resume
    }
    class Message
    class ResumeEntry {
        +string interruptId
        +string status
        +unknown payload
    }
    class BaseEvent {
        +string type
    }
    class TextMessageChunkEvent
    class StateDeltaEvent
    class RunFinishedEvent
    class Interrupt {
        +string id
        +string reason
    }
    RunAgentInput "1" o-- "*" Message : messages
    RunAgentInput "1" o-- "*" ResumeEntry : resume
    BaseEvent <|-- TextMessageChunkEvent
    BaseEvent <|-- StateDeltaEvent
    BaseEvent <|-- RunFinishedEvent
    RunFinishedEvent "1" o-- "*" Interrupt : outcome
```

左边的 `RunAgentInput` 与右边的 `BaseEvent` 是两条方向相反的主线：输入携带完整历史、工具声明、状态和恢复条目，事件携带一次 run 的可观察变化。`TextMessageChunkEvent`、`StateDeltaEvent` 与 `RunFinishedEvent` 都继承同一个 `BaseEvent`，因此消费端可以先按 `type` 分派，再进入各自的字段校验。图中把 `RunFinishedEvent` 指向 `Interrupt`，是因为中断结果挂在 `outcome.interrupts` 上，而不是另起一种终态事件。

```ts
// 节选：字段与类型取自 core/src/generated/types.ts，注释为讲解补充
export type RunAgentInput = {
  threadId: string;
  runId: string;
  protocolVersion?: string;
  state?: State;              // 运行起始状态；缺省按空对象处理
  messages: Message[];        // 完整历史，不是上一轮的增量
  tools: Tool[];              // 应用声明可执行的前端工具
  context: Context[];         // 要注入模型上下文的描述与值
  forwardedProps?: any;       // 协议不理解、原样透传的应用数据
  resume?: ResumeEntry[];     // 回答上一轮中断，开启恢复 run
};
```

`messages` 要求生产端把完整历史当作本次输入，协议没有服务端已记住上一轮的假设；`tools`/`context` 在 wire 上可缺省，TS 会补成数组；`state` 可为 `null`、`0`、`false`，不能用真值判断提交。

生成代码把对象设为 **loose object**：解析器保留未知属性，让位于其上的兼容中间件仍能看见未来版本或旧版本字段；真正决定“保留还是剥离”的是后面的 enforcement 阶段。这也解释了为什么类型正确不等于协议正确：类型在编译期被擦除，字段约束、未知字段和顺序关系都要靠运行时管线检查。

**设计与实践（组件）**

- 核心设计：用一份 schema 同时生成类型与校验器，避免手写类型和线上 schema 漂移；把校验器放在独立子路径，保持类型入口的零运行时代价。
- 不变量：已知字段的类型与值域不能由消费者“修复”；未知属性不能在第一层解析时就被拒绝。否则旧消费者要么误杀新协议，要么永远看不到兼容层能翻译的材料。
- 可迁移：多语言协议先写一份 schema，再生成类型与校验器；条件是有多个消费者/生产者；代价是代码生成与版本管理。若只有单语言，手写类型更直接；至少保留判别联合和显式可选字段。测试可验证：缺 `messages` 的输入被拒，带额外属性的合法事件仍能进入下一层。

**设计与实践（子系统）**

契约层解决结构一致性，不解决顺序、状态归属或业务授权。类型与校验器分离让浏览器按需加载 Zod，但也带来边界：协议文档记录 Python 与 .NET 当前没有与 TS 相同的 enforcement 剥离阶段，跨语言接入不能假设“能解析”就会过滤未知字段。

- 可迁移：把“类型定义”和“运行时强制”拆成两个入口，适用于有浏览器体积约束的多语言 SDK；代价是调用方必须知道校验器在哪一层执行。更简单的替代是把校验绑定在解析器内部，但那会让中间件失去翻译机会。最小契约是“解析不丢未知信息，强制发生在协议边界之后”；测试用一个带未来字段的已知事件，确认解析器保留它、enforcement 再决定是否剥离。

### 子系统二：客户端运行时

客户端运行时由四个组件组成：`AbstractAgent` 管生命周期，`HttpAgent` 管输入与事件流，处理管线管可信性，`defaultApplyEvents` 管归并。四者共享同一状态所有权：`messages`、`state` 与 `pendingInterrupts` 都在客户端。

#### 组件：AbstractAgent

`AbstractAgent` 是客户端的编排器：它持有消息、状态、订阅者与中间件，提供 `runAgent` 作为公开入口，并把最底层的 `run(input)` 留给具体 transport。它不解析 SSE，也不翻译 LangGraph 事件；这些分别由 `HttpAgent` 和适配器负责。

| 用法 | 触发条件 | 调用入口 | 输入与输出 |
| --- | --- | --- | --- |
| 界面发起一次运行 | 用户提交、点击工具确认 | `runAgent(parameters, subscriber)` | 参数补全为 `RunAgentInput`，返回本次新增消息与结果 |
| 自定义传输 | WebSocket、进程内 Agent、测试桩 | 继承 `AbstractAgent` 实现 `run` | 仍复用中间件、管线与归并 |
| 嵌入框架适配器 | 应用直接持有 `LangGraphAgent` | `LangGraphAgent.run` 或 `runAgent` | 事件流与本地状态可被上层代码消费 |

```mermaid
classDiagram
    accTitle: 客户端类层次与运行管线依赖
    class AbstractAgent {
        <<abstract>>
        +Message[] messages
        +State state
        +Interrupt[] pendingInterrupts
        +run(input) Observable~BaseEvent~
        +runAgent(parameters, subscriber) Promise~RunAgentResult~
        +use(middlewares)
    }
    class HttpAgent {
        +string url
        +run(input) Observable~BaseEvent~
        #requestInit(input) RequestInit
    }
    class LangGraphAgent {
        +string graphId
        +run(input) Observable~BaseEvent~
        +prepareStream(input, streamMode)
    }
    class Middleware {
        <<abstract>>
        +run(input, next) Observable~BaseEvent~
        #runNext(input, next)
    }
    class CompatibilityBoundary {
        +run(input, next)
    }
    class AgentSubscriber {
        <<interface>>
        +onTextMessageContentEvent()
        +onRunFinishedEvent()
        +onStateChanged()
    }
    class LangGraphClient {
        +threads.getState()
        +runs.stream()
    }
    AbstractAgent <|-- HttpAgent
    AbstractAgent <|-- LangGraphAgent
    Middleware <|-- CompatibilityBoundary
    AbstractAgent o-- Middleware : middlewares
    AbstractAgent o-- AgentSubscriber : subscribers
    LangGraphAgent --> LangGraphClient : 框架依赖
```

图中 `HttpAgent` 与 `LangGraphAgent` 都继承 `AbstractAgent`，原因不是它们职责相同，而是它们都向更上层提供同一个 `run(input)` 事件流契约：前者消费 HTTP，后者消费 LangGraph 原生流并翻译成协议事件。`Middleware` 通过 `use()` 组合到编排器上，`AgentSubscriber` 通过 `subscribe()` 组合；两条关系都是运行时数组，不是类型层面的固定管道。`run(input)` 的返回类型保证“按事件流消费”，但事件序列是否合法、消息是否闭合，类型系统不检查，留给 `verifyEvents`。

`runAgent` 的顺序尤其重要：先在 `onInitialize` 里检查恢复覆盖并允许订阅者修改输入，再构建中间件链，最后才把事件流交给 enforcement、展开与验证。下面这段代码把“中间件先看、强制校验后看”的顺序固定在了实现里。

```ts
// 节选：client/src/agent/agent.ts 中的 runAgent 管线，注释为讲解补充
const pipeline = pipe(
  () => {
    // 兼容边界放在最内层，先于其他中间件看到原始 wire 形状
    const chainedAgent = [...this.middlewares, new CompatibilityBoundary()].reduceRight(
      (nextAgent, middleware) => ({
        run: (i: RunAgentInput) => middleware.run(i, nextAgent),
        get messages() { return nextAgent.messages; },
        get state() { return nextAgent.state; },
      }) as AbstractAgent,
      this,
    );
    return chainedAgent.run(input);
  },
  // 先把块当事件校验，再展开；展开后才有完整的开始/内容/结束配对
  enforceEvents(this.debugLogger, { maxEntries: this.maxEnforcedEntries }),
  transformChunks(this.debugLogger),
  verifyEvents(this.debugLogger),
  (source$) => source$.pipe(takeUntil(this.activeRunDetach$!)),
  (source$) => this.applyBeforeSourceError(input, source$, subscribers),
  catchError((error) => this.onError(input, error, subscribers)),
  // 省略 onFinalize 与 activeRun 清理；resolveActiveRunCompletion 在上文创建
  finalize(() => {
    this.isRunning = false;
    resolveActiveRunCompletion?.();
  }),
);
await lastValueFrom(pipeline(of(null)));
```

```mermaid
flowchart TD
  accTitle: 初始化覆盖检查与源错误处置
  N0["onInitialize"]
  N1["覆盖检查"]
  N2["网络发送"]
  N3["缺项拒绝"]
  N4["流中断"]
  N5["源错误处理"]
  N6["归并已到达事件"]
  N7["onRunFailed"]
  N0 -->|"发送前检查覆盖"| N1
  N1 -->|"覆盖通过"| N2
  N1 -->|"缺项直接拒绝"| N3
  N2 -->|"流中断"| N4
  N4 -->|"触发处理"| N5
  N5 -->|"先归并"| N6
  N6 -->|"再抛源错误并交给"| N7
```

`onInitialize` 在网络发送前检查覆盖；缺项会直接拒绝。`applyBeforeSourceError` 先归并已到达事件再抛源错误，因此部分文本不会因流中断被回滚；错误最终交给 `onRunFailed`。

**设计与实践（组件）**

- 核心设计：把“运行编排”与“具体 transport”分开；`runAgent` 是主要的生命周期入口，`run` 是主要的传输扩展点。
- 不变量：`onInitialize` 必须先于网络发送；事件必须先应用再抛源错误；`finalize` 必须恢复 `isRunning`、清理正在运行的信号；订阅者不能把未知事件带进应用状态。
- 可迁移：把数据所有权和副作用执行放在 orchestrator，把 I/O 放到可替换 transport；适用于需要多传输或多测试桩的系统；代价是回调与生命周期状态更多。若只做一个端到端调用，可直接用函数封装；至少保留“发送前校验、已收事件先提交、出错后可清理”三点。测试可用一个在 `onInitialize` 抛出覆盖错误的子类，断言 `fetch` 没有被调用。

#### 组件：HttpAgent 与传输解帧

`HttpAgent` 把 `RunAgentInput` 序列化为 JSON POST，接收响应体，并按 `Content-Type` 选择 SSE 或 protobuf 解码器。它不决定事件是否合法，也不归并消息；入站解析只检查“这是一帧、带字符串 type”。

| 用法 | 触发条件 | 实现入口 | 结果 |
| --- | --- | --- | --- |
| 标准 HTTP 运行 | 默认配置 | `HttpAgent.run` → `runHttpRequest` | POST JSON，按 SSE 解帧为事件流 |
| 二进制运行 | 响应类型为 `application/vnd.ag-ui.event+proto` | `transformHttpEventStream` | 按大端长度前缀解码 protobuf 帧 |
| 取消运行 | 用户离开页面或调用 `abortRun` | `AbortController` | 终止 fetch/reader，并释放上游订阅 |

```mermaid
flowchart TD
    accTitle: HttpAgent 如何把一次运行请求变成事件流
    A([run 被订阅]):::entry --> B[校验并发送]:::core
    B --> C{响应成功}:::core
    C -->|否| X[失败并中止]:::danger
    C -->|是| D{内容类型}:::core
    D -->|SSE| E[按 SSE 解帧]:::core
    D -->|二进制| F[按二进制解帧]:::core
    E --> G[/BaseEvent 流/]:::store
    F --> G
```

出站方向先做 `enforceOutgoingInput`：未知属性被剥离并告警，已知字段非法则在字节离开进程前失败。随后请求以 `POST` 发出；响应非 2xx 会进入错误状态，而不是伪造 `RUN_ERROR` 事件。流成功建立后，`transformHttpEventStream` 在收到响应头时选定解析器，之后把每一帧交给 `eventSubject`；该阶段不验证完整 schema，因为兼容中间件需要先看到未知或已废弃的形状。

```ts
// 节选：client/src/agent/http.ts 的 requestInit 与 run，注释为讲解补充
protected requestInit(input: RunAgentInput): RequestInit {
  return {
    method: "POST",
    headers: {
      ...this.headers,
      "Content-Type": "application/json",
      Accept: "text/event-stream", // 默认只声明 SSE
    },
    body: JSON.stringify(sanitizeOutgoingInput(input)),
    signal: this.abortController.signal,
    redirect: "manual", // 不跟随重定向，避免把输入和鉴权头带到另一地址
  };
}

run(input: RunAgentInput): Observable<BaseEvent> {
  const httpEvents = runHttpRequest(async () => {
    return await fetchWithoutRedirects(
      (url, init) => this.fetch(url, init),
      this.url,
      this.requestInit(enforceOutgoingInput(input, { maxEntries: this.maxEnforcedEntries })),
      { fetchHonorsManualRedirect: this.fetchHonorsManualRedirect },
    );
  });
  return transformHttpEventStream(httpEvents, this.debugLogger);
}
```

这里有一个容易忽略的协商边界：

- TS 解码器能识别 protobuf，但默认 `requestInit` 的 `Accept` 只写 `text/event-stream`；要主动协商二进制，需要覆写 `requestInit` 加入 `application/vnd.ag-ui.event+proto`。
- Python `EventEncoder` 当前始终输出 SSE，`accept` 参数不改变编码；跨语言部署不能只凭媒体类型常量判断端点是否会输出二进制。
- `::warning[HTTP 200 只说明流已建立，不能推断 run 成功]`，终态仍以 `RUN_FINISHED` 或 `RUN_ERROR` 为准。

**设计与实践（组件）**

- 核心设计：transport 只负责“帧如何过线”，语义校验集中在共享管线；响应流可以在头到达后动态选择解析器，且错误时主动取消 reader。
- 不变量：出站先校验再发送；非 2xx 不是事件流；不跟随携带凭据的跨地址重定向；解码器不为不完整 JSON 对象伪造事件。
- 可迁移：把协议解码与协议校验分层，适用于 SSE、WebSocket、gRPC 等多绑定；代价是要维护“解码不校验”的边界，调用方必须知道后面还有 enforcement。若只有一种可信传输，可省掉独立解码层；至少保留“错误响应走错误通道、200 后仍看终态、取消时释放 reader”。测试可用一个 200 但无终态的响应，确认应用不会把它误判为成功。

#### 组件：处理管线

处理管线承担的是“把不可信事件变成应用可消费事件”。它不是一组可任意排序的函数，而是一条有方向依赖的链：兼容边界要先看到旧形状，中间件要在 unknown 被剥离前翻译，强制校验要先于块展开把格式错误的块拒绝，结构验证要在展开后检查开闭配对。

| 路径 | 入口 | 管线顺序 | 结果 |
| --- | --- | --- | --- |
| 普通运行 | `AbstractAgent.runAgent` | 兼容边界/中间件 → enforce → 展开 → verify | 进入归并器的可信事件 |
| 连接模式 | `AbstractAgent.connectAgent` | 边界算子 → enforce → 展开 → verify | 没有中间件链，边界仍生效 |
| 出站输入 | `HttpAgent.run` | `enforceOutgoingInput` → 序列化 → POST | 剥未知字段、拒绝已知字段错误 |

```mermaid
flowchart TD
    accTitle: 客户端处理管线的固定顺序
    A([解帧事件]):::entry --> B[兼容边界]:::core
    B --> C[中间件链]:::core
    C --> D[强制校验]:::core
    D -->|未知事件| X[丢弃并告警]:::warn
    D -->|通过| E[块展开]:::core
    E --> F[结构验证]:::core
    F --> G([可信事件]):::ok
```

图中的 `D` 不是“只做删除”：它对已知事件调用 `stripUnknown` 剥离未描述属性，再让 Zod 校验已知字段；未知事件整条丢弃，已知字段非法则直接抛出。`E` 只处理已知形状的 chunk，把它们变成 `START`、`CONTENT`、`END` 或 `ARGS`；`F` 的检查之所以必须发生在 `E` 之后，是因为“消息是否闭合、工具调用是否配对”只有在块被展开后才存在。`::success[块在验证前展开，未闭合消息会在 RUN_FINISHED 之前被拦截]`。

链式中间件内部的 `runNext` 会提前展开 chunk，以便每个中间件收到完整事件；展开合成的 `START/CONTENT` 只带已知字段，chunk 上未来协议的未知属性会在此丢失。规范顺序仍是先 enforcement、后展开，这条窄化已被文档明确记录。

```ts
// 节选：client/src/verify/verify.ts 的 RUN_FINISHED 校验，注释为讲解补充
case EventType.RUN_FINISHED: {
  if (activeMessages.size > 0) {
    return throwError(() => new AGUIError(
      `Cannot send 'RUN_FINISHED' while text messages are still active: ${Array.from(activeMessages).join(", ")}`,
    ));
  }
  if (activeToolCalls.size > 0) {
    return throwError(() => new AGUIError(
      `Cannot send 'RUN_FINISHED' while tool calls are still active: ${Array.from(activeToolCalls).join(", ")}`,
    ));
  }
  if (activeSubagents.size > 0) {
    return throwError(() => new AGUIError(
      `Cannot send 'RUN_FINISHED' while subagents are still active: ${Array.from(activeSubagents).join(", ")}`,
    ));
  }
  runFinished = true;
  return of(event);
}
```

`verifyEvents` 是**顺序状态机**，不是第二次 schema 校验：它用 active 集合记录打开的消息、工具、步骤、推理与子 Agent，在终态到来时逐个检查是否闭合；未闭合的消息会在到达订阅者前失败。

**设计与实践（组件）**

- 核心设计：把“兼容翻译、业务观察/改写、协议强制、结构验证”拆成不同阶段，并让顺序成为协议契约的一部分。
- 不变量：中间件必须看到未剥离材料；enforcement 必须看到中间件之后仍未被处理的东西；验证必须看到展开后的事件；任何一条生产事件的路径都不能绕过这四步。
- 可迁移：为多版本协议建立“先翻译、再校验”的双层边界，适用于跨版本消费端；代价是中间件必须能处理 chunk 和展开后事件的两种形态。若只有一个版本，可把中间件与校验合并；至少保留“未知不致命、已知错误致命、展开后再验证配对”。测试可同时注入未知事件和已知字段错误，断言前者被丢弃、后者在订阅者之前失败。

#### 组件：状态归并器

`defaultApplyEvents` 把可信事件变成对 `messages` 与 `state` 的提交。它是客户端状态的所有权实现：文本和工具调用按 id 拼接，工具结果落成 `ToolMessage`，状态快照替换、补丁原子更新，消息快照按 id 合并，run 终态记录结果与待回答中断。

| 事件族 | 输入 | 写入位置 | 失败行为 |
| --- | --- | --- | --- |
| 文本/工具/推理 | `*_START`、`*_CONTENT`、`*_ARGS`、`*_END` | 当前消息或工具调用 | 无匹配 id 时告警或报错 |
| 状态 | `STATE_SNAPSHOT`、`STATE_DELTA` | `agent.state` | 补丁不能应用时告警并保留旧值 |
| 消息快照 | `MESSAGES_SNAPSHOT` | `agent.messages` | 保留客户端独有的活动/推理消息，再按 id 合并 |
| 生命周期 | `RUN_FINISHED`、`RUN_ERROR` | 结果、`pendingInterrupts` | 事件驱动分支，不把失败伪装成成功 |

```mermaid
flowchart TD
    accTitle: 状态归并器如何提交消息与状态
    A([可信事件]):::entry --> B[运行订阅者钩子]:::core
    B --> C{阻止传播}:::warn
    C -->|是| D[跳过默认提交]:::warn
    C -->|否| E{事件族}:::core
    E -->|状态| F[(快照或补丁)]:::store
    E -->|消息| G[(增量或归并)]:::store
    E -->|生命周期| H[记录结果与中断]:::core
```

归并器先给订阅者一次改写或阻止传播的机会；只有没有 `stopPropagation` 时，事件本身才会写入状态。这个顺序让订阅者可以“先观察再决定是否让事件生效”，也意味着订阅者做的状态修改会覆盖事件默认结果。状态与消息都先复制再提交，避免调用方持有的 event 对象和 `agent.state` 共享引用。

```ts
// 节选：client/src/apply/default.ts 的 STATE_SNAPSHOT 分支，注释为讲解补充
case EventType.STATE_SNAPSHOT: {
  const snapshotEvent = event as StateSnapshotEvent;
  const mutation = await runSubscribersWithMutation(
    subscribers, messages, state,
    (subscriber, messages, state) =>
      subscriber.onStateSnapshotEvent?.({ event: snapshotEvent, messages, state, agent, input }),
  );
  applyMutation(mutation);

  if (mutation.stopPropagation !== true) {
    const { snapshot } = snapshotEvent;
    // 复制后替换；快照是整体替换，不是合并
    state = structuredClone_(snapshot);
    applyMutation({ state });
  }
  return emitUpdates();
}
```

快照的难点是假值：`null`、`0`、`false`、`""` 都是合法 `State`，提交只能按“键存在”判断。`STATE_DELTA` 失败保留旧值并告警，等下一快照；`MESSAGES_SNAPSHOT` 还要按 id 合并并保留客户端独有消息。

**设计与实践（组件）**

- 核心设计：订阅者先于提交获得修改点；快照替换与补丁修改分开；消息快照做按 id 的归并，而不是整体覆盖。
- 不变量：`state` 的假值仍是有效替换；失败的 patch 不能留下半应用结果；事件对象不能被写回成调用方的引用；`stopPropagation` 必须能阻止默认提交。
- 可迁移：为事件驱动 UI 建立单一 reducer 与显式 mutation 通道，适用于流式状态同步；代价是 reducer 需要处理快照、增量、订阅者改写三种来源。若状态很小，可只支持快照；至少保留“深拷贝提交、按 id 合并、失败不提交”。测试可发送一个 `STATE_SNAPSHOT` 将状态置为 `null`，再断言 UI 收到的是替换而不是保留旧值。

**设计与实践（子系统）**

四个组件的分工是：编排器决定“何时运行、谁能介入”，传输决定“字节如何进来”，管线决定“什么值得相信”，归并器决定“如何提交到 UI 状态”。它们共同保证客户端始终持有唯一一份可渲染状态，生产端可以无状态地重复接收完整历史。

系统层面的取舍是**把复杂性留在客户端，把生产端入口做薄**。代价是消费端要承担重试、资源上限与版本兼容：大 `state` 不计入 `maxEntries`，长线程的复制成本仍高；SSE 断流后没有 `Last-Event-ID`，只能用新 run 重放。

### 子系统三：生产端桥接

生产端由 HTTP 端点与框架桥接组成。端点把一次 POST 变成 SSE 响应，桥接把 LangGraph 原生流翻译成协议事件，并处理线程状态与暂停恢复。仓库里有两种形态：Python FastAPI 包住编译好的图，TS `LangGraphAgent` 适配远程 LangGraph SDK；协议相同，运行位置不同。

#### 组件：LangGraph 桥接与端点

它的职责边界是“翻译 + 编排一次图运行”，不是重新实现协议语义。工具权限、用户同意、业务幂等仍属于应用与图节点；桥接只负责把框架的原生事件映射为文本、工具、状态、步骤、子 Agent 与终态，并把框架抛出的错误放进 `RUN_ERROR`。

| 形态 | 入口 | 运行位置 | 线程状态与传输 |
| --- | --- | --- | --- |
| Python FastAPI | `add_langgraph_fastapi_endpoint` | 服务端进程 | 由图绑定；检查点由 LangGraph 配置决定 |
| TypeScript SDK 适配器 | `LangGraphAgent.run` | 调用方进程或运行时 | `threads.getState` / `runs.stream` 访问 LangGraph |

```mermaid
flowchart TD
    accTitle: 生产端桥接如何把图运行翻译成协议事件
    A([POST 运行输入]):::entry --> B[端点克隆代理]:::core
    B --> C[读取线程状态]:::store
    C --> D{中断且未恢复}:::core
    D -->|是| E[结束为中断结果]:::warn
    D -->|否| F[调用图流]:::external
    F --> G[翻译原生事件]:::core
    G --> H([编码事件流]):::ok
```

图中的 `B` 是一次请求隔离运行态：端点为每个请求 `clone()` 一个代理，避免并发的 `active_run`、取消标记或工具中间状态互相污染。`C` 与 `D` 是桥接器特有的分支，不是协议规定：桥接器若知道线程正处于中断状态，且这次输入没有 `resume`，就不能假装成功，而要结束为中断结果。`F` 之后的翻译把 LangGraph 的消息、状态增量、步骤、推理和子 Agent 事件映射到协议事件；`H` 只负责按选定 binding 编码。

```python
# 节选：integrations/langgraph/python/ag_ui_langgraph/endpoint.py
@app.post(path, **kwargs)
async def langgraph_agent_endpoint(input_data: RunAgentInput, request: Request):
    # 每个请求克隆代理，隔离 active_run、取消标记等运行态
    request_agent = agent.clone()
    encoder = EventEncoder(accept=request.headers.get("accept"))
    events = request_agent.run(input_data)

    async def event_generator():
        async for event in events:
            yield encoder.encode(event)

    # 当前 Python 编码器只产出 SSE；accept 不改变编码格式
    return StreamingResponse(event_generator(), media_type=encoder.get_content_type())
```

```python
# 节选：.../agent.py 的 run 异常分支，省略 forwarded_props 归一化与子 Agent 拆分
try:
    async for event in self._handle_stream_events(input):
        if event is not None:
            started = started or event.type == EventType.RUN_STARTED
            terminal = terminal or event.type in (EventType.RUN_ERROR, EventType.RUN_FINISHED)
            yield event
except Exception as exc:
    if terminal:
        raise
    # 流已经打开但还没开始：先补 RUN_STARTED，再报告 RUN_ERROR
    if not started:
        yield _run_started_event(thread_id=input.thread_id, run_id=input.run_id)
    yield RunErrorEvent(type=EventType.RUN_ERROR, message=str(exc) or type(exc).__name__)
```

生产端失败分两类：流打开但尚未终止时的异常必须转成 `RUN_ERROR`，且不跟 `RUN_FINISHED`；连 `RUN_STARTED` 都没发时先补开始事件。运行前输入校验失败则走 HTTP 错误，流不会建立。

**设计与实践（组件）**

- 核心设计：端点只做请求隔离与编码，桥接只做框架事件翻译；线程检查点是框架部署的可选能力，不是 AG-UI 协议要求。
- 不变量：每个请求有独立代理状态；流已打开且尚未终止时的失败必须变成 `RUN_ERROR` 而不是断 TCP；有挂起中断且没有恢复时不能报告成功；有恢复时不能重复执行已经完成的工作。
- 可迁移：把“框架适配器”和“传输端点”分开，适用于同一框架需要服务端与进程内两种形态的产品；代价是要在两处保持同一套事件语义。若只做本地原型，可把桥接直接放在端点里；至少保留请求级隔离、错误内流化、恢复分支可识别。测试可让图在 `RUN_STARTED` 后抛错，断言客户端收到 `RUN_ERROR` 且没有 `RUN_FINISHED`。

**设计与实践（子系统）**

端点负责请求隔离与编码，桥接负责框架翻译，检查点交给 LangGraph。代价是语言与部署差异：Python 编码器只出 SSE，TS 客户端默认只声明 SSE，protobuf 需要具体的协商与端点实现。

迁移时不要照搬“某个适配器的内部状态机”。更稳的做法是保留三个接口：输入接收、事件翻译、恢复判定；把检查点、并发控制和模型供应商留在可替换的实现后面。测试应同时覆盖“无中断正常结束”“有中断无恢复”“带完整 resume 恢复”“图在流中抛错”四条路径。

## 核心运行链路

下面沿用退款工作台这条用例，把同一组组件放进四条真实链路：普通文本/状态流、前端工具往返、人工审批恢复，以及失败路径。时序图里的箭头都对应前面出现过的调用或事件；同步等待与流式返回分开标注，状态提交点落在客户端归并器。

### 成功路径：文本、状态与终态

```mermaid
flowchart TD
  accTitle: 普通运行如何有序完成
  N0["输入"]
  N1["拒绝"]
  N2["RUN_STARTED"]
  N3["run"]
  N4["消息与状态"]
  N5["终态"]
  N0 -->|"不接受则拒绝"| N1
  N0 -->|"接受后到达"| N2
  N2 -->|"建立 run 后受顺序约束"| N3
  N3 -->|"逐步更新"| N4
  N4 -->|"终态收口"| N5
```

普通运行的核心不是“收到一段文本”，而是“在一条有序流里先建立 run，再逐步更新消息与状态，最后以终态收口”。`RUN_STARTED` 之前输入已被拒绝或接受；`RUN_STARTED` 之后，所有事件都受顺序规则约束。

```mermaid
sequenceDiagram
    accTitle: 一次成功运行如何从请求走到界面
    participant UI as 工作台
    participant C as 客户端
    participant E as 智能体端点
    participant B as LangGraph 桥接
    participant G as LangGraph 图
    UI->>C: runAgent
    C->>E: POST RunAgentInput
    E->>B: run input
    B->>G: stream input
    B-->>C: RUN_STARTED
    G-->>B: 原生事件流
    B-->>C: 文本与状态事件
    C->>C: 校验并归并
    C-->>UI: 更新消息与状态
    B-->>C: RUN_FINISHED
    C-->>UI: RunAgentResult
```

图中的 `C->>C` 是状态提交点：每个事件先经过 enforcement、展开与验证，再被归并器写入 `messages` 或 `state`；订阅者在提交前后收到回调。`B-->>C: RUN_FINISHED` 不是“HTTP 响应的结束”那么简单，它要同时满足消息、工具调用、步骤和子 Agent 都已闭合。`runAgent` 的最后一步是把本次新增消息筛选出来返回给调用方。

```ts
// 简化示意：client/src/agent/agent.ts 的订阅与结果收集
const agent = new HttpAgent({ url: "http://localhost:8000/" });
agent.subscribe({
  onTextMessageContentEvent: ({ event }) => append(event.delta),
  onStateChanged: ({ state }) => renderDraft(state),
  onRunFinishedEvent: ({ outcome }) => {
    if (outcome === "success") markComplete();
  },
});
const result = await agent.runAgent({ tools: [] });
// result.newMessages 只包含本次 run 新增的消息
```

`onStateChanged` 拿到的是已提交状态，适合驱动渲染；`onTextMessageContentEvent` 拿到的是增量，适合追加。`onRunFinishedEvent` 的参数里还带 `pendingToolCallIds`，说明“成功不等于没有待办”。

### 前端工具：跨 run 的结果回传

```mermaid
sequenceDiagram
  accTitle: 前端工具结果如何跨运行回传
  participant N0 as "生产端"
  participant N1 as "应用"
  participant N2 as "工具"
  participant N3 as "ToolMessage"
  participant N4 as "下一个 run 的 messages"
  N0 ->> N1 : 发出调用和参数
  N1 ->> N2 : 执行工具
  N2 ->> N1 : 返回工具结果
  N1 ->> N3 : 封装为 ToolMessage
  N3 ->> N4 : 进入 messages
  N0 ->> N4 : toolCallId 连接两次运行
```

前端工具是协议里最容易被误当成“工具调用就在同一 run 返回”的地方。事实相反：生产端发出调用和参数，应用执行工具，结果以 `ToolMessage` 进入下一个 run 的 `messages`。同一条 `toolCallId` 把两次运行连起来。

```mermaid
sequenceDiagram
    accTitle: 前端工具如何跨两个 run 往返
    participant U as 工作台
    participant C as 客户端
    participant A as 智能体
    participant T as 前端工具
    U->>C: runAgent 带 tools
    C->>A: POST RunAgentInput
    A-->>C: TOOL_CALL_START
    A-->>C: TOOL_CALL_ARGS 增量
    A-->>C: TOOL_CALL_END
    A-->>C: RUN_FINISHED 成功
    C->>U: 完成通知与待处理调用
    U->>T: 校验并执行
    alt 执行成功
        T-->>U: 返回结果
    else 失败或拒绝
        T-->>U: 返回错误
    end
    U->>C: 追加 ToolMessage
    C->>A: 下一个 run
    A-->>C: 继续生成
```

图中的 `TOOL_CALL_END` 只证明参数文本结束，不证明参数 JSON 合法，更不证明调用被批准；`::warning[TOOL_CALL_END 之后仍要按工具 schema 校验参数并决定是否执行]`。应用可以在 run 结束前就拿到完整参数，但协议把“是否继续”留给应用；如果决定继续，就必须为每个未回答调用补一条 `ToolMessage`，失败也要用 `error` 字段回答，不能留下悬空调用。`RUN_FINISHED` 的 `pendingToolCallIds` 是生产端给出的待办提示；缺失时消费者要从流中推导出“开始过但没有收到 `TOOL_CALL_RESULT`”的调用。

```ts
// 简化示意：只在 TOOL_CALL_END 之后使用参数，并把结果放进下一轮
const FRONTEND_TOOLS = [{ name: "open_refund_form", description: "打开退款表单" }];
const result = await agent.runAgent({ tools: FRONTEND_TOOLS });
const answered = new Set(
  result.newMessages
    .filter((message) => message.role === "tool")
    .map((message) => message.toolCallId),
);
for (const message of result.newMessages) {
  if (message.role !== "assistant") continue;
  for (const call of message.toolCalls ?? []) {
    if (answered.has(call.id)) continue; // 同 run 已由 Agent 回答的调用不重复执行
    // 参数是 JSON 字符串；解析后仍需按工具声明的 schema 校验
    try {
      const args = JSON.parse(call.function.arguments);
      const value = await executeTool(call.function.name, args);
      agent.addMessage({
        id: crypto.randomUUID(), role: "tool",
        toolCallId: call.id, content: JSON.stringify(value),
      });
    } catch (error) {
      // 失败也必须回答，否则下一轮会留下悬空的 toolCallId
      agent.addMessage({
        id: crypto.randomUUID(), role: "tool",
        toolCallId: call.id, content: "工具执行失败", error: String(error),
      });
    }
  }
}
await agent.runAgent({ tools: FRONTEND_TOOLS });
```

这段代码故意把执行放在 `runAgent` 返回之后，而不是 `TOOL_CALL_ARGS` 回调里：在参数流尚未结束时读取，拿到的是前缀，不是可解析的 JSON。第二个 `runAgent` 携带更新后的历史，生产端不需要在上一轮偷偷保留一个“等待工具结果”的连接。

### 中断与恢复：同一 thread 的第二个 run

中断不是“工具等待”，而是生产端明确结束一个 run，并声明它在等待外部输入。消费端保存 `RUN_FINISHED` 携带的 `Interrupt[]`，用户回答后，用同一个 `threadId`、新的 `runId` 和 `resume[]` 开启恢复 run。

```mermaid
sequenceDiagram
    accTitle: 中断如何结束一个 run 并由下一个 run 恢复
    participant U as 工作台
    participant C as 客户端
    participant A as 智能体
    U->>C: runAgent 发起运行
    C->>A: POST RunAgentInput
    A-->>C: RUN_STARTED
    A-->>C: 工具调用与参数
    A-->>C: RUN_FINISHED 中断结果
    C->>U: 展示待回答中断
    U->>U: 用户批准或取消
    U->>C: buildResumeArray
    C->>C: 校验覆盖与过期
    alt 覆盖完整且未过期
        C->>A: 新 run 带 resume
        A-->>C: RUN_STARTED
        A-->>C: 继续执行并结束
    else 缺项或过期仍回答
        C-->>U: 发送前拒绝
    end
```

图中的覆盖检查发生在客户端：它持有上一轮关闭事件里的中断列表，能在发送前知道 `resume` 是否漏项。协议明确说生产端不需要记住上一轮中断，也可以无状态；因此“覆盖完整性”不能指望服务端兜底。`::warning[过期中断只能用 cancelled 越过，不能再用 resolved 回答]`，否则线程会被一条永远无法回答的中断卡住。

```ts
// 简化示意：client/src/interrupts 的 buildResumeArray 与 runAgent
const pending = agent.pendingInterrupts;
const responses = Object.fromEntries(
  pending.map((i) => [i.id, { status: "resolved" as const, payload: { approved: true } }]),
);
const resume = buildResumeArray(pending, responses);
await agent.runAgent({ resume }); // 缺项先在这里或 onInitialize 被拒绝
```

`buildResumeArray` 既检查漏答，也检查未知 id；它把“每个打开的中断都必须有明确回答或明确放弃”变成调用方必须通过的入口。`runAgent` 的 `onInitialize` 还会再检查一次过期与覆盖，因此即使调用方绕过了 helper，错误也会在网络发送前出现。

### 失败路径：运行前拒绝、流内错误与截断

失败要按“流是否已经建立”和“谁观察到了失败”分开处理。运行前的畸形输入走 HTTP 错误；流已建立后的执行失败走 `RUN_ERROR`；既没有 `RUN_FINISHED` 也没有 `RUN_ERROR` 的结束，是应用必须自己判定的截断。

```mermaid
sequenceDiagram
    accTitle: 三类失败各自由谁报告与恢复
    participant U as 工作台
    participant C as 客户端
    participant E as 智能体端点
    U->>C: runAgent
    C->>E: POST RunAgentInput
    alt 运行前被拒
        E-->>C: HTTP 错误响应
        C-->>U: runAgent 拒绝
    else 流已建立
        E-->>C: RUN_STARTED
        alt 执行失败
            E-->>C: RUN_ERROR
            C->>U: onRunErrorEvent
        else 连接静默中断
            C-->>U: Promise 正常返回
            U->>U: 未见终态，标记截断
        end
    end
    U->>C: 新建 run 重试
    C->>E: POST 新 RunAgentInput
```

图中的第一条错误分支发生在 `RUN_STARTED` 之前，端点返回非 2xx，`runHttpRequest` 把它变成带状态码的错误，`runAgent` 的 Promise 被拒绝。第二条分支是在 200 响应内收到 `RUN_ERROR`，客户端把它交给 `onRunErrorEvent`，但不会自动把它变成异常；所以应用要记录终态，而不能只看 Promise 是否 resolve。第三条分支没有终态事件，协议称其为 truncated run；`transformChunks` 在源完成时只清理 lane，不再合成 `END`，因此应用必须自己记录“是否见到过终态”。

```ts
// 简化示意：用终态变量区分成功、流内错误与截断
let terminal = "truncated";
try {
  await agent.runAgent({}, {
    onRunFinishedEvent: ({ outcome }) => { terminal = outcome; },
    onRunErrorEvent: () => { terminal = "error"; },
  });
  if (terminal === "truncated") {
    // 流完成但没有 RUN_FINISHED 或 RUN_ERROR，不能当作成功
    showRetry();
  }
} catch (error) {
  // HTTP 错误、出站校验或管线校验失败：run 没有被正常接受
  showFailure(error);
}
```

```mermaid
flowchart TD
  accTitle: 不同失败如何恢复
  N0["HTTP 错误"]
  N1["流内 RUN_ERROR"]
  N2["截断"]
  N3["修输入或鉴权"]
  N4["修生产端或模型调用"]
  N5["新 runId 重放完整历史"]
  N0 -->|"修复"| N3
  N1 -->|"修复"| N4
  N2 -->|"重放"| N5
```

恢复策略也随之不同：HTTP 错误通常要修输入或鉴权；流内 `RUN_ERROR` 要修生产端或模型调用；截断需要新 `runId` 并重放调用方保留的完整历史，因为 HTTP + SSE 绑定不使用 `Last-Event-ID`，断掉的流不能在中途续上。`::warning[重放时不能把半截工具调用当作已完成，也不能编造一个成功终态]`。

## 关键机制与设计取舍

前面按组件和场景拆开了实现；这一节只保留四个决定系统行为的机制：宽容读取与严格写入、块展开与 lane 归并、状态快照/补丁、以及中断覆盖与过期。每个机制都先回答“这张图在解释什么”，再给源码，最后区分源码事实与设计推断。

### 机制：宽容读取与严格写入

读图目标：确认未知事件、未知字段与已知字段错误分别在哪一步被处理，以及为什么中间件必须早于 enforcement。

```mermaid
flowchart TD
    accTitle: 未知材料与错误已知值为何走不同路径
    A([收到事件]):::entry --> B[兼容边界与中间件]:::core
    B --> C{类型已知}:::core
    C -->|否| D[丢弃并告警]:::warn
    C -->|是| E[剥离未知字段]:::core
    E --> F{已知字段合法}:::warn
    F -->|否| X[拒绝本次运行]:::danger
    F -->|是| G([交给应用]):::ok
```

这张图的关键不在两个结果，而在两者的先后：事件先经过兼容边界与中间件，再由 enforcement 判断“类型是否认识”；认识的事件还要先剥离 schema 未描述的属性，最后才校验已知字段。未知事件被丢弃、未知字段被剥离，属于版本演进；已知字段类型或值域错误被拒绝，属于生产者缺陷。`::warning[不能把已知字段错误“修复”成默认值，否则同一缺陷在裸事件里致命、在 chunk 里隐形]`。

```ts
// 节选：client/src/enforce/enforce.ts 的 enforceEvents，注释为讲解补充
return source$.pipe(
  mergeMap((event) => {
    if (!isRecognizedEvent(event)) {
      warnDeviation(`Dropping unrecognised event '${String(event.type)}'...`);
      return EMPTY; // 中间件没有翻译的未知事件到此为止
    }
    const schema = EVENT_SCHEMA_BY_TYPE.get(event.type);
    if (schema === undefined) throw new Error(`No validator for '${String(event.type)}'`);

    const { value, stripped } = stripUnknown(event, schema, { maxEntries });
    for (const path of stripped) warnDeviation(`Removed unrecognised material at '${path}'...`);
    // 已知字段仍由 schema.parse 判定；不合法就抛错，绝不在这里补默认值
    return of(schema.parse(value) as BaseEvent);
  }),
);
```

- 源码事实：`enforceEvents` 在中间件之后、展开之前；`stripUnknown` 只删未描述属性与不可识别联合成员，已知字段由 `schema.parse` 判定；出站输入同规则。
- 设计推断：把“未来新增”与“今天写错”分开，让旧消费者跨版本生存，同时暴露生产者 bug；代价是单靠解析器做不到，Python/.NET 目前也缺少同等阶段。

### 机制：块展开与多 lane 归并

读图目标：确认一个没有显式 `START/END` 的 chunk 如何被补成完整事件，以及并发子 Agent 为什么需要按 lane 隔离。

```mermaid
flowchart TD
    accTitle: Chunk 如何被补成事件并按 lane 归属
    A([收到 Chunk]):::entry --> B{带标识}:::core
    B -->|是| C{标识已打开}:::core
    C -->|是| D[校验开头与后续]:::core
    C -->|否| E[在新 lane 开启]:::core
    B -->|否| F{唯一可续写}:::warn
    F -->|是| G[核对一致再续写]:::core
    F -->|否| X[判为歧义或错误]:::danger
```

chunk 是同一事件族的紧凑拼写：首块必须带足 `messageId` 或 `toolCallId/toolCallName`，后续块可以省略标识。消费者要补出 `START`、`CONTENT/ARGS`，并在流被其他事件截断时补 `END`。图中“带标识”看起来最确定，但标识也可能与已经打开的 lane 冲突；无标识的续块则更危险：它可能属于父 Agent，也可能属于某个并发子 Agent。`::principle[身份字段只能与开头陈述一致]`，重复 `role`、`toolName` 或归属标签时必须核对，而不是覆盖。

```ts
// 简化示意：client/src/chunks/transform.ts 的 resolveLane，省略类型与闭包上下文
const resolveLane = (kind, entityId, tag, chunkType, entityKind) => {
  if (entityId !== undefined) {
    const holder = laneHolding(kind, entityId);
    if (holder) {
      // 同一个 id 只能属于一个 lane；归属冲突要在展开前抓住
      if (tag !== undefined && tag !== holder.owner) {
        throw new Error(`Cannot continue ${entityKind} '${entityId}'...`);
      }
      return holder.owner;
    }
    return tag; // 新流落在它自己的 tag 所指的 lane
  }
  if (tag !== undefined) return tag;
  const parentPending = lanes.get(undefined);
  if (parentPending?.kind === kind) return undefined; // 无标识优先续父 lane
  const candidates = [...lanes.entries()].filter(([, p]) => p.kind === kind);
  if (candidates.length === 1) return candidates[0][0];
  if (candidates.length > 1) throw new Error(`Ambiguous ${chunkType}...`);
  return undefined;
};
```

- 源码事实：`transformChunks` 用 `Map<string | undefined, PendingStream>` 给父 Agent 与每个 `subagentRunId` 开 lane；显式事件只关闭本 lane，`RUN_FINISHED`/`RUN_ERROR`/`MESSAGES_SNAPSHOT` 关闭全部；`metadata` 与 `rawEvent` 会带到合成事件。
- 设计推断：把 chunk 当作“可延迟判定的简写”，生产者可少缓冲，验证器只面对一种形状；代价是展开器必须自己检查身份，因为冲突字段可能不会被合成事件携带。

### 机制：快照、补丁与失败重同步

读图目标：确认状态基线在哪里建立、补丁失败后客户端保留什么，以及生产端如何恢复一致性。

```mermaid
sequenceDiagram
    accTitle: 状态基线如何被快照替换与补丁修正
    participant P as 生产端
    participant C as 客户端
    participant U as 界面
    Note over C: 基线来自输入 state 或上次快照
    P->>C: STATE_SNAPSHOT
    C->>C: 全量替换基线
    C-->>U: onStateChanged
    P->>C: STATE_DELTA
    C->>C: 原子应用补丁
    alt 补丁不可应用
        C->>C: 告警并保留旧值
    end
    C-->>U: onStateChanged
    P->>C: 后来的 STATE_SNAPSHOT
    C->>C: 重新建立基线
    C-->>U: onStateChanged
```

状态是一个可以整体替换、也可以用 RFC 6902 补丁修正的 JSON 值。`STATE_DELTA` 的基线是客户端当前值：一次 run 开始时来自 `RunAgentInput.state`，此后是本次 run 的 snapshot 与 delta 叠加后的结果；生产端不能在一个客户端没有基线的值上发 delta。补丁必须原子应用：任何一步失败都不能留下部分应用的状态。`::warning[补丁失败后客户端可能与生产端分叉，后续快照必须能够重新建立基线]`。

```ts
// 节选：client/src/apply/default.ts 的 STATE_DELTA 分支，注释为讲解补充
case EventType.STATE_DELTA: {
  const { delta } = event as StateDeltaEvent;
  const mutation = await runSubscribersWithMutation(
    subscribers, messages, state,
    (subscriber, messages, state) =>
      subscriber.onStateDeltaEvent?.({ event: event as StateDeltaEvent, messages, state, agent, input }),
  );
  applyMutation(mutation);

  if (mutation.stopPropagation !== true) {
    try {
      // patch 值与 state 都要复制：避免事件对象与 UI 状态共享引用
      state = applyPatchWithinCopyBudget(state, structuredClone_(delta), copyBudget);
      applyMutation({ state });
    } catch (error) {
      // 补丁失败：只告警，不提交半成品；等下一个快照重新同步
      console.warn(`Failed to apply state patch: ${String(error)}`);
    }
  }
  return emitUpdates();
}
```

- 源码事实：补丁使用 run 共享的复制预算，失败时捕获异常并保留旧 `state`；快照无条件替换，且按字段存在性提交，而非真值判断。
- 设计推断：这是“可用性优先”的失败策略，一次补丁失败不必杀死 run，但分叉必须可见并给生产端重同步入口；强一致业务应在 action 前重新确认，不能假设每个 delta 都成功。

### 机制：中断覆盖与过期边界

读图目标：确认一个待回答中断何时可以继续、何时只能放弃，以及消费者为什么必须在发送前做覆盖检查。

```mermaid
stateDiagram-v2
    accTitle: 待回答中断的生命周期
    [*] --> 待回答: 收到中断
    待回答 --> 已解决: 提交解决
    待回答 --> 已放弃: 提交放弃
    待回答 --> 已过期: 到期
    待回答 --> 待回答: 缺项拒绝
    已过期 --> 已放弃: 取消
    已过期 --> 已过期: 回答被拒
    已解决 --> [*]
    已放弃 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待回答 | `RUN_FINISHED` 带 `outcome.type=interrupt` | 该 interrupt 必须被回答或明确放弃；缺项不是放弃 | 提交 `resolved` 或 `cancelled` |
| 已解决 | 当前 run 的 `resume` 含 `status=resolved` | 生产端收到回答并可继续；该中断不再等待 | 进入下一个 run |
| 已放弃 | 当前 run 的 `resume` 含 `status=cancelled` | 业务上视为放弃，线程可以继续 | 进入下一个 run |
| 已过期 | 当前时间达到或超过 `expiresAt` | 不能再回答；回答会被客户端拒绝 | 只能提交 `cancelled` 越过 |

```ts
// 节选：client/src/agent/agent.ts 的 onInitialize 覆盖检查，注释为讲解补充
if (runInputs.has(input) && this.pendingInterrupts.length > 0) {
  const resumeIds = new Set((input.resume ?? []).map((r) => r.interruptId));
  const uncovered = this.pendingInterrupts
    .map((i) => i.id)
    .filter((id) => !resumeIds.has(id));
  if (uncovered.length > 0) {
    throw new AGUIError(`Thread has ${uncovered.length} pending interrupt(s) not addressed...`);
  }
  for (const i of this.pendingInterrupts) {
    if (!isInterruptExpired(i)) continue;
    const entry = (input.resume ?? []).find((r) => r.interruptId === i.id);
    // 过期只禁止“回答”，不禁止“取消”；否则线程会被永久卡住
    if (entry?.status !== "cancelled") {
      throw new AGUIError(`Interrupt ${i.id} expired at ${i.expiresAt}...`);
    }
  }
}
```

- 源码事实：覆盖与过期检查在 `onInitialize`、网络发送之前执行；过期由客户端读取 `expiresAt`；`buildResumeArray` 在构造阶段拒绝缺项与未知 id。
- 设计推断：把回答完整性放在消费者，是因为消费者持有最近的关闭事件，生产端可以完全无状态，恢复 run 也不必依赖服务端会话；代价是客户端必须保存或重建 `pendingInterrupts`。

## 实践建议与设计启示

### 最小接入：先跑通一个 run

最小系统只需要两个文件：一个把 `RunAgentInput` 变成 SSE 的 Python 端点，一个用 `HttpAgent` 消费事件的 TS 客户端。先不要接模型、状态和中断；把“POST 输入、`RUN_STARTED`、文本增量、`RUN_FINISHED`”跑通。

```mermaid
flowchart TD
    accTitle: 最小接入需要哪些文件与调用
    subgraph PY[Python 服务]
        S[server.py]:::entry --> R[FastAPI 路由]:::core
        R --> E[EventEncoder]:::core
    end
    subgraph TS[TS 客户端]
        C[client.ts]:::entry --> H[HttpAgent]:::core
    end
    H -->|运行与事件| R
```

服务端只需要负责“一请求一事件流”，客户端只需要负责“一条流进归并器”。`HttpAgent` 默认发送 `Accept: text/event-stream`；下面的服务端也以 `application/json` 接收输入、以 SSE 返回。样例省略了鉴权、持久化和错误处理，但保留了协议必需的三件事：开始事件、文本开闭、终态。

```python
# server.py：最小 SSE 端点，节选并改写自仓库 README
from uuid import uuid4
from fastapi import FastAPI, Request
from fastapi.responses import StreamingResponse
from ag_ui.core import (
    PROTOCOL_VERSION, RunAgentInput, RunStartedEvent, RunFinishedEvent,
    TextMessageStartEvent, TextMessageContentEvent, TextMessageEndEvent,
)
from ag_ui.encoder import EventEncoder

app = FastAPI()

@app.post("/")
async def run_agent(input_data: RunAgentInput, request: Request):
    encoder = EventEncoder(accept=request.headers.get("accept"))

    async def events():
        yield encoder.encode(RunStartedEvent(
            thread_id=input_data.thread_id,
            run_id=input_data.run_id,
            protocol_version=PROTOCOL_VERSION,
        ))
        message_id = str(uuid4())
        yield encoder.encode(TextMessageStartEvent(message_id=message_id, role="assistant"))
        for piece in ["已", "收到", "预审请求"]:
            yield encoder.encode(TextMessageContentEvent(message_id=message_id, delta=piece))
        yield encoder.encode(TextMessageEndEvent(message_id=message_id))
        yield encoder.encode(RunFinishedEvent(
            thread_id=input_data.thread_id, run_id=input_data.run_id,
        ))

    return StreamingResponse(events(), media_type=encoder.get_content_type())
```

```ts
// client.ts：最小消费端
import { HttpAgent } from "@ag-ui/client";

const agent = new HttpAgent({ url: "http://localhost:8000/" });
agent.addMessage({
  id: crypto.randomUUID(),
  role: "user",
  content: "给订单 A-1024 做退款预审",
});

const result = await agent.runAgent({}, {
  onTextMessageContentEvent: ({ event }) => process.stdout.write(event.delta),
  onRunErrorEvent: ({ event }) => console.error("run error", event.message),
});
console.log("\n新增消息数：", result.newMessages.length);
```

服务端安装 `ag-ui-protocol fastapi uvicorn`，客户端安装 `@ag-ui/client zod tsx`；分别用 `uvicorn server:app --port 8000` 与 `npx tsx client.ts` 启动。

**设计与实践（接入）**

- 核心设计：先用最小端点验证 transport 与终态，再逐步加状态、工具、中断；不要一开始就把模型、数据库和前端框架全接上。
- 不变量：`RUN_STARTED` 之后才发文本事件；文本必须有 `START` 与 `END`；`RUN_FINISHED` 前不能留下打开的消息；服务端要 flush SSE，而不是等整个响应结束再发。
- 可迁移：把最小接入做成“一个端点 + 一个客户端 + 一段固定脚本”，适用于先验证协议再接业务的团队；代价是没有持久化与错误恢复。若只验证 UI 渲染，可返回一条固定的文本流；至少保留开始、事件、终态三个边界。测试可检查响应 `Content-Type` 与首尾事件类型。

### 部署边界：谁拥有线程状态

最小部署把浏览器、应用服务与 LangGraph 图放在不同的进程或主机上。浏览器只持有 `HttpAgent` 与本地 UI 状态；应用服务运行 FastAPI 端点和桥接；图的检查点存储由 LangGraph 配置决定；模型供应商在外部网络。

```mermaid
flowchart TD
    accTitle: 最小部署的进程与数据边界
    subgraph BR[浏览器]
        U[工作台]:::entry --> C[HttpAgent]:::core
    end
    subgraph SV[应用服务进程]
        A[FastAPI 端点]:::entry --> B[LangGraph 桥接]:::core
        B --> G[LangGraph 图]:::core
        G --> S[(检查点存储)]:::store
    end
    M[模型供应商]:::external
    C -->|输入与事件| A
    G --> M
```

图中的检查点存储不是 AG-UI 的协议组件，而是桥接器使用的框架能力；采用远程 LangGraph 平台时，图与检查点会移到平台侧，应用服务只保留端点与桥接。`threadId` 是应用与图之间的关联键，不是内存会话的句柄；每次 run 的 `messages` 与 `state` 仍然要随输入送达。部署时需确保反向代理不缓冲 SSE 响应，否则首个事件会被延迟到连接结束；具体代理配置取决于网关实现，材料未说明仓库提供了哪一种部署模板。

**设计与实践（部署）**

- 核心设计：把无状态的协议端点与有状态的检查点分开；端点可以横向扩展，线程状态由框架存储承担。
- 不变量：浏览器不能假设服务端已经记住上一轮；端点不能把请求级运行态放到全局；检查点存储不可用时，恢复 run 不能伪装成普通 run。
- 可迁移：把“协议接入”与“框架部署”拆成两个故障域，适用于需要水平扩展的 Agent 服务；代价是检查点与消息历史可能存在两份状态，需要明确谁是权威。若单实例原型，可把图与检查点放在同一进程；至少保留 `threadId` 关联和显式的恢复分支。测试可重启应用服务后再发起 resume，确认线程仍可继续。

### 选型：先判断是否需要事件协议

不是所有 Agent 接入都需要 AG-UI。判断顺序应该从交互形态出发，而不是从“是否用了 Agent”出发：如果一次请求返回一个 JSON 就够，普通 HTTP 更简单；只有需要边生成边展示、工具调用、共享状态或人工中断时，事件协议才开始回本。

```mermaid
flowchart TD
    accTitle: 什么时候值得引入 AG-UI
    A([Agent 要接入应用]):::entry --> B{单次响应够用}:::core
    B -->|是| C[普通 HTTP JSON]:::ok
    B -->|否| D{需要流式与工具}:::core
    D -->|否| C
    D -->|是| E{需要共享状态或审批}:::core
    E -->|否| F[基础事件流]:::ok
    E -->|是| G([采用 AG-UI]):::ok
```

如果只需要流式文本，可以只实现 `RUN_STARTED`、`TEXT_MESSAGE_*`、`RUN_FINISHED`，不必一开始支持状态与中断；如果工具是 Agent 内部执行、结果也由 Agent 自己返回，前端工具那套跨 run 往返也可以暂缓。只有当应用要执行工具、持有状态、向用户征求同意或跨轮恢复时，`RunAgentInput` 的完整契约才真正发挥作用。

**设计与实践（选型）**

- 核心设计：按交互能力分级采用协议，而不是把 AG-UI 当成“更高级的 HTTP”。
- 不变量：选了事件流，就必须有终态与顺序规则；选了前端工具，就必须有跨 run 的 `ToolMessage`；选了中断，就必须有覆盖检查。
- 可迁移：给团队一个“最小事件集”与“完整协议集”的两档方案，适用于渐进接入；代价是两档之间需要保持事件语义一致。若产品只有单一同步接口，普通请求/响应更合适；至少保留错误通道和幂等边界。测试可在只实现文本事件的服务端上接完整客户端，确认不会因缺少可选事件而失败。

### 排障：先分传输，再分状态与恢复

排障最容易犯的错，是看到“界面没更新”就直接查模型。事件流问题有明确的层次：先看 HTTP 是否成功，再看首事件与终态，最后才看客户端归并。下面的决策图把传输层症状与下一步检查分开。

```mermaid
flowchart TD
    accTitle: 事件流异常时先查哪一层
    A([流无响应或中断]):::entry --> B{HTTP 状态}:::core
    B -->|非 2xx| C[查输入校验与鉴权]:::warn
    B -->|2xx| D{首个事件}:::core
    D -->|不是开始| E[查 SSE 分帧与编码]:::warn
    D -->|已开始| F{是否收到终态}:::core
    F -->|运行错误| G[查桥接器与模型]:::warn
    F -->|无终态| H[按截断运行处理]:::danger
```

2xx 但首事件不是 `RUN_STARTED`，优先查 SSE 的 `data:` 分帧、代理缓冲与编码器；看到 `RUN_ERROR` 再查桥接器、模型调用或图节点；既无 `RUN_FINISHED` 也无 `RUN_ERROR`，不要在前端补一个成功终态，而应按截断处理并重放完整输入。

状态与恢复的问题更接近业务语义：补丁失败通常伴随告警，下一次快照才是恢复点；恢复被拒通常是因为 `pendingInterrupts` 与 `resume` 列表不一致，或中断已经过期。下面的图把这些症状映射到下一步检查。

```mermaid
flowchart TD
    accTitle: 状态与恢复异常时下一步查什么
    A([状态错乱或恢复被拒]):::entry --> B{可观察现象}:::core
    B -->|状态漂移| C[核对补丁基线与快照]:::warn
    B -->|补丁失败| D[查告警并等待快照]:::warn
    B -->|恢复缺项| E[对照待回答中断列表]:::warn
    B -->|中断过期| F[取消后开启新 run]:::warn
```

**设计与实践（排障）**

- 核心设计：把故障分层为“传输是否成立、事件是否合法、状态是否一致、恢复是否完备”，每层只验证自己的契约。
- 不变量：不要在客户端合成生产端没有发送的终态；不要把补丁失败当作已同步；不要用新的 `runId` 偷偷续上旧中断而跳过覆盖检查。
- 可迁移：为事件协议建立分层诊断脚本，适用于多生产者接入；代价是要保存最近的输入、事件与告警。若只做前端调试，可先记录 SSE 原文与终态；至少保留 HTTP 状态、首事件、终态与补丁告警。测试可人为截断一个流，确认诊断脚本报告 truncated，而不是 success。

### 迁移对照：把协议原则带走

下表把 AG-UI 中最值得迁移的约束压缩成四列。它不要求新系统照搬事件名，但建议保留“边界、顺序、终态、恢复”这四个可验证的契约。

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 未知材料不能杀死旧消费者，已知字段错误必须致命 | 宽容读取、严格写入；中间件先于强制校验 | 事件名、字段名与兼容边界可按新协议重命名；保留“先翻译后剥离”的顺序 | 同时发送未知事件与已知字段错误，断言前者被丢弃、后者被拒绝 |
| chunk 是紧凑拼写，多个子 Agent 可并发流式输出 | 每个流有身份与 lane；后续身份必须与开头一致 | 没有子 Agent 时可省掉 lane，但不能省掉身份一致性与收口 | 并发发送两个流、交错续块，断言不会互相关闭或串消息 |
| 状态可由快照替换，也可由 JSON Patch 增量修改 | 基线明确、补丁原子、失败不提交、快照可重新同步 | 新场景可只支持快照；若保留补丁，需定义失败后的重同步责任方 | 发送不可应用的补丁，断言旧值保留；再发快照，断言恢复 |
| 中断由生产端结束 run，由消费者在下一个 run 回答 | 没有中途 side channel；恢复是显式、可校验的第二请求 | 若审批可以同步等待，可省掉 run 边界；若要异步，必须保存覆盖列表与过期判断 | 漏答与过期后 resolved 在发送前拒绝；未知 id 可按客户端策略拒绝或由生产端忽略 |
| HTTP 200 不是成功，终态决定结果 | 传输完成与业务终态分离；无终态视为截断 | WebSocket/队列也要保留显式终态与截断判定 | 返回 200 后静默断开，断言应用记录 truncated 并重放新 run |

```mermaid
flowchart TD
  accTitle: 协议迁移保留哪些判断
  N0["调用方"]
  N1["完整表达请求"]
  N2["消费端"]
  N3["判断材料可信"]
  N4["失败恢复"]
  N5["恢复权威归属"]
  N0 -->|"检查"| N1
  N2 -->|"判断"| N3
  N4 -->|"明确"| N5
```

迁移时最值得保留的不是 `RunAgentInput` 这个具体结构，而是三条判断：**调用方是否完整表达了这次请求**，**消费端是否知道哪些材料可信**，**失败后谁拥有恢复的权威**。只要这三条清楚，事件名和传输都可以替换。

### 已知边界与复刻顺序

仓库和协议文档已经明确标出了若干边界，照搬实现时要把它们当作设计输入，而不是隐藏的 bug：

| 边界 | 事实 | 影响与建议 |
| --- | --- | --- |
| 跨语言 enforcement | 协议文档指出 Python 与 .NET 当前没有与 TS 相同的剥离阶段 | 不要假设所有 SDK 都自动过滤未知字段；跨语言接入时在应用边界补一层 |
| protobuf 协商 | TS `HttpAgent` 解码器支持 protobuf，默认 `Accept` 只声明 SSE；Python `EventEncoder` 只输出 SSE | 需要二进制时检查端点是否真的协商并编码；不要只凭媒体类型常量判断 |
| SSE 恢复 | HTTP + SSE 绑定明确不使用 `Last-Event-ID`，断流不能中途续上 | 用新 `runId` 重放保留的完整历史；把截断与成功分开 |
| 资源上限 | `maxEnforcedEntries` 覆盖剥离与校验的条目，但 opaque `state` 不计入，线性解析也不计入 | 大状态仍可能带来复制与内存成本；对状态大小单独设限 |
| 工具安全 | 参数是模型生成的文本，协议不校验参数，也不替代用户同意 | 执行前按工具 schema 校验参数、检查权限并取得同意；结果文本不能当协议指令 |
| 中断持有 | 协议不要求生产端记住上一轮中断；覆盖责任在消费者 | 客户端必须持久化或可重建 `pendingInterrupts`，否则崩溃后无法证明完整性 |

按最小可复现版本实现时，建议按以下顺序推进：

1. 定义 `RunAgentInput`、`BaseEvent` 与文本/状态/终态事件，先只实现 `success` 与 `RUN_ERROR`。
2. 实现单请求 SSE，保证 `RUN_STARTED` 在首、`RUN_FINISHED` 或 `RUN_ERROR` 在尾，且每个打开的文本/工具流都先关闭。
3. 在客户端固定管线顺序：兼容边界与中间件、enforcement、块展开、verify；未知事件丢弃，已知字段错误拒绝。
4. 加归并器：文本与工具增量、`STATE_SNAPSHOT`、`STATE_DELTA`、`MESSAGES_SNAPSHOT`，并在提交前处理 `stopPropagation`。
5. 加恢复：保存 `pendingInterrupts`，在发送前检查覆盖与过期；前端工具用下一 run 的 `ToolMessage` 回答。

做到第 5 步，读者已经拥有一个可工作的 AG-UI 简化版：它不包含所有框架适配器，也不包含子 Agent 与推理的全部事件，但保留了决定系统行为的契约和失败边界。剩下的复杂度主要是框架事件翻译与生产部署，而不是协议本身。

## 参考来源

### 相关高星 GitHub 仓库

- [CopilotKit/CopilotKit](https://github.com/CopilotKit/CopilotKit)：AG-UI 的官方前端栈与运行时实现，适合对照“协议如何被 React、运行时和生成式 UI 消费”。
- [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph)：本文桥接器所依赖的状态图运行时，适合理解线程检查点、`interrupt` 与恢复语义。

### 相关深度文章与官方资料

- [AG-UI 1.0 Architecture](https://docs.ag-ui.com/spec/1.0/architecture)：官方架构说明，帮助把应用、客户端、端点、桥接与中间件的职责边界对齐。
- [AG-UI 1.0 Processing Model](https://docs.ag-ui.com/spec/1.0/basic/processing)：解释未知材料、已知字段错误与中间件顺序，是本文“宽容读取、严格写入”机制的直接依据。
- [AG-UI 1.0 Interrupts and Resume](https://docs.ag-ui.com/spec/1.0/basic/patterns/interrupt-resume)：说明中断结果、下一 run 的 `resume` 覆盖责任与过期边界。
- [AG-UI 1.0 HTTP + Server-Sent Events](https://docs.ag-ui.com/spec/1.0/basic/transports/http-sse)：解释单请求事件流、运行前错误、流内 `RUN_ERROR` 与截断语义。
- [LangGraph Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)：从框架侧解释检查点、`interrupt` 调用与 `Command(resume=...)`，用于对照桥接器为什么需要判断“有中断且未恢复”。
