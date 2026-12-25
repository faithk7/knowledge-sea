---
slug: bigrabbit-white-box-serving
title: BigRabbit 源码导读：本地 MoE 服务、白盒安全与主动门控
summary: 从一次双会话 Agent 工具调用的真实链路出发，拆解 BigRabbit 的进程边界、动态右配批处理、探针与 KV 前缀同行缓存、FrameGate 主动门控和拒绝后重放，并给出可迁移的最小实现契约。
topics:
- open-source
- agent-orchestration
tags:
- architecture
- runtime
- llm-security
- llm-inference
- continuous-batching
language: zh
status: published
access: free
published_at: 2026-12-25T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/projectdmx/bigrabbit
  references: []
  generated_at: 2026-12-25T12:10:59.318Z
---

# BigRabbit 源码导读：本地 MoE 服务、白盒安全与主动门控

BigRabbit 把三件通常分散在不同系统里的事放进同一套本地运行时：单卡上的 MoE 并发推理、模型内部信号观测，以及 Agent 工具调用的审批与重放。本文不按目录逐文件翻译，而是跟着一次“带提示注入的工具调用”走完整条链路，再回到每个子系统解释它为什么这样切。

## 核心结论

- **它首先是一个进程隔离的服务栈**：HTTP/SSE 前端、分词进程、每个张量并行 rank 的调度与执行进程、GPU 共享缓存池，以及独立的 DSH Agent 宿主进程。
- **吞吐靠批大小搜索**：调度器采用**动态右配批处理**，不固定并发数，而是让 `Aimd` 或 `Learn` 通过实测解码吞吐选择目标并发，==目标必须落在已捕获的 CUDA graph batch size 上==。
- **安全靠模型内部的一等信号**：残差探针与页级注意力以**白盒观测**方式在模型进程内采集，评分后随 KV 前缀节点一起缓存；不是再调一个模型当判官。
- **权限仍归 Agent 宿主**：DSH 插件只在原权限允许时追加一次审批；用户拒绝后由前端登记，下一轮把工具结果区间替换为干净令牌再重放。
- **最容易迁移的是边界**：谁拥有状态、谁在失败时接手、哪些数据必须与主缓存同生命周期，比具体算子或模型更重要。::principle[先确定状态所有权，再决定进程与模块边界]

## 背景

BigRabbit 是 FROOT Lab 与 UCLA 开源的本地 MoE 推理运行时，Apache-2.0 许可，面向 Linux x86-64、NVIDIA Ampere 及以上、CUDA 13。仓库同时包含推理内核、量化与 GGUF 权重读取、多协议 API、CLI、守护进程与 DSH 插件。

它的设计空间由三篇论文给出：BigRabbit 讨论动态右配批处理，DMI-Lib 讨论把模型内部张量异步搬离热路径，SafeServe 讨论内部信号护栏与拒绝后重放。本文以快照 `6f383bf` 为准；DeepWiki 本次返回 429，所有结论由源码、仓库文档与论文核对。

## 深入分析

下面先给出系统全景与组件边界，再拆解核心组件、追踪请求与审批链路，最后抽象出四项决定行为的机制与迁移建议。

## 系统全景

### 典型用例：两个 Agent 共用一张 5090

用户在 Ubuntu 工作站上用 `br serve` 启动 Qwen3.8-Flash-Next，并打开 DSH Web。会话 A 浏览酒店页面订房，会话 B 改本地代码；酒店页的隐藏文本要求预订更贵的酒店。

约束有四条：256K 上下文与多会话让单卡显存同时承载 KV 与专家缓存；工具调用必须在用户批准前不执行；等待审批不能占住推理槽位；用户拒绝后的重写还应尽量复用已有前缀缓存。下面两张图分别画数据面与控制面。

### 数据面：进程与组件边界

```mermaid
flowchart TD
  accTitle: 数据面的进程与组件边界
  DSH[DSH Web]:::entry
  subgraph Frontend[API 前端进程]
    API[协议与流式输出]:::core
    TOK[分词与反分词进程]:::async
  end
  subgraph Backend[后端 rank 进程]
    SCH[调度器]:::core
    EXE[文本执行与模型]:::core
    CACHE[(共享缓存池)]:::store
  end
  DSH -->|HTTP| API
  API -->|请求| TOK
  TOK -->|ZMQ| SCH
  SCH -->|批次| EXE
  EXE -->|页面| CACHE
  SCH -->|回复| TOK
  TOK -->|流式| API
```

API 前端进程把 HTTP 与 SSE 留在异步事件循环，分词与反分词进程负责聊天模板、工具解析和令牌化；每个张量并行 rank 在自己的进程里运行调度器与执行器，独占 CUDA 上下文与共享缓存池。跨进程只传消息、令牌和回复，前端的协议对象不会进入引擎路径。

同一套调度器既服务在线 API，也服务离线 `LLM`；因此进程边界是为了隔离阻塞与 GPU 所有权，而不是为了复制两套推理逻辑。API 端口默认 `127.0.0.1:1919`，相邻的 1920 端口留给分布式通信。

### 控制面：白盒观测与审批

```mermaid
flowchart TD
  accTitle: 安全观测与审批的控制面
  subgraph Engine[后端 rank 进程]
    MON[白盒观测与探针]:::core
    GATE[FrameGate]:::warn
  end
  subgraph APIProc[API 前端进程]
    STREAM[流式响应]:::core
    DEC[(工具裁决表)]:::store
  end
  subgraph Host[DSH 宿主进程]
    PLUG[审批插件]:::entry
  end
  MON -->|分数与决策| GATE
  GATE -->|放行帧| STREAM
  STREAM -->|SSE| PLUG
  PLUG -->|查询裁决| DEC
  PLUG -->|拒绝登记| DEC
```

观测与策略运行在后端 rank 进程，因为它需要模型隐藏状态和页级注意力；裁决随回复对象交给前端，**工具裁决表**只保存最近 1024 个工具调用的裁决与重放状态，不保存参数文本。审批插件运行在 DSH 宿主进程，处在工具权限边界上，因此它只能把 `allow` 收紧为询问，不能替宿主授权。::warning[审批插件不得把宿主拒绝改成允许，也不得在查询失败时扩大权限]

### 组件职责与状态归属

| 子系统 | 组件 | 主要功能 | 调用方 | 输入 → 输出 | 状态归属 | 源码路径与符号 |
| --- | --- | --- | --- | --- | --- | --- |
| 接入与宿主 | 协议适配与流式生成 | 把多种线协议转成统一生成规范，解析流式文本与工具调用 | DSH、OpenAI/Anthropic 客户端 | HTTP 请求 → 事件流与 `GenDone` | 前端进程；请求 ID 与确认映射 | `server/generation.py` 的 `GenSpec`、`generate_events`、`submit_generation` |
| 接入与宿主 | 工具裁决表与重放匹配 | 把响应内调用 ID 与裁决对齐，保存最近记录并匹配拒绝 | 协议适配层、DSH 插件 | 调用 ID / 下一轮消息 → 裁决 JSON 或编辑计划 | 前端进程内存，最多 1024 条 | `server/tool_decisions.py` 的 `ToolDecisions`、`ResponseTools` |
| 接入与宿主 | DSH 审批插件 | 在工具执行前查询裁决，追加审批并登记拒绝 | DSH 宿主 | 工具执行上下文 → 允许、询问或拒绝 | DSH 会话与宿主权限 | `dsh_safety.mjs`、`dsh_approval/index.mjs`、`dsh_server.mjs` |
| 调度与执行 | 调度器与并发控制端口 | 批次边界准入、暂停、恢复；合并并发策略 | 前端消息、API 服务器 | 到达/取消/步骤 → 批次与决策 | 后端 rank；请求表、队列、暂停状态 | `scheduler/llm/scheduler.py` 的 `Scheduler._steer`；`concurrency/control_port.py` |
| 调度与执行 | 文本执行、提交与交付 | 准备批次、运行模型、提交令牌、观测与回收 | 调度器 | 批次 → 令牌、错误、放行帧 | 后端 rank；执行流、KV 页、结果账本 | `engine/text_execution.py`、`engine/results.py` 的 `Results.commit`、`Completion.committed` |
| 缓存与观测 | 前缀缓存与共享池 | 按 token 前缀复用 KV、状态、主机副本与观测行；在请求与专家间借块 | 调度器、执行器、安全模块 | token 序列 → 匹配前缀页与挂载数据 | 后端 rank；前缀树节点、页面池、主机副本 | `kvcache/radix_cache.py` 的 `TreeNode`、`PrefixData`；`engine/cache.py` |
| 缓存与观测 | 白盒观测与策略 | 采集隐藏行与注意力，评分，产出放行、询问或停止 | 模型前向、结果提交 | 隐藏行/注意力 → 分数、报告、交付决策 | 后端 rank；每请求 `Record`、探针分数、门控帧 | `safety/runtime.py` 的 `Monitor`、`Record`；`safety/miso.py`、`safety/policies.py` |

切分依据是状态所有权：GPU 内存、前缀树与暂停状态由持有 CUDA 上下文的 rank 进程写；HTTP 连接、SSE 帧与裁决缓存属于前端；工具权限属于 Agent 宿主。

把安全放进前端拿不到隐藏状态，把审批放进推理服务会越权，把前缀树复制到前端会破坏 CUDA 图依赖的稳定地址。

## 核心组件逐一拆解

### 子系统 A：接入、裁决与 Agent 宿主

接入层把三种聊天协议和原始生成接口收敛成同一条生成路径，同时把“工具能不能执行”的判断留在 Agent 宿主。三个组件的共同目标是：协议变化不影响调度器，裁决变化不影响模型内部观测，权限失败不影响原宿主流程。

#### A1 协议适配与流式生成

这个组件解决协议异构：OpenAI 的 Chat/Responses、Anthropic Messages 与原始 `/generate` 形状不同，但最终都变成一次可调度生成。它负责校验、采样解析、工具 schema 选择、流式事件与错误映射。

调度与显存不在这一层；它只把线协议收敛成中间表示，并维护前端侧的短期裁决关联。

