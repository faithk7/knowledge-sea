---
slug: mawari-pure-frontend-360-character-studio
title: Mawari：纯前端 360° 角色工坊的运行时与边界
summary: 从 BYOK 任务队列、单遍 rVFC 解码到 IndexedDB 与 Canvas 展台，拆解 Mawari 如何把 360° 角色生成、抽帧和展示全部放进浏览器。
topics:
- open-source
tags:
- architecture
- typescript
- react
- canvas
- frontend
language: zh
status: published
access: free
published_at: 2026-12-26T08:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/haskaomni/mawari
  references: []
  generated_at: 2026-12-26T08:45:14.216Z
---

## 核心结论

```mermaid
flowchart TD
  accTitle: 角色从输入到伪3D展示的本地流程
  N0["文本或照片"]
  N1["正面全身图"]
  N2["视频首帧与尾帧"]
  N3["浏览器运动分析"]
  N4["120帧重采样"]
  N5["去背与伪3D展示"]
  N0 -->|"生成"| N1
  N1 -->|"同一张图作首尾帧"| N2
  N2 -->|"本地解码分析"| N3
  N3 -->|"按进度重采样"| N4
  N4 -->|"去背并展示"| N5
```

**Mawari（回り）** 是一个纯前端、BYOK 的 360° 角色工坊：文本或照片先生成正面全身图，再把同一张图同时作为视频首帧与尾帧，浏览器本地完成运动分析、120 帧重采样、去背与伪 3D 展示。它的关键不在“没有后端”，而在把任务生命周期、网络适配、视频解码、帧编码和本地存储拆成可回退的浏览器运行时。

- ==首帧和尾帧必须来自同一张正面图==，否则循环处会出现姿态或服装跳变。
- ==单遍播放只负责命中目标帧，未命中的帧由精确 seek 补齐==，不能让一次播放失败毁掉整批结果。
- ==运动重采样必须排除区间终点==，第 119 帧与第 0 帧之间才恰好相差一份运动量。
- ==抽帧编码绝不落盘 PNG，WebP 失败时必须降级 JPEG==；IndexedDB 的 meta 与 payload 必须在同一个事务中提交。
- 仓库自带的 9 个测试文件、66 项测试全部通过，`npm run typecheck` 与 `npm run build` 也通过；本文的性能判断只引用仓库报告与源码事实，iOS 真机数据在材料中仍标注为待验证。

## 背景

Mawari 选择“多帧转盘”而不是“重建真实 3D 网格”，是典型的生成式内容折中。从源码与文档可以推断：单张正面图经图生视频得到一圈旋转，浏览器只需把 120 张图按角度映射，就能获得可拖动、可缩放、可导出的 360° 观感；代价是视角固定、不能自由环绕，且质量高度依赖首尾帧锁定与抽帧均匀性。

| 约束 | 仓库中的表现 | 对架构的影响 |
| --- | --- | --- |
| 无后端 | `README.md` 声明 100% 纯前端；`src/` 没有服务端目录 | 任务状态、API Key、资产与导出全部在浏览器内完成 |
| BYOK | `RelayConfig` 保存中转站地址、Key、模型与视频字段映射 | 网络层必须适配多种“OpenAI 兼容但视频字段不同”的接口 |
| 跨域 | `downloadVideoBlob` 捕获 `CorsVideoDownloadError` | 视频下载失败必须变成可操作的“手动下载后导入”分支 |
| 移动端内存 | `REPORT.md` 记录 iOS Safari 的 WebP 静默降级与解码器配额问题 | 抽帧必须限制并发、避免 PNG、及时释放 video/canvas |
| 本地持久化 | IndexedDB 分 `assets_meta` 与 `assets_payload` 两表 | 大对象与列表元数据分离，列表不直接携带 120 帧 |

需要指出一处**路线差异**：`docs/02` 建议加薄代理，但 `src/` 没有 `/api/relay/*`，而是浏览器直连并支持可选 `corsProxyUrl`。==本文以源码实现为准==，代理方案只在实践建议中讨论。

::warning[API Key 由 saveRelayConfig 强制写入 localStorage，并随请求直发用户配置的中转站；如果填写第三方 CORS 代理，该代理也能看到请求与密钥]

## 深入分析

以下按“系统全景 → 核心组件 → 核心运行链路 → 关键机制”四层展开，沿同一条“文本生成角色并入库”的用例推进。文中源码路径与符号均来自 `haskaomni/mawari` 当前 `src/`，测试与构建结果来自本地复跑。

## 系统全景

```mermaid
flowchart TD
  accTitle: 角色生成到本地藏馆的完整用例流程
  N0["用户输入角色描述"]
  N1["9:16正面全身图"]
  N2["提交360视频任务"]
  N3["轮询并下载MP4"]
  N4["浏览器运动分析与裁尾"]
  N5["按进度抽120帧"]
  N6["写入本地藏馆"]
  N7["展台拖动查看"]
  N0 -->|"生成"| N1
  N1 -->|"确认后提交"| N2
  N2 -->|"轮询并下载"| N3
  N3 -->|"分析运动并裁尾"| N4
  N4 -->|"按进度抽120帧"| N5
  N5 -->|"写入本地藏馆"| N6
  N6 -->|"拖动查看"| N7
```

一个典型用例是：用户输入“银发、蓝眼、白衬衫、黑色短裙”的角色描述，得到一张 9:16 正面全身图；确认后提交 360° 视频任务，等待轮询并下载 MP4；浏览器分析运动、裁掉静止尾巴、按运动进度抽出 120 帧；最后写入本地藏馆，并在展台上拖动查看。用户希望“关掉创作弹窗后任务继续跑”，也希望“换手机或刷新后至少能恢复远程视频任务”。

```mermaid
flowchart TD
    accTitle: 纯前端运行时的组件边界
    subgraph Browser[浏览器进程]
        UI([创作弹窗]):::entry --> Q[后台任务队列]:::core
        Q --> R[中转适配器]:::core
        Q --> F[抽帧与解码]:::core
        Q --> V[(本地藏馆)]:::store
        S[3D 展台]:::core --> V
    end
    subgraph External[外部依赖]
        API[(用户中转站)]:::external
        IDB[(IndexedDB)]:::store
    end
    R -->|HTTPS| API
    V -->|事务| IDB
```

读图时先看浏览器内的五块：`UI` 只负责采集与绑定任务，`Q` 拥有任务状态，`R` 只做请求归一化，`F` 只做本地解码与编码，`V` 只做持久化；`S` 从 `V` 取对象 URL，不直接访问网络。唯一的外部依赖是 `API`，而 `IDB` 是唯一的持久层。

```mermaid
classDiagram
  accTitle: 状态归属如何隔离弹窗与高频动画
  class N0["状态归属"]
  class N1["CreatorModal"]
  class N2["BackgroundTaskQueue"]
  class N3["Q"]
  class N4["任务对象与AbortController"]
  class N5["S"]
  class N6["ref与rAF"]
  class N7["React整棵树"]
  N0 ..> N1 : 可卸载
  N0 ..> N2 : 必须常驻
  N0 ..> N3 : 任务与取消控制归Q
  N3 ..> N4 : 持有
  N0 ..> N5 : 高频动画隔离
  N5 ..> N6 : 存入ref与rAF
  N5 ..> N7 : 不触发整树重渲染
```

这种划分让“关闭弹窗”不会取消任务，因为任务对象和 `AbortController` 都在 `Q` 中；也让“解码卡顿”不会触发 React 整棵树重渲染，因为 `S` 把高频动画放在 `ref` 与 `requestAnimationFrame` 里。==状态归属比文件归属更重要==：`CreatorModal` 可以卸载，`BackgroundTaskQueue` 必须常驻。

| 子系统 | 组件/入口 | 主要功能 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 创作编排 | `CreatorModal` | 采集文本/照片/视频，触发任务 | 用户 | 输入 → `CreationTask` | 仅本地表单草稿 | `src/components/CreatorModal.tsx` |
| 创作编排 | `BackgroundTaskQueue` | 任务生命周期、取消、串行解码锁、恢复 | `App`、`CreatorModal` | `CreationTask` → 事件与回调 | 内存 `tasks` Map、`sessionStorage` 远程任务号 | `src/services/taskQueue.ts` |
| BYOK | `relayClient` / `relayConfig` | 图像/视频请求、轮询、下载、URL 与字段归一化 | 任务队列 | `RelayConfig` + `Blob` → `Blob` / `taskId` | 配置在 `localStorage` | `src/services/relayClient.ts`、`relayConfig.ts` |
| 视频处理 | `videoFramePump` / `frameExtractor` | 解码计划、单遍播放、seek 回退、编码 | 任务队列 | 视频 `Blob` → 帧 `Blob[]` + `MotionStats` | 临时 video/canvas | `src/lib/videoFramePump.ts`、`frameExtractor.ts` |
| 视频处理 | `motionAnalyzer` | 运动统计、裁尾、闭合评分、重采样、反向 | 任务队列、创作弹窗 | `MotionStats` → 区间与小数帧号 | 纯函数，无持久状态 | `src/lib/motionAnalyzer.ts` |
| 存储与导出 | `vaultStorage` | IndexedDB 元数据、帧、草稿、历史记录 | 任务队列、`App` | `Blob[]` → `CharacterAsset` | IndexedDB 与对象 URL 池 | `src/services/vaultStorage.ts` |
| 存储与导出 | `exportHtml` / `assetArchive` / `stageRecorder` | 单文件 HTML、ZIP、画布录制 | `App`、展台 | `CharacterAsset` / `Canvas` → 下载 `Blob` | 浏览器下载 | `src/utils/exportHtml.ts`、`assetArchive.ts`、`stageRecorder.ts` |
| 展台 | `Stage3DViewport` / `stageCamera` | 帧绘制、交互、缩放、取景 | `App` | `CharacterAsset` + `StageSettings` → Canvas | React refs 与离屏 canvas | `src/components/Stage3DViewport.tsx`、`src/lib/stageCamera.ts` |
| 展台 | `localMatting` | 边缘连通去背、上传预处理、纯白净化 | 展台、任务队列 | `ImageData` → Alpha 蒙版 / `Blob` | 无持久状态 | `src/lib/localMatting.ts` |

```mermaid
classDiagram
    accTitle: 核心任务与资产类型依赖
    class CreationTask {
        +string id
        +CreationTaskPhase phase
        +Blob videoBlob
        +MotionStats motionStats
    }
    class CharacterAsset {
        +string id
        +string[] frames
        +number loopStart
    }
    class MotionStats {
        +number[] diffPrev
        +number[] diffTo0
    }
    class LoopDetectionResult {
        +number start
        +number end
        +string closureQuality
    }
    class RelayConfig {
        +string baseUrl
        +string apiKey
        +string videoAdapterPreset
    }
    class BackgroundTaskQueue {
        +createBaseTask()
        +startVideoGeneration()
        +withVideoDecoderLock()
    }
    class FrameExtractor {
        <<module>>
        +analyzeVideoMotion()
        +extractResampledFrames()
    }
    BackgroundTaskQueue ..> CreationTask : 管理
    CreationTask *-- MotionStats : 持有
    CreationTask ..> LoopDetectionResult : 持有
    CreationTask ..> CharacterAsset : 入库产出
    FrameExtractor ..> MotionStats : 生成
    BackgroundTaskQueue ..> FrameExtractor : 调用
    BackgroundTaskQueue ..> RelayConfig : 读取
```

这张类图不是继承体系，而是把函数式模块映射成“类型—模块”关系。`CreationTask.phase` 的联合类型让 UI 能穷举阶段，但 `portraitBlob`、`videoBlob`、`motionStats` 都是可选字段；==阶段与 Blob 的对应关系只能靠运行时检查==。`RelayConfig` 只保证字段存在，是否支持尾帧由 `doesConfigSupportLastFrame` 在运行时判断。

`MotionStats` 与 `LoopDetectionResult` 是纯函数产物，可用样例视频做回归测试；`FrameExtractor` 与队列是依赖关系，不是组合关系。`CharacterAsset` 由任务入库产出，但一个任务可能重试多次，最终只产出一个资产。

| 边界 | 分开的理由 | 合并后的具体故障 |
| --- | --- | --- |
| UI 与任务队列 | 弹窗可关闭，任务需继续 | 关闭弹窗即取消轮询，用户丢失已付费的视频任务 |
| 网络与解码 | CORS/轮询失败不应污染本地解码状态 | 网络错误让视频解码器停在半初始化状态，重试需刷新页面 |
| 解码与编码 | 解码顺序与编码并发是两种资源约束 | 编码慢时阻塞视频播放，或 120 张 canvas 同时分配导致移动端内存峰值 |
| 存储与展台 | 资产格式稳定，展示可替换 | 换主题或改交互就要迁移 IndexedDB，或封面列表被迫加载整套帧 |

::principle[把浏览器当运行时，而不是当渲染层：任务、锁、回退、资源释放都要有明确归属]

## 核心组件逐一拆解

### 子系统一：创作编排与 BYOK

这一层只回答三个问题：用户怎么把输入变成任务，任务由谁推进，网络差异如何收敛到统一结果。`CreatorModal`、`BackgroundTaskQueue`、`relayClient` 分别承担入口、生命周期和协议适配，三者共享同一个 `CreationTask` 数据契约。

#### 组件：CreatorModal

读图目标：三种输入如何在不拥有任务状态的前提下汇入同一个队列。

```mermaid
flowchart TD
    accTitle: 三种输入如何汇入统一任务
    A([文本描述]):::entry --> D[统一任务草稿]:::core
    B([上传照片]):::entry --> C{预处理方式}:::core
    C -->|本地抠图| D
    C -->|AI 影棚化| D
    C -->|直接使用| D
    E([本地视频]):::entry --> F[直接分析]:::async
    D --> G[(任务队列)]:::store
    F --> G
```

