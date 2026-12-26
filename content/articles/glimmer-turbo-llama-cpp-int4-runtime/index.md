---
slug: glimmer-turbo-llama-cpp-int4-runtime
title: glimmer-turbo：把 30B INT4 模型压进 24 GB 的 llama.cpp 补丁栈
summary: 拆解 glimmer-turbo 如何用四个补丁把 Muse Glimmer 1.5 30B 的 Q4_K 权重压成 133 字节 Q4_U、用无损草稿树与融合 CUDA 内核在 RTX 3090 上提速，并解释其边界与可迁移设计。
topics:
- open-source
tags:
- llm-inference
- speculative-decoding
- cuda
- kv-cache
- llama-cpp
language: zh
status: published
access: free
published_at: 2026-12-26
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/nevermindnilas/glimmer-turbo
  references: []
  generated_at: 2026-12-26T01:36:55.919Z
---

# glimmer-turbo：把 30B INT4 模型压进 24 GB 的 llama.cpp 补丁栈

## 核心结论

- **它不是新的推理引擎，而是固定版本 llama.cpp 的补丁栈**：主补丁处理紧凑 INT4、融合 CUDA 算子与无损草稿树，另外三个补丁分别处理长上下文注意力调度、无掩码注意力与服务器缓存；`install.sh` 负责拉取固定提交并构建，`run.sh` 固定关键开关。
- **最关键的存储改动是 `GGML_TYPE_Q4_U` 式的运行时类型替换**：仅当 256 个权重共用一套 scale/min 时，才把 144 字节的 Q4_K 块改写成 133 字节的 Q4_U，并直接喂给 INT4 Tensor Core；不满足条件就回退原格式。
- **草稿树只改变速度，不改变目标分布**：先决定是否画子节点、再从草稿分布 `q` 抽中它，验证端按 `min(1, p/q)` 接受，否则从残差分布抽样；草稿树估算模型只参与选路，不参与最终分布修正。
- **显存和长上下文收益来自“少存”而不是“多算”**：无掩码注意力用 `kv_pos` 与 `q_pos` 在 GPU 内现算可见性，树验证用祖先位图生成掩码，聊天缓存只保留共享系统提示对应的检查点。
- 仓库 README 在 RTX 3090、i7-13700K、CachyOS 上报告：总生成速度 192 tok/s，对比 stock 的 113 tok/s，服务显存 17,688 MiB 对 19,150 MiB；这些是作者自测数据，单次运行仍有 5% 到 10% 波动。

## 背景

Muse Glimmer 1.5 30B 带 DFlash2 草稿器，在 24 GB 卡上跑满上下文时，权重、KV 缓存与草稿模型会同时争显存。作者不重写推理栈，而是把优化固化成补丁：固定 `llama.cpp` 提交，安装时应用四个 patch，再用 `llama-server` 提供网页与 OpenAI 兼容接口。

读取这份仓库时，最容易误解的一点是“patch 里的模型代码”。`patches/glimmer-turbo.patch` 超过一万行，但它并不是独立实现，而是对 `ggml`、`src/models`、`common`、`server` 的增量修改；理解它的入口是补丁栈与运行时边界，而不是某个单文件。

| 补丁 | 作用面 | 核心职责 | 默认开关 |
| --- | --- | --- | --- |
| `patches/glimmer-turbo.patch` | `ggml`、`src/models`、`common`、`server` | Q4_U 加载、U4 内核、小算子融合、DFlash2 与草稿树、采样、KV 树提交 | 核心开关随编译进入 |
| `patches/glimmer-w8-attn.patch` | `ggml/src/ggml-cuda/smallops.cu` | 长上下文下每个注意力块处理 8 行查询，减少 K/V 重读 | `GLIMMER_ATTN_W8=1` |
| `patches/glimmer-mask-free-attn.patch` | 注意力图、KV cache、CUDA smallops | 用位置数组替代完整 F16 掩码 | `GLIMMER_MASK_FREE=1` |
| `patches/glimmer-chat-cache.patch` | `tools/server` | 多聊天共享系统提示时保留提示缓存与检查点 | `GLIMMER_CHAT_CACHE=1` |

## 系统全景

先定住一个真实用例：开发者在 RTX 3090 上用 coding agent 先后写 LRU cache、改计时器脚本；两个会话共享约四万 token 系统提示，希望切换时不重读全文，并在 24 GB 显存内保持单请求高吞吐。它同时触发装载、草稿树、并行验证与缓存恢复四条路径。

读图目标：看清客户端、`llama-server` 进程、CUDA 显存对象与磁盘模型之间的边界，以及谁依赖谁。

```mermaid
flowchart TD
  accTitle: 本地推理服务的运行边界
  subgraph Client[调用侧]
    C([HTTP 客户端或网页]):::entry
  end
  subgraph Host[本机 llama-server 进程]
    S[OpenAI 接口与槽位]:::core
    T[草稿与验证循环]:::core
  end
  subgraph GPU[RTX 3090 显存]
    K[CUDA 小算子与 U4]:::core
    V[(KV 缓存与工作区)]:::store
  end
  subgraph Disk[模型目录]
    G[(目标 GGUF)]:::store
    D[(草稿 GGUF)]:::store
  end
  C --> S --> T
  T --> K
  K --> V
  G --> K
  D --> T
```

客户端只依赖 HTTP 接口，`llama-server` 持有会话与采样状态，CUDA 层持有权重、KV 缓存和临时工作区，磁盘只提供 GGUF 文件。这个划分把“调度/采样”和“数值内核”隔开：改草稿策略不必碰 CUDA 布局，改内核也不必理解服务器槽位。

| 子系统 | 组件 | 调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 构建与启动 | 固定版本与补丁栈 | 开发者执行 `install.sh` | 固定 `LLAMA_COMMIT`、四个 patch、模型 SHA256 → 可执行文件与模型文件 | `.glimmer-turbo`、`build.log`、`models/` | `versions.env`、`install.sh` |
| 构建与启动 | 启动器与基准 | 开发者执行 `run.sh`、`bench.py` | 环境变量与参数 → 服务进程、`timings` 指标 | `SPEC_TREE_*`、日志、`bench/results/*.json` | `run.sh`、`bench/bench.py` |
| 权重与算子 | 模型加载与 Q4_U 转换 | `llama_model_loader` | Q4_K 张量 → Q4_U 张量或保留 Q4_K | 映射文件、量化中的 staging 缓冲 | `src/llama-model-loader.cpp`、`src/llama-q4u.h` |
| 权重与算子 | U4 与小算子 CUDA 层 | `ggml` 后端调度器 | 计算图节点 → 融合内核与激活、KV 写回 | GPU 缓冲、KV 单元 | `ggml/src/ggml-cuda/u4.cu`、`smallops.cu` |
| 推测解码 | 草稿树构建器 | `common_speculative_draft` | DFlash2 lattice、采样选项 → `common_draft_tree` | 历史匹配表、RNG、草稿节点 | `common/spec-tree.cpp`、`common/speculative.cpp` |
| 推测解码 | 验证与提交 | `server-context` 槽位循环 | 树批次与 logits → 接受路径、提示推进 | 采样器 RNG、KV 单元、槽位提示 | `common/sampling.cpp`、`tools/server/server-context.cpp` |
| 上下文缓存 | 共享提示缓存 | 槽位调度器 | 新请求 token 序列 → 复用前缀或检查点 | 内存/磁盘提示缓存、检查点 | `tools/server/server-slot-sched.cpp` |

这四个子系统的边界对应四种故障域：构建失败只污染源码树与日志，内核不匹配只让快路径回退，草稿错误只影响速度或触发断言，缓存策略错误则让“共享系统提示”退化为重读提示。若把加载器、内核与草稿器合成一层，任何格式改动都要同时修改调度和采样，回退点也会消失。

### 子系统一：构建与启动

#### 组件：固定版本与幂等补丁

读图目标：看清“摘要相同跳过、摘要不同重放”的条件分支，以及构建与模型校验的共同出口。

```mermaid
flowchart TD
  accTitle: 安装器何时重放补丁
  A([运行 install.sh]):::entry --> B[读取版本与补丁摘要]:::core
  B --> C[(摘要文件)]:::store
  C --> D{摘要一致}:::core
  D -->|是| E[跳过补丁]:::ok
  D -->|否| F[重置并打四个补丁]:::warn
  E --> G[构建并校验模型]:::core
  F --> G
```

