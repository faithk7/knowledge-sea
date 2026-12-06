---
slug: intelligence-ui
title: IntelligenceUI：当 Agent 把答案做成界面
summary: 以 CopilotKit 的 Open Intelligent UI 为样本，拆解生成式 UI
  的呈现路由、有序流式契约、沙箱桥与状态模型，并给出可落地的采用与加固建议。
topics:
  - kimi-code
tags:
  - setup
language: zh
status: published
access: free
published_at: 2026-12-05
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
    - https://github.com/CopilotKit/OpenIntelligentUI
  references:
    - https://deepwiki.com/CopilotKit/OpenIntelligentUI
  generated_at: 2026-12-05T14:11:24.807Z
---

# IntelligenceUI：当 Agent 把答案做成界面

## 核心结论

生成式 UI 最容易被误解的一点，是把它当成“让模型写前端代码”。CopilotKit 的 Open Intelligent UI（下称 OIUI）给出的答案更克制：模型可以写界面，但界面能不能出现、以什么形式出现、能碰什么，都由宿主决定。

- **形式与内容分开决策。** 答案模型负责“说什么”，独立的 Jev 路由器负责“这一轮该用文本、表格还是交互界面”。路由发生在生成之前，结果是一个受校验的枚举，渲染器由枚举推导。
- **两条 UI 通道，两种自由度。** A2UI Table 和 `useComponent` 把模型限制在数据层，DOM 由可信组件拥有；`generateSandboxedUi` 把 HTML/CSS/JS 流进隔离 iframe，换取长尾表达能力。
- **流式字段的顺序是协议。** `initialHeight`、`placeholderMessages`、`css`、`html`、`jsFunctions`、`jsExpressions` 依次到达，对应“占位、稳高度、上样式、上结构、上行为”的渲染状态机。乱序就会跳、闪或绑定失败。
- **安全主要靠隔离，而不是靠过滤 HTML。** 沙箱没有 same-origin，生成代码只剩两个受校验的回调。但沙箱挡不住假数据与假界面，所以项目把数据出处写进了产品规范。
- **状态是快照，不是记忆。** checkpoint 存在进程内存（上限 200 个线程），每轮生成是独立 artifact，没有跨轮 patch；控件状态不会自动回到 agent。
- **采用顺序应该是：组件、路由、沙箱、规范、运维。** 反过来做，通常会得到一个昂贵且难验证的演示。
- **它不是 SDK，而是一份可抄的参考实现。** 真正值得抄的是边界划分，不是演示里的动画和配色。

## 背景

聊天界面的默认输出是文本加 Markdown。解释一个机制、比较三个方案、算一笔账，这些任务被迫压成段落和列表，用户读完还要自己在脑子里重建结构。生成式 UI 的主张是：让 agent 直接产出可操作的界面——一张能改参数的图、一个能输入的计算器、一张能点选的地图。

这个想法不新，难的是把它做成稳定产品。近几年，几块基础设施逐渐凑齐：agent 与前端之间的事件协议 AG-UI、前端运行时 CopilotKit、带工具与 skills 的 deep agent 框架 LangGraph `deepagents`、声明式组件目录 A2UI，以及 iframe 沙箱 Websandbox。OIUI 的价值，是把这些零件拼成一个可运行、可抄、MIT 许可的参考实现，而不是再提供一个 SDK。

两个名字很像，但职责不同：AG-UI 管事件怎么流，A2UI 管界面组件怎么描述。把它们混为一谈，会看不清系统真正的分界线。

仓库结构也围绕“answers you can interact with”这句话：`apps/app` 是 Next.js 前端与 CopilotKit runtime，`apps/agent` 是 FastAPI + LangGraph 的 Python agent，`apps/mcp` 是可选的独立 MCP 服务，`packages/design-system` 放共享主题、SVG 与表单样式。Node 侧用 pnpm 和 Turborepo，Python 侧用 uv。

