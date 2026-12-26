---
slug: ledger-sublinear-kv-cache-attention
title: Ledger：把 KV Cache 变成可释放账本的稀疏注意力架构
summary: 从 128k 长上下文召回场景出发，拆解 Ledger 如何用最近出现规则、块索引、精确稀疏核、永久删除簿记与 Split-Horizon 打分实现亚线性 KV 缓存；同时指出核心库与论文实验模型的分界、README 过时 API 与 vLLM 适配的版本边界。
topics:
- open-source
tags:
- kv-cache
- llm-inference
- cuda
- sparse-attention
- triton
language: zh
status: published
access: free
published_at: 2026-12-26
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/mr-skeleton-max/ledger
  references: []
  generated_at: 2026-12-26T01:36:18.872Z
---

## 核心结论

- Ledger 的核心不是新的注意力块，而是一条只依赖词元序列的**可见性规则**：查询读取局部窗口，以及每个词元类型最近一次出现的位置。==默认配置下所有层、所有头共用同一份读取集合。==
- 一个位置 j 的读取区间是闭区间 `[j, e(j)]`，其中 `e(j) = min(L-1, max(n(j), j+W))`。==一旦查询越过 `e(j)`，该位置的 KV 就被永久释放，之后不会重新进入缓存。==
- 训练核不物化 `T×T` 矩阵，而是把每个查询块的候选位置压成紧凑索引表，再用行级掩码精确裁剪；前向、dq 与 dkdv 共用同一套区间定义，反向按键块归约，避免原子加。
- 论文中的 **Split-Horizon Scoring** 在实验模型 `UnifiedLedgerModel` 与 `pte/split_horizon.py` 中实现；核心 `PTEModel` 仍走标准 RoPE 与 `kernel.attention`。==复现论文结果和改造核心库是两条不同的路径。==
- 最值得迁移的工程边界是「主机只读词元做簿记，设备只读定形缓冲提交」：它让读取、释放与 CUDA Graph 重放有确定顺序，不依赖设备到主机的同步。

## 背景

标准 Transformer 的 KV Cache 随长度线性增长，长上下文推理的瓶颈常常是每一步搬运历史 K/V。已有工作大致分三路：保留全量再做块选择、用固定状态压缩历史、或推理期启发式淘汰。Ledger 则把可见性写成规则，并让模型训练时学会沿存活位置传递信息。

| 路线 | 代表工作 | 缓存增长 | 是否重训 | 主要代价 |
| --- | --- | --- | --- | --- |
| 全注意力 | 标准 Transformer、FlashAttention | `O(T)` | 否 | 显存与 K/V 读带宽随长度线性上升 |
| 块稀疏选择 | NSA、Quest | 仍保留全量 KV | NSA 是，Quest 否 | 依赖块重要性估计或多级索引 |
| 推理期淘汰 | StreamingLLM、H2O | 固定或受限 | 否 | 启发式删除可能损失长程召回 |
| Ledger | 本项目 | 受类型数与窗口约束，典型文本亚线性 | 是 | 需要端到端训练与专用稀疏核 |

README 用「Forget the token, retain the information」概括动机。不过，仓库没有名为 relay 的显式模块；源码能确认的是训练时同一读取集合贯穿所有层并接受端到端梯度。==跨层传递是这二者共同产生的经验现象，不是可单独调用的路由组件。==

## 深入分析

下面沿「规则 → 索引 → 模型 → 解码/服务」四个环节展开，先看整体职责与状态归属，再进入每个组件的接口和失败边界。

## 系统全景

先看一个 128k 词元的文档问答：问题在末尾，答案是一个 7 位数字。全量 KV 太贵；只留滑窗会丢掉数字；只按最近出现保留，数字里的高频词元也会被更晚的同类替代。系统要在**不保存全量 KV** 的前提下，让答案步骤仍能读到信息，并让训练与推理共用规则。

```mermaid
flowchart TD
    accTitle: Ledger 的离线训练与在线推理边界
    subgraph Offline[离线训练]
        R[可见性规则]:::core
        I[索引构建]:::core
        K[注意力核]:::core
        M[模型与训练]:::core
    end
    subgraph Online[在线推理]
        V([推理入口]):::entry
        B[请求簿记]:::core
        C[(紧凑 KV 池)]:::store
    end
    H[(检查点与语料)]:::store
    R --> I --> K --> M
    M --> H
    H --> V
    V --> B
    B --> C
    C -->|读取| V
```

图中左半是离线训练：`visibility.expiry` 生成位置截止点，`kernel.Index` 把区间压成块表，训练注意力核消费块表，`PTEModel` 或实验模型完成参数更新，检查点落盘。右半是在线推理：调用方把请求送进推理入口，`Book` 或 `Frontier` 按同一规则维护槽位，紧凑 KV 池提供读写的存储。在线侧有两条入口：单机 `Decoder` 直接用 `Frontier` 和 `kernel.decode_attention`；vLLM 适配用 `Book` 与外部 FlashAttention。两条路径共享规则，但不共享簿记实现。

下表的「组件」按职责而不是按文件划分；一个组件可以对应多个源码文件。

| 子系统 | 主要功能 | 组件与入口 | 调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 规则与注意力核 | 计算读取区间 | `visibility.expiry` | 模型、解码器、服务适配 | 词元 ids、W → `e(j)` 与 `nocc_x` | 无状态纯函数 | `pte/visibility.py` |
| 规则与注意力核 | 构建块索引 | `kernel.Index`、`build_index`、`sorted_keys` | `PTEModel`、实验模型 | `nocc_x` → `IDX/NE/CNT`、`KIDX/QLO/QHI` | 单次前向内只读 | `pte/kernel.py` |
| 规则与注意力核 | 训练前向与反向 | `attention`、`_fwd`、`_dq`、`_dkdv` | `Layer`、实验块 | q/k/v、索引 → 输出、LSE、梯度 | 无跨调用状态 | `pte/kernel.py`、`pte/kernel_cuda.py` |
| 模型与训练 | 标准 PTE 模型训练 | `PTEModel`、`pte.train` | 训练脚本、评测脚本 | ids → logits | 参数与优化器 | `pte/model.py`、`pte/train.py` |
| 模型与训练 | 论文 Split-Horizon 模型 | `UnifiedLedgerModel`、`contractive_pte_attention` | 论文复现脚本 | ids → logits | 参数、`tau` 缓冲 | `experiments/ruler_8k_extrap.py`、`pte/split_horizon.py` |
| 模型与训练 | 共享前缀多分支 | `PTEModel.prefix_forward`、`branch_forward` | SFT、GRPO | 前缀 K/V、分支 ids → 分支隐状态 | 前缀 K/V、梯度 | `pte/model.py`、`kernel.attention_split` |
| 解码与服务 | 单机增量解码 | `Decoder`、`Frontier` | 应用、评测 | 提示词元、步进词元 → logits | 槽表、`pos/latest` | `pte/decode.py`、`pte/visibility.py` |
| 解码与服务 | vLLM 批式推理 | `Book`、`Step`、`DecBatch`、`_static_path` | vLLM 调度器 | 调度批次 → KV 池写入与输出 | 请求页、连续槽区间 | `pte/serve/vllm.py` |

划分依据是**状态归属与失败责任**：规则是无状态纯函数，索引是一次前向内的只读快照，训练核不持有跨步状态，模型层持有参数，解码器与服务适配各自持有槽表与请求簿记。这样规则只改 `visibility.py`，核只关心表和掩码，服务侧也能独立替换调度与分配策略。

| 如果把边界合并 | 直接后果 | 保留边界的收益 |
| --- | --- | --- |
| 把可见性规则写进每个核 | 前向、反向、解码、服务各自维护一份掩码逻辑 | 规则只有一处，测试可用独立 `dense_reference` 对拍 |
| 把主机簿记与设备状态合并 | 每步需要 D2H 同步，或在图捕获时冻结 Python 状态 | 主机规划、设备提交解耦，可固定形状并重放图 |
| 把训练模型与服务工作区合并 | 模型结构改动会直接破坏在线槽表与注意力接口 | 训练核与 serving 适配可以独立演进 |

```mermaid
flowchart TD
  accTitle: 可迁移原则先固定什么
  N0["可见性定义"]
  N1["状态归属"]
  N2["提交责任"]
  N3["核并行优化"]
  N0 -->|"先固定"| N3
  N1 -->|"先固定"| N3
  N2 -->|"先固定"| N3
```

::principle[可迁移原则：先固定「谁定义可见性、谁拥有状态、谁负责提交」，再优化核的并行方式。]

### 设计与实践（系统层）

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 离线训练与在线推理共享规则和索引格式，但各自拥有模型参数、槽表与请求簿记 |
| 必须保持的不变量 | 同一个词元序列必须产生同一读取集合；任何时刻一个位置只被一个权威所有者写入 |
| 防住的具体故障 | 规则散落导致训练/推理掩码漂移；主机与设备状态不一致导致静默读错槽 |
| 可迁移实践 | 适用条件：读取集合可离线计算且状态转移只依赖离散输入。代价：多一层索引与固定形状缓冲。简单替代：小规模直接用稠密 mask。最小契约：公开 `nocc_x`、槽位计划与提交顺序。边界测试：随机序列逐位对照稠密参考 |
| 验证案例 | `tests/test_visibility.py` 比较 `expiry` 与 `dense_reference`；`tests/test_serve_book.py` 比较 `Book.slot_pos` 与同一参考 |