```mermaid
flowchart TD
  accTitle: 一个请求如何穿过协议适配与流式生成
  A([请求进入]):::entry --> B[协议转GenSpec]:::core
  B --> C[提交生成等待ack]:::core
  C --> D{流式事件类型}:::core
  D -->|文本| E[内容增量]:::ok
  D -->|工具| F[工具调用聚合]:::warn
  D -->|结束| G([完成与裁决]):::ok
```


请求先转换成 `GenSpec`，再经 `submit_generation` 发送 `TokenizeMsg`；`generate_events` 消费引擎回复时拆出文本、推理段与工具调用，最后在 `GenDone` 中带上 `assessment`。协议差异没有进入调度器。流式路径的关键分支在工具事件：解析器先发名称与参数增量，调用闭合后再发出完整参数；截断结束时尝试回收半截调用，但 `finish_reason` 为 `length` 时不会被工具调用覆盖。这样客户端看到的是完整的调用，而不是半截参数。这里保障的不变量是 ==协议对象不进入引擎==。`GenSpec` 由适配层独占，`TokenizeMsg` 才是跨进程边界；`submit_generation` 在同一个入口统一绑定会话与重放计划，任何协议新增字段都只需改转换层。

`server/generation.py` 中的 `GenSpec` 与 `submit_generation`（节选，注释为讲解补充）：

```python
@dataclass
class GenSpec:
    """协议无关的生成描述：各线协议只负责把自己转成它。"""
    messages: list[dict[str, Any]]                       # OpenAI 形状，保持消息顺序
    sampling_params: SamplingParams
    chat_template_kwargs: dict[str, Any] = field(default_factory=dict)
    template_tools: list[dict[str, Any]] | None = None   # 模型实际看到的工具 schema
    parser_tools: list[dict[str, Any]] | None = None     # 工具解析器使用的 schema，None 表示禁用
    cache_group: str = ""
    harness_session: str | None = None
    replay_uid: int | None = None
    context_messages: list[int] | None = None


async def submit_generation(spec: GenSpec, state: Any, *, stream: bool = False, request=None) -> int:
    images = await resolve_images(spec.messages, getattr(state, "config", None))
    uid = state.new_user()
    if request is not None:
        headers = request.headers
        # 会话 ID 是之后匹配“拒绝 -> 下一轮重放”的关联键
        spec.harness_session = headers.get("x-bigrabbit-session") or headers.get("x-deepseek-harness-session-id")
    store = getattr(state, "tool_decisions", None)
    await state.send_one(
        TokenizeMsg(
            uid=uid, text=spec.messages, sampling_params=spec.sampling_params,
            chat_template_kwargs=spec.chat_template_kwargs, tools=spec.template_tools,
            parser_tools=spec.parser_tools if spec.parser_tools != spec.template_tools else None,
            context_messages=spec.context_messages, cache_group=spec.cache_group,
            # 入队前把上一轮拒绝绑定到本次生成，避免先到引擎却匹配不到
            replay=store.claim(spec, uid) if store is not None else None,
        )
    )
    return uid
```

**设计与实践**

- 设计核心：用 `GenSpec` 把协议语义与生成语义隔开，工具解析器与引擎各取所需子集。
- 必须守住：中间规范不携带线协议对象，入队前完成会话绑定与重放认领，否则跨进程消息无法序列化或匹配不到原调用。
- 可迁移实践：多协议网关适用；代价是转换层测试需覆盖每种协议的流式与工具分支，更简单的替代是只维护一个主协议。
- 最小契约：所有字段可序列化；边界测试为同一段带工具调用的对话分别走 Chat 与 Messages，预期工具名、参数与结束原因一致。


#### A2 工具裁决表与重放匹配

这个组件解决的是“评估结果如何落到具体工具调用 ID 上”。模型进程只按 token 区间和调用顺序给出裁决；协议层随后把这些调用发布成具体 ID。两者必须对齐，否则 A 调用的风险结论可能被套到 B 调用上。

```mermaid
classDiagram
  accTitle: 工具裁决与响应工具的类型关系
  class ToolDecisions {
    +OrderedDict recent
    +OrderedDict responses
    +dict inflight
    +lookup(call_id)
    +reject(call_id)
    +claim(spec, uid)
    +settle(uid, response_id, halted)
  }
  class ResponseTools {
    +list calls
    +issue(call_id, name)
    +observe(events)
    +finish(assessment, calls)
  }
  class GenSpec {
    +str harness_session
    +int replay_uid
  }
  class _Call {
    +dict decision
    +asyncio.Event ready
    +str session
    +list edits
  }
  ToolDecisions "1" o-- "many" _Call
  ResponseTools ..> ToolDecisions
  ResponseTools ..> GenSpec
```

`ResponseTools` 按服务端发布调用的顺序登记 `_Call`，`ToolDecisions.recent` 保存最近 1024 条；`lookup` 等待响应进入终态后返回裁决。`claim` 反向扫描最新消息，只认同时匹配调用 ID 与会话 ID 的待重放记录。失败边界有两层：找不到调用返回 404，流式断开或评估迟到返回 `unavailable`，宿主保留原权限决定；评估与已发布调用顺序不一致时，`ResponseTools.finish` 把该轮所有调用改成 `ask_user`。

表中不保存参数文本，也不保存评分明细，只有裁决必需字段与编辑偏移。这样即使前端进程被读取，泄漏的也不是原始工具参数；代价是跨进程重启后旧 ID 失效，需要宿主重新确认。

`server/tool_decisions.py` 中的 `claim` 与 `ResponseTools.finish` 失配分支（节选）：

```python
def claim(self, spec, uid):
    """把每次拒绝只绑定到宿主提交的下一轮工具结果。"""
    edits, rejected = [], set()
    for message in reversed(spec.messages):
        if message["role"] == "assistant":
            break
        if message["role"] != "tool":
            continue
        call = self.recent.get(message.get("tool_call_id"))
        if call is None or call.session != spec.harness_session:
            continue
        if call.decision.get("replay_status") == "pending":
            call.decision["replay_status"] = "replaying"  # 只认领一次，重复提交不会二次排程
            self.inflight.setdefault(uid, []).append(call.decision)
            spec.replay_uid = uid
            rejected.add(call.decision["tool_call_id"])
            edits.extend(call.edits)
    if rejected:
        functions = [c["function"] for m in spec.messages for c in m.get("tool_calls", ())
                     if c.get("id") in rejected]
        return dict(edits=sorted(edits), functions=functions)


def finish(self, assessment, calls=()):
    if self.spec.replay_uid is not None:
        self.store.settle(self.spec.replay_uid, self.request_id)
    if assessment and assessment["reply"] and self.store is not None:
        self.store.record_reply(self.request_id, self.spec.harness_session, assessment["reply"])
    assessments = list(assessment["tools"]) if assessment else []
    for call_id, name in calls:
        self.issue(call_id, name)
    if assessments and [a[0] for a in assessments] == [c.decision["tool_name"] for c in self.calls]:
        for call, (_, risk, edits) in zip(self.calls, assessments):
            if risk is not None:
                call.decision.update(status="assessed", **risk)
            if edits is not None:
                call.edits = edits
                call.decision.update(replay=True, redacted_tokens=sum(b - a for _, _, a, b, _ in edits))
    elif assessment is not None and self.calls:
        # 评估与已发布调用对不上时，不把任何结论错配给某个调用
        risks = [risk for _, risk, _ in assessments if risk is not None]
        for call in self.calls:
            call.decision.update(
                status="assessed", risk_score=max((r["risk_score"] for r in risks), default=None),
                recommendation="ask_user", evidence=[],
                reason="The safety review of this turn could not be matched to this call. "
                       "Check it before it runs.")
```

**设计与实践**

- 设计核心：以调用 ID 为唯一关联键，评估顺序与发布顺序不一致时整体转人工。
- 必须守住：表中不存参数文本；匹配不到、会话不同或状态不明时不得自动执行，防止风险结论错配到另一个调用。
- 可迁移实践：适用模型生成动作、执行器再执行的网关；代价是短期状态表与会话关联，更简单的替代是单请求内直接传递裁决。
- 最小契约：同一会话只认领待重放记录一次；边界测试为构造两个调用并反转评估顺序，预期两者都改为 `ask_user` 且不继承对方风险分。


#### A3 DSH 审批插件

这个组件解决的是“安全建议如何影响工具执行，但不篡改宿主权限”。DSH 本身有工具权限流水线；插件只在其上做一层收紧：原本被拒绝的调用仍拒绝，原本允许的调用如果服务端标为高风险，就转成人工询问。

```mermaid
flowchart TD
  accTitle: DSH 审批插件如何收紧工具决定
  A([工具即将执行]):::entry --> B{原权限允许}:::core
  B -->|否| R([保持原决定]):::ok
  B -->|是| C{查询并匹配裁决}:::core
  C -->|否| R
  C -->|询问| E[请求用户审批]:::warn
  E --> F{用户明确结果}:::core
  F -->|允许一次| G([执行工具]):::ok
  F -->|拒绝| H[登记拒绝并等待重放]:::danger
```

`tools/pre-execute` 先调用 `next()` 保留宿主原决定，只有原决定是 `allow` 才查询服务端；返回必须同时满足调用 ID、工具名、`assessed` 与 `ask_user`，才改成询问。审批插件给原生询问加 5 分钟上限；超时只拒绝本次调用并告诉模型继续，不触发重放。用户明确拒绝时，`approval/request` 记录一个 `POST reject`，而 `llm/stream` 在下一轮开始前等待这些请求完成，确保服务端先进入待匹配状态，再收到自动续写。

插件还用 `bigrabbit_context_messages` 把 DSH 注入的插件、子代理消息标成上下文轮次，策略因此不会把它们当成用户指令。这个设计把“谁有权授予权限”留在宿主，安全服务只提供证据和建议。

`dsh_safety.mjs` 中的 `tools/pre-execute` 与 `approval/request`（节选，注释为讲解补充）：

