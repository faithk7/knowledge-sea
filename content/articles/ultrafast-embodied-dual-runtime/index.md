---
slug: ultrafast-embodied-dual-runtime
title: UltraFast Embodied 源码导读：VLA 与 RUA 双运行时的执行图、缓存与异步边界
summary: 从 GR00T N1.7 单卡静态图到 RUA 八卡角色运行时，拆解固定形状执行图、滚动前缀缓存、异步 Observer 与推测解码提交，并给出可复现的接入与验证路径。
topics:
- open-source
- agent-orchestration
tags:
- architecture
- runtime
- kv-cache
- state-machine
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/ultrafast-embodied/ultrafast-embodied
  references: []
  generated_at: 2026-12-24T02:11:33.874Z
---

# UltraFast Embodied 源码导读：VLA 与 RUA 双运行时的执行图、缓存与异步边界

## 核心结论

- 仓库提供的不是通用推理框架，而是两套按硬件与工作负载裁剪的执行栈：VLA 面向单卡固定形状的 GR00T N1.7，RUA 面向八卡 A800 上的 Lento 1.0 机器人 Agent。
- ==性能主要来自把高频控制下沉到设备图，把 CPU 留在输入装填、协议与工具边界==；代价是形状、提示词或部署拓扑变化时要重新捕获或重新配置。
- RUA 的异步 Observer 是有确认阈值、单元格版本和中断回调的控制面，不是后台日志。旧单元格的裁决必须丢弃，不能覆盖新动作。

| 维度 | VLA | RUA |
| --- | --- | --- |
| 工作负载 | GR00T N1.7 视觉语言动作策略 | Lento 1.0 机器人使用 Agent |
| 输入输出 | 双路 256 RGB、状态、提示词到 16 步动作 | 双相机、状态、代码历史到 Python cell 与运动原语 |
| 硬件 | 1 张 RTX 4090 或 1 张 RTX 5090 | 8 张 A800 80 GB，TP8 |
| 延迟口径 | CPU 输入到 CPU 收到解码动作 | 上一步结束到下一步开始，含相机采集 |
| 公开结果 | 10.200 ms 与 4.7207 ms | 1,594.5 ms 降到 778.1 ms，2.05 倍 |

## 背景

Embodied AI 的延迟不只在模型 FLOPs。图像缩放与归一化、提示词拼接、状态归一化、图捕获、CPU 与 GPU 传输、动作反归一化，都会进入从观测到动作的闭环。项目主页把两条路线并列：VLA 走单卡固定形状策略，RUA 走多角色机器人 Agent，二者分别压缩模型时延与动作间隔。

```mermaid
classDiagram
  accTitle: 仓库与论文如何解释系统
  class N0["仓库源码 README 项目页"]
  class N1["VLA"]
  class N2["RUA"]
  class N3["Lento 1.0 论文"]
  class N4["Agent-Robot 接口"]
  class N5["动作原语"]
  class N6["闭环反馈"]
  N0 ..> N1 : 说明实现
  N0 ..> N2 : 说明实现
  N1 ..> N2 : 共享实现少
  N3 ..> N2 : 仅作背景资料
  N3 ..> N4 : 从该角度解释
  N4 ..> N2 : 解释设计动机
  N4 ..> N5 : 强调少而完整
  N5 ..> N6 : 偏差方差权衡
```

仓库把 VLA 与 RUA 放在同一个根目录，但两者的进程模型、缓存策略和验证方式几乎不共享实现。Lento 1.0 论文则从 Agent-Robot Interface 的角度解释 RUA 一侧的设计动机，重点是少而完整的动作原语与闭环反馈之间的偏差方差权衡。本文以仓库源码、README 和项目页为准，把论文作为解释接口取舍的背景资料，不把论文结论当作本仓库已复现的实验。

本轮 DeepWiki 索引页返回访问限制，未作为证据来源。以下机制均以仓库源码、README、基准配置和官方项目页交叉核对；无法从材料确认的部署细节会明确写出。

## 深入分析

```mermaid
classDiagram
  accTitle: 系统由哪三层证据构成
  class N0["单卡 VLA 执行图"]
  class N1["八卡 RUA 角色运行时"]
  class N2["共享数值门禁"]
  N0 ..> N2 : 共享
  N1 ..> N2 : 共享
```

本文把系统拆成三层证据：单卡 VLA 执行图、八卡 RUA 角色运行时，以及两者共享的数值门禁。阅读顺序是先看全景与进程边界，再沿一次动作间隔走完控制链路，最后抽取四条可迁移机制。

## 系统全景

典型用例是 LIBERO-10 的 task 0、seed 0：控制环发出一个 Python cell，机械臂执行多步，Observer 在动作过程中异步检查双相机，下一轮 Planner 读取告警并重规划。约束是动作间隔包含相机采集、不包含动作执行，同时动作 token 要与 vLLM 基线保持一致。

**图 1　RUA 八卡运行时的进程分工**

```mermaid
flowchart TD
    accTitle: RUA 八卡运行时的进程分工
    subgraph Client[控制进程]
        Loop([RPent 控制环]):::entry
        Obs[异步 Observer]:::async
        Sim[LIBERO 仿真]:::external
    end
    subgraph Service[本机服务进程]
        API[Planner 接口]:::core
        Frame[(帧存储与定位)]:::store
        Manifest[角色清单]:::core
    end
    subgraph GPU[八卡 A800]
        GPUInfer[GPU 推理]:::core
    end
    Loop --> Sim
    Loop --> API
    Loop --> Manifest
    Obs --> API
    Obs -.->|告警| Loop
    API --> Frame
    API --> GPUInfer
    Frame --> GPUInfer
```

`RPent 控制环`、`异步 Observer` 和 `LIBERO 仿真` 在控制进程，`Planner 接口`、`帧存储与定位`、`角色清单` 在本机服务进程，`GPU 推理` 独占八卡。Observer 只通过 HTTP 进入 Planner 接口，告警再经共享状态与回调回流到控制环；中断不是模型直接写控制状态，而是由控制环消费。

**图 2　VLA 单卡执行图的边界**

```mermaid
flowchart TD
    accTitle: VLA 单卡执行图的边界
    subgraph Host[主机 CPU]
        Input([观测与噪声]):::entry
        Pack[请求打包]:::core
        Out[动作解码]:::ok
    end
    subgraph Device[单卡 GPU]
        Graph[固定形状执行图]:::core
        Kernels[融合 CUDA 算子]:::async
    end
    subgraph Disk[本地存储]
        Weights[(权重与校准帧)]:::store
    end
    Input --> Pack
    Weights --> Graph
    Pack --> Graph
    Graph --> Kernels
    Kernels --> Out
```

VLA 的边界更窄：CPU 只装填观测与噪声，GPU 执行固定图并解码动作，权重与校准帧放在本地存储。请求路径上没有别的服务，因此图捕获和数值门禁可以独立于 RUA 的角色协议演进。

| 子系统 | 组件与符号 | 调用方 | 输入到输出 | 状态归属 | 源码 |
| --- | --- | --- | --- | --- | --- |
| RUA 控制 | `StatelessCodeLoop` | RPent CLI 与仿真 | 任务与观测到 Python cell 与 cell 记录 | 会话、cell 历史、告警 | `runtime/RPent/rpent/stateless/loop.py` |
| RUA 控制 | `AsyncEnvironmentObserver` | 工具钩子与控制环 | 动作快照到裁决或中断 | 待确认窗口、待处理异常 | `runtime/RPent/rpent/stateless/async_observer.py` |
| RUA 控制 | `Runtime` | HTTP 与 Role RPC | 请求到 token、mask 或 point | 模型句柄、锁、Rolling | `runtime/engine/server.py` |
| RUA 控制 | `FramePairs` 与 `Shared` | Planner 与 Grounder | 帧与引用到 RGB、GPU 视图、表面点 | 最近八对帧、分割视图 | `runtime/engine/gap_cache.py`、`runtime/engine/shared.py` |
| RUA 控制 | `StackManifest` | RPent 客户端 | 无到角色端点 JSON | 端点与能力 | `runtime/engine/server.py` |
| RUA 控制 | `Lento` 与 `Engine` | Runtime 与 Rolling | 前缀与后缀到 token 与统计 | KV、GDN 槽、draft 缓存 | `runtime/RUAInfer/ruainfer/models/ultrafast/lento.py`、`graphs.py` |
| VLA 单卡 | `Runtime` 与 `Model` | quickstart 与基准脚本 | 观测与噪声到动作 | 图地址、输入缓冲、步号 | `VLA/GR00T-N1.7/RTX-4090/src/runtime.py`、`RTX-5090/src/engine/runtime.py` |
| 验证与基准 | `run_tests`、`exact`、`limits` | 开发者与基准脚本 | 固定帧到数值报告与闭环结果 | 审计、阈值、计时 | `VLA/GR00T-N1.7/RTX-4090/tests/`、`RUA/Lento-1.0/benchmarks/` |

