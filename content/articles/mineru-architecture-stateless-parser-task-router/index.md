---
slug: mineru-architecture-stateless-parser-task-router
title: MinerU 架构深读：无状态解析、单文件任务与路由身份
summary: 以 MinerU 4.5.6 源码为准，拆解解析门面、PDF 资源生命周期、Tasks 单文件协议、Router 身份映射与 Doclib 页覆盖缓存，给出可迁移的边界设计与验证方法。
topics:
- open-source
tags:
- architecture
- protocol
- runtime
- workflow
- ai4science
language: zh
status: published
access: free
published_at: 2026-12-27T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/opendatalab/mineru
  references:
  - https://deepwiki.com/opendatalab/mineru
  generated_at: 2026-12-27T08:22:17.446Z
---

## 核心结论

- MinerU 4.5.6 把系统分成三层：**无状态解析内核**、**有状态任务与路由服务**、**本地文档库 Doclib**。三层共享解析门面，但不共享状态所有权。
- **MiddleJson** 是跨层语义边界；**ModelJson** 只在分析与后处理内部流转，避免渲染层依赖模型细节。
- Tasks 以单文件为执行单位、父任务为聚合单位；==终态不可复活==，取消只收敛状态，不承诺立即打断不可中断的原生线程。
- Router 把公共文件 ID 与 worker 上游 ID 分开，并用 worker 代际与结果租约阻止旧响应重新发布资源；Doclib 则用 SHA-256 与页覆盖做本地复用。

## 背景

文档解析服务同时面对三种约束：PDF 页范围与坏页会让“输入页”和“输出页”不再一一对应；OCR 与 VLM 推理耗时远高于 HTTP 请求；多 Worker 部署下，上传、执行、查询、取消和下载发生在不同进程。把它们塞进一个同步函数，通常会在超时、重启或并发重试时暴露状态错误。

本文以仓库 **4.5.6** 源码为准。DeepWiki 提供的 4.1.2 模块地图用于定位，关键结论已回到 4.5.6 的源码与官方文档复核。下面先用一个典型用例说明边界，再逐层拆解。

## 系统全景

设想一个研究团队有 200 页的 PDF 报告，只想解析第 1 到 30 页，并且同一文件会被不同成员重复提交。系统要同时满足：按页范围返回结果；重复内容不重复推理；多个 GPU Worker 可并行；客户端断连后能继续查询；Worker 重启后旧任务不能“复活”。

```mermaid
flowchart TD
  accTitle: MinerU 的分层组件与依赖方向
  subgraph Clients[调用方]
    C[CLI SDK 入口]:::entry
  end
  subgraph Stateless[无状态解析]
    P[解析门面]:::core
    A[分析内核]:::core
  end
  subgraph Stateful[有状态服务]
    T[Tasks 与 API]:::core
    R[Router]:::core
    D[Doclib]:::core
  end
  subgraph Data[状态与外部]
    S[(SQLite)]:::store
    M[模型与外部库]:::external
  end
  C --> P
  C --> T
  C --> D
  T --> P
  R --> T
  D --> P
  D --> S
  P --> A
  A --> M
```

这张图里最值得先记住的是两条单向依赖：**解析门面只依赖分析内核，不依赖 SQLite 或 HTTP**；**Tasks、Router、Doclib 都调用解析门面，但各自拥有不同的状态**。解析门面负责把输入变成 `ParseResult`，Tasks 负责一次 HTTP 任务的生命周期，Router 负责多 Worker 的身份映射，Doclib 负责本地缓存、搜索与 locator 阅读。把它们拆开，才能让批处理 SDK、远程 API 和本地文档库复用同一套解析语义。

| 子系统 | 核心组件 | 调用方 | 接口与依赖 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 无状态解析 | `MinerUParser` | CLI、SDK、Doclib、Tasks | `parse(path, page_range)`；依赖 `doc_analyze`、`PDFDocument`、分页工具 | 路径与选项 → `ParseResult` | 无持久状态，页映射随结果返回 | `mineru/parser/mineru_parser.py` |
| 无状态解析 | `doc_analyze` | `MinerUParser` | `doc_analyze(...)`；依赖格式分析器、DocVortex、后处理 | 字节与后缀 → `MiddleJson` 与 `ModelJson` | 无持久状态；模型结果内部流转 | `mineru/backend/analyze.py` |
| 无状态解析 | PDF 分析流水线 | `MinerUParser` | `analyze_pdf(...)`；依赖 `PDFDocument`、Hybrid/VLM 运行时 | 字节与档位 → `AnalysisResult` | 文档级资源，`finally` 释放 | `mineru/backend/analysis/pdf/pipeline.py` |
| 任务服务 | `TaskStore` | API Server、Router、客户端 | `create/upload/refresh/cancel`；依赖 `TaskBackend` 与契约模型 | JSON 清单与上传 → 逐文件快照 | 父任务、上传临时状态 | `mineru/tasks/service.py` |
| 任务服务 | `ExecutionStore`、`FileStore` | Tasks 本地后端、客户端 | `start_task/get/cancel`、`pin_cached_blob`；依赖解析门面与 Files | HTTP 请求 → 执行与 Files | 进程内执行、并发、保留期 | `mineru/parser/api_server.py` |
| 任务服务 | `RouterTaskBackend` | `TaskStore` | `submit/get/cancel`；依赖 `ResourceRegistry`、`WorkerPool`、Worker Tasks | 公共请求 → Worker 请求 | 进程内路由、租约、源缓存 | `mineru/kit/router/tasks.py` |
| 文档库 | `ParseQueueService` | CLI、WebUI、本地库 | `request_parse/acquire_task`；依赖 SQLite、`IngestService`、执行服务 | 路径与 locator → 缓存与搜索 | SQLite、FTS、解析批次 | `mineru/doclib/services/parse_queue_svc.py` |

接入层的 CLI、SDK、WebUI 与同步包装服务 `file-parse` 只负责调用上述组件，不拥有解析状态。它们可以替换，是因为真正的语义边界在 `ParseResult` 与 Tasks 协议上。

合并边界会立刻产生耦合：Doclib 缓存进入 SDK，Router 理解 `MiddleJson`，Tasks 管理页覆盖。::principle[状态所有权与协议边界分开，才能独立演进]

源码里这条“可替换接缝”由 `TaskBackend` 协议固定，本地 API 与 Router 各自实现它：

```python
# 源码：mineru/tasks/execution.py 中的 TaskBackend（节选）
class TaskBackend(Protocol):
    """上传准备复用各部署的存储，单文件执行由本地或 Router 适配器负责。"""

    owner_scope: str

    def reserve_file_id(self) -> str:
        """在本层 Files 命名空间内预留唯一产物 ID。"""
        ...

    async def submit(self, execution_id: str, options: UploadTaskOptions,
                     item: TaskFileItem, upload: TaskUpload | None) -> TaskExecution:
        """只提交单个文件，不承载父任务聚合。"""
        ...
```

`TaskBackend` 没有 `create_parent_task` 或 `aggregate`，这是有意的：父任务聚合由 `TaskStore` 独占，后端只回答“这一个文件现在怎样”。本地实现与 Router 实现因此可以共享同一套 HTTP 契约，而不用互相理解对方的存储。

## 深入分析

### 核心组件逐一拆解

#### 子系统 A：无状态解析内核

这个子系统只做两件事：把不同格式归一成可分析的字节，再把分析结果归一成 `MiddleJson`。它不读写 Doclib 数据库，也不启动 HTTP 服务，因此既可以被 SDK 同步调用，也可以被 Doclib Worker 或 Tasks 本地后端调用。

##### 组件 1：MinerUParser 门面

