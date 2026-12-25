---
slug: anthropics-sandbox-runtime-architecture
title: srt 源码导读：OS 隔离与代理策略双层边界
summary: 从 CLI 入口、SandboxManager 会话、平台隔离后端，到 HTTP/SOCKS 代理、TLS 终止、凭据哨兵与外部 decider，逐层拆解 anthropics/sandbox-runtime 的真实实现、运行链路与可迁移边界。
topics:
- open-source
tags:
- sandbox
- architecture
- runtime
- typescript
language: zh
status: published
access: free
published_at: 2026-12-23T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/anthropics/sandbox-runtime
  references:
  - https://deepwiki.com/anthropics/sandbox-runtime
  generated_at: 2026-12-25T04:30:28.127Z
---

# srt 源码导读：OS 隔离与代理策略双层边界

## 核心结论

- `srt` 不是容器运行时，而是宿主侧的**进程包装器**：它把文件系统规则翻译成 macOS Seatbelt、Linux bubblewrap 或 Windows 账户与 WFP 策略，再把网络流量引到宿主代理。
- 文件隔离与网络隔离必须同时存在。没有文件隔离，进程可以读取密钥；没有网络隔离，进程可以把读到的数据发出去。==两层边界缺一不可==。
- 策略的所有权集中在宿主进程：配置、代理端口、真实凭据、违规记录都在宿主侧；子进程只拿到包装后的命令、代理环境变量和哨兵值。
- 网络策略的强度取决于**可见性**：域名级策略可以处理不透明隧道，路径、请求头、请求体和凭据替换必须能解密并解析 HTTP。TLS 终止是显式打开的取舍，不是默认能力。
- 安全边界上的失败默认关闭：策略回调抛错、代理配置畸形、decider 超时、协议帧非法，都转为拒绝或关闭，不转为放行。
- 它降低 Agent 误操作和提示注入的风险，但不替代 VM 级多租户隔离。平台原生边界、允许域名过宽、Unix socket 授权和 Windows 令牌模型都有明确的剩余风险。

## 背景

```mermaid
classDiagram
  accTitle: sandbox-runtime 的定位与提供形态
  class N0["Claude Code bash 工具"]
  class N1["sandbox-runtime"]
  class N2["任意进程"]
  class N3["MCP server"]
  class N4["Agent 命令"]
  class N5["文件系统与网络限制"]
  class N6["CLI 与库 API"]
  class N7["srt proxy 模式"]
  N0 ..> N1 : 服务于
  N1 ..> N2 : 提供限制
  N1 ..> N3 : 提供限制
  N1 ..> N4 : 提供限制
  N1 ..> N5 : 施加限制
  N1 ..> N6 : 提供
  N1 ..> N7 : 提供
```

`anthropics/sandbox-runtime` 是 Anthropic 为 Claude Code 的 bash 工具开发的研究预览，目标是让任意进程、MCP server 或 Agent 命令在不启动容器的情况下获得文件系统和网络限制。仓库同时提供 CLI、库 API 与独立的 `srt proxy` 模式。本文基于提交 `47408b1` 与包版本 `0.0.84`。

本文聚焦 TypeScript 控制面、代理数据面与 Linux/macOS 主链路。Windows 的 `srt-win` Rust 内部和全部测试断言未逐函数核对，文中只描述公开接口、配置约束和文档明确说明的行为；没有实际运行仓库测试。未核对到的细节以“材料未说明”标注。

## 深入分析

| 阅读问题 | 对应章节 |
| --- | --- |
| 系统由哪些进程和边界组成 | 系统全景 |
| 每个组件如何工作、失败时谁接手 | 核心组件逐一拆解 |
| 类型和运行时检查各自保证什么 | 深入接口与实现 |
| 一次命令从启动到请求如何走完 | 核心运行链路 |
| 哪些设计值得迁移到自己项目 | 关键机制与设计取舍、实践建议与设计启示 |

## 系统全景

```mermaid
flowchart TD
  accTitle: 沙箱内命令的允许与拒绝
  N0["编码 Agent"]
  N1["npm 安装与测试命令"]
  N2["沙箱"]
  N3["系统调用"]
  N4["代理"]
  N5["允许操作"]
  N6["违规归因"]
  N0 -->|"执行"| N1
  N1 -->|"在沙箱中运行"| N2
  N2 -->|"检查文件访问"| N3
  N3 -->|"放行允许操作"| N5
  N3 -->|"拦截越界写入并归因"| N6
  N2 -->|"转发网络连接"| N4
  N4 -->|"放行 npm 与 GitHub"| N5
  N4 -->|"拒绝未允许连接并归因"| N6
```

一个典型用例是：开发者在仓库根目录让编码 Agent 执行 `npm install && npm test`。命令需要读取系统库、写入工作区和 `/tmp`、访问 npm 与 GitHub；不能读取 `~/.ssh`、`~/.aws`，不能把宿主环境中的 `GITHUB_TOKEN` 带出沙箱。期望结果是允许的操作成功，越界写入被系统调用拦截，未被允许的连接在代理处失败，违规能归因到这次命令。

```mermaid
flowchart TD
  accTitle: srt 宿主进程与受限命令的组件全景
  subgraph Host[宿主进程]
    Caller([CLI 或嵌入宿主]):::entry
    Manager[[SandboxManager]]:::core
    Proxy[代理前端]:::core
    Rules[规则判定]:::core
    Mask[(凭据注册表)]:::store
    Backend[平台隔离后端]:::core
  end
  subgraph Sandbox[受限进程树]
    Child([沙箱命令树]):::entry
  end
  Upstream[上游网络]:::external
  Caller --> Manager
  Manager --> Backend
  Manager --> Proxy
  Manager --> Rules
  Manager --> Mask
  Proxy --> Rules
  Proxy --> Mask
  Backend --> Child
  Child -->|代理流量| Proxy
  Proxy --> Upstream
```

这张图的分层依据不是目录，而是“谁有权看到什么状态”。`SandboxManager` 与代理都在宿主进程内，普通模式下不是一个独立 daemon；受限命令及其子进程构成另一条 OS 进程边界。文件规则由内核在系统调用和挂载层执行，网络规则由宿主代理在连接与请求层执行，真实凭据只存在于宿主的 `SentinelRegistry`。

| 子系统 | 组件与入口 | 调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 入口与配置 | CLI、配置加载器 | 终端用户 | argv、设置文件 → 包装后的命令或退出码 | 无跨命令状态 | `src/cli.ts` 的 `main`、`src/utils/config-loader.ts` |
| 会话与命令包装 | `SandboxManager` | CLI、库调用方 | 配置、命令 → shell 串、argv/env 或进程句柄 | 配置、代理、桥接、代际、注册表 | `src/sandbox/sandbox-manager.ts` |
| 平台隔离 | macOS/Linux/Windows 后端 | 管理器 | 策略中间表示、命令 → OS 原语与启动参数 | Seatbelt 配置、bwrap 挂载、ACL/WFP | `macos-sandbox-utils.ts`、`linux-sandbox-utils.ts`、`windows-sandbox-utils.ts` |
| 代理前端与 TLS | mux、HTTP、SOCKS、TLS 终止 | 受限进程树 | TCP 或 Unix socket 上的流量 → 允许、拒绝、隧道或响应 | 监听器、CA、隧道槽位 | `mux-proxy.ts`、`http-proxy.ts`、`socks-proxy.ts`、`tls-terminate-proxy.ts` |
| 策略判定 | 网络规则、请求过滤、解析地址守卫 | 代理 | 主机、端口、请求 → allow、deny、ask 或拒绝原因 | 配置与回调，无持久状态 | `network-rules.ts`、`request-filter.ts`、`resolved-address-guard.ts` |
| 凭据保护 | 环境变量遮罩、文件遮罩、哨兵注册表 | 管理器、代理 | 宿主变量或文件 → 哨兵；出站请求 → 真实值 | 内存映射、临时假文件目录 | `credential-mask-env.ts`、`credential-sentinel.ts`、`body-substitution.ts` |
| 违规与监控 | `SandboxViolationStore`、平台监控器 | 代理、Seatbelt、seccomp | 事件 → 有界尾部、订阅与按命令查询 | 最近 100 条与累计计数 | `sandbox-violation-store.ts`、`linux-violation-monitor.ts` |
| 独立代理 | `proxy-only`、decider 客户端 | 外部工作负载宿主 | 继承 fd、HTTP 请求 → 外部 decider 的 verdict | 监听器、decider 流、请求/响应等待表 | `proxy-only.ts`、`decider-client.ts`、`docs/srt-proxy.md` |

职责边界按“执行原语”而不是按功能页面划分。文件路径语义依赖内核的挂载、权限和系统调用过滤；请求路径语义依赖代理解析 HTTP 和 TLS；凭据替换依赖“真实值只在出口出现”。把这些职责合并到一侧，会直接丢掉某一类状态。

```mermaid
flowchart TD
  accTitle: 合并隔离边界会丢失什么
  A([文件规则放代理]):::danger --> B[管不到已打开文件]:::danger
  C([网络规则放内核]):::danger --> D[只能按端口放行]:::danger
  E([真实凭据放子进程]):::danger --> F[一次读取即泄露]:::danger
```

文件规则必须在内核看到每次 `open`、`rename`、`mount` 时执行；代理只看见网络流，无法撤销已打开的文件描述符。网络规则需要解析主机、路径、方法和头部，操作系统防火墙通常只能按地址和端口粗粒度放行。真实凭据一旦进入子进程，任何读取、转储或子进程继承都可能把它带走，因此只能在宿主代理的出口短暂还原。

所以 ==宿主进程是策略与真实凭据的唯一归属地==，子进程只接收执行描述。`SandboxManager` 做编排，平台后端落实文件边界，代理落实网络边界，注册表保管秘密。合并这些边界会让一侧获得它本不应看到的状态，也会让失败恢复失去明确的负责方。

## 核心组件逐一拆解

### 2.1 控制面：入口、会话与平台后端

控制面负责把用户配置变成一条可执行的启动描述，并管理代理、桥接和会话状态。它不解析网络请求，也不决定单个文件是否可写；这些工作交给数据面和 OS 原语。

#### 2.1.1 入口与配置

**用途与边界**：CLI 解析参数、加载 JSON 配置、校验 schema，再调用管理器和平台包装。配置加载器只负责“这份文件能否成为配置”，不解释规则含义。库调用方通常绕过 CLI，但仍使用同一个 schema 与 `SandboxManager.initialize`。

| 用法 | 触发条件 | 调用入口 | 输入与输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 默认配置 | `~/.srt-settings.json` 不存在 | `srt npm test` | 内建空 allowlist、空写白名单 | 使用默认策略继续 |
| 显式配置 | `--settings` 指向文件 | `srt --settings ./srt.json npm test` | 文件 → 校验后的配置 | 缺失、空、不可读、无效都拒绝启动 |
| 配置热更新 | 传入 `--control-fd 3` | 宿主向 fd 写 JSON 行 | 完整配置 → `updateConfig` | 无效行报错并保留旧配置；早期通道故障终止命令 |

```mermaid
flowchart TD
  accTitle: 配置加载何时使用默认值
  A([启动 srt]):::entry --> B{默认文件存在}:::core
  B -->|是| C[读取并校验]:::core
  B -->|否| D{显式指定路径}:::core
  D -->|是| E[拒绝启动]:::danger
  D -->|否| F[使用内建默认]:::ok
  C --> G{校验通过}:::core
  G -->|是| H[初始化沙箱]:::ok
  G -->|否| E
```

