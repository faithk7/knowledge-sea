---
slug: graphiti-temporal-knowledge-graph-source-tour
title: Graphiti 源码导读：双时态知识图谱与混合检索的工程实现
summary: 从 getzep/graphiti 的真实源码出发，拆解 Graphiti 如何把 episode 抽取成带有效期的实体与事实，如何用确定性消歧、双时态失效、三路混合检索和按 group 的并发摄取，把 Agent 记忆做成可追溯、可更新的时序图。
topics:
- open-source
tags:
- architecture
- state-machine
- runtime
language: zh
status: published
access: free
published_at: 2026-12-13T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/getzep/graphiti
  references:
  - https://deepwiki.com/getzep/graphiti
  generated_at: 2026-12-12T18:20:10.324Z
---

## 核心结论

Graphiti 的核心不是"把文本写进向量库"，而是把 Agent 记忆拆成三层可追溯的图：**episode 保存原始证据，entity 与 fact 保存被抽取出的语义，community 保存高层摘要**。事实不删除，只写有效期；旧事实失效后仍可回答"当时什么是真的"。

读这份源码时，最值得记住的是五个设计决定：

- **写入是一条固定流水线**：抽取实体 → 实体消歧 → 抽取关系 → 关系消歧与失效 → 生成摘要 → 单事务落库。模型负责语义判断，代码负责顺序、去重和事务边界。
- **双时态是事实模型的一部分**：`valid_at` / `invalid_at` 记录世界时间，`created_at` / `expired_at` 记录系统时间。失效由新事实触发，而不是覆盖旧行。
- **检索是三路召回后的融合**：BM25、余弦相似度、BFS 图遍历各自召回 `2 × limit` 个候选，再用 RRF、MMR、节点距离、提及次数或 cross-encoder 重排。
- **后端方言被压在驱动层**：核心只依赖 `GraphDriver` 与一组 operations；Neo4j、FalkorDB、Neptune、Relate 的查询差异不进入编排代码。
- **并发摄取是可选能力，不是默认路径**：默认串行；开启后按 `group_id` 用 seq、watermark、fence 保证同组提交顺序，并提供崩溃后的回放与租约恢复。

| 读者问题 | 一句话答案 | 证据入口 |
| --- | --- | --- |
| 为什么要有 episode | 让每条事实都能回溯到原始输入 | `nodes.py` 的 `EpisodicNode`，`edges.py` 的 `EntityEdge.episodes` |
| 旧事实怎么处理 | 写 `invalid_at` 与 `expired_at`，不删除 | `edge_operations.py` 的 `apply_temporal_invalidation` |
| 重复实体怎么合并 | 身份属性、精确同名、MinHash 相似度优先，最后才交给 LLM | `dedup_helpers.py` 的 `_resolve_with_similarity` |
| 检索为什么不用 LLM 重排 | 默认 RRF 无模型调用，cross-encoder 是可选项 | `search.py` 的 `edge_search` 分支 |
| 多租户怎么隔离 | `group_id` 是逻辑分区；只有 FalkorDB 把它映射成独立图 | `graphiti.py` 的 `_resolve_request_scope`，`falkordb_driver.py` 的 `clone` |

## 背景

传统 RAG 假设语料相对静态：切块、嵌入、按相似度取回。Agent 记忆恰好相反——用户会改口，订单会取消，职位会变化；同一实体在不同时间有不同事实，而且每条事实都需要知道"从哪次对话来的"。如果只做向量检索，系统能找回"相似文本"，却很难回答"现在是否仍然为真"以及"这条结论的依据是什么"。

Graphiti 把这个问题转成图上的增量写入与时间查询。项目文档把目标概括为：事实带有效期、实体摘要随新信息演化、所有派生物回溯到 episode、支持结构化与非结构化输入、无需为每次更新重跑全图。与 Microsoft GraphRAG 的静态文档摘要路线相比，Graphiti 的重点是连续更新和矛盾处理，而不是一次性构建社区摘要。

这也解释了它的设计约束：

- **增量性**：新 episode 到达就更新，不做全量重算；社区是例外，需要单独重建。
- **非丢失性**：旧事实保留，只标记失效；episode 原文默认保留。
- **模型不确定性**：抽取、消歧、矛盾判断都依赖 LLM，因此必须有确定性规则兜底，并把模型调用与事务写入分开。
- **后端多样性**：同一套核心要跑在属性图、嵌入式图、云图上，事务能力并不一致。
- **成本与延迟**：一次写入可能触发多次模型调用，检索则要避免把 LLM 放进热路径。

> 版本说明：本文以 `main` 分支的 `graphiti-core 1.0.0rc1` 为准。当前构造函数要求传入 `graph_driver`，LLM 配置收口到 `LLMRuntime`；早期示例里的 `Graphiti(uri, user, password)` 写法已不适用。材料未说明旧版本迁移的完整兼容层。

项目自述的"通常亚秒级检索"是产品场景下的说法；论文在 LongMemEval 上报告的检索延迟是 2.58–3.20 秒。两者负载与部署不同，本文不把任何一方当作独立复现的性能结论。

## 系统全景

先看整体：调用方只接触 `Graphiti`，`Graphiti` 把语义工作交给抽取/检索模块，把存储工作交给 `GraphDriver`，模型与嵌入是外部依赖。

```mermaid
flowchart TD
    accTitle: Graphiti 的分层与依赖方向
    A([SDK 调用方]):::entry
    B([MCP 与 REST]):::external
    C[Graphiti 编排]:::core
    D[[抽取与消歧]]:::core
    E[[检索与社区]]:::core
    F[GraphDriver]:::core
    G[(图数据库)]:::store
    H[LLM 与嵌入]:::external

    A --> C
    B --> C
    C --> D
    C --> E
    D --> F
    E --> F
    F --> G
    D --> H
    E --> H
```

这张图回答的是"谁依赖谁"：核心编排不直接拼 Cypher，抽取与检索也不持有数据库连接；所有持久化都经过驱动层，所有模型调用都经过客户端束。

| 组件 | 职责 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- |
| Graphiti 编排入口 | 组织一次写入/检索的调用顺序，持有客户端与命名空间 | episode、查询 → 结果对象 | 进程内配置；图状态在数据库 | `graphiti_core/graphiti.py` 的 `Graphiti` |
| 客户端与提示路由 | 统一 LLM、嵌入、重排器；按提示名选模型与 schema | 提示名 + 上下文 → 结构化响应 | 运行时配置；无图状态 | `graphiti_types.py` 的 `GraphitiClients`，`llm_client/llm_runtime.py` |
| 抽取与消歧 | 实体/关系抽取、候选召回、去重、矛盾判定 | episode → 节点、边、`uuid_map` | 候选列表与映射为临时状态 | `utils/maintenance/node_operations.py`、`edge_operations.py`、`dedup_helpers.py` |
| 领域模型 | 定义 episode、entity、community、saga 与各类边 | Python 对象 ↔ 数据库记录 | 图数据库；`group_id` 分区 | `nodes.py`、`edges.py` |
| 检索与重排 | 多通道召回、融合、过滤、重排 | 查询 + `SearchConfig` → `SearchResults` | 配置不可变；无持久状态 | `search/search.py`、`search_config.py`、`search_utils.py` |
| 驱动与操作 | 屏蔽后端方言、会话、事务与批量写入 | operations 调用 → 数据库结果 | 连接池、当前 database 名 | `driver/driver.py`、`driver/operations/*`、各后端驱动 |
| 摄取运行时 | 可选并发写入：排队、租约、顺序提交、恢复 | episode 单元 → 已提交变更集 | SQLite 或内存状态存储 | `ingestion/scheduler.py`、`phases.py`、`state_store.py` |
| 参考适配层 | 把核心库暴露为 MCP 工具与 REST 接口 | 协议请求 → 队列任务/查询结果 | 进程内队列；任务不持久化 | `mcp_server/`、`server/graph_service/` |

**边界为什么这样切。** 第一刀切在"证据"与"派生物"之间：episode 是不可变的原始输入，entity 和 fact 是可修正的抽取结果，二者分开才能既保留审计线索，又允许事实演化。第二刀切在"模型"与"存储"之间：抽取函数只返回对象，落库集中在一次事务里，避免模型失败时留下半张图。第三刀切在"核心"与"方言"之间：核心只表达"要存什么"，驱动表达"用哪种查询存"，这样新增后端不需要改抽取与检索。

