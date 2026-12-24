---
slug: mlflow-architecture-store-to-trace
title: MLflow 架构深读：从 URI 装配到 Trace 延迟导出
summary: 沿着一次 Run 写入与 Trace 导出，拆解 MLflow 的可替换 Store、元数据与 Artifact 边界、Run 写入门禁、OTLP 整批写入与流式 Fallback 的真实实现。
topics:
- open-source
tags:
- architecture
- agentops
- agents
- ai-governance
- apache-spark
language: zh
status: published
access: free
published_at: 2026-12-24T02:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/mlflow/mlflow
  references:
  - https://deepwiki.com/mlflow/mlflow
  generated_at: 2026-12-24T02:44:48.260Z
---

## 核心结论

MLflow 更像一组可组合的客户端、服务端路由与存储适配器，而不是必须整体部署的单体服务。**装配契约**是把 `tracking URI`、`artifact URI` 和 `trace store URI` 当作边界：同一套 `MlflowClient` 代码可以落到本地 SQL、远端 REST 或插件实现。

==元数据与大文件必须走两条持久化路径==。Backend Store 负责可检索的 Run、Param、Metric 与 Trace 元数据，Artifact Store 负责模型目录、附件和 Trace 数据；两者靠 URI 关联，而不是共享一个事务。

```mermaid
classDiagram
  accTitle: 写侧约束如何避免三类故障
  class N0["Run"]
  class N1["lifecycle_stage"]
  class N2["RunStatus"]
  class N3["参数"]
  class N4["Artifact"]
  class N5["临时文件"]
  class N6["Trace 根 Span"]
  class N7["子 Span"]
  N0 ..> N1 : 由它决定能否写
  N0 ..> N2 : 只记录执行结果
  N0 ..> N3 : 写入后不可改值
  N4 ..> N5 : 先落临时文件
  N5 ..> N4 : 原子替换
  N6 ..> N7 : 结束时等待运行中子Span
```

写侧的关键约束是：`lifecycle_stage` 决定 Run 还能不能写，`RunStatus` 只记录执行结果；参数一旦写入就不可改值；Artifact 必须先落临时文件再原子替换；Trace 根 Span 结束时要等待仍在运行的子 Span。它们共同避免“静默覆盖、半成品可见、迟到 Span 丢失”三类故障。

## 背景

MLflow 最初解决实验追踪，现在已经覆盖模型注册、Projects、Tracing、GenAI Evaluation 与 AI Gateway。官方文档把 SDK、Backend Store、Artifact Store 和 Tracking Server 列为核心组件，并明确本地模式可以让 SDK 直接访问存储。

本文以仓库主分支快照 `e47b8f2` 的 Python 实现为主，沿“记录一次参数、发布一个模型目录、导出一次 Trace”三个动作核对源码；托管 Databricks 服务端的内部部署与权限实现不在 OSS 仓库中，材料未说明的部分不展开。

## 深入分析

下面先给出系统组件与职责边界，再按组件拆解实现，最后用真实调用链和机制图把“为何这样划分”落到可复现的代码上。

## 系统全景

设想一个团队远程记录训练任务：应用通过 HTTP 连接共享的 Tracking Server，写入参数与指标，上传模型目录，同时让 Agent 产生 Trace。

约束是并发的训练进程、跨进程的 HTTP 边界、体积很大的 Artifact、可能跨线程或跨机器到达的 Span，以及共享存储上的多个 Server worker。团队需要的是“写入可追踪、失败可定位、不同存储可以替换”，而不是把所有数据塞进一个数据库。

```mermaid
flowchart TD
  accTitle: MLflow 客户端到服务端与两类存储的组件边界
  subgraph CZ[客户端进程]
    A([训练或Agent应用]):::entry
    B[客户端SDK]:::core
  end
  subgraph SZ[服务端进程]
    D[Tracking路由]:::core
    E[OTLP接收端]:::core
  end
  subgraph PZ[持久化边界]
    F[(元数据存储)]:::store
    G[(Artifact存储)]:::store
  end
  H[模型供应商]:::external
  A --> B
  B -->|HTTP| D
  B -.->|本地直连| F
  B -.->|OTLP| E
  B -.->|直连或代理| G
  D --> F
  D --> G
  D --> H
  E --> F
```

图中的实线是远程 HTTP 主路径，虚线是同一 SDK 可选择的本地直连、OTLP 上报与 Artifact 直连。**进程边界**在客户端、Server、数据库和对象存储之间；Gateway 访问模型供应商是另一个外部边界。Trace 的 attachments 走 Artifact 存储，不和 Span 行混在同一个数据库中。

| 子系统 | 核心组件 | 主要功能与输入输出 | 调用方与接口 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 控制面 | Tracking SDK | 输入 `start_run`、`log_param`，输出 `ActiveRun` 或错误 | 用户代码经 `mlflow` 与 `MlflowClient` | 活动 Run 栈在客户端线程本地 | `mlflow/tracking/fluent.py`、`mlflow/tracking/client.py` |
| 控制面 | Tracking Server | HTTP JSON/Protobuf 经路由转成 Store 调用 | SDK、UI、外部 OTLP 客户端 | 请求上下文、进程级 Store 实例 | `mlflow/server/fastapi_app.py::create_fastapi_app`、`mlflow/server/handlers.py` |
| 控制面 | Backend Store | 持久化 Experiment、Run、Param、Metric 与 Trace 元数据 | Server 或本地 Client 调 `AbstractStore` | 数据库、Run 生命周期、参数唯一约束 | `mlflow/store/tracking/sqlalchemy_store.py::SqlAlchemyStore` |
| 数据面 | Artifact 与 Model | 模型目录与大文件写入本地或对象存储，必要时创建注册版本 | Flavor、`Model.log`、Artifact API | Artifact URI 与对象存储；Registry 只存版本元数据 | `mlflow/models/model.py::Model.log`、`mlflow/store/artifact/` |
| 可观测性 | Tracing 与 OTLP | 接收 SDK Span 或 OTLP 批量 Span，写入 Trace Store 与附件存储 | 装饰器、显式 Span、`POST /v1/traces` | 进程内 Trace 管理器；持久化到 Trace Store | `mlflow/tracing/`、`mlflow/server/otel_api.py` |
| 网关 | AI Gateway | 解析 endpoint，调用 Provider 并返回普通或流式响应 | HTTP 客户端经 Gateway 路由 | Endpoint 配置与调用 Trace | `mlflow/server/gateway_api.py`、`mlflow/gateway/providers/base.py::FallbackProvider` |