加载结果不是简单布尔值，而是“成功、缺失、空、不可读、无效”的判别联合。CLI 只把“默认路径缺失”当作使用内建默认的请求；一旦用户显式指定路径，缺失和空文件都必须拒绝。否则一个被截断的配置会被当成“没有规则”，连同 `denyRead` 和凭据规则一起消失。

`--control-fd` 在初始化前打开、初始化完成后才开始读取。这样宿主在初始化期间写入的更新会留在管道中，不会被初始配置覆盖；通道从未交付过更新就报错时，命令不会带着一个已死的更新通道继续运行。

以下为 `src/utils/config-loader.ts` 中 `loadConfig` 的节选，注释为讲解补充：

```ts
// 读取失败先分类，避免“不可读”和“不存在”走同一个回退分支
try {
  content = fs.readFileSync(filePath, 'utf-8')
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOENT') return { kind: 'missing' }
  return {
    kind: 'unreadable',
    reason: `${filePath} could not be read (${code ?? String(error)}).`,
  }
}

if (content.trim() === '') return { kind: 'empty' }

let parsed: unknown
try {
  parsed = JSON.parse(content)
} catch (error) {
  return {
    kind: 'invalid',
    reason: `${filePath} is not valid JSON: ${(error as Error).message}`,
  }
}

const result = SandboxRuntimeConfigSchema.safeParse(parsed)
if (!result.success) {
  const issues = result.error.issues
    .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ')
  return { kind: 'invalid', reason: `${filePath} does not hold a valid config — ${issues}` }
}
return { kind: 'ok', config: result.data }
```

::principle[显式设置文件缺失时必须拒绝启动，而不是回退到默认策略]

**设计与实践**

| 项 | 内容 |
| --- | --- |
| 核心设计与不变量 | 加载器用判别联合保留失败类别；==只有默认文件缺失才使用内建默认值==；显式路径、空文件、不可读和 schema 失败都在初始化前终止。 |
| 可迁移实践 | 适用：配置本身就是安全边界的 CLI。代价：多一条错误路径和对应测试；更简单：返回 `null` 后回退默认；最小契约：区分 `missing` 与 `invalid`，错误信息带来源路径；边界测试：`srt --settings /nonexistent echo hi` 必须退出 1 且不启动命令，默认文件缺失则可运行。 |

#### 2.1.2 SandboxManager 会话与命令包装

**用途与边界**：`SandboxManager` 把配置、代理、平台桥接、违规存储和凭据注册表聚成一个会话，并提供初始化、包装、更新、清理和 `reset`。它不直接执行命令，而是返回启动描述，让调用方决定如何 `spawn`。这使 Unix 与 Windows 能保持不同的 shell 语义。

| 用法 | 触发条件 | 调用入口 | 输入与输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| Unix 包装 | macOS/Linux 命令 | `wrapWithSandbox` | 命令与可选覆盖 → shell 字符串 | 平台不支持时抛错 |
| Windows 包装 | `srt-win` 后端 | `wrapWithSandboxArgv` | 命令 → `{ argv, env }` | 调用 `wrapWithSandbox` 直接报错 |
| MXC 启动 | `windows.backend === 'mxc'` | `spawnSandboxed` | 命令与选项 → `SandboxedProcess` | 不支持或策略无法映射时拒绝 |

```mermaid
flowchart TD
  accTitle: 三种调用入口如何生成启动描述
  A([调用方]):::entry --> B{平台与后端}:::core
  B -->|Unix| C[[wrapWithSandbox]]:::core
  B -->|srt-win| D[[wrapWithSandboxArgv]]:::core
  B -->|MXC| E[[spawnSandboxed]]:::core
  C --> F[/shell 命令/]:::entry
  D --> G[/argv 与 env/]:::entry
  E --> H([进程句柄]):::ok
```

Unix 路径返回 shell 字符串，调用方用 `shell: true` 启动；Windows 的 `srt-win` 路径返回 argv 和 env，必须用 `shell: false`，否则命令字节会经过宿主 shell。MXC 由 SDK 自己创建进程，返回 `SandboxedProcess`，因此没有 argv 描述可交给宿主。三条路径共用同一份配置和平台选择，但启动责任不同。

```mermaid
stateDiagram-v2
  accTitle: 命令结束与会话结束的清理边界
  state "命令执行中" as N0
  state "命令已结束" as N1
  state "命令挂载点已清理" as N2
  state "会话进行中" as N3
  state "会话已结束" as N4
  state "共享代理已关闭" as N5
  state "桥接与 CA 已释放" as N6
  state "凭据与 ACL 已释放" as N7
  N0 --> N1 : 命令结束
  N1 --> N2 : 仅清理挂载点
  N3 --> N4 : 会话结束
  N4 --> N5 : 关闭
  N4 --> N6 : 释放
  N4 --> N7 : 释放
```

`wrapWithSandbox` 只做包装，不拥有子进程生命周期；`cleanupAfterCommand` 负责删除 Linux bwrap 为不存在的 deny 路径创建的临时挂载点。管理器的 `reset` 则释放代理、桥接、CA、凭据注册表和平台 ACL 等会话资源。区分“命令结束”与“会话结束”很重要：命令结束只清理该命令的挂载点，会话结束才关闭共享代理。

以下为 `src/cli.ts` 中 `main` 的 spawn 分支节选，注释为讲解补充：

```ts
if (
  process.platform === 'win32' &&
  SandboxManager.getWindowsBackend?.()?.backend === 'mxc'
) {
  const proc = await SandboxManager.spawnSandboxed(command)
  // MXC 自己创建进程，宿主只转发 stdio 并等待退出
  proc.stdout?.pipe(process.stdout, { end: false })
  proc.stderr?.pipe(process.stderr, { end: false })
} else if (process.platform === 'win32') {
  const { argv, env } =
    await SandboxManager.wrapWithSandboxArgv(command)
  // shell:false 是边界：命令字节不会交给宿主 shell 重新解析
  spawn(argv[0], argv.slice(1), {
    shell: false,
    stdio: 'inherit',
    env,
  })
} else {
  const sandboxedCommand = await SandboxManager.wrapWithSandbox(command)
  // Unix 的包装结果本来就是 shell 字符串，调用方显式选择 shell
  spawn(sandboxedCommand, {
    shell: true,
    stdio: sandboxedStdio(controlFd),
  })
}
```

**设计与实践**

| 项 | 内容 |
| --- | --- |
| 核心设计与不变量 | 管理器返回启动描述而非偷偷执行；==Windows 普通后端必须保留 `shell:false`==；一次包装只采纳一份配置快照，检测到变化就重试；命令结束与会话结束分别清理。 |
| 可迁移实践 | 适用：需要跨平台或嵌入宿主程序的命令包装。代价：调用方要处理三种返回形态；更简单：统一返回 shell 字符串；最小契约：明确 shell 语义、启动描述和清理归属；边界测试：在 Windows 包装含 `&`、引号或管道的命令，确认真实宿主 shell 未执行它。 |

#### 2.1.3 平台隔离后端

```mermaid
flowchart TD
  accTitle: 策略到平台隔离原语的翻译
  N0["路径策略"]
  N1["网络策略"]
  N2["凭据策略"]
  N3["平台后端"]
  N4["Seatbelt 配置"]
  N5["bwrap 参数与 seccomp"]
  N6["srt-sandbox 与 ACL"]
  N7["WFP 与 MXC SDK"]
  N0 -->|"输入路径策略"| N3
  N1 -->|"输入网络策略"| N3
  N2 -->|"输入凭据策略"| N3
  N3 -->|"生成并交给 sandbox-exec"| N4
  N3 -->|"生成参数、挂载与过滤器"| N5
  N3 -->|"使用账户与 ACL"| N6
  N3 -->|"使用 WFP 或 MXC"| N7
```

**用途与边界**：平台后端把路径、网络和凭据策略翻译成 OS 能执行的原语。它不理解“为什么拒绝”，只负责让内核或平台服务在运行时拒绝。macOS 生成 Seatbelt 配置交给 `sandbox-exec`；Linux 生成 bwrap 参数、挂载和 seccomp 过滤器；Windows 用 `srt-sandbox` 账户、ACL、WFP，或实验性的 MXC SDK。

| 用法 | 触发条件 | 调用入口 | 输入与输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| macOS | `sandbox-exec` 可用 | macOS 包装器 | 路径与网络策略 → SBPL 配置与命令 | 生成或编译失败时包装失败 |
| Linux | bwrap 与 socat 可用 | Linux 包装器 | 路径策略 → bwrap 参数、Unix socket 中继、seccomp | 缺 bwrap 或 socat 报依赖错误；缺 seccomp 警告 Unix socket 不受限 |
| Windows `srt-win` | 账户与 WFP 已安装 | Windows 包装器 | 路径与网络策略 → argv、ACL、WFP 过滤 | 不支持的逐命令读写覆盖直接拒绝 |
| Windows MXC | 已选择 MXC 后端 | `spawnSandboxed` | 策略请求 → SDK 进程句柄 | 无法忠实映射的配置拒绝 |

```mermaid
flowchart TD
  accTitle: 平台隔离后端如何落实同一策略
  A([策略与命令]):::entry --> B{目标平台}:::core
  B -->|macOS| C[Seatbelt 配置]:::core
  B -->|Linux| D[bwrap 与 socat]:::core
  B -->|Windows| E{后端选择}:::core
  E -->|srt-win| F[ACL 与 WFP]:::core
  E -->|MXC| G[SDK 启动]:::core
  C --> H([受限进程]):::ok
  D --> H
  F --> H
  G --> H
```

Linux 的边界最依赖组合原语：bwrap 用 `--unshare-net` 创建没有外部网卡的命名空间，网络只能通过绑定进命名空间的 Unix socket 到宿主代理；`socat` 在宿主侧监听 Unix socket 并转发到 HTTP/SOCKS 端口，沙箱内再启动一个中继，让只认识 `localhost:3128` 和 `localhost:1080` 的工具能工作。文件写入则通过只读或读写 bind mount、临时挂载和强制 deny 路径实现。

```mermaid
flowchart TD
  accTitle: 平台隔离策略如何执行
  N0["Seatbelt配置"]
  N1["localhost端口"]
  N2["内核"]
  N3["srt-sandbox账户"]
  N4["WFP过滤"]
  N5["宿主策略"]
  N0 -->|"只放行到该端口"| N1
  N0 -->|"其他出站由内核拒绝"| N2
  N3 -->|"过滤其发起的连接"| N4
  N5 -->|"生成Seatbelt策略"| N0
  N5 -->|"生成WFP策略"| N4
```

macOS 的网络路径不同：Seatbelt 配置只放行到代理监听的 localhost 端口，其他出站连接由内核拒绝。Windows 则把限制放在账户和网络过滤层：WFP 过滤以 `srt-sandbox` 账户发起的连接，环境变量只是告诉工具代理在哪里，不是安全边界。平台之间的共同点是“策略由宿主生成，执行由 OS 完成”；不同点是可观察的失败和清理责任。

以下为 `src/sandbox/linux-sandbox-utils.ts` 中 `initializeLinuxNetworkBridge` 的节选，注释为讲解补充：

