---
slug: symphony-openai-issue-orchestrator
title: Symphony 源码导读：用 OTP 把 issue 队列变成 Codex 长跑调度器
summary: Symphony 是 OpenAI 的 issue 驱动型 coding agent 调度器：以 WORKFLOW.md 为版本化契约，用单个
  GenServer 串行化派发决策，为每个 issue 建隔离工作区，再通过 stdio JSON-RPC 驱动 Codex
  app-server。本文沿源码追踪启动、轮询、turn 流、工具回调与失败恢复，并给出接入、部署、选型与排障的边界。
topics:
  - codex
tags:
  - coding-agent
  - workflow
  - setup
language: zh
status: published
access: free
published_at: 2026-12-07T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
    - https://github.com/openai/symphony
  references:
    - https://deepwiki.com/openai/symphony
  generated_at: 2026-12-07T09:58:09.465Z
---

# Symphony 源码导读：用 OTP 把 issue 队列变成 Codex 长跑调度器

## 核心结论

Symphony 不是一个 agent 框架，而是一层**工作调度器 + 执行隔离层**：它把 issue tracker 当成任务队列，把 Codex 当成可以随时重启的 worker，把「一次 issue 的处理」拆成 workspace、prompt、app-server 会话、turn 循环和重试状态。

读完源码后，最值得记住的是四个取舍：

- **单一写者**：所有调度状态（`running` / `claimed` / `blocked` / `retry_attempts`）只由 `SymphonyElixir.Orchestrator` 这个 `GenServer` 修改，换来的是一致性，代价是 tracker 的同步 HTTP 调用会阻塞整个决策循环。
- **契约在仓库里**：`WORKFLOW.md` 的 YAML front matter 是运行时配置，Markdown 正文是 prompt 模板；`WorkflowStore` 每秒比对文件指纹并保留「最后可用配置」，坏配置不会拖垮正在跑的服务。
- **协议客户端刻意做薄**：`Codex.AppServer` 直接手写 JSON-RPC 行协议，只实现 `initialize`、`thread/start`、`turn/start` 和收流分支；能力扩展点放在 host 侧的动态工具上，而不是把 tracker 凭据塞进子进程。
- **状态只在内存里**：没有数据库，重启后 `running`、`blocked`、`retry` 全部消失，只能靠 tracker 状态和保留的 workspace 重新收敛。

因此它适合「可信环境里、单团队、单节点、希望把 agent 当长跑守护进程来运维」的场景；不适合多租户、强审批流或需要跨重启精确续跑的场景。

## 背景

团队里常见的 agent 用法是：人开一个终端，把 issue 贴给 Codex，盯着它改代码、跑测试、开 PR。任务一多，瓶颈就从「写代码」变成「盯会话」：谁在跑、跑到哪、失败了要不要重试、两个 issue 会不会改到同一个目录。

Symphony 把这个过程改造成守护进程：轮询 tracker 的活跃状态，为每个 issue 建独立工作区，在 workspace 里启动 Codex app-server，把 workflow prompt 作为第一轮任务发过去，然后持续消费事件、统计 token、按状态回收或重试。仓库根目录的 `SPEC.md` 是一份语言无关的契约（Draft v1），`elixir/` 是可运行的参考实现（`mix.exs` 里版本为 `0.0.3`，要求 Elixir `~> 1.19`）。`elixir/AGENTS.md` 明确了两者关系：实现可以是规范超集，但不得与规范冲突。

还要注意仓库的自我定位：README 称其为 "low-key engineering preview"，`CLI` 甚至强制要求一个显式的免责参数 `--i-understand-that-this-will-be-running-without-the-usual-guardrails`，否则直接打印红色告示并退出。这意味着阅读它的正确姿势是**学架构、抄边界**，而不是把它当成开箱即用的生产中间件。

## 深入分析

### 从入口到监督树

读图目标：先看清「谁启动了谁」，以及哪些东西在 BEAM 内、哪些是外部进程。

```mermaid
flowchart TD
  accTitle: Symphony 运行组件与进程边界
  subgraph beam[单个 BEAM 节点]
    APP[Application Supervisor] --> WS[WorkflowStore]
    APP --> ARS[AgentRuntimeSupervisor]
    APP --> WEB[Phoenix 观测端点]
    ARS --> ORCH[Orchestrator GenServer]
    ARS --> TS[Task.Supervisor]
    ORCH -->|claim 与派发| TS
    TS --> RUN[AgentRunner 任务]
    RUN --> WSP[Workspace]
  end
  RUN -->|stdio JSON-RPC| CODEX[Codex app-server]
  ORCH -->|轮询与回查| TR[Tracker 适配器]
  TR --> EXT[(tracker API)]
  WSP --> FS[(workspace 根目录)]
  CODEX -.->|工具在宿主执行| TR
  WEB -->|snapshot 调用| ORCH
```

入口有两条，取决于运行形态。escript / `mix` 启动时，`SymphonyElixir.Application.start/2` 走 `start_runtime/0`；Burrito 打包的单文件运行时（环境变量 `__BURRITO=1`）则把 `CLI.main/2` 放进一个 `Task`，并把 `&start_runtime/0` 作为「启动回调」传进去。

`start_runtime/0` 先配置日志文件，再以 `:one_for_one` 启动五个子进程：`Phoenix.PubSub`、`WorkflowStore`、`AgentRuntimeSupervisor`、`HttpServer`、`StatusDashboard`。注意第二层：`AgentRuntimeSupervisor` 内部是 `:one_for_all`，同时挂着 `Task.Supervisor` 和 `Orchestrator`。这个选择很关键——调度权威一旦崩溃，所有在跑的 agent 任务会被一起重启掉，避免出现「状态没了但 worker 还在写代码」的孤儿进程。这是从代码结构可以直接读出的效果，至于是否刻意为之，属于合理推断。