`MinerUParser` 解决的是“调用方只想给路径和选项”的问题。它负责读取文件、识别类型、把图片转成 PDF、处理 PDF 页范围，然后把准备好的字节交给统一分析门面。它不负责缓存，也不负责写 Markdown 文件。

```mermaid
flowchart TD
  accTitle: 解析门面如何归一化输入
  A([本地路径]):::entry --> B[读取字节并识别类型]:::core
  B --> C{图片输入}:::core
  C -->|是| D[转成 PDF]:::core
  C -->|否| E{PDF 页范围}:::core
  D --> E
  E -->|有范围| F[重写 PDF 并记录映射]:::core
  E -->|整本| G[进入统一分析]:::core
  F --> G
  G --> H([结果与中间表示]):::ok
```

图中的关键分支是“图片转 PDF”和“PDF 页范围重写”。图片先被统一成 PDF，后续的页映射与坏页逻辑只需处理一种输入；页范围重写则会把原始页号映射到新 PDF 的页号，并在结果里补回坏页占位。这里的失败大多是输入错误：未知后缀、非法页范围、加密或损坏 PDF，都会在进入模型前抛出结构化错误。

| 用法 | 触发条件 | 入口 | 示例输入 | 可观察结果 |
| --- | --- | --- | --- | --- |
| 同步本地解析 | 脚本或批处理 | `parse()` | `parse("paper.pdf", page_range="1-3")` | 返回 `ParseResult`；不写 Doclib |
| 异步本地解析 | 已有事件循环 | `parse_async()` | `await parse_async("report.docx")` | 返回 `ParseResult`；仅特定 VLM 路径原生异步 |
| 图片输入 | 后缀为图片 | `parse()` | `parse("scan.png")` | 门面先转 PDF，再按 PDF 解析 |

```mermaid
flowchart TD
  accTitle: 检查按什么顺序执行
  N0["转图片"]
  N1["校验后缀"]
  N2["限制页范围"]
  N0 -->|"先执行"| N1
  N1 -->|"仅 PDF 时执行"| N2
```

源码里可以看到这些检查的顺序：先转图片，再校验后缀，最后限制页范围只用于 PDF。

```python
# 源码：mineru/parser/mineru_parser.py 中的 _prepare_input（节选）
pagination = None
if suffix in IMAGE_EXTENSIONS:
    # 图片先统一转成 PDF，后续页范围与坏页逻辑只处理一种输入。
    pagination = prepare_image_for_mineru(file_bytes)
    file_bytes = pagination.pdf_bytes
    suffix = "pdf"

if suffix not in FILE_SUFFIXES:
    raise InvalidRequestError("file_type_unsupported", ...)

if source_suffix not in PAGE_RANGE_PARSE_EXTENSIONS and page_range.strip():
    # 页范围只对 PDF 有意义，提前拒绝比在分析层猜测更安全。
    raise InvalidRequestError("page_range_invalid", ...)
```

这段代码守住的不变量是：==进入分析层的字节必须已经是受支持格式，且页范围必须与格式匹配==。这样分析层就不必重复判断“这是图片还是 PDF”“该不该切页”，失败也能在输入边界被定位到具体参数。

**设计与实践**

- 核心设计：把格式归一化放在门面，把语义分析留给统一分析入口；门面不持有跨调用状态。
- 必须保持：输入校验先于模型加载；页映射随结果返回，不能依赖临时文件或全局变量。
- 迁移实践：适用于“多入口复用同一解析器”的场景；代价是多一次字节读取与类型判断，更简单的替代是每个入口各自解析。最小契约是“归一化后的字节 + 后缀 + 页映射”。
- 边界测试：给一个加密 PDF 或非 PDF 传入 `page_range`，预期在模型加载前返回 `file_encrypted` 或 `page_range_invalid`，而不是抛底层解析异常。

##### 组件 2：统一分析门面与 MiddleJson

`doc_analyze` 是格式分派器：PDF、CSV/TSV、EPUB、HTML/MHTML、OFD 和 Office 各走各的分析函数，但最终都汇合到 `ModelJson` 与 `MiddleJson`。`ModelJson` 保留内部模型结果，`MiddleJson` 是跨层共享的语义树。

```mermaid
classDiagram
  accTitle: 解析门面与分析结果的类型关系
  class DocumentParser {
    <<abstract>>
    +parse(path) ParseResult
  }
  class MinerUParser {
    -effort
    +parse(path) ParseResult
  }
  class ParseResult {
    +middle_json MiddleJson
    +markdown() str
  }
  class AnalysisResult
  class ModelJson
  class MiddleJson
  DocumentParser <|-- MinerUParser
  MinerUParser ..> AnalysisResult : doc_analyze
  AnalysisResult ..> ModelJson : build
  ModelJson ..> MiddleJson : postprocess
  ParseResult *-- MiddleJson
```

类图里最关键的连线是 `MinerUParser ..> AnalysisResult` 与 `ParseResult *-- MiddleJson`：门面依赖分析结果，但公开结果只组合 `MiddleJson`。这意味着渲染器、HTTP 响应和 Doclib 缓存都不需要理解 `ModelJson` 的模型字段；只要 `MiddleJson` 稳定，内部模型可以替换。

| 用法 | 触发条件 | 入口 | 示例输入 | 可观察结果 |
| --- | --- | --- | --- | --- |
| PDF 推理 | 后缀为 PDF | `doc_analyze()` | 字节、`effort="high"` | 进入 PDF 流水线，返回两种结构 |
| 原生文档 | HTML、Office、EPUB、OFD | `doc_analyze()` | 字节、`file_suffix="html"` | 走对应分析器，不加载 PDF 模型 |
| 表格 | CSV 或 TSV | `doc_analyze()` | 字节、`file_suffix="csv"` | `prefer_tab` 区分 TSV 与 CSV |

分派之后，所有格式共享 `_build_model_json` 与 `model_json_to_middle_json`，再挂接 inline images。失败时不会返回“半成品 MiddleJson”，而是让异常在门面边界转成结构化错误。

```python
# 源码：mineru/backend/analyze.py 中的 doc_analyze（节选）
if file_suffix == "pdf":
    from .analysis.pdf.pipeline import analyze_pdf
    result = analyze_pdf(file_bytes, effort=effort, parse_mode=parse_mode,
                         image_analysis=image_analysis, vlm_config=vlm_config)
elif file_suffix in ("csv", "tsv"):
    result = analyze_csv(file_bytes, prefer_tab=file_suffix == "tsv")
elif file_suffix == "epub":
    result = analyze_epub(file_bytes)
elif file_suffix == "html":
    result = analyze_html(file_bytes, source_context=source_context)
# 其他格式分支省略

model_json = _build_model_json(result, file_suffix, page_index_map, source_properties)
middle_json = model_json_to_middle_json(model_json, llm_aided_config=get_config().llm_aided)
attach_inline_images(middle_json, result.inline_images)
return middle_json, model_json
```

这里保障的是 ==公开协议与内部模型解耦==。`ParseResult` 的 `to_json`、`markdown` 与 `structured_content` 都围绕 `MiddleJson` 工作，Doclib 的缓存兼容也只需要在读取边界处理 `MiddleJson` 历史格式。

**设计与实践**

- 核心设计：用统一门面收口格式差异，用 `ModelJson → MiddleJson` 的后处理把模型输出变成稳定语义树。
- 必须保持：渲染不能修改语义树；公开响应不能泄露内部模型字段；页映射在构造 `MiddleJson` 时一次性重映射。
- 迁移实践：适用于“多种输入、多种输出、共享一套中间表示”的系统；代价是中间表示需要版本化，更简单的替代是每种格式直出 Markdown。最小契约是“输入字节 + 后缀 + 页映射 → 语义树”。
- 边界测试：同一份 PDF 分别用整本与 `1-2` 解析，预期 `MiddleJson` 的页号与 `page_index_map` 一致，且 `markdown()` 不修改对象。

