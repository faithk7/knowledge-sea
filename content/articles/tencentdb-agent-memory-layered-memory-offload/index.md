---
slug: tencentdb-agent-memory-layered-memory-offload
title: TencentDB Agent Memory 源码导读：L0–L3 分层记忆与符号化上下文卸载
summary: 以当前 main 分支源码为依据，拆解 TencentDB Agent Memory 的宿主适配、TdaiCore 生命周期、L0–L3 分层调度与存储、L1/L2/L3 提炼，以及 Offload 的 node_id 符号图与分级压缩；给出可复现的最小实现路径与已知边界。
topics:
- open-source
tags:
- architecture
- runtime
- state-machine
- typescript
- agent
language: zh
status: published
access: free
published_at: 2026-12-12T16:58:13Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/tencentcloud/tencentdb-agent-memory
  references:
  - https://deepwiki.com/tencentcloud/tencentdb-agent-memory
  generated_at: 2026-12-12T17:00:25.281Z
---

## 核心结论

TencentDB Agent Memory 不是“向量库 + 对话摘要”的单一路径，而是并行的两套记忆系统：长期记忆按 L0 对话、L1 原子记忆、L2 场景块、L3 画像逐层提炼；短期记忆则把工具日志卸载到文件，只把带 `node_id` 的 Mermaid 任务图留在上下文里。

它最值得借鉴的不是某一层 Prompt，而是四个工程边界：**证据与结构分离**（JSONL/SQLite 保存原文，Markdown 保存高层结构）、**按会话推进游标**（避免并发会话互相覆盖）、**分层串行队列**（L1/L2/L3 各自单消费者，失败可回填重试）、**符号回指**（`node_id` 把画布节点映射回 `refs/*.md` 原文）。

代价同样明显：系统同时维护文件游标、SQLite 状态、进程内调度状态和 Offload 的 JSONL/MMD 状态，最终一致性点很多；Gateway 的 `/recall` 只返回稳定上下文，不包含 L1 的 `prependContext`；Offload 的 JSONL 写入不是原子操作，L1.5 任务边界也只存在内存里。它适合单机、长会话、强调可追溯的个人 Agent，不适合直接当作多租户记忆服务。

## 背景

长会话 Agent 的上下文压力来自两类信息：一类是跨会话仍应记住的用户偏好、项目背景和 SOP；另一类是本任务内大量工具输出、搜索结果和错误日志。前者需要“记得久”，后者需要“忘得巧”。把两者都塞进向量库，会得到一堆无法解释来源的碎片；都塞进上下文，则会触发 context rot。

仓库把问题拆成两条独立管线。长期记忆用 L0–L3 分层解决“跨会话经验”，短期记忆用 Context Offload 解决“任务内信息过载”。README 报告了 token 下降与通过率提升的基准结果，但本文不复述为独立结论；本文只核对当前源码能证明的机制与边界。

需要先说明一个版本差异：当前 `main` 分支是单包结构，包含 OpenClaw 插件、独立 Gateway 和 Hermes provider，并未包含早期材料中的 `MemoryCore`、`MemoryProxy`、`MemoryKnowledge` 多服务目录。本文以实际 tarball 源码为准；未在源码中出现的部署细节，统一写“材料未说明”。

设计约束可以归纳为四条：宿主中立（同一 Core 服务 OpenClaw、Gateway、Hermes）、证据可回读（高层抽象必须能回到原文）、失败可降级（LLM/Embedding 不可用时仍能写 L0）、状态可恢复（进程重启后从 checkpoint 继续）。下文先看全景，再逐一拆解组件、运行链路与关键机制。

## 系统全景

先看系统边界：三种入口最终都汇入 `TdaiCore`，长期记忆管线与 Offload 运行时并列，二者共享文件状态但各自维护索引。

```mermaid
flowchart TD
    accTitle: TencentDB Agent Memory 系统全景
    A([OpenClaw 插件]):::entry --> C[TdaiCore 门面]:::core
    B([Gateway 入口]):::entry --> C
    C --> D[记忆管线]:::core
    C --> E[Offload 运行时]:::core
    D --> F[(SQLite 检索库)]:::store
    D --> G[(JSONL 与场景文件)]:::store
    E --> G
    D --> H[模型与向量服务]:::external
    E --> H
```

| 组件 | 主要职责 | 输入 → 输出 | 状态归属 | 源码入口 |
| --- | --- | --- | --- | --- |
| 宿主接入层 | 把 OpenClaw 事件、Gateway HTTP、Hermes 生命周期翻译成统一调用；注册工具与钩子 | 宿主事件/HTTP 请求 → `TdaiCore` 方法调用 | 无持久状态，适配器保持薄 | `index.ts`；`src/gateway/server.ts`；`hermes-plugin/memory/memory_tencentdb/` |
| TdaiCore 与回合钩子 | 统一身份、生命周期、召回与捕获编排；管理 store 与 scheduler 的启动门闩 | `CompletedTurn`/查询 → `RecallResult`/`CaptureResult` | `schedulerStartPromise`、`bgTasks`、store 句柄 | `src/core/tdai-core.ts`；`src/core/hooks/auto-capture.ts`、`auto-recall.ts` |
| 分层调度器 | 按会话累计轮次、阈值/空闲触发 L1、延时与轮询 L2、合并 L3、失败重试 | 会话消息 → L1/L2/L3 Runner 调用 | `PipelineSessionState` + checkpoint JSON | `src/utils/pipeline-manager.ts`；`checkpoint.ts`；`serial-queue.ts` |
| 存储与检索层 | SQLite 元数据、`vec0` 向量、FTS5 全文；TCVDB 服务端检索；Embedding 降级 | L0/L1 记录、查询向量 → 行/得分 | `vectors.db`、每日 JSONL、TCVDB 集合 | `src/core/store/types.ts`、`sqlite.ts`、`factory.ts` |
| 分层提炼器 | L1 抽取与去重、L2 场景归纳、L3 画像生成与导航 | L0 消息/L1 记录/场景 → 原子记忆/场景块/画像 | `records/`、`scene_blocks/`、`persona.md` | `src/core/record/`；`src/core/scene/`；`src/core/persona/` |
| Offload 运行时 | 工具对摘要、原文 refs、Mermaid 画布、L3 压缩、注入与回收 | `ToolPair` → `OffloadEntry`/MMD/压缩后的消息 | `~/.openclaw/context-offload/<agent>/` | `src/offload/` |

这套划分的核心原则是“**入口薄、核心中立、状态分层**”。入口只做协议翻译，不持有业务状态；Core 只依赖 `HostAdapter`、`LLMRunner`、`IMemoryStore` 三个抽象；底层事实放数据库和 JSONL，高层结构放 Markdown。这样 OpenClaw 进程内可以直接调用，Gateway/Hermes 也能复用同一套提炼逻辑，而不必复制 Prompt 与调度代码。

另一个关键边界是“长期”和“短期”不共享队列。长期记忆的 L1/L2/L3 由 `MemoryPipelineManager` 调度，Offload 由 `registerOffload` 单独注册钩子；两者都读写文件，但触发条件、保留策略和失败恢复互不阻塞。这样即使 Offload 的 L2 后端超时，长期记忆的 L1 仍能继续入库。

## 核心组件逐一拆解

### 宿主接入层

