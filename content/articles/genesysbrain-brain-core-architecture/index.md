---
slug: genesysbrain-brain-core-architecture
title: GenesysBrain brain_core 源码导读：零明文边界、擦除栅栏与三阶段 Ingest
summary: 以一次密封写入与查询为主线，拆解 brain_core 的 Masker 与 Core 进程边界、gbenv/1 信封、单副本读规则、擦除标记栅栏与回执票据驱动的三阶段版本提交，并给出可迁移的最小实现与验证用例。
topics:
- open-source
tags:
- architecture
- protocol
- state-machine
- typescript
- ai-agents
language: zh
status: published
access: free
published_at: 2026-12-26T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/genesysbrainlld/brain_core
  references: []
  generated_at: 2026-12-26T08:26:32.663Z
---

## 核心结论

- **零明文边界**：Masker 持有入口私钥、空间纪元密钥与 `K_wrap`，自己却没有任何数据库表；Core 拥有 `core` 模式全部 67 张表，却打不开客户端发来的信封。
- **规则单副本**：谁能读一行、谁能写一个 Space，只在 `packages/kernel-authorization` 定义一次；数据库里的 SQL 条件是第二处求值，并被单元测试逐条对拍。
- **写入可排序、擦除可阻断**：每次写入在脱敏之前先取回执票据，版本顺序由票据而非任务完成顺序决定；==只有提交时标记一致，旧写入才被接受==，旧标记的写入不能复活数据。
- **清文由 Masker 释放**：Core 不调用聊天模型，答案补全和明文渲染都在 Masker；Core 负责二次读取、写 `served_in_clear` 审计并中继密封回复。
- **工程代价明确**：两进程、mTLS、证书锚、信封与密钥轮换带来显著复杂度，换来的是“Core 被攻破也拿不到明文与密钥”的可验证边界。

## 背景

```mermaid
flowchart TD
  accTitle: 一次写入如何脱敏并生成记录
  N0["写入文本"]
  N1["Masker"]
  N2["标签文本"]
  N3["Core"]
  N4["段落"]
  N5["摘要"]
  N6["类型化记录"]
  N7["对话"]
  N0 -->|"提交文本"| N1
  N1 -->|"替换为标签"| N2
  N2 -->|"提交脱敏文本"| N3
  N3 -->|"建立段落"| N4
  N3 -->|"建立摘要"| N5
  N3 -->|"建立类型化记录"| N6
  N3 -->|"建立对话"| N7
```

GenesysBrain 是面向 Agent 与人的记忆平台：写入文本先由独立服务 **Masker** 识别姓名、金额、证件等个人数据并替换为标签，再由 **Core** 建立可检索的段落、摘要、类型化记录与对话。

仓库用 Node 24、TypeScript、Postgres 17、`pgvector` 与 `pg_textsearch`，身份来自 OpenID Connect，客户端包括 CLI `gb`、两种 SDK、本地 MCP 和托管 MCP。

```mermaid
flowchart TD
  accTitle: 一次写入与擦除的主线
  N0["一次写入"]
  N1["脱敏"]
  N2["排序"]
  N3["提交"]
  N4["一次擦除"]
  N5["旧写入"]
  N0 -->|"先脱敏"| N1
  N1 -->|"再排序"| N2
  N2 -->|"后提交"| N3
  N4 -->|"阻断"| N5
```

代码规模并不小：`services/core`、`services/masker`、`packages`、`apps`、`index` 下非测试 TypeScript 约 17.9 万行；生成的 `openapi-core.json` 有 78 个操作，`cli.json` 有 73 个命令与 5 个本地命令。阅读时不应按文件平铺，而应沿“一次写入如何被脱敏、排序、提交，以及一次擦除如何阻断旧写入”这条主线展开。

许可方面需要先说明：仓库采用 **source-available** 的 `brain_core License 1.0`，阅读与评估之外的商业使用、组织使用需要付费许可或单独协议，不能当作普通 MIT 项目直接嵌入产品。

## 深入分析

下面先给出进程与子系统全景，再逐个拆解核心组件，随后沿四条运行链路和四项关键机制核对设计取舍。

## 系统全景

设想开发者用 CLI 把一份含客户姓名与合同的文档写入项目 `first` 的 `notes` Space，再让 Agent 回答“合同签给谁”。约束同时存在：客户端不能把明文交给 Core；Core 不能持有解密密钥；Agent 只能读有权访问的 Space；擦除后，擦除前开始脱敏的旧任务不能把数据写回来。

```mermaid
flowchart TD
    accTitle: 系统进程与依赖边界
    subgraph Client[客户端进程]
        CLI[客户端与宿主]:::entry
    end
    subgraph Masker[Masker 进程]
        EDGE[Edge 入口]:::core
        PIPE[脱敏流水线]:::core
        NER[NER 与评审运行时]:::async
    end
    subgraph Core[Core 进程组]
        API[API 双监听]:::core
        WK[Worker 阶段执行]:::async
    end
    PG[(Postgres 与向量)]:::store
    MDL[模型提供商]:::external
    CLI -->|密封写入| API
    CLI -->|明文请求| EDGE
    EDGE -->|内部通道| API
    API -->|脱敏调用| PIPE
    WK -->|阶段脱敏| PIPE
    PIPE --> NER
    API --> PG
    WK --> PG
    PIPE --> MDL
    WK --> MDL
```

读图时先看进程边界：`Masker` 与 `Core` 各自独立部署，只有内部 mTLS 通道和 HTTP 调用相连；`NER 与评审运行时` 是 Masker 调用的两个 Python 运行时，不接触数据库。客户端有两种入口，密封客户端走 Core 公共面，普通 HTTP 客户端或 MCP 宿主走 Masker 的 Edge。

| 子系统 | 组件 | 主要功能 | 调用方 | 输入输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 客户端与契约面 | Surface 声明与生成器 | 声明全部 Core 操作并生成 OpenAPI、CLI、MCP 与 SDK 表 | 生成器、Core 路由、CLI、SDK | `Operation` 声明 → 各端文档与调用表 | 无运行时状态 | `packages/surface/src/declaration.ts`、`model.ts` |
| 客户端与契约面 | SDK、CLI 与两个 MCP 服务器 | 密封、签名、重试、本地 MCP 与托管 MCP | 人、Agent、脚本、MCP 宿主 | 命令或工具参数 → 密封请求与校验后的响应 | 本地凭据与证书缓存 | `packages/sdk/src/client.ts`、`apps/cli/src/context.ts`、`services/masker/src/edge/mcp/server.ts` |
| 脱敏与信封 | Masker 准入与脱敏 | 打开 `gbenv/1` 信封、识别个人数据、封装密文 | Core、Edge、托管 MCP 宿主 | 密封信封与 Core 上下文 → 掩码文本、标签、密文字典 | 密钥、缓存与会话在 Masker；无表 | `services/masker/src/envelope/admission.ts`、`pipeline/mask.ts`、`calls/ingestMask.ts` |
| 脱敏与信封 | Edge 与托管 MCP | 非密封客户端入口、查询渲染与 MCP 工具 | 普通 HTTP 客户端、MCP 宿主 | 明文请求 → 掩码结果、答案或渲染值 | 同上 | `services/masker/src/edge/work.ts`、`edge/mcp/server.ts` |
| 核心授权与写入 | Kernel 授权与 SQL 读规则 | 判定 Space 读写、行可读性并下推 SQL 条件 | Core 路由、仓储、Worker | 凭据事实与行事实 → 决策或 SQL 条件 | 无状态，规则只读 | `packages/kernel-authorization/src/memoryRead.ts`、`spaceWrite.ts`；`services/core/src/repositories/readRule.ts` |
| 核心数据面 | Core API 双监听 | 会话交换、密封写入与读取、入队、任务与查询路由 | 客户端、Masker Edge、Masker 内部通道 | 请求 → 202 任务、结果或问题响应 | 全部表与序列归 Core | `services/core/src/http/application.ts`、`sealedIngestRoute.ts`、`server.ts` |
| 核心数据面 | Ingest Worker 与阶段 | 认领任务、三阶段提交、删除、擦除与维护 | 队列、Masker、模型提供商 | 任务与租约 → 版本、记录、擦除结果 | `core.documents`、`ingest_jobs` 等 67 表 | `services/core/src/worker/ingestWorker.ts`、`ingest/document/stageOne.ts` 至 `stageThree.ts` |
| 存储与外部 | Postgres、模型、身份提供商 | 持久化 67 表、向量、身份与模型调用 | Core、Masker | SQL、向量请求、令牌 → 行、向量、身份事实 | Postgres 为唯一持久状态 | `services/core/src/schema/index.ts`、`services/core/db/ddl.sql`、`packages/model-client`、`packages/auth-server` |

边界划在这里而不是合并，核心原因是**能力分离**：Masker 需要密钥与模型，但不该拥有表；Core 需要表与事务，但不该拥有密钥。合并后，一次 Core 进程被攻破就会同时拿到明文、密钥与全表，授权规则也会因为代码共享而被绕过。

```mermaid
flowchart TD
    accTitle: 两种入口的信任边界
    A([密封客户端]):::entry --> C[Core 公共面]:::core
    B([明文客户端]):::entry --> D[Masker Edge]:::core
    subgraph Masker[Masker 进程]
        D
        E[内部脱敏通道]:::core
    end
    C -->|脱敏调用| E
    E -->|掩码结果| C
    D -->|入队调用| F[Core 内部面]:::core
    C --> G[(Core 表与队列)]:::store
    F --> G
```

图中密封路径是 `Core 公共面 → Masker 内部脱敏通道 → 掩码结果回到 Core → Core 入队`，Core 从不把信封内容写入日志或表；明文路径则是 `Masker Edge → Core 内部面`，由 Edge 在脱敏后携带准入票据入队。==Core 不持有解密密钥，Masker 不持有数据库凭据==，两条路径最终都落到 `Core 表与队列`，权限、幂等与擦除标记只需在 Core 一侧守一次。

### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 按“谁持有密钥”和“谁持有数据”拆进程；按“谁先看到明文”拆入口；按“谁决定可读”收拢授权内核 |
| 共同保证 | Core 拿不到明文与密钥；Masker 拿不到表；所有持久状态与最终授权都在 Core |
| 设计理念 | 用部署边界与依赖规则把安全属性变成可验证事实，而不是依赖调用方自觉 |
| 可迁移实践 | 任何“敏感数据 + 检索 + 多租户”的系统，都可先把加密/脱敏服务与数据面拆开，再在数据面统一做授权与审计 |
| 更简单替代 | 单进程内用字段级加密与 RLS 也能起步，但密钥与数据同库时无法承诺“数据面被攻破仍无明文” |
| 最小契约 | 密文服务无表、数据服务无密钥；跨边界只传密文、掩码文本与短时票据；所有写提交校验同一版本标记 |
| 边界测试与预期 | 让 Core 进程读取 `envelope` 与 `enclave_wraps` 字段，预期只能得到不可解析字节；把 Masker 指向数据库，预期连接被拒绝 |

## 核心组件逐一拆解

### 子系统一：客户端与契约面

#### Surface 声明与生成器

`packages/surface` 用一份 `Declaration` 描述全部操作，再由生成器产出 OpenAPI 文档、CLI 命令表、MCP 工具表和 SDK 方法表。Core 路由并不手写这些契约，而是从声明投影出已构建单元，避免“文档、CLI、MCP、服务端校验”四份定义漂移。

```mermaid
flowchart TD
    accTitle: 单一声明生成多端契约
    A[契约声明]:::core --> B[声明汇总]:::core
    B --> C[OpenAPI 文档]:::store
    B --> D[CLI 命令表]:::store
    B --> E[MCP 工具表]:::store
    C --> F[Core 路由校验]:::core
    D --> G([CLI 与本地 MCP]):::entry
    E --> H([托管 MCP 与 SDK]):::entry
```

图中从 `契约声明` 到 `声明汇总` 是源码里的 `Operation[]` 汇总，再分别投影到 `OpenAPI 文档`、`CLI 命令表`、`MCP 工具表`。`Core 路由校验` 读取同一份声明，所以一个操作若未在声明里标记为已构建，就不会被服务端暴露。

```ts
// 节选：packages/surface/src/operations/content.ts 中的 ingestMemory
// 注释为讲解补充，标出声明如何同时约束协议、CLI、MCP 与往返成本
export const ingestMemory: Operation = {
    method: 'post',
    path: '/v1/projects/{projectId}/spaces/{spaceId}/memories',
    operationId: 'ingestMemory',
    'x-gb-plane': 'core',             // 只由 Core 公共监听器提供
    'x-gb-credential': 'bound',       // 必须绑定会话或 API Key
    'x-gb-sealed': true,              // 请求体是密封信封，Core 不打开
    'x-gb-proof': 'envelope',         // 需要信封证明
    'x-gb-idempotency': 'required',   // 写入必须携带幂等键
    'x-gb-idempotency-window': { basis: 'job_finished', seconds: 86400 },
    'x-gb-cli': 'gb memories ingest',
    'x-gb-mcp': 'genesysbrain_ingest',
    'x-gb-round-trips': '2 statements, 4 round trips; 1 call from the core to the masker',
    'x-gb-stability': 'stable',
};
```

这段声明把“两次语句、四次往返、一次 Masker 调用”写进契约，门禁与测试可以据此检查实现有没有多出隐藏往返；`x-gb-sealed` 与 `x-gb-idempotency` 则让客户端生成器自动选择密封与重试策略。

```mermaid
classDiagram
    accTitle: 契约声明的类型关系
    class Declaration {
        <<type>>
        +format
        +built
        +planes
        +operations
    }
    class Operation {
        <<type>>
        +operationId
        +method
        +path
    }
    class OperationId {
        <<type>>
    }
    class GenesysBrain {
        +call(operation)
    }
    Declaration "1" *-- "*" Operation : operations
    Operation ..> OperationId : 生成联合类型
    GenesysBrain ..> Operation : 读取生成表
```

