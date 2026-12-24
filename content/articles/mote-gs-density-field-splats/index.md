---
slug: mote-gs-density-field-splats
title: mote.gs：从密度场现场生成高斯泼溅的 WebGPU 地形引擎
summary: 拆解 mote.gs 如何用 GPU 端八叉树砖块、16 位密度场、最近者胜出的 splat 合成与嵌套光照图，在浏览器中从轨道一路绘制到毫米级砂砾；重点解释状态归属、帧内调度、无排序合成和可迁移的工程约束。
topics:
- open-source
tags:
- typescript
- gaussian-splatting
- procedural-generation
- terrain-rendering
- webgpu
language: zh
status: published
access: free
published_at: 2026-12-24
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/3merillon/mote
  references: []
  generated_at: 2026-12-24T09:36:50.758Z
---

## 核心结论

- ==mote 不在 CPU 上维护地形，也不预训练 splat；它把整个世界定义成 GPU 上的密度场，需要哪块地面才现场细分、现场生成 splat。==
- 渲染没有深度排序。每个 splat 直接向像素写入“距离 + 编号”，==最近者赢，遮挡和缝隙由实体 hull 兜底==。
- CPU 负责输入、相机、预算、碰撞与少量回读；地形选砖、建场、生成、裁剪与回收都在计算着色器里完成。
- 最值得迁移的不是某个 WGSL 技巧，而是三条边界：**持久状态只由 GPU 写**、**可丢弃的数据必须可复现重建**、**质量与速度的调节分开**。

## 背景

```mermaid
flowchart TD
  accTitle: mote 如何反转传统渲染流程
  N0["Gaussian Splatting"]
  N1["采集"]
  N2["训练"]
  N3["固定场景渲染"]
  N4["mote"]
  N5["程序化距离场"]
  N6["splat"]
  N7["临时表达"]
  N0 -->|"先采集"| N1
  N1 -->|"再训练"| N2
  N2 -->|"再渲染固定场景"| N3
  N4 -->|"场景为距离场"| N5
  N5 -->|"在某一级分辨率生成"| N6
  N6 -->|"是临时表达"| N7
```

传统 3D Gaussian Splatting 先采集、训练，再渲染固定场景。mote 反过来：场景是程序化距离场，splat 是场在某一级分辨率下的临时表达。作者称其为“made, not trained”，并借鉴 Dreams 的页面抽稀、层次化高斯与 Nanite 的最近者写入。

| 约束 | 具体表现 | 直接后果 |
| --- | --- | --- |
| 地球尺度 | 半径 6,371 km，29 级砖块，从 60,000 km 视距到毫米级颗粒 | 位置不能存成“距世界中心的 float 米数”，需要整步坐标加局部余量 |
| 浏览器 GPU 边界 | WebGPU 默认 8 个存储缓冲、可选 64 位原子、25 KB 工作组共享内存 | 多个存储分区复用同一缓冲；原子特性做两套实现；一块砖的场细分由一个工作组完成 |
| 单帧预算 | 目标是在桌面卡上维持交互帧率，同时持续生成新地面 | 建场量必须由 GPU 根据屏幕需求排序，CPU 只给上限 |
| 无排序合成 | 不按深度排序 splat，也不为每一级细节建网格 | 用原子写像素做最近者胜出，用 hull 判断真实缝隙 |

```mermaid
flowchart TD
  accTitle: 约束如何推导出 mote 的核心设计
  subgraph Limits[约束]
    A([地球尺度]):::entry
    B([默认八存储缓冲]):::warn
    C([原子能力可选]):::warn
  end
  subgraph Choices[设计选择]
    D[整步位置加余量]:::core
    E[存储分区复用]:::core
    F[两套最近者实现]:::core
    G[(GPU砖块场)]:::store
  end
  A --> D
  B --> E
  C --> F
  A --> G
  D --> G
  E --> G
  F --> G
```

地球尺度先改变了“位置”的表示：世界坐标以 1/256 m 的整数步长保存，余量单独存放，射线和碰撞再转为相对眼睛的米数。浏览器能力边界则改变了“存储”和“原子”的实现：场、页面和相机记录被切进少数几个缓冲，64 位原子不可用时走 32 位回退，但仍要求输出逐位一致。设计不是先定一个漂亮引擎，再削足适履地塞进 WebGPU；它是被这些硬约束逐层逼出来的。

## 系统全景

### 一个真实用例

| 角色 | 典型操作 | 输入 | 期望结果 | 硬约束 |
| --- | --- | --- | --- | --- |
| 桌面开发者 | 打开页面，从轨道飞到地面，拖动太阳 | 键鼠、时间、URL 参数 | 近处有砂砾，远处有山脉，细节切换不裂不跳 | 6,371 km 半径、29 级、WebGPU 特性集、单帧预算 |
| 开发者研究者 | 用 `?scene=marbles` 看静态百万 splat | 预生成场景参数 | 同一套 splat、着色和滤波路径可验证 | 不依赖地形场与光照图 |
| 维护者 | 运行检查和基准 | 真实 Chrome、真实显卡 | 数值断言与逐像素对比可失败、可复现 | 显卡忙时不测，失败保存差异图 |

主角是“想在大世界里自由飞的用户”，不是某个 API 调用者。用户每帧只做两件事：给出相机方向/位置，提出想看的时间。系统要在不知道下一帧会看向哪里的情况下，提前把地面做出来；做不出来时只能变粗，不能出现孔洞或裂缝。==这是一场“有限显存、有限帧时间、无限可看范围”之间的调度问题。==

### 组件图

```mermaid
flowchart TD
  accTitle: mote 的进程边界与组件依赖
  subgraph Host[浏览器主线程]
    Page([页面与输入]):::entry
    Loop[主循环与相机]:::core
    Gov[Governor调速]:::core
    Walker[[运动与碰撞]]:::async
  end
  subgraph Device[WebGPU设备]
    Ground[(地形砖块存储)]:::store
    Frame[[帧渲染器]]:::core
    Charts[(光照图表)]:::store
  end
  Page -->|输入| Loop
  Loop -->|每帧| Frame
  Loop -->|耗时| Gov
  Gov -->|预算| Frame
  Ground -->|页面与场| Frame
  Charts -->|光照纹理| Frame
  Frame -->|高度回读| Walker
  Walker -->|修正镜头| Loop
```

左侧是浏览器主线程，右侧是同一个标签页里的 WebGPU 设备；没有外部服务、没有服务器端渲染，所有持久地形和屏幕中间缓冲都在 GPU 内存里。唯一的跨边界回传是每帧末尾那一小包计数、回读高度和少量探针，下一帧或几帧后才被 JavaScript 看到。边界上真正流动的不是“地形数据”，而是**预算、查询和统计**。

| 主要功能 | 子系统 | 组件 | 调用方 | 输入 → 输出 | 状态归属 | 源码位置与符号 |
| --- | --- | --- | --- | --- | --- | --- |
| 启动、加载、输入、相机 | 宿主与交互 | 宿主壳层 | 浏览器事件 | URL/键鼠 → 视图矩阵、帧调用 | DOM、相机、加载状态 | `src/main.ts` 的 `start`、`loop`；`src/camera.ts` 的 `Camera`；`src/gpu/device.ts` 的 `openGpu` |
| 建场预算调节 | 宿主与交互 | Governor | 主循环计时回调 | 帧耗时/等待数 → 每帧 family 上限 | CPU 调速状态 | `src/gpu/governor.ts` 的 `Governor.hear` |
| 碰撞与飞行 | 宿主与交互 | Walker | 主循环、回读 | 25 个高度 + 39 个探针 → 修正运动 | 探针、间隙、平滑高度 | `src/world/walker.ts` 的 `Walker`；`src/shaders/feet.wgsl` |
| 砖块存储、选砖、回收 | 地形场 | 地形场存储 | `Renderer`、`buildGround` | 相机/预算 → plans、pages、field 分配 | `Node`、`Control`、`field`、`place`、`look`、`pages` | `src/world/ground.ts`；`src/shaders/choose.wgsl` |
| 细分场、生成 splat | 地形场 | 场构建器 | `ground.prepare` 的间接调度 | 父场、石块、Stock → 场、place/look、page | `field`、`Stock`、`Made`、页表 | `src/shaders/gather.wgsl`、`refine.wgsl`、`emit.wgsl` |
| 裁剪、遮挡、合成、上屏 | 画面合成 | 帧渲染器 | `main.ts` 的帧循环 | 页面、视图、光照 → 画布图像 | `seen`、hull、`picture`、`smoothed` | `src/gpu/frame.ts`；`cut/hull/behind/splat/shade/filter/upscale.wgsl` |
| 光照与空气 | 画面合成 | 光照与大气 | `Renderer` | 地面、太阳、眼位 → 图表、天空、雾 | 图表纹理、空气查找表 | `src/gpu/charts.ts`、`src/gpu/air.ts`；`chart*.wgsl`、`sun.wgsl`、`dome.wgsl`、`sky.wgsl` |
| 验证与基准 | 开发验证 | 检查与基准 | `npm run check` / `npm run bench` | 真实 Chrome+GPU → 通过/失败、毫秒表 | 检查结果、基准报告 | `scripts/check.ts`、`scripts/bench.ts`；`src/check/`、`src/bench/` |

### 为什么这样划分

- ==持久状态与屏幕状态分开==：地形场、页表和 splat 存续多帧，屏幕上的 `seen`、`picture`、`smoothed` 每帧可丢弃；合并会让“换场景”和“清屏”互相污染。
- ==选砖与建场分开==：`choose` 只写计划，`build` 才读写场和页面；这样同一帧可以先决定“谁值得做”，再批量做，且间接调度不会被“边写边读”卡住。
- ==世界生成与画面合成分开==：`Renderer` 只认识 `Scene` 接口，静态大理石和动态地形可以复用同一套裁剪、splat、着色、上采样。
- ==光照调度独立于相机帧==：图表按自己的优先级画，旧的继续服务；如果把光照烘进 splat，太阳一动就会整体滞后。