##### 组件 3：PDF 分析流水线与资源生命周期

PDF 分析比其它格式多一层文档级资源：`PDFDocument`、Hybrid 模型上下文、VLM predictor，以及 GPU 设备上的共享缓存。`analyze_pdf` 用 `runtime_document_scope` 和 `try/finally` 把这些资源的生命周期绑在一次调用上。

```mermaid
flowchart TD
  accTitle: PDF 分析的资源生命周期
  A([进入分析入口]):::entry --> B[打开 PDF 文档]:::core
  B --> C[解析模式与模型]:::core
  C --> D[按窗口推理]:::core
  D -->|异常| G[释放文档与设备缓存]:::core
  D --> E[汇总页面几何]:::core
  E --> F[构造分析结果]:::core
  F --> G
  G --> H([返回结果]):::ok
```

图中把“异常”直接连到释放节点，这是这段实现最重要的边界：无论推理成功、抛错还是取消，文档句柄和设备引用都要回到初始状态。释放顺序也有讲究：先关闭 `PDFDocument`，再释放 Hybrid 模型的设备引用，最后按需清理堆内存；否则共享模型可能仍持有已关闭文档的引用。

```python
# 源码：mineru/backend/analysis/pdf/pipeline.py 中的 analyze_pdf（节选）
with runtime_document_scope():
    state = _PDFAnalysis()
    try:
        with stage_timer("pdf.prepare"):
            _prepare_analysis(state, file_bytes, effort, parse_mode, vlm_config)
        rectified_pages: dict[int, RectifiedGeometry] = {}
        infer_started_at = time.perf_counter()
        model_list = process_pdf_windows(...)
        result = _build_pdf_analysis_result(...)
    finally:
        # 无论推理成功、抛错还是取消，文档与设备引用都在同一处释放。
        with stage_timer("pdf.cleanup"):
            _close_analysis(state)
    return result
```

异步入口 `aio_doc_analyze` 并没有把所有路径都改成原生异步：只有 PDF 的 `high/xhigh` 且 VLM 客户端支持原生异步时才走 `aio_analyze_pdf`，其它路径用 `run_sync(doc_analyze, ...)` 回退。这样既避免为所有引擎重写并发模型，也保证同步引擎仍可复用。

**设计与实践**

- 核心设计：把“文档级资源”放进显式状态对象，用 `finally` 统一释放；异步只覆盖真正支持的 VLM 路径。
- 必须保持：资源释放顺序固定；取消不能跳过清理；同步回退不能伪装成原生异步。
- 迁移实践：适用于“重模型、共享设备、短生命周期”的服务；代价是状态对象与清理路径更复杂，更简单的替代是每次调用重新加载模型。最小契约是“准备 → 使用 → 释放”三段式生命周期。
- 边界测试：在窗口推理中注入异常，预期 `PDFDocument` 已关闭、设备引用计数回到调用前，且下一次解析仍能成功。

**子系统 A 小结：设计与实践**

- 分工：`MinerUParser` 负责输入归一化，`doc_analyze` 负责格式分派与语义树构造，PDF 流水线负责重资源生命周期。
- 共同保证：任何格式最终都产出同一套 `MiddleJson`；任何失败都不会留下“半成品结果”或未释放的文档资源。
- 设计理念：把“可替换的输入”和“可共享的语义”放在门面，把“不可共享的资源”关在流水线内部。
- 迁移实践：适用于多格式解析、模型推理服务；代价是中间表示与生命周期管理成本，更简单的替代是单格式脚本。最小实现要保留“输入归一化 + 统一结果 + 资源释放”三个契约；边界测试可用“解析中途取消，随后立即解析另一份文档”验证资源未泄漏。

#### 子系统 B：任务与路由服务

这一层把“一次解析”变成“可查询、可取消、可恢复的任务”。`TaskStore` 管父任务与上传窗口，`ExecutionStore` 管本地并发与超时，Router 管多 Worker 的公共身份与结果租约。三者共享 Tasks 协议，但状态所有权完全不同。

##### 组件 4：Tasks 协议与 TaskStore

Tasks 的核心选择是“父任务聚合、单文件执行”。一个请求最多 100 个文件，每个文件独立上传、独立提交、独立完成；父任务只负责把文件状态聚合成 `completed`、`partial`、`failed` 或 `canceled`。

```mermaid
stateDiagram-v2
  accTitle: 单文件任务的状态与终态边界
  state "waiting-file" as WF
  state "pending" as P
  state "running" as R
  state "completed" as OK
  state "failed" as FAIL
  state "canceled" as CANCEL
  [*] --> WF
  WF --> P: 上传完成
  WF --> FAIL: 上传超时
  P --> R: 开始执行
  R --> OK: 解析成功
  R --> FAIL: 解析失败
  R --> CANCEL: 取消
  P --> CANCEL: 取消
  OK --> [*]
  FAIL --> [*]
  CANCEL --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `waiting-file` | 任务创建后尚未上传 | 只接受一次 PUT；有上传截止时间 | 上传或等待过期 |
| `pending` | 上传完成或 URL 就绪 | 已提交执行，尚未运行 | 查询、取消 |
| `running` | 执行器开始处理 | 占用并发名额；可进入收尾 | 查询、取消 |
| `completed` | 解析成功并发布结果 | 结果 URL 可下载；不可回退 | 下载、按保留期保留 |
| `failed` | 执行或校验失败 | 终态；带稳定错误码 | 新建任务重试 |
| `canceled` | 用户取消或上传被取消 | 终态；已完成文件的结果保留 | 查询、下载已完成结果 |

状态图只描述单文件；父任务由 `TaskStore._aggregate` 按运行、排队、等待、完成数聚合。一个文件成功即可下载，父任务要等所有文件终结。

这张状态矩阵的关键是最后两列：==取消只终结状态，不保证底层计算立即停止==。如果原生线程仍在读取文件，服务会让它在后台收尾，但不会把 `canceled` 改回 `completed`，也不会把迟到的结果重新登记。

| 用法 | 触发条件 | 入口 | 示例输入 | 可观察结果 |
| --- | --- | --- | --- | --- |
| 客户端上传 | 清单项没有 `url` | `POST /v1/tasks` 后 `PUT` | `file_name`、`bytes` | 创建回 202 与上传链接；上传后进入 `pending` |
| URL 输入 | 清单项带 `url` | `POST /v1/tasks` | `url`、`file_name` | 服务端准备后直接提交 |
| 哈希命中 | 上传项带 `sha256sum` 且缓存有 | `POST /v1/tasks` | `sha256sum`、`bytes` | 跳过 PUT，文件直接进入 `pending` |

```mermaid
flowchart TD
  accTitle: 接单时如何处理上传项
  N0["TaskStore.create"]
  N1["哈希预检"]
  N2["暂存源字节"]
  N3["上传链接"]
  N4["就绪文件"]
  N5["独立启动"]
  N6["父任务监控"]
  N0 -->|"接单先预检"| N1
  N1 -->|"带 sha256sum 时复用"| N2
  N1 -->|"仅缺失文件返回"| N3
  N2 -->|"复用后成为就绪"| N4
  N3 -->|"上传后成为就绪"| N4
  N4 -->|"每个独立启动"| N5
  N5 -->|"父任务后台继续监控"| N6
```

`TaskStore.create` 在接单时先做哈希预检：上传项若带 `sha256sum`，可以在同一调用方范围内复用已暂存的源字节，只对缺失文件返回上传链接。随后每个就绪文件独立启动，父任务监控在后台继续运行。

```python
# 源码：mineru/tasks/service.py 中的 TaskStore.create（节选）
await backend.validate(options, inputs)
inputs = _normalize_task_files(inputs, backend)
...
try:
    for index, item in enumerate(inputs):
        file = record.file_states[index]
        if item.url is None and item.sha256sum:
            upload = await file.backend.find_upload(item.sha256sum, item.file_name)
            if upload is not None:
                ...
                file.upload = await file.backend.retain_upload(upload)
    ...
    for index, item in enumerate(inputs):
        if item.url is not None or record.file_states[index].upload is not None:
            self._start_file(record, index)
