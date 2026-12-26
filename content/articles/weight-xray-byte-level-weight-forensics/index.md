---
slug: weight-xray-byte-level-weight-forensics
title: weight-xray：字节预算下的权重取证、剪枝与校验架构
summary: 从 HTTP Range 取样、位级死神经元判定到流式剪枝与合成探针校验，拆解 weight-xray 如何在不下载完整分片的前提下，把权重审计做成可复现、可门禁的工程流水线。
topics:
- open-source
tags:
- architecture
- gguf
- llm-inference
- streaming
- cli
language: zh
status: published
access: free
published_at: 2026-12-26T08:02:53Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/aktor-lab/weight-xray
  references: []
  generated_at: 2026-12-26T08:27:14.633Z
---

# weight-xray：字节预算下的权重取证、剪枝与校验架构

```mermaid
flowchart TD
  accTitle: weight-xray 字节取证流程
  N0["开放权重 checkpoint"]
  N1["配置/索引/分片头"]
  N2["张量/行切片读取"]
  N3["NumPy 位级统计"]
  N4["JSON/报告/剪枝产物"]
  N0 -->|"读取元数据"| N1
  N1 -->|"定位张量或行切片"| N2
  N2 -->|"统计位级特征"| N3
  N3 -->|"输出结论与产物"| N4
```

weight-xray 不是推理框架，也不是训练器。它把开放权重 checkpoint 当作可寻址的字节流：先读配置、索引和分片头，再按张量或行切片读取，用纯 NumPy 做位级统计，最后把结论写成 JSON、报告和可校验的剪枝产物。

```mermaid
flowchart TD
  accTitle: 真实链路包含哪些环节
  N0["远端审计"]
  N1["本地剪枝"]
  N2["结构/数值校验"]
  N3["CI 门禁"]
  N0 -->|"进入下一环节"| N1
  N1 -->|"进入下一环节"| N2
  N2 -->|"进入下一环节"| N3
```

本文基于仓库 `v0.5.0`、提交 `9014dc5` 与可运行测试，沿着“远端审计 → 本地剪枝 → 结构/数值校验 → CI 门禁”这条真实链路，解释各模块为何这样切分，以及怎样复刻一个最小版本。

## 核心结论

- **读路径与写路径分离**：`scanner.py`、`health.py`、`diff.py` 只消费字节并产出报告；在模型产物层面，只有 `pruner.py` 与 `StreamingShardWriter` 拥有写权限，报告落盘由 CLI 负责。读路径可以完全远端化，写路径强制本地源权重。
- **判定单位是输出通道，不是单个元素**：死神经元是一个输出通道的所有权重在符号位和缩放块语义下都归零。`formats.py` 用位掩码而不是浮点 `== 0` 做判定，避免漏掉 `-0.0`，也避免把 4-bit 量化产生的零 nibble 当成死神经元。
- **预算先于读取**：所有远端字节都要经过 `ByteTracker` 的 `reserve` / `commit` / `release`。==任何网络读取都必须先预留字节，预算没有“先读后补”的旁路==。
- **采样必须声明偏差**：`deep` 模式会对热点层追加专家，`quick` 只取少量层和专家；聚合时按层总神经元容量加权，而不是按实际读到的张量数池化。==把热点层多读的专家直接池化，会把全局百分比抬高数倍==。
- **剪枝只做结构化通道删除**：`prune_model` 支持 `dense`、`moe_2d`、`moe_3d`，输出 `uniform`、`per-layer`、`ragged` 三种布局；FP8 源被拒绝，打包 MXFP4 只有显式 `--allow-reblock` 才允许重分块。
- **校验是“结构 + 合成探针”，不是全模型 logits**：默认 `verify` 检查索引、分片、配置形状，并对抽样的 MLP/MoE 块跑高斯与稀疏拉普拉斯探针；`--full-logits` 才需要可选的 `torch` 与 `transformers`。

## 背景

```mermaid
flowchart TD
  accTitle: CI 审计如何决定先剪枝再发布
  N0["候选仓库分片"]
  N1["发布前 CI 审计"]
  N2["死神经元/量化检查"]
  N3["是否先剪枝"]
  N4["先剪枝"]
  N5["发布"]
  N0 -->|"提交审计"| N1
  N1 -->|"CPU 与 0.5 GB 预算下检查"| N2
  N2 -->|"判断发布风险"| N3
  N3 -->|"存在风险"| N4
  N3 -->|"无需剪枝"| N5
  N4 -->|"剪枝后再发布"| N5
```

典型场景是模型发布前的 CI 审计：候选仓库有数十 GB 分片，运行环境只有 CPU 和 0.5 GB 网络预算，工程师仍要判断死神经元是否上升、量化是否损坏，并决定是否先剪枝再发布。

```mermaid
flowchart TD
  accTitle: 发布前审计的三条约束如何汇聚
  A([发布候选]):::entry --> B{能否下载完整分片}:::core
  B -->|不能| C[远端区间取样]:::core
  B -->|可以| D[本地流式处理]:::core
  C --> E[健康检查与死权重]:::core
  D --> E
  E --> F{门禁是否通过}:::warn
  F -->|否| G[阻止发布或先剪枝]:::danger
  F -->|是| H[输出报告与收据]:::ok
```

上图把约束收敛到同一条观察链：无论数据来自远端还是本地，先得到“可审计的观察”，再由门禁决定是否阻断。表里是这套工具链要同时满足的五个条件。

| 约束 | 直接后果 | 架构响应 |
| --- | --- | --- |
| 不能下载完整分片 | 无法先 `from_pretrained` 再分析 | 元数据先行、HTTP Range 切片、严格字节预算 |
| 格式与命名高度异构 | 不能假设张量名固定 | `ModelPlan` 归一化 + 端锚定正则 + 独立 GGUF 解码 |
| 采样不是等概率 | 直接池化会高估热点层 | 两阶段采样 + 按层总容量加权 + 采样说明 |
| 剪枝后再量化会移位 | 块缩放失效或宽度错位 | 目标格式对齐守卫 + 拒绝 FP8 + 显式重分块开关 |
| 需要进入 CI | 失败必须可判定、可复查 | 三态退出码 + 共享预算 + 结构化收据 |

> 说明：DeepWiki 条目本轮访问返回 HTTP 429，未作为证据来源；下文结论均以仓库源码、测试和官方规范核对为准。

## 深入分析

下面按“系统全景 → 核心组件 → 运行链路 → 关键机制”的顺序展开。读图时先看边界与状态归属，再看具体分支；每张图只回答一个结构或交互问题。

## 系统全景

### 读路径：从远端字节到审计产物

```mermaid
flowchart TD
  accTitle: 读路径的组件依赖与状态边界
  subgraph Entry[入口层]
    CLI[命令行入口]:::entry
    UI[本地 Web UI]:::entry
  end
  subgraph Core[核心分析]
    SCAN[扫描与聚合]:::core
    HEALTH[七项健康检查]:::core
    DIFF[模型差异对比]:::core
  end
  subgraph Source[数据源]
    HF[远端 Range 读取]:::external
    LOCAL[(本地权重读取)]:::store
  end
  OUT[(报告与摘要)]:::store
  CLI --> SCAN
  CLI --> HEALTH
  CLI --> DIFF
  UI --> SCAN
  SCAN --> HF
  SCAN --> LOCAL
  HEALTH --> HF
  HEALTH --> LOCAL
  DIFF --> SCAN
  SCAN --> OUT
  HEALTH --> OUT
```

读路径分成入口、核心分析、数据源和产物四层。`CLI` 与 `Web UI` 只负责把目标、模式和预算交给核心；`SCAN`、`HEALTH`、`DIFF` 依赖统一的数据接入层，不直接拼接 URL 或文件偏移；最终产物由调用方落盘，核心函数只返回可序列化字典。

### 写路径：从本地权重到可校验产物

```mermaid
flowchart TD
  accTitle: 写路径的组件依赖与磁盘边界
  subgraph Local[本机进程]
    CLI[命令行入口]:::entry
    PRUNE[剪枝与对齐]:::core
    WRITE[流式分片写出]:::async
    VERIFY[结构与数值校验]:::core
  end
  subgraph Disk[本地磁盘]
    SRC[(源权重目录)]:::store
    OUT[(剪枝输出目录)]:::store
  end
  HF[远端基线]:::external
  DIFF[差异门禁]:::warn
  CLI --> PRUNE
  PRUNE --> SRC
  PRUNE --> WRITE
  WRITE --> OUT
  CLI --> VERIFY
  VERIFY --> SRC
  VERIFY --> OUT
  CLI --> DIFF
  DIFF --> HF
```

写路径是唯一会修改磁盘上模型产物的部分：`PRUNE` 从 `SRC` 读取，把裁剪后的张量交给 `WRITE`，后者只写 `OUT`；`VERIFY` 同时读 `SRC` 与 `OUT` 做对照；`DIFF` 可以完全不碰本地权重，只对比远端基线。注意 `PRUNE --> SRC` 是读取依赖，不是写入；真正的写权限集中在 `WRITE` 和 `OUT`。

### 组件职责表

| 子系统 | 组件 | 主要职责 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 交互与接入 | 交互入口 | 参数校验、子命令分发、退出码、Web UI 状态 | 用户、CI、浏览器 | argv / HTTP → JSON、Markdown、HTML、退出码 | `_UIState` 内存状态；产物目录 | `weight_xray/cli.py:main`、`web_ui.py:_UIState` |
| 交互与接入 | 数据接入 | 远端 Range、索引与分片头、本地读取、字节预算 | 扫描器、健康检查、差异对比 | repo id / 路径 + 预算 → 字节、header、weight_map | `ByteTracker` 计数与预留；header 缓存 | `hf_range.py:HFRangeClient`、`safetensors_io.py` |
| 解析与分析 | 格式与架构解析 | 识别 dense、MoE、trellis、GGUF；匹配缩放键 | 扫描器、剪枝器、校验器 | weight_map + config → `ModelPlan`；raw bytes → 张量记录 | 无持久状态 | `arch.py:detect_model_plan`、`formats.py:analyze_tensor`、`gguf.py` |
| 解析与分析 | 扫描与健康 | 两阶段采样、层加权聚合、七项检查 | 命令行、Web UI、差异对比 | target + mode → 扫描/健康报告 | 内存层记录；输出目录 | `scanner.py:scan_target`、`health.py:run_health_suite` |
| 变换与证明 | 剪枝与流式写入 | 存活索引、对齐、裁剪、分片写出、清单 | 命令行 | 本地目录 + 布局 → 分片、index、manifest、receipt | 输出目录与临时分片 | `pruner.py:prune_model`、`safetensors_io.py:StreamingShardWriter` |
| 变换与证明 | 校验与差异门禁 | 结构校验、块前向探针、回归判定 | 命令行、CI | 原/剪枝目录或基线/候选 → 指标与 passed | 可选 JSON；无持久状态 | `verifier.py:verify_pruned_model`、`diff.py:evaluate_diff_regression` |
| 呈现 | 报告与可视化 | 终端、Markdown、HTML、SVG、点阵图 | 命令行、Web UI | 扫描字典 → 文件或终端文本 | 输出目录 | `render.py`、`dot_matrix.py` |

