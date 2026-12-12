---
slug: mem0-memory-source-architecture
title: Mem0 源码导读：抽取、融合检索与多存储边界
summary: 基于 mem0ai/mem0 2.2.1 的 Python OSS 源码，拆解 Memory 门面、ADD-only 抽取、混合检索评分、向量库/实体库/SQLite 历史三层存储，以及可复现的最小实现。
topics:
- open-source
tags:
- architecture
- runtime
- state-machine
- sdk
language: zh
status: published
access: free
published_at: 2026-12-12T18:40:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/mem0ai/mem0
  references:
  - https://deepwiki.com/mem0ai/mem0
  generated_at: 2026-12-12T18:51:51.830Z
---

Mem0 常被当作“给 LLM 加长期记忆的库”，但真正决定其行为的不是某个向量数据库，而是夹在消息与存储之间的那层策略：哪些内容值得记、如何避免重复、检索时信谁、跨三个存储写失败怎么办。本文以 `mem0ai/mem0` 2.2.1 的 Python OSS 代码为准，按真实调用链拆开这些策略，并给出可以照着实现的最小版本。

文中的“源码事实”都对应到文件与符号；“设计推断”是根据代码约束做出的解释，不等同于作者原意。平台托管服务端、TypeScript OSS SDK 的内部实现不在本次核对范围，涉及处会明确写“材料未说明”。

## 核心结论

- **Mem0 是记忆策略层，不是向量库封装。** `Memory` 负责作用域、抽取、去重、融合评分与跨存储编排；向量库只承担相似度检索，SQLite 只承担审计与消息窗口，实体库只承担链接加成。
- **默认写入是 ADD-only。** `add(infer=True)` 用一次 LLM 调用抽取事实，只产生 `ADD` 事件；更新与删除必须显式调用 `update()` / `delete()`。所谓“自动合并旧事实”并不是这条路径的行为。
- **检索是“稠密召回 + 关键词/实体重排”。** 候选集只来自向量检索的前 `max(top_k*4, 60)` 条；BM25 与实体链接只能给这些候选加分，不能把候选池外的记忆拉进来。
- **阈值在融合之前生效。** `threshold` 只筛语义分，语义分不够的记忆即使关键词完全命中也会被丢弃；融合后的分数还会按“当前启用的信号数”整体归一化，因此分数不是跨查询可比的校准值。
- **三存储最终一致，不是事务一致。** 向量写入、SQLite 历史、实体链接按顺序执行，失败处理各不相同；`reset()` 也是先清历史库再重建向量集合，没有跨存储回滚。
- **作用域是应用层不变量。** `user_id` / `agent_id` / `run_id` 至少提供一个，metadata 中的同名身份键会被剥离；隔离依赖每个适配器正确下推 filters，而不是数据库行级安全。
- **`AsyncMemory` 不是独立异步后端。** 它把同步的 LLM、Embedding、向量库调用包进 `asyncio.to_thread`，并用信号量限制实体并发；真实并发能力仍取决于底层客户端。

## 背景

多轮对话的上下文窗口有限，把所有历史塞进 prompt 既贵又慢。Mem0 论文把问题定义为“从持续对话中抽取、巩固、检索显著信息”，并报告了相对全上下文方案的延迟与 token 成本优势；本文不复核该基准，只关心工程上如何把这句话落成代码。

仓库同时提供多个表面：Python OSS 库、TypeScript OSS SDK、FastAPI self-hosted server、托管平台客户端与各类集成。它们共享概念，但不是同一条进程内调用链。本文的主线是 Python OSS：

| 坐标 | 取值 | 证据 |
| --- | --- | --- |
| 包版本 | `mem0ai` 2.2.1 | `pyproject.toml` |
| 响应载荷版本 | `v1.1` | `MemoryConfig.version` 默认值 |
| 默认向量库 | Qdrant | `VectorStoreConfig.provider` 默认值 |
| 默认 LLM / Embedder | OpenAI / OpenAI | `LlmConfig`、`EmbedderConfig` 默认值 |
| 默认历史库 | `~/.mem0/history.db` | `MemoryConfig.history_db_path` |

这些默认值只说明“不配置时选谁”，不代表默认模型；模型由各 provider 的 config 决定。self-hosted server 另有自己的默认值：`pgvector`、OpenAI、历史文件 `/app/history/history.db`，默认模型可由环境变量覆盖为 `gpt-5-mini` 与 `text-embedding-3-small`。

设计约束可以直接从代码结构读出来：

| 约束 | 代码体现 | 后果 |
| --- | --- | --- |
| 25 种向量库、18 种 LLM 提供方 | 工厂注册表 + 配置校验 | 适配层只能取能力交集，混合检索必须可选 |
| 多租户/多代理共享一套库 | 强制身份作用域、filters 下推 | 隔离正确性依赖适配器实现 |
| 写入要便宜 | 单次 LLM 抽取、批量 embedding、批量 insert | 抽取质量与去重强度被折中 |
| 读要低延迟 | 一路稠密召回，BM25/实体只重排 | 关键词精确命中可能进不了候选池 |
| 需要审计 | 独立 SQLite history | 向量库与历史库之间没有事务 |

## 深入分析

下面的阅读顺序是：先看组件边界与依赖方向，再逐组件对照源码，然后沿着初始化、写入、检索、删除四条链路看它们如何协作，最后抽出四个最值得迁移的机制。

## 系统全景

先看整体：入口只有两类，进程内调用与 REST 调用；核心是 `Memory` 门面，它把抽取/检索策略与三类存储隔开；LLM 与 Embedding 是外部依赖，不在进程内。

```mermaid
flowchart TD
    accTitle: Mem0 系统全景与依赖方向
    subgraph L1[入口]
        APP([应用或 REST]):::entry
    end
    subgraph L2[进程内]
        MEM[Memory 门面]:::core
        FAC[配置与工厂]:::core
        PIPE[抽取与检索]:::core
    end
    subgraph L3[持久化]
        VEC[(向量库)]:::store
        ENT[(实体库)]:::store
        HIS[(SQLite 历史)]:::store
    end
    LLM[LLM 与向量化]:::external

    APP --> MEM
    FAC -.->|构造| MEM
    MEM --> PIPE
    PIPE --> LLM
    MEM --> VEC
    MEM --> ENT
    MEM --> HIS
```

这张图里最值得注意的不是箭头数量，而是**依赖方向**：`Memory` 向下依赖抽象（`VectorStoreBase`、`BaseLlm`、`BaseEmbedder`），不依赖具体 provider；`PIPE` 只依赖 `Memory` 注入的实例；三类存储互不引用。这样做的直接收益是 provider 可替换、存储可分开扩容；代价是任何跨存储不变量都只能由 `Memory` 自己维护。