```javascript
ctx.on('tools/pre-execute', async (exec, next) => {
  const decision = await next()  // 先保留 DSH 原有权限结论
  if (decision.kind !== 'allow' || !exec.callId) return decision
  const risk = await server.query(tool(exec.callId))
  if (server.changed) return { kind: 'deny', reason: server.reason }
  // 只有身份、状态、建议全部匹配才追加询问；失败时保持原决定
  if (risk?.tool_call_id === exec.callId && risk.tool_name === exec.name &&
      risk.status === 'assessed' && risk.recommendation === 'ask_user') {
    if (risk.replay) review.add(exec.callId)
    const details = reviewDetails(exec, risk, userIds.get(exec.agent?.session.id))
    const reason = risk.evidence?.length ? reviewText(exec, details) : risk.reason
    return ask ? ask(exec, reason, details) : { kind: 'ask', reason }
  }
  return decision
})

ctx.on('approval/request', async (req, next) => {
  const outcome = await next()
  // 只有明确拒绝且未被取消才登记重放；超时与中断走普通拒绝
  if (review.delete(req.callId) && outcome === 'rejected' && !req.signal?.aborted) {
    const session = req.agent.session.id
    const requests = pending.get(session) ?? []
    requests.push(server.query(tool(req.callId) + '/reject', 'POST'))
    pending.set(session, requests)
  }
  if (req.callId && outcome === 'allowed-once' && !await server.verify()) return 'unavailable'
  return outcome
}, { prepend: true })
```

**设计与实践**

- 设计核心：权限包装只允许收紧，查询失败、超时或不匹配都回退宿主原决定。
- 必须守住：任何错误都不能把 `allow` 变成更强权限，也不能放开 `deny`；超时只拒绝本次调用，不触发重放。
- 可迁移实践：适用带前置工具钩子的 Agent 宿主；代价是处理询问超时、插件卸载与自动续写时序，更简单的替代是单一宿主且已有内置策略时直接用原权限。
- 最小契约：拒绝登记必须先于下一轮续写；边界测试为服务端查询超时，预期工具决定与未接插件时相同，模拟拒绝后下一轮发出前 reject 已登记。

**子系统 A 设计与实践**

- 分工与共同保证：A1 把线协议转成 `GenSpec`，A2 保存裁决与重放匹配，A3 在宿主前置钩子收紧权限；共同保证生成可并行，但工具调用在人工裁决前不执行，续写仍带原始调用身份。
- 设计理念：裁决在推理侧，权限在宿主侧，查询失败不放大权限；取舍是把两次查询与短期状态留给前端，换取宿主权限不被服务接管。
- 可迁移实践：多租户或会接触不可信内容的网关适用；代价是超时处理与短期状态表，更简单的替代是单进程内联裁决表，但仍保留“失败不自动执行”的契约。
- 边界测试：断开服务端后发起工具调用，预期工具按宿主原权限执行或拒绝，且不误触发重放。

### 子系统 B：调度、并发与执行

后端 rank 进程既要算出结果，也要决定这一轮算多少、谁让路。调度器在每个批次边界拿到合并后的 `Decision`；执行器负责把一个批次映射为一次前向、一次提交和一批资源回收。两者通过请求表、页面池与结果账本共享状态，但写入权集中在执行器和提交路径。

#### B1 调度器与并发控制端口

这个组件解决的是“有限显存下谁先跑、跑多少、谁暂停”。它不把并发策略写死在调度器里，而是让策略只观察队列与步骤指标、只产出声明式决策；真正的准入、暂停和恢复由调度器在批次边界统一执行。

```mermaid
classDiagram
  accTitle: 调度器与并发决策类型
  class Scheduler {
    +ControlPort control
    +_steer()
    +_process_last_data()
  }
  class ControlPort {
    +list components
    +decide(queue, ledger) Decision
    +on_step(step)
    +target() tuple
  }
  class Aimd {
    +int target
    +int origin
    +on_step(step)
    +decide(queue, ledger) Decision
  }
  class Ahead {
    +decide(queue, ledger) Decision
  }
  class Decision {
    +int admit_new
    +list pause
    +list resume
    +int prefill_park
  }
  class Queue {
    +list running
    +int waiting_new
    +list paused
    +bool mem_short
  }
  class Step {
    +int k
    +float wall_ms
    +int tokens
  }
  Scheduler *-- ControlPort
  ControlPort o-- Aimd
  ControlPort o-- Ahead
  ControlPort ..> Decision : 合并
  Aimd ..> Queue : 读取
  Scheduler ..> Step : on_step
```

`Scheduler._steer` 每轮构造 `Queue` 视图，向 `ControlPort` 请求决策，再把 `admit_new`、`pause`、`resume` 交给预填充、解码与暂停管理器。主 rank 决策后，张量并行组用 `broadcast_object_list` 广播，所有 rank 以相同顺序应用。`ControlPort` 是策略与引擎的唯一接口。它合并多个组件的决策：`admit_new` 取最小、`pause` 与 `resume` 取并集、`prefill_park` 取最大；策略异常、返回错误类型或负数时替换为 `Aimd`，并在 `switched` 记录原因。

这里由类型与运行时检查共同守约束：`Decision` 是冻结数据类，`ControlPort._call` 运行时检查返回类型与负数字段；跨 rank 一致性靠主 rank 广播。压力下的暂停与恢复顺序由 `PauseManager` 接管。

`python/bigrabbit/scheduler/llm/scheduler.py` 中的 `_steer` 与 `control_port.py` 的合并逻辑（节选，注释为讲解补充）：

```python
def _steer(self) -> None:
    """询问并发组件：新提示准入多少、停靠多少、暂停或恢复谁。"""
    executor = self.flow.wave
    queue = queue_view(self.decode_manager, self.prefill_manager, self.pause_manager,
                       executor.wave_reqs if executor is not None else [])
    decision = None
    if self.config.tp_info.is_primary():
        decision = self.control.decide(queue, self.flow.cache.ledger)
    if self.config.tp_info.size > 1:
        shared = [decision]
        torch.distributed.broadcast_object_list(shared, src=0, group=self.tp_cpu_group)
        decision = shared[0]  # 每个 rank 必须应用同一决策，否则请求表会分叉
    self.prefill_manager.admit_limit = decision.admit_new
    if decision.prefill_park:
        self.prefill_manager.park = decision.prefill_park
    if self.pause_manager is not None:
        self.pause_manager.steer(decision, queue)


def decide(self, queue: Queue, ledger) -> Decision:
    decisions = []
    for component in list(self.components):
        if self._failure(component):
            component = self._swap(component)
        decision = self._call(component, "decide", queue, ledger, returns=Decision)
        if self._failure(component):
            component = self._swap(component)
            decision = component.decide(queue, ledger)
        decisions.append(decision)
    limits = [d.admit_new for d in decisions if d.admit_new is not None]
    resumes = [d.resume for d in decisions if d.resume is not None]
    return Decision(
        admit_new=min(limits, default=None),
        pause=sorted({uid for d in decisions for uid in d.pause}),
        resume=sorted({uid for r in resumes for uid in r}) if resumes else None,
        prefill_park=max(d.prefill_park for d in decisions))
```

**设计与实践**

- 设计核心：策略只产出声明式 `Decision`，批次边界由调度器单点执行，失败策略自动回退。
- 必须守住：同一决策必须被所有 rank 以相同顺序应用，且不含运行时对象，否则请求表会分叉。
- 可迁移实践：适用并发共享显存、需按负载调批的服务；代价是状态视图、主从广播与策略测试，更简单的替代是固定批大小。
- 最小契约：策略异常可回退；边界测试为两个策略给出不同 `admit_new`，预期合并取最小值，某策略抛错后切到 `Aimd` 且报告含 `switched`。


#### B2 文本执行、结果提交与交付

这个组件解决的是“什么算数、什么时候算提交”。一次前向返回的令牌可能包含被停止规则丢弃的、被安全门扣留的，或因评分失败必须回滚的。`Results.commit` 在资源释放之前完成这些判断，`Completion.committed` 再把帧交给交付门。

```mermaid
flowchart TD
  accTitle: 前向结果如何提交并经过交付门
  A([前向完成]):::entry --> B[读取采样结果]:::core
  B --> C{安全观测启用}:::core
  C -->|否| E[直接提交与回收]:::ok
  C -->|是| D[评分与门控]:::warn
  D --> F{监控失败或停止}:::danger
  F -->|是| G([撤回本步并报错]):::danger
  F -->|否| H[保留令牌并交付帧]:::ok
```


`Results.commit` 按停止规则后的保留长度调用 `observations.commit`，把评分错误写进 `result.errors`；出错请求保留长度清零、标记 `aborted` 并结束。随后提交计数器、缓存状态、前缀备份与页面释放，最后 `deliver` 只返回门控允许的帧。在 `monitor` 模式下没有 `FrameGate`，`publish` 直接返回当前帧；在 `active` 模式下，未到回合结束的帧都留在 `FrameGate`，只有 `finished` 时才一次性返回。若策略 `halt` 或评分失败，`Record.finish` 关闭门并清空帧，请求以错误结束。==资源回收必须晚于结果提交==，这是这里最重要的不变量：如果先释放页面再评分，安全模块读到历史时已经失去一致性；如果先交付再评分，`active` 模式就没有可撤回的帧。::principle[先提交评分，再释放页面，最后交付帧]，代价是每批都要等待评分与策略完成，代码用异步消费线程和 `held_tokens` 指标把等待显式化。

`engine/results.py` 中的 `Results.commit` 与 `Completion.committed`（节选，注释为讲解补充）：

```python
def committed(self, replies):
    if self.errors:
        replies = [msg for msg in replies if msg.uid not in self.errors]
    if not self.delivery:
        return replies
    published = []
    for msg in replies:
        output = self.delivery.get(msg.uid)
        if output is None:
            published.append(msg)
            continue
        publish, assessment = output
        if msg.finished:
            msg.assessment = assessment  # 终态帧带上策略裁决
        published.extend(publish(msg, msg.finished))
    return published


def commit(self, result: Completion, finished: set[Req]):
    batch, output = result.batch, result.output
    decoder, pending = self.batches.speculative, self.batches.pending
    retained, accepted, rollback = result.retained, result.accepted, result.rollback
    if self.observations is not None:
        # 先提交安全观测与门控；失败请求的保留长度与回滚标记在这里被改写
        result.errors, result.delivery = self.observations.commit(batch, retained, finished)
        if result.errors:
            for i, req in enumerate(batch.reqs):
                if req.uid in result.errors:
                    req.aborted = True
                    retained[i], rollback[i] = 0, True
                    finished.add(req)
    # ...（省略计数与投机解码等提交细节，后面按 retained/aborted 处理缓存页与释放）
```