`CLI` 的顺序也值得注意：它先用 `OptionParser` 解析 `--logs-root`、`--port` 和位置参数，检查免责参数，把 workflow 路径写进 `Application` 环境（`SymphonyElixir.Workflow.set_workflow_file_path/1`），然后才 `Application.ensure_all_started(:symphony_elixir)`，最后 monitor 顶层 `Supervisor`，正常退出返回 0，异常返回 1。也就是说，**配置路径在监督树启动之前就已经确定**，`WorkflowStore.init/1` 才能同步加载并决定「启动还是拒绝启动」。

目录与组件的对应关系可以压缩成一张短图：

```mermaid
flowchart TD
  accTitle: 关键目录到运行组件
  A["lib/symphony_elixir.ex<br/>Application"] --> B["orchestrator.ex<br/>调度权威"]
  G["config/schema.ex<br/>workflow_store.ex"] --> B
  B --> C["agent_runner.ex<br/>单次运行"]
  B --> F["tracker.ex<br/>各 provider adapter"]
  C --> D["workspace.ex<br/>path_safety.ex"]
  C --> E["codex/app_server.ex<br/>codex/dynamic_tool.ex"]
  H["status_dashboard.ex<br/>symphony_elixir_web/"] --> B
```

| 组件 | 边界 | 职责 | 状态位置 |
|---|---|---|---|
| `SymphonyElixir.CLI` | 宿主进程 | 参数解析、免责确认、设置 workflow 路径、等待监督树退出 | `Application` 环境 |
| `WorkflowStore` | BEAM 进程 | 加载 `WORKFLOW.md`、解析并校验、缓存最后可用配置、每秒探测变更 | `%State{path, stamp, workflow, settings}` |
| `Orchestrator` | BEAM 进程（单例） | 轮询、领取、派发、对账、重试、阻塞、快照 | `%State{}` 内存结构 |
| `Task.Supervisor` + `AgentRunner` | BEAM 进程（每 issue 一个任务） | 建 workspace、跑 hook、开 Codex 会话、跑 turn 循环 | 任务栈 + workspace 文件 |
| `Codex.AppServer` | 端口 + 子进程 | 启动 `codex app-server`、JSON-RPC 往返、收流、工具回调 | `session` map（port、thread_id 等） |
| `Tracker` + `*/*.ex` | BEAM 模块 + 外部 HTTP | 归一化 issue、分页读取、可选 provider 工具 | 无本地状态（读时取配置） |
| `Workspace` | 文件系统 | 目录命名、创建/复用、hook、删除、路径校验 | workspace 根目录 |
| `StatusDashboard` / Phoenix | BEAM 进程 / HTTP | 终端面板、LiveView、JSON API | 每次向 Orchestrator 取 snapshot |

外部依赖只有四类：tracker API（Linear / GitHub / Jira / Asana / GitLab）、可写的 workspace 根目录、目标机器上的 `codex`（以及 Git、`ssh`）、宿主侧凭据。没有消息队列，没有数据库，也没有独立的调度服务。

### 五条核心链路

#### 启动：从 CLI 到第一个 tick

读图目标：确认「启动失败」与「运行中加载失败」是两条完全不同的路径。

```mermaid
sequenceDiagram
  accTitle: 启动到首个 tick
  participant CLI
  participant APP as Application
  participant WS as WorkflowStore
  participant ORCH as Orchestrator
  participant TR as Tracker
  participant TS as Task.Supervisor
  CLI->>APP: ensure_all_started
  APP->>WS: 启动并加载 WORKFLOW.md
  WS-->>APP: 成功则继续，失败则整树起不来
  APP->>ORCH: 启动调度器
  ORCH->>WS: Config.settings
  WS-->>ORCH: 已校验的 settings
  ORCH->>TR: fetch_issues_by_states 终态
  TR-->>ORCH: 待清理 issue 列表
  ORCH->>ORCH: 清理工作区并 schedule_tick 0
  ORCH->>TR: 首个 tick 拉取活跃态
  TR-->>ORCH: 候选 issue
  ORCH->>TS: start_child AgentRunner
```

`WorkflowStore.init/1` 会执行 `Workflow.load/1 → Schema.parse/1 → Config.validate_settings/1`，任何一步失败都返回 `{:stop, reason}`，于是整个 application 启动失败；CLI 把它包装成 `Failed to start Symphony with workflow ...` 并以非零码退出。启动成功后，`Orchestrator.init/1` 读取配置，调用 `run_terminal_workspace_cleanup/0` 把 tracker 中已处于终态的 issue 对应工作区删掉，再 `schedule_tick(state, 0)` 立刻触发一轮。

这里有一个容易忽略的细节：tick 不是直接执行业务，而是先发一个带 `make_ref()` 令牌的 `{:tick, token}` 消息，`handle_info/2` 用模式匹配校验令牌，丢弃过期定时器；随后设置 `poll_check_in_progress`、通知面板，并在 20ms 后再发 `:run_poll_cycle`。这 20ms 是留给终端面板渲染「checking now…」的，属于可观测性对调度器的一点点让步。

#### 一次 tick：对账、校验、拉取、排序、派发

读图目标：看清「先对账、再校验、后拉取」的顺序，以及每个失败分支为什么只影响本轮。