用途是把“上游版本、补丁集合、模型文件”变成可重放的构建输入。`install.sh` 按 `versions.env` 拉取固定提交，再把四个补丁拼起来算 SHA256，与 `llama.cpp/.glimmer-turbo` 比对；只有摘要变化才 reset 并重放。摘要比对保护的是“补丁集合整体”而非单个文件；`git reset --hard` 只在摘要变化时执行，因此补丁升级是显式动作，重复安装不会覆盖已打好的源码树。构建失败时脚本把完整输出留在 `build.log`，并提示用更小的 `JOBS`；模型下载用 `.part` 文件加 SHA256 校验，失败后重跑可续传。

`install.sh` 的补丁重放段（节选，注释为讲解补充）：

```bash
sum=$(cat patches/glimmer-turbo.patch patches/glimmer-w8-attn.patch \
  patches/glimmer-mask-free-attn.patch patches/glimmer-chat-cache.patch \
  | sha256sum | cut -d' ' -f1)
if [[ $(cat llama.cpp/.glimmer-turbo 2>/dev/null) != "$sum" ]]; then
  # 摘要变化才重放：固定提交 + 四个补丁，避免重复重置工作树
  git -C llama.cpp reset -q --hard "$LLAMA_COMMIT"
  git -C llama.cpp clean -fdq -e build
  git -C llama.cpp apply --whitespace=nowarn ../patches/glimmer-turbo.patch
  git -C llama.cpp apply --whitespace=nowarn ../patches/glimmer-w8-attn.patch
  git -C llama.cpp apply --whitespace=nowarn ../patches/glimmer-mask-free-attn.patch
  git -C llama.cpp apply --whitespace=nowarn ../patches/glimmer-chat-cache.patch
  echo "$sum" > llama.cpp/.glimmer-turbo
fi
```

**设计与实践**

- **核心设计**：把上游提交、补丁集合与模型文件都当作不可变输入，安装过程只负责物化与校验。
- **不变量**：源码树只能停留在固定提交加四个补丁的状态；摘要变化必须整体重放，否则会重复打补丁或静默覆盖本地改动。
- **迁移实践**：适用于需要给上游打本地补丁的项目；代价是一次完整重置与构建，简单替代是用容器镜像固定产物；最小契约是“产物可追溯到输入摘要”。
- **边界测试**：手工改动 `llama.cpp` 后重跑安装，断言摘要未变时不覆盖本地改动；只改一个补丁后重跑，断言会重置并重新应用四个补丁。

#### 组件：启动器与基准

读图目标：看清启动器如何把“单槽位 + 量化 KV + 草稿器”组合成树快路径，以及不满足时的回退。

```mermaid
flowchart TD
  accTitle: 启动参数如何决定快路径
  A([run.sh]):::entry --> B[设置树参数与批大小]:::core
  B --> C{单请求槽位}:::core
  C -->|是| D[启用 Q8 KV 与草稿树]:::ok
  C -->|否| E[回退普通草稿]:::warn
  D --> F[启动 llama-server]:::core
  E --> F
```

`run.sh` 把快路径的前置条件写进命令行：单槽位 `-np 1`、`-fa on`、q8_0 的 K/V 缓存、`-ngl 999`，并加载 target 与 DFlash2 两个模型；它还导出 `SPEC_TREE_N=32` 与 `SPEC_TREE_GROW=0.01,0.5,0.8,0.1`，设置草稿树上限与分阶段生长阈值。`-np 1` 不是性能偏好，而是树提交与缓存策略的前提：树验证要求一个批次里只有一个序列，服务器才允许用 `seq_keep_batch` 按单元保留路径；多槽位时 `use_tree` 直接失败，回到线性草稿。`bench/bench.py` 从 `timings` 取 `predicted_n`、`predicted_ms`、`draft_n_accepted`，用 `predicted_n - draft_n_accepted` 估算步数，只衡量生成阶段。

`run.sh` 的启动核心（节选，注释为讲解补充）：

```bash
export SPEC_TREE_N=32 SPEC_TREE_GROW=0.01,0.5,0.8,0.1
export LLAMA_ARG_BATCH=${LLAMA_ARG_BATCH:-1536}
# 单槽位、q8_0 KV、FlashAttention 与 DFlash2 草稿器共同启用树快路径
exec "$BIN" -m "$MODELS/$TARGET" -ngl 999 -fa on -np 1 \
  -c "${CTX:-262144}" -ctk q8_0 -ctv q8_0 \
  --model-draft "$MODELS/$DRAFT" -ngld 999 \
  --spec-type draft-dflash --spec-draft-n-max "${DMAX:-15}" \
  --jinja --temp 1.0 --top-p 0.95 --top-k 64 \
  --host 127.0.0.1 --port "${PORT:-8080}" \
  --alias muse-glimmer-1.5-30b --chat-template-kwargs "$DATE_KW" "$@"
```

**设计与实践**

- **核心设计**：把“树可用”的前提写成启动参数，让快路径在入口处显式开关，而不是在运行时猜测。
- **不变量**：树路径只在单槽位、上下文余量足够、目标与草稿都支持按单元截断且无合成概率时启用，否则错误提交树分支；`run.sh` 进一步固定了 FlashAttention 与 q8_0 KV。
- **迁移实践**：适用于同一服务既要兼容通用配置又要启用专用快路径的场景；代价是参数组合变多，简单替代是单独提供一份专用启动脚本；最小契约是快路径必须在运行时再次自检。
- **边界测试**：用 `-np 2` 启动并发送并发请求，断言 `use_tree` 为假、返回 0 个树节点，且生成结果仍正常；再用 `TREE=0` 启动，断言不导出 `SPEC_TREE_*`。

**设计与实践（构建与启动子系统）**

- **分工**：安装器保证“代码与模型从哪来”，启动器保证“运行时在什么条件下启用哪条路径”；前者是离线状态，后者是进程级状态。
- **共同保证**：同一组 `versions.env` 与参数可以重建出同一套服务和模型，且快路径失败时仍有可运行的线性路径。
- **取舍**：宁可安装慢、参数多，也要让用户能重建和回退；这是可复现优先于开箱即用。
- **迁移实践**：适用于把研究型补丁交付给非作者用户的场景；代价是安装时间与参数认知成本，简单替代是预编译二进制加单一配置；最小契约是“输入可追溯、开关可回退、日志可定位”。
- **边界测试**：在不改补丁的情况下删掉模型文件重跑安装，断言模型重新下载并校验；改 `CTX` 启动，断言树开关与 KV 类型仍符合预期。

### 子系统二：权重与算子

#### 组件：模型加载与 Q4_U 转换

读图目标：看清 Q4_K 张量被接受或拒绝的判定顺序，以及替换发生在哪个阶段。

```mermaid
flowchart TD
  accTitle: 加载器如何选择 Q4_U
  A([读取 Q4_K 权重]):::entry --> B{GPU 与矩阵乘}:::core
  B -->|否| F[保留 Q4_K]:::warn
  B -->|是| C{每个块都均匀}:::core
  C -->|否| F
  C -->|是| D{后端支持 Q4_U}:::warn
  D -->|否| F
  D -->|是| E[(写为 Q4_U 133 字节)]:::store
  E --> G([交给 CUDA 算子]):::ok
```

加载器解决的是“文件里的 Q4_K 块能否用更小的运行时布局表示”。它只在同时满足四个条件时替换类型：张量用于 `GGML_OP_MUL_MAT`、位于 GPU 缓冲、后端支持 Q4_U、该张量所有 Q4_K 块都满足“8 个 scale 全为 1 且 8 个 min 相等”。任何一项失败都保留 Q4_K，因此旧卡或非均匀权重不会进入不支持的布局。判定发生在张量元数据创建阶段，早于真正的数据加载；随后 `load_q4u` 按“16 行一组”重排 256 个权重，把重排后的 nibble、`d`/`dmin` 和 `m` 分别写入布局的三段区域。`can_be_q4u` 会完整扫描每个块，mmap 模式直接看映射内存，非 mmap 模式分块读文件；这意味着“能换成 Q4_U”是数据依赖的事实，不是模型名决定的。

`src/llama-model-loader.cpp` 中的 `create_tensor` 类型替换门（节选，注释为讲解补充）：