**设计与实践**：适用：状态寿命差异很大的实时渲染；替代：用一个全局场景对象统一管理，代价是每帧都要清/建状态且难以换场景；契约：持久层只通过只读页面与可选钩子进入渲染器；测试：同一 `Renderer` 分别挂静态大理石和动态地形，预期都能出图。

## 深入分析

### 接口总览：Scene 契约

```mermaid
classDiagram
  accTitle: Scene 契约如何隔离静态场景与流式地形
  class Scene {
    <<interface>>
    +pageCount
    +unit
    +place
    +look
    +table
    +attach()
    +prepare()
    +hear()
  }
  class Ground {
    <<interface>>
    +room
    +stats
    +prepare()
    +attach()
  }
  class Marbles {
    <<interface>>
    +extent
    +spheres
  }
  class Renderer {
    +look
    +setScene()
    +frame()
  }
  class Charts {
    +plan()
    +draw()
  }
  class Walker {
    +step()
    +guide()
  }
  Scene <|-- Ground
  Scene <|-- Marbles
  Renderer ..> Scene
  Charts ..> Scene
  Walker ..> Renderer
```

这里的 `Scene` 是 TypeScript 接口，不是抽象基类；`Ground` 和 `Marbles` 都是它的接口扩展，`Renderer`、`Charts` 和 `Walker` 是类。`Renderer` 只通过页面、位置、外观和页表这组共同字段工作；`Ground` 把动态砖块系统接进来，`Marbles` 则把一次性生成好的静态 splat 接进来。光照图表只在地形场景存在，`Walker` 只依赖渲染器暴露的查询与回读。

`Scene` 的约束由类型和运行时各守一半：TypeScript 保证 `Renderer` 只访问共同字段；缓冲大小、WGSL 偏移和绑定数量则由 `layout.ts` 读结构体、`buildGround` 检查 `Work` 大小与显存错误来守。8 个存储缓冲的限制靠把多个数组塞进同一缓冲的区段来满足。

```ts
// 节选：渲染器只依赖这些共同契约，省略 ground、counts、stats 等可选成员
export interface Scene {
    readonly pageCount: number;
    readonly unit: number;
    readonly splatCount: number;
    readonly chunkCount: number;
    readonly pages: GPUBuffer;
    readonly place: GPUBuffer;
    readonly look: GPUBuffer;
    readonly table: GPUBuffer;
    attach?(desk: Desk): { program: GPUComputePipeline; group: GPUBindGroup };
    prepare?(encoder: GPUCommandEncoder, pass: (name: string) => GPUComputePassDescriptor): void;
    hear?(counts: ArrayBuffer, at: number): void;
    destroy(): void;
}
```

**设计与实践**：适用：同一渲染管线需要服务动态与静态两种场景；替代：为每种场景写一套渲染器，代价是重复实现裁剪和合成；契约：接口只暴露页面、位置、外观、页表，细节藏在可选钩子后；测试：给 `Renderer` 一个没有 `prepare` 的静态场景，预期仍走同一套 `splat` 与 `shade`。

## 核心组件逐一拆解

### 宿主与交互

#### 宿主壳层

```mermaid
flowchart TD
  accTitle: 页面启动如何决定能否进入主循环
  A([打开页面]):::entry --> B{WebGPU特性满足}:::core
  B -->|否| X[显示故障说明]:::danger
  B -->|是| C[准备管线与地形场]:::core
  C --> D[提交首帧并回读]:::core
  D --> E{首批地块就绪}:::warn
  E -->|否| D
  E -->|就绪| F([进入主循环]):::ok
  E -->|超时| F
```

宿主壳层负责浏览器侧的一切“外部世界”：获取 WebGPU 设备、配置画布、读取键鼠和 URL 参数、维护相机与时间、在启动遮罩后展示面板。它不决定哪块地面该被细分，也不直接写地形缓冲；每帧只把相机视图、少量 uniform 和当前画布纹理交给 `Renderer.frame`。启动阶段的关键取舍是**按显卡节奏推进而不是按屏幕刷新率推进**：加载遮罩期间连续提交并等待 `onSubmittedWorkDone`，避免第一块地面被 60 Hz 的 `requestAnimationFrame` 拖慢。

```mermaid
flowchart TD
  accTitle: start 如何初始化并处理能力不足
  N0["start"]
  N1["openGpu"]
  N2["NoGpu"]
  N3["说明卡片"]
  N4["buildGround"]
  N5["prepare"]
  N6["错误作用域"]
  N7["没有空间"]
  N0 -->|"先调用 openGpu"| N1
  N1 -->|"不满足抛 NoGpu"| N2
  N2 -->|"切到说明卡片"| N3
  N1 -->|"通过后并行"| N4
  N1 -->|"通过后并行"| N5
  N4 -->|"显存不足进入"| N6
  N6 -->|"返回没有空间"| N7
```

`start` 先调用 `openGpu` 检查 `subgroups`、`texture-formats-tier1`、`float32-filterable` 以及 25 KB 工作组共享内存；不满足就抛 `NoGpu`，页面切换到说明卡片。随后 `buildGround` 与 `prepare` 并行，前者分配地形存储，后者编译管线；若显存不足，`buildGround` 通过错误作用域返回可读的“没有空间”提示。主循环里 `settled()` 读到“屏幕上过粗的砖块不超过 0.2%”或等待超过 30 秒后，加载层才消失；这个阈值来自源码注释中的实测记录。

```ts
// src/main.ts，loop；注释已翻译并补充
const loop = (now: number): void => {
    const gap = Math.min(0.1, Math.max(0, (now - last) / 1000));
    const seconds = steady.next(gap);
    last = now;
    camera.step(seconds);
    // 启动遮罩期间按显卡节奏推进，别让 governor 把加载误判成屏幕掉帧
    stage.step(seconds, started ? gap : 0);
    renderer.watch = panel.visible;
    renderer.frame(camera.view(), context.getCurrentTexture().createView());
    if (!started) {
        // 回读晚几帧且可能倒退，只保留历史最高进度
        settled = Math.max(settled, stage.settled());
        loading.share(settled);
        if (settled >= 1 || now - began > LONGEST_START) {
            started = true;
            void loading.finish().then(() => {
                panel.show();
                document.documentElement.dataset.ready = 'true';
            });
        }
    }
    if (started || lost) requestAnimationFrame(loop);
    else {
        const before = done;
        done = gpu.device.queue.onSubmittedWorkDone();
        void before.then(() => loop(performance.now()));
    }
};
```

这段代码守住两条不变量：加载期间也持续提交帧，进度只增不减。失败责任分开：`openGpu` 抛 `NoGpu` 给页面；`buildGround` 用错误作用域报告显存不足；设备丢失只置 `lost`，后续帧继续呈现最后结果。

**设计与实践**：适用：GPU 状态远大于 CPU 可见范围的流式场景；替代：CPU 场景树，代价是每帧回读与同步；契约：CPU 只写小记录、GPU 独占大状态；测试：隐藏面板后仍推进帧，预期 `stats` 持续更新。

#### 运动与碰撞

```mermaid
sequenceDiagram
  accTitle: 相机如何借助异步回读保持在岩石之外
  participant L as 主循环
  participant C as 相机
  participant W as 运动与碰撞
  participant R as 渲染器
  participant G as GPU
  L->>C: step
  C->>W: guide
  W-->>C: motion
  C->>W: halt
  L->>W: step
  W->>R: 写feet查询
  R->>G: wgsl与回读
  G-->>R: 异步结果
  R-->>W: hear
```

`Walker` 解决的是“地面只存在于 GPU，但镜头不能撞进去”的问题。它每帧让 `feet.wgsl` 从眼睛下方打 25 条高度射线，并沿未来 0.8 秒的路径取 39 个探针，询问最近岩石的距离和出去的方向。这些答案要几帧后才通过异步回读回来；`Walker` 不等待它们，而是用上一批答案约束下一帧的运动。`guide` 先弯折速度方向、尽量保持速度大小，`halt` 才在即将撞上的第五分之一秒做硬性推离；两者都不能假设地面在脚下，因为场景允许拱门和悬空岩体。

```mermaid
flowchart TD
  accTitle: 预测后再弯与事后推出有何不同
  N0["探针"]
  N1["岩石平面"]
  N2["速度"]
  N3["平面外侧"]
  N4["地形变细"]
  N5["眼睛推出"]
  N6["飞行抖动"]
  N7["高度平滑量"]
  N0 -->|"把岩石近似成平面"| N1
  N1 -->|"提供投影平面"| N2
  N2 -->|"投影到平面外侧"| N3
  N4 -->|"仅地形变细后推出"| N5
  N5 -->|"突然减速甚至抖动"| N6
  N7 -->|"决定速度上限"| N2
```

最值得借鉴的是“预测后再弯”：先把探针把岩石近似成平面，再把速度投影到平面外侧；如果只在地形变细后把眼睛推出去，飞行会突然减速甚至抖动。速度上限由高度平滑量决定，不由脚下地形决定。

```ts
// src/world/walker.ts，guide；注释已翻译并补充
guide(camera: Camera, wish: Vec3): Vec3 {
    const v = [...wish] as Vec3;
    let speed = Math.hypot(...v);
    // 近地 600 m/s，百多米高空可到 1 km/s
    const most = this.answered || Math.hypot(...camera.eye) > TOP ? 600 + 5 * this.high : 50;
    if (speed > most) {
        for (let k = 0; k < 3; k++) v[k]! *= most / speed;
        speed = most;
    }
    if (speed < 1e-4) return v;
    const limits = this.limits(camera, v, speed, 0);
    const along = (): void => {
        // 多个平面相交时，多走几轮才能找到沿所有平面外侧的方向
        for (let round = 0; round < 4; round++) {
            for (const { out, need } of limits) press(v, out, need);
        }
    };
    along();
    if (camera.walking) return v;
    const left = Math.hypot(...v);
    const turned = Math.min(1, Math.max(0, (left / speed - 0.35) / 0.4));
    const wanted = left + (speed - left) * turned * turned * (3 - 2 * turned);
    if (left > 1e-3 && wanted > left) {
        for (let k = 0; k < 3; k++) v[k]! *= wanted / left;
        along();
    }
    return v;
}
```

