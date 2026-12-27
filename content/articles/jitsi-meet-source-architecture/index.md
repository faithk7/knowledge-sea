---
slug: jitsi-meet-source-architecture
title: Jitsi Meet 源码导读：WebRTC 会议客户端的 Redux 编排与恢复边界
summary: 从 app.js 到 lib-jitsi-meet：拆解 Jitsi Meet 的连接、会议、轨道与 iframe API 分层，解释 SDK 事件桥接、可取消轨道创建、单次重协商替换与有界失败恢复。
topics:
- open-source
tags:
- architecture
- runtime
- state-machine
- react
- protocol
language: zh
status: published
access: free
published_at: 2026-12-27
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/jitsi/jitsi-meet
  references:
  - https://deepwiki.com/jitsi/jitsi-meet
  generated_at: 2026-12-27T08:39:30.967Z
---

## 核心结论

- **仓库边界**：`jitsi/jitsi-meet` 是 Web 与 React Native 客户端，不是完整的会议后端；信令、控制面与媒体转发由 `lib-jitsi-meet`、Prosody、Jicofo、JVB 等协作完成。
- **一条主链路**：UI 或嵌入 API 派发 action，中间件执行副作用，reducer 更新 **Redux 投影**，React 再订阅渲染；SDK 事件通过监听器反向变回 action。
- **两个真实入口**：Web 端会议创建仍由 `conference.js` 的 `_createRoom` 负责；Native 端才在 `typeof APP === 'undefined'` 时由 `_connectionEstablished` 派发 `createConference()`。
- **轨道创建是可取消的乐观流程**：`createLocalTracksA` 先写入只有 `gumProcess` 的 **pending stub**，采集完成后再替换为带 `jitsiTrack` 的轨道；==采集完成前 UI 只能读到 pending stub==，取消依赖协作标志与 settle 后释放。
- **恢复是有边界的**：满员时最多尝试一次 visitor 重连；分片变更先重载配置再重连，配置加载失败则回退当前配置；时间限制与不可恢复错误不重试。
- **嵌入 API 是带作用域的 postMessage 总线**：命令与事件走 `event` 通道，需要返回值的查询走 `request` 通道；是否启用由 `API_ID` 或 URL 中的 JWT 启发式决定。

## 背景

> 本文基于 `jitsi/jitsi-meet` 当前默认分支 commit `9ebd383` 的源码与配置；所有源码路径均相对仓库根目录，外部资料已在文末列出。

Jitsi Meet 的典型使用方式是“浏览器打开一个房间”或“把会议 iframe 嵌入页面”。用户看到界面与音视频，开发者面对的却是三层异步：浏览器设备权限与采集、XMPP/WebRTC 信令、服务端媒体转发。任何一层都可能延迟、失败或被新会话取代。

本仓库把最不稳定的一层交给 `lib-jitsi-meet`，把应用层的协调、状态投影和失败策略留在客户端。`package.json` 把 `lib-jitsi-meet` 固定为 release tarball（当前为 `v2289.0.0+5bb26c94`）。

这意味着客户端源码调用的 SDK API 受这个 pin 约束；上游合并的新能力不会自动进入当前构建。仓库维护文档也提醒：排查“功能没有效果”时，先检查 pin 与部署 bundle，而不是只看上游源码。

```mermaid
classDiagram
  accTitle: 服务端边界与连接配置范围
  class N0["服务端"]
  class N1["config.js"]
  class N2["连接字段"]
  class N3["Prosody"]
  class N4["Jicofo"]
  class N5["JVB"]
  class N6["客户端可见层面"]
  N1 ..> N2 : 包含 hosts.domain 等
  N6 ..> N0 : 仅讨论可见调用与事件
  N6 ..> N1 : 讨论连接配置
  N0 ..> N3 : 内部划分不在本仓库
  N0 ..> N4 : 内部划分不在本仓库
  N0 ..> N5 : 内部划分不在本仓库
```

服务端是另一个边界。`config.js` 中与连接相关的字段包括 `hosts.domain`、`hosts.muc`、`bosh`、`websocket` 等；Prosody、Jicofo、JVB 的内部进程划分、数据库 schema、录制落盘与故障转移策略不在本仓库，材料未说明。本文只在客户端可见的调用、配置与事件层面讨论它们。

本文把公开的架构线索与 DeepWiki 检索结果当作入口，再用当前 commit 的源码、配置与官方文档逐条核对；未核对的服务端细节明确标注为材料未说明。

## 深入分析

下面按“系统全景 → 核心组件 → 运行链路 → 关键机制”的顺序展开；每个机制先给图再解释，源码片段标注路径与符号，服务端未核对的细节标注为材料未说明。

## 系统全景

先看一个贯穿全文的用例：开发者在宿主页面用 `JitsiMeetExternalAPI` 嵌入会议，用户点击加入，浏览器申请麦克风和摄像头，客户端通过 XMPP 信令加入房间，媒体经 JVB 转发。

会议中途可能遇到房间满员、分片变更或时间限制。约束是：设备采集异步且可被取消，信令可能中断，房间容量由服务端决定，iframe 与宿主页面只能通过跨域消息通信。

### 客户端分层与依赖方向

读图目标：先分清谁发起动作、谁持有状态、谁直接接触 SDK。

```mermaid
flowchart TD
  accTitle: 浏览器客户端的分层组件与依赖方向
  subgraph UI[交互层]
    React[React 界面]:::entry
    API[嵌入 API 网关]:::entry
  end
  subgraph Core[编排层]
    Actions[动作与中间件]:::core
    Conf[会议协调层]:::core
    Tracks[轨道控制器]:::core
  end
  subgraph State[状态与依赖]
    Store[(Redux 状态树)]:::store
    SDK[会议 SDK]:::external
  end
  React -->|dispatch| Actions
  API -->|dispatch| Actions
  Actions --> Store
  Actions --> Conf
  Actions --> Tracks
  Conf --> SDK
  Tracks --> SDK
  SDK -.->|事件回流| Actions
  Store -.->|订阅渲染| React
```

上图的依赖方向是单向的：交互层只派发 action，不直接持有 `JitsiConference` 或 `JitsiTrack`；动作与中间件、会议协调层（含 Web 的 `conference.js`）是同时接触 Redux 与 SDK 的编排边界；会议协调层和轨道控制器分别把 SDK 的连接/房间能力与设备采集能力包装成 action。SDK 事件沿虚线回到动作层，再由 reducer 投影成状态，因此 React 看到的是可序列化或可比较的状态切片，而不是直接操作 WebRTC 对象。

| 子系统 | 组件与主要功能 | 调用方、输入与输出 | 依赖与接口 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 入口与兼容层 | `app.js`、`modules/UI`：装载 React、尽早初始化本地存储与 Olm、暴露全局 `APP`；Web 端由 `conference.js` 作为旧协调器接收 `APP.conference` 调用 | 浏览器加载页面；输入 URL、运行时配置、设备；输出 `APP` 对象、会议对象与 UI | 依赖 `react`、`modules/API`、`lib-jitsi-meet`；接口 `APP.conference.init/startConference/joinRoom/_createRoom` | 模块级 `room` 与 `window.APP` 引用 | `app.js`、`conference.js`、`modules/UI` |
| 状态与副作用 | `ReducerRegistry`、`MiddlewareRegistry`、各 feature 的 action/reducer/middleware | UI 与监听器 dispatch；输入 action；输出新状态与副作用 | Redux `combineReducers/applyMiddleware`；feature 独立注册 | `features/base/*` 等状态切片 | `react/features/base/redux/ReducerRegistry.ts`、`MiddlewareRegistry.ts` |
| 连接 | `base/connection`：从配置构造选项、创建 `JitsiConnection`、监听连接事件、断开连接 | `connect()` 或会议层调用；输入 `id/password/JWT/config`；输出连接 Promise 与 `CONNECTION_*` action | 依赖 `lib-jitsi-meet`、`base/config`、`base/jwt`；接口 `connect`、`_connectInternal`、`disconnect` | `features/base/connection` 的 `connection/connecting/error/preferVisitor` | `react/features/base/connection/actions.any.ts`、`reducer.ts` |
| 会议 | `base/conference` 与 `conference.js`：创建/加入/离开会议、SDK 事件适配、失败分类与恢复 | Web 由 `conference.js._createRoom`；Native 由 `_connectionEstablished` 派发 `createConference()`；输入 room/password/options；输出 `CONFERENCE_*` action 与会议对象 | 依赖 `JitsiConnection.initJitsiConference`、`JitsiConference.join/leave/on`；接口 `createConference`、`_addConferenceListeners`、`_conferenceFailed` | `features/base/conference` 的 `conference/joining/leaving/error` 等 | `react/features/base/conference/*`、`conference.js` |
| 轨道 | `base/tracks`：本地/远端轨道状态、采集、替换、销毁、事件监听 | `conference.js` 或 `createDesiredLocalTracks` 调用；输入设备与约束；输出 `JitsiTrack`、`TRACK_*` action 与媒体轨道 | 依赖 `JitsiMeetJS.createLocalTracks`、`conference.addTrack/removeTrack/replaceTrack`；接口 `createLocalTracksA`、`trackAdded`、`replaceLocalTrack` | `features/base/tracks` 的 `ITrack[]`，包含 pending stub | `react/features/base/tracks/actions.any.ts`、`functions.web.ts`、`reducer.ts` |
| 嵌入 API | `modules/API`、`modules/transport`、`react/features/external-api`：postMessage 命令、事件与请求 | 宿主页面调用 `JitsiMeetExternalAPI.executeCommand/addListener`；输入命令名与参数；输出事件与请求响应 | 依赖 `@jitsi/js-utils/transport`、`external_api.js` UMD bundle；接口 `executeCommand`、`on/request`、`_sendEvent` | 单例 `_enabled`；宿主侧 `_participants/_transport` | `modules/API/API.js`、`modules/API/external/external_api.js`、`modules/transport/index.js` |
| SDK 与后端边界 | `lib-jitsi-meet`、Prosody、Jicofo、JVB、TURN/STUN：信令、控制面、媒体转发与中继 | 客户端连接与媒体；具体协议交换与服务端状态由各自项目实现 | `package.json` 固定 SDK tarball；`config.js` 的 `hosts/bosh/websocket` | 服务端状态不在本仓库，材料未说明其持久化与内部状态机 | `package.json`、`config.js`、`resources/update-ljm.sh` |

### 运行边界与部署组件

读图目标：把浏览器内组件放回真实网络边界，区分静态资源、信令、媒体和中继。

```mermaid
flowchart TD
  accTitle: 会议运行时的进程与网络边界
  subgraph Browser[浏览器]
    Embed[宿主页面]:::entry
    App[会议 iframe]:::entry
  end
  subgraph Edge[接入层]
    Nginx[反向代理]:::core
  end
  subgraph Backend[会议后端]
    Prosody[Prosody XMPP]:::external
    Jicofo[Jicofo 控制面]:::external
    JVB[JVB 媒体转发]:::external
  end
  TURN[TURN 中继]:::external
  Embed -->|加载脚本| App
  App -->|静态资源与信令| Nginx
  Nginx -->|XMPP 代理| Prosody
  App -->|WebRTC 媒体| JVB
  App -.->|ICE 中继| TURN
  Prosody --> Jicofo
  Jicofo -->|COLIBRI| JVB
```

这张部署图只表达客户端可见的边界：宿主页面加载 `external_api.js` 后创建会议 iframe；iframe 里的应用通过反向代理获取静态资源并把 XMPP 信令交给 Prosody；媒体不经过反向代理，而是由浏览器经 WebRTC 直达 JVB，只有 ICE 直连失败时才走 TURN 中继。Prosody 负责 XMPP 信令，Jicofo 通过 COLIBRI 控制 JVB 的资源分配。服务端各进程的内部状态机与具体 stanza 交换不在本仓库，材料未说明。

- 连接与会议分开：连接随网络与鉴权变化，会议随房间与参与者变化；合并后重连时旧连接事件可能覆盖新会议。
- 会议与轨道分开：轨道随设备权限与用户操作变化；合并后 `getUserMedia` 的 pending 状态会污染房间状态。
- 应用与 iframe API 分开：宿主只看到命令/事件协议；合并后内部 action 会变成宿主契约，升级一个命令就可能破坏旧页面。