### 为什么这样切边界

| 如果把边界合并 | 会发生什么 | 现有边界如何避免 |
| --- | --- | --- |
| 把 Range 客户端塞进扫描器 | 预算逻辑与采样逻辑耦合，`diff` 无法共享同一份额度 | `ByteTracker` 可注入 `scan_target` 与 `run_health_suite`，`diff_targets` 传入同一个 tracker |
| 把格式解析散落到各命令 | 同一张量在审计、剪枝、校验里可能被识别成不同角色 | `detect_model_plan` 返回统一 `ModelPlan`，三个子系统复用 |
| 让分析函数直接写报告 | 失败时无法只保留证据而不发布报告，测试也难注入 | 分析返回字典，`render.py` 与 `dot_matrix.py` 只做投影 |
| 把写出器并入剪枝器 | 临时文件、原子重命名、失败清理和领域裁剪混在一起 | `StreamingShardWriter` 独立管理分片生命周期，`prune_model` 只决定“删哪些、留多宽” |

## 核心组件逐一拆解

### 类型地图：谁拥有预算，谁只做投影

```mermaid
classDiagram
  accTitle: 核心模块与数据结构的依赖关系
  class ByteTracker {
    +int cap
    -int _bytes
    -int _reserved
    +reserve(n) bool
  }
  class HFRangeClient {
    +ByteTracker tracker
    +fetch_index() tuple
  }
  class ModelPlan {
    +str kind
    +dict routed_down
    +layer_ids() list
  }
  class StreamingShardWriter {
    -dict _pending
    -bool _finalized
    +add(name, arr) None
    +finalize() dict
  }
  class scanner {
    <<module>>
    +scan_target() dict
  }
  class pruner {
    <<module>>
    +prune_model() dict
  }
  class verifier {
    <<module>>
    +verify_pruned_model() dict
  }
  HFRangeClient o-- ByteTracker : 共享预算
  scanner ..> HFRangeClient : 远端读取
  scanner ..> ModelPlan : 生成
  pruner ..> ModelPlan : 复用
  pruner ..> StreamingShardWriter : 流式写出
  verifier ..> ModelPlan : 复用
```

图中 `scanner`、`pruner`、`verifier` 是 Python 模块，按 UML 类图映射为命名空间；其余是仓库中真实存在的类或 dataclass，没有虚构继承关系。`HFRangeClient` 通过聚合持有 `ByteTracker`，因为同一个 tracker 可以跨多个客户端共享；`pruner` 只依赖 `StreamingShardWriter` 的公开方法，不直接碰临时文件命名。

这张图里真正决定行为的约束分为两类：

| 约束 | 由类型或结构保证 | 靠运行时检查 |
| --- | --- | --- |
| 字节上限 | `ByteTracker.cap` 与锁保护的 `_bytes`、`_reserved` | `reserve` 返回 `False`、`add_checked` 拒绝超限、`commit` 只结算实际字节 |
| 架构形态 | `ModelPlan` 的 `kind`、各角色字典、`layer_ids` 属性 | `kind` 是字符串而非枚举；扫描器/剪枝器分支遇到未知值会 `ValueError` |
| 写出终态 | `StreamingShardWriter._finalized` | `add` 与 `finalize` 在终态后抛 `RuntimeError`，重复 key 抛 `ValueError` |
| 不可测量 | 报告字段用 `None` 表示 | CLI 的 `--strict-measurable` 把 `None` 转成门禁失败，而不是默认通过 |

### 子系统一：交互与接入

#### 组件：交互入口（CLI 与 Web UI）

**用途与边界**：把用户或 CI 的意图翻译成函数调用，并统一退出码与产物路径；它不做任何权重分析。CLI 覆盖 `health`、`audit`、`diff`、`scan`、`prune`、`verify`、`report`、`doctor`、`ui`；Web UI 只暴露“本机扫描 + 导出报告”这一条窄路径。

```mermaid
flowchart TD
  accTitle: 交互入口的参数校验与退出码
  A([用户或 CI 调用]):::entry --> B{参数与门禁}:::core
  B -->|无效| C[退出码 1]:::danger
  B -->|有效| D[调用扫描或剪枝]:::core
  D --> E{执行结果}:::warn
  E -->|门禁失败| F[退出码 2]:::warn
  E -->|运行错误| G[退出码 1]:::danger
  E -->|成功| H([写出产物并退出 0]):::ok
```

入口先校验参数，再调用核心函数，最后按“是否完成、是否过门禁、是否运行错误”三态返回。`0` 表示完成且过门禁，`2` 表示正常完成但门禁失败，`1` 表示运行、网络、鉴权或预算错误。注意 `audit` 与 `health` 在没有门禁时会为 `gated` 或 `budget_exceeded` 写出状态报告并返回 `0`；一旦传入 `--fail-on*` 或 `--strict-measurable`，不可用状态改为返回 `1`。这是批量审计“尽量不中断”与 CI“失败必须阻断”的折中。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| CLI 审计 | `weight-xray audit <target>` | 目标、模式、预算、阈值 | `scan.json`、`summary.json`、报告、点阵图 | 参数错误 `1`；门禁失败 `2` |
| CLI 剪枝 | `weight-xray prune <dir>` | 本地目录、布局、对齐、输出目录 | 分片、index、manifest、receipt | 路径重叠、FP8、未对齐等直接抛错 |
| Web UI 扫描 | `POST /api/scan` | JSON 目标、模式、预算 | 后台线程扫描，前端轮询状态 | 非 JSON `415`、跨源 `403`、并发 `409` |
| CI 门禁 | `--fail-on` / `--max-dead-delta` | 阈值 | 标准输出 verdict、退出码 | 门禁失败 `2`，不可用 `1` |

```python
# weight_xray/cli.py 中的 _evaluate_dead_policy_gate（节选，注释为讲解补充）
reasons: list[str] = []
if strict_measurable and (not dead_measurable or exact_dead_pct is None or effective_dead_pct is None):
    reasons.append(f"dead neurons are {NOT_MEASURABLE} (--strict-measurable)")
if fail_on_dead is not None and dead_measurable:
    if exact_dead_pct is not None and float(exact_dead_pct) > fail_on_dead:
        reasons.append(f"exact dead {float(exact_dead_pct):.4f}% > {fail_on_dead:.4f}%")
    if effective_dead_pct is not None and float(effective_dead_pct) > fail_on_dead:
        reasons.append(f"effective dead {float(effective_dead_pct):.4f}% > {fail_on_dead:.4f}%")
if fail_on_near_zero is not None and near_zero_pct is not None:
    if float(near_zero_pct) > fail_on_near_zero:
        reasons.append(f"near-zero {float(near_zero_pct):.4f}% > {fail_on_near_zero:.4f}%")
if reasons:
    return True, False, f"gate: FAIL ({'; '.join(reasons)})"
```

这段代码把“指标是否可测”与“指标是否超阈值”分开处理：`fail_on_dead` 只在 `dead_measurable` 为真时比较，`--strict-measurable` 则单独把不可测转成失败。它防止两类误判：把 `None` 当 `0` 放过，或在 EXL3/FITQ 上伪造一个可比较的百分比。

##### 设计与实践

- **核心设计**：入口只做编排与契约转换；门禁判定集中在 `_evaluate_dead_policy_gate`，不散落在各命令里。
- **必须保持的不变量**：退出码 `0/2/1` 的语义不能互换；不可测指标不能静默变成 `0`。
- **防止的故障**：把门禁失败和运行错误混成一个退出码，或把 EXL3/FITQ 的 `None` 当 0 放过。
- **可迁移实践**：适合多命令 CLI、批处理与 CI 共用同一套策略。代价是要在失败时也写出可复查产物；更简单的替代是只返回单个错误码。最小契约是“状态枚举 + 门禁结果 + 可序列化报告”；边界测试是“EXL3 加 `--strict-measurable` 必须返回 `2`，而仓库 403 加任意门禁返回 `1`”。

#### 组件：数据接入（HF Range 与本地读取）

**用途与边界**：把“远端仓库、本地 safetensors 目录、本地 GGUF 文件”统一成按需取字节的接口。它只负责定位、读取、重试和预算，不解释张量语义；张量语义由下一节的解析层处理。

```mermaid
flowchart TD
  accTitle: 目标地址如何落到原始字节
  A([目标地址]):::entry --> B{目标位置}:::core
  B -->|远端| C[读取索引与分片头]:::core
  C --> D{预算足够}:::warn
  D -->|是| E[Range 读取张量]:::core
  D -->|否| F[抛出预算异常]:::danger
  B -->|本地| G[读取本地张量]:::store
  E --> H([原始字节]):::ok
  G --> H
```

远端路径先读 `config.json` 与索引，再读分片头，最后按 `data_offsets` 计算绝对字节区间；本地路径直接按索引和 header 读文件。两者最终都返回 `(raw, dtype, shape)` 或 header 字典，后面的分析函数不需要知道数据来自哪里。远端路径的失败由接入层负责分类：401/403 转成 `GatedRepoError`，404 转成 `RepoNotFoundError`，429/5xx 做带抖动的退避重试，预算不足抛 `BudgetExceededError`。

| 用法 | 入口 | 读取对象 | 预算行为 | 典型失败 |
| --- | --- | --- | --- | --- |
| 远端 safetensors | `HFRangeClient.fetch_index` | 索引、配置、分片头、张量切片 | 所有 HTTP GET 计入 `ByteTracker` | 403、404、429、预算超限 |
| 远端 GGUF | `parse_gguf_remote` + `http_get_range_prefix` | 单个或拆分 GGUF 的 header 与行区间 | 每次区间读取都走 tracker | 预算不足、分片组选择失败 |
| 本地 safetensors | `load_local_safetensors_index` | 本地 index、header、张量 | 不消耗网络预算 | 缺文件、路径越界、损坏 header |
| 本地 GGUF | `parse_gguf_local` | 本地 GGUF header 与块 | 不消耗网络预算 | 版本/类型不支持、截断 |

```python
# weight_xray/hf_range.py 中的 ByteTracker（节选，注释为讲解补充）
def reserve(self, n: int) -> bool:
    """原子预留 n 字节，确保在途请求也不会让总承诺超过上限。"""
    with self._lock:
        n = int(n)
        if n < 0:
            return False
        if (self._bytes + self._reserved + n) <= self.cap:
            self._reserved += n
            return True
        return False

def release(self, n: int) -> None:
    with self._lock:
        self._reserved = max(0, self._reserved - int(n))

def commit(self, reserved: int, actual: int) -> None:
    """把已完成的预留转成实际计数；预留在失败路径必须先 release。"""
    with self._lock:
        self._reserved = max(0, self._reserved - int(reserved))
        self._bytes += int(actual)
```

