---
slug: notesprout-browser-music-runtime
title: 音芽 NoteSprout 源码导读：浏览器演奏室的双时钟、状态机与本地曲库
summary: 从一次真实的导入与跟谱练习出发，拆解 NoteSprout 如何用 React 状态机、Web Audio 预调度、Worker 分析与 IndexedDB 事务，在纯前端完成谱面编译、演奏发声、练习判定和本地曲库。
topics:
- open-source
tags:
- react
- typescript
- architecture
- web-audio-api
- sheet-music
language: zh
status: published
access: free
published_at: 2026-12-26T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/a244885878/note-sprout
  references: []
  generated_at: 2026-12-26T08:29:57.066Z
---

# 音芽 NoteSprout 源码导读：浏览器演奏室的双时钟、状态机与本地曲库

## 核心结论

- NoteSprout 的核心并非“把乐谱画出来”，而是三条可分别验证的契约：**谱面编译**把外部曲谱压成可查询的时间线，**演奏状态机**决定谁在何时推进，**音频调度**把谱位映射到 `AudioContext.currentTime`。
- ==只有音频时钟决定声音何时响起==。React 重绘、`requestAnimationFrame` 和定时器只负责补排后续事件与更新画面，不能直接决定音符时刻。
- 状态机与音频引擎是分开的：`apps/desktop/src/piano/session.ts` 是纯函数，`createPlayback` 只依赖 `{ currentTime, play }`，因此测试可以注入假时钟，覆盖暂停、变速和邻音容差。
- 本地优先：导入先查重，再分析，最后在单个 IndexedDB 事务里按 `revision` 提交；可选复核失败时保留基础谱，用户取消则不写入。代价是首次分轨约 190 MB 模型资源、复杂声部可能误识别，曲库也按站点隔离。

## 背景

音芽 NoteSprout 是一间开源的多乐器演奏室：21 种音色、88 键琴面、五线谱与简谱切换、示范/跟谱练习/正式演奏，以及把本地音频转成练习谱的转谱工具。当前发布形态是纯静态 Web，没有账号、后端或上传路径；Electron 与 Flutter 客户端仍是仓库里的规划。

这决定了它必须把浏览器当成运行时，而不是展示层。下表列出几条硬约束，以及源码对应的设计响应。

| 约束 | 设计响应 | 关键位置 |
| --- | --- | --- |
| 浏览器要求用户手势后才能发声 | 首次点击或按键时创建并恢复 `AudioContext` | `piano/usePiano.ts` 的 `enable` |
| 画面卡顿不能拖慢节奏 | 用音频时钟预排，`rAF` 只补充事件 | `piano/playback.ts` 的 `schedule` |
| 音频、歌词和曲谱不能上传 | 全部在本机解码、分析和保存 | `transcribe/`、`collection/cache.ts` |
| 分轨模型大、耗时 | Worker + Transferable + 超时终止 | `transcribe/separate.ts`、`importer/runEnhancement.ts` |
| 浏览器存储会被清理或按源隔离 | 曲库与音频都进 IndexedDB，并明确提示备份 | `collection/cache.ts` |

## 深入分析

以下从系统全景开始，先看职责如何划分，再沿一次真实练习和一次真实导入追到结果。

## 系统全景

```mermaid
flowchart TD
  accTitle: 离线跟谱练习如何推进
  N0["家长"]
  N1["我的曲库"]
  N2["八音盒"]
  N3["钢琴"]
  N4["谱位"]
  N0 -->|"拖入 MP3"| N1
  N1 -->|"播放示范"| N2
  N2 -->|"切换钢琴慢速跟谱"| N3
  N3 -->|"弹错不推进谱位"| N4
```

周六下午，家长把一首三分钟的 MP3 拖进“我的曲库”，孩子先用八音盒听示范，再切钢琴慢速跟谱练习。设备离线，音频不能上传，琴键声不能等 React 重绘，练习时弹错也不能推进谱位。

```mermaid
flowchart TD
  accTitle: 音芽在浏览器内的子系统与依赖边界
  subgraph Web[浏览器主线程]
    UI[演奏与曲库界面]:::entry
    SESSION[演奏状态机]:::core
    SCORE[谱面编译与乐理]:::core
    AUDIO[Web Audio 调度]:::core
  end
  subgraph Worker[分析线程]
    WORKER[分轨与识谱]:::async
  end
  subgraph Store[本机存储]
    IDB[(本机曲库)]:::store
  end
  subgraph Assets[静态资源]
    MODEL[模型与采样]:::external
  end
  UI -->|按键| SESSION
  SCORE -->|目标音| SESSION
  SESSION -->|调度| AUDIO
  UI -->|导入| WORKER
  WORKER -->|返回谱面| UI
  UI -->|编译| SCORE
  UI -->|读写| IDB
  AUDIO -->|取采样| MODEL
```

图中的箭头表示调用或数据依赖，不表示部署调用。主线程内的四个组件共享事件循环，却拥有不同的时间尺度；分析线程只通过消息传回谱面，不碰音频节点；IndexedDB 是唯一跨会话保留的存储。

| 子系统 | 组件 | 主要功能 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 交互 | A1 入口与装配 | 组合 Provider、持有音频上下文与当前曲目 | 浏览器页面 | 按键/触屏 → 会话与声音 | `usePiano` 内的 refs 与 state | `src/main.tsx`、`src/App.tsx`、`piano/usePiano.ts` |
| 交互 | A2 谱面与记谱 | 编译曲谱、移调、音区折叠、五线谱/简谱渲染 | `App`、`usePiano` | 曲谱源 → `ScoreData` 与可见谱面 | 派生数据，不保存播放状态 | `library/score.ts`、`score/MusicStand.tsx`、`score/Score.tsx` |
| 交互 | A3 演奏状态机 | 练习判定、走谱位置、暂停与中断 | `useSession` | `Session` + 输入 → 新 `Session` | `Session` 联合类型 | `piano/session.ts` |
| 音频 | B1 音频调度 | 按音频时钟预排、暂停、变速、续播 | `useSession` | `ScoreData` + 时钟 → 音源与进度 | `anchor`、`elapsed`、`voices` | `piano/playback.ts`、`piano/useSession.ts` |
| 音频 | B2 音色与发声 | 采样加载、包络、延音、伴奏声部 | `usePiano`、`createPlayback` | MIDI 与力度 → 音频输出 | `AudioContext`、`dampers`、`scheduled` | `piano/sound.ts`、`piano/instrument.ts`、`band/transport.ts` |
| 曲库 | C1 本地曲库 | 查重、保存、删除、跨标签页同步 | `ImportForm`、`LibraryDialog` | 文件/定义 → `Song` 与 IndexedDB 记录 | `Saved` 记录与 `revision` | `collection/Collection.tsx`、`collection/cache.ts`、`collection/duplicate.ts` |
| 曲库 | C2 分析与复核 | 分轨、识谱、可选人声复核 | `readAudio`、`reviewImport` | 音频 PCM → 谱面与伴奏 | Worker、`AbortController` | `transcribe/separate.ts`、`transcribe/vocal.worker.ts`、`importer/reviewImport.ts` |

三条边界按变化频率和失败后果划分，而不是按页面划分。把界面与状态合并，会让一次重绘参与按键判定；把状态与音频合并，会让状态测试依赖真实音频设备；把分析放回主线程，会阻塞发声与渲染；把大文件塞进曲谱记录，会让打开曲库时读取整首音频。