命名上有一点值得说明。本文用 IntelligenceUI 指称“由模型在对话中即时生成界面”这类形态；具体样本是 Open Intelligent UI。仓库经历过改名，产品文案现在叫 Open Intelligent UI，但包名、runtime 选项、activity/event 名和部署服务名仍保留 `open-generative-ui` 的旧标识。读代码时不要因为名字不一致就以为找错了仓库。

还要提醒版本漂移。二手摘要常把这个项目描述成“Anthropic 密钥 + todo list 示例”，但当前 main 的默认路径已经是 OpenAI 的 `chat-latest` 加 Jev 路由，再加 A2UI 与沙箱两条渲染通道；todo 工具还在，登录表单 schema 也还在，但文档明确说它们不定义主体验。这类快速演进的仓库，必须以某个具体 revision 的 README 和 `docs/` 为准，不能拿半年前的摘要当架构事实。

## 深入分析

### 一次请求的完整链路

```mermaid
sequenceDiagram
    accTitle: 从聊天请求到浏览器渲染的时序
    actor User as 用户
    participant Runtime as CopilotKit Runtime
    participant Agent as FastAPI Agent
    participant Jev as Jev 呈现路由
    participant Model as 答案模型
    User->>Runtime: 提交问题
    Runtime->>Agent: 转发新用户轮次
    Agent->>Jev: 发送最近的对话文本
    Jev-->>Agent: 返回呈现类型
    Agent->>Model: 提供匹配的渲染契约
    Model-->>Agent: 生成内容或调用渲染工具
    Agent-->>Runtime: 流式发送消息或活动
    Runtime-->>User: 浏览器按类型渲染
```

1. 用户在 `CopilotChat` 里输入，或点一个 starter suggestion。
2. 请求进入 Next.js 的 `/api/copilotkit`，CopilotKit runtime 用 `LangGraphHttpAgent` 转发到 FastAPI agent（本地默认 8123）。
3. agent 由 `create_deep_agent` 构建，带 CopilotKit middleware、Anthropic 兼容 middleware、工具和三个 skill。
4. 对每个新的用户消息，agent 先调用 Jev（TypeSafe 的 System One API）做一次呈现决策。Jev 只看到最近最多四条用户/助手文本，每条截到 6000 字符；它拿不到 API key、系统指令、原始工具输出，也拿不到生成的代码。
5. 决策是一个枚举：文本、表格、柱状/折线/散点/分布/占比图、流程图或图示、计算器、地图或动画行程。枚举连同 user message ID 写进 thread state，工具续跑时复用。
6. 答案模型拿到“选中的可视化类型 + 对应的渲染契约”，然后产出文本、A2UI 表格数据，或一次 `generateSandboxedUi` 调用。
7. runtime 启用 `openGenerativeUI`；middleware 在 CopilotKit 注入渲染工具之后再做过滤，只留下与选择匹配的渲染工具，数据与状态类工具不受影响。`generateSandboxedUi` 调用被翻译成 `open-generative-ui` activity，经 CopilotKit/AG-UI 的事件流回到浏览器。
8. 前端 renderer 按类型渲染：A2UI 直接出表格；沙箱先占位、再预览、最后初始化最终 iframe。

这条链路里有三个值得注意的设计选择：两个模型分工、一个前置路由、一个能力边界。下面分别拆。

### 呈现路由：先定形式，再写内容

把“画什么”提前定死，是 OIUI 和“让主模型边写边决定”的最大区别。

主模型在流式生成时做形式决策，有几个天然问题。它一旦开始输出，就很难回头；它容易沿着训练里常见的表达走，比如什么都画柱状图；它还必须在同一份 prompt 里同时背“内容怎么写”和“什么时候该画图”两套规则，指令一长就互相稀释。更要命的是，形式错误往往在流到一半才暴露，此时既不能撤回，也不好补救。

Jev 把这件事变成一次前置分类。输入被刻意收窄，只有最近几条对话文本；输出是受校验的枚举；失败（认证、非法选择、超时）会让整轮失败并允许重试，而不是静默回退到另一个模型假装决策成功。这个“不静默回退”的选择很重要：路由错了，用户至少知道这一轮没成，而不是拿到一个类型混乱的半成品。

