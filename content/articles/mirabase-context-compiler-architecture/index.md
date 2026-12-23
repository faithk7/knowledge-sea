---
slug: mirabase-context-compiler-architecture
title: Mirabase 源码导读：文件、知识与记忆如何编译成可引用上下文
summary: 以 launch.md 改期为线索，拆解 Mirabase 的版本化文件域、PostgreSQL 任务围栏、记忆溯源与上下文预算，并给出部署边界和迁移对照。
topics:
- open-source
- agent-orchestration
tags:
- architecture
- multi-agent
- ai-agents
- runtime
- agent-context
language: zh
status: published
access: free
published_at: 2026-12-23T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/mirabase/mirabase
  references: []
  generated_at: 2026-12-23T13:20:50.030Z
---

# Mirabase 源码导读：文件、知识与记忆如何编译成可引用上下文

## 核心结论

Mirabase 把**版本化文件系统**、**知识索引**和**长期记忆**放在同一个 Entry/Version 身份上，再由 **Context Compiler** 按任务编译成一个带引用的上下文包。它的关键不是多了一个向量库，而是让每条派生结果都能回到确定的来源版本和位置。

| 结论 | 对应设计 | 源码线索 |
| --- | --- | --- |
| 写入只提交版本和任务 | 版本、任务、即时检索缓冲在同一事务 | `cloud-api/file-write.ts`、`fresh-text/buffer.ts` |
| 读取先找候选再复核 | 外部索引只找线索，PostgreSQL 判定能否返回 | `recall/recall-authority.ts` |
| 记忆靠来源行存活 | `memory_provenance` 的 `live`/`stale`/`trashed` 决定支持 | `memory/provenance.ts` |
| 预算计量最终输出 | 序列化后的整个上下文包计入 `tokens_used` | `recall/context-pack.ts` |

这意味着索引可以重建、记忆可以替换，但 Entry、Version 和 provenance 行必须保持可审计；后台任务失败不能把原文变成不可读。本文基于 `main` 分支提交 `f722b25`（2026-12-23）与文档版本 v0.11.8。

## 背景

考虑一个最小但真实的交接：Claude Code 把 `/notes/launch.md` 的发布日期从 Friday 改成 Monday，随后 Codex 在新会话里回答“什么时候发版”。两个 Agent 没有共享聊天记录，却必须拿到同一个 Monday，并能指出它来自哪份文件的哪个版本。

如果文件、搜索索引和记忆各自维护，源文件改了，旧记忆仍可能说 Friday；如果把所有历史塞进提示词，token 会涨，证据反而更难定位。Mirabase 要同时满足三个约束：**内容新鲜**、**来源可查**、**预算可控**。

```mermaid
flowchart TD
  accTitle: 一次文件改期如何贯穿三层数据
  A([launch.md 改期]):::entry --> B[提交不可变版本]:::core
  B --> C[(版本与任务)]:::store
  C --> D[[后台解析与索引]]:::async
  C --> E[[引用重锚与蒸馏]]:::async
  D --> F[上下文编译器]:::core
  E --> F
  F --> G([带引用的上下文包]):::ok
```

这张图对应 Mirabase 的三层：**文件系统**保存原始内容和版本；**知识库**从版本派生可检索片段；**长期记忆**保存带来源的陈述。三层共享 Entry 身份，而不是各自维护一套文档副本。

后台解析和记忆更新是异步的，但文件提交不等待它们；这让写入路径短，也决定了读路径必须能识别“新版本已写入、旧索引还在”的中间状态。

## 系统全景

读图目标：先看谁发起请求，再看 Engine 进程、存储和外部模型之间的依赖方向。

```mermaid
flowchart TD
  accTitle: Mirabase 的分层组件与进程边界
  subgraph Clients[调用方]
    A([编程 Agent]):::entry
  end
  subgraph Engine[Engine 进程]
    B[API 与 MCP]:::core
    C[版本与文件域]:::core
    D[后台 Worker]:::async
  end
  subgraph Data[数据与外部服务]
    E[(主数据库)]:::store
    F[(对象存储)]:::store
    G[(向量索引)]:::store
    H[模型服务]:::external
  end
  A --> B
  B --> C
  B --> E
  C --> E
  C --> F
  C --> D
  D --> E
  D --> G
  D --> H
```

**Engine 进程**同时承载 API 和 Worker，也可以按 `MIRABASE_ROLE` 拆开部署。版本、任务和授权都在 PostgreSQL；对象存储保存原始字节，向量索引只是可重建的检索投影，模型服务是可选的增强。

| 子系统 | 主要功能 | 组件与接口 | 调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 接入与交付 | 鉴权、限流、REST/MCP | `developer-routes.ts`、`mcp/developer-tools.ts` | Agent、应用 | key + 请求 → JSON/JSON-RPC | 无业务状态 | `apps/mirabase-engine/src/cloud-api/` |
| 版本化内容 | 路径、版本、分支、幂等 | `file-write.ts`、`entries/`、`branches/` | API、导入、合并 | 字节 + 路径 + 前置条件 → Entry/Version/Job | `entries`、`versions`、对象存储 | `cloud-api/file-write.ts` |
| 任务运行时 | 认领、租约、重试、取消 | `fencing.ts`、`ingest/worker.ts` | 写入、回收器、API | Job + lease → 阶段结果 | `jobs`、`job_runs` | `jobs/fencing.ts` |
| 知识管线 | 解析、切块、嵌入、投影 | `stage-parse.ts`、`stage-index.ts`、`search-projection/` | Worker | 版本文档 → documents/chunks/vectors | 派生索引 | `ingest/` |
| 记忆 | 蒸馏、引用、失效、恢复 | `entry-distillation.ts`、`provenance.ts` | Publish、蒸馏、清理扫描 | 文档 + 模型输出 → facts/provenance | `facts`、`memory_provenance` | `consolidation/`、`memory/` |
| 上下文编译 | 候选、复核、排序、打包 | `route-context.ts`、`context-pack.ts` | Codex、REST | task + budget → 引用包 | `recall_traces`、feedback | `recall/context-router/` |

写入路径只负责鉴权、提交版本和入队，不在请求内解析、嵌入或蒸馏。这样写请求的尾延迟不依赖模型，也避免模型失败把已经收到的字节变成不可见。

读取路径把“找候选”和“能否返回”拆开：词法、向量、记忆分支只产生候选编号，最后由 PostgreSQL 统一复核权限、当前版本和来源支持。索引可以落后、可以重建，但不能越过主库做授权判断。

| 若合并边界 | 直接后果 |
| --- | --- |
| 写入与解析同事务 | 模型或解析器变慢会拉长写入；失败时版本可能已写入却不可读 |
| 搜索服务持有授权 | 权限撤销、版本切换、删除在不同存储间不一致 |
| 记忆与文件同一张表 | 改文件必须重写记忆；来源、历史与回滚难以保留 |

这些边界背后是同一条原则：::principle[把权威状态与可重建投影分开]。

## 核心组件逐一拆解

### 接入与交付子系统

接入层只回答两个问题：调用者是谁，它能做什么。业务状态不在这里，所有写入和读取都落到同一个 `/v2` 用例层。

#### 组件：接入层（REST 与 MCP）

读图目标：一个请求在进入用例前要经过哪些拒绝分支。

