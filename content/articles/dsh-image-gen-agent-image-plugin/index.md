---
slug: dsh-image-gen-agent-image-plugin
title: dsh-image-gen 源码导读：Agent 生图插件的分派、超时与落盘边界
summary: 沿 apply 与 generateSingle 读透 7 个工具、11 个 Provider 的手写分派链、超时取消边界、批量失败隔离与三段式落盘，附可迁移的 TypeScript 片段。
topics:
- open-source
- agent-ui
tags:
- architecture
- typescript
- sdk
- runtime
- ui
language: zh
status: published
access: free
published_at: 2026-12-13
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/shanliuling/dsh-image-gen
  references: []
  generated_at: 2026-12-12T16:30:51.788Z
---

## 核心结论

`dsh-image-gen` 不是"给对话框加一个生图按钮"，而是把生图能力做成 Agent 宿主的一个 Bundle 插件：它注册工具、注入系统提示、挂载 HTTP 路由、托管凭据引用，并把结果写进宿主的附件与工作区。仓库 `src/` 下约 110 个模块，而 `package.json` 只有一个运行时依赖 `undici`——绝大部分复杂度花在"如何与一个不断演进的宿主、以及 11 个协议各异的生图通道共存"上。

- **入口是能力协商，不是路由表**。`apply()` 通过 `ctx.inject` 分别拿到 `tools`、`attachments`、`credentials`、`webServer`、`systemPrompt`；`webServer` 缺席（headless / acp / sdk profile）时只跳过路由，工具照常工作（`src/index.ts:340-343`）。
- **没有统一 Provider 接口**。11 个 provider 由一条手写 `if`/`switch` 链分派，真正的收敛点是 `saveGenerated` 的结构化参数，而不是某个 adapter 基类（`src/index.ts:539-689`、`src/index.ts:1157`）。
- **长任务的三条边界写得很实**：看门狗用 `AbortSignal.any` 与用户取消合并、超时与取消抛不同错误、计时器 `unref` 并在 `finally` 清理（`src/generation-timeout.ts:10-27`）。
- **结果落盘是三段顺序**：附件服务 → 原图保险库 → 工作区；工作区失败只记录 `saveError`，不影响工具成功返回（`src/index.ts:1171-1195`）。
- **客户端状态分三处，生命期完全不同**：IndexedDB 图库（跨会话）、localStorage 版本链（单图多版本）、宿主内存画布镜像（随进程消失）。

## 背景

DeepSeek Harness（DSH）是一个带插件市场的 coding agent 宿主。它的插件不是独立进程，而是加载进宿主 `Context` 的 Bundle：插件声明自己依赖哪些宿主服务，宿主按 fiber 生命周期注入与销毁。这决定了插件的头号难题不是"怎么调 API"，而是**在宿主能力可能缺失、API 可能换代的条件下，仍然把功能做完**。

生图场景又叠加了四类异构性：wire protocol 各异（Gemini 原生、OpenAI 形状、DashScope 异步任务、ComfyUI 工作流图）、任务时长各异（普通出图、GIF 拼图、异步轮询）、结果来源不可信（provider 返回的下载 URL）、副作用位置多（对话卡片、附件库、保险库、工作区文件、浏览器图库）。

典型使用场景有三条：一条消息里批量生成一组插图并逐张回传；在无限画布上圈选局部让 Agent 只改那一处；用已有 ChatGPT/Grok/Google 订阅免 Key 出图。三条场景对应三套完全不同的执行路径，也解释了为什么代码里会出现"订阅分支"和"ComfyUI 分支"这两个特例。

## 深入分析

### 系统总览：两类进程、一条分派链、三处存储

读图目标：先分清哪些代码跑在宿主进程、哪些跑在浏览器，以及数据在哪三处落地。

```mermaid
flowchart TD
    accTitle: 插件在宿主与浏览器之间的位置
    subgraph Host[DSH 宿主进程]
        TOOL[工具与提示注入]:::core
        DISP[Provider 分派链]:::core
        STORE[(附件与保险库)]:::store
    end
    subgraph Browser[浏览器]
        UI[画布 图库 工作台]:::entry
    end
    EXT[外部生图 API]:::external
    UI -->|画布快照| TOOL
    TOOL --> DISP
    DISP --> EXT
    DISP --> STORE
    STORE -->|图片路由| UI
```

