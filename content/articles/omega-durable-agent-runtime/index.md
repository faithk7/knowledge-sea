---
slug: omega-durable-agent-runtime
title: Omega 源码导读：把 Agent 执行做成可恢复的持久运行时
summary: 以订单 7001 的履约与退款为例，拆解 Omega 的单一运行时、工具日志、审批挂起、工作流检查点与流式发布边界，并给出可迁移到自建 Agent 运行时的一组最小契约。
topics:
- agent-orchestration
- open-source
tags:
- architecture
- runtime
- orchestration
- state-machine
- typescript
language: zh
status: published
access: free
published_at: 2026-12-23T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/future-agi/omega
  references:
  - https://deepwiki.com/future-agi/omega
  generated_at: 2026-12-23T13:22:36.107Z
---

## 核心结论

- Omega 最值得读的不是“多 Agent 角色”，而是 **把一次 Agent 执行拆成可持久化的边界**：回合、工具调用、超步、输出发布各有独立的记录与恢复规则。
- 入口很多，主循环只有一个。CLI、SDK、Studio 与 `omega serve` 的运行最终落到 `OmegaApp` 或直接构造的 `OmegaRuntime`，治理能力集中在运行时。
- ==审批决定的是“是否允许执行”，工具日志决定的是“是否已经执行过”==。两件事被刻意放在工具日志的 `started` 写入之前，避免“等人审批”被误记为“已经运行”。
- ==工作流检查点只覆盖超步边界，不是外部副作用的事务==。配送调用中途崩溃，恢复后会重跑未完成节点；跨系统去重仍要靠幂等键或工具日志。
- 流式输出默认可以直播，但输入检查未通过、启用终稿校验或输出级护栏时，事件会先被私有收集；默认入口只发布通过检查的终态，被拒候选会触发撤回。

## 背景：为什么“会调工具”还不够

Omega 是 TypeScript Agent 运行时仓库，版本 `1.8.2`，核对提交 `7a8d395`。仓库同时包含单 Agent 循环、工作流、记忆、MCP 与沙箱。核心用法不是微服务：多数入口在调用方 Node.js 进程内运行，`omega serve` 额外提供独立 HTTP 进程边界。

一次 `runAgent` 可以在一个请求内完成模型调用、工具执行和回答；订单履约却可能要跑几十分钟，等人工审批数小时，并在进程重启后从断点继续。两者共用同一套循环，但后者必须回答三个额外问题：**谁保存状态、崩溃后哪些步骤会重放、外部副作用由谁去重**。

```mermaid
classDiagram
  accTitle: 本文聚焦的主干组成
  class N0["长期运行主干"]
  class N1["OmegaApp"]
  class N2["OmegaRuntime"]
  class N3["工具审批与日志"]
  class N4["AgentWorkflowRunner"]
  class N5["流式发布"]
  class N6["MemoryStore"]
  N1 ..> N0 : 属于主干
  N2 ..> N0 : 属于主干
  N3 ..> N0 : 属于主干
  N4 ..> N0 : 属于主干
  N5 ..> N0 : 属于主干
  N6 ..> N0 : 属于主干
```

本文聚焦支撑长期运行的主干：`OmegaApp`/`OmegaRuntime`、工具审批与日志、`AgentWorkflowRunner`、流式发布和 `MemoryStore`。Society、Harness OS、浏览器操控与连接器目录不逐一展开；外部供应商的实时网络行为和各数据库后端的并发细节未逐一实测，材料未说明。

## 深入分析

以下先拆组件，再追运行链路，最后抽出四项机制。每张图先回答一个具体问题，正文只补图上看不出的因果与边界；源码片段保留真实符号，删节处用“节选”标出。

## 系统全景

### 典型用例：订单 7001 的两条执行路径

订单 7001 需要预留库存、扣款 249 美元、预约配送，再由一个 Agent 写确认语。这条固定流程交给 `AgentWorkflowRunner`：每个超步跑完就生成检查点，配送调用期间进程可以被 kill，重启后从最近的检查点继续。

```mermaid
flowchart TD
  accTitle: 两条路径的工具与状态归属
  N0["客服 Agent"]
  N1["refund_order"]
  N2["OmegaRuntime"]
  N3["审批与策略检查"]
  N4["工作流"]
  N5["图状态"]
  N6["会话与工具回合状态"]
  N7["工具与 Provider"]
  N0 -->|"自主调用"| N1
  N1 -->|"进入工具循环"| N2
  N2 -->|"先审批与策略检查"| N3
  N3 -->|"再写日志并执行"| N2
  N2 -->|"共用工具与 Provider"| N7
  N4 -->|"共用工具与 Provider"| N7
  N4 -->|"持有"| N5
  N2 -->|"持有"| N6
```

同一订单还有另一条路径。客服 Agent 若自主调用 `refund_order`，会进入 `OmegaRuntime` 的工具循环：先审批与策略检查，再写日志并执行。==两条路径共用工具与 Provider，但状态归属不同==：工作流持有图状态，运行时持有会话与工具回合状态。

### 分层组件图

这张图先回答“请求从哪里进来、运行时依赖谁、哪些状态需要宿主接管”。实线表示调用或依赖，未画出的进程边界在部署一节展开。

```mermaid
flowchart TD
  accTitle: Omega 的入口、运行时与状态边界
  subgraph Local[调用方进程]
    S[CLI 与 SDK]:::entry
    APP[应用门面]:::core
    RT1[本地运行时]:::core
  end
  subgraph Serve[HTTP 进程]
    HTTP([HTTP 服务]):::entry
    W[[项目工作器]]:::async
    RT2[服务运行时]:::core
  end
  subgraph State[状态与外部]
    MEM[(记忆与日志)]:::store
    EXT[模型与工具]:::external
  end
  S --> APP
  APP --> RT1
  HTTP --> W
  W --> RT2
  RT1 --> MEM
  RT1 --> EXT
  RT2 --> MEM
  RT2 --> EXT
```

调用方进程内，CLI 与 SDK 经应用门面进入本地运行时；`omega serve` 进程内，HTTP 服务经项目工作器进入服务运行时。两者加载同一套运行时库，但各有进程内状态；记忆、日志、检查点通过接口注入，==默认多在内存，跨进程需宿主显式配置==。

### 组件职责表

| 子系统 | 主要功能 | 调用方 | 输入到输出 | 状态归属 | 源码入口 |
| --- | --- | --- | --- | --- | --- |
| 接入层 | 单 Agent 快捷入口、应用注册、工作流运行、HTTP 服务 | 应用代码、CLI、Studio、HTTP 客户端 | Agent 定义或图定义到运行结果、事件流 | 服务端 run store；SDK 调用默认无持久化 | `packages/core/src/framework.ts`、`packages/agent-server/src/serve/agent-server.ts` |
| 运行时 | 校验 Agent 契约、装配上下文、模型循环、工具调度、追踪 | `OmegaApp`、工作流执行器 | `AgentSpec` 与 `RunInput` 到 `RunOutput` | 本次调用的消息、turn、runId、traceId | `packages/core/src/runtime.ts`、`packages/core/src/contexts.ts` |
| 工具治理 | 参数校验、审批、预授权、日志、执行 | `OmegaRuntime`、工作流工具节点 | `ToolCall` 到 `ToolResult` | 工具日志存储、会话 transcript | `packages/core/src/tools.ts`、`packages/core/src/runtime-tool-journal.ts` |
| 工作流 | 超步调度、并发控制、检查点、暂停与恢复 | `OmegaApp`、CLI、直接构造的 runner | 图与输入到运行结果 | 检查点与运行记录由宿主保存 | `packages/core/src/workflow.ts` |
| 模型与流式 | 生成或流式调用、事件折叠、终稿发布门 | `OmegaRuntime` | `ModelRequest` 到 `ModelResponse` 或流事件 | Provider 网络状态；门控只记录已见事件 | `packages/core/src/types.ts`、`packages/core/src/runtime-stream-hold.ts` |
| 记忆 | 记录写入、租户内检索、上下文包装配 | 运行时、工具、宿主 | 记录或查询到检索结果、`ContextPack` | 由 `MemoryStore` 实现决定 | `packages/memory/src/stores/memory.ts`、`packages/core/src/contexts.ts` |

源码目录与上表组件的对应关系如下，目录只负责组织代码，运行时边界仍由接口和进程决定。