## 核心组件逐一拆解

### 类型与依赖总览

先看关键类型与状态归属。组件之间通过索引对象、槽表计划和定形缓冲交接，不通过隐式全局变量。

```mermaid
classDiagram
    accTitle: 核心类型与状态归属
    class PTEConfig {
        +window
        +attention
        +layer_rules
    }
    class Index {
        +nocc_x
        +idx
        +ne
        +cnt
        +kidx
    }
    class PTEModel {
        +forward()
        +visibility_index()
        +branch_forward()
    }
    class Layer {
        +forward()
        +forward_branch()
    }
    class Decoder {
        +prefill()
        +step()
        +capacity()
    }
    class Frontier {
        +pos
        +latest
        +visible()
        +plan()
    }
    class Book {
        +page
        +slot_pos
        +admit()
        +_evict()
    }
    PTEModel *-- Layer
    PTEModel ..> PTEConfig
    PTEModel ..> Index
    Layer ..> Index
    Decoder *-- Frontier
    Decoder ..> PTEModel
```

图中的组合关系对应真实所有权：`PTEModel` 的 `layers` 持有各层，`Decoder` 持有 `Frontier` 和槽表；依赖关系表示调用或读取。`Book` 是服务侧的独立状态所有者；vLLM 适配由模块级函数 `_on_prepare`、`_static_path` 完成，不是类，图中未画。类型系统只保证字段形状，真正决定行为的约束多在运行时检查：`PTEConfig.__post_init__` 校验注意力模式与逐层规则，`Frontier._alloc` 断言槽未满，`_on_prepare` 在请求位置不连续时抛出异常，`build_index` 用设备端断言防止表宽不足。

`pte/model.py` 中的 `PTEConfig` 是这些边界的入口参数，下面只保留与读取规则相关的字段：

```python
@dataclass
class PTEConfig:
    vocab_size: int
    d_model: int
    n_layers: int
    n_heads: int
    n_kv_heads: int
    head_dim: int
    d_ff: int
    window: int = 512               # 历史窗口 W
    attention: str = "pte"          # "pte" 或 "full"
    layer_rules: tuple | None = None  # 逐层规则 pte/swa/full
    rope: bool = True               # 关闭后只靠 decay_hl 表示顺序
    decay_hl: tuple | None = None   # 按头指数衰减半衰期
```

`window` 决定局部窗口宽度，`layer_rules` 决定是否混入全注意力层；两者都会改变索引表宽度或枚举路径。`__post_init__` 还会检查 `n_heads` 能被 `n_kv_heads` 整除、`layer_rules` 长度等于层数、`decay_hl` 只与 `pte` 共用，避免配置层静默产生不一致的索引。

### 子系统一：规则与注意力核

这个子系统把「可见性定义」「索引压缩」「精确核」拆成三段。前两段是纯逻辑与表构建，第三段只消费表；把规则与核分开，才能让训练、解码和服务用同一个定义验证不同实现。

#### 组件：可见性规则与索引

先看主要用法。规则组件既服务训练前向，也为解码器的 `Frontier` 与服务侧的 `Book` 提供定义。

| 用法 | 调用入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 训练规则 | `expiry(ids, W)` | 词元序列、窗口 | `e(j)`、`nocc_x` | 无状态，输入形状错误由 PyTorch 报错 |
| 解码簿记 | `Frontier.plan`、`visible` | 各行位置、词元 | 新槽、旧槽、死亡槽 | 槽满或上一步未结束会触发断言 |
| 服务簿记 | `Book.admit` | 请求页、位置、词元 | 连续槽区间与搬移计划 | 页耗尽或回放错位抛 `RuntimeError` |

```mermaid
flowchart TD
    accTitle: 一个位置何时仍被后续查询读取
    A([词元位置 j]):::entry --> B{同类型下次出现}:::core
    B -->|存在| C[得到 n(j)]:::core
    B -->|不存在| D[记为序列长度 L]:::core
    C --> E[与 j 加窗口取大]:::core
    D --> E
    E --> F[得到截止 e(j)]:::core
    F --> G([可读区间 j 到 e]):::ok
```

`n(j)` 是 j 之后同类型词元的首次出现位置，若不再出现就记为 L。位置 j 的截止点是 `max(n(j), j+W)`，再裁剪到 `L-1`：在 `n(j)` 之前，j 是该类型的最近出现；在 `j+W` 之前，j 仍在局部窗口内，两条路径谁更晚就由谁决定截止。查询 i 只有在 `j ≤ i ≤ e(j)` 时才读取 j，因此读取区间天然闭合且单调。所有层拿到同一个 `e`，核只消费右开上界 `e+1`。

```python
# pte/visibility.py：next_occ 与 expiry 的主体（节选，注释为讲解补充）
def next_occ(ids):
    B, L = ids.shape
    out = torch.full((B, L), L, dtype=torch.long, device=ids.device)
    order = torch.argsort(ids, dim=1, stable=True)  # 同类型按位置升序相邻
    tok = torch.gather(ids, 1, order)
    same = tok[:, 1:] == tok[:, :-1]
    src = order[:, :-1]
    dst = torch.where(same, order[:, 1:], torch.full_like(src, L))
    out.scatter_(1, src, dst)                       # 只写前一个位置，得到 n(j)
    return out

# expiry 主体：窗口与同类型最近位置取更晚者
j = torch.arange(L, device=ids.device)[None, :]
if n is None:
    n = next_occ(ids)
e = torch.maximum(n, j + W)                         # 两条可见路径的截止点
return e.clamp_(max=L - 1)
```

`next_occ` 用稳定排序把同类型位置排在一起，只对相邻相等项写一次 `n(j)`；`expiry` 再把窗口下界与本类型下一次出现取最大值。这个实现没有逐位置扫描，适合训练时对整段序列一次算出全部截止点。

```mermaid
flowchart TD
    accTitle: 索引表如何把可读位置压成块表
    A([nocc_x 向量]):::entry --> B[按查询块求交]:::core
    B --> C[(IDX NE CNT)]:::store
    A --> F[按键块区间排序]:::core
    F --> G[(KIDX 与区间界)]:::store
    C --> H[[前向和 dq]]:::async
    G --> I[[dkdv]]:::async
```

`build_index` 对每个查询块收集所有与块相交的读取区间，按位置升序压成 `IDX`，同时保存上界 `NE` 和计数 `CNT`。前向与 dq 的查询块大小不同，所以 `Index` 为两者各建一份表；dkdv 另按键块生成 `KIDX` 与查询区间 `QLO/QHI`。这样核内不必遍历全序列，只需遍历当前块的候选表。

```mermaid
flowchart TD
  accTitle: build_index 如何确定表宽并排序
  N0["调用方"]
  N1["build_index"]
  N2["估计表宽"]
  N3["cnt.max().item()"]
  N4["设备端断言"]
  N5["sorted_keys"]
  N6["分段排序"]
  N0 -->|"给出 n_types 或省略"| N1
  N1 -->|"直接估计"| N2
  N1 -->|"省略时执行"| N3
  N3 -->|"同步后取最大值"| N2
  N2 -->|"表宽不足时断言"| N4
  N1 -->|"调用排序"| N5
  N5 -->|"仅长度整除段内"| N6
```

`maxv` 是表宽上界。调用方给出 `n_types` 时，`build_index` 直接用「类型数 + 窗口 + 块大小 + sink」估计，不再从设备取最大值；省略时执行一次 `cnt.max().item()` 同步。表宽不足由设备端断言拦截，而不是静默截断。`sorted_keys` 只在长度能整除的段内排序，避免为极长序列支付全局排序成本。

```python
# pte/kernel.py：Index 构造（节选，注释为讲解补充）
class Index:
    def __init__(self, nocc_x, maxv=None, seg=SEG, cuda=True, qlo=0, live=None):
        self.nocc_x = nocc_x.to(torch.int32).contiguous()
        self.fbm = fwd_block(cuda)
        self.dbm, self.kbm = (DQ_BM, DKDV_BM) if cuda else (BM, BM)
        # 前向与 dq 的查询块大小不同，各建一份查询块表
        self.idx, self.ne, self.cnt = build_index(
            self.nocc_x, None if maxv is None else maxv + self.dbm - BM, self.dbm)
        self.fidx, self.fne, self.fcnt = build_index(
            self.nocc_x, None if maxv is None else maxv + self.fbm - BM, self.fbm)
        if qlo > 0:
            self.kidx, self.qlo, self.qhi = live_keys(self.nocc_x, qlo, live, self.kbm)
        else:
            seg = min(seg, 1024) if nocc_x.shape[1] < 32768 else seg
            self.kidx, self.qlo, self.qhi = sorted_keys(self.nocc_x, seg, self.kbm)
```

`Index` 把「查询块可读哪些位置」与「键块会被哪些查询读取」分开存，前者服务前向与 dq，后者服务 dkdv。两张查询块表共享同一份 `nocc_x`，因此无论块大小怎样选，核内最终都回到同一个区间判定。

