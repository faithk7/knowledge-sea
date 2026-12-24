---
slug: llm-d-inference-router-architecture
title: llm-d 源码导读：Kubernetes 上的推理路由、流控与 KV 缓存调度
summary: 沿 llm-d 的真实请求链路拆解 Router、EPP 调度管线、Flow Control、KV 事件索引与 P/D 编排，说明各组件边界、失败归属，并给出可迁移的最小实现与验证方法。
topics:
- open-source
tags:
- architecture
- runtime
- orchestration
- protocol
- streaming
language: zh
status: published
access: free
published_at: 2026-12-24T08:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/llm-d/llm-d
  references:
  - https://deepwiki.com/llm-d/llm-d
  generated_at: 2026-12-24T08:48:14.506Z
---

## 核心结论

llm-d 把推理集群拆成三层可替换的边界：代理负责连接，EPP 负责选点与排队，模型服务器负责执行与持有 KV。本文沿一个 32k token 的 Agent 请求，从入口追到响应结束，再把每条规则落到可复刻的代码与配置。

- **仓库边界**：`llm-d/llm-d` 是集成、指南与部署组合仓库；请求热路径的 Go 实现主要在 `llm-d-router`，其 `pkg/kvcache` 承载了 KV 索引逻辑，独立 `llm-d-kv-cache` 仍是配套库。读源码时要先分清“文档与部署值”和“运行时实现”。
- **Router 的切分**：Router 由 Proxy（Envoy 或兼容网关）与 **Endpoint Picker（EPP）** 组成。Proxy 持有连接与响应流，EPP 通过 **ext_proc** 返回端点选择。==EPP 只决定发到哪里，Proxy 才负责怎么发==。
- **调度模型**：每个 `SchedulerProfile` 固定执行 **Filter → Score → Pick**，多个 profile 由 **ProfileHandler** 组合。P/D 拆分靠 `disagg-profile-handler` 在同一个调度周期里选出多个角色。
- **流控分层**：**Flow Control** 按优先级带与 FlowKey 在 EPP 内排队，先检查队列内存容量，再按饱和度决定是否放行。==队列容量保护 EPP 内存，饱和度保护模型容量，两者不是同一阈值==。
- **缓存路由的事实来源**：精确前缀路由以模型服务器的 **KV Events** 为准，按链式 block key 计算从第 0 块起的连续命中。**Speculative Index** 只是进程内短 TTL 提示，不跨副本、不持久化，也不能替代真实事件。
- **编排边界**：P/D 的端点选择在 EPP，执行编排在 decode Pod 的 sidecar 或独立 Coordinator；KEDA/HPA 是另一条 Kubernetes 控制环，不在请求热路径上。

## 背景

LLM 请求的成本不由 RPS 单独决定：prompt 长度、输出长度、KV 缓存命中与当前并发共同影响 TTFT 和 TPOT。单实例内，vLLM 与 SGLang 已经通过连续批处理和分页缓存解决了执行效率；跨实例后，挑战变成“哪个副本已有缓存、哪个副本的队列更短、谁该先被服务”。

llm-d 因此把控制面从模型服务器中拆出来：模型服务器负责算子和 KV，Router 负责路由与策略，Kubernetes 负责拓扑与供给。仓库 README 将其定位为 Kubernetes 上的分布式推理栈，`COMPONENTS.md` 进一步按“是否在请求热路径上”把组件分成 core 与 ecosystem 两类。

| 层 | 负责 | 典型组件 | 不负责 |
| --- | --- | --- | --- |
| 模型执行 | 权重加载、批处理、KV 读写、引擎内前缀缓存 | vLLM、SGLang、TensorRT-LLM | 跨副本选点、租户公平 |
| 请求路由 | 协议解析、候选过滤、打分、选点 | Proxy/Gateway、EPP、Scheduler | 生成 token、持久化 KV 数据 |
| 状态与流控 | 指标采集、KV 索引、队列与准入 | Data Layer、KV Indexer、Flow Control | 执行请求、替代模型队列 |
| 编排与供给 | 拓扑、滚动、副本数 | InferencePool、DisaggregatedSet、KEDA | 单请求路由决策 |
| 离线与异步 | 文件与作业管理、队列与派发门控 | Batch Gateway、Async Processor | 替换 Router 的选点与流控 |

本文以 2026-12-24 的 `main` 为基准：`llm-d/llm-d` 提交 `5780cdf`，`llm-d-router` 提交 `d7eb94f`，`llm-d-kv-cache` 提交 `6fb79ac`。当仓库文档与当前代码不一致时，下文以代码为准并指出差异；未在源码或文档中明确的行为，会直接标注“材料未说明”。

## 系统全景

读图目标：看一个带长前缀的 Agent 请求如何穿过数据面、EPP、模型池与控制面。编码 Agent 把约 32k token 的会话前缀发到 `/v1/chat/completions`，同时有高优先级请求竞争同一组 vLLM 副本，部分副本已缓存该前缀。

```mermaid
flowchart TD
    accTitle: 系统全景组件图
    C([客户端请求]):::entry
    subgraph Proxy[代理]
        P[Proxy 或 Gateway]:::core
    end
    subgraph EP[EPP 进程]
        F[Flow Control]:::async
        S[调度管线]:::core
    end
    subgraph State[模型与候选源]
        M[(模型服务器)]:::external
        IP[(InferencePool)]:::store
    end
    C --> P
    P -->|选点| F
    F -->|放行| S
    S -->|端点| P
    P --> M
    M -.->|KV 事件| S
    IP -.->|候选端点| S
```

请求经 Proxy 把请求头和请求体交给 EPP。Flow Control 决定是否排队，Scheduler 过滤、打分并选出端点，Proxy 再按 `x-gateway-destination-endpoint` 转发到模型服务器。EPP 的决策依赖三类状态：InferencePool 候选端点、模型指标形成的端点属性与 KV 事件形成的块索引。队列、索引与 in-flight 计数都在 EPP 进程内，扩副本前必须先想清楚状态是否共享。

| 子系统 | 核心组件 | 调用方 | 输入 → 输出 | 状态归属 | 主要源码或配置位置 |
| --- | --- | --- | --- | --- | --- |
| 接入 | Proxy / Gateway | 客户端 | HTTP 请求 → 经 ext_proc 选点后转发 | 连接与响应流在代理 | `guides/no-kubernetes-deployment/router/envoy/envoy.yaml` |
| 请求处理 | EPP StreamingServer / Session / Director | Proxy | ext_proc 帧 → `InferenceRequest` 与路由决策 | 每请求上下文在内存 | `pkg/epp/handlers`、`pkg/epp/engine/session.go`、`pkg/epp/requestcontrol/director.go` |
| 调度 | Scheduler、ProfileHandler、Filter/Scorer/Picker | EPP Request Handler | 请求与候选端点 → 目标端点 | 配置、决策记录在内存 | `pkg/epp/scheduling`、`pkg/epp/framework/plugins/scheduling` |
| 流控 | Flow Control、FlowRegistry、SaturationDetector | EPP Request Handler | `FlowKey` 与请求 → 放行、排队或拒绝 | 队列、租约、游标在内存 | `pkg/epp/flowcontrol`、`guides/flow-control/router/flow-control.values.yaml` |
| 状态与缓存 | Data Layer、KV Indexer、Precise Producer | Scheduler、Flow Control、模型事件 | 指标或 KV 事件 → 端点属性、块索引、匹配信息 | 端点属性与索引在 EPP 内存，可接共享存储 | `pkg/epp/datalayer`、`pkg/kvcache`、`pkg/kvevents` |
| P/D 协调 | Routing Sidecar、Coordinator | Proxy 或 Gateway | 预填充路由头 → 预填充、KV 传输、解码 | 请求级在途状态 | `pkg/sidecar/proxy`、`pkg/coordinator`、`guides/pd-disaggregation` |
| 编排 | InferencePool、DisaggregatedSet、KEDA/HPA | 管理员、EPP、KEDA | 期望拓扑与指标 → Pod 副本 | Kubernetes API/etcd | `guides/workload-autoscaling`、`docs/architecture/model-server-orchestration` |
| 模型服务 | vLLM、SGLang 与 KV 传输 | Proxy、Sidecar、Coordinator | OpenAI 请求 → token 与 KV 事件 | KV 数据在引擎与传输层 | `docs/architecture/model-servers`、`docs/operations/disaggregation` |
| 离线异步 | Batch Gateway、Async Processor | 批处理客户端、运维 | 文件或队列消息 → 结果文件或结果队列 | 元数据与队列在外部存储，执行在 worker | `docs/architecture/batch`、`guides/batch-serving` |

为什么要在这些位置切线？下面这张边界表是解读后续所有组件的前提。它决定了哪些失败可以由自己重试，哪些状态必须跨进程传递，以及哪些能力可以独立扩缩。

| 边界 | 保留的理由 | 合并后要面对什么 |
| --- | --- | --- |
| Proxy 与 EPP | 复用代理的连接管理、TLS、限流与 Gateway 生态，决策逻辑可独立发布 | 决策线程与长连接耦合，难以复用现有网关；EPP 的状态化队列会占用连接 worker |
| Flow Control 与 Scheduler | 先决定“何时发”，再决定“发给谁”，排队期间仍可重新选点 | 请求过早绑定端点，失去动态再平衡；容量控制与选点策略互相污染 |
| KV 索引与模型引擎 | 模型服务器最清楚自己持有哪些块；EPP 只做跨副本的全局视图 | 全局路由需要向每个引擎查询或复制一份索引，延迟与一致性都更难 |
| EPP 与 P/D 编排 | EPP 只做无阻塞的一次选择，多阶段执行由能等待的协调者完成 | 在 ext_proc 单次调用里等待预填充会卡住调度周期，也让不同引擎协议侵入 EPP |

**设计与实践（系统全景）**

- 核心设计：把“选谁”与“怎么连”分开，把“何时发”与“发给谁”分开，再把“多阶段执行”交给独立协调者。这样每层都能单独替换，失败也能按层归属。
- 不变量：EPP 始终只返回端点与路由提示，不转发字节流；模型服务器始终是 KV 状态的事实来源。
- 可迁移：已有 Envoy 或 L7 代理时，可把选点函数外置成 gRPC 服务；代价是多一跳网络与配置分发，更简单的替代是编译进代理。最小契约是“请求 → 端点”与明确的失败模式开关。
- 边界测试：停掉 EPP 后发 100 个请求，`FailOpen` 预期全部直达模型但没有流控，`FailClose` 预期全部返回 503；这个测试能直接暴露你依赖的是可用性还是策略。

## 核心组件逐一拆解

下面按请求路径与运行边界拆成六组：接入与路由、状态与流控、KV 缓存、P/D 执行编排、离线与异步服务、拓扑与供给控制面。每个组件都先给出职责边界，再看真实分支与失败去向。

### 子系统：接入与路由

这组组件回答两个问题：“请求如何进来”和“端点如何被选出”。Proxy 与 EPP 之间只交换有限的协议对象，正好构成了最清晰的一条进程边界。

#### 组件：Proxy / Gateway

读图目标：看清带请求体与不带请求体的请求，在代理与 EPP 之间分别走哪条分支。

```mermaid
flowchart TD
    accTitle: 代理与 EPP 之间的请求分支
    A([客户端请求]):::entry --> B{请求带体}:::core
    B -->|是| C[转发 ext_proc 帧]:::core
    B -->|否| D[随机选择端点]:::warn
    C --> E[[EPP 解析并调度]]:::core
    E --> F[写目标端点请求头]:::ok
    F --> G[代理转发到模型]:::ok
```

只有带请求体的正常推理请求会进入 Scheduler。无 body 的请求在会话层走 `fallbackToRandomEndpoint` 随机选点，WebSocket 升级则在请求头阶段直接进入 Director、跳过后处理。这样代理不必理解每一种推理 API 的 body 结构。

代理收到的是请求头变更：`x-gateway-destination-endpoint` 写入目标地址，`ClearRouteCache: true` 让路由缓存失效；`PreRequest` 插件还可写入 `x-llm-d-prefiller-host-port` 等 P/D 头。

| 用法 | 触发条件 | 调用入口 | 可观察结果 |
| --- | --- | --- | --- |
| 普通推理 | `POST /v1/...` 且带请求体 | `StreamingServer.Process` → `Session.onRequestBody` | 请求头替换为目标端点，按 `ClearRouteCache` 重新选路 |
| 无请求体 | GET、健康检查等 | `Session.OnRequestHeaders` → `fallbackToRandomEndpoint` | 不进入 Scheduler，直接随机选点 |
| WebSocket | 升级请求 | `Session.routeRequestHeaders` 直接调用 Director | 跳过 body 阶段，保留长连接语义 |

下面这段配置把 Envoy 的 ext_proc 过滤器指到 EPP 的 gRPC 端口。注意 `FULL_DUPLEX_STREAMED` 是当前稳定支持的模式，否则响应体无法按块经过 EPP，流式指标和响应处理都无从谈起。

```yaml
http_filters:
  - name: envoy.filters.http.ext_proc
    typed_config:
      "@type": type.googleapis.com/envoy.extensions.filters.http.ext_proc.v3.ExternalProcessor
      grpc_service:
        envoy_grpc:
          cluster_name: ext_proc
          authority: localhost:9002
        timeout: 10s
      processing_mode:
        # 只有全双工流式模式才能把响应体逐块交给 EPP；注释为讲解补充
        request_header_mode: SEND
        response_header_mode: SEND
        request_body_mode: FULL_DUPLEX_STREAMED
        response_body_mode: FULL_DUPLEX_STREAMED
        request_trailer_mode: SEND
        response_trailer_mode: SEND
      message_timeout: 1000s
```

以上节选自 `guides/no-kubernetes-deployment/router/envoy/envoy.yaml` 的 ext_proc 过滤器，端口为无 Kubernetes 示例取值。Standalone 把代理与 EPP 放进同一 Pod，Gateway 则由控制器接线。

**设计与实践**

- 核心设计：Proxy 只负责连接与转发，EPP 只负责决策；`FULL_DUPLEX_STREAMED` 让响应体逐块经过 EPP，从而能在流结束时清理状态。
- 不变量：每个带体请求都必须完成一次 EPP 决策；目标端点只能由 EPP 写出的头决定。::warning[EPP 不可达时 FailOpen 会绕过流控与亲和性，FailClose 则直接失败]。
- 可迁移：保留现有网关、外置决策服务；代价是多一跳 gRPC 与版本兼容，更简单的替代是进程内调用选点库。最小契约是请求头、请求体、目标端点头与错误码四件事。
- 边界测试：停掉 EPP 后分别用 `FailOpen` 与 `FailClose` 发请求；再发一个健康检查请求，确认它不进入 Scheduler 且不产生调度指标。

#### 组件：EPP 请求处理

读图目标：看懂一次 ext_proc 会话如何从请求头与请求体汇聚成一次可调度的请求，再把决策写回代理。

