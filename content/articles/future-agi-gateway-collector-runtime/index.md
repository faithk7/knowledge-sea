---
slug: future-agi-gateway-collector-runtime
title: Future AGI 源码导读：AI 网关、Trace 采集与任务运行时的边界设计
summary: 从统一模型入口到 OTLP 写入与 Temporal 评估，拆解 Future AGI 的两层运行时：网关如何按固定顺序治理请求并在响应头前切换上游，采集器如何用字节租约控制内存与确认边界，控制面如何把评估和模拟任务变成可重试工作流。
topics:
- open-source
- agent-orchestration
tags:
- architecture
- ai-gateway
- modelcontextprotocol
- streaming
- ai-agents
language: zh
status: published
access: free
published_at: 2026-12-27T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/future-agi/future-agi
  references:
  - https://deepwiki.com/future-agi/future-agi
  generated_at: 2026-12-27T08:35:09.963Z
---

## 核心结论

- Future AGI 的可运行主体不是一个单体 Agent 框架，而是**Go 数据面**与 **Django + Temporal 控制面**的分工：前者承接在线模型与工具流量，后者配置、查询、评估与编排离线任务。
- 网关的请求治理按固定优先级串行执行；==顺序敏感的安全检查必须先于模型调用==。流式请求把响应侧插件推迟到流结束，但不会跳过。
- 对 SSE 流式请求，网关只在**响应头尚未写出、首个模型输出尚未到达**时切换上游；==一旦开始向客户端输出，当前上游就是唯一服务者==。
- MCP 工具调用是一条分层拒绝链：会话、租户、授权、schema、输入护栏、上游调用、输出护栏、计费与证据收尾各有权拒绝，且拒绝后仍会执行收尾步骤。
- Trace 采集器用**字节租约**约束内存，并在入队后就向 SDK 返回 `200`；==200 只代表接收，不代表 ClickHouse 已经落库==。崩溃丢行、写入失败与死信都必须由调用方和运维显式承担。

## 背景

Future AGI 把 Agent 的改进拆成五个动作：Trace、Evaluate、Simulate、Improve、Protect。它们不是五个独立工具，而是一条围绕真实运行记录的反馈回路。

```mermaid
flowchart TD
    accTitle: Future AGI 的自改进闭环
    A([线上请求]):::entry --> B[Gateway 治理]:::core
    B --> C[(Trace 存储)]:::store
    C --> D[评估打分]:::core
    D --> E[模拟复现]:::async
    E --> F[候选修复]:::core
    F --> G{回归通过}:::core
    G -->|是| H([批准发布]):::ok
    G -->|否| D
```

这条闭环在工程上同时包含两种节奏：在线请求要求毫秒到秒级返回，Trace 查询、评估、模拟和优化则允许批处理与长任务。Future AGI 因此把在线路径做成独立的 Go 服务，把配置、评估和模拟放在 Django 与 Temporal 上，并用 ClickHouse 承接分析型数据。下文聚焦 OSS 中可直接核对的运行时：`agentcc-gateway`、`fi-collector` 以及 `futureagi/tfc/temporal` 的任务兼容层；README 标注需要 Cloud 或 Enterprise 许可的功能不在源码断言范围内。

## 系统全景

设想一个客服 Agent 把每次对话发到网关的 `POST /v1/chat/completions`。网关要在一个请求预算内完成鉴权、限额、护栏、路由和上游调用，同时把调用导出为 OTel span；工程师则在控制台按 trace 查看失败并触发评估。

```mermaid
flowchart TD
    accTitle: 在线请求与追踪路径
    subgraph Client[调用方]
        App([Agent 应用]):::entry
    end
    subgraph Data[Go 数据面]
        GW[LLM 网关]:::core
        COL[OTLP 采集器]:::core
    end
    subgraph Control[Django 控制面]
        API[Django API]:::core
    end
    subgraph Store[数据层]
        CH[(ClickHouse)]:::store
        TMP[(Temporal)]:::store
    end
    P[模型供应商]:::external
    App --> GW
    GW --> P
    GW --> COL
    COL --> CH
    API --> CH
    API --> TMP
```

图中的主链路是：应用把模型调用交给网关，网关在必要时访问模型供应商；开启 OTel 导出后，网关与 Agent SDK 各自把 span 送到采集器，采集器批量写入 ClickHouse；控制面读取 ClickHouse 并启动 Temporal 工作流。需要注意，网关默认不继承调用方的 W3C `traceparent`，只有开启 `trace_propagation` 时，网关 span 才会挂到调用方 trace 下。

控制面还要管理租户、项目、数据集、评估、模拟和凭证，这些是事务型写入，不适合和 ClickHouse 的分析查询混在一起。

```mermaid
flowchart TD
    accTitle: 控制面与共享存储
    FE([React 工作台]):::entry --> API[Django API]:::core
    API --> PG[(Postgres)]:::store
    API --> RD[(Redis)]:::store
    API --> S3[(MinIO)]:::store
    API --> TMP[(Temporal)]:::store
    API --> CH[(ClickHouse)]:::store
    TMP --> WK[Worker]:::async
    WK --> PG
```

这里的分工与 `INSTALLATION.md` 和 `docker-compose.distributed.yml` 的服务表一致：Postgres 保存事务与元数据，ClickHouse 保存 span、聚合与评估查询，Redis 承载缓存、限流、锁与 Channels，MinIO 保存对象文件，Temporal 保存工作流历史。数据库的连接与部署是文档声明；查询是否命中某张物化视图、哪些 CDC 表已启用，则取决于具体部署，材料没有给出跨全部环境的证明。

下表聚焦决定运行时行为的七个组件；前端工作台作为调用方出现在上图，不在后文的源码拆解范围内。

| 主要功能 | 子系统 | 组件与入口 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 统一模型入口 | Go 数据面 | `Handlers.ChatCompletion` | Agent SDK | JSON 请求到 completion 或 SSE | `RequestContext` | `agentcc-gateway/internal/server/handlers.go` |
| 治理流水线 | Go 数据面 | `pipeline.Engine` | Handler | `RequestContext` 到响应或错误 | `RequestContext` 与插件 | `agentcc-gateway/internal/pipeline/engine.go` |
| 路由与切换 | Go 数据面 | `openRoutedStream`、`Failover` | Handler、Engine | 请求与候选项到可服务流 | 尝试记录、健康状态 | `agentcc-gateway/internal/server/routed_stream.go` |
| 工具聚合 | Go 数据面 | `mcp.Server` | Agent、MCP 客户端 | JSON-RPC 到工具结果 | 会话、registry | `agentcc-gateway/internal/mcp/chain.go` |
| Trace 接收 | Go 数据面 | `server.Server` | SDK、网关 | OTLP 到待写行 | 租约、待刷缓存 | `fi-collector/pkg/server/server.go` |
| 批量写入 | Go 数据面 | `chwriter.Writer` | 采集器 | 行到 ClickHouse 或死信 | 写入缓冲、死信文件 | `fi-collector/pkg/chwriter/writer.go` |
| 评估编排 | Django 控制面 | `RunEvaluationWorkflow` | Backend、SDK | 评估标识到工作流结果 | Temporal 历史、Postgres | `futureagi/tfc/temporal/evaluations/workflows.py` |

把这些职责拆开，直接对应三类故障域。网关与采集器合并，Trace 写入的背压会挤占模型调用的延迟预算；数据面与控制面合并，Django 发布或重启会打断在线推理；Postgres 与 ClickHouse 合并，分析扫描会冲击事务写入。合并能减少进程和网络跳数，代价是把不同的延迟目标与故障恢复策略绑在一起。

**系统级设计取舍（基于部署与源码边界的推断）**：低延迟转发、高吞吐接收、长任务编排是三种不同的运行时契约，因此 Distributed 中 Gateway、Collector、Backend、Worker 分开部署，跨边界数据用明确的存储和引用传递。

## 核心组件逐一拆解

### 数据面一：Agent Command Center

Agent Command Center 是 OpenAI 兼容网关，同时代理 MCP 工具。它的三层职责是入口归一化、按顺序治理、在不可逆动作前做选择：向客户端写响应头、向上游发工具调用，都是需要额外的校验和记录的状态边界。

#### 请求入口与 `RequestContext`

读图目标：一个聊天请求如何在进入模型之前完成协议归一化与执行方式分流。

```mermaid
flowchart TD
    accTitle: 聊天请求的入口分流
    A([聊天请求]):::entry --> B{读取并校验}:::core
    B -->|失败| X([返回 4xx]):::danger
    B -->|通过| C[写入请求上下文]:::core
    C --> D{执行方式}:::core
    D -->|同步| E[[同步处理]]:::async
    D -->|流式| F[[流式处理]]:::async
    D -->|异步| G[[异步入口]]:::async
```

