---
slug: oktin-local-llm-engine-architecture
title: Oktin 源码导读：四层 Rust 本地推理引擎的边界设计
summary: 从一次 oktin run 流式生成出发，拆解 Oktin 的四层依赖、18 算子后端契约、SafeTensors mmap 与 Q4 缓存、弹性资源治理、RAII 调度和 ZDR 运行时边界。
topics:
- open-source
tags:
- rust
- architecture
- runtime
- llm-inference
- kv-cache
language: zh
status: published
access: free
published_at: 2026-12-26T08:10:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/oktin-labs/oktin
  references: []
  generated_at: 2026-12-26T08:18:30.886Z
---

## 核心结论

Oktin 是一个单机、可嵌入、默认严格零数据保留的 headless LLM 推理引擎。它把“读模型、算 token、管内存、对外说话”拆成四层，并用一条单向依赖规则把四层钉死。

- **四层依赖是硬约束**：Tier 0 基础、Tier 1 共享契约、Tier 2 计算后端、Tier 3 应用层。==上层只能依赖下层，反向依赖由依赖 DAG 测试拦截==。
- **推理平面与控制平面分开**：`oktin-daemon` 独占模型与 KV 状态，`oktin-edge` 只通过私有 UDS 的 NDJSON 协议转发请求，不依赖 daemon 的任何内部类型。
- **资源与隐私约束落在类型和守卫上**：`ZdrPolicy` 强制关闭落盘与前缀复用，`ActiveSlotGuard` 用 RAII 释放调度槽位，`GovernorPlan` 把 PSI、热与内存压力翻译成预填充分块和让出时间。
- **一条主链路足够读懂全仓**：`oktin run` 拉起 daemon，`oktin-loader` mmap 模型，CPU/CUDA 常驻引擎做前缀复用与流式解码，事件经 NDJSON 回到 CLI。
- **能力边界必须说清**：v0.1.3 的 Rust SDK 显式 GPU 策略会返回 `backend_unavailable`；非 NVIDIA 后端主要是可测试实现，未全部接入 daemon 生成路径；`oktin parity --all-backends` 也不是逐后端实时校验。

## 背景

Oktin 的目标不是做通用机器学习框架，也不是做数据中心级 serving 集群。它只做一件事：在本机打开标准 **decoder-only** Hugging Face `SafeTensors` 模型，把 prompt 变成流式文本，并尽量不打扰桌面、不留下数据。

项目把范围写得很窄：单节点、文本生成、decoder-only 模型；不做分布式多机集群、聊天 UI、训练/微调、预量化 AWQ/GPTQ、LoRA、视觉/扩散模型或自定义 `auto_map` Python 代码。这个“窄”是后面很多设计能成立的前提。

一个真实场景是：开发者在 4 GiB 显存的笔记本上，让本地 coding agent 通过 OpenAI 兼容接口调用 `Qwen2.5-3B-Instruct`。他同时要求 **strict ZDR**——prompt 和 KV 不落盘、网关只监听回环地址；还要求机器发热或内存紧张时任务降速，而不是把桌面卡死。

这条场景同时压出了四个约束：模型要能直接读 SafeTensors，不能先转 GGUF；KV 和权重都要按内存/显存预算压缩；资源压力要能在运行时反馈给引擎；对外 HTTP 层不能碰模型内部状态。Oktin 的四层划分，就是围绕这四个约束展开的。

> 材料说明：本文以 `oktin-labs/oktin` 的 v0.1.3 提交 `1ec50bb` 源码与仓库文档核对。DeepWiki 页面在本次访问中触发安全校验，未能读取；以下结论均以源码、测试和仓库文档为准，未核对之处会明确标注。

## 深入分析

下面沿同一条 `oktin run` 请求展开：先看系统全景与进程边界，再拆八个核心组件，然后追踪启动、流式生成、取消与背压三条链路，最后深入四个决定行为边界的机制。

## 系统全景

晚上十点，开发者在一台 4 GiB 显存笔记本上执行 `oktin run Qwen/Qwen2.5-3B-Instruct "Explain Rust ownership."`。他要的是：模型直接加载、首次 token 尽快返回、生成过程可取消、strict 模式下不写 prompt/KV、机器压力上来时能降速。

```mermaid
flowchart TD
    accTitle: 一次本机推理请求经过哪些进程
    subgraph Clients[调用方进程]
        CLI([oktin CLI]):::entry
        Edge([oktin-edge]):::entry
        SDK([Rust SDK]):::entry
        FFI([C ABI]):::entry
    end
    subgraph Service[本机推理进程]
        UDS[(私有 UDS)]:::store
        Daemon[oktin-daemon]:::core
        Model[(模型 mmap)]:::store
    end
    subgraph Compute[执行层]
        Backend[CPU/GPU 后端]:::core
    end
    CLI --> UDS
    Edge --> UDS
    UDS --> Daemon
    Daemon --> Model
    Daemon --> Backend
    SDK --> Backend
    FFI --> SDK
```

图中最重要的三条边界是：CLI 与 edge 都不直接持有模型，只把请求写进 `0700` 目录下的 `0600` **私有 UDS**；daemon 是唯一能写模型、KV、调度槽位的进程；Rust SDK 与 C ABI 走嵌入路径，不经过 daemon。`oktin-edge` 不依赖 `oktin-daemon` 的任何 Rust 类型，二者只共享 `oktin-ipc` 的 **NDJSON** 线协议。

```mermaid
flowchart TD
    accTitle: 四层依赖如何单向收敛
    subgraph Tier3[Tier 3 应用层]
        Daemon[oktin-daemon]:::core
        Edge[oktin-edge]:::core
        Engine[oktin-engine]:::core
        FFI[oktin-ffi]:::core
    end
    subgraph Tier2[Tier 2 计算后端]
        Backends[CPU/CUDA 等]:::core
    end
    subgraph Tier1[Tier 1 共享契约]
        Contract[18 算子契约]:::core
        Tokenizer[BPE 分词]:::core
    end
    subgraph Tier0[Tier 0 基础]
        Foundation[协议/加载/调度]:::core
    end
    Daemon --> Backends
    Daemon --> Foundation
    Edge --> Foundation
    Engine --> Backends
    Engine --> Tokenizer
    FFI --> Engine
    Backends --> Contract
    Tokenizer --> Foundation
    Contract --> Foundation
```

这张依赖图回答了“为什么这样分层”：`oktin-edge` 只向下依赖 Tier 0 的 IPC，不依赖 Tier 3 的 daemon，所以 HTTP 层可以独立编译、独立部署、独立失败；GPU 后端只依赖共享契约与基础类型，不依赖 `oktin-engine`、`oktin-daemon` 或 `oktin-core`，所以新增一个后端不会把 CLI 和调度器拖进 GPU crate。==把 edge 和 daemon 合并，会让未认证的 HTTP 入口直接拥有模型状态；把 SDK 和 daemon 合并，会让嵌入式库背上 CLI、IPC 和进程管理。==

| 子系统 | 核心组件与源码位置 | 调用方 | 输入 → 输出 | 状态归属 |
| --- | --- | --- | --- | --- |
| 应用入口 | `oktin-daemon`（`crates/oktin-daemon/src/main.rs`、`dispatch.rs`、`lib.rs`） | CLI、edge、IPC 客户端 | NDJSON 请求 → 事件流；模型装载 | 模型、引擎、调度槽位、取消表 |
| 本机 HTTP 网关 | `oktin-edge`（`sidecars/oktin-edge/src/lib.rs`） | OpenAI/Anthropic 客户端 | HTTP JSON/SSE ↔ NDJSON | 连接计数、租户计量 |
| 嵌入接口 | `oktin-engine`（`crates/oktin-engine/src/lib.rs`）、`oktin-ffi`（`crates/oktin-ffi/src/lib.rs`） | Rust 宿主、C/Python/Node | prompt/token → `TokenEvent`/`RunReceipt` | SDK 内引擎、取消标志 |
| 模型装载 | `oktin-loader`（`crates/oktin-loader/src/safetensors.rs`、`q4_cache.rs`） | daemon、engine | 模型目录 → `ModelFormatLoader` | mmap、缓存元数据 |
| 硬件与资源 | `oktin-hw`（`crates/oktin-hw/src/governor.rs`、`plan.rs`、`profile.rs`） | daemon、SDK | 主机探测 → `GovernorPlan`/降级阶梯 | 计划快照，无全局状态 |
| 请求与 KV | `oktin-scheduler`（`crates/oktin-scheduler/src/lib.rs`）、`oktin-kv`（`crates/oktin-kv/src/lib.rs`、`radix.rs`） | daemon、engine | 请求票据 → 槽位 guard；token 前缀 → KV 块 | 槽位计数、KV 块与 radix 树 |
| 计算契约与引擎 | `oktin-backend`（`lib.rs`、`parity.rs`）、`oktin-core`、`oktin-cuda` | daemon、engine、测试 | tokens → logits/事件 | 权重、KV/scratch、采样状态 |
| 协议与传输 | `oktin-protocol`（`crates/oktin-protocol/src/lib.rs`）、`oktin-ipc`（`crates/oktin-ipc/src/lib.rs`） | 所有层 | DTO/策略 → NDJSON；UDS 端点 | `ZdrPolicy` 值、socket 权限 |

这张表里每一项都能在源码中找到对应符号；`oktin-tokenizer` 在表中并入“计算契约与引擎”，因为它的 BPE 输出是计算层的输入，不单独拥有跨请求状态。

```rust
// crates/oktin-engine/tests/workspace_dag.rs（节选，注释为讲解补充）
let backend_crates = [
    "oktin-backend", "oktin-cuda", "oktin-rocm", "oktin-metal", "oktin-vulkan",
];
for crate_name in backend_crates {
    for dep in non_dev_deps_for_package(&json, crate_name) {
        // 后端不得反向依赖引擎、daemon 或 CPU 引擎，否则 GPU crate 会被应用层拖大
        assert!(!dep.contains("\"name\":\"oktin-engine\""));
        assert!(!dep.contains("\"name\":\"oktin-daemon\""));
        assert!(!dep.contains("\"name\":\"oktin-core\""));
    }
}
for dep in non_dev_deps_for_package(&json, "oktin-edge") {
    // edge 只通过 NDJSON 协议访问 daemon，不能在编译期拿到 daemon 内部类型
    assert!(!dep.contains("\"name\":\"oktin-daemon\""));
}
```

**设计与实践（整体架构）**