类图对应真实类型：`Declaration.operations` 是 `readonly Operation[]`，属于组合；`OperationId` 由生成器从 `operationId` 汇总成联合类型，SDK 的 `GenesysBrain` 只通过生成表依赖操作，不手写每个方法。约束由类型保证的部分是字段形状与必填项，而“声明与实现一致”仍靠 `tools/surface/gate.ts` 的运行时门禁检查。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 契约单一声明，多端投影 | 每个已构建操作在声明、服务端与生成物三处一致 | 文档写“需要幂等键”而服务端未校验，或 CLI 漏传证明头 | 多端 SDK 或 CLI 并存时适用；代价是生成器与门禁投入 | 单客户端手写请求，用契约测试防漂移 | 每个操作声明鉴权、幂等、密封与输出校验，生成物由门禁对拍 | 新增一个“未构建”操作，预期服务端不暴露且生成物不出现 |

#### SDK、CLI 与两个 MCP 服务器

SDK 的 `GenesysBrain` 不手写任何操作：它按声明读取路径、请求体、凭据、证明与密钥绑定，再统一处理密封、重试、时钟纠正与证书刷新。CLI 和本地 MCP 都通过这个客户端调用 Core；托管 MCP 则位于 Masker 的 Edge，与本地 MCP 共享同一套消息读取与工具语义，但入口在边缘。

```mermaid
flowchart TD
    accTitle: SDK 单次调用的重试与重封
    A([调用操作]):::entry --> B[按声明准备请求]:::core
    B --> C[密封并加证明]:::core
    C --> D[发送到服务端]:::external
    D --> E{响应是否成功}:::core
    E -->|成功| F([校验并返回]):::ok
    E -->|失败| G{可重试或重封}:::core
    G -->|是| B
    G -->|否| H([抛出拒绝]):::danger
```

图中 `可重试或重封` 是客户端唯一的恢复判断点：`retryable` 且操作安全、带幂等键或声明可重复时重试；`action: 'reseal'` 时只对密封请求重封；`refresh_certificates` 则先重读证书再重试。这个顺序保证“重试不改变请求身份”，因为同一个幂等键会被复用。

```ts
// 节选：packages/sdk/src/client.ts 的 #tried
// 注释已翻译并压缩，保留重试、重封与证书刷新的判断顺序
const repeatable = operation.safe || operation.repeatable
    || values.get('idempotencyKey') !== undefined;
// 省略请求准备与发送细节
const refusal = problemOf(answer);
const stale = refusal.code === 'client_proof_stale'
    || (operation.body === 'sealed' && SEALED_CLOCK_CODES.has(refusal.code));
if (stale && !corrected && this.#corrects(answer)) { corrected = true; attempt -= 1; continue; }
// 纪元过期等要求重封的拒绝：只对密封请求重试
if (refusal.action === 'reseal' && operation.body === 'sealed' && attempt <= this.#retries) continue;
// 证书轮换：先刷新证书，再按原操作重试一次
if (refusal.action === 'refresh_certificates' && operation.body === 'sealed' && !refreshed) {
    refreshed = true;
    await this.refreshCertificates();
    continue;
}
// 可重试且可重复：保留同一幂等键，等待 Retry-After 或退避
if (refusal.retryable && repeatable && attempt <= this.#retries) {
    const after = retryAfterMs(answer.headers.get('retry-after'));
    if (after === null || after <= MAX_RETRY_AFTER_MS) {
        if (!NOTHING_WRITTEN.has(refusal.code)) tries.open = true;
        await this.#sleep(after ?? this.#backoff(attempt));
        continue;
    }
}
```

`tries.open` 用来记录“上一次尝试可能已经写入但没拿到响应”，防止把不确定失败当作“肯定没写”；`reseal` 分支不增加普通重试计数，但仍受 `#retries` 约束，避免无限重封。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 生成表驱动客户端，失败按声明分类恢复 | 同一幂等键贯穿所有重试；重封不改变操作语义 | 把网络超时当“未写入”导致重复写入；证书轮换后永久失败 | 多入口共用客户端时适用；代价是重试与证书状态机复杂 | 每个调用点手写重试，易漏幂等键 | 操作声明可重试、可重封、需刷新证书三类语义 | 模拟服务端返回 `stale_epoch`，预期只重封一次并复用原幂等键 |


**设计与实践（子系统小结）**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 声明层统一契约，生成器产出多端，SDK、CLI 与 MCP 统一密封和恢复；共同保证同一操作在各入口语义一致、失败分类一致 |
| 设计理念 | 契约先于实现，客户端只做声明驱动的机械适配 |
| 可迁移实践 | 适用多端 SDK、CLI 与 MCP；代价是生成器与门禁投入；先写一份机器可读操作表，再生成客户端与服务端校验 |
| 更简单替代 | 单客户端可手写请求，但需用契约测试防止文档与实现漂移 |
| 最小契约 | 每个操作声明鉴权、幂等、密封、重试与输出校验，生成物由门禁对拍 |
| 边界测试与预期 | 新增一个未构建操作，预期不进入服务端文档与生成客户端；模拟 stale_epoch，预期只重封一次并复用幂等键 |


### 子系统二：脱敏与信封

#### 信封准入与脱敏调用

```mermaid
flowchart TD
  accTitle: Masker 准入检查如何执行
  N0["Masker"]
  N1["六项检查"]
  N2["独立拒绝码"]
  N3["后续内容"]
  N4["格式与密钥"]
  N5["密文"]
  N6["作用域"]
  N7["业务载荷"]
  N0 -->|"按固定顺序执行"| N1
  N1 -->|"任一步失败返回"| N2
  N1 -->|"失败后不再读取"| N3
  N1 -->|"检查格式与密钥"| N4
  N1 -->|"核对作用域"| N6
  N4 -->|"验证后打开"| N5
  N6 -->|"核对后读取"| N7
```

Masker 收到 `ingest.mask` 或查询调用时，先按固定顺序完成六项检查，任何一步失败都返回独立拒绝码，且不再读取后面的内容。==准入顺序不可交换==，在验证格式与密钥之前不打开密文，在核对作用域之前不读取业务载荷。

```mermaid
flowchart TD
    accTitle: 密封信封准入的固定顺序
    A([密封请求]):::entry --> B[解析信封与密钥]:::core
    B --> C[验证客户端证明]:::core
    C --> D[打开并验签信封]:::core
    D --> E[检查有效期]:::core
    E --> F[核对操作阶段]:::core
    F --> G[核对空间作用域]:::core
    G --> H[检查同意与幂等]:::core
```

图中每一步都对应 `admitSealed` 的固定顺序：`解析信封与密钥` 失败给 `envelope_malformed`、`ingress_key_unknown` 或 `ingress_key_retired`；`验证客户端证明` 失败给 `client_proof_invalid`；`打开并验签信封` 失败给 `envelope_unopenable`；有效期检查限制 `ttl <= 60` 秒并允许 5 秒时钟偏差；最后才核对操作、阶段、单一 Space、工作区与凭据绑定。

```ts
// 节选：services/masker/src/envelope/admission.ts 的 admitSealed
// 注释已翻译；省略第 5、6 步的操作与作用域比较细节
function admitSealed(input, deps, operation) {
    // 1. 格式与密钥：旧证书的 kid 会被明确拒绝
    const read = readEnvelope(input.envelope);
    if (!read.ok) refused(read.code);
    const { header } = read;
    const ingress = deps.custody.ingressKey(header.kid);
    if (ingress === null) refused('ingress_key_unknown');
    if (ingress.state === 'retired') refused('ingress_key_retired');

    // 2. 客户端证明：Core 已在内存中验证，这里再把它绑定到信封
    const proof = readEnvelopeProof(input.proof);
    if (!proof.ok) refused('client_proof_invalid');
    const client = ecPublicKey(input.context.clientKey);
    if (client === null || proof.header.kid !== thumbprint(client.jwk)
        || !envelopeProofVerifies(proof, input.envelope as string, client.jwk)) {
        refused('client_proof_invalid');
    }

    // 3. 打开信封：头部被改写会在这里失败
    const content = openEnvelopeContent(read, ingress.privateKey);
    if (content === null) refused('envelope_unopenable');

    try {
        // 4. 有效期：只在此处按本机时钟与 5 秒容差判定
        const ttl = header.exp - header.iat;
        if (ttl <= 0 || ttl > ENVELOPE_MAX_TTL_SECONDS) refused('envelope_ttl_invalid');
        const now = deps.clock();
        if (header.iat * 1000 > now + ENVELOPE_SKEW_SECONDS * 1000) refused('envelope_not_yet_valid');
        if (now > (header.exp + ENVELOPE_SKEW_SECONDS) * 1000) refused('envelope_expired');
    } catch (error) {
        content.fill(0); // 打开后的明文缓冲区在异常路径清零
        throw error;
    }
    return { header, content };
}
```

```mermaid
flowchart TD
  accTitle: 明文缓冲区何时被清零
  N0["打开成功"]
  N1["注册 catch"]
  N2["作用域比较"]
  N3["比较抛错"]
  N4["content.fill(0)"]
  N5["明文缓冲区清零"]
  N0 -->|"成功后注册"| N1
  N1 -->|"后续执行"| N2
  N2 -->|"抛错"| N3
  N3 -->|"进入 catch"| N4
  N4 -->|"清零"| N5
```

`content.fill(0)` 只在打开成功后注册的 `catch` 里执行，确保后续作用域比较抛错时明文缓冲区被清零；这种“先打开再清零”的写法比把明文留给垃圾回收更可控。

```mermaid
classDiagram
    accTitle: 信封准入与脱敏结果类型
    class EnvelopeHeader {
        <<type>>
        +typ
        +alg
        +enc
        +kid
        +ws
        +sp
        +sid
        +op
        +ph
        +consent
        +idk
        +iat
        +exp
    }
    class AdmissionContext {
        <<type>>
        +workspace
        +spaces
        +operation
        +phase
        +sid
        +clientKey
    }
    class Admitted {
        <<type>>
        +header
        +workspace
        +space
        +idempotencyKey
        +payload
        +copies
    }
    class MaskResult {
        <<type>>
        +masked
        +namespace
        +identities
        +dictionary
        +tier3Tags
    }
    class Custody {
        <<type>>
        +ingressKey(kid)
    }
    EnvelopeHeader ..> Admitted : 校验后进入
    AdmissionContext ..> EnvelopeHeader : 逐字段对照
    Custody ..> EnvelopeHeader : 提供入口密钥
    Admitted ..> MaskResult : 脱敏产出
```

类图是类型映射而非继承：`EnvelopeHeader` 与 `AdmissionContext` 通过 `admitSealed` 的字段比较发生依赖；`Custody` 只提供入口密钥，不接触业务载荷；`Admitted` 的 `payload` 进入脱敏后才产生 `MaskResult`。哪些约束由类型保证？`EnvelopeHeader` 的必填字段与字面量类型由 TypeScript 与 Zod 保证；密钥是否在役、是否过期、是否同一 Space 属于运行时检查。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 准入按固定顺序短路，明文缓冲区显式清零 | 未通过格式与密钥检查不打开信封；失败码不泄露后续内容 | 用畸形信封探测密钥状态；异常路径残留明文 | 接收外部密封载荷时适用；代价是顺序维护与明文清零 | 先解密再逐项校验，简单但泄露面更大 | 固定准入顺序与独立拒绝码，异常路径清零 | 构造过期信封，预期得到 `envelope_expired` 且不进入脱敏 |

#### 脱敏流水线与密文材料

```mermaid
flowchart TD
  accTitle: mask() 如何生成密文材料
  N0["mask()"]
  N1["转义"]
  N2["规则检测与分窗 NER"]
  N3["跨度裁决与传播"]
  N4["身份归一"]
  N5["标签与字典封装"]
  N6["密文材料"]
  N7["Core"]
  N0 -->|"先执行转义"| N1
  N1 -->|"再跑规则检测与分窗 NER"| N2
  N2 -->|"做跨度裁决与传播"| N3
  N3 -->|"做身份归一"| N4
  N4 -->|"做标签与字典封装"| N5
  N5 -->|"输出掩码与密文材料"| N6
  N6 -->|"供 Core 存密文"| N7
```

真正的识别由 `mask()` 完成：先转义，再跑规则检测与分窗 NER，随后做跨度裁决、传播、身份归一、标签与字典封装。输出不仅是掩码文本，还包括身份提案、标签、Tier 3 标记、擦除键与加密字典，供 Core 存密文而不存明文。

```mermaid
flowchart TD
    accTitle: 脱敏流水线的阶段顺序
    A([明文文本]):::entry --> B[转义与规则检测]:::core
    B --> C[[NER 分窗识别]]:::async
    C --> D[跨度裁决与传播]:::core
    D --> E[身份归一与标签]:::core
    E --> F[字典与密文封装]:::store
    F --> G([掩码文本与材料]):::ok
```

图中 `转义与规则检测` 在模型之前运行，避免规则文本被模型误读；`NER 分窗识别` 只读窗口，不认识的部分不会凭空产生标签；`跨度裁决与传播` 决定一个姓名是否在全文其他出现处沿用同一身份。最终 `字典与密文封装` 把值封进 `gbc/1` 密文，Core 只能看到标签与密文块。

```ts
// 节选：services/masker/src/pipeline/mask.ts 的 MaskResult
// 注释已翻译，省略计数与内部时序字段
export type MaskResult = {
    /** 掩码后的文本：每个被识别的跨度替换为标签 */
    readonly masked: string;
    /** 本次写入的 Tier 3 命名空间 */
    readonly namespace: string;
    /** 掩码文本中的 Tier 1/2 标签，按首次出现顺序去重 */
    readonly anchors: readonly string[];
    readonly identities: readonly IdentityProposal[];
    readonly mentionLookup: readonly MentionLookupPair[];
    readonly urlWritings: readonly UrlWriting[];
    /** 写入字典：页面注册表与 Tier 3 值，均以密文交付 */
    readonly dictionary: FamilyDictionary;
    /** 明文保留姓名的擦除键 ek1_ 与词片键 ec1_，供擦除定位 */
    readonly erasureKeys: readonly string[];
    readonly pieceKeys: readonly string[];
    readonly tier3Tags: readonly Tier3Mark[];
    readonly maskedBy: MaskedBy;
};
```

