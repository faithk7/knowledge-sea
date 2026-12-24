---
slug: pipiu-web-audio-ui-sound-runtime
title: Pipiu：把 UI 音效做成可验证的 Web Audio 运行时
summary: Pipiu 用数据化的程序化配方驱动实时合成、空间音频与离线 WAV，并用懒解锁、代际取消和预览隔离约束浏览器里的声音所有权。本文沿一条真实试听链路拆解其引擎、适配层与站点提示音策略。
topics:
- open-source
tags:
- typescript
- react
- asmr
- audio
- frontend
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/codeweb-dev/pipiu
  references: []
  generated_at: 2026-12-24T09:13:59.977Z
---

## 核心结论

- **程序化配方**不是音频文件的包装层：音高曲线、噪声种子、包络与空间轨迹都写在 `Definition` 里，==实时播放、暂停恢复和离线 WAV 共用同一份定义==。
- **音频上下文**必须晚于用户手势创建。Pipiu 把导入、SSR、渲染与导航都挡在创建路径之外，==没有手势就不分配 `AudioContext`==。
- **声部所有权**由运行时集中持有：`voices` 表、代际计数与请求序号共同保证，==旧请求即使晚到，也不能在 `stopAll` 之后提交声音==。
- **提示音隔离**发生在框架适配层：试听占用时提示音直接让位，主播放会先停掉提示音，==两条通道不会互相打断==。

::principle[把确定性的声音内容与不确定的浏览器生命周期分开建模]

## 背景

Pipiu 是一个 pnpm monorepo：`@pipiu/core` 提供 24 个程序化音效、空间化与 WAV 导出，四个框架包把同一引擎接进 React、Next.js、Vue 与 Nuxt。所有音效都在运行时合成，不依赖音频素材。

真正困难的部分不是合成一个短促的正弦波，而是处理浏览器音频的边界：自动播放策略、上下文被系统中断、页面隐藏后的恢复、并发声部盖住彼此、暂停后从正确位置继续，以及 SSR 期间不能触碰 `window`。仓库把这些约束收进核心引擎，再由适配层处理 UI 状态与产品策略。

## 系统全景

以网站音效库的一次试听为例：用户点击 `Play`，期望在当前指针位置听到 `bubble`，同时页面上的 hover 提示音不能打断试听。约束有三条：音频只能在用户手势内解锁；并发声部必须有上限；导入、SSR 与首屏渲染阶段不能创建 `AudioContext`。

```mermaid
flowchart TD
  accTitle: Pipiu 的页面入口与浏览器音频运行时
  subgraph UI[页面与适配层]
    LIB([音效库试听]):::entry
    CUE([全局提示音]):::entry
    ADP[React 与 DOM 适配]:::core
  end
  subgraph CORE[核心引擎]
    RT[播放运行时]:::core
    SCH[合成与调度]:::core
    SP[空间舞台]:::core
  end
  subgraph DEV[浏览器边界]
    CTX[(AudioContext)]:::external
    OFF[离线渲染]:::ok
  end
  LIB --> ADP
  CUE --> ADP
  ADP --> RT
  RT --> SCH
  SCH --> SP
  SP --> CTX
  RT -.-> OFF
```

页面只发“播放什么、在哪里播放”；`Runtime` 判断是否允许、裁剪哪些声部并持有句柄；`Scheduler` 把配方变成节点；`SpatialStage` 负责 HRTF 或降级。离线渲染复用 `schedule`，但使用独立的 `OfflineAudioContext`。

| 主要功能 | 子系统 | 核心组件与源码位置 | 调用方 | 输入 → 输出 | 状态归属 |
| --- | --- | --- | --- | --- | --- |
| 24 个音效配方 | 配方层 | `packages/core/src/presets/defs/*`、`preset()` | 目录、单音效模块 | 参数 → `Definition` | 模块级定义，注册时校验 |
| 参数与空间校验 | 输入契约 | `packages/core/src/engine/settings.ts`、`definition.ts` | registry、runtime | `SoundOptions` → 规范化 `Settings` | 无状态 |
| 调度与句柄 | 运行时 | `packages/core/src/engine/runtime.ts`、`playback.ts` | 框架适配层、DOM 助手 | `(id, options)` → `PlayResult` | `voices`、`generation` |
| 解锁与恢复 | 上下文生命周期 | `packages/core/src/engine/context.ts` | runtime | 调用意图 → `ready` 或其他终态 | 当前 `Output`、pending Promise、监听器 |
| 合成与混音 | 合成层 | `packages/core/src/engine/schedule.ts`、`output.ts` | runtime、离线导出 | `Recipe` → 节点图与声音 | 每个声部的音频节点、淡出集合 |
| 空间化 | 空间层 | `packages/core/src/engine/spatial.ts` | scheduler、离线导出 | 坐标与强度 → 双声道输出或降级 | 每个声部的空间节点 |
| 离线 WAV | 导出层 | `packages/core/src/export/audio.ts` | 网站、`SoundModule` | options → `AudioBuffer` 或 WAV | 无全局状态 |
| 无框架 DOM 绑定 | 适配层 | `packages/core/src/dom.ts` 中的 `attachSound`、`bindSounds` | 原生页面、HTML 片段 | 事件与 `data-*` 属性 → 播放调用 | 事件监听器 |
| 框架与 SSR 状态 | 适配层 | `packages/react/src/store.ts`、`packages/next/src/index.tsx`、`packages/nuxt/src/plugin.ts` | React/Vue 组件与路由桥 | 交互 → preview、配置快照、持久化 | `preview`、`request`、`unlocked` |
| 站点提示音策略 | 站点层 | `apps/web/lib/ui-sounds.ts`、`hooks/use-ui-sound.ts`、`components/providers.tsx` | 页面组件、媒体播放器 | 事件 → 语义 cue、冷却判断 | 冷却时间戳、媒体会话 |

职责这样切分，是因为三类状态的时间尺度不同：配方是模块级常量，`AudioContext` 与声部是运行时资源，`preview` 与提示音是 UI 生命周期。把它们合并会让离线导出被迫等待手势，或让一个页面的冷却策略污染所有接入方。

| 合并边界 | 直接后果 |
| --- | --- |
| 把解锁逻辑塞进调度器 | 离线渲染也要经过浏览器手势，SSR 与 CI 无法复用同一调度器 |
| 把 UI 冷却塞进核心 | 所有接入方被迫接受站点的 45ms、165ms、380ms 策略，核心不再通用 |
| 把 preview 与 cue 合成一个队列 | 提示音会打断正在试听的声音，试听也会压掉操作反馈 |
| 让 core 反向依赖 React 或站点 | 单音效模块与浏览器包会被框架运行时拖重，tree-shaking 失效 |

**系统设计与实践**

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 入口层发命令，运行时集中持有状态，合成器保持纯建图，离线导出复用同一调度器 |
| 必须保持 | core 导入时不触碰 DOM；一个引擎只拥有一个音频上下文；所有播放都返回可等待的终态 |
| 防住的故障 | SSR 崩溃、首屏自动播放报错、重复创建上下文、离线导出被全局静音影响 |
| 可迁移实践 | 适合 Web Audio、通知、触觉反馈等有浏览器生命周期与确定性输出的场景；代价是多一层生命周期代码；只有一两个固定音效时，直接写懒加载 `AudioContext` 更简单；最小契约是同步校验、统一结果、单一所有者 |
| 边界测试 | 在 Node 中导入 core 并读取 `catalog`，不应访问 `AudioContext`；浏览器手势外调用 `play("click")`，应返回 `blocked` 且上下文数量为零 |

## 核心组件逐一拆解

### 子系统 A：配方与输入契约

这一层不创建任何音频节点，只回答两个问题：音效长什么样，以及这次调用允许覆写哪些参数。后续模块依赖这里产出的只读定义与规范化配置。

#### 1. Definition 与 Registry：音效是可校验的数据

`Definition` 把一个音效拆成元数据、默认值、允许调整的参数边界、若干合成层与可选的空间轨迹。`preset()` 负责组装，`registry()` 在目录创建时逐个调用 `validate()`，把错误挡在播放之前。它的职责边界是“描述与校验”，不负责采样、建图或设备状态。

```mermaid
flowchart TD
  accTitle: 音效配方如何进入可播放目录
  A([preset 工厂]):::entry --> B[Definition]:::core
  B --> C{validate 校验}:::core
  C -->|失败| X([拒绝注册]):::danger
  C -->|通过| D[(24 个目录项)]:::store
  D --> E[[resolveDefinition]]:::core
  E --> F[/Settings 与 Spatial/]:::entry
```

`resolveDefinition()` 是播放前的最后一道纯函数：先按默认值合并本次 `SoundOptions`，再检查纯噪声音效是否被强行覆写波形，最后把 `{ sound, config }` 交给运行时。注册期校验与调用期校验分开，前者防止坏配方进入目录，后者防止坏参数进入音频图。

源码允许 **1–10 层**，强制每层 `start` 在 0–1、`length` 至少 0.03，最后一层正好抵达 1，层增益之和在 0.001–0.75。振幅曲线首尾为零，噪声层必须带滤波且不能有振荡器频率。`docs/ENGINE.md` 写的是 1–8 层，与源码不一致。

::warning[文档与实现的层数边界不一致，接入时以 validate 源码为准]

| 用法 | 调用入口 | 示例输入 | 可观察输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 读取目录 | `catalog` | 无 | 24 个冻结的音效元数据，不创建音频上下文 | 不会失败 |
| 解析一次播放 | registry 返回的 `resolve` | `"bubble"`、`{ pitch: 1.1 }` | `{ sound, config }`，不修改定义 | 未知 ID 抛 `RangeError` |
| 按需打包 | `@pipiu/core/sounds/bubble` | 只导入一个音效模块 | `bubble.play()` 复用共享运行时 | 与其他音效相同 |
| 隔离的播放器 | `createSoundPlayer([click, toggleOn])` | 子集与初始配置 | 只认识子集 ID 的独立引擎 | 未选中的 ID 抛错 |

```ts
// 节选：packages/core/src/presets/recipe.ts 中的 preset
// 注释为讲解补充
export function preset<Id extends string, Category extends string>(
  category: Category,
  id: Id,
  name: string,
  description: string,
  tags: string[],
  duration: number,
  volume: number,
  [attack, decay, sustain, release]: [number, number, number, number],
  layers: Layer[],
  spatial: SpatialProfile,
): Definition & { id: Id; category: Category } {
  return {
    category, id, name, description, tags,
    defaults: { duration, volume, pitch: 1, attack, decay, sustain, release },
    // waveform 允许覆写振荡器音色；噪声层会在 resolve 时拒绝该字段
    parameters: { ...bounds, waveform: true as const },
    layers,
    spatial,
  }
}
```