```mermaid
sequenceDiagram
  accTitle: 一次 poll tick 的决策顺序
  participant O as Orchestrator
  participant T as Tracker
  participant W as WorkflowStore
  participant S as Task.Supervisor
  O->>O: reconcile_stalled_running_issues
  O->>T: fetch_issues_by_ids 运行中 issue
  alt 回查失败
    T-->>O: error，保留现有 worker
  else 回查成功
    T-->>O: 最新状态
    O->>O: 终态停止并清理，非活跃仅释放
  end
  O->>W: Config.validate 强制重载
  alt 配置无效
    W-->>O: error，跳过本轮派发
  else 配置有效
    W-->>O: ok
  end
  O->>T: fetch_issues_by_states 活跃态
  T-->>O: 候选列表
  O->>O: 按 priority created_at identifier 排序
  loop 每个候选
    O->>T: fetch_issues_by_ids 再校验
    T-->>O: 最新快照
    O->>S: start_child AgentRunner
  end
```

`handle_info(:run_poll_cycle, state)` 的实现只有四步：`refresh_runtime_config/1`、`maybe_dispatch/1`、`schedule_tick/2`、清除 `poll_check_in_progress`。真正的决策在 `maybe_dispatch/1`：

1. `reconcile_running_issues/1` 先处理停滞（`codex.stall_timeout_ms`），再按 id 批量回查运行中的 issue；终态则停 worker 并删工作区，非活跃或不再可路由则只停不删，回查结果里消失的 id 也按「不可见」处理。回查失败时只打 debug 日志并保留 worker，等下一轮。
2. `reconcile_blocked_issues/1` 对阻塞集合做同样的状态回查，但语义是「释放」而不是「停止」。
3. `Config.validate!/0` 实际调用 `WorkflowStore.force_reload/0`，等于每轮都重新读盘校验一次——这是规范要求的「防御性重载」，用来兜住文件监听漏事件的情况。
4. `Tracker.fetch_issues_by_states(active_states)` 拉候选，`available_slots/1` 判断全局余量。
5. `choose_issues/2` 排序后逐个 `should_dispatch_issue?/4`，命中就 `dispatch_issue/2`。

排序键是 `{priority_rank, created_at, identifier}`：priority 只认 1..4，其余（包括 `nil`）一律排到 5；`created_at` 缺失时用最大整数，保证「没有时间信息的排后面」；最后用 identifier 兜底，避免不稳定排序。

派发前还有一次逐 issue 的 `revalidate_issue_for_dispatch/3`：按 id 回查，确认仍在活跃态且仍可路由，才真正 `Task.Supervisor.start_child`。这一次回查不是冗余——从 tick 开始拉列表到真正派发之间，issue 可能已经被人改状态或加上阻塞关系。派发成功后，`running` 里写入一条包含 `pid`、`ref`、`started_at`、token 计数器和 `retry_attempt` 的条目，同时把 id 放进 `claimed`。**`claimed` 才是真正的「已占用」集合**，它覆盖运行中、重试等待和阻塞三种情况；`running` 只表示当前有活着的任务。

#### 单个 issue：一次 turn 的协议往返

读图目标：看清一条 turn 从 `turn/start` 到 `turn/completed` 之间，哪些消息上行、哪些事件下行。

```mermaid
sequenceDiagram
  accTitle: 一次 turn 的协议往返
  participant R as AgentRunner
  participant A as AppServer
  participant P as bash 子进程
  participant C as Codex
  participant O as Orchestrator
  participant T as Tracker
  R->>A: start_session
  A->>P: Port.open bash -lc
  A->>C: initialize
  C-->>A: result
  A->>C: thread/start 带 dynamicTools
  C-->>A: thread.id
  R->>A: run_turn prompt
  A->>C: turn/start
  C-->>A: turn.id
  A-->>O: session_started thread-turn
  loop 直到本轮结束
    C-->>A: 通知与用量
    A-->>O: codex_worker_update
  end
  C-->>A: turn/completed
  A-->>R: ok
  R->>T: fetch_issues_by_ids 判断是否续跑
```

`start_session/2` 做四件事：`DynamicTool.bind/0` 捕获当前 tracker 配置与工具规格；校验 workspace 必须在 workspace root 之内（本地还会解析符号链接）；用 `Port.open` 启动 `bash -lc "<unset ...> && exec <codex.command>"`，`cd` 到 workspace，按行切分（单行上限 1 MiB），并把 stderr 合并进 stdout；然后依次发 `initialize`（id 1，声明 `experimentalApi` 与 clientInfo）和 `initialized`，再发 `thread/start`（id 2，带 `approvalPolicy`、`sandbox`、`cwd`、`dynamicTools`），从返回里取 `thread.id`。

`run_turn/4` 发 `turn/start`（id 3，带 `threadId`、文本输入、`cwd`、标题、`approvalPolicy`、`sandboxPolicy`），拿到 `turn.id` 后拼出 `session_id = "<thread_id>-<turn_id>"`，向 orchestrator 发一条 `:session_started`。之后进入 `receive_loop/6`：每读到一行就 `Jason.decode`，按 `method` 分派；`turn/completed` 返回成功，`turn/failed` / `turn/cancelled` 返回错误，其余通知原样上抛。超时用的是 `codex.turn_timeout_ms`，但它是**静默超时**：每来一行就重置，所以它不是单轮总时长上限——`elixir/README.md` 也专门提醒了这一点。

上层 `AgentRunner` 的循环在 `do_run_codex_turns/8`：第一轮用 `PromptBuilder.build_prompt/2` 渲染模板，之后每轮用固定的 continuation guidance；每轮结束调用 `continue_with_issue?/2` 回查 issue，仍活跃且可路由就继续，直到 `agent.max_turns`。**`max_turns` 只约束单次 worker 生命周期内的连续 turn**；worker 正常退出后，orchestrator 还会安排一次新的续跑，那个新 worker 会重新开 session，不受前一个 worker 的 turn 计数影响。

#### 工具回调：能力留在宿主侧

读图目标：看清 Codex 发出工具调用后，凭据为什么不需要进入子进程。