| 边界 | 独立原因 | 合并后的问题 |
| --- | --- | --- |
| 控制进程与服务进程 | 仿真与工具执行会长时间阻塞，服务进程要独占 GPU 与图捕获 | 动作等待与模型排队互相拖尾，难以定位是哪一侧的延迟 |
| Planner 与 Observer 运行时 | 两者共享只读权重，但 KV、GDN 槽与请求锁必须分开 | 异步观察会覆盖 Planner 的前缀，或者互相阻塞请求队列 |
| 帧存储与模型服务 | 帧引用有 episode 生命周期，角色之间需要可解析的 token | 每次请求都携带 RGB 会放弃复用、放大传输，并让协议依赖图像格式 |
| VLA 与 RUA | 一个是固定形状静态图，一个是变长历史与多角色服务 | 要么把静态图退化，要么为每种工具历史复制大量分支 |
| 运行时与验证 | 图内数值一致性与闭环成功率是两种证据 | 用成功率掩盖数值偏差，或用数值通过替代闭环验证 |

## 核心组件逐一拆解

按全景图拆成三个子系统、七个组件。每个组件先给用途与图，再给源码证据和组件级小结；子系统在组件之后收束。

### RUA 控制子系统

#### 组件：StatelessCodeLoop

**用途。** 把 Planner 的计划落到一次 Python cell 执行，并维护 cell 历史、工具钩子与 Observer 告警。它不负责模型推理，也不直接判断动作安全；这些交给工具层和 Observer。

**图 3　一个 Python cell 的执行与回流**

```mermaid
flowchart TD
    accTitle: 一个 Python cell 的执行与回流
    A([用户任务与观测]):::entry --> B[组装本轮上下文]:::core
    B --> C{Planner 提交成功}:::core
    C -->|是| D[[执行 Python cell]]:::async
    C -->|否| E[记录失败并重试]:::warn
    D --> F{Observer 中断}:::warn
    F -->|是| G[注入告警重规划]:::core
    F -->|否| H([进入下一轮]):::ok
    E --> B
```

提交成功后才把预测单元格编号传给 `begin_cell`，并在 `finally` 中 `end_cell`。图中的中断分支不是 cell 自己发现的，而是 Observer 通过 `toolkit.interrupt_cell_for_replan` 触发；`ToolCancelled` 被记成 `observer_interrupted`，告警在下一轮注入。

`set_act_completed_hook` 与 `set_act_step_hooks` 把 ACT 的开始、步进、完成和完成后的观察分开，避免把一次运动当成一个黑盒。

**源码证据。** `runtime/RPent/rpent/stateless/loop.py` 的 `StatelessCodeLoop.solve`（节选；注释为讲解补充）：

```python
# 节选：runtime/RPent/rpent/stateless/loop.py，StatelessCodeLoop.solve
predicted_cell = toolkit.current_cell + 1
if self.async_observer is not None:
    ref_images = (
        _select_observer_reference_images(turn_images)
        if not self.no_images and self.async_observer.config.include_images
        else []
    )
    # 先登记单元格身份，再让工具产生副作用，观察快照才能绑定到正确版本。
    self.async_observer.begin_cell(predicted_cell, code, reference_images=ref_images)
exec_started = time.monotonic()
try:
    exec_result = toolkit.execute_tool("python", {"code": code})
    cancelled_at_cell_return = stop_event.is_set()
finally:
    # 即使 cell 抛错或中断，也要关闭观察窗口，避免留下悬挂的单元格。
    if self.async_observer is not None:
        self.async_observer.end_cell(predicted_cell)
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 每个 cell 先 `begin_cell` 再执行，`finally` 中 `end_cell`；ACT 的开始、步进、完成和完成后的观察分别挂钩。 |
| 必须保持 | 观察快照必须绑定 `cell_index` 与 `act_index`；同一 cell 的告警在下一轮 Planner 上下文中消费。 |
| 防住的故障 | cell 抛错或中断后观察窗口悬挂；把运动黑盒化成单次调用导致漏掉中途异常。 |
| 可迁移实践 | 适用于工具调用有副作用、执行时间长的 Agent。代价是每个工具要暴露生命周期钩子；更简替代是只在工具返回后检查。最小契约是 begin/end 与版本号。 |
| 边界测试 | 让 cell 在 `execute_tool` 中抛错，断言 `end_cell` 仍被调用；再让 cell 1 的 Observer 在 cell 2 开始后才返回，断言它只能进入待确认或被标 stale，不能中断 cell 2。 |

#### 组件：AsyncEnvironmentObserver

**用途。** 在动作执行中或动作结束后，用另一个模型视角检查双相机与遥测；它只提交裁决、确认异常和请求中断，不执行动作，也不直接改写 Planner 的上下文。

**图 4　一次 Observer 裁决的生命周期**

```mermaid
stateDiagram-v2
    accTitle: 一次 Observer 裁决的生命周期
    [*] --> 已提交: 快照入队
    已提交 --> 检查中: 工作线程取走
    检查中 --> 已过期: 单元格已推进
    检查中 --> 待确认: 首次异常
    待确认 --> 正常: 未达阈值
    待确认 --> 已确认: 再次异常
    已确认 --> 已中断: 仍在执行
    已确认 --> 已告警: 已进入规划
    正常 --> [*]
    已过期 --> [*]
    已中断 --> [*]
    已告警 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已提交 | `submit_act_step` 入队 | 只保留最新快照 | 工作线程取走 |
| 检查中 | 工作线程取走 | 需绑定 cell 与 act | 发起 Observer 请求 |
| 待确认 | 首次异常 | 窗口长度为阈值加一 | 再等一次 |
| 正常 | 窗口未达阈值 | 不产生中断 | 记录并结束 |
| 已确认 | 连续异常达到阈值 | 只有当前单元格仍在执行才可中断 | 进入中断或告警 |
| 已中断 | 执行中确认 | 清空 approach anchor | 注入待处理异常 |
| 已告警 | 规划中确认 | 可取消当前 turn | 下一轮消费 |
| 已过期 | 单元格推进或 act 结束 | 不做任何中断 | 标记 stale |

`待确认` 只累计异常窗口，默认窗口长度是 `mid_act_confirm_count + 1`，达到阈值才进入 `已确认`。进入 `已中断` 需要 `_phase == "executing"` 且 `_active_cell` 与事件单元格一致；规划阶段的告警转到 `已告警`，由 `on_planner_interrupt` 取消当前 turn。

**源码证据。** `runtime/RPent/rpent/stateless/async_observer.py` 的 `_handle_mid_act_verdict`（节选；注释为讲解补充）：

```python
# 节选：runtime/RPent/rpent/stateless/async_observer.py，_handle_mid_act_verdict
act_key = (event.cell_index, event.act_index)
window_len = (
    1 if self.config.mid_act_confirm_count == 1 else self.config.mid_act_confirm_count + 1
)
with self._mid_act_cond:
    if (
        self._closed
        or act_key == self._expired_mid_act
        or event.cell_index < self._last_executed_cell
    ):
        # 单元格已经推进或动作已结束，迟到裁决只能丢弃。
        verdict.status = "stale"
        self._stats["stale"] += 1
    elif event.cell_index in self._interrupted_cells:
        # 该单元格已处理过：只记账，不再触发第二次中断。
        self._stats["anomalies"] += 1
    else:
        win = self._mid_act_windows.get(act_key)
        if win is None:
            win = deque(maxlen=window_len)
            self._mid_act_windows[act_key] = win
        win.append(True)
        confirmed = sum(win) >= self.config.mid_act_confirm_count
        if not confirmed:
            self._stats["mid_act_unconfirmed_anomalies"] += 1
        elif self._phase == "executing" and self._active_cell == event.cell_index:
            self._stats["anomalies"] += 1
            self._stats["mid_act_anomalies"] += 1
            self._interrupted_cells.add(event.cell_index)
            self._clear_approach_anchor_locked()
            self._pending_anomalies.append(verdict)
            self._mid_act_mailbox = None
            interrupt_phase = "executing"
            cell_cb = self._cell_interrupt_cb
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | latest-wins 邮箱、单飞工作线程、确认窗口和执行阶段判断共同决定是否中断。 |
| 必须保持 | 裁决必须带 cell 与 act 版本；只有当前单元格仍执行且达到确认阈值时才允许中断。 |
| 防住的故障 | 单次误报打断动作；上一单元格的迟到告警打断下一单元格；动作结束后仍清空新锚点。 |
| 可迁移实践 | 适用于异步审查会返回迟到结果的系统。代价是确认阈值带来检测延迟；更简替代是同步检查，但会拉长关键路径。最小契约是版本号、确认窗口和中断回调。 |
| 边界测试 | 在默认阈值下只注入一次异常，断言不中断；在第 3 次检查前再注入一次，断言当前单元格收到中断；把第二次异常延迟到下一单元格开始后，断言只增 stale 计数。 |

#### 组件：Runtime 与 TP8 引擎

**用途。** `Runtime` 把一个 HTTP 端口上的 Planner、Observer、Grounder 和 Segmenter 请求分派到同一进程里的不同模型与门禁；`Lento` 与 `Engine` 负责八卡 TP8 的图捕获、缓存与前向。

它解决的问题是把多角色模型放进一个可校验的服务边界，同时保持每个角色的可变状态互不覆盖。职责边界是模型执行与角色协议；规划、观察与帧生命周期仍分别由 RPent 和 `FramePairs` 掌握。

**图 5　RUA 服务与推理引擎的类型关系**

```mermaid
classDiagram
    accTitle: RUA 服务与推理引擎的类型关系
    class Runtime {
        +model Dynamic
        +observer Dynamic
        +rolling Rolling
        +shared Shared
        +chat()
    }
    class Dynamic {
        +observer_engine()
    }
    class Lento {
        +generate()
        +_forward()
    }
    class Engine {
        +prepare()
        +run()
    }
    class Rolling {
        +chat()
        +preview_text()
    }
    class Shared {
        +perceive()
        +ground_surface()
    }
    class FramePairs {
        +publish()
        +resolve()
    }
    class Grounder {
        +ground()
    }
    Runtime *-- Dynamic
    Runtime *-- Rolling
    Runtime *-- Shared
    Runtime ..> FramePairs
    Dynamic --|> Lento
    Lento --|> Engine
    Rolling ..> Lento
    Shared *-- Grounder