```mermaid
flowchart TD
  accTitle: 请求如何通过统一授权面进入用例
  A([REST 或 MCP]):::entry --> B{密钥有效}:::core
  B -->|无效| X[401 拒绝]:::danger
  B -->|有效| C{能力与范围}:::core
  C -->|不足| Y[403 拒绝]:::danger
  C -->|通过| D[路由到用例]:::core
  D --> E[(PostgreSQL)]:::store
  D --> F([返回结果]):::ok
```

MCP 工具在 `developer-tools.ts` 中声明，但每个工具最终都映射成一个 `/v2` 请求；鉴权、限流、审计、错误信封和 REST 完全一致。图中 401 与 403 发生在任何用例之前，`mira.context` 与 `POST /v2/retrieval/context` 共享同一条读取路径。

| 用法 | 触发与入口 | 输入 | 可观察输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| REST 上下文 | `POST /v2/retrieval/context` | task="When do we ship?"、budget_tokens=2000、tier=fast、render=json | 带 citation 的 pack；写 trace | 401/403/422/429 |
| MCP 上下文 | `tools/call` `mira.context` | 同上，JSON-RPC 参数 | compact 或结构化 pack | 同上，协议错误另计 |
| MCP 写入 | `mira.files.write` | path=/notes/launch.md、内容、If-Match | 新版本或 proposal | 412、409、403 |

`apps/mirabase-engine/src/cloud-api/mcp/developer-tools.ts` 中的 `DEVELOPER_MCP_TOOL_NAMES`（节选，注释为讲解补充）：

```ts
export const DEVELOPER_MCP_TOOL_NAMES = [
  "mira.whoami",
  "mira.files.read",
  "mira.files.write",
  "mira.search",
  "mira.context",
  "mira.context.feedback",
  "mira.answer",
  // 节选：其余工具与按能力裁剪的规则见原文件
] as const
```

这层薄适配的意义是避免第二套权限模型。只要工具调用最终落到同一个用例，REST 与 MCP 对“能不能读这个 Space、能不能写这个文件”的判断就不会分叉。

##### 设计与实践

- **核心设计**：协议适配层只重排输入输出；授权、限流、审计和错误码留在用例层。
- **必须保持**：每个 MCP 工具都对应一个 `/v2` 请求，能力与 Space 范围在进入用例前校验。
- **可迁移实践**：多协议接入时把 MCP/SDK 做成薄壳。适用条件是客户端共享同一数据面；代价是工具描述、Schema 与测试要双向维护。
- **更简单替代**：只保留 REST，由客户端自己封装工具；最小契约是同一个 principal、能力集合和错误码。
- **边界测试**：撤销 key 后，下一次 `mira.context` 返回 401，且不产生新的 `recall_traces` 记录；同一 key 的 REST 请求也同时被拒。

#### 子系统设计与实践

- **分工**：接入层统一身份和协议，用例层决定读什么、写什么；MCP 不直接访问数据库。
- **共同保证**：所有客户端看到同一份权限、同一份版本和同一套错误语义。
- **可迁移实践**：把“协议适配”和“用例”分开，用契约测试锁定同一操作在 REST 与 MCP 的输出。适用条件是两套协议都要长期维护；代价是多一层转换和描述预算。
- **替代方案与最小契约**：只支持一种协议更省事；最小契约是身份、能力、Space 范围和错误码一致。
- **边界测试**：同一只读 key 通过 REST 与 MCP 读取 `/notes/launch.md`，返回相同 `version_id`；撤权后两者都在用例执行前失败。

### 版本化内容与任务运行时

这一层决定“什么算一次变更”，以及变更后的解析、索引和蒸馏如何被可靠执行。核心对象只有 Entry、Version 和 Job。

#### 组件：版本化文件域

读图目标：文件路径如何变成不可变版本，最新版与当前版为何要分开。

映射说明：图上 `Entry`、`Version`、`Job` 对应 `entries`、`versions`、`jobs` 表；`entry_fresh_text` 与 `memory_provenance` 直接使用表名。

```mermaid
classDiagram
  accTitle: Entry 与版本和派生记录的关系
  class Entry {
    +id
    +latest_version_id
    +current_version_id
    +memory_exclude
  }
  class Version {
    +id
    +status
    +original_sha256
  }
  class Job {
    +entry_id
    +version_id
    +stage
    +status
  }
  class entry_fresh_text {
    +entry_id
    +version_id
    +text
  }
  class memory_provenance {
    +memory_id
    +entry_id
    +version_id
    +quote_hash
    +state
  }
  Entry "1" *-- "0..*" Version : 版本链
  Entry "1" --> "0..1" entry_fresh_text : 即时缓冲
  Entry "1" --> "0..*" Job : 处理任务
  Entry "1" --> "0..*" memory_provenance : 来源支持
```

这个域解决“同一路径如何承载多次修改，同时让旧版本可回看”。文件身份是路径，版本身份是 `version_id`；相同字节写到两个路径会成为两个 Entry。`latest_version_id` 是新提交的版本，`current_version_id` 是搜索与上下文实际读取的版本；只有当发布版本仍是最新时，发布事务才会切换后者。

==当前可检索版本只能切到仍然最新的版本，旧 Worker 不能把最新版本写回旧值。== 这条约束在 `ingest/stage-publish.ts` 的 `UPDATE entries ... WHERE latest_version_id = $1` 中体现。

| 用法 | 触发与入口 | 输入 | 可观察输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 整文件写入 | `PUT /v2/spaces/{s}/files?path=` | path=/notes/launch.md、字节、`If-Match` | Entry/Version 回执，处理任务入队 | 412 基线已变；409 Space 忙 |
| 局部编辑 | `PATCH .../files?path=` | old_text="Friday"、new_text="Monday"、基线 | 新版本与 edit 回执 | 412；编辑结果为 422 |
| 分支合并 | `POST .../branches/{id}/merge` | paths=[/notes/launch.md]、on_conflict="abort" | 全部成功或全部失败；大合并转后台 | 409 冲突或过大 |

`apps/mirabase-engine/src/cloud-api/file-write.ts` 中的 `lockFileTarget`（节选，注释为讲解补充）：

```ts
const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), input.access)
const writer = await openPathWriter(policy, target.spaceId)
const decision = await beginOptionalIdempotentCommand(tx, {
  auth, key: target.ledger.key, operation: target.ledger.operation, input: target.ledger.input,
  responseSchema: input.responseSchema,
})
// 同一个 Idempotency-Key 重放时直接返回旧响应，不重复写版本。
if (decision?.kind === "replay") return { kind: "replay", body: decision.body }
const chain = await walkPath(tx, writer, target.path)
assertDestinationInScope(writer, chain, target.path, target.field)
```

幂等检查在 Space 锁内，重放仍要经过当前权限；`If-Match` 则用 `latest_version_id` 拒绝过期基线。两者一起防住“重复提交产生两个版本”和“旧编辑器覆盖新内容”。

##### 设计与实践

- **核心设计**：路径即身份，版本不可变；写入与解析解耦，原始字节先于派生数据存在。
- **必须保持**：`latest_version_id` 只前进，`current_version_id` 只在发布后切换；幂等重放不产生第二个版本。
- **可迁移实践**：需要审计、回滚和并发编辑的内容都值得保留 `(entry_id, version_id, sha256)`。适用条件是内容会被多人和多 Agent 修改；代价是双版本字段与写路径状态机。
- **更简单替代**：单版本加追加式审计日志也能回滚，但难以支持搜索索引滞后和分支合并；最小契约是版本 ID 不可变、前置条件可校验。
- **边界测试**：A 基于 v1 提交，B 先写入 v2，A 再带 `If-Match: v1` 提交应得到 412，v2 保持不变；A 重放同一幂等键应得到第一次的响应。

