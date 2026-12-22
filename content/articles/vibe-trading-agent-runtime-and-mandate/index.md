---
slug: vibe-trading-agent-runtime-and-mandate
title: Vibe-Trading 源码导读：可回放 Agent 与受控下单边界
summary: 沿着一次回测请求，拆解 Vibe-Trading 如何用追加式线程、可替换内核、按需工具协议、策略沙箱和实盘授权闸门，把研究结果与不可逆操作分开。
topics:
- agent-orchestration
tags:
- architecture
- runtime
- sandbox
- state-machine
- ai-agent
language: zh
status: published
access: free
published_at: 2026-12-22T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/hkuds/vibe-trading
  references: []
  generated_at: 2026-12-22T06:55:49.286Z
---

## 核心结论

Vibe-Trading 最值得读的不是某个交易指标，而是它把**研究、执行、授权**拆成三条不同的边界：研究结果可以反复重放，生成代码可以在受限子进程里运行，真实订单只能由独立授权对象放行。

- **会话的事实源是事件日志，不是模型上下文。** 模型看到的是 `thread.jsonl` 的投影，压缩、分叉、重启恢复都围绕这份日志展开。
- **内核只负责调度。** `run_loop` 管迭代、取消和终止原因；模型请求、工具执行、持久化通过端口注入，后台回合与前台对话因此共用同一套调度。
- **工具协议同时解决上下文和副作用顺序。** 工具定义按需暴露；==同一批调用遇到写操作就切开==，写后的读必须重新规划。
- **回测和实盘不是同一种执行。** 回测代码先过可达 AST 扫描，再进受限子进程；真实订单另过不可变 mandate、停机哨兵、限额检查与提交前重检。
- **这些边界不是形式上的安全认证。** 仓库自己标注了 AST 黑名单的残余路径，Mac 与 Linux 的隔离能力也不同；材料未说明所有券商网络层的统一重试语义。

## 背景

```mermaid
flowchart TD
  accTitle: 主链如何展开
  N0["自然语言问题"]
  N1["回测产物"]
  N2["可选实盘授权"]
  N0 -->|生成回测产物| N1
  N1 -->|可选授权| N2
```

本文基于 `hkuds/vibe-trading` 的 `0.1.21` 版本、提交 `5dc5c03`（2026-12-22）。仓库同时包含 Web、CLI、API、MCP、回测、模拟盘、实盘连接器、研究项目和 Desk 多代理；全部展开会失去重点，因此这里沿着“自然语言问题 → 回测产物 → 可选实盘授权”这条主链读源码。

项目的技术报告把系统分成金融研究 workspace 与 agent harness 两层，核心主张是让结果保留数据范围、配置、生产运行和证据身份，并把策略研究与真实执行隔开。这个主张在代码里落成了四类约束。

| 约束 | 直接后果 | 仓库中的应对 |
| --- | --- | --- |
| 行情、持仓和授权会随时间变化 | 同一策略在不同时间点的结果不能混用 | 运行目录、`run_card` 哈希、授权过期与提交前重读 |
| 模型上下文有限且会压缩 | 不能把历史只放在消息数组里 | `thread.jsonl`、确定性 replay、`TurnRecorder` |
| 模型会生成并执行代码 | 不能把生成代码当可信策略 | 可达 AST 扫描、临时 HOME、子进程与操作系统隔离 |
| 订单提交不可由重试撤销 | 超时不等于失败，重复提交可能造成真实损失 | 幂等边界、每日额度预占、未知结果不自动重试 |

> 说明：下文只讨论仓库已经实现并有源码或测试支撑的路径；没有核对到的券商 SDK 内部重试、第三方 MCP 服务器行为和跨主机部署语义，不在这里补写。

## 深入分析

```mermaid
flowchart TD
  accTitle: 四节如何依次展开
  N0["整体边界"]
  N1["核心组件"]
  N2["运行链路"]
  N3["关键机制"]
  N0 -->|先展开| N1
  N1 -->|再展开| N2
  N2 -->|最后展开| N3
```

以下四节按“整体边界 → 核心组件 → 运行链路 → 关键机制”的顺序展开。每一节都把图放在解释之前，源码片段只保留决定行为的接口、状态和不变量。

## 系统全景

先看一个真实请求：用户要求“回测 2024 年 BTC-USDT 的 20/50 均线交叉，并与买入持有比较”。

```mermaid
flowchart TD
    accTitle: 研究请求到受控执行的分层边界
    CLIENT([客户端入口]):::entry
    subgraph LOCAL[本机服务进程]
        API[会话与路由]:::core
        RT[[Agent运行时]]:::core
        TOOLS[工具注册表]:::core
        BT[[回测子进程]]:::async
        GATE[实盘指令闸门]:::warn
    end
    STORE[(线程运行授权)]:::store
    EXT[模型行情券商]:::external
    CLIENT -->|本机| API
    CLIENT -->|MCP| TOOLS
    API --> RT
    RT <--> STORE
    RT --> TOOLS
    TOOLS --> BT
    BT --> STORE
    TOOLS --> GATE
    GATE <--> STORE
    RT --> EXT
    BT --> EXT
    GATE --> EXT
```

这个请求从 `POST /sessions/{id}/messages` 进入会话服务，先落盘 `attempt` 与用户消息，再由 `AgentRuntime` 调度模型。模型只负责选择工具和参数；真正读行情、写策略、跑回测的是工具层的 `backtest`，结果再回到线程日志和运行目录。

图中的边界不是按“文件目录”划的，而是按**状态归属和副作用**划的：会话服务拥有进程内槽位与队列，线程日志拥有不可变事件，回测子进程拥有运行目录，实盘闸门拥有提交前的最后决定权。模型可以提出行动，但不能直接写授权，也不能绕过闸门接触券商。

| 核心组件 | 子系统 | 主要职责 | 调用方 | 输入与输出 | 状态归属 | 进程与边界 | 源码入口 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 会话服务 | 接入与会话 | 会话租约、排队、尝试调度 | API、CLI、渠道适配 | prompt → attempt 或 queued receipt | session 目录、待处理队列 | API 进程内 | `agent/src/session/service.py` 的 `SessionService.send_message` |
| 线程日志 | 接入与会话 | 追加写、fsync、回放投影 | 会话服务、AgentRuntime | ThreadItem → seq、时间戳、replay | `thread.jsonl`、折叠状态 | 本机文件 | `agent/src/session/thread.py` 的 `ThreadLog.append`；`agent/src/session/runtime.py` 的 `TurnRecorder` |
| 回合运行时 | Agent 运行时 | 迭代调度、取消、终止、预算 | 会话服务、后台任务 | prompt 与历史 → messages、usage、reason | 活跃回合在内存，回合写入日志 | API 工作线程 | `agent/src/agent/runtime.py` 的 `AgentRuntime`；`agent/src/kernel/loop.py` 的 `run_loop` |
| 工具分发 | Agent 运行时 | 工具暴露、授权、去重、批次切分 | AgentRuntime、MCP 中间件 | ToolCallRequest → JSON 结果 | 只读缓存、暴露集合 | 进程内，外部 MCP 跨进程 | `agent/src/product/tool_loading.py`、`agent/src/product/tool_execution.py`、`agent/src/kernel/tool_runner.py` |
| 回测执行 | 研究执行 | 校验策略、隔离运行、收集产物 | backtest 工具、Desk | config 与 signal → 指标、产物、run_card | 运行目录 | 独立子进程 | `agent/backtest/runner.py` 的 `main`；`agent/src/core/runner.py` 的 `Runner.execute` |
| 实盘闸门 | 交易执行 | 授权、限额、停机、审计 | trading 工具 | 订单参数 → 放行、拒绝或待重授权 | mandate、每日计数、审计账本 | API 进程内 → 外部券商 | `agent/src/live/order_guard.py` 的 `LiveOrderGuardTool`；`agent/src/live/enforcement.py` 的 `check_mandate` |