```text
packages/
  core/src/framework.ts              API 装配与快捷入口
  core/src/runtime.ts                主循环、审批与日志治理
  core/src/workflow.ts               超步调度、检查点与恢复
  core/src/runtime-stream-hold.ts    流式发布门
  memory/src/stores/memory.ts        记忆存储与租户过滤
  agent-server/src/serve/agent-server.ts  HTTP 服务边界
```

这些边界不是按目录切的。把审批塞进 `ToolRegistry`，注册表就要持有会话与宿主回调；把检查点塞进 `OmegaRuntime`，普通单 Agent 调用也要承担图状态。==循环、单次工具调用与跨节点边界因此分开验证==。

#### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 薄入口加单一运行时，外部依赖全部走注册表或接口；CLI、SDK 和 HTTP 不各自实现工具循环。 |
| 必须保持的不变量 | `AgentSpec.model` 在 Provider 注册表可解析；工具名在注册表存在；需审批的调用不能绕过审批。 |
| 防止的故障 | 入口行为漂移、同一 Agent 在不同宿主采用不同工具策略、把会话 ID 当成已持久化历史。 |
| 可迁移实践 | 先固定 `run(agent, input, options)` 契约，再把注册表作为构造依赖注入；入口多于一个时适用，代价是多一层装配，单入口可直接调用 SDK。 |
| 最小契约与边界测试 | 集中校验模型、工具、会话身份；同一 Agent 经快捷入口和显式应用各运行一次，核对工具序列与输出一致。 |

## 核心组件逐一拆解

### 接入层：入口与装配

这一层决定调用方怎样把 Agent 定义和输入交给运行时。`runAgent` 适合脚本或单次任务，`createOmega` 适合注册多个 Agent、工作流和会话的应用，`omega serve` 则把项目入口暴露为鉴权后的 HTTP 服务。

```mermaid
flowchart TD
  accTitle: 三种入口如何汇合到运行时
  A([调用来源]):::entry --> B{来源类型}:::core
  B -->|脚本| C[runAgent]:::core
  B -->|应用| D[createOmega]:::core
  B -->|HTTP| E[startAgentServer]:::core
  C --> F[OmegaApp]:::core
  D --> F
  E --> F
  F --> G[OmegaRuntime]:::ok
```

`runAgent` 和 `createOmega` 都在当前 Node 进程内构造 `OmegaApp`，==快捷入口只改变装配，不改变主循环==。`startAgentServer` 是唯一独立 HTTP 入口，读取 `projectPath`、`token` 与 `storePath`，在鉴权后进入 Studio 路由和项目工作器；它不会自动替应用用户做业务级授权。

```ts
// packages/agent-server/src/serve/agent-server.ts，AgentServerOptions（节选）
export interface AgentServerOptions {
  // 项目目录或 omega.studio.json 的路径。
  readonly projectPath: string;
  // 除 /health 等公开路由外要求的 bearer token 或摘要。
  readonly token: string;
  // 持久化运行与事件日志的 SQLite 路径。
  readonly storePath: string;
  readonly host?: string;
  readonly port?: number;
  readonly publicOrigin?: string;
}
```

`projectPath` 决定加载哪个项目，`token` 是服务入口的凭证，`storePath` 决定重启后能读到哪些运行记录；==服务凭证与应用用户身份必须分开==，部署时分别配置。

源码中的 `AgentServerHandle.drain` 用于停止新运行并等待已有工作收尾，`close` 再关闭监听、Studio、存储与工作器。

| 入口 | 触发 | 输入 | 可观察结果 | 失败边界 |
| --- | --- | --- | --- | --- |
| `runAgent` | 单次脚本任务 | Agent 定义、文本或消息、可选 Provider | 返回 `RunOutput` | Provider 不可用、契约不满足 |
| `createOmega` | 注册多个 Agent 或工作流 | 注册表、默认 Agent、运行选项 | `OmegaApp`，可多次调用 | 重复工具名、无效注册项 |
| `startAgentServer` | 启动 HTTP 服务 | 项目路径、token、store 路径 | 监听句柄、run 与 Studio 路由 | 无 token、项目配置无效 |

#### 设计与实践：接入层

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 单 Agent 脚本用快捷入口，多 Agent 应用显式装配；HTTP 服务只做项目装载、鉴权与协议转发。 |
| 必须保持的不变量 | 模型与工具在进入循环前完成解析；服务入口除公开路由外必须携带 token；存储路径可跨重启复用。 |
| 防止的故障 | 入口各自实现业务循环、serve token 泄漏给应用用户、进程内默认存储被误当成生产持久化。 |
| 可迁移实践 | 让脚本入口复用应用装配，只做参数转换；多入口部署时适用，代价是服务配置更多，单脚本无需 HTTP 层。 |
| 最小契约与边界测试 | 入口只负责构造输入与鉴权；用无 token 请求访问受保护路由，预期 401，且不启动运行。 |

#### 设计与实践：接入与装配子系统

| 维度 | 结论 |
| --- | --- |
| 子系统分工 | 快捷入口负责单 Agent 便利构造，`OmegaApp` 负责注册与路由，`startAgentServer` 负责进程边界。 |
| 共同保证 | 同一 Agent 在 CLI、SDK 和 HTTP 下复用同一运行时；客户端身份与宿主凭证不混为一谈。 |
| 设计取舍 | 接入层保持薄，因而 HTTP 特有的超时、鉴权、drain 只在服务层处理；代价是服务行为与库调用并不完全相同。 |
| 可迁移实践 | 将协议适配留在入口，将策略与循环留在运行时；多协议接入时适用，代价是入口需分别测试，单协议可合并。 |
| 最小契约与边界测试 | 业务逻辑不依赖 HTTP 上下文；分别经脚本与 HTTP 调用同一 Agent，预期工具序列一致、鉴权差异只发生在入口。 |

### 子系统一：运行时与工具治理

这一层决定一次模型回合如何变成受治理的工具调用，以及调用中断后留下什么证据。`OmegaApp` 负责装配，`OmegaRuntime` 负责顺序，`ToolRegistry` 负责单次执行，日志存储负责跨调用记忆“已经做过什么”。

#### 组件：OmegaApp 与 OmegaRuntime

```mermaid
flowchart TD
  accTitle: OmegaRuntime.run 的输入与输出
  N0["OmegaRuntime.run"]
  N1["AgentSpec、输入、选项"]
  N2["RunOutput"]
  N3["最终内容与消息记录"]
  N4["工具结果与用量"]
  N5["trace 标识"]
  N1 -->|"传入输入"| N0
  N0 -->|"返回"| N2
  N2 -->|"包含"| N3
  N2 -->|"包含"| N4
  N2 -->|"包含"| N5
```

`OmegaApp` 面向需要注册多个 Agent、会话或工作流的应用；`runAgent` 是它的单 Agent 快捷路径。`OmegaRuntime.run` 接收 `AgentSpec`、输入和每次调用的选项，返回 `RunOutput`，其中包含最终内容、消息记录、工具结果、用量和 trace 标识。

```mermaid
classDiagram
  accTitle: OmegaApp 聚合的运行时依赖
  class OmegaApp {
    +providers ProviderRegistry
    +tools ToolRegistry
    +runtime OmegaRuntime
    +run(input) Promise~RunOutput~
  }
  class OmegaRuntime {
    +run(agent, input, options) Promise~RunOutput~
  }
  class ProviderRegistry
  class ToolRegistry
  class ModelProvider {
    <<interface>>
    +generate(request)
    +stream(request)
  }
  class MemoryStore {
    <<interface>>
    +put(record)
    +search(query)
  }
  OmegaApp *-- ProviderRegistry
  OmegaApp *-- ToolRegistry
  OmegaApp *-- OmegaRuntime
  OmegaRuntime ..> ModelProvider
  OmegaRuntime ..> MemoryStore
```

组合表示生命周期归属：`OmegaApp` 构造并持有注册表和运行时；依赖表示运行时只通过接口调用 Provider 与 `MemoryStore`。`ModelProvider.stream` 可选，是否使用由 `streaming` 决定；`MemoryStore` 的租户语义不由类型保证，要由实现和一致性套件检查。

