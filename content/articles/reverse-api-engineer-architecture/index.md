---
slug: reverse-api-engineer-architecture
title: Reverse API Engineer 架构拆解：从浏览器抓取到可运行客户端
summary: 围绕一次网站抓取到 API 客户端生成的真实运行，拆解浏览器捕获、HAR 复用、多 SDK 适配、运行生命周期、隔离去值流水线与原子提交，并给出可迁移的最小实现路径。
topics:
- ai-coding
- open-source
tags:
- architecture
- coding-agent
- cli
language: zh
status: published
access: free
published_at: 2026-12-25
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/kalil0321/reverse-api-engineer
  references:
  - https://deepwiki.com/kalil0321/reverse-api-engineer
  generated_at: 2026-12-25T05:05:02.576Z
---

## 核心结论

- 这个项目的最小单位不是一次命令，而是一条 **运行记录**。捕获、工程化、历史、文件同步和结果都围绕 `run_id` 组织，因此同一份 HAR 可以被反复重放。
- **HAR 是捕获与生成之间的契约**。浏览器提供方决定是否留下 HAR；`chrome-mcp` 直连用户 Chrome 但不保存 HAR，因此 ==没有 HAR 就没有 `engineer` 重放==。
- 多 SDK 的差异被压在 **Engineer 适配器**里，运行生命周期则统一交给 `run_engine`。取消、同步停止、预算判定和部分结果不依赖具体模型协议。
- 隔离模式不是一段提示词，而是一条独立流水线：先做结构降维与值替换，再调用本机 Ollama，最后扫描密钥并原子替换输出目录。==敏感值在进入模型之前就已经被替换==。
- 最值得迁移的不是某个 SDK 用法，而是三条边界：**捕获产物边界、适配器边界、产物提交边界**。

## 背景

网站把数据放在内部 JSON 接口里，接口往往依赖登录态、Cookie、分页参数和临时签名。靠手抄 cURL 只能得到单次请求，靠直接抓页面又容易漏掉真实接口。这类工具要解决的是“在真实浏览器里走到目标页面，再把看到过的网络交换变成可执行客户端”。

`kalil0321/reverse-api-engineer`（下文简称 RAE）把这件事拆成多种可组合的路径。它当前版本是 `0.19.0`，本文以提交 `3a4443a` 的源码为准；未展开的厂商 SDK 内部协议不在推断范围内。

| 路径 | 入口 | 浏览器由谁驱动 | 是否留下 HAR | 能否再 `engineer` |
| --- | --- | --- | --- | --- |
| manual | 交互会话或 `agent` 的 manual 模式 | 用户 | 是 | 能 |
| agent + auto | `agent` | Playwright MCP | 是 | 能 |
| agent + chrome-mcp | `agent` | Chrome DevTools MCP | 否 | 不能，只能重新 `agent` |
| agent-browser | `agent` | Vercel agent-browser CLI | 是 | 能 |
| engineer | `engineer RUN_ID` | 不开浏览器 | 读取已有 HAR | 能反复执行 |
| isolated | `isolated` 设置或 `--isolated` | 不开浏览器，只处理 HAR | 只读 HAR | 不复制、不运行 |

> 说明：下文代码块均来自已核对源码，注释已翻译为简体中文或为讲解补充；标注“节选”的片段省略了错误提示、清理分支或等价写法，保留关键约束。

以下从系统全景、组件拆解、运行链路与关键机制四个层次展开深入分析。

## 系统全景

先看一个贯穿全文的用例：用户要让 RAE 抓取某个 SaaS 后台的“项目列表”页，并生成一个可执行的 Python 客户端。这个页面需要登录，目标接口是页面加载后发出的 `/api/projects`。用户希望先留下录像，之后改提示词重生成，不希望每次重跑都重新登录浏览器。

这个用例同时暴露三个约束。第一，浏览器边界必须可替换：有时要用用户自己的 Chrome 登录态，有时需要隔离的无头浏览器。第二，生成阶段必须能脱离浏览器，否则调一次提示词就要重新走一遍页面。第三，若捕获里带着 Cookie 或令牌，敏感值不能原样进入远程模型。下面的组件图把这三点拆成三个边界。

```mermaid
flowchart TD
  accTitle: RAE 的分层组件与运行边界
  subgraph Local[本地 Python 进程]
    CLI([CLI 与会话]):::entry
    RUN[运行编排与同步]:::core
    ADA[SDK 注册与适配]:::core
    ISO[隔离工程器]:::core
    OUT[(事件流与历史)]:::store
  end
  subgraph Edge[进程外工具]
    BR[浏览器与 MCP]:::external
    LLM[模型或代理后端]:::external
  end
  HAR[(HAR 与产物)]:::store
  CLI --> RUN
  RUN --> ADA
  RUN --> ISO
  ADA --> LLM
  ADA --> BR
  BR -->|录制| HAR
  HAR -->|读取| ADA
  ISO -->|读取| HAR
  ADA --> OUT
  ISO -->|仅事件| OUT
```

图里只有左侧的 Python 进程持有运行状态；浏览器、模型和 MCP server 都在进程外。`HAR` 与产物是跨进程、跨模式的主要稳定接口。因此捕获可以在一次运行里发生，生成可以在另一次运行里发生，甚至可以用完全不同的 SDK。隔离工程器也复用同一个 HAR，但不经过 SDK 适配层。

| 子系统 | 组件 | 主要功能 | 调用方 | 输入与输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 交互与路由 | CLI 与会话 | 子命令、TTY 与 JSON 分流 | 用户 | 参数到运行结果 | 无持久状态 | `src/reverse_api/cli/commands.py:main` |
| 交互与路由 | 运行编排 | 解析 HAR、选 SDK、落历史、复制 | CLI 与 TUI | `run_id` 到结果字典 | `SessionManager` | `runs/engineering.py:run_engineer`、`runs/capture.py:run_auto_capture` |
| 引擎适配 | SDK 注册表 | 延迟加载 engineer 与 agent 类 | 编排层 | SDK 名称到类 | 无 | `engines/registry.py:Sdk` |
| 引擎适配 | Engineer 与 Runner | 提示词、工具、流、同步、终态 | 编排层 | 运行任务到 `RunOutcome` | `BaseEngineer` 内存与 `MessageStore` | `engines/base.py`、`engines/runner.py` |
| 捕获 | 浏览器模式与 HAR | 提供方选择、MCP 命令、录制 | Runner 与浏览器 | 页面操作到 HAR 1.2 | HAR 文件与浏览器 profile | `engines/agent.py:AgentMode`、`browser/har.py:Recorder` |
| 隔离与质量 | 隔离策略与降维 | 开关、来源过滤、值替换 | `run_engineer` | HAR 到结构观察 | 进程内单例策略 | `isolation/policy.py`、`isolation/traffic.py`、`isolation/shaper.py` |
| 隔离与质量 | 隔离提交校验 | 文件白名单、密钥扫描、原子替换 | 隔离工程器 | 文件集合到 `isolated` 目录 | 输出目录 | `isolation/engineer.py:_write` |
| 输出与持久化 | 事件与消息 | NDJSON 投影与 JSONL 追加 | Engineer | UI 钩子到流与日志 | JSONL 文件 | `output/stream.py:StreamingUIWrapper`、`engines/messages.py:MessageStore` |

为什么要在这里划线？捕获依赖浏览器与页面副作用，生成只依赖文件与模型；合并后离线重放就要重开浏览器。SDK 适配器各自处理协议，生命周期统一处理同步、取消与清理；下沉到每个适配器会出现多份不一致实现。隔离必须在工具和 SDK 之前生效，否则无法证明敏感值未离开机器。

| 合并边界 | 直接后果 | 可观察故障 |
| --- | --- | --- |
| 捕获与工程化合并 | 每次重生成都要重开浏览器 | 删除浏览器后无法重放；`chrome-mcp` 运行无法再工程化 |
| Runner 合并进各 SDK | 取消、同步停止、预算判定重复实现 | 取消后仍有 watcher 写入；部分结果丢失 |
| 隔离合并进提示词 | 原始值仍会进入托管模型 | 无法证明令牌未出本机；扫描无法在提交前拦截 |

**设计与实践**

- 核心设计与不变量：以运行记录为事务单位，以 HAR 为跨模式契约；==`engineer` 不依赖浏览器，普通运行的终态必须经过 Runner，隔离运行由独立提交路径收口==。
- 迁移实践：当系统有多个模型后端或多个采集前端时，先固定“产物格式 + 运行结果”两个契约，再拆适配器。代价是多一层序列化与目录管理；更简单的替代是单 SDK 且只跑一次，此时可以直接在一个函数里完成。最小实现至少保留产物可追溯、结束必清理两条契约。
- 边界测试：捕获完成后删除浏览器进程，再执行 `engineer`；预期仍能从 HAR 生成客户端，说明捕获与生成确实解耦。

## 核心组件逐一拆解

### 子系统一：交互、路由与历史

#### CLI 与会话入口

CLI 只做三件事：决定有没有子命令、决定能不能进入交互会话、决定输出是给人看还是给程序读。它不负责浏览器，也不负责模型协议。这样把“运行参数如何解释”与“运行如何执行”分开，脚本化调用和全屏 TUI 才能共用同一套后端。

```mermaid
flowchart TD
  accTitle: CLI 如何把一次调用分流到会话或运行
  A([用户命令]):::entry --> B{有子命令}:::core
  B -->|否| C{终端可用}:::warn
  B -->|是| D[agent 或 engineer]:::core
  C -->|否| X[打印帮助并退出]:::danger
  C -->|是| I([交互界面]):::ok
  D --> J{JSON 模式}:::core
  J -->|是| M([机器输出]):::ok
  J -->|否| I
```