| 组件 | 职责 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- |
| 接入面 | 库调用、REST、平台 API 的适配 | 请求 → `Memory` 调用或 HTTP | server 配置与会话；client 无持久状态 | `server/main.py`、`mem0/client/main.py` |
| Memory 门面 | 校验、作用域、编排、结果整形 | 消息/查询 → `results` | 配置、provider 实例、懒加载实体库 | `mem0/memory/main.py` |
| 配置与工厂 | 校验 provider、延迟实例化 | config dict → LLM/Embedder/Store | 配置对象 | `mem0/configs/base.py`、`mem0/utils/factory.py` |
| 抽取管线 | 取上下文、调 LLM、去重、批量落库 | messages → 事实列表 | 无自有状态，写三存储 | `Memory._add_to_vector_store` |
| 检索与评分 | 召回、BM25、实体加成、排序 | query → Top-K | 无自有状态，读向量/实体库 | `Memory._search_vector_store`、`mem0/utils/scoring.py` |
| 向量适配层 | 统一 CRUD、分值语义、可选关键词检索 | 向量/payload → 相似结果 | 向量与 payload | `mem0/vector_stores/*` |
| 实体库 | 实体抽取、去重、记忆链接 | 文本 → 实体记录 | `linked_memory_ids` | `Memory.entity_store`、`mem0/utils/entity_extraction.py` |
| SQLite 历史 | 审计事件、最近消息窗口 | 事件/消息 → 历史行 | `history`、`messages` 两张表 | `mem0/memory/storage.py` |

职责划分的核心原则可以概括为三条，均为设计推断：

1. **按访问模式拆状态。** 相似度检索、审计查询、实体反查是三种访问模式，硬塞进一个库会让某一类查询变贵；拆开后每层可以独立选型。
2. **把可变策略留在门面。** 抽取提示词、融合权重、阈值、去重规则都集中在 `Memory`，存储适配器只做机械 CRUD，换库不改变记忆语义。
3. **把不可靠依赖包在边界内。** LLM、向量库、实体库都可能失败；门面决定哪些失败向上抛、哪些只告警，适配器不替上层做降级决策。

这也解释了为什么代码里会出现“门面很胖、适配器很薄”的形态：策略集中带来可解释性，但也让 `main.py` 接近 4000 行，并产生同步/异步两套几乎平行的实现。这是真实的维护成本，后文会反复看到。

## 核心组件逐一拆解

### 接入面：三种入口不是同一条链

**缺少它会怎样：** 业务代码会直接依赖 `Memory` 的构造细节，或者把托管平台客户端误当成 self-hosted server 的客户端，最终在路由、鉴权、配置三处同时踩坑。

读图目标：区分“库内调用”“自托管 REST”“托管 API”三条互不兼容的链路。

```mermaid
flowchart TD
    accTitle: 三种接入方式对应两条独立服务链
    DEV([业务代码]):::entry --> OSS[Memory 本地库]:::core
    DEV --> SRV[REST 服务端]:::core
    DEV --> CLI[平台客户端]:::core
    OSS --> STORE[(自选向量库)]:::store
    SRV --> STORE
    CLI --> API[api.mem0.ai]:::external
```

self-hosted server 的 `/memories` 直接在进程内调用 `Memory.add()`：

```python
# server/main.py · add_memory
@app.post("/memories", summary="Create memories")
def add_memory(memory_create: MemoryCreate, _auth=Depends(verify_auth)):
    if not any([memory_create.user_id, memory_create.agent_id, memory_create.run_id]):
        raise HTTPException(status_code=400, detail="At least one identifier (user_id, agent_id, run_id) is required.")
    params = {k: v for k, v in memory_create.model_dump().items() if v is not None and k != "messages"}
    try:
        response = get_memory_instance().add(
            messages=[m.model_dump() for m in memory_create.messages], **params
        )
        return JSONResponse(content=response)
    except (ValueError, Mem0ValidationError) as e:
        raise _client_error(e)
```

托管客户端则走完全不同的路径，初始化时先 `ping` 校验 key，`add` 发到 `/v3/memories/add/`：

```python
# mem0/client/main.py · MemoryClient.__init__ / add
self.host = host or "https://api.mem0.ai"
self.client = httpx.Client(
    base_url=self.host,
    headers=_client_headers(self.api_key, self.user_id),
    timeout=300,
)
# ...
response = self.client.post("/v3/memories/add/", json=payload)
response.raise_for_status()
return response.json()
```

两条链路的共同点只有“最终都落到某种 `Memory` 语义”；路由并不对齐。把 `MemoryClient(host=...)` 指向 self-hosted server，不会自动兼容 `/memories` 与 `/v3/memories/add/` 的差异，这是从两端路由直接得到的事实。

自己实现接入层时，先定义一个窄接口，而不是复制 `MemoryClient`：

```python
class MemoryBackend(Protocol):
    def add(self, messages, **scope) -> dict: ...
    def search(self, query: str, filters: dict, **opts) -> dict: ...
    def delete(self, memory_id: str) -> dict: ...
```

最小实现只需保证作用域参数被原样传递、错误类型可区分（400 与 5xx）。收益是三种部署可以共享业务代码；代价是要为每个后端维护契约测试，否则“看起来同构”的 API 会在分页、错误体和过滤语法上分叉。

### Memory 门面：薄编排与胖文件

**缺少它会怎样：** 每个调用方都要自己拼作用域、决定是否调用 LLM、处理去重和存储失败，策略会散落在业务代码里。

读图目标：看清门面只做校验与编排，真正的读写都下沉到管线与存储。

```mermaid
flowchart TD
    accTitle: 门面只做校验编排不持有检索算法
    IN([add/search/delete]):::entry --> VAL[作用域与参数校验]:::core
    VAL --> PIPE[抽取或检索]:::core
    PIPE --> VEC[(向量库)]:::store
    PIPE --> HIS[(SQLite)]:::store
    PIPE --> ENT[(实体库)]:::store
    PIPE --> OUT([results]):::ok
```

构造函数把 provider 装配进来，同时保留一个延迟初始化的实体库：

```python
# mem0/memory/main.py · Memory.__init__
self.embedding_model = EmbedderFactory.create(
    self.config.embedder.provider,
    self.config.embedder.config,
    self.config.vector_store.config,
)
self.vector_store = VectorStoreFactory.create(
    self.config.vector_store.provider, self.config.vector_store.config
)
self.llm = LlmFactory.create(self.config.llm.provider, self.config.llm.config)
self.db = SQLiteManager(self.config.history_db_path)
self.collection_name = self.config.vector_store.config.collection_name
# reranker 与 telemetry 省略
self._entity_store = None
```

门面的输入契约有两个容易忽略的点。`add()` 接受 `str`、`dict`、`list[dict]`，但 `timestamp` 是平台专有参数，OSS 会直接抛错；`search()` 与 `get_all()` 不接受顶层 `user_id`，必须放在 `filters` 里。这是刻意的 API 分层：写路径的“归属”是显式参数，读路径的“过滤”是查询条件。

门面同时维护“返回值只包含已持久化记录”的不变量：`_add_to_vector_store` 里只有成功写入向量库的记录才会进入历史、实体链接和最终 `results`。这条不变量比“尽量多写”重要，否则调用方会把失败记录当成成功。

自己实现时，先定义 `add/search/delete/history` 四个方法，并把解析、校验、作用域构建放在门面；不要让存储适配器理解消息格式。最小版本可以只支持同步，但要保留“失败不返回成功记录”的规则。代价是门面会持续变胖，缓解办法是把抽取、检索、评分拆成纯函数模块，而不是继续在类里堆分支。

### 配置与工厂：把 provider 选择推迟到运行时

**缺少它会怎样：** 换一个向量库要改 `Memory` 的内部构造，配置错误要到第一次检索才暴露。

读图目标：配置对象只描述“要什么”，工厂负责导入类并实例化。

