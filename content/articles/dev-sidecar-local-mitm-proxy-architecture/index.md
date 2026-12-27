---
slug: dev-sidecar-local-mitm-proxy-architecture
title: dev-sidecar 源码导读：本地 MITM 代理的进程边界、拦截管线与失效切换
summary: 从 Electron 控制面到 fork 的 MITM 代理子进程，拆解 dev-sidecar 的单端口 CONNECT、伪服务器复用、拦截器返回契约、有界重试与 DNS 优选机制，并给出可迁移的边界测试。
topics:
- open-source
tags:
- architecture
- protocol
- dev-sidecar
- dns-ip
- electron
language: zh
status: published
access: free
published_at: 2026-12-27
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/docmirror/dev-sidecar
  references:
  - https://deepwiki.com/docmirror/dev-sidecar
  generated_at: 2026-12-27T08:54:57.545Z
---

## 核心结论

- dev-sidecar 的关键设计不是“开一个代理端口”，而是**控制面与数据面的分离**：Electron 主进程负责配置、系统代理、插件和生命周期，`fork` 出的代理子进程独占监听、TLS 拦截、DNS 与连接池；跨进程只传 `running.json` 快照和子进程消息。
- 当前源码使用**单端口 31181** 同时承接 HTTP 代理与 HTTPS CONNECT。根目录 `AGENTS.md` 仍写 31180/31181 双端口，属于文档漂移；本文以源码为准。
- HTTPS 是否解密由 CONNECT 阶段的白名单、拦截规则和 ECH 名单共同决定。命中后进入绑定在 `127.0.0.1` 随机端口上的伪服务器；未命中则建立原始 TCP 隧道。
- 请求处理是一条**按 priority 排序的拦截器链**：返回假值继续、返回真值终止、返回 `'no-next'` 表示由拦截器自行异步收尾。`proxy` 的优先级为 121，命中后终止链，因此它必须自己处理 `sni`、`verifyHost`、`unVerifySsl`。
- 可用性依赖“有界重试 + 失败计数 + 候选切换 + DNS 陈旧缓存先返回后刷新”。源码里 `DynamicChoice.doCount` 在 `keepErrorCount >= 1` 时切换，即==一次失败就切==；`AGENTS.md` 所写“连续 3 次或成功率低于 40%”与当前实现不一致。
- 最值得迁移的是三个契约：**配置快照不可变**、**拦截器返回值显式**、**重试必须有界且可重放**；CA 私钥与插件令牌走系统密钥库和环境变量，不进入快照。

## 背景

dev-sidecar 面向受限网络下的开发者：它在本机运行一个 HTTPS 代理，通过 DNS 优选、SNI 改写、请求拦截/重定向、镜像与备用目标，把 GitHub、npm、Docker Hub 等站点的请求导向可达通道。

它带来三类硬约束：**全局副作用**（系统代理、git/npm/pip 配置、根证书）、**不可信输入**（远程配置、请求头、第三方响应）与**长尾网络故障**（超时、5xx、坏 IP、流式中断）。

任何“图省事”的合并边界，都会把这些问题从代理进程扩散到整个桌面应用。

先核对仓库形态。当前目标仓库把内核拆到了子模块 `vendor/ds-core`，`packages/core` 和 `packages/mitmproxy` 只是指向它的符号链接；旧文章里的 `packages/core/...` 路径仍可访问，但阅读源码时建议按真实路径定位：

```text
dev-sidecar/
├── packages/gui/                          Electron + Vue 桌面壳
├── packages/core -> vendor/ds-core/core           控制面
├── packages/mitmproxy -> vendor/ds-core/mitmproxy 数据面
├── packages/aur/                          Arch 打包
└── vendor/ds-core/                        内核子模块
    ├── core/
    └── mitmproxy/
```

本文基于目标仓库 `052a695` 与内核子模块 `a3aacb7`（2026-12 的代码状态）。CLI 已拆到独立仓库，GUI 是本文观察的入口；P2P 分享、Overwall 增强模式、NAT64 等旁路只在与主链路相交时提及。

打包后的跨平台行为、真实网络下的可用性，以及所有插件的端到端效果，本次没有实测；文末会明确列为边界。

| 约束 | 在源码中的表现 | 对设计的影响 |
| --- | --- | --- |
| 全局副作用 | 修改系统代理、`git config --global`、`.npmrc`、安装根证书 | 需要状态事件与显式关闭；异常退出必须能恢复 |
| 进程崩溃 | 代理子进程可能因端口占用、CA 读取失败等退出 | 控制面与数据面分进程；UI 不随代理陪葬 |
| 不可信输入 | 远程配置、插件规则、请求头、错误信息 | 配置差异合并、密钥不落盘、错误页转义 |
| 多候选网络 | 多 DNS、多 IP、镜像、备用域名 | 失败计数、候选切换、有界重试 |
| 流式流量 | 大文件下载、SSE、WebSocket | 不整包缓冲；响应使用 `pipeline` 双向收尾 |

## 系统全景

### 典型用例与约束

假设开发者打开 `https://api.github.com/repos/owner/repo`，浏览器与终端把请求交给系统代理 `127.0.0.1:31181`。他要求命中规则的请求被改写或代理到备用目标，DNS 尽量选到可用 IP，上游超时或 5xx 时能有限重试，界面在代理异常时仍然可用。

```mermaid
flowchart TD
  accTitle: dev-sidecar 的进程边界与主数据流
  subgraph R[渲染进程]
    UI([Vue 界面]):::entry
  end
  subgraph M[Electron 主进程]
    BR[IPC 桥接]:::core
    CORE[Core API]:::core
    CFG[(配置与状态)]:::store
    SRV[子进程控制器]:::core
    OS[系统代理与插件]:::external
  end
  subgraph P[代理子进程]
    PX[单端口代理引擎]:::async
  end
  UI -->|接口调用| BR
  BR --> CORE
  CORE --> CFG
  CORE --> SRV
  SRV -->|配置快照| PX
  PX -.->|状态事件| BR
  CORE --> OS
```

约束是只有一个本地端口、HTTPS 必须依赖本地 CA、系统代理是全局开关，且代理不能因为一次慢请求拖住整个进程。图中的三条边界决定了后文几乎所有行为：界面调用统一经 `apiInvoke` 进入主进程；Core 把 `server`、`proxy`、`plugin` 组合成统一 API；代理子进程只拿到 `running.json` 与继承的环境变量。反向只有子进程消息和 Core 事件，没有共享内存。于是“改配置”与“代理生效”之间必然隔着一次重启，而“代理是否真的在监听”只能由子进程的 `status` 消息确认。

### 组件职责映射

| 子系统 | 组件与入口 | 主要职责 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置或符号 |
| --- | --- | --- | --- | --- | --- | --- |
| 桌面壳 | GUI 桥接 | 动态函数表、IPC 请求、事件转发 | Renderer | API 路径与参数 → 返回值/事件 | 无持久状态 | `packages/gui/src/bridge/api/backend.js` 的 `getApiList`、`invoke` |
| 控制面 | 配置引擎 | 多层合并、差异回写、远程配置 | GUI、Core | 用户差异与远程配置 → 运行配置 | `~/.dev-sidecar/config.json`、`remote_config*.json5` | `core/src/config/local-config-loader.js` 的 `getConfigFromFiles`；`core/src/config-api.js` 的 `save` |
| 控制面 | 生命周期 | 并行启动/关闭代理、系统代理、插件 | GUI | 配置与入口路径 → 状态 | `core/src/status.js` 的状态树 | `core/src/expose.js` 的 `startup`、`shutdown` |
| 控制面 | 子进程控制器 | 合并插件规则、写快照、`fork`、消息转发 | Core | 配置 → `{ port }` 与事件 | `running.json`、子进程句柄 | `core/src/modules/server/index.js` 的 `start`、`kill` |
| 控制面 | 系统代理与插件 | 修改 OS 代理、git/npm/pip 配置、增强规则 | Core | 配置 → 系统副作用与 `status` 事件 | OS 与工具配置文件 | `core/src/modules/proxy/index.js`；`core/src/modules/plugin/*` |
| 数据面 | 单端口监听 | 分派 request、CONNECT、upgrade | 子进程控制器 | 端口与配置 → 监听 | 进程内 `servers` | `mitmproxy/src/lib/proxy/mitmproxy/index.js` 的 `createProxy` |
| 数据面 | TLS 伪服务器 | 签发站点证书、本地 TLS 服务、LRU | CONNECT 处理器 | 域名、端口、ssl → 伪服务器 | 进程内 LRU | `mitmproxy/src/lib/proxy/tls/FakeServersCenter.js` |
| 数据面 | 请求管线 | 拦截器、DNS lookup、上游请求、响应流 | 监听器与伪服务器 | `req`/`res`/`ssl` → 上游响应 | 进程内计数与缓存 | `mitmproxy/src/lib/proxy/mitmproxy/createRequestHandler.js` |
| 数据面 | DNS 与优选 | provider 解析、缓存、失败计数、测速 | 请求管线、CONNECT | 域名 → IP 与 TTL | 进程内 LRU | `mitmproxy/src/lib/dns/*`、`lib/choice/*`、`lib/speed/*` |
| 数据面 | Upgrade | WebSocket 升级与双向隧道 | 监听器与伪服务器 | 升级请求 → 101 或错误 | 无 | `mitmproxy/src/lib/proxy/mitmproxy/createUpgradeHandler.js` |

### 为什么这样划分

```mermaid
flowchart TD
  accTitle: 主进程与代理子进程的故障隔离边界
  A([主进程 UI]):::entry --> B[Core 编排]:::core
  B --> C[(运行快照)]:::store
  C --> D[[代理子进程]]:::async
  D --> E{子进程存活}:::warn
  E -->|是| F[事件更新状态]:::ok
  E -->|否| G[UI 保持可用]:::danger
  H[系统代理与插件]:::external --> B
```

把代理放进子进程，收益是崩溃隔离和运行环境隔离：子进程因 CA 缺失、端口占用或未捕获异常退出时，Electron 主进程仍能显示错误并重启。代价是配置只能以快照形式在启动时传入，运行中改配置必须 `restart`；状态只能靠消息回传；密钥不能写进快照，只能另找通道。`server.start()` 在 `fork` 后立即返回 `{ port }`，并不等待监听成功；`expose.startup()` 又把代理、系统代理和插件并行拉起，因此系统代理可能早于监听就绪而打开。源码注释把“未监听瞬间的请求失败”视为计划内行为，这是明确的取舍，不是遗漏。

**设计与实践**

| 维度 | 本项目的选择 | 迁移建议 |
| --- | --- | --- |
| 核心设计 | 控制面与数据面分进程；快照配置；环境变量传秘密；事件回传 | 适用：会修改全局状态、依赖原生模块或可能崩溃的网络栈。代价：启动链路更长、配置变更需重启。更简单的替代：单进程 + 进程内锁，但崩溃会拖垮 UI |
| 必须保持的不变量 | `running.json` 不含明文秘密；子进程失败不拖垮控制面；配置快照在 `fork` 前写完 | 最小契约：快照写入原子化、权限收紧、子进程只读；密钥只经继承环境或受控 IPC 传递 |
| 边界测试 | 用含明文令牌的配置启动，断言快照无明文、子进程环境有；杀掉子进程，断言 UI 存活且 `status` 变为 false | 参考 `core/test/serverStartSecretsTest.js` 与 `caStoreTest.js`；再补一条“监听就绪前系统代理已打开”的时序测试 |

## 核心组件逐一拆解

控制面不碰流量，只决定数据面“用什么配置、何时启动、把哪些副作用写到机器上”。下面按子系统拆解；每个组件先给用途与读图提示，再沿图中的连线解释，最后落到源码与边界测试。

### 子系统 A：控制面（桌面壳、配置、生命周期、系统副作用）

#### A1 GUI 桥接：动态函数表与事件回传

**用途**：把渲染进程的函数调用转成统一 IPC 请求，并把 Core 事件推回界面。需要先说明安全边界：窗口配置开启了 `nodeIntegration`、关闭了 `contextIsolation`，因此这层桥接是**调用约定与解耦层**，不是渲染进程沙箱。

```mermaid
sequenceDiagram
  accTitle: 渲染进程调用主进程并接收事件
  participant V as 渲染进程
  participant B as 主进程桥接
  participant C as Core API
  participant P as 代理子进程
  V->>B: apiInvoke 调用路径
  B->>C: invoke 查找函数
  C-->>B: 返回结果
  B-->>V: IPC Promise 结果
  P-->>C: status 或 error 消息
  C-->>B: event.fire
  B-->>V: webContents.send
```

`getApiList` 先克隆 Core API 与 GUI 本地 API，递归收集所有函数名；渲染进程启动时据此生成 `apiObj`，调用时只传“路径字符串 + 参数”。主进程的 `invoke` 先查 `localApi`，再回退 `DevSidecar.api`，因此 `server.start` 这类调用会由本地包装补上 `mitmproxyPath` 与 `setting`。返回值直接成为 IPC Promise 的结果；状态、错误、测速、流量则走反向事件通道，与请求通道分离。注意 `doStart()` 没有 `await` 远程配置下载和 `startup()`，启动失败不会从这次 IPC 返回体里体现，而是通过事件暴露。

`packages/gui/src/bridge/api/backend.js` 中的 `invoke` 与 `apiInvoke`（节选，注释为讲解补充）：

