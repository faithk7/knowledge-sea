---
slug: neuralsplice-inference-compositor-architecture
title: NeuralSplice 源码导读：把多引擎推理拼成可验证的执行链
summary: 从启动准入、根租约、Reflex、SF1 恰好一次验证到 XKV 规范张量，拆解 NeuralSplice 如何在不改引擎的前提下组合推理、回滚状态并迁出长上下文。
topics:
- open-source
tags:
- inference
- speculative-decoding
- kv-cache
- disaggregation
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/joshuaswarren/neuralsplice
  references: []
  generated_at: 2026-12-24T11:36:03.815Z
---

## 核心结论

- **控制面不执行模型前向**。`composer` 决定路线、维护账本并编排跨引擎请求；张量级搬运和草拟验证落在 `splice-core`、`spec-fabric`、`xkv-bridge`。
- **加速的前提是输出等价**。受管路径必须同时通过 token 序列一致、中位耗时更低和留出集不更慢的检查；否则端口交还原生服务。
- **默认受管门面与默认策略不是一回事**。普通 GGUF 路径默认给门面传 `--metacontroller online`；若启动准入选中 worker 内的 drafter，或走 Strata 受管路径，管道会切到 managed 回合。
- **SF1 的恰好一次是会话内判决缓存加水位线**；回滚由把 `VerifyEngine` 落到具体引擎的适配器完成，不是协议层替引擎改 KV。
- **XKV 把值的语义与字节的搬运分开**。可迁移的前提是权重、tokenizer、布局、旋转与量化约定一致；完整流通过后才发布前缀快照。

## 背景

本地推理的优化通常锁在单一运行时里：`llama.cpp` 的 CUDA 后端、MLX 的 Metal 后端、vLLM 的 paged cache 各有自己的 KV 布局、RoPE 顺序和量化块。应用一旦把模型和引擎绑定，换芯片或换引擎往往意味着重做预填充，甚至换模型格式。

NeuralSplice 的切入点是：不改引擎，在引擎之上加一层**推理合成器**。它声称能把草稿器、验证器、跨引擎 KV 迁移和路由策略组合成一条执行链，同时用 OpenAI 兼容端口 `:18092` 隐藏后面的差异。这个目标只有在协议、状态所有权和回退边界都说清楚时才成立，源码也因此比普通代理服务复杂得多。

本文核对提交 `1166535bf955b8fc0c6e6480ae6f8f485400ffde`；未在本地重跑 GPU 基准、TLC 或 Lean，因此性能数字只按项目自报看待，形式化部分只说明建模与不变量，不把“已通过”当作独立结论。DeepWiki 本次无法访问，未用于补细节。

## 深入分析

下面把系统拆成“谁决定、谁执行、谁持有状态、失败时谁接手”四个问题。先给出分层全景和组件表，再沿源码逐一核对控制面、原生数据面、推测执行、状态迁移与验证资产；关键机制会单独抽出，用图和最小实现说明其取舍。

## 系统全景

设一个开发者在 RTX 3090 上跑 4-bit 的 Qwen4-35B-A3B，会话前缀约 24 万 token，客户端是任意 OpenAI 兼容的编码工具。用户只配置一个地址：`http://127.0.0.1:18092/v1`。

系统要在这一个端口上给出与单引擎 greedy 解码逐 token 一致的结果，复用会话根前缀，在草稿不划算时退回普通解码，并在受管路径没有比原生服务更快时让出端口。这四件事分别落在准入、租约、推测执行和退出协议上。

```mermaid
flowchart TD
  accTitle: 系统分层与组件依赖
  subgraph Client[客户端]
    C([OpenAI 客户端]):::entry
  end
  subgraph Control[控制面]
    A[控制与准入]:::core
    V[(Parity 账本)]:::store
  end
  subgraph Data[原生数据面]
    D[受管门面]:::core
    M[(lsp1 共享内存)]:::store
  end
  subgraph Bridge[桥接协议]
    F[SF1 推测协议]:::async
    X[XKV 缓存桥]:::async
  end
  E[本地引擎]:::external
  C --> A
  C --> D
  A --> D
  A --> F
  A --> X
  A -.-> V
  D --> M --> E
  F --> E
  X --> E
```

控制面在启动时测量引擎和链路，生成计划，并决定哪些组合模式已经有资格运行。请求到达后，客户端要么进入路由门面，要么进入受管门面；门面再通过 `lsp1` 共享内存与工作进程交换张量和控制记录，或者把工作交给 SF1、XKV 这类跨进程协议。::warning[端口只有一个，回退时必须先排空]。

**源码事实**：`composer` 不导入其他车道，车道之间只能通过 JSON 或有版本的线格式通信。这使控制面能独立重启，每个协议也能单独做校验和准入测试；代价是边界必须序列化，热路径要自管进程、共享内存和超时。若合并控制面与数据面，worker 的 KV 和排空状态会随控制面一起重启，协议也无法独立升级。

### 组件职责表

| 子系统 | 核心组件 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 控制面 | 启动准入器、`splice up`、`splice-door` 监督进程 | 用户、服务管理器 | 硬件与候选测量 → `native`、`managed` 或 `door` | route 文件、准入记录 | `composer/src/hccomposer/cli.py` `_up_model`；`layer-splice/layersplice/splice_cli.py` `admit` |
| 控制面 | `Router`、`ParityLedger`、`_RootLease` | 路由门面、测试 | 请求特征与健康集 → `Decision`；租约与账本 | parity 账本、根租约、会话前缀缓存 | `composer/src/hccomposer/router.py`；`parity.py` |
| 原生数据面 | 受管门面 `door.zig` | 客户端、监督进程 | OpenAI 请求 → 流式 token；排空与切换 | 根摘要与代次、在途计数、排空标志 | `layer-splice/native/splice-core/src/door.zig` |
| 原生数据面 | 工作进程、`lsp1`、`runManagedPipeline` | 受管门面 | 锚点与 K → 已提交 token 与统计 | 序列 KV、草稿状态、策略反馈 | `layer-splice/native/splice-core/src/driver.zig`、`mailbox.zig`、`metacontroller.zig` |
| SF1 推测执行 | `VerifyServer`、`DraftClient`、`FrontDoor` | 路由门面、测试 | 提示词与草稿 → 判决与 token | 会话上下文、判决缓存、水位线 | `spec-fabric/src/specfabric/verify_server.py`、`front_door.py` |
| SF1 推测执行 | `DraftEngine`/`VerifyEngine` 适配器 | `VerifyServer`、`DraftClient` | 上下文与草稿 → argmax 或完整分布 | 各引擎的 KV、草稿缓存、检查点 | `spec-fabric/src/specfabric/adapters.py` |
| XKV 状态迁移 | `xkv.service`、`admit` | 路由器、预填充节点 | 证明与耗时 → 放行或 409；KV → 解码引擎 | 前缀快照、冷存储、准入记录 | `xkv-bridge/xkv/service.py`、`admit.py` |
| XKV 状态迁移 | `wire`、`transport`、`tensor` | `xkv.service`、预填充节点 | 规范张量 ↔ 帧；环形队列 → 层交付 | 前缀快照、按层拼装槽 | `xkv-bridge/xkv/wire.py`、`transport.py`、`tensor.py` |
| 验证面 | TLA+ 规范、Lean 证明 | 维护者、CI | 协议与不变量 → 反例或证明 | 无运行时状态 | `formal/SpecFabricRollback.tla`；`formal/lean/NeuralSplice/` |

```mermaid
flowchart TD
  accTitle: 状态由谁持有与跨边界凭据
  N0["路由 租约和账本"]
  N1["门面 根证据与排空标志"]
  N2["worker 序列 KV"]
  N3["SF1 上下文与判决缓存"]
  N4["XKV 拼装槽与前缀快照"]
  N5["跨边界"]
  N0 -->|"带摘要代次或指纹"| N5
  N1 -->|"带摘要代次或指纹"| N5
  N2 -->|"带摘要代次或指纹"| N5
  N3 -->|"带摘要代次或指纹"| N5
  N4 -->|"带摘要代次或指纹"| N5
```

表按“子系统 → 核心组件”展开，后文有对应小节。关键不在进程数，而在状态归属：路由持租约和账本，门面持根证据与排空标志，worker 持序列 KV，SF1 持上下文与判决缓存，XKV 持拼装槽与前缀快照。跨边界总带摘要、代次或指纹，因为组件无法自证对方的缓存仍有效。

### 车道隔离与边界检查

```mermaid
flowchart TD
  accTitle: 车道边界由线格式与静态检查共同维持
  A[路由与计划]:::core
  B[门面与工作进程]:::core
  C[SF1 协议]:::async
  D[XKV 协议]:::async
  G[[AST 边界检查]]:::warn
  W[/JSON 与二进制线格式/]:::entry
  A --> W
  B --> W
  C --> W
  D --> W
  G -.-> A
  G -.-> B
  G -.-> C
  G -.-> D
```

仓库把这种隔离写成了静态规则：每个顶层 `pyproject.toml` 是一个车道，车道的 Python 代码不能 import 另一个车道的包；动态 import 必须用字符串字面量，否则检查器拒绝。这与“靠代码评审保持模块化”不同，边界在每次合并时都会被执行。

```python
# 节选：tools/boundaries.py 的 violations
for lane in lanes(root):
    for path in python_files(lane):
        where = path.relative_to(root)
        for line, module in imports(ast.parse(path.read_bytes(), filename=str(path))):
            if module is None:
                found.append(Violation(where, line, UNREADABLE))
            elif (owner := owners.get(module.partition(".")[0], lane.name)) != lane.name:
                # 跨车道 import 直接记为违规，不靠评审提醒
                found.append(Violation(where, line, f"imports {module}, which belongs to lane {owner}"))
```

这条规则的代价是复用变麻烦：`xkv.admit` 的准入公式要在路由器里复用时，只能通过子进程或 HTTP 调用，不能直接 import。收益也同样直接：每个协议可以用自己的测试夹具验证，不会因为某个车道重构而悄悄改变另一个车道的状态假设。

### 设计与实践

| 层级 | 核心设计 | 必须保持的不变量 | 防住的故障 | 可迁移实践 |
| --- | --- | --- | --- | --- |
| 系统 | 控制面、数据面、桥接协议分层；车道之间只用带版本的线格式通信 | 任何跨边界状态都带身份、版本和校验；没有测量过的模式不放行 | 组件重启后误用旧状态、协议变更被静默兼容、单点故障扩散 | 适用条件：多后端且正确性优先于极限吞吐。代价：边界序列化和独立的准入测试。更简单的替代：同一进程内用接口加锁。最小契约：版本号、身份摘要、校验和、未知字段拒绝。边界测试：把旧版本帧或旧代次租约注入接收端，期望显式拒绝并重算，而不是静默复用。 |

## 核心组件逐一拆解

下面按控制面、原生数据面、推测执行面、状态迁移面和验证面拆开。每一节先看组件在系统里承担什么，再看一轮真实输入如何改变状态，最后落到可迁移的边界测试。以下代码均从核对过的源码节选，中文注释为讲解补充；标识符、字符串和协议字段保持原样。