```ts
const httpSocketPath = join(tmpdir(), `claude-http-${socketId}.sock`)
// 宿主侧桥：Unix socket 进，TCP 到本机代理出
const httpSocatArgs = [
  `UNIX-LISTEN:${httpSocketPath},fork,reuseaddr`,
  `TCP:localhost:${httpProxyPort},keepalive,keepidle=10,keepintvl=5,keepcnt=3`,
]
const httpBridgeProcess = spawn(socat, httpSocatArgs, { stdio: 'ignore' })

// 同一端口复用桥；只有 HTTP 与 SOCKS 端口不同才再启动一条
if (socksProxyPort === httpProxyPort) {
  socksBridgeProcess = httpBridgeProcess
  socksSockPath = httpSocketPath
} else {
  const socksSocatArgs = [
    `UNIX-LISTEN:${socksSocketPath},fork,reuseaddr`,
    `TCP:localhost:${socksProxyPort},keepalive,keepidle=10,keepintvl=5,keepcnt=3`,
  ]
  socksBridgeProcess = spawn(socat, socksSocatArgs, { stdio: 'ignore' })
}
```

::warning[Linux 上 seccomp 不可用时，Unix socket 创建限制会失效并给出警告；这不是等价的安全边界]

**设计与实践**

| 项 | 内容 |
| --- | --- |
| 核心设计与不变量 | 高层策略只生成一次，由平台后端分别落实；==Linux 网络命名空间里没有直连外网，只能经桥到宿主代理==；能力缺失要显式失败或警告，不能静默降级。 |
| 可迁移实践 | 适用：同一产品要支持多个 OS 或多套隔离原语。代价：平台差异和测试矩阵显著增加；更简单：只支持一个 OS；最小契约：策略中间表示、后端能力查询、失败原因；边界测试：禁用 Linux seccomp 时应出现可见警告；MXC 配 `filesystem.disabled` 应拒绝而不是近似放行。 |

**设计与实践：控制面**

| 项 | 内容 |
| --- | --- |
| 分工与共同保证 | CLI 负责校验和启动，管理器负责会话与并发，平台后端负责翻译成 OS 原语。共同保证：策略在命令启动前定型，初始化失败会清理共享状态，命令退出和会话退出各走各的清理路径。 |
| 设计理念与取舍 | 把安全策略放在宿主、把执行交给 OS；代价是多一层控制面和平台分支，换来可取消、可重试、可嵌入和跨平台。 |
| 可迁移实践 | 适用：长驻宿主为多个任务创建受限进程。代价：单飞与代际逻辑容易写错；更简单：每个任务独立进程；最小契约：相同初始化可共享，冲突参数拒绝，取消可验证；边界测试：A 参数初始化尚未完成时发起 B 参数初始化，B 抛冲突而 A 继续；`reset` 后旧初始化不得落地。 |

### 2.2 网络面：代理前端与策略判定

网络面负责把受限进程的连接引到宿主，并在连接层或请求层作出决定。它包含两套接口：代理前端处理协议与隧道，规则引擎只回答“这个主机或这个请求能不能走”。

#### 2.2.1 代理前端与 TLS 终止

```mermaid
sequenceDiagram
  accTitle: 代理前端如何分流并终止TLS
  participant N0 as "mux-proxy.ts"
  participant N1 as "HTTP代理"
  participant N2 as "SOCKS5代理"
  participant N3 as "TLS终止模块"
  participant N4 as "上游TLS"
  participant N5 as "规则"
  N0 ->> N1 : 按首字节分流HTTP
  N0 ->> N2 : 其余TCP走SOCKS5
  N1 ->> N3 : CONNECT可选TLS终止
  N3 ->> N4 : 校验证书并重连
  N3 ->> N5 : 送到规则
```

**用途与边界**：`mux-proxy.ts` 用一个监听端口按首字节分流 HTTP 与 SOCKS；HTTP 代理处理明文 HTTP、CONNECT 和可选的 TLS 终止，SOCKS5 代理处理其他 TCP。TLS 终止模块在 CONNECT 的同一 socket 上完成握手、签发叶证书、解析 HTTP 并重新建立经过证书校验的上游 TLS。它不负责决定主机是否允许，只负责把请求送到规则或上游。

| 用法 | 触发条件 | 调用入口 | 输入与输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 明文 HTTP | 客户端发绝对 URI 请求 | HTTP 代理 | 请求 → 规则判定、响应或转发 | 格式错误返回 400；规则拒绝返回 403 |
| CONNECT | 客户端发 CONNECT | HTTP 代理 | `host:port` → 连接判定、隧道或 TLS 终止 | 未授权返回 403；认证失败返回 407 |
| SOCKS5 | 客户端发 `0x04` 或 `0x05` | SOCKS 处理 | 握手与目标 → 连接判定、隧道 | 过滤失败返回 SOCKS 拒绝 |
| TLS 终止 | 开启 `network.tlsTerminate` | HTTP 代理 → TLS 终止模块 | CONNECT + ClientHello → 解密请求、过滤、上游 TLS | 超过槽位返回 503；握手超时关闭；非 TLS 按配置拒绝或透传 |

```mermaid
flowchart TD
  accTitle: 单端口如何区分 SOCKS 与 HTTP
  A([客户端连接]):::entry --> B[读取首字节]:::core
  B --> C{首字节类型}:::core
  C -->|4 或 5| D[进入 SOCKS]:::core
  C -->|其他| E[进入 HTTP]:::core
  D --> F([SOCKS 判定]):::core
  E --> G([CONNECT 或请求]):::core
```

`mux` 只用第一个字节分流：SOCKS4 与 SOCKS5 分别以 `0x04`、`0x05` 开头，HTTP 方法以 ASCII 大写字母开头，TLS ClientHello 以 `0x16` 开头，三者不重叠。它不能假设“非 SOCKS 就是明文 HTTP”：CONNECT 之后仍可能是 TLS，也可能是 SSH 等非 TLS 字节流；后者是否允许由 `refuseOpaqueTunnels` 和 TLS 终止配置决定。

```mermaid
flowchart TD
  accTitle: 连接判定后如何选择路由
  N0["HTTP代理"]
  N1["TLS终止"]
  N2["外部MITM socket"]
  N3["父代理"]
  N4["直连"]
  N5["规范化主机名"]
  N6["叶证书"]
  N7["底层密钥"]
  N0 -->|"CONNECT通过后复用"| N5
  N5 -->|"路由到TLS终止"| N1
  N5 -->|"路由到外部MITM"| N2
  N5 -->|"路由到父代理"| N3
  N5 -->|"路由到直连"| N4
  N1 -->|"默认每主机签发"| N6
  N6 -->|"使用共享底层密钥"| N7
```

HTTP 代理在 CONNECT 通过连接判定后才决定路由：TLS 终止、外部 MITM socket、父代理或直连。每种路由都要复用同一个规范化后的主机名，避免 `api.example.com.` 通过 allowlist 检查后在路由阶段被当成另一个名字。TLS 终止默认每主机签发叶证书，叶证书使用的底层密钥共享，避免为每个连接生成 RSA 密钥的开销。

以下为 `src/sandbox/mux-proxy.ts` 中 `createMuxProxyServer` 的连接处理节选，注释为讲解补充：

```ts
const timer = setTimeout(() => {
  // 首字节超时：防止连上后不发数据的客户端长期占用连接
  client.destroy()
}, firstByteTimeoutMs)

client.once('readable', () => {
  clearTimeout(timer)
  const peek = client.read(1) as Buffer | null
  if (!peek || peek.length === 0) {
    client.destroy()
    return
  }
  // 把窥探的字节放回，SOCKS 状态机必须看到完整握手
  client.unshift(peek)

  if (SOCKS_FIRST_BYTES.has(peek[0]!)) {
    opts.handleSocksConnection(client)
  } else {
    dispatchHttp(client)
  }
})
```

::warning[不终止 TLS 的 CONNECT 与 SOCKS 都是不透明隧道，代理只能看到目标主机和端口，看不到其中的 HTTP 路径与请求头]

**设计与实践**

| 项 | 内容 |
| --- | --- |
| 核心设计与不变量 | 一个入口按首字节分流；==不透明隧道只做连接级判定，绝不宣称能做请求级过滤==；TLS 终止由配置显式打开，非 TLS 流按 `refuseOpaqueTunnels` 拒绝或透传；TLS 槽位、握手期限和缓冲预算都有上限。 |
| 可迁移实践 | 适用：需要单端口承接多种代理协议的网关。代价：协议首字节假设、超时和 TLS 资源管理；更简单：HTTP 与 SOCKS 分端口；最小契约：首字节不重叠、首字节超时、TLS 终止开关和资源上限；边界测试：发送 `0x05` 应进入 SOCKS，发送 `GET` 应进入 HTTP；连接后 10 秒不发字节应被关闭。 |

#### 2.2.2 规则引擎：连接层与请求层

```mermaid
flowchart TD
  accTitle: 规则引擎的职责边界是什么
  N0["network-rules.ts"]
  N1["request-filter.ts"]
  N2["resolved-address守卫"]
  N3["规则引擎"]
  N4["规范化目标"]
  N5["判定结果"]
  N0 -->|"处理主机路径规则"| N3
  N1 -->|"定义逐请求回调"| N3
  N2 -->|"约束直连拨号地址"| N3
  N4 -->|"输入规范化目标"| N3
  N3 -->|"返回允许拒绝询问或无法判断"| N5
```

**用途与边界**：`network-rules.ts` 处理主机和路径规则，`request-filter.ts` 定义库调用方的逐请求回调，`resolved-address-guard.ts` 约束直连时实际拨号的地址。规则引擎不监听端口、不管理隧道；它只接收已经规范化的目标，返回允许、拒绝、询问或“无法在不可见连接上判断”。

| 用法 | 触发条件 | 调用入口 | 输入与输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 域名名单 | 每次 CONNECT 或 SOCKS 连接 | `filterNetworkRequest` | 规范主机、端口 → 允许或拒绝 | 空 allowlist 且无回调时拒绝 |
| 连接规则 | 配置了 `network.allowRead` 等规则 | `judgeConnection` | 主机、端口、可见性 → 字符串或布尔 | 需要读取请求但连接不可见时拒绝 |
| 请求规则 | HTTP 已解析或 TLS 已终止 | `refusalOfRequest` | Request、目标与路径 → 拒绝原因 | 路径歧义、回调异常、条件失败都拒绝 |
| 库回调 | `network.filterRequest` | `decideAndRespond` | `Request`、`RequestInfo` → `RequestDecision` | 抛错、畸形决策、明文设置头都拒绝 |

```mermaid
flowchart TD
  accTitle: 连接规则与请求规则的分工
  A([目标连接]):::entry --> B{域名拒绝}:::core
  B -->|命中| X([拒绝]):::danger
  B -->|未命中| C{连接规则}:::core
  C -->|拒绝| X
  C -->|通过| D{请求可见}:::core
  D -->|可见| F[[请求规则]]:::core
  D -->|不可见| E{默认放行链}:::core
  F -->|拒绝| X
  F -->|通过| E
  E -->|允许| G([放行]):::ok
  E -->|拒绝| X
```

判定顺序是拒绝优先。`deniedDomains` 先于一切；连接规则中的 deny 先于 all​ow，ask 先于 allow；通过后再看 `allowedDomains`、库回调、逐命令 allowlist 和询问回调。`verdictOnRequest` 中，路径规则先判 deny，再判 ask，最后才允许；条件回调抛错或路径无法唯一解析时直接拒绝。