从实现看，路由放在 agent 侧、生成之前，还有一个结构上的好处：它能在答案模型运行前就约束“模型能看到哪些渲染工具”。如果放到前端做，就只能事后挑一个渲染器，约束不到工具调用。

代价也真实。多一个供应商、多一个密钥 `TYPESAFE_API_KEY`、多一跳网络；路由看的是短上下文，复杂任务仍要靠 agent 澄清；它是一种判断，不保证客观最优。工程上要观测四件事：路由分布是否偏斜、路由延迟、失败率，以及“路由选择”和“用户实际交互”之间的偏差。

| 路由结果 | 渲染通道 | 典型场景 |
| --- | --- | --- |
| 文本 | 普通聊天消息 | 事实、写作、代码、闲聊 |
| 表格 | A2UI Table | 精确值比较，最多 12 列、200 行 |
| 图表 | 沙箱生成 UI | 趋势、分布、占比 |
| 图示 | 沙箱生成 UI | 流程图、机制解释、可交互示意图 |
| 计算器 | 沙箱生成 UI | 账单拆分、预算、参数试算 |
| 地图/行程 | 沙箱生成 UI | 带 pin 的路线、动画行程 |

渲染器由选择推导，这意味着“选了图表却返回表格组件”这种矛盾组合在结构上不成立，而不是靠 prompt 祈祷。

```mermaid
flowchart TD
    accTitle: Jev 的呈现决策与四个结果
    Context["最近的对话文本"] --> Route{"Jev 返回什么？"}
    Route -->|文本| Chat["普通聊天消息"]
    Route -->|表格| Table["A2UI Table 接收结构化数据"]
    Route -->|图表、图示、计算器或地图| Sandbox["沙箱接收生成的界面"]
    Route -->|认证失败、非法选择或超时| Retry["本轮失败，可重试"]
```

### 两条 UI 通道：约束与自由的分工

| 维度 | 受约束组件 | 沙箱生成 UI |
| --- | --- | --- |
| DOM 归谁 | 前端组件 | 模型生成的 HTML |
| 表达能力 | 目录内 | 接近任意 |
| 一致性 | 强 | 取决于生成质量 |
| 安全边界 | React/组件边界 | iframe + 能力桥 |
| 单次成本 | 低 | 高，含 token、渲染与验证 |
| 适合 | 固定卡片、表格、已知任务 | 图表、图示、计算器、地图、模拟 |

A2UI 的 Table catalog 是“约束通道”的最好例子。它输出语义化 HTML 表格，有列头、caption、可键盘聚焦的横向滚动，以及必需的出处标签；最多 12 列、200 行，行宽不一致会被拒绝；React 把值当文本渲染。模型只填数据，DOM、键盘行为和出处标签都由可信代码提供。这不只是好看，而是把注入面从 HTML 降到了文本。

`useComponent` 是同一思路的开放版：前端用 Zod 定义 `name`、`description`、`parameters` 和 `render`，agent 只负责填参数。组件库决定能力边界，模型在边界内组合。

让模型直接写 React 组件并注入宿主，是另一条路。它把代码执行、样式污染和依赖冲突都带进了主应用，省掉的 iframe 成本会在调试和安全上还回来。OIUI 的选择是：自由的部分关进 iframe，安全的部分留在组件目录。

沙箱通道卖的是长尾。图表、流程图、计算器、地图、动画行程，没法用固定 catalog 穷举；硬要穷举，最后会得到一个越来越像低代码平台的组件库，和维护不完的 schema。`generateSandboxedUi` 把 HTML/CSS/JS 流进 iframe，用隔离换自由。

两条通道的分工不是技术偏好，而是产品判断：大多数结构化任务不该为沙箱付成本；少数开放视觉需求，也不该被硬塞进固定组件。判断标准可以很朴素——任务字段能不能枚举。能，就用组件；不能，才考虑生成。

### 有序流式契约：顺序就是语义

`generateSandboxedUi` 的参数必须按这个顺序到达：