与 DeepWiki 的线索相比，这里保留的是可由源码直接核验的六条边界：客户端装配、REST 路由、元数据写入、Artifact 发布、Trace 导出与 Gateway 转发。UI、Evaluation 与 Projects 会作为消费者使用这些接口，本文不逐一展开它们的页面与调度实现。

另一个容易混淆的边界是 `AgentServer`：它是独立应用入口，`/invocations` 由自己的进程处理并回写 Trace，不是 Tracking Server 的 `/invocations`。本文把它与 UI、Evaluation 一样视为下游消费者，不展开其 SSE 实现。

把 Server 和 Store 合并会让 HTTP 层绑定数据库事务，导致本地 SDK 无法绕过 Server，也无法替换对象存储。反之，把 Artifact 塞进关系库会把大文件 I/O 放进元数据事务，放大锁竞争并抬高备份成本。这里的划分不是按目录切分，而是按“谁拥有状态、谁承担失败恢复”切分。

::principle[按状态归属划分边界，而不是按目录划分]

**系统设计与实践**：控制面用 URI 选择 Store，用 Run 上下文把客户端临时状态和持久化状态分开；数据面用独立 Repository 和 Trace 导出器承接大对象与异步写入。

```mermaid
flowchart TD
  accTitle: 对象如何避免半成品引用
  N0["事务性元数据"]
  N1["不可变大对象"]
  N2["URI 与校验信息"]
  N3["对象上传"]
  N4["引用"]
  N5["测试"]
  N0 -->|"分开建模"| N1
  N0 -->|"只保存"| N2
  N3 -->|"先完整写入"| N1
  N1 -->|"再让引用可见"| N4
  N5 -->|"模拟写入一半失败"| N3
  N5 -->|"断言不指向半成品"| N0
```

可迁移做法是：把“事务性元数据”和“不可变大对象”分开建模，元数据只保存 URI 与校验信息；代价是多一次一致性协调，简单替代是单库存储，但会牺牲独立扩容和权限隔离。最小契约是“对象先完整写入，引用再可见”；测试让对象上传在写入一半时失败，断言元数据不会指向半成品。

## 核心组件逐一拆解

### 子系统一：控制面

#### Tracking SDK 与 Run 上下文

用途是把用户代码中的“当前实验、当前 Run”变成可操作的句柄。Fluent API 维护**线程本地的活动 Run 栈**，`MlflowClient` 则提供不依赖隐式上下文的显式接口。

```mermaid
flowchart TD
  accTitle: with start_run 如何创建 Run 并写入终态
  A([进入上下文]):::entry --> B{已有活动Run}:::core
  B -->|是| C[默认拒绝嵌套]:::danger
  B -->|否| D[创建并入栈]:::core
  D --> E[写参数与指标]:::core
  E --> F{退出是否异常}:::warn
  F -->|否| G([FINISHED]):::ok
  F -->|是| H([FAILED]):::danger
```

`start_run(nested=False)` 在已有活动 Run 时直接拒绝，`nested=True` 才会创建父子 Run。

上下文退出时沿用同一个 Run ID 检查栈，正常返回写 `FINISHED`，异常退出写 `FAILED`，并把原异常继续抛出；这块状态由客户端持有，真正落库发生在 `end_run()` 调用 `set_terminated()` 时。

| 用法 | 触发入口 | 示例输入 | 输出或副作用 | 主要失败 |
| --- | --- | --- | --- | --- |
| 隐式上下文 | `mlflow.start_run()`、`mlflow.log_param()` | `experiment_id="0"`、`key="lr"`、`value=0.01` | 返回 `ActiveRun`，压入线程本地栈并写后端 | 已有活动 Run 且 `nested=False`；Store 拒绝写入 |
| 显式客户端 | `MlflowClient.create_run()`、`log_param()` | `run_id`、参数键值 | 返回 `Run` 或完成写入，不改变活动栈 | `run_id` 不存在、Run 已删除或参数冲突 |

```python
# mlflow/tracking/fluent.py 中的 ActiveRun.__exit__，注释为讲解补充
def __exit__(self, exc_type, exc_val, exc_tb):
    active_run_stack = _active_run_stack.get()

    # 按 ID 检查而不是比较对象：工具可能结束同一 Run 后再次恢复它
    if any(r.info.run_id == self.info.run_id for r in active_run_stack):
        status = RunStatus.FINISHED if exc_type is None else RunStatus.FAILED
        end_run(RunStatus.to_string(status))

    # 返回 False 让原异常继续向外传播，不把业务失败吞成成功
    return exc_type is None
```

`end_run()` 会弹出栈顶 Run，再调用 `MlflowClient.set_terminated()`；这意味着写入终态是同步请求，业务代码退出上下文时已经承担了这次 I/O。`nested=True` 的父子关系写入 tag，而不是嵌套事务。

**设计与实践**：把“当前 Run”放在线程本地，把持久化交给显式客户端调用，适合训练脚本与 Notebook。可迁移做法是让上下文管理器只负责进出栈和终态，不偷偷提交业务数据。

代价是异常路径仍要保证 `end_run` 可执行，更简单的替代是显式 `create_run` 与 `set_terminated`。最小契约是“异常必须映射为 FAILED 且原异常不被吞”；边界测试让 `with` 块抛异常，断言重新抛出且后端状态为 FAILED。

#### Tracking Server 的路由分层

用途是同时承载旧 Tracking REST API、UI 与新增的 OTLP、Gateway、Artifact 等原生 ASGI 路由。它解决的是渐进迁移：不重写全部 Flask handler，又让大文件上传和流式协议不必经过 WSGI 缓冲。

```mermaid
flowchart TD
  accTitle: FastAPI 原生路由与 Flask 兼容路由的优先级
  A([HTTP请求]):::entry --> B{命中原生路由}:::core
  B -->|是| C[原生ASGI路由]:::core
  B -->|否| D[Flask兼容路由]:::core
  C --> E[Store工厂]:::core
  D --> E
  E --> F[(SQL或文件)]:::store
```

`create_fastapi_app()` 先把 `otel_router`、`gateway_router`、`artifact_router` 等挂到 FastAPI，再用 `_EfficientWSGIMiddleware` 把 Flask 应用挂到根路径。

路由注册顺序决定了优先级：原生路由先匹配，未命中的请求才落到 Flask；Artifact 上传因此可以直接消费 ASGI 流，而不是被 WSGI 整包缓冲。

