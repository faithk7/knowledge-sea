---
slug: centrifugo-real-time-platform-source-walkthrough
title: Centrifugo 源码导读：实时消息平台的装配、传输与引擎边界
summary: 面向开发者的 Centrifugo 高密度源码导读：从一条消息从后端发布到客户端收到的链路出发，拆解进程装配、传输接入、引擎组合、API 执行器与代理流的职责边界，并给出可迁移的简化实现思路。
topics:
- open-source
tags:
- architecture
- protocol
- streaming
- ably
- alternative
language: zh
status: published
access: free
published_at: 2026-12-15
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/centrifugal/centrifugo
  references:
  - https://deepwiki.com/centrifugal/centrifugo
  generated_at: 2026-12-16T00:01:47.282Z
---

## 核心结论

Centrifugo 本质上是一条「应用后端发布 → 独立实时服务器 → 客户端订阅推送」的搬运链路，其源码结构围绕三个边界展开：**进程装配边界**（`internal/app` 把配置、Node、引擎、API、消费者装进一个进程）、**客户端协议边界**（`internal/client` 与传输层把网络连接包装成 `centrifuge.Node` 可管理的客户端，且双向与单向传输走完全不同的接入路径）、**外部状态边界**（Broker / PresenceManager / MapBroker 用统一接口把内存、Redis、PostgreSQL、NATS 替换进 Node，能力并不等价）。

==三条必须记住的不变量==：（1）Node 依赖接口而非实现，`Broker`/`PresenceManager` 可整体替换，但各实现的持久性、历史恢复与多节点能力差异巨大，接口相等不等于能力相等；（2）订阅流代理把 `cancel` 函数和 `publisher` 放进 client storage 并随 unsubscribe 清理，==流的所有权必须与订阅生命周期严格绑定==，否则会泄漏外部连接；（3）消费者在 Node 关闭期间拒绝确认消息（`ErrShutdown`），==宁可不确认也不在 Node 已无法投递时假确认==，这是 at-most-once 投递模型下的安全兜底。

对自建简化实现最有价值的迁移点：用「接口 + 可替换后端」隔离传输层与状态层，用「回调恰好一次 + 并发信号量」保护订阅判定，用「取消函数入存储」管理长连接资源，以及在关闭时序上先排空消费者、再关 Node。

## 背景

实时消息推送是几乎所有 Web 应用迟早要面对的难题：浏览器/移动端需要长连接，后端想要 HTTP 的简单，两者之间还需要鉴权、频道、历史恢复、在线状态和横向扩展。自己造一个 WebSocket 网关不难，难的是把 PUB/SUB 做成生产可用——多节点广播、断线恢复、在线状态、历史缓存、权限模型、可观测性。

Centrifugo（仓库 `centrifugal/centrifugo`）是这个领域最完整的开源实现之一：Go 编写，语言无关的实时消息服务器，客户端通过 WebSocket / HTTP-streaming / SSE / gRPC / WebTransport 长连接接入，应用后端通过 HTTP/gRPC API 向频道发布消息。README 明确其定位：**把业务逻辑与实时传输层解耦**，并在 AI 流式响应、协作工具、聊天等场景给出「后端发布、服务端推送」的惯用法。

本文基于 `master` 分支（当前为 v6 代码库，模块路径 `github.com/centrifugal/centrifugo/v6`；v5 及更早版本的目录与符号可能不同）。以一条真实链路贯穿：**客户端发表评论 → 应用后端保存并调用 HTTP API 发布到频道 → Centrifugo 经 Broker 广播 → 所有在线订阅者收到**。围绕这条链路，按「系统全景 → 核心组件逐一拆解 → 核心运行链路 → 关键机制与设计取舍 → 实践建议」展开，所有源码符号均来自 `master` 分支已核验的文件，文档结论来自 centrifugal.dev 官方站点与 README。

## 系统全景

### 用一条链路看清职责

评论应用的真实约束：用户 A 在浏览器提交评论，HTTP 请求先进**应用后端**（校验、落库），后端再用 Centrifugo 的 HTTP API 发布到频道 `news:42`；Centrifugo 负责把这条消息尽快送到所有订阅者；A 自己也在订阅者之列，但 A 的浏览器**不能只依赖推送**——设计文档明确要求把新评论数据放在 AJAX 响应里回显，推送只作为旁路，否则服务器抖动时用户会以为评论失败。

这是理解 Centrifugo 内部边界的关键：**发布者永远在后端，Centrifugo 只做传输与扇出，不负责业务校验和持久化**。

```mermaid
flowchart TD
    accTitle: 各子系统如何围绕 centrifuge.Node 装配
    subgraph Client[客户端域]
        SDK[客户端 SDK 或单向客户端]:::entry
    end
    subgraph Process[Centrifugo 进程]
        TR[传输接入层]:::core
        NODE[centrifuge.Node]:::core
        ENG[引擎组件组]:::core
        APIE[API 执行器与消费分发]:::core
    end
    subgraph External[进程外]
        STOR[(Redis 或 PostgreSQL)]:::store
        BACK[应用后端与消息队列]:::external
    end
    SDK --> TR --> NODE
    APIE --> NODE
    NODE --> ENG --> STOR
    APIE --> BACK
```

读图目标：一眼看出「进程内谁依赖谁、进程外谁被依赖」。`centrifuge.Node` 是所有入流与出流的中枢：传输层把连接变成客户端交给它，API 执行器把发布命令交给它，引擎组件组替它做跨节点广播与状态存储。

| 子系统 | 主要功能 | 调用方 | 接口/入口 | 依赖 | 状态归属 | 源码位置 |
|---|---|---|---|---|---|---|
| 装配层 | 配置、接线、生命周期 | CLI、扩展 | `App.New` / `Start` / `Run` | 全部子系统 | 进程级资源注册 | `internal/app` |
| 配置层 | 频道选项、命名空间、规则查询 | 客户端回调、API、消费者 | `config.Container` 的 `ChannelOptions` | `internal/config` | 只读规则 | `internal/config` |
| 接入层 | 传输适配、连接鉴权、客户端事件 | 浏览器/移动端 | transport handler → `centrifuge.NewClient` | `internal/client`、`internal/uniws` 等 | 连接与订阅瞬时状态 | `internal/client`、`internal/websocket`、`internal/uniws` 等 |
| 引擎层 | 频道 PUB/SUB、历史、在线状态、映射 | Node | `Broker` / `PresenceManager` / `MapBroker` / `Controller` 接口 | `internal/app/engine.go` 装配 | 历史、presence、跨节点通知 | `internal/natsbroker`、`internal/pgstreambroker`、`internal/pgmapbroker`、`internal/controllers`、`internal/redisshard` |
| API 层 | 后端发布、广播、查询 | 应用后端、消费者 | HTTP/gRPC API → `api.Executor` | `internal/api` | 请求内瞬时状态 | `internal/api` |
| 代理层 | 连接/订阅/发布/流式事件转发 | 客户端事件 → Node 回调 | `ConnectProxy` / `SubscribeProxy` 等接口 | `internal/proxy` | 流式代理的取消函数 | `internal/proxy` |
| 消费者层 | 外部队列接入 | Kafka/PG 等 | `consumer.Run(ctx)` → `Dispatcher` → `Executor` | `internal/consuming` | 消息确认与重试 | `internal/consuming` |

**为什么这样划分**：把「连接管理」（Node/客户端协议）和「业务策略」（鉴权、频道选项、代理）分开，Node 就能作为独立 Go module 复用；把「引擎」从 Node 抽成接口，内存/Redis/PostgreSQL/NATS 才能按部署需要替换；把 API 与消费者统一到同一 `Executor`，发布路径就只有一条。==若把引擎合并进 Node，每次换存储都要改核心库；若把代理逻辑合并进传输层，多路径权限分支会散落在每个 transport 里，无法统一审计==。

## 核心组件逐一拆解

先看类型关系，再看各组件的源码实现。`internal/app` 是本仓库唯一负责「把别人拼起来」的层，`internal/client`、`internal/api` 等其余包都通过它拿配置、挂回调。

```mermaid
classDiagram
    accTitle: 本仓库核心类型与外部依赖边界
    class app.App {
        +New(cmd, configFile, opts) *App
        +Start(ctx) error
        +Run(ctx) error
        +Shutdown(reason, code) (int, error)
    }
    class config.Container {
        +ChannelOptions(ch) ...
        +ChannelOptionsRef(ch) ...
        +UserAllowed(ch, user) bool
    }
    class client.Handler {
        +Setup() error
        +OnClientConnecting(ctx, e) ...
        +OnSubscribe(...) ...
        +OnPublish(...) ...
    }
    class api.Executor {
        +Publish(cmd) ...
        +Broadcast(cmd) ...
    }
    class api.Dispatcher {
        +DispatchCommand(ctx, method, data) error
        +DispatchPublication(ctx, channels, pub) error
    }
    class consuming.Consumer {
        <<interface>>
        +Run(ctx) error
        +Close(ctx) error
    }
    class service.Service {
        <<interface>>
        +Run(ctx) error
    }
    class centrifuge.Node
    app.App ..> config.Container
    app.App ..> client.Handler : 创建并注册回调
    app.App ..> api.Executor : 按协议建三个实例
    app.App ..> api.Dispatcher
    app.App ..> consuming.Consumer : 管理生命周期
    client.Handler --> config.Container : 查询频道选项
    client.Handler --> centrifuge.Node : Setup 注册回调
    api.Executor --> centrifuge.Node : Publish 与 Broadcast
    api.Dispatcher --> api.Executor : 分发命令与发布
    consuming.Consumer ..> api.Dispatcher : 经分发接口提交
```

