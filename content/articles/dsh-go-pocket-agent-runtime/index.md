---
slug: dsh-go-pocket-agent-runtime
title: DSH Go 源码导读：把编码 Agent 装进口袋的运行时边界
summary: 从一次手机端编码任务出发，拆解 DSH Go 如何用统一载波、连接世代、远端白名单、追加日志与回合围栏，把本机与远程 Agent 装进同一套客户端。
topics:
- ai-coding
- agent-orchestration
tags:
- architecture
- runtime
- streaming
- multi-agent
- protocol
language: zh
status: published
access: free
published_at: 2026-12-25T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/ccch1mneyyy/dsh-go
  references: []
  generated_at: 2026-12-25T11:49:06.800Z
---

## 核心结论

DSH Go 的核心不是聊天界面，而是用**统一载波**把本机回环、SSH 转发和 Noise 隧道的访问折叠进 `DshCarrier`，让上层只面对 `DshRpc` 与 `DshMux` 两套协议。

- **连接世代**按连接管理：流在断线时直接失败，由上层重开；审批请求重投时保留 `eventId` 供消费方去重，持久事件按 `seq` 补齐。
- 远端不是透明管道：`harnessRemoteAllowlist` 与 `_canReplay` 明确限制可重放请求，避免写入被重复执行。
- 多 Agent 协作不设中心调度：Hive 用单写者追加日志和确定性折叠得到任务板，AgentHub 用 `turnToken` 围栏管理取消与并发槽位。

## 背景

DSH Go 是 DeepSeek Harness 的社区客户端：Flutter 写界面，Dart 写协议，Node 侧运行带补丁的 DSH 引擎。手机可以直接跑本机引擎，也可以经 SSH 或加密隧道遥控电脑。本文核对的是提交 `9a2c6fe`。

仓库的复杂度不在页面数量，而在进程边界：引擎可能在本机回环、电脑上的独立 Agent 主机，或经 Noise 隧道到达。同一套会话 API 必须同时覆盖这三种情况。

本文只沿一条真实用例展开：手机发起编码任务，本机引擎执行；同一台手机再连接电脑，把外部 Agent 拉进 Hive 群。以下路径与符号均从仓库源码与设计文档核对。

## 深入分析

下面先给出系统组件图，再按子系统拆解组件、运行链路与四项关键机制；图只画材料能证实的依赖与状态。文中称“设计取舍”之处，是依据代码分支与仓库文档的工程解读，不代表作者原意。

## 系统全景

周五晚上，用户在 Android 手机上用 DSH Go 新建会话，让 Agent 修改仓库并运行测试；手机同时连接家里的 Mac，准备把 Claude Code 拉进一个 Hive 群做交叉复查。

约束有三个：手机可能被系统回收，网络会断；本机与远程主机的协议版本可能不同；多个 Agent 共享任务，但不能互相覆盖状态。

```mermaid
flowchart TD
    accTitle: 一次手机任务跨越的组件边界
    subgraph Client[端侧进程]
        UI([手机或桌面界面]):::entry
        Conn[连接装配与会话层]:::core
    end
    subgraph Edge[传输边界]
        Carrier[本机或远程载波]:::core
    end
    subgraph Host[宿主进程]
        Engine[补丁 DSH 引擎]:::core
        Bridge[dsh-go 桥]:::core
        Hub[Agent 主机]:::core
        Hive[(蜂巢日志)]:::store
    end
    LLM[模型供应商]:::external
    UI --> Conn
    Conn --> Carrier
    Carrier -->|会话协议| Engine
    Carrier -->|App 协议| Bridge
    Bridge -->|宿主服务| Engine
    Bridge --> Hub
    Hub --> Hive
    Engine --> LLM
```

端侧只负责“用户要连谁”和“会话要显示什么”，`Carrier` 把本机 HTTP/WS 与经 SSH、Noise 隧道承载的远程协议折叠成同一种载波。宿主侧则把 DSH 引擎、桥接插件、外部 Agent 主机和蜂巢日志分开：引擎管会话与模型回合，桥管 App 专属协议，Hub 管外部 Agent 进程。

==会话语义不随载波改变==，但载波能力可以不同：远端没有流上行，本机有；桥接插件在部分主机上可能缺失。组件边界因此按“可替换的传输”和“可降级的能力”来切，而不是按页面或功能菜单来切。

::principle[传输可替换，能力必须协商]

| 功能 | 子系统与组件 | 调用方 | 输入到输出 | 状态归属 | 源码位置或符号 |
| --- | --- | --- | --- | --- | --- |
| 应用外壳与主机切换 | 客户端；连接装配 | 界面 | 主机选择到 `HostConnection` | 当前主机、连接缓存 | `app/lib/state/connection_state.dart` 的 `_connectionForHost` |
| 会话与事件流 | 客户端；`DshClient` 与 `DshMux` | 界面、领域层 | `prompt` 与 `watch` 到 RPC、事件流 | 连接世代、逻辑流 | `packages/dsh_client/lib/src/session_api.dart` 的 `watch`；`mux.dart` 的 `DshMux` |
| 远端传输 | 传输；`RemoteTunnelCarrier` | `DshClient` | 端点与参数到 `RpcResult` 或 `MuxLink` | 隧道会话、端点白名单 | `packages/dsh_remote/lib/src/carrier/tunnel_carrier.dart` |
| 本机引擎 | 运行时；启动与补丁链 | 原生宿主 | 锁定版本到可启动进程 | profile、安装层 | `runtime/build-runtime.sh`、`runtime/boot/local-web.mjs`、`runtime/patches/pins.json` |
| 宿主桥 | 运行时；`dsh-go-bridge` | App、插件 | HTTP 或 WS 到路由结果 | 占用报告、订阅、连接 | `runtime/bridge/dsh-go-bridge/lib/index.js`、`native/routes.js` |
| 外部 Agent | 宿主；`AgentHub` | 桥或独立主机 | 会话命令到事件日志 | live 会话、队列、取消状态 | `runtime/agent-host/lib/agents/hub.js` |
| 蜂巢协作 | 宿主；Hive Feed 与 Room | `AgentHub`、界面 | 记录到任务板 | 追加日志、游标 | `runtime/bridge/dsh-go-bridge/lib/hive/feed.js`、`node.js`、`room.js` |

把客户端、传输和宿主拆开，是为了让“断线重连”和“协议兼容”各自只在一个层里发生。若把桥接路由塞进 Dart 客户端，App 每次发版都要追着插件协议走；若把 Hive 状态放进界面，换一台设备就看不到同一份群记录。

### 设计与实践

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 载波、协议、宿主能力三层分离；上层只依赖稳定接口。 |
| 不变量 | 业务错误与传输故障分开；会话数据不依赖具体链路。 |
| 可迁移实践 | 适用条件是需要本机与远程共用一套 API；代价是维护白名单和错误分类。更简单的替代是只支持本机 HTTP；最小契约是 `call`、`openLink`、`close` 与稳定的错误码。边界测试：断网重连后旧通知不出现，审批同 `eventId` 只展示一次。 |

## 核心组件逐一拆解

### 子系统 A：客户端与统一会话层

#### 组件：连接装配

读图目标：看清主机类型如何一步落到可复用的 `HostConnection`。

```mermaid
flowchart TD
    accTitle: 主机类型如何决定连接入口
    A([选中主机]):::entry --> B{本机还是远程}:::core
    B -->|本机| C[本机连接控制器]:::core
    B -->|SSH| D[远程连接控制器]:::core
    B -->|中继| D
    B -->|电脑| D
    C --> E[本机 HTTP 与 WS]:::core
    D --> F[隧道或转发载波]:::external
    E --> G[主机连接对象]:::ok
    F --> G
```

`connection_state.dart` 把主机选择翻译成可复用的 `HostConnection`，它不渲染界面，也不直接发 RPC。`HostKind.local` 落到 `localConnectionProvider`，由本机运行时提供的地址与 token 建立连接；`ssh`、`relay`、`computer` 交给 `remoteConnectionProvider`，后者可能先走 SSH 转发，再连接远端 HTTP 或 Agent 主机。

`_connectionForHost` 对未知 SSH 主机还有一条回退：列表尚未加载时先返回默认连接，避免界面在启动瞬间闪空。这里的状态由 Riverpod 持有，切换主机只会重建消费者，不会让旧连接继续向前端推送。

下面是 `app/lib/state/connection_state.dart` 中 `_connectionForHost` 的节选与简化，注释为讲解补充：