| 请求类型 | 命中路径 | 处理方式 | 可见结果 |
| --- | --- | --- | --- |
| OTLP、Gateway、原生 Artifact | FastAPI router | 直接进入 ASGI 处理器，再调用 Store 或 Repository | 不需要把请求体整体读入 WSGI 缓冲 |
| 旧 Tracking REST、UI 及其他端点 | Flask 兜底 | 经 `_EfficientWSGIMiddleware` 进入原 handler | 保持既有 API 与 UI 行为 |

```python
# mlflow/server/fastapi_app.py 中的 create_fastapi_app，节选，注释为讲解补充
fastapi_app.include_router(otel_router, prefix=static_prefix)
fastapi_app.include_router(gateway_router, prefix=static_prefix)
fastapi_app.include_router(assistant_router, prefix=static_prefix)

# 原生 Artifact 路由必须在 Flask 挂载之前注册，否则上传会落入 WSGI 缓冲
fastapi_app.include_router(artifact_router)
if static_prefix:
    fastapi_app.include_router(artifact_router, prefix=static_prefix)

# 根路径必须最后挂载，保证上面注册的 FastAPI 路由先被匹配
fastapi_app.mount("/", _EfficientWSGIMiddleware(flask_app))
```

Server 侧的 `_get_tracking_store()` 用模块级变量缓存 Store 实例，第一次请求才按 URI 构造。多 worker 部署下，每个进程各持有一份缓存；它不是跨请求事务，也不代表多个 worker 共享同一个对象。

**设计与实践**：在旧 WSGI 应用外逐步长出原生 ASGI 路由，适合需要兼容大量旧端点、同时新增流式与大文件能力的服务。可迁移做法是“新增路由显式注册，旧路由兜底挂载”，代价是路由顺序和共享中间件容易出错，更简单的替代是全面重写路由层。

最小契约是“同一路径只能有一个权威处理器”；边界测试分别请求 `/v1/traces` 和旧 Tracking 路径，断言前者不进入 Flask 且响应格式正确。

#### Backend Store 与 Run 写入约束

用途是持久化可查询的小型元数据，并让不同数据库方言共享同一套 Store 合约。`SqlAlchemyStore` 管 Run、Param、Metric、标签与 Trace 元数据，不负责模型权重。

```mermaid
stateDiagram-v2
  accTitle: Run 生命周期阶段如何控制写入
  [*] --> ACTIVE: create_run
  ACTIVE --> ACTIVE: log_param
  ACTIVE --> DELETED: delete_run
  DELETED --> ACTIVE: restore_run
  DELETED --> [*]: gc
```

| 维度 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `ACTIVE` | 创建或恢复 Run | 写入前检查通过 | 写参数、写指标、删除 Run |
| `DELETED` | `delete_run` | 数据仍保留，但写检查拒绝 | `restore_run`、`mlflow gc` |
| `RUNNING` | 创建 Run | 执行状态字段，不是写入闸门 | 记录参数、指标 |
| `FINISHED` / `FAILED` / `KILLED` | `set_terminated` | 表示执行已结束；SQL 写检查不以此拒绝写入 | 仍可按 `ACTIVE` 阶段写入 |

这里必须区分两个字段：`lifecycle_stage` 是软删除与恢复的开关，`RunStatus` 是执行结果。`_check_run_is_active()` 只检查前者。删除 Run 时先改生命周期并写 `deleted_time`，再调用 `on_run_deleted` 钩子；钩子异常只记录日志，不会回滚删除。

```python
# mlflow/store/tracking/sqlalchemy_store.py，节选，注释为讲解补充
def _check_run_is_active(self, run):
    if run.lifecycle_stage != LifecycleStage.ACTIVE:
        raise MlflowException(
            f"The run {run.run_uuid} must be in the 'active' state. Current state is {run.lifecycle_stage}.",
            INVALID_PARAMETER_VALUE,
        )

def delete_run(self, run_id):
    with self.ManagedSessionMaker(read_only=False) as session:
        run = self._get_run(run_uuid=run_id, session=session)
        self._mark_run_deleted(session, run)  # 写 DELETED 与 deleted_time

    # 删除已完成，钩子失败不能把已经提交的软删除回滚
    try:
        self.on_run_deleted(run_id)
    except Exception:
        _logger.exception("Trace store hook failed after run deletion %s.", run_id)

def restore_run(self, run_id):
    with self.ManagedSessionMaker(read_only=False) as session:
        run = self._get_run(run_uuid=run_id, session=session)
        run.lifecycle_stage = LifecycleStage.ACTIVE
        run.deleted_time = None
        session.add(run)
```

```mermaid
flowchart TD
  accTitle: 唯一冲突后如何判定幂等
  N0["log_param()"]
  N1["Run ACTIVE"]
  N2["参数表唯一约束"]
  N3["回滚"]
  N4["比较旧值"]
  N5["幂等"]
  N6["抛参数值错误"]
  N0 -->|"先校验"| N1
  N1 -->|"再插入"| N2
  N2 -->|"唯一冲突"| N3
  N3 -->|"回滚后"| N4
  N4 -->|"值相同视为幂等"| N5
  N4 -->|"值不同抛参数错误"| N6
```

参数写入同样不靠类型系统保证。`log_param()` 先校验 Run 是否 `ACTIVE`，再靠参数表的唯一约束插入；唯一冲突后回滚并比较旧值，值相同视为幂等，值不同抛 `INVALID_PARAMETER_VALUE`。

**设计与实践**：把删除做成可恢复的软状态，把参数做成 append-only，适合需要审计与复现的实验平台。可迁移做法是“状态检查 + 数据库唯一约束 + 冲突后比较”，代价是冲突路径要回滚并重读。

更简单的替代是直接 upsert，但会丢失参数不可篡改的语义。边界测试连续写同一个 key 的原值和新值，断言原值成功、新值被拒绝且旧值仍在。

**子系统的接口与类型**：下面这张类图只表达真实持有、委托与实现关系，不表示运行时每条路径都会实例化所有类。

```mermaid
classDiagram
  accTitle: 客户端依赖 Store 与 Artifact 抽象的类关系
  class MlflowClient {
    +log_param()
    +log_artifact()
  }
  class TrackingServiceClient {
    +store
    +log_param()
  }
  class AbstractStore {
    <<interface>>
    +log_param()
    +log_metric()
  }
  class SqlAlchemyStore {
    +ManagedSessionMaker
    +log_param()
  }
  class RestStore {
    +_call_endpoint()
    +log_param()
  }
  class ArtifactRepositoryRegistry {
    +get_artifact_repository()
  }
  class ArtifactRepository {
    <<interface>>
    +log_artifact()
  }
  class LocalArtifactRepository {
    +_write_to_destination_path()
  }
  MlflowClient *-- TrackingServiceClient
  TrackingServiceClient ..> AbstractStore
  TrackingServiceClient ..> ArtifactRepositoryRegistry
  AbstractStore <|.. SqlAlchemyStore
  AbstractStore <|.. RestStore
  ArtifactRepositoryRegistry ..> ArtifactRepository
  ArtifactRepository <|.. LocalArtifactRepository
```