读图目标：分清「谁持有谁」与「谁回调谁」。图中 `centrifuge.Node` 来自独立 Go module `github.com/centrifugal/centrifuge`，本仓库只通过接口与回调驱动它；`service.Service` 与 `consuming.Consumer` 是后台任务与消费者的契约，由 `service.Manager` 管理（`internal/service/service.go` 与 `internal/app/app.go` 的 `services`/`ingest` 两个 manager 字段）。==这条边界意味着：客户端状态机与 Broker 实现细节在另一个仓库，本仓库的职责是配置、接线与应用层策略==。

### 装配层：App 与生命周期

**用途与边界**：`App` 是进程内装配与生命周期对象——不是消息核心。`internal/app/app.go` 的 `New` 按固定阶段加载配置、构造容器、代理映射、Node、引擎、handler 与服务；`internal/app/lifecycle.go` 的 `Start` 先绑定全部监听再启动 Node 与服务；`internal/app/run.go` 的 `Run` 是运行入口（其信号与重载细节本次未核验，材料未说明）。`Shutdown` 的注释明确规定了顺序：生产者与消费者停止接收新工作、服务器停止接收、消费者排空、等待生产者、Node 关闭、服务器收尾、服务停止，最后按注册逆序执行 stop 步骤。

```mermaid
flowchart TD
    accTitle: 启动时装配阶段与运行顺序
    A([CLI 启动]):::entry --> B[加载配置与日志]:::core
    B --> C[构造配置容器]:::core
    C --> D[装配代理与 Node]:::core
    D --> E[注入引擎与回调]:::core
    E --> F[绑定全部监听]:::warn
    F --> G([启动 Node 与服务]):::ok
```

装配阶段在 `New` 里是一张显式的函数切片（节选，注释为讲解补充）：

```go
// New 从配置文件和命令行参数构建 App。
func New(cmd *cobra.Command, configFile string, opts Options) (*App, error) {
    a := &App{
        cmd:        cmd,
        configFile: configFile,
        extensions: opts.Extensions,
        lifecycle:  newLifecycle(),
    }
    a.serviceCtx, a.serviceCancel = context.WithCancel(context.Background())
    a.ingestCtx, a.ingestCancel = context.WithCancel(context.Background())

    phases := []func() error{
        a.setupConfigAndLogging, // 1, 2 配置校验与日志
        a.setupContainer,        // 3   配置容器
        a.setupProxies,          // 4   代理映射
        a.setupNode,             // 5   centrifuge.Node
        a.setupEngines,          // 6   引擎注入
        a.setupHandlers,         // 7   客户端/API/扩展回调
        a.setupServices,         // 8   后台服务与消费者
    }
    // 依次执行 phases；任一步失败都会清理已创建资源后再返回错误。
}
```

`Start` 的边界是「先全部 bind，再启动任何东西」（`internal/app/lifecycle.go`，节选，注释已翻译）：

```go
// 先构建所有服务器并完成全部监听绑定，再启动任何东西。
if err := a.buildHTTPServers(); err != nil {
    return a.fatal(err, "error running HTTP server")
}
if cfg.GrpcAPI.Enabled {
    a.grpcAPIServer, err = a.buildGRPCAPIServer()
    if err != nil {
        return a.fatal(err, "error creating GRPC API server")
    }
}
if cfg.UniGRPC.Enabled {
    a.grpcUniServer, err = a.buildGRPCUniServer()
    if err != nil {
        return a.fatal(err, "error creating uni GRPC server")
    }
}

if err := a.node.Run(); err != nil {
    return a.fatal(err, "error running node")
}
a.serviceDone = a.runServices(a.serviceCtx, a.services)
a.ingestDone = a.runServices(a.ingestCtx, a.ingest)
```

消费者与普通后台服务被放进**两个独立的管理器**（`services` 与 `ingest`），各自有 `serviceCtx`/`ingestCtx`，这是后面「消费者必须先于 Node 停止」能成立的前提。

::principle[先绑定全部监听，再启动任何组件]

`setupEngines` 里对 Node 的注入同样固定（`internal/app/engine.go`）：`node.SetController(controller)`（注释说明 Node 不会关闭 controller，所以 App 用 `a.closeOnStop("controller", controller)` 自己登记清理）、`node.SetBroker(broker)`、`node.SetPresenceManager(presenceManager)`，另一函数里 `node.SetMapBroker(mapBroker)`。

> **设计与实践**：装配层的核心设计是「**把启动与停机都写成显式阶段表**」：`New` 用函数切片固化装配顺序，`Start` 把绑定与运行分离，`Shutdown` 用编号步骤固化停机顺序。必须保持的不变量：==监听全部绑定成功后才运行 Node==；==消费者与后台服务用不同上下文与不同管理器==；任一步失败必须回滚已创建资源（`fatal` 返回错误而非继续）。这防住「半启动进程占着端口」「停机顺序颠倒导致已确认消息丢失」两类故障。可迁移的工程实践：**为进程生命周期写一份有序的阶段清单，并把回滚登记到资源创建处（如 `closeOnStop`）**。适用条件：组件超过 3 个且有端口/连接类资源。代价：阶段表与资源登记需要人工保持同步。更简单的替代方案：少量组件时用构造函数链并在最外层 defer 清理。最小实现要保留的契约：装配顺序可见、错误可回传到调用方、启动前置条件（绑定）先于副作用（运行）。一个边界测试：让第 6 阶段失败，断言第 1–5 阶段登记的资源都被清理且没有监听残留；再用启动期间收到退出信号（`isStopping`）验证返回 `errShutdownDuringStart` 而不是继续运行。

### 配置层：Config 与 Container

**用途与边界**：`config.Config` 是单一配置模型，覆盖 HTTP、引擎、broker/presence/map/controller、客户端、频道、API、消费者与各传输（字段名与配置键不总相同：`HTTP`→`http_server`、`HttpAPI`→`http_api`、`PresenceManager`→`presence_manager`、`MapBroker`→`map_broker`）。`config.Container` 是运行期只读视图：构造时把配置**预编译**成按频道点查的表，客户端回调、API 执行器每次请求都从它取频道选项，而不是各自解析配置。

```mermaid
flowchart TD
    accTitle: 配置从来源到运行期查询的路径
    A[/配置文件 环境变量 命令行/]:::entry --> B[NewContainer 预编译]:::core
    B --> C[(Container 原子快照)]:::store
    C --> D[客户端回调查频道选项]:::core
    C --> E[API 执行器查频道选项]:::core
    F[配置热更新]:::warn --> C
```

| 调用方 | 入口 | 输入 | 输出 | 典型失败 |
|---|---|---|---|---|
| 客户端订阅 | `client.Handler.OnSubscribe` | 频道名 | 频道选项、是否存在 | 未知频道拒绝订阅 |
| 客户端发布 | `client.Handler.OnPublish` | 频道名 | 选项 + 数据格式 | 未知频道/非 stream/坏格式 |
| API 发布 | `api.Executor.Publish` | 频道名 | 同上 | 同上 |
| 用户限定频道 | `config.Container.UserAllowed` | 频道名、用户 ID | 是否允许 | 不允许则继续后续分支 |

```go
// Container 包装配置，提供同步访问、热更新以及所需部分的编译结果。
type Container struct {
    configValue atomic.Value
}

func NewContainer(config Config) (*Container, error) {
    preparedConfig, err := getPreparedConfig(config)
    if err != nil {
        return nil, err
    }
    c := &Container{}
    c.configValue.Store(preparedConfig)
    return c, nil
}

// ChannelOptions 按当前频道配置返回该频道的选项。
func (n *Container) ChannelOptions(ch string) (string, string, configtypes.ChannelOptions, bool, error) {
    nsName, rest, chOpts, ok := n.channelOptions(ch)
    return nsName, rest, *chOpts, ok, nil
}

// ChannelOptionsRef 是热点路径版本：按引用返回而不复制——选项很大，
// 每帧复制会占用栈空间，足以让小栈起步的 goroutine 被迫扩容。
// 选项是共享的，绝不能修改。
func (n *Container) ChannelOptionsRef(ch string) (*configtypes.ChannelOptions, bool, error) {
    _, _, chOpts, ok := n.channelOptions(ch)
    return chOpts, ok, nil
}
```

（源码路径：`internal/config/container.go`，注释已翻译。）`ChannelOptions` 返回五个值：命名空间名、频道剩余部分、频道选项、是否存在、错误——`_, rest, chOpts, found, err` 的调用形态在 `client.Handler` 与 `api.Executor` 里都能看到。`NewContainer` 用 `atomic.Value` 存放预编译配置，热更新只需换快照；==共享的 `ChannelOptions` 绝不能原地修改==，否则会污染其他频道的判定（热点路径注释明确要求不可修改）。

> **设计与实践**：配置层的核心设计是「**配置只读、点查预编译**」：所有策略查询走 `Container`，热点路径按引用取选项避免大结构复制。必须保持的不变量：`ChannelOptions` 的五个返回值顺序与含义（`rest` 用于频道名校验）、`found=false` 必须被调用方当作拒绝条件、共享选项只读。这防住「同一频道在不同入口得到不同规则」「高频请求下大结构复制拖垮栈与 GC」两类问题。可迁移的工程实践：**把规则预编译成不可变快照，用原子指针替换实现热更新，读路径绝不加锁**。适用条件：规则需要热更新或高频查询。代价：更新时要重建派生表，旧快照引用需等读者退出。更简单的替代方案：低频配置直接每次解析，用互斥锁保护。最小实现要保留的契约：查询返回值包含「是否存在」标志与频道剩余名；共享对象不可改。一个边界测试：配置两个命名空间（一个开启历史、一个未开），分别查询各自频道并断言选项互不污染；再触发一次热更新，断言旧引用仍可用且新查询返回新快照。

