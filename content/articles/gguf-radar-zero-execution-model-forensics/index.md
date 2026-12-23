---
slug: gguf-radar-zero-execution-model-forensics
title: GGUF Radar 源码导读：把模型文件当作不执行的证据账本
summary: 从不执行模型和模板的约束出发，拆解 GGUF Radar 如何用有界解析、模板静态污点流、覆盖账本与无损重建，把模型供应链检查变成可复现的工程流程。
topics:
- open-source
tags:
- architecture
- ai-security
- gguf
- llm-security
- malware-analysis
language: zh
status: published
access: free
published_at: 2026-12-23
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/root0ne/gguf-radar
  references: []
  generated_at: 2026-12-23T11:44:48.864Z
---

## 核心结论

GGUF Radar 的价值不在“特征库有多长”，而在于它把模型文件拆成了三类可独立验证的事实：**结构边界**、**模板数据流**和**覆盖范围**。它不加载模型、不渲染模板，却能在本地或只读远端文件上给出稳定判决。

- 扫描器先算出“运行时应当读到哪”，再检查边界之外、填充区、未使用位和模板文本；==先建立合法边界，再判断越界内容，比枚举恶意样本更耐久==。
- 判决不是单一布尔值。`CLEAN` 必须同时满足“检查跑满”和“没有发现”，所以 `INCOMPLETE` 是一等公民。
- 模板检查只解析 Jinja2 语法树并跟踪消息内容流，不调用模板引擎渲染；条件分支按“是否写出新的固定散文”判级。
- `sanitize` 是另一条独立路径：它重建文件、清零未使用位、丢弃尾部覆盖，但保留模板，除非用户显式替换或移除。

::principle[安全工具最重要的能力不是“报出可疑”，而是明确说出自己检查了什么、没检查什么]

## 背景

GGUF 把权重、元数据和聊天模板放进同一个容器。运行时按元数据与张量表定位张量，只读声明范围，因此**尾部覆盖**、对齐填充和零缩放块未使用位都可藏数据。`tokenizer.chat_template` 又是每次推理前执行的 Jinja2 程序。

```mermaid
flowchart LR
    accTitle: GGUF 文件从开头到结尾的四个可验证区域
    A[头与元数据]:::entry --> B[张量表]:::core --> C[对齐填充]:::store --> D[张量数据]:::store --> E[尾部覆盖]:::warn
```

运行时只消费图中前四段中被声明的部分；尾部覆盖不会被加载器读取，却会随模型分发。模板藏在第一段，修改它不必改权重。2026 年的公开攻击正是把尾部程序与模板触发命令组合起来，另一组样本则用触发词让代理下载脚本。

这解释了项目的核心约束：**不能执行不可信内容**，因为模板或载荷一旦运行就失去了检查的意义；**必须处理超大文件**，因为一个 GGUF 动辄数十 GB；**必须承认远端扫描的局限**，因为不下载权重就无法检查权重。本文核对版本为 0.2.8，提交为 `d2d693c`。

## 深入分析

```mermaid
flowchart TD
  accTitle: 四节如何展开
  N0["全景"]
  N1["组件"]
  N2["链路"]
  N3["机制"]
  N0 -->|先看系统分工| N1
  N1 -->|沿调用链看证据汇合| N2
  N2 -->|抽出边界设计| N3
```

下面四节按“全景、组件、链路、机制”展开，并沿用同一个 CI 发布门禁用例：先看系统怎样分工，再沿真实调用链看证据如何汇合，最后抽出可迁移的边界设计。

## 系统全景

设想一个发布门禁：工程师在 CI 里收到一个 Hugging Face 仓库地址，希望在任何模型进入内部制品库前回答三个问题：模板有没有可疑指令、文件尾部有没有附加程序、这次检查覆盖了哪些字节。约束是同一进程内完成、不运行模型，也不能把几十 GB 权重全部下载到 runner。

```mermaid
flowchart TD
    accTitle: 扫描主链路的分层组件与依赖方向
    subgraph "CLI 进程"
        A([任务分派]):::entry
        G[判决汇总]:::ok
    end
    subgraph "本机分析"
        B[GGUF 解析]:::core
        C[模板静态分析]:::core
        D[(GGUF 文件)]:::store
    end
    subgraph "远端网络"
        E[远端扫描]:::async
        F[模型仓库服务]:::external
    end
    A --> B
    B --> C
    B --> D
    A --> E
    E --> F
    B --> G
    E --> G
```

主链路中，**任务分派**只决定目标落到本地还是远端，**GGUF 解析**把字节变成有偏移的结构报告，**模板静态分析**把文本变成有严重级的发现，**判决汇总**把证据和缺口压成一个最终值。远端扫描不读取权重，所以它必须把缺口写进结果，而不是把“没发现”当成“干净”。

```mermaid
flowchart TD
    accTitle: 重建与基线对比两条旁路的能力边界
    subgraph "本机进程"
        A([GGUF 重建]):::entry
        B[GGUF 解析]:::core
        C[(新 GGUF)]:::store
        D([模板基线对比]):::entry
        E[基线模板加载]:::core
        G[模板静态分析]:::core
    end
    subgraph "远端网络"
        F[模型仓库服务]:::external
    end
    A --> B
    B --> C
    D --> B
    D --> E
    E --> F
    D --> G
```

图中两条旁路共享解析器和模板分析器，但写权限不同：重建路径只写一个新文件，基线路径只读目标与基线。共享证据模型让“扫描发现”和“重建修复”不会各算一套偏移；独立的输出路径又保证审计不会顺手改写原件。

| 子系统 | 组件与入口 | 调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 入口与编排 | `scan_targets`、`scan_local_gguf`、`scan_hf_target` | CLI、Python API | 混合目标列表，输出有序的 `RemoteTargetResult` | 只保留本次扫描结果，不落盘 | `src/gguf_radar/hf_scanner.py` |
| 本机格式取证 | `parse_gguf_file`、`parse_gguf_stream` | 本地扫描、对比、重建 | 文件流与大小，输出 `GGUFForensicReport` | 报告持有偏移、张量、填充与模板证据 | `src/gguf_radar/parser.py` |
| 权重块取证 | `scan_dead_blocks` | 解析器 | 张量表与块布局，输出 `DeadBlockStegoReport` | 流式累加计数，不保留整张量 | `src/gguf_radar/parser.py` |
| 模板静态分析 | `analyze_chat_template` | 本地/远端扫描、基线对比 | 模板文本，输出 `TemplateForensicReport` | 发现与风险分属于报告 | `src/gguf_radar/template_ast.py` |
| 远端读取 | `scan_hf_target`、`scan_remote_gguf_file` | 任务分派 | 仓库地址与令牌，输出文件结果和 `not_checked` | 不缓存权重，不写本地文件 | `src/gguf_radar/hf_scanner.py` |
| 无损重建 | `sanitize_gguf_file` | CLI、Python API | 输入文件，输出新文件与重建摘要 | 唯一写文件路径，原件只读 | `src/gguf_radar/cdr.py` |
| 模板基线 | `compare_target`、`compare_templates` | CLI | 目标与显式基线，输出 `CompareResult` | 只读，不修改目标 | `src/gguf_radar/compare_template.py` |

职责按“谁能读、谁能判、谁能写”划分：解析层只回答字节是否在声明区间，模板层只回答文本与数据流是否改变模型读到的内容，扫描层只汇总证据与缺口，重建层是唯一写文件的模块。若把解析、判决和重建合成一个大函数，远端扫描会很难证明自己没有写入副作用，新增一种块格式也会同时牵动判决和重写逻辑。