连线对应 `MlflowClient.__init__` 对 `TrackingServiceClient` 的持有、`TrackingServiceClient.store` 对 `_get_store()` 的委托，以及 Artifact 注册表按 scheme 返回实现。

类型只保证接口方法存在；`RestStore` 是否支持 Span 写入、Artifact 路径是否越界、参数值是否冲突，都必须在运行时检查。

```python
# mlflow/tracking/client.py 中的 MlflowClient.__init__，节选，注释为讲解补充
def __init__(self, tracking_uri=None, registry_uri=None, workspace_store_uri=None):
    final_tracking_uri = utils._resolve_tracking_uri(tracking_uri)
    self._registry_uri = registry_utils._resolve_registry_uri(registry_uri, tracking_uri)

    # 客户端只依赖服务客户端，不在这里直接构造 SQL 或 REST Store
    self._tracking_client = TrackingServiceClient(final_tracking_uri)
    self._tracing_client = TracingClient(final_tracking_uri)
    self._workspace_client = None

    # Registry 与 Workspace 客户端按需构造，避免无配置时启动失败
```

**子系统设计与实践**：用“客户端聚合 + Store 抽象”隔离 URI 差异，适合本地与远程共存的 SDK。可迁移做法是让工厂按地址返回接口，不要返回带数据库方言分支的超大类。

代价是能力差异只能在运行时探测，更简单的替代是每种后端一个客户端类。最小契约是“抽象接口覆盖主操作，能力差异显式报错”；测试传入未知 scheme，断言在构造阶段失败而不是半运行时才发现。

### 子系统二：数据与可观测性

#### Artifact Repository 与模型注册

```mermaid
flowchart TD
  accTitle: Model.log 如何上传并注册版本
  N0["Model.log()"]
  N1["MLmodel"]
  N2["本地目录"]
  N3["Artifact 位置"]
  N4["Registry 版本"]
  N0 -->|"先生成"| N2
  N1 -->|"放入"| N2
  N2 -->|"上传"| N3
  N3 -->|"提供注册名时创建"| N4
```

用途是保存模型目录、数据集和大体积附件，并把“文件在哪里”与“模型版本是什么”分开。`Model.log()` 先生成带 `MLmodel` 的本地目录，再上传到 Logged Model 的 Artifact 位置；提供注册名时才会创建 Registry 版本。

```mermaid
flowchart TD
  accTitle: 模型目录上传与注册版本的两条路径
  A([log_model]):::entry --> B[保存模型目录]:::core
  B --> C[上传Artifact]:::core
  C --> D{需要注册版本}:::core
  C --> H[(Artifact存储)]:::store
  D -->|是| E[创建模型版本]:::core
  E --> F[(模型版本表)]:::store
  D -->|否| G([记录Run输出]):::ok
```

`Model.log()` 生成 `MLmodel` 还是先调用 `client.log_model_artifacts(model.model_id, local_path)`，模型内容才进入 Artifact 存储。

`registered_model_name` 分支再用 `runs:/...` 来源创建版本。Registry 记录的是来源 URI、Run ID 与版本状态，模型文件本身不放进 Registry 数据表。

| 模式 | Artifact URI 形态 | 谁访问对象存储 | 主要失败边界 |
| --- | --- | --- | --- |
| 本地直连 | `file:` 或本地目录 | 客户端进程 | 路径越界、磁盘权限或空间 |
| 代理上传 | `mlflow-artifacts:/...` | Tracking Server 持有存储凭据 | Server 不可用、代理超时、权限集中 |
| 对象存储直连 | `s3://`、`gs://`、`wasbs://` | 客户端与 Server 各自配置凭据 | 客户端缺 SDK、凭证或网络不可达 |

```python
# mlflow/models/model.py 中的 Model.log，节选，注释为讲解补充
# 先生成本地模型目录，再由 Flavor 写入 MLmodel 与模型文件
client.log_model_artifacts(model.model_id, local_path)

if registered_model_name is not None:
    # 版本来源指向 runs URI，Registry 保存的是引用而不是模型二进制
    registered_model = mlflow.tracking._model_registry.fluent._register_model(
        f"runs:/{run_id}/{mlflow_model.artifact_path}",
        registered_model_name,
        await_registration_for=await_registration_for,
        local_model_path=local_path,
    )
```

代理模式把对象存储凭据收口到 Server，但也把 Server 的读取权限变成集中边界。官方文档明确提醒：能访问 Tracking Server 的用户，可能通过代理读到 Server 角色可访问的 Artifact。直连模式少一跳，却要求每个客户端都具备云 SDK 与凭据。

::warning[代理模式把对象存储权限集中到 Server 身份]

**设计与实践**：把模型内容与版本元数据分开，适合多框架模型和独立部署流水线。可迁移做法是注册表只保存不可变对象引用与 lineage，不保存大文件；代价是删除与 GC 要同时协调两个存储，更简单的替代是版本目录内嵌所有文件。

最小契约是“版本创建前 Artifact 已可读”；边界测试让上传成功但注册失败，断言 Artifact 可被 GC 清理且不会出现指向缺失文件的可用版本。

#### Tracing 与 OTLP 接收端

用途是把同步函数、流式生成器和外部 OTel 客户端的 Span 汇聚成 Trace。SDK 路径由 OTel provider、Span Processor、内存 Trace 管理器和 Exporter 组成；外部路径通过 `POST /v1/traces` 进入 FastAPI。

```mermaid
flowchart TD
  accTitle: OTLP 批量 Span 的接收与拒绝边界
  A([OTLP请求]):::entry --> B{实验头有效}:::core
  B -->|否| C([400拒绝]):::danger
  B -->|是| D[解析并转换Span]:::core
  D --> E{整批写入成功}:::warn
  E -->|否| F([整批拒绝]):::danger
  E -->|是| G([返回200]):::ok
```

OTLP 路由要求 `X-Mlflow-Experiment-Id`，可选 `X-Mlflow-Run-Id`。服务端先把 protobuf 或 JSON 的 Span 转成 MLflow `Span`，再对整批调用一次 `log_spans_async()`。

