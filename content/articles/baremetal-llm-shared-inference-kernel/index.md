---
slug: baremetal-llm-shared-inference-kernel
title: baremetal.llm：无操作系统手机上的 LLM 运行时边界
summary: 以 POCO F3 上的一次裸机聊天为线索，拆解 baremetal.llm 如何用共享 no_std 引擎串起启动、GGUF 校验、会话内存、并行算子与取消恢复，并给出可迁移的工程实践。
topics:
- open-source
tags:
- architecture
- rust
- gguf
- kv-cache
- inference
language: zh
status: published
access: free
published_at: 2026-12-24T18:00:00+08:00
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/quanliew28/baremetal.llm
  references: []
  generated_at: 2026-12-24T11:36:50.293Z
---

## 核心结论

`baremetal.llm` 不是把桌面推理栈缩小编译后塞进内核，而是把“模型可信、内存连续、状态可回退、并行可回收”拆成独立契约。真正被四种平台复用的，是 `crates/` 里的 `no_std` 推理引擎，而不是某个具体入口。

- **一套引擎，四类入口**：内核、QEMU、Android JNI 与主机 CLI 共享 `inference-core`、`model-format`、`tokenizer`、`compute` 和算子后端，平台差异被收口到 `platform-api` 的 trait。
- **模型字节只校验一次**：裸机模型盘路径先把文件读入对齐缓冲区，再对同一份字节计算 SHA-256；==只有当前这份字节通过 sidecar 校验，才会生成权重视图==，避免“校验 A、加载 B”的时间窗。
- **会话内存先计划再准入**：`Session::plan` 列出每个连续分配，准入同时检查预算和堆的最大连续空闲块；==总空闲足够不代表能分配==，这是裸机碎片化环境里最关键的不变量。
- **取消与错误分开处理**：用户取消在预填充阶段回滚，在解码阶段提交已显示的半截回答；运行错误则不得提交部分输出。==提交边界由对话层拥有，模型层只负责位置与状态==。

::success[主机 CLI 与 QEMU 能在没有手机时验证同一推理核心；QEMU 脚本还会对照 llama.cpp 参考 token 向量，真机证据则单独标注。]

## 背景

项目要回答的问题很窄：如果删掉 Linux、Android 和 libc，只保留 CPU、内存、屏幕与模型文件，一个能对话的 LLM 运行时最少需要哪些契约？它选择用 Rust `no_std` 内核直接接管 POCO F3，也把同一套引擎复用于主机与 Android。

| 运行目标 | 真实入口 | 复用的核心 | 证据边界 |
| --- | --- | --- | --- |
| POCO F3 裸机 | `kernel/src/lib.rs`、`platform/alioth` | 推理、模型、计算、TUI | 项目文档记录的真机运行 |
| QEMU `virt` | `kernel/src/lib.rs`、`platform/qemu-virt` | 与裸机同一内核主体 | 模拟执行，不等于手机实测 |
| 主机 CLI | `platform/hosted` | 推理、GGUF、tokenizer、benchmark | 主机 CPU 结果 |
| Android 应用 | `apps/android`、`platform/android` | JNI 后的同一引擎 | ARM64 Android，真机仅验证 POCO F3 |

::warning[当前版本是 `0.1.0-alpha.1`，裸机路径只支持 `alioth` 一块板；大尺寸 MoE 模型、NPU 与默认 GPU 加速都不在支持范围内。]

## 深入分析

下面先用一次“在 POCO F3 上启动 TUI、提问、生成到一半按下 Stop”的完整用例串起全图，再拆开六个核心组件。随后沿启动、请求与取消三条真实链路复述时序，最后把最能迁移的设计收束成四个机制与一张对照表。

## 系统全景

典型用例是：工程师用 `fastboot boot` 把内核载入 POCO F3 内存，启动参数选择 `bmllm.mode=tui`，界面从只读模型盘加载 Qwen3.5 0.8B 并进入聊天。用户输入问题后，模型在本地 CPU 上预填充并逐 token 生成。

生成中途用户按 Stop，系统要在下一个层间检查点停下，同时保证下一轮对话仍处于一致状态。整个过程不能写手机存储，不能依赖文件系统缓存或虚拟内存，失败后要能回到 Android。

读图提示：先看平台入口如何收敛依赖，再看模型、计算与输出为何都围绕会话汇合。

```mermaid
flowchart TD
    accTitle: baremetal.llm 的分层组件与依赖方向
    subgraph Entry["平台入口"]
        K[裸机内核]:::entry
        H[主机 CLI 与 JNI]:::entry
    end
    subgraph Data["模型边界"]
        F[(模型文件)]:::store
        L[模型装载与校验]:::core
    end
    subgraph Run["共享推理运行时"]
        S[会话与内存]:::core
        C[计算图与后端]:::core
        W[并行工作池]:::async
        O[对话与输出]:::core
    end
    K --> L
    H --> L
    L --> F
    L --> S
    K --> S
    O --> S
    S --> C
    C --> W
```

这张图把系统切成平台入口、模型边界和共享运行时三层：入口负责把硬件或宿主能力收敛成 trait 调用；模型边界只接受经过校验的字节，并向运行时交付只读权重视图；运行时独占会话状态、计算调度与文本输出。依赖箭头从调用者指向被调用者，所以内核和主机 CLI 都没有再复制一份推理数学。

| 子系统 | 组件与主要功能 | 调用方 | 接口与依赖 | 状态归属 | 源码位置与符号 |
| --- | --- | --- | --- | --- | --- |
| 平台入口 | **内核入口与平台控制**：启动、模式分发、核间启动、热限与失效保护 | bootloader、QEMU | 入口：DTB 与启动参数 → 模式与平台能力；依赖：`platform-api` 与板级驱动 | 内核栈、平台堆、工作核状态 | `kernel/src/lib.rs` 的 `run_mode`；`platform/alioth/src/failsafe.rs` |
| 模型边界 | **模型装载与校验**：sidecar 校验、GGUF 解析、形状校验、零拷贝视图 | 内核、主机 CLI、Android | 入口：路径或字节 → `LoadedModel`、`Gguf`、`Model`；依赖：`storage-api`、`compute::WeightMatrix` | 调用方持有模型缓冲区；`Model` 借用其字节 | `crates/model-store/src/load.rs`；`crates/model-format/src/lib.rs` 的 `Gguf::parse` |
| 推理运行时 | **会话与内存**：计划、准入、KV/循环状态、位置边界 | `CoreEngine`、CLI | 入口：`SessionOptions`、prefill、decode → logits；依赖：`Model`、`Backend`、`WorkerPool` | `Session` 独占 KV cache、scratch、位置 | `crates/inference-core/src/lib.rs` 的 `Session::plan`、`Session::new` |
| 推理运行时 | **计算图与算子后端**：算子接口、量化块布局、特性分派与参考实现 | `Session` | 入口：权重矩阵与激活 → 输出行；依赖：`compute` 数值契约、`exec-graph` 模板 | 图模板只读；执行状态随会话 | `backends/aarch64/src/lib.rs` 的 `matvec`；`crates/compute/src/lib.rs` |
| 并行执行 | **并行工作池**：fork-join 任务、发布与回收、超时 | 矩阵乘、注意力 | 入口：`run(n, f)` 与总行范围 → 同步写回；依赖：平台核启动与共享原子字 | 平台全局池、栈上任务描述 | `crates/worker-sync/src/lib.rs` 的 `PoolState`；`platform/qemu-virt/src/worker.rs` |
| 交互输出 | **对话与输出控制**：轮次提交、采样、UTF-8 流、取消语义 | TUI、CLI、benchmark | 入口：logits 与采样配置 → 文本及提交结果；依赖：`Session`、`Sampler`、`Tokenizer` | `Conversation` 拥有轮次边界与检查点 | `crates/inference-core/src/conversation.rs`；`crates/tui/src/engine.rs` |

把模型校验放进独立 crate，是为了让“不可信输入”与“算术实现”之间有一道可测试的边界；把会话从模型里拆出来，是为了让同一个只读 `Model` 可以被多个会话借用；把工作池留在平台层，则让内核用 PSCI 唤醒核心、主机用线程、QEMU 用模拟 CPU 时仍遵守同一套任务协议。

进程边界也在图里：裸机内核在 EL1 直接运行，没有进程抽象；主机 CLI 与 Android 应用运行在宿主进程内，但同样只通过库调用进入共享引擎。仓库没有外部推理服务，外部依赖的尽头是模型文件与设备存储。

跨平台边界收口在 `platform-api` 的 trait 上。源码：`crates/platform-api/src/lib.rs` 的 `WorkerPool::run`（节选，注释为讲解补充）。

```rust
pub trait WorkerPool: Sync {
    fn workers(&self) -> usize;
    // 对 0..n 的每个 i 恰好调用一次 f(i)，返回前所有调用都已结束。
    // 调用前的写对工作核可见，工作核的写对返回后的调用者可见。
    fn run(&self, n_tasks: usize, f: &(dyn Fn(usize) + Sync));
    // 工作量低于阈值时串行执行，避免 fork-join 比计算本身更贵；默认 0 表示不设阈值。
    fn inline_work_threshold(&self) -> u64 { 0 }
}
```

| 如果合并边界 | 直接后果 |
| --- | --- |
| 模型校验并入算子后端 | 后端需要理解文件格式与宿主 I/O，同一算子在 Android 与裸机上被迫复制加载逻辑 |
| 会话状态并入模型 | 只读权重无法被多个轮次或会话安全共享，KV 与循环状态的生命周期会绑死模型 |
| 取消逻辑并入 `Session` | 模型层只知道 token 位置，不知道“用户已经看见多少文本”；提交边界会丢失 |
| 工作池绑定到某个平台 | 内核的 PSCI 核心启动、主机线程与 QEMU 模拟无法共用同一套发布/确认协议 |

这样划分的代价是跨 crate 的调用链更长，调试时要同时观察平台日志、会话统计与工作核计数；换来的是每个边界都能单独测试，尤其是模型损坏、内存碎片与取消时机这类最容易在真机上才暴露的问题。

