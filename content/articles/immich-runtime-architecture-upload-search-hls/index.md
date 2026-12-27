---
slug: immich-runtime-architecture-upload-search-hls
title: Immich 源码导读：上传、作业与向量检索的运行时边界
summary: 从资产上传到智能搜索与 HLS 流媒体，逐层拆解 Immich 的 worker 角色、作业编排、状态归属与跨进程协议，并给出可迁移的工程实践。
topics:
- open-source
tags:
- architecture
- runtime
- orchestration
- streaming
- javascript
language: zh
status: published
access: free
published_at: 2026-12-27T08:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/immich-app/immich
  references:
  - https://deepwiki.com/immich-app/immich
  generated_at: 2026-12-27T08:51:02.520Z
---

## 核心结论

- **Immich 是“一套代码、按角色启动”的运行时**。`server/src/main.ts` 的 supervisor 会 fork API 子进程，并用 `worker_threads` 启动 microservices 角色。
- `IMMICH_WORKERS_INCLUDE` 与 `IMMICH_WORKERS_EXCLUDE` 决定启动哪些角色。==默认部署里 API 与微服务角色同容器，拆分是角色开关而不是另一套代码。==
- **状态归属很清楚**：PostgreSQL 保存资产、EXIF、权限、向量与会话；Redis 保存 BullMQ 队列和 Socket.IO 适配器消息；文件系统保存媒体字节与 HLS 分段；ML 服务只保留可重建的模型缓存。==业务事实源在 PostgreSQL，但队列状态只在 Redis，丢失后需要重跑。==
- **上传接口先提交“已接收”状态，再异步派生**。`AssetMediaService.uploadAsset` 在返回 `201` 前写入资产行并投递元数据任务；缩略图、OCR、人脸、向量都在后续作业中生成。==返回 201 只表示接收成功，不表示处理完成。==
- **作业串联靠事件和 `onDone`，不是 BullMQ Flow**。`JobService.onJobRun` 发出 `JobStart`、`JobSuccess`、`JobError`、`JobComplete`，并在成功或跳过时调用 `onDone` 投递后续作业。默认 BullMQ 配置为 `attempts: 1`，失败不会自动重试。
- **智能搜索把向量计算与权限过滤分开**：文本或参考资产先生成 embedding，再由 SQL repository 在事务里设置 `vchordrq.probes` 并按距离排序。V3 游标只保存距离，目的是让查询继续走向量索引；代价是相等距离的记录在分页边界可能被跳过。
- **HLS 是跨 worker 的协作协议**：Socket.IO **server-side event** 负责请求与结果，数据库主键负责选出唯一会话持有者，文件重命名事件负责通知分段可读，超时与后台清理负责回收。

## 背景

Immich 是自托管的照片与视频管理平台，客户端覆盖 Flutter 移动端、SvelteKit Web 与批量上传 CLI。它要同时处理几类互相冲突的约束：请求延迟、海量媒体、多用户权限、CPU/GPU 密集任务，以及单机自托管到多容器部署的跨度。

本文以仓库 `4.0.0-rc.0`、提交 `9fb8ce7` 为源码快照。仓库内架构文档把服务端描述为“传统客户端—服务端 + 独立数据库”，并说明服务层“宽松遵循六边形架构”；阅读源码时需要把文档里的目标架构与当前实现分开看。

| 约束 | 架构响应 | 直接代价 |
| --- | --- | --- |
| 上传要快，媒体处理慢 | HTTP 只完成资产行与任务入队，后续交给 BullMQ Worker | 产生“已接收但未处理”的中间状态，需要补偿与对账 |
| 媒体文件太大，不适合放数据库 | 文件系统存原图、缩略图、HLS 分段；PostgreSQL 存路径与元数据 | 数据库与文件系统之间没有跨资源事务，只能靠补偿 |
| 多用户、共享链接、锁定资产 | 服务层统一做 access 校验，SQL 层再做搜索范围过滤 | 权限规则分散在服务与查询两处，需要测试兜底 |
| 机器学习依赖 Python 生态与硬件 | 独立 FastAPI 服务，TS 侧通过 HTTP 调用并做健康检查 | 多一个进程边界与网络失败面 |
| 单机部署与水平扩展都要支持 | 同一代码库按 worker 角色启动，Compose 可选拆分容器 | 运行边界是逻辑的，不是编译期强制的 |

一个贯穿全文的典型用例是：用户在手机上上传一张带 GPS 的照片。系统要在秒级返回上传成功；随后时间线能看到缩略图；用户输入“海边日落”能检索到这张照片；同一资产被请求播放时能边转码边输出 HLS。下面沿着这个用例拆解各个边界。

## 系统全景

这条用例的约束是：上传请求不能等待 EXIF 解析、缩略图和向量计算；媒体字节必须只存一份；同一个资产不能被两个 worker 同时转码；任何搜索结果都不能越过用户、partner、相册或共享链接的权限范围。

```mermaid
flowchart TD
    accTitle: 系统分层与进程边界
    subgraph ClientBoundary[客户端边界]
        C[客户端]:::entry
    end
    subgraph ApiRole[API 角色]
        A[API Worker]:::core
        S[领域服务]:::core
    end
    subgraph WorkerRole[Worker 角色]
        W[微服务 Worker]:::async
    end
    subgraph Infra[数据与外部]
        P[(PostgreSQL)]:::store
        R[(Redis 队列)]:::store
        F[(媒体存储)]:::store
        M[ML 服务]:::external
    end
    C -->|REST| A
    A --> S
    S --> P
    S --> R
    S --> F
    S --> M
    R --> W
    W --> P
    W --> F
    W --> M
    A <-.->|服务端事件| W
```

图中的实线表示同步依赖，虚线表示 API Worker 与微服务 Worker 之间经 Redis 适配器转发的 Socket.IO 服务端事件。API 角色负责鉴权、DTO 校验和请求编排；微服务角色消费队列、执行媒体与 ML 任务；两者共享 PostgreSQL、文件系统和 ML 服务。

==进程边界不等于数据边界==。API 与 Worker 都能访问数据库和文件系统，因此真正的并发控制落在数据库约束、作业处理器和文件协议上；如果只靠“哪段代码在哪个进程”来保证正确性，拆分容器后就会失效。

| 子系统 | 组件与入口 | 主要功能与调用方 | 输入与输出 | 状态归属 | 失败与边界 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 接入与业务 | 客户端与生成 SDK（`uploadAsset`、`searchSmart`） | Web、移动端、CLI 调 REST；上传与搜索由生成客户端封装 | 请求 DTO、multipart 文件 → JSON 与状态码 | 客户端本地缓存不参与服务端事实 | `200` 重复需识别；网络重试不得当失败 | `packages/sdk/src/fetch-client.ts`、`web/`、`mobile/`、`packages/cli/` |
| 接入与业务 | API Worker 与 Controller（`POST /api/assets`、`POST /search/smart`） | 鉴权、校验、路由、文件上传拦截、DTO 映射 | HTTP 请求 → 服务调用 → 响应 DTO | 请求上下文；不拥有业务持久状态 | `401/400` 不进入服务；服务异常向上抛 | `server/src/workers/api.ts`、`server/src/controllers/asset-media.controller.ts` |
| 接入与业务 | 领域服务（`uploadAsset`、`searchSmart`、`getSegment`） | 组合权限、配额、业务规则、事件与后续任务 | 用户身份、DTO、资产 ID → DTO 或副作用 | 通过 Repository 修改持久状态 | 权限/配额失败在写库前；补偿在服务内 | `server/src/services/`、`server/src/services/base.service.ts` |
| 接入与业务 | Repository 与存储（`searchSmartV3`、`createSession`） | Kysely 查询、文件读写、向量检索、队列访问 | 查询参数、文件路径、任务 → 行、文件、队列消息 | PostgreSQL 与文件系统 | 唯一约束冲突；文件不受事务保护 | `server/src/repositories/`、`server/src/schema/tables/` |
| 异步与实时 | 队列与 Worker（`@OnJob`、`JobItem`） | 消费 BullMQ 作业，执行元数据、缩略图、OCR、人脸等 | `JobItem` → `JobStatus` 与后续任务 | Redis 存队列；PostgreSQL 存结果 | `attempts: 1`；失败保留记录；未知作业跳过 | `server/src/repositories/job.repository.ts`、`server/src/services/job.service.ts` |
| 异步与实时 | 事件与 WebSocket（`serverSend`、`clientSend`） | 进程内事件、客户端房间推送、worker 间服务端事件 | 事件名与载荷 → 处理器或客户端消息 | Socket.IO 房间在内存；跨节点经 Redis | 处理器串行；客户端通知不补发；缺失 adapter 会超时 | `server/src/repositories/event.repository.ts`、`server/src/repositories/websocket.repository.ts` |
| 智能与媒体 | ML 服务（`POST /predict`） | CLIP 文本/图像编码、人脸检测与识别、OCR | `entries` 与图像或文本 → 任务结果 | 模型缓存在内存与 `/cache` | 依赖缺失 `400`；全部 URL 失败抛错 | `machine-learning/immich_ml/main.py`、`machine-learning/immich_ml/models/cache.py` |
| 智能与媒体 | HLS 会话与转码（`m3u8`、segment、DELETE） | API 生成播放列表，Worker 管理 FFmpeg 与分段 | 播放列表请求、分段请求 → 文件响应 | PostgreSQL 会话表、文件系统分段、进程内存 | 会话/分段 `5s/15s` 超时；worker 下线请求失败 | `server/src/services/hls.service.ts`、`server/src/services/transcoding.service.ts` |

```mermaid
classDiagram
  accTitle: 职责边界与依赖关系
  class N0["HTTP 层"]
  class N1["服务层"]
  class N2["Repository"]
  class N3["Kysely"]
  class N4["BullMQ"]
  class N5["文件 API"]
  class N6["ML 服务"]
  N0 ..> N1 : 协议与认证后调用
  N1 ..> N2 : 决定写入与投递
  N2 ..> N3 : 屏蔽访问
  N2 ..> N4 : 屏蔽投递
  N2 ..> N5 : 屏蔽文件访问
  N1 ..> N6 : 独立服务边界
```

职责划分的核心不是“按技术分文件夹”，而是按失败语义和扩展方式分边界。HTTP 层只关心协议与认证；服务层决定谁可以做什么、先写什么再投递什么；Repository 屏蔽 Kysely、BullMQ、HTTP 与文件 API；ML 独立成服务，便于换硬件和单独部署。

| 如果合并边界 | 短期收益 | 直接代价 | 源码依据 |
| --- | --- | --- | --- |
| API 与媒体 Worker 合并 | 少一个进程，部署更简单 | FFmpeg、缩略图与模型任务会争抢事件循环和 CPU，上传延迟抖动 | `main.ts` 的角色启动；`watchWorkers` 监控 worker 在线 |
| ML 并入 Node 服务 | 少一次 HTTP 调用 | 失去 Python/ONNX 生态与独立硬件部署能力 | 架构文档明确把 ML 外部化；`machine-learning/` 独立容器 |
| 服务直接操作 Kysely 与 BullMQ | 少一层抽象 | 业务规则与查询、队列、HTTP 细节耦合，测试难替换 | `services/` 与 `repositories/` 的依赖方向 |
| 服务自行拼搜索 SQL | 查询更“贴脸” | 权限范围、锁定资产、共享链接约束容易漏 | `SearchService` 解析范围，`searchRepository` 落实过滤 |

## 核心组件逐一拆解

下面按三个子系统展开。每个核心组件先给出边界与触发条件，再用图定位关键分支，随后给出源码证据。源码片段均为节选，解释性注释为讲解补充。

### 接入与业务子系统

#### 客户端与生成 SDK

