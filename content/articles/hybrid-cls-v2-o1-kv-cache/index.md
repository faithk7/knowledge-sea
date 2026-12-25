---
slug: hybrid-cls-v2-o1-kv-cache
title: Hybrid CLS-v2：用快权重与情景区把 KV Cache 压成 O(1)
summary: 从源码拆解 Hybrid CLS-v2 的四阶段常驻寄存器：三态噪声门、在线 TTT 快权重、10% 情景区与整符号溢出边界，并给出可复现的核心实现、接入路径与迁移取舍。
topics:
- open-source
tags:
- kv-cache
- llm-inference
- fast-weights
- test-time-training
language: zh
status: published
access: free
published_at: 2026-12-25T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/symbolia-assurance/hybrid-cls-v2
  references: []
  generated_at: 2026-12-25T11:53:49.176Z
---

## 核心结论

Hybrid CLS-v2 面对的不是“如何再塞更多 token”，而是“在固定 B 字节里，哪些信息值得以什么形式留下”。它把长上下文服务拆成**冷注册表** `CLSV2Register` 与**活跃会话** `CLSV2Session`：前者只保存快权重、少量逐字锚点和溢出边界，后者把锚点 KV 物化一次后反复查询。

==O(1) 指冷注册表字节数不随上下文长度增长==，不是无损记忆。进入 `CAPACITY_EXCEEDED` 时，系统明确升级到精确 O(L) 路径，而不是继续猜测。

最值得迁移的是职责分离：**快权重**吸收分布统计，**情景区**钉住离散事实，**三态噪声门**决定什么根本不进入学习，**溢出边界**负责承认失败。它们组合成一种带显式失败边界的记忆层次，而不是单一压缩算法。

适用条件是同一长上下文的多查询会话；一次性短请求应交回标准 KV，含高熵秘密的噪声负载应先做 shadow-mode 对照。本文核对了源码与仓库回执，并在本机运行了 Rust 内核测试；Python 测试因环境未安装 PyTorch 未复跑，GPU 数字未重新测量。

## 背景

在代码代理场景中，128k token 的仓库上下文要在单张 48GB 卡上服务多个问题。问题往往只需一个符号、一个比较符或一条约束，而标准 KV 的字节数随上下文线性增长，长会话很快把显存预算吃掉。

| 压力 | 标准 KV 的行为 | Hybrid CLS-v2 的切入点 |
| --- | --- | --- |
| 长上下文 | 每个 token 保存 K/V，128k 时达到 32GB 级 | 固定 B 字节冷注册表 |
| 多问题复用 | 预填充成本高，会话之间难共享 | 一次物化会话 KV，多次查询 |
| 单字符差异 | 低意外度但语义关键 | 结构锚点或内在决策叉 |
| 容量溢出 | 通常没有显式信号 | 整符号 Bloom 与 fail-closed 升级 |

项目没有声称绕过信息论上界。文档把精确容量写成 `L* = floor(8B / H)`：超过这个容量，任何 B 字节寄存器都不能无损保存任意不可压缩绑定；因此它选择“超限就升级”，而不是“超限继续编”。

仓库提供的单卡验收回执显示，32 MiB 预算下冷注册表在 4k 到 128k 之间保持同一物理字节数：

| 上下文 L | 注册表字节 | 情景区字节 | 溢出状态 |
| ---: | ---: | ---: | --- |
| 4,096 | 28,515,492 B（27.19 MiB） | 6,292 B | `WITHIN_CAPACITY` |
| 16,384 | 28,515,492 B（27.19 MiB） | 6,292 B | `WITHIN_CAPACITY` |
| 65,536 | 28,515,492 B（27.19 MiB） | 6,292 B | `WITHIN_CAPACITY` |
| 131,072 | 28,515,492 B（27.19 MiB） | 6,292 B | `WITHIN_CAPACITY` |

```mermaid
flowchart TD
  accTitle: 为何实测占比不是 90
  N0["回执 27.19 MiB"]
  N1["32 MiB 预算"]
  N2["CLSV2Config"]
  N3["快权重预算 90"]
  N4["neocortex 预算规划"]
  N5["max_lora_rank 32"]
  N6["打包后未用空间"]
  N0 -->|"占约 85"| N1
  N2 -->|"划出 90 额度"| N3
  N3 -->|"仅为预算分配"| N0
  N4 -->|"按整型 rank 选最大可行值"| N5
  N5 -->|"打包留下空闲"| N6
  N6 -->|"拉低实际占比"| N0
```

请先记住一个数字差异：回执里的 27.19 MiB 占 32 MiB 预算约 85%，不是 90%。`CLSV2Config` 把 90% 的**预算额度**划给快权重，但 `plan_neocortex_budget` 在 `max_lora_rank=32` 内按整型 rank 选最大可行值，打包后留下了未用空间；`>=90%` 是预算分配表述，不是每次实测占比。

## 深入分析

下面按“数据先经过谁、状态归谁、失败谁接手”展开。四个阶段各自解决一个不同问题，任何一段被合并，都会把不同性质的错误混在一起。

| 阶段 | 主要组件 | 要回答的问题 | 失败边界 |
| --- | --- | --- | --- |
| 路由与显著性 | `AmbientSurprisalRouter`、`MinimalSemanticSalienceExtractor`、`SiteTableExtractor` | 哪些 token 学习、保留或丢弃 | 误把噪声当信号，或误把秘密当噪声 |
| 快权重 | `NeocortexFastWeights`、`PackedNeocortex`、`enforce_fp32_routers` | 如何把统计规律写入有界 ΔW | 更新漂移、基座生成分布被带偏 |
| 情景区 | `HippocampusEpisodicStore`、`PackedHippocampus` | 哪些逐字事实值得钉住 | 锚点被截断或丢失 |
| 溢出边界 | `WholeSymbolSpillBoundary` | 何时可以确信“记不住” | 静默假阳性，或饱和后继续返回 |

## 系统全景

假设一个 128k 代码库在首个请求时预填充，随后十个问题都围绕同一份代码。问题里有函数签名，有 `score >= 80` 这类单字符逻辑，也有埋在深处的 16 字节密钥；服务要在固定 32 MiB 预算内回答，并在超出容量时明确回退。

读图目标：看清四个阶段如何共享一次输入流，以及冷注册表、活跃会话和模型设备之间的边界。实线是数据与状态写入，虚线是对模型的依赖。

```mermaid
flowchart TD
    accTitle: 四阶段与冷热边界
    subgraph Host["宿主进程"]
        API(["引擎与路由接口"]):::entry
        S1["Stage1 路由"]:::core
        S2["Stage2 快权重"]:::core
        S3["Stage3 情景区"]:::store
        S4["Stage4 溢出边界"]:::warn
        REG[("冷注册表")]:::store
        SES["活跃会话"]:::async
    end
    MODEL["基座模型与设备"]:::external

    API --> S1
    S1 --> S2
    S1 --> S3
    S3 --> S4
    S2 --> REG
    S3 --> REG
    S4 --> REG
    REG --> SES
    S1 -.-> MODEL
    S2 -.-> MODEL
    S3 -.-> MODEL
```

四个阶段在宿主进程内编排，模型张量和会话 KV 驻留在 GPU 设备；`CLSV2Register` 是冷存储，`CLSV2Session` 是物化后的热状态。图中的 `Stage4` 不在预填充时单独跑一遍，它由 `Hippocampus.select_and_pack` 在打包时写入，并在查询时由 `spill_summary` 求值。

| 主要功能 | 子系统 | 组件 | 调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 路由与噪声判定 | 路由与显著性 | `AmbientSurprisalRouter` | `CLSV2Engine.prefill`、`update_diff` | token 流 → `RoutingProfile` | 临时对象，不进入注册表 | `router.py` 中的 `route` |
| 显著性抽取 | 路由与显著性 | `MinimalSemanticSalienceExtractor`、`SiteTableExtractor` | Router | 概率、文本 → `CandidateSpan` | 临时对象 | `semantic_salience.py`、`router.py` |
| 快权重更新 | 快权重 | `NeocortexFastWeights`、`PackedNeocortex` | Engine、Session | token 与门控 → INT8 ΔW | `PackedNeocortex` 进入注册表 | `neocortex.py` 中的 `prefill` |
| 情景区打包 | 情景区与溢出 | `HippocampusEpisodicStore`、`PackedHippocampus` | Engine | 候选区间 → 固定 token 缓冲 | `PackedHippocampus` 进入注册表 | `hippocampus.py` 中的 `select_and_pack` |
| 溢出决策 | 情景区与溢出 | `WholeSymbolSpillBoundary` | Hippocampus、查询结果 | 淘汰符号 → `SpillDecision` | `bloom` 与统计量随注册表保存 | `spill_boundary.py` 中的 `evaluate` |
| 会话物化 | 编排与注册表 | `CLSV2Engine.materialize_session`、`SessionKVCache` | Engine、ServingRouter | 注册表 → 适配器与会话 KV | `CLSV2Session` | `engine.py`、`hippocampus.py` |
| 服务路由 | 服务路由与适配 | `HybridServingRouter` | 调用方 | 上下文与查询 → 路由结果 | LRU 会话表 | `serving_router.py` 中的 `query_context` |
| 模型适配与参考内核 | 服务路由与适配 | `model_forward`、`Qwen4HybridMiniModel`、Rust crate | 各阶段 | 模型对象 → logits 或 KV | 无跨进程状态 | `model_compat.py`、`rust_fast/src/lib.rs` |

职责划分的核心理由是记忆形态不同。快权重适合吸收可平滑的统计规律，情景区适合保存必须逐字精确的少量事实；合并成一种存储，会让“平滑更新”和“逐字钉住”共享同一套预算与淘汰规则。把 Stage4 独立出来，则是为了把“容量不足”变成可查询、可上报、可回退的决策，而不是藏在淘汰逻辑里的副产品。

### 系统全景的设计与实践

| 项目 | 结论 |
| --- | --- |
| 分工与共同保证 | 路由决定输入集合，快权重负责分布，情景区负责离散事实，Stage4 负责边界；它们共同保证冷注册表字节有界且溢出可见。 |
| 设计理念与取舍 | 用显式字节预算替代隐式显存增长；代价是多一次打包与计量，收益是容量、溢出和回退都能在服务层处理。 |
| 可迁移实践 | 条件：同一长上下文被反复查询且允许少量近似；代价：预填充与物化成本；简替：完整 KV 或只保留最近窗口；契约：冷状态有硬预算、溢出有明确出口；测试：同一会话 10 次查询只物化一次，且冷状态字节不随 L 变化。 |