转换失败返回 422，Store 不支持返回 501，写入异常按 HTTP 状态返回。这里没有逐 Span 的成功标志，==一个批次就是一个持久化边界==。

| 用法 | 入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- |
| 装饰器采集 | `@mlflow.trace` | 函数参数、返回值、异常 | 生成 Span，根结束后导出 Trace |
| 显式 Span | `mlflow.start_span()` | 名称、输入、属性、父上下文 | 写入当前 Trace，退出时结束 Span |
| 外部 OTLP | `POST /v1/traces` | OTLP protobuf 或 JSON 批次 | 整批写 Trace Store，返回 OTLP 响应 |

```python
# mlflow/server/otel_api.py 中的 export_traces，节选，注释为讲解补充
# resource 由当前 resource_span.resource 取得，循环这里省略
try:
    mlflow_span = Span.from_otel_proto(
        otel_proto_span, resource=resource, keep_json_string_attributes=True
    )
    all_spans.append(mlflow_span)
except Exception:
    # 任意一个 Span 无法转换就拒绝请求，不把半批数据写进存储
    raise HTTPException(status_code=422, detail="Cannot convert OpenTelemetry span to MLflow span")

if all_spans:
    store = _get_tracking_store()
    try:
        # 整批共用一次调用，失败时调用方看到错误而不是部分成功
        await store.log_spans_async(x_mlflow_experiment_id, all_spans)
    except NotImplementedError:
        raise HTTPException(status_code=501, detail="REST OTLP span logging is not supported")
```

对 SDK 来说，Exporter 可能开启异步队列；`mlflow.flush_trace_async_logging()` 会等待队列刷出。

仅等待用户函数返回，不等于 Trace 已经落库，尤其在使用异步导出或后台批处理器时。需要按 Trace 隔离失败时，调用方应按 Trace 分批发送 OTLP，而不是依赖服务端部分成功。

**设计与实践**：用整批写入换取明确的成功/失败语义，适合把 OTLP 接入作为“要么完整、要么重试”的边界。可迁移做法是让批量接口返回单个结果并让客户端按业务键分批。

代价是失败重试可能放大，更简单的替代是逐条写入但需要幂等键。最小契约是“同一批不会部分可见”；边界测试混合一个合法 Span 和一个坏 Span，断言返回 422 且没有 Span 落库。

#### AI Gateway 与流式 Fallback

用途是把多个模型 Provider 包装成统一的聊天或补全接口，并在首个 Provider 失败时切换备用。`FallbackProvider` 同时处理普通调用与流式调用，但两者的重试边界不同。

```mermaid
flowchart TD
  accTitle: 流式 Fallback 在首个 Chunk 前后的不同处理
  A([流式请求]):::entry --> B[调用当前Provider]:::core
  B --> C{首块已发出}:::core
  C -->|否| D{还有备用}:::warn
  C -->|是| E[直接抛错]:::danger
  D -->|有| F[切换Provider]:::core
  F --> B
  D -->|无| G([返回错误]):::danger
```

普通调用可以在异常后重试到下一个 Provider；流式调用只有在尚未 `yield` 任何 Chunk 时才允许切换。一旦已经向客户端发送部分内容，再重试会把两个 Provider 的输出拼成不完整或损坏的流，因此源码直接重新抛出异常。

| 用法 | 入口 | 允许重试的条件 | 全部失败的后果 |
| --- | --- | --- | --- |
| 普通请求 | `chat()`、`completions()` | Provider 调用抛异常且还有剩余尝试 | 包装为 `AIGatewayException`，保留最后状态码 |
| 流式请求 | `chat_stream()`、`completions_stream()` | 尚未 `yield` 任何 Chunk | 首块前可切换，首块后直接向调用方抛错 |

```python
# mlflow/gateway/providers/base.py 中的 _execute_stream_with_fallback，节选，注释为讲解补充
for attempt, provider in enumerate(self._providers[: self._max_attempts], 1):
    yielded = False
    try:
        stream = await method(*args, **kwargs) if await_result else method(*args, **kwargs)
        async for chunk in stream:
            # 在真正发出第一块时立刻标记，之后的错误不能触发切换
            yielded = True
            yield chunk
        return
    except Exception as e:
        if yielded:
            raise  # 客户端已经收到部分数据，重试会产生混合流
        last_error = e
        if attempt < self._max_attempts:
            continue
        break
```

`_execute_with_fallback` 的普通调用路径会保存最后一个错误，并在所有尝试失败后包装为 `AIGatewayException`；如果最后错误是带状态码的异常，状态码会被保留。流式路径额外维护 `yielded`，这就是“首块之前可重试、首块之后不可重试”的运行时约束。

::warning[首块之后重试会把两个上游输出拼成损坏流]

**设计与实践**：流式代理的重试边界必须晚于“连接建立”、早于“首个 Chunk 发出”，适合会间歇性失败的 Provider。可迁移做法是显式记录是否已经产生下游副作用，再决定能否重试。

```mermaid
sequenceDiagram
  accTitle: 首块后异常能否切换上游
  participant N0 as "客户端"
  participant N1 as "AI Gateway"
  participant N2 as "Provider A"
  participant N3 as "Provider B"
  N0 ->> N1 : 提交请求
  N1 ->> N2 : 转发请求
  N2 ->> N1 : 产出首块
  N1 ->> N0 : 透传首块
  N2 ->> N1 : 随后抛错
  N1 ->> N0 : 返回错误
  N1 ->> N3 : 不切换
```

代价是首块前的探测可能增加延迟，更简单的替代是完全禁用 Fallback。最小契约是“已输出内容后不得切换上游”；边界测试让 Provider A 先产出一块再抛错，断言 Provider B 不被调用且客户端收到错误。

**子系统设计与实践**：Artifact 把大文件变成不可变引用，Tracing 把异步 Span 收敛成按根导出的 Trace，Gateway 把外部模型失败限定在首块之前。

可迁移做法是给每类副作用声明可见性边界；代价是清单、队列与错误记录，简单替代是同步直写。最小契约是“确认前不引用、重试前无下游输出”；边界测试分别覆盖上传中断、迟到 Span 与首块后失败。

## 核心运行链路

下面沿用“团队远程记录一次参数”的示例。客户端已经拿到 `run_id`，调用同步 `log_param`；这条链路覆盖 HTTP 序列化、服务端路由、SQL 写入门禁和失败返回。