### 接入层：传输与客户端

**用途与边界**：把各种长连接（WebSocket、SSE、HTTP-streaming、WebTransport、gRPC）统一成 `centrifuge` 能管理的客户端。官方文档把所有传输分为两组——**双向传输**（需要官方 SDK，支持全部特性：动态订阅、恢复、RPC）与**单向传输**（原生 API 即可，频道在连接时确定，没有动态订阅/恢复/RPC，除 gRPC 外均为 JSON）。这个分类直接决定了接入层内部的两条路径。

```mermaid
flowchart TD
    accTitle: 双向与单向传输接入的两条路径
    BIDIR[双向客户端 SDK]:::entry --> BT[双向传输 Handler]:::core
    BT --> NC[NewClient 建立客户端]:::core
    NC --> NODE[centrifuge.Node]:::core
    UNI[单向原生客户端]:::entry --> UT[单向传输 Handler]:::core
    UT --> PC[ProtocolConnect 直连]:::core
    PC --> NODE
```

读图目标：注意 `NewClient` 与 `ProtocolConnect` 是两条不同入口。双向路径由 `centrifuge` 库管理连接状态（订阅恢复、ping/pong、重连），单向路径只是「连接成功后直接进入协议连接」，之后 handler 只处理控制帧——这解释了为什么单向传输拿不到高级特性。

**主要用法与输入输出**：

| 用法 | 触发条件 | 输入 | 可观察输出 | 失败行为 |
|---|---|---|---|---|
| 双向 WebSocket | 浏览器 SDK 连接 `/connection/websocket` | `ConnectRequest` JSON/Protobuf | 连接就绪、后续订阅/发布回执 | 鉴权失败回 `ErrorTokenExpired` / `DisconnectInvalidToken`，由 Node 决定通知或断连 |
| 单向 WebSocket | 原生 `WebSocket` 连接单向端点 | URL 参数 `cf_connect` 或首条消息 | 连接处订阅的频道持续推送 | 解码失败以 bad-request 关闭（DeepWiki 线索，未逐字核验） |
| 单向 SSE / HTTP-streaming | 原生 `EventSource` 等 | 连接参数（未逐字核验） | 同上 | 按传输各自的错误语义 |
| 单向 gRPC | 原生 gRPC 客户端 | 一元 streaming 请求 | 同上（Protobuf） | 材料未说明（本文未核验 uni gRPC 实现细节） |

以单向 WebSocket 为例，`internal/uniws/handler.go` 展示了「先连接、后校验、再只读控制帧」的完整契约（节选，注释已翻译）：

```go
const connectUrlParam = "cf_connect"

// 先看 URL 是否直接带 ConnectRequest。
connectRequestString := r.URL.Query().Get(connectUrlParam)
if connectRequestString != "" {
    req = &protocol.ConnectRequest{}
    err := cfjson.Unmarshal(convert.StringToBytes(connectRequestString), req, 0)
    // ... 解码失败走 bad-request close frame
}

// URL 没带就从第一条 WS 消息读取，之后不再接受任意客户端数据。
if req == nil {
    _, data, err := conn.ReadMessage()
    if err != nil {
        waitClose()
        return
    }
    req = &protocol.ConnectRequest{}
    err = cfjson.Unmarshal(data, req, 0)
}

c.ProtocolConnect(req)

// 连接后仍要读帧：处理 pong 保活与客户端 close 帧。
// 客户端唯一合法数据消息是对 ping 的回复，其余一律断开。
// 数据帧正文被跳过而不读入内存、不解压。
for {
    if _, _, err := conn.NextReader(); err != nil {
        break
    }
    if !transport.consumePong() {
        log.Info()...Msg("disconnect client sending data message which is not a reply to ping")
        c.Disconnect(centrifuge.DisconnectBadRequest)
        break
    }
}
```

（源码路径：`internal/uniws/handler.go`；部分 log 行做了压缩，`// ...` 处省略了错误处理，注释为讲解补充与翻译。）这段代码守住了单向传输的一条不变量：==连接后客户端只能发 pong 与控制帧==，发送任何业务数据立即以 `DisconnectBadRequest` 断开——因为单向协议根本没有请求-响应通道，放任数据帧会打破协议假设。

**连接鉴权与订阅策略**：`internal/client.Handler` 通过 `Setup()` 把业务回调挂到 Node。连接回调先看有没有连接 token（JWT），再看是否配了 connect proxy；订阅回调按「token → 用户限定频道 → subscribe proxy → 订阅流代理 → 客户端允许 → insecure」的顺序逐级判定（节选，注释已翻译）：

```go
// OnSubscribe 的权限判定分支，按优先级依次结算。
if e.Token != "" {
    // 订阅 token：优先使用订阅专用验证器。
    tokenVerifier := h.tokenVerifier
    if h.subTokenVerifier != nil {
        tokenVerifier = h.subTokenVerifier
    }
    token, err := tokenVerifier.VerifySubscribeToken(e.Token, ...)
    if err != nil {
        if errors.Is(err, jwtverify.ErrTokenExpired) {
            return ..., centrifuge.ErrorTokenExpired
        }
        if errors.Is(err, jwtverify.ErrInvalidToken) {
            return ..., centrifuge.ErrorPermissionDenied
        }
    }
    options = token.Options
    allowed = true
    options.Source = subsource.SubscriptionToken
} else if isUserLimitedChannel && c.UserID() != "" && h.cfgContainer.UserAllowed(e.Channel, c.UserID()) {
    allowed = true
    options.Source = subsource.UserLimited
} else if chOpts.SubscribeProxyEnabled && !isUserLimitedChannel {
    r, _, err := subscribeProxyHandler(c, e, chOpts, getPerCallData(c))
    return r, SubscribeExtra{}, err
} else if chOpts.SubscribeStreamProxyEnabled && !isUserLimitedChannel {
    r, publishFunc, cancelFunc, err := subscribeStreamHandlerFunc(c, chOpts.SubscribeStreamBidirectional, e, chOpts, getPerCallData(c))
    return r, SubscribeExtra{}, err
} else if chOpts.SubscribeForClient && (c.UserID() != "" || chOpts.SubscribeForAnonymous) && !isUserLimitedChannel {
    allowed = true
    options.Source = subsource.ClientAllowed
} else if cfg.Client.Insecure {
    allowed = true
    options.Source = subsource.ClientInsecure
}
```

（源码路径：`internal/client/handler.go` 的 `OnSubscribe`；省略了返回类型与部分上下文。）==判定顺序是决定性的==：token 先行使代理配置仅在无 token 时生效，`user-limited` 频道（命名空间开 `user_limited`）会跳过代理分支——因为这类频道由配置决定谁能订阅，不需要回源后端。若把顺序调换，同一频道在 token 与代理共存时会出现两种结算结果。

> **设计与实践**：接入层的核心设计是「传输只负责字节进出，策略全部收口在 `client.Handler` 的事件回调查询里」，用 `cfgContainer` 作为唯一规则来源。必须保持的不变量：订阅判定恰好执行一次且结果回传给 Node 的 `SubscribeCallback`；单向连接除 pong 外不接受数据消息。这防住了两类故障：权限分支散落导致的「同一频道不同传输鉴权不一致」，以及并发回调漏调导致的「订阅预留永久占用」。可迁移的工程实践：**把所有业务判定做成纯函数挂在配置容器上，传输层保持哑管道**。适用条件：有 2 种以上接入方式或需要统一审计权限。代价：回调函数会变长，需要按方法拆分。更简单的替代方案：直接在传输层写 if 分支（仅单传输时可行）。最小实现要保留的契约：判定结果必须转成「接受/拒绝+原因」两种终态并回传给连接层。一个边界测试：对同一频道分别用 token 与代理配置发起订阅，断言 token 分支始终优先；再用「回调返回错误后 client 仍发送订阅」验证第二次订阅仍会触发判定，不会被上次结果缓存。

### 引擎层：Broker、PresenceManager、MapBroker 与 Controller

**用途与边界**：引擎是 Node 背后的「状态与扇出」层。官方文档定义它由两部分组成——**Broker**（负责节点间发布、频道订阅/发布、以及频道历史）与 **Presence Manager**（在线状态）；此外还有 MapBroker（map 状态频道）与 Controller（多节点心跳、节点发现、survey、订阅/断开命令传播）。==Broker 承担跨节点 PUB/SUB，Presence 承担在线状态，两者能力模型完全不同，官方默认 `engine.type` 为 `memory`==。

```mermaid
flowchart TD
    accTitle: 引擎按接口装配到 Node
    subgraph Setup[装配阶段]
        ENG[引擎配置]:::entry
        BROKER[Broker 实现]:::core
        PRES[Presence 实现]:::core
        MAPB[MapBroker 实现]:::core
        CTRL[Controller 实现]:::core
    end
    ENG -->|组合或独立| NODE
    BROKER --> NODE
    PRES --> NODE
    MAPB --> NODE
    CTRL --> NODE
    NODE[centrifuge.Node]:::core
```

读图目标：装配在启动时一次性完成，运行期 Node 只依赖接口。组合配置（`engine.type=redis`）与独立配置（`broker.enabled=true` + `presence_manager.enabled=true`）并不互斥：独立配置允许把不同实现分别注入（例如 NATS broker 配 Redis presence）。

各实现的能力与官方文档表述（节选自引擎文档，均已核验 URL）：