## 核心组件逐一拆解

下面按五个子系统展开。每个组件先说明职责边界，再给出图、关键分支和源码证据；每个组件与子系统末尾用“设计与实践”收束。本文代码片段均标注源码路径，代码内注释除特别说明外均为讲解补充。

### 编排与注册表子系统

这个子系统的职责是把阶段产出装进一个可计量、可序列化、可验证来源的注册表，并把一次物化变成多次查询。它不决定“记什么”，只决定“怎么装配、怎么验字节、怎么交给会话”。

#### `CLSV2Engine`

`CLSV2Engine` 是四阶段的总装线。`prefill` 产出一个新的冷注册表，`update_diff` 在旧注册表上做增量更新，`materialize_session` 解包权重并物化 KV，`query` 只读会话并返回查询结果和溢出决策。

```mermaid
flowchart TD
    accTitle: 引擎方法与状态流向
    T(["输入 token"]):::entry --> P["预填充"]:::core
    D["增量更新"]:::core --> R[("冷注册表")]:::store
    P --> R
    R --> M["物化会话"]:::core
    M --> S[("活跃会话")]:::async
    S --> Q["查询"]:::core
    Q --> O(["输出与溢出决策"]):::ok
```

图中的两条入口都写入冷注册表：`prefill` 从零建表，`update_diff` 保留旧表身份后覆盖为新的打包对象。`materialize_session` 把冷注册表里的适配器和 token 锚点转成热会话；`query` 不再触发路由或更新，只读会话 KV 与溢出边界。

源码入口是 `hybrid_cls_v2/engine.py` 中的 `CLSV2Engine.prefill`。以下节选保留路由、快权重、情景区和预算复核的调用顺序，中间构造注册表的代码省略；注释为讲解补充。

```python
# 节选：hybrid_cls_v2/engine.py 中的 CLSV2Engine.prefill
profile = self.router.route(
    model=model,
    token_ids=token_ids,
    source_text=source_text,
    site_table=site_table,
    collect_hidden_summary=self.config.use_hypernet_init,
    offset_mapping=offset_mapping,
)
packed_neo, neo_stats = self.neocortex.prefill(
    model=model,
    token_ids=token_ids,
    neo_gate=profile.neo_gate,
    hidden_summary=profile.chunk_hidden_summary,
)
packed_hip, hip_stats = self.hippocampus.select_and_pack(
    token_ids=token_ids,
    profile=profile,
    vocab_size=vocab_size,
)
# 预算按打包后的真实 tensor 字节复核，超界时拒绝返回注册表
if register.exact_bytes() > self.config.budget_bytes:
    raise RuntimeError(
        f"Register bytes ({register.exact_bytes()}) > budget ({self.config.budget_bytes})"
    )
```

`prefill` 在预算超限时抛错，`RoutingProfile` 的 O(L) 临时张量在返回后释放，只有打包对象进入 `CLSV2Register`。`query` 不抛异常，而是把 `SpillDecision` 放进 `CLSV2QueryResult`，由上层决定是否回退。

==注册表字节数在返回前按真实 tensor storage 复核==，配置预算不能替代这一步。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计与不变量 | 同一入口装配各阶段；返回前按 `exact_bytes` 复核 `<= B` 与 `<= 10% B`；`RoutingProfile` 不进入注册表。 |
| 防住的故障 | 超预算注册表进入服务；阶段之间重复保存 O(L) 中间量。 |
| 可迁移实践 | 条件：对象图可枚举 tensor storage。代价：一次去重遍历。简替：只校验配置预算。契约：返回前校验真实字节。测试：构造超预算注册表并断言抛错。 |

#### 核心类型：Register、Session 与包络

`CLSV2Register` 是冷状态的所有者：它组合 `PackedNeocortex` 与 `PackedHippocampus`，后者再组合 `WholeSymbolSpillBoundary`。`CLSV2Session` 则组合注册表、解包后的适配器与一次物化的 KV，`query_count` 在查询时递增。

```mermaid
classDiagram
    accTitle: 核心类型与所有权
    class CLSV2Config {
        +int budget_bytes
        +float hippocampus_max_fraction
        +str salience_mode
    }
    class CLSV2Engine {
        +prefill()
        +update_diff()
        +materialize_session()
        +query()
    }
    class CLSV2Register {
        +exact_bytes()
        +serialize()
        +deserialize()
    }
    class CLSV2Session {
        +int query_count
        +query_stats()
    }
    class PackedNeocortex {
        +Tensor q_weights
        +Tensor scales
        +unpack()
    }
    class PackedHippocampus {
        +Tensor tokens
        +int num_valid_tokens
    }
    class WholeSymbolSpillBoundary {
        +Tensor bloom
        +evaluate()
    }
    class CLSV2QueryResult {
        +Tensor logits
        +bool should_escalate_to_ol
    }
    CLSV2Engine ..> CLSV2Config
    CLSV2Engine ..> CLSV2Register
    CLSV2Engine ..> CLSV2Session
    CLSV2Engine ..> CLSV2QueryResult
    CLSV2Session *-- CLSV2Register
    CLSV2Register *-- PackedNeocortex
    CLSV2Register *-- PackedHippocampus
    PackedHippocampus *-- WholeSymbolSpillBoundary
```

图中类型对应五个模块的真实定义。组合关系表示生命周期绑定：注册表销毁，打包权重失效；会话销毁，热 KV 失效。图中省略 `SpillDecision`，它由 `WholeSymbolSpillBoundary.evaluate` 返回并嵌入 `CLSV2QueryResult`。

约束并不都由类型系统保证。`CLSV2Config.__post_init__` 在构造时检查预算下限、情景区比例不超过 0.10、Bloom 不少于 64 字节；但 `PackedNeocortex` 的字节数、注册表总字节数、HMAC 一致性都要靠运行时检查。==类型只描述形状，预算与来源必须由返回前校验守住==。

注册表序列化用 HMAC 把仓库哈希与两个 blob 绑定。以下节选展示写入与读取时的关键判断；字段省略，注释为讲解补充。

源码在 `hybrid_cls_v2/engine.py` 的 `CLSV2Register.serialize` 与 `deserialize`。

```python
# 节选：hybrid_cls_v2/engine.py 中的 CLSV2Register.serialize 与 deserialize
tag = _compute_isolation_tag(
    self.repo_id_hash, neo_blob, hip_blob, key
)
header = struct.pack(
    "<8sI32s32sIIIII",
    _SER_MAGIC, _SER_VERSION, self.repo_id_hash, tag,
    len(repo_blob), len(cfg_blob), len(meta_blob), len(neo_blob), len(hip_blob),
)
# 反序列化先验 HMAC，再验调用方期望的 repo_id
expected_tag = _compute_isolation_tag(repo_id_hash, neo_blob, hip_blob, key)
if not hmac.compare_digest(tag, expected_tag):
    raise ValueError("CLSV2Register HMAC integrity/isolation verification failed")
```

```mermaid
sequenceDiagram
  accTitle: 两端为何必须显式传密钥
  participant N0 as "调用方"
  participant N1 as "serialize"
  participant N2 as "deserialize"
  participant N3 as "CLSV2Config"
  participant N4 as "HMAC 校验"
  N0 ->> N1 : 传入自定义 key
  N1 ->> N0 : 返回带 HMAC 结果
  N0 ->> N2 : 显式传同一 key
  N2 ->> N3 : 未传 hmac_key 时
  N3 ->> N2 : 取默认密钥
  N2 ->> N4 : 校验 HMAC
  N4 ->> N2 : 校验失败
  N2 ->> N0 : 返回校验结果
```

这里有一个部署契约：`serialize` 使用传入或当前配置的 `isolation_hmac_key`，`deserialize` 未传 `hmac_key` 时会回退到 `CLSV2Config()` 的默认密钥。自定义密钥的调用方必须在两端显式传入同一个 key，否则会得到 HMAC 校验失败，而不是“自动继承序列化时的 key”。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计与不变量 | 注册表组合打包权重与情景区；会话组合注册表与热 KV；序列化绑定 `repo_id` 哈希与两个 blob 的 HMAC。 |
| 防住的故障 | 跨租户替换、序列化字节篡改、热会话共享可变缓存。 |
| 可迁移实践 | 条件：缓存要跨进程或跨请求持久化。代价：每次序列化做哈希。简替：进程内直接传对象。契约：先验 HMAC，再验 repo_id；自定义 key 两端显式传入。测试：交换两个 repo 的 blob 或改动一字节，断言反序列化拒绝。 |

#### 编排与注册表子系统的设计与实践

| 项目 | 内容 |
| --- | --- |
| 分工与共同保证 | Engine 负责阶段编排与预算校验，Register 负责冷状态与来源绑定，Session 负责热状态；共同保证冷注册表有硬上限、来源可验证、热 KV 可隔离复用。 |
| 设计理念与取舍 | 把“冷快照”和“热执行”分开，避免每次查询重新打包或重复预填充；代价是更新会话时要显式生成新注册表并重新物化。 |
| 可迁移实践 | 条件：服务需要按租户缓存上下文。代价：多一次 HMAC 与序列化。简替：只做进程内对象隔离。契约：缓存键和签名载荷必须包含租户身份与内容摘要。测试：跨租户读取同一缓存键，断言拒绝；同一租户重放，断言通过。 |

### 路由与显著性子系统

Stage1 决定三件事：哪些块是噪声，不进入学习和情景区；哪些 token 因高意外度或决策叉被标为候选；哪些结构锚点由插件强制保留。它输出临时 `RoutingProfile`，不把 O(L) 数组带进注册表。

#### `AmbientSurprisalRouter`

```mermaid
flowchart TD
  accTitle: 码率如何取小并判断噪声
  N0["AmbientSurprisal"]
  N1["输入分块"]
  N2["模型码率"]
  N3["经验码率"]
  N4["取两者较小值"]
  N5["两侧环境均值"]
  N6["噪声判断"]
  N0 -->|"先对输入分块"| N1
  N1 -->|"一次模型前向"| N2
  N1 -->|"固定块压缩率与 0 阶熵"| N3
  N2 -->|"模型码率输入"| N4
  N3 -->|"经验码率输入"| N4
  N4 -->|"取小后的码率"| N6
  N5 -->|"两侧均值判噪声"| N6
```