```mermaid
flowchart TD
    accTitle: 配置经工厂延迟实例化
    CFG[MemoryConfig]:::core --> FAC[Provider 工厂]:::core
    FAC --> LLM[LLM]:::external
    FAC --> EMB[Embedder]:::external
    FAC --> VS[VectorStore]:::store
    FAC --> RR[Reranker 可选]:::core
    MEM[Memory]:::core --> CFG
```

工厂的实现是典型的“字符串注册表 + 动态导入”：

```python
# mem0/utils/factory.py · VectorStoreFactory
class VectorStoreFactory:
    provider_to_class = {
        "qdrant": "mem0.vector_stores.qdrant.Qdrant",
        "chroma": "mem0.vector_stores.chroma.ChromaDB",
        "pgvector": "mem0.vector_stores.pgvector.PGVector",
        # 其余 provider 省略
    }

    @classmethod
    def create(cls, provider_name, config):
        class_type = cls.provider_to_class.get(provider_name)
        if class_type:
            if not isinstance(config, dict):
                config = config.model_dump()
            vector_store_instance = load_class(class_type)
            return vector_store_instance(**config)
        raise ValueError(f"Unsupported VectorStore provider: {provider_name}")
```

`VectorStoreConfig` 在配置校验阶段就把 provider 映射到对应的 pydantic config 类，并拒绝未知字段；工厂再做一次动态导入。这两步把“配置错误”尽量提前到构造期，而不是查询期。

默认组合是 Qdrant + OpenAI LLM + OpenAI Embedder，历史库落在 `~/.mem0/history.db`。注意 `VectorStoreFactory.create` 会把 pydantic config 转成 dict 后 `**config` 展开，因此 config 类字段名必须与适配器构造参数一致；这是新增 provider 时最容易踩的约束。

自己实现时，先定义 `provider -> class path` 的注册表和 `create(provider, config)` 单一入口，并在配置加载时做白名单校验。最小版本不需要 25 个 provider，但要把“配置对象”和“运行时实例”分开。收益是替换后端不改门面；代价是类型检查变弱，错误被推迟到运行时，必须用契约测试补回来。

### ADD-only 抽取管线：一次 LLM 调用，批量落库

**缺少它会怎样：** 要么把整段对话直接塞进向量库，检索噪声大；要么每条消息调一次 LLM，成本和延迟都不可接受。

读图目标：看清“候选检索 → 单次抽取 → 哈希去重 → 批量写入 → 实体链接”的主干，以及空结果的旁路。

```mermaid
flowchart TD
    accTitle: ADD-only 抽取主流程
    IN[/新消息/]:::entry --> CTX[候选与上下文]:::core
    CTX --> LLM[单次抽取事实]:::external
    LLM --> DEDUP{哈希重复}:::core
    DEDUP -->|重复| SAVE[(仅存消息)]:::warn
    DEDUP -->|新事实| WRITE[(写向量与历史)]:::store
    WRITE --> ENT[实体链接]:::core
    SAVE --> OUT([返回结果]):::ok
    ENT --> OUT
```

关键的一段是提示词组装：它把作用域、候选旧记忆、最近消息和自定义指令拼成一次 JSON 抽取请求。

```python
# mem0/memory/main.py · _add_to_vector_store
is_agent_scoped = bool(filters.get("agent_id")) and not filters.get("user_id")
system_prompt = ADDITIVE_EXTRACTION_PROMPT
if is_agent_scoped:
    system_prompt += AGENT_CONTEXT_SUFFIX

user_prompt = generate_additive_extraction_prompt(
    existing_memories=existing_memories,
    new_messages=parsed_messages,
    last_k_messages=last_messages,
    custom_instructions=prompt or self.custom_instructions,
)
response = self.llm.generate_response(
    messages=[
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": user_prompt},
    ],
    response_format={"type": "json_object"},
)
```

管线可以按源码的 Phase 读成八段：

| 阶段 | 做什么 | 关键约束 |
| --- | --- | --- |
| Phase 0 | 由 filters 生成 `session_scope`，读最近 10 条消息 | scope 的键排序并转义，保证稳定 |
| Phase 1 | 用当前消息 embedding 检索最多 10 条旧记忆 | 候选只用于去重与链接，不作为写入目标 |
| Phase 2 | 单次 LLM 调用，要求 `{"memory": [...]}` | 解析失败会退化为空列表；LLM 调用失败抛 `LLMError` |
| Phase 3 | 批量 embedding，失败逐条回退 | 单条失败只跳过该条 |
| Phase 4 | 计算 MD5，对照旧候选与批内哈希 | 只做精确文本去重 |
| Phase 5 | 组装 payload：`data`、`hash`、`text_lemmatized`、时间戳 | 身份字段来自 metadata 模板 |
| Phase 6 | 批量 insert，失败逐条重试；批量写历史 | 全部失败才抛 `VectorStoreError` |
| Phase 7 | 批量抽实体、去重、embedding、链接 | 失败只告警，不影响主写入 |
| Phase 8 | 保存消息，返回 ADD 结果 | 即使没抽出事实也保存消息 |

源码里有一个值得注意的“未消费”细节：Phase 1 建立了 `uuid_mapping`，把候选 UUID 映射成整数索引，注释称其为 anti-hallucination；但当前文件中该映射只有赋值、没有读取点。提示词要求模型输出 `linked_memory_ids`，而落库的 `records` 只消费 `text` 与 `attributed_to`，没有把该字段写入 payload。实体之间的链接是由 Phase 7 从文本重新抽取后建立的，不依赖 LLM 返回的链接。这是源码事实，不应解读为“链接设计不存在”；更准确的说法是：提示词契约与落库字段之间目前存在一条没有接上的线。

自己实现时，先保留三个行为：**没抽出事实也要保存消息**、**只返回已持久化记录**、**批内与候选集都做去重**。可以省掉实体链接与 BM25，但不能省掉作用域和“失败不冒充成功”。最小版本用一个 `facts` 列表、一个 `seen_hashes` 集合、一次批量 insert 即可；验证边界时构造“两条同文本消息 + 向量库批量失败”这一案例，确认返回结果与历史记录一致。

### 混合检索与融合评分：召回池决定上限

**缺少它会怎样：** 纯语义检索对专有名词、型号、人名不敏感；纯关键词检索又无法处理改写与同义表达。

读图目标：看清候选池、阈值门控、BM25 归一化、实体加成与最终排序的先后关系。

```mermaid
flowchart TD
    accTitle: 混合检索只在语义候选池内重排
    Q([查询]):::entry --> D[(语义候选池)]:::store
    Q --> K[关键词归一分]:::core
    D --> G{语义过阈值}:::core
    G -->|否| X[丢弃]:::danger
    G -->|是| F[融合与实体加成]:::core
    K --> F
    F --> R([Top-K]):::ok
```

BM25 的原始分没有固定量纲，Mem0 用查询长度选择 sigmoid 参数，把原始分压到 `[0,1]`：

```python
# mem0/utils/scoring.py · get_bm25_params / normalize_bm25
def get_bm25_params(query, *, lemmatized=None):
    if lemmatized is None:
        from mem0.utils.lemmatization import lemmatize_for_bm25
        lemmatized = lemmatize_for_bm25(query)
    num_terms = len(lemmatized.split()) if lemmatized else 1

    if num_terms <= 3:
        return 5.0, 0.7
    elif num_terms <= 6:
        return 7.0, 0.6
    elif num_terms <= 9:
        return 9.0, 0.5
    elif num_terms <= 15:
        return 10.0, 0.5
    else:
        return 12.0, 0.5


def normalize_bm25(raw_score, midpoint, steepness):
    return 1.0 / (1.0 + math.exp(-steepness * (raw_score - midpoint)))
```

