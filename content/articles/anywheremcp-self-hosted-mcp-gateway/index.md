---
slug: anywheremcp-self-hosted-mcp-gateway
title: AnywhereMCP 源码导读：可审批、可撤销的自托管 MCP 网关
summary: 从入口鉴权、作用域策略、一次性审批到目录能力与固定作业，拆解 AnywhereMCP 如何把远程 MCP 访问约束在一个可信工作区。
topics:
- mcp
- open-source
tags:
- architecture
- protocol
- sandbox
- state-machine
- rust
language: zh
status: published
access: free
published_at: 2026-12-26T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/farrashaykar/anywheremcp
  references: []
  generated_at: 2026-12-26T08:09:54.288Z
---

## 核心结论

- AnywhereMCP 是**单所有者、单工作区**的自托管 MCP 网关。它把远程客户端的工具调用收束到私有状态库和可信 checkout，而不是提供一个多租户的公共代理。
- ==审批是两阶段提交，不是回调执行==：批准只改变状态，客户端必须用同一令牌调用 `approval_resume`；恢复时先把 `approved` 原子改为 `consumed`，再执行副作用。
- ==写入用修订摘要做乐观并发==，配合临时文件、硬链接占位和原子替换；它只覆盖网关进程内的并发，不能替代跨进程文件锁。
- ==固定作业不等于沙箱==：agent 只能选作业名，不能传 argv；主机作业仍以服务账号权限运行，Docker 隔离需要 owner 显式配置。

::principle[授权、审批、执行三段分离，任何工具参数都不能绕过入口、作用域和策略检查]

## 背景

远程网页助手通常运行在厂商服务器上，无法访问开发者笔记本的 `localhost`。AnywhereMCP 把网关放在持有 checkout 的主机上，通过运维隧道暴露 `/mcp`，把控制台留在 loopback。

仓库是一个 Rust 二进制，默认 `:8931` 为 MCP 监听、`:8932` 为 Owner API。私有状态目录与工作区必须分离，`init` 会拒绝把两者放在彼此内部。

本文以 reviewer 只读读取 `readme.md` 为主线：客户端拿只读令牌调用 `read_file`，所有者在控制台或手机批准，客户端再用同一令牌调用 `approval_resume` 取回内容与摘要。接下来的系统全景、组件拆解、运行链路与机制分析构成深入分析部分。

## 系统全景

### 典型用例与信任边界

这个用例同时受三条约束：远程客户端不能直接访问本机端口；模型输出和文件内容都不可信；审批、令牌和文件写入必须可追溯、可撤销。

读图目标：先看进程与信任边界，再看一次工具调用会经过哪些长期状态。

```mermaid
flowchart TD
  accTitle: 核心信任边界与进程划分
  Client([MCP 客户端]):::entry
  Console([本地面板与 CLI]):::entry
  subgraph Host[本机主机]
    subgraph Gateway[网关进程]
      Mcp[MCP 入口]:::core
      Admin[Owner API]:::core
      Core[鉴权与审批]:::core
      Files[工作区能力]:::core
    end
    DB[(SQLite 状态库)]:::store
    WS[(工作区目录)]:::store
  end
  Client --> Mcp
  Console --> Admin
  Mcp --> Core
  Admin --> Core
  Core --> DB
  Core --> Files
  Files --> WS
```

`MCP 入口` 与 `Owner API` 在同一个网关进程里，却监听不同端口；前者可经隧道暴露，后者只接受本机 Host/Origin 和 owner key。两者最终都调用 `鉴权与审批`，再由它读写 SQLite 或调用工作区能力。

`SQLite 状态库` 保存令牌、策略、审批、审计和检查点；`工作区目录` 只保存被操作的文件。把状态放在私有目录、把文件放在共享 checkout，是为了让“谁能调用”和“能改哪些文件”拥有不同的备份、权限和清理策略。

### 可选执行面

读图目标：可选执行面怎样把调用送到外部世界，同时保持“只能选名字、不能改参数”。

```mermaid
flowchart TD
  accTitle: 可选执行面与外部服务
  subgraph Gateway[网关进程]
    Core[鉴权与审批]:::core
    Jobs[固定作业]:::core
    Sched[工作流调度]:::async
    Chan[审批通道]:::async
    Conn[原生连接器]:::core
  end
  Proc[受控子进程]:::async
  GitHub[GitHub API]:::external
  Chat[消息服务]:::external
  Core --> Jobs
  Sched --> Jobs
  Jobs --> Proc
  Core --> Conn
  Conn --> GitHub
  Core --> Chan
  Chan --> Chat
```

`固定作业` 由 `harness` 按 owner 注册的 argv 启动；`工作流调度` 只按顺序触发作业；`原生连接器` 把查询压成窄接口；`审批通道` 只负责把审批卡片送出去，不持有 owner key。

这些组件都依赖控制面的裁决，但它们自身不解释 agent 请求参数。外部服务只看到网关发出的最小数据：作业输出、连接器查询结果或审批卡片。

### 组件与状态归属

| 子系统 | 主要功能 | 组件与符号 | 调用方 | 输入 → 输出 | 状态归属 | 源码 |
| --- | --- | --- | --- | --- | --- | --- |
| 控制面 | MCP 请求与 stdio 桥 | `server::endpoint`、`main` 的 `Stdio` 分支 | MCP 客户端 | JSON-RPC → JSON 或 202 | 无会话状态 | `src/server.rs`、`src/main.rs` |
| 控制面 | Owner API | `server::admin`、`server::operation` | 面板与 CLI | 操作 JSON → 结果 | SQLite 设置 | `src/server.rs` |
| 控制面 | 令牌与作用域 | `Store::authenticate`、`Scope::permits` | `mcp::dispatch` | token 与工具 → Agent 或错误 | `agents`、`scopes` | `src/store.rs`、`src/access.rs` |
| 控制面 | 策略与并发 | `Policy::resolve`、`Sessions::reserve` | `mcp::dispatch` | 工具与只读位 → Rule；agent → Permit | `settings.policy` 与内存槽位 | `src/policy.rs`、`src/limits.rs` |
| 审批 | 队列与决策 | `Store::check`、`Store::decide` | dispatch、owner、通道 | 参数 → 请求 ID；ID → 状态 | `approvals`、`deliveries` | `src/store.rs` |
| 审批 | 通知出站 | `channels::deliver`、`outbox::button` | 审批创建与回调 | 卡片与 nonce → 发送或决策 | `deliveries` | `src/channels/` |
| 工作区 | 文件读写 | `workspace::run`、`workspace::checked` | dispatch | 路径与内容 → 文本或摘要 | 工作区文件系统 | `src/workspace.rs` |
| 工作区 | 检查点与回滚 | `history::write`、`history::admin` | dispatch、owner | 写入参数 → 检查点 | `checkpoints` | `src/history.rs` |
| 执行 | 固定作业 | `harness::run_process`、`Container::start` | dispatch、workflows | 作业名 → 退出码与 stdout | `jobs.toml` 与 OS 进程 | `src/harness.rs`、`src/container.rs` |
| 执行 | 工作流 | `workflows::launch`、`run_steps` | owner、调度器 | 步骤列表 → 状态与位置 | `workflows` | `src/workflows.rs` |
| 执行 | 原生连接器 | `connectors::run` | dispatch | 连接器名 → 行或元数据 | `connectors` 与外部库 | `src/connectors.rs` |
| 可选 | 记忆与检索 | `memory::search`、`ai::admin` | dispatch、owner | 查询 → 笔记 | FTS5 与 embeddings | `src/ai/` |
| 可选 | 虚拟桌面 | `desktop::handle` | dispatch、owner | 动作 → 截图或输入 | 进程内存 | `src/desktop.rs` |

### 为什么这样切分

把入口、裁决、审批拆开，是因为三者生命周期不同：HTTP 请求无状态，策略存 SQLite，审批有独立状态机。合并后，审批会绑在连接上，无法在 stdio、隧道、控制台和手机之间共享，也无法在重启时统一过期。

把工作区能力与作业进程拆开，是因为权限模型不同：目录能力只允许相对路径内的文件操作，作业进程拥有服务账号的 OS 权限。合并后，要么文件工具获得进程权限，要么作业被误认为受目录沙箱约束。

**设计与实践（边界划分）**

- **适用条件**：单 owner、单 checkout，需要把 MCP 暴露给远程客户端。
- **代价**：两个监听器、一个私有状态库和额外审批往返；部署比单进程 stdio 服务器复杂。
- **更简单替代**：只在本机使用 stdio 客户端时，不需要隧道、OAuth 和审批通道。
- **最小契约**：控制面只走 loopback；MCP 与 Owner 分端口；状态目录与工作区不重叠；所有工具调用先裁决后执行。
- **边界测试**：把 Owner API 经隧道暴露应无法通过 Host 校验；用 MCP 令牌调用 `/api/*` 应被拒绝；删除状态库不应影响工作区文件。