`AmbientSurprisalRouter` 负责三态噪声门与路由汇总。它先对输入分块做一次前向，得到模型码率；再用固定块压缩率和 0 阶熵给出经验码率；最后把两者取小，并用两侧环境均值判断噪声。

```mermaid
flowchart TD
    accTitle: 路由器的四步产出
    A(["输入 token"]):::entry --> B["分块前向"]:::core
    B --> C["有效码率"]:::core
    C --> D["环境噪声判定"]:::core
    D --> E["噪声门控"]:::core
    E --> F["候选区间"]:::core
    F --> G[/临时路由/]:::ok
```

图中的 `有效码率` 是 `min(model_bpb, emp_bpb)`：模型码率来自前向概率，经验码率来自固定块压缩。`环境噪声判定` 取两侧窗口均值中的较小值，短文档回退到全局中位数；这能避免把孤立高熵针当作持续噪声。`噪声门控` 同时决定 Stage2 是否更新，以及 Stage3 是否排除候选。

源码入口在 `hybrid_cls_v2/router.py` 的 `AmbientSurprisalRouter.route`。以下节选保留有效码率、环境均值和门控的关键行；注释为讲解补充。

```python
# 节选：hybrid_cls_v2/router.py 中的 AmbientSurprisalRouter.route
eff_ambient_input = torch.minimum(model_bpb, emp_bpb)
# 省略经验码率与环境均值的中间计算
both_or_either = torch.minimum(l_mean, r_mean)
ambient = torch.where(
    torch.isfinite(both_or_either),
    both_or_either,
    torch.full_like(eff_ambient_input, global_med),
)
is_noise = ambient > float(cfg.tau_noise_bpb)
neo_gate = torch.sigmoid(
    (float(cfg.tau_noise_bpb) - ambient) / max(float(cfg.noise_temp), 1e-3)
)
# 噪声位置直接关门，Stage2 不会在这些块上做 TTT
neo_gate = torch.where(is_noise, torch.zeros_like(neo_gate), neo_gate)
```

短尾块和 512 字节“干净代码 + UUID”块的误判，靠两处修补解决：尾块按完整 `block_size` 窗口评估，经验码率无条件取 `min(zlib_bpb, H0)`。这避免了 DEFLATE 头开销把干净尾部推过 `tau_noise_bpb`，同时保留随机字节和随机 ASCII 的高码率。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计与不变量 | `eff_bpb = min(model_bpb, emp_bpb)`；环境均值取两侧较小者；噪声处 `neo_gate=0`。 |
| 防住的故障 | 高熵噪声污染快权重；孤立密钥因单侧高熵被误删。 |
| 可迁移实践 | 条件：有压缩器或校准模型可估码率。代价：一次分块前向与 O(L) 统计。简替：固定字符白名单。契约：同一噪声掩码同时驱动权重更新与候选排除。测试：干净代码中埋 16B 随机串，断言不被 shed；随机 4KB 断言 shed 比例接近 1。 |

#### 显著性提取器

Stage1 候选有两类来源：`MinimalSemanticSalienceExtractor` 只看预测分布，`SiteTableExtractor` 与 `DocumentSalienceExtractor` 用结构规则补锚点。前者覆盖新语言和低意外度决策叉，后者提供确定性符号键。

```mermaid
flowchart TD
    accTitle: 三种显著性证据如何合并
    P(["预测分布"]):::entry --> A["超额意外度"]:::core
    P --> B["双峰多峰"]:::core
    P --> C["违约比"]:::core
    A --> D["窗口积分"]:::core
    B --> E["候选合并"]:::core
    C --> E
    D --> E
    S["结构插件"]:::external --> E
    E --> F[/候选区间/]:::ok
```

图中三条内在通道共享同一次 `topk`，不额外跑模型：`超额意外度` 找高信息密度区间，`双峰多峰` 找 `True/False`、`>=/>` 这类闭集决策，`违约比` 找“模型很确定但被单个 token 推翻”的异常。结构插件是可选的第四路；合并时保留插件符号，方便 Stage4 用查询符号做 Bloom 命中。

`hybrid_cls_v2/semantic_salience.py` 没有导入 `re` 或 `ast`，但 `router.py` 的噪声门仍用 `zlib`、`H0` 与 UUID 正则计算经验码率和局部尖峰；所谓“zero-regex”只指内在显著性提取器，不是整个 Stage1 完全没有正则。

```python
# 节选：hybrid_cls_v2/semantic_salience.py 中的 compute_distribution_salience
topv, _ = torch.topk(p, k=k, dim=-1, sorted=True)
p1 = topv[:, 0]
p2 = topv[:, 1] if k >= 2 else torch.zeros_like(p1)
m2 = (p1 + p2).clamp(min=0.0, max=1.0)
q2 = (p2 / m2.clamp(min=1e-9)).clamp(min=1e-7, max=1.0 - 1e-7)
h2 = -(q2 * torch.log2(q2) + (1.0 - q2) * torch.log2(1.0 - q2))
h2 = torch.where(p2 > 1e-6, h2, torch.zeros_like(h2))
f_bi = (m2.pow(float(cfg.bimodal_power))) * h2
excess_s = (surp_bits - float(cfg.violation_min_surprisal)).clamp(min=0.0)
raw_viol = excess_s / ent_bits.clamp(min=float(cfg.violation_entropy_floor))
```

`MinimalSemanticSalienceExtractor` 还有一个校准保护：当模型平均意外度接近均匀分布上界时，`is_calibrated` 为假，叉与违约通道被整体置零。这个保护避免未训练模型把随机 logits 当成语义信号；代价是弱模型上只能依赖意外度通道与插件。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计与不变量 | 三条内在证据加可选结构插件；内在通道零正则、零 AST；未校准模型关闭叉与违约通道。 |
| 防住的故障 | 低意外度的单字符逻辑翻转漏检；新语言或新 schema 无插件可用。 |
| 可迁移实践 | 条件：能拿到 next-token 分布。代价：`topk` 与窗口积分。简替：只做结构正则。契约：插件符号与内在 span 合并时保留高优先键。测试：构造低意外度二选一分布，断言叉分数高；均匀噪声断言叉为 0。 |

#### 路由与显著性子系统的设计与实践

| 项目 | 内容 |
| --- | --- |
| 分工与共同保证 | Router 负责噪声与临时路由，两类提取器负责候选；共同保证进入学习与情景区的是可控集合，且高熵噪声不混入。 |
| 设计理念与取舍 | 模型概率与压缩率取小，倾向于“宁可少 shed、不要误 shed”；代价是模型校准差时可能漏掉一些噪声。 |
| 可迁移实践 | 条件：有噪声与语义混合的输入流。代价：额外 O(L) 统计。简替：人工规则过滤。契约：噪声判定输出必须可审计、可复现；测试：在随机噪声中埋入孤立 16B 秘密，断言秘密保留、背景 shed。 |

### 快权重子系统

快权重子系统把分布统计压进固定预算的 ΔW。它不是重新训练基座，而是在冻结基座的前提下，用低秩适配器做有界在线更新；预算、目标选择和数值纪律由这个子系统负责。

#### `NeocortexFastWeights`

`NeocortexFastWeights` 按预算与目标层规划 rank，再用 `apply_adapters` 的 forward hook 临时注入 `B(A(x))`。Qwen4 风格模型覆盖 7 个投影，普通稠密 Transformer 退化为 4 个注意力投影。

7 个目标是 `q_proj`、`k_proj`、`v_proj`、`o_proj`、`in_proj_qkv`、`in_proj_z`、`out_proj`。

```mermaid
flowchart TD
    accTitle: 在线快权重的更新与约束
    A(["文本块"]):::entry --> B{"噪声块"}:::core
    B -->|是| X["跳过更新"]:::warn
    B -->|否| C{"重复块"}:::core
    C -->|是| X
    C -->|否| D{"损失过低"}:::core
    D -->|是| X
    D -->|否| E["反向更新"]:::core
    E --> F["范数截断"]:::core
    F --> G["INT8 打包"]:::store
```

图的三个“跳过”分支对应三种不同的保护：噪声块来自 `neo_gate`，重复块来自 8-token shingle 的新颖度，低损失块来自 NLL 阈值。它们共同避免同一批模板在长上下文里反复更新，把快权重推成“复读机”。非跳过块走一次 AdamW，更新后立刻做 Frobenius 截断，再打包成 INT8。

`neocortex.py` 在打包时把 `lora_alpha / sqrt(rank)` 吸收到 `B` 的量化尺度里，解包时返回的 `B` 已含该 scale；会话应用适配器时用 `scale=1.0`。这意味着“打包后的范数”与“运行时的范数”是同一个量，信任域不会在量化或解包时悄悄失效。

```python
# 节选：hybrid_cls_v2/neocortex.py 中的 lora_effective_fro_norm 与截断
def lora_effective_fro_norm(a_mat, b_mat, scale=1.0):
    a_f = a_mat.detach().float()
    b_f = b_mat.detach().float()
    # 用 Gram 迹计算 ||scale * (B @ A)||_F，不显式构造 d_out x d_in 的 B @ A
    ga = torch.matmul(a_f, a_f.transpose(0, 1))
    gb = torch.matmul(b_f.transpose(0, 1), b_f)
    fro_sq = float((ga * gb).sum().item())
    return abs(float(scale)) * math.sqrt(fro_sq)

for a_mat, b_mat in adapters.values():
    fn = lora_effective_fro_norm(a_mat, b_mat, scale=scale)
    if fn > max_norm:
        factor = math.sqrt(max_norm / fn)
        a_mat.mul_(factor)
        b_mat.mul_(factor)
```

`enforce_fp32_routers` 把 `gate`/`router` 权重提升到 FP32，并在 forward 外包一层禁用 autocast 的钩子。`discover_lora_targets` 只匹配 `nn.Linear`，量化层需额外适配；材料未说明对所有 4-bit 层的通用处理。