| 边界 | 隔离的约束 | 合并后的典型故障 |
| --- | --- | --- |
| 界面 ↔ 状态机 | 渲染是幂等的，输入是瞬时的 | 按键到达时正在重渲染，状态更新被延后或覆盖 |
| 状态机 ↔ 音频 | 判定是纯函数，发声依赖设备时钟 | 无法用假时钟测试，暂停/变速与 UI 帧率耦合 |
| 主线程 ↔ Worker | 模型推理是长任务，音频要求低延迟 | 分轨时界面冻结，预排窗口被主线程阻塞 |
| 内存 ↔ IndexedDB | 运行态可丢，持久化必须原子 | 保存失败留下半首曲子，或打开曲库加载大文件 |

::principle[边界按变化频率和失败后果划分，不按页面或文件类型划分] 这样每个边界都能独立测试，也能在失败时把影响限制在局部。

## 核心组件逐一拆解

先看类型关系。图把真实类型与模块依赖放在一起，`ImportFlow` 没有画成虚构类；它由 `inspectImport`、`reviewImport`、`commit` 三个函数组成，因此不在这张类型图里。

```mermaid
classDiagram
  accTitle: 谱面、会话与曲库之间的类型关系
  class Song {
    title
    solo
    vocal
    backing
  }
  class ScoreData {
    notes
    eighth
    demo
    precise
  }
  class Session {
    mode
    index
    heldBy
    countIn
  }
  class Saved {
    id
    revision
    raw
    aligned
  }
  class Definition {
    format
    title
    author
  }
  class CollectionModel {
    add()
    saveWords()
    remove()
  }
  class Playback {
    performanceTarget()
    pause()
    resume()
  }
  class Expression {
    step
    cents
    levels
  }
  Song *-- ScoreData : solo/vocal
  ScoreData ..> Expression : demo
  Saved ..> Definition : data
  CollectionModel ..> Saved : 读写
  CollectionModel ..> Definition : add
  Playback ..> ScoreData : 时间线
  Playback ..> Session : 回报
  Definition ..> Song : buildSong
```

图上的 `CollectionModel` 是 `collection/context.ts` 里的上下文类型，不是类；`Playback` 是 `createPlayback` 返回对象的形状。`Song` 组合两份 `ScoreData`，`Saved` 持有导入时的 `Definition`，`CollectionModel` 以 `Saved` 为读写单位，`Playback` 只依赖 `ScoreData` 与 `Session`。

`Session` 是可辨识联合：`practice` 才允许 `heldBy`，`perform` 才允许 `countIn`，类型系统挡住了跨模式读取；`Saved.revision` 只是普通数字，版本匹配必须由 `commit` 在运行时检查。这条“编译期挡结构、运行期挡并发”的分工，后面会反复出现。

### 子系统 A：演奏控制与呈现

#### 组件 A1：应用入口与依赖装配

`main.tsx` 只做 Provider 嵌套，`App` 负责布局，`usePiano` 把曲库、乐器、会话和音频串起来。它不是“页面状态库”，而是演奏页唯一的装配点：只有这一层持有 `AudioContext` 与按键到发声实例的映射。

```mermaid
flowchart TD
  accTitle: 从页面入口到一次按键的依赖装配
  A([浏览器页面]):::entry --> B[main.tsx]:::core
  B --> C[主题 Provider]:::core
  C --> D[曲库 Provider]:::core
  D --> E[App]:::core
  E --> F[usePiano]:::core
  F --> G[useSession]:::core
  G --> H[音频与曲库]:::external
```

`usePiano` 同时维护 `song`、`arrangement`、`session`、`playing` 和 `ringing`，但真正的状态迁移交给 `useSession`。这样做的好处是：UI 组件可以重渲染，`playing` 里的发声句柄不会随之重建；切歌时 `choose` 先 `stopAll`，再替换曲目，避免旧调度在新曲目上继续发声。

源码：`apps/desktop/src/piano/usePiano.ts` 的 `input`。注释为讲解补充，省略了 `ringing` 与 `guide` 分支。

```ts
const input = useCallback((source, midi, physical = false) => {
  const previous = playing.current.get(source)
  // 同一个输入源只保留一个实例，避免按住时重复触发
  if (!physical && previous?.midi === midi) return
  if (previous) {
    previous.release()
    press(source)
  }
  playing.current.delete(source)
  if (midi === undefined && !physical) return
  const audio = enable()
  if (!audio) return
  const target = press(source, midi, physical)
  midi = target?.midi ?? midi
  if (midi === undefined) return
  const release = audio.playKey(
    midi,
    autoDynamics ? target?.velocity : undefined,
    autoDynamics ? target?.expression : undefined,
    speed,
    playingLead,
  )
  // 松开时只释放这一路输入对应的声音
  playing.current.set(source, { midi, release })
  setKeys(Array.from(playing.current.values(), (voice) => voice.midi))
}, [autoDynamics, enable, press, speed, playingLead])
```

如果 `context.resume()` 被浏览器拒绝，`enable` 会 `stopAll` 并把错误交给页面显示；下一次手势仍会重新尝试。这个失败处理放在装配层，而不是音频层，因为只有这里同时知道当前会话、按键和 UI 错误状态。

**设计与实践（组件）**

- **核心设计**：每次按下绑定输入源 `source`，松开只释放对应实例；`playing` 是发声句柄表，不是音高集合。
- **可迁移实践**：适用于多点触控、键盘与鼠标并存的乐器 UI；代价是要自己管理实例生命周期，更简单的替代是“每个 MIDI 音高只保留一个 voice”。
- **最小契约**：`release` 必须幂等，`source` 必须能区分手指、按键和指针；`stopAll` 要能一次清空所有实例。
- **边界测试**：两个手指先后按住同一个音，抬起其中一指，另一指的声音继续；预期只有被抬起的实例停止。

#### 组件 A2：谱面编译与视图模型

谱面模块把外部格式压成一条可查询的时间线。它不负责发声，也不直接决定练习对错；它提供 `notes`、`eighth`、`slotIndex`、`nextNote`、`pageFor` 这些查询能力，供状态机和调度器共用。

```mermaid
flowchart TD
  accTitle: 曲谱数据如何变成可演奏时间线
  A([曲谱源]):::entry --> B[compileScore]:::core
  B --> C[/ScoreData/]:::store
  C --> D[移调与音区]:::core
  D --> E[useInstrument]:::core
  E --> F[谱面与引导]:::core
  F --> G([目标音与键位]):::ok
  C --> H[createPlayback]:::core
```

`compileScore` 把每小节的八格展开为 `notes`，`slotIndex` 让任意八分格 O(1) 找到音符；`seconds = duration * eighth` 是调度器使用的时间，`start` 只用于谱面定位。`useInstrument` 的移调与音区折叠只生成新的 `ScoreData`，不修改原曲和歌词时间，因此播放中切换移调可以复用同一套谱面查询。

源码：`apps/desktop/src/library/score.ts` 的 `compileScore`。注释为讲解补充，节选。

```ts
export function compileScore(bars, bpm, phrasing?, expression?) {
  const eighth = 30 / bpm
  const octaves = planOctaves(bars.map(([pitches]) => pitches.flatMap((midi) => (midi ? [midi] : []))))
  let cursor = 0, played = 0
  const measures = bars.map(([pitches, strengths], measure) => {
    if (pitches.length !== slotsPerBar || pitches[0] == null) throw new Error('小节时值不完整')
    let onset = 0
    return pitches.flatMap((midi, offset) => {
      if (midi === null) return []
      const next = pitches.findIndex((value, i) => i > offset && value !== null)
      // 时值只在起音处算一次，后续延音格共享同一个 note.index
      const duration = (next < 0 ? pitches.length : next) - offset
      return [scoreNote(midi, midi ? octaves[played++]! : 0, strengths[onset++], cursor++, measure, offset, duration, eighth)]
    })
  })
  const notes = measures.flat()
  const slotIndex = notes.flatMap((note) => Array<number>(note.duration).fill(note.index))
  return { nextNote, bpm, eighth, phrasing, demo: phrasing && demoTrack(phrasing, expression), totalSlots: slotIndex.length, notes, measures, slotIndex, pageFor }
}
```

