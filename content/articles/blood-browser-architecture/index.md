---
slug: blood-browser-architecture
title: Blood Browser 源码导读：零权限页面、进程隔离与惰性渲染
summary: 从一次 /v1/markdown 请求出发，拆解 Blood Browser 如何用零权限引擎、页面进程池、Arena 文档与按需渲染管线，在单文件内实现可抓取、可自动化的无头浏览器。
topics:
- open-source
- computer-use
tags:
- runtime
- sandbox
- protocol
- headless-browser
language: zh
status: published
access: free
published_at: 2026-12-26T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/context-dot-dev/blood-browser
  references: []
  generated_at: 2026-12-26T08:19:52.087Z
---

# Blood Browser 源码导读：零权限页面、进程隔离与惰性渲染

## 核心结论

- **页面不持有宿主权限**：`pkg/engine` 的能力列表为空，页面所有网络与文件动作都通过 `net.Handle` 发命令给 I/O 线程，由 `pkg/netio` 统一执行策略。
- **页面进程隔离，服务池化**：服务进程只调度，页面进程执行不可信页面；trap、死循环或内存超限只结束一个 Worker，不会带走服务。
- **Arena 与索引代替指针**：DOM、样式、布局和 JS 对象用扁平数组与 `u32` 索引相连，节点移动与释放更便宜，坏索引是可捕获的陷阱。
- **按需、按版本重算**：样式与布局各自记录文档版本，读取时才计算；日志不完整或无法证明增量时回退全量，避免读到过期结果。
- **输出决定管线**：`Markdown`、`Text` 等文本输出不触发布局和绘制；无脚本、无交互时还启用 reader 样式裁剪 CSS，只有截图、PDF 或几何探测才加载图片、字体并绘制。
- **协议兼容放在适配层**：CDP、WebDriver 与 MCP 共享同一控制面与目标模型，渲染引擎不感知外部协议。

## 背景

Blood Browser 是 Context.dev 用 Blood 从零编写的无头浏览器，项目自述为“一个约 26 MB 的单文件”，内部包含 HTML、CSS、布局、绘制、JavaScript、提取器以及 CDP、WebDriver、MCP 等接口，不依赖 Chromium。

它面向抓取与自动化：页面 JavaScript 需要运行，但不需要完整浏览器的媒体栈；服务要并发处理多个不可信页面，同时把内存压到远低于完整浏览器的水平。README 给出的公开基准是 933 页抓取占用 29 MB 内存，并提供了可复跑的脚本。

Blood 的 `needs` 与包级能力声明让编译器检查函数可以调用哪些宿主服务。这个语言特性不是背景装饰，而是后文“**零权限引擎**”能够成立的前提：`pkg/net` 只定义消息与句柄，`pkg/netio` 才声明网络、文件、时钟等能力。

## 深入分析

下面按“系统全景 → 组件拆解 → 运行链路 → 关键机制”展开。所有路径与符号均来自仓库当前源码；涉及设计判断处会与源码事实分开标注。

## 系统全景

### 典型用例与约束

假设一个抓取服务收到请求：对 `https://example.com` 执行 `POST /v1/markdown`，要求页面脚本运行完成后返回正文，并设置 15 秒超时。调用方只关心 Markdown，不希望为一张图片付出解码与绘制成本。

这个用例同时施加了三条约束：页面来自公网、不可信，不能让它读取宿主文件或访问内网；页面可能死循环、崩溃或吃光内存，不能拖垮服务；输出只是文本，不需要像素，渲染管线应当可以裁剪。

### 分层组件图

读图目标：先看清请求从哪个入口进入、在哪个进程执行、权限和故障边界落在哪里。

```mermaid
flowchart TD
  accTitle: 请求在服务页面与 I/O 线程之间的边界
  subgraph Clients[调用方]
    C([CLI 与 HTTP 入口]):::entry
  end
  subgraph Service[服务进程]
    API[HTTP 与协议适配]:::core
    STORE[(会话与 Cookie)]:::store
    POOL[Worker 进程池]:::core
  end
  subgraph Page[页面进程]
    RUNTIME[Page 运行时]:::core
    ENGINE[渲染与提取管线]:::core
    NETIO[网络 I/O 线程]:::async
  end
  WEB[外部网站]:::external
  C --> API
  API --> STORE
  API --> POOL
  POOL --> RUNTIME
  RUNTIME --> ENGINE
  RUNTIME -->|命令| NETIO
  NETIO -->|HTTPS| WEB
```

图中 `C` 进入服务进程的 `API`，由 `API` 读写 `STORE` 并把编码后的 `Job` 交给 `POOL`；`POOL` 通过管道把作业送进页面进程的 `RUNTIME`。`RUNTIME` 驱动 `ENGINE`，并通过 `net.Cmd` 与同进程的 `NETIO` 线程通信，只有 `NETIO` 接触外部网站。

### 组件职责映射

| 所属子系统 | 组件 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置或符号 |
| --- | --- | --- | --- | --- | --- |
| 服务与进程调度 | `app.serve` 的 `route` 与 `dispatch` | CLI、HTTP、CDP/MCP 客户端 | HTTP 请求 → 响应；`Job` 入队 | `Server` 的客户端槽、队列、会话 | `pkg/app/serve.blood` |
| 服务与进程调度 | `app.Pool` | 服务前端 | 编码 `Job` 帧 → `Output` 帧；超时或内存超限终止 | `Pool`、`Worker` 状态与 `ticket` | `pkg/app/pool.blood` |
| 服务与进程调度 | `worker_main`、`render_worker`、`render_pooled` | Worker 池 | `Job` → `Output`；页面运行状态 | 进程内 `web.Page`、`Host`、字体缓存 | `pkg/app/worker.blood`、`pkg/app/render.blood` |
| 页面运行时与渲染管线 | `web.Page`、`web.Host` | 页面进程 | URL 或脚本 → DOM、样式、布局、位图 | `Host`、`View` 与文档 Arena | `pkg/engine/web/page.blood`、`pkg/engine/web/host.blood` |
| 页面运行时与渲染管线 | `html.Parser`、`css.Engine`、`layout.run`、`paint.render`、`extract.markdown` | 页面运行时 | 字节或文档 → DOM、位图、Markdown | `dom.Document`、`css.Styles`、`layout.Tree` | `pkg/html/parser.blood`、`pkg/css/walk.blood`、`pkg/layout/run.blood`、`pkg/paint/render.blood`、`pkg/extract/markdown.blood` |
| 页面运行时与渲染管线 | `net.Handle`、`netio.run`、`netio.with_io_prepared` | 页面运行时 | `net.Cmd` → `net.Event` | socket、TLS、Cookie、HTTP 缓存、字体文件 | `pkg/net/protocol.blood`、`pkg/netio/io.blood` |
| 服务与进程调度 | `cdp_front`、`cdp_pool`、`mcp`、`webdriver` | Playwright、Puppeteer、Selenium、MCP 客户端 | 外部协议消息 → 目标操作与事件 | 目标表、上下文 Cookie 与 `localStorage`、空闲 Worker 表 | `pkg/app/cdp_front.blood`、`pkg/app/cdp_pool.blood`、`pkg/app/mcp.blood`、`pkg/app/webdriver.blood` |

==权限、故障域与生命周期共同决定了边界==：服务只做调度，页面进程执行不可信页面，I/O 线程独占宿主权限。三者边界与故障传播方向一致。

把 I/O 线程合进服务，页面代码就会与 socket 处于同一权限域；把页面合进服务，一次 trap 或内存爆炸会终止所有租户。合并边界省下的是 IPC 和进程管理，付出的却是隔离性。

### 设计与实践：系统全景

| 项目 | 内容 |
| --- | --- |
| 分工与共同保证 | 服务前端负责准入与响应，Worker 池负责生命周期，页面进程负责执行，I/O 线程负责特权访问；共同保证每个请求有截止时间、唯一票据和可归责的失败。 |
| 设计理念 | 控制面与执行面分离：控制面只做可失败的调度，执行面只做可被杀的工作。 |
| 可迁移实践 | 用单线程事件循环管理进程池，所有阻塞操作都带 deadline；适用于多租户渲染或不可信代码执行服务。代价是需要自己实现帧协议与进程回收；更简单的替代是每请求一个容器；最小实现要保留“帧协议、生命周期状态机、资源上限”三个契约。 |
| 验证用例 | 同时提交 4 个页面请求，其中 1 个脚本死循环；预期其余 3 个完成，死循环请求返回 504，池中 Worker 数量回到配置值。 |