### 控制面：把“谁服务”变成可检验的决策

控制面的输入是硬件探测、引擎成本曲线、链路测量、健康状态和历史准入记录；输出是 route/plan 文件与每个请求的 `Decision`。它不执行模型，所以可以独立重启，但不能凭内存里的旧租约替 worker 保证 KV 仍然有效。

```mermaid
classDiagram
  accTitle: 控制面模式、计划与租约的类型关系
  class Single {
    +engine: EngineCost
    +label() str
  }
  class SpecFabric {
    +draft: EngineCost
    +target: EngineCost
    +acceptance: float
  }
  class XKVBridge {
    +prefill: EngineCost
    +decode: EngineCost
    +shape: ModelShape
  }
  class Estimate {
    +label: str
    +ttft_s: float
    +total_s: float
  }
  class Plan {
    +chosen: Estimate
    +estimates: tuple
    +gated: tuple
  }
  class Router {
    +decide() Decision
    +drop_root() int
  }
  class ParityLedger {
    +active_fingerprints() set
  }
  class RootLease {
    +generation: int
    +refcount: int
    +expires_at: float
  }
  Plan o-- Estimate
  Router ..> Plan
  Router ..> ParityLedger
  Router o-- RootLease
  Router ..> Single
  Router ..> SpecFabric
  Router ..> XKVBridge
```

`Single`、`SpecFabric`、`XKVBridge` 是 Python 联合类型 `Mode` 的三个数据类，图中不画继承，只画依赖，避免把“联合”误读成类继承。`Plan` 组合多个 `Estimate`，`Router` 依赖 `ParityLedger` 的放行集合，并聚合会话的 `RootLease`。

**关键约束**：`choose` 先要求至少有一个 `Single` 作为等价参考，再在所有可运行模式中按目标函数选最小值；没有被 parity 账本放行的组合模式会被放进 `gated`，只能运行单引擎。这样，“更快”从不是一个独立于“同输出”的指标。

| 用法 | 触发条件 | 调用入口 | 输入到输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 启动准入 | `splice up MODEL` 发现候选 | `splice_cli.admit` | 原生与受管候选的样本 → `native`、`managed` 或 `door` | 没有原生基线时门面仍可服务，但决定不落盘，避免一次坏测量把它钉死 |
| 每请求选路 | 客户端请求 `auto` 或具体模型 | `Router.decide` | token 数、模型、健康集 → `Decision` | 没有可运行单引擎时返回 503，不把请求送进无参考的组合模式 |
| 会话根复用 | 请求带 `session` 与 `root_prefix` | `Router.complete` 的租约分支 | 根 token 与摘要 → 租约与 `root_epoch` | 在途换引擎或预算不足时无租约运行，绝不驱逐在途租约 |

```python
# 节选：layer-splice/layersplice/splice_cli.py 的 splice_wins
def splice_wins(native, candidate):
    if not isinstance(candidate, dict) or candidate["us_per_token"] >= native["us_per_token"]:
        return False

    # 单看中位数不够：留出集也必须更快，且两边的 token ID 必须逐位一致
    if (not native.get("ids") or native["ids"] != candidate.get("ids")
            or candidate["holdout_us"] >= native["holdout_us"]):
        return False

    def outputs(profile):
        return [(s["tokens"], s["text"]) for s in profile["samples"]]

    def total(profile):
        return sum(s["elapsed_us"] for s in profile["samples"])

    # 短样本集合也要同 token、同文本，再比较总耗时
    return outputs(native) == outputs(candidate) and total(candidate) < total(native)
```

这段判定把“更快”拆成三个可证伪条件：中位成本更低、留出集不更慢、输出逐位一致。它防住的是“只在短提示上快”或“文本相同但 token 边界不同”的偶然胜利。源码未说明为何默认选 `online`；调用点确认，无显式 drafter 时 `splice up` 会传 `online`。

#### 组件：启动准入器

**启动准入器**读取原生与受管候选的样本，输出 `native`、`managed` 或 `door`。没有单引擎基线时返回 `complete=false`，决定仍可用但不落盘；候选失败只记入 `failed`。

##### 设计与实践

| 设计 | 不变量 | 防住 | 可迁移实践 |
| --- | --- | --- | --- |
| 先测原生参考，再测受管臂，最后测门面 | 没有同 token 的参考就不写 replay 记录 | 一次坏测量把慢方案钉死 | 适用：启动时能在同机复现原生与至少一个受管候选。代价：多轮测量与临时进程，启动更慢。更简单替代：固定选原生，受管手工开启。最小契约：参考 token、留出集、失败列表、`complete`。测试：候选 token 差一位，期望不写 replay；无原生时 `complete=false` 且 `choice=door`。 |

#### 组件：路由器与根租约

**路由器**把 token 数、模型标签和健康集映射成 `Decision`。它用 parity 账本的放行指纹决定组合模式是否可选，并给每个 `(session, root_digest)` 维护带代次的租约；在途请求持有的租约不会被驱逐。

##### 设计与实践

| 设计 | 不变量 | 防住 | 可迁移实践 |
| --- | --- | --- | --- |
| 参考模式始终保留；组合模式需放行；租约带代次 | 至少一个 `Single`；旧代次不能命中；在途租约不驱逐 | 组合模式抢端口；控制面重启后误认旧缓存 | 适用：多引擎或长前缀跨请求复用。代价：控制面与数据面各存一份指纹和代次，必须同步失效。更简单替代：单进程 LRU 缓存。最小契约：根摘要、长度、代次、owner、refcount、期限。测试：旧代次晚到必须重填；在途换引擎不驱逐租约。 |

#### 设计与实践

| 层级 | 核心设计 | 必须保持的不变量 | 防住的故障 | 可迁移实践 |
| --- | --- | --- | --- | --- |
| 组件 | 用“参考模式 + 多候选估算”生成 `Plan`，未获指纹的组合模式只能作为门禁外候选 | 至少一个单引擎模式可运行；每个组合模式都绑定参考指纹 | 组合模式抢走端口后才发现输出不等价 | 适用条件：同一请求有多种后端或多种拆分。代价：多测一轮和保存证明。更简单替代：手工指定模式并接受风险。最小契约：参考模式、指纹、留出集、拒绝原因。测试：构造一个更快的候选但让它的 token 与参考差一位，期望判定为否。 |
| 子系统 | 控制面只读测量与账本，不直接改 worker KV | 控制面重启后，旧 generation 不能重新生效 | 路由崩溃恢复后误认旧缓存 | 适用条件：控制面与数据面分进程。代价：每次请求要传递租约或指纹。更简单替代：单进程共享对象。最小契约：摘要、代次、owner、过期时间。测试：重启控制面后提交旧代次请求，期望重新预填充。 |

### 原生数据面：门面、工作进程与 Reflex

受管门面是持有解码循环的 HTTP 入口。它负责 HTTP、租约、排空和流式输出；工作进程负责模型前向、KV 与计数；`lsp1` 负责两者之间不经过 HTTP 的张量记录。原生服务在直接模式下也会占端口，但不经过这层门面。

```mermaid
flowchart TD
  accTitle: 受管臂一轮草拟验证提交
  A([用户请求]):::entry --> B[预填充提示词]:::core
  B --> C[Reflex 选择 K]:::core
  C --> D[[工作进程草拟并验证]]:::async
  D --> E{接受长度}:::warn
  E -->|部分| F[提交匹配前缀]:::ok
  E -->|全拒| G[提交目标词]:::ok
  F --> H([流式输出]):::entry
  G --> H
```

以 Strata 受管臂或显式 `--draft-spec` 为例，门面下发锚点 token 与 K，worker 在进程内草拟、验证并提交，返回已提交 token 与计数；门面随后用 COMMIT 记录裁掉草稿多出的行。只有 K=0 的普通步没有草稿部分。

**关键交互**：门面不读 logits，也不重发上下文，只用 worker 返回的 `offered`、`accepted` 与耗时更新策略。这省掉一次跨进程验证往返，但 worker 必须对已提交前缀和可裁剪 KV 负全责。

```zig
// 节选：layer-splice/native/splice-core/src/driver.zig 的 runManagedPipeline
reflex.beginRequest();
const fixed_k = os.getEnvEq("LS_MANAGED_REFLEX", "0");
while (!stats.stopped and tokens.items.len < n_decode) {
    if (deadlineHit(&hooks)) {
        if (!end_last) return error.Deadline;
        stats.stopped_early = true;
        break;
    }
    try checkCancel(&hooks);
    const rem = n_decode - tokens.items.len;
    const ceiling = @min(n_draft, rem - 1);
    // LS_MANAGED_REFLEX=0 时固定请求上限宽度；否则让 Reflex 决定本轮 K
    const k = if (stats.spec_disabled) 0 else if (fixed_k) ceiling else reflex.pick(ceiling);
    try feed(drv_in, &.{ tokens.items[tokens.items.len - 1], @intCast(k) }, hooks.pieceFlag() | mailbox.lsp1.LSP1_MANAGED, false);
    const got = try consumeManaged(alloc, &scratch, stage_out, k, &hooks);
    reflex.observe(got.stats);
    recordManaged(&stats, got.stats);
    // 提交后立刻把 KV 裁到已提交前缀，下一轮才能安全复用
    try trimKv(drv_in, try emitBatch(alloc, &hooks, &stats, &tokens, n_decode, got.step, got.step.toks.len, got.stats.offered));
}
```

```mermaid
flowchart TD
  accTitle: 观察裁剪与裁剪失败处理
  N0["reflex.observe"]
  N1["策略状态"]
  N2["trimKv"]
  N3["worker KV"]
  N4["已提交前缀"]
  N5["try"]
  N6["结束本次请求"]
  N7["下一请求"]
  N0 -->|"只改策略状态"| N1
  N4 -->|"确定裁剪目标"| N2
  N2 -->|"裁剪 worker KV"| N3
  N2 -->|"裁剪失败"| N5
  N5 -->|"上抛并结束请求"| N6
  N3 -->|"需显式重置防串 KV"| N7
```

关键在顺序：**先观察，再裁剪，再进入下一轮**。`reflex.observe` 只改策略状态，`trimKv` 把 worker 的 KV 裁回已提交前缀；裁剪失败会由 `try` 上抛并结束本次请求，不会带着多出的草稿行继续。worker 常驻还意味着请求之间必须显式重置，否则 KV 会串到下一请求。

| 策略路径 | 何时走 | 反馈量 | 停车与恢复 |
| --- | --- | --- | --- |
| `ManagedReflex` | 门面走 `.managed`，例如 Strata 受管路径或显式 drafter | 普通步耗时 EMA、草稿轮成本折算成普通步的亏损、累计债务 | 债务超过 5 个普通步后冷却 4 轮，随后翻倍到 32 轮；新请求把冷却压回 4 轮再探测 |
| `AdaptiveK` | `--metacontroller adaptive` | 每个深度 0 到 12 的实测毫秒成本、接受率、置信上界 | 只有上界费率超过普通步 6% 才切换；停车后按 16 到 128 轮指数退避探测 |
| `OnlineBandit` | 默认 `--metacontroller online` | 16 个动作臂的折扣 tok/s 奖励，动作包含 K、草稿来源与路由 | 数值异常、循环或 KV 压力先硬钳到普通步，再由 UCB 半径决定探索 |
| `fixed_k` | `--draft-spec` 且 `LS_MANAGED_REFLEX=0` | 无，仅执行上限宽度 | 不自动停车 |

