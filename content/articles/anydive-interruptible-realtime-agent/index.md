---
slug: anydive-interruptible-realtime-agent
title: AnyDive 源码图解：可打断实时 Agent 的流式执行与版本栅栏
summary: 从桌面 Pilot、Android 控制器到 LIBERO 与 RoboDojo 流式运行时，拆解 AnyDive 如何用观察门控、场景版本与动作抢占，让 Agent 边看边做、随时改口，同时避免过期计划覆盖新画面。
topics:
- computer-use
- agent-orchestration
tags:
- runtime
- streaming
- state-machine
- gui-agent
- agent-context
language: zh
status: published
access: free
published_at: 2026-12-25T08:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/jd-opensource/anydive
  references: []
  generated_at: 2026-12-25T08:30:47.918Z
---

## 核心结论

- 三条入口形态不同，但都把“感知—规划—执行”拆成独立生命周期；==只有当前场景版本且最新请求号的计划才能提交动作==。
- RUA 的场景版本由用户改口、暂停/恢复与空闲且有在途请求时的画面突变推进；旧请求被取消或丢弃，`pending_event_notes` 只有在新计划真正提交后才清空。
- ==已派发的动作无法回滚==：桌面记录 `completed` 与 `partialCharacters`，Android 用 `asyncio.shield` 等已发动作结束，机器人用 `preempt` 加剩余量补偿。
- ==打断点越靠前越依赖本地置信度==，越靠后越依赖版本栅栏与服务端/worker 抢占；AnyDive 在桌面、AndroidWorld、真机与 RUA 上给出了四种不同选择。
- ==打断点选择决定系统复杂度==；同一个项目里没有一种打断方式适合所有设备。
- 可迁移的最小内核是：每条观察带单调版本，每次规划带唯一请求号，执行器只有一个写者，提交前核对版本与上下文，提交后只做可观测补偿。

## 背景

AnyDive 把 **CUA（电脑操作智能体）** 与 **RUA（机器人操作智能体）** 放进同一仓库：`anydive/` 是 Electron 桌面客户端，`mobile_anydive/` 控制 Android，`benchmarks/` 提供 LIBERO、RoboDojo 与 ROSWorld 的流式评测和浏览器控制台。