```mermaid
flowchart TD
    accTitle: EPP 请求处理的主流程
    A([RequestHeaders]):::entry --> B{需要请求体}:::core
    B -->|否| C[本地应答或随机选点]:::warn
    B -->|是| D[聚合请求体]:::core
    D --> E[[解析并准入]]:::core
    E --> F[调度选端点]:::core
    F --> G[写目标端点头]:::ok
    G --> H([ClearRouteCache 转发]):::ok
```

`StreamingServer.Process` 在收到 RequestHeaders 帧时调用 `Session.OnRequestHeaders`，只决定是否需要 body、能否本地应答；在 RequestBody 与 trailers 汇聚到流结束后，才调用 `OnRequestBodyWithBaseline`。随后 `Session.onRequestBody` 解析 body 并进入 `Director.HandleRequest`。

```mermaid
flowchart TD
  accTitle: 请求如何进入调度
  N0["Director"]
  N1["InferenceRequest"]
  N2["准入"]
  N3["流控"]
  N4["候选定位"]
  N5["DataProducer"]
  N6["Admitter"]
  N7["Scheduler.Schedule"]
  N0 -->|"清理字段并改写模型"| N1
  N1 -->|"进入准入"| N2
  N2 -->|"候选获取前检查"| N3
  N3 -->|"允许后获取候选"| N4
  N4 -->|"定位候选"| N5
  N5 -->|"产出数据"| N6
  N6 -->|"排队并调度"| N7
```

`Director` 先清理客户端字段并改写模型，再构造 `InferenceRequest`，依次执行准入、候选定位、DataProducer、Admitter 与 `Scheduler.Schedule`。流控在候选获取之前，排队期间不会锁死端点。

| 阶段 | 入口 | 关键输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 请求头 | `Session.OnRequestHeaders` | 请求头、路径、方法 | 是否需要 body、是否可本地应答 |
| 请求体 | `Session.OnRequestBodyWithBaseline` | 原始 body、基线 body | 解析、准入、候选、调度、PreRequest |
| 响应流 | `Session.OnResponseBodyChunk` | 响应块与结束标记 | 流式统计、用量与 in-flight 释放 |

下面这段代码位于 `pkg/epp/requestcontrol/director.go` 的 `Director.HandleRequest`。它把调度器返回的类型化错误原样上抛，避免把“饱和”压成普通的“无端点”，然后才进入 `prepareRequest` 写目标端点并触发 `PreRequest` 插件。

```go
result, err := d.scheduler.Schedule(ctx, reqCtx.SchedulingRequest, snapshotOfCandidatePods)
if err != nil {
    // 保留调度器返回的 typed error，让饱和或前置条件错误完整到达 Envoy；
    // 其余错误才回落到“没有端点”的 ResourceExhausted。
    var e errcommon.Error
    if errors.As(err, &e) {
        return reqCtx, e
    }
    return reqCtx, errcommon.Error{Code: errcommon.ResourceExhausted, Msg: fmt.Errorf("failed to find target endpoint: %w", err).Error()}
}

reqCtx.SchedulingRequest.SchedulingResult = result
reqCtx.Capture = d.captureDecision(ctx, reqCtx.SchedulingRequest, result)

// 写入目标端点并调用 PreRequest；P/D 的预填充头就产生在这一步。
reqCtx, err = d.prepareRequest(ctx, reqCtx, result)
if err != nil {
    return reqCtx, err
}
```

代码中的注释已翻译。`prepareRequest` 只取 `SchedulingResult.PrimaryProfileName` 对应的目标端点。`routingTargets` 为每个目标生成 `EndpointTarget`，并把逗号连接的目标串写入目标头，供代理按序重试。

**设计与实践**

- 核心设计：把“协议帧”折叠成内部 `InferenceRequest`，让后续插件与原始 OpenAI 或 gRPC 协议解耦；请求上下文在单个 ext_proc 流内闭合。
- 不变量：目标端点只在调度成功后写入；流结束或客户端取消时必须触发状态释放，否则 in-flight 计数会一直偏高。
- 可迁移：把状态放在请求上下文，出口绑定响应 EOS；代价是要处理断连、超时与重试，更简单的替代是只在开始计数、定时清零。最小契约是 requestID、端点、EOS/取消四类事件。
- 边界测试：发一个流式请求并在首 token 后断开，确认 in-flight 计数回落；若走精确缓存，再确认未确认的 hint 会在 TTL 后消失。

#### 组件：调度器

读图目标：理解 ProfileHandler、SchedulerProfile 与三类插件之间的类型关系，以及分数和失败如何流动。

```mermaid
classDiagram
    accTitle: 调度器与插件接口的类型关系
    class Scheduler {
        +Schedule(ctx, request, endpoints)
    }
    class ProfileHandler {
        <<interface>>
        +Pick(ctx, request, profiles, results)
        +ProcessResults(ctx, request, results)
    }
    class SchedulerProfile {
        -filters
        -scorers
        -picker
        +runWithLoggerAndTracer()
    }
    class Filter {
        <<interface>>
        +Filter(ctx, request, pods)
    }
    class Scorer {
        <<interface>>
        +Score(ctx, request, pods)
    }
    class Picker {
        <<interface>>
        +Pick(ctx, scoredPods)
    }
    class InferenceRequest {
        +RequestID
        +TargetModel
        +Objectives
    }
    class Endpoint {
        +GetMetadata()
        +GetMetrics()
        +Get(key)
    }
    Scheduler --> ProfileHandler
    Scheduler --> SchedulerProfile
    SchedulerProfile *-- Filter
    SchedulerProfile *-- Scorer
    SchedulerProfile *-- Picker
    ProfileHandler ..> InferenceRequest
    Filter ..> Endpoint
    Scorer ..> Endpoint
```

`Scheduler.Schedule` 反复调用 `ProfileHandler.Pick`，每次拿到一组要运行的 profile，再用同一个请求与候选端点调用 `SchedulerProfile.runWithLoggerAndTracer`，直到 `Pick` 返回空集合。所有 profile 结果收集完后，`ProfileHandler.ProcessResults` 负责聚合并指出 `PrimaryProfileName`。

```mermaid
flowchart TD
  accTitle: 候选如何经过过滤打分与选择
  N0["候选端点"]
  N1["Filter"]
  N2["停止"]
  N3["Scorer"]
  N4["ScoredEndpoint"]
  N5["Picker"]
  N6["目标端点"]
  N0 -->|"进入过滤"| N1
  N1 -->|"清空候选即停止"| N2
  N1 -->|"候选非空"| N3
  N3 -->|"clamp 到 0 至 1 后加权"| N4
  N4 -->|"提供打分样本"| N5
  N5 -->|"选出目标"| N6
```

一个 profile 内固定执行 Filter、Scorer、Picker：任一 Filter 清空候选即停止；Scorer 分数先 clamp 到 `[0,1]` 再乘权重累加；Picker 从 `ScoredEndpoint` 中选出目标。过滤与打分都没有 error 返回值。

下面代码取自 `pkg/epp/scheduling/scheduler_profile.go` 的 `runWithLoggerAndTracer`。它把无候选拆成两种：饱和度检测器清空返回 `rejected-saturated`，其他清空返回 `rejected-no-endpoints`，下游重试策略不同。

```go
endpoints, drainedBy := p.runFilterPlugins(ctx, logger, tracer, &scopeBuf, request, candidateEndpoints)
if len(endpoints) == 0 {
    if _, ok := drainedBy.(fwkfc.SaturationDetector); ok {
        return nil, errcommon.Error{
            Code:    errcommon.ResourceExhausted,
            Msg:     "no candidate endpoint can accept the request within its capacity limit",
            Headers: map[string]string{errcommon.RequestDroppedReasonHeaderKey: string(errcommon.RequestDroppedReasonSaturated)},
        }
    }
    return nil, errcommon.Error{
        Code:    errcommon.ServiceUnavailable,
        Msg:     "no endpoints available for the given request",
        Headers: map[string]string{errcommon.RequestDroppedReasonHeaderKey: string(errcommon.RequestDroppedReasonNoEndpoints)},
    }
}
// 至少有一个端点后，依次打分与选择。
endpoints, storage := p.runScorerPlugins(ctx, logger, tracer, &scopeBuf, request, endpoints)
result := p.runPickerPlugin(ctx, logger, tracer, &scopeBuf, request, endpoints, storage)
return result, nil
```

三种 profile 用法共用同一套执行器，只在“选哪些 profile、如何合并结果”上不同。Coordinator 用 header 选 profile，P/D 用 disagg handler 按阶段运行，普通单池则由 single handler 校验恰好一个 profile。

| ProfileHandler | 选择规则 | 典型场景 |
| --- | --- | --- |
| `single-profile-handler` | 恰好一个 profile，结果必须非空 | 单池、只做一个调度决策 |
| `header-profile-handler` | 按 `x-llm-d-epp-profile` 选一个 profile，缺省用 default | Coordinator 按阶段复用同一个 EPP |
| `disagg-profile-handler` | 先 decode，再按 decider 运行 encode/prefill，decode 为主结果 | P/D、E/P/D |

读图目标：区分代码兜底与指南显式配置的关系。

```mermaid
flowchart TD
    accTitle: 默认兜底与指南配置的差异
    A([未提供配置]):::entry --> B[加权混合兜底]:::warn
    C([指南显式配置]):::entry --> D[亲和过滤]:::core
    D --> E[负载打分]:::core
    B --> F([最高分选点]):::ok
    E --> F
```

没有任何配置时，`loadDefaultConfig` 才给出加权混合兜底：队列 2.0、KV 使用率 2.0、前缀命中 3.0，由 `max-score-picker` 选最高分。==这是兜底，不是官方指南的默认值==；指南会显式配置亲和过滤与 token 负载打分。

```go
func loadDefaultConfig() *configapiv1.EndpointPickerConfig {
    // 仅在没有显式配置时使用；官方指南会用 EndpointPickerConfig 覆盖这组权重。
    queueScorerWeight := 2.0
    kvCacheUtilizationScorerWeight := 2.0
    prefixCacheScorerWeight := 3.0
    return &configapiv1.EndpointPickerConfig{
        TypeMeta: metav1.TypeMeta{APIVersion: configapiv1.GroupVersion.String(), Kind: "EndpointPickerConfig"},
        Plugins: []configapiv1.PluginSpec{
            {Name: "queue-scorer", Type: endpointattribute.EndpointAttributeScorerType, Parameters: json.RawMessage(defaultQueueScorerParameters)},
            {Name: "kv-cache-utilization-scorer", Type: endpointattribute.EndpointAttributeScorerType, Parameters: json.RawMessage(defaultKVCacheScorerParameters)},
            {Type: prefix.PrefixCacheScorerPluginType},
        },
        // 省略后续 profile 定义；完整代码见 defaults.go
    }
}
```

以上节选自 `pkg/epp/config/loader/defaults.go`，为便于阅读省略了部分字段与常量定义。默认权重只是一个起点：当官方博客宣称默认配置已切换为 token-aware 路由时，它指的是 `guides/optimized-baseline` 等指南显式写入的配置，而不是这段兜底代码。

**设计与实践**

- 核心设计：Filter 处理硬约束，Scorer 处理软偏好，Picker 负责最终选择；ProfileHandler 把单阶段与多阶段调度统一成同一套插件流程。
- 不变量：Filter 无副作用、Scorer 分数归一化到 `[0,1]`、Picker 对同一输入可复现；profile 失败时必须保留错误语义，不能把饱和伪装成无端点。
- 可迁移：把“约束”和“偏好”分开，插件只声明自己读写的端点属性；代价是插件组合与可观测性成本，更简单的替代是硬编码几层 if-else。最小契约是 Filter/Scorer/Picker 三个无状态接口加一个 ProfileHandler。
- 边界测试：构造一个前缀全命中但队列已满的热端点和一个冷端点，验证亲和性门控会打破粘性；再让所有 Filter 清空候选，预期得到 503 且 `x-llm-d-request-dropped-reason` 为 `rejected-no-endpoints`。

**设计与实践（接入与路由子系统）**

- 分工：Proxy 保住连接与流，Session 把协议帧收敛成请求上下文，Director 负责编排准入与调度，Scheduler 专注候选筛选与选择。四者共享同一份 `SchedulingResult`，但谁都不持有完整的 KV 状态。
- 共同保证：请求只有经过调度才会得到目标端点；无端点、饱和与取消分别以不同错误语义回到代理，调用方可以据此决定重试或降级。
- 设计取舍：把状态留在 EPP 进程内换来了低延迟与简单实现，却让 EPP 的横向扩展受到 in-flight 计数与 KV 索引的限制；指南因此常把 EPP 固定为单副本或采用主备。
- 可迁移：先做“纯函数选点 + 薄层协议适配”，再按需要加插件；若暂时不需要多 profile，保留单 profile 与 `max-score-picker` 就足够。最小实现要保留三件事：候选集合、分数可解释、失败原因可区分；验证时用“无端点”“全部饱和”“前缀命中但热点过载”三种场景各跑一次。

### 子系统：状态与流控

模型指标、KV 事件和请求优先级都必须变成“可读状态”，调度与准入才能工作。这个子系统负责异步采集状态，并把等待行为从模型服务器搬到 EPP。

#### 组件：Data Layer

读图目标：看清数据从外部来源进入端点属性，再被调度与流控消费的路径。

```mermaid
flowchart TD
    accTitle: Data Layer 的来源到属性链路
    A([Kubernetes 通知]):::entry --> D[数据层运行时]:::core
    B[模型指标轮询]:::external --> D
    C[端点生命周期事件]:::async --> D
    D --> E[[提取器]]:::async
    E --> F[(端点属性)]:::store
    F --> G[调度插件读取]:::core
    F --> H[流控插件读取]:::core
```

Data Layer 异步运行，不阻塞请求路径。它把轮询指标、Kubernetes 资源变化与端点增删事件统一归一为端点属性；调度器和流控只读属性，不直接抓取模型指标。

三类来源对应三种生命周期：轮询按间隔刷新，通知在资源变化时触发，端点事件在 EPP 增减端点时触发。数据新鲜度本身就是约束：过期的指标不能当作实时容量，默认的容量型饱和度检测器在无端点或容量为零时按饱和处理，避免把空池误判成空闲。

下面这段接口定义在 `pkg/epp/framework/interface/datalayer/plugin.go`。`Extractor[T]` 用泛型固定了三种输入载荷，轮询输入同时带端点与抓取时间，因此属性可以记录数据到底有多新。

```go
// DataSource 是三类来源的公共接口：轮询、Kubernetes 通知与端点事件。
type DataSource interface {
    plugin.Plugin
}

// Extractor 把类型化的输入 T 转为端点属性；T 决定它配对的来源类型。
type Extractor[T any] interface {
    plugin.Plugin
    Extract(ctx context.Context, in T) error
}

// PollInput 把一次抓取的结果与端点、抓取时间绑定在一起。
type PollInput[D any] struct {
    Payload    D
    Endpoint   Endpoint
    ScrapeTime time.Time
}
```

以上节选自 `pkg/epp/framework/interface/datalayer/plugin.go`，注释已翻译。`ScrapeTime` 让消费方可以判断指标新旧；这也是为什么延迟预测、KV 索引这类“慢状态”要作为独立可观测数据源，而不是临时拼进调度器。