```mermaid
sequenceDiagram
  accTitle: reserve 如何约束并发请求
  participant N0 as "并发线程"
  participant N1 as "reserve"
  participant N2 as "请求"
  participant N3 as "commit"
  participant N4 as "release"
  participant N5 as "token"
  N0 ->> N1 : 预留额度
  N1 ->> N2 : 先预留再请求
  N2 ->> N3 : 正常路径结算实际字节
  N2 ->> N4 : 异常路径释放
  N4 ->> N1 : 撤销异常预留
  N2 ->> N5 : 仅同源请求携带
```

`reserve` 把已消费与在途预留放进同一个不等式，解决并发线程各自以为还有余量的问题。 ::principle[先预留再请求，异常路径必须释放] `commit` 只结算实际字节，`release` 撤销异常预留；token 只随同源请求发送。

##### 设计与实践

- **核心设计**：把“在哪里读”和“读多少”收敛到接入层；预算是一个可注入对象，而不是全局变量。
- **必须保持的不变量**：任何读取都不能绕过 `reserve`；异常路径必须 `release`；跨源重定向不能携带凭据。
- **防止的故障**：并发线程同时通过“还有余量”的检查而击穿上限；HTTP 错误路径泄漏预留；token 被重定向到第三方域。
- **可迁移实践**：适用于多线程下载与按需读取。代价是预留降低吞吐；更简单的替代是单线程顺序读取。最小契约是 `fetch_index`、`fetch_tensor` 与 `reserve/commit/release`；边界测试：两线程各申请 60 字节、上限 100，只一个成功。

#### 子系统一：设计与实践

交互与接入的分工是“意图与退出契约”对“字节与凭据边界”。入口不碰 URL 和偏移，接入层不理解门禁；两者通过 `target`、`mode`、`max_gb` 和 `status` 对接。这样 `audit`、`health`、`diff` 可以共享同一个远端预算，而 Web UI 也无法绕过预算直接读文件。

- **共同保证**：所有远端字节都经过 `ByteTracker`；所有不可用状态都有明确异常类型或报告状态；Web UI 的 Host/Origin 校验与 CLI 的参数校验都在入口完成。
- **主要取舍**：共享 tracker 增加一层适配与锁竞争，换来跨命令一致配额；Web UI 只面向本机，不追求多用户隔离。
- **设计理念**：把安全与资源约束放在最靠近外部世界的边界上，业务层只处理已归一化的数据。
- **可迁移实践**：适合“多个命令共享同一远程配额”的工具。代价是多一层适配器；更简单的替代是每个命令自己写 HTTP 请求。最小实现要保留“可注入预算对象 + 异常分类 + 凭据不跨源”三条契约；边界测试是“先 `audit` 再 `diff` 共享 tracker，第二次扫描的可用额度等于剩余额度，而不是重新拿到全额”。

### 子系统二：解析与分析

#### 组件：格式与架构解析

**用途与边界**：把异构 checkpoint 归一化成“哪些张量是 down/up/gate、哪些层、神经元在哪个轴、缩放键在哪里”。它不决定采样策略，也不做统计聚合；输出 `ModelPlan` 或单张量记录。

```mermaid
flowchart TD
  accTitle: 权重映射如何归一化成模型计划
  A[/权重映射与配置/]:::entry --> B{过滤缩放键与非主干}:::core
  B --> C[正则匹配张量名]:::core
  C --> D{架构形态}:::core
  D -->|dense| E[稠密模型计划]:::ok
  D -->|moe| F[MoE 模型计划]:::ok
  D -->|树编码| G[Trellis 模型计划]:::ok
  E --> H([层号与张量键映射]):::core
  F --> H
  G --> H
```

解析层先剔除 `.weight_scale`、`.qscale_weight` 等缩放键，以及 `vision_tower`、`mtp_layers` 等非主干张量，再用端锚定正则匹配 `layers.N...down_proj`、`w2`、`gate_up_proj` 等角色。`ModelPlan.kind` 决定后续走 `dense`、`moe_2d`、`moe_3d` 还是 `trellis` 分支；`layer_ids` 属性只返回该形态下真正可扫描的层号。

| 架构/格式 | 识别依据 | 神经元轴 | 可测性 |
| --- | --- | --- | --- |
| Dense MLP | `mlp.down_proj` 或 `w2` 的 2D 张量 | `down_proj` 的列轴，`up_proj` 的行轴 | 可测 |
| MoE 2D | `experts.E.down_proj` / `w2` | 每个专家独立 2D | 可测，可按专家采样 |
| MoE 3D | `experts.down_proj` 为 3D | 按专家切片后取通道轴 | 可测，可按专家切片 |
| EXL3 / FITQ | `.trellis` 加 `.svh` / `.suh` | 无直接通道语义 | `dead_neurons=None`，不伪造 0 |
| GGUF | `blk.N.ffn_down` 与块类型 | 解码后按列统计 | 行采样列估计，量化块单列 |

```python
# weight_xray/arch.py 中的 ModelPlan 与缩放键过滤（节选，注释为讲解补充）
@dataclass
class ModelPlan:
    kind: str  # "moe_2d", "moe_3d", "dense", "trellis", "unknown"
    arch_family: str
    hidden_size: int | None = None
    intermediate_size: int | None = None
    activation: str = "unknown"
    quant_format: str = "safetensors"
    routed_down: dict[int, dict[int, str]] = field(default_factory=dict)
    routed_up: dict[tuple[int, int], str] = field(default_factory=dict)
    routed_gate_up: dict[tuple[int, int], str] = field(default_factory=dict)
    fused_down: dict[int, str] = field(default_factory=dict)
    fused_gate_up: dict[int, str] = field(default_factory=dict)
    dense_down: dict[int, str] = field(default_factory=dict)
    dense_gate_up: dict[int, str] = field(default_factory=dict)
    shared_down: dict[int, str] = field(default_factory=dict)
    trellis_down: dict[int, dict[int, str]] = field(default_factory=dict)

def _is_scale_key(key: str) -> bool:
    return key.endswith((
        ".weight_scale", ".weight_scale_2", ".weight_scale_inv",
        ".weight_global_scale", ".input_global_scale", ".activation_scale",
        "_activation_scale", "_scale_inv", ".qscale_weight", ".scale",
        ".scale_weight", ".input_scale", ".qscale",
    ))
```

`ModelPlan` 是“宽 dataclass + 运行时分支”：`kind` 是字符串，各字段是否有效靠 `if plan.kind == ...` 检查，无匹配层时抛 `ValueError`；`_is_scale_key` 防止 `.weight_scale` 被当成权重。

##### 设计与实践

- **核心设计**：先归一化成计划，再让多个消费者复用；解析层不持有采样状态。
- **必须保持的不变量**：缩放键不得进入权重角色表；EXL3/FITQ 的 `dead_neurons` 必须是 `None` 而不是 `0`；fused `gate_up_proj` 必须被识别为融合张量，而不是拆成两个不存在的键。
- **防止的故障**：`.weight_scale` 被当成权重重复统计；把 Trellis 不可测输出成 0% 死神经元；把融合张量误拆导致漏扫或错扫。
- **可迁移实践**：适用于多格式 checkpoint 工具与转换器。代价是正则和解码器需随新架构维护；更简单的替代是只支持一种命名。最小契约是“`kind` + `layer_ids` + 角色键映射 + `find_scale_key`”；边界测试：`.weight_scale` 不得进入权重角色。

#### 组件：扫描与健康

**用途与边界**：扫描器回答“哪些层、哪些专家、多少输出通道是死的”；健康检查回答“离群值、路由、量化损坏、归一化、有效秩、辅助模块、显存预算是否异常”。两者共享数据接入和格式解析，但聚合与判定逻辑不同：扫描器产出层记录与无偏汇总，健康检查产出七项独立 verdict。

```mermaid
flowchart TD
  accTitle: 两阶段扫描如何决定读多少
  A([扫描目标]):::entry --> B[检测架构与层号]:::core
  B --> C[Phase 1 均匀取样]:::core
  C --> D{热点层}:::warn
  D -->|是| E[Phase 2 追加专家]:::async
  D -->|否| F[保持样本]:::core
  E --> G[配对投影抽查]:::core
  F --> G
  G --> H([层加权汇总与收据]):::ok
```

`quick` 在远端最多读 8 层、每层 1 个专家，本地最多 12 层、4 个专家；`deep` 读全部层，先 4 个专家，再对热点层追加到 16 个；`exhaustive` 全扫。热点层由 Phase 1 汇总判定：死神经元或有效死神经元超过 0.1%，或近零 RMS 超过 0.5%。追加样本后仍须按层总容量加权，否则热点层会被过度代表。

```mermaid
flowchart TD
  accTitle: 七项健康检查的执行顺序与汇总
  A([打开模型句柄]):::entry --> B[显存与上下文预算]:::core
  B --> C[归一化 gamma]:::core
  C --> D[路由与离群值]:::core
  D --> E[有效秩与辅助模块]:::core
  E --> F[量化损坏检查]:::core
  F --> G{七项状态汇总}:::warn
  G --> H([输出七项判定]):::ok
```

健康检查先做只读 header 的 `vram_fit`，再做字节量小的 `norm_gammas`、`moe_routers`，然后才是 `outliers`、`effective_rank`、`aux_modules`、`quant_corruption`。这个顺序让“预算不足”尽早暴露，也避免在显存预算都算不出来时先花大量字节读矩阵。汇总规则是 `FAIL > WARN > PASS > SKIP`；远端 401/403、404、预算超限不会抛到顶层，而是返回 `status` 为 `gated`、`not_found`、`budget_exceeded` 的报告，所有 check 置为 `SKIP`。

| 检查 | 观察对象 | 典型告警线索 | 备注 |
| --- | --- | --- | --- |
| `outliers` | 投影层的逐通道 `max_abs` 与 `median_rms` 的比值 与超额峰度 | 极端离群通道破坏低比特量化 | 抽样矩阵，不扫全模型 |
| `moe_routers` | 路由矩阵行 L2 范数、专家饥饿、两两余弦共线 | 路由塌缩或专家退化 | dense 模型 `SKIP` |
| `quant_corruption` | NaN/Inf、次正规数洪水、饱和块、敏感 header | 量化块损坏或低比特精度异常 | 包含 UE8M0 / FP8 scale 检查 |
| `norm_gammas` | 1D RMSNorm/LayerNorm gamma | 爆炸、死通道、负 gamma | 识别 Gemma 的 `1+w` 偏移 |
| `effective_rank` | 随机化 SVD 的稳定秩与 99% 能量秩比 | 表示塌缩 | 纯 NumPy，确定性种子 |
| `aux_modules` | 内置 MTP/drafter、vision/mmproj | 辅助模块缺失或损坏 | 不存在时 `SKIP` |
| `vram_fit` | header 权重 GiB、8K/32K/128K KV cache、16–128 GB 卡矩阵 | 显存放不下或上下文预算不匹配 | 只读 header，<2 MB 量级 |