::principle[共享推理数学，隔离平台能力、模型验证与会话状态。]

## 核心组件逐一拆解

### 子系统 A：平台入口与模型边界

这一层决定“程序从哪里开始、能读哪些字节”。平台入口把不同启动环境收敛成相同能力，模型边界把不可信文件收敛成只读视图，两者都不拥有推理状态。

#### 组件 1：内核入口与平台控制

内核入口从引导器接管镜像。它负责完成自重定位、清零 BSS、解析设备树、启动工作核，并按 `bmllm.mode=` 选择模式。它不解析模型，也不决定采样参数；这样 QEMU 与 alioth 才能共享同一套推理与界面代码。

| 用法 | 触发条件 | 调用入口 | 输入 → 可观察输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 固定推理 | `bmllm.mode=infer` | `kernel/src/infer.rs` 的 `run` | 启动参数、模型盘 → token、耗时与内存账本 | 打印 `INFER FAIL`，不进入聊天状态 |
| 触摸聊天 | `bmllm.mode=tui` | `kernel/src/tui_mode.rs` 的 `run` | 输入事件、模型盘 → 聊天画面与流式文本 | 显示模型或准入错误，不创建会话 |
| 基准与自检 | `bmllm.mode=bench` 或未指定 mode | `bench_mode::run`、`selftests::run` | 参数 → 计时记录或自检结论 | 未知模式不会被误当成推理模式 |

启动路径的职责顺序如下，硬件相关动作已经被平台层封装，模式分发只看到 `KernelPlatform`。

```mermaid
flowchart TD
    accTitle: 内核从镜像载入到进入选定模式
    A([内核镜像进入内存]):::entry --> B[自重定位并清 BSS]:::core
    B --> C[解析设备树与参数]:::core
    C --> D[初始化平台与工作核]:::core
    D --> E{启动模式}:::core
    E -->|infer| F[[固定推理]]:::async
    E -->|tui| G[[触摸聊天]]:::async
    E -->|其他| H[平台自检]:::warn
```

图中先完成自重定位与 BSS 清零，再把设备树和 `bmllm.*` 参数交给平台对象；只有平台初始化成功，模式分发才会把控制权交给推理或界面。反过来说，`infer` 和 `tui` 都不直接触碰寄存器，所有屏幕、时钟、热传感器与工作核能力都从 `platform-api` 进入，因此 QEMU 构建只替换板级实现。

源码：`kernel/src/lib.rs` 的 `run_mode`（节选，注释为讲解补充）。

```rust
match bootarg_mode(platform.bootargs()) {
    Some("infer") => {
        let _ = infer::run(platform);
    }
    Some("tui") => {
        let _ = tui_mode::run(platform);
    }
    // 其他模式包括 bench、soak 与故障演练；默认分支进入自检，不误当推理模式。
    _ => selftests::run(platform),
}
```

这里的分发是“启动参数到执行路径”的唯一入口，改变模式不需要改推理核心。源码中还有 `chat`、`soak` 与故障演练分支，均遵循同一模式；省略它们不影响该契约。

失败保护是另一条横切职责，只有显式传入 `bmllm.failsafe=reset`、`bmllm.deadline=<秒>` 与 `bmllm.wdt=on` 才生效；镜像构建器默认要求 stage-2 镜像同时带齐三项，`--no-failsafe` 才能跳过。

```mermaid
stateDiagram-v2
    accTitle: 启用失效保护后的运行状态与复位边界
    [*] --> 运行中
    运行中 --> 保留界面: 运行结束
    运行中 --> 致命错误: panic 或异常
    致命错误 --> 复位: 保留现场三秒
    运行中 --> 超时: 超过期限
    超时 --> 复位: 定时器检查
    运行中 --> 死锁: 中断不再响应
    死锁 --> 复位: 看门狗咬死
    保留界面 --> 复位: 看门狗超时
    复位 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 运行中 | stage 2 启动且保护已武装 | 看门狗约 13 秒咬死，deadline 可同时生效 | 正常运行或到达 `mark_done` |
| 保留界面 | 运行结束并调用 `mark_done` | deadline 不再生效；看门狗仍需持续喂 | 读取结果后重启手机 |
| 致命错误 | panic 或未预期异常 | 先保留三秒现场，再由 PSCI 复位 | 触发复位或保持停机 |
| 超时 | 未完成且超过 `deadline` | 由 100 Hz tick 检查，不依赖推理循环 | 复位并回到可恢复状态 |
| 死锁 | 中断被屏蔽或定时器失效 | 软件定时器不可用，只能靠硬件看门狗 | 等待硬件复位 |
| 复位 | 任一保护分支触发 | `IN_RESET` 原子交换保证只复位一次 | 重启进入 Android 或再次加载 |

图中的两条超时路径解决的是不同故障：`deadline` 只能拦住中断仍工作的死循环，看门狗才能拦住屏蔽中断或定时器已死的场景；而 `mark_done` 只关闭 deadline，并不关闭看门狗，因为“结果已出来”不等于“屏幕保留循环不会卡死”。

源码：`platform/alioth/src/failsafe.rs` 的 `on_tick`（节选，注释为讲解补充）。

```rust
pub fn on_tick() {
    // 每个 tick 先喂狗；只要主循环或中断还活着，就不会走到硬件复位。
    if WDT_ARMED.load(Ordering::Acquire) && !IN_RESET.load(Ordering::Acquire) {
        wdt_write(WDT_RST, 1);
    }
    let deadline = DEADLINE.load(Ordering::Acquire);
    if deadline != 0
        && !DONE.load(Ordering::Acquire)
        && crate::timer::counter_value() >= deadline
        // 原子交换让多个核同时看到超时也只执行一次复位。
        && !IN_RESET.swap(true, Ordering::AcqRel)
    {
        crate::uart::try_print(format_args!(
            "BMLLM: FAILSAFE deadline passed before the run finished; resetting\n"
        ));
        system_reset_now();
    }
}
```

**设计与实践**

| 核心设计与不变量 | 可迁移实践 | 适用边界与代价 | 边界测试与预期 |
| --- | --- | --- | --- |
| 一种模式一条路径；未知 mode 不进入推理。失效保护独立于业务状态机，复位动作只执行一次。防止“模式误配后静默跑错负载”和“panic 现场被立即冲掉”。 | 在启动器里先解析配置、核对支持矩阵，再分发；对未知值给出显式诊断而不是自动降级。最小契约是一张模式表和一个单次复位开关。代价是多一层分发与启动日志。更简单的替代是 `if/else` 串联，但可读性会随模式增多而下降。 | 适用于多入口、无人值守或资源受限设备；交互式开发机上可以关掉自动复位。关闭时 panic 会停住现场，便于调试，但无人值守会失去恢复能力。 | 注入未知 `bmllm.mode`，断言不会进入 `infer` 或 `tui`；启用 `deadline=1` 跑一个不调用 `mark_done` 的循环，断言只触发一次复位。 |

#### 组件 2：模型装载与校验

模型装载把不可信文件变成可借用视图，回答三个问题：字节是否可信、张量是否真的落在文件内、运行时是否还有空间。它不执行矩阵运算，也不决定采样；`Model::load` 只校验架构、张量存在性、形状与类型，并把 norm 权重复制成 f32，把大矩阵留成零拷贝视图。

| 用法 | 触发条件 | 调用入口 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 嵌入式模型 | 镜像构建时打包，启动参数未指定 `bmllm.model=` | `kernel/src/model_store.rs` 的 `select` | 静态字节 → `BootModel::Embedded` | 没有可用条目时报告无模型；嵌入式字节的信任来自构建阶段 |
| 只读盘模型 | `bmllm.model=<path>` | `load_verified_file_with_policy_estimated` | 磁盘路径、预算、上下文上限 → 模型字节、校验结果、估算 | 默认要求 sidecar，`bmllm.model_integrity=allow-unverified` 才显式放宽；失败不回退到内置模型 |
| 主机模型 | `bmllm run --model <file>` | `platform/hosted/src/main.rs` 的 `cmd_run` | 文件字节 → 解析和推理 | 解析或形状错误直接返回；该入口本身不调用 sidecar 校验 |

```mermaid
flowchart TD
  accTitle: 只读盘读取与校验顺序
  N0["只读盘路径"]
  N1["sidecar 与头部估算"]
  N2["读入权重"]
  N3["字节校验"]
  N0 -->|"读取并估算头部"| N1
  N1 -->|"再读入权重"| N2
  N2 -->|"校验已读字节"| N3
```

只读盘路径先读 sidecar 并做头部估算，再读入权重，最后对已读入的字节做校验；顺序决定了检查的成本和覆盖面。

```mermaid
flowchart TD
    accTitle: 模型字节从存储到只读视图的主路径
    A([只读盘模型路径]):::entry --> B[读取 sidecar]:::core
    B --> C[(加载到对齐缓冲区)]:::store
    C --> D[对同一缓冲区算哈希]:::core
    D --> E{摘要匹配}:::core
    E -->|是| F([解析为只读模型]):::ok
    E -->|否| G([丢弃并报错]):::danger
