---
slug: rattle-verified-compiler-architecture
title: Rattle 源码导读：把契约从 MIR 带到可执行文件
summary: 从 AnTT 契约、MIR 证明义务到已验证后端与带版本的对象链接，拆解 Rattle 的信任边界、构建链和可迁移实现。
topics:
- open-source
tags:
- architecture
- rust
- formal-verification
language: zh
status: published
access: free
published_at: 2026-12-23T11:05:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/anthropics/rattle
  references:
  - https://deepwiki.com/anthropics/rattle
  generated_at: 2026-12-23T11:41:31.591Z
---

## 核心结论

- Rattle 把形式证明的边界放在 **MIR**：源码到 MIR 的前端语义保持受信任，MIR 到 x86-64/Linux 可执行文件的后端由一条精化定理覆盖。
- 契约、证明项和程序定理都由 **AnTT** 检查；借用检查器和证明生成器不受信任，它们只负责提出可检查的证明。
- `dev`、`O3` 与 `baseline` 三套后端共享 ABI、链接器和同一条定理；优化失败可以逐级降级，但 ==降级不能放弃定理==。
- 未证明的多 crate 构建走另一条增量路径：对象携带接口与 bodies 的哈希，链接前核对，旧对象会被拒绝；这条路径没有整程序定理。
- 自举脚本把 AnTT 作为 Stage 0，最终用 Stage 4/5 的逐字节比较验收编译器；==最终 rattle 可执行文件本身不在定理内==。

## 背景

```mermaid
classDiagram
  accTitle: 仓库包含哪些组件
  class N0["仓库"]
  class N1["rattle"]
  class N2["antt"]
  class N3["x86-model"]
  N0 ..> N1 : 包含
  N0 ..> N2 : 包含
  N0 ..> N3 : 包含
```

Rattle 是一个类似 Rust 的依赖类型语言，目标是同时做到端到端正确性证明、快速编译和可竞争的性能。仓库里不只有编译器：`rattle/` 是语言、编译器、标准库和例子，`antt/` 是证明助理，`x86-model/` 是 x86 与 Linux 进程的形式模型。整个项目是研究预览，README 明确说明不维护、不接受贡献，也没有经过安全审计。

这条路线与 CompCert 的“整条源到汇编定理”不同。CompCert 把 C 源码到汇编的语义保持作为完整证明，而 Rattle 先接受一个受信任的前端，把证明集中在更小的 MIR 与机器模型上。它也延续了 RustBelt、Iris 一脉的分离逻辑传统，并用 MiniRust 式的可执行语义来定义 MIR 的行为边界。

::warning[Rattle 是研究预览且未做安全审计，不应部署，也不应用于验证不可信或恶意代码]

从工程角度看，Rattle 最值得读的不是某一条证明，而是它如何处理“哪些东西可以被信任、哪些东西必须被重新检查”。**前端**、**证明器**、**后端**、**链接器**、**自举脚本**与**机器模型**各自承担一段责任，段与段之间用可序列化的产物或证明契约连接。

## 深入分析

本文始终围绕 `Vec::at` 这一个用例：调用方要证明索引在界内，编译器要把这份证明带到 x86-64 可执行文件，未证明的增量构建还要避免旧对象混入。仓库没有给出每个前端内部函数的完整调用顺序，本文只把源码能确认的入口、产物、状态和证明边界画进图里；未能核对的细粒度调用不臆造。

| 要回答的问题 | 先读 | 主要证据 |
| --- | --- | --- |
| 哪些部分可证明，哪些部分只能信任 | 系统全景 | `rattle/docs/THREAT_MODEL.md`、`IsBuiltFrom` |
| 契约如何变成整程序判定 | 核心组件与运行链路 1 | `Prover::check_program`、`rattle verdict` |
| 旧对象为何会被拒绝，又漏掉什么 | 机制 3 与排障图 | `Versions::check`、链接错误测试 |

## 系统全景

```mermaid
flowchart TD
  accTitle: 指针运算如何交给后端
  N0["调用者"]
  N1["requires"]
  N2["Vec.at"]
  N3["裸指针add"]
  N4["后端"]
  N0 -->|证明索引小于长度| N1
  N1 -->|前置条件成立| N2
  N2 -->|无边界检查| N3
  N3 -->|交指针运算| N4
```

先看一个真实用例。`Vec::at` 的契约要求索引小于当前长度，函数体却直接用裸指针和 `add` 取元素，没有任何运行时边界检查；`#[total]` 还要求函数在公平调度下终止。调用者必须先证明前置条件，函数才允许把这个指针运算交给后端。约束是 x86-64 Linux、无外部代码，而且程序仍然可能因为栈或堆耗尽而中止。

下图把这条用例经过的组件放在同一张图上。图中的箭头表示数据或证明责任的方向，不是函数调用栈。

```mermaid
flowchart TD
  accTitle: Rattle 从源码到可执行文件的组件边界

  subgraph Source[输入]
    SRC[/源码与契约/]
  end
  subgraph Front[可信前端]
    FE[前端与借用检查]
  end
  subgraph Proof[证明域]
    MIR[(MIR 与接口)]
    KERNEL[AnTT 证明检查]
  end
  subgraph Backend[已证明后端]
    CG[三套代码生成]
    LNK[ABI 链接运行时]
  end
  MODEL[机器模型与语义]
  EXE([x86-64 可执行])

  SRC -->|输入| FE
  FE -->|生成 MIR| MIR
  MIR -->|证明义务| KERNEL
  MIR -->|编译输入| CG
  MODEL -->|语义| KERNEL
  CG -->|对象| LNK
  LNK -->|ELF| EXE
```

```mermaid
sequenceDiagram
  accTitle: MIR 如何分送证明与后端
  participant N0 as 前端
  participant N1 as MIR
  participant N2 as 证明域
  participant N3 as AnTT
  participant N4 as 后端
  N0 ->> N1 : 降级源码与契约
  N1 ->> N2 : 建立证明义务
  N1 ->> N4 : 交语义定义MIR
  N2 ->> N3 : 送AnTT检查
```

图中的子系统由 Bazel 拆成独立步骤：每个步骤在独立进程内完成检查，跨进程只传文件产物。前端把源码和契约降到 MIR，证明域围绕 MIR 建立义务并让 AnTT 检查，后端只对已经定义好语义的 MIR 负责。`Vec::at` 的 `requires` 在调用点变成证明义务，`ensures` 在返回点被使用；这些义务不进入运行时检查，所以边界必须清楚。

信任边界不在整个编译器外面，而在 MIR 两侧。下图把“受信任”和“被定理覆盖”分开：后端与链接可以被证明，源码到 MIR 的语义保持、AnTT 内核与机器模型的正确性仍然要靠信任和测试。

```mermaid
flowchart TD
  accTitle: 信任边界与定理覆盖范围

  subgraph Trusted[受信任]
    LANG[源码与前端]:::warn
    ANTT[AnTT 与逻辑]:::warn
    MODEL[机器模型]:::warn
  end
  subgraph Covered[定理覆盖]
    MIR[已检查 MIR]:::core
    BACK[后端与链接]:::core
  end
  EXE([可执行文件]):::ok

  LANG -->|降为 MIR| MIR
  ANTT -->|校验证明| MIR
  MODEL -->|精化前提| BACK
  MIR -->|语义保持| BACK
  BACK -->|生成| EXE
```

因此，后端定理不能替代契约审查：如果前端读错契约或把源码降成另一个 MIR，证明仍然可以通过，只是证明的不是读者以为的程序。Rattle 的威胁模型把这一点列为已知边界，也把 AnTT、机器模型、构建缓存和最终 `rattle` 可执行文件放进信任基。

### 组件职责与状态归属

| 子系统 | 组件 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 驱动 | CLI 与 Driver | Bazel、开发者 | 参数、源码、接口到 MIR、对象或可执行文件 | `Arguments` 与 `Session` 在内存，产物在磁盘 | `rattle/compiler/cli`、`rattle/compiler/driver` |
| 前端 | 语法、解析、类型、借用与降级 | Driver | 源码与 `.rti` 到 MIR、契约与接口 | `Session`、`Scratch` 在内存 | `rattle/compiler/{syntax,resolve,elaborate,typeck,borrowck,lower,mir}` |
| 证明 | 逻辑、证明器与 AnTT 门面 | CLI 的 `contracts`、`theorem`、`verdict` | MIR、specs、proofs 到定理与判定 | AnTT 缓存、`.theorem`、`.contracts` 在磁盘 | `rattle/logic`、`rattle/compiler/proving`、`rattle/compiler/antt-facade` |
| 后端 | 构建、优化与代码生成 | `verdict`、`build` | MIR、配置与提示到字节或对象 | `Config`、`Built` 在内存 | `rattle/compiler/backend/{build,passes,codegen}` |
| 产物 | ABI、对象、链接与运行时 | 后端 | 对象与导出到 ELF | 版本头随对象保存，运行时配置随链接 | `rattle/compiler/backend/{abi,object,link,runtime}` |
| 模型 | MIR 语义、x86/Linux 模型与精化 | 证明与精化定理 | 规范到定理前提 | 无运行时状态 | `rattle/logic/{semantics,guarantees}`、`x86-model`、`rattle/compiler/backend/refinement` |
| 自举 | reference 前端与 bootstrap 后端 | 开发者、`bootstrap.sh` | 源码与 AnTT 到阶段编译器 | `build/stage*`、Cargo 与 AnTT 缓存 | `rattle/reference`、`rattle/bootstrap`、`rattle/bootstrap.sh` |
| 辅助 | AnTT LSP | 编辑器 | JSON-RPC 到诊断、跳转与类型 | `Server.docs` 与协议状态在内存 | `antt/crates/antt-lsp`、`antt/crates/antt-ide` |