```cpp
if (t_meta->type == GGML_TYPE_Q4_K && op == GGML_OP_MUL_MAT && !no_alloc &&
        !files.empty() && !scale_meta && buft_dev &&
        ggml_backend_dev_type(buft_dev) == GGML_BACKEND_DEVICE_TYPE_GPU &&
        buft == ggml_backend_dev_buffer_type(buft_dev) && q4u_enabled()) {
    ggml_tensor t_q4u = *t_meta;
    t_q4u.type  = GGML_TYPE_Q4_U;
    t_q4u.nb[0] = ggml_type_size(GGML_TYPE_Q4_U);
    t_q4u.nb[1] = ggml_row_size(GGML_TYPE_Q4_U, t_q4u.ne[0]);
    t_q4u.nb[2] = t_q4u.nb[3] = t_q4u.nb[1]*t_q4u.ne[1];
    if (weight_buft_supported(hparams, &t_q4u, nullptr, op, buft, buft_dev) &&
            can_be_q4u(require_weight(t_meta->name))) {
        *t_meta = t_q4u; // 只有后端支持且所有块均匀时才替换类型
    }
}
```

**设计与实践**

- **核心设计**：用“运行时私有类型”把格式转换限制在加载期，计算图只看到统一的 `mul_mat` 接口。
- **不变量**：Q4_U 张量必须满足 16 行对齐、133 字节块布局和后端能力检查；不满足就保持 Q4_K，否则非均匀块会按一套 scale 算出偏差。
- **迁移实践**：适用于自定义权重格式但不想改图执行器的场景；代价是首次加载要扫描并按 16 行重排，简单替代是离线转换 GGUF；最小契约是“类型替换可回退、布局与标量语义可独立验证”。
- **边界测试**：构造一个 16 行张量，其中只有一个 256 元素块把某个 scale 改成非 1，断言 `can_be_q4u` 返回假且张量仍为 Q4_K；再把所有块改为均匀，断言加载后 `ggml_nbytes` 按 133 字节计算。

#### 组件：U4 与小算子 CUDA 层

读图目标：看清计算图节点如何经过模式匹配进入融合内核，以及匹配失败时如何退回普通节点。

```mermaid
flowchart TD
  accTitle: 计算图如何落到融合小算子
  A([Transformer 子图]):::entry --> B[图匹配器扫描连续节点]:::core
  B --> C{模式匹配}:::core
  C -->|否| D[回退普通 ggml 节点]:::warn
  C -->|是| E[融合注意力与归一化]:::ok
  E --> F[融合 Q4_U 矩阵乘]:::ok
  F --> G[CUDA 执行并写回]:::async
  D --> G
  G --> H([更新 KV 与激活]):::store
```

这一层负责两件事：用 INT4 Tensor Core 完成 Q4_U 矩阵乘，并把 Transformer 的非矩阵部分融合成更少的 kernel。`smallops.cu` 的匹配器沿图游走，跳过 reshape/view 等零成本节点，只有“输入输出不重叠、内部节点只被本模式使用、输出不是图输出”时才融合；任何条件不满足就返回 0，让调度器逐个执行原节点。Q4_U 矩阵乘把权重 nibble 当作 INT4 `m16n8k64` 的 A fragment，把激活量化为 12 位或 16 位整数并拆成 3/4 个 nibble 平面作为 B fragment；小算子则把 QKV 归一化、RoPE、Hadamard、Q8_0 KV 写入、FlashAttention 读取、门控与输出投影串成更少的 kernel。U4 侧按列数、是否 SwiGLU、是否带 LoRA 选择不同 `ncg/nt/nw/nv` 模板，并在一次执行中合并多个共享同一激活的矩阵。

`ggml/src/ggml-cuda/u4-kernels.cuh` 中的 INT4 MMA 片段（节选，注释为讲解补充）：

```cpp
template <bool b_signed>
static __device__ __forceinline__ void u4_mma(int (&c)[4], const int4 & a, const int b0, const int b1) {
    if constexpr (b_signed) {
        // 最高位平面带符号，其余平面按无符号累加
        asm("mma.sync.aligned.m16n8k64.row.col.s32.s4.s4.s32 {%0,%1,%2,%3},{%4,%5,%6,%7},{%8,%9},{%0,%1,%2,%3};"
            : "+r"(c[0]), "+r"(c[1]), "+r"(c[2]), "+r"(c[3]) : "r"(a.x), "r"(a.y), "r"(a.z), "r"(a.w), "r"(b0), "r"(b1));
    } else {
        asm("mma.sync.aligned.m16n8k64.row.col.s32.s4.u4.s32 {%0,%1,%2,%3},{%4,%5,%6,%7},{%8,%9},{%0,%1,%2,%3};"
            : "+r"(c[0]), "+r"(c[1]), "+r"(c[2]), "+r"(c[3]) : "r"(a.x), "r"(a.y), "r"(a.z), "r"(a.w), "r"(b0), "r"(b1));
    }
}
```

**设计与实践**

- **核心设计**：把“能不能融合”做成图级模式匹配，而不是在算子内部猜测前后节点。
- **不变量**：融合不得改变依赖关系、内存重叠关系与输出语义；任何不确定都走普通节点，否则会改变结果或引入别名冲突。
- **迁移实践**：适用于固定模型结构、小批量解码的推理器；代价是每适配一种结构都要写匹配器，简单替代是只做单个算子的 kernel 优化；最小契约是“融合失败可回退、输入输出别名安全”。
- **边界测试**：构造一个中间节点被其他分支读取的计算图，断言匹配器拒绝融合；再把输出标记为图输出，断言同样回退且数值与未融合路径一致。

**设计与实践（权重与算子子系统）**

- **分工**：加载器决定“用什么布局存”，CUDA 层决定“怎么用这种布局算”；两边通过 `GGML_TYPE_Q4_U` 与张量元数据连接。
- **共同保证**：只要数据不满足均匀块条件，系统仍能按 Q4_K 正确运行；只要计算图结构不匹配，系统仍能逐个节点执行。
- **取舍**：把性能押在固定模型与结构上，用运行时检查换通用性；不匹配时宁可慢，也不冒险算错。
- **迁移实践**：适用于在固定模型上做深度优化的场景；代价是加载扫描、模板实例化与结构耦合，简单替代是保留通用 Q4_K 路径；最小契约是“布局/能力/图形三重检查都失败可退”。
- **边界测试**：用 `GGML_CUDA_U4_REF=1` 与 `GGML_CUDA_U4_FUSION=0` 跑同一批 token，对照融合路径的 logits 误差；再用非均匀张量验证加载器不进入 Q4_U。

### 子系统三：推测解码运行时

#### 组件：草稿树构建器

读图目标：看清草稿树相关类型之间的所有权、生成与验证关系。

```mermaid
classDiagram
  accTitle: 草稿树相关类型与依赖
  class common_draft_tree {
    +nodes
    +find(v, id)
  }
  class node {
    +id
    +parent
    +depth
    +drawn
    +q
  }
  class common_draft_tree_builder {
    +set_history()
    +build(lat, opt, draw)
  }
  class lattice {
    +data
    +stride
    +n_rows
    +top_k
  }
  class draft_dflash2 {
    +draft()
    +draft_tree()
  }
  class common_sampler {
    +sample_and_accept_tree()
  }
  common_draft_tree *-- node
  common_draft_tree_builder ..> common_draft_tree : 生成
  common_draft_tree_builder ..> lattice : 读取
  draft_dflash2 ..> common_draft_tree_builder : 持有
  common_sampler ..> common_draft_tree : 验证
```

DFlash2 先给出一个 lattice：每块位置保存 top-k 候选与按前驱条件打分的转移分数。`common_draft_tree_builder` 把它扩张成树，供目标模型一次验证。这是一张“结构体与模块映射”的 UML 图：`draft_dflash2` 对应 `common_speculative_impl_draft_dflash2`，`common_sampler` 对应 `sampling.cpp` 中的自由函数 `common_sampler_sample_and_accept_tree`。`common_draft_tree_builder` 以最后采样 token 为根，按“到达概率”从优先队列扩张，直到 `SPEC_TREE_N` 或生长阈值判定停止；节点保存 `id`、`parent`、`depth`、`drawn` 与 `q`，`drawn` 指向从草稿分布抽中的子节点，`q` 是该节点全部候选的草稿概率。约束也分两类：类型上，`parent` 自引用成树，`drawn` 与 `q` 只在有抽样子节点时存在；运行时上，`llama_batch_allocr::init` 会检查父节点下标更小、位置相差 1、序列相同，否则拒绝整个批次。