`erasureKeys` 与 `pieceKeys` 的存在说明系统允许项目按策略把某些姓名留在明文，但仍要能在之后按姓名找到这些文本；键不暴露姓名本身，只作为擦除时的匹配线索。`tier3Tags` 区分“金额/地址”与“出生日期/年龄”等是否属于个人，Core 据此决定哪些值必须随擦除处理。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 识别与封装分离，输出掩码文本加密文材料 | 掩码文本中不出现被识别明文；字典与值只在密文中 | 模型漏读导致明文直入索引；同一姓名在不同段落得到不同标签 | 需要把脱敏结果交给不可信数据面时适用；代价是字典与密文管理 | 只返回字符串并同步写库，简单但无法隔离密钥 | 脱敏输出同时包含掩码文本与密文材料 | 输入同一姓名两次，预期得到同一标签与同一字典项 |

#### Edge 与托管 MCP

```mermaid
sequenceDiagram
  accTitle: Edge 的请求与 stale_epoch 重试
  participant N0 as "Edge"
  participant N1 as "普通 HTTP 客户端"
  participant N2 as "托管 MCP 宿主"
  participant N3 as "Core"
  participant N4 as "脱敏"
  N1 ->> N0 : 发起请求
  N2 ->> N0 : 发起请求
  N0 ->> N3 : 用准入票据取读闸与纪元
  N3 ->> N0 : 返回读闸事实与纪元
  N0 ->> N4 : 执行脱敏
  N4 ->> N0 : 返回脱敏结果
  N0 ->> N3 : 向内部面入队
  N3 ->> N0 : 返回 stale_epoch
  N0 ->> N3 : 仅重试一次
```

Edge 是 Masker 进程里的另一个监听器，服务不密封的普通 HTTP 客户端与托管 MCP 宿主。它先用准入票据拿到 Core 的读闸事实与纪元，再脱敏并向 Core 内部面入队；如果脱敏期间 Space 纪元轮换，Core 会返回 `stale_epoch`，Edge 只重试一次。

```mermaid
flowchart TD
    accTitle: Edge 明文写入的准入与重试
    A([明文写入]):::entry --> B[Edge 准入取票]:::core
    B --> C[Masker 脱敏]:::core
    C --> D[Core 内部面入队]:::external
    D --> E{返回状态}:::core
    E -->|成功| F([202 返回任务]):::ok
    E -->|纪元过期| G([重封后重试一次]):::warn
    E -->|其他拒绝| H([原样返回拒绝]):::danger
```

图中 `Edge 准入取票` 让 Core 一次性返回凭据、写事实、当前纪元与擦除标记，避免 Edge 自己维护授权状态；`纪元过期` 的重试也复用第一次的票据，因此“一个请求一个回执”不会被重试破坏。

```ts
// 节选：services/masker/src/edge/work.ts 的入队与重试分支
// 注释已翻译并压缩
const enqueued = await core.enqueue(
    { ticket: admission.ticket, projectId: request.projectId, spaceId: request.spaceId, body },
    signal,
);
if (enqueued.ok) return done(accepted(request.projectId, enqueued.value));
// Core 的 5xx 不说明写入是否发生，标记为未确认，交由上层按可重试处理
if (enqueued.refusal.status >= 500) {
    return done({ ...passedOn(enqueued.refusal, work.declared.ingest), unconfirmed: true });
}
// 通道自身的 401 不是客户端凭据问题，转成 503
if (enqueued.refusal.code === 'channel_refused') return done(unavailable('enqueue_unauthorized'));
if (enqueued.refusal.code !== 'stale_epoch') return done(passedOn(enqueued.refusal, work.declared.ingest));
// 两次调用之间发生纪元轮换：用新纪元重新准入与脱敏，最多一次
if (attempt >= 1) return done(unavailable('epoch_not_current'));
```

这里最重要的区分是“5xx 可能已经写入”与“业务拒绝肯定未写入”：前者带 `unconfirmed: true` 交给上层决定是否重试，后者原样透传拒绝码，不会重复脱敏。::warning[把 5xx 当作肯定未写入会导致重复提交]。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| Edge 只做入口与渲染，授权事实由 Core 票据提供 | 同一请求的票据在重试中不变；`stale_epoch` 最多重试一次 | Edge 自己缓存权限导致撤权后仍可写；重试生成新回执 | 服务不能密封的 HTTP 客户端时适用；代价是额外一次准入调用 | 让客户端自己签名并直连 Core，需改客户端 | 票据携带授权事实与回执，重试复用票据 | 模拟第一次入队返回 `stale_epoch`，预期第二次成功且回执票据不变 |


**设计与实践（子系统小结）**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 准入按序校验，流水线识别并封装，Edge 提供非密封入口；共同保证明文只在 Masker 内出现，Core 只收掩码与密文 |
| 设计理念 | 把看见明文的能力集中到最小可信进程，入口差异由适配层吸收 |
| 可迁移实践 | 适用需要独立脱敏或模型调用、但数据面不能持密钥的系统；代价是多一次网络调用与密钥轮换；可先同机独立进程，保留准入顺序、明文清零与密文输出 |
| 更简单替代 | 同进程库式脱敏，风险是密钥与数据同域，边界无法独立验证 |
| 最小契约 | 准入固定顺序、错误码不泄露后续内容、输出只含掩码与密文材料 |
| 边界测试与预期 | 过期信封预期 envelope_expired 且不进入脱敏；同一姓名两次写入预期得到同一标签与同一字典项 |


### 子系统三：核心授权与写入

#### Kernel 授权与 SQL 读规则

```mermaid
classDiagram
  accTitle: 授权包中的谓词与决定函数
  class N0["kernel-authorization"]
  class N1["纯函数谓词"]
  class N2["自家表事实"]
  class N3["decideRequestRead"]
  class N4["Space"]
  class N5["decideSpaceWrite"]
  class N6["decideMemoryRead"]
  N0 ..> N1 : 包含唯一授权规则副本
  N1 ..> N2 : 只从自家表读事实
  N1 ..> N3 : 决定读取可进入哪些 Space
  N3 ..> N4 : 判定可进入的 Space
  N1 ..> N5 : 决定写入
  N1 ..> N6 : 决定单行是否可读
```

`packages/kernel-authorization` 是唯一的授权规则副本，所有谓词都是“从自家表读出的事实”的纯函数，不接收令牌或请求。`decideRequestRead` 决定一个读取能否进入哪些 Space，`decideSpaceWrite` 决定写入，`decideMemoryRead` 决定单行是否可读。

```mermaid
flowchart TD
    accTitle: 读取请求的授权与下推路径
    A([读取请求]):::entry --> B{读闸通过}:::core
    B -->|拒绝| C([返回拒绝码]):::danger
    B -->|通过| D[首条语句取事实]:::core
    D --> E[[SQL 下推读规则]]:::core
    E --> F{行可读}:::core
    F -->|否| G[丢弃该行]:::warn
    F -->|是| H([返回并复核]):::ok
```

图中 `首条语句取事实` 对应 `spaceReadFacts.ts`，一次查询读出凭据、项目、候选 Space、成员关系与纪元；`SQL 下推读规则` 把可读条件放进 `WHERE`，这样 `LIMIT` 只会数到可读行，不会出现“不可读邻行占掉名额”的分页漏洞。返回的每一行还会用 Kernel 的 `decideMemoryRead` 复核一次。

```ts
// 节选：services/core/src/repositories/readRule.ts 的 readRuleConditions
// 注释为讲解补充；row 是各存储表提供的列，reader 与 scope 来自首条语句
export function readRuleConditions(row, reader, scope, filters = {}) {
    const { projectId, clusterIds } = scope;
    if (filters.source !== undefined && row.source === undefined) {
        throw new InvalidCandidateQuery('a read of a store that holds no source names one');
    }
    return [
        readsNothing(reader, scope) ? sql`false` : undefined,   // 无命名空间或无 Space 时恒假
        row.deletedAt === undefined ? undefined : isNull(row.deletedAt),
        row.deletionClaim === undefined ? undefined : isNull(row.deletionClaim),
        row.withheldAt === undefined ? undefined : isNull(row.withheldAt),
        equals(row.projectId, projectId),
        anyOf(row.clusterId, clusterIds),
        ...armsOf(row, reader, clusterIds, filters.writers),    // 自有臂或发布臂
        filters.source === undefined ? undefined : equals(row.source!, filters.source),
    ];
}
```

```mermaid
flowchart TD
  accTitle: armsOf 的可读性判定流程
  N0["armsOf"]
  N1["owned"]
  N2["published"]
  N3["MINE 与 app id 过滤器"]
  N4["SQL 收窄"]
  N5["内核复核"]
  N6["withheldAt"]
  N7["旧版本不可读"]
  N0 -->|"拆分可读性"| N1
  N0 -->|"拆分可读性"| N2
  N1 -->|"读自己的行"| N3
  N2 -->|"读发布到 Space 的行"| N3
  N3 -->|"只收窄不扩大"| N4
  N4 -->|"先收窄再复核"| N5
  N5 -->|"按墓碑处理"| N6
  N6 -->|"策略收紧后不可读"| N7
```

`armsOf` 把可读性拆成两条臂：`owned` 读自己的行，`published` 读发布到 Space 的行；`MINE` 与 app id 的过滤器只收窄，不会扩大。==可读性先在 SQL 中收窄，再由内核复核==；`withheldAt` 被当作墓碑处理，因此“掩码策略收紧后旧版本不可读”不需要额外的读路径判断。

```mermaid
classDiagram
    accTitle: 授权事实与判定类型
    class MemoryReader {
        <<type>>
        +kind
        +subject
        +namespace
        +spaceIds
        +readSpaceIds
        +readClear
    }
    class MemoryReadScope {
        <<type>>
        +projectId
        +clusterIds
    }
    class StoredMemoryReadFacts {
        <<type>>
        +projectId
        +clusterId
        +memoryId
        +ownerKind
        +ownerId
        +deleted
        +deletionClaimed
        +spacePublication
    }
    class MemoryReadDecision {
        <<type>>
        +readable
        +as
        +reason
    }
    class ReadFactColumns {
        <<type>>
        +projectId
        +clusterId
        +ownerKind
        +ownerId
        +spacePublication
        +id
        +deletedAt
        +withheldAt
    }
    MemoryReader ..> MemoryReadDecision : decideMemoryRead
    MemoryReadScope ..> MemoryReadDecision
    StoredMemoryReadFacts ..> MemoryReadDecision
    ReadFactColumns ..> MemoryReadDecision : readRuleConditions
```

类图里 `MemoryReader` 在源码中是可辨识联合：subject 与 delegated_namespace 两种形态，图里合并列出字段只是为了看清“读谁的命名空间、能读哪些 Space、能否读清文”。`MemoryReadDecision` 的可读分支只带 `as: 'own' | 'space_published'`，不可读分支带 `reason`；拒绝原因只用于测试与日志，不会返回给调用方，避免泄露“这一行存在但不属于你”。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 授权内核纯函数化，SQL 侧只做等价下推并复核 | 同一行在内核与 SQL 得到同一结论；过滤器只收窄 | 不可读行占用分页名额；SQL 与内存规则分叉导致越权 | 多租户且分页读取时适用；代价是规则双实现与对拍测试 | 只做应用层过滤，简单但全量读取候选行 | 行事实结构与拒绝原因不对外，返回行逐条复核 | 同一组行事实跑两处求值，预期决策一致；不可读行排首位时不占名额 |

#### 密封写入路由与唯一写门

Core 的密封写入路由把“读事实”和“入队”分成两条语句，中间只夹一次 Masker 调用。第一条语句读取凭据、写事实、当前纪元、所有 `K_wrap` 包裹、已有幂等任务与已知姓名；第二条语句通过 `enqueueAdmitted` 一次完成认领、接收与入队，任何拒绝都在语句内抛出，不会留下半写状态。

```mermaid
flowchart TD
    accTitle: 密封写入的两条语句与一次调用
    A([密封写入]):::entry --> B{预检通过}:::core
    B -->|否| C([无语句拒绝]):::danger
    B -->|是| D[(首条语句读事实)]:::store
    D --> E[[Masker 脱敏调用]]:::external
    E --> F[(单条入队语句)]:::store
    F -->|一致| G([202 返回任务]):::ok
    F -->|冲突| H([拒绝或重试]):::warn
```

图中 `预检通过` 覆盖凭据、幂等键、信封证明与头部格式，全部不查库；`首条语句读事实` 在同一快照里读出写权限、纪元与擦除标记；`单条入队语句` 内同时校验“当前纪元等于写入携带的纪元”和“当前擦除标记等于写入携带的标记”，::warning[任何一项不符都不能写入任务内容]。

```sql
-- 节选：services/core/src/repositories/maskedIngest.ts 的入队语句
-- 注释为讲解补充；省略凭据、接收、去重与文档写入的 CTE
-- ① 空间当前纪元必须等于本次写入及其页面携带的所有纪元
SELECT CASE
    WHEN NOT current_epoch = ALL (:epochs) THEN core.raise_gb('GB003', current_epoch::text)
    ELSE true
END AS ok
FROM space WHERE EXISTS (SELECT 1 FROM actor);

-- ② 擦除标记：持共享锁读取项目标记，并与脱敏前携带的标记比较
page_mark AS (
    SELECT :erasure_mark::int8 = h.mark AS fresh
    FROM (SELECT erasureMarkHeld(:projectId)::int8 AS mark FROM epoch_ok) AS h
    WHERE h.mark IS NOT NULL
);

-- ③ 页面任务状态由“是否被更新版本越过”和“是否已被擦除”决定
CASE WHEN o.over THEN 'succeeded'
     WHEN o.erased THEN 'refused'
     ELSE 'held' END AS state
```