#### 设计与实践（组件：可见性规则与索引）

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 用纯函数把词元序列映射为 `e(j)`，再把区间压成按块共享的紧凑索引 |
| 必须保持的不变量 | `j ≤ i ≤ e(j)` 当且仅当可读；`nocc_x=e+1` 落在 `[1,L]`；索引表宽不小于实际候选数 |
| 防住的具体故障 | 规则散落在各层/各核导致掩码漂移；表宽不足导致静默漏掉候选位置 |
| 可迁移实践 | 适用条件：读取集合可离线确定。代价：一次排序和表构建，长序列需要额外显存。简单替代：小 L 直接物化稠密 mask。最小契约：公开 `nocc_x` 与块表，调用方不直接依赖内部布局。边界测试：随机 ids 的 `expiry` 必须逐位等于独立 `dense_reference` |
| 验证案例 | `tests/test_visibility.py` 覆盖 `next_occ`、`expiry`、`Frontier` 与 `dense_reference` 的随机对拍；`tests/test_kernel_gpu.py` 用 one-hot V 恢复实际读取集合 |

#### 组件：训练注意力核

训练核的三种路径共用同一套可见性，但并行维度不同。先看对照：

| 路径 | 并行维度 | 主要输入 | 主要输出 | 失败边界 |
| --- | --- | --- | --- | --- |
| 前向 `_fwd` | 查询块 `BM` | q、k/v、前向索引表 | `o`、`lse` | 候选表越界由设备断言拦截 |
| dq `_dq` | 查询块 `BM` | q、k/v、`do`、`o`、`lse` | `dq` | 必须与前向用同一掩码条件 |
| dkdv `_dkdv` | 键块 `BM` | q/k/v、`do`、`o`、`lse`、键排列表 | `dk`、`dv` | 查询区间必须覆盖所有读取该键的查询 |

```mermaid
flowchart TD
    accTitle: 前向核如何在候选表上精确累加
    A([查询块]):::entry --> B[读候选索引]:::core
    I[(IDX NE CNT)]:::store --> B
    B --> C[加载 K 与 V]:::core
    C --> D[逐行精确掩码]:::core
    D --> E[在线 softmax]:::core
    E --> F([输出与 LSE]):::ok
```

`_fwd` 以查询块为单位，把 `IDX` 中的候选 K/V 分块载入，先算点积，再用 `idx ≤ i < nx` 的行级掩码剔除不属于该查询的键。softmax 在 log2 域做在线归一化，只保留每行的 `m_i`、`l_i` 与累加器，输出 `O` 和反向需要的 `LSE`。

掩码是精确的，候选表只是超集：同一查询块内的不同查询可能只读取其中一部分位置。`_fwd` 在每轮 `BN` 分块上重新应用 `idx ≤ offs_m < nx`，因此不会把块内其他查询的可见位置误算进来。`_launch_fwd` 根据块大小选择 CUDA 前向或 Triton 前向，并把 `qlo` 之后的行作为有效查询范围。

```python
# pte/kernel.py：_launch_fwd 的路径选择（节选，注释为讲解补充）
def _launch_fwd(q, k, v, scale, idx, ne, cnt, qlo, fbm=0, slope=None, kb=None, vb=None):
    split = kb is not None
    B, LQ, H, D = q.shape; L = qlo + kb.shape[1] if split else k.shape[1]
    Hkv = k.shape[2]; REP = H // Hkv; BH = B * H
    fbm = fbm or FWD_BM
    NB = (L + fbm - 1) // fbm
    Q0 = qlo // fbm
    decay = slope is not None and slope.numel() > 0
    o = torch.empty_like(q)
    lse = torch.empty((BH, LQ), device=q.device, dtype=torch.float32)
    if fbm == 256:                         # head_dim=128 时才可能走 CUDA 前向
        assert not decay and not split, "衰减与分段只在 Triton 核实现"
        kernel_cuda.fwd(q, k, v, idx, ne, cnt, o, lse, H, L, qlo, Q0, REP, scale, fbm, NB - Q0, CUDA_FWD_WARPS)
        return o, lse
    _fwd[(NB - Q0, BH)](...)               # 省略 kernel 参数，其余走 Triton
    return o, lse
```

```mermaid
flowchart TD
    accTitle: 反向核如何按键块归约梯度
    A([键块]):::entry --> B[段内按区间排序]:::core
    B --> C[确定查询块上下界]:::core
    Q[(QLO QHI)]:::store --> C
    C --> D[[遍历查询块]]:::async
    D --> E[组内累加 dk 与 dv]:::core
    E --> F([写回梯度]):::ok
```

反向不按查询块重算一份大矩阵，而是让每个键块反查它会收到的查询区间。`sorted_keys` 在段内按可读区间长度降序排列键，使同一块扫描的查询范围更集中；`_dkdv` 在 `[qlo,qhi]` 上遍历查询块，并对 GQA 同组的 `REP` 个查询头在寄存器里累加同一份 dk/dv，因此不需要原子加。

`_dkdv` 的 `keep` 条件与前向一致，只是方向反过来：它判断键 `kidx` 是否满足 `kidx ≤ offs_m < nx`。`LSE` 与 `DELTA` 由前向和 `_delta` 提供，保证反向的 softmax 归一化与前向一致。GQA 的 `REP` 循环把多个查询头的贡献累加到同一份键梯度，避免了原子加的求和顺序不确定性。

```python
# pte/kernel.py：_dkdv 的查询块循环（节选，注释为讲解补充）
for r in range(REP):
    h = hk * REP + r
    bh = b * H + h
    for mb in range(mb_lo, mb_hi + 1):
        offs_m = mb * BQ + tl.arange(0, BQ)
        qs = tl.load(QS + b * sqb + h * sqh + row[:, None] * sql + offs_d[None, :] * sqd,
                     mask=qmask[:, None], other=0.0)
        st = tl.dot(k, tl.trans(qs), out_dtype=tl.float32)
        keep = (kidx[:, None] <= offs_m[None, :]) & kmask[:, None] & (nx[:, None] > offs_m[None, :]) & qmask[None, :]
        pt = tl.where(keep, tl.exp2(st - lse[None, :]), 0.0)
        dv_acc += tl.dot(pt.to(tl.bfloat16), do, out_dtype=tl.float32)
        dpt = tl.dot(v, tl.trans(do), out_dtype=tl.float32)
        dst = (pt * (dpt - delta[None, :])).to(tl.bfloat16)
        dk_acc += tl.dot(dst, qs, out_dtype=tl.float32)
```

#### 设计与实践（组件：训练注意力核）

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 前向与 dq 按查询块并行，dkdv 按键块并行；共享候选表与精确掩码 |
| 必须保持的不变量 | 只有 `idx ≤ i < nx` 的键参与 softmax；键梯度覆盖所有读取它的查询；同组头在寄存器内归约 |
| 防住的具体故障 | 前后向掩码不一致导致梯度错；原子加导致数值不确定；候选表越界导致漏算 |
| 可迁移实践 | 适用条件：稀疏模式能按区间压缩且块内查询可批量处理。代价：两套索引表与排序，核代码复杂度高。简单替代：稠密 SDPA 或只做前向稀疏。最小契约：`IDX/NE/CNT` 与 `KIDX/QLO/QHI` 的布局和 `nocc_x` 语义。边界测试：one-hot V 恢复可见集合，前向/反向对 fp32 稠密参考 |
| 验证案例 | `tests/test_kernel_gpu.py` 检查最大可见集合、前向余弦与反向余弦；`tests/test_split_gpu.py` 检查分段注意力的输出与所有梯度 |

#### 设计与实践（子系统：规则与注意力核）

| 项目 | 结论 |
| --- | --- |
| 组件分工 | `visibility` 定义区间，`Index` 压成表，`kernel` 只消费表与掩码 |
| 共同保证 | 训练前向、dq、dkdv 与推理读到同一个可见集合 |
| 设计理念 | 把「语义规则」与「硬件调度」拆开，规则可独立对拍，核可按硬件换实现 |
| 可迁移实践 | 条件：可见性不依赖查询内容。代价：索引构建与额外显存。简化：小规模用稠密 mask。最小契约：规则输出 `nocc_x`，核不重新定义规则。边界测试：随机 ids 上核实际读取集合等于 `dense_reference` |
| 边界测试 | `test_kernel_gpu.py` 的 one-hot V 测试；`test_visibility.py` 的 `Frontier` 与定义对拍 |

### 子系统二：模型与训练

模型层把「读取规则」接到标准 Transformer 主体上，同时保留全注意力对照与逐层混合规则。论文的 Split-Horizon 是另一条模型路径，不改变核心 `PTEModel` 的默认行为。

#### 组件：模型与训练路径

| 路径 | 入口 | 读取规则 | 输出 | 适用场景 |
| --- | --- | --- | --- | --- |
| 标准 PTE | `PTEModel.forward` | `layer_rules` 或 `attention` | logits 或隐藏向量 | 从 Qwen3 转换、继续训练、SFT/GRPO |
| 论文模型 | `UnifiedLedgerModel.forward_hidden` | 固定 PTE + Split-Horizon | 隐藏向量 | 论文复现、零标定外推评测 |
| 分支前向 | `PTEModel.branch_forward` | 共享前缀的 PTE/full 规则 | 分支隐藏向量 | 多分支采样、强化学习 |

```mermaid
flowchart TD
    accTitle: 模型前向如何只构建一次可见性索引
    T[/词元 ids/]:::entry --> V[expiry 生成上界]:::core
    V --> I[构建共享 Index]:::core
    T --> E[embedding]:::core
    I --> L[[逐层注意力]]:::async
    E --> L
    L --> H([隐藏向量或 logits]):::ok
    L --> K[(返回 K V)]:::store
```