## 核心组件逐一拆解

下面的拆解按子系统分组。每个组件先说明职责边界与主要用法，再给出类型关系、状态图或时序图、源码证据和「设计与实践」；每个子系统末尾再给一次跨组件的收束。所有源码引用以仓库当前 commit `9ebd383` 为准。

### 类型契约：SDK 对象与 Redux 投影

读图目标：看清哪些类型是真实 SDK 对象，哪些只是 Redux 中保存的引用，以及类型系统与运行时检查各自守住了什么。

```mermaid
classDiagram
  accTitle: SDK 对象与 Redux 状态的引用关系
  class IConnectionState {
    +connection
    +connecting
    +error
    +preferVisitor
  }
  class IConferenceState {
    +conference
    +joining
    +leaving
    +error
  }
  class ITrack {
    +jitsiTrack
    +gumProcess
    +local
    +mediaType
    +muted
  }
  class JitsiConnection {
    +connect()
    +disconnect()
    +initJitsiConference()
    +addEventListener()
  }
  class JitsiConference {
    +join()
    +leave()
    +on()
    +addTrack()
    +replaceTrack()
    +getLocalTracks()
  }
  class JitsiTrack {
    +dispose()
    +isMuted()
    +addCancellableListener()
  }
  IConnectionState ..> JitsiConnection : 持有引用
  IConferenceState ..> JitsiConference : 持有引用
  ITrack ..> JitsiTrack : 包装引用
  JitsiConnection ..> JitsiConference : 创建
  JitsiConference ..> JitsiTrack : 管理轨道
```

图中 `JitsiConnection`、`JitsiConference`、`JitsiTrack` 来自 `lib-jitsi-meet`，`IConnectionState`、`IConferenceState`、`ITrack` 来自本仓库的 reducer/types。关键连线对应：`JitsiConnection.initJitsiConference` 创建会议对象，`JitsiConference.addTrack/replaceTrack/getLocalTracks` 管理轨道，`IConnectionState.connection` 与 `IConferenceState.conference` 保存的是同一批对象的引用，而不是副本。类型只保证字段形状与可空性；==对象是否仍属于当前会话、轨道是否已经就绪，靠运行时身份比较与显式检查==。

- `IConnectionState` 与 `IConferenceState` 的 `connection`、`conference` 允许 `undefined`，reducer 用 `connection_ !== connection`、`conference_ !== conference` 拒绝旧实例的迟到事件。
- `ITrack.jitsiTrack` 声明为 `any`，类型系统并不保证它在 pending 阶段存在；`gumProcess` 也是可选的。调用方必须用 `getLocalTrack(..., includePending)` 或 `if (track.jitsiTrack)` 判断。
- `JitsiTrack` 的 `addCancellableListener` 返回 remover，应用把它记录在 `WeakMap` 中，只撤销自己注册的监听器；这与类型无关，是所有权约束。

### 入口与状态基础设施

这一组负责“应用怎么起来”和“feature 怎么接入运行时”。入口层处理加载顺序与全局兼容对象，Redux 注册表处理模块装配；两者共同保证后续的连接、会议、轨道和 API 能在不互相 import 的情况下接入同一条 dispatch 链。

#### Web 入口与兼容层

用途是给 Web 应用一个确定的启动顺序，并在 React 应用挂载前暴露旧模块需要的全局对象。它解决的是迁移期的兼容问题：Web 端仍有 `conference.js`、`modules/UI` 等 legacy 模块，React 应用需要和它们共享同一个 `APP` 引用。

读图目标：理解为什么 `app.js` 的 import 顺序不能被随意调整。

```mermaid
flowchart TD
  accTitle: Web 页面从 URL 到嵌入 API 就绪的启动顺序
  A([加载房间 URL]):::entry --> B[初始化存储与 Olm]:::core
  B --> C[装配全局 APP]:::core
  C --> D[加载 React 应用]:::core
  D --> E[API 检查启用条件]:::core
  E -->|已启用| F[发送 ready 事件]:::ok
  E -->|未启用| G[跳过嵌入 API]:::warn
```

`app.js` 先导入 `jitsi-local-storage/setup`，再导入 `conference`、`API`、`UI` 与翻译模块，随后把四个对象挂到 `window.APP`，最后才 `import './react'`。这个顺序是启动契约：本地存储必须在使用前完成 setup，且依赖 `window.location` 仍保留 URL 参数；React 挂载后，`appWillMount` 才调用 `APP.API.init()`，后者检查 `API_ID` 或 URL 中的 JWT，决定是否发送 `ready`。Olm 初始化失败时删除 `window.Olm` 并继续启动，结果是 E2EE 被禁用而不是页面卡死。

`app.js` 节选（注释为讲解补充）：

```js
// 必须在任何存储读取之前完成 setup，且此时 window.location 仍保留 URL 参数
import './react/features/base/jitsi-local-storage/setup';
import conference from './conference';
import API from './modules/API';
import UI from './modules/UI/UI';
import translation from './modules/translation/translation';

// E2EE 依赖 Olm；初始化失败就删除全局引用，让后续功能按“不支持 E2EE”降级
if (window.Olm) {
    window.Olm.init().catch(e => {
        console.error('Failed to initialize Olm, E2EE will be disabled', e);
        delete window.Olm;
    });
}

// 旧模块通过全局 APP 取 store、conference 和 API；这是迁移期的兼容缝
window.APP = {
    API,
    conference,
    translation,
    UI
};

// React 应用最后加载；BaseApp 挂载后 dispatch(appWillMount) 才会触发 API.init
import './react';
```

主要用法与可观察结果：

| 用法 | 触发条件 | 入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- | --- |
| 直接打开会议页 | 浏览器访问 `https://host/room` | `app.js` → `react/index.web.js` | URL、运行时 `config.js`、浏览器能力 | `window.APP` 可用，React 挂载，随后按配置连接会议 |
| iframe 嵌入 | 宿主创建带 `#jitsi_meet_external_api_id=0` 的 iframe | `external_api.js` → iframe 内 `app.js` | 嵌入 URL、`roomName`、`configOverwrite` | API 启用后向宿主发送 `ready`，之后可执行命令 |
| 自定义 fork | 构建时存在 `custom.js` | `app.js` 末尾 eager import | 站点自定义逻辑 | 在应用启动后执行，不改动主启动顺序 |

**设计与实践**

- 核心设计是“显式启动顺序 + 全局兼容壳”，让 legacy 模块与 React 共享同一个应用对象；代价是 `window.APP` 形成隐式依赖，测试与复用需要先搭好全局环境。
- 不变量：环境初始化早于 UI，`window.APP` 在 React 挂载前可用；防止的故障是存储未初始化导致 iframe 读取失败，以及 Olm 初始化失败阻塞整个启动。
- 可迁移实践：把不可逆的环境初始化（存储、加密库、配置）放在 UI 之前，并把“是否启用嵌入 API”做成显式门卫，而不是让消息监听器无条件注册。适用条件是存在多个入口或新旧框架并存；更简单的替代是单一入口函数加依赖注入；最小契约是 UI 挂载前环境对象已可用；边界测试可验证：iframe 中收到 `ready`，未加入会议时 `getConnectionStats` 被拒绝为 `Conference is not defined`（E2E 用例见 `tests/specs/iframe/requests.spec.ts`）。

#### Redux 注册表与中间件总线

```mermaid
classDiagram
  accTitle: 各功能如何注册并共享 store
  class N0["feature"]
  class N1["reducer"]
  class N2["middleware"]
  class N3["ReducerRegistry"]
  class N4["MiddlewareRegistry"]
  class N5["store"]
  N0 ..> N3 : 注册 reducer
  N0 ..> N4 : 注册 middleware
  N3 ..> N1 : 按切片名收集 reducer
  N4 ..> N2 : 按注册顺序收集 middleware
  N3 ..> N5 : 创建时合并
  N4 ..> N5 : 创建时合并
```

用途是让每个 feature 独立注册 reducer 与 middleware，避免互相 import。`ReducerRegistry` 按切片名收集 reducer，`MiddlewareRegistry` 按注册顺序收集 middleware，store 创建时合并；80 多个 feature 因此共享一个 store，同时保持目录级边界。

读图目标：理解 action 为什么先经过中间件，再进入 reducer，以及 feature 注册发生在什么时机。

```mermaid
flowchart TD
  accTitle: 动作在 Redux 运行时中的流向
  A([dispatch action]):::entry --> B[中间件链]:::core
  B --> C[Reducer 纯函数]:::core
  C --> D[(Redux 状态树)]:::store
  D --> E[React 选择器]:::core
  F[feature 注册表]:::core -.-> B
  F -.-> C
```

feature 在模块加载时调用 `ReducerRegistry.register(name, reducer)` 与 `MiddlewareRegistry.register(middleware)`，此时只是把函数放进数组或字典，==注册必须早于 store 创建==。dispatch 时，中间件链先执行：它可以读取 `getState()`、调用 SDK、异步等待，或 dispatch 新的 action；随后 reducer 根据 action 计算新状态。reducer 保持纯函数，`assign`/`set` 用 copy-on-write 避免无变化时产生新引用，React 选择器因此可以用引用比较决定是否重渲染。

`ReducerRegistry.ts` 与 `MiddlewareRegistry.ts` 节选（注释为讲解补充）：

```ts
// 每个 feature 以状态切片名为键注册；重复注册会覆盖前一个 reducer
class ReducerRegistry {
    register<S>(name: string, reducer: Reducer<S, any>) {
        this._elements[name] = reducer;
    }
    combineReducers(additional: NameReducerMap<any> = {}) {
        return combineReducers({ ...this._elements, ...additional });
    }
}

// middleware 按注册顺序进入 applyMiddleware；后注册的 middleware 在链的更内层
class MiddlewareRegistry {
    register(middleware: Middleware<any, IReduxState, IStore['dispatch']>) {
        this._elements.push(middleware);
    }
    applyMiddleware(...additional: Array<Middleware<any, any>>) {
        return applyMiddleware(...this._elements, ...additional);
    }
}
```

主要用法与差异：

| 用法 | 注册/调用入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 注册 reducer | `ReducerRegistry.register('features/base/tracks', reducer)` | 切片名、纯函数 | 该切片进入全局 state | 同一切片重复注册时后者覆盖前者，材料未说明有冲突检测 |
| 注册 middleware | `MiddlewareRegistry.register(store => next => action => …)` | store、next、action | 可异步调用 SDK、dispatch 新 action | 中间件抛错会中断本次 dispatch；源码没有统一捕获，需各 feature 自己处理 |
| 注册 selector 监听 | `StateListenerRegistry.register(selector, listener)` | 选择器、监听器 | 选中值变化时执行副作用 | 单个监听器异常被捕获并记录日志，不阻塞其他监听器 |

**设计与实践**

- 核心设计是“注册表 + 单向数据流”：feature 只依赖公共 registry，不依赖彼此的 action 创建者；代价是全局 action 命名空间与 middleware 顺序成为隐式契约。
- 不变量：reducer 纯函数、注册先于 store 创建；防止的故障是 feature 循环依赖，以及无变化状态触发无谓重渲染。
- 可迁移实践：在模块装配阶段注册纯 reducer 与副作用 middleware，把跨模块协作收敛到 action；适用条件是模块多、需要独立加载；更简单的替代是单一 reducer 与显式函数调用；最小契约是 reducer 纯、middleware 不直接改 state、注册早于 store 创建；边界测试可验证：两个 reducer 注册到不同切片后，`combineReducers` 的结果同时包含两个键，且未知 action 保持原状态引用。

**设计与实践（子系统）：入口与状态基础设施**

- 分工：入口层固定启动顺序与全局兼容对象，注册表负责把 feature 装配进 Redux；两者共同保证“旧模块能拿到 APP、新模块能独立注册状态与副作用”。
- 设计理念：承认迁移期存在两套代码，先用显式顺序和全局壳降低接入成本，再用注册表把新代码的边界收紧。
- 可迁移实践：把“环境初始化”和“状态注册”拆成两个阶段，前者先于 UI，后者先于 store 创建。适用条件是系统存在 legacy 入口或插件式 feature；代价是启动顺序成为隐式契约；更简单的替代是显式依赖注入与工厂函数；最小实现要保留“注册先于 store 创建”和“reducer 纯函数”两条契约；边界测试可验证：iframe 中加载页面后收到 `ready`，未加入会议时 `getConnectionStats` 被明确拒绝为 `Conference is not defined`。