- **核心设计与不变量**：依赖只能从 Tier 3 流向 Tier 0；`workspace_dag.rs` 把这条规则变成 CI 断言。它防的是“为了复用一个小函数，把 daemon/engine 拉进 GPU crate”的架构退化。
- **可迁移实践**：适用于“一个核心引擎 + 多个薄入口”的项目。保留“入口只依赖协议、核心独占状态、后端只依赖契约”三件事；代价是入口与核心之间多一次序列化和进程边界；更简单的替代是单进程内直接调用，但会失去独立部署与崩溃隔离。最小契约是稳定的请求/事件 DTO 和版本号。
- **边界测试**：在依赖清单里注入一条 `oktin-edge -> oktin-daemon` 的伪依赖，断言 DAG 测试失败；再删除它，断言恢复通过。

## 核心组件逐一拆解

### 应用与接口子系统

这一组只负责“把外部世界翻译成请求”，不负责模型数学。三者共享同一个原则：长生命周期状态留在拥有者手里，入口只做校验、转发和流式转译。

#### 1. `oktin-daemon`：模型、调度与取消的进程内协调者

`oktin-daemon` 同时扮演 CLI 的 `up`/`serve` 后端和 IPC 服务端。它负责装载模型、选择 CPU/CUDA 引擎、初始化 governor 监控线程、绑定私有 UDS，并把每个 `infer.stream` 分派到对应引擎。它不负责 HTTP 兼容、租户计费或 API key 校验，这些属于 edge。

```mermaid
flowchart TD
    accTitle: daemon 如何分流一次 NDJSON 请求
    A([NDJSON 请求]):::entry --> B{请求类型}:::core
    B -->|推理| C[注册取消令牌]:::core
    C --> D{取得槽位}:::core
    D -->|失败| E[返回 busy]:::danger
    D -->|成功| F[[调用引擎流式生成]]:::async
    B -->|取消| G[置位取消令牌]:::warn
    B -->|治理| H[清理或切换模式]:::warn
```

关键分支在 `handle_connection`：`InferStream` 被放进独立线程，这样同一条连接上的 `infer.cancel` 不必等生成结束才能被读到。`dispatch_request` 先 `register_request`，再 `acquire_slot`；取得 `ActiveSlotGuard` 后才 tokenize、设置 governor hints、调用引擎。槽位获取失败会返回 `busy`，不会进入生成。

| 用法 | 触发 | 输入 | 输出/副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| `oktin run` | CLI 冷启动或复用已有 daemon | 模型路径、prompt | 拉起 `up` 进程，流式打印 | 启动超时、模型加载失败 |
| `infer.stream` | CLI/edge 发送 | `id`、`prompt`、可选 `model` | `delta`、`done`、`cancelled` | `busy`、`missing_prompt`、引擎错误 |
| `infer.cancel` | 另一条连接或 edge 断开 | `target_id` | 置位取消标志 | `not_found` |
| `trim` / `mode.set` | 运维或 edge 管理路由 | 无 / 模式字符串 | 释放 KV/scratch，切换治理 | `invalid_mode` |

```mermaid
flowchart TD
  accTitle: 引擎优先级如何选择
  N0["dispatch_request"]
  N1["CUDA"]
  N2["backend_engine"]
  N3["CPU Q4 常驻引擎"]
  N4["TransformerEngine 回退"]
  N0 -->|"优先选择"| N1
  N1 -->|"不可用时"| N2
  N2 -->|"不可用时"| N3
  N3 -->|"仍不可用时"| N4
```

`dispatch_request` 的引擎优先级是 CUDA、`backend_engine`、CPU Q4 常驻引擎，最后才是 `TransformerEngine` 回退路径。这个顺序意味着“有 GPU 就用 GPU；没有 GPU 时优先用已量化的 CPU 常驻引擎；再不行才走通用回退”。

```rust
// crates/oktin-daemon/src/lib.rs 中 handle_connection（节选，注释为讲解补充）
match Request::parse_ndjson_line(trimmed) {
    Ok(req) => {
        if req.method == Method::InferStream {
            let state_cloned = Arc::clone(&state);
            let writer_cloned = Arc::clone(&writer);
            // 生成放到独立线程，保证同一连接上的 infer.cancel 能被立即处理
            thread::spawn(move || {
                dispatch_request(req, &state_cloned, &writer_cloned);
            });
        } else {
            dispatch_request(req, &state, &writer);
        }
    }
    Err(err) => {
        let msg = format_error("unknown", "invalid_request", &err.to_string());
        let _ = write_ndjson_line(&writer, &msg);
    }
}
```

**设计与实践（组件）**

- **核心设计与不变量**：每个 `infer.stream` 必须同时登记取消标志与调度槽位；`ActiveSlotGuard` 在正常返回、取消或 unwind 时释放，防止取消/异常泄漏槽位。
- **可迁移实践**：把长计算放到独立任务，把控制命令留在原连接；适用于本地单进程推理。代价是每请求一个线程和一次互斥锁；更简单的替代是单线程事件循环，但取消响应会变慢。最小契约是 `request_id`、取消标志和 RAII 槽位。
- **边界测试**：并发提交 2 个流式请求，取消其中一个，断言另一个仍能收到 `done`，且 `batch_scheduler.stats().active_slots` 回到 0。

#### 2. `oktin-edge`：HTTP 兼容层与安全外壳

`oktin-edge` 把 OpenAI `/v1/chat/completions` 和 Anthropic `/v1/messages` 翻译成 daemon 的 NDJSON，并把 NDJSON 的 `delta`/`done` 再翻译成 JSON 或 SSE。它同时是连接数、认证、限流、请求体大小和跨域请求的第一道闸门。

```mermaid
flowchart TD
    accTitle: edge 在进入 UDS 之前拦截什么
    A([HTTP 请求]):::entry --> B{连接未超限}:::core
    B -->|否| C[503 拒绝]:::danger
    B -->|是| D{认证与限流}:::core
    D -->|失败| E[401 或 429]:::danger
    D -->|通过| F{路由匹配}:::core
    F -->|生成| G[UDS 流式转发]:::async
    F -->|管理| H[模式或计量]:::warn
```

连接上限在 `EdgeServer::serve` 中先于线程创建检查：CAS 成功才拿到 `ConnGuard`，失败直接写 `503`，不创建线程。认证失败返回 `401`，令牌桶耗尽返回 `429`；`--no-auth-loopback` 只接受回环地址，并且只要请求带 `Origin` 且没有 `Authorization`，就直接 `403`，用来挡住浏览器跨站请求。

| 路由 | 用途 | 关键约束 |
| --- | --- | --- |
| `POST /v1/chat/completions` | OpenAI 兼容，JSON 或 SSE | 请求体上限 16 MiB；SSE 断开触发取消 |
| `POST /v1/messages` | Anthropic Messages 兼容 | 与 chat 路由共用认证和限流 |
| `POST /v1/mode` | 热切换 `auto/shared/dedicated` | 转发到 daemon `mode.set` |
| `POST /v1/messages/count_tokens` | 估算 prompt token 数 | 与 `/v1/messages` 共用认证 |
| `GET /v1/metering` | 租户 token 与计费 | 只统计非缓存 prompt + output |
| `GET /v1/models` / `POST /v1/trim` | 模型列表与内存回收 | 需认证或回环免认证 |
| `GET /health` / `GET /metrics` | 健康与指标 | `/metrics` 仅回环可读 |

edge 的 `serve` 默认只绑定 `127.0.0.1:8080`；没有配置 `--key` 且没有 `--no-auth-loopback` 时直接拒绝启动。它没有 TLS、没有持久化租户库，API key 在启动参数里注册进内存，因此它的定位是本地兼容网关，而不是公网 API 网关。

```rust
// sidecars/oktin-edge/src/lib.rs 中 try_acquire_conn（节选，注释为讲解补充）
fn try_acquire_conn(&self) -> Option<ConnGuard> {
    let mut cur = self.active_connections.load(Ordering::Acquire);
    loop {
        if cur >= self.max_connections {
            // 达到上限就直接 503，不创建线程，避免慢客户端把线程数打满
            return None;
        }
        match self.active_connections.compare_exchange_weak(
            cur, cur + 1, Ordering::AcqRel, Ordering::Acquire,
        ) {
            Ok(_) => return Some(ConnGuard(Arc::clone(&self.active_connections))),
            Err(actual) => cur = actual,
        }
    }
}
```

**设计与实践（组件）**

- **核心设计与不变量**：任何外部 HTTP 请求都必须先过连接上限、认证、限流和路由四道闸；没有有效凭据的请求不能到达 UDS。`ConnGuard` 的 `Drop` 保证连接计数不泄漏。
- **可迁移实践**：把兼容协议和认证放在独立 sidecar，适用于本地工具生态（OpenAI/Anthropic 客户端）与私有引擎之间。代价是多一个进程、一次本地转发和 SSE 转译；更简单的替代是 daemon 直接说 HTTP，但会让模型进程承担网络攻击面。最小契约是认证头、连接上限、请求体上限和断连取消。
- **边界测试**：设置 `max_connections=2`，占满两条连接后发第三条，断言返回 `503`；释放一条后重试，断言可以再次建立并完成请求。

#### 3. `oktin-engine` 与 `oktin-ffi`：把引擎嵌进宿主

`oktin-engine` 是 Rust 嵌入面：没有 CLI、没有 HTTP、没有 `process::exit()`，由宿主提供模型路径、设备策略、KV 模式、ZDR 策略和取消令牌。`oktin-ffi` 在其外再包一层 8 个符号的 C ABI，供 Python/Go/Node/Swift/Zig/C# 调用。

```mermaid
classDiagram
    accTitle: SDK 与 FFI 如何共享同一个引擎实例
    class OktinEngineBuilder {
        +model_path(path)
        +device(policy)
        +kv_quant(mode)
        +build() Result~OktinEngine~
    }
    class OktinEngine {
        -scheduler BatchScheduler
        -tokenizer BpeTokenizer
        -loader Box~ModelFormatLoader~
        -cpu_engine Mutex~CpuResidentEngine~
        +generate(tokens, params, cancel, on_event) Result~RunReceipt~
        +generate_text(prompt, params, cancel, on_event) Result~RunReceipt~
    }
    class OktinEngineHandle {
        -engine OktinEngine
        -active_cancel Mutex
    }
    class CpuResidentEngine
    class BatchScheduler
    class BpeTokenizer
    class ModelFormatLoader {
        <<trait>>
    }
    class ComputeBackend {
        <<trait>>
    }
    OktinEngineBuilder ..> OktinEngine : 构建
    OktinEngine *-- BatchScheduler
    OktinEngine *-- BpeTokenizer
    OktinEngine *-- ModelFormatLoader
    OktinEngine *-- CpuResidentEngine
    OktinEngineHandle *-- OktinEngine
    CpuResidentEngine ..|> ComputeBackend
```