```ts
// packages/core/src/framework.ts，runAgent（节选，注释为讲解补充）
export async function runAgent(agentLike, input, options = {}) {
  const resolved = "spec" in agentLike ? agentLike : agent(agentLike);
  const { runOptions, providerFromModel, providerDefaults, appOptions } = runAgentOptionParts(options);

  // 只在未注入 providers、且模型是 vendor:model 形式时，才按模型字符串推导 Provider。
  const hasProviders = appOptions.providers !== undefined &&
    (!(Array.isArray(appOptions.providers)) || appOptions.providers.length > 0);
  const built = !hasProviders && resolved.spec.model.includes(":")
    ? providerFromModel !== undefined
      ? providerFromModel(resolved.spec.model)
      : defaultProviderFromModel(resolved.spec.model, providerDefaults)
    : undefined;

  const providers = built !== undefined ? [built] : appOptions.providers;
  const app = createOmega({
    ...appOptions,
    ...(providers !== undefined ? { providers } : {}),
    agents: [resolved],
    defaultAgent: resolved.spec.id
  });
  return runOptions !== undefined ? app.run(input, runOptions) : app.run(input);
}
```

这段代码把快捷入口的自动 Provider 推导限制在“未显式注入且模型名带冒号”的条件内。`createOmega` 不会根据模型字符串自动构造路由 Provider；省略 `providers` 时，注册表只保留内置 echo，生产应用需显式注入真实 Provider。

```mermaid
flowchart TD
  accTitle: 一次 Agent 运行的回合推进
  A([应用提交输入]):::entry --> B{带待处理回合}:::core
  B -->|是| C[恢复工具回合]:::core
  B -->|否| D[装配上下文]:::core
  D --> E[调用模型]:::external
  E --> F{得到最终回答}:::core
  F -->|是| H([返回 RunOutput]):::ok
  F -->|否| G[执行工具循环]:::core
  C --> G
  G --> E
```

`run` 的推进不是“调用一次模型就结束”。==恢复待处理回合时不再请求模型==，而是直接恢复既有工具回合；正常路径先装配上下文，再调用模型。模型没有工具调用时进入最终输出；有工具调用时进入工具循环，工具结果写回消息后再请求模型，直到最终回答或达到回合、调用和预算限制。

失败处理也由这一层统一：Provider 不可用时调用前报错，不静默切换；工具体抛错默认变成模型可读的失败结果，`toolErrors: "raise"` 才抛出原异常；取消后拒绝本次调用。==输入校验失败与审批拒绝仍是失败结果==。

| 用法 | 触发 | 输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 新一轮运行 | `app.run` 或 `runtime.run` | `AgentSpec`、输入、会话身份 | `RunOutput`；模型与工具调用 | 契约、模型或预算错误 |
| 恢复工具回合 | 传入 `pendingToolTurn` | 保存的消息与回执 | 跳过首次模型请求，继续工具循环 | 回合结构无效、参数不匹配 |
| 多 Agent 应用 | 注册多个 Agent / handoff | Agent 表、默认 Agent、输入 | 按路由选择目标 Agent | 目标未知、路由超限 |

#### 设计与实践：OmegaApp 与 OmegaRuntime

| 维度 | 结论 |
| --- | --- |
| 核心设计 | Provider、工具、记忆作为构造依赖；审批、预算、超时和追踪作为调用选项；门面不实现循环。 |
| 必须保持的不变量 | 模型 ID 与 Provider ID 匹配；工具调用先过参数与策略检查；被取消的运行不产生新模型调用。 |
| 防止的故障 | 入口重复实现治理、测试与生产使用不同 Provider 路由、进程退出后仍发起模型请求。 |
| 可迁移实践 | 循环只接受接口，由宿主装配；工具和模型来源会替换时适用，代价是接口与错误分类更多，固定 Provider 的脚本可直接调用。 |
| 最小契约与边界测试 | `run` 返回结果但不私自持久化；Provider 延迟响应时触发取消，预期运行被拒绝且无后续请求。 |

#### 组件：工具治理与持久日志

`ToolRegistry` 负责注册工具、校验 `inputSchema` 并调用工具体；它明确不检查审批，审批由 `OmegaRuntime` 在调用 `execute` 之前完成。运行时在“模型提出调用”和“工具真的执行”之间插入参数校验、审批、预动作授权、日志认领与执行。

```mermaid
classDiagram
  accTitle: 工具注册表与日志存储的协作关系
  class ToolRegistry {
    +register(tool)
    +execute(name, input, context)
  }
  class OmegaRuntime {
    +run(agent, input, options)
  }
  class RuntimeToolJournalSequencer {
    +identify(call)
  }
  class OmegaDurableTaskJournalStore {
    <<interface>>
    +save(record)
    +get(key)
  }
  class InMemoryOmegaDurableTaskJournalStore
  class FileOmegaDurableTaskJournalStore
  OmegaRuntime ..> ToolRegistry
  OmegaRuntime ..> RuntimeToolJournalSequencer
  OmegaRuntime ..> OmegaDurableTaskJournalStore
  OmegaDurableTaskJournalStore <|.. InMemoryOmegaDurableTaskJournalStore
  OmegaDurableTaskJournalStore <|.. FileOmegaDurableTaskJournalStore
```

类型保证调用方拿到 `ToolResult`，不直接面对任意异常；运行时保证输入过 schema、审批有记录、日志有稳定身份。==日志存储接口只约束形状，跨租户重放由运行时检查==。

```mermaid
flowchart TD
  accTitle: 工具调用如何被日志与审批分流
  A([工具调用]):::entry --> B{日志记录}:::core
  B -->|成功| C[返回重放结果]:::ok
  B -->|未决| E[拒绝再次执行]:::danger
  B -->|预执行失败| D[审批与授权]:::core
  B -->|无记录| D
  D --> F[写入开始记录]:::store
  F --> G[[执行工具]]:::async
  G --> H[(写入结果)]:::store
```

这张图的不变量是“日志状态先于执行决策”。==成功记录直接重放，未决记录阻断重跑==；`started` 或不可判定的 `failed` 说明外部效果可能已发生。无记录或可证明未执行的失败才进入审批与认领。

```ts
// packages/core/src/runtime.ts，审批挂起前保存回合（节选并简化，保留顺序与数据形状）
const checkpointPendingToolTurn = async (): Promise<void> => {
  const onPending = options.onToolApprovalPending;
  if (onPending == null) return;
  const pendingCheckpoint = onPending.call(options, {
    index: turn,
    messages: runtimeToolJournalCheckpointMessages(aliasCheckpoint, journalTurn),
    receiptCarry: receiptCarry.snapshot()
  }, context);
  if (pendingCheckpoint !== undefined) {
    await promiseWithAbort(
      Promise.resolve(pendingCheckpoint),
      runSignal,
      () => new Error("Runtime run aborted.")
    );
  }
};
```

这段逻辑解决的是“审批等待跨进程”。`onToolApprovalPending` 拿到完整工具调用回合与 `receiptCarry`，==宿主必须把两者一起持久化==；恢复时传入 `pendingToolTurn` 与 `receiptCarry`，运行时会恢复该回合，而不是让模型重新生成计划。

```mermaid
flowchart TD
  accTitle: 工具失败如何分层处理
  N0["需要审批的调用"]
  N1["无审批处理器"]
  N2["审批处理器"]
  N3["拒绝并回传原因"]
  N4["工具体"]
  N5["挂起并保存回合"]
  N6["返回 ok: false"]
  N0 -->|"未配置处理器"| N1
  N1 -->|"直接拒绝"| N3
  N0 -->|"存在处理器"| N2
  N2 -->|"返回拒绝"| N3
  N2 -->|"批准后执行"| N4
  N2 -->|"处理器抛错"| N5
  N4 -->|"工具体抛错"| N6
```

工具失败按层次处理：无审批处理器时，需要审批的调用直接拒绝；处理器返回拒绝时，工具不执行并回传原因；处理器抛错时保存回合并挂起；工具体抛错默认返回 `ok: false`。::warning[审批处理器抛错会挂起运行，宿主需保存回合]

| 路径 | 触发 | 输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| Agent 工具调用 | 模型返回 `toolCalls` | 工具名、参数、运行上下文 | `ToolResult` 写入 transcript | schema、审批、授权拒绝 |
| 注册表直调 | 应用或节点调用 `execute` | 已注册工具、输入 | 工具返回值；不自动审批 | 输入无效、工具抛错 |
| 工作流工具节点 | `toolStep` 就绪 | 模板参数、工具定义 | 节点输出；可写工具日志 | 节点失败或 `failOnError` |