`CreatorModal` 的职责边界是“采集 + 展示 + 把动作翻译成队列调用”。它不持有 `remoteTaskId`、不轮询、不写 IndexedDB；文本、照片、视频三种入口最终都落到 `taskQueue` 的某个 `start*` 方法上。这样用户在生成中途关闭弹窗，任务仍留在队列里，左侧任务架可以重新打开它。

```mermaid
flowchart TD
  accTitle: CreatorModal 如何创建任务
  N0["照片入口"]
  N1["本地抠图"]
  N2["AI 影棚化"]
  N3["直接使用"]
  N4["视频入口"]
  N5["任务 ID + 阶段"]
  N0 -->|"startLocalCutoutTask"| N1
  N0 -->|"startAiCutoutTask"| N2
  N0 -->|"复用现成任务"| N3
  N0 -->|"startVideoImportTask"| N4
  N1 -->|"输出任务 ID + 阶段"| N5
  N2 -->|"输出任务 ID + 阶段"| N5
  N3 -->|"输出任务 ID + 阶段"| N5
  N4 -->|"输出任务 ID + 阶段"| N5
```

照片入口多一个预处理判断：本地抠图走 `startLocalCutoutTask`，AI 影棚化走 `startAiCutoutTask`，直接使用则复用 `createReadyPortraitTask`。视频入口跳过正面图，直接 `startVideoImportTask` 进入分析；三条路径的输出都只是“任务 ID + 阶段”。

| 用法 | 触发条件 | 调用入口 | 输入 | 输出或副作用 | 失败处理 |
| --- | --- | --- | --- | --- | --- |
| 文本生成正面图 | 已配置 Key，点击生成 | `handleGenerateTextPortrait` | 风格、描述、是否净化纯白底 | 生成 `portrait_ready` 任务，写入历史肖像 | 队列标记 `failed`，保留错误文案 |
| 照片本地抠图 | 上传照片后选择本地预处理 | `handleRunLocalCutout` | 图片 Blob、容差、羽化 | 得到 720×1280 影棚图，进入确认 | 本地解码失败标记 `failed`，可重新上传 |
| 照片 AI 影棚化 | 已配置 Key，选择 AI 预处理 | `handleRunAiCutout` | 图片 Blob、模式、提示词 | 调用图像编辑接口，得到影棚图 | 接口错误显示可读原因，任务可重试 |
| 导入本地视频 | 拖入 MP4/WebM/MOV | `handleImportVideoFile` | 视频 Blob、文件名 | 直接进入 `analyzing_video` | 解码失败标记 `failed`，不写库 |
| 复用预设或历史图 | 点击预设/历史记录 | `createReadyPortraitTask` | 已有图片 Blob | 跳过生图，直接进入 `portrait_ready` | 仅需确认或继续生成视频 |

```ts
// src/components/CreatorModal.tsx：界面只收集输入并把任务交给队列
// 节选，注释为讲解补充；变量名做了可读性简化
const handleGenerateTextPortrait = () => {
  if (!hasKey) { onOpenSettings(); return; }
  const created = taskQueue.startTextPortraitTask(relayConfig, {
    name: assetName.trim() || '文生角色',
    style, description, autoPureWhite,
  }, activeTask?.id);
  onBindTaskId(created.id); // 只绑定任务 id，阶段与 Blob 由队列拥有
};

const handleStartVideoGeneration = () => {
  if (!activeTask || !activeTask.portraitBlob) {
    setDraftError(t('creator.errNeedPortrait')); return;
  }
  if (!hasKey) { onOpenSettings(); return; }
  taskQueue.startVideoGeneration(activeTask.id, relayConfig);
};
```

这段代码守住“UI 不直接改阶段”的不变量：

- `startTextPortraitTask` 立即把任务置为 `generating_portrait` 并返回，后续由队列的 `patchTask` 写入。
- 组件卸载后异步闭包仍持有任务 ID；`handleStartVideoGeneration` 只做前置校验，提交、轮询、下载、分析都在队列内部完成。

**设计与实践**

- 核心设计：把“输入收集”和“任务推进”拆开，UI 只做幂等的前置校验与任务绑定。
- 必须守住：==界面组件不得直接写任务阶段或持有远程任务号==，否则关闭弹窗、切换标签会丢状态。
- 迁移实践：适用于多步骤、可关闭、耗时的生成流程；代价是要维护任务队列与订阅机制。更简单的替代是单请求同步表单，但会牺牲后台继续与并发能力；最小契约是“任务 ID + 阶段 + 取消句柄”。
- 边界测试：启动视频生成后立即关闭弹窗，断言任务仍处于 `generating_video` 且轮询继续；再点取消，断言后续回调不再写入队列或 IndexedDB。

#### 组件：BackgroundTaskQueue

读图目标：任务在“运行、等待确认、失败、入库”之间如何流转，以及谁负责清理。

```mermaid
flowchart TD
    accTitle: 后台任务如何调度与清理
    A([界面创建任务]):::entry --> B[写入任务表]:::store
    B --> C{任务类型}:::core
    C -->|生图或抠图| D[异步请求]:::async
    C -->|视频| E[提交并轮询]:::async
    D --> F{需要确认}:::warn
    E --> F
    F -->|是| G[保留任务等待]:::warn
    F -->|否| H([入库并移除]):::ok
```

`BackgroundTaskQueue` 是一个单例：内部用 `tasks` Map 保存任务，用 `controllers` Map 保存每个任务的 `AbortController`，用 `listeners` 通知 React 订阅者。它暴露 `subscribe` / `getTasks` 给 `useSyncExternalStore`，所以任务进度更新不需要把队列塞进 React 状态。`isTaskRunning` 与 `isTaskActionNeeded` 把阶段分成“后台继续跑”和“等用户点确认”两类。

图里的“需要确认”对应 `portrait_ready`、`ready_to_extract`、`cors_blocked` 三个可操作阶段，不会自动往下走。

- 入库后 `removeTaskCleanup` 撤销 `portraitUrl`、`uploadedUrl` 等对象 URL，并从 Map 删除任务。
- 取消时 `cancelAndRemoveTask` 先 `abort` 再清理，异步闭包用 `if (signal.aborted) return` 阻止后续写入。

| 阶段 | 是否运行中 | 是否等待用户 | 刷新后的恢复能力 |
| --- | --- | --- | --- |
| `generating_portrait` | 是 | 否 | 否，Blob 与提示词只在内存 |
| `portrait_ready` | 否 | 是 | 否，需重新上传或重新生成 |
| `generating_video` | 是 | 否 | 仅当有 `remoteTaskId` 时恢复为“待恢复轮询” |
| `cors_blocked` | 否 | 是 | 否，但保留直链，可手动下载后导入 |
| `analyzing_video` | 是 | 否 | 否，视频 Blob 只在内存 |
| `ready_to_extract` | 否 | 是 | 否，运动统计只在内存 |
| `extracting_frames` | 是 | 否 | 否，已抽帧只在内存 |
| `failed` | 否 | 否 | 只有远程视频任务会被恢复为“待恢复” |

```ts
// src/services/taskQueue.ts：串行化本地视频解码器
// 节选，注释为讲解补充
async withVideoDecoderLock<T>(taskId: string, fn: () => Promise<T>, signal?: AbortSignal) {
  const effectiveSignal = signal ?? this.controllers.get(taskId)?.signal;
  if (effectiveSignal?.aborted) throw createAbortError();

  const prev = this.videoDecoderTail;
  let releaseCurrent!: () => void;
  const currentDone = new Promise<void>((res) => { releaseCurrent = res; });
  // 先接上尾指针再等待前序；取消的等待者不能让后来者绕过前序任务
  this.videoDecoderTail = prev.catch(() => {}).then(() => currentDone);

  try {
    await this.waitForPrevOrAbort(prev, effectiveSignal);
    if (effectiveSignal?.aborted) throw createAbortError();
    return await fn(); // 只有拿到锁的任务才创建 video 与 canvas
  } finally {
    releaseCurrent(); // 成功、失败、取消都必须释放尾指针
  }
}
```

这个锁解决的是视频解码器资源竞争：分析与抽帧都会创建隐藏 `<video>` 与多张 canvas，并行两个角色容易触发移动端解码器配额或显存峰值。

- 锁把“创建 video → 播放/seek → 编码 → 释放”整段串行化；排队取消直接抛 `AbortError`，不进入 `fn()`。
- ==尾指针的链式赋值在等待前完成==，所以等待者取消不会让后续任务跳过前序任务。

**设计与实践**

- 核心设计：用一个常驻单例持有任务与取消句柄，React 只订阅快照；解码资源用串行锁保护。
- 必须守住：==取消必须传播到异步闭包与排队等待者==，且清理对象 URL；否则会留下不可见的后台写入。
- 迁移实践：适用于浏览器内多任务共享稀缺硬件资源的场景；代价是任务只能串行解码，吞吐受限。更简单的替代是“一次只允许一个任务”，但会失去后台队列体验；最小契约是“任务 ID 可取消 + 锁可重入释放 + 失败可观察”。
- 边界测试：让任务 A 持有解码锁，任务 B 排队后取消，任务 C 再排队；断言 B 的 `fn` 未执行，C 仍等 A 释放后才执行。另测取消后对象 URL 被 `revokeObjectURL`。

#### 组件：RelayClient 与 RelayConfig

读图目标：不同中转站的图像/视频协议如何被收敛为两种结果：Blob 或任务号。

```mermaid
flowchart TD
    accTitle: BYOK 适配器如何归一化请求
    A([RelayConfig]):::entry --> B{请求类型}:::core
    B -->|图像| C[图像接口]:::core
    B -->|视频| D[首尾帧字段映射]:::core
    C --> H([返回 Blob]):::ok
    D --> F([taskId 或直链]):::ok
    F --> G{状态查询}:::core
    G -->|成功| H
    G -->|失败| I([错误归一化]):::danger
```

`relayConfig` 把 Base URL、Key、模型、视频适配预设和自定义字段放在一个可序列化对象里；`relayClient` 不保存配置，每次调用由队列传入 `RelayConfig`。`normalizeRelayUrl` 会去掉用户误粘贴的 `/chat/completions`、`/videos` 等尾路径，并在 Base URL 已带 `/v1` 时避免拼成 `/v1/v1`。`applyCorsProxy` 支持 `{url}` 模板或前缀拼接，这是纯前端路线下唯一的“代理”入口。

视频侧有三套预设：

- `openai-multipart` 用 FormData 与 `input_reference`，默认没有尾帧字段，界面会提示循环可能跳变。
- `json-first-last` 用 JSON 字段分别传首尾帧；`json-images-array` 用 `images: [first, last]`。
- `doesConfigSupportLastFrame` 只在字段存在或数组模式下返回 true；轮询默认 4 秒、最长 15 分钟，429/5xx 退避到最多 20 秒。

| 适配预设 | 请求格式 | 首帧字段 | 尾帧字段 | 备注 |
| --- | --- | --- | --- | --- |
| `openai-multipart` | FormData | `input_reference` | 空 | 默认只锁首帧，循环闭合依赖提示词 |
| `json-first-last` | JSON | `first_frame_image` | `last_frame_image` | 仓库默认预设，适合首尾帧模型 |
| `json-images-array` | JSON | `images[0]` | `images[1]` | 部分中转站按数组顺序区分首尾 |
| `custom` | 可选 | 用户填写 | 用户填写 | 字段名与路径完全由用户负责 |

```ts
// src/services/relayConfig.ts：避免 /v1/v1 与误粘贴的端点路径
// 节选，原注释已翻译
export function normalizeRelayUrl(baseUrl: string, path: string): string {
  let cleanBase = baseUrl.trim().replace(/\/+$/, '');
  if (!cleanBase) return '';
  cleanBase = cleanBase
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/images\/generations$/i, '')
    .replace(/\/images\/edits$/i, '')
    .replace(/\/models$/i, '')
    .replace(/\/videos$/i, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  // 如果 Base URL 已经带版本号，就把路径里的版本前缀剥掉
  if (/\/v\d+$/i.test(cleanBase) && /^\/v\d+\//i.test(normalizedPath)) {
    return `${cleanBase}${normalizedPath.replace(/^\/v\d+/i, '')}`;
  }
  return `${cleanBase}${normalizedPath}`;
}
```

```mermaid
flowchart TD
  accTitle: RelayClient 如何归一化并处理错误
  N0["RelayClient"]
  N1["Base URL 归一化"]
  N2["buildReadableError"]
  N3["401/402/404/429/5xx"]
  N4["CORS 错误"]
  N5["AbortError"]
  N6["corsProxyUrl"]
  N0 -->|"避免 /v1/v1/videos"| N1
  N0 -->|"捕获请求错误"| N2
  N2 -->|"翻译中文提示"| N3
  N2 -->|"识别 CORS 错误"| N4
  N4 -->|"提示配置"| N6
  N2 -->|"原样抛出"| N5
```

这段归一化解决最常见的接入错误：Base URL 已含 `/v1` 或误粘贴完整端点，导致请求变成 `/v1/v1/videos`。`buildReadableError` 把 401/402/404/429/5xx 翻译成中文提示；网络失败若像 CORS 错误，会提示配置 `corsProxyUrl`，而 `AbortError` 原样抛出。

**设计与实践**

- 核心设计：把协议差异集中在配置与适配器，任务队列只消费“Blob / taskId / 进度 / 错误”。
- 必须守住：==同一张正面图必须同时传给首帧与尾帧字段==；无法锁尾帧时要在界面明示循环风险。
- 迁移实践：适用于“多个上游 API 字段不同、但语义相近”的场景；代价是配置项多、用户可能填错。更简单的替代是只支持一种标准协议；最小契约是“URL 归一化 + 首尾帧映射 + 错误分类”。
- 边界测试：用 Base URL 为 `https://x/v1` 调用 `normalizeRelayUrl`，断言结果为 `https://x/v1/videos`；用不支持尾帧的配置调用 `doesConfigSupportLastFrame`，断言返回 false 且界面出现风险提示。

