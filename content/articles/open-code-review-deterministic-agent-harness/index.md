---
slug: open-code-review-deterministic-agent-harness
title: Open Code Review 源码导读：确定性管线如何约束代码评审 Agent
summary: 从 ocr review 的真实调用链出发，拆解规则筛选、语义分组、组级工具循环、异步评论后处理与可恢复会话，解释 Open Code Review 如何把不确定的模型推理装进可预测的工程边界。
topics:
- ai-coding
- agent-orchestration
tags:
- coding-agent
- architecture
- cli
- state-machine
- agent
language: zh
status: published
access: free
published_at: 2026-12-23T11:07:03Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/alibaba/open-code-review
  references:
  - https://deepwiki.com/alibaba/open-code-review
  generated_at: 2026-12-23T14:13:11.359Z
---

## 核心结论

Open Code Review 把评审拆成有硬边界的流水线：**普通代码决定审什么、怎样分组、何时停止，模型只负责组内判断**。它从 `ocr review` 进入，经输入冻结、筛选、分组、工具循环和评论后处理，落成结构化结果与 JSONL。

```mermaid
flowchart TD
  accTitle: 冻结输入如何统一版本
  N0["冻结输入"]
  N1["模型"]
  N2["workspace 模式"]
  N3["commit/range 模式"]
  N4["快照或端点"]
  N5["diff"]
  N6["file_read"]
  N7["评论行号"]
  N0 -->|"冻结后调用"| N1
  N0 -->|"捕获"| N2
  N0 -->|"固定"| N3
  N1 -->|"查看"| N5
  N1 -->|"读取"| N6
  N1 -->|"评论定位"| N7
  N2 -->|"补丁和可读文件"| N4
  N3 -->|"新旧端点"| N4
  N4 -->|"同一版本"| N5
  N4 -->|"同一版本"| N6
  N4 -->|"同一版本"| N7
```

==先冻结输入，再调用模型==。workspace 模式会把补丁和可读文件捕获到同一份快照；commit/range 模式会固定新旧端点。diff、`file_read` 和评论行号因此都指向同一个版本，模型不会在运行途中“看见”另一个工作区。

```mermaid
flowchart TD
  accTitle: 评论回执为何不等于完成
  N0["工具回执"]
  N1["code_comment"]
  N2["worker pool"]
  N3["行号匹配"]
  N4["跨文件重定位"]
  N5["可选过滤"]
  N6["下一轮增量"]
  N1 -->|"先返回成功"| N0
  N1 -->|"任务入队"| N2
  N2 -->|"行号匹配"| N3
  N3 -->|"跨文件重定位"| N4
  N4 -->|"可选过滤"| N5
  N5 -->|"按组键排空后"| N6
```

==工具回执只表示任务入队，不表示评论已完成==。`code_comment` 在异步路径中先返回成功，再由 worker pool 做行号匹配、跨文件重定位和可选过滤；在计算下一轮增量、运行过滤、写覆盖清单之前，必须按组键排空对应 worker。

==恢复不是续跑，而是重建输入身份==。OCR 用父清单、diff 指纹、规则哈希和固定端点判断一个文件能否复用；任何关键身份不匹配，宁可拒绝整次恢复，也不把两套输入的结果拼在一起。

## 背景

通用编码 Agent 很适合“边探索边修改”，但代码评审有另一组约束：变更集大、上下文长、每条意见都要精确落在变更行上，失败的代价是漏评或误报。仓库 README 把痛点归为覆盖不完整、行号漂移和质量不稳定，并给出解法：**确定性工程（Deterministic Engineering）与 Agent 混合**。

OCR 不让模型少做事，而是把“必须稳定的部分”交给代码：文件筛选、规则匹配、分组完整性、预算、行号解析和恢复校验。模型在组内保留工具调用能力，用来读完整文件、搜索符号、查看其他变更文件，但跨组上下文不共享。

论文在 AACR-Bench 的 200 个真实 PR、10 种语言和 1,505 条专家标注上报告，OCR 相比所测通用编码 Agent 取得最高 2.17 倍 SEM-F1，并减少约 5 到 15 倍 token 消耗。本文把流水线行为视为**源码事实**，把基准数字视为**作者主张**，不当作独立复现结论。

## 深入分析

以下从系统全景、组件边界、运行链路和关键机制四个角度展开，示例始终沿用同一次 `main..feature` 评审。

## 系统全景

### 典型用例

`shop` 仓库的 `feature` 分支有 7 个变更文件：两组源码与测试配对、一个大改迁移文件、一个 `.env.production` 和一个 `vendor/lib.go`。开发者希望得到完整覆盖、行级评论和可审计记录，同时限制总 token 消耗。

| 维度 | 本例设定 |
| --- | --- |
| 入口 | `ocr review --from main --to feature --format json --max-tokens-budget 400000` |
| 评审对象 | 7 个变更文件，其中 5 个可评审，2 个应被排除 |
| 关键约束 | 工作区可能中途变化；单文件可能超出上下文；两组源码与测试需要联合推理；密钥与供应商目录不能进入模型 |
| 失败要求 | 单组失败不能拖垮其他组；预算耗尽仍保留已发现的问题；恢复必须与旧输入可核对 |
| 成功标准 | `coverage.selected` 与 preview 的可评审集合一致，评论行号可定位，`session_end` 带最终清单 |

### 组件图与职责

先看一次 diff 评审的主进程与外部边界，箭头表示依赖方向。

```mermaid
flowchart TD
    accTitle: 一次 diff 评审的组件与进程边界
    subgraph Host[本机 CLI 进程]
        CLI([ocr review]):::entry
        INPUT[输入与快照]:::core
        ORCH[编排与分组]:::core
        LOOP[工具调用循环]:::core
        COMMENT[评论后处理]:::async
        SESS[(会话与清单)]:::store
    end
    subgraph External[外部边界]
        GIT[Git 子进程]:::external
        LLM[模型服务]:::external
    end
    CLI --> INPUT
    INPUT --> GIT
    INPUT --> ORCH
    ORCH --> LOOP
    LOOP --> LLM
    LOOP --> COMMENT
    COMMENT --> SESS
    ORCH --> SESS
```

`CLI` 只负责装配与输出；`INPUT` 把 Git 变动冻结成 `[]model.Diff`，并保留不可评审项及原因；`ORCH` 负责分组、并发和预算；`LOOP` 在组内驱动模型与工具；`COMMENT` 把模型给出的代码片段锚定到行。`SESSION` 是唯一持久状态，所有异步结果最终都要在这里留下可核验检查点。

`LLM` 是 HTTP 边界，`Git` 是子进程边界。模型会波动，Git 输出会受 refs、浅克隆和子进程环境影响；OCR 用固定端点、快照、局部预算和失败分类把这些不确定性收进可控范围。可选 MCP 工具也是外部边界，但在 workspace 快照模式下会被禁用。

### 组件表

| 子系统 | 组件与源码入口 | 主要职责 | 调用方 | 输入到输出 | 状态归属 |
| --- | --- | --- | --- | --- | --- |
| 入口与输入 | `cmd/opencodereview/review_cmd.go` 的 `executeReviewContext` | 解析参数，加载规则与模板，解析模型端点，准备快照、工具和 Agent | Cobra 的 `reviewCmd` | `reviewOptions` 与配置 → `agent.Args` | CLI context、输出 writer |
| 入口与输入 | `internal/diff/snapshot.go` 的 `CaptureWorkspace`；`internal/agent/selection.go` 的 `selectFiles` | 冻结 workspace，生成 diff，执行静态筛选与大小门 | `executeReviewContext`、`Agent.Run` | 仓库与 refs → `[]model.Diff` 与 `fileDecision` | 快照临时目录、输入身份 |
| 评审执行 | `internal/agent/grouping.go` 的 `groupDiffs`；`agent.go` 的 `dispatchSubtasks` | 语义分组、并发扇出、预算前置检查 | `Agent.Run` | 选中 diff → `[]FileGroup` → 评论 | 分组结果、coverage、warnings |
| 评审执行 | `internal/llmloop/loop.go` 的 `runMainTask`；`internal/reviewtask/task.go` 的 `RunMainTask` | 组内 ReAct 循环、压缩、收束轮 | `executeGroupSubtask` | messages 与 tools → `task_done` 或停止原因 | 组内消息、usage、压缩任务 |
| 评审执行 | `internal/reviewtask/tools.go` 的 `executeToolCall`；`pool.go` 的 `CommentWorkerPool`；`internal/diff/resolver.go` | 评论定位、异步后处理、独立过滤 | 工具循环、Agent | `code_comment` → 已定位评论与错误 | `CommentCollector`、worker key |
| 状态与恢复 | `internal/session/history.go` 的 `Finalize`；`manifest.go` 的 `ManifestBuilder`；`resume_identity.go` 的 `ValidateResume` | JSONL 事件、运行清单、恢复准入 | Agent、CLI | 事件与检查点 → `session_end` 与清单 | 本地 JSONL、清单索引 |
| 旁路 | `internal/scan/agent.go` 的 `Run`；`internal/scan/batch.go` 的 `groupBatches` | 全文件扫描、分批、去重、摘要 | `scan_cmd` | 文件与路径 → 评论 | scan items、检查点 |
| 旁路 | `internal/viewer/server.go` 的 `newMux`；`hostguard.go`；`cmd/opencodereview/delegate_cmd.go` | 只读渲染会话，输出委托预览 | 浏览器、宿主 Agent | JSONL 或参数 → HTML 或 JSON | 只读，不写评审状态 |

### 旁路与进程边界

主评审之外还有三条旁路：`ocr scan` 共享工具循环，但输入从 diff 换成完整文件；`ocr viewer` 只读 JSONL；`ocr delegate preview/rule` 只输出筛选与规则，不调用 OCR 的模型。

```mermaid
flowchart TD
    accTitle: 扫描 查看器 与宿主适配的进程边界
    subgraph Local[本机]
        REVIEW([ocr review]):::entry
        SCAN([ocr scan]):::entry
        VIEW[只读查看器]:::core
        SESS[(JSONL 会话)]:::store
    end
    subgraph Host[宿主进程]
        AGENT[宿主编码代理]:::external
        DELEGATE[[delegate 预览]]:::core
    end
    GIT[Git 只读]:::external
    REVIEW --> SESS
    SCAN --> SESS
    VIEW -->|读取| SESS
    AGENT --> DELEGATE
    DELEGATE --> GIT
```