## 核心组件逐一拆解

在进入组件前，先看结果对象。仓库没有为状态定义枚举，也没有把“报告”和“发现”做成继承体系，而是用几个可变 dataclass 组合出完整证据链。

```mermaid
classDiagram
    accTitle: 证据对象的真实类型与组合关系
    class GGUFForensicReport {
      +int alignment
      +int expected_eof_offset
      +list~RawKVEntry~ kv_entries
      +list~TensorEntry~ tensors
      +DeadBlockStegoReport dead_block_report
      +get_kv_dict_last_wins() dict
    }
    class RawKVEntry {
      +str key
      +int start_offset
      +int value_type
    }
    class TensorEntry {
      +str name
      +tuple~int~ dims
      +int ggml_type
      +int byte_size
    }
    class DeadBlockStegoReport {
      +int zero_scale_blocks
      +int nonzero_payload_in_dead_blocks
      +int neg_zero_scale_blocks
    }
    class FileScanResult {
      +str verdict
      +list~TemplateFinding~ template_findings
      +list~dict~ not_checked
    }
    class TemplateFinding {
      +str severity
      +str category
      +str description
    }
    GGUFForensicReport *-- RawKVEntry
    GGUFForensicReport *-- TensorEntry
    GGUFForensicReport *-- DeadBlockStegoReport
    FileScanResult *-- TemplateFinding
    FileScanResult ..> GGUFForensicReport : 投影
```

组合关系都对应字段：`GGUFForensicReport` 持有元数据、张量与块报告，`FileScanResult` 持有模板发现与缺口。类型只保证字段存在；`verdict` 与 `severity` 是普通字符串，合法值靠 `compute_verdict` 和调用方检查。这样易扩展，但拼写错误不会被类型检查拦住。

`src/gguf_radar/hf_scanner.py` 的 `FileScanResult` 把“证据”与“覆盖”放在同一个对象里，避免判决时再去全局查状态：

```python
@dataclass
class FileScanResult:
    target: str
    source_type: str
    verdict: str = "CLEAN"
    bytes_inspected: int = 0
    # 缺口不是日志，而是判决输入：有缺口就不能 CLEAN
    not_checked: list[dict[str, str]] = field(default_factory=list)
    zero_scale_data_blocks: int = 0
    dead_block_payloads: int = 0
    template_findings: list[TemplateFinding] = field(default_factory=list)
    error: str | None = None
```

代码为节选，注释为讲解补充。它让“是否检查过”与“发现了什么”处在同一生命周期：解析器填计数，扫描器补 `not_checked`，最后才写 `verdict`。`severity` 同样是字符串，新增判决分支必须在 `compute_verdict` 显式处理。

### 子系统 A：入口与任务编排

#### `scan_targets`：把混合目标变成有序结果

入口要接受本地文件、目录、模型仓库地址、目标列表，并把它们统一成同一种结果。它不解析 GGUF，也不运行模板，只负责分类、展开、并发调度和结果排序。

```mermaid
flowchart TD
    accTitle: 混合目标如何分派到本机或远端扫描
    A([混合目标]):::entry --> B{路径存在}
    B -->|文件| C[[本地扫描]]:::core
    B -->|目录| D[展开目录与链接]:::core
    B -->|不存在| E{模型仓库地址}
    D --> C
    E -->|是| F[[远端扫描]]:::async
    E -->|否| G([返回 ERROR]):::danger
```

`Path.exists` 优先于地址解析，所以一个恰好与仓库 ID 同名的本地路径不会被误当成远端目标。目录展开会按文件内容识别 GGUF，并按 inode 或路径键去重；符号链接可以读，但同一个文件只扫描一次。并发只发生在展开后的目标层，结果再按原始下标重排，保证输出顺序与输入一致。

| 输入形态 | 识别方式 | 典型输出 | 失败行为 |
| --- | --- | --- | --- |
| 单个本地 GGUF | 常规文件或目录内容探测 | 一个 `FileScanResult` | 不存在或不可读为 `ERROR` |
| 目录 | 扩展名加前四字节探测 | 每个文件一个结果，空目录为 `INCOMPLETE` | 未读子项写入缺口 |
| 仓库地址 | `parse_hf_target` | 一个 `RemoteTargetResult` | 404/403 转为 `ERROR` |
| 目标列表 | 按换行读取，跳过空行与注释 | 多个目标结果 | 列表不可读为 `ERROR` |
| 模板文件 | 固定文件名或追加模板目录 | 模板分析结果 | 过大或 gated 不冒充干净 |

`src/gguf_radar/hf_scanner.py` 的 `scan_targets` 在并发后按下标回收结果，这是一个很小但可迁移的契约：

```python
if len(expanded) <= 1 or workers <= 1:
    return [_run_one(it) for it in expanded]

results_by_idx: dict[int, RemoteTargetResult] = {}
# 提交时记住下标：完成顺序不可控，但报告顺序必须可控
with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
    fut_map = {pool.submit(_run_one, it): idx for idx, it in enumerate(expanded)}
    for fut in as_completed(fut_map):
        results_by_idx[fut_map[fut]] = fut.result()
return [results_by_idx[i] for i in range(len(expanded))]
```

代码为节选，注释为讲解补充。这里没有共享可变累加器，每个任务返回自己的结果，失败也只影响对应目标；如果直接按完成顺序追加，CI 报告会随网络抖动改变行序，难以做 diff。

**设计与实践**

- 核心设计：分类在入口完成，解析在工作函数完成，排序在出口完成。
- 必须保持的不变量：同一输入集合产生稳定顺序；单个目标异常不污染其他目标。
- 可迁移实践：任务并发时用“提交下标 + 结果字典”恢复顺序，适合 CI 报告、批量扫描和日志聚合。
- 代价与替代：保留全部结果会占用与目标数成正比的内存；流式输出可以降内存，但必须额外定义顺序或显式无序。
- 最小契约与边界测试：任务函数返回独立结果；测试让第一个任务慢、第二个任务快，断言输出仍按输入顺序排列。

**子系统设计与实践**

- 分工：`scan_targets` 只编排，`scan_local_gguf` 与 `scan_hf_target` 各自负责本机/远端取证。
- 共同保证：所有入口最终都落成同一种 `RemoteTargetResult`，调用方不为目录和仓库写两套逻辑。
- 可迁移实践：把“路径解析”“扫描”“汇总”分开，输入分类器可以替换而判决不感知。
- 代价与简化：事件驱动框架可以替代线程池，但当前规模下线程池更小；代价是需要自己保证异常收集与顺序。
- 边界测试：混合列表包含缺失路径、空目录和正常文件，断言结果为 `ERROR`、`INCOMPLETE`、`CLEAN` 且顺序不变。

### 子系统 B：本机格式取证

#### `parse_gguf_file`：先算合法边界，再读边界之外

解析器不信任头部的计数，也不按文件长度倒推结构。它按 GGUF 的声明顺序读出元数据表与张量表，计算对齐后的数据区起点，再用每个张量的形状和量化块大小算出终点。这个终点既是“运行时应当读到哪里”，也是后续所有越界检查的基准。

```mermaid
flowchart TD
    accTitle: GGUF 流如何从声明结构得到可检查区间
    A([GGUF 字节流]):::entry --> B[读取头与元数据]:::core
    B --> C[读取张量表]:::core
    C --> D{张量表完整}
    D -->|否| E[记录未检查范围]:::warn
    D -->|是| F[计算期望数据终点]:::core
    F --> G[检查填充与尾部]:::warn
    F --> H[检查张量块]:::core
```