另有一条独立的“可见性”门槛：如果某主机有路径级 deny、ask 或 allow 规则，那么连接层必须能够读取请求。`judgeConnection` 会在 `sight === 'unread'` 且规则需要读取时拒绝，并在不可见隧道上拒绝只针对部分路径的 deny。这样策略不会在一个它看不见内容的隧道上错误地“放行”。

以下为 `src/sandbox/network-rules.ts` 中 `verdictOnRequest` 的节选，注释为讲解补充：

```ts
const applying = (list: HostRule[]): HostRule[] =>
  list.filter(rule => matches(rule) && !rule.unless.some(matches))

try {
  const deny = applying(rules.deny)
  const ask = applying(rules.ask.filter(rule => !isForWholeHost(rule)))
  const allow = applying(rules.allow)

  // 拒绝先于询问，询问先于允许；任何异常都落到 deny
  if (deny[0]) return { action: 'deny', reason: deny[0].reason ?? DENIED }
  if (ask[0]) return { action: 'ask', rules: ask }
  return {
    action: allow[0] || rules.allow.length === 0 ? 'allow' : 'unlisted',
  }
} catch {
  return { action: 'deny', reason: "a network rule's condition failed" }
}
```

::principle[拒绝高于询问，询问高于允许；策略无法判断时按拒绝处理]

**设计与实践**

| 项 | 内容 |
| --- | --- |
| 核心设计与不变量 | 主机先规范化，拒绝先于询问，询问先于允许；==需要读取请求的规则在不可见连接上拒绝==；回调异常、畸形决策和歧义请求目标都 fail closed。 |
| 可迁移实践 | 适用：需要同时支持 L4 与 L7 策略的代理。代价：规则优先级、可见性标记和歧义路径处理复杂；更简单：只做域名 allowlist；最小契约：规范化主机、明确 ask/deny 优先级、回调异常转拒绝；边界测试：对 `CONNECT host:443` 配置路径 deny 且未终止 TLS，应拒绝；终止 TLS 后同一连接应进入请求规则。 |

**设计与实践：网络面**

| 项 | 内容 |
| --- | --- |
| 分工与共同保证 | mux 决定协议入口，HTTP/SOCKS 代理决定路由与隧道，规则引擎决定连接和请求，地址守卫约束直连拨号。共同保证：先判定后拨号，不可见流量不放行内容规则，拒绝响应先于连接销毁。 |
| 设计理念与取舍 | 用可见性换兼容性：不透明隧道让 SSH 等协议可用，但请求级策略必须显式终止 TLS；代价是 CA 信任、mTLS 排除和资源预算。 |
| 可迁移实践 | 适用：需要分层处理 L4 与 L7 的网关。代价：两套判定接口和可见性元数据；更简单：全量 MITM；最小契约：连接层与请求层分别 fail closed，且不在隐藏流量上宣称内容策略；边界测试：开启 `refuseOpaqueTunnels` 后 SSH CONNECT 应被关闭；未开启时，路径规则不得被当成已执行。 |

### 2.3 数据保护面：凭据与违规

数据保护面把真实秘密和审计元数据留在宿主侧。凭据模块在包装时生成哨兵并在出口还原，违规模块把代理、Seatbelt 与 seccomp 的事件汇入有界存储。

#### 2.3.1 凭据遮罩与出站替换

```mermaid
flowchart TD
  accTitle: 凭据遮罩如何还原真实值
  N0["credentials.envVars"]
  N1["哨兵或结构化假值"]
  N2["代理"]
  N3["真实值"]
  N0 -->|"mask 替换"| N1
  N1 -->|"传入哨兵"| N2
  N2 -->|"injectHosts 覆盖时替换回"| N3
```

**用途与边界**：`credentials.envVars` 支持 `deny` 与 `mask`；`mask` 把真实值换成哨兵或结构化假值，代理只在 `injectHosts` 覆盖的目标主机上把哨兵替换回真实值。`credentials.files` 在 Linux 上可以绑定假文件，在 macOS 和 Windows 降级为拒绝读取。AWS SigV4 因为签名依赖真实密钥，需要额外的配对注册和重签名。该模块不决定主机是否允许访问，主机规则仍由网络面执行。

| 用法 | 触发条件 | 调用入口 | 输入与输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 环境变量 mask | 宿主环境存在变量 | `buildMaskedEnvVars` | 真实值 → 哨兵和 `setEnvVars` | 结构化提取未命中时按 `warn`、`deny`、`error` 处理 |
| 文件 mask | `credentials.files` 配置 | `buildMaskedFileBinds` | 真实文件 → 临时假文件，Linux 绑定 | macOS/Windows 降级为拒绝；提取失败可拒绝 |
| 请求头替换 | 出站请求含哨兵 | `substituteInHeaders` | 目标主机匹配 → 真实值 | 主机不匹配时保留哨兵 |
| 请求体替换 | 出站请求体含哨兵 | `createBodySubstitutionTransform` | 流式字节 → 替换后的流 | 压缩体跳过，哨兵到达上游导致认证失败而非泄露 |
| SigV4 重签 | 请求签名引用假访问密钥 | `buildSigv4Planner` | 假签名 → 真实签名 | 无法重签的签名形态按策略拒绝或透传 |

```mermaid
flowchart TD
  accTitle: 真实凭据何时离开宿主
  A[(真实环境变量)]:::store --> B[包装时生成哨兵]:::core
  B --> C([子进程只看到哨兵]):::entry
  C --> D[请求携带哨兵]:::entry
  D --> E{目标主机匹配}:::core
  E -->|匹配| F[替换真实值]:::ok
  E -->|不匹配| G[保留哨兵]:::warn
  F --> H[上游服务]:::external
  G --> H
```

真实值只保存在宿主的 `SentinelRegistry` 内存映射中；子进程看到 `fake_value_<uuid>`，长度尽量与真实值一致，以保持 `Content-Length` 不变。代理不按固定头名查找，而是扫描所有头值；每个凭据带自己的 `injectHosts`，所以凭据 A 的哨兵不能借凭据 B 的白名单主机“洗”出去。

请求体替换按字节扫描，不解析 JSON、表单或 multipart。为了跨 chunk 找到完整哨兵，转换器保留最后 `maxSentinelLength - 1` 个字节，直到下一次输入或流结束。如果体被压缩或编码，扫描看不到明文，模块选择跳过：结果是假值到达上游、认证失败，而不是真实值泄露。

以下为 `src/sandbox/body-substitution.ts` 中 `createBodySubstitutionTransform` 的节选，注释为讲解补充：

```ts
const maxLen = Math.max(...pairs.map(p => p.sentinel.length))
let carry: Buffer | undefined

return new Transform({
  transform(chunk: Buffer | string, encoding, callback) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
    const work = carry?.length ? Buffer.concat([carry, buf]) : buf
    const { out, tail } = substitute(work, pairs, maxLen)
    // 尾部可能是被 chunk 截断的哨兵前缀，留到下一次输入再判断
    carry = tail
    callback(null, out)
  },
  flush(callback) {
    // 扫描循环停止时 carry 不可能包含完整哨兵，直接原样写出
    callback(null, carry?.length ? carry : undefined)
  },
})
```

::warning[凭据 mask 默认要求 TLS 终止，真实值只应发往经过证书校验的上游；`allowPlaintextInject` 是显式降级开关]

**设计与实践**

| 项 | 内容 |
| --- | --- |
| 核心设计与不变量 | ==真实值只在宿主内存中，子进程只拿哨兵==；替换按每个凭据的 `injectHosts` 逐主机判断；请求体替换跨 chunk 保持边界，且失败方向是“假值到达”而不是“真实值泄露”。 |
| 可迁移实践 | 适用：需要让不可信进程调用外部 API，但不想把长期密钥交给它。代价：TLS 终止、运行时兼容性和请求体扫描成本；更简单：直接 `deny` 或 unset 变量；最小契约：哨兵不可猜测、按主机映射、流式替换 fail-safe、重置时清理；边界测试：把 A 主机的哨兵发往 B 主机，B 上游应收到哨兵；把哨兵切在两个 chunk 边界，仍应完整替换。 |

#### 2.3.2 违规存储与归因

```mermaid
flowchart TD
  accTitle: 三类事件如何进入违规存储
  N0["代理拒绝"]
  N1["macOS Seatbelt 日志"]
  N2["Linux seccomp 事件"]
  N3["违规存储"]
  N4["单行文本"]
  N5["订阅者"]
  N0 -->|"事件输入"| N3
  N1 -->|"事件输入"| N3
  N2 -->|"事件输入"| N3
  N3 -->|"清洗为"| N4
  N4 -->|"保存尾部并通知"| N5
```

**用途与边界**：`SandboxViolationStore` 接收代理拒绝、macOS Seatbelt 日志和 Linux seccomp 事件，清洗为单行文本，保存在内存尾部并通知订阅者。它不是持久审计库，不负责跨进程聚合，也不代替系统日志。归因键由命令生成，代理把编码后的约束放进认证用户名，平台监控把相同键关联到事件。

| 用法 | 触发条件 | 调用入口 | 输入与输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 代理拒绝 | 连接或请求被拒 | `recordProxyViolation` | 主机、原因、命令键 → 事件 | 事件进入 store，响应按规则返回 |
| Seatbelt 事件 | macOS 违规日志出现 | 日志监控器 | 系统日志行 → 事件 | 被忽略的规则过滤；其余入库 |
| seccomp 事件 | Linux 观察器收到通知 | `LinuxViolationMonitor` | 系统调用事件 → 事件 | 监控不可用时没有该类事件 |
| 查询与订阅 | 调用方读取或监听 | `getViolationsForCommand`、`subscribe` | 过滤条件 → 事件数组 | 超过容量只保留尾部，不抛错 |

```mermaid
flowchart TD
  accTitle: 违规事件从产生到查询
  A[代理拒绝]:::external --> D[统一记录]:::core
  B[Seatbelt 日志]:::external --> D
  C[seccomp 事件]:::external --> D
  D --> E[(最近一百条)]:::store
  E --> F[按命令查询]:::entry
  E --> G[订阅回调]:::entry
```

存储容量固定为 100 条，超过后从头部丢弃；`totalCount` 每次增加，`clear` 只清空数组而不重置总数，因此调用方能区分“当前列表为空”和“历史上发生过违规”。入库前会移除控制字符、双向控制符和尖括号，防止原始路径或删除理由污染模型看到的 `<sandbox_violations>` 块。

以下为 `src/sandbox/sandbox-violation-store.ts` 中 `addViolation` 的节选，注释为讲解补充：

```ts
addViolation(violation: SandboxViolationEvent): void {
  // 所有生产者都经这里入库：路径和 denial reason 可能来自客户端，
  // 先清洗成单行，避免控制字符或标签污染后续展示
  this.violations.push({
    ...violation,
    line: sanitizeViolationText(violation.line),
  })
  this.totalCount++

  // 只保留最近 100 条，内存占用不随运行时间增长
  if (this.violations.length > this.maxSize) {
    this.violations = this.violations.slice(-this.maxSize)
  }
  this.notifyListeners()
}
```

::success[违规记录有界、可订阅读取，并能按命令键归因到具体调用]

**设计与实践**