`common/spec-tree.h` 中节点结构（节选，注释已翻译）：

```cpp
struct common_draft_tree {
    struct node {
        llama_token id     = LLAMA_TOKEN_NULL;
        int32_t     parent = -1; // 父节点下标小于自身
        int32_t     depth  = 0;
        int32_t     drawn  = -1; // 从 q 抽中的子节点，-1 表示无
        std::vector<llama_token_data> q; // 只有存在 drawn 子节点时才保存 q
    };

    std::vector<node> nodes; // 广度优先，nodes[0] 是最后采样出的 token
    bool empty() const { return nodes.empty(); }
    void clear() { nodes.clear(); }
    int32_t find(int32_t v, llama_token id) const;
};
```

**设计与实践**

- **核心设计**：草稿器只产出候选树和 `q`，不决定最终 token；树是“提案”，不是“结果”。
- **不变量**：每个节点的父下标更小、深度递增、同父节点下 token 唯一；`drawn` 存在时 `q` 必须足以复现抽样分布，否则批次或验证会找不到正确路径。
- **迁移实践**：适用于多步候选可结构化表示的场景；代价是保留 `q` 与历史匹配表，简单替代是线性 n-gram 草稿；最小契约是“提案可丢弃、验证方可独立复算”。
- **边界测试**：构造一棵父下标大于子节点或位置不连续的树，断言 `llama_batch_allocr::init` 返回失败；再验证同一父节点重复 token 时 `find` 只命中第一个。

#### 组件：验证、提交与回滚

读图目标：看清树批次从“写 KV”到“按路径保留单元”的提交顺序，以及旁支如何被删除。

```mermaid
flowchart TD
  accTitle: 树批次如何提交为下一轮上下文
  A([目标模型前向]):::entry --> B[按 parent 写树关系]:::core
  B --> C[(为每个节点写 KV 单元)]:::store
  C --> D[采样器沿树找接受路径]:::core
  D --> E{走到叶子或未命中}:::core
  E -->|接受路径| F[按单元保留接受路径]:::ok
  E -->|旁支| G[路径外单元一并删除]:::warn
  F --> H([提示只追加接受 token]):::store
```

树批次把根与所有草稿节点放进同一次前向：每个节点按 `depth` 写位置，按 `parent` 写 `tree_parent`，所以兄弟节点共享位置但属于不同分支。目标模型一次算出全部分布后，采样器从根沿树下行：有 `drawn` 子节点就做拒绝采样，否则按目标分布直接采样，只有结果等于某个子节点时才继续，最终返回一条从根到叶的接受路径。关键约束在提交方式：兄弟节点位置相同，不能按位置 `seq_rm` 截断，树路径必须按“批次下标对应的 KV 单元”保留。`server-context.cpp` 在树模式下调用 `slot.mem.seq_keep_batch(slot.id, spec_i_batch)`，并把接受的 token 插入提示；被拒绝的兄弟节点即使已经算过，也会在这次单元回收中消失。若没有树，则走普通线性草稿的按位置截断；两者不是同一条回滚路径。

`tools/server/server-context.cpp` 中树启用条件与批次写入（节选，注释为讲解补充）：

```cpp
const int32_t n_tree = common_draft_tree_n();
const bool use_tree = n_tree > 0 && slots.size() == 1 &&
    slot.n_ctx - slot.prompt.n_tokens() > n_tree &&
    ctx_tgt_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_PART &&
    ctx_dft_seq_rm_type == COMMON_CONTEXT_SEQ_RM_TYPE_PART &&
    common_speculative_get_synth_probs(spec.get()).empty();
...
const auto & node = spec_tree.nodes[i + 1];
add_ok &= batch.add(this->id, node.id, pos0 + node.depth - 1, true, false);
batch.tokens.back().tree_parent = spec_i_batch[node.parent];
```

**设计与实践**

- **核心设计**：把“生成候选”和“提交状态”分开，目标模型只负责算，采样与 KV 提交决定谁留下。
- **不变量**：树批次中每个节点都必须能追溯到父节点对应的批次单元；提交只能保留接受路径，否则会误删共享位置的兄弟或留下旁支。
- **迁移实践**：适用于批量验证后只保留一条路径的图搜索/束搜索；代价是 KV 必须支持按单元保留，简单替代是每候选单独前向；最小契约是“批次单元标识稳定、提交操作幂等且可回滚”。
- **边界测试**：构造三节点树（根、两个兄弟），接受其中一个兄弟后断言另一个兄弟的 KV 单元被删除、根与接受节点仍在；再用 `-np 2` 断言树模式不启用。

**设计与实践（推测解码子系统）**

- **分工**：DFlash2 与树构建器负责“猜得更准、猜得更宽”，采样器负责“保证分布”，服务器负责“把接受的路径写回状态”。
- **共同保证**：任何草稿策略、树形状或估算模型都只能改变速度；目标模型的输出分布由接受/残差规则与提交路径共同保持。
- **取舍**：用更复杂的树与提交路径换取每步接受更多 token，但把复杂度限制在提案与提交两侧。
- **迁移实践**：适用于有便宜提案器与昂贵验证器的系统；代价是要保存 `q`、提交路径和失败回滚，简单替代是线性推测；最小契约是“提案与验证解耦、拒绝路径可恢复”。
- **边界测试**：把 `q` 故意乘 0.5 后跑统计测试，断言输出分布偏离目标（测试中的 `broken` 控制组应失败）；恢复正确 `q` 后，默认 10 万次试验的卡方检验应通过。

### 子系统四：上下文缓存

#### 组件：共享提示缓存与检查点

读图目标：看清类型之间的所有权关系，以及“检查点”在缓存中的位置。

```mermaid
classDiagram
  accTitle: 共享提示缓存相关类型
  class server_prompt {
    +tokens
    +checkpoints
    +n_system
    +last_user_pos
    +n_first
    +get_shareable_prefix()
  }
  class server_prompt_cache {
    +states
    +limit_tokens
    +keep_shared
    +find_better()
    +load()
  }
  class server_prompt_cache_state {
    +prompt
    +data
  }
  class server_slot_sched {
    +keep_shared
    +select()
  }
  server_prompt_cache_state *-- server_prompt : 包含
  server_prompt_cache *-- server_prompt_cache_state : 持有
  server_slot_sched ..> server_prompt_cache : 查询
  server_prompt_cache ..> server_prompt : 复用
```

Muse Glimmer 有滑动窗口注意力，缓存条目不是整段都能靠 KV 恢复；分叉点之后只能回到检查点。补丁把“可共享前缀”和“检查点”纳入匹配，并让 `keep_shared` 决定是否克隆而不是移交。原版 `llama.cpp` 的提示缓存按“整段提示是否值得保留”决策；多个聊天共享长系统提示时，先到的聊天可能把条目整段移走，后到的聊天只能重读。`server_prompt::get_shareable_prefix` 先算 token 公共前缀；如果请求没有增长到切分点之后，公共前缀就是可复用长度；一旦切分点之后还有新 token，活状态不再能跨聊天共享，只能返回 `get_reuse(...).n_past` 给出的检查点位置。这就是为什么“看起来有四万 token 公共前缀”不一定能全部复用：滑动窗口把可恢复点压缩到了检查点。

`tools/server/server-slot-sched.cpp` 中的可共享前缀计算（节选，注释为讲解补充）：

```cpp
int32_t server_prompt::get_shareable_prefix(const server_tokens & input, bool exact) const {
    const int32_t n = tokens.get_common_prefix(input);
    const bool has_new_tokens = n < (int32_t) input.size();
    if (!exact || n == 0 || (n == n_tokens() && has_new_tokens)) {
        return n;
    }
    // 切分点之后存活状态不可复用，只有检查点能共享
    return get_reuse(n, has_new_tokens, 0, INT32_MAX).n_past;
}
```

**设计与实践**

