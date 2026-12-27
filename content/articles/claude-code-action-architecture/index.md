---
slug: claude-code-action-architecture
title: Claude Code Action 架构导读：把不可信 PR 关进令牌与工具边界
summary: 从单一 Bun 入口追踪 Claude Code Action 的鉴权、模式准备、PR 配置回滚、MCP 工具面与 SDK 结果收敛，提炼一套可迁移的 CI Agent 安全编排方法。
topics:
- ai-coding
- open-source
tags:
- claude-code
- coding-agent
- sandbox
- typescript
language: zh
status: published
access: free
published_at: 2026-12-27T08:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/anthropics/claude-code-action
  references:
  - https://deepwiki.com/anthropics/claude-code-action
  generated_at: 2026-12-27T08:32:21.769Z
---

## 核心结论

- `claude-code-action` 的核心不是“让 Claude 能在 GitHub 上评论”，而是把一次由不可信输入触发的 CI 会话拆成可审计的阶段：**先鉴权、再准备、后执行、始终清理**。==边界比模型能力更决定系统是否可上线==。
- 当前实现把旧的 prepare/install/run/cleanup 步骤收进单一 Bun 编排器 `src/entrypoints/run.ts`；`tag` 与 `agent` 两种模式共用执行层，但准备策略、评论跟踪和工具面不同。
- 最值得迁移的不是某个具体 API，而是五条不变量：**令牌不落工作区、配置来自可信分支、工具按白名单装配、会话信任文件可回滚、结果不合法就失败**。::principle[把“是否允许开始”和“开始后做什么”拆开]

## 背景

GitHub Actions 中的 coding agent 面对双重不可信：PR 作者能控制仓库文件、`.claude/` 配置和 issue/PR 文本；runner 又同时持有仓库写权限、模型凭据和后续步骤信任的环境文件。

更棘手的是没有人类实时批准工具调用，Claude 却要读文件、跑命令、提交代码并回写评论。本仓库当前 `main`（`a1c1ca95`，版本 `1.0.0`）把这些问题收敛到单一 Bun 编排器；下文源码判断基于该快照，SDK 内部协议不在本仓库源码中。

## 深入分析

下面从系统全景、核心组件、运行链路和机制取舍四层展开；每层先给图，再落到源码证据与可迁移实践。源码片段中的解释性注释均为简体中文翻译或讲解补充，标识符、字符串字面量与错误消息保持原样。

## 系统全景

### 典型用例与约束

维护者在 PR #42 下评论 `@claude fix the failing test`。工作流由 `issue_comment` 触发，runner 检出 PR head；动作要读取上下文、生成 prompt、启动 Claude 修改代码，并把结果写回评论和 step summary。

约束来自四个方向：PR 文本可能包含提示注入；PR 代码可能在测试、hook 或 `.claude/settings.json` 中执行；runner 持有可写令牌；作业可能被取消。任何“只靠模型自觉”的方案都不够。

### 组件全景

读图目标：先看控制面，事件进入后谁拿到令牌、谁决定是否继续；再看执行面，模型调用与工具调用分别跨过哪些进程和网络边界。

```mermaid
flowchart TD
    accTitle: 控制面如何把事件变成可执行的准备结果
    subgraph Entry[入口层]
        WF([GitHub Actions 事件]):::entry
        Action[action.yml 启动]:::core
        Run[run.ts 编排器]:::core
    end
    subgraph Control[控制面]
        Ctx[context 解析]:::core
        Token[token 换取]:::core
        Guard[权限与触发校验]:::warn
        Mode[模式准备]:::core
    end
    WF --> Action --> Run
    Run --> Ctx
    Run --> Token
    Run --> Guard
    Run --> Mode
    Ctx --> Guard
    Guard --> Mode
```

控制面的顺序是刻意安排的：`run.ts` 先解析事件得到 `GitHubContext`，再换取令牌，然后用 Octokit 检查写权限和触发条件，最后才进入模式准备。唯一的前置例外是“无凭据的被拒 fork”：`run.ts` 在取令牌前就返回，避免为一个注定跳过的运行申请凭据。图中 `Guard` 依赖 `Token`，因为“是否有写权限”必须通过 GitHub API 判断；`Mode` 又依赖 `Guard`，因为未通过触发检查的运行不应创建分支或评论。

```mermaid
flowchart TD
    accTitle: 执行面如何把准备结果变成提交与评论
    subgraph Runner[GitHub Runner 进程边界]
        Run[run.ts 编排器]:::core
        SDK[base-action SDK]:::core
        CLI[Claude Code CLI]:::async
        MCP[MCP 子进程]:::async
        Temp[(临时文件与工作区)]:::store
    end
    GH[GitHub API]:::external
    LLM[Anthropic 或云模型]:::external
    Run --> SDK --> CLI
    CLI --> MCP
    CLI --> LLM
    Run --> Temp
    MCP --> GH
    Run --> GH
```

执行面里，`run.ts` 不直接实现模型循环：它把 prompt 文件、工具参数和环境交给 `base-action`，后者通过 Agent SDK 启动 `Claude Code CLI`；CLI 再按 MCP 配置拉起 `MCP 子进程`，并通过模型提供方 API 完成推理。`Temp` 保存 prompt、execution file 与行内评论缓冲；`GitHub API` 既是输入源，也是提交、评论和权限检查的落点。这里没有“模型 token 实时流到 GitHub 评论”的路径，流式消息只被主进程消费并筛选。

| 子系统 | 组件与主要功能 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 控制面 | 入口与上下文：启动、事件解析、阶段编排 | GitHub runner | event/env → `GitHubContext`、输出 | 进程内阶段变量、step outputs | `src/entrypoints/run.ts`、`src/github/context.ts` |
| 控制面 | 鉴权与访问控制：OIDC 换令牌、写权限、fork/bot/trigger 校验 | `run.ts` | OIDC/override → `githubToken`、判定结果 | 令牌、skip 输出 | `src/github/token.ts`、`src/github/validation/` |
| 控制面 | 模式与 Prompt：`tag`/`agent` 分派、GitHub 数据、分支、MCP 配置 | `run.ts` | 上下文与令牌 → prompt 文件、`claudeArgs` | `commentId`、`branchInfo`、prompt 目录 | `src/modes/`、`src/create-prompt/` |
| 执行面 | Claude 适配：选项解析、SDK 调用、消息收敛 | `run.ts` | prompt + options → `ClaudeRunResult` | 消息数组、execution file、sessionId | `base-action/src/run-claude-sdk.ts` |
| 执行面 | MCP 工具面：按模式与白名单装配 server | 模式准备 | token + allowedTools → `mcpServers` JSON | 子进程环境、行内评论 buffer | `src/mcp/install-mcp-server.ts` |
| 边界面 | 会话安全与生命周期：配置恢复、快照、凭据隐藏、撤销 | `run.ts`、`finally`、`action.yml` | 工作区/runner 文件 → 恢复与清理 | 快照、`GITHUB_OUTPUT`、令牌 | `src/github/operations/`、`action.yml` |

- **控制面/执行面分离**：权限与触发判断先于 checkout 和模型调用。
- **模式策略/SDK 分离**：GitHub 上下文构造不污染可独立发布的执行层。
- **MCP/清理分离**：工具在子进程，令牌撤销留在 runner 后置步骤。

若把鉴权并入准备、把清理只放进 `finally`，最直接的故障是“无权限的运行已经创建分支”或“主进程崩溃后令牌仍未撤销”。

## 核心组件逐一拆解

### 类型骨架：联合上下文与执行结果

读图目标：看清哪些约束由 TypeScript 类型保证，哪些仍要在运行时检查。

```mermaid
classDiagram
    accTitle: 关键类型之间的联合与依赖关系
    class GitHubContext {
        <<union>>
        +string eventName
        +object inputs
    }
    class ParsedGitHubContext {
        +number entityNumber
        +boolean isPR
        +object payload
    }
    class AutomationContext {
        +object payload
    }
    class BranchInfo {
        +string baseBranch
        +string currentBranch
        +string claudeBranch
    }
    class ClaudeOptions {
        +string claudeArgs
        +string disallowedTools
        +string fallbackPermissionMode
    }
    class ParsedSdkOptions {
        +object sdkOptions
        +boolean hasJsonSchema
        +string fallbackPermissionMode
    }
    class ClaudeRunResult {
        +string conclusion
        +string executionFile
        +string sessionId
        +string structuredOutput
    }
    ParsedGitHubContext ..> GitHubContext : 联合成员
    AutomationContext ..> GitHubContext : 联合成员
    ParsedGitHubContext ..> BranchInfo : 分支准备
    ClaudeOptions ..> ParsedSdkOptions : parseSdkOptions
    ParsedSdkOptions ..> ClaudeRunResult : runClaudeWithSdk
```

