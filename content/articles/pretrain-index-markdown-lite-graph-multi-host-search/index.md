---
slug: pretrain-index-markdown-lite-graph-multi-host-search
title: pretrain-index 源码导读：Markdown 语料、轻量图与三宿主检索引擎
summary: 以一次 MCP 检索和一次构建为主线，拆解 pretrain-index 如何把 Git 中的 Markdown 技术条目编译成只读快照，并让 SQLite、Cloudflare Worker 与浏览器共享同一套检索引擎与图谱约束。
topics:
- open-source
- mcp
tags:
- architecture
- protocol
- typescript
- cli
- modelcontextprotocol
language: zh
status: published
access: free
published_at: 2026-12-25T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/sudhendra/pretrain-index
  references: []
  generated_at: 2026-12-25T08:25:42.267Z
---

## 核心结论

- **单一事实源在 Git**：`taxonomy.yaml` 定义枚举，Markdown 目录承载正文与证据；`npm run build` 生成 `.generated/catalog.sqlite`、静态 JSON/JSONL、`graph.json` 与 `worker-bundle.json`，运行时只读。
- **同一检索引擎三处复用**：`src/search-scoring.ts` 只依赖 type-only 导入；`CatalogDB`、`MemoryCatalogStore` 与浏览器都调用 `TechniqueIndex`，排序与栈检查由接口和测试保持同构。
- **图谱约束分成两层**：`validateCorpus` 在构建时拒绝边目标缺失、自环与直接矛盾；==对称冲突、时间方向、`requires` 闭包与别名唯一性由测试守门==。
- **面向 Agent 的渐进披露**：MCP 提供 15 个只读工具与 3 个资源，默认返回紧凑卡片，支持按 Markdown 二级标题取 `sections`、最多 8 条的批量查询和近似 ID 建议；`/mcp` 每次请求新建 server 与 transport，在 `finally` 中释放。
- **本次实测规模**：`npm run check` 生成 361 条技术、1,482 条边（`synergizes_with` 975、`evolved_from` 282、`requires` 137、`conflicts_with` 88）、39 个 recipe、25 个 lab 与 15 个 lab 子文档、1,123 个规范来源。
- **一个关键事实**：构建脚本确实创建并填充了 SQLite FTS5 虚表 `technique_fts`，但当前查询路径并未调用 `MATCH`，`CatalogDB.searchTechniques` 实际委托给内存中的 `TechniqueIndex`；==FTS5 在运行时的用途，材料未说明==。

## 背景

pretrain-index 不是训练框架，而是“预训练技巧的索引器”：它收录注意力、优化器、精度、数据、MoE、长上下文等主题，每条技巧带证据层级、规模适用性、硬件后端、拓扑边与可复核观测。读者通常是两类：想快速筛选训练技巧的工程师，以及在有限上下文里做检索与分派的研究 Agent。

```mermaid
flowchart TD
  accTitle: 如何兼顾可审计与可检索
  N0["技术内容"]
  N1["可审计"]
  N2["可检索"]
  N3["定量结论"]
  N4["论文具体位置"]
  N5["Agent"]
  N6["manifest 与紧凑卡片"]
  N7["章节"]
  N0 -->|"要求"| N1
  N0 -->|"要求"| N2
  N1 -->|"约束"| N3
  N3 -->|"落到具体证据"| N4
  N2 -->|"适用"| N5
  N5 -->|"先取"| N6
  N6 -->|"按需取"| N7
```

这类内容有两个相互拉扯的要求。一是**可审计**：定量结论必须落到具体论文的 Table、Section、Fig. 或 PR，不能把工程传闻写成受控实验；二是**可检索**：Agent 不应该为了找一个超参先读完整篇长文，而应先拿 manifest 和紧凑卡片，再按需取章节。

项目的应对方式是把“写”集中到 Git 和编译期，把“读”压缩为只读快照与统一检索引擎。Node 服务用 `node:sqlite` 打开生成库，Worker 从 bundle 建内存目录，浏览器加载同一份评分模块。

贯穿全文的问题是：Agent 要在 `apple-mlx` 上评估 `qk-norm`、`muon-optimizer` 与 `fp8-blockwise-training` 的预训练栈，同时查 `logit explosion` 的干预项，系统如何从 Markdown 给出可复现结果？

## 系统全景

设想一次调用链：Agent 先调 `search_techniques` 查 `logit explosion`，拿到带 `evidence_tier` 与 `hardware_backends` 的紧凑卡片；再调 `check_stack`，发现 `fp8-blockwise-training` 与请求的 `apple-mlx` 不兼容。

最后对 `qk-norm` 调 `get_technique`，只取 `pseudocode`、`knobs` 与 `smoke_test` 三节。整条链必须在有限上下文里完成，且不能修改数据。

系统的约束因此分成两侧：Agent 侧要求低 token、可过滤、可预测的错误；维护侧要求每条结论都有来源，图关系在合并前可检查。pretrain-index 把写入集中在离线编译期，把运行时收缩成只读查询，把协议层做成薄适配。下面的组件图用 UML 风格表达入口、依赖方向与三类运行宿主。

```mermaid
flowchart TD
    accTitle: pretrain-index 四层组件与依赖方向
    subgraph Caller[外部调用方]
        EXT[Agent 与开发者]:::entry
    end
    subgraph Build[离线编译]
        MD[(Markdown 语料)]:::store
        COMP[[校验与编译]]:::core
        ART[(SQLite 与静态包)]:::store
    end
    subgraph Host[运行时宿主]
        SRV[Hono 与 MCP 服务]:::core
        EDGE[边缘 Worker]:::async
        CLIENT[CLI 与浏览器]:::entry
    end
    IDX[共享检索引擎]:::core
    EXT --> SRV
    EXT --> EDGE
    EXT --> CLIENT
    MD --> COMP --> ART
    ART --> SRV
    ART --> EDGE
    ART --> CLIENT
    SRV --> IDX
    EDGE --> IDX
    CLIENT --> IDX
```

这张图的关键不是模块数量，而是三条依赖方向都指向同一个只读核心。外部调用方只能经由协议入口或工具链触发查询；离线编译把 Markdown 与 taxonomy 转成快照与包；三个宿主都从产物加载目录，再调用共享 `TechniqueIndex`。因此新增一个协议面通常只需要新的薄适配，不重写排序、栈检查或 Markdown 切片。

```ts
// src/store.ts · CatalogStore 与 StaticAssetProvider 的接口边界（节选，注释为讲解补充）
export interface CatalogStore {
  readonly taxonomy: Taxonomy;
  listIds(collection: Collection): string[];

  searchTechniques(params: SearchParams): { total: number; items: TechniqueCard[] };
  getTechnique(id: string): TechniqueDetail | null;
  // recommendForSetup、checkStack、traceLineage、diagnoseSymptom、
  // diffRecipes 与各类列表方法在此省略；它们同样只读。
}

export interface StaticAssetProvider {
  getAgentsMd(): string | null;
  getLlmsTxt(): string | null;
  getManifestJson(): string | null;
  getIndexJsonl(): string | null;
  getGraphJson(): string | null;
  getWebAsset(filename: string): { content: string | Uint8Array; contentType: string } | null;
}
```

这份接口是离线产物与在线协议之间唯一的数据契约：协议层只依赖它，不依赖具体 SQLite 或 bundle。

组件表的每一行都把“谁调用、输入什么、状态归谁”写清楚，避免把内容校验、检索算法和 HTTP 路由揉成一个文件。源码位置按入口与关键符号列出，方便对照后文拆解。

| 子系统 | 核心组件 | 调用方与入口 | 输入 | 输出或副作用 | 状态归属 | 源码位置与符号 |
| --- | --- | --- | --- | --- | --- | --- |
| 内容源 | taxonomy 与 Markdown 条目 | 贡献者、Agent 提交 PR；`npm run validate` | YAML frontmatter、Markdown 正文、枚举 ID | 可解析语料或逐条错误 | Git 历史是唯一事实源 | `taxonomy.yaml`、`techniques/`、`recipes/`、`playbooks/`、`open-problems/`、`labs/` |
| 离线编译 | 模式约束与语料校验 | `validate`、`build`、`verify:sources` 的前置步骤 | frontmatter 对象、文件路径 | `Corpus`、`ParseError[]` | 无持久状态 | `src/schema.ts: createSchemas`、`src/parser.ts: loadCorpus/validateCorpus` |
| 离线编译 | 构建与产物生成 | `npm run build`、`server.ts` 自动补建、`generate:sources` | 已校验 corpus 与 taxonomy | `.generated/catalog.sqlite`、静态 JSON/JSONL、`worker-bundle.json`、`SOURCES.md` | 生成物快照；临时文件加原子 rename | `src/build.ts: buildCatalog`、`scripts/generate-sources.ts` |
| 检索引擎 | 目录适配器 | HTTP、MCP、CLI、Worker 请求 | 规范过滤参数、ID、章节名 | 卡片、详情、栈报告、谱系 | SQLite 只读游标或内存索引；惰性缓存 | `src/store.ts: CatalogStore`、`src/db.ts: CatalogDB`、`src/memory-store.ts: MemoryCatalogStore` |
| 检索引擎 | 排序与语义查询 | 目录适配器、浏览器工作台 | 查询词、过滤、预算模式、ID 集合 | 排序卡片、推荐栈、冲突/告警 | 只读快照上的 `TechniqueIndex` 缓存 | `src/search-scoring.ts: TechniqueIndex`、`src/filters.ts: normalizeFilters`、`src/retrieval.ts` |
| 协议入口 | HTTP、OpenAPI 与 MCP | Agent、浏览器、Scalar 文档访问者 | REST 查询、JSON-RPC、静态资源请求 | JSON、Markdown、OpenAPI 文档、MCP 工具结果 | MCP 无会话；静态资源只读 | `src/api.ts: createApp`、`src/mcp-server.ts: createMcpServer/handleMcpHttpRequest` |
| 运行宿主 | 进程与边缘入口 | `npm start`、`npm run mcp`、Cloudflare Worker | 启动参数、fetch 请求、bundle 模块 | 监听端口、stdio 会话、边缘响应 | 宿主持有只读 store 与资源提供器 | `src/server.ts`、`src/mcp.ts`、`src/worker.ts`、`src/node-assets.ts` |
| 客户端与运维 | Web、CLI、来源核验 | 浏览器、命令行、CI 定时任务 | 静态文件、查询参数、外部论文 URL | 页面、终端输出、审计报告、书目 | 浏览器内存状态；报告文件 | `web/app.js`、`src/cli.ts`、`src/verify-sources.ts`、`src/generate-sources.ts` |

边界划在这里，是因为 Markdown 是慢变量而查询是高频读。下图把读写分工压缩成一条边界：写侧只在离线发生，读侧不产生内容写回。

```mermaid
flowchart TD
    accTitle: 离线写入与在线只读的职责边界
    A([作者修改 Markdown]):::entry --> B{校验零错误}:::core
    B -->|否| X[构建失败退出]:::danger
    B -->|是| C[(生成新快照)]:::store
    C --> D[[原子替换产物]]:::async
    D --> E([运行时只读加载]):::ok
    E --> F[返回卡片与图谱]:::ok
```

如果把 Markdown 校验、检索和 HTTP 路由合并成一个进程内服务，构建期错误就会推迟到首次请求，且同一个 Node 进程需要同时管理文件监听、SQLite 写事务和查询连接；如果合并 SQLite 与内存两套目录实现，Worker 就必须依赖外部数据库，Pages 的纯静态部署也会失去零 Worker 调用的快路径。保留三层边界后，==协议层可以替换、宿主可以裁剪，内容与检索语义保持同一份==。代价是生成物需要随语料重建并一起发布，且 `worker-bundle.json` 会复制正文，需要靠构建产物与部署路由设计控制体积。

::principle[把“内容正确性”前移到离线编译，把“读取一致性”交给只读快照，协议层只做薄适配。]

## 核心组件逐一拆解

下面按四个子系统拆解组件。每个组件先给职责与用法，再用 UML 图说明类型、边界与数据流，最后给可复用的源码证据；每个组件与子系统的末尾都有设计与实践小结。

### 子系统 A：语料契约与离线编译

这一子系统回答“什么算一份合法语料，以及它怎样变成可发布产物”。它包含 taxonomy 与语料源、模式定义、解析校验和构建编译器四个组件；共同点是只在离线或 CI 中出现，不参与在线请求。

#### 组件 1：taxonomy 与 Markdown 语料源

```mermaid
flowchart TD
  accTitle: 语料如何从 PR 进入运行时
  N0["目录树与 taxonomy.yaml"]
  N1["人类可读声明"]
  N2["编译期"]
  N3["运行时结构"]
  N4["PR"]
  N0 -->|"承载"| N1
  N1 -->|"进入编译"| N2
  N2 -->|"转换生成"| N3
  N4 -->|"新增或维护"| N0
```