**设计与实践**

- 核心设计：来源、提取器与属性解耦，调度与流控不感知外部系统协议；异步采集让请求路径只做内存读取。
- 不变量：任何属性都要带时间或可判定新鲜度；无数据不能默认当作健康。否则缓存索引为空会把全部请求发给冷端点，或让饱和度检测永远放行。
- 可迁移：把遥测归一成带时间戳的属性，插件按需读写；代价是要定义抓取间隔与失效语义，更简单的替代是在请求时现查模型指标。最小契约是“来源→属性”的幂等更新与过期标记。
- 边界测试：停掉指标端点或让抓取超时，验证调度退化为可用端点上的负载选择而不是全部拒绝；再恢复抓取，确认属性在下一个周期内刷新。

#### 组件：Flow Control

读图目标：看准入阶段如何在进入队列前完成身份归类与容量检查，以及不同失败最终落到哪些状态码。

```mermaid
flowchart TD
    accTitle: Flow Control 的准入与拒绝路径
    A([请求到达]):::entry --> B{流控开关开启}:::core
    B -->|否| C[走旧准入路径]:::warn
    B -->|是| D[计算 FlowKey]:::core
    D --> E{容量检查}:::core
    E -->|超限| F[返回 429 或 503]:::danger
    E -->|通过| G[(进入对应队列)]:::store
```

Flow Control 不是 Scheduler 的前置过滤器，而是 Director 的 admission 控制器。开启 `flowControl` gate 后，`FlowControlAdmissionController.Admit` 把请求交给 `FlowController.EnqueueAndWait` 并阻塞，直到请求被派发、过期、取消或拒绝。

FlowKey 由 fairness ID 与 priority 组成：fairness 取自 `x-llm-d-inference-fairness-id`，优先级取自 `InferenceObjective`；缺省 fairness 为 `default-flow`，缺省优先级为 0。可信入口需剥离并注入这些头。

读图目标：容量检查依次核对哪几层上限。

```mermaid
flowchart TD
    accTitle: 入队前的容量检查顺序
    A([入队请求]):::entry --> B{全局字节与请求数}:::core
    B -->|通过| C{优先级带上限}:::core
    C -->|通过| D{单 Flow 上限}:::core
    D -->|通过| E([允许入队]):::ok
    B -->|超限| X([拒绝]):::danger
    C -->|超限| X
    D -->|超限| X
```

容量检查按“全局字节 → 全局请求数 → 优先级带字节 → 优先级带请求数 → 单 Flow 限制”的顺序进行，任何一项超限都不入队。全局容量为 0 表示不限制；优先级带默认 1 GB 与 5000 个请求，`maxRequests` 未配置时会先跟随饱和度检测器发布的动态容量。

```go
// hasCapacity 依次检查全局、优先级带与单 Flow 的字节和请求数上限。
// 返回值 flowLimit 表示拒绝是否只由单 Flow 限制触发，用于区分限流原因。
func (p *Processor) hasCapacity(flowQueue flowcontrol.FlowQueueAccessor, itemByteSize uint64) (ok, flowLimit bool, snapshot contracts.CapacitySnapshot, err error) {
    snapshot, err = p.registry.CapacitySnapshot(flowQueue.FlowKey().Priority)
    if err != nil {
        return false, false, snapshot, err
    }
    global, band := snapshot.Global, snapshot.Band
    if global.CapacityBytes > 0 && global.ByteSize+itemByteSize > global.CapacityBytes {
        return false, false, snapshot, nil
    }
    if global.CapacityRequests > 0 && global.Len+1 > global.CapacityRequests {
        return false, false, snapshot, nil
    }
    if band.CapacityBytes > 0 && band.ByteSize+itemByteSize > band.CapacityBytes {
        return false, false, snapshot, nil
    }
    if band.CapacityRequests > 0 && band.Len+1 > band.CapacityRequests {
        return false, false, snapshot, nil
    }
    // 单 Flow 限制只影响这一个 Flow，不改变全局是否已满的判断。
    flowLimit = flowAtLimit(snapshot, flowQueue, itemByteSize)
    return !flowLimit, flowLimit, snapshot, nil
}
```

以上节选自 `pkg/epp/flowcontrol/controller/internal/processor.go` 的 `Processor.hasCapacity`。队列容量限制 EPP 内存，饱和度判断模型池余量；未 provision 的正优先级降为 0，非正优先级直接报优先级带不存在。

```mermaid
flowchart TD
  accTitle: 请求如何最终进入 Scheduler
  N0["准入"]
  N1["Scheduler"]
  N2["请求"]
  N3["派发循环"]
  N4["优先级带"]
  N5["饱和度检测器"]
  N6["公平策略"]
  N7["排序策略"]
  N0 -->|"准入通过"| N2
  N2 -->|"等待派发"| N3
  N3 -->|"先选优先级带"| N4
  N4 -->|"检查是否允许放行"| N5
  N5 -->|"允许的带内选流"| N6
  N6 -->|"按排序策略取队头"| N7
  N7 -->|"提交请求"| N1
```

准入通过后，请求并不会立刻进入 Scheduler。派发循环先选优先级带，再看饱和度检测器是否允许放行，然后在允许的带内按公平策略选流，最后用排序策略取流内队头。

```mermaid
flowchart TD
    accTitle: Flow Control 的派发循环
    A[(最高优先级带)]:::store --> B{饱和度低于门限}:::core
    B -->|否| C[阻塞并等待回收]:::warn
    C --> A
    B -->|是| D[[按公平策略选流]]:::async
    D --> E{该流有请求}:::core
    E -->|是| F([摘除并派发]):::ok
    E -->|否| D
```

派发一次只放行一个请求。`dispatchItem` 先从队列 `Remove`，成功后才 finalize 为 `Dispatched`，并让饱和度检测器登记一个 dispatch reservation；这个预留只覆盖从“放行”到 in-flight 负载账本接管的短暂窗口。

排序分三层：优先级带顺序、带内公平、流内排序。每个 Flow 独占堆队列，resumed 排在 fresh 之前再比较；默认 `fcfs-ordering-policy` 按入队时间，指南用 `round-robin-fairness-policy` 做租户轮转。

```go
// itemHeap 实现 container/heap.Interface；由所属 priorityQueue 持锁保护，
// 自身不保证并发安全。
type itemHeap struct {
    items  []*heapItem
    policy flowcontrol.OrderingPolicy
}

// Less 让 resumed 请求先于 fresh 请求，同一层内再交给排序策略。
func (h *itemHeap) Less(i, j int) bool {
    hi, hj := h.items[i], h.items[j]
    if hi.resumed != hj.resumed {
        return hi.resumed
    }
    return h.policy.Less(hi.item, hj.item)
}
```

```mermaid
flowchart TD
  accTitle: resumed 为何优先调度
  N0["resumed 请求"]
  N1["被驱逐或重新排队的请求"]
  N2["新请求"]
  N3["priorityqueue"]
  N4["尽快完成"]
  N1 -->|"重新入队"| N3
  N3 -->|"resumed 优先出队"| N0
  N0 -->|"尽快完成"| N4
  N2 -->|"新请求入队"| N3
  N2 -->|"优先级低于 resumed"| N0
```

以上节选自 `pkg/epp/flowcontrol/queue/priorityqueue.go`，注释已翻译。resumed 优先是为了让被驱逐或重新排队的请求尽快完成，避免已经消耗过计算资源的请求再次被新请求挤出。

读图目标：用类型图确认 Flow Control 里“谁拥有队列、谁决定放行、谁决定顺序”，并区分静态类型约束与请求时检查。

```mermaid
classDiagram
    accTitle: Flow Control 的关键类型与依赖
    class FlowController {
        +EnqueueAndWait()
        +ReleaseDispatchReservation()
    }
    class FlowRegistry {
        -flowStates
        -priorityBands
    }
    class priorityBand {
        -queues
        -activeQueues
    }
    class priorityQueue {
        -items
    }
    class SaturationDetector {
        <<interface>>
        +Saturation(ctx, endpoints)
    }
    class FairnessPolicy {
        <<interface>>
        +Pick(ctx, flowGroup)
    }
    class OrderingPolicy {
        <<interface>>
        +Less(a, b)
    }
    FlowController --> FlowRegistry
    FlowRegistry *-- priorityBand
    priorityBand *-- priorityQueue
    FlowController --> SaturationDetector
    priorityBand ..> FairnessPolicy
    priorityQueue ..> OrderingPolicy
```

`FlowRegistry` 是状态容器：`sync.Map` 保存 flow 与 band，原子值保存排序后的优先级列表；`FlowController` 依赖它的数据面接口做入队、租约与容量快照。队列、游标、租约和在途统计都在内存里，进程重启后只剩配置以及从 `InferenceObjective` 重建的 band 拓扑。

类型能保证的是结构约束：`FlowKey` 不可变，改优先级就必须换一个 key；公平策略通过 `NewState` 为每个 band 建独立游标，避免跨租户共享游标。运行时检查的是：优先级带是否存在、某个 Flow 是否超限、饱和度是否到门限，以及请求是否已过期。

```go
// FlowKey 是不可变的复合键：相同 ID、不同 Priority 是两个独立的流实例。
type FlowKey struct {
    ID string
    // Priority 越大优先级越高；它同时决定所属的优先级带。
    Priority int
}
```

以上节选自 `pkg/epp/framework/interface/flowcontrol/flow.go`，注释已翻译。一个租户可以同时以不同优先级进入多个 Flow，每个 Flow 有独立队列与统计；改变优先级意味着新 Flow，旧 Flow 会被 registry 的 GC 回收。

读图目标：把排队请求的进入、取消、拒绝、派发与驱逐串成生命周期，并确认每种终态由谁负责。

```mermaid
stateDiagram-v2
    accTitle: 排队请求的生命周期
    [*] --> 排队中
    排队中 --> 已放行: 容量允许
    排队中 --> 已过期: TTL 到期
    排队中 --> 已取消: 客户端断开
    排队中 --> 已拒绝: 容量超限
    已放行 --> 已驱逐: 高优抢占
    已放行 --> 已完成: 响应结束
    已过期 --> [*]
    已取消 --> [*]
    已拒绝 --> [*]
    已驱逐 --> [*]
    已完成 --> [*]
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已拒绝 | 入队前容量检查失败 | 有端点时为 429；池空时为 503 | 客户端按 `Retry-After` 重试或降级 |
| 已过期 | 排队超过 TTL 或空池 TTL | 有端点时 429 `rejected-ttl-expired`；池空时 503 `rejected-no-endpoints` | 重新提交；更新预期容量 |
| 已取消 | 客户端断开或请求上下文取消 | 返回 503 `rejected-context-cancelled` | 调用方不再等待该请求 |
| 已放行 | 被 Remove 并 finalize | 写入目标端点，进入调度 | in-flight 账本接管，预留释放 |
| 已驱逐 | 开启驱逐且优先级小于 0 | 429 `evicted`，代理立即回复并中断上游流 | 客户端负责重试，需幂等 |
| 已完成 | 响应流到达 EOS | 释放 in-flight 与请求状态 | 结束 |

排队中的 TTL 过期与客户端取消由 `awaitFinalization` 立即 finalize；`translateFlowControlError` 再根据池是否为空把 TTL 过期映射为 429 或 503。`enableEviction` 只针对已派发且优先级为负的请求，而且要求调用方能安全重试。

```go
case errors.Is(err, types.ErrTTLExpired):
    if poolEmpty() {
        // 没有端点时不是背压，而是当前没有服务能力，返回 503。
        return errcommon.Error{Code: errcommon.ServiceUnavailable, Msg: "request timed out in queue and no endpoints are available: " + msg, Headers: map[string]string{errcommon.RequestDroppedReasonHeaderKey: string(errcommon.RequestDroppedReasonNoEndpoints)}}
    }
    return errcommon.Error{Code: errcommon.ResourceExhausted, Msg: "request timed out in queue: " + msg, Headers: map[string]string{errcommon.RequestDroppedReasonHeaderKey: string(errcommon.RequestDroppedReasonTTLExpired)}}
case errors.Is(err, types.ErrContextCancelled):
    return errcommon.Error{Code: errcommon.ServiceUnavailable, Msg: "client disconnected: " + msg, Headers: map[string]string{errcommon.RequestDroppedReasonHeaderKey: string(errcommon.RequestDroppedReasonContextCancelled)}}
```

以上节选自 `pkg/epp/requestcontrol/admission.go` 的 `translateFlowControlError`，只保留 TTL 与取消两个分支。对调用方来说，判断“该重试还是该扩容”比记住内部状态更重要：429 表示还有服务能力但竞争激烈，503 表示此刻没有可用容量。

**设计与实践**

- 核心设计：把排队前移到 EPP，先按优先级带隔离，再在带内做公平共享，最后按饱和度门控派发；请求在排队期间不绑定端点。
- 不变量：每次派发必须先成功摘除再标记 `Dispatched`；预留只能释放一次；过期或取消的项不能继续占用队列与指标。::warning[队列只在内存，EPP 重启会丢失全部排队请求]。
- 可迁移：多租户共享推理池时，用“优先级带 + 每租户队列 + 可插拔排序”替代按 RPS 限流；代价是要维护容量与 TTL 参数，更简单的替代是模型服务器自身的 `max_num_seq`。最小契约是 FlowKey、TTL、容量上限与错误映射。
- 边界测试：把 `maxRequests` 调到很小并发压测，确认超限请求得到 429 并带正确的 `x-llm-d-request-dropped-reason`；再把端点副本置零，确认池空情况下返回 503 而不是无限排队。
- 边界测试：模拟高优先级带阻塞与低优先级在飞，开启 `enableEviction` 后确认只驱逐负优先级请求；关闭该开关时，高优请求应排队而不是抢占。

**设计与实践（状态与流控子系统）**

- 分工：Data Layer 提供带新鲜度的端点状态，Flow Control 消费 FlowKey 与饱和度信号，二者都不直接修改模型服务器；Scheduler 在放行后读取属性做具体选点。
- 共同保证：请求不会在模型队列里无界堆积；队列上限保护 EPP 内存，饱和度保护模型容量；请求在等待期间没有被锁死到某个端点。
- 设计取舍：把等待集中到 EPP 换来了优先级与公平性，但引入了“EPP 自身成为有状态单点”的代价；把队列外置到 Redis 会多一次往返，也改变失败语义。
- 可迁移：先实现单优先级 FIFO 与全局容量，等出现租户竞争再加公平策略与驱逐；最小实现要保留 FlowKey、TTL、容量快照和 429/503 的分类；验证时用“超限”“超时”“池空”“抢占”四个场景各跑一次。

### 子系统：KV 缓存管理

前缀缓存路由的关键不在“算哈希”，而在于让模型服务器、EPP 与请求侧对同一串 token 得到同一个块键，并且只把连续前缀算作命中。这组组件负责这条一致性链路。

#### 组件：KV Indexer 与事件管道

读图目标：模型事件与请求查询如何在块索引处汇合，并产出连续前缀评分。

```mermaid
flowchart TD
    accTitle: KV 事件如何变成可查询的块索引
    A([模型推理]):::external --> B[BlockStored 等事件]:::async
    B --> C[ZMQ 事件池]:::async
    C --> D[[引擎适配器解码]]:::core
    D --> E[(块索引)]:::store
    F([请求 Token 序列]):::entry --> G[[重算块键并查表]]:::core
    G --> E
    E --> H[连续前缀评分]:::ok