`review`、`scan` 和 `viewer` 都是独立 CLI 命令，不是常驻服务。`scan` 不生成 v1 run manifest，`viewer` 只注册 GET 路由；`delegate` 只返回文件清单与规则，真正的模型推理发生在宿主 Agent 进程里。因此，**宿主 Agent 的权限与成本不属于 OCR 的保证范围**。

### 为什么这样切分

| 如果把边界合并 | 会发生什么 | 当前划分换来的约束 |
| --- | --- | --- |
| 让模型同时决定“审哪些文件” | 覆盖范围随模型波动，被排除的文件没有稳定原因 | 选择纯函数化，preview 与正式运行共用 `selectFiles` |
| 让工具循环直接写最终评论 | 回执与完成态混淆，过滤和清单可能漏掉后台结果 | 评论收集与过滤分离，按组键排空后再确认 |
| 让 scan 复用 diff review 的模板与输入 | 全文件扫描被迫伪造 diff，模板和预算互相污染 | `ScanTemplate` 与 `Template` 分离，只复用 `reviewtask.Runner` |
| 让 viewer 和 review 共享写接口 | 只读审计面变成写入面，Host 防护失去意义 | viewer 只读 JSONL，路由表只有 GET |

系统设计可以概括为：**每层只对一种不确定性负责**。输入层对版本漂移负责，编排层对覆盖与并发负责，循环层对上下文和预算负责，评论层对位置负责，会话层对可恢复性负责。合并其中任意两层，都会让一种失败伪装成另一种失败。

### 设计与实践：系统全景

```mermaid
flowchart TD
  accTitle: 各层如何承担不确定性
  N0["不可信输入"]
  N1["冻结输入"]
  N2["并发"]
  N3["预算"]
  N4["失败隔离"]
  N0 -->|"先冻结"| N1
  N1 -->|"显式建模"| N2
  N1 -->|"显式建模"| N3
  N1 -->|"显式建模"| N4
```

核心设计是让每层只承担一种不确定性；可迁移实践是先冻结不可信输入，再把并发、预算与失败隔离显式建模。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 多文件、需要覆盖证据、要控制模型成本 | 组件与状态较多，单文件任务显得重 | 单次 LLM 调用 | 输入冻结、组级停止条件、评论确认前排空 | 含密钥、供应商目录、测试配对和超大文件的变更集，验证 preview 与 `coverage.selected` 一致 |

## 核心组件逐一拆解

### 接口与类型边界

先看核心类型如何组合，图中 `ReviewRunner` 对应 `reviewtask.Runner`，`LoopRunner` 对应 `llmloop.Runner`。

```mermaid
classDiagram
    accTitle: 评审核心类型如何组合与依赖
    class Agent {
        -Args args
        -SessionHistory session
        -ReviewRunner runner
        +Run(ctx)
    }
    class ReviewRunner {
        +RunMainTask(ctx)
        +CollectPendingComments()
    }
    class LoopRunner {
        +runMainTask(ctx)
        +runCompression(ctx)
    }
    class LLMClient {
        <<interface>>
        +CompletionsWithCtx(ctx)
    }
    class ToolRegistry {
        +Get(name)
        +Freeze()
    }
    class SessionHistory {
        +Manifest()
        +Finalize()
    }
    class Diff {
        +OldPath
        +NewPath
        +IsDeleted
    }
    class WorkspaceSnapshot {
        +Diffs()
        +LoadSelectedContent(ctx)
    }
    Agent *-- ReviewRunner
    ReviewRunner *-- LoopRunner
    ReviewRunner ..> LLMClient
    LoopRunner ..> LLMClient
    ReviewRunner ..> ToolRegistry
    ReviewRunner ..> SessionHistory
    Agent ..> WorkspaceSnapshot
    WorkspaceSnapshot ..> Diff
```

`Agent` 对 `ReviewRunner` 是生命周期绑定；`ReviewRunner` 通过内嵌获得 `llmloop.Runner` 的循环能力；两个 Runner 都只依赖 `llm.LLMClient` 接口，具体 provider 协议与响应解析被挡在循环之外。`ToolRegistry` 是可注入依赖，CLI 可在冻结前追加 MCP 工具。

| 约束 | 由类型保证 | 由运行时检查 |
| --- | --- | --- |
| 模型调用协议统一 | `LLMClient` 只有一个入口 | 响应是否完整、finish reason 是否合法由 client 和 loop 检查 |
| 工具名不可重复且不可变 | `Registry` 只在 `Freeze` 前注册 | 未知工具不 panic，而是返回 `NotAvailableMsg` |
| workspace 必须基于快照 | 无专门类型强制 | `Agent.loadDiffs` 在 workspace 缺少快照时报错 |
| 评论提交与完成分离 | `CommentWorkerPool` 暴露 `SubmitFor` 与 `AwaitKey` | 调用方是否在正确时点等待，靠流程与测试约束 |

类型边界解决“依赖能否传进来”，运行期约束解决“它此刻是否可安全使用”。例如 `WorkspaceSnapshot` 指针为空可以编译通过，但 workspace 模式会在 `loadDiffs` 中拒绝继续；同一个 `Agent` 因此可以同时服务 commit/range 模式。

节选自 `internal/llm/client.go` 的 `LLMClient`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/llm/client.go，LLMClient。
type LLMClient interface {
    // 循环只需提交统一请求；provider 协议与响应解析在适配器内部处理。
    CompletionsWithCtx(ctx context.Context, req ChatRequest) (*ChatResponse, error)
}
```

#### 设计与实践：接口与类型边界

核心设计是让循环依赖接口而非具体 provider，并把工具与快照作为注入依赖。可迁移实践是只把易变外部系统放在接口后，把跨模块不变量留给运行时校验。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 需要同时支持多 provider、多输入模式与可替换工具 | 接口与构造参数多，假对象需要维护 | 单 provider、单模式直接调用 | 依赖显式注入、工具冻结、workspace 缺快照即停 | `WorkspaceSnapshot` 为 nil 的 workspace review 必须在加载输入时报错 |

### 子系统一：入口与输入

#### 命令装配：把策略变成依赖

先看一次 review 如何从参数变成可执行依赖。

```mermaid
flowchart TD
    accTitle: CLI 如何把选项装配成一次评审
    A([review 参数]):::entry --> B[加载规则模板]:::core
    B --> C{预览模式}:::core
    C -->|是| D[输出筛选结果]:::ok
    C -->|否| E[解析端点与工具]:::core
    E --> F[准备快照与 SDK]:::core
    F --> G([启动 Agent]):::entry
```

`executeReviewContext` 是 CLI 的组合根：它读取配置和规则，解析模型端点，准备代码工具、快照和 MCP 客户端，再把依赖注入 `agent.New`。`--preview` 在构造 session 与 Agent 之前返回，因此不会留下空会话；正式运行则先校验恢复身份，再创建或复用会话。

三种输入模式共用装配链，但冻结方式不同：

| 模式 | 触发条件 | 冻结对象 | 失败行为 |
| --- | --- | --- | --- |
| workspace | 无 `--from`、`--to`、`--commit` | 工作区快照与固定旧侧 HEAD | 快照失败即停止，不回退实时读取 |
| commit | `--commit <sha>` | 提交与其父提交端点 | 端点无法解析即失败 |
| range | `--from <a> --to <b>` | `merge-base(a, b)` 与目标端点 | 端点或 merge-base 不可解析即失败 |

节选自 `cmd/opencodereview/review_cmd.go` 的 `executeReviewContext`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：cmd/opencodereview/review_cmd.go，executeReviewContext。
tools := buildToolRegistryWithCodeAccess(rt.Collector, codeTools.reader, codeTools.access)

var mcpClients []*mcp.Client
if snapshot == nil {
    // MCP 读取无法固定到快照版本，因此有快照时宁可不启动。
    mcpClients = initMCPClients(ctx, rt.AppCfg, tools, cc.RepoDir, Version)
} else if rt.AppCfg != nil && len(rt.AppCfg.MCPServers) != 0 {
    fmt.Fprintln(os.Stderr, "[ocr] MCP tools are unavailable for workspace snapshots: their reads cannot be pinned to the captured revision.")
}

mcpToolDefs := mcp.CollectToolDefs(mcpClients, tools)
planToolDefs = append(planToolDefs, mcpToolDefs...)
mainToolDefs = append(mainToolDefs, mcpToolDefs...)

ag := agent.New(agent.Args{
    // 其余字段略；关键是依赖由 CLI 注入，而不是 Agent 自行发现。
    Tools:             tools,
    LLMClient:         rt.Client,
    CommentCollector:  rt.Collector,
    CommentWorkerPool: agent.NewCommentWorkerPool(opts.concurrency),
    WorkspaceSnapshot: snapshot,
    MaxTokensBudget:   int64(opts.maxTokensBudget),
})
```

这段代码守住两个边界：工具集合在 `Agent.Run` 前冻结，循环内不能偷偷注册新工具；workspace snapshot 与 MCP 互斥。后者不是实现偷懒，而是外部 MCP server 无法保证读取同一份快照，任何“看起来一致”的结果都可能是实时工作区造成的。

#### 设计与实践：命令装配

```mermaid
flowchart TD
  accTitle: 策略装配如何进入执行
  N0["调用方"]
  N1["模型客户端"]
  N2["工具"]
  N3["预算"]
  N4["策略装配"]
  N5["预览或配置"]
  N6["Agent"]
  N0 -->|"显式注入"| N1
  N0 -->|"显式注入"| N2
  N0 -->|"显式注入"| N3
  N0 -->|"检查"| N5
  N1 -->|"装配"| N4
  N2 -->|"装配"| N4
  N3 -->|"装配"| N4
  N5 -->|"完整则装配"| N4
  N5 -->|"缺失提前返回"| N6
  N4 -->|"冻结后进入"| N6
```

核心设计是把策略装配与执行分开，依赖在进入 `Agent` 前冻结。可迁移实践是让调用方显式注入模型客户端、工具和预算，并在预览或配置缺失时提前返回。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 多入口、多 provider、多 review 模式共享执行器 | 装配依赖多，测试要注入大量假对象 | 单模式直接构造 Agent | 依赖显式注入、preview 不建会话、端点缺失即停 | workspace 配置 MCP 后，stderr 应提示禁用且工具列表不含 MCP |

#### 输入与快照：先冻结评审对象

先看 workspace 评审在启动阶段如何把补丁与文件内容固定到同一份快照。