这些边界不是抽象的整洁，而是直接对应故障模式：模型超时不会造成部分写入；重复实体不会因为并发搜索而互相覆盖；切换后端不会改变业务语义；按 `group_id` 的请求不会因为共享驱动被改写而写错库。

## 核心组件逐一拆解

### Graphiti 编排入口

如果没有这个入口，每个调用方都要自己决定：先抽实体还是先抽关系、什么时候生成摘要、哪些边要一起写入、检索配置怎么拼。任何一个顺序错误都会留下不一致的图。

```mermaid
classDiagram
    accTitle: Graphiti 编排入口持有的对象
    class Graphiti {
        +add_episode()
        +search()
        +build_communities()
    }
    class GraphitiClients {
        +driver
        +embedder
        +llm_runtime
    }
    class NodeNamespace
    class EdgeNamespace
    class ConcurrentIngestor
    class GraphDriver
    Graphiti *-- GraphitiClients
    Graphiti *-- NodeNamespace
    Graphiti *-- EdgeNamespace
    Graphiti o-- ConcurrentIngestor
    GraphitiClients o-- GraphDriver
```

`graphiti_core/graphiti.py` 中的 `Graphiti.__init__` 只做组装，不打开数据库连接：

```python
# graphiti_core/graphiti.py:333-370（节选，省略 tracer 与并发配置赋值）
self.driver = graph_driver
self.store_raw_episode_content = store_raw_episode_content
self.max_coroutines = max_coroutines
self.llm_runtime = llm_runtime if llm_runtime is not None else _default_llm_runtime()

if embedder:
    self.embedder = embedder
else:
    self.embedder = OpenAIEmbedder()

self.clients = GraphitiClients(
    driver=self.driver,
    embedder=self.embedder,
    cross_encoder=self.cross_encoder,
    tracer=self.tracer,
    llm_runtime=self.llm_runtime,
    max_coroutines=self.max_coroutines,
)

# 命名空间是面向调用方的 CRUD 门面，底层仍走 driver.operations
self.nodes = NodeNamespace(self.driver, self.embedder)
self.edges = EdgeNamespace(self.driver, self.embedder)
```

这段代码保障了两个不变量：`Graphiti` 不在构造阶段验证数据库可用性，因此初始化是廉价的；所有下游组件共享同一个 `GraphitiClients` 束，避免各处自行创建模型客户端导致配置漂移。

自己实现一个简化版时，先定义 `Graphiti` 的三个入口：`add_episode`、`search`、`build_communities`。内部只保留四个协作者：驱动、嵌入器、LLM 运行时、重排器。不要把数据库查询写进编排类——它是顺序的持有者，不是方言的实现者。

代价是编排类会变长：当前 `graphiti.py` 超过 2400 行，包含串行、批量、并发三条写入路径。收益是调用顺序集中可见，读者可以从一个文件追踪完整生命周期。

### 客户端与提示路由

Graphiti 有二十多个提示名，分别用于实体抽取、属性补全、关系抽取、去重、时间戳抽取、社区摘要。如果每个调用点自己选模型、自己拼 schema，任何一次模型切换都会变成全局搜索。

```mermaid
flowchart TD
    accTitle: 提示名如何路由到模型与提示构建器
    A([prompt_name]):::entry --> B{精确路由}
    B -->|命中| E[选定模型]
    B -->|未命中| C{按组路由}
    C -->|命中| E
    C -->|未命中| D[默认模型]
    D --> E
    E --> F[解析响应模型]:::core
    F --> G[构建消息并调用]:::external
```

`graphiti_core/llm_client/llm_runtime.py` 中的 `LLMRuntime.complete` 是唯一出口：

```python
# graphiti_core/llm_client/llm_runtime.py:167-191
async def complete(
    self,
    prompt_name: PromptName,
    context: dict[str, Any],
    *,
    response_model: type[BaseModel] | None = None,
    attribute_extraction: bool = False,
    max_tokens: int | None = None,
    model_size: ModelSize = ModelSize.medium,
) -> dict[str, Any]:
    resolved_schema = resolve_response_model(prompt_name, response_model)
    model = self.resolve_model(prompt_name)
    builder = self.resolve_builder(prompt_name, model)
    messages = builder(context).as_messages()
    effective_max_tokens = max_tokens if max_tokens is not None else model.max_tokens

    return await model.transport.client.generate_response(
        messages,
        response_model=resolved_schema,
        max_tokens=effective_max_tokens,
        model_size=model_size,
        prompt_name=prompt_name,
        attribute_extraction=attribute_extraction,
        model=model.id,
    )
```

路由顺序是"精确提示名 → 提示组名 → 默认模型"。例如可以为 `extract_edges.extract_timestamps` 单独指定小模型，而让 `dedupe_edges.resolve_edge` 走更强的模型。`resolve_builder` 还允许模型级覆盖和全局提示覆盖，但响应 schema 来自内置注册表，调用方不能随意替换——这是为了防止自定义 schema 破坏下游解析。

简化实现不需要这么灵活：一个 `dict[prompt_name, PromptSpec]`，每项包含 builder、response model 和默认模型，再加一个 `.get(name, default)` 就够。等出现"同一提示需要按租户选不同模型"时，再引入路由表。

代价是间接层多：读代码时要同时看提示名、路由表和 builder 才能确定实际请求。收益是模型选择、token 统计和提示覆盖集中在一处，不会散落在维护模块里。

### 抽取与消歧

如果只有 LLM 抽取，没有消歧与失效，图会迅速退化成"每次对话都长出一批新实体"的日志。Graphiti 在这一层把模型输出收敛成稳定的图结构。

```mermaid
flowchart TD
    accTitle: 一个 episode 的抽取与解析顺序
    A([EpisodicNode]):::entry --> B[抽取实体]:::core
    B --> C[实体分类与属性]:::core
    C --> D[候选检索与消歧]:::core
    D --> E[抽取关系]:::core
    E --> F[关系消歧与失效]:::core
    F --> G[生成节点摘要]:::core
    G --> H[(单事务写入)]:::store
```

`graphiti_core/graphiti.py` 的 `add_episode` 串行分支把顺序写死：

```python
# graphiti_core/graphiti.py:1557-1648（节选，参数与错误处理省略）
extracted_nodes, node_episode_index_map = await extract_nodes(
    clients, episode, previous_episodes, entity_types,
    excluded_entity_types, custom_extraction_instructions,
)
await classify_entity_subtypes(clients, extracted_nodes, [episode], ...)

nodes, uuid_map, _ = await resolve_extracted_nodes(
    clients, extracted_nodes, episode, previous_episodes, entity_types,
    identity_properties=identity_properties,
)

(resolved_edges, invalidated_edges, new_edges) = await self._extract_and_resolve_edges(
    episode, extracted_nodes, previous_episodes,
    edge_type_map or edge_type_map_default, group_id, edge_types,
    nodes, uuid_map, clients=clients,
)
entity_edges = resolved_edges + invalidated_edges

hydrated_nodes = await extract_attributes_from_nodes(
    clients, nodes, episode, previous_episodes, entity_types, edges=new_edges,
)
episodic_edges, episode = await self._process_episode_data(
    episode, hydrated_nodes, entity_edges, now, group_id, ..., clients=clients,
)
```

这里最关键的不是调用数量，而是 **UUID 稳定后再解析边**。`resolve_extracted_nodes` 返回 `uuid_map`，把抽取阶段的临时 UUID 映射到复用的已有节点；`_extract_and_resolve_edges` 先用 `resolve_edge_pointers` 改写边的端点，再去查候选。边解析还能"物化"端点：当关系抽取提到一个没被实体抽取覆盖的名字时，`_merge_materialized_endpoint_nodes` 只把新增端点送去消歧，并保留已有的 `uuid_map` 重映射，避免把重复实体又插回图中。

摘要生成使用 `new_edges` 而不是全部边，避免把图中已有事实重复写进节点摘要。这是一个小但重要的边界：摘要描述的是"本次新增信息"，不是整张图的复述。

自己实现时，先定义最小的四个接口：`extract_nodes(episode) -> nodes`、`resolve_nodes(nodes) -> nodes + uuid_map`、`extract_edges(episode, nodes) -> edges`、`resolve_edges(edges, uuid_map) -> resolved + invalidated`。最小行为是"每条边只引用已解析的节点 UUID"，验证用例可以是一条提到新别名和旧实体的消息，确认只新增一个节点、边指向复用节点。

