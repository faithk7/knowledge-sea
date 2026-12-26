---
slug: colossalai-booster-shardformer-source-tour
title: Colossal-AI 源码导读：Booster、ShardFormer 与混合并行运行时
summary: 以 8 卡混合并行训练为线索，拆解 Colossal-AI 如何用 Plugin 装配策略、用进程网格生成通信组、用 ShardFormer 改写模型，并把流水线调度与 ZeRO 梯度分片接成一条可复现链路。
topics:
- open-source
tags:
- architecture
- runtime
- inference
- big-model
- data-parallelism
language: zh
status: published
access: free
published_at: 2026-12-26T01:24:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/hpcaitech/colossalai
  references: []
  generated_at: 2026-12-26T01:37:19.580Z
---

## 核心结论

- Colossal-AI 的核心抽象是 **策略插件**，不是一套写死的并行算法。`Booster` 只负责装配与转发；模型切分、精度、设备、优化器和检查点策略由 `Plugin` 持有。
- **进程拓扑**被表示成 `ProcessGroupMesh` 的 nD 坐标。一个 `world_size` 沿 dp、pp、tp、sp 四个轴展开，再投影出各类通信组，算法只消费组，不自己算 rank。
- **ShardFormer** 用 `Policy` 描述“哪个模型类要替换哪个子模块或方法”，`ModelSharder` 统一执行释放、替换与物化。模型特定知识集中在 policy，不散落到调度器。
- 流水线执行把梯度同步收束到一个明确边界：调度期间关闭自动同步，所有微批结束后统一同步共享参数、SP 梯度与 DP 梯度一次。
- ZeRO 优化器用 **reduce-scatter / all-gather** 把梯度和参数物化拆开；stage 2 只保留本 rank 的梯度分片，stage 1 仍做整梯度 all-reduce。
- 最小可复现契约是：`launch_from_torch` 建进程组，构造 `HybridParallelPlugin`，`prepare_dataloader`，`booster.boost`，流水线用 `booster.execute_pipeline`，最后 `optimizer.step` 与 `zero_grad`。这条链路在仓库的 3D 插件测试中有 4 卡、`tp=2, pp=2, zero_stage=1` 的覆盖。::success[最小混合并行链路已有分布式测试覆盖]

## 背景

大模型的显存压力同时来自参数、梯度、优化器状态和激活。数据并行只复制模型，流水线并行切分层，张量并行切层内矩阵，ZeRO 再切优化器状态与梯度；现实训练通常要同时使用多种策略。

```mermaid
classDiagram
  accTitle: Colossal-AI 的运行环境依赖
  class N0["Colossal-AI"]
  class N1["CUDA"]
  class N2["Ascend NPU"]
  class N3["Python"]
  class N4["PyTorch"]
  class N5["transformers"]
  N0 ..> N1 : 支持
  N0 ..> N2 : 支持
  N0 ..> N3 : 安装约束
  N0 ..> N4 : 安装约束
  N0 ..> N5 : 安装约束
```

Colossal-AI 系统把目标定为“统一接口 + 多种并行训练方法”。当前主线 `0.6.0`，本文核对提交 `739939ad`（2026-12-23）。支持 CUDA 与 Ascend NPU，安装约束是 Python `>=3.10,<3.13`、PyTorch `>=2.5,<2.14`、`transformers==5.17.0`。

DeepWiki 页面本轮访问返回 429，未作为证据来源；下面所有实现细节都回到仓库源码核对，未核实之处标注为材料未说明。

## 深入分析

下面按“全景—组件—链路—机制”四层展开。所有结论以仓库源码与官方资料为准；源码没有给出的运行时行为，文中会标为材料未说明。

## 系统全景

### 典型用例：8 卡训练 7B 模型

设想一个典型任务：8 张 GPU 训练 7B 级 Transformer，采用 `tp=2, pp=2, dp=2, zero_stage=1, bf16`，每步 4 个微批、1F1B 调度。单卡放不下完整模型，跨节点带宽又不足以让所有状态都频繁 all-reduce。

读者需要的是：**不改训练循环的主体结构**，只声明并行策略和微批参数，就能得到 `loss`、完成反向与参数更新，并能按分片格式保存检查点。约束有三类：显存要装下每个 rank 的层切片与优化器分片；TP 与 PP 通信要严格按调度顺序配对；DP 组的梯度只能在所有微批结束后同步一次。

### 组件总图：控制面与执行面

```mermaid
flowchart TD
  accTitle: 控制面如何装配执行链路
  N0["torchrun 环境"]
  N1["入口"]
  N2["分布式进程"]
  N3["Booster"]
  N4["策略插件"]
  N5["模型和优化器"]
  N6["检查点 IO"]
  N7["存储"]
  N0 -->|"提供启动环境"| N1
  N1 -->|"转为分布式进程"| N2
  N2 -->|"进入装配"| N3
  N3 -->|"装配插件"| N4
  N4 -->|"改写模型与优化器"| N5
  N4 -->|"同一插件归属"| N6
  N6 -->|"读写存储"| N7
```

先看整仓的分层：入口负责把 `torchrun` 环境变成分布式进程，`Booster` 把策略插件装配到模型和优化器上，插件再组合拓扑、模型改写与执行路径；检查点 IO 沿同一插件归属落到存储。

```mermaid
flowchart TD
  accTitle: 混合并行训练的控制面与执行面
  subgraph Entry[入口层]
    L([torchrun 启动]):::entry
  end
  subgraph Worker[每个 GPU 工作进程]
    B[Booster 装配]:::core
    P[混合并行插件]:::core
    M[进程网格与通信组]:::core
    S[模型改写器]:::core
    R[[调度与 ZeRO 运行时]]:::async
    C[检查点读写]:::store
  end
  D[(检查点目录)]:::store
  L --> B
  B --> P
  P --> M
  P --> S
  P --> R
  B --> C
  C --> D
```

图中的箭头表示“调用或依赖”，不表示数据流。`Booster` 只认识 `Plugin` 接口，不认识具体并行算法；`HybridParallelPlugin` 在构造时先拿到 `ProcessGroupMesh`，再把 `ShardConfig` 交给 `ShardFormer`，最后把包装后的模型和优化器交给调度器。检查点职责也由插件声明，因此保存时使用的分片规则与训练时的切分规则来自同一处。

| 主要功能 | 子系统 | 组件与关键符号 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 进程启动与设备绑定 | 启动与设备 | `launch_from_torch`、`get_accelerator` | 训练脚本 | 环境变量到默认进程组、当前设备 | `torch.distributed` 默认组、全局 `_ACCELERATOR` | `colossalai/initialize.py`、`colossalai/accelerator/api.py` |
| 策略装配与转发 | 策略编排 | `Booster`、`Plugin` | 训练脚本 | 模型/优化器/调度器到包装对象 | `Booster.plugin`、`checkpoint_io`、`mixed_precision` | `colossalai/booster/booster.py`、`booster/plugin/plugin_base.py` |
| 并行拓扑与通信组 | 策略编排 | `HybridParallelPlugin`、`ProcessGroupMesh` | `Booster`、插件自身 | `tp/pp/sp` 与 `world_size` 到网格、通信组、`ShardConfig` | 进程组、`dp_size`、`tp_size`、`pp_size` | `booster/plugin/hybrid_parallel_plugin.py`、`cluster/process_group_mesh.py` |
| 模型改写与分层释放 | 模型变换 | `ShardFormer`、`ModelSharder`、`Policy` | 插件 `configure` | Hugging Face 模型到分片模型、共享参数列表 | 模型模块、policy、stage manager | `shardformer/shard/shardformer.py`、`sharder.py`、`policies/base_policy.py` |
| 微批调度与流水线通信 | 执行与优化 | `OneForwardOneBackwardSchedule`、`PipelineStageManager`、`PipelineP2PCommunication` | `Booster.execute_pipeline` | 数据迭代器到 loss/outputs | 微批游标、P2P 元数据缓存 | `pipeline/schedule/one_f_one_b.py`、`pipeline/stage_manager.py`、`pipeline/p2p.py` |
| 梯度归约与参数更新 | 执行与优化 | `HybridParallelZeroOptimizer`、`LowLevelZeroOptimizer` | 调度器、训练循环 | 梯度到分片梯度与更新后的参数 | bucket store、grad store、master/working map | `zero/low_level/low_level_optim.py`、`booster/plugin/hybrid_parallel_plugin.py` |
| 检查点读写 | 持久化 | `GeneralCheckpointIO`、`HybridParallelCheckpointIO` | `Booster.save_model` 等 | 模型/优化器状态到分片文件与索引 | 磁盘文件、`async_writers`、pinned 暂存 | `checkpoint_io/checkpoint_io_base.py`、`hybrid_parallel_checkpoint_io.py` |