这三种 Reflex 的差异不是“谁更智能”，而是反馈量的粒度：`ManagedReflex` 只看相对成本债，`AdaptiveK` 先给每个深度定价，`OnlineBandit` 直接在动作空间上做折扣 UCB。源码把选择权留给启动参数，而不是把三者合成一个不可解释的总分。

#### 组件：工作进程与 Reflex

**工作进程**持有序列 KV，执行草拟、验证、提交与裁剪；反馈是 `ManagedStats` 中的 offered、accepted、draft/verify/commit 耗时。**Reflex**只改策略状态，不直接写 KV；门面按它的选择下发 K，慢于基线时走排空路径。

##### 设计与实践

| 设计 | 不变量 | 防住 | 可迁移实践 |
| --- | --- | --- | --- |
| 提交在 worker 内完成，策略在门面或 worker 内独立更新 | 提交 token 是目标 argmax；裁剪后 KV 等于提交前缀；请求间必须重置或续租 | 草稿错误进入输出；验证行残留；跨请求污染 | 适用：草稿器与目标共享进程或共享已验证 KV。代价：worker 必须实现裁剪、取消和统计协议。更简单替代：固定 K，每轮从干净前缀开始。最小契约：提交前缀、裁剪、取消、空接受分支。测试：全拒后下一轮 KV 长度等于提交前缀。 |

#### 组件：受管门面

```mermaid
flowchart TD
  accTitle: 请求处理与慢时退出流程
  N0["请求"]
  N1["受管门面"]
  N2["worker"]
  N3["写流"]
  N4["是否慢于原生基线"]
  N5["在途请求"]
  N6["退出 75"]
  N0 -->|"HTTP :18092"| N1
  N1 -->|"交给 worker"| N2
  N1 -->|"按轮写流"| N3
  N1 -->|"核对原生基线"| N4
  N4 -->|"慢时"| N5
  N5 -->|"排空后以 75 退出"| N6
```

**受管门面**是持有 `:18092` 和解码循环的 HTTP 入口。它把请求交给 worker、按轮写流、核对是否慢于原生基线；慢时先排空在途请求，再以 75 退出。它不读 logits，也不改 worker 的 KV。

##### 设计与实践

| 设计 | 不变量 | 防住 | 可迁移实践 |
| --- | --- | --- | --- |
| 端口、根租约、排空和流式输出归门面 | 在途请求不切断；根摘要、长度、代次、owner 全匹配才复用 | 切换丢请求；跨请求 KV 污染 | 适用：热切换的代价高于多服务一个请求。代价：切换有尾延迟，不完整请求头最多等五秒。更简单替代：停机窗口内切换。最小契约：排空标志、在途计数、到达计数、退出码 75。测试：排空中发第二个请求，第一个完成、第二个由新服务接手。 |

慢于基线时，门面不直接杀 worker，而是进入排空：已有请求继续完成，新请求头最多等五秒，随后以退出码 75 交给监督进程。::warning[退出前不能切断在途请求]。下面的状态图只描述退出路径，不描述正常解码循环。

```mermaid
stateDiagram-v2
  accTitle: 门面何时进入排空并退出
  [*] --> 服务中
  服务中 --> 排空中: 慢于基线
  排空中 --> 排空中: 仍有在途
  排空中 --> 退出: 在途归零
  退出 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 服务中 | 门面持有端口且未标记排空 | 正常接受请求；请求结束后核对是否慢于原生基线 | 继续服务；必要时设置 `draining` |
| 排空中 | 已完成请求慢于基线 | 不再开始新请求；在途响应完成后再退出；未发完请求头的连接最多再等五秒 | 等待 `in_flight` 归零；不要强行切断 |
| 退出 | 在途归零且端口队列为空 | 以退出码 75 结束；监督进程据此启动原生引擎接管端口 | 释放监听套接字；不要复用旧 worker 状态 |

```zig
// 节选：layer-splice/native/splice-core/src/component_profiler.zig 的 slowerThanNative
// probe_tokens = 16；floor_prompt_max = 512，提示词权重超过它就不参与判断
pub fn slowerThanNative(native_us_per_token: u64, elapsed_us: u64, n_prompt: usize, tokens: usize) bool {
    // 提示词比答案还重时，把等待读 prompt 的时间算进生成耗时会误判
    if (native_us_per_token == 0 or tokens < probe_tokens or n_prompt > @min(tokens, floor_prompt_max)) return false;
    return elapsed_us >= @as(u128, native_us_per_token) * tokens;
}
```

`floor_prompt_max` 为 512，`probe_tokens` 为 16。24 万 token 提示词会让“整请求耗时除以生成 token 数”显得极慢，源码用 `n_prompt <= min(tokens, 512)` 跳过提示词主导的请求，避免把预填充误判成解码退化。

#### 设计与实践

| 层级 | 核心设计 | 必须保持的不变量 | 防住的故障 | 可迁移实践 |
| --- | --- | --- | --- | --- |
| 组件 | 将“草拟、验证、提交”压进一个 worker 记录，门面只做策略和流式边界 | 每轮提交的 token 必须是目标 argmax；KV 必须等于已提交前缀 | 草稿错误进入输出；验证行残留进下一轮 | 适用条件：草稿器与目标能共享进程或共享已验证的 KV。代价：worker 必须实现裁剪与统计协议。更简单替代：固定 K 且每轮从干净前缀开始。最小契约：提交前缀、可裁剪性、取消、空接受分支。测试：让草稿全拒，期望只提交目标词且下一轮 KV 长度等于已提交前缀。 |
| 子系统 | 门面管生命周期与端口，worker 管模型状态，`lsp1` 只管记录 | 请求之间必须重置或续租；排空时在途请求不可被切断 | 跨请求 KV 污染；退出时丢掉正在生成的响应 | 适用条件：一个模型进程要服务多个请求。代价：每次请求多一次根摘要或 reset。更简单替代：一请求一进程。最小契约：根摘要、代次、重置记录、排空计数。测试：发两个上下文完全不同的请求，期望第二个不出现第一个的续写。 |

### 推测执行面：SF1 的协议与回退

`spec-fabric` 处理的是两个引擎之间的锁定步进：草稿端提交一份带分布的候选，验证端用自己的模型给出判决，双方只按判决推进上下文。它不负责加载模型，也不决定路由；它定义的是线格式、判决语义和会话内的去重规则。

```mermaid
classDiagram
  accTitle: SF1 的引擎接口与判决类型
  class DraftEngine {
    <<interface>>
    +propose() DraftStep
  }
  class VerifyEngine {
    <<interface>>
    +verify() tuple
  }
  class DraftClient {
    +run() list
  }
  class VerifyServer {
    +handle_client() void
  }
  class DraftStep {
    +step_id: int
    +tokens: tuple
    +vocab: VocabFingerprint
  }
  class VerifyVerdict {
    +n_accept: int
    +bonus_token: int
    +resample_token: int
  }
  class VocabFingerprint {
    +vocab_size: int
    +fingerprint: int
  }
  DraftClient --> DraftEngine
  DraftClient ..> DraftStep
  DraftClient ..> VerifyVerdict
  VerifyServer --> VerifyEngine
  VerifyServer ..> DraftStep
  VerifyServer ..> VerifyVerdict
  DraftStep ..> VocabFingerprint
  VerifyVerdict ..> VocabFingerprint
```

`DraftEngine` 与 `VerifyEngine` 是普通协议；真正决定行为的，是 `DraftStep` 里提交的**草稿分布**和 `VerifyVerdict` 里的 `n_accept`。`DraftStep` 要求至少一个 token、`selected_logprobs` 与 `topk` 分别和 token 对齐；`VerifyVerdict` 用 `NO_TOKEN` 区分“没有重采样”和“没有 bonus”。

```python
# 节选：spec-fabric/src/specfabric/sampling.py 的 verify_greedy
n_accept = 0
for drafted, target in zip(draft_tokens, target_argmax):
    if drafted != target:
        break
    n_accept += 1
topk = tuple(tuple(t) for t in position_topk) if position_topk is not None else None
if n_accept == len(draft_tokens):
    # 全部接受时，目标模型的下一个贪心 token 是免费的 bonus
    return VerifyVerdict(
        step_id=step_id, vocab=vocab, n_accept=n_accept,
        bonus_token=target_argmax[n_accept], position_topk=topk,
    )
# 首个分歧由目标 argmax 取代；不再额外发 bonus
return VerifyVerdict(
    step_id=step_id, vocab=vocab, n_accept=n_accept,
    bonus_token=target_argmax[n_accept], resample_token=NO_TOKEN, position_topk=topk,
)
```

| 模式 | `DraftStep` 必须携带 | 验证引擎必须提供 | 判决语义 |
| --- | --- | --- | --- |
| `greedy` | 仅 token 序列；分布视为 delta | 每个位置的 argmax，长度至少为草稿长度加一 | 接受共同前缀；首个分歧由目标 argmax 取代，全部接受时追加一个 bonus |
| `sampled` | 归一化的 top-k 分布及选中 token 的对数概率 | 每个位置的完整目标分布 | 用目标的 `p` 与草稿的 `q` 做接受或拒绝；拒绝时从 `norm(max(p-q,0))` 重采样，不发 bonus |

`greedy` 是默认且不需要完整分布的模式；`sampled` 只有验证引擎能给出完整分布时才成立，否则 `make_verdict` 直接报协议错误。这个区分很重要：很多实现把“草稿 token 与目标 argmax 相同”误当成采样模式也能无损，源码明确要求分布参与判定。

#### 回退由适配器完成

```mermaid
flowchart TD
  accTitle: 验证后的三种 KV 回退路径
  A([验证完成]):::entry --> B{可局部裁剪}:::core
  B -->|是| C[裁剪到提交前缀]:::ok
  B -->|否| D{提交边界有快照}:::warn
  D -->|是| E[恢复快照]:::ok
  D -->|否| F[[清空并重放前缀]]:::danger
  F --> G[重建后继续解码]:::ok
```

协议只承诺“判决应让上下文前进多少”，不承诺引擎能撤销多少 KV。适配器要自己判断底层缓存是否可裁剪：可裁剪就 `trim(n)`；不可裁剪但有提交边界快照就恢复快照；两者都没有时才清空重放。MLX 的旋转窗口或循环状态、llama.cpp 的 iSWA 变体都会落入后两类。

```python
# 节选：spec-fabric/src/specfabric/adapters.py 的 MlxLocalDraft._rewind
def _rewind(self, target: int, keep: int) -> None:
    n = len(self._fed) - target
    if n <= 0:
        return
    if all(getattr(cache, "is_trimmable", lambda: True)() for cache in self._cache):
        for cache in self._cache:
            cache.trim(n)
        del self._fed[target:]
    elif self._ckpt is not None and self._ckpt_len <= keep:
        # 快照覆盖的范围必须仍在已提交前缀内，否则恢复出来的是旧分支
        self._cache = copy.deepcopy(self._ckpt)
        del self._fed[self._ckpt_len :]
    else:
        self._reset_cache()