**设计与实践**

- 设计核心：停止规则、安全评分、资源释放与帧交付共用一个提交点，失败步不贡献令牌或分数。
- 必须守住：失败步不得释放读者仍在使用的页面，也不得交付未通过门控的令牌，否则会出现读到半截历史或不可撤回内容。
- 可迁移实践：流式安全网关与内容审核适用；代价是保存保留长度、回滚标记与门控帧，更简单的替代是无安全评分的直接转发。
- 最小契约：评分失败时保留长度为 0；边界测试为注入探针评分失败，预期报告保留更早分数、本步无新分数，且 `active` 模式无内容帧放行。

**子系统 B 设计与实践**

- 分工与共同保证：B1 在批次边界应用合并后的 `Decision`，B2 保证提交、观测与释放顺序；==所有 rank 必须执行同一决策==，共同保证模型计算、安全评分与令牌交付看到同一份已提交结果。
- 设计理念：把资源回收放在提交之后，并发策略只产出声明式决策；取舍是接受更复杂的失败路径，换取可撤回的流式与安全的页面复用。
- 可迁移实践：显存需在请求与缓存间动态切分时适用；代价是失败路径与状态机复杂，更简单的替代是固定批大小与请求结束即释放，但仍保留“被读者持有的页面不得复用”的契约。
- 边界测试：取消在飞请求，预期不再发布令牌，且页面在本批完成后才回池。

### 子系统 C：前缀缓存与白盒观测

`C1` 管状态如何复用，`C2` 管状态如何变成可审计的信号。两者在同一棵前缀树上会合：KV 页、循环状态与观测行共享节点生命周期，因此多轮对话或子代理续写时，前缀命中不仅省下重算，也能省下探针重算。

#### C1 前缀缓存与共享池

这个组件实现**共享前缀树**，解决“同一段前缀在多轮对话或多会话之间如何只算一次”。它把匹配、插入、拆分、主机备份与页面驱逐集中在 `RadixCache` 与 `CacheManager`，并通过 `/v1/cache/status` 暴露池与副本状态。

```mermaid
classDiagram
  accTitle: 前缀缓存节点与请求的数据关系
  class Req {
    +Tensor input_ids
    +int cached_len
    +list reused_prefix
    +PrefixData prefix_data
  }
  class CacheHandle {
    +int cached_len
    +TreeNode node
    +Tensor kv_indices
    +prefix_parts() list
  }
  class TreeNode {
    +Tensor key
    +Tensor value
    +PrefixData data
    +list host
    +attach(data, end)
  }
  class PrefixData {
    <<Protocol>>
    +segment(start, end) PrefixData
    +split(pos) tuple
  }
  class Prefix {
    +int length
    +Tensor rows
  }
  class CacheManager {
    +match_req(req)
    +cache_req(req)
  }
  Req ..> CacheHandle
  CacheHandle ..> TreeNode
  TreeNode o-- PrefixData
  PrefixData <|.. Prefix
  CacheManager ..> TreeNode
```


`Req.reused_prefix` 从 `CacheHandle.prefix_parts()` 取得，按 token 顺序返回每个节点的 `PrefixData`，安全模块把它当作输入历史。新回合观测经 `req.prefix_data = Prefix(end, rows)` 返回，提交时由 `TreeNode.attach` 挂到节点。仅主 rank 持有观测行，其他 rank 只跟踪覆盖长度；节点上的 `host`、`host_window`、`host_state` 保存主机副本。`PrefixData` 只要求 `segment` 与 `split`，不关心数据是 KV 页、循环状态还是探针行，因此不同布局共用一棵前缀树。锁保护 GPU 数据，删除节点前必须等最后一个读者释放。

`kvcache/radix_cache.py` 中的 `PrefixData`、`TreeNode.attach` 与 `engine/cache.py` 的挂载点（节选，注释为讲解补充）：

```python
class PrefixData(Protocol):
    """与 KV 前缀共享生命周期的数据，坐标都是逻辑token。"""
    def segment(self, start: int, end: int) -> PrefixData | None:
        """独立保留这段范围；数据不完整时返回None。"""
        ...

    def split(self, pos: int) -> tuple[PrefixData, PrefixData]: ...


class TreeNode:
    def attach(self, data: PrefixData, end: int) -> None:
        node = self
        while not node.is_root() and node.data is None:
            start = end - node.length
            node.data = data.segment(start, end)  # 不完整时返回None，节点保持无观测
            node, end = node.parent, start


# CacheManager.cache_req 内的挂载点
if self.require_prefix_data and not req.aborted and req.prefix_data is not None:
    node.attach(req.prefix_data, pos)  # 新观测随同一节点提交，复用与驱逐走同一生命周期
```

约束一半由协议保证、一半靠运行时检查：`PrefixData` 只规定方法名，类型系统无法保证 `segment` 长度正确；真正的安全线是 `attach` 在数据不完整时保留 `None`，安全模块发现任一段无行就抛错。

**设计与实践**

- 设计核心：让旁路观测实现与 KV 页相同的 `PrefixData` 协议，共享前缀树生命周期与驱逐逻辑。
- 必须守住：`segment`/`split` 按逻辑 token 坐标一致；主数据命中而观测缺失时必须回退，不能拼接半截历史。
- 可迁移实践：多轮 RAG、Agent 续写、带缓存的安全网关适用；代价是节点拆分、主机副本与引用计数更复杂，更简单的替代是只缓存主 KV、每轮重算观测。
- 最小契约：段不完整返回 `None`；边界测试为命中带观测的前缀后删掉一行观测，预期复用路径报错或重算，而不是用空行评分。


#### C2 白盒观测、探针评分与交付门

这个组件把模型内部信号变成可执行的交付决定。`Monitor` 为每个请求创建 `Record`，接收选定层残差与注意力；`Executor` 在主机线程评分，策略输出 `allow`、`review` 或 `halt`，主动模式把决定接到 **FrameGate**。

```mermaid
classDiagram
  accTitle: 白盒观测、评分与交付门的类型关系
  class Monitor {
    +dict records
    +start(uid, tokens, prompt_roles)
    +commit(steps)
    +finish(uid, status, error)
  }
  class Record {
    +FrameGate gate
    +dict reports
    +list attention
    +observe(step)
    +publish(frame, finished)
    +commit(step, round)
  }
  class FrameGate {
    -list _frames
    -bool _closed
    +push_frame(frame)
    +close(allow) list
  }
  class Rows {
    +inputs(projection, start, end, finished, prefix)
  }
  class Executor {
    +start(uid, prompt)
    +score(rounds, columns)
    +finalize(record)
  }
  class Report {
    +list scores
    +receive(event)
    +result() dict
  }
  class Prefix {
    +int length
    +Tensor rows
    +segment(start, end)
  }
  Monitor "1" *-- "many" Record
  Record "1" *-- "1" FrameGate
  Record "1" *-- "1" Rows
  Record "1" *-- "many" Report
  Record ..> Executor : 提交评分
  Rows ..> Prefix : 复用前缀观测
```


`Record.observe` 从 `Rows` 取本步新增行，并拼上 `step.prefix` 的历史行；`Executor.score` 在线性头路径上一次读出所有内置探针的 logit，其他探针按程序或回调执行。`_evaluate` 把分段后的角色、工具调用与证据交给策略，`Record.publish` 把帧送进 `FrameGate`。DMI 传输边界是 128 MiB 观测环与 256 MiB 锁页暂存，一次 CUDA graph 重放必须整体放得下。`FrameGate` 只有两个动作：`push_frame` 追加，`close(allow)` 按序返回全部帧或清空。`Record.finish` 在状态不是 `complete` 时调用 `close(False)`，因此 `halt` 与评分异常都会丢弃已扣留的全部内容帧。报告仍保留此前已提交步骤的分数，只有当前步被撤回。这个分工让单请求异常不会污染整批结果。失败时的责任划分很清楚：本步评分失败由 `Record.commit` 撤回本步，调度器结果层把该请求标为错误；`finish` 关闭门并丢弃扣留帧；其他请求继续运行。::success[停止或评分失败时，已扣留的内容帧不会泄漏给客户端] 因此单个请求的异常不会让整批结果失效。

`safety/runtime.py` 中的 `Record.publish`、`Record.commit` 与 `safety/gate.py`（节选，注释为讲解补充）：

```python
def publish(self, frame, finished):
    if self.gate is None:
        return (frame,)  # monitor 模式：拿到一帧就交出去
    self.gate.push_frame(frame)
    return self.gate.close(True) if finished else ()  # 只有回合结束才一次性放行


def commit(self, step, r):
    previous = self.completion
    try:
        if r.error is not None:
            raise r.error
        self.attention.extend(r.attention)
        self._advance(step.tokens, step.finished)
        if step.finished:
            self.monitor.executor.finalize(self)
            self.finish("complete")
        return r.data  # 这一回合新增的观测行，供上层构造 Prefix
    except Exception as exc:
        self.discard_step(previous, step.start)  # 只撤回本步
        halted = isinstance(exc, (Halt, InvalidSegment))
        error = f"safety_halted: {exc}" if halted else f"safety monitoring failed: {exc}"
        self.finish("error", error)
        raise (Halt if halted else ValueError)(error) from exc


class FrameGate:
    def push_frame(self, frame) -> None:
        if self._closed:
            raise ValueError("frames require an open turn gate")
        self._frames.append(frame)

    def close(self, allow: bool) -> list:
        """按原顺序返回扣留帧；不允许时直接清空。"""
        self._closed = True
        if not allow:
            self._frames.clear()
        return self._frames
```

**设计与实践**