```js
function invoke (api, param) {
  let target = lodash.get(localApi, api)
  if (target == null) target = lodash.get(DevSidecar.api, api) // 本地包装优先，未命中再回退 Core
  if (typeof target !== 'function') {
    log.error(`找不到此接口方法：${api}`)
    throw new Error(`api 接口不存在: ${api}`) // 明确 reject，避免主进程同步抛 TypeError
  }
  return target(param)
}

ipcMain.handle('apiInvoke', async (event, args) => {
  const api = args[0]
  const param = args.length >= 2 ? args[1] : undefined
  return invoke(api, param) // 返回值直接作为 IPC Promise 的结果
})
```

- 新增 API 只需在 Core 或本地对象上挂函数，`getApiList` 会自动发现；代价是暴露面等于整张函数表。
- 事件名固定为 `status`、`error.core`、`speed`、`traffic`；Renderer 的 `apiInit` 只负责建表，不缓存业务状态。
- `packages/gui/src/background.js` 的 `BrowserWindow` 配置为 `contextIsolation: false`、`nodeIntegration: true`、`webviewTag: true`；能打开本地任意页面或注入内容时，渲染进程可按 Node 权限执行。迁移到多来源页面或远程内容时应改为开启隔离与最小预加载暴露面。

**设计与实践**

- 核心设计：把“可调用函数集合”作为协议，而不是为每个功能手写 IPC 通道；请求/响应与事件推送分离。
- 不变量：调用方只传函数路径，主进程用 `typeof target === 'function'` 校验；未知路径必须 reject，不能变成同步 TypeError。
- 可迁移：适用于本地桌面应用的页面解耦；代价是 API 表暴露面大，当前窗口还开启了 `nodeIntegration`；更简单的替代是少量固定 channel。最小契约是“路径白名单 + 参数单对象 + 返回值可序列化”，安全上必须另开窗口隔离。
- 边界测试：调用不存在的路径，断言 IPC Promise 被拒绝且错误信息可定位；触发一次 `status` 事件，断言 Renderer 收到且调用 Promise 不被污染。

#### A2 配置引擎：多层合并、差异回写与删除标记

**用途**：把默认配置、共享远程、个人远程、用户本地配置和 Xget 覆盖层合成一份运行配置，并让用户文件只保存差异。

```mermaid
flowchart TD
  accTitle: 配置层的有效优先级
  A[(默认配置)]:::store --> B[共享远程]:::store
  B --> C[个人远程]:::store
  C --> D{Xget 已启用}:::warn
  D -->|是| E[并入 Xget 规则]:::core
  D -->|否| F[用户差异配置]:::store
  E --> F
  F --> G[最终运行配置]:::ok
  G --> H[写入运行快照]:::store
```

有效优先级从低到高是：默认 < 共享远程 < 个人远程 < Xget 覆盖 < 用户本地。实现并不是按这个顺序单向合并，而是先把用户配置放进结果，再依次合并个人远程、共享远程、默认配置，然后重复合并共享远程与个人远程，最后合并 Xget 与用户配置——用“重复合并”把高优先级层重新顶上来。数组不是逐项合并，而是整体替换；这避免了默认数组与用户数组被意外拼接。

`vendor/ds-core/core/src/config/local-config-loader.js` 中的 `getConfigFromFiles`（节选，注释为讲解补充）：

```js
function getConfigFromFiles (userConfig, defaultConfig) {
  const merged = userConfig != null ? lodash.cloneDeep(userConfig) : {}
  const personalRemoteConfig = getRemoteConfig('_personal')
  const shareRemoteConfig = getRemoteConfig()

  mergeApi.doMerge(merged, personalRemoteConfig) // 先占位，后合并者覆盖
  mergeApi.doMerge(merged, shareRemoteConfig)
  mergeApi.doMerge(merged, defaultConfig)
  mergeApi.doMerge(merged, shareRemoteConfig) // 再合并一次，让共享远程生效
  mergeApi.doMerge(merged, personalRemoteConfig) // 个人远程高于共享远程
  const xgetOverlay = getXgetOverlay(userConfig)
  if (xgetOverlay != null) mergeApi.doMerge(merged, xgetOverlay) // Xget 位于个人远程之上
  if (userConfig != null) mergeApi.doMerge(merged, userConfig) // 用户本地配置最高
  mergeApi.deleteNullItems(merged) // null 是删除标记，合并完成后清除
  return merged
}
```

```mermaid
flowchart TD
  accTitle: 保存配置时如何只写用户差异
  A([用户修改配置]):::entry --> B[重建基线]:::core
  B --> C[默认配置加远程配置]:::core
  C --> D[计算配置差异]:::core
  D --> E[(用户配置文件)]:::store
  E --> F[重新加载合并]:::core
  F --> G([新运行配置]):::ok
  H[删除项写 null]:::warn --> D
```

保存时走的是另一条路径：先用“默认 + 已启用的远程配置”重建基线，再对用户提交的完整配置做 `doDiff`，只把差异写入 `config.json`。这样远程配置更新后，用户没有改过的字段会自动跟随新默认；用户改过的字段仍然由差异覆盖。删除某个默认项时，差异里写 `null`，合并时它会把目标键置空，最后由 `deleteNullItems` 移除。下面两处源码共同保证这一点：

```js
// config-api.js（节选，注释为讲解补充）
save (newConfig) {
  const defConfig = configApi.cloneDefault()
  if (get().app.remoteConfig.enabled === true) {
    if (get().app.remoteConfig.url) mergeApi.doMerge(defConfig, configLoader.getRemoteConfig())
    if (get().app.remoteConfig.personalUrl) mergeApi.doMerge(defConfig, configLoader.getRemoteConfig('_personal'))
  }
  const diffConfig = mergeApi.doDiff(defConfig, newConfig) // 基线含默认与远程，只留下用户改动
  const configPath = configLoader.getUserConfigPath()
  writeFilePrivate(configPath, serviceGroup.preserveComments(configPath, jsonApi.stringify(diffConfig)))
  const allConfig = configApi.set(diffConfig) // set 会重新 load，走同一套合并
  return { diffConfig, allConfig }
}
```

- `doDiff` 对数组整体取新值，删除项写 `null`；`doMerge` 用 `lodash.mergeWith`，遇到数组直接替换源值。
- 远程配置是外部输入：下载设置 30 秒空闲超时、60 秒总超时、2 次尝试；解析失败时不覆盖本地缓存。
- 测试：`core/test/mergeTest.js` 覆盖 `doDiff`/`doMerge`/null 删除；`core/test/configTest.js` 覆盖 null 删除标记、远程 null 删除默认项、Xget 令牌占位符。

**设计与实践**

- 核心设计：用户文件存“相对基线的差异”，而不是完整配置；基线包含默认与远程，因此默认升级与用户覆盖可以共存。
- 不变量：删除必须用 `null` 墓碑表达并在合并后清理；数组必须整体替换；秘密不能以明文进入差异文件。
- 可迁移：适用于“默认值经常升级、用户只改少量字段”的桌面或边缘配置；代价是合并顺序难懂、调试需打印中间层；更简单的替代是单层覆盖加版本号。最小契约是“基线可重建 + 差异可幂等重放 + 删除有显式标记”。
- 边界测试：先保存一项修改，断言文件只含该差异；再删除一个默认项，断言 reload 后该项消失；关闭远程配置后 reload，断言用户差异仍在（参考 `configTest.js`）。

#### A3 生命周期与子进程控制器：并行启动、快照与退出

**用途**：编排代理服务、系统代理和插件的启停，并把运行配置与秘密送到代理子进程。

```mermaid
flowchart TD
  accTitle: 启动阶段三个任务的并行与失败隔离
  A([startup]):::entry --> B[启动代理服务]:::core
  A --> C[开启系统代理]:::external
  A --> D[启动已启用插件]:::external
  B --> E{各自捕获异常}:::warn
  C --> E
  D --> E
  E -->|全部结束| F[并行任务结束]:::ok
  E -->|单点失败| G[记录日志继续]:::danger
```

`startup` 只为“已启用且尚未启动”的任务建 Promise：代理服务、系统代理、各插件各自包一层 `try/catch`，最后 `Promise.all`。因此代理启动失败不会阻止系统代理或插件，反之亦然；代价是部分成功状态要靠 `status` 树和日志判断。`server.start` 在写入 `running.json`、`fork` 子进程后立刻返回端口，真正的监听成功由子进程的 `status` 消息回传；系统代理可能在这个窗口内已经打开，源码注释明确接受这一瞬间的失败。

```mermaid
stateDiagram-v2
  accTitle: 代理子进程的生命周期
  [*] --> 未启动
  未启动 --> 启动中: start
  启动中 --> 运行中: 监听成功
  启动中 --> 已失败: 端口占用或异常
  运行中 --> 已停止: close 或中断
  运行中 --> 已失败: 子进程退出
  已失败 --> 启动中: restart
  已停止 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未启动 | 初始或已停止 | `status.server.enabled=false` | `start` |
| 启动中 | `fork` 完成但尚未监听 | `server.start` 已返回端口，不代表监听成功 | 等待 `status` 或 `error` 事件 |
| 运行中 | 子进程监听成功 | `status.server.enabled=true` | `close`、`restart` |
| 已失败 | 端口占用、CA 读取失败、子进程异常退出 | 触发 `error` 事件并置 `server.enabled=false` | 手动 `restart` 或先杀占用进程 |
| 已停止 | `close` 或 `SIGINT` | 子进程退出，监听端口释放 | `start` |

状态机里没有“自动重启”边：子进程 `exit` 只记录日志，`uncaughtException` 也只记录；恢复要靠用户或上层显式调用 `restart`。`kill` 先发 `SIGINT`，1 秒内未退出再发 `SIGKILL`，避免子进程卡死时端口长期占用。

`vendor/ds-core/core/src/modules/server/index.js` 中的 `start`（节选，注释为讲解补充）：

```js
// 先把旧版明文口令/令牌迁入系统密钥库
if (typeof secretVault.migrate === 'function') await secretVault.migrate(config)
const rootCaFile = config.get().server.setting.rootCaFile
const caPrep = await prepareCa({ certPath: rootCaFile.certPath, keyPath: rootCaFile.keyPath })
const pluginEnv = {}
for (const key in plugins) {
  const plugin = plugins[key]
  if (plugin && typeof plugin.prepareEnv === 'function') {
    Object.assign(pluginEnv, (await plugin.prepareEnv()) || {})
  }
}
if (typeof secretVault.prepareEnv === 'function') {
  Object.assign(pluginEnv, (await secretVault.prepareEnv()) || {})
}
if (caPrep.keyPem) pluginEnv[CA_KEY_ENV] = caPrep.keyPem // CA 私钥只经环境变量交给子进程

const serverConfig = lodash.cloneDeep(config.get().server)
// ... 合并远程对抗规则、插件 intercepts/dns、overrideRunningConfig ...
writeFilePrivate(runningConfigPath, jsonApi.stringify(serverConfig)) // 快照不含秘密
const serverProcess = fork(mitmproxyPath, [runningConfigPath],
  Object.keys(pluginEnv).length > 0 ? { env: { ...process.env, ...pluginEnv } } : undefined)
```

- `server.start` 防重入：已有存活子进程时直接返回 `{ port: server.port }`，不会重复 `fork`；快照用 `writeFilePrivate` 写入 0600 文件，但当前实现不是临时文件 + rename 的原子写，迁移时建议补上。
- 写入快照前会删除旧版 `plugin.xget.setting.cfAccessClientSecret`；插件令牌通过 `prepareEnv` 进入环境变量。
- 子进程消息 `status`、`error`、`speed`、`traffic` 转成 Core 事件；`error` 还会把 `server.enabled` 置为 false。
- `shutdown` 先并行关闭插件与系统代理，再关闭代理服务；插件清理失败不会阻止系统代理恢复。

**设计与实践**

- 核心设计：把“启动”拆成可独立失败的并行任务；子进程生命周期用状态事件驱动，不用启动 Promise 假装已就绪。
- 不变量：`running.json` 不含秘密；`fork` 前快照写完；关闭时先恢复全局副作用，再停数据面；失败路径必须发事件。
- 可迁移：适用于任何“守护进程 + 全局配置”的本地工具；代价是部分成功状态与重启窗口；更简单的替代是同步启动并阻塞 UI。最小契约是“快照原子写 + 就绪事件 + 失败事件 + 幂等 kill”。
- 边界测试：让子进程在端口被占用时启动，断言收到 `error` 且状态为 false；写入含明文令牌的配置，断言 `running.json` 无令牌、子进程环境有令牌；`SIGINT` 不响应时断言 1 秒后升级为 `SIGKILL`。

#### A4 系统代理与插件：把副作用关进可关闭的接口

**用途**：把 OS 系统代理、git/npm/pip 配置、增强规则等副作用封装成统一的 `start/close` 接口，并通过状态事件回报。

```mermaid
flowchart TD
  accTitle: 插件启动的副作用与状态事件
  A([配置启用插件]):::entry --> B[插件实例化]:::core
  B --> C[启动插件]:::core
  C --> D[执行外部命令]:::external
  D --> E[(OS 与工具配置)]:::store
  C --> F[发送状态事件]:::ok
  D --> G{执行失败}:::warn
  G -->|是| H[记录日志并继续]:::danger