```mermaid
sequenceDiagram
    accTitle: 工作区评审如何在启动时冻结输入
    box 本机
        participant C as CLI
        participant S as 快照捕获
        participant G as Git
        participant T as 临时目录
    end
    C->>S: 工作区评审
    S->>G: 解析基线并列出文件
    G-->>S: 已跟踪树与未跟踪项
    S->>T: 写入快照树
    S->>G: 用快照生成补丁
    G-->>S: 固定 diff
    S-->>C: 快照与 diff
    C->>C: 后续读取都走快照
```

快照目录建在系统临时目录，且代码显式检查它不能位于仓库内部，避免临时对象污染被评审工作区。捕获成功后，`Agent.loadDiffs` 直接使用 `snapshot.Diffs()`，`file_read`、`file_find`、`code_search` 都走同一份快照存储。

`selectFiles` 是纯选择函数：先处理二进制、密钥路径、用户 exclude、用户 include、扩展名白名单和默认路径，再处理删除文件与单文件 diff 大小门。include 可以越过扩展名和默认测试路径，但**不能越过密钥路径和 provider 根目录排除**。

节选自 `internal/agent/selection.go` 的 `staticExclusion`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/agent/selection.go，staticExclusion。
func (a *Agent) staticExclusion(d model.Diff) ExcludeReason {
    if d.IsBinary {
        return ExcludeBinary
    }
    path := effectivePath(d)
    f := a.args.FileFilter
    // 密钥路径优先于用户 include，任何 glob 都不能把它带回。
    if allowedext.IsSecretPath(d.OldPath) || allowedext.IsSecretPath(d.NewPath) {
        return ExcludeSecret
    }
    if f != nil && f.IsUserExcluded(path) {
        return ExcludeUserRule
    }
    if f != nil && f.HasInclude() && f.IsUserIncluded(path) {
        return ExcludeNone
    }
    ext := a.extFromPath(path)
    if ext != "" && !allowedext.IsAllowedExt(ext) {
        return ExcludeExtension
    }
    if allowedext.IsExcludedPath(path) {
        return ExcludeDefaultPath
    }
    return ExcludeNone
}
```

节选自 `internal/diff/snapshot.go` 的 `captureWorkspace`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/diff/snapshot.go，captureWorkspace。
if _, err := NewWorkspaceProviderWithBase(repo, base, runner).ResolveWorkspaceComparison(ctx); err != nil {
    return nil, err
}
reader, err := runner.ForAnalysis(ctx, repo)
if err != nil {
    return nil, err
}
reader = reader.WithoutLazyFetch()
parent, err := pathutil.CanonicalPath(os.TempDir())
if err != nil {
    return nil, err
}
root, err := pathutil.CanonicalPath(repo)
if err != nil {
    return nil, err
}
// 临时目录落在仓库内时，快照可能反过来污染工作区。
if pathutil.WithinBase(root, parent) {
    return nil, fmt.Errorf("%w: temporary directory is inside the workspace", ErrWorkspaceSnapshot)
}
directory, err := os.MkdirTemp(parent, "ocr-workspace-*")
if err != nil {
    return nil, err
}
snapshot := &WorkspaceSnapshot{Base: base, directory: directory, liveParent: liveParent}
snapshot.Runner, err = reader.WithSnapshotStorage(ctx, directory)
```

#### 设计与实践：输入与快照

核心设计是让补丁、代码读取和行号解析共享一份冻结输入。可迁移实践是把“审什么”做成纯函数，并让排除原因成为可审计输出。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 评审期间工作区会继续被编辑 | 启动时复制文件，超大未跟踪文件可能被省略 | commit/range 直接固定 Git 端点 | 补丁、源码工具和行号解析共享同一输入 | 快照返回后修改工作区，再定位评论，结果仍基于旧快照 |

#### 设计与实践：入口与输入子系统

核心设计是让 CLI 只装配、输入层只冻结，使被审对象与清单分母同源。可迁移实践是 preview 与正式运行复用同一套纯筛选函数，并用启动成本换运行期稳定。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 需要 preview、正式运行和工具读取结果一致 | 快照与配置解析增加启动延迟 | 只支持 commit/range | 选择函数纯化、输入冻结、排除原因可回放 | 给密钥路径加 include 仍被排除，preview 与最终清单一致 |

### 子系统二：评审执行

#### 编排与分组：把大变更拆成可并行的推理单元

先看分组判定的数据结构与校验职责。

```mermaid
classDiagram
    accTitle: 分组判定的数据结构
    class Agent
    class FileGroup {
        +Label string
        +Diffs []Diff
    }
    class groupingAnalysis {
        +validate(groups)
        +split(ids)
    }
    class affinityEdge {
        +score int
        +reason string
    }
    class ReviewRunner
    class groupDiffsResult {
        +groups []FileGroup
        +usage *UsageInfo
    }
    Agent ..> groupingAnalysis
    Agent ..> ReviewRunner
    groupingAnalysis ..> affinityEdge
    groupingAnalysis ..> FileGroup
    groupDiffsResult *-- FileGroup
    Agent ..> groupDiffsResult
```

`Agent.dispatchSubtasks` 先注册并封存 coverage 分母，再应用 resume 复用，然后对未删除文件调用 `groupDiffs`。分组让一个组内的文件共享同一份组级任务上下文，同时让组与组之间可以并发、可以各自失败。

默认规模策略由模板阈值控制：

| 待评审文件数 | 本地判断 | 是否请求模型 | 结果 |
| --- | --- | --- | --- |
| 1 | 单文件直接派发 | 否 | 1 组 |
| 2 到 3 | 变更总量小于 200 行时尝试合并 | 否 | 合并或按关系分组 |
| 4 及以上 | 能确定独立分组时保留本地方案 | 仅在不确定时最多一次 | 模型提案或本地方案 |
| 任意规模 | 模型失败、返回不合法或超预算 | 否 | 每文件一组或拆分的本地方案 |

节选自 `internal/agent/grouping.go` 的 `groupDiffs`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/agent/grouping.go，groupDiffs。
analysis := analyzeGrouping(ctx, diffs, tokenLimit)
if analysis == nil || ctx.Err() != nil {
    return groupDiffsResult{groups: toSingleFileGroups(diffs)}
}
local, certain := analysis.localGroups(tpl, totalChanged)
ask := !certain && client != nil && tpl.GroupingTask != nil && len(tpl.GroupingTask.Messages) > 0
if ask {
    groups, usage, err := callGroupingLLM(ctx, diffs, client, modelName, tpl, tokenLimit, sessOpts, analysis.hints())
    if err != nil {
        // 模型只做增强；调用失败仍保留本地分组。
        groups = local
    }
    return groupDiffsResult{groups: analysis.validate(groups), usage: usage}
}
groups := analysis.validate(local)
return groupDiffsResult{groups: groups}
```

节选自 `internal/agent/grouping_plan.go` 的 `validate`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/agent/grouping_plan.go，validate。
for _, group := range groups {
    var tokens int
    for _, id := range group.Indices {
        if id < 0 || id >= len(seen) || seen[id] {
            return toSingleFileGroups(a.files)
        }
        seen[id] = true
        tokens += a.profiles[id].tokens
    }
    slices.Sort(group.Indices)
    parts := [][]int{group.Indices}
    if len(group.Indices) > 1 && (!fitsGroup(len(group.Indices), tokens, a.limit) || !a.renderFits(group.Indices)) {
        if scratch == nil {
            scratch = make(partition, len(a.files))
        }
        parts = a.split(group.Indices, scratch)
    }
    for _, ids := range parts {
        if len(ids) == 0 {
            continue
        }
        g := &byFirst[ids[0]]
        g.Label = group.Label
        for _, id := range ids {
            g.Diffs = append(g.Diffs, a.files[id])
        }
    }
}
if slices.Contains(seen, false) {
    return toSingleFileGroups(a.files)
}
```

`dispatchSubtasks` 用信号量限制并发，每组独立超时；组 panic 会被 recover 并记入失败覆盖。派发前检查聚合预算，超限就停止调度并记录 pending failure cause，让终态仍由 coverage 派生；`validate` 负责组大小与 prompt 预算的硬限制。

#### 设计与实践：编排与分组

核心设计是代码保证分组完整性与硬上限，模型只做可选增强。可迁移实践是让模型输出成为提案，必须经过覆盖校验与确定性降级。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 多文件但有局部语义关联 | 组间不共享任务上下文，跨组发现只能靠提示词约束 | 小仓库每文件一组 | 每文件恰好一组、组大小与 prompt 预算可验证、模型失败可降级 | 11 个互不相关文件被模型放进一组时，应拆成至少两组且全部覆盖 |

#### 工具循环：组内 ReAct 与预算收束

先看循环依赖的任务契约与收束策略。

```mermaid
classDiagram
    accTitle: 工具循环的任务契约
    class LoopRunner {
        -Deps deps
        -Task task
        +runMainTask(ctx)
    }
    class Deps {
        +LLMClient LLMClient
        +Session SessionHistory
        +MaxTokensBudget int64
    }
    class Task {
        +ToolDefs []ToolDef
        +ExecuteTool ToolExecutor
        +MaxRounds int
        +MaxContextTokens int
        +Grace GracePolicy
        +Compression CompressionPolicy
    }
    class GracePolicy {
        +Tools []ToolDef
        +Messages []Message
        +ReportErrors bool
    }
    class CompressionPolicy {
        +Messages []MessageTemplate
        +SummaryTemplate string
    }
    class ToolOutcome {
        +Content string
        +Action ToolAction
    }
    LoopRunner *-- Deps
    LoopRunner *-- Task
    Task *-- GracePolicy
    Task *-- CompressionPolicy
    Task ..> ToolOutcome
```

`reviewtask.Runner` 把模板、工具、评论收集器和 session 组装成 `llmloop.Task`。循环只懂消息与工具调用，不懂代码评审；review 专属语义都在 `ExecuteTool` 回调中。每轮先写 `llm_request`，再调用 `CompletionsWithCtx`；工具结果成为下一轮消息，`task_done` 的 `DONE` 映射为 `Complete`，`FAILED` 映射为 `Fail`。

停止条件不是“模型说了话”，而是以下可观测事件：