没有子命令时，`main` 先判断 stdin 和 stdout 是否都是终端；如果不是，就打印帮助并以退出码 2 结束，避免在 CI 里等待 stdin。`agent` 和 `engineer` 在终端里默认进入 TUI，但 `--json`、`--json-stream` 与 `--no-interactive` 会关闭后续交互。这里的状态都来自命令参数和当前 TTY，不需要持久化。

`src/reverse_api/cli/commands.py` 中的 `main` 只保留入口分流：

```python
@click.group(invoke_without_command=True, context_settings=CONTEXT_SETTINGS)
@click.pass_context
def main(ctx: click.Context, show_schema_version: bool) -> None:
    # 先处理协议版本查询，避免启动任何运行依赖
    if show_schema_version:
        from ..output.payload import AGENT_JSON_SCHEMA_VERSION

        click.echo(str(AGENT_JSON_SCHEMA_VERSION))
        ctx.exit(0)

    if ctx.invoked_subcommand is None:
        # 没有子命令时只有终端才进入会话，防止在 CI 中永久阻塞 stdin
        if not start.in_terminal():
            click.echo(ctx.get_help(), err=True)
            sys.exit(2)
        start.open_session()
```

这段代码保证了一个可脚本化的边界：所有需要人的路径都必须显式拥有 TTY。副作用只发生在 `open_session`，参数解析本身不写文件，也不启动子进程。

**设计与实践**

- 核心设计与不变量：入口只做参数与终端能力判断，不承载运行逻辑；无子命令的非 TTY 调用快速失败。
- 迁移实践：当同一后端要被 TUI 与脚本同时调用时，把交互性作为显式参数传入，而不是在业务函数里读全局终端状态。代价是每个入口都要重复传递标志；更简单的方式是分别提供 `run_script()` 与 `run_interactive()`，最小契约是脚本入口必须能保证 stdout 只有结果。边界测试：在无 TTY 的管道中不传子命令运行，预期退出码为 2 且不等待输入。
- 设计启示：CLI 的职责越薄，后端越容易测试；TUI 只是另一种调用者，不应成为状态的所有者。

#### 运行编排与历史

运行编排回答三个问题：这次用哪份 HAR、走普通 Engineer 还是隔离工程器、结果何时写入历史。它不做模型调用，也不直接操作浏览器，而是把“解析运行、选择路径、落账”串成一个可回退的流程。

```mermaid
flowchart TD
  accTitle: 一次 engineer 运行如何选择隔离路径并落账
  A([engineer 入口]):::entry --> B{隔离已启用}:::core
  B -->|是| C[[隔离工程器]]:::core
  B -->|否| D{有可用 HAR}:::core
  D -->|否| E[返回缺失错误]:::danger
  D -->|是| F[装配 SDK Engineer]:::core
  C --> G[更新运行历史]:::store
  F --> G
  G --> H([复制到 scripts]):::ok
```

隔离路径在入口处就被截走，不会创建任何 SDK Engineer；普通路径才检查 HAR 并装配适配器。历史记录先于本地复制更新：只要模型产出了 `script_path`，即使随后复制失败，运行记录仍会保留产物位置。反过来，被中断或被预算截断的运行不会触发最终复制，避免把半成品当作完整客户端。

`src/reverse_api/runs/engineering.py` 中的 `run_engineer` 在调用模型后先落账，再决定是否复制。下面节选省略了 `additional_instructions`、`is_fresh`、`extras` 等参数，注释已翻译：

```python
result = run_reverse_engineering(
    run_id=run_id,
    har_path=har_path,
    prompt=prompt,
    sdk=sdk,
    output_dir=output_dir,
    enable_sync=enable_sync,
    output_language=output_language,
    output_mode=output_mode,
    interactive=interactive,
    json_event_sink=json_event_sink,
    max_cost=max_cost,
    sandboxed=sandboxed,
    resume_session=resume_session,
    cost_before=cost_before,
    on_session=on_session,
    **options,
)

# 先记录已完成的工作，再处理复制；复制失败不应抹掉运行结果
if result and result.get("script_path"):
    stopped = result.get("error") == "interrupted" or result.get("error_kind") == "budget_exceeded"
    missing = None if stopped else _missing_client_error(result)
    context.session_manager.update_run(
        run_id=run_id,
        sdk=sdk,
        output_mode=output_mode,
        usage=run_totals(spent_before, result.get("usage", {})),
        paths={} if missing and has_client(run_id) else {"script_path": result.get("script_path")},
    )
```

这里有两个容易漏掉的语义。第一，`stopped` 运行不检查客户端完整性，因为它本来就允许半成品；第二，重复工程化时如果本轮没有产出客户端，而历史上已有可用客户端，则不覆盖旧路径。对应用来说，这比简单的“成功就写、失败就删”更符合可恢复系统的行为。

**两个入口的差异**

| 入口 | 触发 | 主要输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| `run_auto_capture` | `agent` | prompt、URL、浏览器提供方 | 写 HAR、客户端、运行历史 | 返回带 `error` 的结果；预检失败时不建运行 |
| `run_engineer` | `engineer` 或重放 | `run_id`、HAR、prompt | 写客户端、更新历史、可选复制 | 缺 HAR 或隔离拒绝时在启动前返回错误 |

**设计与实践**

- 核心设计与不变量：运行历史是产物索引，不是模型日志；==先记录已完成的产物，再执行可能失败的复制==。被停止的运行不冒充成功。
- 迁移实践：当一次任务会产出文件、而文件后续还要被复制或发布时，先提交产物引用再做搬运。代价是历史里可能出现“路径存在但复制失败”的中间态，需要消费方处理；更简单的替代是复制成功后再写历史，但会丢失复制失败前的运行痕迹。最小契约是“路径可空、错误可区分、失败不清空已有可用路径”。边界测试：让最终复制抛出异常，预期历史仍保留 `script_path`，且再次工程化失败时不会覆盖旧路径。
- 设计启示：把历史当成可恢复索引，而不是成功日志，系统就能在部分失败后继续工作。

**设计与实践：交互与编排子系统**

- 分工与共同保证：CLI 只负责入口分流，运行编排负责选择路径与落账，`SessionManager` 负责跨进程合并。三者共同保证“任何用户可见结果都能追溯到一条运行记录”。
- 设计理念与取舍：交互性、隔离性、SDK 选择都在入口处显式判定，避免在深层函数里靠全局状态猜测。代价是参数传递链较长；换来的是脚本与 TUI 行为一致。
- 迁移实践：当多个命令共享同一套运行后端时，保留“入口只判路由、后端只返结果、历史先于搬运”的顺序。更简单的替代是把这些逻辑放进命令函数，但会让 TUI 与批处理分叉。最小契约是结果字典包含 `error_kind` 与 `script_path`，历史更新可幂等重试。
- 边界测试：两个进程同时完成不同 `run_id` 的历史更新，预期两条记录都保留；同时更新同一 `run_id` 时，后写者不得丢掉前一场已写入的产物字段。

### 子系统二：引擎适配与输出

#### SDK 注册表与延迟装配

RAE 支持 Claude、OpenCode、Codex 等多个后端，但启动时不导入它们。注册表把模块路径、类名、模型策略与能力标志放进冻结的数据对象 `Sdk`，选中后才 `importlib.import_module`，从而缩短启动时间并隔离可选依赖。

```mermaid
classDiagram
  accTitle: SDK 注册表与 Engineer 类型的组合关系
  class Sdk {
    +str name
    +str engineer
    +str agent
    +engineer_class() type~BaseEngineer~
    +agent_class() type~AgentMode~
  }
  class BaseEngineer {
    <<abstract>>
    +str run_id
    +Path har_path
    +analyze_and_generate() dict
  }
  class AgentMode {
    +str agent_provider
    +_browser_server() BrowserServer
  }
  class ClaudeEngineer
  class ClaudeAutoEngineer
  class OpenCodeEngineer
  class OpenCodeAutoEngineer
  class BrowserServer {
    +str name
    +str package
    +list args
  }
  Sdk ..> BaseEngineer : 延迟导入
  Sdk ..> AgentMode : 延迟导入
  BaseEngineer <|-- AgentMode
  BaseEngineer <|-- ClaudeEngineer
  BaseEngineer <|-- OpenCodeEngineer
  AgentMode <|-- ClaudeAutoEngineer
  ClaudeEngineer <|-- ClaudeAutoEngineer
  AgentMode <|-- OpenCodeAutoEngineer
  OpenCodeEngineer <|-- OpenCodeAutoEngineer
  AgentMode ..> BrowserServer : 生成
```

图里的组合关系来自真实的多重继承：`ClaudeAutoEngineer` 同时继承 `AgentMode` 与 `ClaudeEngineer`，`OpenCodeAutoEngineer` 同理。`AgentMode` 提供捕获能力，SDK Engineer 提供协议与流消费，二者组合后才是“能开浏览器的代理”。`Sdk` 本身只保存字符串路径，不保存类对象，因此注册表加载时不会触发任何 SDK 导入。类型注解只约束“返回的是一个 `BaseEngineer` 子类”，真正的导入失败与“此 SDK 不支持浏览器”都要到运行时才检查。

`src/reverse_api/engines/registry.py` 中的 `Sdk` 与 `_load` 把延迟装配写得很直白。下面节选省略模型选择辅助方法，注释已翻译：