语料源是 Git 中的目录树与 `taxonomy.yaml`。枚举、边关系与来源声明先以人类可读的方式存在，再由编译期转成运行时结构；新增条目或维护 taxonomy 都通过 PR 进入。

| 用法 | 触发与入口 | 示例输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 新增技术条目 | PR 新增 `techniques/<category>/<id>.md` | frontmatter + Markdown 正文 | 下一次构建进入 `techniques` 表与索引 | 目录名、文件名与 `id` 不一致时 validate 报错 |
| 维护 taxonomy | PR 修改 `taxonomy.yaml` | category/modality/backend/edge 关系 ID | 所有校验模式与 API 枚举同步更新 | 仍引用旧枚举的条目在 validate 报错 |
| 维护组合与案例 | 新增 `recipes/`、`playbooks/`、`labs/` | recipe、playbook、lab 目录树 | 进入对应表、静态 JSON 与线索查询 | 引用不存在的 technique 或 lab 时校验失败 |

读图目标：看清内容源的四类载体与离线编译之间的依赖，以及哪些约束来自目录位置、哪些来自 YAML 枚举。

```mermaid
flowchart TD
    accTitle: 语料源的四类载体与编译依赖
    TAX[(taxonomy.yaml)]:::store --> PARSER[[解析与校验]]:::core
    TECH[(techniques 条目)]:::store --> PARSER
    REC[(recipes 与 playbooks)]:::store --> PARSER
    LAB[(labs 目录树)]:::store --> PARSER
    PARSER --> BUILD[[构建快照]]:::core
    BUILD --> DB[(SQLite 与静态包)]:::store
```

图中 taxonomy 不是普通配置文件，而是被校验模式、SQLite 构建、OpenAPI 与前端同时消费的枚举源；technique 条目通过 `category` 与父目录绑定，recipe/playbook 通过 `techniques[]` 引用 technique，lab 则用 `labs/<lab-id>/README.md` 与子文档目录嵌套表达。真正决定内容写入的是 Git 历史与构建输入：==运行时从不修改这些 Markdown 或 taxonomy==，协议层也不提供写入接口。

```yaml
# taxonomy.yaml（节选，注释为讲解补充）
version: "0.7.1"
pillars:
  - id: architecture
    name: Architecture & Inductive Biases
categories:
  - id: attention-mechanisms
    pillar: architecture
    name: Attention Mechanisms
hardware_backends:
  - id: hardware-agnostic
    name: Hardware-agnostic
  - id: cuda-hopper-blackwell
    name: CUDA · Hopper / Blackwell
  - id: tpu
    name: Google TPU
edge_relations:
  - id: requires
    label: Requires
    inverse: required_by
```

新增 `hardware_backends` ID 后，technique 模式、`supportsBackend` 兼容判断与 MCP 的 `backend` 参数说明都会从同一清单派生。迁移的根约束是“枚举事实只写一次”，而不是在 schema、SQL、UI 各写一份。

**设计与实践**

| 维度 | 小结 |
| --- | --- |
| 核心与不变量 | 枚举 ID、边关系与目录约定由 Git 中的事实文件定义；文件路径、目录与 frontmatter 的三方绑定由解析器检查。 |
| 防止的故障 | 防止分类名在 schema、SQL 与 UI 各自维护导致漂移；防止重命名目录后模板仍生成旧分类的条目。 |
| 可迁移工程实践 | 适用条件是内容由多人和 Agent 走 PR 协作维护；保留“单一 taxonomy + 目录即分类”的约束可让校验、构建与展示共用一份清单。代价是 taxonomy 改动可能触发全库重建；更简单的替代是只保留一个自由文本标签字段，但过滤与模式会失去强约束。最小契约是“任何枚举 ID 都能在单一事实文件中找到且被所有消费方加载”。边界测试：在 `taxonomy.yaml` 删除一个仍被条目引用的 category，预期下一次 `npm run validate` 失败并指出对应文件与字段。 |

#### 组件 2：模式与证据契约

`createSchemas` 把 taxonomy 枚举与五类条目的字段边界写成 Zod 模式，让分类、模态、优化轴、证据层级与硬件后端都必须落在声明 ID 上。主要用法与失败方式如下。

| 用法 | 触发与入口 | 示例输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 新增技术条目 | 复制 `templates/technique.md` 到 `techniques/<category>/<id>.md` | 8 个必填字段 + 可选 edges/observations | `loadCorpus` 产出 `ParsedEntry` | 未知枚举、非 kebab ID、`id` 与文件名或目录不一致都收集为 error |
| 追加观测 | 编辑 `observations[]` | `outcome`、`metric`、`delta`、`source_url`、`locator` | 进入来源表、卡片 outcome 统计 | 缺 `source_url` 或 `locator`，或 URL 非 http(s)，Zod 拒绝 |
| 维护 taxonomy | 编辑 `taxonomy.yaml` | category/modality/axis/tier/backend 等 ID | 所有模式动态重建枚举 | 引用旧 ID 的条目在下次 validate 报错 |

```mermaid
classDiagram
    accTitle: 技术条目模式与证据约束
    class Taxonomy {
      +categories: TaxonomyItem[]
      +modalities: TaxonomyItem[]
      +hardware_backends: TaxonomyItem[]
      +evidence_tiers: TaxonomyItem[]
    }
    class TechniqueFrontmatter {
      +id: string
      +category: string
      +modalities: string[]
      +optimizes: string[]
      +evidence_tier: string
      +hardware_backends: string[]
    }
    class Edges {
      +requires: string[]
      +synergizes_with: string[]
      +conflicts_with: string[]
      +evolved_from: string[]
    }
    class Observation {
      +outcome: string
      +metric: string
      +delta: string
      +source_url: string
      +locator: string
    }
    class Source {
      +title: string
      +url: string
      +kind: string
    }
    TechniqueFrontmatter *-- Edges : 组合
    TechniqueFrontmatter *-- "0..*" Observation : 观测
    TechniqueFrontmatter *-- "0..*" Source : 来源
    TechniqueFrontmatter ..> Taxonomy : createSchemas 生成枚举
    note for Observation "source_url 与 locator 必填"
```

图中 `TechniqueFrontmatter` 是 8 个必填核心字段加可选丰富字段的对象，`Edges` 的四个关系列表默认空数组，`hardware_backends` 在缺省时落到 `hardware-agnostic`，但显式空数组仍被 `.min(1)` 拒绝。`Observation` 与 `Source` 是两条并行的证据通道：观测里的 `source_url` 直接进入来源聚合，`sources[]` 则是条目级主要文献；==模式只保证已写观测的 provenance 字段齐全，不保证每条技术至少有一条观测，后者由测试补足==。

```ts
// src/schema.ts · ObservationSchema（节选，注释为讲解补充）
const ObservationSchema = z.object({
  source_label: z.string().min(2),
  date: z.string()
    .regex(/^\d{4}(-\d{2}(-\d{2})?)?$/, "must be YYYY, YYYY-MM, or YYYY-MM-DD")
    .optional(),
  scale: z.object({
    params_total: z.string().optional(),
    params_active: z.string().optional(),
    tokens: z.string().optional(),
    seq_len: z.union([z.number().int().positive(), z.string()]).optional(),
    batch_tokens: z.string().optional(),
    precision: z.string().optional(),
    hardware: z.string().optional(),
  }).optional(),
  outcome: z.enum(["positive", "neutral", "negative", "mixed"]),
  metric: z.string().min(1),
  delta: z.string().min(1),
  notes: z.string().optional(),
  // 定量结论必须能回到具体表格、段落或 PR；缺任一项即拒绝写入语料。
  source_url: httpUrl,
  locator: z.string().min(1, "must cite a specific table, section, PR, or run log"),
});
```

这段模式把“负结果也值得记录”与“证据必须可定位”同时编码：`outcome` 允许 `neutral`、`negative`、`mixed`，但 `source_url` 与 `locator` 没有默认值。迁移到其他知识库时，这套契约比字段全集更值得保留的是“结论类型 + 可定位证据”的成对约束。

**设计与实践**

| 维度 | 小结 |
| --- | --- |
| 核心设计与不变量 | 枚举由 taxonomy 单一来源驱动；观测必须同时提供 `source_url` 与 `locator`；`hardware_backends` 缺省为 portable，显式列表不可为空。 |
| 防止的具体故障 | 防止写错分类/后端 ID、把无法追溯的定量结论混进语料、把省略硬件支持误读成“兼容所有后端”。 |
| 可迁移工程实践 | 适用条件是“结构化元数据 + 自然语言正文”混排的知识库；在 schema 层强制证据字段成对出现，比在渲染层检查更早失败。代价是作者需要多写两个定位字段；更简单的替代是仅保留 URL，或把证据放进正文由人工审。最小契约是“结论类型 + 来源 + 定位符”。边界测试：提交一条带 `outcome: negative` 但缺 `locator` 的观测，预期 `validate` 报错且不生成快照。 |

#### 组件 3：解析、目录绑定与语义校验

`loadCorpus` 把文件解析成带路径的语料，`validateCorpus` 再做整库语义校验与正文 lint；`validate`、`build`、`verify:sources` 与 Markdown 切片都复用它们。

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 本地校验 | `npm run validate` / `pretrain-index validate` | 整个语料目录 | 计数、error、warning；CLI 非零退出 | 任一 error 使退出码为 1 |
| 构建前置门 | `buildCatalog` 首行 | 整个语料目录 | 0 条 error 才继续写库 | 打印每条文件/字段后抛错，不触碰现有产物 |
| 来源核验前置 | `verify:sources` | 全部 Markdown 源声明与观测 URL | 去重后的 canonical URL 集合 | 语料有模式错误时无法开始外部审计 |
| 实验/子文档挂载 | `labs/<lab-id>/README.md` 与子目录 | `LabFrontmatter`、`LabDocFrontmatter` | lab 与 labDocs 分开索引 | 缺 README、目录名与 `id` 不符、未知 `lab` 归属均报错 |

```mermaid
flowchart TD
    accTitle: 语料从文件到快照的校验关口
    A[/Markdown 文件/]:::entry --> B[拆分 frontmatter]:::core
    B --> C{YAML 可解析}:::warn
    C -->|否| X[收集错误]:::danger
    C -->|是| D{Zod 模式通过}:::core
    D -->|否| X
    D -->|是| E{目录与引用一致}:::warn
    E -->|否| X
    E -->|是| F([语料快照]):::ok
```

解析先按 `---` 分隔 frontmatter 与正文，再解析 YAML，再交给模式做 `safeParse`；任何失败都会记入 `errors` 并跳过该条目，不在第一个错误处中止，便于一次 PR 看到全部问题。目录绑定是第二层：technique 的 `id` 必须等于文件名、`category` 必须等于父目录名；lab 的 `id` 必须等于 `labs/<dir>/`，子文档的 `lab` 必须等于父目录。

整库校验还检查跨文件引用、lab 子文档归属、近似重复名，以及缩进 `$$`、单行公式、表格未转义竖线、未闭合围栏等 GFM/MathJax 隐患。注意它只拒绝直接矛盾，对称冲突、时间方向与传递闭包留给测试。

```ts
// src/parser.ts · splitFrontmatter 与边完整性检查（节选，注释为讲解补充）
export function splitFrontmatter(raw: string): { yamlRaw: string; body: string } | null {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return null;
  return { yamlRaw: match[1], body: match[2].trim() };
}

// validateCorpus 内：目标必须存在且不能指向自己；所有结构错误统一进 issues。
for (const [field, targets] of allTargets) {
  for (const dst of targets) {
    if (dst === t.meta.id) {
      issues.push({ file: t.relPath, severity: "error", field, message: `self-referential edge to "${dst}"` });
    } else if (!techMap.has(dst)) {
      issues.push({ file: t.relPath, severity: "error", field, message: `target technique "${dst}" does not exist` });
    }
  }
}

// 同一目标不能同时出现在冲突边与依赖/协同边里，避免“既要又不要”的图。
const conflictSet = new Set(conflicts_with);
for (const dst of [...requires, ...synergizes_with]) {
  if (conflictSet.has(dst)) {
    issues.push({
      file: t.relPath, severity: "error", field: "edges",
      message: `contradictory edges: "${dst}" is listed in conflicts_with AND requires/synergizes_with`,
    });
  }
}
```

`validateCorpus` 的“聚合错误”策略适合教学型与协作型语料：贡献者能一次修完所有问题，构建脚本也能在入口统一拒绝。代价是错误定位依赖 `file` 与 `field` 文本，没有类型化诊断对象；如果语料规模继续上升，可把 `ParseError` 换成带行列号的诊断结构。

**设计与实践**