- **核心设计**：缓存命中不是“比相同 token 数”，而是“比当前 KV 状态真正可复用的前缀”。
- **不变量**：任何恢复都必须落在有效检查点上；被移出或克隆的条目必须保持自己的聊天归属与检查点顺序，否则恢复会错位。
- **迁移实践**：适用于有滑动窗口、分叉会话或检查点的上下文缓存；代价是要维护检查点与缓存归属，简单替代是每次重读系统提示；最小契约是“可复用长度由状态决定、恢复点必须可验证”。
- **边界测试**：让两个会话共享前缀但在中段分叉，断言第二个会话从最近检查点恢复而非从 0 开始；关闭 `GLIMMER_CHAT_CACHE` 后断言回到原版整段规则。

**设计与实践（缓存子系统）**

- **分工**：`server_slot_sched` 决定请求与槽位的匹配，`server_prompt_cache` 决定条目留存与恢复，检查点决定 SWA 下真正能复用多少。
- **共同保证**：共享长系统提示的多个聊天不会被一次切换全部清空；缓存淘汰与克隆都不会改变模型输出，只改变重读量。
- **取舍**：用更多缓存占用换聊天切换延迟；默认只对带滑动窗口的模型启用，避免无谓占用。
- **迁移实践**：适用于多会话共享前缀的服务；代价是缓存占用与磁盘隐私风险，简单替代是关闭共享保留、接受重读；最小契约是“缓存归属清晰、检查点可恢复、容量可回收”。
- **边界测试**：在 3 个共享前缀的聊天之间循环切换，断言没有缓存越界且每次恢复点不超过最近检查点；把 `GLIMMER_CHAT_CACHE=0` 后重跑，确认行为退回原版。

## 核心运行链路

下面沿用全景图的组件名，从 `run.sh` 启动到一次聊天请求的可见输出，跟踪同一套示例：四万 token 共享系统提示，第一轮写 LRU cache，第二轮切到计时器脚本。

### 链路一：启动与模型装载

读图目标：看清启动参数如何穿过服务器，最终把目标模型与草稿模型分别装入 GPU，以及 Q4_U 分支在哪里发生。

```mermaid
sequenceDiagram
  accTitle: 启动时目标模型与草稿模型如何装载
  participant R as run.sh
  participant S as llama-server
  participant L as 模型加载器
  participant M as 模型文件
  participant C as CUDA 后端
  R->>S: 传入模型与快路径参数
  S->>L: 加载目标模型
  L->>M: 读取 Q4_K 权重
  M-->>L: 返回块数据
  L->>L: 检查均匀块
  alt 均匀且后端支持
    L->>C: 上传 Q4_U 张量
  else 不满足
    L->>C: 上传 Q4_K 张量
  end
  S->>L: 加载 DFlash2 草稿模型
  L-->>S: 两组上下文就绪
```

`run.sh` 只做参数与路径准备，真正的装载在 `llama-server` 初始化时完成。目标模型与草稿模型各自走一遍加载器；Q4_U 的判定在 `create_tensor` 内，草稿模型则还加载 selector 的 `prev/next/hidden` 权重与卷积参数。装载失败时服务器不会进入生成循环，错误会回到启动日志；若 Q4_U 不满足，模型以 Q4_K 继续装载，而不是失败退出。

固定输入来自 `versions.env`（节选，注释为讲解补充）：

```bash
# 只对固定提交打补丁，模型文件用 SHA256 绑定
LLAMA_COMMIT=e922afc6eaafefa3aafe1ef5a806643171b46841
TARGET=Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf
TARGET_SHA=ded20b3bb3e98b9872a53e6e4c59b4b2e4c77d793c9559ac5c534d415addeb91
DRAFT=dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf
DRAFT_SHA=f60ab6dee1087d830cea161e8b9aa0190fe4e1dd857a78caa892aa2664f461d2
```

### 链路二：请求进入与草稿生成

读图目标：看清一次请求如何触发槽位选择、提示缓存、DFlash2 噪声块与草稿树，并明确流水线的同步/异步交接点。

```mermaid
sequenceDiagram
  accTitle: 请求如何触发草稿树与并行验证
  participant C as 客户端
  participant S as 服务器槽位
  participant D as DFlash2 草稿器
  participant T as 目标模型
  participant K as KV 缓存
  C->>S: POST 聊天补全
  S->>S: 选择槽位并恢复提示缓存
  S->>D: 传入锚点与噪声块
  D->>D: 运行噪声块并扩张树
  D-->>S: 返回草稿树与 q
  S->>T: 同一批次前向树节点
  T->>K: 写入各节点 KV
  T-->>S: 返回各节点分布
  S-->>C: 流式返回已接受文本
```

服务器先在槽位里恢复可共享提示，再把当前 token 交给 `common_speculative_draft`。DFlash2 在一个噪声块上取到 lattice 后，`draft_tree` 生成树；服务器把根与草稿节点写入同一批次，按 `parent` 设置树关系。这里存在一个可选的异步交接：`ggml_loopopt() & 64` 未开时，`common_speculative_draft` 可能通过 `queue_tasks.yield_to_queue` 交给队列线程；开时直接在当前线程执行。图中画的是单线程主路径，不展开该线程切换。

`common/speculative.cpp` 中 `draft_tree` 的建树与平铺（节选，注释为讲解补充）：

```cpp
// common_speculative_impl_draft_dflash2::draft_tree
* dp.result_tree = builder.build({ lattice, (size_t) n_embd_dec, n_rows, selector_top_k }, opt,
    [&](const auto &, int32_t, const llama_token *, const float * q, int32_t n) {
        double  u   = std::uniform_real_distribution<double>(0.0, 1.0)(rng);
        int32_t res = -1;
        for (int32_t k = 0; k < n; ++k) {
            if (q[k] > 0.0f) {
                res = k;
                u  -= q[k];
                if (u < 0.0) break;
            }
        }
        return res; // 按 q 抽一个候选，先抽签再交给验证端
    });
for (size_t i = 1; i < dp.result_tree->nodes.size(); ++i) {
    dp.result->push_back(dp.result_tree->nodes[i].id); // 平铺节点供批次写入
}
```

### 链路三：验证、接受到提交

读图目标：看清采样器如何沿树逐节点接受或停止，以及提交时为什么按单元而不是按位置。

```mermaid
sequenceDiagram
  accTitle: 树验证如何提交接受路径并回滚旁支
  participant S as 槽位
  participant T as 目标上下文
  participant P as 采样器
  participant K as KV 缓存
  S->>T: 批次前向树节点
  T-->>S: 返回节点 logits
  S->>P: 按树采样
  loop 每个节点
    P->>P: 接受或残差采样
    alt 命中固定子节点
      P->>P: 继续下一层
    else 未命中
      P->>P: 停止并返回前缀
    end
  end
  P-->>S: 返回接受路径
  S->>K: seq_keep_batch 只保留路径单元
  S->>S: 追加接受 token 并更新提示
```

采样器在每个节点先调用目标采样器得到 `p`，如果该节点有 `drawn` 子节点，就以 `min(1, p/q)` 决定接受草稿 token，否则从 `norm(max(0, p-q))` 抽残差 token；若当前节点没有 `drawn`，则直接按目标分布抽样。无论哪种情况，只有当结果等于某个固定子节点时才继续，否则这条路径到此结束。提交由服务器完成，调用 `seq_keep_batch` 保留接受路径对应的 KV 单元，再推进提示；如果目标模型或草稿模型在检查点恢复路径上，服务器会走另一条带 `spec_ckpt` 的分支，材料未说明其全部状态字段。

`common/sampling.cpp` 中的树接受循环（节选，注释为讲解补充）：

```cpp
// common_sampler_sample_and_accept_tree
for (int32_t v = 0; v >= 0;) {
    path.push_back(v);
    const auto & node = tree.nodes[v];
    const auto id = node.drawn >= 0 ?
        common_sampler_sample_rejection(gsmpl, ctx, idx0 + v, tree.nodes[node.drawn].id, node.q, grammar_first) :
        common_sampler_sample(gsmpl, ctx, idx0 + v, grammar_first);
    common_sampler_accept(gsmpl, id, true);
    result.push_back(id);
    v = llama_vocab_is_eog(vocab, id) ? -1 : tree.find(v, id); // 命中固定子节点才继续
}
```

链路的生命周期可以用下面的状态图概括“缓存条目”而非整个服务器；源码并没有单独的枚举状态机，而是由 `keep_shared`、`states` 列表与检查点结构表达。