`page_mark` 是整条语句的闸门：没有读到标记行时，后续写入条件不成立，语句返回 `unmarked` 而不写任何行；标记不一致时，页面任务会被记为 `refused`，其内容不保留。这样擦除提交后，携带旧标记的写入即使已经完成脱敏，也无法把结果塞进队列。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 写门把幂等、纪元、擦除标记与状态转换合并到一条 SQL | 任何拒绝都不留下任务内容或半写文档；旧标记写入不能入队 | 先建任务再校验导致脏任务；并发擦除与写入交错 | 写入需要幂等与擦除栅栏时适用；代价是单条 SQL 复杂度高 | 先插任务再校验并补偿删除，简单但会留脏任务 | 校验、插入与状态决定同一语句或同一事务 | 脱敏后、入队前提交一次擦除，预期入队被拒且任务状态为 `refused` |


**设计与实践（子系统小结）**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | Kernel 定义规则，SQL 下推并复核，写门统一校验幂等、纪元与擦除标记；共同保证读写权限一致且拒绝不留半写 |
| 设计理念 | 授权规则单副本，写路径把一致性检查压进数据库语句 |
| 可迁移实践 | 适用多租户 Postgres 应用；代价是规则双实现与对拍测试；先保留纯函数规则、SQL 下推与返回复核三件套 |
| 更简单替代 | 只做应用层过滤，简单但分页与性能差，且必须全量读取候选行 |
| 最小契约 | 行事实结构稳定、拒绝原因不对外、写门单语句或单事务完成 |
| 边界测试与预期 | 不可读行排在分页首位，预期不占名额；脱敏后擦除再入队，预期 refused 且无任务内容 |


### 子系统四：异步 Ingest 与生命周期

#### 三阶段提交与版本定序

写入成功后，文档版本要经过三个阶段：阶段一写段落与向量，阶段二写摘要，阶段三写类型与记录。每个阶段都是一个任务、一个事务；阶段之间不共享事务，而是靠版本号、源指纹与擦除标记串起来。

```mermaid
flowchart TD
    accTitle: 文档版本的三阶段提交
    A([页面入队]):::entry --> B[(任务队列)]:::store
    B --> C[[阶段一 切片与向量]]:::async
    C --> D[[阶段二 摘要]]:::async
    D --> E[[阶段三 类型与记录]]:::async
    E --> F[(文档可见版本)]:::store
    F --> G([检索与答案可用]):::ok
```

图中 `阶段一 切片与向量` 的提交是版本第一次可见，之后检索就能找到段落；`阶段二 摘要` 与 `阶段三 类型与记录` 都是后续增强，不阻塞版本可读。三个阶段各自读取当前擦除标记，并在提交时把它与版本、阶段组成三元组写回 `documents.erasure_mark`。

```ts
// 节选并简化：services/core/src/repositories/documentStages.ts 的 runStage
// 注释已翻译；阶段产出计数与结束原因的拼接已简化为占位注释
export async function runStage(db, job, now, named, work) {
    return inStageTransaction(db, async (tx, again) => {
        const stage = new StageTransaction(tx, job, now, again);
        const written = await work(stage);
        if (written !== null) {
            await succeedInTransaction(tx, job, { /* 阶段产出计数 */ }, now());
            stage.checkBeforeCommit();
            return { kind: 'committed', value: written };
        }
        const moved = await outcomeOf(tx, job, named);
        // 行被擦除标记或更新版本移动：回滚整个事务，交给调用方重读
        if (moved.outcome === 'marked' || moved.outcome === 'moved') return again(moved.outcome);
        await stage.gate([]);
        await succeedInTransaction(tx, job, STAGE_ENDS[moved.outcome], now());
        stage.checkBeforeCommit();
        return { kind: moved.outcome };
    });
}
```

`again('marked')` 会回滚事务而不是提交部分结果，避免“摘要已写入但段落属于旧版本”；`checkBeforeCommit()` 在提交前再核对阶段约束，防止在长事务末尾遗漏检查。死锁或序列化失败会整段重试，其他错误则转成 `StageStoreFailure`。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 每个阶段一个事务，阶段之间用版本、指纹与标记关联 | 阶段提交要么整段生效，要么整段回滚；后续阶段不能读取旧版本 | 半成品版本被检索；摘要与段落版本错配 | 长耗时抽取与摘要管线适用；代价是阶段状态与重试管理 | 单事务同步处理，简单但长事务成本高 | 每阶段声明输入版本与指纹，提交写当前标记 | 让阶段二读取已被替换的版本，预期提交前回滚重读 |

#### 任务状态、租约与恢复

队列状态机覆盖等待、执行、页面暂存与四种终态。关键点是“成功只能通过阶段事务的栅栏写入”，普通 `finishIngestJob` 明确拒绝写入 `succeeded`，避免任务表先成功后数据事务失败。

```mermaid
stateDiagram-v2
    accTitle: Ingest 任务生命周期
    [*] --> queued
    [*] --> held
    queued --> running: 认领
    held --> succeeded: 阶段一提交
    held --> refused: 擦除或越过
    running --> succeeded: 阶段提交
    running --> queued: 重试或释放
    running --> failed: 重试耗尽
    running --> refused: 持久拒绝
    running --> abandoned: 项目失效
    succeeded --> [*]
    refused --> [*]
    failed --> [*]
    abandoned --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `queued` | 阶段任务入队、重试、释放或退避到期 | 等待 worker 认领；`attempts` 与 `available_at` 控制次数和时间 | 认领、按项目轮转调度 |
| `held` | 页面写入被接收，等待所属版本的阶段一 | 页面任务不直接被 worker 认领；由阶段一提交或擦除/越过结束 | 等待阶段一、被标记 `refused` |
| `running` | worker 认领并写入租约 | 租约到期可由恢复扫描收回；成功必须走阶段事务栅栏 | 提交、回滚重试、释放 |
| `succeeded` | 阶段事务提交成功或页面被阶段一接收 | 终态；页面被更新版本越过也以 `older_version` 成功结束 | 只读 |
| `refused` | 持久拒绝或擦除标记已变 | 终态；不保留任务内容 | 只读，客户端按拒绝码处理 |
| `failed` | 重试次数耗尽或租约过期且次数用尽 | 终态；记录失败原因 | 只读，必要时重新发起写入 |
| `abandoned` | 认领时项目已删除或换了 incarnation | 终态；不写任何数据 | 只读 |

```ts
// 节选：services/core/src/repositories/ingestJobs.ts 的 succeedInTransaction
// 注释已翻译；成功写入与阶段数据在同一事务内
export async function succeedInTransaction(tx, lease, outcome, at) {
    const finished = tx.$with('finished').as(tx.update(ingestJobs).set({
        state: 'succeeded', outcome: declaredOutcome('succeeded', outcome),
        finishedAt: at, request: null, typeMap: null, tier3Ns: null, sealed: null,
        leaseId: null, leaseExpiresAt: null,
    }).where(and(heldBy(lease), admittedProjectLive(tx))).returning({ jobId: ingestJobs.jobId }));
    const rows = await tx.with(finished).select({ jobId: finished.jobId }).from(finished);
    // 租约已不属于自己或项目 incarnation 已变：抛错让整个阶段事务回滚
    if (rows.length !== 1) throw new IngestJobFenced();
}
```

`heldBy(lease)` 同时比较任务 id、租约 id 与 `state = 'running'`，`admittedProjectLive(tx)` 把项目行 `FOR SHARE` 锁到提交，确保删除或替换项目的提交不会被漏看。成功更新行数不是 1 就抛 `IngestJobFenced`，阶段数据随事务一起回滚。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 任务成功与数据提交同事务，租约与项目 incarnation 双栅栏 | 不允许“任务成功但数据未写”；过期租约不能提交 | 旧 worker 晚到覆盖新结果；项目删除后仍写任务 | 多 worker 异步执行时适用；代价是租约、恢复与状态表 | 单 worker 同步执行，无需租约但无法水平扩展 | 成功状态只能由数据事务写入，租约与项目行同时校验 | 模拟旧租约过期后提交，预期行数为 0 并抛 `IngestJobFenced` |

#### 擦除运行器与九步清理

```mermaid
flowchart TD
  accTitle: 人员擦除如何重入与回退
  N0["person_erasures 记录"]
  N1["handles"]
  N2["stores"]
  N3["texts"]
  N4["registry 至 forget"]
  N5["record"]
  N0 -->|"按记录启动"| N1
  N1 -->|"完成 handles"| N2
  N2 -->|"完成 stores"| N3
  N3 -->|"进入后续步骤"| N4
  N4 -->|"进入 record 步骤"| N5
  N3 -->|"复读发现姓名"| N2
```

人员擦除不是一条 `DELETE`，而是由 `person_erasures` 记录驱动、带租约的九步流程：`handles`、`stores`、`texts`、`registry`、`dictionaries`、`account`、`lexicons`、`forget`、`record`。每一步都可重入，失败后按记录中的进度继续；文本复读若再次发现该人的姓名，会把流程退回存储步骤。

```mermaid
flowchart TD
    accTitle: 身份擦除的步骤与重封
    A([确认擦除]):::entry --> B[句柄与存储清除]:::core
    B --> C[文本复读与重写]:::core
    C --> D[身份注册表清理]:::core
    D --> E[字典重封]:::store
    E --> F[账户与遗忘收尾]:::core
    F --> G([记录完成]):::ok
```

图中 `文本复读与重写` 是回退点：擦除会重新读取项目文本，如果发现之前漏掉的姓名，就把进度送回存储清除；`字典重封` 通过 Masker 把仍被其他值引用的字典重新封给新标签，避免删除后其他记录无法展示。最后的 `record` 步骤在事务里结束记录并触发维护任务。

```ts
// 节选：services/core/src/worker/erasureRunner.ts 的 run 与 failureOf
// 注释已翻译；省略各步骤内部实现与部分失败类型
if (step < stepsBefore('account')) {
    report = await eraseByIdentities(taken, lease, signal);
    step = afterIdentities(taken);
}
if (step === stepsBefore('account')) {
    closed = await eraseByAccount(taken, lease, signal);
    step = stepsBefore('lexicons');
}
if (step === stepsBefore('lexicons')) {
    if (!await recordSpacesUpkept(db, lease)) throw new ErasureUpkeepPending();
    step = stepsBefore('forget');
}
if (step === stepsBefore('forget')) {
    await masker.erasureForget({ workspace: taken.projectId }, signal);
    await recordErasureStep(db, lease, stepsBefore('forget'), stepsBefore('record'));
}
// 失败原因被收敛到封闭集合，记录可据此判断是等待还是重试
function failureOf(error) {
    if (error instanceof ErasureLeaseLost) return 'lease_lost';
    if (error instanceof ErasureUpkeepPending) return 'upkeep_pending';
    if (error instanceof ErasureHandlesMissing) return 'handles_missing';
    if (error instanceof ErasureRequestsInFlight) return 'requests_in_flight';
    if (error instanceof MaskerUnavailable) return 'masker_unavailable';
    if (error instanceof MaskerRefused) return 'masker_refused';
    if (error instanceof StoresHoldHer || error instanceof ErasureTextsMeanwhile) return 'rows_meanwhile';
    if (error instanceof PersonErasureFailure || error instanceof SessionStoreFailure
        || error instanceof AuthorizationStoreFailure) return 'statement';
    return 'unknown';
}
```

`ErasureLeaseLost` 与 `ErasureUpkeepPending` 都被保留为可重试状态，而不是笼统的 `unknown`；`rows_meanwhile` 表示存储步骤后又有写入者留下该人的行，运行器会重新进入清除。租约每过三分之一就续期，防止长步骤被另一个 worker 接管。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 擦除是可重入状态机，进度与租约持久化 | 任何一步失败都能从记录继续；漏网文本会触发回退 | 长擦除被中断后无法继续；擦除期间新写入复活数据 | 需要分步清理与审计的擦除场景适用；代价是步骤与进度表 | 单条删除语句，简单但无法处理跨表引用与重封 | 每步幂等、进度持久化、失败原因封闭集合 | 文本复读阶段插入含旧姓名写入，预期流程回到存储步骤并最终清除 |


**设计与实践（子系统小结）**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 阶段事务写数据，状态机管租约，擦除运行器管九步清理；共同保证版本可见性由阶段提交决定，任务成功不脱离数据事务 |
| 设计理念 | 长流程拆成可重入事务，用租约与标记处理并发与恢复 |
| 可迁移实践 | 适用长耗时、多阶段、需要后台擦除的管线；代价是状态表与恢复扫描；最小保留阶段事务提交可见、成功同事务与租约围栏 |
| 更简单替代 | 单事务同步处理，简单但长事务与重试成本高 |
| 最小契约 | 每阶段输入版本与指纹，提交写标记，成功状态只能由数据事务写入 |
| 边界测试与预期 | 旧租约过期后提交，预期 IngestJobFenced 并回滚；擦除中插入含旧姓名文本，预期流程回退存储步骤 |


### 子系统五：查询、答案与清文释放

#### 查询与答案生成

```mermaid
sequenceDiagram
  accTitle: 查询与答案生成如何协作
  participant N0 as "Core"
  participant N1 as "Masker"
  participant N2 as "SQL 检索"
  participant N3 as "聊天模型"
  N0 ->> N1 : 交问题给 Masker 掩码
  N0 ->> N2 : 下推读规则检索
  N2 ->> N0 : 返回检索结果
  N0 ->> N1 : 交检索结果作为来源
  N1 ->> N3 : 调模型生成
  N3 ->> N1 : 返回答案或步骤
  N1 ->> N0 : 返回答案或步骤