### 为什么在这里切

| 边界 | 保住的能力 | 合并后的代价 |
| --- | --- | --- |
| 源码到 MIR | 后端定理只谈一个小核心，前端可以快速演进 | 前端每次改动都要重做证明，或者让后端定理失效 |
| 证明生成到 AnTT | 证明生成器出错不会变成错误定理 | 证明器 bug 可能直接伪造结论，需要把生成器也证明 |
| 单 crate 对象到整程序 verdict | 增量构建与整程序定理可以分开 | 每次小改动都要全量证明，或者接受没有端到端定理 |
| 代码生成到 ABI 与链接 | 三套生成器可以混用，回退不必换链接器 | 每套生成器都要各自维护 ABI、链接与定理 |
| 机器模型到证明 | 硬件与内核假设集中、可审计 | 每个证明各自假设硬件，模型之间难以一致 |

这些边界不是纯粹的理论洁癖，而是让不同变化频率的代码分开：前端和优化器改动频繁，证明检查器和机器模型改动要慢。Rattle 把严格的检查放在变化较慢的一侧，把快速迭代放在可重试、可降级的一侧。

## 核心组件逐一拆解

### 子系统 A：前端与驱动

#### 组件 1：CLI 与 Driver

读图目标：看清 `rattle` 如何把一次构建拆成可重放的步骤，以及已证明与未证明路径在哪里分叉。

```mermaid
flowchart TD
  accTitle: 驱动层如何把一次构建拆成步骤

  A([rattle]):::entry --> B{要证明}:::core
  B -->|是| C[[contracts]]:::core
  C --> D[[theorem]]:::core
  D --> E[[verdict]]:::core
  B -->|否| F[[build]]:::warn
  E --> G[(可执行文件)]:::store
  F --> G
```

CLI 的职责不是编译，而是把一个构建拆成可重放的步骤。Bazel 每次调用 `rattle` 只做一个步骤，调度、依赖和并行由 Bazel 负责；例外是 `rattle build`，它在一个进程里把多个 crate 的未证明构建串起来。源码中 `Step` 枚举覆盖了契约、定理、判定、对象、导出和链接等入口。

每个步骤都要有自己的输入集和输出文件。`verdict` 在开始时删除旧输出，证明失败时不会留下旧可执行文件冒充新结果；`build` 则在结束时打印“没有证明覆盖”的提示。这个约束比“函数返回错误”更强，因为发布器可能只看文件是否存在。

下面是 `rattle` 主入口的步骤分派，节选自 `rattle/compiler/cli/rattle/src/main.rt` 中的 `run`。注释为讲解补充。

```rattle
// 节选并简化其余分支：rattle/compiler/cli/rattle/src/main.rt 中的 run
// 每个 Step 对应一个独立入口，Bazel 负责把它们连成 DAG
match arguments.step {
    Step::Expand => expand::run(&arguments, &pool),
    Step::Logic => proofs::logic(&arguments),
    Step::Contracts => proofs::contracts(&arguments, &pool),
    Step::Theorem => proofs::theorem(&arguments, &pool),
    Step::Typing => proofs::typing(&arguments),
    Step::Verdict => proofs::verdict(&arguments, &pool),
    Step::Interpret => interpret::run(&arguments),
    Step::Build => {
        build::build(&arguments, &pool, &started, most)?;
        pool.end(started);
        Ok(())
    }
    Step::Bodies => bodies::bodies(&arguments, &pool),
    Step::Export => bodies::export(&arguments),
    Step::Object if !matches!(arguments.level(), Level::Baseline) => {
        bodies::object(&arguments, &pool)
    }
    // 基线对象的 Interface、Object、Link 等短步骤交给 cli::compile
    Step::Interface | Step::Object | Step::Link => {
        cli::compile(&arguments, &pool)
    }
}
```

**设计与实践（组件）**

- **核心设计**：一步一命令，步骤之间只通过文件或缓存交换；`build` 是唯一把多 crate 放进一个进程的例外。
- **不变量与防住**：入口先删旧输出，失败返回非零；防止“证明失败但旧二进制还在”的发布事故。
- **可迁移实践**：适用于多语言构建图；代价是进程启动与序列化；更简单的替代是单进程函数调用；最小契约是每一步有确定输入、确定输出、失败不提交。
- **边界测试**：给 `verdict` 传入损坏或缺失的定理文件，预期非零退出且目标文件不存在。

#### 组件 2：前端与借用检查

读图目标：看清源码、借用检查与 MIR 产物之间的收缩路径，以及失败发生在哪一步。

```mermaid
flowchart TD
  accTitle: 前端如何从源码收缩到 MIR

  A[/.rt 与 .rs/]:::entry --> B[解析与展开]:::core
  B --> C[名称与类型]:::core
  C --> D[借用检查]:::core
  D --> E{通过}:::warn
  E -->|否| F([诊断与拒绝]):::danger
  E -->|是| G[(MIR 与接口)]:::store
```

前端负责把 Rust 风格源码变成 MIR，同时保留契约、泛型、借用和类型信息。它不承担证明责任，但对源码到 MIR 的语义保持是信任假设；借用检查器不受信任，因为它产出的 `Solution` 会被证明器使用、由 AnTT 重新检查。语法和类型检查决定程序是否进入借用检查，借用检查失败只产生诊断，不会生成 MIR。

`Vec::at` 是最能说明边界的小例子。函数用 `unsafe` 解引用指针，边界条件完全由 `requires` 承担；如果调用者没有证明 `index < length self.now`，编译不应通过。`#[total]` 又把终止性加入契约，但“不会终止”和“栈溢出”在语义上仍是两件事。

```rattle
#[total]
pub fn at(&self, index: usize) -> &T
    requires { index < length self.now }
    ensures { specs.IsAt self.now index result.now }
{
    // 前置条件把指针运算的边界交给调用方证明
    unsafe { &*self.buffer.as_ptr().add(index) }
}
```

这段来自 `rattle/tests/programs/vec/vec/src/lib.rt` 中的 `Vec::at`，注释为讲解补充。前端把 `requires`、`ensures` 和函数体一起降到 MIR 后，证明器才知道要证明的是哪个程序；==前端读错契约，AnTT 只会证明错误的陈述==。

::warning[前端降级到 MIR 的语义保持不在后端定理内，前端也报告过静默错译的已知 bug]

**设计与实践（组件）**

- **核心设计**：把源语言的复杂度关在前端，输出可序列化的 MIR、接口和代码生成接口；借用检查产出 `Solution` 而不是最终定理。
- **不变量与防住**：`requires` 是调用方义务，`ensures` 是被调用方保证；防止把未检查的 `unsafe` 当成安全代码。
- **可迁移实践**：适用于源语言大、IR 小的编译器；代价是信任前端与契约读取；更简单的替代是直接在源语言上证明；最小契约是确定性的 AST 到 IR 映射和接口版本化。
- **边界测试**：用 `index == length` 调用 `Vec::at`，预期被 `requires` 拒绝；再故意改错 `ensures`，预期证明失败而不是静默通过。

**设计与实践（子系统 A）**

- **分工**：Driver 管步骤与调度，前端管源码到 MIR 和借用检查，二者通过 `.rti`、`.rtg`、bodies 和 MIR 文件交接。
- **共同保证**：每个 crate 都能产生可复现的接口、MIR 和契约；但“源码语义等于 MIR 语义”不在保证内。
- **取舍**：用 Bazel 的多进程调度换取可缓存和可并行，用受信任前端换取不必证明整个 Rust 风格语言。
- **可迁移实践**：多 crate 编译可照搬“驱动只调度、前端只降级、接口显式版本化”；代价是接口兼容管理；更简单的是单 crate 一次编译；最小契约是损坏接口必须拒绝而不是静默重编译。
- **边界测试**：截断一个 `.rti` 文件后重跑对象步骤，预期报告 damaged 并停止，不产生对象。

### 子系统 B：证明与检查

#### 组件 3：Prover 与 AnTT

读图目标：看清证明器、AnTT 项目和三类阶段产物之间的关系，以及最终判定由谁给出。

```mermaid
classDiagram
  accTitle: 证明器如何把检查委托给 AnTT 项目

  class Prover {
    +check_contracts()
    +check_typing()
    +check_program()
  }
  class Project
  class Interface
  class Contracts
  class Theorem
  class Verdict

  Prover ..> Project : 构造
  Prover ..> Contracts : 返回
  Prover ..> Theorem : 返回
  Prover ..> Verdict : 返回
  Project ..> Interface : 读入
```

证明子系统把 MIR、逻辑、接口和证明项组织成 AnTT 项目；`rattle/compiler/antt-facade` 是桥，`Prover` 持有逻辑配置和缓存路径并构造 `Project`。`rattle/compiler/proving/prover/src/{prover,verdict}.rt` 中的 `Prover`、`project`、`check_program` 对应图中的构造与返回关系。