**设计与实践**

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 用可序列化的数据描述音色，校验前移，播放期只做增量解析 |
| 不变量 | 注册后不再修改定义；曲线必须覆盖完整音符；振幅首尾为零；总层增益受限 |
| 防住的故障 | 配方拼写错误、频段倒置、噪声误用波形、层增益叠加削波 |
| 可迁移实践 | 适合参数化合成、动效与规则配置；代价是描述能力受 schema 约束；只有一个声音时不必上目录与校验框架；最小契约是“注册后只读 + 注册期校验 + 调用期解析” |
| 边界测试 | 给噪声层传入 `waveform: "sine"`，预期在播放前抛 `TypeError`，且没有节点被创建 |

#### 2. Settings 校验：拒绝而不是夹紧

`Snapshot` 系列函数把输入限制为普通对象，只接受可枚举自有键；未知键、显式 `undefined`、原型对象都会抛 `TypeError`。数值越界直接抛 `RangeError`，不做静默裁剪。这样调用方看到的是明确失败，而不是“声音怎么有点怪”。

```mermaid
flowchart TD
  accTitle: 输入参数在进入音频图前如何被校验
  A([SoundOptions]):::entry --> B{纯对象与键}:::core
  B -->|非法| X([TypeError]):::danger
  B -->|合法| C{数值范围}:::core
  C -->|越界| Y([RangeError]):::danger
  C -->|合法| D{波形与空间模式}:::core
  D -->|非法| Z([TypeError]):::danger
  D -->|合法| E([规范化 Settings]):::ok
```

`configure()` 只接受六个全局字段；单次播放可覆盖音量、音高、时长、延迟、波形、ADSR 与空间。范围集中在 `bounds` 与 `spatialBounds`，避免默认值与校验边界漂移。

| 用法 | 入口 | 示例输入 | 输出 | 失败边界 |
| --- | --- | --- | --- | --- |
| 全局配置 | `runtime.configure` | `{ volume: 0.5, overlap: true }` | 冻结快照并通知订阅者 | 已 `dispose` 抛 `Error` |
| 单次播放 | `settings(base, patch)` | `{ pitch: 1.2, duration: 150 }` | 继承默认值的完整 `Settings` | 非有限数或越界抛 `RangeError` |
| 导出参数归一 | `validateSoundOptions()` | `"bubble"`、`{ spatial: { mode: "off" } }` | 只保留相对默认值有变化的字段 | 未知 ID、非法空间字段抛错 |

```ts
// 节选：packages/core/src/engine/settings.ts 中的 snapshot 与 settings
// 注释为讲解补充
function snapshot<T extends object>(input: T, allowed: object): T {
  if (
    !input || typeof input !== "object" ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(input))
  ) throw new TypeError("Expected a plain settings object")
  for (const key of Reflect.ownKeys(input))
    if (!Object.hasOwn(allowed, key) || !Object.prototype.propertyIsEnumerable.call(input, key))
      throw new TypeError("Unsupported setting: " + String(key))
  return { ...input } // 复制输入，避免后续修改影响已解析的播放
}

export function settings(base: Settings, patch: SoundOptions) {
  const result = {
    ...base,
    ...snapshot(patch, { ...bounds, delay: true, waveform: true, spatial: true }),
  }
  for (const key of Object.keys(bounds) as (keyof typeof bounds)[]) {
    const [min, max] = bounds[key]
    range(key, result[key], min, max)
  }
  // 此处继续校验 delay、waveform 与 spatial 对象，节选省略
  return result
}
```

**设计与实践**

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 校验与默认值合并放在纯函数里，失败在调度前同步暴露 |
| 不变量 | 输入必须是普通对象；每个数值都有闭区间；未知键不会被静默忽略 |
| 防住的故障 | `NaN` 进入 `AudioParam`、负音量、过短时长、非法空间模式、原型链污染 |
| 可迁移实践 | 适合任何会把配置映射到硬件或节点的 SDK；代价是 API 较严格；接受字符串配置的简单脚本可只做运行时检查；最小契约是边界表与显式错误类型 |
| 边界测试 | `settings(base, { pitch: 0.4 })` 与 `{ delay: 5001 }` 都应抛 `RangeError`；加入 `foo: 1` 应抛 `TypeError` |

**子系统 A 设计与实践**

| 项目 | 结论 |
| --- | --- |
| 分工 | `Definition` 管“写什么”，`Settings` 管“这次怎么改”，`resolveDefinition` 把两者合成只读输入 |
| 共同保证 | 任何进入运行时的配方与参数都已通过同步校验，且不会在播放过程中被外部修改 |
| 设计理念 | 把错误变成调用边界，而不是音频图里的未定义行为 |
| 可迁移实践 | 适用：插件、节点、渲染管线等“声明式配置 → 运行时对象”的系统；代价是多写一层 schema 与测试；更简替代是手写类型断言；最小契约是注册后只读、错误可预期 |
| 边界测试 | 枚举 24 个 preset 逐一 `validate` 应全部通过；把最后一层 `start + length` 改成 0.9，应在注册期失败 |

### 子系统 B：播放运行时

这一层持有真正会变化的状态：活动声部、上下文、主增益与恢复监听器。对外它只暴露命令与快照，对内则把浏览器差异封装成同一种结果。

#### 3. Runtime 与 Playback：谁拥有一个正在响的声音

`createRuntime()` 维护 `voices`、配置快照与 `generation`。`Playback` 是调用方拿到的所有权句柄，提供 `state`、`position`、`finished` 与播放控制；`Output` 与 `Scheduler` 只负责一次建图的生命周期。

```mermaid
classDiagram
  accTitle: 核心配方、运行时与播放句柄的类型关系
  class Definition {
    +string id
    +Settings defaults
    +Layer[] layers
    +SpatialProfile spatial
  }
  class Settings {
    +number volume
    +number pitch
    +number duration
    +boolean spatial
  }
  class Recipe {
    +Definition sound
    +Settings config
  }
  class Runtime {
    -Map voices
    -number generation
    +playResolved()
    +configure()
    +stopAll()
  }
  class Playback {
    +PlaybackState state
    +Promise finished
    +pause()
    +resume()
    +stop()
  }
  class Output {
    +start()
    +volume()
    +disconnect()
  }
  class Scheduler {
    +schedule()
    +render()
  }
  class SpatialStage {
    +AudioNode input
    +SpatialMode mode
  }
  Runtime ..> Recipe
  Recipe *-- Definition
  Recipe *-- Settings
  Runtime ..> Playback
  Playback ..> Output
  Playback ..> Recipe
  Output ..> Scheduler
  Scheduler ..> SpatialStage
```

这是模块映射而非源码继承：`Definition` 与 `Settings` 组成 `Recipe`，`Runtime` 把 `Recipe` 变成 `Playback`；后者依赖 `Output` 并在恢复时复用 `Recipe`。类型只保证字段形状，声部归属与时序仍靠运行时检查。

| 用法 | 触发条件 | 示例输入 | 可观察结果或副作用 | 失败边界 |
| --- | --- | --- | --- | --- |
| 播放 | 手势内或已解锁 | `playResolved({ sound, config })` | 解析空间、裁剪旧声部、建图并返回 `started` 与句柄 | 返回 `muted`、`blocked`、`cancelled`、`failed` |
| 停止全部 | 切页、静音、显式调用 | `stopAll()` | `generation` 递增，所有声部以对应原因结束 | 旧请求返回 `cancelled` |
| 调整配置 | 用户拖音量或开关 | `configure({ overlap: true })` | 立即裁剪声部、调整主增益并通知订阅者 | `dispose` 后抛 `Error` |
| 释放 | 应用卸载 | `dispose()` | 停止声部、关闭上下文并返回终态 | 后续播放返回 `disposed` |

```ts
// 节选：packages/core/src/engine/runtime.ts 中的 playResolved
// 注释为讲解补充
function playResolved(resolved: { sound: Definition; config: Recipe["config"] }) {
  const spatial = resolveSpatial(resolved.config.spatial, config.spatial, config.spatialMode)
  const recipe: Recipe = spatial ? { ...resolved, spatial } : resolved
  if (audio.disposed) return Promise.resolve({ status: "disposed" })
  if (isMuted()) return Promise.resolve({ status: "muted" })
  const ready = initialize()
  const request = generation // 先记住代际，再等待异步解锁
  return ready.then((status) => {
    if (audio.disposed) return { status: "disposed" }
    // stopAll 会递增 generation，使等待期间的旧请求失效
    if (request !== generation) return { status: "cancelled" }
    if (status !== "ready") return { status }
    const device = audio.current
    if (device?.ctx.state !== "running") return { status: "blocked" }
    // 同一音效可单独限制并发，再按全局上限裁剪最旧声部
    if (resolved.sound.maxVoices !== undefined)
      trimSame(resolved.sound.id, resolved.sound.maxVoices - 1)
    trim(config.overlap ? config.maxPolyphony - 1 : 0)
    try {
      let active = true
      const ref: { voice?: ReturnType<typeof startPlayback> } = {}
      const started = startPlayback(device, recipe, () => {
        started.finish("replaced")
        return playResolved(resolved)
      }, () => {
        active = false
        if (ref.voice) voices.delete(ref.voice)
      })
      ref.voice = started
      if (active) voices.set(started, resolved.sound.id)
      return { status: "started", playback: started.playback }
    } catch {
      return { status: "failed" }
    }
  })
}
```

**设计与实践**

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 用一个中心映射持有声部，句柄只负责自己的生命周期，参数解析与建图分离 |
| 不变量 | 任何返回 `started` 的请求都必须登记到 `voices`；停止后旧请求不得建图；声部总数不超过配置上限 |
| 防住的故障 | 解锁期间连点造成多声部叠加、旧请求晚到、声部泄漏、重复 `stop()` |
| 可迁移实践 | 适合短生命周期任务、音效、动画与请求取消；代价是每个任务都要有稳定 ID 与完成原因；只有单一声部时可省去代际计数；最小契约是“所有权句柄 + 明确终态 + 可重入停止” |
| 边界测试 | 以 `{ overlap: true, maxPolyphony: 2 }` 启动，令 `resume()` 挂起，并发三次 `play`；解除挂起后三个请求都返回 `started`，但活动声部为 2，最旧句柄以 `replaced` 结束 |