| 实现 | 多节点 | 历史/恢复 | 备注 |
|---|---|---|---|
| Memory Engine（默认） | 不支持（单节点） | 仅进程内存，重启即失 | 无网络往返，开箱即用 |
| Redis Engine | 支持，经 Redis PUB/SUB 互连 | 历史存 Redis，节点重启不丢 | 需要单独部署 Redis；`history_use_lists` 已废弃，默认 Stream |
| Redis broker + presence | 同上 | 同上 | 两者可用不同 Redis 实例分担负载 |
| NATS broker | 支持 | **不可用** | 官方原文：只支持不可靠 at-most-once PUB/SUB，history 与消息恢复特性不可用，且不集成 JetStream |
| PostgreSQL broker | 支持（实验性，需 PG16+） | 完整支持 | 事务化发布（与业务写同一事务），outbox worker 投递 |
| PostgreSQL controller | 支持（实验性） | 控制消息按天分区 | 允许「只用 PostgreSQL」跑多节点 |

::warning[NATS 无历史与恢复，接口相同不代表能力相同]

官方文档还明确给出了一个关键差异：==Redis broker 的 PUB/SUB 与历史是分离的两套机制——未配置历史选项时走纯 PUB/SUB（fire-and-forget，无 offset 追踪）；PostgreSQL broker 没有这个区分，流表同时承担实时投递与历史==。这解释了为什么「接口相同」绝不等于「语义相同」：选择引擎本质上是选择一套交付语义，而不只是换一个存储。

> **设计与实践**：引擎层的核心设计是「Node 依赖接口、装配层选实现」，用 `internal/app/engine.go` 一次性注入。必须保持的不变量：**启用历史/恢复/缓存依赖具体实现的支撑**，配置不能假设所有实现都支持同一能力集（NATS 即反例）；启用独立 broker/presence 时，两者必须指向语义匹配的后端。这防住「换后端后静默丢失历史恢复」「map 频道误用 stream broker 语义」两类故障。可迁移的工程实践：**把能力差异写进能力矩阵并在启动时校验**，而不是留给运行期。适用条件：你的系统有 ≥2 种可替换后端。代价：接口方法的语义需要在文档里逐条标注。更简单的替代方案：单一后端时直接定义具体接口。最小实现要保留的契约：发布返回明确的 stream offset/epoch（有历史时）或空位置（无历史时），消费者按此区分。一个边界测试：用无历史配置的频道发布多条消息再调用历史接口，断言返回空且不报错；再用开启历史的同配置频道验证 offset 单调递增。

### 代理层：事件与流式代理

**用途与边界**：`internal/proxy` 把 connect、refresh、subscribe、publish、RPC、subscribe-stream 等事件适配到外部 HTTP/gRPC 服务，是应用除 HTTP API 之外的第二个网络边界——区别在于代理是**客户端事件驱动**的（客户端连上来/订阅时触发），而 API 是后端主动发布的。流式代理（订阅流）把「客户端订阅」映射为「对外部后端的长期 gRPC 流」，Centrifugo 在此扮演 WebSocket-to-GRPC 代理：后端首帧必须回 `SubscribeResponse`（接受或拒绝），此后每个 `Publication` 帧只定向推给这一条连接，==不会广播给同频道的其他订阅者==。

```mermaid
flowchart TD
    accTitle: 客户端事件如何映射到代理后端
    EV[客户端事件]:::entry --> DI{按配置选择}:::core
    DI -->|普通代理| H1[HTTP 或 gRPC 后端]:::external
    DI -->|订阅流代理| GS[gRPC 流式后端]:::external
    GS -->|首帧回复订阅| ST[接受并持续推送]:::async
    GS -->|首帧拒绝| RR[拒绝订阅]:::danger
    ST -->|订阅结束| CA[调用取消函数]:::warn
```

读图目标：注意普通代理与流式代理的生命周期差异——前者一次请求一次响应，后者在订阅存续期间由 `goroutine` 常驻读流，取消函数由 `SubscribeStreamProxy.SubscribeStream` 返回并交回调用方。实现节选（注释已翻译；源码路径 `internal/proxy/subscribe_stream_handler.go` 的 `SubscribeStream`）：

```go
func (p *SubscribeStreamProxy) SubscribeStream(
    ctx context.Context, bidi bool, sr *proxyproto.SubscribeRequest, pubFunc OnPublication,
) (*proxyproto.SubscribeResponse, StreamPublishFunc, func(), error) {
    ctx, cancel := context.WithCancel(ctx)

    var stream ChannelStreamReader
    var publishFunc StreamPublishFunc
    if bidi {
        bidiStream, err := p.SubscribeBidirectional(ctx)
        if err != nil {
            cancel()
            return nil, nil, nil, err
        }
        // 双向流：首条消息带上 SubscribeRequest，之后客户端 publish 走同一流。
        err = bidiStream.Send(&proxyproto.StreamSubscribeRequest{SubscribeRequest: sr})
        if err != nil {
            cancel()
            return nil, nil, nil, err
        }
        stream = bidiStream
        publishFunc = func(data []byte) error {
            return bidiStream.Send(&proxyproto.StreamSubscribeRequest{
                Publication: &proxyproto.Publication{Data: data},
            })
        }
    } else {
        stream, err = p.SubscribeUnidirectional(ctx, sr)
    }

    // 唯一一个定时器负责在首帧到来前取消流。
    timer := time.AfterFunc(p.config.Timeout.ToDuration(), cancel)
    resp, err := stream.Recv()
    if !timer.Stop() {
        cancel()
        return nil, nil, nil, errors.New("timeout waiting for first message from stream proxy")
    }
    if err != nil {
        cancel()
        return nil, nil, nil, err
    }
    go readStream(ctx, cancel, stream, pubFunc)
    return resp.SubscribeResponse, publishFunc, cancel, nil
}
```

这段代码里有三个必须理解的取舍：**超时用定时器取消而非同步等待**（因为首帧可能永远不来，`time.AfterFunc` 到期直接 cancel，`Recv` 随之出错返回）；**超时与首帧之间的竞态用 `timer.Stop()` 的返回值判定**——`Stop` 返回 false 说明定时器已经触发或正在触发，此时首帧不可信，必须整体失败；**读流放入独立 goroutine**（`readStream`），订阅期间持续把后端帧转到客户端，取消函数返回给上层，由订阅生命周期决定何时调用。

> **设计与实践**：代理层的核心设计是「事件回调 + 长期资源所有权」：普通代理无状态，流式代理把 `cancel` 和 `publisher` 交给调用方存入 client storage，随 unsubscribe 回收。必须保持的不变量：==每个订阅流恰好对应一个取消函数，且只能在订阅存续期间被调用==。这防住「客户端断开但后端流继续跑」的 goroutine/连接泄漏，以及「取消函数被重复调用」导致重复关闭外部流的问题（`context.WithCancel` 天然幂等，自定义取消函数需自行保证幂等）。可迁移的工程实践：**把长期外部资源的生命周期绑定到用户可见事件的开始与结束，资源句柄随事件存储**。适用条件：存在按连接或按订阅创建的第三方流。代价：客户端 storage 需要清理路径，漏掉即泄漏。更简单的替代方案：不要个性化流，统一经频道 publish（官方也建议优先这样）。最小实现要保留的契约：首帧协议握手 + 一个可幂等调用的取消函数 + 一个结束回调。一个边界测试：订阅建立后立即取消订阅，断言后端收到流结束、客户端 storage 中句柄被清除；再对已取消的句柄二次调用取消函数，断言无错误且无重复关闭。

### API 层：Executor、HTTP Handler 与 gRPC

**用途与边界**：把应用后端的调用变成 Node 命令。`api.Executor` 是唯一执行器类型，`internal/app` 在 `setupHandlers` 里按协议各建一个：`Protocol: "http"`、`"grpc"`、`"consuming"`，OpenTelemetry 开关分别取 `cfg.OpenTelemetry.API` 与 `cfg.OpenTelemetry.Consuming`（`internal/app/app.go` 已核验）。业务判定（频道存在性、订阅类型、数据格式）集中在 Executor 里，HTTP/gRPC 层只做解码、路由与错误映射。

```mermaid
flowchart TD
    accTitle: API 请求从入口到 Node 的校验与发布
    A([后端 HTTP 或 gRPC 请求]):::entry --> B[路由与鉴权中间件]:::core
    B --> C[api.Handler 解码请求]:::core
    C --> D{Executor 校验}:::warn
    D -->|失败| E[返回 API 错误]:::danger
    D -->|通过| F[Node 发布到引擎]:::core
    F --> G([返回 offset 与 epoch]):::ok
```

主要用法对照：

| 用法 | 触发条件 | 输入 | 输出 | 失败行为 |
|---|---|---|---|---|
| HTTP `publish` | 后端 POST 发布接口 | JSON：频道、数据、可选历史/幂等参数 | `PublishResult{offset, epoch}` | 413 体超限、400 解码失败、业务错误按错误模式映射 |
| gRPC `Publish` | 后端 gRPC 调用 | Protobuf 请求 | 同上 | 按 gRPC 状态码（本文未核验具体映射，材料未说明） |
| `broadcast` | 一次发给多频道 | 频道列表 + 共享负载 | 每频道独立结果 | 任一频道临时错误使整条可重试 |
| 消费者 `publish`/`broadcast` | 外部队列消息 | 消费载荷或 Publication | 无（结果影响确认） | 见链路四 |

发布校验与调用 Node 的核心路径（`internal/api/api.go` 的 `Publish`，节选，注释已翻译）：