#### 组件：任务运行时

读图目标：任务从入队到终态要经过哪些状态，租约过期和取消分别落到哪里。

```mermaid
stateDiagram-v2
  accTitle: 后台任务的生命周期
  [*] --> queued: 入队
  queued --> running: 认领
  running --> done: 围栏提交
  running --> queued: 失败重试
  running --> failed: 永久失败
  running --> queued: 租约过期
  running --> cancelled: 取消生效
  queued --> cancelled: 排队取消
  done --> [*]
  failed --> [*]
  cancelled --> [*]
```

| 状态 | 进入条件 | 约束与表现 | 可执行操作 |
| --- | --- | --- | --- |
| `queued` | 写入入队，或失败/租约过期后重排 | 等待 `run_after`，尚未持有租约 | 认领、取消 |
| `running` | claim 成功并拿到 `lease_token` | 心跳续租；提交前校验令牌与租期 | 提交、失败、取消 |
| `done` | 围栏事务提交成功 | 终态；清理 worker/lease 字段 | 只读 |
| `failed` | 永久错误，或尝试次数耗尽 | 终态；可记录死信 | 重处理、人工介入 |
| `cancelled` | 取消请求在排队或运行时生效 | 终态；未完成版本标记 cancelled | 只读 |

任务运行时解决“写请求不等待慢处理”之后的可靠执行问题。`queued` 到 `running` 的认领是条件更新，租约过期后另一个 Worker 可以接管。`done`、`failed`、`cancelled` 都是终态；重试发生在 `running` 失败后回到 `queued`，而不是从 `failed` 复活。

| 用法 | 触发与入口 | 输入 | 可观察输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 写入入队 | 版本提交事务 | entry_id、version_id、stage=parse | 任务行与首个处理阶段 | 提交回滚则不落任务 |
| Worker 认领 | `claimNextJob` | worker_id、lane、并发上限 | `jobs` 行加租约，`job_runs` 加运行记录 | 无任务返回空；租约过期可回收 |
| 取消任务 | `POST /v2/jobs/{id}/cancel` | job_id | 运行中任务在下一次检查停止 | 维护阶段返回 409 |

`apps/mirabase-engine/src/jobs/fencing.ts` 中的 `commitFencedJob`（节选，注释为讲解补充）：

```ts
return db.transaction(async (tx) => {
  // 先校验租约，再执行阶段提交：过期 Worker 不应产生任何可见副作用。
  await assertActiveLease(tx, lease)
  const value = await commit(tx)
  const completed = await tx.query<{ readonly id: string }>(
    `UPDATE jobs
        SET status = 'done', worker_id = NULL, lease_token = NULL,
            heartbeat_at = NULL, lease_expires_at = NULL, updated_at = now()
      WHERE id = $1 AND lease_token = $2 AND status = 'running'
        AND cancel_requested_at IS NULL
        AND lease_expires_at > clock_timestamp()
      RETURNING id`,
    [lease.id, lease.leaseToken],
  )
  // 条件更新没命中，说明租约或状态已变；再断言一次，让错误类型准确。
  if (completed.rows[0] === undefined) await assertActiveLease(tx, lease)
  await finishLeaseRun(tx, lease, { status: "succeeded" })
  return value
})
```

提交回调和终态更新在同一个数据库事务里。只要租约令牌不再匹配，事务整体回滚，旧 Worker 不会留下“业务结果已写、任务状态未写”的半成品。

##### 设计与实践

- **核心设计**：用 PostgreSQL 行锁、租约令牌和条件更新实现“最多一个可见提交”，不引入独立消息队列。
- **必须保持**：任务归属来自行内 `tenant`；令牌只在当前持有者手里；提交时同时校验状态、租约和取消标记。
- **可迁移实践**：任何可能被重复投递的异步任务都应带 `lease_token` 和提交时校验。适用条件是多 Worker 或进程可能失联；代价是每步多一次行锁与更新。
- **更简单替代**：单进程内存队列更简单，但无法在进程崩溃后恢复；最小契约是任务 ID、尝试次数、令牌和可重放的结果提交。
- **边界测试**：Worker A 认领后暂停到租约过期，B 回收并完成；A 恢复后提交应抛 `JobLeaseLostError`，数据库只保留 B 的结果。

#### 子系统设计与实践

- **分工**：版本域拥有身份和不可变历史，任务运行时拥有执行保证；两者通过提交版本时的任务行衔接。
- **共同保证**：写入不等待后台处理；发布只切到仍然最新的版本；旧 Worker 的迟到提交被拒绝。
- **可迁移实践**：把“版本 + 任务”放在同一事务里，把“解析、嵌入、蒸馏”放到幂等 Worker。适用条件是解除写入延迟与外部依赖；代价是任务表、重试和可观测性都要自建。
- **替代方案与最小契约**：小系统可以用同步解析或内存队列；最小契约是版本一旦提交就可读，处理失败可重试，当前版本只能前进到最新。
- **边界测试**：提交 v2 后让解析永久失败，v1 仍可读且可检索；再次写入 v3 并成功发布，检索只返回 v3，v1 的历史仍可查。

### 知识与记忆管线

内容被处理成两种派生形态：可检索片段和带来源的记忆。前者可以重建，后者必须能随源文件失效、恢复或清除。

#### 组件：摄取与索引管线

读图目标：一个提交后的版本如何经过解析、索引和发布变成可检索内容。

```mermaid
flowchart TD
  accTitle: 一个版本如何经过解析索引与发布
  A([版本已提交]):::entry --> B[解析文档]:::async
  B --> C[切块与嵌入]:::async
  C --> D[发布当前版本]:::core
  D --> E([当前版本可检索]):::ok
  D --> H[(向量投影)]:::store
  B -->|失败| F[重试或失败]:::warn
  C -->|失败| F
  F --> G[原文仍可读]:::ok
```

原文在写入提交后已经可读。小文本在请求体里且不超过 64 KiB、走 main 时，同一事务写入 `entry_fresh_text`，下一次词法检索即可看到；更大的文件、PDF 或分支合并要走 Worker 的解析、切块、嵌入和发布。

发布事务只把 `current_version_id` 切到 `latest_version_id` 仍然等于本次发布的版本；如果期间又有新写入，旧发布不能覆盖新版本。索引失败只影响派生检索，原始字节继续可读。

| 用法 | 触发与入口 | 输入 | 可观察输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| main 小文本 | `PUT` 带文本请求体 | path=/notes/launch.md、≤64 KiB 文本 | 即时词法可搜；后续仍入队索引 | 超出阈值则不进即时缓冲 |
| 大文件/PDF | 写入后 Worker | 原始字节、media_type=application/pdf | documents、chunks、embeddings | 版本可标 failed，原文保留 |
| 分支合并 | merge 后新版本 | paths、merge 结果 | 新版本入队，发布后才可搜 | 冲突路径不落 main |

`apps/mirabase-engine/src/ingest/stage-publish.ts` 中的 `runPublish`（节选，注释为讲解补充）：

```ts
const before = await tx.query<EvalWriteTarget & { readonly current_version_id: string | null }>(
  "SELECT current_version_id, source_type, tier, memory_confirmed FROM entries WHERE id = $1 FOR UPDATE",
  [job.entry_id],
)
// 只有发布版本仍是最新时才切换；并发的新写入会让这次发布变成空操作。
const switched = await tx.query<{ readonly id: string }>(
  `UPDATE entries SET current_version_id = $1, updated_at = now()
    WHERE id = $2 AND latest_version_id = $1
    RETURNING id`,
  [job.version_id, job.entry_id],
)
```