```mermaid
flowchart TD
  accTitle: 失败时为何不产生 Verdict
  N0["检查入口"]
  N1["归属与类型检查"]
  N2["程序定理"]
  N3["生成检查"]
  N4["Verdict"]
  N5["was_checked"]
  N6["Vec Error"]
  N0 -->|先检查| N1
  N1 -->|检查后生成| N2
  N2 -->|调用检查| N3
  N3 -->|成功构造| N4
  N4 -->|记录AnTT接受| N5
  N3 -->|失败返回| N6
```

`Verdict` 上的 ghost 字段 `was_checked` 记录“AnTT 已接受这个程序定理”。`check_program` 先检查 crate 归属、缺失项和类型深度，再生成程序定理并调用 `check_generated`；失败时返回 `Vec<Error>`，不会构造 `Verdict`，因此 `rattle verdict` 不会接受只证明了一部分的程序。

以下片段为节选，注释为讲解补充，错误分支已简化。

```rattle
// 节选并简化错误分支：rattle/compiler/proving/prover/src/verdict.rt 中的 check_program
owners::check_program(&theorems)?;
cut_to_slices(&mut theorems);
let mut missing = find_missing(&theorems, main_crate);
missing.append(&mut find_too_deep(&theorems, limits));
if !missing.is_empty() {
    return Err(missing);
}

let stacked = stack(&theorems)?;
let added = find_added(&stacked).map_err(|error| vec![error])?;
let mut project = self.project();
add_interfaces(&mut project, proved);
add_slices(&mut project, &theorems, &added, &stacked);
let routines = Routines::of(&theorems);
routines.check_processor(allows_avx512)?;
add_typing_with(&mut project, &theorems, &routines, limits);
// 将程序定理写入 Project，再由 AnTT 的 check_last 检查
let axioms = self.check_generated(project)?;
Ok(Verdict { crates: mir_of(layers), main: main_of(main_crate), limits, uses_avx512, assembly: assembling::code_of(assembled), references: routines.references(), kept: routines.kept(), axioms })
```

**设计与实践（组件）**

- **核心设计**：证明器负责搜索、引用和生成，AnTT 负责最终判定；证明器不被信任，AnTT 的内核和缓存才在信任基内。
- **不变量与防住**：不接受未检查的证明，不把证明器生成的项直接当结论；防止生成器 bug 变成假定理。
- **可迁移实践**：适用于需要独立复核的判定系统；代价是证明项和缓存管理；更简单的替代是只用类型系统；最小契约是生成器输出可检查项、检查器不新增公理、缓存可失效。
- **边界测试**：删掉一个 `proofs/` 文件或改错一个 `ensures`，预期 `theorem` 或 `verdict` 失败；清空 AnTT 缓存后重跑应得到同样结论。

::warning[AnTT 的主内核、elaborator 与缓存仍在信任基内；陈旧缓存曾导致接受旧证明，重要判定应使用空缓存或用 antt-core 复核]

**设计与实践（子系统 B）**

- **分工**：借用检查器和推导器负责产生 `Solution` 与证明项，`Prover` 负责组织契约与定理，AnTT 负责检查，程序 `Verdict` 负责把 crate 定理连成整程序结论。
- **共同保证**：每个 crate 的契约有对应定理，整程序判定只在这个链条全部通过时产生；但前端错译、逻辑定义错误和机器模型错误不在这个保证内。
- **取舍**：用独立的证明检查器换取“生成器可错”；代价是证明项、缓存和构建时间；更简单的替代是扩大信任基、只做类型检查。
- **可迁移实践**：采用“不可信生成器加可信检查器”的结构时，应把检查器接口收窄到只接收可序列化证明项；代价是证明格式与版本管理；最小契约是检查器不执行生成器代码。
- **边界测试**：把 `Vec::at` 的 `ensures` 改成错误命题，预期判定失败；用 `antt-core` 复核通过的文件，预期不依赖主内核的判定路径。

### 子系统 C：后端与产物

#### 组件 4：后端构建与代码生成

读图目标：看清构建配置如何选择生成器，以及某个函数被拒绝时由谁接手、整个尝试失败时如何重试。

```mermaid
flowchart TD
  accTitle: 构建配置如何选择生成器并在失败时降级

  A[构建配置]:::entry --> B{生成器}:::core
  B -->|快速| C[Quick]:::core
  B -->|优化| D[Optimizing]:::core
  B -->|基线| E[Baseline]:::core
  C --> F{编译成功}:::warn
  D --> F
  E --> F
  F -->|否| G[降级配置]:::warn
  G --> B
  F -->|是| H([Built 字节]):::ok
```

后端从 MIR 生成 x86-64 机器码。它有三种生成器：`Quick` 做快速专门化与代码生成，`Optimizing` 经过 `Mid`、`Low` 两级 IR 做优化，`Baseline` 共享泛型代码、实现最简单。三者共享同一个 ABI 和链接器，因此一个函数可以由快速生成器编译，另一个函数回退到基线生成器。

```mermaid
flowchart TD
  accTitle: 失败时如何逐级放弃优化
  N0["give_up"]
  N1["库优化"]
  N2["暴露拷贝"]
  N3["专门化"]
  N4["拷贝"]
  N5["静态量折叠"]
  N6["原子操作优化"]
  N7["重写"]
  N0 -->|先放弃| N1
  N1 -->|随后放弃| N2
  N2 -->|随后放弃| N3
  N3 -->|再考虑| N4
  N4 -->|随后考虑| N5
  N5 -->|随后考虑| N6
  N6 -->|随后考虑| N7
  N7 -->|全部放弃返回 None| N0
```

`build` 的返回值带 `ensures { IfOk result ... Builds program it.bytes }`，所以不论选了哪个生成器，返回的字节都满足同一个构建定理。`Config::give_up` 决定在失败时放弃哪一级优化：先放弃库优化、暴露拷贝、专门化，再考虑拷贝、静态量折叠、原子操作优化和重写；全部放弃后才返回 `None`。

以下为 `build` 循环的节选，注释为讲解补充。

```rattle
// 节选：rattle/compiler/backend/build/src/lib.rt 中的 build
let (mut retries, mut notes, mut outgrown) = (Vec::new(), Vec::new(), Outgrown::none());
loop {
    match run_stages(program, &mut config, &outgrown, workers, pool) {
        Ok(mut built) => {
            // 还有函数没编译时，先尝试把它们补出来；失败则进入降级
            let mut more = take_outgrown(&mut built.fallbacks, &mut outgrown);
            if more.is_empty() {
                built.fallbacks.append(&mut notes);
                built.retries = retries;
                return Ok(built);
            }
            notes.append(&mut more);
        }
        Err(error) => {
            let Some(without) = config.give_up(&error) else {
                return Err(error);
            };
            retries.push(Retry { without, error });
        }
    }
}
```

降级是性能策略，不是安全策略：每次降级都仍然由同一条定理覆盖。代价是编译器可能把一个优化器失败“藏”在更低优化级别里，所以 `Built` 会记录 `fallbacks` 和 `retries`，`--no-fallback` 则让首轮失败直接报错。这个选项对排查优化器 bug 很重要。

**设计与实践（组件）**

- **核心设计**：把优化、专门化和代码生成放进可组合的 `Config`，所有组合共享一个构建定理；失败可按策略降级。
- **不变量与防住**：`IsBuiltFrom` 对每种配置成立；防止“回退到未证明代码”或“优化失败就无法产出可执行文件”。
- **可迁移实践**：适用于多后端、多优化级别；代价是回退可能掩盖性能回归；更简单的替代是只保留单一 O0 生成器；最小契约是共享 ABI、共同定理、失败可见。
- **边界测试**：用 `--no-fallback` 触发一次首轮可降级失败，预期报错；去掉该选项后预期成功并在 `retries` 中留下记录。

#### 组件 5：ABI、对象与链接

读图目标：看清对象在进入裁剪与拼接之前要经过哪两道版本闸门。

```mermaid
flowchart TD
  accTitle: 链接前如何检查对象版本

  A[(对象与版本)]:::store --> B{名称唯一}:::warn
  B -->|否| C([拒绝同名]):::danger
  B -->|是| D{依赖哈希存在}:::warn
  D -->|否| E([拒绝旧对象]):::danger
  D -->|是| F[[裁剪与链接]]:::core
  F --> G([ELF]):::ok
```

对象阶段把 MIR 编译成带符号、重定位和版本头的目标文件；链接阶段把多个对象合成 ELF。Rattle 只有一个 ABI，因此基线对象和专门化对象可以混用。链接器先检查对象版本，再裁剪只保留从 `main` 可达的代码，最后生成可执行文件。同名 crate 先被 `check_names` 拒绝，然后每个对象记录的依赖哈希必须出现在当前对象集合的 `own` 哈希中；否则按“陈旧”或“缺失”报错。

```mermaid
flowchart TD
  accTitle: 如何阻止旧对象进入拼接
  N0["link"]
  N1["打开对象"]
  N2["收集版本"]
  N3["版本检查"]
  N4["重定位和符号"]
  N5["裁剪和代码拼接"]
  N6["链接结果"]
  N0 -->|先打开| N1
  N1 -->|收集版本| N2
  N2 -->|再检查| N3
  N3 -->|再读取| N4
  N4 -->|随后拼接| N5
  N5 -->|形成结果| N6
  N3 -->|失败不留结果| N0
```

`rattle/compiler/cli/src/steps.rt` 中的 `link` 把版本检查放在 `link_inputs` 之前：先打开对象并收集版本，再检查，再读重定位和符号。这样旧对象不会进入裁剪和代码拼接；失败时不会留下链接结果。