`guide` 的契约是沿岩石弯折而不是无故减速，直冲墙面或地面才刹车。`halt` 只处理第五分之一秒内会命中的岩石，仍依赖最近回读的平面；若把岩石当平面太久，快速转弯会轻微擦入。

**设计与实践**：适用：无法同步查询地形的流式场景；替代：物理引擎的同步射线，代价是每帧等待；契约：预测后弯折、最后才硬推；测试：全速撞向薄拱，预期先偏转、不穿入。

#### 子系统设计与实践

**子系统设计与实践**：适用：世界随视角持续变化且地形只在 GPU；替代：预生成静态场景，代价是内存和编辑能力；契约：输入、相机与碰撞在 CPU，地形/splat/光照在 GPU，只交换小记录；测试：切换 `?scene=marbles`，预期地质场景的 walker 与光照图不参与。

### 地形场与砖块

#### 地形场存储与调度

```mermaid
flowchart TD
  accTitle: 砖块状态由谁分配和写入
  subgraph Plan[调度表]
    C[choose计划]:::core
    K[(control空闲栈)]:::store
    P[(plans间接参数)]:::store
  end
  subgraph Data[地块数据]
    F[(field池)]:::store
    L[(节点与页表)]:::store
    O[(place与look)]:::store
  end
  C -->|申请| K
  C --> P
  P -->|间接调度| B[[场构建器]]:::core
  B --> F
  B --> O
  B --> L
  O --> R[渲染器]:::core
```

地形场存储是整套系统的“持久状态所有者”。`buildGround` 按显卡限制算出三张空闲栈的容量：family（每族 8 块砖）、field（每块 16³ 场的 16 位权重）、chunk（每 64 个 splat）。`choose`、`govern`、`retire`、`accept` 在同一个计算 pass 中读写 `control`、`nodes`、`plans`，`plans` 既保存每块砖的计划，也保存构建 pass 的间接 dispatch 参数。CPU 只读取末尾约 48 字节的计数/压力统计，用来驱动页面上的读数和 Governor。

`choose` 拥有申请/回收的决定权，`场构建器` 只写被分配的槽位，`Renderer` 只读输出。选砖不读 splat，构建不改计划，渲染不回收，所有权很清晰。代价是一块砖一帧只能变一种状态；`choose` 明确要求让出、释放、重建三者选一，否则两个任务会拿到同一字段槽位。

```ts
// src/world/ground.ts，buildGround；注释已翻译并补充
export const ROOM: Readonly<Room> = { families: 57344, fields: 24576, chunks: 983040 };
export const ROOM_SHARE = 2; // 默认 3 GB，可用 ?room= 调整

const b = {
    nodes: own('nodes', nodeCount * size('forest', 'Node'), COPY_SRC),
    // 间接命令与每砖计划：构建 dispatch 的尺寸由 GPU 写，CPU 不数砖
    plans: own('plans', ORDERS_BYTES + nodeCount * 4, INDIRECT),
    // 空闲 family、field、chunk 三张栈，紧跟在计数之后
    control: own('control', CONTROL_BYTES + (families + fields + chunks) * 4, COPY_SRC),
    // 16 位权重两两打包，一块砖 3430 字
    field: own('field', (spare.from + spare.places) * FIELD_BYTES),
    place: own('place', splats * 8),
    look: own('look', splats * 8),
};
```

```mermaid
classDiagram
  accTitle: 地形场缓冲如何分区与调度
  class N0["field"]
  class N1["正在制作/拆分字段区"]
  class N2["已保留字段"]
  class N3["place"]
  class N4["look"]
  class N5["父级外观"]
  class N6["plans"]
  class N7["GPU"]
  N0 ..> N1 : 前面留出
  N0 ..> N2 : 末尾存放
  N0 ..> N3 : 段内放位置
  N0 ..> N4 : 段内放外观
  N4 ..> N5 : 也存放父级外观
  N6 ..> N7 : INDIRECT 让 GPU 决定做多少
```

这些缓冲并非随意排布：`field` 前面留出“正在制作/拆分”的字段区，末尾是已保留字段；`place`、`look` 两段分别放位置与外观，后半段也存放父级外观；`plans` 带 `INDIRECT` 用途，所以 `dispatchWorkgroupsIndirect` 可以让 GPU 自己决定这一帧做多少。容量由 `largestRoom` 根据 `maxStorageBufferBindingSize`、`maxBufferSize` 和 `maxComputeWorkgroupsPerDimension` 算出，避免在移动卡上直接分配一个超出限制的大缓冲。

**设计与实践**：适用：固定预算内持续流式加载；替代：CPU 哈希表管理砖块，代价是回读与同步；契约：固定空闲栈加单一写入者；测试：两个任务同时释放同一字段，预期只归还一次且栈不重复。

#### 密度场构建

```mermaid
flowchart TD
  accTitle: 一个砖块如何从父场生成 splat
  A[(父场19立方)]:::store --> B[[gather收集石块]]:::core
  B --> C[[refine细分场]]:::core
  C --> D[(子场3430字)]:::store
  D --> E[[cells寻找表面]]:::core
  E --> F[[splats拉回表面]]:::core
  F --> G[(place与look)]:::store
  G --> H([page汇总分块]):::async
```

场构建器把“一个 16³ 砖块”拆成四步：`gather` 先找出会碰到这块砖的石块（每次都从网格单元编号和地面场计算，保证相邻砖块得到同一结果）；`refine` 从父场做三次 B 样条细分，再叠加一层只在当前级别出现的新细节；`emit.cells` 找出表面穿过的 cell 并申请 chunk；`emit.splats` 把每个 splat 拉回表面、计算法线/颜色/粗糙度，最后 `page` 汇总页面边界。一个页面最多 512 个 splat、最多 8 个 chunk；页面内按固定 rank 排序，使任意前缀都能均匀覆盖页面，这就是 `cut` 可以按屏幕像素数直接抽稀的前提。

`gather` 和 `refine` 的输入必须配对：父场在手，石块判定一致，`Stock` 记录首次建场用到的石块。字段释放后从父场重建时，`recall` 直接读 `Stock`，不重新在当前地面查找，否则会与邻居裂开；`emit.cells` 申请不到 chunk 时只少生成 splat，并把压力反馈给 `choose`。

```wgsl
// src/shaders/emit.wgsl，cells；注释已翻译并补充
let want = i32((min(sum, MOST) + CHUNK - 1u) / CHUNK);
let top = atomicSub(&control.chunks, want);
let got = clamp(top, 0, want);
if (got < want) { atomicAdd(&control.chunks, want - got); }
let count = min(sum, u32(got) * CHUNK);
let turn = atomicAdd(&queue.count, u32(got));
atomicMax(&queue.x, (turn + u32(got) + AT_ONCE - 1u) / AT_ONCE);
for (var k = 0u; k < u32(got); k++) {
    let chunk = control.stacks[FAMILIES + FIELDS + u32(top) - 1u - k];
    chunks[k] = chunk;
    made[list].chunks[k] = chunk;
    table[chunks_from(F) + job.node * 8u + k] = chunk;
    table[chunk] = job.node;
    queue.list[turn + k] = vec2u(list | (k << 12u) | (min(count - k * CHUNK, CHUNK) << 16u), chunk);
}
total = count;
made[list].count = count;
nodes[job.node].state = BUILT | (atomicLoad(&octants) << 8u);
```

```mermaid
flowchart TD
  accTitle: splat如何经队列就绪
  N0["所有砖块"]
  N1["queue.count"]
  N2["queue.x"]
  N3["splats pass"]
  N4["chunk"]
  N5["table"]
  N6["节点state"]
  N7["choose"]
  N0 -->|"累加计数"| N1
  N0 -->|"原子最大值"| N2
  N1 -->|"按队列派发"| N3
  N2 -->|"以最大组数派发"| N3
  N4 -->|"写入table"| N5
  N3 -->|"splat数据齐备"| N6
  N5 -->|"页面数据齐备"| N6
  N6 -->|"置BUILT后打开子砖"| N7
```

这段代码的关键不是“分配”，而是**把一次分配写成可间接调度的队列**：`queue.count` 由所有砖块累加，`queue.x` 用原子最大值记下最大组数，后续 `splats` pass 直接按队列派发；每个 chunk 同时写入 `table`，让后续 `cut` 能通过页面找到它的 64 个 splat。`nodes[job.node].state` 在这里才置 `BUILT`，意味着页面和 splat 数据已经齐备，`choose` 下一帧才可能把它打开给子砖。

**设计与实践**：适用：需要跨尺度一致表面的程序化地形；替代：只做一个高度层与固定噪声纹理，代价是尺度受限且难局部细化；契约：父场加一层细节、半精度舍入、Stock 可复现；测试：同一砖块重建两次，预期 3430 个字逐位一致。

#### 子系统设计与实践

**子系统设计与实践**：适用：世界持续变化、不能一次性加载；替代：预生成全部页面，代价是内存和编辑能力；契约：场可丢弃但可由父场加 Stock 重建，释放后不得继续 emit；测试：清空全部可丢弃字段再进入，预期无孔洞、无色差。

### 画面合成

#### 帧渲染器

```mermaid
flowchart TD
  accTitle: 一帧画面的可见性与合成顺序
  A([页面列表]):::entry --> B[cut裁剪与抽稀]:::core
  B --> C[[hull实体遮挡]]:::core
  C --> D[behind整页剔除]:::core
  D --> E[[splat最近者胜出]]:::core
  E --> F[shade补缝与光照]:::core
  F --> G[filter位置滤波]:::core
  G --> H([上采样与上屏]):::ok
```

帧渲染器是每帧的“总装线”，拥有屏幕级临时资源：`seen`（每像素最近 splat）、`hullDepth`（实体遮挡深度）、`picture`（光照与深度）、`smoothed`（滤波/历史）、`offsets`（splat 真实屏幕位置与法线），以及 hull 的 8/16/32/64 像素最小深度金字塔。它从 `Scene` 拿到页面、`place`、`look` 和表，先跑 `cut` 做视锥裁剪与按像素密度抽稀，再画实体 hull，用 `behind` 把整页藏在山体后的 splat 跳过，再让 `splat` 做最近者胜出；`shade` 用 hull 判定缝隙并逐像素查光照，`filter` 在真实位置做局部平面贴合，最后交给 `upscale` 或 `present`。