这张图映射的是真实类型，不是虚构的类层级：`GitHubContext` 是 `ParsedGitHubContext | AutomationContext` 的联合类型，`isEntityContext` 是类型守卫；`ClaudeOptions` 由 `parseSdkOptions` 转成 `ParsedSdkOptions`，再交给 `runClaudeWithSdk` 产出 `ClaudeRunResult`。类型保证了“未收窄前不能访问 `entityNumber`”和“`conclusion` 只能是 success/failure”，但 `parseGitHubContext` 对 webhook payload 使用了类型断言，payload 的实际形状、写权限、分支名合法性和 token 范围都要靠运行时检查。

```ts
// src/github/context.ts（节选）：联合类型与类型守卫
export type GitHubContext = ParsedGitHubContext | AutomationContext;

export function isEntityContext(
  context: GitHubContext,
): context is ParsedGitHubContext {
  return ENTITY_EVENT_NAMES.includes(context.eventName as EntityEventName);
}

// base-action/src/run-claude-sdk.ts（节选）：结论是受限联合
export type ClaudeRunResult = {
  executionFile?: string;
  sessionId?: string;
  conclusion: "success" | "failure";
  structuredOutput?: string;
};
```

```mermaid
classDiagram
  accTitle: 编译期约束与运行时校验
  class N0["isEntityContext"]
  class N1["entityNumber"]
  class N2["写权限与触发检查"]
  class N3["ClaudeRunResult"]
  class N4["runClaudeWithSdk"]
  N0 ..> N1 : 不校验 entityNumber
  N0 ..> N2 : 不替代运行时检查
  N3 ..> N4 : 仅约束结果形状
  N4 ..> N3 : 运行时校验字段
```

`isEntityContext` 只保证编译期收窄，不校验 payload 是否真的带有 `entityNumber`；写权限与触发检查仍要运行时执行。`ClaudeRunResult` 也只约束结果形状，`is_error`、`maxTurns` 与 structured output 由 `runClaudeWithSdk` 运行时校验。

### 子系统一：控制面

控制面把“谁可以触发”和“这次要做什么”分开：入口与访问控制决定是否继续，模式准备决定如何构造 prompt、分支与工具。

#### 组件 A：统一入口与上下文

读图目标：看清 `run.ts` 的阶段顺序、提前退出路径，以及哪些工作必须留到 `finally`。

```mermaid
flowchart TD
    accTitle: run.ts 的阶段顺序与提前退出路径
    A([读取事件与输入]):::entry --> B[解析 GitHubContext]:::core
    B --> C[换取 GitHub token]:::core
    C --> D{触发条件满足}:::warn
    D -->|否| E([跳过并保留令牌输出]):::warn
    D -->|是| F[准备模式与分支]:::core
    F --> G[运行 Claude 并写输出]:::core
    G --> H[finally 清理与评论]:::ok
```

`run.ts` 是一个单进程编排器，但内部仍有明确的阶段状态：`prepareCompleted` 决定错误应归因到准备还是执行，`hadSession` 决定是否发布缓冲的行内评论，`restoreSessionFiles` 保存会话结束后的恢复函数。图中 `D` 不满足时不是简单退出：它仍要输出 `github_token`，让后续的 `always()` 步骤知道是否有令牌需要撤销；随后 `finally` 运行，但由于没有 `commentId` 和 `executionFile`，不会创建评论或摘要。

```ts
// src/entrypoints/run.ts（节选）：初始化、跳过与写权限检查
context = parseGitHubContext();
const modeName = detectMode(context);
try {
  githubToken = await setupGitHubToken();
} catch (error) {
  if (error instanceof WorkflowValidationSkipError) {
    // 工作流尚未合并到默认分支：这是跳过，不是失败
    core.setOutput("skipped_due_to_workflow_validation_mismatch", "true");
    return;
  }
  throw error;
}
octokit = createOctokit(githubToken);
process.env.GITHUB_TOKEN = githubToken;
process.env.GH_TOKEN = githubToken;
if (isEntityContext(context) || isWorkflowRunEvent(context)) {
  const hasWritePermissions = await checkWritePermissions(
    octokit.rest,
    context,
    context.inputs.allowedNonWriteUsers,
    !!process.env.OVERRIDE_GITHUB_TOKEN,
  );
  // 没有写权限就不进入准备阶段，避免用令牌处理不可信输入
  if (!hasWritePermissions) {
    throw new Error("Actor does not have write permissions to the repository");
  }
}
```

```mermaid
flowchart TD
  accTitle: skip 如何避免撤销未签发令牌
  N0["detectMode"]
  N1["事件"]
  N2["分支与模型调用"]
  N3["skip"]
  N4["job 失败"]
  N5["显式输出"]
  N6["githubToken"]
  N7["撤销步骤"]
  N0 -->|"只分类事件"| N1
  N0 -->|"不创建分支、不调用模型"| N2
  N3 -->|"转成显式输出"| N5
  N3 -->|"不转为 job 失败"| N4
  N3 -->|"githubToken 为空"| N6
  N5 -->|"输出为空则跳过"| N7
  N6 -->|"无令牌可撤销"| N7
```

这段代码守住“先鉴权后执行”：`detectMode` 只分类事件，不创建分支、不调用模型；skip 被转成显式输出而非 job 失败。若 skip 返回，`githubToken` 为空，撤销步骤因输出为空而跳过，避免撤销未签发的令牌。

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 单进程分阶段，阶段变量显式；本地恢复在 `finally`，令牌撤销在进程外 `always()`。 |
| 不变量与防故障 | 鉴权/触发判断先于 checkout 与模型调用；防止无权限运行创建分支，防止 skip 被当失败重试或误撤销。 |
| 可迁移实践 | 适用“事件触发 + 持有写凭据”的 CI Agent；代价是阶段变量与清理顺序需维护；更简单替代是单脚本串行，但必须保留“先鉴权”契约。 |
| 最小契约与边界测试 | 任何 prepare 前必须完成鉴权与触发判定；无写权限 actor → 不创建分支、不启动 Claude；skip → 输出跳过标记且不撤销令牌。 |

#### 组件 B：模式策略与 Prompt 构造

读图目标：看清一个事件如何在 `track_progress`、显式 `prompt` 与触发短语之间选择模式。

```mermaid
flowchart TD
    accTitle: 事件如何选择 tag 与 agent 模式
    A([收到事件]):::entry --> B{有 track_progress}:::warn
    B -->|是| C[强制 tag 模式]:::core
    B -->|否| D{有显式 prompt}:::core
    D -->|是| E[agent 模式]:::ok
    D -->|否| F{命中触发短语}:::warn
    F -->|是| G[tag 模式]:::ok
    F -->|否| H([不触发]):::warn
```

`tag` 模式面向“人在 issue/PR 里发话”：评论、review、issue 打开/指派/打标签等事件先过 `checkContainsTrigger`，然后创建跟踪评论、读取 GitHub 数据、准备分支，并把评论 ID 写入 MCP 配置。`agent` 模式面向“工作流里写死一段 prompt”：跳过 mention 检查与跟踪评论，直接写 prompt 文件，适合定时修复、发布后检查等自动化。`track_progress` 是例外开关：对受支持的 PR/issue 事件强制走 `tag`，以便保留进度评论与 GitHub 上下文。

```ts
// src/modes/detector.ts（节选）：模式选择的优先级
export function detectMode(context: GitHubContext): AutoDetectedMode {
  if (context.inputs.trackProgress && isEntityContext(context)) {
    if (isPullRequestEvent(context) || isIssuesEvent(context) ||
        isIssueCommentEvent(context) || isPullRequestReviewCommentEvent(context) ||
        isPullRequestReviewEvent(context)) {
      return "tag";
    }
  }
  if (isEntityContext(context)) {
    if (isIssueCommentEvent(context) || isPullRequestReviewCommentEvent(context) ||
        isPullRequestReviewEvent(context)) {
      // 显式 prompt 优先于 @claude 触发，走无跟踪评论的 agent 模式
      if (context.inputs.prompt) return "agent";
      if (checkContainsTrigger(context)) return "tag";
    }
  }
  return "agent";
}
```

这段逻辑的边界是“事件类型 + 输入优先级”，不是模型判断：同一 `issue_comment` 带 `prompt` 走 `agent`，只带 `@claude` 走 `tag`。`tag` 准备还会创建跟踪评论；`agent` 没有这条评论反馈路径，失败只能看日志与输出。

