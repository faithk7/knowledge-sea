---
slug: hermes-agent-durable-agent-runtime
title: Hermes Agent 源码导读：可恢复 Turn、工具轮次与会话权威
summary: 从 AIAgent 分阶段 turn loop、持久化工具轮次与 Gateway admission 状态机，拆解 Hermes Agent 如何把模型调用、工具副作用和跨进程会话恢复组织成可验证的运行时。
topics:
- agent-orchestration
- open-source
tags:
- architecture
- runtime
- state-machine
- orchestration
- ai-agent
language: zh
status: published
access: free
published_at: 2026-12-22T06:32:08Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/nousresearch/hermes-agent
  references:
  - https://deepwiki.com/nousresearch/hermes-agent
  generated_at: 2026-12-22T07:09:40.826Z
---

## 核心结论

- Hermes 的核心不是“模型加工具”的单层循环，而是把 **入口准入**、**Turn 编排**、**工具执行** 与 **canonical 持久化** 分开，由同一条 `AIAgent` 服务 CLI、Gateway、ACP 与 API。
- ==工具副作用之前，必须先提交工具调用轮次==；提交失败时宁可不执行工具，也不让进程内状态领先于可恢复的 transcript。
- 并发工具按完成顺序写库，却按调用顺序进入实时消息与 replay。
- Gateway 的 **admission** 是会话的单一写者：`queued → started → terminal`，owner 失联则 `unknown`，且不自动重放。
- 以上依据当前提交 `722ffa4` 的静态核验；具体断言与未核实边界见各组件小结和文末说明。

## 背景

Hermes Agent 是面向长期会话的开源 Agent 运行时：同一套 `AIAgent` 既服务终端，也服务消息平台、IDE 协议和 HTTP 客户端。它处理的是多轮模型调用、工具副作用、上下文压缩、跨进程恢复与并发输入。

这使“把循环写对”变成两个更难的问题：==谁有权写同一会话==，以及 **崩溃后如何判断哪些副作用已经发生**。当前仓库把这两个问题分别交给 Gateway 会话权威与工具轮次持久化协议。

## 深入分析

```mermaid
flowchart TD
  accTitle: 四节如何逐层深入
  N0["系统全景"]
  N1["核心组件"]
  N2["核心运行链路"]
  N3["关键机制"]
  N0 -->|解释职责与用法| N1
  N1 -->|串起一次 turn| N2
  N2 -->|展开四个约束| N3
```

下面四节从系统边界一路追到关键机制：**系统全景** 先给出组件与状态归属，**核心组件逐一拆解** 解释每个子系统的职责与用法，**核心运行链路** 用真实入口串起一次 turn，**关键机制与设计取舍** 再把最影响正确性的四个约束单独展开。

## 系统全景

以 Telegram 群里的一条任务为例：用户要求“扫描仓库里的 TODO 并修改 README”，同一条会话必须完成模型推理、文件读取与改写、结果回传；如果 Gateway 在工具执行中途重启，恢复后不能把已经执行的工具当成没发生。

此时系统同时受三条约束：会话只有一个 **canonical 写者**，工具副作用不可轻易重放，模型调用与平台连接都可能超时。

先看分层组件图：入口如何汇入网关、网关如何把 **已认领的 turn** 交给 `AIAgent`，以及哪些状态只归 `state.db` 所有。

```mermaid
flowchart TD
  accTitle: 一条消息如何穿过多进程组件
  subgraph Clients[客户端]
    C([CLI 与 ACP]):::entry
  end
  subgraph GatewayProc[长驻网关进程]
    GW[平台适配器]:::entry
    AUTH[会话权威]:::core
    RUN[TurnRunner]:::core
    AGENT[AIAgent]:::core
    TOOLS[工具运行时]:::core
  end
  subgraph Data[持久化]
    DB[(state.db)]:::store
  end
  subgraph Ext[外部]
    MODEL[模型与工具后端]:::external
  end
  C --> GW
  GW --> AUTH
  AUTH -->|claim| RUN
  RUN --> AGENT
  AGENT --> TOOLS
  AGENT --> MODEL
  TOOLS --> MODEL
  AUTH --> DB
  AGENT -->|flush| DB
```

客户端经 Gateway 把输入交给 `SessionAuthority`，写入 **持久化 admission** 后才被认领；`TurnRunner` 组装 `TurnContext` 并调用 `AIAgent`。模型与工具后端都在进程外，由工具运行时访问；turn 通过 Gateway 进程内的持久化 handle 写 transcript。

| 子系统 | 主要功能 | 关键组件与入口 | 调用方 / 依赖 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 入口与会话准入 | 接收平台消息与 RPC；幂等 admission、FIFO、授权、session 解析、结果投递 | `SessionAuthority`、`TurnRunner`、`Gateway` adapter | 平台 adapter、CLI/TUI、API 客户端；依赖 SQLite authority | `MessageEvent` 或 RPC → admission 行、`TurnContext`、平台回复 | `runtime_epoch`、`session_admissions`、`gateway_routing` | `gateway/session_authority.py`；`gateway/run_turn_runner.py`；`persistence/sqlite/authority/_admission_store.py` |
| Turn 编排与模型边界 | 租约、阶段调度、系统提示、provider 路由、API 调用、压缩/重试、最终回复 | `TurnFacadeMixin` → `conversation_loop` → `turn_*`；`prompt_builder`、`runtime_provider` | `TurnRunner`、batch、cron；依赖工具运行时与 persistence | 用户消息 + 历史 → `messages`、`final_response`、usage/error | `session_turn_leases`、会话级内存 `_LoopState`、transcript | `agent/turn_facade.py`；`agent/turn_facade_lease.py`；`agent/conversation_loop.py`；`agent/turn_*.py` |
| 工具运行时 | 注册 schema、可用性检查、参数校验、审批、插件 hook、并发执行、结果落盘 | `ToolRegistry`、`handle_function_call`、`tool_executor`、`ConcurrentBatchLanding` | `AIAgent`；依赖内置 handler、MCP、终端/浏览器等后端 | `tool_calls` → `tool` 消息、transcript 增量、工具事件 | 注册表单例、`tool.dispatch` 记录、transcript、结果 receipt | `tools/registry.py`；`tools/calls.py`；`agent/tool_executor.py`；`agent/tool_batch_publication.py` |
| 持久化与会话权威 | profile 隔离、懒绑定 backend、SQLite 事务、epoch/generation 围栏、未知状态恢复 | `Persistence` handle、`SQLiteBackend`、`SQLiteStore`、`SQLiteAdmissionRepository` | 所有应用层组件；由 Gateway 启动时接管 `runtime_epoch` | profile/session 请求 → 事务提交或 typed refusal | `state.db` 中的 sessions、messages、admissions、runtime ledger | `persistence_assembly.py`；`persistence/sqlite/_schema_ddl.py`；`persistence/sqlite/authority/` |

边界之所以这样划，是因为三个变化频率完全不同：平台协议经常增减，turn 阶段围绕模型能力演化，而 transcript 的 **写入契约** 必须保持稳定。若把平台 adapter 合进 `AIAgent`，核心 loop 会被传输协议污染；若让工具 handler 直接写库，任何并发和恢复策略都无法在单一位置审计。

```text
repo/
├── gateway/                  # 长驻入口：adapter、admission、turn 调度
│   └── session_authority.py  # 单一写者与队列状态
├── agent/
│   ├── conversation_loop.py  # turn 阶段主循环
│   ├── turn_facade_lease.py  # 跨进程租约
│   └── turn_tool_round.py    # 先落盘再执行工具
├── tools/
│   ├── registry.py           # 工具注册与 dispatch
│   └── calls.py              # hook、审批与调用编排
├── persistence/
│   └── sqlite/authority/     # admission、epoch 与事务围栏
└── persistence_assembly.py   # 按 profile 懒绑定 backend
```