这段 SQL 把“最新”与“当前”的竞争交给数据库行锁：写入和发布都锁同一 Entry 行，旧版本不能把 `current_version_id` 回退。

##### 设计与实践

- **核心设计**：解析、切块、嵌入都是可重建投影；发布是唯一的当前版本切换点。
- **必须保持**：失败不删除原文；同一时刻 `current_version_id` 只能指向被允许发布的最新版本之一。
- **可迁移实践**：为大文档和外部模型建立异步处理状态，不要在写请求里同步等待。适用条件是内容量大或模型延迟不可控；代价是用户可能短暂看到旧索引。
- **更简单替代**：小数据集可以在写入时同步切块，省掉任务状态；最小契约仍是版本状态可查询、失败可重试。
- **边界测试**：v1 已索引后写入 v2，并暂停 v2 的发布；此时检索仍返回 v1。恢复发布后切换一次性完成，不出现 v1/v2 同时作为当前版本的窗口。

#### 组件：记忆溯源

读图目标：一条记忆的来源行在文件编辑、删除、恢复和清除时如何变化。

```mermaid
stateDiagram-v2
  accTitle: 记忆来源行的状态变化
  [*] --> live: 写入或蒸馏
  live --> stale: 引用消失
  stale --> live: 引用重锚
  live --> trashed: 文件入回收站
  stale --> trashed: 文件入回收站
  trashed --> live: 恢复文件
  live --> retired: 替换或清理
  stale --> retired: 过期清理
  trashed --> retired: 清除来源
  retired --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `live` | 写入、蒸馏确认或重锚命中 | 仍支持记忆；计入来源数量 | 读取、重锚、替换 |
| `stale` | 新版本中找不到原句 | 仍可能进入上下文，等待蒸馏替换 | 重锚、清理 |
| `trashed` | 来源文件进入回收站 | 隐藏；保留原状态以便恢复 | 恢复、清除 |
| `retired` | 被替换、来源清除或过期清理 | 不再支持记忆，只留历史 | 等待保留期删除 |

记忆溯源解决“派生结论随源文件变化”的问题。==引用消失不等于删除记忆。== 一条记忆是否有效，不只看 `facts` 行，而看它在 `memory_provenance` 中是否还有 `live` 或 `stale` 行；`stale` 让读取继续有内容，等下一次蒸馏替换。

| 用法 | 触发与入口 | 输入 | 可观察输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 文件编辑 | 发布新版本 | version_id、旧 quote="Friday" | 命中则移动位置；否则标 stale | 不调用模型 |
| 删除/恢复 | 文件入回收站/恢复 | entry_id | 行变 trashed；恢复后重建支持 | 不删除记忆本身 |
| 清除来源 | purge 或保留期清理 | entry_id 或 memory_id | 删除 provenance；仅此来源的记忆被删 | 其他来源仍支持则保留 |

`apps/mirabase-engine/src/memory/provenance.ts` 中的 `syncFactProvenance`（节选，注释为讲解补充）：

```sql
INSERT INTO memory_provenance AS p (
  tenant, memory_kind, memory_id, entry_id, quote_hash, version_id,
  byte_start, byte_end, state, reason, written_version_id
)
-- 省略 CTE：它从 facts.sources 展开引用的 entry 与 quote，并在当前文档里定位。
SELECT ...
ON CONFLICT (tenant, memory_kind, memory_id, entry_id, quote_hash) DO UPDATE
  SET version_id = EXCLUDED.version_id,
      byte_start = EXCLUDED.byte_start,
      byte_end = EXCLUDED.byte_end,
      -- 已 stale 且新文本仍找不到的引用保持 stale；改写记忆不能把它“洗回”live。
      state = CASE WHEN EXCLUDED.state = 'trashed' THEN 'trashed'
                   WHEN p.state = 'stale' AND EXCLUDED.byte_start IS NULL THEN 'stale'
                   ELSE 'live' END
```

主键是 `(tenant, memory_kind, memory_id, entry_id, quote_hash)`，同一引用重复同步是幂等的；来源数量就是支持行数，不需要在 `facts` 上维护一个易漂移的计数器。

##### 设计与实践

- **核心设计**：来源关系单独成表，状态由源文件生命周期推进，而不是由模型“记得”或“忘记”。
- **必须保持**：每条支持行都指向真实 Entry/Version 与 quote；恢复不调用模型；清除只删除该来源的支持。
- **可迁移实践**：任何“从文档抽取结论”的系统都应保存 `(source_id, version_id, quote_hash, state)`。适用条件是结论会被引用或追责；代价是存储与生命周期逻辑变复杂。
- **更简单替代**：只在 JSON 里存 `sources` 数组也能展示引用，但无法按来源做失效、恢复和清除；最小契约是支持行可独立变更状态。
- **边界测试**：把 `launch.md` 的 Friday 改成 Monday；发布后原引用行变 stale，记忆仍在；恢复旧版本后同一记忆 id 回到 live，且没有新模型调用。

#### 子系统设计与实践

- **分工**：摄取与索引负责“可检索”，记忆溯源负责“可引用”；两者都只写派生数据，不改写原文。
- **共同保证**：派生数据可重建或可替换；原始版本和来源行始终能解释一条结果从何而来。
- **可迁移实践**：把引用做成行级证据，而不是一段文本；索引失败可以重建，证据行必须可审计。适用条件是需要回滚、合规或跨 Agent 交接；代价是更多表和后台任务。
- **替代方案与最小契约**：只做搜索可不建 provenance，只保留 chunk 到 version 的映射；最小契约是任何被引用的结论都能回到版本和位置。
- **边界测试**：删除来源文件后搜索隐藏相关记忆；恢复后同一记忆重新出现；purge 后仅由该文件支持的记忆消失，另一文件仍支持的记忆保留。

### 上下文编译子系统

上下文编译器是只读消费者：它把文件、知识、记忆、最近变更和技能放在同一个候选池里，再按任务和预算裁剪。

#### 组件：上下文编译器

读图目标：请求如何变成预算计划，最终响应又由哪些类型组成。

```mermaid
classDiagram
  accTitle: 上下文编译器的请求计划与响应类型
  class ContextRequest {
    +task
    +budget_tokens
    +include
    +as_of
    +pin_versions
  }
  class ContextPlan {
    +tier
    +budgetTokens
    +shares
    +budgets
    +fullItems
    +rulesFired
  }
  class SourceTable {
    <<type>>
    +memory
    +skills
    +files
    +changes
    +knowledge
  }
  class ContextResponse {
    +items
    +tokens_used
    +budget_tokens
    +partial
  }
  class ContextItem {
    +entry_id
    +version_id
    +citation_id
    +flags
  }
  ContextRequest ..> ContextPlan : 生成预算计划
  ContextPlan *-- SourceTable : 份额
  ContextResponse *-- ContextItem : 引用项
  ContextPlan ..> ContextResponse : 裁剪打包