#### 4. AudioContext 生命周期：晚创建、去重与恢复

这一层的职责是把浏览器的自动播放策略、系统中断和页面生命周期，翻译成 `ready`、`blocked`、`unavailable`、`failed` 或 `disposed`。它只在第一次真正需要声音时创建上下文，并把并发解锁合并到同一个 Promise，避免一次连点创建多个 `AudioContext`。

```mermaid
flowchart TD
  accTitle: initialize 如何决定创建、等待或拒绝上下文
  A{已释放}:::core
  A -->|是| X([disposed]):::danger
  A -->|否| B{已有运行上下文}:::core
  B -->|是| R([ready]):::ok
  B -->|否| C{冷启动且无手势}:::core
  C -->|是| W([blocked 不建图]):::warn
  C -->|否| D[创建或恢复并等待]:::core
  D --> E{resume 成功}:::core
  E -->|是| R
  E -->|否或超时| W
```

MDN 把自动播放策略概括为在用户手势内创建或恢复上下文；Pipiu 把“没有手势”建模为可预期的 `blocked`。`pending` 共享进行中的 `resume()`，`pendingActivated` 记录等待是否由手势驱动；旧等待卡住时，新点击会复用 Promise 并再次 `resume()`。

上下文进入 `interrupted` 或 `suspended` 时，`onstatechange` 会中断活动与待处理请求；`pagehide` 还会清空节点。恢复可见或从 bfcache 返回只尝试 `resume()`，不重放旧声音；`dispose()` 会立即把挂起解锁结算为 `disposed`。

| 用法 | 触发条件 | 调用入口 | 示例输入 | 可观察输出 | 失败或边界 |
| --- | --- | --- | --- | --- | --- |
| 冷启动 | 手势内首次播放 | `initialize()` | `play("click")` | 创建上下文并返回 `ready` | 无手势返回 `blocked`，不分配上下文 |
| 复用解锁 | 已有 `pending` | `initialize()` | 两个并发 `play("click")` | 共享同一 Promise，必要时再次 `resume()` | 1.2 秒超时后结算 |
| 中断恢复 | 页面隐藏、系统中断或 bfcache 返回 | 监听器与 `onstatechange` | `pagehide`、`visibilitychange` | 活动声部以 `interrupted` 结束；恢复只解锁 | 不重放旧声音 |
| 销毁 | 应用卸载 | `dispose()` | 组件卸载 | 结算挂起等待者、移除监听器、关闭上下文 | 关闭失败返回 `failed` |

```ts
// 节选：packages/core/src/engine/context.ts 中的 initialize
// 注释为讲解补充
function initialize(volume: number): Promise<Initialization> {
  if (disposed) return Promise.resolve("disposed")
  if (!available()) return Promise.resolve("unavailable")
  if (current && isClosed(current.ctx)) detach()
  if (current && running(current.ctx)) {
    hasRun = true
    return Promise.resolve("ready")
  }
  const activated = isActivationActive()
  if (pending && current) {
    const attempt = pending
    // 旧等待可能来自无手势调用；可信手势到来时共享 Promise 并重新 resume
    if (!pendingActivated && activated === true) {
      const device = current
      const settle = settlePending
      pendingActivated = true
      armTimeout(device)
      const resumed = safeResume(device.ctx)
      resumed?.then(() => {
        if (running(device.ctx)) {
          hasRun = true
          settle?.("ready")
        }
      })
    }
    return attempt
  }
  // 冷启动且确认不在手势内：不分配上下文，直接返回 blocked
  if (!current && activated === false) return Promise.resolve("blocked")
  // 后续创建上下文、绑定恢复监听器，节选省略
}
```

**设计与实践**

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 用一个生命周期对象托管上下文、待解锁 Promise、超时器与页面监听器 |
| 不变量 | 没有手势不创建；同一时刻只有一个 pending；关闭或销毁后必须移除监听器并结算等待者 |
| 防住的故障 | 自动播放异常、重复 `resume()`、挂起的 Promise 永久不返回、页面隐藏后延迟播放、卸载后泄漏监听器 |
| 可迁移实践 | 适合摄像头、麦克风、通知权限等浏览器授权型资源；代价是状态机复杂度上移；若调用永远发生在按钮内，可退化为一次 `new AudioContext()`；最小契约是“懒创建、可取消、销毁可等待” |
| 边界测试 | 模拟 `resume()` 永不 resolve 且 `userActivation.isActive=false`，预期返回 `blocked`，等待约 1.2 秒，且不产生未处理拒绝；随后手势内再次调用应创建上下文 |

#### 5. Scheduler 与 Output：合成、包络和混音

`schedule()` 只接收 `BaseAudioContext`、目标节点、起始时间与 `Recipe`，因此实时上下文与离线上下文可以共用。它逐层创建振荡器或噪声源，串接高通、带通、低通滤波与振幅包络，再交给空间舞台与声部增益。`Output` 则在所有声部之上维护主增益，并在声部开始、结束和停止时重新平衡。

```mermaid
flowchart TD
  accTitle: 一个声部从配方到主增益的节点链
  R([Recipe]):::entry --> L[[逐层生成源]]:::core
  L --> F[滤波与包络]:::core
  F --> S{空间启用}:::core
  S -->|是| P[空间舞台]:::core
  S -->|否| G[声部增益]:::core
  P --> G
  G --> M[(主增益)]:::store
  M --> O([扬声器]):::ok
```

源码在调度前先检查最高频率是否越过当前采样率的奈奎斯特上限，越界直接抛 `RangeError`；随后为每层生成振荡器或由种子驱动的白、粉、棕噪声。ADSR 在两端各预留最多 2ms，再把剩余时长按比例压进包络，避免起落产生咔嗒声；自定义振幅曲线则用分段幂曲线平滑上升与下降。

`Output` 给每个声部套一个 4ms 增益斜坡：新声部从 0 淡入，停止时先淡出再断开节点。当前声部数变化时，`rebalance()` 按 `1 / playing.size` 重新分配每个声部的增益，防止叠音削波。仓库的压力测试连续播放 200 个 cue，检查活动声部不超过 4 个，结束后只剩主增益节点。

| 用法 | 触发条件 | 调用入口 | 示例输入 | 可观察输出或副作用 |
| --- | --- | --- | --- | --- |
| 实时建图 | 运行时启动声部 | `output.start()` → `schedule()` | `Recipe`、目标节点、起始时间 | 返回停止与断开控制 |
| 离线渲染 | 导出或暂停恢复 | `render(recipe, rate)` | `Recipe`、44.1kHz 或 48kHz | 返回双声道或单声道缓冲 |
| 停止淡出 | `stop()` 或静音 | 句柄与运行时的取消路径 | 实时上下文 | 4ms 淡出后断开节点 |
| 混音平衡 | 声部加入或离开 | `rebalance()` | 当前声部数 | 每个声部增益变为 `1 / playing.size` |

```ts
// 节选：packages/core/src/engine/output.ts 中的 start、release 与 stop
// 注释为讲解补充
function start(recipe: Recipe, ended: () => void, buffer?: AudioBuffer, offset = 0) {
  const node = ctx.createGain()
  const gain = fader(node, 0)
  node.connect(master)
  const at = ctx.currentTime + seconds(offset > 0 ? 0 : (recipe.config.delay ?? 0))
  let graph: ReturnType<typeof schedule>
  let released = false
  function release() {
    if (released) return
    released = true
    fading.delete(release)
    graph.disconnect() // 先断开图，再通知运行时移除声部
    node.disconnect()
  }
  graph = schedule(ctx, node, at, recipe, () => {
    release()
    if (playing.delete(gain)) {
      rebalance(ctx.currentTime)
      ended()
    }
  }, buffer, offset)
  playing.add(gain)
  rebalance(at) // 新声部加入后重算所有声部的线性分摊
  return {
    position: () => offset + Math.max(0, ctx.currentTime - at),
    stop() {
      const now = ctx.currentTime
      playing.delete(gain)
      const audible = ctx.state === "running" && gain(0, now) > 0
      graph.stop(audible ? now + fade : now)
      if (audible) fading.add(release) // 淡出完成后由 release 断开节点
      else release()
      rebalance(now)
    },
  }
}
```

**设计与实践**

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 调度器保持纯建图，输出层只负责声部淡入淡出、重平衡与节点回收 |
| 不变量 | 每个声源都有停止时间；释放必须幂等；活动声部数变化后总增益重新分摊；越界频率在创建节点前失败 |
| 防住的故障 | 叠加削波、停止时咔嗒声、重复释放、节点泄漏、采样率不兼容 |
| 可迁移实践 | 适合提示音、短音效与离线渲染；代价是每次播放都要建节点图；长音频或采样素材更适合 `AudioBufferSourceNode` 缓存；最小契约是“共享建图函数 + 幂等释放 + 有界并发” |
| 边界测试 | 在 44.1kHz 下把音高设为 2 并叠加 12kHz 曲线，预期播放前抛 `RangeError`；连续 200 次播放并触发 `ended` 后，活动声部应为 0，仅主增益仍连接 |

**子系统 B 设计与实践**

| 项目 | 结论 |
| --- | --- |
| 分工 | 生命周期管上下文，运行时管声部所有权，调度与输出管节点图 |
| 共同保证 | 没有有效上下文就不建图；每个声部都有唯一所有者与明确终态；停止后不会残留节点 |
| 设计理念 | 把浏览器不确定性留在边界，把音频计算保持为可测试的纯函数 |
| 可迁移实践 | 适用：并发短任务、可取消请求、硬件资源；代价是需要所有权模型；更简替代是每个请求独立创建上下文，但会失控；最小契约是“中心表 + 取消令牌 + 幂等释放” |
| 边界测试 | 在 `resume()` 挂起时并发调用三次播放，确认只创建一次上下文、只调用一次 `resume()`；`dispose()` 后所有等待者应立即结束 |

### 子系统 C：空间音频与离线导出

这一层把“声音从哪里来”与“文件如何生成”从播放状态中拆开。两者都只依赖配方与空间解析结果，因此可以在没有用户手势、没有扬声器的环境中运行。

#### 6. Spatial Stage：从屏幕坐标到可降级声像