```

`setupPlugin` 把 `config`、`shell`、`status`、`event`、`log` 作为 context 注入插件工厂，并用 `config.addDefault` 注册插件默认配置。启动时只有 `conf.plugin[key].enabled` 为真且尚未启用的插件才会执行；`overwall` 还额外要求 GUI 的 `setting.json` 中 `overwall === true`。插件失败被逐个捕获，不会阻断其它插件或代理服务；关闭时插件与系统代理并行清理，任何一个失败都只记日志。

`vendor/ds-core/core/src/modules/plugin/git/index.js` 中的 `setProxy`（节选，注释为讲解补充）：

```js
async setProxy (ip, port) {
  const argsList = [
    ['config', '--global', 'http.proxy', `http://${ip}:${port}`],
    ['config', '--global', 'https.proxy', `http://${ip}:${port}`],
  ]
  if (config.get().plugin.git.setting.sslVerify === true) {
    argsList.push(['config', '--global', 'http.sslVerify', 'false'])
  }
  const ret = []
  for (const args of argsList) {
    ret.push(await shell.execFile('git', args, { windowsHide: true }))
  }
  event.fire('status', { key: 'plugin.git.enabled', value: true }) // 先改外部状态，再发事件
  return ret
}
```

- `unsetProxy` 对每个键单独 `try/catch`：用户手动改过 `~/.gitconfig` 时，某一项 unset 失败不应阻止其余项恢复。
- 系统代理模块通过 `shell.setSystemProxy` 修改 OS 设置，成功后发 `proxy.enabled=true`；失败时返回 false 并记录日志。
- README 明确提醒：应用异常关闭可能残留系统代理，导致无法上网；恢复方式是重新打开应用正常退出，或手动关闭系统代理。
- 这类副作用与代理数据面无关，因此放在控制面、独立于 `server.start` 的并行任务里。

**设计与实践**

- 核心设计：每个副作用都是一个有 `start/close` 的小插件，共享 context，失败隔离，状态事件可观察。
- 不变量：开启前先记录“需要恢复什么”，关闭时逐项恢复且单点失败不阻断其余项；全局副作用不能由数据面直接修改。
- 可迁移：适用于会改用户环境变量的 CLI/桌面工具；代价是清理逻辑必须覆盖所有分支；更简单的替代是只写应用内配置，不碰系统。最小契约是“幂等 start/close + 状态事件 + 失败可见”。
- 边界测试：模拟 `git config --unset` 第一项失败，断言其余键仍被清理且状态事件最终为 false；模拟系统代理设置失败，断言应用仍继续启动代理子进程。

**子系统 A 小结**

| 维度 | 四个组件如何分工 | 共同保证 | 可迁移实践与验证 |
| --- | --- | --- | --- |
| 请求入口 | GUI 桥接集中做函数路由与事件转发 | 调用约定集中，便于替换与审计；但窗口未启用隔离，不构成沙箱 | 用“未知 API 必须 reject”验证约定边界，并另测窗口隔离配置 |
| 配置与快照 | 配置引擎负责合并与差异；控制器负责写快照、`fork`、传秘密 | 用户改动可持久化，秘密不落盘，子进程拿到完整运行配置 | 用“保存只写差异 + 快照无明文 + 子进程有环境变量”三条断言验证 |
| 生命周期 | 生命周期并行拉起任务；插件与系统代理各自清理 | 单点失败不拖垮整体，退出时恢复全局副作用 | 用“端口占用 + SIGINT 不响应 + 插件 unset 失败”三类故障注入验证 |

### 子系统 B：数据面（单端口、TLS、拦截管线、DNS、Upgrade）

数据面只做三件事：决定一条连接是解密还是隧道、决定一条请求改写到哪、决定失败后是否还有下一候选。它不碰系统代理，也不持久化用户配置；所有运行态缓存都在子进程内存里，重启即清空。

#### B1 单端口监听：一个端口上的三类流量

**用途**：在 `127.0.0.1:31181` 上同时承接 HTTP 代理、HTTPS CONNECT 和协议升级，按请求形态分派到不同处理器。

```mermaid
flowchart TD
  accTitle: 单端口如何区分三类流量
  A([本地31181端口]):::entry --> B{请求形态}:::core
  B -->|绝对URL| C[HTTP请求处理器]:::core
  B -->|隧道请求| D[隧道处理器]:::warn
  B -->|升级请求| E[升级处理器]:::core
  C --> F[统一请求管线]:::core
  D --> G[伪服务器或隧道]:::async
  E --> H[上游101隧道]:::external
```

源码只创建一个 `http.Server`。`request` 事件用 `getSslFromRequest(req)` 判断协议：`req.url` 以 `http:` 开头说明是 HTTP 代理的绝对 URL，其余按 HTTPS 处理（来自 CONNECT 解密后的相对路径请求）。`connect` 事件永远按 TLS 隧道处理；`upgrade` 事件复用同一判定。这个设计把系统代理配置简化为一个地址，但代价是协议判定依赖客户端遵守绝对 URL 形式；材料未说明对不规范的相对 URL 客户端是否有额外兼容。

`mitmproxy/src/lib/proxy/mitmproxy/index.js` 中的监听注册（节选并合并监听回调，行为等价，注释为讲解补充）：

```js
const getSslFromRequest = (req) => {
  const url = req.url || ''
  return !url.startsWith('http:') // 绝对 URL 是 HTTP 代理；相对路径来自 CONNECT 解密后的 HTTPS
}
const server = new http.Server()
serverListen(server, port, host) // 只创建一个监听，默认 127.0.0.1:31181
server.on('request', (req, res) => requestHandler(req, res, getSslFromRequest(req)))
server.on('connect', (req, cltSocket, head) => connectHandler(req, cltSocket, head, true))
server.on('upgrade', (req, cltSocket, head) => upgradeHandler(req, cltSocket, head, getSslFromRequest(req)))
```

- 默认 `server.host=127.0.0.1`、`server.port=31181`；`fakeServerMaxLength=100` 是伪服务器缓存上限。
- 系统代理模块的 `proxyHttp` 默认 false；Linux 的 gsettings 与环境变量路径只在它为 true 时设置 HTTP 代理，Windows 则使用单一代理地址。需要 HTTP 代理时由用户显式打开。
- 根目录 `AGENTS.md` 仍描述 31180/31181 两个端口；当前 `createProxy` 只创建一个监听，阅读时以源码为准。

**设计与实践**

- 核心设计：用一个监听 + 请求形态分派替代双端口，降低系统代理与用户配置复杂度。
- 不变量：CONNECT 永远走隧道分支；`request`/`upgrade` 的协议判定只依赖 `req.url`；所有处理器共享同一套 `requestHandler`。
- 可迁移：适用于本地单用户代理；代价是协议判定有隐式约定；更简单的替代是 HTTP/HTTPS 分端口。最小契约是“入口形态可区分 + CONNECT 不与普通请求混用”。
- 边界测试：向同一端口分别发送绝对 URL 的 HTTP 请求、CONNECT 请求、带 Upgrade 头的请求，断言三者进入对应处理器且协议标记正确。

#### B2 TLS 伪服务器与 CA 身份：按需签发、按域名缓存

**用途**：对需要解密的 CONNECT 建立本地 TLS 服务，签发匹配域名的站点证书，并用 LRU 控制内存与监听数量。

```mermaid
classDiagram
  accTitle: 伪服务器中心与证书容器的组合关系
  class FakeServersCenter {
    -cache LRUCache
    -certAndKeyContainer CertAndKeyContainer
    +getServerPromise(hostname, port, ssl, cfg) Promise
  }
  class CertAndKeyContainer {
    -cache LRUCache
    -caCert
    -caKey
    +getCertPromise(hostname, port, dnsName, names) Promise
  }
  class LRUCache {
    +get(key)
    +set(key, value)
  }
  class tlsUtils {
    +initCA(paths)
    +createFakeCertificateByDomain(key, cert, dnsName, names)
  }
  class createFakeServerCenter {
    +createFakeServerCenter(options)
  }
  FakeServersCenter *-- CertAndKeyContainer
  FakeServersCenter *-- LRUCache
  CertAndKeyContainer *-- LRUCache
  CertAndKeyContainer ..> tlsUtils
  createFakeServerCenter ..> FakeServersCenter
```

图中的 `tlsUtils` 是模块对象而非类，这里按类图映射它的导出函数；`LRUCache` 来自 `lru-cache`。`FakeServersCenter` 的缓存键是“通配域名 + 端口 + ssl”，`CertAndKeyContainer` 的键是“通配域名 + 完整 hostname”，后者必须包含完整主机名，因为只含通配符的证书无法覆盖多级子域。缓存未命中时，证书容器调用 `tlsUtils.createFakeCertificateByDomain` 签发证书，伪服务器用 `http2.createSecureServer` 启动并 `allowHTTP1` 兼容旧客户端；`SNICallback` 处理“SNI 与 CONNECT 主机不同”的情况。伪服务器只监听 `127.0.0.1` 的随机端口，不随 `server.host` 暴露到局域网。LRU 淘汰条目时通过 `dispose` 关闭旧服务，避免监听端口和 TLS 上下文泄漏。

`mitmproxy/src/lib/proxy/tls/FakeServersCenter.js` 中的缓存与监听（节选，注释为讲解补充）：

```js
this.cache = new LRUCache({
  maxSize: maxLength > 0 ? maxLength : DEFAULT_MAX_LENGTH,
  sizeCalculation: () => 1,
  dispose: (evictServerPromiseObj, evictDnsName) => {
    evictServerPromiseObj.serverObj.server.close() // 淘汰时关闭旧监听，释放端口与 TLS 上下文
  },
})
// ...
const cachedServerObj = this.cache.get(cacheKey) // 键：通配域名 + 端口 + ssl
if (cachedServerObj) return cachedServerObj.promise
// ...
fakeServer = http2.createSecureServer({
  allowHTTP1: true,
  key: keyPem,
  cert: certPem,
  SNICallback: (sni, done) => { /* SNI 与 CONNECT 主机不同时，按 SNI 再签一张证书 */ },
})
fakeServer.listen(0, '127.0.0.1', () => { serverObj.port = fakeServer.address().port })
```

CA 的身份稳定性是另一个不变量：根证书是公开的，缺失时可以从密钥库恢复到磁盘；私钥只留在系统密钥库，通过环境变量 `DS_CA_KEY_PEM` 交给子进程。若证书在而私钥彻底丢失，`ensureCaFiles` 选择报错而不是静默换发，因为换发会让用户已安装的根证书立刻失效。

```mermaid
flowchart TD
  accTitle: CA 私钥如何从密钥库到达代理子进程
  A([启动代理]):::entry --> B[读取系统密钥库]:::core
  B --> C{磁盘有明文私钥}:::warn
  C -->|一致| D[删除明文并取密钥库副本]:::danger
  C -->|不一致| E[沿用磁盘私钥]:::warn
  C -->|没有| F[取密钥库私钥]:::core
  D --> G[注入密钥环境变量]:::core
  F --> G
  G --> H[子进程读取环境变量]:::ok
```

`vendor/ds-core/core/src/utils/util.ca-store.js` 的 `prepareCa` 与 `mitmproxy/src/lib/proxy/mitmproxy/createFakeServerCenter.js` 的读取逻辑（节选，注释为讲解补充）：

```js
// util.ca-store.js
const storedKey = await store.getSecret(ACCOUNT_CA_KEY)
if (storedKey) {
  const fileKey = fs.existsSync(keyPath) ? fs.readFileSync(keyPath, 'utf8') : null
  if (fileKey == null) {
    keyPem = storedKey // 明文已删，直接用密钥库
  } else if (fileKey.trim() === String(storedKey).trim()) {
    fs.unlinkSync(keyPath) // 同一张 CA 的明文备份，删掉
    keyPem = storedKey
  } else {
    log.warn('磁盘上的 CA 私钥与系统密钥库中的不一致，本次沿用磁盘文件') // 不静默换 CA
  }
}

// createFakeServerCenter.js
const envKeyPem = process.env.DS_CA_KEY_PEM
if (envKeyPem) caKey = forge.pki.privateKeyFromPem(envKeyPem)
else caKey = forge.pki.privateKeyFromPem(fs.readFileSync(caKeyPath))
```

- `initCA` 在 `DS_CA_KEY_PEM` 存在时不要求磁盘私钥文件，避免子进程误判“证书不存在”而换发 CA。
- 证书与私钥都在时不做任何事；证书缺失先从密钥库恢复，密钥库里也没有证书时生成新 CA 并覆盖密钥库记录。
- 证书文件在而私钥在磁盘与密钥库都找不到时，`ensureCaFiles` 直接报错，不静默换发新 CA。
- 测试：`core/test/caStoreTest.js` 覆盖“私钥不写回磁盘”“删除一致的明文备份”“不一致时沿用磁盘”“私钥丢失时报错”“并发调用共用一次生成”。

**设计与实践**

- 核心设计：证书按需签发、伪服务器按域名复用、CA 身份与私钥分离；缓存有界且淘汰可清理。
- 不变量：私钥不进入 `running.json` 与日志；伪服务器只绑回环；证书 SAN 覆盖完整主机名；证书在而私钥缺失时不换发。
- 可迁移：适用于本地 MITM 工具、开发证书代理；代价是每个域名一次 TLS 握手与证书生成；更简单的替代是仅隧道不解密。最小契约是“CA 身份稳定 + 私钥不落盘 + 缓存可淘汰 + 只监听回环”。
- 边界测试：删除证书文件后重启，断言从密钥库恢复同一张 CA；删除私钥且无备份，断言 `ensureCaFiles` 报错而非生成新 CA；让 SNI 与 CONNECT 主机不同，断言按 SNI 签发的证书可通过校验（参考 `fakeServerSniTest.js`）。

#### B3 拦截器选择与请求/响应管线：显式返回契约

**用途**：把域名/路径规则组装成有序拦截器链，在请求发出前修改 `rOptions` 或直接响应，在响应返回后执行响应拦截器。

```mermaid
flowchart TD
  accTitle: 普通 HTTP 请求的处理管线
  A([请求入口]):::entry --> B[解析rOptions]:::core
  B --> C[按域名与路径选拦截器]:::core
  C --> D[请求拦截器链]:::core
  D --> E{是否已响应}:::warn
  E -->|是| Z([结束]):::ok
  E -->|否| F[注入DNS与上游请求]:::core
  F --> G[响应拦截器与流式回写]:::core
  G --> Z