`PTEModel.forward` 先调用 `layer_indices` 一次性取出所有层的 `Index`，再在层循环中把同一个对象传下去。`layer_rules` 为 `None` 时，列表里是同一个 `Index` 的引用；如果配置了逐层规则，则每种规则只建一次，`full` 层直接走 SDPA。`return_kv` 与 `kv_hook` 让调用方选择收集 K/V 或逐层消费，避免把整段所有层的 K/V 同时留在显存。

```python
# pte/model.py：PTEModel.forward 的层循环（节选，注释为讲解补充）
def forward(self, ids, *, doc_ids=None, n_types=None, return_kv=False, hidden_only=None, embeds=None, kv_hook=None):
    B, L = ids.shape
    indices = self.layer_indices(ids, doc_ids, n_types)  # 每层共享，或按规则各建一次
    cos, sin = self.rope_tables(L, ids.device)
    h = self.embed(ids) if embeds is None else embeds
    kvs = []
    for l, layer in enumerate(self.layers):
        index = indices[l]
        if self.cfg.grad_ckpt and torch.is_grad_enabled():
            out = checkpoint(layer, h, cos, sin, index, return_kv, use_reentrant=False)
        else:
            out = layer(h, cos, sin, index, return_kv)
        if return_kv:
            h, k, v = out
            if kv_hook is not None:
                kv_hook(l, k, v)              # 逐层交出，避免累积全层 K/V
                del k, v
            else:
                kvs.append((k, v))
        else:
            h = out
    h = self.final_norm(h)
    return (h, kvs) if return_kv else h
```

```mermaid
flowchart TD
    accTitle: 论文模型如何把 Split-Horizon 接入注意力
    S[/实验脚本/]:::entry --> U[实验模型]:::core
    U --> B[实验块]:::core
    B --> I[(块索引)]:::store
    B --> K[[收缩注意力核]]:::async
    C[(tau 配置)]:::store --> K
    K --> O([块输出]):::ok
```

论文版的 `UnifiedLedgerModel` 没有修改 `PTEModel`，而是在实验脚本里另起一套块结构：它把每个头的维度拆成两半，前一半不旋转，后一半做 RoPE，再交给 `contractive_pte_attention`。这是仓库里最重要的分界：`pte/model.py` 的默认路径仍是标准 RoPE 与 `kernel.attention`，Split-Horizon 只存在于实验模型和 `pte/split_horizon.py`。

```python
# experiments/ruler_8k_extrap.py：UnifiedLedgerBlock.forward（节选，注释为讲解补充）
def forward(self, x, pte_idx, cos, sin, scale_mult=1.0):
    h = self.attn_norm(x)
    qkv = self.qkv(h).view(B, T, 3, self.n_heads, self.head_dim)
    q, k, v = qkv[:, :, 0].contiguous(), qkv[:, :, 1].contiguous(), qkv[:, :, 2].contiguous()
    q, k = self.q_norm(q), self.k_norm(k)
    if self.mode == "crope_logn":
        d2 = self.head_dim // 2
        # 前一半不旋转，保留距离不变的内容通道；后一半走 RoPE
        q = torch.cat([q[..., :d2], _apply_rope(q[..., d2:], cos, sin)], dim=-1).contiguous()
        k = torch.cat([k[..., :d2], _apply_rope(k[..., d2:], cos, sin)], dim=-1).contiguous()
    po = contractive_pte_attention(
        q.to(torch.bfloat16), k.to(torch.bfloat16), v.to(torch.bfloat16),
        self.scale * scale_mult, pte_idx, self.tau, n_ref=self.n_ref)
    x = x + self.o_proj(po.to(x.dtype).reshape(B, T, self.d_model))
    return x
```

```mermaid
flowchart TD
    accTitle: 前缀共享的分支前向如何省掉重复前缀
    P[/共享前缀/]:::entry --> F[[前缀前向]]:::core
    F --> KV[(共享 K V)]:::store
    B[/多分支/]:::entry --> I[分支索引]:::core
    B --> G[[分支前向]]:::async
    KV --> G
    I --> G
    G --> O([分支隐状态]):::ok
```

`prefix_forward` 先把共享前缀算一遍，返回末位隐状态与各层 K/V；`branch_forward` 只对分支位置算 q/k/v，并把前缀 K/V 作为只读输入传给分段核。`attention_split` 的前向把前缀段与分支段按索引拼成一次读取，反向把前缀的 dK/dV 先逐行写入暂存再求和。对多条分支共享同一提示的 RL 或 SFT 场景，这避免了把前缀 K/V 按分支复制，也避免了每条分支重算前缀。

```python
# pte/model.py：branch_forward（节选，注释为讲解补充）
def branch_forward(self, prefix_kvs, ids_full, qlo, n_types=None):
    G, L = ids_full.shape
    # 索引仍建在整行上，但只为位置 >= qlo 的分支查询服务
    indices = self.branch_indices(ids_full, qlo, n_types)
    cos, sin = self.rope_tables(L, ids_full.device)
    cos, sin = cos[qlo:], sin[qlo:]
    h = self.embed(ids_full[:, qlo:])
    for l, layer in enumerate(self.layers):
        Kp, Vp = prefix_kvs[l]
        h = layer.forward_branch(h, cos, sin, indices[l], qlo, Kp, Vp)
    return self.final_norm(h)
```

#### 设计与实践（组件：模型与训练路径）

| 项目 | 结论 |
| --- | --- |
| 核心设计 | Transformer 主体保持不变，只替换读取集合；Split-Horizon 与共享前缀作为独立路径实现 |
| 必须保持的不变量 | 同一前向内 `pte` 层共享 `Index`；分支只计算 `qlo` 之后的位置；前缀 K/V 只读并由反向汇总梯度 |
| 防住的具体故障 | 误把实验模型当核心模型；分支重复计算前缀导致显存爆；前缀梯度漏传 |
| 可迁移实践 | 适用条件：可接受端到端重训，且需要严格共享前缀的多分支采样。代价：模型与 mask/位置编码耦合，分支核需要额外反向逻辑。简单替代：每条分支独立前向。最小契约：`layer_indices` 返回每层索引，`attention_split` 接受共享前缀与分支段。边界测试：分支前向结果与拼接后普通注意力对拍 |
| 验证案例 | `tests/test_split_gpu.py` 对分段注意力的输出与 q/前缀 K/V/分支 K/V 梯度逐项对拍；`tests/test_train_gpu.py` 检查前缀共享分支对整行前向 |

#### 设计与实践（子系统：模型与训练）

| 项目 | 结论 |
| --- | --- |
| 组件分工 | `PTEModel` 负责标准路径，实验模型负责 Split-Horizon，`branch_forward` 负责共享前缀 |
| 共同保证 | 读取规则在模型层只实例化一次，并沿层与分支复用 |
| 设计理念 | 保持主体可替换，把论文机制隔离在实验脚本，降低核心库被单一配方绑定的风险 |
| 可迁移实践 | 条件：有稳定基线与可重训数据。代价：两套模型定义需要分别维护与导出。简化：只保留一条路径并写清迁移脚本。最小契约：模型前向接受外部索引与共享前缀 K/V。边界测试：同一权重下分支路径与完整路径输出一致 |
| 边界测试 | `tests/test_train_gpu.py` 的前缀共享分支测试；`experiments/eval_checkpoint.py` 对发布检查点的长上下文评测 |

### 子系统三：解码与服务

解码与服务都把「可见性」从矩阵掩码变成槽表状态。单机解码器自己持有 `Frontier` 与固定槽表；vLLM 适配把簿记放到调度器钩子里，用紧凑页池和 FlashAttention 执行。

#### 组件：单机解码器

| 操作 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- |
| `prefill` | 多行提示词元 | 末位 logits；槽表装填；`t` 设为提示长度 | 提示长度或复制倍数不匹配会断言失败 |
| `step` | 每行一个新词元 | 下一步 logits；槽表与 `pos/latest` 更新 | 槽满、上一步未结束或形状不符会断言失败 |
| `replace_rows` | 行号与新提示 | 替换行并重新播种，其余行不变 | 新提示超出 `capacity` 或旧行残留簿记会失败 |

```mermaid
flowchart TD
    accTitle: 单机解码器的预填充与增量步
    T[/输入词元/]:::entry --> M{阶段}:::core
    M -->|预填充| S[[并行前向]]:::core
    S --> K[(KV 槽表)]:::store
    M -->|增量步| P[Frontier 规划]:::core
    P --> B[(六列缓冲)]:::store
    B --> D[[设备整步]]:::async
    K --> D
    D --> L([logits]):::ok
```

`Decoder` 把提示阶段和增量阶段都收在同一对象里。`prefill` 走一次并行前向，用 `Frontier.seed` 按词元序列算出存活集合，再通过 `kv_hook` 逐层把 K/V 写进槽表；`step` 只把本步的新词元、位置、新槽、旧槽和死亡槽压成 `[B,6]` 的定形缓冲，设备端从该缓冲读取并完成写入、注意力与释放。

槽表容量由 `Decoder.capacity` 给出上界：每行的存活位置不超过词元类型数加窗口，再加初始 sink 与续写新增位置。这个上界是主机侧安全分配的依据；运行时如果实际超限，`Frontier` 的槽栈会断言失败，而不是静默覆盖有效槽。

