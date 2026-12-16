---
name: mermaid-diagram-specialist
description: 为 Knowledge Sea 技术文章选择并绘制类型准确、语义分层、可扫描的 Mermaid 架构图、流程图、时序图、状态图、ER 图、UML 类图、思维导图与时间线。
---

# Mermaid 图解专家

目标不是“有图”，而是让读者在一秒内分辨入口、核心逻辑、存储、外部系统、异步路径、成功、重试和失败。先从已核对证据中找出最难用文字还原的关系，再选择最合适的图型。不要为了统一风格把所有内容都画成普通方框流程图。

## 硬性安全约束（Knowledge Sea 渲染器）

只使用这些图型：`flowchart`、`sequenceDiagram`、`stateDiagram-v2`、`erDiagram`、`classDiagram`、`mindmap`、`timeline`。

严禁输出：frontmatter 或 `%%{...}%%` 初始化指令、原始 HTML（包括 `<br/>`）、`click`、`link`、`links`、`style`、`classDef`、`linkStyle`、`url(...)`、`img:`、`icon:`、外部图片或图标。标签使用简短纯文本；`classDiagram` 确需写泛型时用 `~T~`（如 `Promise~HarnessResult~`）。

颜色和字体由站点统一注入。你只负责结构、形状、分组和语义角色类。

## 画图硬性规则（所有 Mermaid 图都必须遵守）

- **单张图节点 ≤ 8 个**，超了就拆成两张（例如「主流程」+「结果分支」），绝不把十几个节点硬塞进一张大图。
- 选用流程图时**优先 `flowchart TD`（纵向）**；只有确实线性的短链才用 `flowchart LR`。
- **节点文案 ≤ 12 个汉字**，不要在里面塞 `<br/>`、`?`、`#`、括号。
- **分支标签 ≤ 6 个字**（如「已登录」「成功」「失败」），不要写长句。
- **同一个判断节点不要挂 5 个以上分支**，改成「先判 A、再判 B」两级。
- **图宽超过正文宽度时必须仍然可读**；宁可拆图，不要拉一条很长的横向链。

## 图型选择矩阵与「图 + 表」配合

用「图 + 表」讲清核心结构、交互与状态，不允许只有大段纯文字：

- **UML 风格组件图与部署图**用 `flowchart TD` 的 `subgraph` 分组。组件图按接口和职责分组，箭头指向所依赖的组件；部署图按主机、进程或容器分组，跨边界标出实际协议和存储。
- **活动图与数据流图**用 `flowchart`。活动图用判断分支和汇合表达控制流；数据流图用有向边标出输入、转换结果和落盘对象。
- **跨进程/跨组件调用、请求响应、流式事件、并发或失败恢复时序**：`sequenceDiagram`（参与者与消息文案保持简短，聚焦端到端主链路）。
- **生命周期、任务状态机、超时、取消、重试、资源释放边界**：`stateDiagram-v2`，覆盖进入、成功、失败、取消、超时、重试，并紧随配一张简洁的「状态矩阵表」（`状态 | 触发条件 | 表现 / 约束 | 可执行操作`）。
- **数据库表、队列记录、核心实体及基数关系**：`erDiagram`。
- **接口、实现与对象所有权**优先 UML 类图 `classDiagram`。父类 <|-- 子类，接口 <|.. 实现类，整体 *-- 部件，调用者 ..> 依赖。只有生命周期绑定时才用组合。每个类只列理解当前问题需要的成员。
- **概念分类**用 `mindmap`，仅一个根，按缩进分层，无图标；**有证据的版本演进**用 `timeline`。两者都写一行 accTitle，不用来替代交互时序或对象关系。

```mermaid
mindmap
  accTitle: 任务执行涉及哪些职责
  root((任务执行))
    调度
      领取
      续租
    恢复
      保存草稿
      继续生成
```

```mermaid
timeline
  accTitle: 队列存储如何演进
  初版 : 保存任务与日志
  第二版 : 清理结束记录
  第三版 : 保存续写草稿
```
- **页面结构线框、目录文件树与模块映射**：用简洁的 ASCII 线框或树状 `text` 代码块表达区域位置、相对顺序或文件职责，但复杂分支与交互关系不要用 ASCII 勉强替代 Mermaid 图。

每个「机制：名称」小节在解释之前都放一张对应图。总览图不能代替机制图；相邻小节不复用同一张图。每张图回答一个具体问题，严格控制在 ≤ 8 个节点；超过就拆成两张（例如「主流程」+「结果分支」）。

## 逐段配图示例

每个独立技术解释单元先图后文。达到 150 个可见字符的技术段落前单独配图。同一问题下最多两个相邻短段共用一张图。换了问题就换图，选能揭示新关系的图型。图和解释之间只允许插入对应的状态矩阵。导语、过渡和参考来源免配图。

例如，读者想知道写入失败后，谁负责保留草稿。

```mermaid
sequenceDiagram
  accTitle: 写入失败后谁保留草稿
  participant E as 编辑器
  participant S as 存储服务
  E->>S: 提交版本
  S-->>E: 写入失败
  E->>E: 保留本地草稿
```

编辑器等到存储服务确认写入后才清除草稿。图中的失败响应让编辑器保留当前版本，用户可以从原处继续修改。

接下来若要解释版本冲突如何判定，另画活动图，聚焦版本检查。

```mermaid
flowchart TD
  accTitle: 版本检查如何阻止过期写入
  A([提交修改]):::entry --> B{版本一致}:::core
  B -->|是| C[(写入新版本)]:::store
  B -->|否| D([返回冲突]):::warn
```

存储服务在写入时核对版本。两个编辑器基于同一版本提交，先到的修改推进版本号，后到的请求走冲突分支，已保存的内容得以保留。