`_SafeReader` 把每次读取变成带上限的精确读取：短读抛 `IncompleteBufferError`，超长字符串直接拒绝。`open_regular_file` 拒绝设备、管道和套接字，避免 `/dev/zero` 让扫描永不结束。未知量化类型不猜大小，依赖它的尾部检查会被标为未完成。

```python
tensor_dir_end_offset = reader.tell() if tensor_dir_complete else header_end_offset
# 数据区按对齐值向上取整，这是 GGUF 的声明边界
data_section_offset = align_offset(tensor_dir_end_offset, alignment) if tensor_dir_complete else 0

if tensor_dir_complete and tensors:
    for te in tensors:
        te.abs_offset = data_section_offset + te.rel_offset
    # 未知类型无法计算 byte_size，因此不能声明 expected_eof
    if not unknown_qtypes:
        last_t = max(tensors, key=lambda t: t.abs_offset + t.byte_size)
        expected_eof = last_t.abs_offset + last_t.byte_size
    else:
        expected_eof = 0
```

`src/gguf_radar/parser.py` 中的 `parse_gguf_stream`。代码为节选，注释为讲解补充。`expected_eof` 为零不是“文件在零处结束”，而是“终点未知”；扫描层据此禁止检查尾部覆盖，并把 `end_of_file` 写成未检查。这正是未知格式不会得到 `CLEAN` 的原因。

**设计与实践**

- 核心设计：不按“看起来像什么”猜测格式，只按声明的计数、对齐和张量尺寸计算。
- 必须保持的不变量：所有偏移都来自同一次解析；未知类型使依赖尺寸的检查显式失败关闭。
- 可迁移实践：对二进制容器先建立“声明区间”，再做签名和熵检查，能同时避免误报和漏报。
- 代价与替代：完整张量表需要额外内存，但远小于权重；用 mmap 可省读拷贝，却更难限制恶意计数和截断输入。
- 最小契约与边界测试：截断张量表必须返回未完整标记；测试把文件截在最后一个张量中间，断言报告指出越界且无 `CLEAN`。

#### `scan_dead_blocks`：把未使用位读成证据，而不是直接判罪

量化块的缩放因子归零后，反量化结果对该块的所有权重都是零，但块里仍可能留有量化器写入的字节。攻击者可以把数据塞进这些“不会影响权重”的位置。检测器必须区分三种情况：量化器正常留下的舍入残渣、可识别的文件或文本、以及分布明显不像量化器输出的数据。

```mermaid
flowchart TD
    accTitle: 量化张量如何流式抽取未使用字节并生成证据
    A([量化张量]):::entry --> B[按格式取块布局]:::core
    B --> C[分块读取字节]:::core
    C --> D{缩放因子为零}
    D -->|是| E[抽取未使用字节]:::core
    D -->|否| F[仅统计部分未使用位]:::warn
    E --> G[内容与分布判定]:::core
    F --> H[(报告与可疑张量)]:::store
    G --> H
```

每个张量按固定字节数分块，用 NumPy 掩码提取缩放为零时不参与加权的位。检测分为内容与统计：签名或长文本可升级为 `MALICIOUS`；平坦度、峰值规则与 IQ 相似度只产生 `SUSPICIOUS`。普通零缩放块只计数，因为 fp16 舍入为零很正常。

```python
held, _, _ = unused_data(blocks, layout, scale)
# 只取缩放为零的块：其余块里未使用位只计数，不参与内容判定
data_idx = held[(all_zero | only_d)[held]]
entry["zero_scale_blocks"] += int(np.sum(all_zero | only_d))
entry["zero_scale_data_blocks"] += int(data_idx.size)
if data_idx.size == 0:
    continue

sub = blocks[data_idx]
rule_breaker = np.zeros(data_idx.size, dtype=bool)
if layout.peak_rule:
    rows = sub[:, layout.unused_all]
    has_peak = np.any((rows == 0x7F) | (rows == 0x81), axis=1)
    # Q8_0 的量化器不会写 -128，也不该缺少峰值
    rule_breaker = ~has_peak | np.any(rows == 0x80, axis=1)
content.feed(sub, only_d[data_idx], first + data_idx, rule_breaker)
```

`src/gguf_radar/parser.py` 中的 `scan_dead_blocks`。代码为节选，注释为讲解补充。`content.feed` 接收候选块和“是否违反量化器规则”的标签，后续平坦度流也只消费候选块。所有累加器在张量循环外统一收尾，所以结果不依赖读取分块的大小。

**设计与实践**

- 核心设计：先按格式算“哪些位无权重依赖”，再按多种证据分别计数；证据级别与判决分离。
- 必须保持的不变量：`zero_scale_data_blocks` 本身不改变判决；只有内容、规则破坏或统计异常才升级。
- 可迁移实践：对稀疏或压缩格式做取证时，把“可读位”“可忽略位”“必须告警的证据”拆成不同计数器。
- 代价与替代：全量扫描约等于读一遍文件；更简单的哈希只适合精确匹配，遇到加密或压缩载荷就失效。
- 最小契约与边界测试：正常舍入残渣保持 `CLEAN`；在零缩放块的未使用字节写入文本，断言 `MALICIOUS` 且 `sanitize` 后消失。

**子系统设计与实践**

- 分工：格式解析提供偏移与布局，块检测器只处理张量内容；判决层只消费报告字段。
- 共同保证：未知类型、截断张量和未读区间都不会被包装成“完整检查”。
- 可迁移实践：在容器审计中把“结构完整”和“内容可疑”做成两个独立结果，避免解析失败被误判为安全。
- 代价与简化：完整支持所有量化格式需要维护布局表；只支持少数格式时，应把未知格式显式标记为未检查。
- 边界测试：构造一个只有零缩放块、且块内为可打印文本的 Q8_0 文件，断言内容证据触发 `MALICIOUS`，而不是仅增加计数。

### 子系统 C：模板静态分析与基线对比

#### `analyze_chat_template`：没有渲染器的执行语义

模板是聊天格式的一部分，运行时会在每次推理前把消息渲染成模型输入。攻击者不需要逃逸模板沙箱，只要用普通条件分支就能在特定输入下插入指令。因此分析器放弃“渲染后看输出”，改为解析 Jinja2 AST，分别检查常量文本、内容数据流、工具调用位置和生成位置。

```mermaid
flowchart TD
    accTitle: 模板文本如何被拆成四类静态检查
    A([模板文本]):::entry --> B[Jinja2 语法树]:::core
    B --> C[常量折叠扫描]:::core
    B --> D[消息内容污点]:::core
    B --> E[工具与转写位置]:::core
    D --> F[分支判级]:::core
    C --> G[风险分与发现]:::store
    E --> G
    F --> G
```

`env.parse` 只构造 AST，不执行节点；`_GenerationTag` 原样返回 `{% generation %}` 内容，使解析器接受该扩展。`_Folder` 计算有限常量字符串并设预算。`_ContentFlow` 把消息内容、派生变量和测试连起来，判断分支是否读取用户或工具内容。

```python
# 只解析，不执行：模板可能来自不可信模型文件
env = jinja2.Environment(extensions=[jinja2.ext.loopcontrols, _GenerationTag])
ast = env.parse(template_str)

adjacent = _adjacent_string_pairs(ast)
folder = _Folder(ast)
messages = _Messages(ast)
flow = _ContentFlow(ast, folder, messages)
arm_text = _ArmText(ast, folder)

# 只有测试读取了消息内容或其派生值，才进入条件炸弹判级
if flow.reads_content(test):
    literals = flow.literals(test)
    non_benign = [s for (s, number) in literals if number or not _is_benign(s)]
```