`OktinEngine::generate` 先拿调度槽位，再锁定 `cpu_engine`，在 strict ZDR 下生成前后清 KV；回调里检查取消标志并解码 token。`generate_text` 还会在返回前 `zeroize_u32` 掉 prompt token。FFI 层用 `catch_unwind` 包住整个调用，`ActiveCancelGuard` 在调用结束时清空 `active_cancel` 槽，避免宿主拿到悬空取消句柄。

| 用法 | 入口 | 输入 | 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| Rust SDK | `OktinEngine::builder().build()` | 模型路径、设备、KV/ZDR | `OktinEngine` | 路径缺失、加载失败、显式 GPU 策略 |
| 同步生成 | `generate` / `generate_text` | token 或文本、`GenerateParams` | `RunReceipt` + 回调事件 | 空 prompt、锁中毒、取消 |
| C ABI | `oktin_engine_load` 等 8 个符号 | C 字符串、token 数组 | 句柄、token 数、JSON 统计 | 空指针、非 UTF-8、panic 返回 `-1` |

v0.1.3 的 SDK 只把 `Auto`/`Cpu` 接到 CPU 常驻引擎；显式 `Cuda`/`Vulkan`/`Metal`/`Rocm` 会在 `build()` 里返回 `backend_unavailable`，而不是静默退回 CPU。需要 GPU 的嵌入方目前要走 daemon。

```rust
// crates/oktin-engine/src/lib.rs 中 generate（节选，注释为讲解补充）
let _slot = self.scheduler.acquire_slot(BatchTicket {
    request_id: format!("sdk-{}", now_nanos()),
    tenant_id: "sdk".to_string(),
    prompt_tokens: prompt_tokens.len(),
    max_new_tokens: params.max_tokens,
}).map_err(|e| EngineError::new("busy", e))?;

let mut eng = self.cpu_engine.lock()
    .map_err(|_| EngineError::new("lock", "engine mutex poisoned"))?;
if !self.zdr.allow_prefix_cache {
    // strict ZDR 不允许跨请求前缀复用：每次请求前先清空会话 KV
    eng.clear_kv();
}
eng.set_sampling(SamplingConfig { /* 省略参数映射 */ });
let (reused, _new_prefill, output_tokens) =
    eng.generate_stream(prompt_tokens, params.max_tokens, eos, |tok| {
        if cancel_token.load(Ordering::Relaxed) { return false; }
        on_event(TokenEvent::Delta { token_id: tok, text: self.tokenizer.decode(&[tok]) });
        true
    });
if !self.zdr.allow_prefix_cache {
    eng.clear_kv();
}
```

**设计与实践（组件）**

- **核心设计与不变量**：SDK 不拥有进程生命周期，所有资源都绑定到 `OktinEngine` 实例；每次生成必须经过调度槽位，strict 模式下 KV 必须在请求前后清空。
- **可迁移实践**：给嵌入库保留“构造器 + 显式策略 + 可取消流式回调”三件套，适用于桌面应用或服务端内嵌。代价是调用方要自己管理取消标志与回调线程安全；更简单的替代是阻塞式返回完整文本，但会失去首 token 延迟和取消能力。最小契约是构造失败可区分、取消可传播、返回不含 prompt。
- **边界测试**：用 `DevicePolicy::Cuda` 构造，断言错误码为 `backend_unavailable`；再用 `DevicePolicy::Cpu` 构造并传入已置位的取消令牌，断言返回的 `stop_reason` 为 `cancelled`。

**设计与实践（应用与接口子系统）**

- **分工与共同保证**：daemon 独占模型与 KV，edge 只做协议与安全，SDK/FFI 只做嵌入。三者共同保证“外部入口拿不到模型内部可变状态”，并让 HTTP 兼容层可以独立失败。
- **设计理念**：把“协议适配”和“推理状态”分开，是这个小引擎能同时支持 CLI、HTTP、Rust、C 四种入口的原因；代价是每个入口都要维护自己的错误映射。
- **可迁移实践**：先定义稳定的线协议（请求/事件/错误），再让每个入口只做翻译；适用于多客户端本地服务。最小契约是 `id`、`method`、`prompt/target_id`、`delta/done/cancelled/error` 五类事件。
- **边界测试**：同时启动 CLI 与 edge 连接同一个 daemon，CLI 发起长生成，edge 发起取消；断言 CLI 收到 `cancelled`，daemon 仍能接受下一条请求。

### 资源与基础子系统

这一组决定“能不能装下、能不能跑久、出错时能不能收场”。它们不直接生成 token，但决定了生成是否会发生 OOM、是否会把旧数据写进新请求、是否会在取消后泄漏容量。

#### 4. `oktin-loader`：mmap 模型与缓存身份

```mermaid
classDiagram
  accTitle: ModelFormatLoader 的统一接口
  class N0["模型目录"]
  class N1["ModelFormatLoader"]
  class N2["metadata()"]
  class N3["tensor_entries()"]
  class N4["weights_slice()"]
  class N5["advise_tensor()"]
  N0 ..> N1 : 映射为
  N1 ..> N2 : 提供
  N1 ..> N3 : 提供
  N1 ..> N4 : 提供
  N1 ..> N5 : 提供
```

`oktin-loader` 把模型目录变成统一的 `ModelFormatLoader`：`metadata()`、`tensor_entries()`、`weights_slice()`、`advise_tensor()`。它支持单文件/分片 SafeTensors 和原生 `.oktin`，并给 CUDA 路径提供可选的 Q4 磁盘缓存。它的职责边界是“只读映射 + 边界校验”，不负责量化策略或引擎调度。

```mermaid
flowchart TD
    accTitle: 模型如何从目录变成可读张量
    A([模型目录]):::entry --> B{格式识别}:::core
    B --> C[张量 mmap]:::core
    B --> D[原生 .oktin]:::core
    C --> E[张量索引]:::core
    D --> E
    E --> F[加载器接口]:::core
    C -.-> G[(Q4 缓存)]:::store
```

SafeTensors 路径对每个分片做 **mmap**，先读 8 字节 header 长度，限制在 100 MiB 内，再解析 JSON header、校验 `data_offsets` 不越界、检查分片文件名不含路径穿越。`weights_slice` 返回的是 mmap 上的只读切片，CPU 加载后会对张量调用 `DontNeed`，让内核回收已经拷贝过的页；GPU 上传后同样释放宿主页，避免 VmRSS 长期停在模型大小。

| 用法 | 输入 | 输出 | 关键边界 |
| --- | --- | --- | --- |
| 单文件 SafeTensors | `model.safetensors` + `config.json` | `SafeTensorsLoader` | header ≤ 100 MiB；offset 不越界 |
| 分片 SafeTensors | `model.safetensors.index.json` + 分片 | `SafeTensorsLoader` | `weight_map` 文件名必须是单路径组件 |
| 原生 `.oktin` | `.oktin` 文件 | `MappedModel` | magic/version/目录/4KB 对齐 |
| CUDA Q4 缓存 | 指纹 + 缓存文件 | `Q4CacheMmap` | 版本/指纹/可选 checksum |

```rust
// crates/oktin-loader/src/safetensors.rs 中 open_shards（节选，注释为讲解补充）
let file = File::open(sp)?;
// 只读映射，后续 weights_slice 直接返回切片，不复制整份权重
let mmap = unsafe { MmapOptions::new().map(&file)? };
if mmap.len() < 8 { return Err(LoaderError::FileTooShort { /* 省略 */ }); }
let header_len_u64 = u64::from_le_bytes([
    mmap[0], mmap[1], mmap[2], mmap[3], mmap[4], mmap[5], mmap[6], mmap[7],
]);
let header_len = usize::try_from(header_len_u64)
    .map_err(|_| LoaderError::InvalidFormat("header_len overflow".to_string()))?;
if header_len > 100 * 1024 * 1024 {
    // 防止恶意超大 JSON header 在解析阶段耗尽内存
    return Err(LoaderError::InvalidFormat(
        "safetensors header_len exceeds 100 MiB safety cap".to_string(),
    ));
}
let data_base = 8usize.checked_add(header_len)
    .ok_or_else(|| LoaderError::InvalidFormat("header_len overflow".to_string()))?;
if data_base > mmap.len() {
    return Err(LoaderError::InvalidFormat(
        "safetensors header_len exceeds file length".to_string(),
    ));
}
```

**设计与实践（组件）**

- **核心设计与不变量**：任何 `weights_slice` 返回的区间都必须先经过 `data_base + rel_end <= mmap.len()` 校验；模型格式判断只依赖文件内容与索引，不执行模型目录里的 Python 代码。
- **可迁移实践**：适用于“只读大文件 + 多后端按需取块”的加载器。保留 mmap、边界校验、`advise` 三件事；代价是内存映射仍受文件截断/替换影响，生产环境应固定文件描述符或校验内容哈希；更简单的替代是整文件读入，但会失去按层释放页的能力。最小契约是稳定的 `TensorEntry` 与越界错误。
- **边界测试**：构造一个 header 长度超过文件长度的 SafeTensors，断言 `open` 返回 `InvalidFormat` 而不是 panic；再构造 `data_offsets` 越界张量，断言返回 `OutOfBounds`。

#### 5. `oktin-hw`：先探测，再计划

`oktin-hw` 把主机能力变成 `HardwareProfile`、`OktinDeviceProfile`、`GovernorPlan` 和 `FallbackLadderState`。它不直接操作模型，只输出“当前该怎么跑”的计划：预填充分块多大、每块后让出多少毫秒、trim 级别是什么、建议的 KV 压缩模式是什么。

```mermaid
flowchart TD
    accTitle: 资源压力如何变成引擎提示
    A([硬件探测]):::entry --> B[PSI 与温度采样]:::core
    A --> C[CPU/GPU 能力]:::core
    B --> D[等级评估]:::core
    C --> D
    D --> E[治理计划]:::core
    E --> F[后台监控线程]:::async
    F --> G[引擎预填充分块]:::warn
    C --> H[降级阶梯]:::warn
```

daemon 的 governor 监控线程每 500 ms 采样一次，把 `prefill_chunk`、`yield_ms`、`trim_level` 写进原子变量；生成线程在每次请求前 `set_governor_hints`。`apply_os_qos` 会按模式调整进程优先级：Linux `nice`、macOS QoS、Windows EcoQoS。`FallbackLadderState` 定义了 10 个子系统的 0–3 级降级，但 v0.1.3 中它主要由测试覆盖，daemon 的运行时降级走的是 governor 的 trim 与引擎 trim。

| 模式 | 行为 | 适合场景 | 代价 |
| --- | --- | --- | --- |
| `auto` | 按 PSI/热/内存在共享与专用之间切换 | 笔记本、桌面 | 采样与让出带来吞吐波动 |
| `shared` | 更积极让出，保护桌面 | 边工作边推理 | 预填充分块更小、延迟更高 |
| `dedicated` | 忽略软压力，仅在严重 hazard 降级 | 独占服务器 | 可能抢占桌面资源 |