| 项 | 内容 |
| --- | --- |
| 核心设计与不变量 | 所有事件先清洗再入库；==内存只保留最近 100 条，累计计数单调递增==；`clear` 清空当前事件但不重置总数；归因键由宿主注册，不能由客户端任意伪造。 |
| 可迁移实践 | 适用：运行时安全审计和 UI 展示。代价：有界内存会丢旧事件，不能当完整审计；更简单：直接写 stderr；最小契约：有界、清洗、可归因、清空不丢计数；边界测试：写入 101 条后第 1 条不可查询而 `totalCount` 为 101；`clear` 后 `totalCount` 仍为 101。 |

**设计与实践：数据保护面**

| 项 | 内容 |
| --- | --- |
| 分工与共同保证 | 凭据模块在包装时生成哨兵和假文件，代理在出口按主机还原；违规模块收拢代理与 OS 事件。共同保证：真实秘密不进入子进程，违规文本可安全展示且内存有界。 |
| 设计理念与取舍 | 把秘密与审计放在执行边界旁边；代价是会话状态、临时目录和平台差异，且文件 mask 只有 Linux 完整支持。 |
| 可迁移实践 | 适用：需要最小权限和可观测性的 Agent 运行环境。代价：TLS 与运行时差异；更简单：只做 deny 或 unset；最小契约：秘密只在宿主、替换按主机、违规清洗且有界；边界测试：`reset` 后哨兵映射为空、临时假文件删除；连续写入违规后只保留尾部。 |

### 2.4 独立代理面：外部 decider

#### 2.4.1 `proxy-only` 与 decider 协议

```mermaid
sequenceDiagram
  accTitle: srt proxy 与 decider 协议交互
  participant N0 as "宿主"
  participant N1 as "srt proxy"
  participant N2 as "decider"
  N0 ->> N1 : 继承 fd 交付资源
  N1 ->> N2 : 发送 hello
  N2 ->> N1 : hello 给出域名列表
  N1 ->> N2 : 逐条发送可读请求
  N2 ->> N1 : 返回 verdict
```

**用途与边界**：`srt proxy` 只运行 HTTP 代理，不启动受限子进程；工作负载在 VM、容器或另一个沙箱中，宿主通过继承 fd 把监听 socket、decider 流、lifeline 和 CA 交给代理。代理自身不持有 allowlist，所有连接先由 decider 的 hello 给出域名列表，所有可读请求再逐条发给 decider。它只服务明文 HTTP 或 TLS 终止后的请求，非终止的 CONNECT 和 SOCKS 被拒绝，避免绕过 decider。

| 用法 | 触发条件 | 调用入口 | 输入与输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| Hello | 代理进程启动 | `createDecider` | `{ t: "hello", proto: 1 }` → 域名列表 | 未收到合法 hello 前不监听；不合法则关闭 |
| 允许或拒绝 | 每个请求 | `filterRequest` | `req` 帧 → `allow` 或 `deny` verdict | 无合法 allow 不转发；deny 返回状态码 |
| 需要请求体 | decider 要求查看 body | `filterRequest` | `need_body` → `body` 帧 → 最终 verdict | 超过预算或第二个 `need_body` 触发协议错误 |
| 超时或断链 | decider 不响应或流关闭 | `awaitVerdict` | 超时 → 503；断链 → 关闭代理 | 待处理请求全部拒绝，监听停止 |

```mermaid
sequenceDiagram
  accTitle: 外部 decider 如何决定一个请求
  participant P as 独立代理
  participant D as Decider
  P->>D: hello proto 1
  D-->>P: hello 与域名列表
  P->>D: req id 7
  alt 直接判定
    D-->>P: allow 或 deny
  else 需要请求体
    D-->>P: need_body
    P->>D: body id 7
    D-->>P: allow 或 deny
  end
```

协议使用 4 字节大端长度加 UTF-8 JSON 对象，普通帧上限 1 MiB，body 帧上限约 42.7 MiB。代理严格解析：拒绝非 UTF-8、孤立代理项、重复键、未知字段、非法头名和多余空值；请求 id 从 1 开始单调递增，迟到的旧 id 有窗口限制。任何协议违规都会把 decider 标记为 dead，关闭代理，而不是跳过这一条继续。

```mermaid
stateDiagram-v2
  accTitle: 超时请求与迟到 verdict 如何处理
  state "等待响应" as N0
  state "超时 5 秒" as N1
  state "已记入 late" as N2
  state "收到迟到 verdict" as N3
  state "保持拒绝" as N4
  N0 --> N1 : 超过默认 5 秒
  N1 --> N2 : 记录请求 id
  N2 --> N3 : 迟到 verdict 到达
  N3 --> N4 : 不重新放行
```

decider 的响应超时默认 5 秒；超时的请求 id 会被记入 `late`，后续真正到达的迟到 verdict 不会重新放行请求。请求体按 `need_body.max` 读取并受全局 held 预算约束，避免多个大 body 同时占用内存。Hello 完成前监听器不开始服务，listener 失败或 lifeline 结束也会触发关闭。

以下为 `src/sandbox/decider-client.ts` 中 `onFrame` 的节选，注释为讲解补充：

```ts
const onFrame = (frame: Buffer): void => {
  let parsed: unknown
  try {
    parsed = parseStrictJson(frame)
  } catch (e) {
    // 帧不合法就结束整条决策链路，不能跳过坏帧继续信任后续 verdict
    return die((e as Error).message)
  }

  if (!gotHello) {
    const h = helloSchema.safeParse(parsed)
    if (!h.success) return die('bad hello')
    gotHello = true
    helloResolve(h.data)
    return
  }

  const v = verdictOf(parsed)
  if (v === undefined) return die('bad verdict frame')
  const waiter = waiters.get(v.id)
  if (waiter) {
    waiters.delete(v.id)
    waiter(v)
    return
  }
  // 没有任何等待者的 verdict 说明 id 对不上，视为协议破坏
  const state = late.get(v.id)
  if (state === undefined) die(`verdict for id ${v.id}, which nothing waits on`)
}
```

::principle[没有合法 allow，代理不向任何上游拨号；decider 不在就关闭，而不是回退到本地放行]

**设计与实践**

| 项 | 内容 |
| --- | --- |
| 核心设计与不变量 | hello 完成前不监听；请求 id 单调；帧严格解析；==没有合法 verdict 不拨号==；超时、协议错误、断流和 lifeline 结束都走关闭。 |
| 可迁移实践 | 适用：代理和策略由不同进程、团队或信任域管理。代价：每请求一次 RTT、body 缓冲预算和 decider 单点故障；更简单：代理内置策略；最小契约：版本协商、严格帧、超时、断链关闭；边界测试：decider 返回畸形帧或延迟超过超时，客户端得到 503 且上游没有连接；lifeline 关闭后监听停止。 |

**设计与实践：独立代理面**

| 项 | 内容 |
| --- | --- |
| 分工与共同保证 | `proxy-only` 只负责 HTTP 与 TLS 管线，decider 持有策略，宿主通过 fd 提供监听、流和生命周期；共同保证代理不自行兜底，decider 不在就不服务。 |
| 设计理念与取舍 | 把策略移到另一个信任域，换取独立升级和跨 VM/容器复用；代价是协议、超时、内存预算和单点故障。 |
| 可迁移实践 | 适用：宿主与策略提供方分离的部署。代价：协议和资源边界更多；更简单：同进程配置文件；最小契约：hello 门禁、无 allow 不转发、严格帧、超时和关闭；边界测试：decider 断开后，已有等待请求全部失败且新连接不再被接受。 |

## 深入接口与实现

下面的类图把 TypeScript 模块和类型按 UML 习惯映射成类节点；`SandboxManager` 实际是模块函数集合，不是 class。`*--` 表示会话生命周期内由管理器持有和清理，`..>` 表示调用或依赖。

```mermaid
classDiagram
  accTitle: srt 核心类型与依赖关系
  class SandboxManager {
    <<module>>
    +initialize(config)
    +wrapWithSandbox(command)
    +updateConfig(config)
    +reset()
  }
  class SandboxRuntimeConfig {
    +network
    +filesystem
    +credentials
  }
  class FilterRequestCallback {
    <<type>>
    +call(request, info)
  }
  class RequestDecision {
    +action
    +reason
    +status
    +setHeaders
  }
  class SentinelRegistry {
    +register()
    +sentinelsForHost()
    +clear()
  }
  class SandboxViolationStore {
    +addViolation()
    +subscribe()
    +clear()
  }
  class Decider {
    <<interface>>
    +hello
    +filterRequest()
    +close()
  }
  SandboxManager ..> SandboxRuntimeConfig
  SandboxManager *-- SentinelRegistry
  SandboxManager *-- SandboxViolationStore
  SandboxManager ..> FilterRequestCallback
  FilterRequestCallback ..> RequestDecision
  Decider ..> FilterRequestCallback
```

图上关键连线对应以下真实符号：`SandboxManager` 与 `SandboxRuntimeConfig` 对应 `sandbox-manager.ts` 和 `sandbox-config.ts`；`FilterRequestCallback` 与 `RequestDecision` 在 `request-filter.ts`，由 `decideAndRespond` 调用；`SentinelRegistry` 在 `credential-sentinel.ts`，模块单例 `sentinelRegistry` 由管理器在 `reset` 中 `clear`；`SandboxViolationStore` 在 `sandbox-violation-store.ts`；`Decider` 接口在 `decider-client.ts`，由 `createDecider` 返回。

类型系统只保证“形状”和“调用约定”，安全约束仍靠运行时检查：

| 约束 | 类型或编译期保证 | 运行时保证 | 失败方式 |
| --- | --- | --- | --- |
| 配置字段和默认值 | `SandboxRuntimeConfig` 类型 | `SandboxRuntimeConfigSchema.safeParse` | 加载失败，CLI 拒绝启动 |
| 请求决策动作 | `RequestDecision` 的联合类型 | `malformedDecisionReason`、异常捕获 | 畸形或抛错转为 deny |
| 凭据主机范围 | 无；配置中的数组 | `substituteInHeaders` 按 `injectHosts` 匹配 | 不匹配时保留哨兵 |
| 违规容量 | 无；常量 `maxSize = 100` | `slice(-maxSize)` | 只丢尾部，不抛错 |
| decider 帧 | 无；传输是字节 | Zod schema、`parseStrictJson`、id 检查 | `die` 并关闭代理 |
| 取消与代际 | 无 | `initializeGeneration` 与 `stopIfReset` | 旧初始化抛错，不建立会话 |

这里最重要的边界是：==TypeScript 能保证调用者传了“一个看起来对的决策”，但不能保证这个决策符合策略；安全语义必须由代理在运行时检查并执行==。同理，decider 协议的字段类型只在运行时解析后成立，不能因为代理和 decider 用同一种语言就省略帧校验。

## 核心运行链路

以下链路沿用全景图中的组件名。时序图区分同步调用、返回、进程边界和失败接手方；没有证据的分支不补画。

### 链路一：初始化、包装与退出

```mermaid
sequenceDiagram
  accTitle: CLI 启动命令到清理的主链路
  participant U as 用户
  participant C as CLI
  participant M as Manager
  participant P as 代理
  participant B as 平台后端
  participant X as 子进程
  U->>C: srt npm test
  C->>C: 加载并校验配置
  C->>M: initialize config
  alt 初始化成功
    M->>P: 启动代理
    M->>B: 初始化平台环境
    M-->>C: 会话就绪
    C->>M: wrapWithSandbox
    M-->>C: 包装后的命令
    C->>X: spawn
    X-->>C: 退出码
    C->>M: cleanupAfterCommand
  else 初始化失败
    M->>M: 清理共享状态
    M-->>C: 抛出错误
    C-->>U: 报错并退出
  end
```