桌面端继承 [Opensky](https://github.com/saadkamal/opensky) 的 Electron 壳，并移植 [Freefall](https://github.com/walidboulanouar/freefall) 的试运行、输入风险与画面变化检测。本文以“用户中途改口”为主线，深挖 `benchmarks/` 的 RUA 流式运行时，桌面和 Android 作为同构对照；ROSWorld 的机械臂桥接不在本文展开。

## 系统全景

先看真实约束：LIBERO 单臂任务正在把红杯移向盘子，用户突然说“先停，去拿蓝杯”。机械臂以 20Hz 物理步进运行，视频默认以 2.5Hz 采样，模型一次规划可能慢于一次 50ms 物理步进；任何“按旧计划继续走”的动作都可能打翻杯子。

```mermaid
flowchart TD
  accTitle: AnyDive 三类入口与执行边界的全景
  subgraph Desktop[桌面端]
    D[桌面 Pilot]:::entry
  end
  subgraph Mobile[移动端]
    M[Android 控制]:::entry
  end
  subgraph RUALoop[RUA 控制]
    L[Live 控制台]:::entry
    A[流式编排循环]:::core
  end
  subgraph RUASim[RUA 仿真]
    W[流式环境层]:::async
    R[(LIBERO 与 RoboDojo)]:::store
  end
  V[视觉与语音模型]:::external
  C[桌面与手机系统]:::external
  D --> C
  D --> V
  M --> C
  M --> V
  L --> V
  L --> W
  A --> V
  A --> W
  W --> R
```

图中的三条入口没有共享进程，也没有共用执行器：桌面通过系统键鼠驱动，Android 通过设备接口，RUA 通过流式环境层。它们共享的是同一条约束：模型看到的画面与最终提交的动作之间，必须有一个**版本栅栏**。

RUA 部分把离线评测 `StreamingDuplexAgent` 与交互控制台 `LiveConsoleServer` 并列，而不是让控制台直接实例化前者。两者目前各自实现协调循环，只复用门控、动作协议、补偿函数与传输层，这一重复是理解代码时首先要看清的事实。

| 子系统 | 主要功能 | 组件与入口 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 交互入口 | 桌面语音与截图控制 | `Pilot`、`execute`、`actionGuard` | Electron 主进程、悬浮栏 | 指令与截图到键鼠动作与回执 | `holdUntil`、`VisualSession` revision、驱动状态 | `anydive/app/pilot/session.js`、`execute.js`、`input-guard.js` |
| 交互入口 | Android 远程与真机控制 | `Controller`、`Duplex`、`Live`、`Android.act` | 浏览器、手机 WebView、语音会话 | 任务文本与画面到设备手势与文本 | `Controller.rev`、`Duplex.pending`、设备帧 | `mobile_anydive/controller.py`、`duplex.py`、`live.py`、`android.py` |
| RUA 编排 | 离线连续视频流评测 | `StreamingDuplexAgent` | `benchmarks stream` 与评测 runner | 帧流到动作、轨迹与指标 | `scene_rev`、`req_id`、`_PlanPipe`、`messages` | `benchmarks/core/duplex_agent.py` |
| RUA 交互 | 浏览器实时控制 | `LiveConsoleServer`、`RealtimeVoiceSession` | 浏览器 WebSocket、文本接口 | 语音或文本与帧到动作与回执 | `rev`、`_pipes`、`goal_active`、`_pending_notes` | `benchmarks/live/server.py`、`voice.py` |
| 观察与协议 | 帧准入、动作校验与传输 | `AdaptiveFrameGate`、`JsonBlockProtocol`、`ModelTransport` | Agent 与 LiveConsole | 帧到准入/中断信号，文本到合法动作 | 门控内上一准入帧与时间；解析错误 | `benchmarks/core/streaming.py`、`protocol.py`、`model.py` |
| 执行适配 | LIBERO 与 RoboDojo 动作执行 | `StreamingBenchmarkEnv`、`StatefulStreamingLiberoEnv`、`StreamingRoboDojoEnv` | Agent 与 LiveConsole | 动作到新帧、状态与阶段 | 控制器或队列、`action_id`、`action_phase` | `benchmarks/core/env.py`、`envs/libero/streaming_env.py`、`envs/robodojo/streaming_env.py` |
| 仿真进程 | 20Hz 物理推进与抢占 | `streaming_worker.py`、`_LocalStreamingWorkerProcess` | 环境适配层 | `tick`、`set_action`、`preempt` 到图像与状态 | worker 内场景、控制器、步数 | `benchmarks/envs/libero/streaming_worker.py`、`streaming_env.py` |
| 部署桥接 | GPU 仿真与 HTTP 桥 | `robodojo_http_bridge.py` 与部署脚本 | 环境适配层、运维 | HTTP 请求到仿真结果 | 独立仿真进程或容器 | `benchmarks/deploy/robodojo/robodojo_http_bridge.py` |

==把边界合回去会让模型等待阻塞执行，或让旧计划落到新画面==。拆开之后，任意一层变慢或改口，都能由另一层通过版本与抢占中止。

::principle[感知、规划、执行各自持有版本，提交点只认当前版本与最新请求]

## 核心组件逐一拆解

下面按四个子系统拆解。每个小节先把图放在最前，再沿连线解释，再给源码与边界。

### 交互入口子系统

```mermaid
flowchart TD
  accTitle: 语音如何影响执行时机
  N0["语音文本"]
  N1["任务与生命周期"]
  N2["执行侧"]
  N3["停止时机"]
  N4["提交时机"]
  N0 -->|"先改变"| N1
  N1 -->|"交由执行侧决策"| N2
  N2 -->|"决定何时停"| N3
  N2 -->|"决定何时提交"| N4
```

桌面和 Android 都没有把语音文本直接接到执行器；语音先改变任务与生命周期，再由执行侧决定何时停、何时提交。

#### 桌面 Pilot：语音候选只暂缓下一输入

```mermaid
sequenceDiagram
  accTitle: 桌面端语音候选如何暂缓并中止旧批次
  participant U as 语音
  participant P as Pilot
  participant X as 执行器
  participant D as 驱动
  participant M as 模型

  U->>P: VAD 候选概率
  P->>P: holdUntil 延后 120ms
  X->>P: 查询 hesitating
  P-->>X: 暂缓下一输入
  U->>P: 语音开始确认
  P->>X: 中止旧批次
  X->>D: release 释放按键
  U->>P: 完整转写
  P->>M: 新指令与截图
  M-->>P: 新动作
  P->>X: 提交新批次
```

`Pilot.candidate` 只做一件事：本地 VAD 概率达到 0.6 且任务正忙时，把 `holdUntil` 设为当前时间加 120ms，形成一个**候选宽限窗**。==VAD 只给完整转写留窗口，不阻止已发输入==；`execute` 在每个动作或每 60 个字符前调用 `check()`，发现 `hesitating` 为真就每 8ms 轮询，不把下一个输入交给驱动。

语音确认开始后，`callbacks.begin` 会 `interrupt` 旧任务；每次 dispatch 前，`actionGuard` 仍查取消、接管与 revision。命中 `Takeover` 或 `Reobserve` 时，只释放仍按住的键鼠；==已进入驱动的输入无法撤回，门闩只能拦下一次 dispatch==。

```js
// anydive/app/pilot/session.js：Pilot.candidate（节选）
candidate(probability, busy = true) {
  if (probability >= 0.6) this.dialogue?.cancelBackground("preempted");
  if (!busy) return;
  // 注释为讲解补充：本地 VAD 只把下一次输入推迟 120ms，不撤销已发出的输入
  this.holdUntil = probability >= 0.6 ? performance.now() + 120 : 0;
}
```

```js
// anydive/app/pilot/execute.js：execute 内的 check（节选）
async function check(align = false) {
  do {
    const current = await inspect(last, {
      strict: down || held.size > 0,
      align,
      postedFrom,
    });
    postedFrom = undefined;
    signal.throwIfAborted();
    if (!ctx.hesitating?.()) return current; // 注释为讲解补充：候选语音期间每 8ms 复查
    await delay(8, null, { signal });
  } while (true);
}
```

#### 移动端 Controller 与 Duplex：语音起点与预取校验

```mermaid
sequenceDiagram
  accTitle: AndroidWorld 语音打断与预取复用
  participant V as 语音会话
  participant C as 控制器
  participant D as Duplex
  participant M as 模型
  participant A as 设备

  V->>C: 收到语音开始
  C->>C: rev 加一 停旧任务
  V->>C: 完整 TASK
  alt 预取有效
    C->>D: 用当前帧决定
    D-->>C: 复用预取动作
  else 预取失效
    C->>D: 用当前帧决定
    D->>M: 重新规划
    M-->>D: 完整动作
    D-->>C: 新动作
  end
  C->>A: 核对画面后执行
  A-->>C: 执行结果
  C->>C: guard 后写历史
```

顶层 AndroidWorld 在 `speech_started` 就 `await ctl.stop()`，`rev` 加一取消旧任务。**预取**在 `output_text.done` 发起，却要等 `response.done` 完整且 `TASK` 通过；==只有完成、画面与上下文都一致才可提升==，否则丢弃重拉。

`Controller.run` 派发前核对画面，`Android.act` 在锁内再查 `changed`；`asyncio.shield` 让取消只停后续步骤，不撤回已发 tap。native duplex 在 `speech_started` 只丢预取，确认 `TASK` 或 `STOP` 才换 revision。

```python
# mobile_anydive/controller.py：Controller.guard / stop / planner（节选）
def guard(self, rev):
    if rev != self.rev:
        raise asyncio.CancelledError

async def stop(self):
    self.rev += 1
    job, self.job = self.job, None
    pending, self.pending = self.pending, None
    active, self.active = self.active, None
    if job:
        job.cancel()
        await asyncio.gather(job, return_exceptions=True)
    for planner in (pending, active):
        if planner:
            await planner.close()

def planner(self):
    rev = self.rev
    return Duplex(self.device, self.model, lambda: self.guard(rev))
```

```python
# mobile_anydive/android.py：Android.act（节选）
async with self.lock:
    if cmd == "type" and not value.isascii():
        guard()
        await ensure_keyboard(self)
    guard()
    # 注释为讲解补充：提交动作前比对规划时的画面，变化则让上层重新规划
    if scene is not None and (not self.online or changed(scene, self.frame)):
        return False
```

| 入口 | 何时停旧任务 | 预取与提前规划 | 已派发动作的边界 |
| --- | --- | --- | --- |
| 桌面 Pilot | VAD 候选先暂缓下一输入，语音确认开始即 `interrupt` | `speaking()` 在语音开始时准备参考帧 | 已发字符数与按键不回滚，`partialCharacters` 记账 |
| AndroidWorld | `speech_started` 即 `stop` 并递增 `rev` | `output_text.done` 预取，`response.done` 完整校验后复用 | 已发 tap 等待结束，不回滚 |
| 真机 native duplex | `speech_started` 只丢未确认预取，确认 `TASK` 或 `STOP` 才换 revision | 同样有预热与 `retired` 取消窗口 | 同上，但增加编辑 epoch、滚动与截图失效检查 |
| RUA Live | 完整转写进入 `instruct` 后 `rev` 加一与 `preempt` | 重叠请求、闭合 JSON 提前派发 | worker 抢占剩余动作，补偿当前位姿差 |

**设计与实践**

| 范围 | 适用条件与更简单替代 | 代价 | 必须保留的契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 组件：桌面 Pilot | 有本地 VAD 且键鼠输入不可撤回；更简单可只在完整转写后提交，但会慢一个停顿 | 120ms 门闩增加一次输入延迟，且不能拦住已进入驱动的调用 | 候选语音只暂缓下一输入，不撤销已派发 | 发送 `press enter` 前注入 `candidate(1)`，预期等待不发送；`candidate(0)` 后放行 |
| 组件：移动 Controller 与 Duplex | 远程设备延迟高、希望预取；更简单可串行请求，代价是多等一次模型往返 | 预取与丢弃请求仍计费，最多两个在途请求 | `rev` 单调、旧任务不写历史、已派发动作等待完成 | 语音起点后旧任务在 `guard` 失败；已发 tap 完成但后续步骤不再执行 |
| 子系统：交互入口 | 动作无法原子回滚；比全量回滚简单的是只记录进度并重新观察 | 需要维护任务快照、部分字符与不确定状态 | 执行权只有一个写者，提交前做本地门闩或版本校验 | 改口发生在动作发送后，预期保留已发前缀并把剩余标记为需重新规划 |

::warning[背景语音也会触发 speech_started，真机 duplex 因此把停止点后移]

==门闩只延迟下一次输入，不保证动作原子性==。

### 流式编排子系统

```mermaid
flowchart TD
  accTitle: 流式编排器中的三个并发角色
  subgraph Tasks[并发任务]
    P[视频生产]:::async
    L[规划启动]:::core
    C[结果提交]:::core
  end
  E[环境帧流]:::external
  R[(帧缓存)]:::store
  Q[(完成队列)]:::store
  M[模型传输]:::external
  E --> P --> R
  P --> L
  L -->|带快照请求| M
  M --> Q --> C
  C -->|提交动作| E
```

`StreamingDuplexAgent.run_episode` 把工作拆成视频生产、规划启动、结果提交三个**并发角色**：视频生产持续读取环境帧并写入环形缓冲；规划启动用当前帧、`scene_rev`、`req_id` 组装快照；结果提交只接受最新版本。==模型等待期间，视频生产与物理推进都不会停==；提交点是消息历史的唯一写入口，历史只追加提交成功的请求与回复。

`LiveConsoleServer` 不直接调用这个类，而是在 `_env_stream_loop` 与 `_coordinator_loop` 中实现同构逻辑，多了 `goal_active`、`_env_lock`、场景切换与 UI 回执。两条路径共享门控、动作协议与补偿辅助函数。

```python
# benchmarks/core/duplex_agent.py：StreamingDuplexAgent._launch_pipe（节选）
def _launch_pipe() -> _PlanPipe | None:
    # ... 省略空帧、结束、暂停与停止检查
    req_counter += 1
    req_id = req_counter
    latest_req_id = req_id
    pkt_snap = latest_pkt
    rev_snap = scene_rev
    notes = list(pending_event_notes)
    recent_pkts = ring.recent(self.config.video_frames_per_turn)
    # 注释为讲解补充：请求绑定当前帧、场景版本与用户事件备注
    user_msg = _build_video_user_message(pkt_snap, recent_pkts, notes or None)
    pipe = _PlanPipe(
        req_id=req_id,
        rev=rev_snap,
        pkt_snap=pkt_snap,
        user_msg=user_msg,
        t_sim_start=pkt_snap.t_sim,
    )

    def _on_transport(event: str) -> None:
        if event == "released":
            pipe.sent = False
            return
        if event == "uploaded":
            pipe.sent = True
            # 注释为讲解补充：新请求体上传完成后，更旧的请求不再保留
            _prune_pipes(before_req_id=pipe.req_id)

    live_pipes.add(pipe)
    pipe.task = asyncio.create_task(_runner())
    return pipe
```

| 用法 | 触发与时钟 | 状态所有者 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| `StreamingDuplexAgent` | `python3 -m benchmarks stream`，按 `stream_hz` 推进 | agent 内 `scene_rev`、`req_id`、`messages` | 生成 `TrajectoryRecord` 与轨迹 JSONL | 解析失败结束 episode；模型或 worker 异常向上传播 |
| `LiveConsoleServer` | 浏览器文本或 Realtime 转写，持续交互 | server 实例内 `rev`、`goal_active`、`_pipes` | 推送帧、回执与动作摘要；可重置场景 | 解析失败停用当前目标并等待新指令；worker 错误写状态与历史 |

**设计与实践**

| 范围 | 适用条件与更简单替代 | 代价 | 必须保留的契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 组件：StreamingDuplexAgent | 需要离线复现与指标；更简单可做单轮流式，但无法评估重叠请求和中段重规划 | 并发任务、取消与指标口径更复杂 | 只提交最新 `rev` 与 `req_id`，事件备注只在提交后清空 | 制造旧回复晚于新回复到达，预期 `stale_discards` 增加且旧动作未提交 |
| 组件：LiveConsoleServer | 需要人机实时协作；更简单可只支持回合制，但会失去中途改口 | 交互状态、重置与 UI 历史需要额外维护 | `rev` 单调、环境访问串行、回执记录真实提交点 | 运动中断定 `rev` 后立即发旧请求回包，预期被丢弃且状态不变 |
| 子系统：流式编排 | 帧流和模型延迟都不可忽略；若只做短任务，回合制更省成本 | 需要并发控制与取消语义，调试成本高于串行循环 | 感知、规划、提交三者解耦，提交是唯一写入口 | 模型延迟大于一次动作时长时，预期视频继续入队且动作仍可被抢占 |

==消息历史只追加成功提交的请求与回复==。

### 观察与协议子系统

```mermaid
flowchart TD
  accTitle: 视频帧如何通过自适应门控
  A([新视频帧]):::entry --> B[计算缩略帧差]:::core
  B --> C{超过准入阈值}:::core
  C -->|否| D[跳过本帧]:::warn
  C -->|是| E[写入环形缓冲]:::store
  E --> F{突变空闲且有请求}:::core
  F -->|是| G[版本加一后规划]:::warn
  F -->|否| H([维持当前请求]):::ok
```

`AdaptiveFrameGate.evaluate` 是**自适应门控**的核心，返回是否准入、是否触发突变中断与帧差。首帧、结束帧、`reached` 与 `stopped` 等阶段及超过 `heartbeat_s` 的帧强制准入，其余按 `motion_threshold` 与 `interrupt_threshold` 判断。==心跳帧保证静止场景仍会被重新观察==。

门控只决定“把哪一帧送给模型”和“是否因画面突变重新规划”，不直接改写动作。帧差由缩略图像素的平均绝对差得到；没有图像时退化为 PNG base64 的抽样字节比较，因此它是便宜的**近似信号**，==不能替代像素级变化检测==。

```python
# benchmarks/core/streaming.py：AdaptiveFrameGate.evaluate（节选）
def evaluate(self, pkt: VideoFramePacket) -> tuple[bool, bool, float]:
    diff = compute_frame_diff(self._last_admitted_frames, pkt.frames)
    pkt.diff_score = diff

    force_admit = (
        self._last_admitted_frames is None
        or pkt.done
        or pkt.action_phase in ("reached", "stopped", "preempted", "done")
        or (pkt.t_sim - self._last_admitted_t_sim) >= self.heartbeat_s
    )
    admit = force_admit or diff >= self.motion_threshold
    should_interrupt = (
        self._last_admitted_frames is not None
        and not pkt.done
        and diff >= self.interrupt_threshold
    )
    if admit:
        self._last_admitted_frames = pkt.frames
        self._last_admitted_t_sim = pkt.t_sim
        self.admitted_count += 1
    else:
        self.skipped_count += 1
    return admit, should_interrupt, diff
```

```mermaid
flowchart TD
  accTitle: 模型文本如何变成可提交动作
  A([模型文本]):::entry --> B{有闭合JSON块}:::core
  B -->|否| C([NoActionBlock]):::danger
  B -->|是| D[解析最后一个块]:::core
  D --> E{键名与类型匹配}:::core
  E -->|否| F([InvalidAction]):::danger
  E -->|是| G([合法动作]):::ok
```

`JsonBlockProtocol` 把模型输出当作不可信文本：先去掉 `</think>` 之前的内容，只取最后一个**闭合 JSON 块**，再按 `action_schema` 检查部件、数量键和数值类型。==解析失败必须发生在提交动作之前==；任何缺块或键不匹配都转成异常，由编排层终止或等待新指令。

`ModelTransport` 负责 HTTP 与 SSE、重试和序列化；`OpenAIChatTransport` 默认流式并支持 `early_stop_predicate`。`ContextPolicy` 决定**历史图像窗口**，`WindowedImagesPolicy` 默认只留最近 5 个 user 轮。

```python
# benchmarks/core/protocol.py：JsonBlockProtocol.extract_action（节选）
@classmethod
def extract_action(cls, text, schema, *, think_end="</think>"):
    answer = text.rpartition(think_end)[2] if (think_end and think_end in text) else text
    blocks = cls.JSON_BLOCK_PATTERN.findall(answer)
    if not blocks:
        raise NoActionBlockError("no ```json block found")
    raw_block = blocks[-1]
    try:
        action = json.loads(raw_block)
    except json.JSONDecodeError as exc:
        raise NoActionBlockError(
            f"the ```json block is not valid JSON ({exc.msg} at line {exc.lineno})"
        ) from None
    # 注释为讲解补充：键集合、数量键与有限数值都在这里按 schema 校验
    cls.check_action(action, schema)
    return action
```

**设计与实践**

| 范围 | 适用条件与更简单替代 | 代价 | 必须保留的契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 组件：AdaptiveFrameGate | 画面变化比模型推理慢；更简单可每帧都送模型，但成本和上下文压力更高 | 阈值需要按场景调，可能漏掉小幅关键变化 | 心跳帧与终态帧必须强制准入，突变只在空闲且有在途请求时推进版本 | 静止帧跳过、突变帧准入；测试构造 `diff=0` 与 `diff>0.5` 两帧验证 |
| 组件：JsonBlockProtocol 与传输 | 模型输出可能带思考与多余文本；更简单可只接受纯 JSON，但会牺牲模型兼容性 | 解析失败与传输重试会增加尾延迟 | 只接受 schema 完全匹配的有限数值；异常必须可区分 | 缺块抛 `NoActionBlock`，多键或少键抛 `InvalidAction` |
| 子系统：观察与协议 | 多模型、多摄像头；若只接单一模型，可简化 `profile` 与上下文策略 | 帧差是近似值，解析与传输错误需要调用方处理 | 门控不改动作，协议不放行不完整动作，传输不伪造完整响应 | 构造 `</think>` 前后的 JSON 块，预期只取最后一个；坏 JSON 不进入执行器 |

### 执行与仿真子系统

```mermaid
flowchart TD
  accTitle: 仿真 worker 的自主步进与抢占
  A([主进程 RPC]):::entry --> B{收到请求}:::core
  B -->|提交或抢占| C[替换或清空控制器]:::core
  B -->|取帧| D[按截止时间推进]:::async
  C --> E[下一物理步]:::core
  D --> E
  E --> F{到达或受阻}:::core
  F -->|是| G[锁存阶段并清控制器]:::warn
  F -->|否| D
  G --> H[(回传帧与状态)]:::store
```

`StreamingBenchmarkEnv` 的入口是 `start_stream`、`submit_action`、`preempt_action`、`tick_frame`，**执行所有权**在环境层。LIBERO 把状态放进 worker，用 `Pipe` 交换请求并串行化；==worker 是唯一写者，抢占就是替换或清空控制器==。

LIBERO worker 在 wallclock 模式下按 20Hz 截止时间利用 RPC 间隙自主推进，`set_action` 替换控制器，`preempt` 清空控制器；请求到达可立即处理。RoboDojo 在进程内把大动作拆成最多 8 个子块排队，`preempt=True` 清空剩余队列。

```python
# benchmarks/envs/libero/streaming_worker.py：_StreamingLiberoSession.set_action（节选）
def set_action(self, action: dict[str, dict[str, float]], action_id: str | None) -> dict[str, Any]:
    if self.scene is None or self.observation is None:
        raise RuntimeError("set_action called before open")
    preempted = self.controller is not None
    # 注释为讲解补充：这里只替换控制器，未校验机器人状态版本
    self.controller = MotionController(self.scene, self.observation, action)
    self.action_id = action_id
    self.action_steps = 0
    self._latched_phase = None
    if self.autonomous_hz > 0.0 and not self.done:
        now = time.monotonic()
        dt = 1.0 / self.autonomous_hz
        if self.next_step_deadline is None or self.next_step_deadline > now + dt:
            self.next_step_deadline = now + dt
    return {
        "preempted": preempted,
        "action_id": action_id,
        "total_steps": self.total_steps,
        "sim_steps": self.sim_steps,
    }
```

| 维度 | LIBERO | RoboDojo |
| --- | --- | --- |
| 执行位置 | 独立 Python 3.10 worker 进程，Pipe 传 pickle | 本地 Isaac Sim 子进程或 HTTP bridge，队列执行 |
| 物理时钟 | worker 自主 20Hz，RPC 到达可优先处理 | 每次 `tick_frame` 推进一个子块；可选 idle PhysX |
| 抢占粒度 | 替换整个 `MotionController`，清空当前动作 | 清空剩余子块队列，最多 8 段 |
| 动作拆分 | 控制器内部按 20Hz 闭环执行 | `_split_robodojo_action` 按 4cm 与 0.35rad 上限拆分 |

**设计与实践**

| 范围 | 适用条件与更简单替代 | 代价 | 必须保留的契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 组件：LIBERO 环境与 worker | 仿真依赖重、需要崩溃隔离；若只做轻量环境，可同进程调用 | 多进程启动、Pipe 超时与状态同步成本 | 请求串行、抢占可立即到达、帧与状态成对返回 | 抢占后下一帧不再带旧动作；伪造 worker 超时应抛 `EpisodeLostError` |
| 组件：RoboDojo 环境 | 双臂动作跨度大，需要分段与队列；若动作都很短，可单块提交 | 分段会让原动作分多帧完成，抢占粒度受子块影响 | `preempt=True` 清剩余队列，动作预算受上限约束 | 提交 12cm 动作预期拆成 3 段，夹爪只出现在最后一段 |
| 子系统：执行与仿真 | 动作执行时间不可忽略；若环境是瞬时的，可直接同步提交 | 时钟、抢占与进程错误需要额外观测 | 环境是唯一执行者，状态只由 worker 或仿真器写 | worker 重启后旧动作与队列不复活，新请求从新场景状态开始 |

### 接口与类型关系

```mermaid
classDiagram
  accTitle: 流式运行时的核心类型与依赖
  class StreamingDuplexAgent {
    +config
    +run_episode(env, episode)
  }
  class ModelTransport {
    +generate(messages, profile)
  }
  class StreamingBenchmarkEnv {
    +start_stream(episode)
    +submit_action(action, preempt)
    +tick_frame()
  }
  class StatefulStreamingLiberoEnv
  class StreamingRoboDojoEnv
  class JsonBlockProtocol {
    +extract_action(text, schema)
    +check_action(action, schema)
  }
  class VideoFramePacket {
    +seq
    +t_sim
    +state
    +action_phase
  }
  class AdaptiveFrameGate {
    +evaluate(packet)
  }
  StreamingDuplexAgent --> ModelTransport
  StreamingDuplexAgent --> StreamingBenchmarkEnv
  StreamingDuplexAgent --> JsonBlockProtocol
  StreamingDuplexAgent --> AdaptiveFrameGate
  StreamingDuplexAgent ..> VideoFramePacket
  StreamingBenchmarkEnv <|-- StatefulStreamingLiberoEnv
  StreamingBenchmarkEnv <|-- StreamingRoboDojoEnv
  StreamingBenchmarkEnv ..> VideoFramePacket
```

依赖关系对应真实符号：`StreamingDuplexAgent` 持有 `ModelTransport`，调用 `env.start_stream` 与 `env.submit_action`，用 `extract_action` 解析、`evaluate` 准入；两个环境实现对应 LIBERO 与 RoboDojo。

类型系统只保证子类实现了环境抽象方法、`VideoFramePacket` 有约定字段；场景版本、请求号、动作 schema 与“只提交一次”都靠**运行时检查**或调用约定。==类型保证接口形状，运行时不变量仍靠检查==；`VideoFramePacket` 一帧同时携带图像、状态、动作阶段与结束标记。

```python
# benchmarks/core/streaming.py：VideoFramePacket（节选）
@dataclass
class VideoFramePacket:
    seq: int
    t_sim: float
    t_wall: float
    frames: list[CameraFrame]
    state: dict[str, dict[str, float]] | None
    instruction: str
    action_id: str | None = None
    action_phase: str = "idle"
    diff_score: float = 0.0
    done: bool = False
    reward: float = 0.0
    executed_steps_delta: int = 0
    total_steps: int = 0
    env_end_reason: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)