```mermaid
sequenceDiagram
  accTitle: 工具回调在宿主侧的闭环
  participant C as Codex
  participant A as AppServer
  participant D as DynamicTool
  participant TR as Tracker
  participant L as Linear API
  C->>A: item/tool/call linear_graphql
  A->>D: execute tool arguments
  D->>TR: execute_bound_agent_tool
  TR->>L: GraphQL 请求 使用宿主 token
  L-->>TR: 响应
  TR-->>D: success 与 contentItems
  D-->>A: 归一化结果
  A->>C: JSON-RPC result
  A-->>A: 记录 tool_call_completed
```

绑定发生在会话启动时，而不是每次调用时：`Tracker.bind_agent_tools/0` 把 `adapter`、`tracker_settings`、`tool_specs`、`secret_environment_names` 打包成一个 map，`AppServer` 把它存进 session。这样即使中途 `WORKFLOW.md` 被改，正在跑的会话仍然使用启动时那份配置，不会出现「广告的工具」和「执行时用的凭据」错位。

工具执行是同步的：`AppServer` 收到 `item/tool/call`，从 params 里取 `tool` 与 `arguments`，调用 `tool_executor`（默认 `DynamicTool.execute/4`），后者转到 `Tracker.execute_bound_agent_tool/4`，最终落到适配器的 `execute_agent_tool/3`。Linear 适配器只暴露一个 `linear_graphql`，入参是 `query` 加可选 `variables`，返回统一结构 `{"success", "output", "contentItems"}`；失败也返回结构化 payload，而不是让会话挂住。

凭据隔离做了两层：`Port.open` 的 `env` 里把声明的 secret 变量设成 `false`（删除），启动命令里再加一句 `unset <names>`；`secret_environment_names` 由适配器给出，Linear 默认包含 `LINEAR_API_KEY` 以及配置中 `$VAR` 引用到的名字。要注意的是，工具本身**不做作用域收窄**：`project_slug` 只约束调度读取，`linear_graphql` 能访问 token 能访问的一切，这一点在 README 里有明确声明，属于使用方要自己承担的风险。

#### 失败与恢复：DOWN、重试、停滞、阻塞

读图目标：看清「正常退出」和「异常退出」走的是两条不同的重试路径。

```mermaid
sequenceDiagram
  accTitle: worker 退出后的重试与回收
  participant O as Orchestrator
  participant R as AgentRunner
  participant T as Tracker
  participant W as Workspace
  R-->>O: DOWN 或 codex 事件
  alt 正常退出
    O->>O: 标记完成并排 1s 续跑
  else 异常或停滞
    O->>O: attempt 加一 指数退避
  end
  O->>T: 定时器到期后回查 issue
  alt 终态
    O->>W: 删除工作区并释放 claim
  else 仍活跃
    O->>O: 检查槽位与 worker host
    O->>R: 重新派发
  else 槽位不足
    O->>O: attempt 加一 再等待
  end
```

`Orchestrator` 在 `spawn_issue_on_worker_host/5` 里对任务 `Process.monitor/1`，收到 `{:DOWN, ref, :process, _pid, reason}` 后按 `ref` 反查 issue id，取走 running 条目、累计运行时长，然后分派：

- `reason == :normal`：把 id 放进 `completed`（纯簿记），并 `schedule_issue_retry(issue_id, 1, delay_type: :continuation)`，1 秒后回查；如果 issue 仍活跃，就重新派发一个新 worker。
- 其他原因：`next_retry_attempt_from_running/1` 取当前 attempt 加一，按 `min(10_000 × 2^(attempt-1), agent.max_retry_backoff_ms)` 退避，指数最多放大到 2^10。
- 阻塞优先于重试：如果 running 条目里 `last_codex_event` 是 `:turn_input_required` 或 `:approval_required`，或最后一条消息是 `mcpServer/elicitation/request`，则走 `stop_and_block_issue/4`——任务停掉，但 **id 仍留在 `claimed`**，同时写入 `blocked`，等待人工处理后由对账逻辑释放。

重试定时器同样带令牌：`schedule_issue_retry/4` 生成新的 `retry_token`，`handle_info({:retry_issue, issue_id, token})` 只有 token 匹配才继续，旧定时器即使已经在邮箱里也会被丢弃。回查失败、槽位不足、派发前复核失败都会让 attempt 加一继续排队，而不是丢掉任务。

停滞检测在每轮对账的最前面：`stall_elapsed_ms/2` 用 `last_codex_timestamp`（没有就用 `started_at`）和当前时间比较，超过阈值就停 worker 并按失败重试；如果停滞期间已经处于「需要输入」状态，则转为阻塞而不是重试。

### 机制：单写者调度与领取集合

读图目标：把 `running`、`retry_attempts`、`blocked`、`claimed` 四个集合的迁移关系一次看清。

```mermaid
stateDiagram-v2
  accTitle: issue 在调度器内的状态迁移
  [*] --> Idle
  Idle --> Running: dispatch 命中
  Running --> RetryWait: 正常退出 1s 续跑
  Running --> RetryWait: 异常退出或停滞
  Running --> Blocked: 需要输入或审批
  RetryWait --> Running: 复核通过且有槽位
  RetryWait --> RetryWait: 槽位不足 attempt 加一
  RetryWait --> Idle: 终态或不可路由
  Blocked --> Idle: 终态或离开活跃态
  Running --> Idle: 终态 清理工作区
```

所有迁移都发生在 `Orchestrator` 的 `handle_info/2` / `handle_call/3` 里，没有别的进程能写这些 map。`State` 结构（`orchestrator.ex`）把 `running`、`completed`、`claimed`、`blocked`、`retry_attempts`、`codex_totals`、`codex_rate_limits` 放在一起，`snapshot/2` 再把它们投影成只读视图给面板和 API。