```python
# pte/decode.py：Decoder.step 的固定形状提交（节选，注释为讲解补充）
new, old, dead = self.fr.plan(self.t, toks)        # 主机只读词元，算出本步计划
d = self.fr.dummy                                  # 缺项指向哑槽，保持形状固定
rows = [[toks[b], self.t[b], new[b], old[b] if old[b] >= 0 else d,
         dead[b][0] if len(dead[b]) > 0 else d,
         dead[b][1] if len(dead[b]) > 1 else d] for b in range(self.B)]
if self.use_graph and self._graph is None:
    self._capture()                                # 预热写入哑槽，再捕获
self._copied.synchronize()                         # 只保护主机缓冲复用
self._host.copy_(torch.tensor(rows, dtype=torch.long))
self._in.copy_(self._host, non_blocking=True)
self._copied.record()
if self._graph is not None:
    self._graph.replay()                           # 整步重放，不再回主机
else:
    self._step_dev()
self.t = [t + 1 for t in self.t]
return self._logits.clone()
```

#### 设计与实践（组件：单机解码器）

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 主机规划、定形缓冲、设备整步提交；槽表随读取推进永久释放 |
| 必须保持的不变量 | 每行 `t` 独立；`plan` 与设备更新顺序一致；`visible` 读取发生在 `end` 释放之前 |
| 防住的具体故障 | 主机与设备簿记漂移；CUDA Graph 冻结 Python 簿记；每步 D2H 同步拖慢解码 |
| 可迁移实践 | 适用条件：状态转移只依赖离散词元且步内形状可固定。代价：需要槽容量上界与哑槽/哑缓冲。简单替代：每步从主机重建槽状态或关闭图。最小契约：`plan` 产出新/旧/死亡槽，设备按同序更新。边界测试：图重放与逐算子路径 logits 对拍，逐步可见集合与稠密参考一致 |
| 验证案例 | `tests/test_decode_gpu.py` 比较逐步 logits 与并行前向、校验可见槽集合、比较 CUDA Graph 与逐算子路径，并测试 `replace_rows` 的行替换 |

#### 组件：vLLM 适配

| 批次类型 | 走的路径 | KV 写入 | 注意力 | 限制 |
| --- | --- | --- | --- | --- |
| 含 prefill 的批 | 原始 vLLM 注意力 + 池写入 | 按页写入新 K/V | 原始 FlashAttention | 簿记仍需回放每个 token |
| 混合批 | `_dec_batch` + 原始 prefill | 两轮搬移后写新槽 | 纯 decode 行走 varlen | 需要 `DecBatch` 工作表 |
| 纯单 token 批 | `_static_path` | 图外搬移，图内写入 | 一次 varlen FlashAttention | 需要静态池、`PIECEWISE` 或 eager 图档 |

```mermaid
flowchart TD
    accTitle: 请求簿记如何淘汰旧位置并保持槽连续
    T[/新词元/]:::entry --> A[admit 入连续槽]:::core
    A --> O{旧位置在窗内}:::core
    O -->|是| P[记 pending]:::warn
    O -->|否| C[记 carry 下步移除]:::warn
    A --> E{窗口已过期}:::core
    E -->|是| R[末槽搬入空位]:::core
    R --> S[(连续槽区间)]:::store
```

`Book` 为每个请求持有一页紧凑槽，`slot_pos` 始终保持 `[0..nlive)` 连续。`admit` 先把新词元放到末尾，再处理同类型旧位置：已经出窗的进入 `carry`，下一步开头移除；仍在窗内的进入 `pending`，等距离超过 W 时再移除。移除采用 swap-remove，把末槽搬进空位，保证 decode 侧读的是连续前缀。

它与单机 `Frontier` 的可见集合相同，释放时机差一步：`Frontier.end` 在距离 W 的查询读完后释放，`Book.admit` 在下次入槽时移除距离 W+1 的旧位置。二者对查询可见集合等价，`tests/test_serve_book.py` 用 `dense_reference` 校验。

```python
# pte/serve/vllm.py：Book.admit（节选，注释为讲解补充）
def admit(self, pos, tok):
    assert pos == len(self.tok), f"回放错位 pos={pos} len={len(self.tok)}"
    if len(self.slot_pos) >= self.cfg.cap:
        raise RuntimeError(f"PTE_CAP={self.cfg.cap} 不够(存活位置超上限),调大 PTE_CAP")
    for c in self.carry:                           # 上一步已读完，本步移除
        self._evict(c)
    self.carry = []
    self.tok.append(tok)
    self.slot_pos.append(pos)
    self.alive[pos] = len(self.slot_pos) - 1
    old = self.latest.get(tok)
    self.latest[tok] = pos
    if old is not None and old not in self.sink_pos:
        if old <= pos - self.cfg.W - 1:
            self.carry.append(old)                 # 已出窗但本步仍是最新，下一步移除
        else:
            self.pending[old] = old                # 窗内，等出窗再移除
    expire = pos - self.cfg.W - 1
    if expire in self.pending:
        self._evict(self.pending.pop(expire))
```

```mermaid
flowchart TD
    accTitle: 纯解码批如何绕过 stock 注意力
    A([纯解码批]):::entry --> B[图外批量搬移]:::core
    B --> C[静态写入新 K V]:::core
    C --> D[[一次变长注意力]]:::async
    D --> E([输出直写]):::ok
    P[(紧凑 KV 池)]:::store --> C
    P --> D
```

`_static_path` 是纯解码批的快速路径：图外已经完成 swap-remove 搬移，图内只做一次 `index_copy_` 写入新 K/V，再用 `seqused_k` 与 `block_table` 调一次 `flash_attn_varlen_func`，输出直接写回 `output`。捕获期默认缓冲指向 scratch 页，形状只依赖批大小与 `CAP`，因此可以进 FULL CUDA Graph。

需要注意，vLLM 这一侧并不是 PTE 自己的 decode kernel，而是复用 FlashAttention 的 paged/varlen 路径；两者共享的只有可见性规则与簿记。这样的好处是能接上 vLLM 的调度与连续批处理，代价是强依赖 vLLM 内部接口。

```python
# pte/serve/vllm.py：_static_path（节选，注释为讲解补充）
def _static_path(impl, ln, query, key, value, output):
    sb = _SB
    K, V = _VIEWS[ln]
    S1, CAP, H, D = K.shape
    B = query.shape[0]
    # 图内只做写入：搬移已在图外完成，索引内容由固定缓冲提供
    K.view(S1 * CAP, H, D).index_copy_(0, sb.d_wf[:B], key)
    V.view(S1 * CAP, H, D).index_copy_(0, sb.d_wf[:B], value)
    _FA(query, K, V, max_seqlen_q=1, cu_seqlens_q=sb.d_cu[:B + 1],
        max_seqlen_k=CAP, seqused_k=sb.d_seq[:B], block_table=sb.d_bt[:B],
        softmax_scale=impl.scale, causal=False, fa_version=2, out=output)
```

#### 设计与实践（组件：vLLM 适配）

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 每请求一页、槽位保持连续；图外搬移，图内写入与一次 varlen 注意力 |
| 必须保持的不变量 | `slot_pos` 等于当前可读集合；`len(tok)` 与调度器已计算位置一致；`nlive` 不超过 `cap` |
| 防住的具体故障 | 静默回退到 stock 注意力；prefix caching 跳 token 使簿记错位；FULL 图把 Python 簿记冻结在捕获期 |
| 可迁移实践 | 适用条件：能改调度器并接受私有接口适配。代价：与 vLLM 版本强耦合，需要维护两代 runner 的钩子。简单替代：使用单机 `Decoder` 或独立服务。最小契约：`Book` 按 token 回放、`Step/DecBatch` 描述搬移与写入、准备阶段校验位置。边界测试：随机序列的页内槽集合必须等于 `dense_reference` |
| 验证案例 | `tests/test_serve_book.py` 用 40 组随机词元序列校验 `Book`；`_on_prepare` 在位置不连续时直接抛错，避免静默读错槽 |

#### 设计与实践（子系统：解码与服务）

| 项目 | 结论 |
| --- | --- |
| 组件分工 | `Decoder` 提供单机可重放路径，vLLM 适配把同一规则映射到紧凑页池与 FlashAttention |
| 共同保证 | 读后释放、按 token 回放、槽集合与定义一致 |
| 设计理念 | 内核与运行时解耦，但把簿记留在能同步看到 token 的边界上 |
| 可迁移实践 | 条件：decode 状态可由 token 序列重放。代价：需要与调度器协作，禁止会跳 token 的优化。简化：每步重建全部状态。最小契约：簿记只依赖 token 顺序，准备阶段校验连续性。边界测试：逐步槽集合与 `dense_reference` 相等，图重放与 eager 输出一致 |
| 边界测试 | `tests/test_decode_gpu.py`、`tests/test_serve_book.py`；服务侧还应观察 `pte.dbg` 的请求位置输出 |

## 核心运行链路

这一节沿用系统全景中的名称，从真实入口追到结果可见。训练链路解释「索引怎样被消费」，解码链路解释「槽表怎样提交」，服务链路解释「批处理在哪里失败」。

### 训练前向链路

```mermaid
sequenceDiagram
    accTitle: 训练前向如何共享一次可见性索引
    participant M as PTEModel
    participant V as visibility
    participant I as Index
    participant L as Layer
    participant K as 注意力核
    M->>V: expiry 计算截止
    V-->>M: 截止 e
    M->>I: 构建块索引
    I-->>M: IDX NE CNT KIDX
    loop 每一层
        M->>L: 传入共享索引
        L->>K: q k v 与索引
        K-->>L: o 与 lse
        L-->>M: 更新隐状态
    end
    M->>M: 返回 logits 或隐状态
```