1. `initialHeight`：先把高度占住，避免内容到达时聊天窗口跳动。
2. `placeholderMessages`：生成期间给用户看的进度文案。
3. `css`：完整样式。
4. `html`：结构。
5. `jsFunctions`：行为函数。
6. `jsExpressions`：初始表达式或状态。

```mermaid
stateDiagram-v2
    accTitle: 有序字段如何推进沙箱渲染
    state "预留高度" as Height
    state "显示占位文案" as Placeholder
    state "样式就绪" as Styles
    state "预览结构" as Preview
    state "行为函数就绪" as Functions
    state "初始化最终 iframe" as Ready
    [*] --> Height: initialHeight
    Height --> Placeholder: placeholderMessages
    Placeholder --> Styles: css
    Styles --> Preview: html
    Preview --> Functions: jsFunctions
    Functions --> Ready: jsExpressions
```

这不是代码风格，是渲染状态机。CSS 没到就上 HTML，用户会看到一闪而过的裸文本；JS 早于 DOM，绑定会拿到 null；高度最后才到，滚动位置会跳。按这个顺序，renderer 可以先把占位符按住，等 CSS 完整后逐步更新预览 iframe，最后初始化最终的 Websandbox 实例。

预览与最终实例分离，意味着半成品不会直接被当成最终产物；代价是渲染器要在两套 iframe 之间保持视觉连续，初始化逻辑要处理两次一致性。这是实现复杂度的一部分，不是免费的。

契约的脆弱点也很明显：它依赖模型按序输出。工程上要在服务端再校验一次顺序与尺寸，乱序或超时就回退到文本，而不是让前端永远卡在占位符。把顺序写进工具 schema 和 prompt 只是第一道防线，不能当唯一防线。

还有一个常见坑：`jsFunctions` 和 `jsExpressions` 以 classic script 执行，不是 ES module，所以顶层 `await` 无效。需要异步加载时，把 `await import(...)` 放进 async 函数里。这不是 API 缺陷，而是“注入文档”与“加载模块”的区别；理解这一点，很多“为什么我的代码不执行”就消失了。

### 沙箱与桥：能力最小化

生成代码默认不可信。这里的边界不是“过滤掉危险的 HTML”，而是“让它即使危险也够不着宿主”。

沙箱没有 same-origin 访问：生成代码读不到父页面的 storage、cookie、DOM，也拿不到宿主的 fetch 凭据。它只剩两个能力：`sendPrompt({ text })` 和 `openLink({ url })`，都经 `Websandbox.connection.remote` 暴露，并且经过校验；链接只允许 HTTPS。resize 消息也会检查和限幅，避免生成页面把 iframe 撑到荒唐的高度。

```mermaid
flowchart TD
    accTitle: iframe 与宿主之间的受控能力
    Frame["隔离 iframe 中的生成代码"] -->|sendPrompt| Bridge{"宿主校验输入"}
    Frame -->|openLink| Bridge
    Bridge -->|有效文本| Prompt["提交追问"]
    Bridge -->|有效 HTTPS URL| Link["打开链接"]
    Bridge -->|校验失败| Reject["拒绝请求"]
    Frame -->|resize 消息| Size["校验并限制 iframe 高度"]
```

这挡住的是代码执行，不是说服。一个生成出来的假登录框、一张看起来像实时数据的图，仍然可以骗人。沙箱解决“代码能不能碰宿主”，不解决“界面会不会撒谎”。

所以项目把出处写进了产品规范：用户输入、检索证据、计算结果、示意假设要分开标注；样本值要在用户看得到的地方标注；`query_data` 明确返回 `is_sample: true`、`query_applied: false` 和全部样本行，它不接实时业务库，也不按自然语言过滤。没有实时数据时，agent 应该说明限制或让用户输入，而不是编一个。

这条规范比沙箱更容易被忽略，却更决定产品可信度。生成式 UI 的说服力来自“它看起来像个真的工具”；一旦这个工具展示的是编造的数据，界面越精致，伤害越大。

### 状态、快照与追问