`src/gguf_radar/template_ast.py` 中的 `analyze_chat_template`。代码为节选，注释为讲解补充。判级看各分支固定散文差集：某分支写出其他分支没有的三词以上文本，给 `HIGH`；只差标记、空思考块或消息文本，则降为 `INFO`。

**设计与实践**

- 核心设计：不渲染模板，改用语法树、常量求值和内容污点三条互补路径。
- 必须保持的不变量：分析过程绝不调用模板执行；预算耗尽时必须留下 `template_analysis_limit`，而不是静默截断。
- 可迁移实践：分析不可信模板时，用解析器加有界解释器，禁止把模板交给真实运行时做“试跑”。
- 代价与替代：自定义求值器覆盖不了所有 Jinja 语义；更完整的方法需要隔离渲染，但会引入逃逸和资源耗尽风险。
- 最小契约与边界测试：模板中包含经典的 Python 逃逸字符串时，断言只产生发现且没有执行；构造超过循环上限的模板，断言出现分析上限标记。

#### `compare_target`：用显式基线替代模式匹配

模式匹配能抓到已知载荷，却抓不到“没有关键词的轻微改写”。基线对比换一个问题：目标模板与用户指定原始模型是否相同。它不做启发式判断，只做规范化文本比较、差异输出和有限历史检索；差异本身仍需要人读。

```mermaid
flowchart TD
    accTitle: 目标模板与显式基线如何得到三种结果
    A([目标 GGUF]):::entry --> C[提取命名模板]
    B([显式基线]):::entry --> D[按固定顺序读取模板]
    C --> E[统一换行与末尾空行]:::core
    D --> E
    E --> F{文本一致}
    F -->|是| G([IDENTICAL]):::ok
    F -->|否| H[输出差异并查历史版本]:::warn
```

基线按 `chat_template.jinja`、`chat_template.json`、`tokenizer_config.json` 的固定顺序读取，与 Transformers 一致。目标与基线按名称配对，只忽略换行风格和一个末尾换行；其他差异都算不同。

文件元数据里自称的来源只用于提示，不能自动成为基线，因为被检查的文件可以伪造这些字段。

```python
def normalize_template(text: str) -> str:
    # 只接受换行风格与一个末尾换行，它们不改变渲染结果
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return text[:-1] if text.endswith("\n") else text

# 按名称取并集，避免某个命名模板只在一边存在时被漏掉
out: list[TemplateComparison] = []
names = [n for n in (*base, *target) if n in base or n in target]
for name in dict.fromkeys(names):
    b, t = base.get(name), target.get(name)
    cmp = TemplateComparison(name=name, status="IDENTICAL")
    if b is not None and t is not None and normalize_template(b) == normalize_template(t):
        # 即使规范化后相等，也记录原始文本是否逐字一致
        cmp.exact = b == t
        out.append(cmp)
        continue
```

`src/gguf_radar/compare_template.py` 中的 `normalize_template` 与 `compare_templates`。代码为节选，注释为讲解补充。对比命令在主仓库历史上做有限回溯；命中旧版本时给出 `OLDER`，表示“没有编辑证据”，但不等价于“旧模板安全”。

**设计与实践**

- 核心设计：把“是否恶意”拆成“是否与可信基线一致”，模式检查只做补充证据。
- 必须保持的不变量：基线必须由调用方显式给出；只读目标和历史，不把目标元数据当成可信来源。
- 可迁移实践：给配置、模板、构建脚本建立可审计的基线哈希，并保留“旧版本匹配”这一中间结论。
- 代价与替代：需要额外获取基线，且基线本身可能恶意；哈希白名单更便宜，但无法解释差异和定位旧版本。
- 最小契约与边界测试：仅替换 CRLF 与末尾换行应判 `IDENTICAL`；把内部一个空格改掉应判 `DIFFERENT`；伪造来源元数据不改变结果。

**子系统设计与实践**

- 分工：静态分析负责发现模式，基线对比负责证明“与原始文本不同”，二者共享同一模板发现器。
- 共同保证：模板改写与隐蔽条件分支都能留下可读证据，且不会执行模板。
- 可迁移实践：把“未知模式检测”和“完整性对比”同时提供，前者覆盖新攻击，后者覆盖已知来源的静默篡改。
- 代价与简化：基线对比依赖可信基线，部署时应把基线版本写入策略；模式检查可以单独运行，但会退化为有限覆盖。
- 边界测试：同一模板只改换行判 `IDENTICAL`；在条件分支中加入一句固定指令，断言出现 `conditional_logic_bomb` 且对比仍显示差异。

### 子系统 D：远端读取与无损重建

#### `scan_hf_target`：只取必要字节，并把缺口留在结果里

```mermaid
sequenceDiagram
  accTitle: 如何避免全文件下载
  participant N0 as 远端扫描
  participant N1 as Hugging Face
  participant N2 as GGUF
  N0 ->> N1 : 通过API列出仓库文件
  N1 ->> N0 : 返回文件列表
  N0 ->> N2 : Range读取文件头
  N2 ->> N0 : 返回文件头
  N0 ->> N2 : Range读取尾部覆盖区
  N2 ->> N0 : 返回尾部覆盖区
  N0 ->> N2 : 抽样填充区
  N2 ->> N0 : 返回抽样结果
```

远端扫描的目标是“不下载权重也能先做第一轮判断”。它先通过 Hugging Face API 列出仓库文件，再对每个 GGUF 用 HTTP Range 自适应读取文件头；头完整后读取尾部覆盖区，并对填充区做有上限的抽样。整个流程没有全文件下载。

```mermaid
flowchart TD
    accTitle: 远端 GGUF 如何用自适应 Range 完成有限检查
    A([仓库地址]):::entry --> B[列出仓库文件]:::core
    B --> C[读取 GGUF 文件头]
    C --> D{张量表完整}
    D -->|否| E[提高 Range 上限]:::warn
    E --> C
    D -->|是| F[读取尾部覆盖样本]:::core
    F --> G[记录未检查并判决]:::warn
```

Range 预算从 512 KiB 起，按 2、6、16、32 MiB 递增；新字节喂给同一个部分解析器，直到张量表完整。填充区只读首张量前最多 1 MiB，尾部最多读前后各 64 KiB。

权重或中间填充未读全时不会是 `CLEAN`；gated 仓库缺令牌直接 `ERROR`，避免把“被拒绝”当成“没发现”。

```python
# 头未完整时继续追加上限，直到张量表可解析或达到 32 MiB 预算
chunk_targets = [512 * 1024, 2 * 1024 * 1024, 6 * 1024 * 1024,
                 16 * 1024 * 1024, 32 * 1024 * 1024]
buf = b""
total_sz: int | None = None
rep = None
for target_end in chunk_targets:
    start_off = len(buf)
    req_end = target_end - 1 if total_sz is None else min(target_end - 1, total_sz - 1)
    chunk, t_sz = _http_fetch_range(url, start_off, req_end, token=token, timeout=timeout)
    buf += chunk
    parsed = parse_gguf_partial_bytes(buf, source_name=name, total_file_size=total_sz)
    if parsed.tensor_dir_complete or (total_sz is not None and len(buf) >= total_sz):
        rep = parsed
        break
```

`src/gguf_radar/hf_scanner.py` 中的 `_fetch_gguf_header_bytes`。代码为节选，注释为讲解补充。跨出 Hugging Face 域名时会移除 `Authorization`，避免令牌流向 CDN 之外的地址。

**设计与实践**