代价是一次写入可能触发多轮模型调用：实体抽取、子类型分类、实体消歧、关系抽取、关系判定、属性/摘要。收益是图结构稳定，后续检索不会被重复实体污染。

### 领域模型

没有明确的领域模型，抽取结果就只是临时字典，既无法表达"事实的有效期"，也无法表达"这条边来自哪个 episode"。

```mermaid
erDiagram
    accTitle: 时序图的核心实体关系
    EPISODE ||--o{ EPISODIC_EDGE : mentions
    EPISODE ||--o{ ENTITY_EDGE : produces
    ENTITY ||--o{ EPISODIC_EDGE : referenced_by
    ENTITY ||--o{ ENTITY_EDGE : source
    ENTITY ||--o{ ENTITY_EDGE : target
    COMMUNITY ||--o{ ENTITY : groups
    SAGA ||--o{ EPISODE : contains

    EPISODE {
        string uuid PK
        string group_id
        string content
        datetime valid_at
    }
    ENTITY {
        string uuid PK
        string name
        string summary
    }
    ENTITY_EDGE {
        string uuid PK
        string fact
        datetime valid_at
        datetime invalid_at
        datetime expired_at
    }
    COMMUNITY {
        string uuid PK
        string name
        string summary
    }
    SAGA {
        string uuid PK
        string name
        string summary
    }
```

`graphiti_core/edges.py` 中的 `EntityEdge` 把时间语义写进字段：

```python
# graphiti_core/edges.py:76-107（节选，省略 Field 描述）
class EntityEdge(Edge):
    name: str
    fact: str
    fact_embedding: list[float] | None = None
    episodes: list[str] = []
    expired_at: datetime | None = None      # 系统何时标记失效
    valid_at: datetime | None = None        # 事实何时开始为真
    invalid_at: datetime | None = None      # 事实何时不再为真
    reference_time: datetime | None = None  # 产生该边的 episode 参考时间
    attributes: dict[str, Any] = {}
```

四个时间字段对应两条时间轴：

| 字段 | 时间轴 | 含义 | 谁写入 |
| --- | --- | --- | --- |
| `valid_at` | 世界时间 | 事实开始为真的时间 | 抽取提示或时间戳补全 |
| `invalid_at` | 世界时间 | 事实不再为真的时间 | 新事实触发失效 |
| `created_at` | 系统时间 | 记录写入图的时间 | 写入路径 |
| `expired_at` | 系统时间 | 系统何时知道它失效 | 失效逻辑 |

`EpisodicNode` 保存原始内容、来源类型、来源描述与 `valid_at`；`EntityNode` 保存名称、名称嵌入、摘要和自定义属性；`CommunityNode` 保存社区名称、摘要和嵌入；`SagaNode` 只是可选的叙事分组。`EntityEdge.episodes` 是事实到证据的反向索引，`EpisodicEdge` 是 episode 到实体的正向索引，二者共同支撑溯源。

简化实现可以先只做三张表：`episodes`、`entities`、`facts`。`facts` 至少需要 `source_uuid`、`target_uuid`、`fact`、`valid_at`、`invalid_at`、`expired_at` 和 `episode_uuid`。如果暂时不做社区，`CommunityNode` 可以完全省略，但不要把 `episode` 省略——没有它，后续无法解释任何事实的来源。

代价是对象模型与数据库记录之间需要转换：`get_entity_edge_from_record` 之类的函数负责把记录还原成 Pydantic 对象，属性字段还要避免覆盖保留字段。收益是业务代码只面对类型化对象，时间与来源语义不会被散落的字典键掩盖。

### 检索与重排

如果只做余弦相似度，系统会漏掉精确名称、缩写和时间词；如果只做图遍历，又会把语义上相关但结构上很远的节点排除在外。Graphiti 用配置把多个通道组合起来。

```mermaid
classDiagram
    accTitle: 检索配置的组合结构
    class SearchConfig {
        +limit
        +reranker_min_score
    }
    class _LayerSearchConfig {
        +search_methods
        +reranker
    }
    class EdgeSearchConfig
    class NodeSearchConfig
    class EpisodeSearchConfig
    class CommunitySearchConfig
    _LayerSearchConfig <|-- EdgeSearchConfig
    _LayerSearchConfig <|-- NodeSearchConfig
    _LayerSearchConfig <|-- EpisodeSearchConfig
    _LayerSearchConfig <|-- CommunitySearchConfig
    SearchConfig *-- EdgeSearchConfig
    SearchConfig *-- NodeSearchConfig
    SearchConfig *-- EpisodeSearchConfig
    SearchConfig *-- CommunitySearchConfig
```

`graphiti_core/search/search_config.py` 的 `build_search_config` 决定默认通道：

```python
# graphiti_core/search/search_config.py:244-257
if search_methods is None:
    for scope in selected_scopes:
        methods = [
            method
            for method in (SearchMethod.bm25, SearchMethod.cosine_similarity)
            if method in _SCOPE_SEARCH_SUPPORT[scope].methods
        ]
        if (
            scope in (SearchScope.edges, SearchScope.nodes)
            and bfs_origin_node_uuids
            and SearchMethod.bfs in _SCOPE_SEARCH_SUPPORT[scope].methods
        ):
            methods.append(SearchMethod.bfs)
        methods_by_scope[scope] = methods
```

默认是 BM25 + 余弦；只有调用方提供 BFS 起点时，edges 和 nodes 才追加图遍历。每个 scope 的支持范围在 `_SCOPE_SEARCH_SUPPORT` 中硬编码：episode 只支持全文检索，community 不支持 BFS 和节点距离重排。配置在构造时就校验，非法组合直接报错，而不是到查询时才失败。

`Graphiti.search` 把四个 scope 并行执行，每个 scope 都收到完整的 `group_ids` 列表和同一个 `limit`。核心路径没有"按 group 循环"；多 group 的物理分片只发生在 FalkorDB，由 `handle_multiple_group_ids` 装饰器 fan-out 后合并 `SearchResults`。这意味着在 Neo4j 上，跨 group 是一次带 `group_id IN` 谓词的查询；在 FalkorDB 上，是多次图查询的拼接。

简化实现可以先定义一个 `SearchRequest`：query、group_ids、scope、limit、filters；再定义 `SearchChannel` 协议，每个通道返回 `list[uuid]`；最后用一个融合函数把多个列表合并。最小行为是"每个通道独立失败不影响其他通道"，验证用例可以是一个只命中精确名称、但余弦分数很低的查询。

代价是多次数据库往返和更高的实现复杂度；收益是召回覆盖面更广，而且默认路径不依赖 LLM。对于小规模图，直接做一次余弦检索加一次全文检索通常就够，BFS 可以等出现"跨文档关联"需求时再加。

### 驱动与操作

如果核心直接写 Cypher，换后端就意味着重写抽取、检索、社区和写入路径。Graphiti 把方言收进驱动层，核心只调用 operations。

```mermaid
classDiagram
    accTitle: 驱动抽象与后端实现
    class QueryExecutor {
        <<interface>>
        +execute_query()
    }
    class GraphDriver {
        <<abstract>>
        +session()
        +execute_write()
        +clone()
    }
    class Neo4jDriver
    class FalkorDriver
    class NeptuneDriver
    class RelateDriver
    QueryExecutor <|-- GraphDriver
    GraphDriver <|-- Neo4jDriver
    GraphDriver <|-- FalkorDriver
    GraphDriver <|-- NeptuneDriver
    GraphDriver <|-- RelateDriver
```

`graphiti_core/driver/driver.py` 的 `execute_write` 定义了统一的写入外壳：

```python
# graphiti_core/driver/driver.py:90-111（节选）
async def execute_write(self, func, /, *args, timeout: float | None = None, **kwargs):
    session = self.session()
    try:
        if timeout is None:
            return await session.execute_write(func, *args, **kwargs)
        return await asyncio.wait_for(session.execute_write(func, *args, **kwargs), timeout)
    finally:
        await session.close()

def clone(self, database: str) -> GraphDriver:
    """Clone the driver with a different database or graph name."""
    return self
```