`ChatCompletion` 先按 `h.maxBodySize` 限长读取 body，超过上限返回 413，JSON 解码失败返回 400，再检查 `model` 与 `messages`。通过后，它把请求写入 `RequestContext`，记录 `IsStream`、客户端信息、会话、超时与运行预算，然后把路由后的 provider 交给同步、流式或异步入口。客户端断连由请求 context 体现，后续的取消与收尾都依赖这个对象。

```go
// agentcc-gateway/internal/server/handlers.go，节选，注释为讲解补充
body, err := io.ReadAll(io.LimitReader(r.Body, h.maxBodySize+1))
if err != nil {
    models.WriteError(w, models.ErrBadRequest("read_error", "Failed to read request body"))
    return
}
if int64(len(body)) > h.maxBodySize {
    // 超限请求在解析前拒绝，避免为超大 body 分配解码结构。
    models.WriteError(w, &models.APIError{
        Status: http.StatusRequestEntityTooLarge, Type: models.ErrTypeInvalidRequest,
        Code: "request_too_large", Message: fmt.Sprintf("Request body exceeds maximum size of %d bytes", h.maxBodySize),
    })
    return
}
var req models.ChatCompletionRequest
if err := json.Unmarshal(body, &req); err != nil {
    models.WriteError(w, models.ErrBadRequest("invalid_json", "Invalid JSON in request body: "+models.DescribeJSONError(err)))
    return
}
if req.Model == "" {
    models.WriteError(w, models.ErrBadRequest("missing_model", "model is required"))
    return
}
if len(req.Messages) == 0 {
    models.WriteError(w, models.ErrBadRequest("missing_messages", "messages is required and must not be empty"))
    return
}
rc.Model, rc.Request, rc.IsStream = req.Model, &req, req.Stream
if req.Stream {
    rc.Flags.ClientIncludeUsage = req.StreamOptions != nil && req.StreamOptions.IncludeUsage
    if req.StreamOptions == nil {
        req.StreamOptions = &models.StreamOptions{IncludeUsage: true}
    } else {
        req.StreamOptions.IncludeUsage = true
    }
}
```

| 用法 | 触发条件 | 输入与输出 | 失败边界 |
| --- | --- | --- | --- |
| 同步非流式 | 默认路径 | JSON 请求，返回完整 JSON 响应 | 上游错误或输出护栏拦截时回错误，不写部分响应 |
| 流式 | `stream: true` | JSON 请求，返回 SSE 块与 `[DONE]` | 首块前可切换上游；写出响应头后不能安全切流 |
| 异步推理 | `x-agentcc-async: true` 且启用异步 Worker | 请求入队，返回任务标识 | 当前实现拒绝 org-only key 与 license token；任务状态由异步存储维护 |

**设计与实践**

- **核心设计**：薄入口 + 厚上下文。入口只做协议校验、身份准备和分流，所有策略共用同一个 `RequestContext`。
- **不变量与防故障**：body 限长和必填字段校验先于任何上游调用，防止畸形请求进入模型链路。
- **可迁移实践**：适用于入口协议多、后续策略多的网关；代价是多一次对象分配与字段复制，更简单的替代是每个 handler 直接调 provider。最小实现要保留限长、必填校验和统一取消信号；边界测试可发送超过上限的 body，预期返回 413 且上游调用计数为 0。

#### 插件流水线

读图目标：`Engine` 如何把插件切成请求阶段、响应顺序阶段、发布阶段与并行观察阶段。

```mermaid
classDiagram
    accTitle: 网关流水线的核心类型
    class Handlers
    class Engine {
        -plugins
        -postSequential
        -postCommit
        -postParallel
        +Process()
        +ProcessWithResponseCommit()
    }
    class Plugin {
        <<interface>>
        +Name()
        +Priority()
        +ProcessRequest()
        +ProcessResponse()
    }
    class RequestContext {
        +Request
        +Response
        +Flags
        +Metadata
        +Timings
    }
    class Provider {
        <<interface>>
        +ChatCompletion()
        +StreamChatCompletion()
    }
    class ProviderFunc {
        <<function>>
    }
    Handlers --> Engine
    Handlers --> Provider
    Handlers --> RequestContext
    Engine --> Plugin
    Engine --> RequestContext
    Engine ..> ProviderFunc
    ProviderFunc ..> Provider
```

图中 `ProviderFunc` 是 Go 函数类型，`Plugin` 与 `Provider` 是接口，其余为真实结构体。`NewEngine` 先按 `Priority()` 排序，再把响应侧插件分成三组：必须串行的 writer、负责发布响应的 `PostCommit`、只读观察者 `PostParallel`。请求阶段**永远串行**，因为限流、预算、鉴权之间的顺序会影响拒绝发生点和扣费；模型调用失败或前置插件短路时，引擎仍会执行响应阶段，让日志、审计和指标看到失败。流式请求则跳过 `Process` 内的响应阶段，由 stream handler 在流结束后调用 `RunPostPlugins`。

| 阶段 | 顺序 | 并发 | 目的 |
| --- | --- | --- | --- |
| `ProcessRequest` | 按 Priority 升序 | 串行 | 鉴权、配额、预算、缓存、输入护栏 |
| provider call | 前置阶段通过后 | 单次或按重试策略 | 调模型，写入 `rc.Response` 或流通道 |
| sequential post | 按 PostPriority | 串行 | 输出护栏、计费、扣款等有依赖的写入 |
| commit post | 串行阶段之后 | 串行 | 缓存发布，只有全部检查通过才执行 |
| parallel post | 最后 | 并发 | 日志、指标、OTel 等只读观察 |

```go
// agentcc-gateway/internal/pipeline/engine.go，节选，注释为讲解补充
for i, p := range e.plugins {
    result := p.ProcessRequest(pluginCtx, rc)
    if result.Error != nil {
        rc.Flags.ShortCircuited = true
        rc.AddError(result.Error)
        e.RunPostPlugins(ctx, rc)
        return result.Error
    }
    if result.Action == ShortCircuit {
        rc.Flags.ShortCircuited = true
        if result.Response != nil {
            rc.Response = result.Response
        }
        if err := e.RunPostPlugins(ctx, rc); err != nil {
            return err
        }
        return nil
    }
}
if err := providerCall(models.WithDispatchTrace(ctx), rc); err != nil {
    rc.AddError(err)
    e.RunPostPlugins(ctx, rc)
    return err
}
if !rc.IsStream {
    if err := e.runPostPlugins(ctx, rc, commit); err != nil {
        return err
    }
}
```

```mermaid
flowchart TD
  accTitle: 安全门与并行观察插件的约束
  N0["顺序敏感安全门"]
  N1["模型调用"]
  N2["响应侧插件"]
  N3["并行观察插件"]
  N4["RequestContext"]
  N5["concurrent map 读写"]
  N6["Go 运行时 fatal"]
  N0 -->|"必须先于"| N1
  N1 -->|"流式请求补跑"| N2
  N3 -->|"只读访问"| N4
  N3 -->|"写 Metadata 或 Timings"| N5
  N5 -->|"触发 fatal"| N6
```

==顺序敏感的安全门必须先于模型调用，流式请求也必须补跑响应侧插件==。并行观察插件则被要求把 `RequestContext` 当作只读：`pipeline/plugin.go` 明确指出，任何一个并行插件写 `rc.Metadata` 或 `rc.Timings`，都会与同伴的整表遍历形成 concurrent map read/write，这是 Go 运行时 fatal，而不是可 recover 的 panic。

**设计与实践**

- **核心设计**：把“策略顺序”变成显式数据，而不是散落在 handler 的 if 语句里。
- **不变量与防故障**：顺序敏感的安全门串行执行；流式响应必须补跑 post；并行 observer 只能读上下文。
- **可迁移实践**：适用于需要审计、计费、内容检查的 LLM 网关；代价是插件接口与排序规则成为兼容性契约，更简单的替代是固定 middleware 链。最小实现要保留串行 pre、可选 short-circuit、流式延后收尾和只读并行观察；边界测试可注册一个短路插件，断言 provider 调用次数为 0，而日志插件仍收到失败记录。

#### 路由与流式故障切换

读图目标：为什么切换上游只发生在响应头之前，以及首块到达前后分别由谁负责。

```mermaid
sequenceDiagram
    accTitle: 响应头前如何切换上游
    participant H as Handler
    participant A as 首选上游
    participant B as 备用上游
    participant C as 客户端
    H->>A: 发起流式请求
    A-->>H: 空流
    H->>B: 切换候选
    B-->>H: 首块到达
    H-->>C: 写响应头
    Note over H,C: 写头后不再切换
```