客户端组件把用户操作变成 REST 请求，并把服务端状态映射为本地 UI。Web 使用 SvelteKit，移动端使用 Flutter，CLI 面向批量上传；`packages/sdk` 是 TypeScript 生成客户端，移动端使用 OpenAPI 生成的 Dart 客户端。共享的是 DTO 与状态码契约。

```mermaid
sequenceDiagram
    accTitle: 客户端契约如何从控制器生成
    participant Ctl as 控制器
    participant O as OpenAPI
    participant S as 生成 SDK
    participant C as 客户端
    Note over Ctl,S: 构建期生成
    Ctl-->>O: 注册 DTO 与路由
    O-->>S: 生成 fetch 客户端
    Note over C,S: 运行期调用
    C->>S: 调用 uploadAsset
    S->>Ctl: POST /api/assets
    Ctl-->>S: 200 或 201
    S-->>C: 返回响应 DTO
```

SDK 的 `baseUrl` 默认是 `/api`，上传函数把 DTO 与文件组成 multipart 请求，并把响应状态保留为联合类型。`200` 表示重复资产，`201` 表示新建成功；调用方必须区分这两种结果，否则会把重复上传当作失败重试。

**源码**：`packages/sdk/src/fetch-client.ts` 中的 `uploadAsset`。注释为讲解补充。

```ts
// 节选。生成文件，不要手改；请求体由 oazapfts.multipart 组装。
export function uploadAsset({ key, slug, xImmichChecksum, assetMediaCreateDto }: {
    key?: string;
    slug?: string;
    xImmichChecksum?: string;
    assetMediaCreateDto: AssetMediaCreateDto;
}, opts?: Oazapfts.RequestOpts) {
    return oazapfts.ok(oazapfts.fetchJson<{
        status: 200;
        data: AssetMediaResponseDto;
    } | {
        status: 201;
        data: AssetMediaResponseDto;
    }>(`/assets${QS.query(QS.explode({ key, slug }))}`, oazapfts.multipart({
        ...opts,
        method: "POST",
        body: assetMediaCreateDto,
        headers: oazapfts.mergeHeaders(opts?.headers, {
            // 让服务端可以在上传前做 checksum 级去重提示
            "x-immich-checksum": xImmichChecksum
        })
    })));
}
```

##### 设计与实践

- **核心设计**：用 OpenAPI 把控制器 DTO、路径和状态码收束成单一契约，再生成各语言客户端。契约变化会同时影响 Web、移动端和 CLI。
- **不变量与故障边界**：客户端不推断业务状态；`200 duplicate` 与 `201 created` 必须显式处理。否则网络重试会把已有资产当失败，触发重复上传。
- **可迁移实践**：多端项目先生成 SDK 再写业务；代价是构建链多一步，单端项目可用手写封装替代；最小契约是稳定 DTO 与状态码，边界测试是重复上传返回同 ID 的 `200`。

#### API Worker 与 Controller

API Worker 是 HTTP 入口。`server/src/workers/api.ts` 创建 Nest 应用并注册 `ApiModule`；`server/src/app.common.ts` 安装 `api` 前缀、JSON 解析与 WebSocket 适配器。Controller 只做路由、参数绑定和状态码选择。

```mermaid
flowchart TD
    accTitle: API 请求进入服务前的检查链
    A([HTTP 请求]):::entry --> B{认证通过}:::core
    B -->|否| X[401 未授权]:::danger
    B -->|是| C{DTO 校验}:::core
    C -->|否| Y[400 参数错误]:::danger
    C -->|是| D[Controller 映射]:::core
    D --> E[Service 调用]:::core
    E --> F([响应 DTO]):::ok
```

`ApiModule` 通过 `APP_GUARD` 注册 `AuthGuard`，通过 `APP_PIPE` 注册全局校验管道；上传路由额外使用 `AssetUploadInterceptor` 和 `FileUploadInterceptor` 收集 multipart 文件。

认证或校验失败不会进入服务层；一旦进入 `AssetMediaService.uploadAsset`，失败就由服务自己的 `try/catch` 负责清理。

**源码**：`server/src/controllers/asset-media.controller.ts` 中的 `uploadAsset`。注释为讲解补充。

```ts
// 节选。路由为 POST /api/assets，默认成功状态码为 201。
@Post()
@Authenticated({ permission: Permission.AssetUpload, sharedLink: true })
@UseInterceptors(AssetUploadInterceptor, FileUploadInterceptor)
@ApiConsumes('multipart/form-data')
async uploadAsset(
  @Auth() auth: AuthDto,
  @UploadedFiles(new FileNotEmptyPipe(['assetData'])) files: UploadFiles,
  @Body() dto: AssetMediaCreateDto,
  @Res({ passthrough: true }) res: Response,
): Promise<AssetMediaResponseDto> {
  const { file, sidecarFile } = getFiles(files);
  const responseDto = await this.service.uploadAsset(auth, dto, file, sidecarFile);

  // 重复资产用 200 与 CREATED 区分，避免客户端把幂等结果当失败
  if (responseDto.status === AssetMediaStatus.DUPLICATE) {
    res.status(HttpStatus.OK);
  }

  return responseDto;
}
```

##### 设计与实践

- **核心设计**：Controller 是有意保持很薄的协议适配层；认证、校验、文件拦截在进入业务前完成，业务服务只接收已经解析好的 DTO 与文件。
- **不变量与故障边界**：`POST /assets` 新建返回 `201`，重复返回 `200`；Controller 不直接写数据库，也不吞掉服务异常。校验失败不会产生资产行。
- **可迁移实践**：把协议校验与业务规则分开；代价是多一层 DTO 与拦截器，简单脚本可用单函数替代；最小契约是“未认证不进入业务、失败不产生半成品”，边界测试是缺少文件字段返回 `400` 且数据库无新行。

#### 领域服务

领域服务承载用例编排：鉴权、配额、资产创建、任务投递、事件发射、DTO 映射。`BaseService` 通过构造函数一次性注入所有 Repository，子类通过 `protected` 字段共享这些适配器；这带来便利，但不是严格的端口—适配器隔离。

```mermaid
flowchart TD
    accTitle: 领域服务如何共享仓储并各自编排
    subgraph ServiceLayer[领域服务]
        A[AssetMediaService]:::core
        B[MetadataService]:::core
        C[SearchService]:::core
        D[HlsService]:::core
    end
    R[Repository 适配层]:::core
    X[(Postgres 文件 ML)]:::external
    A --> R
    B --> R
    C --> R
    D --> R
    R --> X
```

图中的四个服务只是代表：资产上传、元数据提取、智能搜索与 HLS 都由服务层决定调用顺序和失败边界。它们不直接持有 SQL 或队列连接，而是调用 Repository；但 `BaseService` 暴露的是具体 Repository 类，不是按用例裁剪的端口接口。

以 `uploadAsset(auth, dto, file, sidecarFile)` 为例，输入是用户身份、DTO、主文件与可选 sidecar，输出 `{id,status}`；`searchSmart(auth, dto)` 输入查询或参考资产与过滤条件，输出结果页与游标。失败由服务抛出，HTTP 层只负责映射状态码。

**源码**：`server/src/services/base.service.ts` 中的 `BaseService`。节选，构造函数与字段已省略；注释为讲解补充。

```ts
// 源码通过构造函数一次性注入所有 Repository，子类共享同一组适配器。
// configRepos 为私有 getter，accessRepository 等字段由构造函数注入，此处省略。
export class BaseService {
  get worker() {
    return this.configRepository.getWorker();
  }

  getConfig(options: { withCache: boolean }) {
    return getConfig(this.configRepos, options);
  }

  requireAccess(request: AccessRequest) {
    return requireAccess(this.accessRepository, request);
  }
}
```

##### 设计与实践

- **核心设计**：用例顺序、权限判断和副作用编排集中在服务层；Repository 只负责技术访问。这样同一个 `AssetMediaService` 可以在 API 角色被 Controller 调用，也可以被集成测试直接构造。
- **不变量与故障边界**：先做权限与配额检查，再写状态、再投递任务、最后发射事件；服务不假设事件处理器一定成功。`BaseService` 的宽依赖让单元测试需要构造大量 mock，这是便利的代价。
- **可迁移实践**：把跨用例共享的鉴权与配置封装成基类；代价是依赖面变大，简单项目可显式传参替代；最小契约是“业务方法不直接拼 SQL/队列”，边界测试是无权限用户调用上传时在写库前被拒绝。

#### Repository 与持久化

Repository 层隔离 Kysely、文件系统、BullMQ、HTTP 与 WebSocket。数据库 schema 用外键和唯一索引表达并发不变量；文件系统保存媒体字节，数据库保存路径与元数据，两者不参与同一个事务。下图只画核心实体，字段按理解问题所需保留。

```mermaid
erDiagram
    accTitle: 资产与派生状态的关系
    USER ||--o{ ASSET : owns
    ASSET ||--o| ASSET_EXIF : has
    ASSET ||--o{ ASSET_FILE : stores
    ASSET ||--o| ASSET_JOB_STATUS : tracks
    ASSET ||--o| SMART_SEARCH : embeds
    ASSET ||--o{ VIDEO_STREAM_SESSION : streams
    ASSET {
        uuid id PK
        uuid ownerId FK
        bytea checksum
    }
    ASSET_EXIF {
        uuid assetId PK
        double latitude
        double longitude
    }
    ASSET_FILE {
        uuid assetId FK
        string path
        string type
    }
    ASSET_JOB_STATUS {
        uuid assetId PK
        timestamp metadataExtractedAt
    }
    SMART_SEARCH {
        uuid assetId PK
        halfvec embedding
    }
    VIDEO_STREAM_SESSION {
        uuid id PK
        uuid assetId FK
        timestamp expiresAt
    }
```

`asset` 与 `asset_exif`、`asset_job_status`、`smart_search` 都按 `assetId` 一对一挂接；`asset_file` 与 `video_stream_session` 是一对多。

`smart_search` 的向量列是 512 维，迁移实际建成 `halfvec(512)` 并设置 `STORAGE EXTERNAL`；是否可用取决于模型与配置。会话表用 `expiresAt` 支持过期清理。

```mermaid
flowchart TD
  accTitle: 索引 DDL 如何按扩展生成
  N0["Index 元数据"]
  N1["synchronize: false"]
  N2["vectorIndexQuery"]
  N3["VectorChord 分支"]
  N4["halfvec_cosine_ops"]
  N5["Vector 分支"]
  N6["hnsw"]
  N7["vchordrq.probes"]
  N0 -->|"仅是 schema 元数据"| N1
  N1 -->|"迁移不自动建索引"| N2
  N2 -->|"已安装 VectorChord"| N3
  N3 -->|"vchordrq 搭配 halfvec"| N4
  N2 -->|"已安装 Vector"| N5
  N5 -->|"退回 hnsw"| N6
  N3 -->|"vchordrq.probes 生效"| N7
```

表上的 `@Index` 只是 schema 元数据，`synchronize: false` 表示迁移不自动建索引。真正的索引 DDL 由 `vectorIndexQuery` 按已安装扩展生成：VectorChord 分支用 `vchordrq` 与 `halfvec_cosine_ops`，`Vector` 分支退回 `hnsw`；因此 `vchordrq.probes` 只在前者有意义。

**源码**：`server/src/schema/tables/smart-search.table.ts` 与 `server/src/schema/tables/asset.table.ts`。注释为讲解补充。

```ts
// 节选。向量列独立成表，避免主资产表被大列拖宽。
@Table({ name: 'smart_search' })
@Index({
  name: 'clip_index',
  using: 'hnsw',
  expression: `embedding vector_cosine_ops`,
  with: `ef_construction = 300, m = 16`,
  synchronize: false,
})
export class SmartSearchTable {
  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', primary: true })
  assetId!: string;

  @Column({ type: 'vector', length: 512, storage: 'external', synchronize: false })
  embedding!: string;
}
```