```

| 约束 | 保证方式 | 位置 |
| --- | --- | --- |
| 环境实现四个流式入口 | Python 抽象基类，缺方法无法实例化 | `StreamingBenchmarkEnv` |
| 动作只含 schema 规定的部件与数量键 | 运行时解析并显式检查 | `JsonBlockProtocol.check_action` |
| 只有当前版本与最新请求可提交 | 运行时比较 `scene_rev` 与 `req_id` | `StreamingDuplexAgent.run_episode` |
| 只有一个执行写者 | 单协调循环、环境锁与 worker 串行 RPC | Agent、`LiveConsoleServer`、worker |
| 提交前状态仍与观测一致 | 未由类型或 worker 原子校验，只做尽力补偿 | `compensate_action_delta` |

**设计与实践**

| 范围 | 适用条件与更简单替代 | 代价 | 必须保留的契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- |
| 类型契约 | 多环境、多模型；若只有一种环境，可省去抽象层直接调用 | 抽象接口无法表达版本与单写者不变量 | 子类必须实现全部流式方法，提交前仍做运行时校验 | 缺 `tick_frame` 的子类实例化应抛 `TypeError`；伪造过期结果应被丢弃 |
| 观测契约 | 环境同时产生图像与状态；若状态可由图像直接推导，可省去独立字段 | 一帧包变大，序列化和拷贝成本上升 | 同一 `VideoFramePacket` 内的图像、状态与阶段同源 | 状态已变化但图像未变时，仍按新状态做补偿或重新规划 |

::success[类型约束接口形状，运行时约束提交正确性]

## 核心运行链路

仍以红杯任务为例。下面分别追踪一次成功动作、一次运动中改口，以及动作阶段与失败出口。

### 成功路径：从观察到回执

```mermaid
sequenceDiagram
  accTitle: 典型成功路径从指令到回执
  participant B as 浏览器
  box 控制进程
    participant L as LiveConsole
    participant E as 流式环境
  end
  participant M as 视觉模型
  participant W as 仿真Worker

  B->>L: 提交任务
  Note over E,W: 环境流独立推进
  E->>W: 取帧
  W-->>E: 图像与状态
  E-->>L: VideoFramePacket
  L->>L: 门控准入
  L->>L: 版本加一后规划
  L->>M: 带帧请求规划
  M-->>L: 闭合JSON动作
  L->>E: 提交动作
  E->>W: 替换动作
  W-->>E: 执行帧
  E-->>L: 到达目标
  L-->>B: 画面与回执