`precise` 是 `ScoreData` 上的可选标记：分轨曲目用真实起止时间，简化谱用八分格。`Score` 组件在排版时调用 `spaceNotes` 调整显示间距，但不会回写 `start` 或 `seconds`；这是显示与时间线分离的关键。

**设计与实践（组件）**

- **核心设计**：`notes` 是唯一时间线，`slotIndex` 是索引，`pageFor` 是分页查询；显示层只读。
- **可迁移实践**：适用于“网格谱面 + 真实演奏时间”共存的音乐工具；代价是要维护两套时间语义，更简单的替代是只用网格。
- **最小契约**：`start` 单调递增，`seconds` 与 `eighth` 一致，`nextNote` 跳过休止；任何显示变换不得改变这三条。
- **边界测试**：在每个八分格中点调用 `position`，都能落到同一个 `note.index`；谱面换页不改变该结果。

#### 组件 A3：演奏状态机

状态机回答三个问题：当前是空闲、练习、示范、正式演奏还是完成；哪些输入可以推进；失焦或切歌后留下什么。它不保存音频节点，也不读写 React，只返回新的 `Session`。

```mermaid
stateDiagram-v2
  accTitle: 演奏会话的生命周期
  [*] --> idle
  idle --> practice: 选点练习
  idle --> demo: 播放示范
  idle --> perform: 正式演奏
  practice --> complete: 最后一音松开
  demo --> complete: 播完
  perform --> complete: 走完
  practice --> idle: 失焦中断
  demo --> demo: 失焦暂停
  perform --> perform: 失焦暂停
  demo --> idle: 停止或切曲
  perform --> idle: 停止或切曲
  complete --> idle: 回开头
```

`paused` 在类型上是 `Timed` 上的标志位，不是独立状态，图中用自环表示“模式不变、进度冻结”。跟谱练习失焦后会回到 `idle` 并保留 `index`，因为练习没有可恢复的预排声音；示范和正式演奏保留模式与 `paused`，等用户主动继续。

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `idle` | 初始、失焦后的练习、回开头 | 可带 `index` 预选；不判错、不推进 | 选点、开始练习/示范/演奏 |
| `practice` | `start('practice')` | 只等目标音；错音写入 `mistake`；`heldBy` 记录按住来源 | 松开推进、从头练习、退出 |
| `demo` | `start('demo')` | 按音频时钟自动排音；可暂停；失焦置 `paused` | 暂停、继续、调速、停止 |
| `perform` | `start('perform')` | 有倒数；不代弹、不纠错；漏音不阻止走谱 | 暂停、继续、调速、停止 |
| `complete` | 走完或最后一音松开 | `finished` 记录完成模式；不响应目标匹配 | 回开头、选点重练 |

源码：`apps/desktop/src/piano/session.ts` 的 `Session` 与 `interrupt`。注释为讲解补充。

```ts
type Timed = { mode: TimedMode; index: number; countIn: number; paused?: true; event?: number; gap?: boolean }
type Complete = { mode: 'complete'; finished: Mode }
type Practice = { mode: 'practice'; index: number; mistake?: number; heldBy?: string }
export type Session = { mode: 'idle'; index?: number } | Complete | Practice | Timed

// 离开页面时只保留当前音，回来后由用户主动重新开始
export function interrupt(session: Session): Session {
  if (session.mode === 'idle' || session.mode === 'complete') return session
  return { mode: 'idle', index: session.index }
}
```

`interrupt` 的幂等性很重要：失焦、`pagehide` 和 `visibilitychange` 可能连续触发，重复调用不能丢掉 `index`，也不能把已经完成的会话改回空闲。`playNote` 只处理 `practice`，其他模式下按键不会改变会话；错音会记录 `mistake`，但不会推进 `index`。

**设计与实践（组件）**

- **核心设计**：会话是纯数据，迁移是纯函数；`interrupt` 只保留位置，不替用户继续。
- **可迁移实践**：适用于“等待型”与“跟拍型”流程共存的产品；代价是状态分支多，更简单的替代是只保留一种模式。
- **最小契约**：`idle`/`complete` 重复中断必须幂等；练习只有松开当前 `heldBy` 才能推进；错音不得改 `index`。
- **边界测试**：连续调用两次 `interrupt`，结果仍是同一个带 `index` 的 `idle`；在 `complete` 上按目标键不产生新状态。

#### 设计与实践：子系统 A

- **分工与保证**：A1 负责装配和输入实例，A2 负责把曲谱变成可查询时间线，A3 负责“谁在何时推进”。三者共同保证画面卡顿不改变谱位、错音不推进练习、失焦不丢位置。
- **设计取舍**：把状态机做成纯函数，换来了可测试性和可预测性；代价是 UI 需要在 `useSession` 与 `usePiano` 之间同步视图状态，代码量比“在组件里直接 setState”多。
- **可迁移实践**：适合输入事件与动画/音频并存的界面；更简单的替代是用 XState 或现成状态库，但最小契约仍是“状态迁移不直接操作音频节点”。
- **最小契约与边界测试**：状态迁移只依赖当前状态、输入和时间；测试“失焦后重复失焦不丢选点”，以及“错音后目标不变”。

### 子系统 B：音频与伴奏

#### 组件 B1：音频调度

调度器把谱位换算成音频时间，并在音频时钟允许的窗口内提前创建音源。它不直接创建采样，只调用传入的 `play`/`playDemo`，因此可以换成合成器、采样器或测试桩。

```mermaid
flowchart TD
  accTitle: 音频时钟如何驱动预调度与撤销
  A([音频时钟]):::entry --> B[计算已播秒数]:::core
  B --> C{暂停}
  C -->|是| D[冻结并停声]:::warn
  C -->|否| E[取谱位与下一音]:::core
  E --> F{进入预排窗}
  F -->|是| G[调度音源并记句柄]:::async
  F -->|否| A
  G --> I([音频线程发声]):::ok
```

`createPlayback` 只依赖 `context.currentTime` 和 `play` 函数，内部保存 `anchor`、`elapsed`、`speed` 与 `voices`。`progress` 用 `elapsed + (now - anchor) * speed` 计算已播原速秒数；`schedule` 只排 `now + lookAhead` 以内的音，`voices` 保存每个音源的 `release` 句柄。

```mermaid
flowchart TD
  accTitle: 预排音源在暂停与变速时如何撤销
  A([预排音源]):::entry --> B{已起音}
  B -->|否| C[撤销并回退]
  B -->|是| D{播放变化}
  D -->|变速| E[重排当前音]
  D -->|暂停| F[保留原句柄]
  C --> G([等待下一帧])
  E --> H([继续播放])
  F --> H
```

暂停时 `silence()` 会取消动画帧、逐个 `release` 并清空 `voices`；变速时只撤销 `start > now` 的未来音，把 `pending` 回退到该音，再让已起音的分轨持续音通过 `retime` 重排收尾。这样既不会重弹当前音，也不会让旧速度预排的音在变速后“迟到”。

源码：`apps/desktop/src/piano/playback.ts` 的 `schedule`。注释为讲解补充，节选。