几个实现细节决定了行为边界：

- **`claimed` 是派发闸门**。`should_dispatch_issue?/4` 同时检查 `claimed`、`running`、`blocked`，所以一个 issue 在重试等待期间不会被另一轮 tick 重复派发。
- **attempt 的语义是「第几次重试」**。首次派发传 `nil`，`normalize_retry_attempt/1` 归一成 0；重试派发传具体 attempt，运行条目里保留它，下次失败时据此继续放大退避。
- **正常退出的续跑不受 `max_turns` 约束**。`max_turns` 在 `AgentRunner` 内部；跨 worker 的续跑由 orchestrator 的 1 秒定时器驱动，只要 issue 还在活跃态就会一直续。
- **崩溃语义是「一起重来」**。`AgentRuntimeSupervisor` 的 `:one_for_all` 保证 Orchestrator 挂掉时 Task.Supervisor 一起重启，在跑的任务被清掉；新 Orchestrator 从空状态开始，靠 tracker 重新收敛。

代价也很直接：tracker 的读取是同步调用，发生在 `handle_info/2` 里，所以一次慢请求会同时拖住 tick、面板快照和 `/api/v1/refresh`。`snapshot/2` 默认 15 秒超时并返回 `:timeout`，就是这种设计的缓冲带——它把「调度器忙」显式暴露成可观测状态，而不是让调用方无限等待。

### 机制：WORKFLOW.md 热加载与最后可用配置

读图目标：看清「文件变了」到「新配置生效」之间，失败为什么不会中断服务。

```mermaid
sequenceDiagram
  accTitle: 配置热加载与最后可用版本
  participant W as WorkflowStore
  participant F as WORKFLOW.md
  participant S as Config.Schema
  participant O as Orchestrator
  loop 每 1000ms 或读取时
    W->>F: stat 与读取内容
    F-->>W: mtime size 内容哈希
    alt 指纹变化
      W->>S: parse 与校验
      alt 成功
        S-->>W: 新 settings
        W->>W: 替换 last-known-good
      else 失败
        W->>W: 保留旧 settings 并记日志
      end
    end
  end
  O->>W: settings 或 force_reload
  W-->>O: 当前生效配置
```

`Workflow.load/1` 只做文本层的事：按 `---` 切出 front matter 与正文，front matter 交给 `YamlElixir` 解码，非 map 直接报 `:workflow_front_matter_not_a_map`，正文 `trim` 后同时作为 `prompt` 和 `prompt_template` 返回。

`WorkflowStore` 负责「什么时候重新加载」。它缓存 `{path, stamp, workflow, settings}`，`stamp` 是 `{mtime, size, phash2(content)}` 三元组；每 1000ms 的 `:poll` 和每次 `settings/0`、`current/0` 调用都会触发一次 `reload_state/1`，先比路径再比指纹，指纹没变就直接复用。加载失败时 `reload_state/1` 返回 `{:error, reason, old_state}`，调用方拿到的是**旧配置**，同时打一条 `keeping last known good configuration` 的错误日志。这就是「坏配置不拖垮服务」的实现位置。

`Config.Schema` 用 Ecto 的 embedded schema 做类型与默认值，关键默认值包括：`polling.interval_ms=30_000`、`agent.max_concurrent_agents=10`、`agent.max_turns=20`、`agent.max_retry_backoff_ms=300_000`、`codex.command="codex app-server"`、`codex.turn_timeout_ms=3_600_000`、`codex.read_timeout_ms=5_000`、`codex.stall_timeout_ms=300_000`、`hooks.timeout_ms=60_000`、`server.host="127.0.0.1"`。它还做了三件容易漏的事：

- **键名归一**：YAML 里的 atom / string key 统一转成字符串，嵌套 map 递归处理，避免 `Map.get` 拿不到值。
- **`$VAR` 只对声明的位置生效**：`workspace.root` 这类路径值会解析 `$VAR`，空的 secret 环境变量会被归一成 `nil`（当作缺失），而 `codex.command` 保持 shell 字符串原样，交给 `bash -lc` 去展开。
- **provider 默认值收口**：`linear` 和 `memory` 有内置的活跃/终态列表，其他 kind 必须显式配置；Linear 还把旧的扁平字段（`endpoint`、`api_key`、`project_slug`、`assignee`）合并进 `provider`，并据此计算 `secret_environment_names`。

Prompt 渲染在 `PromptBuilder`：`Solid.parse!` 加 `strict_variables: true, strict_filters: true`，未知变量或过滤器直接抛错，并包装成 `template_parse_error` / `template_render_error`。模板正文为空时回退到 `Config` 里的默认 prompt，但**文件读取或解析失败不会静默回退**——启动阶段直接失败，运行阶段由 `WorkflowStore` 保留旧版本。

### 机制：app-server 协议客户端

读图目标：把收流循环的分支和「什么时候算失败」画清楚。

```mermaid
flowchart TD
  accTitle: app-server 收流循环的分支
  L["读到一行"] --> J{"JSON 可解析"}
  J -->|否| LOG["按诊断日志处理"] --> L
  J -->|是| M{"method 是什么"}
  M -->|turn/completed| OK["本轮成功"]
  M -->|turn/failed 或 cancelled| ERR["本轮失败"]
  M -->|item/tool/call| TOOL["宿主执行工具"] --> L
  M -->|审批请求| AP{"approval_policy 为 never"}
  AP -->|是| AUTO["自动批准"] --> L
  AP -->|否| NEED["返回需要输入"]
  M -->|其他通知| NOTE["上报事件"] --> L
  L --> TO{"静默超时"}
  TO -->|是| TERR["turn_timeout"]
```

这个客户端只有约 700 行，却覆盖了会话生命周期的全部关键点：