```

浏览器提交后，`instruct` 递增 `rev` 并触发规划；环境流持续产帧，门控准入后把最新帧送给模型。模型返回闭合 JSON 时，`_commit_model_result` 用 `pipe.rev`、`_latest_req_id` 与 `goal_active` 确认仍是当前请求，再解析、补偿并提交。

`submit_action` 把动作交给 worker，worker 的 `tick` 继续产出帧与 `action_phase`；到达目标或受阻后，协调循环才会在没有当前请求时规划下一步。图中的等待是显式 RPC 或 HTTP 等待，worker 的物理推进在模型等待期间仍可继续；==抢占清空剩余动作，但已完成的物理步不会回退==。

::success[到达、受阻与完成是三种不同的结束语义，协调器据此决定重规划还是收尾]

```python
# benchmarks/envs/libero/streaming_env.py：StatefulStreamingLiberoEnv.submit_action
async def submit_action(
    self,
    action: dict[str, dict[str, float]],
    *,
    action_id: str | None = None,
    preempt: bool = True,
) -> ActionStatus:
    if self._episode is None:
        raise EnvSessionError("submit_action called before start_stream/open")
    self._action_counter += 1
    aid = action_id or f"act-{self._action_counter}"
    reply = await self._backend.call(
        {"op": "set_action", "action": action, "action_id": aid}
    )
    return ActionStatus(
        action_id=aid,
        status="preempted" if (preempt and reply.get("preempted")) else "started",
        t_sim=reply.get("sim_steps", reply.get("total_steps", 0)) / LIBERO_CONTROL_HZ,
    )