| 边界 | 保留在内部 | 放到边缘 | 合并边界会引入的问题 |
| --- | --- | --- | --- |
| 入口 / 核心 | 会话身份、历史、metadata 的组装 | 平台 adapter、ACP、HTTP/SSE、TUI RPC | 同一 loop 分叉出多套历史规则，canonical 写入无法统一 |
| Turn / 工具 | 工具调用轮次、状态裁决、结果回灌 | 工具 schema、handler、审批策略、MCP 连接 | loop 需要理解每个后端细节，新增工具会改动核心控制流 |
| 运行时 / 持久化 | 内存消息、阶段状态、临时错误 | SQLite 事务、lease、admission、epoch/文件锁 | 崩溃后无法判断“已接受”与“已执行”，重试可能重复副作用 |

### 设计与实践：整体边界

- **组件层**：保留 `AIAgent` 作为窄腰，把平台协议留在入口、副作用留在工具 runtime、跨进程事实留在 `state.db`；不变量是“核心 loop 不直接写会话真相”，防住的是 UI 或适配器状态领先于 canonical transcript。
- **子系统层**：入口、编排、工具、存储各自拥有明确的状态所有权，共同保证“一个 turn 只有一个合法 writer、一个工具轮次先有持久化记录再有副作用”；取舍是接受额外持久化往返以换取可恢复性。
- **迁移实践**：适用条件是存在多个入口和不可重放工具；代价是持久化与 admission 状态机，更简单的替代是单进程、单入口且工具幂等时直接用内存循环。最小契约是“输入幂等键 + 单一写入者 + 状态可查询”；边界测试是同一请求提交两次，预期只产生一次执行。

## 核心组件逐一拆解

```mermaid
flowchart TD
  accTitle: 四块如何按共同结构拆解
  N0["入口"]
  N1["会话权威"]
  N2["Turn 编排"]
  N3["工具运行时"]
  N4["职责与边界"]
  N5["类型关系"]
  N6["调用证据"]
  N7["可迁移的小结"]
  N0 -->|先说明职责| N4
  N1 -->|先说明职责| N4
  N2 -->|先说明职责| N4
  N3 -->|先说明职责| N4
  N4 -->|再给类型关系| N5
  N4 -->|再给调用证据| N6
  N4 -->|再给可迁移小结| N7
```

下面按入口、会话权威、Turn 编排、工具运行时四块拆解。每块都先说明职责与边界，再给出类型关系、调用证据和可迁移的小结。

### 组件一：Gateway 入口与 TurnRunner

入口层的职责不是“跑模型”，而是把不同协议的消息变成一条 **可审计的 admission**，并在认领后构造一个带完整上下文的 `TurnContext`。它解决的是“消息从哪里来”和“会话当前由谁负责”，不决定 prompt 内容，也不直接执行工具。

```mermaid
classDiagram
  accTitle: 入口层如何把持久化准入转成一次 Turn
  class SessionAuthority {
    +epoch int
    +submit()
    +resolve_unknown()
  }
  class TurnRunner {
    -_approval_owner
    +_load_turn_history()
    +_run_conversation_with_approval()
  }
  class TurnContext {
    +session_id
    +history
    +run_generation
  }
  class AIAgent {
    +run_conversation()
  }
  SessionAuthority ..> TurnRunner : claim
  TurnRunner ..> TurnContext : read
  TurnRunner ..> AIAgent : run_conversation
```

`SessionAuthority` 写入带 `owner_epoch` 与 `generation` 的 **可审计 claim**，再让 `TurnRunner` 读 `TurnContext`；`history`、`session_id`、`run_generation` 缺一不可，有效性由 `_current_claim` 运行时检查。

入口至少有三种主要用法，共用同一条 `TurnRunner` 实现，但触发面和协议不同：

| 用法 | 触发条件 | 入口 | 输入 | 输出 / 副作用 |
| --- | --- | --- | --- | --- |
| 平台消息 | 聊天平台 adapter 收到新消息 | `Gateway` adapter → `SessionAuthority._admit_native_write` | 平台事件、用户身份、消息文本、`request_id` | 持久化 admission；认领后启动 turn 并投递回复 |
| 本地 / TUI / API | 客户端创建或恢复会话后提交 prompt | `SessionAuthority.submit` → `_submit` | `session_id`、`request_id`、文本与可选 surface 元数据 | 同一条 FIFO；客户端可订阅事件并回答 approval |
| 定时 / 自动化 | scheduler 或 webhook 触发 | Gateway / cron 路径 | job prompt、目标 session、附加 skills | 新 turn 或指定会话的 admission；结果按目标投递 |

```mermaid
flowchart TD
  accTitle: AIAgent 接收哪些字段
  N0["session_id"]
  N1["platform"]
  N2["persistence"]
  N3["AIAgent"]
  N0 -->|传给| N3
  N1 -->|传给| N3
  N2 -->|传给| N3
```

`_admit_native_write` 先解析 owner 与 retry，再调用 `admissions.admit`；`_build_fresh_agent` 把 `session_id`、`platform` 与 `persistence` 传给 `AIAgent`。

```python
# gateway/session_authority.py::SessionAuthority._admit_native_write（节选）
# 注释为讲解补充：入口先把当前 owner 与重投对账固定下来，再进入 admission 事务。
session_id = self._current_owner(session_id)
store = authority_persistence(self)
payload = reconcile_native_retry(
    store, principal_id=principal_id, session_id=session_id,
    request_id=request_id, payload=payload, raw=raw,
)
row, created = store.admissions.admit(
    epoch=self.epoch,
    principal_id=principal_id,
    session_id=session_id,
    request_id=request_id,
    payload=payload,
    gate=self.gate_refusal(fence),
    rewrite=rewrite.rewrite if rewrite is not None else None,
)
if rewrite is not None:
    rewrite.applied = created
return admission_row(row)
```

`admit` 在同一写事务里做 **幂等**、冲突、队列上限和 gate 检查，返回持久化行而非模型结果。`self.epoch` 是启动时捕获的 owner fence；被接管的旧 owner 会收到 `stale_epoch`，因此 ==admission 只能由当前 epoch 的 owner 写入==。

#### 设计与实践：入口层

- **组件层**：`TurnRunner` 只做上下文装配与结果交付，执行围栏由 `runtime_generation` 传入；不变量是旧 turn 不能覆盖新 claim，防住迟到结果写回错误 transcript。
- **子系统层**：adapter、authority、runner 共同保证“协议差异不进入核心 loop”；每层都要遵守 admission/settle 协议，代价是入口开发成本，换来了新增平台通常只改 adapter 与策略。
- **迁移实践**：适用于多个客户端操作同一会话；代价是多一层持久化与调度，更简单的替代是单客户端内存锁。最小契约是 `request_id` 幂等、`session_id` 稳定、`generation` 可校验；边界测试是旧 generation 的 settle 晚于新 claim，预期返回 `stale_generation` 且不覆盖新结果。

### 组件二：会话权威与持久化

```mermaid
flowchart TD
  accTitle: 消息如何变成可恢复事实
  N0["内存里的消息列表"]
  N1["会话权威"]
  N2["state.db"]
  N3["跨进程恢复"]
  N0 -->|转换| N1
  N1 -->|事务保存| N2
  N2 -->|支持恢复| N3
```

会话权威把“内存里的消息列表”变成 **可跨进程恢复的事实**：`state.db` 同时保存 sessions、messages、admission ledger、epoch 和 worker 记录。它的职责边界是事务、状态转换和围栏，不负责决定模型该说什么，也不负责工具具体做什么。

```mermaid
classDiagram
  accTitle: 会话权威与 SQLite 持久化的类型关系
  class Persistence {
    +scope
    +close()
    +require_open()
  }
  class SQLiteBackend {
    +open()
    +reopen()
    +close()
  }
  class SQLiteStore {
    +admissions
    +sessions
    +coordination
  }
  class SessionAuthority {
    +epoch int
    +submit()
    +resolve_unknown()
  }
  class SQLiteAdmissionRepository {
    +admit()
    +claim()
    +settle()
    +recover()
  }
  class SQLiteSessionRuntimeRepository {
    +begin_epoch()
    +current_epoch()
  }
  Persistence ..> SQLiteBackend : lazy bind
  SQLiteBackend ..> SQLiteStore : builds
  SessionAuthority ..> SQLiteAdmissionRepository : calls
  SQLiteAdmissionRepository ..> SQLiteSessionRuntimeRepository : fence
```