`openRoutedChatStream` 把真正的上游尝试放进 `Engine.Process` 的 provider 回调里，返回的 `routedStream` 已经是“拿到第一个模型输出”的流。`waitForManagedStreamStart` 不会把 HTTP 接受、role-only 元数据或空响应当成模型输出；失败候选会被 `cancelAndDrainStream` 取消并排空，只有通过首块检查的候选才会成为 `servingProvider`。因此测试能在首选返回空 SSE、备用正常时，断言客户端看到 `200` 且 `x-agentcc-provider` 指向第二个 provider。

```go
// agentcc-gateway/internal/server/routed_stream.go，节选，注释为讲解补充
chunk, prefixes, err := waitForManagedStreamStart(beginCtx, candidateChunks, candidateErrCh, credentialType(rc) == models.CredentialManaged)
if err == nil {
    if queued := pendingStreamOutcome(candidateErrCh); queued != nil {
        if routed {
            err = queued
        } else {
            // 直接流没有切换计划，保留已缓冲输出，等它发完再暴露终端错误。
            saved := make(chan error, 1)
            saved <- queued
            close(saved)
            candidateErrCh = saved
        }
    }
}
if err != nil {
    h.recordProviderOutcome(ctx, callProvider, time.Since(started), err)
    cancelAndDrainStream(attemptCancel, candidateChunks)
    return err
}
chunks = candidateChunks
errCh = candidateErrCh
firstChunk = chunk
return nil
```

==只有响应头写出前的失败才属于“可切换失败”==。这与 SSE 的语义一致：响应头一旦发给客户端，状态码、内容类型和已经写出的块都无法撤回；再换上游会造成重复文本、错乱的状态码或无法解释的 token 计费。代码没有声称支持响应头后的跨 provider 续流，测试也只覆盖“空流发生在响应头前”这一边界。

**设计与实践**

- **核心设计**：先建立可服务流，再向客户端承诺。
- **不变量与防故障**：首块前允许切换；响应头写出后只能转发或终止，失败候选必须取消并排空。
- **可迁移实践**：适用于上游可能以空流或首块前错误失败的场景；代价是首块被缓冲、首 token 延迟增加，更简单的替代是不做切换而直接返回错误。最小实现要保留候选取消、首块判定和响应头先后顺序；边界测试可让首选返回空 SSE、备用返回正常内容，预期客户端只看到一份备用内容与一个 `[DONE]`。

#### MCP 工具聚合

读图目标：MCP 网关如何把上游工具、会话和策略集中在同一入口，同时保持每个拒绝都有归因。

```mermaid
classDiagram
    accTitle: MCP 网关的类型与依赖
    class Server {
        -registry
        -sessions
        -guard
        -keyAuth
        +HandlePost()
        +RegisterClient()
    }
    class Registry
    class Client
    class SessionManager
    class ToolCallGuard {
        <<interface>>
        +CheckPre()
        +CheckPost()
    }
    class KeyAuthenticator {
        <<interface>>
        +AuthenticateKey()
    }
    class KeyGrant
    Server *-- Registry
    Server *-- SessionManager
    Server o-- Client
    Server --> ToolCallGuard
    Server --> KeyAuthenticator
    KeyAuthenticator ..> KeyGrant
```

图中 `Server` 为结构体，`ToolCallGuard` 与 `KeyAuthenticator` 为接口。`HandlePost` 是 MCP endpoint 的统一入口，先做认证、`Origin`、`Content-Type`、body 边界和 JSON-RPC 报文检查，再按 method 分发。`tools/call` 走 `toolsCallChain`：会话与参数、principal、租户、工具解析与 ACL、schema、pin、审批、深度、限流、凭证、计费与预算、输入护栏、上游调用、输出护栏、结算与证据收尾。任何一步拒绝都会停止后续业务步骤，但标记为 `always` 的步骤和 finalizer 仍会执行，因此审计、计费释放和 trace 不会丢。

| 用法 | 触发 | 输入与输出 | 拒绝或失败边界 |
| --- | --- | --- | --- |
| `tools/list` | 客户端拉目录 | 会话与过滤条件，输出聚合后的工具列表 | 会话失效、租户/虚拟服务器过滤、描述扫描拒绝 |
| `tools/call` | 客户端执行工具 | 工具名与参数，输出 JSON-RPC 结果或错误 | 授权、schema、护栏、健康上游、超时均可拒绝 |
| `resources/read`、`prompts/get` | 读取资源或提示 | URI 或名称，输出原始内容或提示 | 资源授权、end user 准入、上游读取与结果扫描 |

```go
// agentcc-gateway/internal/mcp/chain.go，节选，注释为讲解补充
func (s *Server) runChain(cc *CallContext, steps []chainStep) {
    for _, st := range steps {
        if cc.Decision != nil && !st.always {
            continue
        }
        if cc.retry && !st.onRetry {
            continue
        }
        if !st.always && answeredByGateway(cc) {
            continue
        }
        if d := st.run(s, cc); d != nil && cc.Decision == nil {
            if d.Layer == "" {
                if layer := denialLayer(st.name, d); layer != "" {
                    decision := *d
                    decision.Layer = layer
                    d = &decision
                }
            }
            cc.Decision = d
        }
    }
}
```

==工具调用在进入上游之前和拿到结果之后都可以被拒绝==，而且拒绝会尽量归因到具体 layer，便于在日志与 UI 中区分“策略不允许”与“上游执行失败”。这比把 MCP 当作透明反向代理更适合多租户：同一个工具目录可以被不同 key、虚拟服务器、组织和回调令牌裁剪。

**设计与实践**

- **核心设计**：把策略做成有序钩子，把拒绝归因做成链上的一等字段。
- **不变量与防故障**：拒绝后停止业务步骤，但 `always` 钩子与 finalizer 仍执行；输入护栏先于上游，输出护栏后于上游。
- **可迁移实践**：适用于工具来自多个上游、权限维度多的场景；代价是钩子顺序成为冻结契约，新增步骤必须理解 finalizer 与 onRetry，更简单的替代是单一中间件。最小实现要保留“拒绝即停但收尾仍跑”、调用前后 guard 与 layer 归因；边界测试可让 pre guard 拦截一次调用，断言上游计数为 0 且仍产生一条带 layer 的审计记录。

Agent Command Center 的四个组件中，入口、流水线与路由共享 `RequestContext`，MCP 使用 `CallContext`；它们各自守住不同的不可逆点：入口守住 body 与协议，流水线守住策略顺序，路由守住响应头，MCP 守住上游工具调用。

**子系统设计与实践**

- **分工与共同保证**：一个请求的身份、预算、审计和错误归因来自同一上下文，而不是各层重新拼装。
- **取舍**：显式的顺序与可扩展性优先于更少的抽象；代价是链路长、状态对象大、插件之间需要约定只读与可写边界。
- **可迁移实践**：适用于策略多、需要审计、计费与工具治理的网关；代价是链路长、插件顺序成为兼容性契约，更简单的替代是固定 middleware 链或单层鉴权代理。最小实现要保留“拒绝即停、收尾必跑、响应头前可切换、工具调用前后 guard”；边界测试可让鉴权与护栏同时拒绝，断言上游计数为 0、扣费只结算一次、trace 仍记录一次。

### 数据面二：fi-collector

```mermaid
flowchart TD
  accTitle: fi-collector 写入与冷启动
  N0["fi-collector"]
  N1["OTLP receiver"]
  N2["转换器"]
  N3["exporter"]
  N4["ClickHouse"]
  N5["100 ms 冷启动目标"]
  N0 -->|"仅需一个 receiver"| N1
  N1 -->|"转换"| N2
  N2 -->|"导出"| N3
  N3 -->|"写入 25.3 v2 spans 表"| N4
  N0 -->|"设计意图"| N5
```

`fi-collector` 是独立的 Go OTLP 接收器，直接写 ClickHouse 25.3 的 v2 `spans` 表。`pkg/server/server.go` 的注释说明这里只需要一个 receiver、一个转换器和一个 exporter，避免完整 Collector 框架的大量传递依赖，并追求低冷启动。材料没有给出独立可复现的冷启动数值，本文只把 100 ms 目标当作源码中的设计意图。

#### 接收、准入与字节租约

读图目标：一个 OTLP 请求从进入采集器到返回 `200`，内存由谁记账、何时释放。

```mermaid
flowchart TD
    accTitle: OTLP 请求如何进入字节租约
    A([OTLP 请求]):::entry --> B{认证与配额}:::core
    B -->|拒绝| X([返回错误]):::danger
    B -->|通过| C[(wire lease)]:::store
    C --> D[扫描并计价]:::core
    D --> E[(work lease)]:::store
    E --> F[[转换并入队]]:::async
    F --> G([返回 200]):::ok
```

