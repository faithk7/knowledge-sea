---
slug: vllm-v1-token-scheduler-kv-cache
title: vLLM V1 源码导读：统一 Token 调度、分页 KV Cache 与进程边界
summary: 沿着一条流式 Chat 请求，拆解 vLLM V1 的 API 接入、EngineCore、Token 预算调度和分页 KV Cache，并提炼可迁移的最小实现契约。
topics:
- open-source
tags:
- architecture
- runtime
- kv-cache
- continuous-batching
- amd
language: zh
status: published
access: free
published_at: 2026-12-24T02:30:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/vllm-project/vllm
  references: []
  generated_at: 2026-12-24T02:07:06.842Z
---

## 核心结论

vLLM V1 的吞吐优势不只来自注意力内核，更来自三个**所有权边界**：API 进程负责协议与渲染，EngineCore 独占请求调度，GPU Worker 独占设备张量。调用层次可以很深，但 ==状态必须由唯一组件拥有==。

- **调度器只维护 token 进度**。请求不再被分成独立的 prefill 和 decode 阶段，而是用 `num_computed_tokens` 追赶待处理 token 数；分块 prefill、前缀缓存和投机解码共享同一个循环。
- **KV 资源在 forward 前预留**。Scheduler 先调用 `allocate_slots()`，成功后才把 `SchedulerOutput` 交给执行器；==没有块引用的请求不会进入模型前向==。
- **KV 不足时选择重算而不是换出**。抢占会释放块并把进度归零，重新入队后再计算；异步调度下还必须处理已经发起、尚未返回的 stale output。
- **跨进程协议传的是差分与请求标识**。Worker 缓存请求状态，Scheduler 只发送新增请求和本轮变化；这让调度器不必与 Worker 0 同进程，也让 TP 架构保持对称。

## 背景

设想一个多租户聊天服务：十多个客户端同时请求，一部分共享 8K 的系统提示词，一个请求附带 64K 文档，所有响应都开启流式返回。用户关心首 token 延迟、token 间延迟和输出完整性；系统还必须承受突发流量与长上下文对显存的挤压。

| 约束 | 直接后果 | 若按“一次请求一个缓冲区”实现 |
| --- | --- | --- |
| 请求长度动态变化 | KV 需求随生成持续增长 | 预留最大长度会浪费显存，增长时又会碎片化 |
| 长短请求混合 | 长 prefill 不能长期独占一步 | 短请求的 ITL 被拖长，GPU 利用率下降 |
| CPU 与 GPU 并行 | 分词、渲染、流式输出不能阻塞调度循环 | 小模型上 GPU 很快空闲，吞吐受 Python 侧限制 |
| 显存有硬上限 | 必须拒绝或抢占，不能无限排队 | OOM 或请求永久饥饿 |

```mermaid
classDiagram
  accTitle: 进程图的适用范围
  class N0["本文进程图"]
  class N1["Python frontend"]
  class N2["V1 Chat Completions"]
  class N3["Rust frontend"]
  class N4["Responses API"]
  class N5["多种执行器"]
  class N6["KV connector"]
  N0 ..> N1 : 聚焦 Python frontend
  N1 ..> N2 : V1 在线路径
  N3 ..> N0 : 改变边界位置
  N4 ..> N0 : 改变边界位置
  N5 ..> N0 : 改变边界位置
  N6 ..> N0 : 改变边界位置
```

本文以 2026-12-24 的 `main` 快照 `e4671562` 为源码基准，聚焦 Python frontend 的 V1 Chat Completions 在线路径。仓库也支持 Rust frontend、Responses API、多种执行器与 KV connector；它们会改变边界位置，不能把本文的进程图直接套到所有启动方式。

## 系统全景

三个客户端同时调用 `/v1/chat/completions`：A 使用共享系统提示词并开启流式，B 携带长文档，C 使用普通短请求。A 要在不阻塞 B 的前提下尽快拿到首 token，且每个 token 只能交付一次。下图只画这条主链路经过的进程与存储。

```mermaid
flowchart TD
    accTitle: 在线请求跨越的三个进程边界
    subgraph Client["客户端"]
        U([聊天客户端]):::entry
    end
    subgraph APIProc["API 进程"]
        API[协议与渲染]:::core
        FE[异步引擎前端]:::core
    end
    subgraph CoreProc["EngineCore 进程"]
        EC[调度循环]:::core
        SCH[预算调度]:::core
        KV[(分页 KV 池)]:::store
    end
    subgraph WorkerProc["GPU Worker 进程"]
        EX[执行与模型前向]:::async
        GPU[(GPU 显存)]:::store
    end
    U --> API --> FE
    FE -->|ZMQ| EC
    EC --> SCH
    SCH --> KV
    EC -->|调度差分| EX
    EX --> GPU
```

请求从左向右穿过 API 进程、EngineCore 进程和 Worker 进程。API 进程把 OpenAI 协议转换成 `EngineInput`，前端再把它编码成 `EngineCoreRequest`；EngineCore 把请求变成“本轮每个请求算多少 token”，Worker 才把逻辑 token 映射到 GPU 上的 KV 槽位。结果沿反方向返回，但不会把 Worker 的 GPU 张量直接交给 API 进程。

| 子系统 | 主要功能 | 核心组件 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 接入与协议 | 校验、渲染、JSON/SSE 转换 | `OpenAIServingChat`、`OnlineRenderer` | 客户端 | `ChatCompletionRequest` 到 `EngineInput` 或响应流 | 请求级解析器、HTTP 状态 | `vllm/entrypoints/openai/chat_completion/`、`vllm/renderers/online_renderer.py` |
| 前端运行时 | 异步提交、逐请求队列、输出组装 | `AsyncLLM`、`EngineCoreClient`、`OutputProcessor` | Serving | `EngineInput` 到 `RequestOutput` 流 | 输出队列、反分词器、请求状态 | `vllm/v1/engine/async_llm.py`、`core_client.py`、`output_processor.py` |
| 核心引擎 | 准入、预算、抢占、单步编排 | `EngineCore`、`Scheduler` | 前端客户端 | `EngineCoreRequest` 到 `SchedulerOutput` | waiting/running 队列、请求状态 | `vllm/v1/engine/core.py`、`vllm/v1/core/sched/scheduler.py` |
| KV 内存 | 查找、分配、共享、回收块 | `KVCacheManager`、`KVCacheCoordinator`、`BlockPool` | Scheduler | token 需求到块列表 | 块引用计数、哈希表、空闲队列 | `vllm/v1/core/kv_cache_manager.py`、`block_pool.py` |
| 执行层 | 广播、模型前向、采样 | `Executor`、`Worker`、`GPUModelRunner` | EngineCore | `SchedulerOutput` 到 `ModelRunnerOutput` | 请求缓存、输入张量、KV 张量 | `vllm/v1/executor/`、`vllm/v1/worker/gpu/model_runner.py` |

```mermaid
flowchart TD
  accTitle: 资源归属划分依据
  N0["API 进程"]
  N1["Scheduler"]
  N2["EngineCore"]
  N3["Worker"]
  N4["GPU 块表"]
  N5["输入缓冲"]
  N6["模型权重"]
  N0 -->|"独立于调度循环"| N1
  N1 -->|"forward 前判断块是否够用"| N2
  N3 -->|"写物理状态"| N4
  N3 -->|"写物理状态"| N5
  N3 -->|"写物理状态"| N6
```

这样划分的依据是资源归属，而不是文件目录。API 进程的渲染和流式输出可能很耗时，放在独立进程中才不会占住调度循环；Scheduler 必须能在 forward 前判断块是否够用，所以 KV 的逻辑所有权留在 EngineCore；GPU 的块表、输入缓冲和模型权重只能由对应 Worker 写，所以物理状态留在执行层。

| 合并边界 | 得到什么 | 失去什么 | 具体故障 |
| --- | --- | --- | --- |
| API 与 EngineCore 同进程 | 少一次序列化 | CPU 重活与调度循环共享 GIL | 长模板渲染时 GPU 步之间出现空泡 |
| Scheduler 与 Worker 共享请求对象 | 少一次差分传输 | 调度器必须理解 TP/PP 与设备缓冲 | 多卡复制请求状态，修改顺序难保证 |
| KV 分配塞进 Worker | 访问块表更直接 | Scheduler 无法在 forward 前做准入 | 先启动前向再发现显存不足 |