```ts
// src/modes/tag/index.ts（节选）：tag 模式的工具白名单与权限模式
const tagModeTools = [
  "Glob", "Grep", "LS", "Read",
  "mcp__github_comment__update_claude_comment",
  "mcp__github_ci__get_ci_status",
  "mcp__github_ci__get_workflow_run_details",
  "mcp__github_ci__download_job_log",
  ...userAllowedMCPTools,
];

// 不直接授予 Edit/Write：交给 permission mode 限制在工作区内
if (!useApiCommitSigning) {
  tagModeTools.push(
    `Bash(${gitAddWrapper}:*)`,
    `Bash(${gitCommitWrapper}:*)`,
    `Bash(${gitPushWrapper}:*)`,
    `Bash(${gitRmWrapper}:*)`,
  );
} else {
  tagModeTools.push(
    "mcp__github_file_ops__commit_files",
    "mcp__github_file_ops__delete_files",
  );
}

const permissionMode = defaultsToAutoMode() ? "auto" : "acceptEdits";
claudeArgs += ` --permission-mode ${permissionMode} --allowedTools "${tagModeTools.join(",")}"`;
```

`tagModeTools` 按需授予能力：只读搜索、评论更新、CI 查询与受限 git wrapper 是固定项；提交签名开启时改用 file-ops MCP。用户追加的 `claude_args` 最后拼接，其中的 `--permission-mode` 会覆盖默认值，审计时要看最终拼接结果。

| 维度 | `tag` 模式 | `agent` 模式 |
| --- | --- | --- |
| 典型触发 | `@claude`、指派、标签、`track_progress` | 显式 `prompt` 输入 |
| 跟踪评论 | 创建并更新 tracking comment | 不创建 |
| 分支 | `setupBranch` 选择 PR head 或新建分支 | 当前分支/`CLAUDE_BRANCH`，不自动建分支 |
| 工具面 | 固定只读工具 + 评论/CI + git wrapper 或 file-ops | 完全由 `claude_args` 的 allowlist 决定 |
| 失败反馈 | 普通准备异常可由 `finally` 更新跟踪评论；`setupBranch`/`createPrompt` 内的 `process.exit(1)` 会跳过清理 | 无跟踪评论；主要依赖日志、execution file 与 outputs |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 模式只决定准备策略，执行层保持通用；事件分类是纯函数。 |
| 不变量与防故障 | `tag` 保留跟踪评论与受限 git 路径；`agent` 不获得评论写权限，防止自动化任务误用交互权限。 |
| 可迁移实践 | 适用“人类触发 + 自动化触发”双入口；代价是两套 prepare 的维护面；更简单的替代是只保留 `agent`，但失去评论跟踪。 |
| 最小契约与边界测试 | 任何 prepare 前必须完成模式判定；同一 `issue_comment` 带 prompt → `agent`，不带 prompt 且命中 `@claude` → `tag`；不支持的 `track_progress` 事件 → 明确抛错。 |

#### 子系统一的设计与实践

**设计与实践**

- **分工**：`run.ts` 管阶段与错误归因，`detector`/`prepare` 管业务策略。
- **共同保证**：未授权不准备、未触发不执行、准备结果可审计。
- **取舍与迁移**：GitHub 上下文集中在控制面，准备函数较重；可迁移为“先判能否开始，再决定做什么”，更简单可只支持 `agent`，代价是失去 `@claude` 交互。
- **边界测试**：无写权限 actor 触发 → 不创建分支、不启动 Claude；不支持的 `track_progress` 事件 → 明确失败。

### 子系统二：执行面

执行面把“模型怎么跑”与“GitHub 上怎么用工具”分开：前者由 `base-action` 适配 Agent SDK，后者由 MCP 配置与子进程承担。

#### 组件 C：Claude 执行适配

读图目标：看清 prompt 如何进入 SDK、消息如何被消费、成功与失败如何收敛成 `ClaudeRunResult`。

```mermaid
sequenceDiagram
    accTitle: SDK 如何消费消息并收敛结果
    participant R as run.ts
    participant B as base-action
    participant S as Agent SDK
    participant C as Claude CLI
    participant F as 执行文件
    R->>B: runClaude 提示词与选项
    B->>S: query 启动会话
    S->>C: 启动 CLI 子进程
    C-->>S: system init
    S-->>B: 初始化消息
    B->>B: 释放挂起提示
    alt 收到 result
        C-->>S: 最终结果
        S-->>B: result 消息
        B->>F: 写入全部消息
        B-->>R: 返回结论与会话标识
    else SDK 抛错
        B->>F: 写入已收集消息
        B-->>R: 抛出错误
    end
```

`base-action` 只负责执行适配，不碰 GitHub 权限、分支或 PR 配置。它把 `ClaudeOptions` 解析成 SDK 选项，创建 prompt（有用户请求文件时用多块消息，便于 slash command），然后以 `for await` 消费 `SDKMessage`。收到 `system/init` 时记录 session，并在需要时释放挂起的 prompt；收到 `result` 时主动 `break`，因为源码注释明确指出某些 workflow 上下文中迭代器不会自行关闭。失败路径会把已经收集的消息写入 execution file，再抛出错误，保证排障信息不丢。

```ts
// base-action/src/run-claude-sdk.ts（节选）：消息消费与结果收敛
const session = query({ prompt, options: sdkOptions });
try {
  for await (const message of session) {
    messages.push(message);
    if (message.type === "system" && message.subtype === "init") {
      releasePrompt();
    }
    if (message.type === "result") {
      resultMessage = message as SDKResultMessage;
      // 某些 workflow 下迭代器不会自行关闭，收到 result 后主动 break
      break;
    }
  }
} catch (error) {
  // 失败也保留已收集消息，便于排查
  await writeExecutionFile(messages);
  throw new Error(`SDK execution error: ${error}`);
} finally {
  releasePrompt();
}

const isSuccess = resultMessage.subtype === "success" && !resultMessage.is_error;
result.conclusion = isSuccess ? "success" : "failure";
```

结果收敛是 fail-closed 的：`subtype: "success"` 但 `is_error: true` 判失败；超 `maxTurns` 或缺少 `structured_output` 也会失败。默认 `showFullOutput` 关闭，日志只保留 init/result 安全摘要；SDK 内部实现不在本仓库，材料未说明。

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 执行适配与 GitHub 策略解耦，结果用受限联合表示。 |
| 不变量与防故障 | 异常也要写 execution file；成功结论必须通过 `is_error`、maxTurns 与 structured output 校验，防止绿色误报与诊断丢失。 |
| 可迁移实践 | 适用多轮工具调用的 Agent 运行时；代价是消息全量驻留内存；更简单的替代是只取最终文本，但会丢诊断。 |
| 最小契约与边界测试 | `result` 是终止信号，异常路径保留已收集消息；SDK 抛错 → 仍写 execution file 并抛错；`is_error:true` 或超 maxTurns → `failure`。 |

#### 组件 D：MCP 工具面

读图目标：看清哪些条件会让一个 MCP server 被加入配置，以及为什么“工具白名单”和“server 安装”必须一致。

```mermaid
flowchart TD
    accTitle: MCP 服务如何按模式与工具白名单装配
    A([allowedTools 与模式]):::entry --> B{tag 模式}:::core
    B -->|是| C[注入评论服务]:::core
    B -->|否| D{允许评论工具}:::warn
    D -->|是| C
    D -->|否| E[跳过评论服务]:::warn
    C --> F{PR 且需要 CI}:::core
    F -->|是| G[校验权限后加入]:::ok
    F -->|否| H[仅保留基础服务]:::warn
```

`prepareMcpConfig` 不启动 server，只生成 `mcpServers` JSON；真正的启动由 Claude CLI 根据配置完成。因此图中的 `C`/`G` 是“写入配置”而不是“已运行”。每个 server 的配置都带 `command`、`args` 和最小环境：Bun server 读取动作目录下的 `bunfig.toml` 与 `tsconfig`，避免被工作区的 Bun 配置劫持；GitHub 官方 MCP server 使用固定 digest 的 Docker 镜像。`github_ci` 使用 workflow 的 `DEFAULT_WORKFLOW_TOKEN` 而不是 App token，并在安装前用一次 API 调用确认 `actions:read` 权限；没有权限时只告警并跳过。

```ts
// src/mcp/install-mcp-server.ts（节选）：PR 行内评论服务的条件装配
if (isEntityContext(context) && context.isPR &&
    (hasGitHubMcpTools || hasInlineCommentTools)) {
  baseMcpConfig.mcpServers.github_inline_comment = {
    command: "bun",
    args: bunServerArgs("src/mcp/github-inline-comment-server.ts"),
    env: {
      ...bunServerEnv,
      GITHUB_TOKEN: githubToken,
      REPO_OWNER: owner,
      REPO_NAME: repo,
      PR_NUMBER: context.entityNumber?.toString() || "",
      GITHUB_API_URL: GITHUB_API_URL,
      CLASSIFY_INLINE_COMMENTS: context.inputs.classifyInlineComments ? "true" : "false",
    },
  };
}
```

==工具授权与 MCP server 装配必须同源==：`parseAllowedTools` 与 SDK 的 `parseClaudeArgsToExtraArgs` 不一致时，会出现“已授权但未安装”或相反情况。行内评论另走缓冲，会话结束后再决定发布。

