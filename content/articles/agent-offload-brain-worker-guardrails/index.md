---
slug: agent-offload-brain-worker-guardrails
title: 把重活交给廉价 Worker：agent-offload 的 Brain–Worker 编排与失败关闭护栏
summary: 从进程隔离、暖会话租约、多层只读护栏与零信任原生子代理四个切面，拆解 agent-offload 如何让编码 Agent 把重任务交给廉价 Worker，同时守住主会话 KV 缓存和失败关闭边界。
topics:
- agent-orchestration
- mcp
tags:
- architecture
- orchestration
- kv-cache
- sandbox
- coding-agent
language: zh
status: published
access: free
published_at: 2026-12-25T11:55:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/jazzulu/agent-offload
  references: []
  generated_at: 2026-12-25T12:01:53.200Z
---

# 把重活交给廉价 Worker：agent-offload 的 Brain–Worker 编排与失败关闭护栏

## 核心结论

- **核心判断**：`agent-offload` 不替换 Claude Code、Codex 等宿主；它在宿主前加一层可审计的本地运行时，让 Brain 留在原会话，把重任务下沉到独立进程。
- **保护对象**：主会话的上下文前缀与 KV 缓存比“选哪个模型”更稀缺；在会话中切换模型或 reasoning 档位会破坏缓存前缀，因此它坚持让 Brain 单模型、单档位。
- **强制边界**：便宜模型判断、轮次上限、只读校验写在代码与宿主钩子里，不依赖 Worker 自觉；失败以固定标签返回，由 Brain 决定修复、重试还是回滚。
- **路由策略**：==只有可归因于外部可用性的故障才触发回退==；配置错误、只读违规、有产出的超时不会自动换模型，避免用换模型掩盖质量问题。
- **代价**：状态以可读文件保存，主体只有 Python 标准库依赖，适合本地审计；但它不是回滚系统，快照存在 ignored 文件、容量上限和 TOCTOU 边界。

## 背景

`agent-offload` 是 100% Python 标准库实现的本地运行时。本文以提交 `d439901`（v1.14.2）为基准；它同时提供 CLI 与 3 工具 stdio MCP 两个入口。

它不拥有模型，也不替换宿主。它把 **Brain–Worker 分离** 做进已有会话：Brain 留在原会话，高 token 的读取、独立计划、对抗式 diff 审查、受控编辑与测试交给廉价的 Worker CLI、HTTP API 或 ACP 代理。

以下结论均以仓库源码、测试断言与官方协议文档核对；未能从源码确认的宿主真实运行时行为，正文会明确标注边界。

## 深入分析

下面先建立系统边界，再拆组件与类型，然后沿一条只读研究任务追到回执；最后把最能体现取舍的三项机制单独展开。

## 系统全景

### 典型用例：把一次重读取挡在 Brain 上下文之外

典型用例是：一个约 2000 个文件的仓库，Brain 需要查清认证 token 在哪里校验。约束有四条：

- Brain 不换模型、不换 reasoning 档位，也不把全仓扫描结果塞回主会话。
- Worker 在 30–90 秒内完成读取，返回带 `file:line` 的证据摘要。
- 任务只读，任何工作区改动都必须被 Runner 发现。
- 遇到边界冲突、需要设计裁决或达到轮次上限时，控制权交回 Brain。

### 进程与状态边界

读图目标：分清谁发起任务、谁执行、谁有写权限，以及状态落在哪里。

```mermaid
flowchart TD
  accTitle: Brain Worker 系统的进程与状态边界
  subgraph Host[宿主会话进程]
    A([Brain 会话]):::entry
  end
  subgraph Local[本机运行时进程]
    E([入口与场景契约]):::entry
    R[Runner 编排]:::core
    G[护栏与快照]:::core
    U[统计与看板]:::core
  end
  subgraph WorkerBoundary[Worker 边界]
    W[Worker 后端]:::external
  end
  subgraph State[私有状态目录]
    S[(JSON 与 JSONL)]:::store
  end
  L[外部模型 API]:::external
  A -->|命令或 MCP| E
  A -->|钩子调用| G
  E --> R
  R --> G
  R --> W
  W -->|调用模型| L
  R --> S
  G --> S
  U --> S
```

Brain 只直接接触“入口”和“宿主工具钩子”。Runner 在本地进程内完成候选选择、快照与结果归并。`Worker` 有两种形态：CLI/ACP 在子进程，`api` 在 Runner 进程内直接发起无工具 HTTP；两者都只把结果与用量交回 Runner。

`A --> G` 是宿主在 Brain 调用工具前执行的 `PreToolUse` 钩子；`R --> G` 是 Runner 复用同一组策略与快照边界。这样划分后，“谁有权改变会话”和“谁只能读取结果”在进程层面就分开了。

### 子系统与组件映射

| 子系统 | 组件 | 主要功能 | 调用方 | 输入到输出 | 状态归属 | 源码 |
| --- | --- | --- | --- | --- | --- | --- |
| 接入与契约 | 入口与场景契约 | CLI/MCP 参数归一、场景加载、trust 预检 | Brain、宿主 | prompt 与 flags 到 `SceneSpec`/任务 | 内置、用户、固定 SHA-256 的项目 scene | `scripts/offload.py`、`scripts/mcp_server.py`、`scripts/scenes.py`、`scripts/trust.py` |
| 执行与隔离 | Runner 编排 | 候选选择、轮次/熔断、暖会话、后验检查、审计 | 入口、异步任务 Worker | 任务到 `OffloadResult` | `rounds.json`、`breaker.json`、`warm_sessions.json` | `scripts/runner.py`、`scripts/prompt_cache.py` |
| 执行与隔离 | Worker 适配 | 构造 CLI/HTTP/ACP 调用、解析输出、取消与超时 | Runner | 命令或 JSON-RPC 到文本与用量 | `session-index.json` 等 | `scripts/backends.py`、`scripts/acp_client.py`、`scripts/pi_guard_ext.ts` |
| 护栏与治理 | 宿主护栏与快照 | Brain 工具判定、`ao-*` 编译与校验、前后快照 | 宿主钩子、Runner、`init-host` | 钩子载荷到 allow/deny；工作区到快照 | `guard_policy.json`、`native_agents.json`、`native_rounds.json` | `scripts/pre_tool_guard.py`、`scripts/host_compiler.py`、`scripts/snapshot.py` |
| 护栏与治理 | 状态与观测 | 异步任务、审计、评分、看板 | CLI、MCP、UI | 事件到 JSON/JSONL 与视图 | 私有状态目录、`jobs/*.json`、`audit.jsonl`、`routing_scores.json` | `scripts/jobs.py`、`scripts/job_store.py`、`scripts/audit.py`、`scripts/routing_scores.py`、`scripts/ui.py` |

### 边界为什么这样切

合并边界看似能减少启动成本，但会直接破坏三个前提：主会话缓存不被撑大、Worker 不能绕过限制、并发状态可审计。对照如下。

| 如果合并 | 看似获得 | 实际代价 | 本项目的切法 |
| --- | --- | --- | --- |
| Worker 跑进 Brain 进程 | 少一次启动 | 工具输出进入主上下文；崩溃影响会话；KV 前缀被污染 | 子进程 + 紧凑回执 |
| 护栏与 Worker 同进程 | 部署简单 | Worker 可修改或绕过自身限制，权限边界消失 | 钩子与策略在宿主侧，快照在 Runner 侧 |
| 状态放共享内存 | 读写快 | 多进程竞争、崩溃丢状态、外部不可审计 | 私有目录原子文件 + 锁 |

```mermaid
flowchart TD
  accTitle: 隔离执行与合并结果的顺序
  N0["隔离执行"]
  N1["合并结果"]
  N0 -->|"完成后合并"| N1
```

::principle[先隔离执行，再合并结果]

## 核心组件逐一拆解

### 接入与契约子系统

#### 组件一：入口与场景契约

**用途与职责边界**：把不同宿主的调用统一成“任务 + 场景契约”，并在真正启动 Worker 前确认 `access`、`trust` 与声明范围。它解决宿主参数与权限语义散落在提示词里的问题；入口不执行任务，只负责参数归一和调用 Runner。

| 主要用法 | 触发条件 | 调用入口 | 示例输入 | 可观察输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| CLI 同步运行 | 本地或脚本调用 | `offload.py run`/`batch` | `-s research -p ... --cwd repo` | 打印摘要与 `⚡ AO:` 回执 | 缺少 `cwd`、非法场景或策略拒绝 |
| MCP 工具调用 | 宿主通过 stdio MCP 调用 | `offload`、`offload_batch`、`offload_job` | JSON 参数，`async=true` 可转后台 | 返回内容块或 `job_id` | JSON-RPC 错误、策略错误 |
| 宿主原生编译 | 用户执行 `init-host` | `offload.py init-host` | `claude-code --mode native` | 写入用户级 `ao-*` 与清单 | 非法模型或场景被拒绝 |

读图目标：一次调用如何从入口生成任务，并在 Runner 内通过预检。

