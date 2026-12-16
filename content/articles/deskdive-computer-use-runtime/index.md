---
slug: deskdive-computer-use-runtime
title: DeskDive：把模型规划与毫秒级桌面执行拆开的 Rust 桌面 Agent
summary: 从 MCP 接入、单写入者控制循环、人工确认门到 HUD 抓屏互斥，拆解 DeskDive 如何在单个 Rust 二进制里把慢模型与快桌面执行分开，并给出可迁移的版本栅栏与确认门实现。
topics:
- computer-use
- mcp
tags:
- gui-agent
- rust
- architecture
- protocol
language: zh
status: published
access: free
published_at: 2026-12-16T08:56:15Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/lymvista/deskdive
  references: []
  generated_at: 2026-12-16T09:03:12.640Z
---

## 核心结论

DeskDive 的重点不是“接了哪个模型”，而是**把模型规划与桌面执行拆成两种节奏**：模型可能几百毫秒到几秒才回一轮，而抓屏、点击、急停必须在本机毫秒级完成。真正决定系统行为的是 `Owner` 这个单写入者控制循环，模型只是可替换的候选动作来源。

- **单一状态所有者**：CLI、MCP、模型流、HUD 事件和物理键鼠事件全部汇入 `Owner`，再由它串行地驱动抓屏、定位、注入和校验。目录通道 `src/control/owner.rs` 的模块注释直接写明：它是会话状态的唯一写入者。
- **版本栅栏先于副作用**：每个动作都带着 `session_id`、`generation_id`、`scene_revision` 和可选的 `observation_id` 回到 `Owner`，过期结果只能得到 `Nack`，不能触碰桌面。
- **高危动作本地停住**：文本、按键、点击标签或语义动作命中规则时进入 `Reviewing`，先释放所有合成输入，再要求人在桌面 HUD 上确认；确认后还要重新抓屏比对画面，才能执行原动作。
- **HUD 与抓屏配对互斥**：抓屏前隐藏 HUD，抓屏后无论成功失败都恢复；显存/共享内存路径之外，`Observation` 编号把坐标绑定到原帧，旧帧不能用于新画面。

==只有当前代际、当前场景修订且观察编号匹配的动作，才有资格改变桌面。== 这条不变量比“模型是否聪明”更能决定一个桌面 Agent 是否可预测。

## 背景

桌面 computer-use Agent 的典型循环是“截图 → 问模型 → 执行动作 → 再截图”。这个循环里有三种完全不同的延迟：云端视觉模型的首 token 时间、本机截屏与输入注入的时间、物理用户随时接管的时间。如果把它们塞进同一个“请求-响应”流程，最常见的后果是模型还在生成，上一轮动作已经过时；或者旧任务在新命令之后返回，把光标按到错误的窗口里。

DeskDive 在 `v0.2.0` 走的是另一条路：**单进程、单二进制、多个模型角色**。`Cargo.toml` 里 Rust 版本为 1.89，默认特性为空，Wayland 通过 `--features wayland` 打开；项目自述的定位是 Linux（X11 为实机验证重点，Wayland 功能门控）、Windows 和 macOS 上的原生桌面 Agent。仓库 README 给出的性能数据来自作者在 i9-14900KF + RTX 4090 + Linux X11 上的自测，例如 1080p 抓屏 p50 5.74 ms、HUD Stop 确认 10.74 ms；这些是**仓库自报数据**，材料未说明第三方独立复测结果，本文不把它们当作跨设备的可复现承诺。

本文以仓库 `main` 上 2026-12-16 的 `2fbecbb` 提交为证据，聚焦“控制平面如何约束桌面副作用”，不展开 macOS/Windows 的全部平台实现。语音输入和播放主要作为 Brain 的输入输出边界出现。

## 系统全景

先看一个贯穿全文的真实用例：用户在 MCP 宿主里说“把旧草稿删掉”。宿主先调用 `desktop_observe`，拿到一张屏幕图和一份带观察编号的 `envelope`；模型判断应该点击标题为 `Delete` 的按钮，于是调用 `desktop_act`，目标写成 `Target::Query("Delete")`。这个动作在到达桌面前要过三关：版本是否匹配、桌面是否具备输入注入能力、动作是否属于需要人工确认的高危类别。假设它命中了“删除类标签”，会话会冻结在 `Reviewing`，MCP 调用方拿到的是“等待本地确认”，真正的 `Confirm` 只能来自桌面 HUD 上的一次人工点击。

这个用例的关键约束有三条：

1. **模型不可信，入口不可信**：Brain 和 MCP 都只提供“提案”，不能直接把鼠标移到目标上，也不能清除评审状态。
2. **窗口内容随时会变**：模型看到的那一帧在人工确认期间可能被用户改掉，因此“确认的是一个冻结屏幕上的动作”，确认后必须重新校验。
3. **物理用户始终优先**：用户移动鼠标或按键可以打断正在执行的动作，急停必须把按下的键和按钮释放掉。

下面的组件图按职责分层，箭头方向表示依赖或消息流；它描述的是单进程内部边界，跨机器的部分只有外部模型服务。

```mermaid
flowchart TD
    accTitle: DeskDive 单进程内的四个职责层
    subgraph Entry["入口层"]
        CLI([CLI 交互]):::entry
        MCP([MCP 客户端]):::entry
    end
    subgraph Core["会话编排"]
        OWNER[Control Owner]:::core
    end
    subgraph Models["模型角色"]
        BRAIN[Brain 规划]:::external
        MOTOR[Motor 定位]:::external
        VERIFY[Verify 校验]:::external
    end
    subgraph Local["本机执行"]
        DESK[Desktop 桌面]:::core
        HUD[Overlay 悬浮层]:::core
    end
    CLI -->|命令| OWNER
    MCP -->|JSON-RPC| OWNER
    OWNER -->|动作事件| BRAIN
    OWNER -->|定位目标| MOTOR
    OWNER -->|结果判定| VERIFY
    OWNER -->|抓屏与注入| DESK
    OWNER -->|场景与确认| HUD
    DESK -.->|物理输入| OWNER
    HUD -.->|确认与停止| OWNER
```

| 子系统 | 主要功能 | 组件与源码位置 | 调用方 | 输入 → 输出 | 状态归属 |
| --- | --- | --- | --- | --- | --- |
| 入口层 | CLI 交互会话 | `src/main.rs` 的 `Cli`、`execute`；`src/interactive.rs` 的 `run` | 用户 | 文本命令、按键 → `SessionEvent` 状态与文本 | 无，委托给 `ControlHandle` |
| 入口层 | MCP stdio JSON-RPC | `src/mcp.rs` 的 `serve_stdio`、`serve_rw`、`call` | Claude Code、Codex、Cursor 等宿主 | `tools/call` → `result` 或 JSON-RPC error | 无 |
| 控制层 | 单写入者事件循环 | `src/control/owner.rs` 的 `Owner::run`、`submit`、`interrupt` | 入口、HUD、Desktop 事件、模型流 | `Control`、`Request`、`InputEvent`、`OverlayEvent` → 场景与 `ResultMsg` | `ControlStatus`、`job`、`pending`、`shapes` |
| 控制层 | 门禁、确认与重检 | `src/control/gate.rs` 的 `classify`、`recheck`；`src/control/owner/review.rs` 的 `confirm_review` | `Owner` | `Update` → `Gate::Allow`、`Gate::Review` 或 `Gate::Block` | `Pending`，包含提案与截止时间 |
| 模型层 | Brain 规划与工具调用 | `src/models/brain/chat.rs`、`gemini_live.rs`、`tools.rs` | `Owner` | 文本、`Observation`、`ToolResult` → `BrainEvent` 流 | 每个 `session_id` 一份 `Transcript` |
| 模型层 | Motor 定位与 Verify 校验 | `src/models/motor/mod.rs`、`dexter/mod.rs`；`src/models/verify/mod.rs` | `Work` | `MotorGoal`、`Check` → 目标、轨迹或 `Verdict` | 无跨请求状态，另有遥测单例 |
| 本机层 | 桌面抓取与输入注入 | `src/desktop/mod.rs` 的 `DesktopBackend`；`src/desktop/driver.rs` 的 `DesktopCore`；`src/desktop/x11.rs` | `Work` | `CaptureRequest`、`Primitive` → `Observation`、`Receipt` | 最近 16 个 `Observation`、当前持有的输入集合 |
| 本机层 | HUD 渲染与交互 | `src/overlay/mod.rs` 的 `Overlay`；`src/overlay/native.rs` 的 `Hud`；`src/overlay/x11.rs` | `Owner` | `Scene` → 屏幕窗口；`UiInput` → `OverlayEvent` | HUD 线程内的 `scene`、`hidden`、`answered` |

这种划分的核心依据是**副作用的所有权**：谁能写会话状态、谁能注入桌面输入、谁能解除确认门，必须是三个不同的问题。合并任何一个边界都会带来直接后果：

| 如果合并边界 | 直接后果 | 当前由什么机制挡住 |
| --- | --- | --- |
| Brain 直接持有 Desktop | 模型可以自行重试或补发点击，旧代际动作会直接落到桌面 | `Owner` 的版本检查、`Work` 的取消令牌、`Gate` 的准入 |
| MCP 直接修改会话状态 | 远程调用方可以自己确认或清除 `Reviewing` | `ConfirmClicked` 只由 `Overlay` 事件产生；MCP 工具集中没有确认入口 |
| HUD 与冻结提案分离 | 界面可能显示新提案，却确认了旧提案的 `review_id` | `Pending` 与 `review_id` 保存在 `Owner`，HUD 只回传 ID |
| 抓屏与输入注入各自加锁 | 坐标来自旧帧，或按住按钮的拖动被另一个动作打断 | `observation_id` 对应的历史窗口与桌面层串行化 `actions` 锁 |

::principle[把“观察”“决策”“执行”“确认”做成四个可替换角色，再用单一所有者收束状态；不要让任何一个入口直接碰桌面。]

## 核心组件逐一拆解

在进入各子系统前，先把关键类型与约束放在一张 UML 类图里。图中只保留决定行为关系的类型，实际代码中的 `Chat`、`X11Desktop`、`NativeOverlay` 等实现类未全部展开。