==更新必须在每个模块的 Frobenius 信任域内完成==，否则重复块会把适配器推成复读机。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计与不变量 | 冻结基座、只更新低秩适配器；7 个混合目标；FP32 路由守卫；每次更新后每个模块 `||scale B A||_F` 受硬上限约束。 |
| 防住的故障 | 无界更新把基座生成分布带偏；噪声块破坏权重；MoE 路由在低精度下漂移。 |
| 可迁移实践 | 条件：需要在线适配但不想改基座。代价：每块一次前向与反向。简替：只做一次 hypernet 初始化。契约：每个模块有独立范数上限，且打包后复核。测试：重复模板 32k，断言更新步数显著小于块数，且所有模块范数不超限。 |

#### 快权重子系统的设计与实践

| 项目 | 内容 |
| --- | --- |
| 分工与共同保证 | 预算规划负责“能放多少”，TTT 负责“怎么更新”，FP32 守卫负责“路由不漂”；共同保证快权重有界、可打包、可复现。 |
| 设计理念与取舍 | 不追求无界记忆，而是把更新关进信任域；代价是表达能力受 rank 与范数限制，换来确定性与抗漂移。 |
| 可迁移实践 | 条件：在线数据分布稳定但长尾波动大。代价：反向计算与超参。简替：只更新最后一层。契约：更新后必须做范数截断；测试：连续 15 次增量更新，断言每次更新后范数仍在上限内。 |

### 情景区与溢出子系统

情景区保存“不能被平均掉”的逐字事实，Stage4 记录“哪些事实已经放不下”。二者共享 10% 预算：token 缓冲、有效长度、Bloom 与统计量都必须装进这个上限。

#### `HippocampusEpisodicStore`

`HippocampusEpisodicStore` 从候选区间保留高分 span，预留最近窗口，再把超容量的不可约候选写入 `WholeSymbolSpillBoundary`。它不保存原文，只保存固定长度的 token ID 缓冲。

```mermaid
flowchart TD
    accTitle: 情景区如何选锚点并处理溢出
    A(["候选区间"]):::entry --> B["按分数排序"]:::core
    B --> C{"容量足够"}:::core
    C -->|是| D[("写入固定缓冲")]:::store
    C -->|否| E["淘汰候选"]:::warn
    E --> F{"不可约符号"}:::core
    F -->|是| G[("整符号布隆")]:::store
    F -->|否| H["仅更新统计"]:::warn
```

图中“不可约符号”决定谁进 Bloom：只有 `secret_assignment`、`auth_guard`、`constant`、`document_id`、`constraint_clause`、`is_critical` 或高 `excess_bits` 的候选才写入；普通样板仅增加淘汰计数。

容量不是把 10% 全用掉。默认 `max_hippocampus_tokens=1536`，每 token 4 字节时缓冲为 6,144 B，加 4 B 长度与 144 B 溢出边界，共 6,292 B；实际只占 32 MiB 的 0.0188%。

源码在 `hybrid_cls_v2/hippocampus.py` 的 `select_and_pack`。

```python
# 节选：hybrid_cls_v2/hippocampus.py 中的 select_and_pack
target_tail = max(16, min(token_cap // 3, int(round(token_cap * float(self.config.tail_fraction)))))
tail_idx = non_noise_idx[-target_tail:]
# 省略 used、kept_mask、remaining 的初始化与边界裁剪
for cand in profile.candidate_spans:
    if len(selected_spans) < max_spans and needed <= remaining:
        selected_spans.append((s_tok, e_tok))
        # 省略更新 used、kept_mask 与 remaining
    else:
        evicted_candidates.append(cand)

# 只有不可约符号进入 Stage4；普通样板不污染 Bloom
if not is_irreducible:
    continue
added = spill.add_evicted_symbol(ev.symbol, excess_bits=ev.excess_bits)
```

`merge_diff_pack` 对普通 diff 的保护是“不挤掉基础锚点”：没有关键候选时，只把能塞进剩余空间的新 token 追加进去；有关键候选时，保留基础前缀并加入关键 diff。这里也埋着本文核对到的一个边界缺口，下面在“整符号 Bloom”机制中展开。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计与不变量 | 固定 token 缓冲容量取 `min(max_hippocampus_tokens, 可用字节/宽度)`；保留高分 span 与 recency tail；溢出候选中的不可约符号写 Bloom。 |
| 防住的故障 | 逐字秘密和签名被快权重平均掉；O(L) token 缓冲悄悄增长。 |
| 可迁移实践 | 条件：需要精确保留少量离散事实。代价：候选排序与固定缓冲复制。简替：只保留最近窗口。契约：缓冲长度与溢出统计都不随输入长度增长。测试：放入超容量秘密集合，断言未保留项命中 Bloom 且查询返回 `CAPACITY_EXCEEDED`。 |

#### `WholeSymbolSpillBoundary`

`WholeSymbolSpillBoundary` 是 Stage4 的状态机：固定大小的 Bloom 位图、四个 float32 统计量、一个饱和保险位。它把“可能记不住”压缩成三种外部可见状态，查询时结合 `query_symbols` 决定是否升级。

```mermaid
flowchart TD
    accTitle: 溢出边界如何决定升级
    A(["查询与符号"]):::entry --> B{"布隆饱和"}:::core
    B -->|是| X["全局升级"]:::danger
    B -->|否| C{"命中淘汰词"}:::core
    C -->|是| X
    C -->|否| D{"丢弃位数达标"}:::core
    D -->|是| X
    D -->|否| E{"纯噪声"}:::core
    E -->|是| F["噪声丢弃"]:::warn
    E -->|否| G["容量内"]:::ok
```

图对应 `evaluate` 的判定顺序：饱和优先于一切；只要查询符号命中淘汰集合，或累计丢弃位数达到 48，就全局升级；只有当噪声比例高且没有任何淘汰符号时，才返回 `NOISE_SHED`；其余才是 `WITHIN_CAPACITY`。

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `WITHIN_CAPACITY` | 未饱和、未命中、丢弃位数低于阈值 | 可以使用 CLS 结果，仍可能有近似误差 | 正常返回；保留监控 |
| `NOISE_SHED` | 噪声占比 ≥0.80 且无淘汰符号 | 不升级；被判定为噪声的 token 不参与学习与查询 | 仅当负载确为无效噪声时接受；否则改走标准 KV |
| `CAPACITY_EXCEEDED` | 饱和、命中淘汰符号或丢弃位数达阈值 | 必须升级到精确 O(L) 路径 | 重算完整上下文，返回精确 logits |

源码在 `hybrid_cls_v2/spill_boundary.py`。Bloom 用 BLAKE2b 生成 128 位摘要，再做 Kirsch-Mitzenmacher 双哈希；插入整符号而不是 n-gram。`add_evicted_symbol` 插入后检查填充率，超过 0.50 就置饱和保险。

```python
# 节选：WholeSymbolSpillBoundary.evaluate，只展示饱和分支；其余条件见上图
if saturated:
    # 饱和时无条件全局升级，不等待具体查询符号命中
    return SpillDecision(
        status="CAPACITY_EXCEEDED",
        should_escalate_to_ol=True,
        evicted_symbol_hit=evicted_hit,
        bloom_saturated=True,
        bloom_fill_ratio=fill_ratio,
        excess_dropped_bits=dropped_bits,
        noise_shed_ratio=noise_ratio,
        evicted_symbol_count=evicted_count,
        matched_symbols=tuple(matched),
    )
# 其余分支：evicted_hit 或 dropped_bits 达阈值返回 CAPACITY_EXCEEDED；
# 纯噪声且无淘汰符号返回 NOISE_SHED；否则 WITHIN_CAPACITY。
```

::warning[`NOISE_SHED` 不会自动升级] 只要 Stage1 把某段判为持续噪声并排除在候选之外，Stage4 就没有对应的淘汰符号可命中。若业务数据把真实秘密藏在高熵噪声里，这条路径可能静默丢失；对这类负载不能只依赖噪声门，必须做 shadow-mode 对照或强制回退。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计与不变量 | 固定大小 Bloom、四个统计量与饱和保险；命中淘汰符号、丢弃位数达阈值或填充率过半都返回全局升级。 |
| 防住的故障 | n-gram Bloom 饱和导致诱饵误报；容量溢出被静默吞掉；不确定状态被当成正常结果。 |
| 可迁移实践 | 条件：可以枚举淘汰的整符号集合。代价：假阳性带来不必要回退。简替：保存精确淘汰集合。契约：任何不确定都必须有可执行升级出口。测试：40 个淘汰符号全部命中，200 个诱饵误报低于 1%，继续插入到填充率过半后断言 `CAPACITY_EXCEEDED`。 |

#### 情景区与溢出子系统的设计与实践

| 项目 | 内容 |
| --- | --- |
| 分工与共同保证 | 情景区负责“留下什么”，溢出边界负责“什么时候承认没留下”；共同保证逐字锚点有界、容量不足可被查询层看到。 |
| 设计理念与取舍 | 用极其保守的全局升级换“不静默错”；代价是假阳性也会触发完整重算，且 `NOISE_SHED` 仍是一个需要业务侧确认的信任决定。 |
| 可迁移实践 | 条件：系统允许在不确定时回退。代价：回退延迟。简替：只记录淘汰计数并在监控告警。契约：任何容量不确定都必须有可执行的升级出口。测试：40 个淘汰符号命中、200 个诱饵误报低于 1%，继续插入到填充率过半，断言全局升级。 |

### 服务路由与模型适配子系统

对外服务不能要求调用方理解四阶段。`HybridServingRouter` 负责在标准 KV 与 CLS 之间选路，并在溢出时重算；`model_compat.py` 负责把不同模型接口统一成 `(logits, kv, hidden)`；Rust crate 提供可独立测试的确定性内核参考。

#### `HybridServingRouter`

```mermaid
flowchart TD
  accTitle: 路由决策与升级重算流程
  N0["HybridServingRouter"]
  N1["decide_route"]
  N2["LRU 会话表"]
  N3["强制模式"]
  N4["长度阈值与预期查询数"]
  N5["query_context"]
  N6["CLS"]
  N7["_run_standard_kv"]
  N0 -->|"调用 decide_route"| N1
  N0 -->|"维护有界 LRU"| N2
  N1 -->|"先看强制模式"| N3
  N3 -->|"未强制则查热会话"| N2
  N3 -->|"强制模式直接决策"| N5
  N2 -->|"再看阈值与查询数"| N4
  N4 -->|"按条件返回决策"| N5
  N5 -->|"按决策执行"| N6
  N6 -->|"返回需要升级"| N5
  N5 -->|"拼接上下文查询后重算"| N7
```