```

模型服务器在写入、驱逐、清空缓存块时发布 `BlockStored`、`BlockRemoved`、`AllBlocksCleared` 三类事件；vLLM 与 SGLang 的 ZMQ 消息由 EngineAdapter 解码成统一结构，未知事件类型会跳过并计数。EPP 的 `Pool` 订阅这些主题，并按 Pod 串行应用事件。

EPP 用事件里的 tokens、父块与额外键重算 request key，维护 `requestKey → PodEntry 列表` 与 `engineKey → requestKey` 两套映射。模型给 engine key；另建 request key 是为把多模态、LoRA、cache salt 与 cache group 折进同一链。

```go
const (
    EventTypeBlockStored      EventType = "BlockStored"
    EventTypeBlockRemoved     EventType = "BlockRemoved"
    EventTypeAllBlocksCleared EventType = "AllBlocksCleared"
)

// BlockStoredEvent 是引擎写入缓存块时的事件，字段保留源码命名。
type BlockStoredEvent struct {
    BlockHashes     []uint64
    Tokens          []uint32
    ParentHash      uint64
    BlockSize       int
    DeviceTier      string
    LoraName        *string
    ExtraKeys       [][]any
    GroupIdx        *int
    KVCacheSpecKind KVCacheSpecKind
    MaskMMTokens    bool
}
```

以上节选自 `pkg/kvevents/events.go`，字段与标签保留，省略了与主链路无关的字段与注释。`ParentHash` 与 `ExtraKeys` 是链式键与多模态语义的入口；`LoraName`、`GroupIdx`、`KVCacheSpecKind` 决定这个事件能否进入前缀索引。

| 事件 | 触发条件 | 对索引的影响 |
| --- | --- | --- |
| `BlockStored` | 引擎把块写入缓存 | 解析父块与额外键，重算 request key，写入块索引 |
| `BlockRemoved` | 引擎驱逐块 | 按 Pod、tier 与 group 去重后按 engine key 移除 |
| `AllBlocksCleared` | 引擎清空缓存 | 清空该 Pod 的全部 tier，即使事件带了 tier 也不做局部清 |

读图目标：三类事件如何改变索引，以及父块缺失为何要丢弃。

```mermaid
flowchart TD
    accTitle: KV 事件对索引的影响
    A([BlockStored]):::entry --> B{父块已存在}:::core
    B -->|否| X([丢弃并计数]):::danger
    B -->|是| C([写入该块]):::ok
    D([BlockRemoved]):::entry --> E[按引擎键移除]:::warn
    F([AllBlocksCleared]):::entry --> G[清空全部层]:::warn
```

同一 Pod 的事件必须按序应用，否则父块缺失会让后续块无法续链。无法解析父块或无法映射 LoRA adapter 的 store 事件会被丢弃，避免把不可复用的块写成命中。这样做的代价是索引可能暂时少一块；收益是不会错误复用。

**设计与实践**

- 核心设计：模型服务器是 KV 状态的事实来源，EPP 只维护可重建的近实时视图；事件用 engine key 标识，查询用 EPP 重算的 request key 标识。
- 不变量：父块必须先存在才能续链；同一 Pod 的相同 key 重复条目要按引用计数去重；清空事件必须清全部 tier。::warning[索引中的键与引擎不匹配时，所有精确查找都会静默变成未命中]。
- 可迁移：把“事实来源”留在引擎、把全局视图做成可重建索引；代价是事件延迟与重放窗口，更简单的替代是只做近似前缀路由。最小契约是事件类型、块键算法与版本、以及重建机制。
- 边界测试：让两个相同前缀的请求依次到达，确认第二次命中；再让引擎清空缓存，确认索引同步清空；最后重启 EPP 并观察 replay 窗口之前的前缀是否缺失。

#### 组件：Precise Producer 与 Scorer

读图目标：请求侧如何把 token 序列变成块键，并把匹配结果交给过滤器与负载打分器。

```mermaid
classDiagram
    accTitle: 精确前缀匹配的类型协作
    class Producer {
        +Produce(ctx, request, pods)
    }
    class TokenizedPrompt
    class computeBlockKeysForTokens {
        <<function>>
    }
    class Indexer {
        +MatchBlockKeys(keys, podFilter)
        +ComputeBlockKeysForFormat()
    }
    class PodMatch {
        +WeightedScore
        +MatchedBlocks
        +ConfirmedBlocks
    }
    class PrefixCacheMatchInfo
    class PrefixCacheAffinityFilter {
        +Filter()
    }
    class TokenLoadScorer {
        +Score()
    }
    Producer ..> TokenizedPrompt
    Producer ..> computeBlockKeysForTokens
    Producer ..> Indexer
    Indexer ..> PodMatch
    Producer ..> PrefixCacheMatchInfo
    PrefixCacheAffinityFilter ..> PrefixCacheMatchInfo
    TokenLoadScorer ..> PrefixCacheMatchInfo
```

精确 Producer 消费 token-producer 给出的 `TokenizedPrompt`，按候选端点学到的 CacheFormat 切块。普通模式按 `blockSizeTokens` 分块，SGLang 的 EAGLE/MTP bigram 模式使用重叠页；请求侧还必须带上与事件一致的多模态特征和 cache salt，否则块键会对不上。

Producer 为每个候选端点生成 `PrefixCacheMatchInfo`，写入匹配块数、确认块数、分层命中与总块数。亲和过滤用命中比例决定是否只留热端点，负载打分用未命中 token 估计新增的预填充负载。

```go
func computeBlockKeysForTokens(ctx context.Context, idx kvCacheIndexer,
    tokens []uint32, mmFeatures []fwkrequest.MultiModalFeature, cacheSalt, model string, format kvblock.CacheFormat,
) ([]kvblock.BlockHash, *mmPromptContent, error) {
    blockSizeTokens := format.BlockSize
    cachedPositions := len(tokens)
    if format.Bigram {
        // bigram 页比普通块多一个 token，最后一个 token 作为 lookahead，不参与已缓存位置。
        cachedPositions = max(0, cachedPositions-1)
    }
    var extraFeatures []*kvblock.BlockExtraFeatures
    var mm *mmPromptContent
    if len(mmFeatures) > 0 {
        mmHashes, mmPlaceholders := tokenizer.ConvertMMFeaturesFromUpstream(mmFeatures)
        extraFeatures = kvblock.ComputeBlockExtraFeatures(mmHashes, mmPlaceholders, blockSizeTokens, cachedPositions)
        if blockIndices := multimodalBlockIndices(mmFeatures, blockSizeTokens, len(tokens)); len(blockIndices) > 0 {
            mm = &mmPromptContent{blockIndices: blockIndices, features: mmFeatures}
        }
        if format.MaskMMTokens {
            tokens = maskLabeledMMTokens(tokens, mmFeatures)
        }
    }
    // cache salt 只折进第一块，避免污染后续块的链式哈希。
    extraFeatures = setCacheSalt(extraFeatures, cacheSalt, cachedPositions/blockSizeTokens)
    keys, err := idx.ComputeBlockKeysForFormat(ctx, tokens, model, extraFeatures, format)
    return keys, mm, err
}
```

以上节选自 `blockkeys.go`，注释已翻译。匹配前会截掉引擎无法复用的尾块：普通模式在 prompt 恰为整块时少算一块，bigram 模式按 `max(0, numTokens-2)/blockSize` 截断。

| 用法 | 输入 | 决策作用 | 边界与失败表现 |
| --- | --- | --- | --- |
| `prefix-cache-scorer` | `PrefixCacheMatchInfo` | 软打分，按匹配比例计分，再乘权重 | 没有数据时记 0，退化为负载选择 |
| `prefix-cache-affinity-filter` | 同一份信息 | 硬门控，只保留命中比例达到阈值的端点 | 热端点估计 TTFT 超出容忍时会打开门控 |
| `token-load-scorer` | 未命中 token 与 in-flight token | 按新增预填充负载打分 | 依赖 in-flight token 账本，账本不准会误判 |

**设计与实践**

- 核心设计：请求侧与事件侧用同一套链式块键算法；匹配只统计从第 0 块起的连续链，并按块选择该 Pod 持有的最高 tier 权重。==断链后的块不计分==。
- 不变量：`blockSizeTokens` 必须与引擎的 block size 一致；哈希算法在索引生命周期内不可更换；token 与多模态占位必须与引擎事件同源。::warning[换哈希算法而不清索引与引擎缓存，会让所有精确查找同时未命中]。
- 可迁移：如果只做近似路由，用 token 数估算即可；需要精确命中和多模态时，采用“引擎事件 + 请求侧重算 + 连续链匹配”。代价是 tokenizer 与事件通道的运维成本，更简单的替代是按 Pod 随机或只按负载路由。
- 边界测试：构造共享 2 个块、后续分叉的两个 prompt，确认只计共享的连续前缀；再构造相同文本、不同图片的两个请求，确认多模态 hash 让它们落到不同块键。

**设计与实践（KV 缓存管理子系统）**

- 分工：事件管道保证“索引里有什么”，Precise Producer 保证“这次请求要什么”，Scorer 与 Filter 保证“如何把匹配变成选择”。三者通过统一的 `PrefixCacheMatchInfo` 汇合。
- 共同保证：路由只会把请求送到确实持有连续前缀的端点；引擎不可复用的尾块、过期的投机条目和不同语义的缓存分支不会被误算成命中。
- 设计取舍：精确索引带来更高的命中质量，但要求 tokenizer 与引擎版本对齐、事件可回放、EPP 状态可重建；近似路由更便宜，却在多模态、LoRA 与混合注意力上失真。
- 可迁移：先做近似前缀评分，再把“精确索引”作为独立可选件；最小实现要保留事件类型、链式块键、连续匹配与重建路径；验证时至少覆盖“前缀共享”“父块缺失”“重启恢复”三种情况。

### 子系统：P/D 拆分与执行编排

P/D 把一次推理拆成计算密集的预填充与访存密集的解码。EPP 负责选出角色端点，真正把多个阶段串起来的组件在模型 Pod 内或独立服务里。

#### 组件：Routing Sidecar 与 Coordinator

读图目标：看清 EPP 的一次选择如何驱动 sidecar 完成预填充、KV 传输与解码，以及预填充失败时失败由谁返回。

```mermaid
sequenceDiagram
    accTitle: P/D 请求如何由 sidecar 串联
    box 代理与路由
        participant GW as 代理
        participant EPP as EPP
    end
    box 解码 Pod
        participant SC as Sidecar
        participant DE as 解码引擎
    end
    participant PF as 预填充 Pod
    GW->>EPP: 请求元数据
    EPP-->>GW: 解码与预填充端点
    GW->>SC: 请求与预填充头
    SC->>PF: 预填充请求
    alt 预填充成功
        PF-->>SC: KV 传输参数
        SC->>DE: 解码请求与参数
        DE-->>SC: 生成流
        SC-->>GW: 转发流
    else 预填充失败
        PF-->>SC: 错误状态
        SC-->>GW: 返回失败状态
    end
```

在 P/D 拓扑中，prefill 与 decode 同属一个 `InferencePool`，由 `llm-d.ai/role` 经 `prefill-filter` 与 `decode-filter` 区分。EPP 先选 decode，再由 decider 决定是否选 prefill；prefill 地址写进 `x-llm-d-prefiller-host-port`。

decode Pod 的 sidecar 是 native initContainer，监听 8000 并挡在引擎前。它读取预填充头，把远程预填充返回的 KV 传输参数交给本地解码；没有预填充头时直接走 decoder-only。SSRF 白名单只允许当前 `InferencePool` 的 Pod 与端口，非法预填充头返回 403。

```yaml
initContainers:
  - name: routing-proxy
    image: REPLACE_ROUTING_SIDECAR_IMAGE
    args:
      - --port=8000
      - --kv-connector=nixlv2
      - --secure-serving=false
      # 只允许预填充头指向当前 InferencePool 内的 Pod 与端口，避免 SSRF。
      - --enable-ssrf-protection=true
      - --inference-pool=$(POD_NAMESPACE)/pd-disaggregation
    ports:
      - name: sidecar
        containerPort: 8000
    restartPolicy: Always
```

以上节选自 `disaggregatedset.yaml`，注释为讲解补充。sidecar 必须先于引擎就绪，否则请求会先到引擎而没有预填充协调；guide 把 EPP 固定为 1 副本，因为 in-flight token 账本是进程本地的。

| 维度 | vLLM | SGLang |
| --- | --- | --- |
| decode 端本地预填充 | 可由 decider 选择仅解码 | 无本地预填充路径，必须 `always-disagg-pd-decider` |
| 对端发现 | NIXL side-channel，默认 TCP 5600 | prefill bootstrap server，默认 8998 |
| 取消回收 | prefill 侧 free notification 释放 KV | 无释放通知或回收超时，取消可能把 KV 留在 prefill 直到 Pod 重启 |
| 引擎参数 | `--kv-transfer-config`（guide 用 `NixlConnector`、`kv_producer`） | `--disaggregation-mode` 与 `--disaggregation-transfer-backend=nixl` |

读图目标：预填充失败后 sidecar 是否改走仅解码。

```mermaid
flowchart TD
    accTitle: 预填充失败后的处理路径
    A([带预填充头请求]):::entry --> B[[调用预填充]]:::async
    B --> C{预填充成功}:::core
    C -->|是| F([进入解码]):::ok
    C -->|否| D{可重试错误}:::core
    D -->|是| E{还有额度}:::core
    E -->|是| B
    E -->|否| X([返回失败]):::danger
    D -->|否| X
```

当前代码里，预填充遇到可重试的 5xx 或 gRPC `Unavailable` 时最多重试 `PrefillMaxRetries` 次；重试耗尽或不可重试时把失败原样返回，**不会**改走仅解码。没有预填充头才走 decoder-only。

读图目标：Coordinator 的步骤如何按 YAML 顺序编排。

```mermaid
flowchart TD
    accTitle: Coordinator 的步骤流水线
    A([请求进入协调器]):::entry --> B[媒体处理与渲染]:::core
    B --> C{条件解码命中}:::core
    C -->|是| Z([直接返回]):::ok
    C -->|否| D[按需编码预填充]:::core
    D --> E[解码]:::core
    E --> F([流式返回]):::ok