## 核心组件逐一拆解

### 控制面子系统：接入、裁决与审批

控制面决定一次调用是否被允许，以及允许后由谁执行。入口、裁决和审批三个组件共享私有 SQLite，但各自只写自己负责的状态。

#### 组件：MCP 入口与 stdio 桥

这个组件把两种客户端接进同一个 JSON-RPC 分发器：HTTP 客户端直接 POST `/mcp`，本地 stdio 客户端通过 `anywheremcp stdio` 把逐行 JSON 转发到 loopback。它只负责传输边界和协议形状，不做业务裁决。

| 用法 | 触发条件 | 入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| Streamable HTTP | 客户端 POST `/mcp` | `server::endpoint` | JSON-RPC 对象 | JSON 结果或 202 | 403、401、429 或 JSON-RPC 错误 |
| 本地 stdio 桥 | 进程参数为 `stdio` | `main` 的 `Stdio` 分支 | 逐行 JSON-RPC | 把响应写回 stdout | 缺 `AMCP_TOKEN`、请求过大或连接失败 |
| Owner API | 面板或 CLI 调用 `/api/*` | `server::admin` | 操作名与 JSON 参数 | 操作结果 | 非本机 Host/Origin 为 403，错误 key 为 401 |

读图目标：一次 POST 在进入 JSON-RPC 前要过哪些门。

```mermaid
flowchart TD
  accTitle: MCP 请求如何通过入口校验
  Req([HTTP 请求]):::entry
  Host{主机与来源}:::core
  Slot{并发槽位}:::warn
  Parse[令牌解析]:::core
  Auth{令牌鉴权}:::core
  Rpc[[JSON-RPC 分发]]:::core
  Reject([拒绝请求]):::danger
  Req --> Host
  Host -->|通过| Slot
  Host -->|拒绝| Reject
  Slot -->|有空位| Parse
  Slot -->|已满| Reject
  Parse --> Auth
  Auth -->|通过| Rpc
  Auth -->|失败| Reject
```

`主机与来源` 先判断 Host 是否为本机或已注册隧道域名，以及 Origin 是否为空或与协议一致。这一步防的是 DNS rebinding 和跨站网页直接调用本地 MCP，而不是替代令牌鉴权。MCP 规范同样要求校验 `Origin`，并在本地优先绑定 loopback。

通过后先抢全局并发槽位，再解析令牌：本地 64 位十六进制令牌直接查库，隧道上的 OAuth 令牌先做内省并映射到本地 agent。任一失败都在进入 `JSON-RPC 分发` 前返回 401、403 或 429。

**源码：`src/server.rs` 中的 `endpoint`（节选，注释为讲解补充）**

```rust
let tunnel = hosts.iter().any(|h| {
    headers.get(header::HOST).is_some_and(|v| v == h.as_str())
        && headers
            .get(header::ORIGIN)
            .is_none_or(|o| o == format!("https://{h}").as_str())
});
if !tunnel && !local(&headers, app.config.mcp_port) {
    return StatusCode::FORBIDDEN.into_response();
}
// 全局并发闸门放在鉴权前，避免未认证请求继续占用解析资源
let Ok(_slot) = app.slots.try_acquire() else {
    return StatusCode::TOO_MANY_REQUESTS.into_response();
};
let oauth = app
    .oauth
    .as_ref()
    .filter(|r| tunnel && r.matches(host(&headers)));
let mut token = bearer(&headers);
if let Some(resource) = oauth {
    // 外部令牌只在受信隧道上内省，并映射到预先配置的本地 agent
    token = resource.authenticate(token).await.unwrap_or_default();
}
if app.db.lock().await.authenticate(token).is_err() {
    let challenge = oauth
        .map(|r| r.challenge())
        .unwrap_or_else(|| "Bearer".into());
    return (
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, challenge)],
    )
        .into_response();
}
match mcp::rpc(&app, token, request).await {
    Some(v) => Json(v).into_response(),
    None => StatusCode::ACCEPTED.into_response(),
}
```

- **不变量**：Host/Origin 校验先于鉴权；全局并发槽位在令牌解析前获取；本地令牌与 OAuth 令牌最终都落到 `Store::authenticate`。
- **协议边界**：`mcp::rpc` 对无 `id` 的通知返回 `None`，入口转成 202；请求返回 JSON-RPC 结果或错误。路由只注册了 POST `/mcp`，没有 GET SSE、会话 ID 和断线重放。

::warning[当前实现只覆盖请求-响应子集，不支持服务端推送流与会话恢复]

**设计与实践（组件：MCP 入口）**

- **核心设计**：把传输校验、并发闸门和 JSON-RPC 分发放在同一个入口函数，业务裁决留在 `mcp::dispatch`。
- **必须保持的不变量**：未通过 Host/Origin 或鉴权的请求不能进入分发；通知与请求的 HTTP 语义不能混淆。
- **防住的故障**：跨站网页直接调用本地 MCP、未注册隧道域名访问、未认证请求耗尽解析资源。
- **迁移条件与代价**：适合单机自托管、需要同时接 HTTP 与 stdio 的场景；代价是只支持请求-响应，长任务和流式进度要另设计。
- **更简单替代与最小契约**：只做本地 stdio 服务器可省掉入口；若要保留远程接入，至少保留 Host/Origin 校验、Bearer 鉴权和 JSON-RPC 错误码。
- **边界测试**：伪造 Host 或 Origin 应 403；无令牌应 401；并发超过全局槽位应 429；`tools/call` 返回结构化错误而不是连接中断。

#### 组件：令牌、作用域与并发槽

令牌把一次连接变成一个可撤销的身份；作用域把身份能用的工具或作业再收窄；并发槽把同一身份的同时请求限制在可接受范围。三者都在 `Store::check` 前后执行，不依赖客户端自报。

| 用法 | 触发条件 | 输入 | 输出或约束 | 失败行为 |
| --- | --- | --- | --- | --- |
| 无作用域令牌 | 签发时未指定 `scope` | 工具调用 | 遵循全局策略，`tools/list` 返回全部工具 | 策略拒绝或审批 |
| 作用域令牌 | 签发时指定工具或作业 | 工具名与参数 | 广告与调用都限制在授权集合内 | 越界返回错误 |
| 只读令牌 | `readonly=true` | 任意工具 | 写、作业、桌面等一律拒绝 | 即使规则为 Allow 也拒绝 |
| 无租约令牌 | `no_lease=true` | 任意工具 | 不过期，但仍需鉴权、撤销与并发槽 | 撤销后 401，超并发返回繁忙 |

读图目标：作用域、只读限制和工具规则分别在哪一层拦截。

```mermaid
flowchart TD
  accTitle: 工具调用经过的三层裁决
  Call([工具调用]):::entry
  Gate{暂停或只读}:::warn
  Scope{作用域检查}:::core
  Rule{工具规则}:::core
  Deny([拒绝执行]):::danger
  Ask([生成审批]):::warn
  Run([执行工具]):::ok
  Call --> Gate
  Gate -->|拦截| Deny
  Gate -->|放行| Scope
  Scope -->|越界| Deny
  Scope -->|通过| Rule
  Rule -->|拒绝| Deny
  Rule -->|询问| Ask
  Rule -->|允许| Run
```

`作用域检查` 决定这个 token 是否可以看到或调用该工具；作业类工具按 `name` 匹配，而不是把整个 `run_task` 放开。`暂停或只读` 与 `工具规则` 由 `Policy::resolve` 合并，只读令牌永远不能通过 Allow 获得写权限。

`approval_status` 和 `approval_resume` 不受工具作用域限制，但仍要求 token 有效且请求属于该 agent；否则审批无法恢复。这也是 `Scope::permits` 对这两个工具直接返回 `true` 的原因。

**源码：`src/policy.rs` 中的 `Policy::resolve` 与 `src/access.rs` 中的 `Scope::permits`（节选，注释为讲解补充）**

```rust
pub fn resolve(&self, tool: &str, read_only: bool) -> Rule {
    if self.paused
        || (read_only
            && !matches!(
                tool,
                "read_file"
                    | "list_files"
                    | "memory_search"
                    | "handoff_read"
                    | "git_status"
                    | "git_diff"
            ))
    {
        return Rule::Deny;
    }
    self.rules.get(tool).copied().unwrap_or(Rule::Deny)
}

impl Scope {
    pub fn permits(&self, tool: &str, args: &Value) -> bool {
        match tool {
            "approval_status" | "approval_resume" => true,
            "run_task" | "browser_snapshot" | "connector_call" => args["name"]
                .as_str()
                .is_some_and(|name| self.jobs.iter().any(|n| n == name)),
            _ => self.tools.iter().any(|name| name == tool),
        }
    }
}
```