### 连接与会议子系统

这一组负责“信令连接怎么建立”和“房间会话怎么开始、结束与恢复”。连接对象只关心 XMPP 连接与鉴权；会议对象关心房间、参与者、轨道协商与失败语义。把两者分开，重连或换 shard 时可以替换连接对象，而不必把房间状态和媒体状态一起重建。

#### 连接控制器

用途是把 Redux 中的配置、房间名与访客偏好转成 `JitsiConnection` 构造选项，建立连接，并把 SDK 的连接事件映射成 action。它不创建会议，也不管理轨道；连接 Promise 的 resolve/reject 是调用方判断“能否继续创建会议”的同步边界。

读图目标：理解一次 `connect()` 的调用、返回与事件映射。

```mermaid
sequenceDiagram
  accTitle: 连接动作如何创建并接管 JitsiConnection
  participant Caller as 调用方
  participant Conn as 连接动作
  participant SDK as JitsiConnection
  participant Store as Redux Store
  Caller->>Conn: connect id password
  Conn->>Conn: constructOptions state
  Conn->>SDK: 创建连接实例
  Conn->>Store: CONNECTION_WILL_CONNECT
  Conn->>SDK: 注册监听并 connect
  alt 建立成功
    SDK-->>Conn: CONNECTION_ESTABLISHED
    Conn->>Store: CONNECTION_ESTABLISHED
    Conn-->>Caller: resolve connection
  else 建立失败
    SDK-->>Conn: CONNECTION_FAILED
    Conn->>Store: CONNECTION_FAILED
    Conn-->>Caller: reject err
  end
```

`constructOptions` 先 `cloneDeep` 配置，避免修改 Redux 中的对象；随后按 `preferBosh` 决定是否丢弃 `websocket`，并把房间名追加到 `serviceUrl`、`websocketKeepAliveUrl` 与 `conferenceRequestUrl`。`_connectInternal` 先构造 `JitsiConnection`、派发 `CONNECTION_WILL_CONNECT`，再注册监听器并调用 `connection.connect({ id, password, name })`；建立成功时 resolve 并派发 `CONNECTION_ESTABLISHED`，失败时 reject 并派发 `CONNECTION_FAILED`。连接 reducer 用 `connection || connecting` 取“当前连接”，旧连接的迟到事件会被身份比较拒绝。

`react/features/base/connection/actions.any.ts` 中的 `constructOptions` 节选（注释为讲解补充）：

```ts
// 深拷贝配置，避免后续修改直接污染 Redux 中的对象
const options: IOptions = cloneDeep(state['features/base/config']);
const { locationURL, preferVisitor } = state['features/base/connection'];

const { bosh, preferBosh, flags } = options;
let { websocket } = options;

// 默认优先 WebSocket；只有显式 preferBosh 才退回 BOSH
if (preferBosh) {
    websocket = undefined;
}
const serviceUrl = websocket || bosh;

// 把房间名带给服务端；缺少 room 时只连接，不拼接房间参数
const { room } = state['features/base/conference'];
if (serviceUrl && room) {
    const roomName = getNormalizedRoomName(room);
    options.serviceUrl = appendURLParam(serviceUrl, 'room', roomName ?? '');
    if (options.websocketKeepAliveUrl) {
        options.websocketKeepAliveUrl = appendURLParam(options.websocketKeepAliveUrl, 'room', roomName ?? '');
    }
    if (options.conferenceRequestUrl) {
        options.conferenceRequestUrl = appendURLParam(options.conferenceRequestUrl, 'room', roomName ?? '');
    }
}

// 访客模式要传给 Jicofo 的请求，不能在连接对象里丢失
if (preferVisitor) {
    options.preferVisitor = true;
}
```

`_connectInternal` 中的失败处理节选（注释为讲解补充）：

```ts
function _onConnectionFailed(err: string, message: string, credentials: any, details: Object) {
    // 先解绑失败/断开等监听，避免同一个连接重复处理终态事件
    unsubscribe();

    // 既通知 Redux，也拒绝 Promise；调用方不能只依赖其中一条路径
    dispatch(connectionFailed(connection, {
        credentials,
        details,
        name: err,
        message
    }));

    reject(err);
}
```

主要用法与失败行为：

| 用法 | 触发条件 | 入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- | --- |
| 普通连接 | 会议页启动或重连 | `connect(id, password)` → `_connectInternal` | 配置、JWT、房间名、`preferVisitor` | 创建 `JitsiConnection`，成功 resolve，失败 reject |
| JaaS 连接 | 配置或 URL 表明是 JaaS 会议 | `actions.web.ts` 的 `connect` | 客户详情、JWT | 先取 JWT，再走 `_connectInternal` |
| 断开 | 用户离开或失败清理 | `disconnect(isRedirect, shouldLeave)` | 当前会议与连接 | 先 `conferenceWillLeave`，再离开会议并断开连接 |
| Visitor 重试 | 满员且服务端声明支持访客 | `setPreferVisitor(true)` 后 `connect()` | `preferVisitor=true` | 新连接携带访客偏好，交给 Jicofo 决定是否接受 |

- 失败状态由 `CONNECTION_FAILED` 写入：`PASSWORD_REQUIRED` 会保留 `passwordRequired` 连接；`NOT_LIVE_ERROR` 会保留 `preferVisitor`，以便会议开始后再次尝试；其他错误清空 `preferVisitor`。
- `CONNECTION_DISCONNECTED` 会派发 `connectionDisconnected` 并 resolve 连接 Promise，而不是 reject；调用方不能把 resolve 等同于“当前仍连接”，要结合 reducer 状态判断。
- `disconnect` 中即使 `conference.leave()` 被拒绝，也会派发 `conferenceLeft` 并继续断开连接；这是“离会清理尽量完成”的容错策略。

**设计与实践**

- 核心设计是“连接动作 + 事件适配器 + 身份比较”：连接对象的生命周期由动作层管理，Redux 只保存当前引用与错误；旧连接事件不会覆盖新连接状态。
- 不变量：==当前连接只接受自己的事件==；防止的故障是旧连接失败清空新连接，以及 Promise 与 action 只通知一边。
- 可迁移实践：把传输层连接与上层会话分开，连接 Promise 同时承担“通知状态”和“调用方同步等待”两种职责；适用条件是上层需要在连接建立后再创建会话；代价是事件与 Promise 双通道容易出现只处理一边的遗漏；更简单的替代是只返回 Promise、由调用方 dispatch；最小契约是连接成功/失败都恰好派发一次 action，且旧实例事件可被识别；边界测试可验证：先创建连接 A，再创建连接 B，随后让 A 触发 `CONNECTION_FAILED`，reducer 不应清空 B 的 `connecting/connection`。

#### 会议生命周期与事件适配

用途是从连接对象创建 `JitsiConference`、加入房间、把 SDK 的会议事件适配成 Redux action，并对失败做分类与恢复。它解决的是“房间会话”这一层的问题：加入中、已加入、离开中、失败分别对应不同的资源与可执行操作。

读图目标：先看清 Web 与 Native 的入口分叉，再沿状态机理解每个状态的约束。

```mermaid
flowchart TD
  accTitle: Web 与 Native 的会议创建入口分叉
  A([连接已建立]):::entry --> B{运行平台}:::core
  B -->|Web| C[Web 协调器创建会议]:::core
  B -->|Native| D[动作层创建会议]:::core
  C --> E[SDK 加入房间]:::external
  D --> E
  E --> F{加入是否成功}:::core
  F -->|是| G([会议已加入]):::ok
  F -->|否| H([会议失败]):::danger
```

Web 端由 `react/features/conference/actions.web.ts` 的 `init` 调用 `APP.conference.init`，随后 `startConference` 调 `_createRoom`；`_createRoom` 执行 `initJitsiConference`、派发 `_conferenceWillJoin`、设置本地音视频流、发送本地参与者信息，并注册 `_setupListeners`。Native 端没有 `APP`，`_connectionEstablished` 才派发 `createConference()`；`createConference` 执行同一组“创建—监听—加入”步骤，但事件适配使用 `_addConferenceListeners`。两条路径的 join Promise 也不同：Web 的 `ConferenceConnector` 在 `CONFERENCE_JOINED` 时 resolve；对未单独处理的失败走 `_handleConferenceFailed` 并 reject，部分特定错误只提示或执行离会/重载。`createConference` 本身不返回 Promise，调用方依赖 action 状态。

```mermaid
stateDiagram-v2
  accTitle: 会议对象生命周期与失败分支
  [*] --> 待加入
  待加入 --> 加入中: 将加入
  加入中 --> 已加入: 已加入
  加入中 --> 失败: 失败
  已加入 --> 离开中: 将离开
  离开中 --> 已离开: 已离开
  已加入 --> 失败: 失败
  失败 --> 待加入: 重试
  已离开 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待加入 | 初始状态或失败后重试 | `joining/conference/leaving` 为空 | 建立连接，派发 `createConference` 或走 `conference.js` |
| 加入中 | `CONFERENCE_WILL_JOIN` | `joining` 保存会议对象，`error` 被清除 | 等待 `JOINED` 或 `FAILED`；不要重复加入同一会议 |
| 已加入 | `CONFERENCE_JOINED` | `conference` 生效，`joining/membersOnly/passwordRequired` 清空，计算 `locked` 与 `e2eeSupported` | 添加/替换轨道、离会、接收事件 |
| 离开中 | `CONFERENCE_WILL_LEAVE` | 清除指向该会议的状态，`leaving` 记录正在离开的对象 | 等待 `LEFT`；不要继续向该会议添加轨道 |
| 已离开 | `CONFERENCE_LEFT` | `leaving` 清空，旧会议引用被移除 | 可以创建新会议或重新连接 |
| 失败 | `CONFERENCE_FAILED` | `conference/joining/leaving` 清空，写入 `error`；按错误类型可能保留 `authRequired/membersOnly/passwordRequired` | 按错误类型重试、降级或提示终态 |

`conference.js` 的 `_createRoom` 节选（注释为讲解补充）：

```js
_createRoom(localTracks) {
    // 连接对象创建房间；此处的 room 是模块级变量，Web 兼容层仍依赖它
    room = APP.connection.initJitsiConference(APP.conference.roomName, this._getConferenceOptions());

    // 简化：muted 轨道过滤略；实际代码在非 WebKit 下先过滤，再作为 tracks 传入
    let tracks = localTracks;

    // 加入前先记录“即将加入”，让 UI 与 reducer 知道当前会议对象是谁
    APP.store.dispatch(_conferenceWillJoin(room));

    // 本地轨道先进入会议对象
    this._setLocalAudioVideoStreams(tracks);
    sendLocalParticipant(APP.store, room);

    // Web 端自己注册事件监听；createConference 路径使用 _addConferenceListeners
    this._setupListeners();
}
```

`react/features/base/conference/middleware.any.ts` 的 `_connectionEstablished` 节选（简化示意：省略 tokenAuthUrl 分支；注释为讲解补充）：

```ts
async function _connectionEstablished({ dispatch, getState }, next, action) {
    const result = next(action);

    // FIXME: Web 端目前仍由 conference.js 创建会议，所以这里只处理没有 APP 的平台
    if (typeof APP === 'undefined') {
        dispatch(createConference());
        return result;
    }

    return result;
}
```

主要用法与差异：

| 用法 | 触发条件 | 入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- | --- |
| Web 首次加入 | 直接打开或 prejoin 后加入 | `actions.web.ts` 的 `init` → `APP.conference.init` → `startConference` | room、password、初始轨道 | 创建会议、加入、安装 beforeunload、打开显示名提示等 |
| Native 首次加入 | `typeof APP === 'undefined'` | `_connectionEstablished` → `createConference()` | Redux 中的 connection/room | 创建会议、`_addConferenceListeners`、`conference.join` |
| 切换分组房间 | 用户移动到 breakout room | Web：`APP.conference.joinRoom`；Native：`dispatch(createConference(roomId))` | 新 roomId、可选静音状态 | 离开旧会议并创建新会议对象 |
| 离会 | 用户挂断或不可恢复错误 | `disconnect` 或 `conference.leave` | 会议对象、离开原因 | 派发 `conferenceWillLeave`/`conferenceLeft`，释放资源 |

**设计与实践**

- 核心设计是“连接与房间分离 + 双入口适配 + 失败集中分类”：连接层只负责“能不能连”，会议层负责“房间会话”，失败策略集中在 middleware，UI 只消费状态。
- 不变量：会议状态迁移只接受当前会议，失败/离开必须清理引用；防止的故障是旧会议事件覆盖新会议，以及失败后残留 `joining`。
- 可迁移实践：为多入口系统保留一个显式的兼容分叉，但把事件适配与状态迁移收敛到同一组 action；适用条件是 Web 与 Native 共用业务但启动路径不同；代价是两套监听器可能行为漂移；更简单的替代是只保留一个协调器，另一平台通过适配器注入；最小契约是 `CONFERENCE_WILL_JOIN/JOINED/FAILED/LEFT` 的迁移完整且终态清理干净；边界测试可验证：对同一会议对象连续派发 `CONFERENCE_FAILED`，reducer 只接受当前会议，旧会议的失败不覆盖新会议状态。

#### SDK 边界与后端依赖

```mermaid
classDiagram
  accTitle: SDK 边界与后端运行时依赖
  class N0["lib-jitsi-meet"]
  class N1["适配层"]
  class N2["feature"]
  class N3["release tarball"]
  class N4["客户端"]
  class N5["Prosody"]
  class N6["Jicofo"]
  class N7["JVB"]
  N2 ..> N1 : 只依赖适配层
  N1 ..> N0 : 集中 SDK 导出面
  N3 ..> N0 : 固定 SDK 版本
  N3 ..> N4 : 避免上游直接改变
  N4 ..> N5 : 运行时依赖 非代码边界
  N4 ..> N6 : 运行时依赖 非代码边界
  N4 ..> N7 : 运行时依赖 非代码边界