```mermaid
sequenceDiagram
  accTitle: 远程 log_param 如何提交并在冲突时失败
  box 客户端进程
    participant C as 客户端
    participant R as RestStore
  end
  box 服务端进程
    participant S as 服务端
    participant Q as SqlAlchemyStore
  end
  participant D as SQL数据库
  C->>R: 提交参数
  R->>S: POST log-param
  S->>Q: 调用log_param
  Q->>D: 校验Run并插入
  alt 写入成功
    D-->>Q: 提交
    Note over Q,D: 提交后结果可见
    Q-->>S: 成功
    S-->>R: 200
    R-->>C: 返回
  else 冲突或已删除
    Q-->>S: MlflowException
    S-->>R: 4xx
    R-->>C: 抛出错误
  end
```

成功路径的提交点是 SQL 事务 commit；`RestStore` 在 HTTP 响应返回前一直同步等待。冲突路径由 SQL Store 识别并回滚，服务端把 `MlflowException` 映射成 4xx，客户端最终收到异常而不是成功结果。参数值在这里被序列化为字符串，`run_id`、`key`、`value` 是跨进程的关键数据。

```python
# mlflow/store/tracking/rest_store.py 中的 RestStore.log_param，注释为讲解补充
def log_param(self, run_id, param):
    # 将实体编码为 protobuf JSON；字段名保持服务端协议约定
    req_body = message_to_json(
        LogParam(run_uuid=run_id, run_id=run_id, key=param.key, value=param.value)
    )
    # 同步等待 HTTP 响应；远端错误会在 _call_endpoint 中映射为异常
    self._call_endpoint(LogParam, req_body)
```

如果使用本地 SQL URI，`RestStore`、Server 和 HTTP 这三段会被跳过，但 `TrackingServiceClient` 仍然调用同一个 `AbstractStore.log_param` 合约。换言之，本地与远程的差异集中在“如何到达 Store”，而不是“参数是否可覆盖”。

## 关键机制与设计取舍

### 机制：URI 作为装配契约

读图目标：看清一个 URI 如何在客户端和 Server 两端选择不同实现，以及哪些能力必须运行时探测。

```mermaid
flowchart TD
  accTitle: Tracking URI 如何选择 Store 与 Artifact 实现
  A([Tracking URI]):::entry --> B{URI scheme}:::core
  B -->|sqlite mysql postgres| C[SQL存储]:::store
  B -->|http https| D[RestStore]:::core
  B -->|file| E[FileStore]:::store
  B -->|mlflow-artifacts| F[代理Artifact]:::core
  C --> G[(数据库)]:::store
  D --> H[共享服务端]:::external
```

`TrackingStoreRegistry.get_store()` 先解析默认 URI 与 Trace Store URI，再按 scheme 从注册表取 builder。`http/https` 返回 `RestStore`，数据库 scheme 返回 `SqlAlchemyStore`，文件 scheme 返回 `FileStore`。

Artifact 的 `mlflow-artifacts` 则由另一个注册表选择 HTTP Repository。这样上层客户端不需要出现 SQL 方言分支，替换存储也不需要改 API。

```python
# mlflow/tracking/_tracking_service/registry.py 中的 TrackingStoreRegistry，节选，注释为讲解补充
def get_store(self, store_uri=None, artifact_uri=None, *, trace_store_uri=None):
    resolved_store_uri = utils._resolve_tracking_uri(store_uri)
    # Trace Store 可独立配置；未配置时回退到同一个 Tracking URI
    resolved_trace_store_uri = resolve_trace_store_uri(trace_store_uri, resolved_store_uri)
    return self._get_store_with_resolved_uri(
        resolved_store_uri, artifact_uri, resolved_trace_store_uri
    )

@lru_cache(maxsize=100)
def _get_store_with_resolved_uri(self, resolved_store_uri, artifact_uri, trace_store_uri):
    with _building_store_lock:
        # 这里省略了把通用注册表异常转换为 Tracking 异常的外层包装
        builder = self.get_store_builder(resolved_store_uri)
        store = builder(store_uri=resolved_store_uri, artifact_uri=artifact_uri)
        registry = _get_trace_store_registry()
        # 只有配置了独立 Trace Store 或插件时才替换默认 trace 后端
        if trace_store_uri != resolved_store_uri or registry.has_plugin(trace_store_uri):
            # 独立 Trace Store 要求宿主 Store 明确声明支持，否则在装配期失败
            if not isinstance(store, AbstractStore) or not store.supports_trace_stores():
                raise MlflowException.invalid_parameter_value(
                    "The selected tracking store does not support trace stores."
                )
            store.attach_trace_store(
                registry.get_store(trace_store_uri, workspace_aware=store.supports_workspaces)
            )
        return store
```

缓存键是解析后的 URI，因此环境变量改变不会污染已解析的请求；代价是同一进程内相同 URI 只会构造一个 Store，测试里修改全局环境时要显式清理缓存。

更关键的是，URI 只能选择实现，不能证明能力：`RestStore.log_spans()` 在不支持的 Server 版本上会抛 `NotImplementedError`，Exporter 再据此把“支持 Span 级写入”降级。

**设计取舍**：把装配信息放在 URI，而不是在每个调用点传后端对象，适合多部署环境共用一个 SDK。代价是错误可能延后到首次操作才暴露，且插件能力不一致；更简单的替代是启动时显式传入 Store 实例。

最小契约是“未知 scheme 在构造时失败、能力缺失在调用时显式报错”；边界测试配置一个不支持 Span 写入的 Store，断言 OTLP 返回 501 而不是静默丢弃。

### 机制：Artifact 原子发布

读图目标：看清一次流式写入如何在失败时清理，并保证读者只看到完整文件。

```mermaid
flowchart TD
  accTitle: Artifact 临时文件到最终路径的发布边界
  A([写入请求]):::entry --> B[创建同目录临时文件]:::core
  B --> C[流式写入内容]:::core
  C --> D{写入成功}:::warn
  D -->|否| E[删除临时文件]:::danger
  D -->|是| F[替换最终文件]:::store
  F --> G([读者只见完整文件]):::ok
```

Local Artifact Repository 不直接打开最终路径写，而是先在目标目录创建 `.artifact.uploading.` 前缀的临时文件，写完后再 `os.replace()`。

临时文件与最终文件在同一目录，替换由文件系统保证原子性；如果 `writer` 抛错，`finally` 会删除临时文件，目标路径保持旧内容或不存在。