```

图中的 `Runtime *-- Dynamic` 与 `Dynamic --|> Lento`、`Lento --|> Engine` 分别对应 `server.py`、`models.py`、`lento.py`、`graphs.py` 的真实持有与继承关系；`Rolling ..> Lento` 对应 `Rolling.m`，`Shared *-- Grounder` 对应 `Shared.g`。类型注解只作约定，真正拦截靠 `Rolling.__init__` 的窗口校验、`Engine.run` 的 `limit` 与 `length` 校验、`FramePairs.publish` 的相机顺序与分辨率检查。

| 用法 | 触发 | 输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| Planner 请求 | `/v1/chat/completions` 带 `tools` | 消息、工具定义、两路帧 | 代码 token；更新 Planner KV 与 GDN 槽 | 参数或形状错误返回 400，其余异常返回 500 |
| Observer 请求 | 同一路径不带 `tools` | 消息与观察视图 | 裁决文本；更新 Observer 独立缓存 | 观察器锁内异常返回 500 |
| 预览 | `/internal/preview` | 部分消息与工具定义 | 填充可确定的后缀，不返回 token | 与本次提交串行化，失败不落后台 |
| 分割 | Role RPC `perceive` | observation_id 与帧 | masks 与统计；清空并重建共享视图 | 帧形状或引用错误抛 ValueError |
| 定位 | Role RPC `ground` | 512 像素 RGB 与 query | 表面点坐标 | 非 512 像素或查询超长抛 ValueError |

`runtime/engine/server.py` 的 `Runtime.chat`（节选；注释为讲解补充）：

```python
# 节选：runtime/engine/server.py，Runtime.chat
if tools:
    if self.integrated:
        self.integrated.finish_preview()
    with self.model.lock:
        sh = self.shared
        resident = (
            len(sh.frames) == 2
            and len(sh.gpu) == 2
            and all(
                (im is f.rgb or np.array_equal(im, f.rgb))
                for im, f in zip(views, sh.frames)
            )
        )
        text, n, k, stats = self.rolling.chat(
            messages,
            sh.gpu if resident else views,  # 只有逐像素相同且相机顺序一致才复用 GPU 视图
            tools,
            limit=limit,
        )
```

`run.py` 还安装了 `NoVllm` 导入拦截器，优化路径一旦意外导入 vLLM 会直接报错；这与 `Runtime` 内的模型锁一起，把“优化栈”与“基线栈”隔开。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 单进程多角色，共享只读权重，角色各自持有 KV、请求锁与图；Planner 与 Observer 走同一 OpenAI 兼容入口。 |
| 必须保持 | Planner 与 Observer 的缓存、锁和 draft 状态不能互写；只有逐像素相同且相机顺序一致的两帧才可复用 GPU 视图。 |
| 防住的故障 | 异步观察覆盖 Planner 前缀；相机错配导致图像与状态对应错误；优化路径误加载 vLLM。 |
| 可迁移实践 | 适用于多个模型角色共享权重的本机服务。代价是进程内资源竞争与调试耦合；更简替代是每角色独立进程。最小契约是角色级锁、独立缓存和启动时模型探活。 |
| 边界测试 | 同时发起 Planner 与 Observer 请求，断言两者缓存内容不互写；把同一帧的像素改动但保持 observation_id 不变，断言 Planner 不会复用首视觉 token 之后的前缀。 |

#### 组件：FramePairs 与 Shared

**用途。** 用短生命周期 token 把双相机 RGB 与 Observer/Grounder 的引用绑定起来，并在 Planner 与分割、定位之间复用已编码的 GPU 视图。它解决的是“模型间传图”而不是图像存储。

**图 6　帧引用从发布到过期**

```mermaid
flowchart TD
    accTitle: 帧引用从发布到过期
    A([捕获双相机]):::entry --> B[发布帧引用]:::core
    B --> C[(最近八对)]:::store
    C --> D{引用仍有效}:::core
    D -->|是| E[取 RGB 或 GPU 视图]:::ok
    D -->|否| F[抛出过期错误]:::danger
    C --> G[[Grounder 定位]]:::async
    G --> H[写回表面点]:::ok
```

`publish` 用随机 token 生成引用，按 episode 清空旧表，只保留最近八对；`resolve` 强制两路相机顺序与 URL 完全匹配。Planner 的 `resident` 分支还要同时满足帧数与 GPU 视图数均为 2、逐像素相等，才会复用已编码视图，否则回退到新帧编码。

Grounder 的 `ground_image` 与 Observer 的 `observation` 使用不同 URI 前缀解析同一对帧；引用过期抛 `ValueError`，由 HTTP 层转成 400。>

**源码证据。** `runtime/engine/gap_cache.py` 的 `FramePairs.publish` 与 `resolve`（节选；注释为讲解补充）：

```python
# 节选：runtime/engine/gap_cache.py，FramePairs.publish / resolve
def publish(self, episode, oid, frames, photos=None):
    if tuple(f.camera for f in frames) != ("agentview", "wrist"):
        raise ValueError("Unexpected camera order")
    if any(f.observation_id != oid or f.rgb.shape != (512, 512, 3) for f in frames):
        raise ValueError("Invalid observation frames")
    token = secrets.token_hex(16)
    with self.lock:
        if self.episode != episode:
            self.pairs.clear()  # 新 episode 不继承旧引用，避免跨局错配
            self.episode = episode
        self.pairs[token] = (tuple(f.rgb for f in frames), photos)
        if len(self.pairs) > 8:
            self.pairs.popitem(last=False)  # 只保留最近八对，控制引用生命周期
    return token


def resolve(self, urls):
    if len(urls) != 2 or not all(u.startswith(PREFIX) for u in urls):
        raise ValueError("A frame reference requires a pair")
    token = urls[0][len(PREFIX):].split("/")[0]
    if urls != [PREFIX + token + "/" + k for k in ("agentview", "wrist")]:
        raise ValueError("Mismatched frame reference")
    with self.lock:
        pair = self.pairs.get(token)
    if pair is None:
        raise ValueError("Expired frame reference")
    return pair[0]
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 以 episode 为命名空间、随机 token 为键、八对为容量上限；帧引用只解析为 RGB 或已编码视图。 |
| 必须保持 | 相机顺序固定为 `agentview`、`wrist`；URL 必须成对；引用过期必须显式失败，不能回退到最近帧。 |
| 防住的故障 | 跨 episode 误用旧帧；Grounder 与 Observer 拿到不同步的相机；token 失效后静默取错图。 |
| 可迁移实践 | 适用于多模型共享同一观测的流水线。代价是容量与生命周期管理；更简替代是每次请求内联 RGB。最小契约是 token、相机顺序和过期错误。 |
| 边界测试 | 连续发布九对帧后解析第一对，断言抛出过期错误；只发布单路相机，断言发布失败；在 episode 切换后解析旧 token，断言旧表已清空。 |

#### 组件：RUAInfer 角色清单与协议