```

Coordinator 把编排移到独立、无状态的服务。它在每个阶段执行前带 `x-llm-d-epp-profile` 再调网关，让 EPP 重新选点；`conditional-decode` 先用 `Prefer: if-available` 探测，命中就直接返回。

| 维度 | Routing Sidecar | Coordinator |
| --- | --- | --- |
| 调度时机 | 一个 ext_proc 周期选齐各角色 | 每个阶段执行前重新调度 |
| 状态位置 | decode Pod 内，随 Pod 生命周期 | `RequestContext` 随请求，副本无状态 |
| 扩展方式 | 新阶段需要 EPP 与 sidecar 共同改协议 | 在 YAML 中增删步骤，或注册新的 Step |
| 代价 | 额外容器与资源，多阶段决策提前 | 多一次或多次网关往返，需观察额外调度收益 |

**设计与实践**

- 核心设计：EPP 只做无阻塞端点选择，耗时阶段由 sidecar 或 Coordinator 执行；预填充失败有明确归属，重试策略按错误类别决定。
- 不变量：P/D 的预填充与解码端点必须来自同一套角色过滤；sidecar 必须挡在引擎前；未通过白名单的预填充头不能变成出站连接。::warning[Prefill 失败不会静默回退到仅解码，客户端必须处理失败与重试]。
- 可迁移：存在多阶段推理时，区分“选端点”和“驱动阶段”；代价是多进程与多跳，更简单的替代是先不做 P/D。最小契约是角色标签、路由头、KV 传输参数和错误分类。
- 边界测试：让预填充第一次返回 503、第二次成功，确认 sidecar 重试后解码正常；再让预填充持续失败，确认客户端看到失败且解码没有启动；最后去掉预填充头，确认走 decoder-only。
- 边界测试：给 sidecar 传一个不在 InferencePool 内的预填充地址，确认被白名单拒绝并返回 403；SGLang 场景下取消一个已配对但尚未传输的请求，观察 KV 是否要到 Pod 重启才释放。

**设计与实践（P/D 与执行编排子系统）**

- 分工：EPP 负责角色过滤与端点选择；sidecar 或 Coordinator 负责阶段顺序、KV 传输参数与响应流；模型引擎负责真正执行预填充与解码。
- 共同保证：多阶段请求的各角色来自同一版本与同一拓扑；预填充失败不会制造虚假的成功响应；解码只使用预填充返回的 KV 参数。
- 设计取舍：sidecar 路径少一次网关往返，但把编排复杂度压在 decode Pod；Coordinator 以更多调度周期换取逐阶段选择与无状态扩展。二者都会增加可观测性需求。
- 可迁移：先做单阶段路由，再按需加预填充阶段；最小实现要保留“端点选择—阶段执行—KV 参数—错误返回”四段；验证时覆盖成功、重试、持续失败和取消四种路径。

### 子系统：离线与异步服务

这两类工作负载把提交与执行解耦：客户端不持长连接等结果，Router 也不感知作业的文件级状态。它们复用同一个 Router，但不复用协作层。

#### 组件：Batch Gateway 与 Async Processor

读图目标：理解一次批处理作业和一条异步消息分别经过哪些进程与持久状态。

```mermaid
flowchart TD
    accTitle: 批处理作业与异步消息的入口
    A([上传文件并创建作业]):::entry --> B[Batch API]:::core
    B --> C[(PostgreSQL 作业状态)]:::store
    B --> D[[Batch Processor]]:::async
    X([写入队列消息]):::entry --> E[Async Processor]:::async
    E --> G[[Worker Pool 与门控]]:::core
    D --> R([调用 Router]):::external
    G --> R
```

Batch Gateway 是 OpenAI 兼容的文件与作业 API：`/v1/files` 管 JSONL，`/v1/batches` 建作业。当前文档写明作业与文件元数据、优先级队列与状态都在 PostgreSQL，文件可放共享文件系统、S3 或 GCS；只有 `dispatchMode=async` 才另用 Redis/Valkey 或实验性的 PostgreSQL SQL 管推理请求队列。部署时必须先有 PostgreSQL，而不是只依赖 Redis。

Batch Processor 拉取作业、解析文件、按模型并发调用 Router 并写输出文件；恢复依赖 PostgreSQL 的 fenced lease 与检查点，GC 回收过期作业与文件。API 默认要求可信代理注入 `X-MaaS-Username`，直连会让调用方自选租户。

```mermaid
flowchart TD
  accTitle: 独立消息如何入池与返回
  N0["独立消息"]
  N1["队列级门"]
  N2["worker pool"]
  N3["pool 级准入"]
  N4["结果队列"]
  N5["瞬时错误"]
  N6["退避重入队"]
  N0 -->|"含 id deadline"| N1
  N1 -->|"按 worker_pool_id 入池"| N2
  N2 -->|"仅 pool 级生效"| N3
  N3 -->|"成功写结果"| N4
  N2 -->|"瞬时错误"| N5
  N5 -->|"退避"| N6
  N6 -->|"重入队"| N0
```

Async Processor 面向独立消息：消息带 `id`、`deadline` 与 `payload`，先过队列级门，再按 `worker_pool_id` 并入 worker pool；`wait-on-refuse` 与 `tier-priority-admission` 只在 pool 级生效。成功写结果队列，瞬时错误退避重入队。

```yaml
requestMergePolicyConfig:
  type: "tier-priority"
  parameters:
    # 六个优先级通道由 classification 与 tier 组合而来。
    lane_objectives:
      reserved-interactive: "reserved-interactive"
      reserved-async: "reserved-async"
      reserved-batch: "reserved-batch"
workerPools:
  - id: "teams"
    workers: 16
    gate_type: "tier-priority-admission"
    gate_params:
      saturation_gate: "prometheus-saturation"
      tier_label: "tier"
```

以上节选自该 guide 的 `ap` 配置，注释为讲解补充。队列级 `redis-quota` 在分类模式标出 reserved 与 overflow，再由 pool 的 admission gate 决定保留、丢弃或退回。

| 维度 | Batch Gateway | Async Processor |
| --- | --- | --- |
| 工作单位 | 文件、作业与批次内单请求 | 独立消息 |
| 持久状态 | PostgreSQL 元数据与检查点，对象存储文件 | broker 队列、结果队列与 deadline |
| 失败恢复 | fenced lease 让其他 processor 续跑 | 瞬时错误重入队，deadline 到期放弃 |
| 与 Router 关系 | 逐请求 HTTP 调用 | 逐消息 HTTP 调用，带 deadline 传播 |

**设计与实践**

- 核心设计与不变量：离线作业把持久状态放在数据库与对象存储，进程本身尽量无状态；==deadline 与检查点是比“重试次数”更强的不变量==。::warning[直连 Batch API 会绕过租户认证，生产必须只让可信入口访问]
- 设计取舍：复用 Router 让离线流量也享受路由与流控，代价是离线流量与在线流量竞争同一池；Batch Gateway 用多套存储换可恢复性，Async Processor 用门控换可控的派发速率。
- 可迁移：作业型系统先做“数据库租约 + 幂等提交 + 检查点”，队列型系统先做“deadline + 退避 + 结果队列”；更简单的替代是同步调用加客户端重试。最小契约是幂等键、租约、deadline 与错误分类。
- 边界测试：在 Processor 写出一半结果时杀进程，确认租约过期后另一个实例从检查点续跑且重复请求不重复计费；把 worker 指向返回 429 的契约测试服务，确认按退避重入队、过期消息被放弃。

### 子系统：拓扑与供给控制面

这一组组件不在请求热路径上，却决定了候选端点何时出现、何时按新版本切换，以及“扩了副本”何时变成“能服务”。

#### 组件：拓扑与扩缩容控制面

读图目标：弄清 EPP 指标如何变成副本数，以及为什么“期望副本增长”不等于“可以服务”。

```mermaid
flowchart TD
    accTitle: 基于 EPP 指标的扩缩容反馈环
    A[(EPP 指标)]:::store --> B[Prometheus]:::external
    B --> C[KEDA 触发器]:::core
    C --> D[HPA 期望副本]:::core
    D --> E[[调整模型副本]]:::async
    E --> F[就绪端点变化]:::warn
    F --> A
    G[模型冷启动]:::warn -.-> E
```

EPP 在 9090 端口暴露指标，Prometheus 抓取后由 KEDA 的 Prometheus scaler 计算查询，KEDA 生成并拥有 HPA，由 HPA 调整模型 Deployment 或 DisaggregatedSet 的副本。用户只需创建 `ScaledObject`，不应再手写第二个 HPA；删除 `ScaledObject` 不会删除工作负载。

队列与饱和度指标依赖 `flowControl` gate，未开启时相关序列不产生。常见触发器有队列长度、在飞请求与池级饱和度；`AverageValue` 阈值按每副本目标，饱和度阈值是池级信号。

```yaml
triggers:
  - type: prometheus
    name: epp-running-requests
    metricType: AverageValue
    metadata:
      serverAddress: http://llmd-kube-prometheus-stack-prometheus.llm-d-monitoring.svc.cluster.local:9090
      query: >-
        sum(llm_d_epp_request_running{namespace="${NAMESPACE}",service="${EPP_SERVICE}",model_name="${MODEL}"})
      threshold: "16"
```

以上节选自 `scaledobject.yaml`。另一个触发器读 `llm_d_epp_flow_control_queue_size`；仅当负载超过 admission ceiling 时队列才增长，因此 guide 同时用 running requests 作为中等负载的扩容信号。

读图目标：扩容决策、Pod 就绪与缩零各自改变什么。

```mermaid
flowchart TD
    accTitle: 扩容就绪与缩零的不同阶段
    A([负载上升]):::entry --> B[增加期望副本]:::core
    B --> C[[模型冷启动]]:::async
    C --> D([就绪端点增加]):::ok
    E([负载归零]):::entry --> F{稳定窗结束}:::core
    F -->|是| G([缩到零]):::warn
    G -->|重启| H([排队请求丢失]):::danger
```

模型冷启动会显著拉长“副本已创建”到“可服务”的时间；指南用 300 秒的扩缩容稳定窗抑制过冲，并用 15 秒的轮询间隔。把 EPP 扩到零时，排队请求暂存在 EPP 内存里；EPP 重启会丢失未调度请求，这是 scale-to-zero 必须接受的语义。

| 资源 | 职责 | 状态归属 | 失败或边界 |
| --- | --- | --- | --- |
| `InferencePool` | 选择 Pod、声明 target port 与 EPP 引用 | Kubernetes CRD | `failureMode` 决定 EPP 失联时的行为 |
| `DisaggregatedSet` | 把多个 role 作为统一版本与切片滚动 | Kubernetes CRD 与控制器 | 异步调和，不在请求热路径；版本门控影响可用容量 |
| `ScaledObject` | 声明指标触发与伸缩范围，生成 HPA | Kubernetes CRD | 指标无数据时不会扩容 |
| HPA | 计算并执行期望副本数 | Kubernetes 控制器 | 受 sync period 与 stabilization 影响 |

**设计与实践**

- 核心设计：把需求信号（队列、饱和度、在飞请求）与执行（HPA 调整副本）分开，KEDA 只做指标桥接；稳定窗和基于就绪端点的观测用来处理模型冷启动。::success[验收标准是队列开始吸收负载、期望副本上升、就绪端点最终追上，而不是只看 Pod 数量]
- 不变量：同一工作负载只由一个 HPA 控制；扩容前要确认指标源存在；缩容不能只看 CPU，要看是否还有排队需求。::principle[扩容决策与可服务容量是两件事，验收时要分别观察]。
- 可迁移：队列型负载用“队列深度 + 在飞请求”驱动扩缩容；代价是冷启动期间会过冲或排队，更简单的替代是固定副本加利用率 HPA。最小契约是稳定指标、扩缩容上下界与冷却/稳定窗。
- 边界测试：逐步加压直到队列非零，记录 HPA 期望副本与 `ready_endpoints` 的时间差；保持负载并验证稳定窗内不抖动；缩到零后再发请求并重启 EPP，确认排队请求丢失、客户端收到连接错误。

**设计与实践（拓扑与供给控制面）**

- 分工：`InferencePool` 给出候选与接线，`DisaggregatedSet` 管角色版本与滚动，KEDA 与 HPA 管副本数；三者都通过 Kubernetes API 异步调和，不在请求热路径上。
- 共同保证：扩缩容与滚动都只通过就绪端点影响路由；版本门控让不同角色按同一版本切换。需要接受的是，更新与扩容都会短暂减少可用容量。
- 设计取舍：把供给交给声明式控制器，换来与 Kubernetes 生态一致的回滚和观测；代价是控制环延迟与冷启动，无法像进程内扩线程那样立刻生效。
- 可迁移：先声明版本与就绪端点，再接需求信号；最小实现要保留 role 标签、版本门控与就绪端点检查；验证时同时注入“扩容中”“预填充失败”“解码无容量”三种扰动。

## 核心运行链路

沿用系统全景里的 32k token 请求，下面沿四个场景追踪：普通成功、排队失败与 EPP 失联、KV 事件到精确命中、以及 Coordinator 的逐阶段调度。图中的状态变更与失败分支都来自前文的源码或配置。

### 场景一：普通请求成功路径

读图目标：一个请求从 HTTP 入口到 SSE 响应，经过了哪些同步调用、异步排空与状态提交点。

```mermaid
sequenceDiagram
    accTitle: 普通推理请求的成功路径
    participant C as 客户端
    participant P as 代理
    participant F as Flow Control
    participant S as 调度器
    participant M as 模型服务器
    C->>P: POST /v1/chat/completions
    P->>F: ext_proc 头与体
    F->>F: 按 FlowKey 排队
    Note over F: 饱和度低于门限才放行
    F->>S: 放行请求
    S->>S: Filter 到 Pick
    S-->>F: 目标端点
    F-->>P: 目标端点与队列耗时
    P->>M: 转发请求
    M-->>P: 流式响应块
    P-->>C: SSE 响应
    Note over P,M: 响应体经过 EPP 时由 Session 统计并在结束释放
```

关键的提交点是 `x-gateway-destination-endpoint` 写回代理，端点直到此时才被确定。排队时长会以 `x-llm-d-flow-queue-duration-ms` 写入响应（`buildResponseHeaderMutations`，仅在流控放行后），便于把“排队等”与“模型算”分开看。

响应结束时，Session 调用响应体处理器并释放 in-flight 账本；这依赖 `FULL_DUPLEX_STREAMED`。如果代理缓冲了响应，EPP 只能看到头，无法在 EOS 清理 token 账本。==状态释放点必须绑定响应结束，而不是首 token==。

| 观察点 | 预期表现 | 说明 |
| --- | --- | --- |
| 目标头 | `x-gateway-destination-endpoint` 指向选中的 Pod | 由调度结果的主 profile 决定 |
| 排队耗时 | 响应含 `x-llm-d-flow-queue-duration-ms` | 仅 Flow Control 放行后出现 |
| 决策指标 | 调度成功与目标端点计数增加 | 可在 `/debug/scheduling/recent` 与指标中观察 |
| 流式响应 | 按块返回，不被完整缓冲 | 依赖响应体模式与代理配置 |

### 场景二：失败、超时与 EPP 失联

读图目标：当排队超时、客户端遇到 429，或 EPP 本身不可达时，谁返回状态，谁决定下一跳。

```mermaid
sequenceDiagram
    accTitle: 排队超时与 EPP 失联时的失败归属
    participant C as 客户端
    participant P as 代理
    participant F as Flow Control
    participant S as 调度器
    C->>P: 请求
    alt EPP 可达
        P->>F: ext_proc 帧
        alt 容量允许
            F->>S: 放行
            S-->>F: 目标端点
            F-->>P: 写目标端点
            P-->>C: 流式响应
        else TTL 到期
            F-->>P: 429
            P-->>C: rejected-ttl-expired
        end
    else EPP 不可达
        P->>P: FailOpen 直接转发
        P-->>C: 200 但无流控
    end
