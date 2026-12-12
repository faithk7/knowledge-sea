---
slug: letta-v1-stateful-agent-server-architecture
title: Letta V1 服务端源码导读：有状态 Agent 的记忆、步进与工具边界
summary: 以 letta-ai/letta 的 archive 分支为源码对象，拆解已退役 V1 服务端的 AgentState 持久化、V3 步进循环、记忆编译、工具规则与沙箱、SSE 链路，并标出与当前 letta-code 和 App Server 的版本边界。
topics:
- open-source
- agent-orchestration
tags:
- architecture
- runtime
- state-machine
- sandbox
- streaming
language: zh
status: published
access: free
published_at: 2026-12-12T18:30:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/letta-ai/letta
  references:
  - https://deepwiki.com/letta-ai/letta
  generated_at: 2026-12-12T18:29:20.471Z
---

## 核心结论

- **先定版本边界。** `letta-ai/letta` 的 `main` 分支只有 README、AGENTS、法律声明等落地页文件；真正的服务端源码在 `archive` 分支。归档分支的 `AGENTS.md` 明确写着该仓库是维护模式，只保留 legacy V1 server，当前实现已迁往 `letta-ai/letta-code`。本文分析的正是这套已退役的 V1 服务端，不应把结论直接套到当前 Letta Code。
- **Agent 状态不在进程里。** 一个 agent 的权威状态是 `agents` 行上的有序 `message_ids`、关联的 `blocks`、工具与配置；服务重启后重新按 ID 装载即可继续。这是 Letta 与“内存里挂一个对话对象”的最大差别。
- **V3 循环很小，规则却很硬。** 默认 `letta_v1_agent` 实际装配 `LettaAgentV3`：没有工具调用就结束，有工具调用默认继续；终止工具、必须调用工具、审批规则和最大步数负责踩刹车。
- **记忆是编译出来的，不是存下来的大 Prompt。** 块（Block）是源数据，`Memory.compile` 把它们渲染成 `memory_blocks`，`PromptGenerator` 再替换系统提示里的 `CORE_MEMORY` 占位符，最终作为 `message_ids[0]` 的系统消息持久化。
- **压缩是滑动窗口，不是简单截断。** 默认在上下文用量超过阈值的 90% 后，按比例找 assistant/approval 边界，把前半段摘要成一条 `summary` 消息插在系统消息之后；如果还超阈值，再退化为全量摘要。
- **工具执行按类型分派，沙箱不是万能安全边界。** 核心工具直接在服务内改状态；沙箱工具拿深拷贝、在子进程执行，并在执行前后校验原内存未被修改。本地模式仍是同用户子进程，默认 180 秒超时，不能当成强隔离。
- **一致性靠“检查点 + 覆盖写”。** 消息先落库，再更新 `message_ids`，且两者不在同一个事务里；普通同步 POST 没有通用幂等键，同一 agent 的并发请求会互相覆盖。路由自己的 docstring 也明确说并发行为未定义。

## 背景