```

图中是内核的 `ContextRequest`。`/v2` 的开发者请求还会带 `tier`、`purpose`、`render` 等控制项，进入路由后映射到同一套计划。`ContextPlan` 只影响预算和取数，不改变权限；`allowedSpaces` 在计划之前已经由鉴权解析，`sources` 也只能减少来源，不能扩权。

| 用法 | 触发与入口 | 输入 | 可观察输出或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 搜索 | `POST /v2/retrieval/search` | query="When do we ship?"、scope、tier | 排序命中，不打包 | 权限过滤后为空合法 |
| 编译上下文 | `POST /v2/retrieval/context` | task="When do we ship?"、budget_tokens=2000、tier=fast | `items`、`citation_id`、`tokens_used` | 预算不足可裁剪；超时 504 |
| 回答 | `POST /v2/retrieval/answer` | question="When do we ship?"、模型配置 | 带引用答案或弃答 | 模型未配置 503 |

`apps/mirabase-engine/src/recall/context-router/plan.ts` 中的 `PURPOSE_SHARES`（节选，注释为讲解补充）：

```ts
const PURPOSE_SHARES: Readonly<Record<ContextPurpose, SourceTable>> = {
  // 普通任务：知识片段占一半，记忆占两成，文件与最近变更各一成。
  task: { memory: 20, agent_profile: 5, skills: 5, files: 10, changes: 10, knowledge: 50 },
  // 编码任务：更偏向文件，知识降到四成。
  coding: { memory: 15, agent_profile: 5, skills: 5, files: 25, changes: 10, knowledge: 40 },
  // 研究任务：知识占七成，文件和变更各占 5%。
  research: { memory: 10, agent_profile: 5, skills: 5, files: 5, changes: 5, knowledge: 70 },
  // 审计任务：最近变更占 35%，用于追溯谁改过什么。
  audit: { memory: 10, agent_profile: 5, skills: 5, files: 5, changes: 35, knowledge: 40 },
}
```

这些份额是起点而不是硬编码的排序结果；禁用某个来源后，它的份额会在启用来源间重新分配。`rules_fired` 记录本次走了哪条份额、时间和反馈规则，便于回放。

##### 设计与实践

- **核心设计**：计划是纯函数，权限在计划之前、候选之后分别复核；预算按来源分配，按最终序列化结果计量。
- **必须保持**：每个 `ContextItem` 都有 `entry_id`、`version_id` 和 `citation_id`；`tokens_used <= budget_tokens`。
- **可迁移实践**：把“取什么”和“能取什么”分开，先算预算计划再检索。适用条件是同时有多个来源和严格 token 上限；代价是计划、候选、复核、打包四段都要可观测。
- **更简单替代**：固定 top-k 拼接更简单，但在小预算下容易被最近变更挤掉证据；最小契约是每个结果可引用、预算可验证。
- **边界测试**：`budget_tokens=2000` 时返回的 `tokens_used` 不超过 2000，且每个 item 的 `citation_id` 能对应到条目；移除 Space 权限后重跑，不返回该 Space 的任何文本。

#### 子系统设计与实践

- **分工**：计划器分份额，候选分支找 ID，权威复核决定可见性，打包器裁剪并计量。
- **共同保证**：候选再多也不能越过权限；预算不足时宁可给指针，也不返回无引用的结论。
- **可迁移实践**：把 token 预算当成输出契约而不是提示词建议，计量对象是模型实际看到的序列化结果。适用条件是上下文由多来源拼装；代价是序列化、裁剪和缓存策略更复杂。
- **替代方案与最小契约**：单来源检索可以只按条数截断；最小契约是最终文本可计量、每项可引用、权限在交付前复核。
- **边界测试**：`tier="fast"` 在没有答案模型时仍返回上下文包；`answer` 的模型输出没有任何可支撑引用时走弃答，而不是返回空引用答案。

## 核心运行链路

以下沿用 `launch.md` 从 Friday 改为 Monday 的例子，分别看写入、编译、回答和失败恢复。所有名称与系统全景图一致。

### 链路一：写入与立即可检索

```mermaid
sequenceDiagram
  accTitle: 写入 launch.md 在返回前提交了什么
  participant A as Agent
  participant API as Engine API
  participant PG as PostgreSQL
  participant O as 对象存储
  A->>API: PUT launch.md
  API->>API: 鉴权与前置条件
  API->>O: 保存原始字节
  API->>PG: 写版本与任务
  PG-->>API: 提交成功
  Note over PG: 版本与任务同事务提交
  API-->>A: 返回 version_id
  Note over A,API: 提交后即返回，处理在后台
```

请求在提交版本后立即返回，不等待解析与索引；如果请求体是 ≤64 KiB 的严格 UTF-8 文本、走 main、且没有待执行的 `beforeIngest` hook 或插件解析器，`replaceFreshText` 会在同一事务写入即时缓冲，下一次词法检索就能命中。大文件或分支合并则要等 Worker 完成发布。

后台处理由 Worker 独立推进：

```mermaid
sequenceDiagram
  accTitle: Worker 如何把新版本变成当前版本
  participant W as Worker
  participant PG as PostgreSQL
  participant O as 对象存储
  W->>PG: 认领处理任务
  W->>O: 读取原始字节
  W->>W: 解析与切块
  W->>PG: 写入索引并发布
  PG-->>W: 当前版本生效
  Note over PG: 只切换仍为最新的版本
```

`apps/mirabase-engine/src/fresh-text/buffer.ts` 中的 `replaceFreshText`（节选，注释为讲解补充）：

```ts
export async function replaceFreshText(tx: Transaction, input: {
  readonly tenant: string
  readonly spaceId: string
  readonly entryId: string
  readonly versionId: string
  readonly fresh: FreshText | undefined
}): Promise<void> {
  // 非文本或超过阈值：删除旧缓冲，不能让旧版本继续被即时检索命中。
  if (input.fresh === undefined) {
    await eraseFreshTextOfEntry(tx, input.tenant, input.entryId)
    return
  }
  await tx.query(
    `INSERT INTO entry_fresh_text (entry_id, tenant, space_id, version_id, text, fts)
     VALUES ($1, $2, $3, $4, $5, to_tsvector('simple', $6))
     ON CONFLICT (entry_id) DO UPDATE
       SET space_id = EXCLUDED.space_id, version_id = EXCLUDED.version_id, text = EXCLUDED.text,
           fts = EXCLUDED.fts, created_at = now()`,
    [input.entryId, input.tenant, input.spaceId, input.versionId, input.fresh.text, input.fresh.document],
  )
}
```

因此同一时刻可能同时存在“最新版本已写入”和“当前索引版本仍是旧版”两种状态；读取路径要能处理这个窗口，而不是假定两者总相等。`fresh-text.ts` 的最终检查会在交付前重新读取即时缓冲，并允许已经处理完成、成为当前版本的命中继续有效。

### 链路二：上下文编译与引用

```mermaid
sequenceDiagram
  accTitle: 上下文编译先如何找到候选
  participant A as Codex
  participant API as Engine API
  participant C as 编译器
  participant I as 索引
  A->>API: 请求上下文
  API->>API: 认证与能力检查
  API->>C: 任务与预算
  C->>I: 候选查询
  I-->>C: 候选标识
```

候选阶段只返回编号和分数，不返回最终文本。检索可以先用 Qdrant 找近邻，也可以只用词法；`fast` 档关闭模型步骤，因此没有 LLM 也能找到候选。

拿到候选后，编译器没有直接交付，而是把编号交给主库复核：

```mermaid
sequenceDiagram
  accTitle: 候选如何被复核并打包成引用包
  participant C as 编译器
  participant PG as PostgreSQL
  participant API as Engine API
  participant A as Codex
  C->>PG: 权限与版本复核
  PG-->>C: 权威文本
  Note over PG: 候选在此换成权威文本
  C->>C: 裁剪与计量
  C-->>API: 引用包
  API-->>A: 路径与版本