```python
# weight_xray/scanner.py 中的 _scan_mode_budget（节选，注释为讲解补充）
def _scan_mode_budget(mode: str, is_remote: bool, n_layers: int) -> dict[str, int]:
    if mode == "quick":
        return {
            "layers": min(n_layers, 8 if is_remote else 12),
            "p1_experts": 1 if is_remote else 4,
            "p2_experts": 1 if is_remote else 4,
            "paired": 1 if is_remote else 2,
        }
    if mode == "deep":
        return {"layers": n_layers, "p1_experts": 4, "p2_experts": 16, "paired": 4}
    if mode == "exhaustive":
        return {"layers": n_layers, "p1_experts": 10**6, "p2_experts": 10**6, "paired": 8}
    raise ValueError(f"Unsupported scan mode: {mode} (expected quick, deep, or exhaustive)")
```

`quick` 远端只读 8 层、每层 1 个专家，大张量可能按行切片。`describe_sampling` 报告读取比例与 95% 范围；无离散度时写“未读部分未知”。`deep` 多读热点层，再由层容量加权避免多算。

```python
# weight_xray/health.py 中的 run_health_suite（节选，注释为讲解补充）
# 先做 header-only 的显存检查，再按字节开销从小到大执行
c_vram = compute_vram_fit_receipt(
    cfg=handle.cfg,
    weight_bytes=handle.total_weight_bytes,
    dtype_bytes=handle.dtype_bytes,
    weight_source=handle.weight_source,
    gguf_meta=handle.gguf_meta,
)
c_norms = _run_check_norm_gammas(handle, mode, sampled_corruptions)
c_routers = _run_check_moe_routers(handle, mode, sampled_corruptions)
c_outliers = _run_check_outliers(handle, mode, sampled_corruptions)
c_rank = _run_check_effective_rank(handle, mode)
c_aux = _run_check_aux_modules(handle, mode)
c_quant = _run_check_quant_corruption(handle, mode, sampled_corruptions)
# 任何一步抛出预算异常，都会转成 status=budget_exceeded 的不可用报告
```

##### 设计与实践

- **核心设计**：把“观察”和“判定”分开；扫描器输出层记录与采样元数据，健康检查输出七项独立 verdict，最后才汇总。
- **必须保持的不变量**：`quick`/`deep` 的结论必须带 `sampling` 与 `coverage`；层加权不能使用“已读张量数”作为权重；GGUF 的量化块零值不能混入死神经元。
- **防止的故障**：热点层多读后被池化放大；未读层被误报为“没有塌缩”；把量化舍入产生的零块当成死神经元。
- **可迁移实践**：适用于预算受限的抽样检查。代价是两阶段预算与采样说明；更简单的替代是固定抽样并接受偏差。最小契约是“`per_layer` + `unbiased` + `sampling` + `honest_catches`”；边界测试：热点层多读 8 倍时，层加权结果不被拉高。

#### 子系统二：设计与实践

```mermaid
flowchart TD
  accTitle: 解析与分析如何分工
  N0["异构输入"]
  N1["统一计划"]
  N2["解析层"]
  N3["张量"]
  N4["扫描器"]
  N5["健康检查"]
  N6["结论"]
  N0 -->|"提交异构输入"| N2
  N2 -->|"生成统一计划"| N1
  N2 -->|"固定张量角色"| N3
  N1 -->|"按计划扫描"| N4
  N1 -->|"执行健康检查"| N5
  N4 -->|"产出可回溯结论"| N6
  N5 -->|"回溯读取范围与失败原因"| N6
```

解析与分析的分工是“先把异构输入变成统一计划，再在统一计划上观察”。解析层保证同一张量不会在不同命令里被当成不同角色；扫描器与健康检查保证每个结论都能回溯到读取范围、采样方式和失败原因。

- **共同保证**：`ModelPlan` 是审计、剪枝、校验的共同语言；所有百分比都带可测性语义；健康检查不会因为某个检查 `SKIP` 就把整体误报为 `PASS`。
- **主要取舍**：统一 `ModelPlan` 增加解析维护成本，换来审计、剪枝、校验三处一致；抽样而非全扫让预算可控，但必须接受漏检并用采样说明约束结论。
- **设计理念**：把“数据长什么样”和“数据说明什么”分开，前者可测试、可复用，后者必须显式标注覆盖范围。
- **可迁移实践**：适合多格式模型仓库的批量巡检。代价是每支持一种新格式都要补解析与解码测试；更简单的替代是只支持 safetensors。最小实现要保留“归一化计划 + 原始字节分析 + 采样说明”三段式；边界测试是“EXL3 检查返回 `dead_neurons=None`、`savings` 为 `null`，而不是 `0.0`”。

### 子系统三：变换与证明

#### 组件：剪枝与流式写入

```mermaid
flowchart TD
  accTitle: 剪枝写出的两次读取流程
  N0["本地源权重"]
  N1["存活索引"]
  N2["逐层裁剪"]
  N3["目标量化格式"]
  N4["HF 分片"]
  N5["自定义布局"]
  N0 -->|"第一次读取计算存活索引"| N1
  N0 -->|"第二次读取源权重"| N2
  N1 -->|"按存活索引裁剪"| N2
  N2 -->|"对齐宽度"| N3
  N3 -->|"写出 HF 分片"| N4
  N3 -->|"写出带 manifest"| N5
```

**用途与边界**：从本地 BF16/F16/F32 checkpoint 删除死神经元或近零神经元，并按目标量化格式对齐宽度，最后写成 HF 分片或带 manifest 的自定义布局。它要求本地源权重，因为需要两次读取：先算存活索引，再逐层裁剪写出。

```mermaid
flowchart TD
  accTitle: 剪枝模式与布局的选择路径
  B([剪枝模式]):::core -->|exact| C[全零输出通道]:::core
  B -->|近零| D[与 up 投影取交集]:::core
  C --> E[对齐到量化块]:::core
  D --> E
  E --> F{布局选择}:::warn
  F -->|统一| G[全局统一宽度]:::ok
  F -->|按层| H[按层统一宽度]:::ok
  F -->|独立| I[按专家独立宽度]:::ok
```

`exact` 删除整个输出通道在符号位和缩放块语义下都归零的神经元；`near-zero` 默认要求 `down_proj` 与 `up_proj`（或融合 `gate_up_proj` 上半）都低于 RMS 阈值，避免误删上投影仍活跃的神经元；`--skip-paired-check` 可覆盖该守卫。`uniform` 取全局最大存活宽度，兼容 stock 引擎；`per-layer` 每层一个宽度，需要读 manifest；`ragged` 每专家独立宽度，按 `offsets` 与 `widths` 打包，节省最多但需要自定义 kernel。

| 布局 | 宽度来源 | 引擎兼容性 | 适用条件 | 主要风险 |
| --- | --- | --- | --- | --- |
| `uniform` | `global_uniform_width = max(每层 u_w)` | 标准 HF 分片，无需改引擎 | 层间/专家间宽度差异不大 | 离群专家把全局宽度抬高，节省归零 |
| `per-layer` | 每层 `u_w` | 需要读取 `weight_xray_per_layer_manifest.json` | 层间差异大、专家间差异小 | 引擎不支持 manifest 时无法加载 |
| `ragged` | 每专家 `r_widths`，带 `offsets` | 需要按 `offsets`/`widths` 索引的自定义 kernel | 专家间存活宽度差异大 | 不是 stock HF checkpoint，验证与部署成本更高 |

```python
# weight_xray/pruner.py 中的 _dead_mask_from_tensor 与宽度计算（节选，注释为讲解补充）
def _dead_mask_from_tensor(arr, st_dtype, out_axis, mode, rms_thresh,
                           scale_arr=None, scale_dtype=None):
    rec = analyze_tensor(
        arr.tobytes(), st_dtype, arr.shape, out_axis=out_axis,
        scale_raw=scale_arr.tobytes() if scale_arr is not None else None,
        scale_dtype=scale_dtype,
        scale_shape=scale_arr.shape if scale_arr is not None else None,
        rms_thresh=rms_thresh, keep_masks=True,
    )
    if mode == "exact":
        return rec["effective_dead_mask"]  # 含缩放块为零的有效死神经元
    if mode == "near-zero":
        if "near_stats" not in rec:
            raise ValueError(f"--mode near-zero requires BF16/F16/F32 weights, got {st_dtype}")
        return rec["dead_mask"] | rec["near_stats"]["near_thresh_mask"]
    raise ValueError(f"Unsupported prune mode: {mode}")

# 在 prune_model 的 Pass 1 中，按目标对齐向上取整，并保留原宽度上限
alive_idx = np.flatnonzero(~dead_mask)
n_alive = int(alive_idx.size)
raw_aligned = max(align, ceil_mult(n_alive, align)) if n_alive > 0 else align
u_w = min(orig_w, raw_aligned)
r_w = raw_aligned
```

`raw_aligned` 向上对齐到量化块边界，`u_w` 受原宽度约束。`validate_format_alignment` 校验格式与对齐；FP8 源被拒绝，MXFP4 需显式 `--allow-reblock` 且只支持 U8 UE8M0 缩放。

##### 设计与实践

- **核心设计**：两遍扫描，第一遍只保留每层/每专家的存活索引与宽度，第二遍才裁剪并流式写出；写权限集中在 `StreamingShardWriter`。
- **必须保持的不变量**：输出目录不能与源目录重叠；不能静默剪枝 FP8 或未授权 FP4；uniform 输出必须同步更新 `config.json` 的中间宽度；ragged/per-layer 必须写 manifest。
- **防止的故障**：输出写回源目录造成不可恢复覆盖；宽度未对齐导致量化块错位；FP8 剪枝后兄弟缩放失效。
- **可迁移实践**：适用于权重压缩、稀疏化重打包、按块约束的列裁剪。代价是源权重需本地磁盘、读两次；更简单的替代是加载全模型后用框架张量操作。最小契约是“层计划 + 原子分片 + receipt 哈希”；边界测试：源/输出目录重叠必须拒绝，写失败后不留下 `.tmp`。

#### 组件：校验与差异门禁

**用途与边界**：`verify` 证明“剪枝后的结构和数值仍等价”，`diff` 比较“基线与候选是否出现健康回归”。前者面向变换结果，后者面向发布候选；两者都不修改模型，只产出指标、报告与退出码。