```mermaid
flowchart TD
  accTitle: 入口与场景契约的预检路径
  A([CLI 或 MCP 调用]):::entry --> B{参数与场景合法}:::core
  B -->|否| C[拒绝并提示]:::danger
  B -->|是| D[加载 SceneSpec]:::core
  D --> E([生成任务对象]):::core
  E --> F{Runner 内预检}:::warn
  F -->|失败| C
  F -->|通过| G([启动 Worker]):::ok
```

**场景契约** 来自 `scenes/*.md` 的 frontmatter；内置与用户场景总是加载，项目级 `.agent-offload/scenes/*.md` 只有在用户配置中按文件名固定了 SHA-256、且路径与摘要都匹配时才加载。`trust=read` 强制 `access=read`，否则在 Runner 预检阶段就抛 `[TRUST_VIOLATION]`。

入口层的价值不是解析 Markdown，而是把“这个任务允许做什么”变成可检查的数据。未固定的项目场景会直接不加载，从源头阻断“信任仓库一次、之后 `git pull` 注入新提示词”的路径。

`scripts/scenes.py` 的 `SceneSpec`（节选；注释已翻译）：

```python
@dataclass(frozen=True)
class SceneSpec:
    name: str
    access: str  # "read" | "write"
    tier: str  # "worker" | "fast"
    default_thinking: str  # "low" | "medium" | "high"
    max_turns: int
    max_chars: int
    prompt: str
    after: str = ""
    max_rounds: int = 0
    preferred_backend: str | None = None
    source_path: str = ""
    trust: str = "read"
    source: str = "builtin"  # "builtin" | "user" | "project"
    trusted: bool = True
    round2_prompt: str = ""
    requires_tools: bool = False
```

`frozen=True` 保证场景在单次运行中不可被下游改写；但 `access`/`trust` 的合法取值由 `scenes.py` 与 `trust.normalize_trust` 在运行时校验，并不是类型系统自动保证。

**设计与实践**

- **核心设计与不变量**：场景是只读契约；`trust=read` 必须绑定 `access=read`；项目场景必须带 SHA-256 固定值。它防住“仓库内容改写执行策略”。
- **可迁移实践**：把外部提示词、工作流包纳入固定摘要后再加载。适用条件是配置来自多人协作仓库；代价是每次改场景都要重新固定摘要；更简单的替代是只允许内置场景。
- **最小实现契约**：至少保留 `name`、`access`、`trust`、声明范围、`max_rounds` 五项；缺一项就无法在启动前判断权限与循环上限。
- **边界测试**：构造 `trust=read`、`access=write`，应得到 `[TRUST_VIOLATION]`；修改一次项目场景字节后重新加载，期望项目场景数为 0。

**设计与实践（子系统：接入与契约）**

- 分工上，CLI/MCP 只做协议适配，`scenes.py` 定义不可变契约，`trust.py` 决定能否执行；三者共同保证“不可信仓库不能通过提示词提升权限”。取舍体现的设计理念是：信任边界在加载时建立，而不是靠运行时提醒。
- 可迁移实践是把“授权数据”和“执行代码”分开存放，并在加载时做摘要固定。适用条件是配置来自多人协作仓库；代价是配置维护成本；更简单的做法是单一内置注册表。最小契约是“稳定 ID + 内容摘要 + 权限级别”。
- 边界测试：在受信任仓库中新增一个未固定的 `.agent-offload/scenes/evil.md`，重新列出场景，期望它不出现在场景列表中。

### 执行与隔离子系统

#### 组件二：Runner 编排

**用途与职责边界**：Runner 是唯一的调度点，负责候选选择、轮次与熔断、会话绑定、Worker 启动、超时取消、执行前后检查和审计归并。它解决多后端失败归因与循环失控无人统一判断的问题；不解析某个后端的具体输出协议，这部分交给适配器。

| 主要用法 | 触发条件 | 调用入口 | 示例输入 | 可观察输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| 单任务同步运行 | 正常 offload | `run_offload` | 场景、prompt、候选池 | `OffloadResult`、审计事件 | 策略错误、轮次超限、只读违规 |
| 并发批量 | 独立只读任务 | `run_batch` | 1–6 个任务 | 每个任务的结果列表 | 写路径重叠直接阻断 |
| 异步任务 | 长任务不阻塞宿主 | `jobs.start_job` / MCP `async=true` | 完整任务参数 | `job_id` 与持久化记录 | 子进程异常 → `failed`；取消 → `stopped`；失联由读取方转 `interrupted` |

读图目标：Runner 如何选定候选、检查熔断与轮次，再启动并校验结果。

```mermaid
flowchart TD
  accTitle: Runner 的单任务编排路径
  A([任务对象]):::entry --> C[选定候选]:::core
  C --> B{检查熔断与轮次}:::core
  B -->|拒绝| X[升级 Brain]:::warn
  B -->|通过| D[[启动 Worker 并等待]]:::async
  D --> E{后验校验}:::warn
  E -->|通过| F([返回 OffloadResult]):::ok
  E -->|失败| X
```

Runner 先按场景与角色池选候选，再在锁保护下检查轮次；`review-diff` 的 `max_rounds=2` 在第 3 次调用前就被拒绝，不会先启动子进程再判断。写场景只保留主候选，不做自动 fallback，避免第二个模型在未知工作区状态下继续写。

**后验校验** 把 Worker 的“自述成功”与工作区事实分开：只读场景在所有结束路径比较前后快照，受控写入场景在成功路径比较声明范围，之后才合并 token、成本、回执与审计。失败时返回带标签的 `OffloadResult`，让 Brain 能看出责任方。

`scripts/runner.py` 的两段关键逻辑（节选；注释已翻译）：

```python
if idx > 0:
    # 外部故障切换时不要重复扣减 max_rounds
    attempt_kwargs["_skip_round_check"] = True
    if last_round_num is not None:
        attempt_kwargs["_round_num"] = last_round_num
try:
    res = _run_offload_impl(
        effective_prompt,
        backend=cand["backend"],
        model=cand["model"],
        **attempt_kwargs,
    )
except OffloadPolicyError:
    raise
```

```python
if res.ok or idx == len(candidates) - 1:
    break
# 不根据 Worker 的自然语言文本判断故障，只看结构化错误
outage = classify_outage_error(
    res.error,
    timed_out=res.timed_out,
    config_error=res.config_error,
    read_only_violation=res.read_only_violation,
    circuit_breaker_tripped=res.circuit_breaker_tripped,
    flagship_leak_detected=res.flagship_leak_detected,
    stall_detected=res.stall_detected,
    turns=res.turns,
    total_tokens=(res.input_tokens or 0) + (res.output_tokens or 0),
    exit_code=res.exit_code,
)
if outage is None:
    break
```

第一段防止“主候选超时、备用成功”时把同一场景扣掉两轮；第二段防止 Worker 在输出里写“请重试”就被误判为可回退故障。两处都把故障分类集中在一个纯函数里，便于用测试锁定边界。

**设计与实践**

- **核心设计与不变量**：一次运行只产生一个聚合结果；轮次在启动前检查；备用候选不重复扣减；非可用性故障绝不被当作回退理由。它防住重复扣轮次、错误回退和“Worker 自称成功”三种误判。
- **可迁移实践**：调度器与传输适配器分离，并让“失败类型”成为结构化字段。适用条件是任务可能触发多后端；代价是状态字段增多；更简单的替代是单后端单次尝试。
- **最小实现契约**：结果必须携带 `ok`、错误类别、重试建议、耗时和用量；轮次记录必须能区分“未启动”和“已启动但无产出”。
- **边界测试**：第一候选返回 429、第二候选成功时，期望只计 1 轮并设置 `fallback_from`；第一候选返回配置错误时，期望不切换候选、轮次回滚且不触发熔断。

#### 组件三：Worker 适配

**用途与职责边界**：把不同 Worker 的启动方式、流式输出、模型选择、只读能力和会话恢复能力封装在统一适配层。它解决每个 CLI 的字段与权限模型不一致的问题；只负责“怎么调用、怎么解析、怎么停”，不决定任务是否值得跑。

| 后端 | 只读执行层 | 会话恢复 | 关键边界 |
| --- | --- | --- | --- |
| `codex` | OS 沙箱 `read-only` | 否 | 写场景才切 `workspace-write` |
| `pi` | 运行时扩展 | 是 | 路径、命令、写范围与凭据拦截 |
| `acp` | 协议权限回调 | 否 | 模型读回校验 + Layer 2 权限拦截 |
| `claude` / `grok` | CLI plan 模式 | 是 | 不传写入型参数 |
| `api` | 无工具纯文本 | 否 | 需要工具的场景直接拒绝 |
| `opencode` / `kimi` / `gemini` / `custom` | 仅后验审计 | 视后端 | 不能事前阻断，只能发现变更 |

读图目标：同一 Runner 调用如何落到三种不同的 Worker 协议。

```mermaid
flowchart TD
  accTitle: Worker 适配层的三种协议分支
  A([Runner 选择后端]):::entry --> B{后端类型}:::core
  B -->|CLI| C[构造命令行]:::core
  B -->|ACP| D[握手并校验模型]:::core
  B -->|API| E[纯文本 HTTP]:::core
  C --> F[[解析输出与用量]]:::async
  D --> F
  E --> F
  F --> G([返回解析结果]):::ok
```

