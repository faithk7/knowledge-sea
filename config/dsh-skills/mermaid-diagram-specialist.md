---
name: mermaid-diagram-specialist
description: 为 Knowledge Sea 技术文章选择并绘制类型准确、语义分层、可扫描的 Mermaid 架构图、流程图、时序图、状态图、ER 图与类图。
---

# Mermaid 图解专家

目标不是“有图”，而是让读者在一秒内分辨入口、核心逻辑、存储、外部系统、异步路径、成功、重试和失败。先从已核对证据中找出最难用文字还原的关系，再选择最合适的图型。不要为了统一风格把所有内容都画成普通方框流程图。

## 硬性安全约束（Knowledge Sea 渲染器）

只使用这些图型：`flowchart`、`sequenceDiagram`、`stateDiagram-v2`、`erDiagram`、`classDiagram`。

严禁输出：frontmatter 或 `%%{...}%%` 初始化指令、原始 HTML（包括 `<br/>`）、`click`、`link`、`links`、`style`、`classDef`、`linkStyle`、`url(...)`、`img:`、`icon:`、外部图片或图标。标签使用纯文本；泛型写成 Mermaid 字符实体，如 `Observable#60;BaseEvent#62;`。

颜色和字体由站点统一注入。你只负责结构、形状、分组和语义角色类。

## 图型选择矩阵

- **静态架构、执行流水线、分支路由、部署边界、排障决策**：`flowchart TD` 或 `flowchart LR`。
- **跨进程/跨组件调用、请求响应、流式事件、并发或失败恢复时序**：`sequenceDiagram`。
- **生命周期、任务状态机、超时、取消、重试、资源释放边界**：`stateDiagram-v2`。
- **数据库表、队列记录、核心实体及基数关系**：`erDiagram`。
- **模块、接口、类、继承、实现和依赖层级**：`classDiagram`。
- 极短调用链或目录树可用 `text` 围栏，但任何复杂关系都不要用 ASCII 勉强替代图型。

每个「机制：名称」小节在解释之前都放一张对应图。总览图不能代替机制图；相邻小节不复用同一张图。每张图回答一个具体问题，尽量少于 12 个节点；超过时拆成两张或按子图分层。

## Flowchart：形状 + 语义角色

节点 ID 用短英文，标签用短中文短语。不要把整句说明写到节点或边上。

形状约定：

- 入口、触发器、终点：`A([GitHub Webhook])`
- 普通处理：`B[Validate Payload]`
- 存储、数据库、队列、文件：`C[(Job Queue)]`
- 判断/分支：`D{Signature valid?}`
- 子流程/复用模块：`E[[Dispatch Job]]`
- 输入、输出、事件载荷：`F[/job payload/]`
- 外部服务可用圆柱或矩形加 `:::external`，关键是用角色表达边界。

语义角色类直接写在节点后：

```mermaid
flowchart TD
    accTitle: 改写任务投递路径
    A([用户提交]):::entry --> B{校验指令与笔记}:::core
    B -->|无效| X[拒绝并提示]:::danger
    B -->|有效| C[(SQLite 队列)]:::store
    C --> D[[Worker 执行改写]]:::async
    D --> E{校验通过?}:::warn
    E -->|否| F[保留原文并记录失败]:::danger
    E -->|是| G([发布新 revision]):::ok
    H[(DeepWiki / 仓库证据)]:::external -.-> D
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

用 `subgraph` 表示信任边界、进程边界或层级，不要在嵌套过深时继续套娃：

```mermaid
flowchart LR
    accTitle: 本地服务边界
    subgraph Browser[浏览器]
        UI[Article Workbench]:::entry
    end
    subgraph Local[本机服务]
        API[Next API]:::core
        Q[(SQLite Queue)]:::store
        W[Parallel Worker]:::async
    end
    LLM[DeepSeek Harness]:::external
    UI --> API --> Q --> W --> LLM
```

## SequenceDiagram：交互而非流水账

只保留必要参与者。跨系统边界明显时用 `box` 分组；分支用 `alt/else`，循环用 `loop`，并行用 `par`，关键约束用 `Note`。同步请求、返回、异步事件的方向必须准确；返回值简洁。

```mermaid
sequenceDiagram
    accTitle: 改写任务执行时序
    box 本机
        participant UI as Workbench
        participant API as Rewrite API
        participant W as Worker
        participant DB as SQLite
    end
    participant H as Harness

    UI->>API: POST /rewrite/
    API->>DB: enqueue idempotent job
    API-->>UI: 202 job
    W->>DB: claim job
    W->>H: rewrite prompt + notes
    alt 校验通过
        H-->>W: revised markdown
        W->>DB: publish revision + done
    else 校验失败
        H-->>W: invalid output
        W->>DB: failed(保留原文)
    end
```

## StateDiagram-v2：状态、事件和边界

用于说明状态机，不要画成变相流程图。标出触发事件、起止状态、重试/取消/超时路径。必要时用 `state ... as` 为中文状态命名，并用 `note` 解释关键不变量。

```mermaid
stateDiagram-v2
    accTitle: 任务生命周期
    [*] --> queued
    queued --> running: claim
    running --> validating: model output
    validating --> done: publish ok
    validating --> failed: schema or safety error
    running --> failed: timeout / abort
    failed --> [*]
    done --> [*]
```

## ERDiagram 与 ClassDiagram

`erDiagram` 只画核心实体，标明主键、外键和基数；字段名保持源码真实命名。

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

`classDiagram` 用于接口和模块层级，避免把每个函数都塞进去：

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

1. 先写一句读图目标，再插图，再用 2–4 行短段解释不变量、边界和取舍。
2. 图旁优先配 8–30 行可迁移的核心代码片段，并标明真实源码路径和符号。
3. 箭头方向、失败分支、并发关系、状态终态必须有证据；没有证据就不画。
4. 发布前逐图检查：图型是否最贴切；入口/核心/存储/外部/异步/成功/警告/失败是否能一眼区分；标签是否短；是否存在重复节点、悬空节点、错误返回箭头或无法渲染的语法。