- **不变量**：未知工具默认 Deny；作用域只能收窄不能放大；只读位优先于 Allow；作业授权绑定具体名字。
- **防住的故障**：客户端通过 `tools/list` 看不到未授权工具却直接调用；只读令牌借 Allow 规则写文件；用一个作业名绕过另一个作业的审批。

**并发槽位**

读图目标：请求结束后，槽位是立即释放还是为下一次调用保留。

```mermaid
stateDiagram-v2
  accTitle: 并发槽位在请求结束后的保留与释放
  [*] --> 未占用
  未占用 --> 运行中: 认领
  运行中 --> 空闲保留: 请求结束
  运行中 --> 未占用: 未保留
  空闲保留 --> 运行中: 再次调用
  空闲保留 --> 未占用: 超时或撤销
  运行中 --> 未占用: 进程重启
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未占用 | 无运行请求且无保留 | 不占 agent 名额 | 新请求可 `reserve` |
| 运行中 | `reserve` 成功 | 占 agent 与 call 名额，`running > 0` | 不可 `release`；结束转保留或释放 |
| 空闲保留 | 已准入请求结束且 `idle_seconds > 0` | 保留槽位，同一 agent 可复用 | 新调用复用；超时、撤销或改限释放 |
| 释放后 | 空闲超时、撤销、过期、改限、重启 | 名额被移除，令牌本身不被吊销 | 可重新 `reserve` |

槽位在请求开始时 `reserve`，结束时由 `Permit` 的 `Drop` 归还。已准入的请求结束后可以保留 `idle_seconds` 秒，让同一 agent 连续调用不丢名额；未准入的请求直接释放。

`current` 每次清理过期、撤销或空闲超时的槽位，但不会移除 `running > 0` 的请求。因此撤销令牌只释放空闲名额，运行中的调用仍占用槽位直到结束。

**源码：`src/limits.rs` 中的 `Sessions::reserve` 与 `Permit` 的 `Drop`（节选，注释为讲解补充）**

```rust
pub fn reserve(&self, db: &Store, id: i64) -> Result<Permit<'_>> {
    let limits = db.limits()?;
    let mut active = self.current(db, limits)?;
    ensure!(
        active.contains_key(&id) || active.len() < limits.agents as usize,
        "Active agent limit reached. Retry after the current agent is idle"
    );
    ensure!(
        active.values().map(|s| s.running).sum::<u32>() < limits.calls,
        "Parallel call limit reached. Retry later"
    );
    active
        .entry(id)
        .or_insert(Session {
            running: 0,
            finished: None,
        })
        .running += 1;
    Ok(Permit {
        sessions: self,
        id,
        admitted: false,
    })
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut active = self.sessions.lock();
        if let Some(item) = active.get_mut(&self.id) {
            item.running -= 1;
            if self.admitted {
                // 只有已准入的请求才进入空闲保留，拒绝请求立即释放
                item.finished = Some(Instant::now());
            }
            if item.running == 0 && item.finished.is_none() {
                active.remove(&self.id);
            }
        }
    }
}
```

**设计与实践（组件：令牌、作用域与并发槽）**

- **核心设计**：身份、权限和并发三层分离；策略解析是纯函数，槽位生命周期由 RAII 的 `Permit` 管理。
- **必须保持的不变量**：默认拒绝；作用域只收窄；只读优先；运行中的槽位不能被释放或撤销回收。
- **防住的故障**：共享令牌无限并发、只读令牌越权写入、已撤销 agent 的空闲槽长期占用名额。
- **迁移条件与代价**：适合多个客户端共享一个网关；代价是槽位只在进程内，重启清空，无法跨机器协调。
- **更简单替代与最小契约**：单客户端单令牌可省掉槽位；若保留治理层，至少保留默认拒绝、作用域收窄和运行中请求不被释放。
- **边界测试**：`agents=1` 时两个令牌并发只有一个成功；运行中的槽位调用 `release_slot` 应失败；撤销空闲令牌后名额应释放。

#### 组件：审批队列与通知出站

审批组件把 Ask 规则变成一条有生命周期的记录，并让控制台、CLI、消息通道共享同一个决策点。它只记录“谁在什么参数上被允许或拒绝”，不执行工具；执行发生在原 agent 恢复请求时。

| 用法 | 触发条件 | 入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| 创建审批 | `Store::check` 命中 Ask | `mcp::dispatch` | agent、tool、args | 请求 ID、待审批记录、投递记录 | 队列满（每令牌 8、全网关 32） |
| 本地决策 | 面板或 CLI 点击 | `Store::decide` | 请求 ID、allow | 状态改为已批准或已拒绝 | 已过期、已决定或令牌失效 |
| 远程决策 | 消息按钮或签名回调 | `outbox::button`、`webhook::receive` | nonce、动作 | 调用同一 `decide` | 通道未启用、按钮过期、非可远程审批工具 |

读图目标：一条审批记录从创建到结束会经过哪些状态，哪些状态还能被决策。

```mermaid
stateDiagram-v2
  accTitle: 审批请求从创建到消费的状态流转
  [*] --> 待审批: 创建请求
  待审批 --> 已批准: 批准
  待审批 --> 已拒绝: 拒绝
  待审批 --> 已过期: 超时或改策略
  已批准 --> 已消费: 首次恢复
  已批准 --> 已过期: 超时
  已拒绝 --> [*]
  已消费 --> [*]
  已过期 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待审批 | `check` 命中 Ask 且去重后新建 | 绑定 agent、tool、args、expiry；每令牌最多 8 条，全网关 32 条 | 批准、拒绝、查询；过期后不可决策 |
| 已批准 | 首个有效批准 | args 保留；仍绑定原 agent | 仅原 agent 可恢复；策略变更或超时后失效 |
| 已拒绝 | 首个有效拒绝 | args 清空；所有通道按钮失效 | 只能查询终态 |
| 已消费 | 首次恢复的条件更新 | args 清空；副作用可能已发生或正在发生 | 不可重放；查活动与工作区 |
| 已过期 | 超时、策略变更、撤销、重启、紧急锁 | args 清空；不可恢复 | 重新发起请求 |

`待审批` 只保存 agent、tool、args 和截止时间；同一 agent、tool、args 的待处理请求共享一个 ID，避免客户端重复调用堆出卡片。批准后 args 保留，拒绝或过期时 args 清空。

`decide` 用一条带 `state='pending'` 和 `expires>now` 的条件更新完成裁决，并在同一事务里检查 agent 未撤销、未过期。并发两个决策只有一个更新成功，第二个得到“已决定或已过期”。

**源码：`src/store.rs` 中的 `Store::decide`（节选，注释为讲解补充）**

```rust
pub(crate) fn decide(&self, id: &str, allow: bool, source: &str) -> Result<()> {
    self.expire()?;
    let tx = self.0.unchecked_transaction()?;
    let state = if allow { "approved" } else { "rejected" };
    let changed = tx.execute(
        "UPDATE approvals
         SET state=?1, args=CASE WHEN ?1='rejected' THEN '{}' ELSE args END
         WHERE id=?2 AND state='pending' AND expires>?3
         AND EXISTS(SELECT 1 FROM agents WHERE agents.id=approvals.agent
                    AND revoked=0 AND (expires IS NULL OR expires>?3))",
        params![state, id, now()],
    )?;
    ensure!(changed == 1, "Request expired or already decided");
    self.audit(source, &format!("decision {id}"), state)?;
    tx.commit()?;
    Ok(())
}
```

- **不变量**：只有 `pending` 且未过期、令牌有效的请求能被决策；第一个有效决策胜出；拒绝清空 args。
- **防住的故障**：面板和 CLI 同时点击产生两个结果；令牌已撤销后仍被批准；过期请求被“补批”。
- **通知边界**：`deliveries` 与 `channels` 由外键和触发器绑定，审批离开 `pending` 时投递记录被删除，旧按钮随之失效。远程可批准的只有 Git 摘要、可展示路径的读请求；写、作业和共享记忆必须本地审查。

**设计与实践（组件：审批队列）**

- **核心设计**：请求参数与决策分离，决策用条件更新而不是先读后写；通知只是投递，不是执行。
- **必须保持的不变量**：批准不执行；恢复前先消费；审批绑定原 agent 与原始 args；策略或令牌变化会让旧决定失效。
- **防住的故障**：agent 自批、跨令牌恢复、重复点击、通知通道重放、审批后修改参数。
- **迁移条件与代价**：适合不可逆或高影响操作；代价是多一次往返、状态存储和过期处理。
- **更简单替代与最小契约**：调用方可信且副作用幂等时，可用幂等键加审计日志；若保留审批，至少保留“待审批→批准→消费”三态和首次消费语义。
- **边界测试**：同一请求 6 个并发恢复只执行 1 次；批准后把规则从 Ask 改为 Deny，恢复应失败；重启后待审批记录应变为过期。