::principle[控制面只做可失败的调度，执行面只做可被杀的工作]

## 核心组件逐一拆解

### 子系统一：服务与进程调度

这一层只做三件事：接请求、把 `Job` 交给页面进程、在超时或崩溃时给出确定的失败。页面 DOM 与 JS 堆不在这里。

#### HTTP 服务前端：单轮询器上的准入与排队

服务前端把 HTTP 请求解析成 `Job`，校验字段与策略，排队并在有空闲 Worker 时下发，同时把 `Output` 写回客户端。`route` 检查方法、路径、Content-Type 与队列容量，然后把 `Job` 编码入队。

读图目标：看清服务前端如何校验、排队并把 `Job` 交给 Worker。

```mermaid
flowchart TD
  accTitle: HTTP 请求如何被校验排队并执行
  A([HTTP 请求]):::entry --> B{校验通过}:::core
  B -->|否| X[立即拒绝]:::danger
  B -->|是| C[(请求队列)]:::store
  C --> D[[Worker 执行]]:::async
  D --> E{结果成功}:::warn
  E -->|是| F([写回响应]):::ok
  E -->|否| G[按失败码返回]:::danger
```

请求体上限在读取阶段检查；`dispatch` 只在存在空闲 Worker 时出队。==排队与执行共享同一个绝对截止时间==，因此排队过期会直接返回 504。

状态归属集中在 `Server` 的客户端槽：`phase` 从 `Reading` 到 `Queued`、`Running`、`Writing`，`assigned` 把 `ticket` 映射回客户端。`dispatch` 在出队前复查 `deadline`，并用客户端 id 作为 `ticket`，因此旧结果不会写进新请求。

```blood
// pkg/app/serve.blood 中的 dispatch（节选，注释为讲解补充）
priv fn dispatch(mut s: Server) needs { std.sys.Host, std.sys.ProcSys, Sys } {
    while s.queued > 0 {
        if s.assigned.len() >= capacity(s) { return }
        let .Some(slot) = s.pool.idle() else { return }
        let best = s.front
        let until = s.clients[best].deadline
        // 排队期间也可能过期，不能把已超时的请求再交给 Worker
        if until <= std.perf.now_ns() { reject(mut s, best, 504, "timeout", "expired in queue"); continue }
        // 同一会话的后续请求优先回到原 Worker，保留其进程内缓存
        if s.cfg.pool.warm && s.clients[best].previous != 0 {
            for j in 0..s.pool.workers.len() {
                if s.pool.workers[j].state == .Idle && s.pool.workers[j].ticket == s.clients[best].previous { slot = j; break }
            }
        }
        s.pool.workers[slot].raw = s.cfg.pool.warm && !s.clients[best].json
        if s.clients[best].network { s.fetching += 1 }
        s.pool.give(mut s.poller, slot, s.clients[best].id, s.clients[best].job, until)
        s.clients[best].job = ""
        unlink(mut s,best)
        s.clients[best].phase = .Running
        s.assigned.insert(s.clients[best].id,best)
        account(mut s,best)
    }
}
```

这段实现保障了两个不变量：队列里的请求在出队时仍然有效，且一个客户端同一时刻只有一个在途作业。它防住了“过期请求占用 Worker”和“结果错配到新请求”两类竞态。

| 入口 | 触发条件 | 示例输入 | 可观察输出 |
| --- | --- | --- | --- |
| `/v1/html` | 请求序列化 DOM | `{"url":"https://example.com"}` | `text/html` |
| `/v1/markdown` | 提取正文 | `{"url":"https://example.com"}` | `text/markdown` |
| `/v1/screenshot` | 请求位图 | `{"url":"https://example.com","full_page":true}` | `image/png` |
| `/v1/evaluate` | 执行页面脚本 | `{"url":"https://example.com","script":"document.title"}` | `application/json` |

##### 设计与实践：HTTP 服务前端

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 单轮询器加每客户端一个在途 Job，队列只在有闲置 Worker 时出队。 |
| 必须保持 | 排队与执行共享同一个截止时间；`ticket` 必须与客户端 id 一致才接受结果。 |
| 防止的具体故障 | 防止超时任务占用 Worker、慢客户端拖垮内存、旧结果写进新请求。 |
| 可迁移实践 | 在网关层为每个请求记录绝对截止时间，出队前再检查；适用于高并发短任务。代价是需额外队列与计时器；更简单的替代是同步阻塞调用；最小契约是“截止时间、唯一票据、取消即杀执行体”。 |
| 边界测试 | 让第一个请求排队超过截止时间、第二个请求先完成；预期第一个返回 504，且不会拿到第二个的结果。 |

#### Worker 池与页面进程：把故障限制在一个进程

读图目标：看清页面进程在池中的状态，以及何时可以接下一个作业。

```mermaid
stateDiagram-v2
  accTitle: Worker 进程在池中的生命周期
  [*] --> Empty
  Empty --> Starting: fill
  Starting --> Idle: 就绪
  Idle --> Busy: give
  Busy --> Idle: 成功
  Busy --> Dying: 超时或超限
  Busy --> Dying: 崩溃
  Idle --> Dying: 回收或停机
  Dying --> Empty: 回收
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `Empty` | 初始、回收完成 | 槽位没有进程，等待 `fill` | 启动新进程，受启动退避约束 |
| `Starting` | `Pool.fill` 启动进程 | 等待 Worker 写出空帧；10 秒无消息视为启动失败 | 终止并计入 `spawn_failed` |
| `Idle` | 进程就绪或作业成功 | 可接受新 `Job`；保存 `idle_since` 与累计页数 | `give` 下发或按策略回收 |
| `Busy` | `Pool.give` 写入作业 | 绑定 `ticket` 与 `deadline`；不接受第二个作业 | 等待结果、超时或崩溃处理 |
| `Dying` | 超时、超内存、崩溃、回收 | 进程被终止，等待 `reap`；不会收到新作业 | 回收槽位，必要时补充新进程 |

`Pool.on_event` 按帧长度读取结果，并在完成时再次核对 `deadline` 与 RSS；`Pool.tick` 周期性检查超时与内存。`Pool.lost` 处理管道关闭并把槽位标为 `Dying`，由 `reap` 生成 `Crashed`。

```blood
// pkg/app/pool.blood 中的 PoolConfig.recycle 与 Pool.tick（两处节选，注释为讲解补充）
pub fn PoolConfig.recycle(c: PoolConfig, pages: u64, rss: u64) -> bool {
    // 页数或常驻内存超过阈值就换新进程，避免泄漏累积到下一个请求
    pages >= c.max_pages || rss > std.num.min(c.memory / 2, js.PAGE_LIMIT / 4)
}