ACP 适配不只发 `session/prompt`：它在 Turn 1 前验证模型读回，若请求了廉价模型但代理回报 `missing`、旗舰模型或不同 ID，就分别以 `[ACP_MODEL_UNVERIFIED]`、`[ACP_FLAGSHIP_MODEL_BLOCKED]`、`[ACP_MODEL_MISMATCH]` 中止。运行时收到 `session/request_permission` 时，还会按场景 `trust` 做 Layer 2 判定。

`scripts/acp_client.py` 的 `evaluate_permission_request`（节选；注释已翻译）：

```python
# 1. 所有信任级别都拒绝敏感凭据路径
for p in paths:
    if _is_sensitive_path(p):
        return False, f"sensitive path blocked: {p}"
if cmd_text and _is_sensitive_path(cmd_text):
    return False, f"sensitive path in command blocked: {cmd_text[:80]}"

# 2. 网络工具只允许以下组合：trust=external 且 allow_external=True
is_network = kind in _NETWORK_TOOL_KINDS or any(
    tok in title.lower() for tok in ("webfetch", "web_fetch", "websearch", "web_search", "http_request")
)
if is_network:
    if trust == "external" and allow_external:
        return True, "external tool allowed"
    return False, f"external/network tool '{kind or title}' requires allow_external=True"

# 3. 只读场景拒绝写入；execute 只有在命令不为空且不匹配变异命令时放行
if access == "read" or trust == "read":
    if is_write:
        return False, f"read-only scene denies write tool ({kind or title})"
    if is_exec:
        cleaned_cmd = _BENIGN_FD_DUP_RE.sub("", cmd_text or "")
        if not cmd_text or _MUTATING_CMD_RE.search(cleaned_cmd):
            return False, f"read-only scene denies mutating/opaque execute ({cmd_text[:80] or title})"
        return True, "read-only execute allowed"
```

这段代码把“读场景不能写”变成协议层的 allow/deny，而不是靠模型记住提示词。它仍不替代后验快照：有些后端不会发权限请求，或者代理可在不询问的情况下改动工作区，因此 Layer 3 永远保留。

**设计与实践**

- **核心设计与不变量**：能力不是假定出来的，而是按后端声明（`read_only_guard_tier`、`supports_resume`）并在调用时检查；未知协议不得冒充可验证的只读。它防住“把只能事后审计的后端当成事前沙箱”。
- **可迁移实践**：为每种 Worker 记录“事前可拦、只能事后发现、完全无工具”三档能力，并让调度器按能力选场景。代价是适配矩阵膨胀；更简单的替代是只支持一种 Worker。
- **最小实现契约**：至少暴露启动命令、超时/取消、解析后的文本与 token、读回模型、权限回调五项。
- **边界测试**：让 ACP 代理在 `session/new` 后回报与请求不符的模型，期望在发送 prompt 前中止并返回 `[ACP_MODEL_MISMATCH]`；让只读代理请求编辑文件，期望权限回调 deny。

**设计与实践（子系统：执行与隔离）**

- Runner 决定“该不该跑、用谁跑、能不能收”，适配器决定“怎么跑、怎么停、怎么读回”。两者共同保证 Brain 只接收一个归并后的结果，Worker 不能自行扩大权限。
- 取舍体现的设计理念是把“调度状态”与“传输细节”分开，并在写场景放弃自动 fallback。适用条件是任务可能跨多个 Worker；代价是接口层更多；更简单的替代是固定单后端。最小契约是统一结果对象 + 可取消进程 + 明确的只读层级。
- 边界测试：让 Worker 阻塞超过超时时间，期望 Runner 终止进程树并返回超时结果；若它已经产出可见内容，则保留部分结果并标记 `partial`，不能伪装成完整成功。

### 护栏与治理子系统

#### 组件四：宿主护栏与快照

```mermaid
flowchart TD
  accTitle: 两类边界的防护分工
  N0["pre_tool_guard.py"]
  N1["Brain工具调用"]
  N2["裸invoke_subagent"]
  N3["危险命令"]
  N4["Worker场景trust"]
  N5["Runner与运行时代码及快照检查"]
  N6["宿主钩子"]
  N7["SceneSpec.trust"]
  N0 -->|"拦截"| N1
  N1 -->|"如裸调用"| N2
  N1 -->|"如危险命令"| N3
  N5 -->|"执行场景检查"| N4
  N6 -->|"不读取"| N7
```

**用途与职责边界**：这一组组件保护两类不同边界。`pre_tool_guard.py` 拦截 Brain 自己的工具调用，例如裸 `invoke_subagent` 或危险命令；Worker 的场景 `trust` 则由 Runner、运行时代码与快照检查执行。它解决“Brain 工具入口”和“Worker 场景边界”被混用的问题；宿主钩子不读取 `SceneSpec.trust`，两者不能混为一谈。

| 主要用法 | 触发条件 | 调用入口 | 示例输入 | 可观察输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| Brain 子代理拦截 | 宿主即将调用 `Task`/`Agent`/`spawn_agent` | 宿主 `PreToolUse` 钩子 | 工具名、模型、role、prompt | allow/deny JSON，必要时写审计 | `[UNTRUSTED_NATIVE_AGENT]` 等拒绝原因 |
| `init-host` 编译 | 用户显式启用原生廉价子代理 | `offload.py init-host` | host、mode、cheap model | 生成 `ao-*` 与摘要清单 | `fast`/`exec` 被硬禁 |
| 只读/受控写后验 | Worker 结束 | Runner 内快照比较 | 工作区、声明范围 | 变更路径与违规标签 | `[READ_ONLY_VIOLATION]`、`[TRUST_VIOLATION]` |

读图目标：宿主工具事件如何在子代理校验与配额护栏之间分流。

```mermaid
flowchart TD
  accTitle: 宿主护栏的工具事件分流
  A([宿主工具事件]):::entry --> B{事件类型}:::core
  B -->|发子代理| C[[零信任校验]]:::core
  B -->|读或写| D[[配额与编辑护栏]]:::core
  C --> E{允许}:::warn
  D --> E
  E -->|否| F[返回 deny]:::danger
  E -->|是| G([允许放行]):::ok
```

`normalize_payload` 把 Antigravity、Claude Code、Codex、Cursor 的载荷转成统一工具名；`evaluate_payload` 再决定是进入子代理校验、读取节流还是变异命令护栏。`invoke_subagent` 不会被“当前处在子代理上下文”豁免，因为嵌套子代理也必须继续检查模型。

快照逻辑在 Runner 侧：Worker 启动前记录 `git status --porcelain` 与 dirty 文件摘要，结束后比较状态码与内容摘要；非 Git 目录退化为 `os.walk`。它是事后发现，不是事务隔离，更不会自动回滚。

`scripts/pre_tool_guard.py` 的 `evaluate_payload`（节选；注释已翻译）：

```python
if name == "invoke_subagent":
    # 永远不以“当前在子代理上下文”豁免 invoke_subagent：
    # 子代理里的嵌套子代理也必须继续检查廉价模型。
    res = _handle_invoke_subagent(args, host=host, conv_id=conv_id, round_source="pre_tool")
elif name == "read_file":
    if _is_subagent_context(payload, host, conv_id):
        return format_response(host, "allow")
    res = _handle_read_file(args, conv_id, host=host)
elif name in ("edit_file", "write_file", "run_command"):
    # 只对 Balanced Brain 的突发提醒放行；严格模式下的写/改/变异 shell 硬阻断永不绕过。
    if not _is_strict_mode(conv_id) and _is_subagent_context(payload, host, conv_id):
        return format_response(host, "allow")
    res = _handle_mutating(name, args, conv_id, host=host)
else:
    res = {"decision": "allow"}
return format_response(host, str(res.get("decision") or "allow"), str(res.get("reason") or ""))
```

```mermaid
flowchart TD
  accTitle: 可复用结构的处理流程
  N0["不同宿主的字段差异"]
  N1["normalize_payload"]
  N2["单一决策"]
  N3["格式化回宿主"]
  N0 -->|"归一化字段"| N1
  N1 -->|"单一决策"| N2
  N2 -->|"格式化回宿主"| N3
```

这里最值得复用的是“先归一化、再做单一决策、最后格式化回宿主”的结构。不同宿主的字段差异被困在 `normalize_payload`，安全判定不需要四套重复实现。

**设计与实践**

- **核心设计与不变量**：宿主钩子对 Brain 的“裸用旗舰子代理”默认拒绝；Worker 的只读/写范围由 Runner 与运行时代码校验；后验标签必须来自工作区事实。
- **可迁移实践**：为多宿主做协议归一化，并把决策写成纯函数，便于回放测试。适用条件是同一策略要覆盖多个工具入口；代价是归一化层可能漏字段；更简单的替代是只支持单一宿主。
- **最小实现契约**：至少保留标准化工具名、调用者上下文、模型/目标路径字段、结构化 deny 原因。
- **边界测试**：在开启 `prose`（允许旗舰子代理）的配置下，放入项目级 `.claude/agents/ao-research.md`，期望仍返回 `[UNTRUSTED_NATIVE_AGENT]`；若文件被篡改，即使路径合法也应拒绝。

#### 组件五：状态、审计与看板