检索的实际顺序是：

1. `lemmatize_for_bm25(query)` 与 `extract_entities(query)` 预处理；
2. 稠密检索取 `max(limit * 4, 60)` 条；
3. 关键词检索取同样数量，原始 BM25 分经 sigmoid 归一化；
4. 查询实体在实体库中检索，给链接记忆算加成；
5. 先按 `threshold` 过滤语义分，再做加法融合、归一化、排序；
6. 可选 reranker 在融合结果上再排一次，失败则回退原结果。

这里有两个容易被误读的边界。第一，**候选集只来自稠密检索**：`score_and_rank` 遍历的是 `semantic_results`，BM25 结果只用于查表加分。一个关键词完全命中、但语义分没进前 60 的记忆不会出现。第二，**阈值在融合前**：语义分低于 `threshold` 的候选直接丢弃，后面的关键词和实体加成救不回来。源码的 docstring 明确写了这一点，不是实现疏漏。

自己实现时，先决定“召回”与“重排”的边界：如果数据量小、召回不是瓶颈，可以只做稠密召回；如果专有名词多，应该把 BM25 结果并入候选集（即真正的 union），而不是只做加分。前者简单、延迟低；后者召回更高，但需要处理去重、分数融合和更多候选的排序成本。Mem0 选择了前者，收益是单轮查询简单、可解释，代价是召回上限被稠密模型锁死。

### 向量适配层：能力交集与可选混合检索

**缺少它会怎样：** 每个 provider 的分值方向、距离度量、过滤语法都不同，上层会被迫写 provider 分支。

读图目标：看清 ABC 定义的最小能力，以及 Qdrant 如何用命名向量承载稠密与 BM25 两路索引。

```mermaid
flowchart TD
    accTitle: 适配层统一分值与混合检索能力
    MEM[Memory]:::core --> API[VectorStoreBase]:::core
    API --> Q[Qdrant]:::core
    API --> P[PGVector]:::core
    API --> O[其他适配器]:::core
    Q --> QD[(dense 与 bm25)]:::store
    P --> PG[(pgvector 表)]:::store
    O --> OD[(各自索引)]:::store
```

关键词检索在基类里是可选能力，默认返回 `None`；`Memory.__init__` 会检测子类是否覆写，没有覆写就关闭混合评分并告警：

```python
# mem0/vector_stores/base.py（简化示意）
class VectorStoreBase(ABC):
    @abstractmethod
    def search(self, query, vectors, top_k=5, filters=None):
        """返回相似度分数，越大越相似；距离度量需在适配器内转换。"""
        pass

    def keyword_search(self, query: str, top_k: int = 5, filters: dict = None):
        """支持原生关键词检索的适配器覆写此方法。"""
        return None
```

Qdrant 适配器在创建集合时同时声明稠密向量与名为 `bm25` 的稀疏向量槽位，并给常用过滤字段建 payload 索引：

```python
# mem0/vector_stores/qdrant.py · create_col
self.client.create_collection(
    collection_name=self.collection_name,
    vectors_config=VectorParams(size=vector_size, distance=distance, on_disk=on_disk),
    sparse_vectors_config={
        "bm25": SparseVectorParams(
            modifier=models.Modifier.IDF,
        ),
    },
)
self._has_bm25_slot = True
self._create_filter_indexes()
```

这套设计的核心契约有三条：`search` 返回“越大越相似”的分数；`update` 在记录不存在时返回 `False`，不能偷偷创建；`keyword_search` 不支持时返回 `None`，而不是抛错。三者共同保证上层可以无条件调用，再做能力判断。

升级边界也在这里：旧集合没有 `bm25` 槽位时，Qdrant 适配器不会强行写入，而是把 `_has_bm25_slot` 设为 `False`，关键词检索返回 `None`，检索退化为纯语义。对读者而言，这意味着“换到 Qdrant 就有混合检索”并不成立，集合版本同样重要。

自己实现时，先定义 6 个必需方法（`insert/search/get/delete/update/list`）和 1 个可选 `keyword_search`，并在适配器内部完成距离到相似度的转换。最小实现可以只支持一个后端，但要把“分值方向”和“缺失记录”的语义写进契约测试。收益是上层不需要 provider 分支；代价是只能使用各后端的能力交集，原生混合融合、事务、批量写入优化都用不上。

### 实体库：用链接列表替代图数据库

**缺少它会怎样：** 语义检索能抓住主题，却抓不住“同一个实体在不同记忆中的出现”；引入图数据库又会带来部署与建模成本。

读图目标：看清实体从文本抽取、归一化、匹配、写入链接列表，到查询时加成的闭环。

```mermaid
flowchart TD
    accTitle: 实体库用链接列表连接记忆
    TXT([记忆文本]):::entry --> EX[spaCy 抽取]:::core
    EX --> DEDUP[归一化去重]:::core
    DEDUP --> MATCH{已有实体}:::core
    MATCH -->|命中| UPD[追加链接]:::core
    MATCH -->|未命中| INS[新建实体]:::core
    UPD --> STORE[(实体集合)]:::store
    INS --> STORE
    STORE --> BOOST[查询时加成]:::ok
```

实体库不是图数据库，而是一个独立的向量集合：集合名由主集合派生（通常加 `_entities` 后缀），payload 里保存 `data`、`entity_type`、`linked_memory_ids` 和身份字段。查询时对每个实体取最多 500 条匹配，只保留相似度 ≥ 0.5 的实体，再按链接数量衰减加成：

```python
# mem0/memory/main.py · _compute_entity_boosts
for match in matches:
    similarity = match.score if hasattr(match, "score") else 0.0
    if similarity < 0.5:
        continue
    linked_memory_ids = match.payload.get("linked_memory_ids", [])
    num_linked = max(len(linked_memory_ids), 1)
    weight = 1.0 / (1.0 + 0.001 * ((num_linked - 1) ** 2))
    boost = similarity * ENTITY_BOOST_WEIGHT * weight
    for memory_id in linked_memory_ids:
        key = str(memory_id)
        memory_boosts[key] = max(memory_boosts.get(key, 0.0), boost)
```

`ENTITY_BOOST_WEIGHT` 是 0.5，所以单个实体的最大加成不超过 0.5。链接数量衰减是防“枢纽实体”的：一个被上千条记忆链接的实体，权重会降到约 0.001，避免“用户”这类泛实体把所有记忆一起抬高。

写入侧有两条路径。批量路径（Phase 7）先对所有事实抽实体、按归一化文本全局去重、批量 embedding，再对每个实体做一次 `search_batch(top_k=1)`；精确匹配优先，否则相似度 ≥ 0.95 视为同一实体，命中就合并 `linked_memory_ids`，未命中才批量插入。单条路径（`_upsert_entity`）是同一逻辑的简化版，供 `update()` 重新链接使用。

自己实现时，最小版本不需要 embedding：用 `(scope, normalized_entity)` 做唯一键，实体表保存 `memory_id` 列表，查询时用 `IN` 反查并给候选加固定分。这样能保留“实体重叠提升排序”的核心行为，代价是失去语义合并（“NYC”与“New York”不会自动合一）和模糊匹配。若保留语义合并，必须把阈值、批量大小、失败降级写清楚；源码里实体链接失败只告警，不回滚主写入。