- **传输**：`Port.open({:spawn_executable, bash}, [:binary, :exit_status, :stderr_to_stdout, line: 1_048_576, cd: workspace, env: ...])`，命令是 `unset <secret> && exec <codex.command>`。`line` 模式让 Elixir 按行投递 `{:eol, chunk}` / `{:noeol, chunk}`，后者由 `receive_loop/6` 累积到下一行，避免长 JSON 被截断。
- **请求/响应关联**：只有三个固定 id（1/2/3），`await_response/2` 在 `codex.read_timeout_ms` 内等待同 id 的 `result` 或 `error`，等待期间收到其他消息只记 debug 日志并继续等。
- **审批策略**：`approval_policy` 为 `"never"` 时 `auto_approve_requests` 为真，`item/commandExecution/requestApproval`、`execCommandApproval`、`applyPatchApproval`、`item/fileChange/requestApproval` 会被直接回 `acceptForSession` / `approved_for_session`；否则返回 `:approval_required`，最终变成 orchestrator 里的 blocked。
- **用户输入**：`item/tool/requestUserInput` 只有在问题 id 以 `mcp_tool_call_approval_` 开头且选项里能找到「Approve this Session / Approve Once / approve*」时才自动作答，其余一律视为需要人工。
- **失败分类**：`{:port_exit, status}`、`{:response_timeout, ...}`、`{:turn_timeout, ...}`、`{:turn_failed, params}`、`{:turn_cancelled, params}`、`{:turn_input_required, payload}`、`{:approval_required, payload}`，上层据此决定重试还是阻塞。
- **诊断输出**：stderr 合并进 stdout 后，无法解析成 JSON 的行会被截断到 1000 字节并按是否含 error/warn 等关键词分级记录；只有以 `{` 开头的行才会额外上报一条 `:malformed` 事件，避免把普通日志当成协议消息。

它的取舍是**不做版本协商**：clientInfo 固定 `symphony-orchestrator / 0.1.0`，方法名和字段名直接对齐当时的 Codex app-server。升级 Codex 时，这个文件就是兼容性边界；`SPEC.md` 也把 `approval_policy`、`thread_sandbox`、`turn_sandbox_policy` 的取值交给目标版本定义，而不是在 Symphony 里维护枚举。

### 机制：工作区隔离与路径边界

读图目标：看清一个 issue identifier 如何变成目录名，以及哪一步会拒绝启动。

```mermaid
flowchart TD
  accTitle: 工作区路径的构造与校验
  ID["issue.identifier"] --> SAN{"sanitize 后是否改变"}
  SAN -->|否| KEY["原标识符"]
  SAN -->|是| KEY2["标识符--sha256 前 16 位"]
  KEY --> PATH["拼接 workspace root"]
  KEY2 --> PATH
  PATH --> CAN["逐段解析符号链接"]
  CAN --> IN{"canonical 路径在 root 之内"}
  IN -->|否| DENY["拒绝启动本轮"]
  IN -->|是| MK{"目录已存在"}
  MK -->|是| READY["复用且不跑 after_create"]
  MK -->|否| NEW["创建并执行 after_create"]
  NEW --> READY
```

`Workspace.workspace_key/1` 先做字符替换：把 `[^a-zA-Z0-9._-]` 全部换成 `_`；如果替换改变了原值，再追加 `--` 加原 identifier 的 SHA-256 前 16 个十六进制字符。这样 `ABC/123` 和 `ABC_123` 不会撞到同一个目录，同时「没被改动」的 identifier 仍然得到稳定、可预测的目录名。

本地路径还要过 `PathSafety.canonicalize/1`：它不是简单调 `realpath`，而是自己逐段 `lstat`，遇到符号链接就把目标展开后继续解析剩余段，遇到不存在的段则保留字面值返回。这样既能识别「workspace 通过符号链接逃出 root」，也能在目录尚未创建时给出可用的绝对路径。`validate_local_workspace_path/2` 随后比较 canonical 后的 workspace 与 root：等于 root 拒绝，不在 root 前缀下拒绝，字面在 root 下但 canonical 逃逸则报 `:workspace_symlink_escape`。

`create_for_issue/2` 的顺序是：算 key → 拼路径 → 校验 → `ensure_workspace` → 仅在新建时跑 `after_create`；hook 失败会删掉刚建好的目录并返回错误，避免留下半成品被下一轮误当成「已存在」而复用。本地用 `File.rm_rf!` + `mkdir_p!`，远程则拼一段带 `set -eu` 的 shell，把 `created` 标志和 `pwd -P` 结果用特殊 marker 打回来解析。

hook 的执行统一走 `run_hook/5`：`sh -lc` 起子进程，`Task.async` + `Task.yield(timeout)` 控制超时，超时用 `Task.shutdown(:brutal_kill)` 强杀；`before_run` 失败会中断本轮，`after_run` / `before_remove` 失败只记日志。删除时还有一条 `remove_recorded/2` 路径：先确认记录下来的绝对路径仍在允许范围内，再执行删除，防止用持久化的旧路径删到别处。

最后一道边界在 Codex 侧：默认 `turn_sandbox_policy` 是 `workspaceWrite`，`writableRoots` 只包含当前 workspace，`readOnlyAccess` 为 `fullAccess`，`networkAccess` 为 `false`；本地还会先 canonicalize 这个 root。远程执行时不做本地 canonicalize（路径语义在远端），改为把 workspace 原样交给远端 shell，这也是 SSH worker 模式要求「远端环境自洽」的原因。

### 可观测性与 token 计数

观测面是可选组件：`server.port` 或 CLI `--port` 有值时，`HttpServer` 才启动 Phoenix 端点（Bandit），默认绑定 `127.0.0.1`。`Orchestrator.snapshot/2` 是唯一数据源，`Presenter` 负责投影，LiveView 和 JSON API 都读它。