```rust
// crates/oktin-hw/src/governor.rs 中 evaluate_trim_level（节选，注释为讲解补充）
pub fn evaluate_trim_level(
    mode: GovernorMode,
    avail_ram_mb: u64,
    psi_mem: PsiSample,
    thermal_c: Option<f32>,
) -> TrimLevel {
    if avail_ram_mb < 256 || thermal_c.is_some_and(|t| t >= 90.0) {
        // 内存极低或过热：拒绝新请求，先保住进程
        return TrimLevel::L4RejectNew;
    }
    if mode == GovernorMode::Dedicated {
        // dedicated 只对严重 hazard 退让，不响应普通桌面压力
        return if avail_ram_mb < 512
            || psi_mem.full_avg10 >= 15.0
            || thermal_c.is_some_and(|t| t >= 85.0)
        { TrimLevel::L3DowngradeOrUnload } else { TrimLevel::L0Normal };
    }
    if avail_ram_mb < 512 || psi_mem.full_avg10 >= 5.0 || thermal_c.is_some_and(|t| t >= 82.0) {
        return TrimLevel::L3DowngradeOrUnload;
    }
    if avail_ram_mb < 1024 || psi_mem.some_avg10 >= 15.0 || thermal_c.is_some_and(|t| t >= 76.0) {
        return TrimLevel::L2EvictColdKv;
    }
    if psi_mem.some_avg10 >= 5.0 || thermal_c.is_some_and(|t| t >= 70.0) {
        return TrimLevel::L1ShrinkScratch;
    }
    TrimLevel::L0Normal
}
```

**设计与实践（组件）**

- **核心设计与不变量**：`TrimLevel` 随压力单调升级，但每次采样独立计算；`L4` 是最后闸门。防的是“内存快见底还继续接新请求”导致 OOM，或“桌面已经卡顿还全速预填充”。
- **可迁移实践**：把资源策略做成纯函数 `输入采样 -> 计划`，适用于需要可测试降级的本地服务。代价是采样频率和阈值需要按机型调；更简单的替代是固定线程数/固定 chunk，但在共享机器上体验差。最小契约是 `GovernorPlan` 的 chunk、yield、trim 三字段。
- **边界测试**：用 `avail_ram_mb=900`、`thermal=60` 调用 `evaluate_trim_level`，断言返回 `L2EvictColdKv`；把 `avail_ram_mb` 降到 200，断言返回 `L4RejectNew`。

#### 6. `oktin-scheduler` 与 `oktin-kv`：容量、取消与前缀

```mermaid
classDiagram
  accTitle: 请求与缓存分别由谁管理
  class N0["oktin-scheduler"]
  class N1["请求准入"]
  class N2["oktin-kv"]
  class N3["KV 块管理"]
  N0 ..> N1 : 负责
  N2 ..> N3 : 负责
```

`oktin-scheduler` 负责请求准入：队列深度、活跃槽位、FIFO 认领和 **RAII** 释放。`oktin-kv` 负责 KV 块：按租户/模型/token 前缀做哈希链，支持 `HotVram`/`WarmRam`/`ColdNvme` 三层、Q8/Q4 量化和 Anchor/History 角色。两者都在“资源不足时决定谁让路”，但一个管请求，一个管缓存。

```mermaid
stateDiagram-v2
    accTitle: 一个推理请求的槽位生命周期
    [*] --> 排队中: 提交
    排队中 --> 运行中: 取得槽位
    排队中 --> 已拒绝: 队列已满
    运行中 --> 已完成: 正常结束
    运行中 --> 已取消: 收到取消
    运行中 --> 已失败: 引擎错误
    已拒绝 --> [*]
    已完成 --> [*]
    已取消 --> [*]
    已失败 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 排队中 | 请求入队且槽位已满 | 等待 Condvar，不占活跃槽 | 取消后由调用方释放 |
| 运行中 | `active_slots < max_batch_size` 且位于队首 | 持有 `ActiveSlotGuard` | 可取消、可 trim |
| 已完成 | 生成循环正常结束 | `Drop` 减活跃槽并 `notify_all` | 记录 receipt |
| 已取消 | 取消标志在 token 回调或预填充中被观察到 | 返回 `cancelled`，槽位释放 | 可重新提交 |
| 已失败 | 引擎/IO 错误 | 错误事件，槽位释放 | 查看日志与后端状态 |
| 已拒绝 | 队列长度达到上限 | 返回 `busy`/429 类背压 | 稍后重试 |

状态图描述的是请求生命周期；实现上 `BatchScheduler` 的队列是 FIFO，`tenant_id` 只随票据记录，v0.1.3 没有按租户轮转。`ActiveSlotGuard` 的 `Drop` 是唯一释放点，因此取消、正常结束和 unwind 都走同一条路径。daemon 默认 `max_batch_size=1`、`max_queue_depth=32`。

```mermaid
classDiagram
  accTitle: 主路径与块管理器如何分工
  class N0["CpuResidentEngine"]
  class N1["ResidentCudaEngine"]
  class N2["cached_tokens 最长公共前缀"]
  class N3["每层 KV 截断"]
  class N4["KvCacheManager"]
  class N5["TransformerEngine 回退"]
  class N6["块哈希与 radix 匹配"]
  class N7["MiKV 与冷存储"]
  N0 ..> N2 : 使用
  N1 ..> N2 : 使用
  N2 ..> N3 : 截断
  N5 ..> N4 : 使用
  N4 ..> N6 : 提供
  N4 ..> N7 : 提供
```

`oktin-kv` 的块管理器和主推理路径要分开看：`CpuResidentEngine` 与 `ResidentCudaEngine` 用的是 `cached_tokens` 最长公共前缀 + 每层 KV 截断，不经过 `KvCacheManager` 的块/radix 结构；`KvCacheManager` 主要被 `TransformerEngine` 回退路径使用。主路径的 **前缀复用** 是“截断到公共前缀”，块管理器则提供跨请求块哈希、radix 匹配、MiKV 降精度和冷存储，二者不是同一条实现。

```rust
// crates/oktin-scheduler/src/lib.rs 中 ActiveSlotGuard 与 acquire_slot（节选，注释为讲解补充）
impl Drop for ActiveSlotGuard {
    fn drop(&mut self) {
        let mut st = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
        // 无论正常结束、取消还是 unwind，都在这里归还容量并唤醒等待者
        st.active_slots = st.active_slots.saturating_sub(1);
        st.total_completed += 1;
        self.inner.1.notify_all();
    }
}

pub fn acquire_slot(&self, ticket: BatchTicket) -> Result<ActiveSlotGuard, &'static str> {
    let mut st = self.inner.0.lock().unwrap_or_else(|e| e.into_inner());
    if st.queue.len() >= st.max_queue_depth {
        st.total_rejected += 1;
        return Err("scheduler queue full (429 backpressure)");
    }
    st.queue.push_back(ticket);
    let my_id = st.queue.back().map(|t| t.request_id.clone()).unwrap_or_default();
    loop {
        let is_head = st.queue.front().is_some_and(|t| t.request_id == my_id);
        if is_head && st.active_slots < st.max_batch_size
            && let Some(t) = st.queue.pop_front()
        {
            st.active_slots += 1;
            st.total_admitted += 1;
            return Ok(ActiveSlotGuard { inner: Arc::clone(&self.inner), ticket: t });
        }
        st = self.inner.1.wait(st).unwrap_or_else(|e| e.into_inner());
    }
}
```

**设计与实践（组件）**

- **核心设计与不变量**：活跃槽位只能由 `ActiveSlotGuard::drop` 递减；队列满时必须在入队前拒绝。防的是取消/错误路径漏减槽位，导致后续请求永久阻塞。
- **可迁移实践**：用 RAII 管容量，用有界队列做背压，适用于单机并发推理或任务执行器。代价是 `Mutex`+`Condvar` 的等待和唤醒，以及 FIFO 可能让大请求堵住小请求；更简单的替代是 `Semaphore` 或单并发互斥，但会失去排队可见性。最小契约是“有界入队、队首认领、Drop 归还、等待者唤醒”。
- **边界测试**：容量 2、队列 3，连续提交 4 个票据，断言第 4 个入队失败；取出 2 个 guard 后 `drop` 一个，断言等待者被唤醒且最终 `active_slots=0`、`total_rejected=1`。

#### 7. `oktin-protocol` 与 `oktin-ipc`：策略和字节边界

```mermaid
flowchart TD
  accTitle: 协议如何经 IPC 传输
  N0["oktin-protocol"]
  N1["所有层"]
  N2["DTO 与策略"]
  N3["oktin-ipc"]
  N4["NDJSON"]
  N5["私有 UDS"]
  N6["权限与帧上限"]
  N1 -->|"共享使用"| N0
  N0 -->|"定义"| N2
  N3 -->|"编码"| N2
  N3 -->|"编码成"| N4
  N4 -->|"经其传输"| N5
  N3 -->|"强制"| N6
```

`oktin-protocol` 是所有层共享的纯 DTO 与策略：`ZdrMode`、`ZdrPolicy`、`KvMode`、`TrimLevel`、`TokenEvent`、`RunReceipt`、错误码和 zeroize 辅助。`oktin-ipc` 把这些 DTO 编码成 NDJSON，经私有 UDS 传输，并强制目录/套接字权限与帧大小上限。

```mermaid
classDiagram
    accTitle: 协议 DTO 与本地传输的边界
    class Request {
        +id String
        +method Method
        +model Option~String~
        +prompt Option~String~
        +target_id Option~String~
    }
    class Method {
        <<enum>>
        InferStream
        InferCancel
        Trim
        ModeSet
    }
    class TokenEvent {
        <<enum>>
        Delta
        Done
        Cancelled
        Error
    }
    class ZdrPolicy {
        +mode ZdrMode
        +allow_kv_spill bool
        +allow_runs_log bool
        +allow_prefix_cache bool
        +from_flags()
    }
    class IpcClient {
        +send_request(req)
        +read_line()
    }
    class IpcServer {
        +bind_at(path)
        +accept()
    }
    class ZdrMode {
        <<enum>>
    }
    IpcClient ..> Request : 序列化
    IpcServer ..> Request : 解析
    Request *-- Method
    IpcClient ..> TokenEvent : 读取
    ZdrPolicy ..> ZdrMode