```mermaid
classDiagram
    accTitle: 控制核心的接口与所有权关系
    class ControlHandle {
        +observe(request)
        +submit(envelope, update)
        +stop()
        +confirm_review(id)
    }
    class Owner {
        -status: ControlStatus
        -job: Option~Job~
        -pending: Option~Pending~
        +run(controls, requests, inputs, hud)
        -submit(envelope, update, reply)
        -interrupt(state)
    }
    class ControlStatus {
        +session_id: String
        +generation_id: u64
        +scene_revision: u64
        +observation_id: Option~u64~
        +next_seq: u64
    }
    class DesktopBackend {
        <<trait>>
        +observe(request)
        +apply(observation_id, primitive, token)
        +release_all_inputs()
    }
    class Overlay {
        <<trait>>
        +present(scene)
        +hide_for_capture()
        +restore_after_capture()
    }
    class Brain {
        <<trait>>
        +open(ctx, input)
    }
    class Motor {
        <<trait>>
        +run(ctx, goal, observations)
    }
    class Verify {
        <<trait>>
        +assess(ctx, check)
    }
    ControlHandle ..> Owner : mpsc 消息
    Owner *-- ControlStatus : 唯一写入
    Owner ..> DesktopBackend : 抓屏与注入
    Owner ..> Overlay : 场景
    Owner ..> Brain : 流
    Owner ..> Motor : 目标
    Owner ..> Verify : 判定
```

这些连线对应的事实是：`ControlHandle` 通过 `mpsc::Sender<Control>` 与 `mpsc::Sender<Request>` 发消息；`Owner` 持有 `ControlStatus` 并在 `interrupt`、`submit`、`complete` 中更新它；`Owner` 以 trait object 持有 `DesktopBackend`、`Overlay`、`Brain`、`Motor`、`Verify`。要特别注意，**类型系统只保证字段和枚举形状，不保证这些字段与当前状态一致**。

```rust
// src/control/mod.rs（节选）
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Envelope {
    pub session_id: String,
    pub generation_id: u64,
    pub seq: u64,
    pub command_id: String,
    pub observation_id: Option<u64>,
    pub scene_revision: u64,
}

pub enum Gate {
    Allow,
    Review { deadline: Instant, review_id: u64 },
    Block(Reason),
}

pub enum ResultMsg {
    Executed { receipt: Receipt, timings: Timings },
    Verified(Evidence),
    Failed(Reason),
    Nack { reason: Reason, current_generation: u64, current_revision: u64 },
}
```

`Envelope` 保证发送方必须带上这些字段；`Gate` 让“直接执行、等待确认、拒绝”在类型上互斥，避免用布尔值表达三种状态。但 `Generation` 是否等于当前值、`review_id` 是否仍有效、`observation_id` 是否还对应有效坐标，全部是运行时检查。下表把两条约束分开看：

| 约束 | 由类型或结构保证 | 由运行时检查保证 |
| --- | --- | --- |
| 动作必须携带会话与版本上下文 | `Envelope` 的非可选字段与 `serde` 反序列化 | `Owner::reject` 比较 `session_id`、`generation_id` |
| 只有三种门禁结果 | `Gate` 枚举；`ResultMsg` 区分执行、校验、失败、拒绝 | `gate::classify` 的规则判断；`confirm_review` 的评审号匹配 |
| 暂停/终止/编辑/确认期间不能提交 | 没有编译期状态转移约束 | `blocked(state)` 与 `state` 的运行时判断 |
| 输入失败不能留下按下状态 | `Primitive` 只描述意图，不保证释放 | `DesktopCore::release`、`Action` 的 `Drop`、`release_all_inputs` |

这张表说明，类型层做的是“把协议字段固定下来”，而真正的安全边界在 `Owner` 的运行时准入和桌面层的输入生命周期管理里。

**接口设计与实践**：把版本字段收进一个 `Envelope`，把“执行/确认/拒绝/校验”收进枚举，可以显著降低入口层“忘记传版本”的概率；代价是所有新增动作都要构造完整上下文。最小实现可以只保留 `session_id`、`generation_id`、`scene_revision` 三个字段；边界测试让一个版本字段不匹配的请求到达入口，预期返回 `Nack` 且桌面动作列表为空。

### 子系统一：入口与传输

这一层有两个形态：交互式 CLI 和面向 Agent 宿主的 MCP stdio 服务。它们都不做业务判断，只负责把外部请求转换成 `ControlHandle` 能理解的调用。`src/main.rs` 的 `dispatch` 在启动日志和 AppKit 之前处理 `mcp --print-config`，因此“打印配置”不会初始化桌面、不会读取凭据，也不会申请任何系统权限；真正启动 MCP 时，日志被限制在 stderr，stdout 只留给 JSON-RPC。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 典型失败 |
| --- | --- | --- | --- | --- |
| `deskdive run --text-only` | 有模型配置、不需要麦克风 | 命令行 `--prompt` 或 stdin 文本 | 文本流、状态事件；模型或本地注入作用于桌面 | 无可用显示时失败或按命令策略降级 |
| `deskdive run` | 有麦克风且配置了语音模型 | 语音 PCM、屏幕帧、文本 | 语音回复、字幕、桌面动作 | 语音或模型错误会转入 `Paused` |
| `deskdive mcp` | 宿主通过 stdio 启动 | 一行一个 JSON-RPC 请求 | `tools/list`、`tools/call` 的响应；桌面副作用经 `Owner` | 被 `Paused`、`Reviewing` 等状态阻断 |
| `deskdive run --headless` | 无显示或明确不接管桌面 | 文本命令 | 只有对话与工具发现，没有抓屏与注入 | 需要桌面动作时返回不可用 |
| `deskdive mcp --print-config` | 只想拿配置片段 | 无 | 一段 JSON 配置，含可执行文件绝对路径 | 不产生桌面副作用 |

MCP 只暴露六个工具：`desktop_observe`、`desktop_act`、`overlay_annotate`、`session_status`、`session_resume`、`session_stop`。这里有一个容易忽略的协议细节：通知没有 `id`，`frame` 遇到无 `id` 的包会直接返回 `None`，即**不会执行任何即发即忘的修改操作**；同时 `initialize` 会接受 `2024-11-05`、`2025-03-26`、`2025-06-18` 等协议版本，不在列表中的版本回退到 `2025-11-25`。这与 MCP 规范中“工具调用是请求、结果通过 `content` 返回”的基本形态一致，[MCP 工具规范](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)也要求服务端校验所有工具输入。

更关键的是“慢动作执行期间，停止请求不能排在它后面”。MCP 读取循环因此做了一件看似很小、实际很重要的事：普通请求按顺序执行，但读到 `session_stop` 时会尝试在同一条管道上立即交给 `Owner`，而不是等当前动作或抓屏结束。

```mermaid
flowchart TD
    accTitle: MCP 单管道上的请求排队与停止抢占
    A([读取一行]):::entry --> B[解码为帧]:::core --> C[等待当前帧响应]:::core
    C --> D{读到停止请求}:::core
    D -->|否| F[压入队列等待]:::store
    D -->|是| E[同管道立即停止]:::warn
    E --> G([写回响应]):::ok
    F --> C
```

`src/mcp.rs` 中的 `serve_rw`（节选，注释已翻译并补充）：

```rust
// 普通请求与响应保持顺序；但停止必须能在慢动作占着同一管道时到达 Owner。
let active = frame(&control, packet);
tokio::pin!(active);
let response = loop {
    tokio::select! {
        biased;
        response = &mut active => break response,
        read = reader.read_until(b'\n', &mut line), if !eof && queued.len() < 32 => {
            if read? == 0 { eof = true; continue; }
            let mut next = decode(&mut line);
            // 只对停止请求走直通路径；队列里已经有 resume 时不越过它。
            if next.calls("session_stop")
                && !matches!(
                    control.status().await?.state,
                    SessionState::Paused | SessionState::Terminated | SessionState::Editing
                )
                && !queued.iter().any(|r| r.calls("session_resume"))
            {
                let Some(reply) = frame(&control, next).await else { continue; };
                next = Packet::Response(reply);
            }
            queued.push_back(next);
        }
    }
};
```

这段逻辑保障了两件事：**普通调用保持请求顺序**，不会因为一个快速返回的响应而打乱前一个请求的写入；**停止是唯一被允许插队的请求**，但 `session_resume` 已经在队列里时，停止不会越过它，以免出现“先恢复又立即停止”的顺序歧义。代价是 `desktop_act` 等长动作期间，客户端线程仍会读取并暂存最多 32 个包；队列满时停止请求也要等，这是为有界内存做的取舍。

另一个值得照搬的做法是截图响应的细节。`screenshot` 返回 `content` 里的文本元数据和图片块，但**有意不返回** `structuredContent`，因为像 Codex CLI 这类宿主在拿到结构化结果时可能丢掉同级的图片块。这不属于 MCP 协议规范的要求，而是实现方针对客户端行为的兼容性选择；如果读者要迁移到自己的 MCP 服务，应把“图片块优先”写成协议测试。

**组件设计与实践**：核心设计是“入口只做传输，不做状态判断”；必须保持的不变量是 stdout 只承载协议、通知绝不执行副作用、停止请求拥有受控的插队权。可迁移实践是给长动作通道加一条受控的低延迟控制路径：适用条件是存在耗时超过客户端超时的工具，代价是协议层要额外处理消息顺序，更简单的替代是让客户端断开连接；最小契约是控制请求与普通请求走不同队列，且队列之间有明确优先级；边界测试是“慢动作未返回时在同一个管道写入 stop”，预期 stop 先收到响应、慢动作结果不再执行。

### 子系统二：会话控制

`Owner` 是整套系统的“大脑干”：它不决定点哪里，但决定哪个提案可以在什么时候改变状态。它的主循环用 `tokio::select!` 同时监听截止时间、物理输入、HUD 事件、控制消息、播放任务、当前 `job`、语音流、Brain 流和请求通道。其中请求通道的使能条件是 `self.job.is_none()`，因此**同一时刻最多只有一个在途工作**；控制消息则始终可收，`Stop`、`Confirm`、`Cancel` 才能在长动作期间生效。

动作准入的判定顺序是：先校验版本，再检查桌面能力，再过重复动作闸门，最后判断是否需要进入确认门。下图省略了重复动作闸门，只保留对状态有决定作用的分支。

```mermaid
flowchart TD
    accTitle: 动作进入 Owner 前的准入判定
    S([提交动作]):::entry --> A{版本匹配}:::core
    A -->|否| X([返回 Nack]):::danger
    A -->|是| B{具备输入能力}:::core
    B -->|否| X
    B -->|是| C{需要人工确认}:::core
    C -->|是| R[[冻结为 Reviewing]]:::warn
    C -->|否| E[串行执行工作]:::ok
```

`src/control/owner.rs` 中的 `Owner::reject`（节选，注释为讲解补充）：

```rust
fn reject(&self, envelope: &Envelope, update: &Update) -> Option<Result<ResultMsg, ControlError>> {
    let status = &self.status;
    // 会话或代际不匹配：旧请求只能被拒绝，不能产生任何副作用。
    if envelope.session_id != status.session_id
        || envelope.generation_id != status.generation_id
    {
        return Some(Ok(self.nack("Stale session or generation")));
    }
    // 场景修订必须与当前一致；SceneDelta 还要求它自己的基线版本也一致。
    if envelope.scene_revision != status.scene_revision
        || matches!(update, Update::SceneDelta { base_revision, .. } if *base_revision != status.scene_revision)
    {
        return Some(Ok(self.nack("Stale scene revision")));
    }
    if envelope.observation_id.is_some() && envelope.observation_id != status.observation_id {
        return Some(Ok(self.nack("Stale observation")));
    }
    // 暂停、终止、编辑、评审期间不接收新动作，但 Stop 永远放行。
    if blocked(status.state) && !matches!(update, Update::Ready(Action::Stop)) {
        return Some(Err(ControlError::Blocked(status.state)));
    }
    None
}
```