```go
_, _, chOpts, found, err := h.cfgContainer.ChannelOptions(ch)
if err != nil {
    resp.Error = ErrorInternal
    return resp
}
if !found {
    resp.Error = ErrorUnknownChannel
    return resp
}
// 该 API 只面向 stream 频道：map 频道须用 map_publish，
// shared poll 频道须用 shared_poll_publish。空订阅类型默认按 stream 处理。
switch chOpts.SubscriptionType {
case "", "stream":
    // ok
default:
    log.Warn()...Msg("publish called on non-stream namespace")
    resp.Error = ErrorBadRequest
    return resp
}

// 数据格式校验：JSON 与二进制载荷都按频道选项检查。
if err := config.ValidatePublicationData(data, chOpts.PublicationDataFormat); err != nil {
    log.Warn()...Msg("bad publish request")
    resp.Error = ErrorBadRequest
    return resp
}

result, err := h.node.Publish(
    cmd.Channel, data,
    centrifuge.WithHistory(historySize, historyTTL.ToDuration(), historyMetaTTL.ToDuration()),
    centrifuge.WithTags(cmd.GetTags()),
    centrifuge.WithIdempotencyKey(cmd.GetIdempotencyKey()),
    centrifuge.WithDelta(delta),
    centrifuge.WithVersion(cmd.Version, cmd.VersionEpoch),
)
if err != nil {
    resp.Error = toAPIErr(err)
    return resp
}
resp.Result = &PublishResult{
    Offset: result.StreamPosition.Offset,
    Epoch:  result.StreamPosition.Epoch,
}
return resp
```

（log 行做了压缩，核心分支与错误名逐字保留；`Broadcast` 用容量 1024 的信号量 `broadcastRequestMaxConcurrency` 并发处理每个频道，逐频道调用同一套 `ChannelOptions`/校验/`node.Publish` 逻辑并在 `Responses` 中返回各自结果。）

> **设计与实践**：API 层的核心设计是「**校验收口在执行器、编解码留在协议层**」，三种调用来源共享同一实现，因此发布校验只有一份。必须保持的不变量：==频道必须先在配置容器中存在，且发布只允许 stream 订阅类型；数据格式必须通过频道规定的校验==；发布必须携带历史与幂等选项，让「是否保留历史」「是否幂等」由发布方显式决定。这防住「未知频道被任意写入」「map 频道误用 stream 发布」「请求体无上限打爆内存」三类故障。可迁移的工程实践：**把每个 API 方法实现为「解码 → 策略校验 → 领域调用 → 结果映射」四段式**，策略层无 I/O、易测。适用条件：同一操作有多种入口（HTTP/gRPC/队列）。代价：需要生成的编解码层与错误映射维护。更简单的替代方案：单入口时直接写 handler，但要保留请求体上限与统一错误类型。最小实现要保留的契约：入口限长、归一的错误分类（含可重试标志）、发布返回流位置。一个边界测试：请求体超过上限断言 413；对不存在的频道断言 `ErrorUnknownChannel` 且无副作用；对 map 类型频道调用 publish 断言 `ErrorBadRequest`。

### 消费者层：Consumer 与 Dispatcher

**用途与边界**：把外部消息系统（Kafka、PostgreSQL、NATS JetStream、Redis Stream、GCP Pub/Sub、AWS SQS、Azure Service Bus——`internal/consuming` 内各有实现）接入发布链路。`Consumer` 负责拉取、确认与排空，`Dispatcher` 负责把消息翻译成命令或发布并返回错误语义。消费者是唯一一类要求「必须在 Node 关闭前停止」的组件——因为确认消息的副作用不可撤销。

```mermaid
flowchart TD
    accTitle: 外部消息经 Dispatcher 进入发布链路
    Q[外部队列或数据库]:::entry --> C[Consumer 拉取消息]:::async
    C --> D[Dispatcher 分发]:::core
    D --> E[Executor 发布或广播]:::core
    E --> F[Node 与引擎]:::core
    C --> ACK([确认或保留重投]):::warn
```

两个接口的契约逐字核验如下（`internal/consuming/consuming.go`，注释已翻译）：

```go
// Consumer 从外部数据源消费消息。
type Consumer interface {
    // Run 持续消费，直到 ctx 被取消。
    Run(ctx context.Context) error
    // Close 排空消费者：在途消息在 ctx 内被处理并确认
    // （这个 ctx 是 Close 自己的，不是 Run 那个已取消的 ctx），
    // 然后关闭消费者持有的资源。Run 的 ctx 被取消后调用一次，
    // 即使 Run 从未启动也会被调用；可能被调用多次。
    Close(ctx context.Context) error
}

// Dispatcher 是消费者用来分发命令与发布消息的接口。
type Dispatcher interface {
    DispatchCommand(ctx context.Context, method string, data []byte) error
    DispatchPublication(ctx context.Context, channels []string, pub api.ConsumedPublication) error
}
```

`Close` 的注释就是整个消费者层的设计核心：**在途消息用 Close 自己的上下文完成确认，直到 Close 停止等待 Run**（配套实现见 `internal/consuming/drain.go` 的 `drain` 协调器）。这防止「关闭时把在途消息半途丢掉却已确认」以及「Run 与 Close 争抢同一上下文」两类竞态。

> **设计与实践**：消费者层的核心设计是「**拉取与分发解耦**」：Consumer 只懂传输语义（offset/ack/重试），Dispatcher 只懂业务语义（命令→API、Publication→publish/broadcast）。必须保持的不变量：在途消息的确认必须发生在成功处理之后、且使用独立于 Run 的上下文；关闭后不再接受新消息。这防住「消息处理到一半被取消却已确认」和「关闭期间假确认」。可迁移的工程实践：**为长驻消费者定义 `Run`+`Close` 双方法接口，并在 Close 里显式给出排空上下文**。适用条件：任何带确认语义的消息系统。代价：需要处理 Close 可重复调用、Run 未启动等边界。更简单的替代方案：无确认语义的消费者可去掉 Close，只留 Run。最小实现要保留的契约：`Run(ctx)` 在取消后返回；`Close(ctx)` 在 ctx 内确认所有在途消息；两者可并发调用。一个边界测试：Run 处理第 3 条消息时取消 ctx 并调用 Close，断言第 3 条消息被完整处理并确认、后续消息未被确认；再调一次 Close 断言不报错。

## 核心运行链路

### 链路一：双向连接鉴权与初始订阅

从浏览器 SDK 发起到连接就绪，跨传输层、Node 与业务回调三层。读图目标：看清「鉴权发生在 Node 装配客户端之后、连接建立之前」，且 token 与 connect 代理二选一。

```mermaid
sequenceDiagram
    accTitle: 双向连接如何完成鉴权并拿到初始订阅
    box 客户端
        participant C as 客户端
    end
    box Centrifugo 进程
        participant T as 传输 Handler
        participant N as centrifuge.Node
        participant H as client.Handler
    end
    participant B as 连接代理后端
    C->>T: WS 升级并发送 ConnectRequest
    T->>N: NewClient 建立客户端
    N->>H: OnClientConnecting 回调
    alt 带连接 token
        H->>H: VerifyConnectToken 校验过期与签名
    else 配置 connect 代理
        H->>B: 转发连接请求
        B-->>H: 返回身份与初始订阅
    end
    H-->>N: ConnectReply 凭据与订阅
    N-->>C: 连接就绪通知
```

调用与返回：`OnClientConnecting` 是同步回调，返回 `ConnectReply` 或错误；==过期 token 映射为 `ErrorTokenExpired`，无效 token 映射为 `DisconnectInvalidToken`，代理错误原样上返==。错误是否会形成协议回复还是直接断连，由 `centrifuge` 依赖的 Node/transport 决定（本文未核验 wire 层细节，材料未说明）。注意回调是**同步返回结果**的（Node 等到 `ConnectReply` 才继续）——连接内还没有任何订阅状态，因此这里拿到解析后的初始订阅只做「允许/拒绝」，不产生需要清理的资源。

### 链路二：订阅流代理从建立到退订

这条链路把「订阅权限判定」与「外部长期资源」接在一起。读图目标：注意 `OnSubscribe` 回调回传接受结果后，资源句柄才进入 client storage；退订与后端断流是两条不同的到达路径，但都收敛到「取消或提示重订阅」。

```mermaid
sequenceDiagram
    accTitle: 订阅流代理从建立到退订取消的时序
    box 客户端
        participant C as 客户端
    end
    box Centrifugo 进程
        participant N as centrifuge.Node
        participant H as client.Handler
        participant S as client storage
    end
    participant B as gRPC 流式后端
    C->>N: 订阅 channel
    N->>H: OnSubscribe 回调
    H->>B: 发起订阅流
    B-->>H: 首帧 SubscribeResponse
    H->>S: 存入 cancel 与 publisher
    H-->>N: 接受订阅
    N-->>C: 订阅确认
    B-->>H: 后续 publication 帧
    H-->>C: 推送到连接
    alt 客户端退订
        C->>N: Unsubscribe
        N->>H: OnUnsubscribe 回调
        H->>S: 取出并调用 cancel
        H->>B: 后端流结束
    else 后端断流
        B-->>H: 流关闭
        H->>N: 退订并标 insufficient state
        N-->>C: 收到退订
    end
```

关键边界有三处：**首帧收到前不接受订阅**（`SubscribeStream` 内 `Recv` 之后才回传 `SubscribeResponse`，超时或错误都走 `cancel`）；**接受订阅与存放句柄同帧完成**（`cancelFunc != nil` 才写 storage，避免「接受但没有可取消资源」）；**storage 的 key 由频道名派生**（`stream_cancel_`+channel），退订时按同 key 取值并做 `.(func())` 类型断言，断言失败即跳过（`internal/client/handler.go` 的 `OnSubscribe`/`OnUnsubscribe`，代码见「机制：订阅流代理的资源所有权」）。==同步等待与异步交接的分界在首帧：`Recv` 是同步等待（带定时器取消），`readStream` goroutine 是异步交接，之后的推送不再阻塞订阅回调==。