```

`getOptionsFromRequest` 先把入站请求解析成 `rOptions`（协议、主机、端口、路径、头、agent、兼容配置），并创建 `context`；`createIntercepts(context)` 按 hostname/path 选出拦截器。请求阶段先执行拦截器，再执行 middleware；任一拦截器直接写出响应后，`res.writableEnded` 为真，管线不再发上游。放行后进入上游请求：按域名选择 DNS provider、注入 `lookup`、写 `DS-DNS`/`DS-Proxy-Request` 等响应头，收到响应后执行 middleware 的响应拦截器与脚本响应拦截器，最后复制响应头并用 `pipeline(proxyRes, res)` 流式回写。

请求拦截器的返回值契约是这套扩展机制的核心（节选，注释为讲解补充）：

```js
// mitmproxy/src/lib/proxy/mitmproxy/createRequestHandler.js
const next = () => resolve()
if (setting.script.enabled) reqIncpts.unshift(InsertScriptMiddleware)
for (const middleware of middlewares) reqIncpts.push(middleware)
for (const reqIncpt of reqIncpts) {
  if (!reqIncpt.requestIntercept) continue
  const goNext = reqIncpt.requestIntercept(context, req, res, ssl, next)
  if (goNext) {
    if (goNext !== 'no-next') next() // 普通真值：调用 next 并终止链
    return // 'no-next'：拦截器稍后自行异步调用 next
  }
}
next() // 全部返回假值：继续进入上游请求
```

```mermaid
flowchart TD
  accTitle: 拦截器如何从配置组装成有序链
  A([域名匹配]):::entry --> B[取域名下全部规则]:::core
  B --> C{路径缓存命中}:::warn
  C -->|是| F[返回缓存链]:::ok
  C -->|否| D[逐条路径正则匹配]:::core
  D --> E[实现匹配与同名覆盖]:::core
  E --> G[按优先级排序]:::core
  G --> H[(写回路径LRU)]:::store
  H --> F
```

选择阶段先做 hostname 匹配，再对每个路径正则做 `isMatched`，并检查 `exclusions`；每个配置项交给各实现的 `is()` 判断是否命中，同名实现按 `order` 高者覆盖，最后按 `priority` 升序排序。路径缓存键是完整 `rOptions.path`（含 query），因为正则捕获组依赖 query；缓存是上限 512 的 LRU，避免 API 分页/唯一 token 导致内存无界增长。ECH 域名会跳过 `sni` 拦截器，因为 ECH 握手必须使用真实 SNI。`proxy` 的优先级是 121，命中后返回 `true` 终止链，所以它必须在内部应用 `sni`、`verifyHost`、`unVerifySsl` 的效果；`interceptorComposeTest.js` 正是用“同一规则同时配 `sni` 与 `unVerifySsl`”来验证这个组合。

`mitmproxy/src/options.js` 中的 `createIntercepts`（节选，注释为讲解补充）：

```js
const cached = interceptOpts._pathCache.get(rOptions.path) // 键含 query，保证捕获组正确
if (cached) return cached
// ...
for (const regexp in interceptOpts) {
  if (regexp === 'matched') continue
  const matched = matchUtil.isMatched(rOptions.path, regexp)
  if (matched == null) continue // 路径不匹配
  // ... exclusions 判断 ...
  for (const impl of interceptorImpls) {
    if (isEchDomain && ECH_IGNORED_INTERCEPTORS.has(impl.name)) continue // ECH 必须保留真实 SNI
    if (impl.is && impl.is(interceptOpt)) { /* 同名按 order 高者覆盖 */ }
  }
}
matchIntercepts.sort((a, b) => a.priority - b.priority) // 小的先执行
interceptOpts._pathCache.set(rOptions.path, matchIntercepts)
```

- 请求拦截器优先级：`retry` 100、`OPTIONS` 101、`success` 102、`abort` 103、`cacheRequest` 104、`redirect` 105、`requestReplace` 111、`proxy` 121、`sni` 123、`unVerifySsl` 124、`baiduOcr` 131。
- 响应拦截器优先级：`AfterOPTIONSHeaders` 201、`cacheResponse` 202、`responseReplace` 203、`script` 211。
- 请求拦截器抛异常会 reject `requestInterceptorPromise`，最终进入错误页；响应拦截器抛异常会 reject `responseInterceptorPromise`，同样进入错误页。

**设计与实践**

- 核心设计：配置驱动 + 显式返回值 + 固定优先级；请求与响应分阶段，middleware 作为横切扩展。
- 不变量：返回假值必须继续、返回真值必须终止、`'no-next'` 必须由拦截器自行调用 `next`；`proxy` 终止后必须自己补齐低优先级效果；响应拦截器返回 `false` 才终止循环。
- 可迁移：适用于需要插件化改写的代理/网关；代价是返回值语义容易写错；更简单的替代是固定 `switch`。最小契约是“每个拦截器声明 `is` 与阶段 + 统一返回语义 + 组合测试”。
- 边界测试：同一规则同时配 `proxy`、`sni`、`unVerifySsl`，断言三者都生效且 `DS-Interceptor` 同时包含标签；让一个拦截器返回 `true`，断言后续拦截器不执行；让请求拦截器抛异常，断言返回错误页而不是挂起。

#### B4 重试、流式响应与错误页：只重放可证明安全的东西

**用途**：在不破坏请求语义的前提下，对连接失败、超时和配置的状态码做有限重试，并保证响应流与错误页正确收尾。

```mermaid
flowchart TD
  accTitle: 哪些请求允许进入自动重试
  A([请求进入]):::entry --> B{方法在允许列表}:::core
  B -->|否| X[不重试]:::danger
  B -->|是| C{存在传输编码}:::warn
  C -->|是| X
  C -->|否| D{Expect请求头}:::warn
  D -->|是| X
  D -->|否| E{带体且长度超限}:::warn
  E -->|是| X
  E -->|否| F[可缓存请求体]:::ok
```

重试的前提不是“失败了就再试”，而是“请求体完整缓存，重放不会变成空体或半截体”。`canRetryWithBody` 拒绝不在允许方法列表的请求、带 `Transfer-Encoding` 的 chunked 请求、带 `Expect: 100-continue` 的请求，以及带请求体但 `Content-Length` 未知或超过 1MB 的请求；即使通过检查，缓冲上限也只有 2MB（`BUFFER_BODY_MAX`），实际可重试的请求体上限是 1MB。没有 `retry` 配置时，GET 或已缓存请求体的请求最多自动重试 1 次；配置了 `retry` 才按 `times` 与 `statuses` 执行。每次重试写 `DS-Retry` 响应头，便于从浏览器或日志确认发生过重放。

`mitmproxy/src/lib/proxy/mitmproxy/createRequestHandler.js` 中的准入与重试循环（节选，注释为讲解补充）：

```js
function canRetryWithBody (retryConfig, req) {
  const method = (req.method || 'GET').toUpperCase()
  if (!retryConfig.methods.includes(method)) return false
  if (req.headers['transfer-encoding']) return false // chunked 无法重放
  if (req.headers.expect && req.headers.expect.toLowerCase().includes('100-continue')) return false
  if (BODY_METHODS.has(method)) {
    const contentLength = Number.parseInt(req.headers['content-length'], 10)
    if (!Number.isFinite(contentLength) || contentLength > MAX_RETRY_BODY_SIZE) return false // 1MB 上限
  }
  return true
}

// 重试循环（节选）
catch (e) {
  const bodySafe = context.retryBody != null
  const retryLimit = context.retryConfig
    ? context.retryConfig.times
    : (bodySafe || (rOptions.method || 'GET').toUpperCase() === 'GET' ? 1 : 0)
  if (e.retryable && retryCount < retryLimit) {
    retryCount++
    res.setHeader('DS-Retry', String(retryCount))
    continue
  }
  throw e
}
```

```mermaid
flowchart TD
  accTitle: 上游响应如何经过拦截器并流式回写
  A([收到上游响应]):::entry --> B[执行响应拦截中间件]:::core
  B --> C{脚本启用}:::warn
  C -->|否| E[复制响应头与状态码]:::core
  C -->|是| D[收集注入片段]:::core
  D --> E
  E --> F[写响应头并管道转发]:::core
  F --> G([客户端收到响应流]):::ok
```

响应阶段仍可能按配置的状态码重试：收到响应头后 `responseStarted` 置真并关掉空闲超时；若状态码命中 `retryConfig.statuses` 且还有次数，会先 `proxyRes.resume()` 丢弃响应体再重放。一旦开始向客户端回写响应流，就不再重试；`pipeline(proxyRes, res)` 在任一端出错时销毁两端，避免流式响应悬挂。脚本响应拦截器可以收集 `head`/`body` 注入内容，返回 `false` 终止后续拦截器；响应头复制时跳过 HTTP/2 禁止头，并把 `www-authenticate` 拆成数组。错误路径按客户端类型做内容协商，HTML 分支的动态值经过 `escapeHtml`，JSON 分支用 `JSON.stringify`，CORS 只反射 `Origin` 而不带凭据。

`mitmproxy/src/lib/proxy/mitmproxy/createRequestHandler.js` 中的响应拦截与回写（节选，注释为讲解补充）：

```js
const responseInterceptorPromise = new Promise((resolve, reject) => {
  const next = () => resolve()
  for (const middleware of middlewares) {
    if (middleware.responseInterceptor) middleware.responseInterceptor(req, res, proxyReq, proxyRes, ssl, next)
  }
  if (!setting.script.enabled) { next(); return }
  let head = ''
  let body = ''
  for (const resIncpt of resIncpts) {
    const append = resIncpt.responseIntercept(context, req, res, proxyReq, proxyRes, ssl, next)
    if (res.writableEnded) { next(); return }
    if (append) { head += append.head || ''; body += append.body || '' }
    else if (append === false) break // 显式 false 终止后续响应拦截器
  }
  InsertScriptMiddleware.responseInterceptor(req, res, proxyReq, proxyRes, ssl, next, { head, body })
})
await responseInterceptorPromise
if (!res.headersSent) {
  // 复制上游头，跳过 HTTP/2 禁止头；writeHead 后用 pipeline 转发
  pipeline(proxyRes, res, (err) => { if (err) log.warn('响应流结束异常:', err.message) })
}
```

| 客户端类型 | 判定依据 | 返回格式 | 目的 |
| --- | --- | --- | --- |
| 浏览器导航 | `Accept` 含 `text/html`，或 `Sec-Fetch-Dest` 为 `document`/`iframe` | HTML 错误页 | 用户可读；动态值转义防反射型 XSS |
| JSON 客户端 | `Accept` 含 `application/json`，或 `X-Requested-With` 为 `XMLHttpRequest` | JSON | 避免把 HTML 当 JSON 解析 |
| 图片/脚本等子资源 | `Sec-Fetch-Dest` 为 `image`/`script`/`style`/`font`/`audio`/`video` | `text/plain` | 避免 Chromium ORB 拦截 |

`emptyGuard` 每 5 秒检查，60 秒无活动且未响应即返回 504；连接超时 7 秒，普通请求空闲超时取 `max(agentTimeout * 2, 10000)`，ECH 请求 30 秒。上述超时与重试边界在测试目录中没有找到专门用例，建议用故障注入补充验证。

**设计与实践**

- 核心设计：先证明可重放，再允许重试；连接失败重试只到响应头到达为止，状态码重试需丢弃响应体，流式回写后不再重试；错误页按客户端能力协商格式。
- 不变量：请求体必须完整缓存才能重放；chunked/Expect 请求不重试；流式响应中途失败必须销毁客户端响应；错误页不得执行未转义内容。
- 可迁移：适用于代理、网关、RPC 客户端；代价是内存上限与额外延迟；更简单的替代是只对 GET 重试。最小契约是“请求体有界缓存 + 重试次数上限 + 响应已开始不重试 + 可观测重试头”。
- 边界测试：发送 chunked POST，断言不进入重试；发送 1MB 内带 `Content-Length` 的 POST 并配置 `retry.methods` 包含 POST，断言连接失败后会重放；模拟上游在响应头后中断，断言客户端收到流结束而不是永久挂起。

#### B5 DNS 优选、失败计数与候选切换

**用途**：按域名选择 DNS provider，缓存解析结果与候选 IP，在失败或变慢时记录计数并切换候选。

```mermaid
flowchart TD
  accTitle: 域名到 DNS 提供方的选择顺序
  A([域名]):::entry --> B{预设IP可用}:::core
  B -->|是| P[预设IP缓存]:::store
  B -->|否| C{ECH或NAT64}:::warn
  C -->|是| E[专用通道解析]:::external
  C -->|否| D{命中DNS映射}:::core
  D -->|是| G[指定提供方]:::external
  D -->|否| H[系统DNS兜底]:::external