```

图上所有候选都要回到 PostgreSQL 换出权威文本。如果 `launch.md` 的新版本仍在处理，`current_version_id` 可能指向旧版本；即时缓冲的命中会走单独的复读路径，最终检查仍会确认它没有被删除、覆盖或移出调用者范围。这个窗口是设计的一部分，不是异常。

一次最小请求如下（字段来自 `DeveloperContextRequestSchema`；JSON 不支持注释，字段含义在代码块外说明）：

```json
{
  "task": "When do we ship?",
  "space_ids": ["default"],
  "budget_tokens": 2000,
  "tier": "fast",
  "render": "json"
}
```

`tier` 关闭模型步骤时只走词法检索，`render` 选择预算计量的对象；`space_ids` 为空时读取该 key 可见的全部 Space，这里收窄到 `default` 以便复现。

### 链路三：带引用的回答与弃答

```mermaid
sequenceDiagram
  accTitle: 回答如何校验引用并在无证据时弃答
  participant A as Agent
  participant API as Engine API
  participant C as 编译器
  participant L as 模型服务
  A->>API: POST retrieval/answer
  API->>C: 编译问题上下文
  C-->>API: 带 citation_id 的证据
  API->>L: 基于证据生成
  L-->>API: 文本与引用标记
  API->>API: 清理无支撑引用
  Note over API: 无支撑引用不进入结果
  alt 仍有有效引用
    API-->>A: 返回带引用答案
  else 没有有效引用
    API-->>A: 返回弃答
  end
```

`answer` 与 `context` 共用候选搜索、权限复核和打包；差别是答案由模型服务基于证据生成，返回前还要检查引用是否落在本轮的证据上。删掉无支撑标记后若什么都不剩，响应走弃答，而不是留下一个看起来确定的空引用答案。

`apps/mirabase-engine/src/recall/answer-citations.ts` 中的 `sanitizeLabeledAnswer`（节选，注释为讲解补充）：

```ts
export function sanitizeLabeledAnswer(answer: string, labels: LabeledCitationSet): SanitizedAnswer {
  const code = codeRanges(answer)
  const cited: string[] = []
  let strayRemoved = 0
  const text = answer.replace(
    ANY_MARKER,
    (whole: string, space: string, open: string, inner: string, close: string, offset: number) => {
      // 代码块里的 [n] 是下标，不是引用；Markdown 链接 [text](url) 也跳过。
      if (inside(code, offset + space.length)) return whole
      if (CLOSING[open] !== close) return whole
      if (open === "[" && answer[offset + whole.length] === "(") return whole
      const kept: string[] = []
      for (const token of inner.split(MARKER_TOKEN_SEPARATOR)) {
        // 未知 label 不在本轮证据里，移除并计数。
        if (!labels.known.has(token)) {
          strayRemoved += 1
          continue
        }
        if (!cited.includes(token)) cited.push(token)
        if (labels.hidden?.has(token) !== true && !kept.includes(token)) kept.push(token)
      }
      return kept.length === 0 ? "" : space + kept.map((label) => `[${label}]`).join("")
    },
  )
  return { text, cited, strayRemoved }
}
```

`sanitizeLabeledAnswer` 只保留本轮 `labels.known` 中的引用，并跳过代码块里的下标；`strayRemoved` 让调用方知道模型是否编造了引用。

### 链路四：租约过期后的恢复

```mermaid
sequenceDiagram
  accTitle: Worker 失联后任务如何被接管
  participant A as Worker A
  participant DB as PostgreSQL
  participant B as Worker B
  A->>DB: 认领任务 lease_A
  DB-->>A: lease_A
  Note over A: 进程卡住超过租期
  B->>DB: 回收过期任务
  DB-->>B: lease_B
  A->>DB: 带 lease_A 提交
  DB->>DB: 检查令牌与租期
  DB-->>A: 拒绝并回滚
  B->>DB: 带 lease_B 提交
  DB-->>B: 成功
```

回收器只接管 `lease_expires_at` 已过的 `running` 任务；旧 Worker 即使恢复，也会在 `assertActiveLease` 或条件更新处发现令牌不再匹配。图中 A 的提交被拒绝，B 的结果成为唯一提交，这避免了“旧任务晚于新任务返回”的覆盖。

`apps/mirabase-engine/src/jobs/transitions.ts` 中的 `reclaimExpiredJobs`（节选，注释为讲解补充）：

```ts
// 先按租约过期选出候选；跨租户回收，租户过滤留给后续逐任务处理。
const candidates = await tx.query<{ readonly tenant: string }>(
  `SELECT DISTINCT tenant FROM jobs
    WHERE status = 'running' AND lease_token IS NOT NULL AND lease_expires_at <= now()`,
)
const active = await lockActiveJobTenants(tx, candidates.rows.map((row) => row.tenant))
const { jobs, skipped } = await lockExpiredReclaimCandidates(tx, active)
```

每个任务在独立的 savepoint 内回收，单个毒任务失败只回滚自己的改动，不会拖垮整批。

## 关键机制与设计取舍

### 机制：租约令牌与提交围栏

读图目标：一次受围栏保护的提交在事务里检查什么，失败时在哪里退出。

```mermaid
flowchart TD
  accTitle: 一次受围栏保护的提交经过哪些检查
  A([开始提交]):::entry --> B{租约仍有效}:::core
  B -->|否| X[抛出丢失错误]:::danger
  B -->|是| C[执行提交回调]:::core
  C --> D{条件更新命中}:::warn
  D -->|否| X
  D -->|是| E[结束 job_run]:::core
  E --> F([事务提交]):::ok
```

`assertActiveLease` 在一个事务里锁定 `jobs` 行，同时检查 `status='running'`、`lease_token` 相等、租期未过和未请求取消。随后 `commitFencedJob` 的条件 `UPDATE` 再检查同一组条件，确保提交回调的副作用不会先于围栏落下。

`apps/mirabase-engine/src/db/job-lease-guard.ts` 中的 `assertActiveLease`（节选，注释为讲解补充）：

```ts
export async function assertActiveLease(db: Transaction, lease: JobLeaseIdentity): Promise<void> {
  const result = await db.query<Record<string, unknown>>(
    `SELECT status,
            COALESCE(lease_token = $2, FALSE) AS owns_lease,
            COALESCE(lease_expires_at > clock_timestamp(), FALSE) AS lease_active,
            cancel_requested_at IS NOT NULL AS cancel_requested
       FROM jobs WHERE id = $1 FOR UPDATE`,
    [lease.id, lease.leaseToken],
  )
  const value = result.rows[0]
  if (value === undefined) throw new JobLeaseLostError(lease.id)
  const state = FenceStateSchema.parse(value)
  // 状态、令牌、租期任一不满足，都说明这次运行已被接管或结束。
  if (state.status !== "running" || !state.owns_lease || !state.lease_active) {
    throw new JobLeaseLostError(lease.id)
  }
  if (state.cancel_requested) throw new JobCancellationError(lease.id)
}
```

这里用数据库时间 `clock_timestamp()`，而不是 Worker 的本地时钟；锁住任务行后检查，避免“检查通过后被回收器接管”的窗口。取消请求复用同一行，但在租约有效时优先抛 `JobCancellationError`，让 Worker 有机会停止而不是提交结果。

代价是每个提交多一次行锁与更新；收益是把“最多一次可见提交”放在数据库，而不是依赖 Worker 自觉。若任务本身幂等且允许重复，才可简化掉 `commitFencedJob` 内的二次条件更新；否则至少保留租约令牌与提交时检查。

### 机制：引用重锚与记忆无缝替换

读图目标：文件改动后，一条记忆如何在“继续可用”和“等待替换”之间转换。

```mermaid
flowchart TD
  accTitle: 文件改动后一条记忆如何被重锚或替换
  A([发布新版本]):::entry --> B{原句仍在}:::core
  B -->|是| C[移动引用位置]:::ok
  B -->|否| D[标记 stale]:::warn
  D --> E[等待下一次蒸馏]:::async
  E --> F[同事务替换记忆]:::core
  C --> G([继续提供服务]):::ok
  F --> G