```ts
function schedule(now: number, index: number) {
  voices.forEach(({ end }, key) => {
    if (end <= now) voices.delete(key)
  })
  pending = Math.max(pending, demo ? event : index)
  while (pending < (demo ?? notes).length) {
    const note = demo?.[pending] ?? notes[pending]!
    const onset = 'midi' in note ? note.start - firstSlot * eighth : (note.start - firstSlot) * eighth
    const start = anchor + (onset - elapsed) / speed
    // 超出预排窗就停，等下一帧再补
    if (start > now + lookAhead) break
    const attack = Math.max(now, anchor, start)
    const offset = attack - start
    const duration = note.seconds / speed
    const remaining = duration - offset
    if (('midi' in note || !note.rest) && remaining > 0.01) {
      const pedal = (score.pianoPedal?.[pending] ?? 0) / speed
      const length = remaining + (demo ? demoTail : Math.max(0.9, pedal + 0.24))
      const velocity = note.velocity * (remaining / duration)
      // 返回的 release 会存入 voices，暂停或变速时据此撤销
      const release = audio.play(note.midi ?? note.key.midi, attack, length, velocity, remaining, ...(pedal ? [pedal] : []))
      voices.set(pending, { start: attack, end: attack + length, release })
    }
    pending++
  }
}
```

`lookAhead` 随来源变化：普通合成 0.5 秒，示范 0.8 秒，带录音、踏板或分轨表情的示范 3 秒。这是为了给主线程卡顿留余量；代价是暂停/变速的响应不会瞬时生效。::warning[预排窗口越长，暂停与变速的响应越慢]

**设计与实践（组件）**

- **核心设计**：谱位是逻辑时间，音频时间是物理时间；`anchor` 负责两者换算，`voices` 负责撤销。
- **可迁移实践**：适用于任何需要暂停、变速、跳转的音频播放器；代价是每个音源都要保存句柄，更简单的替代是整段渲染后播放。
- **最小契约**：暂停后不再产生新声音；变速不重弹已起音的音；`stop` 后 `resume` 不得重新启动。
- **边界测试**：播放到半拍暂停，等 60 秒再继续，只走剩余时值；变速后旧速度预排的下一个音只出现一次。

#### 组件 B2：音色与发声

发声层负责采样、包络、制音和混音。它不决定“弹哪个音”，只接收 MIDI、力度、时长和表情参数，把一次按键或一次预排变成一个独立的 `AudioBufferSourceNode`。

```mermaid
flowchart TD
  accTitle: 一次按键如何从采样区变成声音
  A([按键或谱面目标]):::entry --> B[选择最近采样区]:::core
  B --> C{采样已解码}
  C -->|是| D[复用 AudioBuffer]:::store
  C -->|否| E[按需解码当前区]:::async
  E --> D
  D --> F[创建 BufferSource]:::core
  F --> G[包络与滤波]:::core
  G --> H([输出到混音]):::ok
```

`instrument.ts` 用 `zoneFor` 选最近的采样区，`decode` 按 `BaseAudioContext` 缓存 `AudioBuffer`，因此同一音区的多个键共享已解码缓冲，但每次发声仍创建新的源节点。`sound.ts` 的 `release` 句柄同时处理制音器、延音踏板和短音余振，这是“松键后仍有余音”与“暂停时立刻静音”能够共存的原因。

| 用法 | 触发条件 | 调用入口 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- | --- |
| 手弹 | 按键/触屏/鼠标按下 | `usePiano.input` → `playKey` | MIDI、力度、表情、速度 | 立即创建音源；松开后按制音器释放 |
| 示范 | `start('demo')` | `createPlayback.schedule` → `play`/`playDemo` | 谱面音高、起止、力度、踏板 | 按音频时间预排；暂停可撤销 |
| 伴奏 | 分轨或合成伴奏开启 | `createBand.schedule` → `playBand` | 声部、拍点、和弦 | 预排到下一目标前；关闭时淡出 |

源码：`apps/desktop/src/piano/instrument.ts` 的 `zoneFor` 与 `decode`。注释为讲解补充，节选。

```ts
export function zoneFor(tone, midi) {
  const rows = tone in zones ? zones[tone] : (grandZones(tone) ?? zones.piano)
  return rows.reduce((a, b) => (Math.abs(midi - a[0]) <= Math.abs(midi - b[0]) ? a : b))
}

function decode(context, zone) {
  let buffers = cache.get(context)
  if (!buffers) cache.set(context, (buffers = new Map()))
  const hit = buffers.get(zone)
  if (hit) return hit
  const [, , offset, frames] = zone
  const audio = context.createBuffer(zone[6] ?? 1, frames, rate)
  // 只解码当前采样区，首次按键才付出成本
  if (zone[6] === 2) {
    decodeGrand(audio, zone)
    buffers.set(zone, audio)
    return audio
  }
  // 其余 PCM16 采样按索引偏移解码
  buffers.set(zone, audio)
  return audio
}
```

```mermaid
sequenceDiagram
  accTitle: playKey 如何处理同音多指
  participant N0 as "playKey"
  participant N1 as "dampers"
  participant N2 as "手指 A"
  participant N3 as "手指 B"
  participant N4 as "音源实例 A"
  participant N5 as "音源实例 B"
  N2 ->> N0 : 按下同一 midi
  N3 ->> N0 : 按下同一 midi
  N0 ->> N1 : 先处理旧弦
  N0 ->> N4 : 再创建实例 A
  N0 ->> N5 : 再创建实例 B
  N2 ->> N4 : 抬起只释放对应实例
  N3 ->> N5 : 抬起只释放对应实例
```

`playKey` 会在同一 `midi` 再次按下时先处理 `dampers` 里的旧弦，再创建新音源；两个手指同时按住同一个音时，两个实例都保留，抬起一个只释放对应实例。::warning[不能按 MIDI 音高去重，否则多指同音会互相切断]

**设计与实践（组件）**

- **核心设计**：采样区缓存与发声实例分离；每次发声都是独立节点，释放责任在返回的 `release`。
- **可迁移实践**：适用于采样器、鼓机、多指乐器；代价是节点和包络参数复杂，更简单的替代是每音高固定一个 voice。
- **最小契约**：同一缓冲可共享，源节点不可复用；松键、暂停、切歌都要能停止对应实例。
- **边界测试**：两指同按 C4，抬一指后另一指仍响；踩住延音踏板时松键，松开踏板后余音淡出而仍按住的音继续。

#### 设计与实践：子系统 B

- **分工与保证**：B1 决定“何时响”，B2 决定“怎么响”。两者共享 `AudioContext` 的时间基准，但 B2 不读取谱面状态，B1 不创建采样，因此调度逻辑可以用假时钟测试，音色逻辑可以单独替换。
- **设计取舍**：预调度让主线程卡顿不直接影响节奏，但增加了撤销与续播复杂度；录音示范需要 3 秒窗口，普通合成只需 0.5 秒，说明代码按“连续性优先于响应速度”做了分级。
- **可迁移实践**：适合低延迟演奏、伴奏同步和练习等待；更简单的替代是整段 `OfflineAudioContext` 渲染后播放，但会失去即时按键和动态变速。
- **最小契约与边界测试**：调度器只通过 `{ currentTime, play }` 依赖音频层；测试“暂停后未来音源全部 release，继续后不重弹当前音”。

### 子系统 C：本地曲库与分析

#### 组件 C1：本地曲库

曲库层把曲谱、歌词、原音和伴奏分成“结构化记录”和“大文件”两类。打开曲库时只读 `scores`，不读取音频字节；删除或保存时，两者在同一个事务里处理。

```mermaid
erDiagram
  accTitle: 曲库记录与音频对象的关系
  SCORE ||--o| AUDIO : 原音
  SCORE ||--o| AUDIO : 伴奏
  SCORE {
    string id PK
    string name
    string fileKey
    number revision
    boolean deleted
  }
  AUDIO {
    string key PK
    ArrayBuffer bytes
    string type
  }
```