CLI 先完成配置校验，再让管理器启动代理和平台环境；初始化成功后才包装并启动子进程。初始化失败由管理器清理代理、桥接、CA 等共享状态，CLI 只负责把错误和退出码暴露给用户。子进程退出后，CLI 同步调用 `cleanupAfterCommand`，处理器然后根据控制通道状态、信号和退出码决定最终状态。

以下为 `src/cli.ts` 中 `onCommandExit` 的节选，注释为讲解补充：

```ts
function onCommandExit(
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  // 命令结束只清理这次命令创建的挂载点；共享代理留给会话 reset
  SandboxManager.cleanupAfterCommand()

  if (controlChannelFailed) {
    // 子进程是被控制通道故障杀掉的，不能把它的退出码当成命令结果
    process.exit(1)
  }
  if (signal) {
    if (signal === 'SIGINT' || signal === 'SIGTERM') {
      process.exit(0)
    } else {
      console.error(`Process killed by signal: ${signal}`)
      process.exit(1)
    }
  }
  process.exit(code ?? 0)
}
```

### 链路二：明文 HTTP 请求的允许与拒绝

```mermaid
sequenceDiagram
  accTitle: 明文 HTTP 请求的判定与拒绝
  participant X as 子进程
  participant M as Mux
  participant P as 代理
  participant R as 规则
  participant U as 上游
  X->>M: GET 请求
  M->>P: 首字节路由
  P->>R: 连接判定
  R-->>P: 允许
  P->>R: 请求判定
  alt 允许
    R-->>P: 允许
    P->>U: 转发请求
    U-->>P: 响应
    P-->>X: 响应
  else 拒绝
    R-->>P: 拒绝原因
    P-->>X: 403 响应
  end
```

明文请求先在连接层判断主机和端口，再在请求层判断方法、路径和请求头；两层都允许才拨上游。拒绝时响应先 flush，再销毁客户端请求流；如果先销毁共享 socket，未读完的请求体可能触发 RST，让客户端看不到 403。上游连接失败时，如果响应尚未开始，代理返回错误响应；如果响应已开始，只能关闭连接，不能把新的状态行写进正文。

以下为 `src/sandbox/request-filter.ts` 中 `decideAndRespond` 的失败收敛节选，注释为讲解补充：

```ts
let decision: RequestDecision
try {
  decision = await filterRequest(
    webReq,
    info,
  )
} catch (err) {
  // 安全边界上的回调异常不能当成允许，统一转为拒绝
  decision = {
    action: 'deny',
    reason: `sandbox policy check failed: ${(err as Error).message}`,
  }
}

const malformed = malformedDecisionReason(decision)
if (malformed !== undefined) {
  // 字段缺失、动作未知、头名非法等都在这里被拒绝
  decision = {
    action: 'deny',
    reason: `malformed filterRequest decision: ${malformed}`,
  }
}
```

### 链路三：TLS 终止下的请求与凭据

```mermaid
sequenceDiagram
  accTitle: TLS 终止下的请求过滤与凭据替换
  participant X as 子进程
  participant P as 代理
  participant T as TLS 终止
  participant R as 规则
  participant S as 哨兵表
  participant U as 上游
  X->>P: CONNECT api.example.com
  P->>R: 连接判定
  R-->>P: 允许
  P-->>X: 200
  X->>T: TLS 握手
  T->>T: 解密并解析请求
  T->>R: 请求过滤与规则
  alt 允许
    R-->>T: 允许
    T->>S: 查询目标替换集
    S-->>T: 返回哨兵与真实值
    T->>U: 替换后转发
    U-->>T: 响应
    T-->>X: 加密响应
  else 拒绝
    R-->>T: 拒绝
    T-->>X: 403
  end
```

TLS 终止把 CONNECT 的字节流变成可解析的 HTTP 请求，因此请求级规则、`filterRequest`、凭据替换和响应头清理都能执行。关键细节是 `filterRequest` 收到的目标 URL 必须来自 CONNECT 目标，而不是客户端可控的 `Host` 头；否则客户端可以对允许的主机 A 建 CONNECT，再在解密请求里写 `Host: B`，让回调按 B 判断而实际访问 A。

以下为 `src/sandbox/tls-terminate-proxy.ts` 中构造请求目标的节选，注释已翻译并补充：

```ts
if (filterRequest) {
  const out = await decideAndRespond(
    filterRequest,
    req,
    res,
    url,
    ac.signal,
    target.onFilterRequestDeny,
    {
      sni,
      target: { host: target.hostname, port: target.port },
      requestTarget: read?.spelled ?? path,
      normalizedRequestTarget: read?.normalized,
      requestTargetIsAmbiguous: read?.ambiguous,
      rawHeaders: [...req.rawHeaders],
      scheme: 'https',
    },
    target.denyHeader,
  )
  if (out === null) return
  // 后续上游拨号使用 CONNECT 目标，Host 头会被重建为该目标
}
```

### 链路四：运行中配置通道的更新与断链

```mermaid
sequenceDiagram
  accTitle: 运行中配置通道的更新与断链
  participant H as 宿主
  participant C as CLI
  participant M as Manager
  H->>C: fd3 写入配置行
  C->>C: 校验 JSON 与 schema
  alt 有效
    C->>M: updateConfig
    M-->>C: 网络规则热更新
  else 无效
    C-->>H: 报错并保留旧配置
  end
  H->>C: 通道报错
  alt 已交付过更新
    C-->>C: 保留最近配置并继续
  else 从未交付
    C-->>C: 终止命令
  end
  Note over C: 正常 EOF 不报错
```

控制通道每一行是一份完整配置，不是补丁；有效行替换整个配置，无效行被丢弃并保留上一份。必须区分“正常 EOF”和“通道错误”：前者只是不再有更新，命令继续；后者在已交付过更新时保留最后配置，在从未交付时终止命令，避免把死通道当成仍然可用的策略来源。

以下为 `src/cli.ts` 中 `onControlError` 的节选，注释已翻译：

```ts
if (receivedAnyLine) {
  // 通道曾经可用：最后一份配置继续生效，只是不再接收更新
  console.error(
    `Error reading control fd ${controlFd}: ${err.message}. The control channel is closed; no further updates will be applied.`,
  )
  return
}

// 通道从未交付：调用方以为有更新通道，实际没有，不能继续运行
console.error(
  `Error: control fd ${controlFd} failed before delivering an update: ${err.message}. Refusing to run the command without the control channel it asks for.`,
)
controlChannelFailed = true
if (child === undefined) {
  process.exit(1)
}
child.kill('SIGTERM')
setTimeout(() => child?.kill('SIGKILL'), KILL_GRACE_MS).unref()
```

## 关键机制与设计取舍

### 机制：初始化单飞与 reset 代际

读图目标：看清并发 `initialize` 何时共享、何时冲突，以及 `reset` 如何取消尚未完成的初始化。

```mermaid
stateDiagram-v2
  accTitle: 会话初始化的并发与取消边界
  [*] --> 未初始化
  未初始化 --> 初始化中: initialize
  初始化中 --> 就绪: 步骤完成
  初始化中 --> 未初始化: 失败或取消
  就绪 --> 重置中: reset
  重置中 --> 未初始化: 清理完成
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未初始化 | 进程启动或清理完成 | 没有有效会话，不能包装命令 | 调用 `initialize` |
| 初始化中 | `initialize` 已进入 | 相同参数共享同一个 Promise；不同参数抛 `SandboxInitializeConflictError`，原初始化继续 | 等待、reset 或改用相同参数 |
| 初始化中 | 某一步失败或被 reset 取消 | 清理共享状态；`stopIfReset` 在 await 后检查代际 | 重新初始化 |
| 就绪 | 初始化步骤完成 | 代理和会话可用；网络列表可热更新，文件规则仍固定在包装时 | 包装、查询、更新网络列表 |
| 就绪 | 调用 `reset` | 递增 `initializeGeneration`，停止代理、桥接和监控 | 重新初始化 |
| 重置中 | 异步清理进行 | 旧初始化无法在检查点后继续 | 等待清理完成 |

管理器用 `pendingInitialize` 合并同参并发调用，用 `initializeGeneration` 标记一次会话。`reset` 在开头递增代际；初始化中每个 `await` 后都调用 `stopIfReset`，发现代际变化就抛错并放弃建立会话。这防止“旧的初始化在 reset 后落地”，也防止新会话被旧代理引用。

初始化失败时，`initializeOnce` 会释放 CA，`reset` 还会清空代理、bridge、注册表和临时目录。这个顺序让下一次 `initialize` 可以从干净状态重试；如果只把 promise 置空而不清理共享资源，重试就会拿到一个半开代理或残留桥接。

以下为 `src/sandbox/sandbox-manager.ts` 中 `initialize` 的节选，注释为讲解补充：

```ts
const args = [runtimeConfig, sandboxAskCallback, enableLogMonitor, options]
if (pendingInitialize) {
  const { promise, generation, args: running } = pendingInitialize

  if (generation === initializeGeneration) {
    // 函数按引用比较，其他参数按值比较；不同参数不能共用结果
    if (!isDeepStrictEqual(args, running)) {
      throw new SandboxInitializeConflictError()
    }
    return promise
  }

  // reset 已取消旧初始化：等它停下，再启动新的
  await promise.catch(() => {})
  return initialize(runtimeConfig, sandboxAskCallback, enableLogMonitor, options)
}

const entry = {
  promise: initializeOnce(runtimeConfig, sandboxAskCallback, enableLogMonitor, options),
  generation: initializeGeneration,
  args,
}
pendingInitialize = entry
try {
  await entry.promise
} finally {
  if (pendingInitialize === entry) pendingInitialize = undefined
}
```

### 机制：一次包装，一份配置快照

读图目标：看清 `updateConfig` 与 `wrapWithSandbox` 并发时，如何避免把两份配置拼成一份策略。

```mermaid
flowchart TD
  accTitle: 一次包装如何得到同一份配置快照
  A([开始包装]):::entry --> B[记录配置 安装序号 工作目录]:::core
  B --> C[[异步扫描路径]]:::async
  C --> D{三者有变化}:::core
  D -->|是| E[丢弃已读结果并重试]:::warn
  E --> B
  D -->|否| F[生成平台启动描述]:::core
  F --> G([返回启动描述]):::ok
```

包装开始时记录配置对象、`configInstalls` 和工作目录；任何异步路径扫描结束后都检查三者是否变化。变化就丢弃已经读到的路径和规则，从新的配置重来。这样写白名单来自配置 A、deny 列表却来自配置 B，或者相对路径按旧工作目录解析、规则按新目录读取的混合策略都不会被生成。

```mermaid
flowchart TD
  accTitle: 热更新的配置边界
  N0["网络域名列表"]
  N1["当前 config"]
  N2["updateConfig"]
  N3["已运行子进程"]
  N4["文件规则"]
  N5["Seatbelt 配置"]
  N6["代理启动"]
  N7["启动时捕获项"]
  N2 -->|"更新"| N1
  N1 -->|"每次请求读取"| N0
  N0 -->|"影响下一次连接"| N3
  N4 -->|"写入且不可原地重写"| N5
  N6 -->|"启动时捕获"| N7
  N7 -->|"运行期间不变"| N3