```mermaid
stateDiagram-v2
  accTitle: 共享提示缓存条目的生命周期
  [*] --> 缓存中: 保存状态
  缓存中 --> 被命中: 命中可共享前缀
  被命中 --> 已移交: 同一聊天继续
  被命中 --> 已克隆: 另一聊天且分叉较大
  已移交 --> 使用中: 槽位接手
  已克隆 --> 使用中: 从检查点恢复
  使用中 --> 缓存中: 结束后保存
  使用中 --> [*]: 结束不保留
  缓存中 --> 已淘汰: 超限或策略移除
  已淘汰 --> [*]
```

| 状态 | 进入条件 | 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 缓存中 | 状态被保存进内存或磁盘 | 受 `limit_tokens`/磁盘容量限制 | 命中、淘汰、写盘 |
| 被命中 | `get_shareable_prefix` 优于当前最佳 | 必须超过阈值才值得恢复 | 移交或克隆 |
| 已移交 | 同一聊天继续使用该状态 | 原条目被移出缓存 | 进入解码 |
| 已克隆 | 另一聊天共享系统提示但分叉超过 512 token | 原条目必须留在缓存 | 新槽位从克隆恢复 |
| 使用中 | 槽位从克隆或移交获得状态 | 状态归属槽位，结束后才可保存 | 解码、保存回缓存 |
| 已淘汰 | 缓存超限、被替换或显式清理 | 磁盘文件可能保留聊天文本 | 重新读取或删除 |

### 链路四：多聊天切换与缓存命中

读图目标：看清第二个会话到来时，缓存条目是“被移走”还是“被克隆”，以及为什么这能减少重读。

```mermaid
sequenceDiagram
  accTitle: 切换聊天时如何复用共享系统提示
  participant C as 客户端
  participant S as 槽位调度
  participant P as 提示缓存
  participant K as KV 缓存
  C->>S: 新聊天请求
  S->>P: 查找可共享前缀
  P-->>S: 返回最佳条目与检查点
  alt 同一聊天继续
    S->>K: 移交原状态
  else 另一聊天且分叉较大
    S->>P: 克隆旧条目
    S->>K: 从检查点恢复
  else 未命中
    S->>K: 从提示开头重读
  end
  S-->>C: 返回首 token
```

当第二个聊天与第一个共享四万 token 系统提示、但在用户消息处分叉时，`is_other_chat` 返回真，`n_split > 512` 触发克隆；原缓存条目留在列表中，新请求拿一份状态从检查点继续。若两个请求是同一聊天的后续消息，则直接移交原状态；若没有足够可共享前缀，则从提示开头重读，这条路径不会删除旧聊天条目。README 报告 42,000 token 的这类恢复约 1 秒，而从头发送约 24 秒。

`tools/server/server-slot-sched.cpp` 中磁盘候选的恢复门槛（节选，注释为讲解补充）：

```cpp
// server_prompt_cache::load
if (disk && !lora_should_clear_cache(disk->lora, lora_new)) {
    server_prompt_cache_state state;
    // 共享模式下，磁盘候选的可恢复前缀必须比当前最佳多 128 token
    if (disk->load(tokens_new, lcp_best, n_ctx_slot, state, f_keep_best) &&
            (!keep_shared || state.prompt.get_shareable_prefix(tokens_new, true) > lcp_best + 128)) {
        state.prompt.lora = disk->lora;
        lcp_best = state.prompt.tokens.get_common_prefix(tokens_new);
        states.push_back(std::move(state));
        it_found = std::prev(states.cend());
        from_disk = true;
    }
}
```

## 关键机制与设计取舍

### 机制：133 字节的 Q4_U 与 INT4 Tensor Core 乘加

读图目标：看清一个 Q4_K 块在什么条件下变成 Q4_U，以及激活为什么要拆成多个 nibble 平面。

```mermaid
flowchart TD
  accTitle: 一个 Q4_K 块如何变成 Q4_U
  A([256 个 Q4_K 权重]):::entry --> B{8 个尺度均为 1}:::core
  B -->|否| F[保留 144 字节布局]:::warn
  B -->|是| C{最小值是否全相等}:::core
  C -->|否| F
  C -->|是| D[(133 字节 Q4_U 布局)]:::store
  D --> E[激活量化为多个位平面]:::async
  E --> G[INT4 Tensor Core 乘加]:::core
  G --> H([缩放并写回 FP32]):::ok
```

Q4_K 的 256 个权重本来被分成 8 个 32 元素子块，每块有自己的 scale 与 min，再加 12 字节的打包元数据，共 144 字节。均匀块把这 8 套参数退化成一套：所有 scale 为 1，所有 min 相等。补丁此时只保留 128 字节重排后的 nibble、16 组 `d/dmin` 与 16 个 `m`，合计 2128 字节/16 行，即每 256 个权重 133 字节；省下的 11 字节不是压缩算法，而是删除重复元数据。

```cpp
// src/llama-q4u.h, q4u_is_uniform：检查 8 个 scale=1、8 个 min 相等（节选）
for (int64_t i = c*chunk; ok && i < std::min(n_blocks, (c + 1)*chunk); ++i) {
    const uint8_t * s = data + i*Q4K_BLOCK_SIZE + 4;
    const uint32_t  m = s[4] & 63;
    uint32_t v[3];
    memcpy(v, s, sizeof(v));
    constexpr uint32_t all = 0x01010101u;
    if (v[0] != all || v[1] != all*((m >> 4) << 6 | m) || v[2] != all*((m & 15) << 4 | 1)) {
        ok = false; // 任意一个子块不满足就整体退回 Q4_K
    }
}
```

- **数值边界**：权重 4 位、激活默认 12 位，拆成 3 个 nibble 平面做 `m16n8k64`；最高平面按有符号、其余按无符号累加，int32 和满足 `|sum| <= 256*8*32768`。
- **误差预算**：12 位激活的舍入方差至多为 q8_0 激活的 3%；`GGML_CUDA_U4_BITS=16` 更精确，但仓库 README 报告约慢 3%。模型中的 Q4_U 路径还释放约 1.1 GB 显存。
- **取舍**：==133 字节只在均匀块上成立==，不满足就保留 Q4_K；类型系统只保证按 Q4_U 解释，安全性来自加载器的 `can_be_q4u` 运行时检查。

### 机制：无损草稿树——先决定、后抽样

读图目标：看清草稿树如何在“看见节点值之前”决定扩张，并用固定候选与拒绝采样保证输出分布。

```mermaid
flowchart TD
  accTitle: 草稿树为什么不改变目标分布
  A([草稿分布 q 与候选]):::entry --> B[按到达概率扩张树]:::core
  B --> C{达到节点上限}:::core
  C -->|否| D[先决定画子节点再抽样]:::core
  D --> B
  C -->|是| E[目标模型并行验证]:::core
  E --> F{接受或残差采样}:::warn
  F -->|命中固定子节点| G([继续下一层]):::ok
  F -->|未命中| H([停止并提交前缀]):::ok
```

这份实现最值得学的不是“草稿更长”，而是把无损条件写成了结构不变量：一个子节点是否被画出，必须在看到它的值之前决定；一旦画出就不能丢弃；验证时按 `min(1, p(d)/q(d))` 接受抽中的 `d`，拒绝后从 `norm(max(0, p-q))` 抽样；抽出的 token 只有在等于其他固定子节点时才继续路径。`common_draft_tree::node` 里的 `drawn` 与 `q` 就是为这条规则保存证据。

```cpp
// common/spec-tree.cpp, common_draft_tree_builder::build：扩张与抽样（节选）
if (n % 8 == 0 && n <= 24 && e.value <= grow[n/8 - 1]) {
    N = (int32_t) n; // 在看见下一节点值之前停止，不改变概率分布
    break;
}
queue.pop();
...
if (k < 0) {
    k = draw(nodes, e.node, r.ids, r.q, r.n);
    r.drawn = k; // 先抽签并保存 q，验证端才能复算 min(1, p/q)
    r.acc = p_accept(opt, r, k);
    value = reach[e.node]*r.acc;
    auto & n = nodes[e.node];
    n.drawn = (int32_t) nodes.size();
    for (int i = 0; i < r.n; ++i) {
        if (r.q[i] > 0.0f) n.q.push_back({ r.ids[i], 0.0f, r.q[i] });
    }
}
```

`SPEC_TREE_GROW` 的阈值与拟合的小型 tanh 网络只决定树怎么长，影响吞吐率而不是正确性。