### 为什么按“策略所有权”切分

| 边界方案 | 会发生什么 | 仓库里的替代做法 |
| --- | --- | --- |
| 把 TP/PP/ZeRO 都写进 `Booster` | 每加一种策略都要改中心类，模型特定逻辑与训练调度耦合，单测很难隔离 | `Plugin` 暴露 `configure`、`control_device`、`control_precision`、`get_checkpoint_io`，由具体插件实现 |
| 把进程拓扑藏进各并行算法 | TP 算一次 rank，PP 再算一次，SP 与 HSDP 还要重复推导，容易出现不一致的组 | `ProcessGroupMesh` 统一生成轴与组，插件只按轴取组 |
| 把梯度同步写进每个微批 | 流水线微批会触发多次 all-reduce，参数更新前还可能重复归约 | `execute_pipeline` 在调度前关闭自动同步，调度结束后统一同步 |
| 让检查点 IO 只看模型 | 模型分片、ZeRO master 参数、stage 切层各自不同，保存出的名字无法加载 | 插件控制 `CheckpointIO`，保存逻辑与训练策略保持一致 |

这张表说明，划分的判据不是“代码放在哪个目录”，而是**谁有权解释状态**：网格解释 rank，policy 解释模块，调度器解释微批，插件解释保存格式。边界一旦合并，修改一种策略就会同时改变其他策略的行为。::principle[策略与执行分离，状态解释权归单一所有者]

## 核心组件逐一拆解

### 2.1 启动与设备子系统

#### 组件：`launch` 与 `launch_from_torch`

启动入口解决的是“每个进程是谁、用哪张卡、和谁通信”。用户通常只调用 `colossalai.launch_from_torch()`，它从 `RANK`、`LOCAL_RANK`、`WORLD_SIZE`、`MASTER_ADDR`、`MASTER_PORT` 读取参数，再转给 `launch`。

```mermaid
flowchart TD
  accTitle: 启动入口如何绑定进程与设备
  A([torchrun 环境]):::entry --> B[读取 rank 与环境]:::core
  B --> C{探测可用加速器}:::core
  C -->|CUDA| D[建进程组并绑 GPU]:::ok
  C -->|NPU| E[建进程组并绑 NPU]:::ok
  C -->|CPU| F[建进程组用 CPU]:::warn
  D --> G[设置随机种子]:::core
  E --> G
  F --> G
  G --> H([进入训练脚本]):::ok
```

`launch_from_torch` 找不到环境变量时会抛出 `RuntimeError`，而不是静默使用错误 rank；`launch` 通过 `get_accelerator()` 取得通信后端，默认 CUDA 是 `nccl`，之后才初始化默认进程组、绑定设备和设置随机种子。若主机地址含冒号，按 IPv6 拼成 `tcp://[host]:port`。

源码证据来自 `colossalai/initialize.py` 的 `launch`（节选，注释为讲解补充）：

```python
def launch(rank, world_size, host, port, backend="nccl", local_rank=None, seed=1024, verbose=True):
    cur_accelerator = get_accelerator()
    # 后端必须与当前设备一致；CUDA 默认走 nccl
    backend = cur_accelerator.communication_backend

    if ":" in host:  # IPv6
        init_method = f"tcp://[{host}]:{port}"
    else:  # IPv4
        init_method = f"tcp://{host}:{port}"
    # 所有 rank 都必须带同一 master 地址与端口，否则会卡在 rendezvous
    dist.init_process_group(rank=rank, world_size=world_size, backend=backend, init_method=init_method)

    if cur_accelerator.support_set_device:
        # local_rank 决定本进程绑定哪张卡，避免多个进程抢同一设备
        cur_accelerator.set_device(local_rank)

    set_seed(seed)
```

```mermaid
classDiagram
  accTitle: 启动器如何绑定 rank 与设备
  class N0["启动器"]
  class N1["rank"]
  class N2["设备"]
  class N3["master 端点"]
  class N4["torch.distributed"]
  class N5["init_process_group"]
  N0 ..> N1 : 分配 rank
  N0 ..> N2 : 绑定设备
  N1 ..> N2 : 每 rank 一张卡
  N0 ..> N3 : 共享端点
  N0 ..> N4 : 耦合
  N5 ..> N4 : 手动初始化
  N5 ..> N0 : 更简替代
```

**设计与实践（组件）**：rank 与设备绑定，防止抢卡；不变量是每 rank 一张卡、共享 master 端点。适合同一启动器，代价是耦合 `torch.distributed`，更简可手写 `init_process_group`。最小契约：rank、端点、设备唯一。测试：两进程断言设备号等于 `LOCAL_RANK`，缺端口报错。

```mermaid
classDiagram
  accTitle: 启动器与设备层的职责分工
  class N0["启动器"]
  class N1["进程"]
  class N2["设备层"]
  class N3["设备"]
  class N4["训练逻辑"]
  class N5["set_accelerator"]
  N0 ..> N1 : 管理进程
  N2 ..> N3 : 管理设备
  N1 ..> N3 : 每进程一设备
  N4 ..> N2 : 无需分支
  N5 ..> N3 : 覆盖自动探测
```

**设计与实践（子系统）**：启动器管进程，设备层管设备，训练逻辑无需分支；但插件未必支持全部设备。迁移时先守“每进程一设备”，再决定抽象。代价是全局单例，更简可直接传 device。最小契约是启动后设备已绑定。测试：自动探测可被 `set_accelerator` 覆盖。

### 2.2 策略编排子系统

#### 组件：`Booster`

`Booster` 是用户唯一需要记住的装配器：它把普通模型、优化器、损失函数、数据加载器和调度器变成插件能驱动的对象，并在 `execute_pipeline` 时把流水线请求转发给 `PipelinePluginBase`。它不是并行算法本体。

```mermaid
flowchart TD
  accTitle: Booster 如何决定装配顺序
  A([boost 调用]):::entry --> B[插件先装配]:::core
  B --> C{插件控制设备}:::core
  C -->|否| D[加速器迁移模型]:::warn
  C -->|是| E{插件控制精度}:::core
  D --> E
  E -->|否| F[混合精度包装]:::warn
  E -->|是| G([返回包装元组]):::ok
  F --> G
```

顺序很关键：`plugin.configure` 先做模型切分和优化器包装，只有插件声明“不控制设备”时 `Booster` 才会调用 `Accelerator.configure_model`，只有插件声明“不控制精度”时才会套 `mixed_precision`。如果插件已经接管，而用户仍传入 `device` 或 `mixed_precision`，构造函数会打印警告并忽略用户参数，避免二次迁移和二次套壳。

`colossalai/booster/booster.py` 的 `boost`（节选，注释为讲解补充）：