基类的 `clone` 返回自身，只有 FalkorDB 覆写它，把 `group_id` 映射成独立图。Neo4j 不覆写，所以 `_resolve_request_scope` 虽然为不同 group 生成了新的 `GraphitiClients` 外壳，物理上仍连同一个数据库，隔离依赖每条查询的 `group_id` 谓词。这个差异很重要：不要因为看到 "clone" 就以为所有后端都是一 group 一库。

事务能力也不一致。`GraphDriver.transaction()` 的文档明确写着：Neo4j 与 Relate 在正常退出时提交、异常时回滚；FalkorDB 与 Neptune 立即执行查询，没有原生事务。`add_nodes_and_edges_bulk` 仍然把所有记录放进一个 `execute_write` 调用，但在无事务后端上，这个"一个会话"不等于"原子提交"。

简化实现不需要抽象出十一个 operations 属性。先定义三个方法：`execute_query`、`session`、`execute_write`；再把节点、边、检索的查询各自封装成函数。等出现第二个后端时，再按实体类型拆 operations。

代价是每个新后端都要实现一整组 operations，抽象层也会掩盖某些后端特性；收益是核心逻辑只表达意图，后端可以独立演进。

### 摄取运行时

默认串行写入已经能保证顺序，但当一次批量导入有成千上万个 episode 时，逐个等待模型调用会非常慢。直接并发又会破坏"同一 group 内后写覆盖先写"的语义。Graphiti 的并发摄取就是在这两者之间加一层显式状态机。

```mermaid
flowchart TD
    accTitle: 并发摄取运行时的三个边界
    A([add_episode]):::entry --> B[ConcurrentIngestor]:::core
    B --> C[[admit 阶段]]:::async
    C --> D[(状态存储)]:::store
    B --> E[[analyze 阶段]]:::async
    E --> D
    B --> F[[commit 阶段]]:::async
    F --> D
    F --> G[(图数据库)]:::store
```

`graphiti_core/ingestion/state_store.py` 用字符串常量而不是 Enum 定义状态：

```python
# graphiti_core/ingestion/state_store.py:24-34
STATUS_ADMITTING = 'admitting'
STATUS_ADMITTED = 'admitted'
STATUS_ANALYZED = 'analyzed'
STATUS_APPLYING = 'applying'
STATUS_COMMITTED = 'committed'
STATUS_FAILED = 'failed'
STATUS_APPLY_FAILED = 'apply_failed'

# 终态释放提交位置；失败态可被重新 admit
TERMINAL_STATUSES = frozenset({STATUS_COMMITTED, STATUS_FAILED, STATUS_APPLY_FAILED})
FAILED_STATUSES = frozenset({STATUS_FAILED, STATUS_APPLY_FAILED})
```

`ConcurrentIngestor` 为每个 `group_id` 维护一个窗口信号量和一个状态存储：`admit` 阶段分配序号并写入 episode 节点，`analyze` 阶段产出变更集，`commit` 阶段按序号提交。窗口是"同一进程内同一 group 同时运行的单元数"，不是全局并发上限；状态存储可以是 SQLite（同一主机多进程）或内存（单进程）。

为什么不能只用一个 `asyncio.Queue`？因为队列只能保证"开始顺序"，不能保证"提交顺序"：先开始的分析可能后完成，后开始的分析可能先写入。并发摄取把"分析完成"和"提交生效"拆成两个阶段，用 `watermark` 和 `seq` 把提交串行化，才让并发分析不破坏事实的先后关系。

简化实现可以先做一个 `ingest_unit` 表：`group_id`、`seq`、`status`、`payload`、`fence`、`deadline`；再加一个"取提交权"的函数，只允许水位线与当前序号之间没有未完成单元时提交。最小行为是"同一 group 内按 seq 提交"，验证用例可以让两个单元并行分析、故意让后一个先完成，确认它必须等待前一个提交。

代价是复杂度显著上升：需要租约、心跳、过期回收和恢复；收益是批量导入可以并行调用模型，同时保持提交语义。对大多数应用，默认串行加外部队列已经足够，不需要开启这一层。

### 参考适配层

核心库是 Python 包，但真实调用方可能通过 MCP 工具或 HTTP 接口接入。协议层不能在 `add_episode` 上阻塞几分钟，否则客户端会超时。

```mermaid
flowchart TD
    accTitle: 两个参考适配层如何进入核心库
    A([MCP 客户端]):::entry --> B[MCP 工具]:::external
    B --> C[(group 队列)]:::store
    C --> D[[队列 Worker]]:::async
    D --> E[Graphiti]:::core
    F([REST 客户端]):::entry --> G[FastAPI 路由]:::external
    G --> H[(进程内队列)]:::store
    H --> E
```

`mcp_server/src/graphiti_mcp_server.py` 的 `add_memory` 只负责校验与入队：

```python
# mcp_server/src/graphiti_mcp_server.py:480-500（节选，省略部分可选参数）
await queue_service.add_episode(
    group_id=group_id,
    name=name,
    content=episode_body,
    source_description=source_description,
    episode_type=episode_type,
    entity_types=graphiti_service.entity_types,
    uuid=uuid or None,
    reference_time=parsed_reference_time,
    edge_types=graphiti_service.edge_types,
    edge_type_map=graphiti_service.edge_type_map,
)

return SuccessResponse(
    message=f"Episode '{name}' queued for processing in group '{group_id}'"
)
```

写入没有在工具调用内发生；返回值也不包含 episode UUID 或任务 ID。真正的 `graphiti_client.add_episode` 在队列 worker 里执行。MCP 服务为每个 `group_id` 创建一个 FIFO 队列和一个长驻 worker，因此同组顺序执行、不同组可以并行。队列是进程内的 `asyncio.Queue`，没有持久化，进程重启会丢失未执行任务；暂时性错误最多重试 3 次，非暂时性错误记录日志后丢弃，不会让队列停摆。

REST 参考服务走另一条路：`/messages` 把消息放进一个全局 `AsyncWorker`，请求立即返回；worker 在处理时为每条消息创建并关闭一个 `Graphiti` 客户端。与 MCP 的按组队列不同，这个单一队列没有按 `group_id` 分区，跨组消息按到达顺序串行处理。

两个适配层都明确没有认证、授权和提示注入防护，README 也说明它们不是生产部署。这不是实现遗漏，而是参考代码的边界；生产化必须在外层加身份、租户隔离、幂等键和持久队列。

## 核心运行链路

### 链路一：初始化与索引构建

这条链路回答：一个 `Graphiti` 实例从构造到可写入，中间发生了什么。

```mermaid
sequenceDiagram
    accTitle: Graphiti 初始化与索引构建
    participant U as 调用方
    participant DR as Neo4jDriver
    participant G as Graphiti
    participant DB as Neo4j

    U->>DR: 构造驱动
    DR->>DB: 建立连接池
    DR->>DR: 调度索引构建任务
    U->>G: 传入驱动与运行时
    G->>G: 组装 clients 与命名空间
    opt 需要显式建索引
        U->>G: build_indices_and_constraints
        G->>DR: 转交 graph_ops
        DR->>DB: 创建索引与约束
    end
    DB-->>U: 就绪
```

`graphiti_core/driver/neo4j_driver.py` 的构造函数在事件循环存在时直接调度索引任务：

```python
# graphiti_core/driver/neo4j_driver.py:68-93（节选）
self.client = AsyncGraphDatabase.driver(
    uri=uri,
    auth=(user or '', password or ''),
)
self._database = database

# ... 此处初始化各 operations ...

self._init_task: asyncio.Task | None = None
try:
    loop = asyncio.get_running_loop()
    self._init_task = loop.create_task(self.build_indices_and_constraints())
except RuntimeError:
    pass
```

这里有一个值得注意的启动边界：任务被调度，但在 `add_episode` 之前并没有被等待；只有 `close` 会取消或回收它。因此"构造完成后立刻写入"可能发生在索引尚未建好时。显式 `await graphiti.build_indices_and_constraints()` 可以消除这个竞态——这是从代码结构推断出的实践建议，材料没有把该竞态列为已知问题。

另一个容易误读的点是：`Graphiti.__init__` 不打开连接，但 `Neo4jDriver.__init__` 会创建连接池。所以"构造函数不连接数据库"指的是编排层不做可用性验证，不是驱动层没有网络资源。

### 链路二：一次串行写入