- **为什么树形不重要**：只要“先决定、后抽样、抽中不丢弃”成立，树形与生长阈值只影响吞吐率，不影响目标分布。
- **失败边界**：看见子节点后再决定丢弃，或验证时用错 `q`，都会破坏分布；`tests/test-tree-sampling.cpp` 的 `broken=1` 控制组把 `q` 乘 0.5，测试应失败。
- **取舍**：==草稿树可以激进优化，但必须保留 `q` 与按路径回收 KV==；更简单的替代是固定长度线性草稿，代价是丢掉分支覆盖。

::success[正确保留 q 时，默认 10 万次试验的卡方检验通过]

### 机制：不存掩码——位置比较、树掩码与融合注意力

读图目标：看清三种注意力掩码路径如何汇合到同一套 Q8_0 KV 融合注意力。

```mermaid
flowchart TD
  accTitle: 注意力掩码的三条路径
  A([注意力输入]):::entry --> B{树批次}:::core
  B -->|是| C[按祖先位图生成树掩码]:::core
  B -->|否| D{紧凑掩码条件满足}:::core
  D -->|是| E[只传 KV 与查询位置]:::core
  D -->|否| F[写完整 F16 掩码]:::warn
  C --> G[融合小算子注意力]:::ok
  E --> G
  F --> G
  G --> H([在 Q8_0 KV 上计算输出]):::store
```

完整 F16 掩码的大小是 `n_kv × n_tokens`；在 524288 上下文下单次生成就要为掩码分配显存。`GLIMMER_MASK_FREE=1` 时，图里只传两个一维向量：`kv_pos`（每个 KV 单元的位置，空单元为 -1）和 `q_pos`（每个查询的位置），CUDA 注意力在加载 K/V 前用 `p >= 0 && p <= qpos && (n_swa <= 0 || qpos - p < n_swa)` 现算可见性，并用两次 `__ballot_sync` 把 64 个单元的 keep 位压进两个 32 位整数。树批次不能走这条路径，因为兄弟节点共享同一位置；此时改用 `ggml_tree_mask`，把每个 token 的位置、单元和祖先位图写进去，由 GPU 生成掩码，只让当前 token 看见自己的祖先链。

```cpp
// ggml/src/ggml-cuda/smallops-fattn.cuh, so_attn_impl：无掩码可见性（节选）
uint32_t keep_lo = 0, keep_hi = 0;
if constexpr (MASKFREE) {
    const int32_t * kp = kv_pos + kb*SO_NB + 2*lane;
    const int32_t p0 = __ldg(kp), p1 = __ldg(kp + 1);
    const bool k0 = p0 >= 0 && p0 <= qpos && (n_swa <= 0 || qpos - p0 < n_swa);
    const bool k1 = p1 >= 0 && p1 <= qpos && (n_swa <= 0 || qpos - p1 < n_swa);
    keep_lo = __ballot_sync(0xFFFFFFFFu, k0);
    keep_hi = __ballot_sync(0xFFFFFFFFu, k1);
}
// 每个 lane 负责 4 个可见位，keep 位为 0 时直接把 logit 置为 -INFINITY
```

- **前置条件**：`can_use_compact_mask` 要求 FlashAttention、因果注意力、非 ALiBi、单序列单流、Q8_0 KV，且所有 KV 层都在 GPU；不满足就退回完整 F16 掩码。
- **W8 边界**：`GLIMMER_ATTN_W8=1` 只在 `n_batches >= 120` 且调度能填满 SM 时把每块查询从 4 行升到 8 行；仓库说明它按行算术不变，但作者机器上部分场景反而慢 2% 到 6%。
- **取舍**：==无掩码路径必须保留完整掩码回退==；类型系统只保证 `kv_pos/q_pos` 是 I32，真正的边界由 `can_use_compact_mask` 与 `use_tree_mask` 的运行时条件守住。

::principle[掩码只是可见性的表示，快路径必须能退回完整表示]

### 机制：共享系统提示的缓存——按可复用前缀与检查点决策

读图目标：看清缓存命中后“移交”与“克隆”的分界条件，以及为什么另一个聊天的分支必须保留原条目。

```mermaid
flowchart TD
  accTitle: 缓存命中后是移走还是保留
  A([命中旧聊天缓存]):::entry --> B{同一聊天继续}:::core
  B -->|是| C[移出缓存交给槽位]:::ok
  B -->|否| D{分叉超过 512 token}:::core
  D -->|否| C
  D -->|是| E[克隆状态供新聊天]:::warn
  E --> F[(旧条目留在缓存)]:::store
  F --> G([新聊天从检查点恢复]):::ok
```

默认提示缓存是“一个条目对应一段聊天”，命中就把它移交给当前槽位；这对单个聊天高效，却会让共享长系统提示的第二个聊天无处可恢复。补丁用 `is_other_chat` 判断分叉是否发生在第一次回答之前（或最后一条用户消息之前），再用 `n_split > 512` 过滤掉“同一聊天后续消息”的普通增长；两者都成立时，把旧条目克隆一份交给新请求，原条目继续留给它自己的聊天。检查点侧还保护最老的“系统提示检查点”，避免新一轮聊天把共享前缀的恢复点挤掉。

```cpp
// tools/server/server-slot-sched.cpp：判断是否保留原缓存条目（节选）
static bool is_other_chat(const server_prompt & prompt, int n_common) {
    return prompt.n_first < 0 || n_common < std::max(prompt.n_first, prompt.last_user_pos);
}
...
const int n_common = (int) it_best->prompt.tokens.get_common_prefix(tokens_new);
const int n_split  = it_best->prompt.n_tokens() - n_common;
if (keep_shared && !from_disk && n_split > N_SPLIT_KEEP && is_other_chat(it_best->prompt, n_common)) {
    // 另一段聊天的分叉：克隆，保留原条目给它自己的后续消息
    prompt = it_best->prompt.clone();
    states.splice(states.end(), states, it_best);
} else {
    prompt = std::move(it_best->prompt);
    states.erase(it_best);
}
```

- **触发范围**：仅在 `n_swa > 0` 且 `GLIMMER_CHAT_CACHE` 未关闭时启用；它改变缓存准入与留存，不改变模型计算。
- **代价**：缓存会同时留下多个共享前缀的状态，内存/磁盘占用上升；磁盘文件包含聊天文本，单个约 0.5 GB 到 2 GB。::warning[磁盘缓存必须自行限容与清理]
- **恢复阈值**：候选共享前缀必须比当前最佳多 128 token 才值得恢复，否则宁可重读；恢复成本约等于读 128 token。
- **取舍**：==缓存命中判断的是可恢复前缀，不是公共 token 数==；对没有滑动窗口或只跑单聊天的模型，关闭开关退回 llama.cpp 原规则即可。

## 实践建议与设计启示

### 最小接入与运行边界

仓库本身是一个“安装器 + 补丁 + 启动脚本”的组合，最小接入要抓住三个目录：补丁与版本、构建产物、模型文件。把仓库目录映射成运行组件，可以先用下面的树状关系确认输入：

```text
glimmer-turbo/
├── versions.env            # 固定 llama.cpp 提交与模型 SHA256
├── install.sh              # 拉取、打补丁、构建、下载模型
├── run.sh                  # 选择上下文、KV 类型、草稿树与服务器参数
├── patches/                # 四个叠加补丁
├── bench/bench.py          # 用服务器 timings 统计吞吐
└── llama.cpp/              # 安装后才生成的固定提交源码与 build/
```

读图目标：看清主机进程、GPU 显存与模型/缓存目录之间的部署边界，以及请求进入的端口。

```mermaid
flowchart TD
  accTitle: 最小部署与进程边界
  subgraph Client[调用端]
    U([浏览器或程序]):::entry
  end
  subgraph Host[Linux 主机]
    S[llama-server 进程]:::core
    B[(build/bin)]:::store
    C[(提示缓存目录)]:::store
  end
  subgraph GPU[RTX 3090 24GB]
    V[(权重与 KV)]:::store
    D[(DFlash2 草稿权重)]:::store
  end
  U -->|HTTP 8080| S
  S --> B
  S --> V
  S --> D
  S --> C
```

最小可运行流程只需要三条命令；注意 `--cache-disk` 是 llama.cpp 的实验选项，开启后会保存聊天文本，不要再把目录暴露给不可信用户：