pub fn Pool.tick(mut p: Pool, mut poller: std.sys.Poller) needs { std.sys.Host, std.sys.ProcSys, Sys } {
    let now = std.perf.now_ns()
    p.reap(mut poller)
    let look = now >= p.next_look
    if look { p.next_look = now + 50_000_000 }
    for i in 0..p.workers.len() {
        if p.workers[i].state is .Starting && now > p.workers[i].started + 10_000_000_000 {
            spawn_flop(mut p, now, "it said nothing for 10 s")
            p.end_worker(mut poller, i)
        }
        if !(p.workers[i].state is .Busy) { continue }
        if now >= p.workers[i].deadline {
            p.stats.timed_out += 1
            p.finish(mut poller, i, .TimedOut)
            continue
        }
        if look {
            let rss = resident(p.workers[i].pid, p.page_size)
            p.workers[i].rss = rss
            if rss > p.config.memory {
                p.stats.memory += 1
                p.finish(mut poller, i, .Memory(rss))
            }
        }
    }
}
```

超时与内存检查在 Worker 返回结果时还会再核对一次，避免“刚好在两次采样之间完成”的大结果绕过限制。Linux 上 Worker 启动时设置 `PR_SET_PDEATHSIG`、`PR_SET_NO_NEW_PRIVS`，并在配置硬上限时设置 `RLIMIT_DATA`；服务端同时采样 RSS 作为主要的内存判据。

`Pool` 拥有一组页面进程，每个 Worker 一次只接一个 `Job`；可到达的弹窗与 opener 共享进程，其余页面独立。

| 用法 | 入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| CLI 单次 | `app.render(job)` | 一个 `Job` | `Output`，在调用进程内执行 |
| HTTP Worker | `render_worker` | 管道 `Job` 帧 | `Output` 帧，可能被 `Pool` 回收 |
| 复用 Worker | `render_pooled` | `Job` 与 `previous_ticket` | `Output` 帧，管道交给下一次作业 |

##### 设计与实践：Worker 池与页面进程

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 服务池拥有进程，Worker 一次只跑一个 Job，完成即回池或回收。 |
| 必须保持 | 只有成功且未超限的 Worker 才能复用；`gen` 变化后旧事件必须丢弃。 |
| 防止的具体故障 | 防止页面 trap、脚本死循环、内存泄漏污染下一个请求。 |
| 可迁移实践 | 对不可信插件或渲染任务使用可杀进程池，按页数与 RSS 回收；适用于原生扩展或不可信代码执行。代价是进程启动与 IPC；更简单的替代是线程池加超时；最小契约是“隔离执行体、硬超时、资源上限、版本化事件”。 |
| 边界测试 | 注入一个无限循环页面，设置 1 秒超时；预期 Worker 被杀、请求返回 504，随后新请求仍能成功。 |

#### 协议适配层：CDP、WebDriver 与 MCP

读图目标：看清三种外部协议如何汇入同一个页面进程。

```mermaid
flowchart TD
  accTitle: 三种协议客户端如何汇入页面进程
  A([自动化客户端]):::entry --> B[CDP 前端]:::core
  C([MCP 客户端]):::entry --> D[MCP 传输]:::core
  E([Selenium 入口]):::entry --> F[WebDriver 适配]:::core
  B --> G[页面进程]:::async
  D --> G
  F --> G
  B --> H[(Context 存储)]:::store
```

协议适配层把外部客户端的命令映射到目标与页面进程：CDP 前端处理 `Browser`、`Target` 与上下文存储，WebDriver 提供另一套命令入口，MCP 则复用控制服务并限制工具集。

CDP 前端持有每个上下文的 Cookie 与 `localStorage`，页面进程一次只运行一个活动浏览上下文组；`mcp` 是现有控制服务的一种传输，不是通向公开 CDP 监听的桥。`docs/AGENT.md` 还说明同一套 24 个浏览器工具驱动 agent、脚本与 MCP。

```blood
// pkg/app/mcp.blood 中的 tool_config（节选，注释为讲解补充）
priv fn tool_config(args:Vec<str>) -> CdpConfig needs { std.sys.Host } fails { ApiError } {
    let pipe = args[0] == "mcp" && !args.contains("--http")
    let opts = ToolPolicy { enabled:true }
    // 默认关闭私有网络，只有显式 --allow-private-networks 才放开
    let private_networks = false
    let origins:Vec<str> = []
    ...
    let cfg = cdp_config(params,token)?
    ...
    cfg.tool_policy = move opts
    cfg.pipe = pipe
    cfg.devtools = false
    cfg.first_page = false
    cfg.page.files = false
    cfg.page.private_networks = private_networks
    cfg.page.allow_origins = move origins
    cfg
}
```

这段配置说明 MCP 没有另起一套浏览器实现，而是把工具白名单、来源限制和私有网络开关注入同一个控制面。MCP 的 HTTP 传输还会拒绝浏览器 `Origin`，避免本地服务被网页跨站调用。

| 协议 | 入口 | 典型输入 | 输出或副作用 |
| --- | --- | --- | --- |
| CDP | `serve --cdp` | `Target.*` 与 `Page.*` 命令 | 目标事件与命令结果 |
| WebDriver | `serve --webdriver` | 会话与导航命令 | WebDriver 响应 |
| MCP | `mcp` 或 `serve --mcp` | `tools/call` | 工具结果，可能创建私有上下文 |

##### 设计与实践：协议适配层

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 前端适配器负责协议、目标与会话；页面进程保持协议无关。 |
| 必须保持 | 目标、会话、上下文与页面进程的映射由前端唯一持有；MCP 必须拒绝浏览器 Origin。 |
| 防止的具体故障 | 防止跨租户目标串线、MCP 被网页跨站调用、目标崩溃后会话悬挂。 |
| 可迁移实践 | 多协议入口共享一个内部目标模型；适用于需要兼容多种 SDK 的浏览器或沙箱服务。代价是协议字段映射；更简单的替代是只支持一种协议；最小契约是“目标 id、会话归属、来源校验”。 |
| 边界测试 | 用带 `Origin` 的 HTTP 请求访问 `/mcp`；预期 403，且不创建浏览器上下文。 |

#### 设计与实践：服务与进程调度子系统

| 项目 | 内容 |
| --- | --- |
| 分工与共同保证 | 前端负责准入、排队与响应；Pool 负责进程生命周期；协议适配负责把外部客户端映射到目标。共同保证每个请求有确定截止时间、唯一票据和可归责的失败。 |
| 设计理念 | 把控制面与执行面分开，控制面只做可失败的调度，执行面只做可被杀的工作。 |
| 可迁移实践 | 用单线程事件循环管理进程池，所有阻塞操作都带 deadline；适用于多租户渲染或执行服务。代价是需自己实现 IPC 帧与进程回收；更简单的替代是每请求一个容器；最小契约是“帧协议、生命周期状态机、资源上限”。 |
| 验证用例 | 同时提交 4 个页面请求，其中 1 个脚本死循环；预期其余 3 个完成，死循环请求返回 504，池中 Worker 数量回到配置值。 |

::success[死循环页面被终止后，其余请求仍完成且 Worker 数量回到配置值]

### 子系统二：页面运行时与渲染管线

页面进程内部是一条单线程回合循环：脚本、网络事件、样式、布局与绘制轮流获得执行权。这个子系统的目标是让页面跑起来，同时把“什么时候算样式/布局”推迟到真正被读取的时刻。

#### Page 与 Host：单线程回合制

`web.Page` 是命令行与服务看到的页面对象，持有 `Host` 与 JS 运行时；`Host` 保存当前文档、`View`、样式、布局与 `net.Handle`。

读图目标：看清一次导航在哪个调用点返回，页面稳定由谁继续推进。

```mermaid
flowchart TD
  accTitle: 一次页面导航如何分两段推进
  A([Page.goto]):::entry --> B[Host.navigate]:::core
  B --> C[发起文档请求]:::core
  C --> D[(net.Event)]:::store
  D --> E{响应已开始}:::warn
  E -->|否| D
  E -->|是| F([返回 Loaded]):::ok
  F --> G[Page.wait 推进]:::core
```

`Page.goto` 设置 `host.deadline` 并调用 `host.navigate`，`committed` 只等响应开始；DOM 解析、`load` 与网络空闲由 `Page.wait` 的 `DomReady`、`Load`、`NetworkIdle` 推进。等待超时返回 `LoadError.Timeout`，调用方决定是否继续读取。

`Page.pump` 每次处理一个脚本任务或一个网络事件；同步的几何读取会在需要时调用 `ensure_style` 与 `ensure_layout`，把渲染计算插入当前回合。==同一时刻只有一个线程写页面状态==，因此不需要为 DOM 加锁。

```blood
// pkg/engine/web/page.blood 中的 Page.goto_timed 与 Page.committed（节选）
pub fn Page.goto_timed(mut p: Page, url: str, timeout_ms: u64) -> Loaded fails { LoadError } {
    let until = deadline_in(timeout_ms)
    p.host.deadline = until
    let target = absolute(url)?
    p.hops = 0
    p.host.view.arrival = .Auto
    if p.host.view.phase is .Empty { journal_begin(mut p.host, p.host.at, target, .None) } else { restart_window(mut p, target) }
    p.host.navigate(target, "")
    p.committed(until)?
}