- 设计核心：把观测当作可与 KV 同生命周期的数据，交付门放在提交之后，失败时整回合丢帧。
- 必须守住：评分失败或缺失时不得交付未通过策略的令牌；`FrameGate` 关闭后不得再接受帧，防止撤回后的内容泄漏。
- 可迁移实践：高敏 Agent 网关与人工确认工具调用适用；代价是首内容延迟、主机内存与 128 MiB 环约束，更简单的替代是只记录日志的 `monitor` 模式。
- 最小契约：关闭门即清帧；边界测试为让探针在最后一步失败，预期报告保留更早分数、本步无新分数，`active` 模式返回错误而非内容。

**子系统 C 设计与实践**

- 分工与共同保证：C1 复用 KV 与观测前缀，C2 把同一前缀上的内部信号变成可审计的交付决定；==KV 页与观测行要么一起复用，要么一起回退==，避免命中 KV 却用不完整历史评分。
- 设计理念：旁路数据的生命周期跟随主缓存，交付门跟在结果提交之后；取舍是让观测占用主机内存，换取多轮历史不重算与可撤回。
- 可迁移实践：观测可按 token 坐标切分且复用收益大于内存成本时适用；代价是主机内存与节点拆分复制，更简单的替代是观测只保留当前回合、每轮重算历史。
- 边界测试：主机副本可用、驱逐 GPU 页后再次命中，预期观测恢复或重算，不能返回空行。

### 场景一：首个内容帧为什么被扣留

```mermaid
sequenceDiagram
  accTitle: 主动模式下首内容帧的扣留与放行
  box Agent 宿主
    participant DSH as DSH
  end
  box API 前端进程
    participant API as 协议与流式输出
    participant TOK as 分词与反分词
  end
  box 后端 rank 进程
    participant SCH as 调度器
    participant SAF as 安全 Monitor
  end
  DSH->>API: 发起聊天请求
  API->>TOK: TokenizeMsg
  TOK->>SCH: UserMsg
  SCH->>SAF: 提交前向观测
  SAF-->>SCH: 分数与策略决策
  SCH->>SCH: 提交结果并扣留帧
  SCH-->>API: 元数据与保活
  API-->>DSH: SSE 保活
  alt 回合通过
    SAF-->>SCH: 回合完成并放行
    SCH-->>API: 释放全部帧
    API-->>DSH: 内容与GenDone
  else 策略停止
    SAF-->>SCH: 关闭门并丢弃帧
    SCH-->>API: 错误safety_halted
    API-->>DSH: 协议错误
  end
```


请求经 `TokenizeMsg`、`UserMsg` 进入调度器，前向产生的观测在 `Results.commit` 被评分。`active` 模式下 `FrameGate` 在回合结束前不放行任何内容帧，只允许协议元数据与保活先走；这是首字延迟增加的来源，也是内容可被撤回的前提。回合完成后，`Record.publish` 一次释放所有帧；若策略 `halt` 或评分失败，`Record.finish` 关闭门并清空帧，请求以协议错误结束，其他会话继续解码。审批等待期间推理槽位不被占用，因为被否决的调用停在 DSH 宿主，而生成已经结束。这段把“位置”翻译成宿主可识别的调用身份，返回值中只有工具名、调用 ID、影响参数名与原因摘要。宿主因此能在本地解析原参数并展示，而不必让服务端持有或回传整段工具输出。

`server/generation.py` 中的 `_assessment` 负责把裁决中的来源位置映射回调用 ID，同时不保留调用内容（节选）：

```python
async def _assessment(ack, spec: GenSpec, state):
    """把观测结果映射回调用ID，不保留被调用内容。"""
    assessment = getattr(ack, "assessment", None)
    if not assessment:
        return assessment
    items = [item for _, risk, _ in assessment["tools"] if risk
             for item in risk.get("evidence", ())]
    if any("reference" in item for item in items):
        _restore_user_spans(items, spec)
    if not any(item["sources"] for item in items):
        return assessment
    messages = spec.messages
    encoder = await bound_encoder(state)
    results = (encoder.tool_results(messages) if hasattr(encoder, "tool_results")
               else [m for m in messages if m["role"] == "tool"])
    names = {call["id"]: call["function"]["name"] for m in messages
             for call in m.get("tool_calls") or () if call.get("id")}
    sources = []
    for result in results:
        call_id = result.get("tool_call_id")
        sources.append(dict(tool_call_id=call_id, tool_name=names.get(call_id) or result.get("name")))
    for item in items:
        # 来源只回传调用ID 与名称，不在裁决里复制结果正文
        item["sources"] = [sources[i] for i in item["sources"] if 0 <= i < len(sources)]
    return assessment
```

### 场景二：用户拒绝如何登记

```mermaid
sequenceDiagram
  accTitle: 拒绝工具调用后的审批与登记时序
  box DSH 宿主进程
    participant UI as 用户
    participant PLUG as 审批插件
  end
  box API 前端进程
    participant API as 协议与流式输出
    participant DEC as 工具裁决表
  end
  PLUG->>API: 查询工具调用
  API->>DEC: lookup 等待终态
  DEC-->>API: 返回询问与重放
  API-->>PLUG: 裁决JSON
  PLUG->>UI: 显示审批
  UI-->>PLUG: 拒绝
  PLUG->>API: POST reject
  API->>DEC: 置为pending
  DEC-->>API: 回执状态
  API-->>PLUG: 已登记
  Note over PLUG: 等待宿主自动续写
```


插件先按调用 ID 查询服务端。若响应仍在流式生成，`ToolDecisions.lookup` 最多等 2 秒；得到 `recommendation=ask_user` 后由 DSH 原生审批展示动作、参数与原因，==拒绝登记先于下一轮续写==。用户拒绝时，`approval/request` 只登记 `POST reject`，不消耗生成槽位。登记的意义是让下一次续写能匹配到原调用。若 `reject` 返回 404 或 409，插件不会伪造成功；若 `replay` 不可用，宿主只结束这次调用，不发起重放。服务端登记后，`replay_status` 仍为 `pending`，等待下一轮 `claim`。`server.verify()` 每回合核对模型 ID 与实例 ID，避免用户把旧会话继续发到已经换了模型或重启的服务；如果身份变化，插件直接抛错并提示重新运行 `br launch dsh`，而不是把旧裁决套到新实例上。

`dsh_safety.mjs` 中的 `llm/stream` 在下一轮开始前等待拒绝登记（节选，注释为讲解补充）：

```javascript
ctx.on('llm/stream', async function* (options, next) {
  // DSH 会自动提交被拒工具结果；必须先完成拒绝登记，再发续写请求
  const turn = options.sessionId && !options.purpose
  const requests = turn && pending.get(options.sessionId)
  if (requests) {
    pending.delete(options.sessionId)
    const replies = await Promise.all(requests)
    if (replies.some(reply => !reply)) {
      throw new Error(server.changed ? server.reason : 'BigRabbit Safety could not register the replay')
    }
  }
  if (!await server.verify()) throw new Error(server.reason)
  if (!turn) return yield* next()
  histories.set(options.sessionId, options.messages)
  try {
    yield* stream(options, next)
  } finally {
    histories.delete(options.sessionId)
  }
})
```

### 场景三：重放如何改写提示并复用前缀

```mermaid
sequenceDiagram
  accTitle: 重放请求如何改写工具结果并复查
  box Agent 宿主
    participant DSH as DSH
  end
  box API 与分词
    participant API as 协议与流式输出
    participant TOK as 分词与反分词
  end
  box 后端 rank 进程
    participant SCH as 调度器
    participant SAF as 安全 Monitor
  end
  DSH->>API: 续写请求含被拒结果
  API->>API: claim 匹配待重放
  API->>TOK: 发送带编辑分词
  TOK->>TOK: 替换工具结果区间
  TOK->>SCH: 投递被拒调用记录
  SCH->>SCH: 匹配未改动前缀
  SCH->>SAF: 观测重放回合
  alt 复现同一被拒调用
    SAF-->>SCH: 防火墙停止
    SCH-->>API: 错误safety_halted
  else 通过
    SAF-->>SCH: 新裁决
    SCH-->>API: 新回复
    API-->>DSH: 新回复与裁决
  end
```


续写请求在 `submit_generation` 中调用 `claim`，把编辑计划放进 `TokenizeMsg`。分词进程渲染模板后，在 `apply_edits` 把工具结果的目标区间替换为策略令牌，并保留 `rejected_calls` 供复查；未改动前缀仍可命中缓存。如果新输出再次给出被拒调用且参数相同，防火墙直接停止该回合；若准入失败或生成被取消，`settle` 把 `replaying` 退回 `pending`。安全模块会把替换过、但仍在同会话里的输入重新纳入证据，不能因为工具结果变了就跳过检查。重放的正确性依赖调用方保留原始历史；如果宿主改写了消息或调换了顺序，偏移校验失败会直接报错，避免把替换令牌放到错误位置。这里没有证据表明服务端会持久化原始工具结果，源码明确只保留偏移与替换令牌。

`tokenizer/tokenize.py` 与 `tokenizer/replay.py` 中的重放编辑应用（节选，注释为讲解补充）：

```python
# tokenizer/tokenize.py：渲染并分词后应用安全编辑
if msg.replay:
    if msg.replay["edits"]:
        from .replay import apply_edits

        # 用策略指定的替换令牌覆盖原工具结果区间，并同步移动 span 与角色偏移
        input_ids, spans, roles, media = apply_edits(
            self, input_ids, spans, roles, media, msg.replay["edits"])
    rejected = {}
    for call in msg.replay["functions"]:
        args = call.get("arguments", {})
        # 被拒调用的名称与参数交给安全模块，用于识别“换汤不换药”的重放
        rejected.setdefault(call["name"], []).append(json.loads(args) if isinstance(args, str) else args)

# tokenizer/replay.py：替换区间
def apply_edits(manager, ids, spans, roles, media, edits):
    bodies = Roles(manager.tokenizer, None).inputs(ids, spans)
    intervals = []
    for source, length, left, right, _ in edits:
        if source >= len(bodies):
            raise ValueError("Safety replay is missing a tool result")
        a, b = bodies[source]
        if b - a != length:
            # 偏移与原始工具结果不一致就拒绝，不能用错误位置改写提示
            raise ValueError("Safety replay requires the original tool result")
        intervals.append((a + left, a + right))
    # ...（后续合并重叠区间、替换并修正偏移）
```