```ts
// 节选。用户库内 checksum 唯一；入库时由数据库兜底并发重复上传。
@Index({
  name: ASSET_CHECKSUM_CONSTRAINT,
  columns: ['ownerId', 'checksum'],
  unique: true,
  where: '"libraryId" IS NULL',
})
export class AssetTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;
  // 其余字段省略
}
```

##### 设计与实践

- **核心设计**：数据库用唯一索引和外键承担并发正确性；Repository 把这些约束翻译成稳定的调用接口。媒体字节留在文件系统，数据库只保存路径和可查询元数据。`SearchRepository` 同时承担权限范围拼装与向量排序，`VideoStreamRepository` 承担会话租约查询。
- **不变量与故障边界**：用户上传库（`libraryId` 为空）内 `(ownerId, checksum)` 唯一，外部库按 `(ownerId, libraryId, checksum)` 唯一；删除资产由外键级联清理派生行；文件不受外键保护，因此必须靠补偿或对账处理残留。
- **可迁移实践**：把“并发唯一性”下沉到数据库约束；代价是迁移与索引维护，低并发单写入场景可省略；最小契约是唯一索引与幂等 upsert，边界测试是两个并发上传同 checksum 只产生一行。

### 接入与业务子系统：设计与实践

| 组件 | 分工 | 共同保证 | 设计取舍 |
| --- | --- | --- | --- |
| 客户端与生成 SDK | 把 UI 操作转成 REST 与 Socket.IO 调用，映射响应 DTO | 多端使用同一份契约与状态码 | 生成代码构建链更长，但避免手写漂移 |
| API Worker 与 Controller | 认证、校验、路由、multipart 解析 | 非法请求不进入业务，协议与业务分离 | Controller 很薄，业务规则集中在服务层 |
| 领域服务 | 权限、配额、用例编排、事件与后续任务 | 业务规则不散落到 Controller | 共享基类，效率优先于严格端口隔离 |
| Repository | Kysely、文件、队列、HTTP 适配 | 技术细节不进入服务层 | 具体类注入，测试需较多 mock |

**可迁移实践**：把用例权限放在服务层、把并发不变量放在数据库；适用多入口写入，代价是约束与业务双写，简单单写入可用应用锁替代；最小契约是“服务先鉴权、数据库先约束”，边界测试是无权限请求与并发重复写入都不会产生脏状态。

### 异步与实时子系统

#### 队列与 Worker

队列子系统把“请求处理”和“媒体处理”解耦。`JobRepository` 负责发现 `@OnJob` 处理器、启动 BullMQ Worker、批量入队；`JobService` 负责执行前后的事件顺序与后续任务编排。队列状态在 Redis，结果状态在 PostgreSQL。

```mermaid
flowchart TD
    accTitle: 后台作业如何执行并产生后续任务
    A([服务调用 queue]):::entry --> B[(Redis 队列)]:::store
    B --> C[微服务 Worker 拉取]:::async
    C --> D[[JobService 执行]]:::core
    D --> E{handler 返回}:::core
    E -->|成功或跳过| F[onDone 编排后续]:::core
    E -->|异常| X[发 JobError 并重抛]:::danger
    F --> G([发 JobComplete]):::ok
    X --> G
```

`QueueService.onBootstrap` 只在 microservices 角色调用 `startWorkers`，API 角色只调用 `watchWorkers` 监控在线；`JobService.onJobRun` 在 `try` 中发出 `JobStart`、调用 `jobRepository.run`、发出 `JobSuccess`，仅在返回 `Success` 或 `Skipped` 时调用 `onDone`。

异常时发出 `JobError` 后重新抛出，让 BullMQ 把任务标记为失败；无论成功失败，`finally` 都会发出 `JobComplete`。

**源码**：`server/src/services/job.service.ts` 中的 `onJobRun` 与 `onDone` 的缩略图分支。注释为讲解补充。

```ts
// 节选。事件成对发射，错误继续向 BullMQ 传播。
@OnEvent({ name: 'JobRun' })
async onJobRun(...[queueName, job]: ArgsOf<'JobRun'>) {
  try {
    await this.eventRepository.emit('JobStart', queueName, job);
    const response = await this.jobRepository.run(job);
    await this.eventRepository.emit('JobSuccess', { job, response });
    if (response && typeof response === 'string' && [JobStatus.Success, JobStatus.Skipped].includes(response)) {
      await this.onDone(job);
    }
  } catch (error: Error | any) {
    await this.eventRepository.emit('JobError', { job, error });
    throw error;
  } finally {
    await this.eventRepository.emit('JobComplete', queueName, job);
  }
}
```

```ts
// 节选。缩略图完成才通知客户端，并派生智能搜索、人脸、OCR 与视频转码。
case JobName.AssetGenerateThumbnails: {
  if (!item.data.notify && item.data.source !== 'upload') {
    break;
  }
  const [asset] = await this.assetRepository.getByIdsWithAllRelationsButStacks([item.data.id]);
  if (!asset) {
    this.logger.warn(`Could not find asset ${item.data.id} after generating thumbnails`);
    break;
  }
  const jobs: JobItem[] = [
    { name: JobName.SmartSearch, data: item.data },
    { name: JobName.AssetDetectFaces, data: item.data },
    { name: JobName.Ocr, data: item.data },
  ];
  if (asset.type === AssetType.Video) {
    jobs.push({ name: JobName.AssetEncodeVideo, data: item.data });
  }
  await this.jobRepository.queueAll(jobs);
  // 只有时间线与归档可见资产才推送上传完成事件
  // WebSocket 推送代码此处省略
  break;
}
```

##### 设计与实践

- **核心设计**：单队列多处理器注册表，启动时强校验“每个 `JobName` 恰好一个处理器”。执行器只负责生命周期事件，具体业务在服务方法中；后续任务由 `onDone` 或事件监听器投递。
- **不变量与故障边界**：`JobComplete` 必发；失败任务会重抛给 BullMQ。默认 `attempts: 1`，失败不会自动重试，且 `removeOnFail: false` 保留失败记录供排查。
- **可迁移实践**：用启动期注册表校验缺失与重复处理器；代价是所有作业必须显式声明，小项目可用 switch 分发替代；最小契约是“一个作业一个处理器、失败可观测”，边界测试是重复注册或漏注册让进程拒绝启动。

#### 事件与 WebSocket

事件子系统有两条不同通道：`EventRepository` 是进程内事件总线，`@OnEvent` 处理器按优先级串行执行；`WebsocketRepository` 是客户端连接和跨 worker 服务端事件的出口。客户端消息走房间，服务端事件走 `serverSideEmit`，两者不能混用。

```mermaid
sequenceDiagram
    accTitle: 服务端事件与客户端通知走不同通道
    participant API as API Worker
    participant R as Redis
    participant W as 微服务 Worker
    participant C as 客户端
    API->>R: 发布会话请求
    R->>W: 广播给其他服务端
    W->>R: 发布会话结果
    R->>API: 广播回 API
    Note over API,C: 缩略图完成后另行推送
    API-)C: 发送上传完成事件
```

`WebsocketRepository.afterInit` 只监听 `serverEvents` 白名单，收到后调用 `eventRepository.onEvent({ server: true })`；`serverSend` 使用 `serverSideEmit`，只发给集群里的其他服务端，不发给当前节点。

API 与微服务角色各自启动 Socket.IO 服务并加载 Redis adapter，所以这两个事件能跨进程转发。

**源码**：`server/src/repositories/websocket.repository.ts` 中的 `afterInit`、`clientSend` 与 `serverSend`。注释为讲解补充。

```ts
// 节选。服务端事件白名单，防止任意字符串进入事件总线。
afterInit(server: Server) {
  this.logger.log('Initialized websocket server');
  for (const event of serverEvents) {
    server.on(event, (...args: ArgsOf<any>) => {
      this.logger.debug(`Server event: ${event} (receive)`);
      handlePromiseError(
        this.eventRepository.onEvent({ name: event, args, server: true }),
        this.logger,
      );
    });
  }
}

clientSend<T extends keyof ClientEventMap>(event: T, room: string | string[], ...data: ClientEventMap[T]) {
  // 只推给已连接并加入房间的客户端；离线期间不会补发
  this.server?.to(room).emit(event, ...data);
}

serverSend<T extends ServerEvents>(event: T, ...args: ArgsOf<T>): void {
  // 经 Redis adapter 发给其他 Socket.IO 服务端，不回到当前节点
  this.server?.serverSideEmit(event, ...args);
}
```

##### 设计与实践

- **核心设计**：进程内事件用于服务协作，Socket.IO 用于实时传输；两者共享类型化的 `EventMap`/`ServerEvents`，但传输语义不同。`server: true` 的处理器只处理跨节点事件。
- **不变量与故障边界**：客户端通知是尽力而为，断线不补发；服务端事件依赖 Redis adapter，缺失时会超时或丢失。`EventRepository.emit` 串行等待处理器，一个处理器抛错会中断后续处理器。
- **可迁移实践**：把实时通知与业务事件分开建模；代价是需要两套类型与连接管理，简单单进程应用可用一个事件总线替代；最小契约是“服务端事件只走白名单、客户端事件只发房间”，边界测试是断开 Redis 后上传完成不阻塞数据库提交。

### 异步与实时子系统：设计与实践

| 组件 | 分工 | 共同保证 | 设计取舍 |
| --- | --- | --- | --- |
| 队列与 Worker | 消费任务、执行媒体处理、派生后续任务 | 请求与重任务解耦，失败可见 | 作业链在应用层，不在队列引擎层 |
| 事件与 WebSocket | 进程内通知、跨 worker 请求结果、客户端推送 | 实时反馈与跨进程协作 | 依赖 Redis adapter，消息不保证重放 |

**可迁移实践**：把长任务交给队列、把跨进程请求结果交给带超时的请求表；适用多 worker 与实时界面，代价是消息基础设施与超时清理，单体同步调用可替代；最小契约是“请求有唯一 ID、结果有超时、状态可查”，边界测试是断开 Redis 后 HLS 会话请求在 5 秒内失败而不是永久挂起。

### 智能与媒体子系统

#### 机器学习服务

ML 服务把图像与文本推理放到独立 Python 进程。TS 侧 `MachineLearningRepository` 构造 multipart 请求并做多 URL 健康检查；Python 侧 FastAPI 解析 `entries`，按模型依赖调度推理并复用模型缓存。

```mermaid
flowchart TD
    accTitle: 一次模型预测请求的处理路径
    A([预测请求]):::entry --> B{输入与条目合法}:::core
    B -->|否| X[422 或 400]:::danger
    B -->|是| C[读取模型缓存]:::store
    C --> D{模型依赖满足}:::core
    D -->|否| Y[400 依赖缺失]:::danger
    D -->|是| E[[线程池执行推理]]:::async
    E --> F([返回任务结果]):::ok
```

`entries` 由 Pydantic 校验，必须至少有一个模型任务；请求可带 `image` 或 `text`，两者同时存在时 `image` 优先，都缺失才返回 400。模型缓存键由模型类、清理后的模型名和计算图选项组成；依赖图由每个模型的 `depends` 声明，`run_inference` 为每个模型身份创建一个任务，等待其依赖的输出后再执行。阻塞推理通过线程池移出事件循环。

**源码**：`machine-learning/immich_ml/main.py` 中的 `run_inference`。注释为讲解补充。