#### 设计与实践：工具治理与持久日志

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 把“是否允许”和“是否做过”拆开；审批在日志 `started` 之前，执行后再写 `succeeded`。 |
| 必须保持的不变量 | 成功记录按内容寻址身份重放；`started` 未结束不得自动重跑；日志查询绑定任务、租户和运行身份。 |
| 防止的故障 | 审批挂起被记为已执行、重启后重复扣款、不同租户共享幂等键、相同调用被错误去重。 |
| 可迁移实践 | 先落意图再执行，成功与失败都写结果，未决默认阻止重放；副作用不可逆时适用，代价是额外存储写，下游有稳定幂等键时可省略本地日志。 |
| 最小契约与边界测试 | 保留稳定步骤 ID、状态枚举、结果载荷、租户绑定；`started` 后、结果写入前终止进程，恢复应拒绝静默重试。 |

#### 设计与实践：运行时与工具治理

| 维度 | 结论 |
| --- | --- |
| 子系统分工 | `OmegaApp` 装配，`OmegaRuntime` 排序与治理，`ToolRegistry` 单次调用，日志存储跨调用记忆；共享 `RunInput` 身份，不共享持久化责任。 |
| 共同保证 | 工具调用走同一套校验与审批；同一逻辑调用恢复后能识别为同一步；挂起与取消不被记成成功。 |
| 设计取舍 | 入口保持薄，代价是单 Agent 路径也承担策略、日志和审批分支；更简单的“工具内自检 + 调用方重试”无法区分拒绝与已执行。 |
| 可迁移实践 | 把策略判定与执行记录放在同一协调层；工具来自多个团队且含写操作时适用，代价是理解状态机，全为幂等读可直接返回错误。 |
| 最小契约与边界测试 | 审批、执行、日志三个钩子顺序确定；同一回合先成功调用 A、再挂起 B，恢复时 A 重放而不是重跑。 |

### 子系统二：持久编排与输出发布

这一层把“多步图”和“外部可见输出”都视为需要显式边界的状态。工作流解决跨节点的暂停与恢复，流式发布解决“模型已经写出，但还不能给用户看”的时间差。

#### 组件：AgentWorkflowRunner

`AgentWorkflowRunner` 按超步执行图：同一轮中所有就绪节点一起运行，受 `maxConcurrency` 限制；节点成功后写输出、匹配出边、计算下一轮节点，再生成检查点。Agent 节点复用 `OmegaRuntime`，工具节点直接调用已注册工具，不经过 Agent 的审批链。

```mermaid
flowchart TD
  accTitle: 工作流超步与检查点
  A([进入超步]):::entry --> B[并行执行就绪节点]:::core
  C{本轮结果}:::core
  B --> C
  C -->|成功| D[写入检查点]:::store
  C -->|等待| H[返回待恢复状态]:::warn
  C -->|失败| E[写入失败检查点]:::danger
  D --> F{还有就绪节点}:::core
  F -->|是| A
  F -->|否| G([发布运行结果]):::ok
  E --> H
```

检查点记录的不只是“下一步是谁”，还包含已完成节点、已调度节点、匹配边、下一批节点和可序列化的 `state`。`waiting` 和 `failed` 阶段也各有检查点，因此审批等待、节点失败和正常完成都能从最近一次提交继续。`resume` 会先校验图未变化，再恢复已完成节点和步骤输出；==已完成节点不重跑，未完成节点会重跑==。

```ts
// packages/core/src/workflow.ts，AgentWorkflowCheckpoint（节选）
export interface AgentWorkflowCheckpoint {
  readonly id: string;
  readonly phase: "after_superstep" | "waiting" | "failed" | "finished";
  readonly superstep: number;
  readonly createdAt: string;
  readonly completedNodeIds: readonly string[];
  readonly scheduledNodeIds: readonly string[];
  readonly matchedEdgeIds: readonly string[];
  readonly nextNodeIds: readonly string[];
  readonly state: JsonObject;
}
```

`state` 是 JSON 可序列化快照，不是代码。恢复进程必须重新提供兼容的工作流图、Agent、Provider 和工具定义；图中节点或边改变时，`resume` 会因图指纹不匹配而拒绝，防止复用旧检查点绕过新加的审批节点。检查点保存的是执行状态，不包住外部服务的副作用。

工具节点还有一条边界：它调用 `runtime.tools.execute`，不走 Agent 的审批、护栏和 MCP 审批链。文档与源码都要求把 `approvalStep` 放在前面；::warning[工作流工具节点不走 Agent 审批链]，选型不能只看工具定义。

| 场景 | 触发 | 输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 正常超步 | `run` 或 `app.runWorkflow` | 图、订单输入 | 节点输出、检查点、运行结果 | 节点失败，图校验失败 |
| 等待人工 | 到达 `approvalStep` | 审批 ID、待审输入 | `waiting` 状态与检查点 | 无决定、决定被拒、超时 |
| 崩溃恢复 | `resume` | 兼容图与最近检查点 | 跳过已完成节点，继续后续 | 图指纹不匹配、检查点缺失 |

#### 设计与实践：AgentWorkflowRunner

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 以超步为提交单位：节点结果先写状态，再生成检查点；并发控制只影响本轮调度。 |
| 必须保持的不变量 | 已完成节点不重跑；图指纹不匹配不能恢复；`waiting` 与 `failed` 保留可恢复检查点。 |
| 防止的故障 | 节点部分成功却无记录、恢复时把已审批图替换成新图、超步之间丢状态。 |
| 可迁移实践 | 节点输出提交与检查点落盘放在同一轮屏障；步骤可预编排时适用，代价是每轮一次序列化写，线性脚本可用函数调用链。 |
| 最小契约与边界测试 | 检查点含下一批节点与已完成节点，恢复前校验图；并行节点完成后杀进程，恢复应跳过它们。 |

#### 组件：流式发布门

```mermaid
flowchart TD
  accTitle: 流式事件在发布门前的去向
  A([模型事件]):::entry --> B[私有收集]:::core
  B --> C{终稿校验}:::core
  C -->|通过| D[发布完整终稿]:::ok
  C -->|拒绝| E[发送撤回事件]:::danger
  D --> F([完成回合]):::warn
  E --> F
```

`ModelProvider.stream` 是可选的异步事件流。没有待通过的输入检查、终稿校验或输出护栏时，`delta` 与工具事件直接交给 `onModelStreamEvent`；存在这些门控时改用 `createRuntimeStreamHold`，私有收集并按检查结果发布。直接调用 `runtime.run` 并显式开启只读验证草稿流时是例外：候选可临时展示，失败后仍会收到撤回。

发布门不转存 Provider 的每个 `delta`。`capture` 只记录“这个回合确实有流”与流式模式，内容由运行时收集器持有；==发布门只投影终态，不重放原始分块==。校验可能替换、截断或否决内容，重放原始 chunk 会泄漏被拒文本。

```ts
// packages/core/src/runtime-stream-hold.ts，discard 与 release（节选，注释为讲解补充）
async discard(reason: string, verdict: string): Promise<void> {
  if (closed) return;
  closed = true; // 在 await 之前关闭，防止重入的 sink 再收到终态。
  if (observed) {
    await emit({ kind: "model.stream.retracted", metadata: { turn: context.turn, reason, verdict } });
  }
}

async release(response: ModelResponse): Promise<void> {
  if (closed || (!observed && !restored)) return;
  closed = true;
  // 终态只发布文本，即使这个回合此前已经展示过工具调用。
  const content = structuredClone(response.content);
  await emit({ kind: "model.stream.started" });
  await emit({ kind: "model.stream.delta", content });
  await emit({ kind: "model.stream.completed", response: {
    content, ...(!callsPublished && response.usage ? { usage: response.usage } : {})
  } });
}
```

失败路径同样明确：校验抛错或运行取消时不发布终答，调用方要处理运行拒绝，不能依赖一定收到 `model.stream.failed`；==被拒或取消的候选不会成为终答==。恢复审批回合时，`restoreToolTurn` 允许发布检查后的终态，但不重放工具卡与用量。

| 模式 | 触发 | 输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 普通直播 | 无门控且注册回调 | Provider 事件序列 | 实时 `delta`、工具事件 | Provider 中断、回调抛错 |
| 门控发布 | 输入检查、终稿校验或输出护栏 | 候选响应 | 检查后终态；拒绝时撤回 | 校验失败、取消 |
| 只读草稿 | 显式开启验证草稿流 | 只读工具回合 | 临时草稿，失败后撤回 | 未通过验证、中止 |