| 停止原因 | 触发条件 | 后续处理 | 覆盖含义 |
| --- | --- | --- | --- |
| `task_done` | 工具返回 `Complete` | 结束本组对话 | 完成 |
| 轮次耗尽 | `MaxRounds` 用尽 | 进入收束轮 | 声明预算 |
| 聚合预算 | token 用量超过 `MaxTokensBudget` | 进入收束轮 | 声明预算 |
| 空轮 | 连续 3 轮无有效工具结果 | 直接停止 | 不可分类失败 |
| 压缩失败 | 同步压缩仍无法降到阈值以下 | 直接停止 | 不可分类失败 |
| 取消或超时 | group context 结束 | 返回错误 | 操作失败 |

节选自 `internal/llmloop/loop.go` 的 `runMainTask`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/llmloop/loop.go，runMainTask。
for _, call := range calls {
    cp := r.executeTool(ctx, request.Tools, taskKey, call, rec, thinking)
    if cp.Action == Fail {
        return false, StopNone, fmt.Errorf("task failed: %s", cp.Content)
    } else if cp.Action == Complete {
        results = append(results, ToolCallResult{ToolCallID: call.ID, Name: call.Function.Name, Result: cp.Content})
        taskCompleted = true
    } else if cp.Content != "" {
        results = append(results, ToolCallResult{ToolCallID: call.ID, Name: call.Function.Name, Result: cp.Content})
        hasValidResult = true
    } else {
        results = append(results, ToolCallResult{ToolCallID: call.ID, Name: call.Function.Name, Result: "Error: Tool execution returned no result."})
    }
}
// 只有显式 Complete 才算完成，纯文本回复不能结束评审。
if taskCompleted {
    return true, StopNone, nil
}
```

预算耗尽后，`runGraceRound` 只开放 `code_comment` 与 `task_done`，让模型提交已发现的问题；即使收束轮完成，也会记录 `review_limit_reached`。节选自 `internal/reviewtask/task.go` 的 `graceRoundToolDefs`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/reviewtask/task.go，graceRoundToolDefs。
func graceRoundToolDefs(defs []llm.ToolDef) []llm.ToolDef {
    out := make([]llm.ToolDef, 0, 2)
    for _, d := range defs {
        if d.Function.Name == "code_comment" || d.Function.Name == "task_done" {
            out = append(out, d)
        }
    }
    return out
}
```

#### 设计与实践：工具循环

核心设计是把完成定义为显式结构化信号，并为预算耗尽保留受控收束。可迁移实践是给长任务设置可枚举停止原因，而不是把“不再调用工具”当成完成。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 组内需要多次读文件、搜索符号、再提交结构化评论 | 长对话重复发送历史，预算与压缩成为必须 | 单次无工具调用，适合极小 diff | 完成只能由结构化结束信号解释、收束轮不能引入新工具、预算超限留警告 | 假模型连续返回纯文本，三轮后停止且清单不能记为 complete |

#### 评论后处理：先回执，再落位

先看评论从工具回执到真正写入收集器之间的类型关系。

```mermaid
classDiagram
    accTitle: 评论收集与异步后处理的类型关系
    class ReviewRunner
    class CommentWorkerPool {
        +SubmitFor(key, f)
        +AwaitKey(key)
        +Await()
    }
    class CommentCollector {
        +Add(cm)
        +CommentsForPath(path)
        +RemoveByPathAndIndices(path, idx)
    }
    class SessionHistory
    class LlmComment {
        +Path string
        +ExistingCode string
        +StartLine int
        +EndLine int
    }
    class ResolveComment {
        <<function>>
        +ResolveComment(cm, diff)
    }
    ReviewRunner ..> CommentWorkerPool
    ReviewRunner ..> CommentCollector
    CommentWorkerPool ..> CommentCollector
    ReviewRunner ..> SessionHistory
    CommentCollector *-- LlmComment
    ReviewRunner ..> ResolveComment
```

`code_comment` 的输入是模型给出的 `existing_code`，不是行号。`reviewtask.executeToolCall` 解析参数后把评论交给 worker 或同步处理；定位由 `diff.ResolveComment` 完成：先匹配 diff hunk 的新侧，再尝试去空行后的新侧，再尝试旧侧，最后扫描完整文件内容。

异步路径省掉主循环等待，但回执与确认之间存在时间差。匹配失败时评论以零行号写入 collector；worker 出错只贡献零条评论，不会变成工具失败。