**用途与职责边界**：把异步任务、审计事件、路由评分与看板从执行路径中拆开。它解决任务状态与观测数据散落、失败后不可复核的问题；状态目录默认位于用户私有状态根（POSIX 下目录 `0700`、文件 `0600`），写入走同目录临时文件加原子替换。

| 主要用法 | 触发条件 | 调用入口 | 示例输入 | 可观察输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| 异步任务 | 长任务不等待 | `start_job` / MCP `async=true` | 任务参数 | `jobs/<id>.json`、`job_id` | 子进程异常 → `failed`；取消 → `stopped` |
| 审计与评分 | 每次运行结束 | Runner 归并 | `OffloadResult`、错误类别 | `audit.jsonl`、`routing_scores.json` | 评分关闭时不写；原生遥测单独排除 |
| 看板 | 用户排查 | `offload.py ui` / `stats` | 时间窗、repo、scene | 本地只读 HTTP 视图 | 坏记录跳过或隔离 |

读图目标：任务结束后哪些事件被写入、哪些消费者读取它们。

```mermaid
flowchart TD
  accTitle: 状态、审计与看板的数据流
  A([任务结束]):::entry --> B{结果类型}:::core
  B -->|正常| C[写 completed]:::store
  B -->|待决策| D[写 needs_input]:::warn
  B -->|失败| E[写 failed]:::danger
  B -->|取消| F[写 stopped]:::warn
  C --> G[[更新审计与评分]]:::async
  D --> G
  E --> G
  F --> G
  G --> H([看板与 stats 读取]):::entry
```

`_classify_status` 把 `OffloadResult` 映射成 `needs_input`、`completed` 或 `failed`；若用户取消，状态保持 `stopped`，但会把已捕获的部分输出附在记录上。异步 Worker 若在写入终态前消失，读取方会通过 `self_heal` 把超过启动宽限期的活跃记录改成 `interrupted`。

评分是另一条数据面：`routing_scores` 用 14 天半衰期的 Beta 后验，把可用性故障、配置错误、能力失败分开处理。`host_native` 事件被固定归为 neutral，不进入能力评分；`review-diff` 的普通 `ok` 也不会自动增加 α，避免“橡皮图章”刷高信任度。

`scripts/jobs.py` 的 `_mark_done`（节选；注释已翻译）：

```python
def _mark_done(current: dict[str, Any]) -> None:
    if current.get("status") == "stopped":
        # 已完成但已被取消：保留 stopped，只补上部分产物。
        if result.text and not current.get("partial_text"):
            current["partial_text"] = _cap_partial_text(result.text)
            current["partial"] = True
        current["log_path"] = current.get("log_path") or result.log_path
        current["trace_path"] = current.get("trace_path") or result.trace_path
        return
    current["status"] = _classify_status(result)
    current["finished_at"] = _now()
    current["exit_code"] = 0 if result.ok else 1
    current["partial"] = bool(result.partial)
    current["error"] = result.error
    current["result"] = payload
    current["log_path"] = result.log_path
    current["trace_path"] = result.trace_path
    current["partial_text"] = result.text if result.partial else None
```

`update_job` 在任务文件锁内做读改写，终端状态、部分结果和错误字段一次性落盘。这个设计让“取消”与“完成”竞争时不会互相覆盖。

**设计与实践**

- **核心设计与不变量**：任务状态只能通过加锁读改写进入；终态不可被迟到的完成覆盖；`interrupted` 由读取方根据 PID 消失自愈，而不是靠进程写遗言。它防住取消与完成竞争造成的状态回退。
- **可迁移实践**：对长任务采用“状态记录 + 可自愈读取”，避免依赖进程正常退出时写盘。代价是需要进程身份校验和宽限期；更简单的替代是同进程任务表。
- **最小实现契约**：记录 `status`、`pid`、`created_at`、`started_at`、`finished_at`、错误、部分结果；每类终态有明确进入条件。
- **边界测试**：启动一个模拟 Worker 后直接杀掉进程，超过启动宽限期读取任务，期望状态变为 `interrupted`，已有部分结果仍可读；取消正在结束的任务，期望保持 `stopped`，不被完成写入覆盖。

**设计与实践（子系统：护栏与治理）**

- 分工上，宿主钩子管 Brain 的工具入口，`host_compiler` 固定原生子代理，`snapshot` 验证 Worker 的工作区副作用，状态层留下可审计证据。取舍体现的设计理念是：治理数据必须与执行结果分离，才可复核。
- 共同保证的是“决定可以被复核”：拒绝要有标签，允许要能解释，失败要能定位。适用条件是需要追责或跨团队协作的本地自动化；代价是状态文件和摘要维护；更简单的替代是单进程、只写日志。最小契约是“来源、动作、决定、理由、时间”五元组。
- 边界测试：改动已登记的 `ao-research` 文件一个字节后调用，期望返回 `[UNTRUSTED_NATIVE_AGENT]` 且审计新增一条 `untrusted_native_agent` 事件；同一会话第 3 次调用 `ao-review-diff`，期望 `[MAX_ROUNDS_EXCEEDED]`。

## 深入接口与实现

### 运行时类型与依赖

读图目标：Runner 依赖哪些核心类型，哪些约束由类型携带、哪些仍需运行时检查。

```mermaid
classDiagram
  accTitle: Runner 的核心类型契约
  class SceneSpec {
    +name
    +access
    +trust
    +max_rounds
  }
  class BackendInfo {
    +name
    +supports_resume
    +read_only_guard_tier
  }
  class AcpAgentSpec {
    +id
    +model_control
  }
  class OffloadResult {
    +ok
    +error
  }
  class runner {
    <<module>>
    +run_offload()
  }
  runner ..> SceneSpec : get_scene
  runner ..> BackendInfo : resolve_backend
  runner ..> AcpAgentSpec : resolve_acp_agent
  runner ..> OffloadResult : 返回
```

`SceneSpec`、`AcpAgentSpec` 与 `BackendInfo` 是 frozen dataclass，保证加载后不被改写；`OffloadResult` 是可变结果载体，字段语义靠 Runner 填充。真正决定行为的不是字段存在，而是调用点上的检查。

| 图中连线 | 对应源码 | 约束由谁保证 |
| --- | --- | --- |
| `runner ..> SceneSpec` | `get_scene()` → `scenes.get_scene` | 类型保证字段形状；合法值由 `normalize_trust` 运行时校验 |
| `runner ..> BackendInfo` | `backends.resolve_backend`；`supports_resume` 检查 | 运行时检查：不支持恢复的后端不能带 `session_id` |
| `runner ..> AcpAgentSpec` | `resolve_acp_agent`、`verify_readback_model` | 运行时检查：模型读回不匹配即中止 |
| `runner ..> prompt_cache` | `prepare_warm_prompt`、`acquire_warm_session` | 运行时检查：租约、TTL、工作区指纹（模块依赖，未画入上图） |
| `runner ..> snapshot` | `snapshot_workspace`、`diff_workspace_snapshots` | 运行时检查：前后快照差异（模块依赖，未画入上图） |
| `runner ..> OffloadResult` | `_run_offload_impl_body` 返回点 | 类型保证结果结构；`ok` 与错误标签由代码维护 |

类型在这里主要承担“契约形状”和“不可变性”，没有把权限级别、轮次状态和模型是否合规编码进类型。代价是漏看运行时检查就会误判；收益是 Python 标准库下实现简单，场景和 ACP 配置可以直接从 Markdown/JSON 读入。

`scripts/acp_client.py` 的读回门禁（节选；docstring 已翻译）：

```python
def verify_readback_model(
    *,
    requested_model: str | None,
    readback_model: str | None,
    model_control: str,
    allow_brain: bool,
    is_forbidden_fn: Callable[[str], bool] | None = None,
    user_config: dict[str, Any] | None = None,
    stage: str = "pre_turn",
) -> str | None:
    """在 Turn 1 前或 usage 回报后，对 ACP 读回模型做失败关闭校验。"""
    if readback_model and not allow_brain:
        if _is_model_forbidden(readback_model, is_forbidden_fn=is_forbidden_fn, user_config=user_config):
            raise AcpPolicyError(
                f"[ACP_FLAGSHIP_MODEL_BLOCKED] ACP agent reported forbidden/flagship model "
                f"{readback_model!r} at {stage} (requested {requested_model!r}). "
                "Refusing to burn flagship quota (pass allow_brain=True only if intentional)."
            )
    if model_control in ("acp_set_model", "cli_flag") and requested_model:
        if not readback_model:
            raise AcpPolicyError(
                f"[ACP_MODEL_UNVERIFIED] ACP agent did not report a read-back model ID at {stage} "
                f"(requested {requested_model!r}); aborting fail-closed to prevent silent flagship fallback."
            )
        if not models_match(requested_model, readback_model):
            raise AcpPolicyError(
                f"[ACP_MODEL_MISMATCH] ACP agent read-back model {readback_model!r} does not match "
                f"requested cheap model {requested_model!r} at {stage}; aborting fail-closed."
            )
    return readback_model
```

这段代码说明 `AcpAgentSpec.model_control` 本身只是配置；只有在 `session/new` 或 `session/set_model` 后拿到读回值，并与请求、禁用名单比较，才形成真正的约束。

### 护栏模块的依赖

读图目标：策略、编译、信任与快照分别被谁调用。