| 维度 | 小结 |
| --- | --- |
| 核心设计与不变量 | 文件名、目录、frontmatter ID 三者绑定；校验聚合所有错误后一次性返回；正文 lint 与切片共用 `markdownFence` 状态机，避免代码块里的围栏误闭合。 |
| 防止的具体故障 | 防止改名后引用失效、lab 目录与声明漂移、单行 `$$` 在 GFM 上不渲染、未闭合围栏把后续标题吞进代码块、未转义竖线切坏表格。 |
| 可迁移工程实践 | 适用条件是 Markdown 作为主存储且 PR 由多人和 Agent 提交；保留“解析后一次大发错误 + 路径/字段定位”，并把代码围栏状态机抽成共享函数。代价是校验需要全量遍历，仓库很大时要加增量模式；更简单的替代是每个文件独立校验后在构建时碰撞，但跨文件引用会漏。最小契约是“文件路径可映射到 ID、错误可批量阅读、围栏状态一致”。边界测试：构造一个正文含未闭合 ``` 的条目，预期 `validate` 报 unclosed fenced code block，且该标题不会出现在 `sliceMarkdownSections` 的可用章节中。 |

#### 组件 4：构建编译器与产物

`buildCatalog` 把通过校验的 corpus 编译成多种消费形态：关系型 SQLite 库、静态 Agent 快路径、Worker 数据包，以及插件式浏览器模块。它解决的是“同一份语料在不同宿主上以不同格式读取”的问题，并负责最后的原子替换。主要用法包括默认构建、边缘构建、服务自动补建和独立书目生成。

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 本地快照 | `npm run build` / `npm run check` | 合法 corpus 与 taxonomy | `catalog.sqlite`、`manifest.json`、`index.jsonl`、`graph.json`、`search-scoring.js`、`search-text.json`、`llms.txt`、`worker-bundle.json` | 校验有 error 直接抛错，不替换旧库 |
| 边缘构建 | `npm run build:worker` | `web/`、`AGENTS.md` 与生成产物 | Cloudflare Vite 边缘 bundle | 缺少构建数据时由上层脚本报错 |
| 服务首次启动 | `server.ts` 检查 `DB_PATH` | 不存在的数据库路径 | 自动同步执行 `buildCatalog()` 后继续监听 | 构建错误让进程退出 |
| 书目与镜像 | `npm run generate:sources` / `export:hf` | 语料与来源 | `SOURCES.md`、HF 数据集格式 | 校验有 error 拒绝生成 |

```mermaid
flowchart TD
    accTitle: 一次构建产生的四类交付物
    A[(语料快照)]:::store --> B{校验零错误}:::core
    B -->|否| X[拒绝构建]:::danger
    B -->|是| C[写入临时 SQLite]:::core
    C --> D[[生成静态文件]]:::async
    D --> E[(manifest 与索引)]:::store
    D --> F[(graph 与 Worker 包)]:::store
    D --> G[原子替换命名]:::ok