**设计与实践（子系统：控制面）**

- **分工**：入口只做传输与协议边界；策略只做规则解析；审批只做状态机；三者都不直接执行工具。
- **共同保证**：任何工具调用先过入口、作用域和策略，再决定直接执行、创建审批或拒绝；审批不会绕过原 agent 的令牌。
- **设计取舍**：状态集中到 SQLite 便于审计和重启清理，但 `Mutex<Store>` 串行化数据库访问；审批与执行分离提高了安全性，代价是客户端必须二次调用。
- **迁移条件与代价**：适合单机、单 owner、需要人工审查的场景；多租户需要租户维度、独立工作区和分布式协调，不能直接复用全局槽位。
- **更简单替代与最小契约**：只读且本机使用时可以去掉审批；若保留，最小契约是“裁决与执行分离、请求绑定身份与参数、首次消费后才执行”。
- **边界测试**：批准后修改策略，旧批准不能执行；令牌撤销后旧审批不能恢复；同一请求并发恢复只有一个获得执行权。

### 工作区子系统：目录能力与可恢复写入

#### 组件：文件能力与写入恢复

工作区组件把工具参数里的相对路径限制在 `cap_std::fs::Dir` 根内，并实现文本读写、原子替换和可选回滚。它不判断业务权限，只保证路径不越界、内容不超过 128 KiB、写入不破坏已有文件。

| 用法 | 触发条件 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| `list_files` | 规则允许或审批通过 | 相对目录路径，根目录为空 | 最多 500 个条目与截断标记 | 路径非法、目录不可读 |
| `read_file` | 规则允许或审批通过 | 相对文件路径 | UTF-8 内容与 SHA-256 | 文件过大、二进制、硬链接、路径不可用 |
| `write_file` | 规则允许或审批通过 | 路径、内容、`expected_sha256` 或 `new` | 新摘要与字节数 | 修订冲突、目标已存在、路径非法 |
| 回滚 | owner 在 Activity 中触发 | 检查点 ID | 恢复旧内容或删除新建文件 | 当前文件已变化，拒绝覆盖 |

读图目标：一次文本写入怎样借助临时文件提交，失败时谁清理。

```mermaid
flowchart TD
  accTitle: 文本写入如何借助临时文件提交
  Write([提交写入]):::entry
  Prepare[写临时文件]:::core
  Kind{创建还是更新}:::core
  Link([硬链接占位]):::ok
  Rev{摘要一致}:::warn
  Rename([原子替换]):::ok
  Reject[删除临时文件]:::danger
  Fail([拒绝写入]):::danger
  Write --> Prepare
  Prepare --> Kind
  Kind -->|新建| Link
  Kind -->|更新| Rev
  Rev -->|一致| Rename
  Rev -->|冲突| Reject
  Reject --> Fail
```

`写临时文件` 发生在目标父目录，先 `sync_all` 再提交。`新建` 用硬链接占位，目标已存在会失败；`更新` 先读原文件算摘要，与 `expected_sha256` 一致才复制权限并 `rename` 覆盖。

这个流程保证网关自己的并发写不会互相覆盖，也避免半写文件。它不能阻止外部编辑器在摘要校验之后、`rename` 之前写入；`files` 互斥锁只覆盖网关进程内的操作。

::warning[修订摘要不是跨进程文件锁，回滚前应停止并发编辑]

**源码：`src/workspace.rs` 中的 `run` 写入分支（节选，注释为讲解补充）**

```rust
let tmp = format!(".amcp-{}", secret());
let mut writer = cap_std::fs::OpenOptions::new();
writer.write(true).create_new(true);
let mut file = parent.open_with(&tmp, &writer)?;
let result = (|| -> Result<()> {
    file.write_all(body.as_bytes())?;
    file.sync_all()?;
    drop(file);
    if expected == "new" {
        // 目标已存在时硬链接失败，避免覆盖并发创建的文件
        parent.hard_link(&tmp, &parent, name)?;
        parent.remove_file(&tmp)?;
    } else {
        let original = parent.open(name)?;
        let permissions = original.metadata()?.permissions();
        ensure!(
            digest(read(original)?) == expected,
            "File changed. Read the latest revision first"
        );
        parent.set_permissions(&tmp, permissions)?;
        // 同目录 rename 是原子替换，失败时旧文件保持原样
        parent.rename(&tmp, &parent, name)?;
    }
    Ok(())
})();
if result.is_err() {
    let _ = parent.remove_file(&tmp);
}
```

- **不变量**：临时文件与目标同目录；提交前核对摘要；新建语义不接受已存在目标；失败清理临时文件。
- **防住的故障**：半写文件、并发创建互相覆盖、基于旧版本的写入覆盖新内容、回滚覆盖后来修改。
- **检查点边界**：`history::write` 只在 owner 开启 recovery 时记录，最多保留 20 条成功写入；失败会删除刚插入的检查点。检查点保存原文明文，删除记录不能保证从备份或日志中消失。

**设计与实践（组件：工作区）**

- **核心设计**：目录能力限制根，路径过滤做卫生，修订摘要做乐观并发，临时文件做提交。
- **必须保持的不变量**：任何路径都在 `Dir` 根内；写前摘要匹配；回滚只覆盖匹配 `written_hash` 的版本。
- **防住的故障**：`../` 与绝对路径穿越、符号链接逃逸、硬链接读取、旧版本覆盖新版本、创建时覆盖已有文件。
- **迁移条件与代价**：适合文本文件和单工作区；代价是 128 KiB 限制、拒绝隐藏文件与密钥扩展名、检查点存明文。
- **更简单替代与最小契约**：只读场景可去掉写入与检查点；若保留写工具，至少保留相对路径校验、版本校验和同目录原子替换。
- **边界测试**：过期 `expected_sha256` 应失败；`new` 重复创建应失败；外部编辑器在检查后写入时网关仍可能覆盖，需要上层锁或人工停止编辑。

**设计与实践（子系统：工作区）**

- **分工**：`workspace` 管路径与字节，`history` 管备份与回滚，`dispatch` 管文件互斥锁和审计。
- **共同保证**：文件操作不越出目录能力；回滚不覆盖新版本；新建文件不会被误删。
- **设计取舍**：`cap-std` 与临时文件比直接 `std::fs` 安全，但 API 更受限；只保留 20 条检查点节省空间，却缩短了恢复窗口。
- **迁移条件与代价**：适合单 checkout、文本编辑；对象存储场景要改用 ETag 或版本 ID，不能直接复用文件系统语义。
- **更简单替代与最小契约**：只需只读审查时，用只读挂载或 Git 分支隔离；若保留写入，最小契约是“根约束、版本校验、原子提交、失败清理”。
- **边界测试**：先写 `one`，并发写入 `two`，旧修订必须失败；回滚后外部再改文件，再次回滚必须失败；创建文件后回滚应删除它。

### 执行子系统：固定作业、工作流与连接器

#### 组件：固定作业与工作流

执行组件把“让 agent 选择一项已注册操作”变成受控进程或窄查询。agent 只传作业名，不能传 argv；owner 在 `jobs.toml` 里固定程序、参数、超时和工具类型。

| 用法 | 触发条件 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| `run_task` | 策略允许或审批通过 | 已注册作业名 | 退出码与最多 96 KiB 的 stdout | 未注册、超时、输出超限、非零退出 |
| `browser_snapshot` | 策略允许或审批通过 | 已注册浏览器作业名 | 浏览器作业返回的 JSON | 同上 |
| `connector_call` | 策略允许或审批通过 | 连接器名 | Git、SQLite 或 GitHub 的窄结果 | 未启用、凭据缺失、查询过大 |
| 工作流 | owner 手动或到期触发 | 1 到 12 个作业名 | 状态、位置、每步运行记录 | 策略非 Allow、作业变更、超时、取消 |

读图目标：一次固定作业从工具调用到结果返回，谁负责鉴权、谁负责启动、谁负责记录。

```mermaid
sequenceDiagram
  accTitle: 固定作业从工具调用到结果返回
  participant C as MCP 客户端
  box 网关
    participant S as MCP 入口
    participant D as 审批存储
    participant H as 作业执行器
  end
  participant P as 受控子进程
  C->>S: 调用 run_task
  S->>D: 鉴权并检查策略
  D-->>S: 允许执行
  S->>H: 传入作业名
  H->>P: 固定 argv 启动
  P-->>H: 退出码与标准输出
  H-->>S: 成功或失败
  S->>D: 记录运行结果
  S-->>C: 返回结果
```