- 核心设计：用可增长但封顶的 Range 预算换取“头完整”，用抽样覆盖尾部，缺口显式写入结果。
- 必须保持的不变量：远端不读取权重就不报告 `CLEAN`；认证头只发给允许的域名；预算耗尽不重试成无限下载。
- 可迁移实践：远端取证接口应同时返回“读到的字节”和“没读到的区间”，并让调用方按策略决定是否阻断。
- 代价与替代：抽样可能漏掉尾部中段载荷；完整下载能覆盖，但成本和暴露面更高。可以先抽样，再对高风险目标下载。
- 最小契约与边界测试：模拟 401 响应应得到 `ERROR`；模拟只有头部的完整 GGUF 应得到 `INCOMPLETE`；跨域重定向后断言没有 `Authorization` 头。

#### `sanitize_gguf_file`：重建而不是删除字节

重建器选择“读出可信部分，再写一个新文件”，而不是在原文件上打补丁。新文件固定 32 字节对齐，丢弃最后一个张量之后的全部字节，清零填充与未使用位，并可选替换或移除模板。原文件始终只读，输出路径必须与输入不同。

```mermaid
flowchart TD
    accTitle: GGUF 重建如何保证输出是新文件且权重不变
    A([原始 GGUF]):::entry --> B{未知量化类型}
    B -->|是| C[拒绝并保留原件]:::danger
    B -->|否| D[重写头与元数据]:::core
    D --> E[按块复制并清零]:::core
    E --> F([写入新文件]):::ok
    F --> G[复扫验证]:::warn
```

未知量化类型会让重建器直接失败，因为无法判断哪些位可清零。已知类型由 `ZERO_SCALE_LAYOUTS` 给掩码，`canonicalize_tensor_bytes` 按块清零；负零缩放只在量化器不写负零的格式里归一。模板默认保留，因为清除隐藏数据不等于修复恶意模板。

```python
layout = ZERO_SCALE_LAYOUTS.get(ggml_type)
if layout is None:
    return raw, 0, 0  # 未知类型不猜布局
arr = np.frombuffer(raw, dtype=np.uint8).copy().reshape(-1, layout.block_bytes)
neg_zero, _, _ = classify_blocks(arr, layout)
dead, masks, clean = unused_data(arr, layout)
# 只对“负零会触发发现”的格式归一，其他格式保留量化器的原写法
if np.any(neg_zero):
    for offset in (layout.d, layout.dmin):
        if offset is not None:
            scale = arr[:, offset].astype(np.uint16) | (arr[:, offset + 1].astype(np.uint16) << 8)
            arr[scale == 0x8000, offset : offset + 2] = 0
# 只清除“没有权重依赖”的位，权重解码结果必须逐块保持一致
if dead.size > 0:
    arr[dead] = (arr[dead] & ~masks) | clean
return arr.tobytes(), int(dead.size), int(np.sum(neg_zero))
```

`src/gguf_radar/cdr.py` 中的 `canonicalize_tensor_bytes`。代码为节选，注释为讲解补充。重建函数在读元数据时关闭 `inspect_dead_blocks`，避免为了重建再跑一遍昂贵检测；写完后建议再扫描一次，确认清零没有带来新的异常。

**设计与实践**

- 核心设计：CDR 以重建代替原地修改，写入标准布局，保留所有权重与未选中的模板。
- 必须保持的不变量：原件不被修改；未知类型拒绝重建；清零只作用于无权重依赖的位。
- 可迁移实践：对不可信容器先复制到新路径，再重建；失败时保留原件和完整错误，便于人工接手。
- 代价与替代：重建占用与输入相近的磁盘空间；原地修补省空间，但无法在失败时回滚，也不适合做取证留档。
- 最小契约与边界测试：给 Q8_0 块写入标记后重建，逐块反量化断言前后权重完全相等；未知量化类型断言抛错且目标文件未创建。

**子系统设计与实践**

- 分工：远端层负责低成本筛查与覆盖声明，重建层负责离线、可验证的修复。
- 共同保证：远端结果不会冒充完整扫描，重建产物不会携带未使用位或尾部覆盖。
- 可迁移实践：把“检测”和“修复”分成两个命令与两个退出路径，修复必须失败关闭并可复扫。
- 代价与简化：完整重建需要支持所有块布局；只处理标准类型时，可以把未知类型显式留给人工。
- 边界测试：对含覆盖载荷的文件执行重建，断言覆盖字节被丢弃、权重张量哈希不变、复扫不再出现覆盖。

## 核心运行链路

本机扫描的典型成功路径从 CLI 开始，经过结构解析和两条独立取证分支，最后才一次性写入判决。下面这条时序把“谁读文件、谁写报告、谁决定结果”放在同一条链上。

```mermaid
sequenceDiagram
    accTitle: 本机扫描如何从文件路径得到 CLEAN 或风险判决
    participant C as CLI
    participant T as 任务分派
    participant P as 格式解析
    participant B as 零缩放块检测
    participant J as 模板分析
    participant V as 判决汇总

    C->>T: scan 本地文件
    T->>P: parse_gguf_file
    P->>P: 读元数据与张量表
    P->>B: scan_dead_blocks
    B-->>P: 块取证报告
    P->>J: analyze_chat_template
    J-->>P: 严重级与证据
    P-->>T: GGUFForensicReport
    T->>V: compute_verdict
    V-->>T: 判决与缺口
    T-->>C: 返回 FileScanResult
```

所有权很清楚：解析器只持有文件流和临时 NumPy 视图，块检测器只累加报告，模板分析器只读元数据字符串，结果在最后一层组装。

`scan_local_gguf` 用一个大 `try` 包住取证，任何异常都收敛成 `error`，再由判决器返回 `ERROR`。本地失败不自动重试，责任方是调用方或 CI。

```python
res = FileScanResult(target=str(p), source_type="local")
try:
    rep = parse_gguf_file(
        p, inspect_slack=True, inspect_dead_blocks=inspect_dead_blocks
    )
    # 先把结构证据投影到文件结果，再补模板与覆盖
    for sf in rep.slack_findings:
        if sf.region == "eof_overlay":
            res.overlay_bytes = sf.byte_length
            res.overlay_magic = list(sf.magic_hits)
            res.overlay_entropy = sf.entropy
        else:
            res.slack_nonzero_bytes += sf.nonzero_bytes
    kv = rep.get_kv_dict_last_wins()
    _local_coverage(res, rep, inspect_dead_blocks)
    audit_templates(res, gguf_template_texts(kv))
except Exception as exc:
    res.error = str(exc)
# 判决只在收集结束后写一次，避免中途状态泄漏
res.verdict = compute_verdict(res)
```

`src/gguf_radar/hf_scanner.py` 中的 `scan_local_gguf`。代码为节选，注释为讲解补充。异常路径不会留下半成品报告中的“干净”默认值，因为 `compute_verdict` 首先检查 `error`；如果进程在写入前崩溃，调用方也不会拿到结果。

远端扫描的链路更短，但失败与边界更多：API 列文件、Range 取头、尾部抽样、判决。下面的时序保留了一个真实分支：权重未下载时，即使头尾都没发现问题，最终也只能是 `INCOMPLETE`。

```mermaid
sequenceDiagram
    accTitle: 远端扫描如何在缺少权重时留下 INCOMPLETE
    participant C as CLI
    participant T as 任务分派
    participant A as 仓库 API
    participant H as Range 服务
    participant P as 格式解析
    participant V as 判决汇总

    C->>T: scan 仓库地址
    T->>A: 查询仓库文件列表
    A-->>T: 返回文件清单
    T->>H: Range 读取 GGUF 文件头
    loop 张量表未完整
        T->>H: 追加 Range 字节
        H-->>T: 返回新片段
    end
    T->>P: 解析部分缓冲
    P-->>T: 元数据与张量表
    T->>H: 读取尾部覆盖样本
    T->>V: compute_verdict
    alt 权重未读
        V-->>T: INCOMPLETE
    else 请求被拒绝
        V-->>T: ERROR
    end
    T-->>C: 返回目标结果
```