```

查询与写入共用读闸，但路径更长：Core 先判断读取者能读哪些 Space，再把问题交给 Masker 掩码，随后在 SQL 里下推读规则检索。若请求要求答案，Core 把检索结果作为来源交给 Masker，由 Masker 调模型生成直接答案或 Agent 步骤；Core 不直接持有聊天模型密钥。

```mermaid
flowchart TD
    accTitle: 密封查询到答案的路径
    A([密封查询]):::entry --> B{读闸通过}:::core
    B -->|否| C([拒绝且不脱敏]):::danger
    B -->|是| D[[Masker 掩码问题]]:::external
    D --> E[[SQL 下推检索]]:::core
    E --> F{要求答案}:::core
    F -->|否| G([返回掩码行]):::ok
    F -->|是| H[[直接答案或 Agent]]:::async
```

图中 `拒绝且不脱敏` 发生在任何 Masker 调用之前：没有读取权限的请求不会消耗脱敏与模型预算，也不会让 Masker 看到问题。`SQL 下推检索` 返回的行仍然带标签；`直接答案或 Agent` 的每次补全都经 Masker，Core 只记录来源与步数。

```ts
// 节选并简化：services/core/src/answer/serve.ts 的 serveAnswer
// 注释已翻译并压缩；展示直接答案失败后转 Agent 的分支
const direct = releaseUnanswered ? null : await directAnswer({
    complete: completeOn(first, null), rows: numbered, prompt,
    timeoutMs: Math.max(1, Math.floor(Math.min(ANSWER_CALL_MS, asked.timeLeft() - REPLY_MARGIN_MS))),
});
if (direct !== null) {
    const resting = new ReadLedger(numbered).restOf({ text: direct.text, rows: direct.restsOn });
    const member = {
        want: 'answer', text: direct.text, stated: true, from: 'memory',
        complete: resting.complete, partialReads: resting.partialReads,
        reasoned: false, steps: 0, restsOn: direct.restsOn, handles: [],
    };
    // 直接答案已覆盖问题：结束请求；否则保留部分答案，继续让 Agent 读取
    if (direct.unanswered.length === 0) return served(asked, { member: marked(member), counts }, /* ... */);
}
const agent = await runAgent({ /* 同一首轮上下文与工具 */ });
```

`directAnswer` 只在行能支撑答案时被保留，且必须引用它被展示过的行；`unanswered` 非空时不会丢弃直接答案，而是把已答部分交给 Agent 继续补齐。`ReadLedger` 记录每个结论依赖哪些行，后续删除或替换会使答案及其线程后续答案失效。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 检索先授权、再脱敏；答案由 Masker 调模型，Core 只保留来源账本 | 无权限请求不触发脱敏；答案结论必须能追溯到被展示的行 | 模型引用未展示的行；撤权后仍消耗模型预算 | 检索增强答案场景适用；代价是来源账本与二次读取 | 只返回检索行、不生成答案，最简单 | 授权先于脱敏，答案携带来源行并可验证 | 让 Agent 引用未在上下文出现的行，预期答案被拒绝或标为不成立 |

#### 清文释放与二次读取

```mermaid
flowchart TD
  accTitle: 打开明文值前如何收窄与复核
  N0["项目"]
  N1["密钥"]
  N2["app"]
  N3["MCP 宿主"]
  N4["Core"]
  N5["审计表"]
  N6["再次读取"]
  N7["明文值"]
  N0 -->|"只能收窄可读类别"| N1
  N1 -->|"只能收窄可读类别"| N2
  N2 -->|"只能收窄可读类别"| N3
  N3 -->|"通过后交 Core"| N4
  N4 -->|"写入 served_in_clear"| N5
  N4 -->|"再次读取请求"| N6
  N6 -->|"确认凭据与策略有效"| N4
  N4 -->|"打开明文值"| N7
```

清文不是查询的默认结果。项目、密钥、app 与 MCP 宿主各自可以限制哪些类别可读明文，且每一层只能收窄不能放宽；真正打开值之前，Core 必须先在审计表写入 `served_in_clear`，并把请求再次读取以确认凭据与策略仍然有效。

```mermaid
flowchart TD
    accTitle: 清文释放的门槛与审计
    A([清文请求]):::entry --> B{凭据仍有效}:::core
    B -->|否| C([无清文无审计]):::danger
    B -->|是| D{策略允许家族}:::core
    D -->|否| E([保持掩码并说明]):::warn
    D -->|是| F[(写审计记录)]:::store
    F --> G[[Masker 渲染明文]]:::external
    G --> H([返回密封明文]):::ok
```

图中 `凭据仍有效` 是二次读取的一部分：如果凭据或成员关系在模型运行期间被撤销，Core 不会释放任何明文，也不会写审计行；`策略允许家族` 由第一次读取与第二次读取共同求交，任何一层禁止都不放行；`写审计记录` 必须在打开值之前完成，这样渲染或投递失败也能留下记录。::success[模型运行期间撤销密钥时，既无明文返回也无审计新增]。

```ts
// 节选：services/core/src/repositories/clearMaterial.ts 的 servedInClear
// 注释已翻译；审计行先于明文打开写入
export function servedInClear(projectId, read, levels, counts, also = sql`true`) {
    const { actorKind, path } = recipientOf(read);
    return sql`INSERT INTO core.audit_logs
        (project_id, actor_kind, actor_id, action, target_collection, target_doc_path, after_state)
        SELECT p.project_id, ${actorKind}, ${read.subject}, ${SERVED_IN_CLEAR},
               ${SERVED_TARGET[read.want]}, ${path}, ${counts}
        FROM core.projects p CROSS JOIN ${levels} l
        WHERE p.project_id = ${projectId} AND ${stillOut(read)} AND ${also}
        RETURNING id`;
}
```

`stillOut(read)` 把“当前仍允许释放”的条件写进同一条语句，避免先检查后插入之间的撤权窗口；`RETURNING id` 让后续 Masker 渲染失败时能在日志里对应到同一条审计记录。审计行默认保留一年，且不包含明文值本身。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 清文先审计、再渲染；策略多层求交且二次读取 | 凭据失效时无明文也无审计；任何一层禁止都不释放 | 撤权后模型仍拿到明文；先渲染后审计导致无法追责 | 需要向用户展示原值且合规可审计时适用；代价是审计表与二次读取 | 只返回掩码结果、不做清文释放，安全面更小 | 写审计与返回可释放材料同一语句，凭据二次确认 | 模型运行期间撤销密钥，预期返回拒绝且审计表无新行 |


**设计与实践（子系统小结）**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 查询路由做授权与检索，答案服务管来源账本，清文模块管审计与渲染；共同保证无权限不脱敏、答案可追溯、清文可审计 |
| 设计理念 | 检索与生成分离，清文释放是显式且可审计的旁路 |
| 可迁移实践 | 适用 RAG 或记忆检索系统；代价是二次读取与审计表；先保留先授权后脱敏、答案带来源、清文先审计 |
| 更简单替代 | 只返回掩码结果、不做清文释放，安全面更小 |
| 最小契约 | 授权先于脱敏，答案来源可验证，清文审计先于渲染且凭据二次确认 |
| 边界测试与预期 | 模型运行期间撤权，预期无明文且无审计新增；答案引用未展示行，预期不成立 |


### 子系统六：密钥托管与部署

#### 证书锚与密钥托管

Masker 启动时不会无条件加载密钥，而是先编译发布自带的 anchor，逐把检查在役密钥是否有当前环境、当前用途且由受信根签发的证书；任何一把不通过就拒绝启动。它还检查 `min_ver` 下限，防止回滚到已淘汰的密钥。

```mermaid
flowchart TD
    accTitle: Masker 启动时的密钥认证
    A([加载密钥库]):::entry --> B{证书链可验证}:::core
    B -->|否| C([拒绝启动]):::danger
    B -->|是| D{不低于 min_ver}:::core
    D -->|否| E([回滚拒绝启动]):::danger
    D -->|是| F[加载托管密钥]:::core
    F --> G([服务就绪]):::ok
```

图中 `证书链可验证` 由 `packages/anchor` 的验证器完成，检查环境、用途、有效期、`kid` 与签名；`不低于 min_ver` 取同一用途所有已接受证书中的最高下限，任何在役密钥低于该下限都抛 `anchor_rollback`。这样轮换时即使漏退役旧密钥，服务也不会带着旧密钥启动。

```ts
// 节选：services/masker/src/custody/start.ts 的 checkCertified 与 startCustody
// 注释已翻译并压缩
export async function startCustody(options) {
    const secrets = await options.store.load();
    const anchor = compileAnchor(options.anchor);
    const check = () => {
        checkCertified(secrets, anchor, Math.floor(options.clock() / 1000));
    };
    check(); // 启动前先验一次，任何在役密钥无有效证书都会抛 MaskerKeyUncertified
    return buildCustody(secrets, {
        clock: options.clock,
        random: options.random,
        checkCertificates: check, // 运行期按计划复验，证书过期或吊销会被发现
    });
}
```

`check` 被同时用于启动与运行期复验，所以“启动时有效、运行中过期”不会悄悄继续服务。失败时抛出的 `MaskerKeyUncertified` 带有用途、`kid` 与原因，便于运维定位到具体密钥，而不是笼统报“启动失败”。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 启动前验证所有在役密钥，运行期复验并保留下限 | 无证书或低于下限的密钥永不进入服务；旧密钥不能借重启回滚 | 证书轮换漏退役；时钟或配置错误导致使用过期密钥 | 需要证书轮换与多环境信任时适用；代价是证书签发与复验运维 | 静态密钥与手工轮换，简单但回滚与泄露风险高 | 启动与运行期都验证，`min_ver` 只升不降 | 放入一把 `min_ver` 低于下限的旧密钥，预期启动抛 `anchor_rollback` |

#### 信封密钥与 K_wrap 包裹

Masker 把工作区根密钥与每个 Space 的纪元密钥用 `K_wrap` 封装后交给 Core 保存，Core 只存 60 字节的包裹字节与元数据，不读内容也不持有 `K_wrap`。轮换时按页重包，旧包裹在重包写入后才删除。

```mermaid
flowchart TD
    accTitle: 核心零明文的密钥与密文分工
    A([客户端密封]):::entry --> B[Masker 入口公钥]:::core
    B --> C[(Core 存信封与包裹)]:::store
    C --> D[Masker 解包]:::core
    D --> E[脱敏流水线]:::core
    E --> F[(返回掩码与密文)]:::store
    F --> G([Core 入队存储]):::ok
```

图中 `Core 存信封与包裹` 是 Core 唯一能接触到的密钥相关数据：信封密文与 `enclave_wraps` 的包裹字节。`Masker 解包` 用自己持有的 `K_wrap` 打开包裹得到空间纪元密钥，再用它加密字典与值；Core 拿到的始终是密文。这样即使备份了数据库，没有 `K_wrap` 也无法解开个人值。

```ts
// 节选：services/core/src/repositories/enclaveWraps.ts 的 EnclaveWrap
// 注释已翻译；Core 只存取字节，不导入密码学或 Masker 模块
export type EnclaveWrap = {
    /** 包裹所属的工作区 */
    readonly projectId: string;
    /** 用途：1 在役根密钥，2 在役纪元密钥，4 已退役 */
    readonly purpose: EnclaveWrapPurpose;
    /** 纪元密钥所属的 Space；根密钥为 null */
    readonly clusterId: string | null;
    /** 根密钥的代数或纪元密钥的纪元 */
    readonly counter: number;
    /** 封装该包裹的 K_wrap 的 kid */
    readonly keyId: string;
    /** 60 字节包裹：Core 原样保存与转交，从不解析 */
    readonly ciphertext: Uint8Array;
};
```

```mermaid
flowchart TD
  accTitle: 轮换如何保证始终有可解包裹
  N0["轮换任务"]
  N1["FOR KEY SHARE 与逐页游标"]
  N2["写入新包裹"]
  N3["删除旧包裹"]
  N4["至少一个可解包裹"]
  N0 -->|"逐页处理避免长事务"| N1
  N1 -->|"先写新包裹"| N2
  N2 -->|"再删旧包裹"| N3
  N3 -->|"始终保留可解包裹"| N4
```

`EnclaveWrap` 没有提供任何解密方法，模块注释也明确它不导入密码学、不导入 Masker 模块，边界测试会检查这一点。轮换实现用 `FOR KEY SHARE` 与逐页游标避免长事务，且“先写新包裹、再删旧包裹”保证任何时刻至少有一个可解包裹。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 密钥与数据分持：Core 存包裹，Masker 持 `K_wrap` | Core 代码不出现解密能力；轮换过程中旧包裹仍可解 | Core 备份泄露明文；轮换中断导致 Space 不可读 | 数据面需要可恢复加密且不持密钥时适用；代价是包裹表与轮换任务 | 单服务内字段加密，简单但密钥与数据同域 | 包裹定义为不透明字节，先写新包裹再删旧包裹 | 轮换中途杀掉进程，预期旧包裹仍可解且重跑幂等 |


#### 存储、模型与身份边界

```mermaid
classDiagram
  accTitle: 模型与身份入口如何被复用
  class N0["Core"]
  class N1["Masker"]
  class N2["model-client"]
  class N3["auth-server"]
  class N4["验证器"]
  class N5["会话终止器"]
  class N6["登录"]
  class N7["用户状态读取器"]
  N0 ..> N2 : 阶段与向量调用
  N1 ..> N2 : 答案补全与释放
  N3 ..> N4 : 暴露验证器
  N3 ..> N5 : 暴露会话终止
  N3 ..> N6 : 暴露登录
  N3 ..> N7 : 暴露用户状态读取