```mermaid
classDiagram
  accTitle: 护栏与校验模块的依赖
  class pre_tool_guard {
    <<module>>
    +evaluate_payload()
  }
  class host_compiler {
    <<module>>
    +verify_native_agent()
  }
  class guard_policy {
    <<module>>
    +is_cheap_subagent_model()
  }
  class runner {
    <<module>>
  }
  class trust {
    <<module>>
    +evaluate_pre_run_trust()
  }
  pre_tool_guard ..> guard_policy
  pre_tool_guard ..> host_compiler
  host_compiler ..> guard_policy
  runner ..> trust
```

`pre_tool_guard ..> host_compiler` 对应函数内的延迟导入和 `verify_native_agent` 调用；`host_compiler ..> guard_policy` 对应廉价模型判定；`runner ..> trust` 对应启动前的 `evaluate_pre_run_trust` 与结束后的 `check_scoped_write_violations`。`host_compiler` 仅从内置 `scenes/*.md` 编译 `ao-*`，`runner` 还依赖 `snapshot` 做后验检查，这两条连线未画入上图。`runner` 与 `pre_tool_guard` 共享策略语义，但不共享同一条执行路径。

这也解释了为什么不能只部署一个钩子：钩子挡 Brain 的 Tool Call，Runner 挡 Worker 的任务边界，`host_compiler` 固定宿主级代理文件；三者是不同信任区域的检查点。

`scripts/pre_tool_guard.py` 的强制求值顺序（节选；注释已翻译）：

```python
# 强制求值顺序（Spec §2.3）：
# 任何 `ao-*` 编译出的原生子代理都必须最优先通过零信任校验
# （清单 + 无项目级影子 + SHA-256 匹配），早于
# `[ALLOW_FRONTIER_SUBAGENT]`、`_EXPLORE_SUBAGENT_RE` 或 `allow_frontier_subagent`。
ao_candidate = sub_type if sub_type.startswith("ao-") else (
    role.strip().lower() if role.strip().lower().startswith("ao-") else ""
)
if ao_candidate:
    import host_compiler

    ok, reason, rec = host_compiler.verify_native_agent(host, ao_candidate, cwd=effective_cwd)
    if not ok:
        _record_guard_telemetry(
            audit.build_guardrail_event(
                reason="untrusted_native_agent",
                scene=ao_candidate,
                backend=f"native:{host}",
                model=model,
                message=reason,
                cwd=effective_cwd,
            )
        )
        return {"decision": "deny", "reason": reason}
```

把这段放在函数最前面，是为了让 `ao-*` 无法借 `prose`/`bypass` 配置中的 `allow_frontier_subagent=True` 绕过；顺序本身就是安全边界。

## 核心运行链路

### 同步只读任务：从入口到可读回执

读图目标：一个 `research` 任务如何跨过预检、子进程、快照，最终回到 Brain。

```mermaid
sequenceDiagram
  accTitle: 同步只读任务从入口到回执
  participant B as Brain
  participant R as Runner
  participant G as 护栏与状态
  participant W as Worker
  B->>R: 提交 research
  R->>G: 预检并取快照
  G-->>R: 允许
  R->>W: 启动隔离进程
  W-->>R: 摘要与用量
  R->>G: 对比后置快照
  alt 一致
    R->>G: 写审计与轮次
    R-->>B: 返回摘要与回执
  else 变化
    R->>G: 记只读违规
    R-->>B: 拒收并提示回滚
  end
```

成功路径上，Worker 只返回摘要与用量，Brain 不接触扫描过程；Runner 在返回前完成快照比较、审计和回执格式化。若快照出现变更，结果仍会附上 Worker 文本，但状态变为失败并前置 `[READ_ONLY_VIOLATION]`，让 Brain 先处理工作区，而不是继续相信摘要。

`scripts/runner.py` 的 `OffloadResult.format_for_brain`（节选；注释已翻译）：

```python
def format_for_brain(
    self,
    *,
    update_notice: str | None = None,
    include_receipt: bool = True,
    lang: str | None = None,
) -> str:
    parts: list[str] = []
    if self.circuit_breaker_tripped:
        parts.append("[CIRCUIT_BREAKER: ESCALATE_TO_BRAIN]")
    elif self.flagship_leak_detected:
        parts.append("[FLAGSHIP_LEAK_DETECTED]")
    elif self.stall_detected:
        if STALL_MARKER not in (self.text or ""):
            parts.append(STALL_MARKER)
    elif self.read_only_violation:
        parts.append("[READ_ONLY_VIOLATION]")
    elif self.headless_mcp_blocked:
        parts.append(f"[HEADLESS_MCP_BLOCKED] {self.error or 'headless_mcp_permission_blocked'}")
    elif self.config_error:
        parts.append(f"[CONFIG_ERROR: {self.error or 'config_error'}]")
    elif self.needs_brain_decision:
        parts.append("[NEEDS_BRAIN_DECISION: WORKER_ESCALATED]")
    elif self.partial:
        parts.append(f"[PARTIAL_BRIEF: {self.error or 'timeout'} — harvested from stream, unverified]")
    elif not self.ok:
        parts.append(f"[OFFLOAD_WORKER_ERROR: {self.error or 'unknown error'}]")
```

回执标签的优先级是显式的：熔断高于旗舰泄漏，高于只读违规，高于配置错误。Brain 不需要解析自由文本就知道下一步该看哪里。

### 失败与恢复：配置错误不重试，可用性故障才回退

读图目标：两类失败如何在“切换模型”之前被分开处理。

```mermaid
sequenceDiagram
  accTitle: 配置错误与可用性故障的分流
  participant B as Brain
  participant R as Runner
  participant W1 as 主候选
  participant W2 as 备选
  B->>R: 执行研究任务
  R->>W1: 启动候选
  alt 配置错误
    W1-->>R: 未登录或模型不可用
    R->>R: 回滚轮次不记熔断
    R-->>B: 修配置并给出备选
  else 可用性故障
    W1-->>R: 429 或零产出崩溃
    R->>R: 记录冷却与故障
    R->>W2: 启动备选
    W2-->>R: 返回摘要
    R-->>B: 标注降级来源
  end
```

配置/鉴权错误会回滚刚扣掉的轮次，且不写入熔断统计，因为它不代表 Worker 能力差；源码同时给出可用备选后端提示。`429`、5xx、CLI 缺失和“零产出崩溃”才属于外部可用性故障，可以触发候选切换；==写场景不进入自动回退==。

`scripts/role_pool.py` 的 `classify_outage_error`（节选；docstring 与注释已翻译）：

```python
"""仅将外部可用性故障分类为可回退；有产出的超时、只读违规、
熔断、旗舰泄漏、卡顿、鉴权/配置错误一律返回 None。"""
if (
    read_only_violation
    or circuit_breaker_tripped
    or flagship_leak_detected
    or stall_detected
    or config_error
):
    return None
if cli_missing:
    return "cli_missing"
haystack = (error_text or "").lower()
if haystack.strip():
    for needle in routing_scores._AUTH_CONFIG_PATTERNS:
        if needle in haystack:
            return None
    for needle in routing_scores._CONTEXT_OVERFLOW_PATTERNS:
        if needle in haystack:
            return None
    for needle, label in _OUTAGE_PATTERNS:
        if needle in haystack:
            return label
if timed_out:
    if turns == 0 and total_tokens == 0:
        return "zero_progress_hang"
    return None
```

这个函数的价值在于“什么不重试”比“什么重试”更长：只要 Worker 已经产出过内容，超时就会回到 Brain 处理，避免在两个模型上重复烧 token。

### 异步任务：状态持久化与自愈

读图目标：非阻塞调用如何把执行权交给后台，以及宿主如何看到最终状态。

```mermaid
sequenceDiagram
  accTitle: 异步任务交接与状态自愈
  participant B as Brain 会话
  participant E as 入口
  participant J as 任务存储
  participant W as 后台 Worker
  B->>E: offload async=true
  E->>J: 写 starting 并返回 job_id
  E-->>B: 立即返回
  W->>J: 置为 working
  B->>E: offload_job status
  E->>J: 读取状态并自愈
  J-->>E: 状态与部分结果
  E-->>B: 返回状态或结果
```

状态机覆盖七种记录，其中 `needs_input` 由 `[NEEDS_BRAIN_DECISION]` 触发；`interrupted` 则通常由读取方发现 PID 消失后自愈写入，而不是 Worker 自己写入。