```

`_start_file` 在事件循环内同步登记提交句柄，重复 PUT 不会创建第二个子作业；`_apply_execution` 只接受与当前 `execution_id/file_id/file_name` 一致的单文件快照。前者防重复提交，后者防身份漂移。

**设计与实践**

- 核心设计：父任务只做聚合，文件是唯一执行单位；上传、执行、结果保留分别计时。
- 必须保持：终态不被迟到响应覆盖；同一文件只提交一次；父任务不因单个文件失败而丢弃已完成结果。
- 迁移实践：适用于“批量上传、逐项处理、可部分成功”的任务系统；代价是状态聚合与清理逻辑更复杂，更简单的替代是同步批处理。最小契约是“稳定文件 ID + 单文件快照 + 终态检查”。
- 边界测试：让一个文件上传中断后重传同一 `task_id`，预期已完成文件不重传、另一文件只解析一次，最终父任务为 `completed`。

##### 组件 5：V1 API Server 与本地执行

API Server 把 Tasks 协议落到本地进程：`FileStore` 管内容寻址的源文件与结果文件，`ExecutionStore` 管并发名额、执行超时和结果保留期。它不实现第二套任务协议，而是通过 `ApiTaskBackend` 适配 `TaskStore`。

```mermaid
classDiagram
  accTitle: 本地任务服务的执行与存储边界
  class TaskStore {
    +create()
    +upload()
    +refresh()
    +cancel()
  }
  class TaskBackend {
    <<protocol>>
    +submit()
    +get()
    +cancel()
  }
  class ApiTaskBackend
  class ExecutionStore {
    -_semaphore
    -_execution_leases
    +start_task()
  }
  class FileStore {
    +pin_cached_blob()
    +finalize_outputs()
  }
  TaskStore ..> TaskBackend
  TaskBackend <|.. ApiTaskBackend
  ApiTaskBackend ..> ExecutionStore
  ApiTaskBackend ..> FileStore
```

类图里 `TaskBackend` 是协议，`ApiTaskBackend` 是本地实现。`TaskStore` 只依赖协议，因此 Router 可以用 `RouterTaskBackend` 替换它，而不改 HTTP 路由。`ExecutionStore` 与 `FileStore` 的依赖由本地适配器显式建立，父任务服务不需要知道内容寻址 blob 的目录结构。类型保证协议形状与字段，但 `execution_id/file_id/file_name` 是否一致、状态是否合法、完成时是否有结果 ID，靠 `_apply_execution` 与 `ExecutionStore` 的运行时检查。

本地执行最重要的并发边界是“准备不占解析名额，解析名额在准备完成后才获取”。这样待解析的大文件不会无限堆积在内存或临时目录中；取得名额后才开始计时，排队时间不消耗执行预算。

```python
# 源码：mineru/parser/api_server.py 中的 ExecutionStore.start_task（节选）
async def run_owned() -> None:
    token = runtime_owner.set(self.runtime_owner)
    acquired = False
    try:
        if prepare is not None:
            async with self._preparation_semaphore:
                if rec.status not in {"canceled", "failed"}:
                    await prepare()
                if rec.status != "pending":
                    return
                # 准备完成后才拿解析名额，避免排队输入无限占用内存。
                await self._semaphore.acquire()
                acquired = True
        else:
            await self._semaphore.acquire()
            acquired = True
        if rec.status == "pending" and not self._closing:
            self._begin_execution(rec)
```

```mermaid
flowchart TD
  accTitle: 超时后如何形成失败终态
  N0["_watch_deadlines"]
  N1["超时"]
  N2["failed与task_timeout"]
  N3["取消任务"]
  N4["_discard_unfinished"]
  N5["撤销未发布预留"]
  N6["客户端看到失败终态"]
  N0 -->|"检测到超时"| N1
  N1 -->|"先发布"| N2
  N2 -->|"再取消任务"| N3
  N3 -->|"执行清理"| N4
  N4 -->|"撤销结果预留"| N5
  N5 -->|"线程收尾中仍终态"| N6
```

`ExecutionStore._watch_deadlines` 在超时后先发布 `failed` 与 `task_timeout`，再取消任务；`_discard_unfinished_output` 会撤销尚未发布的结果预留。即使同步线程还在收尾，客户端看到的也是确定的失败终态。

**设计与实践**

- 核心设计：协议适配器把 Tasks 接到本地存储与执行器；准备与解析分属两个信号量；超时先发布终态再取消。
- 必须保持：排队时间不计入执行超时；取消或超时后迟到产物不能发布；文件视图与 blob 引用分开管理。
- 迁移实践：适用于“CPU/GPU 昂贵、上传可能很大、客户端会重试”的服务；代价是双层信号量与引用计数，更简单的替代是单信号量同步处理。最小契约是“准备完成后再占名额 + 终态先行 + 结果预留可撤销”。
- 边界测试：准备阶段取消一个任务，预期它不占用解析名额、不开始推理，且 `result_url` 为空。

##### 组件 6：Router 身份映射与多 Worker 调度

Router 不解析文档，它解决的是“多个 Worker 共享一个入口”的问题。客户端只看到 Router 分配的公共 `task_id/file_id`；Router 在内部保存公共 ID 与每个 Worker 上游 ID 的映射，并在提交、上传、查询、下载时做双向改写。

```mermaid
classDiagram
  accTitle: Router 的资源映射与执行预占
  class ResourceRegistry {
    +register_execution()
    +reserve_file_id()
  }
  class ExecutionRoute {
    +public_id
    +upstream_id
    +lease
  }
  class ExecutionRouteState {
    +execution
    +reservation
    +upstream_lost
  }
  class JobReservation {
    +worker
    +generation
    +release()
  }
  class WorkerState {
    +worker_id
    +generation
    +active_jobs
  }
  ResourceRegistry *-- ExecutionRoute
  ExecutionRoute *-- ExecutionRouteState
  ExecutionRouteState o-- JobReservation
  JobReservation --> WorkerState