```python
# mlflow/store/artifact/local_artifact_repo.py 中的 _write_to_destination_path，节选，注释为讲解补充
temp_fd, temp_path, dest_path = self._create_staging_artifact(artifact_file_name, artifact_path)
published = False
try:
    # 与最终文件同目录，保证 os.replace 不跨文件系统
    temp_file = os.fdopen(temp_fd, "wb")
    temp_fd = None  # 交给文件对象管理，避免 finally 重复关闭
    with temp_file:
        writer(temp_file)
    self._publish_staged_artifact(temp_path, dest_path, finalize_temp_path)
    published = True
finally:
    if temp_fd is not None:
        os.close(temp_fd)
    if not published:
        # 中途失败只清理自己的临时文件，不碰已经存在的目标文件
        self._cleanup_staged_artifact(temp_path)
```

```mermaid
flowchart TD
  accTitle: 发布暂存 Artifact 的调用顺序
  N0["_publish_staged"]
  N1["finalize_temp_path"]
  N2["os.replace()"]
  N0 -->|"可选先执行"| N1
  N1 -->|"随后调用"| N2
  N0 -->|"跳过则直接"| N2
```

`_publish_staged_artifact()` 内部先执行可选的 `finalize_temp_path`（例如复制权限），再 `os.replace()`。

路径校验则在更早的 `_get_destination_artifact_path()` 中完成：`validate_path_within_directory` 阻止 `..` 跳出 Artifact 根目录。这个约束是运行时检查，不是类型保证。

**设计取舍**：用“同目录临时文件 + 原子替换”换取读者可见性，适合模型权重、Parquet 等可能被并发读取的对象。代价是写入期间要占用额外临时空间，更简单的替代是直接覆盖最终文件，但读者可能读到半成品。

最小契约是“最终路径只指向完整内容，失败不残留临时文件”；边界测试让 `writer` 写到一半抛错，断言目标文件不存在且目录中无 `.artifact.uploading.` 残留。

### 机制：迟到子 Span 与根导出

读图目标：看清根 Span 先结束、后台子 Span 后结束时，Exporter 如何避免提前弹出 Trace。

```mermaid
sequenceDiagram
  accTitle: 根Span提前结束时如何等待迟到子Span
  participant A as 应用
  participant P as 处理器
  participant M as 内存Trace
  participant E as 导出器
  participant S as TraceStore
  A->>P: 开始根Span
  P->>M: 注册Trace
  A->>P: 结束根Span
  P->>E: 提交根Span
  E->>M: 检查打开子Span
  alt 仍有子Span
    E->>E: 暂存根Span
  else 全部结束
    E->>M: pop_trace
    E->>S: 写入Trace
  end
  A->>P: 结束后台子Span
  P->>E: 提交子Span
  E->>M: 再次检查
  E->>M: pop_trace
  E->>S: 写入完整Trace
```

`InMemoryTraceManager` 同时保存 `_otel_id_to_mlflow_trace_id` 映射和可变 `LiveSpan` 字典。根 Span 结束时，`MlflowV3SpanExporter` 先检查 `has_open_spans()`。

如果后台线程里的子 Span 还没结束，就把根 Span 放进 `_deferred_root_spans`，等后续子 Span 到达时再导出并 `pop_trace()`。否则映射会先被移除，迟到子 Span 就找不到所属的 MLflow Trace。

```python
# mlflow/tracing/export/mlflow_v3.py 中的 _get_roots_to_export，节选，注释为讲解补充
# 此循环前还会冲刷此前暂存、现在已无打开子 Span 的根 Span
for span in spans:
    if span._parent is not None:
        continue

    # 后台线程还有未结束的子 Span 时，先保存根 Span，不能提前 pop_trace
    if manager.has_open_spans(span.context.trace_id):
        with self._deferred_lock:
            self._deferred_root_spans[span.context.trace_id] = span
        continue

    roots.append(span)
```

`_do_export_trace()` 在真正导出时才 `manager.pop_trace(span.context.trace_id)`，随后异步或同步调用 `_log_trace()`。

异步路径还要经过 Exporter 自己的队列；即使根导出已经排队，进程退出前仍需 `flush_trace_async_logging()`，否则队列中的 Trace 不等于已落库。

**设计取舍**：延迟根导出解决了“主线程先结束、后台任务后完成”的竞态，适合 Agent 工具调用、异步评估和后台批处理。代价是延迟导出集合会占用内存，若子 Span 永不结束可能长期不释放。

```mermaid
stateDiagram-v2
  accTitle: 根 Span 先结束时的导出
  state "根 Span 结束" as N0
  state "Trace 保留" as N1
  state "子 Span 结束" as N2
  state "Trace 移除" as N3
  state "导出父子 Span" as N4
  N0 --> N1 : 子 Span 未结束
  N1 --> N2 : 等待
  N2 --> N3 : 最后 Span 结束
  N3 --> N4 : 最终导出
```

更简单的替代是要求调用方显式等待所有后台任务。最小契约是“Trace 在最后一个 Span 结束后才移除”；边界测试让根 Span 先结束、子 Span 隔一段时间再结束，断言最终导出包含父子两个 Span。

## 实践建议与设计启示

### 最小接入与运行边界

```mermaid
flowchart TD
  accTitle: 从安装 SDK 到启动服务端的最小接入路径
  A([安装mlflow]):::entry --> B[设置追踪地址]:::core
  B --> C{本地还是服务端}:::core
  C -->|本地| D[SQLite与本地目录]:::store
  C -->|服务端| E[启动服务端]:::core
  E --> F[配置后端存储]:::store
  E --> G[配置Artifact存储]:::store
  D --> H([记录Run与Trace]):::ok
  G --> H
```

这条路径只依赖一个 SQL 后端和一个 Artifact 位置，不需要额外配置文件。本地模式把 URI 指向 SQLite 即可；团队模式启动 Server，再让客户端指向 HTTP URI。生产环境把 SQLite 换成 PostgreSQL/MySQL，把 Artifact 换成对象存储时，客户端代码不需要改变。

```bash
# 安装并启动一个最小 Tracking Server
pip install mlflow
mlflow server \
  --backend-store-uri sqlite:///mlflow.db \
  --artifacts-destination /var/lib/mlflow/artifacts \
  --host 0.0.0.0 --port 5000

# 客户端只需改环境变量，不必改业务代码
export MLFLOW_TRACKING_URI=http://127.0.0.1:5000
```

```python
import mlflow

mlflow.set_tracking_uri("http://127.0.0.1:5000")

with mlflow.start_run(run_name="trial-1"):
    mlflow.log_param("lr", 0.01)
    mlflow.log_metric("loss", 0.42)
```

部署时要把客户端进程、Server 进程与存储分开看。下面的部署图把 FastAPI 与 Flask 包在同一个 Server 进程内，SQL 和对象存储则是外部边界；客户端仍可在非代理模式下直连对象存储。