## 核心组件逐一拆解

下面按四个子系统展开。每个组件都回答三个问题：输入从哪里来，谁有权写状态，失败时由谁接手。

### 子系统一：接入与协议适配

这一层只做协议适配和模型输入渲染，不参与 token 预算，也不直接触碰 KV 块。它把“OpenAI 请求长什么样”与“引擎需要什么”分开。

```mermaid
flowchart TD
    accTitle: Chat 请求进入引擎前如何分流
    R([Chat 请求]):::entry --> V{模型与参数}:::core
    V -->|无效| E[返回错误]:::danger
    V -->|有效| RN[[渲染与分词]]:::core
    RN --> S{是否流式}:::warn
    S -->|是| SSE[SSE 生成器]:::ok
    S -->|否| JSON[完整响应]:::ok
```

图里的分流发生在 HTTP 层：模型名、消息和采样参数先校验，再由 `OnlineRenderer` 渲染成 `EngineInput`。只有异步生成器才进入 `StreamingResponse`，普通对象走 `JSONResponse`。校验失败不会创建引擎请求，也不会占用 KV。

#### 组件：API Serving 与 OnlineRenderer

`OpenAIServingChat.create_chat_completion()` 的返回值有三种：`ErrorResponse`、完整的 `ChatCompletionResponse`，或一个产出 chunk 的异步生成器。路由函数只根据类型选择 JSON 或 SSE，不解释 token，也不决定何时结束。

| 用法 | 触发条件 | 调用入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- | --- |
| 非流式 | `stream=false` | `_create_chat_completion()` | 完整 messages 与采样参数 | 一次性返回完整 assistant 消息 | 渲染失败在 JSON 响应中返回错误 |
| 流式 | `stream=true` | 同一入口返回生成器 | 同上 | 每个增量成为 `data:` 事件 | 首字节后只能发流内错误并结束 |
| 取消 | 客户端断开 | `AsyncLLM.generate()` 捕获取消 | 请求标识 | 向 EngineCore 发送 abort | 已建立流时不再尝试修改状态码 |

```python
# vllm/entrypoints/openai/chat_completion/api_router.py
# create_chat_completion，节选；注释为讲解补充
async def create_chat_completion(request: ChatCompletionRequest, raw_request: Request):
    metrics_header_format = raw_request.headers.get(
        ENDPOINT_LOAD_METRICS_FORMAT_HEADER_LABEL, ""
    )
    handler = chat(raw_request)
    if handler is None:
        raise NotImplementedError("The model does not support Chat Completions API")

    generator = await handler.create_chat_completion(request, raw_request)

    # 渲染或校验失败发生在建立流之前，仍能保留 HTTP 状态码。
    if isinstance(generator, ErrorResponse):
        return JSONResponse(
            content=generator.model_dump(), status_code=generator.error.code
        )

    elif isinstance(generator, ChatCompletionResponse):
        return JSONResponse(
            content=generator.model_dump(),
            headers=metrics_header(metrics_header_format),
        )

    args = getattr(raw_request.app.state, "args", None)
    keep_alive_interval = getattr(args, "sse_keep_alive_interval", 0)
    # 只有异步生成器才进入 SSE；此时状态码已经发出。
    return StreamingResponse(
        content=with_sse_keep_alive(generator, float(keep_alive_interval)),
        media_type="text/event-stream",
    )
```

```mermaid
flowchart TD
  accTitle: 协议错误与空消息的边界
  N0["路由层"]
  N1["messages 非空检查"]
  N2["渲染器"]
  N3["StreamingResponse"]
  N4["生成器"]
  N5["错误事件"]
  N6["空消息"]
  N7["4xx"]
  N0 -->|"进入渲染前检查"| N1
  N1 -->|"messages 非空"| N2
  N1 -->|"空消息拦截"| N6
  N2 -->|"返回"| N3
  N3 -->|"交给生成器"| N4
  N3 -->|"无法改成 4xx"| N7
  N4 -->|"产出错误并终止流"| N5
```

这段代码守住的边界是：**协议错误在响应头发出前处理**。一旦返回 `StreamingResponse`，路由层无法再把异常改成 4xx，只能由生成器产出错误事件并终止流。`create_chat_completion` 在进入 `_create_chat_completion` 前还检查 `messages` 非空，因此空消息不会走到渲染器。

**设计与实践（组件）**

- **核心设计**：Serving 是协议适配器，`OnlineRenderer` 是模型输入适配器；两者都不持有调度状态。
- **不变量**：流式响应建立后，错误只能作为流内事件；取消必须映射为 abort，而不是只丢弃本地生成器。
- **防止的故障**：无效消息进入调度、非流式对象被误包成 SSE、客户端断开后请求继续占 KV。
- **可迁移实践**：多协议入口保留一个中性输入层。适用条件是协议多、模型模板多；代价是多一次对象转换；只接单一 SDK 时可直接调用引擎。最小契约是错误类型明确、取消可传播。
- **边界测试**：提交 `messages=[]`，断言引擎请求数不增加且返回校验错误；在收到首个 delta 后断开，断言只触发一次 abort。

**设计与实践（子系统）**

- **分工**：Serving 决定响应形态，Renderer 决定模型输入形态，EngineClient 负责异步执行；三者共享同一个 request ID。
- **共同保证**：模型相关的 chat template 与解析器留在 API 侧，EngineCore 只看到 token 与采样参数。
- **取舍**：渲染和多模态预处理可能很重，放在 API 进程能与 GPU 执行重叠，但需要更多 CPU 核与进程间拷贝。
- **可迁移实践**：把“协议 schema”与“模型 prompt 模板”拆成两层。测试用两套 chat template 发送同一 messages，预期 token 数随模板变化而调度路径不变。

### 子系统二：前端运行时

前端运行时把“一个 HTTP 请求”变成“一个可等待的输出流”。它既维护请求级队列，也负责把 EngineCore 的增量输出变成 `RequestOutput`，但不决定请求何时被调度。

```mermaid
classDiagram
    accTitle: 前端、客户端与核心之间的类型依赖
    class AsyncLLM {
        +generate()
        +abort()
    }
    class EngineCoreClient {
        <<abstract>>
        +add_request()
        +get_output()
        +add_request_async()
        +get_output_async()
    }
    class AsyncMPClient
    class InprocClient
    class EngineCore {
        +step()
        +run_busy_loop()
    }
    class SchedulerInterface {
        <<interface>>
        +schedule()
        +update_from_output()
    }
    class Scheduler
    class OutputProcessor {
        +process_outputs()
    }
    AsyncLLM *-- EngineCoreClient
    AsyncLLM *-- OutputProcessor
    EngineCoreClient <|-- AsyncMPClient
    EngineCoreClient <|-- InprocClient
    AsyncMPClient ..> EngineCore : ZMQ
    InprocClient *-- EngineCore
    EngineCore *-- SchedulerInterface
    SchedulerInterface <|.. Scheduler
```

图中 `AsyncLLM` 组合 `EngineCoreClient` 与 `OutputProcessor`，对应 `async_llm.py` 的 `self.engine_core` 和 `self.output_processor`。`AsyncMPClient` 用 ZMQ 连接独立 EngineCore，`InprocClient` 直接持有同进程的 `EngineCore`；两者实现同一个客户端抽象，但同步与异步方法集不同。`EngineCore` 只依赖 `SchedulerInterface`，因此调度策略可替换。

类型系统保证 `schedule()` 与 `update_from_output()` 的签名，保证 `AsyncLLM` 面对的是异步客户端接口；它不保证“每个 request ID 只交付一次”或“abort 后不会再收到输出”。后者由 `OutputProcessor` 的请求状态和运行时检查完成。

#### 组件：AsyncLLM、EngineCoreClient 与 OutputProcessor

```mermaid
sequenceDiagram
  accTitle: generate() 的输出与取消路径
  participant N0 as "AsyncLLM.generate()"
  participant N1 as "add_request()"
  participant N2 as "collector"
  participant N3 as "output_handler"
  participant N4 as "EngineCore"
  participant N5 as "请求队列"
  participant N6 as "abort"
  participant N7 as "EngineDeadError"
  N0 ->> N1 : 调用 add_request()
  N1 ->> N0 : 返回 collector
  N0 ->> N2 : 拿到 collector
  N3 ->> N4 : 从 EngineCore 拉取批次
  N3 ->> N5 : 按 request_id 分发
  N5 ->> N0 : 循环取出 RequestOutput
  N0 ->> N6 : 取消且引擎存活
  N6 ->> N4 : 发送 abort
  N0 ->> N7 : 引擎死亡直接抛出
```