`SCORE` 对应 `scores` 对象仓库，主键是 `id`；`AUDIO` 对应 `audio` 对象仓库，原音键是 `id`，伴奏键是 `backing:id`。`Saved` 里的 `deleted` 是删除标记：本地谱会随页面再次载入，删除后只保留标记，避免刷新后又出现。

```mermaid
flowchart TD
  accTitle: 本地曲库如何写入并提交
  N0["write"]
  N1["内存"]
  N2["commit"]
  N3["File/Blob"]
  N4["ArrayBuffer"]
  N5["事务"]
  N6["旧记录"]
  N7["scores/audio/backing"]
  N0 -->|"revision 加一"| N1
  N0 -->|"调用 commit"| N2
  N2 -->|"事务开始前读取"| N3
  N3 -->|"读成 ArrayBuffer"| N4
  N2 -->|"开启事务"| N5
  N5 -->|"复核 revision/deleted"| N6
  N5 -->|"写入 scores 等"| N7
```

`CollectionProvider.write` 先在内存里把 `revision` 加一，再调用 `commit`；`commit` 在事务开始前把 `File`/`Blob` 读成 `ArrayBuffer`，避免浏览器依赖已失效的文件句柄。事务内先复核旧记录的 `revision` 和 `deleted`，再写入 `scores`、`audio` 与 `backing`。

源码：`apps/desktop/src/collection/Collection.tsx` 的 `write` 与 `add`。注释为讲解补充，节选。

```ts
async function write(row: Entry, remove = false, details?: ImportDetails) {
  if (!ready) return unavailable()
  const { song, ...saved } = row
  const change = { ...saved, revision: saved.revision + 1 }
  // 真正的并发校验在 commit 的 IndexedDB 事务里
  await commit(change, details?.audio, remove, details?.backing, details?.reanalyze)
  generation.current++
  setRows((old) => {
    if (remove) return old.filter((entry) => entry.id !== row.id)
    const entry = { ...change, song }
    return old.some((item) => item.id === row.id)
      ? old.map((item) => (item.id === row.id ? entry : item))
      : [...old, entry]
  })
  channel.current?.postMessage('changed')
}

async function add(data: Definition, raw: string, details: ImportDetails) {
  const name = prepare(data, raw, rows.map((row) => row.song.title))
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
  const song = buildSong(data, id)
  const aligned = checkedAlignment(song, raw, details.aligned)
  await write({ song, data, raw, aligned, id, name, revision: 0, fileKey: details.fileKey }, false, details)
  return song
}
```

```mermaid
sequenceDiagram
  accTitle: 其他标签页如何同步曲库
  participant N0 as "BroadcastChannel"
  participant N1 as "其他标签页"
  participant N2 as "曲库"
  participant N3 as "generation"
  N0 ->> N1 : 保存或删除后通知
  N1 ->> N2 : 重新读取曲库
  N2 ->> N3 : 提交异步读取结果
  N3 ->> N1 : 只采用较新结果
```

`BroadcastChannel('notesprout.library')` 让其他标签页在保存或删除后重新读取曲库；`generation` 防止较早的异步读取覆盖较新的结果。`storageError` 把 `ConstraintError`、`QuotaExceededError` 和版本冲突翻译成用户可理解的提示，避免把存储失败误报成“没有曲子”。

**设计与实践（组件）**

- **核心设计**：`scores` 与 `audio` 分仓；保存/删除在同一事务；`revision` 乐观锁在事务内复核。
- **可迁移实践**：适用于浏览器本地曲库、离线草稿和带附件的记录；代价是要处理配额、多标签页和浏览器清理，更简单的替代是只存 JSON。
- **最小契约**：失败不得留下半条记录；旧 `revision` 不得覆盖新记录；删除后刷新不得复活。
- **边界测试**：两个标签页基于同一 `revision` 保存，后提交者收到冲突，旧记录保持；删除本地谱后刷新不再出现。

#### 组件 C2：分析与复核

```mermaid
flowchart TD
  accTitle: 分析层怎样交回识谱结果
  N0["分析层"]
  N1["Worker"]
  N2["解码与分轨"]
  N3["识谱"]
  N4["可选复核"]
  N5["Definition"]
  N6["导入表单"]
  N7["上层"]
  N0 -->|"耗时模型放入Worker"| N1
  N1 -->|"先解码与分轨"| N2
  N2 -->|"再识谱"| N3
  N3 -->|"最后可选复核"| N4
  N4 -->|"产出Definition"| N5
  N5 -->|"交回Definition"| N6
  N6 -->|"由上层决定保存或回退"| N7
```

分析层把耗时模型放到 Worker：先解码与分轨，再识谱，最后可选复核。它不直接写 IndexedDB，只把 `Definition` 交回导入表单；是否保存、是否回退由上层决定。

```mermaid
flowchart TD
  accTitle: 导入音频如何产生可演奏的谱面
  A([音频文件]):::entry --> B[分轨与识谱]:::core
  B --> C[Worker 返回谱面]:::async
  C --> D{需要复核}
  D -->|否| H[生成预览谱]:::ok
  D -->|是| F[reviewImport]:::core
  F --> G{复核成功}
  G -->|是| H
  G -->|否| I[保留基础谱]:::warn
```

`separate` 先处理独奏和短音频：短于 2 秒的录音直接按单旋律处理；自动模式下 `clearSolo` 判断足够清晰的单旋律可跳过分轨。其余音频在 Worker 里分轨，再把 PCM 用 Transferable 交给 `VocalWorker`。`vocal.worker` 给基频与附加核对共享 20 秒预算，模型缺失或超时仍保留已完成的分轨和基础谱。

源码：`apps/desktop/src/transcribe/separate.ts` 的 Worker 交接。注释为讲解补充，节选。

```ts
worker = new Worker(url, { type: 'module' })
let timer: number
const stop = () => {
  window.clearTimeout(timer)
  worker.terminate()
  signal.removeEventListener('abort', abort)
}
function fail() {
  stop()
  reject(new SeparationError(missing))
}
function monitor() {
  window.clearTimeout(timer)
  // 分轨超时或 Worker 报错都终止，避免后台继续占用资源
  timer = window.setTimeout(fail, 180000)
  worker.onerror = worker.onmessageerror = fail
}
signal.addEventListener('abort', abort, { once: true })
monitor()
worker.onmessage = ({ data }) => {
  if (data.error) return fail()
  if (data.progress !== undefined) {
    options.progress(data.progress)
    monitor()
    return
  }
  worker.terminate()
  // 这里之后再把分轨结果交给 VocalWorker 识谱
}
```

`reviewImport` 的边界更窄：只有存在 `backing` 且 `canEnhance(data)` 时才尝试复核；复核失败会 `catch` 并返回基础谱与 `fallback: true`，用户取消则继续抛出 `AbortError`。也就是说，可选增强失败不阻塞导入，但用户主动取消必须结束整个导入。

**设计与实践（组件）**

- **核心设计**：CPU 密集任务在 Worker，PCM 用 Transferable 转移；取消、超时、模型失败都终止 Worker。
- **可迁移实践**：适用于浏览器内音频/图像/模型推理；代价是模型体积和内存峰值，更简单的替代是只做单旋律或交给服务端。
- **最小契约**：取消后不得继续计算或写库；复核失败保留基础谱；模型失败不能伪装成“没有音频”。
- **边界测试**：分轨中取消，Worker 被终止且没有新记录；复核超时，仍能保存基础谱并显示回退提示。

#### 设计与实践：子系统 C