```python
pretrained_path = pretrained_utils.get_pretrained_path(model)

if self.plugin:
    # 插件拥有模型切分与优化器包装的优先权，必须先执行
    model, optimizer, criterion, dataloader, lr_scheduler = self.plugin.configure(
        model, optimizer, criterion, dataloader, lr_scheduler
    )

if self.plugin and not self.plugin.control_device():
    # 只有插件不控制设备时，Booster 才自己迁移，避免重复搬运
    model = self.accelerator.configure_model(model)

if self.mixed_precision and (self.plugin is None or not self.plugin.control_precision()):
    # 插件已接管精度时不能再套一层 AMP，否则会出现两套 loss scale
    model, optimizer, criterion = self.mixed_precision.configure(model, optimizer, criterion)

if pretrained_path:
    self.load_model(model, pretrained_path)
    orig_model = model.unwrap() if isinstance(model, ModelWrapper) else model
    pretrained_utils.set_pretrained_path(orig_model, None)

return model, optimizer, criterion, dataloader, lr_scheduler
```

**设计与实践（组件）**：核心是职责单一所有者：设备、精度、检查点各由插件或 Booster 一方接管，防止双重 AMP 与重复迁移。适用需要可替换策略的框架；代价是接口变宽，更简可让插件全权负责。最小契约是能力位如实声明。测试：插件声明控制精度时再传 `mixed_precision`，应只警告、不二次包装。

##### 接口与类型：`Plugin` 家族

```mermaid
classDiagram
  accTitle: Booster 与 Plugin 家族的类型关系
  class Plugin {
    <<abstract>>
    +configure()
    +control_precision()
    +control_device()
    +get_checkpoint_io()
  }
  class DPPluginBase {
    +rank
    +world_size
    +prepare_dataloader()
  }
  class PipelinePluginBase {
    +execute_pipeline()
  }
  class HybridParallelPlugin {
    +tp_size
    +pp_size
    +dp_size
    +pg_mesh
  }
  class LowLevelZeroPlugin {
    +stage
    +configure()
  }
  class GeminiPlugin {
    +placement_policy
    +configure()
  }
  class Booster {
    +plugin
    +checkpoint_io
    +boost()
    +execute_pipeline()
  }
  Plugin <|-- DPPluginBase
  Plugin <|-- PipelinePluginBase
  DPPluginBase <|-- LowLevelZeroPlugin
  DPPluginBase <|-- GeminiPlugin
  PipelinePluginBase <|-- HybridParallelPlugin
  Booster o-- Plugin
```

这张类图的映射是源码真实结构：`Plugin` 是抽象基类，`DPPluginBase` 与 `PipelinePluginBase` 分别补齐数据加载和流水线能力，`HybridParallelPlugin` 同时实现后者，`LowLevelZeroPlugin` 与 `GeminiPlugin` 继承前者。类型只能保证“有这些方法”，不能保证语义正确：`Booster.execute_pipeline` 仍用 `isinstance(self.plugin, PipelinePluginBase)` 做运行时断言；`control_precision` 等能力位也是运行时返回值，类型系统不会检查插件是否说真话。

```mermaid
classDiagram
  accTitle: Booster 如何解耦具体插件
  class N0["默认实现"]
  class N1["Booster"]
  class N2["具体插件"]
  class N3["Plugin 类型"]
  N1 ..> N0 : 问能力后注入
  N1 ..> N3 : 依赖抽象方法
  N2 ..> N3 : 实现类型契约
```

**设计与实践（接口层）**：问能力再注入默认实现，让 `Booster` 不依赖具体插件，类型只保证方法存在。适用多策略系统；代价是插件要维护能力矩阵，更简是固定一种组合。最小契约是 `control_*` 返回真实能力。测试：非 `PipelinePluginBase` 插件调用 `execute_pipeline`，应抛错并含插件名。

#### 组件：`HybridParallelPlugin` 与 `ProcessGroupMesh`

```mermaid
flowchart TD
  accTitle: 并行轴如何校验与划分
  N0["HybridParallelPlugin"]
  N1["world_size"]
  N2["tp_size 乘 pp_size"]
  N3["dp_size"]
  N4["split_gather/ring"]
  N5["TP 组"]
  N6["all_to_all/ring_attn"]
  N7["独立 SP 轴"]
  N0 -->|"先校验 world_size"| N1
  N1 -->|"能否被整除"| N2
  N2 -->|"整除后算 dp_size"| N3
  N0 -->|"选择 sp 模式"| N4
  N4 -->|"sp_size 并入"| N5
  N0 -->|"选择 sp 模式"| N6
  N6 -->|"使用独立 SP 轴"| N7
```

`HybridParallelPlugin` 把 TP、PP、DP、SP 与 ZeRO 组合成策略对象。它先校验 `world_size` 能否被 `tp_size * pp_size` 整除，再算 `dp_size`；`split_gather` 或 `ring` 模式把 `sp_size` 并入 TP 组，`all_to_all` 或 `ring_attn` 才使用独立 SP 轴。

```mermaid
flowchart TD
  accTitle: rank0 如何从同一个网格取出三类通信组
  A([rank0 坐标]):::entry --> B[dp 组 0 与 4]:::core
  A --> C[pp 组 0 与 2]:::core
  A --> D[tp 组 0 与 1]:::core
  B --> E[ZeRO 优化器状态分片]:::async
  C --> F[流水线收发]:::async
  D --> G[张量并行线性层]:::async
  E --> H([一次混合并行步]):::ok
  F --> H
  G --> H
```

以 8 卡、`dp=2, pp=2, tp=2, sp=1` 为例，`ProcessGroupMesh` 的形状是 `(2,2,2,1)`，rank0 的坐标是 `(0,0,0)`。沿三个轴分别取组，得到 dp 组 `[0,4]`、pp 组 `[0,2]`、tp 组 `[0,1]`；同一组规则套到其余 rank，就得到 4 个 dp 组、4 个 pp 组和 4 个 tp 组。模型参数按 TP 切一层内矩阵，按 PP 只保留本 stage 的层，优化器状态再按 dp 组分片。

`colossalai/booster/plugin/hybrid_parallel_plugin.py` 的构造函数（节选，注释为讲解补充）：

```python
# 拓扑必须先能整除世界大小，否则无法构造合法的坐标网格
assert dist.get_world_size() % (tp_size * pp_size) == 0

if enable_sequence_parallelism:
    # split_gather 与 ring 复用 TP 组，SP 不单独占轴
    if self.sequence_parallelism_mode in ["split_gather", "ring"]:
        self.sp_size = 1
        self.dp_size = dist.get_world_size() // (tp_size * pp_size)
    else:
        # all_to_all 与 ring_attn 需要独立 SP 轴
        self.sp_size = 1 if sp_size is None else sp_size
        self.dp_size = dist.get_world_size() // (self.sp_size * pp_size * tp_size)
else:
    self.dp_size = dist.get_world_size() // (tp_size * pp_size)
    self.sp_size = 1

# 轴顺序决定 rank 坐标与各组；默认 dp 在外、tp 在内
self.pg_mesh = ProcessGroupMesh(self.dp_size, self.pp_size, self.tp_size, self.sp_size)
self.tp_group = self.pg_mesh.get_group_along_axis(self.tp_axis)
self.dp_group = self.pg_mesh.get_group_along_axis(self.dp_axis)
self.pp_group = self.pg_mesh.get_group_along_axis(self.pp_axis)
```

```mermaid
classDiagram
  accTitle: 插件构造期如何约束不变量
  class N0["插件"]
  class N1["通信组"]
  class N2["切分参数"]
  class N3["各轴乘积"]
  class N4["world_size"]
  class N5["所有 rank"]
  N0 ..> N1 : 持有通信组
  N0 ..> N2 : 持有切分参数
  N2 ..> N3 : 各轴相乘
  N3 ..> N4 : 必须等于 world_size
  N5 ..> N1 : 同序建组
```

**设计与实践（组件）**：插件持有通信组与切分参数，不变量是各轴乘积等于 `world_size`、所有 rank 同序建组，防止配置矛盾与建组死锁。适用多并行组合，代价是约束多且构造期暴露，更简是固定组合。契约是轴乘积等于世界大小。测试：8 卡 `tp=2, pp=2` 得 `dp=2`，`pp=2, zero_stage=2` 构造失败。