```bash
# 需要 Linux、NVIDIA 24GB 卡、CUDA、git/cmake/curl/c++ 与约 19GB 磁盘
git clone https://github.com/NevermindNilas/glimmer-turbo
cd glimmer-turbo
./install.sh                         # 拉取固定提交、打四个补丁、构建并下载 17.6GB 模型
mkdir -p -m 700 ~/.cache/glimmer-prompts
./run.sh --cache-disk ~/.cache/glimmer-prompts --cache-disk-max-size 6144
```

服务启动后，网页在 `http://127.0.0.1:8080`，程序接口基址是 `http://127.0.0.1:8080/v1`，模型名为 `muse-glimmer-1.5-30b`，API key 可填任意值。默认只监听本机且没有密码；要暴露到网络，必须先加 `--api-key`。

仓库说明未给出 Windows 原生或 WSL 的官方支持，只验证了 Linux + RTX 3090 路径。图像/视频需另配 `mmproj`，安装器不下载；CPU 读取约 20 秒一张，属已知边界。

### 选型：按约束启用快路径

读图目标：看清“显存够不够”与“是否需要多聊天切换”如何决定上下文、树与聊天缓存的组合。

```mermaid
flowchart TD
  accTitle: 运行选项如何按约束选择
  A([24GB 单请求目标]):::entry --> B{显存够 19GB}:::core
  B -->|否| C[CTX=65536 并关树]:::warn
  B -->|是| D[保留树与 262144]:::ok
  A --> E{多聊天共享长提示}:::core
  E -->|是| F[保留聊天缓存]:::warn
  E -->|否| G[可关聊天缓存]:::ok
```

| 选项 | 默认 | 何时打开 | 代价与边界 |
| --- | --- | --- | --- |
| `TREE` | 1 | 单请求、可接受 n-gram/树草稿、q8_0 KV | 多槽位自动失效；`-np 2` 回退线性草稿 |
| `GLIMMER_MASK_FREE` | 1 | 长上下文显存吃紧、FlashAttention + Q8_0 KV | 不满足条件时自动回退完整掩码；不适用于树批次 |
| `GLIMMER_ATTN_W8` | 0 | 长上下文、SM 足够的卡 | 作者机器上部分场景慢 2% 到 6%，需实测 |
| `GLIMMER_CHAT_CACHE` | 1 | 多聊天共享长系统提示 | 缓存占用增加；磁盘缓存含聊天文本 |
| `GGML_CUDA_U4_BITS` | 12 | 需要更高数值精度 | 16 位约慢 3%；只在启动时读取 |
| `CTX` | 262144 | 显存不足时降低 | 524288 也能放下但服务约 19.5GB；长上下文实测约 146k |
| `SPEC_TREE_N` | 0（`run.sh` 设 32） | 调整每步验证行数 | 32 比 16 更占显存；长上下文会自动收缩 |

RTX 40/50、AMD 与 WSL 的调优数据材料未说明；只能按默认值实测。

### 排障：按症状定位

读图目标：把“启动失败/速度慢”拆成显存、构建、下载、参数四类症状，并给出下一步检查。

```mermaid
flowchart TD
  accTitle: 症状到下一步检查
  A([服务异常]):::entry --> B{症状类型}:::core
  B -->|显存不足| C[关占用并降 CTX]:::warn
  B -->|编译失败| D[查 build.log 降 JOBS]:::warn
  B -->|下载中断| E[重跑 install.sh 续传]:::ok
  B -->|速度偏慢| F[先试 TREE=0 或 W8]:::warn
  C --> G([复测健康与显存]):::ok
  D --> G
  E --> G
  F --> G
```

- **启动即 OOM**：先关浏览器/游戏并降低 `CTX`；24GB 卡上模型与 KV 的余量很小，`524288` 虽能跑但接近上限。若关闭 `GLIMMER_MASK_FREE`，长上下文会多占约 700 MB。
- **编译失败**：先看 `build.log`；内存小于 16GB 时用 `JOBS=2 ./install.sh`，并确认 `NVCC` 路径正确。只有 `compute capability >= 8.0` 才会通过安装器的 GPU 检查。
- **下载停住**：重跑安装会从 `.part` 续传并校验 SHA256；不要手工把不完整文件改名成正式文件。
- **生成速度不达预期**：先确认是单槽位（`-np 1`），再试 `TREE=0` 对照；`GLIMMER_ATTN_W8` 在作者卡上并非必快，换卡需实测。长上下文下树会自动收缩到 8 节点，不能按 32 节点估算收益。
- **切换聊天仍重读系统提示**：确认模型有滑动窗口、`GLIMMER_CHAT_CACHE` 不为 0、且缓存模式确实是共享提示而非单聊天；检查点是恢复单位，公共 token 数不等于可复用 token 数。
- **同 seed 仍与 stock 不同**：随机数消费顺序不同，文本不会逐 token 一致；验证应看分布测试而不是字符串相等。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 上游推理栈必须可复现，不能变成 fork | 固定提交 + 补丁摘要 + 可回退构建 | 新上游节奏更快时改成容器镜像或二进制分发，保留摘要清单 | 重放补丁并比对构建产物；故意改一个补丁确认触发重置 |
| Q4_K 块只有元数据均匀时才可压缩 | 数据检查与布局转换放在加载期，能力不满足就回退 | 其他量化格式（Q5/Q6/FP8）需要各自检查器与内核 | 构造非均匀块断言回退；用参考内核比 logits |
| 草稿树必须不改变目标分布 | 先决定后抽样、接受/残差公式、抽中不丢弃 | 换草稿器时保留 `q` 与验证接口，不把估算模型当分布 | 统计测试 + 错误 `q` 控制组；检查拒绝路径的 KV 回收 |
| 长上下文掩码占显存，树兄弟共享位置 | 用位置/祖先语义替代物化掩码，并保留完整掩码回退 | 新注意力类型（ALiBi、非因果、多流）要重新判定条件 | 无掩码与完整掩码对照 logits；树批次断言兄弟不可见 |
| 多聊天共享系统提示，SWA 只能从检查点恢复 | 按可恢复前缀匹配、克隆而非移交、保护系统提示检查点 | 无 SWA 的模型可简化成整段缓存；有隐私要求时禁用磁盘 | 多聊天循环切换测命中；关闭开关对照原策略 |

```mermaid
flowchart TD
  accTitle: 快路径复刻如何避免失效
  N0["快路径复刻"]
  N1["回退条件"]
  N2["Q4_U 加载器检查"]
  N3["树 单槽位提交"]
  N4["注意力 完整掩码"]
  N5["缓存 可关闭"]
  N6["只复刻快路径"]
  N7["直接失效"]
  N0 -->|"先写条件再优化"| N1
  N1 -->|"Q4_U 有"| N2
  N1 -->|"树有"| N3
  N1 -->|"可回退"| N4
  N1 -->|"可关闭"| N5
  N0 -->|"省略回退"| N6
  N6 -->|"遇非均匀权重等"| N7
```

最值得迁移的是“**快路径必须自带回退条件**”：Q4_U 有加载器检查，树有单槽位与按单元提交条件，注意力可回退完整掩码，缓存可关闭。复刻时先写布尔条件再写优化；只复刻快路径，遇到非均匀权重、多槽位或非 Q8_0 KV 会直接失效。

## 参考来源

### 相关高星 GitHub 仓库

- [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp)：被补丁的推理栈本体，文中模型加载、CUDA 图调度、server 槽位与 KV 缓存都来自这里。
- [z-lab/dflash](https://github.com/z-lab/dflash)：DFlash 的 block diffusion 推测解码实现，可对照理解块级草稿与树验证的背景。
- [vllm-project/vllm](https://github.com/vllm-project/vllm)：另一种高吞吐推理引擎，可用来对照推测解码与服务调度的不同取舍。

### 相关深度文章与官方资料

- [Accelerating Large Language Model Decoding with Speculative Sampling](https://arxiv.org/abs/2302.01318)：给出接受/残差采样保持目标分布的核心推导，对应本文的树验证不变量。
- [Fast Inference from Transformers via Speculative Decoding](https://arxiv.org/abs/2211.17192)：从算法层面解释草稿模型与目标模型并行验证的加速条件。
- [Muse-Glimmer-1.5-30B-GGUF 模型卡](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-GGUF)：官方权重与许可说明，安装脚本中的模型文件与 SHA256 来源于此。