```

这个机制也划清了热更新的边界：网络域名列表是代理每次请求读取的当前 `config`，所以 `updateConfig` 可以影响已运行子进程的下一次连接；文件规则已经写进 Seatbelt 配置、bwrap argv 或 Windows ACL，不能原地重写；`filterRequest`、`parentProxy` 和是否终止 TLS 在代理启动时被捕获，更新不会改变它们。调用方要按边界选择“热更新”还是 `reset` 后重新初始化。

| 配置或能力 | 运行中 `updateConfig` 后 | 生效时机 | 依据 |
| --- | --- | --- | --- |
| `network.allowedDomains`、`deniedDomains`、`deniedResolvedAddresses` | 生效 | 下一次连接或请求 | 代理每次读取当前配置 |
| `tlsTerminate.excludeDomains`、`maxTunnels`、`handshakeTimeoutMs` | 生效 | 下一次 CONNECT | 代码按 CONNECT 读取或 getter |
| `credentials.sigv4` | 生效 | 下一请求 | planner 每次读取策略 |
| `filesystem.*` | 不生效 | 当前命令保持旧策略 | 已写入 OS 启动参数或 ACL |
| `network.filterRequest` | 不生效 | 需重新初始化 | 代理创建时捕获 |
| `network.parentProxy`、是否终止 TLS | 不生效 | 需重新初始化 | 代理服务器启动时捕获 |

以下为 `src/sandbox/sandbox-manager.ts` 中 `wrapWithSandboxOnce` 的节选，注释为讲解补充：

```ts
const startedWith = config
const startedAt = configInstalls
const startedIn = workingDirectory()
const movedOn = (): boolean =>
  config !== startedWith ||
  configInstalls !== startedAt ||
  workingDirectory() !== startedIn

const startOver = (): Promise<string> => {
  // 已经读出的路径与规则全部丢弃，避免新旧配置混合
  walkEnded()
  return wrapWithSandboxAgain(
    restarts + 1,
    command,
    binShell,
    customConfig,
    abortSignal,
    options,
  )
}
```

### 机制：可见性分层与 TLS 终止

读图目标：看清一个 CONNECT 在什么条件下只能做主机判定，在什么条件下可以进入请求规则。

```mermaid
flowchart TD
  accTitle: 连接可见性决定请求规则能否执行
  A([CONNECT 允许]):::entry --> B{首字节是 TLS}:::core
  B -->|否| C{允许不透明}:::core
  C -->|是| Y[不透明隧道]:::warn
  C -->|否| X([关闭连接]):::danger
  B -->|是| D[终止 TLS]:::core
  D --> E[[请求级过滤]]:::core
  E --> F([按请求放行]):::ok
```

`judgeConnection` 先看主机规则是否需要读取请求。`mustBeRead` 在 deny/ask 不是整主机规则、或 allow 只覆盖部分请求时返回真。此时如果连接是 SOCKS 隧道、未终止的 CONNECT，或代理根本没有请求过滤能力，连接不能安全判断，只能拒绝；只在“不可见但允许全部”的情况下继续。

```mermaid
flowchart TD
  accTitle: TLS 终止为何限制可见性
  N0["TLS 终止"]
  N1["请求级能力"]
  N2["excludeDomains 主机"]
  N3["域名级策略"]
  N4["代理"]
  N5["客户端完成握手"]
  N6["代理看不到请求"]
  N7["路径规则/请求头规则/凭据注入"]
  N0 -->|"是前提"| N1
  N2 -->|"只能接受"| N3
  N2 -->|"不终止 TLS"| N4
  N4 -->|"让客户端握手"| N5
  N4 -->|"看不到请求"| N6
  N6 -->|"只能域名级策略"| N3
  N6 -->|"不应配置"| N7
```

这解释了为什么 TLS 终止不是“更安全一点”的开关，而是请求级能力的前提。它也解释了为什么 `excludeDomains` 中的 mTLS 或证书固定主机只能接受域名级策略：终止 TLS 会破坏客户端自己的证书校验，代理只能让客户端完成握手，从而看不到请求。此时路径规则、请求头规则和凭据注入都不应配置在这些主机上。

以下为 `src/sandbox/network-rules.ts` 中 `judgeConnection` 的节选，注释为讲解补充：

```ts
const rules = rulesOnHost(network, host, port)
const isHidden = sight !== 'read' && mustBeRead(rules)

if (sight === 'unread' && isHidden) {
  // 代理不能读取请求，但规则要按请求判断：不能放行
  return 'a network rule has to read requests to this host, which needs network.tlsTerminate from the start, with this host left out of excludeDomains'
}

if (isHidden && rules.deny.length > 0 && !rules.deny.some(isForWholeHost)) {
  return 'a network rule has to read requests to this host, and this connection hides them'
}

const refusal =
  (await refusalOfHost(network, rules, host, port)) ??
  (isHidden
    ? await refusalUnlessYes(network, {
        about: 'tunnel',
        host,
        port,
        rules: rules.ask,
      })
    : undefined)

return (
  refusal ??
  (rules.allow.length > 0 || rules.ask.some(isForWholeHost) || undefined)
)
```

::warning[在 `excludeDomains` 中把主机排除在 TLS 终止之外时，路径与头部规则和凭据注入都不再作用于它的 HTTPS 流量]

### 机制：凭据哨兵与按主机替换

读图目标：看清真实值为什​么不会进入子进程，以及代理如何在正确的目的地恢复它。

```mermaid
sequenceDiagram
  accTitle: 凭据哨兵为何只对匹配主机还原
  participant H as 宿主
  participant M as Manager
  participant X as 子进程
  participant P as 代理
  participant U as 上游
  H->>M: 读取真实环境变量
  M->>M: 注册哨兵与主机列表
  M->>X: 注入哨兵值
  X->>P: 请求携带哨兵
  P->>P: 按目标主机匹配
  alt 主机匹配
    P->>U: 替换为真实值
  else 主机不匹配
    P->>U: 继续发送哨兵
  end
```

包装时，`buildMaskedEnvVars` 读取宿主值、生成哨兵并注册 `injectHosts`；子进程只看到哨兵。代理侧，`SentinelRegistry` 按目标主机筛选可替换项：每个凭据独立判断，凭据 A 的哨兵不能在凭据 B 的主机被还原。真实值从不写入磁盘，只存在于宿主内存；`reset` 会清空映射。

```mermaid
flowchart TD
  accTitle: 替换后如何保持请求体长度
  N0["哨兵"]
  N1["真实值"]
  N2["Content-Length"]
  N3["结构化替换"]
  N4["JWT 假值"]
  N5["chunked framing"]
  N6["上游"]
  N0 -->|"等长替换"| N1
  N0 -->|"保持不变"| N2
  N3 -->|"无法保长时删除"| N2
  N4 -->|"无法保长时删除"| N2
  N3 -->|"改用"| N5
  N4 -->|"改用"| N5
  N4 -->|"未替换被拒绝"| N6
```

哨兵长度尽量与真实值相同，使 `Content-Length` 保持不变；如果结构化替换或 JWT 假值无法保持长度，请求体替换会删除 `Content-Length`，改用 chunked framing。`decode: "jwt"` 生成的假 JWT 必须保持可解析的形状，但签名无效，因此没有经过代理替换的假令牌会被上游拒绝。

以下为 `src/sandbox/credential-sentinel.ts` 中 `SentinelRegistry.register` 与 `mintSentinel` 的节选，注释为讲解补充：

```ts
function mintSentinel(realValue: string): string {
  const base = SENTINEL_PREFIX + randomUUID()
  const pad = Buffer.byteLength(realValue) - base.length
  if (pad <= 0) return base

  // 长度对齐让 Content-Length 在替换后仍然成立；熵由 uuid4 提供
  let out = base
  for (const b of randomBytes(pad)) {
    out += SENTINEL_ALPHABET[b % SENTINEL_ALPHABET.length]
  }
  return out
}

register(
  name: string,
  realValue: string,
  injectHosts: readonly string[],
): string {
  return this.registerWithSentinel(
    name,
    mintSentinel(realValue),
    realValue,
    injectHosts,
  )
}
```

## 实践建议与设计启示

### 最小接入与运行边界

接入 `srt` 需要三样东西：安装包、一个策略文件，以及一条用 `srt` 包装的命令。下面的接入图只表达最小依赖；CLI 负责加载策略，管理器启动代理并选择平台后端，受限命令通过代理通道访问外部。

```mermaid
flowchart TD
  accTitle: 最小接入需要哪些组件
  subgraph 用户侧
    Dev([开发者]):::entry
    Conf[/srt-settings.json/]:::entry
  end
  subgraph srt
    CLI[srt CLI]:::core
    Manager[[SandboxManager]]:::core
    Proxy[代理监听]:::core
    Backend[平台后端]:::core
  end
  Child([受限命令]):::entry
  Upstream[上游服务]:::external
  Dev --> CLI
  Conf --> CLI
  CLI --> Manager
  Manager --> Backend
  Backend --> Child
  Manager --> Proxy
  Child -->|代理流量| Proxy
  Proxy --> Upstream
```

Linux 上的部署边界可以画得更具体：管理器、代理和 CA 在宿主机进程内，受限命令树在独立的网络命名空间中；命令通过绑定进来的 Unix socket 经 `socat` 中继到宿主代理，上游连接由宿主代理发起。macOS 用 localhost 端口替代这条 Unix socket 路径；Windows 用 loopback 端口和 WFP 账户过滤。

```mermaid
flowchart TD
  accTitle: Linux 部署的进程与套接字边界
  subgraph Host[宿主机]
    Manager[[SandboxManager]]:::core
    Proxy[代理监听]:::core
    CA[(会话 CA)]:::store
  end
  subgraph NetNS[Linux 网络命名空间]
    Child([受限命令树]):::entry
    Relay[网桥中继]:::async
  end
  Upstream[上游服务]:::external
  Manager -->|启动| Child
  Child -->|Unix 套接字| Relay
  Relay -->|Unix 套接字| Proxy
  Proxy -->|签发叶证书| CA
  Proxy -->|上游 TLS| Upstream