```python
@dataclass(frozen=True)
class Sdk:
    name: str
    label: str
    engineer: str
    agent: str | None
    model_key: str
    default_model: str
    engineer_model: EngineerModel
    options: Callable[[Settings, str | None, Resume], dict[str, Any]]
    key_env: str | None = None
    caps_cost: bool = False
    sandboxes: bool = False
    check: Callable[[Settings], dict[str, Any]] | None = None

    def engineer_class(self) -> type[BaseEngineer]:
        return cast("type[BaseEngineer]", _load(self.engineer))

    def agent_class(self) -> type[AgentMode]:
        # 没有 agent 实现的 SDK 只在真正调用时失败，不拖垮注册表导入
        if self.agent is None:
            raise ValueError(f"{self.name} cannot drive a browser")
        return cast("type[AgentMode]", _load(self.agent))


def _load(path: str) -> Any:
    module, _, name = path.partition(":")
    return getattr(importlib.import_module(f"{__package__}.{module}"), name)
```

这种设计的代价是错误延迟暴露：某个可选 SDK 缺失依赖时，只有选中它才会失败。但换来的是基础安装不需要装齐所有运行时，这也解释了为什么 `pyproject.toml` 把 `manual`、`copilot`、`codex`、`antigravity` 放进可选依赖组。

**设计与实践**

- 核心设计与不变量：注册表只存元数据，不导入实现；==选中哪个后端，才加载哪个后端的依赖==。`agent is None` 必须在启动浏览器前拒绝。
- 迁移实践：当插件或后端依赖很重时，用“路径字符串 + 运行时加载”替代顶层导入。代价是静态分析看不清实现，错误延迟到运行期；更简单的替代是少量后端直接 import。最小契约是注册项必须声明能力标志与类路径，加载失败要有可读错误。边界测试：选中一个未安装可选依赖的后端，预期在创建会话前得到明确失败，而不是模块导入期崩溃。
- 设计启示：注册表是数据，装配是动作；两者分离后，列出能力与真正执行可以各自演进。

#### Engineer 基类与运行包装

`BaseEngineer` 持有一次运行共享的输出目录、HAR、UI、消息日志、同步器和临时目录；具体 SDK 只实现 `analyze_and_generate()`。`run_engine` 则包住普通 Agent/Engineer 运行共有的同步启停、错误收集、预算判定与部分结果保留。

```mermaid
flowchart TD
  accTitle: Runner 如何包围一次 Engineer 运行
  A([run_engine]):::entry --> B[准备目录并启动同步]:::core
  B --> C[[执行引擎对话]]:::async
  C --> D{运行终态}:::warn
  D -->|成功| E[汇总 notes 与 usage]:::ok
  D -->|取消| F[保留 partial_result]:::warn
  E --> G[停止同步并清理]:::core
  F --> G
  G --> H([返回 RunOutcome]):::ok
```

成功、取消、异常最终都要汇合到清理步骤。图里没有单独画“预算”分支，因为它发生在成功结果返回之后：`run_engine` 会重新检查 `over_budget`，如果成本超限且不是用户主动停止，就把已经完成的结果改判为失败，并把已写出的客户端路径保留为未校验产物。这种“先执行、后结算”的方式适合计费信息只在轮次结束时才完整的 SDK。

`src/reverse_api/engines/runner.py` 中的 `_run` 展示了取消与同步回收的关键顺序：

```python
def _run(engineer: BaseEngineer, errors: list[str]) -> RunOutcome:
    engineer.sync.start()
    try:
        result = asyncio.run(engineer.analyze_and_generate())
        return RunOutcome(result, failure=errors[-1] if errors else None)
    except KeyboardInterrupt as exc:
        # Ctrl-C 可能发生在 SDK 已完成一轮、但尚未返回结果的时刻
        result = getattr(exc, "partial_result", None)
        # Python 3.11+ 会把 SIGINT 取消转成 KeyboardInterrupt，原异常留在上下文里
        if result is None and isinstance(exc.__context__, asyncio.CancelledError):
            result = getattr(exc.__context__, "partial_result", None)
        engineer.ui.console.print("\n  [dim]run aborted[/dim]")
        return RunOutcome(result, "interrupted")
    except asyncio.CancelledError as exc:
        # 会话取消沿用同一条部分结果通道，不另外发明“半成功”格式
        return RunOutcome(getattr(exc, "partial_result", None), "cancelled")
    finally:
        # 永不依赖上层是否调用 stop：异常和取消都必须停掉 watcher
        engineer.sync.stop()
```

`_run` 只给出同步启动与停止的保证，未展示的 `run_engine` 外层还会创建工作目录、收集 `ui.error()` 中最后一次错误、补齐 usage，并在 finally 中删除工作目录。按当前代码结构，适配器只需实现协议；清理责任集中在 Runner，不落在每个 SDK 上。

**设计与实践**

- 核心设计与不变量：适配器只实现对话协议，生命周期由 Runner 统一收口；==同步停止与工作目录清理必须在 finally 中完成==。
- 迁移实践：当多个后端各自管理子进程或文件监听时，把“启动资源—执行—回收”抽成公共包装器。代价是包装器需要理解少量通用状态，例如 `partial_result`；更简单的替代是每个后端自己写 try/finally。最小契约是异常携带部分结果、清理不抛出新错误覆盖原错误。边界测试：让引擎在启动同步后抛出任意异常，预期 watcher 已停止、工作目录被删除，且原错误仍能上报。
- 设计启示：取消路径和成功路径一样是需要设计的正常路径，不是异常处理补丁。

#### 事件投影与消息持久化

```mermaid
sequenceDiagram
  accTitle: 工具调用如何同时写入多个输出
  participant N0 as "Engineer"
  participant N1 as "StreamingUIWrapper"
  participant N2 as "JSON sink"
  participant N3 as "原 UI"
  participant N4 as "MessageStore"
  N0 ->> N1 : 调用 UI
  N1 ->> N2 : 先写 JSON
  N1 ->> N3 : 再转发
  N0 ->> N4 : 追加工具结果
```

同一条工具调用要同时进入终端、NDJSON 机器流与 JSONL 日志。RAE 没有复制执行逻辑：Engineer 照常调用 UI，外层 `StreamingUIWrapper` 先写 JSON sink 再转发原 UI；工具结果由 Engineer 直接追加到 `MessageStore`。

```mermaid
sequenceDiagram
  accTitle: UI 钩子如何同时进入 NDJSON 与 JSONL
  participant E as Engineer
  participant W as StreamingUIWrapper
  participant K as NDJSON Sink
  participant U as 终端 UI
  participant M as MessageStore
  E->>W: tool_start
  W->>K: 写入结构化事件
  W->>U: 转发显示
  E->>M: 追加工具结果
  E->>W: tool_result
  W->>K: 写入 200 字预览
  W->>U: 转发显示
```

包装器通过 `__getattr__` 把未覆盖的方法委托给原 UI，因此只增加事件投影，不改变原有界面行为。它特意保留工具输入的结构化对象，因为下游需要直接解析 JSON；工具输出则截成最多 200 字预览，避免单行事件过大。工具结果进入 `MessageStore`（Claude 适配器最多保留 20,000 字符），读取时逐行解码并跳过损坏行。

`src/reverse_api/output/stream.py` 中的 `StreamingUIWrapper.tool_start` 与 `src/reverse_api/engines/messages.py` 中的 `load` 分别守住了这两个方向：

```python
def tool_start(
    self, tool_name: str, tool_input: dict | Any = None, call_id: str | None = None
) -> None:
    event: dict[str, Any] = {"event": "tool_start", "name": tool_name}
    if call_id:
        event["call_id"] = call_id
    # 保留结构化输入；字符串化的 repr 会让下游无法继续解析
    if tool_input is not None:
        event["input"] = tool_input
    self._sink(event)
    # 原 UI 只负责渲染，不一定接受 call_id
    self._inner.tool_start(tool_name, tool_input)
```

```python
def load(self) -> list[dict[str, Any]]:
    if not self.messages_path.exists():
        return []
    messages = []
    # 逐行解码：一行损坏不应让整份运行日志不可读
    with open(self.messages_path, "rb") as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    message = json.loads(line.decode("utf-8"))
                except (json.JSONDecodeError, UnicodeDecodeError):
                    continue
                if isinstance(message, dict):
                    messages.append(message)
    return messages
```

这里区分了“可展示流”和“更完整的运行记录”：前者要求低延迟、可解析、体积受控；后者要求完整、追加写入、可容忍坏行。二者共用同一事件源，但不互相承担格式责任。

**设计与实践**

- 核心设计与不变量：UI 事件是投影，不是协议本体；==NDJSON 负责实时可解析，JSONL 负责更完整可恢复==。
- 迁移实践：当同一事件要同时给人和机器消费时，用装饰器或代理层把机器事件旁路出去，而不是修改核心协议。代价是包装层需要覆盖关键钩子并注意委托兼容；更简单的替代是直接让核心层写两份。最小契约是机器事件保持结构化、日志追加不重写全文件、坏行可跳过。边界测试：写入一条非法 JSONL 后再追加合法记录，预期 `load()` 返回合法记录而不抛出。
- 设计启示：把日志当流而不是数据库，读取器就必须具备局部容错；把实时流当投影而不是导出，消费者才能稳定解析。

**设计与实践：引擎适配与输出子系统**

- 分工与共同保证：注册表负责选择，Engineer 负责协议，Runner 负责生命周期，Wrapper 负责输出投影，MessageStore 负责持久化。它们共同保证“换模型不换运行语义，换输出方式不重写引擎”。
- 设计理念与取舍：`BaseEngineer` 提供共享能力而不是试图统一模型协议；代价是各适配器仍需自行处理工具审批等差异。更简单的替代是只支持一个 SDK，但那会失去当前项目的多后端能力。
- 迁移实践：当接入多个代理 SDK 时，把共享状态、事件投影和回收收进基类与包装器，把协议差异留在适配器。代价是基类契约变更会影响所有后端；更简单的替代是只支持单一 SDK。最小契约是 `analyze_and_generate()` 返回统一结果、异常可携带部分结果、UI 钩子可代理。
- 边界测试：分别用成功返回和取消异常运行同一个测试 Engineer，预期两者都经过 Runner 的清理，且 JSONL 与 NDJSON 对工具输入保持相同结构。