`Persistence` 首次访问属性时才经 `SQLiteBackend` 做 **懒绑定**；`SessionAuthority` 只调用 admission repository。epoch 接管由 runtime repository 负责，fence 由 `_epoch(conn, epoch)` 在写事务中检查。

`persistence_assembly.py` 用两种 handle 区分“共享可写”与“独立只读”，以 **引用计数** 管理生命周期；==handle 关闭后任何 repository view 都不再有效==，否则会得到 `persistence handle used after close`。

| 用法 | 触发条件 / 调用入口 | 示例输入 | 可观察输出 / 副作用 | 生命周期约束 |
| --- | --- | --- | --- | --- |
| 共享可写 handle | 应用启动或每轮访问 store | `open_persistence(profile_scope(home=...))` | 首次属性访问才绑定并打开 SQLite；可读写 | 同一 home 共享 backend，最后一个 handle 关闭才释放 |
| 只读 handle | 搜索、导出、检查等只读路径 | `open_persistence_reader(state_db_path)` | 不创建、不迁移、不修复；缺失或坏库抛 typed 错误 | 退出上下文即关闭自己的 backend |
| 显式关闭 | 组件完成一次使用 | `Persistence.close()` | 释放一次引用，操作幂等 | 关闭后任何 repository 访问触发 `persistence handle used after close` |

四张表把 turn 身份、判决与 transcript 连起来：`runtime_epoch` 是 store 级 fence，`sessions` 持有 generation，`session_admissions` 保存 claim 状态，`messages` 的自增 id 提供 `transcript_mark`。

```mermaid
erDiagram
  accTitle: 会话表与运行时围栏表的关系
  SESSIONS ||--o{ MESSAGES : contains
  SESSIONS ||--o{ SESSION_ADMISSIONS : queues
  RUNTIME_EPOCH ||--o{ SESSIONS : fences
  SESSIONS {
    string id PK
    int runtime_generation
    int runtime_revision
    string parent_session_id FK
  }
  MESSAGES {
    int id PK
    string session_id FK
    string role
    int active
  }
  SESSION_ADMISSIONS {
    int seq PK
    string admission_id UK
    string request_id
    string status
    string outcome
    int owner_epoch
    int generation
  }
  RUNTIME_EPOCH {
    int singleton PK
    int epoch
    string instance_id
  }
```

CHECK 约束把 `status` 限制为四个值；`started` 行必须同时有 `owner_epoch` 与 `generation`。`claim` 先拦截同会话的 `started / unknown` 或未退休 worker，再按 redirect 优先、`seq` 递增取 head。

```python
# persistence/sqlite/authority/_admission_store.py::claim_session_input（节选，置于 write 事务内）
# 注释为讲解补充：unknown 或运行中的 worker 会阻止后续 claim。
raise_gate(gate)
session = _session(conn, session_id)
blocked = conn.execute("SELECT status FROM session_admissions WHERE target_session_id=? AND status IN ('started','unknown')", (session_id,)).fetchall()
if any(row[0] == 'unknown' for row in blocked):
    raise AuthorityRefusal('unknown_execution')
from ..workers._runtime_workers import worker_states
workers = worker_states(conn, session_id)
if 'unknown' in workers:
    raise AuthorityRefusal('unknown_execution')
if blocked or workers:
    return None
row = conn.execute("SELECT * FROM session_admissions WHERE target_session_id=? AND status='queued' "
                   "ORDER BY (intent='redirect') DESC, seq LIMIT 1", (session_id,)).fetchone()
if head is not _ANY_HEAD and (row['admission_id'] if row is not None else None) != head:
    return False
if row is None:
    return None
# 同一事务里推进 generation，并为每行写入 claim 快照。
generation = session['runtime_generation'] + 1
conn.execute('UPDATE sessions SET runtime_generation=? WHERE id=?', (generation, session_id))
mark = conn.execute('SELECT COALESCE(MAX(id), 0) FROM messages').fetchone()[0]
changed = conn.execute(
    "UPDATE session_admissions SET status='started', owner_epoch=?, generation=?, "
    "transcript_mark=? WHERE admission_id=? AND status='queued'",
    (epoch, generation, mark, row['admission_id']),
)
if changed.rowcount != 1:
    raise AuthorityRefusal('stale_generation')
```

`claim` 把 head 置为 `started`，同时将 session 的 `runtime_generation` 加一，并记录 **高水位标记**（claim 时 `messages` 的最大 id）。这个标记让 settlement 能判断哪些行属于本 turn，分支或失败时只关闭自己的边界。

#### 设计与实践：会话权威

- **组件层**：核心设计是“所有写都过 epoch，所有 claim 带 generation，所有 terminal 带 outcome”；不变量是旧 owner 不能写、同一会话不能再被并发 claim，防住双执行与未关闭的 transcript 尾巴。
- **子系统层**：`Persistence`、`SQLiteStore`、`SessionAuthority` 分工让存储后端可替换，并把 FIFO 与未知围栏留在权威层；代价是每条写路径显式传 epoch/generation，不能当普通 CRUD。
- **迁移实践**：适用于同一会话被多进程或多实例访问；代价是 schema 与事务复杂度，单进程可用进程内锁简化。最小契约是“旧 epoch 写失败、迟到 settle 失败、unknown 阻断后续”；边界测试是模拟 owner 在 settle 前退出，预期重启后 head 为 `unknown`、follower 保持 `queued`，resolve 后 follower 执行一次。

### 组件三：AIAgent TurnLoop 与提示前缀

`AIAgent` 负责一轮的租约、提示恢复、模型请求、工具轮次、压缩与失败收尾。`run_agent.py` 是 **facade**，方法来自 **mixin**；`conversation_loop.py` 把控制流拆成多个 `turn_*.py`，阶段返回的 **verdict** 决定下一步。

```mermaid
classDiagram
  accTitle: Turn 编排中的入口类与运行状态
  class AIAgent
  class TurnFacadeMixin {
    +run_conversation()
    +chat()
  }
  class DurableTurnLease {
    +start()
    +refresh_tick()
    +release()
  }
  class ConversationLoop {
    <<module>>
    +run_conversation()
  }
  class LoopState {
    +messages
    +api_call_count
    +turn_exit_reason
  }
  class ToolRoundVerdict {
    +action
    +result
  }
  TurnFacadeMixin <|-- AIAgent : inherits
  TurnFacadeMixin ..> DurableTurnLease : admit
  TurnFacadeMixin ..> ConversationLoop : call
  ConversationLoop ..> LoopState : build
  LoopState ..> ToolRoundVerdict : consume
```

`AIAgent` 继承 `TurnFacadeMixin`：`run_conversation` 先取租约，再调 `conversation_loop.run_conversation`。后者构造 `_LoopState`，经 `_run_phase` 调 `turn_*.py`；`ToolRoundVerdict.action` 对应三态。

| 用法 | 触发条件 / 调用入口 | 示例输入 | 可观察输出 / 副作用 | 约束 |
| --- | --- | --- | --- | --- |
| 简化对话 | 调用方只关心最终文本 | `agent.chat("Fix the bug in main.py")` | 返回 `final_response` 字符串；内部仍完整执行 turn | 隐藏 messages、usage、error 等结构 |
| 完整 turn | CLI、Gateway、batch、cron | `agent.run_conversation(user_message, conversation_history, task_id=...)` | 返回 `messages`、`final_response`、usage/error 等；写 transcript、更新 lease | 先经 durable turn lease；结果带当前轮边界 |
| 阶段函数 | 主循环内部 | `_run_phase(run_tool_round, agent, state)` | 返回 `ToolRoundVerdict` 等 verdict，并回写 `_LoopState` | 按签名取字段；不向外暴露稳定 API |