| 服务 | 加入条件 | 令牌来源 | 主要用途 |
| --- | --- | --- | --- |
| `github_comment` | `tag` 模式，或 `agent` 显式允许评论工具 | App/override token | 更新跟踪评论 |
| `github_inline_comment` | PR 且允许 GitHub 或行内评论工具 | App/override token | 写 PR 行内评论，可缓冲 |
| `github_file_ops` | 启用 `use_commit_signing` | App/override token | 通过 API 提交/删除文件 |
| `github_ci` | PR、有 workflow token、允许 CI 工具且具备 `actions:read` | `DEFAULT_WORKFLOW_TOKEN` | 查询 CI、下载日志 |
| `github` | 显式允许 `mcp__github__*` | App/override token | 固定 digest 的 Docker GitHub MCP |
| 失败行为 | 装配异常时 `core.setFailed` 并 `process.exit(1)`；缺 `actions:read` 只跳过 CI 服务 | — | 影响准备阶段或单个服务 |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 工具白名单决定 server 配置，server 是配置中的子进程。 |
| 不变量与防故障 | 安装与授权同源；`github_ci` 只用 workflow token；未确认行内评论不发布，防止越权与误发评论。 |
| 可迁移实践 | 适用工具面可枚举的 Agent；代价是 shell 解析一致性与多进程配置；更简单的替代是单 server，但必须保留 allowlist 同源。 |
| 最小契约与边界测试 | 只授权 `mcp__github__get_commit` → 仅安装 `github` server；缺 `actions:read` → 跳过 CI server 并告警。 |

#### 子系统二的设计与实践

**设计与实践**

- **分工**：`base-action` 把 SDK 异步消息收敛成稳定结果，MCP 层把 GitHub 能力拆成按需子进程。
- **共同保证**：工具面可枚举、可裁剪、可审计；结果 fail-closed。
- **取舍与迁移**：子进程、配置合并与 shell 解析增加复杂度；可迁移为“工具注册表”单一事实源，更简单可进程内调 Octokit，但失去隔离。
- **边界测试**：未授权工具 → 不出现对应 server；SDK 抛错 → 仍写 execution file。

### 子系统三：边界面

边界面处理的是“Claude 会话能改变什么，以及会话结束后谁恢复信任”。它不阻止 Claude 在工具权限内工作，而是阻止它把 runner 后续步骤信任的文件、配置和令牌带出边界。

#### 组件 E：安全守卫与生命周期

读图目标：看清一次 PR 运行在会话前后分别恢复哪些东西，以及为什么“不可信 PR 的配置来源”要单独判断。

```mermaid
flowchart TD
    accTitle: 会话前后的安全边界如何闭合
    A([PR 准备完成]):::entry --> B{作者可信}:::warn
    B -->|否| C[选默认分支配置]:::core
    B -->|是| D[选 PR base 配置]:::core
    C --> E[恢复敏感路径]:::core
    D --> E
    E --> F[会话文件快照]:::store
    F --> G[运行 Claude 会话]:::async
    G --> H[恢复快照并清理令牌]:::ok
```

图中的 `E` 发生在 Claude 与插件启动之前：动作把 `.claude/`、`.mcp.json`、`.claude.json`、`.gitmodules`、`.ripgreprc`、`CLAUDE.md`、`CLAUDE.local.md`、`AGENTS.md`、`.husky/` 这些“PR 可改且 CLI 启动会读”的路径从可信分支恢复；PR 版本被快照到 `.claude-pr/`，只供审查，不参与执行。随后 `F` 在会话开始前记录 `GITHUB_ENV`、`GITHUB_PATH`、git 配置、`GITHUB_OUTPUT` 和 `GITHUB_STEP_SUMMARY` 的内容、权限、属主与符号链接状态；`G` 结束后，`H` 恢复这些文件并隐藏/还原 git 凭据。令牌撤销不在这里，而在 `action.yml` 的 `always()` 步骤。

```ts
// src/github/operations/config-branch.ts：不可信 PR 的配置来源选择
export function chooseConfigBranch(
  context: ParsedGitHubContext,
  baseBranch: string,
  isAuthorUntrusted: boolean,
  isFork?: boolean,
): string {
  const { payload, repository, inputs } = context;
  const { user } = "pull_request" in payload ? payload.pull_request : payload.issue;
  const isSameRepository = "pull_request" in payload
    ? payload.pull_request.head.repo?.full_name?.toLowerCase() ===
      repository.full_name.toLowerCase()
    : isFork === false;
  const { default_branch: defaultBranch } = repository;
  // PR 作者可以改 head 分支名，不能把它当成可信 base_branch
  const inputBranch = "pull_request" in payload &&
    payload.pull_request.head.ref === inputs.baseBranch ? undefined : inputs.baseBranch;
  if (!isAuthorUntrusted ||
      (isSameRepository && user?.type === "Bot" && !FORK_BRANCH.test(baseBranch)) ||
      (defaultBranch && baseBranch === defaultBranch)) {
    return baseBranch;
  }
  const branch = inputBranch || defaultBranch;
  if (!branch) {
    throw new Error("Could not find the repository's default branch in the event. Set the base_branch input to the branch to take Claude's config from.");
  }
  validateBranchName(branch);
  return branch;
}
```

这段函数的决策点是“谁写的代码”，不是“PR 指向哪个分支”。作者无写权限且 PR 指向非默认分支时，配置来源退到默认分支或固定 `base_branch`；若 `base_branch` 等于 PR head 分支名则忽略，因为作者能改它。`validateBranchName` 是运行时检查。

```ts
// src/github/operations/restore-config.ts（节选）：先备份 PR 版本，再删除并恢复
for (const p of SENSITIVE_PATHS) {
  if (lstatSync(p, { throwIfNoEntry: false })) {
    snapshotSensitivePath(p, `.claude-pr/${p}`, workTreeRealPath, tracked);
  }
}
if (existsSync(".claude-pr")) {
  renamePackageJsonCopies(Buffer.from(".claude-pr"));
  ensureClaudePrExcludedFromGit();
}

// 先删除再 fetch，避免 PR 控制的 .gitmodules 触发子模块拉取或凭据提示
for (const p of SENSITIVE_PATHS) {
  rmSync(p, { recursive: true, force: true });
}
fetchBranch(baseBranch);

const ref = `refs/remotes/origin/${baseBranch}`;
const { removed, putBack } = useAttributesFrom(ref);
try {
  for (const p of SENSITIVE_PATHS) checkOutPath(ref, baseBranch, p);
  // 后续还会检查 gitattributes 过滤器是否改写了恢复文件
} finally {
  putBack();
  unstageSensitivePaths(removed.length > 0);
}
```

```mermaid
flowchart TD
  accTitle: 恢复流程如何隔离两类风险
  N0[".gitmodules"]
  N1["fetchBranch"]
  N2["子模块"]
  N3["凭据提示或意外网络行为"]
  N4[".gitattributes 过滤器"]
  N5["运行停止"]
  N6["半恢复内容"]
  N0 -->|"先删除再拉取"| N1
  N1 -->|"递归拉取子模块"| N2
  N2 -->|"可能触发"| N3
  N1 -->|"恢复后检查"| N4
  N4 -->|"过滤器不一致则停止"| N5
  N5 -->|"避免提交半恢复内容"| N6
```

先删除再 `fetchBranch` 有明确原因：PR 可以控制 `.gitmodules`，若 git 在 fetch 时递归拉取子模块，可能触发凭据提示或意外网络行为。恢复后还会检查 `.gitattributes` 过滤器；若可信分支的过滤器改写了文件而 PR 给出不同过滤器，运行停止，避免提交半恢复内容。

| 保护对象 | 攻击面 | 处理方式 | 边界 |
| --- | --- | --- | --- |
| `.claude/`、`.mcp.json` 等 | PR 作者放置 hook、MCP server、`apiKeyHelper` | 从可信分支整体恢复，PR 版本移到 `.claude-pr/` | 只覆盖固定路径，不覆盖 `package.json`、`Makefile` 等其余工作树 |
| `GITHUB_ENV`、`GITHUB_PATH`、git 配置 | 会话通过 Bash 修改后续步骤信任的文件 | 会话前快照，结束后按内容/权限/属主/链接恢复 | 会话运行中的命令可停止动作或改后续代码；不是 sandbox |
| git hooks 与 git 程序 | PR 通过 `.gitmodules`、`core.hooksPath` 等执行代码 | 禁用 hooks/fsmonitor，限制 `safe.bareRepository`，检查 git 配置 | 恢复失败会再次删除敏感路径并抛出；代码以 runner 用户运行时仍可绕过，强杀时可能来不及恢复 |
| 行内评论 buffer | 子代理探测工具产生测试评论 | 未确认调用缓存，会话结束后分类/确认再发布 | 分类依赖 Anthropic API；不可用时按 `confirmed !== false` 回退 |

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 配置与代码分离，会话信任文件快照，进程外撤销。 |
| 不变量与防故障 | PR 版本不参与 CLI 启动；恢复失败不提交；防止配置型 RCE 与后续步骤被篡改。 |
| 可迁移实践 | 适用“工作区可写 + 后续步骤信任环境”的 runner；代价是文件复制、权限与过滤器检查；更简单的替代是禁止 PR 改配置，但损失正常演进。 |
| 最小契约与边界测试 | 会话前建立快照，恢复先于动作再次运行 git；PR 改 `.claude/settings.json` 为 hook → 会话读 base 版本，`.claude-pr/` 保留原文件；会话写 `GITHUB_OUTPUT` → 被丢弃并告警。 |