priv fn Page.committed(mut p: Page, until: u64) -> Loaded fails { LoadError } {
    // 只等响应开始；后续 DOM、load 与网络空闲由 Page.wait 继续推进
    while p.host.view.phase is .Requested {
        if !p.pump(until) { fail LoadError { kind: .Timeout, message: "no answer from ${p.host.doc.url}" } }
    }
    if p.host.view.error is .Some(e) { fail LoadError { kind: e.kind, message: e.message.clone() } }
    p.loaded()
}
```

这段实现把“导航提交”和“页面稳定”拆成两个等待点，调用方可以用不同的等待条件组合出 `DomReady`、`Load` 或 `Settled`。超时只结束当前等待，不会伪造一个成功的 `Loaded`。

| 入口 | 触发条件 | 示例输入 | 输出或副作用 |
| --- | --- | --- | --- |
| `Page.goto` | 打开地址 | `"https://example.com"` | `Loaded`，响应开始 |
| `Page.wait` | 等待条件 | `Wait.Load` 或 `Wait.Selector` | 条件成立或 `LoadError` |
| `Page.evaluate` | 执行脚本 | `"document.title"` | JSON 字符串 |
| `Page.screenshot` | 生成位图 | `ShotOptions` 的 `full_page=true` | `raster.Bitmap` |

##### 设计与实践：Page 与 Host

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 一个 Page 拥有 Host 与 JS 运行时；事件循环按回合交替处理脚本任务、网络事件与渲染。 |
| 必须保持 | 同一时刻只有一个线程改 `Host` 与 `Document`；所有等待都带 deadline。 |
| 防止的具体故障 | 防止页面脚本与网络回调并发写 DOM、防止无限等待、防止未捕获异常穿出 Job。 |
| 可迁移实践 | 把浏览器式异步任务收敛到单线程回合循环；适用于需要确定性顺序的 UI 或爬虫运行时。代价是长任务会阻塞其他事件；更简单的替代是每任务独立线程；最小契约是“任务队列、截止时间、单线程状态所有权”。 |
| 边界测试 | 页面脚本执行 2 秒死循环，`goto` 超时设为 500 毫秒；预期返回超时且 `Host` 仍可关闭，不发生跨线程写。 |

#### net.Handle 与 netio：无权限页面如何发请求

`pkg/net` 只定义页面与 I/O 线程之间的消息和线性句柄，包能力列表为空；`pkg/netio` 才声明网络、文件、时钟等宿主能力。页面通过 `Handle.start` 发起请求，通过 `Handle.next` 等待事件。

读图目标：看清页面、句柄与 I/O 线程之间真实存在的组合和依赖关系。

```mermaid
classDiagram
  accTitle: 页面如何通过 Handle 与 I/O 线程通信
  class Page {
    +host: Host
    +goto(url)
    +wait(w, timeout_ms)
  }
  class Host {
    +doc: Document
    +view: View
    +io: net.Handle
    +ensure_style()
    +ensure_layout()
  }
  class Handle {
    +tx: Sink~Cmd~
    +rx: Channel~Event~
    +send(c: Cmd)
    +next(timeout_ns)
    +close()
  }
  class Cmd {
    <<enum>>
    +Start
    +Cookie
    +ReadFile
    +Quit
  }
  class Event {
    <<enum>>
    +Head
    +Data
    +Done
    +Failed
  }
  class netio {
    <<module>>
    +run(config, cmds, events, boot)
    +with_io_prepared(config, prepare, body)
  }
  Page *-- Host
  Host *-- Handle
  Handle ..> Cmd : 发送
  Handle ..> Event : 接收
  netio ..> Handle : 另一端
```

这张类图映射的是 Blood 的 struct 与模块，不是继承体系：`Page` 组合 `Host`，`Host` 组合 `Handle`，`Handle` 通过通道发送 `Cmd` 并接收 `Event`，`netio` 运行通道的另一端。生命周期由线性类型约束，句柄在页面释放前必须关闭。

`netio.with_io_prepared` 启动 I/O 线程、等待 `Boot` 提供 waker、时钟与随机种子，再运行页面主体；主体结束后关闭命令通道并 `join` 线程。若 I/O 线程启动失败，`Boot.disabled` 会让句柄退化为离线状态，`next` 返回空。

```blood
// pkg/netio/io.blood 中的 with_io_prepared（节选，注释为讲解补充）
pub fn with_io_prepared<T,R>(config: net.Config, prepare: () -> T, body: (move net.Handle,move T) -> R) -> R
    needs { std.sys.Fs, std.sys.Net, std.sys.Poll, std.sys.Clock, std.sys.Random, std.sys.TlsRoots, std.sys.Env, std.tasks.Tasks, std.sys.Process } {
    let settings = host_paths(config)
    let cmds: std.sync.Channel<net.Cmd> = std.sync.Channel.unbounded()
    let evs: std.sync.Channel<net.Event> = std.sync.Channel.unbounded()
    let boot: std.sync.Channel<net.Boot> = std.sync.Channel.unbounded()
    let tx = cmds.sink()
    let evs_in = evs.sink()
    let r = scope {
        let t = fork { run(settings, cmds, evs_in, boot) }
        let prepared = prepare()
        // run 无论启动成败都会发送 Boot；失败时退化为 disabled 句柄
        let b = match move (try boot.recv()) { .Ok(b) => move b, .Err(_) => net.Boot.disabled(0.0, [0u8; 32]) }
        let wake: Option<std.sys.Waker> = match b.waker { .Some(w) => .Some(w.share()), .None => .None }
        let r = body(net.Handle.make(move tx, move evs, move b),move prepared)
        // 页面句柄关闭后还要唤醒可能沉睡的 I/O 线程，再 join
        std.sync.Channel.close(cmds)
        if move wake is .Some(w) { w.wake(); w.release() }
        std.tasks.Task.join_ok(move t)
        r
    }
    ...
}
```

这段实现保证线程与句柄成对出现：`with_io_prepared` 返回前一定关闭命令通道并等待线程退出，避免页面退出后 I/O 线程继续持有 socket。`Handle` 的线性约束把“忘记关闭”变成编译错误。

| 入口 | 触发条件 | 示例输入 | 输出或副作用 |
| --- | --- | --- | --- |
| `Handle.start` | 页面请求资源 | 含 `url` 的 `net.Request` | `Event.Head`、`Data`、`Done` |
| `Handle.send(.Cookie)` | 读写 Cookie | url 与 set 文本 | `Event.Cookies` |
| `Handle.send(.ReadFile)` | 读取字体或文件 | 绝对路径 | `Event.Done` 或策略拒绝 |
| `Handle.close` | 页面释放 | 无 | `Cmd.Quit`，线程退出 |

##### 设计与实践：net.Handle 与 netio

| 项目 | 内容 |
| --- | --- |
| 核心设计 | 引擎只依赖无能力的 `net` 协议；I/O 线程独占 socket、TLS、Cookie 与文件。 |
| 必须保持 | `Handle` 是线性值，页面结束前必须 `close`；同步请求必须等待对应 `ReqId` 的 `Event`。 |
| 防止的具体故障 | 防止页面代码直接打开 socket 或读文件；防止 I/O 线程异常退出后页面永久阻塞。 |
| 可迁移实践 | 用“命令/事件通道加能力隔离”包裹特权服务；适用于插件或脚本运行时。代价是序列化与线程切换；更简单的替代是同进程接口加权限检查；最小契约是“请求 id、明确关闭、超时返回”。 |
| 边界测试 | 在引擎包中尝试调用文件 API；预期因 `caps: []` 无法通过编译；运行时只接受白名单 `net.Cmd`。 |

#### HTML、CSS、布局、绘制与提取：按需重算

`dom.Document` 用扁平 Arena 保存节点，`css.Styles` 与 `layout.Tree` 也以索引相连；文档、样式、布局各自带版本号。

读图目标：看清不同输出类型如何选择样式、布局、绘制或提取。

```mermaid
flowchart TD
  accTitle: 不同输出如何选择渲染或提取路径
  A([HTML 字节]):::entry --> B[(DOM Arena)]:::store
  B --> C{输出类型}:::core
  C -->|截图| D[样式与布局]:::core
  D --> E[绘制位图]:::core
  C -->|文本| F[提取用样式]:::core
  F --> G([提取文本]):::ok
  B -.-> H[版本号变化]:::warn
  H -.-> D
  H -.-> F