#### 设计与实践：流式发布门

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 把传输层事件与可发布答案分开；门控期间只记录已见，不缓存原始 chunk。 |
| 必须保持的不变量 | 未过检查不作终答；发布终态后不再接收替换候选；恢复时不重复工具卡与用量。 |
| 防止的故障 | 被否决草稿泄漏、撤回事件与终答竞态、重复计费信息。 |
| 可迁移实践 | 需要审核、脱敏或验证时改成“先收集、后投影、可撤回”；前端能处理撤回时适用，代价是首字延迟，纯展示场景可直接直播。 |
| 最小契约与边界测试 | 门控状态 captured、released、discarded 互斥；输出护栏拒绝已产生 delta 的候选，预期收到撤回且没有终答。 |

#### 设计与实践：持久编排与输出发布

| 维度 | 结论 |
| --- | --- |
| 子系统分工 | 工作流保存节点边界，工具日志保存调用边界，发布门保存可见性边界；都不替外部服务去重。 |
| 共同保证 | 已提交节点可跳过；未决工具不静默重跑；未校验输出不成为终答。 |
| 设计取舍 | 选择“边界显式、恢复保守”而非透明 exactly-once；宿主需保存检查点、处理未决记录和幂等键，换取故障时可判断继续或对账。 |
| 可迁移实践 | 先定义“什么算提交完成”，再决定持久化状态；任务跨进程或含不可逆副作用时适用，代价是状态模型与存储成本。 |
| 最小契约与边界测试 | 每个边界有状态、责任方、重复策略；让外部调用在成功与写结果之间崩溃，验证未知状态不被当成成功。 |

### 子系统三：记忆与上下文

`MemoryStore` 是记录存储接口，`assembleContextPack` 在模型请求前把检索结果装配成上下文包；运行时在回答后按策略写回用户或助手消息。它与工作流检查点是两套状态：一个服务于语义召回，一个服务于执行恢复。

#### 组件：MemoryStore

`MemoryStore` 有 `put`、`search`、`list`、`delete` 四个方法；内置实现是 `InMemoryMemoryStore` 与 `FileMemoryStore`，外部后端走同一接口。==默认内存实现随进程退出丢失==；装配上下文时会带上用户、组织和会话身份。

```mermaid
classDiagram
  accTitle: 记忆存储接口与运行时依赖
  class MemoryStore {
    <<interface>>
    +put(record)
    +search(query)
    +list(scope)
    +delete(id)
  }
  class InMemoryMemoryStore
  class FileMemoryStore
  class OmegaRuntime {
    +run(agent, input, options)
  }
  MemoryStore <|.. InMemoryMemoryStore
  MemoryStore <|.. FileMemoryStore
  OmegaRuntime ..> MemoryStore
```

`MemoryStore` 只表达“可以存、可以搜”，不表达排序前必须先做租户 admission。内置实现的 `search` 先调用 `admittedMemoryRecords` 过滤，再把结果交给关键词、向量或图检索排序。==先 admission 再 ranking，排序不能扩大可见集合==。

```mermaid
flowchart TD
  accTitle: 记忆召回与写回的上下文路径
  A([输入与身份]):::entry --> B[(MemoryStore)]:::store
  B --> C[先校验租户范围]:::core
  C --> D[再计算相关度]:::core
  D --> E[装配上下文包]:::core
  E --> F[注入系统提示]:::external
  F --> G[调用模型]:::external
  G --> H([可选写回会话]):::ok
```

召回失败不会拖垮运行。`assembleContextPack` 在搜索异常时把错误写入明细并降级为空上下文，模型仍可回答；自动写回失败记录 `memory.write.failed`，==写回失败不会把已回答的运行变成失败==。自动写回默认 scope 是 `session`，不等于持久化会话历史。

```ts
// packages/memory/src/stores/memory.ts，MemoryStore（节选）
export interface MemoryStore {
  put(
    record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
    opts?: MemoryStoreMutationOptions
  ): Promise<MemoryRecord>;
  search(query: MemoryQuery, selection?: { readonly selector?: MemorySelector; readonly pickLimit?: number }): Promise<MemorySearchResult[]>;
  list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]>;
  delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean>;
}
```

这个接口故意保持很小，便于接入文件、SQLite 或外部服务；代价是把更多语义压给实现者。多租户存储要拒绝没有租户标识的写入，==查询里的租户 ID 必须由调用身份替换==，不能由调用方扩大。自定义实现应过一致性套件，而不是只写一个“能搜到”的 mock。

| 操作 | 触发 | 输入 | 输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 召回 | 首次模型请求前 | 查询文本、scopes、身份 | 排序后的记录、上下文包 | 存储不可用则降级为空 |
| 自动写回 | 运行成功结束 | 用户或助手消息、scope | 新记录；可写外部后端 | 写入失败只记事件，不改结果 |
| 自定义后端 | 宿主替换 `MemoryStore` | 四方法契约 | 持久化记录与检索结果 | 租户或一致性检查失败 |

#### 设计与实践：MemoryStore

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 记录存储与上下文装配解耦；检索先 admission 再 ranking；自动写回与召回策略分开。 |
| 必须保持的不变量 | 查询不能越过调用身份的租户范围；排序不改变可见集合；默认内存存储不跨进程。 |
| 防止的故障 | 排序器召回其他租户记录、把模型回答当已验证事实写回、把 session 身份当历史持久化。 |
| 可迁移实践 | 存储内部先过滤再排序；检索失败降级为空结果；多租户或多检索腿时适用，代价是各后端遵守同一 admission。 |
| 最小契约与边界测试 | `search` 先算可见集合再评分；查询指向另一租户 scope，预期为空且不泄露记录数。 |

#### 设计与实践：记忆与上下文

| 维度 | 结论 |
| --- | --- |
| 子系统分工 | `MemoryStore` 记录与过滤，`assembleContextPack` 查询与预算装配，运行时传递身份并自动写回。 |
| 共同保证 | 上下文只含当前身份可见记录；写入失败不污染最终回答；召回失败可降级。 |
| 设计取舍 | 记忆是可插拔状态而非内建数据库；后端多样，但持久化、租户与一致性责任交给部署方。 |
| 可迁移实践 | 可见性过滤放存储入口，预算裁剪放装配层；上下文有限且来源多时适用，代价是两层都理解身份，单来源可直接查询过滤。 |
| 最小契约与边界测试 | `search` 返回前完成 admission；并发写入后检索，只看到本次身份可见且 live 的记录。 |

## 核心运行链路

下面的链路沿用系统全景中的名称，围绕订单 7001 展开。时序图只画能由源码和文档核对的关系；外部供应商和托管数据库的内部实现不在图中。

### 链路一：订单履约的正常超步

```mermaid
sequenceDiagram
  accTitle: 订单履约工作流的成功路径
  box 本机进程
    participant C as 调用方
    participant R as 工作流执行器
    participant T as 工具执行体
    participant S as 检查点存储
  end
  C->>R: 启动订单 7001
  R->>T: 预留库存
  T-->>R: reservationId
  R->>S: 保存超步检查点
  R->>T: 扣款
  T-->>R: chargeId
  R->>S: 保存超步检查点
  R->>T: 预约配送
  T-->>R: trackingId
  R->>S: 保存完成检查点
  R-->>C: 返回成功结果
```

状态提交点是 `workflow.checkpointed` 与 `onCheckpoint`：先 `await emit`，再 `await persistCheckpoint`，才进下一超步。==先等事件与检查点落盘，再进下一超步==；若在保存后、下一节点前崩溃，恢复会跳过已完成节点，`reservationId` 等输出由检查点保存。

### 链路二：配送中崩溃后的恢复

```mermaid
sequenceDiagram
  accTitle: 配送调用中崩溃后的恢复
  participant C as 调用方
  participant R as 工作流执行器
  participant T as 配送服务
  participant S as 检查点存储
  C->>R: 启动订单 7001
  R->>S: 保存已扣款检查点
  R->>T: 预约配送
  Note over R: 进程被强制终止
  Note over T: 外部调用可能已生效
  C->>R: 从检查点恢复
  R->>S: 读取最近超步
  R->>T: 重试预约并带幂等键
  T-->>R: 返回 trackingId
  R->>S: 保存后续检查点
  R-->>C: 返回成功结果
```

崩溃在配送节点内部，最近检查点只有已扣款状态，所以配送会再次执行。仓库 crash how-to 用真实子进程 `SIGKILL` 验证：库存与银行各一次，配送两次但带同一 `idempotencyKey`。::warning[检查点不保证外部副作用只发生一次]，有工具日志时成功记录可重放，只留 `started` 时拒绝静默重跑。

### 链路三：工作流运行阶段与恢复