```

这张类图里有两条所有权链：`ResourceRegistry` 组合 `ExecutionRoute`，路由组合 `ExecutionRouteState`；状态对象持有 `JobReservation`，预占再指向具体 `WorkerState`。公共身份、上游身份、执行预占、结果租约分别存放，因此取消或失败时可以只释放自己持有的那部分。类型保证路由与预占的字段形状，但 Worker 代际是否仍一致、上游任务与文件身份是否匹配，靠 `require_worker_generation` 与 `read_task_execution` 的运行时检查。

Router 在第一次网络等待前先 `reserve_job` 预占 Worker 名额，但 `validate` 阶段只做能力检查、不预占。提交时它不把 Router 的公共文件 ID 发给 Worker，而是让 Worker 自己生成上游 ID，再登记映射。这样两层 ID 不会混淆，客户端始终使用 Router 的 ID。

| 用法 | 触发条件 | 入口 | 示例输入 | 可观察结果 |
| --- | --- | --- | --- | --- |
| 客户端上传 | 清单项没有 `url` | `TaskStore` 调 `submit()` | 本地暂存字节 | 预占 Worker，按需转发 PUT |
| URL 输入 | 清单项带 `url` | `TaskStore` 调 `submit()` | 签名 URL | 不转发字节，由 Worker 下载 |
| 本地托管 Worker | 启动参数 `--local-gpus auto` | Router 启动 | GPU 与档位配置 | Router 管理进程与代际 |
| 远程 upstream | `--upstream-url` | Router 启动或管理 API | base URL | Router 只代理 Tasks 协议 |

```python
# 源码：mineru/kit/router/tasks.py 中的 RouterTaskBackend.submit（节选）
reservation = self.pool.reserve_job(...)
worker = reservation.worker
...
response = await _worker_request(..., "POST", "/v1/tasks", ...)
require_worker_generation(worker, reservation.generation)
created = CreateTaskResponse.model_validate(_checked_json(response))
upstream_id = created.task_id
...
route = self.registry.register_execution(
    owner_scope=self.owner_scope,
    worker_id=worker.worker_id,
    upstream_id=upstream_id,
    state=ExecutionRouteState(execution=initial, reservation=reservation, ...),
    ...
)
route.lease.held = True
```

`require_worker_generation` 是这里的核心检查：提交请求发出后 Worker 可能被替换，旧代际的响应不能继续登记。若提交失败，`finally` 会尽力取消已经创建的上游任务，并释放预占；清理失败不会覆盖原始提交错误。

**设计与实践**

- 核心设计：公共 ID 与上游 ID 分离；能力预检不预占，提交前预占；路由、预占、结果租约分别计数。
- 必须保持：旧代际不能发布新资源；失败清理不覆盖原始错误；结果租约不延长上传窗口。
- 迁移实践：适用于“多后端聚合、客户端只认统一 ID”的网关；代价是身份映射与清理状态机，更简单的替代是客户端直连 Worker。最小契约是“公共 ID 稳定 + 上游 ID 私有 + 代际检查 + 预占可幂等释放”。
- 边界测试：提交请求返回前替换 Worker，预期旧响应被拒绝，路由标记 `upstream_lost`，客户端收到失败而不是旧结果。

**子系统 B 小结：设计与实践**

- 分工：`TaskStore` 管父任务与上传窗口，`ExecutionStore` 管本地并发与超时，Router 管多 Worker 身份与租约。
- 共同保证：单文件状态是事实源；终态不可被迟到响应覆盖；取消、失败、上游丢失都能收敛到确定状态，进程重启不恢复旧任务。
- 设计理念：把“聚合”留在协议层，把“执行”留给后端，把“身份”留给路由层；每层只释放自己拥有的资源。
- 迁移实践：适用于多租户解析、批量任务、模型推理网关；代价是状态对象与清理路径较多，更简单的替代是单进程队列。最小实现要保留“单文件执行 + 父任务聚合 + 终态检查”；边界测试可用“取消运行中任务后注入迟到成功结果”，预期状态仍为 `canceled`。

#### 子系统 C：文档库 Doclib

Doclib 是本地有状态产品层：文件身份、解析缓存、搜索索引、locator 阅读和后台扫描都在一个 SQLite 库中。它通过队列与执行服务调用解析，不把 GPU 调度暴露给队列层。

##### 组件 7：ParseQueueService 与页覆盖缓存

```mermaid
flowchart TD
  accTitle: 新解析批次如何决定
  N0["解析请求"]
  N1["文件+档位+页范围"]
  N2["已完成批次"]
  N3["活动批次"]
  N4["剩余缺页"]
  N5["新批次"]
  N6["复用活动批次"]
  N7["优先级提升到 1"]
  N0 -->|"计算覆盖"| N1
  N1 -->|"先扣除"| N2
  N2 -->|"再扣除"| N3
  N3 -->|"得到缺页"| N4
  N4 -->|"缺页则创建"| N5
  N3 -->|"命中时复用"| N6
  N6 -->|"提升优先级"| N7
```

Doclib 的解析请求不是“按文件”简单去重，而是“按文件 + 档位 + 页范围”计算覆盖。已完成批次先扣掉，活动批次再扣掉，剩下的缺页才创建新批次；复用活动批次时会把优先级提升到 1，让等待中的请求尽快完成。

```mermaid
flowchart TD
  accTitle: Doclib 的页覆盖去重与入队
  A([解析请求]):::entry --> B[刷新文件并计算哈希]:::core
  B --> C{已完成覆盖}:::core
  C -->|全覆盖| D([返回缓存命中]):::ok
  C -->|缺页| E{活动任务覆盖}:::core
  E -->|有覆盖| F[复用并提升优先级]:::warn
  E -->|仍缺页| G[(写入解析批次)]:::store
  G --> H[[Worker 抢占执行]]:::async
  F --> H
```

图中的两个判断对应两个不同的数据来源：已完成覆盖来自 `parses` 表中状态为 `done` 且产物仍可读的批次；活动覆盖来自 `pending/parsing` 的批次。只有两者都扣完仍有缺页，才插入新的 `pending` 批次。后续请求会优先复用已有覆盖，复用者还能通过提升优先级缩短等待。

`acquire_task` 用一条原子 SQL 同时完成抢占与过期锁回收：按 `priority DESC, created_at ASC` 选一条，更新为 `parsing` 并返回。SQLite 写事务就是协调点。

```python
# 源码：mineru/doclib/services/parse_queue_svc.py 中的 _queue_current_range（节选）
if not force:
    done_batches = await self.db.fetchall(...)
    valid_done_batches = [...]
    if supports_page_range:
        for batch in valid_done_batches:
            needed_page_numbers -= parse_page_range_set(batch["page_range"])
        if not needed_page_numbers:
            return _done_response(...)
...
active_batches = await self.db.fetchall(...)
...
for batch in active_batches:
    if batch["id"] in reused_parse_ids and batch["priority"] < 1:
        await self.db.execute("UPDATE parses SET priority=1 ...", ...)
...
inserted = await self.db.fetchone_write("INSERT INTO parses ... RETURNING id", ...)
```

```mermaid
flowchart TD
  accTitle: process_doc 解析与落盘流程
  N0["process_doc"]
  N1["确认任务仍为 parsing"]
  N2["本地路径"]
  N3["远程路径"]
  N4["原子替换写出批次"]
  N5["状态 页范围 FTS"]
  N6["同一事务"]
  N0 -->|"确认任务状态"| N1
  N1 -->|"按档位与隐私选本地"| N2
  N1 -->|"按档位与隐私选远程"| N3
  N2 -->|"写出批次"| N4
  N3 -->|"写出批次"| N4
  N4 -->|"更新状态与页范围"| N5
  N5 -->|"放入同一事务"| N6
```

`ParseExecutionService.process_doc` 先确认任务仍是 `parsing`，再按档位与隐私选择本地或远程路径；写出批次使用原子替换，最后把状态、页范围和 FTS 更新放进同一事务。

**设计与实践**

- 核心设计：用页覆盖而不是文件级布尔值做缓存；已完成与活动批次分别扣除；抢占与锁回收由一条 SQL 完成。
- 必须保持：页坐标在分页变化时失效；缓存读取只走兼容边界；批次文件与数据库状态原子提交。
- 迁移实践：适用于“可切分、可增量、重复请求多”的昂贵计算；代价是页范围代数与批次管理，更简单的替代是整文件缓存。最小契约是“覆盖集合 + 活动任务复用 + 原子抢占”。
- 边界测试：先解析 `1-3`，再请求 `1-5`，预期只入队 `4-5`；若 `1-3` 仍在运行，预期复用原批次并提升优先级。并发去重需要额外约束，见下文限制。

**子系统 C 小结：设计与实践**

- 分工：`ParseQueueService` 管覆盖、队列与失效，`ParseExecutionService` 管执行、产物与索引，`ParseWorkerPool` 管后台消费。
- 共同保证：同一页在顺序请求下会被复用；缓存命中与失效都基于同一套页坐标；数据库状态与磁盘批次一致。
- 设计理念：把“是否要做”与“怎么做”分开，让队列只回答覆盖问题，让执行器只回答产物问题。
- 迁移实践：适用于文档索引、增量构建、可切分任务；代价是 SQLite 写事务与锁超时处理，更简单的替代是整文件哈希缓存。最小实现要保留“覆盖计算 + 原子抢占 + 原子发布”；边界测试可用“两个请求同时要同一缺页”，预期只产生一个批次。

### 核心运行链路

#### 链路 A：无状态解析

这条链路从 SDK 或 `mineru-kit parse` 进入，不写 Doclib，也不经过 Tasks。它适合批处理、嵌入式和本地脚本。

```mermaid
sequenceDiagram
  accTitle: 无状态解析从 SDK 到结果
  box 调用方
    participant C as 调用方
  end
  box 解析内核
    participant P as 解析门面
    participant A as 分析门面
    participant F as PDF 流水线
  end
  participant R as ParseResult
  C->>P: 路径与解析选项
  P->>P: 读取并归一化输入
  alt 输入非法
    P-->>C: 结构化错误
  else 输入合法
    P->>A: 字节与参数
    A->>F: 进入 PDF 分析
    alt 分析失败
      F-->>A: 抛出错误
      A-->>P: 抛出错误
      P-->>C: 错误响应
    else 解析成功
      F-->>A: AnalysisResult
      A-->>P: MiddleJson 与 ModelJson
      P->>R: 补坏页并封装
      R-->>C: ParseResult
    end
  end