```

下面是一个覆盖典型用例的最小配置。它允许 npm 与 GitHub，只允许写当前目录，拒绝读取 SSH 和 AWS 目录，并把宿主环境中的 `GITHUB_TOKEN` 换成哨兵，仅对 `github.com` 还原。`tlsTerminate` 必须存在，因为凭据 mask 要求代理能终止 TLS 并验证上游。

```json
{
  "network": {
    "allowedDomains": ["registry.npmjs.org", "github.com", "*.github.com"],
    "deniedDomains": [],
    "tlsTerminate": {
      "excludeDomains": []
    }
  },
  "filesystem": {
    "denyRead": ["~/.ssh", "~/.aws"],
    "allowRead": ["."],
    "allowWrite": ["."],
    "denyWrite": [".env"]
  },
  "credentials": {
    "envVars": [
      {
        "name": "GITHUB_TOKEN",
        "mode": "mask",
        "injectHosts": ["github.com"]
      }
    ]
  }
}
```

```bash
npm install -g @anthropic-ai/sandbox-runtime
# Linux 还需安装 bubblewrap 与 socat；seccomp 二进制由包提供
# 宿主环境中需已设置 GITHUB_TOKEN，才会被 mask
srt --settings ./srt-settings.json npm test
```

| 平台 | 文件边界 | 网络通道 | 额外状态 |
| --- | --- | --- | --- |
| macOS | `sandbox-exec` 加载 Seatbelt 配置 | 只放行到 localhost 代理端口 | SBPL 配置随每次包装生成 |
| Linux | bwrap 挂载与只读/读写 bind，强制 deny 路径 | 网络命名空间加 `socat` Unix socket 中继 | 临时挂载点、seccomp 辅助程序 |
| Windows `srt-win` | 专用账户、写限制令牌、显式 ACL | WFP 过滤账户出站，loopback 代理端口例外 | 会话 ACL、WFP、可选持久 CA |
| Windows MXC | SDK 按请求传入文件策略 | 由 MXC 后端负责 | 每次 spawn 都携带完整策略 |

::warning[允许 `github.com` 不等于只允许“拉取代码”。同一域名可能承载 push、Gist、Issue 或其他外泄通道；宽域名 allowlist 需要连同仓库权限一起评估]

### 选型决策

```mermaid
flowchart TD
  accTitle: 两种沙箱模式如何选型
  N0["完整沙箱模式"]
  N1["独立代理模式"]
  N2["编码 Agent 的 bash 工具"]
  N3["MCP server"]
  N4["构建脚本"]
  N5["VM、容器或其他隔离环境"]
  N6["另一进程或团队策略"]
  N7["srt proxy"]
  N0 -->|"适合"| N2
  N0 -->|"适合"| N3
  N0 -->|"适合"| N4
  N1 -->|"工作负载已运行"| N5
  N1 -->|"策略由外部提供"| N6
  N1 -->|"仅 HTTP 过滤,无文件隔离"| N7
  N0 -->|"非替代关系"| N1
```

完整沙箱模式适合需要在宿主机上约束进程树、又不想为每个命令启动容器的场景：编码 Agent 的 bash 工具、MCP server、构建脚本。独立代理模式适合工作负载已经运行在 VM、容器或其他隔离环境，且策略由另一个进程或团队提供的场景。两者不是替代关系：`srt proxy` 只提供 HTTP 过滤，不提供文件隔离。

```mermaid
flowchart TD
  accTitle: 选型：完整沙箱还是独立代理
  A([工作负载在哪里]):::entry --> B{需要文件隔离}:::core
  B -->|是| C[完整沙箱]:::ok
  B -->|否| D{已有容器或虚拟机}:::core
  D -->|是| E[独立代理模式]:::warn
  D -->|否| F[完整沙箱]:::ok
```

是否启用 TLS 终止是第二个独立选择。需要按路径、方法、请求头或请求体判定，或者需要凭据哨兵替换时，必须终止 TLS；目标使用 mTLS、证书固定或客户端拒绝自定义 CA 时，只能把域名放入 `excludeDomains`，接受这些主机的 HTTPS 只受域名级约束。

```mermaid
flowchart TD
  accTitle: 选型：是否需要 TLS 终止
  A([需要看请求内容]):::entry --> B{需要路径或头部规则}:::core
  B -->|是| C{目标支持信任 CA}:::core
  C -->|是| D[启用 TLS 终止]:::ok
  C -->|否| E[排除域名接受不透明]:::warn
  B -->|否| F[仅域名黑白名单]:::ok
```

| 选择 | 适用条件 | 主要代价 | 验证方式 |
| --- | --- | --- | --- |
| 完整沙箱 | 进程在宿主机运行，需要文件与网络双层限制 | 平台依赖、文件规则固定到包装时 | 运行越界写入与越界连接，确认分别在 OS 与代理处失败 |
| 独立代理 | 工作负载已在 VM/容器，只想集中管理 HTTP 策略 | 没有文件隔离；decider 是单点 | 断开 decider，确认代理关闭且无请求漏出 |
| TLS 终止 | 需要请求级规则或凭据替换 | CA 信任、mTLS 不兼容、握手与缓冲预算 | 用不存在路径和错误方法访问允许主机，确认被请求规则拒绝 |
| 仅域名名单 | 只需要限制目标，不检查请求内容 | 同域内任意路径可达，存在外泄面 | 对允许域名发起未被业务需要的路径，确认策略设计能接受 |

### 排障决策

```mermaid
flowchart TD
  accTitle: 权限与网络失败如何排查
  N0["权限类失败"]
  N1["网络类失败"]
  N2["EPERM、EACCES、只读文件系统"]
  N3["allowWrite、denyWrite"]
  N4["强制 deny 路径与挂载"]
  N5["代理日志"]
  N6["403、CONNECT、SOCKS 拒绝"]
  N7["域名与请求规则"]
  N0 -->|"通常先在 OS 层出现"| N2
  N2 -->|"检查"| N3
  N2 -->|"检查"| N4
  N0 -->|"不是看代理日志"| N5
  N1 -->|"通常返回 HTTP 403 等"| N6
  N6 -->|"先确认目标、端口、协议、是否终止 TLS"| N7
```

权限类失败通常先在 OS 层出现：写文件返回 `EPERM` 或只读文件系统，读文件返回 `EACCES`。这类问题应检查 `allowWrite`、`denyWrite`、强制 deny 路径和平台挂载，而不是看代理日志。网络类失败通常返回 HTTP 403、CONNECT 拒绝或 SOCKS 规则拒绝；先确认目标主机、端口、协议和是否终止 TLS，再看域名与请求规则。

```mermaid
flowchart TD
  accTitle: 排障：权限与策略拒绝
  A([命令失败]):::entry --> B{写文件 EPERM}:::core
  B -->|是| C[核对写白名单与强制拒绝]:::warn
  B -->|否| D{HTTP 403 或 SOCKS 拒绝}:::core
  D -->|是| E[核对域名端口与规则]:::warn
  D -->|否| F[查看违规记录与调试日志]:::core
```

TLS 类问题有独立症状：客户端证书校验失败、mTLS 握手失败、请求被 421 或 403，或者 HTTPS 请求规则没有生效。先确认主机是否被 `excludeDomains` 排除、客户端是否信任会话 CA、`requireHostMatch` 是否要求 Host 与 CONNECT 目标一致。代理绕过类问题则要看工具是否忽略代理变量，以及平台的网络命名空间、WFP 或账户过滤是否真的生效。

```mermaid
flowchart TD
  accTitle: 排障：TLS 与代理绕过
  A([连接异常]):::entry --> B{证书校验失败}:::core
  B -->|是| C[核对 TLS 排除与信任包]:::warn
  B -->|否| D{工具忽略代理变量}:::core
  D -->|是| E[核对命名空间或 WFP]:::danger
  D -->|否| F[检查父代理与超时]:::core
```

| 可观察症状 | 先检查 | 预期结果 |
| --- | --- | --- |
| `Operation not permitted` 写失败 | 是否在 `allowWrite` 下、是否命中强制 deny、Linux 是否创建了挂载点 | 放行路径可写，`.git/hooks`、`.bashrc` 等仍拒绝 |
| HTTP 403，`X-Proxy-Error` 有原因 | 域名名单、端口、请求规则、TLS 是否终止 | 允许目标成功，未允许目标在拨号前拒绝 |
| HTTPS 路径规则没有拦截 | 是否启用 `tlsTerminate`、主机是否被 `excludeDomains` 排除 | 终止 TLS 的主机进入请求规则；排除主机只受域名限制 |
| 工具完全绕过代理 | 平台网络隔离、工具是否读取代理变量、父代理配置 | Linux 只有 Unix socket 通路；macOS 只到 localhost 端口；Windows 的 WFP 是边界 |
| decider 请求返回 503 | decider 是否存活、hello 是否完成、帧是否合法、是否超时 | 无合法 verdict 不转发；decider 恢复后重新启动会话 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 宿主上运行不可信命令，但不想承担容器启动成本 | 文件隔离与网络隔离必须同时存在，策略在宿主生成 | 多租户云环境应把代理和负载放到独立 VM/容器，不把同宿主进程隔离当租户边界 | 尝试读取宿主密钥并外连；两层都必须失败 |
| 长驻代理需要在不重启子进程时更新域名名单 | 区分“每次读取的配置”和“包装时固化的策略”，禁止混合快照 | 用版本号或代际描述策略；跨进程下发时带版本并在提交前校验 | 在路径扫描期间并发更新配置，确认生成的策略只来自一个版本 |
| 不透明隧道需要支持 SSH，但请求规则不能假装生效 | 可见性分级；不可见就拒绝内容规则，不把协议目标当内容 | 对需要内容策略的场景强制 TLS 终止或拒绝不透明隧道；mTLS 主机单独列出 | 对不可见隧道配置路径 deny，确认连接被拒绝而不是被放行 |
| 宿主持有长期 API 凭据，子进程可能被提示注入 | 真实值只在出口出现，按凭据和目标主机替换 | 改用短期令牌和集中 secret manager；macOS/Windows 的假文件降级为拒绝 | 把凭据哨兵发往非目标主机，确认上游只看到哨兵 |
| 外部工作负载的策略由另一进程提供 | 没有合法 allow 不转发，协议错误和超时 fail closed | 在代理与 decider 间增加 mTLS 和版本协商；限制 body 缓冲与并发 | 注入畸形帧、延迟 verdict 和断流，确认请求全部拒绝且上游无连接 |

::success[一套最小实现只要保住四个契约就能复现核心行为：策略快照、双层边界、可见性分级、失败关闭]

::warning[不要把这套设计当成强多租户安全边界。允许域名之间的数据外泄、平台网络过滤的令牌盲区、Unix socket 授权和 Agent 能重新以非沙箱方式执行命令，都需要更高层的权限与部署控制]

## 参考来源

### 相关高星 GitHub 仓库

- [containers/bubblewrap](https://github.com/containers/bubblewrap)：低层非特权沙箱工具，适合对照 `srt` 在 Linux 上如何用挂载、namespace 和 seccomp 构造边界。
- [google/nsjail](https://github.com/google/nsjail)：基于 namespace、cgroup 和 seccomp-bpf 的进程隔离工具，可对照 Linux 侧的系统调用过滤与资源限制取舍。
- [microsoft/mxc](https://github.com/microsoft/mxc)：策略驱动的跨平台隔离与容器运行时，`srt` 的 Windows MXC 后端直接使用其 SDK。
- [e2b-dev/E2B](https://github.com/e2b-dev/E2B)：面向 Agent 的云端隔离环境，可对照“宿主 OS 包装”与“独立沙箱基础设施”的部署差异。

### 相关深度文章与官方资料

- [Making Claude Code safer with sandboxing](https://www.anthropic.com/research/claude-code-sandboxing)：解释文件隔离与网络隔离并用的设计动机，以及沙箱如何减少权限提示。
- [Claude Code Bash sandboxing overview](https://code.claude.com/docs/en/sandboxing)：说明产品层哪些命令在沙箱内、哪些在沙箱外，以及“沙箱不是安全边界”的使用限制。
- [Windows Filtering Platform](https://learn.microsoft.com/en-us/windows/win32/fwp/windows-filtering-platform-start-page)：WFP 的官方概览，帮助理解 Windows 的网络过滤边界。
- [seccomp(2) manual page](https://man7.org/linux/man-pages/man2/seccomp.2.html)：seccomp BPF、`PR_SET_NO_NEW_PRIVS` 和过滤动作的官方手册，适合对照 Linux 的系统调用限制。