**设计与实践（子系统）**：`Booster` 管生命周期，插件管策略，网格管拓扑，用户循环保持普通 `model` 与 `step`。适用需要组合并行策略的训练器；代价是抽象层多，更简是直接用 DDP/FSDP。最小契约是“插件可替换、网格可复用”。测试：两个假插件分别接管/不接管精度，断言 `Booster` 只包装一次。

### 2.3 模型变换子系统

#### 组件：`ShardFormer` 与 `Policy`

`ShardFormer` 把普通 Hugging Face 模型改写成并行模型。它不按模型名写 `if/else`，而是从 `_POLICY_LIST` 找到 `Policy`，由 policy 给出 `ModulePolicyDescription`，再由 `ModelSharder` 递归替换。它解决的是模型结构知识与并行运行时解耦。

```mermaid
flowchart TD
  accTitle: ShardFormer 如何把策略应用到模型
  A([普通 HF 模型]):::entry --> B[按类名查找 Policy]:::core
  B --> C[模型预处理]:::core
  C --> D[记录共享参数]:::core
  D --> E[释放非本 stage 层]:::warn
  E --> F[按策略替换子模块]:::core
  F --> G[物化并后处理]:::core
  G --> H([返回模型与共享参数]):::ok
```

输入是原始模型与 `ShardConfig`，输出仍是同一个模型对象（就地替换）以及共享参数列表。流水线场景下，`_release_unheld_layers()` 会根据 `Policy.get_held_layers()` 把不属于当前 stage 的层张量置空，避免每个 stage 都持有整模型；随后 `_replace_sub_module` 调用目标 `ParallelModule.from_native_module`，把 `q_proj` 换成 `Linear1D_Col`、`o_proj` 换成 `Linear1D_Row` 等。如果目标模型没有注册 policy，会抛出 `NotImplementedError` 并列出支持列表；如果替换函数失败，异常会被包成带 suffix 与类名的 `RuntimeError`。

`colossalai/shardformer/shard/sharder.py` 的 `ModelSharder.shard`（节选，注释为讲解补充）：

```python
def shard(self):
    self.policy.set_model(self.model)
    self.policy.set_shard_config(self.shard_config)
    self._preprocess()

    # 必须在置空非持有层之前记录共享参数，否则已释放的权重会被误判为 None
    shared_params = self.policy.get_shared_params()
    held_layers = self._release_unheld_layers()
    self._replace_module(include=held_layers)
    self._materialize()
    self._postprocess()
    return shared_params
```

```mermaid
flowchart TD
  accTitle: ShardFormer 如何按顺序切分层
  N0["记录共享参数"]
  N1["释放非本 stage 层"]
  N2["替换保留模块"]
  N0 -->|"再释放"| N1
  N0 -->|"并替换"| N2
```

**设计与实践（组件）**：核心是顺序约束：先记共享参数，再释放非本 stage 层并替换保留模块，避免背整模型与共享权重置空。适用多 stage；代价是 policy 要准给 held layers，更简是手写前向。契约是 held 集合覆盖本 stage。测试：2 层 Llama 切 2 stage，层数和为 2、非持有层为空。

**设计与实践（子系统）**：变换把结构适配收进 policy 表，同一 `ShardConfig` 驱动 TP、SP、PP 与算子替换。适用多模型；代价是 policy 跟随上游模型演进，更简是只支持固定模型。最小契约是稳定模块名与 `from_native_module` 工厂。测试：未注册模型报错、替换后形状与切层数量正确。

### 2.4 执行与优化子系统

#### 组件：`OneForwardOneBackwardSchedule` 与流水线运行时

1F1B 调度器把一次参数更新拆成多个微批的前向与反向，并在相邻 stage 之间收发激活和梯度。它不负责更新参数，也不负责最终的 DP 梯度同步；它只负责“在每个 stage 上按正确顺序做前向、反向和点对点通信”。

```mermaid
flowchart TD
  accTitle: 1F1B 调度中一个微批的流转
  A([微批进入 stage]):::entry --> C[前向计算]:::core
  C --> D{是否末阶段}:::core
  D -->|是| E[计算损失]:::ok
  D -->|否| F[发送激活并收梯度]:::async
  F --> G[反向计算]:::core
  E --> G
  G --> H[把输入梯度发回上一阶段]:::async
```

调度器把 `num_warmup_microbatches` 设为 `min(num_stages - stage - 1, num_microbatches)`，先做 warmup 前向，再进入稳定的 1F1B：每个微批前向后立刻接一次反向，并用 `send_forward_recv_backward` 与 `send_backward_recv_forward` 把通信和计算交错；最后做 cooldown 反向。`load_batch` 要求微批数不少于 stage 数，否则无法填满流水线；当 batch 大小变化时会禁用 P2P 元数据缓存，避免复用错误的 shape。

`colossalai/pipeline/schedule/one_f_one_b.py` 的 `run_forward_backward`（节选，注释为讲解补充）：

```python
# warmup：先把后续阶段需要的前向填满
num_warmup_microbatches = self.stage_manager.num_stages - self.stage_manager.stage - 1
num_warmup_microbatches = min(num_warmup_microbatches, self.num_microbatches)
num_microbatches_remaining = self.num_microbatches - num_warmup_microbatches

for i in range(num_warmup_microbatches):
    input_obj = self.recv_forward()
    output_obj = self.forward_step(model, input_obj, criterion, accum_loss, outputs)
    self.send_forward(output_obj)
    input_objs.append(input_obj)
    output_objs.append(output_obj)

# 稳定阶段：一个前向接一个反向，通信与计算交错
for i in range(num_microbatches_remaining):
    output_obj = self.forward_step(model, input_obj, criterion, accum_loss, outputs)
    output_obj_grad = self.send_forward_recv_backward(output_obj)
    input_objs.append(input_obj)
    output_objs.append(output_obj)
    input_obj = input_objs.pop(0)
    output_obj = output_objs.pop(0)
    input_obj_grad = self.backward_step(optimizer, input_obj, output_obj, output_obj_grad)
    if i < num_microbatches_remaining - 1:
        input_obj = self.send_backward_recv_forward(input_obj_grad)
```

**设计与实践（组件）**：调度器独占微批状态，循环不插入额外前反向；不变量是每 stage 上每个微批恰有一次前向与反向，防止顺序错位。适用 PP；代价是通信与排障复杂，更简是 GPipe 全前向再全反向。契约是微批顺序与 stage 一致。测试：2 stage、4 微批各 4 次前后向，首微批后不提前 step。

#### 组件：`LowLevelZeroOptimizer`

`LowLevelZeroOptimizer` 在 DP 组内把优化器状态和梯度分片。它同时保存工作参数（模型前向用的低精度参数）与 master 参数（优化器更新的高精度参数），并用 bucket store 把梯度聚合后做通信。stage 1 与 stage 2 的差别在梯度何时被切开。

| 模式 | 梯度通信 | 每个 rank 保留什么 | 主要代价 | 源码开关 |
| --- | --- | --- | --- | --- |
| ZeRO stage 1 | 整梯度 `all_reduce` 后再切分 | 完整梯度，但只更新本 rank 的优化器分片 | 通信量与 DDP 接近 | `partition_grad=False` |
| ZeRO stage 2 | `reduce_scatter_tensor` 直接产出分片 | 只保留本 rank 的梯度分片 | 需要梯度 hook 与顺序一致 | `partition_grad=True` |
| ZeRO + HSDP | 先在 shard 组 reduce-scatter，再在 replica 组 all-reduce | 组内分片、组间副本 | 多一层组管理 | `shard_group`、`replica_group` |

```mermaid
flowchart TD
  accTitle: 反向结束后 ZeRO 优化器如何得到分片梯度
  A([反向完成]):::entry --> B{是否 stage 2}:::core
  B -->|否| C[整梯度聚合]:::async
  B -->|是| D[分片梯度归约]:::async
  C --> F[同步 replica 组]:::core
  D --> F
  F --> E[处理本地分片]:::core
  F --> G[优化器本地更新]:::core
  G --> H([待参数物化]):::ok
```