### SQLite 历史：审计与消息窗口

**缺少它会怎样：** 向量库只能回答“哪些相似”，回答不了“这条记忆何时被改过”，也无法为下一次抽取提供最近对话。

读图目标：看清 `history` 与 `messages` 两张表各自服务谁，以及 reset 的释放顺序。

```mermaid
flowchart TD
    accTitle: 历史库承担审计与抽取上下文
    M[Memory]:::core --> H[(history 表)]:::store
    M --> MSG[(messages 表)]:::store
    H --> EV[三类事件]:::core
    MSG --> WIN[最近十条消息]:::core
    WIN --> PROMPT[抽取上下文]:::core
    EV --> API([history 查询]):::entry
    PROMPT -.-> M
```

表结构很薄，事件类型只有 `ADD`、`UPDATE`、`DELETE`，删除用 `is_deleted` 标记；`messages` 以 `session_scope` 为键保存原始消息，供 Phase 0 取最近 10 条：

```sql
-- mem0/memory/storage.py · _create_history_table / _create_messages_table
CREATE TABLE IF NOT EXISTS history (
    id           TEXT PRIMARY KEY,
    memory_id    TEXT,
    old_memory   TEXT,
    new_memory   TEXT,
    event        TEXT,
    created_at   DATETIME,
    updated_at   DATETIME,
    is_deleted   INTEGER,
    actor_id     TEXT,
    role         TEXT
);

CREATE TABLE IF NOT EXISTS messages (
    id            TEXT PRIMARY KEY,
    session_scope TEXT,
    role          TEXT,
    content       TEXT,
    name          TEXT,
    created_at    DATETIME
);
```

`SQLiteManager` 用单连接加 `threading.Lock` 串行化写；`add_history` 和 `batch_add_history` 都显式 `BEGIN/COMMIT/ROLLBACK`，所以单表写入是原子的。但这条事务边界只覆盖 SQLite，不覆盖向量库或实体库。

reset 的顺序值得单独看：先清空并重建 SQLite，再重置或重建向量集合，最后把实体库置空；实体库重置失败只记 warning。

```mermaid
flowchart TD
    accTitle: reset 的释放顺序
    A([reset]):::entry --> B[(清空 SQLite)]:::store
    B --> C[重建 SQLite]:::core
    C --> D{支持 reset}:::core
    D -->|是| E[重置向量集合]:::core
    D -->|否| F[删集合再创建]:::warn
    E --> G[实体库置空]:::core
    F --> G
    G --> H([完成]):::ok
```

这个顺序的后果是：如果 SQLite 已清空、向量集合重建失败，调用方会看到一个“历史为空但旧向量还在”的中间态。源码没有补偿逻辑，也没有跨存储事务。

自己实现时，最小版本只需要一张 `history` 表（`memory_id, event, old, new, created_at`）和一张 `messages` 表；把“删除”实现为插入事件而不是物理删除，能保留审计。收益是排查成本低、可以重建索引；代价是双写一致性要靠上层保证，且 SQLite 不适合多进程高并发写。

## 核心运行链路

### 链路一：初始化

先看对象是怎样被装配出来的。Qdrant 适配器在构造时会确保集合存在；实体库则刻意延迟到第一次使用。

```mermaid
sequenceDiagram
    accTitle: 初始化与延迟实体库
    participant A as 应用
    participant M as Memory
    participant F as 工厂
    participant V as 向量库
    participant S as SQLite
    participant E as 实体库
    A->>M: Memory(config)
    M->>F: 创建 LLM/Embedder/Store
    F-->>M: 实例
    M->>S: 建 history 与 messages
    M->>V: 构造适配器
    Note over V: Qdrant 此时建集合
    Note over M: 实体库保持为 None
    M-->>A: 可用实例
    A->>M: 首次实体检索
    M->>E: 延迟创建实体集合
```

对应的最小配置可以直接用 `from_config`：

```python
# 最小初始化示例；字段与 MemoryConfig 对齐
from mem0 import Memory

config = {
    "vector_store": {
        "provider": "qdrant",
        "config": {"path": "./qdrant", "collection_name": "demo"},
    },
    "llm": {"provider": "openai", "config": {"model": "gpt-4o-mini"}},
    "embedder": {"provider": "openai", "config": {"model": "text-embedding-3-small"}},
    "history_db_path": "./mem0_history.db",
}
memory = Memory.from_config(config)
```

这条链路的不变量是：构造完成时，LLM、Embedder、向量库、SQLite 必须可用；实体库可以不可用，直到第一次实体操作。这样冷启动不必为未使用的实体索引付出连接成本，但也意味着“第一次带实体的检索”会比后续慢。

### 链路二：`add(infer=False)` 的逐条直写

这是最容易被忽略的快路径：不调用 LLM，不抽实体，只把每条消息 embedding 后写入，并记一条 ADD 历史。

```mermaid
sequenceDiagram
    accTitle: infer=False 的逐条直写路径
    participant C as 调用方
    participant M as Memory
    participant E as Embedder
    participant V as 向量库
    participant S as SQLite
    C->>M: add(infer=False)
    M->>M: 跳过 system 与无效消息
    loop 每条消息
        M->>E: embed(content)
        E-->>M: 向量
        M->>V: insert(向量, payload)
        M->>S: add_history(ADD)
    end
    M-->>C: results
    Note over M: 无 LLM 调用与实体链接
```

源码对应分支：

```python
# mem0/memory/main.py · _add_to_vector_store
if not infer:
    returned_memories = []
    for message_dict in messages:
        if (
            not isinstance(message_dict, dict)
            or message_dict.get("role") is None
            or message_dict.get("content") is None
        ):
            continue
        if message_dict["role"] == "system":
            continue

        per_msg_meta = deepcopy(metadata)
        per_msg_meta["role"] = message_dict["role"]
        msg_content = message_dict["content"]
        msg_embeddings = self.embedding_model.embed(msg_content, "add")
        mem_id = self._create_memory(msg_content, {msg_content: msg_embeddings}, per_msg_meta)
        returned_memories.append(
            {
                "id": mem_id,
                "memory": msg_content,
                "event": "ADD",
                "actor_id": message_dict.get("name"),
                "role": message_dict["role"],
            }
        )
    return returned_memories
```

这里没有去重、没有实体链接，也没有 LLM 质量门槛；它适合“原文即可作为记忆”的场景，例如把用户显式保存的笔记直接入库。代价是重复消息会重复写入，且检索时没有实体加成。

### 链路三：`add(infer=True)` 的相位流水线

默认路径把上下文、抽取、去重、写入、实体链接串成一条批处理流水线。

```mermaid
flowchart TD
    accTitle: infer=True 的单次抽取与批量落库
    A([add 消息]):::entry --> B[候选检索与抽取]:::core
    B --> C{抽取结果}:::core
    C -->|空| D[(保存消息并返回)]:::warn
    C -->|非空| E[去重与向量化]:::core
    E --> F[(批量写向量历史)]:::store
    F --> G[实体批量链接]:::core
    G --> H([返回 ADD]):::ok
    D --> H
```

批量写入不是“一次成功或全失败”，而是批量失败后逐条重试：