#### 子系统三的设计与实践

**设计与实践**

- **分工**：配置回滚管“启动前读什么”，会话快照管“运行后留下什么”，`always()` 管“进程死了谁收尾”。
- **共同保证**：后续步骤看到的信任状态可控；恢复失败宁可不提交。
- **取舍与迁移**：文件复制、权限与过滤器检查增加复杂度，PR 改 `.claude/` 会被回滚；可迁移为“信任文件清单 + 恢复告警”，更简单只做权限检查，但防不住配置型 RCE。
- **边界测试**：PR 恶意 hook → 被 base 版本覆盖；会话写 `GITHUB_OUTPUT` → 被丢弃并告警；强杀时 `always()` 不可达 → 人工检查。

## 核心运行链路

### 链路一：启动与鉴权

读图目标：从 runner 启动到 Octokit 可用，标出同步等待、外部交换和 skip 分支。

```mermaid
sequenceDiagram
    accTitle: 从事件到可调用 GitHub API 的鉴权时序
    participant R as Runner
    participant O as run.ts
    participant T as token.ts
    participant G as GitHub
    participant A as Anthropic
    participant K as Octokit
    R->>O: 启动并注入事件环境
    O->>O: 解析上下文与模式
    O->>T: setupGitHubToken
    T->>G: 请求 OIDC 令牌
    G-->>T: OIDC JWT
    T->>A: 换取 App Token
    alt 工作流校验失败
        A-->>T: workflow_not_found
        T-->>O: 抛出跳过异常
        O-->>R: 输出跳过标记并返回
    else 换取成功
        A-->>T: 短期 App Token
        T-->>O: 返回令牌
        O->>K: 创建客户端并设置环境令牌
        K->>G: 检查写权限
        G-->>K: 权限结果
        K-->>O: 权限通过
        O->>O: 检查触发条件
    end
```

这条链路有三个同步等待点：获取 OIDC JWT、调用 Anthropic 的 token exchange、调用 GitHub 检查权限。令牌交换成功后，`run.ts` 把 App token 写入 `GITHUB_TOKEN` 与 `GH_TOKEN` 环境变量，后续 MCP server 和 git 命令从这里取凭据；同时 `core.setSecret` 防止令牌在日志中明文出现。若交换返回 `workflow_not_found_on_default_branch` 或 401 的 workflow validation 错误，`token.ts` 抛出 `WorkflowValidationSkipError`，入口写入 skip 输出并返回；该路径不会创建分支、不会启动 Claude，也不会撤销一个不存在的令牌。

```ts
// src/entrypoints/run.ts（节选）：触发判断与未触发时的输出
const containsTrigger =
  modeName === "tag"
    ? isEntityContext(context) && checkContainsTrigger(context)
    : !!context.inputs?.prompt &&
      !(isEntityContext(context) && isModeration(context));

if (!containsTrigger) {
  console.log("No trigger found, skipping remaining steps");
  // 仍然输出令牌，让 always() 撤销步骤能判断是否需要回收
  core.setOutput("github_token", githubToken);
  return;
}
```

未触发路径的关键是“输出令牌但不进入准备”：`finally` 仍执行，但缺少评论/执行文件状态时不会更新评论或摘要。`action.yml` 的撤销步骤看到 `github_token` 非空时调用 `/installation/token` DELETE；skip 路径则因令牌未签发而跳过。

### 链路二：`tag` 模式的可见结果

读图目标：从一条 `@claude` 评论追到分支、prompt、MCP 调用和最终评论，标出不可信 PR 的配置恢复插入点。

```mermaid
sequenceDiagram
    accTitle: tag 模式从评论到提交与评论的时序
    participant O as run.ts
    participant T as tag 准备
    participant G as GitHub API
    participant P as Prompt 文件
    participant S as Agent SDK
    participant M as MCP 服务
    participant C as 跟踪评论
    O->>T: prepareTagMode
    T->>G: 创建初始评论并取上下文
    T->>G: 创建或选择分支
    T->>P: 写入 prompt 与用户请求
    T-->>O: 返回评论标识与工具参数
    opt PR 运行
        O->>G: 拉取配置分支
        O->>O: 恢复敏感路径
    end
    O->>S: runClaude 提示词与选项
    S->>M: 调用评论或文件工具
    M->>G: 更新评论或提交
    S-->>O: 返回结果与执行文件
    O->>C: 更新最终状态与分支链接
    O->>O: 写摘要与输出
```

`tag` 准备先创建初始跟踪评论，再取 issue/PR、评论、diff 与 CI 数据，随后 `setupBranch` 决定是复用 PR head 还是创建 `claude/...` 分支；`createPrompt` 把上下文写入 `RUNNER_TEMP/claude-prompts/claude-prompt.txt`，并把触发者本人的请求单独写入 `claude-user-request.txt`，让 CLI 能识别 slash command。`prepareTagMode` 返回后，`run.ts` 在进入 SDK 前进行 PR 的配置恢复；不可信 checkout 还会恢复工具配置并生成 deny rules。最终评论由 `updateCommentLink` 在 `finally` 中更新，分支链接和 PR 创建链接都来自这里。

```ts
// src/entrypoints/update-comment-link.ts（节选）：最终评论与分支链接
const { shouldDeleteBranch, branchLink } = await checkAndCommitOrDeleteBranch(
  octokit,
  owner,
  repo,
  claudeBranch,
  baseBranch,
  useCommitSigning,
  restoredConfigPaths,
);

// 只有新建分支且确实有差异时，才生成“创建 PR”的 compare 链接
if (claudeBranch && !shouldDeleteBranch) {
  const { data: comparison } = await octokit.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${baseBranch}...${claudeBranch}`,
  });
  if (comparison.total_commits > 0 || (comparison.files && comparison.files.length > 0)) {
    const prUrl = `${serverUrl}/${owner}/${repo}/compare/${encodeBranchNameForUrl(baseBranch)}...${encodeBranchNameForUrl(claudeBranch)}?quick_pull=1`;
    prLink = `\n[Create a PR](${prUrl})`;
  }
}
```

评论更新为成功/失败与分支链接，step summary 写入执行报告，outputs 暴露 `execution_file`、`session_id`、`conclusion`。PR 链接只是 compare 页面，动作不自动建 PR；`restoredConfigPaths` 传给清理逻辑，避免把恢复的配置提交回作者分支。

### 链路三：失败、取消与清理

读图目标：看清 SDK 抛错、作业取消与正常结束时，谁负责恢复文件、更新评论和撤销令牌。

```mermaid
sequenceDiagram
    accTitle: 会话失败或取消后谁负责恢复与撤销
    participant O as run.ts
    participant S as Agent SDK
    participant G as session-guard
    participant H as GitHub
    participant A as action.yml 清理
    O->>S: 启动会话
    alt SDK 抛错
        S-->>O: 抛出异常
        O->>G: 恢复会话文件快照
        O->>H: 更新评论为失败状态
        O->>O: 输出 conclusion 与 token
    else 运行被取消
        O->>G: 取消回调恢复快照
        O->>O: 输出 token 与结论
    end
    A->>A: 删除会话凭据
    A->>H: 撤销令牌