这段函数是典型的“先拒绝、后副作用”结构。`reject` 的返回值不是布尔值而是 `Result<ResultMsg, ControlError>`：版本不匹配是正常的协议拒绝（返回 `Nack`，不破坏会话），而状态阻断是错误（返回 `Blocked`，由传输层决定如何呈现）。在 `submit` 中，如果桌面没有 `input_injection` 能力，所有“作用于桌面”的更新都会在进入确认门或 Motor 之前被拒绝；`acts_on_desktop` 是穷举匹配，新增一种 `Update` 时编译器会强制作者决定它算不算桌面动作。

`Work` 是具体执行者：它先取 `before`（复用上一次观察，否则重新抓屏），再把动作交给 Motor 或桌面原语，最后用 `after` 重新抓屏并交给 Verify。这里有两个小但重要的边界：`after()` 先执行 `self.last = None`，所以抓屏失败时旧帧不会继续冒充新帧；`apply()` 在发起原语之前 `yield_now()`，给已经到达的接管事件一个抢占机会。`Owner` 和 `Work` 的组合关系可以用时序图理解。

```mermaid
sequenceDiagram
    accTitle: 文本命令从 CLI 到动作校验的完整成功链路
    box 本机进程
        participant UI as CLI 交互
        participant O as Owner
        participant B as Brain 适配器
        participant M as Motor
        participant D as Desktop
        participant V as Verify
    end
    UI->>O: command 文本
    O->>D: 隐藏 HUD 并抓屏
    D-->>O: Observation 与编号
    O->>B: Text 与 Observation
    B-->>O: BrainEvent Update
    O->>M: MotorGoal 查询目标
    M-->>O: Target 点与边界
    O->>D: apply 原始动作
    D-->>O: Receipt
    O->>D: after 抓取新画面
    D-->>O: Observation 新编号
    O->>V: Check before after
    V-->>O: Verdict
    O-->>B: ToolResult
    O-->>UI: SessionEvent 状态
```

`src/control/work.rs` 中的 `Work::execute` 尾部（节选，注释为讲解补充）：

```rust
// 动作成功后必须重新抓屏；失败时把“动作已执行”与抓屏错误一起返回，而不是沿用旧帧。
let after = match self.after().await {
    Ok(frame) => frame,
    Err(failure) => return Ok(failure),
};
let observation_id = after.observation_id;
let check = Check {
    before,
    after,
    expected_effect: effect,
    predicate,
    stop_condition: None,
};
let verdict = self.wait(self.verify.assess(self.ctx.clone(), check)).await?;
Ok(ResultMsg::Verified(Evidence {
    observation_id,
    verdict,
    elapsed: started_at.elapsed(),
}))
```

**Owner 与 Work 的设计与实践**：核心设计是“单写入者 + 单在途工作 + 先版本校验后执行”；不变量是 ==中断时先退休代际，再排空当前工作，再释放输入==，从而保证旧工作无法在后续代际里补发一次点击。可迁移实践是把异步任务的生命周期绑定到“代际”而不是线程：适用条件是多个入口共享一台物理设备或一个状态机，代价是取消时要做资源回收，更简单的替代是每来一个请求就新建子进程；最小契约是每个任务持有不可变的代际号，提交前比对，取消时递增；边界测试是“旧任务晚于新任务返回”，预期旧写入被拒绝且目标状态保持新任务的值。

#### Gate 与 Review：把危险动作交给本机确认

`gate::classify` 的输入是一个 `Update`，输出只有三种：允许、进入确认、直接拒绝。它检查的不是屏幕像素，而是**动作的可读标签和命令文本**：按键看是否包含删除键或带修饰键的回车，文本看 shell 命令词，点击/拖动看 `Target::Query(label)` 中的词，语义动作看意图、目标与预期效果的组合。这个设计把“判断是否危险”从模型里拿走，放到一个可测试、可解释的本地函数中。

```mermaid
flowchart TD
    accTitle: 哪些动作会进入人工确认门
    A([候选动作]):::entry --> B{动作来源}:::core
    B -->|按键| C[删除键或组合回车]:::core
    B -->|文本| D[含删除类命令行词]:::core
    B -->|语义动作| E[意图或效果含高危词]:::core
    C --> F{命中规则}:::core
    D --> F
    E --> F
    F -->|是| G[[进入 Reviewing]]:::warn
    F -->|否| H([直接执行]):::ok
```

进入 `Reviewing` 后，系统不是简单地把提案挂在内存里等按钮，而是先释放所有合成输入，再展示带倒计时的摘要。默认 `review_timeout` 是 10 秒；截止时间由主循环和 HUD 的倒计时共同约束，超时、取消、确认后的画面漂移都会清掉这次提案。下图展示确认路径上的关键动作，任何一条失败路径都会回到“丢弃并暂停”。

```mermaid
flowchart TD
    accTitle: 人工确认门的进入、重检与退出
    A([进入 Reviewing]):::entry --> B[释放全部合成输入]:::core
    B --> C[展示摘要与倒计时]:::core
    C --> D{用户选择}:::core
    D -->|确认| E[抓取新画面重检]:::core
    D -->|取消| X([丢弃并暂停]):::danger
    D -->|超时| X
    E --> F{画面未漂移}:::core
    F -->|是| G([执行原动作]):::ok
    F -->|否| X
```

`src/control/gate.rs` 中的 `recheck`（节选，注释已翻译）：

```rust
pub(super) fn recheck(before: &Observation, after: &Observation) -> Gate {
    // 冻结的观察没有元素身份。要求焦点、显示器布局和画面一致，
    // 只允许小幅的逐通道抓屏噪声；人的指针可以在确认期间自由移动。
    const MAX_CHANNEL_DRIFT: u8 = 8;
    if before.bounds != after.bounds
        || before.monitors != after.monitors
        || before.active_window != after.active_window
        || before.frame.dimensions() != after.frame.dimensions()
        || (before.frame != after.frame
            && before.frame.as_raw().iter()
                .zip(after.frame.as_raw())
                .any(|(a, b)| a.abs_diff(*b) > MAX_CHANNEL_DRIFT))
    {
        Gate::Block(crate::ui_copy::ERR_DRIFT_CANCELLED.into())
    } else {
        Gate::Allow
    }
}
```

确认入口 `confirm_review` 首先检查 `review_id` 与当前 `pending` 一致，且没有在途 `job`；随后锁住 `work.last` 作为基线，重新抓屏并调用 `recheck`。只有 `Gate::Allow` 且在截止时间内，它才把状态切回 `Running` 并执行原提案；否则返回 `Failed` 并转入 `Paused`。测试 `changing_the_focus_or_target_pixels_blocks_confirm_and_discards_the_proposal` 验证了两个方向：窗口焦点变化和像素变化都会让确认失败，且不会调用任何桌面原语；测试 `timeout_does_not_execute_and_late_confirmation_cannot_revive_review` 还验证了超时后的迟到确认无法让旧提案复活。

::warning[评审门是行为护栏，不是权限沙箱。它按标签和命令词做启发式判断，既可能误报（按钮叫 “Send” 就被拦），也可能漏报（不常见措辞的破坏性操作）。不要把“通过评审”当作操作系统级的安全授权。]

`Owner` 还有一个与安全门配合的**重复动作闸门** `RepeatGuard`：来自 Brain 的相同桌面动作（`Click` 的点在归一化坐标中绝对差不超过 0.008 即视为相同），连续出现到第 4 次会被拒绝；直接来自桌面提交的请求不经过这层限制，新命令开始时会重置计数。这个阈值和容差写在 `src/control/gate.rs` 顶部的常量里，测试 `fourth_brain_click_or_text_is_blocked_and_a_different_action_can_execute` 覆盖了第 4 次拦截与换动作放行。

**组件设计与实践**：核心设计是“危险判断本地化、确认入口单一化、确认后重检”；不变量是 ==一个提案只能由与它匹配的 review_id 确认，且确认不等于直接执行==。可迁移实践是在任何“人工智能生成、会影响外部世界”的系统里，把确认做成状态机的一部分而不是 UI 弹窗：适用条件是动作不可撤销或代价高，代价是增加一次重检与人工等待，更简单的替代是只做静态白名单；最小契约是提案包含基线观察、确认时重新取证、过期或漂移即作废；边界测试是“确认前把目标窗口切走”，预期执行被拒绝、会话进入暂停而不是继续点击。

**子系统二的设计与实践**：`Owner`、`Gate`、`Review` 三者的分工是“调度权、判定权、确认权”分离：`Owner` 决定谁在什么代际执行，`Gate` 决定哪些动作需要确认，`Review` 决定确认是否仍然成立。它们共同保证的是没有“绕过 Owner 的第二条桌面路径”；设计理念是用集中式状态机换掉分布式竞态，代价是吞吐量受限、单步延迟线性叠加。可迁移到需要安全控制的外部设备或资金操作：适用条件是状态变更不可撤销；代价是单点串行化和更多状态；更简单的替代是乐观并发加幂等重试；最小实现要保留“提案—确认—重检—执行”的四段契约，并用“旧提案在确认前目标变化”验证其被丢弃。

### 子系统三：模型适配

模型层有三个角色，接口都很窄：`Brain` 负责把输入流变成 `BrainEvent`，`Motor` 负责把目标变成点或连续指针样本，`Verify` 负责判断执行效果。`ModelBundle` 在 `src/models/routing.rs` 中一次性持有四个 `Arc<dyn ...>` 与一组 `ModelCapabilities`；`build_models` 对 `routing` 里引用的每个 profile 只构建一次，所以一个 `routing.brain` 和 `routing.speech` 指向同一个 `gemini-live` profile 时，实际拿到的是同一个网关实例。

#### Brain：工具调用只从完整批次产生

`Chat` 适配器并没有把模型输出的每个片段都变成动作。它先按 SSE/NDJSON 流累积文本和 `tool_calls`，等到一个完整回复结束后，把整批调用转成 `Update`，并在发布前检查两件事：每个调用 ID 非空且不重复；每个调用的参数都能通过对应工具的反序列化与范围校验。这样，模型流中途断开时，不会留下半截“点击”或“输入文本”被执行。