- **分工与保证**：C1 负责“持久化什么、何时提交”，C2 负责“如何把音频变成谱面”。两者共同保证导入失败不破坏旧曲库、可选增强失败不阻塞主流程、用户取消不留半成品。
- **设计取舍**：把模型推理放在浏览器内，换来了隐私和离线可用；代价是首次资源大、识别有误差。代码选择“先保存可用的基础谱，再异步增强”，而不是等所有模型都成功。
- **可迁移实践**：适合本地优先的媒体工具；更简单的替代是服务端转码，但会引入上传和账号。最小契约仍是“事务提交 + 可取消任务”。
- **最小契约与边界测试**：保存前核对 `revision`，任务取消后不写入；测试“旧版本保存被拒绝”和“复核失败仍可保存基础谱”。

## 核心运行链路

沿用全景图的名字，先追跟谱练习，再追示范的预调度，最后追一次本地导入的成功与失败。

### 链路一：从选点到第一次发声

读图目标：看清“按键为什么能立即发声，而谱位只在正确输入后推进”。

```mermaid
sequenceDiagram
  accTitle: 跟谱练习从选点到第一次发声
  participant U as 用户
  participant V as 演奏界面
  participant P as usePiano
  participant S as useSession
  participant M as 状态机
  participant A as 音频引擎
  U->>V: 点击跟谱练习
  V->>P: toggle practice
  P->>S: start practice
  S->>M: 生成初始会话
  M-->>S: practice index
  S->>A: 创建练习伴奏
  S-->>V: 更新会话
  U->>V: 按下 Q
  V->>P: input KeyQ
  P->>S: press
  S->>M: playNote
  M-->>S: heldBy 或 complete
  S-->>P: 目标音
  P->>A: playKey
  A-->>U: 即时发声
  Note over S,M: 状态在纯函数中提交
```

`start('practice')` 先跳过休止与延音，找到第一个可弹音，再创建练习伴奏控制器。按下时，`useSession.press` 先把输入交给 `playNote` 得到新会话，再把目标音返回给 `usePiano`；后者才调用 `playKey`。因此“判定”和“发声”是两个同步步骤，判定失败不会阻止错音发声，判定成功才更新谱位。

### 链路二：示范如何用音频时钟预排

读图目标：看清“画面刷新”和“声音调度”为什么不是同一条时间线。

```mermaid
sequenceDiagram
  accTitle: 示范模式如何用音频时钟预排
  participant V as 演奏界面
  participant S as useSession
  participant B as Playback
  participant C as AudioContext
  participant A as 音频引擎
  V->>S: start demo
  S->>B: createPlayback
  loop 每帧
    B->>C: 读取 currentTime
    B->>B: position 求谱位
    alt 下一音进入预排窗
      B->>A: play 指定时刻
      A-->>B: 返回 release
    end
    B-->>V: 谱位变化时通知
  end
```

`createPlayback` 在创建时调用一次 `update`，之后用 `requestAnimationFrame` 循环。循环里先读 `currentTime`，再由 `position` 求谱位，只有 `start <= now + lookAhead` 的音才会被排入音频线程。界面收到的通知被去重，只有谱位、事件、预备拍或暂停状态变化时才 `notify`；音频线程仍按已排好的时刻发声。

### 链路三：本地导入的成功提交

读图目标：看清“分析结果如何变成曲库记录，以及事务在哪里提交”。

```mermaid
sequenceDiagram
  accTitle: 本地导入的成功提交路径
  participant U as 用户
  participant F as 导入表单
  participant I as inspectImport
  participant S as separate
  participant W as 分轨 Worker
  participant R as reviewImport
  participant C as 曲库
  participant D as IndexedDB
  U->>F: 选择音频
  F->>I: 检查重复与格式
  I->>S: readAudio
  S->>W: 转移 PCM
  W-->>S: Stems 与谱面
  S-->>I: Definition
  I-->>F: 返回定义
  F->>R: 可选复核
  R-->>F: 谱面或回退
  F->>C: add
  C->>D: 单事务提交
  D-->>C: complete
  C-->>F: 返回 Song
  Note over C,D: 曲谱与音频一起提交
```

`inspectImport` 在启动模型前先查重：优先比较 `fileKey`，旧库没有摘要时逐首比较原音字节；同名但内容不同的文件会让用户选择“选用原谱”或“导入新版本”。真正写入时，`CollectionProvider.add` 生成随机 `id`，`buildSong` 编译 `Song`，`commit` 在同一个 `readwrite` 事务里写 `scores`、`audio` 与 `backing`。

### 链路四：取消与复核失败由谁收尾

读图目标：看清“失败发生在不同阶段时，责任方和提交结果有什么不同”。

```mermaid
sequenceDiagram
  accTitle: 取消导入与复核失败如何收尾
  participant U as 用户
  participant F as 导入表单
  participant S as separate
  participant W as Worker
  participant R as reviewImport
  participant C as 曲库
  U->>F: 取消读取
  F->>S: abort 信号
  S->>W: terminate
  S-->>F: AbortError
  F-->>U: 结束等待
  alt 仅复核失败
    R-->>F: 基础谱与 fallback
    F->>C: add 基础谱
  else 用户取消
    F-->>U: 不写入曲库
  end
```

取消读取时，`AbortController` 让 `separate` 终止 Worker，导入表单在 `finally` 里清掉等待状态，不会进入保存。若只是 `reviewImport` 的增强失败，`reviewImport` 会吞掉错误并返回基础谱；表单仍可调用 `add`，把可演奏的结果保存下来。::success[取消导入不会留下半首曲子]

## 关键机制与设计取舍

### 机制：音频时钟的预调度与可撤销音源

读图目标：看清一个已经排入音频线程的音源，在暂停或变速时如何被撤销或重排。

```mermaid
flowchart TD
  accTitle: 预排音源在暂停与变速时如何撤销
  A([预排音源]):::entry --> B{已起音}
  B -->|否| C[撤销并回退]
  B -->|是| D{播放变化}
  D -->|变速| E[重排当前音]
  D -->|暂停| F[保留原句柄]
  C --> G([等待下一帧])
  E --> H([继续播放])
  F --> H
```

`voices` 是调度器的撤销表：每个音源在创建时返回一个 `release`，调度器把它和 `start`、`end` 一起保存。暂停时全部释放；变速时只释放尚未起音的音，并把 `pending` 回退到该音；已起音的示范长音则通过 `retime` 调整收尾时刻。这样，音频线程里已经排好的未来事件不会在变速后继续按旧速度响。

源码：`apps/desktop/src/piano/playback.ts` 的 `setSpeed`。注释为讲解补充，节选。

```ts
function setSpeed(next: Speed) {
  if (stopped || speed === next) return
  const now = audio.context.currentTime
  elapsed = progress(now)
  speed = next
  if (paused) return
  anchor = Math.max(anchor, now)
  band?.setSpeed(next, now)
  // 保留已经发声的音，只撤销旧速度下预排、还未响起的音
  voices.forEach((voice, index) => {
    if (voice.start > now) {
      voice.release()
      voices.delete(index)
      pending = Math.min(pending, index)
    }
  })
  // 已响起的分轨持续音改用新速度，否则会与伴奏脱开
  if (demo && mode === 'demo') {
    const at = firstSlot * eighth + elapsed
    for (const [i, voice] of voices) {
      const note = demo[i]!
      const offset = at - note.start
      if (offset >= 0 && offset < note.seconds && voice.release.retime) {
        voice.release.retime(now, offset, speed)
        voice.end = now + (note.seconds - offset) / speed + demoTail
      }
    }
  }
  cancelAnimationFrame(frame)
  update()
}
```