```mermaid
flowchart TD
  accTitle: 结构校验与数值探针的双门禁
  A([原始与剪枝目录]):::entry --> B[校验索引与配置]:::core
  B --> C[抽样 MLP 与专家块]:::core
  C --> D[高斯与稀疏拉普拉斯探针]:::core
  D --> E{余弦与相对误差}:::warn
  E -->|通过| F([结构通过且数值通过]):::ok
  E -->|失败| G([返回失败并定位块]):::danger
  F --> H[差异门禁汇总]:::core
  G --> H
```

结构校验检查 index 是否覆盖所有分片、是否有缺失/孤立 key、孤立分片、`metadata.total_size`、`config.json` 的 `intermediate_size` / `moe_intermediate_size` 与实际形状是否一致，以及 per-layer/ragged manifest 的宽度是否匹配。数值校验按层、按专家抽样，对每个块用 `_block_forward` 计算原始与剪枝输出的差异，指标包括 `max_abs_err`、`rel_l2`、`cosine_sim` 和投影 KL 代理；默认门槛是 `cos >= 0.999999` 且 `rel_l2 <= 1e-5`，结构检查必须同时通过。

| 入口 | 比较对象 | 关键指标 | 失败行为 |
| --- | --- | --- | --- |
| `verify` | 原目录 vs 剪枝目录 | 结构错误列表、`max_rel_l2`、`min_cosine_sim`、`max_abs_kl_proxy` | `passed=false`，CLI 返回 `1` |
| `diff --fail-on regression` | 基线 vs 候选 | 死/近零 delta、七项健康状态迁移、VRAM 变化 | 健康回归或 delta 超阈值返回 `2`；预算/鉴权错误返回 `1` |

```python
# weight_xray/diff.py 中的 evaluate_diff_regression（节选，注释为讲解补充）
reasons: list[str] = []
health = diff_rep.get("health") or {}
if health.get("ran"):
    for reg in health.get("regressions") or []:
        reasons.append(f"health regression ({reg})")

metrics = diff_rep.get("metrics") or {}
for key, label in (
    ("exact_dead_pct", "exact dead"),
    ("effective_dead_pct", "effective dead"),
    ("near_zero_pct", "near-zero"),
):
    delta = (metrics.get(key) or {}).get("delta")
    # delta 为 None 表示不可测；不把不可测误判成“0 变化”
    if delta is not None and float(delta) > threshold:
        reasons.append(f"{label} delta {float(delta):+.4f} pp > {threshold:.4f} pp")

return (len(reasons) == 0), reasons
```

`diff` 在 `delta is None` 时不触发门禁，用 `null` 与 `honest_catches` 保留“不可测”；若要求不可测也失败，需额外门禁或改用 `--strict-measurable` 的 `audit`/`scan`。

##### 设计与实践

- **核心设计**：结构不变量与行为探针分开计算，最后做逻辑与；`diff` 只对可比较的 delta 做数值门禁，把不可测留给显式策略。
- **必须保持的不变量**：`passed` 必须同时包含结构、数值与可选 full-logits 的结果；索引/形状错误不能被数值探针“绕过”；预算与鉴权错误不能伪装成门禁失败。
- **防止的故障**：索引缺 key 但合成探针仍通过；把 `delta=None` 当“零变化”放过；把网络错误误判为模型回归。
- **可迁移实践**：适用于模型转换、量化、剪枝后的发布门禁。代价是合成探针不等于真实评测；更简单的替代是只做 checksum。最小契约是“结构报告 + 数值指标 + gate 阈值 + 明确 scope”；边界测试是“破坏 index 中一个 key 后，即使随机探针仍能跑通，`verify` 也必须失败”。

#### 子系统三：设计与实践

变换与证明的分工是“谁有权改模型”与“谁有权说改得对”。剪枝器决定删除与宽度，写出器负责临时文件、分片和 index；校验器只读原目录与输出目录，差异门禁只读两份报告。这样即使剪枝失败，校验也不会被半成品污染。

- **共同保证**：输出目录与源目录隔离；每个输出分片和 index 都有 SHA-256 收据；结构检查与数值检查同时通过才允许发布；门禁失败与运行错误使用不同退出码。
- **主要取舍**：流式写出增加两遍读源与 writer 状态复杂度，换来有界内存；合成探针成本低、可 CPU 运行，但不能替代真实评测。
- **设计理念**：把“变换”与“证明”拆成两个独立阶段，让证明可以针对任意来源的产物复用。
- **可迁移实践**：适合“生成 → 校验 → 发布”的模型/数据流水线。代价是多读一遍产物；更简单的替代是只跑 smoke test。最小实现保留“receipt + manifest + verifier JSON + 退出码”；边界测试：删掉一个 tensor key，结构检查必须报 missing key。

### 子系统四：呈现

#### 组件：报告与可视化

**用途与边界**：把扫描/健康/差异字典投影成终端、Markdown、HTML、SVG 与点阵图。它不重新计算指标，也不决定门禁；所有“不可测”与“采样不完整”都必须在图上保留。

```mermaid
flowchart TD
  accTitle: 扫描报告如何投影成多种产物
  A[/扫描 JSON/]:::entry --> B[摘要与层指标]:::core
  B --> C[终端表格]:::ok
  B --> D[文档报告]:::ok
  B --> E[SVG 卡片]:::ok
  B --> F[点阵图]:::ok
  F --> G[PNG 可选]:::warn
  C --> H([交付到目录或终端]):::ok
  D --> H
  E --> H
  G --> H
```

点阵图把“层”作为行、把“专家或归一化通道”作为列；每个格子的强度来自 `effective_dead_neuron_pct`，没有死神经元时再看 `near_zero.rms_lt_thresh_pct`，两者都没有就是存活。`not measurable` 不会被画成“全活”，而是返回 `n/a` 并保留状态。`dot_matrix.py` 的 `TRACE_THRESHOLD = 0.03125` 用来区分“痕量”与“实心点”，避免把 0.1% 的采样噪声画成整块塌缩。

```python
# weight_xray/dot_matrix.py 中的 _layer_dead_ratio（节选，注释为讲解补充）
def _layer_dead_ratio(layer: dict) -> tuple[float, str]:
    if layer.get("dead_neuron_pct", 0.0) is None:
        return 0.0, "n/a"  # 不可测不伪装成存活
    eff = float(layer.get("effective_dead_neuron_pct", layer.get("dead_neuron_pct", 0.0)))
    if eff > 0:
        return min(1.0, eff / 100.0), "dead"
    nz = layer.get("near_zero")
    if nz is not None:
        pct = float(nz.get("rms_lt_thresh_pct", nz.get("rms_lt_1e4_pct", 0.0)))
        if pct > 0:
            return min(1.0, pct / 100.0), "near-zero"
    return 0.0, "alive"
```

报告层还承担安全边界：HTML/SVG 对目标名与提示文本做 `html.escape`，Web UI 的 `renderReport` 用 `escHtml` 转义再写入 DOM；`dot_matrix.png` 依赖 Pillow，缺失时返回 `False`，不影响 SVG 与 JSON。这样“可视化”不会成为新的注入面。

##### 设计与实践

- **核心设计**：报告是证据的投影，不是证据本身；所有渲染函数都只读字典，不触发网络或扫描。
- **必须保持的不变量**：`None` 不得被渲染成 `0`；不可测状态必须在摘要、图表和 HTML 中一致；用户可控字符串必须转义。
- **防止的故障**：EXL3 被画成“全存活”；采样覆盖警告在导出时丢失；目标名注入 HTML/JS。
- **可迁移实践**：适用于同一份指标多端消费。代价是渲染与 schema 需同步维护；更简单的替代是只输出 JSON。最小契约是“稳定 schema + `None` 语义 + 转义”；边界测试：目标名含 `<script>` 时 HTML 不出现可执行标签。

#### 子系统四：设计与实践

呈现层把“读结果的人”与“产生结果的人”分开：计算层不需要知道终端宽度、HTML 模板或点阵布局，渲染层也不需要知道 HTTP Range 或剪枝。这样同一份 `scan.json` 可以被 CLI、Web UI、报告文件和 CI artifact 复用。

- **共同保证**：报告字段与门禁字段同源；采样说明、不可测标记、警告信息不会被渲染层丢掉；导出文件与终端摘要一致。
- **主要取舍**：多种渲染产物增加 schema 同步成本，换来终端、CI 与 Web 共用同一份证据；PNG 依赖可选 Pillow，缺失时只降级不影响 JSON/SVG。
- **设计理念**：可审计性不仅在于数字正确，还在于“读者能看见这个数字的适用范围”。
- **可迁移实践**：适合审计报告、模型卡、CI 产物。代价是渲染层要跟随 schema 演进；更简单的替代是只写 Markdown。最小实现要保留“schema 版本 + 状态枚举 + `None` 语义”；边界测试是“没有 `per_layer` 的失败报告也能生成占位点阵图，不抛异常”。

## 核心运行链路

### 链路一：远端审计的成功路径

```mermaid
sequenceDiagram
  accTitle: 远程审计如何穿过字节预算
  participant CLI as 命令行
  participant SC as 扫描器
  participant HF as Range 客户端
  participant BT as 字节预算
  CLI->>SC: audit 目标模式
  SC->>HF: 读索引与分片头
  HF->>BT: 预留字节
  alt 预算足够
    BT-->>HF: 预留成功
    HF-->>SC: 返回头与字节
    SC->>SC: 按轴分析零值
    SC-->>CLI: 返回扫描字典
    CLI->>CLI: 写报告与摘要
  else 预算不足
    BT-->>HF: 拒绝预留
    HF-->>SC: 预算异常
    SC-->>CLI: 抛出预算异常
    CLI->>CLI: 写预算报告
  end
```

`audit` 是同步调用：`scan_target` 在内部用线程池并发取张量，但调用方一直等到报告返回；图中为可读性省略了逐张量循环。状态提交点有两个：一是每个张量读取后的 `commit`，二是 `_cmd_audit` 把 `scan.json`、`summary.json`、报告和点阵图写入输出目录。预算不足时，`scan_target` 抛出 `BudgetExceededError`，`_cmd_audit` 捕获后写一份 `status=budget_exceeded` 的报告；没有门禁时返回 `0`，有门禁时返回 `1`。

### 链路二：远端失败与门禁收尾

```mermaid
sequenceDiagram
  accTitle: 远端失败由哪一层负责收尾
  participant CI as CI 任务
  participant CLI as 命令行
  participant SC as 扫描器
  participant HF as Range 客户端
  CI->>CLI: 运行 audit 与门禁
  CLI->>SC: scan_target
  SC->>HF: 请求索引
  alt 401 或 403
    HF-->>SC: GatedRepoError
    SC-->>CLI: 抛出 gated 异常
    CLI->>CLI: 写 gated 摘要
    CLI-->>CI: 带门禁时返回 1
  else 404
    HF-->>SC: RepoNotFoundError
    SC-->>CLI: 抛出未找到异常
    CLI->>CLI: 写 not_found 摘要
    CLI-->>CI: 带门禁时返回 1
  else 预算超限
    HF-->>SC: 预算异常
    SC-->>CLI: 抛出预算异常
    CLI->>CLI: 写预算超限摘要
    CLI-->>CI: 带门禁时返回 1
  end
```