以下片段为节选，注释为讲解补充。

```rattle
// 节选：rattle/compiler/cli/src/steps.rt 中的 link 与 check_versions
pub fn link(arguments: &Arguments<'_>, pool: &Pool) -> Result<(), String> {
    let (versions, inputs) = open_objects(arguments, pool)?;
    check_versions(&versions)?;
    link_inputs(arguments, inputs, pool)
}

pub fn check_versions(objects: &[Versions]) -> Result<(), String> {
    link_versions::check(objects).map_err(
        |error| format!("error: {}", messages::version_error(&error)),
    )
}
```

已证明路径不读这些对象。`rattle/compiler/cli/rattle/src/proved.rt` 的 `executable` 直接拿判定得到的 MIR 编译，注释明确说“它不信任任何对象”；因此对象版本检查保护的是增量、未证明的链接路径，而不是 `verdict` 的最终产物。

**设计与实践（组件）**

- **核心设计**：一个 ABI、多个生成器；对象携带自己的和依赖的版本哈希；链接器在拼接代码前先核对。
- **不变量与防住**：每个 `used` 哈希必须对应当前集合中的 `own` 哈希；防止旧 body 或旧签名被链接进新程序。
- **可迁移实践**：适用于独立编译与目标文件缓存；代价是版本维护和重编译传播；更简单的替代是全量重建；最小契约是对象自描述、链接器先检查、错误要能指出依赖方。
- **边界测试**：只改依赖 crate 的 bodies、保留旧对象，预期链接报 `Stale`；只改一个 `pub use` 名字时，已知文档承认旧对象可能仍会通过。

**设计与实践（子系统 C）**

- **分工**：`build` 选择优化与生成策略，`codegen` 生成机器码，`object` 写入版本和重定位，`link` 在拼接前核对版本并裁剪可达代码。
- **共同保证**：所有生成器共享 ABI 与 `IsBuiltFrom`；未证明路径靠版本检查拒绝旧对象；但这条路径没有整程序定理，版本检查也不覆盖 `pub use` 改名。
- **取舍**：用回退和缓存换取编译速度与可编译性；代价是陈旧产物和优化失败更难发现，需要 `--no-fallback`、`--notes` 与干净构建。
- **可迁移实践**：把“生成内容、版本元数据、链接前校验”拆成三个独立步骤；代价是接口和缓存版本管理；更简单的替代是全量重建；最小契约是对象自描述、校验先于消费。
- **边界测试**：构造一个 `used` 哈希缺失的对象，预期链接拒绝；故意修改依赖 bodies 但不重建，预期 `Stale`。

### 子系统 D：模型与自举

#### 组件 6：MIR 语义与机器模型

读图目标：看清两条定理分别由哪些定义支撑，以及模型与真实硬件之间的距离。

```mermaid
flowchart TD
  accTitle: MIR 语义与机器模型如何支撑精化定理

  MIR[(MIR 语义)]:::store --> VERIFY[IsVerified]:::core
  MIR --> COMPILED[精化定理]:::core
  LINUX[Linux 进程模型]:::core --> COMPILED
  X86[x86 指令模型]:::core --> COMPILED
```

Rattle 的契约最终是 MIR 上的谓词，后端定理的终点是 x86-64/Linux 进程的行为。`rattle/logic/semantics` 定义 MIR 的字节、内存、线程、系统调用和故障；`x86-model` 提供 x86 指令、Linux 进程与系统调用的形式模型；`compiler/backend/refinement` 把二者连成 `IsCompiledFrom`。`IsVerified` 说明 MIR 类型正确并满足 `main` 的声明，`IsCompiledFrom` 说明可执行文件在模型上与这段 MIR 行为一致；后者依赖指令模型和 Linux 模型，不依赖真实硬件本身。

```mermaid
classDiagram
  accTitle: IsCompiledFrom 要求哪些条件
  class N0["编译命题"]
  class N1["x86-64"]
  class N2["Linux"]
  class N3["main"]
  class N4["u8"]
  class N5["启动条件"]
  N0 ..> N1 : 要求目标
  N0 ..> N2 : 要求系统调用表
  N0 ..> N3 : 要求 main 无参数
  N3 ..> N4 : 返回 u8
  N0 ..> N5 : 要求运行条件
```

`IsCompiledFrom` 是编译器证明里最值得读的记录：它要求目标为 x86-64、系统调用表为 Linux，`main` 是无参数并返回 `u8` 的函数，并要求文件在给定启动条件下运行。它把“程序在模型上怎么运行”写成可检查的命题，而不是一句自然语言保证。

以下记录为节选，注释为讲解补充。

```antt
-- 节选：rattle/compiler/backend/refinement/linux/specs/Executable.antt
pub record IsCompiledFrom (defaults : RuntimeConfig) (program : Program)
    (main : FunctionId) (file : File) : Type 0 where
  -- 目标必须是 x86-64 Linux，否则任何文件都不能满足这个定理
  pub is_for_linux :
      (program.declarations.target ≡ x86_64) × (program.system_calls ≡ linux_calls)
  -- main 的签名由编译器约定固定下来
  pub has_signature : (f : Function)
      → program.functions main ≡ some f
      → (f.generics.parameter_count ≡ 0) × (f.parameters ≡ []) × (f.result ≡ Ty.int u8)
  -- 文件必须能在给定 host 和 launch 下按 MIR 运行
  pub is_executable : IsExecutableOf
      (record { program = program; main = call (record { id = main; generic_args = [] }) [] (scalar (Ty.int u8)); config = defaults })
      file
```

这张契约有一个必须读出来的限制：它证明的是模型中的运行，不是真实机器的运行。处理器与内核是否有 bug、调试器是否附加、`/proc` 是否被写、信号是否在预期范围内，都是模型假设；仓库用测试而不是证明来支持“真实系统与模型一致”。x86-TSO 的文献可以帮助理解为什么内存模型本身就需要单独建模。

**设计与实践（组件）**

- **核心设计**：把 MIR 语义、指令模型和 Linux 进程模型分开定义，再用 `IsCompiledFrom` 连接；模型是证明对象，不是运行时组件。
- **不变量与防住**：所有机器级结论都显式依赖模型和运行假设；防止把“模型上成立”误写成“真实硬件上成立”。
- **可迁移实践**：适用于需要机器级保证的系统；代价是模型维护与测试成本；更简单的替代是只证明到 IR 或源码；最小契约是模型、定理和假设清单可分别审计。
- **边界测试**：让程序执行模型未列出的文件描述符或特殊文件操作，预期模型报告未建模行为，而不是静默接受。

#### 组件 7：自举链

读图目标：看清谁构建谁、每一阶段的产物是什么，以及最后的验收条件。

```mermaid
flowchart TD
  accTitle: Rattle 自举的阶段与固定点检查

  B[AnTT]:::core --> C[参考编译器]:::core
  C --> D[完整编译器]:::core
  D --> E[dev 构建]:::core
  E --> F[O3 双构建]:::core
  F --> G{字节相同}:::warn
  G -->|是| H([安装编译器]):::ok
  G -->|否| X([构建失败]):::danger
```

Rattle 的编译器本身用 Rattle 写，所以必须有一个 Rattle 之外的东西先把它编译出来。自举脚本用 Cargo 构建 AnTT，用 AnTT 运行一个写在 AnTT 里的参考编译器，得到 Stage 1；Stage 1 再编译完整编译器，之后 Stage 2 到 Stage 5 逐级自编译，最后比较 Stage 4 与 Stage 5 的字节。Stage 1 的后端直接由 AnTT 检查它的证明，但参考前端不受信任；Stage 2 起使用完整编译器；Stage 4/5 是两次 O3 构建，只有逐字节相同才安装。

```mermaid
flowchart TD
  accTitle: 自举脚本依次调用哪些步骤
  N0["bootstrap.sh"]
  N1["AntT 编译"]
  N2["prover 编译"]
  N3["optimize"]
  N4["-O3"]
  N5["diff"]
  N6["Stage 4"]
  N7["Stage 5"]
  N0 -->|调用| N1
  N0 -->|调用| N2
  N0 -->|调用| N3
  N0 -->|调用| N4
  N0 -->|调用 diff| N5
  N5 -->|比较| N6
  N5 -->|比较| N7
```

`bootstrap.sh` 依次调用 `compile_with_antt`、`compile_with_prover`、`optimize` 和 `-O3`，最后用 `diff --recursive --brief` 比较 Stage 4/5。固定点只证明两次构建一致，不证明功能正确；最终 `rattle` 静态链接 AnTT 和 musl，构建时未检查证明。

以下为脚本节选，注释为讲解补充。

```bash
# 节选：rattle/bootstrap.sh 的 Stage 2 到 Stage 5
echo "Stage 2"
compile_with_prover build/stage1/bootstrap build/stage2
build_image
link build/stage1/bootstrap build/stage2 rattle --image $image

echo "Stage 3"
optimize build/stage2/rattle build/stage3
link build/stage2/rattle build/stage3 rattle --image $image

for stage in 4 5; do
  optimize build/stage$((stage - 1))/rattle build/stage$stage -O3 \
    --profile compiler/cli/rattle/profile.txt
  link build/stage$((stage - 1))/rattle build/stage$stage rattle --image $image
done

diff --recursive --brief build/stage4 build/stage5
install build/stage5/rattle build/rattle
# 脚本最后明确打印：最终 rattle 不受定理覆盖
```