```

选择顺序在源码里比图更细：NAT64 域名最先走 NAT64 通道；然后才是预设 IP（ECH 域名默认忽略预设 IP，除非在 `preSetIpDomains` 例外名单）；ECH 域名优先使用 `server.dns.ech.dns` 指定的 DNS；再按 `dns.mapping` 匹配 provider；都没有则交给系统 DNS，并在失败时先用其它已配置 provider 兜底。实际解析时，`dnsLookup.createLookupFunc` 还会先尝试测速器给出的存活 IP、再尝试待探测 IP，最后才走 DNS 查询；`DS-DNS` 响应头记录最终使用的 provider、IP 与地址族，是排查“到底走了哪条路”的第一手证据。

`mitmproxy/src/lib/dns/index.js` 中的 `getDNSAndFamily`（节选，注释为讲解补充）：

```js
getDNSAndFamily (dnsConfig, hostname) {
  if (this.isNat64Domain(dnsConfig, hostname)) return { dns: dnsConfig.dnsMap.Nat64 }
  const isEchDomain = this.isEchDomain(dnsConfig, hostname)
  const echForcePreSetIp = isEchDomain && !this.isEchIgnorePreSetIp(dnsConfig, hostname)
  if (!isEchDomain || echForcePreSetIp) {
    const list = matchUtil.matchHostname(dnsConfig.preSetIpList, hostname, 'matched preSetIpList')
    if (list) return { dns: dnsConfig.dnsMap.PreSet } // 预设 IP 优先
  }
  if (isEchDomain) {
    const echDns = this.getEchDNS(dnsConfig)
    if (echDns != null) return { dns: echDns } // ECH 专用 DNS
  }
  const dnsData = matchUtil.matchHostname(dnsConfig.mapping, hostname, 'get dns data')
  if (!dnsData) return null // 交给系统 DNS 与兜底
  return { dns: dnsConfig.dnsMap[dnsData.dnsName], family: dnsData.family }
}
```

```mermaid
stateDiagram-v2
  accTitle: DNS 缓存条目的新鲜度状态
  [*] --> 新鲜
  新鲜 --> 陈旧: TTL到期
  陈旧 --> 后台刷新: 命中陈旧缓存
  后台刷新 --> 新鲜: 刷新成功
  后台刷新 --> 陈旧: 刷新失败
  陈旧 --> 同步查询: 超过陈旧窗口
  同步查询 --> 新鲜: 查询成功
  同步查询 --> 陈旧: 查询失败退回旧值
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 新鲜 | 缓存年龄小于 TTL | 直接返回缓存 IP，不发起查询 | 使用 |
| 陈旧 | TTL 已过但在 24 小时窗口内 | 先返回旧 IP，同时后台单飞刷新 | 继续使用 |
| 后台刷新 | 陈旧缓存命中 | 同一域名只允许一个刷新任务；结果按 `cacheGen` 校验后写回 | 等待刷新完成 |
| 同步查询 | 超过陈旧窗口 | 阻塞查询；失败或空结果时退回旧缓存 | 重试或查看日志 |

缓存 TTL 取 A/AAAA 应答中的最小 TTL，TTL 为 0 视为永不过期；陈旧窗口为 24 小时。刷新是单飞的，`cacheGen` 在清缓存时递增，旧查询结果不会回写新代缓存。

超过窗口后同步查询失败会退回旧值，而不是让请求直接失败；这牺牲新鲜度换可用性。`dnsSwrTest.js` 覆盖了新鲜、陈旧、超窗、失败退回与 TTL 0 等分支。

`mitmproxy/src/lib/dns/base.js` 中的 `lookup`（节选，注释为讲解补充）：

```js
const state = ipCache.getCacheState()
if (state === 'fresh') return this._selectCached(hostname, ipCache, options)
if (state === 'stale') {
  this._startRefresh(hostname, options) // 后台单飞刷新
  return this._selectCached(hostname, ipCache, options)
}
const gen = this.cacheGen
const result = await this._queryIpList(hostname, options)
if (result.failed || result.ipList.length === 0) {
  return this._selectCached(hostname, ipCache, options) // 过期后查询失败，退回旧缓存
}
return this._applyLookupResult(hostname, ipCache, result, options, gen, Date.now() - t)
```

```mermaid
sequenceDiagram
  accTitle: 请求失败后如何计数并切换候选
  participant R as 请求处理器
  participant D as DNS缓存
  participant C as 候选选择器
  participant U as 上游目标
  R->>U: 发起请求
  alt 连接超时或错误
    U-->>R: 失败
    R->>D: count记一次失败
    R->>C: doCount记一次失败
    C->>C: 连续失败达到阈值则切换
  else 响应慢于阈值
    U-->>R: 响应头迟到
    R->>D: count记一次慢失败
  else 成功
    U-->>R: 响应头到达
    R->>C: doCount记一次成功并清零连续失败
  end
```

失败反馈分两路：DNS 缓存按 IP 记失败，备用目标选择器按目标记失败。`countSlow` 在连接超时、请求错误、慢响应（超过 8 秒）和 HTTP 状态码 ≥400 时触发；其中 DNS 计数只在确实通过某个 IP 发起请求且 IP 不等于主机名时记录，HTTP 状态码 ≥400 只记 `RequestCounter`，不记 DNS IP。连接建立计时器只在 socket 已分配且仍在 connecting 时生效，避免把 agent 连接池排队误杀成超时；ECH 请求使用 30 秒建连超时，普通请求 7 秒。

`mitmproxy/src/lib/choice/index.js` 中的 `DynamicChoice.doCount`（节选，注释为讲解补充）：

```js
doCount (ip, isError) {
  let count = this.countMap[ip]
  if (count == null) count = this.countMap[ip] = { value: ip, total: 5, error: 0, keepErrorCount: 0, successRate: 1 }
  if (isError) { count.error++; count.keepErrorCount++ } else { count.keepErrorCount = 0 }
  count.total++
  count.successRate = 1.0 - (count.error / count.total)
  if (isError && this.value === ip) {
    if (count.keepErrorCount >= 1) {
      this.changeNext(count) // 源码当前阈值：一次失败即切换
    } else if (count.successRate < 0.4) {
      this.changeNext(count) // 上一分支已覆盖 isError，此分支实际不会走到
    }
  }
}
```

`mitmproxy/src/lib/interceptor/impl/req/proxy.js` 中的备用目标选择（节选，注释为讲解补充）：

```js
let proxyConf = interceptOpt.proxy
if (RequestCounter && interceptOpt.backup && interceptOpt.backup.length > 0) {
  const backupList = [proxyConf, ...interceptOpt.backup]
  const count = RequestCounter.getOrCreate(`${rOptions.hostname}/${interceptOpt.key}`, backupList)
  if (count.value == null) count.doRank() // 候选耗尽后，下次请求按成功率重排
  if (count.value != null) {
    count.doCount(count.value) // 使用即记一次总数
    proxyConf = count.value
    context.requestCount = { key, value: count.value, count }
  }
}
```

- `changeNext` 会清零当前候选的连续失败与总数，取 `backupList` 下一个；列表为空时 `value=null`，`proxy` 拦截器回退使用原始 `proxyConf`，不会让请求无处可去。
- DNS 缓存把原域名追加为最后一个候选，因此所有 IP 都失败时会退回系统 DNS；ECH 域名在缓存退化为域名兜底时会先 `resetChoice` 重试真实 IP，避免直接落到可能被投毒的系统 DNS。
- 源码当前是“一次失败即切换”，比 `AGENTS.md` 描述的“连续 3 次或成功率 <40%”激进得多；好处是坏 IP 不用等 3 次超时，代价是偶发失败也可能切走健康候选。测试目录中未找到 `DynamicChoice` 的专门用例，建议补一条“旧候选失败一次后下一次请求选新候选”的边界测试。

**设计与实践**

- 核心设计：把“选哪个 IP/目标”做成进程内、按域名或规则键隔离的候选表；失败反馈只影响后续选择，不阻塞当前请求。
- 不变量：候选切换不改变请求语义；候选耗尽必须有兜底；失败计数必须能在成功时清零；缓存刷新必须单飞且能识别过期结果。
- 可迁移：适用于多 CDN、多镜像、多 DNS 的客户端；代价是进程内状态不跨重启、阈值需要按网络调参；更简单的替代是固定顺序重试。最小契约是“候选列表 + 失败计数 + 阈值切换 + 兜底 + 可观测当前候选”。
- 边界测试：让第一个候选连续失败一次，断言下一次请求选择第二候选；让全部候选失败，断言回退到首个目标或系统 DNS；把 DNS 缓存置为陈旧并命中，断言立即返回旧 IP 且后台只发起一次刷新（参考 `dnsSwrTest.js`）。

#### B6 Upgrade 隧道：WebSocket 升级不经过完整请求管线

**用途**：把 `Upgrade` 请求转发到上游，在上游返回 101 后建立双向 socket 隧道；上游返回普通响应或失败时按 HTTP 语义收尾。

```mermaid
sequenceDiagram
  accTitle: WebSocket 升级请求如何转发
  participant C as 客户端
  participant U as 升级处理器
  participant T as 上游目标
  C->>U: Upgrade 请求
  U->>U: 应用拦截器与DNS优选
  U->>T: https或http请求
  alt 上游返回101
    T-->>U: 101与响应头
    U-->>C: 写入101并双向管道
  else 上游返回普通响应
    T-->>U: 状态码与响应头
    U-->>C: 透传状态行与响应头
  else 上游连接失败
    T-->>U: 连接失败
    U-->>C: 返回502
  end
```

`upgradeHandler` 复用 `getOptionsFromRequest` 构造上游请求，但升级请求没有真正的 `res`，所以它给拦截器一个只实现 `setHeader` 的 `noopRes`，让 `sni`、`proxy`、`verifyHost` 等只修改 `rOptions` 的拦截器仍能执行。它补齐了默认 SNI（`clientOptions.servername = hostname`）、证书校验策略与 DNS lookup，因此 `wss://` 不会因为缺少 SNI 或 DNS 优选而失败。上游返回 101 时，处理器写入 101 状态行与响应头，再 `proxySocket.pipe(cltSocket).pipe(proxySocket)`；上游返回普通响应时透传状态行与响应头；连接失败时返回 502。升级路径不执行响应拦截器与脚本注入，也不解析 WebSocket 帧，只做 socket 级转发。

`mitmproxy/src/lib/proxy/mitmproxy/createUpgradeHandler.js` 中的关键分支（节选，注释为讲解补充）：

```js
const clientOptions = util.getOptionsFromRequest(req, ssl, externalProxy, serverSetting)
if (ssl && clientOptions.hostname && !clientOptions.servername) {
  clientOptions.servername = clientOptions.hostname // 补齐 SNI，避免 wss 握手失败
}
// 应用 sni/verifyHost/proxy 等拦截器（noopRes 吸收 setHeader）
// 应用 applyTlsVerifyPolicy 与 DNS lookup ...
proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
  const responseLines = ['HTTP/1.1 ' + (proxyRes.statusCode || 101) + ' ' + (proxyRes.statusMessage || 'Switching Protocols')]
  // ... 追加响应头 ...
  cltSocket.write(responseLines.join('\r\n') + '\r\n\r\n')
  proxySocket.pipe(cltSocket).pipe(proxySocket) // 101 后双向隧道
})
proxyReq.on('error', (e) => {
  log.error('upgradeHandler error:', e)
  if (!cltSocket.destroyed) cltSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
})
```

- 升级路径会应用 `sni`、`proxy`、`verifyHost` 与 DNS 优选，但不执行响应拦截器、脚本注入和请求体缓存重试。
- 上游非 101 的普通响应会被透传状态行与响应头，再 pipe 响应体；这覆盖了鉴权失败（401/403）等场景。
- 测试：`mitmproxy/test/upgradeHandlerTest.js` 覆盖默认 SNI、拦截器改写 `servername` 与 `verifyHost`、DNS family 传播、上游连接失败返回 502、非 101 响应透传、`sni:""` 与 `unVerifySsl` 在升级路径生效。

**设计与实践**

- 核心设计：升级是独立处理器，复用选项构造、拦截器与 DNS，但不复用响应管线；只做 socket 级转发。
- 不变量：升级请求必须补齐 SNI 与证书校验策略；101 后必须双向 pipe；上游失败必须给客户端明确状态（502）；非 101 响应必须透传。
- 可迁移：适用于代理中的 WebSocket/HTTP2 升级；代价是规则能力弱于普通请求；更简单的替代是仅支持 CONNECT 隧道。最小契约是“升级请求复用请求改写 + 101 后双向管道 + 非 101 透传”。
- 边界测试：让上游返回 403 而非 101，断言客户端收到 403 与响应头；让上游连接拒绝，断言返回 502；让规则把 `servername` 改成镜像域名，断言上游收到的 SNI 与证书校验域名一致。

**子系统 B 小结**