```

Postgres 是唯一持久状态，模型调用与身份验证各自只有一个入口包。`packages/model-client` 被 Core 的阶段与向量调用、Masker 的答案补全与释放共用；`packages/auth-server` 只暴露验证器、会话终止器、登录与用户状态读取器，且不接受调用方传入时钟或 HTTPS 传输。

```mermaid
flowchart TD
    accTitle: 存储、模型与身份的外部边界
    A[Core 进程]:::core --> PG[(Postgres 17)]:::store
    A --> AUTH[auth-server]:::core
    AUTH --> IDP[身份提供商]:::external
    A --> MC[model-client]:::core
    MASK[Masker]:::core --> MC
    MC --> LLM[模型提供商]:::external
    PG --> VEC[向量与全文索引]:::store
```

图中 `Core 进程` 包含 API 与 Worker：它们通过 `model-client` 调向量与抽取模型，通过 `auth-server` 只在会话交换时询问身份提供商；`Masker` 通过同一个 `model-client` 调聊天模型，但只调用其允许的两个模块。`Postgres 17` 承载 67 张表与向量、全文索引，模型与身份都不保存业务状态。

```ts
// 节选：packages/auth-server/src/index.ts
// 注释已翻译；时钟与 HTTPS 传输在构造函数内部固定，调用方无法替换
export function createTokenVerifier(
    configuration: OidcVerifierConfigurationInput | OidcVerifierConfiguration,
): TokenVerifier {
    return createOidcTokenVerifier(configuration);
}

export function createSessionTerminator(
    configuration: OidcVerifierConfigurationInput | OidcVerifierConfiguration,
): SessionTerminator {
    const config = defineOidcVerifierConfiguration(configuration);
    return createTermination({
        tokenUri: config.tokenUri,
        endSessionsUriTemplate: config.endSessionsUriTemplate,
        client: config.client,
        post: createHttpsProviderPost(),
    });
}
```

`createTokenVerifier` 与 `createSessionTerminator` 不接受时钟或传输参数，避免调用方把根信任指到别处或让过期令牌永久有效；`createOidcTokenVerifier` 只在包内测试可达，依赖规则禁止包外深导入。

**设计与实践**

| 核心设计 | 必须保持的不变量 | 防住的具体故障 | 可迁移实践（适用条件与代价） | 更简单替代 | 最小契约 | 边界测试与预期 |
| --- | --- | --- | --- | --- | --- | --- |
| 外部能力单入口封装，核心服务不各自实现模型或 OIDC 调用 | 模型与身份包只暴露受控构造函数；时钟与传输不可由调用方注入 | 各处各写一套重试与 TLS 导致信任根漂移；测试用假时钟进入生产 | 多个服务共享模型或身份调用时适用；代价是入口包与依赖门禁 | 各服务直接依赖 SDK，简单但安全参数难以统一 | 外部 SDK 收进单入口并固定时钟、传输与信任根 | 让业务包尝试深导入内部工厂，预期依赖门禁失败 |

**设计与实践（子系统小结）**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 证书锚管身份，托管管密钥，信封管包裹；共同保证无证书密钥不启动、Core 无解密能力、轮换不中断可读 |
| 设计理念 | 密钥生命周期与数据生命周期分离，启动即验证 |
| 可迁移实践 | 适用需要密钥轮换与证书信任的服务；代价是证书签发与轮换运维；先保留启动全量验证、运行期复验与包裹不透明 |
| 更简单替代 | 静态密钥与手工轮换，简单但泄露与回滚风险高 |
| 最小契约 | 在役密钥必须有有效证书，min_ver 不得回退，数据面只存包裹字节 |
| 边界测试与预期 | 放入低于 min_ver 的旧密钥，预期启动失败 anchor_rollback；轮换中断后旧包裹仍可解 |


## 核心运行链路

以下沿用全景图的组件名，按“密封写入成功”“重放与纪元过期”“查询与清文释放”“阶段租约恢复”四条链路追踪。调用与返回用箭头方向区分，`alt` 表示有证据的分支；状态提交点都落在 Core 的 Postgres 事务里。

```mermaid
sequenceDiagram
    accTitle: 密封写入的成功时序
    participant C as 客户端
    participant A as Core API
    participant D as Postgres
    participant M as Masker
    participant W as Core Worker
    C->>A: 提交密封信封
    A->>D: 首条语句读凭据与标记
    D-->>A: 事实与包裹
    A->>M: ingest.mask 脱敏
    M-->>A: 掩码文本与密文
    A->>D: 单条语句入队
    D-->>A: 任务标识
    A-->>C: 202 已入队
    W->>D: 认领阶段任务
    W->>M: 阶段二或三脱敏
    M-->>W: 掩码结果
    W->>D: 事务提交版本
```

这条链路里客户端只等待到 `202`，真正的段落、摘要与记录由 Worker 异步完成。同步等待只有 `首条语句读凭据与标记` 与 `ingest.mask 脱敏`；`单条语句入队` 是写入的提交点，任务内容、幂等键与擦除标记在这里一起落库。

```ts
// 简化示意：依据 services/core/src/http/sealedIngestRoute.ts 的两语句一调用顺序
const first = await readSealedIngestFacts(db, /* 凭据、Space、幂等键 */); // 首条语句
const masked = await masker.ingestMask({ /* 信封、证明、上下文、包裹 */ }); // 唯一一次 Masker 调用
const written = await enqueueAdmitted(db, actor, {
    request: masked.request, sealed: masked.sealed,
    erasureMark: first.erasureMark, receiptTicket: first.receiptTicket, // 携带脱敏前读到的事实
});
```

`erasureMark` 与 `receiptTicket` 都来自脱敏前的首条语句，而不是入队时重新读取；这正是擦除栅栏与版本定序能够成立的前提。

```mermaid
sequenceDiagram
    accTitle: 重放与过期纪元的失败恢复
    participant C as 客户端
    participant A as Core API
    participant D as Postgres
    participant M as Masker
    C->>A: 重发同一幂等键
    A->>D: 查已有任务
    alt 已有任务
        D-->>A: 任务与指纹
        A->>M: 仅比对指纹
        M-->>A: 指纹一致
        A-->>C: 202 返回原任务
    else 纪元已轮换
        A->>D: 入队语句校验纪元
        D-->>A: 409 stale_epoch
        A-->>C: 409 要求重封
        C->>C: 重新密封请求
        C->>A: 再次提交
    end
```

幂等重放不会再次调用脱敏模型，只让 Masker 计算并比较指纹；因此重复请求的代价与“是否已有任务”有关，而不是与文本长度有关。纪元过期则发生在入队语句内，Core 返回 `409 stale_epoch`，SDK 依据 `action: 'reseal'` 重新密封后再提交。

```ts
// 节选：services/core/src/http/ingestWrite.ts 的 enqueueAdmitted
// 注释已翻译并压缩；展示拒绝如何映射为协议码
export async function enqueueAdmitted(db, actor, input) {
    const { scope, request } = input;
    if (!CLIENT_MEMORY_ID.test(request.memoryId)) return refuse('memory_id_reserved');
    const owner = actor.kind === 'subject'
        ? { kind: 'subject' as const, id: actor.subject }
        : actor.owner;
    if (request.publishToSpace === true && spacePublicationFor(scope, owner, request.memoryId) === null) {
        return refuse('publication_unrepresentable');
    }
    const enqueued = await enqueueMaskedIngest(db, { /* ... */ });
    if (enqueued.ok) return { ok: true, named: enqueued.named };
    if (enqueued.refusal === 'stale_epoch') {
        return { ok: false, refusal: { reason: 'refused', rejection: { reason: 'stale_epoch', currentEpoch: enqueued.currentEpoch } } };
    }
    if (enqueued.refusal === 'version_open') return { ok: false, refusal: { reason: 'version_open', openVersion: enqueued.openVersion } };
    if (enqueued.refusal === 'writing_mismatch') return { ok: false, refusal: { reason: 'writing_mismatch', member: enqueued.member } };
    if (enqueued.refusal === 'idempotency_key_reused') return { ok: false, refusal: { reason: 'idempotency_key_reused', jobId: enqueued.jobId } };
    return refuse(enqueued.refusal);
}
```

`memory_id_reserved` 与 `publication_unrepresentable` 在任何语句之前返回，避免无效请求消耗回执票据；`version_open` 与 `idempotency_key_reused` 保留额外字段，供客户端决定是等待版本关闭还是取回已有任务。

```mermaid
sequenceDiagram
    accTitle: 查询、二次读取与清文释放时序
    participant C as 客户端
    participant A as Core API
    participant D as Postgres
    participant M as Masker
    participant L as 模型
    C->>A: 提交密封查询
    A->>D: 读闸事实与检索
    D-->>A: 掩码行
    A->>M: 掩码问题与答案请求
    M->>L: 补全与推理
    L-->>M: 答案文本
    M-->>A: 答案与延续
    A->>D: 二次读取并写审计
    D-->>A: 可释放材料
    A->>M: 请求渲染明文
    M-->>A: 密封明文
    A-->>C: 返回密封回复
```

查询链路有两个等待点：`读闸事实与检索` 是数据库同步等待，`补全与推理` 是 Masker 到模型的同步等待；模型返回后，如果请求要求明文，Core 还要做一次 `二次读取并写审计`，确认凭据与策略未变才请求渲染。最终回复仍由 Core 加密给客户端，Masker 只返回密封的渲染块。

```mermaid
sequenceDiagram
    accTitle: 阶段租约失效后的恢复
    participant W as Worker
    participant D as Postgres
    participant R as 恢复扫描
    W->>D: 认领并写租约
    D-->>W: 任务与租约
    W->>W: 执行阶段工作
    Note over W: 进程退出或超时
    R->>D: 扫描过期租约
    alt 还有重试次数
        D-->>R: 放回队列
    else 次数耗尽
        D-->>R: 标记失败
    end
```

租约恢复由独立的恢复扫描完成，不依赖原 Worker 自觉上报；有剩余次数就放回 `queued`，否则标记 `failed`。旧 Worker 即使之后恢复执行，也会在提交时因租约 id 不匹配被 `IngestJobFenced` 拒绝。

```ts
// 节选：services/core/src/repositories/ingestJobs.ts 的 finishIngestJob
// 注释已翻译；非成功终态只能在租约仍持有时写入
export async function finishIngestJob(db, lease, finish, at) {
    if (finish.state === 'succeeded') throw new SuccessOutsideTheFence();
    const outcome = declaredOutcome(finish.state, finish.outcome);
    const finished = db.$with('finished').as(db.update(ingestJobs).set({
        state: finish.state, outcome, finishedAt: at,
        request: null, typeMap: null, tier3Ns: null, sealed: null,
        leaseId: null, leaseExpiresAt: null,
    }).where(heldBy(lease)).returning({ jobId: ingestJobs.jobId }));
    const rows = await db.with(finished).select({ jobId: finished.jobId }).from(finished);
    return rows.length === 1;
}
```

`SuccessOutsideTheFence` 把“成功必须走阶段事务”写成运行时异常，即使调用方类型上允许传 `succeeded` 也无法绕过；`request`、`sealed` 等字段在终态被清空，避免任务表长期保留可能含敏感文本的载荷。

## 关键机制与设计取舍

### 机制：密封信封与核心零明文

读图目标：看清一个 `gbenv/1` 信封在进入 Masker 之前要过哪些头部检查，以及这些检查如何把“Core 可读头、不可读体”变成协议事实。

```mermaid
flowchart TD
    accTitle: 信封头字段如何约束一次密封调用
    A([gbenv/1 信封]):::entry --> B{头部格式规范}:::core
    B -->|否| C([格式错误]):::danger
    B -->|是| D{入口 kid 在役}:::core
    D -->|否| E([密钥未知]):::danger
    D -->|是| F{客户端证明匹配}:::core
    F -->|否| G([证明无效]):::danger
    F -->|是| H([进入打开与有效期校验]):::ok
```

图中 `头部格式规范` 检查的是规范 JSON、字段文法与算法常量，Core 和 Masker 共用同一个读取器，所以 Core 能在不打开信封的情况下核对请求头与信封头是否一致；`入口 kid 在役` 与 `客户端证明匹配` 则只由 Masker 判定，因为只有它持有入口私钥与客户端公钥上下文。::principle[先验格式与密钥，再打开密文]。

```ts
// 节选：packages/seal/src/gbenv.ts 的 EnvelopeHeader
// 注释已翻译；字段顺序与源码一致
export type EnvelopeHeader = {
    readonly typ: 'gb-sealed+jwe';
    readonly cty: 'application/json';
    readonly alg: 'ECDH-ES';
    readonly enc: 'A256GCM';
    readonly v: 1;
    readonly epk: EcPublicJwk;       // 客户端临时公钥
    readonly kid: string;            // Masker 入口密钥标识
    readonly ws: string;             // 工作区，即项目 id
    readonly sp: readonly string[];  // 目标 Space，最多 50 个
    readonly sid: string;            // 凭据摘要，绑定会话或密钥
    readonly op: EnvelopeOperation;  // ingest、search、chat、history 或工具名
    readonly ph: EnvelopePhase;      // 当前只有 create
    readonly consent?: EnvelopeConsent; // masked 或 clear
    readonly rpk?: EcPublicJwk;      // 客户端回复公钥
    readonly idk?: string;           // 幂等键
    readonly mid: string;            // 本次密封的 UUIDv4
    readonly iat: number;
    readonly exp: number;
};
```

```mermaid
classDiagram
  accTitle: gbenv/1 的绑定与约束
  class N0["gbenv/1"]
  class N1["JWE"]
  class N2["ECDH-ES"]
  class N3["A256GCM"]
  class N4["保护头"]
  class N5["Core"]
  class N6["sid"]
  class N7["ws与sp"]
  N0 ..> N1 : 是紧凑JWE
  N1 ..> N2 : 使用
  N1 ..> N3 : 使用
  N4 ..> N3 : 作为AEAD关联数据
  N5 ..> N4 : 可读不可篡改
  N6 ..> N0 : 绑定具体凭据
  N7 ..> N0 : 写死作用域防重放