```

两条失败路径的责任不同：TTL 到期由 EPP 返回明确状态，客户端可按原因重试；EPP 进程真正不可达时，EPP 已无法返回任何状态，行为完全由代理的 `failureMode` 决定。

优雅关闭时 EPP 仍能返回 503 `rejected-shutting-down`，客户端应重试；突然崩溃则连接断开。`FailOpen` 下可用性保住了，但请求不再经过流控与亲和性。::warning[把 FailOpen 当作“高可用”时要接受策略失效，而不是只看请求成功率]。

### 场景三：KV 事件与精确命中

读图目标：引擎事件线与请求查询线如何在块索引处汇合，以及投机条目何时被写入匹配结果。

```mermaid
sequenceDiagram
    accTitle: KV 事件与请求查询如何汇合
    participant MS as 模型服务器
    participant PO as KV 事件池
    participant IX as 块索引
    participant PR as 精确 Producer
    participant SC as 调度器
    MS->>PO: BlockStored
    PO->>IX: 重算块键并写入
    Note over MS,IX: 另一条线：请求到达 EPP
    SC->>PR: 请求与候选端点
    PR->>PR: token 转连续块键
    PR->>IX: 查询每端点前缀
    IX-->>PR: 连续匹配与分层
    PR-->>SC: PrefixCacheMatchInfo
    SC->>SC: 亲和过滤与负载打分
```

事件线与请求线并发，路由发生时最新块可能还没确认。`SpeculativeIndex` 在 PreRequest 阶段补一条短 TTL 提示，匹配时与 confirmed 条目合并，但 `ConfirmedBlocks` 只统计引擎事件写入的条目。

索引重启后依赖 vLLM 的事件 replay 或新的 live 事件重建；SGLang 没有 replay buffer。新的 EPP 副本在 replay 窗口之外可能看不到已缓存的前缀，因此精确索引当前不是 HA-safe 的。

### 场景四：Coordinator 的逐阶段调度

读图目标：Coordinator 如何作为 Gateway 的客户端，在每个阶段前重新获取端点，并通过探测提前结束。

```mermaid
sequenceDiagram
    accTitle: Coordinator 如何逐阶段调用 EPP
    participant C as 客户端
    participant CO as Coordinator
    participant GW as 网关
    participant E as EPP
    participant W as 模型工作器
    C->>GW: 请求
    GW->>CO: 默认路由
    CO->>GW: 解码探测请求
    GW->>E: 选择解码端点
    E-->>GW: 端点或拒绝
    alt 可直接解码
        GW->>W: 转发请求
        W-->>C: 流式响应
    else 需要预填充
        CO->>GW: 预填充阶段请求
        GW->>E: 选择预填充端点
        E-->>GW: 预填充端点
        GW->>W: 转发预填充
        W-->>CO: KV 参数
        CO->>GW: 解码阶段请求
        GW->>E: 选择解码端点
        E-->>GW: 解码端点
        GW->>W: 转发解码
        W-->>C: 流式响应
    end
```

Coordinator 在每个阶段真正执行前才调用网关，所以解码端点是在预填充完成后按最新状态选的。这能在解码竞争不均时减少尾部排队，但多一次调度也有成本，预填充后等待解码槽位仍可能超时。

如果 EPP 没有配置能认领 `Prefer` 的 gate 插件，探测会得到 412，Coordinator 会把每个请求都送进完整级联。这不是错误，但条件解码失去了收益。

| 场景 | 状态提交或释放点 | 失败后责任方 | 可观测信号 |
| --- | --- | --- | --- |
| 普通成功 | 写回端点；响应 EOS 释放 in-flight | 代理与 EPP | 决策日志、排队耗时、流式 token |
| 排队超时 | finalize 为 `QueueOutcomeEvictedTTL` | EPP 返回 429 或 503 | `rejected-ttl-expired` 或 `rejected-no-endpoints` |
| EPP 失联 | 代理按 `failureMode` 本地决定 | 代理 | `FailOpen` 下 200 且无流控；`FailClose` 下 503 |
| 精确命中 | `BlockStored` 写入 confirmed；hint 在 TTL 后淘汰 | 索引与 Producer | `PrefixCacheMatchInfo`、索引重建日志 |
| Coordinator 探测 | 204 或 412 表示未命中并继续；2xx 响应直接完成 | Coordinator 与 EPP | 探测次数、阶段耗时、额外调度往返 |

## 关键机制与设计取舍

下面四项机制最能体现 llm-d 的取舍：亲和性不是永远正确、容量与饱和度要分开、精确缓存是概率性事实、P/D 的失败必须按阶段归属。每项都先看约束如何进入决策，再看它的代价。

### 机制：亲和性门控与饱和打破

读图目标：为什么“有缓存就一定粘住”会变成热点，以及负载门控如何打开候选集。

```mermaid
flowchart TD
    accTitle: 亲和性过滤器如何决定保留哪些端点
    A([候选端点]):::entry --> B[读前缀匹配比例]:::core
    B --> C{命中达到阈值}:::core
    C -->|否| D[保留全部端点]:::warn
    C -->|是| E{热端点 TTFT 超限}:::core
    E -->|否| F[只保留热端点]:::ok
    E -->|是| G{冷端点未过载}:::core
    G -->|否| F
    G -->|是| H([保留全部或热加冷]):::ok
```

`prefix-cache-affinity-filter` 先按 `AffinityThreshold` 把端点分成 sticky 与 non-sticky；没有 sticky、只有一个候选或开启探索时直接保留全部。存在 sticky 时才进入负载门控。

负载门控比较热端点与冷端点的估计 TTFT：`TTFT_ms ≈ inFlightTokens / PeakPrefillThroughput × 1000`，差值超过 `MaxTTFTPenaltyMs` 就打开门控。冷端点若高于 `MaxColdKVCacheUsage`，不会被当作转移目标。

```go
// TTFT 负载门控：热端点比最好的冷端点慢出容忍上限时，打破粘性。
penalty := bestStickyTTFT - bestNonStickyTTFT
if penalty > p.config.MaxTTFTPenaltyMs {
    p.decide(request, span, OutcomeLoadOverride)
    if len(eligibleNonSticky) == len(nonSticky) {
        // 所有非 sticky 端点都可用时，保留完整候选集。
        return endpoints
    }
    kept := make([]fwksched.Endpoint, 0, len(sticky)+len(eligibleNonSticky))
    kept = append(kept, sticky...)
    kept = append(kept, eligibleNonSticky...)
    return kept
}
```

以上节选自 `plugin.go`，合并了同一分支内的语句，注释为讲解补充。默认值 `AffinityThreshold=0.80`、`MaxTTFTPenaltyMs=5000`、`MaxColdKVCacheUsage=0.85`；`peakPrefillThroughput` 则按参考硬件校准。

这把亲和从加权分数变成有条件的硬约束：热端点没推高 TTFT 时留在缓存，超线后冷端点回到候选集，由负载打分器决定。这是设计取舍而非源码结论；官方理由是行为可解释且参数可由一次校准得出。

| 方案 | 无配置兜底加权混合 | 指南的 matched 配置 |
| --- | --- | --- |
| 决策形态 | 多个分数按权重相加 | 一个亲和阈值加一个负载容忍 |
| 离开热端点的条件 | 权重与各分数共同作用 | 估计 TTFT 差值超过容忍 |
| 主要风险 | 指标耦合、调参依赖工作负载 | 吞吐参数不能跨硬件或引擎照搬 |
| 适用场景 | 没有校准数据时的起点 | 已识别瓶颈为预填充或解码槽位 |

- 设计取舍：门控把“缓存命中”与“不排队”放在同一个条件里，避免亲和性把热端点压垮。代价是热端点的 TTFT 估计必须可信；高方差流量可改用 `ttftSource=latencyPredictor`，但需要额外的预测器与训练成本。
- 复现提示：先用近似前缀信息跑通门控，再用精确匹配替换输入；把 `peakPrefillThroughput` 和 `maxTTFTPenaltyMs` 作为两个独立参数记录，并在压测里分别扫阈值与吞吐。若无法校准，保留加权混合更稳妥。

### 机制：队列容量与饱和度两级门控

读图目标：一个请求在入队前与派发前分别受哪两个门控约束，为什么必须分开。

```mermaid
flowchart TD
    accTitle: 入队与派发的两级门控
    A([入队请求]):::entry --> B{全局与带容量}:::core
    B -->|超限| X[429 或 503]:::danger
    B -->|通过| C{单 Flow 容量}:::core
    C -->|超限| X
    C -->|通过| E[(等待派发)]:::store
    E --> F{饱和度低于门限}:::warn
    F -->|否| G[阻塞等待回收]:::warn
    F -->|是| H([放行到调度]):::ok
```

容量和饱和度是两级。容量检查发生在入队前，按全局、优先级带、单 Flow 的顺序保护 EPP 的请求数与字节预算；饱和度检查发生在派发前，保护模型池的并发或 KV 容量。前者的参数由运维设置，后者的信号来自模型指标或并发检测器。

`maxBytes` 与 `maxRequests` 为 0 表示不限；优先级带默认有 1 GB 与 5000 个请求的上限。队列项即使已 finalize 但尚未被清扫，也计入物理占用，避免瞬时超卖。

```go
// dispatchItem 先摘除队列项，再登记 dispatch 预留并 finalize 为 Dispatched。
removedItemAcc, err := managedQ.Remove(itemAcc.Handle())
if err != nil {
    // 清理循环可能已异步移除该项；这不是错误，结束本轮派发即可。
    return false, nil
}
removedItem := removedItemAcc.(*FlowItem)
defer removedItem.ReleaseRequestBody()
// 若请求在摘除前已被异步 finalize，不再为它登记预留。
if finalState := removedItem.FinalState(); finalState != nil {
    p.recordDrop(finalState.Outcome)
    return false, nil
}
reservationTracker, tracksReservations := p.saturationDetector.(flowcontrol.DispatchReservationTracker)
reserved := tracksReservations && reservationTracker.ReserveDispatch(req.ID())
removedItem.FinalizeWithError(nil)
if outcome := removedItem.FinalState().Outcome; outcome != types.QueueOutcomeDispatched {
    if reserved {
        reservationTracker.ReleaseDispatch(req.ID())
    }
    p.recordDrop(outcome)
    return false, nil
}
p.drain.recordDispatch(key.Priority, p.clock.Now())
return true, nil
```

以上节选自 `processor.go` 的 `Processor.dispatchItem`，注释为讲解补充。派发后到进入 `InFlightLoadProducer` 账本之间有窗口；`ReserveDispatch` 把 pending 计入饱和度，成功或失败时都会释放。

| 边界 | 保护对象 | 触发时机 | 误配后果 |
| --- | --- | --- | --- |
| 队列容量 | EPP 内存与请求数 | 入队前 | 太大导致 EPP OOM；太小导致过早 429 |
| 饱和度 | 模型并发或 KV 容量 | 派发前 | 太大导致模型过载；太小导致 GPU 空闲 |
| 调度器 Filter | 具体候选端点 | 选点阶段 | 与流控门限叠加时可能提前清空候选 |
| 驱逐 | 已在飞的负优先级请求 | 高优阻塞时 | 被驱逐方必须能安全重试，否则会出现重复结果 |

- 源码事实：`hasCapacity` 在检查时会计入“已 finalize 但未清扫”的僵尸项；每次派发都只允许一项，且有预留释放的明确路径。
- 设计推断：容量与饱和度分开，是为了让 EPP 和模型各自守自己的资源边界；如果合成一个阈值，就无法独立调“EPP 能排多少”和“模型能吃多少”。
- 竞态边界：异步 finalize 与派发摘除之间用 `Remove` 的结果判定；请求取消或超时由 `awaitFinalization` 立即 finalize。生产中最容易忽略的是客户端断开后的 in-flight 账本，它依赖响应 EOS 或 TTL reaper 释放。

### 机制：精确前缀的证据分层与投机索引

读图目标：confirmed 与 speculative 两种条目如何进入同一次匹配，但承担不同的可信度。

```mermaid
flowchart TD
    accTitle: 确认块与投机块如何影响匹配
    A([请求块键]):::entry --> B{索引有连续前缀}:::core
    B -->|否| C[匹配长度为零]:::warn
    B -->|是| D{条目来自引擎事件}:::core
    D -->|是| E[计入确认块]:::ok
    D -->|否| F[计入投机块]:::warn
    E --> G([按 tier 权重累加]):::ok
    F --> G
    G --> H([形成 PrefixCacheMatchInfo]):::ok
```

匹配从第 0 个块开始沿链走查，任何一块缺失就终止；每个块取该 Pod 持有的最高 tier 权重，确认块只统计引擎事件写入的条目。投机条目一出现就截断确认链，但仍可贡献加权命中分。

投机索引在路由决定后写入，默认 TTL 2 秒；当前代与上一代各存一份，`Run` 每 TTL 轮转一次，只有两代都过期才丢弃旧代。请求在首 token 前失败时可提前 `Release`，自然完成则让 hint 随 TTL 过期。

```go
// Run 每隔 TTL 轮转一次代际，直到上下文结束。
// 轮转间隔至少一个 TTL，因此一代条目被丢弃时，写入它的所有 hint 都已过期。
func (s *SpeculativeIndex) Run(ctx context.Context) {
    if s.ttl <= 0 {
        <-ctx.Done()
        return
    }
    timer := time.NewTimer(s.ttl)
    defer timer.Stop()
    for {
        select {
        case <-ctx.Done():
            return
        case <-timer.C:
            s.rotate()
            timer.Reset(s.ttl)
        }
    }
}
```

```mermaid
flowchart TD
  accTitle: Match 如何匹配并记录 hint
  N0["SpeculativeIndex.Run"]
  N1["Match"]
  N2["首块候选"]
  N3["连续 hint"]
  N4["hint 记录"]
  N5["非正 TTL"]
  N0 -->|"调用 Match"| N1
  N1 -->|"用首块建候选"| N2
  N2 -->|"按 Pod 查找连续 hint"| N3
  N3 -->|"TTL 为正记录"| N4
  N3 -->|"TTL 非正跳过"| N5
```

以上节选自 `pkg/kvcache/speculative.go` 的 `SpeculativeIndex.Run`，注释已翻译。`Match` 会先用首块建候选，再按 Pod 查找连续 hint；非正 TTL 不会记录 hint。

读图目标：一次路由决策到真实事件到达之间的时间窗。

```mermaid
flowchart TD
    accTitle: 投机提示覆盖的事件窗口
    A([路由决策完成]):::entry --> B[[写入短时提示]]:::async
    B --> C([下个请求读到提示]):::ok
    D([引擎事件到达]):::entry --> E[转为确认块]:::ok
    E -.->|覆盖提示| C
    B -.->|TTL 到期| F([提示失效]):::warn