```

`reanchorEntryProvenance` 先按 `quote_hash` 在新文档里找原句；找到就更新 `version_id` 与字节区间，状态回到 `live`，不调用模型。找不到只把行置为 `stale`，记忆继续可用；下一次蒸馏在同一事务里写入替换结果并 retire 旧行，读侧看不到空白窗口。

`apps/mirabase-engine/src/memory/provenance.ts` 中的 `reanchorEntryProvenance`（节选，注释为讲解补充）：

```sql
UPDATE memory_provenance p
   SET version_id = $3,
       -- 命中时记录新文档中的字节区间；未命中置空，等待下次蒸馏。
       byte_start = CASE WHEN t.found_at > 0 THEN octet_length(left(t.content, t.found_at - 1)) END,
       byte_end = CASE WHEN t.found_at > 0 THEN octet_length(left(t.content, t.found_at - 1)) + octet_length(t.quote) END,
       -- stale 不是删除：读者仍可能拿到这条记忆，只是它等待替换。
       state = CASE WHEN t.found_at > 0 THEN 'live' ELSE 'stale' END,
       reason = CASE WHEN t.found_at > 0 THEN 'reanchored' ELSE 'version_switched' END
  FROM target t
 WHERE p.tenant = $1 AND p.entry_id = $2 AND p.memory_kind = 'fact'
   AND p.state IN ('live', 'stale', 'trashed')
   AND p.memory_id = t.memory_id AND p.quote_hash = t.quote_hash
```

```mermaid
flowchart TD
  accTitle: 读侧如何避免旧值被当作现值
  N0["写入新事实"]
  N1["旧值保留 stale"]
  N2["读侧标记"]
  N3["superseded 判定"]
  N4["newer_source 标记"]
  N5["返回现值"]
  N0 -->|"新旧短暂并存"| N1
  N1 -->|"读侧识别"| N2
  N2 -->|"旧值降级"| N3
  N0 -->|"标注新来源"| N4
  N4 -->|"确认现值"| N5
  N3 -->|"不返回旧值"| N5
```

“先保留 stale 再替换”的代价是同一事实在短时间内可能出现新旧两条表述；读侧用 `stale`/`superseded` 标记和 `newer_source` 标记避免把旧值当现值。若业务能接受短暂空窗，可以先删后写；但 Mirabase 选择不让读者在编辑后看到“没有记忆”的空档。

### 机制：候选只是线索与权威复核

读图目标：候选从索引进入结果前，在哪一步被主库重新判定。

```mermaid
flowchart TD
  accTitle: 检索候选如何经过权限与版本复核
  A([检索请求]):::entry --> B[词法与向量候选]:::async
  A --> C[记忆候选]:::async
  B --> D[融合与排序]:::core
  C --> D
  D --> E{权限与当前版}:::core
  E -->|失效| F[丢弃候选]:::danger
  E -->|通过| G[重排并裁剪]:::core
  G --> H([带引用结果]):::ok
```

候选分支只输出 ID 和分数，不输出可交付文本。`rehydrateAuthorizedRecallCandidates` 在权限复核前不会把文本交给外部 reranker；复核后还会在裁剪后再次检查，因为 ACL、删除和版本切换都可能在异步窗口中发生。

`apps/mirabase-engine/src/recall/recall-authority.ts` 中的 `rehydrateAuthorizedRecallCandidates`（节选，注释为讲解补充）：

```ts
// 三个来源并行回表；数据库不可用时请求直接失败，绝不回退到未复核候选。
const [durable, footprint, account] = await Promise.all([
  queryDurableChunks(engine, boundary.durableFilter, durableChunkIds, boundary.spacePrincipalId,
    boundary.spaceAccessMode, undefined, boundary.answerSourceQuality, boundary.context,
    boundary.agentGrantId, boundary.previewLimits),
  queryFootprintChunks(engine, boundary, footprintEntryIds),
  accountScope === undefined ? Promise.resolve([])
    : queryDurableChunks(engine, boundary.durableFilter, durableChunkIds, undefined, undefined,
      accountScope, boundary.answerSourceQuality),
])
```

`as_of` 查询在拿到当前可见候选后，再用 `readAdmissibleVersionsAt` 选回当时版本；它不是重放历史 ACL，而是在今天的权限下过滤旧版本。外部向量索引即使返回了已删除条目，也会在这里被丢弃。

代价是候选命中后还要回表，且重排前后各校验一次，延迟高于纯向量检索。若只做单租户、无并发删除的离线检索，可以省掉第二次检查；但只要存在撤权、删除或版本切换，就不能把外部索引当作授权边界。

### 机制：预算按源分配并按最终序列化计量

读图目标：预算如何从任务类型分到来源，又如何在打包后被重新测量。

```mermaid
flowchart TD
  accTitle: 预算如何分配并在打包后重新计量
  A([任务与预算]):::entry --> B[按 purpose 选份额]:::core
  B --> C[分摊来源预算]:::core
  C --> D[按来源检索与打包]:::async
  D --> E[按序列化令牌计量]:::core
  E --> F{超过预算}:::warn
  F -->|是| G[裁剪或降为指针]:::warn
  F -->|否| H([返回上下文包]):::ok
  G --> H