**设计与实践：子系统小结**

- 分工与共同保证：`CreatorModal` 把输入变成任务，`BackgroundTaskQueue` 保证任务可取消、可恢复、解码串行，`relayClient` 保证上游差异不泄漏到 UI；三者共同保证“关掉弹窗任务不丢、网络错误可读、资源不并发争抢”。
- 设计取舍：任务队列与取消句柄都在内存，换取零后端与简单部署；代价是刷新后只能恢复远程视频任务，不能恢复本地 Blob。
- 迁移实践：先把“任务 ID、阶段、取消、错误”四个契约定下来，再决定是否加持久化；更简单的替代是用单任务状态机，但无法支持后台并发。
- 边界测试：生成视频过程中刷新页面，断言 `restoreFromSession` 只恢复带 `remoteTaskId` 的任务，且恢复后的任务处于可点击“继续轮询”的状态；没有远程 ID 的任务不会伪造进度。

### 子系统二：视频分析、抽帧与编码

这一层把“浏览器能播放的视频”变成“可按角度索引的帧序列”。`videoFramePump` 负责低成本命中目标帧，`frameExtractor` 负责编码与释放资源，`motionAnalyzer` 负责抽哪些帧；三者都用纯数据或可注入的 `videoDecodeHooks` 暴露边界。

#### 组件：VideoFramePump

读图目标：单遍播放如何用帧号匹配目标，以及失败时把哪些工作留给精确 seek。

```mermaid
flowchart TD
    accTitle: 单遍播放如何命中目标帧
    A([开始播放]):::entry --> B{支持 rVFC}:::core
    B -->|否| I([返回泵结果]):::warn
    B -->|是| C[按帧号归并目标]:::core
    C --> D{时间命中}:::core
    D -->|命中| E[回调并绘制]:::async
    D -->|跳过| G[记录缺失帧]:::warn
    E --> H{仍有目标}:::core
    G --> H
    H -->|是| D
    H -->|否| I
```

`videoFramePump` 的核心不是“播放视频”，而是“把任意顺序的目标时间戳变成一次升序播放”。`buildDecodePlan` 先按时间排序并去重，同时保留每个时间戳对应的原始下标；`pumpFrames` 再把时间戳按 `round(time * fps)` 归并成帧号，用 `requestVideoFrameCallback` 的 `mediaTime` 与首帧锚点计算相对帧号。这样反向旋转的降序帧号也能在一次升序解码后按原下标回填。

播放中被跳过的帧不会让整批失败：`pumpFrames` 把它们记入 `missing`，调用方只需对这些帧做精确 seek。只有不支持 rVFC、`play()` 被拒、超时、时间戳回退等“无法可靠播放”的情况，才返回 `{ ok: false }`，由调用方整批回退。超时也不是静默成功，而是把未覆盖的目标交给 `missing`。

```ts
// src/lib/videoFramePump.ts：把目标时间戳整理成升序去重计划
// 节选，注释为讲解补充
export function buildDecodePlan(targetTimesSeconds: number[], dedupeEpsilon = 1e-5) {
  const entries = targetTimesSeconds.map((rawTime, index) => ({
    time: Number.isFinite(rawTime) ? Math.max(0, rawTime) : 0,
    index,
  }));
  entries.sort((a, b) => (a.time !== b.time ? a.time - b.time : a.index - b.index));
  const steps: DecodePlanStep[] = [];
  for (const entry of entries) {
    const last = steps[steps.length - 1];
    if (last && Math.abs(entry.time - last.time) <= dedupeEpsilon) {
      last.indices.push(entry.index); // 同一帧的多个输出复用一次解码
    } else {
      steps.push({ time: entry.time, indices: [entry.index] });
    }
  }
  return steps;
}
```

这个数据结构同时解决三个问题：降序输入、重复目标、原始下标回填。没有 `indices`，反向旋转或 120 帧里出现重复目标时，输出顺序会错；没有去重，同一帧会被反复绘制和编码，移动端编码开销会成倍增加。`dedupeEpsilon` 允许浮点误差内的目标合并，但不会把相邻视频帧合并。

| 失败原因 | `PumpResult` | 调用方行为 |
| --- | --- | --- |
| 浏览器没有 `requestVideoFrameCallback` | `{ ok: false, reason: 'no-rvfc' }` | 整批改用 `seekTo` |
| 自动播放策略或低电量拒绝 `play()` | `{ ok: false, reason: 'play-rejected' }` | 整批改用 `seekTo` |
| 播放时间戳回退或视频报错 | `{ ok: false, reason: 'non-monotonic' / 'video-error' }` | 停止泵，剩余目标交给 seek |
| 播放窗口超时 | `{ ok: true, missing: [...] }` | 只对缺失帧精确 seek |
| 播放中跳过某些帧 | `{ ok: true, missing: [...] }` | 只对缺失帧精确 seek |

**设计与实践**

- 核心设计：把“命中”和“补齐”拆成两个阶段，播放只负责低成本命中，seek 只负责少量缺失。
- 必须守住：==不能假设当前播放时间就是帧时间==；MP4 首帧 PTS 可能不是 0，必须用实测锚点计算相对帧号。
- 迁移实践：适用于浏览器内逐帧处理视频、又不想引入 WebCodecs/WASM 的场景；代价是仍受自动播放策略与解码器限制。更简单的替代是逐帧 seek，但 120 帧以上在移动端会很慢；最小契约是“升序计划 + 原始下标 + 可回填缺失列表”。
- 边界测试：构造目标时间戳乱序、重复、反向的输入，断言计划升序且 `indices` 完整；模拟 `play()` reject，断言返回 `play-rejected` 且不抛出未捕获异常；模拟跳过一帧，断言只把该帧放入 `missing`。

#### 组件：FrameExtractor

读图目标：抽帧编码如何在 WebP/JPEG 之间降级，并把并发限制在可承受范围。

```mermaid
flowchart TD
    accTitle: 抽帧编码如何控制格式与并发
    A([目标帧号]):::entry --> B{WebP 支持}:::core
    B -->|是| C[WebP 编码]:::core
    B -->|否| D[JPEG 降级]:::warn
    C --> E{仍为 PNG}:::core
    E -->|是| D
    E -->|否| F[写入帧数组]:::store
    D --> F
    F --> G{全部完成}:::core
    G -->|否| A
    G -->|是| H([返回 Blob 列表]):::ok
```

`frameExtractor` 有两条主路径：不混合时只把视频帧绘制到目标尺寸的 canvas 并编码；开启 `blend` 时，用 `prevDecodeSlot` 与 `currDecodeSlot` 两张解码画布，再用 `globalAlpha` 做叠化，避免 `getImageData` 的整帧回读。`FrameEncodePipeline` 维护两个编码槽位，最多同时编码 2 张；槽位耗尽时暂停视频，等编码完成再继续播放，形成背压。

格式探测是移动端兼容的关键：`detectFrameEncodeFormat` 用 1×1 canvas 探测 WebP 是否真的可用；`canvasToFrameBlob` 发现 WebP 实际产出 PNG 时改试 JPEG，JPEG 仍失败则抛错。这样 ==抽帧结果永远不会把 PNG 当 WebP 落盘==。

```ts
// src/lib/frameExtractor.ts：探测 WebP 并保证不输出 PNG
// 节选，注释为讲解补充
export function detectFrameEncodeFormat(): FrameEncodeMime {
  const canvas = document.createElement('canvas');
  canvas.width = 1; canvas.height = 1;
  try {
    const dataUrl = canvas.toDataURL('image/webp');
    return dataUrl.startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg';
  } catch {
    return 'image/jpeg';
  } finally {
    canvas.width = 0; canvas.height = 0;
  }
}

export async function canvasToFrameBlob(canvas: HTMLCanvasElement, mime: FrameEncodeMime, quality: number) {
  if (mime === 'image/webp') {
    const blob = await toBlobAsync(canvas, 'image/webp', quality);
    if (blob && blob.type.includes('webp') && !blob.type.includes('png')) return blob;
  }
  const jpeg = await toBlobAsync(canvas, 'image/jpeg', Math.min(0.92, quality + 0.02));
  if (!jpeg || jpeg.type.includes('png') || !/jpe?g/i.test(jpeg.type)) {
    throw new Error('导出 JPEG 帧失败：浏览器无法编码非 PNG 帧格式');
  }
  return jpeg;
}
```

`extractResampledFrames` 的收尾规则：

- 泵成功但有 `missing` 时，只对缺失帧 seek 补齐；泵失败或仍有空帧时，`drainAndReset` 后整批 seek。
- 无论哪条路径，`finally` 都释放编码槽位、解码画布与 `<video>`；`releaseVideoResource` 执行 `pause`、`removeAttribute('src')`、`load`、移出 DOM 与 `revokeObjectURL`。

| 模式 | 触发条件 | 解码策略 | 编码策略 | 适用与代价 |
| --- | --- | --- | --- | --- |
| 非混合 `blend=false` | 默认 | 单遍泵，缺失帧 seek | 最近原始帧，直接编码 | 清晰、快；快速运动可能有轻微阶梯感 |
| 混合 `blend=true` | 用户开启子帧混合 | 泵/seek 覆盖相邻帧 | 两张解码画布 + `globalAlpha` 叠化 | 更平滑；编码与解码工作量更大 |
| 反向 `reverseSpin` | 检测到人物先向画面右侧转 | 升序解码后按原下标回填 | 与普通模式相同 | 不改首帧，只改旋转方向 |

**设计与实践**

- 核心设计：用两个编码槽位把“解码”和“编码”重叠起来，同时用槽位数硬限制内存峰值。
- 必须守住：==任何编码失败都要清理槽位与临时 canvas==；不能输出 PNG 帧，也不能让 `<video>` 留在 DOM 中。
- 迁移实践：适用于浏览器端批量图片/视频帧处理；代价是主线程仍有编码开销，吞吐受 `toBlob` 限制。更简单的替代是串行编码，但长视频会明显变慢；最小契约是“格式探测 + 并发上限 + 失败清理”。
- 边界测试：模拟 `toBlob('image/webp')` 返回 PNG，断言自动改走 JPEG；模拟 3 个并发编码请求，断言同时进行的不超过 2 个；在 `AbortSignal` 触发后断言视频暂停、canvas 宽高归零、对象 URL 被撤销。

#### 组件：MotionAnalyzer

读图目标：运动曲线如何决定循环区间，以及为什么重采样不是按时间均匀取帧。

```mermaid
flowchart TD
    accTitle: 运动曲线如何决定循环区间
    A([MotionStats]):::entry --> B[平滑相邻帧差]:::core
    B --> C{片尾静止}:::core
    C -->|是| D[裁掉静止尾]:::core
    C -->|否| E[保留最后一帧]:::core
    D --> F[累计运动弧长]:::core
    E --> F
    F --> G[等距取 120 个目标]:::core
    G --> H([返回小数帧号]):::ok
```

`motionAnalyzer` 全部是纯函数。`detectLoop` 先对 `diffPrev` 做 5 帧平滑，取中间 50% 的中位数作为参考速度；片头只跳过“与第 0 帧几乎相同且速度极低”的重复帧；片尾若最后 4 帧的中位速度低于参考速度的 8%，则裁到“回到正面”的帧，否则保留最后一帧。`closureGap` 用末帧与首帧的差异衡量闭合质量，并按 `closureGap / meanStep` 分三档。

```mermaid
flowchart TD
  accTitle: motionResample 如何等距取点并避开末端
  N0["motionResample"]
  N1["循环区间"]
  N2["diffPrev"]
  N3["等距 count 个目标"]
  N4["最后目标位置"]
  N5["区间末端"]
  N0 -->|"遍历循环区间"| N1
  N1 -->|"累加 diffPrev"| N2
  N2 -->|"在 0 到 total 等距取"| N3
  N3 -->|"由 endpoint False 决定"| N4
  N4 -->|"不重复取末端"| N5
```

`motionResample` 在循环区间内累加 `diffPrev`，在 `[0, total)` 上等距取 `count` 个目标；`endpoint=False` 让最后一个目标落在 `total * (count-1) / count`，不会重复取区间末端。`orderTurntableFrames` 只在反向时翻转第 1 帧之后的顺序，保持第 0 帧是正面。

```ts
// src/lib/motionAnalyzer.ts：按累计运动弧长重采样，而不是按时间
// 节选，注释为讲解补充
export function motionResample(stats: MotionStats, start: number, end: number, count = 120) {
  const safeStart = Math.max(0, Math.min(stats.frameCount - 2, Math.round(start)));
  const safeEnd = Math.max(safeStart + 1, Math.min(stats.frameCount - 1, Math.round(end)));
  const cum: number[] = [0];
  for (let i = safeStart; i < safeEnd; i++) {
    cum.push(cum[cum.length - 1] + Math.max(0, stats.diffPrev[i] ?? 0));
  }
  const total = cum[cum.length - 1];
  if (total <= 1e-8) {
    // 近乎静止时退化为按时间均匀采样，避免除零
    return Array.from({ length: count }, (_, k) => safeStart + ((safeEnd - safeStart) * k) / count);
  }
  const out = new Array<number>(count);
  let lo = 0;
  for (let k = 0; k < count; k++) {
    const target = (total * k) / count; // endpoint=False，循环处不重复
    while (lo < cum.length - 2 && cum[lo + 1] < target) lo++;
    const span = cum[lo + 1] - cum[lo];
    out[k] = safeStart + lo + (span > 0 ? (target - cum[lo]) / span : 0);
  }
  return out;
}
```