为什么不把会话、工具和交易合成一个大服务？可以从反面看。

| 被合并的边界 | 会发生什么 |
| --- | --- |
| 会话服务与线程日志 | 进程内对象变成唯一历史；重启后无法解释“模型当时看到了什么”，压缩和分叉也会与业务状态缠绕 |
| 内核循环与工具执行 | 换一个 provider 或换一种工具协议都要改循环；取消、超时和副作用语义难以单独测试 |
| 回测执行与实盘连接器 | 生成代码与真实账户进入同一权限域；一次策略导入就可能碰到凭据或下单路径 |
| 模型与授权 | “模型说可以下单”变成“系统可以下单”；prompt injection 或上下文截断都会直接放大成资金动作 |

### 设计与实践

| 设计要点 | 可迁移实践与适用条件 | 代价与更简单的替代 | 边界测试 |
| --- | --- | --- | --- |
| 不可逆动作的授权放在模型之外 | 只要 Agent 能调用真实账户，就把授权、限额、停机放在独立存储和独立闸门，模型只提案；最小契约是提交前重读授权 | 多一次持久化与重读；单用户原型可以先用只读工具加人工确认 | 撤销授权后并发提交两笔订单，到达券商的调用数必须为 0 |

## 核心组件逐一拆解

```mermaid
flowchart TD
  accTitle: 子系统说明包含哪些环节
  N0["四个子系统"]
  N1["组件关系"]
  N2["触发方式"]
  N3["输入输出"]
  N4["失败路径"]
  N5["实现"]
  N6["设计与实践"]
  N0 -->|先给出| N1
  N1 -->|说明| N2
  N1 -->|说明| N3
  N1 -->|说明| N4
  N1 -->|说明| N5
  N2 -->|收束| N6
  N3 -->|收束| N6
  N4 -->|收束| N6
  N5 -->|收束| N6
```

下面按四个子系统展开。每个子系统先给出组件关系，再逐个说明触发方式、输入输出、失败路径与实现，最后用“设计与实践”收束。

### 接入与会话

先用类型关系看会话服务与线程日志的分工。

```mermaid
classDiagram
    accTitle: 会话服务与线程日志的类型关系
    class SessionService {
        +send_message()
        +cancel_current()
    }
    class SessionStore {
        +thread_log()
        +create_attempt()
    }
    class ThreadLog {
        +append()
        +read()
    }
    class SessionRuntime {
        +begin_turn()
        +finish_turn()
        +replay_history()
    }
    class TurnRecorder {
        +start()
        +assistant()
        +tool_result()
        +close()
    }
    SessionService o-- SessionStore
    SessionStore ..> ThreadLog : 创建
    SessionRuntime *-- ThreadLog
    SessionRuntime ..> TurnRecorder : 创建
    TurnRecorder ..> ThreadLog : 追加
```

`SessionService` 负责“这一次输入是否现在执行、由谁执行”，`SessionStore` 管理目录与尝试记录，`ThreadLog` 管理不可变事件，`SessionRuntime` 从日志重建折叠状态并把当前回合交给 `TurnRecorder`。一条会话在同一时刻只允许一个活跃尝试；源码用 `_reserve_session` 先占住会话，再创建 `attempt`，最后才 `asyncio.create_task` 调度。

#### 会话服务

会话服务解决的是**并发输入与单写者**的问题：用户可能在回程尚未结束时继续追问，渠道也可能重投消息。它把“接受到一次输入”和“开始一次模型调用”分开，忙时允许把消息持久排队，空闲时再按顺序启动。

```mermaid
flowchart TD
    accTitle: 消息到达时先占会话再决定启动或排队
    R([提交消息]):::entry --> C{会话是否空闲}:::core
    C -->|空闲| A[创建尝试记录]:::core
    C -->|忙碌| Q[(持久待处理队列)]:::store
    A --> T[[启动Agent回合]]:::async
    Q -->|回合结束| A
    T --> L[(写入thread日志)]:::store
    A --> F[(写入attempt记录)]:::store
```

触发入口是 `POST /sessions/{id}/messages` 或 CLI 的发送动作；输入是消息内容与 `queue_if_busy`，输出是 `message_id`、`attempt_id`，忙时则返回排队位置。`queue_if_busy=False` 时会话忙直接抛 `SessionBusyError`；允许排队但队列已满时抛 `PendingInputLimitError`；服务关闭时不再接受新运行。排队消息只在前一个回合完成或失败后由 `_start_next_input` 启动，停止回合不会悄悄消费等待队列。

这里的约束是：==同一个会话不会同时存在两个活跃的尝试==。进程内会话槽位阻止并发请求各自启动一个 Agent；API 服务启动时还会独占会话目录，防止两个服务进程同时写；`attempt` 落盘保证调度前的崩溃不会丢失输入。

```mermaid
flowchart TD
  accTitle: 会话服务如何调度尝试
  N0["持久化尝试"]
  N1["异步调度"]
  N0 -->|随后| N1
```

源码的关键在“先持久化尝试，再异步调度”：

```python
# agent/src/session/service.py：SessionService._start_turn（节选，注释为讲解补充）
attempt = Attempt(
    session_id=session_id,
    parent_attempt_id=session.last_attempt_id,
    prompt=content,
)
attempt.duplex = duplex or queued is not None
self.store.create_attempt(attempt)  # 先落盘：进程在调度前退出也能知道这次输入存在
...
task = asyncio.create_task(
    self._run_attempt(session, attempt, include_shell_tools=include_shell_tools)
)
self._active_tasks[session_id] = task
return {"message_id": message_id, "attempt_id": attempt.attempt_id}
```

#### 设计与实践

| 设计要点 | 可迁移实践与适用条件 | 代价与更简单的替代 | 边界测试 |
| --- | --- | --- | --- |
| 先占会话再创建尝试 | 多入口并发写同一会话时，使用进程内会话槽位并独占会话目录；忙碌时持久排队，最小契约是同一会话只有一个活跃尝试 | 需要维护队列与公平性；单线程 CLI 可以只保留互斥锁 | 两个并发请求同时到达，只启动一个回合，另一个获得队列位置且顺序不丢 |

#### 线程日志

线程日志解决的是**历史可解释**：模型上下文可以被摘要、压缩或换模型，但原始事件不能因此消失。`ThreadLog.append` 接收经过 schema 校验的 `ThreadItem`，分配递增 `seq`，写入并 `fsync`，返回带序号和时间的记录。

```mermaid
flowchart TD
    accTitle: 线程日志先校验再持锁追加
    I[/ThreadItem载荷/]:::entry --> V{字段合法}:::warn
    V -->|否| E[抛类型错误]:::danger
    V -->|是| W[取得写锁]:::core
    W --> S[同步本地序号]:::core
    S --> A[追加并fsync]:::store
    A --> P[更新序号缓存]:::ok
```

写入失败会分成两类：schema 不合法时，`ThreadItemError` 在进入磁盘前抛出；磁盘写入或同步失败时，`TurnRecorder` 把本次回合标为 `degraded`，默认记录告警，只有 `require_durable_items` 打开时才向上抛。读取时默认跳过损坏行，`strict=True` 才在第一条坏记录处失败；文件尾部缺少换行时，下一次写入会先补一个分隔符，避免新记录被半行吞掉。

注意 `seq` 不是“调用方的序号”，而是日志分配的提交序号。`_sync_seq` 在文件大小与本进程记录不一致时会重新扫描已有行，并取当前值与磁盘最大值的较大者，防止截断或替换文件后复用旧序号。这个不变量让 replay 可以按 `seq` 对齐压缩记录，也让迟到的工具结果不会覆盖已经完成的回合。