后端用 Python `TypedDict` 定义 agent state，通过 `context_schema` 交给 `create_deep_agent`；工具用 `@tool` 注册，可以读 `runtime.state`，也可以返回 `Command(update=...)` 写状态。前端用 `useAgent()` 读 `agent.state`，用 `setState` 写回。这是一套双向同步，适合 todo、筛选条件、表单这类结构化状态。

checkpoint 用 `BoundedMemorySaver(max_threads=200)`，存在进程内存，200 个线程封顶。重启会丢，扩到多个实例会裂。部署文档也直说：agent 服务可以扩到 1 到 3 个实例，但 checkpoint 不共享，扩容或重启可能丢会话，或把同一会话拆到不同实例。这不是疏忽，是 demo 的明确取舍；生产要换 Redis/Postgres 之类的持久化 checkpointer。

每轮生成是一个独立 artifact，不是可远程 patch 的 DOM。用户拖动滑块只改变本地 UI；要让 agent 知道，就在“追问”按钮里把当前选择显式放进 `sendPrompt`。项目明确说没有跨轮 patch API，任意 iframe 控件状态也不会自动同步给 agent。

```mermaid
flowchart TD
    accTitle: 共享状态与界面快照的两条路径
    React["React 前端"] <-->|useAgent 与 setState| State["Agent 的类型化线程状态"]
    State --> Checkpoint["进程内 checkpoint"]
    Frame["本轮界面快照"] --> Edit["控件修改留在 iframe"]
    Edit -->|显式带值调用 sendPrompt| Turn["Agent 开始新一轮"]
    Turn --> NewFrame["生成新的界面快照"]
```

这个设计不讨巧，但诚实。跨轮修改任意生成的 DOM，既要处理状态漂移，又要扩大注入面，收益很低。代价是用户可能期待“我刚才调了参数，助手应该知道”；产品文案和交互必须把这一点说清楚，否则会造成“它怎么忘了”的挫败感。

如果业务确实需要连续场景，正确做法不是 patch DOM，而是在 agent state 里维护一份类型化的场景参数，追问时显式带上。UI 是快照，状态才是记忆。

### BYOK：把密钥成本交还给使用者

OIUI 允许访客在聊天头部填自己的 OpenAI 与 Jev 密钥。密钥只存在浏览器内存，刷新即清；请求时通过 `x-openai-api-key` 和 `x-jev-api-key` 传给 Next.js，runtime 为每个请求创建独立实例；Python 侧 ASGI middleware 剥掉这两个 header，把凭据限制在这次流式请求内，不改进程环境变量；BYOK 会话用独立的 checkpoint ID，托管 LangSmith tracing 关闭。

```mermaid
sequenceDiagram
    accTitle: 自带密钥如何进入单次请求
    participant Browser as 浏览器内存
    participant Runtime as Next.js Runtime
    participant Agent as Python ASGI 中间件
    participant Providers as OpenAI 与 Jev
    Browser->>Runtime: 在请求头中传递两把密钥
    Runtime->>Agent: 用独立 Runtime 实例转发请求
    Agent->>Agent: 剥离请求头，绑定到当前请求
    Agent->>Providers: 用本次请求的凭据调用服务
    Providers-->>Agent: 返回结果
    Agent-->>Browser: 经 Runtime 流式返回
```

这套路径解决的是 demo 的真实问题：匿名用户会消耗 token，运营方不可能无限补贴。但它不是“零信任”。服务端必然能看到密钥，所以外部必须 HTTPS，前端到 agent 要用可信私有网络或 TLS，基础设施不能记录 credential header。部分密钥对不会回退到服务端密钥——这是对的，静默回退会让用户以为花的是自己的额度，实际花的是运营方的钱。

代价是 UX：刷新丢密钥、保存或清除会开新会话、首次使用要先测试连接。这些摩擦是有意换来的安全与成本边界，采用时要一并接受，而不是只抄 BYOK 的代码。

### Skills 与 MCP：把“生成”和“渲染”分开

agent 的提示词是 task-first，加上三个按需加载的 skill。视觉生成规则很长，且只在某些轮次相关；常驻 system prompt 会稀释指令，也会让每一轮都背上不必要的内容。渐进披露在这里不是时髦词，是上下文预算。