```

契约上，`gbenv/1` 是紧凑 JWE，使用 `ECDH-ES` 与 `A256GCM`，加密密钥段为空，保护头同时作为 AEAD 关联数据，因此 Core 可以读取头部却无法篡改；`ENVELOPE_MAX_TTL_SECONDS` 为 60 秒，`ENVELOPE_MAX_SPACES` 为 50，保护段长度上限为 21,848 字符。`sid` 把信封绑定到具体凭据，`ws` 与 `sp` 把作用域写死，避免信封被拿到另一个项目或 Space 重放。

```ts
// 节选：services/masker/src/envelope/admission.ts 的 admitSealed 第 5、6 步
// 注释已翻译；操作、阶段与作用域必须与 Core 带来的上下文逐项一致
if (header.op !== operation || input.context.operation !== header.op || input.context.phase !== header.ph) {
    refused('operation_mismatch');
}
// 一次密封写入只允许一个 Space，防止把同一信封重放到另一组空间
if (header.sp.length !== 1) refused('scope_malformed');
if (header.ws !== input.context.workspace
    || !sameSet(header.sp, input.context.spaces)
    || header.sid !== input.context.sid) {
    refused('scope_mismatch');
}
```

这段检查把信封头与 Core 首条语句读出的凭据、工作区和 Space 集合绑定在一起，Masker 不自行相信信封自报的身份。

| 约束 | 源码选择 | 设计推断 |
| --- | --- | --- |
| Core 不能持有明文与密钥 | 信封只对 Masker 入口密钥可解；Core 只校验头与证明 | 把“谁能解密”编码进密码学而不是代码约定 |
| 头部可被 Core 读取 | 头部作为 AAD 明文传输，字段规范且严格 | 让 Core 能在不打开正文时完成作用域与重放检查 |
| 客户端证明不可伪造 | 客户端证明绑定信封、`htu`、方法、目标与密钥 | 防止中间人替换请求目标或重放证明 |

**取舍说明**：信封机制增加了客户端密封、证明、证书轮换与头部解析的实现量，换来 Core 侧无法读取正文的硬边界；如果系统没有“数据面可能被攻破”的威胁模型，单服务加密字段会更简单，但也就失去了这条可验证边界。

### 机制：擦除标记与写入栅栏

读图目标：理解写入事务与擦除事务如何在同一个项目标记上竞争，以及为什么“脱敏完成得晚”不会让旧数据重新出现。

```mermaid
sequenceDiagram
    accTitle: 擦除与写入并发时标记如何裁决
    participant W as 写入事务
    participant DB as Postgres
    participant E as 擦除事务
    W->>DB: 首条语句读旧标记
    W->>W: 脱敏耗时
    E->>DB: 取项目锁并递增标记
    DB-->>E: 提交新标记
    W->>DB: 入队时持锁比较标记
    DB-->>W: 旧标记不一致 拒绝
```

图中 `写入事务` 在脱敏前读取标记，提交时仍要求项目当前标记等于它携带的标记；`擦除事务` 先递增标记并持排他锁，因此会等待正在提交的写入，也会让之后携带旧标记的写入失败。::warning[漏掉标记核对会让擦除后的旧写入复活数据]，两者还共享一条 advisory lock 线：worker 的写入取共享锁，擦除取排他锁，按申请顺序排队，避免长事务互相饿死。

```ts
// 节选：services/core/src/repositories/sealedIngestFacts.ts 的 erasureLine 与 erasureMarkHeld
// 注释已翻译；写入方持 SHARE，擦除方持 NO KEY UPDATE
export const erasureLine = (projectId, place) =>
    sql`pg_catalog.${sql.raw(place === 'whole'
        ? 'pg_advisory_xact_lock'
        : 'pg_advisory_xact_lock_shared')}(pg_catalog.hashtextextended(
        pg_catalog.json_build_array('erasure', ${projectId}::pg_catalog.text)::pg_catalog.text, 0)) IS NOT NULL`;

export const erasureMarkHeld = (projectId, during = 'wait', hold = 'shared') =>
    sql<string | null>`(SELECT m.mark FROM core.erasure_marks AS m
        WHERE m.project_id = ${projectId}::pg_catalog.text
        ${during === 'line'
            ? sql` AND ${erasureLine(projectId, hold === 'alone' ? 'whole' : 'shared')}`
            : sql``}
        FOR ${sql.raw(hold === 'alone' ? 'NO KEY UPDATE' : 'SHARE')}
        ${sql.raw(during === 'refuse' ? ' NOWAIT' : '')})`;
```

```mermaid
flowchart TD
  accTitle: 擦除标记与写入锁冲突
  N0["erasure_mark"]
  N1["documents_marks_chk"]
  N2["后续阶段"]
  N3["重新读取并写入当前标记"]
  N4["FOR SHARE 写入侧"]
  N5["NO KEY UPDATE 擦除"]
  N6["拒绝等待模式"]
  N7["55P03"]
  N2 -->|"尝试沿用旧标记"| N0
  N0 -->|"校验版本与阶段"| N1
  N1 -->|"须重读并写当前标记"| N3
  N4 -->|"被擦除写入阻塞"| N5
  N4 -->|"拒绝等待时"| N6
  N6 -->|"NOWAIT 返回 55P03"| N7
```

`documents.erasure_mark` 保存的是 `[version, stage, mark]` 三元组，`documents_marks_chk` 要求它与行的版本、阶段匹配，因此后续阶段不能简单“沿用”旧标记，必须重新读取并写入当前标记。写入侧使用 `FOR SHARE` 可以与多个读取者共享，但会被擦除的 `NO KEY UPDATE` 阻塞；`during = 'refuse'` 时使用 `NOWAIT` 直接返回 55P03，避免关键路径等待。

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 标记未变 | 写入提交时 `page_mark.fresh = true` | 正常写入或推进版本，记录新的三元组 | 提交 |
| 标记已变 | 擦除在脱敏后提交 | 页面任务 `refused`，阶段事务回滚重读 | 拒绝写入，丢弃旧密文 |
| 无标记行 | 项目缺少 `erasure_marks` 行 | 语句不满足写入条件，返回 `unmarked` | 不写入，按内部错误处理 |
| 擦除进行中 | 擦除持 `NO KEY UPDATE` | 写入等待；`NOWAIT` 路径立即失败 | 等待或重试 |

**取舍说明**：项目级标记会让整个项目的在途写入在擦除时重查，代价是一次回滚与重读；好处是无需为每个身份维护栅栏表，也不会漏掉某条写入路径。低频擦除适合粗粒度；高频局部删除可按 Space 或身份分区，但必须保留提交核对。

### 机制：读规则单副本与 SQL 下推

读图目标：看清同一条授权规则为什么要在 Kernel 与 SQL 各求值一次，以及两者如何被约束为同一结论。

```mermaid
flowchart TD
    accTitle: 同一读规则的两处求值
    A([行与读取者事实]):::entry --> B[[Kernel 纯函数判定]]:::core
    B --> C[单元测试对拍]:::warn
    D([同一批事实作为列]):::entry --> E[[SQL 条件下推]]:::core
    E --> F[(数据库过滤与分页)]:::store
    F --> G([返回行逐条复核]):::ok
    C --> G
```

图中左侧 `Kernel 纯函数判定` 是规则的定义，右侧 `SQL 条件下推` 是它在数据库里的等价展开；`单元测试对拍` 用同一批行事实比较两边结论，`返回行逐条复核` 则在每次读取时用 Kernel 再判一次。只有 SQL 下推而没有复核，规则分叉时可能越权；只有复核而没有下推，分页会被不可读行占位。

```ts
// 节选：packages/kernel-authorization/src/memoryRead.ts 的 decideMemoryRead
// 无额外注释；返回值只暴露可读性与可读方式，拒绝原因不返回给调用方
export function decideMemoryRead(row, reader, scope): MemoryReadDecision {
    const namespace = readerNamespace(reader);
    if (namespace.id.length === 0) return { readable: false, reason: 'no_reader_namespace' };
    if (row.deleted || row.deletionClaimed) return { readable: false, reason: 'memory_deleted' };
    if (row.projectId !== scope.projectId || !scope.clusterIds.includes(row.clusterId)) {
        return { readable: false, reason: 'outside_the_read_scope' };
    }
    const own = ownedBy(row, namespace);
    if (own && readsOwnIn(reader, row.clusterId)) return { readable: true, as: 'own' };
    if (row.spacePublication === null || row.spacePublication === undefined) {
        return { readable: false, reason: own ? 'private_outside_the_write_spaces' : 'private_to_another_namespace' };
    }
    if (!readsPublishedIn(reader, row.clusterId)) {
        return { readable: false, reason: 'published_outside_the_read_spaces' };
    }
    if (!publishesTheRowInItsSpace(row)) {
        return { readable: false, reason: 'publication_does_not_cover_the_row' };
    }
    return { readable: true, as: 'space_published' };
}
```

```mermaid
flowchart TD
  accTitle: 如何校验发布归属并限制 reason 暴露
  N0["publishesTheRow"]
  N1["spacePublication"]
  N2["四个归属字段"]
  N3["当前行"]
  N4["发布通过"]
  N5["reason"]
  N6["测试与日志"]
  N7["调用方"]
  N7 -->|"调用"| N0
  N0 -->|"严格解析"| N1
  N1 -->|"校验归属"| N2
  N2 -->|"必须指向"| N3
  N3 -->|"允许发布"| N4
  N5 -->|"仅用于"| N6
  N5 -->|"不用于说明归属"| N7
```

`publishesTheRowInItsSpace` 会严格解析 `spacePublication`，要求其中的 `projectId`、`clusterId`、`ownerId` 与 `memoryId` 都指向当前行；这防止把别人的发布元数据复制到自己的行上来“借道”发布。`reason` 仅用于测试与日志，因为告诉调用方“存在但属于别人”本身就是信息泄露。

| 失败原因 | 触发事实 | 对外表现 |
| --- | --- | --- |
| `no_reader_namespace` | 读取者没有可用命名空间 | 读取为空，不泄露原因 |
| `memory_deleted` | 行有删除墓碑或删除声明 | 行不可见 |
| `outside_the_read_scope` | 项目或 Space 不在读取范围 | 行不可见 |
| `private_to_another_namespace` | 非自有私有行 | 行不可见 |
| `published_outside_the_read_spaces` | 发布到不可读的 Space | 行不可见 |
| `publication_does_not_cover_the_row` | 发布元数据未覆盖当前行 | 行不可见 |

**取舍说明**：规则写两遍有分叉风险，项目用“测试对拍 + 返回复核 + 依赖规则禁止在包外定义授权谓词”三道约束来压制；如果团队更偏好单一实现，可以只保留 Kernel 判定并在应用层过滤，但那样会牺牲数据库侧分页与索引效率，且必须把全部候选行读入内存，在大数据量下代价更高。

### 机制：回执票据与三阶段版本提交

读图目标：理解为什么版本顺序不能由任务开始或结束时间决定，而必须由“脱敏之前取到的回执票据”决定。

```mermaid
flowchart TD
    accTitle: 回执票据如何决定版本顺序
    A([写入请求]):::entry --> B[(取下一张回执票据)]:::store
    B --> C[Masker 脱敏]:::external
    C --> D{票据低于已收版本}:::core
    D -->|是| E([记为零版本并成功]):::warn
    D -->|否| F[(阶段一取每页最新)]:::core
    F --> G([提交新版本]):::ok
```

图中 `取下一张回执票据` 发生在任何脱敏之前，序列 `core.receipt_tickets` 只增不减；因此==版本顺序由取票时刻决定，而不是任务完成时刻==。`票据低于已收版本` 时，写入不会被丢掉，而是记录为被越过，版本号置 0 并以 `older_version` 成功结束，客户端不会陷入无限重试。::principle[先定序，后做耗时工作，提交时再比较]。

```ts
// 节选：services/core/src/repositories/maskedIngest.ts 的 OVERTAKEN_OUTCOME 与 arrival CTE
// 注释已翻译
export const OVERTAKEN_OUTCOME = Object.freeze({ written: 0, unchanged: 'older_version' } as const);

// arrival：票据小于文档已收版本的首张票据即视为被越过
arrival AS (
    SELECT r.ord, ${ticket} < coalesce(s.received_ticket, 0) AS overtaken
    FROM received r LEFT JOIN doc_seen s ON s.source_doc = r.source_doc
)
```

阶段一读取每个页面的最新写入时，会比较版本号，再比较票据，而不是按任务完成顺序挑选；这保证“慢任务晚提交”不会把旧内容覆盖到新版本上。阶段二、阶段三则通过源指纹与版本号读取阶段一的输出，避免读到另一个版本。

| 情况 | 票据与版本关系 | 结果 |
| --- | --- | --- |
| 正常新版本 | 票据高于已收版本 | 版本号递增，进入阶段一 |
| 旧版本晚到 | 票据低于已收版本 | 版本号 0，任务成功，`unchanged: older_version` |
| 同一幂等键重放 | 已有任务记录 | 不新建版本，比对指纹后返回原任务 |
| 同一文档并发写页 | 按版本与票据取最新 | 旧页不覆盖新页 |

**取舍说明**：回执票据把顺序与脱敏、调度延迟解耦，代价是序列成为写入路径的全局点，且被拒绝的请求也可能消耗票据；票据不连续、不向客户端展示，只用于内部排序。单 worker 低并发可用版本号替代，但要保留先定序、后耗时、提交比较的契约。

## 实践建议与设计启示

### 接入与最小运行

```mermaid
flowchart TD
  accTitle: 最小接入串起什么并如何拉起组件
  N0["最小接入"]
  N1["仓库脚本"]
  N2["设置文件"]
  N3["Postgres 扩展"]
  N4["Masker"]
  N5["两个 Python 运行时"]
  N6["./tools/up"]
  N7["Core 与 Worker"]
  N0 -->|"串起"| N1
  N0 -->|"串起"| N2
  N0 -->|"串起"| N3
  N0 -->|"串起"| N4
  N0 -->|"串起"| N5
  N0 -->|"开发调试可用"| N6
  N6 -->|"拉起"| N7
  N6 -->|"拉起"| N4