训练链路里，规则只执行一次，`Index` 也只构建一次；每个 `Layer` 拿到的是同一个可见性对象，因此前向、dq 与 dkdv 看到的是同一套区间。Python 只按顺序 launch，核之间靠同一条 CUDA stream 保序，主机通常不等待完成；唯一可能的主机同步是 `build_index` 在 `maxv` 省略时求 `cnt.max()`。没有跨进程交接，失败主要是设备端断言或张量形状不符。

```python
# pte/model.py：layer_indices 的共享与逐层规则（节选，注释为讲解补充）
def layer_indices(self, ids, doc_ids=None, n_types=None):
    if self.cfg.layer_rules is None:
        return [self.visibility_index(ids, doc_ids, n_types)] * self.cfg.n_layers
    built = {}
    for rule in set(self.cfg.layer_rules):
        if rule == "full":
            built[rule] = None                    # 全注意力层直接走 SDPA
            continue
        e = expiry(ids, self.cfg.window, sink=self.cfg.sink,
                   win_only=(rule == "swa"), seal=self.cfg.seal,
                   doc_ids=doc_ids if self.cfg.doc_isolate else None)
        maxv = None if n_types is None or rule == "swa" else n_types + self.cfg.window + kernel.BM + self.cfg.sink
        built[rule] = kernel.Index(e + 1, maxv, cuda=(self.cfg.head_dim == 128))
    return [built[r] for r in self.cfg.layer_rules]
```

### 单机解码链路

```mermaid
sequenceDiagram
    accTitle: 单机解码一步如何规划并提交槽表
    participant D as Decoder
    participant F as Frontier
    participant B as 定形缓冲
    participant K as 解码核
    participant S as KV槽表
    D->>F: plan 本步位置
    F->>F: 只读词元规划
    F-->>D: new old dead
    D->>B: 写入六列并异步拷贝
    alt 已捕获图
        D->>K: graph.replay
    else 逐算子
        D->>K: _step_dev
    end
    K->>S: 写入 new 槽
    K->>S: 读取可见槽
    K->>S: 释放 old 与 dead
    K-->>D: logits
    D->>D: t 加一
```

增量步的关键顺序是「先写新槽、再读取、最后撤销旧槽与释放死槽」。`Frontier.plan` 在主机上完成纯逻辑规划，`Decoder.step` 把六列信息异步拷到设备，再重放图或走逐算子路径；设备端 `_step_dev` 完全按 `plan` 的顺序更新 `pos/latest`。因此旧位置在它被替代的那一步仍可读，读完才释放，且释放后的槽不会恢复。

同步点是 `_copied.synchronize()`，它只保护主机缓冲复用，不等待本步 logits 回主机；返回的 `_logits.clone()` 仍是设备张量。源码没有事务回滚，若 `plan` 的断言或设备核失败，正确做法是重建 `Decoder`，材料未说明自动恢复路径。

```python
# pte/decode.py：_seed 的预填充与逐层装填（节选，注释为讲解补充）
# 外层分批循环已给出 sub 与 wsub
P = len(sub); lens = [len(r) for r in sub]; Lp = max(lens)
ids = torch.tensor([r + [r[-1]] * (Lp - len(r)) for r in sub], device=self.dev)
n_types = max(int(torch.unique(ids[i, :lens[i]]).numel()) for i in range(P))
pairs = self.fr.seed(sub, wsub)                    # 先按词元初始化槽表
sel = [(i, b, torch.tensor([s for s, _ in pairs[i]], device=self.dev),
        torch.tensor([p for _, p in pairs[i]], device=self.dev))
       for i, b in enumerate(wsub) if pairs[i]]

def fill(l, k, v):                                 # 逐层装填，不累积全层 K/V
    if self.full[l]:                               # 全注意力层按位置整段装入
        for i, b in enumerate(wsub):
            self.K[l][b, :lens[i]] = k[i, :lens[i]].to(self.K[l].dtype)
            self.V[l][b, :lens[i]] = v[i, :lens[i]].to(self.V[l].dtype)
        return
    for i, b, ss, ps in sel:
        self.K[l][b, ss] = k[i, ps].to(self.K[l].dtype)
        self.V[l][b, ss] = v[i, ps].to(self.V[l].dtype)

hidden, _ = self.m(ids, n_types=n_types, return_kv=True, hidden_only=True, kv_hook=fill)
for i, b in enumerate(wsub):
    self.t[b] = lens[i]
```

### 服务批处理链路

```mermaid
sequenceDiagram
    accTitle: vLLM 批处理如何发现簿记错位
    participant S as vLLM调度器
    participant P as PTE适配
    participant B as Book
    participant C as 紧凑KV池
    participant F as FlashAttention
    S->>P: prepare_inputs
    P->>B: 取或建请求簿记
    alt 位置不连续
        P->>P: 校验回放位置
        P-->>S: 抛出簿记错位
    else 位置连续
        B->>B: admit 并生成搬移
        P->>C: 图外批量搬移
        P->>C: 写新 K 与 V
        P->>F: 一次变长注意力
        F-->>P: 输出
        P-->>S: logits
    end
```

vLLM 链路把「簿记」放在 `prepare_inputs` 钩子里，把「KV 写入与注意力」放在 `FlashAttentionImpl.forward` 钩子里。只要某个请求的已计算位置与 `Book` 回放长度不一致，`_on_prepare` 直接抛出 `RuntimeError`；源码选择 fail-fast，不尝试猜测或回放修复。

原因是 prefix caching、抢占与部分重算都会改变 token 的到达顺序，而 `Book` 的状态只依赖逐 token 回放；脚本注释明确要求关闭 prefix caching，并使用 `PIECEWISE` 图档，避免 FULL 图把 Python 簿记冻结在捕获期。

```python
# pte/serve/vllm.py：_on_prepare 的位置校验（节选，注释为讲解补充）
for i, rid in enumerate(ib.req_ids[: ib.num_reqs]):
    if rid.startswith("_"):
        continue
    n = int(ib.num_scheduled_tokens[i]); p0 = int(ncomp[i]); r0 = int(qsl[i])
    bk = REG.get(rid)
    if bk is None:
        bk = REG[rid] = Book(CFG, int(plen[i]))
    if p0 != len(bk.tok):
        raise RuntimeError(
            f"PTE 簿记错位:req={rid} p0={p0} 已回放={len(bk.tok)}"
            "(prefix caching 或抢占?两者都必须关)")
    if n == 1 and ib.num_reqs == 1:
        toks = [int(ib.input_ids[r0].item())]      # 单请求:标量同步
    else:
        if ids_cpu is None:                        # 多请求:整批一次 D2H
            ids_cpu = ib.input_ids[: ib.num_tokens].tolist()
        toks = ids_cpu[r0:r0 + n]
    _finish_step(rid, _process_req(bk, n, p0, r0, toks), n, p0, bk)
```

## 关键机制与设计取舍

### 机制：最后出现读取规则

读图目标：看清查询 i 的两个独立读取来源，以及它们如何合并成同一个集合。

```mermaid
flowchart TD
    accTitle: 查询 i 读取位置 j 的两个条件
    Q([查询 i]):::entry --> W{在局部窗口内}:::core
    W -->|是| V[读取位置 j]:::ok
    W -->|否| L{是该类型最近}:::core
    L -->|是| V
    L -->|否| X[不读取]:::danger
    V --> U[合并为读取集合]:::core
    U --> S[(各层共享集合)]:::store
```

这条规则把读取集合从「每层学出来的选择」降为「词元序列的纯函数」。好处是训练、预填充、解码与服务可以共用同一份定义，索引也能一次构建多层复用；代价是它不感知内容重要性，只能通过端到端训练让网络学会把信息搬到更稀有的词元上。README 报告的「跨层 relay」不是代码里的显式模块，而是这一共享读取集合与训练共同产生的经验解释。

```python
# pte/visibility.py：dense_reference 的独立判定（节选，注释为讲解补充）
def dense_reference(ids, W, ...):
    t = torch.arange(L, device=dev)[:, None]          # 行：查询位置
    j = torch.arange(L, device=dev)[None, :]          # 列：被读取位置
    n = next_occ(ids)
    hist = (j < t)                                    # 因果约束
    by_type = n[:, None, :] >= t[None]                # j 仍是该类型最近位置
    by_win = (t - j) <= W                             # j 仍在局部窗口内
    vis = hist & (by_win if win_only else (by_type | by_win))
    return vis | (t == j)                             # 当前位置恒可见
```

`dense_reference` 故意不复用 `expiry`，而是按定义逐字写出可见矩阵，用于测试对拍。这种「双实现」策略比只测边界值更能发现区间边界、窗口等于 0、重复词元等组合错误。

规则只依赖 token id 与窗口，不依赖 query 或内容，所以能在前向之前一次算完；代价是模型容量要被用来「适应删除」。词元种类多、重复率低的语料不会像高重复文本那样快收敛；README 只给了 Qwen3-tokenized 文本的观测，材料未说明一般上界。

### 机制：读后释放与永久删除

读图目标：看清一个槽从入槽到释放的所有权转移，以及读取和释放的先后顺序。