```

成功路径里，输入准备与分析是两个同步阶段；分析返回后，门面只做页号补齐与结果封装，不再访问模型。失败路径在进入模型前就由输入校验拦截，或者在分析层抛出结构化错误；两种情况下都不会产生半成品 `ParseResult`。

```python
# 源码：mineru/parser/__init__.py 中的 parse 与 parse_async（节选）
def parse(path, *, tier="standard", ocr_mode="auto", ...):
    configure_global_log_level()
    # 每次调用创建独立 parser，避免跨文档复用实例状态。
    parser = MinerUParser(tier=tier, parse_mode=ocr_mode, ...)
    return parser.parse(path, page_range=page_range, source_context=source_context)

async def parse_async(path, *, tier="standard", ocr_mode="auto", ...):
    parser = MinerUParser(tier=tier, parse_mode=ocr_mode, ...)
    return await parser.parse_async(path, page_range=page_range, source_context=source_context)
```

这里的可观察结果是：调用方拿到 `ParseResult` 后可以 `markdown()`、`to_json()` 或 `save(writer)`；整个过程没有数据库写入，也没有后台任务。若调用方需要缓存、搜索或 locator 阅读，应改用 Doclib，而不是在 SDK 外包一层文件哈希。

#### 链路 B：Tasks 创建、上传、执行与下载

这条链路从 HTTP 客户端进入。客户端先提交 JSON 清单，拿到 `task_id` 与逐文件 `file_id`；只有响应里带 `upload` 的文件才需要 PUT 原始字节。上传完成后，文件立即进入执行，不等同任务其它文件。

```mermaid
sequenceDiagram
  accTitle: Tasks 创建上传执行与下载
  box 客户端
    participant C as 客户端
  end
  box 服务端
    participant S as TaskStore
    participant B as ApiTaskBackend
    participant E as ExecutionStore
    participant F as FileStore
  end
  C->>S: POST 创建任务
  S-->>C: 202 任务与上传链接
  C->>S: PUT 文件字节
  S->>B: 保留上传
  S->>B: 提交单文件
  B->>E: 开始排队执行
  E->>F: 发布结果文件
  C->>S: GET 查询任务
  S-->>C: 完成与结果地址
  C->>F: GET 下载结果
```

图中的同步等待只发生在 HTTP 请求内：创建返回 202，上传返回 200，查询返回当前快照；真正的解析由后台 `_dispatch_file` 与 `_monitor` 推进。结果文件发布后，父任务可能仍是 `running`，因为其它文件还没完成；客户端可以先下载这个已完成文件。

```python
# 源码：mineru/tasks/http.py 中的 build_task_router.create_task（节选）
@router.post("/tasks", status_code=202, response_model=CreateTaskResponse)
async def create_task(request: Request) -> Response:
    backend = factory(request)
    store: TaskStore = request.app.state.task_store
    try:
        options, inputs = await _read_submission(request)
        record = await store.create(backend, options, inputs, lease_seconds=...)
    except BaseException:
        backend.release_uploads(rollback=True)
        raise
    return JSONResponse(create_task_payload(record, request), status_code=202)
```

HTTP 层不等待解析，也不持有上传主体；`TaskStore` 用固定上传窗口与后台监控接管后续生命周期。客户端断连后，只要任务还在保留期内，重新 `GET` 同一 `task_id` 就能继续；已经上传的文件不会因为断连被丢弃。

#### 链路 C：Router 遇到 Worker 失效

这条链路展示 Router 的失败收敛。客户端只看到公共任务 ID；Router 查询 Worker 时若任务不存在或代际变化，就把路由标记为上游丢失；若任务或文件身份不一致，则返回 `invalid_upstream_response` 错误。

```mermaid
sequenceDiagram
  accTitle: Router 在 Worker 失效后的终态收敛
  box 调用方
    participant C as 客户端
  end
  box Router
    participant R as Router
    participant G as 资源注册表
  end
  participant W as Worker
  C->>R: 查询任务
  R->>W: 获取上游任务
  W-->>R: 返回旧任务快照
  Note over R,W: 查询期间 Worker 代际变化
  alt 代际未变
    R-->>C: 返回当前快照
  else 代际变化
    R->>G: 标记上游丢失
    G-->>R: 生成失败快照
    R-->>C: 返回 failed
  end
```

这里的失败不是“把旧结果原样返回”，而是把路由状态收敛为 `failed`，清空 `result_file_id`，释放执行预占，同时保留已有资源计数与诊断缓存。这样 Worker 被替换后，旧代际的迟到响应不会重新登记结果；查询会得到失败快照或上游错误，由 `TaskStore` 按错误码决定继续轮询还是标记失败。

```python
# 源码：mineru/kit/router/tasks.py 中的 read_task_execution（节选）
worker = pool.get(route.worker_id)
generation = worker.generation
response = await _worker_request(...)
if response.status_code == 404 or worker.generation != generation or route.state.upstream_lost:
    return _lost_execution(route)
...
if payload.task_id != route.upstream_id:
    raise_api_error(502, code="invalid_upstream_response", ...)
...
if remote_file.file_id != route.state.upstream_file_id or remote_file.file_name != route.state.execution.file_name:
    raise_api_error(502, code="invalid_upstream_response", ...)
```

注意，404、代际变化、`upstream_lost` 三种情况在代码里汇合到同一个 `_lost_execution`，而不是各自返回不同错误。这让客户端只需处理一种“上游丢失”的失败语义；内部诊断仍保留原始错误与路由信息。

### 关键机制与设计取舍

#### 机制：页坐标重写与坏页占位

读图目标：看清页范围重写、坏页记录与结果补页的先后关系。

```mermaid
flowchart TD
  accTitle: 页范围重写与坏页占位
  A([原始 PDF 与页范围]):::entry --> B{需要重写}:::core
  B -->|否| D[保留原字节]:::core
  B -->|是| E[重写并记录页映射]:::core
  E --> F[分析重写后的 PDF]:::core
  D --> F
  F --> G{存在坏页}:::warn
  G -->|是| H[插入空页占位]:::warn
  G -->|否| I([封装结果]):::ok
  H --> I
```

图中的不变量是“分析层只看到重写后的 PDF，输出层再按映射补页”。如果请求整本，`page_indices == list(range(page_count))` 时直接返回原字节；如果有坏页，`_insert_broken_pages` 按原始页号排序，把缺失页替换成空 `PageInfo`。::principle[页映射必须随结果走，不能依赖全局状态]

```python
# 源码：mineru/parser/mineru_parser.py 中的 _maybe_adjust_pdf_bytes（节选）
if suffix != "pdf":
    return file_bytes, None, None