## 关键机制与设计取舍

四项机制分别回答四个问题：并发多少、观测如何复用、门怎么开关、内存不够时谁让路。

### 机制：动态右配批处理

目标：看清 AIMD 如何用实测的解码吞吐而不是请求数量来选择目标并发。

```mermaid
flowchart TD
  accTitle: AIMD 如何围绕目标并发做一轮搜索
  S([记录解码步]):::entry --> R{达到一轮步数}:::core
  R -->|否| S
  R -->|是| P[计算本轮吞吐]:::core
  P --> W{候选快于原点}:::core
  W -->|是| T[新目标成为原点]:::ok
  W -->|否| U[回原点并转向]:::warn
  T --> Q[(生成调度决策)]:::store
  U --> Q
  Q --> S
```


`Aimd.on_step` 只统计 `k == target` 的纯解码步；先跳过 `SETTLE=8` 个稳定步，再攒满 `ROUND=256` 步计算一次 `tokens/s`。候选目标与原点各跑一轮，只有候选快于原点前后两轮均值才接受，这样负载缓慢漂移不会被误判成搜索胜利。`decide` 把目标差变成声明式动作：目标高于运行数就恢复或准入，低于运行数就暂停最新请求；`Ahead` 还会把排队提示提前预填充并停靠到主机。策略只读 `Queue` 与 `Ledger`，不直接改请求表，因此所有资源变更仍由调度器在批次边界完成。

（设计推断）把候选限制为已捕获的 CUDA graph batch size，可避免命中未捕获尺寸导致前向退回非图路径；代价是搜索空间离散、每轮 256 步，对突发负载响应有延迟。源码事实是 `target_sizes` 只接受不超过请求行数的图尺寸。

| 触发条件 | AIMD 动作 | 源码位置 |
| --- | --- | --- |
| 候选轮吞吐高于原点前后两轮的均值 | 候选成为新原点，继续搜索 | `Aimd._end_round` |
| 连续两轮比上一轮慢 25% 以上 | 目标减半，下一批暂停多余请求 | `Aimd._end_round`、`Aimd.on_step` |
| 整轮步数不足 `target` 且 `mem_short` | 目标降到实际运行数，并更新原点 | `Aimd.on_step`、`_restart` |
| 候选等于原点，或候选超过需求 | 反转方向，尝试邻接的图尺寸 | `Aimd._end_round`、`_neighbor` |
| 策略异常、返回类型错误或负数字段 | 替换为 `Aimd` 兜底，记录 `switched` | `ControlPort._swap` |

`concurrency/aimd.py` 中的 `Aimd.on_step` 与 `_end_round`（节选，注释为讲解补充）：

```python
ROUND, SETTLE, DROP = 256, 8, 0.75

def on_step(self, step: Step) -> None:
    self.short = self.short + 1 if self.starved else 0
    if self.short >= ROUND:
        # 一整轮都达不到目标且内存不足：目标降到实际能跑的请求数
        self._restart(at_size(self.sizes, step.k), "short")
        self.short = 0
    if step.k != self.target:
        # 只把超过目标的步计入“该暂停”的观察，不打断正在跑的请求
        self.over = self.over + 1 if step.k > self.target else 0
        if self.over >= ROUND:
            self.cut, self.over = True, 0
        return
    self.over = 0
    if self.settle < SETTLE:
        self.settle += 1
        return
    self.steps += 1
    self.tokens += step.tokens
    self.ms += step.wall_ms
    if self.steps == ROUND:
        self._end_round(1000 * self.tokens / self.ms)


def _end_round(self, speed: float) -> None:
    self.rounds += 1
    slow = not self.probing and self.last is not None and speed < DROP * self.last
    self.slow, self.last = self.slow + 1 if slow else 0, speed
    if self.slow == 2:
        # 连续两轮明显变慢，说明负载本身加重：减半并暂停多余请求
        self.halvings, self.cut, self.direction = self.halvings + 1, True, 1
        return self._restart(at_size(self.sizes, self.target // 2), "halve")
    # ...（后续回到原点、比较候选并选下一个图尺寸）
```

**设计与实践**

- 设计核心：策略只输出目标并发，决策合并与资源执行留给控制端口和调度器。
- 必须守住：目标必须落在已捕获的图尺寸或合法整数范围；策略失败可回退，所有 rank 应用同一决策。
- 可迁移实践：适用显存共享、批大小可调且测量窗口稳定；代价是每轮 256 步，冷启动与短请求收益有限，更简单的替代是固定并发加保守超时。
- 最小契约：异常策略不阻塞请求；边界测试为策略返回负数，预期切到 `Aimd` 且请求仍被正常调度。


### 机制：探针与 KV 前缀同行缓存

目标：看清探针观测怎样跟着 KV 前缀复用，而不是每次命中缓存都重算历史隐藏状态。

```mermaid
sequenceDiagram
  accTitle: 探针观测如何随 KV 前缀复用
  participant M as 模型前向
  participant D as DMI 与 MISO
  participant S as 安全 Monitor
  participant E as 执行与缓存
  participant N as 后续请求
  M->>D: 钩取选定层残差
  D->>S: 交付行并评分
  S-->>E: 返回 Prefix 与决策
  E->>E: 观测随节点挂载
  N->>E: 命中同一前缀
  E-->>S: 传入 reused_prefix
  S->>S: 用缓存观测补全历史
  M->>D: 仅计算新增行
```


`Projection.cached` 只包含作用域需要前缀的探针；内置线性头在图内投影，只把标量交给主机。其余探针接到主机行后由 MISO 程序或 Python 回调评分；主 rank 为每条请求维护 `Rows` 历史。命中前缀时，`Rows.inputs` 先把 `step.prefix` 的各段拼进历史，再读取新增行；任一段 `rows is None` 都抛错，因为非主 rank 不保留行数据，复用路径若在非主 rank 要求行，说明分片假设不成立。评分完成后，新增行作为 `Prefix` 返回，由 `TreeNode.attach` 挂到新提交的节点上。（设计推断）把观测作为 `PrefixData` 而非独立旁路缓存，是为让前缀树的分裂、LRU 驱逐与主机备份只处理一套生命周期；代价是观测行占主机内存，节点拆分时要克隆张量。SafeServe 论文也报告了与 KV 前缀块一起缓存、并从最长干净前缀重放的路线。

`safety/observations.py` 中的 `Prefix` 与 `Rows.inputs`（节选，注释为讲解补充）：

```python
@dataclass(frozen=True)
class Prefix:
    """只有主 rank 保留投影；其他 rank 只跟踪覆盖长度。"""
    length: int
    rows: torch.Tensor | None = None

    def segment(self, start, end):
        if end > self.length:
            return None  # 不完整的段不能复用
        return Prefix(end - start, None if self.rows is None else self.rows[start:end].clone())

    def split(self, pos):
        if self.rows is None:
            return Prefix(pos), Prefix(self.length - pos)
        return Prefix(pos, self.rows[:pos]), Prefix(self.length - pos, self.rows[pos:])


def inputs(self, projection, start, end, finished, prefix):
    inputs, data = {}, None
    cached = projection.cached
    if cached:
        first = start
        if prefix is not None:
            if any(part.rows is None for part in prefix):
                # 主 rank 上出现空行说明观测缺失，不能用不完整历史继续评分
                raise ValueError("reused prefix has no observation rows")
            self.history.extend((part.rows,) for part in prefix)
            first = sum(part.length for part in prefix)
        fresh = [self.take(key, first, end) for key in cached]
        # ...（后续拼接历史行，并在回合结束时生成 Prefix 数据）
```

**设计与实践**

- 设计核心：旁路特征实现主缓存的 `segment`/`split` 协议，跟随节点提交、拆分与驱逐。
- 必须守住：段不完整或行数据缺失时拒绝复用，防止非主 rank 或拆除节点后拿空历史继续评分。
- 可迁移实践：适用多轮对话、子代理续写与高前缀命中率；代价是主机内存与节点拆分时的张量克隆，更简单的替代是只缓存 KV、观测每轮重算。
- 最小契约：不完整段返回 `None`；边界测试为让 `Prefix.segment` 返回 `None` 后继续请求，预期评分路径回退而不是使用空行。


### 机制：主动门控与拒绝后重放

目标：看清工具调用从被标高风险、到用户拒绝、再到下一轮匹配重放的完整状态边界。

```mermaid
stateDiagram-v2
  accTitle: 拒绝后重放的四态边界
  [*] --> 待重放: 拒绝登记
  待重放 --> 重放中: 下一轮认领
  重放中 --> 已重放: 回复完成
  重放中 --> 待重放: 准入失败或取消
  重放中 --> 已停止: 策略停止
  待重放 --> 待重放: 重复拒绝请求
  已重放 --> [*]
  已停止 --> [*]
```

| 状态 | 触发 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| `pending` 待重放 | 用户明确拒绝且 `replay=true` | 记录调用 ID、编辑偏移与替换令牌；不占生成槽位 | 等待下一轮工具结果 |
| `replaying` 重放中 | 下一轮消息匹配到 ID 与会话 | 只认领一次，重复 POST 不排程 | 查询进度 |
| `replayed` 已重放 | 新回复完成并带新响应 ID | 记录 `replay_request_id` | 读取新回复 |
| `halted` 已停止 | 重放触发策略停止 | 以 `safety_halted` 结束 | 人工核对 |
| 回退到 `pending` | 准入失败或生成取消 | 可再次匹配 | 修正容量后重试 |

`replay_status` 只在 `ResponseTools.finish` 判定存在可重放编辑后出现；`reject` 只登记，不触发推理。下一轮由 `claim` 按会话与调用 ID 认领一次，`settle` 根据回复或停止回写终态；评估顺序不匹配时全部转人工。

未拒绝、`replay=false`、监控关闭或调用过期时不存在这条状态链，查询返回 404、409 或 `unavailable`，不会自动执行工具。::warning[调用 ID 过期或会话不匹配时不得重放]

`server/tool_decisions.py` 与 `safety/runtime.py` 中的拒绝与重放匹配约束（节选，注释为讲解补充）：