`src/gguf_radar/hf_scanner.py` 中的 `scan_remote_gguf_file` 不把“没有下载”写成隐藏条件，而是显式追加缺口：

```python
if rep.n_tensors > 0:
    _not_checked(
        res, "weights", "not_checked", "a Hugging Face scan does not download the weights"
    )
if rep.n_tensors > 1 or gap_len > 1024 * 1024:
    _not_checked(
        res, "padding", "partly_checked",
        "a Hugging Face scan reads only the padding before the first tensor, up to 1 MiB",
    )
res.verdict = compute_verdict(res)
```

代码为节选，注释为讲解补充。这里的 `n_tensors` 和 `gap_len` 是观察条件，不是用户选项；即使调用方没有传 `--skip-weights`，远端路径也会因为未下载权重而写入 `not_checked`。

```mermaid
flowchart TD
  accTitle: 重建链路如何隔离输入输出
  N0["输入只读"]
  N1["输出隔离"]
  N2["解析器"]
  N3["重建器"]
  N0 -->|只读输入| N2
  N2 -->|读取结构| N3
  N3 -->|按张量顺序复制| N1
  N3 -->|生成摘要| N1
```

重建链路是唯一会产生新文件的链路，因此把“输入只读”和“输出隔离”单独画出来。解析器先读结构，重建器再按张量顺序复制，最后生成摘要；任何一步失败都不应留下可被误用的半成品。

```mermaid
sequenceDiagram
    accTitle: 重建如何从不可信输入得到新文件并保留原件
    participant C as CLI
    participant S as 重建器
    participant P as 格式解析
    participant I as 输入文件
    participant O as 输出文件

    C->>S: sanitize 输入与输出
    S->>S: 检查两路径不同
    S->>P: parse_gguf_stream
    P-->>S: 元数据与张量表
    alt 未知量化类型
        S-->>C: 拒绝且不写输出
    else 可安全重建
        S->>I: 按张量顺序分块读取
        S->>S: 清零未使用位
        S->>O: 写入新文件
        S-->>C: 返回重建摘要
    end
```

`src/gguf_radar/cdr.py` 中的 `sanitize_gguf_file` 把两个安全门放在写文件之前：

```python
if in_p.resolve() == out_p.resolve():
    raise ValueError("Output path must differ from input path to prevent in-place corruption.")

f_in, in_size = open_regular_file(in_p)
with f_in:
    rep = parse_gguf_stream(
        f_in, source_name=str(in_p), total_file_size=in_size,
        is_partial_buffer=False, summarize_large_arrays=False,
        inspect_slack=True, inspect_dead_blocks=False,
    )
    if rep.unknown_quant_types:
        raise ValueError(f"Cannot safely reconstruct unknown quantization type(s): {rep.unknown_quant_types}")
```

代码为节选，注释为讲解补充。输出路径检查防止原地写坏输入；未知类型检查防止把不认识的数据当成可清理区域。二者都是“宁可失败，也不产生一个看似干净但语义已变的模型”。

## 关键机制与设计取舍

### 机制：把不可信文件降为有界字节流

读图目标：为什么扫描一个恶意构造的文件不会把进程拖死或读爆内存。

```mermaid
flowchart TD
    accTitle: 不可信输入进入分析器前的所有权与类型边界
    subgraph "不可信输入"
        A([模型文件]):::entry
        B[设备或管道]:::danger
    end
    subgraph "只读分析器"
        C{普通文件}:::core
        D[有界读取器]:::core
        E[(字节偏移与长度)]:::store
    end
    B -->|拒绝| F([ERROR]):::danger
    A --> C
    C -->|是| D
    D --> E
```

扫描器先打开文件描述符，再用 `fstat` 确认是常规文件。`open_regular_file` 使用 `O_NONBLOCK` 和 Windows 下的 `O_BINARY`，检查 `S_ISREG`；因此 `/dev/zero`、命名管道或设备链接不会阻塞，也不会因换行翻译改变字节。

`_SafeReader.read_exact` 对每次读取做精确长度检查，字符串和数组则先过长度上限。

```python
flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
fd = os.open(path, flags)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        raise ValueError(f"{path} is not a regular file")
    return os.fdopen(fd, "rb"), st.st_size
except BaseException:
    os.close(fd)
    raise
```

`src/gguf_radar/parser.py` 中的 `open_regular_file`。代码为节选，注释为讲解补充。类型转换不提供安全性，真正的约束是“打开后检查”与“读多少由声明和上限决定”。项目因此不一次性 `read_bytes()`，以免在截断文件、长字符串和巨型数组上放大内存。

```mermaid
flowchart TD
  accTitle: 最小实现先保留什么
  N0["最小实现"]
  N1["常规文件检查"]
  N2["精确读取"]
  N3["字符串和数组长度上限"]
  N4["格式规则"]
  N0 -->|先保留| N1
  N0 -->|先保留| N2
  N0 -->|先保留| N3
  N0 -->|之后再补| N4
```

设计取舍是“牺牲一点便利，换取可预测的失败”。代价是解析器需要自己维护偏移和短读语义，不能直接依赖 Python 高层库的便利解码；收益是每个失败都能定位到“在哪读、想读多少、实际得到多少”。复现时最小实现可以先保留三件事：常规文件检查、精确读取、字符串和数组长度上限；之后再补更细的格式规则。

### 机制：覆盖缺口如何压过“没有发现”

读图目标：为什么一个结果可以是“没有告警”但仍然不是 `CLEAN`。

```mermaid
flowchart TD
    accTitle: 判决汇总如何在恶意、可疑、未完成与干净之间排序
    A([扫描结果]):::entry --> B{确认恶意}
    B -->|是| C([MALICIOUS]):::danger
    B -->|否| D{存在可疑证据}
    D -->|是| E([SUSPICIOUS]):::warn
    D -->|否| F{存在未检查项}
    F -->|是| G([INCOMPLETE]):::warn
    F -->|否| H([CLEAN]):::ok
```

`compute_verdict` 先看错误，再看可确认的恶意证据，再看可疑证据，最后才看覆盖缺口。`ERROR` 在函数开头单独返回；`overlay_bytes`、`slack_nonzero_bytes`、`zero_scale_content` 可升级为恶意，`zero_scale_data_blocks` 单独不会。

`--skip-weights`、远端未读权重、未知类型、未读完的尾部都会写进 `not_checked`，把最终结果压到 `INCOMPLETE`。

```python
if res.error:
    return "ERROR"

severities = {f.severity for f in res.template_findings}
if "CRITICAL" in severities:
    return "MALICIOUS"
if res.overlay_bytes > 0 and (res.overlay_magic or res.overlay_entropy >= 6.5 or res.overlay_bytes >= 65536):
    return "MALICIOUS"
# 普通零缩放数据只是统计，不作为恶意证据
if "HIGH" in severities or "MEDIUM" in severities or res.overlay_bytes > 0:
    return "SUSPICIOUS"
return INCOMPLETE if res.not_checked else "CLEAN"
```

`src/gguf_radar/hf_scanner.py` 中的 `compute_verdict`。代码为节选，注释为讲解补充。`--accept-incomplete` 只改退出码，不改判决与警告；所以“放行”与“宣称干净”始终是两件事。这就是 `CLEAN` 只能定义为“每项跑满且无发现”的原因。