`run_task`、`browser_snapshot`、`connector_call` 共享作业注册表；`workflow_only` 的作业不出现在 agent 的 `tools/list`，只能由 owner 工作流触发。`connector_call` 若绑定原生连接器，会绕过进程直接执行窄查询。

作业进程以工作区为 cwd，清空环境变量，只保留 `PATH` 等白名单；Unix 上放入独立进程组，超时或取消时整组 kill。主机作业仍是服务账号权限，Docker 隔离需要显式配置。

::warning[主机作业以服务账号权限运行，不是沙箱，能读取主机文件]

**源码：`src/harness.rs` 中的 `run_process`（节选，注释为讲解补充）**

```rust
let name = args["name"].as_str().unwrap_or("");
let Some(job) = jobs.get(name).filter(|j| j.tool == tool) else {
    bail!("Job not registered")
};
if let Some(container) = &job.container {
    let (process, guard) = container.start(&job.program, &job.args, job.seconds);
    command = process;
    cleanup = Some(guard);
} else {
    command = Command::new(&job.program);
    command.args(&job.args);
}
command
    .env_clear()
    .current_dir(workspace)
    .kill_on_drop(true)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
for key in ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG"] {
    if let Some(v) = std::env::var_os(key) {
        command.env(key, v);
    }
}
#[cfg(unix)]
command.process_group(0);
```

- **不变量**：agent 只能选注册名；程序与参数来自 owner；stdout 上限 96 KiB；超时或取消杀进程组；作业失败不自动重试。
- **防住的故障**：agent 注入 shell 参数、继承宿主环境中的密钥、子进程残留、输出过大拖垮网关。
- **Docker 边界**：容器作业使用固定镜像 ID、无网络、只读根、非 root 用户、丢弃能力、临时 `/tmp`、CPU/内存/PID 限制；不挂载工作区和 Docker socket。Docker 清理是尽力而为，daemon 崩溃后可能残留 `amcp-*` 容器。

**设计与实践（组件：执行面）**

- **核心设计**：把“可执行什么”固定在 owner 的注册表，agent 只做选择；进程执行与原生连接器共享同一策略入口。
- **必须保持的不变量**：未注册作业不能执行；argv 不可由 agent 追加；每次执行受策略与超时约束；运行记录不含文件内容和参数。
- **防住的故障**：把 `run_task` 当任意 shell、通过作业名参数注入命令、作业输出泄漏到日志或模型上下文。
- **迁移条件与代价**：适合需要重复构建、检查或窄查询的场景；代价是运维要维护 `jobs.toml`，主机作业权限大，工作流不传递 stdout。
- **更简单替代与最小契约**：只需要读数据时，优先用只读连接器；若保留作业，至少保留固定 argv、注册表校验、超时和输出上限。
- **边界测试**：未注册作业名应失败；`workflow_only` 不出现在 `tools/list`；超时后子进程组应结束；Docker 作业应无网络且不挂载工作区。

**设计与实践（子系统：执行面）**

- **分工**：`harness` 管进程启动与输出，`container` 管隔离参数，`workflows` 管顺序与调度，`connectors` 管窄查询。
- **共同保证**：执行参数由 owner 固定；agent 只选择名字；失败不会自动重放；工作流步骤必须持续满足 Allow。
- **设计取舍**：主机作业实现简单但权限大；Docker 更隔离但依赖 daemon、镜像和 cgroup；工作流只做顺序编排，不传数据，避免把模型输出变成下一条命令参数。
- **迁移条件与代价**：适合固定操作清单；需要动态参数时，应把参数做成连接器的受限输入，而不是放开 argv。
- **更简单替代与最小契约**：没有不可信输入时，可以只用连接器；若保留作业，最小契约是“注册表只读、argv 固定、超时必杀、输出有界”。
- **边界测试**：修改 `jobs.toml` 后旧工作流应挂起；工作流运行中重启应标为 interrupted 且不自动续跑；取消后当前步骤结束、下一步不开始。

### 接口与类型边界

读图目标：哪些约束由 Rust 类型表达，哪些只能在运行时检查。

```mermaid
classDiagram
  accTitle: 网关核心类型与依赖关系
  class Gateway {
    +db Mutex~Store~
    +config Config
    +jobs Jobs
    +sessions Sessions
  }
  class Store {
    +authenticate(token) Agent
    +check(agent, tool, args) Access
    +scope(agent) Option~Scope~
    +decide(id, allow, source)
  }
  class Policy {
    +rules BTreeMap
    +resolve(tool, readonly) Rule
  }
  class Scope {
    +tools Vec~String~
    +jobs Vec~String~
    +permits(tool, args) bool
  }
  class Sessions {
    +reserve(db, id) Permit
  }
  class Access {
    <<enum>>
    Run
    Reply
  }
  class Agent {
    +id i64
    +readonly bool
    +expires Option~i64~
  }
  class Permit {
    +admitted bool
  }
  Gateway *-- Store
  Gateway *-- Sessions
  Store ..> Policy : 读取规则
  Store ..> Scope : 限制授权
  Store ..> Access : 返回裁决
  Store ..> Agent : 认证结果
  Sessions ..> Store : 查询令牌
  Permit ..> Sessions : 释放槽位
```

图中是 Rust 结构体与枚举的映射，不是继承关系。`Gateway` 的 `db`、`files`、`sessions` 对应 `src/main.rs` 的字段；`Store::check` 返回 `Access`；`Sessions::reserve` 返回 `Permit`，`Permit::drop` 释放槽位。

类型能保证的边界有限：`Dir` 把文件操作锁在根内，`Access` 强制调用方区分“执行”和“只回复状态”，`Rule` 的三态让策略解析没有隐式默认。令牌摘要、作用域、路径、修订、过期和并发仍需运行时检查。

**源码：`src/main.rs` 中的 `Gateway` 与 `src/store.rs` 中的 `Access`（节选，注释为讲解补充）**

```rust
struct Gateway {
    db: Mutex<store::Store>,
    files: Arc<Mutex<Dir>>,
    config: Config,
    admin: String,
    jobs: harness::Jobs,
    desktop: desktop::Desktop,
    vault: connectors::Vault,
    oauth: Option<oauth::Resource>,
    tools: Vec<Value>,
    stop: tokio::sync::watch::Sender<()>,
    slots: tokio::sync::Semaphore,
    sessions: limits::Sessions,
    ai: ai::Ai,
    channels: channels::Channels,
}
type App = Arc<Gateway>;

pub enum Access {
    Run(String, Value),
    Reply(Value),
}
```

- **类型保证**：`Dir` 不能通过普通路径 API 逃出根；`Access` 让调用方必须显式处理执行与回复；`Rule` 没有“未配置”的第四态。
- **运行时保证**：`Store::authenticate` 校验摘要、撤销与过期；`Scope::permits` 校验授权集合；`workspace::checked` 校验路径；`Permit::drop` 释放槽位。
- **并发边界**：`Mutex<Store>` 把数据库操作串行化，但网络 I/O 和长任务必须释放锁；`files` 互斥锁只覆盖网关内的文件操作。

**设计与实践（接口边界）**

- **核心设计**：用显式枚举表达裁决结果，用能力类型表达文件边界，用 RAII 表达槽位生命周期。
- **必须保持的不变量**：执行与回复不能混在一个隐式布尔里；文件操作必须从根能力出发；槽位释放不能依赖调用方手动清理。
- **防住的故障**：调用方忘记处理“需要审批”分支；文件路径从根外传入；请求被取消后槽位泄漏。
- **迁移条件与代价**：适合多入口共享状态的网关；代价是 `Mutex<Store>` 会串行化数据库访问，需要在网络与进程 I/O 前释放。
- **更简单替代与最小契约**：单入口本地服务可以用普通结构体；若保留网关，至少保留显式裁决枚举、根能力对象和自动释放的许可对象。
- **边界测试**：构造一个需要审批的请求，调用方不处理 `Reply` 分支应编译失败或显式返回；取消一个运行中的调用后槽位计数应归零。

## 核心运行链路

下面继续沿用 reviewer 读取 `readme.md` 的主线，分别看成功路径、失败路径和并发恢复。入口名称沿用系统全景图中的 `MCP 入口`、`鉴权与审批` 和 `工作区能力`。

### 成功路径：read_file 的审批与恢复

读图目标：一次读取从客户端请求到结果返回，状态在哪些点提交，哪些步骤是异步的。

