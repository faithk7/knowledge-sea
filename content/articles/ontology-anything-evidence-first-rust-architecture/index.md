---
slug: ontology-anything-evidence-first-rust-architecture
title: Ontology Anything 源码导读：证据优先的 Rust 本体抽取运行时
summary: 从一次会议纪要抽取出发，拆解 Ontology Anything 的引擎、预处理、策略与 Provider、IR 证据模型、任务状态机和插件协议，并给出可迁移的工程实践。
topics:
- open-source
tags:
- rust
- architecture
- protocol
- ai-agents
- entity-extraction
language: zh
status: published
access: free
published_at: 2026-12-24T11:08:54Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/gogoymh/ontology-anything
  references:
  - https://deepwiki.com/gogoymh/ontology-anything
  generated_at: 2026-12-24T11:39:44.725Z
---

## 核心结论

**Ontology Anything** 是一个单进程、单可执行文件的 Rust 抽取服务。它把任意输入读成统一 `OntologyIR`，再输出实体、关系、held facts、来源定位与逐事实 lineage。

==默认策略 grounded_v17 的治理目标，是让没有来源、违反 schema 或经不起验证的事实不能悄悄进入最终图。== 这句话概括了项目的核心取舍：模型负责提出候选，引擎负责决定什么能被接受。

三条边界是：预处理把输入变成可定位 chunk，策略把 chunk 变成 IR，引擎把 IR 变成可审计输出。三条可替换边界中，Provider 最易换，策略改变语义，Verifier 能改变事实去留。

::principle[模型负责提出候选，引擎负责决定事实能否进入图]

## 背景

**本体（ontology）** 在项目里是可执行的抽取契约：有哪些实体与关系类型、属性、基数、关系方向和唯一键。项目支持 YAML/JSON、LinkML、OWL、SHACL、SQL DDL、JSON Schema、GraphQL 等 schema 来源。

同一份输入常常同时包含表格、正文、图片、音频和文档结构。表格适合确定性解析，正文需要语义判断，媒体需要视觉或语音模型，而 PDF、归档与邮件又会把输入拆成多个 part。项目把格式差异留在**预处理层**，把“事实是否值得相信”留在**引擎后置层**。