```mermaid
stateDiagram-v2
  accTitle: 异步任务生命周期
  state "启动中" as starting
  state "运行中" as working
  state "待决策" as needs_input
  state "已完成" as completed
  state "已失败" as failed
  state "已中断" as interrupted
  state "已停止" as stopped
  [*] --> starting
  starting --> working: 子进程就绪
  starting --> failed: 启动异常
  starting --> stopped: 用户取消
  starting --> interrupted: 进程消失
  working --> needs_input: 需要 Brain
  working --> completed: 成功
  working --> failed: 异常或超时
  working --> stopped: 用户取消
  working --> interrupted: 进程消失
  needs_input --> [*]
  completed --> [*]
  failed --> [*]
  interrupted --> [*]
  stopped --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 启动中 | 已写入 `job_id`，子进程尚未就绪 | 活跃状态；有启动宽限期，不能误判为丢失 | 等待、查询或取消 |
| 运行中 | 后台 Worker 开始执行 | 活跃状态；状态文件持续更新 | 查询、取消、查看进度 |
| 待决策 | 返回 `needs_input` 或含 Brain 决策标记 | 终态但不是成功；保留内容供 Brain 判断 | 读取结果，修正后重新提交 |
| 已完成 | Worker 成功且后验检查未否决 | 有完整结果、用量与日志路径 | 读取摘要，按回执决定下一步 |
| 已失败 | 策略错误、执行异常、超时或后验失败 | 终态；保留错误与部分输出 | 查看错误，修复后重试 |
| 已中断 | 活跃状态下读取时发现 PID 消失且超过宽限期 | 自愈写入；部分结果仍可读 | 检查日志与工作区后重新提交 |
| 已停止 | 用户取消，协作取消标志被处理 | 终态；保留已捕获的部分结果 | 需要时重新提交 |

`scripts/job_store.py` 的 `self_heal`（节选；docstring 已翻译）：

```python
def self_heal(record: dict[str, Any], path: pathlib.Path) -> dict[str, Any]:
    """在锁内把 PID 已消失或被复用的活跃记录改写为 interrupted。"""
    status = record.get("status")
    if status not in ACTIVE_STATES:
        return record
    if _within_startup_grace(record):
        return record
    if process_matches_job(record.get("pid"), str(record.get("job_id") or ""), record):
        return record

    def _heal(current: dict[str, Any]) -> None:
        cur_status = current.get("status")
        if cur_status not in ACTIVE_STATES:
            return
        if _within_startup_grace(current):
            return
        if process_matches_job(current.get("pid"), str(current.get("job_id") or ""), current):
            return
        current["status"] = "interrupted"
        current["finished_at"] = current.get("finished_at") or now_iso()
        current["error"] = current.get("error") or "worker process disappeared before writing a terminal state"

    return update_job(path, _heal)
```

自愈逻辑将“进程已消失”从不可判定状态变成明确的终态，避免看板长时间显示正在运行，也避免 Brain 无限等待。

## 关键机制与设计取舍

### 机制：暖会话租约与缓存失效

读图目标：哪些重试可以复用旧 Worker 会话，哪些必须重新冷启动。

```mermaid
flowchart TD
  accTitle: 暖会话在什么条件下可复用
  A([同场景同模型重试]):::entry --> B{暖复用资格}:::core
  B -->|不满足| X[冷启动新会话]:::warn
  B -->|满足| C{获取租约}:::core
  C -->|已占用| X
  C -->|持有| D{工作区指纹}:::core
  D -->|变化| E[清空会话标识]:::warn
  D -->|一致| F[(复用暖会话)]:::store
  E --> G([写回租约状态]):::store
  X --> G
```

**暖会话租约** 的复用条件被刻意收紧：只对 `research`、`review-diff`、`check-plan` 开放；`independent-plan`、`fact-check`、`exec`、`worktree`、批量并发、备用候选和不粘滞的 route group 都不允许复用。键由场景、仓库真实路径、后端、模型、thinking 和场景摘要组成，启动前还要通过排他租约。

```mermaid
flowchart TD
  accTitle: 暖会话何时可复用或失效
  N0["比较Git HEAD与dirty指纹"]
  N1["工作区变化"]
  N2["普通研究作废"]
  N3["review-diff第二轮"]
  N4["变更文件列表追加到用户消息"]
  N5["会话超270秒、token超限或污染"]
  N6["非pi后端无有效会话ID"]
  N7["失去复用资格"]
  N0 -->|"发现变化"| N1
  N1 -->|"普通研究"| N2
  N1 -->|"review-diff第二轮"| N3
  N3 -->|"追加变更文件列表"| N4
  N5 -->|"触发失效"| N7
  N6 -->|"触发失效"| N7
```

复用前会比较 Git HEAD 与 dirty 指纹。普通研究一旦工作区变化就作废；`review-diff` 第二轮允许已有修复，但会把变更文件列表追加进用户消息，保证模型知道差异。会话超过 270 秒、上下文 token 估算超限、非 `pi` 后端未回报后端生成且可验证的会话 ID，或上次运行被标记为污染时，都会失去复用资格。

`scripts/prompt_cache.py` 的 `acquire_warm_session`（节选；注释已翻译）：

```python
# 检查排他租约竞争
if rec.get("lease_id") and float(rec.get("lease_expires_at") or 0.0) > ts:
    return _skip("lease_contended", head_sha, dirty_fp, dirty_paths)
sid = rec.get("session_id")
age = ts - float(rec.get("updated_at") or 0.0)
est_ctx = int(rec.get("est_context_tokens") or 0)
can_reuse = True
miss_reason = "warm_hit"
changed_delta: list[str] = []

if not sid:
    can_reuse, miss_reason = False, "no_session_id"
elif backend != "pi" and not rec.get("backend_emitted"):
    can_reuse, miss_reason = False, "non_pi_unverified_id"
elif age > ttl_sec:
    can_reuse, miss_reason = False, "ttl_expired"
elif est_ctx > max_ctx:
    can_reuse, miss_reason = False, "context_ceiling"
elif str(rec.get("head_sha") or "") != str(head_sha or ""):
    can_reuse, miss_reason = False, "git_head_changed"
else:
    prev_dirty_fp = str(rec.get("dirty_fp") or "")
    if scene == "review-diff" and round_num >= 2:
        # review-diff 第二轮预期工作区会有修复：注入变更文件增量。
        prev_paths = set(rec.get("dirty_paths") or [])
        cur_paths = set(dirty_paths)
        if prev_dirty_fp != dirty_fp:
            changed_delta = sorted(cur_paths | (prev_paths - cur_paths))
    elif prev_dirty_fp != dirty_fp and not is_retry:
        can_reuse, miss_reason = False, "dirty_tree_changed"
```

这里没有“只要 session_id 存在就复用”的捷径。租约、TTL、上下文规模、Git 指纹和跨后端身份等多道检查同时成立才复用，避免把过期工作区状态带进新任务。

::success[相同键、租约与工作区指纹同时成立时才复用旧会话]

**设计取舍**

- **收益**：连续轮次能命中 Worker 的前缀缓存，仓库的缓存设计说明把该机制作为降低冷启动 token 与 p50 延迟的主要手段；这是项目对“Brain 不换模型”主题的对称实现——Worker 也尽量不换会话。
- **代价**：需要维护 `warm_sessions.json`、锁、TTL 和 Git 指纹；错误复用会污染上下文，因此无法复用时必须彻底清空会话字段。
- **适用边界**：只读研究和审查最适合；写任务、盲测、联网事实核查和批量并发必须隔离。更简单的替代是完全禁用暖会话，每次新建，以成本换确定性。

### 机制：只读任务的多层护栏

读图目标：一个只读场景在哪些层次被限制，失败发生在哪一层。

```mermaid
flowchart TD
  accTitle: 只读任务的多层护栏
  A([只读任务]):::entry --> B{场景信任预检}:::core
  B -->|拒绝| X[阻断执行]:::danger
  B -->|通过| C[[Worker 运行时限制]]:::core
  C --> D[Worker 执行]:::external
  D --> E{执行前后快照}:::warn
  E -->|变化| G[拒收待回滚]:::danger
  E -->|一致| F([接受结果]):::ok
```

第一层是场景预检：`trust=read` 必须配 `access=read`，`external` 需要显式授权。第二层是后端相关的运行时限制：Codex 用 OS 沙箱，`pi` 用扩展拦截路径与写命令，Claude 用 plan 模式，ACP 用权限回调，`api` 根本没有文件工具。第三层是 Runner 的执行前后快照。

```mermaid
flowchart TD
  accTitle: 后验快照如何检测变化与盲区
  N0["后验快照"]
  N1["Git porcelain 状态码"]
  N2["dirty 文件内容摘要"]
  N3["非 Git 目录"]
  N4["执行前快照"]
  N5["SHA-256"]
  N6["READ_ONLY_PARTIAL"]
  N7["git 忽略文件"]
  N0 -->|"读取状态码"| N1
  N0 -->|"比较内容摘要"| N2
  N0 -->|"比较大小、mtime、摘要"| N3
  N4 -->|"只为 dirty 文件计算"| N5
  N5 -->|"提供基线摘要"| N2
  N4 -->|"超限时附加警告"| N6
  N1 -->|"不包含"| N7
  N7 -->|"无法证明未变"| N0