```python
# 节选。每个模型身份一个任务，依赖先完成，最终只返回没有被其他模型消费的输出。
async def run_inference(payload: Image | str, entries: list[InferenceEntry[Any]]) -> InferenceResponse:
    read: set[ModelIdentity] = set()

    async def _run_inference[O: Options](entry: InferenceEntry[O]) -> Any:
        model = model_cache.get(entry, ttl=settings.model_ttl)
        read.update(model.depends)
        if missing := [dep for dep in model.depends if dep not in runs]:
            # 依赖不在本次请求的 entries 中，直接拒绝，避免死等
            raise HTTPException(400, f"{entry.model.__name__} depends on output of {missing[0]}")
        inputs = [payload, *[await runs[dep] for dep in model.depends]]
        model = await load(model)
        return await attempt(model, partial(model.predict, *inputs, options=entry.options), MODEL_FILE_ERRORS)

    runs = {entry.model.identity: asyncio.create_task(_run_inference(entry)) for entry in entries}
    outputs = await asyncio.gather(*runs.values(), return_exceptions=True)
    for output in outputs:
        if isinstance(output, BaseException):
            raise output
    response: InferenceResponse = {
        entry.model.identity[1].value: output
        for entry, output in zip(entries, outputs)
        if entry.model.identity not in read
    }
    if isinstance(payload, Image):
        response["imageHeight"], response["imageWidth"] = payload.height, payload.width
    return response
```

**源码**：`server/src/repositories/machine-learning.repository.ts` 中的 `predict`。注释为讲解补充。

```ts
// 节选。健康服务优先，失败标记不健康并尝试下一 URL。
private async predict<T>(payload: ModelPayload, config: MachineLearningRequest): Promise<T> {
  const formData = await this.getFormData(payload, config);
  for (const url of [
    ...this.config.urls.filter((url) => this.isHealthy(url)),
    ...this.config.urls.filter((url) => !this.isHealthy(url)),
  ]) {
    try {
      const response = await fetch(new URL('predict', url), { method: 'POST', body: formData });
      if (response.ok) {
        this.setHealthy(url, true);
        return response.json();
      }
      this.logger.warn(`Machine learning request to "${url}" failed with status ${response.status}: ${response.statusText}`);
    } catch (error: Error | unknown) {
      this.logger.warn(`Machine learning request to "${url}" failed`, error);
    }
    this.setHealthy(url, false);
  }
  throw new Error(`Machine learning request '${JSON.stringify(config)}' failed for all URLs`);
}
```

##### 设计与实践

- **核心设计**：模型选择与任务配置随请求传入，服务端不保存业务状态；模型缓存与线程池让推理复用加载成本，同时避免阻塞 async event loop。TS 侧用健康检查和 URL 轮转处理多实例。
- **不变量与故障边界**：请求必须提供图像或文本，图像优先；模型依赖缺失返回 400；全部 ML URL 失败时抛错，调用方不能把空结果当成功。模型缓存 TTL 到期会释放内存，预加载模型会保留。
- **可迁移实践**：把重推理放到独立进程并按 URL 健康检查做故障转移；代价是模型加载与网络开销，小模型可进程内调用替代；最小契约是“请求可校验、依赖显式、失败可区分”，边界测试是依赖缺失返回 400 且不启动推理。

#### HLS 会话与转码

HLS 组件把“播放列表/分段请求”与“FFmpeg 转码”拆到 API Worker 和微服务 Worker。API 负责鉴权、生成播放列表、判断分段文件是否已存在；微服务负责创建会话、启动 FFmpeg、监听分段文件并发送完成事件。会话状态在 PostgreSQL，分段在文件系统，进程状态在 worker 内存。

```mermaid
flowchart TD
    accTitle: HLS 分段如何跨 API 与 Worker 生成
    C([客户端]):::entry --> A[API HLS 服务]:::core
    A -->|请求事件| R[(Redis 事件)]:::store
    R --> W[微服务 Worker]:::async
    W --> D[(会话表)]:::store
    W --> F[[FFmpeg 转码]]:::async
    F -->|重命名可见| S[(分段文件)]:::store
    A -->|等待后读取| S
    A -->|校验会话| D
    A -->|返回列表| C
```

入口是 `GET /api/assets/:id/video/stream/main.m3u8`、媒体播放列表、分段与 `DELETE .../:sessionId`，Controller 文档把该接口标为 v3 alpha。`getMainPlaylist` 先以 `Permission.AssetView` 鉴权并检查实时转码配置与视频元数据，再生成 `sessionId`、发送 `HlsSessionRequest` 并等待结果；`getSegment` 先查会话与文件，文件存在就直接返回，不存在才发送 `HlsSegmentRequest` 并等待。

worker 的 FFmpeg 通过文件重命名让新分段可读，API 才读文件返回。

**源码**：`server/src/services/hls.service.ts` 中的 `getSegment`。注释为讲解补充。

```ts
// 节选。缓存命中直接返回；未命中才触发转码并等待结果。
async getSegment(auth: AuthDto, assetId: string, sessionId: string, variantIndex: number, filename: string, initSegment?: number) {
  await this.requireAccess({ auth, permission: Permission.AssetView, ids: [assetId] });
  const session = await this.videoStreamRepository.getSession(sessionId);
  if (!session) {
    throw new NotFoundException('Session not found');
  }
  const variantDir = StorageCore.getHlsVariantFolder({ ownerId: auth.user.id, sessionId, variantIndex });
  const path = join(variantDir, filename);
  const response = new ImmichFileResponse({ path, contentType: 'video/mp4', cacheControl: CacheControl.PrivateWithCache });
  const apiSession = this.trackSession(sessionId, variantIndex);
  const segmentIndex = this.getSegmentIndex(apiSession, filename, initSegment);
  this.websocketRepository.serverSend('HlsHeartbeat', { sessionId, variantIndex, segmentIndex });

  if (await this.storageRepository.checkFileExists(path, constants.R_OK)) {
    // 分段已经生成，API 直接读文件
    return response;
  }

  this.websocketRepository.serverSend('HlsSegmentRequest', { sessionId, assetId, variantIndex, segmentIndex });
  await this.pendingSegments.wait(this.getSegmentKey({ sessionId, variantIndex, segmentIndex }));
  return response;
}
```

**源码**：`server/src/services/transcoding.service.ts` 中的 `onSessionRequest`。注释为讲解补充。

```ts
// 节选。数据库主键保证一个 sessionId 只有一个 worker 持有转码生命周期。
@OnEvent({ name: 'HlsSessionRequest', server: true, workers: [ImmichWorker.Microservices] })
async onSessionRequest({ assetId, sessionId, ownerId }: ArgOf<'HlsSessionRequest'>) {
  try {
    const expiresAt = new Date(Date.now() + HLS_LEASE_DURATION_MS);
    await this.videoStreamRepository.createSession({ id: sessionId, assetId, expiresAt });
    this.sessions.set(sessionId, {
      assetId, expiresAt, id: sessionId,
      lastActivityTime: new Date(),
      lastClientRequestedSegment: null,
      lastCompletedSegment: null,
      ownerId, paused: false, process: null,
      starting: false, startSegment: null, variantIndex: null,
    });
    this.cleanupInterval ??= setInterval(() => void this.removeInactiveSessions(), HLS_CLEANUP_INTERVAL_MS);
    this.websocketRepository.serverSend('HlsSessionResult', { sessionId });
  } catch (error) {
    // 主键冲突说明别的 worker 已经创建会话，不重复回复
    if (!isVideoStreamSessionPkConstraint(error)) {
      this.logger.error(`Failed to create HLS session ${sessionId}: ${error}`);
      this.websocketRepository.serverSend('HlsSessionResult', { sessionId, error: 'Failed to create HLS session' });
    }
  }
}
```

##### 设计与实践

- **核心设计**：把会话所有权放数据库主键，把分段生成与结果通知放 worker，把分段读取与缓存判断放 API。状态提交点分别是会话插入、分段文件重命名和会话删除。
- **不变量与故障边界**：一个 `sessionId` 只能有一个持有者；文件存在时 API 不触发转码；会话错误会拒绝该会话下等待中的分段。等待超时为会话 5 秒、分段 15 秒，超时只拒绝当前等待。
- **可迁移实践**：用租约表加主键竞争选出唯一执行者；代价是多一次数据库写入与清理任务，单实例可用内存锁替代；最小契约是“会话有 owner、有 TTL、可提前终止”，边界测试是两个 worker 同时收到同一会话请求只产生一个 ffmpeg 进程。

### 智能与媒体子系统：设计与实践

| 组件 | 分工 | 共同保证 | 设计取舍 |
| --- | --- | --- | --- |
| ML 服务 | 模型加载、依赖调度、线程池推理 | 重计算不阻塞 API 与 Worker 的事件循环 | 独立进程与网络调用，模型缓存需内存治理 |
| HLS 组件 | API 播放列表与分段读取、Worker 转码 | 跨 worker 的会话唯一性与按需转码 | 依赖 Socket.IO、数据库会话与共享文件系统 |

**可迁移实践**：把 GPU 推理与实时转码从请求路径移出，用“会话表 + 超时等待”协调跨进程；适用多 worker 与共享存储，代价是协议与清理复杂，单机短任务可同步执行替代；最小契约是“唯一所有权、可取消、超时可见”，边界测试是 worker 被杀后 API 在 15 秒内返回失败且会话可清理。

## 类型与接口边界

Immich 的类型设计不是“把一切交给 TypeScript 编译期”。事件载荷、DTO、依赖注入有编译期类型；作业注册完整性、DTO 校验、唯一约束、会话所有权、超时则由运行时检查。下图把服务继承关系单独抽出来，避免和仓储依赖混在一起。

```mermaid
classDiagram
    accTitle: 领域服务共享基类与各自用例
    class BaseService {
        #configRepository
        #jobRepository
        #eventRepository
        +getConfig(options)
        +requireAccess(request)
    }
    class AssetMediaService {
        +uploadAsset(auth, dto, file, sidecar)
    }
    class JobService {
        +onJobRun(queueName, job)
    }
    class SearchService {
        +searchSmart(auth, dto)
        -resolveEmbedding(auth, dto, config)
    }
    class HlsService {
        +getMainPlaylist(auth, assetId)
        +getSegment(auth, assetId, sessionId)
    }
    class TranscodingService {
        +onSessionRequest(payload)
        +onSegmentRequest(payload)
    }
    class MetadataService {
        +handleMetadataExtraction(data)
    }
    class StorageTemplateService {
        +handleMigrationSingle(data)
    }
    BaseService <|-- AssetMediaService
    BaseService <|-- JobService
    BaseService <|-- SearchService
    BaseService <|-- HlsService
    BaseService <|-- TranscodingService
    BaseService <|-- MetadataService
    BaseService <|-- StorageTemplateService
```

这些继承关系对应源码里的 `export class ... extends BaseService`。类型保证的是“子类能访问哪些仓储、方法签名是否匹配”，不保证子类一定做了权限检查；后者只能由代码审查和测试兜底。

`BaseService` 的字段是 `protected`，子类可以绕过封装直接调用 Repository，因此它不是强隔离的端口接口。

```mermaid
classDiagram
    accTitle: 仓储与适配器的运行时依赖
    class JobRepository {
        +setup(services)
        +queueAll(items)
        +run(job)
        +startWorkers()
        +watchWorkers()
    }
    class EventRepository {
        +setup(services)
        +emit(event)
        +onEvent(envelope)
    }
    class WebsocketRepository {
        +clientSend(event, room)
        +serverSend(event, args)
    }
    class MachineLearningRepository {
        +encodeText(text, options)
        +encodeImage(path, options)
        -predict(payload, config)
    }
    class SearchRepository {
        +searchSmartV3(pagination, options, scope)
        +getEmbedding(assetId)
    }
    class PendingEvents {
        +wait(key)
        +complete(key, value)
        +rejectByPrefix(prefix, error)
    }
    class HlsService {
        +getSegment()
    }
    class SearchService {
        +searchSmart()
    }
    JobRepository ..> EventRepository : emit JobRun
    WebsocketRepository ..> EventRepository : 服务端事件
    SearchService ..> SearchRepository : 查询
    SearchService ..> MachineLearningRepository : 向量
    HlsService *-- PendingEvents : 等待表
    HlsService ..> WebsocketRepository : serverSend
```