两个设计最关键：**抽稀不改变覆盖**——`cut` 把丢弃的 splat 折进更大的 footprint；**遮挡先于着色**——hull 只写深度，hull 比 splat 近就确定是缝隙。`filter` 用真实中心与法线排除另一层表面，`wide` 把超大 splat 交给三角形硬件。

```ts
// src/gpu/frame.ts，frame；注释已翻译并补充
const cut = encoder.beginComputePass(says('cut'));
cut.setPipeline(p.empty);
cut.setBindGroup(0, groups.empty);
cut.dispatchWorkgroups(256, Math.ceil(width * height / (2 * 64 * 256)));
cut.setPipeline(groups.show?.program ?? p.cut);
cut.setBindGroup(0, groups.show?.group ?? groups.cut);
cut.dispatchWorkgroups(Math.ceil(scene.pageCount / 64));
cut.setPipeline(p.finish);
cut.setBindGroup(0, groups.finish);
cut.dispatchWorkgroups(1);
cut.end();

const hull = encoder.beginRenderPass({
    label: 'hull', colorAttachments: [],
    depthStencilAttachment: { view: this.hullView!, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
});
hull.setPipeline(p.hull);
hull.setBindGroup(0, groups.hull);
hull.drawIndirect(this.drawing!, 24);
hull.end();

const splat = encoder.beginComputePass(says('splat'));
splat.setPipeline(p.splat);
splat.setBindGroup(0, groups.splat);
splat.dispatchWorkgroupsIndirect(this.drawing!, 0);
splat.end();
```

```mermaid
sequenceDiagram
  accTitle: pass顺序如何异步执行
  participant N0 as "CPU"
  participant N1 as "命令队列"
  participant N2 as "GPU设备"
  participant N3 as "cut"
  participant N4 as "hull"
  participant N5 as "splat"
  N0 ->> N1 : 录入cut hull splat
  N1 ->> N2 : 异步提交
  N2 ->> N3 : 清空seen并写drawing
  N3 ->> N4 : 下一pass
  N2 ->> N4 : drawIndirect greater
  N4 ->> N5 : 下一pass
  N3 ->> N5 : drawing头部间接参数
```

这段是“pass 顺序即状态机”的浓缩：`cut` 先清空 `seen` 并写 `drawing`；hull 用 `drawIndirect` 画实体立方体，深度比较为 `greater`；splat 用 `drawing` 头部的间接参数派发，所以这些 dispatch 的尺寸完全由 GPU 上一 pass 的结果决定，CPU 不读回也不重算。注意这里没有 `await`：CPU 只是把命令录进队列，真正的执行和错误由设备异步处理。

| 用法 | 入口/输入 | 共用实现 | 差异与失败边界 |
| --- | --- | --- | --- |
| 默认地形 | `buildGround`，动态页面 | 同一 `Renderer`、`splat`、`shade`、`filter`、`upscale` | 有 hull、图表、Walker；存储不足会触发让位与 `strain`，不会静默改用低精度 |
| 静态大理石 | `?scene=marbles&splats=20`，`buildMarbles` | 同一裁剪、最近者、着色、上采样 | 没有 `scene.ground`，不画图表/空气，只走基础着色；没有地形 Walker |
| 强制 32 位原子 | `?atomics=32` | 同一 `splat` 入口与像素格式 | 走 `nearest32.wgsl` + `ties.wgsl`；画面要求逐位一致，失速时只影响速度不影响结果 |