```mermaid
flowchart TD
  accTitle: 主循环如何流转阶段
  N0["预处理"]
  N1["API 重试"]
  N2["响应归一化"]
  N3["工具轮次或文本收尾"]
  N4["finalize"]
  N0 -->|开始| N1
  N1 -->|重试后| N2
  N2 -->|进入| N3
  N3 -->|完成| N4
  N4 -->|下一轮| N0
```

主循环在“预处理 → API 重试 → 响应归一化 → 工具轮次或文本收尾 → finalize”之间循环。`_run_phase()` 按签名取字段并回写 verdict；新增阶段只需声明依赖，不必改巨型函数体。

```mermaid
flowchart TD
  accTitle: 一轮对话如何穿过阶段与工具轮次
  A([开始一轮]):::entry --> B[构造 TurnContext]:::core
  B --> C{预检通过}:::core
  C -->|是| D[模型与工具循环]:::core
  C -->|否| E[压缩或返回]:::warn
  D --> F{需要工具}:::core
  F -->|是| G[[工具轮次]]:::core
  F -->|否| H([finalize]):::ok
  G -->|继续| D
  G -->|终止| H
  E --> H
```

`run_preflight_gate` 超阈值即压缩，超时带 `compression_exhausted` 返回。有 `tool_calls` 进 `run_tool_round`，否则 `finish_text_response`；==`continue` 继续请求，`break` 或 `return` 结束本轮==。

```python
# agent/conversation_loop.py::_run_phase（节选）
# 注释为讲解补充：按签名传递局部状态，并只回写 verdict 中声明的字段。
def _run_phase(fn, agent, state, **extra):
    params = _PHASE_PARAMS.get(fn)
    if params is None:
        params = _PHASE_PARAMS[fn] = tuple(
            p for p in inspect.signature(fn).parameters if p != "agent"
        )
    verdict = fn(agent, **{
        n: extra[n] if n in extra else getattr(state, n) for n in params
    })
    latched = _LATCHED_VERDICT_FIELDS.get(getattr(fn, "__name__", ""), ())
    for f in fields(verdict):
        if f.name in ("action", "result"):
            continue
        value = getattr(verdict, f.name)
        if f.name not in latched:
            setattr(state, f.name, value)
        elif value:
            setattr(state, f.name, True)
    return verdict
```

`_run_phase` 让阶段签名成为依赖声明：按名取输入、按名回写 verdict。只有 `handle_api_error` 的 overflow 恢复标记是“只置 True、不清除”，其余字段一律覆盖。

系统提示的恢复服务于 **稳定前缀**：先看它在续聊与重建边界之间如何切换。

```mermaid
flowchart TD
  accTitle: 会话前缀在何时构建与何时失效
  A([首次会话]):::entry --> B[构建系统提示]:::core
  B --> C[(写入 sessions 行)]:::store
  D([下一轮]):::entry --> E{会话行可用}:::core
  E -->|是| F[恢复原字节]:::ok
  E -->|否| B
  F --> G[压缩或刷新时重建]:::warn
  G --> B
```

`_restore_or_build_system_prompt` 在身份匹配时复用已存 system prompt 与工具 pin；只有身份变化、refresh 或压缩才重建。`tools[]` 位于 system prompt 之前，顺序变化会让缓存从 token 0 失效。

::principle[系统提示只在明确失效点重建]

#### 设计与实践：TurnLoop

- **组件层**：核心设计是“阶段函数 + 显式状态对象 + 三态 verdict”；不变量是每个阶段只改声明的状态、每次退出都有 exit reason，防住巨型循环里状态丢失或无法定位的早退。
- **子系统层**：租约决定谁能写、阶段决定本轮做什么、前缀冻结决定模型成本；三者共同保证 turn 可取消、可重试且缓存稳定，`AIAgent` 只负责把 route 和消息格式交给对应 API mode。
- **迁移实践**：适用于 turn 包含多步重试、工具调用与可取消请求；代价是阶段数量与字段 discipline 成本，更简单的替代是单函数循环加少量 `if`。最小契约是“状态显式、退出有因、正常续聊时提示前缀字节稳定”；边界测试是构造 `continue / break / return` 三种 verdict，预期分别重入循环、finalize 或直接返回 result。

### 组件四：工具运行时

工具运行时的职责是把模型生成的 `tool_call` 变成 **受控的副作用**：查注册表、校验参数、跑插件 hook 与审批、调用 handler、把结果写回 transcript，并在并发时保持调用顺序。它不决定模型为什么选这个工具，也不替工具实现业务幂等。

```mermaid
classDiagram
  accTitle: 工具运行时的类型关系
  class ToolRegistry {
    +register()
    +dispatch()
    +get_definitions()
  }
  class ToolEntry {
    +name
    +toolset
    +schema
    +handler
    +check_fn
  }
  class _ToolCallRef {
    +call_id
    +name
    +args
  }
  class ConcurrentBatchLanding {
    +on_progress()
    +finish()
  }
  class ToolExecutor {
    <<module>>
    +execute_tool_calls_concurrent()
  }
  ToolRegistry *-- ToolEntry : stores
  ToolExecutor ..> ToolRegistry : dispatch
  ToolExecutor ..> ConcurrentBatchLanding : commit
  ToolExecutor ..> _ToolCallRef : wraps
```

`ToolEntry` 保存 schema、handler、可用性检查与 metadata；`_ToolCallRef` 绑定 `call_id` 与 trace，避免结果配对错位。dataclass 只保证字段存在；`check_fn` 与 `check_tool_args` 要运行时才成立。

工具运行时的主要用法共用同一条 **dispatch 链**，但触发条件不同：

| 用法 | 触发条件 | 入口 | 输入 | 输出 / 副作用 |
| --- | --- | --- | --- | --- |
| 单个工具 | 模型只返回一个 `tool_call` | `handle_function_call` → `ToolRegistry.dispatch` | 工具名、参数 JSON、task/session 上下文 | 一个 `tool` 消息；必要时写 transcript |
| 并行批次 | 多个可并行工具且无路径冲突 | `execute_tool_calls_concurrent` | 多个 `_ToolCallRef`、批次 deadline | 按调用顺序进入消息；超前完成行先写 `ahead` |
| Agent 级工具 | `todo_list`、`memory`、`session_search`、`delegate_task` | `tools/calls.py::_AGENT_LOOP_TOOLS` 拦截，`agent/inline_tool_executors.py` 执行 | 当前 agent 的内存/会话状态 | 不一定经过 registry handler，直接改变 agent 状态 |
| 审批 / 拦截 | 危险命令、策略拒绝、插件 block | `tools/calls.py::_pre_dispatch_guards`、`approval/` | 最终参数、session/approval 信息 | 返回 error 或等待人工；不调用 handler |

`tools/registry.py::dispatch` 是注册表工具的共同出口：**hosted refusal**、查 entry、参数校验都在 handler 之前完成；async handler 经 `run_async` 桥接，异常转为结构化 `tool_error`。模型因此不会拿到未处理的 Python exception。

```python
# tools/registry.py::ToolRegistry.dispatch（节选）
# 注释为讲解补充：hosted 拒绝、未知工具、参数校验都在 handler 之前返回。
def dispatch(self, name, args, *, scope=None, _before_handler=None, **kwargs):
    if refusal := hosted_tool_refusal(name):
        return tool_error(refusal)
    entry = self.get_entry(name, scope=scope)
    if not entry:
        return tool_error(f"Unknown tool: {name}")
    from tools.arg_validation import check_tool_args, flag_unknown_args
    refusal, unknown, valid = check_tool_args(entry, args)
    if refusal is not None:
        return refusal
    try:
        # 只传 handler 签名接受的上下文参数，避免插件被新字段破坏。
        kwargs = _kwargs_accepted_by(entry.handler, kwargs)
        def invoke():
            if _before_handler is not None:
                _before_handler()
            return entry.handler(args, **kwargs)
        async def invoke_async():
            return await invoke()
        result = run_async(invoke_async()) if entry.is_async else invoke()
        return flag_unknown_args(
            self._normalize_handler_result(name, result), name, unknown, valid
        )
    except ToolNotStarted as exc:
        return tool_error(str(exc))
    except Exception as exc:
        return tool_error(f"Tool execution failed: {type(exc).__name__}: {exc}")
```