Letta 的前身是 MemGPT。[MemGPT 论文](https://arxiv.org/abs/2310.08560)把 LLM 的上下文窗口类比为操作系统管理的内存：核心记忆放在快速上下文里，归档/回忆记忆放在慢速存储里，通过工具调用和中断在两层之间搬运。Letta V1 服务端把这套“虚拟上下文”做成了可远程调用的 REST 服务：agent 有持久身份，消息有顺序，块可以被工具编辑，长对话可以压缩。

这带来四个工程约束。第一，**上下文是有限资源**，系统提示、工具 schema、历史消息和工具返回都要争抢窗口。第二，**工具是副作用入口**，既要允许模型改记忆，又要防止它改坏或逃逸。第三，**Provider 差异巨大**，OpenAI、Anthropic、Gemini 的工具调用和流式事件形状不同。第四，**请求可能很长**，需要 SSE、后台流、取消和失败恢复。

归档分支的目录结构基本对应这些约束：`letta/agents/` 是循环，`letta/schemas/memory.py` 与 `letta/prompts/` 是记忆编译，`letta/services/tool_executor/` 与 `tool_sandbox/` 是工具边界，`letta/orm/` 与 `letta/services/*_manager.py` 是持久化，`letta/server/rest_api/` 是接入层。

需要再强调一次版本关系：`main` 的树里没有 `letta/` 包；`archive` 才有完整 Python 服务端。归档 README 同样注明“legacy Letta server”，并把新项目指向 [Letta Code](https://github.com/letta-ai/letta-code) 和 [App Server](https://docs.letta.com/self-hosting/app-server)。当前 App Server 走的是 `/ws` WebSocket 协议，和本文的 REST/SSE 不是同一代接口。本文把它当作一套可读、可复现的“有状态 Agent 服务端参考实现”，而不是当前部署建议。

## 系统全景

先看分层。接入层只负责协议与生命周期，运行时层负责一次请求内的步进，记忆与工具是两个可替换的副作用边界，持久化层保存所有可恢复状态。

```mermaid
flowchart TD
    accTitle: Letta V1 服务端分层
    subgraph 接入层
        C([客户端]):::entry
        A[API 与流式网关]:::entry
    end
    subgraph 运行时
        S[服务组合根]:::core
        L[[V3 Agent 循环]]:::core
        M[记忆编译器]:::core
        T[工具执行器]:::core
    end
    subgraph 依赖
        P[模型适配层]:::external
        D[(关系数据库)]:::store
    end
    C --> A
    A --> S
    S --> L
    L --> M
    L --> T
    L --> P
    L --> D
    S --> D
```

这张图刻意省略了 Redis 和外部沙箱，因为它们只影响部分路径：Redis 用于会话锁、后台流和重复请求恢复；E2B/Modal 只在对应配置下替代本地子进程。把它们放进部署图，而不是总览图，可以避免读者误以为所有请求都要经过它们。

| 组件 | 主要职责 | 输入 → 输出 | 状态归属 / 存储 | 源码入口 |
| --- | --- | --- | --- | --- |
| API 与流式网关 | 校验请求、创建 Run、选择同步或 SSE、处理中断与终态 | HTTP 请求 → JSON 响应或 SSE 事件流 | Run 行、Redis 会话锁与流缓冲 | `letta/server/rest_api/routers/v1/agents.py`、`letta/services/streaming_service.py` |
| 服务组合与持久化 | 装配 manager、初始化默认组织/用户/工具、读写 Agent/Message/Block/Step | 领域对象 ↔ ORM 行 | `agents`、`messages`、`block`、`blocks_agents`、`runs`、`steps` | `letta/server/server.py`、`letta/server/rest_api/app.py`、`letta/orm/`、`letta/services/agent_manager.py` |
| V3 Agent 循环 | 一次请求内的上下文准备、模型调用、工具处理、检查点与停止判定 | `AgentState` + 输入消息 → 新消息、stop reason、usage | 请求内 `should_continue`、`stop_reason`；持久化交给检查点 | `letta/agents/agent_loop.py`、`letta/agents/letta_agent_v3.py` |
| 模型适配层 | 把不同 provider 的请求/响应/流事件压平成统一接口 | 统一 request → `tool_calls`、`content`、`usage`、`finish_reason` | 无持久状态，字段挂在 adapter 实例上 | `letta/adapters/`、`letta/llm_api/llm_client.py` |
| 记忆编译器 | 将 Block、工具规则、目录渲染为系统消息 | Block 列表 → `memory_blocks` 文本 → 系统消息 | Block 行是源数据；系统消息存在 `messages`，ID 在 `message_ids[0]` | `letta/schemas/memory.py`、`letta/prompts/prompt_generator.py`、`AgentManager.rebuild_system_prompt_async` |
| 工具规则与执行器 | 计算允许工具集、审批、按类型执行、截断返回值 | ToolCall → `ToolExecutionResult` | 规则求解器按请求创建；工具与沙箱配置在 DB | `letta/helpers/tool_rule_solver.py`、`letta/services/tool_executor/` |

这套划分的核心原则是“**状态归存储，决策归循环，副作用归执行器**”。接入层不缓存对话，循环不直接拼 provider 请求，执行器不直接改循环里的消息列表；每一层都可以单独替换。代价是 manager 数量多、事务边界分散，后文会看到几个具体的边界缺口。

多 Agent 和 sleeptime 是同一工厂里的另一条分支：`AgentLoop.load` 在 `enable_sleeptime=True` 且存在 group 时返回 `SleeptimeMultiAgentV4`，否则回退到 V3。它属于编排层的扩展，本文不展开其内部循环；读者可以先把它理解为“把记忆维护挪到后台 agent”的另一套运行时。

## 核心组件逐一拆解

### 组件：API 与流式网关

缺少这一层，Agent 循环就会和 HTTP 连接、超时、断线绑死。Letta 的做法是让路由只做参数校验和路径选择，把流式生命周期交给 `StreamingService`。

```mermaid
flowchart TD
    accTitle: 消息请求如何进入流式路径
    A([POST 消息]):::entry --> B{是否流式}:::core
    B -->|否| C[同步执行]:::core
    B -->|是| D[创建 Run 与 SSE]:::async
    D --> E{是否后台}:::warn
    E -->|是| F[(Redis 事件缓冲)]:::store
    E -->|否| G[直接转发 SSE]:::async
    F --> H([客户端]):::ok
    G --> H
    C --> H
```

`letta/server/rest_api/routers/v1/agents.py` 的 `send_message` 是入口。注意 `streaming=true` 只对 SDK v1.0+ 开放；旧的 `/messages/stream` 端点已经标记为 deprecated。

```python
# letta/server/rest_api/routers/v1/agents.py, send_message
if request.streaming and is_1_0_sdk:
    streaming_service = StreamingService(server)
    run, result = await streaming_service.create_agent_stream(
        agent_id=agent_id,
        actor=actor,
        request=request,
        run_type="send_message",
        billing_context=headers.billing_context,
        openai_responses_websocket=bool(
            headers.experimental_params
            and headers.experimental_params.openai_responses_websocket
        ),
    )
    return result
```

- 这段代码保障的边界是“同步请求走 `agent_loop.step`，流式请求走 `agent_loop.stream`”，两者在路由层就分开，避免同一个响应对象同时承担 JSON 和 SSE。
- `StreamingService.create_agent_stream` 还会加载 agent 的 `memory`、`tools`、`secrets` 等关系，按需覆盖模型，并从消息的 `otid` 集合派生 `request_token`，用于后台流的重复请求恢复。

流式的关键不变量是**首块前后错误处理不同**。在还没有向客户端写出任何 chunk 时，异常可以继续向上抛，让 HTTP 返回错误状态；一旦已经写出首块，就只能用 SSE 的 `event: error` 加 `[DONE]` 收尾，不能再改状态码。

```python
# letta/agents/letta_agent_v3.py, stream
except Exception as e:
    error_detail = str(e) or repr(e)
    if self.stop_reason is None:
        self.stop_reason = LettaStopReason(stop_reason=StopReasonType.error.value)
    if first_chunk:
        await llm_adapter.aclose()
        raise
    yield f"data: {self.stop_reason.model_dump_json()}\n\n"
    error_message = LettaErrorMessage(
        run_id=run_id,
        error_type="internal_error",
        message="An error occurred during agent execution.",
        detail=error_detail,
    )
    yield f"event: error\ndata: {error_message.model_dump_json()}\n\n"
    await llm_adapter.aclose()
    return
```

- `first_chunk` 是这条路径的核心状态位：它决定错误是“HTTP 失败”还是“流内失败”。
- 清理动作放在 `finally` 里，确保 adapter 的 WebSocket 或 HTTP 连接被释放；上图的 `[DONE]` 由 `get_finish_chunks_for_stream` 统一追加。

如果要自己实现，最小版本只需要一个 `StreamingResponse`、一个 `async generator` 和三个约定：每个事件是 `data: {json}\n\n`；错误事件单独命名；最后一定发 `[DONE]`。更简单的替代是“先返回 run_id，再让客户端轮询 Run 状态”；代价是首 token 延迟更高，但断线恢复更容易。Letta 选择了前者，并用 Redis 后台流补上恢复能力。

### 组件：服务组合与持久化

没有持久化，agent 的记忆只活在一个进程里；没有组合根，路由会直接依赖十几个 manager。`SyncServer` 把 manager 装配成一套进程内服务，`app.lifespan` 在启动时调用 `server.init_async`，完成默认组织/用户、基础工具、沙箱配置和调度器的初始化。

```mermaid
erDiagram
    accTitle: Letta V1 核心持久化实体
    AGENT ||--o{ MESSAGE : owns
    AGENT }o--o{ BLOCK : uses
    AGENT ||--o{ RUN : starts
    RUN ||--o{ STEP : contains
    RUN ||--o{ MESSAGE : groups
    AGENT {
        string id PK
        string agent_type
        string system
        string message_ids
    }
    BLOCK {
        string id PK
        string label
        string value
        int limit
        int version
    }
    MESSAGE {
        string id PK
        string role
        string content
        int sequence_id
        string step_id FK
        string run_id FK
    }
    RUN {
        string id PK
        string status
        string stop_reason
    }
    STEP {
        string id PK
        string status
        string stop_reason
        string run_id FK
    }
```

`Agent.message_ids` 不是外键数组，而是一个 JSON 列，保存“当前上下文中有哪些消息、按什么顺序”。消息本身有 `sequence_id` 负责全局排序，`step_id`/`run_id` 负责审计归属。

```python
# letta/orm/agent.py, Agent
message_ids: Mapped[Optional[List[str]]] = mapped_column(
    JSON, nullable=True, doc="List of message IDs in in-context memory."
)
core_memory: Mapped[List["Block"]] = relationship(
    "Block",
    secondary="blocks_agents",
    lazy="selectin",
    # 省略 passive_deletes/back_populates
)

# letta/services/agent_manager.py, update_message_ids_async
agent.message_ids = message_ids
await agent.update_async(
    db_session=session, actor=actor, no_commit=True, no_refresh=True
)
```

- 有序 ID 列表让“当前上下文”成为一个可整体替换的视图：压缩时只需换掉列表，不必改消息行。
- 但 `message_ids` 没有版本列，`update_message_ids_async` 是直接赋值；同一 agent 的并发请求会以最后一次写入为准。这与路由 docstring 的“并发行为未定义”是一致的。

Block 的并发控制则更细：`letta/orm/block.py` 给 `Block` 声明了 `version_id_col`，并保留 `block_history`。这意味着两个请求同时改同一个块时，后提交者会触发乐观锁冲突，而不是静默覆盖。**消息指针是 last-write-wins，块内容是 optimistic locking**，这是同一个系统里两种不同的并发策略。

创建 agent 的链路还暴露了一个事务边界。`create_agent_async` 先在 `session.begin()` 里写 agent 行、pivot 关系和 `message_ids`，事务结束后才调用 `message_manager.create_many_messages_async` 写首条系统消息。

```python
# letta/services/agent_manager.py, create_agent_async
init_messages = await self._generate_initial_message_sequence_async(
    actor, agent_state=result, supplied_initial_message_sequence=agent_create.initial_message_sequence
)
result.message_ids = [msg.id for msg in init_messages]
new_agent.message_ids = [msg.id for msg in init_messages]
await new_agent.update_async(session, no_refresh=True)

# 注意：这里已经离开上面的 session.begin() 事务块
await self.message_manager.create_many_messages_async(
    pydantic_msgs=init_messages,
    actor=actor,
    project_id=result.project_id,
    template_id=result.template_id,
)
```

- 对 `letta_v1_agent`，`initialize_message_sequence_async` 只返回一条 system 消息（`letta/services/helpers/agent_manager_helper.py`），不会插入启动问候；所以首条消息就是编译后的系统提示。
- 如果消息插入失败，agent 行可能已经带着指向不存在消息的 `message_ids` 提交。仓库在这里没有看到补偿逻辑，材料未说明上层是否会重试或清理。

自己实现时，先把“读状态、写消息、换指针”定义成三个 repository 方法，再决定事务边界。单机、单写者可以把 agent 行与首条消息放进同一个事务；要支持并发写，则需要给 `message_ids` 加 CAS 版本或把上下文成员关系拆成带序号的关联表。前者的代价是并发冲突，后者的代价是查询复杂度。

### 组件：V3 Agent 循环

没有这一层，每个路由都要自己处理“模型要调工具、工具返回后要不要再调模型、什么时候停”。V3 把一次用户请求拆成多个 step，每个 step 是一次 LLM 调用加可选的工具执行。

```mermaid
flowchart TD
    accTitle: V3 单次请求的阶段
    A([加载 AgentState]):::entry --> B[准备上下文]:::core
    B --> C[调用模型适配层]:::core
    C --> D{是否有工具调用}:::core
    D -->|否| E[结束轮次]:::ok
    D -->|是| F[[执行工具]]:::async
    F --> G{是否继续}:::warn
    G -->|是| C
    G -->|否| E
```

`AgentLoop.load` 是运行时的工厂。`CreateAgent.agent_type` 默认是 `letta_v1_agent`，所以默认路径会落到 `LettaAgentV3`；只有在 `enable_sleeptime=True` 且存在 group 时才会切到多 Agent 版本。

```python
# letta/agents/agent_loop.py, AgentLoop.load
@staticmethod
def load(agent_state: AgentState, actor: "User") -> BaseAgentV2:
    if agent_state.agent_type in [AgentType.letta_v1_agent, AgentType.sleeptime_agent]:
        if agent_state.enable_sleeptime:
            if agent_state.multi_agent_group is None:
                return LettaAgentV3(agent_state=agent_state, actor=actor)
            return SleeptimeMultiAgentV4(
                agent_state=agent_state,
                actor=actor,
                group=agent_state.multi_agent_group,
            )
        return LettaAgentV3(agent_state=agent_state, actor=actor)

    if agent_state.enable_sleeptime and agent_state.agent_type != AgentType.voice_convo_agent:
        # 省略 group 为空时的日志和回退
        return SleeptimeMultiAgentV3(
            agent_state=agent_state, actor=actor, group=agent_state.multi_agent_group
        )
    return LettaAgentV2(agent_state=agent_state, actor=actor)
```

- 这段工厂代码把“agent 类型 → 执行循环”的映射集中在一个地方，路由不需要知道 V2/V3 的差异。
- 代价是 `letta_v1_agent` 这个名字和实际执行的 `V3` 类并不一致；读代码时要跟到工厂，不能只看枚举名。

`step` 和 `stream` 都不是另一套逻辑：它们准备上下文、进入 `_step` 异步生成器，再消费生成器产出的 chunk。`_step` 负责刷新消息、校验工具、构建请求、调用 adapter、处理响应、写检查点。

```python
# letta/agents/letta_agent_v3.py, _step
step_progression, step_metrics = await self._step_checkpoint_finish(
    step_metrics, agent_step_span, logged_step
)
await self._checkpoint_messages(
    run_id=run_id,
    step_id=step_id,
    new_messages=input_messages_to_persist + new_messages,
    in_context_messages=messages,
)

if llm_adapter.supports_token_streaming():
    if tool_calls:
        for tr in [m for m in new_messages if m.role == "tool"]:
            yield tr.to_letta_messages()[0]
else:
    for message in Message.to_letta_messages_from_list(
        [m for m in new_messages if m.role != "user"],
        use_assistant_message=False,
        text_is_assistant_message=True,
    ):
        yield message
```

- 关键顺序是“先检查点、再产出完整消息”：客户端看到的消息已经落库，减少“UI 已显示但服务端没保存”的窗口。
- 注释也承认这是为了降低不一致概率，而不是严格原子性；检查点内部仍是多次写入。

V3 没有旧版的 `request_heartbeat` 心跳参数。类 docstring 写得很直接：“No heartbeats (loops happen on tool calls)”。因此默认行为是：只要模型调用了工具，就继续下一轮；没有工具调用才结束。真正的例外由工具规则和 `max_steps` 决定，下一节展开。

自己实现时，最小接口可以是 `async def step(state, messages) -> AsyncIterator[Event]`，内部维护 `should_continue` 和 `stop_reason`，每个事件要么是消息、要么是终态。先不要做 token 级流式，先把“工具调用后是否继续”这条判断写对；这是最容易出现无限循环的地方。

### 组件：模型适配层

没有适配层，V3 循环里会充满 provider 特判。Letta 把“发请求、收流、提取 tool call、统计 usage”收进 `LettaLLMAdapter`，循环只消费统一后的字段。

```mermaid
classDiagram
    accTitle: LLM 适配层的接口分层
    class LettaLLMAdapter {
        <<abstract>>
        +invoke_llm()
        +aclose()
    }
    class LettaLLMRequestAdapter {
        <<abstract>>
    }
    class LettaLLMStreamAdapter {
        <<abstract>>
        +supports_token_streaming()
    }
    class SimpleLLMRequestAdapter {
        +invoke_llm()
    }
    class SimpleLLMStreamAdapter {
        +invoke_llm()
    }
    class LLMClient {
        +create(provider_type)
    }
    class OpenAIClient
    class AnthropicClient
    LettaLLMAdapter <|-- LettaLLMRequestAdapter
    LettaLLMAdapter <|-- LettaLLMStreamAdapter
    LettaLLMRequestAdapter <|-- SimpleLLMRequestAdapter
    LettaLLMStreamAdapter <|-- SimpleLLMStreamAdapter
    LettaLLMAdapter ..> LLMClient
    LLMClient ..> OpenAIClient
    LLMClient ..> AnthropicClient
```

阻塞 adapter 的 `invoke_llm` 只发一次请求，然后从规范化后的 `ChatCompletionResponse` 中提取字段；流式 adapter 则在 `finally` 里从流式 interface 汇总内容。

```python
# letta/adapters/simple_llm_request_adapter.py, SimpleLLMRequestAdapter.invoke_llm
tool_calls = self.chat_completions_response.choices[0].message.tool_calls or []
self.tool_calls = list(tool_calls)
self.tool_call = self.tool_calls[0] if self.tool_calls else None

self.usage.step_count = 1
self.usage.completion_tokens = self.chat_completions_response.usage.completion_tokens
self.usage.prompt_tokens = self.chat_completions_response.usage.prompt_tokens
self.usage.total_tokens = self.chat_completions_response.usage.total_tokens

yield None
return
```

- 这段代码把 provider 响应压成四个循环真正关心的东西：`tool_calls`、`content`、`usage`、`finish_reason`。
- `yield None` 是阻塞模式与流式模式共用同一个生成器接口的代价：循环要忽略空 chunk，不能假设每个 yield 都是消息。

流式 adapter 的选择发生在 `SimpleLLMStreamAdapter.invoke_llm`：Anthropic/Bedrock/MiniMax 走 Anthropic interface，OpenAI 兼容族走 OpenAI interface，Gemini 走 Gemini interface。`LLMClient.create` 再按 `ProviderType` 创建具体 client，未知类型回退到 OpenAI client。

自己实现时，先定义 `invoke_llm` 的契约：它是一个 async generator，消费完后可通过实例字段读取最终结果；错误统一映射成 `LLMError` 子类。这样循环不需要知道 provider，也不需要把“流式”和“非流式”写成两棵分支树。更简单的做法是直接调一家 SDK；代价是换模型时要改循环。

### 组件：记忆编译器

没有记忆编译器，块编辑和系统提示会各写各的，模型看到的记忆与数据库里的块不一致。Letta 把块渲染成一段带 XML 标签的文本，再注入系统提示的固定占位符。

```mermaid
flowchart TD
    accTitle: 核心记忆如何编译进系统消息
    A[(Block 表)]:::store --> B[Memory.compile]:::core
    B --> C[系统消息文本]:::core
    C --> D[(系统消息记录)]:::store
    D --> E[模型请求]:::external
    F[块编辑]:::entry --> G{内容变化}:::warn
    G -->|是| B
    G -->|否| D
```

标准渲染会为每个块写出 `<description>`、`<metadata>` 和 `<value>`，其中 `chars_current`/`chars_limit` 让模型知道还能写多少；Anthropic 模型还会走带行号的渲染，方便模型用行号编辑。

```python
# letta/schemas/memory.py, Memory._render_memory_blocks_standard
s.write("<memory_blocks>\nThe following memory blocks are currently engaged in your core memory unit:\n\n")
for idx, block in enumerate(renderable):
    label = self._display_label(block.label or "block")
    value = block.value or ""
    desc = block.description or ""
    s.write(f"<{label}>\n")
    s.write("<description>\n")
    s.write(f"{desc}\n")
    s.write("</description>\n")
    s.write("<metadata>")
    # 省略 read_only=true 分支
    s.write(f"\n- chars_current={len(value)}")
    s.write(f"\n- chars_limit={block.limit if block.limit is not None else 0}\n")
    s.write("</metadata>\n")
    s.write("<value>\n")
    s.write(f"{value}\n")
    s.write("</value>\n")
    s.write(f"</{label}>\n")
s.write("\n</memory_blocks>")
```

- 这段渲染是纯函数：输入是块列表，输出是字符串。它不写库，也不调用模型，所以可以单独测试。
- `limit` 和 `read_only` 是软约束：它们只出现在提示里，真正的写入校验在核心工具执行器中。

`PromptGenerator.get_system_message_from_compiled_memory` 把这段文本替换进 `{CORE_MEMORY}`；如果系统提示里没有这个变量，会追加到末尾。它还会拼一个元数据块，包含 agent id、memory 最后编辑时间、历史消息数、归档记忆大小等。

```python
# letta/services/agent_manager.py, rebuild_system_prompt_async
curr_memory_str = agent_state.memory.compile(
    sources=agent_state.sources,
    tool_usage_rules=tool_rules_solver.compile_tool_rule_prompts(),
    max_files_open=agent_state.max_files_open,
    llm_config=agent_state.llm_config,
)
if curr_memory_str in curr_system_message_openai["content"] and not force:
    return agent_state, curr_system_message, num_messages, num_archival_memories

new_system_message_str = PromptGenerator.get_system_message_from_compiled_memory(
    system_prompt=agent_state.system,
    memory_with_sources=curr_memory_str,
    agent_id=agent_state.id,
    in_context_memory_last_edit=memory_edit_timestamp,
    timezone=agent_state.timezone,
    previous_message_count=num_messages - len(agent_state.message_ids),
    archival_memory_size=num_archival_memories,
)
diff = united_diff(curr_system_message_openai["content"], new_system_message_str)
if len(diff) > 0:
    temp_message = PydanticMessage.dict_to_message(
        agent_id=agent_state.id,
        model=agent_state.llm_config.model,
        openai_message_dict={"role": "system", "content": new_system_message_str},
    )
    temp_message.id = curr_system_message.id
    await self.message_manager.update_message_by_id_async(...)
```

- 系统消息是**原地更新**的：`temp_message.id` 被设成旧系统消息的 id，所以 `message_ids[0]` 不需要换。
- 这里用“新 memory 字符串是否是旧 content 的子串”做快速判断。代码注释自己也在质疑块删除场景：子串匹配可能仍然成立，导致该重建时没重建。

还有一个容易忽略的缓存取舍：V3 在每个 step 开始时刷新消息以清理 inner thoughts，但注释明确说**正常步骤不刷新系统提示**，只在压缩或消息重置后强制重建。原因是系统提示是 prefix cache 的前缀，每轮重写会让缓存失效。

自己实现时，先定义 `Block`（label、value、limit、read_only、version）和纯函数 `compile_blocks(blocks)`；再用内容哈希而不是子串匹配来决定是否重建。单机场景可以每轮重建，代价是缓存；多轮长对话则值得保留“系统消息单独一行、只在变化时更新”的设计。

### 组件：工具规则与执行器

没有规则层，模型可以调用任意工具、无限重复、在未经批准时执行危险操作。Letta 把“哪些工具允许”“是否需要审批”“用哪个执行器”拆成三个独立判断。

```mermaid
flowchart TD
    accTitle: 工具调用的规则闸门
    A([模型工具调用]):::entry --> B{工具在白名单}:::core
    B -->|否| C[返回规则错误]:::danger
    B -->|是| D{需要审批}:::warn
    D -->|是| E[写入审批消息]:::async
    D -->|否| F[交给执行器]:::core
```

```mermaid
flowchart TD
    accTitle: 工具类型决定执行路径
    A[执行器工厂]:::core --> B{工具类型}:::core
    B -->|核心| C[核心执行器]:::core
    B -->|沙箱| D[沙箱子进程]:::external
    B -->|MCP| E[远程 MCP]:::external
    C --> F[(消息检查点)]:::store
    D --> F
    E --> F
```

`ToolRulesSolver` 先把规则按类型分桶，再对 child/parent/conditional/max-count 规则求交集；如果没有历史调用且有 `InitToolRule`，第一次只允许初始工具。

```python
# letta/helpers/tool_rule_solver.py, ToolRulesSolver.get_allowed_tool_names
if not self.tool_call_history and self.init_tool_rules:
    allowed = [rule.tool_name for rule in self.init_tool_rules]
else:
    valid_tool_sets = []
    for rule in self.child_based_tool_rules + self.parent_tool_rules:
        tools = rule.get_valid_tools(
            self.tool_call_history, available_tools, last_function_response
        )
        valid_tool_sets.append(tools)

    final_allowed_tools = (
        set.intersection(*valid_tool_sets) if valid_tool_sets else available_tools
    )
    final_allowed_tools = final_allowed_tools & available_tools
    allowed = list(final_allowed_tools)
```

- 规则求解器是**每请求**创建的：`LettaAgentV2.__init__` 里 `ToolRulesSolver(agent_state.tool_rules)`，历史只活在这次循环内。
- `TerminalToolRule`、`RequiredBeforeExitToolRule`、`RequiresApprovalToolRule` 不参与“允许集”的求交，它们分别在循环停止、退出前检查和审批分支里生效。

执行器工厂按 `ToolType` 分派。核心工具走 `LettaCoreToolExecutor`，直接调用 `core_memory_append`、`memory_replace`、`archival_memory_search` 等方法；MCP 工具走 `ExternalMCPToolExecutor`；其余默认走 `SandboxToolExecutor`。

```python
# letta/services/tool_executor/tool_execution_manager.py, ToolExecutorFactory
_executor_map: ClassVar[Dict[ToolType, Type[ToolExecutor]]] = {
    ToolType.LETTA_CORE: LettaCoreToolExecutor,
    ToolType.LETTA_MEMORY_CORE: LettaCoreToolExecutor,
    ToolType.LETTA_SLEEPTIME_CORE: LettaCoreToolExecutor,
    ToolType.LETTA_MULTI_AGENT_CORE: SandboxToolExecutor,
    ToolType.LETTA_BUILTIN: LettaBuiltinToolExecutor,
    ToolType.LETTA_FILES_CORE: LettaFileToolExecutor,
    ToolType.EXTERNAL_MCP: ExternalMCPToolExecutor,
}

@classmethod
def get_executor(cls, tool_type: ToolType, **kwargs) -> ToolExecutor:
    executor_class = cls._executor_map.get(tool_type, SandboxToolExecutor)
    return executor_class(**kwargs)
```

- 这个映射把“工具是什么”和“怎么执行”解耦；新增工具类型只需要注册执行器。
- 默认分支是 `SandboxToolExecutor`，这是一个安全默认：未知类型不会在服务进程里直接跑。

沙箱执行器最关键的两个动作是“深拷贝并移除嵌套工具”和“执行前后比对内存”。工具对状态的合法修改只能通过返回的 `agent_state` 走 `AgentManager.update_memory_if_changed_async`。

```python
# letta/services/tool_executor/sandbox_tool_executor.py
if agent_state:
    orig_memory_str = agent_state.memory.compile(llm_config=agent_state.llm_config)

agent_state_copy = agent_state.__deepcopy__()
agent_state_copy.tools = []
agent_state_copy.tool_rules = []

tool_execution_result = await sandbox.run(agent_state=agent_state_copy)

if agent_state:
    new_memory_str = agent_state.memory.compile(llm_config=agent_state.llm_config)
    assert orig_memory_str == new_memory_str, "Memory should not be modified in a sandbox tool"

if tool_execution_result.agent_state is not None:
    await AgentManager().update_memory_if_changed_async(
        agent_state.id, tool_execution_result.agent_state.memory, actor
    )
```

- 断言保护的是**原对象**：沙箱拿到的是拷贝，工具不能通过引用直接改服务进程里的 `AgentState`。
- 有意修改必须显式返回，并由执行器写回；这让“工具执行”和“状态提交”之间有一个可审计的边界。

实际本地路径是 `AsyncToolSandboxLocal`：它始终启动子进程，默认 `tool_sandbox_timeout=180` 秒，环境变量会合并 agent secrets。它和 E2B/Modal 的差别是隔离强度，不是“有没有沙箱”这个二元判断。

```python
# letta/services/tool_sandbox/local_sandbox.py, AsyncToolSandboxLocal._execute_tool_subprocess
log_event(name="start subprocess")
process = await asyncio.create_subprocess_exec(
    python_executable,
    temp_file_path,
    env=env,
    cwd=cwd,
    stdout=asyncio.subprocess.PIPE,
    stderr=asyncio.subprocess.PIPE,
)
try:
    stdout_bytes, stderr_bytes = await asyncio.wait_for(
        process.communicate(), timeout=tool_settings.tool_sandbox_timeout
    )
except asyncio.TimeoutError:
    if process.returncode is None:
        process.terminate()
        try:
            await asyncio.wait_for(process.wait(), timeout=5)
        except asyncio.TimeoutError:
            process.kill()
    raise TimeoutError(
        f"Executing tool {self.tool_name} timed out after "
        f"{tool_settings.tool_sandbox_timeout} seconds."
    )
```

- 子进程隔离的是 Python 解释器和 `sys.path`，不是文件系统、网络或操作系统用户；它仍以服务进程的用户身份运行。
- 超时只保证进程被终止，不保证它写过的文件或外部副作用被撤销。需要强隔离时，应把 `tool_settings.sandbox_type` 指向 E2B，或在支持时启用 Modal。

审批是另一条边界。`_handle_ai_response` 把工具调用拆成“需要审批”和“可以直接执行”两组；只要存在需要审批的调用，就写入一条 `role=approval` 的消息并停止本轮，返回 `requires_approval`。

```python
# letta/agents/letta_agent_v3.py, _handle_ai_response
client_tool_names = {ct.name for ct in self.client_tools} if self.client_tools else set()
requested_tool_calls = [
    t for t in tool_calls
    if tool_rules_solver.is_requires_approval_tool(t.function.name)
    or t.function.name in client_tool_names
]
allowed_tool_calls = [
    t for t in tool_calls
    if not tool_rules_solver.is_requires_approval_tool(t.function.name)
    and t.function.name not in client_tool_names
]
if requested_tool_calls:
    approval_messages = create_approval_request_message_from_llm_response(
        agent_id=self.agent_state.id,
        model=self.agent_state.llm_config.model,
        requested_tool_calls=requested_tool_calls,
        allowed_tool_calls=allowed_tool_calls,
        reasoning_content=content,
        step_id=step_id,
        run_id=run_id,
    )
    return (
        (initial_messages or []) + approval_messages,
        False,
        LettaStopReason(stop_reason=StopReasonType.requires_approval.value),
    )
```

- 审批请求是持久化消息，不是内存里的 future；服务重启后仍能通过消息 id 恢复。
- 被拒绝的调用不会执行，而是生成一条错误 tool return 回填给模型，循环继续。这个“拒绝也继续”的行为是有意的，让模型有机会解释或换方案。

自己实现时，先定义 `ToolRule` 的纯接口 `get_valid_tools(history, available, last_output)`，再做三个执行器：核心、沙箱、远程。最小安全基线是：未知工具拒绝、危险工具审批、沙箱子进程加超时、工具结果截断。不要把所有工具都塞进服务进程，也不要把“有沙箱”误认为“不可信代码安全”。

## 核心运行链路

下面四条链路都从真实入口出发，沿用全景表中的组件名。每条链路只回答一个问题，不重复前文的组件细节。

### 链路一：创建 Agent 与首条系统消息

这条链路回答“一个新 agent 的上下文是怎么来的”。

```mermaid
sequenceDiagram
    accTitle: 创建 Agent 与首条系统消息
    participant C as 客户端
    participant R as 路由
    participant M as AgentManager
    participant P as 提示词编译器
    participant D as 数据库
    C->>R: POST /v1/agents
    R->>M: create_agent_async
    M->>D: 写 agent 与关系
    M->>P: 编译系统消息
    P-->>M: 系统消息文本
    M->>D: 写消息指针
    M->>D: 写 messages
    Note over M,D: 两步不在同一事务
    M-->>C: 返回 AgentState
```

`AgentManager.create_agent_async` 先校验模型与块，创建 Block、解析工具、写 `agents` 与 pivot 表；然后 `_generate_initial_message_sequence_async` 调 `PromptGenerator.compile_system_message_async`，对 `letta_v1_agent` 只返回系统消息。

不变量是“`message_ids[0]` 必须是系统消息”。`_prepare_in_context_messages_no_persist_async` 在上下文为空时直接抛错，说明这个位置不是可选的。代价是创建链路有两个提交点：agent 行 + 指针先提交，消息行后提交；如果第二步失败，指针会悬空。复现时可以把两步放进同一个事务，或者在失败时删除刚创建的 agent。

### 链路二：非流式消息与工具循环

这条链路回答“一次 POST 如何变成多步工具调用”。

```mermaid
sequenceDiagram
    accTitle: 非流式消息的端到端调用
    participant C as 客户端
    participant R as 路由
    participant L as V3 循环
    participant A as 模型适配层
    participant T as 工具执行器
    participant D as 数据库
    C->>R: POST 消息
    R->>L: step
    L->>D: 读取上下文
    L->>A: 发起模型请求
    A-->>L: 工具调用与用量
    L->>T: 执行工具
    T-->>L: 工具结果
    L->>D: 检查点消息
    L-->>C: LettaResponse
```

`step` 先 `_initialize_state` 重置 `should_continue`、`stop_reason`、`response_messages`，再按 `message_ids` 装载上下文。每个 step 结束后，`_checkpoint_messages` 写新消息并更新指针；外层 `for` 根据 `should_continue` 决定是否再调一次模型。

不变量是“**模型每次只能看到一个完整的上下文快照**”。工具返回必须先变成一条 `tool` 消息并进入 `messages`，下一次 LLM 请求才能看到它；不能在内存里把结果拼进 prompt 而不落库。复现时，先实现单步“请求 → 工具 → 回填 → 再请求”，再考虑并行工具和流式；不要一开始就把所有分支写进一个函数。

### 链路三：流式 SSE 与终态

这条链路回答“token 和完整消息分别什么时候到客户端”。

```mermaid
sequenceDiagram
    accTitle: SSE 流式路径与终态
    box 服务端
        participant R as 路由
        participant S as 流服务
        participant L as V3 循环
        participant D as 数据库
        participant X as Redis
    end
    participant C as 客户端
    C->>R: POST streaming
    R->>S: create_agent_stream
    S->>X: 按需加会话锁
    S->>L: 启动 stream
    L->>D: 检查点消息
    L-->>S: SSE 数据块
    S-->>C: 转发数据块
    S->>D: 更新 Run 终态
    S->>X: 按需释放
    S-->>C: 发送 DONE
```

`LettaAgentV3.stream` 对每个 chunk 直接 `yield f"data: {chunk.model_dump_json()}\n\n"`；完整消息的检查点发生在 yield 之前。token 级流式则由 adapter 在 LLM 调用过程中即时产出，所以“token 可能先于最终检查点”是正常现象。

不变量是“**流必须有终态**”。正常路径发 `stop_reason`、`usage`、`[DONE]`；如果流结束却没有 `[DONE]`，`_create_error_aware_stream` 会合成一个 `stream_incomplete` 错误并补发 `[DONE]`，避免客户端永久挂起。后台模式还需要 Redis：没有 Redis 时 `create_agent_stream` 直接抛服务不可用。

会话锁不是默认开启的。路由的 `send_message` 没有传 `should_lock`，所以普通单 agent 请求不加锁；conversation 或显式开启的路径才会用 Redis 锁。锁在 Run 进入 `completed`/`failed`/`cancelled` 终态时由 `RunManager.update_run_by_id_async` 释放。

### 链路四：审批暂停与恢复

这条链路回答“工具需要人批准时，服务端怎么暂停，又怎么继续”。

```mermaid
sequenceDiagram
    accTitle: 工具审批的暂停与恢复
    participant C as 客户端
    participant L as V3 循环
    participant S as 规则求解器
    participant D as 数据库
    C->>L: 发送消息
    L->>S: 检查审批规则
    S-->>L: 需要审批
    L->>D: 写入审批消息
    L-->>C: 返回待审批
    C->>L: 提交批准或拒绝
    L->>D: 读取审批消息
    L->>S: 回填审批结果
    alt 批准
        L->>L: 执行工具
    else 拒绝
        L->>L: 生成错误工具结果
    end
    L-->>C: 继续轮次
```

审批请求以 `role=approval` 的消息持久化，里面带 `tool_calls`；客户端下一次提交的消息 `role=approval`，带 `approvals` 列表。`_step` 在消息末尾检测到 approval request/response 后，直接走 `_handle_ai_response`，不再调用 LLM。

不变量是“**审批结果必须对应到具体的 tool_call_id**”。批准的工具进入执行；拒绝的工具生成一条错误 `tool` 消息，模型看到拒绝原因后继续。HTTP 层把待审批映射成 `409 PENDING_APPROVAL`，流式层则用 `stop_reason=requires_approval` 结束当前流。

审批没有看到自动超时或过期字段；材料未说明是否有外部 TTL 清理。复现时要自己加一个 `expires_at` 或清理任务，否则待审批消息会一直留在上下文里。

## 关键机制与设计取舍

### 机制：检查点与失败回滚

这张图回答“消息、指针、Step 状态三者谁先写，失败会留下什么”。

```mermaid
flowchart TD
    accTitle: 检查点写入与失败窗口
    A[模型返回并执行工具]:::core --> B[写 Step 成功]:::core
    B --> C[写消息]:::core
    C --> D[更新 message_ids]:::core
    D --> E([向客户端产出]):::ok
    C -->|失败| F[消息未写入]:::danger
    D -->|失败| G[消息孤儿]:::warn
```

`_checkpoint_messages` 的顺序是：先给消息补 `step_id`/`run_id`/`conversation_id`，再 `create_many_messages_async`，然后更新 `agent.message_ids` 或 conversation 的上下文表，最后更新内存里的 `in_context_messages`。

```python
# letta/agents/letta_agent_v3.py, _checkpoint_messages
for message in new_messages:
    message.step_id = step_id
    message.run_id = run_id
    message.conversation_id = self.conversation_id

await self.message_manager.create_many_messages_async(
    new_messages,
    actor=self.actor,
    run_id=run_id,
    project_id=self.agent_state.project_id,
    template_id=self.agent_state.template_id,
)

if self.conversation_id:
    # 省略 conversation_messages 分支
    ...
else:
    await self.agent_manager.update_message_ids_async(
        agent_id=self.agent_state.id,
        message_ids=[m.id for m in in_context_messages],
        actor=self.actor,
    )
    self.agent_state.message_ids = [m.id for m in in_context_messages]

self.in_context_messages = in_context_messages
```

- 两个写操作由不同 manager 执行，各自打开 session；从代码看没有共享同一个事务。因此“消息已写、指针未更新”会留下孤儿消息，“指针已更新、消息未写”则更糟。
- 没有通用幂等键：普通同步 POST 重试会再写一遍用户消息和 assistant 消息。`otid` 主要用于流式请求的重复恢复，不是消息表的唯一约束。

这里的设计取舍是**用“先写事实、后换视图”换取可恢复性**，但没有做到严格原子。更稳的做法是把“消息插入 + 指针更新”放进一个事务，或者给 `message_ids` 加版本号并做 CAS；代价是写放大和冲突处理。单机、低并发场景可以接受现状；多租户或同 agent 并发场景不应直接复用。

### 机制：滑动窗口压缩

这张图回答“超过上下文阈值后，哪些消息被摘要、哪些保留”。

```mermaid
flowchart TD
    accTitle: 上下文压缩的判定路径
    A[超过阈值]:::warn --> B[选边界并摘要]:::core
    B --> C[重建系统消息]:::core
    C --> D{低于阈值}:::warn
    D -->|是| E([继续请求]):::ok
    D -->|否| F[改为全量摘要]:::danger
    F --> D
```

压缩入口是 `compact_messages`，默认模式 `sliding_window`。`summarize_via_sliding_window` 从系统消息之后开始找边界：只允许 assistant 或带 tool_calls 的 approval 作为切点，避免把一次工具调用和它的返回拆开。

```python
# letta/services/summarizer/summarizer_sliding_window.py
system_prompt = in_context_messages[0]
goal_tokens = (1 - summarizer_config.sliding_window_percentage) * agent_llm_config.context_window
approx_token_count = agent_llm_config.context_window
eviction_percentage = summarizer_config.sliding_window_percentage

while approx_token_count >= goal_tokens and eviction_percentage < 1.0:
    eviction_percentage += 0.10
    message_cutoff_index = round(eviction_percentage * total_message_count)
    assistant_message_index = next(
        (
            i
            for i in reversed(range(1, message_cutoff_index + 1))
            if i < len(in_context_messages)
            and is_valid_cutoff(in_context_messages[i])
        ),
        None,
    )
    if assistant_message_index is None:
        continue
    post_summarization_buffer = [
        system_prompt, *in_context_messages[assistant_message_index:]
    ]
    approx_token_count = await count_tokens(
        actor, agent_llm_config, post_summarization_buffer
    )

messages_to_summarize = in_context_messages[1:assistant_message_index]
summary_message_str = await simple_summary(
    messages=messages_to_summarize,
    llm_config=llm_config,
    actor=actor,
    prompt=summarizer_config.prompt,
    # 省略 telemetry/billing 参数
)
updated_in_context_messages = in_context_messages[assistant_message_index:]
return summary_message_str, [system_prompt, *updated_in_context_messages]
```

- 默认 `sliding_window_percentage=0.30`，循环先加 0.10，所以第一次实际从 40% 位置找切点；目标是压缩后低于 70% 上下文。找不到 assistant/approval 边界时会继续提高驱逐比例，超过 100% 则回退到全量摘要。
- `compact_messages` 最终把结果拼成 `[system, summary, ...保留消息]`；摘要消息的 role 可以是 `summary`（新行为）或 `user`（旧行为）。它还会重新计算 token；如果仍超过阈值，先尝试全量摘要，再检查是不是系统提示本身超窗。

阈值有一个值得注意的文档/实现不一致：`letta/services/summarizer/thresholds.py` 的注释说 GPT-5 用 90%、其他模型 100%，但函数体统一返回 `context_window * SUMMARIZATION_TRIGGER_MULTIPLIER`，而常量是 `0.9`，且 `force_proactive` 参数没有参与分支。因此当前快照的实际行为是**统一按 90% 触发**；本文按函数体描述，不把注释当成行为。

压缩是有损的：摘要会丢掉原始措辞和部分工具细节，且摘要本身也占 token。它适合长对话，不适合需要逐字审计的场景。复现时至少保留三个边界：系统消息不可压缩；pending approval 不能驱逐；摘要后必须重新编译系统提示并再计一次 token。

### 机制：工具规则状态机

这张图回答“一次工具调用在什么条件下继续、暂停或结束”。它把分散在 `_decide_continuation`、审批分支和 `max_steps` 里的判断合成一个状态机。

```mermaid
stateDiagram-v2
    accTitle: 工具规则驱动的轮次状态
    [*] --> 准备
    准备 --> 模型调用: 有上下文
    模型调用 --> 解析: 收到响应
    解析 --> 结束: 无工具调用
    解析 --> 规则判定: 有工具调用
    规则判定 --> 审批等待: 需审批
    规则判定 --> 执行: 直接允许
    规则判定 --> 模型调用: 违规回填
    审批等待 --> 执行: 已批准
    审批等待 --> 模型调用: 拒绝回填
    执行 --> 模型调用: 继续
    执行 --> 结束: 终止规则
    模型调用 --> 压缩: 超出窗口
    压缩 --> 模型调用: 重试
    压缩 --> 结束: 压缩失败
    结束 --> [*]
```

| 状态 | 触发条件 | 关键动作 | 出口 / 约束 |
| --- | --- | --- | --- |
| 准备 | 请求进入 | 加载 `AgentState` 和上下文消息 | 进入模型调用；上下文为空会抛错 |
| 模型调用 | 上下文就绪 | 构建 provider 请求并调用 adapter | 正常进入解析；上下文超窗进入压缩 |
| 解析 | 收到响应 | 提取 `tool_calls`、`content`、`usage`、`finish_reason` | 无工具调用直接结束；有工具调用进入规则判定 |
| 规则判定 | 存在工具调用 | 计算允许集、检查 approval/terminal/required 规则 | 需审批进入审批等待；允许进入执行；违规回填后继续 |
| 审批等待 | `requires_approval` | 持久化 approval 消息并停止本轮 | 批准后执行；拒绝后生成错误 tool return 并继续；材料未说明自动超时 |
| 执行 | 工具被允许或已批准 | 执行器运行工具并生成 `ToolExecutionResult` | 默认继续；终止工具结束；外层 `max_steps` 兜底 |
| 压缩 | 上下文超过阈值或 LLM 报超窗 | 摘要、重建系统消息、重新计 token | 成功回到模型调用；系统提示本身超窗则失败结束 |
| 结束 | 得到 `stop_reason` | 发终态块、`[DONE]`、更新 Run | 终态不可逆；失败/取消也走终态 |

```python
# letta/agents/letta_agent_v3.py, _decide_continuation
continue_stepping = True
if tool_call_name is None:
    uncalled = tool_rules_solver.get_uncalled_required_tools(
        available_tools=set([t.name for t in agent_state.tools])
    )
    if uncalled and not is_final_step:
        return True, "required tool missing", None
    if finish_reason == "length":
        return False, None, LettaStopReason(StopReasonType.max_tokens_exceeded)
    return False, None, LettaStopReason(StopReasonType.end_turn)
else:
    if tool_rule_violated:
        continue_stepping = True
    else:
        tool_rules_solver.register_tool_call(tool_call_name)
        if tool_rules_solver.is_terminal_tool(tool_call_name):
            stop_reason = LettaStopReason(StopReasonType.tool_rule)
            continue_stepping = False
        # 简化：省略 child/continue 规则分支
        if is_final_step:
            continue_stepping = False
            stop_reason = LettaStopReason(StopReasonType.max_steps)
        else:
            uncalled = tool_rules_solver.get_uncalled_required_tools(
                available_tools=set([t.name for t in agent_state.tools])
            )
            if uncalled:
                continue_stepping = True
                stop_reason = None
    return continue_stepping, None, stop_reason
```

- 这条状态机的核心不变量是“**只有工具调用能触发继续**”。没有工具调用时，即使模型还想说话，循环也结束；`RequiredBeforeExitToolRule` 是唯一的反向约束。
- 规则违规不会抛异常终止，而是生成错误结果并继续，让模型看到反馈后自我修正；终止工具和 `max_steps` 才是硬停。
- 当前 `step/stream` 调用 `_step` 时没有传 `remaining_turns`，所以 `_decide_continuation` 里的 `is_final_step` 分支主要是防御性逻辑；实际最大步数由外层 `for i in range(max_steps)` 兜底。

自己实现时，先写一个纯函数 `decide(has_tool_call, tool_name, violated, terminal, required_uncalled, final_step)`，返回 `(continue, stop_reason)`；把副作用留给调用方。这样规则可以单测，状态机也不会被 provider 分支污染。

### 机制：沙箱信任边界

这张图回答“工具代码到底在哪里跑，谁能改 agent 状态”。

```mermaid
sequenceDiagram
    accTitle: 沙箱工具的执行与内存校验
    participant L as 循环
    participant M as 工具管理器
    participant E as 沙箱执行器
    participant S as 子进程
    participant A as AgentManager
    L->>M: 提交工具调用
    M->>E: 按类型分发
    E->>E: 深拷贝并移除工具
    E->>S: 写入脚本并执行
    S-->>E: 返回结果与状态
    E->>E: 校验内存未变
    E->>A: 持久化合法内存变更
    E-->>L: 返回 ToolExecutionResult
```

本地执行路径的边界是“**同用户子进程 + 环境变量注入 + 超时**”，不是容器。`AsyncToolSandboxLocal` 把生成的脚本写到 sandbox 目录，用 `sys.executable` 或 venv 的 Python 启动子进程，`cwd` 是 sandbox 目录，超时由 `tool_settings.tool_sandbox_timeout` 控制（默认 180 秒）。子进程能访问服务进程能访问的文件系统与网络，除非外层再套容器/VM。

```python
# letta/services/tool_sandbox/local_sandbox.py, AsyncToolSandboxLocal._execute_tool_subprocess
process = await asyncio.create_subprocess_exec(
    python_executable,
    temp_file_path,
    env=env,
    cwd=cwd,
    stdout=asyncio.subprocess.PIPE,
    stderr=asyncio.subprocess.PIPE,
)
try:
    stdout_bytes, stderr_bytes = await asyncio.wait_for(
        process.communicate(), timeout=tool_settings.tool_sandbox_timeout
    )
except asyncio.TimeoutError:
    if process.returncode is None:
        process.terminate()
        try:
            await asyncio.wait_for(process.wait(), timeout=5)
        except asyncio.TimeoutError:
            process.kill()
    raise TimeoutError(
        f"Executing tool {self.tool_name} timed out after "
        f"{tool_settings.tool_sandbox_timeout} seconds."
    )
```

- 环境变量会包含 agent 级 secrets；这既是工具能调用外部服务的原因，也是泄露面。不要把不该给工具的网络凭据放进 agent secrets。
- 内存断言只能防止“原对象被就地修改”，不能防止工具在子进程里写文件、发请求或改外部数据库；这些副作用不在事务里。

E2B/Modal 的取舍是“隔离更强、依赖外部服务、冷启动更慢”。`SandboxToolExecutor` 在工具 metadata 请求 Modal 且配置启用时优先 Modal，否则按 `tool_settings.sandbox_type` 走 E2B 或本地。对不可信代码，至少要用容器/VM 级隔离；对可信的内部工具，本地子进程加超时和审计可能足够。

## 实践建议与设计启示

### 最小可复现骨架

如果要复刻一套简化版，不必先搬 100 多个文件。先按下面的模块切开，保证每层只有一个职责：

```text
agent-server/
  api/        # POST /messages、SSE 编码、Run 生命周期
  runtime/    # step/stream、should_continue、stop_reason
  memory/     # Block、compile、system message 重建
  tools/      # 规则求解、执行器注册、沙箱子进程
  store/      # agent、message、block、step、run
  llm/        # provider adapter、usage/tool_call 归一化
```

最小实现只需要五个类型：`AgentState`、`Block`、`Message`、`ToolCall`、`ToolResult`；三个接口：`load_context`、`invoke_llm`、`execute_tool`；一个循环：`while step < max_steps and should_continue`。

```python
# 简化示意，不是仓库 API；用于说明最小状态机
@dataclass
class AgentState:
    id: str
    system: str
    blocks: list[Block]
    message_ids: list[str]

async def run_turn(state, user_msg, store, llm, tools):
    messages = await store.load_messages(state.message_ids)
    system = compile_system(state)  # blocks -> memory_blocks -> system
    messages.append(await store.append_user(state, user_msg))
    for _ in range(MAX_STEPS):
        response = await llm.complete(system, messages, tools.schemas())
        if not response.tool_calls:
            await store.append_assistant(state, response)
            return response
        for call in response.tool_calls:
            result = await tools.execute(call, state)
            await store.append_tool(state, result)
        await store.checkpoint(state, messages)
    return stop_with("max_steps")
```

- 先保证“无工具调用 → 结束；有工具调用 → 执行并回填”这条主路径，再加审批、并行工具、压缩。
- 用一个边界案例验证：工具执行到一半进程被杀，重启后 `message_ids` 是否只包含已提交的消息？如果会包含半个工具结果，检查点顺序就有问题。

### 接入与部署

归档分支自带 `compose.yaml`：Postgres/pgvector、Letta 服务、nginx。服务镜像暴露 8283，compose 也映射了 8083/8283；nginx 监听 80 和 8283，并把 API 反代到 `letta-server:8283`。

```mermaid
flowchart TD
    accTitle: 归档服务的部署边界
    C([客户端]):::entry --> N[反向代理]:::external
    N --> S[Letta 服务]:::core
    S --> P[(Postgres)]:::store
    S --> R[(Redis)]:::store
    S --> L[模型提供方]:::external
    S --> X[E2B 或 Modal]:::external
```

```bash
# 在归档分支的仓库根目录
docker compose up -d
# 直接访问 API
curl http://localhost:8283/v1/agents
# 或经 nginx
curl http://localhost/
```

```dotenv
# .env，字段名来自 compose.yaml / settings.py
LETTA_PG_URI=postgresql://letta:letta@letta-db:5432/letta
OPENAI_API_KEY=sk-...
# ANTHROPIC_API_KEY=...
# LETTA_PG_PORT=5432
```

- Postgres 承载 agent/message/block/step/run；Redis 不是所有请求的硬依赖，但后台流、会话锁和重复请求恢复需要它。
- 本地沙箱默认是子进程；要跑不可信工具，显式配置 E2B 或 Modal，不要依赖“sandbox”这个名字。
- 这套 compose 是**复现归档 V1** 的路径，不是新项目部署建议；新项目应使用 `letta-code` 和 App Server。

### 选型：什么时候仍然读它

```mermaid
flowchart TD
    accTitle: 是否应该使用归档 V1
    A([新项目]):::entry --> B{需要现行维护}:::core
    B -->|是| C[Letta Code 或 App Server]:::ok
    B -->|否| D{只维护 V1}:::warn
    D -->|是| E[使用 archive 分支]:::ok
    D -->|否| F[不要选用]:::danger
```

| 场景 | 选择 | 理由 / 代价 |
| --- | --- | --- |
| 新生产 Agent、需要当前 SDK/CLI/通道 | `letta-code` + App Server | 有维护与安全更新；但协议是 WebSocket，不是本文的 REST/SSE |
| 维护旧 V1 REST 客户端 | `archive` 分支 | 接口与模型匹配；但已冻结，不能指望新功能 |
| 学习有状态 Agent 服务端设计 | `archive` 分支 | 源码完整、边界清晰；但要接受它是历史实现 |
| 只想嵌入一个记忆层 | 参考 `mem0` 等专用记忆项目 | 不必承担整个 Agent 服务端的运行时与工具沙箱 |

### 排障：从症状到下一步

```mermaid
flowchart TD
    accTitle: 常见故障的排查顺序
    A([请求异常]):::entry --> B{收到首块}:::core
    B -->|是| C[查 error 事件]:::warn
    B -->|否| D{HTTP 状态}:::core
    D -->|409| E[处理审批]:::warn
    D -->|5xx| F[查数据库与模型]:::danger
    C --> G[查 Run 终态]:::warn
    E --> G
    F --> G
```

| 症状 | 先看什么 | 说明 / 下一步 |
| --- | --- | --- |
| `409 PENDING_APPROVAL` | 最后一条 `role=approval` 消息 | 提交带 `approvals` 的审批响应；检查 tool_call_id 是否匹配 |
| SSE 一直不结束 | 是否收到 `[DONE]`、Run 状态 | 正常应发 `stop_reason`、`usage`、`[DONE]`；无终态时流层会合成 `stream_incomplete` |
| `context_window_overflow_in_system_prompt` | 系统提示本身的大小 | 压缩救不了系统提示；减少块、工具 schema 或系统指令，或换更大窗口 |
| 工具超时 | `tool_sandbox_timeout`、工具代码 | 默认 180 秒；检查子进程是否卡住，必要时改用 E2B/Modal |
| 同 agent 并发后消息丢失 | `message_ids` 的写入顺序 | 指针是覆盖写；串行化同一 agent 的请求，或改用 conversation 隔离 |
| `Agent has no in-context messages` | `message_ids` 是否为空 | 检查创建链路是否在消息写入前失败；系统消息必须是 `message_ids[0]` |

### 设计启示

| 要点 | 可迁移结论 | 适用条件 / 代价 |
| --- | --- | --- |
| 状态外置 | 把 agent 的上下文、块、工具配置存成可重建的行，而不是进程内对象 | 需要额外的读写与序列化；换来重启恢复和多入口复用 |
| 有序消息视图 | 用 `message_ids` 表达“当前上下文”，消息行保持不可变 | 简单、易压缩；但指针覆盖写需要 CAS 或串行化 |
| 编译式记忆 | 块是源数据，系统提示是派生产物；只在不同时才重建 | 需要 diff/哈希；换来 prefix cache 和可审计性 |
| 确定性工具规则 | 允许集、终止、必须调用、审批都由服务端判定，不靠 Prompt | 规则复杂时可测试；但可能限制模型的自然工作流 |
| 检查点先于流式 | 完整消息先落库，再让客户端看到 | 降低“UI 已显示、服务端没存”的概率；不是严格原子 |
| 隔离匹配威胁模型 | 本地子进程适合可信工具；不可信代码用 E2B/Modal | 强隔离有冷启动和外部依赖；弱隔离必须配审批与审计 |

这些原则里，最值得迁移的是“**把 Agent 当成一个有状态服务，而不是一次函数调用**”。最不值得照搬的是并发与事务细节：`message_ids` 的覆盖写、创建 agent 的两段提交、缺少通用幂等键，都是这个历史实现里明确可改进的地方。

## 参考来源

### 相关高星 GitHub 仓库

- [letta-ai/letta-code](https://github.com/letta-ai/letta-code)：当前 Letta Code 的实现仓库，包含 agent harness、CLI/App Server 与通道集成；用来对照本文这套 legacy REST 服务端已经迁往何处。
- [letta-ai/letta-python](https://github.com/letta-ai/letta-python)：已弃用的 V1 Python API 客户端 `letta-client`， README 明确建议新项目改用 Agent SDK；适合对照本文 REST 接口的客户端形态。
- [mem0ai/mem0](https://github.com/mem0ai/mem0)：面向 Agent 的独立记忆层，采用抽取/存储式记忆，而不是 Letta 的块编译与工具编辑；适合比较“记忆服务”与“有状态 Agent 运行时”的边界。
- [e2b-dev/E2B](https://github.com/e2b-dev/E2B)：云端沙箱环境，可作为本文本地子进程执行器的强隔离替代；适合理解工具执行的威胁模型与隔离成本。

### 相关深度文章与官方资料

- [MemGPT: Towards LLMs as Operating Systems](https://arxiv.org/abs/2310.08560)：把上下文窗口类比为操作系统内存、用分层记忆和中断扩展上下文；是理解 Letta 记忆分层与步进循环源头的论文。
- [Letta Docs: Stateful agents](https://docs.letta.com/concepts/stateful-agents)：当前 Letta 对“有状态 Agent”的官方定义，说明 agent 拥有记忆、模型配置、工具与会话；可与本文 V1 的 `AgentState` 对照。
- [Letta Docs: App Server](https://docs.letta.com/self-hosting/app-server)：当前 App Server 的 WebSocket `/ws` 协议与运行模型；用来确认本文的 REST/SSE 服务端已经是上一代接口。
- [Letta Docs: Letta V1 SDK](https://docs.letta.com/guides/get-started/intro)：V1 SDK 的官方说明，页面自身标注 legacy/deprecated；适合核对本文所分析的 API 代际与迁移方向。