```

### 改口路径：旧请求失效与动作抢占

```mermaid
sequenceDiagram
  accTitle: 运动中改口时旧请求如何失效
  participant B as 浏览器
  box 控制进程
    participant L as LiveConsole
    participant E as 流式环境
  end
  participant M as 视觉模型
  participant W as 仿真Worker

  B->>L: 改口指令
  L->>L: rev 加一 取消旧请求
  L->>E: 抢占旧动作
  E->>W: 清空剩余动作
  W-->>E: 停止旧轨迹
  L->>M: 带最新帧重规划
  M-->>L: 旧请求迟到
  alt 版本已过期
    L->>L: 丢弃旧动作
  end
  M-->>L: 新动作
  L->>L: 补偿当前位姿差
  L->>E: 抢占提交新动作
  E->>W: 替换当前动作
  W-->>E: 执行新动作
  E-->>L: 新画面
  L-->>B: 回执
```

`instruct` 先 `rev += 1`、清旧请求、更新 system prompt，并在多轮或启用稳定前缀时追加 `INSTRUCTION UPDATED` 备注，然后在 `_env_lock` 下 `preempt_action`；旧动作停止，新规划只使用最新帧。迟到的旧回复即使已到结果队列，也会因 `pipe.rev != self.rev` 被丢弃。

==环境锁保证抢占、取帧与提交不会并发写状态==。

新动作提交前，`_commit_model_result` 用 `compensate_action_delta` 把“基于观察快照的相对增量”改成“基于当前位姿的剩余增量”，再抢占提交。它只改剩余目标，不撤销已经走过的轨迹；细动作保护只抑制自动中段重规划，不阻止显式 `instruct` 抢占。

```python
# benchmarks/live/server.py：LiveConsoleServer.instruct（节选）
async def instruct(self, text: str, *, source: str = "text") -> int:
    clean = text.strip()
    if not clean:
        await self.stop_motion()
        return self.rev
    # ... 省略重置检查与中断记录
    self.rev += 1
    self.goal = clean
    self.goal_active = True
    # 注释为讲解补充：目标变化后先让旧规划的请求失效
    self._prune_pipes()
    # ... 省略 system prompt 重建与 INSTRUCTION UPDATED 备注
    async with self._env_lock:
        await self.env.preempt_action()
    self._plan_trigger.set()
    return self.rev
```

==旧请求迟到不会覆盖新动作==。

### 动作生命周期与失败边界

```mermaid
stateDiagram-v2
  accTitle: 环境动作阶段与抢占出口
  [*] --> 空闲
  空闲 --> 执行中: 提交动作
  执行中 --> 到达: 到达目标
  执行中 --> 受阻: 停滞或上限
  执行中 --> 完成: 任务成功
  执行中 --> 空闲: 抢占清控制器
  到达 --> 空闲: 重新规划
  受阻 --> 空闲: 重新规划
  完成 --> [*]
```

| 状态 | 进入条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 | 无控制器或队列，帧阶段为 `idle` | 可接受新动作或触发规划 | 提交、等待、重规划 |
| 执行中 | 控制器或队列非空，阶段为 `executing` | 动作尚在推进，不能当作完成 | 预取、自动重规划、被抢占 |
| 到达 | 控制器判定到达目标并锁存 `reached` | 剩余动作为零，可规划下一步 | 提交下一步或结束 |
| 受阻 | 停滞、接触、步数上限或环境停止 | 动作结束但未必成功 | 重新观察、换策略 |
| 完成 | 环境 `done=True`，阶段为 `done` | 流停止，结果以奖励与结束原因为准 | 记录轨迹、关闭环境 |
| 抢占 | 事件不是稳定阶段：LIBERO 下一帧回报 `idle`，RoboDojo 清队列 | `ActionStatus.status` 可记 `preempted`，旧动作不再推进 | 用最新帧重新规划，必要时补偿 |

==抢占不是回滚，只是让剩余动作不再发生==。

```python
# benchmarks/envs/libero/streaming_worker.py：tick 中的阶段锁存（节选）
if self.done:
    phase = "done"
    self._latched_phase = None