如果 Core 直接依赖 OpenClaw 的 `api.on`、`registerTool`，Gateway 和 Hermes 就必须复制一套业务逻辑；反过来，如果把 HTTP 请求处理写进 Core，单元测试就无法注入假宿主。接入层的职责是把“谁在调用、当前会话是谁、日志往哪写、LLM 怎么调”翻译成统一接口。

```mermaid
flowchart TD
    accTitle: 三种宿主入口汇入同一个 Core
    A([OpenClaw 事件]) --> D[插件适配器]:::core
    B([HTTP 请求]) --> E[Gateway 路由]:::core
    C([Hermes 生命周期]) --> F[Hermes 客户端]:::core
    D --> G[TdaiCore]:::entry
    E --> G
    F --> E
```

```ts
// src/core/types.ts — RuntimeContext / HostAdapter
export interface RuntimeContext {
  userId: string;
  sessionId: string;
  sessionKey: string;
  platform: "openclaw" | "hermes" | "cli" | "gateway" | string;
  agentIdentity?: string;
  agentContext?: "primary" | "subagent" | "cron" | "flush";
  workspaceDir: string;
  dataDir: string;
}

export interface HostAdapter {
  readonly hostType: "openclaw" | "hermes" | "standalone";
  getRuntimeContext(): RuntimeContext;
  getLogger(): Logger;
  getLLMRunnerFactory(): LLMRunnerFactory;
}
```

`RuntimeContext` 把身份、会话键、工作目录和数据目录一次性固定下来，后续 L0/L1 的分组、Offload 的目录隔离都依赖它。`HostAdapter` 只有三个方法，意味着接入一个新宿主不需要改 Core；`LLMRunnerFactory` 再隔离“用宿主内置模型还是 OpenAI-compatible HTTP”。

OpenClaw 侧在 `register()` 里先判断 `api.registrationMode === "cli-metadata"`：只注册 `memory-tdai` CLI 后立即返回，避免执行 `openclaw plugins list` 时初始化数据库。完整模式下才注册 `tdai_memory_search`、`tdai_conversation_search` 两个工具，以及 `before_prompt_build`、`before_message_write`、`agent_end`、`gateway_stop` 钩子。Gateway 侧是原生 `http.createServer`，`GET /health` 免鉴权，其余路由走可选的 Bearer 校验。Hermes 侧是 Python 客户端加 supervisor，按需拉起 Gateway 并轮询 `/health`。

自己实现时，先定义 `HostAdapter` 和 `LLMRunner` 两个接口，再写一个内存假宿主跑通召回/捕获，最后才接真实宿主。最小版本只需保留 `sessionKey`、`dataDir` 和 `run(prompt)` 三个能力；不要在适配器里做记忆逻辑，否则第二个宿主就会分叉。

### TdaiCore 与回合钩子

并发请求下的初始化与关闭，是这套系统最容易出错的边界。Gateway 可能同时收到多个 `/capture`，每个都会触发 `handleTurnCommitted`；如果只用布尔标记“调度器已启动”，第一个请求在 `await` 前把标记置真，后续请求就会在 `scheduler.start()` 完成前修改会话状态，最后被 `start()` 的 `sessionStates.set` 覆盖。

```mermaid
classDiagram
    accTitle: TdaiCore 的依赖边界
    class HostAdapter {
        <<interface>>
        +getRuntimeContext() RuntimeContext
        +getLogger() Logger
        +getLLMRunnerFactory() LLMRunnerFactory
    }
    class OpenClawHostAdapter
    class StandaloneHostAdapter
    class TdaiCore {
        +initialize() Promise~void~
        +handleBeforeRecall(text, key) Promise~RecallResult~
        +handleTurnCommitted(turn) Promise~CaptureResult~
        +destroy() Promise~void~
    }
    class MemoryPipelineManager
    class IMemoryStore {
        <<interface>>
        +upsertL1(record, embedding) MaybePromise
        +searchL1Vector(embedding, topK) MaybePromise
    }
    class LLMRunnerFactory {
        <<interface>>
        +createRunner(opts) LLMRunner
    }
    HostAdapter <|.. OpenClawHostAdapter
    HostAdapter <|.. StandaloneHostAdapter
    TdaiCore --> HostAdapter
    TdaiCore --> MemoryPipelineManager
    TdaiCore --> IMemoryStore
    TdaiCore --> LLMRunnerFactory
```

```ts
// src/core/tdai-core.ts — ensureSchedulerStarted
private ensureSchedulerStarted(): Promise<void> {
  if (this.schedulerStartPromise) return this.schedulerStartPromise;
  if (!this.scheduler) return Promise.resolve();

  const scheduler = this.scheduler;
  this.schedulerStartPromise = (async () => {
    try {
      const checkpoint = new CheckpointManager(this.dataDir, this.logger);
      const cp = await checkpoint.read();
      scheduler.start(checkpoint.getAllPipelineStates(cp));
    } catch (err) {
      this.logger.error(`${TAG} Failed to restore checkpoint: ${err instanceof Error ? err.message : String(err)}`);
      scheduler.start({});
    }
  })();

  this.schedulerStartPromise.catch(() => {
    this.schedulerStartPromise = undefined;
  });

  return this.schedulerStartPromise;
}
```

`schedulerStartPromise` 同时承担“进行中”和“已完成”两种语义：并发调用者 `await` 同一个 Promise，成功后保留已 resolve 的 Promise 作为哨兵；失败则清空，让下一次请求可以重试。这比布尔标记多一个字段，但避免了启动竞态。

关闭路径同样有边界。`destroy()` 会先等 `storeReady`，再销毁 scheduler，然后等待 `bgTasks` 中延迟的 L0 embedding 写入，超时 5 秒；之后才关闭 `vectorStore` 和 `embeddingService`。Gateway 的 `gateway_stop` 又把整个清理过程包在 3 秒超时里。这两个超时不是重复：前者保护数据库连接，后者保护宿主进程退出。

`handleSessionEnd` 与 `destroy` 的语义被刻意分开：前者只 flush 指定会话的缓冲，不能重建 scheduler，否则会清掉其他并发会话的计时器和状态；后者才是进程级销毁。这个区分有专门的并发回归测试覆盖，源码注释也明确警告不要把两者合并。

自己实现时，最小版本只需要一个 `Promise<void>` 启动门闩、一个 `Set<Promise>` 后台任务集合，以及一个按 `sessionKey` 的 `flushSession`。不要在每个请求里 `new Scheduler()`；scheduler 必须是进程级单例，会话状态放在 Map 里。

### 分层调度器

如果每一轮对话都调用 LLM 抽取，成本和延迟都不可接受；如果只在会话结束时抽取，早期对话又无法参与当轮召回。调度器用“阈值 + 空闲超时 + 预热”解决这个矛盾，并用串行队列保证同一层不会并发写同一份状态。

```mermaid
flowchart TD
    accTitle: 一次回合提交后的 L1 触发路径
    A([回合提交]) --> B{达到阈值}:::core
    B -->|是| C[[L1 串行队列]]:::async
    B -->|否| D[空闲计时]:::warn
    D -->|超时| C
    C --> E{提取成功}:::core
    E -->|是| F[L2 计时]:::ok
    E -->|否| G[回填重试]:::danger
```