```text
src/
├── index.ts                入口 apply、7 个工具、generateSingle、saveGenerated
├── config.ts               Config Schema、resolveProvider、覆盖与迁移
├── shared.ts               provider 常量、路由常量、超时与画布上限
├── provider-transport.ts   provider 级代理与 undici dispatcher
├── generation-timeout.ts   看门狗与取消合并
├── google.ts / openai-compatible.ts / seedream.ts
├── dashscope.ts / comfyui.ts / comfyui-workflow.ts
├── subscription/           订阅登录、令牌刷新、三家供应商适配
├── image-route.ts / thumb-route.ts / vault-route.ts / zip-route.ts
├── public-image-download.ts  严格下载
├── vault-store.ts / vault-registry.ts  原图保险库与引用表
├── canvas-state.ts / canvas-tools.ts   画布镜像与两个画布工具
└── client/                 React：图库、工作台、GIF 播放器、画布桥
```

| 概念 | 源码位置 | 运行位置 |
| --- | --- | --- |
| 工具注册与提示注入 | `src/index.ts:476-501`、`src/index.ts:692` | 宿主进程 |
| Provider 解析与覆盖 | `src/config.ts:308`、`src/config.ts:399` | 宿主进程 |
| 代理与 dispatcher | `src/provider-transport.ts:57` | 宿主进程 |
| HTTP 路由与准入 | `src/web-route.ts:5`、`src/index.ts:343` | 宿主进程 |
| 附件 / 保险库 / 工作区 | `src/vault-store.ts:60`、`src/workspace-save.ts:99` | 宿主磁盘 |
| 画布镜像 | `src/canvas-state.ts:113` | 宿主内存 |
| 图库与版本链 | `src/client/gallery-store.ts:56`、`src/client/conversation-image-revisions.ts:34` | 浏览器 |

### 一次对话生图的端到端链路

读图目标：看清一次工具调用经过哪些边界，以及失败分支在哪里分叉。

```mermaid
sequenceDiagram
    accTitle: 一次对话生图的端到端时序
    participant U as 对话 Agent
    participant T as 工具层
    participant C as 凭据服务
    participant P as 生图 Provider
    participant A as 附件服务
    participant W as 工作区

    U->>T: 调用 generate_image
    T->>T: 解析 provider 与参数
    T->>C: 读取 API Key 引用
    C-->>T: 返回密钥
    T->>P: 提交生成请求
    alt 正常返回
        P-->>T: 图片字节
        T->>A: 保存为附件
        T->>W: 写工作区文件
        T-->>U: 附件与路径
    else 超时或取消
        P--xT: 中止信号
        T-->>U: 超时或取消错误
    end
```

工具返回的不是裸字节，而是一个 `GeneratedValue`：附件引用、provider、model、尺寸描述、可选 `savedTo` / `saveError` / `seed` / `animation` / `original` / `svg`（`src/index.ts:64-89`）。渲染层 `imagePresentation` 再把 `presentationMeta` 里的附件转成卡片内容（`src/index.ts:1235-1247`）。这条"结构化结果 → 卡片"的约定，让七个工具、云端/订阅/本地三类通道共用同一套 UI。

### 机制：七个工具与一条手写分派链

读图目标：理解三类通道如何在入口分流，又为何最终汇合到同一个落盘函数。

```mermaid
flowchart TD
    accTitle: 一次生成请求的分派与汇合
    A([工具调用]):::entry --> B[解析 provider 与模型]:::core
    B --> C{通道类型}:::core
    C -->|云端| D[[厂商适配器]]:::core
    C -->|本地| E[[ComfyUI 执行]]:::async
    C -->|订阅| F[[订阅网关]]:::external
    D --> G[[统一落盘]]:::core
    E --> G
    F --> G
    G --> H([卡片与工作区]):::ok
```

七个工具里有五个在入口文件注册，两个由画布模块注册：