HTTP 与 gRPC 两条 wire 层最终走同一个 ingest pipeline：先做不需要 body 的拒绝（认证、配额、live heap 保护），再为 body 申请 **wire lease**，读取并按发送大小和解压后大小双重限长；随后扫描 OTLP 结构、估算写入行占用的字节，再申请 **work lease**；解码、转换、入队时，行的那部分租约随行进入待刷缓存，直到写入完成才释放。租约按字节而非行数计费，因为一个空 span 的 protobuf 可能只有 2 字节，转换成行后却可能超过 4 KiB，按行数限制挡不住解压炸弹。

| 拒绝类型 | 触发示例 | 客户端可见结果 | 调用方动作 |
| --- | --- | --- | --- |
| 永久拒绝 | malformed、嵌套过深、超过 span 或 body 上限 | HTTP 400 或 413 | 不应原样重试 |
| 配额拒绝 | 组织用量或计费配额不允许 | HTTP 429 或 gRPC `RESOURCE_EXHAUSTED` | 等待配额恢复，通常不立即重试 |
| 忙或超时 | 内存租约等待超过预算、body 读取超时 | HTTP 503，带 `Retry-After` | 按 OTLP 重试策略退避 |
| 认证失败 | 密钥无效、过期、类型不允许 | HTTP 401 或 gRPC `UNAUTHENTICATED` | 修正凭证 |

```go
// fi-collector/pkg/server/server.go，节选，注释为讲解补充
body, wire, err := s.readOTLPHTTPBody(w, r, gzipped)
defer wire.release()
if err != nil {
    s.rejectHTTP(w, ct, s.bodyRejection(err, gzipped))
    return
}
held, rej := s.leaseWork(r.Context(), body, ct == "application/json", auth.ProjectNameHTTPValues(r.Header))
if rej != nil {
    s.rejectHTTP(w, ct, rej)
    return
}
defer held.work.release()
enqueued := false
defer func() { s.settleRows(held.rows, enqueued) }()
if s.enqueueRoutedWithTrajectory(res.Rows, res.Identities, res.Trajectory, deferredUsage, prepared.routed, prepared.organization, prepared.workspace, prepared.projects, prepared.hidden) != enqueueAccepted {
    s.rejectHTTP(w, ct, rejectShutdown)
    return
}
enqueued = true
writeExportResponse(w, ct, s.acceptedExportResponse(&prepared))
```

**设计与实践**

- **核心设计**：在分配之前先申请内存债。body、解码结构和转换后的行都有对应租约，租约随所有权转移，drain 结束后释放。
- **不变量与防故障**：任何被接收的字节都不能绕过预算；拒绝必须区分永久、配额、忙和认证。
- **可迁移实践**：适用于上游可能发送高压缩比或高放大倍率遥测的场景；代价是准入与排空逻辑复杂，更简单的替代是只限制请求 body 大小。最小实现要保留 wire/work 两级预算、拒绝分类和入队后的租约转移；边界测试可发送高压缩比 gzip，预期在解压或扫描阶段被拒绝，`/healthz` 拒绝计数增加且堆内存不随请求数线性增长。

#### 批量写入与死信

读图目标：待刷缓存如何在批量触发、写入失败和进程退出之间保证“不静默丢行”。

```mermaid
flowchart TD
    accTitle: 待刷批次如何写入与降级
    A[(待刷批次)]:::store --> B{达到批量或超时}:::core
    B -->|是| C[[换出批次]]:::async
    C --> D[写 ClickHouse]:::core
    D --> E{写入成功}:::core
    E -->|是| F([确认并释放租约]):::ok
    E -->|否| G[(重试后死信)]:::warn
```

默认批量触发是 5000 行或 5 秒，二者先到者触发；该阈值不是硬上限，并发 flusher 的数量由内存预算决定。写入使用 ClickHouse HTTP `JSONEachRow`，失败按重试配置处理，重试后仍失败的行写入死信文件；关停时先关闭准入，再做最终 drain，超过 `shutdown_drain_timeout` 仍未写入的行也会进入死信路径。HTTP 返回成功发生在入队之后、ClickHouse 插入之前，因此它不是持久化确认。

```go
// fi-collector/pkg/server/server.go，节选，注释为讲解补充
func (s *Server) enqueueParcels(parcels ...parcel) enqueueOutcome {
    total := 0
    for _, p := range parcels {
        total += len(p.rows)
    }
    s.pendMu.Lock()
    if s.admissionClosed {
        s.refusals.ShuttingDownRequests++
        s.pendMu.Unlock()
        return enqueueClosed
    }
    s.bufferedRows += total
    for _, p := range parcels {
        s.appendLocked(p)
    }
    shouldKick := len(s.pend) >= s.cfg.BatchMaxRows
    s.pendMu.Unlock()
    if shouldKick {
        select {
        case s.pendCh <- struct{}{}:
        default:
        }
    }
    return enqueueAccepted
}
```

::warning[200 只代表入队，进程崩溃或死信写入失败仍可能丢行]

**设计与实践**

- **核心设计**：把成功响应与持久化拆成两个可观测事件，用死信、指标和关机 drain 承接中间状态。
- **不变量与防故障**：入队与准入关闭互斥；已接收的行必须被写入、死信或明确计入丢失，不能静默消失。
- **可迁移实践**：适用于写入端可能短时不可用、行级数据允许有限丢失的场景；代价是源码明确不承诺 exactly-once，进程崩溃会丢 pending 行，更简单的替代是同步写 ClickHouse 后再返回。最小实现要保留入队原子性、批量超时、失败重试、死信与关机排空；边界测试可在 ClickHouse 不可用时发送一批 span，预期客户端收到 `200`，随后死信文件出现对应行、失败与死信计数增加。

`fi-collector` 的两个组件共同保证“内存可控、拒绝可解释、丢失可发现”：接收器决定哪些字节有权进入进程，写入器决定这些字节以何种批量与降级策略落到 ClickHouse。

**子系统设计与实践**

- **分工与共同保证**：接收端与写入端共享待刷缓冲和租约池，`200` 与 backlog 是同一份账在不同阶段的状态。
- **取舍**：自定义接收器加明确语义优先于直接套用通用 Collector；少一层插件框架和依赖，换来的是必须自己实现准入、重试、死信和指标。
- **可迁移实践**：适用于接收端快于写入端、内存易被压缩数据放大的采集链路；代价是 ack 不等于持久化、需要死信与排空，更简单的替代是同步写 ClickHouse 或直接使用标准 Collector。最小实现要保留字节租约、拒绝分类、pending 租约转移、死信与 ack 语义；边界测试可停掉写入端持续发送，断言 200 仍返回、pending 达预算后转为 503、恢复后后续批次继续写入，且死信与丢失指标能区分“已接收未写入”和“确实丢失”。

### 控制面：Django 与 Temporal

```mermaid
flowchart TD
  accTitle: 控制面如何区分两种部署形态
  N0["Django 应用集合"]
  N1["Distributed backend"]
  N2["REST/gRPC/WebSockets"]
  N3["worker"]
  N4["Temporal 队列"]
  N5["Standalone API"]
  N6["Celery worker"]
  N7["compose"]
  N1 -->|"属于控制面"| N0
  N1 -->|"提供"| N2
  N3 -->|"消费"| N4
  N5 -->|"与 worker 同进程"| N3
  N7 -->|"当前不启动"| N6
```

控制面是 Django 应用集合：`accounts`、`model_hub`、`tracer`、`simulate` 等注册在 `INSTALLED_APPS`。Distributed 中 `backend` 提供 REST、gRPC 与 WebSockets，`worker` 消费 Temporal 队列；Standalone 中 worker 与 API 同进程。当前 compose 不启动 Celery worker，`CELERY_BROKER_URL` 默认 `memory://`。

#### Celery 兼容装饰器与评估工作流

读图目标：一个 HTTP 请求或 SDK 调用如何变成 Temporal 工作流，并由独立 Worker 执行。

```mermaid
flowchart TD
    accTitle: 评估任务从 HTTP 到 Worker
    A([提交评估]):::entry --> B[写入评估记录]:::core
    B --> C[(Temporal)]:::store
    C --> D[[Worker 拉取]]:::async
    D --> E[评估工作流]:::core
    E --> F[单次评估活动]:::async
    F --> G[(评估结果)]:::store
```

`@temporal_activity` 把普通同步函数登记到 `_ACTIVITY_REGISTRY`，返回一个兼容 Celery 的包装对象，保留 `apply_async`、`delay` 和 `run_sync`。`apply_async` 不写 Celery broker，而是调用 `start_activity` 启动 `TaskRunnerWorkflow`；Worker 启动时再把注册的函数包装成 Temporal activity，执行时带 heartbeat，并在进入和退出时关闭旧数据库连接。这样业务侧可以保留 `task.apply_async(...)` 的写法，执行层却获得了 Temporal 的工作流历史、重试与跨进程恢复。