`HybridServingRouter` 维护一个有界 LRU 会话表。`decide_route` 先看强制模式，再看热会话、长度阈值和预期查询数；`query_context` 按决策执行，若 CLS 返回需要升级，就调用 `_run_standard_kv` 把上下文与查询拼接后重算。

```mermaid
flowchart TD
    accTitle: 会话缓存与溢出回退
    A(["会话请求"]):::entry --> B{"命中缓存"}:::core
    B -->|是| C["复用会话"]:::core
    B -->|否| D["预填充物化"]:::core
    D --> H["写入 LRU"]:::store
    C --> E{"溢出检查"}:::core
    H --> E
    E -->|升级| F["重算标准 KV"]:::core
    E -->|通过| G["返回 logits"]:::ok
```

图中的 LRU 只缓存 `CLSV2Session`，不缓存标准 KV。升级路径会重新跑完整上下文，因此失去 O(1) 的内存优势，但换回精确结果；这正是 fail-closed 的代价。

只有传入 `session_key` 才会写入 LRU；无 key 请求直接预填充并物化，不缓存。短单次请求在 `decide_route` 阶段就被送到标准 KV，避免为一次查询支付 TTT 冷启动。

源码在 `hybrid_cls_v2/serving_router.py` 的 `query_context`。

```python
# 节选：hybrid_cls_v2/serving_router.py 中的 query_context
route = self.decide_route(
    context_tokens=ctx_len,
    expected_queries=expected_queries,
    session_key=session_key,
)
if route.backend == "standard_kv":
    return RoutedQueryOutput(
        logits=self._run_standard_kv(model, context_ids, query_ids),
        backend_used="standard_kv", route=route, escalated_from_spill=False, cls_result=None,
    )
# 省略缓存创建、会话命中与物化分支
q_res = self.engine.query(model, session, query_ids, query_symbols=query_symbols)
if q_res.should_escalate_to_ol:
    exact_logits = self._run_standard_kv(model, context_ids, query_ids)
    return RoutedQueryOutput(
        logits=exact_logits, backend_used="standard_kv", route=route,
        escalated_from_spill=True, cls_result=q_res,
    )
```

::warning[热会话命中不比对 context_ids] `get_or_create_session` 一旦命中 `session_key` 就直接返回旧会话，不会比较新传入的上下文。调用方必须让同一个 key 对应同一上下文版本；上下文变化要走 `apply_diff`，否则会继续回答旧上下文。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计与不变量 | 强制模式、热会话、长度阈值、复用次数四级选路；会话表有界 LRU；溢出或异常时回退标准 KV。 |
| 防住的故障 | 一次性短请求承担 TTT 冷启动；SPILL 后的近似答案被直接返回；缓存无限增长。 |
| 可迁移实践 | 条件：调用方知道会话键和预期查询数。代价：溢出时多算一次完整上下文。简替：全部走标准 KV。契约：同一 key 对应同一上下文版本，变更必须显式更新。测试：同 key 二次查询命中缓存；强制 CLS 且构造溢出，断言 `escalated_from_spill=True`。 |

#### 模型适配层与 Rust 参考内核

`model_forward` 统一三种接口：带 `forward_with_kv` 的自有模型、返回对象的 HuggingFace CausalLM、只接受 `input_ids` 的纯模型。`quantize_kv_cache` 只量化列表/元组 KV，HF `Cache` 对象则保留深拷贝。

```mermaid
flowchart TD
    accTitle: 模型适配层如何统一前向
    A(["模型对象"]):::entry --> B{"自有接口"}:::core
    B -->|有| C["自有前向接口"]:::ok
    B -->|无| D["HF 前向"]:::core
    D --> E{"返回对象"}:::core
    E -->|对象| F["读取 logits 缓存"]:::ok
    E -->|元组| G["解包元组"]:::warn
    D -->|异常| H["纯模型回退"]:::warn
```

图中的分派顺序让自有 `forward_with_kv`、HuggingFace 路径与纯模型回退依次生效。同一套 Engine 因此能跑 CPU 小模型、HF 大模型和自定义包装；代价是异常类型必须明确，否则可能静默退化为无 KV 路径。

源码在 `hybrid_cls_v2/model_compat.py` 的 `model_forward`。

```python
# 节选：hybrid_cls_v2/model_compat.py 中的 model_forward
if hasattr(model, "forward_with_kv"):
    out = model.forward_with_kv(input_ids, past_kv=past_kv, pos_offset=pos_offset)
    return out[0], out[1], None
try:
    kwargs = {"input_ids": input_ids, "use_cache": bool(use_cache)}
    if past_kv is not None:
        kwargs["past_key_values"] = past_kv
    out = model(**kwargs)
    return out.logits, getattr(out, "past_key_values", None), None
except TypeError:
    out = model(input_ids)
    return out[0], (out[1] if len(out) > 1 else None), None
```

Rust crate 是零依赖、`#![forbid(unsafe_code)]` 的独立参考实现，含 Bloom、滑窗积分与环境噪声门。Python 主路径没有调用它；它用于对照测试和跨语言复刻。以下节选展示滑窗积分。

```rust
// 节选：hybrid_cls_v2/rust_fast/src/lib.rs 中的 window_integral_excess
let mut csum = vec![0.0f32; n + 1];
for i in 0..n {
    let v = if is_noise[i] { 0.0 } else { spike_bits[i].max(0.0) };
    csum[i + 1] = csum[i] + v;
}
let mut out = vec![0.0f32; n];
let half = w / 2;
for i in 0..=(n - w) {
    out[i + half] = csum[i + w] - csum[i];
}
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计与不变量 | 统一前向分派；列表/元组 KV 可量化，HF Cache 对象保留深拷贝；Rust 内核独立于 Python 运行时。 |
| 防住的故障 | 模型接口差异散落到业务层；查询共享可变 HF 缓存；参考实现与主实现漂移后无法对照。 |
| 可迁移实践 | 条件：多种模型包装共存。代价：返回结构适配与缓存克隆。简替：只支持一种模型接口。契约：每次查询拿隔离的 KV 视图。测试：可变 HF 缓存连续查询两次，断言第一次的缓存未被第二次修改；Rust 测试 3 项通过。 |

#### 服务路由与模型适配子系统的设计与实践

| 项目 | 内容 |
| --- | --- |
| 分工与共同保证 | ServingRouter 决定何时用 CLS、何时回退，适配层决定如何调用模型，Rust 内核提供独立参考；共同保证对外结果可回退、模型差异不泄漏到业务层。 |
| 设计理念与取舍 | 把“近似加速”作为可撤回的优化，而不是默认正确路径；代价是一次完整重算和接口适配成本。 |
| 可迁移实践 | 条件：线上同时存在长短请求和多模型包装。代价：路由与回退逻辑。简替：固定标准 KV。契约：升级必须保留原始请求以便重算；测试：模拟溢出与模型 `TypeError`，断言都落到标准 KV 且结果可复现。 |

## 核心运行链路

下面用同一条“128k 代码库 + 10 次查询”的用例，追踪冷启动、物化、查询、增量更新和溢出恢复。图中的调用与返回都对应源码入口，不把推断画成事实。

### 冷启动预填充

```mermaid
sequenceDiagram
  accTitle: 冷启动预填充的阶段顺序
  participant N0 as "ServingRouter"
  participant N1 as "Engine.prefill"
  participant N2 as "Router"
  participant N3 as "Neocortex"
  participant N4 as "Hippocampus"
  participant N5 as "注册表"
  N0 ->> N1 : query_context 进入
  N1 ->> N2 : 分块前向取概率
  N2 ->> N3 : 提交噪声门更新
  N3 ->> N2 : 返回更新结果
  N2 ->> N4 : 请求选锚点打包
  N4 ->> N2 : 返回锚点与打包
  N2 ->> N1 : 全部阶段完成
  N1 ->> N5 : 构造注册表
```

首个请求从 `ServingRouter.query_context` 进入 `Engine.prefill`。Router 先分块前向拿概率，再把噪声门交给 Neocortex 做在线更新，最后让 Hippocampus 选锚点并打包；所有阶段完成后才构造注册表。

```mermaid
sequenceDiagram
    accTitle: 冷启动预填充的调用顺序
    participant U as 调用方
    participant E as 引擎
    participant R as 阶段一路由
    participant N as 阶段二快权重
    participant H as 阶段三情景区
    participant M as 基座模型
    U->>E: 提交 token 流
    E->>R: 分块路由
    R->>M: 前向取概率
    M-->>R: logits 与隐藏状态
    R-->>E: 噪声门与候选
    E->>N: 门控在线更新
    N->>M: 分块前向
    M-->>N: logits
    N->>N: 反向与更新
    N-->>E: 打包快权重
    E->>H: 选择锚点与溢出
    H-->>E: 打包情景区
    E-->>U: 冷注册表与字节数
```

这条链路里有两个同步等待点：Router 对每个 chunk 的前向，以及 Neocortex 对每个有效 chunk 的前向与反向。`Engine` 在拿到打包对象后做字节复核；任一预算超限都会抛错，冷注册表不会返回。

### 物化与查询

`materialize_session` 解包快权重，带着适配器对情景区 token 做一次前向，然后把 KV 量化或深拷贝进 `SessionKVCache`。之后每次 `query` 只取出查询 KV、应用适配器、跑查询前向。

```mermaid
sequenceDiagram
    accTitle: 热会话物化与查询
    participant U as 调用方
    participant E as 引擎
    participant S as 会话
    participant K as 会话 KV
    participant M as 基座模型
    U->>E: 物化注册表
    E->>M: 带适配器前向
    M-->>E: 情景区 KV
    E->>K: 量化并保存
    E-->>U: 活跃会话
    U->>E: 发起查询
    E->>K: 取出查询 KV
    E->>M: 前向查询
    M-->>E: logits
    E-->>U: 结果与溢出决策