| 工具 | 用途 | 硬性约束 |
| --- | --- | --- |
| `generate_image` | 单图文生图 | 可临时覆盖 provider 与 model（`src/index.ts:692`） |
| `generate_images` | 一批 Prompt 逐张出图 | 上限 10 条，超出整批拒绝（`src/index.ts:771`） |
| `edit_image` | 图生图 / 局部编辑 | 选择器只能给一个，画布选区不可与其他来源混用（`src/index.ts:845`） |
| `decompose_image_layers` | Seedream 图层拆分 | 仅 Seedream 5.5，2–100 层（`src/index.ts:950-960`） |
| `find_inspiration` | 检索内置 Prompt 库 | 返回命中与总数（`src/index.ts:999`） |
| `canvas_state` | 读画布摘要 | 只读镜像，不触发截图（`src/canvas-tools.ts:37`） |
| `view_canvas` | 取选区截图 | 调用时才把字节物化为附件（`src/canvas-tools.ts:65`） |

分派本身是手写的，但参数收敛很克制：先 `cleanImageToolArgs` 清掉模型填的占位值，再把本次调用的 provider 覆盖投影成一份临时 Config，最后交给 `resolveProvider` 得到判别联合（`src/index.ts:540-543`、`src/config.ts:308-319`）。

| 通道 | 适配器入口 | 超时来源 | 备注 |
| --- | --- | --- | --- |
| ComfyUI | `generateComfyUIImage` | `comfyuiTimeoutMs`，默认 300s | 尺寸需工作流里有 `{{width}}/{{height}}` 才生效（`src/index.ts:550-566`） |
| 订阅三家 | `generateSubscriptionImage` | 300s 常量 | 令牌留在宿主侧（`src/index.ts:567-578`） |
| Gemini | `generateGoogleImage` | `cloudTimeoutMs`，默认 150s | 原生与 Interactions 两种协议（`src/index.ts:582-587`） |
| DashScope | `generateDashScopeImage` | 同上 | 比例映射到 1K 像素档（`src/index.ts:588-592`） |
| xAI | `generateOpenAICompatibleImage` | 同上 | 无 size 参数，走 ratio + resolution（`src/index.ts:593-597`） |
| OpenAI / 兼容 / Seedream / 智谱 | 同一个 `generateOpenAICompatibleImage` | 同上，异步任务与 GIF 用长超时 | `src/index.ts:659-677` |

这里有一个值得学的取舍：**相信回包而不是相信请求**。调用方可能请求 `output_format: "svg"`，但中转站会忽略它并返回位图；代码用 `generated.mediaType` 判断实际交付类型，再决定 `output` 字段与提示文案，而不是照抄请求参数（`src/index.ts:678-688`）。

### 机制：超时、取消与资源释放

读图目标：分清"用户取消"和"看门狗超时"两种中止，以及计时器、信号、响应的释放顺序。