```

为什么需要投机？路由决策与引擎 `BlockStored` 到达之间有窗口；如果同一前缀的第二个请求在这段时间到达，没有 hint 就会误判为冷端点。投机只补这个窗口，不替代 confirmed：`ConfirmedBlocks` 只累计非投机条目。

confirmed 索引随进程丢失，也不跨副本共享；vLLM 可用 replay 回填有限窗口，SGLang 没有 replay buffer，gap 会清掉该 Pod 状态。新 EPP 副本可能暂时看不到重启前已缓存的前缀。::warning[投机 TTL 过长会引向尚未缓存的端点，过短则覆盖不了事件窗口]。

- 设计取舍：用短 TTL 的投机提示换低延迟，代价是误导风险；用确认条目保证可复用性，代价是事件延迟。把两者放在同一匹配里累加，是在准确性与及时性之间取折中。
- 复现提示：把投机索引实现成“两代 map + 定时轮转”，不要写进持久索引；匹配时分别累积 confirmed 与 weighted 两个值，前者供 SLO 判断，后者供亲和评分。边界测试可用“两台 EPP、同一前缀、先后路由”的场景观察副本间 hint 不共享。

### 机制：P/D 失败归属与 Coordinator 的逐阶段调度

读图目标：P/D 请求在不同失败点由谁负责，以及 Coordinator 把单次调度拆成多次后改变了什么。

```mermaid
flowchart TD
    accTitle: P/D 请求的失败归属与重试路径
    A([EPP 选出端点]):::entry --> B{请求带预填充头}:::core
    B -->|否| C[仅解码]:::ok
    B -->|是| D[[Sidecar 发预填充]]:::async
    D --> E{预填充成功}:::core
    E -->|否| F[重试后返回失败]:::danger
    E -->|是| G[解码并流式返回]:::ok
    H[Coordinator]:::core -.->|每阶段重新调度| D
```

P/D 的失败归属按阶段划分：预填充失败由 sidecar 在客户端响应前发现；可重试的 5xx 与 gRPC `Unavailable` 会按退避重试，超出次数或不可重试就返回失败，不进入解码。解码阶段失败则由解码响应流承担。

Coordinator 把预填充与解码拆成两个独立的调度周期；代价是多一次网关往返，且预填充完成后可能等不到解码槽位。`conditional-decode` 用一次探测提前结束，需要 EPP 侧有 gate 插件，否则默认 412 走完整级联。

```go
retryLoop:
for attempt := 0; ; attempt++ {
    pw = &bufferedResponseWriter{}
    prefillTimedOut, prefillErr = s.servePrefillAttempt(prefillHandler, pw, preq, setPrefillReq)
    clientGone = preq.Context().Err() != nil
    // 只在客户端仍在、错误可重试且重试次数未耗尽时继续重试。
    if clientGone || errors.Is(prefillErr, errPrefillResponseTooLarge) ||
        !leg.shouldRetryPrefill(pw) || attempt >= s.config.PrefillMaxRetries {
        break
    }
    select {
    case <-time.After(s.config.PrefillRetryBackoff):
    case <-preq.Context().Done():
        break retryLoop
    }
}
```

以上节选自 `connector_nixlv2.go` 的 `runNIXLV2Serial`，省略了日志字段，注释为讲解补充。`shouldRetryPrefill` 只对 502/503/504 返回真；预填充请求体先缓冲，失败时能原样返回错误状态。

- 源码事实：当前 sidecar 在预填充失败时不会切到仅解码；只有请求没有预填充头时才走 decoder-only。早期材料与当前实现的这一差异，应在升级或迁移时核对。
- 设计取舍：sidecar 路径短，但阶段契约压在请求头里，EPP 与 sidecar 必须同步演进；Coordinator 把阶段顺序变为 YAML，代价是多跳、额外调度与更复杂的可观测性。
- 选择条件：解码竞争明显、请求大小差异大、需要按阶段选择端点时，Coordinator 的收益更大；预填充是瓶颈、只有一个可选项时，多一次调度更可能增加 TTFT。

| 机制 | 得到的好处 | 主要代价 | 适用边界 |
| --- | --- | --- | --- |
| 亲和门控 | 减少重复预填充；行为可解释 | 依赖校准与 TTFT 估计 | 缓存复用明显、负载可预测 |
| 两级门控 | 同时保护 EPP 内存与模型容量 | 参数多、需要观测队列与饱和度 | 多租户、突发流量 |
| 精确索引与投机 | 更高命中质量；覆盖事件窗口 | tokenizer、事件通道、重建成本 | 长前缀、多模态、Agent 工作负载 |
| P/D 与 Coordinator | 独立扩缩预填充和解码；逐阶段选择 | 多跳、版本协同、取消回收 | 中大型模型、长提示、异构拓扑 |

## 深入分析

前文的组件、链路与机制都可以落在一张“仓库到运行时”的映射表和一份最小实现上。下面把实现归属、接入步骤与部署边界单独摊开，再把选型与排障分开画成决策图。

### 仓库分层：实现、集成与指南

读图目标：同一套 `EndpointPickerConfig` 与 YAML 如何跨越三个仓库，最终落到运行时对象。

```mermaid
flowchart TD
    accTitle: 仓库与运行时的对应关系
    subgraph REPO[代码与配置仓库]
        R1[llm-d-router]:::core
        R2[llm-d-kv-cache]:::core
        R3[llm-d 集成仓库]:::core
    end
    R1 --> BIN[EPP 与 Sidecar 镜像]:::async
    R2 -.->|早期实现| R1
    R3 --> CFG[EndpointPickerConfig]:::store
    R3 --> HELM[Helm 与 Kustomize 指南]:::store
    CFG --> BIN
    HELM --> K8S[Kubernetes 资源]:::ok
    K8S --> BIN