```

最小接入要串起仓库脚本、设置文件、Postgres 扩展、Masker 与两个 Python 运行时。本地 macOS 安装走 `docs/guide/install-mac.md`，服务器安装走 `deploy/README.md`；开发调试可用 `./tools/up <folder>` 在前台拉起 Core、Worker 与 Masker。

```mermaid
flowchart TD
    accTitle: 最小接入涉及的文件与组件
    A[构建脚本]:::core --> B[Core 服务入口]:::core
    B --> C[Postgres 与扩展]:::store
    B --> D[Masker 进程]:::core
    D --> E[NER 与评审运行时]:::async
    A --> F[.env 设置文件]:::store
    F --> B
    F --> D
    G[apps/cli 的 gb]:::entry --> B
```

图中 `构建脚本` 提供 `npm ci`、`./tools/check-types`、`./tools/emit-ddl`、`./tools/codemap` 与 `./tools/ci`；`Core 服务入口` 是 `services/core/src/process/apiMain.ts` 与 `workerMain.ts`；`Masker 进程` 从 `services/masker/src/server/main.ts` 启动，并依赖两个 Python 运行时。`Postgres 与扩展` 必须预装 `pgvector` 与 `pg_textsearch`，且 CI 以超级用户 TCP 连接并验证数据库为空。

```bash
# 本地开发的最小命令序列，摘自 AGENTS.md 与 docs/guide/start-here.md
npm ci                          # 安装锁定依赖，Node 24 自带 npm
./tools/check-types             # 类型检查
./tools/emit-ddl                # 修改 schema 后重新生成 DDL 与授权
./tools/codemap-generate        # 修改源码后重新生成代码索引
./tools/up .data/dev            # 前台拉起 Core、Worker 与 Masker

# 使用 CLI 写入与检索
gb --admin projects create first
gb --admin spaces create notes --project <projectId>
gb init --project <projectId> --space <spaceId>
gb memories ingest --content 'Zorabel Nuvvik signed the lease' --wait
gb search 'lease' --space <spaceId>
```

`--wait` 会跟随任务到结束，便于观察三阶段提交；`gb init` 写入的 `genesysbrain.json` 让后续命令不必重复传项目与 Space。若要跑完整门禁，`./tools/ci` 还需要 `psql 17`、Python 与 `uv`，以及带完整历史和标签的 clone，否则部分检查会跳过。

### 部署边界

生产部署以 `deploy/kubernetes` 为基座：`core-api` 与 `core-worker` 使用同一镜像，`schema-step` 在每个 Core Pod 启动前执行 schema 迁移；`masker` 独立 Deployment，前面有 `front` 反向代理；数据库与连接池分别部署，网络策略限制命名空间间的访问。

```mermaid
flowchart TD
    accTitle: Kubernetes 部署边界
    subgraph Edge[入口层]
        FRONT[front 反向代理]:::entry
    end
    subgraph Core[Core 进程]
        API[core-api]:::core
        WK[core-worker]:::async
        SCHEMA[数据库初始化]:::warn
    end
    subgraph Masker[Masker 进程]
        MASK[masker 服务]:::core
        NER[ner 与 judge]:::async
    end
    subgraph Data[数据层]
        POOL[pooler]:::core
        DB[(Postgres 17)]:::store
    end
    FRONT --> API
    FRONT --> MASK
    API --> MASK
    WK --> MASK
    API --> POOL
    WK --> POOL
    POOL --> DB
    SCHEMA --> DB
    MASK --> NER
```

图中 `front` 同时转发 Core 公共面与 Masker Edge，但两者使用不同主机名与证书；`core-api` 与 `core-worker` 通过内部 mTLS 调 `masker`，并通过 `pooler` 访问 `Postgres 17`；`数据库初始化` 对应 schema-step initContainer，只负责迁移，不处理业务请求。`masker` 不连数据库，只调用 `ner` 与 `judge` 运行时以及模型提供商。

```yaml
# 节选：deploy/example/kustomization.yaml，注释为讲解补充
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../genesysbrain/deploy/kubernetes   # 引用仓库基座
configMapGenerator:
  - { name: core, namespace: genesysbrain, envs: [core.env] }
  - { name: masker, namespace: genesysbrain, envs: [masker.env] }
  - { name: front, namespace: genesysbrain, envs: [front.env] }
secretGenerator:
  - name: core
    namespace: genesysbrain
    files:
      - database-url=secrets/database-url
      - installer-url=secrets/installer-url
      - owner-key=secrets/owner-key
      - ticket-key=secrets/ticket-key
      - masker-certificates=secrets/masker/masker-certificates.json
  - name: masker
    namespace: genesysbrain
    files:
      - secrets=secrets/masker/test-secrets.json
      - anchor=secrets/masker/test-anchor.json
      - model-key=secrets/model-key
```

```mermaid
flowchart TD
  accTitle: 配置与密钥如何按部署边界分离
  N0["设置文件"]
  N1["ConfigMap"]
  N2["密钥"]
  N3["Secret 文件"]
  N4["Core 侧"]
  N5["Masker 侧"]
  N6["test-secrets"]
  N7["正式轮换材料"]
  N0 -->|"core.env 等进入"| N1
  N2 -->|"写入"| N3
  N3 -->|"owner-key 等仅在"| N4
  N3 -->|"anchor 等仅在"| N5
  N5 -->|"仅存于"| N6
  N6 -->|"上线前替换为"| N7
```

设置文件与密钥分离：`core.env`、`masker.env`、`front.env` 进 ConfigMap，密钥进 Secret 文件；`owner-key`、`ticket-key` 与 `masker-certificates` 都只在 Core 侧，`anchor` 与 `test-secrets` 只在 Masker 侧。上线前应把示例里的测试密钥替换为正式轮换材料，并确认 `min_ver` 与证书链一致。

### 选型决策图

```mermaid
flowchart TD
    accTitle: 部署形态与接入方式的选择
    B{机构部署}:::core -->|否| C([Mac 本地安装]):::ok
    B -->|是| D{客户端类型}:::core
    D -->|密封| E([Core 公共面]):::ok
    D -->|明文| F([Masker Edge]):::ok
    E --> G{需要 MCP}:::core
    F --> G
    G -->|本地| H([CLI 本地 MCP]):::ok
    G -->|托管| I([Edge 托管 MCP]):::ok
```

选型时先看是否必须多用户、持久化与集群部署；个人评估用 Mac 本地安装，组织使用选 Kubernetes 基座。客户端若使用 SDK、CLI 或自建 Agent，优先走密封的 Core 公共面；只有不能密封的普通 HTTP 客户端或 MCP 宿主才走 Edge。需要 MCP 时，本地宿主用 CLI 内置的本地 MCP，远程宿主用 Masker Edge 的托管 MCP。

### 排障决策图

```mermaid
flowchart TD
    accTitle: 常见拒绝码的排查顺序
    A([请求被拒绝]):::entry --> B{状态码类别}:::core
    B -->|401| C[检查会话或密钥]:::warn
    B -->|409| D{是否 stale_epoch}:::core
    D -->|是| E[SDK 重封后重试]:::ok
    D -->|否| F[检查版本或空间状态]:::warn
    B -->|422| G[检查幂等键复用]:::warn
    B -->|503| H[检查 Masker 与时限]:::warn
```

排障时先按状态码分层：`401` 检查会话是否过期、密钥是否撤销或凭据是否未绑定客户端公钥；`409` 先区分 `stale_epoch` 与 `version_open`、`space_rekeying`，前者由 SDK 自动重封，后者需要等待版本关闭或空间轮换结束；`422` 多为 `idempotency_key_reused`，说明同一幂等键被用于不同请求体；`503` 检查 Masker 是否 `masker_unavailable`、NER 是否超时或请求是否已过 `deadline_exceeded`。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| Core 不能持有明文与密钥 | 加密/脱敏能力与数据存储分离，跨边界只传密文与掩码结果 | 小团队可先拆成同机两进程，但密钥仍应独立存放；无合规要求时可退化为字段级加密 | 检查数据面代码不含解密函数与密钥文件；用数据面备份尝试解密，预期失败 |
| 多租户按项目与 Space 隔离 | 授权规则单副本，数据库侧下推等价条件，返回时复核 | 单租户可去掉 Space 维度，但保留“规则只定义一次”与分页不下推的风险说明 | 用同一批行事实跑 Kernel 与 SQL 两处求值，预期结论一致；构造不可读行在分页首位，预期不会占名额 |
| 擦除必须阻断在途写入 | 写入脱敏前读标记、提交时核对；擦除先递增标记并持排他锁 | 低频擦除可用项目级粗标记；高频局部删除可按 Space 或身份分区，但要保留提交核对 | 在脱敏后提交擦除，再让旧写入入队，预期 `refused` 且任务内容为空 |
| 版本顺序不受调度延迟影响 | 写入先取单调票据，阶段一按版本与票据取最新，慢任务不覆盖新版本 | 单 worker 且低并发可用数据库版本号代替票据，但要保留“先定序、后耗时、提交比较” | 让旧版本任务晚于新版本提交，预期旧任务以 `older_version` 成功且可见版本不变 |
| 异步阶段需要可恢复 | 每阶段一个事务，成功与数据提交同事务，租约与项目 incarnation 双栅栏 | 简单任务可合并阶段，但要保留失败重试幂等与“成功不可绕过数据事务” | 模拟租约过期后旧 worker 提交，预期抛 `IngestJobFenced` 并回滚 |
| 清文需要可追责 | 释放前写审计，策略多层求交，凭据二次读取 | 内部低敏场景可取消明文释放，只保留掩码；若要保留，审计与二次读取不应省略 | 模型运行期间撤销密钥，预期无明文返回且审计表无新行 |

### 已知限制与边界

| 限制 | 具体表现 | 工程含义 |
| --- | --- | --- |
| 六类类别无读取器 | `personal_date`、`case_number`、`invoice_number`、`customer_number`、`cheque_number`、`other_reference` 在本版本没有规则或模型读取，只有被其他读取命中时才掩码 | 不能把“配置了类别”当作“一定脱敏”，上线前需用自有语料做掩码基准 |
| 秘密与未识别姓名会留在明文 | 密码、API Key、Token 不属于脱敏类别；模型或规则未读到的姓名会以原文进入索引与模型请求 | 敏感凭据不应写入记忆；高敏场景需要额外检测或在客户端预处理 |
| 清文答案的跟踪有边界 | 答案模型从后来被移除的行复制到文本中的词句不会被追溯；答案只在能追溯到被展示行时成立 | 清文展示应按来源与策略控制，不能把模型文本当作可撤回的数据副本 |
| 删除与擦除存在保留期 | 安装的可选备份保留默认 30 天，恢复可能带回已删数据；部分身份注册表与创建回执会保留更久 | 合规场景需同时设计备份保留与恢复后的再次擦除流程 |
| 擦除按姓名形态与键定位 | 名称的变体、无大小写文字中的词形、超长姓名或特殊分隔可能漏掉；未被键记录的名称在特定策略下无法被后续擦除找到 | 不要把“擦除完成”理解为“任何拼写都不再出现”，应结合策略与测试用例评估 |
| 本地安装证书有效期 | Mac 本地安装默认 90 天后停止，除非续期证书 | 评估环境需设置续期提醒，不能把本地安装当作长期生产环境 |
| 许可限制 | `brain_core License 1.0` 为 source-available，商业与组织使用需付费许可或单独协议 | 引入代码前先确认许可范围，不能按开源许可证直接分发或商用 |

## 参考来源

### 相关高星 GitHub 仓库

- [pgvector/pgvector](https://github.com/pgvector/pgvector)：Postgres 向量相似度检索扩展，帮助理解本项目为何把段落与记录向量直接存进 Postgres，以及向量索引与扩展权限的边界。
- [modelcontextprotocol/modelcontextprotocol](https://github.com/modelcontextprotocol/modelcontextprotocol)：Model Context Protocol 规范与文档仓库，帮助对照本项目本地 MCP 与托管 MCP 的工具语义、版本协商与宿主边界。
- [drizzle-team/drizzle-orm](https://github.com/drizzle-team/drizzle-orm)：TypeScript ORM 与 schema 定义工具，帮助理解本项目为何用 Drizzle 声明表、再生成 `ddl.sql` 与授权脚本。
- [sverweij/dependency-cruiser](https://github.com/sverweij/dependency-cruiser)：依赖规则校验工具，帮助理解 `.dependency-cruiser.cjs` 如何把“Core 不触达 Masker”“授权规则只在 Kernel”变成 CI 门禁。

### 相关深度文章与官方资料

- [RFC 7662: OAuth 2.0 Token Introspection](https://www.rfc-editor.org/rfc/rfc7662)：令牌自省规范，对应本项目在 `POST /v1/sessions` 交换时向身份提供商确认令牌状态的设计。
- [RFC 9728: OAuth 2.0 Protected Resource Metadata](https://www.rfc-editor.org/rfc/rfc9728)：受保护资源元数据规范，帮助理解托管 MCP 的授权发现与资源元数据端点。
- [MCP Versioning and Compatibility 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)：说明无状态请求携带版本与旧版 `initialize` 握手的兼容矩阵，对应本项目双时代 MCP 服务器的版本选择逻辑。
- [PostgreSQL 17: Explicit Locking](https://www.postgresql.org/docs/17/explicit-locking.html)：行级锁与 advisory lock 语义，帮助理解擦除标记的 `FOR SHARE`、`NO KEY UPDATE` 与项目级咨询锁为何能构成写入栅栏。
- [PostgreSQL 17: Row Security Policies](https://www.postgresql.org/docs/17/ddl-rowsecurity.html)：行级安全策略文档，可用于对照本项目把读规则下推到 SQL 条件、再在应用层复核的取舍。