这里有两个不同的时间：`elapsed` 是原速下经过的秒数，`anchor` 是当前音频时钟的锚点。变速只改变 `speed` 和 `anchor`，不重算已经发生的 `elapsed`；因此当前音不会重弹，暂停后继续也不会跳拍。::warning[变速时不能简单重置 anchor 到当前时间而不保留 elapsed，否则当前音会从头响]

**设计取舍**：更长的 `lookAhead` 能抵抗主线程卡顿，但暂停和变速的响应会变慢；代码按来源分级，普通合成 0.5 秒、示范 0.8 秒、录音/踏板/表情 3 秒。可迁移到任何“先排程、后可调”的播放器：保留一个可撤销句柄表，比在音频图上套一层静音增益更精确。

### 机制：跟拍演奏的邻音归属

读图目标：看清一次按键在“当前音、前音尾音、后音抢拍”之间如何归属。

```mermaid
flowchart TD
  accTitle: 正式演奏如何把按键归到相邻音符
  A([按键事件]):::entry --> B{当前音匹配}
  B -->|是| C[返回当前音]
  B -->|否| D{前音尾音}
  D -->|是| E[返回前音]
  D -->|否| F{后音抢拍}
  F -->|是| G[返回后音]
  F -->|否| H([未命中])
```

`scoreTarget` 是只读查询，不推进谱位、不调度声音。它先看当前音，再看前一个非休止、非延音音的尾音，最后看下一个音是否在抢拍容差内。容差是 `0.05 * speed` 秒，按实际时间缩放；代码注释明确“慢练不扩大容差”，避免半速时把明显的错音当成邻音。

源码：`apps/desktop/src/piano/session.ts` 的 `scoreTarget`。注释为讲解补充，节选。

```ts
export function scoreTarget(session, input, score, seconds?, speed = 1) {
  if (session.mode === 'complete' || session.mode === 'demo' || session.index === undefined) return
  if (session.mode === 'perform' && (session.paused || session.countIn > 0)) return
  if (session.mode === 'practice' && session.heldBy) return
  const { notes, eighth } = score
  // 小节线后的延音只供显示，力度和表情要用原来的起音位置
  let head = session.index
  while (head > 0 && notes[head]?.tied) head--
  const note = notes[head]
  if (!note) return
  const matches = (n) => !n.rest && (typeof input === 'number' ? n.key.midi === input : n.key.code === input)
  const current = matches(note) ? note : undefined
  if (session.mode !== 'perform' || seconds === undefined) return current
  // 音频时钟记录原速秒数，慢练不扩大 50ms 的实际容差
  const tolerance = 0.05 * speed + 1e-8
  const next = score.nextNote(note.index)
  const early = next && matches(next) ? Math.abs(next.start * eighth - seconds) : Infinity
  if (current) {
    if (next?.key.midi === current.key.midi && early <= tolerance && early < seconds - note.start * eighth) return next
    return current
  }
  let i = note.index - 1
  while (notes[i]?.rest || notes[i]?.tied) i--
  const previous = notes[i]
  if (previous && matches(previous)) {
    const late = Math.abs(seconds - (previous.start * eighth + previous.seconds))
    if (late <= tolerance && late < early) return previous
  }
  if (early <= tolerance) return next
}
```

```mermaid
classDiagram
  accTitle: 两种模式如何共享乐谱数据
  class N0["练习模式"]
  class N1["heldBy"]
  class N2["legatoNext"]
  class N3["跟拍模式"]
  class N4["音频时钟"]
  class N5["seconds"]
  class N6["ScoreData"]
  N0 ..> N1 : 使用
  N0 ..> N2 : 异键80毫秒交接,同键先松开
  N3 ..> N5 : 按seconds匹配邻音
  N4 ..> N5 : 按音频时钟计算
  N0 ..> N6 : 共享
  N3 ..> N6 : 共享
```

练习模式没有时间容差，只有 `heldBy` 与 `legatoNext`：相邻异键在 80 毫秒内允许两指交接，同键必须松开再弹。跟拍模式则用音频时钟算出的 `seconds` 匹配邻音；画面可能落后，但按键归属仍按声音时刻计算。两种模式共享 `ScoreData`，却用不同的推进规则，这是“等待练习”和“正式演奏”能在同一页共存的原因。

**设计取舍**：50 毫秒容差能吸收跨小节提前落键与画面延迟，但不会让真正的错音通过；`scoreTarget` 只返回目标，不修改会话，所以它既能被 `usePiano` 用来取力度，也能被测试单独验证。代价是邻音归属逻辑需要维护“前音尾音”和“后音抢拍”两个边界。

### 机制：本地导入的事务边界与失败回退

读图目标：看清一次保存请求在哪些闸门被拦截，以及失败时旧数据为什么还在。

```mermaid
flowchart TD
  accTitle: 导入保存前的两道闸门
  A([选择文件]):::entry --> B{内容重复}
  B -->|是| C([选用已有]):::warn
  B -->|否| D{保存并复核}
  D -->|取消| E([不写入]):::danger
  D -->|保存| F{revision 匹配}
  F -->|否| G([中止保留旧库]):::danger
  F -->|是| H([提交谱面与音频]):::ok
```

第一道闸门在 `inspectImport`：先比较 `fileKey`、旧库原音或曲名，命中重复就不启动模型。第二道闸门在 `commit`：事务内读取旧记录，若 `deleted` 或 `revision` 不匹配就 `abort`，既不写 `scores`，也不写 `audio`。两处检查缺一不可：前者省掉昂贵分析，后者挡住两个标签页同时提交。

源码：`apps/desktop/src/collection/cache.ts` 的 `commit`。注释为讲解补充，节选。

```ts
async function commit(change, file?, remove = false, backing?, reanalyze = false) {
  // 在事务开始前读取字节，避免浏览器依赖原文件句柄
  const stem = backing && { bytes: await backing.arrayBuffer(), type: backing.type }
  const clip = file
    ? { bytes: await file.arrayBuffer(), type: file.type.startsWith('audio/') ? file.type : '' }
    : undefined
  const db = await open()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['scores', 'audio'], 'readwrite')
      const scores = tx.objectStore('scores')
      const audio = tx.objectStore('audio')
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error ?? new Error('曲库已更新，请刷新后重试。'))
      function save(prior?) {
        // 事务内再次核对版本，防止另一个标签页先提交
        if (prior?.deleted || (prior?.revision ?? 0) !== change.revision - 1) {
          tx.abort()
          return
        }
        // 之后才写入 scores 与 audio
      }
      // 先读旧记录，再在 save 里决定提交或中止
    })
  } finally {
    db.close()
  }
}
```

```mermaid
sequenceDiagram
  accTitle: 增强失败与用户取消的责任划分
  participant N0 as "reviewImport"
  participant N1 as "enhanceHere"
  participant N2 as "基础谱"
  participant N3 as "AbortController"
  participant N4 as "runEnhancement"
  participant N5 as "Worker"
  participant N6 as "导入表单"
  participant N7 as "add"
  N0 ->> N1 : 调用增强
  N1 ->> N0 : 抛出错误
  N0 ->> N2 : 返回基础谱
  N3 ->> N4 : 传递取消
  N4 ->> N5 : 终止
  N6 ->> N7 : 取消时不调用
```

`reviewImport` 只隔离“增强失败”：它捕获 `enhanceHere` 的错误并返回基础谱，但不捕获 `AbortError` 之外的取消。用户取消时，`AbortController` 传到 `separate`/`runEnhancement`，Worker 被终止，导入表单不调用 `add`。这让“可选增强失败”和“用户取消”有了不同的责任方：前者由复核层回退，后者由导入层终止。