```python
# mem0/memory/main.py · _add_to_vector_store
persisted_records = []
try:
    self.vector_store.insert(vectors=all_vectors, ids=all_ids, payloads=all_payloads)
    persisted_records = records
except Exception:
    for rec in records:
        try:
            self.vector_store.insert(vectors=[rec[2]], ids=[rec[0]], payloads=[rec[3]])
            persisted_records.append(rec)
        except Exception as e:
            logger.error(f"Failed to insert memory {rec[0]}: {e}")

if not persisted_records:
    self.db.save_messages(messages, session_scope)
    raise VectorStoreError(
        f"Failed to insert any of the {len(records)} extracted memories into the vector store"
    )
```

逐条重试的收益是“部分成功”可以保留，代价是语义上并非原子：一部分记录已写入，另一部分失败，调用方收到的是成功子集。源码随后只为 `persisted_records` 写历史与实体链接，保证“返回的记录确实在向量库里”，但不保证“历史一定写成功”。

### 链路四：`search()` 的混合检索

检索链路把两次召回、一次实体查询和一次融合评分串起来。注意语义检索与关键词检索是并行的，但候选集仍只取语义结果。

```mermaid
sequenceDiagram
    accTitle: 检索链路的并行信号与单点评分
    participant C as 调用方
    participant M as Memory
    participant E as Embedder
    participant V as 向量库
    participant X as 实体库
    participant R as 评分器
    C->>M: search(query, filters)
    M->>M: 校验作用域与阈值
    M->>E: embed(query)
    par 语义
        M->>V: search(top_k 乘四)
    and 关键词
        M->>V: keyword_search(lemma)
    end
    opt 抽到实体
        M->>X: 查询实体链接
    end
    M->>R: score_and_rank
    R-->>M: Top-K
    M-->>C: results
```

对应源码：

```python
# mem0/memory/main.py · _search_vector_store
query_lemmatized = lemmatize_for_bm25(query)
query_entities = extract_entities(query)
embeddings = self.embedding_model.embed(query, "search")

internal_limit = max(limit * 4, 60)
semantic_results = self.vector_store.search(
    query=query, vectors=embeddings, top_k=internal_limit, filters=filters
)
keyword_results = self.vector_store.keyword_search(
    query=query_lemmatized, top_k=internal_limit, filters=filters
)

bm25_scores = {}
if keyword_results is not None:
    midpoint, steepness = get_bm25_params(query, lemmatized=query_lemmatized)
    for mem in keyword_results:
        mem_id = str(mem.id if hasattr(mem, "id") else mem.get("id", ""))
        raw_score = mem.score if hasattr(mem, "score") else mem.get("score", 0)
        if raw_score and raw_score > 0:
            bm25_scores[mem_id] = normalize_bm25(raw_score, midpoint, steepness)

entity_boosts = self._compute_entity_boosts(query_entities, filters) if query_entities else {}
scored_results = score_and_rank(
    semantic_results=[
        {"id": str(m.id), "score": m.score, "payload": m.payload}
        for m in semantic_results
    ],
    bm25_scores=bm25_scores,
    entity_boosts=entity_boosts,
    threshold=threshold,
    top_k=limit,
)
```

注意 `semantic_results` 在进入 `score_and_rank` 前还会做过期过滤；上面为了突出主流程省略了 `_payload_is_expired` 分支。最终结果会把 `user_id`、`agent_id`、`run_id`、`actor_id`、`role` 等字段提升到顶层，其余 payload 放进 `metadata`。

这条链路最值得验证的边界是“关键词命中但语义未命中”。构造一条只在关键词上完全匹配的记忆，确认它不会出现在结果里；这不是 bug，而是候选池设计的结果。如果业务不能接受，应该改成语义与关键词的并集，而不是调低阈值。

### 链路五：删除、过期与重置

删除不是一次原子操作：先删向量，再写 DELETE 历史，最后清理实体链接；后两步的失败处理不同。

```mermaid
stateDiagram-v2
    accTitle: 删除与过期后的可见状态
    [*] --> 已生效
    已生效 --> 已过期: 到期
    已过期 --> 已生效: 改期
    已生效 --> 删除中: 删除
    删除中 --> 已删除: 全部成功
    删除中 --> 审计缺口: 历史失败
    已删除 --> [*]
    审计缺口 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已生效 | add/update 成功 | 可被 search/get_all 命中 | search、update、delete |
| 已过期 | `expiration_date` 早于 UTC 今日 | 读取时过滤，记录仍在向量库 | `show_expired=True` 或改期 |
| 删除中 | `delete()` 已读到记录 | 进程内过渡态，不持久化 | 等待返回 |
| 已删除 | 向量删除 + 历史 DELETE | 实体清理失败会留下悬挂链接 | 重建实体索引 |
| 审计缺口 | 向量已删、历史写入抛错 | 记录不可检索，历史缺失 | 外部审计补偿 |
| 实例重置 | 调用 `reset()` | 先清 SQLite，再重建向量，实体库置空 | 重新初始化 |

源码没有自动重试、超时或取消状态；删除失败由调用方处理，`reset()` 也没有跨存储回滚。这是一个明确的取舍：优先保证主路径可用，把补偿留给上层。

删除分支的源码顺序如下：

```python
# mem0/memory/main.py · _delete_memory
prev_value = existing_memory.payload.get("data", "")
payload = existing_memory.payload or {}
session_filters = {k: payload[k] for k in ("user_id", "agent_id", "run_id") if payload.get(k)}
self.vector_store.delete(vector_id=memory_id)
self.db.add_history(
    memory_id,
    prev_value,
    None,
    "DELETE",
    created_at=_normalize_iso_timestamp_to_utc(payload.get("created_at")),
    updated_at=datetime.now(timezone.utc).isoformat(),
    is_deleted=1,
)
self._remove_memory_from_entity_store(memory_id, session_filters)
return memory_id
```

如果 `add_history` 抛错，向量已经删除，异常会向上传播，实体清理不会执行；如果实体清理失败，异常被 `_remove_memory_from_entity_store` 内部吞掉，只记日志。两种失败的“残留物”不同，排障时要分别检查历史表与实体集合。

## 关键机制与设计取舍

### 机制：ADD-only 与精确哈希去重

读图目标：看清去重只发生在“精确文本”层面，以及它依赖的两个集合。

```mermaid
flowchart TD
    accTitle: 抽取结果的哈希去重闸门
    A([抽取事实]):::entry --> B[计算 MD5]:::core
    B --> C{命中已有}:::core
    C -->|是| D[跳过]:::warn
    C -->|否| E{命中批内}:::core
    E -->|是| D
    E -->|否| F[进入写入候选]:::ok
    D --> G([下一条]):::core
    F --> G
```

```python
# mem0/memory/main.py · _add_to_vector_store
existing_hashes = {
    mem.payload.get("hash")
    for mem in existing_results
    if getattr(mem, "payload", None) and mem.payload.get("hash")
}
seen_hashes = set()
for mem in extracted_memories:
    text = mem.get("text")
    if not text or text not in embed_map:
        continue
    mem_hash = hashlib.md5(text.encode()).hexdigest()
    if mem_hash in existing_hashes or mem_hash in seen_hashes:
        continue
    seen_hashes.add(mem_hash)
    # 进入 records，随后批量写入