```mermaid
flowchart TD
  accTitle: 为何按累计运动量取帧
  N0["视频"]
  N1["按时间取帧"]
  N2["按累计运动量取帧"]
  N3["拖动时中间快两头慢"]
  N4["每帧视角变化近似相同"]
  N5["分析阶段完整扫视频"]
  N6["缩略图尺寸与噪声"]
  N7["画面大量独立运动"]
  N0 -->|"开头结尾慢中间快"| N1
  N1 -->|"导致拖动速度不均"| N3
  N0 -->|"累加 diffPrev"| N2
  N2 -->|"运动量均匀"| N4
  N2 -->|"分析阶段完整扫描"| N5
  N2 -->|"质量受尺寸与噪声影响"| N6
  N2 -->|"不适合大量独立运动"| N7
```

这段实现把“角度均匀”换成“运动量均匀”。如果视频开头和结尾转得慢、中间转得快，按时间取帧会让拖动时中间快、两头慢；按累计运动量取帧，则每帧代表近似相同的视角变化。代价是需要在分析阶段完整扫一遍视频，且 `diffPrev` 的质量受缩略图尺寸与噪声影响；它适合转盘类视频，不适合画面本身有大量独立运动的场景。

| 闭合质量 | 判定条件 | 观感与处理 |
| --- | --- | --- |
| `good` | `closureGap / meanStep <= 2.6` 或 `closureGap <= 1.2` | 循环处基本无缝，可直接入库 |
| `fair` | `closureGap / meanStep <= 5.5` 或 `closureGap <= 3.5` | 可能有轻微跳变，界面提示但允许继续 |
| `jump` | 超过上述阈值 | 首尾姿态差异明显，建议重新生成或手动调区间 |

**设计与实践**

- 核心设计：把“裁尾、闭合评分、重采样、方向翻转”做成可单独测试的纯函数，输入输出都是数字数组。
- 必须守住：==区间终点不能被重复计入循环==；否则第 0 帧会在接缝处出现两次，快速拖动时停顿。
- 迁移实践：适用于周期性动作或转盘的离线重采样；代价是需要先完整分析一遍，且对运动噪声敏感。更简单的替代是按固定帧率抽帧，但速度不均匀时会破坏手感；最小契约是“累计运动量 + 目标数量 + 首帧固定”。
- 边界测试：用样例视频断言 `detectLoop` 得到 0..179 与 0..192 两个区间；构造恒定速度曲线，断言 120 个输出单调递增且首尾间隔约为总运动量的 1/120；构造近乎静止视频，断言走均匀回退而不除零。

**设计与实践：子系统小结**

- 分工与共同保证：`videoFramePump` 负责低成本命中，`frameExtractor` 负责格式安全与资源上限，`motionAnalyzer` 负责时间到角度的均匀化；三者共同保证“同一段视频在桌面与移动端都能产出可循环的帧序列”。
- 设计取舍：优先使用浏览器原生 `<video>` 与 Canvas，不引入 FFmpeg/WASM；代价是受自动播放策略、解码器与编码格式差异约束，换来更小的包体与更低的启动成本。
- 迁移实践：先定义 `MotionStats` 与 `LoopDetectionResult` 这类纯数据契约，再决定用 rVFC 还是 WebCodecs；如果项目必须逐帧精确且可跨浏览器，WebCodecs 或 ffmpeg.wasm 更合适，但复杂度和体积更高。
- 边界测试：在“无 rVFC”“`play()` 被拒”“WebP 实际输出 PNG”三种环境下跑同一条抽帧用例，断言最终都得到非 PNG 的帧数组，且所有 `<video>` 已暂停并移出 DOM。

### 子系统三：本地存储与导出

这一层负责“把浏览器里的 Blob 变成可再次打开的资产”，以及“把资产带出浏览器”。它有两个方向：向内写 IndexedDB，向外导出单文件 HTML、ZIP 与录制视频。两者共享 `CharacterAsset` 作为边界对象，但写库关心事务与对象 URL，导出关心模板替换与二进制打包。

#### 组件：VaultStorage

读图目标：一次资产写入如何同时落 meta 与 payload，并在提交后生成可用的对象 URL。

```mermaid
flowchart TD
    accTitle: 资产如何写入 IndexedDB 并生成 URL
    A([帧 Blob 与元数据]):::entry --> B[生成缩略图]:::core
    B --> C[构造 meta 与 payload]:::core
    C --> D[(单事务写入两表)]:::store
    D --> E{事务完成}:::core
    E -->|是| F[创建 ObjectURL 池]:::core
    E -->|否| G[抛出错误]:::danger
    F --> H([返回 CharacterAsset]):::ok
```

`vaultStorage` 使用 `spinatelier_vault_v1` 数据库，版本 2，包含四个 store：`assets_meta`、`assets_payload`、`upload_drafts`、`generated_portraits`。资产写入时先由 `frontBlob` 生成 240×340 缩略图，再构造 `meta` 与 `payload`，在**同一个 readwrite 事务**里写入两张表。事务完成后才创建帧、封面与视频的对象 URL，并放入 `assetUrlPool`。

这样做的直接收益是：列表页只读 `assets_meta`，不加载 120 帧；只有打开某个资产时才读 `assets_payload` 并创建对象 URL。事务提交后再创建 URL，避免“URL 已存在但数据库写入失败”的悬空状态。==元数据与负载必须同事务提交==，否则会出现列表里看得见角色、点开却没有帧的半成品。

| Store | 内容 | 读取场景 | 写入场景 |
| --- | --- | --- | --- |
| `assets_meta` | 名称、风格、帧数、区间、闭合质量、缩略图 DataURL | 藏馆列表、排序 | 保存资产、更新元数据 |
| `assets_payload` | 帧 `Blob[]`、封面 `Blob`、原始视频 `Blob` | 打开展台、导出、备份 | 保存资产 |
| `upload_drafts` | 上传原图与缩略图，最多 12 条 | 上传草稿列表 | 上传时保存，超限淘汰 |
| `generated_portraits` | 生成肖像与缩略图，最多 24 条 | 历史肖像列表 | 生图成功后保存 |

```ts
// src/services/vaultStorage.ts：meta 与 payload 同事务提交
// 节选，注释为讲解补充
const tx = db.transaction([STORE_META, STORE_PAYLOAD], 'readwrite');
tx.objectStore(STORE_META).put(meta);
tx.objectStore(STORE_PAYLOAD).put(payload);
await txDone(tx); // 任一 store 失败都会让整个事务 abort

// 只有事务成功后才创建对象 URL，避免“URL 可用但数据没落盘”
revokeAssetUrls(id);
const frameUrls = input.frames.map((blob) => URL.createObjectURL(blob));
const frontUrl = input.frontBlob ? URL.createObjectURL(input.frontBlob) : frameUrls[0];
assetUrlPool.set(id, { frames: frameUrls, frontUrl, allUrls: [...] });
```

- 已知限制：`loadVaultCoverUrl` 读取整个 `assets_payload`，其中包含 120 帧与原始视频；`assets_meta` 虽有缩略图 DataURL，但部分路径仍会读 payload。仓库 `REPORT.md` 把“拆分 payload、按需读取封面、连接自愈”列为后续待办。

**设计与实践**

- 核心设计：列表元数据与大对象分表，写入用单事务，读取后按资产粒度缓存对象 URL。
- 必须守住：==写入失败时不能创建或暴露对象 URL==；删除资产时要同时撤销帧、封面、视频 URL。
- 迁移实践：适用于浏览器本地保存大量图片/视频 Blob；代价是 IndexedDB 配额与连接生命周期需要额外处理。更简单的替代是用 `localStorage` 存元数据、Blob 放内存，但刷新即丢；最小契约是“元数据可列表 + 大对象按需读 + 单事务提交”。
- 边界测试：让 `assets_payload` 写入抛错，断言 `assets_meta` 也没有提交、对象 URL 池没有新增项；删除资产后断言所有 `blob:` URL 都被 `revokeObjectURL`。

#### 组件：Export Pipeline

读图目标：同一份资产如何走向单文件 HTML、ZIP 资产包与全量备份三条导出路径。

```mermaid
flowchart TD
    accTitle: 资产如何导出为单文件与压缩包
    A([CharacterAsset]):::entry --> B{导出目标}:::core
    B -->|单文件| C[读取 viewer 模板]:::core
    B -->|压缩包| D[读取帧与清单]:::core
    C --> F[嵌入 Data URI]:::core
    F --> G([下载 HTML]):::ok
    D --> H[生成 ZIP]:::core
    H --> I([下载 ZIP]):::ok
```

`exportHtml` 的单文件导出会 `fetch('./viewer-template.html')`，确认模板含 `__FRAMES_JSON__` 占位符，然后把帧按 `orderTurntableFrames` 排序后转成 Data URI 数组，替换占位符并下载。`blobToDataUri` 以 0x8000 字节分块拼接，避免一次 `String.fromCharCode(...bytes)` 触发调用栈溢出。模板内部是独立的 Canvas 查看器，不依赖 React 运行时，所以导出的 HTML 可以离线打开。

`assetArchive` 用 JSZip 生成两类包：

- `spinatelier/v1` 资产包包含 `asset.meta.json`、`frames/frame_XXX`、`front.*` 与可选 `turntable.mp4`；`spinatelier-backup/v1` 再包一层 `backup.manifest.json`。
- `getImageExtensionFromMime` 把 `image/jpeg` 映射为 `.jpg`，避免 iOS 降级后的 JPEG 帧被命名成 `.webp`。
- `stageRecorder` 用 `canvas.captureStream(30)` 与 `MediaRecorder` 录制 9:16 视频，优先 MP4，失败则 WebM。

```ts
// src/utils/exportHtml.ts：把帧嵌入模板，生成离线单文件
// 节选，注释为讲解补充
const tplRes = await fetch('./viewer-template.html');
if (!tplRes.ok) throw new Error('找不到内置查看器模板 ./viewer-template.html');
let template = await tplRes.text();
if (!template.includes('__FRAMES_JSON__')) throw new Error('查看器模板缺少占位符');

const orderedFrames = orderTurntableFrames(asset.frames, Boolean(asset.invertSpin));
const uris: string[] = [];
for (const frame of orderedFrames) {
  const blob = await fetch(frame).then((r) => r.blob());
  uris.push(await blobToDataUri(blob)); // 分块转 base64，避免大数组撑爆调用栈
}
return template.replace('__FRAMES_JSON__', JSON.stringify(uris));
```

单文件 HTML 的优点是“发给别人就能打开”，代价是 base64 让体积增加约三分之一，且 120 帧全部在内存中解码。ZIP 资产包保留了原始帧格式与元数据，适合再导入或迁移；`stageRecorder` 的录制依赖 `MediaRecorder`，在不支持的浏览器会直接抛错，而不是静默生成空文件。

**设计与实践**

- 核心设计：把“查看器模板”和“资产数据”分开，导出时只做替换；ZIP 只负责打包，不改变帧内容。
- 必须守住：==占位符必须存在且帧顺序遵循方向开关==；否则导出的 HTML 会打不开或方向相反。
- 迁移实践：适用于需要离线交付、可分享的浏览器作品；代价是导出文件体积大、生成时占用内存。更简单的替代是只导出视频或 ZIP；最小契约是“模板占位符 + 帧顺序 + 正确扩展名”。
- 边界测试：导出包含 JPEG 帧的资产，断言 ZIP 内文件名为 `.jpg`；破坏模板占位符，断言导出抛出明确错误而不是下载坏文件；导出后重新导入，断言帧数、宽高与区间元数据保持一致。

**设计与实践：子系统小结**

- 分工与共同保证：`vaultStorage` 保证本地可再次打开，`exportHtml` 保证离线可分享，`assetArchive` 保证可备份迁移；三者共享同一套帧顺序与元数据语义。
- 设计取舍：用浏览器本地存储与客户端打包换取零服务端成本；代价是存储配额、导出体积与移动端内存都由用户设备承担。
- 迁移实践：先把“资产 manifest 版本号”和“帧命名规则”定下来，再扩展导出格式；更简单的替代是只导出原始视频，但会失去交互式旋转体验。
- 边界测试：导出一份 120 帧资产再导入，断言首帧、末帧、`loopStart`、`loopEnd` 与 `closureQuality` 不被改写；删除本地资产后重新导入备份，断言对象 URL 与列表状态一致。

### 子系统四：展台交互与本地抠图

这一层把“帧序列”变成“可把玩的角色”。`Stage3DViewport` 负责每帧绘制与交互，`stageCamera` 负责缩放/平移/景别的纯数学，`localMatting` 负责把白底帧变成透明角色。三者都不访问网络，也不直接写 IndexedDB，因而可以在本地离线运行。

#### 组件：Stage3DViewport

读图目标：拖动角度如何变成帧号，以及补间、去背与叠加层谁先谁后。

```mermaid
flowchart TD
    accTitle: 展台如何把角度映射到帧
    A([指针或自动旋转]):::entry --> B[更新角度与速度]:::core
    B --> C[角度归一化]:::core
    C --> D{是否补间}:::core
    D -->|是| E[相邻帧交叉淡化]:::core
    D -->|否| F[绘制最近帧]:::core
    E --> G[底座与展柜叠加]:::core
    F --> G
    G --> H([Canvas 呈现]):::ok
```

`Stage3DViewport` 用 `angleRef`、`velRef`、`tweenTargetRef` 保存动画状态，拖动与惯性更新不触发 React 重渲染；React 只接收节流后的 `onTelemetry`（约 90ms 一次）用于右侧读数。绘制时先 `normAngle`，再根据 `asset.invertSpin` 决定是否取 `360 - angle`，然后计算 `exact = sampleAngle / 360 * n`，取 `idxA`、`idxB` 与 `frac`。补间只在“正在运动、不是首尾接缝、`frac` 在 0.02 到 0.98 之间”时启用，避免静止时模糊和接缝处双影。

```mermaid
flowchart TD
  accTitle: 去背帧如何缓存、叠化并回退
  N0["帧"]
  N1["去背转换"]
  N2["透明 Canvas"]
  N3["帧缓存"]
  N4["离屏 canvas"]
  N5["预乘 alpha 叠化"]
  N6["最近帧查找"]
  N7["最近已就绪帧"]
  N0 -->|"去背开启"| N1
  N1 -->|"转透明 Canvas"| N2
  N2 -->|"进入缓存"| N3
  N3 -->|"补间取帧"| N4
  N4 -->|"预乘 alpha 叠化"| N5
  N3 -->|"帧未就绪时查找"| N6
  N6 -->|"沿环形取最近帧"| N7
```