```mermaid
flowchart TD
  accTitle: 先保存基础谱再增强的代价与收益
  N0["先保存可用基础谱"]
  N1["再允许增强"]
  N2["用户先看到旧谱"]
  N3["之后补上复核结果"]
  N4["模型失败"]
  N5["整次导入不白费"]
  N0 -->|"保存后"| N1
  N0 -->|"先看到旧谱"| N2
  N1 -->|"完成后补上"| N3
  N1 -->|"模型失败"| N4
  N4 -->|"保留基础谱"| N5
```

**设计取舍**：没有选择“等所有模型成功再一次性写入”，而是“先保存可用基础谱，再允许增强”。代价是用户可能先看到旧谱，之后才补上复核结果；收益是模型失败不会让整次导入白费。可迁移到任何“可选增强”的本地导入：把必需结果与增强结果分层，失败时保留前者。

## 实践建议与设计启示

### 接入与运行边界

读图目标：看清本机开发、静态站点和浏览器存储之间的边界。

```mermaid
flowchart TD
  accTitle: 本地开发与静态部署的运行边界
  subgraph Dev[本机开发]
    DEV[pnpm dev]:::entry
    VITE[Vite 3001]:::core
  end
  subgraph Static[静态站点]
    HTML[网页与转谱页]:::core
    MODEL[模型与采样]:::external
  end
  subgraph Browser[浏览器]
    APP[演奏室]:::core
    IDB[(IndexedDB)]:::store
  end
  DEV --> VITE
  VITE -->|构建| HTML
  HTML -->|加载| APP
  APP -->|按需读取| MODEL
  APP -->|读写| IDB
```

仓库的运行边界很清楚：`pnpm dev` 只监听回环地址；正式发布只上传 `apps/desktop/dist/`；模型和采样是静态资源，不经过后端；曲库、歌词和音频留在当前浏览器。首次部署分轨能力前，需要先准备模型文件；否则仍可用内置合成、独奏识别和曲谱导入。

```text
apps/desktop/src/
  piano/       状态机、音频调度、音色
  score/       谱面渲染、引导、沉浸模式
  collection/  曲库、导入表单、IndexedDB 事务
  transcribe/  分轨、识谱、Worker
  importer/    格式读取、复核编排
packages/music-theory/  音高、键盘、音区规划
```

最小可运行命令如下。注释为讲解补充。

```bash
# 安装依赖，使用锁文件保证版本一致
pnpm install --frozen-lockfile
# 启动本机开发服务
pnpm dev
# 首次部署分轨与歌词模型前执行
pnpm prepare:voice
pnpm prepare:lyrics
# 依次跑 lint、格式、类型、测试和构建
pnpm check
pnpm build
```

### 选型与排障

读图目标：先按目标选演奏模式或导入路径，再按症状定位检查点。

```mermaid
flowchart TD
  accTitle: 演奏模式与导入路径的选择
  A([选曲]):::entry --> B{已有曲谱}
  B -->|是| C{怎么跟}
  C -->|听| D[示范]:::core
  C -->|等按键| E[跟谱练习]:::core
  C -->|按拍走| F[正式演奏]:::core
  B -->|否| H[导入音频或乐谱]:::warn
```

| 选择 | 适用条件 | 主要代价 |
| --- | --- | --- |
| 示范 | 先听旋律、歌词和伴奏 | 自动排音，不能练按键 |
| 跟谱练习 | 要等待孩子按对再继续 | 错音停留，但不会自动纠错 |
| 正式演奏 | 要跟节拍完整走谱 | 不代弹、不纠错，漏音也继续 |
| 本地导入 | 想用自己的歌 | 首次分轨约 190 MB；复杂声部可能误识别 |

```mermaid
flowchart TD
  accTitle: 演奏与导入问题的排查路径
  A([现象]):::entry --> B{能发声}
  B -->|否| C[检查手势与 AudioContext]:::warn
  B -->|是| D{进度卡住}
  D -->|是| E[检查暂停与预调度]:::warn
  D -->|否| F{导入失败}
  F -->|是| G[检查模型与取消]:::warn
  F -->|否| H[检查曲库事务与配额]:::danger
```

| 可观察症状 | 优先检查 | 下一步 |
| --- | --- | --- |
| 点击后无声 | `AudioContext.state`、`enable()` 是否在用户手势内调用 | 重新点击；检查浏览器自动播放策略 |
| 暂停后仍有残音 | `pause` 是否调用 `silence`，`voices` 是否清空 | 检查 `release` 句柄；确认没有绕过调度器直接起音 |
| 变速后节奏错位 | `elapsed`/`anchor` 是否保留，未来音是否撤销 | 用假时钟复现；检查 `setSpeed` 与 `band.cancel` |
| 导入长时间无响应 | 模型是否已准备、Worker 是否超时 | 查看网络与 `prepare:voice`；检查取消入口 |
| 保存失败 | 是否重复曲名、配额不足或两个标签页冲突 | 查看 `storageError`；清理空间或刷新后重试 |

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 演奏要求低延迟，画面会卡顿 | 音频时钟负责发声，帧循环只负责补排 | 换成 AudioWorklet 或原生音频时，时钟接口仍应可注入 | 假时钟测试暂停、变速、续播 |
| 等待练习与跟拍演奏并存 | 状态机纯函数，按模式使用不同推进规则 | 用 XState/Reducer 时，保留 `heldBy` 与时间容差语义 | 错音不推进；失焦重复中断幂等 |
| 采样库大，首次按键要快 | 按采样区懒解码，按 `AudioContext` 缓存 | 网络采样要加并发限制与失败回退 | 首次按键延迟、缓存命中、断网回退 |
| 浏览器可能被多标签页同时操作 | `revision` 在事务内校验，失败保留旧记录 | 服务端用版本号/ETag；仍要在写事务内检查 | 旧版本写入被拒绝；旧数据仍可读 |
| 模型耗时且可能失败 | Worker + Transferable + 取消/超时 + 基础结果回退 | 服务端任务队列要保留任务状态与幂等键 | 取消不落库；增强失败仍保存基础谱 |

### 已知限制

- 首次分轨需要约 190 MB 资源，模型未部署时只能走独奏/乐谱路径；分轨质量受合唱、滑音、自由速度和声像影响。
- 曲库、歌词和导入音频按浏览器站点隔离；换浏览器、换端口或清除站点数据后可能看不到原曲库，需要保留原文件。
- 浏览器自动播放策略、输出设备和系统中断都会影响首音延迟与恢复；仓库文档没有给出跨设备延迟数据，材料未说明，需要实机测量。
- 当前公开形态是静态 Web；Electron、Flutter 和云端曲库是规划或后续评估，不在现有主链路里。

## 参考来源

### 相关高星 GitHub 仓库

- [spotify/basic-pitch](https://github.com/spotify/basic-pitch)：轻量音频转 MIDI 模型，可对照理解音高检测、复调识别与本文的识谱边界。
- [timcsy/demucs-web](https://github.com/timcsy/demucs-web)：浏览器内 Demucs 分轨实现，可对照理解 WebGPU/WASM 推理与模型加载。
- [Tonejs/Tone.js](https://github.com/Tonejs/Tone.js)：Web Audio 交互音乐框架，可对照 Transport、预调度与合成器的另一种抽象方式。

### 相关深度文章与官方资料

- [A tale of two clocks](https://web.dev/articles/audio-scheduling)：解释音频时钟、JavaScript 定时器与预调度窗口的取舍，对应本文的音频时钟机制。
- [MDN Web Audio API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API)：AudioContext、音频节点与音频图的基础说明，对应采样与混音部分。
- [MDN Using IndexedDB](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API/Using_IndexedDB)：事务、对象仓库与浏览器关闭时的中止语义，对应曲库事务与失败恢复。
