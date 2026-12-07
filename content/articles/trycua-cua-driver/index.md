---
slug: trycua-cua-driver
title: Cua 深读：把桌面操作变成可授权的 Agent 运行时
summary: 以 trycua/cua 的 Cua Driver 为主线，追踪从 cua-driver mcp
  到平台动作的完整调用链，解释运行时归属、会话生命周期、授权边界与动作证据模型，并给出最小上手与采用成本。
topics:
  - kimi-code
tags:
  - setup
  - coding-agent
  - workflow
language: zh
status: published
access: free
published_at: 2026-12-06T08:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
    - https://github.com/trycua/cua
  references:
    - https://deepwiki.com/trycua/cua
  generated_at: 2026-12-06T07:45:09.012Z
---

# 核心结论

Cua 的价值不在于“让模型点屏幕”，而在于把桌面操作收束成一个**有运行时归属、有会话、有授权、有结果证据**的驱动层。模型仍然负责决策，但每一次观察和动作都要经过同一套系统边界。

- **一个入口，多种运行时**：`cua-driver mcp`、CLI、Python/TypeScript SDK 最终都落到同一个 `CuaDriver` 运行时；它可以在应用进程内、在 `CuaDriver.app` 守护进程里、在私有子进程里，或经远程 channel 存在。
- **授权在传输之下**：MCP、CLI、SDK 共享 `ToolRegistry` 里的同一个授权点；权限模式在启动时锁定，未知工具默认拒绝。
- **会话不是连接**：每个连接有隐式会话，默认 5 分钟空闲回收；显式结束、空闲回收、传输关闭三种结束方式，决定后续谁能重建会话。
- **动作是“有证据的尝试”**：`effect` 区分 `confirmed`、`unverifiable`、`partial`、`refused`，`escalation` 指示下一阶；驱动宁可结构化拒绝，也不猜。
- **代价是平台复杂度**：macOS TCC、Windows 交互式会话、Wayland、浏览器绑定、FSL/AGPL 许可，都是接入前必须算进去的成本。

一句话：Cua 把 computer-use 从“脚本”变成了“系统调用面”。

## 背景

设想一个具体场景：保险理赔员要在没有 API 的桌面客户端里录入三十个字段；或者一个 coding agent 改完代码后，需要在 Calculator 里验证 `6 × 7` 的结果，同时开发者还要继续用同一台电脑工作。传统做法是“截图 + 坐标点击 + 键盘注入”，问题很集中：

- 抢焦点。鼠标一动、窗口一前置，开发者就被打断。
- 坐标脆弱。DPI 缩放、窗口移动、主题变化都会让固定坐标失效。
- 点击不等于生效。事件发出去了，应用可能没接受，也没有读回证据。
- 没有权限边界。一旦 agent 能注入输入，它就能操作任何前台应用，包括系统安全提示。

Cua 的答案，官方称为 [Computer-Use 2.0](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works)：agent 在同一个任务里，在代码、API 和图形界面之间切换；驱动负责观察、动作和验证，模型只负责决策。它把“桌面”抽象成一个可查询、可授权、可验证的工具面，而不是一段模拟鼠标的脚本。