```mermaid
stateDiagram-v2
    accTitle: 单次生成的生命周期
    [*] --> 运行中: 工具调用
    运行中 --> 成功: 返回图片
    运行中 --> 已超时: 看门狗触发
    运行中 --> 已取消: 用户中止
    运行中 --> 已失败: 上游报错
    成功 --> [*]
    已超时 --> [*]
    已取消 --> [*]
    已失败 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 运行中 | 工具开始执行 | 持有合并信号，计时器已 `unref` | 等待、或由用户中止 |
| 成功 | 上游 2xx 且字节合规 | 进入落盘三段流程 | 保存、编辑、切换版本 |
| 已超时 | 看门狗先于用户取消触发 | 抛 `GenerationTimeoutError`，提示上游可能已扣费 | 检查网络/代理后重试 |
| 已取消 | 外部 signal 先中止 | 原样抛出中止原因，不包装成超时 | 停止等待，不自动重试 |
| 已失败 | 上游错误或校验失败 | 错误信息透传给模型 | 按错误类型修正参数 |

```ts
// src/generation-timeout.ts —— withGenerationTimeout
export async function withGenerationTimeout<T>(
  timeoutMs: number,
  signal: AbortSignal,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const watchdog = new AbortController()
  const combinedSignal = AbortSignal.any([signal, watchdog.signal])
  const timeout = setTimeout(() => { watchdog.abort() }, timeoutMs)
  timeout.unref?.()
  try {
    return await operation(combinedSignal)
  } catch (error) {
    if (watchdog.signal.aborted && !signal.aborted) throw new GenerationTimeoutError(timeoutMs)
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
```

这段 18 行代码保住了三个不变量：**取消原因不丢**（`AbortSignal.any` 让外部 signal 的原因原样传播）、**超时不被误判为取消**（只在看门狗触发且外部未触发时包装）、**计时器一定释放**（`finally` + `unref` 保证不阻塞进程退出）。代价是超时后无法确认上游是否已经开始计费，所以错误文案直接写了"上游可能已扣费或仍在生成"（`src/generation-timeout.ts:1`）。

一个容易忽略的耦合：`runCloud(..., gifRequested || asyncTask)` 的第二参数并不只表示 GIF，而是"长任务"开关——ModelScope 的异步轮询同样需要从 150s 放宽到 300s（`src/index.ts:677`、`src/shared.ts:376-379`）。

### 机制：批量顺序执行与失败隔离

读图目标：看清一批 Prompt 如何做到"单张失败不拖垮整组"。

```mermaid
flowchart TD
    accTitle: 批量生成的成功与失败分流
    A([批量请求]):::entry --> B{条数在一到十}:::core
    B -->|超出| X[整批拒绝]:::danger
    B -->|合法| C[[逐条顺序生成]]:::async
    C --> D{单条成功}:::core
    D -->|是| E[(成功列表)]:::store
    D -->|否| F[(失败列表)]:::store
    E --> G([按序返回]):::ok
    F --> G
```

```ts
// src/index.ts —— generate_images.execute（省略了可选参数的逐项透传）
      const images: BatchGeneratedValue['images'] = []
      const failures: BatchGeneratedValue['failures'] = []
      for (const [index, prompt] of args.prompts.entries()) {
        if (exec.signal.aborted) {
          failures.push({ index, prompt, error: 'aborted before this image started' })
          continue
        }
        try {
          const value = await generateSingle({ prompt /* 其余字段省略 */ }, exec)
          images.push({ ...value, prompt })
        } catch (error) {
          failures.push({ index, prompt, error: error instanceof Error ? error.message : String(error) })
        }
      }
      return { images, failures }
```

顺序执行而非并发，是一个明确的取舍：单批最多 10 张，串行避免了同一 provider 的瞬时并发与限流风险，也让"第几张失败"的索引天然稳定。代价是总耗时线性累加，所以提示文案直接说明"Items generate sequentially"（`src/index.ts:717`）。

两个边界值得抄袭：**中止后不再发新请求**，但仍为剩余每一条补一条 `aborted before this image started`，保证返回数组的长度与输入一致（`src/index.ts:775-778`）；**失败信息进结构化列表**而不是拼成字符串，渲染层才能同时输出"成功 X / 共 Y"和逐条原因（`src/index.ts:748-760`）。

### 机制：结果的三段式落盘

读图目标：看清一份字节从适配器返回到变成"卡片 + 文件"的固定顺序，以及失败如何降级。

```mermaid
flowchart TD
    accTitle: 位图结果的三段落盘
    A([适配器返回位图]):::entry --> B[(附件服务)]:::store
    B --> C[(保险库存原图)]:::store
    C --> D{保存到工作区}:::core
    D -->|否| E([返回卡片数据]):::ok
    D -->|是| F[[内容寻址写入]]:::async
    F --> G{写入成功}:::core
    G -->|是| E
    G -->|否| H[记录 saveError]:::danger
    H --> E
```

```ts
// src/index.ts —— saveGenerated（从工作区判断开始）
  if (config.saveToWorkspace === false) return value
  const workspaceRoot = exec.agent?.session.header.cwd
  if (workspaceRoot === undefined) return value
  knownRoots?.add(workspaceRoot)
  try {
    value.savedTo = await saveImageToWorkspace({ workspaceRoot, folder: config.workspaceFolder, attachmentId: attachment.attachmentId, mediaType: raster.mediaType, data: raster.data, signal: exec.signal })
  } catch (error) {
    exec.signal.throwIfAborted()
    ctx.logger.warn(`dsh-image-gen: failed to save image to workspace: ${error instanceof Error ? error.message : String(error)}`)
    value.saveError = error instanceof Error ? error.message : String(error)
  }
  return value
```

顺序不是随意的：先 `ctx.attachments.saveImage` 拿到内容寻址的附件，再由 `keepGifOriginal` 把归一化前的原始 GIF 存进保险库，最后才尝试工作区落盘（`src/index.ts:1173-1189`）。这样即使工作区不可写，对话卡片依然能播放动画。

`catch` 里的第一行是 `exec.signal.throwIfAborted()`——**取消优先于保存失败**：用户已经中止时不该把中止吞成 `saveError` 继续返回成功（`src/index.ts:1191`）。SVG 走单独分支：附件层只存 png/jpeg/webp/gif，所以矢量结果以源码 + `.svg` 文件的形式返回，文件名同样用内容哈希（`src/index.ts:1203-1233`）。

### 机制：宿主能力协商与配置热更新

读图目标：看清插件如何在两代 DSH 设置 API 上都能安装，并让配置改动无需重启。

```mermaid
sequenceDiagram
    accTitle: 配置与宿主能力的协商路径
    participant P as 插件
    participant S as 设置服务
    participant C as 凭据服务
    participant M as 系统提示

    P->>S: 注入 Config Schema
    alt 旧宿主有 installSection
        S-->>P: 安装设置分区
    else 新宿主用 Schema 表单
        S-->>P: 由加载器渲染
    end
    S->>P: 保存后触发 onChange
    P->>C: 读取已配置渠道
    C-->>P: 已配置列表
    P->>M: 更新 image-defaults
```

```ts
// src/index.ts —— plainConfig，逐次读取时解箱
  const plainConfig = (source: Config): Config => {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(source)) {
      out[key] = value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function'
        ? (value as { get(): unknown }).get()
        : value
    }
    return out as Config
  }
```

```ts
// src/index.ts —— installImageSettings 的双代探测（片段）
    if (typeof settings.installSection === 'function') {
      settings.installSection(ctx, IMAGE_GENERATION_NAMESPACE, Config, config, hooks)
    }
```

`Config` 的每个字段都包在 `volatile()` 里，宿主会把它解析成"稳定盒子"，`.get()` 返回当前快照（`src/config.ts:235-305`）。因此插件**每次读取都解箱**，设置改动立即生效，不需要重启 fiber。旧宿主则通过 `installSection` 注册分区，新宿主由加载器按 Schema 渲染表单——两条路径靠 `typeof` 探测共存（`src/index.ts:1272-1287`）。

还有一个语义陷阱：常量名叫 `GOOGLE_API_KEY_ENV`，但它**不是环境变量名**，而是 DSH Credentials 的引用名；源码注释明确写着宿主会在引用背后叠加进程环境与托管存储（`src/shared.ts:381-386`、`src/credentials.ts:11-15`）。

### 机制：严格下载的公网边界

读图目标：看清一个不可信的 provider 结果 URL 要过几道检查才允许被下载。

```mermaid
flowchart TD
    accTitle: 严格下载的校验顺序
    A([上游返回结果 URL]):::entry --> B{协议与端口}:::core
    B -->|不合规| X[拒绝下载]:::danger
    B -->|合规| C[解析全部地址]:::async
    C --> D{全部为公网}:::core
    D -->|否| X
    D -->|是| E[固定地址发起请求]:::core
    E --> F{状态码与字节数}:::core
    F -->|超限| Y[中止并关闭响应]:::danger
    F -->|通过| G([返回图片字节]):::ok
```

```ts
// src/public-image-download.ts —— downloadPublicImage（地址校验与固定）
  try {
    answers = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await Promise.race([
      resolve(hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        abortDns = () => reject(signal.reason)
        signal.addEventListener('abort', abortDns, { once: true })
      }),
    ])
  } finally { if (abortDns) signal.removeEventListener('abort', abortDns) }
  signal.throwIfAborted()
  if (!answers.length || answers.some(a => !isPublicAddress(a.address) || isIP(a.address) !== a.family)) {
    throw new Error('Image download target is not a public address')
  }
  const pinnedLookup = ((_host, opts, callback) => {
    if (opts?.all) callback(null, answers)
    else {
      const a = answers.find(a => !opts?.family || a.family === opts.family) ?? answers[0]!
      callback(null, a.address, a.family)
    }
  }) as LookupFunction