```mermaid
sequenceDiagram
  accTitle: 读取文件的一次审批与恢复
  participant C as MCP 客户端
  participant S as MCP 入口
  participant D as 审批存储
  participant F as 工作区能力
  participant O as 所有者
  C->>S: 调用 read_file
  S->>D: 鉴权并检查策略
  D-->>S: 需要审批
  S-->>C: 返回请求标识
  Note over D: 待审批记录落库
  O->>D: 批准请求
  D-->>O: 状态改为已批准
  C->>S: 调用 approval_resume
  S->>D: 校验并认领
  D-->>S: 原子改为已消费
  S->>F: 读取文件
  F-->>S: 内容与摘要
  S-->>C: 返回结果
```

客户端第一次调用 `read_file` 时，`Store::check` 返回 `approval_required`，入口把请求 ID 返回给客户端，`channels.wake()` 唤醒异步投递。此时工作区没有被读取，审批记录已落库。

所有者批准只把状态改成 `approved`，仍不执行。客户端用同一令牌调用 `approval_resume`，`Store::check` 在返回 `Access::Run` 之前先把状态条件更新为 `consumed`，然后 `dispatch` 才读取文件并记录运行结果。

**源码：`src/mcp.rs` 中的 `dispatch` 裁决段（节选，注释为讲解补充）**

```rust
let agent = db.authenticate(token)?;
let actor = format!("{} #{}", agent.name, agent.id);
let mut permit = app.sessions.reserve(&db, agent.id).inspect_err(|_| {
    let _ = db.audit(&actor, name, "busy");
})?;
match db.check(&agent, name, &args) {
    Ok(Access::Reply(v)) => {
        db.audit(&actor, name, v["status"].as_str().unwrap_or("pending"))?;
        if v["status"] == "approval_required" {
            // 审批请求已准入，按空闲保留策略占住槽位并唤醒投递
            permit.admitted = true;
            app.channels.wake();
        }
        return Ok(v);
    }
    Ok(Access::Run(tool, p)) => {
        db.audit(&actor, &tool, "started")?;
        let run = Run::new(app, db.start_run(&actor, &tool)?);
        permit.admitted = true;
        (actor, tool, p, run, permit)
    }
    Err(e) => {
        db.audit(&actor, name, "denied")?;
        return Err(e);
    }
}
```

- **同步点**：入口等待 `db.check` 返回；创建审批、记录审计和唤醒通道在同一个决策路径内完成。
- **异步点**：`channels.wake()` 只唤醒后台投递任务，不等待消息发送；消息通道失败不会回滚审批记录。
- **状态提交点**：待审批落库、批准、消费、运行结果记录；其中消费发生在工具执行之前。
- **责任方**：所有者负责批准或拒绝，客户端负责用同一令牌恢复，网关负责原子消费和执行。

### 失败路径：拒绝与过期

读图目标：拒绝或过期后，恢复调用为什么不会触达工作区。

```mermaid
sequenceDiagram
  accTitle: 请求被拒绝或过期后不会执行
  participant C as MCP 客户端
  participant S as MCP 入口
  participant D as 审批存储
  participant O as 所有者
  C->>S: 调用 read_file
  S->>D: 创建待审批
  D-->>S: 请求标识
  S-->>C: 返回待审批
  alt 所有者拒绝
    O->>D: 拒绝请求
    D-->>O: 状态改为已拒绝
  else 审批窗口到期
    D->>D: 下次检查标记过期
  end
  C->>S: 调用 approval_resume
  S->>D: 查询请求状态
  D-->>S: 已拒绝或已过期
  S-->>C: 返回终态
  Note over S,D: 不进入工具执行
```

如果所有者拒绝，或请求超过审批窗口、令牌有效期，`approval_resume` 只会读到 `rejected` 或 `expired`，不会进入工作区。`approval_status` 可以查询状态，但它本身不消费请求。

请求过期不是后台定时精确触发，而是在 `check`、`decide`、`dashboard` 等路径调用 `expire` 时落库；因此状态查询和恢复路径必须各自再校验截止时间。

**源码：`src/store.rs` 中的 `Store::check` 恢复分支（节选，注释为讲解补充）**

```rust
if matches!(tool, "approval_status" | "approval_resume") {
    let id = args["id"].as_str().unwrap_or_default();
    let (state, name, stored): (String, String, String) = self
        .0
        .query_row(
            "SELECT state,tool,args FROM approvals WHERE id=? AND agent=?",
            params![id, agent.id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("Unknown approval"))?;
    if state != "approved" || tool == "approval_status" {
        return Ok(Access::Reply(json!({"status":state})));
    }
    ensure!(
        policy.resolve(&name, agent.readonly) == Rule::Ask,
        "Permission changed"
    );
    // 只有 approved 才会继续到消费与执行；其他状态只返回终态
}
```

- **不变量**：非 `approved` 状态不会返回 `Access::Run`；查询状态不改变状态；请求必须属于当前 agent。
- **失败边界**：策略从 Ask 改为 Deny 或 Allow 后，即使记录还是 `approved`，恢复也会因 `Permission changed` 失败。
- **审计边界**：`activity` 记录工具名与结果，不记录文件内容或参数；定位时不能只看日志。

### 并发恢复：只执行一次

读图目标：多个客户端同时恢复同一请求时，谁拿到执行权。

```mermaid
sequenceDiagram
  accTitle: 并发恢复为何只有一个请求获得执行权
  participant C as 并发客户端
  participant S as MCP 入口
  participant D as 审批存储
  participant F as 工作区能力
  C->>S: 同时恢复同一请求
  S->>D: 条件更新为已消费
  alt 首个请求
    D-->>S: 更新一行
    S->>F: 执行一次工具
    F-->>S: 返回结果
    S-->>C: 成功
  else 其余请求
    D-->>S: 更新零行
    S-->>C: 不可用
  end
```

`Store::check` 在读取到 `approved` 后不会直接执行，而是先做条件更新：只有 `state='approved'` 且未过期的那一行能被改成 `consumed`。更新行数为 1 的请求才拿到 `Access::Run`；其余请求看到 0 行，返回不可用。

::success[并发恢复时只有一个请求获得执行权]

**源码：`src/store.rs` 中的消费语句（节选，注释为讲解补充）**

```rust
// 先认领再执行：即使进程随后崩溃，也不会自动重放副作用
let claimed = self.0.execute(
    "UPDATE approvals SET state='consumed',args='{}'
     WHERE id=? AND state='approved' AND expires>?",
    params![id, now()],
)?;
ensure!(claimed == 1, "Approval unavailable");
return Ok(Access::Run(name, serde_json::from_str(&stored)?));
```

- **不变量**：执行权来自条件更新影响的行数，不来自先前读到的状态。
- **代价**：这是 at-most-once。若进程在 `consumed` 提交后、副作用完成前崩溃，审批不会自动重放；需要查活动和工作区后人工决定是否重新发起。
- **设计推断**：从代码看，作者把重复副作用看得比丢失一次执行更重；材料未说明是否有自动补偿任务。

## 关键机制与设计取舍

### 机制：审批的原子消费与崩溃窗口

读图目标：为什么“先消费、后执行”能挡住重复恢复，又留下了什么窗口。

```mermaid
sequenceDiagram
  accTitle: 消费提交后进程崩溃会发生什么
  participant C as MCP 客户端
  participant S as MCP 入口
  participant D as 审批存储
  participant F as 工作区能力
  C->>S: 调用 approval_resume
  S->>D: 条件更新为已消费
  D-->>S: 更新一行
  S->>F: 开始执行工具
  alt 执行完成
    F-->>S: 返回结果
    S-->>C: 返回成功
  else 进程崩溃
    Note over D: 审批已是已消费
    S-->>C: 无响应
    C->>S: 重试恢复
    S->>D: 查询状态
    D-->>S: 已消费
    S-->>C: 不重放
  end
```

审批的原子性只覆盖“谁获得执行权”，不覆盖“副作用是否完成”。把消费放在执行前，是为了让崩溃后的重试看到 `consumed`，而不是再次执行；代价是可能丢失一次未完成的动作。

这个选择与 `approval_resume` 的定位一致：它是一次性恢复入口，不是可重入的任务队列。需要可靠完成的长任务应交给工作流或外部幂等系统，而不是依赖审批重试。

**源码：`src/store.rs` 中的消费语句与 `src/mcp.rs` 中的 `call` 取消点（节选，注释为讲解补充）**

```rust
// 条件更新是执行权的唯一来源，先提交再进入 dispatch
let claimed = self.0.execute(
    "UPDATE approvals SET state='consumed',args='{}'
     WHERE id=? AND state='approved' AND expires>?",
    params![id, now()],
)?;
ensure!(claimed == 1, "Approval unavailable");
return Ok(Access::Run(name, serde_json::from_str(&stored)?));
```

```rust
// 紧急停止信号与工具执行竞争；停止信号优先
let mut stop = app.stop.subscribe();
tokio::select! {
    biased;
    _=stop.changed()=>Err(anyhow::anyhow!("Emergency stop")),
    reply=dispatch(app,token,name,args)=>reply,
}
```