去背开启时，帧先经 `cutoutCanvasFrameSafe` 转成透明 Canvas 并进入缓存；补间用离屏 canvas 做预乘 alpha 叠化，避免透明边缘出现“双重实心影子”。帧未就绪时，`findNearestLoadedFrameIdx` 沿环形找最近已就绪帧；移动端把去背边长限制在 720，并只保留 36 帧缓存。

```ts
// src/components/Stage3DViewport.tsx：角度到帧号与补间条件
// 节选，注释为讲解补充
const a = normAngle(angleRef.current);
const sampleAngle = invertSpinRef.current ? normAngle(360 - a) : a;
const exact = n > 0 ? (sampleAngle / 360) * n : 0;
const idxA = n > 0 ? Math.floor(exact) % n : 0;
const idxB = n > 0 ? (idxA + 1) % n : 0;
const frac = exact - Math.floor(exact);
const smoothFrac = frac * frac * (3 - 2 * frac);

// 首尾接缝处不做交叉淡化，避免同一张正面图被叠两次
const isWrapSeam = idxA === n - 1 && idxB === 0;
const useInterp = n > 0 && s.interpEnabled && isMoving && !isWrapSeam && frac > 0.02 && frac < 0.98;
```

这段逻辑保证“角度连续时画面连续”，又不在接缝处重复叠加第 0 帧。

- `useInterp` 还要求 `isMoving`，因为静止时补间会把 120 帧的微小差异平均成模糊；关闭补间只取 `nearestIdx`，切换更硬但更省 CPU。
- `drawStageToContext` 同时被实时渲染与录制复用，截图和录制不会因绘制路径不同而出现背景差异。

**设计与实践**

- 核心设计：把高频动画状态放在 `ref`，React 只订阅低频遥测；绘制与录制共用同一个函数。
- 必须守住：==接缝处不能做简单 alpha 叠加==；帧未就绪时用最近邻而不是跳回第 0 帧。
- 迁移实践：适用于 120 帧级别的伪 3D 展示或低成本 360° 预览；代价是帧数多时首屏解码与内存压力大。更简单的替代是只播放视频，但会失去逐角度拖动；最小契约是“角度到帧映射 + 最近帧回退 + 资源释放”。
- 边界测试：在 `interpEnabled=true` 下拖到 359°→0°，断言接缝处不叠加双影；在 120 帧只加载 30 帧时快速拖动，断言画面停在最近已加载帧而不是第 0 帧。

#### 组件：StageCamera

读图目标：缩放为什么围绕胸肩锚点，以及平移范围如何随倍率变化。

```mermaid
flowchart TD
    accTitle: 缩放如何围绕胸肩锚点保持构图
    A([滚轮或滑条]):::entry --> B{放大还是缩小}:::core
    B -->|放大| C[计算光标锚点偏移]:::core
    B -->|缩小| D[按比例收回平移]:::core
    C --> E[夹紧缩放与平移范围]:::core
    D --> E
    E --> F([更新相机状态]):::ok
```

`stageCamera` 用 `STAGE_PIVOT_FROM_FEET = 0.56` 把缩放锚点放在胸肩附近；有底座时角色高度占画布 75%，无底座时占 85%，脚底基线分别是 0.835 与 0.9。`zoomStageAtPoint` 在放大时保持光标指向的角色部位不动，缩小时按 `(targetZoom - 1) / (currentZoom - 1)` 的比例把平移收回中心；`zoomStageFromSlider` 则围绕固定锚点缩放。`getPanBounds` 根据倍率限制 `panX/panY`，防止把头或脚拖出画面。

```ts
// src/lib/stageCamera.ts：围绕光标缩放，缩小时平滑回中
// 节选，注释为讲解补充
export function zoomStageAtPoint(camera, nextZoom, normX, normY, pedestalEnabled) {
  const currentZoom = clamp(camera.zoom, STAGE_MIN_ZOOM, STAGE_MAX_ZOOM);
  const targetZoom = round2(clamp(nextZoom, STAGE_MIN_ZOOM, STAGE_MAX_ZOOM));
  if (targetZoom < currentZoom) {
    if (currentZoom <= 1) return clampStageCamera(targetZoom, 0, 0, pedestalEnabled);
    const keep = clamp((targetZoom - 1) / (currentZoom - 1), 0, 1);
    return clampStageCamera(targetZoom, camera.panX * keep, camera.panY * keep, pedestalEnabled);
  }
  const { pivotY } = computeStageVerticalMetrics(pedestalEnabled);
  const ratio = targetZoom / currentZoom;
  const nextPanX = normX - 0.5 - (normX - 0.5 - camera.panX) * ratio;
  const nextPanY = normY - pivotY - (normY - pivotY - camera.panY) * ratio;
  return clampStageCamera(targetZoom, nextPanX, nextPanY, pedestalEnabled);
}
```

这个模块把“镜头语言”变成可测试的数学。

- `STAGE_SHOT_PRESETS` 定义全身、半身、特写三档；`getShotPresetCamera` 根据 `targetTopY` 计算 `panY`，`detectActiveShot` 用容差反推当前档位。
- 测试覆盖“2.4× 与 3.0× 下仍能把头和脚拖进视野”“缩放时锚点不动、缩小时回中”。

**设计与实践**

- 核心设计：把相机状态限制在 `zoom/panX/panY` 三个数，所有边界由纯函数计算。
- 必须守住：==放大时锚点不漂移，缩小时不把角色留在画布外==；景别切换要复用同一套边界。
- 迁移实践：适用于任何“画布内容 + 平移缩放”的查看器；代价是不同内容比例需要重新标定锚点。更简单的替代是只允许 1× 展示，但会失去特写能力；最小契约是“锚点 + 边界 + 预设”。
- 边界测试：在 3.0× 下把 `panY` 拖到最大与最小，断言头顶与脚底仍可见；在 2.0× 连续缩回 1.0×，断言平移逐步归零且不跳变。

#### 组件：LocalMatting

读图目标：只从边界扩散的去背如何保留人物内部的白色衣服与高光。

```mermaid
flowchart TD
    accTitle: 边缘连通去背如何保护内部白色
    A([图像 RGBA]):::entry --> B[采样四边背景色]:::core
    B --> C[从边界种子入队]:::core
    C --> D{颜色接近背景}:::core
    D -->|是| E[标记透明并入队]:::core
    D -->|否| F[保留为前景]:::core
    E --> G{队列为空}:::core
    F --> G
    G -->|否| D
    G -->|是| H([输出 Alpha 蒙版]):::ok
```

`computeBorderFloodFillMask` 只从图像四条边的种子点开始 BFS，不会从画面内部找白色区域，因此人物白衬衫、白鞋、高光不会被误删。它先采样四角与边中点估计背景色，再用加权颜色距离判断：对中性背景，如果像素的色度偏离背景明显，就保留为前景；对浅灰背景，允许一定程度的均匀变暗，以吃掉棚拍阴影。

```mermaid
flowchart TD
  accTitle: 去背与肖像处理在什么条件下生效
  N0["去背结果"]
  N1["去背保护"]
  N2["RGBA 全透明"]
  N3["全部标为背景"]
  N4["释放 canvas 返回 null"]
  N5["上传肖像"]
  N6["720x1280 白底画布"]
  N7["浅色中性底净化"]
  N0 -->|"执行保护"| N1
  N1 -->|"RGBA 全透明"| N2
  N1 -->|"全部标为背景"| N3
  N2 -->|"释放并返回 null"| N4
  N3 -->|"释放并返回 null"| N4
  N5 -->|"裁剪前景后放入"| N6
  N6 -->|"仅浅色中性底时"| N7
```

`cutoutCanvasFrameSafe` 在去背前后加一道保护：RGBA 全透明，或全部被标成背景时，释放 canvas 返回 `null`。`prepareStudioPortraitFromUpload` 将前景裁到包围盒，放到 720×1280 白底画布；`flattenPortraitToPureWhite` 只在浅色中性底时净化。

```ts
// src/lib/localMatting.ts：从边界扩散，并用色度保护暖色衣物
// 节选，注释为讲解补充
const isBgLike = (pIdx: number, fromIdx = -1): boolean => {
  const i4 = pIdx * 4;
  if (rgba[i4 + 3] < 24) return true;
  const r = rgba[i4], g = rgba[i4 + 1], b = rgba[i4 + 2];
  const dr = r - bgR, dg = g - bgG, db = b - bgB;
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  const dChroma = Math.abs(chroma - bgChroma);
  // 背景是中性白时，暖色/有饱和度的衣服高光直接判为前景
  if (bgNeutral && dChroma > Math.max(8, tolerance * 0.55)) return false;
  const lumShift = (dr + dg + db) / 3;
  const weighted = bgNeutral && bgLum >= 170 && chroma <= 8 && lumShift < 0
    ? (dr * dr + dg * dg + db * db) * 0.45 // 允许吃掉浅灰棚拍阴影
    : dr * dr + dg * dg + db * db + dChroma * dChroma * 4.5;
  if (weighted > tolSq) return false;
  if (fromIdx >= 0) {
    const f4 = fromIdx * 4;
    const sr = r - rgba[f4], sg = g - rgba[f4 + 1], sb = b - rgba[f4 + 2];
    if (sr * sr + sg * sg + sb * sb > stepSq) return false; // 相邻像素不能跳变太大
  }
  return true;
};
```

这是“保守去背”：宁可留一点背景，也不要把人物内部白色抠穿。

- 代价：背景颜色复杂、渐变明显，或人物穿纯白且与背景同色时，边缘可能残留白边；需要调 `tolerance` 或改用分割模型。
- `computeBorderFloodFillMask` 的纯算法形态让测试可以直接构造 RGBA 数组，验证“内部白色保留”。

**设计与实践**

- 核心设计：边缘连通 BFS + 色度/亮度加权距离，优先保护前景；输出 Alpha 蒙版而不是直接改 RGB。
- 必须守住：==去背不能从图像内部起种子==；全透明或全背景结果必须返回失败，不能写入缓存。
- 迁移实践：适用于纯色/浅色棚拍背景的快速去背；代价是遇到复杂背景或与背景同色的衣物会失效。更简单的替代是只支持透明 PNG 输入；最小契约是“边界种子 + 背景色估计 + 失败回退”。
- 边界测试：构造“白底 + 内部白色圆形 + 外部白边”的 RGBA 图，断言内部白圆保留、外部变透明；构造全白图，断言 `cutoutCanvasFrameSafe` 返回 `null` 而不是透明 canvas。

**设计与实践：子系统小结**

- 分工与共同保证：`Stage3DViewport` 保证角度到帧的连续与接缝正确，`stageCamera` 保证缩放构图不丢角色，`localMatting` 保证白底帧能安全变成透明；三者共同保证“同一个角色在亮/暗主题、桌面/手机、拖动/缩放下都可用”。
- 设计取舍：把视觉复杂度压在 Canvas 与纯数学上，避免引入 WebGL/3D 引擎；代价是只有 120 个视角、不能自由环绕，换来更小的包体与更低的实现成本。
- 迁移实践：先固定“帧序列 + 角度映射”的协议，再替换渲染层；如果未来要真 3D，可保留任务队列、存储与导出，把展台换成 WebGL 场景。
- 边界测试：在透明主题与暗色主题下分别开启去背并拖到 359°→0°，断言角色边缘不出现白框或双影；在移动端视口下缩放 3× 并平移，断言不触发 canvas 尺寸上限。

## 核心运行链路

下面沿用全景图的名称，追踪一次“文本生成角色并入库”的完整路径。重点不是把每个函数列一遍，而是看谁在等谁、谁有权改状态、失败后由谁接手。

### 链路一：正面图到视频任务

```mermaid
sequenceDiagram
    accTitle: 文本生成视频的提交与轮询
    actor U as 用户
    participant UI as 创作弹窗
    participant Q as 任务队列
    participant R as 中转适配器
    participant API as 用户中转站
    U->>UI: 输入描述并确认
    UI->>Q: 创建生图任务
    Q->>R: generatePortrait
    R->>API: POST 图像请求
    API-->>R: 返回图像
    R-->>Q: 返回 Blob
    Q-->>UI: 进入待确认
    U->>UI: 确认生成视频
    UI->>Q: startVideoGeneration
    Q->>R: submitTurntableVideo
    R->>API: 同一张首尾帧
    API-->>R: 返回任务号
    R-->>Q: 返回任务号
    loop 每四秒轮询
        Q->>R: queryVideoTaskStatus
        R->>API: GET 任务状态
        API-->>R: 排队或运行
        R-->>Q: 返回进度
    end
    API-->>R: 成功与视频链接
    R->>API: 下载视频
    API-->>R: 返回 MP4
    R-->>Q: 返回 Blob
    Q->>Q: 进入视频分析
```

这条链路里，`Q` 是唯一有权改 `CreationTask.phase` 的角色，`R` 不保存任务状态，`UI` 只把用户动作翻译成 `startVideoGeneration`。`U` 在正面图就绪时有一次确认点，这是成本控制：视频比图片贵，先让用户确认正面图，再提交视频任务。`Q` 在提交前把 `phase` 置为 `generating_video`，并创建新的 `AbortController`；后续轮询、下载、分析都检查同一个信号。