```mermaid
flowchart TD
    accTitle: 模型流到动作事件的整批校验
    A([模型流]):::entry --> B[聚合文本与工具调用]:::core
    B --> C{本轮完成}:::core
    C -->|否| B
    C -->|是| D[按索引整批校验参数]:::core
    D -->|失败| X([协议错误]):::danger
    D -->|通过| E[写入 Envelope 事件]:::ok
    E --> F[交给 Owner 准入]:::async
```

`src/models/brain/chat.rs` 中的 `Chat::respond`（节选，注释已翻译并补充）：

```rust
// 在发布任何动作之前先校验整批调用；序列化顺序由调用索引决定，而不是网络片段顺序。
let calls: Vec<Call> = reply.calls.into_values().collect();
let mut updates = Vec::<Update>::new();
for (index, call) in calls.iter().enumerate() {
    // 空 ID 或重复 ID 都视为协议错误，避免两个工具结果互相顶替。
    if call.id.is_empty() || calls[..index].iter().any(|prior| prior.id == call.id) {
        return Err(invalid_response());
    }
    updates.push(tools::update(&call.name, call.args()?)?);
}
history.scene = scene;
history.messages.extend(turn);
history.messages.push(assistant);
history.pending = calls;
history.results.clear();
if history.pending.is_empty() {
    history.completed = history.messages.len();
    events.emit(BrainEvent::Finished).await?;
} else {
    for (call, update) in history.pending.iter().zip(updates) {
        events
            .emit(history.scene.event(ctx, &mut history.seq, call.id.clone(), update))
            .await?;
    }
}
```

`tools::update` 和 `tools::validated` 是第二道过滤：工具名必须属于内置集合；`Target::Point` 必须在 `[0,1]` 内；`Click` 的 `count` 必须大于 0；`Drag` 的两个端点都必须是合法目标；为空或超界的点会返回 `ModelError::Protocol`。每个 `Update` 都被包装成带 `observation_id` 和 `scene_revision` 的 `Envelope`，因此 Brain 即使把旧画面上的点发回来，也过不了 `Owner::reject`。

不同协议族的差异主要收敛在 `Protocol` 枚举与 `absorb` 函数里：`OpenAI`、`DeepSeek`、`Anthropic`、`Ollama` 各自处理流式工具调用和图片附加方式。`Gemini Live` 则走单独的双工 WebSocket：它把屏幕帧按约 1 秒的间隔编码成 JPEG 发送，麦克风音频以 16 kHz PCM 上行、24 kHz PCM 下行，并用 `EchoGate` 根据播放时间区间过滤麦克风回声；语音工具调用的声明与 Chat 复用同一份 `tools::declarations()`。

**Brain 的设计与实践**：核心设计是“模型只产出完整、可校验的候选动作，版本由适配器补齐”；不变量是 ==半截工具调用、重复调用 ID、越界坐标都不能变成 `Update` 事件==。可迁移实践是把“模型输出解析”与“工具执行”之间的边界做成纯函数并做全量校验：适用条件是模型协议多样或可能流式中断，代价是需要为每种协议写适配器，更简单的替代是只用单一供应商 SDK；最小契约是工具参数必须能反序列化到枚举、动作批次必须先校验后发布；边界测试是“流式响应在参数中途断开”，预期不会产生任何动作事件。

#### Motor 与 Verify：把点和判定都变成可检查的产物

`Motor` 处理两类目标：`Target::Point` 是模型已经归一化好的坐标，`Target::Query` 则可能需要视觉定位服务。`direct` profile 不做视觉定位，只接受显式 `bounds` 查询或点坐标；`openai-grounding` 把查询和截图交给兼容 OpenAI Chat 的定位服务；`vla-msgpack` 连接 Dexter 的 v106 WebSocket，先做协议版本、控制频率、动作表形状和视图尺寸的握手，再按时间偏移回放指针轨迹。下图展示一个 `Query` 如何变成原帧上的点。

```mermaid
flowchart TD
    accTitle: 目标查询如何变成原帧上的点
    A([Target 目标]):::entry --> B{目标形态}:::core
    B -->|Point| C[校验并直接使用]:::core
    B -->|Query| D{是显式 bounds}:::core
    D -->|是| E[换算中心点归一化]:::core
    D -->|否| F[调用视觉定位服务]:::external
    F -->|未找到| X([TargetNotFound]):::danger
    F -->|找到| G[返回点和边界]:::ok
    C --> G
    E --> G
```

`src/models/motor/mod.rs` 中的 `Grounder::locate`（节选，注释已翻译）：

```rust
// 拖拽的两个端点都必须在同一帧上解析成功，之后才发布事件。
let mut events = Vec::with_capacity(targets.len() + 1);
for target in targets {
    let (point, bounds) = match target {
        Target::Point(p) if valid_point(p) => (p, None),
        Target::Point(_) => {
            return Err(ModelError::Config("Invalid normalized point".into()));
        }
        Target::Query(query) => {
            if let Ok(ExplicitBounds { bounds }) = serde_json::from_str(&query) {
                // 显式 bounds 以虚拟桌面像素给出，中心点换算回归一化坐标。
                (center(bounds, obs.bounds)?, Some(bounds))
            } else if let Some(client) = &self.0 {
                let Some(location) = grounding::locate(client, &obs, &query).await? else {
                    return Ok(missing());
                };
                location
            } else {
                return Ok(missing());
            }
        }
    };
    events.push(MotorEvent::Target {
        observation_id: obs.observation_id,
        point,
        bounds,
    });
}
```

对于 Dexter，`drive` 会把 Motor 产出的 `Samples` 按时间戳回放为 `Move`、`Press`、`Release`、`Scroll` 原语，并在应用前检查样本的 `offset` 是否单调、点是否合法、`observation_id` 是否仍属于当前帧。若是 `Locate` 目标，则只绘制标记，不注入输入；代码里对此有显式错误：“Locate cannot inject input”。这保证了“查看/标注”与“操作”在接口层的可区分性。

`Verify` 是最后一道可观察性检查。`verify.os` 只接受本地可判定的谓词：`WindowTitleContains`、`FocusChanged`、`ClipboardMatches`（比较两个本地摘要），以及配置了 `verify_roi` 时的局部像素哈希变化；没有谓词也没有 ROI 时返回 `Uncertain`，不会凭空给“成功”。`os_then_vlx` 与 `systemone` 才在本地证据不足时调用视觉验证服务，且只发送前后截图和问题文本，不发送 `Check` 里的 OS 元数据或剪贴板摘要。下表对比几种策略的适用面。

| 验证策略 | 输入依据 | 何时调用外部服务 | 可观察结果 | 边界 |
| --- | --- | --- | --- | --- |
| `os` | 活动窗口、焦点、剪贴板摘要、可选 ROI | 从不 | `Confirmed`、`Contradicted` 或 `Uncertain` | 需要调用方给出谓词或 ROI |
| `os_then_vlx` | 先尝试上述本地谓词 | 本地为 `Uncertain` 时 | 本地结论或模型概率阈值结论 | 视觉模型只看到前后帧，不掌握元素身份 |
| `systemone` | 前后截图与预期效果问题 | 每次检查 | 0 到 1 的 effect/stop 概率 | 需要本地 worker 或网关 |
| `cloud-verify` | 前后截图与提示词 | 每次检查 | JSON verdict 与理由 | 依赖云端兼容端点 |

**Motor 与 Verify 的设计与实践**：核心设计是“所有外部定位和判定都产出显式坐标或枚举结果，让上层能做边界检查”；不变量是 ==没有合法观察编号的目标不能注入输入，无法证明成功的检查不能报成功==。可迁移实践是给视觉/模型输出加一层“形状校验 + 坐标系换算 + 结果枚举”：适用条件是输入来自非确定性模型，代价是多一次解析和可能的重试，更简单的替代是只接受固定模板的动作；最小契约是每个定位结果自带 `observation_id`，每个验证结果只有三态；边界测试是把 `Point` 设为 `(1.2, 0.5)` 或让视觉定位返回空，预期协议错误或 `TargetNotFound`，而不是点击到屏幕边缘。

**子系统三的设计与实践**：Brain、Motor、Verify 的分工是“提出意图、落实坐标、检查效果”；共同保证的是模型侧错误只能在“提案”层被拒绝，不能直接污染桌面状态。设计理念是把模型能力做成可热替换的 profile，代价是接口层需要为不同协议保持语义一致，且验证策略需要按场景选择。可迁移到任何“慢模型 + 快外部设备”的系统：适用条件是多模型来源与不同推理延迟，代价是多一层适配与校验，更简单的替代是绑定单一模型；最小实现要保留“角色 trait + 能力位 + 版本化事件”的三件套，并用“模型在旧观察上返回坐标”验证它被拒绝。

### 子系统四：本机执行与 HUD

这一层决定动作是否能安全地落到真实桌面。`DesktopBackend` 是平台无关的输入输出边界：`observe` 返回带编号的 `Observation`，`apply` 接收原语执行注入，`events` 提供物理输入流，`release_all_inputs` 负责兜底释放。`Driver` 把平台相关操作限制在像素坐标和底层事件上，`DesktopCore` 则统一负责观察历史、动作串行化和输入生命周期。HUD 是另一条独立边界：`Overlay` 只接受 `Scene`，只向 `Owner` 发回预定义的 `OverlayEvent`，不持有任何业务状态。

```mermaid
flowchart TD
    accTitle: 本机执行与 HUD 的职责边界
    OWNER[Control Owner]:::core
    CAP[桌面抓屏]:::core
    INJ[桌面注入]:::core
    EVT[物理输入事件]:::core
    HIDE[隐藏与恢复]:::core
    PILL[Pill 交互]:::core
    OWNER --> CAP
    OWNER --> INJ
    OWNER --> HIDE
    OWNER --> PILL
    EVT -.-> OWNER
    HIDE -.->|门控抓屏| CAP
```

`Observation` 里的坐标是归一化坐标，`DesktopBackend` 的 `Primitive` 却作用于真实桌面像素，二者的绑定靠观察编号和原始帧边界。`CoordinateMapper` 与 `NormPoint::to_pixel` 的换算端点包含首尾像素，即 `x=0` 对应第一列，`x=1` 对应最后一列；这避免了“缩略图边缘差一个像素”的偏移。`observe` 会把原始帧存入最多 16 条的历史队列，并按显示器布局过滤，所以显示器布局变化后旧 `observation_id` 会直接失效。下图展示从编号到注入的生命周期。

```mermaid
flowchart TD
    accTitle: 观察编号如何约束坐标与输入生命周期
    A([Observation 编号]):::entry --> B{仍在历史窗口中}:::core
    B -->|否| X([返回错误]):::danger
    B -->|是| C[按原帧边界换算像素]:::core
    C --> D[加锁串行注入]:::core
    D --> E{动作成功}:::core
    E -->|是| F[记录回执并返回]:::ok
    E -->|否| G[释放全部持有输入]:::warn
    G --> X
```