```python
# agent/src/session/thread.py：ThreadLog.append（节选，注释为讲解补充）
data = _validate_payload(item_type, payload)
state = self._state
with state.lock:                       # 同进程线程互斥
    with self._writer_lock() as log:   # 跨进程 flock
        needs_separator = self._sync_seq(state)  # 文件被外部改动时重算序号
        item = ThreadItem(
            seq=state.last_seq + 1, ts=float(self._clock()),
            turn_id=turn_id, type=item_type, data=data,
        )
        if needs_separator:
            log.write(b"\n")           # 隔开崩溃留下的半行，避免吞掉新记录
        log.seek(0, os.SEEK_END)
        log.write(_encode_record(item.to_dict()))
        log.flush()
        os.fsync(log.fileno())         # 先落盘，再把序号视为已提交
        state.known_size = log.tell()
        state.last_seq = item.seq
```

#### 设计与实践

| 设计要点 | 可迁移实践与适用条件 | 代价与更简单的替代 | 边界测试 |
| --- | --- | --- | --- |
| 日志先落盘再推进序号 | 所有回合写入都经单一 recorder，关闭后拒绝迟到写；契约是 `seq` 单调、写入有 `fsync`、终态只在 close 后追加 | 磁盘同步与锁带来延迟；低价值任务可用内存队列替代 | 取消后 worker 才返回，日志不得多出该 worker 的条目 |

### 设计与实践：接入与会话

| 设计要点 | 可迁移实践与适用条件 | 代价与更简单的替代 | 边界测试 |
| --- | --- | --- | --- |
| 事件日志是事实源，消息列表只是投影 | 长任务、可重启的 Agent 用 append-only 事件加确定性 replay；契约是事件带 `seq` 与 `turn_id`，提交前 `fsync` | 需要迁移、压缩、损坏恢复；小系统可用单表加版本号 | 手工截断最后一行后重启，读取跳过坏行，新写入不复用旧 `seq` |

### Agent 运行时

运行时子系统把“模型决策”和“真正做事”分开。`AgentRuntime` 负责组装上下文、记录和工具环境；`run_loop` 只推着回合往前走；工具层的注册表和批次执行器决定一次模型回复里多个调用如何落地。

```mermaid
flowchart TD
    accTitle: 运行时把模型决策与工具执行分开
    R([回合开始]):::entry --> K[[kernel循环]]:::core
    K -->|请求| P[模型适配器]:::core
    P -->|工具调用| E[工具执行]:::core
    E --> G[工具注册表]:::core
    G -->|只读| X[并行组]:::async
    G -->|写| W[串行组]:::async
    E -->|结果| K
    E --> L[(线程记录)]:::store
```

这张图里没有“模型直接调工具”的边。模型返回的是 `ToolCallRequest`，由 `ToolExecution` 走策略检查、参数归一、去重和批次规划，再由 `tool_runner` 执行。读工具可以进入并行组；写工具会改变后续读能看到的世界，因此必须串行并切断批次。

#### 回合运行时

回合运行时解决的是**可终止的多步循环**。它接收一条用户消息和已回放的历史，返回本回合新增的消息、终止原因、迭代次数和用量；不负责决定工具细节，也不直接把业务数据写进某个表。

```mermaid
flowchart TD
    accTitle: 单回合循环在每次迭代前检查取消
    U([进入迭代]):::entry --> C{已取消}:::warn
    C -->|是| X[停止并清理]:::danger
    C -->|否| B[准备上下文]:::core
    B --> M[请求模型]:::core
    M --> T{有工具调用}:::core
    T -->|是| E[[执行工具批次]]:::async
    E --> C
    T -->|否| A[交付文本]:::ok
```

触发条件是会话服务完成 `begin_turn` 之后；输入是 `LoopContext`、`LoopPorts`、`RunLimits` 和取消令牌。正常路径下，模型可以先返回工具调用，工具结果进入上下文后继续请求；满足最终文本或终止条件时返回 `LoopResult`。失败路径包括用户取消、命中部分交付的 finish reason、达到迭代上限、内容过滤连续触发，以及 provider 或工具抛出异常；这些路径分别落到 `cancelled`、原始截断原因、`max_iterations` 等终止原因。

`final_retry` 只允许在达到迭代上限时申请一次**纯文本**补答，而且这次请求不再执行工具。`before_iteration` 会刷新已暴露的工具定义并检查目标预算；`prepare_request` 会做上下文压缩、后台结果注入和取消检查。这样，==循环只有调度权，没有外部权限==。

`run_loop` 的关键不是 while 循环本身，而是它把“是否继续”交给端口：

```python
# agent/src/kernel/loop.py：run_loop（节选，注释为讲解补充）
count = 0
final_retry = False
reason = "max_iterations"
while count < limits.max_iterations or final_retry:
    if cancel.is_set():
        ports.on_cancel()
        reason = "cancelled"
        break
    stop = ports.before_iteration(context)
    if stop:
        reason = stop.reason
        break
    count += 1
    iteration = Iteration(count, count >= limits.max_iterations, final_retry)
    final_retry = False
    stop = ports.prepare_request(context, iteration)
    if stop:
        reason = stop.reason
        break
    response = ports.request(context, emit)
    if isinstance(response, Stop):
        reason = response.reason
        break
    if isinstance(response, Continue):
        continue
    finish_reason = getattr(response, "finish_reason", None)
    if finish_reason in limits.partial_finish_reasons:
        ports.record_partial(response, finish_reason)
        reason = finish_reason
        break
    if response.has_tool_calls and not iteration.final_answer_retry:
        decision = ports.run_tools(response)
    else:
        decision = ports.after_text(response)
    final_retry = decision is Continue.FINAL_ANSWER and count == limits.max_iterations
return LoopResult(ports.read_delta(), reason, count, ports.read_usage())
```

#### 设计与实践

| 设计要点 | 可迁移实践与适用条件 | 代价与更简单的替代 | 边界测试 |
| --- | --- | --- | --- |
| 单回合有迭代预算和显式终止原因 | 每个回合设定最大迭代、取消检查和一次文本补答；最小契约是达到上限后不再执行工具 | 取消与重试路径变复杂；简单问答可以只跑一轮 | 上限为 1 且模型返回工具调用，最终只允许一次无工具回答，不能执行第二次工具 |

#### 工具分发

工具分发解决两个相互牵制的问题：工具很多时不能把所有 schema 都塞进上下文；工具调用有副作用时，不能把整批调用当成可交换的并行任务。`DeferredToolRegistry` 只暴露初始工具，`load_tools` 负责检索和加载；`ToolExecution` 负责顺序与批次。

```mermaid
classDiagram
    accTitle: 工具注册表与延迟暴露的类型关系
    class BaseTool {
        +execute()
        +to_openai_schema()
    }
    class ToolRegistry {
        +register()
        +check_policy()
        +execute()
    }
    class DeferredToolRegistry {
        +request_definitions()
        +expose()
        +search()
    }
    class LoadToolsTool {
        +execute()
    }
    class ToolExecution {
        +process()
    }
    ToolRegistry <|-- DeferredToolRegistry
    BaseTool <|-- LoadToolsTool
    ToolRegistry o-- BaseTool : 持有
    ToolExecution ..> ToolRegistry : 读取
```

`ToolRegistry` 持有 `BaseTool` 集合并负责策略检查；`DeferredToolRegistry` 继承它，额外维护“本会话暴露了哪些 schema”，但没有复制执行权限。`LoadToolsTool` 自身也是 `BaseTool`，所以加载动作同样经过注册表；`ToolExecution` 只通过注册表查找和调用工具，不直接持有某个具体工具实例。

```mermaid
flowchart TD
    accTitle: 模型先看目录再加载完整工具契约
    Q([模型请求]):::entry --> D{工具已暴露}:::core
    D -->|否| C[目录摘要]:::core
    C --> N[调用load_tools]:::core
    N --> S[加入完整schema]:::core
    S --> D
    D -->|是| X[[执行工具]]:::async
    X --> R[/JSON结果/]:::ok
```

触发方式有三种：初始回合只暴露加载策略中的 `initial_tools`；模型调用 `load_tools` 检索目录；模型加载一个声明了 `tools` 的技能时，`load_skill` 的成功读取会把工具名追加到暴露集合。输出不是“工具被授权”，而只是“下一次请求会带完整 schema”。实际执行仍要经过 `ToolRegistry.policy`、钩子和参数校验，暴露集合只控制模型看到什么。