| 工作流 | 用途 | 输入 | 重试与超时边界 |
| --- | --- | --- | --- |
| `TaskRunnerWorkflow` | 运行单个被装饰的 activity | 活动名、args、kwargs、queue | 由装饰器参数和 Temporal 策略决定 |
| `RunEvaluationWorkflow` | 按 `evaluation_id` 跑单次评估 | `RunEvaluationWorkflowInput` | 最多 3 次尝试，activity 12 小时，heartbeat 5 分钟 |
| `RunEvaluationBatchWorkflow` | CI/CD 批量评估，带并发信号量 | `evaluation_ids`、`max_concurrent` | 每个 activity 使用同一评估重试策略 |

```python
# futureagi/tfc/temporal/drop_in/decorator.py，节选，注释已翻译
def apply_async(args=None, kwargs=None, queue=None, **options):
    # 兼容 Celery 的调用形态，但底层启动的是 Temporal 工作流。
    target_queue = queue or _ACTIVITY_REGISTRY[activity_name]["queue"]
    workflow_id = start_activity(
        activity_name,
        args=args or (),
        kwargs=kwargs or {},
        queue=target_queue,
        task_id=options.get("task_id"),
        id_conflict_policy=options.get("id_conflict_policy"),
        start_delay=options.get("start_delay"),
        dispatch_timeout_seconds=options.get("dispatch_timeout_seconds"),
    )
    return AsyncResult(workflow_id)
```

```python
# futureagi/tfc/temporal/evaluations/workflows.py，节选，注释为讲解补充
EVALUATION_RETRY_POLICY = RetryPolicy(
    initial_interval=timedelta(seconds=5),
    maximum_interval=timedelta(minutes=2),
    maximum_attempts=3,
    backoff_coefficient=2.0,
)

@workflow.defn
class RunEvaluationWorkflow:
    @workflow.run
    async def run(self, input: RunEvaluationWorkflowInput) -> RunEvaluationWorkflowOutput:
        result = await workflow.execute_activity(
            "run_single_evaluation_activity",
            RunSingleEvaluationInput(evaluation_id=input.evaluation_id),
            start_to_close_timeout=timedelta(hours=12),
            heartbeat_timeout=timedelta(minutes=5),
            retry_policy=EVALUATION_RETRY_POLICY,
        )
        return RunEvaluationWorkflowOutput(
            evaluation_id=result["evaluation_id"],
            status=result["status"],
            error=result.get("error"),
        )
```

`start_evaluation_workflow` 用 `evaluation-{evaluation_id}` 作为工作流 ID，并设置 `cancel_existing=False`；心跳超时用于发现失联 Worker，12 小时是单次 activity 的执行上限。

| 失败类型 | 表现 | 重试行为 |
| --- | --- | --- |
| 业务异常被 activity 捕获 | 返回 `FAILED` 结果 | 不触发 Temporal 重试，工作流按失败结果完成 |
| Worker 失联、超时或未处理异常 | activity 未正常返回 | 按 `EVALUATION_RETRY_POLICY` 最多 3 次尝试 |

因此评估写入仍要能承受同一 `evaluation_id` 被重复执行；源码用状态条件更新避免重试复活已结算记录。

**设计与实践**

- **核心设计**：业务入口保留同步语义，执行层承担持久化与重试。
- **不变量与防故障**：工作流只负责确定性编排，外部副作用放在 activity；activity 必须能承受重复执行。
- **可迁移实践**：适用于跨服务、长耗时、需要中途失败恢复的任务；代价是部署 Temporal、维护队列并保证 activity 幂等，更简单的替代是进程内线程或普通队列。最小实现要保留稳定工作流 ID、重试策略、heartbeat 和 activity 幂等键；边界测试可在 activity 写入前杀掉 Worker，预期工作流重试且最终只产生一条业务结果。

#### 大载荷的 Redis 键传递

读图目标：当任务数据超过 Temporal 参数上限时，载荷如何跨进程传递。

```mermaid
sequenceDiagram
    accTitle: 大载荷如何跨进程传递
    participant V as 业务活动
    participant R as Redis
    participant T as Temporal
    participant W as 下游 Worker
    V->>R: 存 JSON 并取键
    V->>T: 只传 payload_key
    T->>W: 派发 activity
    W->>R: 按键读取
    W->>W: 解析并写库
```

`payload_storage` 的注释说明 Temporal 工作流输入有 4 MB 硬上限，因此把大 JSON 或二进制写入 Redis，只把 `payload_key` 交给工作流。TTL 默认 1 小时；`retrieve` 默认使用 `GETDEL`，读取即删除，适合“只消费一次”的 activity，但重试时必须由调用方重新写入。`trace_ingestion` 的 PII 重试路径正是这样做的：它把 payload 重新存回 Redis，再把新 key 传给下一次 activity。

```python
# futureagi/tfc/temporal/simulate/activities.py，节选，注释为讲解补充
cases_redis_key = None
cases_inline = result.get("cases")
if result["status"] == "COMPLETED" and input.agent_context:
    if cases_inline:
        # 把大列表留在 Redis，Temporal 历史只保存引用，避免撑爆输入上限。
        cases_redis_key = payload_storage.store_json(
            cases_inline, ttl=SCENARIO_PAYLOAD_TTL
        )
    cases_inline = []
return GenerateCasesForIntentOutput(
    status=result["status"],
    intent_id=result["intent_id"],
    cases=cases_inline,
    cases_redis_key=cases_redis_key,
)
```

::principle[任务消息只传引用，大载荷留在共享存储]

**设计与实践**

- **核心设计**：用“键 + TTL”把 Temporal 的消息边界和 Redis 的存储边界解耦。
- **不变量与防故障**：Temporal 参数只带引用；读取即删的 payload 在重试前必须重存，缺失时要报错而不是返回空结果。
- **可迁移实践**：适用于任务输入可能超过消息上限、且接受 Redis 依赖的场景；代价是 TTL 必须覆盖排队与重试时间，更简单的替代是压缩后直接放参数。最小实现要保留载荷存储、TTL、按 key 读取与重试前重存；边界测试可让 payload 在 activity 执行前过期，预期得到明确缺失错误，并在重试路径看到新 key。

Django 负责事务与配置，Temporal 负责长任务的执行历史，Worker 负责真正调用外部服务或模型；三者通过活动名、队列和 payload key 解耦。

**子系统设计与实践**

- **分工与共同保证**：任务状态不依赖某个 HTTP 进程是否还活着，失败可按策略重试，大载荷不进入工作流历史。
- **取舍**：可恢复性优先于最少组件；引入 Temporal 与 Redis 增加运维面，换来失败恢复与可观测执行。
- **可迁移实践**：适用于长耗时、跨服务、需要失败恢复的任务；代价是 Temporal 与 Redis 的运维成本、activity 幂等成本，更简单的替代是普通队列加幂等键或进程内任务。最小实现要保留稳定工作流 ID、重试与心跳、payload key 与 TTL、重试前重存；边界测试可在写库前杀掉 Worker，或让 payload 在执行前过期，断言工作流重试、只产生一条业务结果，且缺失载荷返回明确错误。

## 核心运行链路

### 流式聊天：从请求到可见输出

读图目标：一次流式请求经历前置治理、上游首块检查、SSE 输出和响应侧收尾。

```mermaid
sequenceDiagram
    accTitle: 流式聊天的请求与收尾
    participant C as 客户端
    participant G as Gateway
    participant E as Engine
    participant P as Provider
    participant O as Collector
    C->>G: POST 流式聊天
    G->>E: Process
    E->>E: pre 插件
    alt 首选正常
        E->>P: 调用首选
        P-->>E: 首块
    else 首选空流
        E->>P: 调用首选
        P-->>E: 空流
        E->>P: 调用备用
        P-->>E: 首块
    end
    E-->>G: 已就绪流
    G-->>C: SSE 响应头
    loop 持续块
        P-->>G: 流块
        G-->>C: 转发块
    end
    G->>E: RunPostPlugins
    E->>O: 导出 span
    G-->>C: DONE
```

成功路径的关键提交点是 `handleStream` 收到 `opened` 之后：它先设置响应头（包括 provider 标识与 trace 头），再进入 SSE 循环；每个块在写出前可能被 finish hold 暂存，以确保客户端没要 usage 时也能在结束块带上计费数据。流结束后，handler 把累计 usage 写回 `rc.Response`，调用 `RunPostPlugins`；如果客户端已断开，收尾使用不随请求取消的 context，使计费、日志和 trace 仍能落账。