```

用途是把 `lib-jitsi-meet` 的导出面集中到 `react/features/base/lib-jitsi-meet`，让 feature 只依赖仓库内的适配层；同时用 release tarball 固定 SDK 版本，避免上游变化直接改变客户端行为。后端 Prosody、Jicofo、JVB 是运行时依赖，但不是本仓库的代码边界。

读图目标：理解版本锁、适配层与更新脚本之间的关系。

```mermaid
flowchart TD
  accTitle: lib-jitsi-meet 版本锁与适配层的关系
  A[版本锁]:::store --> B[安装发布包]:::core
  B --> C[SDK 导出层]:::core
  C --> D[特性代码]:::core
  E[更新脚本]:::entry --> F[发起更新]:::core
  F --> A
```

`package.json` 把依赖写成 `https://github.com/jitsi/lib-jitsi-meet/releases/download/v2289.0.0+5bb26c94/lib-jitsi-meet.tgz`，适配层只做 re-export，不改变 SDK 行为。`resources/update-ljm.sh` 要求工作区干净且位于 `master`，用 `gh release list` 取最新 release，执行 `npm install <tarball>`，提交 `package.json` 与 `package-lock.json` 后推送分支并创建 PR。维护文档还给出一个容易忽略的边界：如果客户端代码用可选链调用新方法（如 `p.newMethod?.()`），旧 pin 上不会报错，只会静默不生效；因此“上游已合并”不等于“当前部署可用”。

`package.json` 与适配层节选（注释为讲解补充）：

```json
"lib-jitsi-meet": "https://github.com/jitsi/lib-jitsi-meet/releases/download/v2289.0.0+5bb26c94/lib-jitsi-meet.tgz"
```

`react/features/base/lib-jitsi-meet/index.ts` 的适配层节选（注释为讲解补充）：

```ts
// 只做 re-export，feature 不直接 import 第三方包，便于统一版本与类型
import JitsiMeetJS from './_';
export { JitsiMeetJS as default };
export const JitsiConferenceErrors = JitsiMeetJS.errors.conference;
export const JitsiConferenceEvents = JitsiMeetJS.events.conference;
export const JitsiConnectionEvents = JitsiMeetJS.events.connection;
export const JitsiTrackErrors = JitsiMeetJS.errors.track;
export const JitsiTrackEvents = JitsiMeetJS.events.track;
```

主要用法与边界：

| 用法 | 触发条件 | 入口 | 输入 | 输出或副作用 |
| --- | --- | --- | --- | --- |
| 调用 SDK | 连接、会议、轨道 feature 需要 SDK | `base/lib-jitsi-meet` 的命名导出 | 构造参数、事件名、错误名 | 直接调用 SDK 或判断事件/错误常量 |
| 升级 SDK | 需要引入上游修复或能力 | `resources/update-ljm.sh` | 最新 release、干净 master | 更新 `package.json` 与 lockfile，开 PR |
| 判断线上是否包含某提交 | 排查“功能没效果” | 文档给出的 `git merge-base --is-ancestor` 或抓取部署的 `lib-jitsi-meet.min.js` | commit、部署 bundle | 确认 pin 或实际 bundle 是否包含目标代码 |

**设计与实践**

- 核心设计是“适配层 + 版本锁”：SDK 的导出面集中在一个 feature，升级是显式提交而不是浮动依赖；代价是每次升级都要手动移动 pin，且可选链会掩盖旧版本缺失。
- 不变量：业务只依赖适配层，升级只改 pin 与锁文件；防止的故障是旧 pin 静默缺少方法，以及上游变更绕过发布节奏。
- 可迁移实践：对行为敏感、与浏览器/媒体能力强耦合的第三方 SDK 使用精确版本与薄适配层；适用条件是上游迭代快、客户端需要稳定发布节奏；更简单的替代是接受语义化版本范围并承担回归风险；最小契约是业务代码不直接 import SDK、升级只改依赖与锁文件；边界测试可验证：在旧 pin 上调用一个不存在的新方法时，应通过类型检查或显式特性检测失败，而不是静默跳过。

**设计与实践（子系统）：连接与会议**

- 分工：连接控制器负责传输与鉴权，会议协调器负责房间生命周期与事件适配，SDK 边界负责版本与导出面；三者共同保证“连接建立后再创建会议、会议事件只映射到当前对象、失败在 UI 之前被分类”。
- 设计理念：把“可替换的传输”和“有状态的房间”分开，并用固定 SDK 版本换取可预测的客户端行为；Web 的 legacy 入口被显式保留，而不是假装已经统一。
- 可迁移实践：为长生命周期会话建立显式状态机，并让每个失败类型都有明确的“重试/降级/终止”归属。适用条件是会话跨多个异步资源；代价是状态与事件数量增长；更简单的替代是只维护少量布尔标志，但容易出现“已离开仍收到事件”的竞态；最小契约是状态迁移只接受当前对象、终态释放所有引用；边界测试可验证：旧会议的 `CONFERENCE_FAILED` 在新会议 `WILL_JOIN` 之后到达，新会议的 `joining` 不被清空。

### 媒体轨道子系统

```mermaid
classDiagram
  accTitle: 采集、协商与 UI 如何分离
  class N0["浏览器采集"]
  class N1["SDK"]
  class N2["会议协商"]
  class N3["middleware"]
  class N4["addTrack"]
  class N5["replaceTrack"]
  class N6["UI"]
  class N7["ITrack"]
  N0 ..> N1 : 经 createLocalTracksF
  N2 ..> N3 : 由 middleware 完成
  N3 ..> N4 : 调用 addTrack
  N3 ..> N5 : 调用 replaceTrack
  N6 ..> N7 : 读写 ITrack
```

轨道子系统把“浏览器采集”“会议协商”“UI 静音状态”三件事分开：采集由 `createLocalTracksF` 调 SDK 完成，会议协商由 `conference` middleware 调 `addTrack/replaceTrack` 完成，UI 只读写 `features/base/tracks` 中的 `ITrack`。这种分离让采集中的 pending 状态可以被 UI 表示，而不必伪造一个尚未存在的 `JitsiTrack`。

#### 轨道控制器

用途是维护轨道的 Redux 投影、注册和撤销事件监听、把采集与替换转成 SDK 调用。核心问题是异步采集的可见性与资源所有权：采集完成前 UI 需要知道类型正在创建；取消或失败后要释放已拿到的媒体流，且不能误删 SDK 监听器。

读图目标：先看轨道状态机与取消边界，再看采集动作如何写状态。

```mermaid
stateDiagram-v2
  accTitle: 本地轨道从 pending 到释放的状态与取消边界
  [*] --> 待创建
  待创建 --> 采集中: 采集开始
  采集中 --> 已添加: 采集成功
  采集中 --> 已取消: 用户取消
  采集中 --> 创建失败: 采集失败
  已添加 --> 已添加: 静音更新
  已添加 --> 已移除: 移除
  已取消 --> [*]
  创建失败 --> [*]
  已移除 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待创建 | `TRACK_WILL_CREATE` | 只含 `gumProcess/local/mediaType` 的 stub，没有 `jitsiTrack` | 等待采集，或调用 `gumProcess.cancel()` |
| 采集中 | `getUserMedia` 未 settle | stub 仍在状态中；`getLocalTrack` 需传 `includePending=true` | 取消、切设备、等待结果 |
| 已添加 | `TRACK_ADDED` | reducer 先移除同类型旧本地轨道，再追加新轨道；此时有 `jitsiTrack` | 静音、替换、移除、加入会议 |
| 已取消 | `TRACK_CREATE_CANCELED` | 移除 stub；若采集已 resolve，先 dispose 再派发 | 重新发起采集 |
| 创建失败 | `TRACK_CREATE_ERROR` | 移除 stub，带 `permissionDenied` 标志 | 提示权限或设备错误，允许重试 |
| 已移除 | `TRACK_REMOVED` | 按 `jitsiTrack` 身份移除；只撤销应用自己注册的监听器 | 释放资源，等待下一次创建 |

`createLocalTracksA` 对每个设备先检查是否已有同类型本地轨道（含 pending），有就抛错；随后调用 `createLocalTracksF` 发起采集，并立即派发 `TRACK_WILL_CREATE` 写入 stub。

- 采集成功且已取消：先 `_disposeTracks`，再派发 `TRACK_CREATE_CANCELED`。
- 采集成功且未取消：派发 `trackAdded`；`TRACK_ADDED` 若遇到已存在的会议，先由会议 middleware 尝试加入，成功后再交给 reducer 替换同类型 stub；会议尚未创建时直接交给 reducer。
- 采集失败：已取消派发取消，未取消派发 `TRACK_CREATE_ERROR`。取消是协作式的：`cancel()` 只置标志，==真正的资源释放发生在 Promise settle 之后==。

`react/features/base/tracks/actions.any.ts` 的 `createLocalTracksA` 节选（简化示意：省略设备 ID、约束与 facingMode 参数；注释为讲解补充）：

```ts
// 位于 createLocalTracksA 的 for (const device of devices) 循环内；options 来自函数参数
const gumProcess: any = createLocalTracksF({ ...options, devices: [ device ] }, store)
    .then((localTracks: any[]) => {
        // 一次只采一个设备，SDK 却可能返回多个轨道；数量不符视为异常
        if (localTracks.length !== 1) {
            throw new Error(`Expected exactly 1 track for device: ${device}`);
        }

        // 取消标志在采集期间可能已被置位；此时轨道已经拿到，必须先释放
        if (gumProcess.canceled) {
            return _disposeTracks(localTracks)
                .then(() => dispatch(_trackCreateCanceled(device as MediaType)));
        }

        return dispatch(trackAdded(localTracks[0]));
    }, (reason: Error) => dispatch(
        gumProcess.canceled
            ? _trackCreateCanceled(device as MediaType)
            : _onCreateLocalTracksRejected(reason, device)));

// cancel 不直接 dispose，因为此时还没有轨道；它只让回调在 settle 后走取消分支
gumProcess.cancel = () => {
    gumProcess.canceled = true;
    return gumProcess;
};