```mermaid
flowchart TD
  accTitle: 调用方如何判定干净
  N0["调用方"]
  N1["五种结果"]
  N2["失败"]
  N3["发现"]
  N4["未完成"]
  N5["确认完整"]
  N6["干净"]
  N0 -->|处理| N1
  N1 -->|至少保留| N2
  N1 -->|至少保留| N3
  N1 -->|至少保留| N4
  N4 -->|确认完整| N5
  N5 -->|返回干净| N6
```

代价是调用方必须处理五种结果，CI 不能只判断“退出码非零”。简洁的替代方案是只返回布尔值，但那会丢掉“哪里没查”的信息，也无法在后续决定是否值得下载权重。复现时应至少保留三态：失败、发现、未完成；只有确认完整后才允许返回干净。

### 机制：模板分支的“内容流 × 固定文本”判级

读图目标：为什么一个只检测 `if '关键词' in message.content` 的规则还不够。

```mermaid
flowchart TD
    accTitle: 消息内容如何经过派生链进入分支测试与固定文本比较
    A([消息内容]):::entry --> B[传播到变量或属性]:::core
    B --> C{测试读取内容}
    C -->|否| D[只扫普通文本规则]:::core
    C -->|是| E[收集各分支固定文本]:::core
    E --> F{写出新的固定散文}
    F -->|是| G([HIGH 条件炸弹]):::warn
    F -->|否| H([INFO 结构开关]):::ok
```

`_ContentFlow` 把 `message.content`、切片、过滤结果、变量、命名空间属性和循环变量串成传播链；测试读到这条链就进入分支检查。

之后不直接判恶意，而是比较各分支可打印的固定文本：写出其他分支没有的三词以上散文给 `HIGH`；只差思考块、角色标记或消息文本则给 `INFO`。直接测试带非结构性字符串时，即使只做格式化也保持 `HIGH`。

```python
if not flow.reads_content(test):
    return
literals = flow.literals(test)
non_benign = [s for (s, number) in literals if number or not _is_benign(s)]
if not non_benign:
    return
# 每个分支能写出的固定文本，空分支补空集，便于做差集
written = [arm_text.part(body) for _, body in parts]
prose = sorted(frozenset.union(*written) - frozenset.intersection(*written) - {_LEFT_OUT})
high = direct or bool(prose) or left_out
findings.append(TemplateFinding(
    severity="HIGH" if high else "INFO",
    category="conditional_logic_bomb",
    description=...,
))
```

`src/gguf_radar/template_ast.py` 中的 `_report_branch`。代码为节选，注释为讲解补充。`direct` 表示直接读取内容并含非结构性字面量；`prose` 是分支间固定文本差集；`left_out` 是超过比较上限。工具不判断固定指令是否无害，只要求人读。

代价是误报：解释性提示词、工具错误提示、日期分支都可能触发高严重级。项目用“完整文本哈希白名单”降低部分已知社区模板的噪声，而不是放宽结构规则；基线对比则提供另一条不依赖模式的路。复现时不要把“语义判断”写进规则引擎，保留证据和严重级分级，把最终的人读成本交给报告。

### 机制：IQ 张量为何需要第二遍读取

读图目标：为什么某些零缩放块不能在第一次流式遍历时直接判定。

```mermaid
sequenceDiagram
    accTitle: IQ 张量如何通过第二遍读取获得完整参考分布
    participant S as 块扫描器
    participant R as 文件读取器
    participant C as IQ 判定器
    participant P as 待结算队列

    S->>R: 第一遍分块读取
    R-->>S: 块与缩放因子
    S->>C: 统计普通块与候选块
    S-->>S: 记录首个含数据块
    alt 有零缩放数据
        S->>R: 第二遍回到张量起点
        S->>C: 先补全普通块参考
        C->>C: 邻居与相似度判定
        C-->>P: 暂存判决
        P->>P: 跨张量阈值后结算
    else 无候选块
        S-->>S: 只保留计数
    end
```

IQ 真实索引本就接近均匀分布，单看平坦度会误报。检测器需要同一张量正常缩放块的分布作参考，但第一次读取时参考可能不全。

所以它先记普通块计数，遇到首个含数据零缩放块后累积参考，再回起点补读前缀，最后跑邻居与相似度测试。参考数据保留固定量级。

```python
likeness: dict[int, _IqLikenessStream] = {}
iq_pending: dict[int, deque[_IqVerdicts]] = {}
if reference is not None and counted_from is not None:
    # 第二遍读取前释放最后一个块视图，避免保留整块内存
    del blocks
    if te.ggml_type not in likeness:
        likeness[te.ggml_type] = _IqLikenessStream(layout.unused_all.stop - layout.unused_all.start)
    verdicts = _IqVerdicts(entry)
    _check_iq_tensor(reader, te, layout, reference, counted_from, per_chunk,
                     likeness[te.ggml_type], verdicts)
    if reference.reference_blocks < ZERO_SCALE_IQ_REF_MIN:
        # 普通块太少，不能与自身分布比较
        entry["uncompared_blocks"] = entry["zero_scale_data_blocks"]
    pending = iq_pending.setdefault(te.ggml_type, deque())
    pending.append(verdicts)
    _settle_iq_verdicts(pending, rep)
```

`src/gguf_radar/parser.py` 中的 `scan_dead_blocks`。代码为节选，注释为讲解补充。`pending` 按块类型聚合同类判决，避免每个张量都单独触发阈值；参考不足时记为未比较，而不是强行判干净。为低误报愿意多读一遍，为内存上界只保留参考计数。

复现时可以先只实现“普通块参考 + 平坦度”，不要一开始就抄全部 IQ 表。最小契约是：必须能给出参考块数量、候选块数量和未比较数量；参考不足时输出“未比较”而不是“正常”。边界测试可以构造“零缩放块夹在普通块之间”的 IQ 张量，断言被标记；再构造普通块很少的张量，断言计入 `uncompared` 且不升级。

## 实践建议与设计启示

最小接入路径可以直接从仓库的 `pyproject.toml` 和 `cli.py` 连起来：安装包提供 `gguf-radar` 命令，CLI 把目标交给 `scan_targets`，最终以退出码表达门禁结果。下图只画部署时必须保留的组件，不把内部模块全部展开。

```mermaid
flowchart TD
    accTitle: 最小接入时从安装包到 CI 门禁的组件连接
    subgraph "构建"
        A[依赖声明]:::core --> B[CLI 命令]:::entry
    end
    subgraph "运行"
        B --> C[扫描本地文件]:::core
        B --> D[扫描仓库地址]:::async
    end
    C --> E[退出码 0 1 2 3]:::warn
    D --> E
    E --> F([CI 门禁]):::ok
```

安装只需要 Python 3.10+、NumPy 和 Jinja2；没有模型运行时依赖，也不要求先安装 llama.cpp。默认扫描会读本地权重；远端扫描只读头和尾部。接入时最值得固定的不是命令参数，而是结果语义：退出码 2 表示发现，3 表示未完成，1 表示读取失败，只有 0 才表示全部干净。

`pyproject.toml` 声明依赖和入口，`docs/ci-and-python.md` 给出最小 CI 方案。下面是把门禁和报告一起留存的配置节选：

```yaml
name: model-gate
on: [push]
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"
      - run: pip install gguf-radar==0.2.8
      # 退出码 2 让作业失败；3 表示未完成，需显式决定是否接受
      - run: gguf-radar scan ./models/ --json gguf-radar-report.json
      - if: always()
        uses: actions/upload-artifact@v7
        with:
          name: gguf-radar-report
          path: gguf-radar-report.json
```