```mermaid
stateDiagram-v2
    accTitle: KV 槽从入槽到释放的状态
    [*] --> 空闲
    空闲 --> 最近: 新词元入槽
    最近 --> 仅窗口: 被同类型替代
    最近 --> 已释放: 出窗后被替代
    仅窗口 --> 已释放: 走出窗口
    已释放 --> 空闲: 槽复用
    空闲 --> [*]
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 | 槽未占用，`pos=-1` | 查询不可读 | 分配新槽、写 K/V |
| 最近 | 新词元入槽或仍为同类型最近 | 可读，即使已出窗 | 可被同类型新词元替代 |
| 仅窗口 | 被同类型替代但 `pos ≥ t-W` | 仅在窗口内可读 | 等待出窗，不再作为最近 |
| 已释放 | 越过 `pos+W` 或替代时已出窗 | 查询不可读 | 供下次分配复用 |

状态图只描述一个槽的生命周期，真正的约束是顺序：新槽先写入，旧位置在本步查询中仍可读，查询结束后才撤销 latest 并按窗口决定保留或释放。`Frontier.begin` 与 `end` 把这个顺序拆成两段，主机 `plan` 与设备 `_step_dev` 按同一顺序执行；这也是 CUDA Graph 能安全重放的前提。

```python
# pte/visibility.py：Frontier 的读取与释放顺序（节选，注释为讲解补充）
# begin：为新位置分配槽并标记为最新；同类型旧位置仍保留，供本步查询读取
ns = torch.tensor(new_slot, device=dev)
self.pos[rows, ns] = torch.tensor(t, device=dev)
self.latest[rows, ns] = True
# end：查询结束后，旧位置不再是最新；释放既出窗又非最新的槽
rb = [b for b, s in enumerate(old_slot) if s >= 0]
if rb:
    self.latest[torch.tensor(rb, device=dev),
                torch.tensor([old_slot[b] for b in rb], device=dev)] = False
fb = [b for b, d in enumerate(dead) for _ in d]
if fb:
    self.pos[torch.tensor(fb, device=dev),
             torch.tensor([s for d in dead for s in d], device=dev)] = -1
    self.latest[torch.tensor(fb, device=dev),
                torch.tensor([s for d in dead for s in d], device=dev)] = False
```

::warning[不要在读取前释放旧位置：同一 token 的旧位置在本步仍可能是“最近出现”，提前清掉会让查询少读一个合法历史点。]

这个机制保证了存活集合的单调性：`R(t+1) ⊆ R(t) ∪ {t+1}`，旧位置一旦释放就不会复活。它也带来一个实现约束：`plan` 与设备更新必须严格同序，任何跳过步骤、重排或提前释放都会破坏可重放性。单机与 vLLM 的簿记实现不同，但都围绕这条约束组织。

### 机制：分块稀疏核的精确掩码

读图目标：看清候选表是超集，而真正决定一条边是否参与的是逐行区间条件。

```mermaid
flowchart TD
    accTitle: 候选索引如何被逐行掩码裁剪
    T([查询块]):::entry --> I[(IDX 候选表)]:::store
    I --> L[加载 K 与 V]:::core
    L --> M{索引满足区间}:::core
    M -->|通过| S[累加 softmax]:::core
    M -->|拒绝| X[置为负无穷]:::danger
    S --> O([块输出]):::ok
    N[(NE 上界)]:::store --> M
```

候选表是超集，精确性靠核内的行级掩码保证：`idx ≤ i` 排除未来位置，`i < nx` 排除已经过期的位置，`o < cnt` 排除填充槽。`_fwd`、`_dq` 与 `_dkdv` 用同一组条件，因此前向和反向不会对同一条边给出不同结论；测试把 one-hot V 的输出当作实际读取集合，直接和 `dense_reference` 比较。

```python
# pte/kernel.py：_fwd 的逐行精确掩码（节选，注释为讲解补充）
s = tl.dot(qs, tl.trans(kt), out_dtype=tl.float32)
keep = (o[None, :] < cnt) & (idx[None, :] <= offs_m[:, None]) & (nx[None, :] > offs_m[:, None])
s = tl.where(keep, s, -float("inf"))               # 未命中区间的键不参与 softmax
m_ij = tl.maximum(m_i, tl.max(s, 1))
p = tl.where(s > -float("inf"), tl.exp2(s - m_ij[:, None]), 0.0)
alpha = tl.where(m_ij > -float("inf"), tl.exp2(m_i - m_ij), 1.0)
l_i = l_i * alpha + tl.sum(p, 1)
```

索引表宽度由调用方给上界或设备求最大值，设备端断言防止表宽小于实际候选数；但核内的 `keep` 仍然不可省略，因为候选表按查询块组织，块内不同查询的可见位置并不相同。反向的 dq 使用相同条件重算概率，dkdv 则用键块的查询区间反向筛选；三者共享 `nocc_x`，这是前后向一致性的根本保证。

::success[可验证结果：如果只想验证核有没有读错位置，可令 q 全零、V 取位置独热，输出非零坐标就是核实际读取的集合；仓库测试正是用这个办法与稠密参考逐位比较。]

设计取舍在于：候选表用更大的 `maxv` 和一次表构建换取核内无需扫描全序列；查询块越小，表内冗余越少，但并行粒度与重复加载之间要折中。源码把前向块、dq 块、dkdv 键块分别参数化，并在 CUDA 路径与 Triton 路径之间按 head_dim、衰减和分段形态选择。

### 机制：Split-Horizon 无标定外推

读图目标：看清内容通道与位置通道怎样分别打分，以及 LogN 因子加在查询侧的哪个位置。

```mermaid
flowchart TD
    accTitle: Split-Horizon 的通道拆分与块级缩放
    Q([查询 q]):::entry --> S[拆成两半]:::core
    S --> C[内容通道]:::core
    S --> P[位置通道]:::core
    P --> D[按距离衰减]:::core
    C --> A[相加得到打分]:::core
    D --> A
    A --> L([缩放并输出]):::ok
    N[(块活键数)]:::store --> L
```

Split-Horizon 把每个头的打分拆成两条通道：NoPE 半维负责跨远距离的内容匹配，固定频率的旋转半维乘上 `2^{-Δ/τ_h}` 负责局部顺序，最后在查询侧乘一个由块内活键数决定的 LogN 因子。缓存中的 K 只被读取，不因测试长度而重写，因此不需要 YaRN 那类事后缩放，也不需要知道目标长度。

这里有个细节：README 用逐查询 `n_i` 描述 LogN，而 `split_horizon.py` 从 `CNT` 取的是查询块 `cnt_mb`，整块共用一个因子。块级近似与 `Index` 的查询块组织一致，也出现在文件末尾的稠密参考里；逐查询缩放需把因子拆到行级，当前实现与测试仍按块级工作。

```python
# pte/split_horizon.py：_crope_fwd 的块级 LogN 与双通道打分（节选，注释为讲解补充）
cnt = tl.load(CNT + b * scb + mb * scnb)           # 当前查询块的活键数
logn = tl.maximum(1.0, tl.log2(tl.maximum(cnt.to(tl.float32), 2.0)) / log2_nref)
sc_mb = scale * logn
dt = tl.maximum((offs_m[:, None] - idx[None, :]).to(tl.float32), 0.0)
w = tl.exp2(-dt * inv_tau)                         # 固定频率的距离阻尼
s = tl.dot(qcs, tl.trans(kc), out_dtype=tl.float32) + w * tl.dot(qps, tl.trans(kp), out_dtype=tl.float32)
keep = (o[None, :] < cnt) & (idx[None, :] <= offs_m[:, None]) & (nx[None, :] > offs_m[:, None])
s = tl.where(keep, s, -float("inf"))
```

取舍是把位置外推从改 K 变成改查询侧缩放：键不变，缓存可跨生成长度复用；代价是训练必须见到这条打分路径，`tau` 与 `n_ref` 也按模型固定。`tau` 是非持久缓冲，不进入优化器；`n_ref` 是构造参数，论文实验默认 2048；材料未说明不同规模下的通用取值规则。

## 实践建议与设计启示

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 读取集合只依赖词元序列与窗口 | 用纯函数生成区间，训练/推理/服务共用 | 换 tokenizer 或窗口时重算区间并检查缓存增长 | 随机序列上 `expiry` 与独立参考逐位相等 |
| 旧位置永久删除且读后释放 | 主机规划、设备提交，读取先于释放 | 换成异步多 GPU 时需把顺序协议扩展为版本号或显式屏障 | 旧任务晚于新任务返回时，旧写入必须被拒绝 |
| 块内候选表可压缩 | 查询块与键块分别建表，核内保留行级精确掩码 | 换 head_dim/硬件时重选块大小并检查表宽上界 | one-hot V 恢复读取集合；前向/反向对 fp32 参考 |
| 单步形状固定、可图捕获 | 用哑槽/哑缓冲吸收缺项，主机只更新缓冲内容 | 无 CUDA Graph 的运行时退化为逐算子路径 | 图重放与 eager logits 逐位比较 |
| 位置外推不修改已缓存 K | 查询侧缩放与双通道打分 | 更换位置编码或模型规模时重训并重选 `tau` | 固定检查点下比较长度外推与近端召回 |
| 多条分支共享前缀 | 前缀 K/V 只读复用，分支只算新增位置 | 分支长度差异大时调整分段与键表宽度 | 分支前向与拼接后普通注意力梯度对拍 |

### 最小接入与部署边界

```mermaid
flowchart TD
    accTitle: 本地接入的 CPU 与 CUDA 边界
    subgraph CPU[CPU 侧]
        CLI[评测或服务入口]:::entry
        Model[PTE 或实验模型]:::core
        Dec[Decoder]:::core
    end
    subgraph GPU[CUDA 侧]
        Kernel[[注意力核]]:::async
        KV[(KV 槽表或紧凑池)]:::store
    end
    CK[(检查点与数据)]:::external
    CK --> CLI
    CLI --> Model --> Kernel
    CLI --> Dec
    Dec --> Kernel
    Dec --> KV
    Kernel --> KV