// 先写 pending stub，UI 才能在采集完成前显示“正在创建”
dispatch({
    type: TRACK_WILL_CREATE,
    track: { gumProcess, local: true, mediaType: device }
});
```

`react/features/base/tracks/reducer.ts` 的 `TRACK_ADDED` 节选（注释为讲解补充）：

```ts
case TRACK_ADDED: {
    let withoutTrackStub = state;

    if (action.track.local) {
        // 同一媒体类型最多保留一个本地轨道；这里同时清掉 pending stub 和旧轨道
        withoutTrackStub = state.filter(
            (t: ITrack) => !t.local || t.mediaType !== action.track.mediaType);
    }

    return [ ...withoutTrackStub, action.track ];
}
```

主要用法与差异：

| 用法 | 触发条件 | 入口 | 输入 | 输出或失败行为 |
| --- | --- | --- | --- | --- |
| Web 首次采集 | 会议页启动、prejoin 后加入 | `conference.js.createInitialLocalTracks` → `createInitialAVTracks` → `createLocalTracksF` | 设备类型、约束、超时 | 合并采集失败时按设备分别重试；超时返回错误与空轨道；SDK 创建失败时先 dispose 已加载的 effect |
| 按需采集 | 用户解除静音或打开摄像头 | `createDesiredLocalTracks` → `createLocalTracksA` | 设备类型 | 先写 pending stub，成功后 `TRACK_ADDED`，失败写 `TRACK_CREATE_ERROR` |
| 替换轨道 | 切换摄像头、静音切换、屏幕共享 | `replaceLocalTrack(old, new)` | 旧轨道、新轨道、可选会议 | 单次 `conference.replaceTrack`；旧轨道在替换后 dispose |
| 远端轨道 | 其他参与者发布或取消发布 | `conference.on(TRACK_ADDED/TRACK_REMOVED)` → `trackAdded/trackRemoved` | `JitsiTrack` | 写入/移除远端轨道；监听器归属由 WeakMap 管理 |


**设计与实践**

- 核心设计是“pending stub + 协作式取消 + 身份移除”：UI 能立即看到创建中的轨道，取消不会在采集完成前硬释放不存在的资源，移除监听器只撤销应用自己注册的那部分。
- 不变量：==同一媒体类型最多保留一个本地轨道==，取消后不产生 ready 状态，移除只撤销自己的监听器；防止的故障是采集取消后泄漏轨道、误删 SDK 监听器、重复轨道。
- 可迁移实践：对异步资源创建使用“先占位、后替换”的状态建模，并让取消标志与资源释放解耦；适用条件是创建耗时、可被用户中断、且 UI 需要即时反馈；代价是状态里存在没有真实资源的 stub，所有读取方必须处理 `includePending`；更简单的替代是禁用按钮直到创建完成；最小契约是同一类型最多一个本地轨道、取消后不产生 `TRACK_ADDED`、移除只影响自己的监听器；边界测试可验证：采集 Promise 在 `cancel()` 之后才 resolve，最终状态应为 `TRACK_CREATE_CANCELED` 且没有残留 `jitsiTrack`。

**设计与实践（子系统）：媒体轨道**

- 分工：`createLocalTracksF` 负责调用 SDK 采集，`createLocalTracksA` 负责 pending/取消/错误状态，`trackAdded` 负责事件监听与元数据，`conference` middleware 负责把本地轨道加入或替换到会议。共同保证“采集中的状态可见、同一类型只有一个本地轨道、轨道事件监听不误删 SDK 监听器”。
- 设计理念：把“资源是否存在”和“资源是否已就绪”分开建模，用显式状态而不是 `null` 或异常表达中间态。
- 可迁移实践：为可取消的异步资源引入 pending 状态与所有权表（例如 WeakMap 记录 remover）。适用条件是资源创建跨多个异步步骤；代价是读取方要区分 pending 与 ready；更简单的替代是创建完成后再写入状态，但会失去即时 UI 反馈；最小契约是取消后不提交 ready 状态、释放动作可重入；边界测试可验证：轨道被移除后再次加入，库自身监听器只触发一次，应用侧 `TRACK_UPDATED` 只产生一次（已有单测 `react/features/base/tracks/actions.any.test.ts` 覆盖）。

### 嵌入 API 子系统

嵌入 API 解决“宿主页面如何在不共享 JS 运行时的情况下控制 iframe 会议”。它把内部 action 包装成命令白名单，把应用事件包装成可订阅事件，把需要返回值的问题包装成请求；跨域边界只允许 `postMessage`，因此协议必须显式、可序列化并有作用域隔离。

#### iframe API 网关

用途是创建 iframe、建立带 `scope` 与 `allowedOrigin` 的 postMessage 通道、在 iframe 内按白名单执行命令并回传事件。它不直接操作会议对象，而是把命令翻译成 `APP.store.dispatch` 或 feature action；命令名与事件名因此成为兼容性契约。

读图目标：区分命令、事件与请求三条消息路径，以及启用门卫在什么位置。

```mermaid
flowchart TD
  accTitle: 嵌入 API 的命令、事件与请求通道
  A([宿主页面]):::entry --> B[宿主 API 封装]:::core
  B -->|命令或事件| C[消息通道]:::async
  C --> D[API 单例]:::core
  D --> E{启用条件}:::core
  E -->|未启用| F[忽略消息]:::warn
  E -->|已启用| G[派发动作]:::ok
  B -->|请求| C
  C -->|响应| B
```

`JitsiMeetExternalAPI` 在构造时生成 `https://<domain>/#jitsi_meet_external_api_id=<id>`，创建 iframe，并用同一个 `id` 生成 `scope: jitsi_meet_external_api_<id>`；`allowedOrigin` 限定为会议 URL 的 origin。iframe 内的 `API.init()` 只有在 `shouldBeEnabled()` 为真时才注册命令并发送 `ready`，条件为 `API_ID` 是数字或 URL 带 JWT。命令从宿主侧 `executeCommand` 发出，经 `transport` 到 `API.js` 的 `transport.on('event')`，再调用 `commands[name](...data)`；应用事件由 `APP.API.notify...` 调 `_sendEvent` 发回；请求由 `transport.on('request', (request, callback) => ...)` 处理，并通过 callback 返回结果或错误。

`modules/API/external/external_api.js` 的构造与命令发送节选（注释为讲解补充）：

```js
// 宿主侧：iframe URL 带上 API id，供 iframe 内的 API 单例识别作用域
this._url = urlObjectToString({
    // ...
    url: `https://${domain}/#jitsi_meet_external_api_id=${id}`
});
this._createIFrame(height, width, sandbox);

// 每个实例一个 scope；allowedOrigin 防止消息被其他窗口读取或伪造
this._transport = new Transport({
    backend: new PostMessageTransportBackend({
        postisOptions: {
            allowedOrigin: new URL(this._url).origin,
            scope: `jitsi_meet_external_api_${id}`,
            window: this._frame.contentWindow
        }
    })
});

executeCommand(name, ...args) {
    // 命令名必须在白名单中；未知命令只记录错误，不发送消息
    if (!(name in commands)) {
        console.error('Not supported command name.');
        return;
    }
    // 命令名从宿主侧 camelCase 映射为应用侧 kebab-case
    this._transport.sendEvent({
        data: args,
        name: commands[name]
    });
}
```

`modules/API/API.js` 的命令接收与启用门卫节选（注释为讲解补充）：

```js
init() {
    // 只有 iframe 带 API id 或 URL 带 JWT 时才启用，避免普通页面暴露消息面
    if (!shouldBeEnabled()) {
        return;
    }
    this._enabled = true;
    initCommands();
    this.notifyBrowserSupport(isSupportedBrowser());
    // 宿主侧通常等待 ready 事件后再发命令
    this._sendEvent({ name: 'ready' });
}

// initCommands 内部：把 postMessage 事件按白名单翻译成应用动作
transport.on('event', ({ data, name }) => {
    if (name && commands[name]) {
        logger.info(`API command received: ${name}`);
        commands[name](...data);
        return true;
    }
    return false;
});
```

主要用法与失败行为：

| 用法 | 触发条件 | 入口 | 输入 | 输出或失败行为 |
| --- | --- | --- | --- | --- |
| 发送命令 | 宿主点击自定义按钮 | `api.executeCommand(name, ...args)` | 命令名与参数 | 白名单命中则发送，未命中只记录 `Not supported command name.`，无返回值 |
| 订阅事件 | 宿主关心会议状态 | `api.on(eventName, listener)` 或 `addListener` | 事件名、回调 | 应用状态变化时收到事件对象；`ready` 在 API 初始化后发出 |
| 发起请求 | 宿主需要查询状态 | `api.getConnectionStats()` 等 | 请求名与参数 | 通过 callback 返回结果；会议未定义时 reject `Conference is not defined` |
| 清理 | 页面卸载或会议离开 | 应用侧 `APP.API.dispose()`；宿主侧 `JitsiMeetExternalAPI.dispose()` | 无 | 应用侧 `_enabled=false`，后续 `_sendEvent` 不再发送；宿主侧 dispose transport、移除监听并删除 iframe |

- 事件与命令都是“发后即忘”，没有确认；请求由 handler 通过 callback 返回结果，源码中没有统一超时，材料未说明 transport 层是否提供超时。
- 启用门卫在 `API.init()` 内，而不是在消息监听器内；如果未启用，`initCommands()` 不会执行，`transport.on` 也不会注册，消息不会被处理。
- `_sendEvent` 在 `_enabled` 为 false 时静默跳过；这对宿主侧意味着“页面已卸载/API 已 dispose”后不应再期待事件。

**设计与实践**

- 核心设计是“作用域 + origin 白名单 + 命令白名单”：用 `API_ID` 隔离多个嵌入实例，用 `allowedOrigin` 限制通信对象，用显式命令表控制可触达的能力；代价是命令/事件名成为长期兼容契约，且缺少请求超时会让宿主在异常时悬挂。
- 不变量：==只有声明的命令可被调用，多个实例互不串消息==；防止的故障是普通页面暴露消息面、卸载后继续发事件。
- 可迁移实践：为 iframe 嵌入设计独立的 RPC 协议层，宿主侧与 iframe 侧各自维护命令映射与事件映射；适用条件是两个运行时无法共享对象、需要跨域隔离；代价是协议演进需要版本化与兼容测试；更简单的替代是同源直接调用或共享 Worker；最小契约是 `ready` 握手、命令白名单、请求恰好一次 callback、dispose 后停止发送；边界测试可验证：在 prejoin 阶段调用 `getConnectionStats` 应以 `Conference is not defined` 拒绝，加入会议后同一请求应解析出包含 `iceConnected` 的对象（E2E 用例见 `tests/specs/iframe/requests.spec.ts`）。

**设计与实践（子系统）：嵌入 API**

- 分工：宿主侧 `JitsiMeetExternalAPI` 负责 iframe 生命周期、作用域与消息编解码；应用侧 `API` 单例负责启用门卫、命令白名单与事件回传；`external-api` middleware 把 Redux 变化转成事件。三者共同保证“只有声明的能力可被调用、多个嵌入实例互不串消息、应用事件能按名称被宿主订阅”。
- 设计理念：把跨进程边界当成独立协议来设计，而不是暴露内部 action；即使协议是字符串命令，也要有白名单与作用域。
- 可迁移实践：在嵌入场景中先定义最小握手与消息分类（命令/事件/请求），再实现具体能力。适用条件是多租户或宿主页面不可控；代价是要维护两套映射与兼容性测试；更简单的替代是同源集成或 postMessage 单命令；最小契约是握手、作用域隔离、请求回调、清理后静默；边界测试可验证：两个不同 `id` 的 iframe 同时存在时，发给 A 的命令不会触发 B 的 listener。

## 核心运行链路

继续沿“小王在宿主页面加入会议”的用例，把全景图中的组件按时间顺序串起来。下面四段分别对应启动、采集入会、事件回流和失败恢复；每张时序图都标出同步等待、异步交接与状态提交点。

### 启动与连接建立

读图目标：看清 `connect()` 的 Promise 与 Redux action 是两条并行的结果通道。

```mermaid
sequenceDiagram
  accTitle: Web 启动如何把连接对象交给会议层
  participant Browser as 浏览器
  participant Init as 会议初始化动作
  participant Conf as conference.js
  participant Conn as 连接动作
  participant SDK as JitsiConnection
  participant Store as Redux Store
  Browser->>Init: 打开房间 URL
  Init->>Conf: init roomName
  Conf->>Conf: 启动初始采集
  Conf->>Conn: dispatch connect
  Conn->>Conn: constructOptions
  Conn->>SDK: 创建连接实例
  Conn->>Store: CONNECTION_WILL_CONNECT
  Conn->>SDK: 注册监听并 connect
  alt 建立成功
    SDK-->>Conn: CONNECTION_ESTABLISHED
    Conn->>Store: CONNECTION_ESTABLISHED
    Conn-->>Conf: Promise resolve
  else 建立失败
    SDK-->>Conn: CONNECTION_FAILED
    Conn->>Store: CONNECTION_FAILED
    Conn-->>Conf: Promise reject
  end