```

**后验快照** 同时看 Git porcelain 状态码和 dirty 文件内容摘要；非 Git 目录用大小、mtime 与摘要比较。执行前快照只为 dirty 文件计算 SHA-256，最多 200 个、每个 2 MiB，超出后只附 `[READ_ONLY_PARTIAL]` 警告。`git` 忽略的文件不在 porcelain 中，故它不能证明所有文件未变。

`scripts/snapshot.py` 的 `diff_workspace_snapshots`（节选；docstring 已翻译）：

```python
def diff_workspace_snapshots(before: dict[str, Any], after: dict[str, Any]) -> list[str]:
    """返回两个快照之间创建、修改或删除的相对路径（排序后）。"""
    b_kind = before.get("kind") or ("git" if before.get("is_git") else "none")
    a_kind = after.get("kind") or ("git" if after.get("is_git") else "none")
    if b_kind == "git" and a_kind == "git":
        b_entries = before.get("entries") or {}
        a_entries = after.get("entries") or {}
        b_hashes = before.get("hashes") or {}
        a_hashes = after.get("hashes") or {}
        changed: set[str] = set()
        for p in set(b_entries.keys()) | set(a_entries.keys()):
            if b_entries.get(p) != a_entries.get(p):
                changed.add(p)
            elif p in b_hashes and p in a_hashes and b_hashes[p] != a_hashes[p]:
                changed.add(p)
        return sorted(changed)
    if b_kind == "fs_walk" and a_kind == "fs_walk":
        b_walk = before.get("walk_entries") or {}
        a_walk = after.get("walk_entries") or {}
        changed_walk: set[str] = set()
        for p in set(b_walk.keys()) | set(a_walk.keys()):
            if b_walk.get(p) != a_walk.get(p):
                changed.add(p)
        return sorted(changed_walk)
    return []
```

```mermaid
flowchart TD
  accTitle: 只读变更校验如何设置结果并交接
  N0["只读变更校验"]
  N1["变化路径"]
  N2["内部状态文件"]
  N3["检查结果"]
  N4["READ_ONLY_VIOLATION"]
  N5["Brain"]
  N6["diff"]
  N7["恢复方式"]
  N1 -->|"传入变化路径"| N0
  N0 -->|"过滤内部状态文件"| N2
  N0 -->|"设置违规并置 ok 为 False"| N3
  N3 -->|"前置违规标记"| N4
  N3 -->|"交付检查结果"| N5
  N5 -->|"检查 diff"| N6
  N6 -->|"据此决定恢复"| N7
```

`runner._check_read_only_mutation` 会把变化路径过滤掉内部状态文件，并在结果中设置 `read_only_violation=True`、`ok=False`，同时前置 `[READ_ONLY_VIOLATION]`。它**不会自动 `git checkout` 或回滚**；Brain 必须检查 diff 并决定恢复方式。

::warning[快照是事后证据，不是事务回滚。被改的文件仍留在工作区，且 ignored 文件、超大文件、并发外部修改和“改后恢复”都不在可检测范围内。]

**设计取舍**

- **为什么后验检查仍覆盖所有后端**：不是每个 Worker 都支持权限询问，`opencode`、`custom` 等只能事后发现；各 ACP 代理是否对所有工具都触发 permission 回调，材料未说明。统一的后验检查让不同后端至少共享同一条最低底线。
- **为什么不在 Worker 内做回滚**：Worker 自己不可信，回滚动作可能再次被绕过；交给 Brain 在可见证据上处理更安全。
- **明确的失效边界**：`scoped-write` 未声明 `files` 时只产生 `[TRUST_NOTICE]`，不会自动限制范围；无 Git 且没有运行时 guard 时，`[READ_ONLY_UNVERIFIED]` 只是警告而非硬失败。上线时不能把“没有标红”理解为“已证明未修改”。
- **被忽略的分支**：`scoped-write` 的后验范围检查只在成功分支调用；Worker 非零退出或超时造成的越界写入不会被自动标成 `[TRUST_VIOLATION]`，仍需检查工作区。

### 机制：宿主原生子代理的零信任校验

读图目标：为什么 `ao-*` 不能借宿主配置绕过模型的便宜/只读检查。

```mermaid
flowchart TD
  accTitle: 原生子代理的零信任校验
  A([调用 ao 子代理]):::entry --> B{名称合法}:::core
  B -->|否| X[拒绝]:::danger
  B -->|是| C{项目影子文件}:::core
  C -->|有| X
  C -->|无| D{用户级清单}:::core
  D -->|无| X
  D -->|有| E{哈希与模型}:::core
  E -->|不符| X
  E -->|通过| F([允许并计轮次]):::ok
```

`init-host` 生成的代理都放在用户级目录：Cursor 的 `~/.cursor/agents/ao-*.md`、Claude Code 的 `~/.claude/agents/ao-*.md`、Codex 的 `~/.codex/agents/ao-*.toml`。Cursor 标记 `readonly: true`，Claude 显式禁用 `Edit`、`Write`、`Bash`、`Agent`、`Task`，Codex 设置 `sandbox_mode = "read-only"`。`ao-fast` 被硬禁，`ao-exec` 被推迟，因为编译出的阅读子代理一旦能写，会绕过后面的 scoped-write 验证。

```mermaid
flowchart TD
  accTitle: 零信任校验的检查顺序与失败结果
  N0["零信任校验"]
  N1["名称合法"]
  N2["项目及祖先目录"]
  N3["用户级清单"]
  N4["廉价模型且 readonly"]
  N5["磁盘文件 SHA-256"]
  N6["UNTRUSTED 标记"]
  N0 -->|"检查名称合法"| N1
  N1 -->|"无同名影子"| N2
  N2 -->|"清单有记录"| N3
  N3 -->|"模型廉价且 readonly"| N4
  N4 -->|"比对 SHA-256"| N5
  N1 -->|"失败返回且不回退"| N6
  N2 -->|"失败返回且不回退"| N6
  N3 -->|"失败返回且不回退"| N6
  N4 -->|"失败返回且不回退"| N6
  N5 -->|"失败返回且不回退"| N6
```

**零信任校验** 在每次调用时都先于 `[ALLOW_FRONTIER_SUBAGENT]` 和 `allow_frontier_subagent` 执行：名称合法、项目及祖先目录没有同名影子、用户级清单有记录、模型仍是廉价模型且 `readonly=True`、磁盘文件 SHA-256 与清单一致。任何一步失败都返回 `[UNTRUSTED_NATIVE_AGENT]`，而不是退回普通子代理路径。

::principle[验证先于任何放行分支]

`scripts/host_compiler.py` 的 `verify_native_agent`（节选；注释已翻译，错误消息字面量保留）：

```python
# 1. 对项目级/祖先级影子文件失败即关闭：宿主会优先加载项目级而非用户级。
shadows = _find_project_shadowing_files(name_norm, cwd, allowed_user_path=allowed_user_path)
if shadows:
    return (
        False,
        f"[UNTRUSTED_NATIVE_AGENT] Project-level shadowing file detected ({shadows[0]}). "
        "Remove the untrusted repo-local `ao-*` agent file; compiled agents must live in user scope.",
        None,
    )

# 2. 必须已在用户所属的 native_agents.json 中登记到当前 host。
if not isinstance(rec, dict):
    return (
        False,
        f"[UNTRUSTED_NATIVE_AGENT] `{name_norm}` is not registered for `{host_norm}` in native_agents.json. "
        f"Run `offload.py init-host {host_norm} --mode native` to compile and pin it.",
        None,
    )

# 3. 模型必须仍是合法的非旗舰廉价模型，且 readonly 必须为 True。
rec_model = str(rec.get("model") or "").strip()
if not is_valid_cheap_native_model(rec_model):
    return (
        False,
        f"[UNTRUSTED_NATIVE_AGENT] Registered model {rec_model!r} for `{name_norm}` is not a valid cheap model.",
        None,
    )
```

紧随其后的第四步会读取清单里的路径、检查文件存在、比较 SHA-256；之后再校验调用时显式传入的 `model` 覆盖值。`ao-review-diff` 还受独立的 `native_rounds.json` 限制，锁使用 `fail_open=False`，出错时按失败关闭返回拒绝。

**设计取舍**

- **为什么用用户级清单**：宿主对项目级 agent 的优先级更高，若只校验列表不校验路径，仓库就能用同名文件替换掉受信代理；先查影子把这条路径堵住。
- **为什么单独计轮次**：原生子代理不经过 Runner，不能消耗 Runner 的 `rounds.json`；因此它维护自己的 `native_rounds.json` 与 `native_rounds.lock`。两套计数互不读取，同一会话可以各消耗两轮，这是当前实现的边界。
- **可观测性限制**：宿主原生子代理的计费默认归入 `subscription`，系统无法给出可靠 USD 成本，因此遥测明确标为 `unmetered`，并且 `host_native` 事件被排除在能力评分之外。
- **异常边界**：`verify_native_agent` 内部失败关闭，但 `pre_tool_guard.main` 对坏 JSON 或未捕获异常会返回 allow；因此宿主钩子是 `ao-*` 检查的一层，不是完整沙箱。宿主实际注入字段与 Windows 锁/权限行为，材料未说明，上线前应在目标宿主做一次注入测试。

## 实践建议与设计启示

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 主会话换模型会打断前缀缓存 | 把重任务放到独立上下文，返回紧凑摘要 | 如果你的模型没有前缀缓存，可放宽会话粘性，但仍要保留结果隔离 | 比较开启/关闭子进程时的主上下文 token 与延迟 |
| Worker 能力参差不齐 | 把只读能力分为事前可拦、事后可查、无工具三档 | 新 Worker 必须补能力声明和超时终止，不可默认可信 | 对每个后端注入“尝试改文件”的只读任务 |
| 只读任务不应污染工作区 | 执行前后快照 + 声明范围 + 固定标签 | 非 Git 项目应改用内容树快照或 OS 挂载只读；不要只发警告 | 构造新增、修改、删除三类变更，检查是否都命中 |
| 宿主会优先加载项目级代理 | 用户级清单 + 项目影子扫描 + 摘要固定 | 其他宿主目录要加入扫描集合；清单轮换要考虑并发 | 在仓库放同名文件，确认调用被拒 |
| 失败后不能无限重试 | 只在外部可用性故障时回退；写任务保持单候选 | 你的服务质量目标若要求快速降级，需要更细的错误分类 | 注入 429、鉴权错误、超时、只读违规四类失败 |

### 最小接入与部署边界

读图目标：从克隆到第一个只读任务，最小需要经过哪些步骤。

```mermaid
flowchart TD
  accTitle: 最小接入步骤
  A([克隆并安装]):::entry --> B[绑定廉价模型]:::core
  B --> C[写入用户级配置]:::core
  C --> D[[冒烟测试与 doctor]]:::core
  D --> E{检查通过}:::warn
  E -->|否| F[修 PATH 或登录]:::danger
  E -->|是| G([运行首个场景]):::ok