```

正常结束时，`run.ts` 在 `finally` 中停止 workload identity、恢复会话文件、禁用 git hooks、更新跟踪评论、写 step summary、输出 `branch_name` 与 `github_token`，最后才发布缓冲的行内评论。异常路径会先设置 `prepareSuccess=false` 或保留 `claudeSuccess=false`，再进入同一 `finally`；因此“准备失败”和“执行失败”会在评论里显示不同归因。取消路径由 `onCancel` 回调恢复快照并输出令牌/结论，但文档明确指出：如果 runner 被强杀、作业使用 `container:` 或进程来不及响应，`finally` 与 `always()` 都可能不执行，材料未说明有额外的兜底。

```ts
// src/entrypoints/run.ts（节选）：会话结束后的 finally 清理
try {
  claudeResult = await runClaude(promptConfig.path, {
    claudeArgs: prepareResult.claudeArgs,
    disallowedTools: disallowedTools.join(","),
    model: process.env.ANTHROPIC_MODEL,
    pathToClaudeCodeExecutable: claudeExecutable,
    showFullOutput: process.env.INPUT_SHOW_FULL_OUTPUT,
    ...(modeName === "tag" && { fallbackPermissionMode: "acceptEdits" }),
  });
} finally {
  restoreSessionFiles();
  // 之后的动作 git 命令会持有作业凭据，hooks 必须关掉
  disableGitPrograms({ hooks: true });
  keepRevocationOn();
  restoreSessionFiles = undefined;
}
```

`run.ts` 管进程内状态与工作区恢复，`action.yml` 管进程外令牌撤销与 SSH key 清理。`keepRevocationOn` 在会话后把 skip 输出重置为 false；撤销依赖 `steps.run.outputs.github_token`，令牌必须在 `finally` 输出。

### 生命周期状态矩阵

读图目标：用状态机把“跳过、准备失败、会话失败、正常完成”区分开，避免把所有非成功路径都当成同一种失败。

```mermaid
stateDiagram-v2
    accTitle: 一次运行的生命周期与终止边界
    [*] --> 初始化
    初始化 --> 鉴权: 事件有效
    鉴权 --> 跳过: 工作流校验失败
    鉴权 --> 准备: 令牌就绪
    准备 --> 会话: 触发通过
    准备 --> 清理: 准备失败
    会话 --> 清理: 成功
    会话 --> 清理: 失败或取消
    会话 --> 未回收: 强杀或容器
    清理 --> 完成: 输出可见
    跳过 --> [*]
    完成 --> [*]
    未回收 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 初始化 | runner 启动并解析事件 | 尚未产生 GitHub 写副作用 | 检查事件名、workflow 权限、输入拼写 |
| 鉴权 | 请求 OIDC 并交换 App token | 令牌短期有效；OIDC 获取与交换最多 3 次退避，skip 不重试 | 普通错误看网络/API 状态；skip 则合并 workflow 到默认分支 |
| 跳过 | `workflow_not_found_on_default_branch` 等校验错误 | 不重试、不创建分支、不撤销令牌 | 将 workflow 合入默认分支后重跑 |
| 准备 | 触发通过，构造分支/评论/prompt/MCP | 可能创建分支、评论与临时文件；`tag` 的准备异常会把错误写回评论，但 `setupBranch` 等处的 `process.exit(1)` 会跳过清理 | 看跟踪评论与日志中的 prepare 错误 |
| 会话 | `runClaude` 执行 | 持有工作区与工具权限；无人工审批 | 看 `execution_file`、`show_full_output` 与 MCP 告警 |
| 清理 | `finally`、取消回调或后置步骤 | 恢复信任文件、输出令牌、撤销令牌 | 取消或超时后检查 `always()` 步骤；重跑需重新触发工作流 |
| 完成 | 输出与评论可见 | 结论可能是 success 或 failure | 用 `conclusion`、`execution_file` 和评论判断是否需要重跑 |
| 未回收 | `container:`、强杀或长时间 `git fetch` | 恢复与撤销可能都不执行 | 人工检查分支、runner 凭据与评论 |

## 关键机制与设计取舍

### 机制：OIDC 换取短期令牌

读图目标：看清令牌交换的重试、跳过与撤销三条路径，为什么 skip 不能按普通失败处理。

```mermaid
flowchart TD
    accTitle: 令牌交换的重试与跳过判定
    A([开始换取]):::entry --> B{已有覆盖令牌}:::warn
    B -->|是| C[直接使用]:::ok
    B -->|否| D[请求 OIDC 令牌]:::core
    D --> E{交换结果}:::core
    E -->|成功| F[登记 secret 并返回]:::ok
    E -->|校验失败| G[跳过且不重试]:::warn
    E -->|其他错误| H[退避重试]:::danger
```

动作默认不要求用户保存 GitHub App 私钥：它用 GitHub Actions 的 OIDC 身份向 Anthropic 的 token exchange 端点换取一个短期 App token。源码把两类失败分开：`workflow_not_found_on_default_branch` 或特定 401 消息属于“工作流还没合并到默认分支”，抛 `WorkflowValidationSkipError`；其他错误（包括非 skip 的 4xx、网络错误与 5xx）走 `retryWithBackoff`，最多尝试 3 次。这个分类很重要：如果 skip 被当成普通错误重试，会把一个预期内的首次配置场景放大成多次失败请求；如果 skip 也去撤销令牌，则会调用一个从未签发的令牌。若用户传了 `github_token`，则直接使用覆盖令牌，`action.yml` 的撤销步骤因 `inputs.github_token != ''` 而跳过，撤销责任转移给令牌提供方。

```ts
// src/github/token.ts（节选）：交换失败分类与跳过
if (!response.ok) {
  const responseJson = (await response.json()) as AppTokenExchangeErrorResponse;
  const message = getAppTokenExchangeErrorMessage(responseJson);
  if (isWorkflowValidationError(response.status, responseJson)) {
    // 工作流尚未合并到默认分支：不重试，交给入口转成 skip
    core.warning(`Skipping action due to workflow validation: ${message}`);
    throw new WorkflowValidationSkipError(message);
  }
  throw new Error(message);
}
// ...
const appToken = await retryWithBackoff(
  () => exchangeForAppToken(oidcToken, permissions),
  {
    // 只有 skip 不重试；网络错误与 5xx 才退避
    shouldRetry: (error) => !(error instanceof WorkflowValidationSkipError),
  },
);
core.setSecret(appToken);
return appToken;
```

OIDC 令牌用 `core.getIDToken("claude-code-github-action")` 获取，交换端点固定在 Anthropic 的 GitHub App 端点。撤销放在 `action.yml` 而非 `run.ts`，让主进程崩溃或取消后仍有回收路径；代价是令牌通过 step output 暴露。

### 机制：PR 配置回滚与可信来源选择

读图目标：看清所有 PR 为什么都要恢复配置，以及“作者可信度”如何决定从哪个分支恢复。

```mermaid
flowchart TD
    accTitle: 不可信 PR 的配置如何回到可信来源
    A([PR head 已检出]):::entry --> B{作者有写权限}:::warn
    B -->|是| C[选 PR base 配置]:::core
    B -->|否| D[选默认或 base_branch]:::core
    C --> E[备份并恢复敏感路径]:::core
    D --> E
    E --> F{不可信 checkout}:::warn
    F -->|是| G[生成拒绝规则]:::warn
    F -->|否| H[进入会话]:::ok
    G --> H
```

这里的核心判断是“代码作者是否有写权限”，而不是“触发者是否有写权限”。维护者可以触发一个外部贡献者的 PR，但 PR 代码仍然不可信；`getUntrustedPrDisallowedTools` 会查询 PR 作者权限，失败时按不可信处理，并把 `restrict_untrusted_prs` 的默认值视为开启。所有 PR 都会把固定敏感路径从可信分支恢复回来：可信作者或默认分支目标使用 PR base；不可信作者且目标不是默认分支时，改用 `base_branch` 或默认分支。PR 版本只放进 `.claude-pr/`。`restrict_untrusted_prs: false` 关闭不可信作者的工具限制与额外配置保护，但 base 配置恢复仍然存在。

```ts
// src/github/operations/restore-config.ts（节选）：敏感路径恢复前的删除顺序
for (const p of SENSITIVE_PATHS) {
  if (lstatSync(p, { throwIfNoEntry: false })) {
    snapshotSensitivePath(p, `.claude-pr/${p}`, workTreeRealPath, tracked);
  }
}
if (existsSync(".claude-pr")) {
  renamePackageJsonCopies(Buffer.from(".claude-pr"));
  ensureClaudePrExcludedFromGit();
}
// 先删除再 fetch，避免 PR 控制的 .gitmodules 触发子模块拉取
for (const p of SENSITIVE_PATHS) {
  rmSync(p, { recursive: true, force: true });
}
fetchBranch(baseBranch);
```

设计取舍是“整体替换，而不是枚举危险键”：hook、`apiKeyHelper`、MCP auto-approve 都可能执行代码，逐项封堵容易漏。代价是 PR 对 `.claude/` 的修改会被回滚，`git add -A` 可能把回滚一并提交；边界是只覆盖固定路径。::warning[宽泛的 Bash 规则等同于交出 runner 权限]

### 机制：MCP 工具面按需装配

读图目标：看清工具白名单如何影响 server 配置，以及 CI 服务为什么有独立的权限检查。

```mermaid
flowchart TD
    accTitle: MCP 服务与工具权限的装配路径
    A([claude_args 与模式]):::entry --> B[解析 allowedTools]:::core
    B --> C{tag 模式}:::core
    C -->|是| D[注入必需工具]:::core
    C -->|否| E[仅显式工具]:::warn
    D --> G{PR 且需要 CI}:::warn
    E --> G
    G -->|是| H[校验权限后加入]:::ok
    G -->|否| I[跳过 CI 服务]:::warn
```