### 链路三：HTTP API 发布请求

评论链路里后端保存评论后调用发布接口。读图目标：注意「请求先解码、再按频道选项校验」，业务错误与传输错误的返回方式取决于错误模式配置。

```mermaid
sequenceDiagram
    accTitle: 后端发布请求的处理时序与错误分支
    participant A as 应用后端
    participant H as HTTP API 层
    participant E as api.Executor
    participant C as 配置容器
    participant N as centrifuge.Node
    participant B as 引擎
    A->>H: 发送发布请求
    H->>H: 限长读取并解码请求
    H->>E: 调用 Publish
    E->>C: ChannelOptions 查询频道
    alt 频道不存在或类型非法
        E-->>H: 返回 UnknownChannel 或 BadRequest
        H-->>A: HTTP 错误或内嵌错误
    else 校验通过
        E->>N: Publish 携带历史与幂等选项
        N->>B: 写入并扇出
        B-->>N: 返回 offset 与 epoch
        N-->>E: 发布结果
        E-->>H: PublishResult
        H-->>A: 返回 JSON 结果
    end
```

同步与异步分界：==`Executor.Publish` 同步等待 `node.Publish` 返回才响应后端==；真正跨节点的异步发生在引擎内部（Redis PUB/SUB 或 outbox 轮询），后端拿到 `offset`/`epoch` 只说明发布进入引擎，不保证每个订阅者都已收到。HTTP 层面的两个明确边界：`readRequestBody` 用 `http.MaxBytesReader` 限制请求体，默认 32 MiB（`DefaultMaxRequestBodySize`），超限返回 **413**；解码失败返回 **400**（`internal/api/handler.go`）。业务错误在 `handler_gen.go` 的 `handlePublish` 里取决于 `useTransportErrorMode(r)`：开则按 `MapErrorToHTTPCode` 写非 200 状态，否则放在 200 响应的 JSON 体内。

### 链路四：消费者投递与两种失败分支

异步消费者（Kafka、PostgreSQL、NATS JetStream、Redis Stream、GCP Pub/Sub、AWS SQS、Azure Service Bus，均见 `internal/consuming`）把外部消息交给同一套 API 执行器。读图目标：注意「哪种错误触发重试」由错误是否 `Temporary` 决定，且 Node 关闭中的消息一律不确认。

```mermaid
sequenceDiagram
    accTitle: 消费者投递消息的成功与失败分支
    participant Q as 消息队列
    participant C as Consumer
    participant D as Dispatcher
    participant E as Executor
    participant N as centrifuge.Node
    Q-->>C: 投递消息
    C->>C: 解析并选择分发方法
    C->>D: 分发发布命令
    alt Node 已开始关闭
        D-->>C: 返回 ErrShutdown
        C-->>Q: 不确认以便重投
    else 正常发布
        D->>E: Publish 或 Broadcast
        E->>N: 写入引擎
        alt 存在临时错误
            D-->>C: 返回可重试错误
            C-->>Q: 不确认触发重试
        else 成功或永久错误
            D-->>C: 返回 nil
            C-->>Q: 确认消息
        end
    end
```

关键语义（源码注释，`internal/api/consuming.go`）：**永久错误不重试**——`Dispatcher` 对非 `Temporary` 错误记录日志并返回 `nil`（消费者照常确认）；**临时错误触发整条消息重试**；**Node 关闭中返回 `ErrShutdown`**，==宁可不确认让消息重投，也不在 Node 已无法投递时假确认==。官方设计文档也明确：消费端的确认与重试语义由各自消息系统决定，Centrifugo 不统一保证 exactly-once。

（消费者接口与关闭时序见「机制：消费者关闭时序与不确认投递」。）

## 关键机制与设计取舍

以下四项机制分别解释引擎可替换性、订阅流资源所有权、消费者关闭防护与广播重试幂等——每项先给读图目标与图，再落到核心源码与取舍。

### 机制：组合式引擎与能力差异

读图目标：分清「接口相等」与「能力相等」——四个实现都满足 `Broker` 接口，但历史、恢复与多节点语义各不相同。

```mermaid
classDiagram
    accTitle: Broker 接口与实现的能力并不等价
    class Broker {
        <<interface>>
    }
    class MemoryBroker
    class RedisBroker
    class NatsBroker
    class PostgresBroker
    class PresenceManager {
        <<interface>>
    }
    Broker <|.. MemoryBroker
    Broker <|.. RedisBroker
    Broker <|.. NatsBroker
    Broker <|.. PostgresBroker
```

（`Broker`/`PresenceManager` 接口的方法签名来自独立 `centrifuge` module，本文未核验其完整方法列表，属材料未说明；本仓库只负责通过 `SetBroker` 等方法把实现注入 Node。）

官方引擎文档对能力差异给出两处直接陈述（`centrifugal.dev/docs/server/engines`，均已核验）：NATS 集成「只支持不可靠的 at-most-once PUB/SUB，因此 history 与消息恢复特性不可用，且不集成 JetStream」；Redis broker 是「独立的 PUB/SUB 与 Stream 机制——未配置 HistoryTTL/HistorySize 时走纯 PUB/SUB（fire-and-forget，无 offset 追踪）」。==能力差异是配置层的硬约束而非弱提示==：如果代码假设所有 Broker 都返回 offset，NATS 配置下就会得到空位置；如果假设重启不丢历史，切到内存引擎就会丢；如果假设历史必然可恢复，切到 NATS 就会静默丢历史。

```json
{
  "engine": { "type": "redis", "redis": { "address": "redis://127.0.0.1:6379" } },
  "broker": { "enabled": true, "type": "nats", "nats": { "url": "nats://localhost:4222" } },
  "presence_manager": { "enabled": true, "redis": { "address": "redis://127.0.0.1:6379" } }
}
```

（该配置综合自引擎文档「分离 broker 与 presence manager」章节：允许 NATS 做 PUB/SUB、Redis 做 presence，或把 Broker 与 presence 拆到两个 Redis 实例。）这类「接口一致、能力分层」的设计还延伸到细节：Redis 引擎有 `pub_sub_queue_max_size`（默认 64 MB，超限丢消息并计入指标——文档明确「PUB/SUB 投递是 at-most-once」）与 `detect_lost_writes`（Redis 重启或故障转移后可能丢失最新写入但保留 epoch，开启后频道会开新 epoch，让订阅者走「未恢复」信号重新同步，而不是静默跳过重复 offset）。

设计取舍的因果链：用统一接口换得「换存储不动核心逻辑」，代价是接口无法表达能力谱系，必须在文档与配置层显式声明；再进一步，Centrifugo 用「epoch + offset」的流位置概念把「恢复」从具体实现中抽象出来——==有历史则位置可恢复，无历史则位置为空，客户端凭 recovered 信号决定是否回源==。复现思路：自建简版时定义 `Publish(ch, data, opts) (Position, error)`，让无历史实现返回空 Position 并让调用方显式处理「不可恢复」，而不是假装失败或假装成功。

### 机制：订阅流代理的资源所有权

读图目标：一个订阅流的资源从「申请」到「回收」跨了三个状态，取消函数只能在订阅存续期间被消费。