`colossalai/zero/low_level/low_level_optim.py` 的 `_run_single_bucket_reduction`（节选，注释为讲解补充）：

```python
flat_grads /= bucket_store.world_size

if self._overlap_communication:
    # 通信放到独立 stream，先记录默认流，避免复用中的内存被提前覆盖
    stream = bucket_store.comm_stream
    flat_grads.record_stream(stream)
    stream.wait_stream(get_accelerator().current_stream())
else:
    stream = get_accelerator().current_stream()

with get_accelerator().stream(stream):
    if not self._partition_grads:
        # stage 1：整梯度 all-reduce，随后每个 rank 取自己的优化器分片
        dist.all_reduce(flat_grads, group=bucket_store.torch_pg)
        self._all_reduce_across_replicas(flat_grads)
    else:
        # stage 2：reduce-scatter 直接让每个 rank 只拿到自己的梯度分片
        received_grad = torch.empty_like(flat_grads_list[0])
        dist.reduce_scatter_tensor(received_grad, flat_grads, group=bucket_store.torch_pg)
        self._all_reduce_across_replicas(received_grad)
```

**设计与实践（组件）**：用通信换显存，不变量是梯度分片互斥、参数与 bucket 顺序一致；防止 all-gather 拼错或读到旧参数。适用显存紧；代价是 hook 与 stream，更简是 DDP。契约是分片互斥且顺序一致。测试：`dp=2, stage=2` 分片约一半，step 后参数一致；调 `no_sync` 应断言。

**设计与实践（子系统）**：调度器只产梯度、优化器决定归约粒度，共同保证一步只同步一次 DP 梯度、更新只发生在本地分片。适用混合并行训练；代价是状态耦合多，更简是单卡或纯 DDP。最小契约是“调度器不 step、优化器不进微批循环”。测试：梯度累积 2 步与 1 步大 batch 的参数更新等价。

### 2.5 持久化子系统

#### 组件：`CheckpointIO`

`CheckpointIO` 定义模型、优化器、调度器的保存与加载接口，插件返回自己的实现。`HybridParallelCheckpointIO` 按 TP/PP/ZeRO 规则写索引；`LowLevelZeroCheckpointIO` 保存优化器时要求所有 rank 参与 `state_dict` 通信，主 rank 落盘。

```mermaid
flowchart TD
  accTitle: 保存检查点时的等待、分片与落盘
  A([保存模型调用]):::entry --> B[先冲刷旧异步写]:::warn
  B --> C{是否分片保存}:::core
  C -->|否| D[聚合分布式张量]:::core
  C -->|是| E[按索引写分片文件]:::store
  D --> F[(检查点文件或目录)]:::store
  E --> F
  F --> G([返回或登记异步写]):::ok
```

`save_model` 一进入就调用 `_sync_io()`，先把之前登记的异步 writer 逐个 `synchronize()`；如果其中有失败，会把所有 writer 先摘除、收集错误，再统一抛出 `RuntimeError`，并以第一个异常作为 cause。这样不会留下“后面的 writer 还在写、暂存 buffer 已被复用”的半截状态；==下一次保存前必须冲刷所有异步 writer==。`synchronize()` 只做 D2H 同步，供优化器 step 前调用；真正等待磁盘完成的是 `_sync_io()`。

`colossalai/checkpoint_io/checkpoint_io_base.py` 的 `_sync_io`（节选，注释为讲解补充）：

```python
def _sync_io(self):
    # 先把列表摘空再逐个等待：即使某个 writer 抛错，其他 writer 也不会留在列表里被下次保存复用
    writers, self.async_writers = self.async_writers, []
    errors = []
    for writer in writers:
        try:
            writer.synchronize()
        except BaseException as exc:
            errors.append(exc)
    if errors:
        # 聚合错误并保留第一个 cause，调用方必须把这次保存当作失败
        raise RuntimeError(f"{len(errors)} asynchronous checkpoint writer(s) failed") from errors[0]
```

```mermaid
sequenceDiagram
  accTitle: 异步保存如何防止半截文件
  participant N0 as "CheckpointIO"
  participant N1 as "所有 rank"
  participant N2 as "异步 writer"
  N1 ->> N0 : 参与导出
  N0 ->> N2 : 提交异步写
  N2 ->> N0 : 下次保存前 flush
```

**设计与实践（组件）**：先写稳状态再用 buffer；不变量是所有 rank 参与导出、异步 writer 在下次保存前冲刷，防止半截文件与暂存覆盖。适用异步写；代价是绑定插件，更简是同步 `torch.save`。契约是显式 flush 点。测试：注入失败 writer，下一次保存抛 `RuntimeError` 且队列清空。

**设计与实践（子系统）**：把“分布式状态如何聚合成文件”放在插件边界，训练循环不感知 TP/PP 张量布局，保证保存索引与训练分片一致。适用多策略持久化；代价是格式随插件变，更简是只存 rank0 模型。契约是所有 rank 参与导出且只有一个 flush 点。测试：分片保存后换插件加载、写入失败不污染下一次保存。

## 核心运行链路

下面仍用 8 卡例子，把启动、装配、一次流水线 step 和溢出跳过串起来。图中只保留跨组件调用，不展开每次集合通信的底层实现。

### 启动与装配：从 torchrun 到包装对象

```mermaid
sequenceDiagram
  accTitle: 从 torchrun 启动到 Booster 完成装配
  participant U as 训练脚本
  participant L as 启动入口
  participant P as 混合并行插件
  participant M as 进程网格
  participant B as Booster
  participant S as 模型改写器
  U->>L: launch_from_torch
  L->>L: 初始化进程组并绑定设备
  U->>P: 传入 tp pp dp
  P->>M: 创建四维网格
  M-->>P: 返回通信组
  U->>B: boost 模型与优化器
  B->>P: configure
  P->>S: optimize 模型
  S-->>P: 分片模型与共享参数
  P-->>B: 模型与优化器包装
  B-->>U: 返回组件元组
```

`launch_from_torch` 先让所有 rank 进入同一个 `torch.distributed` 世界，插件构造函数才能安全地 `new_group`。`HybridParallelPlugin` 在此时创建网格和通信组，但模型的真正替换推迟到 `Booster.boost` 中的 `configure`。`configure` 先调用 `ShardFormer.optimize` 完成模型切分，再按 `zero_stage` 与精度选择 `HybridParallelZeroOptimizer`、`HybridParallelAMPOptimizer` 或 `HybridParallelNaiveOptimizer`。

```mermaid
flowchart TD
  accTitle: 参数组修改为何要先 boost
  N0["get_param_info"]
  N1["configure"]
  N2["流水线"]
  N3["boost"]
  N4["优化器"]
  N5["参数映射不一致"]
  N1 -->|"开头记录参数组与形状"| N0
  N0 -->|"按 stage 重建参数组"| N2
  N2 -->|"先执行 boost"| N3
  N3 -->|"再改优化器"| N4
  N2 -->|"若先改参数组"| N4
  N4 -->|"随后 boost 映射不一致"| N5
```

顺序约束：`get_param_info` 在 `configure` 开头记录原始参数组与形状，流水线随后按本 stage 保留参数重建参数组。若用户先改参数组再 `boost`，映射可能与替换后的参数不一致；源码用 `model.unwrap()` 与参数集合过滤修复，但使用方仍应先 `boost` 再改优化器。

### 一次流水线 step：调度、同步边界与参数更新

```mermaid
sequenceDiagram
  accTitle: 一次 1F1B 训练步的跨组件调用
  participant U as 训练循环
  participant B as Booster
  participant P as 混合并行插件
  participant S as 调度器
  participant O as 零优化器
  participant R as P2P 通信
  U->>B: execute_pipeline
  B->>P: 委托执行
  P->>P: 进入 no_sync 上下文
  P->>S: forward_backward_step
  loop 每个微批
    S->>R: 发送激活并接收梯度
    S->>O: backward
  end
  S-->>P: 返回 loss
  P->>P: 退出 no_sync 上下文
  P->>O: sync_dp_grads
  P-->>B: 返回结果
  B-->>U: 返回结果
  U->>O: step 更新参数
```