```

`html.Parser.feed` 按网络字节流喂入解析器，`Parser.run` 在需要脚本时返回 `Step.Script`；CSS 合并作者与 UA 样式为 `Styles`；布局生成 `layout.Tree`；绘制交给 `raster.Canvas`。文本输出只走到 `extract.markdown_at`，不要求布局或位图。

版本号是这条管线的提交点：`doc.version` 每次修改递增，==Styles.version 与 Tree.version 必须等于 doc.version==。`ensure_style` 在日志不完整时会补日志或整棵重算；`Engine.restyle` 在样式表或媒体环境变化时直接 `renew` 全量样式。

```blood
// pkg/engine/web/page_render.blood 中的 Host.ensure_style（节选，注释为讲解补充）
pub fn Host.ensure_style(mut h: Host) {
    hold_place(mut h)
    if h.view.styles.version != h.doc.version { sync_owners(mut h) }
    if h.o.reader { h.view.css.reader = true }
    let whole = h.view.sheets_dirty || !h.view.styled
    if !whole && h.view.styles.version != h.doc.version {
        let version = h.view.styles.version
        // 日志没有净变化时，可确认这一整段版本跨度对样式无影响
        if h.view.css.unchanged(h.doc,mut h.view.styles) {
            ...
            h.doc.changes.clear()
        }
    }
    if whole || h.view.styles.version != h.doc.version {
        ...
        // 日志长度必须等于版本跨度，否则无法证明增量完整
        let steps = h.doc.version.wrapping_sub(h.view.styles.version)
        if h.doc.changes.len() != steps { h.doc.log_restyle() }
        h.view.css.restyle(mut h.doc, mut h.view.styles)
        ...
    }
}
```

```mermaid
flowchart TD
  accTitle: 样式与布局如何按需重算
  N0["ensure_style"]
  N1["样式表变化"]
  N2["文档版本变化"]
  N3["ensure_layout"]
  N4["layout_dirty"]
  N5["布局求解"]
  N6["加载字体"]
  N7["Tree.version"]
  N0 -->|"先处理样式表变化"| N1
  N0 -->|"再处理文档版本变化"| N2
  N0 -->|"样式通过后"| N3
  N3 -->|"检查"| N4
  N4 -->|"脏标记存在时"| N5
  N5 -->|"字体缺失时"| N6
  N6 -->|"重跑布局"| N5
  N5 -->|"对齐当前文档"| N7
```

`ensure_style` 先处理样式表变化，再处理文档版本变化；`ensure_layout` 在样式通过后检查 `layout_dirty`，只有脏标记存在时才求解布局。布局求解还会在字体缺失时加载字体并重跑，最终把 `Tree.version` 对齐到当前文档。

| 输出 | 触发条件 | 示例输入 | 管线与副作用 |
| --- | --- | --- | --- |
| `html` | 序列化 DOM | `url` | 不主动求解布局 |
| `markdown` | 文本提取 | `url` | `ensure_style` 加 `extract.markdown_at`，不绘制 |
| `screenshot` | 生成位图 | `url` 与 `full_page=true` | 布局加 `paint.render`，输出 PNG |
| `evaluate` | 脚本读取 | `script` | 需要时按需布局，返回 JSON |

##### 设计与实践：渲染与提取管线

| 项目 | 内容 |
| --- | --- |
| 核心设计 | DOM、样式、布局、绘制分阶段；每阶段用自己的版本号判断是否可复用。 |
| 必须保持 | `Styles.version` 与 `Tree.version` 必须等于 `doc.version` 才能复用；日志不完整时必须全量重算。 |
| 防止的具体故障 | 防止读到过期样式或布局、防止脚本改 DOM 后漏算、防止文本提取为不需要的绘制付费。 |
| 可迁移实践 | 用文档版本加变更日志做增量计算，无法证明增量时回退全量；适用于编辑器、文档引擎或表格。代价是版本与日志维护；更简单的替代是每次全量；最小契约是“版本单调递增、日志完整可验证、全量回退”。 |
| 边界测试 | 连续改 100 次属性，其中一次关闭日志；预期最终样式与全量重算一致，且不会复用旧布局。 |

#### 设计与实践：页面运行时与渲染管线子系统

| 项目 | 内容 |
| --- | --- |
| 分工与共同保证 | Page 与 Host 管事件与文档状态；net 管外部 I/O；渲染管线按需把 DOM 变成样式、布局、位图或 Markdown。共同保证页面代码无宿主权限、状态只在一个线程写、输出按需计算且可回退全量。 |
| 设计理念 | “不做不需要的工作”，但把正确性放在可验证的版本和全量回退上。 |
| 可迁移实践 | 把特权 I/O 与纯计算管线分开，并让每个阶段可独立缓存；适用于浏览器、文档渲染或报告生成。代价是接口与版本协议；更简单的替代是单进程全量渲染；最小契约是“阶段版本、能力边界、输出选择”。 |
| 验证用例 | 同一页面分别请求 `html`、`markdown`、`screenshot`；预期 `html` 不主动求解布局，`markdown` 不触发绘制，`screenshot` 才产生位图。 |

::success[同一页面请求 markdown 不触发布局与绘制]

## 核心运行链路

沿用系统全景图的名称：客户端、服务前端、Worker 池、页面进程、网络 I/O 线程、外部网站。下面用两条时序分别追踪成功路径与失败恢复。

### 成功路径：从 POST 到 Markdown

读图目标：看清一次 `POST /v1/markdown` 如何在服务、进程与 I/O 线程之间交接，以及结果在哪里提交。

```mermaid
sequenceDiagram
  accTitle: HTTP 提取请求如何到达 Markdown 响应
  participant C as 客户端
  participant S as 服务前端
  participant P as Worker 池
  participant W as 页面进程
  participant N as 网络 I/O 线程
  participant E as 外部网站

  C->>S: POST /v1/markdown
  S->>S: 校验并编码 Job
  S->>P: 入队并等待空闲 Worker
  P->>W: 写入 Job 帧
  W->>W: 打开 Page 并进入事件循环
  W->>N: Handle.start 请求文档
  N->>E: HTTPS GET
  E-->>N: 响应字节
  N-->>W: Event.Head 与 Event.Done
  W->>W: 解析 DOM 并等待条件
  W->>W: 样式与提取
  W-->>P: 返回 Output 帧
  S->>P: 取出 finished
  P-->>S: Finished 事件
  S-->>C: 200 text/markdown
```

服务前端在 `route` 中完成校验与入队，`dispatch` 在有空闲 Worker 时把 `Job` 交给 `Pool.give`；此时 `Client.phase` 变为 `Running`，`Pool.workers[slot].state` 变为 `Busy`。页面进程打开 `Page` 后，`Handle.start` 把请求交给同进程的 I/O 线程。

网络字节以 `Event.Head`、`Event.Data`、`Event.Done` 回到页面线程；`Page.wait` 推进脚本与 DOM 直到等待条件成立。文本输出路径只调用 `ensure_style` 与 `extract.markdown_at`，不求解布局、不绘制位图。

```blood
// pkg/app/render.blood 中的 run_job（节选，注释为讲解补充）
let page = web.Page.open(move io, page_options(job))
// reuse 由脚本缓存开关、会话票据与请求条件共同决定（定义见前文省略）
let reuse = cache.scripts.enabled && job.session_ticket != 0 && share && job.cookies.is_empty()
// work 把加载失败转成 Output，页面进程不会把异常抛回服务
let out = work(mut page, job) catch { web.LoadError { kind, message } => Output.failed(fail_kind(kind), message) }
let at = page.loaded()
out.url = at.url.clone()
out.status = at.status
out.title = page.title()
...
// 只有成功且允许复用时才保留脚本缓存，否则销毁全部页面状态
let pipe = if reuse && out.ok() { page.release_reusing(mut cache.scripts) } else { web.Page.release_io(move page) }
(move out,move pipe)
```

### 失败与恢复：超时、崩溃与内存超限

读图目标：看清 Worker 超时、崩溃或内存超限时，谁负责终止、谁负责把失败映射成 HTTP 响应，以及新 Worker 从哪里来。

```mermaid
sequenceDiagram
  accTitle: 超时与崩溃如何被隔离并返回错误
  participant C as 客户端
  participant S as 服务前端
  participant P as Worker 池
  participant W as 页面进程
  participant N as 网络 I/O 线程

  S->>P: give Job 并设置截止时间
  P->>W: 写入 Job 帧
  alt 页面超时
    S->>P: tick 检查 deadline
    P->>W: 终止进程
    S->>P: 取出 finished
    P-->>S: End.TimedOut
    S-->>C: 504 timeout
  else Worker 崩溃
    W-->>P: 管道关闭
    P->>P: reap 并生成 Crashed
    S->>P: 取出 finished
    P-->>S: End.Crashed
    S-->>C: 500 internal
  else 内存超限
    S->>P: tick 采样 RSS
    P->>W: 终止进程
    S->>P: 取出 finished
    P-->>S: End.Memory
    S-->>C: 500 internal
  end