校验失败或 hosted 拒绝时 handler 不会运行；异常被包装为模型可读错误，turn 不会直接崩溃。注册阶段另有约束：不同 toolset 的 **同名注册** 默认拒绝，插件覆盖内置还需显式许可，避免替换 `terminal` 或 `write_file`。

#### 设计与实践：工具运行时

- **组件层**：核心设计是“registry 发现与校验、executor 调度、landing 提交”；不变量是每个结果绑定唯一 `tool_call_id`，防住并发完成顺序污染模型看到的调用顺序。
- **子系统层**：注册、dispatch、审批、落盘共同保证结果可追溯且先持久化；代价是同一批次维护 `ahead`、slot 与 flush 状态，更简单的实现可只允许串行或整批事务。
- **迁移实践**：适用于一轮多个工具且模型按原顺序消费结果；代价是顺序状态机，更简单的替代是串行执行。最小契约是“`tool_call_id` 唯一、实时消息与 replay 同序、落盘失败不再投递”；边界测试是让第二个工具先返回、第一个后返回，预期实时消息与 replay 都按调用顺序可见。

## 核心运行链路

```mermaid
sequenceDiagram
  accTitle: turn 如何跨组件协作
  participant N0 as Gateway
  participant N1 as admission
  participant N2 as AIAgent
  participant N3 as 工具运行时
  participant N4 as 最终回复
  N0 ->> N1 : 变成
  N1 ->> N2 : 传递
  N2 ->> N3 : 执行工具
  N3 ->> N2 : 回灌结果
  N2 ->> N4 : 产出
```

前面四个组件在同一条链路上协作：Gateway 先把输入变成 admission，`AIAgent` 再把已认领的 turn 跑到最终回复，工具运行时在中间执行并回灌结果。下面用三条时序图拆开看，分别覆盖入口调度、工具回灌与重启恢复，避免把跨进程调度与 turn 内部循环混成一张图。

### 链路一：入站消息到已认领的 turn

先看正常成功路径：平台消息如何经过 admission、**FIFO 认领** 和 `TurnRunner`，最终把上下文交给 `AIAgent`。

```mermaid
sequenceDiagram
  accTitle: 平台消息如何进入会话权威并启动 turn
  participant C as 平台客户端
  participant G as Gateway
  participant A as SessionAuthority
  participant D as SQLite
  participant R as TurnRunner
  participant X as AIAgent
  C->>G: 发送平台消息
  G->>A: submit 输入
  A->>D: 写入 queued
  D-->>A: 返回 admission
  A-->>G: 返回接收回执
  Note over A: 调度器认领队列头
  A->>D: queued 转 started
  A->>R: 派发已认领任务
  R->>X: run_conversation
  X-->>R: 返回 turn 结果
  R->>A: settle 结果
  A->>D: 写 terminal 与结果
```

`submit` 回执只表示已接受，不代表模型已开始。认领时写入 `started` 与 `transcript_mark`，再把任务交给 `TurnRunner`；返回后由 `settle` 写回终态。图中的 `Note` 是异步分界。

```python
# gateway/run_turn_runner.py::TurnRunner._run_conversation_with_approval（节选）
# 注释为讲解补充：进入 agent 前再次检查 turn 是否已被放弃，避免准备阶段过期。
try:
    if turn_abandoned(ctx):
        raise TurnAbandoned(ctx.session_key)
    result = agent.run_conversation(api_message, **kwargs)
finally:
    agent._silence_marker_needs_reply = False
if captured is not None:
    incoming = max(0, (getattr(agent, 'session_prompt_tokens', 0) or 0) - before[0])
    outgoing = max(0, (getattr(agent, 'session_completion_tokens', 0) or 0) - before[1])
    captured['usage'] = {
        'input_tokens': incoming,
        'output_tokens': outgoing,
        'total_tokens': incoming + outgoing,
    }
    _settle_api_runtime_lock(agent, result, captured)
```

### 链路二：一次工具调用成功回灌

第二条链路聚焦 `AIAgent` 内部：模型返回 **tool_calls** 后，工具结果如何进入 transcript 并再次请求模型。

```mermaid
sequenceDiagram
  accTitle: 模型工具调用如何被持久化并回灌
  participant M as 模型服务
  participant X as AIAgent
  participant T as 工具运行时
  participant H as 工具 handler
  participant D as SQLite
  M-->>X: 返回 tool_calls
  X->>D: 先写 assistant 调用行
  D-->>X: 提交成功
  X->>T: 执行工具轮次
  T->>H: 调用 handler
  H-->>T: 返回结果
  T->>D: 写 tool 结果并 flush
  D-->>T: 提交成功
  T-->>X: 返回 tool 消息
  X->>M: 带结果再次请求
```

写 assistant 调用行发生在调用 handler 之前：写库失败时 handler 不会执行；handler 已执行但结果写库失败时，轮次停止投递，避免模型看到只存在于内存的结果。结果落盘成功后才回灌 `AIAgent` 并触发下一次模型请求。

### 链路三：重启后未知 admission 的恢复

失败与恢复路径更能说明 **admission 状态机** 的价值。下面的时序图假设 owner 在 settle 写入前崩溃，重启后的新 owner 恢复出 `unknown`，并阻塞后续 FIFO。

```mermaid
sequenceDiagram
  accTitle: 重启后未知 admission 如何阻塞并被解除
  participant O as 旧 owner
  participant D as SQLite
  participant N as 新 owner
  participant U as 用户或运维
  participant F as 后续输入
  O->>D: 开始 settle
  Note over D: 进程崩溃 事务回滚
  N->>D: 启动并 bump epoch
  D-->>N: started 转 unknown
  F->>N: 提交新输入
  N-->>F: 加入 queued 不执行
  U->>N: resolve_unknown
  N->>D: unknown 转 terminal
  D-->>N: 唤醒 follower
  N->>F: 执行后续 turn
```

旧 owner 崩溃后事务回滚，admission 保持 `started`；新 owner 的 `recover_session_inputs` 把它改为 `unknown`，后续 `claim` 抛 `unknown_execution`。只有 resolve 后才关闭 transcript 边界并释放 FIFO。

```python
# persistence/sqlite/authority/_admission_store.py::resolve_unknown_session_input（节选）
# 注释为讲解补充：只允许把仍处于 unknown 且 generation 匹配的行解析为终态。
if type(generation) is not int or row['status'] != 'unknown' or row['generation'] != generation:
    raise AuthorityRefusal('stale_generation')
from ..workers._runtime_workers import detached_hold_for_admission
members = [member for member in _execution_rows(conn, row) if member['status'] == 'unknown']
if any(detached_hold_for_admission(conn, member['admission_id']) is not None for member in members):
    raise AuthorityRefusal('unknown_execution', detail='detached_worker_unverified')
outcome = 'interrupted'
if _captured is not None and row['owner_epoch'] == epoch:
    outcome, stored = _captured
    if outcome not in ('completed', 'interrupted', 'failed'):
        raise AuthorityRefusal('invalid_params')
    for member in members:
        _store_result(conn, member, stored)
for member in members:
    conn.execute(
        "UPDATE session_admissions SET status='terminal',outcome=? WHERE admission_id=?",
        (outcome, member['admission_id']),
    )
# 解析不重放；同事务关闭 transcript 边界并写入终态。
```

## 关键机制与设计取舍

下面四项 **机制** 分别对应四个最容易在自研 Agent 中写错的地方：工具副作用与 transcript 的顺序、并发结果的顺序、重启后未知工作的处理、以及跨进程 turn 的执行权。

### 机制：工具轮次先持久化再执行

```mermaid
flowchart TD
  accTitle: 工具调用如何先落盘再执行
  N0["工具调用行"]
  N1["落盘"]
  N2["执行"]
  N3["落结果"]
  N0 -->|先落盘| N1
  N1 -->|再执行| N2
  N2 -->|再落结果| N3
```

读图目标：看清“工具调用行先落盘、再执行、再落结果”的主路径，以及两次写失败分别由谁终止。