```mermaid
sequenceDiagram
  accTitle: 视频轮询如何写回进度与失败状态
  participant N0 as "Q"
  participant N1 as "pollTurntableVideo"
  participant N2 as "R"
  participant N3 as "onUpdate"
  participant N4 as "patchTask"
  participant N5 as "React 订阅者"
  participant N6 as "CORS 下载拒绝"
  participant N7 as "cors_blocked"
  N0 ->> N1 : 调用并等待 Promise
  N1 ->> N2 : 每 4 秒查状态
  N2 ->> N3 : 回传进度
  N3 ->> N0 : 写回进度
  N0 ->> N4 : 触发 patchTask
  N4 ->> N5 : emit 更新 UI
  N2 ->> N6 : 下载被 CORS 拒绝
  N6 ->> N0 : 抛出 CORS 错误
  N0 ->> N7 : 置为 cors_blocked 保留直链
```

视频轮询是异步交接：`Q` 调 `pollTurntableVideo` 后等待 Promise，`R` 每 4 秒查一次状态，通过 `onUpdate` 把进度写回 `Q`。`Q` 的 `patchTask` 触发 `emit`，React 订阅者更新 UI；若下载被 CORS 拒绝，`R` 抛 `CorsVideoDownloadError`，`Q` 把任务置为 `cors_blocked` 并保留直链。

### 链路二：分析、抽帧与入库

```mermaid
sequenceDiagram
    accTitle: 分析抽帧与入库的协作时序
    participant Q as 任务队列
    participant P as 解码泵
    participant E as 抽帧编码
    participant M as 运动分析
    participant V as 本地藏馆
    Q->>P: analyzeVideoMotion
    P->>P: 单遍播放并统计
    P-->>Q: 返回运动统计
    Q->>M: detectLoop
    M-->>Q: 返回循环区间
    Q-->>Q: 等待用户确认
    Q->>M: motionResample
    M-->>Q: 返回小数帧号
    Q->>E: extractResampledFrames
    E->>P: 泵或精确 seek
    P-->>E: 返回命中帧
    E-->>Q: 返回帧 Blob
    Q->>V: saveAssetToVault
    V-->>Q: 返回 CharacterAsset
    Q->>Q: 回调应用并刷新藏馆
```

分析阶段先用 `analyzeVideoMotion` 得到 `MotionStats`，再由 `detectLoop` 计算 `start/end/closureQuality`，任务进入 `ready_to_extract` 等待用户确认。用户确认后，`motionResample` 把区间映射成 120 个小数帧号，`extractResampledFrames` 再解码并编码。`E` 内部仍通过 `videoDecodeHooks` 调 `P` 的泵或 `seekTo`，但 `Q` 只关心最终的 `Blob[]` 与 `mimeType`。

入库是提交点：`saveAssetToVault` 在同一事务里写 `assets_meta` 与 `assets_payload`，成功后才返回 `CharacterAsset`。`Q` 随后调用 `onAssetSaved`，`App` 刷新藏馆；若用户正开着该任务的弹窗，`App` 会关闭弹窗并把新资产设为当前展台。

### 链路三：失败与恢复

```mermaid
sequenceDiagram
    accTitle: 播放失败与跨域下载失败谁接手
    participant Q as 任务队列
    participant P as 解码泵
    participant E as 抽帧编码
    participant U as 用户
    Q->>P: 尝试单遍播放
    alt 播放失败
        P-->>Q: 返回缺失或失败
        Q->>E: 整批回退精确 seek
        E-->>Q: 补齐全部帧
    else 下载跨域
        Q-->>U: 展示手动下载入口
        U->>Q: 导入本地 MP4
        Q->>P: 重新分析视频
    end
```

这里有两种不同的“失败责任”。播放失败由解码层内部消化：`analyzeVideoMotion` 在泵结果不完整时重置累积器并整批 `seekTo`；`extractResampledFrames` 在泵失败或仍有空帧时 `drainAndReset` 后整批 seek。用户看到的只是“正在分析/抽取”，不会看到一次播放失败。跨域下载失败则无法在浏览器内自动修复，`Q` 必须把责任交给用户：保留 `corsFallbackUrl`，进入 `cors_blocked`，等用户手动下载后重新导入。

```mermaid
flowchart TD
  accTitle: 手动导入如何恢复失败任务
  N0["手动导入"]
  N1["startVideoImportTask"]
  N2["analyzing_video"]
  N3["下载失败"]
  N4["名称/风格/提示词"]
  N5["可恢复"]
  N6["seek/退避"]
  N7["用户动作"]
  N3 -->|"失败后手动导入"| N0
  N0 -->|"触发"| N1
  N1 -->|"同任务 ID 重新进入"| N2
  N1 -->|"覆盖失败状态"| N3
  N2 -->|"保留已填内容"| N4
  N0 -->|"属于可恢复分支"| N5
  N5 -->|"能自动重试"| N6
  N5 -->|"不能自动重试"| N7
```

手动导入后，`startVideoImportTask` 会用同一个任务 ID 重新进入 `analyzing_video`；之前已经下载失败的任务状态被覆盖，但不会丢失用户已经填写的名称、风格与提示词。这个分支说明 ==“可恢复”不等于“自动重试”==：能自动重试的交给 seek/退避，不能自动重试的必须给出明确的用户动作。

### 链路四：刷新后的远程任务恢复

```mermaid
sequenceDiagram
    accTitle: 页面刷新后如何恢复远程视频任务
    participant A as 应用
    participant Q as 任务队列
    participant API as 用户中转站
    A->>Q: restoreFromSession
    Q->>Q: 读取远程任务号
    Q-->>A: 展示待恢复任务
    A->>Q: 用户点击继续轮询
    Q->>API: 查询任务状态
    API-->>Q: 返回成功与视频
    Q->>Q: 继续分析与入库
```

`BackgroundTaskQueue` 只把 `phase === 'generating_video'` 且带 `remoteTaskId` 的任务写入 `sessionStorage`，刷新后恢复成 `phase: 'failed'`、文案为“点击恢复轮询”的任务。恢复不会自动开始轮询，而是等用户点击，这是因为恢复时可能缺少当时的 `RelayConfig` 或用户已经换了中转站。恢复后 `resumeVideoTask` 重新调用 `pollTurntableVideo`，拿到视频后继续走分析、抽帧、入库。

```mermaid
flowchart TD
  accTitle: 刷新后数据的保留边界
  N0["正面图"]
  N1["视频 Blob"]
  N2["运动统计"]
  N3["内存"]
  N4["刷新"]
  N5["丢失"]
  N6["远程任务号 + 描述字段"]
  N7["中转站任务"]
  N0 -->|"存放于内存"| N3
  N1 -->|"存放于内存"| N3
  N2 -->|"存放于内存"| N3
  N3 -->|"页面刷新"| N4
  N4 -->|"刷新即丢"| N5
  N4 -->|"仅保留"| N6
  N6 -->|"已提交任务不白费"| N7
```

这个设计的边界很明确：正面图、视频 Blob、运动统计都在内存，刷新即丢；只有“远程任务号 + 少量描述字段”能跨刷新。对用户来说，最坏情况是重新上传正面图或视频，但已经提交到中转站的任务不会白费。对实现来说，这避免了把大 Blob 写进 `sessionStorage`（容量有限），也避免了刷新后自动重试带来的计费风险。

### 任务生命周期与状态矩阵

```mermaid
stateDiagram-v2
    accTitle: 主创作任务的生命周期
    [*] --> 生成正面图
    生成正面图 --> 生成视频: 正面图就绪
    生成视频 --> 分析视频: 视频已下载
    分析视频 --> 待抽帧: 区间待确认
    待抽帧 --> 抽帧入库: 用户确认
    抽帧入库 --> [*]: 保存成功
    生成正面图 --> 失败: 请求失败
    生成视频 --> 失败: 轮询失败
    分析视频 --> 失败: 解码失败
    抽帧入库 --> 失败: 编码失败
    失败 --> [*]
```

状态图只画主路径；`portrait_ready`、`cors_blocked`、`ready_to_extract` 等“等待用户操作”的阶段，以及取消/移除，放在下面的矩阵里补齐。这样图不会被 8 个节点限制挤爆，同时读者能看到失败与重试的落点。

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 生成正面图 | 文本或 AI 预处理提交 | 进度不确定，Blob 在内存；可取消 | 取消并移除；失败后重试 |
| 正面图就绪 | 生图/抠图完成 | 等待用户确认，不自动提交视频 | 重新生成、确认生成视频、改预处理 |
| 生成视频 | 提交远程任务 | 每 4 秒轮询；最长 15 分钟；429/5xx 退避到 20 秒 | 取消只停止轮询；刷新后凭任务号恢复 |
| 需手动下载 | 视频链接被 CORS 拒绝 | 保留直链，不自动失败 | 下载 MP4 后重新导入 |
| 分析视频 | 视频 Blob 就绪 | 单遍泵优先，失败整批 seek；解码串行锁 | 取消并释放 video/canvas |
| 待抽帧 | 运动统计完成 | 用户可调 `manualStart/manualEnd` 与帧数 | 确认抽帧、改区间、反向、改帧数 |
| 抽帧入库 | 用户确认 | 2 槽编码，绝不输出 PNG；单事务写两表 | 取消并清理槽位；失败后重试 |
| 失败 | 任一步抛错 | 保留错误文案；远程任务可继续轮询 | 重试当前步；或从视频导入重新开始 |
| 已取消/移除 | 用户取消 | 任务从 Map 删除，异步闭包不再写入 | 重新创建任务 |

```ts
// src/services/relayClient.ts：轮询超时与退避
// 节选，注释为讲解补充
const MAX_WAIT_MS = 15 * 60 * 1000;
let retryDelay = 4000;
while (true) {
  if (signal?.aborted) throw new DOMException('已取消轮询', 'AbortError');
  const elapsedSec = Math.round((Date.now() - startedAtMs) / 1000);
  if (Date.now() - startedAtMs > MAX_WAIT_MS) {
    throw new Error('轮询已超过 15 分钟，请稍后在中转站后台查看或重新继续轮询。');
  }
  try {
    const status = await queryVideoTaskStatus(cfg, taskId, signal);
    retryDelay = 4000; // 成功拿到状态就重置退避
    if (status.state === 'succeeded') return await downloadVideoBlob(cfg, { taskId, videoUrl: status.videoUrl }, signal);
    if (status.state === 'failed') throw new Error(status.error || '中转站返回视频生成失败');
    onUpdate({ phase: status.state, taskId, progress: status.progress, elapsedSec });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    const code = (err as any)?.httpStatus;
    if (code === 429 || (code && code >= 500)) retryDelay = Math.min(20000, Math.round(retryDelay * 1.5));
    else if (isLikelyCorsOrNetworkError(err)) throw wrapNetworkError(err, '轮询视频任务');
    else throw err;
  }
  // 省略等待定时器；真实实现会在等待期间监听 AbortSignal，取消时立刻退出
}
```

```mermaid
flowchart TD
  accTitle: 轮询如何退避与失败
  N0["轮询"]
  N1["初始 4 秒"]
  N2["最大 20 秒"]
  N3["总超时 15 分钟"]
  N4["成功查询"]
  N5["429/5xx"]
  N6["401/403/404 立即抛出"]
  N7["取消 AbortSignal"]
  N0 -->|"初始等待"| N1
  N1 -->|"退避至上限"| N2
  N0 -->|"达到总超时"| N3
  N0 -->|"查询成功"| N4
  N4 -->|"重置退避"| N0
  N0 -->|"429/5xx"| N5
  N5 -->|"只做退避"| N0
  N0 -->|"非瞬态错误"| N6
  N0 -->|"用户取消"| N7
  N7 -->|"打断 fetch 与定时器"| N0
```

轮询的边界由三个数字决定：初始 4 秒、最大 20 秒、总超时 15 分钟。成功查询状态会重置退避，避免一次 5xx 后永久变慢；429/5xx 只做退避，不立即失败；401/403/404 等非瞬态错误立即抛出。取消时 `AbortSignal` 会同时打断当前 `fetch` 与等待定时器，避免“取消后还在后台每 4 秒打一次接口”。

## 关键机制与设计取舍

下面四个机制是这套纯前端运行时最难被“表面功能”替代的部分。它们分别回答：如何让模型回到正面、如何让浏览器逐帧解码不崩、如何让旋转角度均匀、如何让编码与入库不互相拖垮。每个机制都区分源码事实与设计推断，并给出可以直接迁移的契约。

### 机制：首尾帧锁定与适配器归一化

读图目标：同一张正面图如何被映射成不同中转站认识的首帧/尾帧字段。

```mermaid
flowchart TD
    accTitle: 同一张正面图如何变成首尾帧请求
    A([正面图 Blob]):::entry --> B[转 Data URL 或表单]:::core
    B --> C{适配预设}:::core
    C -->|首尾字段| D[首帧字段]:::core
    C -->|数组| E[数组字段]:::core
    C -->|表单| F[表单字段]:::core
    D --> G[提交视频任务]:::external
    E --> G
    F --> G
    G --> H([返回任务号]):::ok
```

`taskQueue.startVideoGeneration` 在调用 `submitTurntableVideo` 时传入 `firstFrame: portraitBlob` 与 `lastFrame: portraitBlob`，两张图是同一个 Blob。适配器只负责把这个语义映射到具体字段：`json-first-last` 写 `first_frame_image` / `last_frame_image`，`json-images-array` 写 `images: [firstUri, lastUri]`，`openai-multipart` 写 `input_reference`，并在用户填写了不同尾帧字段时追加第二个表单字段。

这个设计把“模型是否支持尾帧”变成配置能力问题，而不是写死在某一个模型上。代价是用户需要理解字段映射；字段名填错时，服务端可能忽略尾帧而不报错，最终表现为循环处跳变。`doesConfigSupportLastFrame` 只能判断配置里有没有尾帧字段，无法证明服务端真的使用了它。