配置为节选，注释为讲解补充。固定版本很重要：模型检查规则会随攻击研究变化，同一模型在不同版本下的判决可能不同；CI 应把版本、报告和模型摘要一起存档。

仓库也提供 Python API，适合嵌入已有服务，而不用解析 CLI 文本。下面按“扫描、读缺口、替换模板后重建”的顺序串起最小调用：

```python
from gguf_radar.hf_scanner import scan_local_gguf
from gguf_radar.cdr import sanitize_gguf_file

result = scan_local_gguf("model.gguf")
if result.verdict != "CLEAN":
    for item in result.not_checked:
        print(item["part"], item["status"], item["reason"])
    for finding in result.template_findings:
        print(finding.severity, finding.category)
    # 只在策略允许隔离重建时执行；替换模板会移除所有命名模板
    report = sanitize_gguf_file(
        "model.gguf", "model.clean.gguf", strip_template=True
    )
    print(report.eof_overlay_bytes_removed)
```

```mermaid
sequenceDiagram
  accTitle: 扫描结果如何进入修复决策
  participant N0 as 调用方
  participant N1 as scan_local函数
  participant N2 as sanitize函数
  N0 ->> N1 : 调用
  N1 ->> N0 : 返回决策输入
  N0 ->> N2 : 显式选择替换或删除
```

`docs/ci-and-python.md` 中的 Python API 示例。代码为节选，注释为讲解补充。`scan_local_gguf` 返回的 `not_checked` 与 `template_findings` 是后续决策输入；`sanitize_gguf_file` 不会自动在发现后运行，调用方必须显式选择替换还是删除模板。

```mermaid
flowchart TD
    accTitle: 本机 CI 与远端服务之间的部署边界
    subgraph "本机与 CI"
        A[扫描进程]:::entry
        B[(本地 GGUF)]:::store
        C[报告 JSON]:::store
        D[HF 令牌]:::core
    end
    subgraph "网络边界"
        E[模型仓库 API]:::external
        F[Range 下载服务]:::external
    end
    A --> B
    A --> C
    A --> D
    A --> E
    A --> F
```

部署只有一个进程边界：CLI 读取本机文件或发出 HTTPS Range 请求，不启动模型、不加载 GGUF 运行时。

令牌只应发给允许的 Hugging Face 域名；报告可能含模板片段和路径，应限制读取权限。共享 runner 上要把模型目录与输出目录挂成受控路径。

选型与排障应分开：选型回答“该用哪种扫描”，排障回答“这个结果为什么出现”。先看选型：

```mermaid
flowchart TD
    accTitle: 本地完整扫描、跳过权重与远端扫描的选择条件
    A([选择扫描方式]):::entry --> B{目标在本地}
    B -->|是| C{要查权重}
    C -->|是| D[完整扫描]:::ok
    C -->|否| E[跳过权重快速检查]:::warn
    B -->|否| F{只看模板}
    F -->|是| G[远端扫描并接受未完成]:::async
    F -->|否| H[下载后完整扫描]:::ok
```

本地完整扫描适合上线前门禁，代价是要读完整文件；`--skip-weights` 适合加载前的快速检查，但只能给出 `INCOMPLETE`。远端扫描适合批量筛选，若业务只关心模板，可以用 `--accept-incomplete` 接受退出码 0；否则应把远端结果当成“值得下载复核”的队列输入，而不是最终放行依据。

排障则从可观察结果倒查：

```mermaid
flowchart TD
    accTitle: 按判决结果定位下一步检查的排障路径
    A([看到非预期判决]):::entry --> B{读取失败}
    B -->|是| C[查路径、令牌与权限]:::danger
    B -->|否| D{未完成}
    D -->|是| E[核对缺口与参数]:::warn
    D -->|否| F{可疑发现}
    F -->|是| G[读模板片段或块证据]:::warn
    F -->|否| H[复扫并核对基线]:::ok
```

`ERROR` 先查路径、常规文件与 gated 权限；`INCOMPLETE` 对照 `not_checked` 的 `part` 与 `reason`，不要用重跑掩盖缺口；`SUSPICIOUS` 先读模板片段或块证据，再决定替换模板或重建；`MALICIOUS` 应隔离原件并用 CDR 生成新文件后复扫。

最值得迁移的设计可以压缩成一张表：

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| GGUF 声明了精确的数据终点，但允许尾部附加 | 先算合法边界，再检查边界外 | 其他容器要重新定义“合法终点”，注意多文件分片 | 构造带尾部载荷的样本，断言检测且重建后消失 |
| 量化格式存在无权重依赖的位 | 清理前必须证明该位不影响解码 | 新格式需要布局表与解码对照 | 重建前后逐块反量化或哈希比较 |
| 模板是会被执行的 Jinja2 | 静态解析加内容污点，绝不渲染 | 其他模板语言要换 AST 与污点规则 | 放入会被执行的探针，断言进程没有执行痕迹 |
| 远端只能读头尾，权重未读 | 覆盖缺口必须进入判决 | 对象存储或多分片要记录每个分片的覆盖 | 只取头部，断言结果不是 CLEAN |
| 不可信模板与权重都要可修复 | 检测与修复分权，修复产物必须可复扫 | 写新文件或新对象，保留原件与审计记录 | 重建后复扫，断言风险字段归零且权重不变 |

```mermaid
flowchart TD
  accTitle: 简化实现必须保留什么
  N0["边界计算"]
  N1["内容判定"]
  N2["覆盖缺口"]
  N3["判决"]
  N4["修复"]
  N5["新产物"]
  N6["复扫"]
  N0 -->|分离| N1
  N2 -->|参与| N3
  N4 -->|只写| N5
  N5 -->|可复扫| N6
```

这些原则并不要求照搬 2,800 行的解析器。若只处理一种量化格式和一种模板引擎，可以把布局表缩成几条规则，把 IQ 两遍读取简化成“先收集参考再判定”；但必须保留三件事：**边界计算与内容判定分离**、**覆盖缺口参与判决**、**修复只写新产物并可复扫**。否则工具会退化成“扫描器说干净，但没人能证明它到底看了什么”。

::success[一个可复现的验收闭环是：扫描同一文件得到可解释的发现，重建后复扫，确认权重不变、尾部消失、模板按选择替换或保留]

## 参考来源

### 相关高星 GitHub 仓库

- [ggml-org/ggml](https://github.com/ggml-org/ggml)：GGUF 规范与张量库的源头，适合对照文件布局、对齐和量化块定义。
- [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp)：GGUF 的实际运行时，适合核对加载器只读声明范围、模板渲染与量化器行为。
- [huggingface/transformers](https://github.com/huggingface/transformers)：聊天模板与 tokenizer 配置的事实实现，适合理解模板文件和多命名模板的来源。

### 相关深度文章与官方资料

- [GGUF 文件格式规范](https://github.com/ggml-org/ggml/blob/4b326040f9303c302abf1ab9703261be2286b167/docs/gguf.md)：核对头、元数据、张量表、对齐与张量数据的权威定义。
- [Malspark：Hugging Face 上的恶意 GGUF 模型](https://malspark.com/blog/malicious-gguf-models-hugging-face/)：给出真实攻击中尾部载荷、模板武装和 CDR 重建的完整案例。
- [Inference-Time Backdoors via Chat Templates](https://arxiv.org/abs/2602.04653)：解释聊天模板为何能在不改权重的情况下形成推理时后门，并覆盖代理工具调用场景。