`AsyncLLM.generate()` 先调用 `add_request()`，拿到一个请求级 collector，再循环取出 `RequestOutput`。后台 `output_handler` 从 EngineCore 拉取批次，按 `request_id` 分发到对应队列。客户端取消时，`generate()` 捕获 `CancelledError` 并发送 abort；如果引擎已经死亡，则直接抛出 `EngineDeadError`，不再尝试 abort。

```python
# vllm/v1/engine/async_llm.py
# AsyncLLM.generate，节选；注释已翻译并补充
q = await self.add_request(
    request_id, prompt, sampling_params, lora_request=lora_request
)

finished = False
while not finished:
    # 队列为空才等待；已有输出时避免一次不必要的任务切换。
    out = q.get_nowait() or await q.get()
    assert isinstance(out, RequestOutput)
    finished = out.finished
    if out is not STREAM_FINISHED:
        yield out

except (asyncio.CancelledError, GeneratorExit):
    # 客户端断开时不能只停掉生成器，还要释放引擎侧请求与 KV。
    if q is not None:
        await self.abort(q.request_id, internal=True)
    raise
except EngineDeadError:
    # 引擎已死亡，再发 abort 没有意义，直接向上传播。
    raise
```

这段逻辑把“请求级等待”和“引擎级执行”解耦：`generate()` 只阻塞在自己的队列上，EngineCore 可以继续推进其他请求。终止条件由 `RequestOutput.finished` 驱动；停止字符串由输出处理器检查，必要时再通过 `reqs_to_abort` 反向 abort。

**设计与实践（组件）**

- **核心设计**：每个请求一个 collector，一个后台输出循环负责分发；前端不共享 EngineCore 的 `Request` 对象。
- **不变量**：输出只进入对应请求队列；终止输出只能出现一次；取消后迟到的输出不得再次交付。
- **防止的故障**：输出串台、流式 token 丢失、重复终止、客户端断开后请求继续占用块。
- **可迁移实践**：用“请求 ID + 单向队列”连接控制面与执行面。适用条件是并发流式请求；代价是额外的队列与生命周期管理；单请求 CLI 可直接 await 一次调用。最小契约是 ID 唯一、abort 幂等、终态唯一。
- **边界测试**：取消后让执行端再返回一个迟到 token，断言该 token 不进入用户流；重复调用 abort，断言不会重复释放资源。

**设计与实践（子系统）**

- **分工**：`AsyncLLM` 负责提交与消费，`EngineCoreClient` 负责搬运，`OutputProcessor` 负责把核心增量变成可交付文本。
- **共同保证**：一个请求在前端只有一个 collector，在核心只有一个 `Request`；两端靠请求 ID 与增量消息同步。
- **取舍**：多进程拆分让 CPU 工作与 GPU 执行重叠，代价是 ZMQ 序列化与输出乱序风险；离线单进程仍可用 `InprocClient` 简化部署。
- **可迁移实践**：把逐请求状态留在前端，把调度状态留在核心。测试在请求 A 与 B 之间交替返回 token，断言两个流各自有序且终态只出现一次。

### 子系统三：核心引擎

核心引擎负责把“有一批请求”变成“这一轮 GPU 要算什么”。它由 `EngineCore` 的单步循环、`Scheduler` 的准入与状态机、以及 `KVCacheManager` 的块账本组成。

```mermaid
flowchart TD
    accTitle: EngineCore 单步如何串起调度与回收
    L([忙碌循环]):::entry --> S[按预算调度]:::core
    S --> C{有 token 可算}:::warn
    C -->|否| I([等待新请求]):::ok
    C -->|是| X[[执行模型前向]]:::async
    X --> U[采样并回写结果]:::core
    U --> F[释放完成请求的 KV]:::store
    F --> L
    S -.->|预留块| K[(分页 KV 池)]:::store
```

每一步先调度，再把 `SchedulerOutput` 交给执行器；如果没有可计算的 token，本次不启动模型。模型返回后，`Scheduler.update_from_output()` 追加 token、检查停止条件，并释放已完成请求的块。`Scheduler` 是唯一有权修改请求状态与逻辑块归属的组件。

#### 组件：EngineCore 与 Scheduler

```mermaid
sequenceDiagram
  accTitle: EngineCore.step 如何把调度与执行委托给其他组件
  participant N0 as "EngineCore.step()"
  participant N1 as "Scheduler"
  participant N2 as "model_executor"
  participant N3 as "停止判断"
  N0 ->> N1 : 调用 schedule()
  N0 ->> N2 : 提交 execute_model()
  N0 ->> N1 : 吸收 update 结果
  N1 ->> N3 : 内部停止判断
```

`EngineCore.step()` 只做三件事：调用 `scheduler.schedule()`，通过 `model_executor.execute_model()` 提交，再用 `scheduler.update_from_output()` 吸收结果。它不解析聊天消息，也不决定某个 token 是否该停止；停止判断在 Scheduler 内部完成。

| 用法 | 触发 | 关键输入 | 输出或状态变化 |
| --- | --- | --- | --- |
| 调度 | 有未完成请求 | waiting/running 队列、token 预算、KV 余量 | `SchedulerOutput`，部分请求进入 running |
| 更新 | 模型返回 | `ModelRunnerOutput`、采样 token | 请求进度增加，可能进入 finished |
| 取消 | 前端 abort | 请求 ID | 请求标记结束，块在安全时点释放 |

```python
# vllm/v1/engine/core.py
# EngineCore.step，节选；注释已翻译并补充
def step(self) -> tuple[dict[int, EngineCoreOutputs], bool]:
    # 没有未完成请求时不启动模型，忙碌循环可以去等新请求。
    if not self.scheduler.has_requests():
        return {}, False

    scheduler_output = self.scheduler.schedule(self._should_throttle_prefills())
    if scheduler_output.total_num_scheduled_tokens > 0:
        self.num_executed_steps += 1

    # 非阻塞提交，随后才等待结果；这给输入处理与采样留出重叠窗口。
    future = self.model_executor.execute_model(scheduler_output, non_block=True)
    grammar_output = self.scheduler.get_grammar_bitmask(scheduler_output)
    model_output = self._wait_for_output(future)

    # 模型执行期间到达的 abort 必须在更新请求状态前处理。
    self._process_aborts_queue()
    engine_core_outputs = self.scheduler.update_from_output(
        scheduler_output, model_output
    )
    return engine_core_outputs, scheduler_output.total_num_scheduled_tokens > 0
```

```mermaid
flowchart TD
  accTitle: abort 如何在提交与返回之间生效
  N0["non_block 提交"]
  N1["_wait_for_output()"]
  N2["abort"]
  N3["update_from_output()"]
  N4["已在 GPU 执行的请求"]
  N5["后续输出"]
  N0 -->|"拆分等待"| N1
  N0 -->|"返回前到达"| N2
  N1 -->|"等待 future 完成"| N3
  N2 -->|"先于输出处理"| N3
  N3 -->|"标记结束"| N4
  N4 -->|"忽略或清理"| N5
```

`non_block=True` 不是异步取消，而是把“提交”和“等待”拆开；`_wait_for_output()` 仍会等待 future 完成。提交后、返回前到达的 abort 会在 `update_from_output()` 之前被处理，因此一个已经在 GPU 上执行的请求也可能被标记为结束；后续输出会被忽略或转为清理。

**设计与实践（组件）**

- **核心设计**：一次 `step()` 对应一次模型前向；调度结果自带本轮全部 token 预算与块信息。
- **不变量**：`total_num_scheduled_tokens` 为 0 时不执行模型；调度成功后先推进 `num_computed_tokens`，再在输出阶段核对在途 token。
- **防止的故障**：无块请求被送入前向、模型结果没有回写、abort 与完成状态互相覆盖。
- **可迁移实践**：把“提交工作”和“提交状态”放进同一个单步事务。适用条件是执行器可能并行或异步；代价是要维护 in-flight 计数；同步执行器可简化成一次函数调用。最小契约是调度结果自包含、更新操作幂等。
- **边界测试**：让 `schedule()` 返回 0 个 token，断言执行器没有被调用；让执行器抛错，断言本轮不会产生“成功”输出。