```

这个机制解决的是“同一段文本被重复抽取”的低成本问题：不额外调 LLM、不查向量库，只做集合查找。它防不住的是改写、翻译、同义表达，以及候选集之外的旧事实——`existing_hashes` 只来自本轮检索到的 10 条旧记忆。

ADD-only 的收益是写入路径简单、不会误删用户数据、历史事件语义清晰；代价是事实演化会积累多条记忆，旧偏好不会被自动覆盖。源码用 `expiration_date`、显式 `update()`、实体链接来缓解，但没有“自动冲突消解”。如果你的场景要求“新事实覆盖旧事实”，应该在抽取后增加一步显式决策，而不是假设 ADD-only 会合并。

### 机制：阈值前置的加法融合

读图目标：看清“先筛语义、再加分、最后整体归一化”的顺序，以及它为什么会让分数变小。

```mermaid
flowchart TD
    accTitle: 阈值门控后的加法融合
    A([语义候选]):::entry --> T{语义过阈值}:::core
    T -->|否| X[丢弃]:::danger
    T -->|是| F[加法融合]:::core
    K[关键词归一分]:::core --> F
    F --> E[实体加成与归一]:::core
    E --> O([排序取 TopK]):::ok
```

```python
# mem0/utils/scoring.py · score_and_rank
has_bm25 = bool(bm25_scores)
has_entity = bool(entity_boosts)
max_possible = 1.0
if has_bm25:
    max_possible += 1.0
if has_entity:
    max_possible += ENTITY_BOOST_WEIGHT

for result in semantic_results:
    if result.get("score") is None or result["score"] < threshold:
        continue
    mem_id = str(result["id"])
    raw = result["score"] + bm25_scores.get(mem_id, 0.0) + entity_boosts.get(mem_id, 0.0)
    combined = min(raw / max_possible, 1.0)
```

`max_possible` 是全局的：只要本次查询有任何 BM25 分数，所有候选都除以 2；如果还有实体加成，再除以 2.5。这意味着同一条记忆的 `score` 会随“本次查询是否启用了其他信号”而变化，不能被当作跨查询可比的相关度。

排序本身不受单调缩放影响，但**阈值会**：源码用语义分过阈值，而不是融合分，所以不会出现“关键词把它救回来”的情况。这个设计让阈值含义稳定（只描述语义相似度），代价是混合检索的召回收益被限制在语义候选池内。

如果自己实现，两个选择要明确：

- **加法融合**（当前方案）：实现简单、可解释、每路信号只需一次查询；适合候选池足够大、BM25 只做微调的场景。
- **RRF/DBSF 并集融合**：把多路结果按排名融合，能引入候选池外的新记忆；实现更复杂，需要处理重复、缺失和权重。Qdrant 的 hybrid query 文档给了 RRF 的参考实现，可作为对照。

### 机制：跨三存储的双写与补偿

读图目标：看清写入顺序，以及每一步失败时“谁会留下什么”。

```mermaid
sequenceDiagram
    accTitle: 三存储写入没有分布式事务
    participant M as Memory
    participant V as 向量库
    participant S as SQLite
    participant E as 实体库
    M->>V: insert(vectors, payloads)
    opt 批量失败
        M->>V: 逐条 insert
    end
    V-->>M: 已持久化记录
    M->>S: batch_add_history(ADD)
    opt 历史失败
        S-->>M: 异常
        Note over M: 记录可检索但无历史
    end
    M->>E: 批量链接实体
    opt 实体失败
        E-->>M: 异常
        Note over M: 仅告警不回滚
    end
```

单条创建路径最清楚地展示了顺序：

```python
# mem0/memory/main.py · _create_memory（简化示意）
memory_id = str(uuid.uuid4())
new_metadata = deepcopy(metadata) if metadata is not None else {}
new_metadata["data"] = data
new_metadata["hash"] = hashlib.md5(data.encode()).hexdigest()
new_metadata["created_at"] = new_metadata.get("created_at", datetime.now(timezone.utc).isoformat())
new_metadata["updated_at"] = new_metadata["created_at"]
new_metadata["text_lemmatized"] = lemmatize_for_bm25(data)

self.vector_store.insert(vectors=[embeddings], ids=[memory_id], payloads=[new_metadata])
self.db.add_history(
    memory_id, None, data, "ADD",
    created_at=new_metadata.get("created_at"),
    updated_at=new_metadata.get("updated_at"),
    actor_id=new_metadata.get("actor_id"),
    role=new_metadata.get("role"),
)
return memory_id
```

源码没有分布式事务，也没有 outbox。不同路径的失败策略并不一致：

| 路径 | 向量写失败 | 历史写失败 | 实体写失败 |
| --- | --- | --- | --- |
| `_create_memory` | 直接抛出 | 直接抛出，向量已写 | 不涉及 |
| 批量抽取 | 逐条回退，全失败才抛 | 捕获并逐条回退，仍失败只记日志 | 只告警 |
| `_delete_memory` | 直接抛出 | 直接抛出，向量已删 | 只告警 |
| `reset` | 重建失败会抛出 | 先清空，失败会中断 | 只告警并置空 |

这种“按路径决定”的取舍偏向可用性：批量写入不会因为一条历史失败而回滚全部记忆；删除则优先保证向量不可检索，再尽量留下审计。代价是运维必须接受中间态，并在需要时做对账。

自己实现时，建议把“写向量”和“写历史”之间加一个可重放的 outbox：先写一条 `pending` 事件，向量成功后标记 `committed`，后台补偿失败的历史。最小版本至少要做到幂等键（`memory_id`）和“历史缺失可检测”，否则一次进程崩溃就会留下无法解释的孤儿记录。

### 机制：作用域下推与身份键剥离

读图目标：看清身份字段如何从入参进入 metadata 与 filters，以及为什么不能信任调用方传入的 metadata。

```mermaid
flowchart TD
    accTitle: 身份作用域从入参下推到存储
    A([ids 与 metadata]):::entry --> B[剥离身份键]:::core
    A --> C[校验身份入参]:::core
    B --> D[metadata 模板]:::core
    C --> E[过滤条件]:::core
    D --> F[(payload 身份字段)]:::store
    E --> G[(存储侧过滤)]:::store
    F --> H([租户隔离]):::ok
    G --> H
```

```python
# mem0/memory/main.py · _build_filters_and_metadata
base_metadata_template = (
    _strip_identity_keys(deepcopy(input_metadata), {}, context="add()")
    if input_metadata else {}
)
...
if user_id:
    base_metadata_template["user_id"] = user_id
    effective_query_filters["user_id"] = user_id
    session_ids_provided.append("user_id")
...
if not session_ids_provided:
    raise Mem0ValidationError(
        message="At least one of 'user_id', 'agent_id', or 'run_id' must be provided.",
        error_code="VALIDATION_001",
        details={"provided_ids": {"user_id": user_id, "agent_id": agent_id, "run_id": run_id}},
        suggestion="Please provide at least one identifier to scope the memory operation.",
    )

resolved_actor_id = actor_id or effective_query_filters.get("actor_id")
if resolved_actor_id:
    effective_query_filters["actor_id"] = resolved_actor_id
```

身份键剥离是防“scope 注入”的关键：调用方在 `metadata` 里传 `user_id` 不会生效，只有显式参数能决定归属。源码注释明确提到这是为了阻止 metadata 把记忆放进未请求的作用域（issue #6655）。`session_scope` 还会对 `%`、`&`、`=` 做转义，避免键值拼接产生歧义。

但这不是数据库级隔离。filters 最终被传给向量库适配器，隔离正确性取决于适配器是否真正把 `user_id` 等条件下推到查询；如果某个适配器忽略了 filters，门面层无法兜底。多租户场景应把“filters 必须包含身份键”做成契约测试，并在服务端强制注入，而不是依赖客户端传参。

## 实践建议与设计启示

### 接入：从最小文件集开始

```text
your-app/
├── config.py      # provider、collection、history_db_path
├── memory.py      # Memory.from_config 单例
└── service.py     # add/search 的作用域封装
```

安装并跑通最小闭环：

```bash
pip install mem0ai
export OPENAI_API_KEY="..."
```

```python
# service.py · 最小可运行示例
from mem0 import Memory