```mermaid
stateDiagram-v2
    accTitle: 订阅流从建立到回收的状态边界
    [*] --> 未订阅
    未订阅 --> 建立中: 客户端订阅
    建立中 --> 已订阅: 首帧接受
    建立中 --> 未订阅: 超时或拒绝
    已订阅 --> 已订阅: 后端持续推送
    已订阅 --> 已取消: 退订或断开
    已取消 --> 未订阅: 清理存储句柄
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
|---|---|---|---|
| 未订阅 | 订阅命令未到 | 无外部流，存储无句柄 | 发起订阅 |
| 建立中 | 收到订阅命令 | 首帧定时器在跑，外部流已建 | 等待首帧 |
| 已订阅 | 首帧携带 `SubscribeResponse` | 读流 goroutine 常驻，句柄在 client storage | 推送或客户端双向数据 |
| 已取消 | unsubscribe、客户端断开、后端断流 | `cancel` 已调用，句柄清除 | 重新订阅或清理完成 |

实现核心是上一节 `internal/proxy/subscribe_stream_handler.go` 的 `SubscribeStream`：首帧握手（`SubscribeResponse`）是**流是否生效的唯一裁判**；`time.AfterFunc` 超时取消解决了「后端永不应答」的悬挂；`timer.Stop()` 的返回值区分「恰好成功」与「定时器已触发」两种竞态结果；成功后 `readStream` goroutine 接管数据。官方文档补全了失败语义：==Centrifugo 与后端之间的流断开时，客户端会以 `insufficient state` 原因被退订，SDK 自动重新订阅==——即「后端消失」最终由客户端重试兜底，而不是在服务端拉起新流。

从「代理返回 cancel/publisher」到「订阅生命周期回收」的存取契约在 `internal/client/handler.go` 内实现（注释已翻译）：

```go
// Setup 注册的 client 订阅回调中，订阅流代理分支：
r, publishFunc, cancelFunc, err := subscribeStreamHandlerFunc(c, chOpts.SubscribeStreamBidirectional, e, chOpts, getPerCallData(c))
if cancelFunc != nil {
    // 双向与单向流都存取消函数，OnUnsubscribe 才能在客户端退订时立刻关闭流；
    // 发布函数只对双向流有意义。
    storage, release := c.AcquireStorage()
    storage["stream_cancel_"+e.Channel] = cancelFunc
    if chOpts.SubscribeStreamBidirectional {
        storage["stream_publisher_"+e.Channel] = publishFunc
    }
    release(storage)
}
```

```go
// Setup 注册的 client 退订回调：
client.OnUnsubscribe(func(e centrifuge.UnsubscribeEvent) {
    if len(h.proxyMap.SubscribeStreamProxies) > 0 {
        storage, release := client.AcquireStorage()
        streamCancelKey := "stream_cancel_" + e.Channel
        cancelFunc, ok := storage[streamCancelKey].(func())
        if ok {
            cancelFunc()
            delete(storage, streamCancelKey)
            delete(storage, "stream_publisher_"+e.Channel)
        }
        release(storage)
    }
})
```

这里的存储是**带锁的客户端关联 map**：`client.AcquireStorage()` 返回 `(map[string]any, func(map[string]any))`，写读都走「取-改-释放」模式（`internal/client/client.go` 的 `Client` 接口）。==存储键由频道名派生的字符串拼成，取回时必须做类型断言==：`storage[...].(func())` 失败即说明句柄不在此连接上，直接跳过清理。这把「一个连接多个订阅流」的复用、退订清理和类型安全都压进了两个 key 上，代价是键格式（`stream_cancel_`）成了隐式约定，配错前缀就会静默泄漏。

这条链路的取舍是：**把长期资源句柄与用户可见事件绑定**，而不是与后台任务绑定——因为只有订阅事件有明确的开始与结束，后台任务没有。==若在代理层直接持有流（不交给存储），unsubscribe 回调就无法取到它，泄漏将无解==。复现思路：简化版可以不用 gRPC，用任意「可取消的 reader + 幂等 cancel」实现同样的所有权模型；契约必须保留三样：首帧握手、幂等取消、按订阅事件注册/注销的钩子（用「连接级 map + 频道名派生 key」即可，不必引入专门类型）。

### 机制：消费者关闭时序与不确认投递

读图目标：为什么消费者必须先于 Node 停止，以及「Node 已开始关闭」这一瞬间如何影响消费者对消息的确认。

```mermaid
sequenceDiagram
    accTitle: 消费者先停 Node 后停与拒绝确认的时序
    participant APP as App 生命周期
    participant C as Consumer
    participant D as Dispatcher
    participant N as Node
    participant Q as 消息队列
    APP->>C: 取消 Run 上下文
    APP->>C: Close 排空在途消息
    C->>D: 在途消息继续分发
    D-->>C: 返回处理结果
    C-->>Q: 成功确认 失败保留重投
    APP->>N: 排空后关闭 Node
    N-->>D: NotifyShutdown 触发
    Q-->>C: 关闭后仍到达的消息
    C->>D: 分发该消息
    D-->>C: 返回 ErrShutdown
    C-->>Q: 不确认留待重投
```

停机顺序在 `internal/app/lifecycle.go` 的 `Shutdown` 注释里是明文约定，消费者排空被单独编号（节选，注释已翻译）：

```go
// 3. 消费者排空。它们在 Node 之前停止，避免在本节点失去投递能力之后
// 还有消息被确认。
a.ingestCancel()
if err := a.closeConsumers(s); err != nil {
    errs = append(errs, err)
}
if a.ingestDone != nil {
    s.waitChan("consumers", a.ingestDone, nil)
}
```

拒绝确认的守卫在 `internal/api/consuming.go`（节选，注释已翻译）：

```go
// ErrShutdown 会在 Node 开始关闭之后收到的消息上返回给消费者。
// 这类消息绝不能被确认：本节点已无法投递，且取决于 broker，
// 发布可能仍返回成功（内存 broker 从不失败，没有这个检查的话
// 消息会被确认却无处投递）。返回错误让消费者保持未确认，
// 从而重投给其他节点或重启后再投。
//
// 它包装 context.Canceled：消费者把取消当作停止信号，会立即放弃，
// 而不是带退避地重试到关机超时。
var ErrShutdown = fmt.Errorf("node is shutting down: %w", context.Canceled)

// shuttingDown 在 Node 关闭开始后返回 true。
func (d *Dispatcher) shuttingDown() bool {
    select {
    case <-d.handler.node.NotifyShutdown():
        return true
    default:
        return false
    }
}
```

::warning[Node 关闭开始后到达的消息不得确认]

消费者自身的状态边界与触发条件（接口注释另说明：Close 在 Run 从未启动时也会被调用，且可能被多次调用）：

```mermaid
stateDiagram-v2
    accTitle: 消费者运行与关闭的状态边界
    [*] --> 运行中
    运行中 --> 排空中: Run 上下文取消
    排空中 --> 已停止: 在途消息完毕
    已停止 --> 已停止: 再次 Close 幂等
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
|---|---|---|---|
| 运行中 | `Run(ctx)` 消费中 | 拉取、分发、成功后确认 | 取消 Run 上下文 |
| 排空中 | Run 上下文已取消，`Close(ctx)` 被调用 | 在途消息用 Close 自己的 ctx 处理并确认；不接新消息；可能被重复调用 | 等待 Close 返回 |
| 已停止 | 排空完成 | 消费者持有的资源关闭；再次 Close 应幂等 | 结束进程 |

三个细节决定这条链路的正确性：**顺序**上，消费者先停、Node 后停（`lifecycle.go` 注释直接给出理由）；**确认语义**上，关闭中返回的错误是 `ErrShutdown`（包装 `context.Canceled`），消费者会把它当停止信号而不是带退避重试，从而不会卡到关机超时；**兜底**上，`shuttingDown()` 直接读 `node.NotifyShutdown()`，不靠调用方传标志。==若省掉这道守卫，内存 broker 下发布永远成功，消息会被确认却送不到任何客户端==。复现思路：简化版只需在分发入口先查「节点是否已关闭」通道，关闭中直接返回不可重试错误；关闭顺序上先停消费者并等待排空，再关闭广播核心。

### 机制：多频道广播的临时错误与幂等

读图目标：一次广播涉及多个频道时，任何一个频道的临时错误都会放大成「整条消息重试」，从而可能重复投递已成功的频道。

```mermaid
sequenceDiagram
    accTitle: 单个频道临时错误为何导致整条消息重试
    participant C as Consumer
    participant D as Dispatcher
    participant E as Executor
    participant B as 引擎
    C->>D: 分发多频道广播
    D->>E: 频道一发布
    E->>B: 写入
    B-->>E: 成功
    D->>E: 频道二发布
    E->>B: 写入
    B-->>E: 临时错误
    E-->>D: 响应带临时错误
    D-->>C: 返回临时错误
    C-->>C: 不确认整条消息
    Note over C,B: 频道一可能被重复投递 发布方应带幂等键
```

源码里的判定只有一处（`internal/api/consuming.go` 的广播结果检查，注释已翻译）：

```go
for _, response := range resp.Result.Responses {
    if response.Error != nil && response.Error.Temporary {
        // 任一频道响应中的任何临时错误都会导致消费者重试整条消息。
        // 为避免重复，发布方可以使用幂等键。
        return response.Error
    }
}
```

错误是否「临时」由 `apiproto.Error.Temporary` 布尔字段区分：`ErrorInternal`、`ErrorTooManyRequests` 为临时；`ErrorUnknownChannel`、`ErrorBadRequest`、`ErrorNotAvailable`、`ErrorUnrecoverablePosition`、`ErrorConflict` 为永久（`internal/apiproto/errors.go`）。永久错误在 `Dispatcher` 里记录日志后返回 `nil`（不重试），临时错误原样返回给消费者触发重试。==重试粒度是「整条消费消息」，不是「失败的那个频道」==——所以对多频道广播场景，幂等键不是可选项，而是避免重复的必要契约。

幂等键的传递路径可在发布代码里直接看到：Executor 调用 `node.Publish` 时传 `centrifuge.WithIdempotencyKey(cmd.GetIdempotencyKey())`，也就是说 API 请求里的 `idempotency_key` 字段一路传到 Node/Broker 层由引擎去重（引擎具体去重实现属于 `centrifuge` 模块，材料未说明）。复现思路：简化版只保留最小幂等表（键 → 首次发布结果 + 过期时间），在分发入口先查幂等键再执行多频道写入，并用「同一幂等键的广播重放」验证第二次不再产生新消息。官方设计文档也建议：即使没有消费者，客户端也应使用幂等标识，避免「AJAX 回显 + 频道推送」重复渲染。

## 实践建议与设计启示

### 最小接入：一条命令到客户端收到消息

仓库目录到运行组件的映射（按职责归纳简表，非依赖图）：

```text
main.go, internal/cli          进程入口与参数解析
internal/app                  装配、listener、生命周期、代理装配
internal/config               配置模型、校验与 Container 频道选项
internal/client               连接策略、token 验证、事件处理
internal/api                  发布 API、消费者分发（api.go、consuming.go）
internal/proxy, proxyproto    后端 HTTP/gRPC 代理与协议
internal/consuming            外部队列消费者与排空（Kafka/PG/NATS/Redis 等）
internal/controllers          多节点控制器
internal/natsbroker           NATS Broker
internal/pgstreambroker       PostgreSQL stream Broker
internal/pgmapbroker          PostgreSQL map Broker
internal/redisshard           Redis 分片辅助
internal/pubsub               PUB/SUB 辅助
internal/websocket            双向 WebSocket 传输
internal/uniws, unisse, unihttpstream, unigrpc   单向传输
internal/wt                   WebTransport
internal/jwtverify            JWT 校验
```

最小可运行（README 快速开始，已核验镜像命令；`insecure` 仅限本机试用）：