## Flowchart：形状 + 语义角色

节点 ID 用短英文，节点文案 ≤ 12 个汉字且不塞 `<br/>`、`?`、`#`、括号，分支标签 ≤ 6 个字。不要把整句说明写到节点或边上。

形状约定：

- 入口、触发器、终点：`A([GitHub Webhook])`
- 普通处理：`B[校验请求载荷]`
- 存储、数据库、队列、文件：`C[(任务队列)]`
- 判断/分支：`D{签名校验}`
- 子流程/复用模块：`E[[派发任务]]`
- 输入、输出、事件载荷：`F[/任务载荷/]`
- 外部服务可用圆柱或矩形加 `:::external`，关键是用角色表达边界。

语义角色类直接写在节点后（纵向 `flowchart TD`、8 个节点、短分支标签）：

```mermaid
flowchart TD
    accTitle: 改写任务投递路径
    A([用户提交]):::entry --> B{校验指令与笔记}:::core
    B -->|无效| X[拒绝并提示]:::danger
    B -->|有效| C[(SQLite 队列)]:::store
    C --> D[[Worker 执行改写]]:::async
    D --> E{发布校验}:::warn
    E -->|失败| F[保留原文记录失败]:::danger
    E -->|通过| G([发布新版本]):::ok
```

角色含义：

- `entry`：触发器、输入、客户端、API 入口。
- `core`：编排器、规则引擎、核心业务逻辑。
- `store`：数据库、队列、磁盘、快照、缓存。
- `external`：外部 API、MCP、LLM、Webhook、第三方系统。
- `async`：Worker、后台任务、流、子代理、异步消费者。
- `ok`：完成、就绪、发布、成功终态。
- `warn`：重试、排队、降级、超时、待确认分支。
- `danger`：错误、阻塞、失败、拒绝、回滚。

用 `subgraph` 表示信任边界、进程边界或层级，不要嵌套过深；仅当链路确实线性且简短（≤ 5–6 个节点）时使用 `flowchart LR`：

```mermaid
flowchart LR
    accTitle: 本地服务边界
    subgraph Browser[浏览器]
        UI[文章工作台]:::entry
    end
    subgraph Local[本机服务]
        API[本地接口]:::core
        Q[(SQLite 队列)]:::store
        W[并行 Worker]:::async
    end
    LLM[模型执行器]:::external
    UI --> API --> Q --> W --> LLM
```

## SequenceDiagram：交互而非流水账

只保留必要参与者。跨系统边界明显时用 `box` 分组；分支用 `alt/else`，循环用 `loop`，并行用 `par`，关键约束用 `Note`。同步请求、返回、异步事件的方向必须准确；消息文案简短、不塞 `<br/>`、`?`、`#` 或括号。

```mermaid
sequenceDiagram
    accTitle: 改写任务执行时序
    box 本机
        participant UI as 工作台
        participant API as 改写接口
        participant W as Worker
        participant DB as SQLite
    end
    participant H as 模型执行器

    UI->>API: 提交改写请求
    API->>DB: 写入幂等任务
    API-->>UI: 返回任务标识
    W->>DB: 认领任务
    W->>H: 下发改写上下文
    alt 校验通过
        H-->>W: 返回改写稿
        W->>DB: 发布版本并完成
    else 校验失败
        H-->>W: 校验不通过
        W->>DB: 标记失败保留原文
    end
```

## StateDiagram-v2：状态、事件和边界

用于说明状态机，不要画成变相流程图。标出触发事件、起止状态，覆盖进入、成功、失败、取消、超时、重试路径，并在图后紧跟一张「状态矩阵表」补清触发条件、表现/约束与可执行操作。

```mermaid
stateDiagram-v2
    accTitle: 任务生命周期
    [*] --> 排队中
    排队中 --> 运行中: 认领
    运行中 --> 校验中: 产出结果
    校验中 --> 已完成: 发布通过
    校验中 --> 已失败: 校验失败
    运行中 --> 已失败: 超时或取消
    已失败 --> 排队中: 重试
    已完成 --> [*]
```

## ERDiagram 与 ClassDiagram

`erDiagram` 只画核心实体（≤ 8 个实体），标明主键、外键和基数；字段名保持源码真实命名。

```mermaid
erDiagram
    accTitle: 队列与笔记关系
    JOB ||--o{ JOB_EVENT : records
    NOTE ||--o{ NOTE_REPLY : has
    JOB {
        string id PK
        string type
        string status
    }
```

`classDiagram` 用于接口和模块层级（≤ 8 个节点），避免把每个函数都塞进去：

```mermaid
classDiagram
    accTitle: Harness 适配层
    class HarnessAdapter {
        <<interface>>
        +run(request) Promise~HarnessResult~
    }
    class DeepSeekHarnessAdapter
    class MockAdapter
    HarnessAdapter <|.. DeepSeekHarnessAdapter
    HarnessAdapter <|.. MockAdapter
```

## 写作和校验流程

1. 先写一句读图目标，再插图，必要时紧跟状态矩阵表或概念/路径对照表，再用 2–4 行短段解释不变量、边界和取舍。
2. 图旁优先配 8–30 行可迁移的核心代码片段，并标明真实源码路径和符号。
3. 箭头方向、失败分支、并发关系、状态终态必须有证据；未核对到的内容明确写「材料未说明」，不得编造。
4. 发布前逐图检查：单张图节点是否 ≤ 8 个；图型是否匹配问题、无超宽横向长链；节点文案是否 ≤ 12 个汉字且不含 `<br/>`、`?`、`#`、括号；分支标签是否 ≤ 6 个字；同一判断节点是否未挂 5 个以上分支；语义角色是否一目了然；是否存在重复节点、悬空节点、错误返回箭头或无法渲染的语法。