暴露顺序是稳定前缀的一部分：已加载的工具不会因为再加载一个工具而整体重排。`request_definitions` 只返回当前 `_loaded` 里的 schema，`restore_exposure` 会在同一会话的后续回合恢复这部分状态；如果工具不在注册表里，只跳过并保留 `load_tools`。

```python
# agent/src/product/tool_loading.py：DeferredToolRegistry.expose（节选，注释为讲解补充）
unknown = [name for name in names if name not in self._tools]
if unknown:
    return {"status": "error", "unknown_tools": unknown, "available_tools": self.tool_names}
with self._lock:
    # 只追加，不重排：已有 schema 前缀保持不变，provider 的提示缓存才能命中
    self._loaded.update(dict.fromkeys(names))
return {
    "status": "ok",
    "loaded": list(dict.fromkeys(names)),
    "message": "Full schemas are available in the next request. Request them through the host's tool-call protocol in your next reply; loading has not executed them.",
}
```

当模型一次返回多个工具调用时，`ToolExecution.process` 先找第一个非只读调用，把批次切开：

```mermaid
flowchart TD
    accTitle: 写操作把同一批工具调用切成两段
    B([工具批次]):::entry --> M{写前只读}:::core
    M -->|有写| R[按首个写切段]:::warn
    M -->|全读| P[并行执行]:::async
    R --> F[[先执行前段]]:::async
    F --> N[再规划后段]:::core
    N --> B
    P --> O[/按序交付/]:::ok
```

写前的只读调用可以放进并行组，写后的调用必须重新做去重、失败检查和身份依赖判断。否则，同一批里的“读文件 → 写文件 → 再读文件”会读到写前缓存，或者“先查 symbol → 再下单”会越过身份解析。源码的直接证据是：

```python
# agent/src/product/tool_execution.py：ToolExecution.process（节选，注释为讲解补充）
for index, tc in enumerate(tool_calls[:-1]):
    if not self.replay._is_tool_readonly(tc.name):
        # 第一个写操作把批次切开：写前一起跑，写后重新规划
        compact_a, focus_a = self.process(tool_calls[:index + 1], ...)
        compact_b, focus_b = self.process(tool_calls[index + 1:], ...)
        return compact_a or compact_b, focus_b or focus_a
```

#### 设计与实践

| 设计要点 | 可迁移实践与适用条件 | 代价与更简单的替代 | 边界测试 |
| --- | --- | --- | --- |
| schema 按会话暴露、按写切批 | 工具多或需要提示缓存时，先给目录再加载完整定义；契约是暴露集合跨轮可恢复、写后读看到新值 | 多一次模型轮次；工具少时可以全量暴露 | 同一批构造写后读，读必须看到写后的值，而不是写前缓存 |

### 设计与实践：Agent 运行时

| 设计要点 | 可迁移实践与适用条件 | 代价与更简单的替代 | 边界测试 |
| --- | --- | --- | --- |
| 内核只调度，副作用留在端口 | 模型调用、工具执行、持久化都从端口注入；契约是循环不直接写库、不直接发网络请求 | 端口多、调试绕；单 provider 应用可以合并 | 注入第 2 轮返回取消的端口，循环必须在第 2 次请求前停止并保留原因 |

### 研究执行

研究执行子系统把“模型写出的策略代码”变成一个可执行、可收集产物的作业。它有三个边界：源码校验发生在导入前，市场数据在子进程里加载，产物只落在运行目录。

```mermaid
flowchart TD
    accTitle: 回测请求经过校验在子进程中产生产物
    C([回测请求]):::entry --> R[(运行目录)]:::store
    R --> V{源码校验}:::warn
    V -->|拒绝| E[返回校验错误]:::danger
    V -->|通过| S[[启动子进程]]:::async
    S --> D[加载行情]:::core
    D --> X[运行策略引擎]:::core
    X --> O[(产物与运行卡)]:::store
```

`backtest` 工具写入 `config.json` 与 `code/signal_engine.py`，再用 `Runner.execute` 启动 `python -m backtest.runner`。`backtest.runner.main` 先校验 `run_dir` 是否在允许根目录内，再解析 `config.json`、校验 `SignalEngine`，然后才做数据加载和模拟。输出包括策略、交易、净值、指标、`run_card.json` 与 Markdown 卡片；失败时要么在校验阶段返回明确错误，要么子进程非零退出并留下日志与已有产物。

#### 回测执行

回测执行解决的是**生成代码的信任边界**。策略代码来自模型，必须能访问 `pandas`、`numpy` 和项目数学库，但不能访问凭据、会话、授权文件或任意网络。

```mermaid
flowchart TD
    accTitle: 策略代码在静态校验后进入受限子进程
    S([策略源码]):::entry --> A{可达代码扫描}:::warn
    A -->|违规| R[拒绝加载]:::danger
    A -->|通过| P[[子进程启动]]:::async
    P --> H{隔离可用}:::warn
    H -->|可用| L[降权或Landlock]:::core
    H -->|不可用| W[记录告警并降级]:::warn
    L --> F[(授予运行目录)]:::store
```

触发入口是 `backtest` 工具或 Desk 的隔离回测；输入是配置、策略源码和运行目录，输出是产物与退出状态。失败路径有四种：配置不合法、AST 校验拒绝、数据源取不到可用 bar、子进程超时或非零退出。静态校验只扫描从 `SignalEngine` 方法可达的代码，而不是整文件；因此示例技能里未被调用的网络 helper 可以保留，但只要 `generate()` 或其调用的 helper 走到 `socket`、`src.trading`、`eval` 等路径就会被拒绝。

```mermaid
flowchart TD
  accTitle: 回测进程如何设置边界
  N0["Runner"]
  N1["临时 HOME"]
  N2["cache"]
  N3["data-bridge"]
  N4["MT5 连接子集"]
  N5["Landlock"]
  N6["降权"]
  N7["资源限制"]
  N0 -->|创建临时 HOME| N1
  N0 -->|尝试 Landlock| N5
  N0 -->|尝试降权| N6
  N0 -->|施加资源限制| N7
  N1 -->|暴露| N2
  N1 -->|暴露| N3
  N1 -->|暴露| N4
```

进程层再兜底：`Runner.execute` 创建临时 HOME，只重新暴露加载器需要的 `cache`、`data-bridge` 与去凭据的 MT5 连接子集，在 Linux 上尝试 Landlock 和降权，并用 `RLIMIT_AS`、`RLIMIT_NOFILE` 限制资源。网络保持开放，因为数据加载器与策略在同一子进程里；这既是便利，也是残余风险。

```python
# agent/backtest/runner.py：_validate_signal_engine_source（节选，注释为讲解补充）
tree = ast.parse(file_path.read_text(encoding="utf-8"), filename=str(file_path))
for node in tree.body:
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        continue
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        _validate_function_def(node)
        continue
    if isinstance(node, ast.ClassDef):
        _validate_class_body(node)
        continue
    if not _is_safe_constant_assignment(node):
        raise ValueError("Executable top-level statement is not allowed")
# 顶层只能挡住 import 时机；真正执行的是 generate，因此再做可达性扫描
_scan_runtime_reachable(tree)
return tree
```

#### 设计与实践

| 设计要点 | 可迁移实践与适用条件 | 代价与更简单的替代 | 边界测试 |
| --- | --- | --- | --- |
| 校验覆盖实际执行路径 | 生成代码扫描从入口出发，解析别名、间接调用与路径；最小契约是危险导入或写入在加载/执行前失败 | 分析复杂且可能漏；低风险脚本可以用整文件黑名单 | 在 `generate` 调用的 helper 中导入 `socket` 必须拒绝；未被调用的 helper 允许保留 |
| 静态校验后再加进程隔离 | 任何执行模型代码的系统都至少使用临时 HOME、最小写目录和资源上限；契约是运行目录之外不可写、凭据不可读 | 隔离能力依赖 OS；可信代码可以直接在容器里跑 | 策略尝试写父目录或读取 `.env`，必须失败且父目录无新文件 |