```mermaid
flowchart TD
  accTitle: 工具调用为何必须先落盘再执行
  A([模型返回 tool_calls]):::entry --> B[组装 assistant 行]:::core
  B --> C{写入会话库}:::core
  C -->|失败| D[结束本轮并报错]:::danger
  C -->|成功| E[执行工具]:::async
  E --> F{写入工具结果}:::core
  F -->|失败| G[停止投递并报错]:::danger
  F -->|成功| H[进入下一轮模型]:::ok
```

`turn_tool_round` 在 `_execute_tool_calls` 之前 flush `assistant` 的 `tool_calls` 行；flush 返回 `False` 就报 `session_persistence_failed` 并 `break`，不执行工具。==先有记录，再有副作用==。

```python
# agent/turn_tool_round.py::run_tool_round（节选，_verdict 是函数内闭包）
# 注释为讲解补充：任何工具副作用之前先落 assistant(tool_calls) 行。
assistant_msg, duplicate_previous_interim = stage_tool_call_message(
    agent, assistant_message=assistant_message,
    finish_reason=finish_reason, messages=messages,
)
append_message(messages, assistant_msg)

try:
    _tool_turn_persisted = agent._flush_messages_to_session_db(
        messages, conversation_history
    )
except Exception as exc:
    _tool_turn_persisted = False
    agent._last_persistence_error_cause = classify_persistence_error(exc)
    logger.warning("Incremental tool-call persistence failed before execution: %s", exc)

if _tool_turn_persisted is False:
    # 禁止从进程内状态执行工具；否则崩溃恢复后会出现“工具做了但记录没有”。
    note_unsaved_round(agent)
    _turn_exit_reason = "session_persistence_failed"
    final_response = ""
    failed = True
    return _verdict("break")

if not duplicate_previous_interim:
    agent._emit_interim_assistant_message(assistant_msg)
```

```mermaid
sequenceDiagram
  accTitle: 如何防止恢复后重复调用
  participant N0 as 工具轮次
  participant N1 as 工具
  participant N2 as transcript
  participant N3 as 恢复
  N0 ->> N2 : 执行前同步写
  N0 ->> N1 : 执行工具
  N1 ->> N0 : 产生副作用
  N3 ->> N2 : 恢复时检查
  N3 ->> N1 : 避免重复调用
```

代价是每轮工具调用多一次 **同步写**；一次返回十个工具时，执行前也只写同一行 assistant。它防的是“工具已产生副作用、transcript 却没记录”，避免恢复后重复调用非幂等工具。

::success[执行前 flush 失败时 handler 不会被调用]

#### 设计与实践：先写后做

- **组件层**：`ToolRoundVerdict` 把控制流收敛为 `continue / break / return`；持久化失败走 `break`，因为无法证明工具未部分执行。不变量是调用行先于 handler 提交。
- **子系统层**：agent loop 与 session persistence 分工保证“transcript 证据先于副作用”，代价是每轮一次同步写；换来了崩溃后不重复调用非幂等工具。
- **迁移实践**：适用于文件写入、命令执行等不可重放工具；代价是提交延迟，更简单的替代是所有工具幂等并允许重放。最小契约是 `tool_call_id` 关联与“提交成功才执行”；边界测试让执行前 flush 返回 `False`，预期 handler 调用数为 0、`failed=True`。仓库测试 `test_failed_assistant_persist_blocks_ui_projection_and_tool_side_effects` 已覆盖该断言。

### 机制：并发结果按调用顺序提交

读图目标：两个工具并行执行时，谁先完成、谁先写库、谁决定进入实时消息的顺序。

```mermaid
sequenceDiagram
  accTitle: 并发工具结果如何按调用顺序落盘
  participant T as 工具执行器
  participant A as 工具 A
  participant B as 工具 B
  participant L as 批提交器
  participant DB as SQLite
  T->>A: 启动 A
  T->>B: 启动 B
  B-->>T: B 先完成
  T->>L: 提交 B
  L->>DB: 保存 B 到 ahead
  A-->>T: A 后完成
  T->>L: 提交 A
  L->>DB: 先保存 A
  L->>DB: 按序合并 A 与 B
```

可并行批次用线程池，worker 上限 8；路径冲突与 interactive 工具切成顺序屏障。**批提交器** 按 `next_slot` 推进：B 先完成只写入 `ahead`，A 落盘后才按序 join。

```python
# agent/tool_batch_publication.py::ConcurrentBatchLanding._lander（节选）
# 注释为讲解补充：只有轮到 next_slot 的结果才进入实时 transcript。
def _lander(self, index, held):
    def land(tool_message, subdir_hints, notices):
        tag_turn_row(tool_message, self.turn_token)
        if held is not None:
            # 还没有轮到它：先保存在 ahead，等待前面的调用落地。
            held.row = tool_message
            self.ahead[index] = held
        else:
            self.messages.append(tool_message)
        if self.failed:
            return False
        landed = _flush_session_db_after_tool_progress(
            self.agent, self.messages,
            stage=f"tool result {tool_message.get('name')}",
        )
        if held is None:
            self.next_slot += 1
            if landed:
                self._drain()
        return landed
    return land
```

`land` 返回写库是否成功；返回 `False` 后批次停止提交，已落盘行保留，避免 **半批可见**。磁盘可能是完成顺序 B、A，但 replay 按原 `tool_calls` 重排；`tests/agent/test_parallel_tool_incremental_persistence.py` 已断言两者可以不同且各自正确。

#### 设计与实践：有序提交

- **组件层**：`ConcurrentBatchLanding` 维护 `ahead` 与 `next_slot`，不变量是实时 `messages` 与 replay 都按调用顺序，磁盘可保留完成顺序。
- **子系统层**：executor 独立并行、landing 负责提交、store 负责持久化；三者共同保证慢工具不阻塞启动，代价是失败时需要释放未提交的 `ahead` 行。
- **迁移实践**：适用于同一轮多个工具且模型依赖结果顺序；代价是 slot 状态机，更简单的替代是整批提交或串行执行。最小契约是结果绑定不可变 `tool_call_id`、读侧统一重排；边界测试让 B 先完成、A 后完成，预期实时消息与 replay 都是 A、B。

### 机制：Gateway 会话 admission 与 epoch fence

读图目标：看 `queued / started / unknown / terminal` 的真实状态，以及 `terminal` 按 outcome 展开后的终态。

```mermaid
stateDiagram-v2
  accTitle: 会话 admission 的生命周期与未知围栏
  [*] --> 排队中
  排队中 --> 运行中: 认领
  排队中 --> 已中断: 取消
  运行中 --> 已完成: 结算成功
  运行中 --> 已失败: 结算失败
  运行中 --> 未知: 失联或写失败
  未知 --> 已中断: 人工确认
  未知 --> 已完成: 捕获结果
  已完成 --> [*]
  已失败 --> [*]
  已中断 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 排队中 | `admit` 在同一事务插入 `queued` 行 | 同一 `principal_id + session_id + request_id` 幂等；队列上限 32 | 被 `claim`、被取消、或等待前序 `unknown` 解除 |
| 运行中 | `claim` 将 head 置为 `started` 并 bump generation | 必须带 `owner_epoch` 与 `generation`；同会话不允许第二个 started/unknown 并行 | 正常 settle、取消、或失败后转未知 |
| 未知 | owner 失联、settle 写失败、启动时发现外 epoch 的 started | `unknown_execution` 阻断同会话 FIFO；不自动重放 | 人工 `resolve_unknown`、平台 `/discard`、HTTP resolve；无人值守消息可由受控路径结算 |
| 已完成 | settle 写入且 outcome=completed | terminal 行不可再次认领；结果保存在 state_meta | 读取结果、投递回复；不可重试为同一 admission |
| 已失败 | settle 写入且 outcome=failed | terminal；失败原因与边界一起保存 | 作为新输入重试；不能复用旧 admission |
| 已中断 | 取消，或解析 unknown 的默认 outcome | terminal；终态不可回退 | 重新提交新输入，或由上层决定人工重试 |

图中三个终态是 **terminal** 按 `outcome` 展开的投影；`resolve_unknown` 默认结算为 `interrupted`，只有同一 owner epoch 捕获到真实结果才提交 `completed` 或 `failed`。

```mermaid
flowchart TD
  accTitle: 一次写入要穿过哪两层围栏
  A([写事务]):::entry --> B{epoch 匹配}:::core
  B -->|否| C([stale_epoch]):::danger
  B -->|是| D{generation 匹配}:::core
  D -->|否| E([stale_generation]):::danger
  D -->|是| F([提交事务]):::ok