**设计与实践（组件）**

- **核心设计**：用 AnTT 构建 Stage 1，再用 Stage 1 构建完整编译器，Stage 4/5 作为固定点；把“编译器可信”和“最终二进制可信”分开。
- **不变量与防住**：Stage 4/5 字节相同才安装；防止自举漂移，也防止把最终二进制误当成已验证产物。
- **可迁移实践**：适用于自托管编译器或生成器；代价是数小时构建与大内存；更简单的替代是预编译二进制加签名；最小契约是阶段输入输出可复现、最终产物范围明确。
- **边界测试**：人为改 Stage 5 的一个字节，预期 `diff` 失败且不安装；用 `bootstrap.sh build/rattle` 走快速路径时，预期信任给定编译器并跳过完整固定点。

**设计与实践（子系统 D）**

- **分工**：模型定义机器与 MIR 的行为，精化定理把 MIR 契约带到可执行文件，自举链负责生成和复现编译器自身。
- **共同保证**：所有机器级结论都有显式模型前提；Stage 4/5 的一致性可检查；最终 `rattle` 的范围被脚本明确标注。
- **取舍**：把大量信任放在模型和 AnTT 上，换取后端可以证明；自举用多阶段换取不依赖预编译 Rattle。
- **可迁移实践**：把“假设清单”和“构建固定点”作为一等产物；代价是构建成本；最小契约是最终产物必须标明哪些定理覆盖、哪些不覆盖。
- **边界测试**：运行 `x86-model` 的示例或让程序触发未建模系统调用，预期暴露模型边界；人为破坏 Stage 4/5 一致性，预期自举失败。

### 子系统 E：辅助服务

#### 组件 8：AnTT LSP

读图目标：看清协议层和语言前端各自持有什么状态，以及一次分析请求如何穿过 trait 边界。

```mermaid
classDiagram
  accTitle: LSP 协议层与语言前端之间的接口

  class Server {
    -docs
    -initialized
    -shutdown
    +handle()
  }
  class Document {
    -text
    -analysis
    -asked
    -said_changed
  }
  class FrontEnd {
    <<trait>>
    +analyze()
    +analyze_near()
  }
  class Analysis {
    <<trait>>
    +diagnostics()
    +hover()
    +changed_files()
  }
  class Surface
  class CoreText

  Server *-- Document
  Server --> FrontEnd : 引用
  FrontEnd ..> Analysis : 返回
  FrontEnd <|.. Surface
  FrontEnd <|.. CoreText
```

`antt lsp` 不参与 Rattle 编译：`antt-lsp` 管 JSON-RPC、UTF-16 位置和文档状态，`antt-ide` 定义 `FrontEnd`/`Analysis`；`Surface` 与 `CoreText` 分别实现前端，`handles` 按路径选择。`Server` 持有 `Document` 缓存，每个文档的分析结果是 `Box<dyn Analysis>`，所有位置先用字节偏移表示，再由服务器转换成 LSP 的 UTF-16 行列。

```mermaid
sequenceDiagram
  accTitle: 初始化前请求如何返回错误
  participant N0 as 客户端
  participant N1 as AnTT LSP
  N0 ->> N1 : 发送请求
  N1 ->> N0 : 返回未初始化错误
```

协议循环单线程、一次处理一条消息；语言分析内部可以使用线程池。初始化前请求返回 `SERVER_NOT_INITIALIZED`，通知被丢弃；每条消息触发过期导入检查，默认每秒一次，`didSave` 不等这个间隔。每个文件的分析调用和每条消息的处理都用 `catch_unwind` 包住，单文件 panic 变成诊断，单条消息 panic 变成 `InternalError` 或 `window/showMessage`，不会结束会话。

以下为错误处理节选，注释为讲解补充，错误文案已简化。

```rust
// 节选并简化错误文案：antt/crates/antt-lsp/src/server.rs 中的 run
let id = msg.get("id").cloned();
let outs = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
    server.handle(msg)
})) {
    Ok(outs) => outs,
    Err(p) => {
        // 请求有 id 就回 InternalError，通知没有 id 就提示编辑器
        match id {
            Some(id) => vec![error_response(id, INTERNAL_ERROR, "internal error")],
            None => vec![show_error("antt lsp: internal error; diagnostics may be stale")],
        }
    }
};
for out in outs {
    write_message(output, &out)?;
}
```

会话生命周期很短，适合用状态图看清楚。`initialize` 把 `initialized` 置位，`shutdown` 把 `shutdown` 置位；`exit` 返回 `shutdown` 的值作为退出码。这个状态只保护协议顺序，不保护语言语义。

```mermaid
stateDiagram-v2
  accTitle: AnTT LSP 的会话生命周期

  [*] --> 未初始化
  未初始化 --> 已初始化: initialize
  已初始化 --> 已初始化: 编辑或保存
  已初始化 --> 已关闭: shutdown
  已关闭 --> [*]: exit
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未初始化 | 尚未收到 `initialize` | 请求返回 `SERVER_NOT_INITIALIZED`，通知被丢弃 | 初始化 |
| 已初始化 | `initialize` 后 | 可分析文档、发布诊断、响应 hover 与跳转 | 编辑、保存、查询 |
| 已关闭 | 收到 `shutdown` | 请求返回 invalid，仍可处理 `exit` | 退出 |
| 已退出 | 收到 `exit` | 进程结束；退出码取决于 shutdown 是否先到 | 无 |

**设计与实践（组件）**

- **核心设计**：协议层只做 framing、JSON-RPC、位置转换和文档缓存，语言语义由 `FrontEnd`/`Analysis` 提供；协议循环单线程同步处理消息。
- **不变量与防住**：前端使用字节偏移，服务器统一转 UTF-16；初始化前的请求被拒绝；单文件或单消息 panic 不终止会话。
- **可迁移实践**：适用于编辑器插件或协议适配层；代价是协议循环串行和缓存内存；更简单的替代是一次性 CLI；最小契约是前端 trait 不依赖协议类型、位置单位明确、错误可恢复。
- **边界测试**：仓库的 `a_scripted_session` 覆盖初始化、打开、语义 token、hover、跳转、修改、关闭与退出；`an_import_changed_on_disk...` 验证导入变更只报告一次并能撤回。

**设计与实践（子系统 E）**

- **分工**：`antt-lsp` 管协议和会话，`antt-ide` 管语言无关接口，`antt-elab` 与 `antt-text` 管两种文件格式。
- **共同保证**：同一个前端同时服务 CLI 的 `antt info` 和编辑器的 hover/definition；协议层不重复实现语言逻辑。
- **取舍**：用单线程消息循环和 `serde_json` 直接构造消息，避免 `lsp-types`/`lsp-server` 依赖与额外线程；代价是内存和协议扩展成本。
- **可迁移实践**：协议适配层应只做传输、状态和位置转换；代价是接口设计；最小契约是前端不依赖协议库、所有分析可重放。
- **边界测试**：发送初始化前请求和重复 `initialize`，预期错误；修改导入文件后发送一次普通消息，预期只发布一次变更诊断。

## 核心运行链路

```mermaid
sequenceDiagram
  accTitle: 并行调度如何组织同步检查
  participant N0 as Bazel
  participant N1 as AnTT
  participant N2 as 编译器
  N0 ->> N1 : 调度同步检查
  N0 ->> N2 : 调度同步检查
  N1 ->> N0 : 返回结果
  N2 ->> N0 : 返回结果
```

下面用三个真实入口把组件串起来：已证明程序的 `theorem` 到 `verdict`、未证明多 crate 的 `bodies` 到 `link`，以及脚本驱动的自举固定点。它们都是同步进程调用，没有流式事件总线；Bazel 负责并行调度，AnTT 和编译器在各自的进程里完成同步检查。

### 链路 1：已证明程序

入口是 Bazel 触发的 `rattle theorem`，随后是 `rattle verdict`。前者为每个 crate 生成定理文件，后者把定理文件连成程序判定并编译出可执行文件。下图把成功路径、证明失败路径和最终写盘点放在一条时序里。

```mermaid
sequenceDiagram
  accTitle: rattle theorem 与 verdict 如何把契约带到可执行文件

  box 构建驱动
    participant B as Bazel
    participant C as rattle
  end
  box 证明域
    participant F as 前端
    participant P as Prover
    participant T as AnTT
  end
  participant D as 后端

  B->>C: 运行 theorem
  C->>C: 删除旧输出
  C->>F: 读取源码与契约
  F-->>C: MIR 与证明义务
  C->>P: 检查 crate 定理
  P->>T: 检查生成证明
  alt crate 证明失败
    T-->>P: errors
    P-->>C: errors
    C-->>B: 非零退出且无产物
  else crate 证明通过
    T-->>P: WasChecked
    P-->>C: 定理文件
    B->>C: 运行 verdict
    C->>P: 链接定理
    P->>T: 检查程序定理
    alt verdict 失败
      T-->>P: errors
      P-->>C: errors
      C-->>B: 非零退出且无产物
    else verdict 通过
      T-->>P: WasChecked
      P-->>C: Verdict
      C->>D: 编译已证明 MIR
      D-->>C: 字节 IsBuiltFrom
      C->>C: write_built
      C-->>B: 可执行文件
    end
  end