```

`LlamaCppPyVerifyGreedy` 用了另一种等价策略：草稿行写入 scratch 序列 0，已提交前缀在序列 1 保存一份影子拷贝；下一轮若检测到缓存被改过，就恢复这个影子而不是逐行删。两条实现都在表达同一个不变量：==验证器可以多看草稿，但不能让未提交的行留在已提交前缀里==。

#### 组件：VerifyServer 与判决缓存

**VerifyServer**每会话持有上下文、判决缓存和已应用水位线。它校验草稿端与验证端的词表指纹；同一 `step_id` 若原帧相同则重放判决，若落在水位线以下又不在缓存中则拒绝会话。

##### 设计与实践

| 设计 | 不变量 | 防住 | 可迁移实践 |
| --- | --- | --- | --- |
| 一个 `step_id` 至多应用一次；缓存有上限 | 同 id 必须同帧；水位线外旧请求不能重新执行 | 重传导致重复提交；迟到判决污染上下文 | 适用：跨进程或跨主机、重传可能的锁定步进。代价：每会话最多 4096 条缓存与水位线，长会话可能重建。更简单替代：每步独立请求，由调用方管理幂等键。最小契约：`step_id`、原帧绑定、水位线、过期拒绝。测试：同帧重发不再调验证引擎；缓存满后旧 id 报错。 |

#### 组件：DraftClient 与引擎适配器

**DraftClient**驱动草稿端推进上下文，只接受与当前 `step_id` 匹配的判决，并跳过更早的迟到判决。适配器实现 `DraftEngine`/`VerifyEngine`，把判决落成具体引擎的裁剪、快照恢复或清空重放。

##### 设计与实践

| 设计 | 不变量 | 防住 | 可迁移实践 |
| --- | --- | --- | --- |
| 客户端只用当前 step 的判决；回退是适配器职责 | 未提交的草稿行不能留在 KV；上下文只追加判决 token | 旧判决被应用；缓存与文本分叉 | 适用：验证端能给出 argmax 或完整分布，草稿端有可回退缓存。代价：每个引擎一套适配器与检查点。更简单替代：每轮清空缓存重算，牺牲速度。最小契约：裁剪、快照、清空三条路径与预算内重放。测试：首个 token 就分歧，恢复后上下文仍与文本一致。 |

#### 组件：FrontDoor

**FrontDoor** 是 spec-fabric 的 OpenAI 兼容入口。它按模型标签决定本地跑 SF1 还是转发给 composer 路由，并负责 tokenize、增量回传与 stop 缓冲；它不持有验证引擎的 KV。若 200 后流中再报错，它补错误帧和 `[DONE]`，不让客户端停在半截 SSE。

##### 设计与实践

| 设计 | 不变量 | 防住 | 可迁移实践 |
| --- | --- | --- | --- |
| 门面只编排，不在跨会话间共享引擎 KV；stop 跨批缓冲 | 流式与缓冲响应文本一致；200 之后仍发送终态帧 | stop 前缀泄漏；客户端读到半截流 | 适用：需要 OpenAI 兼容流式入口但不希望协议渗入业务。代价：stop 缓冲与错误帧处理，流中失败仍可能已发部分文本。更简单替代：直接提供库 API，由调用方处理 SSE。最小契约：stop 缓冲、错误帧、`[DONE]`、tokenize 一致。测试：上游首批后抛错，客户端收到错误帧且以 `[DONE]` 结束。 |

#### 设计与实践

| 层级 | 核心设计 | 必须保持的不变量 | 防住的故障 | 可迁移实践 |
| --- | --- | --- | --- | --- |
| 组件 | 判决只描述接受前缀和 bonus，KV 回退交给适配器 | `n_accept <= len(draft)`；提交的 token 都来自目标模型 | 草稿错误改变输出；引擎缓存与文本上下文分叉 | 适用条件：验证引擎的缓存支持裁剪或快照。代价：每个引擎一个适配器。更简单替代：每轮清空缓存从头算，但失去速度。最小契约：可裁剪、可快照、可清空三条路径，以及预算内的重放。测试：在不可局部裁剪的缓存上验证首个 token 就分歧，期望恢复后上下文仍与文本一致。 |
| 子系统 | 草稿端与验证端锁定步进，判决缓存保证重传幂等 | 同一 `step_id` 只能应用一次；缓存外旧 id 不能静默重放 | 网络重传导致重复提交；乱序判决污染上下文 | 适用条件：跨进程或跨主机推测。代价：会话内缓存和水位状态。更简单替代：每个 step 独立请求并幂等键由调用方管理。最小契约：`step_id`、原帧绑定、判决缓存上限、过期拒绝。测试：把同一个 step 帧发两次，期望第二次返回字节相同的判决且不再次调用验证引擎。 |

### 状态迁移面：XKV 的规范张量与分层流水

`xkv-bridge` 负责一件容易被低估的事：把某个引擎里的 KV 与循环状态，变成另一个引擎能直接装载的状态。它既不是通用 RPC，也不是简单文件复制；难点在布局、旋转、量化块和逐层到达的顺序。

```mermaid
classDiagram
  accTitle: XKV 的状态类型与读写关系
  class EncodedTensor {
    +encoding: str
    +shape: tuple
    +dim_order: str
    +hadamard: int
    +decode() ndarray
  }
  class TensorFormat {
    +encoding: str
    +dim_order: str
    +hadamard: int
    +group_size: int
  }
  class Descriptor {
    +model_id: str
    +n_layer: int
    +n_tokens: int
    +kv_layers: list
  }
  class Writer {
    +layer() void
    +state() void
    +end() void
  }
  class Reader {
    +push() int
    +record_chunk() int
    +finish() Sequence
  }
  class Sequence {
    +desc: Descriptor
    +tokens: ndarray
    +k: list
    +v: list
    +states: dict
  }
  class _Prefix {
    +layout: tuple
    +tokens: bytes
    +layers: list
    +desc: Descriptor
  }
  Writer --> Descriptor
  Writer ..> EncodedTensor
  Reader --> Descriptor
  Reader ..> Sequence
  Reader ..> _Prefix
  Sequence o-- EncodedTensor
  Descriptor ..> TensorFormat
```

**规范张量**的形状是 `[H_kv, T, D]`：KV 头在 checkpoint 顺序，token 在位置顺序，头维在最后。K 是 post-RoPE 的值；接收端要自己用相同的 RoPE 旋转后续 token，所以两边必须声明相同的 `rope_style` 与 `rope_theta`。头维顺序可以来自 HF 或 llama.cpp 的 permuted 顺序；量化缓存还带 Hadamard 旋转，格式不强行重排块，而是把顺序和旋转写进描述符。

```python
# 节选：xkv-bridge/xkv/tensor.py 的 q8_0_to_mlx_affine
def q8_0_to_mlx_affine(t: EncodedTensor, scale_dtype: str = "f32") -> EncodedTensor:
    assert t.encoding == Q8_0
    # 块跨越了置换或旋转后的值，不能原样搬；调用方必须解码后重编码
    if t.dim_order != rope.HF or t.hadamard:
        raise ValueError("Q8_0 blocks are permuted or Hadamard-rotated; decode and requantize instead")
    wq, s, b = codecs.q8_0_to_mlx_affine8(t.data["d"], t.data["qs"], scale_dtype)
    return EncodedTensor(
        MLX_AFFINE, t.shape, rope.HF, 0,
        {"wq": wq, "scales": s, "biases": b},
        {"group_size": codecs.QK8_0, "bits": 8, "scale_dtype": scale_dtype},
    )
```

这段函数**明确拒绝**不能无损的路径：块被置换或旋转后，不能假装靠重排解决，调用方必须解码再重编码。`prefix_digest` 同样哈希实际线表示，而不是 prompt 字符串，所以同文本不同量化不会命中。

#### 发送侧的分层流水

```mermaid
flowchart TD
  accTitle: XKV 发送侧的三个有界流水级
  A([层迭代器]):::entry --> B[(待帧化层队列)]:::store
  B --> C[[帧化与 CRC 池]]:::async
  C --> D[(已帧化环)]:::store
  D --> E[[分批暂存]]:::async
  E --> F[(待发送批次环)]:::store
  F --> G[[socket 发送]]:::external
  G --> H[[接收侧边收边校]]:::core