```

`Pool.tick` 发现 `deadline` 过期或 RSS 超过上限时调用 `finish`，终止进程并把 `Finished` 放入队列；服务循环取出后由 `answer` 调用 `as_output` 映射失败类型。`End.TimedOut` 映射为 504，`End.Crashed` 与 `End.Memory` 映射为 500。

Worker 崩溃时 `Pool.lost` 关闭管道并把槽位标为 `Dying`，`reap` 等待子进程结束后生成 `Crashed`；`Pool.fill` 随后在空槽位启动新进程。==新请求不会复用已崩溃、超时或协议损坏的进程==，`gen` 与 `ticket` 共同阻止旧事件写入新作业。

```blood
// pkg/app/api.blood 中的 fail_status（节选）
pub fn fail_status(k: FailKind) -> u16 {
    match k {
        .None => 200, .BadJob | .BadUrl => 400, .Blocked => 403, .NotFound => 404, .NoSuchElement | .Script => 422
        .Dns | .Connect | .Tls | .Proxy | .Protocol | .TooLarge | .TooManyRedirects => 502, .Timeout => 504
        .Unsupported => 501, .Internal => 500
    }
}
```

失败映射把“调用方可修正的输入问题”留在 4xx，把“站点或传输失败”归到 502，把“时间用完”归到 504。这样调用方不必解析错误文本就能决定重试或修正参数。

## 关键机制与设计取舍

### 机制：零授权页面与 I/O 线程协议

读图目标：看清页面线程与 I/O 线程之间只通过两类通道交换什么，以及关闭路径如何结束这条通道。

```mermaid
flowchart TD
  accTitle: 页面线程与 I/O 线程的通道关系
  A([页面线程]):::core -->|命令| B[(命令通道)]:::store
  B --> C[netio 线程]:::async
  C -->|网络访问| D[外部站点]:::external
  C -->|事件| E[(事件通道)]:::store
  E --> A
  A -->|关闭| F[发送 Quit]:::warn
  F --> C
```

页面线程只写 `Cmd`、读 `Event`；I/O 线程独占 socket、TLS、Cookie、缓存与文件。权限集中在 I/O 线程，页面只持有消息句柄。==引擎包的能力列表为空==，因此引擎代码在编译期就无法调用 `std.sys.Net` 或文件 API。

`netio` 的 `Config` 集中了代理、私有网络、文件访问、请求类型屏蔽、超时与缓存策略。页面即使被脚本完全控制，也只能通过 `Handle.start` 发出 `net.Request`，由 I/O 线程决定是否允许、如何重定向、是否复用缓存。

```blood
// pkg/net/protocol.blood 中的 Handle 方法（节选，注释为讲解补充）
pub fn Handle.send(h: Handle, move c: Cmd) {
    let _ = h.tx.send(move c)
    // 命令入队后唤醒 I/O 线程；waker 为空表示离线句柄
    if h.waker is .Some(w) { w.wake() }
}

pub fn Handle.next(mut h: Handle, timeout_ns: u64) -> Option<Event> {
    ...
    match move h.rx.recv_timeout(timeout_ns) {
        .Ok(ev) => .Some(move ev),
        .Err(_) => .None,
    }
}

pub fn Handle.close(move h: Handle) {
    h.send(.Quit)
    let Handle { tx, rx, waker, .. } = move h
    tx.release()
    rx.release()
    if move waker is .Some(w) { w.release() }
}
```

源码事实：`Handle` 是 `linear` 类型，`with_io_prepared` 在返回前关闭命令通道并 `join` 线程；I/O 线程消失后，`send` 变成无操作，`next` 返回 `None`。设计推断：把权限收窄到消息协议，比在每个 Web API 里做权限检查更容易审计，因为策略只有一个落点。

代价是每个跨线程请求都要序列化命令与事件；对于同步 API（例如 `document.cookie` 或同步 XHR），页面线程必须阻塞等待对应 `ReqId` 的 `Event`。如果项目无法使用带能力类型的语言，更现实的替代是独立进程加窄 RPC，而不是仅靠接口约定。

### 机制：文档版本号与增量重算

读图目标：看清一次 DOM 变更后，样式与布局如何判断“能复用”还是“必须重算”。

```mermaid
flowchart TD
  accTitle: 样式与布局何时复用或重算
  A([DOM 变更]):::entry --> B{版本一致}:::core
  B -->|是| C([直接复用]):::ok
  B -->|否| D{日志完整}:::warn
  D -->|是| E[局部 restyle]:::core
  D -->|否| F[全量 style_all]:::warn
  E --> G[标记布局脏]:::core
  F --> G
  G --> H[按需布局]:::core
```

`dom.Document.version` 每次修改递增，`changes` 记录属性、文本、子节点与状态变更；`shape` 只在节点位置变化时递增，供只依赖结构的列表使用。`Styles.version` 记录样式对应的文档版本，`Tree.version` 记录布局版本。

`Host.ensure_style` 发现版本不一致时，先看 `changes` 长度是否等于版本跨度；不相等就调用 `log_restyle` 补日志。`Engine.restyle` 再检查 `delta` 是否在日志覆盖范围内；否则构造 `Plan { all:true }` 整棵重算，或直接 `renew`。

```mermaid
classDiagram
  accTitle: 文档样式与布局的版本关系
  class Host {
    +doc: dom.Document
    +view: View
    +ensure_style()
    +ensure_layout()
  }
  class Document {
    +nodes: Vec~Node~
    +version: u64
    +shape: u64
    +changes: Vec~Change~
  }
  class View {
    +styles: css.Styles
    +tree: layout.Tree
    +styled: bool
    +layout_dirty: bool
  }
  class Styles {
    +of_node: Vec~u32~
    +pool: Vec~ComputedStyle~
    +version: u64
  }
  class Tree {
    +boxes: Vec~LBox~
    +of_node: Vec~u32~
    +version: u64
  }
  Host *-- Document
  Host *-- View
  View *-- Styles
  View *-- Tree
```

图中 `Host` 组合 `Document` 与 `View`，`View` 组合 `Styles` 与 `Tree`；`Document.version` 是源头，`Styles.version` 与 `Tree.version` 是各阶段处理到的版本。`Host.ensure_style` 与 `ensure_layout` 分别对齐这两个版本。

```blood
// pkg/css/walk.blood 中的 Engine.restyle（节选，注释为讲解补充）
pub fn Engine.restyle(mut e: Engine, mut doc: dom.Document, mut styles: Styles) {
    if e.quirks != (doc.quirks is .Yes) { e.dirty = true; e.sheets_only = false }
    // 版本没变且没有待处理的样式表，直接返回
    if !e.dirty && e.media == e.last_media && doc.version == styles.version { return }
    styles.local_edit = base.NO_NODE
    let delta = doc.version.wrapping_sub(styles.version)
    if doc.shadows != 0 {
        // 未声明的 shadow 样式表只能靠全量遍历发现
        if e.discover_shadow_styles { e.dirty = true; e.sheets_only = false }
        e.shadows = true
    }
    // DOM 即使不保留日志，也会记住单次 inline 写入的目标与版本
    let inline = !doc.log_mutations && delta == 1 && doc.inline_version == doc.version
    let logged = delta == 0 || (doc.log_mutations && delta <= doc.changes.len() && delta <= 4096)
    let from_sheets = e.dirty && e.sheets_only
    if (e.dirty && (!from_sheets || e.sheets_new)) || !e.selective || e.media != e.last_media ||
        overgrown(doc,styles) || document_dark(doc,e.media.dark) != styles.texts[0].dark {
        e.last_why = W_ANEW
        renew(mut e, mut doc, mut styles) // 样式表、媒体环境或规模条件不满足增量前提时整棵重算
        return
    }
    ...
}
```

源码事实：`restyle` 只在 `logged` 或 `inline` 证据成立时走增量；`doc.changes` 超过 4096 或日志不完整时会回退。设计推断：版本号提供“是否可能过期”的快速判断，日志提供“哪些节点需要重算”的证明；两者缺一就全量，优先保证正确性。

这个机制的边界在“未记录的修改”：如果脚本绕过 `dom_mutate` 直接改 Arena，版本号仍会变化，但日志无法说明改了哪里，`W_UNLOGGED` 分支会遍历根节点重建。迁移到自己的文档引擎时，最小契约是“版本单调递增、每次修改可记录或可检测、无法证明增量时能全量回退”。

::warning[未记录的 DOM 修改会触发全量样式重算]

### 机制：清理票据与安全复用 Worker

读图目标：看清一个页面进程在交给下一个目标前，必须经过哪些确认。

```mermaid
sequenceDiagram
  accTitle: 清理票据如何决定 Worker 能否复用
  participant F as 前端
  participant P as 页面进程
  participant S as 空闲池
  F->>P: 发送退役票据
  P->>P: 销毁全部旧状态
  P-->>F: 返回清理确认
  F->>S: 校验票据后入池
  F->>S: 取出空闲进程
  S-->>F: 返回进程句柄
  F->>P: 分配新目标
  alt 确认不匹配
    F->>P: 杀死并丢弃
  end