**用途。** 把逻辑角色与物理端点分开，让 RPent 只依赖 `planner`、`observer`、`grounder`、`segmenter` 四个角色名以及协议、能力和模型标识。它解决的是客户端与服务布局解耦，不负责调度或扩缩容。

**图 7　客户端如何发现角色端点**

```mermaid
flowchart TD
    accTitle: 客户端如何发现角色端点
    A([RPent 客户端]):::entry --> B[读取角色清单]:::core
    B --> C{角色存在}:::core
    C -->|是| D[按协议选择端点]:::ok
    C -->|否| E[停止并报错]:::danger
    D --> F[OpenAI 角色]:::external
    D --> G[Role RPC 角色]:::external
```

清单把 Planner 与 Observer 指向同一个 `openai_http` 端点，Grounder 与 Segmenter 走 `role_rpc`。客户端只依赖 `RoleEndpoint` 的 `protocol`、`capabilities` 和 `model_id`，不依赖进程内有几个模型；本地服务注册固定端点，动态扩缩容与跨机负载均衡材料未说明。

**源码证据。** `runtime/engine/server.py` 的 `serve`（节选；注释为讲解补充）：

```python
# 节选：runtime/engine/server.py，serve
qwen = RoleEndpoint(
    url="http://127.0.0.1:26793/v1",
    protocol="openai_http",
    model_id=MODEL,
    capabilities=("chat_completions", "tool_calling", "vision"),
    endpoint_id="qwen27b",
    api="openai",
)
roles = {"planner": qwen, "observer": qwen}
for cls, gateway, port, name in [
    (Grounder, LocalGrounderGateway, 28320, "molmo"),
    (Segmenter, segmenter_gateway, 29324, "fastseg"),
]:
    adapter = cls(runtime)
    srv = stack.enter_context(gateway(adapter, host=HOST, port=port))
    roles[adapter.role.value] = RoleEndpoint(
        url=srv.url,
        protocol="role_rpc",
        model_id=adapter.model_id,
        capabilities=adapter.capabilities,
        endpoint_id=name,
        api=adapter.role.value,
        extra={"adapter": "ultrafast"},
    )
manifest = StackManifest(
    stack="lento-integrated" if runtime.integrated else "lento-ultrafast",
    hardware="A800-TP8",
    roles=roles,
)
```

基线预设中的角色路由与优化服务保持同形：`runtime/RUAInfer/configs/lento/a800_8gpu.yaml` 把 `planner` 与 `observer` 都指向 `qwen27b`，把 `grounder` 与 `segmenter` 指向独立角色；优化服务只是在 `server.py` 中用本机实现替换端点。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 角色名与端点解耦，`RoleEndpoint` 携带协议、能力、模型标识与扩展字段；清单由服务端程序化生成。 |
| 必须保持 | 角色必须覆盖客户端需要的全部能力；同一角色在不同部署下可以换实现，但协议与能力字段不能漂移。 |
| 防住的故障 | 客户端硬编码进程布局；Grounder 与 Segmenter 的能力被错误当成 OpenAI 工具；缺角色时继续启动。 |
| 可迁移实践 | 适用于多模型、多协议的本地推理服务。代价是清单与真实端点需要同步；更简替代是固定端口与硬编码客户端。最小契约是角色、协议、能力和模型标识。 |
| 边界测试 | 删除 `grounder` 角色后启动客户端，断言在进入任务前报缺失角色；把 `observer` 指向错误协议，断言客户端在 `check-inference` 阶段失败而不是运行中才报错。 |

**RUA 子系统设计与实践**

| 维度 | 内容 |
| --- | --- |
| 分工 | 控制环拥有 cell 生命周期，Observer 拥有异常与中断生命周期，Runtime 拥有模型执行，FramePairs 拥有帧引用，Manifest 拥有发现。 |
| 共同保证 | 动作间隔内的异步观察不阻塞当前动作，只有确认异常才中断；模型状态与帧引用都有明确归属与过期规则。 |
| 设计取舍 | 固定 8 张 A800、TP8、共享只读权重、独立请求缓存；默认 `step-v1` 会等待检查结果，异步模式用于已发布的全量间隔。 |
| 可迁移实践 | 适用于带副作用的 Agent 与多个辅助模型。代价是生命周期钩子与版本管理；更简替代是同步检查与单模型。最小契约是 cell 版本、确认窗口、帧 token 和角色清单。 |
| 边界测试 | 在一次任务中注入迟到异常，断言 stale 计数增加且新单元格不被中断；终止服务后检查没有遗留的 GPU 进程或未关闭的帧引用。 |

### VLA 单卡执行子系统

#### 组件：GR00T Runtime 与静态图

**用途。** 在单张 4090 或 5090 上把 GR00T N1.7 的视觉编码、语言主干、动作头和四步去噪录成固定图；CPU 只负责装填输入、提交一次、取回解码后的动作。职责边界是固定提示词与固定形状，不承担多提示词批处理或动态形状。

**图 8　固定形状执行图的提交边界**

```mermaid
flowchart TD
    accTitle: 固定形状执行图的提交边界
    subgraph Host[主机 CPU]
        A([固定提示词]):::entry
        N([CPU 噪声]):::entry
        B[规范化观测]:::core
    end
    subgraph Dev[单卡 GPU]
        C[(固定输入缓冲)]:::store
        D[[startup 图]]:::async
        E[[body 图四次]]:::async
        F[设备端解码动作]:::ok
    end
    A --> B
    N --> B
    B --> C
    C --> D
    D --> E
    E --> F
```

`startup` 处理视觉、语言与投影，`body` 被 GPU 尾启动四次，末步才解码动作。输入缓冲和噪声地址在捕获时固定，CPU 只做装填和一次提交；`Runtime.infer` 对 CPU bfloat16 噪声和 `(1, 40, 132)` 形状的检查，是进入图前的最后一道门。

| 维度 | RTX 4090 | RTX 5090 |
| --- | --- | --- |
| 入口 | `VLA/GR00T-N1.7/RTX-4090/src/runtime.py` 的 `Runtime` | `VLA/GR00T-N1.7/RTX-5090/src/engine/runtime.py` 的 `Runtime` |
| 图结构 | `startup` 447 节点、`body` 241 节点，kernel-only | 分块 `engine`，startup 与 body 分离 |
| 精度与输出 | BF16 主干与分区混合精度，输出为 float64 动作 | 混合精度分块，设备端解码后返回 CPU |
| 公开结果 | 10.200 ms，LIBERO-10 448/500 | 4.7207 ms，447/500；动作校验 15/20 |

**源码证据。** `VLA/GR00T-N1.7/RTX-4090/src/runtime.py` 的 `Runtime._record`（节选；外文注释已译为中文，新增注释为讲解补充）：

```python
# 节选：VLA/GR00T-N1.7/RTX-4090/src/runtime.py，Runtime._record
def _record(self, part, fn):
    self.part = part
    self.segments[part] = []
    self.marks[part] = []
    self.trace = True
    g = torch.cuda.CUDAGraph(keep_graph=True)
    self.s.synchronize()
    g.capture_begin()
    try:
        fn()
    finally:
        g.capture_end()
        self.trace = False
    code = LIB.kernel_nodes(ct.c_void_p(g.raw_cuda_graph()))
    if code:
        raise RuntimeError(f"kernel-only conversion failed {code}")
    info = (ct.c_int * 16)()
    assert LIB.inspect(ct.c_void_p(g.raw_cuda_graph()), info) == 0
    self.audit[part] = list(info)
    # 只接受单根、单出口、无额外节点的图；不满足就拒绝，而不是带着隐式拷贝继续跑。
    assert list(info)[1:3] == [1, 1] and not any(list(info)[3:]), list(info)
    return g
```

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 两个静态图、固定输入地址、kernel-only 节点检查；CPU 只装填与提交，动作在 GPU 上解码。 |
| 必须保持 | 提示词与观测形状固定；输入缓冲地址不变；图必须单根、单出口、无隐式 memcpy 或 memset 节点。 |
| 防住的故障 | 动态形状触发重新捕获；CPU 与设备地址错配；带隐式拷贝的图在计时中混入额外同步。 |
| 可迁移实践 | 适用于小批量、固定形状的实时策略。代价是每个新提示词或新形状都要重新捕获；更简替代是 eager 执行。最小契约是固定缓冲、图审计和步号提交。 |
| 边界测试 | 更换提示词后构造实例，断言直接失败；审计每张图的节点类型与根尾数量，断言没有非 kernel 节点；交替两帧调用，断言动作仍逐元素等于参考。 |

**VLA 子系统设计与实践**

