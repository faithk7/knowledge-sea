# Knowledge Sea — 系统架构设计

**状态：** 草案（v2 — 本地优先可扩展架构）  
**日期：** 2026-12-05  
**配套文档：** [产品需求文档（PRD）](./PRD.md)

当前桌面应用内嵌 Rust 服务与 Worker（`src-tauri/`），直接托管 Vite SPA；本文同时描述与其保持行为一致的原版 Next.js/Node 运行时（`src/`）。

---

## 1. 核心设计原则

1. **本地优先、零外部服务依赖**：全链路仅依赖 Node.js、本地文件系统与 SQLite（WAL 模式），无需额外部署 Redis、PostgreSQL 或 Docker。
2. **Markdown 始终是文章的唯一事实源**：无论是手动编写还是后台生成的文章，都以标准格式存储在 `content/articles/<slug>/index.md`，统一经过现有校验与安全清洗管线（`src/lib/content/`）。
3. **UI 请求与长耗时 AI 任务彻底解耦**：浏览器请求只负责读写本地状态与入队；所有 DeepSeek Harness 与 MCP 调用均由独立后台 Worker 异步执行，刷新或关闭页面不中断任务。
4. **清晰克制的扩展边界**：替换 AI Harness、接入新的 MCP 服务或新增后台任务类型时，只需新增一个配置项或单个处理器模块，无需重构核心调度与存储层。

---

## 2. 总体架构拓扑