```

这条链路的同步点是 `constructOptions` 与 `connection.connect()` 的调用；异步点是 SDK 事件与 Promise settle。`CONNECTION_WILL_CONNECT` 先把 `connecting` 写入 store，`CONNECTION_ESTABLISHED` 再把它转成 `connection` 并清空 `connecting`，这是连接的**状态提交点**。建立成功后，Web 端由 `conference` middleware 的 `CONNECTION_ESTABLISHED` 分支接管：它等待 `initialGUMPromise`，处理 prejoin 可见性与静音轨道，然后调用 `APP.conference.startConference`。失败时由连接动作 reject，并由 `_connectionFailed` middleware 转成会议失败或提示。

- 调用与返回：`connect()` 返回 Promise；`conference.init` 在 `shouldDispatchConnect` 为真时派发它，不等待它完成，后续由 middleware 驱动。
- 同步等待：`_connectInternal` 内的 `connection.connect(...)` 是发起，不是等待；真正的等待由事件回调 resolve/reject。
- 失败责任方：连接动作负责 reject 与派发 `CONNECTION_FAILED`；会议 middleware 负责把连接失败映射到当前会议的 `CONFERENCE_FAILED`；UI 只消费通知状态。

### 本地采集与加入会议

读图目标：看清 pending stub 如何被真实轨道替换，以及轨道在会议尚未创建时去了哪里。

```mermaid
sequenceDiagram
  accTitle: 本地轨道如何从采集进入会议
  participant User as 用户
  participant Tracks as 轨道动作
  participant MW as 会议中间件
  participant SDK as JitsiMeetJS
  participant Conf as JitsiConference
  participant Reducer as tracks reducer
  User->>Tracks: createLocalTracksA
  Tracks->>MW: TRACK_WILL_CREATE
  MW->>Reducer: next 写入 stub
  Tracks->>SDK: createLocalTracks
  SDK-->>Tracks: JitsiTrack
  Tracks->>MW: TRACK_ADDED
  alt 会议已存在
    MW->>Conf: addTrack
    alt 加入成功
      Conf-->>MW: 协商完成
      MW->>Reducer: next 替换 stub
    else 加入失败
      MW->>Reducer: TRACK_CREATE_CANCELED
    end
  else 会议尚未创建
    MW->>Reducer: next 替换 stub
    Note over Reducer: 轨道等待 _createRoom
  end
```

`TRACK_WILL_CREATE` 写入的 stub 只有 `gumProcess/local/mediaType`，没有 `jitsiTrack`；它经过 middleware 的 `next` 进入 reducer。采集成功后的 `TRACK_ADDED` 先由 `conference` middleware 的 `_trackAddedOrRemoved` 拦截：会议已存在时先调用 `_addLocalTracksToConference`（内部用 `conference.getLocalTracks()` 去重），成功后才 `next(action)` 让 reducer 用真实轨道替换 stub；如果 `addTrack` 被拒绝，middleware 会 dispose 轨道并在没有同类型 ready 轨道时补发 `TRACK_CREATE_CANCELED` 清掉 stub，不再把 `TRACK_ADDED` 交给 reducer。会议尚未创建时 middleware 直接 `next`，轨道留在 Redux 中，等 `conference.js` 的 `_createRoom` 通过 `_setLocalAudioVideoStreams` 使用。

- 状态提交点：`TRACK_ADDED` 经 reducer 写入真实轨道；`CONFERENCE_JOINED` 才表示房间加入成功，两者是独立提交。
- 异步交接：`getUserMedia` 与 `conference.addTrack` 都是异步的；UI 在采集完成前读的是 stub，不能假设 `jitsiTrack` 存在。
- 失败责任方：采集失败由轨道动作派发 `TRACK_CREATE_ERROR`；会议拒绝由会议 middleware 释放轨道并清理 stub。

### 会议事件回流到界面

读图目标：理解 SDK 事件如何经过监听器、middleware 与 reducer 最终触发重渲染。

```mermaid
sequenceDiagram
  accTitle: SDK 事件如何回流为界面状态
  participant SDK as JitsiConference
  participant Listener as 会议监听器
  participant Store as Redux Store
  participant MW as 会议中间件
  participant UI as React 界面
  SDK-->>Listener: CONFERENCE_JOINED
  Listener->>Store: dispatch conferenceJoined
  Store->>MW: 进入中间件
  MW->>Store: next 触发 reducer
  MW->>MW: 执行副作用
  Store->>UI: 状态变化后重渲染
```

`CONFERENCE_JOINED` 到达监听器后被转成 `conferenceJoined(conference)` action；action 进入 middleware 后先 `next(action)`，由 reducer 把 `conference` 写入状态并清空 `joining`，随后 middleware 执行副作用（重置 visitor 重试标志、移除 lobby chat 参与者、提交待处理主题、安装 beforeUnload、必要时打开显示名提示）。React 组件通过选择器读取新状态，触发重渲染。事件监听器本身不直接 setState；Web 的 `conference.js` 仍保留少量 legacy UI 调用（如 `APP.UI.addUser`），其余通过 action 更新状态。源码注释还记录了一个竞态：P2P 先赢下 ICE 竞争时 `CONNECTION_ESTABLISHED` 可能被跳过，因此 `CONNECTION_RESTORED` 也映射到同一个 `conferenceConnectionEstablished` action。

- 状态提交点：`CONFERENCE_JOINED` 的 reducer 分支；`CONFERENCE_LEFT` 才清理会议引用。
- 失败责任方：监听器只派发 action；副作用失败由对应 middleware 记录或转为通知，不应阻断 reducer 的状态迁移。
- 材料边界：具体 XMPP stanza、Jicofo 分配与 JVB 协商细节不在本仓库，材料未说明。

### 失败恢复与退出

读图目标：先看容量与分片两类“可恢复”失败，再看时间限制与不可恢复错误的终止路径。

```mermaid
sequenceDiagram
  accTitle: 满员与分片变更时谁负责重连
  participant Conf as JitsiConference
  participant MW as 会议中间件
  participant Conn as 连接动作
  participant Config as 配置加载
  participant SDK as JitsiConnection
  Conf-->>MW: CONFERENCE_FAILED
  alt 最大人数且支持访客
    MW->>MW: 检查重试标志
    MW->>Conn: disconnect true
    MW->>Conn: setPreferVisitor true
    MW->>Conn: connect
    Conn->>SDK: 创建访客连接
    Note over MW: retryAsVisitorOnMaxError 置 false
  else 分片变更
    MW->>Conn: disconnect
    MW->>Config: loadConfig url
    alt 配置加载成功
      Config-->>MW: config
      MW->>Conn: setConfig 后 connect
    else 配置加载失败
      MW->>Conn: 复用当前配置 connect
    end
  end
```

满员分支只有在错误参数声明 `visitorsSupported === 'true'`、没有可恢复的旧配置、且 `retryAsVisitorOnMaxError` 仍为真时，才断开、设置 `preferVisitor` 并重新连接；重试前先把标志置 false，`CONFERENCE_JOINED` 时再重置为 true，因此 ==每个成功加入的周期最多重试一次 visitor==。分片变更在 `enableForcedReload` 开启时直接 `reloadNow()`；否则先发起 `disconnect()`，再 `loadConfig`，成功则 `setConfig` 后 `connect()`，失败则按注释复用当前 `window.config` 直接重连。

- 状态提交点：visitor 重试的提交是 `SET_PREFER_VISITOR` 与新的 `CONNECTION_WILL_CONNECT`；分片重连的提交是 `SET_CONFIG` 后新的连接。
- 同步/异步：`dispatch(disconnect())` 在分片分支中未被 await，重连发生在 `loadConfig` 的 Promise 之后；源码没有额外屏障保证旧连接清理一定先完成，材料未说明该顺序在所有网络条件下都成立。

```mermaid
sequenceDiagram
  accTitle: 终止类失败如何清理会议与连接
  participant Conf as JitsiConference
  participant MW as 会议中间件
  participant UI as 通知界面
  Conf-->>MW: CONFERENCE_FAILED
  alt 时间限制
    MW->>UI: 显示时间限制提示
    Note over MW: 不重试，会议已结束
  else 不可恢复错误
    MW->>Conf: leave 不可恢复原因
    Conf-->>MW: 离开结果
    Note over MW: 失败只记录日志，状态由 LEFT 清理
  end
```

时间限制分支只提示、不重试；`!error.recoverable` 时调用 `conference.leave(UNRECOVERABLE_ERROR)`，离开失败只记录日志，最终由 `CONFERENCE_LEFT` 清理状态。

- 失败责任方：会议 middleware 负责分类与发起恢复；连接动作负责新连接；`conference.js` 的 `ConferenceConnector` 对 FOCUS/ICE/VIDEOBRIDGE 等错误执行 leave 后断开连接；终止路径的提交是 `CONFERENCE_LEFT`。

## 关键机制与设计取舍

下面四项机制是这套客户端最值得迁移的部分：事件桥接、可取消资源创建、单次重协商替换、有界失败恢复。每项先给出机制图，再解释约束、竞态与代码。

### 机制：SDK 事件到 Redux 的单向桥接

读图目标：看清 SDK 事件如何变成 action，以及旧对象的事件为什么会被丢弃。

```mermaid
flowchart TD
  accTitle: SDK 事件到 Redux 状态的单向桥接
  A([SDK 事件]):::entry --> B[监听器转 action]:::core
  B --> C{对象身份匹配}:::core
  C -->|是| D[Reducer 更新状态]:::core
  C -->|否| E[丢弃旧对象事件]:::warn
  D --> F[UI 重渲染]:::ok
  B --> G[中间件执行副作用]:::async
```

桥接的约束是“单向 + 身份可判定”：监听器只负责把 SDK 事件翻译成 action，action 携带触发它的 `connection` 或 `conference` 对象；reducer 在写入前比较当前对象，旧对象的迟到事件直接返回原状态。middleware 可以在 reducer 前后执行副作用，但最终状态仍由 reducer 决定。这样做的代价是每个 SDK 事件都要显式映射，Web 的 `conference.js._setupListeners` 与 `createConference` 路径的 `_addConferenceListeners` 因此存在两份相似映射；收益是 UI 不依赖 SDK 的调用时序，旧会话事件不会污染新会话。

`react/features/base/conference/actions.any.ts` 中的事件映射节选（注释为讲解补充）：

```ts
// 同一个 action 覆盖两种网络路径：P2P 先胜出时 ESTABLISHED 可能被跳过
conference.on(
    JitsiConferenceEvents.CONNECTION_ESTABLISHED,
    (..._args: any[]) => dispatch(conferenceConnectionEstablished(conference)));
conference.on(
    JitsiConferenceEvents.CONNECTION_RESTORED,
    (..._args: any[]) => dispatch(conferenceConnectionEstablished(conference)));

// 离开事件先清时间戳，再派发 LEFT；顺序影响 UI 看到的中间状态
conference.on(
    JitsiConferenceEvents.CONFERENCE_LEFT,
    (..._args: any[]) => {
        dispatch(conferenceTimestampChanged(0));
        dispatch(conferenceLeft(conference));
    });