### 子系统三：捕获与浏览器边界

#### 浏览器模式与 HAR

捕获子系统要回答的是“会不会留下可重放的 HAR”，而不是“怎么点按钮”。RAE 把提供方抽象成 `BrowserServer`：Playwright 与 Chrome DevTools 都是 MCP server，`agent-browser` 是 shell CLI，不注册 MCP；选择直接影响能否 `engineer`。

```mermaid
flowchart TD
  accTitle: 三种浏览器提供方如何产生或跳过 HAR
  A([agent 运行]):::entry --> B{浏览器提供方}:::core
  B -->|auto| C[Playwright MCP]:::external
  B -->|chrome| D[Chrome DevTools MCP]:::external
  B -->|CLI| E[agent-browser CLI]:::external
  C --> F[(写入 HAR)]:::store
  E --> F
  D --> G[无 HAR 不可重放]:::danger
  F --> H([可重放]):::ok
```

Playwright 路径把 `--save-har-path` 指向当前运行目录，并把 npm 包固定到版本，避免 `@latest` 在下一次运行时引入未审查变更。Chrome DevTools MCP 连接用户真实 Chrome 以复用登录态，但它不写 HAR，所以源码在缺少 HAR 且模式为 `chrome-mcp` 时给出明确提示，要求重新 `agent` 或改用 `auto`。`agent-browser` 通过 CLI 驱动浏览器，HAR 由该工具链路保存，因此也能进入重放路径。

::warning[chrome-mcp 能复用登录态，但不保存 HAR；需要离线重放时改用 auto、manual 或 agent-browser。]

`src/reverse_api/engines/agent.py` 的 `_browser_server` 决定提供方；`src/reverse_api/browser/har.py` 的 `Recorder.save` 决定产物格式。下面代码为节选，页面字段做了展开，注释已翻译：

```python
def _browser_server(self) -> BrowserServer | None:
    # agent-browser 由代理调用 shell，不注册 MCP server
    if self.agent_provider == "agent-browser":
        return None
    if self.agent_provider == "chrome-mcp":
        return BrowserServer(
            "chrome-devtools",
            CHROME_DEVTOOLS_MCP_PACKAGE,
            ["--no-usage-statistics", *chrome_connect_args(self.headless)],
        )
    # 沙箱或需要干净环境时，不复用保存了用户登录态的 profile
    fresh_profile = self.sandboxed or not self._profile.claim()
    package, *args = playwright_mcp_args(
        self.mcp_run_id, self.har_path, headless=self.headless, isolated=fresh_profile
    )
    if self.sandboxed:
        args += ["--output-dir", str(self.work_dir / "browser")]
    return BrowserServer("playwright", package, args)
```

```python
def save(self, path: Path) -> None:
    pages = [
        {
            "id": page,
            "startedDateTime": known["since"].isoformat(),
            "title": known["url"],
            "pageTimings": {},
        }
        for page, known in self.pages.items()
    ]
    self._join_headers()
    # 按真实时间排序，并把请求头、响应头与响应体拼成 HAR entry
    entries = [_entry(exchange) for exchange in sorted(self.exchanges, key=lambda e: e.wall)]
    log = {
        "version": "1.2",
        "creator": {"name": "reverse-api-engineer", "version": "1"},
        "pages": pages,
        "entries": entries,
    }
    path.write_text(json.dumps({"log": log}, ensure_ascii=False, indent=2), encoding="utf-8")
```

`Recorder` 监听 Chrome DevTools 的 `Network.*` 事件，把重定向、额外请求头、响应体与 SSE 片段合成交换记录，再写成 HAR 1.2。产物符合 `log.entries` 结构，后续 Engineer 就不必知道浏览器是 Playwright 还是 agent-browser。

**设计与实践**

- 核心设计与不变量：浏览器提供方可以替换，HAR 结构保持统一；==没有 HAR 的运行必须显式失去重放能力，不能静默降级==。
- 迁移实践：当采集端有多个实现时，把所有差异收敛到“能否产出标准产物”这一件事上。代价是 HAR 会保存 Cookie 与令牌，必须配合清理或隔离策略；更简单的替代是只支持一种浏览器，直接传上下文对象。最小契约是产物包含请求方法、URL、请求头、请求体、状态码、响应头与响应体。边界测试：用 `auto` 捕获一次后断网，再执行 `engineer`，预期仍能生成客户端；用 `chrome-mcp` 捕获后尝试 `engineer`，预期得到“没有 HAR”的明确错误。
- 设计启示：采集工具的竞争点不是动作接口，而是产物能否被下游稳定消费。

**设计与实践：捕获子系统**

- 分工与共同保证：`AgentMode` 负责把提供方翻译成 MCP 命令或 CLI 提示，`Recorder` 负责事件到 HAR，`run_auto_capture` 负责运行记录与结果落账。三者共同保证“捕获完成就留下可重放产物，除非提供方明确不保存”。
- 设计理念与取舍：捕获优先复用用户真实浏览器以减少登录摩擦，但必须让“无 HAR”的代价可见。代价是不同提供方的能力不一致；更简单的替代是全部使用无头 Playwright，但会丢失已有登录态。
- 迁移实践：当浏览器自动化要服务下游生成时，先把“录制格式”从“驱动方式”中分离。代价是每种提供方都要维护产物声明；更简单的替代是固定单一浏览器。最小契约是每个提供方声明是否产出可重放产物，调用方据此决定后续动作。
- 边界测试：让 Chrome MCP 预检失败，预期不创建运行历史记录，也不留下空 HAR 目录；让 Playwright 录制成功后关闭浏览器，预期 HAR 文件仍可被解析。

### 子系统四：隔离与校验

#### 隔离策略与流量降维

```mermaid
flowchart TD
  accTitle: 隔离模式中策略与降维的分工
  N0["隔离模式"]
  N1["策略"]
  N2["可开始的运行"]
  N3["降维"]
  N4["模型可见内容"]
  N0 -->|"先处理"| N1
  N1 -->|"决定"| N2
  N0 -->|"再处理"| N3
  N3 -->|"决定"| N4
```

隔离模式面向“有账号、有个人数据”的站点。它的承诺很重：只用本机模型、不启动代理、不执行命令、不保留原始捕获到模型上下文、不把客户端复制到 `./scripts`。因此它先是一个策略问题，再是一个模型问题：策略决定哪些运行可以开始，降维决定模型能看到什么。

```mermaid
classDiagram
  accTitle: 隔离策略与流量降维的模块关系
  class Policy {
    +bool enabled
    +tuple allowed_origins
    +str model
    +summary() dict
  }
  class Shaper {
    +set blocked
    +segment(raw) str
    +schema(value) Any
  }
  class traffic {
    <<module>>
    +observe(entries, origins) dict
  }
  class IsolationEngineer {
    <<module>>
    +run() dict
  }
  class Refused {
    +str kind
  }
  Policy <.. IsolationEngineer : 读取
  traffic ..> Shaper : 使用
  traffic ..> Policy : 校验来源
  IsolationEngineer ..> traffic : 调用
  IsolationEngineer ..> Refused : 抛出
```

`Policy` 是不可变值对象，记录开关、允许的来源和本地模型名。策略一旦在当前进程启用，`current()` 就固定返回它：之后修改设置不能削弱已经生效的隔离。`SUPPORTED` 目前只包含 `engineer`，所以隔离开启时，agent 捕获、manual、交互会话与 `rae run` 都会在启动前被拒绝。`traffic.observe` 则以 `Shaper` 把每个请求转成结构观察：来源过滤、静态资源过滤、WebSocket 排除、路径段替换、查询与请求体只留类型。

`src/reverse_api/isolation/policy.py` 中的策略对象与单例读取逻辑：

```python
@dataclass(frozen=True)
class Policy:
    enabled: bool
    allowed_origins: tuple[str, ...] = ()
    model: str | None = None
    switched_on_by: str | None = None

    def summary(self, model: str | None = None) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "switched_on_by": self.switched_on_by,
            "allowed_origins": list(self.allowed_origins),
            "model": model or self.model,
        }


def current(flag: bool = False) -> Policy:
    """从当前设置文件解析策略；一旦启用，后续设置不能放宽它。"""
    global _active, _flagged
    with _lock:
        if _active is not None and _active.enabled:
            return _active
        _flagged = _flagged or flag
        policy = resolve(ConfigManager(get_config_path(), warn=False), flag=_flagged)
        _active = policy
        return policy
```

这里的“不可放宽”是安全语义的一部分。隔离开关来自设置、环境变量或命令行，任意一个打开即生效；如果允许后续 `/settings` 把它关掉，长时间运行的会话就可能在同一进程里从隔离滑回普通模式。源码把策略做成进程级快照，代价是调整策略需要重启进程，换来的是运行期间行为一致。

**设计与实践**

- 核心设计与不变量：隔离是进程级单调开关，==一旦打开，后续设置不能弱化它==；模型调用前必须先完成值替换与来源校验。
- 迁移实践：当系统有“严格模式”时，把它实现为启动时解析的不可变策略，而不是每步重新读取设置。代价是调整配置需要重启；更简单的替代是单次任务内一次性读取。最小契约是模式只能从宽转严，不能从严格降回宽松。边界测试：在隔离会话运行中把设置改为 `isolated=false`，预期正在进行的运行仍按隔离策略执行，新运行也不会被静默放宽。
- 设计启示：安全开关一旦生效，就应该像租约一样有明确的生效范围；靠“每次都查配置”很容易被中途修改绕过。

#### 校验与原子提交