```mermaid
flowchart TD
  accTitle: 客户端服务端与存储的部署边界
  subgraph CZ[客户端进程]
    A[训练或Agent代码]:::entry
  end
  subgraph SZ[服务进程]
    B[ASGI服务]:::core
    C[Flask兼容路由]:::core
  end
  subgraph DZ[持久化]
    D[(SQL数据库)]:::store
    E[(对象存储)]:::store
  end
  F[模型供应商]:::external
  A -->|HTTP或OTLP| B
  B -->|挂载| C
  A -.->|对象直连| E
  B --> D
  B --> E
  B --> F
```

Server 进程是访问 SQL 与对象存储的主路径，但不是唯一路径：本地模式或非代理模式会让客户端直接访问存储。若把 Artifact 权限收口到 Server，需同时接受“Server 身份可读取的 Artifact 都可能被代理用户访问”这一风险。

FileStore 当前默认要求显式设置 `MLFLOW_ALLOW_FILE_STORE=true`，新部署应优先使用 SQL 后端；Workspaces 也要求 SQL 后端。

### 选型与排障

选型先看是否需要统一入口和访问控制，再看 Artifact 的访问路径。下面的决策图只表达主分支，不覆盖多租户、跨区域复制等部署细节。

```mermaid
flowchart TD
  accTitle: 本地开发与共享服务的选型主分支
  A([是否需要团队共享]):::entry --> B{统一入口与权限}:::core
  B -->|是| C[共享服务端]:::ok
  B -->|否| D[本地SQLite]:::ok
  C --> E{Artifact访问方式}:::core
  E -->|集中代理| F[代理Artifact]:::store
  E -->|客户端直连| G[S3或GCS]:::store
```

排障时先分清“写入未发生”和“读取时机不对”。Trace 不出现时，先刷异步队列；再检查服务端是否支持 Span 写入，最后核对实验 ID、Workspace 与凭据。下面的图把症状和下一步检查分开，避免把网络错误误判成 Trace 丢失。

```mermaid
flowchart TD
  accTitle: Trace 不可见时的排查路径
  A([Trace未出现]):::entry --> B{flush后可见}:::core
  B -->|是| C[异步队列尚未刷出]:::warn
  B -->|否| D{服务端支持Span写入}:::core
  D -->|否| E[升级服务端或改用SQL]:::danger
  D -->|是| F{实验与Workspace匹配}:::core
  F -->|不匹配| G[修正请求头]:::danger
  F -->|匹配| H[检查凭证与写入日志]:::warn
```

`mlflow.flush_trace_async_logging()` 可以验证异步队列假设；如果刷新后仍不可见，优先看 OTLP 是否返回 501/422、SDK 是否连接到正确实验，而不是先怀疑 Span 内容。参数写入报 `INVALID_PARAMETER_VALUE` 时，检查是否试图改变已有 key 的值，而不是重试覆盖。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 存储后端可替换，但能力不一致 | 地址驱动装配，能力缺失显式报错 | 增加能力探测缓存与版本协商，不要把 501 当通用失败 | 用不支持 Span 写入的后端调用 OTLP，断言 501 且不丢队列 |
| 元数据小、Artifact 大 | 元数据只保存不可变对象引用 | 对象存储无事务，需要预上传、校验和延迟引用可见 | 上传成功但注册失败，断言无可用版本且对象可 GC |
| Run 可软删除、可恢复 | 生命周期阶段与执行结果分开建模 | 若业务要求终止后不可写，要在应用层显式加状态检查 | 删除后写入被拒，恢复后可写；FINISHED 仍可写的行为有源码依据 |
| 根 Span 可能晚于子 Span 结束 | 不提前移除 Trace 映射，延迟到最后一个 Span | 增加延迟超时，避免后台任务永久挂起导致内存滞留 | 根先结束、子后结束，断言最终 Trace 仍包含两个 Span |
| 流式响应可能中途失败 | 记录是否已产生下游副作用，再决定重试 | 非流式调用可重试，但写入类操作需要幂等键 | Provider 发出首块后抛错，断言不切换备用 Provider |

```mermaid
flowchart TD
  accTitle: 规模变化时保留什么补什么
  N0["可见性与责任边界"]
  N1["吞吐优化"]
  N2["三条最小契约"]
  N3["并发写入/后台任务/大文件"]
  N4["补对应边界测试"]
  N0 -->|"先写清再优化"| N1
  N0 -->|"小规模只保留"| N2
  N2 -->|"一旦引入"| N3
  N3 -->|"补齐测试"| N4
```

这些做法共同的出发点是：**先把可见性和责任边界写清楚，再优化吞吐**。当系统规模较小，可以省略异步队列、代理 Artifact 或 Fallback，只保留“URI 选实现、失败显式返回、对象完整后再引用”三条最小契约；一旦引入并发写入、后台任务或大文件，就应把对应的边界测试补上。

## 参考来源

### 相关高星 GitHub 仓库

- [open-telemetry/opentelemetry-collector](https://github.com/open-telemetry/opentelemetry-collector)：对照理解 OTLP 的接收、处理与导出边界，以及 Collector 如何解耦采集端和存储端。
- [open-telemetry/opentelemetry-python](https://github.com/open-telemetry/opentelemetry-python)：核对 Span Processor、上下文传播与 SDK 的实现方式，帮助理解 MLflow Tracing 的 OTel 基础。
- [BerriAI/litellm](https://github.com/BerriAI/litellm)：作为另一类 AI Gateway 实现，对照多 Provider 路由、fallback 与统一 OpenAI 兼容接口的设计取舍。

### 相关深度文章与官方资料

- [MLflow Architecture Overview](https://mlflow.org/docs/latest/self-hosting/architecture/overview)：确认 SDK、Backend Store、Artifact Store 与 Tracking Server 的官方职责划分和本地/远程部署模式。
- [MLflow Artifact Stores](https://mlflow.org/docs/latest/self-hosting/architecture/artifact-store)：核对代理访问的凭证边界、支持的对象存储以及删除后的 GC 行为。
- [MLflow OpenTelemetry Integration](https://mlflow.org/docs/latest/genai/tracing/opentelemetry)：说明 `/v1/traces` 的接入方式与 MLflow Tracing 对 OTel 的兼容范围。
- [OTLP Specification](https://opentelemetry.io/docs/specs/otlp/)：核对 OTLP/HTTP 的请求、响应、错误码与部分成功语义，比较 MLflow 整批写入的取舍。