```mermaid
stateDiagram-v2
    accTitle: 一次流式请求的状态边界
    [*] --> 预检查
    预检查 --> 已失败: 拦截
    预检查 --> 等待首块: 放行
    等待首块 --> 等待首块: 空流重试
    等待首块 --> 已失败: 超时
    等待首块 --> 已就绪: 首块
    已就绪 --> 流式输出: 写头
    流式输出 --> 已完成: 正常结束
    流式输出 --> 已中断: 客户端断开
    流式输出 --> 已失败: 上游错误
    已失败 --> [*]
    已完成 --> [*]
    已中断 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 预检查 | 请求进入 handler | 鉴权、配额、护栏、缓存可短路 | 返回 JSON 错误或短接响应，不进入流 |
| 等待首块 | 已选定候选上游 | 首块未到前可重试/切换，响应头未写 | 取消并排空失败候选，继续下一候选 |
| 已就绪 | 首个模型输出到达 | 响应状态码与 provider 已确定 | 写 SSE 头，开始转发 |
| 流式输出 | 开始写响应头 | 只能转发或终止，不能换 provider | 处理块、输出护栏、客户端取消 |
| 已完成 | 上游正常结束 | usage 与 `rc.Response` 已填充 | 执行 post 插件并写 `DONE` |
| 已失败 | 预检查拦截、首块超时、上游错误 | 错误归类到 attempt 与请求 | 写错误响应或记录失败 |
| 已中断 | 客户端断开或写响应失败 | 以脱离请求的 context 收尾 | 释放上游流，仍执行计费与日志 |

```go
// agentcc-gateway/internal/server/chat_stream.go，节选，注释为讲解补充
finalizeStream := func(detach bool) (final *models.StreamChunk, usage *models.Usage) {
    // ... 省略 usage 估算与 attempt 记账
    rc.Response = &models.ChatCompletionResponse{
        ID:               streamID,
        Object:           "chat.completion",
        Created:          streamCreated,
        Model:            rc.ResolvedModel,
        Usage:            metered,
        UpstreamProvider: streamed.provider,
    }
    capture.applyTo(rc.Response)
    // detach 为真时换用后台 context，客户端断开也要完成计费、日志与 trace。
    h.engine.RunPostPlugins(checksContext(ctx, held, detach), rc)
    // ... 省略最终 chunk 构造与返回
}
```

```mermaid
flowchart TD
  accTitle: 三种收尾信号如何避免误判
  N0["chat_stream.go"]
  N1["finished"]
  N2["upstreamEnded"]
  N3["clientWriteFailed"]
  N4["客户端走了"]
  N5["上游失败"]
  N6["空流"]
  N7["成功"]
  N0 -->|"分别记录"| N1
  N0 -->|"分别记录"| N2
  N0 -->|"分别记录"| N3
  N3 -->|"对应客户端走了"| N4
  N4 -->|"不应误记为"| N5
  N6 -->|"不应当作"| N7
```

`finished`、`upstreamEnded` 与 `clientWriteFailed` 在 `chat_stream.go` 中被分别记录，避免把“客户端走了”误记成“上游失败”，也避免把“空流”当成成功。材料没有逐一核对所有 provider 适配器在取消时的清理细节，但 handler 层的关闭、排空与收尾路径是明确的。

### MCP 工具调用：成功与拒绝

读图目标：一次 `tools/call` 如何在授权、护栏和上游调用之间流转。

```mermaid
sequenceDiagram
    accTitle: MCP 工具调用的成功与拒绝
    participant A as Agent
    participant M as MCP Server
    participant P as 策略与护栏
    participant U as 上游工具
    A->>M: tools/call
    M->>M: 会话与参数
    M->>P: 授权与参数检查
    alt 拒绝
        P-->>M: 拒绝原因
        M-->>A: JSON-RPC 错误
    else 通过
        P-->>M: 允许
        M->>U: CallTool
        U-->>M: tool result
        M->>P: 结果检查
        P-->>M: 通过
        M-->>A: JSON-RPC 结果
    end
```

链式执行让“拒绝”可以在调用上游之前发生，也可以在拿到结果之后发生；`CallContext` 记录当前阶段、拒绝 layer 与执行标记，`defer cc.runFinalizers()` 保证 panic 或拒绝时仍执行收尾。结果侧的 `CheckPost` 可以阻止内容返回，但上游副作用已经发生，因此需要审批、预算或幂等键的场景应把限制放在更早的步骤，或者由上游提供撤销能力。

```go
// agentcc-gateway/internal/mcp/chain.go，节选，注释为讲解补充
func (s *Server) runToolsCall(w http.ResponseWriter, r *http.Request, msg *Message) {
    session := s.validateSession(w, r, msg)
    if session == nil {
        return
    }
    var params ToolCallParams
    if err := json.Unmarshal(msg.Params, &params); err != nil {
        writeJSONRPCError(w, msg.ID, ErrCodeInvalidParams, "invalid tool call params")
        return
    }
    cc := s.newCallContext(r, msg, session)
    defer cc.runFinalizers() // 拒绝、panic 或正常返回都执行清理与结算。
    cc.Tool.ExposedName = params.Name
    cc.Args = rawArguments(msg.Params)
    s.runChain(cc, toolsCallChain)
    s.writeToolCall(w, cc)
}
```

### Trace 到评估：接收、可见与触发

读图目标：OTLP 数据如何变成可查询的 span，控制面又如何从失败 trace 触发评估。

```mermaid
sequenceDiagram
    accTitle: Trace 从接收到评估
    participant S as SDK
    participant C as Collector
    participant H as ClickHouse
    participant B as Backend
    participant T as Temporal
    participant W as Worker
    participant P as Postgres
    S->>C: OTLP 导出
    C->>C: 鉴权与租约
    C->>C: 转换并入队
    C-->>S: 200 已接收
    C->>H: 批量写入
    opt 写入失败
        C->>C: 重试与死信
    end
    B->>H: 查询 trace
    B->>T: 启动评估工作流
    T->>W: 派发 activity
    W->>P: 写入评估记录
```

图中的 `200` 在 ClickHouse 写入之前返回，因此 trace 在 UI 可见可能晚于 SDK 收到响应；这属于正常的异步可见性，不应被客户端当成失败重写。评估结果由 Worker 通过 `evaluation.save()` 写入 Django/Postgres，而不是写入 ClickHouse，因此评估记录与 span 分析数据分属两套存储。控制面的查询路由没有在本文逐页核对到具体 REST 视图，但 `start_evaluation_workflow` 与工作流代码支撑“Backend 启动评估、Worker 执行 activity”的关系；`INSTALLATION.md` 则明确 Backend 读取 ClickHouse、Postgres 与 Redis。仓库仍保留 `tracer/views/otlp.py` 等 Django 侧 OTLP 兼容代码，但 `tracer/urls.py` 中对应路由已注释；部署文档把 `fi-collector` 列为 OTLP receiver，因此本文不把旧视图当作当前主链路。

```python
# futureagi/tfc/temporal/evaluations/client.py，节选，注释为讲解补充
def start_evaluation_workflow(evaluation_id: str, task_queue: str = "tasks_s") -> str:
    workflow_id = _get_evaluation_workflow_id(evaluation_id)
    handle = start_workflow_sync(
        workflow_class=RunEvaluationWorkflow,
        workflow_input=RunEvaluationWorkflowInput(
            evaluation_id=evaluation_id,
            task_queue=task_queue,
        ),
        workflow_id=workflow_id,
        task_queue=task_queue,
        cancel_existing=False,  # 不取消已在运行的同一评估工作流。
    )
    return handle.id
```

## 关键机制与设计取舍

### 机制：固定顺序与流式延后收尾

读图目标：请求阶段、模型调用与响应阶段为什么不能合并成一个并行钩子集合。

```mermaid
flowchart TD
    accTitle: 固定顺序的请求阶段与响应阶段
    A([请求]):::entry --> B[pre 插件串行]:::core
    B --> C{错误或短接}:::core
    C -->|是| F[post 插件]:::core
    C -->|否| D[调用 Provider]:::core
    D --> E{流式}:::core
    E -->|否| F
    E -->|是| G[[交给流处理器收尾]]:::async
    G -.-> F
    F --> H([返回结果]):::ok
```

前置阶段的顺序具有安全含义：IP 允许列表、鉴权、RBAC、配额、输入护栏、缓存、预算等步骤之间存在依赖，例如预算必须知道密钥身份，缓存命中后不应再扣款。`Engine` 因此不做并行前置；错误或短路时仍运行后置阶段，让审计与计费看到失败。流式路径不能在 `Process` 内等待完整响应，只能把 `RunPostPlugins` 交给流处理器在终态补跑。

```go
// agentcc-gateway/internal/pipeline/plugin.go，节选，注释为讲解补充
type PostParallel interface {
    // 实现者必须把 rc 当作只读；写 Metadata 或 Timings 会触发并发 map 访问。
    IsPostParallel() bool
}