```

图中的 `B` 既处理“要求 sidecar”策略，也处理允许无 sidecar 的显式降级；`D` 之后才把字节交给 `F` 解析，失败则在 `G` 丢弃整个模型。`F` 不复制大矩阵，交付的是带类型和形状的切片视图；因此后续会话必须借用模型缓冲区，不能在模型释放后继续使用。解析阶段还会校验架构、张量形状、对齐与区间重叠。

源码：`crates/model-store/src/load.rs` 的 `load_verified_file_with_policy`（节选，注释为讲解补充）。

```rust
pub fn load_verified_file_with_policy(
    store: &mut dyn FileStore,
    path: &str,
    budget: MemoryBudget,
    policy: IntegrityPolicy,
) -> Result<(LoadedModel, crate::Integrity), ModelError> {
    // 先读 sidecar；要求严格校验时，缺失就直接拒绝，避免读完权重才发现策略不满足。
    let expected = crate::integrity::read_sidecar(store, path)?;
    if expected.is_none() && policy == IntegrityPolicy::RequireSidecar {
        return Err(ModelError::Unverified);
    }
    let model = load_file(store, path, budget)?;
    // 对刚加载的同一块内存算哈希，文件在两次读取之间被替换不会绕过校验。
    let integrity = crate::integrity::verify_loaded(model.bytes(), expected);
    if let crate::Integrity::Mismatch { expected, actual } = integrity {
        return Err(ModelError::ChecksumMismatch { expected, actual });
    }
    Ok((model, integrity))
}
```

模型字节、张量描述、权重矩阵和会话之间的所有权关系可以用类图表示；这里没有虚构的继承，只有真实的借用与持有。

```mermaid
classDiagram
    accTitle: 模型字节的所有权与借用关系
    class LoadedModel {
        -buf Vec~u8~
        -off usize
        -len usize
        +bytes() &[u8]
    }
    class Gguf {
        +version u32
        +parse(bytes, limits) Result
        +tensor(name) Option
    }
    class TensorInfo {
        +name &str
        +dims [u64;4]
        +data &[u8]
        +as_matrix() Option
    }
    class Model {
        +config LlamaConfig
        +load(g) Result
        +weight_bytes() u64
    }
    class WeightMatrix {
        +ty() GgmlType
        +rows() usize
        +cols() usize
    }
    class Session {
        +new(model, opts) Result
    }
    LoadedModel ..> Gguf : 提供字节
    Gguf *-- TensorInfo : 持有描述
    TensorInfo ..> WeightMatrix : 借用数据
    Model ..> Gguf : 借用视图
    Session ..> Model : 借用
```

其中 `Gguf *-- TensorInfo` 是真实的组合：解析器持有 `Vec<TensorInfo>`，每个 `TensorInfo.data` 再借用调用方缓冲区；`Model`、`WeightMatrix` 与 `Session` 的箭头都只是依赖或借用。类型系统保证缓冲区必须比 `Model` 和 `Session` 活得久，但“偏移必须对齐、范围不能越界、张量不能重叠、维度乘积不能溢出”只能靠运行时的显式检查。

源码：`crates/model-format/src/lib.rs` 的 `Gguf::parse_held`（节选，注释为讲解补充）。

```rust
for p in pending {
    // 张量起点必须满足声明的对齐；否则后续按块读取的切片会错位。
    if !p.offset.is_multiple_of(alignment) {
        return Err(GgufError::MisalignedTensor);
    }
    // 文件偏移与长度都可能来自不可信输入，全部用 checked_add。
    let start = (data_start as u64)
        .checked_add(p.offset)
        .ok_or(GgufError::TensorOutOfBounds)?;
    let end = start
        .checked_add(p.bytes)
        .ok_or(GgufError::TensorOutOfBounds)?;
    if end > file_len {
        return Err(GgufError::TensorOutOfBounds);
    }
    ranges.push((start, end));
    // ... 构造 TensorInfo，data 直接借用文件缓冲区
}
// 排序后检查区间，重叠的张量不能同时作为独立只读视图。
ranges.sort_unstable_by_key(|r| r.0);
for pair in ranges.windows(2) {
    if pair[1].0 < pair[0].1 {
        return Err(GgufError::TensorOutOfBounds);
    }
}
```

**设计与实践**

| 核心设计与不变量 | 可迁移实践 | 适用边界与代价 | 边界测试与预期 |
| --- | --- | --- | --- |
| 读取、校验、解析都针对同一份字节；解析器不信任任何长度或偏移，未知类型和重复键直接拒绝。防止“校验后替换文件”“越界切片”“重叠张量别名写入”。 | 把不可信输入处理成“解析器 + 显式预算 + 有界切片”，不要让业务代码直接拿裸偏移做 `from_raw_parts`。最小契约是：错误的 magic/长度/对齐必须返回错误，解析结果只能借用已校验缓冲区。代价是需要一份显式 `Limits` 与额外排序检查；更简单的替代是整文件 `mmap` 后只做边界检查，但无法覆盖 `no_std` 与无 mmap 平台。 | 适合文件格式解析、固件解包与插件装载；代价是每个计数、每段长度都要检查，且模型缓冲区必须整体驻留。对可信本地文件可放宽 sidecar 策略，但不能省略边界检查。 | 构造一个 `offset + bytes` 溢出、一个未对齐张量、一段重叠区间，以及一个未带 sidecar 的文件；断言分别得到 `TensorOutOfBounds`、`MisalignedTensor`、重叠错误和 `Unverified`，且没有模型对象被创建。 |

**子系统 A 的设计与实践**

| 维度 | 结论 |
| --- | --- |
| 组件如何分工 | 平台组件只负责启动、模式和设备能力；模型组件只负责字节边界、校验与只读视图。二者通过“已校验的模型缓冲区”交接，不共享可变状态。 |
| 共同保证 | 启动不会在设备能力未就绪时运行推理；模型不会在未通过边界检查时进入会话。任何不符合预算的模型在权重读取前或读取后被拒绝。 |
| 可迁移实践 | 在嵌入式项目里把“板级初始化”“配置分发”“固件校验”拆成三个可单测模块。适用条件是启动链较长、固件来自外部；代价是多一轮描述符传递。更简单的替代是单文件启动器，但难以独立测试校验与模式矩阵。最小契约是：板级层不解读应用配置，校验层不执行应用逻辑，未知配置必须显式处理。边界测试：构造一个校验失败但解析会成功的固件，断言系统停在模型边界且从未创建会话；再注入未知模式，断言不会误入推理。 |

### 子系统 B：会话与计算

这一层回答“模型状态归谁、算术由谁执行”。会话拥有位置、KV 和临时缓冲，计算后端只消费只读权重与激活并写出结果；两者通过明确的生命周期和数值契约连接。

#### 组件 3：会话与内存规划

`Session` 是一次推理的状态容器：它借用只读 `Model`，持有当前 token 位置、上下文长度、KV cache、循环状态与 scratch，并把“还能不能继续”暴露为显式错误。`Session::plan` 不分配堆内存，只列出一份连续缓冲区清单，供调用方在真正分配前做预算与碎片检查。

| 用法 | 触发条件 | 调用入口 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 主机常驻运行 | `bmllm run`，默认无显式预算 | `Session::new_with_prefill_batch` | 上下文、KV 类型 → 会话 | 分配失败返回初始化错误；无预算时不伪造准入结论 |
| 主机显式预算 | 传入 `--max-bytes` | `Session::plan_with_prefill_batch` + `admit_session_plan` | 计划、预算 → 通过或具体被拒缓冲区 | 只检查计划总量，未测量连续块；超预算在分配前拒绝 |
| 裸机 TUI | 模型加载后 | `kernel/src/tui_mode.rs` 的 `engine_and_bench` | 计划、堆统计、预算 → 会话或拒绝 | 拒绝时输出 `TUI MODEL admission refused` 与最大连续块 |

读图提示：注意 `Conversation` 组合 `Session`，而 `Session` 只是借用 `Model`；这条所有权方向决定了会话结束不会释放模型，模型释放前必须先结束会话。

```mermaid
classDiagram
    accTitle: 会话拥有状态而模型保持只读
    class Model {
        +config LlamaConfig
        +weight_bytes() u64
    }
    class Session {
        -pos usize
        -context_len usize
        -state SessionState
        +prefill(tokens, backend, pool, hook) Result
        +decode(token, backend, pool, hook) Result
        +truncate(pos) bool
        +reset()
    }
    class SessionState {
        <<enumeration>>
        Llama
        Qwen35
        Lfm3
    }
    class KvStorage {
        <<enumeration>>
        F32
        F16
        Q8_0
    }
    class Backend {
        <<trait>>
        +matvec(...)
        +attention_head(...)
    }
    class WorkerPool {
        <<trait>>
        +run(...)
    }
    class Conversation {
        -session Session
        +begin_user_turn(ids)
        +decode_step()
        +cancel()
    }
    Session *-- SessionState
    Session *-- KvStorage
    Session --> Model : 借用
    Session ..> Backend
    Session ..> WorkerPool
    Conversation *-- Session
    Conversation ..> Backend