### 设计与实践：研究执行

| 设计要点 | 可迁移实践与适用条件 | 代价与更简单的替代 | 边界测试 |
| --- | --- | --- | --- |
| 计算与身份一起保存 | 运行目录、配置哈希、策略哈希和产物清单一起生成 `run_card`；契约是重开旧运行不会读到新数据 | 存储与哈希开销；一次性脚本可以只保留输出文件 | 同一策略改一行源码后重跑，`strategy_hash` 应变化，旧运行仍可按 ID 读取 |

### 交易执行

交易执行子系统处理“模型提案”到“券商回执”之间最后一段路。它把权限放在一个用户授权的 `Mandate` 里，把每次下单都当成一次独立的风险检查，并把回执的不确定性保留下来。

```mermaid
flowchart TD
    accTitle: 下单请求在转发券商前经过本地闸门
    O([下单调用]):::entry --> G[LiveOrderGuard]:::warn
    G --> M[(授权与停机状态)]:::store
    G --> I[解析订单意图]:::core
    G --> P[读取持仓余额]:::core
    I --> C{授权与限额}:::warn
    C -->|通过| B[转发券商]:::external
    C -->|拒绝| D[审计并返回]:::danger
```

注意图中的 `LiveOrderGuard` 不是“另一个模型”，而是 broker 工具外面的一层同步闸门。模型调用的是 `mcp_<broker>_place_order` 或 SDK 连接器的下单函数，闸门在真正转发前读取 mandate、停机标志、账户绑定、持仓与余额，再把订单标准化成 `OrderIntent`。任何读不到、解析不了或字段不一致的输入都走拒绝，不会默认放行。

#### 实盘闸门

实盘闸门解决的是不可逆动作的权限与并发：==授权必须来自用户，不能由模型生成==；同一时刻只能有一个订单拿到每日额度；回执丢失时不能靠重试猜测结果。

```mermaid
classDiagram
    accTitle: 实盘闸门依赖不可变授权与订单意图
    class MCPRemoteTool {
        +execute()
    }
    class LiveOrderGuardTool {
        +execute()
        +_allow()
    }
    class Mandate {
        +schema_version
        +hard_caps
        +universe
        +consent
        +flatten_on_halt
    }
    class HardCaps {
        +account_funding_usd
        +max_order_notional_usd
        +max_total_exposure_usd
        +max_leverage
        +allowed_instruments
        +max_trades_per_day
    }
    class UniverseConstraint {
        +asset_classes
        +min_market_cap_usd
        +min_avg_daily_volume_usd
        +exclude_symbols
        +allowed_symbols
    }
    class ConsentMeta {
        +created_at
        +consent_token_sha256
        +broker
        +account_ref
        +expires_at
    }
    class OrderIntent {
        +symbol
        +side
        +notional_usd
        +instrument_type
        +asset_class
    }
    class BreachEvent {
        +kind
        +limit
        +attempted_value
        +overage
        +proposed_action
    }
    MCPRemoteTool <|-- LiveOrderGuardTool
    Mandate *-- HardCaps
    Mandate *-- UniverseConstraint
    Mandate *-- ConsentMeta
    LiveOrderGuardTool ..> Mandate
    LiveOrderGuardTool ..> OrderIntent
    LiveOrderGuardTool ..> BreachEvent
```

`Mandate` 是冻结的 dataclass，`HardCaps`、`UniverseConstraint`、`ConsentMeta` 都是它的值对象；`LiveOrderGuardTool` 继承 broker 的 `MCPRemoteTool`，但在 `execute` 外面先套一层授权检查。`OrderIntent` 是 broker 无关的订单表示，`BreachEvent` 记录第一条违规及尝试值；这种结构让“结构性拒绝”和“量化超限待重授权”可以在不同连接器之间复用。

`check_mandate` 的检查顺序是固定的，任何一项读不到或解析不了都拒绝。

| 顺序 | 检查 | 失败结果 |
| --- | --- | --- |
| 1 | 排除列表 | 结构性拒绝 |
| 2 | 明确允许的 symbols | 结构性拒绝 |
| 3 | 工具类型与期权限制 | 结构性拒绝 |
| 4 | 资产类别 | 结构性拒绝 |
| 5 | 单笔名义金额 | 量化超限，待重授权 |
| 6 | 交易后总敞口 | 量化超限，待重授权 |
| 7 | 杠杆 | 量化超限，待重授权 |
| 8 | UTC 每日次数 | 量化超限，待重授权 |
| 9 | 账户资金 | 量化超限，待重授权 |
| 10 | 市值与流动性下限 | 缺数据时结构性拒绝 |

订单如果同时带 `notional_usd` 和 `quantity`，闸门会取“显式名义金额”和“数量 × 最新价”的较大值，避免小 notional 掩护大数量。

```python
# agent/src/live/mandate/model.py：HardCaps（节选，注释为讲解补充）
@dataclass(frozen=True)
class HardCaps:
    account_funding_usd: float        # 券商侧账户余额，本地只做防御性计算
    max_order_notional_usd: float     # 单笔名义金额上限
    max_total_exposure_usd: float     # 交易后总敞口上限
    max_leverage: float               # 1.0 即现金账户
    allowed_instruments: tuple[InstrumentType, ...]  # 空元组等于全部拒绝
    max_trades_per_day: int           # UTC 日内提交次数
```

#### 设计与实践

| 设计要点 | 可迁移实践与适用条件 | 代价与更简单的替代 | 边界测试 |
| --- | --- | --- | --- |
| 配额先预占，未知结果不释放 | 非幂等外部调用先写唯一 permit，只有明确拒绝才释放；契约是 `unknown` 与 `rejected` 分开 | 需要人工对账和审计查询；幂等接口可以省掉这层 | 券商回执缺少 `order_id` 时记录未确认，券商调用只发生一次 |
| 授权是独立对象，提交前重检 | 高风险动作采用“提案 → 用户授权 → 预占 → 重检 → 执行 → 审计”；模型不能写授权 | 增加延迟、文件与锁；低风险可用人工确认 | 预占额度后撤销授权，必须释放额度且不向券商提交 |

### 设计与实践：交易执行

| 设计要点 | 可迁移实践与适用条件 | 代价与更简单的替代 | 边界测试 |
| --- | --- | --- | --- |
| 授权、限额、停机是三个独立输入 | 每次提交都重新读取，不把授权缓存进模型上下文；契约是授权变更或停机后不得转发 | 每次多几次本地读；低风险系统可以用会话级开关 | 读取授权后、转发前触发停机，券商调用数必须为 0 |

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 重启后如何恢复未完成回合
  N0["服务重启"]
  N1["线程日志"]
  N2["未完成回合"]
  N0 -->|启动恢复| N1
  N1 -->|接管| N2
```

仍用前面的 BTC-USDT 回测。这里把一次成功请求和一次服务重启后的恢复分开看，前者说明调用、返回和异步交接，后者说明线程日志如何接管未完成回合。

### 成功路径

先看请求受理与异步调度。

```mermaid
sequenceDiagram
    accTitle: 请求受理与回合异步调度
    box 本机
        participant C as 客户端
        participant S as 会话服务
        participant L as 线程日志
        participant R as AgentRuntime
    end
    C->>S: 提交问题
    S->>L: 追加回合与用户消息
    S-->>C: 返回 attempt 标识
    S-)R: 异步调度回合
```

`POST` 只等到 `attempt` 落盘并返回标识，不等待模型或回测完成；真正的执行由会话服务异步调度。工具结果先进入线程日志，再回传给模型；最终回答和 `turn_end` 写入后，结果才通过事件流对客户端可见。

再看模型如何在回合内选择工具。

```mermaid
sequenceDiagram
    accTitle: 回合内请求模型并接收工具调用
    participant R as AgentRuntime
    participant M as 模型
    participant L as 线程日志
    R->>M: 请求上下文与工具
    M-->>R: 返回工具调用
    R->>L: 追加模型消息