MCP 是可选件，暴露 skill 资源、prompt 模板和 `assemble_document`。`assemble_document` 返回一段 HTML 文本，带共享样式和旧的 postMessage helper；它不提供 Web 应用那套 Websandbox bridge 和 importmap。换句话说，MCP 负责“组装文档”，不负责“安全地跑起来”；消费方必须自己在隔离环境里渲染，并校验桥请求。

这个拆分值得学：生成 UI 的文本，和把 UI 放进一个受控运行时，是两件事。把两者混在一个服务里，边界就会糊，最后要么渲染器承担了不该承担的信任，要么 MCP 被误当成渲染服务。

## 实践建议

### 先判断是否值得

先用三个问题过滤：

- 任务字段能不能枚举？能，用 `useComponent` 或 A2UI，不要开沙箱。
- 用户是否需要“操作后得到反馈”？需要，才值得做交互 UI；只是阅读，文本加一张静态图可能更好。
- 数据出处能不能说清楚？不能，就不要生成看起来像实时数据的界面。

生成式 UI 的成本不只是 token。还有渲染失败、可访问性、数值边界、沙箱维护，以及“生成出来的东西不像真的”带来的信任损耗。固定卡片能解决大部分场景，剩下那部分才值得开沙箱。

### 四步采用路线

```mermaid
flowchart TD
    accTitle: 从固定组件到沙箱界面的采用顺序
    Components["先打通固定组件、流式请求和状态"] --> Routing["加呈现路由并记录失败"]
    Routing --> Sandbox["加一个沙箱工具，先跑通计算器"]
    Sandbox --> Standards["补齐出处、可访问性与错误态"]
    Sandbox -->|渲染失败| Fallback["回退到文本"]
```

1. **打通链路。** CopilotKit provider、`/api/copilotkit`、`LangGraphHttpAgent`、FastAPI agent、state schema。先用 `useComponent` 做两三个固定卡片，确认流式、状态、工具调用都通。
2. **加呈现路由。** 先规则后模型：按任务类型或关键词给一个枚举，再换成小型分类器。记录选择、延迟、失败；路由失败要显式报错，不要静默降级。
3. **加沙箱。** 只开一个 `generateSandboxedUi`，严格按序字段，设尺寸上限和超时，失败回退文本。先做“输入—计算—输出”闭环，比如账单拆分，再做图表和地图。
4. **补产品规范。** 出处标签、可访问性、数值边界、错误态；这些做完，再考虑持久化 checkpointer 和分布式限流。

### 本地跑通与验证

依赖是 Node.js 22+、pnpm 9+、Python 3.12+ 和 uv。`make setup` 安装 Node 依赖，并在缺失时创建 `apps/agent/.env`；`make dev` 启动前端（3000）、agent（8123）和 MCP。健康检查看 `http://localhost:8123/health` 与 `http://localhost:3000/api/health`。

密钥有两条路：在 `apps/agent/.env` 配 `OPENAI_API_KEY`、`TYPESAFE_API_KEY`、`LLM_MODEL=chat-latest`、`JEV_MODEL=jev-latest`；或者启动后在聊天头部的 API keys 里填自己的密钥。默认答案模型 `chat-latest` 是 OpenAI 的浮动别名，不是固定快照；上线要 pin 版本。

验证不要只看 health。按这个顺序走一遍：简单事实问答（文本）、精确值比较（A2UI 表格）、账单拆分（沙箱计算器）、改假设追问（新快照）、实时数据请求（应说明限制而不是编造）。再补窄屏、键盘、focus、reduced motion 的检查。

环境变量位置是高频错误：agent 的放 `apps/agent/.env`，前端的放 `apps/app/.env.local`；只放根目录 `.env` 不是文档描述的配置方式。`LLM_MODEL` 为空或不支持的前缀会直接报配置错误，这是好事，别把它改成静默默认。

### 生产加固清单