```

`Session *-- SessionState` 与 `Session *-- KvStorage` 是真实组合：会话销毁时它们随之释放；`Conversation *-- Session` 同样真实，因为对话不能脱离会话单独存在。`Backend` 与 `WorkerPool` 只以共享引用注入，`Conversation` 通过会话驱动它们。所有权由 Rust 类型保证，但 `context_len`、`pos` 与 KV 类型对应的元素数仍要在运行时检查。

源码：`crates/inference-core/src/lib.rs` 的 `SessionOptions`、`SessionBufferClass`、`SessionBuffer`（节选，注释为讲解补充）。

```rust
#[derive(Clone, Copy, Debug)]
pub struct SessionOptions {
    pub context_len: usize, // KV 可容纳的 token 数，必须不超过模型上限
    pub max_bytes: u64,     // 会话状态与临时缓冲的总预算
    pub kv_type: KvType,    // F32、F16 或 Q8_0，影响精度与内存
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionBufferClass {
    KvCache,        // 注意力 KV
    RecurrentState, // Qwen3.5 的循环状态
    ConvHistory,    // 因果卷积历史
    Scratch,        // 投影、注意力与采样前的临时空间
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SessionBuffer {
    pub name: &'static str, // 供准入失败时指出具体缓冲区
    pub class: SessionBufferClass,
    pub bytes: u64,
}
```

`Session::plan` 逐项返回这些缓冲区，`Session::new` 才按同一布局分配；默认预填充块为 16 token，`context_len` 则是 KV 可容纳的总 token 数。主机可传入更大块长，但有上限，用来约束栈上的 staging tile。

不同架构的复位语义并不对称：Llama 的位置可以直接回退，Qwen3.5 的循环状态与卷积历史不能被位置覆盖，所以需要检查点或整体重置。

源码：`crates/inference-core/src/lib.rs` 的 `reset` 与 `truncate`（节选，注释为讲解补充）。

```rust
pub fn reset(&mut self) {
    self.pos = 0;
    self.media = None;
    match &mut self.state {
        // 循环状态与卷积历史不是按位置覆盖的，必须显式归零。
        SessionState::Qwen35(q) => q.reset(),
        SessionState::Lfm3(s) => s.reset(),
        // Llama 只重置位置；旧 KV 槽会在下次写入时被覆盖，注意力只读 0..pos。
        SessionState::Llama(_) => {}
    }
}

pub fn truncate(&mut self, pos: usize) -> bool {
    // 有循环状态的模型不能靠截断位置回退，调用方必须走检查点或 reset。
    if self.has_recurrent_state() {
        return false;
    }
    if pos > self.pos {
        return false;
    }
    self.pos = pos;
    true
}
```

**设计与实践**

| 核心设计与不变量 | 可迁移实践 | 适用边界与代价 | 边界测试与预期 |
| --- | --- | --- | --- |
| 计划与分配使用同一份缓冲区清单；会话是唯一写入位置与 KV 的地方；截断只对可回退模型成立。防止“预算看总量、分配看碎片”以及“循环模型被错误回退”。 | 在创建昂贵状态前先做可失败的预算与布局检查，并把每块缓冲命名以便拒绝信息可观测。最小契约是：计划不分配，分配必须按计划，失败返回具体块名。代价是维护一份与真实分配顺序同步的清单；更简单的替代是总量估算，但会漏掉连续块不足。 | 适用于固定预算、无交换分区或堆碎片明显的环境；通用服务器可以依赖分配器与 cgroup，未必需要逐块计划。若模型无循环状态，可用位置截断实现回退；有循环状态时快照会增加内存与拷贝成本。 | 在只有两个不连续空闲块、但总空闲足够的堆上执行计划，断言被拒并指出最大连续块；对 Llama 回退到已提交位置成功，对 Qwen3.5 断言 `truncate` 返回 `false`。 |

#### 组件 4：计算图与算子后端

这一层隔离模型数学、文件格式与设备平台：`compute` 定义块布局和 `Backend` 数值契约，`exec-graph` 为 Llama/Granite 预建图，`backends/aarch64` 按运行时特性选内核并回退标量。

| 权重/激活 | 数值与内存布局 | 运行时选择 | 失败或回退 |
| --- | --- | --- | --- |
| F32、F16 | F32 逐元素乘加；F16 先扩成 F32 | NEON 或 FP16 转换内核，否则标量 | 仅允许文档规定的浮点舍入误差 |
| Q4_0、Q8_0 | 32 元素一块；激活先量化成 Q8_0；块内整数乘加，再按 `d_w * d_x` 缩放 | 有 DotProd 时走 `SDOT`，否则 NEON widening，最后标量 | 量化内核要求块边界与长度精确匹配 |
| Q4_K、Q5_K、Q6_K、TQ1_0 等 | 256 元素超级块；激活用 Q8_K | DotProd/NEON 路径或标量参考 | 非 DotProd 路径多数组回退标量；低比特类型有独立内核 |

读图提示：先按权重类型分流，再按运行时特性逐级下降；标量路径不是异常分支，而是正确性基准。

```mermaid
flowchart TD
    accTitle: 一次矩阵乘如何选择算子路径
    A([权重与激活]):::entry --> B{权重类型}:::core
    B -->|F32| C[NEON 或标量]:::core
    B -->|量化| D{有 DotProd}:::core
    D -->|是| E[SDOT 内核]:::core
    D -->|否| F{有 NEON}:::core
    F -->|是| G[NEON 内核]:::core
    F -->|否| H[标量参考]:::warn
```

图中 `D -> E` 只改变整数点积的实现，不改变“块内整数和、块间按 GGML 顺序缩放”的语义；`F -> H` 也不是把整个模型降级成近似算法，而是回到同一契约的参考实现。选择发生在每个 `matvec`/`matmul` 调用内，`Aarch64` 保存的是启动时探测到的 `CpuFeatures`，不在内核中重新探测硬件。

源码：`backends/aarch64/src/lib.rs` 的 `Aarch64::matvec`（节选，注释为讲解补充）。

```rust
GgmlType::Q8_0 | GgmlType::Q4_0 => {
    // 激活已在会话内按行量化；这里只校验长度，避免内核越界读。
    let xq = x.q8.expect("quantized matvec requires q8 activation");
    assert_eq!(xq.len(), w.cols() / QK * Q8_0_BLOCK_BYTES);
    if self.dotprod() {
        if w.ty() == GgmlType::Q8_0 {
            // SAFETY: 运行时特性已确认，矩阵与激活长度已在上方验证。
            unsafe { neon::matvec_q8_0_sdot(w, xq, rows, out) };
        } else {
            // SAFETY: 同上，走 Q4_0 块布局。
            unsafe { neon::matvec_q4_0_sdot(w, xq, rows, out) };
        }
    } else if w.ty() == GgmlType::Q8_0 {
        // 没有 DotProd 时仍可用 NEON widening 路径，结果与标量在容差内一致。
        unsafe { neon::matvec_q8_0_neon(w, xq, rows, out) };
    } else {
        unsafe { neon::matvec_q4_0_neon(w, xq, rows, out) };
    }
    return;
}
```

对 Llama/Granite，`Session` 创建时构造嵌入、单层解码、单层预填充和输出头四张图，并生成 CPU 放置计划；执行复用状态缓冲，无需每 token 建图。Qwen3.5 与 LFM3 走各自的专用前向状态；它们包含循环或卷积状态，无法套用同一线性图模板。所有路径共享 `Backend` 数值契约。

**设计与实践**

| 核心设计与不变量 | 可迁移实践 | 适用边界与代价 | 边界测试与预期 |
| --- | --- | --- | --- |
| 算术与文件格式、平台调度解耦；标量实现定义正确性，优化内核只能在文档容差内偏离；量化激活与权重块必须一一对应。防止“优化路径改变 token 结果”和“无特性 CPU 无法运行”。 | 先把参考实现做成可执行规范，再为 SIMD 写对照测试；把硬件特性探测放到边界一次完成。最小契约是：每种权重类型都有明确的块布局、激活布局与可接受误差。代价是维护多套内核与测试向量；更简单的替代是只保留 NEON 基线，但会失去 DotProd 的吞吐。 | 适合需要多代 ARM 设备与标量兜底的推理引擎；在单一受控硬件上可只编译一条最优路径。低比特量化会牺牲质量换内存，K 量化还要求按 256 元素超级块组织张量。 | 用同一组 Q4_0 输入分别跑标量、NEON、DotProd，断言 Q8_0 激活量化逐位一致、点积在容差内；注入一个长度不是 32 倍数的激活，断言在进入 unsafe 内核前被长度检查拒绝。 |

**子系统 B 的设计与实践**

| 维度 | 结论 |
| --- | --- |
| 组件如何分工 | 会话拥有可写状态与生命周期；计算层拥有数值契约与硬件路径；模型层只提供只读视图。三者之间用借用关系连接，而不是互相拥有。 |
| 共同保证 | 会话预算覆盖 KV、循环状态、卷积历史和 scratch；计算路径在每个 token 上都遵守同一数值契约；模型释放前必须没有存活会话。 |
| 可迁移实践 | 把“状态容器”和“纯计算”拆开：状态容器负责预算、位置与复位，纯计算只接收只读权重和输入缓冲。适用条件是同一算力要服务多种模型或多种硬件；代价是要维护显式的状态生命周期和数值容差。更简单的替代是把状态和服务写成一个对象，但很难同时支持多会话与多后端。最小契约：计算函数不分配、不修改权重、不读取未声明的全局状态；状态容器必须在构造前完成容量检查。边界测试：在令牌位置等于 `context_len` 时调用 `decode`，断言返回 `ContextExhausted` 且位置不变；用超出上下文的 prefill 输入，断言不会写入 KV。 |

### 子系统 C：并行执行与交互闭环

这一层把一次 token 计算拆到多个核心，再把 logits 变成用户能看见的文本。并行组件只负责“任务如何发布、完成与回收”，对话组件负责“哪一轮算提交、哪一段算可见”。

#### 组件 5：并行工作池

工作池是一个 fork-join 执行器：调用核发布一个栈上的任务描述，其他核按原子计数器领取行块，全部写回后再由调用核回收任务描述。它不拥有 KV 或模型，只接收闭包与任务数；任务边界落在完整的权重行组上，保证量化布局的内核起点仍然对齐。

| 用法 | 触发条件 | 调用入口 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 行切分矩阵乘 | batch 或 decode 的矩阵乘超过内联阈值 | `crates/inference-core/src/lib.rs` 的 `matmul_pooled` / `split_rows` | 权重、激活、行范围 → 输出行 | 任务超时 panic；嵌套 `run` 立即 panic |
| 注意力头并行 | 多 token 或注意力工作量足够 | `attention_pooled`、`WorkerPool::run_chunked` | Q、KV、head 几何 → 每个 head 的输出 | 工作池只有一个执行者时走串行路径 |
| 运行时配置 | 启动参数 `bmllm.pool=<mask>` | `kernel/src/lib.rs` 的 `apply_pool_mask` | 十六进制核掩码 → 参与者集合 | 解析失败保留默认并打印错误 |

读图提示：任务描述在栈上，它的生命周期比“任务完成”更短；图中最后的回收节点必须等所有工作核都离开任务描述才能执行。

```mermaid
flowchart TD
    accTitle: 一次矩阵乘如何把行块交给工作池
    A([矩阵乘请求]):::entry --> B{工作量足够}:::core
    B -->|否| C([本地串行完成]):::ok
    B -->|是| D[发布任务与掩码]:::async
    D --> E[工作核领取行块]:::async
    E --> F[写回并原子计数]:::store
    F --> G[两阶段回收]:::core
    G --> H([返回并释放]):::ok
```

`D` 发布的不只是一个任务指针，还包含参与者位图与提交序号；`E` 中各核原子地领取行块，避免慢核固定分配一大块而拖住整个 fork-join。`F` 完成后，调用核先等任务计数到达 `n_tasks`，再等所有被唤醒的工作核把 `idle` 位置上，最后才允许释放栈上的任务描述。两阶段不能合并，否则慢核可能还在读取已经复用的栈帧。

源码：`crates/worker-sync/src/lib.rs` 的 `RunLock::publish`（节选，注释为讲解补充）。

```rust
pub fn publish(&mut self) -> u64 {
    // 参与者集合在持锁期间固定，任务发布后不能再被配置修改。
    let mask = self.participants() & MASK;
    // 清空上一轮的 idle 位，防止新任务误以为所有核都已离开。
    self.pool.idle.store(0, Ordering::Release);
    let sequence = self.pool.sequence.load(Ordering::Relaxed).wrapping_add(1);
    self.pool.sequence.store(sequence, Ordering::Relaxed);
    // 序号与参与者位图打包成一个机器字，一次 release store 发布。
    let word = (sequence << MASK_BITS) | mask;
    self.pool.submit.store(word, Ordering::Release);
    mask
}
```

释放前调用核执行两条有界等待，均使用通用计数器计时，避免在 QEMU 或不同主频上把自旋次数误当时间。源码：`platform/qemu-virt/src/worker.rs` 的 `WorkerPool::run_beside`（节选，注释为讲解补充）。

```rust
wait_bounded(
    || job.done.load(Ordering::Acquire) >= n_tasks,
    || job.done.load(Ordering::Acquire) as u64,
    TASK_WAIT_TIMEOUT_SECS,
    "task completion",
);
// 任务完成不等于工作核已经停止访问栈上的 job；必须再等 idle 位。
wait_bounded(
    || POOL.all_idle(secondaries),
    || 0,
    IDLE_WAIT_TIMEOUT_SECS,
    "secondary idle",
);
JOB.store(core::ptr::null_mut(), Ordering::Release);
drop(lock); // 释放运行锁后，下一次提交才可能覆盖参与者配置
```

**设计与实践**

| 核心设计与不变量 | 可迁移实践 | 适用边界与代价 | 边界测试与预期 |
| --- | --- | --- | --- |
| 任务描述的所有权留在调用核；工作核只借用它；一次提交的参与者集合不可变；`run` 重入或并发提交直接失败。防止“丢失唤醒”“未确认就复用栈帧”“嵌套 fork-join 死锁”。 | 用“提交字 = 代次 + 参与者掩码”发布任务，先发布任务内容再发布提交字；回收必须等到任务完成和所有被唤醒的工作核空闲两个条件。最小契约：非参与者不得触碰任务，任务返回前栈帧不得释放。代价是协议状态与等待超时更复杂；更简单的替代是每核一个队列加 JoinHandle，但那会引入堆分配并失去裸机零分配优势。 | 适用于 8 核以内、任务可按行独立切分、无取消需求的内核或实时运行时；通用线程池可依赖锁与条件变量。若任务可能长时间阻塞，必须补取消协议，否则只能靠超时 panic。 | 让一个工作核在完成行块后延迟置空闲位，断言调用核尚未返回；在任务回调里再次调用 `run`，断言立即 panic。 |

#### 组件 6：对话与输出控制

对话层把“位置”提升为“用户可见的一轮对话”：`Conversation` 记录上一提交边界、当前轮次的已采样 token、结束符与结束后缀，`CoreEngine` 把一次长生成拆成每次最多一块的 `prefill` 或一个 token 的 `decode`，以便 TUI 在层间检查 Stop、热限和界面事件。

| 用法 | 触发条件 | 调用入口 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 触摸聊天 | 用户提交一轮问题 | `crates/tui/src/engine.rs` 的 `step_decoding` | token → `EngineStep::Token` 文本 | 生成错误走 `abort_turn`，不提交半截回答 |
| 主机单轮生成 | `bmllm run --prompt` | `platform/hosted/src/main.rs` 的 `cmd_run` | prompt → 标准输出与 token 统计 | `prefill`/`decode` 错误直接返回 |
| 流式显示 | 每个采样 token | `tokenizer::Utf8Stream` 与 `Sampler` | token id → 完整 UTF-8 片段 | 不完整序列留在 `pending`，非法序列替换为 U+FFFD |

读图提示：输出不是“采样完再统一打印”，而是“采样 → 字节 → UTF-8 流”逐步推进；Stop 可以发生在采样前、token 计算中或一轮结束后。

```mermaid
flowchart TD
    accTitle: 一轮聊天如何从输入走到可见输出
    A([用户提交问题]):::entry --> B[开始一轮对话]:::core
    B --> C[[预填充提示词]]:::async
    C --> D[采样下一个 token]:::core
    D --> E[转字节并流式显示]:::core
    E --> F{停止或结束}:::core
    F -->|继续| D
    F -->|停止| G[提交可见部分]:::warn
    F -->|结束| H[提交整轮]:::ok
```

`E` 必须做字节拼接而不是直接把 token 字节当 UTF-8：一个中文字符可能跨两个 token，`Utf8Stream` 会保留不完整前缀到下一次 `push`。`F` 的三条边对应三种收束：继续则回到采样；用户 Stop 则保留已经显示的助手文本并补结束符；模型结束或到达上限则提交整轮。`Sampler::sample` 在温度低于 `MIN_SAMPLING_TEMPERATURE` 或候选缓冲预留失败时，回到下面的贪心路径。

源码：`crates/inference-core/src/sampler.rs` 的 `Sampler::greedy`（节选，注释为讲解补充）。

```rust
fn greedy(logits: &[f32]) -> u32 {
    let mut best_id = 0usize;
    let mut best = logits[0];
    for (i, &v) in logits.iter().enumerate().skip(1) {
        // 严格大于：并列时保留更小的 token id；NaN 永远不比较为胜者。
        if v > best {
            best = v;
            best_id = i;
        }
    }
    best_id as u32
}
```

流式文本的边界由 `Utf8Stream` 维护；它不是简单按长度切片，而是识别 UTF-8 前导字节与可能合法的前缀。

源码：`crates/tokenizer/src/lib.rs` 的 `Utf8Stream::push`（节选，注释为讲解补充）。

```rust
// 节选：Utf8Stream::push 的 while 循环内，当前 token 末尾截断在多字节字符中间。
// i 是当前字节下标，b 是前导字节，width 是它声明的字符宽度。
if i + width > p.len() {
    let avail = p.len() - i;
    let cont = |x: u8| (0x80..=0xBF).contains(&x);
    let mut prefix_ok = true;
    if avail >= 2 {
        let b1 = p[i + 1];
        // 特殊前导字节对第二字节有额外范围约束，避免把过长编码当作合法前缀。
        prefix_ok = match b {
            0xE0 => (0xA0..=0xBF).contains(&b1),
            0xED => (0x80..=0x9F).contains(&b1),
            0xF0 => (0x90..=0xBF).contains(&b1),
            0xF4 => (0x80..=0x8F).contains(&b1),
            _ => cont(b1),
        };
    }
    if prefix_ok && avail >= 3 && width == 4 {
        prefix_ok = cont(p[i + 2]);
    }
    // 前缀仍可能拼成合法字符时保留，等下一个 token；否则立即报替换字符。
    if prefix_ok {
        break;
    }
    emit("\u{FFFD}");
    i += 1;
    continue;
}
```

**子系统 C 的设计与实践**

| 维度 | 结论 |
| --- | --- |
| 组件如何分工 | 工作池只执行可并行任务，不解释 token；对话层只决定轮次和可见文本，不实现算子。并行结果写回调用核提供的缓冲区，对话层通过会话推进状态。 |
| 共同保证 | 工作池在任务描述释放前等到所有核离开；对话层只在提交边界写入历史；二者都不依赖平台线程调度器，因此可在裸机与主机复用。 |
| 可迁移实践 | 把“并发任务生命周期”和“业务提交语义”分开：先保证内存安全，再定义取消/失败。适用条件是任务必须零分配、有明确 fork-join 边界；代价是必须自己处理超时和参与者位图。更简单的替代是用 `rayon` 或线程池 JoinHandle，但需要堆与操作系统线程。最小契约：任务完成与任务描述可释放是两个事件；用户可见输出与模型已提交位置也是两个事件。边界测试：在 Stop 到达时检查首 token 尚未产生和已产生两种情形，前者回滚、后者提交可见部分；在工作核延迟确认时断言调用核不返回。 |

## 核心运行链路

```mermaid
flowchart TD
  accTitle: TUI 提问的三段拆分
  N0["TUI 提问"]
  N1["启动准备"]
  N2["请求生成"]
  N3["中途取消"]
  N0 -->|"拆为启动段"| N1
  N0 -->|"拆为请求段"| N2
  N0 -->|"拆为取消段"| N3
```

下面的时序沿用全景图中的名称，并把一次 TUI 提问拆成“启动准备”“请求生成”“中途取消”三段。启动段重点看所有权如何从文件交给 `Model`、再借给 `Session`；请求段重点看同步等待与工作池异步接手的边界；取消段重点看谁有权决定提交还是回滚。

### 启动：从镜像到可规划的会话

```mermaid
flowchart TD
  accTitle: 成功启动如何创建会话
  N0["模型加载"]
  N1["内核"]
  N2["CoreEngine"]
  N3["会话"]
  N0 -->|"加载一次"| N1
  N1 -->|"最大连续块准入"| N2
  N2 -->|"预算复核后创建"| N3
```

这条链路展示一次成功启动。模型只加载一次；内核先用实际堆的最大连续块做准入，`CoreEngine` 再做预算复核，最后才创建会话。

```mermaid
sequenceDiagram
    accTitle: 裸机 TUI 从启动到会话就绪的时序
    participant P as 平台
    participant K as 内核
    participant M as 模型存储
    participant G as GGUF
    participant E as CoreEngine
    participant S as Session
    P->>K: 进入 stage 2 并交出参数
    K->>M: 选择模型并读取 sidecar
    M->>M: 加载并校验同一份字节
    M-->>K: 模型字节与校验结果
    K->>G: 解析头部与张量
    G-->>K: Model 与只读视图
    K->>K: 计划并核对连续块
    K->>E: 构造 TUI 引擎
    E->>S: 预算复核并创建会话
    S-->>E: KV 与 scratch 已就绪
    E-->>K: 可以开始对话
```

`M` 返回拥有所有权的 `LoadedModel`，`G` 的 `Model` 借用它，`S` 再借用 `Model` 与平台工作池。内核的 `K -> K` 检查的是堆上最大连续块；`E` 内只复核预算，所以 `K -> E` 之前已经完成碎片检查。任一门拒绝，都不会进入“已就绪”状态。

::success[内核与引擎共享同一个只读模型，会话只分配自己的 KV 与 scratch。]

源码：`kernel/src/tui_mode.rs` 的 `engine_and_bench`（节选，省略拒绝后的日志打印，注释为讲解补充）。

```rust
// plan_sizes 由前文的 Session::plan 缓冲清单逐个收集而来。
let heap = crate::board::heap::stats();
let budget_usable = self.memory_budget().usable();
if let ContiguousAdmission::Refused {
    index,
    bytes,
    largest_free_block,
    budget_headroom,
} = admit_contiguous(
    &plan_sizes,
    Some(budget_usable),
    Some(heap.largest_free_block),
) {
    self.admission_refusals = self.admission_refusals.saturating_add(1);
    let largest = largest_free_block.unwrap_or(0);
    let headroom = budget_headroom.unwrap_or(0);
    let name = plan.buffers().get(index).map(|b| b.name).unwrap_or("session-buffer");
    let message = format!(
        "session buffer {} needs {} bytes but largest free block is {} bytes (budget headroom {} bytes, budget usable {} bytes; total free {} bytes is not proof of contiguous space)",
        name, bytes, largest, headroom, budget_usable, heap.free_bytes,
    );
    return Err(ModelHostError::new(ModelErrorKind::OutOfBudget, message));
}
// 此后 CoreEngine::new 再按同一计划复核预算，并调用 Session::new 真正分配。
```

### 请求：预填充与首 token

请求段把一次提问拆成多轮协作：`CoreEngine` 每次只推进一步，`Conversation` 把提示词按块交给 `Session`，`Session` 再把矩阵乘分给 `Backend` 和工作池，最后回到采样与文本输出。

```mermaid
sequenceDiagram
    accTitle: 一次提问从输入到首 token 的时序
    box 内核与界面
        participant U as 用户
        participant A as 应用
        participant E as CoreEngine
        participant C as Conversation
        participant S as Session
    end
    participant B as Backend
    participant W as 工作池
    U->>A: 输入问题并提交
    A->>E: start 一轮生成
    E->>C: 格式化问题 token
    E->>C: prefill_step 一块提示词
    C->>S: prefill 这一块 token
    S->>B: matmul 行范围
    S->>W: run 行任务
    W->>B: 执行行块
    B-->>W: 写回结果
    W-->>S: 确认并回收
    S-->>C: 最后一块的 logits
    C->>C: 采样并记录 token
    C-->>E: token id
    E->>E: 转字节并流式拼接
    E-->>A: EngineStep Token
    A-->>U: 显示新字符
```

图中的同步等待主要发生在 `S -> W -> B`：会话调度工作池，再由各核调用后端执行行块，直到全部确认才释放栈上的任务描述。`C` 自己持有“已采样但未必已提交”的 token，`S` 的 `pos` 只在整块或整个 token 成功后推进；即使 UI 已经显示了字符，也只有提交边界推进后才成为历史。

源码：`crates/inference-core/src/lib.rs` 的 `Session::prefill`（节选，注释为讲解补充）。

```rust
let mut done = 0usize;
while done < tokens.len() {
    let chunk_len = core::cmp::min(self.prefill_batch, tokens.len() - done);
    let base_pos = self.pos;
    // 每次只前向一个块；块内的层间 hook 可以在此刻观察热限或 Stop。
    self.forward(
        &tokens[done..done + chunk_len],
        PlacementPhase::Prefill,
        base_pos,
        backend,
        pool,
        &mut |layer| hook.between_layers(layer),
        None,
    )?;
    // 只有整块成功后才推进位置；失败块下一次会从同一 base_pos 重试。
    self.pos = base_pos + chunk_len;
    done += chunk_len;
}
```

### 取消：回滚或提交可见部分

取消最终落在 `Conversation`：没有助手 token 就回滚，有就尝试补结束符提交；若结束符放不下上下文，再退回上一提交边界。TUI 的层间 Stop 在预填充阶段走 `Cancelled` 回滚，在解码阶段则完成当前 token 后延迟补结束符。

```mermaid
sequenceDiagram
    accTitle: 取消时回滚与部分提交的分支
    participant U as 调用方
    participant C as Conversation
    participant S as Session
    participant K as 检查点
    U->>C: cancel
    alt 尚未采样助手 token
        C->>C: rollback
        C-->>U: RolledBack
    else 已有助手 token
        C->>S: 解码结束符
        alt 结束符放得下
            S-->>C: 新提交边界
            C-->>U: CommittedPartial
        else 上下文不足
            C->>C: rollback
            C-->>U: RolledBack
        end
    end
```

关键不在停在哪，而在停下位置能否回退。`truncate` 对 Llama 只改 `pos`，旧 KV 槽会被下次写入覆盖；Qwen3.5 的循环状态与卷积历史不能按位置覆盖，必须先恢复轮次检查点，失败时宁可重置。TUI 在层间检查 `StopHook`，解码中收到 Stop 时会完成当前 token 后调用 `close_reply(false)`，把结束符延后到 `unapplied`；运行错误则走 `abort_turn`，不保留部分输出。

源码：`crates/tui/src/engine.rs` 的 `CoreEngine::abort_turn`（节选，注释为讲解补充）。

```rust
fn abort_turn(&mut self) {
    // 错误路径不能提交部分输出；只有用户取消才允许保留已经显示的 token。
    self.conv.discard_turn();
    // 循环模型可能没有可回退检查点，需同步历史镜像，避免它比会话多。
    self.sync_dropped_history();
    self.clear_turn_state();
    self.state = CoreState::Idle;
}
```

## 关键机制与设计取舍

下面的四个机制覆盖“模型可信”“内存可准入”“状态可回退”“并行可回收”。每个机制先给关系图，再解释边界与源码；文中会区分源码事实与基于结构的推断。

### 机制：有界解析与同字节校验

读图目标：理解为什么“先哈希再重新打开文件”在裸机上既昂贵又不安全，而同一份字节的校验能同时解决身份与边界问题。

```mermaid
flowchart TD
    accTitle: 模型校验如何绑定同一份字节
    A([读取 sidecar]):::entry --> B{策略允许缺失}:::core
    B -->|拒绝| X([缺少摘要失败]):::danger
    B -->|允许或已找到| C[(加载模型到内存)]:::store
    C --> D[对同一缓冲区算哈希]:::core
    D --> E{与 sidecar 相等}:::core
    E -->|否| Y([校验失败丢弃]):::danger
    E -->|是| F([生成只读视图]):::ok
```

`B` 决定缺 sidecar 时是否继续，`C` 之后 `D` 只对刚加载的内存计算摘要；这样 `E` 的对象就是马上要解析的字节，而不是“另一次打开可能不同的文件”。`sidecar` 路径本身也必须是合法路径、大小受限并可由文件系统读取，否则恶意路径或超大 sidecar 会在校验前耗掉内存。

源码：`crates/model-store/src/integrity.rs` 的 `read_sidecar`（节选，注释为讲解补充）。

```rust
let mut side = String::from(path);
side.push_str(".sha256"); // sidecar 与模型同目录，名称为模型路径追加 .sha256
// 先校验 sidecar 也是合法存储路径，避免拼接后逃逸或超长路径。
if storage_api::validate_path(&side).is_err() {
    return Ok(None);
}
let size = match store.size(&side) {
    Ok(size) if size <= 4096 => size, // 摘要文件只可能是少量文本；超过即视为损坏
    Ok(_) => return Err(ModelError::BadSidecar),
    Err(StorageError::NotFound) => return Ok(None),
    Err(e) => return Err(e.into()),
};
let mut buf = zeroed(size as usize)?;
read_exact_at(&mut FileRead { store, path: &side }, 0, &mut buf)?;
Ok(Some(parse_sidecar(&buf)?))
```

这里的取舍很清楚：整模型读入内存换来“只读一次、校验一次、零拷贝解析”，代价是模型必须完整驻留，且需要一块连续缓冲区。从 `LoadedModel` 的接口与裸机加载路径看，这是有意的整体加载选择，材料未说明作者曾评估过 `mmap` 方案；在裸机路径里，显式拥有字节比依赖页缓存更容易给出可审计的内存账本。

### 机制：先计划后准入的连续内存

读图目标：看清预算不足与碎片不足是两种不同的拒绝，为什么只看总空闲会误判。

```mermaid
flowchart TD
    accTitle: 会话分配前的计划与两级准入
    A([会话选项]):::entry --> B[[列出每个连续缓冲区]]:::core
    B --> C{预算余量足够}:::core
    C -->|否| X([拒绝并指出块名]):::danger
    C -->|是| D{最大连续块足够}:::core
    D -->|否| X
    D -->|是| E[(分配会话缓冲)]:::store
    E --> F([会话可用]):::ok
```

`B` 不分配真实内存，只产生带名称、类别与字节数的清单；`C` 检查总预算，`D` 检查当前最大连续块。每通过一个缓冲区，准入逻辑就从最大连续块里扣除对应字节，因为下一次分配会再次消耗这一段连续空间；最后 `E` 仍用可失败分配器创建真实对象，准入只是提前拒绝，不是内存安全保证。

源码：`crates/inference-core/src/memory.rs` 的 `admit_session_plan`（节选，注释为讲解补充）。

```rust
pub fn admit_session_plan(
    plan: &SessionPlan,
    budget: Option<u64>,
    largest_free_block: Option<u64>,
) -> Result<(), SessionAdmissionRefusal> {
    let mut live = 0u64;
    let mut largest = largest_free_block;
    for (index, buffer) in plan.buffers().iter().enumerate() {
        let over_budget = budget.is_some_and(|limit| buffer.bytes > limit.saturating_sub(live));
        let fragmented = largest.is_some_and(|limit| buffer.bytes > limit);
        if over_budget || fragmented {
            // 精确指出是第几块、哪一块被拒，便于区分 KV 与 scratch 的压力。
            return Err(SessionAdmissionRefusal {
                index, buffer_name: buffer.name, bytes: buffer.bytes,
                plan_total_bytes: plan.total_bytes(), budget,
                budget_headroom: budget.map(|limit| limit.saturating_sub(live)),
                largest_free_block,
            });
        }
        live = live.saturating_add(buffer.bytes);
        // 分配这一块会消耗最大连续块；不能把同一段空间重复算给下一块。
        largest = largest.map(|limit| limit.saturating_sub(buffer.bytes));
    }
    Ok(())
}
```

::principle[把“预算”和“可放置”分开检查，并把失败归因到具体缓冲区。] 这样前端可以在构造任何状态前告诉用户是 KV 太大、scratch 太大，还是堆被切碎；代价是调用方必须提供可信的最大连续块，否则准入无法判断碎片。

### 机制：取消时提交可见部分，错误时不提交

读图目标：区分“用户取消”和“生成错误”，并理解一次回答在什么条件下成为已提交历史。

```mermaid
stateDiagram-v2
    accTitle: 一轮对话的提交与回滚状态
    [*] --> 空闲
    空闲 --> 预填充: 提交问题
    预填充 --> 解码: 首个 token
    预填充 --> 已回滚: 停止或错误
    解码 --> 已提交: 结束符或上限
    解码 --> 部分提交: 停止
    解码 --> 已回滚: 运行错误
    部分提交 --> 空闲
    已提交 --> 空闲
    已回滚 --> 空闲
    预填充 --> 待恢复: 上下文耗尽
    解码 --> 待恢复: 上下文耗尽
    待恢复 --> 已回滚: 有检查点
    待恢复 --> 重置: 无检查点
    重置 --> 空闲
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 | 无未提交轮次 | 会话位置在最后提交边界 | 开始新一轮或显式 reset |
| 预填充 | 已入队用户轮次，尚未产生助手 token | 取消只回滚提示词，不留下部分回答 | 继续、停止或上下文耗尽 |
| 解码 | 至少一个助手 token 已采样 | 已显示文本不能悄悄丢弃 | 继续、停止、自然结束 |
| 已提交 | EOS、结束符或 token 上限 | 轮次末尾补齐结束 token，推进提交边界 | 开始下一轮 |
| 部分提交 | 解码阶段用户停止 | 保留已显示文本，并补结束符成为新边界 | 开始下一轮或 reset |
| 已回滚 | 预填充停止、提交失败或运行错误 | 会话回到上一提交边界，错误路径不保留半截回答 | 重新提问 |
| 待恢复 | 上下文耗尽或循环模型取消 | 先尝试截断；循环模型需要轮次快照 | 恢复检查点或 reset |
| 重置 | 无可用检查点 | 状态清空，历史镜像可能一并丢弃 | 重新开始对话，并提示用户 |

源码事实是：`cancel` 在预填充阶段调用 `rollback`，在已经采样过助手 token 时尝试提交部分回答并补结束符；如果结束符放不进上下文，则退回上一提交边界。`discard_turn` 走同一回滚路径，但只由错误路径调用；用户可见的半截回答与运行错误产生的半截结果因此不可能混为一谈。

源码：`crates/inference-core/src/conversation.rs` 的 `Conversation::cancel`（节选，为聚焦主路径省略 MTP 回退与提交后的字段重置，注释为讲解补充）。

```rust
pub fn cancel(&mut self) -> CancelOutcome {
    if self.queued.is_empty() {
        return CancelOutcome::RolledBack;
    }
    // 预填充阶段没有助手 token：整轮丢弃，回到上一提交边界。
    if self.has_pending_prefill() || self.assistant_sampled == 0 {
        self.rollback();
        return CancelOutcome::RolledBack;
    }
    let assistant_tokens = self.assistant_sampled;
    // 已经显示过助手文本：尝试补结束符并把这些 token 提交为新边界。
    for tok in self.commit_tail() {
        if self.mtp_decode_one(tok, self.backend, self.pool, &mut NoHook).is_err() {
            // 结束符放不进上下文：宁可回到上一轮，也不留下无法继续的半截轮次。
            self.rollback();
            return CancelOutcome::RolledBack;
        }
    }
    self.boundary = self.session.position();
    self.queued.clear();
    self.assistant_sampled = 0;
    self.recovery = Some(Recovery::Recovered);
    CancelOutcome::CommittedPartial { assistant_tokens }
}
```

```mermaid
flowchart TD
  accTitle: 回退如何逐级降级
  N0["rollback"]
  N1["truncate"]
  N2["检查点"]
  N3["重置"]
  N0 -->|"先试"| N1
  N1 -->|"失败后"| N2
  N2 -->|"不可用时"| N3
```

循环模型不能只靠截断：先试 `truncate`，失败再看检查点，不可用才重置。源码：`Conversation::rollback`（`crates/inference-core/src/conversation.rs`，节选，略去模板历史与 MTP 回退）。

```rust
fn rollback(&mut self) {
    if self.session.position() != self.boundary {
        if self.session.truncate(self.boundary) {
            // Llama：直接改位置，旧 KV 槽会被下一次写入覆盖。
            self.clear_after_rollback();
            self.recovery = Some(Recovery::Recovered);
            return;
        }
        let restored = match self.checkpoint.as_ref() {
            Some(cp) if cp.boundary() == self.boundary => cp.restore(&mut self.session),
            _ => false,
        };
        if restored {
            self.clear_after_rollback();
            self.recovery = Some(Recovery::Recovered);
            return;
        }
        // Qwen3.5 且没有可用快照：不能保留已丢弃 token 的循环状态，只能重置。
        self.reset();
        self.recovery = Some(Recovery::Reset);
    }
}
```

::warning[取消是用户可见语义，错误是系统语义；两者共用底层回滚，但绝不能共用“是否保留部分输出”的决策。] 快照会把回滚成本前移到内存与轮次边界，换来部分取消时的连续性；如果模型状态可重放且上下文较短，直接重置并重放历史也是可接受的简化。

### 机制：fork-join 的发布与栈生命周期

读图目标：理解为什么“任务完成”与“任务描述可释放”必须拆成两个阶段，以及丢失唤醒是怎样被启动握手排除的。

```mermaid
sequenceDiagram
    accTitle: 工作核如何加入并确认一次栈上任务
    box 内核
        participant P as 调用核
        participant W as 工作核
        participant S as 共享字
        participant J as 栈任务
    end
    W->>S: join 先读提交字
    W->>S: 再登记 ready 位
    P->>J: 写入任务闭包与计数
    P->>S: publish 序号与参与者掩码
    P->>W: sev 唤醒
    W->>S: poll 比较序号
    W->>J: 领取并执行行块
    W->>S: acknowledge 置 idle 位
    P->>S: 等待任务完成与空闲
    S-->>P: 掩码确认完毕
    P->>J: 释放栈帧
```

`join` 必须先读 `submit` 再登记 `ready`：如果顺序反过来，工作核可能先宣布就绪、随后错过已经发布的提交，调用核又以为它已经看到任务，从而永久等待。`publish` 把序号和参与者掩码压进同一个原子字，使“这是哪一轮”和“谁该看这一轮”不可分割；非参与者即使看到新序号，也不会触碰栈上的任务。

==任务完成只说明输出已写回，不能说明工作核已经停止读取任务描述。==

源码：`crates/worker-sync/src/lib.rs` 的 `PoolState::join` 与 `poll`（节选，注释为讲解补充）。

```rust
pub fn join(&self, core: usize) -> Watcher {
    // 先读当前提交字，再把自己标记为 ready；反序会制造“已就绪但错过任务”的窗口。
    let watcher = Watcher {
        seen: self.submit.load(Ordering::Acquire),
    };
    self.ready.fetch_or(1 << core, Ordering::Release);
    watcher
}

pub fn poll(&self, watcher: &mut Watcher, core: usize) -> Option<bool> {
    let word = self.submit.load(Ordering::Acquire);
    if word == watcher.seen {
        return None; // 没有新提交，继续等待
    }
    watcher.seen = word;
    // 返回自己是否属于这一轮；非参与者不得读取 Job 指针。
    Some(word & (1 << core) != 0)
}
```

这里用“大而化之”的架构判断是：裸机没有调度器提供的线程安全栈，调用核只能用自己的栈保存任务描述，因此必须额外设计确认阶段；在通用线程库里，`JoinHandle` 把对象放进堆并延长生命周期，问题被分配器和运行时掩盖了。前者省掉了分配，后者更容易写对，这就是该机制真正的取舍。

## 实践建议与设计启示

```mermaid
flowchart TD
  accTitle: 复现为何不能跳过四个边界
  N0["复现"]
  N1["推理数学"]
  N2["模型可信"]
  N3["内存准入"]
  N4["取消提交"]
  N5["任务回收"]
  N6["常见错误"]
  N0 -->|"直接抄"| N1
  N1 -->|"跳过四个边界"| N6
  N2 -->|"被跳过"| N6
  N3 -->|"被跳过"| N6
  N4 -->|"被跳过"| N6
  N5 -->|"被跳过"| N6
```

复现时最容易犯的错，是直接抄推理数学却跳过“模型可信、内存准入、取消提交、任务回收”这四个边界。下面先给最小接入路径与运行边界，再给选型、排障和迁移对照。

### 最小接入路径

读图目标：先用主机验证推理核心和固定向量，再把同一份内核镜像放进 QEMU，最后才是真机；每一步只增加一个变量。

```mermaid
flowchart TD
    accTitle: 从主机复现到 QEMU 的最小接入路径
    A([克隆仓库]):::entry --> B[下载并校验模型]:::core
    B --> C[构建主机 CLI]:::core
    C --> D[运行 bmllm run]:::core
    D --> E{输出符合预期}:::core
    E -->|是| G([运行 QEMU 镜像]):::async
    E -->|否| F[检查量化与后端]:::warn
    F --> D
```

主机路径先验证 GGUF、tokenizer、采样与后端；`tools/models/fetch.sh` 会下载固定版本模型并核对 SHA-256，再构建固定版本的转换与量化工具。QEMU 路径随后验证同一内核能从启动参数走到推理模式，并用参考 token 向量对照；它不能替代真机性能或热行为。

```bash
git clone https://github.com/quanliew28/baremetal.llm
cd baremetal.llm
tools/models/fetch.sh
cargo build --release -p platform-hosted
# 先看模型类型、上下文与量化信息，再开始生成。
target/release/bmllm info --model models/stories15M-q4_0.gguf
target/release/bmllm run --model models/stories15M-q4_0.gguf \
    --prompt "Once upon a time" -n 64
tools/qemu-infer.sh
```

### 运行边界与启动参数

读图目标：分清哪些文件留在开发机、哪些镜像进入 QEMU、哪些内容在 POCO F3 上只读；不要把“主机模型文件”和“手机模型盘”混为同一存储。

```mermaid
flowchart TD
    accTitle: 开发机、QEMU 与手机的部署边界
    subgraph Host["开发机"]
        CLI[bmllm CLI]:::entry
        IMG[(镜像与模型文件)]:::store
    end
    subgraph Emu["QEMU 虚拟机"]
        QK[裸机内核]:::core
        VD[(虚拟磁盘)]:::store
    end
    subgraph Phone["POCO F3 内存"]
        PK[裸机内核]:::core
        DSU[(只读模型盘)]:::store
    end
    CLI --> IMG
    IMG -->|启动镜像| QK
    QK -->|virtio| VD
    IMG -.->|fastboot boot| PK
    PK -->|只读读取| DSU
```

主机只负责构建与提供文件；QEMU 通过 `virtio-blk` 读取虚拟磁盘，真机则把内核镜像放入 RAM、从只读模型盘取权重。虚线表示 `fastboot boot` 的“载入内存后引导”，没有写到手机存储；`no_install` 不是代码保证，而是部署流程与形态选择共同保证的结果，任何 `fastboot flash` 都会破坏这个边界。

::warning[RAM-only 启动依赖引导与部署纪律，代码无法替代禁止写入的流程。]

真机启动参数模板如下，`MODEL_PATH` 需要替换为只读模型盘上的实际路径；`bmllm.stage=2`、模式和三项失效保护都来自启动参数解析。

```bash
# 模板：只用于 RAM-only 启动；不要改成 flash 或 erase
# 模型路径必须来自设备上的只读模型盘，不是开发机的 models 目录。
CMDLINE="bmllm.stage=2 bmllm.mode=tui \
  bmllm.model=${MODEL_PATH} \
  bmllm.failsafe=reset bmllm.wdt=on bmllm.deadline=600 \
  bmllm.pool=f0"
# 将上面的字符串传给 tools/alioth-bootimg.sh 的 --cmdline。
# 由人工核对镜像 SHA-256 后，再执行 fastboot boot 载入内存。
```

### 选型：先确定要验证什么

读图目标：主机、QEMU、Android 与真机不是“性能从弱到强”的直线，而是验证目标不同的证据来源。

```mermaid
flowchart TD
    accTitle: 选择运行入口时先确定证据目标
    A([先选验证目标]):::entry --> B{能在主机验证}:::core
    B -->|是| C[bmllm CLI]:::ok
    B -->|否| D{要验证裸机路径}:::core
    D -->|否| E[Android JNI]:::ok
    D -->|是| F{有 POCO F3}:::core
    F -->|是| G[RAM 启动]:::ok
    F -->|否| H[QEMU virt]:::warn
```

如果问题只涉及格式、采样或数值，主机 CLI 最省事；涉及 Android 页面与 JNI，用 Android 应用；涉及启动、触摸、热限、PSCI 或工作核，QEMU 能验证逻辑，但只有 POCO F3 能验证真实硬件。`bmllm.pool=f0` 这类调整不能直接搬到 QEMU 或 Android，因为核编号与调度环境不同。

### 排障：按可观察症状分段

读图目标：先用日志把问题定位到启动、模型、会话还是运行期，再决定下一步检查；不要一看到没有输出就同时怀疑模型与硬件。

```mermaid
flowchart TD
    accTitle: 启动异常的定位路径
    A([启动失败或异常]):::entry --> B{能看到阶段一日志}:::core
    B -->|否| C[检查镜像头与 DTB]:::warn
    B -->|是| D{模型来源成功}:::core
    D -->|否| E[核对摘要与路径]:::warn
    D -->|是| F{会话准入通过}:::core
    F -->|否| G[降低上下文或量化]:::warn
    F -->|是| H[检查池掩码与热限]:::warn
```

阶段一没有画面，先查镜像头、DTB 与 `fastboot boot` 是否真的跳转；能看到 `BMLLM: MODEL_SOURCE refused`，就查路径、sidecar 和预算；看到 `session admission refused` 时日志会给出具体缓冲区名字与最大连续块，优先降低上下文、换更小的 KV 类型或更小的量化，而不是反复重启；能进入模式但生成中断，再看 `THERMAL STOP`、deadline 与工作池超时。

### 迁移对照表

| 原始约束或做法 | 可以保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 模型文件不可信、无虚拟内存 | 先限定边界，再对同一份字节校验，权重视图零拷贝借用 | 有 `mmap` 的平台可映射只读文件，但仍要防截断与并发替换；可信资产可放宽哈希策略，但不能省略边界检查 | 构造溢出偏移、未对齐张量、重叠区间和错误 sidecar，断言解析器在创建会话前拒绝 |
| 会话缓冲必须逐块连续 | 计划不分配，分配按计划，失败归因到具体缓冲区 | 通用运行时可用 arena、池化分配器或显式内存块；只需总预算时可减少逐块清单，但需接受碎片风险 | 在总空闲足够、最大连续块不足的堆上执行准入，断言拒绝；再按相同计划分配，断言成功 |
| 模型有 KV 与不可回退的循环状态 | 提交边界由对话层拥有；用户取消与系统错误使用不同提交策略 | 无循环状态的模型可只做位置截断；需要持久化时可把轮次检查点写入磁盘，但恢复前要校验身份 | 在首 token 前停止、在若干 token 后停止、上下文耗尽三种时机分别验证回滚/部分提交/重置 |
| 任务描述位于调用核栈上 | 先发布任务再发布提交字；等待任务完成与确认空闲两阶段后才释放 | 有 GC 或线程池时可改用堆对象与 `JoinHandle`；自研无锁池仍需保留代次、参与者掩码与两阶段回收 | 延迟工作核置空闲位，断言调用核不返回；在任务内再次提交，断言快速失败而非死锁 |
| 无人值守设备会 panic、死循环或死机 | 给每一种“停不下来”配置独立的恢复手段；现场保留与复位分开 | 服务器可用 supervisor、健康检查与重启策略；嵌入式设备仍应保留硬件看门狗，软件 deadline 不能替代它 | 分别注入崩溃、可中断死循环、屏蔽中断死锁，断言只有对应机制能恢复且不会重复复位 |

### 已知限制与简化建议

| 限制 | 对复现的影响 | 何时可以简化 |
| --- | --- | --- |
| 裸机只支持 Xiaomi POCO F3，其他机型未验证 | 板级、供电、触摸、显示与热传感器都不可假定通用 | 只做算法或格式验证时，直接在主机和 QEMU 上做，不碰真机 |
| QEMU 是模拟执行 | 可以验证 token、内存边界与并发协议，不能验证真实速度与热行为 | 性能结论必须回到目标设备；没有真机时不要把 QEMU 数字写进性能表 |
| 大尺寸 MoE、NPU、默认 GPU 加速不在支持范围 | 不能把 GPU 或 MoE 结论外推到所有模型 | 只跑稠密小模型时可完全走 CPU；GPU 仅作为按模型、按固件启用的实验路径 |
| 项目处于 alpha，接口会变 | 不应把内部结构体当作稳定 SDK | 复用设计原则而非固定符号；只依赖 `Backend`、`Session`、`Storage` 这类边界时，升级成本最低 |
| 部分性能与硬件结论依赖单台设备 | 仓库文档区分主机、QEMU 与真机，但未给出所有分支的独立复现记录 | 性能、热行为与触摸路径必须按目标设备复测；源码未说明的分支在本文不作推断 |

## 参考来源

### 相关高星 GitHub 仓库

- [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp)：对照 GGUF 量化格式、CPU 算子实现与完整推理栈，帮助理解本项目为何只保留一部分格式与架构。
- [ggml-org/ggml](https://github.com/ggml-org/ggml)：GGML 张量库与 GGUF 规范所在仓库，适合核对块布局、对齐和张量偏移的格式定义。
- [bahree/rust-microkernel](https://github.com/bahree/rust-microkernel)：AArch64 QEMU `virt` 最小 Rust 内核教程，可对照启动、异常与平台抽象的组织方式；它不是 LLM 推理实现。

### 相关深度文章与官方资料

- [GGUF 格式规范](https://github.com/ggml-org/ggml/blob/master/docs/gguf.md)：说明 GGUF 头部、类型化 KV、张量描述符与对齐规则，是理解 `Gguf::parse_held` 边界检查的上游依据。
- [llama.cpp 量化工具说明](https://github.com/ggml-org/llama.cpp/blob/master/tools/quantize/README.md)：解释 Q4_K_M 等量化类型、转换与量化流程，帮助理解本项目测试模型和权重精度的来源。