```

模型响应先被记录，再进入工具执行；工具定义来自当前暴露集合，而不是固定列表。

最后看回测调用如何产生产物并让结果可见。

```mermaid
sequenceDiagram
    accTitle: 回测执行与结果可见
    participant R as 运行时
    participant B as 回测器
    participant L as 日志
    participant C as 客户端
    participant M as 模型
    R->>B: 执行回测
    B-->>R: 返回指标与产物
    R->>L: 追加工具结果
    R->>M: 回传工具结果
    M-->>R: 返回最终回答
    R->>L: 追加回答与回合结束
    R-->>C: 推送结果事件
```

模型请求与回测调用在回合内同步等待；工具结果、最终回答和 `turn_end` 都先写日志，再通过事件流到达客户端。`AttemptRunner` 只负责把运行结果落到 attempt 和 thread；它不解释模型输出，也不判断订单。模型侧看到的上下文来自 `replay_history`，而不是原始消息数组；因此压缩、分叉和模型切换都落在同一份可重放历史上。

```python
# agent/src/session/attempts.py：AttemptRunner.run（节选，注释为讲解补充）
attempt.mark_running()
self.store.update_attempt(attempt)
messages = self.store.get_messages(session.session_id)
result = await run_agent(
    attempt, messages=messages,
    include_shell_tools=include_shell_tools,
    session_config=dict(session.config),
)
self._commit_result(attempt, result, started_at, wall_started_at)
self.thread_events.sync(session.session_id)
```

### 失败与恢复

服务重启时，未完成回合可能只写了一半：有 `turn_start`、有若干 `tool_result`、没有 `turn_end`。恢复逻辑不会把这种状态当成功，也不会删除已经完成的工具结果。

```mermaid
sequenceDiagram
    accTitle: 服务重启后如何把未完成回合收口
    participant C as 客户端
    participant S as 会话服务
    participant R as 会话运行时
    participant L as 线程日志
    Note over S,L: 进程重启时回合仍未关闭
    S->>L: 扫描未完成回合
    S->>R: 读取已有 checkpoint
    R->>L: 追加中断终态
    S->>L: 读取已提交回复
    S-->>C: 返回中断说明
    C->>S: 发送追问
    S->>L: 回放历史并注入提示
```

`recover_interrupted_attempts` 只在会话服务独占存储时运行：它读取 attempt，如果 thread 里已有终态回复就沿用，否则把状态改为 `interrupted`，并保留部分文本。replay 在中断回合之后插入一条系统提示，明确告诉模型：上面的工具结果仍有效，但标记为中断的调用可能已经部分执行，重复前先检查外部状态。

这里没有“自动重试上一次工具调用”的分支。对回测来说，重跑一次最多浪费计算；对下单来说，重跑可能是第二次真实提交。材料未说明所有外部工具都能提供幂等键，所以恢复策略只保证“历史可解释”，把是否重试留给下一次模型决策和调用方核对。

```python
# agent/src/session/recovery.py：recover_interrupted_attempts（节选，注释为讲解补充）
partial = runtime.partial_response(attempt.attempt_id)
runtime.finish_turn(
    attempt.attempt_id,
    prompt=attempt.prompt,
    background_wake=attempt.background_wake,
    status=status,
    run_dir=attempt.run_dir,
    summary=_format_interrupted_message(partial),
    metadata={"status": status, "partial": bool(partial), "recovery_reason": "service_restart"},
)
```

## 关键机制与设计取舍

下面四个机制解释这套系统最容易被忽略的边界：日志为什么能承受重启，超时为什么不能当失败，静态扫描为什么不够，授权为什么必须重读。它们不是四个孤立技巧，而是“可回放研究”和“受控执行”两条主线的交点。

### 机制：追加日志与迟到写保护

先看一个回合从开始到终态的迁移。

```mermaid
stateDiagram-v2
    accTitle: 回合从开始到终态的状态迁移
    [*] --> 运行中
    运行中 --> 工具执行: 调用工具
    工具执行 --> 运行中: 返回结果
    运行中 --> 已完成: 最终回答
    运行中 --> 已失败: 未捕获错误
    运行中 --> 已取消: 用户停止
    运行中 --> 已中断: 服务重启
    工具执行 --> 已取消: 用户停止
    已完成 --> [*]
    已失败 --> [*]
    已取消 --> [*]
    已中断 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 运行中 | 已写入 `turn_start` 与用户消息 | thread 中有未关闭回合 | 继续、取消；不能并发启动同会话新回合 |
| 工具执行 | 模型返回工具调用 | 结果按批写入；写操作切断批次 | 等待、取消；已发生副作用需核对 |
| 已完成 | 最终文本已交付 | `turn_end` 为 `completed`，历史可回放 | 追问、分叉、压缩 |
| 已失败 | 未捕获异常或服务错误 | `turn_end` 为 `failed`，错误会脱敏 | 重试、换模型、改问法 |
| 已取消 | 用户停止 | 保留已写入的工具结果与部分文本 | 继续或重试；先确认副作用 |
| 已中断 | 服务重启 | 启动恢复时写 `turn_end`，回放时插入提示 | 核对状态后再继续 |

这张表的关键是最后两行：取消与中断不是“删除这次运行”，而是“给它一个可解释的终态”。已完成工具结果仍然有效，未完成调用被标记为可能已部分执行。这个区分直接决定了恢复后能不能安全地重试。

```mermaid
sequenceDiagram
  accTitle: 迟到写入为何被阻止
  participant N0 as finish_turn
  participant N1 as 活动recorder表
  participant N2 as recorder
  participant N3 as turn_end
  participant N4 as 迟到 worker
  N0 ->> N1 : 弹出 recorder
  N0 ->> N2 : 关闭
  N0 ->> N3 : 追加 turn_end
  N4 ->> N2 : 尝试写入
  N2 ->> N4 : 拒绝写入
```

`finish_turn` 先从活动 recorder 表中弹出并 `close()`，再追加 `turn_end`；因此一个已经结束的回合，后面迟到的 worker 即使拿到 recorder，也写不进去。这防止了两类故障：取消后后台任务把旧结果追加到新回合，以及重启恢复与正在退出的线程竞争写终态。代价是写入失败需要显式 `degraded` 标记，不能假设所有事件都已落盘。源码的迟写保护如下：

```python
# agent/src/session/runtime.py：TurnRecorder._write（节选，注释为讲解补充）
with self._lock:
    if self._closed:
        logger.info("Dropped a %s item for finished turn %s", item_type, self.turn_id)
        return None
    try:
        item = self._runtime.thread.append(item_type, self.turn_id, **payload)
    except (OSError, ThreadItemError) as exc:
        self.degraded = True
        if self._runtime.require_durable_items:
            raise
        logger.warning(
            "Could not record %s item for turn %s: %s", item_type, self.turn_id, exc,
            exc_info=True,
        )
        return None
```

### 机制：副作用调用把超时当作未知

先看一次工具超时如何按副作用分类。

```mermaid
flowchart TD
    accTitle: 工具超时后按只读与可分离性分类
    S([工具调用]):::entry --> T{超时或取消}:::warn
    T -->|否| R[/返回结果/]:::ok
    T -->|是| Q{只读且可分离}:::core
    Q -->|是| C[取消并允许重试]:::ok
    Q -->|否| U[标记结果未知]:::danger
    U --> A[检查外部状态]:::warn
    A --> N[不得自动重试]:::danger
```

工具运行时最危险的误解是“超时 = 没执行”。一个阻塞在 broker 网络调用上的线程可能已经提交成功，只是回执没回来；把它当失败重试，等于第二次真实提交。`wait_for_tool` 用 `side_effecting = not readonly or not detachable` 判断调用是否会改变外部状态。只读且可以脱离等待的调用，取消后可以由调用方重新查询；其余调用一旦超时或取消，就返回 `tool_outcome_unknown`，并明确 `retryable: False`。==超时只证明等待结束，不证明调用未发生==；这与实盘闸门的 `repeatable = False` 是同一原则在两层上的重复。