```text
┌────────────────────────────────────────────────────────────────────┐
│  Next.js 应用（本地服务模式）                                        │
│  ├── 页面：文章库 / 搜索 / 阅读页 / 主题探索 / 任务队列              │
│  └── Route Handlers（/api/articles, /api/stars, /api/notes,        │
│                      /api/topics, /api/jobs, /api/profiles）       │
└───────────────────────────────┬────────────────────────────────────┘
                                │ 仅通过仓储层调用（src/lib/store/）
        ┌───────────────────────┴───────────────────────┐
        ▼                                               ▼
┌──────────────────────────────┐        ┌────────────────────────────────────┐
│ ArticleStore（本地文件系统）   │        │ StateStore & QueueStore（SQLite）   │
│ content/articles/<slug>/     │        │ .data/knowledge-sea.db（WAL + FTS） │
│   ├── index.md               │        │   ├── stars（收藏）                 │
│   └── assets/*               │        │   ├── notes & note_replies（笔记问答）│
│ content/taxonomy.yml         │        │   ├── topics（主题池）               │
│ （复用 schema.ts 校验管线）    │        │   ├── jobs & job_logs（任务与日志）  │
└──────────────────────────────┘        │   └── search_fts（派生全文索引）     │
        ▲                               └──────────────────┬─────────────────┘
        │ 暂存校验后原子发布                                │ 事务原子领任务
        │                                                  │ + 心跳租约续期
┌───────┴──────────────────────────────────────────────────┴─────────────────┐
│  后台 Worker（scripts/worker.ts）                                           │
│  ├── Job Dispatcher  ──► 任务注册表：{ generate_article, answer_question }  │
│  ├── Context Builder ──► 文章 + 锚点 + 仓库/DeepWiki 上下文（预算可控）       │
│  └── HarnessAdapter  ──► DeepSeekHarnessAdapter                            │
│                            └── Profile 加载器（config/profiles.yml）        │
│                                  ├── Web Search 配置                        │
│                                  └── DeepWiki MCP（及后续扩展 MCP）          │
└────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 运行模式（本地服务 + 可选静态导出）

当前 `next.config.mjs` 固定配置了 `output: "export"`，该模式下无法使用 Next.js Route Handlers。

- **默认模式（本地工作台）**：以标准 Next.js 服务（`next dev` / `next start`）运行，启用 `/api/*` 接口、SQLite 读写以及文件系统热读取（Worker 发布新文章后前端立即可见，无需重启）。
- **可选静态导出模式**（若仍需部署公开静态站）：通过环境变量开关（如 `STATIC_EXPORT=1`）启用 `output: "export"`，仅导出满足 `status: published` 且 `access: free` 的 `content/articles/` 内容，完全隔离 `/api/*` 与 `.data/`。

---

## 4. 存储架构

### 4.1 内容存储（`content/articles/`）
- 保持现有目录规范：`content/articles/<slug>/index.md` + 相对路径 `assets/`。
- 在 `src/lib/content/schema.ts` 的 `frontMatterSchema` 中增加**可选**的来源元数据（向后兼容全部现有文章）：
  ```yaml
  source:
    origin: manual | generated
    profile: deep-research-default      # 可选，记录生成所用的 Profile
    repos: ["https://github.com/..."]   # 可选，供后续 Q&A 上下文与 DeepWiki MCP 使用
    references: ["https://..."]         # 可选，参考链接
    generated_at: "2026-12-05T07:00:00Z"
  ```
- **原子发布门禁（Atomic Publish Gate）**：
  1. Worker 将生成的 `index.md` 与资源文件先写入 `.data/staging/<job-id>/`。
  2. 复用现有校验逻辑（`frontMatterSchema`、slug 唯一性检查、`renderMarkdown` 安全过滤、资源路径与符号链接越界校验）。
  3. 校验通过后：将暂存目录原子移动至 `content/articles/<slug>/`，同步引用资源到 `public/media/`，并增量更新 `search_fts`。
  4. 校验失败时：保留或清理暂存文件，将任务标记为 `failed` 并记录完整错误信息，`content/articles/` 保持原样不受污染。

### 4.2 本地状态与队列库（`.data/knowledge-sea.db`）
- **引擎选型**：使用 Node 内置 `node:sqlite`（Node >= 22，当前工作区为 Node 26）或 `better-sqlite3`，打开连接时统一启用：
  - `PRAGMA journal_mode = WAL;`（支持 Next.js 读与 Worker 写安全并发）
  - `PRAGMA busy_timeout = 5000;`
  - `PRAGMA foreign_keys = ON;`
- **Git 隔离**：将 `.data/` 加入 `.gitignore`，确保个人笔记、收藏与运行期队列日志不会混入代码提交。
- **版本化迁移**：迁移脚本存放于 `src/lib/db/migrations/0001_init.sql` 等文件，通过 `schema_migrations` 表记录已执行版本，应用与 Worker 启动时在事务内自动升级。

#### 核心表结构（概念 DDL）

```sql
-- 1. 文章收藏
CREATE TABLE stars (
  slug        TEXT PRIMARY KEY,
  starred_at  TEXT NOT NULL
);

-- 2. 本地笔记与提问（双锚点）
CREATE TABLE notes (
  id           TEXT PRIMARY KEY,
  slug         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('note', 'question')),
  status       TEXT NOT NULL CHECK (status IN ('open', 'queued', 'answered', 'resolved')),
  block_id     TEXT,              -- 确定性内容块哈希 ID
  quote_exact  TEXT,              -- W3C 风格引文锚点
  quote_prefix TEXT,
  quote_suffix TEXT,
  body         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- 3. 评论线程回复（AI 回答与用户追问）
CREATE TABLE note_replies (
  id           TEXT PRIMARY KEY,
  note_id      TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  author       TEXT NOT NULL CHECK (author IN ('user', 'assistant')),
  body         TEXT NOT NULL,
  sources_json TEXT,              -- 引用文件 / DeepWiki 页面 / 网页链接
  job_id       TEXT,
  created_at   TEXT NOT NULL
);

-- 4. 主题探索池
CREATE TABLE topics (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  prompt          TEXT NOT NULL,
  repos_json      TEXT,           -- 关联 GitHub 仓库列表（供 DeepWiki MCP 使用）
  profile_id      TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('backlog', 'queued', 'running', 'done', 'failed')),
  result_slug     TEXT,
  latest_job_id   TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- 5. 通用抗崩溃任务队列
CREATE TABLE jobs (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL, -- 'generate_article' | 'answer_question' | ...
  idempotency_key  TEXT UNIQUE,
  profile_id       TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  result_json      TEXT,
  status           TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  priority         INTEGER NOT NULL DEFAULT 0,
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  run_after        TEXT NOT NULL, -- 支持指数退避调度
  lease_owner      TEXT,
  lease_expires_at TEXT,
  error            TEXT,
  created_at       TEXT NOT NULL,
  started_at       TEXT,
  finished_at      TEXT
);

-- 6. 任务执行日志
CREATE TABLE job_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL,
  message    TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 7. 派生全文搜索索引（可随时由 Markdown + notes 全量重建）
CREATE VIRTUAL TABLE search_fts USING fts5(
  entity_type,  -- 'article' | 'note'
  entity_id,    -- slug 或 note_id
  title,
  body,
  tags,
  tokenize = 'unicode61'
);
```

---

## 5. 后台 Worker 与任务队列健壮性设计

### 5.1 任务状态机

```text
            入队
             │
             ▼
         [queued] ◄─────────────── 租约过期回收 / 退避重试
          │    │                     （attempts < max_attempts）
   取消   │    │ 事务原子领取（lease_expires_at = now + 60s）
          │    ▼
          │ [running] ── 每 1s 心跳续约
          │   │  │  │
   取消   │   │  │  └──► 失败（attempts >= max_attempts）或校验未通过
          ▼   │  │                     │
     [cancelled] │                     ▼
                 │                 [failed] ──► 手动重试 ──► [queued]
                 ▼
              [done]
```

### 5.2 关键健壮性机制
- **原子领取与并发控制**：Worker 默认并发消费 5 个任务，通过单条 SQLite 事务（`UPDATE ... WHERE id = (SELECT ...) RETURNING *`）原子领任务，防止多实例重复执行；持久化 `provider_cooldowns` 在 429 时按服务协调退避，避免并发任务反复触发限流。
- **僵尸任务回收（Stale Lease Sweeper）**：Worker 启动时及每 2 秒扫描一次 `status = 'running' AND lease_expires_at < now` 的任务；未超重试上限则按指数退避（`30s`、`2m`、`10m`）重新放回 `queued`，超限则转入 `failed`。
- 默认深度研究配置下，生成和改写文章的每次尝试最多运行 3 小时（`timeout_sec`），连续 15 分钟无进展则提前停止（`idle_timeout_sec`）。分析步骤、工具调用、研究进度和正文输出会在内存中刷新空闲计时，并随每 1 秒的租约心跳同步到 `last_activity_at`；普通正文流不会写入冗余日志，超时或取消日志也不会伪装成进展。限流排队期间不计时。未设置 `idle_timeout_sec` 的配置只使用 `timeout_sec`。超时后向子进程组发送 `SIGTERM`，宽限期过后用 `SIGKILL` 清理。
- DSH 将研究材料保存在 `.data/research/<任务 ID>/` 下，SQLite 私有草稿表记录会话、截断的正文及补图前的完整正文。检查点指纹由任务输入、文章正文与笔记内容计算，不受 GitHub Topics 等易变上下文影响。已进入补图的任务在处理器入口直接恢复正文并跳过重复研究；补图永久失败会清除该检查点，而超时、限流或网络中断仍保留它。完成、取消或删除任务后由 Worker 清理研究材料。
- **幂等键去重**：同一 `(type, 目标标识)` 在存在 `queued` 或 `running` 任务时直接复用原任务，防止连点造成重复生成。

---

## 6. 可扩展边界设计

### 6.1 可插拔 `HarnessAdapter` 接口（`src/lib/harness/types.ts`）

```ts
export interface HarnessRequest {
  jobId: string;
  jobType: "generate_article" | "answer_question" | string;
  profile: HarnessProfile;
  systemPrompt: string;
  userPrompt: string;
  workingDir?: string;
  signal: AbortSignal;
  onLog: (level: "info" | "warn" | "error", msg: string) => void;
}

export interface HarnessResult {
  outputText: string;
  artifactsDir?: string;
  citations?: Array<{ label: string; url?: string; source: string }>;
  usage?: { inputTokens?: number; outputTokens?: number; durationMs: number };
}

export interface HarnessAdapter {
  readonly id: string;
  run(req: HarnessRequest): Promise<HarnessResult>;
}
```

- **默认实现**：`DeepSeekHarnessAdapter`，负责以选定的 Web Search + DeepWiki MCP Profile 调用本地 DeepSeek Harness（子进程 CLI 或 SDK）。
- **扩展方式**：新增模型或 Agent Harness 只需实现 `HarnessAdapter` 并在 `src/lib/harness/registry.ts` 注册即可。

### 6.2 声明式 Profile 配置（`config/profiles.yml`）

```yaml
profiles:
  deep-research-default:
    adapter: deepseek-harness
    model: deepseek-reasoner
    timeout_sec: 600
    tools:
      web_search:
        enabled: true
        provider: selected-default
      mcp_servers:
        - name: deepwiki
          enabled: true
    defaults:
      language: zh
      output_format: knowledge-sea-article-v1

  repo-qa-default:
    adapter: deepseek-harness
    model: deepseek-chat
    timeout_sec: 120
    context_budget_chars: 48000
    tools:
      web_search:
        enabled: false
      mcp_servers:
        - name: deepwiki
          enabled: true
```

- 启动时通过 Zod 校验配置合法性，错误配置快速失败并给出明确提示。
- API Key、MCP Token 等敏感凭据一律通过环境变量注入，不写入 `profiles.yml`。

### 6.3 类型化任务处理器注册表（`src/lib/worker/handlers/`）

```ts
export interface JobHandler<TPayload, TResult> {
  type: string;
  payloadSchema: z.ZodType<TPayload>;
  execute(ctx: JobContext<TPayload>): Promise<TResult>;
}
```

- 首批处理器：
  - `generate_article`：读取 `taxonomy.yml` -> 调用 Harness -> 写入暂存区 -> 执行 `content/load` 校验 -> 原子发布 -> 更新 `search_fts` 与 `topics`。
  - `answer_question`：执行上下文预处理器 -> 调用 Harness -> 写入 `note_replies` -> 更新 `notes.status = 'answered'` -> 更新 `search_fts`。
- 后续扩展（如 `refresh_article`、`summarize_notes`、`batch_discover`）只需向注册表新增处理器，自动获得队列调度、重试、取消、日志与 UI 监控能力。

---

## 7. 稳定笔记锚点与问答上下文预处理

### 7.1 双重锚定机制（耐受文章修订）
1. **渲染期块 ID**：在 `src/lib/content/markdown.ts` 中增加轻量 rehype 插件，为顶层内容块（`p`、`h2`–`h4`、`pre`、`blockquote`、`li`）按归一化文本哈希 + 出现序号生成确定性 `data-block-id`。
2. **悬停／划词采集**：
   - 悬停内容块直接记笔记／提问时，记录 `block_id` 与该块摘要引文。
   - 划词标注时，额外记录 `{ quote_exact, quote_prefix（前32字）, quote_suffix（后32字） }`。
3. **加载期重挂载**：
   - 优先按 `block_id` + `quote_exact` 精确匹配；
   - 若内容块发生位置偏移，降级用 `quote_exact` + 前后文在正文中重定位；
   - 若原文已被删除，则归入文章级**未定位笔记**抽屉，绝不静默丢失。

### 7.2 问答上下文预处理器（`src/lib/qa/context.ts`）
问题入队时，预处理器按优先级在预算上限内组装确定性上下文包（永远不截断用户原问题）：
1. 用户当前问题及该线程历史回复（始终完整保留）。
2. 锚定片段及其所属章节（`H2`/`H3` 范围）。
3. 文章元数据（标题、摘要、主题、`source.repos`）。
4. 文章其余正文（超出预算时平滑裁剪）。
5. 关联仓库与 DeepWiki 提示信息，供 DeepSeek Harness 按需通过 DeepWiki MCP 拉取仓库细节。

---

## 8. 增量目录规划（基于现有仓库演进）

```text
knowledge-sea/
├── config/
│   └── profiles.yml                 # 声明式 Harness + Web Search + DeepWiki MCP 配置
├── content/                         # 既有 Markdown 文章与分类表（保持兼容）
├── docs/
│   ├── PRD.md
│   └── ARCHITECTURE.md
├── scripts/
│   ├── prepare.ts                   # 既有内容校验与资源同步脚本
│   ├── worker.ts                    # 新增：后台任务 Worker 进程
│   └── reindex.ts                   # 新增：从 content/ 与 notes 重建 FTS5 索引
└── src/
    ├── app/
    │   ├── api/                     # 轻量 Route Handlers（articles, stars, notes, topics, jobs）
    │   ├── explore/                 # 主题探索与待生成列表页
    │   ├── queue/                   # 任务队列监控与日志查看页
    │   └── articles/[slug]/         # 增强阅读页：悬停／划词笔记与 AI 问答抽屉
    └── lib/
        ├── content/                 # 既有 schema/load/markdown（增加确定性块 ID）
        ├── db/                      # SQLite 连接、WAL 配置与迁移执行器
        ├── store/                   # ArticleStore、StateStore、QueueStore
        ├── harness/                 # HarnessAdapter 接口、注册表与 DeepSeekHarnessAdapter
        ├── qa/                      # 问答上下文预处理器（预算控制）
        └── worker/                  # 轮询主循环、租约管理与 JobHandler 注册表
```

---

## 9. 典型故障模式与兜底策略

| 故障场景 | 兜底策略 |
| --- | --- |
| Worker 在生成中途意外崩溃 | 租约到期后僵尸回收器按指数退避重新入队；清理 `.data/staging/` 残留，不影响 `content/articles/`。 |
| DeepSeek 或 MCP 调用永久卡死 | 任务级 `AbortController` 超时触发进程组终止，错误详情写入 `job_logs` 并按策略重试或置失败。 |
| 生成的 Markdown 不合规范或含不安全 HTML | 在暂存阶段被既有 `schema.ts` + `rehype-sanitize` 拦截，任务置 `failed` 并暴露具体校验错误，不写入正式库。 |
| 用户重复点击“生成”或“提问” | 通过 `idempotency_key` 命中进行中的既有任务，避免重复消耗额度。 |
| 已有笔记的文章后续被编辑 | 双重锚点（`block_id` + 前后文引文）自动重定位；原文删除时转入“未定位笔记”抽屉。 |
| Web 与 Worker 同时读写 SQLite | WAL 模式 + `busy_timeout = 5000` + 短事务原则（调用外部模型／MCP 期间绝不持有数据库事务）。 |
| 手动改写 Markdown 导致搜索索引过期 | 加载时比对文件 mtime／哈希并支持执行 `scripts/reindex.ts` 一键全量重建。 |