#### 组件：KVCacheManager 与 BlockPool

`KVCacheManager` 把“请求还需要多少 token”换算成块，并维护请求到块列表的映射。`KVCacheCoordinator` 处理多组 KV cache 的命中与分配，`BlockPool` 维护物理块、引用计数、哈希索引与空闲队列。

```mermaid
classDiagram
    accTitle: KV 逻辑块与物理池的所有权关系
    class Scheduler
    class KVCacheManager {
        +get_computed_blocks()
        +allocate_slots()
        +free()
    }
    class KVCacheCoordinator {
        +find_longest_cache_hit()
        +allocate_new_computed_blocks()
    }
    class SingleTypeKVCacheManager {
        +allocate_new_blocks()
        +cache_blocks()
    }
    class BlockPool {
        +get_new_blocks()
        +free_blocks()
        +cache_full_blocks()
    }
    class KVCacheBlock {
        +block_id
        +ref_cnt
        +block_hash
    }
    Scheduler *-- KVCacheManager
    KVCacheManager *-- KVCacheCoordinator
    KVCacheCoordinator *-- SingleTypeKVCacheManager
    KVCacheCoordinator *-- BlockPool
    BlockPool *-- KVCacheBlock
```

`Scheduler` 持有 manager，manager 持有 coordinator 与物理池；`KVCacheBlock` 的 `ref_cnt` 和 `block_hash` 决定它能否被回收或复用。请求的块表是逻辑视图，GPU 上的 KV 张量是物理视图，二者通过 `block_id` 对应。组合关系表示生命周期绑定，不表示调度器可以直接改物理张量。

| 操作 | 触发 | 关键动作 | 可观察结果 |
| --- | --- | --- | --- |
| 命中 | 新请求前缀与缓存匹配 | 查链式哈希、`touch()` 增加引用 | 已计算 token 数增加，少算一段 |
| 分配 | 需要新槽位 | 从空闲队列取块，必要时逐出缓存块 | 请求获得新块，块引用变为 1 |
| 发布 | 块写满 | 计算块哈希并加入缓存映射 | 后续相同前缀可以命中 |
| 释放 | 请求完成或抢占 | 引用减一，按缓存状态放回队列 | 只有引用为 0 的块可被重新分配 |

```python
# vllm/v1/core/block_pool.py
# BlockPool.free_blocks，节选；注释已翻译并补充
def free_blocks(self, ordered_blocks: Iterable[KVCacheBlock]) -> None:
    blocks_to_evict_last = []
    blocks_to_evict_first = []
    for block in ordered_blocks:
        if block.is_null:
            continue
        block.ref_cnt -= 1
        if block.ref_cnt == 0:
            if block.block_hash is None or not self.enable_caching:
                # 未缓存的块优先复用，保留更好的 GPU 局部性。
                blocks_to_evict_first.append(block)
            else:
                # 已缓存的块放到队尾，按 LRU 顺序淘汰。
                blocks_to_evict_last.append(block)

    self.free_block_queue.prepend_n(blocks_to_evict_first)
    self.free_block_queue.append_n(blocks_to_evict_last)
```

这段代码守住的账本规则是：**释放只减引用，不直接删除数据**。只要其他请求还引用同一个前缀块，`ref_cnt` 就不会归零；只有最后一个使用者释放后，块才回到空闲队列。缓存块与未缓存块进入队列的位置不同，分别服务于“尽快复用”和“尽量晚淘汰”。

**设计与实践（组件）**

- **核心设计**：逻辑块表与物理块池分离；哈希只标识完整块，引用计数决定回收时机。
- **不变量**：任何被请求持有的块都有非零引用；缓存哈希只指向完整块；释放必须先减引用。
- **防止的故障**：一个请求释放时把另一个请求仍在读的前缀块交给新请求，造成内容串写或结果错误。
- **可迁移实践**：内容寻址缓存配合引用计数。适用条件是存在大量共享前缀；代价是哈希计算与元数据内存；前缀不共享时可退回简单空闲链表。最小契约是“命中先 touch，释放只减引用”。
- **边界测试**：两个请求共享前缀后释放其中一个，断言另一个仍能读到原块；再分配超过空闲数的块，断言只有引用为 0 的块被逐出。

**设计与实践（子系统）**

- **分工**：EngineCore 推进单步，Scheduler 决定谁运行与谁被抢占，KV manager 只负责把块账本算对。
- **共同保证**：==每次 forward 使用的逻辑块都已在调度阶段预留==，Worker 不需要临时向调度器“借”显存。
- **取舍**：统一 token 预算让 prefill/decode 混合更简单，但抢占、异步输出和 KV 分配会相互影响；把分配封装在独立 manager 中，便于替换策略。
- **可迁移实践**：把资源所有权放在调度器，把分配算法封装在资源池。测试构造小容量池，连续调度三个请求，断言至少一个被抢占且没有任何块同时属于两个活跃请求。

### 子系统四：执行层

执行层把 `SchedulerOutput` 变成 `ModelRunnerOutput`。`Executor` 负责选择单进程或多进程执行，`Worker` 负责设备与模型生命周期，`GPUModelRunner` 负责输入准备、KV 写入和采样。

```mermaid
sequenceDiagram
    accTitle: 一个调度结果如何变成模型输出
    participant EC as EngineCore
    participant EX as Executor
    participant W as Worker
    participant MR as ModelRunner
    participant KV as 分页 KV
    EC->>EX: 提交调度差分
    EX->>W: 广播输入
    W->>MR: execute_model
    MR->>KV: 写入新 token 的 KV
    MR-->>W: 采样结果与统计
    W-->>EX: 汇总结果
    EX-->>EC: Future 完成
```

Worker 不决定请求是否完成；它只按调度结果更新自己的请求缓存、写 KV、运行前向并返回采样 token。`Executor` 隐藏了单卡与 TP/PP 的差异，因此 EngineCore 看到的都是同一个 `execute_model()` 接口。只有 Scheduler 能根据返回 token 和停止条件结束请求。

#### 组件：Executor、Worker 与 GPUModelRunner

```mermaid
flowchart TD
  accTitle: execute_model 如何更新本地状态
  N0["execute_model()"]
  N1["KV 传输"]
  N2["finish_requests()"]
  N3["free_states()"]
  N4["add_requests()"]
  N5["更新已有请求"]
  N6["Worker 缓存"]
  N7["本轮差分"]
  N0 -->|"先处理抢占 KV"| N1
  N1 -->|"结束旧请求"| N2
  N2 -->|"释放状态"| N3
  N3 -->|"加入新请求"| N4
  N4 -->|"更新已有请求"| N5
  N0 -->|"缓存本地状态"| N6
  N7 -->|"只接收差分"| N0
```

`GPUModelRunner.execute_model()` 先处理抢占产生的 KV 传输，再按“结束旧请求、释放状态、加入新请求、更新已有请求”的顺序修改本地状态。它把请求元数据、输入张量、block table 和采样器状态都缓存在 Worker 侧，只接收本轮的差分。

```python
# vllm/v1/worker/gpu/model_runner.py
# GPUModelRunner.execute_model，节选；注释已翻译并补充
def execute_model(self, scheduler_output: SchedulerOutput, ...):
    # 先清理仍可能读取旧页的传输，避免本轮复用尚未安全释放的块。
    self.kv_connector.handle_preemptions(scheduler_output)
    if not dummy_run:
        self.draft_tokens_handler.begin_step(scheduler_output)
        # 顺序不能反：先结束并释放旧状态，再安装或更新请求。
        self.finish_requests(scheduler_output)
        self.free_states(scheduler_output)
        self.add_requests(scheduler_output)
        self.update_requests(scheduler_output)
        self.block_tables.apply_staged_writes()

        if scheduler_output.total_num_scheduled_tokens == 0:
            # 空步也要走 connector 的收尾，但不执行模型前向。
            empty_output = self.kv_connector.no_forward(scheduler_output)
            return self.kv_connector.add_kv_checksums(empty_output)
```