这条链路回答：一条 episode 如何变成图中的节点、边和失效记录。

```mermaid
sequenceDiagram
    accTitle: 串行 add_episode 的组件协作
    participant G as Graphiti
    participant N as 节点处理
    participant E as 关系处理
    participant L as 模型运行时
    participant D as 图数据库

    G->>D: 读取前序 episode
    G->>N: 抽取并消歧实体
    N->>L: 实体抽取与判定
    L-->>N: 结构化实体
    G->>E: 抽取并消歧关系
    E->>L: 关系抽取与矛盾判定
    L-->>E: 重复与矛盾索引
    G->>L: 生成节点摘要
    G->>D: 单事务写入
    D-->>G: 返回结果
```

`_process_episode_data` 把 episode、episodic edges、entity nodes、entity edges 一起交给批量写入：

```python
# graphiti_core/graphiti.py:968-981
episodic_edges = build_episodic_edges(nodes, episode_uuids, now, node_episode_index_map)
for ep in episodes:
    ep.entity_edges = [edge.uuid for edge in entity_edges]
    if not self.store_raw_episode_content:
        ep.content = ''

await add_nodes_and_edges_bulk(
    driver,
    episodes,
    episodic_edges,
    nodes,
    entity_edges,
    clients.embedder,
)
```

`add_nodes_and_edges_bulk` 进一步把整个批次包进一次 `execute_write`：

```python
# graphiti_core/utils/bulk_utils.py:138-147
await driver.execute_write(
    add_nodes_and_edges_bulk_tx,
    episodic_nodes,
    episodic_edges,
    entity_nodes,
    entity_edges,
    embedder,
    timeout=write_timeout,
    driver=driver,
)
```

这一层保障的不变量是：**同一 episode 的原始记录、实体、关系和失效边要么一起提交，要么一起不提交**（在支持事务的后端上）。注意 `entity_edges = resolved_edges + invalidated_edges`：失效的旧边也会被重新写入，因为它的 `invalid_at` 与 `expired_at` 已经被修改。如果只写新边，历史失效信息就丢了。

`store_raw_episode_content=False` 时，写入前会把 `content` 置空，但抽取阶段已经用过原文。这是一个隐私/存储取舍：保留派生事实，不保留原文；代价是无法再从 episode 原文重新抽取。

### 链路三：并发提交与恢复

这条链路回答：开启并发摄取后，多个单元如何在不破坏顺序的前提下提交。

```mermaid
sequenceDiagram
    accTitle: 并发摄取的提交与恢复
    participant W as 工作单元
    participant S as 状态存储
    participant D as 图数据库
    participant G as Graphiti

    W->>S: 请求提交权
    alt 更早单元未完成
        S-->>W: 等待
    else 获得栅栏
        S-->>W: 提交令牌
        W->>G: 回放或重算变更集
        G->>D: 写入节点与边
        W->>S: 标记提交完成
    end
    Note over W,S: 崩溃后由栅栏恢复
```

`graphiti_core/ingestion/sqlite_state_store.py` 的 `begin_commit` 是顺序与恢复的核心：

```python
# graphiti_core/ingestion/sqlite_state_store.py:353-383（节选）
now = self._clock()
earlier_units = conn.execute(
    'SELECT * FROM graphiti_ingest_unit '
    f'WHERE group_id = ? AND seq > ? AND seq < ? AND status NOT IN ({_TERMINAL_SQL}) '
    'ORDER BY seq',
    (group_id, group['watermark'], seq),
).fetchall()
for earlier in earlier_units:
    if earlier['deadline'] > now:
        return CommitWait()
    if earlier['status'] == STATUS_APPLYING and earlier['payload'] is not None:
        fence = earlier['fence'] + 1
        self._update_unit(conn, group_id, earlier['seq'], fence=fence, deadline=now + ttl)
        return CommitRecover(seq=earlier['seq'], fence=fence, final_payload=bytes(earlier['payload']))
    self._fail_unit(conn, group_id, earlier['seq'], REASON_EXPIRED, keep_payload=False)

if unit['status'] == STATUS_APPLYING and unit['deadline'] > now:
    return CommitWait()
fence = unit['fence'] + 1
self._update_unit(conn, group_id, seq, fence=fence, deadline=now + ttl)
```

这段逻辑有三层保护。第一，水位线与当前序号之间的非终态单元如果还没过期，当前单元必须等待，保证提交按 `seq` 串行。第二，如果更早的单元处于 `applying` 且已经保存了最终变更集，当前工作单元会"代打"：递增它的 fence，拿到 payload，替它完成写入。第三，如果更早的单元租约过期且没有可回放的 payload，就标记为失败并释放位置，避免一个死单元永久阻塞队列。

fence 是防旧尝试的栅栏：每次拿到提交权都会递增，心跳、保存、结束都要校验。一个已经失去租约的旧协程即使恢复执行，也会因为 fence 不匹配而收到 `StaleCommitError`，不能继续写。

`graphiti_core/ingestion/phases.py` 的 `_apply_with_retries` 明确说明重试不调用模型：

```python
# graphiti_core/ingestion/phases.py:1432-1459（节选）
"""Apply the same final change set until one attempt succeeds. No model call is made."""
changed: dict[str, EntityEdge] = {}
last_error: Exception | None = None
for attempt in range(1, max_attempts + 1):
    report['apply.attempts'] = attempt
    try:
        result = await apply_change_set(
            clients, final, write_budget=write_budget, reader=reader, check_turn=check_turn
        )
    except (UnitExpiredError, StaleCommitError):
        raise
    except Exception as error:
        last_error = error
        logger.warning(...)
        continue
    changed.update({edge.uuid: edge for edge in result.changed_edges})
    return list(changed.values())
raise last_error
```

这证明系统是 **at-least-once**，不是 exactly-once：一次尝试可能已经写入了部分变更，然后抛错重试；最终失败时日志明确写着"变更集的一部分可能已经在图中"。它通过"同一份最终变更集"和"边级幂等合并"来降低重复影响，但没有分布式事务或全局去重。需要强一致导入时，调用方应自己提供幂等键并做补偿。

### 链路四：MCP 写入的入队与异步执行

这条链路回答：协议层如何在秒级响应与分钟级图写入之间折中。

```mermaid
sequenceDiagram
    accTitle: MCP 写入的入队与异步执行
    participant C as MCP 客户端
    participant T as add_memory 工具
    participant Q as group 队列
    participant W as Worker
    participant G as Graphiti

    C->>T: 提交 episode
    T->>T: 校验时间与来源
    T->>Q: 入队处理函数
    T-->>C: 已排队
    Q->>W: 取出任务
    W->>G: add_episode
    alt 成功
        G-->>W: 写入完成
    else 暂时失败
        W->>W: 退避重试
    end
```

`mcp_server/src/services/queue_service.py` 的 worker 循环很短：

```python
# mcp_server/src/services/queue_service.py:108-144（节选）
while True:
    process_func = await self._episode_queues[group_id].get()
    try:
        retries = 0
        while True:
            try:
                await process_func()
            except Exception as e:
                if _is_transient_error(e) and retries < self.max_retries:
                    delay = min(self.retry_base_delay * 3**retries, self.retry_max_delay)
                    await asyncio.sleep(delay)
                    retries += 1
                    continue
                logger.error('Dropped queued episode ...')
            break
    finally:
        self._episode_queues[group_id].task_done()
```

这里的顺序保证来自"一个 group 一个 worker"：同一 `group_id` 的 `process_func` 严格 FIFO，不同 group 各自并行。代价是队列完全在进程内：没有持久化、没有跨副本协调、没有关闭时排空；进程崩溃后，已入队但未执行的任务不会恢复。对参考实现这是可接受的，对生产环境则需要外部队列或数据库任务表。

返回值是"已排队"而不是"已写入"，也没有任务 ID。调用方若需要确认完成，只能查询图中是否出现对应 episode，或在外层补一个任务状态接口；材料没有提供后者。

## 关键机制与设计取舍

### 机制：双时态事实失效

读图目标：看清一条事实在什么条件下从"有效"变成"已失效"，以及系统时间与世界时间如何分开。