失败分支由接入层分类、扫描器转成状态、CLI 决定退出码。`health` 和 `audit` 在没有门禁时会为 `gated`/`not_found`/`budget_exceeded` 写出报告并返回 `0`，这是为了批量巡检不因单个仓库不可用而中断；只要传入 `--fail-on*` 或 `--strict-measurable`，这些状态就变成 `1`。`scan` 不捕获这些异常，统一由 `main` 返回 `1`；`diff` 则把错误写成 `status` 为 `budget_exceeded`/`gated`/`not_found` 的报告，并总是返回 `1`。

### 链路三：本地剪枝与流式写出

```mermaid
sequenceDiagram
  accTitle: 剪枝写出与提交顺序
  participant CLI as 命令行
  participant PR as 剪枝器
  participant RD as 本地读取
  participant WR as 分片写出
  CLI->>PR: prune 源目录与布局
  PR->>RD: Pass 1 计算存活索引
  RD-->>PR: 宽度与字节估算
  PR->>PR: 计算目标宽度
  alt 写出成功
    PR->>RD: Pass 2 读取并裁剪
    PR->>WR: add 张量
    WR->>WR: 刷新临时分片
    PR->>WR: finalize
    WR->>WR: 重命名与写索引
    PR->>PR: 写配置与收据
    PR-->>CLI: 返回收据
  else 写出失败
    WR->>WR: 清理临时分片
    PR-->>CLI: 抛出错误
  end
```

Pass 1 只保留 `alive_idx`、目标宽度和字节估算，不保留完整权重；Pass 2 按层读取、裁剪并 `add` 给 writer，达到 `max_shard_gb` 就刷新临时分片。`finalize` 重命名分片并写 index，之后 `prune_model` 写 `config.json`、manifest 与收据。失败时 `cleanup` 只清理 `.tmp`；若 `finalize` 已重命名部分分片而写 index 失败，残留分片需由 `verify_checkpoint_structure` 发现。

### 链路四：校验失败时谁阻止发布

```mermaid
sequenceDiagram
  accTitle: 校验失败如何阻止发布
  participant CLI as 命令行
  participant VF as 校验器
  participant ST as 结构检查
  participant PR as 探针计算
  CLI->>VF: verify 原与剪枝模型
  VF->>ST: 检查索引与形状
  ST-->>VF: 错误列表
  VF->>PR: 抽样块前向
  PR-->>VF: 余弦与相对误差
  alt 结构或数值失败
    VF-->>CLI: passed 为 false
    CLI-->>CLI: 退出码 1
  else 全部通过
    VF-->>CLI: passed 为 true
    CLI-->>CLI: 退出码 0
  end
```

`verify_pruned_model` 先跑 `verify_checkpoint_structure`，再抽样目标块。任何结构错误都会进入 `structure_check.errors`，并使 `passed=false`；数值失败则由 `min_cos >= 0.999999` 与 `max_rel_l2 <= 1e-5` 判定。注意默认只验证 MLP/MoE 块的前向等价，不覆盖 attention、router 和完整序列；`--full-logits` 会在 CPU 上加载 CausalLM 做端到端 logits 对比，但要求 `uniform` 布局且安装 `torch` 与 `transformers`。

### 链路五：基线对比如何共享一份预算

```mermaid
sequenceDiagram
  accTitle: 基线对比如何共享一份预算
  participant CLI as 命令行
  participant DF as 差异对比
  participant BT as 共享预算
  participant SC as 扫描与健康
  CLI->>DF: diff 基线与候选
  DF->>BT: 创建总预算
  DF->>SC: 扫描基线
  SC->>BT: 预留与提交
  DF->>SC: 扫描候选
  SC->>BT: 预留与提交
  alt 预算仍足够
    DF->>SC: 两侧健康检查
    SC-->>DF: 状态与回归
    DF-->>CLI: 返回差异报告
    CLI->>CLI: 写报告并判定门禁
  else 预算耗尽
    DF-->>CLI: 返回预算超限
    CLI->>CLI: 写失败报告并返回 1
  end
```

`diff_targets` 先建一个 `ByteTracker`，把同一个对象传给基线扫描、候选扫描、两侧健康检查和 header-only VRAM 计算。顺序是“基线扫描 → 候选扫描 → 基线健康 → 候选健康”，任何一步超预算都会返回 `status=budget_exceeded` 的报告，CLI 返回 `1`。如果两侧采样层数不一致，报告会写入 `Asymmetric layer coverage` 警告，并把层差异只统计在重叠层上；这避免了把“没读到的层”误当成“没有回归”。

| 命令 | 正常完成 | 门禁失败 | 运行/网络/预算错误 |
| --- | --- | --- | --- |
| `health` | `0` | `2`（`--fail-on` 命中） | 有门禁 `1`；无门禁写出状态报告并 `0` |
| `audit` / `scan` | `0` | `2`（阈值或 `--strict-measurable` 命中） | `audit` 有门禁 `1`、无门禁 `0`；`scan` 统一 `1` |
| `diff` | `0` | `2`（`--fail-on regression` 命中） | 总是 `1` |

## 关键机制与设计取舍

### 机制：位级死神经元与有效死权重

先看单个元素怎样判定为零，再看通道与缩放块怎样升级为“有效死神经元”。

```mermaid
flowchart TD
  accTitle: 位级零值如何变成死神经元与有效死神经元
  A([原始权重字节]):::entry --> B[按 dtype 取符号位]:::core
  B --> C{整个输出通道为零}:::core
  C -->|是| D[死神经元]:::danger
  C -->|否| E[存活]:::ok
  A --> F[读取兄弟缩放张量]:::core
  F --> G{缩放块为零}:::warn
  G -->|是| H[有效死神经元]:::danger
  G -->|否| E
```

这张图回答两个问题：单个元素怎样判定为零，以及零值怎样沿输出通道聚合成死神经元。第一步不是 `arr == 0`，而是按 dtype 屏蔽符号位；第二步沿 `out_axis` 取 `np.all`，只有整个输出通道都为零才算死神经元；第三步把兄弟缩放张量广播到权重形状，如果某个缩放块为零，那么该块覆盖的通道即使权重 nibble 非零，也属于“有效死神经元”。

| dtype | 零值编码 | 掩码写法 | 备注 |
| --- | --- | --- | --- |
| BF16 / F16 | `0x0000` / `0x8000` | `(u16 & 0x7FFF) == 0` | 必须同时识别正负零 |
| F32 | `0x00000000` / `0x80000000` | `(u32 & 0x7FFFFFFF) == 0` | 同上 |
| FP8 E4M3 / E5M2 | `0x00` / `0x80` | `(u8 & 0x7F) == 0` | 负数零同样归零 |
| MXFP4 / NVFP4 nibble | `0x0` / `0x8` | `(nibble & 0x7) == 0` | 每字节两个 nibble，沿列展开 |
| UE8M0 缩放 | `0x00` 为零；`0x80` 为 2.0 | `u8 == 0` | `0x80` 是存活，不是负零 |

```python
# weight_xray/formats.py 中的 analyze_tensor（节选，注释为讲解补充）
if dtype == "BF16":
    arr = np.frombuffer(raw_bytes, dtype=np.uint16).reshape(shape_t)
    pos_z = arr == 0x0000
    neg_z = arr == 0x8000
    is_z = (arr & 0x7FFF) == 0  # 同时覆盖 +0.0 与 -0.0
    eff_shape = shape_t
    bpe = 2.0
elif dtype in ("U8", "I8"):
    # 打包 MXFP4/NVFP4：每字节两个 E2M1 nibble，沿列展开
    arr = np.frombuffer(raw_bytes, dtype=np.uint8).reshape(shape_t)
    lo = arr & 0x0F
    hi = (arr >> 4) & 0x0F
    unpacked = np.empty((shape_t[0], shape_t[1] * 2), dtype=np.uint8)
    unpacked[:, 0::2] = lo
    unpacked[:, 1::2] = hi
    is_z = (unpacked & 0x7) == 0
    eff_shape = unpacked.shape
    bpe = 0.5

dead_mask = np.all(is_z, axis=out_axis)  # 整个输出通道都为零才算死神经元
# 若兄弟缩放张量可广播，则把“缩放块为零”并入有效死掩码
if scale_raw is not None and scale_shape is not None:
    sc_z = _zero_scale_mask_from_raw(scale_raw, scale_dtype, scale_shape)
    sc_z_exp = broadcast_scale_array(sc_z, eff_shape)
    if sc_z_exp is not None:
        eff_dead_mask = np.all(is_z | sc_z_exp, axis=out_axis)
```

这段代码先用位运算做精确判定，只在需要近零统计时解码到 float32。精确死神经元不依赖浮点比较，因此不受负零或 NaN 比较影响；缩放块无法广播时，`scale_stats.matched_shape` 记录 `false`，有效死神经元退回普通死神经元。

**取舍**：位级判定牺牲统一抽象的简洁性，换来跨 dtype 的一致语义；代价是每种新 dtype 都要补掩码与测试。最小实现应保留“符号位掩码 + 通道 `all` + 缩放块广播”三步。边界测试：BF16 同列交替 `0x0000` 与 `0x8000` 仍算 1 个死神经元；UE8M0 `0x80` 算存活，`0x00` 才算零缩放。

### 机制：严格字节预算与无偏采样

先看并发请求如何在发请求前抢占额度，再看采样率差异如何进入聚合。

```mermaid
sequenceDiagram
  accTitle: 并发请求如何避免击穿字节上限
  participant W1 as 工作线程一
  participant W2 as 工作线程二
  participant BT as 字节预算
  participant HF as Range 客户端
  W1->>BT: reserve 64 MB
  BT-->>W1: 成功
  W2->>BT: reserve 64 MB
  BT-->>W2: 失败
  W1->>HF: Range 请求
  alt 请求成功
    HF-->>W1: 返回数据
    W1->>BT: commit 实际字节
  else 请求失败
    HF-->>W1: 网络错误
    W1->>BT: release 预留
  end
  W2-->>W2: 转为预算异常
```

预算机制的关键不是“读完后检查总数”，而是“发请求前先占位”。`reserve` 在锁内同时检查 `_bytes + _reserved + n <= cap`；成功后才允许发 HTTP 请求；请求完成后 `commit` 用实际字节替换预留；网络异常或 HTTP 错误则 `release`。这样即使两个线程同时读到“还有 100 MB”，也只有一个能拿到预留，另一个在发请求前就失败。