```ts
// src/services/relayClient.ts：两段节选，注释为讲解补充
// FormData 分支
const firstField = cfg.firstFrameField || 'input_reference';
form.append(firstField, input.firstFrame, 'first_frame.png');
if (cfg.lastFrameField && cfg.lastFrameField !== firstField) {
  form.append(cfg.lastFrameField, input.lastFrame, 'last_frame.png');
}

// JSON 分支
if (cfg.videoAdapterPreset === 'json-images-array') {
  body.images = [firstUri, lastUri]; // 调用方传的是同一张正面图
} else {
  const firstField = cfg.firstFrameField || 'first_frame_image';
  body[firstField] = firstUri;
  if (cfg.lastFrameField && cfg.lastFrameField !== firstField) {
    body[cfg.lastFrameField] = lastUri;
  }
}
```

**取舍与边界**

- 源码事实：同一 Blob 同时作为首尾帧；不同预设只改字段与请求格式，不改任务状态机。
- 设计推断：作者把“模型能力差异”放在适配器，而不是为每个模型写一条流程，降低了新增模型时的代码量。
- 风险：字段名是运行时字符串，TypeScript 无法保证服务端识别；`doesConfigSupportLastFrame` 返回 true 也不等于服务端真的锁了尾帧。
- 验证：提交后检查中转站返回的视频首尾帧是否一致；若模型不支持尾帧，应改用 `json-first-last` 或支持关键帧的模型，而不是反复重试。

### 机制：单遍 rVFC 解码与精确 seek 回填

读图目标：一次播放如何只解码必要的帧，并把漏掉的帧精确补齐。

```mermaid
flowchart TD
    accTitle: 单遍解码如何命中并补齐目标帧
    A([目标时间戳]):::entry --> B[排序去重并归并帧号]:::core
    B --> C{播放命中}:::core
    C -->|命中| D[绘制一次并复用]:::async
    C -->|跳过| E[记录缺失帧]:::warn
    D --> F{全部覆盖}:::core
    E --> F
    F -->|否| G[精确 seek 补齐]:::warn
    F -->|是| H([返回结果]):::ok
```

`pumpFrames` 不以“目标时间与当前 `currentTime` 的容差”作为命中条件，而是以视频帧号为准：先读取首帧回调的 `mediaTime` 作为锚点，再用 `rel = round((mediaTime - anchor) * fps)` 算相对帧号。目标计划也先按 `round(time * fps)` 合并成帧桶，因此同一个视频帧的多个输出只绘制一次。这个细节来自仓库 `REPORT.md` 记录的真实缺陷：按固定容差匹配时，MP4 首帧 PTS 为 1/fps 会让第一个目标就判定为 miss，整个优化退化为逐帧 seek。

```mermaid
flowchart TD
  accTitle: 快路径失败如何回退
  N0["帧桶"]
  N1["pumpFrames"]
  N2["missing"]
  N3["后续目标"]
  N4["调用方"]
  N5["精确 seek"]
  N6["快路径不可用"]
  N7["整批回退"]
  N0 -->|"被播放跳过"| N1
  N1 -->|"记入 missing"| N2
  N1 -->|"继续播放"| N3
  N3 -->|"播放结束后"| N4
  N2 -->|"缺失帧列表"| N4
  N4 -->|"仅对缺失帧"| N5
  N1 -->|"无 rVFC 或失败"| N6
  N6 -->|"返回 ok: false"| N4
  N6 -->|"剩余目标记满 missing"| N7
```

当播放跳过了某个帧桶，`pumpFrames` 把它记入 `missing`，继续播放后面的目标；播放结束后，调用方只对这些缺失帧做精确 seek。若播放本身不可用（无 rVFC、`play()` 被拒、时间戳回退、超时），则返回 `{ ok: false }` 或把剩余目标全部记入 `missing`，由调用方整批回退。这样“快路径”和“正确路径”解耦，快路径失败不会让结果错误。

```ts
// src/lib/videoFramePump.ts：按帧号命中，而不是按时间容差
// 节选，注释为讲解补充
if (anchorMediaTime === null) anchorMediaTime = mediaTime; // 第一帧作为 PTS 锚点
const rel = Math.round((mediaTime - anchorMediaTime) * fps);
if (rel < 0) { scheduleNextFrame(); return; }

let hitIndices: number[] | null = null;
while (cursor < framePlan.length) {
  const step = framePlan[cursor];
  if (rel < step.frame) break;
  if (rel === step.frame) {
    hitIndices = step.indices;
    cursor++;
    break;
  }
  // rel > step.frame：这一帧在播放中被跳过，交给调用方精确 seek
  missing.push(...step.indices);
  cursor++;
}
```

**取舍与边界**

- 源码事实：`mediaTime` 是呈现帧的媒体时间戳；`rel` 以首帧为锚点，`fps` 来自分析阶段计算出的有效帧率。
- 设计推断：用帧号而不是时间容差，是为了抵抗 MP4 首帧 PTS 偏移与浏览器 seek 精度差异；代价是必须保证 `fps` 与实际视频帧率一致。
- 风险：如果视频可变帧率（VFR）或 `fps` 估计偏差较大，帧号会漂移；此时 `missing` 会增多，最终回退到逐帧 seek，性能收益下降但结果仍可补齐。
- 验证：用仓库样例视频跑泵路径，断言 `missing` 为空或只包含少量临界帧；模拟首帧 PTS 为 1/24，断言不会整批 miss；模拟 `play()` reject，断言回退路径逐帧 seek 后帧数正确。

### 机制：运动进度重采样与循环闭合

读图目标：为什么按运动量取帧能让 120 帧在角度上更均匀，以及如何判断循环是否闭合。

```mermaid
flowchart TD
    accTitle: 为什么按运动进度而不是时间抽帧
    A([循环区间]):::entry --> B[累加相邻帧差]:::core
    B --> C[总运动量]:::core
    C --> D[等距取 120 个弧长]:::core
    D --> E[插值回视频帧号]:::core
    E --> F{取整还是混合}:::core
    F -->|取整| G[最近原始帧]:::core
    F -->|混合| H[相邻帧叠化]:::warn
```

转盘视频通常不是匀速的：模型容易在开头慢启动、中间加速、结尾停住。按时间均匀抽 120 帧，会让中间角度间隔大、两端间隔小，拖动时手感忽快忽慢；按累计 `diffPrev` 取帧，则每个输出帧代表近似相同的画面变化量。`detectLoop` 先用片尾速度与中段速度的比值判断“是否停住”，停住就裁掉静止尾巴；`closureGap` 再衡量末帧回到首帧的差异，给出 `good/fair/jump`。

这里有两个容易忽略的边界：片尾阈值是相对中段速度的 8%，不是固定像素差，亮度与噪声会改变阈值；`motionResample` 使用 `endpoint=False`，否则第 0 帧会在区间末尾重复。`orderTurntableFrames` 反向时只翻转第 1 帧之后的顺序，保证第 0 帧永远是正面。

```ts
// src/lib/motionAnalyzer.ts：片尾静止判断与闭合评分
// 节选，注释为讲解补充
const ds = smooth(stats.diffPrev, 5);
const ref = median(ds.slice(Math.floor(n / 4), Math.floor((3 * n) / 4))) || 1e-6;
const tail = median(ds.slice(-4));
const tailStatic = tail < 0.08 * ref; // 尾部速度低于中段 8% 视为停住
let autoEnd = n - 1;
if (tailStatic) {
  let j = ds.length - 1;
  while (j > Math.floor(ds.length / 2) && ds[j] < 0.08 * ref) j--;
  const base = j + 2 < n ? median(stats.diffTo0.slice(j + 2)) : stats.diffTo0[n - 1];
  for (let i = j + 1; i < n; i++) {
    if (stats.diffTo0[i] <= base + Math.max(0.08, 0.3 * base)) { autoEnd = i; break; }
  }
}
const meanStep = stats.diffPrev.slice(start, end).reduce((a, b) => a + b, 0) / Math.max(1, end - start);
const closureGap = stats.diffTo0[autoEnd] ?? 0;
```

**取舍与边界**

- 源码事实：片尾静止阈值是 `0.08 * ref`；闭合质量由 `closureGap / meanStep` 分档；重采样使用累计运动量。
- 设计推断：把“是否停住”和“是否闭合”分开判断，是为了避免把“结尾静止”误判成“循环跳变”；两者处理方式不同。
- 风险：如果视频里有大量与旋转无关的运动（挥手、衣摆、背景闪烁），`diffPrev` 会被这些运动污染，重采样会偏向这些片段；此时应手动收紧 `manualStart/manualEnd`。
- 验证：用样例视频断言 `detectLoop` 得到 0..179 与 0..192；构造片尾静止 30 帧的视频，断言裁尾后末帧与首帧差异明显小于裁尾前；构造 `reverseSpin`，断言第 0 帧不变、其余顺序反转。

### 机制：编码背压与原子入库

读图目标：解码、编码、IndexedDB 写入如何共享同一条背压链，避免内存峰值与半成品。

```mermaid
flowchart TD
    accTitle: 编码与入库如何共享同一条背压链
    A([解码命中]):::entry --> B[取空闲画布槽]:::core
    B --> C{有空槽}:::core
    C -->|有| D[绘制并提交编码]:::async
    C -->|无| E[暂停播放等待]:::warn
    E --> B
    D --> F[编码完成归还槽]:::core
    F --> G{全部目标}:::core
    G -->|是| H[(单事务写入两表)]:::store
    G -->|否| A
```

`FrameEncodePipeline` 只有两个槽位，`tryAcquireSlot` 拿不到时返回 `null`，调用方暂停视频并 `await pipeline.acquireSlot`，等某个 `toBlob` 完成归还槽位后再恢复播放。这样解码与编码可以重叠，但内存峰值被硬限制在“2 张目标尺寸画布 + 2 张解码画布”附近。`submit` 里如果 WebP 实际返回 JPEG，会把流水线 `mime` 切成 JPEG，后续帧直接用 JPEG，避免每帧都先试错。

```mermaid
sequenceDiagram
  accTitle: 入库事务如何绑定对象URL生命周期
  participant N0 as "入库端"
  participant N1 as "assets_meta"
  participant N2 as "assets_payload"
  participant N3 as "assetUrlPool"
  participant N4 as "对象URL"
  N0 ->> N1 : readwrite 事务写入
  N0 ->> N2 : 同事务写入
  N1 ->> N0 : 提交失败
  N2 ->> N0 : 提交失败
  N0 ->> N3 : 成功后新增项
  N3 ->> N4 : 创建对象URL
```

入库端用单个 `readwrite` 事务同时写 `assets_meta` 与 `assets_payload`；失败时两个 store 都不提交，`assetUrlPool` 也不新增项，成功后才创建对象 URL。这把数据库一致性与对象 URL 生命周期绑在同一提交点；代价是 120 帧与原始视频仍在同一个 payload 里，封面读取可能加载整套数据。

```ts
// src/lib/frameExtractor.ts：两个槽位与背压等待
// 节选，注释为讲解补充
tryAcquireSlot(): CanvasSlot | null {
  if (this.firstError) throw this.firstError;
  return this.freeSlots.shift() ?? null;
}

async acquireSlot(signal?: AbortSignal): Promise<CanvasSlot> {
  while (true) {
    if (signal?.aborted) throw createAbortError();
    if (this.firstError) throw this.firstError;
    const slot = this.freeSlots.shift();
    if (slot) return slot;
    if (this.inFlight.size === 0) throw new Error('编码流水线状态异常：无可用画布槽位');
    await Promise.race(this.inFlight); // 等任意一个编码完成并归还槽位
  }
}

submit(slot: CanvasSlot, targetIndices: number[], onEncoded: (blob: Blob, indices: number[]) => void) {
  const task = canvasToFrameBlob(slot.canvas, this.mime, this.quality)
    .then((blob) => { onEncoded(blob, targetIndices); })
    .catch((err) => { if (!this.firstError) this.firstError = err; })
    .finally(() => { this.inFlight.delete(task); this.freeSlots.push(slot); });
  this.inFlight.add(task);
}
```

**取舍与边界**

- 源码事实：并发上限是 `MAX_ENCODE_CONCURRENCY = 2`；`finally` 归还槽位；`saveAssetToVault` 用单事务写两表。
- 设计推断：选择 2 而不是更多，是在“解码/编码重叠”和“移动端 canvas 显存”之间取平衡；更多槽位不一定更快，反而可能触发 WebKit 内存压力。
- 风险：编码错误会记录在 `firstError`，后续 `tryAcquireSlot`/`acquireSlot` 会继续抛出；调用方必须 `drainAndReset` 或 `dispose`，否则槽位与错误状态会残留。
- 验证：模拟 5 个目标、编码延迟 50ms，断言同时进行不超过 2 个；模拟第 2 帧编码抛错，断言流水线停止并释放全部 canvas；让 IndexedDB 的 payload 写入失败，断言 meta 未提交。

### 机制之间的耦合关系

这四个机制不是四个独立模块，而是一条依赖链：首尾帧锁定决定输入视频是否可循环，单遍解码决定能否在移动端跑完，运动重采样决定角度是否均匀，编码背压与原子入库决定结果能否安全落地。任何一环退化都会在用户侧表现为“转起来不匀”“接缝跳一下”“抽帧卡死”或“列表有角色但打不开”。

从迁移角度看，最值得保留的是它们的**契约**，而不是具体实现：首尾帧同图、帧号而非时间容差、累计运动量而非时间、两个编码槽位、单事务提交。只要这些契约不变，替换成 WebCodecs、OffscreenCanvas、IndexedDB 封装库或真正的后端队列，系统仍然成立。

## 实践建议与设计启示

这一节把前面的机制转成可操作的接入、部署、选型与排障路径。先给最小可运行路径，再给部署边界，最后用迁移对照表说明哪些设计可以带走、哪些必须随场景调整。

### 接入：最小可运行路径

读图目标：不配置任何 Key 也能先跑起来，配置中转站后再走生成路径。

```mermaid
flowchart TD
    accTitle: 最小接入需要哪些组件与配置
    A([克隆仓库]):::entry --> B[安装依赖]:::core
    B --> C[启动 Vite]:::core
    C --> D{配置中转站}:::core
    D -->|只体验| E[内置预设与样例]:::ok
    D -->|生成| F[中转站地址与密钥]:::core
    F --> G[选择视频适配预设]:::core
    G --> H([创建角色]):::ok
```