```mermaid
flowchart TD
  accTitle: 客户端如何校验并原子替换
  N0["模型 JSON"]
  N1["白名单文件"]
  N2["临时 staging"]
  N3["密钥扫描"]
  N4["目录替换"]
  N5["isolated"]
  N6["旧客户端"]
  N7["失败路径"]
  N0 -->|"裁剪生成"| N1
  N1 -->|"校验后写入"| N2
  N1 -->|"检查或写入失败"| N7
  N2 -->|"运行扫描"| N3
  N3 -->|"扫描失败"| N7
  N3 -->|"通过后执行"| N4
  N4 -->|"替换成功"| N5
  N4 -->|"替换失败"| N7
  N7 -->|"丢弃暂存并保持"| N6
```

模型生成的客户端不能直接落到输出目录。隔离工程器先把模型返回的 JSON 裁成白名单文件，检查必需客户端是否存在、内容是否可写；然后写入同目录下的临时 staging，跑密钥扫描；只有扫描通过，才用目录替换把 staging 换入 `isolated`。正常异常路径下，任何一步失败都会丢弃暂存，旧客户端保持不变。

```mermaid
flowchart TD
  accTitle: 隔离工程器如何校验并整体替换输出目录
  A([模型返回]):::entry --> B[白名单裁剪文件]:::core
  B --> C{文件集合校验}:::warn
  C -->|否| X[拒绝并保留旧目录]:::danger
  C -->|是| D[写临时目录]:::core
  D --> E{密钥扫描}:::core
  E -->|否| X
  E -->|是| F[替换输出目录]:::core
  F --> G([提交成功]):::ok
```

`_files` 只接受客户端、`README.md`、`.env.example` 与对应语言的依赖文件，限制单文件字符数与 NUL，跳过重复文件名；没有客户端或客户端为空直接拒绝。`_write` 在 staging 中扫描的是最终要交付的文件，而不是模型整段回答，因此“回答里提到密钥但客户端没有”不会误报，反之“客户端里硬编码密钥”一定会被拦住。替换时先把旧目录改名为 `previous`，再换入 staging；换入失败则把旧目录改回来。

`src/reverse_api/isolation/engineer.py` 中的 `_write` 负责扫描、替换与回滚。下面节选省略空目录回收与清理告警，注释已翻译：

```python
def _write(files: dict[str, str], destination: Path) -> Path:
    destination.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".isolated-", dir=destination.parent))
    previous = destination.parent / f".{FOLDER}-previous-{os.getpid()}"
    try:
        for name, content in files.items():
            (staging / name).write_text(content, encoding="utf-8")
        client = next(staging / n for n in files if n.startswith("api_client"))
        findings = scan_output_dir(client)
        if findings:
            raise Refused(format_findings(findings), "secret_in_output")
        # 先把旧目录挪开，保证新目录不会是“半新半旧”的混合
        if destination.exists():
            os.replace(destination, previous)
        try:
            os.replace(staging, destination)
        except OSError:
            # 换入失败时回滚，旧客户端继续可用
            if previous.exists():
                os.replace(previous, destination)
            raise
        shutil.rmtree(previous, ignore_errors=True)
    finally:
        # 节选：省略了空目录回收与清理告警，只保留失败时的暂存清理
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
    return destination / next(n for n in files if n.startswith("api_client"))
```

这不是数据库级强事务：在旧目录移走、新目录换入之间，如果进程被强杀，目标路径可能短暂缺失并留下 `previous`。但它在正常异常路径上保证了回滚，并且绝不把未通过扫描的文件换入交付目录。对本地 CLI 而言，这已经覆盖了最常见的失败：模型输出不完整、扫描不通过、写入权限不足。

::success[扫描通过后才替换输出目录，失败时旧客户端保持不变。]

**设计与实践**

- 核心设计与不变量：交付目录只能整体替换；==未通过文件集合校验或密钥扫描的内容不得进入正式目录==。
- 迁移实践：当模型或插件会写入用户可见目录时，先在同文件系统的 staging 中校验，再原子替换。代价是额外的磁盘空间与目录切换窗口；更简单的方式是直接覆盖单文件，但会留下半写状态。最小契约是“旧版本可回滚、失败不污染目标目录、临时目录会被清理”。边界测试：让模型返回带硬编码令牌的客户端，预期扫描报错且 `isolated` 中旧客户端内容不变。
- 设计启示：模型输出的可信度不靠提示词保证，而靠提交前的本地检查保证。

**设计与实践：隔离与校验子系统**

- 分工与共同保证：策略决定“能不能跑”，降维决定“模型能看到什么”，校验与提交决定“什么能落到磁盘”。三者共同保证敏感值不进入模型上下文，未通过检查的产物不覆盖旧文件。
- 设计理念与取舍：隔离路径放弃代理、工具、交互与远程模型，只保留一次本地模型调用。代价是适用范围窄、生成质量受本地模型限制；换来的是可验证的边界。另一个关键取舍是“宁可不支持，也不降级运行”：不支持的操作在启动前拒绝。
- 迁移实践：当隐私要求无法用提示词约束时，把关键路径拆成“策略门—数据降维—本地处理—提交校验”四段。代价是每段都可能拒绝运行、交互能力下降；更简单的替代是只支持本地模式不接远程模型。最小契约是每段都有显式拒绝条件，失败不产生部分可见产物。
- 边界测试：用带令牌的 HAR 跑隔离工程化，检查发给 Ollama 的 `messages` 中不出现令牌原文；让扫描失败，预期旧 `isolated` 目录不变且临时目录被清理。

## 核心运行链路

下面沿用同一份“项目列表”用例，分别追踪捕获、重放与中断。为了避免把三条链路混在一张图里，每条链路只画出决定行为的状态提交点与责任方。

### 链路一：Agent 捕获并直接生成客户端

第一条链路使用 `agent_provider=auto`。CLI 创建运行记录后，编排层选择 `Sdk` 并实例化 `*AutoEngineer`，把 Playwright MCP 配置交给 SDK。代理操作浏览器，MCP 写 HAR；代理在同一会话里读取捕获并写出客户端，最后回传 `script_path` 与 usage。

```mermaid
sequenceDiagram
  accTitle: Agent 捕获并生成客户端的成功时序
  box 本地
    participant C as CLI
    participant R as 运行编排
    participant A as 代理会话
    participant H as 历史
  end
  participant B as 浏览器与 MCP
  participant M as 模型
  participant F as HAR 文件
  participant P as 产物文件
  C->>R: 提交 agent 任务
  R->>H: 写入运行记录
  R->>A: 装配 SDK 与浏览器
  A->>B: 启动 MCP 并操作页面
  B->>F: 录制 HAR 到运行目录
  A->>M: 发送任务与工具结果
  M-->>A: 发起写文件工具调用
  A->>P: 写出客户端与 README
  A-->>R: 返回 script_path 与 usage
  R->>H: 更新 usage 与路径
```

关键提交点有两个。HAR 由浏览器侧写入文件，模型只读取它；客户端由代理直接写入脚本目录，编排层在运行结束后才更新历史。因此如果模型在写文件中途失败，历史里可能留下运行记录但没有 `script_path`；如果写文件成功但历史更新失败，下一次 `show` 就看不到产物，文件本身仍在磁盘上。源码用“历史先于复制”降低这个风险，但没有把浏览器写入与历史更新包成一个分布式事务。

`src/reverse_api/runs/capture.py` 在 `run_engine` 返回后更新 usage 与路径：

```python
if result:
    usage = result.get("usage", {})
    missing = not outcome.stopped and _missing_client_error(result)
    context.session_manager.update_run(
        run_id=run_id,
        usage=run_totals(resume.get("usage") or {}, usage) if resume else usage,
        # 缺失客户端时不要覆盖历史上仍然可用的旧路径
        paths={} if missing and has_client(run_id) else {"script_path": result.get("script_path")},
    )
    keep_session_cost(run_id, engineer.cost_before, usage)
```

这也解释了为什么 `chrome-mcp` 运行即使成功生成客户端，也无法进入链路二：它没有 HAR，`engineer` 在入口处就会拒绝。这个限制不是实现遗漏，而是捕获边界的设计结果。

### 链路二：已有 HAR 的工程化与验证

```mermaid
sequenceDiagram
  accTitle: 已有 HAR 链路如何装配并验证客户端
  participant N0 as "engineer RUN_ID"
  participant N1 as "编排层"
  participant N2 as "SDK Engineer"
  participant N3 as "会话"
  participant N4 as "生成客户端"
  participant N5 as "代理"
  participant N6 as "验证工具"
  N0 ->> N1 : 启动链路
  N1 ->> N2 : 读 HAR 并装配
  N2 ->> N3 : 写入路径与目标
  N3 ->> N4 : 在会话中生成
  N4 ->> N5 : 交由代理处理
  N5 ->> N6 : 调用验证工具
  N6 ->> N5 : 读报告扫客户端并返问题
```

第二条链路从 `engineer RUN_ID` 开始，不启动浏览器。编排层读取历史中的 HAR，装配 SDK Engineer；Engineer 把 HAR 路径与目标写进提示词并进入会话。生成客户端后，代理调用验证工具，工具读报告、扫客户端，再把问题返回给代理修复。

```mermaid
sequenceDiagram
  accTitle: 已有 HAR 的工程化与客户端复核时序
  box 本地
    participant C as CLI
    participant R as 运行编排
    participant E as Engineer
    participant V as 验证工具
    participant H as 历史
    participant F as 产物文件
  end
  participant S as Agent SDK
  C->>R: engineer RUN_ID
  R->>E: 传入 HAR 与配置
  E->>S: 发送简报与验证工具
  S-->>E: 流事件与工具调用
  E->>F: 写客户端与报告
  S->>V: 请求报告客户端已验证
  alt 复核通过
    V-->>S: 返回已记录
    V->>E: 触发 client_executed
    E->>H: 记录路径与 usage
  else 复核失败
    V-->>S: 返回待修复项
    S->>F: 修复客户端并重试
  end
```