`?height=1440` 改变内部绘制行数并启用时域上采样，`?room=1` 把地形存储减半并重启页面。上采样源码注明改造自 [pmndrs/upscaler](https://github.com/pmndrs/upscaler)，思路来自 [AMD FSR 2](https://gpuopen.com/fidelityfx-superresolution-2/)；所有 pass 共用 `axis_of(F)` 计算像素方向，否则同帧会画出两个位置。

**设计与实践**：适用：不能承受排序与多遍透明的实心场景；替代：排序混合管线，代价是多遍与带宽；契约：每像素只留最近命中、缝隙由 hull 判定；测试：关闭 hull，预期裂缝增加而遮挡关系不反转。

#### 光照与大气

```mermaid
flowchart TD
  accTitle: 嵌套高度图如何为每个像素提供光照
  A([眼睛位置]):::entry --> B[一级图表]:::core
  B --> C[二级图表]:::core
  C --> D[更远图表]:::core
  E[(砖块页面)]:::store --> B
  E --> C
  E --> D
  D --> F[阴影与天空查询]:::core
  F --> G([每像素光照]):::ok
```

光照没有烘在 splat 上，而是每帧从一组“从太阳看地面”和“从正上方看地面”的高度图里查。太阳图表有 20 张、每张 2048² 纹理，俯视图表有 18 张、每张 1024²；每组围绕眼睛附近逐级嵌套，每张比前一张宽一倍，太阳图表用更高纹理密度保留低日角细节。一块砖只进入“能完整容纳它的最小图表”，因此一个像素的近处遮挡可能来自小图表里的卵石，远处遮挡来自大图表里的山脊。图表不是每帧全部重画，而是由 `Charts.plan` 按缺失、眼位移动、太阳移动、图表老化等优先级每帧只挑少数几张；每张图表保留旧层与新层，`shade` 用 `shown` 在两者之间过渡。

`Charts` 拥有图表纹理与调度状态，`Air` 拥有空气散射、雾和天空表；两者都只读 `Frame` 与地形页面，不写地形。新图没画完时旧图继续服务；`known` 与 `shown` 决定哪些图可用、占多少权重，图表绘制还会保留上一帧记录供同帧采样。

```wgsl
// src/shaders/chart.wgsl，on_chart 与 pack_height；注释已翻译并补充
fn on_chart(c: Chart, rel: vec3f) -> vec3f {
    let p = rel + c.offset;
    return vec3f(dot(p, c.right), dot(p, c.up), dot(p, c.towards)) / (2.0 * c.half_) + 0.5;
}
// 高度占 24 位，绘制编号占 8 位；不清空整张图，旧编号的 texel 必然输给新编号
fn pack_height(z: f32, room: u32) -> u32 {
    return (room << 24u) | u32(clamp(z, 0.0001, 0.99999) * FULL_HEIGHT);
}
fn height_in(word: u32, room: u32) -> u32 {
    return select(0u, word & 0xffffffu, (word >> 24u) == (room & 0xffu));
}
```

`pack_height` 把高度和绘制编号一起存，未清空的旧 texel 自然输给新编号；`height_in` 用编号过滤残影。代价是高度 24 位、编号 8 位，换来不清 2048² 或 1024² 纹理。空气部分把散射做成三维表，逐帧重算 160×90 雾和 128×256 天空方向，而不是每像素积分二十步。

**设计与实践**：适用：太阳和眼位持续运动的大尺度地形；替代：把光照烘到 splat 或静态光图，代价是滞后或无法编辑；契约：图表独立刷新、新旧层交接、每像素只查少量候选图；测试：连续拖动太阳，预期阴影跟手且不闪断。

#### 子系统设计与实践

**子系统设计与实践**：适用：需要单遍实心合成又要动态光照；替代：延迟渲染加多遍阴影，代价是更多缓冲和更复杂的可见性；契约：可见性、合成、光照、上采样各自拥有状态，靠只读纹理和页面表连接；测试：同一 `Renderer` 切到静态大理石，预期图表/空气不参与而基础光照仍工作。

### 验证与基准

#### 检查与基准

```mermaid
flowchart TD
  accTitle: 检查与基准如何独立验证引擎
  A([运行检查]):::entry --> B[编译全部WGSL]:::core
  A --> G[打开首页检查]
  B --> C{对比精确参考}:::core
  C -->|通过| D([输出通过结果]):::ok
  C -->|失败| E[保存差异图]:::danger
  E --> F([非零退出]):::danger
  G --> D
  G --> F
```

`npm run check` 不是单元测试的替代品，而是把引擎放进真实浏览器、真实显卡里，先让所有 WGSL 编译通过，再运行一组“有另一条算法作真值”的断言：场上再场、最近者在两位里的比较、地球尺度取整、检查重生字段、精确射线与球体、灯光和上采样等。README 记录完整检查约 8 分钟；日志中一次完整轮次为 90 项。失败时 `scripts/check.ts` 会把 splat 图、精确参考图和差异标记写到 `scratch/`，便于人眼判断“是 splat 错了还是参考错了”。

基准测试先看显卡是否空闲：`scripts/bench.ts` 连续采样 `nvidia-smi`，利用率超过 20% 且未传 `--anyway` 就拒绝测量。计时调用会干扰其他程序，也会让负载污染结果；检查也坚持“卡忙时绝不计时”。这两套工具只在开发期使用。

```ts
// scripts/bench.ts；注释已翻译并补充
const before = await load();
if (before !== null && before > 20 && !process.argv.includes('--anyway')) {
    console.log(`The card is ${before} % busy with something else, so nothing was measured.`);
    process.exit(2);
}
const server = await serve();
try {
    const page = await openPage(`${server.url}bench.html`, { exactTimes: true });
    // 从这里开始才允许计时；页面内会逐 pass 读 timestamp
    await ready(page, 900);
} finally {
    await server.close();
}
```

**设计与实践**：适用：需要证明数值正确性的 GPU 管线；替代：只做截图对比，代价是难定位偏差；契约：同一输入必须有独立算法或几何真值可对照；测试：故意反转最近者比较，预期深度与颜色检查立即失败。

#### 子系统设计与实践

**子系统设计与实践**：适用：GPU 行为受驱动/硬件影响、不能只靠类型检查；替代：CI 里只跑结构测试和金图，代价是覆盖不到驱动差异；契约：每个断言都能被故意破坏、失败能留下可复现样本；测试：给检查一个错误的 WGSL 结构布局，预期结构测试先失败而不是渲染出黑图。

## 核心运行链路

### 启动：从打开页面到可交互

```mermaid
sequenceDiagram
  accTitle: 从打开页面到首批地面可交互
  participant P as 页面
  participant D as 设备
  participant G as 地形场
  participant R as 渲染器
  participant Q as GPU队列
  P->>D: openGpu
  alt 特性不足
    D-->>P: NoGpu
    P->>P: 显示故障页
  else 通过
    D-->>P: GPUDevice
    P->>R: prepare
    P->>G: buildGround
    P->>R: setScene
    loop 等待首批地块
      P->>R: frame
      R->>G: prepare
      G-->>R: choose与build
      R->>Q: submit
      Q-->>R: 回读完成
      R-->>P: drawn与stats
    end
    P->>P: 隐藏加载层
  end
```

启动链路的同步点是“设备、管线、地面存储三者就绪”，但 GPU 工作仍是异步的。`openGpu` 先校验特性集和限额，缺少任何一项就直接进入故障页，不会尝试半套管线；`prepare` 负责编译帧管线与上采样器，`buildGround` 负责分配存储和编译建场管线，两者可并行；`setScene` 把地形场接到渲染器并创建屏幕级缓冲。之后每一帧 `frame` 内都会调用 `ground.prepare` 编码 `init/choose/build`，第一帧的 `init` 发放根砖块，后续帧才逐步把首批地面细化到阈值。加载层的消失由“回读统计”决定，而不是由固定的秒数决定；`LONGEST_START` 只是慢卡的兜底。

```ts
// src/main.ts，start；节选，注释已翻译并补充
const canvas = document.getElementById('view') as HTMLCanvasElement;
const context = canvas.getContext('webgpu');
const gpu = await openGpu(showTrouble);
if (!context) throw new NoGpu('The browser would not draw WebGPU on this page.');
const format = navigator.gpu.getPreferredCanvasFormat();
context.configure({ device: gpu.device, format, alphaMode: 'opaque' });

const renderer = new Renderer(gpu, format);
const camera = new Camera();
camera.attach(canvas);
// 地形与大理石共用渲染器，只在 Stage 实现上分叉
const stage = await (options.get('scene') === 'marbles' ? marbles : ground)(gpu, renderer, camera);
```

```mermaid
flowchart TD
  accTitle: 失败由谁报告与重试
  N0["特性/限额不足"]
  N1["设备层"]
  N2["存储不足"]
  N3["buildGround"]
  N4["frame编译或执行"]
  N5["WebGPU设备错误事件"]
  N6["页面层"]
  N7["GPU调度"]
  N0 -->|"返回NoGpu"| N1
  N1 -->|"报告"| N6
  N2 -->|"异步错误检查"| N3
  N3 -->|"报告"| N6
  N4 -->|"失败上报"| N5
  N5 -->|"上报"| N6
  N6 -->|"只展示不重试"| N7
  N7 -->|"again govern重试"| N4
```

失败时的责任方在图中是分开的：特性/限额不足由设备层返回 `NoGpu`；存储不足由 `buildGround` 的异步错误检查报告；某次 `frame` 编译或执行失败由 WebGPU 设备错误事件上报，页面层只负责展示。这里没有“CPU 重试建场”的逻辑，因为一旦进入 GPU 调度，重试也必须由 GPU 的 `again`、`govern` 与下一帧 `choose` 完成。

### 一帧：从相机到上屏

```mermaid
sequenceDiagram
  accTitle: 一帧从相机输入到画面提交
  participant L as 主循环
  participant R as 渲染器
  participant G as 地形场
  participant Q as GPU队列
  participant C as 画布
  L->>R: frame
  R->>R: 写uniform
  R->>G: prepare
  G-->>R: choose与build
  R->>Q: submit
  R-->>L: 立即返回
  Q->>C: present上屏
  Q-->>R: 回读完成
  R-->>L: 下帧更新stats
  Note over R,G: commit提交状态
```

这一帧里，CPU 只做三件事：把相机和参数写进 uniform，向地形场要一段“编码好的构建命令”，把整帧命令提交给 GPU。`frame` 的返回是立即的；`Q-->>R` 的回读（`mapAsync`）和 `Q->>C` 的上屏都在 GPU 时间线上异步发生。图中的 `commit` 是地形状态提交点：`choose` 写计划，`build` 写场和页面，`commit` 才把 `OPEN`/`HIDDEN` 等节点状态真正落下去。本帧的 `choose` 读到的是上一帧 `commit` 的结果，但 `commit` 之后同帧 `cut/show` 立刻能看到新的开关；`slide` 与父子同开同关用于吸收新旧细节的视觉跳变。

```ts
// src/world/ground.ts，prepare；节选并简化，注释已翻译并补充
const p = encoder.beginComputePass(describe('choose'));
run(skyline, WAYS);
run(choose, wide);
run(govern, 1);
run(retire, wide);
run(accept, wide);
run(resolve, Math.ceil(MOST_FAMILIES / 64));
run(order, 1);
p.end();

const made = encoder.beginComputePass(describe('build'));
// 先重建要用的旧字段，再建新家族，最后统一提交节点状态
made.setPipeline(recall); made.dispatchWorkgroupsIndirect(b.plans, 48);
made.setPipeline(refineAgain); made.dispatchWorkgroupsIndirect(b.plans, 72);
made.setPipeline(cells); made.dispatchWorkgroupsIndirect(b.plans, 24);
made.setPipeline(splatter); made.dispatchWorkgroupsIndirect(queue, 0);
made.end();

const last = encoder.beginComputePass(describe('choose'));
last.setPipeline(commit);
last.dispatchWorkgroups(Math.ceil(families / 64));
last.end();
```

最容易被误解的是“`prepare` 返回”不等于“GPU 做完了”。`prepare` 只在命令编码器里追加 pass，`submit` 后显卡才执行；CPU 继续下一帧，下一帧开头再读上一帧统计。这个异步窗口让 Walker 用旧高度、Governor 用旧耗时，也允许 Charts 按上一帧地面规划下一批。

### 资源紧张：让位与重建

```mermaid
sequenceDiagram
  accTitle: 字段让出后如何在同一帧重建
  participant C as 选择
  participant T as 回收
  participant B as 构建
  participant S as 空闲栈
  C->>T: 标记回收
  T->>S: 归还字段
  C->>C: 需要子砖
  C->>S: 申请字段
  alt 有空闲字段
    S-->>B: 分配字段
    B->>B: recall读Stock
    B->>B: refine并emit
    B-->>C: 提交新页
  else 无空闲字段
    B-->>C: 保留请求
  end
```

当存储接近满时，`choose` 不再只问“这块砖够不够细”，还要问“它值不值得留下”。源码把“视野内”的地面排在离屏地面之前，离屏地面可以按 `OUT=0.55` 的系数变粗；当计入在途回收后的空闲空间低于 10% 时，`keep` 逐帧上调；只有 `room` 低于 3% 时目标才允许升到 `KEEP_MOST=2.0`，平时最多到 `KEEP_SEEN=0.9`，视野内再取更小值，不会为了腾空间把正在看的地面一起变粗。只有在视野内仍在等、且离屏地面已经让无可让时，`strain` 才整体放大允许的 cell 大小，最高 4 倍；队列清空、空间回到 8% 以上后再慢慢回落。这解释了为什么同一块地面不会“变细—变粗—再变细”来回振荡。

```mermaid
flowchart TD
  accTitle: 资源让位与字段重建如何配合
  N0["retire"]
  N1["字段 chunk family"]
  N2["accept"]
  N3["新 family"]
  N4["choose"]
  N5["gather.recall"]
  N6["Stock"]
  N7["refine"]
  N0 -->|"归还"| N1
  N1 -->|"让位后分配"| N2
  N2 -->|"本帧分配"| N3
  N3 -->|"一砖一帧只变一种状态"| N4
  N5 -->|"读首次建场Stock"| N6
  N5 -->|"缺Stock时约11百分比不同"| N7
  N6 -->|"补齐后108702次无一不同"| N7
```

`retire` 先归还不用的字段、chunk、family，`accept` 再在本帧分配新 family；`choose` 要求一砖一帧只变一种状态。字段重建走 `gather.recall`：读首次建场记下的 `Stock`，再 `refine`。缺少 Stock 时日志记录约 11% 的重建字段不同并出现孔洞；补齐后 108,702 次重建无一不同。

```wgsl
// src/shaders/choose.wgsl，retire；节选并省略 chunk 归还，注释已翻译并补充
@compute @workgroup_size(64)
fn retire(@builtin(global_invocation_id) id: vec3u) {
    let e = id.x;
    let plan = plans.each[e];
    if ((plan & (PLAN_DROP | PLAN_LET_GO)) == 0u) { return; }
    let family = nodes[e].kids;
    // 任一子砖还在请求自己的子级时不能回收，否则它的位置会刚归还又被当帧填掉
    for (var o = 0u; o < 8u; o++) {
        if ((plans.each[family * 8u + o] & PLAN_WISH) != 0u) { return; }
    }
    if (nodes[e].field != NONE) {
        give_back(atomicAdd(&control.fields, 1), FAMILIES, nodes[e].field);
        nodes[e].field = NONE;
    }
    if ((plan & PLAN_DROP) == 0u) { return; }
    give_back(atomicAdd(&control.families, 1), 0u, family);
    nodes[e].kids = NONE;
}
```

失败分支是“无空闲字段”：`again` 写入占位任务并返回，请求留到下一帧，`govern` 视等待情况决定是否压紧 `strain`。它不会让 CPU 介入分配，也不会写别人的槽位；代价是可见区块可能晚几帧变细，换来单一分配者。

## 关键机制与设计取舍

### 机制：整数坐标与可复现的八叉树

读图目标：看清一块砖的场怎样从父场精确得到，并在任意显卡上保持同一份结果。

```mermaid
flowchart TD
  accTitle: 八叉树细分如何做到无缝且可复现
  A[(父场19立方)]:::store --> B[[三次B样条粗化]]:::core
  B --> C[[叠加一层细节]]:::core
  C --> D[打包为半精度]:::core
  D --> E[(子场3430字)]:::store
  F[(根球整步计算)]:::entry --> G[按格舍入]:::warn
  G --> E
```

砖块是 16³ 个 cell，但存的是 19³ 个三次 B 样条权重：多出的一圈用于边界插值，正好 19³=6859 个半精度权重，打包成 3430 个 32 位字（13,720 字节）。父场的权重经过 B 样条细分，在子场的奇数格点上给出精确的父级表面；然后 `refine` 再叠加一层该级别的噪声细节。于是子场既保留父级的大形，又只增加“这一级才看得见”的细节，且任何相邻砖块在共享面上用同一套权重、同一个多项式，不需要 T 缝缝合。铁律是**父场必须比子场粗一级且始终可读**：子场可以丢，父场在子场被拆分期间必须保留。

```mermaid
flowchart TD
  accTitle: 坐标如何转成相对眼睛米数
  N0["Spot.at + rest"]
  N1["整步相减"]
  N2["相对眼睛米数"]
  N0 -->|"先整步相减"| N1
  N1 -->|"转成米数"| N2
```

世界半径 6,371 km，若存成距世界中心的 `float32` 米数，半米处已无精度；源码把位置保存为 1/256 m 的整数步长 `Spot.at` 加局部余量 `rest`，在 `from_eye` 里先整步相减，再转成相对眼睛的米数。

```mermaid
flowchart TD
  accTitle: 整步坐标如何变成相对眼睛的浮点位置
  A[(整步与余量)]:::store --> B[整步相减]:::core
  B --> C[转局部米数]:::core
  C --> D[[射线求交]]:::async
  D --> E([碰撞与查询]):::ok
```

`altitude()` 把高度差拆成整数平方和局部线性项；最粗的根场由 `root_at` 直接在 cell 单位里用整数算，因为最后一位舍入在 262 km 的 cell 上价值 500 m。日志记录过，M1 Max 上旧写法让部分地面偏差 9–13 m；改成按格计算后，99,824 个近表面权重全部是最接近的半精度值。

```wgsl
// src/shaders/refine.wgsl，nearest_half 与写回；两处节选，注释已翻译并补充
fn nearest_half(v: f32) -> f32 {
    let e = max(i32((bitcast<u32>(v) >> 23u) & 0xffu) - 127, -14);
    let step = bitcast<f32>(u32(e - 10 + 127) << 23u);
    return round(v / step) * step;
}
// 先按 f16 的最近偶数舍入，再打包；否则不同显卡的 pack2x16float 可能给出不同结果
for (var o = row * SIDE + (row & 1u); mine && o < (row + 1u) * SIDE; o += 2u) {
    let i = o - above * SIDE;
    field[job.target_ * WORDS + o / 2u] =
        pack2x16float(vec2f(nearest_half(clamp(line[i], -60.0, 60.0)),
                           nearest_half(clamp(line[i + 1u], -60.0, 60.0))));
}
```

```mermaid
flowchart TD
  accTitle: 半精度写回如何保证跨卡一致
  A([浮点权重]):::entry --> B[按f16步长舍入]:::core
  B --> C[打包进u32]:::core
  C --> D[(3430字子场)]:::store
  E[(Stock石块)]:::store --> F[同输入重建]:::warn
  F --> B
  D --> G([逐字比较通过]):::ok
```

设计选择是用半精度换显存、用显式舍入换跨卡一致：不依赖 `shader-f16`，而是把两个 `f16` 装进一个 `u32`；更简单的 `f32` 权重会把内存翻倍到约 27 KB/砖。代价与竞态边界都落在重建：若重新在当前地面找石块，同一块砖会落在另一个高度；源码用 `Stock` 固定首次石块，再让 `recall` 原样交回 `refine`，检查会重建 4,800 次并逐字比较 `field`。

**设计与实践**：适用：需要从轨道看到砂砾、且显存只够放一层场的场景；替代：只用全精度场并预生成所有级别，代价是内存爆炸；契约：父场加一层细节、显式半精度舍入、Stock 固定石块；测试：在另一块显卡或另一轮启动中重建同一砖块，预期 3430 个字完全一致。

### 机制：无排序的最近者胜出

读图目标：看清像素最终保留哪一个 splat，以及 64 位与 32 位原子为何能给出同一张图。

```mermaid
flowchart TD
  accTitle: splat 如何在不排序的情况下赢得像素
  A([splat覆盖像素]):::entry --> B{有64位原子}:::core
  B -->|有| C[一次64位最大写入]:::ok
  B -->|无| D[先写最大近度]:::core
  D --> E{近度相同}:::warn
  E -->|是| F[记入ties表]:::warn
  E -->|否| G[交换编号]:::core
  C --> H([保留最近命中]):::ok
  F --> H
  G --> H
```

每个 splat 在生成时就带好了自己的位置、法线、粗糙度、颜色和父级外观；`cut` 只决定哪些页面、页面里保留多少个 splat，以及每个 splat 的屏幕半径。真正的像素竞争发生在 `splat` pass：对每个覆盖到的像素，计算这个 splat 在该像素射线上的真实命中深度（圆盘或弯球，不是屏幕空间的圆点），然后调用 `offer(pixel, id, nearness)`。64 位原子可用时，一次 `atomicStoreMax` 把 `vec2u(id, nearness)` 写进同一个 `atomic<vec2u>`；`vec2u` 的两个 32 位分量拼成 64 位无符号整数，清空后的 0 代表无限远。没有排序、没有逐帧重建深度列表，像素在写入时就已经是最近者。

```mermaid
flowchart TD
  accTitle: 32位路径如何避免编号被远者覆盖
  B{比较近度}:::core -->|更小| X([放弃]):::danger
  B -->|相等| T([记入ties]):::warn
  B -->|更大| C[原子写近度]:::core
  C --> D{交换编号}:::core
  D -->|失败| E[重读近度]:::warn
  D -->|成功| G([像素归属]):::ok
  E --> F{仍属于我}:::warn
  F -->|是| D
  F -->|否| X
```

没有 64 位原子时，两个 `u32` 不能作为整体原子更新。`nearest32` 先对近度做 `atomicMax`，只有自己赢了近度，才用 `atomicCompareExchangeWeak` 把编号从“刚才读到的值”换成自己的编号；交换失败则更新旧值并确认近度是否仍属于自己，不属于就退出。

近度完全相同的 splat 进入 `ties` 表，由 `ties.wgsl` 按最大编号裁决；编号带 `PUT` 标记，避免 0 被当成空像素。源码测试要求两套路径在 44,169,206 个地面像素上深度和编号逐位一致。

```wgsl
// src/shaders/nearest32.wgsl，offer；注释已翻译并补充
const PUT = 0x80000000u;
const MOST_TRIES = 1024u;

fn offer(pixel: u32, id: u32, nearness: f32) {
    let key = bitcast<u32>(nearness);
    if (atomicLoad(&seen[pixel].nearness) > key) { return; }
    let number = id | PUT;
    var held = atomicLoad(&seen[pixel].number);
    let before = atomicMax(&seen[after(pixel, held)].nearness, key);
    if (before == key) {
        let k = atomicAdd(&ties.count, 1u);
        if (k < arrayLength(&ties.list)) { ties.list[k] = array<u32, 3>(pixel, number, key); }
    }
    if (before >= key) { return; }
    for (var tries = 0u; tries < MOST_TRIES; tries++) {
        let put = atomicCompareExchangeWeak(&seen[pixel].number, held, number);
        if (put.exchanged) { return; }
        held = put.old_value;
        // 用 atomicOr 读回近度，避免普通 load 读到缓存里的旧值
        if (atomicOr(&seen[after(pixel, held)].nearness, 0u) != key) { return; }
    }
}
```

```mermaid
flowchart TD
  accTitle: 为什么最近者写入不需要排序
  A([splat集合]):::entry --> B[[按像素并发写入]]:::core
  B --> C[(每像素最近记录)]:::store
  B --> D([64位或32位路径]):::warn
  D --> E{逐位一致}:::core
  E -->|是| F([允许回退]):::ok
  E -->|否| G([禁用该路径]):::danger
```

这里用的是 WGSL 原子的 relaxed ordering：同一位置有全序，不同位置之间没有顺序保证，所以不能“先写近度、再写编号”就离开；编号只能交换之前读到的旧值，失败时还要确认近度仍属于自己。这个不变量让算法无锁无等待；64 位路径没有 load 返回值，因此两套语义必须等价。取舍是带宽与排序成本：按深度排序 10M 级 splat 每帧都要重排，且有全局依赖；最近者写入是 O(覆盖像素) 的局部操作，和页面顺序无关。代价是并发写冲突、无法做真正透明混合；`filter` 与 `shade` 只在胜出后做局部修补。

**设计与实践**：适用：实心地表、不需要逐 splat 透明的场景；替代：深度排序后混合，代价是排序和额外存储；契约：同一像素只允许一个最近命中，两套原子实现逐位等价；测试：让两个等距 splat 竞争同一像素，预期编号大者赢且结果稳定。

### 机制：GPU 预算与压力回收

读图目标：看清一块场的释放、重建和等待空间之间的状态，以及 CPU Governor 为什么不能直接改细节。

```mermaid
stateDiagram-v2
  accTitle: 地形字段在让出与重建之间的状态
  [*] --> 持有: 首次细分
  持有 --> 已释放: 不再需要
  已释放 --> 重建中: 子级要分裂
  重建中 --> 持有: 父场与Stock重建
  重建中 --> 已释放: 无空闲字段
  已释放 --> [*]: 家族回收
```

| 状态 | 进入条件 | 约束与行为 | 可执行动作 |
| --- | --- | --- | --- |
| 持有 | 根场初始化或子场细分完成 | `field != NONE`；可被 refine/emit/gather 读取；父场必须仍在 | 让出、继续细分、作为父场 |
| 已释放 | 无孙级且不在 `under_foot` 区域 | 字段槽位归还；父场仍保留；不能再从该字段 emit | 等待子级请求、家族回收 |
| 重建中 | 子级准备分裂或脚下需要，且拿到空闲字段 | 由 `again` 排入构建列表；`gather.recall` 读 Stock；本帧 build 内 refine | 完成回到持有；无空间退回已释放 |
| 已回收 | 家族不再需要且子树已关闭 | family、chunks、字段均归还；节点状态清零 | 槽位可被下一家族复用 |

`choose` 的核心是单一排序键：当前视角下这块砖的 cell 有多大。它同时看当前位置、下一帧位置和中点，避免高速掠过漏砖；再把视野内、脚下、远离视野折算成需求倍数。需求编成 64 个桶，视野内再加 `SEEN_FIRST` 偏移，`govern` 汇总为本帧 family 上限。

压力回收不是“满了就全变粗”，而是逐级退让：先让离屏地面变粗，再让视野内低需求让位，仍不够才提高 `strain`；`keep` 升高后要等空间回到 18% 以上才回落，视野内还有上限，避免刚变细又变粗。

```mermaid
flowchart TD
  accTitle: Governor 如何只调节建场预算
  A[(上一帧耗时)]:::store --> B[估算剩余时间]:::core
  B --> C{屏幕过粗}:::core
  C -->|是| D[至少seenMs]:::warn
  C -->|否| E[按剩余时间]:::core
  D --> F[family上限]:::core
  E --> F
  F --> G([下一帧构建]):::ok
  G --> A
```

CPU 的 Governor 只决定本帧允许制作多少 family，用实测耗时与屏幕节奏算剩余时间，明确不改 `detail` 或 cell 大小。早期版本让 Governor 调细节，地面会“变清楚、走路时变糊、再变清楚”；拆开质量与速度后振荡才消失。

```ts
// src/gpu/governor.ts，hear；注释已翻译并补充
const rest = waiting ? Math.max(0, ms - this.families * this.perFamily) : ms;
const quick = SOFT * this.beat;
const doubts = this.halved ? rest < 0.7 * quick : this.beat < 12 && rest > quick;
this.against = doubts ? this.against + 1 : Math.max(0, this.against - 1);
if (this.against > PATIENCE) { this.halved = !this.halved; this.against = 0; }
const soft = this.halved ? Math.min(LONGEST, quick * 2) : quick;
let room = soft - rest;
if (late > 0) room = Math.max(room, this.seenMs);
const want = Math.min(most, Math.max(FEWEST, room / this.perFamily));
this.families += (want - this.families) * FOLLOW;
```

```mermaid
flowchart TD
  accTitle: 一帧内砖块状态变更如何保持单写者
  A([choose计划]):::core --> B{让出或回收}:::core
  B -->|是| C[retire归还]:::warn
  B -->|否| D{申请子家族}:::core
  D -->|是| E[accept分配]:::core
  C --> F[同帧不再复用该槽]:::danger
  E --> G([build写场与页面]):::ok
```

竞态边界是“同一帧只能做一件事”：砖块不能既申请子家族又回收自己，也不能让 `retire` 回收的字段被另一块砖同帧重新分配；`retire` 若看到子砖有 `PLAN_WISH` 就放弃回收。三张栈与 `again` 计数在同一控制块里，取栈和归还分属不同 pass，避免同一槽位被重复取走。代价是所有分配必须发生在已知、固定顺序的 pass 中；这也是无锁运行的前提。

**设计与实践**：核心设计：单帧单状态变更、固定 pass 顺序；不变量：取还与重建不在同帧争槽，防止状态覆盖。迁移：适用固定容量实时资源；替代通用分配器，代价原子复杂度；契约一帧一状态；测试视野内外同时请求先保视野内。

### 机制：嵌套高度图与时间交接

读图目标：看清一张新图表怎样替换旧图表，而不在阴影边缘闪出半明半暗。

```mermaid
sequenceDiagram
  accTitle: 新旧光照图如何平滑交接
  participant P as 图表调度
  participant O as 旧图表
  participant N as 新图表
  participant S as 着色
  P->>O: 保留旧层
  P->>N: 新层绘制
  S->>O: 读旧图阴影
  S->>N: 读新图阴影
  S->>S: 按shown混合
  P->>O: 交接后释放
```

图表不是普通阴影贴图：它把“从太阳看地面”和“从正上方看地面”分别压成高度图，并按距眼睛的尺度嵌套。太阳图表看的范围比俯视图表更集中，因为要保留低角度光的细节；俯视图表则提供天空可见度和地面反弹光所需的“上方有没有遮挡”。`Charts.plan` 每帧只选少数几张最需要的图表重画，`charts.ts` 维护 `SUN_CHARTS=20`、`TOP_CHARTS=18` 以及额外的 `SUN_KEPT`/`TOP_KEPT` 层，新图总被画进一个空闲层，旧图层继续被读取，直到淡入完成。`shown` 从 0 到 1 的过渡在 `shade.wgsl` 中按“先分别求新旧图的遮挡，再混合遮挡量”完成，而不是把两张图的颜色各乘一半再相加；后者会在山脊从一张图切到另一张图时闪出 50% 的太阳。

图表还处理“旧图可能比新图更广”的边界：源码用 `suns_apart`、`suns_hollow`、`holds` 等位图和球，描述边缘与中心空洞由哪张图负责，避免把山脊误判为遮挡。所有俯视图表共享同一组坐标轴，锚点每 5 km 才重设，避免图轴跟着每一步抖动；空气表逐帧重算，供每像素查表。

```mermaid
flowchart TD
  accTitle: 图表边缘和中心的空洞由谁负责
  A[(当前图表)]:::store --> B{砖块靠近边缘}:::core
  B -->|是| C[导入下一层]:::warn
  B -->|否| D{中心留给小图}:::core
  D -->|是| E[查更小图表]:::core
  D -->|否| F[查本图高度]:::core
  C --> G([阴影判定]):::ok
  E --> G
  F --> G
```

```wgsl
// src/shaders/sun.wgsl，sun_free_of；注释已翻译并补充
for (var bits = ask; bits != 0u; bits &= bits - 1u) {
    let k = firstTrailingBit(bits);
    let two = ((F.suns_two >> k) & 1u) != 0u;
    let gone = ((F.suns_gone >> k) & 1u) != 0u;
    let coming = ((F.suns_new >> k) & 1u) != 0u;
    var shown = 1.0;
    if (coming) { shown = charts[select(k, ALL_CHARTS + k, gone)].shown; }
    var change = 0.0;
    for (var turn = select(0u, 1u, gone); turn < select(1u, 2u, two); turn++) {
        let shut = shut_in(k, turn == 1u, level, hollow, rel, n, cell, taps);
        if (turn == 0u) { now = max(now, shut.x); change = shut.x; }
        if (turn == 1u || !coming) { was = max(was, shut.y); change = abs(change - shut.y); }
    }
    moved += change * vec2f(select(beside_shown, select(shown, 1.0 - shown, gone), coming), 1.0);
    if (min(now, was) >= 1.0) { return 0.0; }
}
// 先在图表层面合并旧、新遮挡，再按 shown 混合；逐图混合会闪出半影
return 1.0 - mix(was, now, known.x / max(known.x + known.y, 1e-6));
```

```mermaid
flowchart TD
  accTitle: 阴影存splat还是每帧图表
  A([太阳或地形变化]):::entry --> B{光照存在哪}:::core
  B -->|splat上| C[需重写全部splat]:::warn
  B -->|图表上| D[[只重画少数图表]]:::core
  D --> E[(新旧层交接)]:::store
  E --> F([逐像素查表]):::ok
  C --> G([滞后或带宽高]):::danger
```

机制用计算换带宽稳定性：阴影不存 splat，每帧重画几张图表再逐像素查表，所以太阳、眼位和地形变化都不必重写所有 splat 的光照。代价是图表纹理、调度与旧层保留复杂；源码靠额外图层、`before` 记录和 5 km 锚点避免闪断与图轴抖动。更简单的替代是单张级联阴影贴图加静态太阳，代价是远处精度和动态性有限。

**设计与实践**：适用：太阳动态、观察距离跨多个数量级；替代：单张 CSM 或烘焙光照，代价是精度或动态性；契约：图表独立刷新、旧新层交接、空间分层而不是按距离硬切；测试：同一地点连续拖动太阳，预期阴影平滑移动、图表切换处没有半影闪烁。

## 实践建议与设计启示

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 地球尺度，float32 精度不足 | 整数基准 + 局部余量，先做整步相减 | 小场景可用局部原点 + float64；跨场景传送时要重建基准 | 在距原点 10,000 km 处静止 10 秒，比较相邻帧像素抖动 |
| 显存有限，不能为每级细节保存全量数据 | 父级可复现子级，可丢弃数据写明重建输入 | 有编辑时必须记录版本/差异，不能只靠固定 Stock | 清空可丢弃层后重建，逐字节比对场与页表 |
| 单帧预算，CPU 不能逐砖决策 | GPU 侧排序 + 固定的间接调度接口 | 小场景可让 CPU 选砖，但保留“计划-构建-提交”三段 | 采集 p99 帧时间并检查 `waiting` 是否持续下降 |
| 不排序做最近者胜出 | 单遍深度/编号写入，深度相同可裁决 | 透明或半透明场景需排序或分桶，不能直接套用 | 构造等距与遮挡用例，检查深度、编号和透明度 |
| 光照随太阳与地形变化 | 图表独立于相机刷新，新旧层交接 | 静态光照可预烘焙；小场景可降低图表层数和分辨率 | 拖动太阳并快速转镜头，检查阴影是否滞后/闪烁 |
| 需要可信的 GPU 数值 | 每条断言有另一条算法或几何真值 | 无 GPU CI 可降级为金图 + 结构测试 | 故意破坏一个比较方向，确认检查必然失败 |

### 最小接入与运行边界

```mermaid
flowchart TD
  accTitle: 本地运行与部署边界
  subgraph Local[开发机]
    A[(仓库源码)]:::store --> B[Vite开发服务]:::core
    B --> C[静态dist]:::store
  end
  subgraph Browser[浏览器标签页]
    D([页面与canvas]):::entry --> E[[WebGPU设备]]:::core
    E --> F([画布与输入]):::ok
  end
  B --> D
  C --> D
```

mote 是一个浏览器应用，不是通用渲染库：源码没有提供“安装后 import 的引擎包”，`Scene` 只是内部接口；集成方式目前是 fork 或直接改应用。开发机只需要 Node 24、npm 和一块满足条件的桌面 GPU；运行边界完全落在浏览器标签页内，开发服务器只负责把源码和 `public/` 静态资源送到浏览器，部署时 `dist/` 可以放到任何静态托管。没有后端、数据库或外部渲染服务需要接入。README 明确要求桌面版 Chrome/Edge 157+，且需要 `subgroups`、`texture-formats-tier1`、`float32-filterable`；64 位原子和 `timestamp-query` 是可选能力，缺失时前者走 32 位回退、后者只影响面板计时。

```ts
// src/gpu/device.ts，openGpu；节选，注释已翻译并补充
const missing = Object.entries(REQUIRED).filter(([name]) => !adapter.features.has(name));
if (missing.length > 0) {
    // 缺特性就直接拒绝，避免半套管线在黑屏上继续跑
    throw new NoGpu(`This browser or graphics card lacks ${missing.map(([name, words]) => `${words} (${name})`).join(', ')}.`);
}
const timed = adapter.features.has('timestamp-query');
const atomics64 = adapter.features.has('atomic-vec2u-min-max') && !narrow;
const device = await adapter.requestDevice({
    requiredFeatures: [
        ...Object.keys(REQUIRED),
        ...(timed ? ['timestamp-query'] : []),
        ...(atomics64 ? ['atomic-vec2u-min-max'] : []),
    ],
    requiredLimits: {
        ...Object.fromEntries(AS_LARGE.map((name) => [name, adapter.limits[name]])),
        maxComputeWorkgroupStorageSize: 25 * 1024,
    },
});
```

```bash
npm install
npm run dev
# 默认地形: http://localhost:5200
# 静态大理石: http://localhost:5200/?scene=marbles&splats=20
# 减小地面存储: /?room=1
# 1440 行 + 上采样: /?height=1440
npm run build
```

| 文件/目录 | 作用 | 修改时的注意点 |
| --- | --- | --- |
| `package.json` | Vite、TypeScript、check/bench 脚本 | `type: module`、Node 24；构建前会跑 `tsc --noEmit` |
| `src/main.ts` | 启动、URL 参数、主循环、`window.mote` 杠杆 | 不要在 CPU 里加入逐砖选择；新增杠杆要同步 README |
| `src/gpu/device.ts` | 特性集与限额协商 | 新增必需特性会让旧卡直接进入故障页，必须评估回退路径 |
| `src/world/ground.ts` | 存储容量、构建与销毁 | 改 `ROOM` 或字段布局会影响最大分辨率与显存上限 |
| `src/shaders/common.wgsl` | 共享记录、页面与打包格式 | `structLayout` 从这里读偏移，改字段必须同步宿主代码 |
| `src/check/`、`src/bench/` | 真值检查和 pass 计时 | 新机制必须能在另一个算法或几何真值上失败 |

### 选型判断

```mermaid
flowchart TD
  accTitle: 何时适合采用 GPU 流式场与 splat 架构
  A([写实大地形]):::entry --> B{光源与光照固定}:::core
  B -->|是| C([优先烘焙与网格]):::ok
  B -->|否| D{WebGPU特性稳定}:::core
  D -->|否| E([桌面原生或降级]):::warn
  D -->|是| F[砖块场与splat管线]:::core
  F --> G([先用小场景验证]):::ok
```

如果你的场景是固定光源、静态地形、需要透明或精确硬表面，传统网格/预烘焙仍然是更简单的选择；这套管线的价值在于“地形范围远大于显存、观察距离跨多个数量级、还要动态太阳和实时生成”。选型时应先确认目标设备是否稳定提供 WebGPU 必需特性，以及是否能接受 Chrome/Edge 桌面端的限制；若不能，应该准备原生或预生成降级方案。即使决定采用，也建议先用一个固定小场景验证“位置精度、父场重建、最近者写入、图表交接”四个契约，再扩展到地球尺度；否则一次改动会同时触发好几层状态问题，很难定位。

### 排障路径

```mermaid
flowchart TD
  accTitle: 画面异常时先看什么
  A([画面异常]):::entry --> B{先看症状}:::core
  B -->|闪烁| C[查图表交接]:::warn
  B -->|孔洞| D[查字段重建]:::warn
  B -->|掉帧| E[查预算与让位]:::warn
  B -->|启动失败| F[查特性与限额]:::danger
  C --> G([记录回读指标]):::ok
  D --> G
  E --> G
  F --> G
```

排障时先判断问题属于“几何/状态”还是“光照/时序”。出现孔洞或裂缝，优先看 `Stock` 是否完整、重建后的字段是否逐位一致、`hull` 是否真的覆盖了实心块；出现阴影闪烁或突然半明半暗，优先看新旧图表是否在同一帧交接、`shown` 是否被截断、`suns_apart` 是否说明图表间距过大；掉帧则先看 `waiting`、`full`、`strain` 和 `Governor.families`，不要把“CPU 渲染循环慢”和“GPU 建场慢”混在一起。启动失败则回到 `openGpu` 的错误信息；源码会明确列出缺少的特性或限额，不需要从黑屏猜。记录回读指标（`drawn`、`stats`、`meter`、`popped`）比反复截图更能区分状态问题和着色问题。

### 已知限制与简化策略

- 平台与特性：README 只支持桌面 Chrome/Edge 157+，需要 `subgroups`、`texture-formats-tier1`、`float32-filterable` 和至少 25 KB 工作组共享内存；Firefox、Safari 和手机目前不能运行。`atomic-vec2u-min-max` 可缺失，但会走更慢的 32 位路径。
- 显存与规模：README 给出 1080p 约 4.2 GB、其中地面存储约 3.1 GB 的量级；`?room=1` 可以减半，但会减少可保留的细节。不同显卡的耗时不同，材料只给出 RTX 3080、M1 Max 等实测，不能把单卡数字外推为所有设备。
- 功能范围：README 明确尚未实现 crisp solids（房屋、树、水、挖掘、角色）；当前世界是程序化地形和石头，不是通用场景编辑器。源码没有公开稳定的库 API；`Scene` 是内部接口，外部接入需要 fork，材料未说明官方会否抽成包。
- 简化复刻：先做单级 64³ 场 + 每砖一个页面 + 最近者写入 + 单张 `hull`，保留“整数坐标、页面抽稀、每像素单最近命中”三个契约。
- 暂不引入嵌套光照图、时域上采样和八叉树；用固定太阳与直接着色，等出现跨尺度接缝或内存压力，再逐项加入父场细分、`Stock` 和 Governor，每一步都能用更小的输入验证。

### 设计启示

mote 最反直觉的是把“世界”当成可丢弃、可重建的压缩表示，而不是必须驻留的资源。显存因此从“能装多少世界”变成“能装多少可见细节”，GPU 也能按像素需求自主安排工作。

```mermaid
flowchart TD
  accTitle: 优化前应先做到哪些习惯
  N0["持久状态的所有权"]
  N1["可丢弃数据的可复现输入"]
  N2["质量决定与速度调节分开"]
  N3["做到这三条"]
  N4["再谈 WGSL 与 WebGPU 优化"]
  N0 -->|"写清所有权"| N3
  N1 -->|"带可复现输入"| N3
  N2 -->|"质量与速度分开"| N3
  N3 -->|"再谈优化"| N4
```

不必照搬 29 级八叉树或 2048² 图表；更值得先抄三条习惯：持久状态的所有权写清楚、可丢弃数据带可复现输入、质量决定与速度调节分开。做到这三条，再谈 WGSL 与 WebGPU 优化。

## 参考来源

### 相关高星 GitHub 仓库

- [gpuweb/gpuweb](https://github.com/gpuweb/gpuweb)：WebGPU 与 WGSL 规范的公开工作仓库，可用于核对规范条款、特性与限制。
- [GPUOpen-LibrariesAndSDKs/FidelityFX-SDK](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK)：AMD FidelityFX 的官方 SDK，包含 FSR 2/3 时域上采样的参考实现与文档。
- [graphdeco-inria/hierarchical-3d-gaussians](https://github.com/graphdeco-inria/hierarchical-3d-gaussians)：SIGGRAPH 2024 层次化 3D Gaussians 的官方实现，可对照 mote 的父子 LOD 与平滑过渡思路。
- [pmndrs/upscaler](https://github.com/pmndrs/upscaler)：WebGPU 时域上采样实现，本文用它对照 mote 上采样器的来源与输入契约。

### 相关深度文章与官方资料

- [WebGPU 的新变化（Chrome 157-160）](https://developer.chrome.com/blog/new-in-webgpu-157-160)：说明 `atomic-vec2u-min-max` 的 64 位打包规则与限制，对应本文的最近者写入。
- [MDN WebGPU API](https://developer.mozilla.org/en-US/docs/Web/API/WebGPU_API)：梳理 device、pipeline、command encoder、回读与错误作用域的基础流程。
- [W3C WebGPU 规范](https://www.w3.org/TR/webgpu/)：核对存储缓冲、间接调度、设备限制等规范性语义。
- [W3C WGSL 规范](https://www.w3.org/TR/WGSL/)：理解原子操作的内存序、`atomicCompareExchangeWeak` 与工作组同步规则。
- [AMD FidelityFX Super Resolution 2](https://gpuopen.com/fidelityfx-superresolution-2/)：说明时域上采样需要的颜色、深度、运动矢量等输入，以及质量模式与集成位置。
- [A Hierarchical 3D Gaussian Representation for Real-Time Rendering of Very Large Datasets](https://arxiv.org/abs/2406.12080)：大规模高斯场景的分层 LOD 与平滑过渡来源之一。
- [Nanite Virtualized Geometry](https://dev.epicgames.com/documentation/en-us/unreal-engine/nanite-virtualized-geometry-in-unreal-engine)：虚拟化几何、集群 LOD 与按可见性选择工作的背景资料。