图中的依赖都能落到具体符号：`JobRepository.startWorkers` 的回调调用 `eventRepository.emit('JobRun', ...)`；`WebsocketRepository.afterInit` 把白名单事件转给 `eventRepository.onEvent`。

`SearchService` 通过 `machineLearningRepository.encodeText` 与 `searchRepository.searchSmartV3` 组合检索；`HlsService` 持有 `pendingSessions` 与 `pendingSegments` 两个 `PendingEvents` 实例。

`JobService` 对 `JobRepository` 与 `EventRepository` 的依赖未画进第二张图，以控制节点数；源码对应 `onJobRun` 的 `run` 与 `emit`。

| 约束 | 类型或编译期保证 | 运行时检查 | 源码依据 |
| --- | --- | --- | --- |
| 事件载荷 | `EventMap` 与 `ArgsOf<T>` 约束参数元组 | `@OnEvent` 反射发现；处理器可缺省 | `server/src/repositories/event.repository.ts` |
| 作业注册 | `JobName`、`QueueName` 枚举约束调用 | `setup` 校验缺失与重复，失败即拒绝启动 | `server/src/repositories/job.repository.ts` |
| DTO 合法性 | Zod 生成的 DTO 类型 | `GlobalValidationPipe` 在请求进入 Controller 前校验 | `server/src/app.module.ts`、`server/src/dtos/` |
| 用户库内去重 | 类型系统不表达 | `(ownerId, checksum)` 唯一索引，冲突由数据库抛出 | `server/src/schema/tables/asset.table.ts` |
| HLS 会话唯一 | 类型系统不表达 | `video_stream_session.id` 主键竞争 | `server/src/schema/tables/video-stream.table.ts` |
| 等待结果配对 | `PendingEvents<T>` 的泛型载荷 | `Map` 键、超时定时器、错误拒绝 | `server/src/utils/event.ts` |

**源码**：`server/src/repositories/event.repository.ts` 中的 `EventMap` 节选。注释为讲解补充。

```ts
// 事件名到参数元组的映射；编译期检查 emit 的载荷，运行期由装饰器发现处理器。
type EventMap = {
  AppBootstrap: [];
  JobRun: [QueueName, JobItem];
  AssetMetadataExtracted: [{ assetId: string; userId: string; source?: JobSource }];
  HlsSessionRequest: [{ sessionId: string; assetId: string; ownerId: string }];
  HlsSessionResult: [{ sessionId: string; error?: string }];
  HlsSegmentResult: [{ sessionId: string; variantIndex: number; segmentIndex: number; error?: string }];
};

export type EmitEvent = keyof EventMap;
export type ArgsOf<T extends EmitEvent> = EventMap[T];
```

这段类型只约束“调用 `emit` 时参数形状”。事件名在装饰器里是运行时字符串，处理器是否注册、按什么优先级执行、是否抛错，都不由 TypeScript 检查。因此 `JobRepository.setup` 的启动期校验和 `EventRepository.emit` 的顺序执行是两个关键运行时补丁。

## 核心运行链路

下面沿用全景图的组件名，追五条真实链路：上传成功、上传失败与补偿、后台作业执行、智能搜索、HLS。每条时序都标出同步等待、异步交接、状态提交点与责任方。

### 上传成功：先提交，再派生

```mermaid
sequenceDiagram
    accTitle: 上传请求如何提交状态并异步派生处理
    box 客户端
        participant C as 客户端
    end
    box 服务端
        participant API as API Worker
        participant S as 领域服务
        participant DB as PostgreSQL
        participant FS as 文件存储
        participant Q as Redis 队列
        participant W as 微服务 Worker
    end
    C->>API: POST /api/assets
    API->>S: uploadAsset
    S->>DB: 创建 asset 行
    S->>FS: 更新时间戳
    S->>DB: 写 EXIF 行
    S->>Q: 入队元数据任务
    Q-->>S: 入队确认
    S-->>API: 返回 created
    API-->>C: 201 Created
    Note over Q,W: 请求返回后异步执行
    W->>Q: 拉取任务
    Q-->>W: 元数据任务
    W->>DB: 更新 EXIF
    W->>FS: 读取原文件
    W->>Q: 入队存储模板任务
```

上传的同步提交点是资产行写入和元数据任务入队；`AssetCreate` 事件也在返回前发出，`UserService.onAssetCreate` 会据文件大小更新配额用量。HTTP 在任务入队、共享链接挂载与事件发射之后返回，不等待 EXIF 解析、缩略图或向量生成。

后台作业遵循“元数据 → 存储模板 → 缩略图 → 智能搜索/人脸/OCR/视频转码”的顺序。存储模板被禁用时返回 `Skipped`，`JobService` 仍把它当作成功并继续投递缩略图。

缩略图处理器返回 `Failed`（例如资产缺失）时 `onDone` 不执行，后续任务不会投递；返回 `Skipped`（例如资产隐藏）时仍会执行 `onDone`，后续任务继续入队，由各自处理器再检查可见性。

| 阶段 | 触发方式 | 后续动作 | 源码位置 |
| --- | --- | --- | --- |
| 元数据提取 | 上传时入队 `AssetExtractMetadata` | 更新 EXIF 与任务时间，发 `AssetMetadataExtracted` | `MetadataService.handleMetadataExtraction` |
| 存储模板 | 监听 `AssetMetadataExtracted` 入队 | 移动文件；成功或跳过都进入缩略图 | `StorageTemplateService.onAssetMetadataExtracted` |
| 缩略图 | `onDone` 在来源为 upload/copy 时入队 | 生成缩略图并更新 thumbhash | `MediaService.handleGenerateThumbnails` |
| 智能派生 | 缩略图 `onDone` 时批量入队 | 智能搜索、人脸检测、OCR；视频再加转码 | `JobService.onDone` |

### 上传失败：重复与补偿

```mermaid
sequenceDiagram
    accTitle: 上传失败时谁负责清理与返回
    participant C as 客户端
    participant API as API Worker
    participant S as 领域服务
    participant DB as PostgreSQL
    participant Q as Redis 队列
    C->>API: POST /api/assets
    API->>S: checksum 预检
    alt 已存在
        S-->>API: duplicate
        API-->>C: 200 duplicate
    else 未命中
        API->>S: uploadAsset
        S->>DB: 创建 asset 行
        alt 校验和冲突
            DB-->>S: 唯一约束冲突
            S->>Q: 入队删除新文件
            S->>DB: 查询已有资产
            S-->>API: duplicate
            API-->>C: 200 duplicate
        else 任务入队失败
            S->>Q: 入队元数据任务
            Q-->>S: 入队异常
            S->>Q: 入队删除文件
            alt 补偿入队成功
                S->>DB: 删除 asset 行
                S-->>API: 抛出原异常
            else 补偿入队失败
                Note over S,DB: 资产行与文件可能残留
                S-->>API: 抛出补偿异常
            end
            API-->>C: 5xx
        end
    end
```

带 `x-immich-checksum` 时，上传拦截器先做预检并在命中时直接返回 `200`，不进入文件落盘；未带 checksum 或两个请求并发时，数据库唯一约束负责兜底。这条链路没有跨数据库、文件系统和队列的事务，源码用“失败后补偿”替代事务：catch 首先投递 `FileDelete`，然后识别 checksum 冲突并返回已有资产，最后在非重复场景删除刚创建的资产行。责任方是 `AssetMediaService.uploadAsset`，不是 Controller。

补偿本身也依赖 Redis。若任务入队失败后 `FileDelete` 仍然入队失败，`await` 会再次抛出，后面的删除资产行与重新抛出原异常都不会执行，数据库行和文件可能残留。材料未显示这一路径有独立重试或 outbox；实际运行需要额外对账或人工清理。

::warning[补偿入队依赖 Redis，队列不可用时清理可能整体跳过]

### 后台作业：事件顺序与失败传播

```mermaid
sequenceDiagram
    accTitle: 作业执行时事件顺序与失败如何传播
    participant Q as Redis 队列
    participant W as 微服务 Worker
    participant E as 事件总线
    participant J as 作业服务
    participant H as 元数据处理器
    participant D as PostgreSQL
    W->>Q: 拉取任务
    Q-->>W: JobItem
    W->>E: emit JobRun
    E->>J: onJobRun
    J->>E: emit JobStart
    J->>H: 处理元数据
    H->>D: 写 EXIF 与任务时间
    alt 处理成功
        H-->>J: Success
        J->>E: emit JobSuccess
        J->>J: onDone 编排后续
    else 处理异常
        H--xJ: 抛出错误
        J->>E: emit JobError
    end
    J->>E: emit JobComplete
    Note over W,J: JobComplete 后异常继续上抛
```

成功时 `JobStart`、`JobSuccess`、`JobComplete` 按序发出，`onDone` 在 `JobSuccess` 之后、`JobComplete` 之前执行。失败时 `JobError` 发出后异常继续上抛，`finally` 仍发 `JobComplete`；BullMQ 根据默认配置把任务记为失败并保留记录。

`JobRepository.run` 对未知作业返回 `Skipped`，但启动期已经保证每个 `JobName` 有且只有一个处理器，因此正常运行时不会靠这个分支兜底。失败后的重试责任在 BullMQ 配置；当前默认 `attempts: 1`，没有自动重试。

### 智能搜索：先编码，再在权限范围内排序

```mermaid
sequenceDiagram
    accTitle: 智能搜索如何组合模型向量与权限查询
    participant C as 客户端
    participant API as API Worker
    participant S as 领域服务
    participant M as ML 服务
    participant DB as PostgreSQL
    C->>API: POST /search/smart
    API->>S: searchSmart
    par 并行准备
        S->>S: 解析权限范围
    and
        alt 文本查询
            S->>M: POST /predict 文本
            M-->>S: embedding
        else 参考资产
            S->>DB: 读取已有向量
            DB-->>S: embedding
        end
    end
    S->>DB: 事务内向量排序
    DB-->>S: 资产与距离
    S-->>API: SearchResponse
    API-->>C: 200
```

这是 V3 路径：请求带 `filter`、`orderBy` 或 `cursor` 时触发；否则 `searchSmart` 走旧的页码分页。服务层先解析用户、partner、共享链接与锁定资产范围，再决定 embedding 来源，最后把范围和向量一起交给 SQL repository。

权限与过滤在 SQL 中落地：own/partner 归属、锁定资产只允许 owner、共享链接必须由 `albumIds` 完全限定。ML 或 embedding 缺失会直接抛错，不会退化成无权限或无向量的全表查询。

### HLS：会话所有权与按需分段

```mermaid
sequenceDiagram
    accTitle: HLS 主播放列表与分段请求如何跨 worker 协作
    participant C as 客户端
    participant API as API Worker
    participant R as Redis 队列
    participant W as 微服务 Worker
    participant DB as PostgreSQL
    participant FS as 文件存储
    participant F as FFmpeg
    C->>API: GET main.m3u8
    API->>R: 发布会话请求
    R->>W: 广播
    W->>DB: 插入会话主键
    alt 插入成功
        W->>R: 发布会话结果
        R->>API: 广播
        API-->>C: 主播放列表
    else 主键冲突
        Note over W: 已有持有者
    end
    C->>API: GET seg_0.m4s
    API->>DB: 校验会话
    DB-->>API: 会话有效
    API->>FS: 检查分段文件
    alt 文件已存在
        FS-->>API: 可读
        API-->>C: 返回分段
    else 文件不存在
        API->>R: 发布分段请求
        R->>W: 广播
        W->>F: 启动转码
        F->>FS: 写分段文件
        FS-->>W: 重命名事件
        W->>R: 发布分段结果
        R->>API: 广播
        API-->>C: 返回分段
    end
```

主播放列表请求是同步等待：API 发出 `HlsSessionRequest` 后等待 `HlsSessionResult`，超时 5 秒。分段请求也同步等待：文件不存在时发出 `HlsSegmentRequest`，等待 15 秒；若超时、会话报错或会话被结束，`PendingEvents` 拒绝对应等待。