`AgentWorkflowCheckpoint.phase` 只有四个取值，但运行器在超步之间和等待输入时的行为不同；状态图把“已提交检查点但还可继续”与“等待人工输入”分开。

```mermaid
stateDiagram-v2
  accTitle: 工作流运行阶段与恢复
  [*] --> 运行中
  运行中 --> 已检查点: 超步成功
  运行中 --> 失败: 节点失败
  已检查点 --> 运行中: 还有节点
  已检查点 --> 等待中: 等待输入
  已检查点 --> 已完成: 无后继
  等待中 --> 运行中: 恢复
  失败 --> 运行中: 恢复
  已完成 --> [*]
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| 运行中 | 有就绪节点 | 节点可能产生外部副作用；未到检查点前崩溃会重跑 | 等待、取消 |
| 已检查点 | 超步成功且有后继 | 已完成节点与状态已落入检查点 | 继续、暂停 |
| 等待中 | 审批或 wait 节点未获输入 | 后续节点不执行，恢复需携带决定 | resume |
| 失败 | 节点失败且本轮收尾 | 写入失败检查点，不自动重试已执行节点 | 修复后 resume |
| 已完成 | 无下一批节点 | 输出与检查点可读取 | 读取结果 |

`phase` 的四个值不是五个 UI 状态的一一对应：`after_superstep` 同时覆盖“继续下一超步”“等待”“完成”之前的中间时刻，==只有 waiting 是外部可恢复的暂停态==。恢复代码只需读取最后一个检查点，而不是猜测进程死在哪一行。

### 链路四：退款审批的挂起与恢复

```mermaid
sequenceDiagram
  accTitle: 高风险退款的审批挂起与恢复
  participant A as 应用
  participant R as OmegaRuntime
  participant H as 审批宿主
  participant M as 模型提供方
  A->>R: 运行退款专员
  R->>M: 请求模型
  M-->>R: 返回退款工具调用
  R->>H: 提交审批请求
  H-->>R: 抛错挂起
  R->>H: 保存待处理回合
  Note over A,H: 宿主持久化后结束请求
  A->>R: 带待处理回合恢复
  R->>H: 重新提交审批
  H-->>R: 批准
  R->>R: 写日志并执行工具
  R-->>A: 返回运行结果
```

审批在日志 `started` 之前：处理器抛错时，运行时调用 `onToolApprovalPending` 保存回合，日志尚无开始记录。恢复时传回 `pendingToolTurn` 与 `receiptCarry`，不重新请求模型，而是重进审批；==恢复时复用计划，但审批必须重新进行==。

### 链路五：流式终稿被拦截

```mermaid
sequenceDiagram
  accTitle: 终稿校验前的流式隔离
  participant P as 模型提供方
  participant R as 运行时
  participant H as 发布门
  participant U as 前端
  P-->>R: 流式事件
  R->>H: 捕获但不发布
  Note over H,U: 候选保持私有
  R->>R: 校验终稿
  alt 校验通过
    R->>H: 释放终稿
    H->>U: 发布完整答案
  else 校验拒绝
    R->>H: 丢弃候选
    H->>U: 发送撤回事件
  end
```

提供方事件先进入发布门，校验期间前端看不到文本。通过后发布门只发一个完整 `delta` 与终态 `completed`，不重放分片；拒绝或取消时，已观察到的流收到 `retracted`。==流式通道保留，发布权收回到检查之后==。

## 关键机制与设计取舍

### 机制：内容寻址的幂等键

这个机制要回答：同一 Agent 重试时，运行时如何判断“这是同一个工具调用”还是“模型故意又调用了一次”。

```mermaid
flowchart TD
  accTitle: 工具调用的日志身份如何生成
  A([模型工具调用]):::entry --> B[规范化名称参数]:::core
  B --> C[计算 SHA-256]:::core
  C --> D[读取调用计数]:::store
  D --> E[拼出 stepId]:::core
  E --> F[绑定任务租户]:::core
  F --> G[(日志幂等键)]:::store
```

步骤身份不依赖 Provider 的 `call.id`：==Provider 临时 call id 不参与身份计算==。不少适配器每次响应都发 `call_0` 这类位置 ID，重启后不可比较；Omega 用工具名与规范化 arguments 的 SHA-256 作指纹，再加 occurrence 计数形成稳定 `stepId`，相同参数会得到不同序号。

```ts
// packages/core/src/runtime-tool-journal.ts，RuntimeToolJournalSequencer.identify（节选）
identify(call: ToolCall): RuntimeToolJournalStepIdentity {
  const input: JsonObject = {
    protocol: OMEGA_RUNTIME_TOOL_JOURNAL_STEP_PROTOCOL,
    name: call.name,
    arguments: call.arguments
  };
  const fingerprint = createHash("sha256")
    .update(stableJson(input))
    .digest("hex");
  const occurrence = (this.occurrences.get(fingerprint) ?? 0) + 1;
  this.occurrences.set(fingerprint, occurrence);
  return {
    stepId: `tool-${fingerprint}-${occurrence}`,
    fingerprint,
    occurrence,
    input,
    metadata: { protocol: OMEGA_RUNTIME_TOOL_JOURNAL_STEP_PROTOCOL, fingerprint, occurrence }
  };
}
```

计数在模型回合的调用分配阶段写入检查点，而不是等工具执行后才写。这样恢复一个挂起的工具回合时，运行时能从回合前的 counts 重新分配整个回合，包括已经成功的兄弟调用，不会因为跳过了前一个调用而导致后面所有 key 偏移。这个细节决定了“恢复”是否真的幂等。

```ts
// packages/core/src/runtime-tool-journal-tenancy.ts，runtimeToolJournalIdempotencyKey（节选）
export function runtimeToolJournalIdempotencyKey(
  ids: { readonly taskId: string; readonly epochId: string; readonly stepId: string },
  tenancy: RuntimeToolJournalTenancy
): string {
  omegaDurableTaskStepIdempotencyKey(ids); // 先校验三个 id 均非空
  const field = (value: string | undefined): JsonValue => value ?? null;
  const keyed: JsonObject = {
    taskId: ids.taskId.trim(),
    epochId: ids.epochId.trim(),
    stepId: ids.stepId.trim(),
    tenancy: {
      scope: null,
      orgId: field(tenancy.orgId),
      ownerId: field(tenancy.ownerId),
      workspaceId: field(tenancy.workspaceId),
      agentId: null,
      sessionId: field(tenancy.sessionId)
    }
  };
  return `dtsk-${createHash("sha256").update(stableJson(keyed)).digest("hex").slice(0, 24)}`;
}
```

最终的日志 key 把任务、epoch、步骤身份和租户身份一起哈希。运行时会校验日志记录中的 `metadata.tenancy` 与当前运行身份一致，不一致就拒绝重放。这个设计让“同一个 runId”不会成为跨用户读取结果的通道，也让不同会话的同一个扣款请求得到不同的日志记录。

取舍是“重放安全优先于自动恢复”：==忽略 Provider 临时 ID 让身份跨适配器稳定==，代价是 arguments 必须规范化；occurrence 允许故意重复，但要求回合开始前完成分配，否则恢复计数会错位。适用于参数可稳定序列化的工具；随机参数应改用业务幂等键。

### 机制：审批先于日志认领

```mermaid
stateDiagram-v2
  accTitle: 为何不能先写 started 再等批准
  state "审批处理器挂起" as N0
  state "等待批准" as N1
  state "批准后继续" as N2
  state "started 已写" as N3
  N0 --> N1 : 进入等待
  N1 --> N2 : 批准后继续
  N0 --> N3 : 禁止先写
```

这个机制要回答：审批处理器挂起时，为什么不能先写 `started`，等批准后再继续。

```mermaid
flowchart TD
  accTitle: 审批与日志认领的先后顺序
  A([工具计划]):::entry --> B{需要审批}:::core
  B -->|否| D[写入开始记录]:::store
  B -->|是| C[等待审批结果]:::warn
  C -->|批准| D
  C -->|拒绝| E([返回拒绝结果]):::danger
  C -->|挂起| F[保存待处理回合]:::store
  F --> G([宿主稍后恢复]):::warn
  G --> C
  D --> H[[执行工具]]:::async