elif self._latched_phase is not None:
    phase = self._latched_phase
    self._latched_phase = None
elif self.controller is not None:
    phase = "executing"
else:
    phase = "idle"
# 注释为讲解补充：阶段在下一次 tick 才消费，避免到达状态被后续步覆盖
```

| 失败情形 | 可观察表现 | 责任方与恢复 |
| --- | --- | --- |
| 模型缺 JSON 块或键不匹配 | `StreamingDuplexAgent` 记录 `parse` 或 `invalid_action` 并结束 episode；`LiveConsoleServer` 置 `goal_active=False` 并报错 | 评估层结束该回合；交互层等待用户新指令，不自动重放 |
| 模型请求 429、5xx 或传输错误 | `OpenAIChatTransport` 对可重试状态最多尝试 4 次，指数退避 | 传输层重试；仍失败则上抛，由调用方决定 |
| 用户暂停或取消 | 旧请求被取消，`paused=True` 时不启动新规划；恢复事件只解除暂停并触发新规划 | 不恢复旧动作；新计划基于最新帧 |
| worker 超时或管道断开 | `_LocalStreamingWorkerProcess` 终止子进程并抛 `EpisodeLostError` | `JsonPoseAgent` 有重试；`StreamingDuplexAgent` 未捕获该异常，需上层处理 |

## 关键机制与设计取舍

下面每组先列源码事实，再给出基于这些事实的设计分析；评价部分是本文推断，不代表作者原意。

### 机制：观察版本与场景栅栏

读图目标：看一次事件如何让在途请求失效，并只让最新版本提交。

```mermaid
flowchart TD
  accTitle: 事件如何推进版本并淘汰旧规划
  A([事件到达]):::entry --> B[场景版本加一]:::warn
  B --> C{暂停或停止}:::core
  C -->|是| D[取消并暂停]:::danger
  C -->|否| E[读取最新帧与备注]:::core
  E --> F{版本与请求号匹配}:::core
  F -->|否| G[丢弃旧动作]:::danger
  F -->|是| H([提交最新动作]):::ok
```

`scene_rev` 是 agent 内的单调计数器：每条 `EnvEvent` 到达都会加一，空闲且有在途请求时的大幅画面变化也会加一；暂停/停止会取消当前请求，改口则让旧请求过期并触发新规划。`req_id` 在每次启动规划时递增；提交前同时检查两者，旧版本或旧请求一律丢弃。这是一种**乐观校验**。

它不是锁：新请求可与旧请求短暂重叠，旧请求不会阻塞新规划；==事件备注只在提交成功后清空，丢弃的请求不会吃掉改口==。它和 [Optimistic Offline Lock](https://martinfowler.com/eaaCatalog/optimisticOfflineLock.html) 共享“提交前核对版本”的思路，但这里的提交不是事务，无法把动作与画面变化原子绑定。

```python
# benchmarks/core/duplex_agent.py：事件与结果提交前的版本检查（节选）
while pending_events and pending_events[0].t_sim <= pkt.t_sim:
    ev = pending_events.pop(0)
    await env.inject_event(ev)
    dispatched_events.append(ev.to_dict())
    scene_rev += 1
    if ev.kind in ("pause", "stop"):
        paused = True
        _prune_pipes()
    # ... instruction_update 与 user_utterance 只改写通知，不直接写动作

if stop_event.is_set() or paused or pipe.rev != scene_rev or pipe.req_id != latest_req_id:
    stats["stale_discards"] += 1
    # ... 旧结果只记 TurnTrace，不进入 messages
else:
    pending_event_notes.clear()
    messages.append(pipe.user_msg)
    # ... 解析、补偿并提交动作
```

| 取舍 | 源码事实 | 边界与影响 |
| --- | --- | --- |
| 版本只做单调计数 | `scene_rev += 1` 出现在事件、空闲突变与部分中断路径 | 不验证客户端版本来源；所有版本都由 agent 本地生成 |
| 不锁住旧请求 | 新请求可先启动，旧请求在取消前可能已上传或完成 | 产生额外请求费用；但旧结果不会进入 `messages` |
| 备注延迟清空 | `pending_event_notes.clear()` 只在提交成功后执行 | 丢弃的请求保留用户事件，下一次规划仍能看到 |
| 暂停与恢复不续跑 | `pause` 清当前请求且不触发规划，`resume` 重新触发 | 用户恢复的是任务，不是旧动作 |

==旧结果只记轨迹，不进入消息历史==。

::success[版本校验与单写者执行权同时成立，旧计划才不会落地]

### 机制：闭合 JSON 提前派发与重叠请求

读图目标：看新请求如何在旧请求取消前启动，以及提前返回如何缩短等待。

```mermaid
sequenceDiagram
  accTitle: 重叠请求与提前派发如何缩短等待
  participant F as 帧流
  participant A as 编排器
  participant T as 传输
  participant M as 模型

  F->>A: 新帧或改口
  A->>A: 版本加一
  A->>T: 发起新请求
  T->>M: 上传请求体
  T->>T: 取消更旧请求
  M-->>T: 闭合JSON提前返回
  T-->>A: 提前停止结果
  A->>A: 版本匹配后提交
```

`make_early_action_predicate` 只在看到成对反引号后尝试解析，并要求整个 JSON 块通过 schema 校验；一旦通过，SSE 循环立即停止读取并关闭响应。**提前派发**让模型不必把动作后的解释生成完，动作可以先落地；==提前停止保留的是动作，不一定保留动作后的解释==。

代价是历史里只保留提前停止时的文本，模型后续的补充说明不会进入上下文；`early_stopped` 会记入指标。默认 `max_concurrent_requests=2`，新请求体上传完成后会取消更旧的请求，所以同时在途的 HTTP 与 SSE 请求数有上界，但重叠窗口确实存在。

```python
# benchmarks/core/duplex_agent.py：make_early_action_predicate
def _predicate(text: str) -> bool:
    if think_end and "<think>" in text and think_end not in text:
        return False
    if text.count("```") < 2:
        return False
    try:
        JsonBlockProtocol.extract_action(text, action_schema, think_end=think_end)
        return True
    except (NoActionBlockError, InvalidActionError):
        return False
```

```python
# benchmarks/core/model.py：SSE 循环中的提前停止（节选）
if delta.get("content"):
    chunk = str(delta["content"])
    content_parts.append(chunk)
    if (
        early_stop_predicate is not None
        and ("`" in chunk or "\n" in chunk)
        and early_stop_predicate("".join(content_parts))
    ):
        early_stopped = True
        finish_reason = str(choice.get("finish_reason") or "early_action_stop")
        should_break = True
        break
```

| 取舍 | 源码事实 | 边界与影响 |
| --- | --- | --- |
| 提前停止依赖格式 | 只有完整 JSON 块通过 `extract_action` 才触发 | 思考文本中的 JSON 示例或未闭合块不会触发 |
| 提前停止会截断后续文本 | 传输停止后 `model_res.text` 为已收片段 | 历史中的 assistant 内容可能不含动作后的解释 |
| 重叠请求有上界 | 信号量控制并发，上传完成后清理更旧 pipe | 新请求上传失败时，旧请求也不会被当作当前请求提交 |
| 重试会改变请求节奏 | 429 与 5xx 退避后重试，旧请求仍受版本检查 | 重试请求可能已有新版本，提交前仍需核对 |

::warning[提前停止依赖动作块闭合，思考文本里的 JSON 示例不会触发]

### 机制：运动抢占、细动作保护与增量补偿

读图目标：看自动重规划何时等待、何时补偿后抢占。

```mermaid
flowchart TD
  accTitle: 运动中重规划如何决定抢占还是等待
  A([中段重规划]):::entry --> B[读取最新状态]:::core
  B --> C{动作执行中}:::core
  C -->|否| D[直接规划]:::core
  C -->|是| E{夹爪或细对齐}:::core
  E -->|是| F[等动作结束]:::warn
  E -->|否| G[补偿后抢占]:::ok
  D --> H([提交新动作]):::ok
  F --> H
  G --> H