```dart
AsyncValue<HostConnection?> _connectionForHost(Ref ref, HostRef host) {
  final fallback = ref.watch(defaultHostProvider);
  AsyncValue<HostConnection?> defaultConnection() =>
      fallback.isThisComputer
          ? ref.watch(remoteConnectionProvider(fallback))
          : ref.watch(localConnectionProvider);
  switch (host.kind) {
    case HostKind.local:
      return defaultConnection();
    case HostKind.ssh:
      final known = ref.watch(
        hostsProvider.select((s) => !s.loaded || s.sshById(host.id) != null),
      );
      if (!known) return defaultConnection(); // 列表未就绪时先沿用默认连接。
      final loaded = ref.watch(hostsProvider.select((s) => s.loaded));
      if (!loaded) {
        return ref.watch(hostsProvider.select((s) => s.readError)) ??
            const AsyncLoading();
      }
      return ref.watch(remoteConnectionProvider(host));
    case HostKind.relay:
      return ref.watch(remoteConnectionProvider(host));
    case HostKind.computer:
      // 省略电脑主机列表的已知性校验；最终也走远程连接。
      return ref.watch(remoteConnectionProvider(host));
  }
}
```

**用法与边界**

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败由谁接手 |
| --- | --- | --- | --- | --- |
| 本机连接 | 本机运行时上报可用，调用 `localConnectionProvider` | 回环地址、token | 可用的 `HostConnection` | 运行时控制器撤销对象并关闭客户端 |
| 远程连接 | 选中 SSH、中继或电脑主机，调用 `remoteConnectionProvider` | `HostRef`、凭据、转发或隧道会话 | 可用的远程客户端 | 主机列表返回错误或加载态，界面保留可重试入口 |

##### 设计与实践

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 连接装配是纯选择器，只产出统一的 `HostConnection`。 |
| 不变量 | 任何主机类型最终都交给同一个会话客户端接口；界面不直接持有 socket。 |
| 可迁移实践 | 适用条件是同一应用要连多个宿主机；代价是多一层选择状态。更简单的替代是单主机固定配置；最小契约是“给定主机标识，返回可关闭的连接对象”。边界测试：SSH 列表未加载完成时切换主机，界面只显示加载态，不泄漏旧连接事件。 |

#### 组件：DshMux 与 DshClient

读图目标：确认会话门面、逻辑流和物理链路之间的类型依赖。

```mermaid
classDiagram
    accTitle: 会话客户端的类型与依赖
    class DshClient {
        +carrier DshCarrier
        +mux DshMux
        +prompt(sessionId, text)
        +watch(sessionId)
    }
    class DshCarrier {
        <<interface>>
        +call(endpoint, args)
        +openLink(options)
    }
    class DshHttpCarrier
    class RemoteTunnelCarrier
    class DshMux {
        +open(endpoint, args)
        +ready()
        +pendingRequests
    }
    class DshMuxLink {
        <<interface>>
        +start(onFrame, onLost)
        +open(streamId, endpoint, payload)
    }
    DshClient *-- DshMux
    DshClient *-- DshCarrier
    DshCarrier <|.. DshHttpCarrier
    DshCarrier <|.. RemoteTunnelCarrier
    DshMux ..> DshMuxLink
    DshCarrier ..> DshMuxLink
```

`DshClient` 是会话 API 的门面，`DshMux` 用**逻辑多路复用**把一条物理连接拆成多条流。图中 `DshClient` 组合 `DshMux`，并持有 `DshCarrier`；`DshHttpCarrier` 与 `RemoteTunnelCarrier` 实现同一个接口。`DshCarrier.openLink` 返回的 `DshMuxLink` 只负责一条物理链路上的帧收发，逻辑流的生命周期仍归 `DshMux`。

`DshClient` 只能接收 `DshCarrier`，`DshMux` 只能通过 `DshMuxLink` 发帧，由 Dart 类型系统保证；远端无上行、端点是否允许则靠运行时检查，`MuxStream.send` 会抛 `UnsupportedError`。

下面是 `packages/dsh_client/lib/src/carrier.dart` 中两个接口的节选，注释为讲解补充：

```dart
abstract class DshCarrier {
  String get kind;
  bool get supportsUplink => true; // 远端隧道覆盖为 false，发送上行前必须检查。
  bool allowsEndpoint(String endpoint) => true;
  Future<RpcResult> call(String endpoint, Map<String, Object?> args, {Duration? timeout});
  Future<DshMuxLink> openLink(MuxOptions options);
  Future<void> close();
}

abstract class DshMuxLink {
  void start({required DshMuxFrameHandler onFrame, required DshMuxLossHandler onLost});
  void open(String streamId, String endpoint, Map<String, Object?> payload);
  void sendItem(String streamId, Object? value);
  void endUplink(String streamId);
  void cancel(String streamId);
  Future<void> close(int code, String reason);
}
```

**用法与边界**

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败由谁接手 |
| --- | --- | --- | --- | --- |
| 一元调用 | `DshClient` 的会话或配置方法，内部走 `DshRpc.call` | 端点名与命名参数 | 成功值；业务错误转入异常路径 | Host 错误按 `DshRemoteException` 抛出，传输错误按载波分类 |
| 打开流 | `DshMux.open`，如 `session/follow` | 端点名、参数、逻辑流标识 | `MuxStream.items` 事件流 | 链路丢失令流失败，观察者在新世代重开 |
| 回答审批 | `respondHostEvent` | `eventId` 与处理结果 | 当前世代的 `$events/result` 写入 | 旧世代标识最多重试两次，仍失败则抛给调用方 |

##### 设计与实践

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 业务 API 与物理链路之间隔着 `DshCarrier` 和 `DshMux` 两个稳定抽象。 |
| 不变量 | 一条逻辑流只属于一个连接世代；链路死亡时所有流一起失败。 |
| 可迁移实践 | 适用条件是同一协议要跑在多种传输上；代价是要为每种载波补齐错误映射。更简单的替代是每种传输各写一套客户端；最小契约是“unary 调用、开流、关流、能力声明”四件事。边界测试：远端载波打开带 uplink 的流，客户端立即得到明确错误，而不是挂起。 |

#### 设计与实践：客户端与统一会话层

| 项目 | 结论 |
| --- | --- |
| 分工 | 连接装配选路；`DshClient` 提供会话门面；`DshMux` 管流与重连。 |
| 共同保证 | 界面只需要一个 `HostConnection`；断线、鉴权失败和流重开都在这一层变成明确状态。 |
| 设计理念 | 让传输差异成为接口差异，而不是散落在每个页面里的条件分支。 |
| 可迁移实践 | 适用条件是客户端要同时支持本地与远程；代价是连接状态机会比单连接复杂。更简单的替代是固定单机直连；最小契约是连接状态可观察、流失败可重开、错误分类稳定。边界测试：连接切换后旧流不再产生事件，新连接的首个快照能被消费。 |

### 子系统 B：传输边界与运行时

#### 组件：RemoteTunnelCarrier

读图目标：判断一次远程调用在哪个条件上允许重新派发。

```mermaid
flowchart TD
    accTitle: 远程调用何时允许重放
    A([远程 unary 调用]):::entry --> B{端点允许}:::core
    B -->|否| X[返回错误]:::danger
    B -->|是| C[经隧道派发]:::core
    C --> D{响应超限}:::warn
    D -->|否| E([返回结果]):::ok
    D -->|是| F{只读可重放}:::core
    F -->|否| X
    F -->|是| G[分块读取重试]:::async
    G --> E
```

`RemoteTunnelCarrier` 把 `DshCarrier` 调用映射到 `ds-harness-remote` 的隧道 RPC。它先查 `harnessRemoteAllowlist`，不在列表里的端点直接返回 `METHOD_NOT_ALLOWED`。列表里既有只读端点也有写入命令；只有 `_replayableReads` 与 `_botReads` 中的只读操作，才允许在“响应过大”后重新派发，这就是**可重放白名单**。

代码要处理一个具体事实：Host 在派发之后才检查响应大小。若第一次调用已经执行，只是回包超过限制，重试一个写入就会产生第二次副作用。因此源码默认“只执行一次”，只有显式只读请求才改走分块传输。

下面是 `packages/dsh_remote/lib/src/carrier/remote_endpoints.dart` 中 `_canReplay` 与白名单的节选，注释为讲解补充：

```dart
const harnessRemoteAllowlist = <String>{
  ..._streamEndpoints,
  ..._replayableReads,
  r'$events/result',
  // 混合读写命令不能进入可重放集合，否则重试可能重复执行。
  agentBackendsCallEndpoint,
  DsBotRpcTransport.callEndpoint,
  'session/prompt',
  // 其余只读与写入端点省略。
};

bool _canReplay(String endpoint, Map<String, Object?> args) {
  if (endpoint != DsBotRpcTransport.callEndpoint) {
    return _replayableReads.contains(endpoint);
  }
  final operation = args['endpoint'];
  // 同一个 Bot 调用端点里，regenerate 会改变状态，不能重放。
  if (operation == 'memory-view' && asMap(args['payload'])?['regenerate'] == true) {
    return false;
  }
  return _botReads.contains(operation);
}
```