最小路径只需要 Node.js 18+、`npm install`、`npm run dev`。不填 Key 时可以打开内置 6 个 360° 角色与 12 张预设立绘，也可以导入 `samples/` 下的本地视频走完整分析、抽帧、入库链路；要生成新角色，才需要在顶部“API 设置”里填 Base URL、Key、图像模型、视频模型与视频适配预设。`public/viewer-template.html` 是单文件导出的模板，部署时必须随静态资源一起发布。

```bash
# 本地开发与验证
npm install
npm run dev          # 默认 http://localhost:5173
npm run test         # 9 个测试文件，66 项测试
npm run typecheck
npm run build        # 产物在 dist/

# 不配置 Key 也能先验证本地链路
# 1. 打开应用，选择“导入 360° 视频”
# 2. 拖入 samples/anime/turntable_360.mp4 或 samples/realistic/woman_360.mp4
# 3. 确认识别区间，点击入库，再在展台拖动/缩放
```

```ts
// vite.config.ts：相对 base 让 dist 可部署在任意子路径
// 节选，注释为讲解补充
export default defineConfig({
  base: './', // 避免部署到 /mawari/ 后 viewer-template 与帧资源 404
  plugins: [react(), tailwindcss()],
  build: { target: 'es2022', outDir: 'dist' },
});
```

```mermaid
flowchart TD
  accTitle: base 与 CORS 如何导致接入失败
  N0["接入配置"]
  N1["base: ./"]
  N2["模板与帧加载"]
  N3["绝对根路径"]
  N4["404"]
  N5["中转站"]
  N6["CORS 校验"]
  N7["fetch 拦截"]
  N0 -->|"配置相对路径"| N1
  N1 -->|"正常加载"| N2
  N0 -->|"部署子路径"| N3
  N3 -->|"导出与预设404"| N4
  N0 -->|"纯前端直连"| N5
  N5 -->|"要求允许跨域"| N6
  N6 -->|"未允许则拦截"| N7
```

接入时最容易忽略的是 `base: './'`。`exportHtml` 通过 `fetch('./viewer-template.html')` 取模板，内置预设也用相对路径加载帧；部署在子路径却把 `base` 配成绝对根路径时，导出与预设都会 404。另一个是 CORS：纯前端直连要求中转站允许跨域，否则请求会在 `fetch` 层被拦截。

### 部署边界

读图目标：部署后哪些东西在静态托管、哪些在浏览器、哪些在外部服务。

```mermaid
flowchart TD
    accTitle: 纯前端部署后的运行边界
    subgraph Host[静态托管]
        A[dist 静态文件]:::core
    end
    subgraph Browser[浏览器]
        B[React 应用]:::entry
        C[(本地存储)]:::store
        D[Canvas 与视频解码]:::core
    end
    E[用户中转站]:::external
    F[可选 CORS 代理]:::warn
    A --> B
    B --> C
    B --> D
    B -->|直连| E
    B -->|代理| F
    F --> E
```

部署边界很清楚：静态托管只负责把 `dist/` 发给浏览器，不保存用户 Key、不保存角色帧、不参与生成；浏览器负责所有状态、存储、解码与 Canvas；外部只有用户配置的中转站和可选的 CORS 代理。`vite.config.ts` 的 `base: './'` 让 `dist/` 可以放在 GitHub Pages、Cloudflare Pages、Vercel 或任意子路径下。

这个边界也带来责任划分：==Key 的安全边界是用户浏览器与用户选择的中转站==，不是 Mawari 的静态托管。若把应用部署在公网，任何能访问页面的人都能在浏览器里配置自己的 Key；如果站点需要团队共享 Key，应改为自建薄代理，而不是把 Key 写进前端。CORS 代理会看到请求与 Key，不能把它当成“匿名转发”。

### 选型：纯前端直连还是薄代理

读图目标：在“无后端”和“能稳定接入任意中转站”之间怎么做选择。

```mermaid
flowchart TD
    accTitle: 选择纯前端直连还是薄代理
    A([需要接入中转站]):::entry --> B{中转站允许 CORS}:::core
    B -->|是| C[纯前端直连]:::ok
    B -->|否| D{能否使用用户代理}:::core
    D -->|能| E[浏览器填 CORS 代理]:::warn
    D -->|不能| F[自建薄代理]:::core
    F --> G[代理转发并保护密钥]:::external
```

选型的关键不是“有没有服务器”，而是“谁承担 CORS 与密钥责任”。如果目标中转站允许 CORS、用户接受 Key 存在浏览器本地，纯前端直连的部署成本最低；如果中转站不允许 CORS，但用户愿意配置自己的代理，`corsProxyUrl` 足够；如果是团队或商业产品，Key 不应下发给浏览器，自建薄代理更合适。自建代理要额外处理 SSRF、重定向、超时、限流与日志脱敏，这些成本在纯前端方案里不存在，但责任转移到了服务端。

更简单的替代方案是“只支持一个允许 CORS 的中转站”，代价是用户选择变少；更复杂的方案是“服务端任务队列 + 对象存储”，能解决刷新恢复与多端同步，但不再是纯前端。无论选哪种，最小契约都是：请求可取消、错误可读、视频结果可下载、Key 不进入日志。

### 排障：视频任务与抽帧失败

读图目标：看到不同失败症状时，下一步该查哪里。

```mermaid
flowchart TD
    accTitle: 视频生成与抽帧失败的排查路径
    A([视频任务失败]):::entry --> B{失败症状}:::core
    B -->|下载跨域| C[手动下载后导入]:::warn
    B -->|轮询超时| D[检查任务号并恢复]:::warn
    B -->|播放被拒| E[回退精确 seek]:::core
    B -->|帧全黑| F[检查首帧 PTS 与 seek]:::danger
    C --> G([重新分析]):::ok
    D --> G
    E --> G
```

| 可观察症状 | 最可能原因 | 下一步检查 | 预期结果 |
| --- | --- | --- | --- |
| 提交视频返回 404 | Base URL 已含 `/v1` 或端点路径重复 | 用 `normalizeRelayUrl` 打印最终 URL；检查视频提交路径 | URL 只出现一次 `/v1`，路径与中转站文档一致 |
| 视频已生成但下载失败 | 结果链接跨域，浏览器拒绝读取 | 看是否进入 `cors_blocked`；尝试手动下载 MP4 后导入 | 导入后能进入分析，不依赖跨域下载 |
| 轮询 15 分钟超时 | 任务排队过久或状态字段未归一化 | 检查 `taskId` 与状态字段；用“继续轮询”恢复 | 不重复提交新任务，能继续查询原任务 |
| 播放立即被拒 | iOS 低电量/自动播放策略不允许无手势播放 | 看是否回退到 `seekTo`；用本地视频复现 | 分析/抽帧仍能完成，只是速度变慢 |
| 抽出的帧全黑 | `seekTo` 超时被静默 resolve 或首帧 PTS 偏移 | 检查是否抛超时错误；核对 `pts0` 与帧号 | 黑帧不再入库，或 seek 时间加上首帧偏移 |
| 导出的 HTML 打不开 | 模板缺少占位符或 `base` 配错 | 检查 `viewer-template.html` 与 `vite.config.ts` 的 `base` | 导出文件能离线打开并显示帧 |

```mermaid
flowchart TD
  accTitle: failed 与 cors_blocked 如何区分
  N0["排障顺序"]
  N1["任务阶段"]
  N2["网络结果"]
  N3["解码回退"]
  N4["failed"]
  N5["cors_blocked"]
  N6["避免重复提交"]
  N0 -->|"先看"| N1
  N1 -->|"再看"| N2
  N2 -->|"再看"| N3
  N2 -->|"下载被CORS拒绝"| N4
  N2 -->|"等待手动导入"| N5
  N4 -->|"状态分开"| N6
  N5 -->|"状态分开"| N6
```

排障顺序应该是“先看任务阶段，再看网络结果，再看解码回退”。`failed` 不一定代表视频没生成，可能只是下载被 CORS 拒绝；`cors_blocked` 也不代表任务失败，它只是等待用户手动导入。把这两类状态分开，能避免用户重复提交、重复计费。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 无后端，任务在浏览器内存 | 任务 ID + 阶段 + 取消句柄的契约 | 多端同步时把队列移到服务端，客户端只订阅 | 刷新/断网后任务不重复扣费；取消能到达执行方 |
| 中转站 CORS 不稳定 | 适配器集中字段映射；失败给出手动兜底 | 团队场景改薄代理，Key 不下发浏览器 | 模拟 403/CORS，断言走手动导入或代理路径 |
| iOS 内存与解码器配额 | 单遍解码、2 槽编码、及时释放 video/canvas | 桌面端可放宽并发，但仍需限制总内存 | 低电量/无手势下仍能 seek 完成；连续处理 3 个视频不黑屏 |
| IndexedDB 存 120 帧 + 原视频 | meta/payload 分表；单事务提交 | 资产量大时拆 payload、分块、按需读封面 | 只读封面时不加载全部帧；写入失败无半成品 |
| 伪 3D 只需 120 个视角 | 首尾帧同图、`endpoint=False`、接缝不叠化 | 真 3D 场景改用 WebGL/glTF，但保留任务与存储 | 359°→0° 无跳变；导出/导入保持帧序 |

迁移时最值得保留的是“**可回退的契约**”：首尾帧同图、单遍命中 + 精确补齐、累计运动量重采样、编码并发上限、单事务提交。这些契约不依赖 React、Canvas 或 IndexedDB 的具体实现，换到 WebCodecs、OffscreenCanvas、SQLite WASM 或服务端队列仍然成立。

### 已知限制与可以简化的条件

- **Key 存储**：`saveRelayConfig` 把 Key 写入 `localStorage`，没有加密；XSS 或共享设备会暴露 Key。高安全场景应改为服务端代理或短期令牌。
- **远程取消失效**：`cancelAndRemoveTask` 只中止本地轮询，无法保证中转站取消已提交的视频任务；中转站是否真正取消，材料未说明，用户仍可能被计费。
- **刷新恢复不完整**：只有带 `remoteTaskId` 的视频任务能恢复；正面图、视频 Blob、运动统计都在内存，刷新即丢。
- **封面读取仍偏重**：`loadVaultCoverUrl` 读取整个 `assets_payload`；仓库报告把 payload 拆分、连接自愈、按需读封面列为后续工作。材料未说明这些优化已经落地。
- **IndexedDB 连接生命周期**：`openDb` 缓存 `dbPromise`，代码中没有 `onclose`/`onversionchange` 自动重连；移动端切后台后连接失效时，后续写入可能抛 `InvalidStateError`。这是仓库报告指出的已知风险。
- **iOS 真机性能**：仓库报告给出 Chrome 实测与 iOS 预估，并明确“iOS 真机仍待验证”；本文不把预估写成实测结论。
- **文档与实现差异**：`docs/02` 推荐薄代理，但 `src/` 没有 `/api/relay/*`；接入时应以当前源码与你的中转站 CORS 能力为准。
- **可以简化的条件**：单用户、单任务、桌面端场景可以去掉队列与解码锁；输入永远是透明 PNG 时可以去掉边缘去背；视频长度短且浏览器支持 rVFC 时可以保留更少的回退分支。但首尾帧同图、帧号对齐、`endpoint=False`、非 PNG 编码与单事务入库不建议简化，它们是正确性的底线。
- **DeepWiki**：本次环境访问 DeepWiki 返回 429，未能作为证据来源；本文所有路径、符号与行为均以克隆仓库的 `src/`、测试、README/docs 与外部资料核对为准。

### 验证结果

在克隆仓库执行 `npm ci`、`npm run test`、`npm run typecheck`、`npm run build`：

- 9 个测试文件、66 项测试全部通过，TypeScript 检查无错误，Vite 生产构建成功，产物 `dist/` 可静态托管。
- 测试覆盖首尾帧配置判断、URL 归一化、边缘去背、解码计划排序/去重/反向、泵失败回退、编码绝不输出 PNG、2 槽并发、运动区间与重采样、ZIP 扩展名映射、任务取消与解码锁。
- ::success[66 项测试全部通过] 只能证明契约在测试环境成立；真实中转站字段差异、iOS 真机行为与大规模 IndexedDB 配额仍需目标环境验收。

## 参考来源

### 相关高星 GitHub 仓库

- [ffmpegwasm/ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm)：浏览器内用 WebAssembly 跑 FFmpeg 的对照方案，适合理解“完整编解码能力”与“原生 `<video>` 轻量抽帧”之间的取舍；代价是体积与内存开销通常更高。
- [imgly/background-removal-js](https://github.com/imgly/background-removal-js)：浏览器与 Node.js 端的去背库，可与本文的边缘连通 BFS 对照，帮助判断什么时候颜色去背足够、什么时候需要分割模型。
- [jakearchibald/idb](https://github.com/jakearchibald/idb)：轻量 Promise 化 IndexedDB 封装，适合对照本文手写事务、连接与对象 URL 生命周期的做法；其 README 也提醒事务内不要插入无关 `await`。

### 相关深度文章与官方资料

- [MDN：HTMLVideoElement.requestVideoFrameCallback()](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)：解释 `mediaTime`、`presentedFrames` 与逐帧回调时机，是理解单遍解码泵与帧号锚点的基础。
- [web.dev：Perform efficient per-video-frame operations](https://web.dev/articles/requestvideoframecallback-rvfc)：给出把视频帧绘制到 Canvas 的示例，并说明 rVFC 与 `requestAnimationFrame` 的差异、vsync 边界与“视频元素不保证帧精确 seek”的限制。
- [MDN：Using IndexedDB](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API/Using_IndexedDB)：说明事务生命周期、版本升级与连接关闭，帮助理解为什么 meta 与 payload 要在同一个事务中提交。