```

CDP 与 WebDriver 可以顺序复用页面进程，但一个进程同一时刻只能服务一个活动浏览上下文组。`park_page` 在目标关闭后发送带 `ticket` 的退役标记，页面线程必须销毁旧页面、输入通道与网络状态，再回传清理确认。

`accept_clean` 逐字节比较确认内容是否等于当前 `ticket` 对应的标记；不匹配、超时或出现额外数据都会丢弃该进程。`CLEANUP_NS` 为 200 毫秒，空闲池最多保留 2 个进程，停放超过 10 秒会被回收；`--process-per-page` 或启用 `tool_policy` 时完全关闭复用。

```blood
// pkg/app/cdp_pool.blood 中的 park_page（节选，注释为讲解补充）
priv fn park_page(mut f: Front, t: u64) -> bool needs { std.sys.Poll, Sys } {
    if f.cfg.process_per_page || f.cfg.tool_policy.enabled || f.quit || f.spares.len() >= MAX_SPARES { return false }
    let fd = f.targets[t].fd
    let pid = f.targets[t].pid
    if fd >= 0 && !f.targets[t].tx.is_empty() { flush_page(mut f, t) }
    // 还有未写完或未读完的数据就不退役，避免把半个帧带过边界
    if fd < 0 || pid <= 0 || f.targets[t].discard || !f.targets[t].tx.is_empty() || !f.targets[t].rx.is_empty() { return false }
    let ticket = f.targets[t].tag
    let b = turn_marker(ticket, FRAME_RETIRE)
    if put(fd,b,false) != b.len().to_i64() { return false }
    let token = std.sys.Token { raw: ticket | TAG_SPARE }
    std.sys.Poll.modify(mut f.poller, fd, token, std.sys.Interest.of(.Readable)) ?? return false
    f.spares.push(Spare { pid, fd, ticket, until: std.perf.now_ns() + CLEANUP_NS })
    ...
    true
}
```

源码事实：文档明确说明这是“所有权隔离”，不是安全擦除；分配器可能保留已释放内存，`--process-per-page` 才提供每次全新进程。设计推断：复用省下 exec、缺页与线程启动，但必须用票据和干净基线检查把“旧状态泄漏”变成可拒绝的失败。

适用条件是进程启动成本高、且能在页面边界完成确定性清理；如果页面持有无法枚举的宿主资源，或需要强安全擦除，更简单的替代就是禁用复用。边界测试：让旧页面在清理阶段继续写管道，预期前端拒绝复用并终止该进程。

### 机制：Reader 快路径与按输出裁剪资源

读图目标：看清同一个 `Job` 如何因为输出类型不同，走上“加载资源并绘制”或“只算 reader 样式并提取”两条路径。

```mermaid
flowchart TD
  accTitle: 输出类型如何裁剪页面资源与管线
  A([Job 输出类型]):::entry --> B{需要截图或 PDF}:::core
  B -->|是| C[加载资源并绘制]:::core
  C --> D([返回位图]):::ok
  B -->|否| E{无脚本只读}:::core
  E -->|是| F[Reader 样式]:::core
  F --> G([extract 文本]):::ok
  E -->|否| H[其他输出路径]:::core
```

`page_options` 根据 `Job.what` 决定三个开关：`reader` 只在纯读取且没有脚本、动作或等待条件时开启；`visuals` 只在截图、PDF 或几何探测时开启；`styles` 在脚本开启或输出不是 HTML/Metadata 时开启。`visuals` 为假时，页面不加载图片、字体与 iframe。

`one_output` 对文本类输出走 `ensure_style` 与 `extract.*`，不求解布局或绘制；只有截图、PDF 或 Render 才走布局与 `paint.render`。==reader 白名单是性能与正确性的交换点==。`css.reader` 只保留提取器会读的属性，避免为无关 CSS 属性建索引和匹配。

```blood
// pkg/app/render.blood 中的 page_options（节选并重排，注释为讲解补充）
priv fn page_options(job: Job) -> web.PageOptions {
    let shot = job.what is .Screenshot | .Pdf || (job.what is .Render && (job.outputs.is_empty() || job.outputs.contains(.Screenshot)))
    let probing = job.what is .Evaluate || (job.what is .Render && job.outputs.contains(.Evaluate))
    let size = base.Size { w:job.width.to_f32(),h:job.height.to_f32() }
    ...
    let reads = job.what is .Markdown | .Text | .Links | .Extract | .Tables
    let watched = !job.actions.is_empty() || !job.wait_function.is_empty() || !job.wait_selector.is_empty()
    web.PageOptions {
        ...
        // 只有纯读取且没有脚本或交互等待时才启用 reader
        reader: reads && !job.scripts && !watched,
        ...
        // 调用方脚本可能读尺寸、用图片或看 frame，和截图一样需要资源
        visuals: shot || probing,
        ...
        styles: job.scripts || !(job.what is .Html | .Metadata)
    }
}
```

源码事实：`pkg/css/reader.blood` 的注释说明，在无脚本的记录页面上，只计算提取器需要的属性可以省掉约三分之一的工作；带脚本的页面不使用 reader，因为脚本需要完整样式。设计推断：reader 白名单是性能与正确性的交换点，新增提取属性必须同步更新白名单，否则会静默改变可见性判断。

适用条件是输出只需要文本、链接、表格或结构化字段；如果后续还要截图或几何信息，更简单的替代是保留完整样式但不绘制。边界测试：给提取器新增一个读取属性，运行 `extract/reader_tests.blood` 的 `styled` 对比；预期在加入白名单前 reader 结果与全量结果不一致。

## 实践建议与设计启示

### 接入：从安装到第一次请求

读图目标：看清一个调用方从安装到产生页面任务需要经过哪些入口，以及这些入口共享哪些执行组件。

```mermaid
flowchart TD
  accTitle: 从安装到页面任务的入口关系
  A([安装二进制]):::entry --> B[CLI 单次任务]:::core
  A --> C[HTTP 服务]:::core
  C --> D[CDP 适配]:::core
  C --> E[MCP 适配]:::core
  B --> F[页面进程]:::async
  D --> F
  E --> F
  F --> G[(外部站点)]:::external
```

安装二进制后，CLI 可直接执行 `blood-browser markdown example.com`；需要服务时启动 `blood-browser serve`，用 HTTP、CDP 或 MCP 接入。`--cdp` 面向 Playwright，`--webdriver` 面向 Selenium，`mcp` 面向 MCP 客户端。

下面给出两条可复现的最小路径，均来自仓库 README 与 `docs/MCP.md`。HTTP 服务默认监听回环地址；非回环地址必须配置令牌。

```bash
# 启动 HTTP 服务，默认监听 127.0.0.1:9222
blood-browser serve --port 9222

# 请求 Markdown，超时 15 秒
curl -sS http://127.0.0.1:9222/v1/markdown \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com","timeout_ms":15000}'
```

```json
{
  "mcpServers": {
    "blood-browser": {
      "command": "blood-browser",
      "args": ["mcp", "--tools", "goto,markdown,extract"]
    }
  }
}
```

JSON 中 `--tools` 是工具白名单，`goto` 允许导航，`markdown` 与 `extract` 提供读取；不写 `--tools` 时暴露全部工具。MCP 的标准输入输出版本只把 JSON-RPC 写到标准输出，关闭标准输入即结束浏览器。

如果沿用现有 Playwright 脚本，只需把连接方式改为 `connectOverCDP`，其余 `newPage`、`goto`、`screenshot` 调用保持不变；README 给出的示例使用 `playwright-core` 连接 `http://127.0.0.1:9222`。