```

图中先过 epoch 再过 generation：**epoch** 管“哪个进程拥有整个 store”，**generation** 管“哪次 claim 仍是该 session 的当前执行”。写事务先验 epoch，`settle` 再验 claim 与 session 的 generation；任一不匹配即 `stale_generation`。

`begin_runtime_epoch` 是 epoch 的接管入口：它要求调用方持有 **profile 所有权锁**，否则拒绝 bump，避免没有所有权的外部进程把 live owner 永久留在 fence 后面。

```python
# persistence/sqlite/authority/_runtime_ends.py::begin_runtime_epoch（节选）
# 注释为讲解补充：只有持锁的 owner 才能接管 store；接管与 epoch 自增在同一事务。
def begin_runtime_epoch(holder, *, instance_id):
    _text(instance_id)
    _assert_profile_unowned(holder)
    def write(conn):
        activate_for_running_build(conn)
        conn.execute(
            "INSERT INTO runtime_epoch(singleton, epoch, instance_id) VALUES(1, 1, ?) "
            "ON CONFLICT(singleton) DO UPDATE SET epoch=runtime_epoch.epoch+1, "
            "instance_id=excluded.instance_id",
            (instance_id,),
        )
        return conn.execute(
            "SELECT epoch FROM runtime_epoch WHERE singleton=1"
        ).fetchone()[0]
    return holder._execute_write(write)
```

接管事务先调用 `activate_for_running_build` 检查 **saved-state 兼容性**；不兼容会回滚且 epoch 不前进。写路径的 `_epoch()` 只做精确比较，旧 owner 只能得到 `stale_epoch`，不能改回新 owner 已认领的 session。

#### 设计与实践：未知围栏

- **组件层**：`resolve_unknown_session_input` 校验 `status=unknown` 与 `generation`，在同一写事务关闭 transcript 边界；不变量是未知行永不自动重放。
- **子系统层**：authority、claim 调度与恢复扫描共同建立围栏；代价是 owner 崩溃后需要人工确认，换来了无法证明的副作用不会被执行两次。
- **迁移实践**：适用于工具副作用不确定的跨进程执行；更简单的替代是端到端幂等后自动重试。最小契约是“unknown 阻断、单一赢家解除、只释放 follower”；边界测试让 owner 在 settle 前退出，预期 head 为 `unknown`、follower 保持 `queued`，resolve 后 follower 执行一次。

::warning[owner 失联后的 started 不能自动重放]

### 机制：Turn 租约的续租与失租中断

读图目标：看清租约获取失败、续租被锁、真正丢行和到期前无法再续时，turn 分别走哪条路。

```mermaid
flowchart TD
  accTitle: Turn 租约如何续租并在到期前中止
  A([Turn 开始]):::entry --> B[获取会话租约]:::core
  B --> C{获取成功}:::core
  C -->|否| D([返回忙或中断]):::danger
  C -->|是| E[启动定时续租]:::core
  E --> F{续租结果}:::core
  F -->|成功| E
  F -->|锁定| G{到期前可重试}:::warn
  G -->|是| E
  G -->|否| H[硬中断 Turn]:::danger
  F -->|丢租约| H
```

**行租约** 保证同一 session 不能被两个进程同时执行。holder 由 `pid` 与 turn id 等组成，TTL 300 秒，60 秒续租；等待超 1800 秒返回 `session_turn_lease_timeout` / `session_busy`。续租按 holder 过滤 UPDATE，行被接管后更新 0 行并硬中断。

```python
# agent/turn_facade_lease.py::DurableTurnLease.refresh_tick（节选）
# 注释为讲解补充：续租本身必须在 authority deadline 之前完成，锁等待不能越过租约。
started = time.time()
patience = self._authority_deadline - _REFRESH_EXPIRY_MARGIN_S - started
if patience <= 0:
    return self._stop_on_exhausted_authority()
patience_s = min(_REFRESH_WRITE_PATIENCE_S, patience)
try:
    refreshed = self.persistence.coordination.refresh_turn_lease(
        session_id=self._current_session_id(), holder=self.holder,
        ttl_seconds=LEASE_TTL_SECONDS, patience_s=patience_s,
    )
    if refreshed:
        self._authority_deadline = started + LEASE_TTL_SECONDS
        return None
    if self.stop.is_set():
        return False
    self._interrupt_turn("Session turn lease lost; stopping to protect the transcript.")
except Exception as exc:
    if self.stop.is_set():
        return False
    if is_lock_contention(exc):
        if time.time() + self.refresh_interval + _REFRESH_EXPIRY_MARGIN_S >= self._authority_deadline:
            return self._stop_on_exhausted_authority()
        return None
    self._interrupt_turn("Session turn lease could not be refreshed; stopping to protect the transcript.")
return False
```

**续租失败** 不立即中断：SQLite 锁竞争只错过一次 tick，只要下次刷新仍在 `_authority_deadline` 前完成就继续；一旦剩余时间不够或行不存在，turn 被硬中断。`stop_refresher` 先于释放执行，避免后续 `clear_interrupt` 清掉下一轮的中断。

#### 设计与实践：租约续期

- **组件层**：`DurableTurnLease.refresh_tick` 把续租完成时间压在 `_authority_deadline` 前；不变量是失租即中止，避免继任者接管后旧 turn 继续写。
- **子系统层**：TurnFacade、persistence coordination 与 Gateway turn 共用同一 holder 语义；代价是周期性写入，换来了 Desktop、CLI 与 Gateway 之间的互斥。
- **迁移实践**：适用于多进程共享 session；单进程可用互斥锁替代。最小契约是 holder-qualified 续租与“停止续租先于释放”；边界测试让续租返回 `False`，预期 turn 被硬中断且不再提交结果。

## 实践建议与设计启示

这一节把前面的机制转成可操作的接入路径和迁移清单。先看最小 **部署边界**：单机运行时，真正长期持有 `state.db` 写权的是 Gateway 进程，CLI 是客户端，模型与平台在进程外。

```mermaid
flowchart TD
  accTitle: 最小部署的进程边界与配置目录
  subgraph Host[单机主机]
    CLI[CLI 客户端]:::entry
    GW[Gateway 进程]:::core
    DB[(state.db)]:::store
  end
  subgraph Remote[外部服务]
    PLAT[聊天平台]:::external
    MODEL[模型 API]:::external
  end
  CLI -->|本地连接| GW
  PLAT -->|平台事件| GW
  GW --> DB
  GW --> MODEL
```

`HERMES_HOME` 决定 profile 的 config、`state.db` 与 skills；子进程必须显式继承，否则落回默认 profile。启动顺序为 `hermes setup`、`hermes gateway setup`、`hermes gateway start`；IDE 集成走 `hermes acp`。

```bash
# 最小启动顺序（来自仓库 README 的 CLI / Messaging 入口）
export HERMES_HOME="$HOME/.hermes/profiles/hermes-research"
hermes setup
hermes gateway setup
hermes gateway start
# 客户端接入前确认 owner 与 endpoint
hermes gateway attach --json
```

```ts
// 官方文档示例节选，注释为讲解补充
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { GatewayClient } from '@hermes/shared/gateway-client'
import type { AnyGatewayEvent } from '@hermes/shared/gateway-types'