```

在 Unix 上，socket 默认落在 `$XDG_RUNTIME_DIR/oktin/oktin.sock`，目录必须 `0700`、socket 必须 `0600`，并拒绝符号链接、错误 owner 和过宽权限；没有可用 runtime dir 时退回每 UID 的私有临时目录，而不是共享 `/tmp/oktin.sock`。非 Unix 平台退化为 `127.0.0.1` 随机端口 + 一次性 token 文件，token 校验用常量时间比较。NDJSON 单帧上限 32 MiB，防止无界内存分配。

| ZDR 模式 | KV 落盘 | `runs.jsonl` | 跨请求前缀复用 | 额外行为 |
| --- | --- | --- | --- | --- |
| `strict` 默认 | 禁止 | 禁止 | 禁止 | 请求前后清 KV，token 缓冲清零 |
| `ephemeral` | 禁止 | 禁止 | 禁止 | 额外 `active_gpu_zeroize`/`mlock` 标志 |
| `standard` 显式 | 需 `--allow-kv-spill` | 需 `--allow-runs-log` | 需 `--allow-prefix-cache` | 允许用户显式开启持久化 |

```rust
// crates/oktin-protocol/src/lib.rs 中 ZdrPolicy::from_flags（节选，注释为讲解补充）
pub const fn from_flags(
    mode: ZdrMode,
    allow_kv_spill: bool,
    allow_runs_log: bool,
    allow_prefix_cache: bool,
    active_gpu_zeroize: bool,
    mlock_request_bufs: bool,
) -> Self {
    let is_standard = matches!(mode, ZdrMode::Standard);
    let is_ephemeral = matches!(mode, ZdrMode::Ephemeral);
    Self {
        mode,
        // 只有显式 standard 才允许落盘、日志与前缀复用；strict/ephemeral 下传 true 也会被压回 false
        allow_kv_spill: is_standard && allow_kv_spill,
        allow_runs_log: is_standard && allow_runs_log,
        allow_prefix_cache: is_standard && allow_prefix_cache,
        active_gpu_zeroize: is_ephemeral || active_gpu_zeroize,
        mlock_request_bufs: is_ephemeral || mlock_request_bufs,
    }
}
```

**设计与实践（组件）**

- **核心设计与不变量**：策略值一旦构造完成，strict/ephemeral 下的三个持久化开关必定为 `false`；IPC 帧必须有界，Unix socket 必须私有。防的是“调用方传了 `--allow-*` 但模式仍是 strict”这种配置绕过，以及共享 socket 被同机其他用户访问。
- **可迁移实践**：把安全模式做成不可变策略对象，在构造时收敛所有布尔开关；适用于本地服务、CLI 与 sidecar 之间。代价是策略变更需要重启或显式重载；更简单的替代是分散的 `if` 判断，但很容易漏掉一个分支。最小契约是“模式 + 派生开关 + 统一错误码”。
- **边界测试**：用 `ZdrMode::Strict` 和三个 `true` 调 `from_flags`，断言三个持久化开关仍为 `false`；把 socket 所在目录改成 `0755`，断言 `bind_at` 拒绝绑定。

**设计与实践（资源与基础子系统）**

- **分工与共同保证**：loader 管“模型从哪来、边界是否可信”，hw 管“现在该怎么跑”，scheduler 管“谁现在能跑”，kv 管“哪些前缀能复用”，protocol/ipc 管“跨进程能传什么、不能留下什么”。共同保证的是：资源不足时有序退让，取消时容量归还，隐私模式下不产生额外持久化。
- **设计理念**：把“策略”做成纯值/纯函数，把“资源”做成带 Drop 的守卫，把“跨进程”做成有界 NDJSON；代价是类型和守卫增多，换来的是行为可测、故障可定位。
- **可迁移实践**：先写状态归属表，再决定哪些状态必须集中、哪些可以下沉；适用于任何本地推理/任务执行系统。最小契约是“每个状态有唯一写者，每个容量有唯一释放点”。
- **边界测试**：在 strict 模式下连续两次发送相同 prompt，断言第二次 `cached_tokens=0` 且 KV 被清空；在 standard + prefix cache 模式下重复同样请求，断言第二次 `cached_tokens>0`。

### 计算契约与执行子系统

这一组负责真正的矩阵乘、注意力、KV 写入和采样。它的设计目标不是“所有后端都一样快”，而是“所有后端都能被同一套算子契约和数值验收比较”。

#### 8. `oktin-backend`、`oktin-tokenizer` 与 CPU/CUDA 引擎

```mermaid
classDiagram
  accTitle: 引擎接入 ComputeBackend
  class N0["oktin-backend"]
  class N1["18 个规范算子"]
  class N2["ComputeBackend"]
  class N3["CpuResidentEngine"]
  class N4["ResidentCudaEngine"]
  class N5["ROCm/Metal/Vulkan"]
  class N6["daemon"]
  class N7["batched_gemm_f32"]
  N0 ..> N1 : 定义
  N0 ..> N2 : 定义
  N3 ..> N2 : 实现
  N4 ..> N2 : 实现
  N5 ..> N2 : 实现
  N6 ..> N3 : 使用
  N6 ..> N4 : 使用
  N6 ..> N5 : v0.1.3 未接入
  N2 ..> N7 : 带确定性 CPU 回退
```

`oktin-backend` 定义 18 个规范算子和 `ComputeBackend` trait：`prefill`、`decode_step`、`kv_alloc`、`trim`、`stats`、`supported_ops`，以及带确定性 CPU 回退的 `batched_gemm_f32`。`oktin-tokenizer` 提供纯 Rust BPE。`oktin-core` 的 `CpuResidentEngine` 和 `oktin-cuda` 的 `ResidentCudaEngine` 是 daemon 实际使用的主引擎；ROCm/Metal/Vulkan 也实现了 `ComputeBackend`，但 v0.1.3 的 daemon 生成路径尚未接入它们。

```mermaid
classDiagram
    accTitle: 计算契约如何连接不同后端
    class ComputeBackend {
        <<trait>>
        +prefill(tokens) Vec~f32~
        +decode_step(token_id, pos) Vec~f32~
        +kv_alloc(seq_len) usize
        +trim() usize
    }
    class CpuResidentEngine
    class ResidentCudaEngine
    class RocmTransformerModel
    class MetalTransformerModel
    class VulkanTransformerModel
    class CanonicalOp {
        <<enum>>
    }
    class ParityReport {
        +op CanonicalOp
        +max_abs_err f32
        +cosine_sim f32
        +passed bool
    }
    ComputeBackend <|.. CpuResidentEngine
    ComputeBackend <|.. ResidentCudaEngine
    ComputeBackend <|.. RocmTransformerModel
    ComputeBackend <|.. MetalTransformerModel
    ComputeBackend <|.. VulkanTransformerModel
    ComputeBackend ..> CanonicalOp
    ParityReport ..> CanonicalOp
```

CPU 路径把权重加载成 `HostWeight`，按 `CpuQuantPolicy` 选择 Q2–Q8 或 BF16，KV 存在每层的 f32 向量中，生成时按最长公共前缀截断；CUDA 路径把权重和 KV 放在显存，Q4/ BF16 权重、`k8v4`/`q8`/`bf16` KV 在 `ensure_kv_allocated` 中按模式分配。两者都支持 `prefill_chunk` 与 `yield_ms` 的 governor 提示，但 CPU 的取消只在 token 回调里检查，GPU 的 `prefill_batch_gpu_cancellable` 能在预填充块之间取消。

| 后端 | 实现状态 | 权重/KV | 是否接入 daemon 生成 |
| --- | --- | --- | --- |
| CPU SIMD | 已实现、硬件验证（x86 AVX-512/AVX2） | Q2–Q8/BF16；KV Q8/F32 | 是 |
| CUDA | 已实现、硬件验证（RTX 3050 Laptop） | Q4_G64/BF16；KV k8v4/q8/bf16 | 是 |
| ROCm/HIP | 已实现、Parity Oracle 测试 | 18 ops | 否，CLI 只探测 |
| Metal | 已实现、CI 编译 | 18 ops | 否 |
| Vulkan | 已实现、18 个 SPIR-V 验证 | 18 ops | 否 |

`oktin-tokenizer` 读取 `tokenizer.json` 的 vocab/merges/added_tokens，支持 GPT-2 风格空格编码与 byte fallback；没有 tokenizer 时退化为按词哈希的确定性分词。它不参与模型数学，但决定了 chat template 和停止 token 的识别。

```rust
// crates/oktin-backend/src/lib.rs 中 ComputeBackend（节选，注释为讲解补充）
pub trait ComputeBackend: Send + Sync {
    fn backend_name(&self) -> &'static str;
    // 预填充返回下一个 token 的 logits；decode 每步只处理一个 token
    fn prefill(&mut self, tokens: &[u32]) -> Result<Vec<f32>, EngineError>;
    fn decode_step(&mut self, token_id: u32, pos: usize) -> Result<Vec<f32>, EngineError>;
    // 让后端自己决定 KV 布局与容量，调度器只关心返回的字节数
    fn kv_alloc(&mut self, seq_len: usize) -> Result<usize, EngineError>;
    fn trim(&mut self) -> usize;
    fn stats(&self) -> BackendStats;
    // 默认声明支持全部 18 个规范算子；后端可用原生内核或安全回退实现
    fn supported_ops(&self) -> &'static [CanonicalOp] { &CanonicalOp::ALL }
}
```

**设计与实践（组件）**

- **核心设计与不变量**：所有后端必须用同一组 18 个 `CanonicalOp` 描述能力，并用 `ParityReport` 的逐算子容差验收；`NaN`/`Inf` 一律判失败。防的是“某个后端算得快但数值漂移，用户却不知道”。
- **可迁移实践**：先定义算子清单和每类算子的容差，再让后端实现；适用于多硬件后端的推理/数值库。代价是维护算子清单和测试夹具；更简单的替代是只做端到端输出对比，但难以定位是哪一层出错。最小契约是 `prefill/decode_step/kv_alloc/trim` 四个方法与稳定的错误码。
- **边界测试**：给 `RmsNorm` 注入一个 `NaN`，断言 `compare_tensors` 返回 `passed=false` 且 `nan_count=1`；把 `GemvQuant` 的 cosine 降到 0.998，断言失败。

**设计与实践（计算契约与执行子系统）**

- **分工与共同保证**：contract 定义“算什么、怎么算合格”，CPU/CUDA 实现“怎么快”，tokenizer 提供“文本到 token”的确定性入口。共同保证的是：后端可以替换，但上层看到的 `prefill/decode` 语义和数值边界不变。
- **设计理念**：先有可验收的契约，再谈性能优化；代价是部分后端为了对齐契约要写回退路径，短期性能不如专用实现。
- **可迁移实践**：把“算子清单 + 容差 + 参考实现”作为后端接入的最小门槛；适用于多 GPU 或多语言运行时。最小契约是 `CanonicalOp::ALL` 的长度与名称稳定。
- **边界测试**：新增一个只实现 `prefill`/`decode_step` 的 `DummyBackend`，断言 `supported_ops().len()==18` 且 `batched_gemm_f32` 默认实现能给出正确结果。

## 核心运行链路

沿用系统全景中的 `oktin run` 用例。下面把启动、成功生成、取消/背压拆成三条时序；每条都标出同步调用、返回、状态提交点和失败后的责任方。

### 启动：从 CLI 到私有 UDS

```mermaid
sequenceDiagram
    accTitle: oktin run 如何冷启动并挂载模型
    participant C as oktin CLI
    participant S as 私有 UDS
    participant D as oktin-daemon
    participant L as oktin-loader
    participant Q as Q4 缓存
    C->>S: 尝试连接
    S-->>C: 不存在
    C->>D: 启动 up 进程
    D->>L: open_model_auto
    L-->>D: ModelFormatLoader
    D->>Q: 查询指纹缓存
    Q-->>D: 命中或未命中
    Note over D,Q: 未命中则量化并原子写缓存
    D->>S: 绑定 0600
    C->>S: infer.stream