```

源码在通过审批、预动作授权与系统调用检查后，才创建 `journal-claim` 并写 `status: "started"`。==审批与取消必须在 started 之前完成==；审批期间进程退出时日志尚无开始记录，恢复可以重新询问；先写 `started` 则无法区分“人未批”与“工具已跑”。

```ts
// packages/core/src/runtime.ts，通过审批后才创建 started 认领（节选，注释已翻译）
// 审批与系统调用检查可能等待人工或外部工作；创建持久 `started` 认领前必须重申，
// 这样等待期间的能力降级仍会在动作前被拒绝。
await assertPreExecutionNotAborted();
if (journalExecution !== undefined) {
  journalStartAttempted = true;
  journalClaimId = createId("journal-claim");
  await journalExecution.store.save({
    taskId: journalExecution.taskId,
    epochId: journalExecution.epochId,
    stepId: journalExecution.identity.stepId,
    idempotencyKey: journalExecution.idempotencyKey,
    stepKind: "activity",
    status: "started",
    input: journalExecution.identity.input,
    metadata: {
      ...journalExecution.identity.metadata,
      journalClaimId,
      ownerPid: process.pid,
      ownerHost: RUNTIME_OWNER_HOST
    }
  });
}
```

注释已翻译。`assertPreExecutionNotAborted` 还处理一个竞态：审批等待期间调用可能被取消，取消后不能留下无人负责的 `started`。若 `save` 遇到已有 `started`，运行时会抛 `OmegaRunInProgressError`，说明另一执行持有认领，而不是抢权重跑。

恢复时审批会重新进行。源码为挂起调用保存 `argumentsDigest`；==审批绑定参数摘要，防止批一个价执行另一个价==。审批人可以给修改值，但只有修改值等于恢复值才执行，否则转成模型可见的拒绝。

这个机制的边界也很清楚：审批只保证“允许”，不保证“只执行一次”。批准后写入 `started`、外部调用成功、结果还没写入时崩溃，日志仍会留下未决记录。此时运行时选择阻止重跑，宿主需要查外部系统或使用补偿，而不是依赖审批本身。

### 机制：超步检查点不是事务

这个机制要回答：崩溃恢复时，哪些工作会跳过、哪些会重做，幂等键应该放在哪一层。

```mermaid
flowchart TD
  accTitle: 崩溃恢复的三层依据
  A([崩溃点]):::entry --> B{恢复依据}:::core
  B -->|超步边界| C[(超步检查点)]:::store
  B -->|工具调用| D[(工具日志)]:::store
  B -->|外部服务| E[[外部幂等键]]:::external
  C --> F[跳过已完成节点]:::ok
  D --> G[重放成功或阻断未决]:::warn
  E --> H[服务端去重]:::ok
```

检查点在每个超步结束创建。`onEvent` 会被 `await`，`onCheckpoint` 在 `sync` 下也会等待；==事件钩子承担持久化，下一超步前需落盘==。`async` 把写入排到执行旁边，`exit` 只在收尾写最新一份，崩溃时可能丢未落盘的检查点。

```ts
// packages/core/src/workflow.ts，检查点事件与落盘（节选）
const checkpoint = createWorkflowCheckpoint(
  "after_superstep", superstep, state, completed, scheduled, matchedEdges, next
);
state.checkpoints.push(checkpoint);
await this.emit({
  kind: "workflow.checkpointed",
  workflowId: workflow.id,
  workflowRunId: id,
  traceId,
  superstep,
  checkpoint,
  nextNodeIds: next
});
await persistCheckpoint(checkpoint);
```

这个顺序说明 `onEvent` 本身就是持久化钩子：文档建议在 `workflow.checkpointed` 里写临时文件再原子重命名，确保下一超步副作用开始前，上一份检查点已落盘。`persistCheckpoint` 的 `sync` 分支等待队列写完；`exit` 只在收尾写最新一份。

恢复时已完成节点不重跑，执行中未完成的节点会重跑。工具节点若有日志，成功记录可重放，未决记录阻止重跑；没有日志就只能靠外部幂等键。仓库 crash 示例中配送调用两次但带同一 `book-7001` 键，由服务端去重。检查点保证已提交状态，不保证外部副作用只发生一次。

取舍是恢复性与成本：同步最稳但每超步多一次序列化写；异步降低延迟却可能回退到更早检查点；退出模式适合短批处理。==检查点保证已提交状态，不保证外部副作用只一次==。适用于节点边界清晰、步骤可重放的任务；单个不可分割函数加检查点没有意义。最小实现保存下一批节点、已完成节点、输出与图指纹。

### 机制：先校验再发布

这个机制要回答：启用终稿校验后，为什么不能一边流式输出一边检查。

```mermaid
sequenceDiagram
  accTitle: 审批恢复后的流式发布边界
  participant A as 应用
  participant R as 运行时
  participant H as 发布门
  participant U as 前端
  A->>R: 带待处理回合恢复
  R->>H: restoreToolTurn
  Note over H: 不重放工具卡与用量
  R->>H: release 校验后终稿
  H->>U: started
  H->>U: delta 完整终稿
  H->>U: completed
```

这段时序是审批恢复的特殊路径。正常情况下恢复不会再请求模型；发布门要允许检查后的终态继续发送，但不能重放工具卡与已报告的用量。`restoreToolTurn` 为此把 `callsPublished` 置真，避免 `presentToolCalls` 再发一次。

`release` 先关闭门控，再发 `started`、完整 `delta` 与终稿 `completed`。`discard` 在 `await` 前关闭门控，防止重入 sink 收到终态；若此前见过流，就发 `model.stream.retracted`。==释放与丢弃互斥，终态发布后不再接收候选==。

```ts
// packages/core/src/runtime.ts，终稿资格检查后才释放流（节选，注释为讲解补充）
const answerQualification = societyAnswerQualification(toolResults, messages, receiptCarry.snapshot());
const qualifiedContent = answerQualification === undefined
  ? finalResponse?.content ?? ""
  : qualifiedAnswerContent(finalResponse?.content ?? "", answerQualification);

// 只发布与最终返回一致的、经过资格检查的内容；抛出的输出检查到不了这里。
if (finalResponse !== undefined && terminalStream !== undefined) {
  await terminalStream.release({ ...finalResponse, content: qualifiedContent });
}
```

```mermaid
flowchart TD
  accTitle: 回答资格如何进入发布边界
  N0["模型文本"]
  N1["回答资格检查"]
  N2["资格说明"]
  N3["发布文本"]
  N4["流式门控"]
  N5["RunOutput"]
  N6["调用方"]
  N0 -->|"进入发布边界"| N1
  N1 -->|"委派成员关键标准未通过"| N2
  N2 -->|"先附加再发布"| N3
  N3 -->|"发布后返回"| N5
  N4 -->|"不改变返回策略"| N5
  N5 -->|"不能视为已验证终答"| N6
```

注释已翻译。这个顺序把“回答资格”也纳入发布边界：==回答资格检查也在发布边界内==。即使模型给出文本，如果委派成员的关键标准没有通过，运行时会先附加资格说明，再发布这段文本。流式门控不改变 `RunOutput` 的返回策略，调用方仍不能无条件把 `result.content` 当成已验证终答。

代价是延迟：启用 verifier 或输出护栏时，首字要等到检查完成，甚至可能只看到一个完整终稿。收益是未审核内容不会泄漏。适用条件是输出需要审核、脱敏或一致性检查；若只是内部调试，完全不需要门控，直接转发 Provider 事件即可。

## 实践建议与设计启示

### 最小接入：三份文件与两条恢复路径

把 Omega 接到一个新项目，最少需要三类东西：项目依赖与 Provider 凭据、工具/Agent 定义、以及一个明确的恢复存储。下面的接入图把“文件、配置、代码组件”放在一起，实际路径可以按项目调整。

```mermaid
flowchart TD
  accTitle: 最小接入需要哪些文件与组件
  subgraph Files[项目文件]
    ENV[(环境变量)]:::store
    PKG[(package.json)]:::store
    CP[(检查点文件)]:::store
  end
  subgraph Code[代码入口]
    AG[工具与 Agent]:::core
    RT[应用运行时]:::core
    WF[[工作流执行器]]:::async
  end
  ENV --> RT
  PKG --> RT
  AG --> RT
  RT --> WF
  WF --> CP
```

最小代码可以只用一个固定步骤的工作流验证“保存检查点、重启恢复”这条链路。下面的例子用已发布的 `@future-agi/omega-core` 包名；在仓库源码中对应的内部名是 `@omega/core`。它为扣款工具传入业务幂等键，把检查点写到当前目录的 `.omega` 下。

```ts
// 最小接入示例（节选，已在真实 SDK 文档示例中核对 API）
import { readFile, rename, writeFile } from "node:fs/promises";
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";