```

这段是整个仓库最"安全工程"的部分：只接受 `https:`、无凭据、端口为空或 443；DNS 解析出**全部**地址后逐条校验公网属性，任一不合规就整体拒绝；再把校验过的地址作为 `lookup` 固定进连接，避免"校验一次、连接时又解析一次"的 DNS rebinding 窗口（`src/public-image-download.ts:36-70`）。

配套的两个决定同样重要：不跟随重定向（`node:https` 本身不跟随，3xx 直接当失败），以及 `content-length` 预检 + 流式累加双保险（`src/public-image-download.ts:79-95`）。它与代理设置互斥——严格模式走独立 `node:https`，因此配置了显式代理时直接报错而不是静默降级（`src/provider-transport.ts:72-75`）。默认关闭的原因写在 README 里：TUN 代理或企业 DNS 可能故意返回内网地址。

### 机制：画布镜像的时序与选区一致性

读图目标：看清浏览器推送的快照如何被"去旧"和"复用截图"，避免 Agent 看到过期选区。

```mermaid
flowchart TD
    accTitle: 画布快照的接收与去旧
    A([浏览器推送]):::entry --> B{序号更新}:::core
    B -->|旧包| X[丢弃]:::danger
    B -->|新包| C{选区签名相同}:::core
    C -->|相同| D[复用旧截图]:::store
    C -->|不同| E[等待新截图]:::async
    D --> F([写入镜像]):::ok
    E --> F