type PostCommit interface {
    // 只有串行 post 全部接受且请求无错误时才发布响应，例如写缓存。
    IsPostCommit() bool
}

type SkipOnCacheHit interface {
    // 缓存命中时跳过成本计算与扣款。
    ShouldSkipOnCacheHit() bool
}
```

::warning[并行 post 插件对 RequestContext 的任何写入都可能触发 Go 运行时 fatal]

**取舍与边界**

- 用显式阶段换取策略正确性，用只读并行换取日志与指标的吞吐。
- 代价是插件作者必须理解阶段语义，且流式收尾只能有一个明确的责任方。
- 可迁移到任何“先检查、再调用、后记账”的系统：先定义阶段和提交点，再考虑并行；边界测试可用 `-race` 运行一个在 post 阶段写 `rc` 的插件，预期在开发阶段暴露数据竞争，而不是上线后随机崩溃。

### 机制：响应头前的失败切换

读图目标：哪些失败可以触发切换，哪些必须以错误结束。

```mermaid
flowchart TD
    accTitle: 响应头前是否切换上游
    A([上游尝试]):::entry --> B{首块到达}:::core
    B -->|是| C[锁定该上游]:::ok
    B -->|否| D{允许重试}:::core
    D -->|否| E([返回失败]):::danger
    D -->|是| F{已写响应头}:::core
    F -->|是| E
    F -->|否| G[切换下一个候选]:::warn
    G --> A
```

这里的判定顺序是：先看是否拿到模型输出；再看当前失败是否在重试策略内；最后看响应头是否已经写出。首块之前的空流、连接失败、可重试状态码可以走候选切换；首块之后，SSE 已经开始，切换会破坏客户端已经消费的序列。**“首块”不是 HTTP 200，也不是只含角色或元数据的 chunk**，`waitForManagedStreamStart` 会显式排除这些情况。

```go
// agentcc-gateway/internal/server/handlers_stream_retry_test.go，节选，注释为讲解补充
func TestHandleStreamFailoverOnEmptyStreamBeforeHeaders(t *testing.T) {
    empty := startEmptyStreamOpenAI(t)
    defer empty.Close()
    good := startMockOpenAI(t)
    defer good.Close()

    h, firstProvider := newStreamingFailoverHandler(t, empty.URL, good.URL)
    // ... 省略请求上下文与请求构造
    w := httptest.NewRecorder()
    h.handleStream(context.Background(), w, rc, firstProvider, nil)

    if w.Code != http.StatusOK {
        t.Fatalf("status = %d, want 200", w.Code)
    }
    if got := w.Header().Get("x-agentcc-provider"); got != "second" {
        t.Fatalf("x-agentcc-provider = %q, want second", got)
    }
    if !strings.Contains(w.Body.String(), "data: [DONE]") {
        t.Fatalf("stream body missing [DONE]")
    }
}
```

::success[空流发生在响应头前时，客户端可以只看到备用 provider 的完整流]

**取舍与边界**

- 延迟与可用性的交换：为了在空流时切换，网关必须等到首个有效输出才写响应头，增加了首 token 延迟；换来的是客户端看不到“先失败再重试”的脏流。
- 更简单的替代是直接透传、失败断开，由客户端重试；最小实现要保留“首块前可取消、首块后不可切”的状态边界。
- 测试应覆盖两条：空流在响应头前切到备用，以及响应头写出后上游失败不得再向客户端拼入第二个 provider 的内容。

### 机制：MCP 的分层拒绝与归因

读图目标：一次工具调用在哪些层会被拒绝，以及拒绝后为什么还能留下完整记录。

```mermaid
flowchart TD
    accTitle: MCP 工具调用的拒绝层次
    A([tools/call]):::entry --> B{会话与参数}:::core
    B -->|无效| X([拒绝]):::danger
    B -->|有效| C{授权与工具过滤}:::core
    C -->|拒绝| X
    C -->|通过| D{输入护栏}:::core
    D -->|拒绝| X
    D -->|通过| E[[调用上游]]:::async
    E --> F{输出护栏}:::core
    F -->|拒绝| X
    F -->|通过| G([返回结果]):::ok
```

真实链有二十多个钩子，上图只画了读者最容易混淆的层次。`tools/call` 先通过 session 与 tenant 确定“谁在调用、哪个虚拟服务器、哪个上游工具”，再检查 key 的 allowed/denied 列表、工具策略与参数 schema，然后跑输入护栏；上游返回后跑输出护栏，最后结算计费并记录证据。每一步的拒绝都被写成 `Denial`，并尽量归因到具体 layer；`always` 钩子与 finalizer 负责清理资源、释放预算与记录失败，避免“拒绝了但没有账”。

```go
// agentcc-gateway/internal/mcp/server.go，节选，注释为讲解补充
type ToolCallGuard interface {
    // 返回非空字符串表示拒绝；在调用上游之前执行。
    CheckPre(toolName, serverID string, arguments map[string]interface{}) string
    // 返回非空字符串表示拒绝；在上游返回结果之后执行。
    CheckPost(toolName, serverID string, result *ToolCallResult) string
}

type KeyAuthenticator interface {
    AuthenticateKey(rawKey string) (grant KeyGrant, valid bool)
}

type KeyGrant struct {
    KeyID        string
    OrgID        string
    AllowedTools []string
    DeniedTools  []string
}
```

::warning[输出护栏只能阻止结果返回，无法撤销上游已经发生的副作用]

**取舍与边界**

- 可组合策略优先于最短调用路径：不同租户、服务器与合规规则可以叠加，不必为每个组合写 handler。
- 代价是每次调用经过更多步骤，钩子顺序不能被随意重排；更简单的替代是只做单层鉴权与转发。
- 迁移到工具代理或插件平台时，先定义拒绝层次和归因字段，再定义 finalizer；边界测试可让 pre guard 返回错误，断言上游计数为 0、预算未扣、证据记录仍在，并让 post guard 返回错误，断言结果被替换但结算仍执行。

### 机制：Collector 的租约与确认边界

读图目标：租约如何跨越接收、转换、入队与写入，`200` 又对应哪个时点。

```mermaid
flowchart TD
    accTitle: 字节租约如何跨接收与落库
    A([OTLP 请求]):::entry --> B{准入通过}:::core
    B --> C[(wire lease)]:::store
    C --> D[扫描并计价]:::core
    D --> E[(work lease)]:::store
    E --> F[[转换入队]]:::async
    F --> G([返回 200]):::ok
    G -.-> H[(写库或死信)]:::store
```

租约的核心不是“限流”，而是把进程中最占内存的几份数据都纳入同一预算：读入的 body、解码后的结构、转换后的行、以及等待写入的批次。`wire lease` 在 body 读取前申请，`work lease` 在扫描后按行负载价格申请；行的租约在入队时转移给 pending 批次，只有 drain 完成写入、死信或丢失记账后才释放。`200` 发生在 `enqueue` 成功之后，因此它确认的是“接收方已接管这批字节”，不是“ClickHouse 已提交”。

```go
// fi-collector/pkg/server/server.go，节选，注释为讲解补充
func (s *Server) drainNow(ctx context.Context) {
    s.pendMu.Lock()
    batch := s.pend
    leases := s.pendLeases
    s.pend = nil
    s.pendLeases, s.pendLeased = nil, 0
    seq := s.drainSeq
    s.drainSeq++
    s.draining.Add(1) // 在锁内先标记 busy，避免换出的租约被漏记。
    s.pendMu.Unlock()
    defer s.draining.Add(-1)
    defer func() { s.releaseDrained(seq, leases) }()
    if len(batch) == 0 {
        return
    }
    // ... 省略 curated、trajectory 与重试细节
    s.writer.InsertConfirmedWith(ctx, batch, chwriter.InsertOptions{})
}
```

::warning[进程崩溃会丢掉已返回 200、但仍在内存中的 pending 行]

**取舍与边界**

- 高吞吐异步确认优先于同步持久化：同步写 ClickHouse 可以让 200 更强，但会把写入延迟和故障直接暴露给 SDK，并削弱批量收益。
- 当前实现用租约控制内存、用死信和指标暴露丢失，明确不承诺 exactly-once；更简单的替代是低吞吐场景直接同步写。
- 迁移到日志、事件或指标采集时，先在接口文档写清 ack 语义，再配 drain、死信和 backlog 指标；边界测试可在 ClickHouse 停止时持续发送 span，观察 200 仍返回、pending 增长到预算后转为 503、恢复后 drain 补写，并确认死信与丢失指标能区分“已接收未写入”和“确实丢失”。

## 实践建议与设计启示

### 最小接入与部署边界

下图串联配置入口、运行组件与数据层。Standalone 的 `app` 容器包含网关、采集器、Django、Temporal worker 与 dev server、UI、Redis、对象存储和沙箱，Postgres 与 ClickHouse 独立成容器；Distributed 则全部拆成独立服务。

```mermaid
flowchart TD
    accTitle: 最小自托管的进程与存储边界
    subgraph Edge[调用方]
        A([Agent 应用]):::entry
    end
    subgraph Data[Go 数据面]
        G[LLM 网关]:::core
        C[OTLP 采集器]:::core
    end
    subgraph Control[Django 控制面]
        B[Django API]:::core
        W[Worker]:::async
    end
    subgraph Store[数据层]
        T[(Temporal)]:::store
        P[(Postgres)]:::store
        H[(ClickHouse)]:::store
    end
    A --> G
    A --> C
    G --> C
    C --> H
    B --> P
    B --> T
    B --> H
    T --> W
    W --> P
    W --> H