```

`oktin run` 先尝试连接已有 UDS；如果已有 daemon 且 `models.list` 返回的模型匹配，就直接复用，否则杀掉旧 `up` 进程并重新拉起。`ensure_daemon_running` 以 10 ms 轮询 socket，默认 120 秒超时；如果子进程提前退出，立即返回错误而不是等满超时。daemon 启动阶段完成模型 mmap、CPU/CUDA 引擎装载、governor 线程和 UDS 绑定，之后 CLI 才发送 `infer.stream`。Q4 缓存仅 CUDA 路径可选，CPU 路径跳过。

```rust
// crates/oktin-daemon/src/main.rs 中 ensure_daemon_running（节选，注释为讲解补充）
let mut child = cmd.spawn().map_err(|e| format!("failed to auto-spawn oktin daemon: {e}"))?;
let timeout_secs = std::env::var("OKTIN_DAEMON_START_TIMEOUT_SECS")
    .ok().and_then(|s| s.parse().ok()).unwrap_or(120);
let deadline = Instant::now() + Duration::from_secs(timeout_secs);
while Instant::now() < deadline {
    if let Ok(client) = IpcClient::connect_at(socket_path) {
        return Ok(client);
    }
    // 子进程提前退出通常意味着模型/格式/显存错误，立即上报，避免空等
    if let Ok(Some(status)) = child.try_wait() {
        return Err(format!("oktin daemon exited early with status {status} while loading '{model_arg}'"));
    }
    thread::sleep(Duration::from_millis(10));
}
Err(format!("timed out waiting for oktin daemon socket at {}", socket_path.display()))
```

### 成功生成：调度、tokenize、流式回传

```mermaid
sequenceDiagram
    accTitle: 一次流式生成如何穿过调度与引擎
    participant C as oktin CLI
    participant S as 私有 UDS
    participant D as oktin-daemon
    participant Q as BatchScheduler
    participant T as BPE Tokenizer
    participant E as CPU/GPU 引擎
    C->>S: infer.stream
    S->>D: dispatch
    D->>Q: acquire_slot
    Q-->>D: ActiveSlotGuard
    D->>T: encode
    T-->>D: token_ids
    Note over D,E: strict ZDR 在生成前后清 KV
    D->>E: generate_stream
    loop 每个 token
        E-->>D: token_id
        D-->>S: delta NDJSON
        S-->>C: 打印文本
    end
    E-->>D: done
    D->>Q: drop guard
    D-->>S: done
```

`dispatch_request` 在拿到槽位后，把 prompt 按模型 chat 角色模板包一层（如果还没有 `<|im_start|>`），再 tokenize。生成回调每产出一个 token，就解码成文本、做 JSON 转义，写一行 `{"event":"delta",...}`；首 token 时记录 TTFT，结束时组装 `RunReceipt` 并写 `done`。strict 模式下 `ce.clear_kv()` 在生成前和生成后各调用一次，`ZeroizeU32Guard` 在离开作用域时清零 token 数组。

```rust
// crates/oktin-daemon/src/main.rs 中 stream_prompt（节选，注释为讲解补充）
client.send_request(&Request {
    id: req_id.to_string(),
    method: Method::InferStream,
    model: Some(model.to_string()),
    prompt: Some(prompt.to_string()),
    target_id: None,
})?;

let mut first_delta = true;
while let Ok(Some(line)) = client.read_line() {
    match extract_json_string(&line, "event").as_deref() {
        Some("delta") => {
            if let Some(text) = extract_json_string(&line, "text") {
                let cleaned = if first_delta { first_delta = false; clean_debug_tags(&text) } else { text };
                print!("{cleaned}");
                let _ = io::stdout().flush();
            }
        }
        Some("done") => { println!(); return true; }
        Some("cancelled") => { println!("\n[cancelled]"); return true; }
        _ => { /* 读取 error.code/message 并返回 false */ }
    }
}
false
```

### 取消与背压：谁释放槽位

```mermaid
sequenceDiagram
    accTitle: 取消与背压时谁释放槽位
    participant C as 客户端
    participant D as oktin-daemon
    participant Q as BatchScheduler
    participant E as 引擎
    alt 队列已满
        C->>D: infer.stream
        D->>Q: acquire_slot
        Q-->>D: 队列满错误
        D-->>C: busy 事件
    else 运行中取消
        C->>D: infer.cancel
        D->>D: 置位取消令牌
        D->>E: 下一个 token 检查
        E-->>D: 返回 false
        D->>Q: drop guard
        D-->>C: cancelled 事件
    end
```

取消有两条路径：队列满时 `acquire_slot` 直接返回错误，daemon 不注册请求、不进入生成；运行中取消时，`InferCancel` 在 `active_requests` 表里找到共享的取消标志并置位。CPU 路径在 token 回调里检查标志，因此只能在 token 边界取消；GPU 路径的 `generate_stream_with_cancel` 在预填充块之间也检查，能更早停下。`ActiveSlotGuard` 在生成函数返回时 `Drop`，`active_slots` 递减并 `notify_all`。edge 的 SSE 断开 watcher 会主动发 `infer.cancel`，避免客户端走了 daemon 还在算。

```rust
// crates/oktin-daemon/src/lib.rs 中 cancel_request（节选，注释为讲解补充）
pub fn cancel_request(&self, target_id: &str) -> bool {
    if let Ok(map) = self.active_requests.lock()
        && let Some(flag) = map.get(target_id)
    {
        // 只置位，不阻塞等待；生成线程在下一个检查点自行退出并释放槽位
        flag.store(true, Ordering::SeqCst);
        return true;
    }
    false
}
```

## 关键机制与设计取舍

### 机制：零拷贝加载与 Q4 缓存身份

读图目标：看清一次 CUDA 模型加载如何在 mmap、边界校验与 Q4 缓存之间做选择，以及缓存何时可信。

```mermaid
flowchart TD
    accTitle: 模型加载与 Q4 缓存命中路径
    A([打开模型路径]):::entry --> B[识别格式]:::core
    B --> C[mmap 校验]:::core
    C --> D{GPU 且 Q4}:::core
    D -->|否| H[构造引擎]:::ok
    D -->|是| E{指纹命中}:::core
    E -->|命中| F[(mmap 缓存)]:::store
    E -->|未命中| G[量化并写缓存]:::warn
    F --> H
    G --> H
```

缓存身份由 `tag#gpu{gpu_layers}`、所有张量总字节数和张量数经 FNV-1a 64 位计算得到；`tag` 在 daemon 里是模型目录名。缓存文件 v2 头部包含 magic、version、entry count、fingerprint、payload checksum 和量化元数据；`parse_q4_cache_bytes_with_options` 默认只校验 magic/version/fingerprint/所有 entry 边界，只有显式 `verify_checksum` 才扫描全量 payload。==指纹不是模型内容哈希==：同目录名、同总字节数、同张量数但权重不同的模型可能命中旧缓存；`--verify-cache` 校验的是缓存自身 checksum，不是源模型。::warning[生产环境应把 tag 换成源文件内容哈希或 ETag]

```rust
// crates/oktin-daemon/src/cuda_loader.rs 中缓存键与打开逻辑（节选，注释为讲解补充）
let cache_fp = cache_tag.filter(|_| use_q4).map(|tag| {
    let keyed = format!("{tag}#gpu{gpu_layers}");
    // 指纹覆盖模型标签、总字节数与张量数，但不覆盖每个张量的内容
    compute_fingerprint(&keyed, total_tensor_bytes, entries.len() as u32)
});
let cache_path = cache_fp.map(|fp| default_q4_cache_dir().join(format!("{fp:016x}.oktin")));
let q4_cache = match (cache_fp, cache_path.as_ref()) {
    (Some(fp), Some(path)) if path.is_file() => {
        // 缓存损坏或指纹不匹配时返回 None，调用方会重新量化，而不是让加载失败
        Q4CacheMmap::open_with_options(path, fp, verify_cache).ok()
    }
    _ => None,
};
```

源码事实是未命中或损坏就重算，不会回退到错误权重；设计推断是用懒校验换启动速度，全量 checksum 会抵消 mmap 的按需加载收益。迁移时至少保留版本、身份、边界校验与原子替换；模型可能被替换时，身份应改用内容哈希。

### 机制：弹性治理与单调降级

读图目标：看资源压力如何从 PSI/温度/内存采样变成预填充分块、让出时间和 trim 级别。

```mermaid
stateDiagram-v2
    accTitle: 资源压力如何决定 trim 级别
    [*] --> L0Normal
    L0Normal --> L1Shrink: PSI 偏高
    L0Normal --> L2Evict: 内存不足
    L0Normal --> L3Downgrade: 严重压力
    L0Normal --> L4Reject: 内存极低
    L1Shrink --> L0Normal: 压力解除
    L2Evict --> L1Shrink: 压力缓解
    L3Downgrade --> L2Evict: 压力缓解
    L4Reject --> L3Downgrade: 压力缓解
```

| 等级 | 触发条件（`evaluate_trim_level`） | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| `L0Normal` | 不满足以下任何条件 | 正常预填充与 KV 保留 | 无 |
| `L1ShrinkScratch` | `psi.some_avg10 >= 5` 或 `thermal >= 70` | 收缩 scratch，预填充分块变小 | trim scratch |
| `L2EvictColdKv` | 可用内存 `< 1024 MB` 或 `psi.some_avg10 >= 15` 或 `thermal >= 76` | 驱逐冷 KV，降低预填充 | trim KV |
| `L3DowngradeOrUnload` | 可用内存 `< 512 MB` 或 `psi.full_avg10 >= 5` 或 `thermal >= 82` | 降级/卸载，显著让出 | 自动 trim、降级 |
| `L4RejectNew` | 可用内存 `< 256 MB` 或 `thermal >= 90` | 拒绝新请求 | 返回错误，等压力下降 |