数据库主键竞争决定**唯一持有者**：插入成功的 worker 负责该会话的 FFmpeg 生命周期，主键冲突的 worker 忽略异常、不重复回复。API 返回文件后客户端继续请求后续分段；分段缓存命中时不再触发转码。

## 关键机制与设计取舍

下面四项机制最能解释 Immich 的运行时选择：为什么同一代码库要分角色、上传为什么没有事务、向量分页为什么牺牲严格排序、HLS 为什么需要跨进程会话协议。

### 机制：单代码库的双角色 Worker 与作业注册

读图目标：看清一个 `immich` 进程如何按配置启动 API 与 Worker，以及作业处理器为什么在启动期就必须完整。

```mermaid
flowchart TD
    accTitle: 启动时如何决定运行哪些角色
    A([进程启动]):::entry --> B{维护模式}:::core
    B -->|是| C[仅维护角色]:::warn
    B -->|否| D[等待维护锁]:::core
    D --> E[读取角色集合]:::core
    E --> F[fork API 进程]:::core
    E --> G[启动 Worker 线程]:::async
```

`main.ts` 先读系统元数据判断维护模式；维护模式只启动维护角色，否则先等待维护操作释放数据库 advisory lock，再按 `ConfigRepository.getEnv().workers` 启动角色。API 用 `fork`，microservices 用 `new Worker`。

角色配置默认同时包含两者，因此单容器默认同时提供 HTTP 与后台处理。

**源码**：`server/src/main.ts` 中的 `startWorker`。注释为讲解补充。

```ts
// 节选。API 独立成子进程，其余角色运行在 worker thread 中。
private startWorker(name: ImmichWorker) {
  console.log(`Starting ${name} worker`);
  const basePath = dirname(import.meta.filename);
  const workerFile = join(basePath, 'workers', `${name}.js`);

  let anyWorker: Worker | ChildProcess;
  let kill: (signal?: NodeJS.Signals) => Promise<void> | void;

  if (name === ImmichWorker.Api) {
    const worker = fork(workerFile, [], {
      execArgv: process.execArgv.map((arg) => (arg.startsWith('--inspect') ? '--inspect=0.0.0.0:9231' : arg)),
    });
    kill = (signal) => void worker.kill(signal);
    anyWorker = worker;
  } else {
    const worker = new Worker(workerFile);
    kill = async () => void (await worker.terminate());
    anyWorker = worker;
  }

  anyWorker.on('error', (error) => this.onError(name, error));
  anyWorker.on('exit', (exitCode) => this.onExit(name, exitCode));
  this.workers[name] = { kill };
}
```

这条路径的直接收益是“同一份构建产物既能单容器运行，也能按环境变量拆分”。代价是 API 与 Worker 共享同一个数据库和文件系统，逻辑边界不是安全边界；另外，任一角色异常退出时 supervisor 调用 `process.exit`，会连同其他角色一起结束，进程级故障域仍然存在。

读图目标：看清 `@OnJob` 处理器如何在启动时被扫描、校验并绑定到队列。

```mermaid
flowchart TD
    accTitle: 作业处理器如何在启动时完成注册校验
    A[服务实例]:::core --> B[扫描 OnJob 元数据]:::core
    B --> C[写入 handlers 表]:::store
    C --> D{处理器重复}:::core
    D -->|是| X[拒绝启动]:::danger
    D -->|否| E{存在缺失处理器}:::core
    E -->|是| X
    E -->|否| F[启动队列 Worker]:::async
```

`JobRepository.setup` 遍历服务方法，用 Reflector 读取 `@OnJob({ name, queue })` 元数据；同一个 `JobName` 出现两次立即抛 `ImmichStartupError`。随后再遍历整个 `JobName` 枚举，发现缺失同样拒绝启动；通过校验后，`startWorkers` 为每个 `QueueName` 创建一个 BullMQ `Worker`。==作业注册错误必须在启动期暴露，不能留到队列积压时才发现。==

**源码**：`server/src/repositories/job.repository.ts` 中的 `setup`。注释为讲解补充。

```ts
// 节选。重复处理器与缺失处理器都让进程启动失败。
setup(services: (new (...args: any[]) => unknown)[]) {
  const reflector = this.moduleRef.get(Reflector, { strict: false });
  for (const Service of services) {
    const instance = this.moduleRef.get<any>(Service);
    for (const methodName of getMethodNames(instance)) {
      const handler = instance[methodName];
      const config = reflector.get<JobConfig>(MetadataKey.JobConfig, handler);
      if (!config) { continue; }
      const { name: jobName, queue: queueName } = config;
      const label = `${Service.name}.${handler.name}`;

      if (Object.hasOwn(this.handlers, jobName)) {
        throw new ImmichStartupError(`Failed to add job handler for ${label}`);
      }
      this.handlers[jobName] = {
        label, jobName, queueName, handler: handler.bind(instance),
      };
    }
  }

  for (const [jobKey, jobName] of Object.entries(JobName)) {
    if (!this.handlers[jobName]) {
      throw new ImmichStartupError(`Failed to find job handler for Job.${jobKey} ("${jobName}")`);
    }
  }
}
```

这种注册表把“作业名到服务方法”的绑定从隐式 switch 变成启动期契约。它防住的是“部署后才发现某个队列没人消费”或“两个服务抢同一个作业名”；防不住处理器内部逻辑错误，后者依赖作业失败记录与重跑。

**取舍**：单代码库减少版本漂移，但把 API 和 Worker 绑在同一发布节奏上；拆分容器能隔离资源，却不能隔离数据库和文件系统故障。若团队需要独立扩容，保留角色启动与 `@OnJob` 注册表，比复制两份服务端代码更可控。

### 机制：上传后的最终一致性与补偿

读图目标：看清一次上传在数据库、文件系统和队列之间的提交顺序，以及失败后由谁清理。

```mermaid
flowchart TD
    accTitle: 上传请求的同步提交顺序
    A([上传请求]):::entry --> B[鉴权与配额]:::core
    B -->|通过| C[(创建 asset)]:::store
    C --> D{校验和唯一}:::core
    D -->|冲突| E[返回已有资产]:::warn
    D -->|通过| F[写文件时间与 EXIF]:::core
    F --> G[入队元数据任务]:::core
    G --> H([返回 201]):::ok
```

上传路径先在 `asset` 表创建行，再写 sidecar、文件时间与 `asset_exif` 初始行，然后把 `AssetExtractMetadata` 放入队列。`storageRepository.utimes` 与 `assetRepository.upsertExif` 都是同步调用，但整个流程没有跨资源事务；失败依靠 `catch` 中的**补偿**。

**源码**：`server/src/services/asset-media.service.ts` 中的 `uploadAsset` 提交段。节选，注释为讲解补充。

```ts
// 节选。资产行、文件时间、EXIF 初始行与队列消息依次提交。
asset = await this.assetRepository.create({
  ownerId: auth.user.id,
  libraryId: null,
  checksum: file.checksum,
  checksumAlgorithm: ChecksumAlgorithm.sha1File,
  originalPath: file.originalPath,
  // 其余字段省略
});
if (dto.metadata?.length) {
  await this.assetRepository.upsertMetadata(asset.id, dto.metadata);
}
if (sidecarFile) {
  await this.assetRepository.upsertFile({ assetId: asset.id, path: sidecarFile.originalPath, type: AssetFileType.Sidecar });
  await this.storageRepository.utimes(sidecarFile.originalPath, new Date(), new Date(dto.fileModifiedAt));
}
await this.storageRepository.utimes(file.originalPath, new Date(), new Date(dto.fileModifiedAt));
await this.assetRepository.upsertExif({
  exif: { assetId: asset.id, fileSizeInByte: file.size },
  lockedPropertiesBehavior: 'override',
});
await this.jobRepository.queue({ name: JobName.AssetExtractMetadata, data: { id: asset.id, source: 'upload' } });
```

在真实源码中，入队之后还会执行共享链接挂载与 `AssetCreate` 事件发射，最后才返回 `CREATED`。`AssetCreate` 的监听器会更新配额用量，按调用顺序推断，配额不是“预留”而是“事后累计”；并发上传可能同时通过 `requireQuota` 的预检查。

读图目标：看清补偿链路失败时为什么仍可能留下孤儿行或文件。

```mermaid
flowchart TD
    accTitle: 补偿失败时留下残留的路径
    A[元数据任务入队失败]:::danger --> B[入队删除文件]:::warn
    B --> C{补偿入队成功}:::core
    C -->|是| D[删除 asset 行]:::danger
    D --> E([抛回原异常]):::danger
    C -->|否| F([行与文件残留]):::danger
```

`catch` 的第一条语句是投递 `FileDelete`，而这条投递本身也走 Redis。若 Redis 仍不可用，`await` 抛错会中断整个 `catch`：重复检查、删除资产行、记录日志和重新抛出原异常都不会执行。此时资产行已在数据库，文件已在文件系统，队列里没有清理任务。

**源码**：`server/src/services/asset-media.service.ts` 中的 `uploadAsset` 补偿段。节选，注释为讲解补充。

```ts
// 节选。补偿动作依赖队列；FileDelete 入队失败会中断后续清理。
} catch (error: any) {
  await this.jobRepository.queue({
    name: JobName.FileDelete,
    data: { files: [file.originalPath, sidecarFile?.originalPath] },
  });

  if (isAssetChecksumConstraint(error)) {
    const duplicateId = await this.assetRepository.getUploadAssetIdByChecksum(auth.user.id, file.checksum);
    if (!duplicateId) {
      throw new InternalServerErrorException();
    }
    if (auth.sharedLink) {
      await this.addToSharedLink(auth.sharedLink, duplicateId);
    }
    return { status: AssetMediaStatus.DUPLICATE, id: duplicateId };
  }

  if (asset) {
    await this.assetRepository.remove({ id: asset.id });
  }
  throw error;
}
```

这条机制的边界条件很具体：checksum 冲突时，新行没有创建成功，但新文件已落盘，补偿负责删文件并返回已有资产；任务入队失败时，新行和新文件都已存在，补偿负责删文件和删行。前者是幂等成功，后者是可重试失败。==补偿不是事务，不能保证原子性。==

**取舍**：把文件 I/O 和队列操作移出数据库事务，能避免长事务与跨资源锁；代价是需要对账兜底。更稳的做法是把“待删除文件”写入数据库 outbox，由独立清理任务消费；最小实现至少应让清理动作可重试，并用“Redis 宕机后上传”作为边界测试，验证资产行与文件不会同时残留。

### 机制：向量检索的模型、权限与分页

读图目标：看清一次智能搜索如何从文本或参考资产得到向量，再在权限范围内完成分页。

```mermaid
flowchart TD
    accTitle: 智能搜索从查询到分页的路径
    A([文本或资产查询]):::entry --> B{查询来源}:::core
    B -->|文本| C[缓存或 ML]:::external
    B -->|资产| D[(读取已有向量)]:::store
    C --> E[解析权限范围]:::core
    D --> E
    E --> F[事务设置 probes]:::core
    F --> G[按距离取一页]:::core
    G --> H([返回游标]):::ok
```

`SearchService.searchSmartV3` 先并行解析范围与 embedding：文本走 `resolveEmbedding` 的 LRU 缓存，未命中才调用 ML；参考资产先检查 `AssetRead` 权限，再读 `smart_search` 中已有向量。范围解析会合并 partner、相册与共享链接约束。

**源码**：`server/src/services/search.service.ts` 中的 `resolveEmbedding`。节选，注释为讲解补充。