```

`react/features/base/connection/reducer.ts` 中的身份比较节选（注释为讲解补充）：

```ts
function _connectionFailed(state, { connection, error }) {
    const connection_ = _getCurrentConnection(state);

    // 只接受当前连接或正在连接的对象的失败事件；旧连接迟到的事件直接丢弃
    if (connection_ && connection_ !== connection) {
        return state;
    }

    let preferVisitor;

    // 会议尚未开始时保留访客偏好，等会议开始后可再次尝试
    if (error.name === JitsiConnectionErrors.NOT_LIVE_ERROR) {
        preferVisitor = state.preferVisitor;
    }

    return assign(state, {
        connecting: undefined,
        connection: undefined,
        error,
        passwordRequired:
            error.name === JitsiConnectionErrors.PASSWORD_REQUIRED
                ? connection : undefined,
        preferVisitor,
        serverFeatures: undefined
    });
}
```

- 类型保证的是字段形状与可空性；==“事件属于当前对象”只能靠运行时引用比较==。`IConnectionState` 的 `connection` 与 `connecting` 都是 `any` 或结构类型，编译器不会阻止把旧对象写入。
- 顺序约束：`_conferenceFailed` 先 `next(action)` 再执行恢复副作用，`_trackAddedOrRemoved` 则在本地轨道加入会议成功后才 `next(action)`；不同 middleware 的 `next` 时机不同，迁移时要明确“状态先提交还是副作用先完成”。
- 迁移建议：为事件 action 携带关联对象 id 或实例引用，并在 reducer 入口做身份校验；边界测试是“先建立连接 B，再让连接 A 触发失败”，预期 B 的 `connecting` 不被清空。

### 机制：可取消的本地轨道创建

读图目标：看清取消发生在采集 Promise settle 之前时，谁负责释放已经拿到的轨道。

```mermaid
sequenceDiagram
  accTitle: 采集取消后谁释放已经拿到的轨道
  participant Caller as 调用方
  participant Tracks as 轨道动作
  participant SDK as JitsiMeetJS
  participant Reducer as tracks reducer
  participant MW as 会议中间件
  Caller->>Tracks: createLocalTracksA
  Tracks->>Reducer: TRACK_WILL_CREATE
  Tracks->>SDK: createLocalTracks
  Caller->>Tracks: cancel gumProcess
  Tracks->>Tracks: canceled 置 true
  alt 采集随后成功
    SDK-->>Tracks: JitsiTrack
    Tracks->>Tracks: dispose 轨道
    Tracks->>Reducer: TRACK_CREATE_CANCELED
  else 采集随后失败
    SDK-->>Tracks: 采集错误
    Tracks->>Reducer: TRACK_CREATE_CANCELED
  end
  Note over Reducer,MW: stub 被移除，不产生 TRACK_ADDED
```

取消是协作式的：`gumProcess.cancel()` 只把 `canceled` 置 true 并返回原 Promise，不在采集完成前强行释放资源。Promise 成功回调先检查 `canceled`，若已取消则 `_disposeTracks` 后派发 `TRACK_CREATE_CANCELED`；失败回调若已取消则直接派发取消，否则派发 `TRACK_CREATE_ERROR`。reducer 收到取消/错误后按 `mediaType` 移除本地 stub，因此不会出现“取消后仍留下 pending 轨道”的状态；`destroyLocalTracks` 会先 `_cancelGUMProcesses` 等待所有 pending 采集 settle，再统一 dispose 本地轨道，避免在 `getUserMedia` 返回前释放不存在的资源。

`react/features/base/tracks/actions.any.ts` 中的取消等待与释放节选（注释为讲解补充）：

```ts
function _cancelGUMProcesses(getState) {
    // 单个取消失败只记录，不阻断其余 pending 采集的等待
    const logError = (error: Error) => logger.error('gumProcess.cancel failed', JSON.stringify(error));

    return Promise.all(
        getState()['features/base/tracks']
            .filter(t => t.local)
            .map(({ gumProcess }: any) =>
                // cancel 返回原 Promise；这里等待它 settle，确保原生采集回调已返回
                gumProcess?.cancel().catch(logError)));
}

export function _disposeAndRemoveTracks(tracks) {
    return (dispatch) =>
        // 先 dispose 再派发 REMOVED；dispose 可能因已释放而拒绝，_disposeTracks 会忽略该错误
        _disposeTracks(tracks)
            .then(() => Promise.all(tracks.map(t => dispatch(trackRemoved(t)))));
}
```

- 竞态边界：如果 `cancel()` 发生在采集 resolve 之后、`trackAdded` 之前，`canceled` 已置 true，成功回调会走 dispose 分支，否则会留下 ::warning[取消后仍残留 pending 轨道]；如果发生在 `TRACK_ADDED` 之后，`gumProcess` 已不在状态中，取消对已就绪轨道无效，需要走 `trackRemoved` 或替换路径。
- 所有权边界：`trackAdded` 用 `WeakMap` 记录自己注册的 remover，`trackRemoved` 只执行这些 remover，不调用 `removeAllListeners`；单测验证库自身监听器在移除后仍被触发一次，重新加入后应用侧 `TRACK_UPDATED` 只产生一次。
- 迁移建议：把“取消请求”和“资源释放”拆成两个阶段，并在资源创建成功后再次检查取消标志；边界测试是“先 cancel 再 resolve”，预期不产生 `TRACK_ADDED`、状态中无该类型本地轨道。

### 机制：替换轨道只触发一次重协商

读图目标：理解为什么不是先 remove 再 add，以及旧轨道为什么必须在替换之后才 dispose。

```mermaid
sequenceDiagram
  accTitle: 替换轨道为什么只触发一次协商
  participant UI as 用户操作
  participant Tracks as 轨道动作
  participant Conf as JitsiConference
  participant Store as Redux Store
  UI->>Tracks: replaceLocalTrack old new
  Tracks->>Conf: replaceTrack old new
  Conf-->>Tracks: 协商完成
  Tracks->>Store: 释放旧轨道并写入新轨道
  Note over Tracks,Store: 旧轨道在替换后 dispose
  alt 没有会议
    Tracks->>Store: 只更新 Redux 轨道列表
  end
```

`replaceLocalTrack` 先取当前会议（参数优先，否则从 store 取），有会议时只调用一次 `conference.replaceTrack(old, new)`，然后才派发 `replaceStoredTracks`。后者先 `_disposeAndRemoveTracks([old])`，再根据新轨道的静音状态派发 `setAudioMuted/setVideoMuted/setScreenshareMuted`，最后 `_addTracks([new])`。源码注释说明 dispose 必须放在替换之后：如果先 dispose，旧轨道会自己触发一次 offer/answer，导致额外协商。`_addLocalTracksToConference` 又用 `conference.getLocalTracks()` 去重，因为 `replaceTrack` 可能已经把新轨道放入会议的本地轨道列表；这个双重检查避免了“同一轨道被加入两次”导致的协商失败。

`react/features/base/tracks/actions.any.ts` 中的替换节选（简化示意：省略 analytics 与日志；注释为讲解补充）：

```ts
export function replaceLocalTrack(oldTrack, newTrack, conference?) {
    return async (dispatch, getState) => {
        conference || (conference = getState()['features/base/conference'].conference);

        // 只做一次 replace，避免 remove + add 两轮重协商
        if (conference) {
            await conference.replaceTrack(oldTrack, newTrack);
        }

        // 会议替换完成后再更新 Redux；旧轨道的 dispose 也放在这里
        return dispatch(replaceStoredTracks(oldTrack, newTrack));
    };
}

function replaceStoredTracks(oldTrack, newTrack) {
    return async (dispatch) => {
        if (oldTrack) {
            // dispose 放在 replace 之后：此时旧轨道已从会议移除，不会自行再触发 o/a
            await dispatch(_disposeAndRemoveTracks([ oldTrack ]));
        }

        if (newTrack) {
            // 新轨道的静音状态要反向驱动应用的静音状态，否则 UI 会显示旧状态
            const setMuted = newTrack.isVideoTrack()
                ? (newTrack.getVideoType() === VIDEO_TYPE.DESKTOP ? setScreenshareMuted : setVideoMuted)
                : setAudioMuted;
            dispatch(setMuted(newTrack.isMuted()));
            await dispatch(_addTracks([ newTrack ]));
        }
    };
}
```

- 不变量：一次替换对应一次 `replaceTrack`；旧轨道在替换成功后释放；新轨道写入 Redux 时，应用的静音状态与新轨道一致，遵循 ::principle[先完成远端替换，再释放旧资源]。
- 失败边界：如果 `conference.replaceTrack` 拒绝，`replaceStoredTracks` 不会执行，Redux 仍保留旧轨道；调用方需要处理拒绝并决定是否重试或保留旧设备。
- 迁移建议：把“协商”和“本地状态提交”分成两步，先完成远端替换再释放旧资源；边界测试是“替换成功后断言 `replaceTrack` 调用一次、旧轨道 `dispose` 发生在 `replaceTrack` 之后、`addTrack` 没有重复调用”。

### 机制：有界恢复与错误分类

读图目标：看清哪些失败可以重试、哪些只能终止，以及重试预算由谁维护。

```mermaid
flowchart TD
  accTitle: 会议失败后进入哪个恢复分支
  A([CONFERENCE_FAILED]):::entry --> B{错误类型}:::core
  B -->|最大人数| C{支持访客}:::core
  C -->|是| D[断开并重连访客]:::warn
  C -->|否| E[提示人数已满]:::danger
  B -->|分片变更| F[重载配置后重连]:::warn
  B -->|时间限制| G[提示并结束]:::danger
  B -->|其他错误| H[按 recoverable 清理]:::warn
```

恢复策略的核心是“先分类、再决定是否重试”：`CONFERENCE_MAX_USERS` 只有在服务端声明支持访客且没有旧配置可恢复时才尝试 visitor；重试预算由模块级布尔 `retryAsVisitorOnMaxError` 维护，重试前置 false、`CONFERENCE_JOINED` 时重置 true，因此不会无限循环。`SHARD_CHANGED_ERROR` 走“先更新配置再重连”的路径，配置加载失败时退回当前 `window.config`，保证至少能尝试重连；`CONFERENCE_TIME_LIMIT` 是明确终态，不重试；`!error.recoverable` 的会议失败会调用 `leave(UNRECOVERABLE_ERROR)` 释放资源。连接失败还会被 `_connectionFailed` 转成当前会议的 `CONFERENCE_FAILED`，并复制 `recoverable` 标志，避免把可恢复失败误判为不可恢复。

`react/features/base/conference/middleware.any.ts` 中的 visitor 重试节选（注释为讲解补充）：

```ts
if (retryAsVisitor && !newConfig && retryAsVisitorOnMaxError) {
    // 先消耗重试预算，确保同一周期内不会再次进入这个分支
    retryAsVisitorOnMaxError = false;

    logger.info('On max user reached will retry joining as a visitor');

    // 先断开旧连接，再带访客偏好重连；disconnect 返回 Promise，这里等待它完成
    dispatch(disconnect(true)).then(() => {
        dispatch(setPreferVisitor(true));
        return dispatch(connect());
    });
}
```

`react/features/base/conference/middleware.any.ts` 中的分片重连节选（注释为讲解补充）：

```ts
} else if (!enableForcedReload && error?.name === JitsiConnectionErrors.SHARD_CHANGED_ERROR) {
    // 分片变更后必须换配置；先取当前 URL，没有 URL 就放弃重连
    const { locationURL } = getState()['features/base/connection'];
    if (!locationURL) {
        logger.error('No locationURL!');
        return result;
    }

    dispatch(disconnect());
    dispatch(configWillLoad(locationURL));

    // 重新拉取配置；成功后 setConfig 再连接，失败则沿用当前 window.config
    const { room } = getState()['features/base/conference'];
    const url = buildConfigURL(locationURL, room);
    loadConfig(url).then(config => {
        dispatch(setConfig(config));
        dispatch(connect());
    }).catch(() => {
        dispatch(connect());
    });
}
```

| 失败类型 | 判定条件 | 动作 | 重试预算与终态 |
| --- | --- | --- | --- |
| `CONFERENCE_MAX_USERS` | 参数 `visitorsSupported === 'true'`、无旧配置可恢复、标志为真 | 断开、设置 `preferVisitor`、重连 | 每个成功加入周期最多一次；`CONFERENCE_JOINED` 重置 |
| `SHARD_CHANGED_ERROR` | `enableForcedReload` 为假 | 断开、加载新配置、重连 | 配置加载失败仍用当前配置重连；没有显式次数上限 |
| `CONFERENCE_TIME_LIMIT` | 房间时间限制 | 显示提示 | 不重试，终态 |
| `!error.recoverable` | 错误被标记为不可恢复 | `leave(UNRECOVERABLE_ERROR)` | 离开失败只记录日志，状态由 `CONFERENCE_LEFT` 清理 |
| `CONNECTION_FAILED` | 连接失败 | 转为匹配会议的 `CONFERENCE_FAILED`，复制 `recoverable` | 由会议失败分支决定 |

- 竞态边界：`retryAsVisitorOnMaxError` 是模块级变量，多个会议实例共享同一预算；源码通过“成功加入后重置”避免长期锁死，但并发失败时仍可能只允许其中一个重试。
- 顺序边界：分片分支的 `dispatch(disconnect())` 没有被 await，重连依赖 `loadConfig` 的异步完成；迁移时应把“旧连接清理完成”作为新连接的前置条件，或显式等待 disconnect。
- 迁移建议：把错误分类做成纯函数表，把重试预算放在会话对象而不是模块级变量；边界测试是“连续触发两次满员错误”，预期只发生一次 visitor 重连；以及“触发时间限制错误”，预期不产生新的连接，从而得到 ::success[重试次数有上限且终态不重连]。

## 实践建议与设计启示

### 最值得复用的设计与迁移对照

下表把原项目的约束、可保留原则、换到新场景要调整的部分和验证方法放在一起。迁移时优先保留“状态归属清晰、失败有终态、异步资源可取消”三条，而不是照搬具体 action 名称。

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| WebRTC SDK 事件异步且可能来自旧对象 | 事件适配层只把事件转成带身份信息的 action；reducer 做身份校验 | 新场景可能用 WebSocket/SSE/任务回调；把“对象身份”换成 session id 或 job id | 新会话建立后让旧会话事件到达，断言新状态不被覆盖 |
| `getUserMedia` 耗时且可取消 | 先写 pending stub，再在资源就绪后替换；取消只置标志，settle 后释放 | 新场景可能是文件上传、模型加载、长任务；把媒体类型换成资源类型 | 取消发生在完成之前，断言没有 ready 记录、没有资源泄漏 |
| 一次替换优于 remove + add | 先完成远端替换，再释放旧资源；状态提交放在替换成功后 | 新场景可能是版本切换、连接切换；要明确“先切后删”的顺序 | 替换失败时旧资源仍在；替换成功后旧资源只释放一次 |
| 失败需要区分可恢复与终态 | 错误分类 + 重试预算 + 终态清理 | 新场景可能是队列重试、上游限流；把预算放到任务对象并记录重试次数 | 连续触发同一可重试错误，断言重试次数有上限；终态错误不产生新任务 |
| iframe 跨域且多实例共存 | 作用域隔离 + origin 白名单 + 命令白名单 + 握手 | 新场景可能是插件沙箱、微前端；把 scope 换成 instance id，并考虑协议版本 | 两个实例同时存在，发给 A 的消息不触发 B；未知命令被拒绝 |
| SDK 与客户端发布节奏不同 | 固定版本 + 薄适配层 + 显式升级流程 | 新场景可能是模型供应商、浏览器 API；为能力检测保留显式失败路径 | 旧版本缺少新方法时应显式失败，而不是静默跳过 |

### 最小接入：从宿主页面到会议运行时

读图目标：把上手所需的文件、配置和组件串成一条可执行的接入链路。

```mermaid
flowchart TD
  accTitle: 从宿主页面到会议运行时的最小接入链路
  A[宿主页面]:::entry --> B[外部 API 脚本]:::core
  B -->|创建 iframe| C[会议 iframe]:::core
  C --> D[应用主包]:::core
  D --> E[SDK 库]:::external
  F[运行时配置]:::store --> D
  D --> G[会议后端]:::external
  B -.->|消息通道| D