```

==查询不重放原始 token，只复用一次物化的 KV==。`CLSV2Session.hippocampus_prefill_calls` 在物化后保持为 1，后续查询只增加 `query_count`，因此查询延迟不随 L 增长。

物化入口是 `hybrid_cls_v2/engine.py` 的 `materialize_session`。以下节选保留解包、应用适配器和一次性物化三步，注释为讲解补充；字段省略。

```python
# 节选：hybrid_cls_v2/engine.py 中的 CLSV2Engine.materialize_session
adapter_dtype = torch.bfloat16 if device.type == "cuda" else torch.float32
adapters = register.neocortex.unpack(device=device, dtype=adapter_dtype)
# 只在这里对固定长度的情景区 token 跑一次前向
with self.neocortex.apply_adapters(model, adapters, scale=1.0):
    session_kv = self.hippocampus.materialize_session_kv(
        model=model,
        packed=register.hippocampus,
        device=device,
    )
```

### 生命周期状态机

把注册表与会话放在一起看，可以得到下面六个可观察状态。它不是源码里的显式枚举，而是由 `prefill`、`materialize_session`、`update_diff`、`query` 与 `ServingRouter` 的调用组合出来的生命周期。

```mermaid
stateDiagram-v2
    accTitle: 注册表与会话的生命周期
    state "冷注册表" as Cold
    state "物化中" as Materializing
    state "活跃会话" as Active
    state "更新中" as Updating
    state "已升级标准KV" as Escalated
    state "已淘汰" as Evicted
    [*] --> Cold: 预填充
    Cold --> Materializing: 物化
    Materializing --> Active: KV 就绪
    Active --> Updating: 增量更新
    Updating --> Cold: 新注册表
    Active --> Escalated: 触发溢出
    Active --> Evicted: LRU 淘汰
    Escalated --> [*]
    Evicted --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 冷注册表 | `prefill` 或 `update_diff` 完成 | 字节有界、带 HMAC；尚未物化热 KV | 序列化、保存、物化 |
| 物化中 | `materialize_session` 开始 | 解包适配器并跑一次情景区前向 | 等待完成；失败则丢弃会话 |
| 活跃会话 | 物化完成 | 可多次查询，查询不重放原始 token | `query`、`apply_diff` |
| 更新中 | `update_diff` 或 `apply_diff` | 只路由 diff，暖启动快权重，合并情景区 | 生成新注册表并重新物化 |
| 已升级标准KV | 查询返回 `CAPACITY_EXCEEDED` | CLS 结果不可信，改用完整上下文 | 返回精确结果；记录升级 |
| 已淘汰 | LRU 超过 `max_cached_sessions` | 会话从缓存移除 | 下次同 key 请求重新冷启动 |

### 增量更新

```mermaid
flowchart TD
  accTitle: 增量更新如何路由并合并差异
  N0["update_diff"]
  N1["旧注册表"]
  N2["HMAC 校验"]
  N3["diff 片段"]
  N4["快权重"]
  N5["旧打包对象"]
  N6["情景区"]
  N7["旧 token 缓冲"]
  N0 -->|"读取旧注册表"| N1
  N1 -->|"计算并校验 HMAC"| N2
  N2 -->|"校验通过"| N0
  N0 -->|"仅路由 diff 片段"| N3
  N3 -->|"更新快权重"| N4
  N3 -->|"更新情景区"| N6
  N5 -->|"以旧打包对象暖启动"| N4
  N7 -->|"以旧 token 缓冲合并"| N6
```

`update_diff` 先校验旧注册表的 HMAC，再只路由 diff 片段；快权重以旧打包对象暖启动，情景区以旧 token 缓冲为基合并。正常差异只花 O(|diff|) 的计算，输出字节数保持不变。

```mermaid
sequenceDiagram
    accTitle: 增量更新的职责分界
    participant U as 调用方
    participant E as 引擎
    participant R as 阶段一路由
    participant N as 阶段二快权重
    participant H as 阶段三情景区
    participant M as 基座模型
    U->>E: 提交 diff
    E->>E: 校验 HMAC
    E->>R: 仅路由 diff
    R->>M: 前向 diff
    M-->>R: 概率
    R-->>E: diff 门控
    E->>N: 暖启动更新
    N-->>E: 新快权重
    E->>H: 合并锚点与溢出
    H-->>E: 新情景区
    E-->>U: 新注册表
```

暖启动时，`NeocortexFastWeights` 对旧适配器做 `retention_decay` 衰减，再把 diff 上的 TTT 更新叠加进去；最后仍做一次打包前范数截断。纯噪声 diff 会在门控处被整段跳过，旧快权重与旧情景区保持逐位不变。

更新入口是 `hybrid_cls_v2/engine.py` 的 `update_diff`。它先验旧注册表来源，再只路由 diff，并把旧快权重作为暖启动输入；注释为讲解补充，字段省略。

```python
# 节选：hybrid_cls_v2/engine.py 中的 CLSV2Engine.update_diff
if not base_register.verify_isolation(
    base_register.repo_id, hmac_key=self.config.isolation_hmac_key
):
    raise ValueError("base_register failed HMAC-SHA256 isolation check before update_diff()")
diff_profile = self.router.route(
    model=model,
    token_ids=diff_token_ids,
    source_text=diff_text,
    # site_table 等其余参数省略
)
packed_neo, neo_stats = self.neocortex.prefill(
    model=model,
    token_ids=diff_token_ids,
    neo_gate=diff_profile.neo_gate,
    hidden_summary=None,
    base_packed=base_register.neocortex,
    retention_decay=retention_decay,
)
```

### 溢出与恢复

当 `SpillDecision.should_escalate_to_ol` 为真，`HybridServingRouter` 不返回 CLS 的 logits，而是把 `context_ids` 与 `query_ids` 拼接后走标准 KV。调用方只看到 `backend_used` 变化与升级标记。

```mermaid
sequenceDiagram
    accTitle: 溢出后的失败恢复
    participant U as 调用方
    participant R as 服务路由器
    participant E as 引擎
    participant K as 标准 KV
    U->>R: 提交查询
    R->>E: 调用会话查询
    E-->>R: 返回容量超限决策
    R->>K: 拼接上下文重算
    K-->>R: 返回精确 logits
    R-->>U: 标记已升级与结果
```

直接调用 `CLSV2Engine.query` 的代码没有这层保护。它必须自己检查 `result.should_escalate_to_ol`，或者在外层包一个类似 `HybridServingRouter` 的回退器；否则会把近似结果当成最终答案。这是接口分层的一个明确责任边界。

## 关键机制与设计取舍

前面按组件拆开了实现，这里抽出四项决定行为边界的机制：噪声如何被可信地丢弃、快权重如何不漂移、容量溢出如何显式暴露、会话 KV 如何只物化一次。每项都给出可复刻的核心逻辑与取舍。

### 机制：三态噪声门与可信遗忘

读图目标：看清为什么“高熵”不等于“噪声”，以及孤立秘密与持续噪声如何走不同分支。

```mermaid
flowchart TD
    accTitle: 三态噪声门如何避免误删孤立秘密
    A(["连续字节流"]):::entry --> C["模型与压缩码率"]:::core
    C --> D["取较小值"]:::core
    D --> E["两侧环境码率"]:::core
    E --> F{"高于阈值"}:::core
    F -->|持续噪声| G["整段丢弃"]:::danger
    F -->|孤立尖峰| H["保留候选"]:::ok
    F -->|普通文本| H
```

门控的第一层是信息率估计。模型码率来自 `-log P`，经验码率来自固定块压缩；两者取较小值，避免未校准模型把干净文本判成高熵。第二层是环境判断：只有左右两侧环境都高，才判为持续噪声；孤立的高熵针至少有一侧是低熵，因而被保留。

第三层是结构噪声补丁。超长单行压缩 JS 与连续哈希行会直接抬高环境码率，但孤立的 `SECRET = "..."` 行不会被结构规则误伤。这个设计把“绝对熵阈值”换成“相对于环境的异常”，代价是需要额外的前向与压缩统计。

源码在 `hybrid_cls_v2/router.py` 的 `_compute_empirical_bpb`。

```python
# 节选：hybrid_cls_v2/router.py 中的 _compute_empirical_bpb
if c_len < block_size and raw_len >= block_size:
    # 尾块回看完整窗口，保留 LZ77 字典历史
    chunk = raw[raw_len - block_size : raw_len]
    c_len = len(chunk)
comp_len = max(1, len(zlib.compress(chunk, level=1)) - 11)
bpb = 8.0 * float(comp_len) / float(c_len)
# 0 阶熵是任何压缩器都无法超过的上界，消除 deflate 头开销
bpb = min(bpb, _shannon_h0_bytes(chunk))
blk_rates[bi] = min(8.0, max(0.2, bpb))
```

这项机制的收益是让快权重只在有结构的文本上更新，避免随机噪声把权重推向无意义方向。风险在 `NOISE_SHED` 分支：如果真实秘密被高熵噪声包围，Stage1 会把它当噪声丢弃，Stage4 也不会升级。对安全审计类负载，应当把“噪声占比高”视为需要人工确认的信号，而不是无条件信任。

### 机制：在线 TTT 的信任域与习惯化

读图目标：看清一次 TTT 更新在什么条件下被跳过、更新后又如何被拉回范数上限。

```mermaid
flowchart TD
    accTitle: 在线 TTT 的更新约束
    A(["有效文本块"]):::entry --> B["归一学习率"]:::core
    B --> C{"新颖且非低损"}:::core
    C -->|否| X["跳过更新"]:::warn
    C -->|是| E["AdamW 更新"]:::core
    E --> F["Gram 迹截断"]:::core
    F -->|超限| G["缩放 A 与 B"]:::warn
    F -->|未超| H["继续打包"]:::ok
```

学习率先按有效块数归一：`eff_lr = base_lr * min(1, 4 / n_active_chunks)`。随后三个门依次过滤：噪声块直接跳过；重复块由 8-token shingle 新颖度跳过；平均损失低于 0.35 nats 的块也跳过。这样块数增加时，总可塑性不会线性增长。

更新后用 Gram 迹计算 `||scale · B A||_F`，不需要显式构造 `B @ A`。若超过 0.15，就对 A、B 同乘 `sqrt(max_norm / fn)`，保持两者的量化尺度平衡。这个截断在每次 TTT 步后执行，并在打包前再执行一次，以覆盖 `update_diff` 和 INT8 舍入带来的回弹。