| 端点 | 行为 |
|---|---|
| `GET /api/v1/state` | 运行中、重试中、阻塞中的条目，token 总计与速率限制快照 |
| `GET /api/v1/<issue_identifier>` | 按 identifier 查单条，找不到返回 404 `issue_not_found` |
| `POST /api/v1/refresh` | 触发一次轮询，202 返回 `queued` / `coalesced` |
| `GET /` | LiveView 面板，订阅 `observability:dashboard` 主题 |

`StatusDashboard.notify_update/1` 实际上就是向 `SymphonyElixir.PubSub` 的 `observability:dashboard` 广播 `:observability_updated`；LiveView 收到后重新 `Presenter.state_payload/2`，也就是再向 Orchestrator 要一次快照。终端面板则按 `observability.render_interval_ms` 自己节流重绘。

token 计数值得单独说一句，因为协议里的 `usage` 语义容易用错。`docs/token_accounting.md` 解释得很清楚：Codex 的 `total_token_usage` 是累计快照，`last_token_usage` 是本次增量，`thread/tokenUsage/updated` 是流式通知。`integrate_codex_update/2` 因此不直接累加每次上报的 `total`，而是维护 `codex_last_reported_*`，用「本次绝对值 − 上次已上报值」得到增量，并且只在 `next_total >= prev_reported` 时取正差，否则记 0。这样重复通知、乱序通知和 `turn/completed` 里的终值都不会把总量算重。

## 实践建议

### 最小接入：三个文件、两组环境变量

读图目标：把「跑起来」需要的东西收敛到最少。

```mermaid
flowchart TD
  accTitle: 最小接入涉及的文件与配置
  REPO["你的仓库"] --> WF["WORKFLOW.md"]
  WF --> FM["front matter<br/>tracker polling workspace hooks agent codex"]
  WF --> BODY["Markdown prompt 模板"]
  ENV["LINEAR_API_KEY 等宿主环境变量"] --> FM
  BIN["symphony 可执行文件"] --> WF
  BIN --> FLAGS["--logs-root 与 --port"]
  FM --> RUN["每个 issue 一个 workspace 与一个 Codex 会话"]
```

最小可运行集合：

1. **一份 `WORKFLOW.md`**：front matter 至少要有 `tracker.kind` 和 `tracker.provider`（Linear 需要 `project_slug`），正文写清楚 agent 的工作约定。
2. **宿主环境变量**：Linear 用 `LINEAR_API_KEY`；GitHub 用 `GITHUB_TOKEN`；Jira 用 `JIRA_BASE_URL` / `JIRA_EMAIL` / `JIRA_API_TOKEN`；Asana 用 `ASANA_PAT`；GitLab 用 `GITLAB_PAT`。不要把这些字面量写进仓库里的 `WORKFLOW.md`。
3. **可执行文件与外部命令**：`mix build` 会生成 `bin/symphony`（escript，`main_module` 是 `SymphonyElixir.CLI`）；发布产物用 Burrito 打四个平台。无论哪种形态，目标机器仍然需要 `codex`、`git`，走 SSH worker 时还需要 `ssh`。

一个够用的骨架：

```yaml
tracker:
  kind: linear
  provider:
    project_slug: "your-project-slug"
  required_labels: []
  active_states: [Todo, In Progress]
  terminal_states: [Done, Cancelled]
polling:
  interval_ms: 5000
workspace:
  root: ~/symphony-workspaces
hooks:
  after_create: |
    git clone --depth 1 git@github.com:your-org/your-repo.git .
agent:
  max_concurrent_agents: 4
  max_turns: 20
codex:
  command: codex app-server
  approval_policy: never
  thread_sandbox: workspace-write
```

启动命令要注意一个文档与实现的偏差：`cli.ex` 的 `require_guardrails_acknowledgement/1` 是无条件执行的，所以当前版本必须带免责参数，否则会打印告示并 `System.halt(1)`：

```bash
./bin/symphony --i-understand-that-this-will-be-running-without-the-usual-guardrails \
  --logs-root ./log ./WORKFLOW.md
```

`elixir/README.md` 的快速开始里没有这个参数，属于文档滞后；以源码为准更稳妥。

### 部署边界

读图目标：分清「一个二进制」和「它仍然依赖什么」。

```mermaid
flowchart LR
  accTitle: 部署边界与外部依赖
  HOST["单台主机"] --> BIN["symphony 单文件"]
  BIN --> DEP["codex git ssh"]
  BIN --> FS["workspace root 可写"]
  BIN --> NET["tracker API 与模型网络"]
  BIN -->|--port| DASH["Phoenix 127.0.0.1"]
  BIN -->|worker.ssh_hosts| REMOTE["远程 worker 主机"]
  REMOTE --> RDEP["相同的 codex 与凭据"]
```

| 边界 | 说明 |
|---|---|
| 进程 | 一个 BEAM 节点；Orchestrator 是单例，重启即丢运行态 |
| 文件系统 | workspace root 必须可写；每个 issue 一个子目录；日志默认在 `./log` |
| 网络出站 | tracker API、模型/Codex 所需网络；`networkAccess: false` 时容器内 DNS 可能失败 |
| 入站 | 只有显式开 `--port` 才有 HTTP；默认 `127.0.0.1`，不要直接暴露公网 |
| 远程执行 | `worker.ssh_hosts` 只是把「跑 Codex 的机器」外移，调度仍是单点；远端要有同样的 `codex`、Git 与凭据 |
| 凭据 | tracker token 留在宿主；Codex 子进程被去掉声明的变量；但工具本身仍以宿主 token 的完整权限执行 |

### 选型：什么时候值得用