```mermaid
stateDiagram-v2
    accTitle: 事实边的双时态生命周期
    [*] --> 有效: 新事实写入
    [*] --> 历史事实: 自带失效时间
    有效 --> 有效: 属性更新
    有效 --> 已失效: 更新事实到达
    有效 --> 已失效: 更早事实到达
    历史事实 --> [*]
    已失效 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 有效 | 新事实写入，`invalid_at` 为空 | 可被"当前事实"查询命中 | 追加属性、生成摘要 |
| 历史事实 | 抽取结果自带 `invalid_at` | 写入时立刻补 `expired_at` | 仅作为历史记录查询 |
| 已失效 | 更新事实或更早事实触发 | `invalid_at` 记录世界时间，`expired_at` 记录系统时间 | 保留、回溯、按时间过滤 |

`graphiti_core/utils/maintenance/edge_operations.py` 的 `apply_temporal_invalidation` 处理两个方向：

```python
# graphiti_core/utils/maintenance/edge_operations.py:780-801（节选）
now = utc_now()

# 新边自带结束时间，说明它一进来就是历史事实
if resolved_edge.invalid_at and not resolved_edge.expired_at:
    resolved_edge.expired_at = now

# 候选边比新边更晚生效，说明新边已经被它取代
if resolved_edge.expired_at is None:
    invalidation_candidates.sort(key=lambda c: (c.valid_at is None, ensure_utc(c.valid_at)))
    for candidate in invalidation_candidates:
        candidate_valid_at_utc = ensure_utc(candidate.valid_at)
        resolved_edge_valid_at_utc = ensure_utc(resolved_edge.valid_at)
        if (
            candidate_valid_at_utc is not None
            and resolved_edge_valid_at_utc is not None
            and candidate_valid_at_utc > resolved_edge_valid_at_utc
        ):
            resolved_edge.invalid_at = candidate.valid_at
            resolved_edge.expired_at = now
            break

return resolve_edge_contradictions(resolved_edge, invalidation_candidates)
```

`resolve_edge_contradictions` 再做反向失效：如果候选边比新边更早生效，就把候选边的 `invalid_at` 设为新边的 `valid_at`，并补 `expired_at`。如果两条边的时间区间本来就不重叠，就跳过，避免误伤历史事实。

这套逻辑的关键不变量是：**失效只写结束时间，不删行；`invalid_at` 表示世界时间，`expired_at` 表示系统时间**。因此可以回答两类不同的问题："这条事实在 2025 年是否成立"与"我们在 2026 年才知道它失效"。

简化实现可以只保留三个字段：`valid_at`、`invalid_at`、`recorded_at`。写入新事实时，先查同一对端点的候选边；如果新事实更晚，就把旧边的 `invalid_at` 设为新边的 `valid_at`。验证用例可以是一条"职位变更"消息：旧职位边应保留，`invalid_at` 等于新消息的参考时间，而不是被删除。

代价是查询必须理解时间语义：默认检索不会自动过滤失效边，调用方要用 `SearchFilters` 的日期条件或后处理。收益是完整历史与可审计性；如果业务只关心当前状态，这个模型会增加存储和查询复杂度。

### 机制：实体消歧的四级判定

读图目标：看清一个抽取出的实体名，什么时候直接复用、什么时候交给 LLM。

```mermaid
flowchart TD
    accTitle: 实体消歧的四级判定
    A([抽取实体]):::entry --> B{身份属性命中}
    B -->|命中| G[复用已有节点]:::ok
    B -->|未命中| C{规范化同名}
    C -->|唯一| G
    C -->|多个| F[交给 LLM 判定]:::warn
    C -->|没有| D{高熵名称}
    D -->|否| F
    D -->|是| E{MinHash 相似}
    E -->|超过阈值| G
    E -->|低于阈值| F
```

`graphiti_core/utils/maintenance/dedup_helpers.py` 的常量定义了门槛：

```python
# graphiti_core/utils/maintenance/dedup_helpers.py:35-40
_NAME_ENTROPY_THRESHOLD = 1.5
_MIN_NAME_LENGTH = 6
_MIN_TOKEN_COUNT = 2
FUZZY_JACCARD_THRESHOLD = 0.9
_MINHASH_PERMUTATIONS = 32
_MINHASH_BAND_SIZE = 4
```

`_resolve_with_similarity` 先做精确匹配，再做模糊匹配：

```python
# graphiti_core/utils/maintenance/dedup_helpers.py:369-411（节选）
existing_matches = indexes.normalized_existing.get(normalized_exact, [])
if len(existing_matches) == 1:
    match = promote_resolved_node(node, existing_matches[0], entity_types)
    state.resolved_nodes[idx] = match
    state.uuid_map[node.uuid] = match.uuid
    continue
if len(existing_matches) > 1:
    state.unresolved_indices.append(idx)   # 同名多个，交给 LLM
    continue

if not has_high_entropy(normalized_fuzzy):
    state.unresolved_indices.append(idx)   # 短名/低熵，模糊匹配不可靠
    continue

shingles = cached_shingles(normalized_fuzzy)
signature = minhash_signature(shingles)
candidate_ids = set()
for band_index, band in enumerate(lsh_bands(signature)):
    candidate_ids.update(indexes.lsh_buckets.get((band_index, band), []))

# 对 LSH 候选算 Jaccard，取最高分
if best_candidate is not None and best_score >= FUZZY_JACCARD_THRESHOLD:
    ...
```

判定顺序是：**身份属性精确匹配 → 规范化同名唯一 → 高熵名称的 MinHash/LSH 模糊匹配 → LLM**。身份属性（例如订单号、邮箱）一旦命中就直接复用，不再看名称；同名有多个候选时不猜，交给 LLM；短名或低熵名称（例如 "AI"、"USA"）不做模糊匹配，避免把不同实体合并。

| 门槛 | 值 | 作用 |
| --- | --- | --- |
| 名称熵阈值 | 1.5 | 低于该值认为名称不够具体，跳过模糊匹配 |
| 最短名称长度 | 6 | 与词数条件配合，过滤短名 |
| 最少词数 | 2 | 名称长度不足时，至少要有两个词 |
| Jaccard 阈值 | 0.9 | 模糊匹配命中所需的最低相似度 |
| MinHash 排列数 | 32 | 生成签名 |
| LSH 带大小 | 4 | 分带索引，减少候选比较 |

`promote_resolved_node` 还处理了类型提升与属性合并：复用节点时，把抽取节点的新属性覆盖进去，但不让空值擦除已有属性；如果抽取节点带有更具体的类型标签，就把标签合并到复用节点。这是"消歧"与"富化"的结合，避免复用后丢失新信息。

简化实现可以只做"身份属性 + 精确同名"两级，模糊匹配用余弦相似度代替 MinHash。等名称噪声成为主要问题时，再引入 shingle 与 LSH；MinHash 的收益是候选生成快，代价是多一套参数与哈希实现。

代价是确定性规则可能误合并：Jaccard 0.9 仍然可能把同一公司的两个部门合并。收益是大量重复实体不需要 LLM 判定，成本和延迟都更低；真正模糊的情况才升级到模型。

### 机制：三路召回与 RRF 融合

读图目标：看清一次检索如何并行发出多个通道，以及候选如何被合并、截断和重排。

```mermaid
sequenceDiagram
    accTitle: 混合检索的扇出与融合
    participant API as Graphiti
    participant S as 检索引擎
    participant D as 图数据库
    participant L as 嵌入模型
    participant R as 重排器

    API->>S: 传入查询与配置
    S->>L: 生成查询向量
    par 三路召回
        S->>D: BM25 全文检索
        S->>D: 余弦相似检索
        S->>D: 邻域遍历
    end
    D-->>S: 候选 UUID 列表
    S->>R: RRF 或 MMR 融合
    R-->>S: 排序与分数
    S-->>API: 各 scope 结果
```

`graphiti_core/search/search_utils.py` 的 RRF 实现很短，默认 `k=1`：

```python
# graphiti_core/search/search_utils.py:214-233（节选）
scores: dict[str, float] = defaultdict(float)
for result in results:
    for i, uuid in enumerate(result):
        scores[uuid] += 1 / (i + rank_const)

scored_uuids = list(scores.items())
scored_uuids.sort(reverse=True, key=lambda term: term[1])
sorted_uuids = [term[0] for term in scored_uuids]