```

`compensate_action_delta` 只修正非零的位置与姿态增量：目标等于观察快照值加原动作，新动作等于目标减当前值；角度用 `_wrap_pi` 归一化，夹爪与零增量保持原值。这种**增量补偿**让模型在旧状态上规划时，剩余动作仍朝向同一个目标；==补偿只改剩余目标，不撤销已经走过的轨迹==。

补偿读取的是观测快照，不是提交瞬间状态；==补偿只能缩小误差，不能保证提交瞬间仍一致==。

`is_fine_action` 构成**细动作保护**：夹爪动作或位移不超过 3cm、转角不超过 0.25rad 的动作会让自动中段重规划让位；显式改口不受此限制。补偿仍是尽力而为，`set_action` 只替换控制器，不比较状态版本，worker 可能在观测与提交之间又走了几步。

```python
# benchmarks/core/duplex_agent.py：compensate_action_delta（节选）
# 位于函数体内部：out 与 adjusted 已在函数开头初始化
for part, quantities in action.items():
    if "gripper" in part.lower() or part not in state_at_obs or part not in state_now:
        out[part] = dict(quantities)
        continue
    obs_part, now_part = state_at_obs[part], state_now[part]
    new_q: dict[str, float] = {}
    for q, raw_delta in quantities.items():
        d = float(raw_delta)
        if d == 0.0 or q not in obs_part or q not in now_part:
            new_q[q] = d
            continue
        target = float(obs_part[q]) + d
        diff = target - float(now_part[q])
        if q in _ANGLE_QUANTITIES:
            diff = _wrap_pi(diff)
        comp = round(diff, 4) + 0.0
        if abs(comp - d) > 1e-4:
            adjusted = True
        new_q[q] = comp
    out[part] = new_q
# ... 返回 out, adjusted
```

| 取舍 | 源码事实 | 边界与影响 |
| --- | --- | --- |
| 只补偿剩余量 | 目标取 `state_at_obs + delta`，再减 `state_now` | 已经走过的轨迹不回滚；方向正确但耗时可能更短 |
| 夹爪不补偿 | 名称含 `gripper` 的部件原样保留 | 夹爪是速率或符号指令，不按位置差重算 |
| 细动作保护 | 夹爪动作与非零小位移都算细动作 | 全零动作也会被判为细动作，自动规划不会在保持动作上抢占 |
| 提交仍有竞态 | `set_action` 未校验状态版本 | 状态在提交前继续变化时，补偿结果仍可能偏离目标 |

==已完成物理步不会回退==。

::warning[补偿不是原子比较并交换，提交前仍有状态窗口]

### 机制：移动端预取与全上下文校验

读图目标：看预取计划在什么条件下才能被提升为正式动作。

```mermaid
flowchart TD
  accTitle: 预取计划被复用的校验条件
  A([已有预取]):::entry --> B{整轮响应完成}:::core
  B -->|否| X[丢弃预取]:::danger
  B -->|是| C{画面未变化}:::core
  C -->|否| X
  C -->|是| D{上下文完全一致}:::core
  D -->|否| X
  D -->|是| E([提升为正式计划]):::ok
```

预取在 `output_text.done` 看到 `TASK` 时发起，动作仍要等 `response.done` 为 `completed`。`Duplex.decide` 的**全上下文校验**检查设备在线、帧差异、上下文（除 `past_frames`）逐键相等与任务异常；==预取必须通过完成、画面与上下文校验==，否则丢弃重拉。

新请求体写出后，`sent` 回调会取消旧的预取；已发出的旧请求则进入 `retired`，等新请求发送后再取消。顶层比较只遍历当前 context 的键，若调用方改变键集合，会漏掉旧预测中多出的键；native 版额外检查编辑 epoch、滚动与截图失效，比顶层更严格。

```python
# mobile_anydive/duplex.py：Duplex.decide（节选）
async def decide(self, frame, context):
    self.guard()
    p, self.warm = self.warm, None
    if p:
        if (
            not self.device.online
            or changed(p.frame, frame)
            or any(
                p.context.get(k) != v
                for k, v in context.items()
                if k != "past_frames"
            )
            or p.task.cancelled()
            or (p.task.done() and p.task.exception())
        ):
            self.stats["discarded"] += 1
            p.task.cancel()
            p = None
    if not p:
        p = self._launch(frame, context, "plan")
    # ... 等待期间若画面变化，未 sent 立即取消，已 sent 转入 retired
```

| 取舍 | 源码事实 | 边界与影响 |
| --- | --- | --- |
| 预取换取低延迟 | `output_text.done` 时用当前画面提前请求 | 预取也可能被丢弃并计费；请求预算包含预取 |
| 上下文逐键比较 | 排除 `past_frames`，其余键必须相等 | 历史帧可不同，但当前帧与任务历史必须一致 |
| 旧请求延迟取消 | `sent` 后才取消旧的 `retired` 请求 | 旧请求可能已开始推理并产生费用 |
| 顶层键集合假设 | 只遍历新 context 的键 | 调用方必须保持 context 键集合稳定；native 版检查更严格 |

==预取不是提前执行，只是提前准备可丢弃的结果==。

==预取命中也要支付完整请求费用==。

::success[预取命中必须同时满足整轮完成、画面一致、上下文一致]

## 实践建议与设计启示

### 选型：什么时候需要流式双工

```mermaid
flowchart TD
  accTitle: 是否需要流式双工运行时
  B{任务会中途改口}:::core
  B -->|不会| D([回合制]):::ok
  B -->|会| C{动作可抢占}:::core
  C -->|是| E([流式双工]):::ok
  C -->|否| F([本地门闩]):::warn
  E --> G{画面变化频繁}:::core
  G -->|是| H([增量补偿]):::warn
  G -->|否| I([固定步长]):::ok
```

如果任务不会中途改口，回合制更简单；如果动作一旦发出就不可抢占，就不应假装能双工，应把打断点前移到本地门闩或人工确认。==不可抢占的动作不应假装支持流式双工==；只有动作可抢占且画面变化频繁时，才值得付出重叠请求与补偿的复杂度。

### 排障：旧计划为什么覆盖了新画面

```mermaid
flowchart TD
  accTitle: 旧计划覆盖新画面的排障路径
  A([动作落在旧位置]):::danger --> B{版本是否递增}:::core
  B -->|否| C[事件未推进版本]:::danger
  B -->|是| D{回包是否最新}:::core
  D -->|否| E[缺少请求号校验]:::danger
  D -->|是| F{动作是否已派发}:::core
  F -->|是| G[记录不可回滚并补偿]:::warn
  F -->|否| H[提交前门闩拦截]:::ok
```

先查版本是否递增，再查结果提交是否比较请求号，最后确认动作是否已经派发。版本没动通常是事件没有进入版本循环；回包不新通常是缺少提交前校验；==先校验版本，再谈补偿==，已经派发的动作只能记录并补偿。

### 最小接入与部署边界

```mermaid
flowchart TD
  accTitle: 最小接入需要串起哪些文件和组件
  A([Python 3.11 环境]):::entry --> B[安装 LIBERO 环境]:::core
  B --> C[准备 registry 配置]:::core
  C --> D{运行方式}:::core
  D -->|实时| E([启动 live 控制台]):::ok
  D -->|评测| F([运行 stream 写轨迹]):::ok