```ts
// src/utils/pipeline-manager.ts — runL1 失败回填
} catch (err) {
  this.logger?.error(`${TAG} [${sessionKey}] L1 runner failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);

  // On failure: put messages back into the buffer for retry
  const currentBuffer = this.messageBuffers.get(sessionKey) ?? [];
  this.messageBuffers.set(sessionKey, [...buffer, ...currentBuffer]);

  // Re-arm L1 idle timer for automatic retry (with max retry limit)
  const timers = this.getOrCreateTimers(sessionKey);
  timers.l1RetryCount += 1;
  if (timers.l1RetryCount <= this.L1_MAX_RETRIES) {
    timers.l1Idle.schedule(this.L1_RETRY_DELAY_MS, () => this.onL1IdleTimeout(sessionKey));
  } else {
    this.logger?.warn(`${TAG} [${sessionKey}] L1 max retries reached (${this.L1_MAX_RETRIES}), giving up auto-retry.`);
  }
  return; // don't advance state or trigger L2
}
```

失败时 buffer 被放回，`conversation_count` 不清零，L2 不推进；成功时才清零并推进预热阈值。这个顺序保证了“失败不丢消息”，但也意味着持续失败的会话会一直占用 buffer，直到下一次用户对话重置重试计数。

默认参数如下（以 `src/config.ts` 的 `parseConfig` 为准）：

| 参数 | 默认值 | 行为 |
| --- | --- | --- |
| `everyNConversations` | 5 | 达到阈值立即入 L1 队列 |
| `enableWarmup` | true | 新会话阈值 1→2→4→5，加速早期提取 |
| `l1IdleTimeoutSeconds` | 600 | 低于阈值时，空闲 10 分钟触发 |
| `l2DelayAfterL1Seconds` | 10 | L1 成功后至少等 10 秒再跑 L2 |
| `l2MinIntervalSeconds` | 900 | 同一会话两次 L2 至少间隔 15 分钟 |
| `l2MaxIntervalSeconds` | 3600 | 无新 L1 时每小时轮询一次 |
| `sessionActiveWindowHours` | 24 | 超过 24 小时不活跃则停止轮询 |

预热逻辑值得单独看：`warmup_threshold` 从 1 开始，每次 L1 成功后翻倍，达到 `everyNConversations` 时置 0 表示“已毕业”，之后直接用固定阈值。这样新会话第一轮就能建立初始记忆，而长期会话不会每轮都抽取。

L2 的计时器是“只提前、不延后”的：`desiredTime = max(now + delayAfterL1, lastL2 + minInterval)`，`tryAdvanceTo` 只在目标时间更早时生效。它的作用是让 L2 尽快看到新 L1，但绝不突破最小间隔。失败时重新 arm 最大间隔，保证最终会重试。

自己实现时，先做一个 `Map<sessionKey, {count, buffer}>` 加一个串行队列就够；L2/L3 可以等 L1 稳定后再加。不要一上来就做三层队列和预热，否则调参成本会超过收益。

### 存储与检索层

只存向量，无法解释一条记忆来自哪条消息；只存文件，无法在几千条记忆里做相似度检索。存储层因此维护三份数据：元数据表、向量表、全文表，共享同一个 `record_id`。

```mermaid
erDiagram
    accTitle: SQLite 中的记忆表关系
    L1_RECORDS ||--o| L1_VEC : 向量
    L1_RECORDS ||--o| L1_FTS : 全文
    L0_CONVERSATIONS ||--o| L0_VEC : 向量
    L1_RECORDS {
        string record_id PK
        string content
        string type
        int priority
        string scene_name
        string session_key
        string session_id
        string updated_time
        string metadata_json
    }
    L1_VEC {
        string record_id PK
        float embedding
        string updated_time
    }
    L1_FTS {
        string record_id
        string content
        string content_original
    }
    L0_CONVERSATIONS {
        string record_id PK
        string session_key
        string session_id
        string role
        string message_text
        int timestamp
    }
    L0_VEC {
        string record_id PK
        float embedding
        string recorded_at
    }
    EMBEDDING_META {
        string key PK
        string value
    }
```

```ts
// src/core/store/sqlite.ts — initSchema（裁剪）
this.db.exec(`
  CREATE TABLE IF NOT EXISTS l1_records (
    record_id TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    type TEXT DEFAULT '',
    priority INTEGER DEFAULT 50,
    scene_name TEXT DEFAULT '',
    session_key TEXT DEFAULT '',
    session_id TEXT DEFAULT '',
    timestamp_str TEXT DEFAULT '',
    timestamp_start TEXT DEFAULT '',
    timestamp_end TEXT DEFAULT '',
    created_time TEXT DEFAULT '',
    updated_time TEXT DEFAULT '',
    metadata_json TEXT DEFAULT '{}'
  )
`);