这个取舍会增加人工或模型侧的核对步骤：模型必须去看订单、成交或文件状态，而不是立刻重试。好处是把“可重放的研究”与“不可重放的副作用”分开：前者失败可以重跑，后者必须留下未知态。设计上更重要的是把 `unknown` 当成一等状态，而不是塞进 `error` 里靠字符串判断。

```python
# agent/src/kernel/tool_runner.py：wait_for_tool._terminal_error（节选，注释为讲解补充）
outcome_unknown = side_effecting
if outcome_unknown:
    error_code = "tool_outcome_unknown"
    message = (
        f"{message}. The tool may have completed after this wait ended. "
        "Check the external state before retrying."
    )
return json.dumps({
    "status": "error",
    "error_code": error_code,
    "tool": tool_name,
    "message": message,
    "orphaned_worker": worker.is_alive(),
    **({"outcome": "unknown", "retryable": False} if outcome_unknown else {}),
}, ensure_ascii=False), elapsed_ms
```

### 机制：策略代码的分层隔离

先看静态扫描与进程隔离各自挡住什么。

```mermaid
flowchart TD
    accTitle: 静态扫描与进程隔离各守一层
    subgraph STATIC[静态层]
        A[导入与别名]:::warn --> V[可达性扫描]:::core
    end
    subgraph OS[进程层]
        H[临时HOME]:::warn --> P[策略子进程]:::async
        R[降权]:::warn --> P
        L[Landlock]:::warn --> P
    end
    V --> P
    P --> N[/网络仍开放/]:::external
```

回测的威胁模型不是“模型会写错指标”，而是“模型生成的代码可能读凭据、发网络请求或改运行目录之外的文件”。静态层解析 `import socket as sk`、`getattr(os, ...)`、通过 helper 传递的调用和 `src.trading` 这类项目内前缀；它从 `SignalEngine` 的每个方法出发，只跟踪可达的模块级函数和类，所以不会因为示例里存在未执行的网络 helper 就误伤。它也会检查回放输入：禁止读墙钟、禁止用未来数据，策略只能拿到运行器给的历史面板。==静态扫描与进程隔离是两层不同的保证==，不能互相替代。

```mermaid
flowchart TD
  accTitle: 临时目录的可见范围
  N0["临时 HOME"]
  N1["cache"]
  N2["data-bridge"]
  N3["MT5 连接子集"]
  N4[".env"]
  N5["sessions"]
  N6["memory"]
  N7["live"]
  N0 -->|暴露| N1
  N0 -->|暴露| N2
  N0 -->|暴露| N3
  N0 -->|隐藏| N4
  N0 -->|隐藏| N5
  N0 -->|隐藏| N6
  N0 -->|隐藏| N7
```

进程层限制的是“代码能看见什么”：临时 HOME 只暴露加载器缓存、数据桥配置与去凭据的 MT5 连接子集，`.env`、`sessions`、`memory`、`live` 等路径被隐藏；Linux 上可用 Landlock 时，子进程只写运行目录与缓存，网络仍开放。代码注释本身也承认残余：`inspect`、`operator`、`threading`、`codeop`、`tempfile` 和 `os.makedirs` 仍可能进入可达路径，AST 不是完整沙箱。

::warning[AST 黑名单只提高攻击成本，不构成内核级隔离；网络和数据加载仍要求把子进程放在可信的部署边界内]

```python
# agent/src/core/runner.py：_landlock_confined（节选，注释为讲解补充）
hidden = {path.resolve() for path in enumerate_protected_runtime_paths(root)}
hidden.update(root / name for name in _LANDLOCK_HIDDEN)
hidden.update(path for path in root.glob(".*"))
writable = [Path(run_dir), root / "cache"]
...
spec = build_landlock_spec(
    hidden=hidden,
    writable=[path for path in writable if path.exists()],
    network=True,  # 数据加载器与策略在同一进程，必须保留网络
    private_tmp=Path(run_dir) / ".tmp",
)
return landlock_command(cmd, spec)
```

| 层次 | 能保证 | 不能保证 |
| --- | --- | --- |
| 可达 AST 扫描 | 常见危险导入、别名、间接调用和文件写入在加载前报错 | 不覆盖所有动态路径，存在注释里列出的残余模块 |
| 子进程与临时 HOME | 凭据、会话和授权目录默认不可见；运行目录之外写入受限 | 隔离能力依赖操作系统与部署权限，降级时只留告警 |
| 网络策略 | 数据加载器可继续取数，策略示例不被误伤 | 不能阻止子进程访问任意允许的网络端点 |

### 机制：不可变授权与提交前重检

先看额度预占后为何还要重新读取授权。

```mermaid
sequenceDiagram
    accTitle: 预占额度后再次核对授权
    participant G as 闸门
    participant M as 授权
    participant C as 每日计数
    participant H as 停机
    participant B as 券商
    G->>M: 读取授权
    G->>H: 读取停机标志
    G->>C: 预占每日额度
    G->>M: 重读授权
    G->>H: 重读停机标志
    alt 授权未变且未停机
        G->>B: 提交订单
        B-->>G: 返回回执
    else 授权变更或停机
        G->>C: 释放额度
        G->>G: 返回拒绝
    end
```

订单的不可逆性要求授权与执行分离。`Mandate` 由用户在本地提交并冻结；模型没有构造或改写它的路径。下单时，闸门先读授权、检查过期与停机、绑定账户、解析意图，再读持仓与余额；最后在预占每日额度后**重新**读一次授权与停机标志。读取持仓、做量化计算、等待文件锁都可能耗掉几秒；如果用户在窗口内撤销授权、换账户或触发全局停机，不能继续用旧授权提交。源码在 `_allow` 里先重读 mandate，再检查过期与 `halt_flag_set`，然后才 `reserve_daily_slot`；预占之后还会再检查一次，失败就 `release_daily_slot` 并返回拒绝。

```mermaid
flowchart TD
  accTitle: 并发订单如何共用每日额度
  N0["两个线程"]
  N1["跨进程文件锁"]
  N2["拒绝"]
  N3["每日额度"]
  N4["预占额度"]
  N5["券商"]
  N6["unknown"]
  N0 -->|同时获取| N1
  N1 -->|拿不到锁| N2
  N1 -->|获锁后| N3
  N3 -->|提交前加一| N4
  N4 -->|预占后提交| N5
  N5 -->|无法证明| N6
  N6 -->|保持占用| N4
  N5 -->|明确拒绝释放| N4
```

配额与锁是第二层并发控制：`daily_order_lock` 是非阻塞的跨进程文件锁，拿不到就拒绝；`reserve_daily_slot` 在提交前把当日计数加一，只有券商明确拒绝才释放。若回执无法证明接受、拒绝或成交，`_placement_outcome` 返回 `unknown`，结果标为 `retryable: False`，订单提交数保持占用。测试 `test_concurrent_orders_share_one_daily_cap_permit` 让两个线程同时抢一个每日额度，最终只有一个 broker 调用，验证的正是“预占而不是事后计数”。

::principle[不可逆操作必须在提交前重读权限，并把未知结果当作独立状态]

```python
# agent/src/live/order_guard.py：LiveOrderGuardTool._allow（节选，注释为讲解补充）
if load_mandate(self.broker) != mandate or mandate.consent.broker != self.broker:
    return self._deny(reason="mandate changed or unavailable — review authorization", checked=checked, mandate=mandate, reauth=True)
if self._is_expired(mandate):
    return self._deny(reason="mandate expired or not yet valid — check the clock and re-authorize", checked=checked, mandate=mandate, reauth=True)
if halt_flag_set(self.broker):
    return self._deny(reason="live trading halted", checked=checked, mandate=mandate)
slot = reserve_daily_slot(self.broker, mandate.hard_caps.max_trades_per_day)
# 预占后重读：等待磁盘或持仓读取期间，授权可能被换、过期或停机
if load_mandate(self.broker) != mandate or self._is_expired(mandate) or halt_flag_set(self.broker):
    release_daily_slot(self.broker, slot)
    return self._deny(reason="Live authorization changed or trading halted. Review the mandate.", checked=checked, mandate=mandate)
forwarded = super().execute(**kwargs)
```