```

```bash
# 1. 在 Linux 上准备 LIBERO 独立环境，首次安装
bash benchmarks/deploy/libero/install_libero.sh

# 2. 启动实时控制台（需 OPENAI_API_KEY）
python3 -m benchmarks live \
  --benchmark libero --split smoke --episode-index 0 \
  --model-config benchmarks/registry/gpt-6.1-terra.yaml \
  --reasoning-effort low --port 8772

# 3. 或运行连续视频流评测并写轨迹
python3 -m benchmarks stream \
  --benchmark libero --split smoke --limit 1 \
  --stream-hz 2.5 --clock wallclock \
  --context-policy windowed_images:5 \
  --model-config benchmarks/registry/gpt-6.1-terra.yaml \
  --output-dir runs/stream_libero
```

```yaml
# benchmarks/registry/gpt-6.1-terra.yaml（节选）
name: gpt-6.1-terra
transport: openai_chat
base_url: https://api.openai.com/v1
api_key_env: OPENAI_API_KEY
model: gpt-6.1-terra
profile: gpt6_terra
default_context_policy: windowed_images:5
```

```mermaid
flowchart TD
  accTitle: 控制台与仿真的部署边界
  subgraph Browser[浏览器]
    B[浏览器控制台]:::entry
  end
  subgraph Control[控制进程]
    L[LiveConsole]:::core
    E[StreamingDuplexAgent]:::core
  end
  subgraph Sim[仿真进程]
    W[LIBERO Worker]:::async
    S[(MuJoCo 仿真)]:::store
  end
  M[视觉模型 API]:::external
  O[(评测轨迹)]:::store
  B -->|WS 音视频| L
  L --> W
  E --> W
  L --> M
  E --> M
  W --> S
  E --> O
```

浏览器只通过 WebSocket 连接本机 `LiveConsole`；控制进程以 HTTP 与 SSE 访问模型，以独立进程管道访问 LIBERO worker；RoboDojo 可把 worker 换成 GPU 主机上的 HTTP bridge。评测进程与交互进程是两条替代入口，不应同时占用同一个仿真控制器。

::warning[交互与评测共用同一个仿真控制器会互相抢占状态]

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 模型延迟高，机器人 20Hz 持续推进 | 把感知版本与规划版本解耦，提交前检查 `rev` 与 `req_id` | 若模型低延迟且动作幂等，可简化为单请求；仍保留版本字段便于观测 | 让旧回复晚于新回复到达，预期旧动作被丢弃且执行器只收到一次提交 |
| 键鼠、手机、机械臂动作不可原子回滚 | 单写者执行权，提交后只记录前缀并抢占剩余量 | 若操作可撤销，可改为补偿事务；机器人需按当前位姿重算剩余增量 | 动作执行到一半时改口，预期旧动作不继续，剩余量按当前状态重算 |
| 语音流可能误触发，也可能中途改口 | 把语音当事件而非动作，打断点可前移或后移 | 背景噪声高时后移打断点，只认确认文本；低延迟场景可前移到语音起点 | 播放背景语音不触发停任务；确认 `TASK` 后才替换 revision |
| 多摄像头与长任务推高上下文成本 | 保留图像窗口与稳定前缀选项，区分历史与当前帧 | 模型不支持前缀缓存时，稳定 system prompt 的收益有限 | 中途改口后 system prompt 不变、新目标出现在 user 消息中 |
| 仿真依赖重、物理时钟不能停 | 用环境抽象隔离进程与时钟，抢占在接口层表达 | 轻量环境可去掉 RPC；必须保留 `preempt` 语义与终态观测 | worker 超时或重启后旧动作不复活，新请求从当前状态开始 |

```mermaid
flowchart TD
  accTitle: 迁移顺序与最小内核
  N0["版本校验"]
  N1["单写者"]
  N2["版本契约"]
  N3["最小内核"]
  N4["预取"]
  N5["并发"]
  N0 -->|"先保住"| N2
  N1 -->|"先保住"| N2
  N2 -->|"构成"| N3
  N2 -->|"之后再谈"| N4
  N2 -->|"之后再谈"| N5
```

==先保住版本校验与单写者，再谈预取和并发==；最小内核不是框架，而是版本契约。

### 证据边界与已知限制

- 源码核对至提交 `a28feb8`；运行 `benchmarks.tests.test_protocol` 与 `test_streaming_video` 共 19 项通过，未在本文环境复现真实 LIBERO、Isaac Sim、Android 真机与音频链路。
- DeepWiki 页面在本环境返回 429，未能作为线索使用；桌面与移动端测试只做了静态核对或部分运行，移动端测试因缺少 `av` 依赖未执行。
- `StreamingDuplexAgent` 对解析失败直接结束 episode，没有桌面端的多轮格式纠正；`EpisodeLostError` 也只有 `JsonPoseAgent` 明确重试。
- 运动补偿不是原子比较并交换；`set_action` 不校验状态版本，观测到提交之间仍可能发生位移，这是设计上的已知窗口。
- 顶层移动端预取比较只遍历当前 context 的键；调用方必须保持键集合稳定，否则旧预测可能漏比。
- 桌面 `holdUntil` 只拦下一次 dispatch，不撤回已进入驱动的输入；它的价值是给完整转写与本地决策留出时间窗，而非硬实时抢占。

```mermaid
flowchart TD
  accTitle: 验证前置如何避免放大旧计划风险
  N0["单写者验证"]
  N1["版本校验"]
  N2["并发与预取"]
  N3["优化"]
  N4["旧计划落地风险"]
  N0 -->|"通过后"| N1
  N1 -->|"确认后"| N2
  N2 -->|"再开展"| N3
  N3 -->|"未验证则放大"| N4
```

==先验证单写者与版本校验，再谈并发与预取==，否则优化只会放大旧计划落地的风险。

::warning[把“已提交”当成“可回滚”会制造更隐蔽的错误：正确做法是记录已发前缀、标出不确定状态，再基于新画面重新规划]

## 参考来源

### 相关高星 GitHub 仓库

- [saadkamal/opensky](https://github.com/saadkamal/opensky)：AnyDive 桌面端的 Electron 壳与桌面适配来源，帮助理解 Pilot、预览模式与系统权限边界。
- [walidboulanouar/freefall](https://github.com/walidboulanouar/freefall)：AnyDive 移植的流式命令、安全门与画面变化检测来源，可对照“边生成边执行”的另一种实现。
- [google-research/android_world](https://github.com/google-research/android_world)：Android 动态评测环境，帮助理解移动端的任务约束与设备控制边界。
- [Lifelong-Robot-Learning/LIBERO](https://github.com/Lifelong-Robot-Learning/LIBERO)：单臂机器人操作 benchmark，AnyDive 的 LIBERO 流式 worker 与任务 schema 建立在其上。
- [RoboDojo-Benchmark/RoboDojo](https://github.com/RoboDojo-Benchmark/RoboDojo)：双臂机器人操作 benchmark，可对照 AnyDive 的子块拆分、队列抢占与 GPU 部署边界。

### 相关深度文章与官方资料

- [OpenAI Realtime API：Getting started](https://developers.openai.com/api/docs/guides/realtime)：说明 Realtime 会话的打断、工具调用与连接方式，帮助定位 AnyDive 只把语音当输入事件的设计。
- [OpenAI Realtime API：Voice activity detection](https://developers.openai.com/api/docs/guides/realtime-vad)：说明 `speech_started`、`speech_stopped`、`create_response` 与 `interrupt_response` 的含义，帮助理解 Live 控制台为何关闭模型侧自动响应。
- [Martin Fowler：Optimistic Offline Lock](https://martinfowler.com/eaaCatalog/optimisticOfflineLock.html)：用版本在提交前检测冲突的经典模式，可对照 AnyDive 的 `rev` 栅栏及其“非事务提交”边界。