const gw = new GatewayClient({
  connect: async (start, recover) => {
    const flags = start ? ['--start'] : recover ? ['--recover'] : []
    const { stdout } = await promisify(execFile)(
      'hermes', ['gateway', 'attach', '--json', ...flags],
    )
    const { url, protocols, endpoint } = JSON.parse(stdout)
    // ticket 单次有效，重连时必须重新走 attach，不能缓存旧 ticket。
    return { url, protocols, profile_id: endpoint.profile_id, instance_id: endpoint.instance_id }
  },
})
gw.on('event', (event: AnyGatewayEvent) => { /* 处理流式事件 */ })
gw.start()
gw.drain()
const session = await gw.request('session.create', {})
```

接入之前先选入口。选择条件不是“哪个协议更流行”，而是 **消费端** 的传输方式、共享会话与人工审批需求。

```mermaid
flowchart TD
  accTitle: 三种接入方式如何按消费端选择
  A([选择入口]):::entry --> B{消费端}
  B -->|IDE| C([ACP 服务]):::ok
  B -->|HTTP| D([API Server]):::ok
  B -->|聊天平台| E([Gateway]):::ok
  B -->|自定义| F([TUI RPC]):::ok
```

| 入口 | 适用条件 | 下一步检查 |
| --- | --- | --- |
| Gateway | 需要聊天平台、跨客户端共享会话、审批与定时任务 | 先跑 `hermes gateway setup`；确认 `HERMES_HOME` 和 `state.db` 位置；确认网关只有一个 owner |
| ACP | IDE 已支持 Agent Client Protocol，消费端希望看到 diff/tool call | `hermes acp --check`；检查 stdio JSON-RPC 和权限请求回调 |
| API Server | 前端或 CI 已使用 OpenAI Chat Completions / Responses 或 HTTP+SSE | 配置 API server 鉴权；用 `/v1/runs` 拿 run_id 并读 `/events`；检查 `X-Hermes-Session-Id` |
| TUI RPC | 自定义前端需要细粒度会话、steer、approval、订阅事件 | `hermes gateway attach --json` 取 endpoint；用 `session.create` 和 `prompt.submit`，不要缓存一次性 ticket |

排障则按 **可观察错误码或症状** 走另一张决策图。它和选型图分开，因为排障时首先要判断是执行权、持久化还是未知状态出了问题。

```mermaid
flowchart TD
  accTitle: 会话异常时如何按错误码定位
  A([请求停住或失败]):::warn --> B{可观察错误}
  B -->|租约忙| C[检查会话租约]:::core
  B -->|状态未知| D[检查 admission]:::core
  B -->|落盘失败| E[检查 SQLite 写入]:::core
  C --> F([确认另一持有进程]):::entry
  D --> G([人工 resolve_unknown]):::entry
  E --> H([修复存储后重试]):::entry
```

| 可观察症状 | 优先检查 | 下一步 |
| --- | --- | --- |
| `session_turn_lease_timeout` 或 `session_busy` | 是否有另一个 Hermes 进程/客户端正在同一 session 上运行；租约行是否过期 | 等当前 turn 结束或停止旧进程；不要并发强写 transcript |
| `unknown_execution` | `session_admissions` 是否有 `unknown`；是否还有 worker 未退休 | 核对 admission_id 和 generation 后调用 `prompt.resolve_unknown`、`/discard` 或 HTTP resolve；不要直接改库 |
| `session_persistence_failed` | SQLite 锁、磁盘空间、只读目录、profile 权限 | 修复存储后重新提交；若失败发生在工具执行后，先确认副作用是否已发生 |
| `stale_epoch` 或 `stale_generation` | 是否旧 owner/旧 turn 仍在写；Gateway 是否已重启或被接管 | 丢弃旧实例的写请求，重新连接当前 owner；不要重放旧 settle |
| `prefix cache will miss` 或缓存命中下降 | 是否在会话中途改了 system prompt、工具集或 memory | 把变更推迟到下一会话；只有压缩或明确 `--now` refresh 才重建 |

### 迁移对照表

先判断是否真的需要这套 **持久化运行时**：多入口与不可重放工具才是复杂度的主要来源。

```mermaid
flowchart TD
  accTitle: 何时值得引入持久化运行时
  A([评估会话运行时]):::entry --> B{多入口共享}:::core
  B -->|是| C[admission 与 lease]:::ok
  B -->|否| D[进程内互斥]:::warn
  C --> E{工具可重放}:::core
  E -->|否| F[先写后做]:::ok
  E -->|是| G[可简化批量]:::warn
```

| 原项目约束 | 可保留原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 多个入口共享一个 canonical session | 单一写入者 + epoch/generation fence | 如果只有一个进程，可去掉 admission 表和 epoch，只保留 session 级锁 | 两个并发提交只产生一个 claim；旧 generation 的 settle 被拒绝 |
| 工具副作用不可重放 | 工具调用行先落盘，再执行 handler；结果先落盘，再回灌模型 | 如果所有工具都幂等，可把 flush 改为异步批量，但必须保留调用与结果的关联键 | 让执行前 flush 失败，确认 handler 未被调用；让结果 flush 失败，确认模型未收到结果 |
| 同一轮多个工具并行 | 执行顺序与协议顺序分离；按 `tool_call_id` 重排 | 简化版可串行执行；若保留并发，至少要维护 `ahead` 或结果缓冲 | 后发先完成时，实时消息和 replay 都是原调用顺序 |
| owner 可能在 settle 前崩溃 | `started → unknown`，不自动重放，人工确认后只释放 follower | 无人值守流程可按来源自动结算，但应只对可证明安全的任务开放 | 杀进程模拟 settle 回滚，重启后 follower 在 resolve 前不执行 |
| 长会话存在 prompt cache 成本 | 稳定前缀 + 明确的缓存失效点 | 小型会话可每次重建；长会话应把动态内容放到消息而不是 system prompt | 正常续聊字节不变；压缩或显式 refresh 才触发一次 cache break |

> 核验边界：本文依据提交 `722ffa4` 的源码、仓库文档与测试文件做静态核验，未执行测试或运行应用；架构图中未逐条展开的 API 边界、平台差异与未引用的内部实现以源码为准。

## 参考来源

### 相关高星 GitHub 仓库

- [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph)：对照“图状态检查点 + 待处理写入”的持久化执行模型，理解 Hermes 为什么把工具调用与结果拆成独立可恢复记录。
- [temporalio/sdk-python](https://github.com/temporalio/sdk-python)：Temporal 的事件历史与 replay 契约，可用于比较“重放确定性”与 Hermes 的“未知不自动重放”取舍。
- [openai/openai-agents-python](https://github.com/openai/openai-agents-python)：官方 Agents SDK 的工具、guardrails、human-in-the-loop 与 session 抽象，适合对照入口层和工具审批边界。
- [modelcontextprotocol/python-sdk](https://github.com/modelcontextprotocol/python-sdk)：MCP 工具发现与调用的标准实现，帮助理解 Hermes 工具注册表之外的外部工具协议边界。

### 相关深度文章与官方资料

- [LangGraph Checkpointers](https://docs.langchain.com/oss/python/langgraph/checkpointers)：说明超级步检查点、节点级 pending writes 与 `exit / async / sync` 三种持久化模式，可直接对照 Hermes 的“先落盘再执行”。
- [Temporal Python SDK: Develop code that durably executes](https://learn.temporal.io/tutorials/python/background-check/durable-execution/)：解释事件历史与 replay 测试如何约束 workflow 确定性，适合思考 LLM 调用为什么应放在可重试边界之外。
- [Anthropic: Building effective AI agents](https://www.anthropic.com/research/building-effective-agents)：从 agent/workflow 区分、工具设计到 human oversight 的实践文章，帮助判断何时不该引入复杂运行时。
- [Anthropic: Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)：解释 `tools → system → messages` 的缓存前缀顺序与失效条件，对应 Hermes 的“系统提示字节稳定 + 工具 pin”设计。
- [OpenAI Agents SDK: Tools](https://openai.github.io/openai-agents-python/tools/)：对照本地 Shell/ApplyPatch 工具的 approval 机制与 `RunState` 恢复方式，理解工具副作用前暂停的另一种实现。
- [MCP Specification: Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)：规定工具发现、调用、结构化结果、错误处理与人工确认建议，是理解 Hermes MCP 工具边界的协议依据。