图中的 `验证工具` 是 Claude 适配器里的进程内 MCP tool，回调闭包持有一个 `ClientCheck` 实例、`turn` 锁与 `already_reported` 标志。第一次调用时，它在后台线程执行 `check.left_to_do()`；如果发现缺少报告、密钥、错误样例或不完整字段，就把问题作为工具错误返回，模型可以继续修。只有检查通过才触发 `_client_verified()`，向 TUI 标记验证步骤，并向 JSON stream 发出 `client_executed`。这个设计把“代理自称完成”变成了“本地可读证据通过检查”。

`src/reverse_api/engines/claude/engineer.py` 中的 `report_client_verified` 回调：

```python
@tool(TOOL, DESCRIPTION, INPUT_SCHEMA)
async def report_client_verified(args: dict[str, Any]) -> dict[str, Any]:
    nonlocal already_reported
    # 同一运行只允许一次成功确认，避免并发回调同时越过检查
    async with turn:
        if already_reported:
            return {"content": [{"type": "text", "text": ALREADY_RECORDED}]}
        if left := await asyncio.to_thread(check.left_to_do):
            return {"content": [{"type": "text", "text": left}], "is_error": True}
        already_reported = True
    # 工具结果仍由 SDK 的消息循环统一展示与记录
    self._client_verified()
    return {"content": [{"type": "text", "text": RECORDED}]}
```

验证边界也需说明：它检查本地客户端与运行报告的一致性，不证明站点此刻返回同样数据。真实网络、权限与限流仍可能变化；源码能保证的是“本地发现的问题会阻止确认”，而不是客户端永远正确。材料未说明所有 SDK 都有同等检查。

::warning[report_client_verified 是本地复核，不是对目标站点当前行为的独立证明。]

### 链路三：中断、取消与清理

运行被中断时，系统要决定是否保留已完成结果、是否停止同步、是否记为失败。`RunOutcome` 把三者分开：`result` 是最后完成的轮次，`stopped` 表示中断或取消，`failure` 只记录真正失败。预算超限是后置判定，不等同于用户停止。

```mermaid
stateDiagram-v2
  accTitle: 一次运行从启动到清理的状态边界
  [*] --> 准备中
  准备中 --> 运行中: 启动同步
  运行中 --> 引擎返回: 返回结果
  运行中 --> 已中断: Ctrl-C
  运行中 --> 已取消: 会话取消
  运行中 --> 已失败: 异常
  引擎返回 --> 已成功: 未超预算
  引擎返回 --> 已失败: 预算超限
  已成功 --> 清理中
  已中断 --> 清理中
  已取消 --> 清理中
  已失败 --> 清理中
  清理中 --> [*]: 停止同步
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 准备中 | 创建工作目录后 | 同步尚未启动，尚无模型调用 | 正常启动或返回配置错误 |
| 运行中 | 同步启动且引擎开始对话 | 流事件实时投影，工具结果写入 JSONL | 等待结果、取消或中断 |
| 引擎返回 | 引擎返回结果与 usage | 暂存 result，尚未完成预算结算 | 未超预算转成功，超预算转失败 |
| 已成功 | 预算未超限且非停止 | 保留 result 与 usage，随后进入清理 | 进入清理，不提前宣告成功 |
| 已中断 | Ctrl-C 或 SIGINT | 若异常带 `partial_result` 则保留；对外标记 `interrupted` | 清理同步，允许重跑 |
| 已取消 | 会话任务被 cancel | 与中断共用部分结果通道，但原因不同 | 清理同步并上报取消 |
| 已失败 | 引擎异常或预算超限 | 无 result 时从最后一次 `ui.error()` 构造失败 | 返回错误与 usage |
| 清理中 | 任一终态 | 停止同步、删除工作目录、释放运行资源 | 等待清理完成 |

TUI 取消不在界面线程直接操作引擎，而是把请求投递到运行任务所在的 asyncio 循环。`Bridge.cancel()` 用 `stopping` 防止重复取消，否则会打断 SDK 清理 CLI 子进程并留下孤儿进程。取消以 `CancelledError` 进入 `_run`，由 Runner 转成 `RunOutcome` 并停止同步。

```mermaid
sequenceDiagram
  accTitle: 会话取消时谁保留结果并停止同步
  participant U as TUI
  participant B as Bridge
  participant R as Runner
  participant E as Engine
  participant S as 同步器
  participant H as 历史
  U->>B: 用户按 Esc
  B->>R: 任务取消
  R->>E: 抛出 CancelledError
  E-->>R: 携带 partial_result
  R->>S: 停止文件同步
  R->>H: 记录已有 usage
  R-->>U: RunOutcome 标记 canceled
```

`src/reverse_api/repl/ledger.py` 中的 `Bridge.cancel`：

```python
def cancel(self) -> bool:
    # 手动捕获没有引擎任务，交给它自己的 stop 回调
    if self.on_stop is not None:
        stop, self.on_stop = self.on_stop, None
        stop()
        return True
    if self.loop and self.task and not self.task.done():
        # 重复取消会截断 SDK 的清理流程，可能留下 CLI 子进程
        if not self.stopping:
            self.stopping = True
            self.loop.call_soon_threadsafe(self.task.cancel)
        return True
    return False
```

这里的责任划分很清楚：界面只发出一次取消信号，Runner 负责把取消翻译为终态并停止同步，Engine 负责把自己的部分结果挂到异常上。若适配器没有实现部分结果，取消仍能返回，只是 `result` 为空；材料未说明所有 SDK 适配器都实现了同等的取消语义。

**设计与实践：运行链路**

- 分工与共同保证：捕获链路的提交点是 HAR 与脚本文件，工程化链路的提交点是客户端与运行报告，取消链路的提交点是 `RunOutcome` 与同步停止。三条链路都通过 Runner 收口，而不是各自定义终态。
- 设计理念与取舍：部分结果与失败原因分开表达，允许用户中断后继续用已有文件；代价是消费方必须理解 `stopped`、`failure`、`over_budget` 三个字段的组合。更简单的替代是取消即丢弃，但会损失长任务已完成的轮次。
- 迁移实践：当长任务可能被用户停止时，把“完成结果”与“停止原因”分开传递。最小契约是停止时清理资源、保留可读产物、区分用户停止与系统失败。边界测试：在引擎已经写出客户端但尚未返回时取消，预期历史仍能记录已有路径，且 watcher 停止；再执行一次 `engineer`，旧文件不被误删。
- 设计启示：取消是控制流，不是错误字符串；把取消建模成独立终态，界面才能给出准确反馈。

## 关键机制与设计取舍

### 机制：隔离运行的流量降维

读图目标：看清一份包含令牌与业务数据的 HAR，如何被压成不含原值的结构观察，再交给本地模型。

```mermaid
flowchart TD
  accTitle: HAR 如何被降维为结构观察
  A([读取 HAR]):::entry --> B{同源且非静态}:::core
  B -->|否| L[计数后丢弃]:::warn
  B -->|是| C[值替换为类型]:::core
  C --> D[按方法路由状态合并]:::core
  D --> E[三条样本推断路径参数]:::warn
  E --> F[(observations)]:::store
  F --> G[[本地模型]]:::external
```

`traffic.observe` 首先丢掉非同源、静态资源、WebSocket、无法解析的条目，并累计 `left_out` 以便向用户解释为什么某些请求没进模型。同一条 `(method, origin, segments, status)` 的请求合并成一个观察，响应体 schema 做递归合并；路径位置只有在至少三条不同字面量、且响应形状一致时才收敛为 `{segment}`。这个“三条样本”的规则避免了把 `/api/jobs` 与 `/api/teams` 误并成一个参数化路由。

`Shaper.schema` 只留类型与字段名；命中 `secret_name` 的字段整棵子树变为 `string`，不再展开 JSON。URL、邮箱与令牌在 `segment` 或 `schema` 阶段替换。源码也承认，普通单词形式的用户名或人名键可能保留；它只降低泄露面，不构成匿名化保证。

```mermaid
flowchart TD
  accTitle: 敏感值如何在进入模型前被替换
  N0["降维"]
  N1["模型"]
  N2["敏感值"]
  N3["结构与类型"]
  N2 -->|"进入模型前替换"| N0
  N0 -->|"降维后调用"| N1
  N1 -->|"只看到"| N3
```

::principle[先降维再调用模型：敏感值在进入模型前被替换，模型只看到结构与类型。]

下面节选省略标量与列表分支，注释已翻译：

`src/reverse_api/isolation/shaper.py` 中的 `schema`：

```python
def schema(self, value: Any, depth: int = 0, key: object = None, opaque: bool = False) -> Any:
    # 命中敏感字段后，整棵子树只保留 string，不展开其内部键
    opaque = opaque or secret_name(key)
    if depth >= MAX_DEPTH:
        return "..."
    # 节选：标量与列表分支省略，按实际类型返回 integer、number、boolean、null 等
    if isinstance(value, str):
        if opaque:
            return "string"
        found = kind(value, depth, self)
        if not isinstance(found, str):
            return {"json": found}
        # 数字字符串在客户端仍是字符串，但导出它的类型信息
        return "string" if found in ("integer", "number", "boolean", "null", "empty") else found
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for count, (k, item) in enumerate(value.items()):
            if count >= MAX_KEYS:
                out["..."] = f"{len(value) - MAX_KEYS} more keys"
                break
            name = "<key>" if opaque else self.name(k, "<key>")
            shaped = self.schema(item, depth + 1, k, opaque)
            out[name] = merge(out[name], shaped) if name in out else shaped
        return out
    return "unknown"