```

构建过程先在第一遍插入所有 technique，保证边表的外键可解析，再在第二遍插入 `edges`、recipe/playbook/open-problem/lab 的关系表与来源聚合。technique 的 `metadata` 整行保存为 JSON 并用 `CHECK (json_valid(metadata))` 守住可解析性，`step_overhead` 与 `hardware_backends` 由 `GENERATED ALWAYS AS (json_extract(...)) VIRTUAL` 提取成可筛选列；`technique_fts` 以 `porter unicode61` tokenizer 建虚表并写入 `id`、`name`、`summary`、tags 与正文。

静态产物方面，`manifest.json` 带计数与 taxonomy，`index.jsonl` 是 `toCard` 卡片流，`graph.json` 保存节点与边，`search-scoring.ts` 被编译为浏览器模块，`worker-bundle.json` 把正文与资源一起交给 Worker。

```ts
// src/build.ts · buildCatalog 的 SQLite 模式与派生列（节选，源码注释已译为中文）
const db = new DatabaseSync(tmpPath);
try {
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = OFF;   // 构建期间是一次性临时库，不需要 WAL 并发。
    PRAGMA synchronous = OFF;    // 关闭同步落盘以换取构建速度；最终靠原子 rename 发布。
    CREATE TABLE techniques (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL COLLATE NOCASE,
      era INTEGER NOT NULL,
      summary TEXT NOT NULL,
      evidence_tier TEXT NOT NULL,
      scaling_verdict TEXT NOT NULL,
      blast_radius TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      metadata TEXT NOT NULL CHECK (json_valid(metadata)),
      body TEXT NOT NULL,
      // 用 SQLite 生成列直接暴露 JSON 里的可筛选字段，避免应用层重复解析。
      step_overhead TEXT GENERATED ALWAYS AS (json_extract(metadata, '$.step_overhead')) VIRTUAL,
      hardware_backends TEXT GENERATED ALWAYS AS (json_extract(metadata, '$.hardware_backends')) VIRTUAL
    );
    CREATE INDEX idx_tech_category ON techniques(category);
    CREATE INDEX idx_tech_era ON techniques(era);
    CREATE INDEX idx_tech_tier ON techniques(evidence_tier);
    CREATE INDEX idx_tech_verdict ON techniques(scaling_verdict);
  `);
  // 后续依次创建 tags、edges、sources、recipes、playbooks、open_problems、labs、lab_docs、
  // 关联表与 technique_fts；任何一步抛错都由外层 catch 关闭临时库并删除 tmpPath。
```

生成物不入 Git：`catalog.sqlite`、`worker-bundle.json` 与静态文件都可从 Markdown 重建，`tsc --noEmit` 则负责类型检查。

**设计与实践**

| 维度 | 小结 |
| --- | --- |
| 核心与不变量 | 校验失败绝不替换现有库；所有产物从同一份 corpus 一次构建；SQLite 以临时路径写入、`rename` 原子替换，异常路径关闭连接并清理临时文件。 |
| 防止的故障 | 防止读到半写数据库、校验失败却覆盖旧库、worker 包与 SQLite 来自不同版本语料、构建期 WAL 锁干扰读取。 |
| 可迁移工程实践 | 适用条件是“源文件生成只读快照”的服务；保留临时文件 + 原子替换 + 失败清理，并把派生字段放入数据库生成列减少重复解析。代价是每次改动都要重建整库，大语料需要增量构建；更简单替代是直接查 JSON 不做生成列，或在单进程内只保留内存。最小契约是“旧快照在构建全过程中可读，新快照只在完整成功后出现”。边界测试：在 `buildCatalog` 写入中途注入异常，断言旧 `catalog.sqlite` 内容不变、临时路径被删除；再让并发读者持续查询，断言从未看到缺表或半条记录。 |

**子系统 A 设计与实践**

| 维度 | 小结 |
| --- | --- |
| 组件分工 | 语料源定义事实，模式约束定义“字段与枚举是什么”，解析校验负责“文件如何映射为语料并检查跨文件引用”，构建编译器负责“如何一次性生成多格式只读快照”。 |
| 共同保证与设计理念 | 三者共同保证任何宿主拿到的都是同一版本、已通过结构与直接语义校验的语料；设计理念是慢写快读、生成物不回流事实源、错误尽量前移。 |
| 可迁移实践与边界测试 | 适用条件是 Markdown 内容库要服务多个读取端且由 PR 协作维护；保留三层分工可在单机规模获得零数据库运维。代价是每次改动都要经过全量校验与重建；更简单的替代是语料只有几十个文件时去掉 SQLite，只留内存与 JSON。最小契约是“校验通过才发布、快照不可变”。验证：先在 Markdown 加一条引用不存在 technique 的边，预期 `validate`/`build` 拒绝；修复后重建，预期新快照与 `graph.json` 都包含新边。 |

### 子系统 B：目录适配与检索引擎

这一子系统把“存储长什么样”和“如何检索、排序、检查栈”拆开。`CatalogStore` 是统一接口，SQLite 与内存两个适配器提供同一组行为；`TechniqueIndex` 是三个宿主复用的算法核心。它回答的核心问题是：在无外部服务的条件下，如何让 Node、边缘和浏览器对同一查询给出同样的排序与告警。

#### 组件 5：CatalogStore 适配层

`CatalogStore` 定义检索、详情、推荐、栈检查、谱系与列表等只读能力；`CatalogDB` 读 SQLite，`MemoryCatalogStore` 从 `WorkerBundle` 建内存索引与邻接表。

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| Node 服务与 CLI | `CatalogDB`，打开 `.generated/catalog.sqlite` | SQL 参数或 ID | `CatalogStore` 结果 | 库文件缺失时构造抛错；只读打开不写文件 |
| 边缘 Worker | `MemoryCatalogStore`，由 bundle 构造 | 打包 JSON | 同样的查询结果与资源 | 缺失字段会在构造或首次访问时暴露 |
| 静态资源供给 | `createNodeAssetProvider` / `createBundleAssetProvider` | 文件名 | 文件内容 + Content-Type 或 null | 缺失资源返回 null，由路由给 404/503 |
| 一致性与回归 | `tests/catalog.test.ts` 同时构造两个 store | 同一组参数 | 逐项对比输出 | 差异断言失败 |

```mermaid
classDiagram
    accTitle: 目录适配器与共享检索引擎的类型关系
    class CatalogStore {
      <<interface>>
      +searchTechniques(params)
      +getTechnique(id)
      +recommendForSetup(params)
      +checkStack(ids, backend, scale)
      +traceLineage(id)
    }
    class CatalogDB {
      -db: DatabaseSync
      -index: TechniqueIndex
      +close()
    }
    class MemoryCatalogStore {
      -techniques: TechniqueIndex
      -techMap: Map
      -edgesBySrc: Map
      -edgesByDst: Map
    }
    class TechniqueIndex {
      -cards: TechniqueCard[]
      -byId: Map
      -text: Map
      +searchTechniques(params)
      +recommendForSetup(params)
      +checkStack(ids, backend, scale)
    }
    class WorkerBundle {
      <<interface>>
      +techniques: Array
      +edges: Array
      +staticAssets: object
    }
    class StaticAssetProvider {
      <<interface>>
      +getManifestJson()
      +getGraphJson()
      +getWebAsset(filename)
    }
    CatalogStore <|.. CatalogDB
    CatalogStore <|.. MemoryCatalogStore
    CatalogDB *-- TechniqueIndex : 懒建缓存
    MemoryCatalogStore *-- TechniqueIndex : 构造时建立
    MemoryCatalogStore ..> WorkerBundle : 读取快照
    StaticAssetProvider ..> WorkerBundle : 工厂函数供给
```

图中两个实现共享 `CatalogStore` 接口，但内部策略不同：`CatalogDB` 把 `TechniqueIndex` 做成可选字段，第一次查询时才从 `techniques.metadata` 建卡片和别名表，正文通过预编译 `SELECT body ... WHERE id = ?` 按需读取；`MemoryCatalogStore` 在构造时就把 `techMap`、正反向边表、recipe 引用和 lab 子文档按类型排好序，换取每次查询的零 IO。前者的注释明确说“只在结构化过滤后仍存活的条目上加载正文”，因此没有为全文查询把整库正文搬进内存。

`StaticAssetProvider` 的两种工厂不对称：Node 版按文件名读磁盘，Worker 版从包内取字符串，`search-text.json` 在请求时由 `techniques` 重拼。代价是一次序列化，换来更小包体。

```ts
// src/db.ts · CatalogDB 的懒建索引（节选，源码注释已译为中文）
private get techniques() {
  if (!this.index) {
    const rows = this.db.prepare("SELECT metadata FROM techniques").all() as { metadata: string }[];
    const metadata = rows.map(row => JSON.parse(row.metadata) as TechniqueFrontmatter);
    const aliases = new Map(metadata.map(m => [m.id, m.aliases]));
    const body = this.db.prepare("SELECT body FROM techniques WHERE id = ?");
    // 目录文件是只读快照：卡片只读一次，正文在评分需要时才按 ID 取。
    this.index = new TechniqueIndex(metadata.map(toCard), id => ({
      aliases: aliases.get(id)!,
      body: body.get(id)!.body as string,
    }));
  }
  return this.index;
}

constructor(dbPath: string = DB_PATH) {
  if (!existsSync(dbPath)) {
    throw new Error(`Catalog database not found at ${dbPath}. Run "npm run build" first.`);
  }
  this.db = new DatabaseSync(dbPath, { readOnly: true });
}
```

`this.db` 以 `readOnly: true` 打开，写路由无法误改快照；Worker 的 taxonomy 来自 `manifestJson`，不依赖 `taxonomy.yaml` 文件。

**设计与实践**

| 维度 | 小结 |
| --- | --- |
| 核心与不变量 | 对外只暴露只读 `CatalogStore`；两个实现必须对同一参数给出相同结果；`WorkerBundle` 是 Worker 的唯一外部输入。 |
| 防止的故障 | 防止 Node 与 Worker 的过滤/排序漂移、防止写路由误改库、防止 Worker 依赖不存在的文件系统、防止把正文无差别读入内存。 |
| 可迁移工程实践 | 适用条件是同一读接口要跑在多宿主或需要测试替身；保留“接口 + 两个适配 + 结果对比测试”，并让 SQLite 连接只读。代价是适配器与测试维护量增加；更简单替代是只支持 SQLite，用临时库测试。最小契约是“查询结果结构稳定、排序确定、缺失资源有统一失败值”。边界测试：同一组 `q`、过滤与 `checkStack` 参数分别交给 `CatalogDB` 和 `MemoryCatalogStore`，逐字段深比较；再错误配置 `DB_PATH`，预期构造抛错而不是返回空列表。 |

#### 组件 6：检索引擎与结果整形

`TechniqueIndex` 做过滤、概念归一、IDF 排序、推荐、栈检查与谱系；`filters.ts` 归一化外部参数，`retrieval.ts` 负责详情裁剪与 ID 建议。它不依赖 Node，浏览器可直接运行。

| 用法 | 触发与入口 | 示例输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 检索与过滤 | `searchTechniques`，REST/MCP/CLI/浏览器 | `q=logit explosion`、`scale=tiny-speedrun`、`backend=apple-mlx` | 排序后的 `total` 与 `items` | 未知过滤值在 `normalizeFilters` 抛 `FilterError`；无 q 时按过滤浏览 |
| 推荐栈 | `recommendForSetup` | `scale`、`budget_mode=wall-clock`、`diverse_categories`、`exclude_ids` | `recommendations`、`stack_check`、`skipped_conflicts` | 冲突候选被跳过并记录；不静默入选 |
| 兼容检查 | `checkStack` | ID 列表、可选 backend/scale | `conflicts`、`missing_prerequisites`、`active_synergies`、告警 | 未知 ID 进 `unknown_ids`；重复 ID 去重；不中断其他检查 |
| 详情与章节 | `getTechnique` + `techniqueView` | `id`、`compact`、`sections` | 详情、`neighborhood`、`used_in_recipes`；切片后 `available_sections` | 缺失 ID 由 `notFound` 生成近似建议 |
| 图与历史 | `traceLineage`、`diffRecipes`、`diagnoseSymptom` | 根 ID、两个 recipe ID、症状 | 祖先/后代、共享与独有技巧、直接演化、干预与 playbook | 根不存在返回 null，MCP 转工具错误 |

```mermaid
classDiagram
    accTitle: 检索引擎接收的参数与卡片类型
    class SearchParams {
      +q: string
      +backend: string
      +category: string
      +scale: string
      +axis: string
      +tier: string
      +sort: string
      +limit: number
    }
    class SetupParams {
      +budget_mode: string
      +exclude_ids: string[]
      +diverse_categories: boolean
      +blast_radius: string[]
      +step_overhead: string
    }
    class TechniqueCard {
      +id: string
      +summary: string
      +hardware_backends: string[]
      +scaling_verdict: string
      +observation_outcomes: object
      +edges: Edges
    }
    class TechniqueIndex {
      -cards: TechniqueCard[]
      -byId: Map
      -text: Map
      +searchTechniques(params)
      +recommendForSetup(params)
      +checkStack(ids, backend, scale)
    }
    SetupParams ..> SearchParams : 复用字段
    TechniqueIndex ..> SearchParams : 过滤与排序
    TechniqueIndex ..> SetupParams : 推荐参数
    TechniqueIndex ..> TechniqueCard : 返回卡片
```

`filter` 是硬约束：backend 通过 `supportsBackend` 做兼容继承，modality 接受 `modality-agnostic`，category 同时匹配主分类与 secondary，scale 要求 `scale_regimes.includes`，`blast_radius`/`exclude_*`/`era_*`/`step_overhead` 都在这里过滤。`searchTechniques` 则把查询拆成归一化概念与别名组，候选集只来自过滤结果；ID 完全匹配直接抬到最大值，其他候选按字段加权、稀有度 IDF、主匹配奖励与覆盖率因子打分。`recommendForSetup` 用 `tier*2 + 规模失配罚分 - 是否 scales-up + wall-clock 成本罚分` 排序，并在入选时重新检查与已选集合的冲突。

```ts
// src/search-scoring.ts · 查询概念切分与别名扩展（节选，源码注释已译为中文）
function concepts(query: string) {
  // 保留连字符 slug 与小数，避免把 "qk-norm" 或 "fp8" 切坏。
  const parts = (query.toLowerCase().match(/[\p{L}\p{N}]+(?:[-.][\p{L}\p{N}]+)*/gu) ?? []).map(normalize);
  const result = new Set<string>();
  for (let i = 0; i < parts.length;) {
    let end = Math.min(parts.length, i + longest);
    while (end > i + 1) {
      const phrase = parts.slice(i, end).join(" ");
      // 贪心保留最长概念；数量必须和单位绑定，避免 "12M parameters" 被拆散。
      if (aliases.has(phrase) || scaleHints.has(phrase) || /^\d+[kmbt]? (parameter|param|second|minute|hour|token)$/.test(phrase)) break;
      end--;
    }
    result.add(parts.slice(i, end).join(" "));
    i = end;
  }
  // 每个概念返回 [原词, 同组别名...]，后续打分对整组取最高分。
  return [...result].map(term => [term, ...(aliases.get(term) ?? []).filter(a => a !== term)]);
}
```

```mermaid
flowchart TD
  accTitle: concepts 如何按顺序处理并打分
  N0["concepts"]
  N1["最长短语"]
  N2["单一概念"]
  N3["同义组"]
  N4["打分"]
  N0 -->|"先处理"| N1
  N1 -->|"成为单一概念"| N2
  N0 -->|"随后"| N3
  N3 -->|"进入打分"| N4
```

`concepts` 顺序敏感：最长短语先成为单一概念，同义组随后进入打分；别名表只建一次，浏览器与 Node 共享结果。`suggestIds` 另用二元组 Dice 与 slug 片段取前三。

**设计与实践**

| 维度 | 小结 |
| --- | --- |
| 核心与不变量 | 结构化过滤是硬约束，查询短语中的规模词只是软偏好；完全匹配 ID 直接置顶；栈检查输出按 ID 排序并对无向冲突去重。 |
| 防止的故障 | 防止 `large scale` 之类的措辞把 tiny 条目错误排除、防止 unknown 过滤被静默忽略、防止重复冲突产生多条告警、防止缺失 ID 返回空白让 Agent 无从修复。 |
| 可迁移工程实践 | 适用条件是领域词表较小且有稳定同义组；保留“词表归一 + 硬过滤 + 可解释加权 + 建议回退”，不必一开始引入向量检索。代价是打分依赖手工别名，覆盖率低时召回下降；更简单替代是纯 FTS5 `MATCH`，但浏览器与 Node 的排序会更难保持一致。最小契约是“同一输入、同一快照、同一排序；未知 ID 有修复建议”。边界测试：查询 `muon optimizer apple silicon absentxyz`，预期未知词不改变候选集成员与 `total`，且 `muon-optimizer` 仍因别名+硬件命中排在前列。 |

**子系统 B 设计与实践**

| 维度 | 小结 |
| --- | --- |
| 组件分工 | 适配层只处理“从哪里读、读成什么形状”，引擎只处理“如何过滤、打分、比较与切片”，资源供给把文件/包与协议输出解耦。 |
| 共同保证与设计理念 | 共同保证 `CatalogStore` 的每个方法在 SQLite 与内存中一致，且同一套 `TechniqueIndex` 可在浏览器运行；设计理念是接口收敛、算法不依赖宿主、缓存只建在不可变快照上。 |
| 可迁移实践与边界测试 | 适用条件是同一读接口要跑在多宿主或需要测试替身；保留接口、双适配与结果对比测试，新增向量检索时只替换 `TechniqueIndex` 内部评分。代价是适配器、bundle 与对比测试的维护量；更简单的替代是只支持 SQLite，用临时库做测试。最小契约是“过滤语义硬、结果稳定、ID 缺失可解释”。验证：在两个 store 上运行同一组 `searchTechniques`、`recommendForSetup` 与 `checkStack`，比较完整 JSON；再用 `step_overhead=fast` 请求，预期 400 与列出允许值的错误文本。 |

### 子系统 C：协议入口与运行宿主

这一层把只读存储暴露成 Agent 可用的接口。它由协议面和进程宿主两类组件组成：协议面定义 URL、OpenAPI、MCP 工具与错误语义；宿主决定在 Node、stdio 还是 Cloudflare Worker 中加载哪个适配器。共同约束是“不持有跨请求可变会话、不绕过校验、不把内部异常泄露成不可读响应”。

#### 组件 7：HTTP、OpenAPI 与 MCP 协议面

`createApp` 用 Hono 与 zod-openapi 装配 REST，用 Scalar 提供 `/docs/`，把 `/mcp` 交给无状态处理器，并暴露 `/AGENTS.md`、manifest、JSONL 与 graph 等静态快路径；MCP 注册 15 个工具和 3 个资源。

| 用法 | 触发与入口 | 示例输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| REST 检索 | `GET /api/v1/techniques` | `q=logit explosion&scale=frontier&compact=true` | JSON 结果 + `applied_filters`/`resolved_aliases` | `FilterError` 转 400，响应里带允许值 |
| REST 栈检查 | `GET /api/v1/graph/check` | `ids=muon-optimizer,qk-norm&backend=apple-mlx` | 冲突、缺前置、协同、scale/backend 告警 | 未知 backend 参数在过滤层报 400 |
| MCP 调用 | `POST /mcp` JSON-RPC | `tools/call` `search_techniques` | JSON 响应、紧凑卡片、工具错误 `isError` | 未知参数键、别名冲突返回工具错误文本 |
| 批量与章节 | `get_techniques_batch`、`get_technique` | `ids` 最多 8 个、`sections` 列表 | 部分成功列表、`not_found` 建议、可用章节 | 缺失 ID 不使整批失败；单条错误结构化返回 |
| 文档与静态快路径 | `/docs/`、`/api/v1/openapi.json`、`/AGENTS.md` | GET | OpenAPI 3.1 JSON、Scalar HTML、Markdown/JSONL | 构建物缺失返回 503 而非空 200 |

```mermaid
flowchart TD
    accTitle: 协议入口按请求类型分流
    A([HTTP 请求]):::entry --> B{入口类型}:::core
    B -->|REST| C[OpenAPI 路由]:::core
    B -->|MCP| D[无状态 MCP 处理]:::core
    B -->|静态| E[静态快路径]:::store
    B -->|文档| F[OpenAPI 与 Scalar]:::ok
    C --> G[(CatalogStore)]:::store
    D --> G
```

REST 路由由 `createRoute` 声明查询参数、响应的 Zod 模式，再交给 Hono 的 `app.openapi` 处理；`/api/*` 在响应未自带 `Cache-Control` 且是 200 GET 时补 `public, max-age=300, s-maxage=3600`，让公开读接口可被 CDN 缓存。`/mcp` 在 `createApp` 中就是一行 `app.all`，方法分派完全交给 MCP 传输层；但当前实现在 `GET /mcp` 时返回一段使用说明 JSON，而不是开 SSE 流或返回 405。

工具层默认紧凑：`compactCard` 省略 `edges`，`sections` 只返回命中的二级标题，批量接口用 `not_found` 保留部分成功；`retrievalSchema` 严格拒绝未声明键与冲突别名。

```ts
// src/api.ts · 应用装配、缓存与 /mcp 挂载（节选，注释为讲解补充）
const app = new OpenAPIHono();

app.use("/api/*", cors());
app.use("/api/*", async (c, next) => {
  await next();
  // 公开只读 API 默认加短缓存；已有 Cache-Control 的响应不覆盖。
  if (c.req.method === "GET" && c.res.status === 200 && !c.res.headers.has("Cache-Control")) {
    c.res.headers.set("Cache-Control", "public, max-age=300, s-maxage=3600");
  }
});
app.use("/mcp", cors());
app.use("/AGENTS.md", cors());
app.use("/llms.txt", cors());

// MCP 入口没有会话存储：每个请求都进入 handleMcpHttpRequest 重新建 server 与 transport。
app.all("/mcp", (c) => handleMcpHttpRequest(db, c.req.raw, assets));

app.get("/AGENTS.md", (c) => {
  const content = assets.getAgentsMd();
  if (content === null) return c.text("AGENTS.md not available", 503);
  return c.text(content, 200, { "Content-Type": "text/markdown; charset=utf-8" });
});
```

代码里的 `assets.getAgentsMd()` 与 `db` 都是注入依赖，因此同一 `createApp` 既能接 Node 的文件提供器，也能接 Worker 的 bundle 提供器。如果构建物缺失，静态路线返回 503，而不是渲染空文件；这让“忘记构建”成为可观察错误。

**设计与实践**

| 维度 | 小结 |
| --- | --- |
| 核心与不变量 | 协议层不保存业务状态；所有读取经 `CatalogStore`；GET API 默认可缓存；MCP 工具全部标记 `readOnlyHint`、`idempotentHint`，未知键与别名冲突显式失败。 |
| 防止的具体故障 | 防止 Agent 收到含糊的 404/空数组、防止 `q` 与 `query` 同时传时静默择一、防止内部报错变成 HTML 堆栈、防止缓存放大的写入副作用。 |
| 可迁移工程实践 | 适用条件是公开只读 API 与 Agent 工具共用一套查询逻辑；保留“统一参数归一 + 严格 schema + 响应回显 applied_filters + 缺失 ID 建议”。代价是别名和错误文案增加维护面；更简单替代是只允许一种规范参数并让客户端自行映射。最小契约是“输入被规范化或明确拒绝，输出可复现，部分失败可恢复”。边界测试：同一请求同时传 `scale=frontier` 与 `scale_regime=large`，预期得到工具错误并指出冲突字段；传未知键 `foo=1`，预期错误文本列出支持键。 |

#### 组件 8：运行宿主与启动

同一应用有三个宿主：`server.ts` 提供本机 HTTP 与 `/mcp`，`mcp.ts` 用 stdio，`worker.ts` 导出 `fetch`；`build-pages-dist.ts` 再把产物组装成 Pages 静态目录与动态路由清单。

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 本机服务 | `npm start` / `tsx src/server.ts` | `HOST`、`PORT`，默认 `127.0.0.1:4174` | 监听 HTTP、自动补建库、SIGINT 关库与关服务 | 缺库时同步构建；构建错误退出 |
| stdio MCP | `npm run mcp` / bin `pretrain-index-mcp` | stdin/stdout JSON-RPC | 本地 MCP 会话；退出时关 server 与 DB | 依赖缺失或启动异常打印 stderr 并退出 1 |
| 边缘 Worker | `src/worker.ts` 默认导出 | 模块级 `worker-bundle.json` | 每个 fetch 用内存 store 与资源提供器；可写 Analytics Engine | 遥测异常被吞掉，不影响响应 |
| Pages 静态发布 | `npm run build:pages-dist` | Worker bundle、静态 JSON、`_routes.json` | 预渲详情 JSON、静态文档、只允许动态路由进 Worker | 缺编译产物时构建脚本报错 |

```mermaid
sequenceDiagram
    accTitle: Node 宿主启动时如何确保只读快照存在
    participant U as 运维
    participant S as server.ts
    participant B as buildCatalog
    participant D as CatalogDB
    participant A as Hono 应用
    U->>S: npm start
    S->>S: 检查 catalog.sqlite
    alt 数据库缺失
        S->>B: 同步构建快照
        B-->>S: 写入完成
    else 数据库存在
        S->>S: 跳过构建
    end
    S->>D: 只读打开快照
    S->>A: createApp 装配路由
    A-->>U: 监听 127.0.0.1
```

Node 入口的启动顺序在代码里很短：`existsSync(DB_PATH)` 为假时同步调用 `buildCatalog()`，否则直接 `new CatalogDB(DB_PATH)`，再 `createApp(db, createNodeAssetProvider())`，最后注册 SIGINT 清理。默认只绑回环地址，说明本机开发优先于公网暴露；远程部署由 Worker 或显式设置 `HOST` 承担。

Worker 入口没有文件系统：模块加载即建 `MemoryCatalogStore` 与资源提供器，每个 `fetch` 复用只读 store；它还在 `/mcp` POST 上克隆请求偷看工具名写 Analytics，解析失败不影响主响应。

```ts
// src/server.ts · 本机启动、自动补建与清理
import { existsSync } from "node:fs";
import { serve } from "@hono/node-server";
import { createApp } from "./api.ts";
import { buildCatalog, DB_PATH } from "./build.ts";
import { CatalogDB } from "./db.ts";
import { createNodeAssetProvider } from "./node-assets.ts";

if (!existsSync(DB_PATH)) {
  console.log("catalog.sqlite missing — building automatically...");
  buildCatalog();  // 缺库时同步补建，避免首个请求才发现环境不完整。
}

const db = new CatalogDB(DB_PATH);           // 只读打开生成快照。
const app = createApp(db, createNodeAssetProvider());

const host = process.env.HOST ?? "127.0.0.1";  // 默认只绑回环，远程部署需显式覆盖。
const port = Number(process.env.PORT ?? 4174);

const server = serve({ fetch: app.fetch, hostname: host, port }, (info) => {
  console.log(`pretrain-index listening on http://${info.address}:${info.port}`);
  console.log(`  Workbench UI : http://${info.address}:${info.port}/`);
  console.log(`  MCP Endpoint : http://${info.address}:${info.port}/mcp`);
});