| 维度 | 内容 |
| --- | --- |
| 分工 | `Runtime` 捕获与提交图，`Model` 持有权重与缓冲区，算子内核执行数值计算，测试脚本负责审计与门禁。 |
| 共同保证 | 固定形状下输入地址与图结构稳定；四步去噪在同一张 body 图上完成；CPU 不按 token 往返。 |
| 设计取舍 | 单个固定提示词换取更短的图与更少的动态分支；4090 与 5090 分别实现，不强行共享同一份内核代码。 |
| 可迁移实践 | 适用于高频、小批、固定任务的在线模型。代价是灵活性；更简替代是通用动态引擎。最小契约是固定地址、图审计与设备端解码。 |
| 边界测试 | 在真实请求上改变 batch 或图像尺寸，断言在进入执行图前被拒绝；用结构审计断言每个请求只有一次 CPU 提交。 |

### 验证与基准子系统

#### 组件：固定帧门禁与基准口径

**用途。** 把数值一致性、动作误差、闭环成功率和时延分开记录，避免用一个数字替代全部正确性。它服务两类对象：VLA 的固定帧逐元素校验，以及 RUA 的请求计数、图验证与闭环结果。

**图 9　固定帧门禁与闭环评测的分工**

```mermaid
flowchart TD
    accTitle: 固定帧门禁与闭环评测的分工
    A([固定帧与种子]):::entry --> B[运行基线与优化版]:::core
    B --> C{逐元素误差达标}:::core
    C -->|是| D[记录数值报告]:::ok
    C -->|否| E[保留报告并非零退出]:::danger
    B --> F[[独立闭环仿真]]:::async
    F --> G[记录成功率]:::ok
```

`exact` 对中间张量与输出逐元素比较，`limits.json` 控制 KL、top-1、动作相对误差、最大误差与 RMSE；闭环则另跑 500 回合。5090 的公开报告通过 15/20 帧并因此整体失败，但闭环仍记录 447/500；这两个数字不能互相替代。

**源码证据。** `VLA/GR00T-N1.7/RTX-4090/tests/run_tests.py` 的 `exact`（节选）：

```python
# 节选：VLA/GR00T-N1.7/RTX-4090/tests/run_tests.py，exact
def exact(rt, y, r):
    for name, val in r.items():
        if name == "out":
            np.testing.assert_array_equal(y, val)
        else:
            got = getattr(rt, name)
            assert torch.equal(got, val), (
                name,
                torch.count_nonzero(got != val).item(),
                (got - val).abs().max().item(),
            )
```

`VLA/GR00T-N1.7/RTX-4090/tests/limits.json` 的门限字段（节选；JSON 不支持注释，字段含义见后文）：

```json
{
  "tf_kl_mean": 0.025,
  "tf_kl_p99": 0.25,
  "tf_kl_p99_pooled": 0.25,
  "tf_top1_all": 0.90,
  "tf_top1_confident": 0.97,
  "tf_accept_min": 0.97,
  "relative_action": 0.05,
  "max_action": 0.10,
  "action_rmse": 0.025
}
```

这些字段分别约束采样分布、top-1 一致率、动作相对误差、最大误差和 RMSE；它们描述数值一致性，不描述闭环任务是否完成。

**设计与实践**

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 固定帧、门限和闭环三套证据并列；数值检查保留失败报告并非零退出，闭环结果单独统计。 |
| 必须保持 | 计时、数值与成功率分开记录；任何一项失败都不能用另一项通过来覆盖。 |
| 防住的故障 | 用闭环成功率掩盖动作偏差；用单帧通过替代多帧与跨 seed 检查；失败后覆盖旧报告。 |
| 可迁移实践 | 适用于需要同时验证内核正确性与任务效果的推理优化。代价是基准时长与门限维护；更简替代是只做端到端 smoke。最小契约是固定输入、阈值、退出码与独立报告。 |
| 边界测试 | 人为把一次动作误差推到 `max_action` 以上，断言整体检查非零退出且报告保留；把闭环成功率与数值报告分开检查，断言二者不互相覆盖。 |

**验证子系统设计与实践**

| 维度 | 内容 |
| --- | --- |
| 分工 | 图内测试负责逐元素与图结构，门限文件负责数值阈值，基准脚本负责时延与闭环成功率。 |
| 共同保证 | 每次优化都能回答三个问题：图是否可接受、数值是否在门限内、闭环是否退化。 |
| 设计取舍 | 5090 的 15/20 数值报告与 447/500 闭环结果同时公开，说明项目把两类失败分开而不是合并成一个总分。 |
| 可迁移实践 | 适用于高风险推理内核的回归。代价是需要维护基线与多份报告；更简替代是只在 CI 跑固定帧。最小契约是输入版本、阈值和失败保留。 |
| 边界测试 | 运行同一固定帧集两次，断言两次报告与退出码一致；删除一份报告后重跑，断言旧失败不会被静默覆盖。 |

## 核心运行链路

下面四条链路沿用全景图中的名称：控制环、Observer、Planner 接口、TP8 引擎、帧存储与角色清单。第一条看启动，第二条看一次动作间隔的成功路径，第三条看设备端提交，第四条看失败恢复。

### 链路一：启动与角色发现

**图 10　RUA 八卡服务如何启动并暴露角色清单**

```mermaid
sequenceDiagram
    accTitle: RUA 八卡服务如何启动并暴露角色清单
    box 启动与推理进程
        participant R as run.sh
        participant L as launcher.py
        participant S as server.py
        participant E as Runtime
        participant M as 清单服务
    end
    participant C as RPent 客户端
    R->>L: 启动优化栈
    L->>S: 加载引擎模块
    S->>E: 构造 Runtime
    E->>E: 预热滚动桶
    S->>M: 注册角色端点
    C->>M: 读取角色清单
    M-->>C: 返回端点与协议
    C->>S: 检查推理接口
```

启动顺序把角色清单放在模型服务之后：`run.sh` 选择优化栈，`launcher.py` 导入 `server` 并把 `Dynamic` 替换成 `TargetPlanner`，随后 `server.serve` 构造 `Runtime`、预热 Observer 桶，再注册清单。客户端只有拿到清单并完成 `check-inference` 才进入任务。

`RUA/Lento-1.0/benchmarks/official/stack.sh` 的 `start_stack`（节选；注释为讲解补充）：

```bash
# 节选：RUA/Lento-1.0/benchmarks/official/stack.sh，start_stack
start_stack() {
    service_dir="$1"
    local -a cmd=(runtime/engine/launcher.py)
    local server_path="$PYTHONPATH"
    if [[ $EXPECT_STACK == lento ]]; then
        server_path="$ROOT/runtime/RUAInfer"
        cmd=(-m ruainfer.cli.main serve --config "$LENTO_CONFIG" \
             --log-dir "$service_dir/services" --state-dir "$service_dir/state" --timeout 900)
    fi
    # 默认启动优化栈；只有显式选择 lento 才回到 vLLM 基线。
    CUDA_VISIBLE_DEVICES=0,1,2,3,4,5,6,7 OMP_NUM_THREADS=4 PYTHONPATH="$server_path" WORK="$service_dir" \
        python -u -B "${cmd[@]}" >"$service_dir/server.log" 2>&1 9>&- &
    server=$!
    echo "$server" > "$service_dir/server.pid"
}
```

### 链路二：一次动作间隔

**图 11　一次动作间隔中的同步与异步交接**

```mermaid
sequenceDiagram
    accTitle: 一次动作间隔中的同步与异步交接
    box 控制进程
        participant L as 控制环
        participant T as 工具包
        participant O as Observer
    end
    box 本机服务
        participant A as Planner 接口
        participant G as TP8 引擎
    end
    participant S as LIBERO 仿真
    L->>A: 提交本轮提示
    A->>G: 前缀复用与解码
    G-->>A: 代码 token
    A-->>L: 返回 Python cell
    L->>T: 执行 cell
    T->>S: 提交动作步
    S-->>T: 新观测
    T-)O: 异步提交快照
    par 下一轮规划
        L->>A: 提交下一轮提示
    and 异步观察
        O->>A: 检查新观测
    end
    A-->>O: 返回裁决
```

控制环先在本地组装候选上下文并异步预填，再同步提交权威提示；`await_cell_pending` 只等 0.6 秒，避免上一动作的 Observer 拖住下一轮。真正的状态提交点在 `Runtime.chat`：它把帧视图交给 `Rolling`，由 `Engine.run` 更新 KV 与 GDN 槽。

`runtime/RPent/rpent/stateless/loop.py` 的 `StatelessCodeLoop.solve`（节选；注释为讲解补充）：

```python
# 节选：runtime/RPent/rpent/stateless/loop.py，StatelessCodeLoop.solve
if self.async_observer is not None:
    if last_executed_cell is not None:
        # 候选提示只用于预填，不提交工具调用；只有 submit_turn 的提示才是权威。
        if self.preview_turn is not None and not active_observer_alerts:
            candidate, _ = _assemble_user_text(commit=False)
            self.preview_turn(turn, effective_system_prompt, candidate, turn_images)
        await_fn = getattr(self.async_observer, "await_cell_pending", None)
        if callable(await_fn):
            await_fn(last_executed_cell, timeout_s=0.6)
```