```

这段递归同时承担三个约束：深度封顶防止嵌套爆炸，键数封顶防止宽对象撑爆上下文，敏感字段封顶防止凭据结构继续外泄。代价是模型看不到真实样例，只能从类型与字段推断业务含义；这也是为什么隔离模式生成质量更依赖模型对 API 结构的理解。

**设计与实践**

- 可以迁移的原则：当敏感数据必须经过模型时，先做“结构保留、值替换”的降维，再谈模型选择。适用条件是下游只需要字段结构而不需要真实样本；代价是生成代码可能缺少边界值线索，需要人工复核。更简单的替代是只做字段白名单，但容易漏掉嵌套 JSON。
- 最小实现要保留的契约：同源过滤、静态过滤、值替换、深度/键数上限、凭证值不得出现在输出。边界测试：构造含 `Authorization: Bearer secret-value`、邮箱路径段和嵌套令牌字段的 HAR，检查 `observe()` 输出不含明文且字段类型仍可辨识。

### 机制：本地模型的结构化输出与原子替换

读图目标：模型只负责产出文件内容，工程器负责校验与提交；任何一步校验失败都不应让旧客户端消失。

```mermaid
sequenceDiagram
  accTitle: 隔离工程器如何调用本地模型并提交文件
  box 本机
    participant E as 隔离工程器
    participant O as Ollama
    participant S as 暂存目录
    participant K as 扫描器
    participant D as 输出目录
  end
  E->>O: 检查本地模型
  O-->>E: 模型信息与上下文
  E->>O: 请求结构化文件
  O-->>E: 流式返回 JSON
  E->>S: 写入白名单文件
  E->>K: 扫描客户端
  alt 扫描通过
    K-->>E: 无发现
    E->>D: 整体替换目录
  else 扫描失败
    K-->>E: 发现敏感值
    E->>E: 丢弃暂存
  end
```

隔离工程器只允许模型访问 `http://` 或 `https://` 的本机 loopback 地址，并拒绝 `ollama_base_url` 指向其他机器；模型名若是 Ollama 的 cloud tag 也会被拒绝。请求使用固定的 JSON Schema（`files` 数组，每项包含 `name` 与 `content`），以流式方式读取，设置 `think=false`、低温度与最大输出 token；上下文长度先按消息字符估算，再与模型自身声明的 `context_length` 比较，装不下就拒绝，而不是截断后硬跑。

`src/reverse_api/isolation/engineer.py` 中的 `_files` 与 `_ask` 的部分请求体。下面两段节选省略 JSON 解析异常包装、变量准备与重试循环，注释已翻译：

```python
def _files(answer: str, language: str) -> dict[str, str]:
    parsed = json.loads(answer)
    files = parsed.get("files") if isinstance(parsed, dict) else None
    if not isinstance(files, list):
        raise Refused("the model's answer has no files", "engine_failure")
    client_filename = _client_filename(language)
    allowed = {client_filename, "README.md", ".env.example"}
    if language in _DEPENDENCY_FILES:
        allowed.add(_DEPENDENCY_FILES[language])
    out: dict[str, str] = {}
    for item in files[: MAX_FILES * 2]:
        name = item.get("name") if isinstance(item, dict) else None
        content = item.get("content") if isinstance(item, dict) else None
        # 只接受白名单文件名，忽略重复项与无法写入的内容
        if not isinstance(name, str) or name not in allowed or not isinstance(content, str) or name in out:
            continue
        if len(content) > MAX_FILE_CHARS or "\x00" in content:
            raise Refused(f"the model's {name} is not a text file rae can check", "engine_failure")
        out[name] = content
    if client_filename not in out or not out[client_filename].strip():
        raise Refused(f"the model's answer has no {client_filename}", "engine_failure")
    return out
```

```python
body = {
    "model": model,
    "messages": messages,
    "stream": True,
    "think": False,
    "format": _ANSWER,
    "options": {
        "num_ctx": num_ctx,
        "num_predict": ANSWER_TOKENS,
        "temperature": 0.2,
    },
}
```

`_write` 在 staging 上完成扫描与替换，失败时保留旧目录。模型多给的文件会被丢弃，扫描失败不会写任何交付文件。代价是灵活性较低，模型无法随意生成辅助文件；换来的是输出目录只有已知文件集合，审计面更小。

**设计与实践**

- 可以迁移的原则：模型输出是候选内容，不是最终文件；把“生成”和“提交”拆成两个阶段。适用条件是产物有固定文件集合且可本地校验；代价是多一次临时目录写入。更简单的替代是覆盖写单文件，但失败会留下半成品。
- 最小实现要保留的契约：白名单裁剪、必需文件检查、扫描后替换、失败回滚、临时目录清理。边界测试：模拟 `os.replace(staging, destination)` 失败，预期旧目录恢复且异常向上传播；模拟扫描命中，预期 `isolated` 内容不变。
- 设计启示：模型越自由，提交层越要保守；把不可信输入变成可审计工件的关键，是提交前检查而不是事后道歉。

### 机制：多进程历史合并保存

读图目标：多个 CLI 进程同时写同一份 `history.json` 时，如何避免后写者把先写者的运行记录覆盖掉。

```mermaid
sequenceDiagram
  accTitle: 两个进程如何合并保存运行历史
  participant A as 进程 A
  participant B as 进程 B
  participant L as 锁文件
  participant F as history.json
  A->>L: 获取锁
  A->>F: 读取并合并最新记录
  B->>L: 等待锁
  A->>F: 临时文件替换
  A-->>L: 释放锁
  B->>L: 获取锁
  B->>F: 重新读取并合并
  B->>F: 临时文件替换
```

`SessionManager` 在内存中保留本进程新增或修改过的 `run_id` 集合。保存时先拿同目录的文件锁，再调用 `_merge_saved()` 重新读取磁盘：本进程新增的运行排在最前，本进程修改过的运行保留本进程版本，其余磁盘记录原样保留。如果文件无法解析，不会直接覆盖，而是把损坏文件改名备份，再写入只含可读记录的版本。临时文件写在同目录并用 `os.replace` 替换，避免跨文件系统复制。

`src/reverse_api/runs/session.py` 中的 `_merge_saved` 是核心。下面节选保留合并循环，异常备份与审计分支由外层 `save` 处理，注释已翻译：

```python
def _merge_saved(self) -> bool:
    try:
        saved = self._read_raw()
    except (ValueError, RecursionError):
        # 无法解析时保留内容，由保存流程负责备份
        self._to_write = self.history
        return False

    ours = {run["run_id"]: run for run in self.history if run["run_id"] in self._added | self._changed}
    on_disk = {self._entry_id(entry) for entry in saved}
    first = [run for run_id, run in ours.items() if run_id in self._added or run_id not in on_disk]
    rest, placed = [], set()
    for entry in saved:
        run_id = self._entry_id(entry)
        if run_id in self._added:
            continue
        if run_id not in ours:
            rest.append(entry)  # 其他进程的记录原样保留
            continue
        if run_id in placed:
            continue
        merged = {**entry, **ours[run_id]}
        if isinstance(entry.get("paths"), dict) and isinstance(ours[run_id].get("paths"), dict):
            merged["paths"] = {**entry["paths"], **ours[run_id]["paths"]}
        rest.append(merged)
        placed.add(run_id)
    self._to_write = first + rest
    self.history = [ours.get(run["run_id"], run) for run in self._valid_entries(self._copies(self._to_write), quiet=True)]
    return True
```

这比整份重写安全，但不是数据库事务：源码注释承认同一时刻的两次保存仍可能竞争，文件锁在部分网络文件系统上也可能失效。适用条件是单机少量并发；并发再大应换 SQLite 或服务端存储。最小实现要保留“读最新、合并、临时替换”的顺序，以及损坏文件不静默覆盖的规则。

**设计与实践**

- 可以迁移的原则：多进程共享 JSON 时，用锁、重读合并、同目录临时文件替换，至少避免整份文件丢失。适用条件是单机低频写；代价是每次保存都重读文件，且无法保证高并发。更简单的替代是单进程串行写；更可靠的替代是 SQLite 事务。
- 最小实现要保留的契约：本进程修改优先、他人记录不丢、损坏文件备份、替换原子。边界测试：两个进程分别新增不同 `run_id` 后保存，预期两条记录共存；让磁盘文件变成非法 JSON 后保存，预期原文件被备份且新文件只含有效记录。

## 实践建议与设计启示

### 最小接入路径

如果要把 RAE 用于自己的“项目列表”用例，最短路径是：安装 CLI、写一份配置、用 `auto` 捕获、再用 `engineer` 重放。`auto` 会通过 Playwright MCP 产出 HAR，既能保留登录态（使用保存的 profile），也能在后续修改提示词时反复生成。

```mermaid
flowchart LR
  accTitle: 从安装到验证的最小接入路径
  A([安装 CLI]):::entry --> B[写配置]:::core
  B --> C[agent 捕获]:::core
  C --> D[(HAR)]:::store
  D --> E[engineer 生成]:::core
  E --> F([run 验证]):::ok
```

配置文件在 `~/.reverse-api/config.json`，下面是一份最小配置。JSON 不支持注释，字段含义放在代码块之后说明：

```json
{
  "sdk": "claude",
  "agent_provider": "auto",
  "output_language": "python",
  "real_time_sync": true,
  "isolated": false,
  "isolated_model": "qwen3-coder:30b",
  "allowed_origins": ["https://app.example.com"]
}
```