```

同步点在 `P->>T` 与 `D-->>C`：证明不通过就没有 `Verdict`，后端不会启动；后端返回字节后，`write_built` 才把字节写入文件。`rattle` 在入口删除旧输出，因此失败路径不会把上一轮可执行文件留给调用方。

这里的 `theorem` 与 `verdict` 是两段真实命令，不是一个函数内部调用。`theorem` 处理单个 crate 的契约与证明，`verdict` 才把多个定理连成整程序结论；两者都调用 AnTT，但检查的对象不同。`Verdict` 的类型与 ghost 证明记录保证“只有被 AnTT 接受的结果才能进入编译阶段”。

### 链路 2：未证明多 crate 构建

```mermaid
sequenceDiagram
  accTitle: 未证明构建如何链接与拒绝旧对象
  participant N0 as 每个crate
  participant N1 as export
  participant N2 as object
  participant N3 as link
  N0 ->> N1 : 检查并生成 MIR
  N1 ->> N2 : 保留泛型内联体
  N2 ->> N3 : 提交正常对象
  N3 ->> N2 : 核对版本并拼接
  N2 ->> N3 : 提交旧对象
  N3 ->> N2 : 拒绝旧对象
```

未证明路径走 `bodies → export → object → link`。每个 crate 单独检查并生成 MIR，`export` 保留下游可达的泛型和内联 bodies，`object` 生成带版本头的对象，`link` 在拼接前核对版本。下图把正常链接与旧对象拒绝放在同一条时序里。

```mermaid
sequenceDiagram
  accTitle: 未证明多 crate 构建如何生成并核对对象版本

  box 构建驱动
    participant Z as Bazel
  end
  participant B as bodies
  participant E as export
  participant O as object
  participant L as link

  Z->>B: 检查根 crate
  B-->>Z: MIR 与版本
  Z->>E: 导出可达 bodies
  E-->>Z: exports
  Z->>O: 生成本 crate 对象
  O-->>Z: object 与版本头
  Z->>L: 链接所有对象
  alt 版本一致
    L-->>Z: 可执行文件
  else 依赖已变化
    L-->>Z: Stale 错误
    Z->>Z: 重建受影响对象
  end
```

`link` 只接受版本匹配的对象；如果某个对象记录的依赖哈希不在当前集合里，它会报告 `Stale` 或 `Missing`。这条路径没有整程序定理，版本检查只能防止“旧代码被链接”，不能证明“代码正确”。因此它适合迭代和原型，不能替代 `verdict`。

### 链路 3：自举固定点

自举不是一次函数调用，而是脚本驱动的多进程流水线。Stage 1 的 MIR 来自不受信任的参考前端，但它的后端证明由 AnTT 直接检查；Stage 2 起用完整编译器；Stage 4/5 用两次 O3 构建做固定点比较。下图把“谁构建谁”和最后的验收点标出来。

```mermaid
sequenceDiagram
  accTitle: 自举脚本如何逐级构建并比较最后两个阶段

  participant S as bootstrap.sh
  participant A as AnTT
  participant R as 参考编译器
  participant C as 阶段编译器

  S->>A: 构建 Stage 0
  S->>R: 用 AnTT 运行参考前端
  R-->>S: Stage 1 编译器
  S->>C: Stage 1 构建 Stage 2
  C-->>S: 完整编译器
  S->>C: Stage 2 构建 Stage 3 dev
  S->>C: Stage 3 构建 Stage 4 O3
  C-->>S: Stage 4
  S->>C: Stage 4 构建 Stage 5 O3
  C-->>S: Stage 5
  alt 字节相同
    S->>S: 安装 build/rattle
  else 字节不同
    S->>S: 自举失败
  end
```

最后一步的 `diff` 是构建一致性检查，不是正确性证明。脚本自己也打印“最终 `rattle` 没有定理覆盖”；对重要用途，仓库提供 `bootstrap/recheck`，用 AnTT 单独复核后端证明，避免让未验证的 `rattle` 检查自己的证明。

## 关键机制与设计取舍

先把“源码事实”和“设计推断”分开，后面不再逐句标注。

| 结论 | 性质 | 证据 |
| --- | --- | --- |
| 后端构建定理对 `dev`、`O3`、`baseline` 都成立 | 源码事实 | `build` 的 `ensures Builds` 与 `IsBuiltFrom` |
| 源码到 MIR 的语义保持不在后端定理内 | 文档事实 | `rattle/docs/THREAT_MODEL.md` |
| 已证明路径不读对象文件 | 源码事实 | `rattle/compiler/cli/rattle/src/proved.rt` 的 `executable` |
| 对象版本检查只服务未证明路径 | 设计推断 | `build` 与 `verdict` 两条入口的分工 |
| LSP 采用单线程消息循环是为了避免额外依赖与线程复杂度 | 文档事实 | `antt/docs/tooling.md` |

### 机制：契约先落到 MIR，再由 AnTT 复核

读图目标：看清契约、借用检查、证明生成与 AnTT 检查之间，谁提出目标、谁生成证明、谁拥有最终否决权。

```mermaid
flowchart TD
  accTitle: 契约如何变成 MIR 上的证明义务

  A[/源码与契约/]:::entry --> B[前端生成 MIR]:::core
  B --> C[借用检查结果]:::core
  C --> D[推导证明项]:::core
  D --> E{AnTT 检查}:::warn
  H[策略或手写证明]:::core --> E
  E -->|通过| F([crate 定理]):::ok
  E -->|拒绝| G([构建失败]):::danger
```

图中的关键分叉不在“证明器觉得对不对”，而在 AnTT 的检查。前端把 `requires` 和 `ensures` 读成 MIR 上的谓词；借用检查器给出借用、生命周期和移动的 `Solution`；推导器据此选择规则并生成证明项。没有规则覆盖的语句或循环，会要求作者提供不变式、策略或整函数的手写证明，最终仍要交给 AnTT。

```mermaid
flowchart TD
  accTitle: 证明项结构如何得到复核
  N0["Solution"]
  N1["derive函数"]
  N2["Derivation"]
  N3["Prover"]
  N4["AnTT"]
  N5["Accepted"]
  N6["错误"]
  N0 -->|输入| N1
  N1 -->|输出结构| N2
  N2 -->|供构造证明项| N3
  N3 -->|调用check_last| N4
  N4 -->|成功| N5
  N4 -->|失败| N6
```

`derive_function` 的输入是 `Solution`，输出是 `Derivation`；它不产生“可信结论”，只产生供后续步骤构造证明项的结构。真正的检查发生在 `Prover::check_generated`，它调用 AnTT 的 `check_last`，成功时返回 `Accepted`，失败时返回错误。这个结构使证明器可以快速演进，而检查器保持小接口。

以下两段为节选，注释为讲解补充。

```rattle
// 节选：rattle/compiler/proving/derivation/src/lib.rt 中的 Derivation 与 derive_function
pub struct Derivation {
    steps: Vec<Step>,
    paths: Paths,
    lifetimes: Lifetimes,
}

pub fn derive_function(
    source: Source<'_>,
    solution: &Solution,
    by_hand: &[Name],
) -> Result<Derivation, Cause>
{
    // Solution 是借用检查的产物，不是可信证明；这里只选择规则
    derive(source, solution, by_hand, false)
}

// 节选：rattle/compiler/proving/prover/src/prover.rt 中的 check_generated
pub(crate) fn check_generated<level l>(
    &self,
    project: Project,
) -> Result<Vec<String>, Vec<Error>> {
    // 最后一道门：AnTT 检查整个 Project，成功才返回定理依赖的公理
    project.check_last(&self.cache, self.threads).map_err(from_antt)
}
```

```mermaid
sequenceDiagram
  accTitle: 未列出公理如何被记录
  participant N0 as 生成器
  participant N1 as 检查器
  participant N2 as verdict
  participant N3 as axioms
  N0 ->> N1 : 提交证明项
  N1 ->> N2 : 返回公理列表
  N2 ->> N3 : 写入公理列表
```

这里最重要的设计选择是“生成器不受信任，检查器受信任”。代价是证明项可能很大、生成过程可能失败或很慢；收益是证明器的 bug 最多导致错误的“拒绝”，而不是错误的“接受”。如果生成的证明里混入了未列出的公理，`check_generated` 返回的公理列表会被 `verdict` 打印并写入 `.verdict.axioms`。

::warning[前端错译或误读契约会让证明描述错误的 MIR；这条边界不能靠 AnTT 的检查弥补]

边界测试应该同时覆盖“假证明”和“真证明被缓存污染”：改错 `ensures` 应导致拒绝；修改底层逻辑后复用旧缓存应重新检查，必要时清空缓存或使用 `antt-core`。==证明通过只说明证明项被接受，不说明被证明的陈述就是读者想要的陈述==。

### 机制：一份精化定理，三种生成器，逐级降级

读图目标：看清 `Config` 如何在快速、优化与基线生成器之间选择，以及失败后如何降级而不丢失定理。

```mermaid
stateDiagram-v2
  accTitle: 构建尝试的生命周期与降级边界

  [*] --> 首次尝试
  首次尝试 --> 成功: 首轮通过
  首次尝试 --> 降级重试: 可降级失败
  降级重试 --> 成功: 降级后通过
  降级重试 --> 降级重试: 仍有降级
  降级重试 --> 失败: 无可降级
  成功 --> [*]
  失败 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 首次尝试 | 启动 `build` | 使用初始 `Config`；失败可能可降级 | 等待结果或观察 `retries` |