```

发送侧让预填充、帧化、CRC 和 socket 写入并行：生产者只产出下一层；帧化线程切帧并发给 CRC 池；暂存线程把已完成帧拼成连续批次；发送线程一次 `sendmsg` 写一个批次。固定容量的帧化环、暂存批次环和 `depth` 信号量限制了流水线占用的内存，也把背压传回生产者。

**背压自适应**：一次发送如果被内核拆成多次，说明发送缓冲被填满，暂存批次容量减半直到 64 KiB 下限；一次干净发送则翻倍回到 1 MiB 上限。这样批次大小跟随链路实际吞吐，而不是固定一个在大文件上表现很好的常量。

```python
# 节选：xkv-bridge/xkv/transport.py 的 _StagedPacker 与 _adapt
def _adapt(cap: int, calls: int) -> int:
    # 内核拆包说明写端拥塞，减小批次；一次写完说明还能吃更多
    return min(STAGE_BYTES, cap * 2) if calls == 1 else max(STAGE_FLOOR_BYTES, cap // 2)

class _StagedPacker:
    def __init__(self, cap: list[int], frames: int | None = None):
        # cap 与发送线程共享；frames 在调用时读取常量，方便运行中调参
        self.cap = cap
        self.frames = STAGE_FRAMES if frames is None else frames
        self.batch, self.bytes, self.n = [], 0, 0

    def add(self, parts) -> bytes | None:
        n = sum(memoryview(p).nbytes for p in parts)
        out = None
        if self.n and (self.n >= self.frames or self.bytes + n > self.cap[0]):
            out = b"".join(self.batch)
            self.batch, self.bytes, self.n = [], 0, 0
        self.batch += parts
        self.bytes += n
        self.n += 1
        return out
```

生产者抛错时，发送线程不会写 `END`，接收端因此只能看到截断流并报错；发送失败时，生产者停止拉层，错误由等待的线程重新抛出。接收端则反向做：描述符先到，解码服务可以先知道首 token；每层的 K/V 都瓦片化覆盖 `[0, n_tokens)` 且 CRC 通过后，才回调 `on_layer`。

| 帧 | 载荷 | 接收端检查 |
| --- | --- | --- |
| `DESCRIPTOR` | 排序键后的 JSON，含布局、层数、token 数、格式、首 token | 只能出现一次；版本、形状、格式必须自洽 |
| `TOKENS` | `u32` token ID 序列 | 数量必须等于描述符的 `n_tokens` |
| `CHUNK` | 16 字节 chunk 头加按层、按 token 区间的张量字节 | 层号、K/V 类型、区间必须无缺口无重叠；CRC 校验通过后才能交付 |
| `STATE` | 8 字节状态头加循环状态浮点数组 | 只允许出现在 `state_layers`，kind 与形状必须匹配，且每种状态都要出现 |
| `END` | 空载荷 | 之前的所有层与状态必须完整；完整流通过后才发布前缀快照 |

#### 组件：xkv.service 与准入

**xkv.service** 单线程服务一个解码引擎。远端分支先确认预填充端在允许列表、证明通过且实时暴露成本严格小于两端单机；拒绝返回 409，路由层回退单引擎。通过后它流式装载 KV，完整结束才发布前缀。

##### 设计与实践

| 设计 | 不变量 | 防住 | 可迁移实践 |
| --- | --- | --- | --- |
| 准入先于预填充；一个服务实例一次一个请求 | 同权重内容哈希、同布局与完整状态；暴露时间严格小于 `min(ta,tb)` | 把慢分相当成加速；权重精度不匹配时静默乱码 | 适用：同权重同 tokenizer 的跨引擎分相，且只有单租户低并发。代价：一次一个请求，准入拒绝率高。更简单替代：单机预填充后本地解码。最小契约：allowlist、证明、实时耗时、完整 `END`、前缀发布。测试：暴露时间只赢一端返回 409；末层断开不发布前缀。 |

#### 组件：wire、transport 与规范张量

**wire**把一条序列拆成描述符、token、按层 chunk、循环状态与 END；**transport**用帧化、CRC、暂存和发送四级流水搬运它。`EncodedTensor` 保留源编码、头维顺序、Hadamard 旋转，翻译只在已知精确时通过。

##### 设计与实践

| 设计 | 不变量 | 防住 | 可迁移实践 |
| --- | --- | --- | --- |
| 描述符声明全部布局；张量区间精确覆盖；CRC 过关才交付 | 每层 `[0,n_tokens)` 无缺口无重叠；END 前不得发布前缀 | 损坏层或漏层被当成完整流；无限缓冲 | 适用：预填充与传输能重叠，且链路吞吐有波动。代价：多线程、CRC、描述符与每引擎翻译器。更简单替代：整份 KV 落盘再传，或统一引擎。最小契约：形状、顺序、旋转、量化、RoPE、层映射、CRC、`END`。测试：层区间错一个 token 拒绝；断流不发布前缀。 |

#### 设计与实践

| 层级 | 核心设计 | 必须保持的不变量 | 防住的故障 | 可迁移实践 |
| --- | --- | --- | --- | --- |
| 组件 | 规范张量保留“源顺序 + 源旋转 + 编码”，翻译在边界完成 | K 是 post-RoPE；`(layer,tensor)` 的区间精确铺满 `[0,n_tokens)`；状态形状与层集合完整 | 把不同布局的块直接解释成数值；漏层或重复层被当成完整流 | 适用条件：两个引擎共享权重与 tokenizer，但 KV 布局不同。代价：描述符和每个引擎的翻译器。更简单替代：只支持同引擎复制。最小契约：形状、顺序、旋转、量化、RoPE、层映射与完整覆盖检查。测试：把一层的 token 区间错开一个 token，期望在装载前拒绝，而不是生成乱码。 |
| 子系统 | 预填充、帧化、CRC、暂存和发送分层并行，环形队列限界 | 接收端只在 CRC 通过后交付层；完整 END 后才提交前缀 | 边收边算导致损坏层进入解码；无限缓冲打爆内存 | 适用条件：预填充与传输可以重叠，且链路吞吐有波动。代价：多线程与流水线延迟。更简单替代：整份 KV 落盘后再传。最小契约：帧序号、批内顺序、CRC 校验点、截断错误。测试：在最后一个层帧前断开连接，期望接收端不发布前缀且不返回成功。 |

### 验证面：把不变量写成模型

NeuralSplice 的验证资产分两类：TLA+ 模型检查跨主机的草稿、验证、重传与回滚；Lean 证明覆盖 seqlock、回滚边界、分块与 XKV 对齐等局部引理。它们不证明性能，也不证明某个 GPU 内核在真实驱动上永远一致；它们证明的是协议和状态机在给定抽象下不退化为错误提交。

```mermaid
flowchart TD
  accTitle: 形式化模型覆盖的三类故障
  A([TLA+ 规范]):::entry --> B[注入回滚缺陷]:::warn
  A --> C[注入去重缺陷]:::warn
  A --> D[注入旧判决缺陷]:::warn
  B --> E{不变式成立}:::core
  C --> E
  D --> E
  E -->|成立| F[模型检查通过]:::ok
  E -->|不成立| G[反例定位]:::danger
```

`formal/SpecFabricRollback.tla` 把 `RollbackBug`、`DedupBug`、`StaleVerdictBug` 作为可切换的故障开关，检查 `VerifyLossless`、`VerifyCacheCommitted`、`DraftCacheCommitted`、`QuietAgreement` 等不变式。配置只检查小模型（两个词表符号、序列长度 4、深度 3），但故障开关的意义在于：如果模型里某个保护被拿掉，检查器应当找到违反不变式的执行。

```tla
\* 节选：formal/SpecFabricRollback.tla 的 Verify
LET step == Head(c2s) IN
IF step.id = last.id /\ ~DedupBug
THEN /\ s2c' = Append(s2c, last)
     /\ UNCHANGED <<vctx, vkv, last>>
ELSE LET base == CatchUp(vkv, vctx) IN
     \E t \in Scores(base, step.tokens) :
        LET n == Accepted(step.tokens, t)
            kept == Len(vctx) + n + (IF RollbackBug /\ n < Len(step.tokens) THEN 1 ELSE 0)
        IN /\ vkv' = SubSeq(base \o step.tokens, 1, kept)
           /\ vctx' = vctx \o SubSeq(step.tokens, 1, n) \o <<t[n + 1]>>
```

`Verify` 在 `step.id` 等于上一条判决且未开 `DedupBug` 时重放旧判决；否则才计算 `Scores` 并推进 `vctx`。`RollbackBug` 打开时，`kept` 在分歧处多留一个草稿 token，`VerifyCacheCommitted` 预期被破坏。

| 资产 | 约束对象 | 关键内容 | 本次核对 |
| --- | --- | --- | --- |
| `formal/SpecFabricRollback.tla` | 跨主机 SF1 步进 | 回滚、去重、旧判决三类故障开关与六个不变式 | 只读模型与配置，未重跑 TLC |
| `formal/lean/NeuralSplice/Proofs/Seqlock/` | `lsp1` 门面与 Tier 2 的 seqlock 读数 | `no_tear`、`read_linearizes`、`stable_interval` 等 | 只读定理，未重跑 Lean |
| `formal/lean/NeuralSplice/Proofs/XkvAlign/` | XKV 块对齐与量化边界 | 错位块拒绝、仿射对齐、区域不重叠 | 只读定理，未重跑 Lean |
| `composer/src/hccomposer/parity.py` | 路由准入账本 | 以指纹和记录集合决定组合模式是否 active | 读源码与测试 |

#### 组件：TLA+ 与 Lean 模型

**验证资产**把回滚、去重和旧判决三类故障写成可切换的模型，并用 Lean 证明 seqlock、分块与 XKV 对齐引理。它们约束协议和状态机，不证明硬件精度；本次只读定理与模型配置，未重跑检查器。

##### 设计与实践

| 设计 | 不变量 | 防住 | 可迁移实践 |
| --- | --- | --- | --- |
| 故障可注入；不变量可检查；证明按小规模配置 | 去掉任一保护都应产生反例；模型结论不替代实时指纹 | 只有口头保证、坏分支永远测不到 | 适用：协议有明确状态机且错误代价高。代价：建模、维护与抽象边界说明。更简单替代：针对每个故障写定向测试与故障注入。最小契约：状态变量、故障开关、不变式、小配置、负例。测试：打开 `RollbackBug` 期望 `VerifyCacheCommitted` 反例；指纹不匹配仍只走单引擎。 |

#### 设计与实践

| 层级 | 核心设计 | 必须保持的不变量 | 防住的故障 | 可迁移实践 |
| --- | --- | --- | --- | --- |
| 组件 | 把故障开关写进模型，用反例而不是口头保证讨论保护 | 去掉任一保护都应能被某个不变式抓到 | 代码里加了检查但测试永远走不到；回滚缺口被忽略 | 适用条件：协议有明确状态机且错误代价高。代价：建模与维护成本。更简单替代：针对每个故障写定向测试。最小契约：状态变量、故障开关、可检查不变式、小规模配置。测试：打开 `RollbackBug`，期望检查器给出违反 `VerifyCacheCommitted` 的反例。 |
| 子系统 | 形式化与运行时准入账本并行，前者管规则，后者管某台机器 | 模型结论不替代当前指纹；当前指纹不替代模型检查 | 把“模型通过”误当成“这台机器一定一致” | 适用条件：规则可抽象、部署环境多变。代价：两套证据要分别维护。更简单替代：生产前用少量等价测试兜底。最小契约：模型版本、配置参数、指纹记录、证明脚本。测试：让模型通过但账本指纹不匹配，期望路由仍只走单引擎。 |

## 核心运行链路

仍用前面的 24 万 token 编码助手场景。下面四条链路分别回答：启动时谁占端口、一轮解码怎么走、变慢后如何退出、长上下文如何跨引擎分相。图中的名称与系统全景图一致。

### 链路一：启动时先测量再决定端口归属

```mermaid
sequenceDiagram
  accTitle: 启动准入如何决定谁占用端口
  participant U as 用户
  participant S as 准入器
  participant N as 原生引擎
  participant D as 受管门面
  participant W as 工作进程
  U->>S: 启动 splice up
  S->>N: 启动并测量
  N-->>S: token 序列与耗时
  S->>D: 启动受管候选
  D->>W: 预填充并预热
  W-->>D: 输出与统计
  D-->>S: 样本
  alt 同 token 且更快
    S-->>U: 端口交给受管门面
  else 未胜出
    S-->>U: 端口交给原生引擎
  end
```

准入器先测原生服务，再测受管候选；两边都拿到完整样本、真实 token ID 与留出集耗时后，才执行 `splice_wins`。未胜出的候选不会留在端口上做“代理加速”，因为代理不改变解码循环，也不该被计入加速。

```python
# 节选：layer-splice/layersplice/splice_cli.py 的 admit
def admit(launch, commands):
    failed = []
    winner = fastest_native(launch.core, commands, launch.args.ready_wait, failed)
    if not winner:
        return {"choice": "door", "native": None, "complete": False}
    baseline, cmd = winner
    decided = {"native": baseline, "native_cmd": cmd}
    best_managed = None
    for spec, path in launch.draft_candidates:
        arm = launch.managed(spec, path)
        if arm is None:
            continue
        measured = launch.probe_managed(arm)
        if not isinstance(measured, dict):
            failed.append(f"managed {spec}")
            continue
        if splice_wins(baseline, measured):
            if not best_managed or measured["us_per_token"] < best_managed[0]["us_per_token"]:
                best_managed = (measured, spec, path)
    # 受管候选都不胜出时，再测门面本身；仍不胜出就交还原生
    if best_managed:
        return {**decided, "choice": "managed", "winner": best_managed[0], "complete": not failed,
                "managed": {"spec": best_managed[1], "path": best_managed[2]}}
    measured = launch.probe_door()
    if not isinstance(measured, dict):
        failed.append("the door")
    if isinstance(measured, dict) and splice_wins(baseline, measured):
        return {**decided, "choice": "door", "winner": measured, "complete": not failed}
    return {**decided, "choice": "native", "winner": baseline, "complete": not failed}
```

这里有一个容易被忽略的边界：`complete=False` 时决定仍会被使用，但不会写入 replay 记录。一次失败的候选测量不会让某个配置永久胜出；重启后如果记录里的原生参考或受管臂不再可复现，replay 会重新测量。这比“记住上次最快”多了一次测量成本，却避免了环境变化后的陈旧决策。

### 链路二：一轮受管解码如何提交 token

```mermaid
sequenceDiagram
  accTitle: 受管臂一轮解码的交互
  participant C as 客户端
  participant D as 受管门面
  participant W as 工作进程
  participant T as 目标模型
  participant P as 草稿器
  C->>D: 提交代码补全
  D->>W: 预填充提示词
  W->>T: 计算目标概率
  T-->>W: 首 token 与 KV
  W-->>D: 首 token 与统计
  loop 每个解码轮
    D->>D: Reflex 选择 K
    D->>W: 锚点与 K
    W->>P: 草拟 K 个 token
    P-->>W: 草稿与分布
    W->>T: 一次批量验证
    T-->>W: argmax 与边际
    W->>W: 提交匹配前缀并裁剪
    W-->>D: 已提交 token 与计数
    D-->>C: SSE 增量
  end
  D->>W: COMMIT 结束
  D-->>C: DONE
```

这条链路对应 `.managed` 路径，例如 Strata 受管臂或显式 `--draft-spec`。如果门面走默认 `online` 的 `.steered` 路径，草稿器与目标可能是两个 worker，门面通过 `lsp1` 分别下发草拟和验证记录；提交语义不变，只是跨进程记录从一条变成多条。

```zig
// 节选：layer-splice/native/splice-core/src/door.zig 的管道选择
switch (pipePath(cfg, session)) {
    .managed => return driver.runManagedPipeline(alloc, session.drv_in, session.stage_out, &chunks, n_max, spec_k, false, hooks, &session.managed_reflex),
    .steered => {
        const result = try driver.runSteeredSpecPipeline(alloc, session.drv_in, session.stage_out, &chunks, ids, n_max, session.drafter, session.alt_target, session.comp_router, session.mc.?, false, hooks);
        return result;
    },
    .fixed_k => return driver.runSpecPipeline(alloc, session.drv_in, session.stage_out, &chunks, ids, n_max, spec_k, session.drafter, cfg.want_logits, false, hooks),
    // worker 常驻，end_last=false，下一请求前必须重置或复用根
    .plain => return driver.runPipeline(alloc, session.drv_in, session.stage_out, &chunks, n_max, cfg.want_logits, false, hooks),
}
```

`pipePath` 是路由结果的唯一真相：统计、`spec_decode_active`、启动横幅都从它派生。这也是源码里一个值得借鉴的做法：不要在一个地方标记“正在推测”，在另一个地方决定是否真的走推测；把选择收敛成一个函数，再让日志和指标读同一个返回值。

### 链路三：慢于基线后的排空与交接

```mermaid
sequenceDiagram
  accTitle: 慢于基线后的排空与切换
  participant C as 客户端
  participant D as 受管门面
  participant S as 监督进程
  participant N as 原生引擎
  C->>D: 在途请求
  D->>D: 响应慢于基线
  D->>D: 标记排空
  D-->>C: 完成当前响应
  loop 在途请求归零前
    D->>D: 等待且不切断
  end
  alt 仍有到达中的请求
    D->>D: 最多再等五秒
  end
  D->>S: 退出码 75
  S->>N: 启动原生并占用端口
  C->>N: 下一个请求
```

切换不是“检测到慢就杀掉”：门面先把 `draining` 置位，完成在途响应；已经进入进程但未发完请求头的连接最多得到五秒宽限，避免退出时复位客户端连接。监督进程收到 75 后才启动原生引擎接管端口。

```zig
// 节选：layer-splice/native/splice-core/src/door.zig 的 checkFloor 与 canHandoff
fn checkFloor(self: *Door, start: i128, n_prompt: usize, tokens: usize) void {
    const elapsed = nowUs() - start;
    if (slowerThanNative(self.cfg.native_us_per_token, @intCast(elapsed), n_prompt, tokens)) {
        // 日志从略；这里只置位一次排空，不在请求线程里退出
        self.startDrain(nowUs());
    }
}

fn canHandoff(self: *const Door, now: i128) bool {
    if (!self.draining.load(.seq_cst) or self.in_flight.load(.seq_cst) != 0) return false;
    // 未完成的请求头可能还在内核队列里；最多等五秒再退出
    return self.arriving.load(.seq_cst) == 0 or now - self.drain_start_us.load(.seq_cst) > drain_wait_us;
}
```

```mermaid
sequenceDiagram
  accTitle: 排空超时后连接如何复位重试
  participant N0 as "门面"
  participant N1 as "in_flight"
  participant N2 as "客户端"
  participant N3 as "接入方重试层"
  N0 ->> N1 : 等待排空
  N1 ->> N0 : 请求完成
  N0 ->> N2 : 超时 5 秒复位连接
  N2 ->> N3 : 交由重试层
  N3 ->> N0 : 重新发起请求
```

这也是“无请求丢失”承诺的实现边界：门面不会强杀 `in_flight`，但也不会无限等待不完整的请求头。`drain_wait_us` 是五秒，超时后允许退出；客户端如果还没发完请求，连接会被复位，由客户端重试。这个边界应由接入方在负载均衡或客户端层处理，源码没有为彻底避免重试提供额外协议。

### 链路四：长上下文如何跨引擎分相

```mermaid
sequenceDiagram
  accTitle: 跨引擎长上下文分相
  participant C as 客户端
  participant R as 路由门面
  participant X as XKV 解码服务
  participant P as 预填充节点
  participant L as 解码引擎
  C->>R: 长上下文请求
  R->>R: 选择分相并校验准入
  R->>X: POST /v1/decode
  X->>X: 校验证明与实测耗时
  alt 准入拒绝
    X-->>R: 409
    R-->>C: 回退单引擎
  else 准入通过
    X->>P: 请求预填充
    P-->>X: 描述符与首 token
    loop 每层就绪
      P->>X: CHUNK 与 CRC
      X->>L: 校验后装载该层
    end
    P-->>X: END
    X-->>R: token 与耗时
    R-->>C: OpenAI 响应
  end
```

路由门面只把 token ID 和 `prefill` 地址发给解码服务；解码服务校验证明和实时耗时后才允许远端预填充。预填充节点先返回描述符与首 token，随后按层发送 CHUNK；解码服务收到完整 `END` 后才发布可复用的前缀快照并返回结果。这里没有流式 HTTP 响应：`xkv.service` 是一个请求一个响应，首 token 只是结果里更早被计算出来。

```python
# 节选：xkv-bridge/xkv/service.py 的 decode 远端分支
if prefill not in self.allow_prefill:
    return 403, {"error": "prefill endpoint not allowed"}
proof = None
queue_s, overlap_s = 0.0, 0.0
if self.require_admission:
    if "queue_s" not in extras or "overlap_s" not in extras:
        reason = "missing live queue_s" if "queue_s" not in extras else "missing live overlap_s"
        return 409, {"error": reason, "admission": {"admitted": False, "reason": reason}}
    bad_clock = any(
        type(extras[key]) is bool or type(extras[key]) not in (int, float)
        for key in ("queue_s", "overlap_s")
    )
    if bad_clock:
        reason = "bad live queue_s"
        return 409, {"error": reason, "admission": {"admitted": False, "reason": reason}}
    own = 0.0 if arrived is None else max(0.0, time.perf_counter() - arrived)
    queue_s = extras["queue_s"] + own
    overlap_s = extras["overlap_s"]
    proof, reason = self._proof_for(len(prompt), {"queue_s": queue_s, "overlap_s": overlap_s})
    if proof is None:
        # 准入不通过时不碰预填充节点，直接把原因交给路由层
        return 409, {"error": reason, "admission": {"admitted": False, "reason": reason}}
try:
    out = node.run_remote(
        self.engine, prefill, prompt, n_gen, prefix_tokens=prefix, prefix_cache=self.prefix_cache,
        proof=proof, queue_s=queue_s, overlap_s=overlap_s, prefix_spill=self.prefix_spill,
        cache_slots=self.prefix_cache_slots, cold_store=self.cold_store,
    )
except admit.AdmissionError as e:
    return 409, {"error": str(e), "admission": {"admitted": False, "reason": str(e)}}
except node.PrefillError as e:
    return 502, {"error": str(e)}
reply = {"path": "remote", "engine": self.kind, "model": self.engine.model_id, **out}
return 200, reply
```

## 关键机制与设计取舍

下面四个机制分别对应状态复用、解码策略、跨进程推测和跨引擎状态搬运。它们不是完整功能清单，而是最容易被“看起来能跑”掩盖的边界。

### 机制：根租约用摘要、代次和 owner 拒绝旧状态

读图目标：看清一次根前缀恢复要核对哪四项，以及不匹配时由谁重填。

```mermaid
flowchart TD
  accTitle: 根租约如何在恢复前核对身份与代次
  A([请求带根前缀]):::entry --> B{摘要与代次匹配}:::core
  B -->|否| C[丢弃旧根]:::warn
  C --> D[[重新预填充]]:::async
  D --> E[(写入新代次)]:::store
  B -->|是| F{在途且换引擎}:::warn
  F -->|是| G[无租约运行]:::danger
  F -->|否| H([复用根前缀]):::ok
```

**问题**：长会话的前缀可以缓存，但“摘要相同”不代表缓存还属于当前分支。上下文被改写、压缩、换引擎，或者旧请求晚到，都会让同一段 token 的 KV 过期。只对 prompt 做哈希无法防住同一 prompt 在不同引擎、不同代次上的复用。

路由器为每个 `(session, root_digest)` 保存一份租约，字段包括 `generation`、`refcount`、`expires_at`、`root_ids` 和 `dead`。恢复时，native door 不只看摘要，还要求长度、代次和 owner 会话全部匹配；只要有一项不匹配就丢弃旧图并重新预填充。

```python
# 节选：composer/src/hccomposer/router.py 的 _RootLease
@dataclass
class _RootLease:
    session: str
    engine: str
    generation: int
    refcount: int
    expires_at: float
    root_ids: tuple[int, ...]
    last_revisit: int
    dead: bool = False
```

```zig
// 节选：layer-splice/native/splice-core/src/door.zig 的根恢复判定
// 四个条件都满足才把 parked 置为真：摘要、长度、代次、owner 会话
const parked = if (session.root_digest) |d|
    std.mem.eql(u8, &d, &r.digest) and session.root_n == r.n and session.root_epoch == r.epoch and
        session.root_owner != null and std.mem.eql(u8, &session.root_owner.?, &r.owner)
else
    false;
```

**取舍**：代次由路由器新建租约时递增，door 只做相等比较；路由器重启后，旧请求的 `generation` 也不会等于新租约。代价是调用方必须同时传 `session`、`root_prefix` 和 `root_epoch`；缺字段时退化为普通预填充。

```mermaid
sequenceDiagram
  accTitle: 根租约失效后如何切到引擎 B
  participant N0 as "引擎 A"
  participant N1 as "根租约"
  participant N2 as "路由"
  participant N3 as "引擎 B"
  N0 ->> N1 : 建立根租约
  N0 ->> N1 : 续租请求失败
  N1 ->> N2 : 根代次失效
  N2 ->> N3 : 切换路由
  N3 ->> N2 : 重新预填充 新 epoch
```

**边界测试**：先在引擎 A 建立根租约，再让 A 的续租请求失败；期望路由切到引擎 B、重新预填充并给出新 epoch。`composer/tests/test_router.py` 的 `test_a_stale_root_generation_is_rejected_after_invalidation` 覆盖了该语义。

### 机制：Reflex 用真实耗时反馈决定下一轮 K

读图目标：对比三种策略从同一轮结果取什么反馈，再决定下一轮 K。

```mermaid
flowchart TD
  accTitle: Reflex 如何从一轮结果决定下一轮 K
  A([一轮完成]):::entry --> B[测草稿与验证耗时]:::core
  B --> C{当前策略}:::core
  C -->|online| D[折扣 UCB 选臂]:::warn
  C -->|adaptive| E[按深度实测费率]:::warn
  C -->|managed| F[累计成本债]:::warn
  D --> G[选择 K 与路由]:::core
  E --> G
  F --> G
  G --> A
```

**问题**：草稿深度不是越大越好。K 增大能提高每轮期望 token 数，但验证行数、通信和回滚成本也上升；不同模型、不同文本和不同负载下最优点会移动。用固定 K 或离线 benchmark 拟合，无法跟住在线变化。

默认 `online` 把 K、草稿来源、路由和预取编成动作臂，用真实 tok/s 做折扣 UCB。`AdaptiveK` 先测每个深度的毫秒成本，再按期望 token 率选深度；`ManagedReflex` 只累计成本债，超限就冷却。三者都把硬安全钳放在评分之外。

```zig
// 节选：layer-splice/native/splice-core/src/metacontroller.zig 的 OnlineBandit
pub fn observe(self: *OnlineBandit, action: u16, reward_tok_s: f32) void {
    if (action >= N_ARMS or !std.math.isFinite(reward_tok_s)) return;
    self.rew[action] = self.rew[action] * GAMMA + reward_tok_s;
    self.cnt[action] = self.cnt[action] * GAMMA + 1.0;
    self.retry_floor[action] = 0;
    self.rounds += 1;
}

fn radius(self: *const OnlineBandit) f32 {
    var mass: f32 = 0;
    var scale: f32 = 0;
    for (self.cnt, self.rew) |c, r| {
        mass += c;
        if (c > 1e-4) scale = @max(scale, r / c);
    }
    // 探索半径随总拉取次数对数增长，但不会无限大
    return EXPLORE * scale * @sqrt(@log(1 + mass));
}

fn scoreWithRadius(self: *const OnlineBandit, action: usize, exploration: f32) f32 {
    if (action >= N_ARMS) return -1e9;
    const c = self.cnt[action];
    const mean = if (c > 1e-4) self.rew[action] / c else 0.0;
    const bonus = exploration / @sqrt(@max(1, c));
    // 先取历史和重试下限的较大值，再加探索奖励
    return @max(self.retry_floor[action], mean) + bonus;
}
```

**取舍**：`online` 反馈直接但噪声大，所以评分前先用数值异常、循环或 KV 压力硬钳到 K=0（纯本地 n-gram lookup 时循环不触发钳位），并在漂移时重置。`AdaptiveK` 更可解释，但每个深度都要先定价；`ManagedReflex` 最易实现，却不区分深度收益。

```mermaid
stateDiagram-v2
  accTitle: 坏草稿停车后如何恢复探测
  state "ManagedReflex 探测" as N0
  state "超过债务阈值" as N1
  state "当前请求停车 K 归零" as N2
  state "新请求 4 个普通轮" as N3
  state "恢复探测" as N4
  N0 --> N1 : 全拒文本
  N1 --> N2 : 停车当前请求
  N2 --> N3 : 新请求进入
  N3 --> N4 : 4 个普通轮后
  N4 --> N0 : 恢复探测
```

**边界测试**：用全拒文本让 `ManagedReflex` 超过债务阈值，期望它在当前请求停车到 K=0；新请求先走 4 个普通轮，再恢复探测，而不是永久关闭。仓库的 `adaptive_k.zig` 与 `driver.zig` 单测都包含“坏草稿停车后恢复”的用例，可作为迁移时的对照。

### 机制：SF1 用判决缓存与水位线实现会话内恰好一次

读图目标：看缓存命中、未命中和旧 id 三条路各自把判决或错误交给谁。

```mermaid
sequenceDiagram
  accTitle: SF1 如何保证重传不重复提交
  participant D as 草稿客户端
  participant S as 验证服务
  participant E as 验证引擎
  participant V as 判决缓存
  D->>S: DraftStep step_id 7
  S->>V: 查找 step_id
  alt 已缓存
    S-->>D: 重放原判决
  else 未缓存
    S->>E: verify 上下文与草稿
    E->>E: 提交或裁剪 KV
    E-->>S: argmax 与分布
    S->>S: 追加已提交 token
    S->>V: 写入判决
    S-->>D: VerifyVerdict
  end
  alt 旧 id 未命中缓存
    S-->>D: 协议错误并关闭
  end
  D->>D: 只应用当前 step_id
```

**问题**：跨主机传输会重传，也会让旧判决晚到。若验证服务把同一 `step_id` 再执行一次，上下文会多前进一轮；若草稿客户端把旧判决应用到新 step，提交的 token 会与 KV 分叉。仅靠 TCP 或请求超时无法解决，因为“执行成功但响应丢失”是协议层问题。

验证服务为每个会话保存 `step_id` 到原帧与判决帧的缓存，并记录最高已应用 `step_id`。原帧相同的重传重放原判决；同 id 不同帧、或水位线以下且不在缓存的步骤，报协议错误并关闭会话。

```python
# 节选：spec-fabric/src/specfabric/verify_server.py 的 handle_client
cached = verdict_cache.get(step.step_id)
if cached is not None:
    if cached[0] != raw:
        raise ProtocolError(
            f"step id {step.step_id} retransmitted with different content:"
            " same id must mean identical frame"
        )
    # 原帧相同：重放旧判决，不再调用验证引擎
    await transport.send_frame(writer, cached[1])
    continue
if step.step_id <= watermark:
    raise ProtocolError(
        f"step id {step.step_id} is at or below the applied watermark {watermark} "
        "but outside the dedup window: restart the session with a fresh prompt frame"
    )
verdict = make_verdict(step, self._verify, self._mode, rng, context)
context.extend(emitted_tokens(step.tokens, verdict))
frame = encode_verify_verdict(verdict)
verdict_cache[step.step_id] = (raw, frame)
watermark = max(watermark, step.step_id)
# 缓存只保留最近的判决；更旧的 step 由水位线拒绝
if len(verdict_cache) > self.VERDICT_CACHE_MAX:
    del verdict_cache[next(iter(verdict_cache))]
await transport.send_frame(writer, frame)
```

**取舍**：缓存上限是 4096，满了以后按插入顺序淘汰最旧条目。水位线让“更旧的 step 即使缓存已被淘汰”也不能重新执行；代价是超长会话可能需要重建，而不是无限记忆。`VERDICT_CACHE_MAX` 是协议常量，不是可配置项；把它调大能减少会话重建，但会增加每个会话的内存。

**边界测试**：把同一 `step_id` 的帧发两次，期望第二次返回与第一次字节相同的判决，且验证引擎的调用计数不增加；再把缓存填满并重发最旧的 `step_id`，期望收到协议错误并关闭会话。`spec-fabric/tests/test_dedup.py` 对应了这些场景。

### 机制：XKV 用准入证明与完整流提交保护前缀

读图目标：看准入拒绝发生在预填充前还是后，以及前缀快照最早何时可见。

```mermaid
sequenceDiagram
  accTitle: XKV 何时拒绝搬运以及何时发布前缀
  participant R as 路由门面
  participant S as 解码服务
  participant A as 准入检查
  participant P as 预填充节点
  participant K as 前缀快照
  R->>S: 提交请求与耗时
  S->>A: 校验证明与实时耗时
  alt 准入拒绝
    A-->>S: 拒绝原因
    S-->>R: 409 错误
  else 准入通过
    S->>P: 请求预填充
    P-->>S: 描述符与首 token
    loop 每层数据
      P->>S: CHUNK 与 CRC
      S->>S: 校验并装载
    end
    P-->>S: END
    S->>K: 完整流通过后发布
    S-->>R: token 与耗时
  end
```

**问题**：跨引擎迁移即使 token 对齐，也可能因为权重精度不同、KV 量化不同或链路太慢而不划算。更危险的是把“模型 ID 相同”当成“有效权重相同”：两个同名 checkpoint 的量化不同，接收端的 logits 可能只差一点点，在近 tie 处改变贪心 token。XKV 的准入不是简单的健康检查，而是一个“必须严格赢过两端单机”的证明。

```mermaid
sequenceDiagram
  accTitle: 准入校验与拒绝回退流程
  participant N0 as "调用方"
  participant N1 as "xkv.admit"
  participant N2 as "预填充节点"
  participant N3 as "单引擎"
  N0 ->> N1 : 提交准入请求
  N1 ->> N2 : 校验通过后调用
  N1 ->> N0 : 拒绝返回 409
  N0 ->> N3 : 路由回退
```

`xkv.admit` 要求内容哈希一致的权重、`requantized=false`、`kl_tolerance=0`、四项精确标志，并要求线性暴露成本严格小于两端单机。检查发生在调用预填充节点之前；拒绝时返回 409，路由回退单引擎。::success[同 token 且暴露时间严格小于两端单机才放行]

```python
# 节选：xkv-bridge/xkv/admit.py 的 _beats
def _beats(timing: Mapping, *, bound_from: Mapping | None = None) -> str | None:
    source = bound_from or timing
    numbers: dict[str, float] = {}
    for key in (*TERMS, "overlap_s"):
        got = _num(timing, key)
        if isinstance(got, str):
            return got
        numbers[key] = got
    ta, tb = _num(source, "ta_s"), _num(source, "tb_s")
    if isinstance(ta, str):
        return ta
    if isinstance(tb, str):
        return tb
    exposed = sum(numbers[key] for key in TERMS) - numbers["overlap_s"]
    if exposed < 0:
        return "overlap exceeds the serial sum"
    # 必须严格优于两个单机端点，不能“比一端快、比另一端慢”
    if not exposed < min(ta, tb):
        return "offload does not beat both endpoints alone"
    return None
```

**取舍**：这个准入门很硬，代价是很多真实组合会被拒绝，用户看到的是回退单引擎，而不是一个“看起来能用”的慢分相。前缀快照也只在完整流通过 `END`、层瓦片完整且循环状态齐全后发布；只有摘要命中才跳过前缀 KV 的传输，token、循环状态和尾部仍要跨线。源码明确不支持把不同权重或不同精度当成同一条路径。

**边界测试**：构造一条证明，其中分相暴露时间比 `ta` 快但比 `tb` 慢，期望 `_beats` 返回拒绝；再断开最后一个 CHUNK 的连接，期望接收端不发布前缀且服务返回 502 或错误，而不是成功。`xkv-bridge/tests` 中的 prefix residency 与 admission 测试覆盖了其中大部分。

## 实践建议与设计启示

### 最小接入与部署边界

```mermaid
flowchart TD
  accTitle: 本机与远端进程的部署边界
  subgraph Host[本机]
    C([OpenAI 客户端]):::entry --> S[监督进程]:::core
    S --> D[受管门面 18092]:::core
    D --> W[[原生工作进程]]:::async
    S -.-> N[原生参考服务]:::external
    D -.-> T[(状态与账本)]:::store
  end
  R[远端解码节点]:::external
  D -.->|XKV| R
```

最保守的接入顺序是先让单引擎路由可用，再启用受管候选，最后才考虑跨引擎分相。::principle[先证明单引擎基线，再引入组合]。客户端只需要一个 base URL；本机至少要给监督进程、受管门面、工作进程和状态目录留出边界，远端解码节点则只通过 XKV 端口通信。

```bash
# 在仓库根目录，创建独立环境
python3 -m venv .venv && . .venv/bin/activate
python -m pip install -e ./composer -e ./layer-splice

# 只做硬件与引擎探测，不安装任何东西
splice init --model /models/Qwen3-8B-Q4_K_M.gguf

# 启动模型路径；没有显式 draft 时门面走在线策略
splice up /models/Qwen3-8B-Q4_K_M.gguf

# 客户端指向 http://127.0.0.1:18092/v1 后核对
splice doctor
curl -fsS http://127.0.0.1:18092/v1/splice/stats
```

最容易踩的坑是把 `splice up` 当纯代理。没有模型路径时走发现与路由；有模型但受管候选未胜出时，端口交给原生服务，`/v1/splice/stats` 可能返回 404，日志出现 `[splice] direct:`。必须核对 `mode` 与 `spec` 计数。

### 选型：先问能不能构建受管路径，再问值不值得

```mermaid
flowchart TD
  accTitle: 何时保留受管门面
  A([本地模型]):::entry --> B{能构建受管路径}:::core
  B -->|否| C[单引擎路由]:::warn
  B -->|是| D[[启动准入测量]]:::async
  D --> E{同 token 且更快}:::core
  E -->|是| F[保留受管门面]:::ok
  E -->|否| C
```

```mermaid
flowchart TD
  accTitle: 何时启用 XKV 分相
  A([长上下文请求]):::entry --> B{同权重同指纹}:::core
  B -->|否| C[单机预填充]:::warn
  B -->|是| D{准入证明通过}:::core
  D -->|否| C
  D -->|是| E[[XKV 分相]]:::async
  E --> F{token 一致}:::warn
  F -->|是| G[保留分相路径]:::ok
  F -->|否| C
```

选择受管门面的条件是：你能构建对应的 worker，且原生引擎的等价输出可以在当前机器上复现。选择 XKV 的条件更严：同一有效权重、同一 tokenizer 指纹、兼容的层布局和足够的链路带宽，且准入证明显示分相严格快过两端单机。两个条件都不满足时，使用单引擎路由不是失败，而是源码默认的兜底。

### 排障：先看症状，再决定检查哪一层

```mermaid
flowchart TD
  accTitle: 延迟或输出异常的排查顺序
  A([延迟或输出异常]):::entry --> B{受管模式已启用}:::core
  B -->|否| C[检查端口与回退日志]:::warn
  B -->|是| D{草稿接受率低}:::core
  D -->|是| E[回读 K 与冷却计数]:::warn
  D -->|否| F{token 一致}:::danger
  F -->|否| G[关闭组合模式并复现]:::danger
  F -->|是| H[[检查链路与带宽]]:::async
```

| 可观察症状 | 先检查 | 可能原因 | 下一步 |
| --- | --- | --- | --- |
| `splice doctor` 退出 1，`/v1/splice/ready` 不可用 | 端口、启动日志、`/v1/models` | 没有受管路径；原生胜出；服务仍在启动 | 看 `[splice] direct:` 与 `mode`；不要把 404 当成加速 |
| 请求正常但 `spec.offered` 为 0 | 统计接口、请求类型、草稿策略 | 当前任务没有草稿；草稿被停车；策略为 plain | 看 `spec_disabled` 与 K 计数；用有重复结构的代码或 JSON 复测 |
| 接受率低、延迟反而上升 | 每轮 K、普通步耗时、冷却计数 | 草稿与目标不匹配；验证成本过高；共享 GPU 争用 | 换 drafter 或关闭草稿；检查 `online`/`adaptive` 的退避是否生效 |
| token 与参考不同 | 参考运行的精度、KV 量化、RoPE 布局 | 权重精度不匹配；组合模式没过指纹；缓存被错误复用 | 回到单引擎对照；缩小到首个分歧 token；核对权重哈希与缓存精度 |
| XKV 请求返回 409 | 证明记录、权重哈希、实时 `queue_s`/`overlap_s` | 没有验证过的对端；暴露时间没有严格赢过两端 | 重新生成证明；把该对端排除在分相之外 |

### 复刻顺序：先把单机提交做对，再引入网络

```mermaid
flowchart TD
  accTitle: 最小可运行实现顺序
  A([定义线格式]):::entry --> B[拒绝未知版本与坏校验]:::core
  B --> C[实现单引擎提交循环]:::core
  C --> D[加入草稿与回滚检查点]:::async
  D --> E[加入准入与回退]:::async
  E --> F[最后接入 KV 迁移]:::ok
```

如果要在自己的工程里复刻，建议按图中的顺序，而不是先写跨机传输。第一步只做带版本和校验的线格式；第二步让单引擎自己完成“草稿、验证、提交、裁剪”的闭环；第三步加入提交边界快照与重放；第四步才做启动准入和自动回退；最后才考虑把 KV 搬到另一台机器。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 多引擎、多顺序输出必须与单引擎参考一致 | 先定义参考模式，再让组合模式过 token 与留出集检查 | 参考模式和新引擎的贪心 tie-break 可能不同，需要先校准 | 用错一位的候选做负例；检查检查器是否拒绝，且不写 replay 记录 |
| 长会话需要复用 KV，但上下文会改写、换引擎或过期 | 租约带摘要、代次、owner、期限和在途引用；旧代次不可复活 | 新系统可能用无状态缓存或共享存储，需要把代次映射到版本或 ETag | 让旧代次请求晚于新代次到达，期望旧图被拒绝并重算 |
| 跨进程或跨主机请求可能重传、重复执行 | 按稳定请求 ID 缓存原判决；用水位线拒绝窗口外旧请求 | 不能把 `step_id` 当全局幂等键；多租户要加会话和租户命名空间 | 同一请求发两次，检查目标模型只执行一次；填满缓存再发最旧 ID，期望关闭会话 |
| 不同引擎的 KV 布局、RoPE、量化和循环状态不同 | 规范张量保留语义；翻译在适配器；完整流通过后才发布 | 新场景可能没有逐层流或没有循环状态，去重/完整性检查要按需裁剪 | 把层区间错开一个 token，期望接收端在装载前拒绝；断流后期望无前缀发布 |
| 文本与负载会随时改变草稿命中率 | 用真实轮次耗时反馈，设安全钳、冷却与探测；不要固定 K | 新系统的成本模型可能是 token 数或内存带宽，不是毫秒；奖励要换 | 用全拒文本触发停车，再在新请求内恢复；期望不会永久关闭草稿 |

### 已知限制与适用边界

| 限制 | 证据 | 对实践的影响 |
| --- | --- | --- |
| XKV 的很多路径仍是一次一个请求、一个服务线程 | `xkv.service` 明确“one request at a time”；README 列出并发不在里程碑内 | 不适合作为高并发生产网关；应放在单租户或排队层后 |
| 跨引擎迁移要求权重与 tokenizer 完全匹配，量化不同不能假设有误差上界 | `xkv-bridge/README.md` 与 `admit.py` 的 `requantized`、`kl_tolerance` 检查 | 同名不同量化的 checkpoint 必须做内容哈希和等价证明，否则只做单机 |
| 受管路径的收益高度依赖模型、量化、上下文和硬件 | README 的多组数字来自不同配置；仓库内 2026-12-12 的独立审计也曾指出早期真实文本上加速不足 | 不要把项目自报的峰值当作普遍承诺；必须在目标机器上跑同 token、留出集与端到端时延 |
| 形式化模型只覆盖小规模抽象，不是生产内核证明 | `formal/SpecFabricRollback.cfg` 的 `Vocab={0,1}`、`MaxLen=4`、`Depth=3`；本次未重跑 | 模型能抓协议缺陷，不替代硬件精度、驱动和数值一致性测试 |
| 推理引擎与拓扑的默认策略会变化 | 源码同时存在 `online`、`adaptive`、`managed` 三条路径，默认参数随版本变化 | 升级前核对 `pipePath`、`metacontroller` 与门面参数，不要按旧文章调参 |

## 参考来源

### 相关高星 GitHub 仓库

- [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp)：对照 llama.cpp 的 KV 布局、量化块与本地推理后端，理解 XKV 适配器为什么需要处理 permuted 头维和 Hadamard 旋转。
- [ml-explore/mlx-lm](https://github.com/ml-explore/mlx-lm)：查看 MLX 的缓存裁剪、旋转窗口与模型加载方式，帮助理解 `MlxLocalDraft._rewind` 的三种回退路径。
- [vllm-project/vllm](https://github.com/vllm-project/vllm)：对照 paged KV、前缀缓存和分布式推理的工程边界，理解 XKV 的 paged-cache 适配器在解决什么问题。
- [sgl-project/sglang](https://github.com/sgl-project/sglang)：作为 disaggregated serving 和前缀复用方向的对照实现，理解“预填充与解码分相”在成熟框架中的取舍。

### 相关深度文章与官方资料

- [Fast Inference from Transformers via Speculative Decoding](https://arxiv.org/abs/2211.17192)：给出推测解码的接受率与期望加速模型，帮助理解 `AdaptiveK.expectedTokens` 和 `splice_wins` 为何同时看接受率与耗时。
- [Accelerating Large Language Model Decoding with Speculative Sampling](https://arxiv.org/abs/2302.01318)：给出采样模式下接受/拒绝与残差重采样的精确性论证，对应 SF1 的 `verify_sampled`。
- [TLA+ Home Page](https://lamport.azurewebsites.net/tla/tla.html)：了解 TLA+ 与 TLC 的模型检查方式，帮助理解 `SpecFabricRollback.tla` 的故障开关与不变式。
- [Lean Programming Language](https://lean-lang.org/)：了解 Lean 4 的定理证明与项目构建方式，帮助阅读 `formal/lean/NeuralSplice` 下的 seqlock、回滚与 XKV 对齐证明。