```ts
// 节选。文本向量的缓存键包含模型名、查询文本与语言。
private async resolveEmbedding(auth: AuthDto, dto: SmartSearchDto, machineLearning: SystemConfig['machineLearning']) {
  if (dto.query) {
    const key = machineLearning.clip.modelName + dto.query + dto.language;
    let embedding = this.embeddingCache.get(key);
    if (!embedding) {
      embedding = await this.machineLearningRepository.encodeText(dto.query, {
        modelName: machineLearning.clip.modelName,
        language: dto.language,
      });
      this.embeddingCache.set(key, embedding);
    }
    return embedding;
  }

  if (dto.queryAssetId) {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [dto.queryAssetId] });
    const getEmbeddingResponse = await this.searchRepository.getEmbedding(dto.queryAssetId);
    const assetEmbedding = getEmbeddingResponse?.embedding;
    if (!assetEmbedding) {
      throw new BadRequestException(`Asset ${dto.queryAssetId} has no embedding`);
    }
    return assetEmbedding;
  }

  throw new BadRequestException('Either `query` or `queryAssetId` must be set');
}
```

| 步骤 | 行为 | 约束与目的 |
| --- | --- | --- |
| 事务初始化 | 执行 `set local vchordrq.probes` | 值由索引列表数计算，影响查询期召回与延迟 |
| 距离表达式 | `WHERE distance > cursor.distance` 与 `ORDER BY distance` | 让分页继续走向量索引 |
| 取数数量 | `limit(take + 1)` | 多取一条判断 `hasNextPage` |
| 返回 | 编码下一条游标 | 游标只保存距离，不保存 ID |

**源码**：`server/src/repositories/search.repository.ts` 中的 `searchSmartV3`。节选，注释为讲解补充。

```ts
// 节选。事务内设置 probes，按余弦距离排序；游标只比较 distance。
searchSmartV3(pagination, options, scope) {
  const { cursor } = pagination;
  return this.db.transaction().execute(async (trx) => {
    await sql`set local vchordrq.probes = ${sql.lit(probes[VectorIndex.Clip])}`.execute(trx);
    const distance = sql<number>`smart_search.embedding <=> ${options.embedding}`;
    const items = await searchAssetBuilder(trx, options, scope)
      .select(columns.searchAsset)
      .select(distance.as('distance'))
      .innerJoin('smart_search', 'asset.id', 'smart_search.assetId')
      .$if(!!cursor, (qb) => qb.where(distance, '>', cursor!.distance))
      // 不加 id 次级排序键，否则查询可能放弃向量索引
      .orderBy(distance)
      .limit(pagination.take + 1)
      .execute();
    return paginationHelper(items, pagination.take);
  });
}
```

读图目标：看清“不加次级排序键”换来了什么，又牺牲了什么。

```mermaid
flowchart TD
    accTitle: 向量游标的性能与正确性取舍
    A[游标只存距离]:::core --> B[下一页按距离大于游标]:::core
    B --> C[相等距离可能被跳过]:::warn
    B --> D[查询继续使用向量索引]:::ok
    C --> E[需要精确分页时加次级键]:::warn
```

源码注释明确说明：不加 id 次级排序键，是为了避免查询放弃向量索引。其直接后果是，当多条记录距离完全相等且跨页时，`>` 会跳过相等距离的记录。这是典型的“索引可用性优先于严格全序”的取舍，而不是无意的分页错误；**向量游标**只保存距离，换来索引执行计划。

::principle[游标只保存排序键，查询才能继续使用向量索引]

| 维度 | 旧 `searchSmart` | V3 `searchSmartV3` |
| --- | --- | --- |
| 分页 | `page` 与 `offset` | `cursor` 只保存距离 |
| 触发 | 未带新形态字段 | 带 `filter`、`orderBy` 或 `cursor` |
| 深分页 | 偏移越大越慢 | 用距离游标继续向后 |
| 精确性 | 偏移分页，受数据变化影响 | 相等距离可能跨页跳过 |

**取舍**：向量检索的瓶颈通常不是比较距离，而是让数据库愿意走近似索引。加次级排序键能得到更严格的全序，却可能退化为全表扫描；接受相等距离边界，则用极小的漏项概率换取索引执行计划。若业务要求“绝不漏项”，应显式加次级键并在数据量上验证执行计划，而不是假设向量距离总是唯一。

### 机制：HLS 会话所有权、等待与背压

读图目标：看清一个 HLS 会话从创建到结束的状态，以及哪些状态由 API 等待、哪些由 Worker 推进。

```mermaid
stateDiagram-v2
    accTitle: HLS 会话的生命周期
    [*] --> 等待会话: 请求主列表
    等待会话 --> 持有会话: 插入成功
    等待会话 --> 失败并清理: 超时或错误
    持有会话 --> 转码中: 收到分段请求
    转码中 --> 已暂停: 领先超过阈值
    转码中 --> 失败并清理: FFmpeg 异常
    已暂停 --> 转码中: 落后到阈值
    已暂停 --> 失败并清理: 进程异常
    转码中 --> 已结束: 结束或清理
    已暂停 --> 已结束: 结束或清理
    持有会话 --> 已结束: 结束或清理
    失败并清理 --> [*]
    已结束 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 等待会话 | API 发出 `HlsSessionRequest` | 等待 5 秒；无 worker 时超时 | 重试或检查微服务角色 |
| 持有会话 | worker 成功插入会话主键 | 拥有 FFmpeg 生命周期；主键冲突者不回复 | 请求分段或结束会话 |
| 转码中 | 收到分段请求或预热门控 | 写分段文件；切换码率时停止旧进程重启 | 心跳、切换码率、结束 |
| 已暂停 | 已完成段领先客户端超过 30 | FFmpeg 被 `SIGSTOP`；客户端落后 15 段内恢复 | 等待客户端继续播放 |
| 已结束 | 客户端结束、无活动清理或过期清理 | 停止进程并删除目录与会话行；过期清理只删目录与会话行 | 重新创建会话 |
| 失败并清理 | 会话超时、插入失败、FFmpeg 异常退出 | 清理已创建的会话与目录，并拒绝当前或该会话的等待 | 重新请求播放列表 |

会话唯一性由 `video_stream_session.id` 主键保证。`onSessionRequest` 插入成功后才回复 `HlsSessionResult`；主键冲突说明已有持有者，直接忽略。API 收到首个成功结果后才 `trackSession`。

::success[会话主键保证同一 sessionId 只有一个转码持有者]

**源码**：`server/src/services/hls.service.ts` 使用的 `PendingEvents`。注释为讲解补充。

```ts
// 节选并简化泛型约束。等待表支持同键多等待者、超时、错误拒绝与前缀批量拒绝。
export class PendingEvents<T extends EmitEvent> {
  private pending = new Map<string, { completers: PromiseWithResolvers<ArgOf<T>>[]; timeout: NodeJS.Timeout }>();
  private timeoutMs: number;
  constructor({ timeoutMs }: { timeoutMs: number }) { this.timeoutMs = timeoutMs; }
  wait(key: string): Promise<ArgOf<T>> {
    const completer = Promise.withResolvers<ArgOf<T>>();
    const existing = this.pending.get(key);
    if (existing) {
      existing.completers.push(completer);
      return completer.promise;
    }
    const timeout = setTimeout(() => this.complete(key, { error: 'Request timed out' }), this.timeoutMs);
    this.pending.set(key, { completers: [completer], timeout });
    return completer.promise;
  }

  complete(key: string, value: ArgOf<T> | { error: string }) {
    const pending = this.pending.get(key);
    if (!pending) { return; }
    clearTimeout(pending.timeout);
    this.pending.delete(key);
    const error = 'error' in value ? new Error(value.error) : null;
    for (const completer of pending.completers) {
      error ? completer.reject(error) : completer.resolve(value as ArgOf<T>);
    }
  }
}
```

```mermaid
flowchart TD
  accTitle: 会话清理与起点推断
  N0["rejectByPrefix"]
  N1["挂起分段"]
  N2["onSessionResult"]
  N3["onSessionEnd"]
  N4["sessions 内存映射"]
  N5["API"]
  N2 -->|"错误时调用"| N0
  N3 -->|"结束时调用"| N0
  N0 -->|"按 sessionId 前缀拒绝"| N1
  N5 -->|"记录分段与变体"| N4
  N4 -->|"推断转码起点"| N5
  N0 -->|"清理 API 会话"| N5
```

`rejectByPrefix` 用 `${sessionId}:` 作为键前缀批量拒绝该会话下所有挂起分段；`onSessionResult` 收到错误、`onSessionEnd` 收到结束事件时都会调用。API 侧还有一份 `sessions` 内存映射，记录最近请求的分段与变体，用来推断 `init.mp4` 之后该从哪一段开始转码。

```mermaid
stateDiagram-v2
  accTitle: 背压如何暂停与恢复 ffmpeg
  state "ffmpeg 运行" as N0
  state "ffmpeg 暂停" as N1
  N0 --> N1 : 领先超过 30 段 发 SIGSTOP
  N1 --> N0 : 落后到 15 段以内 发 SIGCONT
```

worker 用文件系统监听 `rename` 事件判断分段完成，ffmpeg 先写 `.tmp` 再重命名。`lastCompletedSegment` 与客户端最近请求段之间的差值驱动背压：领先超过 30 段暂停，落后到 15 段以内恢复。暂停与恢复通过 `SIGSTOP`/`SIGCONT` 作用于 ffmpeg 进程，而不是销毁进程。

**源码**：`server/src/services/transcoding.service.ts` 中的 `applyBackpressure`。注释为讲解补充。

```ts
// 节选。领先太多时暂停 ffmpeg，客户端追上后再恢复。
private applyBackpressure(session: Session) {
  if (session.lastCompletedSegment === null || session.lastClientRequestedSegment === null) {
    return;
  }
  const lead = session.lastCompletedSegment - session.lastClientRequestedSegment;
  if (!session.paused && lead > HLS_BACKPRESSURE_PAUSE_SEGMENTS) {
    this.pauseTranscode(session);
  } else if (session.paused && lead < HLS_BACKPRESSURE_RESUME_SEGMENTS) {
    this.resumeTranscode(session);
  }
}
```

| 依赖或边界 | 源码中的表现 | 影响 |
| --- | --- | --- |
| 共享文件系统 | API 读分段，worker 写分段 | 多机部署必须共享存储，否则分段不可见 |
| Socket.IO 服务端事件 | 结果不持久化、不重放 | 一次结果丢失只能靠 5 秒或 15 秒超时暴露 |
| 会话主键与租约 | 唯一持有者；30 分钟租约，5 分钟无活动清理 | 避免重复转码，但 worker 崩溃后的进程回收材料未说明 |
| 背压 | 领先 30 段暂停，落后 15 段恢复 | 控制磁盘与 CPU 占用，不改变客户端可播放性 |

## 接入、部署与排障

先看仓库目录到运行组件的映射。下面只保留理解主链路需要的目录，避免被完整文件树淹没。

```text
immich/
├─ server/src/
│  ├─ controllers/        HTTP 入口与 DTO 绑定
│  ├─ services/           用例、权限、事件与作业处理器
│  ├─ repositories/       Kysely、文件、队列、HTTP、WebSocket
│  ├─ workers/            api、microservices、maintenance 角色
│  └─ schema/tables/      PostgreSQL 表与索引声明
├─ machine-learning/immich_ml/   FastAPI 推理服务
├─ packages/sdk/          生成的 TypeScript 客户端
├─ docker/docker-compose.yml    默认部署形态
└─ docs/docs/developer/architecture.mdx  官方架构说明
```

默认部署可以压缩为四个容器：`immich-server` 同时运行 API 与 microservices 角色，`immich-machine-learning` 提供推理，PostgreSQL 保存关系与向量，Valkey 保存队列和 Socket.IO 适配器消息。媒体目录和数据库目录分别挂卷，模型缓存单独挂卷。

```mermaid
flowchart TD
    accTitle: 默认 Compose 部署边界
    subgraph Host[Compose 主机]
        S[server 容器]:::core
        M[ML 容器]:::external
        P[(PostgreSQL)]:::store
        R[(Valkey)]:::store
    end
    subgraph Volumes[持久化卷]
        U[(媒体目录 /data)]:::store
        C[(模型缓存 /cache)]:::store
    end
    X([浏览器与移动端]):::entry --> S
    S --> P
    S --> R
    S --> M
    S --> U
    M --> C