`resolveSpatial()` 把单次选项与全局默认合并为 `ResolvedSpatial`；`computePoint()` 把坐标、轨迹、距离与强度换算成位置、声像、距离增益与空气吸收。舞台据此自动化 `PannerNode`、`StereoPannerNode` 或矩阵，并叠加低通、高低架与早期反射。

```mermaid
flowchart TD
  accTitle: 空间参数如何变成双声道输出
  A([SpatialOptions]):::entry --> B[computePoint 轨迹]:::core
  B --> C[吸收与高程]:::core
  C --> D{建图能力}:::core
  D -->|HRTF| E[PannerNode]:::core
  D -->|立体声| F[StereoPanner]:::core
  D -->|仅矩阵| G[等功率矩阵]:::core
  E --> H([双声道输出]):::ok
  F --> H
  G --> H
```

坐标先钳制再按 `intensity` 缩放；距离决定半径与低通截止。每条建图分支都用 `try/catch` 包住，因为 API 存在也可能在设声道数或自动化位置时抛错；HRTF 失败会释放半成品节点，再回落到立体声、矩阵或单声道。

HRTF 分支设为 `panningModel = "HRTF"`、`distanceModel = "inverse"`、参考距离 0.85、最大距离 12、滚降 0.65，并尝试固定单声道。监听器只配置一次，位于原点、朝向负 Z 轴；旧实现没有位置 `AudioParam` 时退回 `setPosition()`。

::warning[空间能力探测失败时不会抛错，但输出会降级为双声道或单声道]

| 用法 | 触发条件 | 示例输入 | 可观察结果 | 失败或边界 |
| --- | --- | --- | --- | --- |
| 指针定位 | 点击或 hover 事件 | 视口坐标 | `x`、`y` 归一化到 `[-1, 1]` | 非有限坐标回到中心 |
| 元素定位 | 传入 DOM 元素 | 元素中心点 | 以元素中心计算声像 | `spatialMode="off"` 时跳过矩形读取 |
| 自定义轨迹 | 配方带 `SpatialProfile` | `{ t, dx, dy, dz }` | 随时间自动化位置与增益 | 轨迹点会按时间排序并补齐首尾 |
| 显式关闭 | `spatial: false` | 单次播放 | 不创建空间节点 | 网站桥接层会把全局关闭状态合入显式坐标 |

```ts
// 节选：packages/core/src/engine/spatial.ts 中的 computePoint
// 注释为讲解补充
function computePoint(spatial: ResolvedSpatial, profile: SpatialProfile, point: SpatialTrajectoryPoint) {
  const i = spatial.intensity
  // intensity 同时压缩声像范围与轨迹偏移，0 表示完全居中
  const ex = clamp((spatial.x + point.dx * (1 - 0.35 * Math.abs(spatial.x))) * i, -1, 1)
  const ey = clamp((spatial.y + point.dy * (1 - 0.35 * Math.abs(spatial.y))) * i, -1, 1)
  const baseD = clamp(spatial.distance + profile.depthBias * i, 0, 1)
  const ed = clamp(baseD + point.dz * i, 0, 1)
  const r = 0.85 + ed * 3.4 * (0.35 + 0.65 * i)
  const az = ex * (Math.PI * 0.38)
  const el = ey * (Math.PI * 0.32)
  const px = r * Math.cos(el) * Math.sin(az)
  const py = r * Math.sin(el)
  const pz = -r * Math.cos(el) * Math.cos(az)
  const pan = Math.sin(az)
  const distanceGain = 0.85 / (0.85 + 0.65 * (r - 0.85))
  const airAmount = clamp(ed * (0.45 + 0.55 * i), 0, 1)
  return { px, py, pz, pan, ex, ey, ed, distanceGain, airAmount }
}
```

**设计与实践**

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 把坐标语义与具体节点实现分开，能力不足时逐级降级而不是中断播放 |
| 不变量 | 坐标始终钳制在有效范围；空间强度为 0 时声像居中且不叠加早期反射；失败分支必须释放已建节点 |
| 防住的故障 | 越界位置、NaN 传播、旧浏览器没有 HRTF、某个节点构造失败后产生孤儿节点 |
| 可迁移实践 | 适合 3D 音效、游戏音频与可视化空间交互；代价是每声部多一组滤波、延迟与合并节点；纯左右声道提示音可直接用 `StereoPannerNode`；最小契约是“坐标归一化 + 能力探测 + 降级链” |
| 边界测试 | 把 `panningModel` 或 `createPanner` 模拟为失败，预期仍能播放，并只创建一个 `StereoPannerNode`；强度设为 0 时位置应保持居中 |

#### 7. Offline Render 与 WAV：和实时共享同一条配方

```mermaid
flowchart TD
  accTitle: 离线导出如何复用实时配方
  N0["SoundId 与 options"]
  N1["离线导出路径"]
  N2["解析和空间判断"]
  N3["OfflineAudioContext"]
  N4["schedule()"]
  N5["全局音量与静音"]
  N6["当前播放状态"]
  N0 -->|"作为起点"| N1
  N1 -->|"执行与实时播放相同的处理"| N2
  N2 -->|"进入离线上下文"| N3
  N3 -->|"调用同一个 schedule()"| N4
  N1 -->|"绕过"| N5
  N1 -->|"绕过"| N6
```

离线导出路径从 `SoundId` 与 options 开始，先做与实时播放相同的解析和空间判断，再在 `OfflineAudioContext` 里调用同一个 `schedule()`。它绕过全局音量、静音与当前播放状态，所以用户把网站静音后仍可导出完整音效。

```mermaid
flowchart TD
  accTitle: 离线 WAV 导出如何复用实时调度器
  A([SoundId 与 options]):::entry --> B[[resolve 校验]]:::core
  B --> C[renderSound]:::core
  C --> D[(OfflineAudioContext)]:::store
  D --> E[[同一 schedule]]:::core
  E --> F[encodeWav]:::core
  F --> G([16-bit PCM]):::ok
```

`renderSound()` 只接受 44.1kHz 或 48kHz；空间启用时创建双声道缓冲，关闭时创建单声道。`encodeWav()` 写 44 字节 RIFF/WAVE 头与 16-bit PCM，负样本按 32768、正样本按 32767 缩放，非法样本或声道长度会抛错。

| 用法 | 调用入口 | 输入 | 输出 | 失败边界 |
| --- | --- | --- | --- | --- |
| 全链路导出 | `exportWav(id, options, rate)` | 音效 ID 与覆写 | `ArrayBuffer` | 无 `OfflineAudioContext` 或非法采样率 |
| 只要缓冲 | `renderSound()` | 音效 ID 与覆写 | `AudioBuffer`，可继续分析 | 频率越过奈奎斯特 |
| 单音效模块 | `bubble.render()`、`bubble.exportWav()` | options | 复用同一 recipe 与调度器 | 与全局导出相同 |
| 参数归一 | `validateSoundOptions()` | options | 相对默认值的差异对象 | 校验失败即抛错 |

```ts
// 节选：packages/core/src/export/audio.ts 中的 renderSound 与 encodeWav
// 注释为讲解补充
export async function renderSound(
  id: SoundId, options: SoundOptions = {}, sampleRate: SampleRate = 44100,
) {
  const resolved = resolve(id, options)
  if (sampleRate !== 44100 && sampleRate !== 48000)
    throw new RangeError("Unsupported sample rate")
  if (typeof OfflineAudioContext !== "function")
    throw new Error("Offline audio is unavailable")
  // 导出不读取全局静音与监听音量，只依据配方自身的 spatial
  const spatial = resolveSpatial(resolved.config.spatial, true)
  const recipe: Recipe = spatial ? { ...resolved, spatial } : resolved
  return render(recipe, sampleRate)
}

export function encodeWav(buffer: Pick<AudioBuffer, "sampleRate" | "numberOfChannels" | "getChannelData">) {
  const { sampleRate, numberOfChannels } = buffer
  if (numberOfChannels !== 1 && numberOfChannels !== 2)
    throw new RangeError("Expected mono or stereo audio")
  if (sampleRate !== 44100 && sampleRate !== 48000)
    throw new RangeError("Unsupported sample rate")
  // 44 字节头后是逐样本写入的 16-bit PCM
  const left = buffer.getChannelData(0)
  const blockAlign = numberOfChannels * 2
  const data = new ArrayBuffer(44 + left.length * blockAlign)
  const view = new DataView(data)
  view.setUint32(0, 0x52494646) // RIFF
  view.setUint32(8, 0x57415645) // WAVE
  view.setUint16(20, 1, true) // PCM 格式
  view.setUint16(34, 16, true) // 16 位样本
  // 逐声道钳制并写入，非有限样本会抛错，节选省略
  return data
}
```

**设计与实践**

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 导出与实时共享解析、调度和空间代码，只替换上下文与输出目标 |
| 不变量 | 离线输出不受监听静音影响；采样率只允许 44.1kHz 与 48kHz；PCM 样本必须有限且钳制到有效范围 |
| 防住的故障 | 试听参数与导出结果漂移、静音状态下导出空白、非法 WAV 长度、声道错位 |
| 可迁移实践 | 适合预览与导出必须一致的图形、音频与报表系统；代价是离线上下文需要浏览器支持；纯服务端导出可换 Node 实现；最小契约是“同一配方、同一调度、独立输出” |
| 边界测试 | 把全局 `muted=true` 后导出 `bubble`，预期 WAV 非空且峰值正常；传入 `sampleRate=32000` 应抛 `RangeError` |

**子系统 C 设计与实践**

| 项目 | 结论 |
| --- | --- |
| 分工 | 空间层解释坐标并决定声像，导出层复用调度并编码文件，两者都不持有全局播放状态 |
| 共同保证 | 实时与离线听到的是同一份配方；空间能力不足时仍能输出；导出不受监听偏好影响 |
| 设计理念 | 把“可听结果”和“文件结果”都视为同一确定性计算的两种输出 |
| 可迁移实践 | 适用：设计工具、音频编辑、图表导出；代价是空间节点与离线上下文带来额外实现量；更简替代是实时播放与导出各写一遍；最小契约是共享中间表示与纯函数建图 |
| 边界测试 | 对同一 options 分别 `play`、`renderSound`、`exportWav`，检查三者使用相同 `duration` 与空间开关；在 Node 中缺少 `OfflineAudioContext` 时应明确抛错 |

### 子系统 D：框架适配与站点策略

核心只认识 `SoundId`、配置与播放句柄。适配层把 HTML 事件、React 渲染、SSR 水合与路由变化翻译成核心命令；站点层再在其上实现“试听优先、提示音让位”的规则。