```mermaid
flowchart TD
  accTitle: 如何避免遗留状态与半更新
  N0["finish_requests()"]
  N1["free_states()"]
  N2["add_requests()"]
  N3["同 ID 恢复请求"]
  N4["遗留 block table 或输入位置"]
  N5["apply_staged_writes"]
  N6["设备侧"]
  N7["前向读取"]
  N0 -->|"先于 add_requests"| N2
  N1 -->|"先于 add_requests"| N2
  N2 -->|"顺序错误时"| N3
  N3 -->|"可能看到遗留"| N4
  N2 -->|"再调用"| N5
  N5 -->|"一次性落到设备侧"| N6
  N6 -->|"避免半更新读取"| N7
```

顺序是这里最重要的约束：`finish_requests()` 和 `free_states()` 必须在 `add_requests()` 之前。否则一个刚被抢占、随后又以相同 ID 恢复的请求，可能看到上一轮遗留的 block table 或输入位置。`apply_staged_writes()` 再把 block table 的变更一次性落到设备侧，避免半更新状态被前向读取。

**设计与实践（组件）**

- **核心设计**：执行层持有请求缓存与设备张量，调度层只发送新增请求和差分。
- **不变量**：同一 request ID 的旧状态先释放，新状态再安装；空步不运行模型；输出顺序由输入批次决定。
- **防止的故障**：抢占后恢复仍使用旧块表、请求 ID 复用导致状态串台、空步错误地采样。
- **可迁移实践**：把数据面状态下沉到执行器，控制面只发差分。适用条件是跨进程或跨设备执行；代价是协议要支持版本与删除；单进程小系统可每次发全量请求。最小契约是更新有序、删除显式、请求 ID 不复用。
- **边界测试**：让请求被抢占后以同一 ID 重新调度，断言 Worker 收到“删除旧状态”再收到“新增请求”；空步时断言采样器未被调用。

**设计与实践（子系统）**

- **分工**：Executor 管进程与广播，Worker 管设备和模型，ModelRunner 管输入准备与采样；EngineCore 只面对 Executor。
- **共同保证**：给定同一份 `SchedulerOutput`，执行层产生确定的 token 批次；调度器不需要知道 TP/PP 细节。
- **取舍**：请求缓存减少 IPC 数据量，也让 Worker 变成有状态组件；状态更新顺序与请求生命周期必须严格匹配。
- **可迁移实践**：控制面与数据面分离，执行器负责把控制指令变成设备操作。测试模拟两个 Worker，向它们发送相同差分，断言输出批次顺序一致；让一个 Worker 失败，断言错误经 Executor 传回 EngineCore。

## 核心运行链路

继续用前面的三个客户端。下面先看 A 的流式成功路径，再看 B 在显存压力下如何被抢占并恢复。所有链路都从真实入口出发，终点是客户端可见的响应或错误。

### 场景一：启动时先确定 KV 容量

```mermaid
sequenceDiagram
    accTitle: 启动时 KV 容量如何确定
    participant FE as AsyncLLM
    participant EC as EngineCore
    participant EX as Executor
    participant W as GPU Worker
    participant S as Scheduler
    FE->>EC: 启动引擎
    EC->>EX: 初始化执行器
    EC->>W: 查询 KV 层规格
    W-->>EC: 层配置与布局
    EC->>W: 显存剖析
    W-->>EC: 可用显存
    EC->>EC: 规划块数与布局
    EC->>S: 用 KVCacheConfig 构造
    EC->>W: 初始化 KV Cache
```

容量规划发生在接收请求之前。EngineCore 先向执行器查询模型各层的 KV 规格，再通过显存剖析得到可用于 KV 的空间，最后调用 `plan_kv_cache()` 生成调度器与 Worker 共用的配置。`num_gpu_blocks` 写入 `VllmConfig` 后，Scheduler 才知道自己最多能分配多少块。

```python
# vllm/v1/engine/core.py
# EngineCore._initialize_kv_caches，节选；注释已翻译并补充
layer_configs = self.model_executor.get_kv_cache_layer_configs()
available_gpu_memory = self.model_executor.determine_available_memory()

scheduler_kv_cache_config, worker_configs = plan_kv_cache(
    vllm_config, layer_configs, available_gpu_memory, global_kv_cache_groups
)

# 这个数字是后续所有请求共享的全局容量，不是单请求配额。
vllm_config.cache_config.num_gpu_blocks = scheduler_kv_cache_config.num_blocks

if kv_cache_groups:
    # 不同 KV group 的块大小可能不同，取可前缀缓存组的最小值作为统一块大小。
    participating = [
        g.block_size for g in kv_cache_groups if g.prefix_cacheable
    ]
    vllm_config.cache_config.block_size = min(participating)

vllm_config.validate_block_size()
```

若 KV 初始化抛错，构造路径会尝试 `self.model_executor.shutdown()` 再重抛，避免已加载的模型与 Worker 泄漏。多进程启动时，前端还会观察启动握手与子进程状态；初始化阶段死亡会转成启动失败，而不是让请求永远等待。

### 场景二：请求进入与单步执行

```mermaid
sequenceDiagram
    accTitle: 在线请求提交与一次模型执行
    box 客户端与 API 进程
        participant C as 客户端
        participant A as Chat 接口
        participant L as AsyncLLM
        participant CL as 异步客户端
    end
    box EngineCore 进程
        participant E as EngineCore 调度
    end
    participant W as GPU Worker
    C->>A: 提交流式请求
    A->>L: 渲染并调用 generate
    L->>CL: add_request_async
    CL->>E: ZMQ 发送 EngineCoreRequest
    E->>E: 调度并预留 KV
    E->>W: 调度差分
    W-->>E: ModelRunnerOutput
    E-->>CL: EngineCoreOutputs
    CL-->>L: 输出到请求队列
    L-->>A: RequestOutput
    A-->>C: SSE delta
```

这条链路的提交点是 `Scheduler.schedule()`：它返回的 `SchedulerOutput` 已经包含本轮 token 数和块信息，EngineCore 才能调用执行器。Worker 返回后，`update_from_output()` 才把新 token 追加到请求并判断是否结束。API 进程收到的不是共享 `Request`，而是按 `client_index` 归属的 `EngineCoreOutputs`。

```python
# vllm/v1/core/sched/output.py
# SchedulerOutput，节选；注释已翻译并补充
@dataclass
class SchedulerOutput:
    # 新安装到 Worker 的请求：首次准入、抢占后恢复、流式续写。
    scheduled_new_reqs: list[NewRequestData]
    # 已缓存的请求只发送差分，避免每一步重发完整 prompt。
    scheduled_cached_reqs: CachedRequestData

    # req_id 到本轮要计算的 token 数，总和就是本次前向的工作量。
    num_scheduled_tokens: dict[str, int]
    total_num_scheduled_tokens: int

    # 本轮需要运行的投机 token、编码器输入和已完成请求。
    scheduled_spec_decode_tokens: dict[str, list[int]]
    scheduled_encoder_inputs: dict[str, list[int]]
    finished_req_ids: set[str]
```

```mermaid
flowchart TD
  accTitle: Worker 如何执行单步调度
  N0["调度结构"]
  N1["新请求"]
  N2["差分"]
  N3["本轮工作量"]
  N4["旧状态释放"]
  N5["Worker"]
  N0 -->|"提供新请求字段"| N1
  N0 -->|"提供状态差分"| N2
  N0 -->|"汇总 token 数"| N3
  N0 -->|"给出 finished_req_ids"| N4
  N1 -->|"安装状态"| N5
  N2 -->|"更新状态"| N5
  N3 -->|"限定本轮预算"| N5
  N4 -->|"释放旧状态"| N5
```

这份结构同时是协议和状态快照。`num_scheduled_tokens` 的总和决定本次前向的 token 预算；`scheduled_new_reqs` 与 `scheduled_cached_reqs` 决定 Worker 要安装还是更新状态；`finished_req_ids` 决定哪些旧状态可以释放。把“新请求”“差分”“本轮工作量”分开，Worker 才能在不理解调度策略的情况下执行。

### 场景三：流式输出、停止与取消