这也解释了它不负责什么：[Auto Ontology MCP](https://github.com/gogoymh/auto-ontology-mcp) 负责持久知识库、SQL 检索与 MCP 工具面，[Meta Ontology Lean](https://github.com/gogoymh/meta-ontology-lean) 负责跨本体映射检查。增量更新、图存储与查询、实时流不在本服务范围内。

## 深入分析

下面的四个小节先建立系统地图，再拆开关键组件与运行链路，最后集中讨论最能解释这套设计取舍的机制。阅读时可以把会议纪要 `architecture_meeting.txt` 当作贯穿示例：它从上传、预处理、策略、验证一路走到输出与缓存。

## 系统全景

设想一个典型用例：团队上传约 1.6 KB 的会议纪要 `architecture_meeting.txt`，希望在一个 HTTP 请求内得到 property graph。事实要能追到具体句子，人物、项目和组织要符合 schema，模型只能从配置好的 Provider 调用。

### 分层组件与边界

```mermaid
flowchart TD
    accTitle: 系统分层与依赖方向
    subgraph Client[调用与进程边界]
        A([CLI 与 API]):::entry
    end
    subgraph Local[本机单进程]
        ENG[抽取引擎]:::core
        PRE[预处理]:::core
        STR[策略与验证]:::core
        PRV[模型适配]:::core
        C[(缓存与任务状态)]:::store
        SER[序列化]:::core
    end
    subgraph Remote[进程与网络边界]
        EXT[模型与工具进程]:::external
    end
    A --> ENG
    ENG --> PRE --> STR
    STR --> PRV --> EXT
    ENG --> C
    ENG --> SER
```

**读图提示：** 三条入口线最终进入同一个 `OntologyEngine`，不是三个各持缓存的提取服务。`src/main.rs` 的 `serve()` 构造一个 `Arc<OntologyEngine>`，再分别交给 HTTP 与 gRPC 适配器；缓存、限流、指标和 Job 表因此都在同一进程内共享。

跨进程边界只有三类：外部模型服务、插件或 Verifier 子进程、本机 spool 文件。`ffmpeg` 是媒体预处理可能调用的外部程序，不在模型链路里，也不拥有图状态。源码没有跨实例缓存或分布式协调证据，材料也未说明存在这类能力。

### 组件与职责映射

| 子系统 | 主要功能 | 调用方与入口 | 输入到输出 | 状态归属 | 源码锚点 |
|---|---|---|---|---|---|
| 入口与引擎 | 协议解析、限流、缓存、调度、后置处理 | CLI、`http::router`、`GrpcOntologyService` | bytes 与选项到结果或 `job_id` | 信号量、指标、共享引擎 | `src/main.rs`、`src/api/mod.rs`、`src/api/http.rs`、`src/api/grpc.rs` |
| 预处理 | 类型检测、文本/媒体/文档拆分、定位映射 | 引擎的 `spawn_blocking` 调用 | 原始 bytes 到 `Vec<LocatedInput>` | 仅本次请求的临时数据 | `src/preprocess/mod.rs`、`crates/oa-convert/` |
| Schema 与选项 | 解析请求、校验 schema 与模式 | 引擎、CLI、策略 | JSON/YAML 到 `ExtractionOptions` | 请求级，不跨请求 | `src/schema/mod.rs`、`src/config.rs` |
| 策略与 Provider | 候选抽取、模型调用、结构化决策 | 引擎按名选择，策略经 `PipelineContext` 调 Provider | `PreprocessedInput` 到 `OntologyIR` 或 JSON | 单次请求或单个 part | `src/pipeline/mod.rs`、`src/provider/mod.rs`、`src/pipeline/grounded_v17/` |
| IR 与验证 | 事实表示、证据校验、held、lineage | 策略、引擎后置层、序列化 | IR 到接受/拒绝后的 IR | 事实与来源随 IR 持有 | `src/ir/mod.rs`、`src/pipeline/verifier.rs`、`src/pipeline/evidence_levels.rs` |
| 序列化 | 七种输出、loss report、事实状态 | 引擎 `finish` 调用 | IR 到 JSON bytes 或文本 envelope | 输出由请求或 Job 持有 | `src/serializer/mod.rs`、`src/serializer/loss_report.rs` |
| 任务运行时 | spool、worker、状态广播、取消、TTL | HTTP 与 gRPC handler 提交 | spool 与选项到状态和结果 | 进程内 `HashMap` 加本地 spool | `src/jobs/mod.rs`、`src/api/mod.rs` |
| 插件扩展 | 按注册名运行外部策略或 Verifier | 配置注册，请求按名选择 | JSON stdin 到图或 verdict stdout | 子进程不归引擎 | `src/pipeline/plugin.rs`、`examples/plugins/README.md` |

**划分依据：** 输入形态的变化频率最高，放进预处理；模型能力和成本变化最快，放进 Provider 与 Strategy；信任判断必须对所有策略一致，留在引擎后置层。

源码把职责压在单一引擎上，代价是编排中心耦合较高；换来的是跨入口一致。若把策略与验证合并，确定性路径和插件就无法共享同一套 held 与 lineage 语义；若三个入口各写完整管线，缓存和任务生命周期会出现三套状态。

### 引擎持有的状态

`src/api/mod.rs` 的 `OntologyEngine` 结构说明了状态归属。它持有注册表、缓存、两个信号量、指标和 `JobManager`，但没有数据库连接或持久化任务表。

```rust
// src/api/mod.rs 的 OntologyEngine；注释为讲解补充
pub struct OntologyEngine {
    pub config: EngineConfig,
    pub providers: RwLock<ProviderRegistry>,
    pub strategies: RwLock<StrategyRegistry>,
    pub verifiers: RwLock<VerifierRegistry>,
    pub cache: Arc<ContentCache>,        // 进程内 LRU，保存序列化结果
    pub request_semaphore: Arc<Semaphore>,
    pub ai_semaphore: Arc<Semaphore>,
    pub metrics: Arc<EngineMetrics>,
    pub jobs: Arc<JobManager>,           // 状态、结果和广播都在内存
}
```

这段类型本身就是边界声明：缓存命中与任务查询只可能发生在当前进程；多实例部署时，每个实例各自持有一份状态。`JobManager` 的 spool 路径是本地磁盘，不是共享对象存储。

**设计与实践：系统全景**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 子系统层 | 协议适配与业务编排分离，所有入口共享一个引擎实例 | 换来源或协议时只改适配器；代价是引擎成为高耦合中心 | 用同一 `Engine` 挂两个入口，断言缓存与任务状态互相可见 |
| 子系统层 | 单进程是状态边界；cache 与 Job 不持久化 | 小规模部署足够简单；需要多实例时再外置队列与缓存 | 重启后查询旧 `job_id` 应返回不存在，不能假装可恢复 |

## 核心组件逐一拆解

### 入口与引擎：HTTP、gRPC 与 CLI

**入口子系统**解决“同一引擎如何被三种调用方式安全到达”的问题。CLI 适合一次性文件与目录，HTTP 适合同步请求和大文件 Job，gRPC 适合强类型契约、上传流和状态流；三者都不实现抽取逻辑。

```mermaid
flowchart TD
    accTitle: 三种入口汇入同一引擎
    U([调用方]):::entry --> H{协议}
    H -->|CLI| C[参数与文件]:::core
    H -->|HTTP| W[解析 multipart]:::core
    H -->|gRPC| G[解析 protobuf]:::core
    C --> E[抽取引擎]:::core
    W --> E
    G --> E
    E --> R([结果或任务标识]):::ok
```

**读图提示：** HTTP 同步路径把文件读入内存并受 `sync_max_bytes` 约束；异步路径把 chunk 写入 spool。gRPC 的 `SubmitExtractionJob` 是客户端流，`Metadata` 与 `ChunkData` 由 `oneof payload` 表达，上传结束后返回初始状态。

| 用法 | 触发条件 | 输入 | 输出或副作用 | 失败边界 |
|---|---|---|---|---|
| HTTP 同步 | 小于同步上限，未走 Job | `POST /v1/ontology/extract` 的 multipart | 200 与 JSON 或文本 | 超限 413、并发满 429、策略或模型错误 |
| HTTP 异步 | 大文件或希望后台执行 | `POST /v1/ontology/jobs` | 202 与 `job_id`，文件落 spool | 队列满 429，失败清理 spool |
| gRPC 同步 | 调用 `ExtractOntology` | `ExtractOntologyRequest` | `result_json` 与元数据 | gRPC status |
| gRPC 流式任务 | 分块上传与状态订阅 | `SubmitJobChunk` 流 | 初始状态、`WatchJob` 流、结果 | 空流、超限、写盘失败均清理 spool |
| CLI | 本地文件、目录、URL、stdin | 参数与文件 | stdout 结果或 JSON Lines | 参数、schema、Provider 错误 |

**失败处理：** 同步入口先 `try_acquire()` 请求信号量，满了立即过载，不把请求排到模型调用之后。抽取中的 panic 被 `catch_unwind` 转成 `EngineError::EnginePanic`，响应只带输入类型、字节数和 BLAKE3 前缀。

```rust
// src/api/mod.rs 的 extract_sync_maybe_into；节选，注释为讲解补充
let _req_permit = self.request_semaphore.try_acquire().map_err(|_| {
    self.metrics.record_request(0, false);
    // 资源饱和时快速拒绝，避免请求在后台排队并放大超时。
    EngineError::TooManyRequests(
        "concurrent extraction capacity exceeded; retry later".to_string(),
    )
})?;
if data.len() > self.config.limits.sync_max_bytes {
    return Err(EngineError::PayloadTooLarge(format!(
        "payload {} bytes exceeds sync limit of {} bytes; use async /v1/ontology/jobs",
        data.len(), self.config.limits.sync_max_bytes
    )));
}
```

这段判断保障的是内存与请求配额：`sync_max_bytes` 在进入预处理前拦住过大的同步载荷，`try_acquire` 保证并发满时快速失败。HTTP 路由关闭 axum 默认 body limit，不是取消限制，而是把限制交给引擎配置。

**测试证据：** `tests/api_http_grpc.rs` 覆盖 413、缺 schema、音频能力不足和并发 429，并断言拒绝发生在 AI 调用前；换 `source_uri` 后 HTTP 与 gRPC 均不会错误命中。

**设计与实践：入口与引擎**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 组件层 | 入口只做协议、限制与错误映射，不直接写 IR | 复用统一引擎，别在每个 handler 里重造限额；代价是错误映射要集中维护 | 并发为 1 时占满信号量，第二请求应得 429 且 Provider 调用计数为 0 |
| 子系统层 | 三种协议共享同一套状态与规则 | 只保留同步 HTTP 也能先跑通；代价是大文件只能靠调用方限流 | 同一文件分别经 HTTP 与 gRPC，输出中的策略、模型与来源字段应一致 |

### 预处理：先定位，再交给策略

**预处理子系统**解决“不同格式如何变成策略可消费、来源可回指的数据”的问题。它按 magic bytes 和解析器 header 判断真实类型，不信任扩展名或 `Content-Type`。

```mermaid
flowchart TD
    accTitle: 输入如何切成可定位的 part
    A([上传 bytes]):::entry --> B{真实类型}:::core
    B -->|文本| T[解码与切块]:::core
    B -->|媒体| M[抽帧或分窗]:::core
    B -->|文档| D[[转换与拆分]]:::async
    T --> P[/定位输入列表/]:::store
    M --> P
    D --> P
```

**读图提示：** `detect_modality` 在文档解析前运行，这样缓存命中时能跳过图片缩放和视频解码。`preprocess_parts_named` 是公共入口；一个 part 持有 `LocatorMap`，把局部偏移映射回页、slide、sheet、单元格或归档文件。

| 输入类型 | 处理 | 输出 | 失败行为 |
|---|---|---|---|
| 普通文本 | 解码、切块 | 单 part，带字符范围 | 空输入或损坏字节报错 |
| 表格/结构化 | 逐行解析，必要时诱导 schema | 表格 chunk | 结构损坏时拒绝或记 warning |
| 文档/归档 | `oa-convert` 拆分 | 多个 part，各带文件与定位 | 单成员失败可跳过，全部失败才整体失败 |
| 图片/音频/视频 | 降采样、分窗、抽帧 | 带帧号或时间戳的 chunk | 同步时长超限拒绝；缺 `ffmpeg` 由部署负责 |
| 代码/聊天/日历等 | 确定性读取 | `prebuilt` IR | 解析失败按错误返回 |

**部分成功：** 预处理在 `spawn_blocking` 中运行，避免阻塞 CPU 与 IO 拖住 executor。归档内单文件失败可记 warning 并跳过；warnings 与 file 最终进入 `meta.warnings` 和 provenance。

```rust
// src/preprocess/mod.rs 的 LocatedInput；节选，字段注释为讲解补充
pub struct LocatedInput {
    pub input: PreprocessedInput,
    pub locator: Option<LocatorMap>,     // 把 part 内偏移映射回源位置
    pub title: Option<String>,
    pub prebuilt: Option<Prebuilt>,      // 确定性读取已经产出 IR，不再调策略
    pub file: Option<String>,            // 归档中的哪个文件
    pub warnings: Vec<String>,           // 问题进入 meta.warnings
}

pub struct PreprocessedInput {
    pub modality: Modality,
    pub detected_mime: String,
    pub chunks: Vec<MultimodalChunk>,
    // ... table_name 等字段省略
}
```

关键是“位置与内容一起走”：每块内容自带 `Provenance`，图像带帧号，文本带字符区间，文档 part 把局部偏移映回全局位置。代价是转换层复杂，`documents` feature 也会增大二进制。

**设计与实践：预处理子系统**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 组件层 | 先验证真实类型，再选最便宜的 reader | 省掉昂贵模型调用；代价是维护多格式解析器 | 构造扩展名 `.txt` 但内容是 PNG 的文件，检测结果必须是图片 |
| 子系统层 | 定位信息与内容同路进入 IR | 没有定位的 chunk 不应伪装成有证据；代价是字段与转换较多 | 多 part 输入中一个成员损坏，结果应有 warning 且其余事实仍可输出 |

### Schema 与选项：把能力差异编入请求

**Schema 与选项**解决“同一服务如何接受不同严格度、输出格式和扩展能力”的问题。`ExtractionOptions` 是请求级契约，`OntologySchema` 描述类型、关系、约束与保存的查询；未知顶层 key 会被拒绝。

```mermaid
flowchart TD
    accTitle: 请求选项如何约束执行路径
    A([options 与 schema]):::entry --> B{选项校验}:::core
    B -->|失败| X[拒绝请求]:::danger
    B -->|通过| C{schema 模式}:::core
    C -->|strict| D[必须有 schema]:::warn
    C -->|hybrid| D
    C -->|auto| E[可无 schema]:::ok
    D --> F([进入策略与缓存键]):::ok
    E --> F
```

**读图提示：** strict 与 hybrid 强制要求 `ontology_schema`，auto 允许空 schema；三者有 schema 时都会调用 `schema.validate()`。请求形状正确并不等于抽取结果正确，后者还要靠策略与 Verifier。

| 模式 | 请求要求 | 策略可见性 | 典型用途 | 主要风险 |
|---|---|---|---|---|
| `strict` | 必须有合法 schema | 看到 schema，受类型与约束限制 | 已知业务模型、入库 | 新概念可能被拒绝或 held |
| `hybrid` | 必须有合法 schema | 结合 schema 与自由抽取 | 在既有模型上发现新类型 | 需审查 proposed extensions |
| `auto` | 可无 schema | 由输入诱导或自由抽取 | 探索性分析 | 结果更依赖策略与模型 |

**一个容易误读的点：** `execution_mode` 的 `select_route` 在 `schema_driven` 路径中；默认 `grounded_v17` 的 Snippet/Independent/Coherent 是另一条路由。==策略路由与执行模式不能混用。==

```rust
// src/schema/mod.rs 的 ExtractionOptions::validate；节选，注释为讲解补充
match self.schema_mode {
    SchemaMode::Strict | SchemaMode::Hybrid => {
        let schema = self.ontology_schema.as_ref().ok_or_else(|| {
            // strict 与 hybrid 没有 schema 就无法执行约束，必须在调用模型前拒绝。
            EngineError::InvalidSchema(format!(
                "ontology_schema is required when schema_mode is '{}'",
                self.schema_mode.as_str()
            ))
        })?;
        schema.validate()?;
    }
    SchemaMode::Auto => {
        if let Some(ref schema) = self.ontology_schema {
            schema.validate()?;
        }
    }
}
```

这段校验守住“模式与输入一致”的契约；代价是 strict 模式会被 schema 限制，无法发现 schema 之外的实体。缓存键还会把 schema hash 与 mode 编入，因此改动约束不会复用旧结果。

**设计与实践：Schema 与选项**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 组件层 | 能改变输出语义的选项必须显式建模 | 新能力加选项而不是改默认行为；代价是选项结构变复杂 | 空 schema 配 strict 应返回 schema 错误，且不发生 Provider 调用 |
| 子系统层 | 严格度与输出格式是独立维度 | 只支持一种模式可简化；但未来接多下游时先保留格式维度 | 同一文本切换 `schema_mode` 与 `output_format`，缓存必须未命中 |

### 策略与 Provider：把模型差异挡在 trait 后面

**策略子系统**从预处理输入提出候选图，**Provider 子系统**与模型服务通信。==策略输入是 part，输出必须是 IR。== 两者经 `PipelineContext` 解耦：策略拿到的是 trait 对象、AI 信号量、指标与文件名。

```mermaid
classDiagram
    accTitle: 策略与 Provider 的可替换接口
    class ExtractionStrategy {
        <<interface>>
        +name() String
        +extract(input, options, ctx) Result
        +extract_json_direct(input, options, ctx) Result
    }
    class GroundedV17Strategy
    class CommandStrategy
    class ModelProvider {
        <<interface>>
        +name() String
        +complete(req) Result
        +decide_structured(req) Result
    }
    class OpenRouterProvider
    class OfflineProvider
    class PipelineContext {
        +provider Arc~ModelProvider~
        +ai_semaphore Arc~Semaphore~
    }
    ExtractionStrategy <|.. GroundedV17Strategy
    ExtractionStrategy <|.. CommandStrategy
    ModelProvider <|.. OpenRouterProvider
    ModelProvider <|.. OfflineProvider
    ExtractionStrategy ..> PipelineContext
```

**读图提示：** 图上的继承都是 trait 实现，只有 `PipelineContext` 对 `ModelProvider` 是组合。`GroundedV17Strategy::extract` 先 `backbone::route`，再按 `schema_driven::handles` 分流；否则进入 `extract_tuned`，最后 `backbone::relabel`。

| 用法 | 触发条件 | 关键行为 | 失败归属 |
|---|---|---|---|
| 默认策略 | 未指定或 `grounded_v17` | 路由、视图与决策模型融合 | 模型错误向上抛，缺失可能进入 held |
| schema-driven | `schema_driven::handles` 为真 | schema 驱动抽取与恢复 | schema 违规或模型错误 |
| 插件策略 | 按注册名选择 | 子进程 JSON 协议 | 超时、坏 JSON、非零退出均失败请求 |
| 离线 Provider | 默认 `offline` 或显式选择 | 表格与确定性读取 | 需要模型时明确失败 |
| OpenRouter | 默认或显式选择 | completion 与结构化决策 | 网络、key、模型错误 |

**失败边界：** `TruncationWatch` 记录模型使用与截断；策略没有处理 token 上限时，结果标为 `partial` 并写 warning。默认注册 OpenRouter 与 offline；配置可加入 Ollama 或兼容服务。

```rust
// src/pipeline/plugin.rs 的 run_command；节选，注释为讲解补充
let (out, err, status) = match tokio::time::timeout(
    Duration::from_secs(cfg.timeout_secs), all,
).await {
    Ok(r) => r,
    Err(_) => {
        // 超时必须终止子进程并失败请求，不能留下仍在写 stdout 的进程。
        return Err(EngineError::Internal(format!(
            "{role} '{}' timed out after {}s", cfg.name, cfg.timeout_secs
        )));
    }
};
if !status.success() {
    return Err(EngineError::Internal(format!(
        "{role} '{}' exited with {status}", cfg.name
    )));
}
```

`run_command` 同时读取 stdin、stdout 与 stderr，避免大请求把管道写满；stdout 超过 64 MiB 会拒绝。`CommandStrategy` 的结果仍进入统一后置检查，因此插件不能绕过 schema 与 held 迁移。

**设计与实践：策略与 Provider**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 组件层 | 策略只能提出候选，Provider 只能返回响应 | 换供应商不改业务；代价是多一层注册与上下文 | mock Provider 记录调用数，同一输入换策略名应命中不同实现 |
| 子系统层 | 模型差异被 trait 隔离，证据规则留在引擎 | 只有内部算法时用进程内 trait 更简单 | 截断响应必须产生 `partial` 或策略自行拆分，不能静默丢事实 |

### IR、证据模型与 Verifier：谁有权接受事实

**IR 子系统**回答事实如何表示，**Verifier 子系统**回答谁有权把它标为接受。`OntologyIR` 不只持有实体和关系，还携带 schema、held、passages、来源和 meta；`Provenance` 统一表达文本、图片、音视频与文档位置。

```mermaid
classDiagram
    accTitle: IR 与验证器的核心类型
    class OntologyIR {
        +entities Vec~Entity~
        +relations Vec~Relation~
        +held Vec~HeldFact~
        +meta ExtractionMeta
    }
    class Provenance {
        +modality Modality
        +char_start Option~usize~
        +evidence Option~String~
        +verified Option~bool~
    }
    class HeldFact {
        +kind String
        +reason HeldReason
        +name String
    }
    class Verifier {
        <<interface>>
        +verify(source, claims) Result
    }
    class ExactVerifier
    class FuzzyVerifier
    class OffVerifier
    class CommandVerifier
    OntologyIR "1" *-- "many" HeldFact
    OntologyIR "1" *-- "many" Provenance
    Verifier <|.. ExactVerifier
    Verifier <|.. FuzzyVerifier
    Verifier <|.. OffVerifier
    Verifier <|.. CommandVerifier
```

**读图提示：** 一个实体或关系可以带多个 provenance；`HeldFact` 与 `Provenance` 都是 IR 的组成部分。`ExactVerifier` 保留策略自己的 verdict，`FuzzyVerifier` 会重新检查已接受事实和 `evidence_not_found` 候选；`Verifier` 只返回 verdict，不直接改 IR。

```mermaid
sequenceDiagram
  accTitle: 事实如何依次通过校验
  participant N0 as "策略"
  participant N1 as "引擎"
  participant N2 as "Post::run"
  participant N3 as "Verifier"
  participant N4 as "finish"
  N0 ->> N1 : 产出 IR
  N1 ->> N2 : 方向检查 lineage 截断
  N2 ->> N3 : 调用
  N2 ->> N4 : 最后处理 known entities
```

**调用顺序：** 策略产出 IR 后，引擎做方向检查、lineage、截断标记，再由 `Post::run` 调用 Verifier，最后 `finish` 处理 known entities 与序列化。`apply` 先拒绝再提升 held；端点被拒则关系也 held。

```rust
// src/pipeline/verifier.rs 的 apply；节选，注释为讲解补充
for (i, mut e) in std::mem::take(&mut ir.entities).into_iter().enumerate() {
    match verdicts.get(&format!("e{i}")) {
        Some(v) if !v.accept => {
            held_new.push(HeldFact {
                ends: Default::default(),
                kind: "entity".into(),
                fact_type: e.entity_type.clone(),
                name: e.display_name().unwrap_or_else(|| e.id.clone()),
                reason: HeldReason::EvidenceNotFound,
                confidence: e.confidence,
                provenance: e.provenance.first().cloned(),
                detail: Some(detail(v)),
            });
            rejected_entities.insert(e.id);
        }
        Some(_) => {
            // 只有被明确接受的实体才更新 accepted_by，没有 verdict 的保持原状。
            let l = e.lineage.get_or_insert_with(|| Box::new(lineage.clone()));
            l.accepted_by = check.clone();
            keep_e.push(e);
        }
        None => keep_e.push(e),
    }
}
```

被拒绝的实体不是删除，而是带着名称、类型、provenance 与 verifier 原因进入 held。

::principle[拒绝项进入 held 而不是被静默删除]

这使下游能审查“模型曾提出过什么”。但 held 不是正确性证明，它只表示“这次判断没有放行”。

**设计与实践：IR 与验证**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 组件层 | 接受与拒绝都写结构化字段，保留来源 | 比 `errors: Vec<String>` 更易审计；代价是类型与序列化更复杂 | 假引文实体进入 held，且带 `reason` 与 verifier 细节 |
| 子系统层 | 拒绝关系时连带检查端点，避免悬空边 | 最小实现可先只做 schema 校验，但必须保留 held | 拒绝某实体后，引用它的关系应进入 held 而非留在图里 |

### 序列化与 loss report：一图多写，损失可计量

**序列化子系统**把 IR 投影为七种输出。`Post::run` 决定事实状态，`finish` 处理 known entities 与 schema，`serializer` 只读 IR；`loss report` 从输出反读，统计来源位置、引文、时间限定与继承的保留数。

```mermaid
flowchart TD
    accTitle: IR 到不同输出格式的投影
    A([OntologyIR]):::entry --> B{是否图格式}:::core
    B -->|是| C[property_graph]:::core
    B -->|否| D{目标生态}:::core
    D -->|RDF| E[RDF 输出]:::core
    D -->|MCP| F[MCP 记录]:::core
    D -->|文件| G[CSV 与 GraphML]:::core
    D -->|文档| H[Mermaid 输出]:::core
```

**读图提示：** 除以 `property_graph` 时，n 元关系会先具体化为中间节点；property_graph 有保留 `roles` 的直接路径。文本格式会走 envelope，HTTP 可把单文本内容解包成原始文本，gRPC 保留 envelope。

| 格式 | 适合的下游 | 主要损失边界 |
|---|---|---|
| `property_graph` | 直接消费 IR、Meta Ontology Lean | 大图内存占用需评估 |
| `json_ld`、`turtle` | RDF 工具与 SPARQL | context、base IRI 与当前事实语义需核对 |
| `auto_ontology_mcp` | Auto Ontology MCP | 记录级 `_locator` 与 `_evidence` 不覆盖所有关系细节 |
| `neo4j_csv` | Neo4j 导入 | 多文件 envelope 与 OGS 模型 |
| `graphml`、`mermaid` | yEd、Gephi、文档评审 | 文本属性或引文会受格式容量限制 |

**loss report：** 在 `tests/provenance_formats.rs` 的用例里，同一 IR 写成 `mermaid` 时位置保留 4/4、引文 0/4，`lossless=false`；`auto_ontology_mcp` 保留位置 2/4、引文 3/4。::success[用输出反读验证来源是否保留]

结论只覆盖该测试构造的 IR，不代表任意图无损。

```rust
// src/serializer/mod.rs 的 write_body；节选，注释为讲解补充
if format != OutputFormat::PropertyGraph {
    // 非 property_graph 输出把 n 元关系具体化，再交给各格式 writer。
    nary::reify(&mut ir, format);
}
match format {
    OutputFormat::PropertyGraph => property_graph::write_consuming_with_lineage(ir, lineage, out),
    OutputFormat::JsonLd => json_ld::write(ir, base, out),
    OutputFormat::AutoOntologyMcp => auto_ontology_mcp::write(ir, aom, out),
    OutputFormat::Neo4jCsv => { /* 多文件 envelope 写入 */ }
    _ => { /* Turtle、GraphML、Mermaid 的文本分支 */ }
}
```

格式分支会改变内存形态：property_graph 可以消费 IR 边写边释放，其他格式需要先具体化 n 元关系。代价是同一事实在不同格式中结构不同，必须有契约测试守住。

**设计与实践：序列化**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 组件层 | 序列化不重新判定真伪，只负责投影 | 一种 IR 多下游；代价是格式差异要显式测试 | 同一 IR 写两种格式，比较位置与引文保留数 |
| 子系统层 | 损失可计量，不用“看起来完整”代替验证 | 只服务一种下游可省 loss report；但无法回答丢了什么 | Mermaid 用例应报告引文丢失，不能误报 `lossless=true` |

### 任务运行时：spool、状态与取消

**任务运行时**解决大文件不能一次读入内存，又需要后台执行、状态查询、取消与清理的问题。`JobManager` 持有内存任务表、本地 spool、worker 信号量、队列上限与 TTL。

```mermaid
stateDiagram-v2
    accTitle: 异步任务生命周期与资源释放
    [*] --> 排队中
    排队中 --> 预处理中: 取得名额
    预处理中 --> 抽取中: 读入完成
    抽取中 --> 合并中: 抽取返回
    合并中 --> 已完成: 保存结果
    抽取中 --> 已失败: 运行失败
    合并中 --> 已失败: 收尾失败
    排队中 --> 已取消: 客户端取消
    预处理中 --> 已取消: 取消信号
    抽取中 --> 已取消: 取消信号
    已完成 --> [*]: TTL 清理
    已失败 --> [*]: TTL 清理
    已取消 --> [*]: TTL 清理
```

**状态矩阵：**

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
|---|---|---|---|
| `queued` | 创建任务成功 | 尚未占用 worker | 查状态、取消、等待 |
| `preprocessing` | 取得信号量并读 spool | 状态更新并广播 | 查状态、取消 |
| `extracting` | 调用 `extract_internal` | 取消通过 `select!` 观察 | 查状态、取消 |
| `merging` | 抽取返回后，进入收尾 | 结果尚未写入 JobRecord | 查状态、取消 |
| `completed` | 保存结果 | 结果可读，spool 已移除 | 读结果、等待 TTL |
| `failed` | 错误、读盘失败或 panic | `error` 有原因，spool 清理 | 查状态、等待 TTL |
| `cancelled` | 客户端取消或 worker 观察取消 | 终态，不能取结果 | 查状态、等待 TTL |

**边界：** 取消不等于远程模型请求已停止；worker 观察到取消后退出，但已经发出的 Provider 网络调用是否被取消，材料未说明。::warning[进程重启后 Job 记录无法恢复]

任务元数据与结果都在内存中，进程重启后不能恢复，也不能跨实例查询。

```rust
// src/api/mod.rs 的 worker；节选，注释为讲解补充
let outcome = tokio::select! {
    _ = &mut cancel_rx => {
        // 取消分支先于结果提交，已取消任务不能留下 completed 结果。
        crate::jobs::remove_spool_file(Some(spool_path));
        return;
    }
    res = work => res,
};
match outcome {
    Ok(bytes) => {
        engine.jobs.update_progress(&jid, JobState::Merging, 0.9, "finalizing").await;
        engine.jobs.complete_job_bytes(&jid, bytes).await;
    }
    Err(e) => engine.jobs.fail_job(&jid, e.to_string()).await,
}
```

测试 `tests/api_http_grpc.rs` 验证了上传、轮询、读取结果、损坏输入失败、取消，以及 spool 目录最终为空。`JobManager` 的 TTL reaper 每 60 秒运行，清理过期终态记录；它不清理仍在排队的任务。

**设计与实践：任务运行时**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 组件层 | 大 payload 落盘，轻状态与结果留内存 | 控制峰值内存并支持取消；代价是磁盘与清理逻辑 | 队列满返回 429 且无新 spool；取消后结果不可读 |
| 子系统层 | 终态只写一次，spool 有明确清理路径 | 单实例够用；需要跨重启时改用外部队列与持久化表 | 重启后旧 `job_id` 不存在；TTL 后记录与 spool 被清理 |

### 插件扩展：按名字选择，不接收任意路径

**插件扩展**让用户用自己的算法，但复用缓存、证据检查和输出格式。配置里的 `[[strategies]]` 把名称映射到命令、超时、描述与环境；请求只能按注册名选择，不能传任意路径。

```mermaid
flowchart TD
    accTitle: 外部插件的受控接入边界
    A([请求按名选策略]):::entry --> B{名称已注册}:::core
    B -->|否| X[拒绝请求]:::danger
    B -->|是| C[[启动子进程]]:::async
    C --> D[/stdin 请求/]:::core
    D --> E[stdout 结果]:::warn
    E --> F{解析与检查}:::core
    F -->|失败| X
    F -->|通过| G([IR 与 held]):::ok
```

**读图提示：** 请求结构由 `build_request` 生成，包含 `protocol`、`strategy`、`filename`、`modality`、`schema` 与 `chunks`；响应经 `PluginResponse` 反序列化，再由 `finish_response` 做证据与 schema 检查。::warning[插件进程不是安全边界]

**风险边界：** `run_command` 默认 300 秒超时、64 MiB stdout 上限，用 `kill_on_drop(true)` 终止超时子进程，并同时读取三条管道。插件省略 `evidence` 时，`verify_provenance` 无可查引文，需额外加非空检查。

```rust
// src/pipeline/plugin.rs 的 build_request；节选，注释为讲解补充
json!({
    "protocol": PROTOCOL_VERSION,
    "strategy": strategy,
    "filename": filename,
    "modality": input.modality,
    "mime_type": input.detected_mime,
    "schema_mode": options.schema_mode,
    "schema": options.ontology_schema,
    "chunks": chunks, // 每个 chunk 带 text/images/audio 与 provenance
})
```

协议用 JSON 而非语言 SDK，Python、Node 或编译型程序都能接入；代价是 base64 放大媒体载荷、每个 part 一次进程启动。插件结果仍经过统一后置层，因此不能绕过 schema 与 held 迁移。

**设计与实践：插件扩展**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 组件层 | 名称解析与执行路径分离，结果回到统一验证 | 跨语言扩展；代价是进程开销与无沙箱 | 坏 JSON、非零退出、超时、无 evidence 四种结果分别断言 |
| 子系统层 | 插件是扩展边界，不是信任边界 | 只有内部算法时用 trait 更简单；不可信插件需 OS 沙箱 | 无 evidence 事实当前会被接受，测试应暴露这一点并推动加检查 |

## 核心运行链路

### 链路一：HTTP 同步提取与缓存命中

以 `architecture_meeting.txt` 为例，请求从 `POST /v1/ontology/extract` 进入，HTTP 层读取 `file` 与 `options` 后调用 `extract_sync_json_bytes`。引擎在预处理前构造缓存键，命中即跳过重型处理与模型调用。

```mermaid
sequenceDiagram
    accTitle: HTTP 同步请求从缓存命中到响应
    participant C as 客户端
    participant H as HTTP 层
    participant E as 引擎
    participant K as 缓存
    participant S as 预处理与策略
    C->>H: 上传文件与 options
    H->>E: extract_sync_json_bytes
    E->>K: 查询缓存键
    alt 命中
        K-->>E: 返回 JSON bytes
    else 未命中
        E->>S: 预处理与策略
        S-->>E: IR 或 direct JSON
        E->>K: 写入结果
    end
    E-->>H: 结果 bytes
    H-->>C: JSON 或文本响应
```

**读图提示：** 缓存命中线不进入预处理与策略，但缓存键包含内容 hash、schema hash、模式、策略、Provider、模型、输出格式与请求级选项摘要。因此换 schema、格式、模型、`source_uri` 或验证器都会产生不同键。

**状态提交点：** 同步路径没有 Job 状态；真正提交点是结果写入缓存和 HTTP 写回客户端。缓存是进程内 LRU，进程退出即丢失；缓存未命中后的失败不会写入缓存。

```rust
// src/api/mod.rs 的 store_finished；节选，注释为讲解补充
fn store_finished(&self, cache_key: String, finished: Finished) -> Bytes {
    if finished.streamed {
        return finished.bytes;
    }
    let Some(report) = finished.report else {
        return self.store(cache_key, finished.bytes);
    };
    let report = serde_json::to_value(&report).unwrap_or(Value::Null);
    // loss report 与主结果分开缓存，命中主结果不会错误复用旧报告。
    if self.cache.enabled() && !cache_key.is_empty() {
        self.cache.insert(
            loss_report_key(&cache_key),
            Bytes::from(serde_json::to_vec(&report).unwrap_or_default()),
        );
    }
    let bytes = self.store(cache_key, finished.bytes);
    let raw = serde_json::to_vec(&report).unwrap_or_default();
    if let Some(out) =
        json_bytes::edit_meta(&bytes, &[MetaEdit::Set("loss_report", &raw)], true)
    {
        return Bytes::from(out);
    }
    // 非对象 meta 的兜底路径略；它仍会尝试用 JSON 树挂上报告。
    bytes
}
```

这段代码守住“报告与主结果分开缓存”的边界；`mark_cache_hit` 会把命中结果标为 `cache_hit=true`、`elapsed_ms=0`。

**设计与实践：同步链路**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 组件层 | 缓存存序列化 bytes，键覆盖影响输出的选项 | 命中快；代价是键维护必须完整 | 只改输出格式或 source_uri，第二次请求必须未命中 |
| 子系统层 | 缓存是进程内优化，不是事实存储 | 开发期可关闭缓存；生产期不能把它当审计库 | 同一请求第二次命中且 `meta.cache_hit=true`，首次为 false |

### 链路二：大文件 Job 的上传与取消

同一份会议纪要超过同步上限后，HTTP handler 逐块写 spool；`JobManager` 保存状态，后台 worker 读取 spool 并调用 `extract_internal`。结果存入 `JobRecord`，取消通过 oneshot 通知 worker。

```mermaid
sequenceDiagram
    accTitle: 大文件任务从上传到完成或取消
    box 本机
        participant H as HTTP 层
        participant E as 引擎
        participant J as JobManager
        participant W as Worker
        participant F as spool 文件
    end
    H->>E: 检查队列上限
    H->>F: 分块写入上传
    H->>E: submit_spooled_job
    E->>J: create_job 返回 queued
    E->>W: spawn 后台任务
    W->>F: 读取 spool
    W->>J: 更新状态
    alt 正常完成
        W->>J: completed 并保存结果
    else 取消或失败
        W->>J: cancelled 或 failed
        W->>F: 删除 spool
    end
```

**读图提示：** 队列容量在写 spool 前和 `create_job` 时各检查一次：前者避免浪费磁盘写，后者避免并发提交超卖。同步请求用 `request_semaphore`，异步任务用 `worker_semaphore`，两者不是同一把锁。

**结果可见性：** `get_result_bytes` 只在 `completed` 时返回结果；`failed` 与 `cancelled` 返回不可处理错误，未完成返回未完成错误。取消、完成、失败都会尝试删除 spool，TTL reaper 只清理终态记录。

```rust
// src/jobs/mod.rs 的 JobManager 与 get_result_bytes；节选，注释为讲解补充
pub struct JobManager {
    jobs: RwLock<HashMap<String, JobRecord>>, // 进程内唯一来源，不持久化
    spool_dir: PathBuf,
    worker_semaphore: Arc<Semaphore>,
    max_queued_jobs: usize,
    ttl: Duration,                           // 只对终态任务计时
}

pub async fn get_result_bytes(&self, job_id: &str) -> Result<(Bytes, OutputFormat)> {
    let jobs = self.jobs.read().await;
    let rec = jobs.get(job_id).ok_or_else(|| EngineError::NotFound(
        format!("job '{job_id}' not found"),
    ))?;
    match rec.status.status {
        JobState::Completed => rec.result.clone().map(|b| (b, rec.output_format))
            .ok_or_else(|| EngineError::Internal("completed job missing result".into())),
        JobState::Failed => Err(EngineError::UnprocessableEntity(
            rec.status.error.clone().unwrap_or_else(|| "job failed".into()))),
        JobState::Cancelled => Err(EngineError::UnprocessableEntity("job was cancelled".into())),
        _ => Err(EngineError::BadRequest("job is not completed yet".into())),
    }
}
```

这段代码把状态与结果锁在同一读锁里，避免调用方读到“状态已完成但结果为空”的中间态；代价是所有状态读取竞争同一把异步读写锁。`complete_job_bytes`、`fail_job` 和 `cancel_job` 都先检查终态。

**设计与实践：异步任务链路**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 组件层 | 任务终态唯一，spool 有清理路径 | 取消必须先于结果提交；代价是状态机与锁 | 先取消再等 worker 返回，结果仍不可读 |
| 子系统层 | 上传与执行解耦，worker 受独立并发控制 | 单实例可省外部队列；多实例必须外置状态 | 队列满是 429 且 spool 不新增；最终 spool 目录为空 |

### 链路三：gRPC 分块上传与 Watch

```mermaid
sequenceDiagram
  accTitle: gRPC 上传与 Watch 如何推送
  participant N0 as "SubmitExtractionJob"
  participant N1 as "Metadata/ChunkData 流"
  participant N2 as "spool"
  participant N3 as "WatchJob"
  participant N4 as "快照"
  participant N5 as "广播更新"
  N1 ->> N0 : 传入
  N0 ->> N2 : 写入并校验大小
  N0 ->> N3 : 上传完成后
  N3 ->> N4 : 先发
  N3 ->> N5 : 再转发
```

同一文件改走 gRPC 时，`SubmitExtractionJob` 接收 `Metadata` 与 `ChunkData` 流，写入 spool 并校验大小；上传后返回初始状态，`WatchJob` 先发快照，再转发广播更新。

```mermaid
sequenceDiagram
    accTitle: gRPC 上传、状态订阅与结果读取
    participant C as gRPC 客户端
    participant S as gRPC 服务
    participant J as JobManager
    participant W as Worker
    C->>S: Metadata 与 ChunkData 流
    S->>S: 写 spool 并校验大小
    S->>J: submit_spooled_job
    J-->>S: 初始 queued
    S-->>C: 返回初始状态
    C->>S: WatchJob
    S->>J: 订阅初始快照
    W-->>J: 状态更新并广播
    J-->>S: 状态事件
    S-->>C: 状态流
    C->>S: GetJobResult
    S-->>C: 结果与元数据
```

**读图提示：** 上传流和状态流是两个独立 RPC；上传结束拿到的是初始状态，不是结果。测试 `test_grpc_sync_and_streaming_watch_job` 覆盖同步抽取、分块提交、循环读取 `WatchJob` 直到 completed，以及读取结果。

**失败与恢复：** 流错误、选项错误、超限、写入或 flush 失败、空数据都会清理 spool 并返回 gRPC status。`WatchJob` 发送订阅时快照，再在终态结束。

```rust
// proto/ontology.proto 的上传与状态流；节选
service OntologyService {
  rpc ExtractOntology (ExtractOntologyRequest) returns (ExtractOntologyResponse);
  rpc SubmitExtractionJob (stream SubmitJobChunk) returns (JobStatusResponse);
  rpc WatchJob (JobIdRequest) returns (stream JobStatusResponse);
  rpc GetJobResult (JobIdRequest) returns (ExtractOntologyResponse);
  rpc CancelJob (JobIdRequest) returns (JobStatusResponse);
}

message SubmitJobChunk {
  oneof payload {
    JobMetadata metadata = 1;
    bytes chunk_data = 2;
  }
}
```

协议只约束消息形状，不约束 Metadata 必须在前；顺序由实现处理。状态字段是普通字符串而不是 enum，客户端遇到未知状态应继续观察或报错，不能假设只有当前七种。

**设计与实践：gRPC 链路**

| 层次 | 核心设计与不变量 | 可迁移实践与代价 | 最小契约与边界测试 |
|---|---|---|---|
| 组件层 | 流式上传只负责写 spool，服务不复制任务语义 | 先拿 `job_id` 再观察；代价是客户端要处理两个 RPC | 只有 Metadata 没有 ChunkData 应报错且无 spool |
| 子系统层 | 状态订阅有初始快照，终态结束 | 不做 Watch 可用轮询替代；代价是延迟与请求量 | 正常流最终应收到 completed，且结果可读 |

## 关键机制与设计取舍

### 机制：缓存键必须覆盖全部输出语义

读图目标：确认一次缓存命中在什么条件下可以安全跳过预处理与模型调用。

```mermaid
flowchart TD
    accTitle: 缓存键的组成维度
    A([内容哈希]):::core --> K{{组合缓存键}}:::core
    B([schema 与模式]):::core --> K
    C([策略与模型]):::core --> K
    D([输出格式]):::core --> K
    E([请求选项摘要]):::core --> K
    K -->|命中| H([返回旧结果]):::ok
    K -->|未命中| X([执行完整抽取]):::async
```

**读图提示：** 五个维度少一个都可能让错误结果命中旧键。`ContentCache::compute_key` 串入内容 hash、schema hash、模式、策略、Provider、模型、输出格式与请求摘要；`cache_digest()` 将 schema、Provider、策略、Verifier 等“在别处编键”的字段排除，再 canonical 序列化其余选项。

**边界与取舍：** 缓存用 `Mutex<HashMap<String, Bytes>>` 加 `VecDeque` 做 LRU，容量为 0 时关闭；命中返回共享 `Bytes`，不复制 JSON。

::warning[缓存键遗漏会让旧结果被错误复用]

它缓存的是序列化结果，不是 IR，所以命中后无法重新验证；这正是策略、Verifier、schema 必须进键的原因。

```rust
// src/cache/mod.rs 的 compute_key；节选，注释为讲解补充
pub fn compute_key(
    content_hash: &str, schema_hash: &str, mode: SchemaMode, strategy: &str,
    provider: &str, model: &str, output_format: OutputFormat, request: &str,
) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(content_hash.as_bytes());
    hasher.update(b"|");
    hasher.update(schema_hash.as_bytes());
    hasher.update(b"|");
    hasher.update(mode.as_str().as_bytes());
    hasher.update(b"|");
    hasher.update(strategy.as_bytes());
    hasher.update(b"|");
    hasher.update(provider.as_bytes());
    hasher.update(b"|");
    hasher.update(model.as_bytes());
    hasher.update(b"|");
    hasher.update(output_format.as_str().as_bytes());
    hasher.update(b"|");
    hasher.update(request.as_bytes());
    hasher.finalize().to_hex().to_string()
}
```

`cache_digest()` 的穷举解构是编译期契约：新增字段不归类，编译器先失败；测试检查每个影响输出的选项都会改变 digest，且对象键顺序不影响结果。

==影响输出的选项必须全部进入缓存键。==

**设计与实践：缓存键**

迁移时把“影响输出的选项”显式建模并纳入键，比直接哈希整个请求安全；代价是每加字段要维护分类。更简单的替代是关闭缓存，开发期最安全。边界测试是保持文件不变，逐项切换 schema、策略、模型、格式，断言每次都未命中。

### 机制：held 与逐事实 lineage

读图目标：看清候选事实何时从接受变成 held，以及谁有权写这个状态。

```mermaid
flowchart TD
    accTitle: 候选事实的接受与拒绝路径
    A([策略候选事实]):::entry --> B{有可核验引文}:::core
    B -->|否| C[进入 held 并注明原因]:::danger
    B -->|是| D{符合 strict schema}:::core
    D -->|否| C
    D -->|是| E{端点实体存在}:::core
    E -->|否| C
    E -->|是| F([接受并写 lineage]):::ok
```

**读图提示：** 这张图混合策略内检查与引擎后置检查：`finish_response` 对插件做引文与 schema 检查，`apply` 对文本事实做 Verifier 接受或拒绝。`ExactVerifier` 保留策略 verdict，因此引擎不总是重新检查“引文是否存在”；插件没有提供引文时，这一层也不会补。

**因果与风险：** 拒绝项进入 held 而非删除，让下游看到“提出过什么、为何未接受”。`HeldReason` 与 `FactLineage` 记录原因和放行者；但 lineage 不等于语义正确，也不替代事实核查。

```rust
// src/ir/mod.rs 的 Provenance 与 FactLineage；节选，注释为讲解补充
pub struct Provenance {
    pub modality: Modality,
    pub char_start: Option<usize>,
    pub char_end: Option<usize>,
    pub frame_index: Option<usize>,
    pub evidence: Option<String>,
    pub verified: Option<bool>,   // 确定性检查是否匹配到引文
    // ... bbox 与 DocLocator 等字段省略
}

pub struct FactLineage {
    pub source_blake3: String,    // 绑定这次输入
    pub strategy: String,
    pub models: Vec<String>,
    pub accepted_by: String,      // 哪个 Verifier 放行
    // ... derived_from 等字段省略
}
```

`HeldFact` 保留 `kind`、`fact_type`、`name`、`reason`、`confidence`、provenance 与 `detail`。`tests/plugin_strategy.rs` 验证假引文、schema 违规与悬空关系进入 held。

**设计与实践：held 与 lineage**

最值得迁移的是“拒绝信息与接受信息同样结构化”。最小实现保留 `reason` 枚举、原事实与来源；测试用真实实体与幻觉实体，前者进 entities，后者进 held，再换宽容 Verifier 断言可恢复。

### 机制：同步阈值与磁盘 spool 的任务分流

读图目标：理解同一引擎为什么需要两套资源边界，以及状态由谁写。

```mermaid
flowchart TD
    accTitle: 同步与异步的资源边界
    A([请求到达]):::entry --> B{超过同步限额}:::core
    B -->|是| D[(spool 任务与文件)]:::store
    B -->|否| C([同步返回结果]):::ok
    D --> H[[Worker 消费]]:::async
    H --> I{完成或取消}
    I -->|完成| J([保存结果]):::ok
    I -->|取消或失败| K([清理 spool]):::danger
```

**读图提示：** 同步请求用 `request_semaphore`，后台任务用 `worker_semaphore`，因此大文件任务不会占满同步请求名额。上传前检查 `can_accept`，写完后 `create_job` 再在写锁内检查一次；worker 通过 `update_progress` 写中间态，通过 `complete_job_bytes` 或 `fail_job` 写终态。

**取舍与复现：** ==大文件用磁盘 spool 换内存可控。== 代价是本地磁盘依赖、清理逻辑与重启后的孤儿 spool。材料未说明 Job 级 wall-clock 超时；`timeout_secs` 只在插件配置中出现，TTL 只在终态后生效。

```rust
// src/jobs/mod.rs 的 JobState；节选，注释为讲解补充
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobState {
    Queued, Preprocessing, Extracting, Merging,
    Completed, Failed, Cancelled,
}

impl JobState {
    pub fn is_terminal(&self) -> bool {
        // 只有这三个终态允许被 TTL 清理，也禁止再写结果。
        matches!(self, JobState::Completed | JobState::Failed | JobState::Cancelled)
    }
}
```

`is_terminal()` 只把 Completed、Failed、Cancelled 归为终态；`max_queued_jobs` 限制活跃任务，`cleanup_expired` 只清理 `completed_at` 早于 TTL 的记录。

**设计与实践：任务分流**

保留异步时，最小契约是终态单向迁移、spool 唯一所有权、取消不可被完成覆盖；`WatchJob` 可先用轮询替代。测试队列满返回 429 且无 spool 泄漏，以及取消与返回并发时只有一个终态。

### 机制：grounded_v17 的策略路由

读图目标：看默认策略如何决定走哪类视图，以及什么情况下回退。

```mermaid
flowchart TD
    accTitle: 默认策略的文本路由
    A([文本 part]):::entry --> B{schema_driven}:::core
    B -->|是| S[Schema 驱动]:::core
    B -->|否| C{短段落启发式}:::core
    C -->|是| SN[Snippet 视图]:::core
    C -->|否| D{Discourse 路由}:::core
    D -->|连贯| CO[Coherent 视图]:::core
    D -->|独立| IN[独立视图]:::core
    D -->|失败| CO
```

**读图提示：** `GroundedV17Strategy::extract` 先经 `backbone::route`，`schema_driven::handles` 为真就交给 schema-driven；否则 `extract_tuned` 只在文本模态进入 regime。短段落启发式会跳过 router；Jev 路由失败默认 `Coherent`。非文本或不可路由输入委托 v15。

**取舍：** 先用路由调用换后续视图匹配，避免用错模板；代价是 router 可能失败或误判，默认回退 Coherent。材料未说明路由准确率。

```rust
// src/pipeline/grounded_v17/mod.rs 的 extract_tuned；节选，注释为讲解补充
let mode = if is_snip {
    DiscourseMode::Snippet
} else {
    let mut router_ir = self.empty_ir(&text, schema, options, ctx);
    let req = decision::discourse_router_request(FIXED_DECISION_MODEL, &text);
    match self.v14.call_jev(req, &mut router_ir, ctx).await {
        // 路由失败时选择 Coherent 作为保守默认，而不是静默跳过抽取。
        Some(resp) => decision::parse_discourse_mode(&resp.answers),
        None => DiscourseMode::Coherent,
    }
};
```

这段分支保护的是“视图与语篇形态匹配”。它不保证 Coherent 是正确选择，只保证失败时有确定落点；迁移时可以把 router 做成可关闭的显式配置，而不是让一个小模型决定一切。

**设计与实践：策略路由**

只做一个策略时，可先保留“文本走模型、表格走确定性、媒体跳过”。测试用一段英文短句与一份 CSV：文本路径调用 mock Provider 并产出带 provenance 的实体，CSV 路径不调用 Provider。

## 实践建议与设计启示

### 接入与部署边界

先把职责分开：本服务负责“文件到带证据的图”，下游 store 负责聚合、查询与长期保存。YAML 是 `config.example.toml` 的教学化裁剪，键名以 `src/config.rs` 为准。

```mermaid
flowchart TD
    accTitle: 最小接入路径
    A([本地文件或 HTTP 上传]):::entry --> B[抽取服务]:::core
    B --> C{输出格式}
    C -->|MCP| D[(MCP 知识库)]:::store
    C -->|属性图| E[(下游图存储)]:::store
    B --> F[(本地缓存与 spool)]:::store
    B --> G[模型服务]:::external
```

**读图提示：** 一个二进制、两个监听端口；本地状态是 spool 与 LRU，外部依赖是模型服务。`auto_ontology_mcp` 输出可交给 `auto-ontology-mcp trilogy ingest`，但那是下游持久化职责，本服务不持有图数据库。

```mermaid
flowchart TD
    accTitle: 单机部署的运行边界
    subgraph Host[单台主机或容器]
        BIN[抽取服务]:::core
        TMP[(spool 临时卷)]:::store
        CFG[config 文件]:::entry
    end
    subgraph Net[网络边界]
        HTTP[HTTP 入口]:::entry
        GRPC[gRPC 入口]:::entry
        LLM[模型服务]:::external
    end
    CFG --> BIN
    HTTP --> BIN
    GRPC --> BIN
    BIN --> TMP
    BIN --> LLM
```

**部署边界：** Docker 镜像以非 root 用户运行并安装 `ffmpeg`，暴露 8080 与 50051。`OPENROUTER_API_KEY` 需由运行环境注入，不能写进仓库；`/metrics` 可观测并发与任务计数。多实例时每个实例各自有缓存与 Job 表。

```yaml
# 最小配置示意，参考 config.example.toml 与 src/config.rs 默认值
server:
  http_addr: "0.0.0.0:8080"
  grpc_addr: "0.0.0.0:50051"
limits:
  sync_max_bytes: 20971520        # 同步 20 MB
  async_max_bytes: 536870912      # 异步 512 MB
  max_concurrent_requests: 16
  max_concurrent_ai_calls: 8
  max_concurrent_jobs: 8
  job_ttl_secs: 3600
cache:
  max_entries: 1024               # 0 可关闭进程内缓存
provider:
  default_provider: "openrouter"
  openrouter:
    text_model: "google/gemini-3-flash-preview"
    decision_model: "typesafe/jev-1.14"
```

```bash
# 不需要 API key 的确定性验证
cargo run --release --bin ontology-anything -- \
  extract examples/team.csv --offline -f property_graph -o /tmp/team.json

# 跑默认策略时再注入 Provider key
OPENROUTER_API_KEY=... ontology-anything extract notes.txt -f auto_ontology_mcp
```

### 选型：同步、异步还是外部工作流

```mermaid
flowchart TD
    accTitle: 同步异步与外部工作流的选择
    A([输入大小与调用方式]):::entry --> B{超过同步上限}:::core
    B -->|是| C{需要跨重启}:::warn
    B -->|否| D{需要立即返回}:::core
    D -->|是| E[同步 HTTP 或 CLI]:::ok
    D -->|否| F[异步 Job 与轮询]:::warn
    C -->|是| G[外部持久化工作流]:::external
    C -->|否| F
```

**读图提示：** 同步/异步由大小与并发限制触发；是否需要跨重启由 `JobManager` 的内存状态决定。若要求断线或重启后取结果、或多实例共享，需要外部队列、对象存储与持久化任务表。

| 方案 | 适用条件 | 代价 | 更简单的替代 |
|---|---|---|---|
| 同步 HTTP | 小文件、低延迟 | 占请求信号量，重启无记录 | CLI 批处理 |
| 内置 Job | 单实例、大文件、可轮询 | 内存状态、磁盘 spool、无跨重启恢复 | 同步加调用方重试 |
| 外部工作流 | 多实例、持久化与重试 | 额外部署与一致性 | 仅在 SLA 要求时引入 |
| 外部插件 | 其他语言算法 | 进程启动、base64、无沙箱 | 进程内 Rust trait |

### 排障：按错误边界定位

```mermaid
flowchart TD
    accTitle: 排障时按错误边界逐层定位
    A([请求失败]):::entry --> B{错误类型}:::core
    B -->|大小或校验| C[检查限额与 schema]:::warn
    B -->|限流| D[检查并发与队列]:::warn
    B -->|运行失败| E{插件还是模型}:::core
    E -->|插件| F[查退出码与超时]:::core
    E -->|模型| G[查 base_url 与模型名]:::core
```

**读图提示：** 413 对应大小或媒体时长，429 对应请求或任务并发，422 常见于 schema 不合法、Provider 不支持模态、媒体损坏。gRPC 映射为 status 与消息；`/metrics` 与 stage 计时是第二层证据。

**边界说明：** 先定位失败在“上传、schema 校验、Provider、插件进程、序列化”哪一段。panic 归为 `EnginePanic` 并记录 BLAKE3；机器可读判断应依赖 status 与结构化字段。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换场景要调整的部分 | 验证方法 |
|---|---|---|---|
| 多格式输入必须保留位置 | 预处理产出 chunks 与 provenance | 纯文本可去掉 LocatorMap 与媒体转换 | 扩展名与真实类型不一致时仍正确定位 |
| 输出受 schema、模式、格式影响 | 缓存键覆盖影响输出的选项 | 字段少时可显式列键，不一定要通用 digest | 文件不变，逐项切换选项断言未命中 |
| 模型事实需要可审计 | 接受与拒绝都结构化 | 没有第二 Verifier 时至少保留 schema 校验 | 假引文实体进入 held 且原因可查 |
| 大文件要控内存与取消 | payload 落盘、状态单写、终态清理 | 单实例可减 TTL，但不能假设跨重启 | 队列满 429 无 spool；取消后结果不可读 |
| 算法由其他语言实现 | 版本化 JSON 协议与统一后置检查 | 内部算法用 trait 更简单 | 坏 JSON、非零退出、超时、无 evidence 分别断言 |
| 输出给 MCP 或图工具 | 一种 IR 多 writer，损失可计量 | 只服务一种下游时只留一个 writer | 同一 IR 写两种格式比较保留数 |

```mermaid
flowchart TD
  accTitle: 最小版先实现哪些部分
  N0["最小版"]
  N1["带 provenance 的输入"]
  N2["带 held 的 IR"]
  N3["同步缓存"]
  N4["schema 校验"]
  N5["Job"]
  N6["插件"]
  N0 -->|"先实现"| N1
  N0 -->|"先实现"| N2
  N0 -->|"先实现"| N3
  N0 -->|"先实现"| N4
  N0 -->|"再加"| N5
  N0 -->|"再加"| N6
```

**收束：** 最值得复用的是三条习惯：先定位再抽取、先验证再发布、把昂贵执行隔离在状态机里。最小版先实现带 provenance 的输入、带 held 的 IR、一个同步缓存和一个 schema 校验，再加 Job 与插件。

==好的架构不是把所有能力一次做完，而是让后加的每层都不破坏已有证据链。==

## 参考来源

### 相关高星 GitHub 仓库

- [gogoymh/auto-ontology-mcp](https://github.com/gogoymh/auto-ontology-mcp)：本体三部曲的存储与 MCP 工具面，帮助理解 `auto_ontology_mcp` 输出如何进入可查询、可引用的知识库。
- [gogoymh/meta-ontology-lean](https://github.com/gogoymh/meta-ontology-lean)：用 Lean 4 检查跨本体映射与转换损失，帮助理解 `property_graph` 输出与 `loss_report` 的下游用途。
- [google/langextract](https://github.com/google/langextract)：以源文 grounding 为核心的抽取库，可作为对照理解“引文定位 + 来源校验”的另一种实现。
- [linkml/linkml](https://github.com/linkml/linkml)：Linked Open Data Modeling Language，帮助理解多格式 schema 建模与生成器的设计取舍。

### 相关深度文章与官方资料

- [LinkML 官方文档](https://linkml.io/linkml/)：理解 schema 模型、约束、生成器与验证器如何组织，对照本文的 `OntologySchema` 与 schema 来源。
- [JSON-LD 1.1 W3C Recommendation](https://www.w3.org/TR/json-ld11/)：理解 `@context`、`@graph` 与节点关系，核对 `json_ld` 输出的语义基础。
- [Model Context Protocol 规范 2025-06-18](https://modelcontextprotocol.io/specification/2025-06-18)：理解 MCP 的工具、资源与安全原则，评估 `auto_ontology_mcp` 输出接入 MCP 客户端时的边界。