process.on("SIGINT", () => {
  db.close();      // 退出前释放 SQLite 文件句柄。
  server.close();
  process.exit(0);
});
```

Pages 发布预渲染每个 technique、lab 详情与 lineage，并用 `_routes.json` 只把 `/mcp`、搜索、推荐与图检查等动态路径交给 Worker；其余静态请求绕过 Worker。

**设计与实践**

| 维度 | 小结 |
| --- | --- |
| 核心与不变量 | Node 与 Worker 只在“如何得到 store/assets”不同；stdio 与 HTTP 只在 transport 不同；SIGINT/请求结束负责关闭连接与 transport；遥测失败不得影响响应。 |
| 防止的具体故障 | 防止新环境首次启动因缺库失败、防止每个请求重建 SQLite 连接或内存索引、防止遥测解析异常冒泡、防止 bot 扫描触发大量 Worker 调用。 |
| 可迁移工程实践 | 适用条件是同一应用需要本机调试与边缘部署；保留“注入 store/assets + 入口只做装配 + 静态优先路由”。代价是多入口需分别测试；更简单替代是只部署 Node 或用 `vite preview`，但失去边缘低延迟。最小契约是“任意宿主启动后对同一请求返回同一结构，资源可关闭，遥测旁路失败隔离”。边界测试：删除 `.generated` 后直接启动 Node，预期服务先构建成功再监听；再模拟 `ANALYTICS_ENGINE` 抛错，预期 `/mcp` 主响应仍为 200。 |

**子系统 C 设计与实践**

| 维度 | 小结 |
| --- | --- |
| 组件分工 | 协议面负责参数校验、路由、序列化与错误语义；宿主负责进程、监听、模块加载和资源生命周期；二者通过 `createApp` 的 store/assets 注入口连接。 |
| 共同保证与设计理念 | 共同保证外部只能读到经归一化过滤的数据，协议错误明确可修复，进程退出或请求结束会释放资源；设计理念是“入口薄、契约厚”，把跨宿主的差异限制在启动代码。 |
| 可迁移实践与边界测试 | 适用条件是同一只读 API 同时服务本机调试、远程 MCP 与静态站点；保留“注入 store/assets、入口只做装配、静态优先路由”。代价是多入口测试与 Pages/Worker 构建链；更简单的替代是只部署 Node 与 stdio、删掉 Pages 与 Worker。最小契约是“协议层不直接碰文件系统、启动注入依赖”。验证：用同一 JSON-RPC 请求分别打 Node `/mcp` 与 stdio，预期输出一致；向 Worker 发送不存在路径，预期静态路由层 404 而非进入 `fetch` 业务逻辑。 |

### 子系统 D：客户端与运维工具

这一子系统面向人和 CI，不是查询主路径，但决定语料能否长期保持可信。它包含浏览器工作台、CLI、来源核验与书目生成；共同特点是复用同一份生成物或语料校验，不维护第二套规则。

#### 组件 9：浏览器工作台、CLI 与来源核验

`web/app.js` 是零框架工作台，`cli.ts` 提供终端命令，`verify-sources.ts` 审计外部来源，`generate-sources.ts` 生成 `SOURCES.md`；它们复用生成物或语料校验，不维护第二套规则。

| 用法 | 触发与入口 | 示例输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 浏览器检索 | 打开 `/`，输入查询或筛选 | 搜索词、backend/scale 等下拉 | 首屏用静态卡片；首次输入才加载 `search-text.json`；失败可回退 API | 加载失败提示 "Search unavailable"；过时请求用 revision 丢弃 |
| CLI 查询 | `npm run cli -- search ...` | `--json`、位置参数与逗号/重复 flag | 人类可读或 JSON；校验命令非零退出 | 未知 flag 由 parseArgs 拒绝；未知过滤打印允许值 |
| 来源链接审计 | `npm run verify:sources`；CI 每周 | arXiv/DOI/普通 URL | 报告中缺失、低标题重叠、broken、403/429 gated 计数 | 硬失败数非零退出；403/429 归入 gated 而非直接判坏链 |
| 自动书目 | `npm run generate:sources` | 全部条目与观测 | `SOURCES.md` 与规范 URL 去重表 | 语料有校验错误时拒绝生成 |

```mermaid
flowchart TD
    accTitle: 客户端与运维工具的四个入口
    A([开发者或 CI]):::entry --> B{使用场景}:::core
    B -->|浏览检索| C[浏览器工作台]:::core
    B -->|终端查询| D[CLI 命令]:::core
    B -->|定时审计| E[来源核验器]:::async
    B -->|生成书目| F[SOURCES 生成器]:::async
    C --> G[(静态索引与 API)]:::store
    D --> G
    E --> H[外部论文站点]:::external
```

浏览器侧最关键的是两条路径共用同一个 `TechniqueIndex`：初始卡片来自 `/static/v1/techniques.json`，用户第一次输入查询时才去取 `/static/v1/search-text.json`，并把 `id -> {aliases, body}` 作为 `extra` 传给索引；如果搜索文本加载失败，`searchRequest` 被清空，下次可重试，旧请求的结果通过递增的 `searchRevision` 丢弃。由于 `web/app.js` 直接 `import { TechniqueIndex } from "./search-scoring.js"`，构建时把 `src/search-scoring.ts` 编译成无 Node 依赖的浏览器模块是这条路径成立的前提。

CLI 复用 `normalizeFilters` 与同一组 `db` 方法，把 `FilterError` 转为退出码 1；核验器对 arXiv 做标题重叠、对 DOI 查 Handle API，并把 403/429 单列为 gated。

```js
// web/app.js · 浏览器按需加载搜索文本并调用共享索引（节选，注释为讲解补充）
async function fetchTechniques() {
  const revision = ++searchRevision;    // 丢弃过期异步结果的版本号。
  const q = $("#q-input").value.trim();
  if (q && !searchText) {
    try {
      searchRequest ??= fetch("/static/v1/search-text.json").then(res => {
        if (!res.ok) throw new Error("Search unavailable");
        return res.json();
      });
      searchText = await searchRequest;
    } catch {
      searchRequest = null;             // 失败后允许下一次输入重试。
      if (revision === searchRevision) $("#results-count").textContent = "Could not load search text. Try again.";
      return;
    }
  }
  if (revision !== searchRevision) return;  // 用户已经输入了新查询，旧响应作废。
  const { items } = index.searchTechniques({
    ...setupFilters(), q, limit: 1000,
    tier: $("#f-tier").value,
    category: $("#f-category").value,
    sort: $("#f-sort").value,
  });
  state.techniques = items;
  $("#results-count").textContent = `${items.length} technique${items.length === 1 ? "" : "s"} matched`;
  renderTable(items);
}
```

```ts
// src/verify-sources.ts · arXiv 标题重叠判定（节选，注释为讲解补充）
function bestTitleOverlap(realTitle: string, citedTitles: string[]): { score: number; bestCited: string } {
  const realToks = normTokens(realTitle);
  let bestScore = 0;
  let bestCited = citedTitles[0] ?? "";
  for (const cited of citedTitles) {
    const citedToks = normTokens(cited);
    if (citedToks.size === 0 || realToks.size === 0) continue;
    let hits = 0;
    for (const t of citedToks) {
      if (realToks.has(t)) hits++;
    }
    // 用较短一方作分母，容忍标题在引用处被截断；再以 0.3 阈值区分漂移。
    const denom = Math.min(citedToks.size, realToks.size);
    const score = hits / denom;
    if (score > bestScore) {
      bestScore = score;
      bestCited = cited;
    }
  }
  return { score: bestScore, bestCited };
}
```

`verify:sources` 负责外部可达性与标题漂移，lint 只检查结构性 provenance；CI 可把外网审计与构建校验分开调度。

**设计与实践**

| 维度 | 小结 |
| --- | --- |
| 核心与不变量 | 浏览器与 Node 使用同一评分模块，首次查询才加载正文；CLI 复用同一规范化与存储接口；来源核验区分“抓取被限流”与“链接失效”。 |
| 防止的具体故障 | 防止首屏为搜索传输整库正文、防止慢请求覆盖新查询结果、防止 CLI 另写过滤逻辑造成分歧、防止把 403/429 当死链或把标题漂移漏掉。 |
| 可迁移工程实践 | 适用条件是内容库需要静态可浏览 + 可脚本审计；保留“同一模块编译成浏览器版本 + 懒加载正文 + 外部审计频率低于构建校验”。代价是浏览器端需要预生成 `search-scoring.js` 与搜索文本，体积随语料增长；更简单替代是只提供 REST 搜索，但会失去零 Worker 的静态快路径。最小契约是“浏览器与 Node 结果一致、过期响应可丢弃、审计报告可区分失败类型”。边界测试：在浏览器中先触发一次慢查询再立刻输入新词，预期旧响应不覆盖结果；用 `--files` 限定一个带坏 arXiv URL 的条目运行核验，预期报告把该文件列入 `arxiv_missing`。 |

**子系统 D 设计与实践**

| 维度 | 小结 |
| --- | --- |
| 组件分工 | 浏览器负责零后端检索与展示，CLI 提供终端与 CI 自动化入口，来源核验和书目生成负责语料的外部可信度与可引用性。 |
| 共同保证与设计理念 | 共同保证“读者在任意界面看到的结论，都能回到同一份语料与同一套排序”；设计理念是客户端不做第二套业务逻辑，审计只补外部事实，不覆盖源数据。 |
| 可迁移实践与边界测试 | 适用条件是内容库需要静态浏览、终端查询与定期外网审计；保留“同一模块编译成浏览器版本、懒加载正文、审计与构建分频率运行”。代价是搜索包体积与外部审计的网络/限流成本；更简单的替代是只保留 REST 搜索，删掉浏览器端 `search-text` 与评分模块编译。最小契约是“共享模块无宿主依赖、外部核验结果可机器读取”。验证：在 `web/app.js` 搜索面板输入同一查询，与 CLI `--json` 的输出比较前五 ID 顺序；模拟搜索文本请求返回 500，预期页面提示可重试并可再次触发加载。 |

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 结果如何穿过各层并返回
  N0["真实入口"]
  N1["协议入口"]
  N2["目录适配"]
  N3["共享引擎"]
  N4["同步返回"]
  N5["异常与资源释放点"]
  N0 -->|"进入链路"| N1
  N1 -->|"调用适配"| N2
  N2 -->|"执行检索"| N3
  N3 -->|"同步返回"| N4
  N3 -->|"异常与资源释放点"| N5
```