```

仓库里最值得先读的四个入口是 `agentcc-gateway/config.example.yaml`、`fi-collector/config/collector.yaml`、`docker-compose.yml` 与 `futureagi/tfc/temporal/drop_in/decorator.py`。最小接入可以先用 `./bin/install` 启动 Standalone，再让一个 OpenAI 客户端指向 `http://localhost:8090`，同时把 `FI_TRACES_URL` 指向 `http://localhost:4318` 让 SDK 上报 trace。默认的网关配置不包含模型供应商与 OTel 导出，需要复制示例后补全。

```yaml
# agentcc-gateway/config.yaml，节选，注释为讲解补充
providers:
  openai:
    base_url: "https://api.openai.com"
    api_key: "${OPENAI_API_KEY}"
    api_format: "openai"
    models:
      - gpt-4o-mini

otel:
  enabled: true
  service_name: "agentcc-gateway"
  exporter: "otlp"
  # Standalone 用 http://127.0.0.1:4318；Distributed 用 http://fi-collector:4318。
  endpoint: "http://127.0.0.1:4318"
  protocol: "http/protobuf"
  include_bodies: false
  headers:
    X-Api-Key: "${FI_API_KEY}"
    X-Secret-Key: "${FI_SECRET_KEY}"
    X-Project-Name: "agentcc-gateway"
```

配置里的 `X-Project-Name` 不是可选的装饰字段：采集器需要它把 span 路由到项目，缺失时请求会被拒绝，未知名称则按认证工作区自动创建 Observe 项目。`include_bodies` 默认关闭，因为它会把输入输出送到采集器；开启前应确认组织的隐私配置与保留策略。

| 文件或目录 | 作用 | 阅读顺序 |
| --- | --- | --- |
| `agentcc-gateway/config.example.yaml` | 网关供应商、路由、OTel 导出 | 先看 provider 与 otel |
| `fi-collector/config/collector.yaml` | 采集器监听、ClickHouse、认证与批量 | 先看 `clickhouse` 与 `auth` |
| `docker-compose.yml` | Standalone 进程与数据层 | 对照 `app` 服务 |
| `futureagi/tfc/temporal/drop_in/` | Celery 兼容任务层 | 先看 `decorator.py` 与 `runner.py` |

### 选型：Standalone、Distributed 还是 Helm

```mermaid
flowchart TD
    accTitle: 自托管部署方式的选择条件
    A([需要自托管]):::entry --> B{只在本机试用}:::core
    B -->|是| C([Standalone]):::ok
    B -->|否| D{需要弹性扩缩容}:::core
    D -->|是| E([Helm]):::ok
    D -->|否| F{单机高吞吐}:::core
    F -->|是| G([Distributed]):::ok
    F -->|否| C
```

Standalone 的约束是单机资源、单进程内的 Temporal dev server（SQLite 存储）与受限的代码沙箱；它适合评估与小团队。Distributed 把服务拆开，仍在一台大主机上运行，适合高吞吐但不要求 Kubernetes 弹性；Helm 适合独立扩缩容与外部数据层。选型时先看 **故障隔离和扩缩容需求**，再看运维能力；如果只是验证 Gateway 的请求治理或 Collector 的写入，完全可以用网关与采集器的最小组合，不必先上完整平台。

### 排障：Trace 不出现时先查哪一层

```mermaid
flowchart TD
    accTitle: Trace 不出现时的排查路径
    A([UI 无 Trace]):::entry --> B{采集器健康}:::core
    B -->|否| X[查进程与端口]:::danger
    B -->|是| C{请求被接受}:::core
    C -->|否| Y[查密钥与配额]:::warn
    C -->|是| D{分析库有行}:::store
    D -->|否| Z[查项目名与死信]:::warn
    D -->|是| E[查查询时间窗]:::core
```

排障顺序与数据路径一致：先看 `:9464/healthz` 和采集器日志，确认进程与端口；再看 SDK 是否收到 `401`、`429` 或 `413`，这些分别指向凭证、配额和 body 上限；然后确认资源属性里的 `project_name` 是否与项目一致，以及死信文件是否有行；最后检查 ClickHouse 的 `spans` 表与 UI 的时间窗/过滤器。不要只凭 SDK 收到 `200` 就判断 trace 已可查询，因为 `200` 只代表采集器入队。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 策略多、顺序影响扣费与拒绝点 | 显式阶段与顺序，安全门先于模型 | 钩子数量、优先级与并行只读范围 | 短路测试断言 provider 未调用、日志仍生成 |
| SSE 响应头不可撤回 | 首块前完成可切换性检查 | 首块判定标准、重试状态码、取消与排空 | 空流切备用成功；写头后失败不拼接第二份内容 |
| 工具调用有副作用 | 调用前后都可拒绝，拒绝仍收尾 | 审批、幂等键、撤销能力放在更早阶段 | pre guard 拒绝后上游计数为 0，预算已释放 |
| 大载荷超过消息上限 | 只传引用与 TTL，重试前重存 | 存储介质、加密、TTL 与清理策略 | 过期载荷得到明确错误，重试路径重新存储 |
| 采集端快于写入端 | ack 与持久化分开命名，backlog 可观测 | 同步/异步写入、死信、丢失指标与恢复 | 停掉 ClickHouse 后观察 200、pending、503 与死信 |

### 哪些可以简化

- **模型网关**：只做单租户模型代理时，可把插件流水线压缩成 middleware 链，但保留“前置检查串行、错误仍记录、流式收尾延后”三点；代价是失去统一排序与审计扩展点。
- **Trace 采集**：只做 Trace 接收且不需要自定义表结构时，优先用标准 OpenTelemetry Collector 与 ClickHouse exporter，比复制租约和死信逻辑更省维护成本；只有需要精确控制 v2 schema、字节预算与多租户准入时，自定义采集器才值得。
- **长任务**：分钟级、可丢失的批量计算用普通队列加幂等键足够；一旦跨服务、需要中途失败恢复或长时间心跳，再引入 Temporal。
- **大载荷**：只要参数接近消息上限，就应使用“存储 + 引用”，但必须同时设计 TTL、重试前重存和缺失时的明确错误，否则只是把丢数据从消息层转移到了缓存层。

## 参考来源

### 相关高星 GitHub 仓库

- [BerriAI/litellm](https://github.com/BerriAI/litellm)：另一个 OpenAI 兼容网关，可与本文的路由、成本跟踪和插件式治理对照。
- [open-telemetry/opentelemetry-collector](https://github.com/open-telemetry/opentelemetry-collector)：标准 Collector 实现，可对照 `fi-collector` 为何选择自定义接收器与写入器。
- [temporalio/temporal](https://github.com/temporalio/temporal)：Temporal 服务源码，帮助理解工作流历史、activity 重试与持久化执行。
- [modelcontextprotocol/modelcontextprotocol](https://github.com/modelcontextprotocol/modelcontextprotocol)：MCP 规范与 schema，帮助核对会话、传输和工具调用语义。
- [future-agi/traceAI](https://github.com/future-agi/traceAI)：Future AGI 的 OTel 追踪 SDK，帮助理解 Agent 侧 span 如何产生并上报。

### 相关深度文章与官方资料

- [OTLP Specification 1.12.0](https://opentelemetry.io/docs/specs/otlp/)：OTLP/HTTP 与 gRPC 的请求、响应、重试和 partial success 规则，是理解采集器拒绝语义的基础。
- [MCP Transports 2025-06-18](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)：Streamable HTTP 的 session、`Mcp-Session-Id`、`Origin` 校验与 SSE 语义，对应网关 MCP 入口的边界。
- [Temporal Activities](https://docs.temporal.io/activities)：activity 的注册、超时、心跳与幂等建议，帮助理解评估工作流为何把副作用放在 activity 而非 workflow 中。