return [uuid for uuid in sorted_uuids if scores[uuid] >= min_score], [
    scores[uuid] for uuid in sorted_uuids if scores[uuid] >= min_score
]
```

`graphiti_core/search/search.py` 的 `edge_search` 按配置组装通道，每个通道取 `2 * limit` 个候选：

```python
# graphiti_core/search/search.py:290-315（节选）
if SearchMethod.bm25 in config.search_methods:
    search_tasks.append(
        edge_fulltext_search(driver, query, search_filter, group_ids, 2 * limit)
    )
if SearchMethod.cosine_similarity in config.search_methods:
    search_tasks.append(
        edge_similarity_search(
            driver, query_vector, search_filter, group_ids, 2 * limit, config.sim_min_score
        )
    )
if SearchMethod.bfs in config.search_methods and bfs_origin_node_uuids is not None:
    search_tasks.append(
        edge_bfs_search(
            driver, bfs_origin_node_uuids, config.bfs_max_depth,
            search_filter, group_ids, 2 * limit,
        )
    )
```

默认 `k=1` 意味着第一名贡献 1.0，第二名贡献 0.5，第三名贡献 0.333。这个选择比常见的 `k=60` 更激进：它强烈奖励在各通道都排在前面的候选，但也会放大单个通道的排名波动。代码没有解释 `k=1` 的调参依据，材料未说明。

重排器不是装饰品，而是不同成本档位的选择：

| scope | 默认通道 | 可用重排器 | 说明 |
| --- | --- | --- | --- |
| edges | BM25 + 余弦 | RRF、MMR、节点距离、提及次数、cross-encoder | 可选 BFS，候选最多样 |
| nodes | BM25 + 余弦 | 同上 | 与 edges 类似，文本字段是名称/摘要 |
| episodes | 仅 BM25 | RRF、cross-encoder | 不做向量检索 |
| communities | BM25 + 余弦 | RRF、MMR、cross-encoder | 不支持 BFS 与节点距离 |

cross-encoder 不产生新候选：它先对已召回文本做 RRF 截断，再逐条打分。节点距离重排要求提供 `center_node_uuid`，否则配置阶段就报错。BFS 是 Cypher 变长路径（`*1..bfs_max_depth`，默认深度 3），不是 Python 侧逐层扩展；如果没有提供起点，就先用其他通道的结果做种子，再补一次 BFS。

过滤能力是不对称的：edge 支持类型、UUID、端点标签、端点 UUID 和四组日期；node 只支持标签；episode 与 community 在驱动层没有 filter 参数。这是当前实现的边界，不是文档遗漏。

简化实现可以先做"BM25 + 余弦 + RRF(k=1)"三件套，等出现"跨文档关联"需求再加 BFS。验证用例可以是一个精确名称查询：全文通道排第一、向量通道排第五，RRF 后仍应进入前三。代价是多个查询和候选合并；收益是比单通道更稳的召回，而且默认路径没有 LLM 调用。

### 机制：seq、watermark 与 fence

读图目标：看清并发摄取如何保证同组顺序，以及崩溃后如何避免旧协程继续写。

```mermaid
stateDiagram-v2
    accTitle: 并发摄取单元的状态流转
    [*] --> admitting: 领取序号
    admitting --> admitted: 写入片段
    admitted --> analyzed: 变更集就绪
    analyzed --> applying: 获得提交权
    applying --> committed: 写入成功
    applying --> apply_failed: 重试耗尽
    apply_failed --> applying: 回放变更集
    admitting --> failed: 租约过期
    admitted --> failed: 租约过期
    analyzed --> failed: 租约过期
    failed --> admitting: 重新入队
    committed --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| `admitting` | 分配 seq，占用 admit 租约 | 正在写 episode 节点 | 续租或等待过期 |
| `admitted` | episode 可见 | 等待分析 | 开始分析 |
| `analyzed` | 变更集已持久化 | 等待提交权 | 请求提交 |
| `applying` | 拿到 fence 与 payload | 正在写图；其他尝试需等待 | 续租、重试、回放 |
| `committed` | 写入完成 | 推进 watermark，释放位置 | 结束 |
| `failed` | 不可恢复失败或租约过期 | payload 清空，位置释放 | 用同一 unit 重新 admit |
| `apply_failed` | 重试耗尽但保留变更集 | 终态，但可供后续修正 | 人工或后续任务补偿 |

这张表的关键在于 `committed` 与 `apply_failed` 都是终态：前者释放位置并推进水位线，后者释放位置但保留 payload，让后续单元能读到"这部分可能已写入"的变更集。`failed` 则清空 payload，允许同一 `unit_id` 重新入队并拿到新 seq。

`begin_commit` 的恢复分支只处理"更早单元已经保存最终变更集、但还没写完"的情况。它把 fence 递增后把 payload 交给当前工作单元，让当前单元替它完成写入。这样即使原协程崩溃，提交也不会永久卡住。相反，如果更早单元还在 `admitting`/`admitted`/`analyzed` 且租约未过期，当前单元只能等待；如果租约过期，则把更早单元标记为失败，释放位置。

这里的设计取舍很明确：**顺序优先于吞吐**。同一 group 内，后序单元不能越过前序单元提交；不同 group 可以并行。代价是一个慢单元会阻塞同组后续单元，直到租约过期；收益是事实的写入顺序与 `seq` 一致，避免"后发生的分析先覆盖先发生的事实"。

简化实现可以先只做"按 seq 排序 + 单锁提交"，不做 fence 与恢复。等出现进程崩溃或长任务超时，再补租约和 payload 回放。最小验证用例是：让 seq=1 的单元在 `applying` 时崩溃，seq=2 的单元应能接管它的 payload 并完成提交，而不是永久等待。

## 实践建议与设计启示

### 最小接入

先安装核心包，创建一个驱动，再构造 `Graphiti`。当前版本的关键点是 `graph_driver` 必传，LLM 默认走 OpenAI。

```mermaid
flowchart LR
    accTitle: 最小接入步骤
    A([安装依赖]):::entry --> B[创建驱动]:::core
    B --> C[构造 Graphiti]:::core
    C --> D[建索引]:::core
    D --> E[写入 episode]:::ok
```

```bash
pip install graphiti-core
export OPENAI_API_KEY="sk-..."
```

```python
# 参考 examples/quickstart/quickstart_neo4j.py 与 README 的当前 API
import asyncio
from datetime import UTC, datetime

from graphiti_core import Graphiti
from graphiti_core.driver.neo4j_driver import Neo4jDriver

async def main():
    driver = Neo4jDriver("bolt://localhost:7687", "neo4j", "password")
    graphiti = Graphiti(graph_driver=driver)

    # 显式建索引，避免依赖驱动构造函数里的后台任务
    await graphiti.build_indices_and_constraints()

    await graphiti.add_episode(
        name="demo-1",
        episode_body="Kendra 在 2026 年 3 月加入 Acme，担任平台工程师。",
        source_description="手动导入",
        reference_time=datetime.now(UTC),
        group_id="demo",
    )
    await graphiti.close()

asyncio.run(main())
```

这段代码只覆盖最小路径：默认 OpenAI 运行时、默认嵌入器、默认重排器、Neo4j 驱动。生产环境至少还要补三件事：给 `group_id` 加租户边界、给写入加幂等键、给模型调用加超时与重试。

### 部署边界

Graphiti 是库，不是服务。部署时通常把它嵌进业务进程，图数据库单独运行；只有需要协议接入时，才额外部署 MCP 或 REST 参考服务。

```mermaid
flowchart TD
    accTitle: 自托管部署边界
    subgraph App[应用进程]
        A[业务服务]:::entry
        B[Graphiti 核心]:::core
    end
    subgraph Data[数据进程]
        C[(Neo4j)]:::store
        D[(FalkorDB)]:::store
    end
    E[LLM 提供方]:::external
    A --> B
    B --> C
    B --> D
    B --> E
```

仓库根目录的 `docker-compose.yml` 只部署 REST 参考服务与 Neo4j，端口绑定在 `127.0.0.1`：

```yaml
# docker-compose.yml:1-28（节选）
services:
  graph:
    build:
      context: .
    ports:
      - "127.0.0.1:8000:8000"
    depends_on:
      neo4j:
        condition: service_healthy
    environment:
      - OPENAI_API_KEY=${OPENAI_API_KEY}
      - NEO4J_URI=bolt://neo4j:${NEO4J_PORT:-7687}
      - NEO4J_USER=${NEO4J_USER:-neo4j}
      - NEO4J_PASSWORD=${NEO4J_PASSWORD:-password}
      - DB_BACKEND=neo4j
  neo4j:
    image: neo4j:5.26.2
    ports:
      - "127.0.0.1:7474:7474"
      - "127.0.0.1:${NEO4J_PORT:-7687}:${NEO4J_PORT:-7687}"
```