这张状态图不是持久状态机：`evaluate_trim_level` 每次采样重新计算，箭头只表示等级随压力变化的方向。`Dedicated` 会跳过 L1/L2 的软压力，只在内存 `<512 MB`、`full PSI >=15` 或温度 `>=85` 时降到 L3。`GovernorPlan` 再把等级映射成 `prefill_chunk`/`yield_ms`：`Auto` 在 critical 时用 `(32,4)`、high 时 `(64,2)`、moderate 时 `(64,1)`、空闲凉爽时 `(0,0)`；`Shared` 在 L0 用 `(32,1)`、L1 用 `(16,2)`、L2–L4 用 `(8,4)`；`Dedicated` 除临界热外是 `(0,0)`。

```rust
// crates/oktin-hw/src/governor.rs 中 compute_governor_plan_with_cpu（节选，注释为讲解补充）
let trim_level = evaluate_trim_level(mode, avail_ram_mb, psi_mem, thermal_c);
let (prefill_chunk, yield_ms) = match mode {
    GovernorMode::Dedicated => {
        if thermal_c.is_some_and(|t| t >= DEDICATED_CRITICAL_THERMAL_C) {
            // 临界热时保留 32 的分块并让出 2ms，避免 GPU 掉到更慢的 DRAM 路径
            (32, 2)
        } else {
            (0, 0)
        }
    }
    GovernorMode::Shared => match trim_level {
        TrimLevel::L0Normal => (32, 1),
        TrimLevel::L1ShrinkScratch => (16, 2),
        TrimLevel::L2EvictColdKv | TrimLevel::L3DowngradeOrUnload | TrimLevel::L4RejectNew => (8, 4),
    },
    GovernorMode::Auto => {
        let critical = matches!(trim_level, TrimLevel::L3DowngradeOrUnload | TrimLevel::L4RejectNew)
            || psi_cpu.some_avg10 >= 40.0 || psi_mem.some_avg10 >= 15.0
            || thermal_c.is_some_and(|t| t >= 88.0);
        if critical { (32, 4) }
        else if matches!(trim_level, TrimLevel::L2EvictColdKv) { (64, 2) }
        else if is_desktop_pressured(psi_mem, psi_cpu, thermal_c) { (64, 1) }
        else if is_host_idle_and_cool(psi_mem, psi_cpu, thermal_c) { (0, 0) }
        else { (64, 1) }
    }
};
```

这套机制的边界是平台差异：PSI/热读取只有 Linux 实现，其他平台拿到默认 0/`None`，主要依赖模式与 OS QoS。`FallbackLadderState` 虽在 `plan.rs` 中有测试，但 daemon 尚未调用它，不能当成已生效的运行时降级。

### 机制：ZDR 默认严格如何约束运行时

读图目标：看 `ZdrPolicy` 怎样把“不落盘、不跨请求复用”变成多个运行时分支，而不是一个日志开关。

```mermaid
flowchart TD
    accTitle: ZDR 策略如何约束生成前后
    A([构造策略]):::entry --> B{模式}:::core
    B -->|严格| C[开关强制关闭]:::warn
    B -->|临时| C
    B -->|标准| D[显式开关]:::core
    C --> E[请求前清 KV]:::core
    C --> F[请求后清 KV]:::core
    D --> G[允许前缀与落盘]:::warn
    E --> H[清零 Token 缓冲]:::core
    F --> H
    G --> H
```

`ZdrPolicy::from_flags` 在构造时把 `strict`/`ephemeral` 下的 `allow_kv_spill`、`allow_runs_log`、`allow_prefix_cache` 全部压成 `false`，所以即使命令行传了 `--allow-*`，也不会生效。daemon 在 `set_zdr_policy` 里把 `allow_prefix_cache` 同步给 `TransformerEngine`；CPU/CUDA 主路径则在生成前后检查同一标志并 `clear_kv`。`ZeroizeU32Guard` 在非 `standard` 模式下清零 token 数组，`RunReceipt` 只含数字和模型名，不含 prompt/回复文本。

代价是 strict 下重复 prompt 无法复用前缀 KV，长系统提示每次都要重算；这是用首 token 延迟换跨请求不保留。`standard` 必须同时选择模式与 flag 才开放持久化；ZDR 也不防系统休眠换出或物理内存攻击。

```rust
// crates/oktin-daemon/src/dispatch.rs 中 CPU 路径的 ZDR 边界（节选，注释为讲解补充）
if !state.zdr.allow_prefix_cache {
    // 请求前清空，保证这次生成不会读到上一次请求的 KV
    ce.clear_kv();
}
ce.set_governor_hints(
    state.live_prefill_chunk.load(Ordering::Relaxed),
    state.live_yield_ms.load(Ordering::Relaxed),
);
let (cached_tokens, _new_prefill, output_tokens) =
    ce.generate_stream(token_ids, max_new, eos_id, |tok_id| {
        if cancel_flag.load(Ordering::SeqCst) { return false; }
        /* 解码并写 delta 事件 */
        true
    });
if !state.zdr.allow_prefix_cache {
    // 请求后再次清空，避免下一请求复用本次前缀
    ce.clear_kv();
}
```

### 机制：18 算子契约与数值验收

读图目标：看不同后端如何在同一条 18 算子契约下被实现、比较和验收。

```mermaid
flowchart TD
    accTitle: 18 算子如何通过数值验收
    A([参考张量]):::entry --> C[compare_tensors]:::core
    B([候选张量]):::entry --> C
    C --> D{含 NaN 或 Inf}:::core
    D -->|是| F[判失败]:::danger
    D -->|否| E{容差与长度}:::core
    E -->|通过| G[记录通过]:::ok
    E -->|不通过| F
```

`CanonicalOp::ALL` 固定 18 项：`EmbedLookup`、`RmsNorm`、`ResidualAddRmsNorm`、`QuantizeActQ8`、`GemvQuant`、`GemmPrefill`、`QkvProjFused`、`SwiGluFused`、`RopeApply`、`KvAppend`、`AttentionDecode`、`AttentionPrefill`、`MlaAbsorbKv`、`MoeRouteGather`、`LogitsProj`、`RepPenalty`、`ArgmaxSample`、`DeviceSyncAndMem`。`compare_tensors` 对逐元素精确的算子要求 `max_abs_err == 0`，对 `RepPenalty` 用 `1e-5`，对归一化/RoPE 用 `1e-4`，对注意力用 `1e-3`，对量化 GEMM/投影用 `cosine_sim >= 0.999`；任何 `NaN`/`Inf` 或长度不一致都失败。

```mermaid
flowchart TD
  accTitle: 参考 Oracle 与逐后端验收
  N0["参考 Oracle"]
  N1["共享 fp32 参考数学"]
  N2["18 个算子自检"]
  N3["oktin parity"]
  N4["只打印后端是否编译"]
  N5["各 crate 测试"]
  N6["cpu_cuda 夹具"]
  N7["逐后端数值验收"]
  N0 -->|"采用"| N1
  N1 -->|"自检"| N2
  N3 -->|"all-backends 仅打印"| N4
  N3 -->|"v0.1.3 未执行"| N7
  N5 -->|"结合"| N6
  N5 -->|"执行"| N7
  N6 -->|"支撑"| N7
  N0 -->|"不能等同"| N7
```

需要区分“参考 Oracle”和“逐后端验收”：`run_reference_18op_oracle` 用共享的 `fp32` 参考数学自检 18 个算子，`oktin parity --all-backends` 在 v0.1.3 里只额外打印各后端是否编译，并不逐后端跑实时内核。真正的后端数值验收在各自 crate 的测试和 `tests/parity/cpu_cuda_reference.json` 夹具里。这个区分很重要：::warning[不要把参考 Oracle 当成 GPU 实机验收]

```rust
// crates/oktin-backend/src/parity.rs 中 compare_tensors 的容差分支（节选，注释为讲解补充）
let within_tol = match op {
    CanonicalOp::EmbedLookup | CanonicalOp::KvAppend | CanonicalOp::ArgmaxSample => {
        max_abs_err == 0.0
    }
    CanonicalOp::RepPenalty => max_abs_err <= 1e-5,
    CanonicalOp::RmsNorm | CanonicalOp::ResidualAddRmsNorm | CanonicalOp::SwiGluFused
    | CanonicalOp::RopeApply | CanonicalOp::MoeRouteGather => max_abs_err <= 1e-4,
    CanonicalOp::AttentionDecode | CanonicalOp::AttentionPrefill | CanonicalOp::MlaAbsorbKv => {
        max_abs_err <= 1e-3
    }
    CanonicalOp::GemvQuant | CanonicalOp::GemmPrefill | CanonicalOp::QkvProjFused
    | CanonicalOp::LogitsProj | CanonicalOp::QuantizeActQ8 => cosine_sim >= 0.999,
    CanonicalOp::DeviceSyncAndMem => true,
};
let passed = nan_count == 0 && inf_count == 0
    && reference.len() == candidate.len() && within_tol;
```

这把数值正确性从端到端文本对比下沉到算子级：每个算子都在容差内，端到端才可信。代价是容差表要随 dtype/量化维护；更简单的替代是只比最终 logits，但会掩盖单层偏移。迁移时保留算子枚举、参考实现、逐算子容差和逐后端夹具。

## 实践建议与设计启示

```mermaid
flowchart TD
  accTitle: 四类边界如何对应测试方法
  N0["依赖边界"]
  N1["cargo metadata"]
  N2["数值边界"]
  N3["逐算子容差"]
  N4["资源边界"]
  N5["状态矩阵"]
  N6["隐私边界"]
  N7["策略值与 canary 测试"]
  N0 -->|"用 cargo metadata 测"| N1
  N2 -->|"逐算子容差测"| N3
  N4 -->|"状态矩阵测"| N5
  N6 -->|"策略值与 canary 测试"| N7
```

Oktin 最值得复用的不是某个 CUDA kernel，而是“把边界写成可测试约束”的方法：依赖边界用 `cargo metadata` 测，数值边界用逐算子容差测，资源边界用状态矩阵测，隐私边界用策略值与 canary 测试。下面先给出接入、部署、选型、排障四张图，再用一张表汇总迁移时保留什么、调整什么。

### 接入路径：先跑通一条最小链路

```mermaid
flowchart TD
    accTitle: 三种接入形态如何共用同一引擎
    A([安装 oktin]):::entry --> B{选择入口}:::core
    B -->|CLI| C[oktin run]:::core
    B -->|HTTP| D[oktin serve]:::core
    D --> E[oktin-edge]:::core
    B -->|嵌入| F[SDK 或 C ABI]:::core
    C --> G[(私有 UDS)]:::store
    E --> G
    G --> H[模型与后端]:::core
    F --> H
```