| 降级重试 | 返回可降级 `BuildError` | 每次降级仍受同一 `IsBuiltFrom` 覆盖 | 继续重试，或检查 `fallbacks` |
| 成功 | 某一轮运行完成 | 返回 `Built` 字节及重试记录 | 运行 `--notes`、发布或测试 |
| 失败 | `give_up` 返回 `None` | 返回错误，不产出新的 `Built` | 修复输入、提高限制或关闭降级 |

这张状态图只描述 `build` 的重试生命周期，不描述某个生成器内部的优化路径。收到可降级错误后，`Config::give_up` 修改配置并返回一个 `GivenUp`，循环再次运行；`Built` 只有在某一轮成功后才会构造，并把之前的 `Retry` 一并保留。

仓库没有定义构建级超时，`build` 可能长时间运行或耗尽内存；这是资源边界，不是状态转换。重试次数由 `Config` 可放弃项的多少决定，材料没有给出固定上限。

```mermaid
flowchart TD
  accTitle: 生成器拒绝后如何降级
  N0["Quick"]
  N1["Optimizing"]
  N2["Baseline"]
  N3["ABI和链接器"]
  N4["IsBuiltFrom"]
  N0 -->|拒绝函数| N2
  N1 -->|拒绝函数| N2
  N0 -->|共享| N3
  N1 -->|共享| N3
  N2 -->|共享| N3
  N2 -->|由定理覆盖| N4
```

`dev` 把专门化和快速代码生成放在一次遍历里，用 `fuel` 限制一个函数最多复制多少次泛型代码；`O3` 走多轮优化和两级 IR；`baseline` 共享泛型代码，慢但实现简单。三者共享 ABI 和链接器，所以 `Quick` 或 `Optimizing` 拒绝处理的函数可以交给 `Baseline`，最终仍由同一个 `IsBuiltFrom` 定理覆盖。

以下为 `Config::give_up` 的节选，注释为讲解补充。

```rattle
// 节选：rattle/compiler/backend/build/src/config.rt 中的 Config::give_up
pub(crate) fn give_up(&mut self, error: &BuildError) -> Option<GivenUp> {
    if let Generator::Quick(policy) = &mut self.generator {
        if self.optimizes_library {
            *self = Config::dev(policy.fuel);
            return Some(GivenUp::OptimizedLibrary);
        }
        if policy.buys_exposed && policy.fuel > 0 {
            policy.buys_exposed = false;
            return Some(GivenUp::ExposedCopies);
        }
        *self = Config::baseline();
        return Some(GivenUp::Specializing);
    }
    if self.uses_copies && matches!(error, BuildError::UnusableCopy(_)) {
        self.uses_copies = false;
        return Some(GivenUp::UsedCopies);
    }
    // 省略 EmptyStatics、PlainAtomics、Rewrites 的逐级放弃
    None
}
```

```mermaid
flowchart TD
  accTitle: 定理如何推出编译结论
  N0["IsBuiltFrom"]
  N1["IsVerified"]
  N2["MIR"]
  N3["可执行文件"]
  N4["CompiledFrom"]
  N0 -->|先要求| N1
  N0 -->|取得声明| N2
  N2 -->|带入声明| N3
  N2 -->|不会fault时| N4
```

对应的定理形状很直接：`IsBuiltFrom` 先要求 `IsVerified`，再把 MIR 的声明带到可执行文件；如果 MIR 不会 fault，则进一步得到 `IsCompiledFrom`。这条记录没有提到生成器，因此生成器的选择不会改变定理的含义，只会改变性能和编译时间。

```antt
-- 节选：rattle/compiler/backend/codegen/specs/Program.antt 中的 IsBuiltFrom
pub record IsBuiltFrom (limits : CompilationConfig) (config : RuntimeConfig)
    (crates : List CrateCode) (main : ℕ) (bytes : List ℕ) : Type 1 where
  -- 只要 MIR 满足 IsVerified，可执行文件就满足对应的 claim
  pub meets : (claim : Inputs → Claim {0, 0})
      → IsVerified x86_64 limits linux_calls linux_loader crates main claim
      → MeetsClaim config (program_of limits crates) main claim (file_of bytes)
  -- 如果 MIR 不会 fault，则得到机器级精化定理
  pub is_compiled :
      Closed.IsClosed (program_of limits crates)
      → IsCompiledFrom config (program_of limits crates) main (file_of bytes)
```

```mermaid
flowchart TD
  accTitle: 禁用回退后如何报错
  N0["优化器"]
  N1["Built"]
  N2["fallbacks"]
  N3["retries"]
  N4["no-fallback"]
  N5["报错"]
  N6["更低优化级别"]
  N0 -->|拒绝函数| N1
  N1 -->|保存| N2
  N1 -->|保存| N3
  N1 -->|启用时| N4
  N4 -->|首轮失败| N5
  N2 -->|降级| N6
```

取舍在于：降级可以避免“优化器拒绝一个函数，整个程序就编译失败”，但也会把优化器失败藏在更低的优化级别里。`Built` 保存 `fallbacks` 和 `retries`，`--no-fallback` 让首轮失败直接报错；这不是安全选项，而是可观测性选项。另一个限制是定理不保证进度：栈或表空间耗尽仍可在任意调用点中止，`main` 的 `total` 只约束终止性，不能排除立即溢出。

::warning[降级会掩盖优化器失败；把 --no-fallback 和 --notes 用在发布前的诊断构建上]

边界测试：用 `--no-fallback` 触发一次本可降级的失败，预期报错；去掉该选项后预期成功并记录 `Retry`。==降级改变的是优化选择，不是证明责任==。

### 机制：接口哈希把过期对象挡在链接前

读图目标：看清对象携带的 `own` 与 `used` 哈希如何在链接前形成一个集合成员检查，以及这个检查覆盖不到什么。

```mermaid
sequenceDiagram
  accTitle: 链接器如何用版本集合拒绝旧对象

  participant L as 链接器
  participant V as 版本检查
  participant O as 当前对象
  participant P as 旧对象

  L->>V: 提交全部对象
  V->>O: 读取 own 哈希
  P-->>V: 保留 used 哈希
  V->>V: 比较依赖哈希
  alt 哈希存在
    V-->>L: 通过
    L->>L: 裁剪并链接
  else 哈希缺失
    V-->>L: Stale
    L-->>L: 拒绝并报告
  end
```

`Versions` 有两个列表：`own` 记录这个对象自己提供的接口、代码生成接口和 bodies 的哈希；`used` 记录它读取过的依赖版本。链接时把每个对象的 `own` 收集成当前集合，再检查每个对象的 `used` 是否都在集合里；缺失时根据名字区分 `Stale` 与 `Missing`。同名 crate 还会先被 `check_names` 拒绝，避免 item id 冲突。

以下为 `Versions` 与 `check` 的节选，注释为讲解补充。

```rattle
// 节选：rattle/compiler/backend/link/versions/src/lib.rt 中的 Versions 与 check
pub struct Versions {
    own: List,   // 本对象提供的接口、代码生成接口或 bodies 哈希
    used: List,  // 本对象读取过的依赖版本
}

pub enum Error {
    Stale(Name, Name),
    Missing(Name, Name),
    SameName(Name),
}

pub fn check(objects: &[Versions]) -> Result<(), Error> {
    check_names(objects)?;

    let current = hashes_of(objects);
    'objects: for object in objects {
        'used: for (dependency, hash) in object.used.as_slice() {
            if !current.contains(hash) {
                return Err(blame(objects, object.krate(), dependency));
            }
        }
    }
    Ok(())
}
```

```mermaid
flowchart TD
  accTitle: 接口哈希为何仍接受旧对象
  N0["专门化对象"]
  N1["bodies 哈希"]
  N2["链接前检查"]
  N3["版本"]
  N4["pub use"]
  N5["旧对象"]
  N0 -->|记录读过的| N1
  N1 -->|提供哈希| N2
  N4 -->|只改此名| N3
  N3 -->|版本不含名字| N2
  N2 -->|接受旧对象| N5
```

这个检查解决的是“旧 body 或旧签名被复制进新对象”的竞态：专门化对象会把依赖的泛型 bodies 复制进来，因此它必须记录读过的 bodies 哈希；接口变化也会改变对象的 `own`。代价是哈希必须覆盖足够的语义，否则链接会接受陈旧对象。源码注释明确承认一个缺口：版本不包含名字，所以只改 `pub use` 时，旧对象仍可能通过链接。

::warning[接口哈希不是语义相等证明；pub use 改名是文档承认的陈旧对象缺口]

边界测试：只改依赖的 bodies、保留旧对象，预期链接报 `Stale`；再只改一个导出名字，预期可能仍通过，这时应清理构建并重建。==已证明路径完全不读对象，因此不要用对象版本检查去推断 verdict 的可靠性==。

## 实践建议与设计启示

### 最小接入：一个可验证的 crate

接入不需要改 Rattle 编译器。外部 Bazel 模块引用 `@rattle`，定义一个 `rattle_binary`，把源码放进 `src/`，把规格和证明放进 `specs/`、`proofs/`。下图是接入边界：模块只负责声明目标，证明、编译和链接由规则展开。

```mermaid
flowchart TD
  accTitle: 外部 Bazel 模块如何接入 Rattle

  A[MODULE.bazel]:::entry --> B[BUILD.bazel]:::entry
  B --> C[src 与 specs]:::core
  C --> D[rattle 证明与编译]:::core
  E[AnTT 与逻辑]:::external --> D
  D --> F([可执行文件]):::ok
```