```

`llm-d-router` 是热路径代码主体：EPP、sidecar、Coordinator 与 `pkg/kvcache`、`pkg/kvevents` 都在这里，且 `go.mod` 并不依赖独立 KV 库。`llm-d-kv-cache` 是更早的独立索引库，router 里的 Bigram、CacheFormat 等新逻辑并不都在其中。

`llm-d` 集成仓库不包含 Router 的 Go 主实现，价值在三处：`docs/architecture` 的行为契约、`guides/` 的 values 与 overlay、`COMPONENTS.md` 的 core/ecosystem 分工；不要把 `docs/` 当实现目录。

| 你想改什么 | 去哪个仓库 | 关键入口 |
| --- | --- | --- |
| 调度插件、过滤器、打分器 | `llm-d-router` | `pkg/epp/framework/plugins/scheduling` |
| 流控策略与队列 | `llm-d-router` | `pkg/epp/flowcontrol`、`pkg/epp/framework/interface/flowcontrol` |
| 前缀索引与事件解码 | `llm-d-router` | `pkg/kvcache`、`pkg/kvevents` |
| P/D 执行编排 | `llm-d-router` | `pkg/sidecar/proxy`、`pkg/coordinator/steps` |
| 部署拓扑与默认参数 | `llm-d` | `guides/$GUIDE/router/*.values.yaml`、`guides/$GUIDE/modelserver` |
| 扩缩容与可观测性 | `llm-d` | `guides/workload-autoscaling`、`docs/operations/observability` |

**设计与实践**

- 核心设计：把可复用的运行时做成独立仓库，把版本化组合做成指南与 values；配置是用户接口，插件是扩展接口。
- 不变量：README 与 guide 描述的行为必须能在对应版本的代码里找到；跨仓库引用要记录提交或 release，否则“当前默认配置”会随版本漂移。
- 可迁移：核心代码与部署配方分仓，用契约文档连接；代价是版本对齐与验证成本，更简单的替代是单仓、单版本。最小契约是配置 schema、镜像 tag 与端到端冒烟脚本。
- 边界测试：检出固定 commit 后按指南部署，用同一个 `EndpointPickerConfig` 验证插件名与字段都能被加载；若加载失败，先查 router 版本与 guide 的兼容矩阵，而不是改插件参数。

### 最小可复现实现

如果要在自己的项目里复刻核心思想，不需要先实现全部协议。一个可运行的最小版本只需要四个对象：端点快照、请求、按 profile 运行的 Filter/Scorer/Picker，以及一个可替换的前缀命中来源。

```mermaid
flowchart TD
    accTitle: 最小可复现实现的四个对象
    A[/请求快照/]:::entry --> B[[Filter 插件]]:::core
    B --> C[[Scorer 插件]]:::core
    C --> D[[Picker]]:::core
    D --> E([目标端点]):::ok
    F[(前缀命中来源)]:::store --> B
    F --> C
    G[(端点指标)]:::store --> B
    G --> C
```

请求快照至少要带请求 ID、token 数、优先级与公平标识；端点快照要带地址、队列深度、KV 使用率、in-flight token 与每个候选前缀的命中块数。Filter 与 Scorer 只读这两个快照，Picker 只做选择，避免把 I/O 混进决策。

```go
// 简化示意：最小调度器把每次请求的候选、分数与选择结果都保留下来，
// 让上层可以解释“为什么选了这个端点”。
type Scheduler struct {
    filters []Filter
    scorers []Scorer
    picker  Picker
}

type Scored struct {
    Endpoint Endpoint
    Score    float64
}

func (s *Scheduler) Schedule(req Request, eps []Endpoint) (Result, error) {
    candidates := eps
    for _, f := range s.filters {
        // Filter 只做硬约束；全部被过滤掉时保留原因，便于和“池空”区分。
        if next := f.Filter(req, candidates); len(next) == 0 {
            return Result{}, ErrNoCandidate
        } else {
            candidates = next
        }
    }
    scored := make([]Scored, len(candidates))
    for i, ep := range candidates {
        var total float64
        for _, sc := range s.scorers {
            // 每个分数先截断到 [0,1] 再乘权重，避免单个插件越界支配结果。
            total += clamp01(sc.Score(req, ep)) * sc.Weight()
        }
        scored[i] = Scored{Endpoint: ep, Score: total}
    }
    // Picker 负责排序与同分打散；同分时用稳定次序保证可复现。
    return s.picker.Pick(scored), nil
}
```

以上为依据 `scheduler_profile.go` 与 `plugins.go` 改写的最小实现，省略多 profile、数据层与指标。`clamp01`、`Filter`、`Scorer`、`Picker` 是教学定义，不对应真实导出符号。

前缀命中来源可以先做成“按 token 前 k 个的哈希查表”，不必一开始就实现 ZMQ 事件；但必须保留“连续前缀才计分”与“未命中记 0”两条规则，否则亲和过滤会把请求引向没有缓存的端点。命中来源与调度器之间只交换“每个端点的命中块数与总块数”，这样以后替换为精确索引时，调度器无需改动。

| 最小实现要保留的契约 | 可以先省略的能力 | 省略后的代价 |
| --- | --- | --- |
| 候选过滤 → 归一化打分 → 有意选择 | 多 profile 与 ProfileHandler | 无法按阶段或按租户切换调度目标 |
| 连续前缀命中与未命中归零 | KV 事件、多模态键、投机提示 | 多模态与 LoRA 场景命中不准 |
| 失败原因可区分 | 完整 429/503 映射与驱逐 | 调用方只能统一重试，可能放大拥塞 |
| 请求与端点的快照语义 | 插件作用域、决策历史、tracing | 调试困难，难以解释某次选择 |

**设计与实践**

- 核心设计：把“证据（命中、指标）”与“决策（过滤、打分、选择）”分开，先用内存表跑通，再逐步替换输入。
- 不变量：Filter 无副作用、分数归一化、Picker 同分可复现；候选为空时必须给出明确原因。::principle[先定义快照与接口，再选择事件通道和存储]。
- 可迁移：任何“按状态选副本”的系统都能复用这个骨架；代价是要自己定义哪些状态进入快照、何时刷新。最小契约是快照不可变、选择可解释、失败可分类。
- 边界测试：给两个端点分别设置“前缀全命中”“队列满载”，连续发 20 个相同前缀请求，确认它们先集中在热端点、超过阈值后分流；再清空命中表，确认调度退化为纯负载选择且仍能成功返回。

### 接入：从零到一次路由

读图目标：不依赖 Kubernetes 的最小接入需要哪几个进程、端口与文件，以及每一步验证什么。

```mermaid
flowchart TD
    accTitle: 无 Kubernetes 的最小接入组件
    A([vLLM 副本]):::external -->|指标与生成| B[EPP 9002]:::core
    C[Envoy 8081]:::core -->|选点| B
    D[客户端]:::entry --> C
    E[(endpoints.yaml)]:::store --> B
    F[(EndpointPickerConfig)]:::store --> B
    B -->|目标端点头| C
    C --> A
```

下面按 `guides/no-kubernetes-deployment/README.md` 的顺序给出最小步骤。它用主机网络，让 Envoy、EPP 与 vLLM 都通过回环地址互通；配置文件与镜像版本从 `guides/env.sh` 读取。

```bash
# 1. 准备配置：EPP 插件、端点清单与 Envoy 过滤器
cp router/epp/endpoints.yaml /etc/epp/endpoints.yaml
cp router/epp/config.yaml     /etc/epp/config.yaml
cp router/envoy/envoy.yaml    /etc/envoy/envoy.yaml

# 2. 启动 EPP：9002 提供 ext_proc 与 gRPC 健康检查，9090 暴露指标
docker run -d --name epp --network host \
  -v /etc/epp:/etc/epp:ro "${ROUTER_EPP_IMAGE}:${ROUTER_EPP_VERSION}" \
  --config-file=/etc/epp/config.yaml --pool-name=file-discovery \
  --grpc-port=9002 --grpc-health-port=9003 --metrics-port=9090 \
  --secure-serving=false --health-checking=true --v=2

# 3. 启动 Envoy：把 8081 上的推理请求交给 EPP 选点
docker run -d --name envoy --network host \
  -v /etc/envoy/envoy.yaml:/etc/envoy/envoy.yaml:ro "${ENVOY_IMAGE}" \
  --service-node envoy-proxy --log-level warn --concurrency 8 \
  -drain-strategy immediate --drain-time-s 60 -c /etc/envoy/envoy.yaml

# 4. 冒烟：确认 EPP 对 Envoy 健康，再走一次完整推理
curl -s http://127.0.0.1:19000/clusters | grep '^ext_proc.*health_flags'
curl -s http://127.0.0.1:8081/v1/completions -H 'Content-Type: application/json' \
  -d '{"model": "Qwen/Qwen3-32B", "prompt": "hello"}'
```

命令节选自实际指南并做了步骤合并。三个容易踩的点是：`--health-checking=true` 决定 Envoy 能否把 EPP 判为健康；`endpoints.yaml` 只接受字面 IPv4，写主机名不会被解析；文件更新要用原子 rename，`watchFile` 才会触发重载。

在 Kubernetes 上则用 Helm 组合。下面两行安装方式分别对应 Standalone 与 Gateway：前者把代理作为 EPP 的 sidecar，后者复用集群已有的 Gateway 与 `HTTPRoute`。

```bash
# Standalone：代理与 EPP 同 Pod，经 localhost ext_proc 通信
helm install llm-d-router "${ROUTER_STANDALONE_CHART}" \
  -f guides/recipes/router/base.values.yaml \
  -f guides/optimized-baseline/router/optimized-baseline.values.yaml \
  -n "${NAMESPACE}" --version "${ROUTER_CHART_VERSION}"

# Gateway：由所选 Gateway 控制器按 InferencePool 接入 EPP
helm install llm-d-router "${ROUTER_GATEWAY_CHART}" \
  -f guides/recipes/router/base.values.yaml \
  -f guides/optimized-baseline/router/optimized-baseline.values.yaml \
  -n "${NAMESPACE}" --version "${ROUTER_CHART_VERSION}"
```

以上命令取自 `guides/recipes/router/README.md`，变量由 `guides/env.sh` 导出。`base.values.yaml` 设 EPP 副本为 1、`failureMode` 为 `FailOpen`、代理为 Envoy，指南再叠加插件配置与端口映射。

| 方式 | 需要的前置 | 适用场景 | 主要边界 |
| --- | --- | --- | --- |
| 无 Kubernetes | Docker、GPU、vLLM 与 EPP 镜像 | 本机验证、边缘、调试 | 文件发现只支持字面 IPv4，需自行维持端点列表 |
| Standalone Helm | Kubernetes 与 Helm | 不想引入 Gateway API 的集群 | 代理与 EPP 同 Pod，扩缩容粒度绑定 |
| Gateway | 已安装 Gateway 控制器与 CRD | 已有 Istio、GKE、agentgateway 等入口 | 需要正确渲染后端健康检查，例如 GKE 的 `HealthCheckPolicy` |

**设计与实践**

- 核心设计：用“代理 → EPP → 引擎”三进程的最小组合验证路由，再逐步叠加 Gateway、KEDA 与 P/D。
- 不变量：EPP 必须能访问所有 worker 的指标端点；Envoy 必须把 EPP 判为健康；端点清单与 `InferencePool` 的 selector 必须一致。
- 可迁移：先在单机上跑通 ext_proc 与目标头，再迁移到 Kubernetes；代价是维护两套配置，更简单的替代是直接用 Helm 的 Standalone。最小契约是端口、健康检查与服务发现来源。
- 边界测试：把 `endpoints.yaml` 改成非法主机名，确认 EPP 不加载；再删掉 EPP 的健康检查开关，确认 Envoy 把 EPP 标为 unhealthy，请求只能靠 panic threshold 通过。

### 部署边界：谁和谁在同一个进程或 Pod

读图目标：对比 Standalone 与 Gateway 两种拓扑的进程边界、端口与外部依赖。

```mermaid
flowchart TD
    accTitle: Standalone 与 Gateway 的部署边界
    subgraph S1[Standalone]
        P1[Envoy sidecar]:::core --> E1[EPP]:::core
    end
    subgraph S2[Gateway]
        G2[Gateway 代理]:::core -->|选点| E2[EPP 服务]:::core
    end
    C([客户端]):::entry --> P1
    C --> G2
    E1 --> M[(模型 Pod)]:::store
    G2 --> M
    E2 -.-> M
```

Standalone 把 Envoy 作为 EPP Pod 的内容器，经 `localhost:9002` 走 ext_proc，EPP 把选好的端点写到目标头，Envoy 再按 `ORIGINAL_DST` 转发到模型 Pod。整个链路不需要 Gateway 控制器；代价是代理随 EPP 一起扩缩，无法独立复用集群入口。

Gateway 模式里，代理与 EPP 是两个 Deployment。`InferencePool` 只描述选择器与 `endpointPickerRef`，网关控制器据此把 ext_proc 指向 EPP Service；GKE 还要求为后端渲染健康检查策略。

| 组件 | Standalone | Gateway | 状态归属 |
| --- | --- | --- | --- |
| 代理 | 与 EPP 同 Pod 的 sidecar | 独立网关 Deployment，由 provider 管理 | 连接与流 |
| EPP | 与代理同 Pod | 独立 Deployment/Service | 队列、索引、in-flight 账本 |
| 模型服务 | 同集群或外部可达 | 同左 | KV 与权重 |
| 控制面依赖 | 只需 InferencePool CRD 与 chart | 还需 Gateway 控制器、HTTPRoute、CRD | Kubernetes API |

**设计与实践**

- 核心设计：代理与 EPP 的进程边界可以按运维能力移动，但协议边界不变；扩缩容单位从“一个推理入口 Pod”变成“独立代理池加独立 EPP 池”。
- 不变量：Gateway 模式下 EPP Service 必须可被网关访问；`failureMode` 在两种模式下的默认值不同，部署后要核对实际值。::warning[把 base values 覆盖后的 FailOpen 当成 CRD 默认值，会误判生产行为]。
- 可迁移：已有入口网关就复用 Gateway，没有就从 sidecar 起步；代价是 Gateway 模式的 CRD 与控制器依赖更多，更简单的替代是 Standalone。最小契约是 ext_proc 地址、端点发现方式与失败模式。
- 边界测试：在 Gateway 模式分别配置 `FailClose` 与 `FailOpen`，停掉 EPP 后观察 503 与 200 的差异；再检查网关是否把 EPP 就绪状态纳入自身健康检查。

### 选型与排障

读图目标：先按工作负载与可校准性选择调度配置，再在出问题时按可观察症状定位。

```mermaid
flowchart TD
    accTitle: 调度配置的选择条件
    A([观察请求形态]):::entry --> B{预填充还是解码受限}:::core
    B -->|预填充| C[亲和过滤加 token 负载]:::ok
    B -->|解码| D[亲和过滤加在飞请求]:::core
    B -->|未知或高方差| E{能否部署预测器}:::warn
    E -->|能| F[预测延迟加分]:::ok
    E -->|不能| G[先跑加权混合兜底]:::warn
```

这棵树对应当前 guides 的推荐路径：先判断瓶颈。长提示、预填充主导用 `prefix-cache-affinity-filter + token-load-scorer`；短提示、长输出用亲和过滤加 `active-request-scorer`。两者都要按模型与加速卡校准 `peakPrefillThroughput`。

高方差、瓶颈漂移或没有校准数据时，可选预测延迟路径：`ttftSource=latencyPredictor` 加 `latency-scorer` 与 `weighted-random-picker`，代价是训练与部署预测器侧车。不想调参则用加权混合起步。预测延迟路径需要额外校准预测器与基准，收益依流量方差而定。

```mermaid
flowchart TD
    accTitle: 路由问题的排障路径
    A([问题症状]):::entry --> B{失败还是延迟}:::core
    B -->|失败| C{是否 429}:::core
    C -->|是| D[查队列与饱和度]:::warn
    C -->|否| E[查 403 或 503]:::warn
    B -->|延迟| G{TTFT 偏高}:::core
    G -->|是| H[查前缀命中与排队]:::warn
    G -->|否| I[查解码并发与配比]:::warn
```

排障的第一步是把失败与变慢分开。有状态码时先看 429/503/403：429 且带 `rejected-ttl-expired` 或 `rejected-saturated` 指向容量与饱和度参数；503 要分清是池空、EPP 关闭中还是网关的 `FailClose`；403 则几乎只出现在 sidecar 的预填充白名单拒绝。没有任何 EPP 错误头、请求却成功时，优先怀疑 `FailOpen` 或请求未进入 Scheduler。

延迟问题先拆 TTFT 与 TPOT。TTFT 高先看排队耗时与前缀命中：排队耗时来自 EPP 流控，命中低要查 tokenizer、CacheFormat 与事件通道是否一致。TPOT 高查解码并发、P/D 配比与 `PrefillMaxRetries`。

| 症状 | 优先检查 | 下一步 | 常见误判 |
| --- | --- | --- | --- |
| 429 `rejected-saturated` | `maxRequests`、队列带容量、饱和度检测器 | 调容量或扩副本 | 把它当作 EPP 故障 |
| 429 `rejected-ttl-expired` | `defaultRequestTTL`、客户端超时 | 对齐 TTL 与客户端预算 | 忽略客户端已经断开 |
| 503 `rejected-no-endpoints` | `InferencePool` 就绪端点、EPP 健康 | 查 Pod Ready 与 CRD 渲染 | 在池空时继续压测 |
| 命中率几乎为零 | tokenizer 版本、`blockSizeTokens`、事件主题 | 比对请求侧与事件侧块键 | 直接换调度权重 |
| TTFT 稳定但偏高 | 排队耗时、P/D 是否启用 | 看响应头与 trace | 把 P/D 失败回退当成正常 |

**设计与实践**

- 核心设计：选型先匹配瓶颈再谈参数；排障先分类错误与延迟，再沿数据流查对应组件。
- 不变量：选择与排障都要以可观测信号为依据；`maxTTFTPenaltyMs=0`、池空、TTL 与客户端超时不一致，都会让预期行为失效。
- 可迁移：把“症状 → 信号 → 组件”的表写进运行手册；代价是要维护指标与日志，更简单的替代是只保留 429/5xx 两类告警。最小契约是错误原因头、排队耗时与端点计数。
- 边界测试：分别制造 TTL 过期与池空两种 429/503；把前缀命中表清空观察延迟是否退化；让 P/D 预填充持续失败，确认客户端看到失败而不是 TTFT 悄悄变高。

## 实践建议与设计启示

llm-d 最值得迁移的不是某个 scorer 的权重，而是四个边界：请求与端点快照、约束与偏好分离、容量与饱和度分离、以及选择与执行分离。它们让系统可解释、可替换，也把“有状态单点”的风险暴露在明面上。

下面这张表把前文的机制换到常见新场景中。每条都给出可保留的原则、需要调整的部分与验证方法；迁移时优先保留原则，不要照搬参数。

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 长前缀、多副本、KV 命中决定 TTFT | 连续前缀优先、按负载打破粘性 | 用近似命中还是精确索引；`peakPrefillThroughput` 与容忍按新硬件重测 | 共享前缀压测，比较命中端点聚集度、TTFT p90 与吞吐 |
| 多租户共享推理池 | 优先级带、每租户队列、可插拔公平与排序 | 是否把队列表外置到 Redis；TTL 与驱逐是否开放给客户端 | 高低优先级竞争压测，核对 429 原因头与抢占行为 |
| EPP 单副本保存 in-flight 与索引 | 有状态组件要显式声明状态与重建路径 | 多副本时是否共享 in-flight、是否接受重建窗口 | 重启 EPP 后观察 in-flight 回落与命中率恢复时间 |
| 预填充与解码异构、KV 传输昂贵 | 端点选择与阶段执行分离；失败按阶段归属 | sidecar 还是 Coordinator；是否保留失败回退策略 | 注入预填充 503 与取消，确认失败返回与 KV 回收 |
| 模型冷启动长、GPU 昂贵 | 需求信号驱动扩缩容，分离“扩了”与“能服务” | 指标口径、稳定窗与上下界；是否 scale-to-zero | 加压后记录期望副本与就绪端点的时间差，缩零后验证排队丢失 |

复刻可以先做“单 profile + 三个插件 + 连续前缀命中”，把多 profile、流控与 P/D 作为增量。固定副本加轮询在缓存复用弱时往往够用；出现重复预填充、热点排队或租户挤压时，这套复杂度才值得引入。

**设计与实践**

- 核心设计：把复杂度放在真正产生收益的边界上，其余部分保持可降级。默认的加权混合、`max-score-picker` 与无 Flow Control 的路径就是可降级选项。
- 不变量：任何迁移都要保留“事实来源、选择依据、失败归属”三件事；性能数字必须来自自己的硬件与负载，不能直接搬用参考值。
- 可迁移：按“快照 → 约束 → 偏好 → 选择 → 执行”五段拆解现有系统，再决定哪一段外置；代价是接口与观测成本，更简单的替代是先外置选择、保留其余在进程内。最小契约是每段都有明确输入输出与错误语义。
- 边界测试：把整条链路按前文四个场景各跑一次，并额外做一次“关闭流控”“关闭精确索引”“关闭 P/D”的降级测试，确认系统仍能返回结果且延迟退化在可接受范围内。

## 参考来源

### 相关高星 GitHub 仓库

- [llm-d/llm-d-router](https://github.com/llm-d/llm-d-router)：EPP、调度插件、Flow Control、Sidecar 与 Coordinator 的实现所在，是本文代码证据的主要来源。
- [llm-d/llm-d-kv-cache](https://github.com/llm-d/llm-d-kv-cache)：分布式 KV 缓存索引与卸载库，可用于对照独立索引器的历史设计。
- [kubernetes-sigs/gateway-api-inference-extension](https://github.com/kubernetes-sigs/gateway-api-inference-extension)：定义 InferencePool 与 Endpoint Picker Protocol，帮助理解 `x-gateway-destination-endpoint` 等协议字段的规范来源。
- [envoyproxy/envoy](https://github.com/envoyproxy/envoy)：ext_proc 的实现方，复现代理侧过滤器与流式响应处理时可对照。
- [vllm-project/vllm](https://github.com/vllm-project/vllm)：KV 事件、前缀缓存与 P/D 的引擎侧实现，帮助区分 EPP 状态与引擎状态。
- [sgl-project/sglang](https://github.com/sgl-project/sglang)：另一种预填充/解码协调方式，可与 vLLM 路径对照 bootstrap server 的取舍。
- [kedacore/keda](https://github.com/kedacore/keda)：KEDA 如何以 Prometheus 触发器生成 HPA，适用于核对扩缩容反馈环。

### 相关深度文章与官方资料

- [Sticky Until Saturated: Token-Aware Routing in llm-d](https://llm-d.ai/blog/sticky-until-saturated-token-aware-routing)：解释亲和门控与瓶颈匹配配置的来源、校准思路，以及加权混合与门控方案的取舍。
- [llm-d v1.0: State-of-the-art inference, ready for Day 2](https://llm-d.ai/blog/llm-d-v1.0-state-of-the-art-inference-ready-for-day-2)：官方对稳定 API、Day-2 运维与各组件的定位说明，适合作为版本背景。
- [The Coordinator: Composable, Per-Phase Orchestration for Disaggregated Inference](https://llm-d.ai/blog/coordinator-disaggregation-without-a-sidecar)：解释把 P/D 编排从 sidecar 移到 Coordinator 的动机、逐阶段调度的收益与代价。
- [Endpoint Picker Protocol](https://github.com/kubernetes-sigs/gateway-api-inference-extension/blob/main/docs/proposals/004-endpoint-picker-protocol/README.md)：EPP 与代理之间的目标端点、重试顺序与错误码规范，适合核对协议约束。
- [Envoy External Processing 文档](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/ext_proc_filter)：ext_proc 的消息类型、处理模式与错误行为的权威说明，帮助理解 `FULL_DUPLEX_STREAMED` 为什么是硬约束。