`tag` 模式需要评论更新、CI 查询和受限 git 能力，因此 `prepareMcpConfig` 默认注入 `github_comment`，并在 PR 且权限满足时加入 `github_ci`；`agent` 模式只按 `claude_args` 的显式工具装配，避免自动化任务无意获得评论/CI 能力。`github_ci` 是唯一使用 workflow token 的服务：它需要 PR 上下文、`DEFAULT_WORKFLOW_TOKEN` 和 `actions:read`，安装前会调用一次 `listWorkflowRunsForRepo` 验证权限；失败时只告警并跳过，不会让整个动作失败。`github` 官方 server 只在显式允许 `mcp__github__*` 时以 Docker 方式加入，镜像使用固定 digest，避免标签漂移。

```ts
// src/mcp/install-mcp-server.ts（节选）：CI 服务权限校验
const shouldIncludeCIServer = (!isAgentMode || hasGitHubCITools) &&
  isEntityContext(context) && context.isPR && hasWorkflowToken;
if (shouldIncludeCIServer) {
  const actuallyHasPermission = await checkActionsReadPermission(
    process.env.DEFAULT_WORKFLOW_TOKEN || "",
    owner,
    repo,
  );
  if (!actuallyHasPermission) {
    core.warning(
      "The github_ci MCP server requires 'actions: read' permission. Skipping CI server installation.",
    );
  } else {
    baseMcpConfig.mcpServers.github_ci = {
      command: "bun",
      args: bunServerArgs("src/mcp/github-actions-server.ts"),
      env: {
        ...bunServerEnv,
        GITHUB_TOKEN: process.env.DEFAULT_WORKFLOW_TOKEN,
        REPO_OWNER: owner,
        REPO_NAME: repo,
        PR_NUMBER: context.entityNumber?.toString() || "",
        RUNNER_TEMP: process.env.RUNNER_TEMP || "/tmp",
      },
    };
  }
}
```

==工具授权与 MCP server 装配必须同源==：`parseAllowedTools` 与 SDK 的 `parseClaudeArgsToExtraArgs` 必须同源，源码注释指向 issue `#1357`。CI 服务只拿 workflow token；行内评论 `confirmed=false` 永不发布。

### 机制：SDK 结果收敛与失败归因

读图目标：看清 SDK 消息循环如何结束、execution file 何时写入，以及为什么“成功 subtype”仍可能被判失败。

```mermaid
flowchart TD
    accTitle: SDK 消息如何收敛为成功或失败
    A([启动 query]):::entry --> B{消息类型}:::core
    B -->|init| C[记录并收集]:::core
    B -->|其他| C
    C --> E{收到 result}:::warn
    E -->|否| B
    E -->|是| F[写执行文件]:::store
    F --> G{结果合法}:::warn
    G -->|是| H[返回成功]:::ok
    G -->|否| I[抛出失败]:::danger
```

`for await` 循环同时承担三件事：记录所有消息、在 `init` 时释放挂起的 prompt、在 `result` 时跳出。源码注释说明，某些 workflow 上下文中 `query()` 迭代器收到 `result` 后不会自行关闭，不主动 `break` 会导致 job 一直挂到 `timeout-minutes`，表现为“Claude 已经给出结论但 job 被取消且没有 execution file”。跳出后，`writeExecutionFile` 把消息数组写入 `RUNNER_TEMP/claude-execution-output.json`，随后才校验 `subtype`、`is_error`、`num_turns` 与 `structured_output`；任何一项不合法都抛错，避免 CI 出现误导性的绿色检查。

```ts
// base-action/src/run-claude-sdk.ts（节选）：结果校验与 fail-closed
const isSuccess = resultMessage.subtype === "success" && !resultMessage.is_error;

if (isSuccess && sdkOptions.maxTurns !== undefined &&
    resultMessage.num_turns > sdkOptions.maxTurns) {
  throw new Error(`Claude reported a successful result after ${resultMessage.num_turns} turns, exceeding the configured maximum of ${sdkOptions.maxTurns}`);
}

if (hasJsonSchema) {
  if (!isSuccess || !("structured_output" in resultMessage) ||
      !resultMessage.structured_output) {
    throw new Error("--json-schema was provided but Claude did not return structured_output");
  }
}

result.conclusion = isSuccess ? "success" : "failure";
```

设计判断是“把模型说成功与动作认为成功分开”：`subtype: "success"` 只是 SDK 消息类型，动作还要查 `is_error`、最大轮次与结构化输出。==模型报告成功不等于动作成功==；`showFullOutput` 默认关闭，避免把 token usage 或中间消息写进公开日志。

## 实践建议与设计启示

### 最小接入与运行边界

读图目标：把“仓库里需要哪些文件、runner 里发生什么、哪些调用出网”压缩成一张接入图。

```mermaid
flowchart TD
    accTitle: 最小接入需要哪些文件与运行步骤
    subgraph Repo[仓库]
        WF[workflow YAML]:::entry
        Checkout[actions checkout]:::core
        Action[claude-code-action]:::core
    end
    subgraph Runner[Runner]
        Bun[Bun 编排器]:::core
        CLI[Claude Code CLI]:::async
        MCP[MCP 子进程]:::async
    end
    WF --> Checkout --> Action --> Bun --> CLI --> MCP
```

接入只需一个 workflow、一次 checkout 和一个 action 步骤；动作内部安装固定版本的 Bun 与 Claude Code CLI，再按模式启动 MCP 子进程。`fetch-depth` 会影响 prompt 中的 diff 与历史；若使用 `pull_request_target` 或 `workflow_run`，不要在动作前把不可信 ref 检出到工作区根目录。::warning[不可信 ref 不应直接检出到工作区根目录]

```yaml
# 基于 examples/claude.yml 的最小接入；注释为讲解补充
name: Claude Code
on:
  issue_comment:
    types: [created]
permissions:
  contents: write
  pull-requests: write
  issues: write
  id-token: write       # 默认 App token 换取需要
  actions: read         # 读取 PR 的 CI 结果需要
jobs:
  claude:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 1
      - uses: anthropics/claude-code-action@v1
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

运行边界可以用部署图单独看：动作代码位于 runner 的 `GITHUB_ACTION_PATH`，工作区是仓库检出目录，prompt 与 execution file 位于 `RUNNER_TEMP`；MCP server 是 runner 内的子进程，GitHub 与模型提供方是外部网络服务。

```mermaid
flowchart TD
    accTitle: 动作在 runner 内外依赖哪些服务与存储
    subgraph Runner[GitHub Runner]
        Action[动作与 Bun 进程]:::core
        Workspace[(工作区)]:::store
        Temp[(临时目录)]:::store
        CLI[Claude Code CLI]:::async
        MCP[MCP 子进程]:::async
    end
    GH[GitHub API]:::external
    LLM[模型提供方]:::external
    Action --> Workspace
    Action --> Temp
    Action --> CLI
    CLI --> MCP
    CLI --> LLM
    MCP --> GH
    Action --> GH
```

部署边界里有三处容易被忽略：第一，动作自己的代码不在工作区，Claude 不应修改 `GITHUB_ACTION_PATH`；第二，MCP 子进程继承动作给它的最小环境，但 Bash 工具仍可能访问 runner 上的其他文件；第三，`actions/checkout` 默认会把凭据写进 git 配置，动作会在会话期间隐藏令牌并在结束后恢复，因此依赖 `origin` 凭据的后续步骤需要 `GH_TOKEN` 或自己的凭据。官方文档也明确提醒：这套机制不是 sandbox，能运行任意代码的 allow 规则等价于把 runner 用户权限交给代码。

### 选型：模式与鉴权

读图目标：先按事件选择 `tag`/`agent`，再按令牌来源与 fork 策略选择安全配置。

```mermaid
flowchart TD
    accTitle: 选择 tag 或 agent 模式
    A([选择运行模式]):::entry --> B{评论或审查事件}:::core
    B -->|是| C{有显式 prompt}:::warn
    C -->|是| D[agent 模式]:::ok
    C -->|否| E[tag 模式]:::ok
    B -->|否| F{有显式 prompt}:::warn
    F -->|是| D
    F -->|否| G[不触发]:::warn
```

模式选择的核心不是“哪个更强”，而是“谁决定任务文本”。`tag` 适合人类在 issue/PR 里发起、需要跟踪评论和 GitHub 上下文的场景；`agent` 适合工作流里固定 prompt、由定时器或上游事件驱动的场景。若需要 `tag` 的进度评论但又由自动化事件触发，可以使用 `track_progress`，但它只支持文档列出的 PR/issue 事件与动作，其他事件会在 `validateTrackProgressEvent` 中直接报错。

```mermaid
flowchart TD
    accTitle: 选择鉴权方式与 fork 策略
    A([选择鉴权与 PR 策略]):::entry --> B{已有 GitHub App 令牌}:::warn
    B -->|是| C[传 github_token 覆盖]:::ok
    B -->|否| D[使用 OIDC 换取]:::core
    D --> E{允许 fork PR}:::warn
    E -->|是| F[显式开启并限制权限]:::warn
    E -->|否| G[保持默认拒绝]:::ok