### 链路三：推测验证与设备端提交

**图 12　八行验证如何提交到下一轮状态**

```mermaid
sequenceDiagram
    accTitle: 八行验证如何提交到下一轮状态
    participant E as Engine
    participant D as Draft
    participant V as 验证图
    participant S as 设备状态
    participant G as GDN 提交
    E->>D: 提议七个 token
    D-->>E: 候选与缓存槽
    E->>V: 运行八行验证
    V->>S: 写入候选槽位
    V->>S: 发布接受数
    S->>G: 按接受数选槽
    G-->>E: 提供已提交状态
    E->>E: 尾启动下一张图
```

验证图在一次 8 行前向里写满候选 KV 与槽位，`driver.cu` 的 `step` 比较 `next[j+1]` 与草稿 token，只把匹配前缀计入 `s[11]`，并把接受长度写入 `s[26]`。`gdn_decode` 读取 `SLOTS + 26` 决定从哪个槽恢复，下一张图由设备端尾启动，主机不按 token 往返。

`RUA/Lento-1.0/8x-A800-80GB/kernels/other/ultrafast/driver.cu` 的 `step`（节选；注释为讲解补充）：

```cuda
// 节选：RUA/Lento-1.0/8x-A800-80GB/kernels/other/ultrafast/driver.cu，step
__global__ void step(int *s, const long long *pred, int width, int *out,
                     cudaGraphExec_t *graphs, const unsigned char *stops, int capacity) {
  int count = s[5], before = count;
  if (s[8]) { out[8] = s[8]; return; }
  int* next = s + 16;
  s[12] += width - 1;
  for (int j = 0; j < width; j++) {
    int token = pred[j];
    // 只接受与草稿预测一致的前缀；遇到首个分歧就停止。
    bool accept = s[30] != 2 && j + 1 < width && next[j + 1] == token;
    if (accept) s[11]++;
    s[32 + count] = token;
    ((U64*)(s + 32 + capacity))[count] = now() - ((U64*)s)[7];
    count++;
    s[5] = count;
    s[6] = s[2] + count - 1;
    next[0] = token;
    if (count >= s[0] || token == s[3] || token == s[4] || (s[1] && stops[token])) {
      s[7] = 1;
      break;
    }
    if (!accept) break;
  }
  // 接受数写入状态，GDN 提交内核据此选择槽位。
  s[26] = width == 8 ? count - before : 0;
}
```

### 链路四：Observer 中断与重规划

**图 13　Observer 中断当前单元格并触发重规划**

```mermaid
sequenceDiagram
    accTitle: Observer 中断当前单元格并触发重规划
    participant T as 工具包
    participant O as Observer
    participant L as 控制环
    participant A as Planner 接口
    T-)O: 提交动作步快照
    O->>O: 首次异常
    O->>O: 再次异常确认
    alt 当前单元格仍在执行
        O->>T: 请求中断
        T->>L: 抛出 ToolCancelled
        L->>L: 记录并保留告警
        L->>A: 下一轮带告警重规划
    else 单元格已推进
        O->>O: 标记 stale 并丢弃
    end
```

中断先经过确认窗口；确认后 `on_cell_interrupt` 调 `toolkit.interrupt_cell_for_replan`，cell 以 `ToolCancelled` 收束，控制环把告警格式化成带有“旧坐标已失效”的下一轮指令。迟到裁决不会写回当前 cell，而进入待处理队列或直接标 stale。

| 失败点 | 责任方 | 状态 | 恢复 |
| --- | --- | --- | --- |
| 单次观察异常 | Observer | 待确认 | 继续当前动作 |
| 连续异常确认 | 工具包 | 已中断 | 控制环重规划 |
| 规划阶段确认 | Planner 回调 | 已告警 | 取消当前 turn |
| 单元格已推进 | Observer | stale | 丢弃，不中断 |
| 帧引用过期 | FramePairs | 异常 | 重新捕获并发布 |

`runtime/RPent/rpent/stateless/loop.py` 的 `_format_observer_interrupt_directive`（节选；注释为讲解补充）：

```python
# 节选：runtime/RPent/rpent/stateless/loop.py，_format_observer_interrupt_directive
def _format_observer_interrupt_directive(alert: Mapping[str, Any]) -> str:
    severity = str(alert.get("severity") or "critical").strip() or "critical"
    summary = str(alert.get("summary") or "environment anomaly detected").strip()
    action = str(
        alert.get("recommended_action")
        or "Lift if needed and re-localize target before acting."
    ).strip()
    # 把“旧坐标已失效”写成显式恢复指令，避免 Planner 沿用中止轨迹。
    return (
        f"OBSERVER INTERRUPTED ({severity}): {summary}. "
        f"Action: {action}. Prior target coordinates are stale; "
        "do NOT close gripper or continue the aborted trajectory—"
        "lift if needed and re-localize first."
    )
```

## 关键机制与设计取舍

### 机制：滚动前缀缓存与块对齐

读图目标：看清哪些前缀可以复用，以及为什么缓存不能越过首个视觉 token。

**图 14　滚动前缀如何决定复用边界**

```mermaid
flowchart TD
    accTitle: 滚动前缀如何决定复用边界
    A([新观测与旧前缀]):::entry --> B{首个视觉 token 前匹配}:::core
    B -->|有命中| C[(保留 KV 与 GDN 槽)]:::store
    B -->|无命中| D[从头预填充]:::warn
    C --> E[只计算对齐后缀]:::core
    D --> E
    E --> F[保存新的块边界]:::store
```

命中只发生在首个视觉 token 之前，`prefix_length` 还会向下取整到 256 的块边界。两路图像的占位符 ID 不变，像素却会变；越过首视觉 token 的缓存会把旧画面带入新观测。`suffix_rows` 再把剩余后缀对齐到 1024 桶，`preview_rows` 选择能保持更优后缀布局的最小已捕获块。

`runtime/engine/rolling.py` 的 `prefix_length` 与 `suffix_rows`（节选；注释为讲解补充）：

```python
# 节选：runtime/engine/rolling.py，prefix_length / suffix_rows
def prefix_length(previous, ids, first_image):
    # 图像占位符 ID 不变但像素会变，不能缓存到首视觉 token 之后。
    n = min(len(previous), len(ids), first_image)
    if n == 0:
        return 0
    diff = (previous[:n] != ids[:n]).nonzero()
    return (int(diff[0, 0]) if len(diff) else n) // BLOCK * BLOCK


def suffix_rows(length, hit, window=WINDOW):
    # 末尾桶要同时放进循环状态库与注意力竞技场。
    return min(window - hit, ((length - hit + BUCKET - 1) // BUCKET) * BUCKET)
```

==前缀缓存必须止于首视觉 token==，否则占位符相同但像素不同的图像会复用错前缀。更简单的替代是每轮整段重算，省掉桶与状态槽，但会把动作间隔拉回预填充主导；最小复刻只需保留块对齐、首视觉 token 截断、KV 与循环状态同步恢复三条契约。

```mermaid
flowchart TD
  accTitle: 为何先证明可复用边界
  N0["可复用边界"]
  N1["缓存命中率"]
  N0 -->|"先证明再讨论"| N1
```

::principle[先证明可复用边界，再谈缓存命中率]

### 机制：推测解码的验证与设备端提交

读图目标：看清八行验证如何把候选变成可提交的状态。

**图 15　八行验证如何决定提交长度**

```mermaid
flowchart TD
    accTitle: 八行验证如何决定提交长度
    A([八行验证结果]):::entry --> B{当前位置匹配}:::core
    B -->|匹配| C[接受候选并继续]:::ok
    B -->|不匹配| D[停止并取校正 token]:::warn
    C --> E{到达上限或终止}:::core
    D --> E
    E --> F[写接受数到状态]:::store
    F --> G[尾启动下一张图]:::async
```

验证图在一次前向里比较草稿与目标分布，匹配的前缀被接受，首个分歧处停下并取校正 token。接受数写入 `s[26]`，GDN 提交内核从槽位表选状态；`cudaStreamGraphTailLaunch` 在设备端启动下一张图，主机只等完成标志。

`runtime/RUAInfer/ruainfer/models/ultrafast/gdn_decode.py` 的 `_recur`（节选；注释为讲解补充）：