MCP 服务有自己的 compose 栈和镜像，不在根 compose 里；两套服务都只绑定本机地址。这个默认值很重要：参考服务没有认证，直接暴露到公网等于把整张图和 LLM 调用权交给任何调用方。

### 选型

选后端时，先看运维约束，再看事务与隔离语义。

```mermaid
flowchart TD
    accTitle: 图数据库后端的选择路径
    A([已有 Neo4j]):::entry -->|是| B[Neo4j 驱动]:::ok
    A -->|否| C{需要嵌入式}
    C -->|是| D[Relate 驱动]:::ok
    C -->|否| E{已有 Neptune}
    E -->|是| F[Neptune 驱动]:::ok
    E -->|否| G[FalkorDB 驱动]:::ok
```

| 条件 | 推荐后端 | 原因 | 代价 |
| --- | --- | --- | --- |
| 团队已用 Neo4j，需要成熟 Cypher 生态 | Neo4j | 文档与工具链最完整；全文/向量索引可用 | 需要独立服务；`group_id` 是逻辑隔离 |
| 想把图嵌进 Python 进程，减少运维 | Relate | 嵌入式，无独立服务 | 生态较新；跨进程共享需自行设计 |
| 已在 AWS，使用 Neptune | Neptune | 与 AWS 托管集成 | 依赖 OpenSearch 作为全文后端；事务能力有限 |
| 需要 Redis 风格运维，或希望一 group 一图 | FalkorDB | `clone` 可切到独立图，物理隔离更直接 | 无原生事务；多 group 检索在装饰器层 fan-out |

事务边界要单独确认：Neo4j 与 Relate 支持真正的事务提交/回滚；FalkorDB 与 Neptune 的查询立即执行。也就是说，同一段 `add_nodes_and_edges_bulk` 在不同后端上的原子性不同。需要强原子写入时，优先选支持事务的后端，或在应用层做补偿。

### 排障

排障时先区分"没写进去"、"写进去但检索不到"和"检索到了但结果不对"。

```mermaid
flowchart TD
    accTitle: 检索结果为空的排查顺序
    A([检索结果为空]):::warn --> B{group_id 正确}
    B -->|否| C[改用非空分组]:::ok
    B -->|是| D{索引已建}
    D -->|否| E[执行建索引]:::ok
    D -->|是| F{写入已提交}
    F -->|否| G[等待队列完成]:::warn
    F -->|是| H[检查过滤条件]:::ok
```

| 症状 | 先查 | 处理 |
| --- | --- | --- |
| 检索为空 | `group_id` 是否为空、索引是否建好、写入是否完成 | 使用非空 group；显式建索引；等待队列或查询 episode |
| 模型 429 / 写入慢 | `max_coroutines`、单次 episode 的模型调用数 | 降低并发；把轻量提示路由到小模型；批量导入改用并发摄取 |
| 实体重复 | 是否配置 `identity_properties`、名称是否低熵 | 给业务实体加唯一属性；检查消歧候选与 LLM 判定 |
| 旧事实仍在"当前"结果中 | 查询是否带时间过滤、失效是否执行 | 用 `valid_at` / `invalid_at` 过滤；检查关系抽取是否给出了矛盾候选 |
| 队列任务丢失 | 进程是否重启、是否使用 MCP 参考队列 | 生产环境换持久队列；入队前写业务侧任务表 |
| 切换后端后行为不同 | 事务、`clone`、全文索引实现 | 对照驱动差异；在目标后端跑写入/检索回归 |

索引缺失与 group 为空是最常见的两个"静默空结果"来源。`search` 的文档明确要求每个 group ID 非空，并说明 1.0 之前用空 group 写入的记录必须先迁移；全文查询在词数加 group 数超过 128 时会返回空串，调用方随即得到空列表。这些边界不会抛异常，只会表现为"没有结果"。

### 可迁移的设计原则

| 要点 | 结论 | 适用条件 / 代价 |
| --- | --- | --- |
| 原始证据与派生物分开 | episode 不可变，事实可失效 | 需要审计/回溯；代价是双份存储与清理策略 |
| 模型调用与事务分离 | 抽取只产出对象，落库集中一次 | 模型可能失败；代价是内存中暂存较大批次 |
| 确定性规则优先 | 身份、精确名称、MinHash 先判，LLM 兜底 | 名称噪声大时收益明显；代价是规则维护 |
| 失效而非删除 | 写结束时间，保留历史 | 需要时间查询；代价是查询必须理解有效期 |
| 后端方言下沉 | 核心不写 Cypher | 多后端时必要；代价是抽象层与 operations 数量 |
| 顺序单位显式化 | `group_id` 同时是隔离与排序单位 | 多租户/多会话；代价是跨组聚合要额外设计 |
| 并发可选、状态显式 | 默认串行，需要时开启状态机 | 批量导入；代价是租约、恢复与 at-least-once 语义 |

最值得迁移的不是某个具体实现，而是三个判断：

1. **把"事实何时为真"与"系统何时知道"分开**。只用一个 `updated_at` 无法区分回填、迟到数据和实时更新。
2. **把 LLM 的不确定性关在可验证的边界内**。抽取可以模糊，但 UUID 映射、事务边界、提交顺序必须是确定的。
3. **不要用队列的 FIFO 冒充提交顺序**。并发分析会乱序完成，必须有一个显式的提交栅栏。

### 已知限制

- **参考服务没有安全边界**：MCP 与 REST 都没有认证、授权和提示注入防护，README 明确要求不要暴露到不可信网络。
- **MCP 队列不持久**：进程内 `asyncio.Queue`，重启丢失未执行任务；非暂时性错误会丢弃任务，只留日志。
- **并发摄取不是 exactly-once**：失败重试可能留下部分变更，代码日志明确承认这一点；需要幂等键与补偿。
- **状态存储有部署范围**：SQLite 面向同一主机多进程，内存实现面向单进程；材料未说明分布式状态存储。
- **group 隔离因后端而异**：只有 FalkorDB 把 group 映射成独立图；Neo4j 依赖查询谓词，clone 返回自身。
- **社区需要重建**：`build_communities` 先删除目标 group 的现有社区再重建，并逐节点查询邻居构造投影；大图上这是明显的成本。
- **`max_coroutines` 不是全局上限**：它是每个 `semaphore_gather` 的上限，嵌套调用会叠加；搜索路径可能达到 scope 数乘该值。
- **检索过滤能力不对称**：episode 与 community 没有驱动层 filter，node 只支持标签过滤。

## 参考来源

### 相关高星 GitHub 仓库

- [microsoft/graphrag](https://github.com/microsoft/graphrag)：对照 GraphRAG 的静态文档摘要与社区摘要路线，理解 Graphiti 为什么把"增量更新"和"事实失效"作为核心差异。
- [FalkorDB/FalkorDB](https://github.com/FalkorDB/FalkorDB)：查看 Graphiti 的 FalkorDB 后端所依赖的图数据库实现，理解"一 group 一图"与无原生事务的边界。
- [modelcontextprotocol/modelcontextprotocol](https://github.com/modelcontextprotocol/modelcontextprotocol)：MCP 规范与文档仓库，用于核对 Graphiti 参考 MCP 服务所暴露的工具形态与协议背景。

### 相关深度文章与官方资料

- [Zep: A Temporal Knowledge Graph Architecture for Agent Memory](https://arxiv.org/abs/2501.13956)：论文给出三层子图、双时态时间戳、混合检索与 LongMemEval 结果，是理解 Graphiti 设计动机的原始材料。
- [Graphiti Overview](https://help.getzep.com/graphiti/getting-started/overview)：官方文档对 Context Graph、双时态、混合检索与后端支持的概括，可与源码对照阅读。
- [Neo4j Vector Indexes](https://neo4j.com/docs/cypher-manual/current/indexes/search-indexes/vector-indexes/)：解释 Graphiti 在 Neo4j 上使用的向量索引与混合检索基础，帮助理解 `sim_min_score` 与余弦通道的底层行为。