```

```ts
// src/canvas-state.ts —— CanvasMirror.apply（选区签名与截图复用）
    const previous = this.entries.get(push.clientInstance)
    const selectionCount = push.selection?.count ?? 0
    const selectionKinds = [...(push.selection?.kinds ?? [])]
    const selectionItems = [...(push.selection?.items ?? [])]
    const selectionSignature = push.selectionRevision === undefined
      ? signatureOf(selectionCount, selectionKinds, selectionItems)
      : JSON.stringify([push.selectionRevision, selectionCount])
    const keepImage = push.selectionStatus !== 'preparing' && previous !== undefined && previous.selectionSignature === selectionSignature
      ? previous.selectionImage
      : undefined
```

画布在浏览器（tldraw），Agent 在宿主进程，两者之间只有一条推送通道。镜像用两层去旧：`clientInstance` 维度的单调 `sequence` 丢弃乱序旧包，选区维度用"数量 + 类型 + 身份"的签名判断截图是否还能复用（`src/canvas-state.ts:129-146`）。签名只比数量和类型是不够的——换一批同类图形时数量可能相同，截图却是旧的，所以签名把 item 身份也算进去。

生命期是刻意的：镜像不落盘，宿主重启即空；截图只在 `view_canvas` 真正被调用时才物化成附件，避免"模型没看图却写了一堆截图"（`src/index.ts:496-501`、`src/canvas-tools.ts:87-98`）。上限也写死在协议里：48 个节点、16 个选区项、8 种类型（`src/shared.ts:104-122`）。

### 机制：图库墓碑与版本链

读图目标：看清"删掉的图为什么不会被旧会话复活"，以及多版本到底存在哪。

```mermaid
erDiagram
    accTitle: 图库记录的引用关系
    GALLERY_ITEM ||--|| ATTACHMENT : references
    GALLERY_ITEM ||--o| VAULT_ORIGINAL : keeps
    GALLERY_ITEM ||--o{ REVISION : groups
    TOMBSTONE ||--|| GALLERY_ITEM : blocks
    GALLERY_ITEM {
        string id PK
        string attachmentId
        string prompt
        number createdAt
    }
    TOMBSTONE {
        string id PK
        number deletedAt
    }
    REVISION {
        string attachmentId
        number createdAt
    }
    ATTACHMENT {
        string attachmentId PK
        string mediaType
    }
    VAULT_ORIGINAL {
        string key PK
        number bytes
    }
```

```ts
// src/client/gallery-store.ts —— deleteGalleryItem 与写入前的墓碑检查
    const tx = db.transaction([STORE_NAME, TOMBSTONE_STORE], 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const tombstoneStore = tx.objectStore(TOMBSTONE_STORE)
    store.delete(id)
    tombstoneStore.put({ id, deletedAt: Date.now() })
```

图库只存元数据与引用，字节留在宿主的附件服务或保险库（`src/client/gallery-store.ts:2-4`）。删除时在同一事务里写墓碑；写入时先在内存缓存拦一次，再在**同一个事务内**查一次墓碑，防止另一个标签页刚写入的删除标记被漏掉（`src/client/gallery-store.ts:236-251`）。

最容易被误读的是 TTL：`TOMBSTONE_TTL_MS` 是 30 天，但它压缩的是 `deletedAt` **时间戳**，不是 ID——超过 30 天的记录被重写成 `{ id }`，ID 永不回收，注释写明"移除 ID 会让旧会话静默复活已删图片"（`src/client/gallery-store.ts:168-195`）。唯一能清空墓碑的是用户显式"清空图库"。

| 存储层 | 技术 | 存什么 | 生命周期 |
| --- | --- | --- | --- |
| 图库 | IndexedDB `dsh_image_gen_db` | 元数据、收藏、标签、墓碑 | 跨会话，直到用户清空 |
| 版本链 | localStorage `dsh_image_gen_conversation_revisions:<id>` | 最多 20 个版本 + 当前索引 | 跨会话，切换只改 `currentIndex` |
| 画布镜像 | 宿主内存 | 节点摘要、选区、一张截图 | 随宿主进程消失 |
| 原图保险库 | `~/.dsh/image-gen/vault` | 归一化前的原始字节 | 按引用计数删除 |

版本模型也需要澄清：图库里**没有版本数组**，一个版本就是一条 `GalleryItem`，id 由 `attachmentId` 与 GIF 原图 key 组合而成；"同一张图切换版本"发生在 localStorage 的版本链里，切换只改 `currentIndex`，不动会话事件（`src/client/conversation-image-revisions.ts:27-35`、`src/client/gallery-media.ts:82`）。

## 实践建议

### 最小接入：四个文件的改动

读图目标：看清从安装到出图需要动哪些地方，以及哪一步最容易卡住。

```mermaid
flowchart TD
    accTitle: 从安装到出图的最小接入
    A([安装插件包]):::entry --> B[填写 Provider 与模型]:::core
    B --> C{鉴权方式}:::core
    C -->|API Key| D[(凭据服务)]:::store
    C -->|订阅登录| E[[浏览器授权]]:::external
    D --> F[测试连接]:::warn
    E --> F
    F --> G([对话生图]):::ok
```

```bash
# 安装到 web profile；GitHub 直装用于跟进未发布改动
pnpm dsh plugin --profile web add dsh-image-gen@latest
# 校验配置层确实加载
dsh --profile web --dump-config
```

```yaml
# cordis.patch.yml：Bundle 安装时插入的插件行（仓库原文，仅 provider 一项）
- insert:
    - id: image-gen
      name: dsh-image-gen
      config:
        provider: google
```

```json
// 依据 src/config.ts 的 Config 字段，最小可用的一组设置
{
  "provider": "openai-compat",
  "openaiCompatBaseURL": "https://relay.example.com/v1",
  "openaiCompatModel": "gpt-image-1",
  "saveToWorkspace": true,
  "workspaceFolder": "dsh-image-gen",
  "strictImageDownloads": false
}
```

三个顺序建议：先把 provider 与模型填对再点"测试连接"（否则测的是旧配置）；Key 存进凭据服务而不要写进配置对象；需要 GIF/SVG 时确认通道是 `openai` 或 `openai-compat`，其他 provider 会在参数校验阶段直接报错（`src/index.ts:224-227`）。

### 选型：先看能力缺口，再看价格

读图目标：按"必须有的能力"快速排除不合适的通道。

```mermaid
flowchart TD
    accTitle: 生图通道选型
    A([需要什么能力]):::entry --> B{本地 GPU}:::core
    B -->|有| C[ComfyUI 工作流]:::ok
    B -->|无| D{需要 GIF 或 SVG}:::core
    D -->|是| E[OpenAI 兼容通道]:::ok
    D -->|否| F{已有订阅}:::core
    F -->|是| G[订阅通道]:::ok
    F -->|否| H[云厂商 BYOK]:::ok
```

| 通道 | 适合 | 代价与限制 |
| --- | --- | --- |
| ComfyUI | 私有化、可控工作流、本地 GPU | 不进 Studio 与多模型对比；尺寸需占位符才生效 |
| OpenAI / 兼容 | GIF、SVG、透明背景、质量档 | 依赖中转是否实现编辑与动图接口 |
| 订阅三家 | 免 Key、复用已有订阅 | 参数受限，令牌由宿主托管 |
| 云厂商 BYOK | 稳定、按量计费 | 每家 size/ratio 契约不同，需要 capability 表兜底 |

### 排障：按"失败发生在哪一层"分流

读图目标：把"没出图"拆成配置、超时、下载三类，避免一上来就重装。

```mermaid
flowchart TD
    accTitle: 生图失败的排查顺序
    A([没有出图]):::entry --> B{配置层报错}:::core
    B -->|是| C[检查 Key 与渠道]:::warn
    B -->|否| D{请求超时}:::core
    D -->|是| E[检查代理与出口]:::warn
    D -->|否| F{下载失败}:::core
    F -->|是| G[检查严格下载]:::warn
    F -->|否| H[查看宿主日志]:::danger
```

| 可观察症状 | 先查什么 | 依据 |
| --- | --- | --- |
| 提示"尚未配置 API Key" | 凭据引用是否有值（空串不算已配置） | `src/credentials.ts:11-15` |
| 设置页能存但工具读不到 | 宿主设置服务是否支持 volatile 字段 | `src/index.ts:1278-1280` |
| 150 秒左右固定失败 | 代理连通性、是否走了异步任务通道 | `src/shared.ts:358-379` |
| 配了代理后严格下载报错 | 两者互斥，需关闭严格模式或改直连 | `src/provider-transport.ts:72-75` |
| HTTPS 域名下画布白屏 | 缺 tldraw License Key，与生图无关 | README 的 HTTPS 部署说明 |

### 已知限制与架构级可复用要点

| 要点 | 结论 | 适用条件与代价 |
| --- | --- | --- |
| 手写分派链 | 新增 provider 要改 `resolveProvider`、工具分支与能力表三处 | 通道少、协议差异大时比强行抽象更直接 |
| 顺序批量 | 失败隔离好、索引稳定 | 总耗时线性增长，上限 10 条 |
| 三段落盘 | 卡片先可用，文件失败可降级 | 多一次写盘，需要引用计数清理 |
| 看门狗超时 | 取消与超时语义清晰 | 超时后无法确认上游是否计费 |
| 墓碑永久保留 | 旧会话无法复活已删图 | IndexedDB 记录只增不减，需用户显式清空 |
| 宿主双代探测 | 一次发布兼容两代设置 API | 探测逻辑与警告分支会长期留存 |

## 参考来源

### 相关高星 GitHub 仓库

- [Comfy-Org/ComfyUI](https://github.com/Comfy-Org/ComfyUI)：对照本文的本地工作流通道，理解 `{{prompt}}`/`{{image}}` 占位符与 API Format 工作流从何而来。
- [tldraw/tldraw](https://github.com/tldraw/tldraw)：画布镜像的上游 SDK，可对照其快照、选区与 License 机制理解 `CanvasMirror` 的字段设计。
- [cordiverse/cordis](https://github.com/cordiverse/cordis)：DSH 所用插件框架，读它能把 `ctx.inject`、fiber 生命周期与 `ctx.effect` 的释放语义对上。
- [nodejs/undici](https://github.com/nodejs/undici)：`provider-transport.ts` 里 `ProxyAgent`、`Dispatcher` 与 deep import 的官方实现来源。

### 相关深度文章与官方资料

- [OpenAI：Image generation 指南](https://developers.openai.com/api/docs/guides/image-generation)：核对 `size`、`quality`、`background` 与输出格式的真实契约，理解能力表为何按厂商分叉。
- [OWASP：SSRF 预防速查表](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)：严格下载那套"校验后固定地址、禁止重定向"的做法，正是这里的标准实践。
- [MDN：IndexedDB API](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API)：理解图库为何选 IndexedDB 而非 localStorage，以及事务在同一作用域内的一致性保证。