这里的代价是：每次下单多一次文件读取与锁竞争；未知结果需要人工或后续对账才能释放额度。更简单的替代是“人工确认 + 单进程互斥”，但它不能覆盖服务重启、多进程 worker 和并发确认。最小契约是：授权变更可被下一次读取观察到，额度在提交前占用，未知结果不会被自动重试。

## 实践建议与设计启示

把上面的机制搬到自己的项目时，先区分“只读研究”和“会改外部状态”的路径。接入、部署、选型和排障分别处理，不要用一套 prompt 覆盖四种问题。

### 接入：从安装到第一条回测

```mermaid
flowchart TD
    accTitle: 从安装到第一条研究的接入路径
    A([安装依赖]):::entry --> B[agent/.env]:::core
    B --> C[init与启动]:::core
    C --> D{使用方式}:::core
    D -->|本机研究| E[Web或CLI]:::ok
    D -->|外部Agent| F[MCP只读入口]:::ok
    E --> G[会话与工具]:::core
    F --> G
    G --> H[(运行产物)]:::store
```

本地运行的最小步骤是安装包、配置模型、初始化并启动。模型凭据放在 `agent/.env`；要让别的 Agent 以只读方式接入，则用 `vibe-trading-mcp`，它不暴露下单或撤单工具，生成的回测代码仍受运行根目录约束。

如果发送结果到你自己的研究目录，把允许根目录放进 MCP 服务环境变量；配置里没有券商凭据，也没有下单工具，这与“研究接入”最小化权限的原则一致。

```bash
# 本地安装与第一条只读研究（在仓库根目录执行）
python -m venv .venv
source .venv/bin/activate
pip install -e .
cp agent/.env.example agent/.env
# 在 agent/.env 中设置 LANGCHAIN_PROVIDER、LANGCHAIN_MODEL_NAME 与对应密钥
vibe-trading init
vibe-trading run -p "Backtest BTC-USDT 20/50 crossover in 2024 and compare with buy-and-hold"
```

MCP 配置如下。

```json
{
  "mcpServers": {
    "vibe-trading": {
      "command": "vibe-trading-mcp",
      "env": {
        "VIBE_TRADING_ALLOWED_RUN_ROOTS": "/Users/me/research"
      }
    }
  }
}
```

### 部署：单机边界

```mermaid
flowchart TD
    accTitle: 单机部署中的进程与外部边界
    subgraph HOST[本机主机]
        API[API服务]:::core
        MCP[MCP服务]:::core
        GATE[实盘闸门]:::warn
        FS[(本地状态)]:::store
    end
    subgraph OUT[外部服务]
        LLM[模型服务]:::external
        DATA[行情接口]:::external
        BROKER[券商接口]:::external
    end
    API --> LLM
    API --> DATA
    API --> FS
    API --> GATE
    GATE --> BROKER
    MCP --> LLM
    MCP --> DATA
    MCP --> FS
    MCP -->|只读| BROKER
```

单机运行时，“本机服务进程”与“外部服务”之间只有模型、行情和券商三个出口。MCP 服务可以只读券商数据，但没有下单或撤单工具，也不经过实盘闸门；API 服务才持有下单路径。把 API 暴露到回环地址之外时必须设置 `API_AUTH_KEY`，否则任何能访问端口的人都能触达同一套本地会话和工具。

### 选型：先判断是否触碰真实账户

```mermaid
flowchart TD
    accTitle: 先判断是否触碰外部账户再选入口
    A([要做什么]):::entry --> B{会改外部账户}:::core
    B -->|会| G[必须走实盘闸门]:::warn
    B -->|不会| C{只接现有Agent}:::core
    C -->|是| M[MCP只读入口]:::ok
    C -->|否| D[Web或CLI研究]:::ok
```

如果任务只产生研究结论，优先用 Web/CLI 或 MCP；如果任务要下单，必须走带 mandate 的连接器，而不是把下单工具包进 MCP 配置。这个判断应该发生在接入选型时，而不是等模型已经拿到工具列表后再靠提示词约束。

### 排障：先看第一个错误

```mermaid
flowchart TD
    accTitle: 回测失败时按首个错误定位
    S([回测失败]):::entry --> E{首个错误}:::warn
    E -->|策略被拒| A[查AST报错]:::core
    E -->|无数据| D[核对代码日期]:::core
    E -->|权限错误| P[检查运行根目录]:::core
    E -->|超时| T[缩小回测区间]:::core
```

排障时不要先改策略逻辑，先看第一个错误落在哪一层：AST 拒绝说明导入或调用路径触发了禁止项；无数据先核对 symbol、日期和 `source`；权限错误看 `run_dir` 是否在允许根目录；子进程超时则先缩小日期范围或换数据源。实时交易被拒时同理：先看 `checked` 字段，再判断是 mandate、停机、账户绑定、报价还是每日额度。

### 迁移对照

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 每次运行都必须能追到数据、配置与策略 | 保存配置哈希、策略哈希、数据范围与产物清单 | 把 `run_card` 的字段换成新领域的输入、版本和模型；仍保留不可变身份 | 重开旧运行不读取新数据；改策略源码后哈希变化 |
| 回合可能被取消、重启或压缩 | append-only 事件加确定性 replay；终态不可被迟到写覆盖 | 事件类型与压缩层需要按新工具协议扩展 | 模拟重启与取消，迟到 worker 不产生新事件 |
| 工具调用有只读与副作用之分 | 读批次可并行，写操作切断批次；未知结果不重试 | 重新定义“写”的判定与幂等键 | 同批写后读看到新值；超时调用只发生一次 |
| 真正下单必须与研究和模型隔离 | 授权、限额、停机、审计放在模型之外；提交前重读 | 授权对象、额度单位与对账方式按业务替换 | 预占后撤销授权，外部调用为 0；并发请求只放行一个 |

### 设计启示

- 先把不可逆动作圈出来，再决定 Agent 能拿哪些工具；不要用 prompt 代替授权对象。
- 让“事实源”“模型上下文”“工具执行”三份状态各有拥有者，别让一个内存对象同时承担历史、缓存和权限。
- 把 `unknown` 当成状态，不要当成错误字符串；对不可重放的操作，未知结果需要保留和核对。
- 静态扫描和进程隔离是两种不同的保证；能用系统能力兜底时，不要把全部安全寄托在 AST 上。
- 如果只是本地只读研究，可以从最小版本开始：单会话、全量工具、无队列；一旦引入真实账户，再补租约、额度预占和提交前重检。

## 参考来源

### 相关高星 GitHub 仓库

- [TauricResearch/TradingAgents](https://github.com/TauricResearch/TradingAgents)：多角色金融研究 Agent 框架，可对照本文的模型决策与工具执行分层。
- [microsoft/qlib](https://github.com/microsoft/qlib)：面向量化研究的平台，可对照数据、因子与回测的组织方式。
- [nautechsystems/nautilus_trader](https://github.com/nautechsystems/nautilus_trader)：事件驱动交易引擎，可对照订单、状态与执行边界的划分。

### 相关深度文章与官方资料

- [Vibe-Trading: Towards Agent-Native Trading](https://arxiv.org/abs/2611.24845)：项目技术报告，解释 workspace 与 harness 的分工、证据身份和交易权限边界。
- [Model Context Protocol Specification 2025-06-18](https://modelcontextprotocol.io/specification/2025-06-18)：MCP 的 JSON-RPC、工具与安全约定，用于理解本文的只读 MCP 入口。