图中的同步点只有一个：`forward_backward_step` 返回后，插件才调用 `model.sync_shared_params()`、`model.sync_sp_grads()`，最后根据优化器类型调用 `model.sync_dp_grads()` 或 `optimizer.sync_dp_grads()`。调度循环内部用的是 `no_sync`，因此每个微批的 backward 不会立即 all-reduce；==所有微批结束后才执行一次 DP 同步==。`optimizer.step()` 留在用户循环里，`execute_pipeline` 只返回 loss/outputs，不替用户更新参数。

### 失败与恢复：FP16 溢出时跳过参数更新

```mermaid
stateDiagram-v2
  accTitle: 梯度同步与溢出跳过状态
  [*] --> 同步开启
  同步开启 --> 同步关闭: 进入无同步
  同步关闭 --> 微批累积: 前向反向
  微批累积 --> 微批累积: 下一个微批
  微批累积 --> 梯度归约: 退出无同步
  梯度归约 --> 参数更新: 梯度有限
  梯度归约 --> 跳过更新: 检测到溢出
  跳过更新 --> 同步开启: 清空梯度
  参数更新 --> 同步开启: 步进完成
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 同步开启 | 默认或一步完成后 | `require_grad_sync=True`，尚未关闭自动归约 | 可进入下一轮训练 |
| 同步关闭 | 进入 `no_sync` 上下文 | 仅关闭自动归约；ZeRO-2 下调用会触发断言 | 只用于 stage 1 的梯度累积或流水线调度 |
| 微批累积 | 调度器逐个执行微批 | 梯度留在本地 bucket，不触发 DP 通信 | 所有微批完成后退出上下文 |
| 梯度归约 | 退出 `no_sync` 且开关允许 | 按 stage 1/2 做 all-reduce 或 reduce-scatter | 检查梯度是否为有限值 |
| 跳过更新 | `should_skip_step` 为真 | 不更新参数，调用 `zero_grad()` 清空梯度 | 降低 loss scale，进入下一步 |
| 参数更新 | 梯度有限 | 更新本地 master 分片并 all-gather 工作参数 | 允许进入 `optimizer.step()` 之后的日志与保存 |

这个分支来自 `LowLevelZeroOptimizer.step`：检测到混合精度溢出时记录日志、清空梯度并直接返回，不会更新参数。它没有自动重试当前 batch，也没有把失败状态写进磁盘；责任在调用方，下一步会使用调整后的 loss scale。仓库里没有看到流水线级别的“失败后回滚微批”机制，因此这里只能确认“跳过更新 + 清空梯度”，不能推断存在自动恢复。

### 约束失败的边界

| 约束 | 源码位置 | 失败表现 | 责任方 |
| --- | --- | --- | --- |
| `world_size % (tp_size * pp_size) == 0` | `HybridParallelPlugin.__init__` | 构造期断言失败 | 用户调整并行度 |
| `pp_size > 1` 时 `zero_stage <= 1` | `HybridParallelPlugin.__init__` | 构造期断言失败 | 用户降级 ZeRO 或关闭 PP |
| `pp_size > 1` 需要 `num_microbatches` 或 `microbatch_size` | `HybridParallelPlugin.__init__` | 构造期断言失败 | 用户补充微批参数 |
| `execute_pipeline` 要求 `PipelinePluginBase` | `Booster.execute_pipeline` | 断言失败并给出插件名 | 用户换插件或改用普通 backward |
| ZeRO-2 与 `no_sync` 不兼容 | `LowLevelZeroOptimizer.backward` | 断言失败 | 用户改为 stage 1 或去掉 `no_sync` |
| 未注册 policy 的模型 | `get_autopolicy` | `NotImplementedError` 并列出支持模型 | 用户提供自定义 policy |

## 关键机制与设计取舍

### 机制：一维世界如何展开为进程网格

先看这段机制要回答的问题：一个 `world_size` 如何在不重复推导 rank 的前提下，同时服务 dp、pp、tp、sp 和 HSDP 五种组？

```mermaid
flowchart TD
  accTitle: 进程网格如何由世界大小生成
  A([世界大小与并行度]):::entry --> B{乘积等于世界大小}:::core
  B -->|否| X([构造时断言失败]):::danger
  B -->|是| C[rank 展开为坐标]:::core
  C --> D[沿轴生成通信组]:::core
  D --> E{是否启用 HSDP}:::warn
  E -->|是| F[再分 shard 组]:::async
  E -->|否| G([返回通信组]):::ok
  F --> G
```

`ProcessGroupMesh` 用 ndarray 式的 `shape` 与 `unravel` 把 rank 变成坐标，再沿指定轴枚举所有基础坐标，用笛卡尔积生成同组 rank；组按排序后的 rank 元组缓存，所有 rank 按相同顺序调用 `dist.new_group`。插件中的 HSDP 进一步把 dp 与 sp 轴合并成 `mixed_dp_group`，再按 `hsdp_shard_size` 切成 shard 组与 replica 组，先在 shard 组 reduce-scatter，再在 replica 组 all-reduce。

`colossalai/cluster/process_group_mesh.py` 的 `create_group_along_axis`（节选，注释为讲解补充）：

```python
# 固定其它轴，只沿目标轴展开；笛卡尔积的顺序在所有 rank 上一致
reduced_shape = list(self._shape)
for ax in axis:
    reduced_shape[ax] = 1

for base_coord in itertools.product(*[range(s) for s in reduced_shape]):
    coords_in_group = ProcessGroupMesh.get_coords_along_axis(base_coord, axis, indices_at_axis)
    ranks_in_group = tuple(ProcessGroupMesh.ravel(coord, self._shape) for coord in coords_in_group)
    # new_group 是集体调用，所有 rank 必须按相同顺序创建同一批组
    group = self._get_group(ranks_in_group, backend=backend)
    if self._rank in ranks_in_group:
        target_group = group
return target_group
```

这种设计把拓扑变成纯数据，算法只拿组，不再算 rank。代价是启动时要建所有组，且创建顺序必须全局一致；`_get_group` 排序并缓存，正是为防止不同 rank 以不同顺序建组造成死锁。更简单的替代是只支持单个 DP 组。

### 机制：策略驱动的模型替换

读图目标：一次模型改写如何由配置、策略描述与模块工厂共同决定。

```mermaid
classDiagram
  accTitle: 模型策略的数据结构与依赖
  class ShardConfig {
    +enable_tensor_parallelism
    +tensor_parallel_process_group
    +pipeline_stage_manager
  }
  class Policy {
    <<abstract>>
    +module_policy()
    +get_held_layers()
    +get_shared_params()
  }
  class ModulePolicyDescription {
    +attribute_replacement
    +param_replacement
    +sub_module_replacement
    +method_replacement
  }
  class SubModuleReplacementDescription {
    +suffix
    +target_module
    +kwargs
  }
  class ParallelModule {
    <<abstract>>
    +from_native_module()
  }
  class ModelSharder {
    +shard()
  }
  ModelSharder ..> Policy
  ModelSharder ..> ShardConfig
  Policy ..> ModulePolicyDescription
  ModulePolicyDescription o-- SubModuleReplacementDescription
  SubModuleReplacementDescription ..> ParallelModule