```mermaid
flowchart TD
  accTitle: 热点层追加采样为何不能直接池化
  A([Phase 1 采样]):::entry --> B[次轮热点追加]:::async
  B --> C[各层采样率不同]:::warn
  C --> D{直接池化}:::danger
  D -->|会偏置| E[热点层权重过高]:::danger
  C --> F[按层总容量加权]:::core
  F --> G[总神经元数作为权重]:::core
  G --> H([无偏全局百分比]):::ok
```

采样侧还有第二个偏差来源：`deep` 会对热点层追加更多专家，导致各层“读到的张量数”不同。如果直接用 `sum(dead_sampled) / sum(neurons_sampled)`，热点层会被重复计权。`compute_layer_weighted_summary` 用 `layer_weight = (neurons / sampled_experts) * total_experts` 作为权重，先还原每层总容量，再加权平均；同时输出 `naive_pooled_dead_pct` 与 `sampling_bias_pp`，让读者看到池化会偏多少。

```python
# weight_xray/formats.py 中的 compute_layer_weighted_summary（节选，注释为讲解补充）
for layer in per_layer:
    sampled_e = max(1, int(layer.get("sampled_experts", 1)))
    total_e = max(1, int(layer.get("total_experts", sampled_e)))
    n_per_e = float(layer.get("neurons", 0)) / sampled_e
    # 权重来自该层总神经元容量，而不是实际读到的专家数
    layer_weight = n_per_e * total_e
    total_weight += layer_weight
    w_dead += layer_weight * (float(layer.get("dead_neuron_pct", 0.0)) / 100.0)
    w_eff += layer_weight * (float(layer.get("effective_dead_neuron_pct", 0.0)) / 100.0)
    pooled_dead += int(layer.get("dead_neurons") or 0)
    pooled_neu += int(layer.get("neurons", 0))

unbiased_dead_pct = 100.0 * w_dead / total_weight
naive_pooled_dead_pct = 100.0 * pooled_dead / pooled_neu
sampling_bias_pp = naive_pooled_dead_pct - unbiased_dead_pct
```

```mermaid
flowchart TD
  accTitle: 严格预算采样如何执行
  N0["预算预留"]
  N1["读取请求"]
  N2["异常释放"]
  N3["层容量加权"]
  N4["采样覆盖报告"]
  N0 -->|"先预留再请求"| N1
  N1 -->|"异常时"| N2
  N2 -->|"释放预留"| N0
  N1 -->|"正常完成"| N3
  N3 -->|"显式报告"| N4
```

这套机制在有限预算下尽量不漏掉热点，又不因多读而高估；代价是两阶段扫描与额外聚合。最小实现要保留“先预留再请求、异常释放、按层容量加权、显式报告采样覆盖”四条契约。边界测试：16 个专家只读 2 个、热点层读 16 个时，层加权结果接近真值，naive pooled 明显偏高。

```mermaid
flowchart TD
  accTitle: 严格预算与三种模式如何取舍
  N0["预算取舍"]
  N1["严格预算"]
  N2["quick"]
  N3["deep"]
  N4["exhaustive"]
  N5["元数据阶段失败"]
  N6["漏检风险"]
  N7["确定性"]
  N0 -->|"严格预算契约"| N1
  N0 -->|"quick 契约"| N2
  N0 -->|"deep 契约"| N3
  N0 -->|"exhaustive 契约"| N4
  N1 -->|"元数据阶段超限"| N5
  N2 -->|"未读层可能塌缩"| N6
  N3 -->|"降低漏检率"| N6
  N4 -->|"全扫得确定性"| N7
```

**取舍**：严格预算可能让命令在元数据阶段就失败，但比“先下载再发现超限”更可控；`quick` 可能完全漏掉未读层的塌缩，因此报告必须保留“样本，不是完整计数”的说明。`deep` 用更多字节换更低漏检率，`exhaustive` 用全扫换确定性，三者不是精度等级，而是预算契约。

### 机制：剪枝对齐与有界内存流式写出

先看缓冲、刷新、临时分片与提交四个阶段，再对照对齐与重分块守卫。

```mermaid
stateDiagram-v2
  accTitle: 流式分片写出生命周期
  [*] --> 缓冲中
  缓冲中 --> 刷新中: 达到阈值
  刷新中 --> 临时分片: 写入成功
  刷新中 --> 已失败: 写入异常
  临时分片 --> 缓冲中: 继续接收
  临时分片 --> 已提交: finalize
  已提交 --> [*]
  已失败 --> [*]: cleanup
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 缓冲中 | `add` 新张量且未达 `max_shard_gb` | 张量暂存在 `_pending`，按 key 去重 | 继续 `add`，或等待下一次阈值刷新 |
| 刷新中 | 加入后超过阈值，或显式刷新 | 把当前缓冲写成 `.model-shard-*.safetensors.tmp` | 写入失败则转已失败；成功则转临时分片 |
| 临时分片 | 临时文件已落盘但尚未 finalize | 分片仍不可见为最终文件；可继续接收下一批 | 继续 `add`，或调用 `finalize` |
| 已提交 | `finalize` 完成重命名与 index 写入 | 分片名符合 HF 命名；writer 不可再写 | 交给 `verify` 或推理引擎 |
| 已失败 | 写临时分片或索引替换异常 | 清理 `_tmp_shards` 中仍存在的临时路径 | 修复磁盘/权限后重跑；检查孤立分片 |

```python
# weight_xray/safetensors_io.py 中的 StreamingShardWriter.add 与 _flush_shard（节选，省略终态/重复 key 守卫，注释为讲解补充）
def add(self, name: str, arr: np.ndarray, st_dtype: str) -> None:
    arr = np.ascontiguousarray(arr.astype(expected_np, copy=False)) if arr.dtype != expected_np else np.ascontiguousarray(arr)
    nbytes = int(arr.nbytes)
    # 先刷新旧缓冲，避免当前张量把分片推过上限
    if self._pending and (self._pending_bytes + nbytes) > self.max_shard_bytes:
        self._flush_shard()
    self._pending[name] = (arr, st_dtype, tuple(int(s) for s in arr.shape))
    self._pending_bytes += nbytes
    self._seen_keys.add(name)
    if self._pending_bytes >= self.max_shard_bytes:
        self._flush_shard()

def _flush_shard(self) -> None:
    if not self._pending:
        return
    tmp_path = self.out_dir / f".model-shard-{len(self._tmp_shards) + 1:05d}.safetensors.tmp"
    try:
        file_bytes, payload_bytes, sha256_hex = _write_safetensors_entries(
            tmp_path, self._pending, metadata=self.metadata
        )
    except Exception:
        # 写入失败必须删掉半成品临时文件，避免后续 finalize 把它当完整分片
        if tmp_path.exists():
            tmp_path.unlink()
        raise
    self._tmp_shards.append({"tmp_path": tmp_path, "keys": sorted(self._pending), "file_bytes": file_bytes,
                             "payload_bytes": payload_bytes, "sha256": sha256_hex})
    self._pending.clear()
    self._pending_bytes = 0
```

```mermaid
sequenceDiagram
  accTitle: finalize 顺序与索引失败后果
  participant N0 as "writer"
  participant N1 as "finalize"
  participant N2 as "分片"
  participant N3 as "index"
  participant N4 as "verify"
  N0 ->> N2 : 写分片缓冲
  N1 ->> N2 : 先重命名分片
  N1 ->> N3 : 后写 index
  N1 ->> N4 : 索引失败时
  N4 ->> N2 : 发现残留分片
```

writer 把内存上界控制在“当前分片缓冲 + 一个写入中的张量”；`finalize` 先重命名分片再写 index。==finalize 不是事务，分片先重命名，索引后写入==；索引失败时残留分片由 `verify` 发现。

**取舍**：有界内存换来两次读源与更复杂的 writer 状态；内存足够时直接加载全模型更简单。最小实现保留“临时文件 + 原子 index + manifest + receipt + 失败清理”五个契约。边界测试：写分片抛 `OSError` 后目录无 `.tmp`；索引替换失败后结构检查能发现孤立分片。

### 机制：结构校验与合成探针前向等价

先看结构检查与数值探针如何汇入最终判定，再看各自覆盖的边界。

```mermaid
flowchart TD
  accTitle: 校验器如何判定剪枝产物可用
  B([开始结构检查]):::entry --> C{索引与形状一致}:::warn
  C -->|否| D([结构失败]):::danger
  C -->|是| E[抽样块前向]:::core
  E --> F[高斯与稀疏拉普拉斯探针]:::core
  F --> G{余弦与相对误差}:::warn
  G -->|否| H([数值失败]):::danger
  G -->|是| I([通过]):::ok
```

校验器先证明“文件与配置自洽”，再证明“抽样计算路径数值接近”。结构检查覆盖 index 完整性、孤立分片、`total_size`、uniform 配置宽度与 manifest 形状；数值检查按层/专家抽样，在高斯与稀疏拉普拉斯输入上比较原始块与剪枝块前向。前者覆盖常规激活，后者模拟重尾激活，更容易暴露误删通道。

```python
# weight_xray/verifier.py 中的 _block_forward 与通过条件（节选，注释为讲解补充）
def _block_forward(x, down_f32, up_f32, gate_f32, act_name):
    if up_f32 is not None:
        h = x @ up_f32.T
        if gate_f32 is not None:
            h = _silu(x @ gate_f32.T) * h  # SwiGLU：gate 与 up 相乘
        else:
            h = _relu2(h) if "relu" in act_name.lower() else _silu(h)
    else:
        h = np.ones((x.shape[0], down_f32.shape[1]), dtype=np.float32)
    return h @ down_f32.T

# 所有抽样块、两种输入分布都要满足阈值，且结构检查通过
numeric_passed = bool(min_cos >= 0.999999 and max_rel_l2 <= 1e-5)
passed = bool(numeric_passed and structure_check["passed"] and
              (True if full_logits_metrics is None else full_logits_metrics["passed"]))
```

`_block_forward` 只覆盖 MLP/MoE 块，不含 attention、router 或完整序列；完整模型需 `--full-logits` 与额外依赖。 ::warning[合成探针不等于全模型评测] `projected_kl_proxy` 不是真实词表 logits。

**取舍**：合成探针能在无 GPU、无完整模型时发现索引错位、宽度错位、缩放丢失，但不能证明下游 perplexity 或 benchmark 不下降。最小实现保留“结构检查 + 两种输入分布 + 余弦/相对误差门禁 + 明确 scope”。边界测试：整体移位一个通道，数值探针应失败；改坏 index 的 key，结构检查必须失败。

## 实践建议与设计启示

### 最小接入：从零到第一次可审计结果

```mermaid
flowchart TD
  accTitle: 最小接入路径
  B([运行 doctor]):::entry --> C[远端 quick 审计]:::core
  C --> D{是否存在塌缩}:::warn
  D -->|否| E([保留报告与门禁]):::ok
  D -->|是| F[本地剪枝与校验]:::core
  F --> G{校验通过}:::warn
  G -->|是| H[发布剪枝模型]:::ok
  G -->|否| I[停止发布并排查]:::danger