读图目标：用四个约束快速判断「该用 / 该先改造」。

```mermaid
flowchart TD
  accTitle: 是否采用 Symphony 的判断路径
  Q1{"issue 能由单一 prompt 闭环"} -->|否| NO["先拆分工作流或保留人工"]
  Q1 -->|是| Q2{"可接受无人值守执行"}
  Q2 -->|否| STRICT["收紧 sandbox 与审批 先小范围试"]
  Q2 -->|是| Q3{"需要跨机执行"}
  Q3 -->|是| SSH["配置 worker.ssh_hosts"]
  Q3 -->|否| LOCAL["本机 worker"]
  SSH --> Q4{"需要可视化运维"}
  LOCAL --> Q4
  Q4 -->|是| UI["开启 --port 与 JSON API"]
  Q4 -->|否| LOG["依赖结构化日志"]
```

适合：issue 描述足够完整、验收标准可写进模板、团队能接受 agent 直接改仓库并开 PR、运行在可信网络里、希望用「一个常驻进程」替代「一堆终端会话」。

不适合：需要多租户隔离、需要强审批链路（当前遇到审批就 blocked，等人处理）、需要跨重启精确恢复 retry 计时、或者 issue 本身需要多轮人工澄清才能开始。

### 排障：从症状出发

读图目标：把「看起来卡住了」拆成可检查的几段。

```mermaid
flowchart TD
  accTitle: 从症状定位到检查点
  S1["启动即退出"] --> C1["核对 WORKFLOW.md 与 tracker.kind"]
  S2["不派发"] --> C2["读 snapshot 的 claimed blocked 槽位"]
  C2 --> C3["核对 active_states 与 dispatchable"]
  S3["反复重试"] --> C4["看 retry error 文案"]
  C4 --> C5["区分回查失败 槽位不足 worker 退出"]
  S4["长时间无事件"] --> C6["比对 stall_timeout 与最后事件时间"]
  S5["工具调用报错"] --> C7["检查宿主 secret 与 token 作用域"]
```

| 症状 | 先看什么 | 常见原因 |
|---|---|---|
| 启动即退出 | CLI stderr、`WORKFLOW.md` 是否能被 YAML 解析、`tracker.kind` | front matter 不是 map、缺 token、Linear 缺 `project_slug`、免责参数没带 |
| 服务在跑但从不派发 | `GET /api/v1/state` 的 `claimed`、`blocked`、`polling` | issue 不在 `active_states`、`dispatchable=false`、required label 不匹配、槽位被占满 |
| 同一 issue 反复重试 | `retrying[].error` | 回查失败、槽位不足、worker 异常退出、 workspace 建不起来 |
| 长时间没有 Codex 事件 | 条目里的 `last_event_at` 与 `codex.stall_timeout_ms` | 模型/网络卡住、Codex 进程已退出但未上报、turn 在等审批 |
| 工具调用失败 | `last_message` 与宿主环境 | 变量名不在 `secret_environment_names`、token 过期、GraphQL 权限不足 |
| 面板/接口超时 | `snapshot` 返回 `snapshot_timeout` | Orchestrator 正卡在同步 tracker 请求里，等本轮结束再看 |

### 已知限制

- **状态不持久**：`running`、`claimed`、`blocked`、`retry_attempts` 全在内存；重启后 blocked 清空，仍活跃的 issue 会重新变成候选（`elixir/README.md` 明确说明）。重试计时器也不会恢复。
- **单节点调度**：`worker.ssh_hosts` 只解决执行位置，不解决调度高可用；Orchestrator 仍是单点。
- **同步调用阻塞决策**：tracker 请求发生在 `GenServer` 回调里，一次慢请求会顺延 tick、快照与 refresh。
- **协议强耦合**：`AppServer` 硬编码方法名与字段，没有版本协商；升级 Codex 需要同步改这个文件。
- **审批即阻塞**：`approval_policy` 不是 `never` 时，审批请求会让 issue 进入 blocked，等人处理；没有内建的人机审批界面。
- **工具权限等于 token 权限**：`linear_graphql` 等工具不做项目级收窄，`project_slug` 只影响调度读取。
- **`turn_timeout_ms` 不是总时长**：它是静默超时，长轮次只要持续有事件就不会触发。
- **覆盖率门槛有例外**：`mix.exs` 把覆盖率阈值设为 100%，但 `ignore_modules` 同时排除了 Orchestrator、AgentRunner、AppServer、Workspace 等核心模块，读覆盖率数字时要看清口径。
- **文档与实现有偏差**：例如 CLI 的免责参数在 README 快速开始里缺失；接入时以源码和 `mix help` 为准。

## 参考来源

- [openai/symphony 仓库](https://github.com/openai/symphony)
- [SPEC.md：语言无关的服务契约](https://github.com/openai/symphony/blob/main/SPEC.md)
- [elixir/README.md：运行、配置与各 tracker 适配器说明](https://github.com/openai/symphony/blob/main/elixir/README.md)
- [orchestrator.ex：调度状态机与重试](https://github.com/openai/symphony/blob/main/elixir/lib/symphony_elixir/orchestrator.ex)
- [app_server.ex：stdio JSON-RPC 客户端](https://github.com/openai/symphony/blob/main/elixir/lib/symphony_elixir/codex/app_server.ex)
- [workspace.ex：工作区生命周期与路径校验](https://github.com/openai/symphony/blob/main/elixir/lib/symphony_elixir/workspace.ex)
- [config/schema.ex：配置模型与默认值](https://github.com/openai/symphony/blob/main/elixir/lib/symphony_elixir/config/schema.ex)
- [Codex app-server 文档](https://developers.openai.com/codex/app-server/)
- [DeepWiki：openai/symphony](https://deepwiki.com/openai/symphony)