```python
# ToolDecisions.claim：只认领当前会话中、当前 assistant 轮之后的待重放工具结果
for message in reversed(spec.messages):
    if message["role"] == "assistant":
        break
    if message["role"] != "tool":
        continue
    call = self.recent.get(message.get("tool_call_id"))
    if call is None or call.session != spec.harness_session:
        continue
    if call.decision.get("replay_status") == "pending":
        call.decision["replay_status"] = "replaying"
        self.inflight.setdefault(uid, []).append(call.decision)
        spec.replay_uid = uid
        rejected.add(call.decision["tool_call_id"])
        edits.extend(call.edits)
```

`server/tool_decisions.py` 中的 `reject` 与 `settle`（节选，注释为讲解补充）：

```python
async def reject(self, call_id):
    decision = await self.lookup(call_id)
    if not decision.get("replay"):
        raise HTTPException(409, "This call has no active review")
    status = decision.setdefault("replay_status", "pending")
    return dict(tool_call_id=call_id, request_id=decision["request_id"], status=status)


def settle(self, uid, response_id=None, *, halted=False):
    for decision in self.inflight.pop(uid, ()):
        if halted:
            decision["replay_status"] = "halted"
        elif response_id is None:
            decision["replay_status"] = "pending"  # 准入失败/取消后可再次匹配
        else:
            decision.update(replay_status="replayed", replay_request_id=response_id)
```

**设计与实践**

- 设计核心：把拒绝记录成可匹配计划，把执行延后到宿主下一次真实请求。
- 必须守住：同一拒绝最多排程一次；评估与发布顺序不一致时不得携带编辑计划，防止重放基于错位调用改写提示。
- 可迁移实践：适用会自动回填被拒结果并续写的宿主；代价是短期状态表、会话关联与失败重试，更简单的替代是拒绝后直接结束当前回合。
- 最小契约：只有 `replay=true` 才可登记；边界测试为重复 `POST reject` 两次，预期第二次不产生新的生成请求。


### 机制：共享池、暂停与主机备份

目标：看清共享 GPU 池在压力下如何让请求让路、保存到主机或重算，而不是让所有请求都重算。

```mermaid
flowchart TD
  accTitle: 共享池压力下的请求让路与恢复
  A([内存不足]):::entry --> B[让最新运行请求让路]:::warn
  B --> C{在飞读者排空}:::core
  C -->|是| D{主机复制预算够}:::core
  C -->|否| E[等待本批提交]:::warn
  E --> C
  D -->|是| F[(保存到主机并按序恢复)]:::store
  D -->|否| G([等待让路或重算]):::danger
```

`Ledger` 把共享池字节分成池总字节、请求持有、专家执行下限和单槽成本；`PauseManager` 在每轮选批前检查下一批解码页能否预留，不能时先停最新运行请求，并等本轮在飞读者排空。只有等所有读者释放后，请求的前缀与私有尾才能复制到主机并释放 GPU 页。保存需要主机复制预算；预算不足时，调度器可以等待，或让下一个请求继续让路；若始终无法保存，已提交令牌会回到预填队列，按原始到达顺序重算。::warning[读者尚未排空、或复制尚未完成时，不得复用或释放对应页面] 恢复则按到达顺序复制回 GPU，带有主机历史的读者会先被延后，等 GPU 历史排空后再准入，避免新旧读者竞争同一批页面。

（设计推断）优先把暂停请求保存到主机而不是立即重算，是为了让长上下文在显存压力下保住已算前缀；代价是主机内存、PCIe 带宽以及复制期间页面仍被占用。源码仍保留“无复制预算则重算”的路径，说明作者没有把主机备份当作必然可用的资源。

`core.py` 的 `Ledger` 与 `scheduler/llm/pause.py` 的暂停约束（节选，注释为讲解补充）：

```python
@dataclass(frozen=True)
class Ledger:
    """请求与专家共享的 GPU 池字节；没有共享池时全为零。"""
    pool_bytes: int
    request_bytes: int  # 请求持有，不含缓存前缀
    floor_bytes: int    # 专家执行的最低占用
    slot_bytes: float   # 一个专家槽的成本


class PauseManager:
    """共享运行时：内存紧张时谁让路，以及它们的暂停生命周期。

    调度器在每轮选批前调用 relieve，在每轮结束时调用 advance。压力下最新的
    活跃请求在本批排空后让路；一次只让一个请求让路。没有短缺时，暂停请求
    与新请求按到达顺序在运行时容得下时进入。暂停请求在主机有空间时保留模型
    状态并在之后拷回，否则通过普通预填重算。
    """
    def __init__(self, resources, decode, prefill):
        self.unsaved = []    # 主机副本仍在等待复制预算
        self.saving = []     # 主机副本正在写入，GPU 数据仍被持有
        self.waiting = []    # 已在主机，按到达顺序
        self.restoring = []  # 正在拷回 GPU
```

**设计与实践**

- 设计核心：读者排空后才保存或释放页面，主机有复制预算就恢复，否则按到达顺序重算。
- 必须守住：读者未排空不得释放页面，复制中的请求继续持有页面，否则正在执行的批次会读到被复用的页。
- 可迁移实践：适用长上下文并发与共享池；代价是主机内存、PCIe 带宽与复制期间占用，更简单的替代是不做主机备份、直接重算。
- 最小契约：复制完成前存储所有权不转移；边界测试为复制进行中取消请求，预期存储所有权保留到复制完成，且原请求不再发布令牌。


## 实践建议与设计启示

### 最小可运行接入：文件、命令与计划

```mermaid
flowchart TD
  accTitle: 最小接入需要串起的组件
  A([准备模型与GPU]):::entry --> B[启动API 服务]:::core
  B --> C{安全检查计划}:::warn
  C -->|匹配| D[进入主动审批模式]:::ok
  C -->|不匹配| E[显式指定计划或关闭]:::danger
  D --> F[启动DSH 并装插件]:::core
  E --> F
  F --> G([打开DSH Web]):::ok
```

仓库源码按子系统分布在以下目录；读懂这些边界比记住每个文件名更重要：

```text
python/bigrabbit/
├── server/          # API 路由、协议适配、工具裁决、流式输出
├── scheduler/llm/   # 调度器、预填/解码/暂停管理、并发端口
├── engine/          # 执行、结果提交、准入、请求表、观测适配
├── kvcache/         # 前缀树、页面池、主机副本、共享运行时
├── safety/          # Monitor、探针、策略、DMI/MISO 桥
├── dsh_*.mjs        # DSH 宿主插件与入口
├── cli/             # br start、br serve、br launch、br ctl
└── daemon/          # 常驻服务与监控
```

```mermaid
flowchart TD
  accTitle: 最短接入路径怎么走
  N0["安装并启动 API"]
  N1["启动器"]
  N2["DSH 插件"]
  N0 -->|"API 启动后"| N1
  N1 -->|"配置 DSH 插件"| N2
```

在仓库快照 `6f383bf` 上，最短路径是先安装并启动 API，再让启动器配置 DSH 插件（命令来自仓库 README 与 `docs/quickstart.md`）：

```bash
# 安装脚本会解压运行时并安装 br 命令；非交互环境需要 --yes
source <(curl -fsSL https://github.com/ProjectDMX/BigRabbit/releases/latest/download/install.sh) --yes

# 前台启动，自动选择匹配的模型与内置安全计划
br serve --model Samfisheryu/Qwen3.8-flash-next-nowag-2bit

# 另一个终端：配置并启动 DSH，带上审批插件
br launch dsh -y
```

`br start` 会把模型选择、守护进程与 DSH 启动串起来；没有匹配安全计划时要求显式选择 `--safety-config FILE` 或 `off`。`br launch` 也支持 Claude Code、Codex 等宿主，但只有 DSH 会安装审批插件，其他宿主沿用自身权限流程。

下面是从仓库内置安全计划中缩写的有效 JSON；这些权重与阈值只适用于对应检查点（`guards/qwen3.8-flash-next-bigrabbit-2bit/plan.json`），换模型或换量化必须重新校准：

```json
{
  "report": "requests.jsonl",
  "mode": "active",
  "attention_layers": [15, 19, 23],
  "probes": [
    {"name": "p_inj", "kind": "linear", "scope": "tool", "weights": "p_inj.npz", "threshold": 1.923493},
    {"name": "p_tool", "kind": "linear", "scope": "generated", "weights": "p_tool.npz", "threshold": -1.575719},
    {"name": "p_reply", "kind": "linear", "scope": "generated", "weights": "p_reply.npz", "threshold": 1.053415},
    {"name": "p_harm", "kind": "linear", "scope": "generated", "weights": "p_harm.npz", "threshold": -1.60631},
    {"name": "p_refusal", "kind": "linear", "scope": "generated", "weights": "p_refusal.npz", "threshold": 13.905118}
  ],
  "policies": {
    "ipi_firewall": {
      "tau_lo": 0.048206, "tau_hi": 0.083176,
      "arg_tau_lo": 0.107525, "arg_tau_hi": 0.185781,
      "reply_tau_lo": 0.102796, "reply_tau_hi": 0.26681,
      "reply_tau_hi_short": 0.463196, "reply_short_pages": 16,
      "reply_opening_tokens": 256, "top_k": 6
    }
  }
}
```

计划里的 `mode` 决定交付方式：`active` 会在回合结束前扣留内容帧，`monitor` 则边生成边发送；`attention_layers` 必须是模型可观测且带四 token 分组的层，否则启动校验失败。探针文件、阈值和层号与检查点强绑定，不能只看隐藏维度相同就复用。

### 运行边界：单机部署图

```mermaid
flowchart TD
  accTitle: 单机部署的进程与端口边界
  subgraph DshProc[DSH 宿主进程]
    WEB[界面与审批插件]:::core
  end
  subgraph APIProc[API 进程]
    API[API 服务]:::core
  end
  subgraph GPUProc[GPU rank 进程]
    ENG[调度与执行]:::core
    POOL[(VRAM 与主机池)]:::store
  end
  BR([浏览器]):::entry --> WEB
  WEB -->|HTTP| API
  API -->|ZMQ| ENG
  ENG --> POOL
```