```

`planContext` 先按 `purpose` 选份额表，再按 `tier` 设词法/向量广度和整段条数；`packContext` 每加入一项都重新测量整个响应。`tokens_used` 是最终 JSON/compact 文本的 token 数，而不是正文字符估算。

`apps/mirabase-engine/src/recall/context-pack.ts` 中的 `measure`（节选，注释为讲解补充）：

```ts
function measure(response: ContextResponse, count: ContextTokenMeter): ContextResponse {
  let tokens = 0
  // tokens_used 自身也计入序列化结果，因此迭代到稳定值。
  for (let iteration = 0; iteration < 8; iteration++) {
    const next = count(JSON.stringify({ ...response, tokens_used: tokens }))
    if (next <= tokens) return { ...response, tokens_used: tokens }
    tokens = next
  }
  return { ...response, tokens_used: tokens }
}
```

这就是为什么包里的标题、定位器、引用 ID 都计入预算。`tokens_used` 自身也参与计量，所以函数迭代到稳定值；否则响应元数据增加后，实际 token 会超过 `budget_tokens`。交付时 ::success[tokens_used 不超过 budget_tokens] 且每个 item 都带 citation_id。

份额表是启发式而非最优解，`rules_fired` 暴露了本次走了哪条规则，便于回放和调参。若要简化，可以只按单一固定比例分配；但多任务类型（coding、audit、research）会让文件、变更记录和记忆的相对价值差很多。

## 实践建议与设计启示

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 文件会被多 Agent 并发修改，还要回滚 | Entry/Version 不可变；发布只切到最新版本 | 没有分支需求时可删掉 branch 层，保留版本链与 `If-Match` | A 基于 v1 提交、B 先写 v2，A 应得到 412 |
| Worker 可能在提交前失联 | 租约令牌、提交时校验、条件更新 | 用云队列时把租约换成队列可见性超时，但保留业务侧幂等键 | 让旧 Worker 晚于新 Worker 返回，旧提交被拒绝 |
| 记忆必须能追溯、失效和恢复 | 来源行独立存储，按文件生命周期推进状态 | 单一来源时可简化状态，但保留 `(source_id, version_id, quote_hash)` | 编辑删除原句，来源行变 stale；恢复后同一 id 回来 |
| 外部向量索引可能过期或越权 | 候选只找线索，交付前由主库复核 | 小规模可只用词法检索，仍保留最终权限检查 | 候选生成后撤销权限，结果不应泄露文本 |
| 上下文预算是硬上限 | 按最终序列化结果计量，而不是估算正文字符 | 单来源可固定 top-k，但要保留 `tokens_used` 与实际计费口径 | 500 与 2000 两档预算下，返回 token 均不超限 |

### 最小接入与部署边界

读图目标：Starter 把哪些组件放在本机，哪些仍然依赖外部模型。

```mermaid
flowchart TD
  accTitle: 本机 Starter 的接入与运行边界
  subgraph Local[本机 127.0.0.1]
    A([Agent 或 curl]):::entry
    B[API 与 Worker]:::core
    C[(PostgreSQL)]:::store
    D[(本地对象目录)]:::store
    E[本地嵌入服务]:::external
  end
  F[外部答案与蒸馏模型]:::external
  A --> B
  B --> C
  B --> D
  B --> E
  B --> F
```

本机启动只需 Docker：Engine、PostgreSQL 和嵌入服务都在 Compose 里，答案与记忆蒸馏模型由你另外选择。没有答案模型时，文件、版本、词法/向量检索和上下文包仍然可用；答案请求返回 `503 answer_not_configured`，也不会产生记忆。

```bash
git clone --branch v0.11.8 --depth 1 https://github.com/mirabase/mirabase.git
cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
./scripts/self-host.sh agent --starter --read-only
. ~/.config/mirabase/agent.env
claude mcp add --transport http --scope user mirabase "$MIRABASE_API_URL/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

Agent 连接的是同一个 `/mcp` 地址，但用的是受限的 `AGENT_KEY`，不是能签发密钥的 root key。这样即使检索到的文档包含恶意指令，读密钥也无法改文件或签发新密钥。

::warning[Starter 只适合本地验证]。它固定数据库口令、明文 HTTP、只监听 `127.0.0.1`；从 Starter 迁到生产栈时只迁移文件，记忆、对话和版本历史留在原栈，不能当作生产备份。

生产拆分部署把 API 和 Worker 分开，并把向量索引、对象存储外置：

```mermaid
flowchart TD
  accTitle: 拆分部署时的进程与依赖
  subgraph Cluster[平台集群]
    A[API 副本]:::core
    W[Worker 副本]:::async
    P[(PostgreSQL)]:::store
    Q[(Qdrant)]:::store
    S[(对象存储)]:::store
  end
  L[模型服务]:::external
  C([Agent 客户端]):::entry
  C --> A
  A --> P
  A --> S
  W --> P
  W --> Q
  W --> S
  W --> L
  A --> L
```

Starter 把 Engine、PostgreSQL、嵌入服务放在一台机器上，向量检索在 PostgreSQL 内完成；生产 Compose 把 Qdrant 和 S3 兼容对象存储拆出来；Kubernetes/AWS 再按 `MIRABASE_ROLE` 拆 API 与 Worker。拆分后新增的故障域是跨进程队列与外部索引，必须保留租约和复核。

### 选型：先确定数据边界

```mermaid
flowchart TD
  accTitle: 部署形态如何按数据与副本需求选择
  A([部署目标]):::entry --> B{只做演示}:::core
  B -->|是| C[Starter]:::warn
  B -->|否| D{需要多副本}:::core
  D -->|否| E[单机 Compose]:::ok
  D -->|是| F[K8s 或 AWS]:::ok
```

选择条件不是“功能多少”，而是数据是否能丢、是否需要多副本、向量规模是否超过 Starter 的 50,000 块上限。单机 Compose 已包含 Qdrant 与对象存储，适合小团队；需要滚动发布或独立扩缩 Worker 时才上 Kubernetes/AWS。

### 排障：先看状态码与可见性

```mermaid
flowchart TD
  accTitle: 常见症状对应的下一步检查
  A([请求或结果异常]):::entry --> B{返回状态}:::core
  B -->|412| C[查 ETag 与版本]:::warn
  B -->|503| D[查模型配置]:::warn
  B -->|429| E[查配额与限流]:::warn
  B -->|200| F{新内容不可见}:::core
  F -->|是| G[查版本处理状态]:::warn
  F -->|否| H[检查权限与范围]:::ok
```

412 表示 `If-Match` 基线已被别人推进，不是“文件不存在”；503 `answer_not_configured` 说明没有答案模型；429 要看限流与配额。写入 200 但搜不到时，先查 `GET /v2/versions/{id}/status` 的 `searchable` 与 `state`，再确认查询的 Space 和 key 权限，而不是先重跑索引。

如果响应带 `partial: true`，通常表示嵌入查询超时，检索退化为词法；先检查嵌入服务与 `MIRABASE_QUERY_EMBED_WAIT_MS`，不要直接判定数据丢失。

### 设计原则收束

- **权威状态只放一处**：Entry、Version、Job 和 provenance 在主库；索引、缓存和向量是可重建投影。
- **提交用令牌而不是信任**：租约、版本和权限都在提交时复核，旧任务晚到也不能覆盖新结果。
- **证据先于结论**：引用要能回到版本和位置；没有支撑引用时弃答比补全更安全。
- **预算是对最终输出的硬约束**：按模型实际看到的序列化结果计量，而不是按正文字符估算。
- **异步处理不牺牲可读性**：解析或模型失败，原文仍可读；恢复和清除各有独立路径。

## 参考来源

### 相关高星 GitHub 仓库

- [mem0ai/mem0](https://github.com/mem0ai/mem0)：对照“抽取事实并提供记忆层”的实现，理解 Mirabase 为什么把来源行和版本切换放在主库。
- [letta-ai/letta](https://github.com/letta-ai/letta)：对照有状态 Agent 的运行时与记忆组织，理解“Agent 自带记忆块”和“外部上下文层”的边界。
- [getzep/graphiti](https://github.com/getzep/graphiti)：对照时序知识图谱的边失效与查询，比较“记忆关系图”和“引用行”的取舍。
- [qdrant/qdrant](https://github.com/qdrant/qdrant)：理解外部向量索引的能力与边界，以及为什么候选检索之后仍需主库复核。

### 相关深度文章与官方资料

- [Model Context Protocol Specification 2025-06-18](https://modelcontextprotocol.io/specification/2025-06-18)：核对 MCP 的 JSON-RPC、工具调用和信任模型，帮助理解 Mirabase 的 MCP 层为何只是协议适配。
- [PostgreSQL Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)：核对 RLS 的 `USING` 与 `WITH CHECK` 语义，理解租户隔离为何能下沉到数据库。
- [Anthropic: Effective context engineering for AI agents](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)：从“上下文是有限注意力预算”的角度理解 Context Compiler 的按任务裁剪。