```

图里最值得先确认的是依赖边界：模型与核需要 CUDA、PyTorch 与 Triton；CPU 只负责评测入口、调度与词元簿记；检查点和数据是外部产物。`pyproject.toml` 把训练依赖与 vLLM 服务依赖拆成 extras，`probe` 时要先确认目标环境是否有可用的 CUDA 与 Triton。

README 的 Quick Start 仍写着 `Index.build(tokens, W=512)`，当前源码没有这个类方法；可运行的写法是先 `expiry` 再 `Index(nocc_x(e), ...)`。这类文档漂移会直接卡住复现，排障时应以源码入口为准。

```python
# 最小流程：先算区间，再建索引；需 CUDA 与 Triton（节选，注释为讲解补充）
import torch
from pte.visibility import expiry, nocc_x
from pte.kernel import Index

tokens = torch.randint(0, 32000, (1, 8192), device="cuda")
e = expiry(tokens, W=512)               # 位置 j 的闭合截止上界 e(j)
index = Index(nocc_x(e), cuda=False)    # 右开上界 e(j)+1；Triton 块大小
```

```bash
# 环境与入口（命令来自 README；实际路径按本机调整）
git clone https://github.com/Mr-Skeleton-Max/Ledger.git
cd Ledger
pip install -e .
# 下载检查点与 42 MB 评测数据后，验证长上下文评测
PYTHONPATH=.:experiments python experiments/eval_checkpoint.py \
  --task ruler --mode crope_logn --ckpt ledger_ruler_8k_s0.pt --lengths 8192 131072
```

```mermaid
flowchart TD
  accTitle: vLLM 钩子注入与升级风险
  N0["钩子"]
  N1["LLM"]
  N2["serve/vllm.py"]
  N3["vllm.v1.worker"]
  N4["FlashAttentionImpl"]
  N5["升级 vLLM"]
  N6["簿记测试"]
  N7["冒烟"]
  N2 -->|"读取 PTE 配置并注入"| N0
  N0 -->|"创建前注入"| N1
  N2 -->|"显式打开模式"| N1
  N0 -->|"直接引用"| N3
  N0 -->|"直接引用"| N4
  N3 -->|"版本未固定风险"| N5
  N4 -->|"版本未固定风险"| N5
  N5 -->|"先跑"| N6
  N6 -->|"再跑"| N7
```

vLLM 侧在创建 `LLM` 前注入钩子，并显式打开模式。`serve/vllm.py` 读取 `PTE_VLLM_MODE`、`PTE_W`、`PTE_CAP`、`PTE_MAXSEQ`；文件里的 `PSE` 旧称只是注释。仓库未固定 vLLM 版本，而钩子直接引用 `vllm.v1.worker.*` 与 `FlashAttentionImpl`；版本矩阵材料未说明，升级前先跑簿记测试与冒烟。

```python
# vLLM 接入示意：先设环境变量，再导入并 patch，最后创建 LLM
import os
os.environ.update(PTE_VLLM_MODE="kv", PTE_W="512", PTE_CAP="4096", PTE_MAXSEQ="16")
from pte.serve import vllm
vllm.patch()                       # 必须在 LLM 初始化前调用
from vllm import LLM
llm = LLM("...")
```

### 选型决策

```mermaid
flowchart TD
    accTitle: 是否采用 Ledger 的选型判断
    A([长上下文推理]):::entry --> B{可以重训模型}:::core
    B -->|可以| C[采用 Ledger 规则]:::ok
    B -->|不可以| D{必须精确保留}:::core
    D -->|否| E[滑窗或流式]:::warn
    D -->|是| F[推理期稀疏选择]:::warn
    C --> G[先验证间接召回]:::warn
```

如果模型不能重训，Ledger 的删除规则无法直接套用；StreamingLLM 或 H2O 这类推理期淘汰更容易接入，但长程精确召回能力不同。若必须保留全量历史且只优化读路径，Quest 这类查询感知的页选择更接近需求。只要允许重训，Ledger 的收益来自缓存增长与训练时学会绕开删除；代价是专用核、索引与训练流程。

一个低成本的前置判断是先看目标位置会不会在答案前失效：若 `e(j) < answer_pos`，答案步骤已经看不到该 KV，能否答对取决于模型是否通过训练学到了替代路径，而不是普通注意力。下面的诊断只读取规则，不需要 GPU 核。

```python
# 选型诊断：判断目标位置在答案时是否仍可读（简化示意）
from pte.visibility import expiry

ids = ...                                  # 你的真实词元序列，形状 [1, L]
e = expiry(ids, W=512)
target, answer = 120, 8000
print(bool(e[0, target] < answer))         # True 表示答案时该 KV 已不可见
```

### 排障路径

```mermaid
flowchart TD
    accTitle: 输出异常时的分层排查路径
    A([输出异常]):::entry --> B{可见槽集合一致}:::core
    B -->|否| C[检查词元回放]:::danger
    B -->|是| D{使用 CUDA Graph}:::core
    D -->|是| E[检查图内簿记]:::warn
    D -->|否| F[核对检查点模式]:::warn
    C --> G[关闭前缀缓存与抢占]:::danger
```

排障先分清「规则错」「簿记错」「图或模式错」。可见槽集合直接用 `dense_reference` 校验；图路径与逐算子路径用同一批输入比较 logits；服务侧若出现“簿记错位”或输出与单机不一致，先关闭 prefix caching 与抢占，再确认使用的是 `PIECEWISE` 或 eager 图档。`serve/vllm.py` 的 `pte.dbg` 输出可用于确认每步 `nlive`、`page` 与是否走纯 decode 路径。

```bash
# CPU 可跑的规则与簿记测试（需先安装 torch）
python tests/test_visibility.py
python tests/test_serve_book.py
# GPU 对拍：实际执行需要 CUDA、Triton 与可用检查点
python tests/test_kernel_gpu.py
python tests/test_decode_gpu.py --ckpt /path/to/model.pt
```

### 已知限制与复现边界

- 本轮核对以仓库源码、配置和测试断言为准，未在 GPU 上独立复现 README 中的性能与精度数字；这些数字来自 README 与论文，`results/` 保存原始 JSON，但材料未说明逐项复现实验环境。
- `serve/vllm.py` 是私有接口适配，依赖 `vllm.v1` 内部类，且仓库未固定 vLLM 版本；升级后可能静默走回 stock 注意力，必须看日志或 `pte.dbg` 确认。
- `Decoder` 只支持 `rope=True` 与 `decay_hl=None`，并且只看 `pte`/`full` 两种层规则；`swa` 层规则与全注意力层的 int8 K/V 不在支持范围内。
- Split-Horizon 只在实验模型与 `pte/split_horizon.py` 中实现，核心 `PTEModel` 不自动启用；把检查点从核心库搬到论文模型需要确认参数名、位置编码与 `tau` 配置。
- README 的 Quick Start 与仓库结构说明存在文档漂移：`Index.build` 不存在，索引位于 `kernel.py` 而非 `visibility.py`；以源码为准。

## 参考来源

### 相关高星 GitHub 仓库

- [Dao-AILab/flash-attention](https://github.com/Dao-AILab/flash-attention)：理解 vLLM 侧 paged/varlen 注意力与 FlashAttention-2 的接口，对照 Ledger 自有稀疏核的边界。
- [vllm-project/vllm](https://github.com/vllm-project/vllm)：理解 PagedAttention、连续批处理与 `vllm.v1` 调度器，判断 `serve/vllm.py` 的钩子插在何处。
- [mit-han-lab/streaming-llm](https://github.com/mit-han-lab/streaming-llm)：对照 Attention Sink 与滑窗淘汰的推理期方案，理解 Ledger 为什么选择可重训的永久删除。
- [mit-han-lab/Quest](https://github.com/mit-han-lab/Quest)：对照查询感知的页选择，它保留全量 KV、按查询选页，适合与 Ledger 的规则式删除比较。
- [FMInference/H2O](https://github.com/FMInference/H2O)：对照 Heavy-Hitter 淘汰策略，理解推理期启发式与训练期路由的差别。

### 相关深度文章与官方资料

- [Native Sparse Attention](https://arxiv.org/abs/2502.11089)：稀疏注意力的硬件对齐与端到端训练思路，帮助比较「块选择」与「规则删除」。
- [Efficient Streaming Language Models with Attention Sinks](https://arxiv.org/abs/2309.17453)：StreamingLLM 的注意力汇与滑窗推理，是 Ledger 训练无关对照的重要背景。
- [Quest: Query-Aware Sparsity for Efficient Long-Context LLM Inference](https://arxiv.org/abs/2406.10774)：查询感知的 KV 页选择，理解不重训路线的能力与代价。
- [H2O: Heavy-Hitter Oracle](https://arxiv.org/abs/2306.14048)：基于重击者保留的 KV 淘汰策略，对照 Ledger 如何用训练替代在线重要性估计。
- [YaRN: Efficient Context Window Extension](https://arxiv.org/abs/2309.00071)：RoPE 事后缩放的代价，理解 Split-Horizon 为什么不改写已缓存 K。
- [Triton 官方文档](https://triton-lang.org/main/index.html)：阅读 `_fwd`、`_dq`、`_dkdv` 的 block 编程与编译模型，复现稀疏核时的语言参考。