```mermaid
sequenceDiagram
    accTitle: 增量 token 如何变成 SSE 事件
    participant E as EngineCore
    participant C as 前端客户端
    participant OP as 输出处理器
    participant CH as 流式解析器
    participant S as Chat 接口
    participant U as 客户端
    E-->>C: EngineCoreOutputs
    C->>OP: 按请求取出增量
    OP->>OP: 反分词并检查停止条件
    OP-->>CH: RequestOutput
    CH->>S: content 或 tool delta
    S-->>U: SSE data
    U--x S: 断开连接
    S->>E: abort 请求
```

EngineCore 只产出 token ID 与 finish reason，不产出 SSE 文本。`OutputProcessor` 负责增量反分词、停止字符串检查和请求状态更新；`ChatStreamProcessor` 再把文本或工具参数增量解析成 API delta。若停止字符串跨 token 命中，输出处理器会把请求放入 `reqs_to_abort`，由后台循环再向 EngineCore 发 abort。

```python
# vllm/v1/engine/async_llm.py
# AsyncLLM._run_output_handler，节选；注释已翻译并补充
outputs = await engine_core.get_output_async()
engine_core_outputs = outputs.outputs
for start in range(0, len(engine_core_outputs), chunk_size):
    outputs_slice = engine_core_outputs[start:start + chunk_size]
    processed_outputs = output_processor.process_outputs(
        outputs_slice, outputs.timestamp, iteration_stats
    )
    # 停止字符串可能跨 chunk 命中，需要在下一轮调度前撤销请求。
    if processed_outputs.reqs_to_abort:
        await engine_core.abort_requests_async(processed_outputs.reqs_to_abort)
    if end < len(engine_core_outputs):
        await asyncio.sleep(0)
```

分块处理是为了避免一次输出处理长时间占住事件循环；`await asyncio.sleep(0)` 在块之间让出执行权。取消路径与停止字符串路径最终都落到 abort，但责任方不同：前者由客户端断开触发，后者由输出处理器根据解码结果触发。::warning[进入 SSE 后不能再修改 HTTP 状态码，错误只能作为流内事件交付]

### 场景四：KV 不足时的抢占与恢复

```mermaid
sequenceDiagram
    accTitle: KV 不足时如何抢占并重算
    participant S as 调度器
    participant K as KV 管理器
    participant R as 运行队列
    participant Q as 等待队列
    participant W as Worker
    S->>K: allocate_slots
    K-->>S: 返回 None
    S->>R: 选择牺牲请求
    S->>K: 释放其块
    S->>Q: 放回等待队列
    S->>S: 重试本轮调度
    S->>W: 重算前缀并推进
    W-->>S: 新 token
```

`allocate_slots()` 失败后，Scheduler 按策略选择运行队列中的请求：FCFS 取最后准入者，Priority 取最低优先级、再取较晚到达者。抢占会释放该请求的块、重置计算进度并把它放回等待队列；后续重新准入时通常从头重算，前缀缓存或外部 KV connector 可以恢复一部分进度。

```python
# vllm/v1/core/sched/scheduler.py
# Scheduler.update_from_output，节选；注释已翻译并补充
for req_id, num_tokens_scheduled in num_scheduled_tokens.items():
    request = self.requests.get(req_id)
    output_is_stale = False
    if request is not None:
        request.num_in_flight_tokens -= num_tokens_scheduled
        if request.num_stale_output_tokens > 0:
            # 这些 token 来自被抢占前发起的执行，只能消耗计数，不能重复推进请求。
            output_is_stale = True
            request.num_stale_output_tokens -= num_tokens_scheduled
            assert request.num_stale_output_tokens >= 0

    # 请求在模型执行期间被 abort 时，迟到的输出直接跳过。
    if request is None or request.is_finished():
        continue
    if output_is_stale and request.drop_stale_output:
        continue
```

```mermaid
flowchart TD
  accTitle: 何时丢弃过期输出
  N0["普通抢占"]
  N1["在途输出"]
  N2["stale_output_tokens"]
  N3["同一 step 重置并恢复"]
  N4["KV 交接要求丢弃"]
  N5["drop_stale_output"]
  N6["整段跳过"]
  N0 -->|"输出仍可能返回"| N1
  N1 -->|"跟踪在途输出"| N2
  N0 -->|"不置真"| N5
  N3 -->|"置为真"| N5
  N4 -->|"要求丢弃"| N5
  N5 -->|"整段跳过"| N6
```

这里有两个不同的失败边界。普通抢占下，已经发起的输出仍可能返回；代码用 `num_stale_output_tokens` 跟踪它们，避免重复推进进度。只有在同一 step 内重置并恢复、或 KV 交接要求丢弃时，才把 `drop_stale_output` 设为真，整段跳过。该行为由 `tests/v1/core/test_async_scheduler.py` 中的 `test_kv_pressure_preemption_with_inflight_output` 与 `test_kv_pressure_preempt_mid_handoff` 覆盖。

## 关键机制与设计取舍

下面三项机制决定了 vLLM V1 的行为边界。它们分别回答：一轮预算怎么分、相同前缀怎么复用、显存不足时怎么恢复。

### 机制：统一 Token 预算调度

读图目标：看清预算如何同时约束 running 与 waiting 请求。

```mermaid
flowchart TD
    accTitle: 一步调度如何分配 token 预算
    B([预算开始]):::entry --> C[遍历运行请求]:::core
    C --> D{预算够用}:::warn
    D -->|是| E[分配剩余 token]:::ok
    D -->|否| F[按预算截断]:::warn
    E --> G[等待队列补位]:::core
    F --> G
    G --> H{KV 足够}:::warn
    H -->|否| I[抢占或跳过]:::danger
    H -->|是| J([输出调度差分]):::ok
```

Scheduler 先遍历 running 请求，再尝试从 waiting 队列接纳新请求；每个请求的需求量是“当前 token 总数减去已计算 token 数”，再被 token 预算、输入预算、最大模型长度和投机槽位共同截断。分块 prefill 不是独立分支，它只是“需求大于本轮预算”时的自然结果。

```python
# vllm/v1/core/sched/scheduler.py
# Scheduler.schedule，节选；注释已翻译并补充
num_new_tokens = (
    request.num_tokens_with_spec
    + request.num_output_placeholders
    - request.num_computed_tokens
)
if 0 < long_prefill_token_threshold < num_new_tokens:
    # 长 prefill 在有多人等待时让出预算，避免独占整步。
    num_new_tokens = long_prefill_token_threshold
num_new_tokens = min(
    num_new_tokens, token_budget, input_budget - draft_slots
)
# 即使投机 token 尚未验证，也不能让位置越过模型长度上限。
num_new_tokens = min(
    num_new_tokens,
    self.max_model_len
    - request.num_computed_tokens
    - self.num_sampled_tokens_per_step,
)
```

```mermaid
flowchart TD
  accTitle: 预算大小带来什么取舍
  N0["token 预算"]
  N1["max_num_batched"]
  N2["max_num_scheduled"]
  N3["预算过小"]
  N4["预算过大"]
  N5["长 prefill 拆分"]
  N6["调度与内核启动开销"]
  N7["短请求 ITL"]
  N1 -->|"控制预算"| N0
  N2 -->|"显式覆盖"| N0
  N0 -->|"取值偏小"| N3
  N0 -->|"取值偏大"| N4
  N3 -->|"拆分长 prefill"| N5
  N5 -->|"增加开销"| N6
  N4 -->|"使 ITL 变差"| N7
```

预算由 `max_num_batched_tokens` 控制，当前实现还允许 `max_num_scheduled_tokens` 显式覆盖。预算过小会让一次长 prefill 被拆成很多步，增加调度与内核启动开销；预算过大则会让短请求的 ITL 变差。==调度器不区分 prefill 与 decode，只比较“还差多少 token”与“这一轮还有多少预算”。==

取舍在于把多种优化塞进同一个循环：分块 prefill、前缀缓存和投机解码共享预算，代码更统一，但 `num_in_flight_tokens`、输出占位与抢占必须一起处理。若自建系统只需同步推理，可以保留“单步预算”但不做异步占位；如果要做多步重叠，就必须把“已调度未返回”的 token 单独计数。

### 机制：哈希前缀缓存与追加式块表

读图目标：看清一次前缀命中如何改变引用计数与后续计算量。

```mermaid
flowchart TD
    accTitle: 前缀命中如何复用 KV 块
    A([请求前缀]):::entry --> B[逐块计算链式哈希]:::core
    B --> C{哈希命中}:::warn
    C -->|命中| D[增加块引用计数]:::store
    C -->|未命中| E[分配空块并计算]:::async
    D --> F[只算未命中后缀]:::ok
    E --> G[写满后发布哈希]:::store
    F --> H([拼接块表]):::ok
    G --> H
```