下面不再重复组件内部细节，而是从真实入口追踪结果如何穿过协议层、适配层与检索引擎，并标出同步返回、异常和资源释放点。参与者名称沿用全景图中的协议入口、目录适配与共享引擎。

### 链路一：MCP 搜索的成功路径

MCP 的典型请求由一个 Agent 发出，经 Hono 进入无状态处理器，再由工具层归一化参数并查询目录。读图时注意三件事：请求只在 `search_techniques` 内产生业务结果，`CatalogStore` 返回数据和评分都由同一快照决定，transport 与 server 在响应返回后立即关闭。

```mermaid
sequenceDiagram
    accTitle: search_techniques 的一次成功调用
    box 客户端
        participant AG as Agent
    end
    box 服务端
        participant HN as Hono
        participant MC as MCP 处理
        participant ST as CatalogStore
        participant IX as TechniqueIndex
    end
    AG->>HN: POST /mcp search_techniques
    HN->>MC: handleMcpHttpRequest
    MC->>MC: 新建 server 与 transport
    MC->>ST: retrievalParams 归一化
    ST->>IX: searchTechniques 应用过滤
    IX-->>ST: total 与 cards
    ST-->>MC: 搜索结果
    MC-->>HN: JSON-RPC 响应
    HN-->>AG: 200 与 applied_filters
    MC->>MC: finally 关闭 transport 与 server
```

调用链的关键返回值是 `applied_filters` 与 `resolved_aliases`：前者证明系统实际使用了哪些规范参数，后者解释例如 `L4 -> cuda-ampere-ada`、`tiny -> tiny-speedrun` 的展开。`search_techniques` 默认返回完整卡片，`compact: true` 时才切换成短字段；`get_manifest` 则优先返回静态 `manifestJson`，使 Agent 可以用一次小请求拿到全部枚举后再构造后续查询。处理器在 `GET /mcp` 时直接返回使用说明 JSON，不创建 server，因此没有会话资源需要释放。

```ts
// src/mcp-server.ts · 无状态 Streamable HTTP 处理器（节选）
const server = createMcpServer(store, assets);
const transport = new WebStandardStreamableHTTPServerTransport({
  sessionIdGenerator: undefined,  // 不分配会话 ID；每个 POST 独立处理。
  enableJsonResponse: true,       // 直接返回 JSON，省去 SSE 流封装。
});

try {
  await server.connect(transport);
  return await transport.handleRequest(request);
} finally {
  // 无论正常返回还是抛错，都关闭 transport 与 server，避免泄漏。
  await transport.close().catch(() => {});
  await server.close().catch(() => {});
}
```

与 MCP 2025-06-18 规范对照，本实现的 `GET /mcp` 返回 200 JSON 说明而非 SSE 或 405；代码也没有 Origin 校验与认证中间件，材料未说明部署层是否补齐。

### 链路二：缺失 ID、参数冲突与部分失败

失败链路比成功链路更能检验接口是否“可恢复”。`get_technique` 缺失 ID 时返回工具错误并生成近似建议；`get_techniques_batch` 把缺失条目留在 `not_found` 而不丢弃已命中的结果；别名冲突则要在归一化后被识别，不能交给调用方猜测。

```mermaid
sequenceDiagram
    accTitle: 缺失 ID 与别名冲突时的失败恢复
    participant AG as Agent
    participant MC as MCP 工具层
    participant FL as 过滤归一化
    participant ST as CatalogStore
    participant RT as 检索辅助
    AG->>MC: get_technique id=missing-id
    MC->>ST: getTechnique missing-id
    ST-->>MC: null
    MC->>ST: listIds techniques
    MC->>RT: suggestIds 计算近似
    RT-->>MC: 前三个候选
    MC-->>AG: isError 与 Did you mean
    alt query 与 q 冲突
        AG->>MC: 同时传 query 与 q
        MC->>FL: normalizeFilters 两侧
        FL-->>MC: 规范值不同
        MC-->>AG: 工具错误 仅保留 q
    else 批量含缺失 ID
        AG->>MC: get_techniques_batch
        MC-->>AG: items 与 not_found 建议
    end
```

恢复逻辑的边界很清楚：单条查询缺失返回 `isError: true` 的文本错误，批量查询则返回部分成功的对象，让 Agent 能保留已取到的条目。`notFound` 用 `suggestIds` 在 `listIds` 上计算近似候选，只返回前三个；`retrievalParams` 遇到 `query` 与 `q` 冲突时，会先把两个值各自归一化再比较，因此 `L4` 与 `cuda-ampere-ada` 被判为一致，而 `scale=frontier` 与 `scale_regime=large` 会被拒绝。这样既允许同义值重复传入，也阻止真正冲突的静默覆盖。

```ts
// src/retrieval.ts · 近似 ID 建议与 notFound（节选，注释为讲解补充）
function bigrams(value: string) {
  const pairs = new Set<string>();
  for (let i = 1; i < value.length; i++) pairs.add(value.slice(i - 1, i + 1));
  return pairs;
}

export function notFound(store: CatalogStore, collection: Collection, id: string) {
  const suggestions = suggestIds(id, store.listIds(collection));
  const hint = suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : "";
  // 单条与批量接口共用同一提示，保证错误文案可复现。
  return `${collection.slice(0, -1)} "${id}" not found.${hint}`;
}
```

`suggestIds` 的顺序完全由 Dice 分数、共享片段数与子串命中决定，同分时用 `localeCompare` 排序；它没有随机性，也不依赖网络。这里的取舍是：近似建议可能给出“拼写很近但语义无关”的候选，所以只作为错误提示的一部分，不自动改写调用方传入的 ID。

### 链路三：构建产物的状态与失败恢复

```mermaid
stateDiagram-v2
  accTitle: 构建产物的状态转移
  state "校验" as N0
  state "写临时库与静态文件" as N1
  state "一次性替换" as N2
  state "旧快照" as N3
  state "新快照" as N4
  N0 --> N1 : 校验通过
  N1 --> N2 : 临时文件写完
  N2 --> N4 : 替换生效
  N0 --> N3 : 失败保留
  N1 --> N3 : 失败保留
```

构建链路虽在离线，却有明确的生命周期：先校验，再写临时库与静态文件，最后一次性替换；任何中间失败都不应覆盖旧快照。下面把状态转移与可执行操作放在一起看。

```mermaid
stateDiagram-v2
    accTitle: 构建快照的写入与回滚状态
    [*] --> 解析校验
    解析校验 --> 拒绝构建: 存在错误
    解析校验 --> 写入临时库: 零错误
    写入临时库 --> 生成静态产物: 事务提交
    生成静态产物 --> 原子替换: 全部写完
    写入临时库 --> 清理临时: 异常
    生成静态产物 --> 清理临时: 异常
    原子替换 --> [*]
    拒绝构建 --> [*]
    清理临时 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 解析校验 | `buildCatalog` 启动 | 全量读取并校验；任何 error 进入拒绝构建 | 修复语料后重跑 `npm run build` |
| 拒绝构建 | 校验 error 数大于 0 | 抛错且不替换旧产物；现有快照仍可服务 | 查看 stderr 文件/字段定位，修完再构建 |
| 写入临时库 | 零错误，打开带 PID 与随机后缀的临时 SQLite | `journal_mode=OFF`、`synchronous=OFF`；所有表在同一连接内写 | 不要同时让外部进程读临时库 |
| 生成静态产物 | 事务提交后 | 写 manifest/index/graph/search 模块/worker bundle，均走临时文件 | 产物缺失或写入失败进入清理 |
| 原子替换 | 全部写入成功 | `renameSync(tmpPath, DB_PATH)`；读者看到旧库或新库 | 确认新快照时间戳与计数 |
| 清理临时 | 写入异常 | 关闭 `db` 并 `rmSync(tmpPath)`；旧库保持不变 | 修复磁盘/权限/模式错误后重试 |

```ts
// src/build.ts · 原子写入与构建失败清理（节选，注释已译为中文）
const tmpSuffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
const atomicWriteFileSync = (targetPath: string, content: string) => {
  const tmpFile = `${targetPath}.${tmpSuffix}.tmp`;
  try {
    writeFileSync(tmpFile, content);
    renameSync(tmpFile, targetPath);   // rename 在同一文件系统内是原子替换。
  } catch (err) {
    rmSync(tmpFile, { force: true });  // 失败时清掉半写的临时文件。
    throw err;
  }
};

// 构建后期：先关库，再替换正式数据库；此前所有异常都走 catch。
db.close();
renameSync(tmpPath, DB_PATH);
```

并发契约上，`rename` 要求临时文件与目标同一文件系统；多进程构建会各自写临时库，最后一个 rename 获胜。源码没有构建锁，材料未说明 CI 是否有单写者保证。

## 关键机制与设计取舍

以下四项机制最能代表项目取舍。它们分别处理“写时与读时的图谱约束”“检索排序与软硬过滤”“三宿主共享内核”以及“Agent 参数契约”。每项机制都从图开始，再看契约与实现。

### 机制：写时拒绝与读时告警的图约束

读图目标：看清哪些图不变量在构建时直接让入口失败，哪些只在查询/检查时转成告警，以及为什么后者没有阻塞构建。

```mermaid
flowchart TD
    accTitle: 图约束在构建时与运行时的分工
    subgraph BuildTime[构建时]
        A[/边声明/]:::entry --> B{目标存在且无自环}:::core
        B -->|否| X[拒绝构建]:::danger
        B -->|是| C{直接矛盾}:::warn
        C -->|是| X
        C -->|否| D[(写入图快照)]:::store
    end
    subgraph RunTime[运行时]
        E([技术栈 ID]):::entry --> F[[checkStack 检查]]:::core
        F --> G[输出冲突与告警]:::warn
    end
```

`validateCorpus` 在写时只拒绝结构上无法解释的图：目标 technique 不存在、自引用、同一目标既在 `conflicts_with` 又在 `requires`/`synergizes_with`。它不检查反向冲突是否成对、`requires` 是否沿早期方向、传递依赖是否产生隐藏冲突、别名是否在不同条目重复，也不强制每条 technique 至少有一个 source 与 observation；这些更强的性质由 `tests/catalog.test.ts` 断言。查询时的 `checkStack` 则只对调用方给出的集合计算：先按空白 trim、去重并分离 known/unknown；对每对已选边用字典序生成 `rel|a|b` 键避免对称冲突重复计数；`requires` 只检查直连目标是否在已选集合，不在就报告缺失前置；再按 verdict/tier 与 `supportsBackend` 生成规模与后端告警。

```ts
// src/search-scoring.ts · checkStack 的成对去重、缺前置与告警（节选，注释为讲解补充）
for (const id of checked_ids) {
  const t = this.byId.get(id)!;
  for (const rel of ["conflicts_with", "synergizes_with"] as const) {
    for (const dst of t.edges[rel]) {
      if (!selected.has(dst)) continue;
      const [a, b] = [id, dst].sort();
      const key = [rel, a, b].join("|");   // 无向对只计一次，避免双端重复告警。
      if (seen.has(key)) continue;
      seen.add(key);
      if (rel === "conflicts_with") conflicts.push({ a, b, direction: a + " conflicts_with " + b });
      else active_synergies.push({ a, b });
    }
  }
  for (const requires of t.edges.requires) {
    const dst = this.byId.get(requires);
    if (dst && !selected.has(requires)) {  // 只补直连缺前置；间接依赖仍需调用方展开。
      missing_prerequisites.push({ technique: id, requires, requires_name: dst.name });
    }
  }
  // 规模与后端不匹配不阻断查询，而是回报给调用方，由人类或 Agent 决策。
  const reason = scaleMismatch(t, scale);
  if (reason || ["small-scale-only", "untested-at-scale"].includes(t.scaling_verdict) || tier(t) >= 4) {
    scale_warnings.push({ id, verdict: t.scaling_verdict, evidence_tier: t.evidence_tier, ...(reason && { requested_scale: scale, reason }) });
  }
  if (backend && !supportsBackend(t.hardware_backends, backend)) {
    backend_warnings.push({ id, required_backends: t.hardware_backends, requested_backend: backend,
      reason: id + " requires " + t.hardware_backends.join(" or ") + " and is incompatible with " + backend + "." });
  }
}
```

取舍是把可判定的结构错误前移，把需要上下文或概率解释的约束留给测试与运行时。只跑 `npm run build` 而不跑 `npm test` 时，对称冲突、时间方向与传递闭包不会拦截。

### 机制：概念归一与软硬过滤分离的排序

读图目标：看清一个自然语言查询如何被切成领域概念，哪些过滤是硬约束，哪些词只是打分偏好，以及覆盖率为何会被平方衰减。

```mermaid
flowchart TD
    accTitle: 查询从概念归一化到排序的路径
    Q[/查询与过滤参数/]:::entry --> N[概念归一与别名]:::core
    N --> F{显式过滤}:::core
    F -->|是| C[硬过滤候选集]:::core
    F -->|否| C
    C --> H[规模软加权]:::warn
    H --> S[[IDF 与覆盖率评分]]:::core
    S --> R([排序与分页结果]):::ok