```bash
docker run -it --rm -p 8000:8000 centrifugo/centrifugo:latest centrifugo \
  --client.insecure --admin.enabled --admin.insecure
# 打开 http://localhost:8000 管理台：可看在线连接并向频道发布消息
```

生产形态需要把 `--client.insecure` 换成 JWT 鉴权与配置容器，配置示例（字段来自官方鉴权文档与引擎文档，均已核验）：

```json
{
  "client": {
    "token": { "hmac_secret_key": "replace-me" }
  },
  "engine": { "type": "redis", "redis": { "address": "redis://127.0.0.1:6379" } }
}
```

后端签发连接 token（官方文档示例，PyJWT；HMAC 密钥只存在于后端与 Centrifugo 配置）：

```python
import jwt, os, time

claims = {
    "sub": "42",                 # 用户 ID，必须是字符串
    "exp": int(time.time()) + 86400,  # 过期即触发刷新机制
}
secret = os.environ["CENTRIFUGO_TOKEN_HMAC_SECRET_KEY"]
token = jwt.encode(claims, secret, algorithm="HS256")
```

==JWT 只签名不加密：`meta` 等声明对持有 token 的用户可见==，不能放用户不可见的数据（官方文档明确此类数据应走 connect proxy 的 `meta` 结果）。

接入步骤（读图目标：后端发布、前端订阅两条线并行，Centrifugo 只做搬运）：

```mermaid
flowchart TD
    accTitle: 最小接入的几件事与依赖顺序
    S1[启动 Centrifugo]:::entry --> S2[配置鉴权与来源]:::core
    S2 --> S3[客户端连接并订阅]:::core
    S4[后端事件入库]:::entry --> S5[调用发布 API]:::core
    S5 --> S6[客户端收到推送]:::ok
    S3 --> S6
```

**部署边界**：多节点时每台机器一个 Centrifugo 进程，前面挂负载均衡；跨节点消息与历史全部经由共享存储（Redis/PostgreSQL/NATS），节点间无直连。

```mermaid
flowchart TD
    accTitle: 多节点部署的运行边界与依赖
    subgraph Edge[边缘]
        CLI[移动端与浏览器]:::entry
        LB[负载均衡]:::core
    end
    subgraph Nodes[Centrifugo 集群]
        N1[节点一]:::core
        N2[节点二]:::core
    end
    subgraph Backend[后端域]
        API[应用后端]:::external
        REDIS[(Redis 或 PostgreSQL)]:::store
    end
    CLI --> LB
    LB --> N1
    LB --> N2
    API --> N1
    N1 --> REDIS
    N2 --> REDIS
```

==部署不变式：任何客户端可以连任意节点，任何节点都能发布到所有在线订阅者==；API 调用落在哪个节点都等价（跨节点经 Broker 扇出）。

### 引擎选型：按约束选择而非按名气

官方默认 `memory`——单节点、零网络往返、重启丢历史；要横向扩展就切换 Redis；要「发布与业务写同一事务」就上 PostgreSQL stream broker（PG16+、实验性）；只要跨节点 PUB/SUB、不要历史，NATS 最轻。

```mermaid
flowchart TD
    accTitle: 按约束选择引擎后端
    A([选择引擎]):::entry --> B{需要多节点}:::core
    B -->|否| M[内存引擎]:::ok
    B -->|是| C{需要事务发布}:::core
    C -->|是| P[PostgreSQL Broker]:::ok
    C -->|否| D{需要历史恢复}:::core
    D -->|是| R[Redis 引擎]:::ok
    D -->|否| N[NATS Broker]:::ok
```

读图目标：这是一棵按约束递减的决策树，每条结论对应引擎文档中的能力声明。==特别提醒：选了 NATS 就同时放弃历史与恢复，客户端重连后必须自行回源补齐==；选了 PostgreSQL broker 则要接受「投递靠 outbox 轮询、清理按天分区（`partition_retention_days`）」等与 Redis 不同的运维语义。

**传输选型**相对简单：需要动态订阅、断线恢复、RPC → 双向传输（官方 SDK）；频道在连接时确定、想用原生 `EventSource`/`WebSocket` → 单向传输（无恢复、无 RPC）。可对照官方 transports 总览表选择，无需另画决策图。

### 排障路径：症状 → 检查项

```mermaid
flowchart TD
    accTitle: 常见症状对应的下一步检查
    A([报障入口]):::entry --> B{连不上}:::warn
    B -->|是| C[核对监听地址与防火墙]:::warn
    B -->|否| D{订阅无消息}:::warn
    D -->|是| E[核对频道选项与发布方向]:::warn
    D -->|否| F{消息丢失}:::danger
    F -->|是| G[查队列溢出与恢复信号]:::danger
    F -->|否| H[查订阅流退订原因]:::warn
```

各检查项的可观察症状与下一步（综合官方文档语义与源码事实）：

| 症状 | 可观察信号 | 下一步检查 |
|---|---|---|
| 连不上 | 浏览器控制台连接错误、API 返回鉴权错误 | 监听地址与端口、来源/CORS 校验配置、API key/insecure 配置 |
| 订阅无消息 | 连接成功、订阅成功但没有推送 | 发布是否真的调用成功（API 返回 offset/epoch）、频道命名空间选项、proxy/流式代理配置 |
| 消息丢失 | 客户端未收到但发布已返回 | at-most-once 模型下可接受；`recovered=false` 时客户端回源；Redis 队列溢出指标；`detect_lost_writes` 是否开启 |
| 订阅流被退订 | 客户端收到 `insufficient state` | 后端 gRPC 流是否断开；SDK 会自动重订阅，若反复退订则检查后端流健康 |

### 迁移对照表：最值得复用的设计

下表把每条可复用设计落成「原则 → 调整 → 验证」三件事，每行都能直接改写成带预期结果的边界测试：

| 原项目约束 | 可保留的原则 | 换到新场景要调整 | 验证方法 |
|---|---|---|---|
| 多后端可替换（内存/Redis/PG/NATS） | Node 依赖接口，装配层选实现；能力差异写进文档与启动校验 | 单后端项目可退化为具体接口；多后端时按能力矩阵逐个实现 | 用「无历史实现」跑发布+历史，断言返回空位置且不报错 |
| 客户端事件回调必须恰好一次 | 回调结果回传给连接层；并发信号量满时立即回「连接已关闭」错误 | 单连接单事件流可去掉信号量；并发订阅场景必须保留 | 并发 N 个订阅 + 取消上下文，断言每个订阅恰好收到一次回执 |
| 长连接资源随订阅生命周期 | cancel/publisher 存入连接级存储，unsubscribe 回收 | 存储换成自己的会话表时保留幂等取消契约 | 订阅→退订→再对旧句柄调用 cancel，断言无二次关闭副作用 |
| 停机顺序敏感（消费者先停） | 关闭期间拒绝确认，让消息可重投；先排空消费者再关 Node | 无外部队列的简版可去掉消费者层；有队列时必须保留「拒绝确认」分支 | 停机窗口内投递一条消息，断言消费者返回错误且消息未被消费 |
| at-most-once + 恢复信号 | 发布返回位置，客户端凭 `recovered` 决定回源 | 改成 exactly-once 需要引入幂等键与去重存储 | 断线重连后检查 `recovered=false` 路径是否触发回源 |

## 参考来源

### 相关高星 GitHub 仓库

- [centrifugal/centrifuge](https://github.com/centrifugal/centrifuge)：Centrifugo 的 Go 核心库（1510★，MIT），`centrifuge.Node`、`Broker` 接口与客户端状态机的真实实现所在——理解本文提到的「外部依赖边界」与接口语义请读它。
- [centrifugal/protocol](https://github.com/centrifugal/protocol)：Centrifuge 客户端-服务器协议定义（Protobuf schema），想照抄协议字段命名与编码格式时用它。
- [nats-io/nats-server](https://github.com/nats-io/nats-server)：高性能 NATS 消息服务器（21.4k★，Apache-2.0）——理解「NATS 作 broker 时为何只有 at-most-once 且无历史」的对照实现。

### 相关深度文章与官方资料

- [Centrifugo 设计概述（getting-started/design）](https://centrifugal.dev/docs/getting-started/design)：官方对惯用架构（后端发布、恢复与优雅降级、消息顺序保证）的完整说明，本文背景与运行链路叙述的依据。
- [实时传输总览（transports/overview）](https://centrifugal.dev/docs/transports/overview)：双向与单向传输的分组、各自能力、ping/pong 默认值（25s/8s）与配置注意。
- [引擎与可扩展性（server/engines）](https://centrifugal.dev/docs/server/engines)：Engine=Broker+PresenceManager 的定义、memory/redis/nats/postgres 能力矩阵与独立 broker/presence 配置，本文「机制：组合式引擎」的权威出处。
- [代理订阅流（server/proxy_streams）](https://centrifugal.dev/docs/server/proxy_streams)：订阅流代理的协议契约（首帧必须是 SubscribeResponse、定向推送、unsubscribe 即关流、客户端收到 `insufficient state` 后重订阅），与 `internal/proxy` 源码互证。
- [客户端协议规格（transports/client_api）](https://centrifugal.dev/docs/transports/client_api)：客户端协议入口，README 与传输总览均有指向，SDK 连接与订阅命令的字段定义可据此对照。
- [客户端 JWT 鉴权（server/authentication）](https://centrifugal.dev/docs/server/authentication)：连接 token 的 claims（`sub`/`exp`/`channels`/`subs`/`meta`）、`client.token.hmac_secret_key` 配置与刷新机制，本文最小接入示例与 token 校验分支的依据。