每个完整块用“父块哈希 + 当前块 token + 额外哈希”计算键，额外部分包括 LoRA ID、多模态哈希和可选的 `cache_salt`。新请求按链查找，遇到第一个未命中就停止；命中的块先 `touch()` 增加引用，再只为剩余 token 分配新块。由于最后一个 token 还要产生 logits，查询会把最大命中长度限制在 `num_tokens - 1`，因此可能重算整个尾块。

```python
# vllm/v1/core/block_pool.py
# BlockPool.free_blocks，节选；注释已翻译并补充
def free_blocks(self, ordered_blocks: Iterable[KVCacheBlock]) -> None:
    blocks_to_evict_last = []
    blocks_to_evict_first = []
    for block in ordered_blocks:
        if block.is_null:
            continue
        block.ref_cnt -= 1
        if block.ref_cnt == 0:
            if block.block_hash is None or not self.enable_caching:
                # 未缓存的块优先复用，避免破坏 GPU 局部性。
                blocks_to_evict_first.append(block)
            else:
                # 已缓存的块放到队尾，按 LRU 顺序淘汰。
                blocks_to_evict_last.append(block)

    self.free_block_queue.prepend_n(blocks_to_evict_first)
    self.free_block_queue.append_n(blocks_to_evict_last)
```

只有完整块会进入哈希表，块表在请求生命周期内只追加不重排；因此同一个哈希可能短暂对应多个物理块，直到请求释放时才合并。默认哈希算法是 `sha256`，文档提醒 `xxhash` 更快但不是密码学安全，在多租户环境可能增加碰撞与跨租户推断风险。::warning[缓存键必须包含隔离因子，不能只对 token 做哈希]

**设计与实践（机制）**

- **核心设计**：内容寻址的块缓存 + 引用计数 + LRU 空闲队列；缓存复用与物理回收分离。
- **不变量**：==只有完整块可以发布哈希，只有引用为 0 的块可以被重新分配==；命中必须先增加引用。
- **防止的故障**：释放仍被共享的块、把未写满的块当成可复用前缀、缓存哈希碰撞导致跨请求串数据。
- **可迁移实践**：把资源句柄与内容标识分开。适用条件是前缀重复率高；代价是哈希与额外元数据；低重复率时可关闭缓存。最小契约是命中即增引用、释放只减引用、驱逐先摘哈希。
- **边界测试**：构造两个共享 2 个块的请求，释放其中一个后断言另一个仍可读；再分配新块触发逐出，断言被逐出的块不再出现在哈希表中。

### 机制：KV 压力下的抢占与重算

读图目标：看清请求在被抢占、等待和恢复时经过哪些状态。

```mermaid
stateDiagram-v2
    accTitle: 请求在调度器中的生命周期
    [*] --> 等待中
    等待中 --> 运行中: 分配成功
    等待中 --> 远程加载: 异步 KV
    远程加载 --> 等待中: 加载结束
    运行中 --> 已抢占: KV 不足
    已抢占 --> 运行中: 重新入队
    运行中 --> 已完成: 停止条件
    已完成 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 等待中 | 新请求加入或抢占后回队 | 尚未占用运行槽位，等待预算与块 | 可被抢占策略跳过，可被取消 |
| 远程加载 | 外部 KV connector 异步加载 | 已预留块，但本轮不执行前向 | 等待完成、失败重算或按策略失败 |
| 运行中 | 分配成功并进入 running | 持有块，存在在途 token | 可被抢占、abort 或正常停止 |
| 已抢占 | `allocate_slots()` 失败后选中 | 块已释放，`num_computed_tokens` 归零 | 重新准入时重算，或由缓存恢复 |
| 已完成 | 停止条件命中或 abort | 不再推进，块在安全时点回收 | 仅做清理与输出收尾 |

核心调度器没有统一的请求墙钟超时分支；本文核对的终止来源是 token 上限、停止条件、abort 和故障处理。若网关设置超时，应把它映射到 abort，否则请求会继续留在队列并占用 KV。异步抢占还要区分“保留迟到输出”和“丢弃迟到输出”两种模式，不能把抢占当成简单取消。

```python
# vllm/v1/core/sched/scheduler.py
# Scheduler._preempt_request，节选；注释已翻译并补充
self._free_request_blocks(request)
request.status = RequestStatus.PREEMPTED
request.num_computed_tokens = 0
request.spec_token_ids = []
# 普通抢占仍交付在途 token，但不能再推进已经重置的计数；
# 同一 step 恢复或 KV 交接时才整段丢弃。
request.drop_stale_output = drop_stale_output or (
    request.drop_stale_output and request.num_stale_output_tokens > 0
)
request.num_stale_output_tokens = request.num_in_flight_tokens
request.num_preemptions += 1

# 抢占后回到等待队列；后续重新准入时按新请求重算。
self.waiting.prepend_request(request)
```

抢占的代价是重算，收益是避免把 KV 换到 CPU 再换回所带来的复杂状态与带宽开销。重新准入时，前缀缓存可以命中一部分；若外部 KV connector 已加载有效前缀，也能减少重算。若选择“失败即终止”策略，则 KV 加载失败会直接让请求失败，而不是重算。

**设计与实践（机制）**

- **核心设计**：用重算换取简单的显存回收；在途输出通过显式计数与丢弃标志处理。
- **不变量**：抢占后进度归零；旧执行结果不得推进新状态；重新准入必须重新预留块。
- **防止的故障**：旧任务晚于新任务返回并覆盖新进度、已释放块被继续写入、重复交付终止 token。
- **可迁移实践**：把“任务版本”与“结果版本”绑定。适用条件是任务可重算且有并发在途结果；代价是额外计数与丢弃逻辑；串行任务可不做 stale 处理。最小契约是每次重算递增版本、提交时校验版本。
- **边界测试**：旧执行晚于新执行返回，断言旧结果被丢弃且请求进度不回退；用 `test_kv_pressure_preemption_with_inflight_output` 验证输出按序且只交付一次。

## 实践建议与设计启示

### 最小接入与部署边界

下面是一个单机在线部署的最小形态。客户端只看到 HTTP；API 进程、EngineCore 进程和 GPU Worker 进程之间分别用 ZMQ 与执行器 RPC 连接。

```mermaid
flowchart TD
    accTitle: 单机在线部署的进程与存储边界
    subgraph Host["单机节点"]
        CL([客户端]):::entry
        subgraph APIProc["API 进程"]
            HTTP[OpenAI 接口]:::core
            FE[AsyncLLM 前端]:::core
        end
        subgraph CoreProc["EngineCore 进程"]
            SCH[调度与 KV 管理]:::core
            EX[Executor]:::core
        end
        subgraph WorkerProc["GPU Worker 进程"]
            W[GPU Worker]:::async
            MEM[(显存 KV 与权重)]:::store
        end
    end
    CL --> HTTP
    HTTP --> FE
    FE -->|ZMQ| SCH
    SCH --> EX
    EX -->|RPC| W
    W --> MEM
```

官方文档给出的进程数量是 `A + DP + N`，其中 `A` 是 API server 数，`DP` 是数据并行副本数，`N = DP × PP × PCP × TP` 是 GPU Worker 数；`DP > 1` 时还会多一个 DP Coordinator。单机 `TP=4` 的常见部署是 1 个 API 进程、1 个 EngineCore 进程、4 个 Worker 进程。EngineCore 是忙碌循环，CPU 核数不足会直接拖慢调度。

```bash
# 最小在线接入；前缀缓存与分块 prefill 在 V1 中默认开启。
vllm serve Qwen/Qwen2.5-7B-Instruct \
  --served-model-name qwen2.5-7b \
  --host 127.0.0.1 --port 8000 \
  --max-num-seqs 64 \
  --max-num-batched-tokens 8192 \
  --gpu-memory-utilization 0.90