`src/desktop/driver.rs` 中的 `DesktopCore::resolve` 与 `apply` 尾部（节选，注释为讲解补充）：

```rust
fn resolve(&self, id: u64, monitors: &[MonitorInfo]) -> Result<Rect, DesktopError> {
    let mut history = self.history.lock().unwrap();
    // 显示器布局一旦变化，旧观察就不再是合法坐标基准。
    history.retain(|o| o.monitors == monitors);
    history
        .iter()
        .find(|o| o.observation_id == id)
        .map(|o| o.bounds)
        .ok_or(DesktopError::StaleObservation(id))
}
```

```rust
let _serial = core.actions.lock().await;
let started_at = Instant::now();
let mut action = Action { driver: self, token, interrupted, armed: true };
let result = action.run(observation_id, &primitive).await;
action.armed = false;
if let Err(e) = result {
    // 失败或取消时补发释放，避免按键或鼠标卡在按下状态。
    core.release(self)?;
    return Err(e);
}
self.record(primitive);
Ok(Receipt { observation_id, started_at, completed_at: Instant::now() })
```

这里的几个不变量决定了许多故障不会发生：同一时刻只有一个 `apply` 能拿到 `actions` 锁；`Action` 持有本次动作开始前的 `interrupted` 令牌，`release_all_inputs` 会取消它；任何错误路径都会调用 `core.release`，而 `Action` 的 `Drop` 在 `armed` 为真时也会释放，覆盖了拖动中途任务被丢弃的情况。释放按按压的逆序进行，单个释放失败不会阻止其他键或按钮继续释放，失败的条目仍留在持有集合中以供下次重试。

平台差异主要体现在抓屏与注入的实现上。Linux X11 的 `X11Desktop` 用一条独立的 X 连接抓屏，抓屏优先尝试 MIT-SHM 1.2 的共享内存段并通过返回的 fd 读取，失败时退回 `get_image` 并 detach 旧段；输入注入能力由 XTEST 查询决定，物理输入监控由 XInput2 决定，每类事件订阅者有自己的连接。Linux 原生 Wayland 是 feature-gated 路径：README 说明它可以抓屏（wlroots 下用 `grim`，KDE 下用 ScreenShot2），但暂时不能移动鼠标或按键，也没有 HUD；因此这类会话只会得到 `capture=true`、`input_injection=false` 的能力组合，`Owner` 会拒绝所有 `acts_on_desktop` 更新。Windows/macOS 的实现文件存在于仓库，但本文没有逐行核验全部平台分支，材料未说明它们在不同 DPI、窗口管理器或权限模型下的边界行为。

HUD 侧最需要理解的是**窗口可见性、点击穿透与抓屏互斥**三件事。X11 实现创建了两个 `override_redirect` 的 ARGB 窗口：画布窗口通过 `shape` 把 `ShapeInput` 设为空，因此完全点击穿透且永远不接受焦点；Pill 是另一个窗口，只有它接收按钮和键盘事件，而且只进入编辑状态时才主动拿焦点。`Hud` 在专用 OS 线程上以约 8 ms 的超时轮询输入，每次处理请求前先结算点击，确保点击命中解析的是“用户当时看到的场景”，而不是交换评审号或隐藏窗口后的新场景；`ConfirmClicked` 与 `CancelClicked` 还经过 `answered` 去重，避免用户双击同一个确认按钮触发两次执行。

**Desktop 与 HUD 的设计与实践**：核心设计是“观察编号绑定坐标、桌面动作串行化、按住输入集中登记并在异常路径释放”；不变量是 ==一次 `apply` 不能和另一次 `apply` 并发，失败后不能留下按下状态==。可迁移实践是在任何会发“按下/移动/释放”序列的自动化底座中，把释放做成 RAII 或等效的兜底逻辑：适用条件是动作可能被超时、取消或外部事件打断，代价是需要维护输入持有集合，更简单的替代是每个动作拆成独立短连接；最小契约是每个动作绑定观察版本、异常必须释放、并发必须串行；边界测试是“拖动中途取消”，预期 `Release` 被补发且目标控件没有停在按下状态。

**子系统四的设计与实践**：Desktop 与 Overlay 的分工是“桌面层保证物理动作可解释，HUD 保证人工控制可见且可操作”；共同保证的是抓屏画面与用户看到的屏幕一致，确认与急停不会因为窗口遮挡或输入抓取而失效。设计理念是把 HUD 当成一个受控输入设备而不是业务状态机，代价是要处理平台窗口系统的差异，简单替代是使用系统级控件或纯文本终端；最小实现应保留“抓屏前后成对隐藏/恢复、观察编号校验、异常释放”三条契约，并用“抓屏后端报错后 HUD 仍恢复”验证隐藏计数配对。

## 核心运行链路

这一节沿用前文用例，把两条真实入口追到结果可见：第一条是从 CLI 输入文本指令、由本机 Brain 规划和执行的完整成功链；第二条是 MCP 先观察再提交 `Delete` 点击、被确认门拦住并由人确认的链路。最后用状态图收束所有入口共享的生命周期。

### 文本指令的成功链路

用户输入“把当前窗口里的名称改成 demo”，`interactive::run` 调用 `ControlHandle::command`；`Owner` 先把状态切到 `Running` 并启动抓屏，再把文本和 `Observation` 送进当前 Brain 流。Brain 的工具调用流返回一个 `click` 或 `text` 更新后，`Owner` 检查版本并启动 `Work`；`Work` 可能调用 Motor 把查询定位成点，随后让 Desktop 执行原语，再抓取 `after` 画面交给 Verify。整个过程中，UI 看到的文本来自 `SessionEvent::Text`，状态变化来自 `SessionEvent::State`，两者都只是广播给传输层，不反向写状态。

```mermaid
sequenceDiagram
    accTitle: 文本命令从 CLI 到动作校验的完整成功链路
    box 本机进程
        participant UI as CLI 交互
        participant O as Owner
        participant B as Brain 适配器
        participant M as Motor
        participant D as Desktop
        participant V as Verify
    end
    UI->>O: command 文本
    O->>D: 隐藏 HUD 并抓屏
    D-->>O: Observation 与编号
    O->>B: Text 与 Observation
    B-->>O: BrainEvent Update
    O->>M: MotorGoal 查询目标
    M-->>O: Target 点与边界
    O->>D: apply 原始动作
    D-->>O: Receipt
    O->>D: after 抓取新画面
    D-->>O: Observation 新编号
    O->>V: Check before after
    V-->>O: Verdict
    O-->>B: ToolResult
    O-->>UI: SessionEvent 状态
```

这条链路里，同步等待与异步交接的边界很清楚：`command` 与 `submit` 是异步请求，它们等待 `Owner` 返回 `Result` 或 `ResultMsg`；Brain 流通过通道持续向 `Owner` 推送事件，不是一次函数调用；`ToolResult` 又通过通道回到 Brain 的输入流，使同一个模型回合可以继续推理。`Work::execute` 的验证尾部（见上一节代码）只有在 `effect` 非空时才走到；纯等待、标注或只读检查不会触发 `Verify`，这也是“观察类动作不应该产生验证副作用”的实现方式。

::success[当 `Verify` 返回 `Confirmed` 或 `Contradicted` 时，调用方拿到的是 `ResultMsg::Verified`，其中包含 `after` 观察的编号；因此“执行结果”和“结果对应的画面”是绑定的。]

### MCP 观察、提交与本地确认

MCP 链路的关键是调用方拿到“等待确认”后，并不会在同一请求里等到最终执行结果。`Owner` 的 `propose` 会把 MCP 调用方的等待变成一个 `Nack`，随后 `mcp::call` 查看当前状态，如果存在 `review_id`，就把它包装成 `status: reviewing` 的工具结果返回。真正的人工确认是后续的 HUD 事件；执行完成后，MCP 没有服务端推送，调用方需要再调用 `session_status` 或 `desktop_observe` 读取结果。这一点来自当前实现的请求-响应结构，不是 MCP 规范的要求；如果要在自己的系统里实现“确认后回调”，需要额外的通知通道。

```mermaid
sequenceDiagram
    accTitle: MCP 观察、提交与本地确认的时序
    box 宿主侧
        participant C as MCP 客户端
    end
    box deskdive 进程
        participant S as MCP 服务
        participant O as Owner
        participant H as Overlay HUD
        participant D as Desktop
    end
    C->>S: tools/call observe
    S->>O: observe CaptureRequest
    O->>D: 抓屏并返回观察
    D-->>O: Observation
    O-->>S: Observation
    S-->>C: image 与 envelope
    C->>S: tools/call act
    S->>O: submit Envelope 与 Click
    O->>D: release_all_inputs
    O->>H: present Reviewing
    O-->>S: Nack 等待确认
    S-->>C: reviewing 与 review_id
    Note over H: 只有桌面点击能确认
    H->>O: ConfirmClicked review_id
    O->>D: 重检抓屏
    D-->>O: 新 Observation
    O->>O: recheck 画面
    alt 画面未漂移
        O->>D: apply 原动作
        O->>H: present Running
        Note over C: 原调用已返回，需再查状态
    else 画面漂移或过期
        O->>H: present Paused
        O->>O: 丢弃提案
    end
```

`src/control/owner/review.rs` 中的 `confirm_review`（节选，注释为讲解补充）：

```rust
pub(super) fn confirm_review(&mut self, id: u64, reply: Destination) {
    // 评审号不匹配，或前一个工作还没排空时，不允许确认。
    if self.status.review_id != Some(id) || self.job.is_some() {
        self.respond(
            reply,
            Err(ControlError::InvalidRequest("No matching review".into())),
        );
        return;
    }
    let mut work = self.work();
    let mut scene = self.scene();
    scene.pill = PillState::Running;
    self.job = Some(Box::pin(async move {
        let result = async {
            let before = work.last.clone().expect("review has a baseline");
            let after = work.capture(work.capture_request.clone()).await?;
            let gate = gate::recheck(&before, &after);
            if gate == Gate::Allow {
                work.wait(work.overlay.present(scene)).await?;
            }
            Ok(gate)
        }.await;
        (work, Completion::Rechecked(reply, result))
    }));
}
```

测试 `mcp_delete_requires_local_review_no_tool_can_confirm_or_bypass_it` 验证了 MCP 无法通过任何工具清除 `Reviewing`，测试 `review_frees_the_pointer_before_showing_the_prompt_and_requires_the_matching_id` 验证了“先释放指针，再展示确认”，并且错误评审号不能触发执行。测试 `changing_the_focus_or_target_pixels_blocks_confirm_and_discards_the_proposal` 则给出失败样例：焦点或目标像素发生变化时，`confirm_review` 返回 `Failed`、状态变为 `Paused`，不会调用桌面原语。

### 物理接管与失败路径