```

`Policy` 的数据结构决定了一次模型改写能表达什么。`ModulePolicyDescription` 把“属性替换、参数替换、子模块替换、方法替换”放在同一描述里，其中子模块替换由 `SubModuleReplacementDescription` 指向一个 `ParallelModule` 工厂。类型上，`target_module` 标注为 `Union[ParallelModule, BaseLayerNorm]`，但真正的工厂调用发生在运行时；是否支持某个 `suffix` 取决于模型结构和 policy，类型系统无法提前检查。`ShardConfig` 负责把 tp 组、sp 组、stage manager 与优化开关传给 policy；`PipelineStageManager` 决定 `get_held_layers()` 的切片边界。

`colossalai/shardformer/policies/_llama_tf4.py` 的 `LlamaPolicy.module_policy`（节选，注释为讲解补充）：

```python
if self.shard_config.enable_tensor_parallelism:
    # 注意力头数必须能被 TP 整除，否则每个 rank 分到的头数不合法
    assert num_q_heads % tp_size == 0
    num_q_heads //= tp_size

    decoder_attribute_replacement = {
        "self_attn.hidden_size": self.model.config.hidden_size // tp_size,
        "self_attn.num_heads": num_q_heads,
    }
    policy[LlamaDecoderLayer] = ModulePolicyDescription(
        attribute_replacement=decoder_attribute_replacement,
        sub_module_replacement=[
            # 列并行切输入维度，行并行切输出维度，二者配合完成一次完整矩阵乘
            SubModuleReplacementDescription(suffix="self_attn.q_proj", target_module=Linear1D_Col),
            SubModuleReplacementDescription(suffix="self_attn.o_proj", target_module=Linear1D_Row),
        ],
    )
```

这种“策略表 + 通用遍历器”让新增模型只需补 policy，不必复制调度代码。代价是上游模型类名、子模块命名与 forward 签名变化时，policy 和方法替换要跟着改；更简单是为单一模型手写并行层。

### 机制：流水线执行中的梯度同步边界

读图目标：微批梯度在哪个边界被延迟，又在哪里统一同步。

```mermaid
flowchart TD
  accTitle: 流水线一次执行中的梯度同步边界
  A([流水线执行入口]):::entry --> B[关闭自动同步]:::core
  B --> C[调度器执行全部微批]:::async
  C --> D{微批是否全部完成}:::core
  D -->|否| C
  D -->|是| E{开关允许同步}:::core
  E -->|否| H([返回结果]):::ok
  E -->|是| F[同步共享与 SP 梯度]:::core
  F --> G[同步 DP 梯度一次]:::core
  G --> H
```

流水线的每个微批都会产生梯度；如果 backward 时自动 all-reduce，通信次数会按微批数放大。`HybridParallelPlugin.execute_pipeline` 的办法是先关闭自动同步，让所有微批在本地累积，待整个调度结束后再按组同步一次。这个边界依赖多个开关同时成立：`optimizer.no_sync()` 或 `model.no_sync()` 关闭自动归约；`forward_backward_step` 结束后检查 `require_grad_sync` 与优化器状态，若仍在累积或处于 `no_grad` 就直接返回；只有正常训练步才继续同步。`HybridParallelZeroOptimizer` 的 DP 同步走优化器，AMPOptimizer/NaiveOptimizer 走模型的 `sync_dp_grads`，因此分支不能合并。

`colossalai/booster/plugin/hybrid_parallel_plugin.py` 的 `execute_pipeline`（节选，注释为讲解补充）：

```python
ctx = optimizer.no_sync() if isinstance(optimizer, HybridParallelZeroOptimizer) else model.no_sync()

with ctx, model._hook_context():
    # 调度器内部的所有微批都只累积梯度，不做 DP 归约
    outputs = self.scheduler.forward_backward_step(
        model, data_iter, criterion, optimizer, return_loss, return_outputs
    )

# 梯度累积或只做前向时，不在这里同步，交给外层上下文结束时的统一逻辑
if (
    not torch.is_grad_enabled()
    or model.require_grad_sync == False
    or (isinstance(optimizer, HybridParallelZeroOptimizer) and optimizer.require_grad_sync == False)
):
    return outputs

model.sync_shared_params()
model.sync_sp_grads()
if isinstance(optimizer, HybridParallelZeroOptimizer):
    optimizer.sync_dp_grads()
else:
    model.sync_dp_grads()
return outputs
```

这个设计把“何时同步”从循环里拿出来，换来每步一次 DP 通信；代价是调用方不能在 `execute_pipeline` 内再做一次 all-reduce，否则重复。更简单的替代是每个微批都同步，代码直观但通信更贵。

### 机制：ZeRO 的分片梯度与参数物化

读图目标：反向、分片梯度、参数更新与 all-gather 的先后顺序。

```mermaid
sequenceDiagram
  accTitle: ZeRO-2 的梯度分片与参数物化
  participant B as 反向阶段
  participant G as 梯度桶
  participant P as 进程组
  participant O as 本地优化器
  participant W as 工作参数
  B->>G: 写入完整梯度
  G->>P: reduce-scatter
  P-->>G: 返回本 rank 分片
  G-->>O: 更新本地分片
  O->>W: 写回工作参数分片
  O->>P: all-gather
  P-->>W: 还原完整参数
```

ZeRO 的 `step` 同时维护两套参数：工作参数参与前向/反向，master 参数参与优化器更新。反向结束时只有本 rank 的梯度分片是权威状态，所以优化器只更新本地分片；随后用 all-gather 把更新后的工作参数还原成完整形状，供下一次前向使用。

`colossalai/zero/low_level/low_level_optim.py` 的 `step`（节选，注释为讲解补充）：

```python
# 只把本 rank 拥有的梯度分片交给优化器，其他分片不在本地
grad_store = self.pid_to_grad_store[id(working_param)]
grads = grad_store.get_partitioned_gradients_by_param_id(group_id, id(working_param))
grad_index = 0 if self._partition_grads else grad_store.local_rank
grad = grads[grad_index]

# 更新本地 master 分片，随后写回工作参数分片
self.optim.step()

# 把所有 rank 的工作参数分片拼回完整形状；顺序必须与注册参数时一致
handle = all_gather_into_flat_tensor_nd(padded_working_param, param_to_gather, pg, async_op=self._overlap_allgather)
if self._overlap_allgather:
    set_all_gather_handle(working_param, handle)
```

关键取舍是“用通信换显存”：stage 2 的 reduce-scatter 让梯度显存按 DP 规模下降，但每次 step 后必须 all-gather 参数；stage 1 保留完整梯度，通信接近 DDP，节省的是优化器状态。两者都要求 bucket 顺序一致，否则拼接会错位。

## 实践建议与设计启示

### 最小接入：从安装到一次 step

下图把上手里的文件和调用顺序串起来：启动器只负责拉起进程，插件选择并行策略，`boost` 完成包装，随后根据有没有流水线走不同的训练循环分支。

```mermaid
flowchart TD
  accTitle: 从启动到一次参数更新的接入路径
  A([torchrun 启动]):::entry --> B[启动入口初始化]
  B --> C[构造 Plugin]
  C --> D[准备数据加载器]
  D --> E[打包模型与优化器]
  E --> F{是否流水线}:::core
  F -->|是| G[流水线执行]:::ok
  F -->|否| H[普通前向与反向]:::ok
```

最小可运行骨架基于 `examples/language/llama/smoke_test.py` 和 3D 插件测试，下面是**简化示意**（省略真实模型配置与日志）：

```python
import torch
import torch.distributed as dist
import colossalai
from colossalai.booster import Booster
from colossalai.booster.plugin import HybridParallelPlugin

colossalai.launch_from_torch()

plugin = HybridParallelPlugin(
    tp_size=2,
    pp_size=2,
    zero_stage=1,
    precision="bf16",
    num_microbatches=4,
)
booster = Booster(plugin=plugin)

# 自定义数据集需实现 __len__ 与 __getitem__
dataloader = plugin.prepare_dataloader(dataset, batch_size=8, drop_last=True)
model, optimizer, criterion, dataloader, _ = booster.boost(model, optimizer, criterion, dataloader)

for batch in dataloader:
    if plugin.enable_pipeline_parallelism:
        # 流水线场景必须走 execute_pipeline，不能直接 model(...) 后 loss.backward()
        outputs = booster.execute_pipeline(iter([batch]), model, criterion, optimizer, return_loss=True)
        loss = outputs["loss"]
    else:
        loss = criterion(model(**batch), batch)
        booster.backward(loss, optimizer)
    optimizer.step()
    optimizer.zero_grad()