节选自 `internal/reviewtask/tools.go` 的 `executeToolCall`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/reviewtask/tools.go，executeToolCall。
if r.deps.CommentWorkerPool != nil {
    if rec != nil {
        rec.AddToolResult(t.Name(), call.Function.Arguments, "(async)")
    }
    pool := r.deps.CommentWorkerPool
    // 上下文取消不应截断已受理评论；最终由按组 AwaitKey 负责排空。
    asyncCtx := context.WithoutCancel(ctx)
    pool.SubmitFor(taskKey, func() ([]model.LlmComment, error) {
        resolveAndCollect(asyncCtx)
        return []model.LlmComment{}, nil
    })
    telemetry.RecordToolCall(asyncCtx, t.Name(), time.Since(startTime), true)
    r.resetToolFailureStreak(taskKey, t.Name())
    return tool.Of(tool.CommentSucceed)
}
```

#### 设计与实践：评论后处理

核心设计是回执、定位与确认三段分离，按组键形成排空栅栏。可迁移实践是让异步副作用有明确归属和等待点，避免调用方把“已受理”误读为“已提交”。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 评论定位可能调用额外 LLM 或扫描完整文件，希望不阻塞主循环 | 每组键要维护 WaitGroup，同键提交与等待不能并发 | 小任务同步定位 | 回执不是完成、组轮结束排空、最终输出前全局排空 | worker 延迟 200ms，`task_done` 后、`AwaitKey` 前 collector 无新评论，排空后出现 |

#### 设计与实践：评审执行子系统

核心设计是让编排、循环、评论各自承担分组、结束与定位责任。可迁移实践是把失败隔离和排空栅栏显式化，而不是依赖调用顺序。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 多文件评审要兼顾覆盖率、成本与定位精度 | 状态多，异步一致性需要显式栅栏 | 单组同步评审 | 分组完整、完成信号唯一、评论确认前排空 | 构造慢 worker 与超预算组，验证结果不丢失也不重复 |

### 子系统三：状态与恢复

#### 会话与清单：把覆盖范围写成可验证事实

先看会话日志、检查点与运行清单之间的实体关系。

```mermaid
erDiagram
    accTitle: 运行清单与检查点的核心实体
    SESSION_HISTORY ||--o{ FILE_SESSION : contains
    FILE_SESSION ||--o{ TASK_RECORD : records
    SESSION_HISTORY ||--o| RUN_MANIFEST : embeds
    RUN_MANIFEST ||--o{ COVERAGE_ITEM : selects
    RUN_MANIFEST ||--o{ EXCLUDED_ITEM : excludes
    SESSION_HISTORY {
        string session_id PK
        string repo_dir
        string review_mode
    }
    FILE_SESSION {
        string file_path PK
    }
    TASK_RECORD {
        string type
        int request_no
        string error
    }
    RUN_MANIFEST {
        string run_id PK
        string schema_version
        string terminal_state
    }
    COVERAGE_ITEM {
        string item_id PK
        string path
        string fingerprint
        string classification
    }
    EXCLUDED_ITEM {
        string item_id PK
        string path
        string exclude_reason
    }
```

`SessionHistory` 是内存入口，底层是 append-only JSONL；`RunManifest` 是运行结束时的不可变覆盖快照。事件日志用于回放和 viewer，manifest 用于判断一次运行完成了哪些文件、哪些被排除、哪些失败。`ManifestBuilder` 有两个不可逆边界：`SealSelected` 之后不能再扩分母，`Finalize` 之后整个 builder 冻结。

每个 `CoverageItem` 的 `item_id` 由操作、输入模式和规范化路径派生，`fingerprint` 才包含 diff 内容；同一逻辑文件在恢复链上保持稳定身份，内容变化则通过指纹暴露。终态由 coverage 与 run-level failure 共同决定：

| 终态 | 条件 | 对使用者的含义 |
| --- | --- | --- |
| `complete` | 没有 run failure，且没有 failed 项 | 所有选中项都有完成或复用结果 |
| `partial` | 部分项 failed，且不是全部失败 | 结果可用但不完整，运营失败需关注 |
| `failed` | 有 run failure，或全部选中项 failed | 不能把这次运行当成可信评审 |
| `skipped` | 选中集合为空 | 没有可评审输入，不算运行失败 |

节选自 `internal/session/history.go` 的 `Finalize`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/session/history.go，Finalize。
sh.finalizeOnce.Do(func() {
    sh.mu.Lock()
    sh.EndTime = time.Now()
    p := sh.persist
    manifest := sh.finalManifest
    retryReport := sh.finalRetryReport
    duration := sh.EndTime.Sub(sh.StartTime)
    filesReviewed := make([]string, 0, len(sh.FileSessions))
    if manifest != nil && manifest.SchemaVersion == ManifestSchemaVersion {
        for _, item := range manifest.Coverage.Selected {
            filesReviewed = append(filesReviewed, item.Path)
        }
    } else {
        for fp := range sh.FileSessions {
            filesReviewed = append(filesReviewed, fp)
        }
    }
    failures := atomic.LoadInt64(&sh.llmFailures)
    sh.mu.Unlock()
    if sh.persistInitErr != nil {
        sh.finalizeErr = sh.persistInitErr
        return
    }
    // 文件 I/O 在锁外执行，sync.Once 缓存唯一一次写入结果。
    if p != nil {
        sh.finalizeErr = p.WriteSessionEnd(duration, filesReviewed, failures, manifest, retryReport)
    }
})
return sh.finalizeErr
```

节选自 `internal/session/manifest.go` 的 `computeTerminal`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/session/manifest.go，computeTerminal。
func computeTerminal(cov Coverage, rf *RunFailure) TerminalState {
    if rf != nil {
        return StateFailed
    }
    selected := len(cov.Selected)
    if selected == 0 {
        return StateSkipped
    }
    failed := len(cov.Failed)
    switch {
    case failed == 0:
        return StateComplete
    case failed == selected:
        return StateFailed
    default:
        return StatePartial
    }
}
```

`Finalize` 的幂等性很重要：正常结束、跳过、全失败、输入加载失败都可能走到同一个出口，若每次调用都重写 `session_end`，JSONL 尾部会出现互相矛盾的最终态。`sync.Once` 把“只写一次”变成结构约束，而不是调用方自律。

#### 设计与实践：会话与清单

核心设计是覆盖分母先封存、清单只冻结一次、终态由集合派生。可迁移实践是把审计事实写成不可变快照，并让事件日志负责回放而不是负责最终判定。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 需要审计、恢复和跨工具消费运行 | JSONL 会记录 prompt、响应和源码片段，必须控制访问 | 只跑一次的脚本只留 stdout | 终态由覆盖集合派生、清单只冻结一次、持久化失败不被评审错误吞掉 | 同一 session 并发调用两次 `Finalize`，文件只出现一个 `session_end` |

#### 设计与实践：状态与恢复子系统

核心设计是事件日志负责过程、manifest 负责最终覆盖，二者以 run ID 与指纹关联。可迁移实践是把最终判定写成不可变快照，并让持久化错误与评审错误分开返回。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 长任务需要中断恢复与覆盖审计 | 日志与清单需要额外存储和清理 | 不持久化，失败后整次重跑 | 覆盖分母先封存、清单不可变、终态由集合派生 | 排队、完成、失败、跳过四条路径都只产生一个 `session_end` |

### 子系统四：旁路与适配

#### 全文件扫描：复用循环，不重写内核

先看 scan 如何从文件枚举走到批处理与摘要。

```mermaid
flowchart TD
    accTitle: 全文件扫描如何复用评审内核
    A([ocr scan]):::entry --> B[枚举与过滤文件]:::core
    B --> C[按策略分批]:::core
    C --> D[[并发文件子任务]]:::async
    D --> E[可选规划]:::core
    E --> F[组级工具循环]:::core
    F --> G[批次去重]:::core
    G --> H[项目摘要]:::ok
```

`ocr scan` 没有 diff，也不需要 Git 历史；它枚举文件内容，按语言或目录分批，再复用 `reviewtask.Runner` 的工具循环。scan 有自己的 `ScanTemplate`、批处理策略和去重阶段，但不会生成 v1 run manifest。

批处理策略在模板里配置；内置 `scan_template.json` 默认是 `by-language`，按扩展名分组，`by-directory` 按一级目录，`none` 则每文件一批。批内并发仍受 `MaxConcurrency` 限制，批与批之间顺序执行，因此每批可以安全地做一次去重。

| 策略 | 分组键 | 适用条件 | 代价 |
| --- | --- | --- | --- |
| `none` | 文件路径 | 默认、单文件任务 | 批次数最多 |
| `by-language` | 小写扩展名 | 希望同一语言共享批级上下文 | 跨语言关联弱 |
| `by-directory` | 一级目录 | 单体仓库按模块切分 | 根目录文件单独成批 |

节选自 `internal/scan/batch.go` 的 `groupBatches`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/scan/batch.go，groupBatches。
keyFn := batchKeyFunc(strategy)
buckets := make(map[string][]model.ScanItem)
for _, it := range items {
    key := keyFn(it)
    buckets[key] = append(buckets[key], it)
}
keys := make([]string, 0, len(buckets))
for k := range buckets {
    keys = append(keys, k)
}
sort.Strings(keys)
var out [][]model.ScanItem
for _, k := range keys {
    group := buckets[k]
    if size <= 0 || len(group) <= size {
        out = append(out, group)
        continue
    }
    for start := 0; start < len(group); start += size {
        end := min(start+size, len(group))
        out = append(out, group[start:end])
    }
}
return out
```

#### 设计与实践：全文件扫描

核心设计是复用工具循环而不复用 diff 覆盖语义。可迁移实践是让新入口共享纯函数与执行内核，但各自持有模板、批次和状态边界。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 没有有意义 diff，要审计陌生仓库或整个目录 | 每文件仍要读完整内容，上下文成本更高 | 用 `--path` 限定目录 | 批内顺序与键排序确定、批间只做一次去重、scan 不复用 review 清单语义 | 带 `--resume` 且内容未变时二次运行复用检查点且不再触发模型 |

#### 查看器与宿主适配：只读消费与进程边界

先看查看器如何在不写回会话的前提下渲染 JSONL。

```mermaid
sequenceDiagram
    accTitle: 只读查看器如何读取会话
    participant B as 浏览器
    participant V as 查看器
    participant H as HostGuard
    participant S as JSONL
    B->>V: 打开会话页面
    V->>H: 校验 Host 头
    H-->>V: 允许或拒绝
    alt 允许
        V->>S: 读取会话 JSONL
        S-->>V: 事件记录
        V-->>B: 渲染只读页面
    else 拒绝
        V-->>B: 返回 403
    end
```

viewer 的风险不只是“别人能访问”，而是 DNS rebinding 让外部网页以 `127.0.0.1` 访问到包含源码和模型分析的 JSONL。`hostGuard` 对 Host 头做 default-deny 白名单，通配绑定不会自动加入允许列表，必须通过 `OCR_VIEWER_ALLOWED_HOSTS` 显式声明。

节选自 `internal/viewer/hostguard.go` 的 `hostGuard`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/viewer/hostguard.go，hostGuard。
func hostGuard(allowed map[string]struct{}, next http.Handler) http.Handler {
    return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
        host := hostOnly(r.Host)
        if host == "" {
            http.Error(w, "forbidden host", http.StatusForbidden)
            return
        }
        if isLoopbackHost(host) {
            next.ServeHTTP(w, r)
            return
        }
        if _, ok := allowed[host]; ok {
            next.ServeHTTP(w, r)
            return
        }
        // 通配绑定不会自动入表，必须先显式声明允许的 Host。
        http.Error(w, "forbidden host", http.StatusForbidden)
    })
}
```

`delegate` 是另一类边缘入口：它用同一套输入与规则解析，只输出可评审文件列表和按内容分组的规则，不创建 OCR 的 LLM 运行时。宿主 Agent 拿到这些信息后，自己在宿主进程里执行 diff 和模型调用；因此宿主 Agent 的模型、权限和成本不受 OCR 控制。

#### 设计与实践：查看器与宿主适配

核心设计是把只读消费与宿主执行放在不同进程，不把展示或委托写进评审状态。可迁移实践是默认拒绝 Host、独立声明允许列表，并让委托入口只输出契约。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 本地审计、把评审交给宿主订阅、给 CI 产出机器可读结果 | viewer 需要 Host 防护，delegate 把执行责任交给宿主 | 只读文本输出不需要 viewer | viewer 只读、Host 默认拒绝、delegate 不调用 OCR 模型 | `--addr 0.0.0.0:5483` 且不设允许列表时，非 loopback Host 访问返回 403 |

#### 设计与实践：旁路与适配子系统

核心设计是共享执行内核但不共享状态所有权。可迁移实践是让每个入口保留自己的模板、批次与权限边界，只复用纯函数和循环契约。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 同一仓库要同时支持 diff 评审、全文件扫描和宿主委托 | 入口多，状态与权限边界更复杂 | 只保留 `ocr review` | scan 无 manifest、viewer 无写路由、delegate 无模型调用 | 分别断言 scan 清单为空、viewer 写请求 405、delegate 无 LLM 请求 |

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 5 个文件如何经过筛选门
  N0["5 个文件"]
  N1["测试文件"]
  N2["默认路径门"]
  N3[".env.production"]
  N4["密钥门"]
  N5["vendor/lib.go"]
  N6["供应商目录门"]
  N0 -->|"涉及"| N1
  N1 -->|"include 越过"| N2
  N0 -->|"涉及"| N3
  N3 -->|"密钥门排除"| N4
  N0 -->|"涉及"| N5
  N5 -->|"提前过滤"| N6
```

仍用开头的 `shop` 例子：5 个文件被选中，测试文件通过 include 越过默认路径门，`.env.production` 被密钥门排除，`vendor/lib.go` 被供应商目录门提前过滤。下面按启动、成功、失败恢复三段追踪。

### 启动：冻结输入并装配

先看 CLI 如何把一次调用变成带固定输入的 Agent。

```mermaid
sequenceDiagram
    accTitle: 启动时如何冻结输入并装配依赖
    box 本机 CLI
        participant U as 开发者
        participant C as CLI
        participant S as 输入与快照
        participant A as Agent
        participant DB as 会话日志
    end
    participant G as Git
    participant L as 模型服务
    U->>C: 提交 review 参数
    C->>C: 加载规则与模型配置
    C->>S: 解析端点或捕获快照
    S->>G: 读取 diff 与树对象
    G-->>S: 变更与文件
    S-->>C: 选择结果
    C->>A: 注入依赖并启动
    A->>DB: 写入 session_start
    alt 输入可用
        A->>A: 冻结工具并注入 DiffMap
        A->>L: 后续按组请求模型
    else 输入失败
        A->>DB: 写入失败清单
        A-->>C: 返回错误
    end
```

启动阶段的状态提交点是 `session_start`；在这之前，CLI 只做只读解析，不创建会话。若 `GetDiff` 或快照捕获失败，`Agent.Run` 会记录 `run_failure_input`，尝试冻结并写入失败的 `session_end`，再把加载错误与持久化错误一起返回。失败后的责任方是 CLI：它决定退出码，但清单已经保留了覆盖诊断。

节选自 `internal/agent/agent.go` 的 `Agent.Run`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/agent/agent.go，Agent.Run。
err := a.loadDiffs(parseCtx)
if err == nil {
    decisions = a.selectFiles(a.diffs)
    kept, counts = summarizeSelection(decisions)
    if snapshot := a.args.WorkspaceSnapshot; snapshot != nil {
        err = snapshot.LoadSelectedContent(parseCtx, a.args.RepoDir, kept)
    }
}
if err != nil {
    // 输入失败也要封存清单，保证 session_end 里能看到失败原因。
    if b := a.session.Manifest(); b != nil {
        _ = b.SetRunFailure(session.RunFailureInput, "failed to resolve review input")
    }
    a.freezeRetryReport()
    manifestErr := a.finalizeManifest()
    loadErr := fmt.Errorf("load diffs: %w", err)
    if ferr := a.session.Finalize(); ferr != nil {
        manifestErr = errors.Join(manifestErr, fmt.Errorf("finalize session: %w", ferr))
    }
    if manifestErr != nil {
        return nil, errors.Join(loadErr, manifestErr)
    }
    return nil, loadErr
}
```

### 成功：分组、工具往返与评论确认

成功路径的关键点是：组级并发由 Agent 控制，组内工具循环由 `reviewtask.Runner` 控制，评论确认在每轮主任务返回后按组键同步。

```mermaid
sequenceDiagram
    accTitle: 分组评审与工具调用的成功路径
    participant A as Agent
    participant G as 分组器
    participant R as 组任务
    participant L as 工具循环
    participant M as 模型服务
    participant T as 只读工具
    participant P as 评论Worker
    participant DB as 会话日志
    A->>G: 提交选中 diff
    G-->>A: 返回 FileGroup
    loop 并发组任务
        A->>R: 启动组评审
        R->>L: 渲染组提示词
        loop 工具往返
            L->>M: 发送 messages 与 tools
            M-->>L: 返回工具调用
            L->>R: 执行工具调用
            R->>T: 读取或搜索
            T-->>R: 返回上下文
            R-->>L: 工具结果
            R->>P: 提交 code_comment
            P-->>R: 异步受理
        end
        L-->>R: task_done 完成
        R->>P: AwaitKey 组键
        P-->>R: 后台评论完成
        R->>DB: 写入完成检查点
    end
    A->>DB: 冻结清单并 Finalize
```

图中的 `loop 并发组任务` 表示每个组都经历同一段生命周期，不代表串行执行；真正的并发由 `dispatchSubtasks` 的 goroutine 和信号量实现。提示词要求组外文件只用于理解、不要把组外问题当成本组发现；这主要是模型遵循约束，代码层未说明会对 `code_comment` 的目标路径做额外硬拦截。

每轮主任务返回后，组任务先 `AwaitKey`，再执行 review filter，然后才计算“本轮新增确认评论”。这个顺序不能交换：filter 会删除评论，若先计算增量再过滤，下一轮就可能把已删除的评论当成已确认发现回传给模型。

节选自 `internal/agent/agent.go` 的 `executeGroupSubtask`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/agent/agent.go，executeGroupSubtask。
if a.args.CommentWorkerPool != nil {
    a.args.CommentWorkerPool.AwaitKey(groupKey)
}
a.executeGroupReviewFilter(ctx, g, baseline)

var newlyConfirmed []model.LlmComment
for _, d := range g.Diffs {
    all := a.args.CommentCollector.CommentsForPath(d.NewPath)
    if b := baseline[d.NewPath]; len(all) > b {
        newlyConfirmed = append(newlyConfirmed, all[b:]...)
    }
    baseline[d.NewPath] = len(all)
}
confirmed = append(confirmed, newlyConfirmed...)
```

### 失败与恢复：隔离、收束与身份校验

先看组级失败、预算收束和恢复请求如何在责任方之间交接。

```mermaid
sequenceDiagram
    accTitle: 组失败 预算截断与恢复如何交接
    participant C as CLI
    participant A as Agent
    participant R as 组任务
    participant L as 循环
    participant M as 模型服务
    participant DB as 会话日志
    C->>DB: 读取父清单与检查点
    DB-->>C: 已完成文件
    C->>C: 校验模式 端点 规则
    alt 身份不一致
        C->>C: 拒绝恢复
    else 身份一致
        C->>A: 注入 resume 并启动
        A->>R: 只派发未完成组
        R->>L: 进入主循环
        L->>M: 请求模型
        alt 超时或模型错误
            M-->>L: 返回错误
            L-->>R: 失败分类
            R->>DB: 记录失败 其他组继续
        else 预算耗尽
            L->>L: 进入收束轮
            R->>DB: 保留已有评论
        end
        A->>DB: 冻结清单并写 session_end
    end
```

失败按层归属：组内错误写 item failure，其他组继续；组 panic 被 recover；run 级失败写 manifest，由 CLI 决定退出码。OCR 不自动重派失败组，避免放大成本。

`task_done` 的 `DONE` 结束任务，`FAILED` 让当前组报错并影响覆盖；它在当前工具批次处理完后结束循环，终态仍由 manifest 的完成、失败、复用和 run failure 字段决定。

节选自 `internal/agent/agent.go` 的 `dispatchSubtasks`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/agent/agent.go，dispatchSubtasks。
if !completed {
    if stop != nil {
        // 已产出评论的文件仍算完成，避免一个卡住的文件拖垮整组。
        for _, d := range g.Diffs {
            fingerprint := reviewItemFingerprint(a.reviewMode(), d)
            if comments := a.args.CommentCollector.CommentsForPath(d.NewPath); len(comments) > 0 {
                a.markCompleted(d)
                a.session.RecordReviewItemDone(d.NewPath, d.OldPath, d.NewPath, fingerprint, comments)
                continue
            }
            a.markFailed(d, stop.class, stop.reason)
            if stop.checkpoint != "" {
                a.session.RecordReviewItemFailed(d.NewPath, d.OldPath, d.NewPath, fingerprint, stop.checkpoint)
            }
        }
    }
    return
}
```

## 关键机制与设计取舍

### 机制：确定性分发与语义分组

读图目标：哪些步骤由代码决定，模型只在什么条件下介入。

```mermaid
flowchart TD
    accTitle: 文件如何从过滤走向语义分组
    A([变更文件]):::entry --> B{静态过滤}:::core
    B -->|排除| X[记录原因]:::warn
    B -->|保留| C{本地可确定}:::core
    C -->|是| D[校验拆分]:::core
    C -->|否| E[模型分组一次]:::async
    E -->|成功| D
    E -->|失败| F[每文件回退]:::warn
    D --> H([并发组任务]):::entry
    F --> H
```

`B` 的六重门在模型调用前完成，排除原因进入 preview 与清单的 excluded 集合；`C` 用本地亲和图判断是否已经能稳定拆组；只有不确定且模板启用时，`E` 才发一次带文件索引的请求。`D` 是硬约束：模型提案也必须经过每组最多 10 个文件、提示词预算和完整覆盖校验，不合法就拆或回退。

模型分组请求刻意不包含 diff 正文，只带路径、状态、增删行数、关联线索和可选符号或配置键提示。分组只需要“哪些文件该在一起”的弱语义；把完整补丁送进去既浪费 token，也让分组阶段被代码细节牵着走。代价是模型可能看不到足够语义，所以本地边与阈值仍参与校验。

本地强关联的典型例子是 `pricing.go` 与 `pricing_test.go`：测试/源码配对得分 85，达到强边阈值；相对导入或显式 include 的文件路径也能形成强边。弱边（例如仅同名、仅一次共享标识符）不会自动并入，而是作为提示帮助模型判断。

```mermaid
flowchart TD
    accTitle: 分组提案的硬约束校验
    A([模型分组提案]):::entry --> B{每组不超过十个}:::core
    B -->|否| C[按亲和边拆分]:::warn
    B -->|是| D{提示词预算足够}:::core
    D -->|否| C
    D -->|是| E{覆盖全部文件}:::core
    E -->|否| F[回退每文件一组]:::danger
    E -->|是| G([保留模型分组]):::ok
    C --> G
```

`parseGroupingResponse` 只接受恰好一个 `submit_review_groups` 调用，索引越界或重复会被跳过，漏掉的文件自动补成单文件组；`validate` 则检查每个文件恰好出现一次，任何一个重复或未覆盖都会退回“每文件一组”。这比局部修补模型输出更保守，但能保证分组后的覆盖分母与输入一致。

节选自 `internal/agent/grouping.go` 的 `parseGroupingResponse`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/agent/grouping.go，parseGroupingResponse。
for _, g := range submission.Groups {
    if strings.TrimSpace(g.Label) == "" || len(g.Files) == 0 {
        return nil, fmt.Errorf("%s requires a label and files for each group", groupingToolName)
    }
    var indices []int
    for _, index := range g.Files {
        if index == nil {
            return nil, fmt.Errorf("%s returned a null file index", groupingToolName)
        }
        idx := *index
        if idx < 0 || idx >= len(diffs) {
            continue
        }
        if seen[idx] {
            continue
        }
        seen[idx] = true
        indices = append(indices, idx)
    }
    if len(indices) > 0 {
        groups = append(groups, indexGroup{Label: g.Label, Indices: indices})
    }
}
// 漏掉的文件各自成组，避免模型输出决定覆盖分母。
for i, d := range diffs {
    if !seen[i] {
        groups = append(groups, indexGroup{Label: d.NewPath, Indices: []int{i}})
    }
}
```

| 取舍 | 代价 | 边界与影响 |
| --- | --- | --- |
| 模型分组是可选增强，不是正确性前提 | 增加一次调用与延迟 | 模型失败时保留本地分组；每文件回退会丢跨文件上下文，但保证覆盖 |
| 分组提示词不传 diff 正文 | 模型只能依据元数据和弱提示 | 提升隐私与 token 效率，却可能误判；硬限制负责兜底 |

### 机制：组级工具循环与预算收束

读图目标：一个组从规划到完成或失败的完整状态边界。

```mermaid
stateDiagram-v2
    accTitle: 一个评审组从规划到收束的生命周期
    [*] --> 准备
    准备 --> 规划: 达到阈值
    准备 --> 主循环: 跳过规划
    规划 --> 主循环: 成功或降级
    主循环 --> 工具执行: 收到调用
    工具执行 --> 主循环: 返回结果
    主循环 --> 压缩: 超过阈值
    压缩 --> 主循环: 仍可继续
    压缩 --> 失败: 无法收敛
    主循环 --> 收束轮: 预算耗尽
    收束轮 --> 完成: task_done
    收束轮 --> 失败: 无可用结果
    主循环 --> 完成: task_done
    主循环 --> 失败: 超时或取消
    完成 --> [*]
    失败 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 准备 | 组任务启动 | 构造组 diff、其他变更文件、规则；上下文未请求 | 进入规划或主循环 |
| 规划 | 达到文件或组变更行阈值且模板启用 | 单次只读请求，结果只是 `plan_guidance`，不暴露可执行工具 | 成功则注入主提示词，失败则降级 |
| 主循环 | 主提示词就绪 | 每轮发送工具定义；空轮累计到 3 停止 | 执行工具或进入收束 |
| 工具执行 | 模型返回 tool calls | 未知工具返回不可用文本；失败作为 tool result 回传 | 继续下一轮或完成 |
| 压缩 | 上下文超过软或硬阈值 | 异步压缩不阻塞；硬阈值前必须同步降到阈值以下 | 应用摘要或停止 |
| 收束轮 | 轮次或 token 预算耗尽 | 只允许 `code_comment` 和 `task_done` | 提交已知发现 |
| 完成 | `task_done` 返回 `Complete` | 记录 item done，保留评论 | 进入下一轮或结束 |
| 失败 | 空轮、压缩失败、取消或超时 | 不丢其他组，分类写入 coverage | 外层重新评审或人工排查 |

同一组从第二轮起会剥离 plan 结果，并回填上一轮已确认评论；这样做是为了避免第一轮 plan 成为召回上限，同时让模型针对“已知发现”继续找新问题。任一轮完成后若没有新增确认评论，组会提前停止。状态机本身不自动重派，失败组的重试由外层恢复或 CI 重新发起。

压缩把消息分为 frozen、compress、active 三区：前两条消息固定，最近的完整轮次保留在 active，中间部分渲染成 XML 交给模型摘要，摘要追加回原始 user 消息。重建后的会话必须严格小于原会话且低于硬阈值；否则保留原历史或停止，绝不静默丢消息。

```mermaid
flowchart TD
    accTitle: 上下文压缩的软阈值与硬阈值
    A([追加消息]):::entry --> B{超过六成}:::core
    B -->|否| C[继续对话]:::ok
    B -->|是| D[异步压缩]:::async
    D --> E{超过八成}:::core
    E -->|否| C
    E -->|是| F[同步压缩]:::core
    F --> G{重建后更小}:::core
    G -->|是| C
    G -->|否| H[停止或保留原历史]:::danger
```

节选自 `internal/llmloop/loop.go` 的 `runMainTask`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/llmloop/loop.go，runMainTask。
if r.tokenBudgetExceeded() {
    stop = StopTokenBudget
    break
}
toolReqCount--

fs := r.deps.Session.GetOrCreateFileSession(taskKey)
rec := fs.AppendTaskRecord(r.task.MainTaskType, append([]llm.Message(nil), messages...))
startTime := time.Now()
reqCtx := r.RequestContext(ctx, taskKey, rec.Type, rec.RequestNo)

request := llm.ChatRequest{
    Model:     r.deps.Model,
    Messages:  messages,
    Tools:     r.task.ToolDefs,
    MaxTokens: r.task.MaxCompletionTokens,
    SessionID: sessionID,
}
resp, err := r.deps.LLMClient.CompletionsWithCtx(reqCtx, request)
if err != nil {
    rec.SetError(err, time.Since(startTime))
    return false, StopNone, fmt.Errorf("LLM completion error: %w", err)
}
```

节选自 `internal/llmloop/compression.go` 的 `partitionMessages`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/llmloop/compression.go，partitionMessages。
const (
    tokenSoftThreshold    = 0.60
    tokenWarningThreshold = 0.80
)

// 前两条消息固定，最新完整轮保留为 active，其余进入 compress 区。
func partitionMessages(messages []llm.Message, maxTokens int, summaryTokenReserve int) partitionResult {
    result := partitionResult{frozenEnd: min(2, len(messages)), compressEnd: len(messages)}
    remaining := PromptTokenLimit(maxTokens) - CountMessagesTokens(messages[:result.frozenEnd]) - summaryTokenReserve
    for index := len(messages) - 1; index >= result.frozenEnd; index-- {
        remaining -= messageTokens(messages[index])
        if remaining <= 0 {
            break
        }
        if messages[index].Role == "assistant" {
            result.activeCount++
            result.compressEnd = index
        } else if index == result.frozenEnd {
            result.compressEnd = result.frozenEnd
        }
    }
    return result
}
```

| 取舍 | 代价 | 边界与影响 |
| --- | --- | --- |
| 组级收束比直接中断更可用 | 预算超限的组仍产生一次额外请求 | 收束轮成功仍留 `review_limit_reached`，避免完成状态掩盖限制 |
| 本地 token 估算快且不依赖 provider | 不能保证与 provider 实际窗口一致 | 需要更严格时，在 provider 侧加真实 usage 回压 |
| 压缩失败保留原历史或停止 | 可能暂时超过上下文阈值 | 不静默丢消息，把失败暴露给清单与警告 |

### 机制：评论定位、独立反思与按组栅栏

读图目标：模型收到“提交成功”后，评论还要经过哪些异步步骤才进入确认结果。

```mermaid
sequenceDiagram
    accTitle: 评论提交回执与确认之间隔着什么
    participant L as 工具循环
    participant R as reviewtask
    participant P as Worker池
    participant D as diff解析
    participant A as Agent
    participant F as 独立过滤
    participant C as 评论收集器
    participant S as 会话日志
    L->>R: code_comment 调用
    R->>P: 提交定位任务
    R-->>L: 返回已受理
    L->>R: task_done 结束
    P->>D: 解析 existing_code
    alt 当前文件命中
        D-->>P: 返回行范围
        P->>C: 写入已定位评论
    else 未命中
        D-->>P: 跨文件或模型重定位
        P->>C: 写入评论或零行号
    end
    A->>P: AwaitKey 组键
    P-->>A: 后台任务完成
    A->>F: 仅传 diff 与评论
    F-->>A: 返回可删索引
    A->>C: 删除误报评论
    A->>S: 写完成检查点
```

异步 worker 先用确定性匹配定位，而不是“再问一次模型”。`ResolveComment` 依次尝试新侧 hunk、去空行后的新侧、旧侧 hunk 和完整文件内容；只有仍失败且模板启用时，才调用 `RE_LOCATION_TASK` 让模型重写 `existing_code`。跨文件重定位只在恰好一个其他文件匹配时生效，多个匹配保持原路径并返回失败。

过滤只接收 diff 与候选评论，不接收工具历史，论文称这种不对称边界为 falsification-first reflection。它在每轮排空 worker 后运行，删除的评论不再计入增量；过滤失败会记录请求错误并继续，但不产生额外 warning。

节选自 `internal/reviewtask/pool.go` 的 `SubmitFor` 与 `AwaitKey`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/reviewtask/pool.go，SubmitFor 与 AwaitKey。
func (p *CommentWorkerPool) SubmitFor(key string, f func() ([]model.LlmComment, error)) {
    p.keysMu.Lock()
    if p.keys == nil {
        p.keys = make(map[string]*sync.WaitGroup)
    }
    kwg := p.keys[key]
    if kwg == nil {
        kwg = &sync.WaitGroup{}
        p.keys[key] = kwg
    }
    kwg.Add(1)
    p.keysMu.Unlock()
    p.submit(f, kwg)
}

func (p *CommentWorkerPool) AwaitKey(key string) {
    p.keysMu.Lock()
    kwg := p.keys[key]
    p.keysMu.Unlock()
    if kwg == nil {
        return
    }
    kwg.Wait()
}
```

| 取舍 | 代价 | 边界与影响 |
| --- | --- | --- |
| 评论后处理异步化 | 同键提交与等待不能并发，最终输出前要全局排空 | 回执不是完成；漏掉排空会让评论晚到或被遗漏 |
| 定位失败保留零行号 | 用户需要自行定位 | 不编造行号，避免锚到错误代码行 |
| 过滤器只看 diff 与评论 | 无法利用主循环的工具上下文 | 降低自我确认偏差，也可能删掉依赖外部上下文的正确评论 |

### 机制：快照、指纹与恢复准入

读图目标：恢复请求为什么可能在真正运行前被整次拒绝。

```mermaid
flowchart TD
    accTitle: 恢复运行前如何校验输入身份
    A([带 resume 启动]):::entry --> B{父清单可验证}:::core
    B -->|否| X[拒绝恢复]:::danger
    B -->|是| C{输入与规则一致}:::core
    C -->|否| X
    C -->|是| D[读取完成检查点]:::core
    D --> E{指纹在已完成集}:::core
    E -->|是| F[复用评论]:::ok
    E -->|否| G[重新派发]:::warn
```

恢复准入检查的是**输入身份**，不是“父会话文件存在”。父 manifest 必须存在、schema 版本匹配、operation 是 review、selected 非空；随后比较 mode、仓库身份、源工件哈希和规则配置哈希。range/commit 还要求新旧端点一致，workspace 要求基线 HEAD 一致。任何一项不符都会拒绝整次恢复，而不是做部分复用。

模型与 provider 的变化更微妙：配置悄悄切换到另一个模型时，恢复默认拒绝；只有在命令行显式传 `--provider` 或 `--model` 时才允许跨模型恢复，并把来源记入 `resume_lineage`。这防止“环境变了但我没意识到”造成的质量漂移，同时保留有意的迁移路径。

节选自 `internal/session/resume_identity.go` 的 `ValidateResume`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/session/resume_identity.go，ValidateResume。
m := s.Manifest
providerChanged := m.Execution.Provider != req.Provider
if providerChanged && !req.ProviderExplicit {
    return fmt.Errorf("resume rejected: provider changed from %q to %q without being asked for; %s to resume across providers on purpose", m.Execution.Provider, req.Provider, explicitFlagHint("--provider", req.Provider))
}
if !providerChanged && m.Execution.Model != req.Model && !req.ModelExplicit {
    return fmt.Errorf("resume rejected: model changed from %q to %q without being asked for; %s to resume across models on purpose", m.Execution.Model, req.Model, explicitFlagHint("--model", req.Model))
}
return nil
```

身份检查通过后，单文件仍要过两道门：`ReusableParentDiff` 判断 workspace 等价性，`reviewItemFingerprint` 生成含模式、路径和 diff 内容的指纹。只有父 manifest 的 completed/reused 集合包含该指纹才复用，孤立检查点仍会重审。

节选自 `internal/agent/agent.go` 的 `applyResume`，注释为讲解补充：

```go
// SPDX-License-Identifier: Apache-2.0
// 节选：internal/agent/agent.go，applyResume。
parent, equivalent := a.args.WorkspaceSnapshot.ReusableParentDiff(d)
item, ok := resume.ReusableItem(reviewItemFingerprint(mode, parent))
if !equivalent || !ok {
    toDispatch = append(toDispatch, d)
    continue
}
for _, cm := range item.Comments {
    a.args.CommentCollector.Add(cm)
}
a.session.RecordReviewItemReused(effectivePath(d), d.OldPath, d.NewPath, reviewItemFingerprint(mode, d), resume.SessionID, item.Comments)
a.markReused(d)
```

| 取舍 | 代价 | 边界与影响 |
| --- | --- | --- |
| 严格身份检查 | 不能只给旧结果补跑一个新文件 | 换输入或规则会拒绝整次恢复，避免混合两棵代码树 |
| provider 或 model 变更需显式参数 | 自动化环境需要显式传入 | 防止环境变化造成质量漂移，并保留有意迁移路径 |
| workspace 快照不启动 MCP | 失去外部业务上下文 | 外部读取无法固定到同一快照，输入一致性优先 |

## 实践建议与设计启示

### 接入路径与最小配置

先看从安装到首次评审的最短路径。

```mermaid
flowchart TD
    accTitle: 最小接入路径
    A([安装 ocr]):::entry --> B{有模型端点}:::core
    B -->|是| C[配置提供方与模型]:::core
    B -->|否| D[委托宿主代理]:::warn
    C --> E[预览评审范围]:::core
    D --> E
    E -->|需调整| F[调整规则与排除]:::warn
    F --> E
    E --> H[[执行评审]]:::async
    H --> I([输出结构化结果]):::ok
```

最小接入顺序是：安装 `ocr`，选择模型提供方或委托模式，先用 preview 确认范围，再执行 review。图里的“委托宿主代理”不是 OCR 的模型配置，而是把执行交给宿主 Agent 的模式。

配置文件默认在 `~/.opencodereview/config.json`，也可用 `OCR_HOME` 指向持久卷。下面是一份最小 JSON 示例；`api_key` 在生产环境应来自受控的密钥管理或 `api_key_cmd`，不要把真实密钥提交到仓库：

```json
{
  "provider": "anthropic",
  "model": "claude-opus-5-5",
  "providers": {
    "anthropic": {
      "api_key": "sk-ant-...",
      "url": "https://gateway.internal.example/v1"
    }
  },
  "mcp_servers": {
    "docs": {
      "type": "remote",
      "url": "https://mcp.example.com/mcp",
      "tools": ["search_docs", "get_page"]
    }
  }
}
```

对应的最小命令如下。`--preview` 不消耗模型 token；`--format json --audience agent` 适合把结果交给宿主或 CI；`--max-tokens-budget` 是整次运行的聚合预算，不是单次请求的 `max_tokens`：

```bash
npm install -g @alibaba-group/open-code-review
ocr config provider
ocr config model
ocr review --preview
ocr review --from main --to feature --format json --audience agent --max-tokens-budget 400000
ocr viewer
```

接入完成的可验证结果是：preview 的 `will_review` 文件集合与最终 manifest 的 `coverage.selected` 一致，且被排除文件都有具体 `exclude_reason`；如果这两个集合不一致，先查规则加载和 provider 目录过滤，不要直接调 prompt。

### 部署边界

先看本机进程、子进程与外部服务如何分布。

```mermaid
flowchart TD
    accTitle: 本机进程与外部服务的部署边界
    subgraph Local[本机进程]
        CLI[ocr CLI]:::entry
        VIEW[ocr viewer]:::core
        SESS[(会话 JSONL)]:::store
    end
    subgraph Child[子进程]
        GIT[Git]:::external
        MCP[MCP 服务]:::external
    end
    LLM[模型服务]:::external
    CLI --> GIT
    CLI --> MCP
    CLI --> LLM
    CLI --> SESS
    VIEW -->|读取| SESS
```

OCR 是本地 CLI，不是中心化评审服务；并发发生在同一个 Go 进程内的 goroutine，Git 和 stdio MCP 是子进程，LLM 与 remote MCP 是网络服务，JSONL 是唯一持久存储。部署时最重要的是别把“会话目录”当成无敏感数据的缓存：里面可能包含完整 prompt、源码片段和模型分析，viewer 的 Host 白名单只是最低限度防护。

如果是 CI，建议把 `OCR_HOME` 放在受控卷上，只保留需要的会话；如果只是本地一次性评审，可以不保留会话。全文件 scan 也写 JSONL，但不生成 review manifest；不要把 scan 的结果拿去当 review 的覆盖证明。

### 选型：先确定谁能调用模型

先看运行方式的选择条件。

```mermaid
flowchart TD
    accTitle: 选择运行方式的判断条件
    B{有模型端点}:::core -->|是| C{评审范围}:::core
    B -->|否| D[委托宿主代理]:::warn
    C -->|工作区| E[捕获固定快照]:::core
    C -->|端点范围| F[固定新旧端点]:::core
    E --> G[执行 review]:::async
    F --> G
    D --> H[宿主代理执行]:::async
    G --> I([输出与清单]):::ok
    H --> I
```

| 选择 | 条件 | 适用 | 不适用 |
| --- | --- | --- | --- |
| 原生 workspace review | 有模型端点，改动在工作区 | 提交前自审，需要快照稳定 | 必须调用外部 MCP |
| 原生 commit/range | 有模型端点，改动已提交 | CI 评审、固定端点可复现 | 需要复用未提交工作区 |
| 委托模式 | 没有 OCR 模型凭据，宿主已有订阅 | 复用宿主额度，OCR 只做预览与规则 | 宿主不能执行本地 Git |
| scan | 没有有意义 diff | 审计陌生仓库或目录 | 需要行级 diff 命中 |

### 排障：按症状定位，不要先怪模型

先看从异常现象到检查点的路径。

```mermaid
flowchart TD
    accTitle: 异常现象的排查路径
    A([异常现象]):::entry --> B{运行前失败}:::core
    B -->|是| C[查端点与 Git 版本]:::warn
    B -->|否| D{有警告或清单不完整}:::core
    D -->|是| E[查警告与清单]:::warn
    D -->|否| F{评论行号为零}:::core
    F -->|是| G[查代码片段与差异]:::warn
    F -->|否| H[查模型与工具轨迹]:::warn
```

| 可观察症状 | 优先检查 | 下一步 |
| --- | --- | --- |
| 启动即报端点错误 | `ocr config provider`、`ocr llm test`、环境变量 | 补齐 URL、token、model 三元组，不靠猜 |
| 工作区模式提示 MCP 不可用 | 是否处于 workspace 快照模式 | 确认这是预期行为；需要 MCP 改用 commit/range |
| 清单部分失败或状态 partial | 输出中的 warnings 与 manifest 的 failed 分类 | 区分预算截断、超时、provider 错误，再决定是否恢复 |
| 评论 `StartLine` 为 0 | `existing_code` 是否真实存在于 diff，是否跨文件 | 用 `--no-filter` 对照一次，或补 `RE_LOCATION_TASK` |
| 预算耗尽但仍有评论 | `review_limit_reached` 警告与收束轮结果 | 保留结果，调高预算或拆小变更集 |
| viewer 返回 403 | Host 头、绑定地址、`OCR_VIEWER_ALLOWED_HOSTS` | 只用 loopback，或显式加允许 Host |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 变更集大，模型自由选择会漏文件 | 选择与分组由代码先做，模型只在组内推理 | 忽略规则改为目标语言的目录与生成器规则 | preview 与正式运行的选中集合逐项一致 |
| 上下文窗口和成本不可预测 | 每组硬上限、prompt 预算、聚合预算、收束轮 | 阈值按 provider 实际窗口和模型行为调 | 超长组被拆分，预算触发 `review_limit_reached` |
| 评论位置必须可验证 | 先用确定性文本匹配，再按需调用模型重定位 | 匹配算法适配目标 diff 格式 | 改写缩进后仍能定位，定位失败保留 0 不伪造 |
| 失败和中断常见 | 组级失败隔离、覆盖清单、输入身份恢复 | 指纹字段随输入模型调整 | 改规则后恢复应拒绝，改未完成文件应重跑 |
| 多入口共享执行 | 共享纯函数与循环内核，不共享持久状态所有权 | scan、viewer、delegate 分别定义契约 | scan 无 manifest、viewer 无写路由、delegate 无模型调用 |

迁移时最易犯的错，是把“提交即完成”直接抄走。没有 `AwaitKey` 这类栅栏，就要在过滤、最终报告和覆盖清单前做全局排空，否则结果会随调度变化。

另一个常见错误是让模型参与“审哪些文件”的决定；如果必须让模型参与，至少把模型输出当作提案，再用代码补齐漏项、拒绝重复、限制组大小，并保留降级路径。

最小版本可去掉 plan、filter、MCP 和异步 worker，只留“冻结输入、逐组处理、显式收尾”。但三个契约不能省：每文件恰好覆盖一次、纯文本不能冒充完成、恢复前校验输入身份。

| 适用条件 | 代价 | 更简单的替代 | 最小实现契约 | 边界测试 |
| --- | --- | --- | --- | --- |
| 模型生成、必须落到结构化位置、还要能恢复的批量任务 | 输入冻结和覆盖清单带来额外存储与协调 | 一次性任务可不持久化 | 输入身份、覆盖分母、异步栅栏、失败分类 | 旧任务晚于新任务返回时结果不被覆盖；修改规则后恢复被拒绝 |

## 参考来源

### 相关高星 GitHub 仓库

- [The-PR-Agent/pr-agent](https://github.com/The-PR-Agent/pr-agent)：对照“单次 LLM 调用与 PR 压缩”的评审路线，理解 OCR 为什么选择多轮工具循环与组级隔离。
- [SWE-agent/SWE-agent](https://github.com/SWE-agent/SWE-agent)：了解 Agent-Computer Interface 如何通过工具接口和观察格式影响模型行为，可与 OCR 的只读工具集对照。
- [modelcontextprotocol/modelcontextprotocol](https://github.com/modelcontextprotocol/modelcontextprotocol)：MCP 规范与 schema 的源码仓库，用于理解 OCR 把外部工具并入同一命名空间时的协议边界。
- [oasis-tcs/sarif-spec](https://github.com/oasis-tcs/sarif-spec)：SARIF 标准的维护仓库，帮助理解 `--format sarif` 输出的结果、位置和调用信息结构。

### 相关深度文章与官方资料

- [OpenCodeReview: Determinism over Non-Determinism for Cost-Effective Agent-Based Code Review](https://arxiv.org/abs/2608.09290)：论文给出确定性分发、组级子任务和独立反思的设计动机与基准数字，可用于核对本文的设计取舍。
- [AACR-Bench 数据集](https://huggingface.co/datasets/Alibaba-Aone/aacr-bench)：论文使用的代码评审基准数据入口，适合进一步复现实验或检查评测字段。
- [Model Context Protocol Specification 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25)：官方规范说明 tools、resources、prompts 与生命周期，帮助判断 OCR 的 MCP 边界哪些是协议能力、哪些是产品限制。
- [Static Analysis Results Interchange Format Version 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/os/sarif-v2.1.0-os.html)：OASIS 标准正文，解释 SARIF 的 result、location、fix 与 invocation 字段，便于校验 OCR 的 SARIF 输出。