这也是一个正在转型的仓库。当前 [README](https://github.com/trycua/cua) 以 Cua Spaces 为主入口，同时包含 Cua Driver、Lume、CUA-S1 和 Cua Bench。过去常见的 `cua-computer`、`cua-agent`、`cua-som`、`cua-core` 已被列入 deprecated 表，分别由 `cua` SDK 或 Cua Driver 取代；README 甚至明确提醒 `cuabot` 存在已知安全问题，不应继续运行。**读这个仓库的第一个坑，是拿旧教程套新代码。**

目标用户可以分成四类：

- **Agent harness 作者**：Claude Code、Codex、Cursor 一类工具，希望通过 MCP 直接获得桌面工具。
- **桌面应用开发者**：想把 computer-use 嵌进自己的签名应用，复用应用已有的系统权限。
- **自动化/E2E 团队**：需要在真实桌面应用上跑端到端验证，而不是只测 Web。
- **机器与沙箱运营者**：用 Spaces、Lume 或自建云主机托管“给 agent 用的电脑”。

## 深入分析

### 1. 仓库地图：五个产品，一个驱动核心

`trycua/cua` 已经不是单一库，而是一个多产品 monorepo。先建立地图，后面才不会把不同层的能力混在一起。

| 组件 | 职责 | 与 Driver 的关系 |
| --- | --- | --- |
| **Cua Driver** | 桌面观察、输入、权限、会话、MCP/CLI/SDK | 本文主线，UI 层 |
| **cua SDK / CLI** | 沙箱、镜像、本地运行时、Spaces 生命周期 | 上层编排；沙箱内用 guest 服务提供桌面工具 |
| **cua-spacesd** | 沙箱内守护进程（端口 3211）：进程、文件、桌面、流 | 与 Driver 是不同协议边界，不是 Driver 的内部模块 |
| **Cua Spaces** | macOS 桌面应用：Space、Teleport、多人协作 | 产品外壳，内置并管理 Driver |
| **Lume** | Apple Silicon 上的 macOS/Linux 虚拟机 | 提供真实桌面环境 |
| **Cua Bench** | 任务、评测、轨迹导出 | 用 Driver 或沙箱执行任务 |
| **CUA-S1** | 面向表单等场景的小型决策模型 | 可选模型层，可调用 Driver 执行 |

一个容易被忽略的边界：`libs/cua` 的 [README](https://github.com/trycua/cua/blob/main/libs/cua/README.md) 明确把 cua SDK 描述为“机器生命周期 + 环境服务”的编排层，桌面输入则通过 cua-driver 或 cua-spacesd 提供；Spaces 的媒体流走独立的 `rcdp.v2` 媒体协议。**不要把 RCDP、Driver ABI、Driver envelope 混成一套协议**，它们服务于不同层。

本文聚焦 Driver，因为它是“agent 如何真正操作桌面”这一层；Spaces、Lume、Bench 只在边界处出现。

### 2. 入口：同一份 `main`，四种运行时归属

Cua Driver 的入口在 [`libs/cua-driver/rust/crates/cua-driver/src/main.rs`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cua-driver/src/main.rs)。`main()` 先做构建信息、早期退出、遥测初始化，然后进入 `dispatch()`；`dispatch()` 解析 CLI 命令，把 `mcp`、`call`、`serve`、`connect`、`doctor`、`permissions` 等分派到不同处理函数。所有操作系统共用同一份 `main`，平台差异由 `platform_main` 和 `cfg(target_os)` 选择。

关键分叉在 `run_mcp()`：它调用 `mcp_uses_direct_runtime()`，决定这个 stdio MCP 进程是**自己拥有运行时**，还是**代理到守护进程**。判断逻辑在测试里被固定成契约：

- macOS 默认走守护进程，`--direct` 才自己拥有运行时；
- Linux/Windows 默认自己拥有运行时，除非显式给了 `--socket`；
- 嵌入模式必须提供私有 socket，否则直接报错；
- `--direct` 与 `--socket` 互斥。

原因不是审美，而是操作系统身份。macOS 把 Accessibility 和 Screen Recording 授权归给“责任应用”，也就是 `CuaDriver.app`（`com.trycua.driver`），而不是启动它的终端；Windows 的 SSH 进程若在 Session 0，根本看不到用户桌面，必须由用户会话里的守护进程代劳。**守护进程存在的首要理由是身份，不是性能。**

```mermaid
flowchart TD
  accTitle: Cua Driver 的运行时边界
  A["Agent 或应用"] --> B["MCP stdio / CLI"]
  A --> C["Python / TS SDK（UniFFI）"]
  B --> D{"谁拥有运行时"}
  C --> D
  D -->|"Linux / Windows 默认"| E["进程内 Runtime"]
  D -->|"macOS 默认"| F["CuaDriver.app 守护进程"]
  D -->|"显式 socket"| F
  D -->|"私有子进程"| G["Private Worker"]
  D -->|"远程 channel"| H["Remote Backend"]
  E --> I["SdkAdapter"]
  F --> I
  G --> I
  H --> I
  I --> J["ToolRegistry：授权 / 会话 / 捕获"]
  J --> K["平台 crate：AX / UIA / AT-SPI"]
```

这张图要看的是**边界，而不是调用顺序**：上半部分是客户端接入方式，中间是“谁持有权限、会话和桌面连接”，下半部分才是真正的工具注册表与平台实现。四条运行时路径最终汇入同一个 `ToolRegistry`，这是 Cua 能做到“换传输不换语义”的原因。

代价也很直接：同一份代码要维护四种后端。`CuaDriver` 的 `DriverBackend` 枚举里是 `Embedded`、`Daemon`、`PrivateWorker`、`Remote`；进程内运行时还是单例，重复创建会返回 `RuntimeAlreadyExists`。这解释了为什么 `create()` 在不同平台行为不完全一样：macOS 上它优先连接或启动 `CuaDriver.app`，其他平台才是纯进程内。SDK 文档也给了显式开关：`embedded=True` / `{ embedded: true }` 可以强制进程内，但 macOS 上会失去 TCC 归属和 agent 光标覆盖层。

### 3. 一次 `click` 的旅程

把场景收窄：agent 已经通过 `get_window_state(pid, window_id)` 拿到窗口的无障碍树和截图，选中了一个 `element_token`，现在要点击它。下面这条链路对应 `cua-driver mcp` 的典型 direct 路径；macOS 默认路径只是中间多一段 UDS 转发。

```mermaid
sequenceDiagram
  accTitle: 一次 tools/call 的转发路径
  participant Agent as Agent
  participant Proxy as MCP 代理
  participant Daemon as 守护进程
  participant Adapter as SdkAdapter
  participant Registry as ToolRegistry
  participant OS as 平台与 App
  Agent->>Proxy: tools/call click
  alt macOS 默认路径
    Proxy->>Daemon: UDS 转发 + 会话标识
    Daemon->>Adapter: invoke_raw
  else Linux / Windows 或 --direct
    Proxy->>Adapter: invoke_raw
  end
  Adapter->>Registry: call_tool_from_trusted_adapter
  Registry->>Registry: 参数归一化与目标解析
  Registry->>Registry: 风险分类与授权
  Registry->>Registry: 会话准入与 capture scope
  Registry->>OS: 后台元素或像素动作
  OS-->>Registry: 应用状态
  Registry-->>Adapter: ActionResult
  Adapter-->>Agent: content + structuredContent
```

这张时序图的关键在**两道门**：`SdkAdapter` 负责把传输层的 JSON 变成受信任的适配器调用，`ToolRegistry` 负责授权和会话准入。两者都在平台动作之前，因此“先检查、后执行”不是口号，而是代码顺序。

拆开看：

1. **传输层准入**。MCP 代理逐行读取 JSON-RPC，解析失败返回 `parse_error`，通知直接丢弃；`tools/call` 会先经过协议会话校验和工具形状校验。direct 路径还会给参数盖上 `_session_id` 与 `_transport_session_id`，这些下划线字段在注册表边界会被剥离，调用方无法伪造。
2. **适配器**。`SdkAdapter::invoke_raw()` 处理 `start_session` / `end_session` 的串行化、会话墓碑和 capture scope 镜像，然后调用 `call_tool_from_trusted_adapter()`。守护进程路径还会维护一条长期控制连接：启动时发送 `session_begin`，之后只读不写；代理进程退出、崩溃甚至被 `SIGKILL`，内核关闭 socket，守护进程读到 EOF 就回收该会话。**会话存活与否绑定在连接上，而不是靠退出钩子。**
3. **注册表**。这是 [`tool.rs`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cua-driver-core/src/tool.rs) 里的 `invoke_authorized_unannotated()`：先剥离保留参数，再做别名归一化和标量强制转换（例如把字符串 `"false"` 按 schema 转成布尔），接着规范化 `target`、检查 `delivery_mode`，然后调用 `authorize_tool_call_with_context()`。源码注释把理由写得很直白：授权必须放在这个共享边界，否则 `CuaDriver::create()` 就能绕过策略、权限模式和风险审查直接调用平台工具。
4. **会话准入**。授权通过后，调用才进入会话生命周期：没有显式 `session` 就创建/复用隐式会话，`in_flight` 加一；此时如果 `end_session` 或空闲清扫到达，结束会被推迟到这次调用完成。随后检查 capture scope 和工具的目标模态。
5. **平台动作**。平台 crate 执行元素动作（macOS `AXPerformAction`、Windows UIA Invoke、Linux AT-SPI）或像素动作，返回 `ActionResult`。结果里包含 `effect`、`route`、`delivery`、`evidence`，例如 `{"effect":"confirmed","route":"accessibility","delivery":{"mode":"background"},"evidence":[{"kind":"value_readback"}]}`。
6. **结果整形**。代理把内部结果映射成 MCP 的 `content` + `structuredContent`。这里有个容易踩的坑：**工具级失败仍然是 JSON-RPC 成功**，只是 `result.isError = true`，并在 `structuredContent.code` 里放错误码；策略拒绝也是工具错误而不是传输错误。客户端如果只看顶层 `error`，会把拒绝当成成功。

失败分支同样被设计成可读状态，而不是异常字符串：

| 情况 | 返回 |
| --- | --- |
| JSON 解析失败 | JSON-RPC `parse_error` |
| 本地策略拒绝 | `isError: true`，`code: permission_denied`，不连接守护进程 |
| 工具执行失败 | `isError: true`，`code: tool_invocation_failed`，附 `exit_code` |
| 会话已结束 | `session_ended`，提示重新 `start_session` |
| 会话被其他传输持有 | `session_owned_by_other_transport`，并给出 `owner_transport` |
| 元素 token 过期 | `stale_element_token`，应重新快照而不是重试同一 token |
| 平台部分执行 | `effect: partial`，报告已知/未知效果并保留可恢复清理状态 |

### 4. 会话：连接不是会话

会话模型是 Cua 里最容易被低估的部分。它不只管“一次对话”，还管光标覆盖层、录制、配置覆盖、浏览器绑定和授权租约；这些状态必须知道“谁拥有、何时结束、结束后谁能重建”。

```mermaid
stateDiagram-v2
  accTitle: 会话的生命周期与回收
  [*] --> Active: 首次调用或 start_session
  Active --> Ending: 结束请求且仍有在途调用
  Ending --> Ended: 在途归零并完成清理
  Active --> Ended: 结束请求且无在途调用
  Active --> Ended: 空闲 5 分钟且无在途
  Ended --> Active: 空闲回收后属主再调用
  Ended --> Active: start_session 重建显式结束的标签
  Ended --> [*]: 运行时关闭或 revoke
```

这张状态图要看的是**三种“结束”不是一回事**。核心代码把结束原因分成 `Explicit`、`Idle`、`TransportClosed`，它们决定后续的复活规则：

- **显式结束**（`end_session` 或运维 revoke）：普通调用继续被拒绝，直到显式 `start_session`。这是真正的墓碑。
- **空闲回收**：属主的下一次普通调用可以重建会话。`DEFAULT_SESSION_IDLE_TTL` 是 5 分钟，可用 `CUA_DRIVER_RS_SESSION_IDLE_TTL_SECS` 调整。
- **传输关闭**：如果标签不是被显式结束的，属主关闭后，其他传输可以接手这个标签；但已关闭的传输自己再发迟到调用，会得到 `TransportClosed`，不能复活任何东西。

实现上，每个会话标签有一个单调递增的 `EpisodeId`。这样“上一段授权”与“下一段授权”可以区分，旧 episode 里批准的敏感操作不会因为标签复用而自动继承。会话结束还要等在途调用归零，再依次执行清理钩子（停止录制、移除光标、清理平台配置覆盖）；`end_session` 甚至会把清理失败当作错误上报，而不是假装撤销成功。

对使用者的直接含义：

- 长任务不要依赖“连接一直活着”。只要持续调用，空闲计时会被刷新；但真正的断线重连应重新观察，不要复用旧 `element_token`。
- `session` 标签是给人看的名字，**不是凭证**。一个连接不能用标签去操作另一个连接的会话；共享同一块屏幕时，输入会被桌面通道串行化，忙时返回 `input_busy`。
- 想要可预测的清理，显式 `end_session` 比等 TTL 更好；录制和光标覆盖层都挂在会话上。

### 5. 授权：在传输之下，且在启动时锁定

Cua 的授权模型有三层，顺序不能乱：**启动时锁定权限模式 → 每次调用做风险分类与策略判定 → 具体资源适配器再要求同意/授权**。

先看模式。`standard` 是默认的“无提示自动化”，适合普通任务；`bounded` 只允许经过审查的 manifest 中的工具和资源；`unrestricted` 必须配合 `--dangerously-bypass-approvals`，并且启动时会打印醒目警告。模式属于拥有运行时的进程，启动后不能由工具调用改变；`cua-driver mcp` 和嵌入宿主用环境变量 `CUA_DRIVER_PERMISSION_MODE` 等指定，`serve` 用命令行参数。`--grant existing-profile` 只在 `standard` 下合法，因为它是“附加授权”而不是“降低模式”。

再看风险分类。[`authorization.rs`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cua-driver-core/src/authorization.rs) 把工具调用映射到 R0–R4，并组合不同的 enforcement adapter：

| 风险级别 | 典型操作 | 说明 |
| --- | --- | --- |
| R0 | `health_report`、只读诊断 | 不触及用户资源 |
| R1 | 桌面输入、隔离浏览器配置 | 常规自动化 |
| R2 | 窗口/桌面观察、浏览器绑定输入、历史查询 | 涉及用户窗口或已登录会话 |
| R3 | 文件传输、下载、关闭进程、无界页面脚本 | 有外泄或破坏性后果 |
| R4 | 操作系统安全/同意提示 | 只允许受信任宿主在工具路径之外发起 |

未知工具不会默认放行，而是落到 `Unclassified` 并拒绝——源码测试明确要求“没有审查过的风险分类”必须失败。策略文件也是 fail closed：`CUA_DRIVER_POLICY_FILE` 未设置时保持向后兼容的无策略行为；一旦设置但文件不存在或加载失败，守护进程拒绝启动，而不是悄悄无约束运行。策略支持 YAML 和 Rego，Rego 在进程内用 Regorus 评估，不需要 OPA 服务。

授权点的位置同样关键。`authorize_tool_call_with_context()` 在 `ToolRegistry` 内、平台动作之前执行；传输层可以为了防御提前拒绝，但那些检查必须无副作用，真正的同意/授权适配器只在这个边界下游运行，避免一次调用弹两次确认。macOS 的权限门还提供了一个 `permissions_pending` 状态：宿主还没确认 TCC 授权时，工具清单仍可读，但所有动作在分发前被拒绝，不会“先做一半再报权限不足”。

这套设计的取舍是：**安全边界清晰，但配置成本前移**。团队必须在启动脚本、打包签名、MDM 配置和策略文件上一次性做对；换来的是 agent 无法在运行中自我扩权。

### 6. 动作阶梯：把“不确定”变成可路由状态

Cua 最重要的交互设计是“背景优先的动作阶梯”。它不是“先试元素，失败再试坐标”这么简单，而是把每次动作的结果建模成可判定的状态，让 agent 知道下一步该爬哪一阶。

```mermaid
flowchart TD
  accTitle: 背景优先的动作阶梯
  A["get_window_state：树 + 截图"] --> B{"目标类型"}
  B -->|"element_token"| C["元素动作：AX / UIA / AT-SPI"]
  B -->|"x, y"| D["像素动作：后台投递"]
  C --> E{"effect"}
  D --> E
  E -->|"confirmed"| F["完成：读回已验证"]
  E -->|"unverifiable / suspected_noop / partial"| G{"是否存在下一阶"}
  E -->|"refused"| R["读取 refusal.code 并修正"]
  G -->|"px"| H["改用像素目标"]
  G -->|"page"| I["改用浏览器 CDP 工具"]
  G -->|"foreground"| J["提升窗口并前台投递"]
  H --> E
  I --> E
  J --> E
  R --> A
```

图的顺序就是官方文档里的阶梯：**元素、背景 → 像素、背景 → 页面（CDP）→ 前台**。第一阶是唯一能被驱动自己验证的，因为它可以通过无障碍接口读回值；像素和前台投递只能报告“事件已送达”，不能证明“应用已接受”。所以 `verified` 只在无障碍读回时为 `true`，Electron、Catalyst 和 Web 内容可能出现“回声写入”——事件到了，状态没变——此时结果是 `unverifiable`，并建议升到下一阶。

`escalation` 是这套模型的核心输出：`{recommended: "px" | "page" | "foreground", reason}`。它把“失败了”翻译成“下一步做什么”，而不是让 agent 盲目重试。拒绝也被纳入契约：`stale_element_token` 意味着重拍快照，不是元素路由坏了；Wayland 下 `background_unavailable` 是平台边界，不是驱动 bug；感知扩展的 `capture_expired` 表示截图超过 60 秒，必须重新捕获。

这也解释了 Cua 为什么在某些平台上“看起来不够能干”。官方平台矩阵写得很清楚：标准 Wayland 下，普通客户端无法向未聚焦、被遮挡的窗口注入原始输入，驱动选择拒绝而不是冒险把字打到别的应用；Qt 6 应用在 Hyprland 后台只接受点击、滚动、拖拽，不接受按键，驱动会返回 `client_drops_background_keys`。**拒绝是产品契约的一部分**，这比“偶尔成功、偶尔打错窗口”更可运维。

验证方法同样值得借鉴：每个支持的能力是 Rust harness 目录里的一个 cell（动作 × 元素/像素 × 后台/前台 × 窗口/桌面 × 应用表面），只有在应用或桌面自己拥有的状态发生变化时才算通过；静默成功不算通过。这套“以应用状态为准”的验收，比截图比对更接近真实。

### 7. 契约与多语言：C ABI、UniFFI 与严格 schema

Cua Driver 同时提供 Rust、Python、TypeScript 三种程序化入口，但它们不是三套实现。稳定边界是一份版本化的 C ABI：`rust/include/cua_driver_abi.h` 由 Rust 的 `#[repr(C)]` 导出生成，CI 用 `--check` 保证实现与发布头文件不漂移。UniFFI 生成的是语言绑定和私有 FFI 脚手架，**不是**对外的稳定 C 契约；这个区分很重要，因为应用可以依赖 `cua_driver_*_v1`，但不应该依赖 UniFFI 的内部符号。

版本不是单一版本号，而是四个维度分别校验：`contract_version`、`tools_list_schema_version`、`capability_version`、`mcp_protocol_version`。守护进程客户端在连接时会拒绝不匹配的守护进程，避免“工具清单能列出来，但结果 schema 对不上”的半兼容状态。`DaemonBackend::compatible_metadata()` 还刻意不缓存协商结果，因为一个本地 socket 路径可能被替换后的守护进程重新绑定；每次重新确认虽然多一次开销，但换来了进程代际的正确性。

类型系统上也做了取舍：跨平台的“可移植子集”有严格的 Rust 输入/输出类型，平台相关的富 schema 仍然保留在各自的 handler 里；两者通过契约清单和 CI 矩阵对齐。动作工具共享一个封闭的 `ActionResult` 输出 schema，连拒绝结果也要满足它，否则严格的 MCP 客户端会在本地校验时把拒绝消息丢掉——这正是代理测试里专门覆盖的场景。需要探索未建模能力时，仍可用通用的 `call_tool()` 逃生口。

代价是代码生成和版本锁步：Rust 契约、UniFFI 绑定、Python wheel、npm 包、守护进程和 SDK 必须一起发版；Python wheel 会打包二进制，npm 包不打包，需要应用自己分发签名可执行文件。对单语言小项目，这是一笔不小的工程税；对需要长期维护多语言 SDK 的项目，它避免了“三套实现三种行为”。

### 8. 设计取舍与证据边界

把前面的机制收拢，可以看到五组明确的取舍：

1. **身份 vs 简洁**：守护进程让 macOS TCC 和 Windows 交互式会话可用，但也带来 socket、生命周期、版本协商和“`create()` 在 macOS 上其实可能连守护进程”的认知成本。
2. **后台优先 vs 覆盖率**：背景投递保住了用户的焦点和鼠标，但在 Wayland、Qt 按键、部分 Chromium 手势上只能拒绝或升级到前台；Cua 选择把边界写进契约。
3. **严格契约 vs 灵活扩展**：封闭的 `ActionResult`、四维度版本校验、平台 schema 分层，让跨语言行为可预测，但新工具和新平台的接入更慢。
4. **会话隔离 vs 共享桌面**：会话能隔离状态和授权，但所有会话仍共享一块屏幕、一个键盘和一个焦点；输入必须串行化，这会限制并行吞吐。
5. **开源核心 vs 商业外壳**：Driver 和大部分 SDK 是 MIT；Spaces、cua-spacesd、Driver Bench 是 FSL-1.1-MIT；可选的 `cua-perception` 扩展是 AGPL-3.0-only，且不随 MIT 主体分发。把 Driver 嵌进商业产品前，必须逐目录确认许可，而不是只看根 LICENSE。

需要明确标注的证据边界：

- 本文的调用链结论来自 `main` 分支源码与官方文档的交叉核对，**没有实际运行驱动**；平台动作的实现细节（例如 macOS 如何构造 SkyLight 事件）没有逐行阅读，相关描述以官方平台矩阵为准。
- DeepWiki 上下文中的 RFC 2447 已被 RFC 2549 supersede；RFC 2512 被标注为历史设计记录。RFC 2549 描述三种拓扑，而当前 `DriverBackend` 有四种（多出 `Remote`），说明实现已经超出 RFC 文本；`Remote` 的生产可用性本文未验证。
- `cua-spacesd` 与 `cua-driver` 是两个独立组件，前者不是后者的内部协议；沙箱内“无需安装 Driver”是因为 guest 服务捆绑了桌面工具，而不是 Driver 变成了 spacesd。
- 仓库版本迭代很快，文中 `contract_version 0.9.0`、MCP 协议版本等具体数字只代表写作时点的契约 README；接入时应以实际 release 和 `cua-driver doctor` 输出为准。

## 实践建议

### 最小上手：先让一个 agent 算对 `6 × 7`

官方 quickstart 的路径最短，也最能暴露平台问题。以下命令在目标桌面会话里执行，不要放在无图形界面的 SSH 会话里。

```bash
# macOS / Linux
/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"

# macOS：启动安装后的 App，让 TCC 把授权记在 CuaDriver 上
cua-driver permissions grant

# 确认守护进程可达、环境可用、能看到应用
cua-driver status
cua-driver doctor
cua-driver call list_apps

# 连接已安装的 agent（Claude Code、Codex、Cursor 等）
cua-driver connect
```

如果要手动注册 MCP，Claude Code 的命令是：

```bash
claude mcp add --transport stdio cua-driver -- cua-driver mcp
```

对拒绝图片输入的文本模型，加上 `--text-only`；它会把所有 `include_screenshot` 强制为 false，并把驱动仍返回的图片替换成文本说明。注意 `--text-only` 不能与 `CUA_DRIVER_MCP_ENVELOPES=1` 同时使用。

然后给 agent 一个必须读回应用状态的指令，而不是只问算术：

> 用 Cua Driver 打开系统计算器，计算 6 × 7，并从一次新的窗口快照里读回显示结果。

验收标准不是“答案是 42”，而是：计算器窗口显示 42，agent 的报告来自最后一次读取；同时你自己的窗口、键盘焦点和鼠标没有移动。移动的 cursor 是 agent 的覆盖层，不是真实指针。

### 在应用里嵌入：SDK 的最小闭环

Python 侧先安装 `cua-driver`，然后保持一个 `CuaDriver` 实例，显式结束会话并关闭：

```python
import asyncio

from cua_driver import CuaDriver, EndSessionInput, GetDesktopStateInput


async def main() -> None:
    driver = CuaDriver.create()
    try:
        result = await driver.get_desktop_state(
            GetDesktopStateInput(session=None, screenshot_out_file=None)
        )
        if result.is_error:
            raise RuntimeError(result.text)
        print(result.images[0].mime_type)
    finally:
        await driver.end_session(EndSessionInput(session=None))
        await driver.shutdown()


asyncio.run(main())
```

三个容易忽略的规则：

- macOS 上 `create()` 默认优先连接或启动 `CuaDriver.app`；只有没有安装 App，或显式 `embedded=True`，才是纯进程内。进程内模式没有 AppKit 主线程宿主，画不出 agent 光标，TCC 也会归给宿主进程。
- `click` 返回 `ActionResult` 只代表动作被处理，不代表 UI 变了；要用第二次 `get_window_state` 读回值。`element_token` 属于某一次快照，过期后重新快照，不要复用。
- 调用超时可能已经到达操作系统。捕获 `DriverError.ActionInterrupted` 时先看 `NotStarted`、`Completed`、`Unknown`，`Unknown` 不要盲目重放；先检查独立后置条件。

TypeScript 的结构相同（`CuaDriver.create()`，`shutdown()` 后还要 `uniffiDestroy()` 释放原生句柄），方法名用 camelCase，桌面方法镜像 MCP 工具。

### 生产接入检查清单

1. **确认桌面会话**：Windows 必须是交互式用户会话，不能是 Session 0；Linux 需要 X11/XWayland + AT-SPI 2；原生 Wayland 要显式开 `CUA_DRIVER_RS_ENABLE_WAYLAND=1` 并接受合成器差异。
2. **先解决权限，再谈自动化**：macOS 两个 TCC 授权必须人工或 MDM 完成；托管机用 PPPC payload，`ScreenCapture` 设为允许标准用户自行开启。授权变更后通常要重启驱动。
3. **选对运行时归属**：单应用内嵌优先 `create()`；需要多个客户端共享桌面，用 `cua-driver serve --socket` + `mcp --socket`；签名桌面应用对外提供能力，用 `EmbeddedCuaDriverHost`，并且必须由持有权限的 App 进程调用 `start()`。
4. **把权限模式写进启动配置**：默认 `standard`；批量、无人值守用 `bounded` + 审查过的 manifest；`unrestricted` 只放在一次性或完全可信环境，并保留启动警告。
5. **加策略文件**：用 `CUA_DRIVER_POLICY_FILE` 做 deny-by-default，至少限制 `launch_app`、`kill_app`、文件下载和坐标范围；策略加载失败应当让启动失败，而不是降级。
6. **为失败设计流程**：把 `effect`、`refusal.code`、`escalation` 当成状态机输入；`confirmed` 才继续，`unverifiable` 先重新观察，`refused` 按 code 修正，不要用同一参数重试。
7. **控制延迟预算**：每个输入动作后可能等待窗口变化，macOS 约 1000 ms、Linux X11 前台约 800 ms；批处理步骤约 120 ms。可用 `CUA_DRIVER_WINDOW_CHANGE_TIMEOUT_MS` 和 `CUA_DRIVER_BATCH_PACING` 调整；按键间隔在 macOS 默认 8 ms，可用 `CUA_DRIVER_KEY_GAP_MS` 改。
8. **慎用视觉感知**：`cua-perception` 是单独安装的 AGPL 扩展，解析一张截图约 2–2.5 秒（macOS）、3.5–4 秒（Linux）、8–9 秒（Windows）；优先用无障碍树或浏览器 DOM。基于区域的点击必须携带同一张截图的 `capture_id`，一次性使用，60 秒过期。
9. **检查许可边界**：Driver 是 MIT；Spaces、cua-spacesd、Driver Bench 是 FSL-1.1-MIT；perception 扩展是 AGPL。把 Spaces 或 perception 作为托管服务提供前，先读 `legal/LICENSING.md` 和第三方 notices。
10. **留好运维出口**：`cua-driver doctor`、`status`、`sessions`、`stop` 应纳入部署脚本；不需要遥测就执行 `cua-driver telemetry disable`；升级时成对更新守护进程与 SDK，避免版本协商失败。

### 适用与不适用

| 适合 | 不适合 |
| --- | --- |
| 需要在真实桌面应用上操作、且应用没有 API 的场景 | 无图形界面的 headless 服务器、纯 CI 容器 |
| 希望 agent 在后台工作、不抢用户焦点的助手 | 要求 100% 后台注入所有应用的场景（Wayland、Qt 按键、部分 Chromium 手势会拒绝） |
| 需要审计每一次动作和拒绝原因的团队 | 只需要 Web 自动化、且 Chrome DevTools 已够用的场景 |
| 要在 macOS/Windows/Linux 上提供一致工具面的 SDK 作者 | 不能接受代码生成、版本锁步和多语言打包成本的单人项目 |
| 已有签名桌面应用、想把自身权限借给外部 agent | 不愿处理 TCC、MDM、签名和更新链路的团队 |

### 采用成本

| 成本项 | 现实影响 | 缓解方式 |
| --- | --- | --- |
| 平台权限 | macOS 首次安装要人工点两次；托管机要走 MDM | 预制 PPPC，CI/VM 用受控 VNC 授权 |
| 运行时打包 | macOS 需要签名 `CuaDriver.app`；npm 包不带二进制 | 用 Python wheel 或自行分发签名资源 |
| 平台差异 | Wayland、GNOME/KDE、Windows 完整性级别各有边界 | 先读 platform-support 矩阵，按目标平台做能力探测 |
| 延迟 | 每次输入后可能等待窗口变化；感知扩展是秒级 | 批处理、缩短等待、优先无障碍/DOM |
| 许可 | Spaces/spacesd 是 FSL，perception 是 AGPL | 只嵌入 MIT 部分，或单独评估商业许可 |
| 版本 | 契约、绑定、守护进程必须同步 | 固定 release，CI 跑版本校验与契约测试 |

## 参考来源

**仓库与源码**

- [trycua/cua 主仓库](https://github.com/trycua/cua)：产品总览、安装方式、deprecated 包与许可说明。
- [Cua Driver README](https://github.com/trycua/cua/blob/main/libs/cua-driver/README.md)：MCP/CLI/SDK 三种接入面、权限模式、macOS 进程身份、发布与技能包。
- [Rust workspace README](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/README.md)：crate 划分、构建、测试与策略文件格式。
- [`cua-driver/src/main.rs`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cua-driver/src/main.rs)：CLI 分派、`run_mcp`、direct/daemon 选择、权限模式启动配置。
- [`cua-driver/src/proxy.rs`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cua-driver/src/proxy.rs)：stdio MCP 循环、控制连接与 `session_begin`、工具结果整形。
- [`cua-driver/src/sdk_adapter.rs`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cua-driver/src/sdk_adapter.rs)：会话墓碑、`invoke_raw`、`call_tool_from_trusted_adapter`。
- [`cua-driver-sdk/src/lib.rs`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cua-driver-sdk/src/lib.rs)：`CuaDriver`、四种 `DriverBackend`、UniFFI 导出与契约版本校验。
- [`cua-driver-sdk/src/runtime.rs`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cua-driver-sdk/src/runtime.rs)：运行时创建、准入状态、授权注册表、生命周期维护线程。
- [`cua-driver-core/src/tool.rs`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cua-driver-core/src/tool.rs)：统一分发边界、参数归一化、授权调用点、桌面输入串行化。
- [`cua-driver-core/src/session.rs`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cua-driver-core/src/session.rs)：episode、结束原因、墓碑、空闲回收与清理钩子。
- [`cua-driver-core/src/authorization.rs`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cua-driver-core/src/authorization.rs)：风险级别、enforcement adapter、权限模式行为矩阵。
- [contract/README.md](https://github.com/trycua/cua/blob/main/libs/cua-driver/contract/README.md)：生成式契约、可移植子集、版本字段与绑定生成流程。

**官方文档**

- [How Cua Driver works](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works)：观察、目标、动作阶梯、`effect`/`escalation`、运行时归属、感知扩展。
- [Quickstart](https://cua.ai/docs/cua-driver/quickstart)：安装、TCC 授权、`doctor`、连接 agent、验收方式。
- [Platform support](https://cua.ai/docs/cua-driver/concepts/platform-support)：操作系统、Linux 窗口系统、浏览器路由的已证能力与边界。
- [Use the SDK](https://cua.ai/docs/cua-driver/guides/use-the-sdk)：Python/TypeScript 构造器、嵌入宿主、动作验证与延迟参数。
- [Set permissions](https://cua.ai/docs/cua-driver/guides/permissions)：`standard`/`bounded`/`unrestricted` 的运维语义。
- [libs/cua README](https://github.com/trycua/cua/blob/main/libs/cua/README.md)：cua SDK、cua-spacesd、媒体协议与机器生命周期的分层。

**DeepWiki 上下文**

- [trycua/cua DeepWiki 检索](https://deepwiki.com/search/fc26cc4c-5312-46ad-adfa-91b3402cbc8c)：RFC 2447/2512/2549/3007 的架构摘要；本文把它当作设计线索，并用当前源码核对，未把 RFC 当作运行时事实。