```python
# 节选：runtime/RUAInfer/ruainfer/models/ultrafast/gdn_decode.py，_recur
slot = tl.load(SLOTS + 26) if SLOTS is not None else 0
state = tl.load(STATE + slot * (6 * 128 * 128) + off)
for t in range(N):
    x = X + t * 1280
    q = tl.load(x + (h // 3) * 128 + k).to(tl.float32)
    key = tl.load(x + 256 + (h // 3) * 128 + k).to(tl.float32)
    value = tl.load(x + 512 + h * 128 + v).to(tl.float32)
    b = tl.load(P + t * 2060 + 2048 + h).to(tl.float32)
    a = tl.load(P + t * 2060 + 2054 + h).to(tl.float32) + tl.load(BIAS + h)
    gate = -tl.exp(tl.load(A_LOG + h)) * tl.where(
        a <= 20.0, tl.log(1.0 + tl.exp(a)), a
    )
    q *= tl.rsqrt(tl.sum(q * q, 0) + 1e-6)
    key *= tl.rsqrt(tl.sum(key * key, 0) + 1e-6)
    q *= scale
    state *= tl.exp(gate)
    delta = (value - tl.sum(state * key[None, :], 1)) * tl.sigmoid(b)
    state += delta[:, None] * key[None, :]
    tl.store(Y + (t * 6 + h) * 128 + v, tl.sum(state * q[None, :], 1))
    dest = t + 1 if SLOTS is not None else 0
    tl.store(STATE + dest * (6 * 128 * 128) + off, state)
```

==只有被验证接受的前缀才能进入下一轮状态==，否则草稿分支会污染 KV 与循环状态。把接受判定与尾启动放在设备端，换来了更少的 CPU 往返；代价是设备错误会 poison 引擎，必须重载，TP 输出不一致也会直接抛错而不是降级。

::warning[不要把草稿提议数当成提交数]

### 机制：异步 Observer 的确认与过期丢弃

读图目标：看清单飞线程如何处理最新快照，以及旧单元格怎样被丢弃。

**图 16　单飞观察线程如何处理最新快照**

```mermaid
flowchart TD
    accTitle: 单飞观察线程如何处理最新快照
    A([动作步快照]):::entry --> B[覆盖邮箱并唤醒]:::core
    B --> C[[单飞工作线程]]:::async
    C --> D{单元格已过期}:::warn
    D -->|是| E[标记 stale 丢弃]:::danger
    D -->|否| F{异常达到阈值}:::core
    F -->|是| G[中断并告警]:::ok
    F -->|否| H[只记录未确认]:::warn
```

Observer 的中间检查采用 latest-wins 邮箱，单飞线程只处理最近快照；像素差低于阈值或 `min_interval` 未到会被跳过。异常先进入确认窗口，默认两次异常才允许中断当前单元格；`cell_index` 小于 `_last_executed_cell`、act 已结束或单元格已中断时，裁决被标为 stale 并丢弃。

`runtime/RPent/rpent/stateless/async_observer.py` 的 `_mid_act_worker_loop`（节选；注释为讲解补充）：

```python
# 节选：runtime/RPent/rpent/stateless/async_observer.py，_mid_act_worker_loop
while True:
    with self._mid_act_cond:
        while not self._closed and self._mid_act_mailbox is None:
            self._mid_act_cond.wait()
        if self._closed:
            return
        snapshot = self._mid_act_mailbox
        if snapshot is None:
            continue
        act_key = (snapshot.cell_index, snapshot.act_index)
        self._mid_act_mailbox = None  # latest-wins：只保留最近一帧，旧快照不会积压
        if (
            snapshot.cell_index in self._interrupted_cells
            or act_key in self._ended_acts
            or (self._active_act_key is not None and self._active_act_key != act_key)
            or (self._phase == "executing" and self._active_cell != snapshot.cell_index)
        ):
            self._mid_act_cond.notify_all()
            continue
        self._mid_act_in_flight = act_key
```

==观察结果必须带单元格版本，过期即丢弃==；否则迟到告警会打断已经进入下一阶段的动作。确认阈值低会误中断，高会漏检；源码默认 `mid_act_confirm_count=2`、窗口长度为 3，测试必须同时覆盖单次异常与跨单元格迟到。

::warning[旧裁决覆盖新单元格会造成无法解释的动作中止]

### 机制：共享权重与独立请求竞技场

读图目标：看清哪些对象被共享，哪些状态必须重新分配。

**图 17　共享权重与隔离请求状态**

```mermaid
flowchart TD
    accTitle: 共享权重与隔离请求状态
    A([只读权重]):::entry --> B[Planner 层]:::core
    A --> C[Observer 层]:::core
    B --> D[(Planner 缓存)]:::store
    C --> E[(Observer 缓存)]:::store
    D --> F[Planner 锁与流]:::core
    E --> G[Observer 锁与流]:::core
```

权重只读地分给 Planner 与 Observer，二者各自持有 KV、GDN 槽、draft 缓存和请求锁。`copy.copy(self)` 只复制对象壳，`layer.cache = new_zeros` 等语句重新分配可变状态；Observer 上下文是 8448、容量 96，Planner 是 65280、容量 8192，两者不能共享同一套竞技场。

`runtime/engine/models.py` 的 `Dynamic.observer_engine`（节选；注释为讲解补充）：

```python
# 节选：runtime/engine/models.py，Dynamic.observer_engine
@torch.inference_mode()
def observer_engine(self, *, priority=0):
    obs = copy.copy(self)
    ctx = 8192 + 256
    Engine.__init__(obs, 8, lib, ctx, 96, [0], self.eos, priority=priority)
    for r, src in zip(obs.ranks, self.ranks, strict=True):
        with r.active():
            r.norm, r.head = src.norm, src.head
            r.rope = src.rope.new_zeros((2, 1, ctx, 64))
            r.left_pad = torch.zeros_like(src.left_pad)
            # 只读权重沿浅拷贝共享，每个 rank 的可变缓存重新分配。
            r.layers = [copy.copy(layer) for layer in src.layers]
            for layer in r.layers:
                if hasattr(layer, "cache"):
                    layer.cache = layer.cache.new_zeros((2, ctx, 1, 256))
                else:
                    for name in ("memory", "history"):
                        slots = torch.zeros_like(getattr(layer, name + "_slots"))
                        setattr(layer, name + "_slots", slots)
                        setattr(layer, name, slots[0])
                    for name in ("hist_bank", "mem_bank"):
                        vars(layer).pop(name, None)
            r.draft = copy.copy(src.draft)
            r.draft.cache = src.draft.cache.new_zeros((5, 2, ctx, 128))
            r.draft.rope = src.draft.rope[:, : ctx + 8].contiguous()
        r.capture(8, lambda: obs._forward(r, None, True), 8)
        r.capture(1, lambda: obs._forward(r, None), 1)
    obs.encoder = EncoderCache(obs)
    obs.capture_lock = self.lock  # 冷捕获与预览提交串行化
    return obs
```

==共享的是权重，不是可变状态==。更简单的替代是起两个进程各加载一份权重，代价是显存翻倍；最小复刻必须保留独立缓存、独立锁和独立的图捕获。`capture_lock` 仍指向 Planner 锁，用来避免冷捕获与预览提交并发，说明共享只发生在只读张量上。

::principle[共享只读，隔离可变]

## 实践建议与设计启示

### 最小接入路径与部署边界

**图 18　从仓库根目录到两条接入路径**

```mermaid
flowchart TD
    accTitle: 从仓库根目录到两条接入路径
    A([仓库根目录]):::entry --> B[[VLA quickstart]]:::async
    A --> C[[RUA run 检查]]:::async
    B --> D[(校准帧与权重)]:::store
    C --> E[(模型与 LIBERO 资产)]:::store
    D --> F([动作检查报告]):::ok
    E --> G([运行目录与清单]):::ok
```

接入顺序先验证数据与工具链，再跑数值检查和单任务对照；VLA 与 RUA 的入口不同，但都把权重与资产准备放在图捕获和推理之前。下面的命令均从仓库根目录执行。

```bash
# VLA：先做 CPU 检查，再在独占 GPU 上验动作
python3 VLA/GR00T-N1.7/scripts/quickstart.py --check
python3 VLA/GR00T-N1.7/scripts/quickstart.py --gpu 4090 --verify-only

# RUA：先查看并准备数据，再构建与接口检查，最后跑一个对照回合
python3 scripts/prepare_data.py rua --plan
bash RUA/Lento-1.0/scripts/run.sh --check
TASK=0 SEED=0 bash RUA/Lento-1.0/scripts/run.sh --compare
```

基线预设里的角色路由把 Planner 与 Observer 指向同一端点，优化服务在 `server.py` 里用同形清单换成自己的本机实现：

```yaml
# 节选：RUA/Lento-1.0/runtime/RUAInfer/configs/lento/a800_8gpu.yaml
roles:
  planner: qwen27b
  observer: qwen27b
  grounder: molmo
  segmenter: fastseg
```

**图 19　RUA 本机部署边界**