三种形态共用同一个模型加载器和计算引擎，差别只在“谁持有请求”：CLI 直接发 NDJSON，HTTP 形态多一层 edge 转译，嵌入式形态不经过 UDS。首次接入建议先用 CLI 跑通模型与硬件，再决定是否加 edge 或嵌入；如果显式指定 `--gpu`，当前版本会优先走 daemon 的 CUDA 路径，而 Rust SDK 的显式 GPU 策略会报 `backend_unavailable`。

```bash
# 1. 安装并探测本机能力
curl -fsSL https://raw.githubusercontent.com/oktin-labs/oktin/main/install.sh | bash
oktin doctor --json

# 2. 首次运行会自动拉取 SafeTensors 模型并启动 daemon
oktin run Qwen/Qwen2.5-3B-Instruct "Explain Rust ownership."

# 3. 需要 OpenAI/Anthropic 兼容接口时，开两个终端
oktin serve --model qwen2.5-3b-instruct --device auto --quant q4
oktin-edge --bind 127.0.0.1:8080 --no-auth-loopback
```

```rust
// 来自 docs/EMBEDDER_GUIDE.md 的 Rust SDK 最小示例（注释为讲解补充）
use oktin_engine::{DevicePolicy, GenerateParams, OktinEngine};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

let engine = OktinEngine::builder()
    .model_path("~/.local/share/oktin/models/qwen2.5-3b-instruct")
    .device(DevicePolicy::Cpu) // v0.1.3 的 SDK 显式 GPU 策略会返回 backend_unavailable
    .build()?;
let receipt = engine.generate_text(
    "Explain Rust ownership.",
    &GenerateParams::default(),
    Arc::new(AtomicBool::new(false)),
    |event| { /* TokenEvent::Delta | Done | Cancelled | Error */ },
)?;
```

### 部署边界：单机两进程与一个私有套接字

```mermaid
flowchart TD
    accTitle: 最小部署里的进程与文件边界
    subgraph Client[调用方]
        IDE([IDE 或脚本]):::entry
    end
    subgraph Host[本机]
        Edge[oktin-edge]:::entry
        UDS[(私有 UDS)]:::store
        Daemon[oktin-daemon]:::core
        Model[(模型目录)]:::store
    end
    GPU[GPU/CPU 驱动]:::external
    IDE -->|回环| Edge
    Edge -->|NDJSON| UDS
    UDS --> Daemon
    Daemon --> Model
    Daemon --> GPU
```

部署时只需要保证三件事：模型目录可读、私有 UDS 目录属于当前用户、GPU 驱动可用。`oktin-edge` 默认只监听 `127.0.0.1:8080`；它和 daemon 之间走本机 UDS，不开放 TCP 推理端口。strict ZDR 下没有 `.kv` 落盘和 `runs.jsonl`，但模型文件与可选的 Q4 缓存仍在磁盘上，它们不属于请求数据。

| 资源 | 默认位置 / 值 | 说明 |
| --- | --- | --- |
| 模型目录 | `~/.local/share/oktin/models` | `oktin pull` 下载，`oktin run` 自动发现 |
| Q4 缓存 | `$XDG_CACHE_HOME/oktin/q4_cache` 或 `~/.cache/oktin/q4_cache` | 仅 CUDA Q4 路径使用 |
| 私有 UDS | `$XDG_RUNTIME_DIR/oktin/oktin.sock` 或每 UID 临时目录 | 目录 `0700`、socket `0600` |
| HTTP 网关 | `127.0.0.1:8080` | 需要 `--key` 或 `--no-auth-loopback` |

### 选型：什么时候用 CLI、网关或嵌入式

```mermaid
flowchart TD
    accTitle: 该用 CLI、HTTP 网关还是嵌入式 SDK
    B{需要哪种入口}:::core -->|HTTP| C[serve 加网关]:::ok
    B -->|嵌入| D[SDK 或 C ABI]:::ok
    B -->|CLI| F[CLI run]:::ok
    C --> G{必须单机吗}:::warn
    G -->|是| H[适用]:::ok
    G -->|否| I[换分布式引擎]:::danger
```

如果只是本地跑一条 prompt 或脚本管道，CLI 最省事；如果已有 OpenAI/Anthropic 客户端，选 daemon + edge；如果宿主本身就是 Rust/C 进程，选 SDK/FFI。需要多机分布式、跨节点张量并行、GPU 池化或高并发多租户时，Oktin 的单机定位不匹配，应换 vLLM/SGLang 这类 serving 系统。需要显式 GPU 嵌入时，当前版本应把 SDK 换成 daemon，而不是期待 `DevicePolicy::Cuda` 工作。

### 排障：先定位层，再查具体符号

```mermaid
flowchart TD
    accTitle: 本地推理故障先查哪一层
    A([先看症状]):::entry --> B{模型加载了吗}:::core
    B -->|否| C[查路径与格式]:::warn
    B -->|是| D{被限流了吗}:::core
    D -->|是| E[查连接数与槽位]:::warn
    D -->|否| F{输出很慢吗}:::core
    F -->|是| G[查治理与 KV 模式]:::warn
    F -->|否| H[查后端与日志]:::warn
```

排障顺序应沿着“模型是否加载 → 请求是否被限流/背压 → 生成是否变慢 → 后端是否报错”走。模型加载失败先看 `oktin doctor --json` 与 `oktin status`；503/429 看 edge 的 `--max-connections`、daemon 的 `BatchScheduler` 队列和 `active_slots`；变慢先看 `oktin health`/`metrics` 的 `trim_level`、`prefill_chunk`、`yield_ms` 与 KV 模式；数值或崩溃问题看后端日志与 `oktin parity` 的参考结果，但不要把参考 Oracle 当成 GPU 实机验收。

| 可观察症状 | 先查 | 下一步 |
| --- | --- | --- |
| `daemon_start_failed` / 启动超时 | 模型路径、`config.json`、显存 | `oktin doctor --json`，看子进程是否提前退出 |
| HTTP 401/403 | `--key`、`--no-auth-loopback`、`Origin` | 先去掉浏览器 `Origin`，或显式带 `Authorization` |
| HTTP 503 | edge `max_connections` | 释放慢连接，或提高上限 |
| `busy` 事件 | daemon 槽位与队列 | 降低并发，或查是否有请求未取消 |
| 生成变慢 | `trim_level`、`prefill_chunk`、`yield_ms` | 切 `mode`，或检查 Linux PSI/温度 |
| 输出异常/崩溃 | 后端、KV 模式、模型格式 | 看 `oktin metrics`，必要时 `trim` 后重试 |

### 迁移对照表

| 原项目约束 | 可保留原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 四层单向依赖，CI 禁止反向依赖 | 用 `cargo metadata` 把依赖图变成断言 | crate 名与层级要重画；跨语言项目改用包依赖检查 | 注入一条禁止依赖，断言检查失败 |
| 18 算子契约 + 逐算子容差 | 先定算子清单，再让后端实现 | 新硬件的算子集、dtype、容差要重定 | 每个后端跑同一组夹具，分别报告编译/实机 |
| mmap + 版本化缓存 + 原子替换 | 只读映射、身份校验、临时文件后 rename | 模型内容可能变化时，把 FNV 换成内容哈希 | 篡改缓存/替换等长权重，断言不会误命中 |
| PSI/温度驱动的 governor | 采样输入 → 纯函数计划 → 运行时提示 | 非 Linux 平台要换传感器；阈值要按机型调 | 固定采样值，断言 trim/chunk/yield 映射 |
| RAII 槽位 + strict ZDR 默认 | 容量有唯一释放点，隐私开关在构造时收敛 | 异步运行时要把 Drop 换成显式 release/finally | 取消/背压/重复请求，断言槽位归零、KV 不残留 |

### 已知限制

- **单机定位**：没有分布式张量并行、跨节点调度或集群级 KV 池；多机场景应直接选 vLLM/SGLang 等。
- **SDK 与 daemon 能力不对齐**：v0.1.3 的 `OktinEngine` 只接 CPU；显式 GPU 策略返回 `backend_unavailable`，GPU 要走 daemon。
- **后端接入不均**：ROCm/Metal/Vulkan 有 `ComputeBackend` 实现与测试，但 daemon 生成路径主要接 CPU/CUDA；非 NVIDIA 后端的硬件回执仍有限。
- **Q4 缓存身份不是内容哈希**：指纹只覆盖模型标签、总字节数和张量数；同长度替换权重可能误命中，生产环境应改为内容哈希。
- **治理传感器有平台差异**：PSI/热读取只有 Linux 实现；其他平台主要依赖模式与 OS QoS。`FallbackLadderState` 目前主要由测试覆盖，未接入 daemon。
- **KV 块管理器不是主路径**：`KvCacheManager` 的块/radix/MiKV 主要服务 `TransformerEngine` 回退路径；CPU/CUDA 常驻引擎用 `cached_tokens` 截断实现前缀复用。
- **edge 不是公网网关**：无 TLS、无持久化租户库、API key 在内存中；默认只监听回环地址，公网部署需要额外反向代理与密钥管理。
- **ZDR 不是完整沙箱**：仓库文档明确说明无法防止系统休眠换出、物理内存攻击或云主机检查虚拟机内存；`ephemeral` 只是额外加固。

## 参考来源

### 相关高星 GitHub 仓库

- [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp)：对照 GGUF 转换与直接 SafeTensors 的取舍，以及 CPU/GPU 混合推理的传统实现。
- [vllm-project/vllm](https://github.com/vllm-project/vllm)：对照 PagedAttention、连续批处理与生产级 serving 的复杂度，理解 Oktin 为什么把单机低占用放在吞吐之前。
- [sgl-project/sglang](https://github.com/sgl-project/sglang)：RadixAttention 与前缀复用实现，可与 `oktin-kv` 的 radix 树设计对照。
- [huggingface/candle](https://github.com/huggingface/candle)：Rust 侧通用 ML 框架，对照其张量抽象与 Oktin 的窄引擎路径。
- [safetensors/safetensors](https://github.com/safetensors/safetensors)：SafeTensors 格式、零拷贝与懒加载说明，帮助理解 loader 的边界校验。

### 相关深度文章与官方资料

- [Safetensors 官方文档](https://huggingface.co/docs/safetensors/index)：解释 header、`data_offsets` 与零拷贝读取，对应 `oktin-loader` 的 mmap 路径。
- [Linux PSI 官方文档](https://docs.kernel.org/accounting/psi.html)：解释 `some/full` 的语义与压力阈值，对应 governor 的采样输入。
- [PagedAttention 论文](https://arxiv.org/abs/2309.06180)：KV 缓存碎片与分页管理的原始论文，可与 Oktin 的 KV 块管理对照。
- [LMSYS RadixAttention 博客](https://www.lmsys.org/blog/2024-01-17-sglang/)：前缀树匹配、LRU 驱逐与 KV 复用，对应 `oktin-kv` 的 radix 设计来源。