| 维度 | 六个组件如何分工 | 共同保证 | 可迁移实践与验证 |
| --- | --- | --- | --- |
| 连接入口 | 单端口监听分派三类流量；CONNECT 判定是否解密；Upgrade 独立处理器 | 不解密的流量不经过伪服务器；升级流量仍能享受 SNI/DNS 能力 | 用同一端口的 HTTP、CONNECT、Upgrade 三类请求验证分派 |
| 解密与身份 | 伪服务器中心按域名复用；证书容器签发证书；CA 私钥走密钥库 | 证书匹配域名、只监听回环、缓存有界、CA 身份稳定 | 用 SNI 与 CONNECT 主机不同的场景验证证书；用删除私钥验证不换发 CA |
| 请求与响应 | 拦截器链改请求；请求管线注入 DNS；响应拦截器与 pipeline 回写 | 规则可组合、响应流不被整包缓冲、错误可诊断 | 用 `proxy`+`sni`+`unVerifySsl` 组合、流中断、chunked POST 验证 |
| 选择与恢复 | DNS 缓存与候选表记录失败；重试循环有限重放 | 坏 IP/坏目标能切换，重试不产生空体或半截体，陈旧缓存仍可用 | 用一次失败切换、全部失败兜底、陈旧缓存单飞刷新验证 |

## 核心运行链路

下面沿用同一个 `api.github.com` 用例，把启动、CONNECT、普通请求、失败恢复串起来。时序图只保留跨组件的关键消息；同步返回、异步事件与状态提交点都在图中标出，未核实的平台细节不画。

### 链路一：启动、fork 与事件回传

```mermaid
sequenceDiagram
  accTitle: 应用启动到代理监听的时序
  box Electron 主进程
    participant B as 桥接层
    participant C as Core
    participant S as 子进程控制器
  end
  participant P as 代理子进程
  participant O as 系统代理
  participant R as 渲染进程
  Note over B: Electron就绪后安装桥接
  B->>C: config.reload
  B->>C: startup
  par 并行启动
    C->>S: server.start
    S->>P: fork运行快照
    alt 监听成功
      P-->>S: status消息
      S-->>C: event.fire status
    else 端口占用或异常
      P-->>S: error消息
      S-->>C: 置false并fire error
    end
    C->>O: 设置系统代理
  end
  C-->>R: 经桥接转发事件
```

启动链的同步点只有“写快照并 `fork` 返回”，监听成功、系统代理完成、插件启动都是并行或异步的。`backend.install` 注册完 IPC 与事件转发后，先 `config.reload()`，再调用 `doStart()`；`doStart()` 启动远程配置下载但不等待，随后调用 `localApi.startup()` 也不等待。Core 的 `startup` 把代理服务、系统代理、已启用插件各自包成可独立失败的 Promise，`Promise.all` 只表示“都结束了”，不表示“都成功了”。因此界面必须靠 `status`/`error` 事件判断最终状态，不能把 `startup()` 的 Promise 当成成功回执。

`packages/gui/src/bridge/api/backend.js` 中的 `doStart` 与事件注册（节选，注释为讲解补充）：

```js
async function doStart () {
  // 远程配置异步下载：有更新时自动 reload 并通知界面，不阻塞启动
  DevSidecar.api.config.startAutoDownloadRemoteConfig({
    onUpdated: () => emitConfigChanged(),
  })
  emitConfigChanged()
  localApi.startup() // 不 await：首页开关无需等待配置下载与子进程监听
}

DevSidecar.api.event.register('status', (event) => currentWin?.webContents.send('status', { ...event }))
DevSidecar.api.event.register('error', (event) => currentWin?.webContents.send('error.core', event))
DevSidecar.api.event.register('speed', (event) => currentWin?.webContents.send('speed', event))
```

- 失败责任在控制面：子进程 `error` 消息由 `server/index.js` 转成 Core `error` 事件并把 `server.enabled` 置 false；`exit` 只记录日志，不自动重启。
- 端口占用（`EADDRINUSE`）时界面按错误码提示用户杀占用进程或改端口；子进程异常退出时系统代理可能仍开着。
- README 要求用户重新打开应用正常退出或手动恢复系统代理；恢复路径不是自动的，属于明确的运维边界。

### 链路二：HTTPS CONNECT 的拦截与直连

```mermaid
sequenceDiagram
  accTitle: HTTPS CONNECT 命中拦截与直连分支
  participant C as 客户端
  participant P as 代理引擎
  participant F as 伪服务器中心
  participant H as 请求处理器
  participant U as 上游站点
  C->>P: CONNECT 请求 443
  P->>P: 白名单 拦截 ECH 判定
  alt 命中拦截
    P->>F: getServerPromise
    F-->>P: 本地TLS服务
    P->>C: 200 隧道已建立
    C->>F: TLS握手与HTTP请求
    F->>H: 解密后的请求
    H->>U: 按规则改写并请求
    U-->>H: 响应流
    H-->>C: 流式回写
  else 未命中
    P->>U: 直连目标并双向管道
    U-->>P: TLS字节流
    P-->>C: 透传字节流
  end
```

CONNECT 阶段只决定“解不解密”，不解析 HTTP 路径。命中拦截时，代理先取得或创建本地伪服务器，再把客户端 socket 连到 `127.0.0.1:<fakePort>`；客户端随后与伪服务器完成 TLS 握手，解密后的请求进入同一个 `requestHandler`，因此后续的路径规则、DNS 优选、重试与响应拦截都照常生效。未命中时，代理直接连目标 `hostname:port` 并双向 `pipe`，这条路径不写 `DS-DNS` 等请求级响应头，也不做 HTTP 规则改写；它只享受 DNS 解析（如果配置了 `dnsConfig`）与 TCP 隧道能力。

`mitmproxy/src/lib/proxy/mitmproxy/createConnectHandler.js` 中的分派（节选，注释为讲解补充）：

```js
if (isSslConnect(sslConnectInterceptors, req, cltSocket, head)) {
  trafficMonitor.attachConnect(req, cltSocket)
  fakeServerCenter.getServerPromise(hostname, port, ssl, compatibleConfig).then((serverObj) => {
    // 把客户端 CONNECT 隧道接到本地伪服务器
    const proxySocket = connect(req, cltSocket, head, localIP, serverObj.port, null, false, hostname)
    // ... 绑定流量归属 ...
  }, (e) => {
    trafficMonitor.markConnectError(hostname) // 伪服务器创建失败
  })
} else {
  trafficMonitor.attachConnect(req, cltSocket)
  connect(req, cltSocket, head, hostname, port, dnsConfig, true) // 直连目标
}
```

- 伪服务器创建失败只记录 `markConnectError`，客户端会因没有拿到 200 而失败。
- 直连分支超时向客户端写 408，连接错误写 400；若走了自定义 DNS 且 IP 不等于主机名，会把该 IP 记一次失败。
- `isSslConnect` 顺序是白名单 → 拦截规则 → ECH 域名 → 下一个 middleware；`false` 直连，其它真值拦截，全部 `null` 则直连。

### 链路三：普通 HTTP 请求的成功路径

```mermaid
sequenceDiagram
  accTitle: 普通 HTTP 请求的成功链路
  participant C as 客户端
  participant H as 请求处理器
  participant I as 拦截器链
  participant D as DNS选择
  participant U as 上游站点
  C->>H: GET请求
  H->>I: 按优先级执行
  I->>I: proxy改写目标并处理sni
  H->>D: 注入lookup
  D-->>H: 选定IP
  H->>U: http或https请求
  U-->>H: 响应头与响应流
  H->>H: 响应拦截器与pipeline
  H-->>C: 流式响应与DS头
```

普通请求进入 `requestHandler` 后先解析 `rOptions`，再按域名/路径选拦截器；`proxy` 把目标 URL 改写到 `rOptions`，并负责 `sni`/`verifyHost`/`unVerifySsl` 的组合。随后处理器按域名选择 DNS provider，把 `lookup` 注入 `rOptions`，写 `DS-DNS` 与 `DS-Proxy-Request` 等响应头，再用 `http.request` 或 `https.request` 发上游。上游响应头到达后先执行响应拦截器，再复制响应头、`writeHead` 并用 `pipeline` 转发响应体；因此默认路径是流式转发，不会把大文件或 SSE 整包缓冲进内存。

`mitmproxy/src/lib/proxy/mitmproxy/createRequestHandler.js` 中的上游请求与响应回调（节选，注释为讲解补充）：

```js
proxyReq = (rOptions.protocol === 'https:' ? https : http).request(rOptions, (proxyRes) => {
  const cost = Date.now() - start
  if (cost > MAX_SLOW_TIME) countSlow(isDnsIntercept, `代理请求成功但太慢, cost: ${cost} ms`)
  responseStarted = true // 响应头已到：后续只受数据停滞保护
  proxyReq.setTimeout(0)
  resolve(proxyRes)
})
// ...
if (context.retryBody != null) {
  if (context.retryBody.length > 0) proxyReq.write(context.retryBody)
  proxyReq.end()
} else {
  req.pipe(proxyReq) // 默认流式转发请求体
}
```

### 链路四：超时、重试与失败恢复

```mermaid
sequenceDiagram
  accTitle: 超时与重试失败后的责任归属
  participant C as 客户端
  participant H as 请求处理器
  participant R as 重试循环
  participant D as 失败计数
  participant U as 上游站点
  C->>H: GET请求
  H->>U: 首次请求
  U-->>H: 连接超时
  H->>D: countSlow记录失败
  H->>R: 判断retryable与剩余次数
  alt 还可重试
    R->>U: 重放请求
    U-->>H: 返回响应
  else 次数耗尽
    H-->>C: 返回408或500错误页
  end
```

连接超时、连接错误、请求中止会进入重试循环，配置的 5xx 状态码会在丢弃响应体后重试；是否可重试由 `e.retryable`、请求体是否已缓存、`retryConfig.times` 与 `statuses` 决定。重试次数耗尽后，异常进入最外层 `catch`：`e.status || 500` 作为状态码（超时为 408），按 `Accept`/`Sec-Fetch-Dest` 选择 HTML、JSON 或 `text/plain`，动态内容转义后返回；若客户端已经断开或响应已结束，则只记录日志。开始向客户端回写响应流后不再重试，中途失败由 `proxyRes` 的 `error`/`aborted` 监听销毁客户端响应，避免浏览器停在“回答中”。

`mitmproxy/src/lib/proxy/mitmproxy/createRequestHandler.js` 中的失败处理（节选，注释为讲解补充）：

```js
proxyReq.on('error', (e) => {
  const cost = Date.now() - start
  log.error(`代理请求错误: ${url}, cost: ${cost} ms, error:`, e)
  countSlow(isDnsIntercept, `代理请求错误: ${e.message}`) // DNS IP 与备用目标都记失败
  e.retryable = true
  reject(e)
})
proxyReq.on('timeout', () => {
  if (responseStarted) { // 流式响应传输中：只记录，不拆连接
    log.warn(`代理请求传输中超时（已忽略）: ${url}`)
    return
  }
  countSlow(isDnsIntercept, `代理请求超时, cost: ${Date.now() - start} ms`)
  const error = new Error('代理请求超时')
  error.code = 'ETIMEOUT'
  error.status = 408
  error.retryable = true
  reject(error)
})
```

| 失败位置 | 责任方 | 动作 | 客户端可观察结果 |
| --- | --- | --- | --- |
| 上游连接超时或错误 | 请求处理器 | `countSlow` 记失败，标记 `retryable` | 若还有次数则重试，否则 408/500 错误页 |
| 上游返回配置的状态码 | 重试循环 | `proxyRes.resume()` 丢弃响应体后重放 | `DS-Retry` 递增，最终返回最后一次响应或错误页 |
| 响应头已到达后中断 | 流式回写 | `pipeline`/`destroy` 收尾 | 客户端连接结束，不会无限等待 |
| 代理子进程崩溃 | 控制面 | `error` 事件、`status=false` | 界面提示，用户手动重启；系统代理可能残留 |

```mermaid
stateDiagram-v2
  accTitle: 单次请求的生命周期
  [*] --> 处理中
  处理中 --> 已响应: 拦截器直接返回
  处理中 --> 等待上游: 拦截器放行
  等待上游 --> 重试中: 可重试失败
  重试中 --> 等待上游: 重放请求
  等待上游 --> 流式回写: 响应可回写
  流式回写 --> 已完成: 响应结束
  等待上游 --> 已失败: 不可重试或次数耗尽
  重试中 --> 已失败: 次数耗尽
  已完成 --> [*]
  已失败 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 处理中 | 请求进入 | 执行拦截器；可能直接写出响应 | 等待 |
| 已响应 | `success`/`redirect`/`abort` 等返回真值 | `res.writableEnded=true`，不再请求上游 | 无 |
| 等待上游 | 拦截器链放行 | 注入 DNS lookup，写 `DS-*` 响应头 | 等待或超时 |
| 重试中 | `retryable` 且未超限 | 必须已缓存请求体；`DS-Retry` 递增 | 重放 |
| 流式回写 | 响应可回写 | 开始回写客户端后不再重试；`pipeline` 双向收尾 | 等待结束 |
| 已完成 | 响应流正常结束 | 连接可复用 | 无 |
| 已失败 | 不可重试或次数耗尽 | 返回错误页并记录失败计数 | 客户端重试或切换网络 |

## 关键机制与设计取舍

下面四个机制是复刻时最不能省略的契约：端口与 TLS 的复用边界、拦截器的组合语义、重试的安全前提、候选切换与缓存新鲜度。每节先给图，再解释约束如何逼出当前实现，最后给可迁移的代码骨架与取舍。

### 机制：单端口 CONNECT 与伪服务器复用

读图目标：看清一个 CONNECT 命中后，伪服务器如何被缓存、复用与淘汰。

```mermaid
sequenceDiagram
  accTitle: 伪服务器复用的缓存键与淘汰
  participant P as CONNECT处理器
  participant F as 伪服务器中心
  participant L as LRU缓存
  participant S as 本地TLS服务
  P->>F: 请求域名端口ssl
  F->>L: 按通配域名取缓存
  alt 命中
    L-->>F: 返回已有Promise
  else 未命中
    F->>S: 签发证书并监听随机端口
    F->>L: 写入新条目
    L-->>F: 超出上限时关闭最旧服务
  end
  F-->>P: 返回服务对象