config = {
    "vector_store": {
        "provider": "qdrant",
        "config": {"path": "./qdrant", "collection_name": "demo"},
    },
    "llm": {"provider": "openai", "config": {"model": "gpt-4o-mini"}},
    "embedder": {"provider": "openai", "config": {"model": "text-embedding-3-small"}},
    "history_db_path": "./mem0_history.db",
}
memory = Memory.from_config(config)

memory.add("我对花生过敏，甜点里不要放坚果", user_id="u1")
print(memory.search("饮食禁忌", filters={"user_id": "u1"}, top_k=5))
```

这段代码只依赖 `Memory.from_config` 与公开的 `add/search` 签名。`path`、`collection_name`、`history_db_path` 都来自 `MemoryConfig` / `QdrantConfig` 的字段；如果换成 pgvector，只需替换 `vector_store` 配置，门面代码不变。

### 部署边界：库、服务、平台是三件事

```mermaid
flowchart TD
    accTitle: 三种运行边界
    APP([业务应用]):::entry --> LIB[库内嵌]:::core
    APP --> SRV[REST 服务]:::core
    APP --> CLI[平台客户端]:::core
    LIB --> LOCAL[(本地向量库与 SQLite)]:::store
    SRV --> PG[(pgvector)]:::store
    SRV --> HIS[(history 卷)]:::store
    CLI --> CLOUD[托管 API]:::external
```

库内嵌适合单服务、低运维、数据不出进程边界；REST 适合多语言客户端、集中鉴权与多租户；平台客户端适合不想自建 LLM 与存储的团队。三者不是同一套部署的三种“模式”，而是三条独立的产品边界。

### 选型：先定运维责任，再定存储

```mermaid
flowchart TD
    accTitle: 先定运维责任再定存储
    A([谁来运维]):::entry -->|托管| P[平台客户端]:::ok
    A -->|自建| B{是否多租户}
    B -->|是| S[REST 服务]:::core
    B -->|否| C[库内嵌]:::core
    C --> D{需要混合检索}
    D -->|是| Q[Qdrant 等]:::store
    D -->|否| M[轻量向量库]:::store
```

如果只有一个用户、记忆量在万级以内，库内嵌 + 单一 Qdrant 集合足够；需要多租户隔离时，优先上 REST 服务，把身份注入放在服务端；只有确实需要“关键词精确命中”时才引入 BM25，并接受候选池与集合版本带来的额外约束。

### 排障：空结果先查作用域，再查能力

```mermaid
flowchart TD
    accTitle: 检索为空的排查顺序
    A([结果为空]):::entry --> B{过滤域正确}:::core
    B -->|否| F[修正身份参数]:::warn
    B -->|是| C{适配器支持关键词}:::core
    C -->|否| D[仅语义召回]:::warn
    C -->|是| E{候选池命中}:::core
    E -->|否| G[扩大 top_k]:::warn
    E -->|是| H[查阈值与分数明细]:::danger
```

可观察症状与下一步检查：

| 症状 | 可能原因 | 下一步 |
| --- | --- | --- |
| 所有查询都为空 | filters 缺少身份键，或键值不一致 | 打印实际 filters，确认与写入时一致 |
| 语义能查到、关键词查不到 | 适配器未实现 `keyword_search`，或集合无 `bm25` 槽位 | 看初始化告警与集合 schema |
| 关键词明显命中却不在结果 | 不在稠密候选池前 60 | 扩大 `top_k`，或改并集融合 |
| 分数普遍偏低 | 启用了 BM25/实体信号，分母变大 | 看 `score_details`（`explain=True`） |
| 删除后仍被检索 | 只删了历史或只删了向量 | 检查 `_delete_memory` 调用链与存储状态 |
| 实体加成不生效 | 实体库未初始化、spaCy 不可用、链接为空 | 查实体集合与 `linked_memory_ids` |

### 可迁移的设计原则

| 要点 | 结论 | 适用条件 / 代价 |
| --- | --- | --- |
| 先定作用域，再谈记忆 | 身份字段必须由显式参数决定，metadata 不可信 | 多租户必需；代价是每个 API 都要带 id |
| 检索与审计分家 | 向量库存相似度，SQLite 存事件与消息窗口 | 需要排障/合规；代价是双写 |
| 抽取只做 ADD | 实现简单，不会误删；靠显式 update/delete 演化 | 事实变化慢；代价是旧事实堆积 |
| 先召回再重排 | 一路稠密召回，BM25/实体只加分 | 延迟敏感；代价是召回上限 |
| 适配器归一化分值 | 上层不关心距离度量 | 多后端；代价是能力取交集 |

### 什么时候可以简化

- **单用户、小数据量**：可以去掉实体库与 BM25，只保留向量检索 + 精确哈希去重；作用域仍要保留，否则以后加多租户会重构整个 API。
- **不需要审计**：可以去掉 SQLite history，但要保留 `messages` 窗口或自行维护最近对话，否则 `add(infer=True)` 的上下文会缺失。
- **不需要跨会话**：直接用对话缓冲区即可，不必引入记忆层；Mem0 的价值在跨会话的持久化与检索。
- **需要强一致**：当前三存储模型不提供跨库事务，应该引入 outbox/补偿任务，或把历史与向量合并到支持事务的存储中。

已知限制：OSS 拒绝平台专有的 `timestamp` / `reference_date` 参数；过期是读取时过滤，源码中未见后台清理任务；实体链接失败只告警；`AsyncMemory` 的并发提升来自线程池，不改变底层客户端是否线程安全。平台服务端内部实现、TypeScript SDK 的行为差异，材料未说明。

## 参考来源

### 相关高星 GitHub 仓库

- [getzep/graphiti](https://github.com/getzep/graphiti)：实时知识图谱记忆引擎，可用于对照“实体链接列表”与“图结构”两种实体建模的取舍。
- [letta-ai/letta](https://github.com/letta-ai/letta)：面向有状态 Agent 的记忆平台，可用于对照“记忆块/状态化 Agent”与“抽取式事实记忆”的设计差异。
- [qdrant/qdrant](https://github.com/qdrant/qdrant)：本文默认向量库的实现，适合进一步理解命名向量、稀疏向量与 payload 索引的底层行为。

### 相关深度文章与官方资料

- [Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory](https://arxiv.org/abs/2504.19413)：论文给出抽取、巩固、检索的整体动机与基准，可与本文的源码链路对照阅读。
- [Zep: A Temporal Knowledge Graph Architecture for Agent Memory](https://arxiv.org/abs/2501.13956)：另一种以时序知识图谱组织记忆的架构，适合对照实体与时间维度。
- [Mem0 Open Source Overview](https://docs.mem0.ai/open-source/overview)：官方 OSS 入口，用于核对自托管、默认组件与平台/开源边界。
- [Qdrant Hybrid Queries](https://qdrant.tech/documentation/search/hybrid-queries/)：解释 RRF/DBSF 与多路召回融合，可作为本文“加法融合”的替代方案参考。