源码在 `hybrid_cls_v2/neocortex.py` 的 `NeocortexFastWeights.prefill`。

```python
# 节选：hybrid_cls_v2/neocortex.py 中的 prefill 循环
eff_lr = base_lr * min(1.0, ref_chunks / max(1.0, float(n_active_chunks)))
# 省略 chunk 切分与样本准备
for active_chunk_idx, chunk in enumerate(chunks):
    novelty_ratio = _chunk_shingle_novelty(chunk[0].detach().cpu().tolist(), seen_shingles)
    if active_chunk_idx > 0 and novelty_ratio < hab_min_novelty:
        chunks_habituated += 1
        continue
    # 省略 chunk_nll 计算
    if chunk_nll < hab_skip_nll:
        chunks_habituated += 1
        break
# 省略 AdamW 步
c_cnt, _ = clamp_adapters_trust_region(
    adapters, scale=scale, max_norm=trust_region_max_norm
)
```

信任域限制单次会话能写入的信息量，习惯化限制重复内容的无效更新。代价是需要大量重复模式或更强适配时表达力受限；更简单的替代是固定学习率加梯度裁剪，但它挡不住多步累积。

### 机制：整符号 Bloom 与 fail-closed 升级

读图目标：看清 Bloom 从“淘汰符号”到“全局升级”的完整判定，以及为什么诱饵误报只会导致多算一次。

```mermaid
flowchart TD
    accTitle: 整符号 Bloom 如何把未知变成升级
    A(["淘汰符号"]):::entry --> B["规范化"]:::core
    B --> C["BLAKE2b 双哈希"]:::core
    C --> D[("1024 位布隆")]:::store
    D --> E{"填充率过半"}:::core
    E -->|是| F["全局升级"]:::danger
    E -->|否| G{"查询命中"}:::core
    G -->|是| F
    G -->|否| H["容量内"]:::ok
```

整符号 Bloom 的关键不是“Bloom 很快”，而是“哈希对象是完整的已淘汰符号”。重叠 n-gram 会把位图迅速填满，导致干净上下文中的未见符号也被判命中；整符号只在淘汰时插入一次，并且只在查询符号命中或全局丢弃位数达阈值时升级。

饱和保险把位图从“查询期误报”提升为“全局容量状态”：填充率超过 50% 后，即使查询没有命中任何特定符号，也直接 `CAPACITY_EXCEEDED`。这让系统在 Bloom 变得不可靠之前就停止使用它，代价是可能过早回退。

源码在 `hybrid_cls_v2/spill_boundary.py` 的 `_hash_positions` 与 `add_evicted_symbol`。

```python
# 节选：hybrid_cls_v2/spill_boundary.py 中的 _hash_positions 与 add_evicted_symbol
norm = normalize_symbol(symbol)
digest = hashlib.blake2b(norm.encode("utf-8"), digest_size=16).digest()
h1, h2 = struct.unpack("<QQ", digest)
h2 = (h2 | 1) % self.num_bits
if h2 == 0:
    h2 = 1
m = self.num_bits
positions = tuple((h1 + i * h2) % m for i in range(self.num_hashes))
# 省略已存在性检查与计数更新
if self.bloom_fill_ratio > self.saturation_threshold:
    self.stats[3] = 1.0
```

这里有一个本文核对到的边界缺口，出在 `Hippocampus.merge_diff_pack` 的关键 diff 溢出分支。该分支为给新 diff 腾空间，会截断基础 token 缓冲尾部，但源码只把 diff 侧溢出写成 `diff_overflow@n_diff`。

被截断的基础锚点没有写入 Bloom，查询时可能既查不到原文，也没有 `evicted_symbol_hit` 或 `dropped_bits` 触发升级。复刻时应在截断前把被丢弃符号写入 Bloom，或直接返回 `CAPACITY_EXCEEDED`。

### 机制：一次物化与多次查询

读图目标：看清一次物化如何把逐字锚点变成可复用的会话 KV，以及每次查询取到的是副本而不是共享可变状态。

```mermaid
sequenceDiagram
    accTitle: 一次物化与多次查询
    participant E as 引擎
    participant H as 情景区
    participant Q as 量化器
    participant S as 会话 KV
    participant M as 基座模型
    E->>H: 读取固定 token
    H->>M: 运行一次前向
    M-->>H: 原始 KV
    H->>Q: 量化
    Q-->>S: 保存 INT4 或 INT8
    loop 每次查询
        E->>S: 取出查询副本
        S-->>E: 反量化 KV
        E->>M: 查询前向
        M-->>E: logits
    end
```

物化输入是固定上限的 `PackedHippocampus.active_tokens`。`materialize_session_kv` 跑一次 `model_forward(use_cache=True)` 后交给 `quantize_kv_cache`；查询时 `materialize_for_query` 生成新 KV，不修改缓存。

源码在 `hybrid_cls_v2/hippocampus.py` 的 `quantize_kv_cache`。

```python
# 节选：hybrid_cls_v2/hippocampus.py 中的 quantize_kv_cache
if isinstance(past_kv, (list, tuple)) and len(past_kv) > 0:
    if all(isinstance(item, (list, tuple)) and len(item) == 2 for item in past_kv):
        q_layers = [
            (quantize_tensor_kv(k, bits=bits), quantize_tensor_kv(v, bits=bits))
            for (k, v) in past_kv
        ]
        return SessionKVCache(layers=q_layers, raw_fallback_cache=None, num_tokens=num_tokens, bits=bits)
# HuggingFace Cache 对象无法按 K/V 对量化：保留深拷贝，查询时再克隆
return SessionKVCache(
    layers=None, raw_fallback_cache=_clone_cache_obj(past_kv),
    num_tokens=num_tokens, bits=bits,
)
```

这里要区分两种“O(1)”。列表/元组 KV 按 INT4/INT8 压缩，字节随 token 上限固定；HF `HybridCache` 保留原对象深拷贝，不量化，但 token 数仍受 `max_hippocampus_tokens` 限制。

前者是更省的常数，后者是更保真的常数；二者都不随 L 增长。

## 实践建议与设计启示

### 最小接入

接入路径不需要改基座模型，只需要四步：安装、配置、预填充、物化查询。若对外有长短混合请求，再加一层 `HybridServingRouter`；否则直接调用 `CLSV2Engine` 也可以，但溢出检查要由调用方负责。

```mermaid
flowchart TD
    accTitle: 最小接入路径
    A(["仓库根目录"]):::entry --> B["安装并配置"]:::core
    B --> D["预填充"]:::core
    D --> E["物化会话"]:::core
    E --> F["查询与溢出"]:::core
    F --> G{"需要路由"}:::core
    G -->|是| H["启用服务路由"]:::core
    G -->|否| I["直接调用引擎"]:::ok
```

先跑 CPU 示例确认环境，再换真实模型。下面片段来自 README 与 `examples/quickstart_o1_memory.py`，用 `Qwen4HybridMiniModel` 做无 GPU 验证；真实模型需替换为 HuggingFace 模型并提供 `source_text` 或 `offset_mapping`。

```python
# 最小接入，基于 README 与 examples/quickstart_o1_memory.py
import torch
from hybrid_cls_v2 import CLSV2Config, CLSV2Engine, Qwen4HybridMiniModel, SiteTableExtractor

model = Qwen4HybridMiniModel().eval()
engine = CLSV2Engine(CLSV2Config(budget_bytes=32 * 1024 * 1024))
extractor = SiteTableExtractor()
source = "def verify_access(score: int) -> bool:\n    return score >= 80\n"
token_ids = torch.tensor(list(source.encode("utf-8")), dtype=torch.long).unsqueeze(0)
register = engine.prefill(
    model, token_ids, source_text=source,
    site_table=extractor.extract(source), repo_id="org/repo",
)
session = engine.materialize_session(model, register)
query_ids = torch.tensor(list(b"verify_access(80)"), dtype=torch.long).unsqueeze(0)
result = engine.query(model, session, query_ids, query_symbols=["verify_access"])
# 直接调用引擎时必须自己检查溢出；服务路由器会在内部替你升级
assert not result.should_escalate_to_ol
```

命令行复现则更直接。第一条命令安装 CPU 依赖，第二条跑 60 行示例，第三条跑干跑基准，第四条跑测试；GPU 复现需要额外的 `transformers`/`accelerate` 与 48GB 级显存。

```bash
# 来自 README 的 3 命令快速开始
pip install -e ".[dev]"
python examples/quickstart_o1_memory.py
python benchmarks/reproduce_o1_kvcache.py --mode dry-run --lengths 4096,16384
# 可选：完整 Python 测试与独立 Rust 内核测试
pytest -v
(cd hybrid_cls_v2/rust_fast && cargo test)
```

### 部署边界

实际运行时只有三类状态边界：宿主 Python 进程里的引擎与注册表、GPU 上的模型与会话 KV、磁盘上的序列化注册表。Rust crate 是独立的参考实现，当前不在 Python 主路径的调用链里，部署时不要把它当成运行时依赖。

```mermaid
flowchart TD
    accTitle: 单机部署与持久化边界
    subgraph Container["容器或宿主进程"]
        APP["服务与引擎"]:::core
        REG[("注册表与会话")]:::store
    end
    subgraph GPU["GPU 设备"]
        MODEL["基座模型"]:::external
        KV[("会话 KV")]:::store
    end
    subgraph Disk["本地文件"]
        SNAP[("序列化注册表")]:::store
    end
    APP --> REG
    APP --> MODEL
    REG --> KV
    REG --> SNAP
```

冷注册表可以落盘，但落盘前请确认 `isolation_hmac_key` 的注入方式；它默认是源码里的固定字符串，生产环境应替换为密钥管理服务注入的值。会话 KV 不应跨进程复用，`materialize_session` 会重新从注册表解包并物化，这比自己序列化 HF Cache 更可控。

GPU 镜像 `docker/Dockerfile.gpu` 预装 `causal_conv1d` 与 `flash-attn`，用于加速冷预填充与查询；CPU 镜像只需要 `torch` 和 `numpy`。如果显存不足以同时容纳基座模型与完整标准 KV，路由到 CLS 的收益最大；如果请求基本都是一次性短上下文，标准 KV 更简单。