如果用户在执行拖动时移动鼠标超过死区，`DesktopBackend::events` 会产生一个物理 `InputEvent`；`Owner` 的输入分支检查 `source` 不是 `Synthetic`，再按事件类型判断是否构成接管。按键按下、超过死区的运动、非 HUD 上的按钮按下和非零滚动都会触发 `interrupt(Paused)`。这一路径与模型取消不同：它不会等待当前动作自然结束，而是取消当前代际令牌、排空并释放输入，然后向 HUD 推送 `Paused`。下图只保留物理接管这一条失败路径。

```mermaid
sequenceDiagram
    accTitle: 物理输入抢占如何中断在途拖动
    participant D as Desktop
    participant O as Owner
    participant W as 在途 Work
    participant H as Overlay HUD
    D-->>O: 物理 Motion 超过死区
    O->>W: 取消当前代际令牌
    O->>D: release_all_inputs
    D-->>O: 释放按钮与按键
    O->>H: present Paused
    Note over W: 旧结果到达时按代际拒绝
```

`src/control/owner.rs` 中的 `Owner::input` 尾部（节选，注释为讲解补充，省略了双击 Escape 分支）：

```rust
let takeover = match event.kind {
    InputKind::Key { pressed, .. } => pressed,
    // 仅在运行态把超过死区的物理移动视为接管；评审态需要用户走到确认按钮。
    InputKind::Motion { dx, dy } => {
        self.status.state == Running && dx.hypot(dy) > self.config.deadband_px
    }
    InputKind::Button { pressed, on_overlay, .. } => pressed && !on_overlay,
    InputKind::Scroll { delta } => delta != 0,
};
// 只有运行或确认状态会被物理输入打断；暂停态保持不动。
if takeover && matches!(self.status.state, Running | Reviewing) {
    let _ = self.interrupt(Paused).await;
}
```

默认死区是 6 像素，双击 Escape 的时间窗口是 400 ms；二者都在 `ControlConfig::default` 中给出。注意 `InputSource::Synthetic` 在函数开头就被忽略，这意味着自动化自己发出的输入不会触发“用户接管”，而 `Button` 事件里的 `on_overlay` 判断则保证用户在 HUD 上点的确认或取消不会被误判为抢占。

### 会话状态与状态矩阵

所有入口共享同一组 `SessionState`：`Ready`、`Listening`、`Running`、`Paused`、`Editing`、`Reviewing`、`Terminated`。状态图描述正常迁移与主要失败路径；随后状态矩阵补充每个状态的触发、约束和可执行操作。

```mermaid
stateDiagram-v2
    accTitle: 会话状态与超时、取消、恢复的边界
    [*] --> Ready
    Ready --> Listening: 打开麦克风
    Ready --> Running: 提交命令
    Listening --> Running: 识别到语音
    Running --> Reviewing: 危险动作
    Running --> Ready: 本轮结束
    Reviewing --> Running: 本地确认
    Reviewing --> Paused: 超时或取消
    Running --> Paused: 物理接管
    Running --> Editing: 打开编辑
    Editing --> Running: 提交命令
    Editing --> Paused: 取消编辑
    Paused --> Ready: 恢复
    Running --> Terminated: 双击 Esc
    Paused --> Terminated: Stop
    Terminated --> Ready: 显式恢复
    Terminated --> [*]: 进程退出
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `Ready` | 启动、恢复或本轮结束 | 允许提交普通动作；有语音能力时会自动进入 `Listening` | 命令、观察、提交动作；HUD 显示待命 |
| `Listening` | 音频输入可用且打开麦克风 | 监听语音，尚未有活动命令 | 语音或文本命令；无麦克风时不会进入 |
| `Running` | 收到命令或开始执行动作 | 最多一个在途 `job`；新提交排队、控制消息可插队 | 物理接管、Stop、双击 Escape、进入编辑 |
| `Reviewing` | 高危动作命中门禁 | 合成输入已释放，HUD 显示倒计时；MCP 调用被阻断 | 只有匹配 `review_id` 的确认或取消；超时自动取消 |
| `Paused` | 物理接管、超时、取消、模型或播放错误 | 不接受桌面动作；旧观察与场景修订失效，评审被清空 | `/resume` 或 `session_resume`、Stop |
| `Editing` | 用户打开 HUD 编辑器 | 不接收桌面动作；编辑内容由 HUD 本地收集 | 提交命令、取消编辑、恢复 |
| `Terminated` | 双击 Escape 或 Stop | 所有桌面工具被阻断；需要显式恢复才能继续 | `session_resume` 或 CLI `/resume` 后回到 `Ready`；退出进程 |

这张矩阵里有三个容易忽略的边界：`Reviewing` 不是“等模型继续想”，而是**确认期间不接收新的桌面提交**；`Paused` 与 `Terminated` 都会清空 `observation_id` 和评审状态，因此恢复后不能沿用旧提案；`Terminated` 不是不可逆的死亡状态，显式恢复会重新进入 `Ready`，而 HUD 本身没有从 `Terminated` 恢复的按钮，恢复入口在 CLI 或 MCP。这些细节如果实现反了，就会让“急停”变成“隐藏但不停止”。

## 关键机制与设计取舍

前面的组件和链路已经把主要行为拆开，这一节只保留四项最值得迁移的机制。每一项都先给出它解决的问题，再给图和源码，最后区分哪些是源码事实、哪些是可以合理推断的设计意图。

### 机制：单写入者与代际栅栏

**读图目标**：看清新命令如何让旧代际的迟到结果失效。下面的时序图只有四个参与者，重点是“代际递增发生在释放输入和排空旧工作之前”，以及旧事件只能收到 `Nack`。

```mermaid
sequenceDiagram
    accTitle: 新命令到达后旧代际的结果为何被拒绝
    participant U as 用户
    participant O as Owner
    participant B as 活跃模型流
    participant D as Desktop
    U->>O: 提交新命令
    O->>O: 取消令牌并递增代际
    O->>D: 释放全部输入
    B-->>O: 迟到 Update 带旧代际
    O-->>B: Nack 当前代际与修订
    O->>D: 以新代际执行
```

`src/control/owner.rs` 中的 `Owner::retire_generation` 与 `interrupt` 的一部分（节选，注释为讲解补充）：

```rust
fn retire_generation(&mut self) {
    self.repeats.reset();
    self.token.cancel();
    self.dialogue = None;
    self.speech = None;
    self.playback = None;
    self.token = CancellationToken::new();
    self.status.generation_id += 1;
}
```

```rust
// interrupt 先退休旧代际，再并行排空在途工作、释放输入、清空播放。
let job = self.job.take();
let (drained, released, flushed) = tokio::join!(
    async move {
        match job {
            Some(job) => Some(job.await.1),
            None => None,
        }
    },
    self.desktop.release_all_inputs(),
    async {
        if let Some(audio) = &self.audio {
            audio.flush_playback().await?;
        }
        Ok::<_, AudioError>(())
    }
);
```

源码事实：`retire_generation` 会取消当前令牌、丢弃 Brain 与 Speech 流、清空播放任务并递增 `generation_id`；`interrupt` 在递增代际之后，用 `tokio::join!` 同时排空当前 `job`、调用桌面层的 `release_all_inputs` 和清空音频播放。因为 `Work` 的 future 只由 `Owner` 轮询，取消令牌能阻止它在当前轮次之后继续发起新的注入；而排空 `job` 保证旧任务返回的 `Completion` 会被交给 `interrupt` 处理，而不是流到下一次提交。

设计推断：使用 `CancellationToken` 而不是直接 abort 任务，主要是为了让“取消后释放输入”有明确的代码路径可执行；`yield_now()` 则给已经排队的物理输入事件一个抢占窗口。这个取舍的代价是中断要等待当前原语的最坏情况，而不是立即丢弃；换来的是不会出现“取消后还按着左键”或“旧任务在下一个代际注入”的状态污染。==取消不是把任务扔掉，而是让旧代际失去写入资格，再把它清干净。==

**机制设计与实践**：可迁移的实践是“代际号随每个任务走、取消时先递增再回收”。适用条件是多个异步来源共享一个状态机或一个物理设备；代价是每次取消多一次排空等待；更简单的替代是请求级锁加超时；最小契约是每个入口持有不可变代际，入口处比对，取消时所有待处理结果都按当前代际重新校验；边界测试是让旧任务在新任务之后返回，预期旧结果得到 `Nack` 且新任务只执行一次。

### 机制：破坏性动作的本地评审门

**读图目标**：看清门禁如何把动作分成“直接执行”和“进入确认”，以及哪些输入会先被拒绝而不是进入人工确认。这里的判断全部基于动作文本和标签，不依赖模型置信度。

```mermaid
flowchart TD
    accTitle: 哪些动作会进入人工确认门
    A([候选动作]):::entry --> B{动作来源}:::core
    B -->|按键| C[删除键或组合回车]:::core
    B -->|文本| D[含删除类命令行词]:::core
    B -->|语义动作| E[意图或效果含高危词]:::core
    C --> F{命中规则}:::core
    D --> F
    E --> F
    F -->|是| G[[进入 Reviewing]]:::warn
    F -->|否| H([直接执行]):::ok