```

先用 `doctor` 确认 Python、NumPy、Pillow、HF token 的可选状态，再跑一次远端 `audit`；如果没有明显塌缩，就把 `summary.json` 与报告交给 CI 门禁。只有确认需要剪枝时，才把源权重拉到本地，先 `--dry-run` 看 `uniform`/`per-layer`/`ragged` 的节省差异，再实际写出并 `verify`。这个顺序把“昂贵操作”放在“可回退判断”之后。

```bash
# 最小可运行路径（节选，安装源使用 Git URL）
uvx --with pillow --from git+https://github.com/aktor-lab/weight-xray \
  weight-xray doctor

uvx --with pillow --from git+https://github.com/aktor-lab/weight-xray \
  weight-xray audit <org/repo> --out ./audit-out --mode quick --max-gb 0.3

# 只有确认需要剪枝时，才对本地 BF16/F16/F32 源权重执行
weight-xray prune ./model --out ./model-pruned --mode exact --layout uniform \
  --target-format nvfp4 --align 16 --max-shard-gb 5.0 --dry-run
weight-xray prune ./model --out ./model-pruned --mode exact --layout uniform \
  --target-format nvfp4 --align 16 --max-shard-gb 5.0
weight-xray verify ./model ./model-pruned --samples 32
```

```yaml
# GitHub Actions 门禁节选；安装源改为 Git URL，避免假设 PyPI 已发布
- uses: astral-sh/setup-uv@v5
- env:
    BASE_MODEL: ${{ inputs.base_model }}
    CANDIDATE_MODEL: ${{ inputs.candidate_model }}
  run: |
    uvx --from git+https://github.com/aktor-lab/weight-xray weight-xray \
      health "$CANDIDATE_MODEL" --out ./health-out --mode quick --max-gb 0.5 \
      --fail-on fail --quiet
    uvx --from git+https://github.com/aktor-lab/weight-xray weight-xray \
      diff "$BASE_MODEL" "$CANDIDATE_MODEL" --out ./diff-out --mode quick \
      --max-gb 0.5 --fail-on regression --max-dead-delta 0.5
```

### 部署边界：哪些进程读什么、写什么

```mermaid
flowchart TD
  accTitle: 部署边界与数据流
  subgraph CI[CI 运行器]
    CLI[命令行]:::entry
    OUT[(报告目录)]:::store
  end
  subgraph Dev[开发者机器]
    PR[剪枝与校验]:::core
    DSK[(本地模型与输出)]:::store
  end
  HF[远端模型仓库]:::external
  CLI --> HF
  CLI --> OUT
  CLI -.->|人工| PR
  PR --> DSK
```

CI 运行器只做远端 `health`/`diff`/`audit`，写报告目录，不保存分片；开发者机器做本地 `prune`/`verify`，读写本地模型目录。两者之间是人工交接，不是自动流水线；如果要把剪枝纳入 CI，需要把本地权重放进受控存储，并明确 `--out` 与源目录不重叠。远端仓库是外部服务，所有访问都受 `--max-gb` 约束；本地路径是唯一允许剪枝写入的边界。

### 选型：扫描模式与剪枝布局

```mermaid
flowchart TD
  accTitle: 扫描模式选择
  B([本地还是远端]):::entry -->|远端| C{预算大小}:::warn
  B -->|本地| D[全量扫描]:::ok
  C -->|很小| E[快速模式]:::warn
  C -->|足够| F[深度或全量]:::ok
  E --> G[检查采样覆盖率]:::core
  F --> H([按覆盖率解释结果]):::ok
  G --> H
  D --> H
```

```mermaid
flowchart TD
  accTitle: 剪枝布局选择
  A{存在离群专家}:::core -->|是| B[独立布局]:::ok
  A -->|否| C{引擎支持按层宽度}:::warn
  C -->|是| D[按层布局]:::ok
  C -->|否| E[统一布局]:::ok
  A --> F{量化目标}:::warn
  F -->|低比特块| G[对齐到块大小]:::core
  F -->|旋转量化| H[对齐到 128]:::core
```

扫描模式按“数据位置 + 预算 + 是否需要全扫”选：远端预算紧就 `quick`，但要接受 8 层/1 专家的覆盖上限；需要看全部层时用 `deep`；本地且需要确定性全扫才用 `exhaustive`。剪枝布局按“离群专家是否严重 + 引擎是否支持 manifest”选：有离群专家时 `ragged` 保留节省，否则 `per-layer` 或 `uniform`；量化目标决定 `align`，不是越大越好，越界对齐会拒绝或浪费空间。

### 排障：症状到下一步检查

```mermaid
flowchart TD
  accTitle: 常见症状与下一步检查
  A([异常或失败]):::entry --> B{错误类别}:::core
  B -->|环境预算| C[预算或鉴权]:::warn
  B -->|结果不可测| D[检查格式与门禁]:::warn
  B -->|校验失败| E[查结构错误与误差]:::danger
  B -->|离群警告| F[改用 ragged]:::core
  C --> G([重跑并保留收据]):::ok
  D --> G
  E --> G
  F --> G
```

| 可观察症状 | 优先检查 | 下一步 |
| --- | --- | --- |
| `BudgetExceededError` / `budget_exceeded` | 元数据、header、张量切片是否计入预算 | 提高 `--max-gb`，或改本地目录；不要把预算当“仅权重字节” |
| 401/403 | 仓库是否 gated、`HF_TOKEN` 是否配置 | 申请访问或设置 token；批量任务可让无门禁的 `audit` 写 `gated` 状态 |
| `not measurable` | 格式是否为 EXL3/FITQ | 不要用 `--strict-measurable` 误判；改扫源 BF16 权重 |
| `verify` 失败 | `structure_check.errors` 与 `max_rel_l2`/`min_cos` | 先修索引/形状，再看是否 near-zero 或 MXFP4 reblock 导致误差 |
| `outlier_warning` | `uniform_128_gib` 与 `ragged_128_gib` 的差距 | 改用 `--layout ragged` 或 `per-layer`，并确认引擎支持 manifest |
| 报告显示 `n/a` | `dead_neurons_measurable` 与 `sampling` | 不要把 `n/a` 当 0；检查格式和覆盖率 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 不能下载完整分片 | 元数据先行、按张量切片、严格预算 | 新存储需支持 Range；补 206/`Content-Range` 校验；调整块大小与重试 | 两个并发请求竞争同一上限，只有一个成功；服务器忽略 Range 时能被检测 |
| 多格式、多命名 | 先归一化成 `ModelPlan`，再分析 | 新架构加正则/解码器；缩放键后缀表随格式扩展 | 混合 `.weight`/`.weight_scale` 的映射只产出权重角色；fused `gate_up` 不误判 |
| 采样不等概率 | 按层总容量加权，显式报告覆盖 | 流式/时间序列按“总容量”而非“已读条数”加权；调整热点判定阈值 | 热点层多读 8 倍时，池化结果明显偏高，层加权结果接近真值 |
| 量化块边界 | 剪枝前对齐，格式不合法就拒绝 | 新量化器补块大小与布局；ragged 需引擎支持 `offsets`/`widths` | 错误 `align` 被拒绝；对齐后宽度落在块边界 |
| 写盘可能失败 | 两阶段写入、临时文件、收据哈希 | 分布式存储改多段上传；不要假设 rename 原子；补孤儿分片清理 | 注入写失败后无 `.tmp`；索引失败后结构检查能发现孤立分片 |
| 证明不能只看“能加载” | 结构检查与数值探针双门禁，明确 scope | 生产可加真实校准集/端到端 logits；成本更高 | 破坏索引必须失败；合成探针通过但真实 eval 仍需另行验证 |

### 已知限制与简化边界

- **`quick` 不是全模型保证**：远端 MoE 默认只取 8 层、每层 1 个专家，dense 也有限层；报告中的 `sampling` 会说明读了多少，不能把 `0.0000%` 当作全模型结论。
- **GGUF 是行采样列估计**：死神经元来自完整行采样后的零列，量化块零值单独记在 `zero_quant_blocks`；行覆盖不足时可能高估，报告会给出 low row coverage 警告。
- **EXL3/FITQ 不可测**：Trellis 编码与 Hadamard 旋转后没有直接“输出通道”语义，`dead_neurons` 为 `None`，`savings` 也为 `null`；这是诚实边界，不是缺失。
- **剪枝模式有损性不同**：`exact` 对 BF16/F16/F32 是逐位删除；`near-zero` 只是近无损；MXFP4 `--allow-reblock` 是近无损重分块；FP8 源直接拒绝。
- **默认 `verify` 不是全模型 logits**：只覆盖抽样 MLP/MoE 块与两种合成输入；`--full-logits` 需要 `torch`/`transformers`，且只支持 `uniform` 布局。
- **`finalize` 不是事务**：分片先重命名、索引后写入；索引失败可能留下已重命名的分片。`verify_checkpoint_structure` 能发现孤立分片，但不会自动回滚。
- **Web UI 只适合本机**：默认绑定 `127.0.0.1` 并校验 Host/Origin；如果显式绑定非回环地址，代码中的 Host 白名单会关闭，不能把它暴露到不可信网络。
- **Range 语义依赖服务端**：客户端面向 Hugging Face resolve 的 Range 行为，源码没有校验 206 或 `Content-Range`；迁移到不保证 Range 的源时，应补状态码与区间校验。

## 参考来源

### 相关高星 GitHub 仓库

- [safetensors/safetensors](https://github.com/safetensors/safetensors)：safetensors 的官方实现与格式说明，帮助理解 `header + data_offsets` 如何支撑按张量切片读取。
- [ggml-org/ggml](https://github.com/ggml-org/ggml)：GGUF 规范所在仓库，帮助理解 `blk.N.ffn_down`、量化块与文件头布局。
- [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp)：GGUF 的主要推理实现之一，帮助理解量化块类型与推理侧布局约束。
- [locuslab/wanda](https://github.com/locuslab/wanda)：基于权重与激活的 LLM 剪枝参考实现，可与 weight-xray 的“结构化通道删除”路线对照。

### 相关深度文章与官方资料

- [Safetensors 官方文档](https://huggingface.co/docs/safetensors/index)：解释 safetensors 的设计目标、零拷贝与格式字段，适合对照 `safetensors_io.py` 的 header 解析与写入。
- [GGUF 规范](https://github.com/ggml-org/ggml/blob/master/docs/gguf.md)：定义 GGUF 的 header、metadata、tensor info 与量化类型，帮助理解 `gguf.py` 的解析边界。
- [Microscaling Data Formats for Deep Learning](https://arxiv.org/abs/2310.10537)：MXFP4 等微缩放格式的论文，帮助理解块缩放与低比特权重的关系，以及为什么缩放块零值需要单独处理。