```

接入只需要三类文件/配置：宿主页面加载 `external_api.js` 并创建 `JitsiMeetExternalAPI`；会议 iframe 加载 `app.bundle.js` 与运行时 `config.js`；`config.js` 提供 `hosts`、`bosh`、`websocket` 等连接参数。部署边界沿用前文的运行边界图：静态资源与信令经反向代理，媒体直达 JVB，TURN 只在中继场景出现。仓库的 `doc/examples/api.html` 给出了最小示例，下面的片段在其基础上增加了 `ready` 与 `videoConferenceJoined` 监听，以及一个命令调用。

宿主页面最小示例（基于 `doc/examples/api.html`，注释为讲解补充）：

```html
<script src="https://meet.jit.si/external_api.js"></script>
<div id="meet"></div>
<script>
  // 宿主侧只依赖 UMD 全局 JitsiMeetExternalAPI；iframe 内是独立运行时
  const api = new JitsiMeetExternalAPI('meet.jit.si', {
    roomName: 'JitsiMeetAPIExample',
    parentNode: document.querySelector('#meet'),
    // startWithAudioMuted 是运行时配置项，可覆盖默认静音策略
    configOverwrite: { startWithAudioMuted: true },
    interfaceConfigOverwrite: {}
  });

  // ready 是 API 初始化握手事件；收到后再发命令，避免消息早于监听器注册
  api.addListener('ready', () => console.log('iframe API ready'));
  api.addListener('videoConferenceJoined', () => {
    // 命令名使用宿主侧 camelCase；应用侧会映射为 kebab-case
    api.executeCommand('displayName', '小王');
  });
</script>
```

运行时 `config.js` 关键字段（简化示意，实际文件由部署生成）：

```js
var config = {
    hosts: {
        domain: 'jitsi-meet.example.com',
        muc: 'conference.jitsi-meet.example.com'
    },
    bosh: 'https://jitsi-meet.example.com/http-bind',
    websocket: 'wss://jitsi-meet.example.com/xmpp-websocket'
};
```

部署组件与观察点：

| 组件 | 客户端如何到达 | 关键配置/边界 | 常见观察点 |
| --- | --- | --- | --- |
| 反向代理与静态资源 | HTTPS 获取 `app.bundle.js`、`external_api.js`、`config.js` | 证书、路径前缀 | 页面 404、脚本加载失败、混合内容被浏览器拦截 |
| Prosody | WSS 或 BOSH 承载 XMPP 信令 | `hosts.domain`、`websocket`、`bosh` | 连接超时、鉴权失败、`CONNECTION_FAILED` |
| Jicofo | 通过 Prosody 加入会议控制面 | `focus`、会议容量策略 | 会议创建失败、满员、`CONFERENCE_FAILED` |
| JVB | 浏览器经 WebRTC 直达 | 媒体端口、ICE 候选 | 信令成功但无媒体、ICE 失败 |
| TURN | ICE 直连失败时中继 | 部署侧 TURN 配置 | 部分网络可用、部分网络黑屏 |

### 选型：自建、嵌入还是基于 SDK 定制

读图目标：先按“是否已有会议服务、是否需要深度定制”选择接入方式，而不是先选组件。

```mermaid
flowchart TD
  accTitle: 选择自建、嵌入还是基于 SDK 定制的决策路径
  A([接入需求]):::entry --> B{已有可用会议服务}:::core
  B -->|是| C{只需嵌入会议}:::core
  C -->|是| D[使用 iframe API]:::ok
  C -->|否| E[基于 lib-jitsi-meet 定制]:::ok
  B -->|否| F{需要完全自建}:::core
  F -->|是| G[自建信令与媒体后端]:::ok
  F -->|否| H[使用 JaaS 托管服务]:::ok
```

如果已经有可用的 Jitsi 部署，优先用 iframe API：它把会议应用放在 iframe 内，宿主只通过命令/事件通信，升级会议应用不需要改宿主代码；代价是命令/事件协议成为兼容性契约。需要自定义媒体处理、信令或 UI 时，才直接基于 `lib-jitsi-meet` 构建应用，此时需要自己承担连接、会议、轨道与恢复逻辑。没有现成服务时，自建 Prosody/Jicofo/JVB 获得完整控制权，但部署、证书、TURN、扩容和监控都由自己负责；不想承担这些运维成本则使用 JaaS。README 明确把自建部署与 JaaS 作为两条路径，本仓库的 iframe API 与 `lib-jitsi-meet` 是两种集成粒度。

### 排障：先看症状，再定位边界

读图目标：把可观察症状映射到客户端组件或后端边界，避免在错误层反复重试。

```mermaid
flowchart TD
  accTitle: 会议接入问题的症状与下一步检查
  A([可观察症状]):::entry --> B{症状类型}:::core
  B -->|连接失败| C[检查 WebSocket 与 BOSH]:::warn
  B -->|嵌入无响应| D[检查 API_ID 与 JWT]:::warn
  B -->|轨道为空| E[检查 pending 与权限]:::warn
  B -->|反复重连| F[检查分片与配置加载]:::warn
  C --> G[核对反向代理与 Prosody]:::core
  D --> G
  E --> H[核对 getUserMedia 与会议拒绝]:::core
  F --> G
```

- **连接失败**：先看 `config.js` 的 `websocket`/`bosh` 与反向代理是否可达，再看 `CONNECTION_FAILED` 的 `error.name`；不要先怀疑轨道逻辑。
- **嵌入无响应**：检查 iframe URL 是否带 `jitsi_meet_external_api_id`，或 URL 是否带 JWT；否则 `shouldBeEnabled()` 为假，`API.init()` 不会注册命令。还要检查 `ready` 是否到达、命令名是否在白名单。
- **轨道为空**：先看 `features/base/tracks` 是否有 pending stub 或 `TRACK_CREATE_ERROR`；再看浏览器权限与 `getUserMedia` 错误。若采集成功但会议拒绝，查看 `_trackAddedOrRemoved` 的日志与 `TRACK_CREATE_CANCELED`。
- **反复重连**：检查是否触发 `SHARD_CHANGED_ERROR` 或 `CONFERENCE_MAX_USERS`；查看 `enableForcedReload`、`visitorsSupported` 与 `retryAsVisitorOnMaxError` 的日志，确认是否进入预期分支。
- **材料未说明**：Prosody/Jicofo/JVB 的内部状态、TURN 凭据配置、服务端持久化与具体 XMPP stanza 流程不在本仓库；需要结合部署文档与对应后端仓库继续定位。

### 哪些设计值得迁移，哪些可以简化

- **状态归属清晰**：连接、会议、轨道各自持有生命周期；旧对象事件不能覆盖新对象。
- **异步资源可取消**：先占位、后替换；取消与释放分阶段，避免资源泄漏。
- **失败有明确终态或预算**：可重试错误有次数上限，终态错误不制造新连接。

当系统只有一个入口、没有旧对象事件竞争时，可以简化掉身份校验和双适配器；当资源创建很快且不可取消时，可以省掉 pending stub；当宿主与会议应用同源且共享运行时，可以省掉 postMessage 协议层。

```mermaid
classDiagram
  accTitle: 简化后保留哪些契约
  class N0["保留的契约"]
  class N1["状态迁移"]
  class N2["当前对象"]
  class N3["资源释放"]
  class N4["重入"]
  class N5["失败"]
  class N6["重试"]
  N0 ..> N1 : 约束
  N1 ..> N2 : 只接受当前对象
  N0 ..> N3 : 约束
  N3 ..> N4 : 可重入
  N0 ..> N5 : 约束
  N5 ..> N6 : 不会无限重试
```

简化后仍要保留的契约是：每次状态迁移只接受当前对象、资源释放可重入、失败不会无限重试。

## 参考来源

### 相关高星 GitHub 仓库

- [jitsi/lib-jitsi-meet](https://github.com/jitsi/lib-jitsi-meet)：低层 JavaScript 音视频 API，帮助理解 `JitsiConnection`、`JitsiConference`、`JitsiTrack` 与事件边界。
- [jitsi/jicofo](https://github.com/jitsi/jicofo)：会议焦点组件，帮助理解 Jicofo 在控制面中如何创建会议、选择 bridge 并管理资源。
- [jitsi/jitsi-videobridge](https://github.com/jitsi/jitsi-videobridge)：SFU 媒体转发组件，帮助理解媒体为何不经过应用层反向代理。

### 相关深度文章与官方资料

- [Jitsi Meet Architecture](https://jitsi.github.io/handbook/docs/architecture/)：官方架构指南，帮助把客户端组件放回 Prosody、Jicofo、JVB 的整体协作中。
- [Self-Hosting Guide - Overview](https://jitsi.github.io/handbook/docs/devops-guide/)：官方自托管指南，帮助理解部署边界、证书与组件依赖。
- [IFrame API](https://jitsi.github.io/handbook/docs/dev-guide/dev-guide-iframe/)：官方 iframe API 文档，帮助核对 `JitsiMeetExternalAPI` 的构造参数、命令与事件用法。