**用法与边界**

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败由谁接手 |
| --- | --- | --- | --- | --- |
| 一元调用 | `RemoteTunnelCarrier.call` | 端点、参数、可选超时 | `RpcResult` 或本地 `RpcError` | 不允许的端点直接失败；传输故障交 `DshMux` 退避 |
| 打开流 | `_TunnelLink.open`，由 `DshMux` 调用 | `streamId`、端点、载荷 | 远端流事件 | 流失败或对端断开都转为错误或链路丢失 |
| 大响应读取 | 普通调用返回 `RESPONSE_TOO_LARGE` 后触发 | 已编码请求、传输会话 | 分块传输结果或原错误 | 仅只读白名单走重试，其余由调用方处理失败 |

##### 设计与实践

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 把“可重放性”做成显式白名单，而不是按错误码默认重试。 |
| 不变量 | 只有只读请求能在响应超限后重发；写入失败时返回错误，不自动切路重传。 |
| 可迁移实践 | 适用条件是调用会跨不可靠网络；代价是白名单需要随端点维护。更简单的替代是全部不重试；最小契约是“请求是否幂等”必须由调用方显式声明。边界测试：一个写入请求已派发但响应超限，客户端收到错误且后端只执行一次。 |

#### 组件：本机运行时与补丁链

读图目标：追踪上游版本经过校验、补丁和配置后如何成为可启动引擎。

```mermaid
flowchart TD
    accTitle: 本机引擎如何从上游版本变成可启动运行时
    A([锁定上游版本]):::entry --> B{校验哈希}:::core
    B -->|失败| X[终止构建]:::danger
    B -->|通过| C[应用补丁系列]:::core
    C --> D[装入桥与配置]:::core
    D --> E[打包运行资产]:::store
    E --> F([启动本机引擎]):::ok
```

本机运行时不是把 npm 包原样塞进手机。`runtime/build-runtime.sh` 把 DSH `0.3.0-rc.2`、Node `24.22.3`、Ubuntu `24.04.5` 写在脚本顶部，并用 `PIN` 表核对下载内容。补丁按 `series` 顺序与 `pins.json` 的 `targetSets` 平台集合应用，前后哈希用于发现上游漂移。

启动时还要准备 profile。`local-web.mjs` 在 CLI 读取前用文件锁与原子写补上执行主机套件，让 Android shim、Direct 主进程与普通 web profile 看到同一份配置。

下面是 `runtime/boot/local-web.mjs` 中这段幂等追加逻辑的节选，注释已翻译并补充：

```js
// 在任何本地启动模式下，都要在 CLI 读取 profile 前补齐执行主机套件。
const filename = join(dir, 'package.json');
const bundle = '@deepseek-ai/dsh-client-ui-exec-host';
await mkdir(dir, { recursive: true });
await withFileLock(filename, async () => {
  if (!existsSync(filename)) initProfile(dir, PROFILE_TEMPLATES.web.bundles);
  if (name === 'web') await migratePatchFile(join(dir, 'cordis.patch.yml'));
  const manifest = readProfileManifest('dsh-app', dir);
  const dsh = manifest.dsh ?? {};
  const profile = dsh.profile ?? {};
  // 结构不对就立即失败，避免把用户配置写坏。
  if (typeof dsh !== 'object' || Array.isArray(dsh) ||
      typeof profile !== 'object' || Array.isArray(profile)) {
    throw new Error('dsh-app: web profile dsh and dsh.profile must be JSON objects');
  }
  const bundles = profile.bundles ?? [];
  if (!Array.isArray(bundles)) throw new Error('dsh-app: web profile bundles must be an array');
  // 已经存在就退出，重复启动不会重复追加同一个套件。
  if (bundles.includes(bundle)) return;
  const next = {
    ...manifest,
    dsh: { ...dsh, profile: { ...profile, bundles: [...bundles, bundle] } },
  };
  const mode = (await stat(filename)).mode & 0o777;
  await writeFileAtomic(filename, JSON.stringify(next, null, 2) + '\n', { mode });
});
```

**用法与边界**

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败由谁接手 |
| --- | --- | --- | --- | --- |
| 构建运行时 | `runtime/build-runtime.sh` 指定目标 ABI | 锁定版本、下载校验和、补丁集合 | rootfs、清单、本地库与构建报告 | 任一校验失败即终止构建 |
| 启动准备 | `runtime/boot/local-web.mjs` 在 CLI 前执行 | profile 目录、现有清单 | 补齐执行主机套件的 `package.json` | 配置写失败直接中断启动，避免半套配置 |

##### 设计与实践

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 上游版本、补丁顺序、平台集合和 profile 写入都有单一事实源。 |
| 不变量 | 未通过版本与哈希校验的上游不会进入构建；profile 追加必须幂等且原子。 |
| 可迁移实践 | 适用条件是需要长期维护上游补丁；代价是每次升级都要重跑补丁链与测试。更简单的替代是只维护一个 fork 而不做版本锁；最小契约是“版本可追溯、补丁可重放、启动准备可重复执行”。边界测试：连续启动两次，profile 中只出现一次执行主机套件，配置字节保持可解析。 |

#### 组件：dsh-go-bridge

读图目标：看清桥接请求先经过哪道准入检查，再落到哪类路由。

```mermaid
flowchart TD
    accTitle: 桥接请求如何通过鉴权并落到不同路由族
    A([App 请求]):::entry --> B{所有者鉴权}:::core
    B -->|拒绝| X[返回拒绝状态]:::danger
    B -->|通过| C{路由前缀}:::core
    C -->|会话与配置| D[会话配置路由]:::core
    C -->|原生插件| E[贡献与视图路由]:::core
    C -->|代理| F[Agent 主机路由]:::core
    D --> G([读写宿主状态]):::store
    E --> G
    F --> G
```

`dsh-go-bridge` 把插件、原生 UI、会话删除、配置、语音、外部 Agent 和蜂巢能力挂在 `/dsh-go/v1/*` 下。它先经 `requestAdmission` 判断请求者是否 owner；旧 Host 没有这个接口时退回 `connection.requestRejection`。不通过时 HTTP 返回 401/403，缺少连接对象返回 503，插件配置与会话删除在 503 下还会返回稳定的业务错误码。

`CAPABILITIES` 只是能力清单，不是权限清单。真正的访问控制仍由 Host 鉴权、路由守卫和具体 handler 共同完成；桥接本身不把“支持某路由”当成“任何调用者都能用”。

下面是 `runtime/bridge/dsh-go-bridge/lib/index.js` 中 `rejectionOf` 与能力表节选，注释为讲解补充：

```js
const CAPABILITIES = [
  "inventory", "occupancy", "native-ui", "native-stream", "native-media", "native-files",
  "plugin-config", "session-deletion", "companion", "speech", "exec-hosts", "agent-backends",
];

/** 桥接路由的所有者准入，同时保留旧 Connection 的判定方式。 */
function rejectionOf(ctx, req, peer) {
  const admission = requestAdmission(ctx, req, peer);
  if (admission !== undefined) {
    return admission.rejection ??
      (admission.peer.principal.kind === "owner" ? undefined : 403);
  }
  const connection = ctx.get("connection");
  if (connection === undefined) return 503;
  return connection.requestRejection(req);
}
```

**用法与边界**

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败由谁接手 |
| --- | --- | --- | --- | --- |
| 所有者请求 | 任意 `/dsh-go/v1/*` 路由，先走 `requestAdmission` | 请求头、cookie 或 peer 身份 | 放行到具体 handler | 非 owner 返回 403，无连接对象返回 503 |
| 原生插件协议 | `/contributions`、`/views`、`/invoke`、`/stream` | 插件清单、视图标识、scope、效果参数 | JSON、补丁事件或白名单效果 | 404 表示对象缺失，409 表示降级或无处理器，429 表示限流 |
| 主机服务缺席 | 插件配置或安全删除路由 | 原请求 | 503 加稳定业务错误 | 调用方按 `host-unavailable` 或 `unavailable` 提示重试 |

##### 设计与实践

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 鉴权在路由之前；诊断信息与业务错误码分离。 |
| 不变量 | 非 owner 请求不能进入带副作用的 handler；能力声明不等于授权。 |
| 可迁移实践 | 适用条件是插件协议与新版 Web 服务并存；代价是要维护两套鉴权回退路径。更简单的替代是只支持新 Host；最小契约是“先准入、后分派、错误可分类”。边界测试：无 cookie 访问插件配置，返回鉴权拒绝；Host 暂时缺席时返回可重试的主机不可用错误。 |