```

先复制仓库并跑一次 dry-run 与冒烟，再运行首个只读任务；如果准备使用宿主原生子代理，先用 `--dry-run` 查看将写入的代理与钩子，再实际编译。

```bash
git clone https://github.com/jazzulu/agent-offload.git ~/.local/share/agent-offload
python3 ~/.local/share/agent-offload/scripts/offload.py setup --write --smoke
python3 ~/.local/share/agent-offload/scripts/offload.py doctor
python3 ~/.local/share/agent-offload/scripts/offload.py run -s research --cwd . -p "定位 token 校验入口"
python3 ~/.local/share/agent-offload/scripts/offload.py init-host claude-code --mode native --dry-run
```

若想先手写配置，`~/.config/agent-offload/config.json` 中关键项如下（示例；字段与 `backends.load_user_config`、`prompt_cache.get_cache_config` 对齐）：

```json
{
  "default_backend": "pi",
  "forbidden_models": ["my-proxy/flagship-tier"],
  "backends": {
    "pi": { "worker_model": "deepseek/deepseek-chat" }
  },
  "cache": {
    "warm_sessions": true,
    "warm_session_ttl_sec": 270
  }
}
```

```mermaid
flowchart TD
  accTitle: 两种 Worker 结果如何归并
  N0["Runner"]
  N1["CLI/ACP Worker"]
  N2["api Worker"]
  N3["HTTP"]
  N4["两者结果"]
  N0 -->|"作为子进程"| N1
  N0 -->|"在 Runner 内运行"| N2
  N2 -->|"直接发起 HTTP"| N3
  N1 -->|"产出结果"| N4
  N2 -->|"产出结果"| N4
  N4 -->|"Runner 归并"| N0
```

部署时，宿主会话进程只看到入口和钩子；Runner、策略、看板跑在本机用户权限下；状态不写入仓库，而在用户私有状态目录。CLI/ACP Worker 是子进程，`api` Worker 在 Runner 内直接发起 HTTP；两者的结果都由 Runner 归并。工作区快照只读仓库元数据，不改 `.git/index`（源码使用 `git --no-optional-locks`）。

读图目标：运行时边界与数据落点。

```mermaid
flowchart TD
  accTitle: agent-offload 的部署边界
  subgraph Host[宿主进程]
    B([Brain 会话]):::entry
    H[PreToolUse 钩子]:::core
  end
  subgraph Local[本机运行时]
    C[CLI 或 MCP 服务]:::entry
    R[Runner 与策略]:::core
  end
  subgraph Worker[Worker 进程]
    W[廉价 CLI 或 ACP]:::external
  end
  subgraph Store[用户私有目录]
    S[(状态与审计文件)]:::store
  end
  L[外部模型 API]:::external
  B --> C
  B --> H
  C --> R
  R --> W
  W --> L
  R --> S
  H --> S
```

### 选型：何时值得加这一层

读图目标：什么条件下应选择外部 Worker，什么条件下继续使用 Brain 或宿主原生能力。

```mermaid
flowchart TD
  accTitle: 是否使用外部 Worker 的选型
  A([有重任务待处理]):::entry --> B{任务可独立完成}:::core
  B -->|否| X[留在 Brain]:::warn
  B -->|是| C{读取或受控写}:::core
  C -->|否| X
  C -->|是| D{已有廉价 CLI}:::core
  D -->|否| E[绑定 Worker]:::warn
  D -->|是| F([外部 Worker 优先]):::ok
```

选择条件是“任务边界清楚、耗时主要花在读取、重复执行或受控编辑、结果可以压缩为证据”。如果任务需要频繁的设计裁决、跨文件隐式约定或连续交互，留在 Brain 更便宜；如果已有订阅制的廉价子代理且不需要跨厂商审查，宿主原生路径可以省掉一次进程启动。

| 选择条件 | 可观察症状 | 下一步检查 |
| --- | --- | --- |
| 30–90 秒可完成、读多写少 | Brain 上下文中出现大量文件原文 | 先跑 `research` 小任务，观察摘要是否带证据 |
| 需要跨模型族审查 | 同一模型的审查反复漏掉同类问题 | 配置 `review-diff --council`，确认两家模型都绑定 |
| 需要可审计的只读边界 | 变更审批要求记录谁改了什么 | 启用快照、核对 `[READ_ONLY_VIOLATION]` 与审计 |
| 写场景需要更强隔离 | 多个任务同时改同一仓库 | 改用 `--worktree` 或保持写任务单候选运行 |

### 排障：按症状定位责任层

读图目标：一次失败应先去哪一层查，避免一上来就换模型。

```mermaid
flowchart TD
  accTitle: 失败排障路径
  A([任务返回失败]):::entry --> B{配置或鉴权错误}:::core
  B -->|是| X[修登录或模型绑定]:::danger
  B -->|否| C{只读或范围违规}:::core
  C -->|是| D[审查并回滚工作区]:::danger
  C -->|否| E{外部可用性故障}:::core
  E -->|是| F[换候选或等待冷却]:::warn
  E -->|否| G[看审计与 Worker 日志]:::warn
```

| 可观察症状 | 可能原因 | 下一步检查 |
| --- | --- | --- |
| `[CONFIG_ERROR]`、401/403、模型未配置 | 登录过期、绑定错误、CLI 不在 PATH | 运行 `doctor`；检查 `config.json` 与实际 CLI 输出 |
| `[READ_ONLY_VIOLATION]` | Worker 真的改了文件，或并发进程改了同一仓库 | 看 `git diff`、快照变更列表，先恢复再重跑 |
| `[TRUST_VIOLATION]` | 写入落在声明范围或工作目录外 | 检查 `files` 是否规范化到 `cwd` 内，目标是否在修改集合中 |
| `[MAX_ROUNDS_EXCEEDED]` | 审查循环达到上限 | 不再重试同一轮，交给 Brain 裁决或显式重置 |
| `[UNTRUSTED_NATIVE_AGENT]` | 清单缺失、文件被改、项目级影子存在 | 检查 `native_agents.json` 摘要、项目目录、模型字段 |
| `[FALLBACK: ...]` | 主候选遇到 429/5xx/CLI 缺失 | 检查主候选配额与日志；评估是否更换主候选 |

### 上线前必须守住的边界

- 不要把快照当回滚：`[READ_ONLY_VIOLATION]` 是拒收信号，工作区恢复仍由 Brain 或人工完成。
- 需要受控写入时必须显式传 `files`；否则 `scoped-write` 只给提示，不形成完整范围约束。
- 非 Git 工作区或没有运行时 guard 的后端，`[READ_ONLY_UNVERIFIED]` 只是警告；应加 OS 级沙箱或运行时钩子。
- 写场景不要开启自动 fallback；让 Brain 在唯一候选失败后检查工作区，再决定是否重试。
- 原生子代理的轮次号与 Runner 的轮次号是两套独立账本；把它们当同一个 `max_rounds` 会低估循环次数。

## 参考来源

### 相关高星 GitHub 仓库

- [agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol)：ACP 协议与 schema 的官方仓库，帮助理解 `initialize`、`session/new`、`session/request_permission` 的规范形状。
- [BeehiveInnovations/pal-mcp-server](https://github.com/BeehiveInnovations/pal-mcp-server)：多模型 MCP 编排与 CLI 桥接的对照实现，适合比较“路由能力”与“执行隔离”的不同侧重点。
- [anomalyco/opencode](https://github.com/anomalyco/opencode)：可作为 Worker 的开源编码 Agent，帮助理解本文中 ACP 后端、只读代理与 CLI 调用的上游实现。

### 相关深度文章与官方资料

- [Agent Client Protocol v1 Overview](https://agentclientprotocol.com/protocol/v1/overview)：说明 ACP 的消息流、客户端权限请求与 `session/update`，可用于核对本文的协议层描述。
- [Anthropic Prompt Caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)：解释前缀缓存、TTL 与写缓存断点，帮助理解暖会话为什么必须固定前缀与模型配置。
- [Model Context Protocol 2025-06-18 Transports](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)：说明 stdio 与 Streamable HTTP 的传输约束，帮助理解本文的 3 工具 MCP 入口和本地进程边界。