```

`src/control/gate.rs` 中的 `classify`（节选，注释已翻译并补充）：

```rust
pub(super) fn classify(update: &Update, review_id: u64, timeout: Duration) -> Gate {
    let review = match update {
        Update::Ready(Action::Key { chord }) => {
            // 空按键串直接拒绝；删除键、Backspace 或带修饰键的回车进入确认门。
            if chord.is_empty() || chord.iter().any(|k| k.trim().is_empty()) {
                return Gate::Block("Empty key chord".into());
            }
            let chord = chord.join("+").to_ascii_lowercase();
            chord.split(['+', ' ']).any(|key| {
                matches!(key, "delete" | "del" | "backspace")
                    || (matches!(key, "enter" | "return") && chord.contains('+'))
            })
        }
        Update::Ready(Action::Text(text)) => shell(text),
        Update::Ready(Action::Click { target: Target::Query(label), .. })
        | Update::Ready(Action::Drag { to: Target::Query(label), .. }) => destructive(label),
        Update::SemanticAction {
            intent,
            target,
            expected_effect,
        } => destructive(intent)
            || shell(target)
            || destructive(target)
            || destructive(expected_effect),
        _ => false,
    };
    if review {
        Gate::Review {
            review_id,
            deadline: Instant::now() + timeout,
        }
    } else {
        Gate::Allow
    }
}
```

源码事实：`shell` 按词拆分检查删除、权限、磁盘等命令词；`destructive` 检查删除、发送、提交、购买、支付、发布、授权等词；`SemanticAction` 会对四个字符串都做检查，因此即使意图写成普通的 `click`，只要 `expected_effect` 是 “Submit payment”，仍然会进入确认门。测试 `high_risk_expected_effect_requires_review_even_for_a_generic_button_label` 验证了这个行为，并确认此时 `MotorGoal` 队列为空，即动作尚未交给 Motor。

设计推断：把门禁放在 `Owner::submit` 之前、而不是放在模型提示词里，是为了让安全判定与模型无关：即使换了模型、换了协议或模型被提示注入，规则仍然成立。代价是规则会误报正常操作，比如任何包含 “Send” 的按钮标签都会要求确认；换来的是可预测性和可测试性。这个门禁也不是“所有危险都覆盖”的证明：它只检查有限词表，遇到任意文本输入或未知控件仍可能漏报，所以 ==人工确认是降低误操作概率的护栏，不是形式化安全证明==。

**机制设计与实践**：可迁移的实践是把不可撤销动作做成“状态门 + 基线观察 + 确认时重检”，而不是只在界面弹窗。适用条件是远程模型或自动化会触发支付、发送、删除等动作；代价是交互延迟和误报；更简单的替代是只读或模拟运行模式；最小契约是每个待确认提案带唯一 ID、截止时间和基线观察，确认只能由本地受信 UI 发出，确认后必须重新取证；边界测试是“确认期间把目标窗口切到另一个应用”，预期提案被丢弃且原动作不执行。

### 机制：抓屏与 HUD 的配对互斥

**读图目标**：看清一次抓屏为什么一定伴随隐藏和恢复，以及错误路径上恢复为什么不能省。下面的流程图把“隐藏、抓取、恢复”的顺序和返回值优先级画在一起。

```mermaid
flowchart TD
    accTitle: 抓屏前后的 HUD 隐藏与恢复配对
    A([抓屏请求]):::entry --> B[隐藏 HUD 并计数]:::core
    B --> C[桌面抓取]:::core
    C --> D[恢复 HUD]:::core
    D --> E{恢复成功}:::core
    E -->|否| X([返回错误]):::danger
    E -->|是| F{抓取成功}:::core
    F -->|是| Y([返回 Observation]):::ok
    F -->|否| X
```

`src/control/work.rs` 中的 `Work::capture`（节选，注释已翻译）：

```rust
pub async fn capture(&mut self, request: CaptureRequest) -> Result<Observation, ControlError> {
    if self.ctx.cancellation_token.is_cancelled() {
        return Err(ModelError::Cancelled.into());
    }
    let result = async {
        self.wait(self.overlay.hide_for_capture()).await?;
        self.wait(self.desktop.observe(request.clone())).await
    }
    .await;
    // 即使抓屏期间代际被取消，恢复也必须执行。
    let restored = self.overlay.restore_after_capture().await;
    let observation = result?;
    restored?;
    self.capture_request = request;
    self.last = Some(observation.clone());
    Ok(observation)
}
```

`src/overlay/native.rs` 中的 `Hud::request` 的 `Hide` 与 `Restore` 分支（节选，注释已翻译）：

```rust
Command::Hide => {
    // 平台若支持原生捕获排除，HUD 可以在抓屏时保持可见。
    if self.windows.capture_excluded()? {
        return Ok(());
    }
    if self.hidden == 0 && self.scene.is_some() {
        if self.editing {
            self.windows.set_editing(false)?;
        }
        self.windows.set_visible(false)?;
    }
    self.hidden += 1;
    Ok(())
}
Command::Restore => {
    if self.hidden == 1 && self.scene.is_some() {
        self.windows.set_visible(true)?;
        if self.editing {
            self.windows.set_editing(true)?;
        }
    }
    self.hidden = self.hidden.saturating_sub(1);
    Ok(())
}
```

源码事实：`Work::capture` 不把恢复放在 `result` 的成功分支里，而是无条件执行 `restore_after_capture`，再按“先检查抓屏结果、再检查恢复结果”的顺序返回错误；`Hud` 用 `hidden` 计数支持嵌套的隐藏请求，只有 `0 → 1` 才真正隐藏，只有 `1 → 0` 才重新显示；若平台报告 `capture_excluded()` 为真，`Hide` 直接返回且不增加计数，`Restore` 也不会做多余操作。X11 的 `Surfaces` 实现没有覆盖 `capture_excluded`，所以走的是隐藏/恢复路径；Windows 的实现返回自身的 `excluded` 标志。测试 `capture_excludes_the_hud_and_restores_even_after_a_backend_error` 验证了隐藏确实发生在抓屏前、恢复确实发生在后端报错之后。

设计推断：在 X11 上采用“隐藏再恢复”而不是“让合成器把窗口从抓屏中剔除”，主要是为了避免依赖合成器私有扩展，同时保持跨平台接口统一；代价是每次抓屏多两次 HUD 请求往返，且需要严格配对。由于所有 HUD 请求都经过同一条有序通道，即使调用方在超时后不再等待隐藏请求，隐藏与随后的恢复仍然按顺序执行；这让 `hidden` 计数不会因为调用方提前离开而泄漏。源码没有提供“抓屏期间用户点击 HUD”是否会被禁止的完整跨平台证明，材料未说明所有窗口管理器下的行为。

**机制设计与实践**：可迁移的实践是给“改变可见性/占用共享设备”的操作做**成对协议**，并用计数支持重入：适用条件是同屏渲染、录屏、测试夹具或任何会污染观察结果的自有 UI；代价是请求顺序和错误路径都要显式处理；更简单的替代是抓屏后裁剪掉已知区域；最小契约是隐藏与恢复必须一一配对、恢复必须走 `finally` 等价路径、计数只在边界跳变时变更；边界测试是“抓屏后端直接失败”，预期 HUD 仍然恢复可见且下一次抓屏不受影响。

### 机制：模型转录按代际裁剪

**读图目标**：看清模型侧为什么也要维护“代际”，以及切换命令或语音回合时不完整的工具交换如何被裁掉。这里的状态不在 `Owner`，而在每个 `Chat` 实例内部的 `Transcript`。

```mermaid
flowchart TD
    accTitle: 代际切换时模型转录的裁剪边界
    A([Brain 输入到达]):::entry --> B{代际是否变化}:::core
    B -->|更旧| X([返回取消]):::danger
    B -->|相同| G[继续当前转录]:::ok
    B -->|更新| C[裁回已完成消息边界]:::core
    C --> D[清空待处理调用与结果]:::core
    D --> E[重置观察编号与场景修订]:::core
    E --> F[接受新代际输入]:::ok
```

`src/models/brain/chat.rs` 中的 `Transcript::enter` 与 `tool_results`（节选，注释已翻译并补充）：

```rust
fn enter(&mut self, generation: u64) -> Result<(), ModelError> {
    if self.generation.is_some_and(|previous| previous > generation) {
        return Err(ModelError::Cancelled);
    }
    if self.generation != Some(generation) {
        // 接管后未回答的工具调用不再有效；不能把半截工具交换重放给模型。
        self.messages.truncate(self.completed);
        self.pending.clear();
        self.results.clear();
        self.generation = Some(generation);
        self.scene.observation_id = None;
        self.scene.revision = 0;
    }
    Ok(())
}
```

```rust
fn tool_results(
    &mut self,
    protocol: &Protocol,
    id: String,
    result: Value,
) -> Result<Option<Vec<Value>>, ModelError> {
    // 只接受“下一个待处理调用”的结果，乱序、重复或过期 ID 都视为协议错误。
    let next = self
        .pending
        .get(self.results.len())
        .filter(|call| call.id == id)
        .ok_or_else(|| ModelError::Protocol("Unexpected tool result".into()))?;
    let answer = match protocol {
        Protocol::Anthropic => {
            json!({"type":"tool_result","tool_use_id":next.id,"content":result.to_string()})
        }
        Protocol::Ollama => {
            json!({"role":"tool","tool_name":next.name,"content":result.to_string()})
        }
        _ => json!({"role":"tool","tool_call_id":next.id,"content":result.to_string()}),
    };
    if self.results.len() + 1 < self.pending.len() {
        self.results.push(answer);
        return Ok(None);
    }
    let mut answers = self.results.clone();
    answers.push(answer);
    Ok(Some(answers))
}
```

源码事实：`Chat` 由 `TranscriptStore` 按 `session_id` 保存转录，一个新的用户回合或工具结果批次会驱动 `respond`；`enter` 在代际比当前更旧时直接返回 `Cancelled`，在新代际到来时把消息列表截回上一次全部工具结果完成的边界，并清空 `pending`、`results` 和场景版本；`tool_results` 要求返回的顺序与 `pending` 严格一致，否则模型回合直接失败。`Chat` 类顶部的模块注释还说明，切换 provider 或 thinking 模式会创建新的客户端，因此不会混用不同协议的历史。

设计推断：裁剪策略选择“丢弃未完成的工具交换”而不是“补齐占位结果”，是因为未执行的工具调用在代际切换后可能已经指向错误窗口，补占位容易诱导模型继续旧路径；截断到 `completed` 能让下一轮从已知一致的历史开始。代价是用户会丢失上一轮未完成的上下文，模型也可能重复询问；换来的是不会把“按钮 A 的点击结果”错误地当成“按钮 B 的点击结果”喂给模型。源码没有在裁剪点补写“上一步被取消”的说明消息，材料未说明是否在其他 provider 适配器里做额外补偿。

**机制设计与实践**：可迁移的实践是让“对话记忆”也带版本，并在版本切换时跳到已提交的消息边界。适用条件是模型回合包含多个工具调用且外部状态可被用户打断；代价是上下文不连续、可能需要重新规划；更简单的替代是每次新代际清空全部历史；最小契约是只持久化已完成的消息块、待处理调用与结果分离存储、工具结果必须按调用 ID 与顺序匹配；边界测试是“旧代际的结果晚到”，预期被拒绝且新代际的转录从一致的边界开始。

## 实践建议与设计启示

要在自己的项目里复刻 DeskDive 的控制平面，不必先实现所有模型。最小可行顺序是：先把“抓屏 + 指针注入 + 版本化请求”做成一个单进程服务；再加“危险动作门 + 本地确认 + 重检”；随后接入一个 Brain 和一个 Motor；最后才做 HUD 与多平台。这个顺序保证每一步都有可测的状态边界，而不是先堆模型能力再补安全。

### 最小接入与部署边界

下面的部署图标出进程边界：MCP 宿主通过 stdio 与 `deskdive mcp` 通信；`deskdive` 把控制状态、桌面后端和 HUD 都放在同一个进程内，外部模型通过 HTTPS 或 WSS 访问；模型服务和本地 CUDA worker 不在该进程内，属于外部依赖。

```mermaid
flowchart TD
    accTitle: DeskDive 的最小接入与进程边界
    subgraph Host["宿主侧"]
        CLIENT([MCP 宿主]):::entry
    end
    subgraph Proc["deskdive 单进程"]
        MCP[stdio MCP 服务]:::core
        OWNER[Control Owner]:::core
        DESK[Desktop 后端]:::core
        HUD[Overlay HUD]:::core
    end
    subgraph Remote["外部模型"]
        API[HTTP 或 WSS 服务]:::external
    end
    CLIENT -->|stdio JSON-RPC| MCP
    MCP --> OWNER
    OWNER --> DESK
    OWNER --> HUD
    OWNER -->|HTTPS 或 WSS| API