- **状态。** 把 `BoundedMemorySaver` 换成共享持久化 checkpointer；否则多实例会丢会话或裂会话。
- **限流。** 前端限流是进程内的，默认关闭，默认 60 秒 40 次；多实例下要换网关或 Redis。
- **模型。** 不要用 `chat-latest` 这类浮动别名上线；pin 版本，并用真实 provider 请求做冒烟测试。
- **密钥。** HTTPS、不记录 credential header、不把 provider key 放进 `NEXT_PUBLIC_*`；保留 BYOK 的 checkpoint 隔离。
- **沙箱。** 绝不加 `allow-same-origin`；配 CSP；`postMessage` 校验来源与 schema；`openLink` 只允许 HTTPS 白名单；iframe 高度限幅；生成超时。
- **供应链。** importmap 的 CDN 模块锁版本；主题 CSS 由宿主注入，不接受模型提供的远程样式表。
- **可观测。** 路由决策分布、生成耗时、沙箱初始化失败率、文本回退率、用户追问率。
- **发布。** build 通过、provider 可用、浏览器可用是三件事；按仓库的 launch workflow 做真实 prompt 和窄屏/键盘检查，再记录部署 revision 与已知限制。

### 常见坑

- 在 `jsFunctions` / `jsExpressions` 里写顶层 `await`。它们是 classic script，异步导入要放进 async 函数。
- 期待跨轮 patch。追问是新 turn、新快照；旧界面不会被远程改写。
- 以为滑块状态会自动进 agent。需要就让用户点“追问”，并把选中值显式放进 `sendPrompt`。
- 把密钥放错文件。agent 的 `.env`、前端的 `.env.local`、根 `.env` 是三回事。
- 把 health 当 provider 检查。health 只证明进程活着，真实 prompt 才能验证认证与生成。
- 把 MCP 当渲染服务。`assemble_document` 只返回 HTML 文本，不提供 bridge 和 importmap。
- 把 `allow-same-origin` 加回 iframe。`allow-scripts` 与它组合会让沙箱退化成同源，边界直接失效。
- 在生成 UI 里写“实时数据”。`query_data` 是样本数据，`query_applied` 为 false；没有实时源就标注限制。

## 参考来源

- [CopilotKit/OpenIntelligentUI](https://github.com/CopilotKit/OpenIntelligentUI)：仓库主页、MIT 许可、演示与本地启动入口。
- [README](https://github.com/CopilotKit/OpenIntelligentUI/blob/main/README.md)：产品定位、BYOK 行为、有序字段与通道概览。
- [docs/architecture.md](https://github.com/CopilotKit/OpenIntelligentUI/blob/main/docs/architecture.md)：组件职责、请求流、`BoundedMemorySaver`、沙箱桥与关键文件。
- [docs/interactive-answers.md](https://github.com/CopilotKit/OpenIntelligentUI/blob/main/docs/interactive-answers.md)：响应选择、出处规范、快照语义与可访问性要求。
- [docs/visualization-routing.md](https://github.com/CopilotKit/OpenIntelligentUI/blob/main/docs/visualization-routing.md)：Jev 输入输出、A2UI 限制、地图与动画行程。
- [docs/getting-started.md](https://github.com/CopilotKit/OpenIntelligentUI/blob/main/docs/getting-started.md)：依赖、环境变量位置、健康检查与验证步骤。
- [docs/deployment.md](https://github.com/CopilotKit/OpenIntelligentUI/blob/main/docs/deployment.md)：Render blueprint、扩缩容、BYOK 请求路径与发布检查。
- [docs/bring-to-your-app.md](https://github.com/CopilotKit/OpenIntelligentUI/blob/main/docs/bring-to-your-app.md)：CopilotKit + LangGraph 的最小接入与 `useComponent` 示例。
- [AG-UI 文档](https://docs.ag-ui.com/introduction)：agent 与前端事件流的协议背景。
- [CopilotKit](https://github.com/CopilotKit/CopilotKit)：前端运行时与生成式 UI 的上游项目。
- [TypeSafe System One](https://docs.typesafe.ai/introduction/quickstart)：Jev 路由所用的 API。

查阅与写作日期：2026-12-05；以仓库 main 分支当时的 README 与 `docs/` 为准。