with PDFDocument(file_bytes) as doc:
    page_count = doc.page_count
...
page_indices = parse_page_range(page_range, page_count)
if page_indices == list(range(page_count)):
    # 整本请求不复制 PDF，保持原始字节与页号一致。
    return file_bytes, None, None
rewrite_result = safe_rewrite_pdf_bytes_with_pdfium_result(file_bytes, page_indices=page_indices)
if rewrite_result.used_original:
    raise InvalidRequestError("file_corrupted", ...)
return rewrite_result.pdf_bytes or file_bytes, rewrite_result.retained_page_indices, rewrite_result.broken_page_indices
```

这个机制把“页码正确”从模型问题变成了边界问题：模型只需处理连续页，门面负责恢复用户视角的页号。代价是重写会产生额外字节与一次 PDF 打开，但换来了页范围、坏页与页映射的可验证性。

#### 机制：终态不可复活与取消收敛

读图目标：看清取消、后台清理与迟到成功之间的顺序。

```mermaid
sequenceDiagram
  accTitle: 取消后迟到结果为何不能复活任务
  box 调用方
    participant C as 客户端
  end
  box 服务端
    participant S as TaskStore
    participant B as 执行后端
  end
  participant W as 解析线程
  C->>S: POST 取消
  S->>S: 标记 canceled
  S->>B: cancel 子作业
  B-->>S: 请求已受理
  S-->>C: 返回 canceled
  W-->>B: 迟到完成结果
  B-->>S: 返回完成快照
  S->>S: 终态检查拒绝覆盖
  Note over S: 保留 canceled 与已完成结果
```

图中的顺序是：取消响应可以立即返回，因为 `TaskStore.cancel` 默认 `wait=False`；后台 `_dispatch_file` 在捕获取消后会等待 `backend.cancel`，再设置终态。即使原生线程还在收尾，客户端也不会看到 `completed` 覆盖 `canceled`。::warning[取消不是强制杀线程，而是状态收敛]

```python
# 源码：mineru/tasks/service.py 中的 TaskStore._apply_execution（节选）
if file.status in TERMINAL_TASK_STATUSES:
    # 终态是单向门：迟到成功、迟到失败都不能覆盖。
    return
...
if (execution.execution_id != file.execution_id
        or execution.file_id != file.file_id
        or execution.file_name != file.file_name):
    invalid_task_request("Execution file identity changed", ...)
...
if status in TERMINAL_TASK_STATUSES:
    file.finished.set()
    file.lease_refresh_at = time.monotonic() + 30
self._aggregate(record)
```

这段实现同时守住三条边界：终态不可覆盖、身份不可漂移、父任务只在子状态变化后聚合。代价是“取消”不能释放仍被原生线程读取的文件句柄，必须等线程自然结束；换来的是不会出现“客户端已取消，后台却发布结果”的竞态。

#### 机制：Router 代际隔离与结果租约

读图目标：看清代际检查与结果租约如何分别约束发布和保留。

```mermaid
flowchart TD
  accTitle: Router 的代际隔离与结果租约
  A([提交单文件]):::entry --> B[预占 Worker 代际]:::core
  B --> C[登记公共与上游身份]:::core
  C --> D{代际仍一致}:::core
  D -->|是| E[发布结果并续租]:::ok
  D -->|否| F[标记上游丢失]:::danger
  F --> G([返回 failed]):::danger
  E --> H([保留至租约结束]):::warn
```

Router 同时面对两种时间：Worker 的生命周期与结果的保留期。Worker 被替换后，代际号增加；结果在 Worker 上保留多久，则由 Router 持续续租。代际检查发生在提交与查询两个位置：提交时用 `require_worker_generation` 拒绝旧代际响应，查询时比较 `worker.generation` 与进入查询前记录的值。结果租约则由 `maintain_task_result_leases` 按 Worker 分组续租，单请求和整轮都有超时预算，慢 Worker 不会长期占据队首。

```python
# 源码：mineru/kit/router/tasks.py 中的 maintain_task_result_leases（节选）
for route in routes:
    now = time.monotonic()
    ...
    until = route.lease.retain_until
    ended = release or (until is not None and until <= time.time())
    headers = dict(route.state.upstream_headers)
    headers["x-mineru-task-lease-seconds"] = "0" if ended else "120"
    ...
    response = await _worker_request(..., headers=headers, ...)
    if response.status_code < 400:
        route.lease.refreshed_at = time.monotonic()
```

租约与代际的分离带来一个明确边界：Router 进程重启后，进程内的路由与租约都不存在，旧任务不会被自动接管；Worker 上的结果只能按自身保留期等待过期。这是有意的取舍——不承诺跨 Router 恢复，换取实现简单与不产生“幽灵任务”。

## 实践建议与设计启示

### 接入：从安装到第一个结果

如果只是想本地解析一份文档，最短路径是安装基础包、下载模型、调用 `parse` 或启动 API Server。接入图里只有一条分叉：本地调用还是 HTTP 调用。

```mermaid
flowchart TD
  accTitle: 从安装到第一次解析
  A([安装 mineru]):::entry --> B[下载所需模型]:::core
  B --> C{调用方式}:::core
  C -->|本地| D[调用 parse 门面]:::core
  C -->|HTTP| E[启动本地服务]:::core
  E --> F[提交任务并轮询]:::core
  D --> G([结果与中间表示]):::ok
  F --> G
```

本地调用不需要数据库或网络服务；HTTP 调用把文件上传到服务端，适合多客户端与远程 GPU。两条路径共享 `MiddleJson` 与渲染结果，但缓存语义不同：本地 `parse` 不写 Doclib，HTTP Tasks 的结果状态保存在服务端进程内，重启不承诺恢复。

```bash
# 安装与启动本地 V1 API Server
uv venv --python 3.12 .venv
source .venv/bin/activate
uv pip install -U "mineru>=4.0,<5"
mineru-kit api-server --host 127.0.0.1 --port 8000 --tier standard
```

```python
# 客户端：提交 PDF，只解析前 3 页
from mineru.parser import MinerUApiParser

parser = MinerUApiParser(api_url="http://127.0.0.1:8000", tier="standard", include_images=True)
result = parser.parse("document.pdf", page_range="1-3")
print(result.markdown())
```

如果服务不在本机，上传意味着文档离开本地；未显式选择远端解析时，MinerU 不会自动把本地文档发给远端服务。远程 VLM 与远程 Tasks 是两种不同的网络依赖，配置时要分开看。

### 部署：单机 API 与多 Worker Router

单机部署只需要一个 API Server；多 Worker 部署在客户端与 Worker 之间加一层 Router。Router 可以托管本地 GPU Worker，也可以聚合已有 API Server。部署边界如下：

```mermaid
flowchart TD
  accTitle: Router 与解析 Worker 的部署边界
  subgraph Edge[调用方]
    C[SDK 或 CLI]:::entry
  end
  subgraph Routing[Router 进程]
    R[Router 任务代理]:::core
    S[(源缓存)]:::store
  end
  subgraph Workers[解析 Worker]
    W1[Worker A]:::core
    W2[Worker B]:::core
  end
  subgraph Storage[本地状态]
    F1[(A 产物)]:::store
    F2[(B 产物)]:::store
    D[(文档库 SQLite)]:::store
  end
  C --> R
  R --> S
  R --> W1
  R --> W2
  W1 --> F1
  W2 --> F2
  C --> D