::warning[能力声明不是权限，缺 Host 时不要绕过鉴权]

#### 设计与实践：传输边界与运行时

| 项目 | 结论 |
| --- | --- |
| 分工 | 远端载波管协议转换与白名单；补丁运行时管可启动引擎；桥接管 App 专属路由与鉴权。 |
| 共同保证 | 同一套 App 协议可以落在本机引擎或远端 Host，且不会因重试或鉴权回退产生越权写入。 |
| 设计理念 | 把“能做什么”写在能力表里，把“允许做什么”留在鉴权与 Host 策略里。 |
| 可迁移实践 | 适用条件是系统同时有内部插件和外部网络边界；代价是路由、能力和权限三套表要分别维护。更简单的替代是单一服务内直接调用；最小契约是“准入可回退、能力可协商、错误可分类”。边界测试：旧 Host 没有原生插件路由时，App 收到 404 并走网页降级，而不是把 404 当成插件故障。 |

### 子系统 C：多 Agent 宿主与蜂巢

#### 组件：AgentHub

读图目标：项目触到并发上限时，新会话如何找到或等待槽位。

```mermaid
flowchart TD
    accTitle: 新会话如何取得执行槽位
    A([请求打开会话]):::entry --> B{已有会话}:::core
    B -->|是| C[复用并应用模式]:::ok
    B -->|否| D{还有槽位}:::core
    D -->|有| E[启动后端会话]:::async
    D -->|无| F{可回收会话}:::warn
    F -->|有| G[关闭最久未用会话]:::core
    G --> D
    F -->|无| H[等待或拒绝]:::danger
```

`AgentHub` 管的是宿主上的外部 Agent 进程，而不是 DSH 会话本身：起进程、保留事件日志、排队、转审批、限制并发，并让手机断开后会话继续活着。槽位上限由宿主启动标记决定，手机本机默认 2 个 live 会话，电脑默认 4 个；到达上限时先找最久未动的空闲会话，再找可停放的会话。关闭完成前不会释放槽位，避免旧进程未退出就启动新进程。

若没有可回收对象，且请求方允许等待，Hub 会登记等待者并等槽位释放；否则直接抛 `too-many-sessions`。这套策略把“保活”和“并发”放在同一个地方，而不是让每个后端自己决定何时杀进程。

下面是 `runtime/agent-host/lib/agents/hub.js` 中 `#start` 的槽位循环节选，注释为讲解补充：