### 部署边界：进程、回环与令牌

读图目标：看清生产部署中哪些组件在宿主机或容器内，哪些数据落在本地，以及外部请求从哪条边界出去。

```mermaid
flowchart TD
  accTitle: 宿主机内服务进程与页面进程的部署边界
  subgraph Host[宿主机或容器]
    C[客户端]:::entry
    subgraph Service[服务进程]
      S[HTTP 与协议入口]:::core
      P[(profile 与缓存)]:::store
    end
    subgraph Pages[页面进程池]
      W[渲染 Worker]:::async
    end
  end
  E[外部网站]:::external
  C -->|请求| S
  S -->|Job 帧| W
  W -->|HTTPS| E
  S --> P
```

服务进程与页面进程之间是一对 Unix socket，页面进程不继承 `BLOOD_BROWSER_TOKEN`、`CREDENTIALS_DIRECTORY` 等敏感环境变量；`Pool.new` 会显式过滤它们。`spawn_page` 还把 Worker 的标准输出与标准错误重定向到 `/dev/null`，避免页面数据进入服务日志。

默认监听 `127.0.0.1`；绑定到其他地址时必须提供令牌，且会默认阻断私有网络，除非显式允许。Docker 镜像同样遵守这个边界，README 建议只把端口映射到回环并设置 `BLOOD_BROWSER_TOKEN`，不要把端口直接暴露到公网。

```blood
// pkg/app/pool.blood 中的 HIDDEN_ENV 与 Pool.new（节选，注释为讲解补充）
priv const HIDDEN_ENV: [str; 4] = ["BLOOD_BROWSER_TOKEN=", "CREDENTIALS_DIRECTORY=", "NOTIFY_SOCKET=", "INVOCATION_ID="]
...
for e in std.sys.inherited_env() {
    let hide = false
    for h in HIDDEN_ENV { if e.starts_with(h) { hide = true } }
    // 只把过滤后的环境复制给页面进程，令牌不进入渲染器
    if !hide { env.push(e.clone()) }
}
```

### 选型：什么时候选它

读图目标：根据已知限制做第一轮筛选，而不是把“能跑”当成“适合”。

```mermaid
flowchart TD
  accTitle: 无头浏览器选型的第一轮筛选
  A([无头浏览器选型]):::entry --> B{需要音视频}:::core
  B -->|是| X[选 Chromium]:::warn
  B -->|否| C{追求极低内存}:::core
  C -->|是| D[Blood 浏览器]:::ok
  C -->|否| E{需要成熟兼容}:::core
  E -->|是| F[Chromium]:::warn
  E -->|否| G[Lightpanda]:::warn
```

项目自述的限制是：音视频不播放，重度 Web 应用可能较慢，未做安全审计，Windows 原生构建仍是实验性，完整 CLI 需要 WSL 或 Docker。CDP 文档还列出跨站 iframe 不提供独立 target、WebRTC/WebTransport 缺失、部分模拟能力被拒绝。

因此它更适合“页面以 DOM、文本和常规脚本为主，追求低内存与可嵌入”的抓取或自动化场景；需要完整媒体、广泛 Web 兼容或强安全审计时，成熟浏览器仍是默认选择。上面的分支是工程建议，不是项目给出的性能承诺；材料未说明它在具体重前端站点上的稳定收益。

### 排障：从状态码定位边界

读图目标：看到失败状态码后，先判断问题落在哪一层，再决定查网络、脚本还是 Worker 生命周期。

```mermaid
flowchart TD
  accTitle: 从 HTTP 状态码定位失败边界
  A([请求失败]):::entry --> B{HTTP 状态}:::core
  B -->|504| C[检查超时与脚本]:::warn
  B -->|502| D[检查网络或站点]:::warn
  B -->|422| E[检查选择器]:::warn
  B -->|500| F[检查 Worker 崩溃]:::danger
  C --> G[查看 metrics 与日志]:::core
  D --> G
  E --> G
  F --> G
  G --> H([定位下一步]):::ok
```

`fail_status` 把超时映射为 504，把 DNS、连接、TLS、代理、协议、结果过大与重定向过多映射为 502，把脚本错误与选择器缺失映射为 422，把 Worker 崩溃或内存超限映射为 500。`/metrics` 提供请求数、失败数与 Worker 统计，`/ready` 可判断当前是否还有可接单 Worker。

若 504 频繁出现，先看页面是否被同步脚本或等待条件拖住，再检查 `timeout_ms`；若 500 伴随 Worker 重启，检查内存上限与页面是否触发 trap；若 502 集中在某站点，先排除网络与 TLS，再检查代理、响应大小与重定向次数。

### 迁移对照表

下表把最值得复用的设计与新场景的调整点放在一起。每行都对应前文一个已经验证的约束。

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 页面不可信，不能持有宿主权限 | 执行层零能力，特权集中在 I/O 线程 | 若语言没有能力类型，改为独立进程加窄 RPC，并保留请求白名单与超时 | 静态检查或编译失败测试，加运行时拒绝私有地址测试 |
| DOM、样式与布局频繁变更 | Arena 加 `u32` 索引，版本号加变更日志，无法证明增量就全量 | 若对象生命周期复杂，改用代际索引或引用计数；保留全量回退 | 随机编辑后对比冷启动全量结果 |
| 页面会 trap、死循环或吃内存 | 独立页面组一进程，硬超时，按页数与 RSS 回收 | 若启动成本高，改线程或 WASM 隔离，但必须保留硬终止与资源上限 | 死循环页面之后的新请求仍成功 |
| 大量文本抓取不需要像素 | 按输出裁剪资源，reader 快路径 | 若需要视觉信息，保留布局但跳过绘制；同步维护 CSS 白名单 | 同一页面分别请求 HTML、Markdown、截图并对比 |
| 多个自动化协议并存 | 适配层共享目标模型，执行层协议无关 | 新协议只加适配器，保留来源校验与会话边界 | 跨协议并发打开、关闭与 Cookie 隔离测试 |

### 已知限制与简化条件

如果只做单租户、可信页面的内部抓取，可以简化很多：不需要 CDP 复用票据，不需要多上下文隔离，甚至可以把页面与 I/O 放在同一进程，只保留超时和输出裁剪。但一旦页面来自公网或模型可以操控页面，进程隔离、能力隔离与硬超时就不应省略。

| 已知限制 | 影响 | 接入建议 |
| --- | --- | --- |
| 音视频不播放 | 依赖媒体播放的页面无法完整验证 | 媒体场景改用完整浏览器 |
| 拦截机器人的站点同样拦截 | 抓取可能被 403 或验证码阻挡 | 尊重站点策略，准备授权通道 |
| 重度 Web 应用可能较慢 | 交互密集型页面延迟高 | 用真实页面集合做基准 |
| 未做安全审计 | 不可信页面风险高 | 只在隔离环境运行，限制来源与网络 |
| Windows 原生构建实验性 | 完整 CLI 需 WSL 或 Docker | 生产使用 Linux 容器或 macOS |
| 跨站 iframe 无独立 target | CDP 多进程隔离不完整 | 依赖该能力的测试需调整 |
| 缺少 WebRTC 与 WebTransport | 实时通信页面不可用 | 该类场景选 Chromium |

材料未说明这些限制在具体业务站点上的量化边界，接入前应使用自己的页面集合做回归。

## 参考来源

### 相关高星 GitHub 仓库

- [lightpanda-io/browser](https://github.com/lightpanda-io/browser)：另一个从零实现的无头浏览器，同样提供 CDP 与 MCP，适合对照“进程模型、资源占用与协议兼容”的取舍。
- [servo/servo](https://github.com/servo/servo)：Rust 编写的浏览器引擎，可用于对照多组件引擎的布局、渲染与嵌入边界。

### 相关深度文章与官方资料

- [Blood 语言官网](https://blood-lang.org)：解释 `needs`、能力与内存安全等语言特性，帮助理解本文“零权限引擎”为何能由编译器约束。
- [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/)：CDP 的官方协议参考，可用于对照 `Target`、`Browser` 与页面会话的职责。
- [Model Context Protocol 传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)：说明 stdio 与 Streamable HTTP 的会话、取消和来源校验规则，帮助理解 MCP 适配层的边界。