```

Router 的公共 ID、源缓存、路由与租约都在进程内，重启后不恢复旧任务；Worker 的结果保留期由 Router 续租，但 Router 丢失后租约自行结束。Doclib 是独立的本地库，不与 Router 共享 SQLite。

```yaml
# 最小部署片段：单机 API 服务（节选自仓库 compose 配置）
services:
  mineru-api:
    image: mineru:4
    profiles: ["api"]
    ports:
      - "8000:8000"
    entrypoint: ["mineru-kit"]
    command:
      - api-server
      - --host
      - 0.0.0.0
      - --port
      - "8000"
```

```mermaid
flowchart TD
  accTitle: 多 Worker 升级顺序与调度条件
  N0["旧 Worker"]
  N1["升级 Worker"]
  N2["升级 Router 和客户端"]
  N3["不参与调度"]
  N4["参与调度"]
  N0 -->|"先升级 Worker"| N1
  N1 -->|"再升级 Router 和客户端"| N2
  N0 -->|"未声明新 Tasks 能力"| N3
  N1 -->|"声明新 Tasks 能力"| N4
```

生产部署还要考虑模型下载源、GPU 显存、`mineru-kit api-server` 的档位与并发。多 Worker 时建议先升级 Worker，再升级 Router 和客户端；旧 Worker 不声明新 Tasks 能力时不会参与调度。

### 选型：三种入口的适用条件

```mermaid
flowchart TD
  accTitle: 三种入口如何选择
  A([要解析文档]):::entry --> B{需要本地库与搜索}:::core
  B -->|是| C[使用 Doclib]:::core
  B -->|否| D{需要多客户端 HTTP}:::core
  D -->|是| E[使用任务 API]:::core
  D -->|否| F[使用 parse 门面]:::core
```

| 条件 | 选择 | 代价与边界 |
| --- | --- | --- |
| 单机批处理、嵌入脚本、不需要缓存 | `parse` / `mineru-kit parse` | 无 Doclib 缓存；每次调用独立准备输入 |
| 需要本地文件库、搜索、locator 阅读、watch | Doclib | 引入 SQLite、FTS 与后台 Worker；本地状态需维护 |
| 多客户端、远程 GPU、需要上传与轮询 | Tasks API / Router | 上传会离开本地；Router 进程内状态不跨重启恢复 |
| 只需要同步 multipart 包装 | `file-parse` 服务 | 它复用 Tasks，超时返回 202 不等于取消上游 |

选型的核心不是“哪个更快”，而是“谁拥有状态”。不需要持久缓存时，直接用无状态门面最省心；需要本地索引时，Doclib 的页覆盖与 FTS 才有价值；需要把解析能力开放给多个客户端时，Tasks 的逐文件协议比自定义 HTTP 接口更容易恢复。

### 排障：先看状态，再看边界

```mermaid
flowchart TD
  accTitle: 按状态定位解析问题
  A([任务异常]):::entry --> B{当前状态}:::core
  B -->|等待上传| C[检查上传链接]:::warn
  B -->|排队| D[检查 Worker 能力]:::warn
  B -->|运行中| E[检查超时与日志]:::warn
  B -->|失败| F[按错误码定位]:::danger
  C --> G([同任务重试上传]):::ok
  D --> G
  E --> G
  F --> G
```

| 可观察症状 | 先检查 | 下一步 |
| --- | --- | --- |
| `waiting-file` 长时间不变 | 上传链接是否过期、客户端是否真的 PUT 成功 | 用同一 `task_id` 重传缺失文件，不重建任务 |
| `pending` 不前进 | Worker 是否有该档位与输出格式能力 | 看 `/v1/tiers` 与 Worker 健康状态，必要时换 Worker 或档位 |
| `running` 超时 | `task_timeout`、Worker 日志、模型是否卡住 | 查看错误码，确认结果预留是否已撤销，再决定重试 |
| `failed` 带 `invalid_upstream_response` | Worker 返回的任务/文件身份是否变化 | 检查 Router 与 Worker 版本、代际和 URL 配置 |

排障时不要先改客户端重试策略。先确认状态属于哪一层：`waiting-file` 是上传问题，`pending` 是调度问题，`running` 是执行问题，`failed` 是结果问题。Router 场景下还要额外检查“公共 ID 与上游 ID 是否仍一一对应”，因为旧 Worker 的迟到响应会被主动拒绝。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 解析可能很慢，HTTP 不能同步等待 | 创建任务立即返回，后台推进，客户端轮询 | 状态存储从进程内改为 Redis/数据库；增加任务恢复 | 断连后重新查询同一任务，已完成文件不重跑 |
| 原生线程不可强制中断 | 取消只收敛状态，终态不可复活 | 需要真正的计算中断时，改用可取消的进程或子任务 | 取消后注入迟到成功结果，状态仍为 `canceled` |
| 多 Worker 需要统一入口 | 公共 ID 与上游 ID 分离，代际检查 | 多 Router 时需要共享路由或一致性哈希；不能只靠进程内表 | 替换 Worker 后查询旧任务，返回失败而非旧结果 |
| 相同内容可能重复提交 | 内容哈希 + 引用计数 + 页覆盖 | 跨节点共享缓存时，引入对象存储与分布式锁 | 顺序请求只产生缺页批次；并发请求需加唯一约束后验证 |
| 结果需要保留一段时间 | 结果租约与任务保留期分开 | 多租户场景按租户配额与保留策略调整 | 租约到期后下载失败，Worker 结果被回收 |

### 已知限制与边界

- Router 的公共 ID、源缓存、路由和租约都在进程内；Router 重启后不保证旧任务恢复，也不提供跨 Router 的任务接管。
- Router 不提供全局负载统计；多 Router 拓扑需要自己保证无环与容量规划。
- Tasks 没有 SSE 事件端点，客户端通过 `GET` 轮询；Router 的 Files 内容接口才做字节流式转发。
- 取消不保证立即中断不可中断的本地线程；已完成文件的结果会保留，未完成文件进入 `canceled`。
- Doclib 以 SQLite 保存本地库状态，解析由队列与执行服务完成；GPU 调度细节不在数据库层。
- Doclib 的覆盖检查与插入不在同一事务，源码未设置唯一约束；极端并发下可能创建重叠批次，材料未说明有并发去重保证。
- 远程 VLM 与远程 Tasks 是不同服务：前者接收推理输入，后者接收源文件；不要把两者当成同一个“远端解析”开关。

## 参考来源

### 相关高星 GitHub 仓库

- [docling-project/docling](https://github.com/docling-project/docling)：另一套文档转换工具链，可用于对照“统一文档模型 + 多格式导出”的架构取舍。
- [datalab-to/marker](https://github.com/datalab-to/marker)：PDF 到 Markdown 的转换实现，适合对照 PDF 解析流水线与模型编排。
- [PaddlePaddle/PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)：OCR 工具链，适合对照文本检测、识别与版面分析的工程边界。

### 相关深度文章与官方资料

- [MinerU: An Open-Source Solution for Precise Document Content Extraction](https://arxiv.org/abs/2409.18839)：论文摘要说明了 MinerU 的 PDF-Extract-Kit 模型与前后处理思路，可作为理解解析内核的背景。
- [MinerU Tasks 文档](https://opendatalab.github.io/MinerU/zh/usage/tasks/)：核对了创建、上传、查询、取消、逐文件状态与输出格式的公开协议。
- [MinerU Python SDK 文档](https://opendatalab.github.io/MinerU/zh/usage/sdk_api/)：核对了无状态 `parse` 与 `MinerUApiParser` 的调用方式及批处理边界。
- [MinerU Router 部署文档](https://opendatalab.github.io/MinerU/zh/deployment/router/)：核对了 Worker 分配、结果租约、动态注册与重启边界。
- [Docling Documentation](https://docling-project.github.io/docling/)：用于对照文档转换系统的统一模型、解析后端与导出接口设计。