`sdk` 选择生成后端，`agent_provider` 决定捕获是否留下 HAR，`output_language` 控制客户端语言，`real_time_sync` 决定是否实时复制到 `./scripts`；`isolated`、`isolated_model` 与 `allowed_origins` 只影响隔离工程化。随后执行：

```bash
uv tool install reverse-api-engineer

# 捕获：auto 会写入 HAR，后续可重放
reverse-api-engineer agent \
  --prompt "capture the projects API and write a typed Python client" \
  --url "https://app.example.com/projects" \
  --json

# 工程化：读取已有 HAR，不再打开浏览器
reverse-api-engineer engineer <run_id> --json

# 验证生成的客户端；--file 指向产物
reverse-api-engineer run <run_id> --file api_client.py --no-interactive
```

最小需要理解的源码位置：

```text
src/reverse_api/
├─ cli/commands.py       # 子命令与 TTY 分流
├─ runs/capture.py       # 捕获编排与历史
├─ runs/engineering.py   # 重放编排与落账
├─ engines/runner.py     # 生命周期与终态
├─ engines/agent.py      # 浏览器提供方
├─ browser/har.py        # HAR 录制
└─ isolation/            # 策略、降维、原子提交
```

如果目标数据敏感，把配置中的 `isolated` 改为 `true`，并只运行 `engineer`。此时不会启动浏览器或 `rae run`，产物写入该运行脚本目录下的 `isolated` 子目录，且不会复制到 `./scripts`。这是一条明确的取舍：用本地模型与更窄的生成能力换取可验证的数据边界。

### 部署边界

RAE 主体是一个本地 Python 进程，没有常驻服务。浏览器 MCP 与 agent-browser 是外部 Node/CLI 进程，模型可能来自本机 Ollama 或远端 SDK 服务。运行历史、消息、HAR 与生成文件都在本机文件系统；实时同步只是本机另一个目录的复制。

```mermaid
flowchart TD
  accTitle: RAE 本地部署与外部边界
  subgraph Host[本机]
    CLI[CLI 与工程器]:::core
    FS[(配置 HAR 产物)]:::store
    NODE[Node MCP 进程]:::external
    OLLAMA[Ollama 服务]:::external
  end
  subgraph Remote[外部]
    BROWSER[Chrome 浏览器]:::external
    MODEL[托管模型 API]:::external
  end
  CLI --> FS
  CLI --> NODE
  NODE --> BROWSER
  CLI --> MODEL
  CLI -.->|隔离时| OLLAMA
```

部署时必须分清三条通道：浏览器通道把页面操作与网络交换带回 HAR；模型通道把提示词与工具结果送到 SDK 后端；隔离通道只访问本机 loopback 上的 Ollama。`chrome-mcp` 还要额外满足 Chrome 的远程调试连接条件，`agent-browser` 则需要 Node 与浏览器二进制。材料没有统一承诺所有 SDK 都能在无网络环境下工作，部署时应按所选后端分别检查凭据与运行时。

### 选型决策

如果只需要“抓一次并生成”，`auto` 是最短路径；如果目标站点依赖用户已经登录的 Chrome，且不介意无法重放，`chrome-mcp` 更省事；如果既要登录态又要离线重放，用 `manual` 或让代理通过 `agent-browser` 捕获 HAR。

```mermaid
flowchart TD
  accTitle: 浏览器提供方如何选择
  A([需要浏览器]):::entry --> B{要复用登录态}:::core
  B -->|否| C[auto 生成 HAR]:::ok
  B -->|是| D{需要离线重放}:::core
  D -->|是| E[manual 或 CLI 抓 HAR]:::ok
  D -->|否| F[chrome-mcp 直连]:::warn
```

隔离路径的选择条件更窄：当前只支持已有的 HAR、只写客户端，不支持捕获、交互与 `run`。如果任务既要隔离又要重新浏览页面，正确做法是先在非隔离环境捕获，再在隔离模式工程化；不要在隔离会话里期待代理或浏览器可用。

```mermaid
flowchart TD
  accTitle: 何时启用隔离工程化
  A([已有 HAR]):::entry --> B{数据敏感}:::core
  B -->|否| C[常规 engineer]:::ok
  B -->|是| D{只要客户端}:::core
  D -->|否| E[隔离拒绝该操作]:::danger
  D -->|是| F[本地模型工程化]:::warn
  F --> G([写入 isolated 目录]):::ok
```

### 排障路径

```mermaid
flowchart TD
  accTitle: 排障如何按错误类型决定检查顺序
  N0["排障"]
  N1["错误归类"]
  N2["捕获没留下产物"]
  N3["浏览器没连上"]
  N4["模型没跑通"]
  N5["产物没写出来"]
  N6["检查顺序"]
  N7["换模型"]
  N0 -->|"先看错误类别"| N1
  N1 -->|"属于捕获没产物"| N2
  N1 -->|"属于浏览器未连"| N3
  N1 -->|"属于模型没跑通"| N4
  N1 -->|"属于产物未写出"| N5
  N2 -->|"据此定顺序"| N6
  N3 -->|"据此定顺序"| N6
  N4 -->|"据此定顺序"| N6
  N5 -->|"据此定顺序"| N6
  N1 -->|"避免先换模型"| N7
```

排障时先看错误属于“捕获没留下产物”“浏览器没连上”“模型没跑通”还是“产物没写出来”，再决定检查顺序。不要一上来换模型：`chrome-mcp` 的“无 HAR”与模型无关，隔离模式的“只支持 engineer”也与模型无关。

```mermaid
flowchart TD
  accTitle: 常见失败的观察症状与下一步检查
  A([运行失败]):::entry --> B{错误类别}:::core
  B -->|无 HAR| C[检查提供方或重捕获]:::warn
  B -->|浏览器失败| D[检查 Chrome 连接与版本]:::warn
  B -->|模型失败| E[检查凭据与模型名]:::warn
  B -->|无客户端| F[检查输出目录与报告]:::warn
  C --> G([修复后重跑对应阶段]):::ok
  D --> G
  E --> G
  F --> G
```

几个高频判断可以直接从源码语义推出：`engineer` 报“没有 HAR”时，检查历史里的 `mode` 是否为 `chrome-mcp`；隔离模式报“不支持该操作”时，检查是否在隔离下执行了 `agent`、`manual` 或 `run`；中断后没有新客户端时，检查结果是否带 `error=interrupted`，这类运行不会做最终复制；验证工具返回“待修复项”时，按提示修客户端或报告后再次调用，而不是绕过检查。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 多个浏览器提供方，HAR 能力不一致 | 捕获与工程化通过标准产物解耦 | 把 HAR 换成你自己的录制格式，并显式标记“不可重放” | 删除浏览器进程后重放；不可重放模式给出明确错误 |
| 多个 SDK 协议与流事件不同 | 共享生命周期与事件投影，适配器只处理协议 | 去掉不需要的后端；若只有一个 SDK 可简化包装器 | 成功与取消各跑一次，检查同步停止与部分结果 |
| 敏感流量不能进远程模型 | 值替换后才能调用模型 | 按你的 API 结构扩展 schema 与敏感字段规则 | 在 HAR 植入哨兵令牌，检查模型输入不含明文 |
| 多个 CLI 进程共享历史 | 锁内重读合并，临时文件替换 | 并发高时换成 SQLite/服务端存储 | 两进程并发新增不同运行，记录都保留 |
| 模型输出可能缺少文件或含密钥 | 先 staging 校验，再整体提交 | 调整文件白名单与扫描规则 | 扫描失败时旧产物不变，临时目录被清理 |
| 运行可能被中断且产物是部分完成 | 终态保留部分结果，清理必执行 | 若产物不可恢复则可直接丢弃 | 写出文件后取消，检查记录与清理状态 |

**设计与实践总结**

- 复刻顺序建议：先做“捕获产物 + 单 SDK 生成 + 历史记录”，再加隔离策略与提交校验，最后补多后端适配与实时同步。这样每一步都能单独验证边界，不会一上来陷入 SDK 差异。
- 最小系统只需要四个模块：`capture` 产出标准文件，`engine` 消费文件并返回统一结果，`runner` 管理开始与清理，`store` 追加记录。是否加入隔离、MCP、TUI 都是这四个模块之上的策略，而不是它们的前提。
- 边界测试应覆盖“成功、失败、取消、提交失败”四类路径。只要这四类路径都能保住“产物可追溯、资源会停止、旧版本不丢”，系统就具备了继续扩展后端的基础。

## 参考来源

### 相关高星 GitHub 仓库

- [anthropics/claude-agent-sdk-python](https://github.com/anthropics/claude-agent-sdk-python)：理解 RAE 的 Claude 适配器如何通过 SDK 会话、自定义工具与流事件消费模型输出。
- [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp)：对照理解 `auto` 模式如何用 MCP 浏览器工具录下 HAR，以及 MCP 工具调用与页面操作的关系。
- [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp)：理解 `chrome-mcp` 直连真实 Chrome 的边界，以及为什么该路径没有可重放 HAR。
- [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser)：对照理解 `agent-browser` 作为独立浏览器自动化 CLI 的定位，以及它为何不需要 RAE 注册 MCP server。

### 相关深度文章与官方资料

- [HTTP Archive (HAR) format](https://webperfwg.org/specs/HAR/Overview.html)：核对 HAR 的 `log.entries`、请求、响应与自定义字段结构，理解 RAE 的捕获产物格式。
- [MCP Tools 规范](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)：核对 MCP 工具发现、调用、结构化内容与错误处理的协议语义。
- [Ollama Structured outputs](https://ollama.com/blog/structured-outputs)：理解 `format` JSON Schema 如何约束本地模型输出，以及 RAE 隔离工程器为何能按固定文件集合解析答案。
- [Claude Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)：理解 Agent SDK 的会话、工具、MCP 与权限模型，核对 RAE 适配层的边界。