dist.destroy_process_group()
```

安装按 README：`pip install colossalai`，或设置 `BUILD_EXT=1` 预编译 CUDA 扩展。启动用 `torchrun --nproc_per_node=8 train.py`；仓库自带 CLI 的 `colossalai run` 会生成 `torchrun` 命令，并支持 hostfile 与 SSH 多机。

### 部署边界：两节点八卡时的进程与通信

```mermaid
flowchart TD
  accTitle: 两节点八卡部署的进程与通信边界
  subgraph N0[节点 0 四卡]
    A[4 个 GPU 进程]:::core
  end
  subgraph N1[节点 1 四卡]
    B[4 个 GPU 进程]:::core
  end
  T([torchrun 控制器]):::entry --> A
  T --> B
  A <--> C[(NCCL 进程组)]:::store
  B <--> C
  A --> D[(共享检查点目录)]:::store
  B --> D
```

部署时，`torchrun` 只在每个节点拉起本地进程并注入 rank 环境变量，跨节点通信由 `torch.distributed` 进程组完成。节点内可以走 NVLink/PCIe，节点间走 InfiniBand 或以太网；TP 组尽量放在节点内、PP 与 DP 跨节点，是网格轴顺序与 rank 映射可以配合调优的地方。检查点目录需要所有写 rank 可见；在 ZeRO 或流水线插件下，`state_dict` 可能包含集合通信，不能只让主 rank 进入保存函数。

### 选型决策：先问是否需要切模型

```mermaid
flowchart TD
  accTitle: 并行插件的选择条件
  A([先看是否要切模型]):::entry --> B{需要流水线 PP}
  B -->|是| C[混合并行插件]:::ok
  B -->|否| D{需要异构卸载}
  D -->|是| E[Gemini 插件]:::ok
  D -->|否| F{需要分片优化器}
  F -->|是| G[低层 ZeRO 插件]:::ok
  F -->|否| H[DDP 插件]:::ok
```

只用数据并行选 `TorchDDPPlugin`；需要 ZeRO-1/2 选 `LowLevelZeroPlugin`；需要按 chunk 做静态或自动 CPU 卸载选 `GeminiPlugin`；需要流水线 PP，或 PP 与 TP/ZeRO 组合时选 `HybridParallelPlugin`。先保证模型能放下，再看通信是否值得。

### 排障路径：按症状分流

```mermaid
flowchart TD
  accTitle: 训练异常的分流检查
  A([出现异常]):::entry --> B{卡在哪一步}:::core
  B -->|启动挂起| C[查网格整除与端口]:::warn
  B -->|显存不足| D[查 ZeRO 与切分]:::warn
  B -->|梯度不更新| E[查同步上下文]:::warn
  B -->|加载失败| F[查权重名与严格模式]:::warn
  C --> G([最小两卡复现]):::ok
  D --> G
  E --> G
  F --> G
```

| 可观察症状 | 先检查什么 | 下一步 |
| --- | --- | --- |
| 启动后卡在 rendezvous 或 `new_group` | 所有 rank 的 master 端点、`world_size`、网格整除、组创建顺序 | 用 2 卡复现，打印 `pg_mesh.shape` 与各组 rank |
| 反向或 step 时 OOM | `zero_stage`、`offload` 比例、`pp_size` 与 `num_microbatches`、`hsdp_shard_size` | 先降微批数，再开 ZeRO-2 或 CPU offload |
| loss 正常但参数不变 | 是否在 `no_sync` 上下文内调用 `step`、是否用了 `no_grad`、是否触发溢出 | 检查 `require_grad_sync` 与 loss scale，确认 `step` 不在上下文内 |
| 加载检查点缺 key 或形状不符 | 保存时的插件与当前插件是否一致、`strict` 取值、是否 sharded 目录 | 用同一插件重新加载；只缺部分权重时再显式 `strict=False` |
| 参数在 rank 间不一致 | 是否所有 rank 都进入 `state_dict`、bucket 顺序、all-gather 是否等待完成 | 单步后比较各 rank 完整参数；检查 `overlap_allgather` 的等待点 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 多种并行策略共享一个训练循环 | 用能力接口把策略从主流程剥离 | 插件接口可缩小为 `configure` 与 `checkpoint` 两个方法 | 两个假插件分别声明控制/不控制精度，检查包装次数 |
| rank 拓扑与算法分离 | 用坐标网格生成组，组按确定顺序创建 | 组数量或轴顺序按集群拓扑调整，但保持全局一致 | 2 卡/4 卡断言每组 rank 集合与 `world_size` 乘积 |
| 模型结构知识集中在 policy | 把模块替换描述成数据表 | 上游模型升级时更新 policy，不把逻辑写进调度器 | 断言替换后的层类型、形状与切层数量 |
| 梯度同步边界显式 | 调度期间累积，调度结束统一归约 | 自研调度器可把同步交给优化器 wrapper | 记录同步调用次数，4 微批应为 1 次 |
| 检查点随插件变化 | 异步写前先 flush，错误聚合后抛出 | 小项目可改为同步保存，但保留显式 flush 点 | 注入一个失败 writer，确认下一次保存前抛错且状态清空 |

### 已知边界与简化建议

- **版本与设备**：README 标明 Linux 支持，CUDA 与 Ascend NPU 是当前主线目标；`HybridParallelPlugin.supported_devices()` 也返回 `cuda`、`npu`。CPU 上的完整混合并行不在本文结论范围内，材料未说明。
- **没有自动容错**：`execute_pipeline` 和 ZeRO 优化器只处理本步的梯度与溢出；节点故障、进程崩溃后的自动重启需要外部弹性调度器，源码未提供。
- **流水线限制**：`pp_size > 1` 时 `zero_stage` 只能是 0 或 1，且必须提供 `num_microbatches` 或 `microbatch_size`；`no_sync` 不能与 ZeRO-2 同用。把训练循环直接改成 `model(...)` 会绕过调度器，导致流水线不执行。::warning[ZeRO-2 与流水线并行不能同用]
- **可以简化的部分**：只做单机数据并行时，不需要网格与策略插件，直接用 PyTorch DDP 即可；只需要优化器分片时，`LowLevelZeroPlugin` 比完整的 `HybridParallelPlugin` 更直白。迁移到自研系统时，优先复刻“能力声明 + 显式同步边界 + 所有 rank 参与检查点”三条，而不是一次搬完所有并行策略。

## 参考来源

### 相关高星 GitHub 仓库

- [DeepSpeed](https://github.com/deepspeedai/DeepSpeed)：对照 ZeRO 的另一种工程实现，尤其是 stage 1/2 的梯度与优化器状态管理。
- [Megatron-LM](https://github.com/NVIDIA/Megatron-LM)：对照张量并行、流水线并行与分布式检查点的实现边界。

### 相关深度文章与官方资料

- [Colossal-AI: A Unified Deep Learning System For Large-Scale Parallel Training](https://arxiv.org/abs/2110.14883)：理解 Colossal-AI 最初的统一接口与并行训练设计目标。
- [ZeRO: Memory Optimizations Toward Training Trillion Parameter Models](https://arxiv.org/abs/1910.02054)：理解 ZeRO 为何切分优化器状态与梯度，以及它换来的通信代价。
- [GPipe: Efficient Training of Giant Neural Networks using Pipeline Parallelism](https://arxiv.org/abs/1811.06965)：理解流水线微批调度的基本假设与吞吐来源。
- [PyTorch Elastic Torchrun](https://docs.pytorch.org/docs/2.16/elastic/run.html)：核对 `torchrun` 的进程启动、rank 环境变量与弹性参数。
- [Colossal-AI 官方文档](https://colossalai.org/)：核对安装、快速示例、并行概念与 Gemini 等上层用法。