- **不变量**：审批状态先于副作用提交；取消只阻止尚未完成的分发，不能撤回已发出的外部请求或已写入的文件。
- **取舍**：at-most-once 适合“重复执行比漏执行更危险”的操作；若业务可幂等，可把审批换成幂等键加任务队列。
- **边界测试**：6 个并发恢复只能有 1 个成功；模拟消费后崩溃，再次恢复应返回 `consumed` 而不是执行。

### 机制：目录能力与路径穿越边界

读图目标：相对路径为什么不能只靠字符串前缀判断。

```mermaid
flowchart TD
  accTitle: 相对路径如何被限制在目录能力内
  Input[/相对路径/]:::entry
  Filter{路径过滤}:::core
  Walk[逐段检查元数据]:::core
  Open[目录能力打开]:::core
  File{普通文件且无硬链接}:::warn
  Use([读写或替换]):::ok
  Reject([拒绝访问]):::danger
  Input --> Filter
  Filter -->|通过| Walk
  Filter -->|拒绝| Reject
  Walk -->|通过| Open
  Walk -->|拒绝| Reject
  Open --> File
  File -->|通过| Use
  File -->|拒绝| Reject
```

`checked` 先要求路径是相对路径且每段通过 `permitted`，再逐段 `symlink_metadata`，只接受普通文件或目录。这样 `..`、绝对路径、符号链接和硬链接都不能把操作带出 `Dir` 根。

过滤还拒绝隐藏文件、密钥扩展名、`node_modules`、`target`、`vendor` 和 Windows 设备名；它是卫生过滤，不是秘密扫描，普通源码里的密钥仍可能被读取。

::warning[路径过滤不能替代敏感文件清理，共享前应移除秘密]

**源码：`src/workspace.rs` 中的 `checked` 与 `read` 边界（节选，注释为讲解补充）**

```rust
fn checked(root: &Dir, path: &str, creating: bool) -> Result<PathBuf> {
    ensure!(valid_relative_path(path), "Invalid workspace path");
    let mut full = PathBuf::new();
    for part in path.split('/') {
        full.push(part);
        match root.symlink_metadata(&full) {
            Ok(meta) => ensure!(
                meta.is_dir() || meta.is_file(),
                "Only regular files and directories are available"
            ),
            // 创建时只允许最后一段不存在，中间目录必须已存在
            Err(e)
                if creating
                    && full == Path::new(path)
                    && e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => anyhow::bail!("Path unavailable"),
        }
    }
    Ok(full)
}
```

- **类型与运行时**：`Dir` 保证后续打开操作从根能力出发；路径分段、符号链接、硬链接和文件类型仍由运行时逐段检查。
- **防住的故障**：`../x`、`/etc/hosts`、`a//b`、`.git/config`、`file.pem`、`a/../b` 和符号链接别名；`read` 在 Unix 上还要求 `nlink() == 1`。
- **取舍**：拒绝隐藏文件会误伤 `.github` 等合法目录；这是为了降低泄露风险，需要时由 owner 显式调整工具边界，而不是放开任意路径。

**设计与实践（机制：目录能力）**

- **适用条件**：网关只操作一个可信 checkout，需要把 agent 限制在相对路径内。
- **代价**：过滤规则可能误伤合法文件；硬链接和符号链接不可用；路径检查与外部编辑器仍有时间窗。
- **更简单替代**：只读挂载或单独的低权限账号可以替代部分路径过滤，但不能替代目录能力带来的 API 级约束。
- **最小契约**：所有文件操作从根能力出发；逐段检查且不接受链接；写前核对修订；失败清理临时文件。
- **边界测试**：`../x`、绝对路径、符号链接、硬链接都应拒绝；`new` 重复创建应失败；过期修订应失败。

### 机制：固定作业与不可变工作流

读图目标：为什么修改 `jobs.toml` 后旧工作流会挂起，而不是按新参数继续跑。

```mermaid
flowchart TD
  accTitle: 工作流如何发现作业定义变化
  Spec[/jobs.toml 定义/]:::entry
  Load[启动时校验]:::core
  Fingerprint[计算定义指纹]:::core
  Store[(workflows 表)]:::store
  Run[到期或手动启动]:::async
  Check{指纹一致}:::warn
  Proc[固定 argv 执行]:::core
  Stop([挂起并报变更]):::danger
  Spec --> Load
  Load --> Fingerprint
  Fingerprint --> Store
  Store --> Run
  Run --> Check
  Check -->|一致| Proc
  Check -->|变更| Stop
```

工作流保存时把步骤顺序和每个作业的完整定义一起哈希，得到 `definition_hash`。启动前重新计算并比对；任何程序、参数、超时或工具类型变化都会让指纹不一致，工作流转为 `changed` 并清空 `next_at`。

每个步骤执行前还要重新检查策略为 `Allow`；`workflow_only` 作业不会出现在 agent 工具列表。进程重启会把 `running` 或 `stopping` 工作流标成 `interrupted`，不会自动续跑。

**源码：`src/workflows.rs` 中的 `fingerprint` 与 `launch`（节选，注释为讲解补充）**

```rust
fn fingerprint(jobs: &Jobs, steps: &[String]) -> Result<String> {
    let definitions = steps
        .iter()
        .map(|name| jobs.get(name).context("Unknown job in workflow"))
        .collect::<Result<Vec<_>>>()?;
    // 步骤顺序与完整作业定义一起进入指纹，避免复用同名作业绕过审查
    Ok(digest(serde_json::to_vec(&(steps, definitions))?))
}

// 启动前重新计算，配置变化时挂起而不是按新定义继续
if fingerprint(&app.jobs, &steps).ok().as_deref() != Some(&pin) {
    db.finish(id, "changed")?;
    anyhow::bail!("Job configuration changed. Review it and recreate this workflow");
}
```

- **不变量**：工作流绑定步骤顺序和完整作业定义；每个步骤执行前检查 Allow；运行中重启不自动续跑。
- **防住的故障**：部署后作业参数被悄悄替换、旧工作流继续用新命令、失败步骤被自动重试、模型输出被当作下一条命令参数。
- **取舍**：工作流只做顺序编排，不传递 stdout；需要产物时由作业写入固定目录，owner 自行检查。这样牺牲了数据管道能力，换取了参数不可变性。

**设计与实践（机制：工作流）**

- **适用条件**：owner 需要重复执行固定步骤，且不希望 agent 自由组合参数。
- **代价**：改作业定义要重建工作流；步骤间不能直接传 stdout；最多 32 个工作流、同时 2 个、每个 12 步。
- **更简单替代**：一次性的固定作业或外部 CI 可以替代顺序编排；若需要复杂依赖和数据传递，应使用真正的任务编排系统。
- **最小契约**：作业定义不可变指纹；每步检查策略；失败即停；取消只阻止下一步；重启不重放。
- **边界测试**：修改超时时间后旧工作流应进入 `changed`；运行中杀进程后重启应进入 `interrupted`；工作流步骤失败后后续步骤不得执行。

## 实践建议与设计启示

### 接入与部署：把控制面留在本机

读图目标：客户端、隧道、MCP 监听、Owner 监听、状态目录和工作区各自在哪一侧。

```mermaid
flowchart TD
  accTitle: 接入与部署的进程和网络边界
  Client([MCP 客户端]):::entry
  Browser([本地面板]):::entry
  Tunnel[运维隧道]:::external
  subgraph Host[网关主机]
    subgraph Gateway[网关进程]
      Mcp[MCP 监听]:::core
      Owner[Owner 监听]:::core
    end
    DB[(私有状态目录)]:::store
    WS[(可信检出目录)]:::store
  end
  Client -->|HTTPS| Tunnel
  Tunnel -->|转发| Mcp
  Browser -->|本机| Owner
  Mcp --> DB
  Mcp --> WS
  Owner --> DB
  Owner --> WS
```

`MCP 监听` 只绑 loopback；远程客户端通过运维隧道访问 `/mcp`。`Owner 监听` 不能经隧道暴露；需要远程管理时用 SSH 端口转发。状态目录放数据库和密钥，工作区放被编辑文件，二者不要互相包含。

OAuth 路由只对已注册 HTTPS Host 生效，外部令牌经 RFC 7662 内省后映射到一个本地 agent；本地 64 位十六进制令牌不会被转发给 issuer。没有公共 relay，隧道由运维者自己提供。

**最小配置与接入（节选，注释为讲解补充）**

```toml
# init 生成的 config.toml，路径必须为绝对路径
workspace = "/srv/checkout/sample-app"
mcp_port = 8931
admin_port = 8932
```

```bash
export AMCP_HOME="$PWD/.state"
mkdir -p sample-app
printf 'Hello from the workspace\n' > sample-app/hello.txt
cargo build --locked --release
./target/release/anywheremcp init sample-app
./target/release/anywheremcp start
```