if (this.dimensions > 0) {
  this.db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS l1_vec USING vec0(
      record_id TEXT PRIMARY KEY,
      embedding float[${this.dimensions}] distance_metric=cosine,
      updated_time TEXT DEFAULT ''
    )
  `);
}
```

`l1_records` 是权威元数据，`l1_vec` 与 `l1_fts` 是两份可重建索引。`embedding_meta` 记录 provider/model/dimensions，配置变更时删除向量表并重建，避免“旧维度向量混进新模型查询”。当 `dimensions=0`（未配置 Embedding）时，`vec0` 表延迟创建，系统退化为 FTS-only。

FTS5 的 v1→v2 迁移是另一处细节：旧表把原文放在 `content`，新表把分词结果放 `content`、原文放 `content_original`。FTS5 不支持 `ALTER TABLE ADD COLUMN`，所以只能 DROP 后重建，再用 `rebuildFtsIndex()` 回填。这个迁移逻辑说明：全文索引可以丢，元数据不能丢。

`IMemoryStore` 用能力标志表达差异：SQLite 支持 `vectorSearch`/`ftsSearch`，TCVDB 支持 `nativeHybridSearch`/`sparseVectors`；上层按能力选择策略，而不是按后端类型分支。TCVDB 的 Embedding 在服务端完成，所以本地用 `NoopEmbeddingService`，集合名为 `${database}_l1_memories`、`${database}_l0_conversations`、`${database}_profiles`。

自己实现时，先保证 `record_id` 在元数据、向量、全文三处一致，并让向量写入失败只记警告、不回滚元数据。最小版本可以只建 `l1_records` + FTS5；等召回质量不够时再加 `vec0`。不要在没有 `embedding_meta` 的情况下直接建向量表，否则换模型时无法判断是否需要重建。

一个已核实的限制：默认 SQLite 后端没有 `pullProfiles`/`syncProfiles` 实现，L2/L3 的远端画像同步只存在于 TCVDB 路径；SQLite 的 `queryL1Records` 也不保存 `source_message_ids`，读回时统一为 `[]`。需要完整溯源时，应以 `records/*.jsonl` 为准。

### 分层提炼器

L0 记录的是“发生过什么”，L1 记录“值得记住什么”，L2 记录“这些记忆属于哪个场景”，L3 记录“这个人是谁”。如果只有 L1，召回会得到一堆孤立事实；如果直接跳到 L3，又会丢失细节证据。

```mermaid
flowchart TD
    accTitle: 从对话到画像的分层提炼
    A[(L0 原文)] --> B[L1 原子记忆]:::core
    B --> C[(L1 JSONL)]:::store
    B --> D[(SQLite 检索)]:::store
    C --> E[L2 场景块]:::async
    E --> F[(scene_index)]:::store
    F --> G[L3 画像]:::async
    G --> H[(persona.md)]:::ok
```

```ts
// src/core/record/l1-writer.ts — MemoryRecord / DedupDecision
export type MemoryType = "persona" | "episodic" | "instruction";

export interface MemoryRecord {
  id: string;
  content: string;
  type: MemoryType;
  priority: number;
  scene_name: string;
  source_message_ids: string[];
  metadata: EpisodicMetadata | Record<string, never>;
  timestamps: string[];
  createdAt: string;
  updatedAt: string;
  sessionKey: string;
  sessionId: string;
}

export type DedupAction = "store" | "update" | "merge" | "skip";

export interface DedupDecision {
  record_id: string;
  action: DedupAction;
  target_ids: string[];
  merged_content?: string;
  merged_type?: MemoryType;
  merged_priority?: number;
  merged_timestamps?: string[];
}
```

L1 抽取先过质量门（长度、符号、Prompt 注入等），再把消息切成“最近 10 条 + 之前 5 条背景”送 LLM；输出按场景分段，每段包含若干条 `persona`、`episodic`、`instruction` 记忆。随后 `batchDedup` 先做向量候选召回，再退到 FTS5，最后让 LLM 在 `store/update/merge/skip` 四个动作里选一个。候选召回完全不可用时，直接全部 store，避免为了去重而做 O(N) 全文件扫描。

写入顺序是“JSONL 先、向量后”：`writeMemory` 先 `appendFile`，再尝试 `upsertL1`；update/merge 会先从 VectorStore 删除目标 ID，但旧 JSONL 行保留，由清理器按“以 VectorStore 为准”对账。这保证了即使 Embedding 服务挂了，原子记忆仍然落盘。

L2 的场景块是带 META 的 Markdown：

```text
-----META-START-----
created: 2026-04-12T10:00:00+08:00
updated: 2026-04-12T10:05:00+08:00
summary: 排查网关超时
heat: 7
-----META-END-----

## 现象
...
```

`scene_index.json` 由工程侧扫描 `scene_blocks/*.md` 重建，LLM 只被允许访问 `scene_blocks/` 目录，不能改索引。这样即使 LLM 写坏了一个文件，索引仍可从文件系统恢复。`maxScenes=15` 是 Prompt 里的合并策略（达到 15 优先 MERGE、14 禁止 CREATE），不是代码里的硬删除。

L3 由 `PersonaTrigger` 按优先级判断：显式请求 > 冷启动 > 画像正文丢失恢复 > 首个场景块 > 累计 N 条新记忆。生成时只把“自上次画像以来变更过的场景”预加载给 LLM，没有变更且已有画像就直接跳过，避免每轮重写。画像正文写入 `persona.md` 后会重新追加 `## Scene Navigation`，导航按 `heat` 排序。

自己实现时，先定 `MemoryRecord` 和 `DedupDecision` 两个类型，再写 L1 的 JSONL 追加与 FTS 写入；L2 可以等 L1 稳定后再加，L3 等到用户明确说“记住我的偏好”时再做。不要一开始就追求三类记忆和四种去重动作，先把 `store` 与 `skip` 跑通。

这里有一个需要如实标注的边界：L1 Runner 一次最多取 50 条新 L0（`pipeline-factory.ts`），但 `extractL1Memories` 默认只把最近 10 条 + 5 条背景送进 Prompt（`l1-extractor.ts`），而游标会推进到这批 50 条的最大 `recordedAtMs`。超过 10 条的积压如何补齐，源码没有说明，材料未说明其预期行为。生产实现应把“送入 Prompt 的条数”和“推进游标的条数”对齐，或显式保留未处理游标。

### Offload 运行时

工具输出是长任务里最大的 token 消耗源。直接截断会丢证据，全部保留会撑爆上下文；Offload 的做法是“原文落盘 + 摘要入 JSONL + Mermaid 画布入上下文 + `node_id` 回指原文”。

```mermaid
flowchart TD
    accTitle: Offload 的摘要与画布生成路径
    A([工具调用]) --> B[L1 摘要]:::core
    B --> C[(refs 与 JSONL)]:::store
    C --> D{L2 触发}:::core
    D -->|空节点| E[生成 Mermaid]:::async
    D -->|超时| E
    E --> F[(MMD 画布)]:::store
    F --> G([注入上下文]):::ok
```

```ts
// src/offload/types.ts — OffloadEntry
export interface OffloadEntry {
  timestamp: string;
  node_id: string | null;
  tool_call: string;
  summary: string;
  result_ref: string;
  tool_call_id: string;
  session_key?: string;
  score?: number;
}

// src/offload/backend-client.ts — L2Response
export interface L2Response {
  fileAction: "write" | "replace";
  mmdContent?: string;
  replaceBlocks?: Array<{
    startLine: number;
    endLine: number;
    content: string;
  }>;
  nodeMapping: Record<string, string>;
}
```

目录布局是理解这套机制的关键：

```text
~/.openclaw/context-offload/<agent>/
├── offload-<sessionId>.jsonl   # 每个工具对一行，node_id 初始为 null
├── refs/<timestamp>.md         # 工具结果原文，entry.result_ref 指向它
├── mmds/<NNN>-<label>.mmd      # Mermaid 画布，NNN 同时是节点前缀
├── state.json                  # activeMmdFile / mmdCounter / lastL2TriggerTime
└── sessions-registry.json      # sessionKey → 真实 sessionId / offload 文件
```

L1 以 5 个工具对为一批，失败重试 3 次；仍失败则写“降级条目”（`score: 0`、`node_id: null`、摘要为截断结果），保证 L2/L3 仍能看到这条记录。L2 有两条触发条件：`node_id=null` 的条目达到 4 条，或距上次 L2 超过 300 秒。它只处理“被 L1.5 判定为长任务、且边界指向某个 MMD”的条目，`HEARTBEAT.md` 会被排除。

L2 的产出是 MMD 文件和 `nodeMapping`。回填时，映射命中的条目写入 `NNN-Nn`；未命中的 `wait` 条目回退到“映射里出现频率最高的节点号”，再退到“MMD 文本里最大的 `NNN-Nn`”；都没有就保持 `wait`，等下一轮重试。这个回退策略是符号图能闭合的关键，但也意味着映射错误会被放大到多个条目。

LLM 客户端有两种模式：`local` 用 `LocalLlmClient` 直接调 OpenAI-compatible API，`backend` 用 `BackendClient` 调 `/offload/v1/l1/summarize`、`/l15/judge`、`/l2/generate`。`l2-mermaid.ts` 的注释写“本地 L2 已移除，全部走 backend”，但 `LocalLlmClient` 实际实现了 `l2Generate`，`registerOffload` 也按 `mode` 选择客户端；这里应以运行时代码为准，注释是过期信息。

自己实现时，先定义 `OffloadEntry` 和 `L2Response`，再写三个文件：`refs/<id>.md`、`offload-<session>.jsonl`、`mmds/001-task.mmd`。最小闭环是“工具调用后写 ref + JSONL，下一轮把 MMD 作为 user 消息注入”，`node_id` 可以先用固定前缀加序号。不要先做 L1.5 任务边界；等确实有多任务切换时再加。

已核实的实现风险：`appendOffloadEntries` 只是 `appendFile`，没有 tmp+rename 或 fsync；`rewriteAllOffloadEntries` 是整文件 `writeFile`。多进程同时写同一 agent 目录时的安全性，材料未说明。L1.5 的 `l15Boundaries` 只存在内存，进程重启后旧的 `node_id=null` 条目可能失去边界归属，源码没有说明恢复策略。

## 核心运行链路

四条链路分别回答四个问题：进程如何启动、回合如何变成记忆、召回如何注入、Offload 如何把工具日志变成画布。

### 链路一：启动与装配

```mermaid
sequenceDiagram
    accTitle: 插件启动与调度器延迟启动
    participant H as 宿主
    participant P as 插件
    participant C as TdaiCore
    participant S as 存储
    participant Q as 调度

    H->>P: register
    P->>C: 构造并 initialize
    C->>S: initStores
    C->>Q: createPipelineManager
    C-->>P: 返回，存储未就绪
    S-->>C: storeReady
    C->>Q: 注入 L1/L2/L3 Runner
    Note over C,Q: 首个回合捕获才启动调度器
    H->>C: agent_end
    C->>Q: ensureSchedulerStarted
    Q-->>C: checkpoint 已恢复
```

```ts
// src/core/tdai-core.ts — initialize（裁剪）
async initialize(): Promise<void> {
  initDataDirectories(this.dataDir);

  // Initialize stores (async)
  this.storeReady = this.initStores();

  // Create pipeline manager (sync — does not need store)
  if (this.cfg.extraction.enabled) {
    this.scheduler = createPipelineManager(this.cfg, this.logger, this.sessionFilter);
    this.storeReady
      .then(() => this.wirePipelineRunners())
      .catch((err) => {
        this.logger.error(`${TAG} Store init failed; wiring pipeline runners in degraded mode`);
        this.wirePipelineRunners();
      });
  }
}
```

`initialize()` 返回时 `storeReady` 可能还没 resolve，这是有意为之：OpenClaw 的 `register()` 不能阻塞太久。`handleBeforeRecall` 和 `handleTurnCommitted` 都会先 `await storeReady`，但 `searchMemories`、`searchConversations` 和 Gateway 的 `/health` 不会。这意味着启动瞬间发起的搜索可能返回空结果，`/health` 也可能短暂报 `degraded`。如果要在生产里消除这个窗口，应让搜索路径同样等待 `storeReady`，或让 `initialize()` 显式返回就绪信号。

`wirePipelineRunners` 还会用 `countL0()`/`countL1()` 重算 checkpoint 计数，避免清理器删文件后计数漂移，导致画像阈值永远不触发。这是一个容易被忽略的恢复步骤：checkpoint 不是只读的，它在启动时会被真实数据校正。

### 链路二：回合捕获与分层提炼

```mermaid
sequenceDiagram
    accTitle: 一次回合从 L0 到 L3
    participant H as 宿主
    participant C as TdaiCore
    participant K as 检查点
    participant Q as 调度
    participant E as 提炼
    participant S as 存储

    H->>C: agent_end
    C->>K: captureAtomically
    K->>S: 追加 L0 JSONL
    K->>K: 推进会话语义游标
    C->>Q: notifyConversation
    alt 达到阈值
        Q->>E: L1 入队
    else 未达阈值
        Q->>Q: 重置空闲计时
    end
    E->>S: L1 JSONL 与向量
    E-->>Q: L1 完成
    Q->>E: L2 延时任务
    E->>S: 场景块与索引
    Q->>E: L3 画像
```

```ts
// src/utils/checkpoint.ts — captureAtomically
async captureAtomically(
  sessionKey: string,
  pluginStartTimestamp: number | undefined,
  fn: (afterTimestamp: number) => Promise<{ maxTimestamp: number; messageCount: number } | null>,
): Promise<void> {
  await this.mutate(async (cp) => {
    const state = this.getRunnerState(cp, sessionKey);
    let afterTimestamp = state.last_captured_timestamp || 0;

    if (afterTimestamp === 0 && pluginStartTimestamp && pluginStartTimestamp > 0) {
      afterTimestamp = pluginStartTimestamp;
    }

    const result = await fn(afterTimestamp);

    if (result) {
      state.last_captured_timestamp = result.maxTimestamp;
      cp.last_captured_timestamp = Math.max(cp.last_captured_timestamp, result.maxTimestamp);
      cp.total_processed += result.messageCount;
      cp.l0_conversations_count += 1;
    }
  });
}
```

`captureAtomically` 把“读游标 → 写 L0 → 推进游标”放进同一个文件锁临界区，防止两个并发 `agent_end` 读到同一个旧游标、写出重复 L0。锁是进程内的 per-file Promise 链，写入用 tmp+rename 原子替换 checkpoint；但 L0 JSONL 本身是 `appendFile`，不是事务文件，崩溃时可能留下半行。读取侧会跳过无法解析的行，因此半行不会毒化整个文件。

捕获完成后，即使 `filteredMessages` 为空，`auto-capture` 仍会调用一次 `notifyConversation(sessionKey, [])`，让 `conversation_count` 前进。这是有意的：某些回合只有工具调用、没有可捕获文本，但轮次仍应计入 L1 触发阈值。L1 失败时 buffer 回填、`conversation_count` 保留；L1 成功后清零并推进 L2 计时。L2 成功后再触发 L3，L3 是全局单飞，运行中再次触发只会置 `l3Pending`，合并成一次补跑。

### 链路三：召回与注入

```mermaid
sequenceDiagram
    accTitle: 回合开始前的混合召回
    participant H as 宿主
    participant C as TdaiCore
    participant R as 召回
    participant S as 存储
    participant F as 文件

    H->>C: before_prompt_build
    C->>R: performAutoRecall
    par 关键词
        R->>S: searchL1Fts
    and 向量
        R->>S: searchL1Vector
    end
    R->>F: persona.md 与 scene_index
    R-->>C: prepend 与 append
    C-->>H: 注入上下文
```

```ts
// src/core/hooks/auto-recall.ts — searchHybrid 的 RRF 融合
const RRF_K = 60;
const mergedMap = new Map<string, { rrfScore: number; formatable: FormatableMemory }>();

for (let rank = 0; rank < keywordResults.length; rank++) {
  const r = keywordResults[rank];
  const id = r.record.id;
  const rrfScore = 1 / (RRF_K + rank + 1);
  const existing = mergedMap.get(id);
  if (existing) existing.rrfScore += rrfScore;
  else mergedMap.set(id, { rrfScore, formatable: recordToFormatable(r.record) });
}

for (let rank = 0; rank < embeddingResults.length; rank++) {
  const r = embeddingResults[rank];
  const id = r.record_id;
  const rrfScore = 1 / (RRF_K + rank + 1);
  const existing = mergedMap.get(id);
  if (existing) existing.rrfScore += rrfScore;
  else mergedMap.set(id, { rrfScore, formatable: vectorResultToFormatable(r) });
}

const sorted = [...mergedMap.entries()]
  .sort((a, b) => b[1].rrfScore - a[1].rrfScore)
  .slice(0, maxResults);
```

召回把“稳定内容”和“动态内容”分开：`persona.md`、`scene_index`、工具使用指南放 `appendSystemContext`，可被 Provider 的 Prompt Cache 复用；L1 相关记忆放 `prependContext`，每轮变化，不污染系统提示缓存。这是 `CHANGELOG` 0.3.0 明确记录的设计调整。

`performAutoRecall` 用 `Promise.race` 包了一个 5 秒超时；超时后直接跳过记忆注入，避免阻塞用户。但 race 不会取消正在进行的 FTS/Embedding 查询，底层请求仍会跑完。高并发下这会放大 Embedding 服务压力，生产实现应把 `AbortSignal` 传到底层。

一个 API 缺口需要明确：Gateway 的 `RecallResponse` 只有 `context`、`strategy`、`memory_count`，`handleRecall` 只把 `appendSystemContext` 放进 `context`，没有返回 `prependContext`。因此通过 HTTP 接入的客户端拿不到本轮 L1 记忆，尽管 `memory_count` 会显示召回数量。要用全量召回，应直接调用 `TdaiCore.handleBeforeRecall`，或扩展 Gateway 响应字段。

### 链路四：Offload 工具回调与 MMD 注入

```mermaid
sequenceDiagram
    accTitle: 工具结果从回调到画布注入
    participant H as 宿主
    participant O as Offload
    participant S as 存储
    participant L as L1
    participant M as L2

    H->>O: after_tool_call
    O->>S: 写入 refs 原文
    O->>S: 追加 offload JSONL
    O->>L: 待处理达 4 条
    L-->>O: 摘要与空 node_id
    O->>M: 空节点达 4 或 300 秒
    M->>S: 写入 MMD 并回填节点
    H->>O: before_prompt_build
    O-->>H: 注入活跃 MMD
```

```ts
// src/offload/mmd-injector.ts — injectMmdIntoMessages
const activeMsg: any = {
  role: "user",
  content: [{ type: "text", text: activeMmdText }],
  [MMD_MESSAGE_MARKER]: "active",
};
const insertIdx = findActiveMmdInsertionPoint(messages);
messages.splice(insertIdx, 0, activeMsg);

// 下一次注入前先移除旧画布，避免重复
removeMmdMessages(messages);
```

注入位置有讲究：如果最新用户消息在消息列表后半段，就插在它后面；否则插在尾部工具块之前，并向前回退以避免拆散 `tool_use`/`tool_result` 对。MMD 消息带 `_mmdContextMessage` 标记，下一轮先删旧再插新，保证不会累积多份画布。

L2 生成不是每轮都跑：先由 L1.5 判断当前任务是否长任务、是否切换、目标 MMD 是哪个；只有 `l15Settled` 为真且边界指向某个 MMD，L2 才会处理该边界内的空节点。L1.5 失败时会 fail-safe：清空 `activeMmd`、把边界标为 short、关闭注入，避免把错误任务图灌进上下文。

Gateway 没有流式协议：`sendJson` 始终设置 `Content-Length` 并一次性 `res.end`，没有 SSE 或 chunked。`/seed` 是同步阻塞的，Hermes 客户端给它 300 秒超时。材料未说明任何流式事件契约，接入方不应假设存在增量事件。

## 关键机制与设计取舍

### 机制：分层触发与串行队列

读图目标：看清一个会话在“缓冲、L1、L2、L3”之间如何迁移，以及失败时回到哪里。

```mermaid
stateDiagram-v2
    accTitle: 会话调度状态
    [*] --> 缓冲中
    缓冲中 --> L1排队: 达阈值
    缓冲中 --> L1排队: 空闲超时
    L1排队 --> L1运行: 出队
    L1运行 --> L2等待: 成功
    L1运行 --> 缓冲中: 失败回填
    L2等待 --> L2运行: 延时到
    L2运行 --> L3运行: 完成
    L2运行 --> L2等待: 失败重排
    L3运行 --> 缓冲中: 新回合
```

这张图是“字段组合出的调度状态”，不是源码里的单一枚举。源码用 `conversation_count`、`warmup_threshold`、`l1Queued`、`l2Queued`、`l3Running`、`l3Pending` 等字段共同表达状态。

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 缓冲中 | 回合提交，未达阈值 | buffer 累积，空闲计时重置 | 等下一回合或空闲超时 |
| L1排队 | 达阈值或空闲超时 | 每会话 `l1Queued` 去重，FIFO | 等待串行队列出队 |
| L1运行 | 出队 | buffer 被取走；失败回填，成功清零 | 成功推进 L2，失败 30 秒后重试，最多 5 次 |
| L2等待 | L1 成功 | `max(now+10s, lastL2+900s)`，只提前不延后 | 等延时或最大间隔 |
| L2运行 | 计时器触发 | 带 cursor 增量抽取；失败重排最大间隔 | 成功更新 cursor 并触发 L3 |
| L3运行 | L2 完成 | 全局单飞；运行中再触发只置 pending | 合并补跑，不并发 |

```ts
// src/utils/checkpoint.ts — PipelineSessionState
export interface PipelineSessionState {
  conversation_count: number;
  last_extraction_time: string;
  last_extraction_updated_time: string;
  last_active_time: number;
  l2_pending_l1_count: number;
  warmup_threshold: number;
  l2_last_extraction_time: string;
}
```

不变量有三个：同一会话同一时刻最多一个 L1 任务；L1 成功前 `conversation_count` 不清零；L2 的 cursor 只前进不后退。代价是队头阻塞：`l1Queue` 是全局单消费者，一个慢会话的 L1 会挡住其他会话；`SerialQueue` 没有按会话轮转。对单用户场景可以接受，对多租户场景需要改成“每会话队列 + 全局并发上限”。

另一个取舍是“进程内状态 + checkpoint 恢复”。checkpoint 只持久化 `PipelineSessionState` 和 runner 游标，不持久化 buffer、timer、`l1Queued`。进程崩溃时未处理的 buffer 会丢，只能靠 L0 JSONL 重新读取；调度器恢复时用 `recoverPendingSessions` 给有 pending 的会话重新 arm L2 计时器。这是“至少不重复、可能丢未提交”的语义，适合本地 Agent，不适合计费型任务。

最小实现：一个 `Map<sessionKey, SessionState>`、一个 `SerialQueue`、一个可重置定时器、一个单调 cursor。先保证“失败回填、成功清零、cursor 前进”，再考虑预热和 L2 轮询。

### 机制：node_id 符号图与按需回读

读图目标：看清一个工具条目如何从“无节点”变成“可回读的符号”，以及映射失败时停留何处。

```mermaid
flowchart TD
    accTitle: node_id 的分配与回退
    A([L1 条目]) --> B{node_id 为空}:::core
    B -->|是| C[标记 wait]:::warn
    B -->|否| F[写入节点号]:::ok
    C --> D[L2 生成映射]:::async
    D --> E{映射命中}:::core
    E -->|是| F
    E -->|否| G[回退或等待]:::danger
```

```ts
// src/offload/pipelines/l2-mermaid.ts — backfillNodeIds
export async function backfillNodeIds(
  ctx: StorageContext,
  nodeMapping: Record<string, string>,
  waitIds: Set<string>,
  logger: PluginLogger,
  options?: { mmdFallbackText?: string | null; mmdPrefix?: string },
): Promise<void> {
  const mapping = normalizeNodeMapping(nodeMapping);
  const mmdFallbackText = options?.mmdFallbackText ?? null;
  const mmdPrefix = options?.mmdPrefix ?? "000";
  const allEntries = await readAllOffloadEntries(ctx);
  let changed = false;
  const mappedNodeIds = Object.values(mapping);
  const fallbackFromMapping = getMostFrequent(mappedNodeIds);
  const fallbackFromMmd = pickMmdDerivedFallbackNodeId(mmdFallbackText ?? "", mmdPrefix);
  const effectiveFallback = fallbackFromMapping || fallbackFromMmd;

  for (const entry of allEntries) {
    const mapped = mapping[entry.tool_call_id];
    if (mapped) {
      entry.node_id = mapped;
      changed = true;
      continue;
    }
    if (entry.node_id === "wait" && waitIds.has(entry.tool_call_id)) {
      if (effectiveFallback) {
        entry.node_id = effectiveFallback;
        changed = true;
      }
    }
  }
  if (changed) await rewriteAllOffloadEntries(ctx, allEntries);
}
```

`node_id` 是 MMD 节点与 JSONL 条目的唯一连接键。L1 刚写入时它是 `null`；L2 调用前把待处理条目改成 `"wait"`，防止重复提交；L2 返回 `nodeMapping` 后回填为 `NNN-Nn`。如果后端没有返回映射，回退顺序是“映射里最高频节点 → MMD 文本里最大节点号 → 保持 wait”。这个顺序保证画布不会出现悬空节点，但会把多个未映射条目集中到一个节点上，降低回读精度。

MMD 文件名的 `NNN` 前缀同时是节点号前缀，`nextMmdNumber` 取“磁盘最大前缀 + 1”，所以节点号在 agent 目录内唯一。L2 触发只看 `null` 或 `wait` 且被 L1.5 边界覆盖的条目，心跳文件 `HEARTBEAT.md` 被排除，`wait` 条目要等 120 秒才重试。这些条件共同避免“每轮都重跑 L2”。

取舍是“符号密度 vs 映射脆弱性”。Mermaid 画布能把数万 token 的日志压到几百 token，但映射依赖 L2 LLM 的输出格式；一旦 `nodeMapping` 缺失，回退策略只能保证“有节点”，不能保证“节点正确”。生产实现应把 `nodeMapping` 当作协议字段校验，缺失时宁可保持 `wait` 并告警，不要静默回退到高频节点。

最小实现：固定 `NNN-Nn` 编号、把 `tool_call_id → node_id` 写成一张表、在写 MMD 的同一事务里回填 JSONL。先不要做“最高频回退”，等映射稳定后再加。

### 机制：上下文预算的三级压缩

读图目标：看清 50%、85%、95% 三个阈值下分别触发什么，以及压缩顺序。

```mermaid
flowchart TD
    accTitle: 上下文预算的压缩顺序
    A([上下文 token]) --> B{达到八成五}:::core
    B -->|是| C[激进删头]:::danger
    B -->|否| D{达到五成}:::core
    D -->|是| E[温和替换]:::warn
    D -->|否| F{达到九成五}:::core
    C --> F
    E --> F
    F -->|是| G[应急压缩]:::danger
    F -->|否| H([继续请求]):::ok
```

```ts
// src/offload/hooks/after-tool-call.ts — 阈值判定（裁剪）
const aggressiveRatio = pluginConfig?.aggressiveCompressRatio ?? PLUGIN_DEFAULTS.aggressiveCompressRatio;
const aggressiveThreshold = Math.floor(contextWindow * aggressiveRatio);

const utilisation = snap.totalTokens / contextWindow;
const aboveMild = snap.totalTokens >= mildThreshold;
const aboveAggressive = snap.totalTokens >= aggressiveThreshold;

if (snap.totalTokens < mildThreshold) {
  return { mildReplacedCount: 0, aggressiveDeletedCount: 0, emergencyTriggered: false };
}
```

实际顺序是“先激进、再温和、最后应急”，不是按阈值从低到高逐级升级：达到 85% 先删最旧的消息头；只要仍高于 50%，再对可替换的工具结果做摘要替换；达到 95% 或 `_forceEmergencyNext` 时，执行头部删除 → 尾部最大工具对删除 → 原地截断，目标降到 60%。

温和压缩只替换“摘要比原文短”的工具结果，并优先替换 `score` 高的条目；`score` 由 L1 标注（0–10，越高越可替换）。激进压缩保留至少 2 条消息、且绝不删除最后一条真实用户消息；如果删到 0 仍未达标，会置 `_forceEmergencyNext`，让下一次进入应急路径。

MMD 的预算规则不一致：活跃 MMD 不计入 `mmdMaxTokenRatio`，只有历史 MMD 受 20% 预算限制（完整 → 仅 META → 跳过）。这意味着一个超大的活跃画布仍可能挤占上下文；源码没有对活跃 MMD 做硬截断，材料未说明其上限。

已核实的实现瑕疵有两个。第一，token 计数用了两套编码：上下文快照用 `o200k_base`，L3 压缩计数器默认 `cl100k_base`，阈值判断和删除估算可能偏差。第二，`aggressiveDeleteRatio` 被读取并传入，但 `aggressiveCompressUntilBelowThreshold` 内部并未使用它，实际删除量由“降到阈值所需的 token 数”决定；配置项与行为不一致。

最小实现：只保留一个 tokenizer、一组阈值（50/85/95）、一个“保留最后用户消息”的硬约束。先做温和替换，确认不会丢关键证据后再开激进删除；应急路径必须配“原文 refs 可回读”，否则压缩就是不可逆丢失。

## 实践建议与设计启示

### 最小接入与运行边界

```mermaid
flowchart TD
    accTitle: 最小接入路径
    A([安装插件]) --> B[写入配置]
    B --> C[重启 Gateway]
    C --> D[(memory-tdai 目录)]
    D --> E[注册钩子与工具]
    E --> F([开始记忆])
```

OpenClaw 的最小安装只有两步：

```bash
openclaw plugins install @tencentdb-agent-memory/memory-tencentdb
openclaw gateway restart
```

```jsonc
// ~/.openclaw/openclaw.json（最小）
{
  "memory-tencentdb": {
    "enabled": true
  }
}
```

默认使用 SQLite + `sqlite-vec`，Embedding 默认 `provider=none`，因此不需要外部向量服务即可先跑通 L0/L1 与 FTS 召回。数据目录是 `<OpenClaw state>/memory-tdai`，默认即 `~/.openclaw/memory-tdai`，包含 `conversations/`、`records/`、`scene_blocks/`、`.metadata/` 和 `vectors.db`。

需要短期压缩时，再按 README 打开 `config.offload.enabled`，并在 `plugins.slots.contextEngine` 指向 `memory-tencentdb`；Offload 的数据目录独立，默认 `~/.openclaw/context-offload`。不要在第一版同时开 L2/L3 和 Offload，先确认 L1 的写入与召回稳定。

三种运行形态的边界如下：

| 形态 | 进程边界 | 默认端口 | 状态位置 |
| --- | --- | --- | --- |
| OpenClaw 插件 | 与宿主同进程 | 无 | `~/.openclaw/memory-tdai` |
| Gateway | 独立 HTTP 进程 | 8420 | `~/.memory-tencentdb/memory-tdai` |
| Hermes provider | Python 进程，按需拉起 Gateway | 8420 | 由 Gateway 管理 |

Gateway 默认绑定 `127.0.0.1`、默认不鉴权；一旦绑定非 loopback 且未设 `TDAI_GATEWAY_API_KEY`，所有 `/capture`、`/recall`、`/search/*` 都对网络开放。生产部署必须设置 Bearer key，并限制 CORS allow-list。

### 选型：SQLite、TCVDB 还是 Gateway

```mermaid
flowchart TD
    accTitle: 存储与接入形态选型
    A([部署形态]) --> B{需要 HTTP 接入}:::core
    B -->|是| C[HTTP 网关]:::core
    B -->|否| D[OpenClaw 插件]:::core
    C --> E{数据规模}:::core
    D --> E
    E -->|单机| F[SQLite 后端]:::ok
    E -->|托管| G[TCVDB 后端]:::warn
```

| 场景 | 选择 | 代价 / 边界 |
| --- | --- | --- |
| 单人本地 Agent，想最快跑通 | SQLite + 关闭 Embedding | 只有 FTS；语义召回缺失，需后续补向量 |
| 单人本地，需要语义召回 | SQLite + 外部 Embedding | 需要 OpenAI-compatible `/embeddings`；模型变更会触发重建 |
| 多机/托管，数据量较大 | TCVDB | 需要 URL/API Key/database；Embedding 在服务端；SQLite 的本地画像同步不可用 |
| 已有自己的 Agent 服务 | Gateway | 无 SSE；`/recall` 只回稳定上下文；`/seed` 阻塞 |
| 需要 Offload 的 L4 Skill | `mode=backend` | 需要后端 `/offload/v1/*`；本地模式 `l4Generate` 返回 null |
| 只想本地压缩、不接后端 | `mode=local` + `offload.model` | 支持 L1/L1.5/L2；L4 与远端状态上报不可用 |

选型的核心不是“哪个后端更强”，而是“你能接受哪种失败”。SQLite 的失败是本地文件损坏/维度不匹配，可备份可重建；TCVDB 的失败是网络与远端配额，重试成本更高；Gateway 的失败是 HTTP 边界，排障要同时看宿主与网关日志。

### 排障：从症状到下一检查

```mermaid
flowchart TD
    accTitle: Offload 无画布注入的排查路径
    A([没有 MMD 注入]) --> B{开关与模型}:::core
    B -->|缺失| C[补配置]:::danger
    B -->|就绪| D{L1.5 已结算}:::core
    D -->|否| E[等待或查 L1.5]:::warn
    D -->|是| F{node_id 已映射}:::core
    F -->|否| G[查 L2 与边界]:::danger
    F -->|是| H[检查注入与预算]:::ok
```

| 症状 | 优先检查 | 下一步 |
| --- | --- | --- |
| 完全没有召回 | `recall.enabled`、`sessionKey` 是否为空、`persona.md`/`scene_index` 是否存在 | 看 `Recall timed out` 日志；确认 `vectors.db` 可打开 |
| 有 L0 没有 L1 | `extraction.enabled`、`conversation_count` 是否达阈值、LLM 凭证 | 查 `records/*.jsonl` 与 L1 失败日志；必要时调低 `everyNConversations` |
| 有 L1 没有场景 | L2 cursor、`scene_blocks/` 是否为空、场景提取是否报错 | 看 `SceneExtractor` 日志；确认 `.metadata/scene_index.json` 可重建 |
| 有场景没有画像 | `persona.triggerN`、`scenes_processed`、`persona.md` 正文 | 手动触发一次显式 `request_persona_update` 验证生成链 |
| 没有 MMD | `offload.enabled`、`mode`、模型/后端、`l15Settled` | 按上图逐级检查；看 `node_id` 是否长期为 `null`/`wait` |
| Gateway 401/连不上 | `TDAI_GATEWAY_API_KEY`、host/port、`/health` | `curl http://127.0.0.1:8420/health`；确认绑定的是 loopback |

排障时优先看“状态文件是否存在”，再看“日志里最后一次状态推进”。例如 L1 卡住时，`conversation_count` 是否在涨、`l1Queued` 是否长期为真、buffer 是否被回填，这三件事能快速区分“没触发”“触发但 LLM 失败”“触发但队列阻塞”。

### 值得迁移的设计原则

| 原则 | 结论 | 适用条件 / 代价 |
| --- | --- | --- |
| 证据在下，结构在上 | 原文进 JSONL/SQLite，高层结构进 Markdown | 需要可回读；代价是双写与对账 |
| 游标按会话隔离 | 每个 session 独立 L0/L1 cursor | 多会话并发必需；代价是 checkpoint 结构更复杂 |
| 分层串行队列 | L1/L2/L3 各自单消费者，失败回填 | 单机足够；多租户需按会话分片，否则队头阻塞 |
| 符号 + 回指 | MMD 只放结构，`node_id` 指回 refs | 适合长任务；代价是映射错误会放大 |
| 先降级再失败 | Embedding 失败仍写 JSONL；FTS 不可用退关键词 | 本地 Agent 必需；代价是召回质量不稳定 |
| 稳定/动态上下文分离 | 画像/场景进 system，L1 记忆进 user | 有 Prompt Cache 时收益明显；无缓存时只是结构更清晰 |

最值得迁移的是“游标 + 串行队列 + 证据回读”这三件套，而不是具体的 Prompt。它们与模型无关，换成任何 LLM 都成立。最不值得照搬的是“一开始就上三层记忆 + Offload”：状态机、文件格式、重试路径会同时膨胀，调参成本远高于收益。

已知限制需要明确：

- Gateway 的 `/recall` 不返回 `prependContext`，HTTP 客户端拿不到本轮 L1 记忆；且 Gateway 没有 SSE/streaming。
- `TdaiCore.initialize()` 不等待 `storeReady`，启动瞬间的 `searchMemories`/`searchConversations` 和 `/health` 可能看到未就绪状态。
- L1 一次取 50 条 L0，但只把最近 10 条 + 5 条背景送 Prompt，游标却推进到 50 条的最大时间；积压处理材料未说明。
- Offload 的 `offload-*.jsonl` 是普通 `appendFile`，L1.5 边界只在内存；多进程与重启恢复的材料未说明。
- SQLite 后端没有 `pullProfiles`/`syncProfiles`，L2/L3 远端同步只在 TCVDB 路径；SQLite 读回 L1 时 `source_message_ids` 丢失。
- Offload 的 `aggressiveDeleteRatio`、`maxPairsPerBatch` 等配置项在源码中存在“读取但未生效”的情况；阈值与压缩实现应以实际代码为准。

## 参考来源

### 相关高星 GitHub 仓库

- [mem0ai/mem0](https://github.com/mem0ai/mem0)：以扁平记忆层和向量检索为主的对照实现，可用来比较“分层场景/画像”与“单层事实抽取”的差异。
- [letta-ai/letta](https://github.com/letta-ai/letta)：状态化 Agent 与分层记忆平台，适合对照 MemGPT 风格的上下文管理。
- [getzep/graphiti](https://github.com/getzep/graphiti)：面向 Agent 的实时知识图谱，提供另一种“关系化记忆”而非场景块/画像的取舍。
- [openclaw/openclaw](https://github.com/openclaw/openclaw)：本文插件与钩子的宿主运行时，理解 `before_prompt_build`、`agent_end` 等生命周期的基础。
- [asg017/sqlite-vec](https://github.com/asg017/sqlite-vec)：SQLite 向量扩展，本文 `l1_vec`/`l0_vec` 的底层依赖。

### 相关深度文章与官方资料

- [Effective context engineering for AI agents](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)：解释 context rot、compaction、结构化笔记与 just-in-time 检索，是理解“为何要分层与卸载”的背景材料。
- [MemGPT: Towards LLMs as Operating Systems](https://arxiv.org/abs/2310.08560)：虚拟上下文管理与分层内存的经典论文，可对照本文 L0–L3 与 Offload 的“快慢内存”思路。
- [Mermaid documentation](https://mermaid.js.org/intro/)：本文 Offload 画布与文章内所有图的语法依据，重点看 flowchart、sequenceDiagram、stateDiagram 与 erDiagram。