```

```mermaid
flowchart TD
  accTitle: 上线前如何压测并调参
  N0["max-num-batched"]
  N1["max-num-seqs"]
  N2["gpu-memory-util"]
  N3["vllm bench 压测"]
  N4["TTFT"]
  N5["ITL"]
  N6["抢占次数"]
  N7["调整参数"]
  N0 -->|"设定每步预算"| N3
  N1 -->|"限制运行槽位"| N3
  N2 -->|"分配显存比例"| N3
  N3 -->|"测量"| N4
  N3 -->|"测量"| N5
  N3 -->|"统计"| N6
  N4 -->|"据此调整"| N7
  N5 -->|"据此调整"| N7
  N6 -->|"据此调整"| N7
```

`max-num-batched-tokens` 是每步 token 预算，`max-num-seqs` 限制运行槽位，`gpu-memory-utilization` 决定可用于权重与 KV 的显存比例。上线前先用 `vllm bench serve` 或 `vllm bench throughput` 压测，再根据 TTFT、ITL 与抢占次数调整，不要只凭显存大小拍参数。

### 选型：先选入口，再选并行

```mermaid
flowchart TD
    accTitle: 在线部署入口与并行策略怎么选
    B{需要在线流式}:::warn -->|否| C[[LLM.generate]]:::ok
    B -->|是| D[[vllm serve]]:::ok
    D --> E{模型单卡可放}:::warn
    E -->|否| F[增加 TP]:::core
    E -->|是| G{需要多副本}:::warn
    G -->|是| H[增加 DP]:::core
    G -->|否| I([压测验证]):::ok
    F --> I
    H --> I
```

| 条件 | 选择 | 主要代价 | 验证方式 |
| --- | --- | --- | --- |
| 批处理、无需 HTTP 流式 | `LLM.generate()` | 无法与在线流量共享队列 | 固定数据集上的吞吐与显存峰值 |
| 需要 OpenAI 兼容与流式 | `vllm serve` | 多进程 CPU 开销 | 并发压测下的 TTFT、ITL、错误率 |
| 模型装不进单卡 | TP | 每层 all-reduce，卡间带宽敏感 | 单卡与 TP 的输出一致性、扩展效率 |
| 单卡可放但吞吐不足 | DP | 副本间无 KV 共享，需要外部路由 | 多副本总吞吐与单副本尾延迟 |

这张图只覆盖在线路径的常见选择。离线 `LLM` 也可以使用 TP；图中的并行分支针对 `vllm serve`。如果模型需要跨节点，PP/EP 与网络拓扑会进一步改变边界，不能只看“单卡是否放得下”。

### 排障：从症状定位边界

```mermaid
flowchart TD
    accTitle: 线上症状到检查边界的映射
    S([线上症状]):::entry --> A{GPU 利用率低}:::warn
    A -->|是| B[查 CPU 核数与调度日志]:::core
    A -->|否| C{TTFT 变长}:::warn
    C -->|是| D[查前缀命中与等待队列]:::core
    C -->|否| E{ITL 抖动}:::warn
    E -->|是| F[查抢占与批大小]:::core
    E -->|否| G[查流式与网络]:::core
```

- **GPU 利用率低**：先看 API 与 EngineCore 是否抢不到 CPU。V1 最少需要 `2 + N` 个物理核；EngineCore 的忙碌循环被饿住时，GPU 会在两步之间空转。
- **TTFT 变长**：先看 `num_waiting_reqs`、`prefix_cache_stats` 与 `kv_cache_usage`。等待队列长说明预算或并发过高；命中率低则检查前缀是否按块对齐、是否被 `cache_salt` 隔离。
- **ITL 抖动**：先看 `num_preempted_reqs` 与运行批大小。抢占会触发重算，长 prefill 混入也可能拉长 decode 步；降低单步 token 预算或限制长请求并发通常更直接。
- **流式中断或卡死**：区分引擎死亡与网络断开。`EngineDeadError` 表示核心已不可用，不应继续发送 abort；普通断开应确认 abort 已到达，避免请求继续占用 KV。

::warning[`--api-key` 不是同一服务所有 endpoint 的完整安全边界；对外暴露时仍需网关鉴权、限流与隔离]  
::success[可验证的成功结果：相同 prompt 的第二次请求命中前缀缓存，`num_computed_tokens` 明显增加，同时输出与无缓存路径一致]

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| CPU 渲染与 GPU 调度争用 | 把重 CPU 工作移出执行循环 | 小系统可先单进程；跨进程协议改为本地调用或轻量队列 | 注入慢渲染，观察 GPU 步间隔是否稳定 |
| 请求长度动态变化 | 用统一预算驱动分块执行 | 非 Transformer 任务可把“token”换成“分片”或“记录” | 长短任务混合时，短任务尾延迟不退化 |
| 前缀高度重复 | 内容哈希 + 引用计数 + 延迟淘汰 | 哈希键要加入租户、模型版本与权限域 | 共享前缀被释放后，另一请求仍能读取；无跨租户命中 |
| 显存不足需要恢复 | 执行前预留、失败后重算 | 可重算任务才适用；不可重算任务需外部持久化 | 抢占后旧结果晚到，状态不回退、不重复交付 |
| Worker 需要缓存请求状态 | 控制面发差分，数据面按 ID 管理生命周期 | 请求 ID 需带版本；删除必须先于同 ID 重建 | 同 ID 抢占恢复，旧 block table 不被复用 |
| 配置项跨层传播 | 用一个配置对象集中传递 | 单元测试需提供最小配置工厂，避免构造完整运行时 | 新增一个调度参数，不需要改多层构造函数 |

```mermaid
flowchart TD
  accTitle: 如何抓住 vLLM V1 核心骨架
  N0["资源所有权"]
  N1["最小可复现目标"]
  N2["独立调度请求"]
  N3["预留与释放块"]
  N4["处理一次抢占"]
  N5["输出只交付一次"]
  N6["vLLM V1 核心骨架"]
  N0 -->|"先定义所有权"| N1
  N1 -->|"要求可独立调度"| N2
  N1 -->|"要求预留与释放"| N3
  N1 -->|"要求处理一次抢占"| N4
  N1 -->|"要求只交付一次"| N5
  N2 -->|"支撑骨架"| N6
  N3 -->|"支撑骨架"| N6
  N4 -->|"支撑骨架"| N6
  N5 -->|"支撑骨架"| N6
```

::principle[先定义资源所有权，再决定进程与接口]  
::success[最小可复现目标：能独立调度请求、预留与释放块、处理一次抢占并保证输出只交付一次，就已经抓住 vLLM V1 的核心骨架]

## 参考来源

### 相关高星 GitHub 仓库

- [sgl-project/sglang](https://github.com/sgl-project/sglang) — 另一个高性能 LLM 服务框架，可对照其 RadixAttention 与前缀复用设计理解 vLLM 的哈希块方案。
- [InternLM/lmdeploy](https://github.com/InternLM/lmdeploy) — 其 persistent batch 与 blocked KV cache 是 V1 增量调度与输入准备思路的重要参照。
- [LMCache/LMCache](https://github.com/LMCache/LMCache) — 独立的 KV cache 管理层，可帮助理解 vLLM KV connector 之外的跨请求、跨实例复用路径。

### 相关深度文章与官方资料

- [vLLM Architecture Overview](https://docs.vllm.ai/en/latest/design/arch_overview/) — 官方进程拓扑、调度策略、抢占与异步调度说明，是本文系统全景的主要依据。
- [Automatic Prefix Caching](https://docs.vllm.ai/en/latest/design/prefix_caching/) — 官方前缀缓存文档，详细解释哈希键、块分配、释放、LRU 与安全隔离。
- [Optimization and Tuning](https://docs.vllm.ai/en/latest/configuration/optimization/) — 官方调优文档，覆盖预抢占、分块 prefill、并行策略与 CPU 资源规划。
- [vLLM V1: A Major Upgrade to vLLM's Core Architecture](https://vllm.ai/blog/2025-01-27-v1-alpha-release) — V1 设计目标与多进程执行循环、统一调度器、增量通信的官方说明。
- [Inside vLLM: Anatomy of a High-Throughput LLM Inference System](https://vllm-project.github.io/2025/09/05/anatomy-of-vllm.html) — 对 EngineCore、调度、KV 管理和分布式部署的系统性源码导读。
- [Efficient Memory Management for Large Language Model Serving with PagedAttention](https://arxiv.org/abs/2309.06180) — PagedAttention 原始论文，解释分页 KV 管理为何能减少碎片并支持共享。