```

`normalizeFilters` 先逐字段验证 taxonomy ID，`backend` 用 `resolveHardwareBackend` 展开 `L4 -> cuda-ampere-ada`、`H100 -> cuda-hopper-blackwell`、`M3 -> apple-mlx` 等别名，`budget_mode` 接受 `wall-clock` 及其空格/下划线写法；未知值直接抛 `FilterError` 并列出可选值。查询词一侧，`concepts` 先做 Unicode 归一与词形还原，再按最长别名组切句；`searchTechniques` 把泛词与规模提示从 `specific` 中剥离，只有具体概念参与多数计算，`large scale` 这类短语只在未显式传 `scale` 时作为 1.25 倍软加权。候选集的成员始终由硬过滤决定，未知词只影响分数，不会改成员。

评分借用 BM25 的 IDF 直觉但非完整 BM25：四字段加权饱和词频乘 IDF，主匹配加 `12 * idf`，最终再乘覆盖率因子 `(0.35 + 0.65 * coverage^2)` 与规模/领域修正。

```ts
// src/search-scoring.ts · searchTechniques 的 IDF 加权与覆盖率因子（节选，注释已译为中文）
const idf = frequency.map(n => Math.log(1 + (candidates.length - n + 0.5) / (n + 0.5)));
for (const { t, hits } of matches) {
  const matched = hits.filter(h => h.hit > 0).length;
  if (!matched) continue;
  const coverage = matched / groups.length;
  // 稀有词命中 ID/标题比在正文里出现多次更有价值。
  const score = hits.reduce((sum, { hit, primary }, i) =>
    sum + (hit + (primary ? 12 * idf[i] : 0)) * idf[i], 0);
  // 规模短语只作软加权；显式 scale 已在 filter 中排除不匹配项。
  const scaleBoost = !params.scale && hint && t.scale_regimes.includes(hint) ? 1.25 : 1;
  const domainBoost = generalLM && !t.modalities.includes("text") && !t.modalities.includes("modality-agnostic") ? 0.5 : 1;
  scores.set(t.id, tokenize(t.id) === exactId ? Number.MAX_SAFE_INTEGER
    : score * scaleBoost * domainBoost * (0.35 + 0.65 * coverage ** 2));
  items.push(t);
}
```

该机制适合领域小、别名稳定、需离线复现的场景；它没有向量或同义词学习，新增术语要同步 `aliasGroups` 与 taxonomy，开放领域更适合作为 rerank 特征。

### 机制：三宿主共享引擎与不可变快照

读图目标：看清同一份评分源码与两种不同的数据载体如何汇合到同一种 `TechniqueIndex` 语义，以及哪些产物是重复的、哪些是按需生成的。

```mermaid
flowchart TD
    accTitle: 共享评分源码如何服务三种宿主
    SRC[共享评分源码]:::core --> NODE[CatalogDB 适配]:::core
    SRC --> EDGE[内存适配]:::core
    SRC --> WEB[浏览器索引]:::entry
    DB[(SQLite 快照)]:::store --> NODE
    BND[(Worker 数据包)]:::store --> EDGE
    ST[(静态搜索文本)]:::store --> WEB
    NODE --> IDX[[同一排序与栈检查语义]]:::ok
    EDGE --> IDX
    WEB --> IDX