```

`immich-server` 暴露 `2283` 并挂 `/data` 与 `/cache`；ML 服务默认通过 `http://immich-machine-learning:3003` 访问，模型缓存在 `/cache`。默认 Compose 没有给 Valkey 声明数据卷，因此队列不是跨容器重建的持久状态；PostgreSQL 与媒体文件才是需要备份的事实源。

**源码**：`docker/docker-compose.yml`。简化示意，省略健康检查、网络与硬件加速配置；注释为讲解补充。

```yaml
# 最小拓扑：一个 server 同时跑 API 与 Worker 角色。
services:
  immich-server:
    image: ghcr.io/immich-app/immich-server:${IMMICH_VERSION:-release}
    volumes:
      - ${UPLOAD_LOCATION}:/data
      - ./cache:/cache
    env_file: [.env]
    ports: ['2283:2283']
    depends_on: [redis, database]
  immich-machine-learning:
    image: ghcr.io/immich-app/immich-machine-learning:${IMMICH_VERSION:-release}
    volumes:
      - model-cache:/cache
    env_file: [.env]
  redis:
    # 默认未挂数据卷：队列状态不随容器重建保留
    image: docker.io/valkey/valkey:9
  database:
    image: ghcr.io/immich-app/postgres:19-vectorchord1.5.0
    environment:
      POSTGRES_PASSWORD: ${DB_PASSWORD}
    volumes:
      - ${DB_DATA_LOCATION}:/var/lib/postgresql
volumes:
  model-cache:
```

最小上手顺序是：准备 `.env` 与媒体、数据库目录，启动 Compose，创建 API Key，再用上传与搜索接口验证。上传接口返回 `201` 只代表资产行已创建、元数据任务已入队；要看到缩略图和搜索结果，还需要等微服务 Worker 处理完。

```bash
# 1. 上传。201 表示已接收，200 表示重复；不要用 200 判断失败。
curl -sS -i -X POST "$IMMICH_URL/api/assets" \
  -H "x-api-key: $IMMICH_API_KEY" \
  -F "assetData=@photo.jpg" \
  -F "fileCreatedAt=2026-12-20T10:00:00.000Z" \
  -F "fileModifiedAt=2026-12-20T10:00:00.000Z" \
  -F "filename=photo.jpg"

# 2. 智能搜索。filter 为空对象会走 V3 游标形态。
curl -sS -X POST "$IMMICH_URL/api/search/smart" \
  -H "x-api-key: $IMMICH_API_KEY" \
  -H "content-type: application/json" \
  -d '{"query":"海边日落","size":10,"filter":{}}'
```

### 选型：单容器还是拆分角色

```mermaid
flowchart TD
    accTitle: 部署形态怎么选
    A([部署形态]):::entry --> B{API 延迟敏感}:::core
    B -->|是| C[拆分 Worker 容器]:::ok
    B -->|否| D[同容器运行]:::core
    A --> E{需要远端 GPU}:::core
    E -->|是| F[独立 ML 地址]:::ok
    D --> G[确认队列持久化]:::warn
    C --> G
```

如果上传、浏览与转码在同一台机器上互相争抢资源，就把 `immich-server` 复制成两个服务：API 服务设置 `IMMICH_WORKERS_INCLUDE=api`，Worker 服务设置 `IMMICH_WORKERS_EXCLUDE=api`。如果 ML 跑在另一台带 GPU 的机器上，保留 ML 服务并把 `IMMICH_MACHINE_LEARNING_URL` 指向它；两者可以独立选型。

选择同容器时，至少保留角色开关、队列监控与失败任务页面；选择拆分时，要同时保证 PostgreSQL、媒体目录和 Redis 对所有角色可达。拆分只改变进程与资源边界，不改变数据库约束和文件系统共享前提。

### 排障：按症状定位边界

```mermaid
flowchart TD
    accTitle: 上传后没有缩略图的排查路径
    A([上传后无缩略图]):::entry --> B{Worker 在线}:::core
    B -->|否| C[检查微服务角色]:::warn
    B -->|是| D{队列积压}:::core
    D -->|是| E[检查 Redis 与并发]:::warn
    D -->|否| F{任务失败}:::core
    F -->|是| G[查看失败原因]:::danger
    F -->|否| H[检查元数据与文件]:::warn
```

排障顺序按“角色是否在跑、队列是否消费、任务是否失败、输入文件是否可读”推进，不要先改业务代码。API 侧每 30 秒检查一次 microservices worker 是否连上；日志出现 `No microservices worker is connected` 时，先看 `IMMICH_WORKERS_INCLUDE/EXCLUDE` 与容器日志，再看 Redis 是否可达。

| 可观察症状 | 最可能边界 | 下一步检查 |
| --- | --- | --- |
| 上传返回 `201`，时间线无缩略图 | Worker 未启动或队列积压 | 看微服务角色日志、队列等待数、失败任务 |
| 搜索返回 `Smart search is not enabled` | ML 配置或模型未启用 | 检查 `machineLearning.enabled`、ML URL 与 `/ping` |
| 上传返回 `200 duplicate` | checksum 命中已有资产 | 用返回 ID 查资产；这是幂等成功 |
| HLS 主列表 400、404 或 500 | 实时转码关闭、元数据未就绪或会话超时 | 检查 `ffmpeg.realtime.enabled`、视频元数据、worker 在线 |
| 重启后部分任务消失 | 默认 Valkey 未持久化或任务被重建 | 检查队列卷；必要时重跑缺失缩略图或向量任务 |

## 实践建议与设计启示

最值得复用的是“把状态归属写清楚，再用数据库约束和超时协议保证并发正确性”。下面把 Immich 的做法拆成可迁移的决策表，避免照搬进程拓扑。

| 原项目约束 | 可保留原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| API 延迟与媒体重任务冲突 | 请求路径只做校验与入队，重任务交给 Worker | 单机小流量可同进程；多机要加队列分区与背压 | 压测转码期间上传 p95 是否稳定 |
| 数据库、文件、队列无跨资源事务 | 唯一约束做并发门槛，失败后补偿 | 增加 outbox 或对账任务；对象存储用版本号或删除标记 | 停掉 Redis 后上传，检查是否残留行与文件 |
| 作业名到处理器容易漏配 | 启动期校验“一个作业一个处理器” | 小项目可用显式 map；插件系统要加版本与隔离 | 注入重复或缺失处理器，进程是否拒绝启动 |
| 向量搜索需要走索引 | 用游标分页，避免深偏移；查询期调 probes | 要求严格全序时加 id 次级键，并验证执行计划 | 构造相等距离记录，检查跨页是否遗漏 |
| 转码要独占文件与进程 | 会话主键选唯一 owner，等待有超时，进度有背压 | 无共享文件系统时改用对象存储与任务租约 | 两个 worker 同时收同一会话，只应有一个 ffmpeg |
| 跨进程请求结果需要配对 | 请求 ID、结果事件、超时清理成一套 | 消息系统可靠时可用持久化队列或 RPC | 杀掉 worker，API 请求在 15 秒内失败 |

### 在什么条件下可以简化

| 场景 | 可以简化 | 不能删除的契约 |
| --- | --- | --- |
| 单用户、单机、低并发 | 不拆 API/Worker；不引入独立 ML 机器 | 资产唯一约束、失败可见、媒体目录可备份 |
| 没有实时 HLS 需求 | 不启用会话表、FFmpeg 进程协议与背压 | 视频元数据与缩略图仍要异步生成 |
| 队列吞吐很低 | 用数据库任务表替代 Redis/BullMQ | 任务幂等、重试策略、失败状态必须显式 |
| 搜索只做元数据过滤 | 暂不接入向量模型与 embedding 表 | 权限范围与共享链接约束不能省 |
| 只支持个人库 | 暂不实现 partner 与锁定资产范围 | 资产归属与删除级联仍需明确 |

### 已知限制与风险

| 限制 | 源码或材料证据 | 影响 | 建议 |
| --- | --- | --- | --- |
| 队列失败默认不重试 | `defaultJobOptions.attempts: 1` | 瞬时错误会留下失败任务 | 显式重跑或按队列配置重试策略 |
| 上传补偿依赖 Redis | `catch` 第一条是 `queue(FileDelete)` | Redis 不可用时可能残留行与文件 | 增加 outbox、定期对账或手工清理 |
| 向量游标不保严格全序 | `searchSmartV3` 注释明确不加 id 次级键 | 相等距离记录可能跨页跳过 | 对精确性敏感时加次级键并验证索引 |
| `BaseService` 依赖面很宽 | 构造函数注入大量 Repository | 单测 mock 多、边界易被绕过 | 新用例优先按端口拆分依赖 |
| 文档与默认部署有漂移 | 架构文档称两个容器，默认 Compose 只有一个 server | 读者可能误判运行边界 | 以 `IMMICH_WORKERS_INCLUDE/EXCLUDE` 与 Compose 为准 |
| 移动端架构图是目标态 | 文档明确说明当前实现未必完全遵循 | 不能按图推断移动端全部代码 | 具体功能以 `mobile/` 源码与生成客户端为准 |

如果只带走三件事：第一，==请求返回“已接收”与后台处理完成必须分开建模==；第二，==数据库约束负责并发正确性，补偿和对账负责跨资源一致性==；第三，==跨进程协议必须同时有唯一所有权、超时和清理==。这三条比复制 Immich 的目录结构更能迁移到自己的系统。

## 参考来源

### 相关高星 GitHub 仓库

- [taskforcesh/bullmq](https://github.com/taskforcesh/bullmq)：核对 Worker、队列重试、去重和批量入队的真实语义，理解 Immich 作业编排的底层行为。
- [kysely-org/kysely](https://github.com/kysely-org/kysely)：理解类型安全 SQL 构建器如何表达表、列和执行流程，对照 Repository 层的查询组织。
- [supervc-stack/VectorChord](https://github.com/supervc-stack/VectorChord)：了解 PostgreSQL 向量索引、量化与高维向量检索背景，辅助理解 `probes` 与向量索引取舍。
- [fastapi/fastapi](https://github.com/fastapi/fastapi)：核对 FastAPI 的异步与线程池模型，理解 ML 服务为什么把阻塞推理移出事件循环。
- [socketio/socket.io](https://github.com/socketio/socket.io)：核对服务端事件、Redis adapter 与多节点广播的协议边界。

### 相关深度文章与官方资料

- [Immich Architecture](https://docs.immich.app/developer/architecture/)：官方高层架构与目标架构说明，可用于对照源码中的客户端、服务端与 ML 边界。
- [Immich Jobs and workers](https://docs.immich.app/administration/jobs-workers/)：官方 worker 拆分方式与上传后作业顺序说明，包含 `IMMICH_WORKERS_INCLUDE` 与 `IMMICH_WORKERS_EXCLUDE` 示例。
- [BullMQ Workers](https://docs.bullmq.io/guide/workers)：解释 Worker 如何处理任务、成功与失败状态，以及失败任务的重试前提。
- [BullMQ Idempotent jobs](https://docs.bullmq.io/patterns/idempotent-jobs)：说明为什么可重试作业必须按幂等设计，以及拆分复杂作业的理由。
- [Kysely Introduction](https://kysely.dev/docs/intro)：解释类型安全查询构建器的类型推导与 SQL 表达方式。
- [Socket.IO Server API](https://socket.io/docs/v4/server-api/)：核对 `serverSideEmit`、ack、Redis adapter 与多节点广播语义。
- [FastAPI Concurrency and async / await](https://fastapi.tiangolo.com/async/)：解释 async/await 与线程池分别适合 I/O 密集和 CPU 密集任务的边界。