#### 8. React Store 与 SSR 适配器：把预览和提示音分开

`createStore()` 在同一个引擎上维护主试听 `active` 与提示音 `uiPlayback`。`request`、`muteSeq` 分别记录试听与静音序号，`unlocked` 记录是否曾有声音启动；`play()` 递增序号并停掉提示音。

```mermaid
flowchart TD
  accTitle: 提示音在什么条件下让位于试听
  B{已静音}:::core
  B -->|是| X([muted]):::warn
  B -->|否| C{需解锁且未解锁}:::core
  C -->|是| Y([blocked]):::warn
  C -->|否| D{预览正忙}:::core
  D -->|是| Z([cancelled]):::warn
  D -->|否| E[[engine.play]]:::core
  E --> F([登记 uiPlayback]):::ok
```

`playCue()` 在 `engine.play()` 返回后再检查一次试听与静音状态，覆盖“等待解锁期间用户开始试听”的竞态；此时立即 `stop()` 并返回 `cancelled`。`useSound()` 在 Provider 内也调用 `playCue()`，所以 `SoundButton` 这类组件级音效同样不会打断主播放。`play()` 的结束回调只在 `current === request` 时改 UI，避免旧试听覆盖新试听。

[`useSyncExternalStore`](https://react.dev/reference/react/useSyncExternalStore) 要求快照不可变且稳定，因此 store 每次发布都创建冻结快照，`getServerSnapshot()` 返回首屏配置。`PipiuProvider` 卸载时调用 `store.dispose()`；它会释放旧引擎并重建同配置引擎，以兼容 Strict Mode 的重连。

```mermaid
flowchart TD
  accTitle: SSR 适配器何时读写浏览器状态与停音
  A([浏览器挂载]):::entry --> B{读取本地存储}:::core
  B -->|有效| C[configure 恢复偏好]:::core
  B -->|无或非法| D[保留默认配置]:::warn
  C --> E[写入音量静音与空间]:::store
  D --> E
  E --> F{路由变化}:::core
  F -->|是| G([stop 当前声音]):::ok
  F -->|否| H([保持播放]):::ok
```

SSR 适配器只做浏览器侧动作：`PipiuNextProvider` 在 effect 中读取并校验 `localStorage`，配置变化时写回，`pathname` 变化时调用 `stop()`；Nuxt 插件在 `app:mounted` 水合存储，在 `page:start` 停音。两者都不在模块导入、服务端渲染或水合首帧创建上下文。

| 入口 | 典型用途 | 输入 | 可观察结果 | 失败或竞态 |
| --- | --- | --- | --- | --- |
| `play()` | 音效库试听、Playground | 音效 ID、options | 更新 `preview`，停止提示音与旧试听 | 旧请求返回 `cancelled` |
| `playCue()` | 全局点击、hover、`useSound()` 与 `SoundButton` | 音效 ID、options、`requireUnlocked` | 试听空闲时播放并登记 `uiPlayback` | 试听忙返回 `cancelled` |
| `setMutedWithCue()` | 静音开关反馈 | 目标静音状态 | 先更新 UI 配置，再播放切换音 | 快速反切由 `muteSeq` 取消旧请求 |
| `PipiuNextProvider` | Next.js App/Pages Router | `storageKey`、`pathname` | 水合偏好，路由变化停音 | 存储不可用时静默降级 |

```ts
// 节选：packages/react/src/store.ts 中的 playCue
// 注释为讲解补充
async playCue(id: SoundId, options?: SoundOptions, cueOptions?: CueOptions) {
  if (snapshot.configuration.muted || snapshot.configuration.volume === 0)
    return { status: "muted" }
  // hover 这类隐式提示音必须等音频真正解锁过，避免首次进入页面就请求权限
  if (cueOptions?.requireUnlocked && !unlocked) return { status: "blocked" }
  if (isPreviewBusy()) return { status: "cancelled" }
  stopUi()
  try {
    const result = await engine.play(id, options)
    if (result.status === "started") {
      unlocked = true
      // 等待期间可能已开始新的试听或静音，必须让位
      if (isPreviewBusy() || snapshot.configuration.muted ||
          snapshot.configuration.volume === 0) {
        result.playback.stop()
        return { status: "cancelled" }
      }
      const playback = result.playback
      uiPlayback = playback
      void playback.finished.then(() => {
        if (uiPlayback === playback) uiPlayback = undefined
      })
    }
    return result
  } catch {
    return { status: "failed" }
  }
}
```

**设计与实践**

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 把“试听”“提示音”“静音切换”建成独立的请求通道，用序号而不是时间戳判定新旧 |
| 不变量 | 试听忙碌时提示音不得启动；主播放必须停止提示音；旧请求不得更新新试听的状态 |
| 防住的故障 | 提示音打断试听、旧试听结束后把新试听标成已结束、静音音效被快速反切覆盖、SSR 首屏读存储 |
| 可迁移实践 | 适合“主任务 + 辅助反馈”共用一个设备的 UI；代价是两套请求状态；只有一种声音时一个 `request` 序号即可；最小契约是“主任务优先 + 请求序号 + 终态校验” |
| 边界测试 | 让试听处于 `starting` 时触发 `playCue("click")`，预期返回 `cancelled` 且不创建声部；在 `playCue` 等待解锁期间启动 `play`，旧提示音请求应被代际取消，不创建声部 |

#### 9. 站点提示音层：语义映射、冷却与媒体互斥

`ui-sounds.ts` 把 24 个音效映射成 `hover`、`popoverOpen`、`success` 等语义意图，并配置每个音效的音量、距离与强度。`useUiSound()` 在调用核心前检查媒体状态、认领事件、解析触屏点击并执行冷却；`WebAudioBridge` 让媒体与预览互斥。

```mermaid
flowchart TD
  accTitle: 站点提示音从事件到播放前的过滤
  A([指针或点击事件]):::entry --> B{媒体占用或静音}:::core
  B -->|是| X([直接返回]):::warn
  B -->|否| C{事件已处理}:::core
  C -->|是| X
  C -->|否| D{冷却未过}:::core
  D -->|是| X
  D -->|否| E[[playCue 语义音效]]:::core
```

冷却有四个窗：同一 cue 45ms；hover 全局 165ms；动作后 240ms 静默；同一目标 380ms。触屏不播 hover，`pointerType === "touch"` 时 `click` 会变成 `tap`。`claimInteractionEvent()` 用 `WeakSet<Event>` 标记事件，嵌套监听器不会重复发声。

媒体互斥分两层：`useUiSound()` 在媒体播放时跳过提示音；`WebAudioBridge` 在预览进入 `starting` 或 `playing` 时调用媒体会话的 `onInterrupt()`，而 `play()` 与 `playCue()` 又会先暂停媒体。`beginMediaPlayback()` 会停掉当前声音并登记会话。

| 用法 | 触发条件 | 调用入口 | 示例输入 | 可观察结果 |
| --- | --- | --- | --- | --- |
| 显式点击 | 按钮、选择或开关 | `playUi("tap", event)` | 事件与语义意图 | 按配置开播；媒体占用或静音时跳过 |
| 隐式 hover | 鼠标进入图标 | `onIconHover(event)` | 指针事件 | 未解锁、触屏或冷却中不播 |
| 静音切换 | 用户切换声音开关 | `toggleSound(nextOn, event)` | 目标状态 | 保存偏好；媒体占用时只改配置，否则播放切换音 |
| 媒体会话 | 页面进入视频或音频 | `beginMediaPlayback()` | 中断回调 | 停掉当前声音并登记会话 |

```ts
// 节选：apps/web/lib/ui-sounds.ts 中的 canTriggerCue 与 canTriggerHover
// 注释为讲解补充
export function canTriggerCue(id: SoundId, now: number, force = false): boolean {
  // 同一提示音 45ms 内只响一次，防止一次点击穿过多个组件
  if (!force && id === lastCueId && now - lastCueAt < SAME_CUE_COOLDOWN_MS) return false
  lastCueId = id
  lastCueAt = now
  if (id !== "hover") lastActionAt = now
  return true
}

export function canTriggerHover(target: EventTarget, now: number): boolean {
  if (now - lastHoverAt < HOVER_COOLDOWN_MS) return false
  if (now - lastActionAt < POST_ACTION_HOVER_QUIET_MS) return false
  const targetLastAt = lastHoverByTarget.get(target)
  if (targetLastAt !== undefined && now - targetLastAt < SAME_TARGET_HOVER_COOLDOWN_MS)
    return false
  lastHoverAt = now
  lastHoverByTarget.set(target, now)
  return true
}
```

**设计与实践**

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 核心只提供音效与播放原语，站点用语义映射、事件去重、冷却和媒体会话实现产品规则 |
| 不变量 | 一次手势最多触发一个提示音；触屏不产生 hover；媒体播放与试听不能同时占设备；冷却只影响站点提示音 |
| 防住的故障 | 嵌套监听器重复响、快速滑动触发音效风暴、一次触摸双响、视频与试听叠音 |
| 可迁移实践 | 适合多入口的交互反馈层；代价是时间常量需要按产品调；只有少量按钮时可把冷却写进按钮组件；最小契约是“事件去重 + 单次触发 + 显式媒体互斥” |
| 边界测试 | 同一事件依次经过父子监听器，只应产生一次声音；在媒体播放中触发 20 次 hover，不应创建任何 `uiPlayback` 声部；触屏点击应只播放 `tap` |

#### 10. DOM 助手：无需框架的事件绑定

`attachSound()` 绑定单个元素并返回解绑函数；`bindSounds()` 在容器上做事件委托，读取 `data-pipiu-sound`、事件白名单与数值属性。两者不要求 React，默认复用共享运行时，也可传入独立引擎。

```mermaid
flowchart TD
  accTitle: DOM 委托如何把一次事件变成指定音效
  A([DOM 事件]):::entry --> B{匹配 data 属性}:::core
  B -->|无| X([忽略]):::warn
  B -->|有| C{事件类型允许}:::core
  C -->|否| X
  C -->|是| D[解析数值与空间]:::core
  D --> E[[调用引擎播放]]:::core
  E --> F([回调成功或错误]):::ok
```

`bindSounds()` 用 `closest()` 从事件目标向上找最近的声音元素，因此一个监听器可以覆盖整棵子树；`data-pipiu-event` 支持逗号分隔的事件白名单，未指定时只认 `click`。数值属性先转成有限数，非数值被丢弃，越界值交给核心校验并触发 `onError`。监听器以 `{ passive: true }` 注册，解绑函数负责移除。

| 用法 | 调用入口 | 示例输入 | 可观察结果 | 失败边界 |
| --- | --- | --- | --- | --- |
| 单元素绑定 | `attachSound(button, "success")` | 按钮与事件名 | 点击时播放，返回解绑函数 | 解析失败或 Promise 拒绝走 `onError` |
| 属性委托 | `bindSounds(document)` | `<button data-pipiu-sound="pop">` | 点击时按属性播放 | 缺少 ID、目标不匹配时忽略 |
| 自定义事件 | `bindSounds(root, { events: ["pointerenter"] })` | 事件数组与属性 | 只监听指定事件 | 白名单不匹配时忽略 |
| 注入引擎 | `config.engine` | 隔离的 `createPipiu()` | 使用调用方指定的引擎 | 引擎错误由 `onError` 接收 |

```ts
// 节选：packages/core/src/dom.ts 中的 attachSound
// 注释为讲解补充
export function attachSound(
  target: EventTarget,
  sound: SoundId | SoundModule,
  config: AttachSoundOptions = {},
): () => void {
  const eventName = config.event ?? "click"
  const useSpatial = config.spatialFromEvent ?? true
  const listener = (event: Event) => {
    // 事件坐标转成空间参数，显式 spatial:false 时保持原样
    const merged = mergeSpatialOptions(config.options, event, useSpatial)
    try {
      const promise =
        typeof sound === "string"
          ? config.engine
            ? config.engine.play(sound, merged)
            : sharedRuntime.playResolved(resolve(sound, merged))
          : sound.play(merged)
      // 同步抛错与异步拒绝都交给同一个错误回调
      void promise.then(
        (result) => config.onPlay?.(result, event),
        (error) => config.onError?.(error, event),
      )
    } catch (error) {
      config.onError?.(error, event)
    }
  }
  target.addEventListener(eventName, listener, config.passive ? { passive: true } : undefined)
  return () => target.removeEventListener(eventName, listener)
}
```

**设计与实践**

| 项目 | 结论 |
| --- | --- |
| 核心设计 | 用浏览器原生事件与委托提供最小接入面，框架与站点策略不必进入 core |
| 不变量 | 解绑函数必须移除同一个监听器；属性值先校验再传入；默认复用共享运行时 |
| 防住的故障 | 监听器泄漏、重复绑定、非法属性进入音频图、无框架项目被迫引入 React |
| 可迁移实践 | 适合静态站点与渐进增强；代价是属性协议需要文档化，复杂状态仍应交给框架适配层；只有一两个按钮时直接监听最简单；最小契约是“声明式入口 + 返回解绑 + 错误回调” |
| 边界测试 | 绑定后先解绑再派发事件，用注入引擎计数确认没有播放；把 `data-pipiu-pitch` 改成 `"abc"` 会忽略该属性，改成 `9` 则由核心抛错并触发 `onError` |

**子系统 D 设计与实践**

| 项目 | 结论 |
| --- | --- |
| 分工 | DOM 助手管原生事件与属性，React store 管试听/提示音所有权，SSR 适配器管水合与停音，站点层管语义与冷却 |
| 共同保证 | 主任务优先于辅助反馈；水合与路由变化不制造幽灵声音；媒体与音效互斥 |
| 设计理念 | 把“产品是否需要这个声音”留在产品层，把“声音能否安全播放”留在引擎层 |
| 可迁移实践 | 适用：通知、微交互、引导反馈；代价是两套状态与一组时间阈值；更简替代是所有反馈走同一队列；最小契约是主任务可以抢占辅助任务，且旧任务有明确终态 |
| 边界测试 | 用假时钟推进 45ms、165ms、240ms、380ms 四个阈值，检查边界前拒绝、边界后允许；在媒体播放中调用 `playCue()` 应返回且不创建声部 |

## 核心运行链路

```mermaid
sequenceDiagram
  accTitle: 试听请求如何进入 ended 状态
  participant N0 as "页面"
  participant N1 as "store"
  participant N2 as "核心运行时"
  participant N3 as "调度器"
  participant N4 as "finished Promise"
  participant N5 as "preview"
  N0 ->> N1 : 调用 usePipiu().play
  N1 ->> N2 : 提交请求
  N2 ->> N3 : 手势内解锁上下文裁剪旧声部并交出配方
  N3 ->> N4 : 声音结束后解析
  N4 ->> N1 : 解析后触发
  N1 ->> N5 : 推回 ended
```

继续使用音效库试听这个例子：页面调用 `usePipiu().play`，store 把请求交给核心运行时，运行时在用户手势内解锁上下文、裁剪旧声部并把配方交给调度器。声音真正结束后，`finished` Promise 解析，store 再把 `preview` 推回 `ended`。

### 成功路径：从点击到声音结束

```mermaid
sequenceDiagram
  accTitle: 一次音效库试听从点击到声音结束
  actor U as 用户
  participant P as 音效库试听
  participant S as React 状态与桥接
  participant R as 播放运行时
  participant C as 上下文生命周期
  participant G as 合成与调度
  participant A as 空间舞台
  participant W as AudioContext
  U->>P: 点击 Play
  P->>S: play(id, spatial)
  S->>S: request 递增并停提示音
  S->>R: engine.play()
  R->>C: initialize()
  C->>W: 手势内创建或恢复
  W-->>C: running
  C-->>R: ready
  R->>R: 核对 generation
  R->>G: startPlayback()
  G->>A: 建立空间舞台
  A-->>G: 输入节点
  G->>W: 调度声源与节点
  R-->>S: started 与句柄
  S-->>P: preview 切到 playing
  W-->>G: onended
  G-->>S: finished 解析
  S-->>P: preview 切到 ended
```

这条链路有五个提交点：上下文变为 `ready`；句柄登记进 `voices`；节点图接到主增益；store 发布 `playing`；结束后移除句柄并解析 `finished`。只有建图真正产生声音，前两个提交点在为它建立合法性。

| 阶段 | 提交点 | 所有者 | 可观察结果 |
| --- | --- | --- | --- |
| 解锁 | `hasRun=true`、`ready` | 生命周期 | 首次点击后声音不再被策略拦截 |
| 去重 | `request === generation` | 运行时 | 等待解锁期间发生的 `stopAll` 会使旧请求取消 |
| 建图 | `voices.set(started, id)` | 运行时 | 活动声部数加一，主增益重新分摊 |
| UI 状态 | `preview.state` | React store | 图标、波形与按钮标签切换到播放态 |
| 结束 | `finish("ended")` | Playback | 句柄从映射移除，`finished` 解析为 `ended` |

```ts
// 节选：packages/react/src/store.ts 中的 play
// 注释为讲解补充
async play(id: SoundId, options?: SoundOptions) {
  muteSeq++
  const current = ++request // 新试听的序号
  active = undefined
  stopUi()
  if (snapshot.configuration.muted || snapshot.configuration.volume === 0) {
    // 静音时也推进请求，让正在等待的旧试听失效，节选省略发布逻辑
    return { status: "muted" } satisfies PlayResult
  }
  const set = (state: Preview["state"], clock?: Playback) => {
    if (current === request) // 旧试听不能覆盖新试听的界面
      publish({ preview: { id, request: current, state, clock } })
  }
  engine.stopAll()
  try {
    const pending = engine.play(id, options)
    set("starting") // 必须先进入 starting，再等待异步解锁
    const result = await pending
    if (current !== request) {
      if (result.status === "started") result.playback.stop()
      return { status: "cancelled" } satisfies PlayResult
    }
    if (result.status === "started") {
      unlocked = true
      active = result.playback
      set("playing", active)
      void active.finished.then((reason) => {
        if (current !== request) return
        active = undefined
        set(reason)
      })
    } else set(result.status)
    return result
  } catch (error) {
    set("failed")
    throw error
  }
}
```

### 失败与恢复：自动播放被拦截

```mermaid
sequenceDiagram
  accTitle: 自动播放被拦截后的两条恢复路径
  actor U as 用户
  participant R as 播放运行时
  participant C as 上下文生命周期
  participant W as AudioContext
  U->>R: 手势外 play
  R->>C: initialize()
  C->>W: resume 挂起
  alt 看门狗内再次手势
    U->>R: 手势内 play
    R->>C: initialize 复用 pending
    C->>W: 再次 resume
    W-->>C: running
    C-->>R: ready
    R-->>U: started
  else 看门狗先到
    C-->>R: blocked
    R-->>U: blocked
    U->>R: 后续手势 play
    R->>C: initialize()
    C->>W: 手势内 resume
    W-->>C: running
    C-->>R: ready
    R-->>U: started
  end
```

`startUnlock()` 会在 `resume()` 之前先挂上 1200ms 看门狗，因此即使浏览器的 `resume()` Promise 永不返回，调用方也能在有限时间内拿到 `blocked`。旧 Promise 之后即使拒绝，也会被提前挂上的拒绝处理器吞掉，不会产生未处理拒绝。

用户下一次可信手势到来时，`initialize()` 若看到同一个 `pending`，会复用它并再次 `resume()`；`statechange` 或 Promise 成功都会结算为 `ready`。页面隐藏或上下文关闭时，`detach()` 中断旧声、移除监听器并结算等待者，恢复时不补播。

```ts
// 节选：packages/core/src/engine/context.ts 中的 armTimeout
// 注释为讲解补充
function armTimeout(device: Output) {
  clearPendingTimer() // 先清掉旧计时器，避免同一等待被结算两次
  pendingTimer = setTimeout(() => {
    pendingTimer = undefined
    // 超时后若上下文已经运行则放行，否则以 blocked 结算共享 Promise
    settlePending?.(running(device.ctx) ? "ready" : "blocked")
  }, UNLOCK_TIMEOUT_MS)
}
```

### 句柄状态：暂停恢复与终止

```mermaid
stateDiagram-v2
  accTitle: 一个播放句柄从创建到终止的状态
  [*] --> 播放中
  播放中 --> 已暂停: pause
  已暂停 --> 恢复中: resume
  恢复中 --> 播放中: 上下文可用
  恢复中 --> 中止态: 上下文中断
  恢复中 --> 失败态: 离线渲染失败
  播放中 --> 结束态: 自然播完
  播放中 --> 中止态: 停止或替换
  已暂停 --> 结束态: 已到末尾
  结束态 --> [*]
  中止态 --> [*]
  失败态 --> [*]
```

| 状态 | 触发条件 | 表现或约束 | 可执行操作 |
| --- | --- | --- | --- |
| 播放中 | `startPlayback()` 建图成功 | `position` 随音频时钟增长，声部在 `voices` 中 | `pause()`、`stop()`、`replay()` |
| 已暂停 | 运行中的句柄调用 `pause()` | 实时声源停止，记录音频时钟偏移；缺少 `OfflineAudioContext` 时返回 `unavailable` 并继续播放 | `resume()`、`stop()` |
| 恢复中 | 暂停后调用 `resume()` | 首次恢复会用 `OfflineAudioContext` 渲染缓冲，再以偏移启动 | 等待；调用 `stop()` 会取消 |
| 结束态 | 最后一层 `onended` | `finished="ended"`，`position` 封顶到时长 | 仅 `replay()` 或重新 `play` |
| 中止态 | `stop`、替换、静音、中断、销毁 | `finished` 为对应原因，节点被释放；不会自动恢复 | 重新 `play()` |
| 失败态 | 恢复时离线渲染或建图异常 | `finished="failed"`，已创建节点被清理 | 重新 `play()` |
| 未创建 | 解锁超时或 `blocked` | 不产生 `Playback`，调用方只收到 `blocked` | 在可信手势内重新 `play()` |

```ts
// 节选：packages/core/src/engine/playback.ts 中的 finish
// 注释为讲解补充
function finish(reason: Completion) {
  if (!device) return // 终态只结算一次
  offset = reason === "ended" ? duration : position()
  if (reason !== "ended") live?.stop() // 非自然结束先停声源
  live = undefined
  buffer = undefined
  device = undefined
  state = reason
  remove() // 立即让运行时从 voices 中释放所有权
  settle(reason) // 所有等待 finished 的调用方只解析一次
}
```

暂停并不保留振荡器相位，而是停掉实时节点并记下偏移；首次恢复把整条配方离线渲染成缓冲，再从偏移处播放。这样恢复结果与实时调度一致，代价是第一次恢复有渲染延迟。`replay()` 会用原始已校验快照重新走一遍 `playResolved()`，因此会使用当前监听设置并生成新句柄。

## 关键机制与设计取舍

### 机制：配方即单一事实源

读图目标：看清同一份 `Recipe` 如何同时驱动实时与离线，而不复制两套音色代码。

```mermaid
flowchart TD
  accTitle: 同一份配方如何驱动实时与离线两条路径
  A([Definition 与 Settings]):::entry --> B[[resolveDefinition]]:::core
  B --> C[(Recipe)]:::store
  C --> D[[schedule 建图]]:::core
  D --> E{播放方式}:::core
  E -->|实时| F[空间舞台输出]:::ok
  E -->|离线| G[离线上下文]:::ok
  G --> H[WAV PCM 编码]:::ok
```

关键不在于少写代码，而在于让预览与导出不可能漂移：频率、噪声种子、包络与轨迹只存在于 `Definition`；`resolveDefinition()` 产出的 `Recipe` 是唯一中间表示；`schedule()` 只依赖 `BaseAudioContext`。

实时路径增加主增益与淡入淡出，离线路径增加 `OfflineAudioContext` 与 PCM 编码，两者在调度器处汇合。

```ts
// 节选：packages/core/src/engine/definition.ts 中的 validate
// 注释为讲解补充
export function validate(sound: Definition) {
  if (!/^[a-z][a-z0-9-]*$/.test(sound.id) ||
      ![sound.id, sound.name, sound.description, sound.category, ...sound.tags]
        .every((s) => typeof s === "string" && s.trim()) ||
      !Array.isArray(sound.tags) || !sound.tags.length)
    throw new TypeError("Invalid sound metadata")
  settings(sound.defaults, sound.defaults)
  range("layer count", sound.layers.length, 1, 10) // 文档写 1-8，源码实际为 1-10
  let sum = 0
  let end = 0
  for (const layer of sound.layers) {
    range("start", layer.start, 0, 1)
    range("length", layer.length, 0.03, 1)
    range("end", layer.start + layer.length, 0, 1)
    sum += layer.level
    end = Math.max(end, layer.start + layer.length)
  }
  // 最后必须正好覆盖一个音符周期，总增益不得叠加到削波
  if (end !== 1) throw new RangeError("The last note must reach the requested duration")
  range("combined level", sum, 0.001, 0.75)
}
```

| 项目 | 结论 |
| --- | --- |
| 适用条件 | 声音可完全由有限参数描述 |
| 代价 | 每加一种合成能力都要扩展 schema 并补校验 |
| 更简替代 | 几个固定录音直接用 `AudioBufferSourceNode` |
| 最小契约 | 定义注册后只读、注册期校验、实时与离线共用建图函数 |
| 边界测试 | 同一配方渲染两次比较字节；改错一层的 `start + length`，注册期即失败 |

### 机制：手势内的上下文解锁与恢复

读图目标：看并发调用如何共享一个 pending Promise，并被后来的可信手势重新驱动。

```mermaid
sequenceDiagram
  accTitle: 并发 play 如何共享一次解锁并被新手势唤醒
  participant A as 首次请求
  participant B as 再次请求
  participant L as 上下文生命周期
  participant W as AudioContext
  A->>L: initialize()
  L->>W: resume 挂起
  B->>L: initialize()
  L-->>B: 复用 pending
  Note over L: 若尚未由手势驱动
  L->>W: 再次 resume 并重置看门狗
  W-->>L: running
  L-->>A: ready
  L-->>B: ready
```

源码用四个变量表达协议：`pending` 共享等待、`pendingActivated` 记录手势驱动、`pendingTimer` 是 1.2 秒看门狗、`settlePending` 负责显式结算。

这避免多个 `play()` 各建一个上下文，也避免某个 `resume()` 卡住后页面永久静默。恢复监听器只在上下文存在时绑定，`detach()` 会移除。

```ts
// 节选：packages/core/src/engine/context.ts 中的 startUnlock
// 注释为讲解补充
function startUnlock(device: Output, activated: boolean): Promise<Initialization> {
  pendingActivated = activated
  let finish!: (result: Initialization) => void
  const attempt = new Promise<Initialization>((resolve) => {
    let settled = false
    finish = (result: Initialization) => {
      if (settled) return // 超时、statechange 与 resume 只会结算一次
      settled = true
      clearPendingTimer()
      if (settlePending === finish) settlePending = undefined
      if (device === current) {
        pending = undefined
        pendingActivated = false
      }
      resolve(disposed ? "disposed" : device === current ? result : "failed")
    }
  })
  // 先挂 pending 再调用 resume，防止同步 statechange 留下旧的等待
  pending = attempt
  settlePending = finish
  armTimeout(device)
  const resumed = safeResume(device.ctx)
  if (!resumed) {
    if (running(device.ctx)) {
      hasRun = true
      finish("ready")
    }
    return attempt
  }
  resumed.then(
    () => {
      if (running(device.ctx)) {
        hasRun = true
        finish("ready")
      } else finish("blocked")
    },
    () => finish("blocked"),
  )
  return attempt
}
```

| 维度 | 结论 |
| --- | --- |
| 源码事实 | 超时返回 `blocked`，迟到拒绝被吞掉；文档与测试都明确恢复时不重放旧声音 |
| 设计推断 | 把浏览器策略变成可恢复的普通结果，而不是让调用方处理异常 |
| 代价 | 最坏情况下调用方要等 1.2 秒才知道被拦截；若播放都来自按钮，可简化为一次 `resume()` |
| 最小契约 | 单飞解锁、超时结算、销毁可取消 |
| 边界测试 | `resume()` 永不 resolve，约 1.2 秒后返回 `blocked`；随后手势内调用应变成 `started` |

### 机制：代际取消与有界声部

读图目标：看清旧请求在 `stopAll` 之后为什么不能继续建图，以及新声部如何裁剪旧声部。

```mermaid
flowchart TD
  accTitle: 代际检查如何阻止迟到的请求创建声音
  A{已释放或手势失效}:::core
  A -->|是| X([disposed 或 blocked]):::danger
  A -->|否| B{request 等于 generation}:::core
  B -->|否| Y([cancelled 不建图]):::warn
  B -->|是| C{上下文 running}:::core
  C -->|否| Z([blocked]):::warn
  C -->|是| D[裁剪旧声部]:::core
  D --> E([startPlayback]):::ok
```

`generation` 是取消令牌，`request` 是调用时拍下的值。`stopAll()` 递增 `generation` 并结束当前声部；旧请求醒来先比较两者，不相等就返回 `cancelled`。`trim()` 管全局上限，`trimSame()` 管单音效上限，都按 `Map` 插入顺序替换最旧声部。

```ts
// 节选：packages/core/src/engine/runtime.ts 中的 stopAll、trim 与 trimSame
// 注释为讲解补充
function stopAll(reason: Completion) {
  generation++ // 让所有尚未建图的请求失效
  for (const voice of voices.keys()) voice.finish(reason)
}
function trim(limit: number) {
  for (const voice of voices.keys()) {
    if (voices.size <= limit) break
    voice.finish("replaced")
  }
}
function trimSame(id: string, limit: number) {
  let count = 0
  for (const voiceId of voices.values()) if (voiceId === id) count++
  for (const [voice, voiceId] of voices) {
    if (count <= limit) break
    if (voiceId === id) {
      voice.finish("replaced")
      count--
    }
  }
}
```

| 维度 | 结论 |
| --- | --- |
| 解决的问题 | 异步解锁与并发触发的竞态，不是音质问题 |
| 代价 | 每个请求唤醒后都要重查状态 |
| 更简替代 | 播放同步完成时不需要代际计数 |
| 最小契约 | 取消令牌在 await 前拍摄、提交前比较、停止时递增 |
| 边界测试 | 解锁挂起时发两次 `play`，再 `stopAll` 并让 Promise 成功；两次都应返回 `cancelled` |

### 机制：空间能力的逐级降级

读图目标：看 HRTF、立体声与矩阵三条路径如何在建图失败时逐级接手。

```mermaid
flowchart TD
  accTitle: 空间舞台在能力缺失时逐级降级
  H([空间配方]):::entry --> A{HRTF 建图成功}:::core
  A -->|是| B([PannerNode HRTF]):::ok
  A -->|否| C{立体声建图成功}:::core
  C -->|是| D([StereoPanner]):::ok
  C -->|否| E{矩阵建图成功}:::core
  E -->|是| F([等功率矩阵]):::ok
  E -->|否| G([单声道距离增益]):::warn
```

降级不只检查 `typeof createPanner`，而是实际建图：`panningModel`、声道数、位置自动化或连接都可能失败。每级用独立 `branchNodes` 记录节点，异常时逐个断开再进入下一级；即使没有立体声或合并节点，仍有单声道距离增益。

```ts
// 节选：packages/core/src/engine/spatial.ts 中的 HRTF 分支
// 注释为讲解补充
if (spatial.mode === "hrtf") {
  const branchNodes: AudioNode[] = []
  try {
    if (typeof ctx.createPanner === "function") {
      const compensation = ctx.createGain()
      const panner = ctx.createPanner()
      branchNodes.push(compensation, panner)
      panner.panningModel = "HRTF"
      panner.distanceModel = "inverse"
      panner.refDistance = 0.85
      panner.maxDistance = 12
      panner.rolloffFactor = 0.65
      for (let idx = 0; idx < points.length; idx++) {
        const pt = points[idx]!
        const time = at + pt.t * duration
        const comp = 1.65 + 0.38 * Math.min(1, pt.ed * 1.4)
        automateValue(compensation.gain, comp, time, idx === 0)
        automateValue(panner.positionX, pt.px, time, idx === 0)
        automateValue(panner.positionY, pt.py, time, idx === 0)
        automateValue(panner.positionZ, pt.pz, time, idx === 0)
      }
      elevationHigh.connect(compensation)
      compensation.connect(panner)
      panner.connect(destination)
      stageNodes.push(...branchNodes)
      return { input: airFilter, nodes: stageNodes, mode: "hrtf" as const }
    }
  } catch {
    disconnectAll(branchNodes) // 清理半成品后继续走立体声分支
  }
}
```

| 维度 | 结论 |
| --- | --- |
| 源码事实 | HRTF 分支只有真实建图成功后才返回；降级后仍是双声道，但信息量减少 |
| 设计推断 | 优先保证始终有声音，而不是始终最精确 |
| 适用边界 | 适合耳机提示音与轻量空间反馈；严格要求双耳定位时，应把 HRTF 失败视为显式错误 |
| 最小契约 | 每条分支记录自己的节点，失败可完整回收 |
| 边界测试 | `createPanner` 返回的对象在设置位置时抛错，预期不留孤儿节点并改用 `StereoPannerNode` |

## 实践建议与设计启示

### 最小接入：先接适配层，再按需下探核心

```text
宿主应用最小接入：
1. 根组件          挂载 PipiuProvider
2. 交互组件        useSound 或 SoundButton
3. 全局策略        useUiSound 可选，由宿主自定义
本仓库参考位置：
apps/web/app/layout.tsx             挂载 Providers
apps/web/components/providers.tsx   媒体互斥桥接
```

```mermaid
flowchart TD
  accTitle: Pipiu 的构建产物与浏览器运行边界
  subgraph BUILD[构建与分发]
    P([安装 @pipiu/react]):::entry
    R[静态站点与包产物]:::store
    CDN[CDN 或 npm 源]:::external
  end
  subgraph RUN[浏览器运行时]
    A[PipiuProvider]:::core
    G[用户手势]:::entry
    C[(AudioContext)]:::external
    O([局部音效输出]):::ok
  end
  P --> A
  P --> R
  R --> CDN
  A --> G
  G --> C
  C --> O
```

```bash
npm install @pipiu/core @pipiu/react
# 如果使用 Next.js 适配器：
# npm install @pipiu/next
```

```tsx
// 最小接入示例：基于 packages/react/README.md 的用法整理
// 注释为讲解补充
import { PipiuProvider, SoundButton, usePipiuControls } from "@pipiu/react"

function MuteButton() {
  const { muted, toggleMute } = usePipiuControls()
  return <button type="button" onClick={toggleMute}>{muted ? "Unmute" : "Mute"}</button>
}

export function App() {
  return (
    <PipiuProvider defaults={{ volume: 0.45, spatial: true }}>
      {/* 按钮自己处理点击、指针定位与播放状态，业务代码不直接创建 AudioContext */}
      <SoundButton sound="success">Save changes</SoundButton>
      <MuteButton />
    </PipiuProvider>
  )
}
```

部署时没有服务端音频进程：npm 包被打进浏览器产物，静态 `out` 发到 CDN 即可，部署环境不需要音频设备。SSR 首屏只能输出静默配置；严格 CSP 下要确认打包器没有注入外部媒体路径，仓库音频包本身不加载远程素材。

::success[回归测试可以在 Node 中用假 Web Audio 环境验证解锁、裁剪与恢复，不必依赖真实扬声器]

### 选型：先看素材来源与编排复杂度

```mermaid
flowchart TD
  accTitle: 何时选择 Pipiu 而不是通用音频库
  A{主要目标}:::core
  A -->|UI音效| B{素材来源}:::core
  A -->|音乐编排| H([Tone.js]):::warn
  B -->|程序化| C{需要三维定位}:::core
  B -->|现成录音| D([Howler.js]):::warn
  C -->|是| E([Pipiu 空间音效]):::ok
  C -->|否| F([Pipiu 轻量提示音]):::ok
```

Pipiu 适合短促、可参数化、试听与导出一致的 UI 音效；Tone.js 偏交互音乐与效果链；Howler.js 偏素材播放与跨浏览器回退。同一页面建议只让一个引擎拥有主增益，否则静音与设备抢占会失控；只播一段固定提示音时，`new Audio()` 或单个缓冲更简单。

### 排障：按 `play()` 的返回状态分流

```mermaid
flowchart TD
  accTitle: 听不到声音时按返回状态排查
  A([听不到声音]):::entry --> B{play 返回值}:::core
  B -->|被拦截| C[手势或恢复失败]:::warn
  B -->|已静音| D[静音或音量为零]:::warn
  B -->|失败| E[频段或建图异常]:::warn
  B -->|已启动| F{界面为 playing}:::core
  F -->|否| G[被替换或中断]:::warn
  F -->|是| H[检查设备与音量]:::warn
```

| 症状 | 首要检查 | 下一步 |
| --- | --- | --- |
| `blocked` | 调用是否在 click、keydown、pointerdown 等可信手势内 | 检查 `navigator.userActivation` 与页面是否在 iframe 中；连续点击后观察 1.2 秒看门狗是否结算 |
| `muted` | 全局 `muted` 与 `volume === 0` | 读取 `pipiu.configuration`；确认静音开关没有被站点偏好覆盖 |
| `failed` | 频率是否越过 `sampleRate / 2`，或节点构造异常 | 降低 `pitch`，检查 `spatial` 选项；查看 `dispose` 后是否仍调用 `play` |
| `started` 但听不见 | 是否被下一次播放替换，或系统输出设备静音 | 读取句柄 `state` 与 `finished`；在 `overlap: false` 下避免连点；检查系统音量与蓝牙路由 |
| 暂停后不恢复 | 浏览器是否支持 `OfflineAudioContext` | `pause()` 返回 `unavailable` 时说明只支持实时；`resume()` 失败会进入 `failed` |

### 迁移对照：哪些设计值得带走

| 原项目约束 | 可保留原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 浏览器自动播放策略与 SSR | 懒创建、共享 pending、销毁可结算 | 若调用永远在按钮内，可去掉手势探测；若资源是麦克风，错误类型要换成权限错误 | 手势外调用返回 `blocked` 且不分配资源；销毁后等待者立即结束 |
| 实时试听与离线 WAV 必须一致 | 用同一只读配方与同一建图函数 | 离线环境换成 Node 的 Web Audio 实现时，要替换 `OfflineAudioContext` 与编码器 | 同一配置渲染两次比较字节；实时与导出时长一致 |
| 快速交互导致声部叠加 | 中心表持有声部，用代际令牌取消旧请求 | 长任务可把“声部上限”换成队列并发；需要按优先级淘汰时调整裁剪策略 | 挂起解锁后并发请求，再 `stopAll`，旧请求全部取消 |
| 音效库试听不能被提示音打断 | 主任务优先，辅助任务可被取消 | 若提示音本身承载关键信息，应改为可重试队列而不是直接丢弃 | 试听 `starting` 时触发提示音，返回取消且无新声部 |
| 设备能力差异导致 HRTF 不可用 | 每条分支独立建图、失败可回收、逐级降级 | 若空间定位是核心功能，应把降级暴露为 UI 状态，而不是静默处理 | 模拟 `createPanner` 失败，仍能播放且没有孤儿节点 |
| 页面有多个框架入口 | core 不依赖框架，适配层只做状态桥接 | 新增框架时只实现“状态订阅 + 手势入口 + 路由停音”，不要复制引擎 | 在 Node 中导入适配层不访问 `window`；卸载后监听器归零 |

仓库没有给出跨浏览器延迟、内存占用或不同设备上的声学基准，材料未说明这些指标；现有测试集中在失败路径、节点回收与并发语义。对大多数接入方，优先验证“不会静默失败、不会泄漏节点、不会互相打断”比验证某个毫秒数更有价值。

## 参考来源

### 相关高星 GitHub 仓库

- [Tone.js](https://github.com/Tonejs/Tone.js)：对照交互音乐的传输、合成器与效果链设计，理解为什么 UI 音效引擎不引入完整 DAW 抽象。
- [howler.js](https://github.com/goldfire/howler.js)：对照素材播放、HTML5 Audio 回退与跨浏览器封装的取舍，判断何时不应自己写空间音频。
- [audiojs/web-audio-api](https://github.com/audiojs/web-audio-api)：在 Node 中提供 `OfflineAudioContext`，可用于理解无头音频渲染与 CI 测试的边界。

### 相关深度文章与官方资料

- [MDN: Web Audio API best practices](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API/Best_practices)：解释自动播放策略、用户手势解锁与 `AudioParam` 调度，对应本文的上下文生命周期。
- [MDN: PannerNode](https://developer.mozilla.org/en-US/docs/Web/API/PannerNode)：核对 HRTF、三维坐标、距离模型与双声道输出，对应本文的空间降级链。
- [W3C Web Audio API 规范](https://webaudio.github.io/web-audio-api/)：核对 `PannerNode`、`AudioContext` 与离线渲染的规范行为。
- [React: useSyncExternalStore](https://react.dev/reference/react/useSyncExternalStore)：解释外部 store 的订阅、不可变快照与服务端快照要求，对应本文的 React 适配层。