```

三条路径的输入不同，但都归到 `TechniqueIndex`：Node 从 SQLite 读 metadata，懒加载 body；Worker 从 `worker-bundle.json` 的 `techniques` 与 `edges` 构造内存目录；浏览器从 `/static/v1/techniques.json` 取卡片、从 `/static/v1/search-text.json` 取 `{aliases, body}`。`search-scoring.ts` 的头部注释要求“只保留 type-only imports”，不是风格洁癖，而是为了能被 `ts.transpileModule` 直接编译成浏览器 ES 模块；`tests/catalog.test.ts` 还断言源码与生成 JS 不出现 Node 关键字与非类型导入。两个存储实现再加上浏览器模块，都有同一组输入输出对比测试，防止某个宿主的排序悄悄漂移。

但共享有成本：`worker-bundle.json` 已含全部正文与资源，`search-text.json` 在请求时由 `techniques` 重拼以避免包内复制。本次构建两者约 5.1 MiB 与 1.8 MiB，前者增加启动加载，后者增加请求 CPU。

```ts
// src/build.ts · 把同一评分模块编译给浏览器（节选）
const ts: typeof import("typescript") = createRequire(import.meta.url)("typescript");
// 同一份纯函数评分源码转成浏览器 ES 模块，避免维护第二套前端排序。
const engine = ts.transpileModule(readFileSync(resolve(ROOT_DIR, "src/search-scoring.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
webAssets["search-scoring.js"] = { content: engine, contentType: "text/javascript; charset=utf-8" };
atomicWriteFileSync(resolve(STATIC_DIR, "search-scoring.js"), engine);
const searchText = Object.fromEntries(corpus.techniques.map(({ meta, body }) => [
  meta.id, { aliases: meta.aliases, body },
]));
atomicWriteFileSync(resolve(STATIC_DIR, "search-text.json"), JSON.stringify(searchText));
```

```ts
// src/memory-store.ts · 边缘宿主的按需搜索文本（节选）
getWebAsset(filename: string) {
  // 不在 Worker 包内重复存 search-text.json，请求时从同一份 techniques 组装。
  if (filename === "search-text.json") {
    const entries = bundle.techniques.map(({ meta, body }) => [meta.id, { aliases: meta.aliases, body }]);
    return { content: JSON.stringify(Object.fromEntries(entries)), contentType: "application/json" };
  }
  return bundle.staticAssets.web[filename] ?? null;
}
```

取舍是部署简单与包体/CPU 成本：边缘与静态快路径接受包体复制，搜索文本按需生成。若语料继续增长，可改为外部对象存储或预存搜索文本，但会增加网络或体积成本。

### 机制：渐进披露的参数契约与稀疏输出

读图目标：看清 Agent 的一次工具调用如何先经过严格 schema 与别名冲突检查，再进入统一归一化，最终输出带证据回显的稀疏结果。

```mermaid
flowchart TD
    accTitle: 工具实参到结果回显的契约检查
    A[/工具实参/]:::entry --> B{仅允许已知键}:::core
    B -->|否| X[返回工具错误]:::danger
    B -->|是| C{别名冲突}:::warn
    C -->|是| X
    C -->|否| D[归一化过滤与别名]:::core
    D --> E[查询 CatalogStore]:::core
    E --> F([规范参数与结果]):::ok
```

`retrievalSchema` 在 Zod 对象上使用 `.strict()`，并对 `unrecognized_keys` 改写错误文本，附带当前工具支持的键列表；这样 Agent 收到的不只是“invalid”，而是能自我修正的提示。别名处理集中在 `retrievalParams`：`query -> q`、`scale_regime -> scale`、`hardware_backend/hardware -> backend`、`optimizes -> axis`、`techniques/technique -> ids` 等。若规范参数与别名同时出现，代码不会简单取其一，而是各自走 `normalizeFilters`，比较展开后的规范值；不同就抛出冲突错误。`check_stack` 的 `ids`、`techniques`、`technique` 三条路径甚至按位置逐项比较，避免“值相同但顺序不同”的混淆。

输出侧保持稀疏：`toCard` 只在有观测时附加 `observation_outcomes`，`compactCard` 去掉 `edges` 与观测明细，`techniqueView` 裁剪详情，`sliceMarkdownSections` 只返回命中章节并列出 `available_sections`。

```ts
// src/mcp-server.ts · 严格入参 schema 与错误提示（节选）
function retrievalSchema<T extends z.ZodRawShape>(shape: T) {
  return z.object(shape, {
    errorMap: (issue, ctx) => ({
      message: issue.code === "unrecognized_keys"
        ? `${ctx.defaultError}. Supported keys are ${Object.keys(shape).join(", ")}.`
        : ctx.defaultError,
    }),
  }).strict();
}

// 别名不直接覆盖规范参数：两边各自归一化后再比较，冲突就拒绝。
const current = filters[field];
if (current !== undefined && current.toLowerCase() !== value.toLowerCase()) {
  const left = normalizeFilters({ [field]: current }, store.taxonomy);
  const right = normalizeFilters({ [field]: value }, store.taxonomy);
  if (left.applied_filters[field] !== right.applied_filters[field]) {
    throw new Error(`Conflicting arguments "${field}" and "${alias}". Send only "${field}".`);
  }
  if (right.resolved_aliases) filters[field] = value;
}
filters[field] ??= value;
delete filters[alias];
mapped[alias] = field;
```

直接收益是调用方可按错误信息自修复，代价是别名、错误映射与紧凑字段成为维护面；新增工具忘放 `aliases` 会得到未知键错误。

## 实践建议与设计启示

这一节把前面的机制落到可执行的上手路径、部署边界与选型/排障决策。示例基于本次实测构建，所有命令都在仓库根目录执行。

### 最小上手与接入路径

读图目标：从克隆到可调用 MCP，最少需要经过哪些文件与命令，以及哪些步骤可以省略。

```mermaid
flowchart TD
    accTitle: 从克隆仓库到接入 MCP 的最小路径
    A([克隆仓库]):::entry --> B[安装 Node 依赖]:::core
    B --> C{校验与测试通过}:::warn
    C -->|否| X[按错误修语料]:::danger
    C -->|是| D[生成 SQLite 与静态包]:::core
    D --> E([启动本机服务]):::ok
    D --> F([配置 MCP 客户端]):::ok
```

要求 Node.js 22.12+，因为 SQLite 使用内置 `node:sqlite` 的 `DatabaseSync`，不需要编译原生模块。日常最小闭环是 `npm ci`、`npm run check`、`npm test`，再 `npm start`；如果只给本地 MCP 客户端用，可以跳过 `npm start`，让客户端用 `npm run mcp` 走 stdio。`check` 会依次执行 validate、build 与 `tsc --noEmit`，其中 validate 失败会阻断后两步。

```bash
# 在 pretrain-index 仓库根目录：安装、校验、构建并启动本机服务
npm ci
npm run check                 # validate + build + tsc --noEmit
npm test                      # 37 个断言覆盖语料不变量、存储同构与协议壳
npm start                     # 默认监听 127.0.0.1:4174

# 只跑命令行或 stdio MCP，不必启动 HTTP 服务
npm run cli -- search "logit explosion" --scale frontier --json
npm run cli -- check-stack muon-optimizer qk-norm fp8-blockwise-training --backend apple-mlx --json
npm run mcp                   # stdio MCP，供本地客户端拉起
```

MCP 客户端配置可以直接复制最小片段；把 `/path/to/pretrain-index` 换成实际绝对路径即可。远程客户端则直接连接服务地址的 `/mcp`，无需本地进程。

```json
{
  "mcpServers": {
    "pretrain-index": {
      "command": "npm",
      "args": ["--prefix", "/path/to/pretrain-index", "run", "--silent", "mcp"]
    }
  }
}
```

新增一条可被检索的技术时，最小合法 frontmatter 只需下面这些字段；`edges`、`observations`、`sources` 等按证据逐步补充，但 `category` 必须与文件所在目录同名，`id` 必须与文件名一致。

```yaml
# techniques/attention-mechanisms/my-technique.md · 最小合法 frontmatter
id: my-technique
name: My Attention Technique
category: attention-mechanisms
modalities: [text]
era: 2026
summary: "One or two sentences: what changes, which bottleneck it targets, and at what scale it was observed."
optimizes: [stability]
evidence_tier: T2_single_ablation
hardware_backends: [hardware-agnostic]
scale_regimes: [tiny-speedrun, small-mid, large]
scaling_verdict: untested-at-scale
step_overhead: low
edges:
  requires: []
  synergizes_with: [qk-norm]
  conflicts_with: []
  evolved_from: []
```

### 部署边界与静态快路径

读图目标：同一套构建产物在本机 Node、Cloudflare Worker 与 Pages 静态目录之间如何分工，哪些请求会触发计算、哪些直接由静态层返回。

```mermaid
flowchart TD
    accTitle: 构建产物到部署目标的运行边界
    subgraph Local[本机 Node]
        DB[(catalog.sqlite)]:::store --> API[Hono 与 MCP]:::core
    end
    subgraph Edge[Cloudflare]
        BND[(worker-bundle)]:::store --> WRK[Worker fetch]:::async
        ST[(静态目录)]:::store
    end
    subgraph Browser[浏览器]
        UI[工作台索引]:::entry
    end
    API --> DEV[本机客户端]:::entry
    WRK --> MCPC[远程 MCP 客户端]:::external
    ST -->|CDN| UI
```

部署的核心选择是“哪些请求允许进 Worker”。`npm run build:pages-dist` 会预渲染每个 technique、lab 的静态详情 JSON 与 lineage，把动态路由收窄到 `/mcp`、`/api/v1/techniques`、`/api/v1/recommend`、`/api/v1/graph/check` 等需要实时计算的入口；`/api/v1/recipes` 被显式排除在 Worker 之外，由静态文件响应。这样随机 404、扫描器请求和详情页浏览都不消耗 Worker 调用，只有搜索/推荐/图检查/远程 MCP 进入 `MemoryCatalogStore`。

```json
{
  "version": 1,
  "include": [
    "/mcp",
    "/api/v1/techniques",
    "/api/v1/recommend",
    "/api/v1/labs",
    "/api/v1/sources",
    "/api/v1/graph/check",
    "/api/v1/diagnose/*",
    "/api/v1/recipes/*"
  ],
  "exclude": ["/api/v1/recipes"]
}
```

`_routes.json` 是 Pages 路由清单：只有列入 `include` 的请求进入 Worker，其余静态路径直接命中 Pages。没有 Worker 需求时可只保留静态 JSON 与浏览器工作台，代价是失去服务端过滤与 MCP。

### 选型决策

读图目标：按是否需要远程多客户端、是否需要 SQLite 查询这两道条件，选择边缘 Worker、本机 Node 或纯静态浏览器。

```mermaid
flowchart TD
    accTitle: 三种检索宿主的选型条件
    A([需要接入检索]):::entry --> B{需要远程多客户端}:::core
    B -->|是| C[边缘 Worker 查包体]:::ok
    B -->|否| D{要 SQLite 查询}:::warn
    D -->|是| E[本机 Node 查快照]:::ok
    D -->|否| F[纯静态查搜索包]:::warn
```

选择并不是“越全越好”：远程多客户端以 Worker 包体和重建发布为代价，本机 Node 以常驻进程和 SQLite 文件为代价，纯静态以失去服务端过滤与 MCP 为代价。下表把可观察条件与下一步检查放在一起，避免仅凭直觉选型。

| 目标场景 | 选择条件 | 代价 | 下一步检查 | 可接受的简化 |
| --- | --- | --- | --- | --- |
| 远程 MCP / 公网 API | 多客户端、需要鉴权边界放在边缘 | bundle 体积大，内容更新要重新构建并发布 Worker | 看 `worker-bundle.json` 大小与 `_routes.json` 命中范围 | 只暴露只读查询，不带写入工具 |
| 本机或内网服务 | 需要 SQLite 结构化查询与自动补建 | 需管理进程、端口与生成库版本 | 看 `catalog.sqlite` 是否存在且由最新构建生成 | 只保留 `server.ts` 与 CLI，不部署 Pages |
| 纯静态展示/浏览器搜索 | 内容更新低频、无需 MCP | 无服务端过滤；首次搜索要加载 `search-text.json` | 看静态目录是否有搜索文本与评分模块 | 只读 Markdown，不做前端搜索 |

### 排障决策

读图目标：遇到启动、过滤、ID、内容或 MCP 症状时，先看哪类信号，再决定修复哪一层。

```mermaid
flowchart TD
    accTitle: 常见症状到下一步检查的分诊
    A([出现异常]):::entry --> B{症状类型}:::core
    B -->|缺库| C[先重建快照]:::warn
    B -->|过滤错| D[核对枚举与回显]:::warn
    B -->|ID 错| E[看近似 ID 建议]:::warn
    B -->|内容旧| F[重建并重发产物]:::warn
    B -->|MCP 不通| G[核对 MCP 路由]:::danger
```

排障路径要区分“本地能跑”和“部署环境旧”。构建错误通常带文件与字段，过滤错误带允许值列表，ID 错误带近似建议；如果本地正常而线上旧，优先怀疑 Worker bundle 或静态文件没有随语料重建。MCP 不通时则要检查客户端是否用 POST、Accept 是否同时包含 JSON 与事件流，并核对服务是否暴露了 `/mcp`。

| 可观察症状 | 可能原因 | 下一步检查 | 预期或处理 |
| --- | --- | --- | --- |
| `Catalog database not found` | 未构建或删了 `.generated` | 检查 `catalog.sqlite` 是否存在 | `npm run build`，或让 `server.ts` 自动补建 |
| HTTP 400 `Unknown scale` | 传了 taxonomy 外或过时的值 | 调 `get_manifest` 或看错误中的 allowed 列表 | 改用规范 ID；别名在 `resolved_aliases` 回显 |
| 工具错误 `not found` | ID 拼写或版本过期 | 看 `Did you mean` 与 `listIds` | 用最接近 ID 重查，必要时重建 |
| 线上结果与本地不同 | Worker bundle 或静态 JSON 未更新 | 对比 `manifest.counts` 与本地 | 重新 `build:worker` 并发布 Pages/Worker |
| `/mcp` 返回非 JSON 错误 | 路径未进入 Worker、方法或 Accept 不对 | GET 看使用说明，POST 带 JSON 与事件流 Accept | 修正路由/请求头；GET 当前实现只回说明 |
| 搜索慢且首屏大 | 浏览器首次加载搜索文本，或 bundle 过大 | 看网络面板与 Worker 包大小 | 预热静态缓存，或裁剪构建粒度 |

### 迁移对照表

下面把值得复用的设计与原项目约束逐项对齐。迁移时不需要照搬技术栈，关键是保留“什么约束由哪一层保证”的分工。

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 语料是 Git 中的 Markdown，必须可审计 | 用 schema 强制结构化字段与证据成对出现；错误前移 | 若面向开放写多，加 ID 冲突锁或审核队列；字段集按领域裁剪 | 提交缺 `locator` 的观测应被校验拒绝 |
| 多宿主读取同一语料 | 只读快照 + 统一的纯函数检索引擎 + 适配器对比测试 | 单宿主可删内存适配；有外部数据库时把快照换成事务版本号 | 同一查询在全部宿主返回完全一致的排序与告警 |
| 构建期间读者不能看到半成品 | 临时文件写入 + 原子 rename + 异常清理；发布物与源分离 | 多写者并发时加文件锁或构建队列；大库考虑增量 | 构建中注入异常，旧产物仍可读且临时文件被清理 |
| 查询要兼顾自然语言与结构筛选 | 硬过滤决定集合，软提示只影响排序；回显规范参数 | 开放领域可把词表打分降级为 rerank 特征并加语义召回 | 未知词不改变候选集成员；显式 scale 不接受不匹配条目 |
| 图谱边需要可解释的兼容检查 | 写时拒绝结构错误，读时输出可操作告警；冲突按无向对去重 | 传递前置与全局不变量可前移到 schema 或 CI；决定是否阻断 | 同一冲突只告警一次；缺前置按预期列出 |
| Agent 工具参数容易漂移 | 严格 schema 拒绝未知键；别名冲突显式报错；输出稀疏字段 | 状态型工具需引入会话或幂等键；错误结构可按 MCP 版本调整 | 同时传规范参数与冲突别名应失败；稀疏字段缺省不补零 |

### 已知限制

这些限制来自对当前源码与生成物的核对，而不是对作者意图的猜测。它们决定了哪些设计可以直接带走、哪些需要补强。

| 限制或边界 | 证据 | 影响 | 建议 |
| --- | --- | --- | --- |
| FTS5 不在当前查询路径 | `build.ts` 建 `technique_fts` 并插入；`CatalogDB.searchTechniques` 委托 `TechniqueIndex`，源码未见 `MATCH` | 建库体积与写入成本增加，但查询收益为零；SQL 直查可能有用 | 决定保留给 SQL 消费者或移除；若启用需补排序一致性与测试 |
| 强图不变量主要在测试 | `validateCorpus` 只查存在/自环/直接矛盾；对称冲突、时间方向、传递闭包、别名唯一由 `tests/catalog.test.ts` 断言 | 只跑 `build` 不跑 `test` 的流水线可能让更强约束失效 | 在 CI 把 `npm test` 与 `npm run check` 并列设为必需 |
| `GET /mcp` 与规范存在差异 | `handleMcpHttpRequest` 对 GET 返回 200 JSON 说明；MCP 2025-06-18 要求 GET 返回 SSE 或 405 | 只按 GET 探测的客户端可能认为传输不兼容 | 若需要完整兼容，GET 返回 405 或实现 SSE；否则文档明确仅 POST |
| 应用层无 Origin 校验、无鉴权 | `createApp` 只有 CORS 中间件；MCP 规范建议校验 Origin 与认证 | 公共实例可能被跨域调用或滥用；`readOnlyHint` 只是提示 | 在边缘/反代补 Origin 白名单、限流与鉴权；本机默认绑 127.0.0.1 |
| Worker 包正文重复 | 本次构建 `worker-bundle.json` 约 5.1 MiB；`search-text.json` 约 1.8 MiB 且请求时重建 | 冷启动加载与高并发序列化成本 | 预存或缓存搜索文本；把低频正文拆出 Worker，走静态文件 |
| 检索是词汇匹配而非语义召回 | 评分仅依赖 `aliasGroups`、词形归一与 IDF；无 embedding | 未收录同义词或改写表达会漏召回 | 保留词表作为可解释基线，再叠加向量召回与 rerank |
| README 计数快照滞后 | 本次构建 361/1,482/1,123，README 仍写 360/1,480/1,121 | 读者按 README 对不上生成物 | 发布时由构建产物回填计数或加一致性检查 |

::success[如果只复用一条经验：把内容校验、图不变量与检索排序拆层，并让每个宿主只读同一份不可变产物；这样你得到的是可测试的一致性，而不是靠部署环境“记住”的约定。]

## 参考来源

### 相关高星 GitHub 仓库

- [lxe/inference-optimization](https://github.com/lxe/inference-optimization)：同样采用 Markdown-first 技巧库、生成式 SQLite/FTS5 与只读 API 的对照项目，可帮助理解本文语料与产物分层。
- [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk)：本文 `McpServer`、stdio 与 Streamable HTTP 传输的 SDK 来源，可核对工具/资源注册与 HTTP 传输用法。
- [honojs/hono](https://github.com/honojs/hono)：`createApp` 使用的 Web 标准路由框架，帮助理解同一应用如何同时跑在 Node 与 Cloudflare Worker。
- [colinhacks/zod](https://github.com/colinhacks/zod)：语料模式与工具入参校验的基础库，可对照 `z.infer`、`safeParse` 与严格对象校验。

### 相关深度文章与官方资料

- [MCP 2025-06-18 Transports 规范](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)：说明 stdio 与 Streamable HTTP 的 POST、GET、会话与关闭约定，帮助判断本文 `/mcp` 的取舍及 GET 行为差异。
- [SQLite FTS5 Extension](https://sqlite.org/fts5.html)：解释虚表、tokenizer 与 `bm25()` 辅助函数，用于核对 `technique_fts` 的建表方式与当前未进入查询路径的事实。
- [SQLite JSON Functions And Operators](https://sqlite.org/json1.html)：解释 `json_valid`、`json_extract` 与 JSONB 语义，帮助理解 `CHECK` 约束与生成列。
- [Node.js SQLite 文档](https://nodejs.org/api/sqlite.html)：核对 `node:sqlite` 的 `DatabaseSync`、只读打开与同步 API 的边界，解释为何需要 Node.js 22.12+。
- [Okapi BM25](https://en.wikipedia.org/wiki/Okapi_BM25)：提供 IDF 与字段加权公式，便于对照 `TechniqueIndex` 对 BM25 的简化实现。
- [Cloudflare Workers 文档](https://developers.cloudflare.com/workers/)：说明边缘运行时的 fetch 入口、绑定与部署模型，帮助理解 Worker 宿主与 Pages 静态路由的分工。