```js
for (;;) {
  // 正在关闭的进程仍占着槽位，必须等它彻底退出再重新判断容量。
  if (this.#closing.size > 0) {
    await Promise.all(this.#closing);
    continue;
  }
  if (this.#live.size < this.#maxLive) break;
  const victim = [...this.#live.values()]
    .filter(live => this.#idle(live))
    .sort((a, b) => a.lastActive - b.lastActive)[0] ??
    [...this.#live.values()]
    .filter(live => this.#parkable(live))
    .sort((a, b) => a.lastActive - b.lastActive)[0];
  if (victim === undefined) {
    if (!waitForSlot || !this.#canMakeRoom(requesterKey)) {
      throw new AgentError(
        'too-many-sessions',
        `at most ${this.#maxLive} agent sessions can run on this host at once`,
      );
    }
    if (requesterKey) {
      this.#waitingRequesters.set(requesterKey, (this.#waitingRequesters.get(requesterKey) ?? 0) + 1);
      this.#notifySlot();
    }
    return { wait: this.#waitForSlot() };
  }
  await this.close(victim.key, { park: !this.#idle(victim) });
}
```

**用法与边界**

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败由谁接手 |
| --- | --- | --- | --- | --- |
| 打开或恢复会话 | `AgentChannel.create` 或 `resume` | 后端标识、工作目录或已有会话标识 | 会话视图与事件日志 | 无槽位时等待或抛 `too-many-sessions` |
| 发送输入 | 频道输入命令，进入 Hub 队列 | `clientMessageId`、文本、暂存附件 | `pending.changed` 与后续回合事件 | 明确拒绝则标记 `dropped`；结果未知则丢弃且不重发 |
| 取消回合 | `AgentHub.cancel` | `instanceId`、`turnToken`、原因 | `turn.cancel.receipt` 与待决状态 | 目标失效返回 `skipped`；同号回合歧义则保持围栏 |

##### 设计与实践

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 会话属于 Host，不属于 App 连接；App 只是附着到同一个 live 会话，取消也不随连接消失。 |
| 不变量 | 槽位在进程关闭完成前不释放；被回收的会话仍可在后续恢复或从缓存读取近况。 |
| 可迁移实践 | 适用条件是桌面或手机上要跑多个外部 Agent 进程；代价是必须有回收与等待策略。更简单的替代是每端只允许一个 Agent；最小契约是“容量、回收顺序、等待/拒绝”三者明确。边界测试：并发打开超过上限的会话，空闲会话被回收，忙会话不被强杀，超出请求得到稳定错误或等待。 |

#### 组件：Hive Feed 与 Room

读图目标：区分蜂巢里谁持有流、谁只消费记录并折叠群状态。

```mermaid
classDiagram
    accTitle: 蜂巢日志与群状态的类型关系
    class Node {
        +feed(name)
        +send(to, body)
        +listen(from)
        +subscribe(feed)
    }
    class Feed {
        +epoch
        +head
        +append(body, notes)
        +accept(entries)
        +agrees(range)
    }
    class RoomLog {
        +know(record)
        +seats()
        +board()
        +ready()
    }
    Node *-- Feed
```

Hive 把设备间协作建模成流：每个节点只写自己的 feed，别的节点按位置追加读取；群是成员写下的记录，任务板由同一套折叠规则算出。`Node` 持有自己的多条 `Feed`，并维护其他节点流的只读副本，负责把条目转发给邻居并按节点卡片选路；`Feed` 用 `epoch`、`head`、`floor` 描述“读到哪、能否续读”。`Node.feed` 通过 `feeds` 映射保证同名流只创建一个实例，`RoomLog` 只接收记录并折叠出座位与任务板。`Node *-- Feed` 的生命周期绑定由 `Node` 的私有 `feeds` 映射保证；`RoomLog` 与 `Node` 没有强绑定，阅读权限由运行时 `may(peer, feed)` 检查，而不是由类型系统保证。

`Feed.accept` 还要处理增量与状态压缩：`k` 标记同类条目，`x` 清除该键之前的所有条目。

```mermaid
flowchart TD
    accTitle: 增量条目如何压缩为当前状态
    A([收到条目]):::entry --> B{带有清除键}:::core
    B -->|是| C[删除同键旧条目]:::core
    B -->|否| D{带有归类键}:::core
    C --> D
    D -->|是| F[登记同键位置]:::core
    D -->|否| E[记录当前位置]:::store
    F --> E
    E --> G([通知读者]):::ok
```

`accept` 先跳过位置不大于 `head` 的旧条目，再执行清除与登记，最后把 `head` 推进到新位置；条目过多时按 `maxEntries` 裁剪最旧记录。读者从任意位置继续读仍能走到当前状态，但落后于 `floor` 的读者必须接受“从头重读”。

下面是 `runtime/bridge/dsh-go-bridge/lib/hive/feed.js` 中 `accept` 的节选，注释为讲解补充：

```js
accept(entries) {
  for (const entry of entries) {
    const [pos, , { k: key, x: clear } = {}] = entry;
    if (pos <= this.head) continue;
    // x 清除同一键的旧条目，流只保留仍然有效的最新状态。
    if (clear !== undefined) {
      for (const old of this.keys.get(clear) ?? []) this.entries.delete(old);
      this.keys.delete(clear);
    }
    if (key !== undefined) {
      (this.keys.get(key) ?? this.keys.set(key, []).get(key)).push(pos);
    }
    this.entries.set(pos, entry);
    this.head = pos;
  }
  while (this.entries.size > this.maxEntries) {
    this.trim(this.entries.keys().next().value);
  }
  for (const reader of this.readers) reader();
}
```

**用法与边界**

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败由谁接手 |
| --- | --- | --- | --- | --- |
| 追加自己的流 | `Node.append` 或房间写入 | 内容、可选归类键与清除键 | 新位置、日志记录、读者通知 | 追加在发布前失败时不通知读者，由调用方处理 |
| 订阅远端流 | `Node.subscribe` | 流名、位置、标记、回调 | 条目批次与重置信息 | 链路丢失后重新选路；落后于 `floor` 时从头重读 |
| 折叠任务板 | `RoomLog.know` 后调用 `board` | 群记录集合 | 主路径、状态与旁支结果 | 分叉按确定性规则选主路径，不抛冲突 |

##### 设计与实践

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 单写者、只追加、按位置续读；压缩只删除已被新状态覆盖的旧键。 |
| 不变量 | 同一节点的流只有一个写者；读者用 `epoch` 与位置判断是否需要从头重读。 |
| 可迁移实践 | 适用条件是消息要跨设备、断线后继续读；代价是要处理压缩、重放和版本分歧。更简单的替代是只保留最近 N 条消息；最小契约是“位置单调、写入者可识别、压缩可判定”。边界测试：读者落后于 `floor` 时收到“从头重读”而不是缺口，重复条目按位置去重。 |

#### 设计与实践：多 Agent 宿主与蜂巢

| 项目 | 结论 |
| --- | --- |
| 分工 | `AgentHub` 管进程与会话生命周期；`Feed` 管传输与续读；`RoomLog` 管协作记录与任务板折叠。 |
| 共同保证 | 手机断开不会丢会话；多台主机上的记录最终能折叠出同一任务板。 |
| 设计理念 | 把“执行”与“记录”分开：进程可以结束、会话可以休眠，但事实留在追加日志里。 |
| 可迁移实践 | 适用条件是多 Agent 需要跨设备协作；代价是没有中心锁，必须用确定性规则解决分叉。更简单的替代是单机单 Agent 顺序执行；最小契约是“记录可排序、任务变更写明基线、冲突有确定赢家”。边界测试：两台主机离线时分别完成同一任务，合并后只保留一条主路径，另一份结果仍在 `others` 中。 |

## 核心运行链路

下面沿用全景图的名称，从一次本机会话追踪到流式结果；失败路径用独立时序图对照。

### 链路一：本机启动与首连

```mermaid
sequenceDiagram
    accTitle: 本机引擎启动到连接就绪
    participant UI as 界面
    participant RC as 运行时控制
    participant Conn as 连接装配
    participant Mux as 会话多路复用
    participant Engine as DSH 引擎

    UI->>RC: 等待运行状态
    RC->>Engine: 启动引擎进程
    Engine-->>RC: 返回地址与 token
    RC-->>Conn: 提供地址与 token
    Conn->>Mux: 建立客户端
    Mux->>Engine: 打开 $events
    Conn-->>UI: 发布连接对象
    Engine-->>Mux: 首个 ready 事件
    Mux-->>Conn: 返回首个连接世代
    Conn-->>UI: 构建完成
```

启动链路里有两层“可用”：`LocalConnectionController` 先拿到地址与 token，创建客户端并发布 `HostConnection`；只有 `$events` 的第一个 `ready` 到达，才产生可用的连接世代。若 `ready` 超时，控制器会撤销已发布对象并关闭客户端。

即使 `open` 在连接前调用，`DshMux` 也会先把流放进等待队列，等 `ready` 才真正发送；但观察者仍必须等到新世代，否则无法判断快照属于哪一代。源码把 `$events` 作为每代的锚点。

```mermaid
flowchart TD
  accTitle: 连接世代与逻辑流的顺序
  N0["建立连接世代"]
  N1["放开逻辑流"]
  N0 -->|"先建立再放开"| N1
```

::success[先建立连接世代，再放开逻辑流]

下面是 `app/lib/state/connection_state.dart` 中 `LocalConnectionController.build` 的简化示意，省略了挂载检查、密钥同步与失败清理；注释为讲解补充：

```dart
final client = await r.read(localClientConnectorProvider)(
  baseUri: Uri.parse(baseUrl),
  token: token,
);
// 发起握手但不阻塞；连接对象可以先供界面使用。
final ready = client.mux.ready(timeout: const Duration(seconds: 20));
final connection = HostConnection(client: client, isLocal: true);
// HTTP 已可用；完成构建前仍要等首代 ready，失败由上层清理。
state = AsyncData(connection);
await ready;
```

### 链路二：提交、流式与审批

```mermaid
sequenceDiagram
    accTitle: 一次提示词如何进入引擎并流回界面
    box 手机端
        participant UI as 界面
        participant Client as 会话客户端
        participant Mux as 事件复用层
    end
    participant Carrier as 载波
    participant Engine as DSH 引擎

    UI->>Client: 提交提示词
    Client->>Carrier: session/prompt
    Carrier->>Engine: 写入代理收件箱
    Engine-->>Carrier: 返回请求标识
    Carrier-->>Client: 接受
    Client-->>UI: 已入队
    Mux->>Carrier: 打开 session/follow
    Carrier->>Engine: 订阅会话
    Engine-->>Carrier: 快照与后续事件
    Carrier-->>Mux: 转发事件
    Mux-->>UI: 渲染增量
    opt 需要人工审批
        Engine-->>Carrier: approval 请求
        Carrier-->>Mux: 转发审批
        Mux-->>UI: 展示待决请求
        UI->>Client: 提交决定
        Client->>Carrier: $events/result
        Carrier->>Engine: 写入审批结果
    end
```

==`session/prompt` 返回只代表请求进入代理收件箱==，不代表回合完成。真正的结果来自 `session/follow` 的快照和后续事件；审批则从 `$events` 侧路到达，再通过 `$events/result` 写回。

这条链路上有两个不同的“提交点”：提示词进入收件箱是写操作，审批结果写回也是写操作；二者都必须带稳定的请求标识，避免网络重试造成重复入队或重复审批。

下面是 `packages/dsh_client/lib/src/session_api.dart` 中 `_SessionWatch._onFrame` 的节选，注释为讲解补充：

```dart
switch (event) {
  case SessionLogEvent():
    if (event.seq <= _lastSeq) return; // 重复事件直接丢弃。
    if (event.seq > _lastSeq + 1) {
      // 发现缺口先补历史；控制面还要整个重同步，避免漏掉收件箱变化。
      if (options.includeSyncEvents) {
        throw _Resync('resync after gap before seq ${event.seq}');
      }
      final epoch = _epoch!;
      final filled = await _fill(
        from: _lastSeq + 1,
        before: event.seq,
        through: event.seq - 1,
      );
      _checkHistoryOwner(epoch);
      if (filled.isEmpty ||
          filled.first.seq != _lastSeq + 1 ||
          filled.last.seq != event.seq - 1) {
        throw _Resync('unrepairable gap before seq ${event.seq}');
      }
      filled.forEach(_emit);
    }
    _lastSeq = event.seq;
    _emit(event);
  // 其余事件类型省略。
}
```

### 链路三：断线重连与恢复

```mermaid
sequenceDiagram
    accTitle: 链路断开后会话如何恢复
    participant Carrier as 载波
    participant Mux as 事件复用层
    participant Watch as 会话观察器
    participant Engine as DSH 引擎

    Carrier--xMux: 链路断开
    Mux-->>Watch: 当前流失败
    Mux->>Carrier: 退避后重连
    Carrier->>Engine: 建立新连接
    Engine-->>Carrier: 新世代就绪
    Carrier-->>Mux: 通知新世代
    Watch->>Mux: 重开订阅
    Mux->>Carrier: 打开逻辑流
    Carrier->>Engine: session/follow
    Engine-->>Carrier: 新快照
    Carrier-->>Watch: 转发快照
    alt 存在序号缺口
        Watch->>Carrier: 请求补读
        Carrier->>Engine: session/page
        Engine-->>Carrier: 缺失事件
        Carrier-->>Watch: 返回缺失事件
    end
    Watch-->>Watch: 按 seq 合并后继续
```

断线时 `DshMux` 会把所有逻辑流以 `DshCarrierLostException` 失败掉，不会偷偷把旧流接到新 socket 上。观察者必须监听新的世代，重新打开 `session/follow`，拿到新快照后再继续消费。

如果快照与本地 `_lastSeq` 之间有缺口，观察者会通过 `session/page` 补读并校验首尾序号；补不齐就再触发一次重同步。鉴权失败则不同：它不会按瞬态错误重试，而是等下一次登录产生新世代。

下面是 `packages/dsh_client/lib/src/session_api.dart` 中 `_SessionWatch._recover` 的节选，注释为讲解补充：

```dart
Future<bool> _recover(Object error) async {
  if (_stopped) return false;
  // 401/403 需要用户重新登录，等新世代而不是盲目退避。
  if (error is DshCarrierRefusedException ||
      error is DshHttpException && (error.statusCode == 401 || error.statusCode == 403)) {
    return _nextGeneration();
  }
  // 传输、协议、5xx 与可重试远端错误才算瞬态；连续六次失败就结束观察。
  final transient = error is DshTransportException ||
      error is DshProtocolException ||
      error is DshHttpException &&
          (error.statusCode >= 500 || error.statusCode == 408 || error.statusCode == 429) ||
      error is DshRemoteException &&
          (error.code == 'gateway/internal' || error.details['retryable'] == true);
  if (!transient || ++_failures >= 6) return false;
  return _backoff(_failures - 1);
}
```

### 连接生命周期状态矩阵

```mermaid
stateDiagram-v2
    accTitle: 会话多路复用的连接状态
    [*] --> 空闲
    空闲 --> 连接中: 发起连接
    连接中 --> 已连接: 收到 ready
    连接中 --> 未授权: 401 或 403
    连接中 --> 连接中: 可重试失败
    连接中 --> 已关闭: 主动关闭
    已连接 --> 重连中: 链路断开
    已连接 --> 已关闭: 主动关闭
    未授权 --> 连接中: 登录后重连
    未授权 --> 已关闭: 主动关闭
    重连中 --> 已连接: 新世代就绪
    重连中 --> 未授权: 鉴权失败
    重连中 --> 已关闭: 主动关闭
    已关闭 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 | 尚未发起连接或已停止重连 | 没有可用的 `generation`；`open` 会排队等待 | 调用 `ready` 或 `open` 启动连接 |
| 连接中 | 首次连接或未授权后重试 | 等待 `$events` 的 `ready`；可重试失败仍留在本态 | 等待、取消等待或显式重连 |
| 已连接 | 收到合法 `ready` | 创建新世代；挂起的流开始发送 | 正常读写、开流、取消流 |
| 重连中 | 曾连接成功，之后链路断开 | 旧流全部失败；退避时间带随机抖动 | 监听新世代并重开业务流 |
| 未授权 | 401/403 或载波要求用户动作 | 不自动重试；错误保留给界面 | 重新登录后调用 `reconnect` |
| 已关闭 | 客户端关闭或显式终止 | 所有流与等待者失败；事件流关闭 | 重新创建客户端 |

这张表对应 `DshConnectionState` 的六个枚举值。要注意“连接中”和“重连中”都不是可发业务流的稳定态；==只有 `已连接` 世代可以提交 `$events/result`==。

### 链路四：打开蜂巢群并追加任务

```mermaid
sequenceDiagram
    accTitle: 手机打开一个跨主机协作群
    box 手机端
        participant UI as 界面
        participant Watch as 蜂巢观察器
    end
    participant Hub as Agent 主机
    participant Log as 群日志
    participant Peer as 对端主机

    UI->>Watch: 提交成员与开场文本
    Watch->>Hub: room-open
    Hub->>Log: 追加 open 与 seat 记录
    Hub-->>Watch: 返回群标识
    Watch->>Hub: 订阅群流
    Hub-->>Watch: 返回已有记录
    Watch->>Watch: 按记录折叠任务板
    Peer-->>Hub: 追加任务变更
    Hub->>Log: 接受并通知读者
    Log-->>Hub: 推送新条目
    Hub-->>Watch: 转发新条目
    Watch->>Watch: 重新折叠并显示
```

打开群不是创建一张中心表，而是向群日志追加 `open`、`seat` 等记录并订阅该流。`HiveWatch.openRoom` 先发 `room-open` 命令，拿到群标识后立即 `_followRoom`；此后对端主机追加的 `task` 变更会经 `Node` 转发到本机，观察器再按 `RoomLog.board` 重新折叠任务板。

这里的写入方只有记录所属节点，其他节点只转发；观察器只读本地副本，不直接改共享状态。因此即使响应途中断线，重新订阅后仍可从日志位置续读，不需要“补发一条 UI 更新”。

下面是 `packages/dsh_client/lib/src/hive_watch.dart` 中 `say` 的节选，说明发言也是命令式追加而非改表，注释为讲解补充：

```dart
Future<void> say(
  String room,
  String text, {
  String? to,
  List<HiveAttachment> attachments = const [],
}) => _channel.request('room-say', {
  'room': room,
  'text': text,
  'to': ?to,
  // 附件仅在 Host 声明支持时附带；旧 Host 会静默丢弃，因此调用方先看能力。
  if (attachments.isNotEmpty)
    'files': [
      for (final file in attachments)
        {'name': file.name, 'mediaType': file.mediaType, 'data': base64Encode(file.bytes)},
    ],
});
```

## 关键机制与设计取舍

### 机制：每代连接先就绪再放开流

读图目标：看清为什么 `$events` 的首帧必须是 `ready`，以及新世代的流为什么可以安全重开。

```mermaid
flowchart TD
    accTitle: 新连接为何必须先收到 ready
    A([打开事件流]):::entry --> B{首帧是 ready}:::core
    B -->|否| X[协议失败并关闭]:::danger
    B -->|是| C[发布新连接世代]:::ok
    C --> D[重开挂起的流]:::core
    C --> E[继续接收事件]:::core
    E --> F[审批进入待决表]:::warn
    F --> G([消费方按标识去重]):::ok
```

`$events` 是每代连接的锚点。它在首帧给出 `ready`、`clientId` 和宿主目录；没有 `ready`，客户端就不知道这一代身份，也无法正确回答审批。源码在 `_onEventsFrame` 中先校验首帧，再创建 `MuxGeneration`，最后才把挂起的流真正发出去。

新世代建立时，`_pendingRequests` 会先清空。当前代的审批和提问按 `eventId` 重新进入待决表；旧代里已经处理过的请求不会被客户端自动重放，但 Host 可能用同一个 `eventId` 重新投递尚未结算的请求，所以消费方仍需按 `eventId` 去重。

下面是 `packages/dsh_client/lib/src/mux.dart` 中 `_onEventsFrame` 的就绪分支，注释为讲解补充：

```dart
final event = HostEvent.fromFrame(frame['value']);
if (_generation == null) {
  // 首帧不是 ready 就整代替换掉，避免半初始化状态被业务读取。
  if (event is! HostReadyEvent) {
    _protocolFailure(link, r'$events opened without ready');
    return;
  }
  _readyTimer?.cancel();
  _attempt = 0;
  _everConnected = true;
  _pendingRequests.clear();
  final generation = MuxGeneration(++_generationCounter, event.clientId, event.home);
  _generation = generation;
  _setState(DshConnectionState.connected);
  for (final waiter in _readyWaiters) {
    if (!waiter.isCompleted) waiter.complete(generation);
  }
  _readyWaiters.clear();
  final pending = [..._pendingOpens];
  _pendingOpens.clear();
  for (final stream in pending) {
    if (!stream.isClosed) _sendOpen(link, stream);
  }
  if (!_generations.isClosed) _generations.add(generation);
  _publishHostEvent(event);
  return;
}
```

设计取舍很清楚：**不跨 socket 重放一次性通知**，只把“需要人处理且尚未结算”的请求重新交给新世代，并把恢复责任交给会话观察器。这样连接层不需要保存业务历史，代价是每个观察者都必须正确处理快照与重复请求。

### 机制：远端只重放显式只读请求

读图目标：当 Host 已经执行请求、但响应超限时，客户端凭什么决定重发还是报错。

```mermaid
flowchart TD
    accTitle: 响应超限后何时允许重新派发
    A([请求已派发]):::entry --> B{响应过大}:::core
    B -->|否| E([正常返回]):::ok
    B -->|是| C{支持分块}:::warn
    C -->|否| X[不重放]:::danger
    C -->|是| D{只读可重放}:::core
    D -->|否| X
    D -->|是| F[分块读取结果]:::async
    F --> E
```

`RemoteTunnelCarrier._call` 先发送普通 RPC；如果收到 `RESPONSE_TOO_LARGE`，它不会马上重试，而是依次检查：会话是否支持分块传输、端点是否在 `_canReplay` 白名单、请求是否确实只读。三者缺一，就把错误抛回去。

这个设计承认了一个现实：调用方无法通过“网络错误”区分“Host 没收到”和“Host 收到了但回包失败”。所以对写入操作，结果未知就保持未知；对只读操作，才允许换一种传输方式重读。

::warning[响应超限时不要自动重试写入]

下面是 `packages/dsh_remote/lib/src/carrier/tunnel_carrier.dart` 中这段分支的节选，注释为讲解补充：

```dart
try {
  final budget = clock != null
      ? _remaining(timeout!, clock)
      : timeout ?? (speech ? _speechTimeout : callTimeout);
  response = await session.rpc.call('harness.remote.call', request, timeout: budget);
} on RemoteRpcException catch (error) {
  // Host 明确拒绝派发时，直接折叠成业务错误，不要重试。
  if (!error.isLocal && _dispatchRefusals.contains(error.code)) {
    return _foldRpcFailure(endpoint, error, direct: true);
  }
  // 只有“响应过大 + 支持分块 + 只读可重放”三个条件同时成立才重发。
  if (error.isLocal ||
      error.code != 'RESPONSE_TOO_LARGE' ||
      !session.supportsTransfer ||
      !_canReplay(endpoint, args)) {
    rethrow;
  }
  response = await _callTransferred(
    session,
    endpoint,
    encoded ?? utf8.encode(jsonEncode(request)),
    timeout,
  );
}
```

这个机制的可迁移点不是“指数退避”，而是把幂等性判断放在调用语义上。多数 RPC 框架默认重试网络错误，在 Agent 工具场景里这会直接变成重复执行命令或重复写文件。

### 机制：群记录折叠为确定性任务板

读图目标：没有锁、也没有中心节点时，多个 Agent 如何对同一任务板得出一致结果。

```mermaid
flowchart TD
    accTitle: 群记录如何折叠出唯一任务板
    A([追加记录]):::entry --> B[按逻辑时钟排序]:::core
    B --> C[按 on 串成任务链]:::core
    C --> D{同一基线有分叉}:::warn
    D -->|无| E[取唯一路径]:::ok
    D -->|有| F[先比完成再比长度]:::core
    F --> G[旁支完成保留]:::store
    E --> H([生成任务板]):::ok
    G --> H
```

Hive 的群不是一张可被覆盖的表，而是**单写者追加日志**里的记录集合。每条任务变更都带 `on`，指向它基于的那次变更；`RoomLog.board` 从每条 `add` 出发，沿 `on` 找到“走得最远”的分支，再按“已完成、路径更长、逻辑时钟更早”的顺序选主路径。

分叉不是错误，也不会被丢弃。落选分支里已经完成的结果会放进 `others`，主任务仍只推进一条路径。这样两台主机在断线时各自完成同一任务，合并后既不会互相覆盖，也不会丢掉另一份结果。

下面是 `runtime/bridge/dsh-go-bridge/lib/hive/room.js` 中 `board` 的递归折叠节选，注释为讲解补充：

```js
const follow = record => {
  seen.add(record.id);
  // 找出所有基于当前记录的后续变更，并继续向下折叠。
  const ways = (on.get(record.id) ?? [])
    .filter(next => !seen.has(next.id))
    .map(next => ({ next, ...follow(next) }));
  seen.delete(record.id);
  // 先看是否完成，再看路径长度，最后按逻辑时钟和节点 ID 决定先后。
  ways.sort((a, b) => b.done - a.done || b.path.length - a.path.length || before(a.next, b.next));
  const [best] = ways;
  const finishes = ways.flatMap(way => way.finishes);
  const done = record.change?.state === 'done';
  if (done) finishes.push(record);
  return {
    path: [record, ...(best?.path ?? [])],
    done: Number(done || Boolean(best?.done)),
    finishes,
  };
};
```

这段逻辑的价值是“可重放”：只要拿到相同的记录集合，不管记录以什么顺序到达，折叠出的主路径和 `others` 都相同。它也带来代价：记录格式变更会影响所有端，因此记录类型与折叠规则必须版本化，不能靠单端热改。

### 机制：外部 Agent 的取消围栏

读图目标：取消一个正在运行的外部 Agent 回合时，如何避免旧取消误伤新回合。

```mermaid
stateDiagram-v2
    accTitle: 外部 Agent 取消与回合围栏
    [*] --> 无取消
    无取消 --> 已跳过: 目标不匹配
    无取消 --> 取消待定: 目标匹配
    取消待定 --> 已结算: 确认并结束
    取消待定 --> 围栏保持: 回合号复用
    围栏保持 --> 已结算: 会话关闭
    已跳过 --> [*]
    已结算 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 无取消 | 尚无取消记录 | 会话可接受输入；活跃回合缺 target 时抛 `cancel-target-required` | 补全目标后取消，或正常运行 |
| 取消待定 | 目标匹配后发出取消 | 先建立围栏再通知后端；排队输入暂不派发，回执未知时保持待定 | 等待回执或回合结束 |
| 已跳过 | 目标 `instanceId` 或 `turnToken` 不匹配 | 不调用后端，不改变当前回合 | 重新读取状态后可再次操作 |
| 围栏保持 | 同号回合在旧回合结束前被复用 | `ambiguous` 为真，后续 `turn.end` 无法证明关闭哪个回合 | 等待会话关闭或人工重置；源码未说明重置接口 |
| 已结算 | 确认且目标回合结束，或会话关闭 | 清除 `live.cancellation` | 可提交新输入 |

取消活跃回合必须带 `{instanceId, turnToken}`，这就是**取消围栏**。`AgentHub.cancel` 先比对当前实例与回合令牌；不匹配就返回 `skipped`，不调用后端。匹配时先写 `live.cancellation`，再异步调用后端，因此后端尚未返回时回合结束也不会误判。

最难处理的是回合号复用：如果后端在前一个同号回合还没结束时又启动一个同号回合，后续的 `turn.end` 无法证明它结束的是哪一个。源码把这条记录标成 `ambiguous`，取消围栏一直保留到会话关闭。

下面是 `runtime/agent-host/lib/agents/hub.js` 中 `cancel` 的围栏建立部分，节选并补充中文注释：

```js
cancel(key, cause = 'user', target) {
  const live = this.#require(key);
  // 省略：活跃回合缺少 target 时抛 cancel-target-required。
  const current = this.#targets(live, target);
  if (current && live.cancellation) {
    const previous = live.cancellation;
    // 同一回合重复取消复用旧 promise；目标或原因不同则拒绝。
    if (previous.target.turnToken !== target.turnToken) {
      throw new AgentError('cancel-pending', 'a previous cancellation is still unsettled');
    }
    if (previous.cause !== cause) {
      throw new AgentError('cancel-conflict', 'this turn is already being cancelled with another cause');
    }
    return previous.promise;
  }
  const record = {
    cancelId: randomUUID(), target: target ?? null, cause, ended: false,
    turn: current ? live.activeTurn.turn : undefined,
    turnState: current ? live.openTurns.get(live.activeTurn.turn) : undefined,
  };
  const request = {
    type: 'turn.cancel.request', cancelId: record.cancelId,
    target: record.target, cause, turn: record.turn, time: Date.now(),
  };
  // 省略：目标已失效时直接结算，以及异步调用后端的 promise。
  live.cancellation = record;
  live.stoppedTurn = record.turn;
  this.#notifyLeases(live, 'onCancel');
  if (cause === 'interrupt') this.#discardQueue(live);
  this.#publish(live, [request]);
  return record.promise;
}
```

`cancel` 里还保留排队输入，只有 `interrupt` 会丢弃未发送项。下面是 `#updateTurns` 处理回合号歧义的节选，注释为讲解补充：

```js
#updateTurns(live, batch, { notify = true } = {}) {
  for (const event of batch) {
    if (event.parentCallId !== undefined) continue;
    if (event.type === 'turn.start') {
      const previous = live.openTurns.get(event.turn);
      // 同号回合再次出现，说明无法用 turn.end 证明它结束的是哪一个。
      if (previous) previous.ambiguous = true;
      live.activeTurn = { turn: event.turn, turnToken: ++live.turnToken };
      live.openTurns.set(event.turn, {
        turnToken: live.turnToken,
        ambiguous: previous !== undefined,
      });
    } else if (event.type === 'turn.end') {
      const ended = live.openTurns.get(event.turn);
      // 歧义回合保持打开，后续的结束事件不能关闭它。
      if (ended && !ended.ambiguous) {
        live.openTurns.delete(event.turn);
        if (live.activeTurn?.turnToken === ended.turnToken) live.activeTurn = null;
        const cancellation = live.cancellation;
        if (cancellation?.target.turnToken === ended.turnToken &&
            !cancellation.turnState?.ambiguous) {
          cancellation.ended = true;
          if (cancellation.receipt?.outcome === 'confirmed') live.cancellation = undefined;
        }
      }
    }
  }
}
```

```mermaid
sequenceDiagram
  accTitle: 取消围栏如何隔离旧回执
  participant N0 as "外部 Agent"
  participant N1 as "取消围栏"
  participant N2 as "后端"
  participant N3 as "旧回执"
  participant N4 as "已失效目标"
  participant N5 as "新回合"
  participant N6 as "用户"
  N0 ->> N1 : 先建立围栏
  N0 ->> N2 : 再通知后端
  N2 ->> N3 : 返回旧回执
  N3 ->> N4 : 只能落到
  N1 ->> N5 : 避免旧取消误停
  N1 ->> N6 : 歧义时阻止提交
```

==先建立围栏再通知后端==，因此即使回合在取消调用前结束，旧回执也只能落到已失效的目标上。代价是出现歧义回合时，用户可能无法继续向该会话提交输入；但它避免了更严重的错误：旧取消到达时把新回合停掉。

::warning[回合号复用时保持围栏直到会话关闭]

## 实践建议与设计启示

### 最小接入与运行边界

```mermaid
flowchart TD
    accTitle: 本机与远程两种部署边界
    subgraph Phone[手机端]
        App[Flutter 应用]:::entry
        LocalRuntime[内置 DSH]:::core
    end
    subgraph Desk[电脑端]
        RemoteHost[独立 Agent 主机]:::core
        DshWeb[DSH Web 与桥]:::core
    end
    subgraph Cloud[外部服务]
        Relay[盲中继或 TURN]:::external
        Model[模型 API]:::external
    end
    App -->|本机回环| LocalRuntime
    App -->|SSH 或隧道| DshWeb
    App -->|SSH 或隧道| RemoteHost
    DshWeb --> Model
    LocalRuntime --> Model
    App -->|配对与信令| Relay
```

手机上可以只安装 App 与内置运行时，所有会话走本机回环；也可以完全不装本机引擎，经 SSH 连接电脑上的 DSH 或独立 Agent 主机。Noise 隧道用于手机与电脑不在同一局域网、无法直接 SSH 的场景，盲中继只转发密文，模型请求仍由实际运行 Agent 的主机发出。

仓库目录可以按“端侧 / 运行时 / 主机 / 协议资产”四块理解，下面只列与最小接入相关的路径：

```text
app/                      Flutter 界面、状态与原生宿主
  lib/state/              连接装配与主机选择
  lib/ui/                 页面与交互
packages/                 纯 Dart 协议包
  dsh_client/             RPC、Mux、会话流
  dsh_remote/             隧道、SSH、Relay 与 Noise
runtime/                  本机引擎与宿主侧程序
  boot/                   profile 准备与启动
  patches/                上游补丁序列与锁定哈希
  bridge/dsh-go-bridge/   App 与引擎之间的桥
  agent-host/             外部 Agent 独立主机
```

```mermaid
flowchart TD
  accTitle: 最小构建路径
  N0["Linux x86_64 构建机"]
  N1["setup-toolchain.sh"]
  N2["Android 运行时"]
  N3["APK"]
  N0 -->|"要求 Linux x86_64"| N1
  N1 -->|"先运行脚本"| N2
  N2 -->|"随后构建"| N3
```

仓库的构建入口已经给出最小路径：先跑 `tooling/setup-toolchain.sh`，再构建 Android 运行时与 APK。下面的命令来自 `README.zh.md` 与 `CONTRIBUTING.md`，要求 Linux x86_64 构建机；更高版本兼容性材料未说明。

```bash
git clone https://github.com/ccch1mneyyy/dsh-go.git && cd dsh-go
bash tooling/setup-toolchain.sh && source tooling/env.sh
bash runtime/build-runtime.sh arm64-v8a
bash tooling/build-apk.sh -f arm64 --no-companion
```

下面是一个最小 Dart 客户端示意，API 均来自 `packages/dsh_client`；省略了错误处理与真实的 token 获取：

```dart
import 'package:dsh_client/dsh_client.dart';

Future<void> main() async {
  final client = await DshClient.connect(
    launchUrl: 'http://127.0.0.1:3080/?token=REPLACE_ME',
  );
  final created = await client.createSession(cwd: '/data/ws');
  final sub = client.watch(created.sessionId).listen((event) {
    // 快照、增量事件和连接状态都从这里进入界面状态。
  });
  // 返回只表示进入收件箱，结果通过 watch 流回来。
  await client.prompt(created.sessionId, '运行测试并汇报失败用例');
  await Future<void>.delayed(const Duration(minutes: 1));
  await sub.cancel();
  await client.close();
}
```

### 选型：本机、SSH 还是中继

```mermaid
flowchart TD
    accTitle: 本机、SSH 与中继如何选择
    A([要运行 Agent]):::entry --> B{手机能长期运行}:::core
    B -->|能| C[本机引擎]:::ok
    B -->|不能| D{同一网络可 SSH}:::core
    D -->|可| E[SSH 远程主机]:::ok
    D -->|不可| F{已配对且账号可用}:::warn
    F -->|可用| G[Noise 隧道或中继]:::ok
    F -->|不可| H([先完成配对]):::danger
```

如果你需要离线、低延迟且不依赖电脑，选本机引擎；代价是手机要承担运行时与进程保活。若电脑已在同一网络或可 SSH，SSH 远程主机更省电，也更容易使用电脑上的工具链。只有既不能直连、又需要跨网络访问时，才引入 Noise 隧道与中继。

### 排障：先定位断在哪一层

```mermaid
flowchart TD
    accTitle: 连接或事件异常先查哪一层
    A([界面无更新或报错]):::entry --> B{HTTP 401 或 403}:::core
    B -->|是| C[重新登录并检查 Host]:::warn
    B -->|否| D{等待 ready 超时}:::core
    D -->|是| E[检查引擎进程与 token]:::warn
    D -->|否| F{远端返回方法不允许}:::core
    F -->|是| G[检查主机版本与白名单]:::warn
    F -->|否| H[检查序号缺口与快照修复]:::warn
```

排障时先把症状映射到状态机，而不是先看界面：401/403 属于未授权，检查登录与 Host 头；长时间没有 `ready` 属于连接失败，检查引擎进程与 token；远端返回 `METHOD_NOT_ALLOWED` 属于端点或版本不匹配；界面停在半截则优先怀疑 `seq` 缺口或快照修复。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 同一客户端要连本机、SSH、Noise 隧道 | 用统一载波接口隔离传输，会话 API 不感知链路 | 新载波需要实现 `call`、`openLink`、能力声明与错误映射；没有上行的载波要显式拒绝 `sendItem` | 用假载波注入断线、401、响应超限，断言错误分类与流失败一致 |
| 连接可能随时断开，审批不能丢 | 只重投待人工处理的请求，其余通知不重放；持久事件按 `seq` 补齐 | 新业务若要“至少一次”语义，需自己在存储层做幂等，而不是打开全局重试 | 断线后重连，断言旧通知不出现、审批同 `eventId` 只处理一次、缺口由快照修复 |
| 远端写入不能被重复执行 | 可重放性由显式白名单声明，结果未知不自动重传 | 新端点需要先判断幂等性；非幂等写入应返回明确“结果未知” | 构造“已派发但响应超限”的假 Host，断言写入只执行一次且客户端收到错误 |
| 多 Agent 跨设备协作，无中心锁 | 单写者追加日志加确定性折叠，冲突保留旁支结果 | 新记录类型必须定义排序、基线与冲突规则；不能依赖到达顺序 | 让两台主机离线并发修改同一任务，合并后断言主路径与 `others` 一致 |
| 外部 Agent 可能在同一回合号上重启 | 取消绑定实例与回合令牌，歧义时保持围栏直到会话关闭 | 新后端若不能稳定提供回合号，需要引入单调序号或会话隔离 | 旧目标取消返回 `skipped`；同号回合重启后新输入被拒绝直到关闭 |

### 已知限制与简化条件

- 版本锁定：目标提交内置 DSH `0.3.0-rc.2`、Node `24.22.3`，补丁需与 `pins.json` 一起通过校验；更高版本的上游兼容性材料未说明。
- 资源上限：`AgentHub` 在手机默认最多 2 个 live 会话、电脑 4 个；调高上限会增加内存和后端进程压力，手机端尤其需要谨慎。
- 远端能力：只允许白名单端点，流没有 uplink；旧 Host 缺少某端点时需要版本协商或降级，不能假设所有主机都支持同一能力集。
- 形态限制：仓库设计文档说明，只有 Relay 而没有 SSH 的电脑仍需要一条不经过 DSH 的中继；完全没装 DSH 的电脑可跑独立 Agent 主机，但 App 主机列表仍要求有 DSH。
- 验证边界：本文核对的是源码与仓库内设计文档，未在真机或线上中继上做并发、时延与弱网压测；这些数据材料未说明。

## 参考来源

### 相关高星 GitHub 仓库

- [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)：上游 DSH 引擎与“一切皆插件”的 Cordis 架构，帮助理解本文的引擎边界与插件装载方式。
- [liguobao/ds-harness-remote](https://github.com/liguobao/ds-harness-remote)：DSH Go 远端载波依赖的远程访问方案，包含端到端加密、路径协商与 ACP 工作区协议。
- [cordiverse/cordis](https://github.com/cordiverse/cordis)：DSH 与桥接插件使用的组合框架，帮助理解插件生命周期与效应注册。

### 相关深度文章与官方资料

- [The Noise Protocol Framework](https://noiseprotocol.org/noise.html)：Noise 握手与传输消息的官方规范，帮助理解 `Noise_IK_25519_ChaChaPoly_SHA256` 的安全边界。