const charge = tool({
  name: "charge_card",
  description: "Charge the order.",
  inputSchema: { orderId: "string", amount: "number" },
  execute: ({ orderId, amount }) => ({ chargeId: `ch_${orderId}`, amount })
});

const flow = defineWorkflow({
  name: "Order charge",
  steps: [
    inputStep(),
    toolStep("charge", charge, {
      arguments: { orderId: "{{input.orderId}}", amount: "{{input.amount}}" }
    }),
    outputStep("done")
  ]
});
```

接下来构建 runner，并把工具日志和检查点都落到可跨进程读取的位置。`onCheckpoint` 写临时文件后原子重命名，避免写入中崩溃留下半个 JSON；`durability: "sync"` 让每个超步的检查和写入都完成后再继续。

```ts
// 接续上一段：构建 runner 并启动，注释为讲解补充
const app = createOmega({ providers: [], tools: [charge] });
const runner = new AgentWorkflowRunner({
  runtime: app.runtime,
  durability: "sync",
  journal: {
    store: new FileOmegaDurableTaskJournalStore(".omega/tool-journal.json"),
    runId: "order-7001"
  },
  onCheckpoint: async (checkpoint) => {
    const tmp = ".omega/checkpoint.tmp";
    await writeFile(tmp, JSON.stringify(checkpoint));
    await rename(tmp, ".omega/checkpoint.json");
  }
});

const run = await runner.run(flow.workflow, {
  input: { orderId: "7001", amount: 249 }
});
```

重启后的恢复需要读回检查点，并在新进程里重建同样配置的 runner，再调用 `resume`。检查点里的 `state.input` 可以还原输入；Agent、Provider 和工具必须由新进程重新提供，因为检查点只保存数据，不保存可执行对象。

```ts
// 重启进程后：从最后一份检查点继续
const checkpoint = JSON.parse(await readFile(".omega/checkpoint.json", "utf8"));
const resumed = await runner.resume(
  flow.workflow,
  { input: checkpoint.state.input },
  { checkpoint }
);
```

这套最小实现的可观察结果是：首次运行在扣款后保存检查点；重启后 `resume` 不会再执行已完成的扣款节点。==检查点只保存数据，恢复需重建执行环境==；额外验证要把进程杀在 `charge` 的 `started` 与 `succeeded` 之间，有日志时拒绝静默重跑，没有日志时依赖扣款服务的幂等键。

### 部署边界：SDK 进程与 `omega serve`

普通 SDK 没有常驻服务：进程内构造 `OmegaApp`，默认状态在内存，模型调用走外部网络。`omega serve` 启动 HTTP 进程，前端负责鉴权与 origin 检查，Studio 工作器执行项目代码，运行记录与日志落 SQLite，也可配 Postgres。关闭时先 drain，`/health` 返回 503。

```mermaid
flowchart TD
  accTitle: omega serve 的运行边界
  subgraph Client[客户端]
    UI([Studio 页面]):::entry
    API([HTTP 客户端]):::entry
  end
  subgraph Serve[服务进程]
    FRONT[鉴权与代理]:::core
    WORKER[[执行工作器]]:::async
    DB[(SQLite 运行库)]:::store
  end
  EXT[模型与工具]:::external
  UI --> FRONT
  API --> FRONT
  FRONT --> WORKER
  WORKER --> DB
  WORKER --> EXT
```

部署要分开看三件事：`/health` 与静态资源的鉴权例外、Studio 操作者 token 与应用用户认证、run store 的持久性。==重启能读历史运行，不等于外部副作用可重放==；`omega serve` 默认把线程、运行与事件日志放在 SQLite，外部工具副作用仍由工具自己的事务或幂等键保证。

### 选型：固定步骤还是模型循环

```mermaid
flowchart TD
  accTitle: 工作流与 Agent 循环的选择
  A([任务输入]):::entry --> B{步骤可预排}:::core
  B -->|是| C[工作流检查点]:::core
  B -->|否| D[Agent 工具循环]:::core
  C --> E{需要远程入口}:::core
  D --> E
  E -->|是| F([omega serve]):::ok
  E -->|否| G([进程内运行]):::ok
```

步骤、分支和审批点可提前画出来时，工作流更可预测、可测试、可恢复；下一步取决于模型观察时，Agent 循环更合适。==工作流可包住 Agent 节点，两类边界可组合==；固定部分走检查点，开放部分走工具循环。工作流工具节点不走 Agent 审批链，高风险调用要显式加 `approvalStep`。

### 排障：恢复异常先查哪一层

```mermaid
flowchart TD
  accTitle: 恢复异常的分层排查
  A([恢复后异常]):::entry --> B{观察症状}:::core
  B -->|重复扣款| C[查日志与幂等键]:::warn
  B -->|审批丢失| D[查待处理回合]:::warn
  B -->|检查点缺失| E[查保存是否被等待]:::warn
  C --> F([补稳定幂等键]):::ok
  D --> G([保存完整回合]):::ok
  E --> H([同步保存后再继续]):::ok
```

重复扣款先查工具日志与下游幂等键；审批丢失先查 `onToolApprovalPending` 是否保存完整 `messages` 与 `receiptCarry`；检查点缺失先查 `onEvent`/`onCheckpoint` 是否被等待。==三个症状对应三个状态边界==。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 多个入口共用一套循环 | 薄入口加单一运行时，依赖从构造注入 | 新入口只实现协议转换，不复制工具循环 | 同一 Agent 经两个入口运行，工具序列与最终输出一致 |
| 高风险工具需要人工审批 | 审批在日志认领之前，挂起时保存完整回合 | 若审批服务是异步队列，用 grant 记录决定，而不是让运行悬挂 | 审批等待期间杀进程，恢复后仍能重新进入审批且不执行工具 |
| 外部调用可能崩溃在中间 | 内容寻址身份加租户绑定，未决记录阻止重跑 | 若下游支持幂等键，可以将日志降为“调用记录”并交给下游去重 | 在 `started` 与结果写入之间崩溃，恢复时验证不会静默重放 |
| 长任务需要跨进程恢复 | 超步提交、检查点落盘、图指纹校验 | 线性任务可以简化为单检查点；有子图时需要保存子运行链接 | 在超步边界杀进程，恢复后已完成节点不重跑、未完成节点重跑 |
| 输出需要审核或脱敏 | 门控期间只记录已见事件，终态只发布投影 | 没有输出检查的调试场景可以关闭门控换取首字延迟 | 拒绝一个已产生 delta 的候选，前端收到撤回且没有终答 |
| 多租户记忆共享一个存储 | 先 admission 再 ranking，接口保持小 | 单租户实现可以省去租户字段，但应保留“先过滤再排序”的顺序 | 用另一租户的 scope 查询，结果为空且不泄露记录数 |

这些原则的共同点是显式化状态提交点，并为每个提交点定义重复策略。Omega 偏向保守恢复：未知状态不自动重跑，未校验输出不发布，未完成节点从检查点继续。迁移时不必照搬存储与接口；只保留一层检查点或只依赖下游幂等键也可以，但要保留“谁写状态、谁有权恢复、失败后谁对账”三个契约。

## 参考来源

### 相关高星 GitHub 仓库

- [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph)：用于对照“图检查点、线程级持久化与人工中断”的设计，理解 Omega 的超步检查点并非孤例。
- [temporalio/sdk-typescript](https://github.com/temporalio/sdk-typescript)：用于对照“工作流与 Activity 分离、至少一次执行、幂等重试”的持久执行模型。
- [openai/openai-agents-python](https://github.com/openai/openai-agents-python)：用于对照“工具审批中断与 `RunState` 序列化恢复”的 Agent SDK 设计。

### 相关深度文章与官方资料

- [LangGraph Persistence](https://docs.langchain.com/oss/python/langgraph/persistence)：区分图状态检查点与跨线程 Store，可帮助理解 Omega 中检查点与 `MemoryStore` 为什么是两套路径。
- [Temporal Error Handling](https://docs.temporal.io/develop/python/best-practices/error-handling)：说明 Activity 的 at-least-once 语义与幂等键实践，适合对照 Omega 的未决工具记录和外部去重边界。
- [OpenAI Agents SDK: Human-in-the-loop](https://openai.github.io/openai-agents-python/human_in_the_loop/)：说明审批中断、可序列化运行状态，以及“审批不等于 exactly-once”的恢复注意事项。