```

默认 App token 路径需要 `id-token: write`，令牌由 Anthropic 端点短期签发，动作结束后撤销；传 `github_token` 会覆盖这条路径，动作不再负责撤销，适合已有自定义 App 的组织。fork PR 默认跳过，`allow_fork_prs: "true"` 才会运行；即使开启，`restrict_untrusted_prs` 默认仍会拒绝在不可信作者 PR 上执行包管理器、测试运行器、解释器和 shell，并在 `claude_args` 给出未覆盖的 Bash 规则时告警。`allowed_bots` 与 `allowed_non_write_users` 都会削弱默认边界：前者在公开仓库上可能被外部 App 利用，后者只应在权限极小的 workflow 中使用，并优先传 `${{ secrets.GITHUB_TOKEN }}` 而不是静态 PAT。::principle[默认拒绝，显式放宽，并同步收紧 workflow 权限]

### 排障：症状到检查

读图目标：先按“没启动 / 被跳过 / 工具失败 / 结果不对”分流，再决定查日志、查权限还是查配置。

```mermaid
flowchart TD
    accTitle: 从可观察症状定位下一步检查
    A([症状]):::entry --> B{没有启动}:::warn
    B -->|是| C[查触发与写权限]:::core
    B -->|否| D{被跳过}:::warn
    D -->|是| E[查工作流校验]:::core
    D -->|否| F{工具调用失败}:::warn
    F -->|是| G[查工具白名单与权限]:::core
    F -->|否| H[查执行文件与评论更新]:::ok
```

| 症状 | 先看什么 | 处理 |
| --- | --- | --- |
| 没有评论、没有输出 | 日志是否有 `No trigger found` 或 `No trigger was met` | 检查 `trigger_phrase`、事件类型、actor 是否在 `allowed_non_write_users`；`pull_request` 事件只有 opened/synchronize/ready_for_review/reopened 等受支持动作 |
| 作业直接跳过 | `skipped_due_to_workflow_validation_mismatch=true` | 工作流尚未合并到默认分支，或 workflow 校验未通过；合并后重跑，不要把它当普通失败重试 |
| 报无写权限 | `Actor does not have write permissions` | 检查触发者、`workflow_run` 上游 actor、bot 白名单；`allowed_non_write_users` 只在显式需要时使用 |
| MCP 工具不存在 | 日志中的 MCP 配置与告警 | 检查 `claude_args` 是否包含 `mcp__github__*` 或 `mcp__github_ci__*`；`github_ci` 还要求 `actions: read` |
| PR 上命令被拒 | 日志中的 untrusted PR 告警 | 这是默认保护；确认 PR 作者是否真的可信，必要时调整 `restrict_untrusted_prs`，不要直接放宽 `Bash(*)` |
| 会话后环境变量不生效 | 日志中 “restored” 告警 | 设计如此，`GITHUB_ENV`/`GITHUB_OUTPUT` 会被恢复；用 `--json-schema` 把结果传给后续步骤 |
| 令牌未撤销 | `action.yml` 的 Revoke 步骤是否执行 | 检查 `github_token` 输出与 skip 输出；若使用自定义 `github_token`，撤销由提供方负责；若 job 使用 `container:` 或 runner 强杀，动作无法保证回收 |

排障时最容易被忽略的是“动作成功但结果不可见”：`tag` 准备失败会在跟踪评论显示错误，`conclusion` 仍是 failure；`agent` 没有评论，只能看 execution file 与 step summary。`show_full_output` 打开后能看到完整消息，但可能含敏感信息，公开仓库应保持关闭。

### 迁移对照表

下表把原项目的安全约束映射到新场景，最后一列给出可执行的验证；它不替代上文的机制图，而是把“哪些能省、哪些不能省”收敛成检查清单。

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| Runner 持有短期 GitHub 写令牌，主进程可能崩溃 | 令牌短命、集中签发、进程外撤销 | 没有 GitHub OIDC 的平台改用平台 workload identity；传自定义令牌时明确撤销责任 | 模拟进程退出与取消，确认令牌被撤销；模拟 workflow validation skip，确认不误撤销 |
| PR 作者可改 `.claude/` 与 `.mcp.json` | 配置与代码分离，默认拒绝，保留审查副本 | 非 PR 场景可简化为固定配置目录；不需要 `.claude-pr` 快照时仍保留变更审计 | 在 PR 中改 `.claude/settings.json` 为 hook，确认会话读到 base 版本 |
| 模型可调用文件、shell 与 MCP 工具 | 工具白名单、按需装配、server 子进程隔离 | 小团队可去掉 Docker server；但保留“安装与授权同源”的解析器 | 只授权一个 MCP 工具，确认对应 server 被安装且其他 server 不出现 |
| 后续步骤信任 `GITHUB_ENV`、git 配置、`GITHUB_OUTPUT` | 会话前快照，结束后恢复，变更告警 | 非 Actions 平台可只保护环境文件与 git 配置；没有 git 可省略 hooks 处理 | 让会话写 `GITHUB_OUTPUT`，确认被丢弃并告警 |
| SDK 可能返回 `is_error:true`、超 maxTurns、缺少结构化输出 | 结果 fail-closed，失败仍写 execution file | 非 SDK 场景改为显式结果事件；保留最大轮次与超时边界 | 构造 `subtype=success,is_error=true`、超 maxTurns、缺少 `structured_output` 三种结果 |
| 事件、权限、模式、清理混在一个脚本里难以归因 | 单入口分阶段，策略函数可单测，错误按阶段归因 | 小项目可合并 detector 与 prepare；保留“先鉴权后执行”的顺序 | 无写权限 actor 触发，确认未创建分支、未启动 Claude |

- **可简化**：无不可信 PR 时可去掉配置回滚；无后续信任文件时可省略快照；单工具可用单 server。
- **不可简化**：==先鉴权后 checkout、令牌不进入工作区、授权与装配同源、结果不合法就失败==。
- **适用条件**：事件驱动、无人工审批、持有写凭据的 CI Agent；需要逐步批准时应把审批做进运行时，而不是依赖 `acceptEdits` 或 deny list 模拟。

### 已知边界

- **不是 sandbox**：`restrict_untrusted_prs` 是一份常见命令拒绝列表，不是完整隔离；`Bash(./scripts/test.sh)`、`Bash(git:*)`、`Write` 等宽规则仍可能执行 PR 代码。官方文档明确建议对不可信 PR 使用最小权限，并把测试放到无密钥的独立 workflow。
- **清理有不可达路径**：runner 被强杀、使用 `container:`、或进程在长时间 `git fetch` 中被杀时，`finally` 与 `always()` 可能不执行；动作不会在仓库外提供额外回收服务。官方文档还指出，以其他用户身份运行或脱离 Claude 进程树的进程会继续运行。
- **SDK 与 MCP 内部细节不在本仓库**：`query()` 如何启动 CLI、各 provider 的 HTTP 协议、每个 MCP server 的重试与崩溃恢复，本次只核对到配置与部分 handler，材料未说明完整实现。
- **评论与日志的隐私边界**：默认隐藏中间消息，但 `show_full_output: true` 会输出完整 SDK 消息；公开仓库应把它当作敏感信息开关，而不是调试默认项。

## 参考来源

### 相关高星 GitHub 仓库

- [anthropics/claude-agent-sdk-typescript](https://github.com/anthropics/claude-agent-sdk-typescript)：官方 TypeScript Agent SDK，帮助理解 `query()`、权限选项、MCP 配置与流式消息模型。
- [github/github-mcp-server](https://github.com/github/github-mcp-server)：GitHub 官方 MCP Server，对应动作中按需加入的 Docker MCP 服务，帮助理解工具面与权限边界。

### 相关深度文章与官方资料

- [GitHub Actions 的 OpenID Connect](https://docs.github.com/en/actions/concepts/security/openid-connect)：解释 OIDC 如何用短期令牌替代长期云凭据，以及工作流身份如何被外部服务验证。
- [OpenID Connect 参考](https://docs.github.com/en/actions/reference/security/oidc)：列出 `sub`、`aud`、`id-token: write` 等细节，帮助核对本动作的 OIDC 换取前提。
- [在云提供商中配置 OpenID Connect](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-cloud-providers)：说明自定义动作如何请求 JWT 并交换访问令牌，可对照 `src/github/token.ts` 的实现。
- [Preventing pwn requests](https://securitylab.github.com/resources/github-actions-preventing-pwn-requests/)：GitHub Security Lab 对 `pull_request_target` 与不可信 PR checkout 的经典分析，解释本动作为何在 PR 上恢复配置、限制命令。
- [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)：官方说明 Agent SDK 与 CLI、Client SDK 的差异，以及内置工具、权限、MCP 与会话能力，帮助界定本仓库与 SDK 的职责边界。