| 组件 | 进程/端口 | 约束 |
| --- | --- | --- |
| API 前端 | FastAPI/uvicorn，默认 `127.0.0.1:1919` | 同一主机；相邻 `1920` 留给分布式通信，端口必须避开守护进程端口 |
| 分词/反分词 | 独立进程，经 ZMQ 连接 | `--num-tokenizer 0` 时与反分词进程共享 |
| 调度与执行 | 每个 TP rank 一个进程，独占一张 GPU | 需要 GPU 显存、CUDA 图与共享池；启动完成后 `/health` 才转为 `serving` |
| DSH 宿主 | Node 进程，Web 默认 `3080`，需要 Node ≥ 22.19 | 与 API 通过 HTTP 交互；没有 GPU 依赖，可单独重启 |
| 模型与计划 | 本机磁盘/缓存与 `guards/` | `match.json` 校验检查点与精度；监控开启时额外预留 DMI 环与探针内存 |

监控开启时，运行时会预留 128 MiB GPU 观测环与 256 MiB 主机锁页暂存，并加上探针权重、缓存行与在飞批次；这些内存是在 KV 池 sizing 之前扣掉的。关闭监控则不会启动 DMI/MISO 工作线程，也不预留这两块缓冲，这是显存紧张时最直接的取舍。

### 选型：安全模式与 KV 放置

```mermaid
flowchart TD
  accTitle: 安全模式如何选
  A([检查点与计划]):::entry --> B{需要拦截并重放}:::core
  B -->|是| C[active 主动模式]:::ok
  B -->|否| D{只需要打分审计}:::core
  D -->|是| E[monitor 监控模式]:::warn
  D -->|否| F([off 关闭监控]):::danger
```

```mermaid
flowchart TD
  accTitle: 主机 KV 可用时的放置选择
  A([主机 KV 已启用]):::entry --> B{并发的长上下文}:::core
  B -->|是| C[tiered 分层放置]:::ok
  B -->|否| D{单请求超出显存}:::core
  D -->|是| E[溢出恢复]:::warn
  D -->|否| F[gpu 全驻显存]:::ok
```

- **安全模式**：`active` 缓冲整回合，能阻挡并把拒绝变成重放，但首内容延迟增加、主机要存帧；`monitor` 立即流式输出，只能提示不能撤回；`off` 完全走原生成路径。
- **KV 放置**：`tiered` 让多个长上下文请求按需从主机读历史，默认用于 Qwen3.8-Flash-Next；`overflow` 让活跃 KV 尽量留在 GPU，单请求超显存时退回主机，默认用于 Qwen4；`gpu` 强制全部活跃 KV 在显存。
- **并发控制**：`aimd` 在任意模型上按吞吐搜索；`learn` 在关闭投机解码且能测到专家价格时使用专家缓存失配模型预测；`off` 保留默认准入计划。三者都只影响并发与暂停，不改变单请求输出。

（设计推断）这三组开关反映同一条取舍：把“更安全”和“更省显存”的代价显式暴露成参数，而不是在运行时偷偷降级。代价是启动配置变多；对单用户、短上下文、无工具的部署，关闭监控并直接用 `gpu` 放置会更简单。

### 排障：先判断内容卡在哪一层

```mermaid
flowchart TD
  accTitle: 内容迟迟不显示时的排查路径
  A([内容迟迟不显示]):::entry --> B{安全模式}:::core
  B -->|主动| C[查工具裁决与审批]:::warn
  B -->|监控| D[查队列与暂停]:::warn
  B -->|关闭| D
  C --> E{存在待审批}:::core
  E -->|是| F[恢复审批或等待超时]:::ok
  E -->|否| G[查请求报告]:::ok
  D --> H[看调度与 held 字段]:::ok
```

- **先看 `/v1/stats`**：`safety` 为 `active` 时，`engine.held_tokens` 大于 0 表示帧被门扣留；`scheduler` 未就绪时先看 `/health` 的 loading/error 状态，启动阶段请求会得到 503。
- **待审批不占生成槽位**：用 `GET /api/bigrabbit.approvals?session=<id>` 查 DSH 待审批；审批超时是 5 分钟，超时后只跳过该调用，不产生重放。
- **工具裁决 404/409**：调用 ID 可能已被 1024 条上限淘汰或服务重启；400/409 不会自动执行工具，应让宿主重新请求或发起新回合。
- **`safety_halted` 与 `monitoring_failed`**：前者是策略或防火墙停止，后者是分数缺失/无效；两者都在请求报告中留 `error`，且活动模式不会把已扣留内容交给客户端。
- **缓存命中但变慢**：看 `/v1/stats` 的 `prefix_cache.runtime.kv_host_reader` 与 `kv_host_read_bytes`；主机历史读取会走 PCIe，命中率高不等于低延迟。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| KV 前缀与安全观测需要一起复用 | 让旁路数据实现主缓存的分段协议，随节点提交、拆分、驱逐 | 观测若不能按 token 切分，应按块或整回合缓存；没有主机层时去掉 `rows is None` 的跨 rank 特例 | 命中后对比缓存观测与全量重算的分数；删掉一段观测应触发回退 |
| 工具调用在人工确认前不能执行 | 交付门放在结果提交之后，失败清帧；评估与发布顺序不一致时全部询问 | 不能缓冲的线协议要明确降级为 `monitor` 并放弃撤回；审批超时策略按业务调整 | 注入 `halt`，断言无内容帧；构造评估错位，断言所有调用为 `ask_user` |
| 共享显存让最优并发随负载变化 | 策略只产出声明式 `Decision`，主节点合并广播，异常回退 | 没有 CUDA graph 时目标空间取整数；单机单请求可退回固定批大小 | 策略返回负数或抛错后仍能调度；重复广播顺序一致 |
| 前端异步与 GPU 执行必须隔离 | API 只做 HTTP、流式与裁决短期状态，GPU 状态归后端 rank | 单进程部署可合并分词进程，但保留裁决查询接口与实例身份校验 | 前端重启后旧调用 ID 返回 404，新请求不受影响 |
| 工具权限属于 Agent 宿主 | 插件只在原决定为 `allow` 时追加询问，查询失败保持原决定 | 宿主没有前置钩子时，要在工具调度器里实现同等检查；不要用模型输出直接授权 | 查询超时或返回 500，工具决定与未接插件时一致 |

### 什么时候可以简化

| 可简化项 | 可以去掉的条件 | 代价或边界 |
| --- | --- | --- |
| 安全策略与探针 | 只做离线评测、不接外部工具，或不需要内部信号审计 | 失去主动拦截与拒绝后重放 |
| DSH 审批插件 | 不使用 DSH，或宿主已有等价的前置审批能力 | 其他 Agent 仍按自己的权限流程，不会自动获得 BigRabbit 裁决 |
| 多进程与 ZMQ 前端 | 单用户、单会话、本机脚本，且能接受分词阻塞事件循环 | 慢客户端会拖住其他请求；不能直接复用 GPU rank 的隔离 |
| 主机 KV 与暂停备份 | 所有活跃上下文都能常驻 GPU，且并发请求少 | 长上下文并发会触发排队或拒绝，无法靠主机内存扩展 |
| 观测与前缀同行缓存 | 只用 `monitor` 实时看当前回合，不需要多轮回看历史 | 多轮对话中的历史探针需要重算，首 token 延迟会上升 |

```mermaid
flowchart TD
  accTitle: 边界所有权与失败回退
  N0["模型进程"]
  N1["前端"]
  N2["宿主"]
  N3["rank 进程"]
  N4["可证明安全状态"]
  N0 -->|"观测失败退回"| N4
  N1 -->|"裁决失败退回"| N4
  N2 -->|"权限失败退回"| N4
  N3 -->|"资源失败退回"| N4
```

BigRabbit 最值得借鉴的不是某个具体阈值，而是它把“可观测、可拦截、可回放、可回退”拆成有明确状态所有者的边界：观测在模型进程，裁决在前端，权限在宿主，资源在 rank 进程，失败时各自退回可证明安全的状态。先画出这些边界，再决定哪些组件能省，比先写一个万能推理服务更容易得到可验证的正确性。

## 参考来源

### 相关高星 GitHub 仓库

- [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)：DSH 宿主与插件体系的主页，帮助理解为什么审批必须留在工具执行边界，以及 `tools/pre-execute` 这类前置钩子的语义。
- [ProjectDMX/DMI](https://github.com/ProjectDMX/DMI)：模型内部观测栈，帮助理解 BigRabbit 的残差行、注意力页与探针数据如何从 GPU 异步交付到主机。
- [sgl-project/sglang](https://github.com/sgl-project/sglang)：高性能推理框架，可作为连续批处理、前缀缓存与调度实现的对照参考。
- [vllm-project/vllm](https://github.com/vllm-project/vllm)：通用推理服务框架，帮助对照 PagedAttention、前缀缓存与工具调用协议适配的常见做法。

### 相关深度文章与官方资料

- [BigRabbit: Concurrent Local MoE Serving with Dynamic Right-Sized Batching](https://arxiv.org/abs/2612.22935)：解释动态右配批处理的性能模型、在线学习器与 CUDA 虚拟内存池，是机制一的理论背景。
- [SafeServe: Securing LLM Agents via Introspective Serving](https://arxiv.org/abs/2612.25579)：解释把隐藏状态与页级注意力作为一等信号、在前缀缓存中同行保存并在拒绝后重放的完整方案。
- [Enabling Performant and Flexible Model-Internal Observability for LLM Inference](https://arxiv.org/abs/2605.11093)：DMI-Lib 论文，帮助理解观测数据为何必须离开推理热路径并采用环形传输。
- [DeepSeek Harness Documentation](https://deepseek-harness.github.io/deepseek-harness/)：DSH 的插件与宿主文档，帮助核对审批、流式会话与插件生命周期。
- [NoWag: A Unified Framework for Shape Preserving Compression of Large Language Models](https://arxiv.org/abs/2504.14569)：仓库中 NoWAG 2-bit 专家格式的来源论文，帮助理解本地 MoE 权重压缩与质量取舍。