```bash
# 来自 docker/Dockerfile.gpu 与 README
docker build -f docker/Dockerfile.gpu -t hybrid-cls-v2:gpu .
docker run --gpus all --rm -v ~/.cache/huggingface:/root/.cache/huggingface \
  hybrid-cls-v2:gpu python3 examples/quickstart_o1_memory.py
```

### 选型

选型只看三个条件：是否已有热会话、上下文是否达到阈值、是否预期多次查询。满足任一“是”就值得走 CLS；否则标准 KV 的零冷启动更便宜。阈值由 `ServingRouterConfig.min_cls_tokens` 与 `min_reuse_queries` 控制，默认分别为 8192 和 2。

```mermaid
flowchart TD
    accTitle: CLS 与标准 KV 的选型边界
    A(["查询到达"]):::entry --> B{"热会话命中"}:::core
    B -->|是| C["使用 CLS 会话"]:::ok
    B -->|否| D{"长度达阈值"}:::core
    D -->|是| E["CLS 冷启动"]:::ok
    D -->|否| F{"预期多次查询"}:::core
    F -->|是| E
    F -->|否| G["标准 KV"]:::entry
```

这张图只覆盖 `force_mode="auto"`。如果显式强制 `cls_v2` 或 `standard_kv`，路由会跳过阈值判断；强制模式适合对照实验，不适合作为生产默认。选择 CLS 的代价是冷启动的 O(L) 预填充和一次物化；选择标准 KV 的代价是每个 token 的 KV 显存与重复预填充。

### 排障

```mermaid
flowchart TD
  accTitle: 溢出排障如何分流三类信号
  N0["SpillDecision.status"]
  N1["延迟"]
  N2["权重"]
  N3["结果是否可信"]
  N4["物化是否发生"]
  N5["权重更新步数"]
  N6["效果是否被带偏"]
  N0 -->|"分流到延迟"| N1
  N0 -->|"分流到权重"| N2
  N0 -->|"读取溢出状态"| N3
  N1 -->|"判断物化是否发生"| N4
  N2 -->|"查看权重更新步数"| N5
  N5 -->|"判断效果是否被带偏"| N6
```

排障从 `SpillDecision.status` 开始，再分流到延迟与权重。溢出状态先告诉你“结果是否可信”，延迟再告诉你“物化是否发生”，权重更新步数则决定“效果是否被带偏”。

```mermaid
flowchart TD
    accTitle: 症状到检查项的排障路径
    A(["现象"]):::entry --> B{"溢出状态"}:::core
    B -->|超容| C["查淘汰符号"]:::warn
    B -->|噪声| D["查误判风险"]:::warn
    B -->|容量内| E{"查询延迟高"}:::core
    E -->|是| F["查会话物化"]:::warn
    E -->|否| G["查权重更新"]:::warn
```

| 可观察症状 | 先查什么 | 源码依据 | 下一步 |
| --- | --- | --- | --- |
| 返回 `CAPACITY_EXCEEDED` | `spill_summary().matched_symbols`、`evicted_symbol_count` | `SpillBoundary.evaluate` | 确认是否应重算；长期频繁升级则调大预算或减少锚点 |
| 返回 `NOISE_SHED` 但回答异常 | `noise_shed_ratio`、`is_noise` 区域 | `Router.route` | 检查是否把真实秘密误判为噪声；必要时强制标准 KV |
| 查询延迟高 | `session.query_stats()` 的 `materialization_count` | `Engine.query` | 确认是否每次查询都重新物化；检查会话是否被 LRU 逐出 |
| 生成重复模板 | `reg.meta["ttt_steps_run"]`、`ttt_chunks_habituated` | `NeocortexFastWeights.prefill` | 检查信任域与习惯化是否生效；必要时降低学习率 |
| 冷启动慢 | `reg.meta["prefill_ms"]`、`prefill_flops_per_tok` | `Engine.prefill` | 检查是否 GPU 未编译 `causal_conv1d`/`flash-attn`；或转标准 KV |
| 跨租户读取异常 | `verify_isolation`、`expected_repo_id` | `CLSV2Register` | 检查 HMAC key 是否一致；不要关闭校验 |

### 迁移对照表

| 原项目约束 | 可保留原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 32 MiB 固定预算、L 可变 | 冷状态按真实 tensor 字节计量，不用配置值代替 | 新模型的层数、rank、KV 宽度会改变预算分配 | 构造多长度输入，断言 `exact_bytes` 不随 L 增长 |
| 长上下文多查询 | 冷热分离，冷注册表可缓存，热会话只物化一次 | 会话键要带上下文版本；变更走显式更新 | 同 key 10 次查询，断言物化次数为 1 |
| 离散事实不能平均 | 情景区只保留高分锚点，剩余做溢出 | 新领域需要改候选抽取器或符号键 | 埋入 10%/50%/90% 深度的秘密，断言保留或升级 |
| 噪声会破坏在线更新 | 噪声门同时驱动权重与候选；信任域 + 习惯化 | 新噪声类型需重新校准阈值与码率估计 | 纯噪声断言零更新；干净文本断言零误 shed |
| 溢出不能静默 | 饱和保险 + 整符号 Bloom + fail-closed 回退 | 运算预算高的场景可改成部分升级 | 过载符号集合断言全局升级；诱饵 FPR 低于 1% |
| 缓存可能跨租户 | HMAC 绑定租户与内容 | 密钥管理、轮换与序列化格式要独立设计 | 跨租户替换 blob 与篡改一字节，断言拒绝 |

### 已知限制与适用边界

| 限制 | 源码或文档依据 | 建议 |
| --- | --- | --- |
| 不是无损压缩 | README 与 `ARCHITECTURE.md` 的 Shannon/Fano 上界；`CAPACITY_EXCEEDED` | 把升级视为正常路径，监控升级率 |
| 噪声中的秘密可能静默丢失 | `NOISE_SHED` 不升级；噪声块不进入候选 | 安全审计负载做 shadow-mode，或强制标准 KV |
| 短单次请求不划算 | `ServingRouter` 默认阈值 8192、2 次 | 保持标准 KV 路由；不要强制 `cls_v2` |
| 量化层未必被识别 | `discover_lora_targets` 只匹配 `nn.Linear` | 为量化层写适配器或先反量化 |
| HF Cache 不做量化 | `quantize_kv_cache` 的 `raw_fallback_cache` 分支 | 接受“token 有界但字节较宽”，或改造成对 KV 列表 |
| 信任域阈值不在配置字段 | `neocortex.py` 用 `getattr` 取默认值 | 需要调参时显式扩展配置，不要只改构造参数 |
| 增量更新存在基础截断缺口 | `merge_diff_pack` 只记录 diff 溢出 | 复刻时把被截断的基础锚点写入 Bloom 或直接升级 |
| 自定义微调模型需复核 | README 的 shadow-mode 限制 | 上线前用目标分布跑生成一致性对照 |

```mermaid
classDiagram
  accTitle: 分离记忆形态后如何保留失败出口
  class N0["记忆形态"]
  class N1["平滑统计"]
  class N2["逐字事实"]
  class N3["容量溢出"]
  class N4["预算/淘汰/回退"]
  class N5["简化记忆方案"]
  class N6["近似"]
  class N7["可执行失败出口"]
  N0 ..> N1 : 分开建模
  N0 ..> N2 : 分开建模
  N0 ..> N3 : 分开建模
  N0 ..> N4 : 明确责任人
  N0 ..> N5 : 可仅保留
  N5 ..> N6 : 保留近似
  N6 ..> N7 : 必须保留
```

::principle[先分离记忆形态，再分配预算] 这是整个项目最可迁移的原则：把“平滑统计”“逐字事实”“容量溢出”分开建模，预算、淘汰和回退才有清楚的责任人。更简单的项目可以只保留“快权重 + 溢出升级”，甚至只保留“最近窗口 + 溢出标记”；但只要保留了近似，就必须保留一个可执行的失败出口。

::success[可验证的成功结果] 对本文描述的简化实现，至少应通过四个检查：冷注册表字节不随 L 变化；同一会话 10 次查询只物化一次；纯噪声输入不改变快权重；过载秘密集合触发 `CAPACITY_EXCEEDED` 且未保留符号可被 Bloom 命中。

## 参考来源

### 相关高星 GitHub 仓库

- [test-time-training/ttt-lm-pytorch](https://github.com/test-time-training/ttt-lm-pytorch)：官方 PyTorch TTT 实现，帮助理解“隐藏状态本身是一个在线更新的小模型”这一思路。
- [fla-org/flash-linear-attention](https://github.com/fla-org/flash-linear-attention)：Gated DeltaNet 等高效线性注意力内核的集合，对应 Hybrid CLS-v2 的 7 个混合目标与 GPU 内核背景。
- [mit-han-lab/streaming-llm](https://github.com/mit-han-lab/streaming-llm)：流式 KV 缓存与 attention sink 的代表实现，可用于对照“保留最近窗口”和“逐字锚点”两种取舍。
- [Dao-AILab/causal-conv1d](https://github.com/Dao-AILab/causal-conv1d)：GPU 镜像中使用的因果深度卷积实现，帮助理解冷预填充加速路径。

### 相关深度文章与官方资料

- [Learning to (Learn at Test Time): RNNs with Expressive Hidden States](https://arxiv.org/abs/2407.04620)：TTT 的原始论文，解释为什么测试时更新隐藏状态可以保持线性复杂度。
- [Gated Delta Networks: Improving Mamba2 with Delta Rule](https://arxiv.org/abs/2412.06464)：Gated DeltaNet 论文，对应 `in_proj_qkv`、`in_proj_z`、`out_proj` 等混合架构目标。
- [Linear Transformers Are Secretly Fast Weight Programmers](https://arxiv.org/abs/2102.11174)：快权重编程器的理论来源，帮助理解在线更新与 Delta 规则的关系。
- [Efficient Streaming Language Models with Attention Sinks](https://arxiv.org/abs/2309.17453)：StreamingLLM 论文，可用于对照固定缓存窗口与 attention sink 的设计。
- [Qwen4-35B-A3B-TableFree 模型卡](https://huggingface.co/wolledotai/Qwen4-35B-A3B-TableFree)：仓库验收脚本引用的 35B 基座与 revision，可用于核对复现所用的模型来源。