```bash
# 另一个终端，使用同一个状态目录
export AMCP_HOME="$PWD/.state"
./target/release/anywheremcp admin-key
./target/release/anywheremcp issue reviewer --read-only --minutes 15 --tool read_file
```

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_file","arguments":{"path":"hello.txt"}}}
```

```mermaid
sequenceDiagram
  accTitle: 批准后如何恢复调用
  participant N0 as "token"
  participant N1 as "127.0.0.1:8931/mcp"
  participant N2 as "approval_required"
  participant N3 as "请求 ID"
  participant N4 as "approval_resume"
  N0 ->> N1 : 带 Bearer 的 POST
  N1 ->> N2 : 返回 approval_required
  N1 ->> N3 : 返回请求 ID
  N3 ->> N4 : 批准后传入该 ID
  N0 ->> N4 : 用同一 token 调用
```

把 `issue` 输出中的 token 放进 `Authorization: Bearer ...`，POST 到 `http://127.0.0.1:8931/mcp`。第一次调用会返回 `approval_required` 和请求 ID；批准后，用同一 token 调用 `approval_resume` 并传入该 ID。

- **部署边界**：MCP 与 Owner 分端口；Owner 只接受本机 Host/Origin；状态目录权限应为 0700；工作区与状态目录不能互相包含。
- **隧道边界**：隧道只转发 `POST /mcp`，保留 Host、Authorization、Content-Type；不要记录请求体和凭据。代理重写 Host 可能绕过域名注册，需要在代理侧限制。
- **OAuth 边界**：只配置一个专用 Host、一个 subject、一个 client；issuer 与 introspection 必须同源，令牌必须满足 `active`、`aud`、`scope=mcp`、`exp`、`nbf` 等检查。

### 选型：网关、代理与转换层

读图目标：先判断是否需要治理层，再判断是否需要协议转换。

```mermaid
flowchart TD
  accTitle: 什么时候需要完整网关而不是轻量代理
  Start([需要远程 MCP]):::entry
  Need{要审批与作用域}:::core
  UseAMCP([AnywhereMCP]):::ok
  Bridge{只需协议桥接}:::warn
  UseProxy([mcp-proxy]):::ok
  OpenAPI{客户端只认 OpenAPI}:::warn
  UseMcpo([mcpo]):::ok
  Custom([自建方案]):::danger
  Start --> Need
  Need -->|需要| UseAMCP
  Need -->|不需要| Bridge
  Bridge -->|是| UseProxy
  Bridge -->|否| OpenAPI
  OpenAPI -->|是| UseMcpo
  OpenAPI -->|否| Custom
```

如果只需要把 stdio 转成 HTTP，`mcp-proxy` 更小；如果客户端只认 OpenAPI，`mcpo` 更直接；如果需要令牌、审批、工作区边界和固定作业，才需要 AnywhereMCP 这一层治理。容器化多服务器场景可以对照 Docker MCP Gateway，但它解决的是另一层问题。

### 排障：按状态码定位边界

读图目标：先看 HTTP 状态，再决定查 Host、令牌、并发、路径还是审批。

```mermaid
flowchart TD
  accTitle: 请求失败时按状态码定位边界
  Symptom([请求失败]):::entry
  Code{HTTP 状态}:::core
  HostCheck[核对 Host 与 Origin]:::warn
  TokenCheck[核对令牌与租约]:::warn
  BusyCheck[核对并发与槽位]:::warn
  ToolCheck[核对路径与修订]:::warn
  ApprovalCheck[核对审批状态]:::warn
  Symptom --> Code
  Code -->|403| HostCheck
  Code -->|401| TokenCheck
  Code -->|429| BusyCheck
  Code -->|工具错误| ToolCheck
  Code -->|待审批| ApprovalCheck
```

403 先查 Host/Origin 和隧道注册，401 查令牌、租约、OAuth 受众和 issuer，429 查全局与令牌并发，200 但 `isError` 查路径、修订和审批状态。活动日志不记录文件内容和工具参数，定位时不要只看日志。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 单 owner、单工作区 | 状态目录与工作区分离，控制面只走 loopback | 多租户需要租户 ID、独立数据库与工作区，并移除进程内全局槽位 | 租户 A 的令牌不能读取租户 B 的文件或审批 |
| 审批 Ask 需要人工确认 | 两阶段审批，恢复前条件消费，审批绑定身份与参数 | 若副作用可幂等，可改用幂等键和任务队列，减少一次往返 | 同一请求并发恢复多次，只执行一次 |
| 目录能力加修订摘要 | 所有文件操作从根能力出发，写前核对版本 | 对象存储改用 ETag 或版本 ID；外部编辑器需要额外锁或人工停止 | 旧修订写入失败，新修订成功 |
| 固定 argv 加工作流指纹 | 作业定义由 owner 固定，启动前校验指纹与策略 | 无服务器环境改用不可变镜像摘要；复杂依赖交给外部编排器 | 修改定义后旧工作流挂起，重启不自动续跑 |
| 通知出站加签名回调 | 出站队列、nonce、首个有效决策胜出 | 本地审批可去掉通道；第三方回调要加验签、去重和权限映射 | 重放旧按钮失败，伪造签名返回 403 |
| 进程内并发槽位 | 令牌级和请求级双重限制，运行中请求不释放 | 多实例需要分布式租约；单机可简化为只限单令牌 | 两个网关实例不能同时放行超过配额的请求 |

### 可以简化的部分

| 可删除或降级的组件 | 前提 | 仍需保留的最小契约 |
| --- | --- | --- |
| OAuth 路由 | 没有外部 IdP，只使用本地令牌 | 本地令牌鉴权、401 语义、隧道 Host 校验 |
| 审批通道 | 只需要本机控制台审批 | 待审批状态、首个决策胜出、恢复前消费 |
| 检查点与回滚 | 工作区只读或由 Git 管理版本 | 写前版本校验、失败清理、审计记录 |
| Docker 隔离 | 作业程序完全可信，且能接受服务账号权限 | 固定 argv、超时、输出上限、策略检查 |
| 工作流调度 | 不需要定时或顺序执行 | 单作业注册表、不可变定义、失败即停 |

### 已知限制

- 单 owner、单工作区，不是多租户平台；全局 `Semaphore` 固定为 8，并发限制只在进程内，不能跨机器协调。
- MCP 只实现 POST 请求-响应；没有 GET SSE、会话 ID、断线重放和服务端推送流，`initialize` 支持四个协议版本。
- 审批在重启、策略变更、令牌撤销和紧急锁时会过期；批准不自动执行，消费后崩溃可能丢失一次执行，需要人工核查。
- 主机作业以服务账号权限运行，能访问主机文件；Docker 隔离是可选加强，取消和超时只能尽力停止进程组，无法撤回已发出的外部请求或已写文件。
- 检查点保存原文明文，最多 20 条；路径过滤不是秘密扫描；Owner 控制台不能暴露到公网。
- 紧急锁会撤销全部令牌、过期审批、禁用通道和连接器并清空调度，但不会阻止已经发出的外部部署或已完成的写入。

## 参考来源

### 相关高星 GitHub 仓库

- [docker/mcp-gateway](https://github.com/docker/mcp-gateway)：约 1.7k stars，容器化 MCP 服务器与工具网关，可用于对照本文的固定作业和容器隔离；仓库已于 2026-12-17 归档。
- [open-webui/mcpo](https://github.com/open-webui/mcpo)：约 4.5k stars，把 MCP 工具转换为 OpenAPI 服务，适合对比“协议转换层”和“访问治理层”的边界。
- [sparfenyuk/mcp-proxy](https://github.com/sparfenyuk/mcp-proxy)：约 2.9k stars，在 stdio 与 Streamable HTTP/SSE 之间桥接，适合对比本文只实现 POST 请求-响应的简化取舍。

### 相关深度文章与官方资料

- [MCP Transports](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)：说明 Streamable HTTP 的 Origin 校验、POST/GET、SSE、会话与断线重放要求，可用于核对入口实现的协议覆盖范围。
- [MCP Authorization](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization)：说明 MCP 作为 OAuth 资源服务器时的发现、受众校验和 401 语义，对应 `src/oauth.rs` 的检查项。
- [RFC 9728: OAuth 2.0 Protected Resource Metadata](https://www.rfc-editor.org/rfc/rfc9728.html)：解释 `/.well-known/oauth-protected-resource` 与 `WWW-Authenticate` 元数据来源。
- [RFC 7662: OAuth 2.0 Token Introspection](https://www.rfc-editor.org/rfc/rfc7662.html)：解释 `active`、`aud`、`scope`、`exp` 等内省字段的校验依据。