```

单端口让系统代理只配一个地址，但也把“协议识别”变成隐式契约：`request` 和 `upgrade` 用 `req.url` 是否以 `http:` 开头判断，`connect` 永远按 TLS 处理。命中拦截后，缓存键由“通配域名 + 端口 + ssl”组成，因此同一通配域下不同子域会共享一个伪服务器；证书缓存键则额外包含完整 hostname，避免多级子域的 SAN 缺失。伪服务器只绑 `127.0.0.1` 的随机端口，不随 `server.host` 暴露；LRU 淘汰时 `dispose` 关闭旧服务，防止监听端口和 TLS 上下文随长跑累积。代价是缓存上限（默认 100）内的复用换来了内存与握手成本，超过上限会关闭最旧服务，下一次请求需要重新签发证书与监听。

`mitmproxy/src/lib/proxy/tls/FakeServersCenter.js` 中的域名映射与缓存键（节选，注释为讲解补充）：

```js
function getDnsName (hostname) {
  if (!hostname.includes('.')) return hostname // 可能是 IPv6 地址
  if (IPv4_RE.test(hostname)) return hostname
  if (hostname.indexOf('.') === hostname.lastIndexOf('.')) return `*.${hostname}` // 一级域名
  return `*${hostname.substring(hostname.indexOf('.'))}` // 多级域名取后缀
}
function getMappingHostNames (hostname) {
  const dnsName = getDnsName(hostname)
  const names = [hostname, dnsName] // SAN 必须包含完整 hostname，通配符只覆盖一级子域
  if (dnsName.startsWith('*.')) names.push(dnsName.replace('*.', ''))
  return [...new Set(names.filter(Boolean))]
}

const dnsName = getDnsName(hostname)
const cacheKey = `${dnsName}:${port}:${ssl}` // 伪服务器复用键
const cachedServerObj = this.cache.get(cacheKey)
if (cachedServerObj) return cachedServerObj.promise
```

- `CertAndKeyContainer` 的键是 `` `${dnsName}|${hostname}` ``，而不是只有 `dnsName`；这解释了“证书包含完整主机名”与“伪服务器按通配域名复用”为何能同时成立。
- 复刻至少保留：一个 `http.Server`、CONNECT 判定函数、带 `dispose` 的 LRU、只绑回环的伪服务器、按完整主机名生成 SAN 的证书。
- 若不需要 HTTP 规则改写，直接做 CONNECT 隧道更简单，也更安全。

**取舍**：单端口降低了用户配置成本，但把协议判定责任交给客户端请求格式；伪服务器复用降低了握手延迟，但缓存与证书都有上限，淘汰会带来抖动；回环绑定保护了本地 CA 签发的证书不被局域网访问，但也意味着伪服务器不能跨主机共享。

### 机制：拦截器组合与返回契约

读图目标：看清请求拦截器的三种返回值分别把请求带向哪里。

```mermaid
flowchart TD
  accTitle: 请求拦截器的返回值契约
  A([调用拦截器]):::entry --> B{返回值}:::core
  B -->|假值| C[继续下一个]:::core
  B -->|真值| D{是否no-next}:::warn
  D -->|是| E[稍后自行收尾]:::ok
  D -->|否| F[立即next并停止链]:::ok
  G[全部结束仍未处理]:::core --> H[调用next进入上游]:::ok
  C --> G
```

这套契约把“是否继续”编码在返回值里，而不是靠拦截器自己决定是否调用 `next`。返回 `undefined`/其它假值表示只改 `rOptions`，继续下一个；返回普通真值表示已处理完，调用 `next` 并终止；返回 `'no-next'` 表示已处理但由拦截器稍后异步调用 `next`（例如需要异步 OCR 的 `baiduOcr`）。优先级小的先执行，`proxy`（121）返回 `true` 后会挡住后面的 `sni`、`unVerifySsl`、`baiduOcr`，因此 `proxy` 必须自己应用 `sni`、`verifyHost`、`unVerifySsl`；`sni.is()` 在发现 `proxy` 时返回 false，避免重复执行。响应阶段则是另一套契约：响应拦截器返回 `false` 才终止循环，返回 `{ head, body }` 会被收集给脚本中间件。

`mitmproxy/src/lib/interceptor/impl/req/proxy.js` 与 `sni.js` 中的组合处理（节选，注释为讲解补充）：

```js
// proxy.js
requestIntercept (context, interceptOpt, req, res, ssl, next, matched, hostnameMatched) {
  // ... 选择 proxyConf，改写 rOptions ...
  if (interceptOpt.sni != null) rOptions.servername = interceptOpt.sni // proxy 命中后自己处理 sni
  applyVerifyHost(rOptions, interceptOpt)
  if (interceptOpt.unVerifySsl === true || interceptOpt.ssl === false) {
    applyUnVerifySslAgent(rOptions)
  }
  res.setHeader('DS-Interceptor', labels)
  return true // 终止后续拦截器
}

// sni.js
is (interceptOpt) {
  if (interceptOpt.proxy) return false // proxy 会接管 sni，避免重复执行
  return (interceptOpt.sni !== undefined && interceptOpt.sni !== null) || interceptOpt.verifyHost != null
}
```

**取舍**

- 显式返回值让管线容易推理，`DS-Interceptor` 也能留下证据；代价是插件作者必须理解“真值 = 我处理完了”而不是“成功”。
- 返回 `true` 却只改了一半字段，后续拦截器不会补位；返回 `'no-next'` 却忘记调用 `next`，请求会挂起。
- `interceptorComposeTest.js` 覆盖了 `proxy`+`sni`+`unVerifySsl` 组合、`sni` 单独使用与 `verifyHost` 覆盖；复刻时建议把“组合”和“返回 true 阻止后续”做成固定测试。

### 机制：有界重试与请求体回放

读图目标：看清请求体在什么条件下被缓存，以及重试如何避免发出空体。

```mermaid
sequenceDiagram
  accTitle: 请求体缓存如何支撑安全重试
  participant C as 客户端
  participant H as 请求处理器
  participant B as 请求体缓存
  participant U as 上游
  C->>H: 发起带体请求
  H->>B: 按Content-Length有界缓存
  alt 可重试
    H->>U: 首次发送
    U-->>H: 连接失败或超时
    H->>U: 重放已缓存请求体
    U-->>H: 返回响应
  else 不可重试
    H->>U: 直接流式转发
    U-->>H: 失败
  end
  H-->>C: 响应或错误页
```

重试的安全前提是“能完整重放请求体”。源码只在两种情况下缓冲：配置了 `retry`，或请求带 `Content-Length` 且不超过 2MB；真正进入 `canRetryWithBody` 时，带体方法还必须满足长度已知且不超过 1MB。缓冲函数 `bufferRequestBody` 自己也有 1MB 硬上限，超过就销毁请求并拒绝。没有 `retry` 配置时，GET 或已缓存请求体的请求最多重试 1 次；配置了 `retry` 才按 `times` 与 `statuses` 执行。这样做的代价是：小于上限的带体请求会先被完整读入内存再发上游，增加延迟与内存；收益是连接失败时不会把已消费的流重放成空体。非幂等请求即使方法在允许列表里，也可能因重放产生重复副作用，生产场景应优先用幂等键或只在明确可重放的接口上开启。

`mitmproxy/src/lib/proxy/mitmproxy/createRequestHandler.js` 中的缓冲与准入（节选，注释为讲解补充）：

```js
function bufferRequestBody (req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_RETRY_BODY_SIZE) {
        req.destroy()
        reject(new Error(`请求体超过重试缓存上限 ${MAX_RETRY_BODY_SIZE} bytes`))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks, size)))
    req.on('error', reject)
  })
}

// 首次发送前的缓存判断
const contentLength = Number.parseInt(req.headers['content-length'], 10)
const wantBuffer = !!context.retryConfig
  || (Number.isFinite(contentLength) && contentLength >= 0 && contentLength <= BUFFER_BODY_MAX)
const methodsForCheck = context.retryConfig
  || { methods: [String(rOptions.method || 'GET').toUpperCase()], times: 1 }
if (wantBuffer && canRetryWithBody(methodsForCheck, req)) {
  context.retryBody = await bufferRequestBody(req)
} else if (wantBuffer) {
  context.retryConfig = null // 不可安全重试，跳过缓冲
}
```

**取舍**

- 1MB/2MB 上限是内存与成功率的折中；chunked 与 `Expect: 100-continue` 无法有界重放，直接排除。
- 连接失败的重试只到响应头到达为止；配置的状态码重试会丢弃响应体后重放；流式回写开始后不再重试。当前测试目录没有覆盖重试准入、重放与 `DS-Retry` 的用例。
- 复刻时建议补三条：chunked POST 不重试、1MB 内带长度 POST 可重放、响应头后中断不重试。

### 机制：IP 优选、失败反馈与 stale-while-revalidate

读图目标：看清一个候选失败一次后如何被切换，以及候选耗尽时谁兜底。

```mermaid
stateDiagram-v2
  accTitle: 候选目标在一次失败后的切换
  [*] --> 当前候选
  当前候选 --> 已失败一次: 请求失败
  已失败一次 --> 下一候选: 连续失败达到阈值
  已失败一次 --> 当前候选: 成功清零
  下一候选 --> 当前候选: 重置计数
  下一候选 --> 候选耗尽: 列表为空
  候选耗尽 --> 当前候选: 下次请求重新排名
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 当前候选 | 初始或成功后 | 成功时清零 `keepErrorCount`，`total` 增加 | 继续使用 |
| 已失败一次 | 本次请求失败 | `keepErrorCount=1`，源码阈值已满足 | 立即切换 |
| 下一候选 | `changeNext` | 计数清零，取 `backupList` 下一个 | 重试新目标 |
| 候选耗尽 | `backupList` 为空 | `value=null`；`proxy` 下次请求重排，DNS 候选含域名兜底 | 下次请求 `doRank`、重新解析或 `resetChoice` |

- 源码当前阈值是“一次失败即切换”：`doCount` 先判断 `keepErrorCount >= 1`，后面的 `successRate < 0.4` 分支在 `isError` 时不可达。
- 这与 `AGENTS.md` 的“连续 3 次或成功率低于 40%”不一致，属于文档与实现漂移。
- 一次失败就切让坏 IP 不必等 3 次超时（每次可能 7 秒），但偶发抖动会换走健康候选；是否调成 2–3 次需按网络权衡。
- 候选表一轮用尽后，`proxy` 在下一次请求调用 `doRank` 按成功率重排；DNS 把原域名追加为最后候选，所有 IP 失败后退回域名交给系统 DNS，域名兜底也失败时下一次查询会重新解析；ECH 域名在退化为域名兜底时先用 `resetChoice` 重试真实 IP。

`mitmproxy/src/lib/choice/index.js` 与 `mitmproxy/src/lib/dns/base.js` 中的切换与兜底（节选，注释为讲解补充）：

```js
// choice/index.js
changeNext (count) {
  count.keepErrorCount = 0 // 清空连续失败
  count.total = 0
  count.error = 0
  const valueBackup = this.value
  if (this.backupList.length > 0) {
    this.value = this.backupList.shift() // 取下一个候选
  } else {
    this.value = null // 候选耗尽，交给调用方兜底
  }
}

// dns/base.js
const ipList = result.ipList.slice()
ipList.push(hostname) // 把原域名加入统计，作为最后兜底
if (this.cacheGen === gen) {
  target.setBackupList(ipList, result.ttl)
} else {
  target = new IpCache(hostname) // 查询期间缓存被清空，旧结果不回写
  target.setBackupList(ipList, result.ttl)
}
```

读图目标：看清 DNS 缓存在陈旧窗口内如何先返回旧值、再单飞刷新。

```mermaid
sequenceDiagram
  accTitle: 陈旧 DNS 缓存的先返回后刷新
  participant H as 请求处理器
  participant D as DNS缓存
  participant B as 后台刷新
  participant S as DNS服务器
  H->>D: lookup域名
  D->>D: 检查TTL年龄
  alt 陈旧但在窗口内
    D->>B: 启动单飞刷新
    D-->>H: 立即返回旧IP
    B->>S: 后台查询
    S-->>B: 新IP与TTL
    B->>D: 原子替换缓存
  else 超过窗口
    D->>S: 同步查询
    S-->>D: 新IP或失败
    D-->>H: 新IP或退回旧值
  end
```

`_startRefresh` 用 `refreshing` Map 做单飞：同一域名已有刷新任务时直接返回 false；任务携带 `cacheGen` 令牌，写回前校验缓存是否被清空，避免旧网络答案污染新缓存。刷新失败或没有返回地址时保留旧缓存，不把请求打回系统 DNS。代价是可能返回已过期 IP，但在网络受限环境里“先用旧值再刷新”通常比“同步等一个可能超时的查询”更可用。`dnsSwrTest.js` 覆盖了新鲜、陈旧、超窗、失败退回与 TTL 0 等状态；`DynamicChoice` 的“一次失败切换”没有专门测试，建议用“旧候选失败一次后下一次请求选新候选”补一条。

**取舍**