```

仓库目录与运行组件的对应关系可以用下面的最小树理解；它不展开测试与平台实现，只标出接入时必须读的入口：

```text
src/
├── main.rs          CLI 参数与进程入口，mcp --print-config 在此短路
├── mcp.rs           stdio JSON-RPC，工具 schema 与错误码
├── control/         Owner、Gate、Work、Motion、HUD 事件处理
│   ├── owner.rs     单一状态所有者
│   ├── gate.rs      危险分类、重复动作限制、画面重检
│   └── work.rs      抓屏、执行、验证的单任务封装
├── models/          Brain、Motor、Verify、Speech 的 profile 路由
├── desktop/         X11、Win32、macOS、Wayland 抓屏与输入
├── overlay/         HUD 渲染、布局与平台窗口
└── audio/           麦克风采集与播放
```

一个最小可运行的接入配置如下。配置只引用环境变量名，不写明文密钥；`deskdive` 会从进程环境或 `~/.config/deskdive/env` 解析凭据。下面命令与字段均来自仓库 README 和 `deskdive.example.toml`，配置文件本身标注了注释用途：

```toml
[routing]
speech = "disabled"
brain = "fast"
motor = "direct"
verify = "os"

[profiles.fast]
adapter = "deepseek-chat"
model = "deepseek-chat"
thinking = false
api_key_env = "DEEPSEEK_API_KEY"
```

```bash
cargo install --locked --git https://github.com/lymvista/DeskDive
mkdir -p ~/.config/deskdive && chmod 700 ~/.config/deskdive
printf 'DEEPSEEK_API_KEY=...\n' > ~/.config/deskdive/env
chmod 600 ~/.config/deskdive/env
deskdive doctor --json
deskdive run --text-only --prompt "Describe the active window."
deskdive mcp --print-config
```

`deskdive mcp --print-config` 输出的是宿主可直接贴入的 OpenCode 结构；如果另外指定了 `--session` 或 `--config`，打印的命令会带上这两个参数，确保宿主启动的是同一个显示服务器与路由配置。下面是一个输出结构示意：

```json
{
  "mcp": {
    "servers": {
      "deskdive": {
        "type": "local",
        "command": ["/abs/path/to/deskdive", "mcp"]
      }
    }
  }
}
```

### 选型与排障

选型先看“是否有可用桌面”和“由谁做决策”，不要把 MCP 接入和本机交互当成互斥选项。下面的决策图只表达条件分支，具体后果需要结合宿主能力和显示服务器判断。

```mermaid
flowchart TD
    accTitle: 运行方式的选择条件与下一步检查
    A([需要桌面操控]):::entry --> B{有可用显示}:::core
    B -->|否| C([用 headless 或 MCP 发现工具]):::warn
    B -->|是| D{由谁做决策}:::core
    D -->|宿主 Agent| E([接入 deskdive mcp]):::ok
    D -->|本机模型| F([启动 deskdive run]):::ok
    D -->|只要测量| G([运行 deskdive bench]):::ok
```

| 选择条件 | 可观察症状 | 下一步检查 |
| --- | --- | --- |
| 无图形会话，但只需要对话或工具发现 | `run` 报找不到显示；动作类工具不可用 | 使用 `--headless` 或 `mcp`；确认日志中是否降级为无桌面 |
| 宿主 Agent 需要观察并辅助操作桌面 | 需要 `desktop_observe`、`desktop_act` | 接入 `deskdive mcp`；先在宿主里只调用 `session_status` 与 `desktop_observe` |
| 用户希望语音或文本直接控制本机 | 需要 HUD、Physical takeover 和语音 | 启动 `deskdive run`；先 `doctor --json` 检查音频与显示 |
| 只需要抓屏、定位或验证延迟数据 | 不需要长期会话 | 使用 `deskdive bench`；GUI 基准会移动指针并绘制桌面 |
| 原生 Wayland 且只需要抓屏 | 可观察但动作被拒，HUD 不存在 | 本文材料说明它只支持抓屏；需要输入控制时改用 X11/XWayland 或等待功能补齐 |

排障不要从“模型有没有答对”开始，而要从“请求被哪一层拒绝”开始。下图的判断节点全部对应 `session_status` 返回的状态和 `ControlHandle` 的能力字段，不依赖模型日志。

```mermaid
flowchart TD
    accTitle: 桌面工具被拒绝时的排障路径
    A([desktop_act 被拒绝]):::entry --> B{session_status 状态}:::core
    B -->|Paused| C[检查物理接管或超时]:::warn
    B -->|Reviewing| D[到本机 HUD 确认]:::warn
    B -->|Terminated| E[显式调用 session_resume]:::warn
    B -->|Ready| F{桌面具备注入能力}:::core
    F -->|否| G[仅观察或改用 X11]:::danger
    F -->|是| H[检查参数与代际]:::core
```

| 可观察症状 | 最可能的边界 | 下一步检查 |
| --- | --- | --- |
| 工具返回 `-32001`，`data.state` 为 `Paused` | 物理输入触发接管，或模型/评审超时 | 确认是否有真实键鼠事件；恢复后重新 observe 获取新枚举值 |
| 返回 `status: reviewing` | 动作命中门禁，本地等待确认 | 在本机 HUD 点击确认；MCP 侧没有任何确认工具 |
| 返回 `Blocked(Terminated)` | 之前按过 Stop 或双击 Escape | 调用 `session_resume` 或 CLI `/resume`；注意旧提案不会恢复 |
| 版本错误 `Nack` | 使用了旧的 `envelope` 或旧观察编号 | 重新 `desktop_observe`，用返回的新 `envelope` 重试 |
| 明明有桌面却提示无输入能力 | 原生 Wayland 或采集-only 后端 | 检查 `desktop.capabilities().input_injection`；换 X11 或仅做观察/标注 |
| 抓屏画面缺少 HUD | 抓屏前隐藏生效，或宿主截了旧帧 | 检查 `overlay` 是否为 `NoopOverlay`；确认抓屏路径在 hide/restore 之间 |

### 迁移对照表

下表把 DeskDive 里最值得复用的设计压缩成可迁移原则。表中“验证方法”都对应本文已核验的测试或源码行为；换到新场景时，验证用例应保留相同的失败边界，而不必照搬具体代码。

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 多个入口（CLI、MCP、模型流）共享一台桌面 | 单一状态所有者；入口只提案 | 若允许并行多桌面，可把 Owner 按设备或会话分区 | 旧代际任务晚到返回 `Nack`，目标状态不变 |
| 模型可能在确认期间继续生成或旧画面返回 | 版本字段 `session/generation/observation` 贯穿动作 | 用操作 ID 或资源版本替代桌面观察编号 | 版本不匹配的请求不产生任何副作用 |
| 高危动作不可撤销 | 门禁本地化；确认入口唯一；确认后重检 | 按业务定义危险词表和确认 UI，不要把策略交给模型 | 确认前切换焦点或改动像素，预期执行被拒并暂停 |
| HUD 必须被排除在抓屏之外 | 隐藏/恢复成对、计数支持嵌套、异常也恢复 | 改用原生捕获排除或独立图层，保留等价配对契约 | 抓屏后端报错后 HUD 仍恢复，下一次抓屏正常 |
| 用户在任意时刻可能接管 | 物理输入优先；取消时先退休代际再释放 | 根据输入设备定义死区、接管键和释放顺序 | 拖动中途物理接管，预期 `Release` 被补发且旧结果被拒绝 |
| 模型供应商与协议多种多样 | Brain、Motor、Verify 是独立接口；能力位显式声明 | 为你的领域定义动作与验证枚举，而非照搬全部工具 | 越界坐标返回协议错误；无本地证据时验证返回 `Uncertain` |

迁移时最容易出错的是把“确认”做成 UI 层行为而不是控制层状态：如果确认只发生在界面按钮回调里，那么远程 MCP 或另一个线程仍可能在确认前后插入动作。第二个常见错误是把抓屏和输入注入分别封装成两个独立服务，却不在动作上携带观察版本；一旦显示器布局或窗口焦点变化，坐标就会指向错误位置。

::warning[不要把 DeskDive 的确认门当作通用安全沙箱。它依赖有限的标签/文本词表，且没有元素级身份验证；真正的安全边界仍应由操作系统权限、受信 UI 与用户监督共同提供。]

当前实现还有几处在迁移前需要知道限制：MCP 在返回 `reviewing` 后没有服务端推送给原调用方，确认后的结果要靠再次查询；原生 Wayland 只支持抓屏而不支持输入控制，且暂无 HUD；Windows/macOS 的平台实现未在本文逐行核验，材料未说明它们在混合 DPI 与系统权限下的完整行为；README 中的性能数字是作者环境下的自报结果，不能直接外推到其他硬件。把这些问题当作设计输入，而不是隐藏假设，复刻出的系统才会在失败时仍然可解释。

## 参考来源

### 相关高星 GitHub 仓库

- [OttoOps/opendyv](https://github.com/OttoOps/opendyv)：同样是 Rust 写的原生桌面客户端，便于对照它如何按平台处理抓屏、输入和协议桥接，理解 DeskDive 把平台差异收拢到 `DesktopBackend` 的设计背景。
- [Rikinshah787/open-skydive](https://github.com/Rikinshah787/open-skydive)：另一个开源的实时桌面 Agent，可对照它的 agent loop、实时语音会话和本地反射引擎，看看在高延迟模型之外如何安排快速路径。
- [walidboulanouar/freefall](https://github.com/walidboulanouar/freefall)：语音与屏幕 Agent 的开源实现，包含安全门、确认倒计时、模式切换和 MCP 接入；可与 DeskDive 的“本地确认 + MCP 工具”方案并排比较。
- [Steelman-Labs/dexter](https://github.com/Steelman-Labs/dexter)：DeskDive 的 `vla-msgpack` Motor 适配器所对接的动作模型项目，可帮助理解连续指针动作、轨迹样本和会话握手为何需要独立的 Motor 协议。

### 相关深度文章与官方资料

- [MCP 规范：Tools（2025-06-18）](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)：MCP 工具的发现、调用、结果封装与错误处理约定；对照本文可理解 `deskdive mcp` 的六个工具、无 `id` 通知不执行副作用，以及主机侧“人工确认应保留在受信界面”的推荐做法。
- [DeskDive 项目主页](https://lymvista.github.io/DeskDive/)：仓库配套的安装、平台支持与性能对比说明，可用于复核 README 中抓屏、HUD 急停与模型接入的自报基准及其测试条件。