最小配置如下，取自 `rattle/tests/outside`，注释为讲解补充。`rattle_binary` 默认带证明，构建时验证整个 crate；如果要跳过证明，显式设 `proved = False`，并接受“没有定理覆盖”的后果。

```starlark
# MODULE.bazel
bazel_dep(name = "rattle")
local_path_override(
    module_name = "rattle",
    path = "../..",  # 指向 Rattle 仓库
)
```

```starlark
# BUILD.bazel
load("@rattle//bazel:rules.bzl", "rattle_binary")

rattle_binary(
    name = "program",
    deps = ["@rattle//library/std"],
)
```

```rattle
// src/main.rt
#[total]
pub fn id(x: u8) -> u8
    ensures { result ≡ x }
{
    x
}

fn main() {
    let _ = id(0);
}
```

运行 `bazel build //:program` 会验证并编译这个目标。要直接使用 Rattle 编译器，仓库提供的未证明命令是 `build/rattle build --unproved ...`；它会明确打印“没有证明覆盖”，适合快速迭代，不适合发布。

### 运行边界与部署

验证发生在构建机，运行发生在 x86-64 Linux 进程。下图把构建主机、缓存、可执行文件和运行时的栈/表空间分开；证明结束在模型，真实内核和硬件是测试假设。

```mermaid
flowchart TD
  accTitle: 构建主机与运行进程的边界

  subgraph Build[构建主机]
    R[rattle 与证明器]:::core
    C[(构建缓存)]:::store
  end
  subgraph Run[Linux 进程]
    E[可执行文件]:::ok
    S[(栈空间)]:::store
    T[(表空间)]:::store
    K[Linux 系统调用]:::external
  end

  C --> R
  R --> E
  E --> S
  E --> T
  E --> K
```

部署时至少要记住三个边界：目标只能是 x86-64 Linux；无外部代码才有端到端定理；栈、表空间和信号不在“绝不中止”的保证内。链接器会在启动时按 `RuntimeConfig` 申请栈和表空间，耗尽时以 `SIGTRAP` 结束且没有消息；如果 `ulimit` 限制低于表空间，进程可能被 `SIGSEGV` 杀死。这些都是 `rattle` 使用说明中明确写出的行为。

::warning[可执行文件运行失败不一定是证明失败；先区分栈或表空间耗尽、外部代码、系统调用阻塞与模型假设被违反]

### 选型：什么时候用哪条路径

下图把“是否需要端到端定理”“是否有外部代码”“是否只支持 x86-64 Linux”作为约束条件。它只表达仓库当前支持的能力，不表达未来路线图。

```mermaid
flowchart TD
  accTitle: 选择 Rattle 构建路径的决策树

  A([目标]):::entry --> B{需要端到端定理}:::core
  B -->|否| C[[build 未证明]]:::warn
  B -->|是| D{无外部代码}:::core
  D -->|否| E[[条件验证]]:::warn
  D -->|是| F{仅 x86-64}:::core
  F -->|否| G[[当前不支持]]:::danger
  F -->|是| H[[证明构建]]:::ok
```

| 路径 | 产物与保证 | 适用条件 | 主要代价 |
| --- | --- | --- | --- |
| `rattle_binary` 证明构建 | 可执行文件，`IsBuiltFrom` | 无外部代码，x86-64 Linux | 证明时间、内存、受信任前端 |
| 带外部代码的条件验证 | 可执行文件加 `.verdict.axioms` | FFI/libc，接受公理 | 一条假公理会破坏全部保证 |
| `proved = False` 或 `build --unproved` | 对象或可执行文件，无定理 | 迭代、原型、测试 | 安全代码也可能破坏内存 |
| 只构建库的定理 | 库级定理与契约 | 供已验证程序使用 | 整程序仍需 `verdict` 检查链接 |

选择时不要只看“是否安全代码”。Rattle 的保证按程序整体计算，一个未证明的依赖、一个外部函数公理或一个被忽略的 `#[unproved]` 模块，都可能把整程序结论降级。`proved = False` 的 crate 不能被已验证 crate 依赖，这就是规则层面对这种降级的拦截。

### 排障：先看阶段，再看证据

下图按可观察症状分泡：证明被拒、链接报旧对象、运行中止或外部代码问题。它不替代 AnTT 的具体错误，只是先定位责任方。

```mermaid
flowchart TD
  accTitle: 按阶段和症状定位 Rattle 失败

  A([构建或运行失败]):::entry --> B{失败阶段}:::core
  B -->|证明拒绝| C[[看 AnTT 错误]]:::warn
  B -->|链接报旧| D[[看对象版本]]:::warn
  B -->|运行中止| E[[看栈与表]]:::warn
  B -->|外码问题| F[[看公理清单]]:::warn
```

| 可观察症状 | 常见原因 | 下一步检查 |
| --- | --- | --- |
| `theorem` 或 `verdict` 返回错误 | 契约缺失、证明策略不覆盖、AnTT 拒绝 | 读 AnTT 错误；补 `proofs/`、`by_hand` 或不变式；检查 `axioms` |
| 链接报 `Stale` 或 `Missing` | 对象编译时读的接口/bodies 已变化 | 重建受影响对象；检查 `.interface`、`.bodies` 与 `Versions` |
| 链接仍通过但行为异常 | 已知的 `pub use` 改名缺口 | 清理构建后重建；不要把对象哈希当语义证明 |
| 运行直接 `SIGTRAP` 且无消息 | 栈或表空间耗尽 | 调大 `--stack-size` 或 `--table-space`；检查递归、内联和 `ulimit` |
| 运行被 `SIGSEGV` | `ulimit` 低于表空间，Linux 杀死进程 | 调整 `ulimit` 或表空间；确认运行环境 |
| 外部函数相关证明通过但结果可疑 | 公理可能过强 | 检查 `.verdict.axioms`；一条假公理会破坏整体保证 |
| 证明在缓存命中后行为变化 | AnTT 缓存陈旧 | 清空缓存；用 `antt-core` 复核；重要判定使用空缓存 |
| LSP 诊断不更新 | 服务不监听文件，只在下一条消息时检查 | 发送一次消息或保存；检查 import 变更提示；必要时重启 |

AnTT 的缓存是信任基中最弱的一环之一。仓库文档建议重要判定使用空的 `ANTT_CACHE_DIR` 或 `--no-cache`，并用 `antt-core` 的慢内核复核；LSP 也使用缓存，所以编辑器里的诊断不能替代一次干净构建。

### 迁移对照表

| 最值得复用的设计 | 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- | --- |
| 把验证边界切在小型 IR | 源语言复杂、后端要独立证明 | 让后端只对可序列化 IR 负责 | IR 的语义必须完整，前端错译要被隔离 | 用错误前端输出触发检查；对比独立编译器 |
| 不可信生成器加可信检查器 | 证明生成器会出错 | 生成器只产可检查项，检查器不执行生成器代码 | 证明格式、缓存与公理清单要显式版本化 | 注入假证明或未列公理，预期拒绝 |
| 单 ABI 加共同定理加降级 | 多后端、优化级别不同 | 共享 ABI 与定理，降级不降保证 | 每个目标平台的 ABI 和机器模型要分别证明 | 强制首轮失败；检查 `Retry` 与最终定理 |
| 对象携带接口哈希 | 多 crate 增量构建 | 链接前核对依赖内容，拒绝旧 body | 哈希要覆盖名字解析和语义版本 | 旧对象链接测试；`pub use` 缺口回归测试 |
| 自举固定点 | 编译器用自己写 | 阶段可复现，最终产物范围明确 | 需要固定工具链、缓存隔离和可比较产物 | 人为改一字节；Stage 4/5 必须不同 |
| 协议层与语言前端解耦 | 同一前端服务 CLI 与编辑器 | 前端不依赖协议库，位置单位统一 | 协议可扩展性、并发与内存要重新评估 | 脚本化会话；初始化前请求；单消息 panic |

## 参考来源

### 相关高星 GitHub 仓库

- [AbsInt/CompCert](https://github.com/AbsInt/CompCert)：经典的可验证 C 编译器，用来对照“源到汇编的整体定理”与 Rattle 把边界放在 MIR 的分段设计。
- [minirust/minirust](https://github.com/minirust/minirust)：用可执行规范定义 Rust/MIR 语义，帮助理解 Rattle 的 MIR 语义、fault 与内存模型边界。
- [AeneasVerif/aeneas](https://github.com/AeneasVerif/aeneas)：Rust 到证明助手的翻译工具链；AnTT 的慢内核通过 Aeneas 验证，可用于理解 Rattle 信任基中的证明器验证。

### 相关深度文章与官方资料

- [CompCert 官方文档](https://compcert.org/)：提供编译器等价性证明的背景，帮助判断“证明到哪一层”与“信任前端”的取舍。
- [RustBelt 项目](https://plv.mpi-sws.org/rustbelt/)：Rust 语义与所有权/借用证明的基础，帮助理解 Rattle 的契约为何能成为 MIR 上的证明义务。
- [Iris 项目](https://iris-project.org/)：高阶并发分离逻辑框架，Rattle 程序逻辑所延续的证明传统之一。
- [x86-TSO 论文](https://www.cl.cam.ac.uk/~pes20/weakmemory/x86tso-paper.tphols.pdf)：x86 内存模型的形式化工作，帮助理解 Rattle 对处理器模型的假设与测试边界。