- 失败计数与候选切换是进程内状态，重启即清空；阈值越激进恢复越快但误切换越多，陈旧缓存提高可用性但可能短暂使用过期 IP。
- 候选表按域名/规则键放在 LRU（1024）里；复刻最小契约是“候选列表 + 失败计数 + 阈值切换 + 耗尽兜底 + 单飞刷新 + 代际校验”。
- 只有单个上游时，可简化为健康检查与固定重试，不必引入整套候选表。

## 实践建议与设计启示

### 最小接入与运行边界

如果要在本地跑起来，需要三样东西：可用的依赖与原生模块构建环境、一个指向代理子进程的入口、以及系统代理与根证书的显式配置。下图给出最小运行边界：Core 在主进程里写配置与系统代理，代理子进程只负责网络；DNS 与上游站点在外部网络。

```mermaid
flowchart TD
  accTitle: 最小接入的组件与运行边界
  subgraph 本机[本机]
    G[Electron界面]:::entry
    C[Core主进程]:::core
    P[代理子进程]:::async
    S[(配置与证书)]:::store
    O[系统代理设置]:::external
  end
  subgraph 外部[外部网络]
    D[DNS提供方]:::external
    U[上游站点或镜像]:::external
  end
  G --> C --> P
  C --> S
  C --> O
  P --> D
  P --> U
```

按仓库说明，开发环境需要 Node.js 22.x、Python 3.11 与 C++17 构建工具；依赖用 `pnpm install`，内核测试用两个过滤命令，GUI 用 `npm run electron` 启动：

```bash
pnpm install
pnpm --filter @blue-frontier/dev-sidecar test
pnpm --filter @blue-frontier/mitmproxy test
cd packages/gui && npm run electron
```

用户配置写在 `~/.dev-sidecar/config.json`（兼容旧 `config.json5`），只写相对“默认 + 远程配置”的差异；下面是基于 README 示例的最小配置。

```json5
{
  // 用户配置是差异层：默认配置与远程配置仍会先合并
  server: {
    port: 31181,
    intercepts: {
      "ajax.googleapis.com": {
        ".*": {
          proxy: "ajax.loli.net",
          backup: ["ajax.proxy.ustclug.org"]
        }
      }
    },
    dns: {
      mapping: { "*.googleapis.com": "cf-DoH" }
    }
  },
  plugin: { git: { enabled: true } }
}
```

- `server.port` 默认就是 31181，写出来是为了明确端口；`proxy`/`backup` 与 `dns.mapping` 的字段名来自 README 示例，但真实层级在 `server.intercepts` 与 `server.dns.mapping` 下，README 示例省略了外层 `server`。
- `plugin.git.enabled` 会触发控制面修改全局 git 配置；不需要时删掉。不要直接编辑 `~/.dev-sidecar/running.json`，它由 Core 每次启动生成。

| 检查项 | 期望结果 | 失败时先看 |
| --- | --- | --- |
| 代理监听 | `127.0.0.1:31181` 可连接 | 端口占用 `EADDRINUSE`；杀占用进程或改端口 |
| 根证书 | 浏览器/系统信任本地 CA | 重装证书；检查是否命中 ECH 域名 |
| 系统代理 | 指向 `127.0.0.1:31181` | 是否被其它代理软件覆盖；退出时是否恢复 |
| 规则命中 | 响应头 `DS-Interceptor` 有标签 | hostname/path 是否匹配；是否被白名单排除 |
| DNS | 响应头 `DS-DNS` 显示 provider；拿到 socket 后补 IP | 是否落到系统 DNS；IP 是否可用 |

### 选型：什么时候值得用本地 MITM 代理

```mermaid
flowchart TD
  accTitle: 是否需要采用本地 MITM 代理
  A([需要稳定访问受限站点]):::entry --> B{只缺IP可达性}:::core
  B -->|是| C[hosts或DNS]:::ok
  B -->|否| D{能安装并信任根证书}:::warn
  D -->|否| E[仅隧道代理或PAC]:::warn
  D -->|是| F{需要改写请求或响应}:::core
  F -->|是| G[采用MITM]:::ok
  F -->|否| H[普通代理或隧道]:::ok
```

只有当“需要按路径/域名改写请求或响应”且“能接受本地 CA 与系统代理”时，才值得采用 MITM。

- 只缺 IP 可达性时，hosts 或 DNS 优选更简单；不能安装根证书的受管设备应退回隧道代理或 PAC。
- 多用户共享机器默认安装全局 CA 会把信任范围扩大到所有用户，应单独评估。
- 源码的“安全模式”也要看清边界：GUI 的 `applyMode('safe')` 只写入 `server.intercept.enabled=false`、`server.dns.speedTest.enabled=true`、`plugin.overwall.enabled=false`，并没有关闭远程配置；README 所写“不使用远程配置”与当前代码不一致。
- 同时 `options.js` 对 ECH 域名仍会强制拦截，默认 ECH 名单里的域名仍依赖本地 CA。::warning[安全模式只清空 intercepts，默认 ECH 名单仍会被强制拦截，相关域名仍依赖根证书]::
- 如果确实要求“完全不解密”，需要另行关闭 ECH 并确认拦截规则为空。

| 场景 | 建议 | 原因 |
| --- | --- | --- |
| 个人开发机，需改写 GitHub/npm 请求 | 采用 MITM | 能装 CA，能接受系统代理 |
| 只缺 DNS/IP 可达性 | hosts、DNS 优选或隧道 | 不需要解密，风险更低 |
| 受管设备、不能装 CA | 隧道代理或 PAC | MITM 无法建立信任链 |
| 多用户共享机器 | 默认不要全局 CA | 信任范围过大，难以隔离 |
| 有审计/合规要求 | 先评估再采用 | 解密流量涉及隐私与合规 |

### 排障：先分层，再看响应头

```mermaid
flowchart TD
  accTitle: 无网络或加速失败的排障顺序
  A([现象出现]):::entry --> B{所有站点都无法上网}:::warn
  B -->|是| C[检查系统代理是否残留]:::core
  B -->|否| D{HTTPS证书错误}:::warn
  D -->|是| E[检查证书与ECH]:::core
  D -->|否| F{请求超时或5xx}:::warn
  F -->|是| G[查看诊断响应头]:::core
  F -->|否| H[看日志与端口占用]:::core
```

排障时先分三类：全局断网、证书错误、单请求失败。全局断网优先查系统代理残留（README 给出重新打开应用、手动关闭系统代理、设置开机自启等方案）；证书错误查根证书安装位置与 ECH 域名；单请求失败先看代理写入的 `DS-*` 响应头，再看 `~/.dev-sidecar/logs/` 下的日志。源码中能确认的诊断头如下表；它们比“看日志猜”更快定位责任方。

| 响应头 | 含义 | 典型排查 |
| --- | --- | --- |
| `DS-DNS` | 使用的 DNS provider、IP 与地址族 | 是否落到系统 DNS；是否选中了坏 IP |
| `DS-Interceptor` | 命中的拦截器标签（proxy、redirect、sni 等） | 规则是否命中；sni 是否被 proxy 接管 |
| `DS-Retry` | 第几次自动重试 | 是否发生重放；是否因请求体不可重试而没重试 |
| `DS-Proxy-Request` | 实际请求的上游 URL | 目标是否被改写正确 |
| `DS-Proxy-Request-Family` | 地址族 4 或 6 | IPv6 不可达时是否被错误选中 |
| `DS-ECH` | ECH 是否成功，1 或 0 | 0 表示回退原生 TLS，需查 ECH 配置 |
| `DS-Error` | 代理内部错误标记，如 `empty-response-guard` | 上游无响应或响应流停滞 |

- 启动失败且错误码为 `EADDRINUSE`：先确认 31181 是否被其它进程占用。
- 子进程异常退出：先确认 CA 文件与私钥是否存在、是否被安全软件拦截。
- 只有部分域名失败：用 `DS-DNS` 判断是否命中错误 DNS 或 IP，再决定改 `dns.mapping`、调整 `preSetIpList` 或加入白名单直连。
- 日志与根证书都在 `~/.dev-sidecar`；未确认路径前不要直接删除该目录。

### 迁移对照表：哪些设计值得带走

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 默认配置经常升级、用户只改少量字段 | 以“默认 + 远程”为基线，只落用户差异；删除用 `null` 墓碑 | 配置很小可改单层覆盖；多租户要按租户隔离基线；远程配置要加签名或来源校验 | 保存后断言文件只含差异；删除默认项后 reload 断言消失；关闭远程后用户差异仍在（参考 `mergeTest.js`、`configTest.js`） |
| 代理可能崩溃、会改全局状态 | 控制面/数据面分进程；快照配置；秘密走环境变量；事件回传 | 服务端可换独立容器或 worker；快照需原子写与版本号；无密钥库平台用 0600 文件 | 用含明文令牌的配置启动，断言快照无明文、子进程有；杀子进程断言控制面存活（参考 `serverStartSecretsTest.js`） |
| 需要插件化改写请求/响应 | 显式返回契约、固定优先级、组合测试、可观测标签 | 小项目可改固定 `switch`；插件生态才需要动态链；要限制插件能改的字段 | 同规则配 `proxy`+`sni`+`unVerifySsl` 断言三者生效；返回真值断言阻止后续（参考 `interceptorComposeTest.js`） |
| 上游会超时、5xx、流式中断 | 只重放已完整缓存的请求体；次数与状态码可配；流式回写开始后不重试 | 非幂等接口默认关闭重试，改用幂等键/去重；内存上限按请求大小调整 | chunked POST 断言不重试；1MB 内带长度 POST 断言可重放；流中断断言不重试（需补测试） |
| 多 DNS、多镜像、坏 IP | 候选表 + 失败计数 + 阈值切换 + 耗尽兜底 + 陈旧缓存单飞刷新 | 单上游可简化为健康检查；多租户要隔离缓存；阈值按网络调参 | 失败一次断言切换；全部失败断言回退；陈旧缓存命中断言立即返回且只刷新一次（参考 `dnsSwrTest.js`） |
| 本地 CA 需要长期被信任 | 证书公开落盘、私钥进密钥库、环境变量注入、不静默换 CA | 无密钥库平台用权限 0600 的文件；不要把 CA 私钥写进配置或日志 | 删除证书后重启断言恢复同一张 CA；删除私钥且无备份断言报错（参考 `caStoreTest.js`） |

### 复刻时的简化清单

- 保留：单端口监听、CONNECT 判定、回环伪服务器与证书 LRU、完整主机名 SAN、拦截器返回契约、有界重试、`DS-*` 诊断头、错误页内容协商。
- 删除：远程配置分层与 Xget 覆盖、Overwall 增强模式、ECH/NAT64、P2P 分享、插件系统；只留一个 DNS provider 与固定候选列表即可跑通主链路。
- 替换：Electron 可换成 CLI；系统代理可换成显式 `HTTP_PROXY` 环境变量；系统密钥库可换成权限 0600 的加密文件，但要在启动时解密并确保不写日志。
- 最小测试集：快照不含秘密、CONNECT 命中/直连、拦截器组合、重试准入、候选切换、陈旧缓存刷新、CA 不换发、流中断收尾。
- 验收标准：访问一个被拦截域名时能看到 `DS-Interceptor`、`DS-DNS` 与正确的响应流；断开上游时能在有限时间内得到错误页或重试结果；杀掉代理进程后控制面仍可操作并能重新启动。

## 参考来源

### 相关高星 GitHub 仓库

- [Blue-Frontier/ds-core](https://github.com/Blue-Frontier/ds-core)：本项目的内核子模块，本文引用的 `core/` 与 `mitmproxy/` 源码来自该仓库，适合对照子模块与主仓库的版本关系。
- [mitmproxy/mitmproxy](https://github.com/mitmproxy/mitmproxy)：成熟的 TLS 拦截代理，可用于对照证书签发、连接生命周期与流式转发的不同实现。
- [avwo/whistle](https://github.com/avwo/whistle)：Node 生态的 HTTP/HTTPS/WebSocket 调试代理，适合对照规则管线与插件模型。
- [digitalbazaar/forge](https://github.com/digitalbazaar/forge)：dev-sidecar 用来在本地生成 CA 与站点证书的 JavaScript TLS 库，理解证书签发细节时可参考。
- [FiloSottile/mkcert](https://github.com/FiloSottile/mkcert)：本地 CA 信任管理工具，适合对照“如何让系统信任本地根证书”的工程边界。

### 相关深度文章与官方资料

- [RFC 9848: Bootstrapping TLS Encrypted ClientHello with DNS Service Bindings](https://www.rfc-editor.org/rfc/rfc9848.html)：解释源码中 ECH 配置如何通过 DNS 的 HTTPS 记录下发，以及为什么 ECH 域名必须使用真实 SNI。
- [RFC 9460: Service Binding and Parameter Specification via the DNS](https://www.rfc-editor.org/rfc/rfc9460.html)：SVCB/HTTPS 记录的基础规范，理解 ECH 参数与 DNS 查询格式时需要。
- [RFC 9110: HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110.html)：HTTP 方法、状态码与 CONNECT 语义的权威定义，适合核对代理错误页与状态码选择。
- [Node.js child_process 文档](https://nodejs.org/api/child_process.html)：`fork`、IPC 消息与子进程生命周期的官方说明，对应本文的跨进程快照与事件回传。
- [Electron IPC 文档](https://www.electronjs.org/docs/latest/tutorial/ipc)：`ipcMain.handle`、`ipcRenderer.invoke` 与渲染进程隔离的官方说明，对应 GUI 桥接层。