```mermaid
flowchart TD
    accTitle: RUA 本机部署边界
    subgraph Host[单机]
        Client[RPent 客户端]:::entry
        Sim[LIBERO 仿真]:::external
    end
    subgraph Svc[本机服务]
        Manifest[清单 8080]:::core
        Qwen[Qwen 26793]:::core
        Grounder[定位 28320]:::core
        Segmenter[分割 29324]:::core
    end
    subgraph GPU[八卡 A800]
        TP8[TP8 图执行]:::core
    end
    Client --> Sim
    Client --> Manifest
    Client --> Qwen
    Client --> Grounder
    Client --> Segmenter
    Qwen --> TP8
    Grounder --> TP8
    Segmenter --> TP8
```

RUA 的四个本地端口都绑定 `127.0.0.1`，TP8 通过 `CUDA_VISIBLE_DEVICES` 使用八张卡，控制器与仿真仍在同一台主机。把清单、推理和仿真分机部署时，需要额外处理媒体与帧引用；材料未说明这种拓扑。

| 边界 | 介质 | 必须核对的约束 |
| --- | --- | --- |
| 清单与控制面 | `127.0.0.1:8080` | 服务启动完成后再让客户端读取，避免提前进入任务 |
| Planner 与 Observer | `127.0.0.1:26793` | 同一端点承载两种上下文，客户端必须传对 tools 与视图数量 |
| 定位与分割 | `28320` 与 `29324` | 只暴露 Role RPC 所需能力，不让客户端依赖进程内布局 |
| GPU | `CUDA_VISIBLE_DEVICES=0..7` | 仅支持 8 张 A800 80 GB；其他卡数或型号不能直接套用 |

### 选型判断

**图 20　VLA 与 RUA 的选型条件**

```mermaid
flowchart TD
    accTitle: VLA 与 RUA 的选型条件
    A([选择运行时]):::entry --> B{单卡固定形状}:::core
    B -->|是| C[VLA 4090 或 5090]:::ok
    B -->|否| D{八卡变长历史}:::core
    D -->|是| E[RUA 八卡服务]:::ok
    D -->|否| F[先改造成本边界]:::warn
```

单卡、固定提示词和固定观测形状是 VLA 的硬前提；多角色、变长工具历史与 8 卡张量并行才落到 RUA。两者都不是通用批处理服务。

| 条件 | 选择 | 下一步 |
| --- | --- | --- |
| 单卡策略、固定提示词、固定 256 或 512 输入 | VLA | 先跑 `--check` 与 `--verify-only` |
| 8 张 A800、需要 Planner 与 Observer 异步协作 | RUA | 先 `run.sh --check`，再跑单任务对照 |
| 形状、提示词或角色数量会频繁变化 | 先不改 | 把固定形状、角色协议与缓存边界补齐后再选 |

### 排障判断

**图 21　按症状定位首查项**

```mermaid
flowchart TD
    accTitle: 按症状定位首查项
    A([现象]):::entry --> B{启动失败}:::warn
    B -->|是| C[查端口与模型路径]:::core
    B -->|否| D{动作偏差}:::warn
    D -->|是| E[跑校验对照门限]:::core
    D -->|否| F{延迟异常}:::warn
    F -->|是| G[查锁频与图捕获]:::core
    F -->|否| H[保留命令与日志]:::ok
    C --> H
    E --> H
    G --> H
```

先按症状分层，不要先改模型：启动失败查端口、模型路径与动态库；动作偏差先跑校验对照门限；延迟异常再查锁频、图捕获与预览是否阻塞。三条路径最后都回到保留命令与日志。

| 可观察症状 | 先查 | 通过标准 |
| --- | --- | --- |
| `run.sh --check` 失败 | 端口占用、模型与场景路径、动态库与 FlashInfer | 四条成功提示与退出码 0 |
| 动作与基线不一致 | `--verify-only` 或固定帧报告、`limits.json` | 固定帧通过且报告保留失败细节 |
| 动作间隔异常 | GPU 锁频、图捕获、Observer 模式、预览是否串行 | 与公开口径一致的时钟与模式，并保留请求日志 |
| 5090 数值检查失败但闭环成功 | 15/20 动作帧与 447/500 成功率分开看 | 数值门禁单独通过，不能用成功率替代 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 固定提示词与固定 256 或 512 输入 | 固定地址、kernel-only 图、设备端解码 | 新提示词、新分辨率、新 batch 要重新捕获或增图 | 结构审计、换提示词失败测试、逐元素动作对照 |
| 变长工具历史与多角色请求 | 滚动前缀、块对齐、独立请求缓存 | 块大小、桶、窗口与并发请求数要重新压测 | 改像素保 ID 测试、前缀命中率与回归 |
| 多模型共享权重 | 浅拷贝只读张量、重分配 KV 与槽、独立锁 | 角色上下文长度与容量要按显存重新分配 | 并发 Planner 与 Observer 状态隔离测试 |
| 动作中异步观察 | latest-wins 邮箱、确认窗口、版本过期 | 阈值、触发工具与检查频率要按任务调整 | 单次异常不中断、二次异常中断、迟到丢弃 |
| 八卡 TP8 推测解码 | 接受前缀优先、设备端提交与尾启动 | 草稿长度、验证宽度与 TP 拓扑要重新配置 | 草稿与目标不一致时的提交数断言、TP 输出一致性 |
| 多角色共享帧 | token 引用、八对上限、相机顺序与过期错误 | 相机数量、引用容量与跨进程路径要重设计 | 九对后过期、单路发布失败、episode 切换清空 |

### 已知限制与验证口径

| 限制 | 证据 | 对使用的含义 |
| --- | --- | --- |
| 仓库的闭环评测集中在 LIBERO 仿真 | README、基准脚本 | 迁移到真机或其他本体时，观测布局、动作空间与成功率都要重验 |
| RUA 需要 8 张 A800 80 GB | `run.sh` 的 GPU 计数检查 | 其他卡数或型号不能直接套用；算子与通信拓扑也不同 |
| 5090 动作校验为 15/20，整体检查失败 | `docs/correctness.md` | 不能只看 447/500 的闭环成功率；数值门禁需单独通过 |
| 4090 固定帧 20/20，但时间种子对原 CUDA Graph 为 19/20 | `docs/correctness.md` | 数值一致性与计时结果要分栏阅读 |
| 本地 `--compare` 默认 `step-v1`，并等待每次检查 | `benchmarks/README.md` | 它不等于已发布的异步 Observer 全量动作间隔 |
| 2.05 倍来自 100 局的全量间隔；2.42 倍是 task 0 前五次重规划的存档结果 | 项目页与基准说明 | 两个数字不能混用，报告时必须带范围与模式 |
| 动态扩缩容与多租户调度材料未说明 | 本地运行时源码 | 角色清单是发现机制，不是调度器；不要把它当集群控制面 |
| 真机部署脚本未随仓库提供 | 仓库结构 | 论文或项目页的真机结果不能替代本仓库的可复现路径 |

## 参考来源

### 相关高星 GitHub 仓库

- [RLinf/RUAInfer](https://github.com/RLinf/RUAInfer)：Lento 1.0 的推理服务与角色协议上游，可对照 `StackManifest`、Role RPC 与本地多角色服务的最小实现。
- [RLinf/RPent](https://github.com/RLinf/RPent)：Lento 的机器人 Agent 控制环上游，帮助理解无状态 cell、Observer 与工具钩子的来源。
- [NVIDIA/Isaac-GR00T](https://github.com/NVIDIA/Isaac-GR00T)：GR00T N1.7 的参考实现与处理器，用于核对 VLA 的观测与动作布局。
- [Lifelong-Robot-Learning/LIBERO](https://github.com/Lifelong-Robot-Learning/LIBERO)：本文闭环评测所用的 LIBERO 基准，帮助理解 10 任务与 500 回合的成功率口径。
- [Dao-AILab/flash-attention](https://github.com/Dao-AILab/flash-attention)：RUA 注意力内核的来源之一，可对照长上下文预填充与解码的算子边界。

### 相关深度文章与官方资料

- [UltraFast Embodied 项目页](https://ultrafast-embodied.github.io/)：官方结果与时间线分析，用于核对 2.05 倍与 2.47 倍指标的展示口径。
- [Lento 1.0 论文](https://arxiv.org/abs/2612.18627)：解释 Agent-Robot Interface 的偏差方差权衡与 Minimal-Complete 设计动机。
- [Lento 1.0 项目页](https://lento-1.github.io/)：查看模型、RUAInfer 与物理平台的定位，区分论文结果与仓库可复现范围。
- [Ultrafast-Bench](https://ultrafast-bench.github.io/)：自动构建推理引擎的基准，帮助理解该仓库为何同时强调端到端时延与正确性门禁。
