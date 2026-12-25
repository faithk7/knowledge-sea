---
slug: rallybench-deterministic-simulation
title: RallyBench 源码导读：确定性物理如何支撑回放、联机与榜单校验
summary: 从一次按键到世界榜单，拆解 RallyBench 的浏览器端赛车架构：480 Hz 确定性物理内核、固定步长与 60 Hz 磁带、580 字节状态字追帧的 P2P 联机，以及用输入回放复算成绩的榜单服务。
topics:
- open-source
tags:
- architecture
- typescript
- webgpu
- game-development
- deterministic-simulation
language: zh
status: published
access: free
published_at: 2026-12-25T09:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/matthewthedude/rallybench
  references: []
  generated_at: 2026-12-25T09:06:24.625Z
---

# RallyBench 源码导读：确定性物理如何支撑回放、联机与榜单校验

RallyBench 是浏览器里的拉力赛段：WebGPU 渲染、自研物理、实时合成引擎声、双人联机与可复算榜单。代码约 1.8 万行 TypeScript 与 WGSL，运行时只依赖 `meshoptimizer`。本文沿“一次按键到可验证成绩”读源码，聚焦让回放、联机和榜单共用同一套物理的架构约束。

## 核心结论

- **确定性内核是复用的轴心**：同一份 `Car`/`Driver` 以 480 Hz 固定步进，`src/physics/num.ts` 接管超越函数，==相同初始状态与输入序列必须得到逐位相同的轨迹==。
- **一条输入记录服务四种用途**：本地回放与幽灵车、联机追帧、榜单复算与物理版本隔离；`fingerprint(track)` 把车与赛道的变化映射为 16 位 board 号。
- **联机没有权威服务器**：双方只发 580 字节状态字与输入，`Rival` 用同一物理把对手补算到当前 tick；==旧字只能软推开，不能产生碰撞==。
- **榜单信任建立在可复算上**：`checkRun` 在 Node 或服务端重放输入并由物理给出时间；受 Cloudflare 免费计划 10 ms 限制，`CHECK` 默认关闭，由 `tools/check_runs.mjs` 离线批量补做。

## 背景

```mermaid
flowchart TD
  accTitle: 影片素材如何进入浏览器游戏
  N0["Blender/Cycles 影片"]
  N1["离线脚本"]
  N2["浏览器游戏运行时"]
  N3["public/assets 烘焙素材"]
  N4["浏览器缓存"]
  N0 -->|"由脚本离线处理"| N1
  N1 -->|"烘焙几何光照纹理音频"| N3
  N3 -->|"首次读取约 220 MB"| N2
  N2 -->|"后续命中缓存"| N4
```

RallyBench 不是从零搭建场景的赛车游戏，而是把一部 45 秒的 Blender/Cycles 影片转成可玩的浏览器程序。影片与离线脚本放在独立仓库 [rallybench-film](https://github.com/matthewthedude/rallybench-film)，游戏运行时只读取 `public/assets` 中已经烘焙好的几何、光照、纹理与音频素材，首次加载约 220 MB，之后由浏览器缓存。

```mermaid
flowchart TD
  accTitle: 影片到游戏的离线产物与运行边界
  Film[影片场景与脚本]:::external --> Bake[离线烘焙管线]:::core
  Bake --> Assets[(烘焙资源包)]:::store
  Assets --> Game[浏览器游戏]:::entry
  Game --> Board[榜单函数]:::core
  Game --> Rooms[房间服务]:::async
  Board --> DB[(D1 数据库)]:::store
```

离线管线把 Cycles 的光照、减面后的车与植被、雨滴和音频参数写成静态资源；运行时的浏览器端只保留 TypeScript 与 WGSL，不再需要 Blender 或 Python。这条产物链决定了运行时约束：首屏要能在普通桌面 GPU 上维持约 60 fps，物理与输入必须在没有服务端的条件下独立推进，而榜单与联机是可选的边缘依赖。因此架构的核心问题不是“如何把影片搬进浏览器”，而是“哪些状态必须由确定性物理拥有，哪些能力可以围绕它做只读消费或事后复算”。

```mermaid
classDiagram
  accTitle: 确定性主线与外围如何划界
  class N0["会话与物理"]
  class N1["输入记录与复算"]
  class N2["双人联机"]
  class N3["榜单服务"]
  class N4["渲染雨滴音频界面"]
  class N5["确定性内核"]
  N0 ..> N5 : 属于确定性主线
  N1 ..> N5 : 属于确定性主线
  N2 ..> N5 : 属于确定性主线
  N3 ..> N5 : 属于确定性主线
  N4 ..> N5 : 仅在边界出现
```

本文聚焦这条确定性主线：会话与物理、输入记录与复算、双人联机以及榜单服务；渲染、雨滴、音频与界面只在它们与确定性内核的边界处出现。文中源码均来自仓库当前提交，测试数字来自本机实际运行 `node test/scores.test.ts`、`node test/physics.test.ts` 与 `node test/race.test.ts` 的结果。

## 系统全景

典型用例是计时赛：玩家从起点跑完 1500 米，过线后成绩写入本地并上传世界榜单；联机模式还要让对手车可碰撞。约束是 60 fps 预算、跨浏览器数值一致、弱网可接触与服务端限耗。

```mermaid
flowchart TD
  accTitle: 页面主线程的组件与只读消费边界
  subgraph Browser[浏览器页面]
    App([应用循环]):::entry
    Game[会话与物理]:::core
    Render[渲染与雨滴]:::core
    Audio[音频合成]:::core
    UI[界面与输入]:::core
  end
  Track[(赛道烘焙数据)]:::store
  App --> Game
  App --> Render
  App --> Audio
  App --> UI
  Game --> Track
  Game -.->|状态事件| Render
  Game -.->|状态事件| Audio
  Game -.->|HUD| UI
```

图中 `App` 是唯一把浏览器时钟送进系统的地方，它依次驱动 `Game`、`Scene`、`Sound` 与 `UI`，但只有 `App → Game` 是写路径；`Game --> Track` 只读取赛道数据，`Game -.-> Render/Audio/UI` 是只读的状态、事件与 HUD 消费。`Renderer`、`Rain`、`Synth` 都不反写 `Car` 或 `Game`，因此渲染掉帧、音频线程重启或 DOM 重排不会改变物理结果；这也是 Node 能脱离页面运行 `Game` 与 `checkRun` 的前提。

```mermaid
flowchart TD
  accTitle: 联机与榜单的进程边界
  subgraph Client[浏览器]
    Game[会话内核]
    Race[双人会话]
    Conn[双通道连接]
    Seek[寻找对手]
  end
  subgraph Edge[边缘与房间服务]
    Rooms[房间与匹配]
    Scores[榜单函数]
    DB[(D1 数据库)]
  end
  Peer[对手浏览器]
  Game --> Race
  Race --> Conn
  Conn <-->|直连| Peer
  Conn <-->|房间线| Rooms
  Seek --> Rooms
  Game --> Scores
  Scores --> DB
```

```mermaid
flowchart TD
  accTitle: 断网为何只影响联机与榜单
  N0["自己的车"]
  N1["本机物理"]
  N2["Rival 副本"]
  N3["Link"]
  N4["房间服务"]
  N5["Scores"]
  N6["边缘函数"]
  N7["D1"]
  N1 -->|"推进自己的车"| N0
  N3 -->|"只更新 Rival 副本"| N2
  N3 -->|"直连失败回退房间线"| N4
  N5 -->|"只提交成绩"| N6
  N6 -->|"独占写入 D1"| N7
```

`Race` 与 `Game` 同处浏览器，却把“自己的车”和“对手车”分开：自己的车由本机物理推进，网络只更新 `Rival` 的副本；`Link` 同时接对手浏览器与房间服务，直连失败时退回房间线。`Scores` 只把成绩提交给边缘函数，函数独占 D1 写入；`Seek` 只与房间服务交互。这样划分后，断网只影响联机与榜单，不影响单机；榜单函数不可用也不会拖慢或卡住驾驶。

| 子系统 | 组件与源码位置 | 职责与边界 | 调用方与输入输出 | 状态归属 |
| --- | --- | --- | --- | --- |
| 运行时与表现层 | `Game` `src/game/game.ts` | 会话阶段、计时、规则、磁带、记录 | `App` 调 `update(realDt)`；输出 `car/hud/events` | `Game` 拥有 tick、tape、phase、record |
| 运行时与表现层 | `Renderer`/`Rain`/`GameAudio`/`UI` `src/render` `src/rain` `src/audio` `src/ui` | 只读消费与表现 | 输入 `Moment`、`HudState`、事件；输出画面/声音/DOM | 各自 GPU、音频线程、DOM 状态，不写回物理 |
| 确定性物理与回放 | `Car` `Driver` `Powertrain` `Collider` `src/physics/*` | 480 Hz 刚体、轮胎、动力总成、碰撞 | `Game`/`Rival`/`checkRun` 输入 `Controls`；输出 `CarState` 与事件 | `Car` 及子对象；`Track` 只读 |
| 确定性物理与回放 | `Recorder`/`read`/`checkRun`/`fingerprint` `src/game/record.ts` `check.ts` | 输入编码、解码、复算、版本指纹 | `Game` 写记录；服务端与测试读记录并产出 `RunResult` | 不可变字符串与 16 位指纹缓存 |
| 双人联机 | `Race`/`Rival`/`Clock` `src/game/race.ts` `rival.ts` `clock.ts` | 房间状态、共同起跑、状态字追帧、时延估计 | `App → Race.update`；`Link` 输入消息；输出 `RaceView` 与对手车 | `Race` 拥有 `Rival`、`Clock`、`Past`、`tape` |
| 双人联机 | `meet`/`depth`/`overlap` `src/physics/meet.ts` | 双车多点接触、软推开、视觉分离 | `Race` 注入 `Body`；输出推力、速度变化、触摸事件 | 模块级临时数组；`Past` 保存 512 步历史 |
| 双人联机 | `Link`/`Seek` `src/net/link.ts` `seek.ts` | 房间线、WebRTC 双通道、寻找对手 | `Race`/`App` 输入 `fast`/`sure`；输出连接状态与消息 | 连接、重发窗口；房间座位在服务端内存 |
| 榜单服务 | `scores.ts`/`rules.ts` `functions/api/scores.ts` `src/net/rules.ts` | 校验、存储、限流、可选复算 | 浏览器与工具输入 `Post`；输出 `Board` | D1 表 `runs/records/hist/boards/brake` |

**设计与实践**

- **核心设计与不变量**：`App` 只编排，`Game` 独占权威状态，表现层只读快照；==表现层不能写物理状态==。防住渲染降档、音频重启或 UI 重排改变赛车结果。
- **可迁移实践**：适用于渲染贵于模拟的实时应用。代价是每帧要组织一次只读快照与事件列表；更简单替代是让渲染直接读可变物理对象。最小契约是“无 DOM 的模拟模块 + 只读帧输入包”；边界测试：把渲染循环暂停 1 秒再恢复，预期物理时间、过线成绩与无暂停运行一致。

## 核心组件逐一拆解

### 2.1 运行时与表现层

#### 组件：Game 会话循环

`Game` 把一个会话的全部时间语义收在一个无 DOM 的类里：阶段、倒计时、物理步、成绩、回放磁带和输入记录都由它拥有。它可在浏览器与 Node 中运行，因此 `checkRun` 能直接复用它做服务端复算。

| 入口 | 触发条件 | 输入 | 可观察输出或副作用 |
| --- | --- | --- | --- |
| `start()`/`restart()`/`race()` | 菜单或房间就绪 | 设置对象 | 进入 `countdown`，记录器开始写倒计时步，车置于起点 |
| `demo(s)`/`auto` | 测试、片头、自动演示 | 起点 `s` 或空 | 计算机驾驶 `Ai` 接管，不产生玩家记录 |
| `again(Recorded)` | `checkRun` 或回放校验 | 已解码输入记录 | 以最快速度重放至终点，写 `hud.result` 与磁带 |
| `replay()` | 完赛且磁带至少 30 帧 | 无 | 切到 `replay`，按 `Tape`/`Director` 回放，不改变成绩 |
| `reset()` | 行驶中按 R 或失格 | 无 | 回到上一次出界点前 4 米并罚 5 秒，记录 `back` 标志 |

```mermaid
classDiagram
  accTitle: Game 会话对象的组合关系
  class Game {
    +phase
    +car: CarState
    +tape: Tape
    +update(realDt)
    -simulate(dt)
    -steps(n)
  }
  class Car {
    +step(c: Controls)
    +write(o: CarState)
    +carry(a, o, read)
  }
  class Driver {
    +step(i, m)
  }
  class Recorder {
    +add(n, i, m)
    +text()
  }
  class Tape {
    +add(c)
    +at(t, o)
  }
  class Track
  class CarState
  Game *-- Car
  Game *-- Driver
  Game *-- Recorder
  Game *-- Tape
  Game ..> Track
  Car ..> CarState
```

`Game` 通过组合拥有 `Car`、`Driver`、`Recorder` 与 `Tape`：`Car` 只在 `Game.steps()` 中被推进，`Driver` 把量化后的输入转成 `Controls`，`Recorder` 只写不可变记录，`Tape` 按 60 Hz 存快照。`Track` 是唯一被多个组件共享的只读依赖，`CarState` 是物理到表现层的唯一显示契约；`Game` 不引用 DOM 或 WebGPU，因此这些组合关系在 Node 中同样成立。

```ts
// src/game/game.ts，字段与构造函数节选（注释为讲解补充）
readonly car: CarState = newCarState();       // 给渲染层的显示状态
readonly body: Car; readonly driver: Driver;  // 物理本体与输入转换
readonly tape = new Tape();                   // 60 Hz 回放快照
private record = new Recorder();              // 输入记录器
private tick = 0; private left = 0;           // 物理步计数与帧余量

constructor(track: Track, run: unknown = null, settings: Settings = DEFAULT_SETTINGS) {
  void run; this.track = track; this.settings = { ...settings };
  this.body = new Car(track); this.body.events = this.events;
  const hurt = this.hurt = new Damage(track);
  hurt.onEvent = e => { this.events.push(e); };
  this.driver = new Driver(this.body);
  ...
}
```

```mermaid
flowchart TD
  accTitle: 一帧内物理步数如何取整
  A([update 帧时长]):::entry --> B[限制在零点一秒内]:::core
  B --> C[累加到余量 left]:::core
  C --> D[取整得到步数 n]:::core
  D --> E[循环 n 次物理步]:::core
  E --> F[余量转为插值系数 k]:::core
  F --> G[lerpCar 输出显示状态]:::ok
```

`update(realDt)` 先把真实帧时长夹到 0–0.1 秒，再由 `simulate(dt)` 把时间累加到 `left`，取整出 n 个 1/480 秒物理步，余量留在 `left` 里变成插值系数 k。物理状态只有在 `steps(n)` 内推进；`lerpCar` 只写显示用 `this.car`，不反写 `this.body`。因此渲染 30 fps 还是 144 fps 只改变每帧步数与插值位置，不改变每步的输入序列与物理结果。

```ts
// src/game/game.ts · Game.simulate（节选，注释为讲解补充）
private simulate(dt: number) {
  const computer = this.phase === 'menu' || this.phase === 'finish' || this.auto;
  this.listen();                               // 量化输入，与记录器共用同一套刻度
  this.left += dt;
  const n = Math.floor(this.left / DT + 1e-6); // 只跑整数个固定步
  this.left = Math.max(0, this.left - n * DT);
  if (!computer) this.record.add(n, this.inp, this.mode);
  const rec = this.steps(n, computer);
  if (n > 0) this.save(this.b);
  const k = clamp(this.left / DT, 0, 1);
  lerpCar(this.a, this.b, k, this.car);        // 只插值显示状态
  this.lean(this.tick / 480);
  this.mate?.show(k, dt);
  if (!rec) return;
  ...
}
```

**设计与实践**

- **核心设计与不变量**：只有 `steps()` 推进权威物理状态，显示状态由插值产生，==输入量化必须先于记录与物理==。防住帧率相关手感与不可复算的成绩。
- **可迁移实践**：适用于需要回放或校验的模拟器。代价是每步维护快照与输入刻度；更简单替代是可变步长加服务端快照。最小契约是固定步长、量化输入、单一更新入口。
- **边界测试**：以 30、60、144 fps 及抖动帧喂同一脚本，预期过线时间与分段一致；两帧间暂停 1 秒，预期成绩不变。

#### 组件：表现层只读边界

渲染、雨滴、音频与界面不参与物理决策；它们从 `Game` 读取 `CarState`、`Weather`、事件与 `HudState`，再各自维护 GPU、音频线程和 DOM 状态。

| 组件 | 入口 | 读取 | 输出与副作用 |
| --- | --- | --- | --- |
| `Renderer`/`Rain` | `Scene.draw(moment, ...)` | `Moment.car`、`view`、`weather`、`tape`、`rival`、`damage` | 渲染帧、雨滴与玻璃水体纹理（GPU 状态） |
| `GameAudio` | `sound.update(G, h, dt, ...)` | 车状态、事件、天气、视角 | 音频线程合成与录音素材播放 |
| `UI` | `ui.update(h, rate)` | `HudState` | DOM 菜单、仪表与时间卡 |

```mermaid
classDiagram
  accTitle: 表现层只读消费的数据边界
  class App
  class Scene
  class Renderer
  class Rain
  class GameAudio
  class UI
  class Moment
  class Game
  App --> Game
  App --> Scene
  App --> GameAudio
  App --> UI
  Scene --> Renderer
  Scene --> Rain
  Renderer ..> Moment
  Rain ..> Moment
  GameAudio ..> Moment
```

`Moment` 是 `app/frame.ts` 定义的帧输入包，`Scene` 在其上组合 `Renderer` 与 `Rain`，`App` 再把同一个 `Game` 状态交给 `GameAudio` 与 `UI`。依赖箭头从消费者指向数据源：`Renderer`、`Rain`、`GameAudio` 都只依赖 `Moment`，没有从表现层回到 `Game` 的边；`UI` 也不直接调用物理，操作通过 `Input` 动作队列进入 `Game.commands()`。这一边界让渲染管线可以替换、降档或在没有 GPU 的环境里跳过，而不影响计时。

```ts
// src/app/app.ts · App.drawGame（节选，注释为讲解补充）
G.input.enabled = !this.ui?.modal;
const hudKey = G.input.actions;
if (this.race) { this.race.update(dt); this.attend(dt); } else G.update(dt);
if (hudKey.has('hud')) this.toggleHud();
const h: HudState = G.hud;
if (h.phase !== this.phase) this.enter(h.phase);
this.ui?.update(h, G.playRate);
if (p.audio) this.sound.update(G, h, dt, G.flow === 0, S.wiperPhase, WIDE ? this.opponent() : null);
const sized = S.fit(this.settings.maxPixels, this.pace.size, this.pace.scale, now);
...
G.open = S.draw(this.moment(G), h, this.settings, this.time, step).tanY;
```

**设计与实践**

- **核心设计与不变量**：表现层只读 `Moment`/`HudState`，`dt` 只影响相机、雨滴与音频，==物理时间由 `Game` 的固定步决定而非渲染时钟==。防住降档、掉帧或切后台改变成绩。
- **可迁移实践**：适用于渲染与模拟解耦的实时应用。代价是每帧组织状态快照与事件拷贝；更简单替代是共享可变对象。最小契约是只读帧输入包与单向调用；边界测试：关闭渲染或音频跑完整圈，预期 `hud.result.time` 与全功能一致。
- **边界测试**：用 `?ui=0&audio=0` 与默认页面跑同一脚本，预期过线时间、分段和罚时一致；再在加载完成后隐藏标签页 2 秒，预期恢复后物理时间按规则补齐而非跳变。

#### 子系统小结：运行时与表现层

**设计与实践**

- **分工与保证**：`App` 负责浏览器适配与带宽控制，`Game` 独占时间、阶段与权威状态，表现层消费只读快照；共同保证“物理结果不依赖渲染路径”。取舍是接受一帧插值延迟与只读拷贝成本，换取跨设备一致的成绩。
- **可迁移实践**：把模拟核心做成无 DOM 的纯模块，用帧输入包连接前端与音频。适用条件是模拟需要被测试、回放或服务端复用；代价是边界对象与生命周期管理；更简单替代是单线程共享对象；最小契约是单向依赖与固定步时间；测试：在 Node 中无浏览器运行 100 帧，预期无 DOM 依赖错误且状态一致。

### 2.2 确定性物理与回放

#### 组件：Car 物理内核

`Car` 是唯一的车辆运动学实现：一个六自由度刚体、四个带弹簧和独立转速的车轮，加上发动机与变速箱、轮胎滑移和场景碰撞。

| 用法 | 入口 | 输入 | 输出与失败边界 |
| --- | --- | --- | --- |
| 放置与初始化 | `Car.place(s, d, headOff, v)` | 赛道坐标与初速 | 四轮落地姿态、`CarState` 初值 |
| 固定步推进 | `Car.step(c)` | `Controls`（转角、油门、刹车、离合） | 更新 `pos/vel/rot/wheels`，向 `events` 追加事件 |
| 状态搬迁 | `Car.carry(a, o, read)` | `Float32Array` 缓冲区 | 读写 `KEPT`、`Rim`、`Powertrain`，供联机与快照 |
| 显示同步 | `Car.write(o)` | 无 | 填 `CarState`，含车轮接触、滑移与水温泥量 |

```mermaid
classDiagram
  accTitle: 车辆物理内核的类型与所有权
  class Car {
    +step(c: Controls)
    +carry(a, o, read)
    +write(o: CarState)
  }
  class Powertrain
  class Collider
  class Grip
  class Driver
  class Track
  class Controls
  class CarState
  Car *-- Powertrain
  Car *-- Collider
  Car *-- Grip
  Car ..> Track
  Driver ..> Car
  Driver ..> Controls
  Car ..> CarState
```

`Car` 组合 `Powertrain`、`Collider` 与可复用的 `Grip` 工作对象；`Track` 只被读取以查询路面高度、附着与赛道坐标 `(s, d)`，`Driver` 位于物理之外，把键盘或手柄输入转成 `Controls`。`Car.carry()` 是允许跨进程复制内部状态的入口：它按 `KEPT` 列表写出位置、速度、四元数、悬架行程、轮胎松弛与事件计时，读入时重新归一化四元数并重建旋转矩阵，保证对手车与本机车从同一数值状态继续。

```ts
// src/physics/car.ts · KEPT 与 Car.carry（节选，注释为讲解补充）
const KEPT = ['pos', 'vel', 'rot', 'q', 'acc', 'heave', 'heaveV', 'spin', 'spinV',
  'bendX', 'bendY', 'load', 'useX', 'useY', 'soft', 'dirt', 'wet', 'bang',
  's', 'd', 't', 'air', 'sinceHit', 'scrapeT', 'lifted', 'fall'];

carry(a: Float32Array, o: number, read: boolean): number {
  o = this.drive.carry(a, carry(this.rim, WHEEL, a, carry(this, KEPT, a, o, read), read), read);
  if (!read) return o;
  // 读入后重建派生量，不直接信任传输来的矩阵
  const q = this.q, n = 1 / Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  for (let k = 0; k < 4; k++) q[k] *= n;
  this.matrix(); this.ws.fill(this.s); this.wd.fill(this.d); this.body.taken();
  return o;
}
```

```mermaid
flowchart TD
  accTitle: 一个物理步内的计算顺序
  A([Controls 输入]):::entry --> B[转向与四轮采样]:::core
  B --> C[悬架与轮胎力]:::core
  C --> D[动力总成与制动]:::core
  D --> E[积分速度与转动]:::core
  E --> F[碰撞与姿态投影]:::core
  F --> G[(CarState 与事件)]:::store
```

`Car.step()` 的顺序是固定的：先由 `Controls` 计算阿克曼转向，再逐轮把接触点投影到 `(s, d)` 并用四点点采样求局部地面法线；随后计算悬架力、轮胎联合滑移力、滚动阻力与制动，再叠加空气阻力，最后调用 `Powertrain.step()` 求各轮转速并积分车身六自由度。碰撞 `Collider.step()` 在位置积分前修正速度与位置，再把车身投影回赛道坐标。固定的运算顺序加上 `num.ts` 的确定性超越函数，使同样的 `Controls` 序列在每个 JS 引擎中得到同样的浮点结果。

```ts
// src/physics/car.ts · Car.step（节选，注释为讲解补充）
step(c: Controls) {
  const p = this.p, g = this.track, R = this.R, pos = this.pos, vel = this.vel, rot = this.rot;
  this.inp = c; this.t += DT; // DT 固定为 1/480 s
  // 四轮循环：地面投影、悬架、轮胎力、附着与行驶阻力
  for (let i = 0; i < 4; i++) {
    ...
    const h1 = g.height(s + FOOT_S, d + FOOT_D); // 四点点采样求局部平面
    ...
    tyreForce(p, this.grip, sx, sy, N, this.f2);
    ...
  }
  // 积分速度与转动后，再做碰撞与位置更新
  vel[0] += (rx0 * aX + fx0 * aY + ux * aZ) * DT; // 半隐式欧拉
  ...
  this.body.step();
  pos[0] += vel[0] * DT; pos[1] += vel[1] * DT; pos[2] += vel[2] * DT;
  ...
}
```

**设计与实践**

- **核心设计与不变量**：`Car.step` 固定步长、固定运算顺序、行驶中不分配堆内存；==任何依赖帧率或浏览器 `Math.sin` 的计算都不能进入物理循环==。防住同记录在不同机器上复算分叉。
- **可迁移实践**：适用于需要回放的刚体或载具模拟。代价是自维护数学库与状态序列化；更简单替代是数值表或服务端统一模拟。最小契约是固定步长、确定性数学、版本指纹与完整状态搬迁入口。
- **边界测试**：把 `Controls` 的一个量化单位扰动输入两次运行，预期过线时间改变；同一记录不扰动运行两次，预期状态逐字节相同、`fingerprint` 一致。

#### 组件：Recorder、read 与 checkRun

输入记录器把一次驾驶压缩为“输入变化表”，而不是保存车辆状态；复算器只需同一份物理、同一份赛道与这条记录，就能从起点重新得到时间、分段与罚时。

| 用法 | 入口 | 输入 | 输出与失败 |
| --- | --- | --- | --- |
| 采集 | `Recorder.start/add/text` | 量化输入、模式、物理指纹 | base64url 字符串；超过 15 分钟停止 |
| 解码 | `read(text)` | 字符串 | `Recorded` 或 `null`（格式、越界、截断） |
| 复算 | `checkRun(track, text)` | `Track`、记录 | `{ok: true, result, game}` 或 `why: unreadable/other physics/countdown/no finish` |
| 版本隔离 | `fingerprint(track)` | `Track` | 0–65535；当前单人赛道在本机测试中为 `28227` |

```mermaid
classDiagram
  accTitle: 输入记录与复算的类型关系
  class Recorder {
    +start(countdown, m, physics)
    +add(n, i, m)
    +text()
  }
  class Recorded {
    +physics: number
    +countdown: number
    +mode: DriverMode
    +changes: Change[]
    +steps: number
  }
  class Change {
    +after: number
    +steer: number
    +gas: number
    +brake: number
    +hand: number
    +back: boolean
    +help: number
    +flags: number
  }
  class checkRun {
    <<function>>
    +checkRun(track, text)
  }
  class Game
  class Track
  class RunResult
  Recorder ..> Change
  Recorded *-- Change
  checkRun ..> Recorded
  checkRun ..> Game
  checkRun ..> Track
  Game ..> RunResult
```

`Recorder` 只负责把每次输入变化按物理步编号写出；`read()` 把它解成 `Recorded`，其中 `changes` 以 `after` 表示“距上次变化多少步”；`checkRun()` 先核对 `physics` 指纹与两个合法倒计时，再用 `Game.again()` 复用同一个 `Game`/`Car`/`Driver` 路径重放。关键边界是 `Game.again()` 以每批最多 8 步推进并在到达 `finish` 后停止，因此记录长度不必等于最终成绩；`RunResult.record` 原样保留发送者文本，而时间、分段与罚时由本机物理重新给出。

```ts
// src/game/record.ts · Recorder.start 与 read（节选，注释为讲解补充）
start(countdown: number, m: DriverMode, physics: number) {
  this.n = this.gap = this.steps = 0;
  this.help = Math.round(m.help * 100); this.flags = flagsOf(m);
  this.byte(FORMAT); this.byte(physics); this.byte(physics >> 8); // 版本与物理指纹
  this.count(countdown); this.byte(this.help); this.byte(this.flags);
}
export function read(text: unknown): Recorded | null {
  if (typeof text !== 'string' || text.length < 8 || text.length > LONGEST) return null;
  // 逐字节解码；长度越界、非法掩码或提前截断都返回 null
  ...
}
```

```mermaid
flowchart TD
  accTitle: 输入记录从采集到复算的编码路径
  A([每步输入]):::entry --> B[量化到整数刻度]:::core
  B --> C{相对上次有变化}:::core
  C -->|否| D[累加间隔步数]:::warn
  C -->|是| E[写掩码与变长步数]:::core
  D --> F[拼成base64url文本]:::core
  E --> F
  F --> G[[checkRun 从零复算]]:::async
```

编码器先把输入量化到与物理完全相同的整数刻度：`steer` 用 127、油门/刹车/手刹用 255、`help` 用 100；因此手柄的浮点模拟量在进入物理前就已经固定。随后每遇到变化就写 `gap`（自上次变化以来的步数）、掩码和新值，`gap` 用 7 位一组的小端变长整数；结束时补 `gap` 与掩码 0。键盘一次全程通常 0.6–3 kB、手柄约 13 kB，远小于保存 60 Hz 车辆快照的开销。

```ts
// src/game/record.ts · round 与 Recorder.add（节选，注释为讲解补充）
export function round(i: DriveInput, m: DriverMode) {
  i.steer = Math.round(i.steer * 127) / 127;     // 游戏与记录共用同一量化
  i.throttle = Math.round(i.throttle * 255) / 255;
  i.brake = Math.round(i.brake * 255) / 255;
  i.handbrake = Math.round(i.handbrake * 255) / 255;
  m.help = Math.round(m.help * 100) / 100;
}
add(n: number, i: DriveInput, m: DriverMode) {
  if (!this.open || n < 1) return;
  const s = Math.round(i.steer * 127), g = Math.round(i.throttle * 255);
  // 其余字段同理；掩码只标记发生变化的分量
  const mask = (s !== this.steer ? STEER : 0) | (g !== this.gas ? GAS : 0) | ...;
  if (mask) {
    this.count(this.gap); this.byte(mask);       // 只在变化时写
    if (mask & STEER) this.byte(this.steer = s); // 写后值，解码端据此重建
    ...
    this.gap = 0; this.left = false;
  }
  this.gap += n; this.steps += n;
}
```

**设计与实践**

- **核心设计与不变量**：记录只保存输入变化与物理指纹，==同一条记录只能对应一个物理版本==，否则旧成绩不可比较。防住伪造时间与跨版本混榜。
- **可迁移实践**：适用于可重放模拟的审计与回放。代价是复算 CPU 与确定性维护；更简单替代是保存终态快照。最小契约是量化刻度、步编号、指纹、拒绝非法长度；边界测试：把记录中部删 12 个字符，预期解码失败或被复算拒绝。
- **边界测试**：对同一记录改一个输入字节，预期复算时间改变；在同一 `Track` 上两次 `checkRun`，预期时间与分段逐位相同；改车辆参数生成新 `Track`，旧记录预期返回 `other physics`。

#### 子系统小结：确定性物理与回放

**设计与实践**

- **分工与保证**：`Car` 提供固定步长的纯数值推进，`Game` 负责累加、插值与规则，`Recorder/checkRun` 负责不可变输入与复算；共同保证 ==成绩可由输入重新生产==。取舍是牺牲可变步长的简单性，换取跨帧率一致与跨端可验证性。
- **可迁移实践**：任何需要“回放证明”的系统都可复用输入磁带、版本指纹与同一模拟入口。适用条件是有明确物理步与可序列化输入；代价是确定性维护与复算 CPU；更简单替代是信任客户端快照；最小契约是固定步长与量化；测试：伪造时间提交，预期被复算覆盖或拒绝。

### 2.3 双人联机

#### 组件：Race、Rival 与 Clock

联机模式没有服务器裁判：每个浏览器只决定自己的车，对手车是本机用同一物理推进的副本，网络送来的只是“某个 tick 的完整内部状态与输入”。

| 用法 | 入口 | 输入 | 输出与副作用 |
| --- | --- | --- | --- |
| 共同起跑 | `Race.ready/go/begins` | 双方就绪、RTT | 房主设定 `t0`，双方 `state` 进入 `go/race` |
| 状态字接收 | `Rival.hear/begin` | 对手字（tick、输入、Car/Driver 内态） | 缓存在 `words`，按 tick 追帧至本机 tick |
| 每步跟随 | `Rival.follow(tick, own, last)` | 本机 `Body`（可碰撞时） | 推进对手物理，产出对手 `CarState/events` |
| 时延测量 | `Clock.ask/hear` | 带序号时间戳 | 更新 `rtt`/`slow`/`offset`，影响发字频率与接触开关 |

```mermaid
classDiagram
  accTitle: 双人会话与追帧对象的组合关系
  class Race {
    +state
    +view
    +clock: Clock
    +rival: Rival
    +update(dt)
    +heard(m)
    +told(o)
    +begin(tick)
  }
  class Rival {
    +car: CarState
    +events
    +hear(m)
    +begin(tick, past, world)
    +follow(tick, own, last)
    +show(k, dt)
  }
  class Clock {
    +rtt
    +slow
    +offset
    +ask(now)
    +hear(m, now)
  }
  class Past {
    +put(tick, b)
    +get(tick)
  }
  class Line {
    <<interface>>
    +fast(m)
    +sure(o)
    +direct
  }
  class Game
  class Car
  class Driver
  Race *-- Rival
  Race *-- Clock
  Race *-- Past
  Race ..> Line
  Race ..> Game
  Rival *-- Car
  Rival *-- Driver
```

`Race` 组合 `Rival`、`Clock` 与 `Past`，并通过 `Line` 接口把传输层隔离在外；`Rival` 又组合自己的 `Car` 与 `Driver`。`Game.word()` 每次把 `H` 头、`Car.carry()` 与 `Driver.carry()` 写进同一个 `Float32Array`；本机测试测得 145 个数字、580 字节。`Race.heard()` 只接受长度、类型、有限值与范围都合法的 `sound(m)` 状态字，并丢弃未来超过 480 步的消息；`Rival.hear()` 再丢弃不比缓存更新的旧字，防止外部数值直接污染本机物理。

```ts
// src/game/race.ts · Race.go 与 Race.begins（节选，注释为讲解补充）
private go() {
  const v = this.view;
  if (this.side || !this.line || !v.me || !v.ready || v.other) return;
  if (this.clock.rtt === Infinity || !this.known) return; // 先测到 RTT 与接触判定
  const t0 = this.now() + LEAD + this.clock.rtt;         // 双方共用的起跑时刻
  const touch = this.coming;
  this.line.sure({ k: 'go', n: this.n + 1, t0, touch });
  this.begins(this.n + 1, t0, touch);
}
private begins(n: number, t0: number, touch: boolean) {
  this.n = n; this.t0 = t0; this.contact = touch;
  this.state = 'go'; // 接触承诺在此锁定，直到终点
  ...
}
```

**设计与实践**

- **核心设计与不变量**：`Race` 以本机 tick 为时间轴，`Rival` 从旧 tick 重放到当前 tick；==自己的车永不被网络回滚==。防住服务器权威延迟与客户端互相覆盖。
- **可迁移实践**：适用于低人数对称对局。代价是必须保持完全确定性并发送完整内态；更简单替代是快照插值加服务器权威。最小契约是确定性物理、带 tick 的状态字、输入随字发送；边界测试：在 50 ms 抖动与 1% 丢包下跑完整圈，预期 99% 画面误差低于 12 cm、终点差距与真实时间差一致。
- **边界测试**：在 250 ms 中继链路下跑完整圈，本机 `node test/race.test.ts drive` 实测 99% 位置误差低于 0.31 m、最坏 0.52 m；双方终点差距与真实时间差在 0.01 s 内。

#### 组件：meet 与 Past

`meet.ts` 负责两辆车的二维接触：每辆车是带圆角的矩形，两个矩形最多产生 12 个接触点，所有点的法向与摩擦冲量一起求解，再由 `Race` 把“迟到的字”标记为软化。

| 用法 | 入口 | 触发条件 | 输出与副作用 |
| --- | --- | --- | --- |
| 正常碰撞 | `meet(c, o)`，`o.gentle` 为假 | 两车接触且都武装 | 修改自身与对手速度/角速度，写 `hit/scrape` 事件与损伤 |
| 软推开 | `meet(c, o)`，`o.gentle` 为真 | 迟到字把对手放进本车、字超过 0.4 秒 | 不产生冲量、不写损伤，按 2 m/s 移出、9 m/s² 消相对速度 |
| 几何查询 | `depth`/`overlap` | 每步武装检查 | 重叠深度，决定 `soft` 与渲染 `apart` |
| 历史本体 | `Past.put/get(tick)` | 双方可碰撞的步 | 保存本机最近 512 步 `pos/vel/rot/R`，供对手追帧时碰撞 |

```mermaid
classDiagram
  accTitle: 接触判定与历史本体的依赖
  class Race
  class Past {
    -a: Float64Array
    -at: Int32Array
    +put(tick, b)
    +get(tick)
  }
  class Body {
    <<interface>>
    +pos
    +vel
    +rot
    +R
    +gentle
  }
  class Car
  class meet {
    <<function>>
    +meet(c, o)
  }
  class clear {
    <<function>>
    +clear(a, b, rest, some, out)
  }
  class depth {
    <<function>>
    +depth(a, b)
  }
  Race *-- Past
  Race ..> meet
  Race ..> depth
  Race ..> clear
  Past ..> Body
  Car ..|> Body
  meet ..> Body
```

`Race` 在每批物理步开始前调用 `Rival.begin(tick, past, world)`，把 `Past` 中本机最近 1.07 秒的本体交给对手补算；对手在旧 tick 上遇到的“本机”是当时的本机位置，而不是现在的位置。`Body` 是结构类型接口，`Car` 的 `pos/vel/rot/R` 天然满足；`meet()` 读取该接口并只修改当前车，`clear()` 则只给渲染层把视觉重叠推到 5 cm 以内，不参与物理。

```ts
// src/physics/meet.ts · meet 的软推开分支（节选，注释为讲解补充）
if (o.gentle) {
  // 软化模式不产生法向冲量，只衰减已有相对速度
  const x = v[0] - c.vel[0], y = v[1] - c.vel[1];
  const k = Math.min(1, SOFT.slow * DT / Math.max(hypot(x, y), 1e-9));
  c.vel[0] += x * k; c.vel[1] += y * k;
  for (let i = 0; i < 3; i++) c.rot[i] += (w[i] - c.rot[i]) * k;
}
...
// 分离：每步最多移出 SOFT.out * DT，不制造能量
const m = Math.min(deep * HIT.out, o.gentle ? SOFT.out * DT : HIT.most) / 2 / l;
pos[0] += ox * m; pos[1] += oy * m;
```

```mermaid
stateDiagram-v2
  accTitle: 双车接触门控状态
  [*] --> 未武装
  未武装 --> 武装: 满足接触条件
  武装 --> 软化: 重叠突增
  武装 --> 软化: 状态字过旧
  软化 --> 武装: 分离出界
  武装 --> 未武装: 静音超时
  软化 --> 未武装: 静音超时
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 未武装 | 接触被关闭、复位保护期、对手未听到或静音超过 0.8 秒 | 不注入对手刚体，`before` 传 `null` | 等下一状态字或新一局 |
| 武装 | 条件恢复且首次重叠检查通过 | 每步注入对手 `Body`，碰撞产生冲量 | 软化触发后停止冲量 |
| 软化 | 重叠突增、状态字超过 `STALE` 或深度跳变 | `gentle=true`，只软推开，不产生 `hit/scrape` 与损伤 | 分离到 `OUT` 以下后重新武装 |

这张状态图对应 `Race.begin()` 与 `before()` 的门控：==接触资格在起跑时锁定，但每个物理步是否允许产生冲量由武装与软化状态动态决定==。`deep > was + 0.06` 或 `deep > this.deep + 0.2` 时，新字把对手瞬移进本车，直接进入软化；`tick - R.heard > 0.4` 秒的旧字同样软化。`meet()` 在 `gentle` 分支里只把相对速度按 `SOFT.slow` 衰减并把重叠按 `SOFT.out` 推出，且完全跳过法向、摩擦冲量与触摸事件；因此网络迟到不会造成“幽灵撞击”。

```ts
// src/game/race.ts · Race.begin 的武装与软化判定（节选，注释为讲解补充）
begin(tick: number) {
  if (!this.on) return;
  const R = this.rival, own = this.game.body, was = this.armed ? depth(own, R.body) : 0;
  this.past.gentle = this.soft;
  R.begin(tick, this.past, own.body); // 先追帧，再决定本步能否碰
  this.loose = tick < this.looseTo || (this.loose && overlap(own, R.body));
  if (!this.contact || this.loose || R.heard < 0 || R.flags & FLAG.loose
      || this.last - this.heardAt > QUIET) { this.armed = this.soft = false; return; }
  if (!this.armed) { this.armed = true; this.soft = overlap(own, R.body); this.deep = 0; return; }
  const deep = depth(own, R.body);
  if (tick - R.heard > STALE || deep > was + SPRUNG || deep > this.deep + LEAP) this.soft = true;
  else if (deep < OUT) this.soft = false;
  this.deep = deep;
}
```

**设计与实践**

- **核心设计与不变量**：接触只在武装状态产生冲量，软化只消相对速度与重叠，==迟到的状态字不得制造能量或损伤==。防住幽灵撞击与两车互穿。
- **可迁移实践**：适用于延迟对等同步的物理碰撞。代价是每步保存历史本体与双份计算；更简单替代是关闭碰撞或服务器裁判。最小契约是历史 tick 查询、软硬两态、事件只在硬接触发；边界测试：以 0.6 秒间隔反复断流再恢复，预期最大顶开速度低于 1 m/s 且无单边撞击。
- **边界测试**：在 0.6 秒断流后恢复，核对 `meet` 的 `gentle` 路径：预期不产生 `hit` 事件、不写入损伤；把新状态字中的对手位置直接放进本车，预期按 `SOFT.out` 与 `SOFT.slow` 推出而非瞬移。

#### 组件：Link 与 Seek

`Link` 把“会丢的状态字”和“必须到达的控制消息”分成两条通道，并在 WebRTC 直连、WebSocket 房间线与同浏览器 `BroadcastChannel` 之间选择路径；`Seek` 只负责在房间服务上匹配陌生人。

| 用法 | 入口 | 输入 | 输出与失败 |
| --- | --- | --- | --- |
| 连接房间 | `new Link(code)`、`listen` | 房间码、座位偏好 | `linked` 时注入 `Line`；`full` 时排队；断线重连 |
| 发状态字 | `fast(Float32Array)` | 580 字节状态字 | 走 `quick` 不可靠通道或 WebSocket；缓冲超限则丢弃 |
| 发必达消息 | `sure(object)` | 控制对象 | 编号后存 `kept`，收到确认才删除 |
| 寻找对手 | `Seek.start/yes/stop` | 名字、接触选择 | 匹配后返回房间码与座位；超时或拒绝回 `lost` |

```mermaid
flowchart TD
  accTitle: 双通道如何分流状态字与必达消息
  A([Race 状态字]):::entry --> B{直连可用}:::core
  B -->|是| C[quick 不可靠通道]:::async
  B -->|否| D[WebSocket 中继]:::async
  E([必达消息]):::entry --> F[firm 编号确认重发]:::core
  F --> C
  F --> D
  C --> G[对端 Link]:::ok
  D --> G
```

`Race.say()` 通过 `Link.fast()` 发送状态字，`Link` 在直连时把它交给 `quick` 数据通道（`ordered: false, maxRetransmits: 0`），否则走 WebSocket；两条路径都不等待确认，旧字可丢、可乱序，由 `Rival.hear()` 按 tick 只保留较新者。`Race.news()`、`go`、`done`、`hi` 等控制消息走 `sure()`：每条 JSON 带递增编号，发送端保留直到对方确认累计编号，因此路径从直连切到服务器时不会丢失或重复。`firm` 通道是默认可靠有序的，`sure` 在其上仍保留重发窗口，以覆盖切路与重连。

```ts
// src/net/link.ts · Link.way 与 Link.sure（节选，注释为讲解补充）
const pc = new RTCPeerConnection({ iceServers: this.servers, bundlePolicy: 'max-bundle' });
const q = pc.createDataChannel('quick', { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
const f = pc.createDataChannel('firm', { negotiated: true, id: 1 }); // 可靠有序
...
sure(m: object) {
  if (!this.peer) return;
  const n = this.out++, text = JSON.stringify({ m: [n, m] });
  this.kept.push({ n, text });        // 对方确认前保留，切路后可重发
  if (this.kept.length > 2000) this.kept.shift();
  this.post(text);
}
private took(way: 0 | 1, t: number) { // 只有优势明显才切换路径
  ...
  const gain = here - there;
  const over = this.around ? gain > Math.max(8, .08 * here) : gain > Math.max(20, .2 * here);
}
```

**设计与实践**

- **核心设计与不变量**：`fast` 只保留最新，`sure` 保证恰好一次且有序，==路径切换不能改变消息语义==。防住重复 `go`、丢失 `done` 与直连抖动导致的卡顿。
- **可迁移实践**：适用于浏览器 P2P 控制面与实时状态面混合。代价是两套通道与确认逻辑；更简单替代是全部走服务器可靠通道。最小契约是单调编号、累计确认、快速通道可丢；边界测试：强制从直连切到服务器，预期必达消息无丢失无重复。
- **边界测试**：同一浏览器打开同一房间的两个页面，预期走 `BroadcastChannel` 而不发 STUN 请求；配置 TURN 后让两名陌生人连接，预期双方不暴露地址而消息仍到达。

#### 子系统小结：双人联机

**设计与实践**

- **分工与保证**：`Race` 管时间与规则，`Rival` 用同一物理补算，`meet` 在延迟下只软推不给冲量，`Link` 分流可靠与不可靠消息；共同保证两车既实时可见又不会因网络迟到互相撞飞。取舍是放弃服务器权威，换取零服务器模拟成本与约 580 字节每字的状态带宽。
- **可迁移实践**：把“自有实体的权威 + 迟来数据的软化门控 + 路径切换的双通道”作为弱网对抗同步的最小组合。适用条件是人数少且物理确定；代价是确定性与安全边界；更简单替代是服务器权威模拟；最小契约是 tick、历史本体与迟滞阈值；测试：注入 0.4–0.6 秒断流，预期无幽灵冲量且恢复后位置收敛。

### 2.4 榜单服务

#### 组件：scores.ts、rules.ts 与 schema.sql

榜单是可选的边缘函数：一个 `GET/POST/DELETE` 入口，后端是 Cloudflare D1 或任意 SQLite；没有它游戏仍可本地保存最佳成绩。

| 接口 | 入口 | 输入 | 输出与失败 |
| --- | --- | --- | --- |
| 读榜 | `GET /api/scores?board=N` | board 号 | `Board{top,hist,n}`；函数缓存并刷新 `boards` 行 |
| 读记录 | `GET ?board=N&record=tag` | 公共 tag | `{record}` 或 404；仅前百保留记录 |
| 提交 | `POST /api/scores` | `Post` 成绩与记录 | 200 返回新 `Board`；400 具体拒绝原因；429 限流 |
| 删除 | `DELETE /api/scores` | `{id}` 32 位十六进制 | `{removed:n}`，删 `runs`/`records` 并更新 `hist` |

```mermaid
erDiagram
  accTitle: 榜单数据库核心表关系
  runs ||--o| records : 前百保存记录
  hist }o--|| runs : 同board计数
  boards ||--|| hist : 汇总缓存
  brake }o--o{ runs : 每小时限流
  runs {
    int board PK
    string id PK
    string name PK
    string tag
    int time
    int pen
    int ok
  }
  records {
    int board PK
    string tag PK
    string record
  }
  hist {
    int board PK
    int bin PK
    int n
  }
  boards {
    int board PK
    string top
    string hist
    int at
  }
  brake {
    string who PK
    int n
    int hour
  }
```

图中连线是逻辑关系而非物理外键；数据库把“完整行”和“读优化缓存”分开：`runs` 以 `(board, id, name)` 为主键保存每位司机最佳成绩，`records` 只保存前 100 名的输入记录，`hist` 按 100 ms 分桶累计人数，`boards` 直接缓存前端要的 `top/hist` JSON，`brake` 用 `HMAC(address + hour, SALT)` 的不可逆标识做每小时 120 次改进限额。`runs` 的主键保证同一浏览器同一昵称只保留更快的一条；`records` 用 `(board, tag)` 保存可公开查询的记录，而随机 `id` 从不出现在响应里。`hist` 的计数之和是 `n`，前 100 名之外的位置由 `placeOf()` 从分桶估算，因此读榜是一次单行读取而不是全表计数。

```sql
-- schema.sql（节选，注释已翻译）
CREATE TABLE runs (
  board INTEGER NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL,
  tag TEXT NOT NULL, time INTEGER NOT NULL, pen INTEGER NOT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (board, id, name)
) WITHOUT ROWID;
CREATE TABLE records (board INTEGER NOT NULL, tag TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (board, tag)) WITHOUT ROWID;
CREATE TABLE hist (board INTEGER NOT NULL, bin INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (board, bin)) WITHOUT ROWID;
CREATE TABLE boards (board INTEGER PRIMARY KEY, top TEXT NOT NULL, hist TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE brake (who TEXT PRIMARY KEY, n INTEGER NOT NULL, hour INTEGER NOT NULL) WITHOUT ROWID;
```

```ts
// src/net/rules.ts · checkTimes（节选，注释为讲解补充）
export function checkTimes(o: any): string {
  if (!whole(o.time, 1, LONGEST)) return 'time';
  if (!whole(o.pen, 0, 600) || o.pen % 5) return 'penalties';
  if (!Array.isArray(o.splits) || o.splits.length !== 3) return 'splits';
  if (typeof o.top !== 'number' || !(o.top > 0 && o.top <= VMAX)) return 'top speed';
  const drive = o.time - o.pen * 1000, at = [0, ...o.splits, drive];
  for (let i = 1; i < 5; i++)
    if ((at[i] - at[i - 1]) / 1000 < (LINES[i] - LINES[i - 1]) / VMAX + (i === 1 ? LAUNCH : 0)) return 'too fast';
  return o.top < (LINES[4] - LINES[0]) / (drive / 1000) - .1 ? 'slower than its average' : '';
}
```

**设计与实践**

- **核心设计与不变量**：`checkTimes` 用分段与极速上界先做便宜的合理性检查，`checkPost` 统一名字与格式，==board 号把物理版本隔离在新的表空间==。防住明显伪造与跨版本混榜。
- **可迁移实践**：适用于边缘函数加小数据库的公共榜单。代价是函数调用与写放大；更简单替代是静态文件榜单或只本地保存。最小契约是版本号、可复算记录、每人一最佳、记录只留前百；边界测试：提交比记录短 4 ms 的时间，预期被复算时间覆盖而不是接受发送值。
- **边界测试**：把记录中的 5 秒罚时改为 0 再提交，预期因 `back` 次数与罚时不符被 400 拒绝；提交同一司机更慢的成绩，预期表中原记录不变。

#### 子系统小结：榜单服务

**设计与实践**

- **分工与保证**：`rules.ts` 在浏览器、函数与测试间共享校验与位次算法，`scores.ts` 独占读写与限流，`checkRun` 在需要时重放记录；共同保证每个显示的时间都能被物理复算或被显式标记为未复核。取舍是免费计划 10 ms 下默认不复算，靠 `tools/check_runs.mjs` 批量补检。
- **可迁移实践**：把昂贵校验从请求路径挪到批处理，并为每条记录保留可追溯标记。适用条件是写入量有限且能接受延迟复核；代价是存在未复核窗口；更简单替代是只信任客户端；最小契约是保留前百输入记录与可重跑工具；测试：开启 `CHECK=1` 后提交伪造记录，预期被拒绝且数据库不新增行。

## 核心运行链路

下面沿用系统全景中的名称，分别追踪单机计时、榜单提交、联机追帧与生命周期。箭头表示同步调用或异步消息，虚线返回表示结果回传。

### 3.1 本地计时赛：从按键到本地最佳

```mermaid
sequenceDiagram
  accTitle: 本地计时赛从按键到成绩卡
  participant In as 输入与界面
  participant G as Game 会话
  participant C as Car 物理
  participant R as Recorder 记录器
  participant T as Tape 磁带
  In->>G: 按下油门与方向
  G->>G: update 累加固定步数
  G->>R: add 写入量化输入
  G->>C: step 按固定步进
  C-->>G: 返回状态与事件
  G->>T: 每八步写入快照
  G->>G: finish 冻结时间
  G->>R: text 生成输入记录
  R-->>In: 返回成绩与记录
```

输入采样与物理推进在同一调用栈：`App` 调 `Game.update(dt)`，`Game.simulate()` 累加固定步，`steps()` 内同步调用 `Car.step()` 与 `Driver.step()`；`Recorder.add()` 在步进前写入这批步的量化输入，`Tape.add()` 在每 8 步后写入显示快照。过线时 `finish()` 冻结 `clock` 与 `phase = 'finish'`，调用 `record.stop()` 并用 `record.text()` 生成不可变记录，这是本地状态提交点。之后渲染插值、雨滴、音频与回放都只读 `Tape` 或结果，出错不会回写这条链路。

```ts
// src/game/game.ts · Game.finish（节选，注释为讲解补充）
private finish(time: number) {
  const total = time + this.pen, splits = this.hud.splits.map(q => q.time);
  const player = !this.auto && this.keep;
  const old = player ? this.best : null;
  const best = player && (!old || total < old.time);
  this.phase = 'finish';
  this.counting = false; this.clock = time;
  this.hud.result = { time: total, splits, penalties: this.pen, best, previousBest: old?.time ?? null,
    topSpeed: this.top, driver: player || this.mate ? 'player' : 'computer' };
  this.record.stop(); // 过线后不再记录
  if (this.mate) this.mate.finished(this.hud.result);
  else if (!this.auto) this.hud.result.record = this.record.text(); // 本地提交点
  ...
}
```

### 3.2 榜单提交与复算校验

```mermaid
sequenceDiagram
  accTitle: 成绩提交与复算校验的时序
  participant B as 浏览器 Scores
  participant F as 榜单函数
  participant P as checkRun 物理
  participant D as D1 数据库
  B->>F: POST 成绩与输入记录
  F->>F: checkPost 与 checkTimes
  F->>F: 核对记录步长与罚时
  alt 开启 CHECK
    F->>P: checkRun 重放记录
    alt 复算到达终点
      P-->>F: 复算时间与分段
      F->>F: 以物理时间覆盖提交值
    else 未到达终点
      F-->>B: 400 not driven
    end
  else 未开启 CHECK
    F->>F: 保留时间并标记未复核
  end
  F->>D: 批量写入 runs 与 hist
  D-->>F: 读取新榜单
  F-->>B: 返回前百与名次
```

`Scores.send()` 先把成绩写入浏览器 `wait` 队列，再 `flush()` 逐条 `POST`；`checkPost` 与记录长度、罚时一致性检查在服务端入口同步完成，任何一步失败都返回 400 而不写库。`CHECK=1` 时 `drive_()` 动态加载 `checkRun`、`Track` 与解包器，用静态资源里的赛道重新驱动记录，并以物理时间覆盖发送时间；若 `checkRun` 返回 `no finish` 或 `unreadable`，函数返回 `not driven`。提交被接受后，`db.batch()` 同时写 `runs`、`hist`、`records` 与刷新 `boards`，这是数据库提交点；浏览器收到榜单后把 `wait` 中对应记录移除，超时或服务器不可达则保留等待下次 `load()`/`flush()`。

```ts
// functions/api/scores.ts · post 的记录一致性检查（节选，注释为讲解补充）
const o = await body(request); if (!o) return refuse('body');
const c = checkPost(o); if ('error' in c) return refuse(c.error);
let run = c.run; const db = env.DB, r = read(run.record), now = Date.now();
// 记录必须属于这个物理版本与这个成绩：步数对应驾驶时间，每次回到赛道都计 5 秒罚时
const steps = r ? r.steps - r.countdown : 0;
const drive = (run.time / 1000 - run.pen) * 480;
if (!r || r.physics !== run.board || steps - drive < -2 || steps - drive > 60
  || r.changes.filter(x => x.back).length * 5 > run.pen) return refuse('record');
if (!await allowed(request, env, now)) return refuse('too many', 429);
let ok = false;
if (env.CHECK === '1') {
  const again = await drive_(run, request, env);
  if (!again) return refuse('not driven');
  ok = again !== run; run = again; // 物理复算出的时间才计数
}
```

### 3.3 双人联机：状态字到达后的追帧

```mermaid
sequenceDiagram
  accTitle: 对手状态字到达后的追帧与纠偏
  participant A as 本机 Game
  participant R as Race 会话
  participant V as Rival 对手车
  participant P as 对手浏览器
  P->>R: 状态字 tick 100 与输入
  Note over R: 本机已到 tick 115
  R->>V: hear 缓存较新状态字
  R->>A: begin 在每批步前调用
  V->>V: take 输入并从100补算
  V->>V: 每步用 Past 取本机旧位置
  V-->>R: 写回状态并计算偏差
  alt 偏差超过3.5米
    R->>V: straight 直接吸附
  else 偏差可接受
    R->>V: 保留偏移并按90ms缓释
  end
  R->>A: before 注入接触体
  A->>V: follow 同步本步
  P-->>R: 后续新字继续纠偏
```

`Race.update(dt)` 先按 `Clock` 对齐本机 `Game` 时间，再调用 `Game.update()`；`Game.steps()` 在每批步开始前触发一次 `Race.begin(tick)`，后者让 `Rival` 把缓存中最早的可用状态字补算到当前 tick（最多回看 512 步，约 1.07 秒），并把 `Past` 中本机当时的本体作为碰撞对象。补算不是回滚本机车：本机车继续按自己的输入前进，对手车追到当前 tick 后仅保留一个随 `dt` 指数衰减的偏移 `off/tilt`（时间常数 `EASE = 0.09` 秒），所以新字造成的小差异在约 0.1 秒内平滑过去。`Race.before()` 在每步把自己的接触体注入 `Car`，`Race.after()` 在步后把本机 `self` 写入 `Past`；若偏差超过 `FAR = 3.5` 米或 `jumps` 计数变化，`Rival` 直接吸附，对应复位或跨局。责任划分是：本机车永远由本机决定，对手车错了由下一状态字纠正。

```ts
// src/game/rival.ts · Rival.show 与 Rival.apart（节选，注释为讲解补充）
show(k: number, dt: number) {
  const c = this.car, o = this.off, q = this.tilt;
  const h = exp(-dt / EASE), r = q[3] < 0 ? -h : h; // EASE = 0.09 s
  lerpCar(this.a, this.b, k, c);
  for (let i = 0; i < 3; i++) { o[i] *= h; q[i] *= r; }
  q[3] = Math.sqrt(Math.max(0, 1 - q[0] * q[0] - q[1] * q[1] - q[2] * q[2]));
  this.bend(c); c.x += o[0]; c.y += o[1]; c.z += o[2];
  this.tilted(c);
  ...
}
apart(own: CarState, some = false) {
  const c = this.car, d = clear(pose(own, OWN), pose(c, HIS), IN, some, OUT);
  if (!d[0] && !d[1]) return; // 只在画面上把重叠推回 5 cm 以内
  c.x += d[0]; c.y += d[1];
  for (const w of c.wheels) { w.x += d[0]; w.y += d[1]; }
}
```

### 3.4 生命周期与超时恢复

```mermaid
stateDiagram-v2
  accTitle: 会话生命周期与暂停边界
  [*] --> 菜单
  菜单 --> 倒计时: start 或 race
  倒计时 --> 行驶: 倒计时归零
  行驶 --> 终点: 越过终点线
  行驶 --> 暂停: pause
  暂停 --> 行驶: resume
  终点 --> 回放: replay
  回放 --> 终点: endReplay
  终点 --> 菜单: toMenu
  回放 --> 菜单: toMenu
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 菜单 | 启动或 `toMenu()` | 计算机展示驾驶，不推进比赛计时 | `start/race/demo` |
| 倒计时 | `line(COUNT)` 或 `line(AGAIN)` | 车辆制动、记录器写入倒计时步，时钟未走 | 等待归零或暂停 |
| 行驶 | `count` 归零且进入 `drive` | 每步累加 `clock`，检查分段、终点、出界、翻车与卡死 | 暂停、重置；终点触发回放 |
| 暂停 | 单机 `pause()` | 停止物理步并保留画面；联机只置 `held`，车继续走 | `resume()` 或返回菜单 |
| 终点 | 越过终点线且上一帧未过线 | `finish()` 冻结成绩与记录，生成幽灵 | `replay/toMenu`；联机不接受重开 |
| 回放 | `replay()` 且磁带至少 30 帧 | 从 `Tape.at` 取状态并驱动相机与事件，不改成绩 | `endReplay/toMenu` |

状态切换由 `Game.update()` 与 `Game.rules()` 推进：`rules()` 每个物理步检查倒计时、分段、终点、出界与自动复位；`show()` 才把内部 `phase` 同步到 `hud.phase`。暂停只在单机阻止 `simulate()`，联机中 `pause()` 只清空输入并设置 `held`，因为比赛时钟按双方共同时钟继续走。`reset()` 先让 `Recorder` 记录 `back` 标志再调用 `back()`，把车放回出界前 4 米并罚 5 秒，因此复算能重放同一罚时。

```ts
// src/game/game.ts · Game.update（节选，注释为讲解补充）
update(realDt: number) {
  const dt = clamp(realDt, 0, .1);
  ...
  I.poll(dt); this.commands();
  if (this.phase === 'replay') this.play(dt);
  else if (this.phase !== 'pause') this.simulate(dt);
  ...
  this.show(); // 阶段、时钟与 HUD 的最终同步
}
```

```mermaid
stateDiagram-v2
  accTitle: 对手状态字超时与可见性恢复
  [*] --> 同步中
  同步中 --> 正常: 收到首个状态字
  正常 --> 静音: 八百毫秒无字
  静音 --> 淡出: 一千毫秒无字
  淡出 --> 丢失: 十二秒无字
  静音 --> 正常: 收到新字
  淡出 --> 正常: 收到新字
  丢失 --> 正常: 对手重回
  丢失 --> [*]: 座位释放
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 同步中 | 未收到本局首个状态字 | 对手不参与碰撞，`heard < 0` | 等待 `hi` 或状态字 |
| 正常 | 最近状态字在 0.8 秒内 | 可按武装与软化规则参与接触，`seen` 趋近 1 | 继续追帧 |
| 静音 | 距上次字超过 `QUIET` | 取消武装，`silent = true` | 等新字，不重建连接 |
| 淡出 | 距上次字超过 `FADE` | `seen` 目标变为 0.4，渲染半透明 | 继续发送本机字 |
| 丢失 | 距上次字超过 `LOST` 或对手离开 | `seen` 目标变为 0，房间保留座位 12 秒 | 对手重回则重新同步 |

`Race.look()` 用 `now - heardAt` 一个量驱动可见性与碰撞资格：0.8 秒静音后 `v.silent` 为真，`before()` 注入 `null`；1 秒后目标可见度变为 0.4 并指数逼近；12 秒后目标为 0，座位在服务器 `held` 中保留 12 秒，带随机 `key` 的页面可回到原座位。迟到的字如果落到本车内部，`sound()` 与 `begin()` 的深度检查会进入软化状态而不是直接碰撞；若对手整局离开，`told('hi')` 的 `at: 'lobby'` 或 `leaves()` 会置 `left` 并让本机独自完赛。两条链路在“字缺失”与“座位释放”两个边界上通过同一组超时常量衔接。

```ts
// src/game/race.ts · 超时常量与 Race.look（节选，注释为讲解补充）
const QUIET = 800, FADE = 1000, LOST = 12000; // 毫秒
...
const since = t - this.heardAt;
v.silent = this.on && !v.result && since > QUIET;
this.quiet = !this.on || (G.phase !== 'replay' && (v.there === 'nobody' || since > FADE));
let want = 1;
if (this.on && G.phase !== 'replay') {
  if (v.there === 'nobody' || since > LOST) want = 0;
  else if (since > FADE) want = .4;
  ...
}
this.seen = clamp(this.seen + (want - this.seen) * (1 - Math.exp(-dt / .12)), 0, 1);
```

## 关键机制与设计取舍

### 机制：跨浏览器确定性数值层

读图目标：看清同一初始状态与输入为何必须经过固定步长、自实现数学与量化三道关，才能在不同浏览器复算出同一终点。

```mermaid
flowchart TD
  accTitle: 确定性数值链如何避免跨端漂移
  A([同一初始状态与输入]):::entry --> B[固定步长四百八十分之一秒]:::core
  B --> C[自实现三角函数与指数]:::core
  C --> D[输入先量化再进入物理]:::core
  D --> E[(可逐位复算的状态轨迹)]:::store
  E --> F[回放 联机 榜单校验]:::ok
```

链路起点是同一初始状态与同一输入序列；固定步长保证两次积分面对相同的 `DT`，`src/physics/num.ts` 用 fdlibm 系数的多项式实现 `sin/cos/tan/atan/exp/log`，避免不同引擎或 CPU 的超越函数在末位不同——这在 480 Hz、一分钟的累积后可能放大成米级偏差。输入在进入物理前由 `round()` 量化到 127/255/100 的整数网格，`Car.carry()` 只序列化 `KEPT` 与动力学状态，显示用字段不参与物理。因此 `checkRun` 可以在 Node 与浏览器上得到同一时间；仓库文档称其“逐位一致”，本机 `test/scores.test.ts` 用真实驾驶记录跑通了服务端复算与榜单流程。

```ts
// src/physics/num.ts · sin 与 rest（节选，注释为讲解补充）
// 不使用 Math.sin：只由 + - * / 与 sqrt 组合，系数取自 fdlibm
const TWO_PI = .6366197723675814, HI = 1.5707963267341256, LO = 6.077100506506192e-11;
let n = 0;
const rest = (x: number) => { n = Math.round(x * TWO_PI); return x - n * HI - n * LO; };
const kernelS = (r: number) => { const z = r * r; return r + r * z * (-.16666666666666632 + ...); };
const kernelC = (r: number) => { const z = r * r; return 1 - .5 * z + z * z * (.0416666666666666 + ...); };
export function sin(x: number): number {
  const r = rest(x), q = n & 3;
  return q === 0 ? kernelS(r) : q === 1 ? kernelC(r) : q === 2 ? -kernelS(r) : -kernelC(r);
}
```

代价是放弃可变步长的灵活性并自维护数学与状态序列化；收益是一份输入能在任何运行同一版本物理的机器上重放，这是榜单复算与联机追帧的共同前提。若项目没有“服务端重放”或“确定性状态字”需求，继续用 `Math.sin` 与可变步长会更省事。

### 机制：固定步长累加与快照插值边界

```mermaid
flowchart TD
  accTitle: 快照带插值与位置跳变边界
  A([磁带相邻快照]):::entry --> B{下一帧是跳变点}:::core
  B -->|是| C[直接取新状态]:::warn
  B -->|否| D[按余量系数插值]:::core
  D --> E[姿态走四元数最短弧]:::core
  C --> F[(显示用CarState)]:::store
  E --> F
```

显示层不在每个物理步上采样，而是在 `update()` 末尾用 `left/DT` 作为 k，对上一帧 `a` 与当前帧 `b` 做 `lerpCar`；`between()` 对姿态走四元数最短弧，避免翻车时欧拉角在正负 180 度之间跳变。`Tape` 每 8 个物理步写入一次（`480/8 = 60 Hz`），`at(t)` 在相邻快照间插值；如果区间跨过 `jumps`（`put()`、复位、`toMenu()` 都会记录），则把系数强制为 0，直接显示新位置，避免把复位前后的两辆车混成一条穿墙轨迹。代价是显示比物理最多晚一步（约 2.08 毫秒），以及磁带约 84 个浮点数每帧的常驻内存。

```ts
// src/game/tape.ts · Tape.add 与 Tape.at（节选，注释为讲解补充）
export const TAPE_HZ = 60;
add(c: CarState) {
  if (this.n >= MAX) return;
  const p = this.n / PART | 0;
  if (!this.parts[p]) this.parts[p] = new Float32Array(PART * STATE_SIZE);
  storeCar(c, this.parts[p], this.n % PART * STATE_SIZE);
  this.n++;
}
at(t: number, o: CarState) {
  const f = Math.min(Math.max(t * TAPE_HZ, 0), Math.max(0, this.n - 1.0001));
  const i = Math.floor(f);
  this.get(i, this.a); this.get(Math.min(i + 1, this.n - 1), this.b);
  // 跳变点两侧不能混合：系数置 0，直接显示新位置
  lerpCar(this.a, this.b, this.jumps.includes(i + 1) ? 0 : f - i, o);
}
```

::principle[显示可以插值，权威状态只能按固定步产生；跳变边界必须阻断插值]

最小契约是上一份与当前份物理状态、跳变标记和统一插值函数；更简单的替代是直接显示最后物理快照，但低帧率下会出现可见抖动。

### 机制：输入复算与榜单信任边界

```mermaid
flowchart TD
  accTitle: 榜单接受的五道门
  A([POST 成绩]):::entry --> B{格式与时间自洽}:::core
  B -->|否| X[拒绝 400]:::danger
  B -->|是| C{记录步长匹配}:::core
  C -->|否| X
  C -->|是| D{频率限额内}:::warn
  D -->|否| X
  D -->|是| E{CHECK 开启}:::warn
  E -->|是| F[checkRun 复算覆盖]:::core
  E -->|否| G[(写入未复核标记)]:::store
  F --> G
```

服务端收到成绩后先过格式与时间自洽：`checkPost` 清理名字并检查 board、id、gear、help，`checkTimes` 限制 44 m/s 极速、5 秒罚时整数倍、分段递进与平均速度下界；随后 `post()` 用记录步数与成绩时间的关系再核对一次：`steps - (time/1000 - pen) * 480` 必须在 `[-2, 60]` 内，且 `back` 次数乘 5 秒不超过罚时。只有 `CHECK=1` 才在函数内调用 `checkRun` 重放并覆盖时间；免费计划 10 毫秒 CPU 上限使默认关闭，此时成绩写入 `ok=0`，再由 `tools/check_runs.mjs` 拉取前 100 条记录逐条复算，输出 SQL 由管理员在 D1 执行。这个分层把昂贵校验放到批处理，同时让每条未复核成绩都可被追溯与降级。

```ts
// src/game/check.ts · checkRun（节选，注释为讲解补充）
export function checkRun(track: Track, text: string): Checked {
  const r: Recorded | null = read(text);
  if (!r) return { ok: false, why: 'unreadable' };
  if (r.physics !== fingerprint(track)) return { ok: false, why: 'other physics' };
  if (!COUNTDOWNS.includes(r.countdown)) return { ok: false, why: 'countdown' };
  const g = new Game(track, null, { ...DEFAULT_SETTINGS,
    steeringHelp: r.mode.help, gearbox: r.mode.gearbox });
  g.counts = false; // 不读写浏览器存储
  g.again(r);       // 从记录重放，跑得比实时快
  const q = g.hud.result;
  return g.phase === 'finish' && q
    ? { ok: true, result: { ...q, driver: 'player', record: text }, game: g }
    : { ok: false, why: 'no finish' };
}
```

::warning[记录能证明车可以跑出这个时间，不能证明是人类在开；仓库把榜单定位为娱乐榜，有奖场景应在见证下重赛]

代价是默认模式下前 100 名之外完全不复核，且公开的自动驾驶程序仍可刷榜；更简单的替代是只信任客户端或全部服务端权威模拟。需要保留的最小契约是“记录可重放 + 复算复用同一物理 + 版本指纹隔离”。

### 机制：共同起跑与接触开关

```mermaid
flowchart TD
  accTitle: 共同起跑与接触开关的判定
  A([房主收到双方就绪]):::entry --> B[Clock 估计偏移与往返]:::core
  B --> C[设定起跑时刻加往返]:::core
  C --> D[双端倒计时同时开始]:::core
  D --> E{slow 低于阈值}:::core
  E -->|是| F[允许接触]:::ok
  E -->|否| G[软化或关闭接触]:::warn
  G --> H[持续三秒再变更]:::warn
```

`Clock` 用带序号的小报文测路：`ask()` 每 70 或 250 毫秒发一次，`answer()` 回显发送时刻，`hear()` 在收到时计算 RTT 与偏移；`note()` 取最近 12 个 RTT 的中位数作为 `rtt`，取最近 24 个的 75 分位作为 `slow`，并选最小 RTT 样本的 offset 作为时钟偏差（排队越少，单程对称假设越可信）。房主在双方就绪后把起跑时刻设为 `now + LEAD + rtt`（`LEAD = 350` 毫秒），并把接触选择随 `go` 锁定到终点。`Race.measure()` 只在 `slow` 加上中继补偿后低于 400 毫秒时允许接触、高于 480 毫秒时关闭；切换需要连续 3 秒的相反证据，中继另外加 60 毫秒，已就绪状态会被重置，避免“未同意的碰撞”。

```ts
// src/game/clock.ts · Clock.note 与 src/game/race.ts · Race.measure（节选，注释为讲解补充）
private note(rtt: number, off: number) {
  const L = this.list; L.push({ rtt, off }); if (L.length > many) L.shift();
  const a = L.slice(-12).map(q => q.rtt).sort((x, y) => x - y);
  this.rtt = a[a.length >> 1]; // 中位数抵御抖动
  const b = L.map(q => q.rtt).sort((x, y) => x - y);
  this.slow = b[Math.floor(b.length * .75)]; // 75 分位决定接触开关
  let best = Infinity, o = NaN;
  for (const q of L) if (q.rtt < best && q.off === q.off) { best = q.rtt; o = q.off; }
  if (o === o) this.offset = o; // 最小 RTT 样本最接近对称路径
}
// Race.measure：滞回切换，避免边缘抖动反复开关接触
const x = C.slow + (way ? 0 : FIT.served);
const fit = x < (this.known && !v.fit ? FIT.on : FIT.off);
if (this.known) {
  if (fit === v.fit) { this.doubt = 0; return; }
  if (!this.doubt) this.doubt = t;
  if (t - this.doubt < FIT.calm) return;
}
```

::success[本机 `test/race.test.ts start` 中，直连与 130 ms 中继下双端绿灯相差不超过 25 ms，时钟偏差不超过 20 ms]

代价是起跑最多多等约 0.35 秒加 RTT，且房主时钟是唯一时间基准；更简单替代是服务端统一发令或直接关闭碰撞。需要保留的最小契约是公共起跑时刻、接触选择锁定与迟滞阈值。

## 实践建议与设计启示

### 接入：本地跑通与可选服务

```mermaid
flowchart TD
  accTitle: 本地最小接入路径
  A([克隆仓库并安装]):::entry --> B[确认烘焙资源存在]:::store
  B --> C[启动开发服务器]:::core
  C --> D{需要世界榜单}:::core
  D -->|是| E[配置 D1 与榜单函数]:::warn
  D -->|否| F([使用本地最佳成绩]):::ok
  E --> F
  C --> G{需要双人联机}:::core
  G -->|是| H[启用Node房间服务]:::warn
  G -->|否| F
  H --> F
```

接入路径按依赖分叉：先 `npm ci` 与 `npm run dev`，页面即可在浏览器中加载 `public/assets` 并运行单机；`npm run dev` 同时拉起本地榜单与房间服务，所以不配 D1 也能完整体验。需要世界榜单时按 `docs/hosting.md` 复制 `wrangler.example.jsonc` 为 `wrangler.jsonc`，把 `npx wrangler d1 create` 返回的 ID 填入 `d1_databases` 的 `DB` 绑定，执行 `schema.sql` 后用 `wrangler pages dev dist` 或自建 `tools/serve.ts` 启动；`CHECK` 只在付费计划或本地 Node 服务中建议打开，免费 Pages 函数 10 毫秒 CPU 会直接超时。需要双人联机时必须使用带 WebSocket 的自建服务（`tools/serve.ts` 或 `tools/rooms.ts`），Cloudflare Pages 本身不提供房间线。

```bash
# 本地：静态站点 + 本地榜单 + 房间服务
npm ci
npm run dev        # http://localhost:5199

# 只构建静态文件：dist/ 可放任意支持 HTTPS 的静态服务器
npm run build

# 世界榜单（Cloudflare Pages + D1）：按 docs/hosting.md
cp wrangler.example.jsonc wrangler.jsonc   # 填入 d1 create 返回的 database_id
npx wrangler d1 execute trollvei84-board --local --file=schema.sql
npx wrangler pages dev dist                # http://localhost:8788
```

```jsonc
// wrangler.example.jsonc（节选，注释已翻译）
{
  "name": "trollvei84",
  "pages_build_output_dir": "./dist",
  "compatibility_date": "2026-12-01",
  // 仅付费计划：每条成绩先复算再计数；免费计划单次 10 ms 不够
  // "vars": { "CHECK": "1" },
  "d1_databases": [{ "binding": "DB", "database_name": "trollvei84-board",
    "database_id": "00000000-0000-0000-0000-000000000000", "preview_database_id": "DB" }]
}
```

### 部署边界

```mermaid
flowchart TD
  accTitle: 部署边界与可选服务
  subgraph Static[静态托管]
    Dist[(dist 静态文件)]:::store
  end
  subgraph Cloud[Cloudflare 运行时]
    Fn[scores 函数]:::core
    D1[(D1 数据库)]:::store
  end
  subgraph Own[自建房间服务]
    Serve[Node 房间与匹配]:::async
    LocalDB[(本地 SQLite)]:::store
  end
  Browser[浏览器游戏]:::entry
  Peer[对手浏览器]:::external
  Browser --> Dist
  Browser --> Fn
  Fn --> D1
  Browser <-->|房间线| Serve
  Serve --> LocalDB
  Browser <-->|直连| Peer
```

运行边界有三层：`dist/` 是纯静态文件，可放在任意 HTTPS 源站并用 CDN 缓存 `/assets` 与 `/code`；`functions/api/scores.ts` 只在 `/api/scores` 上执行，依赖绑定的 `DB` 与可选 `SALT/CHECK`，在 Cloudflare 上随 Pages 部署，在自建 Node 服务里由 `tools/scores_server.ts` 复用；房间服务 `tools/serve.ts` 必须是常驻 Node 进程，持有 `/api/race` WebSocket 与 `/api/online`，进程内保存房间与在线人数，不落盘。浏览器之间的比赛流量优先走 WebRTC 直连，失败时经房间服务转发；`stun.cloudflare.com` 只用于发现公网地址，配置 TURN 后陌生人才只走中继。由此可得：静态站点挂了只影响加载，榜单函数挂了只影响上传，房间服务挂了只影响联机。

```bash
# 自建一体服务：静态文件 + 本地榜单 + 房间服务 + 在线计数
node tools/serve.ts --dir dist --port 8484 --data .scores/live.db
```

### 选型：先判断是否需要实时对局或世界榜单

```mermaid
flowchart TD
  accTitle: 选择联机与榜单方案
  A([先判定需求]):::entry --> B{要双人联机}:::core
  B -->|是| C[自建房间服务]:::warn
  B -->|否| D{要世界榜单}:::core
  C --> D
  D -->|是| E{有付费计划}:::core
  D -->|否| F([仅本地成绩]):::ok
  E -->|是| G[服务端复算]:::ok
  E -->|否| H[离线批量复核]:::warn
```

如果只需要单机计时，静态文件即可，本地最佳成绩存放在 `localStorage`；需要世界榜单时再引入 `scores.ts + D1`，并根据 Cloudflare 计划决定 `CHECK` 是服务端同步复算还是离线批量复核；只有当需要双人同场时才引入房间服务与 `Link`/`Race`，且必须接受“无服务器裁判”的安全边界：双方可以谎报状态字，服务器也不保存比赛结果。

### 排障：从症状定位边界

```mermaid
flowchart TD
  accTitle: 三个典型症状的排查路径
  A([观察到的症状]):::entry --> B{对手画面漂移}:::core
  B -->|是| C[查 Ping 与丢字率]:::warn
  B -->|否| D{成绩被拒收}:::core
  D -->|是| E[查记录步长与物理指纹]:::warn
  D -->|否| F{画面卡顿}:::core
  F -->|是| G[查 Pace 档位与显卡选择]:::warn
  F -->|否| H([查看控制台与测试页]):::ok
```

联机中对手车漂移，先看 `Race.view.ping/direct` 与 `test/race.test.ts drive` 的注入测试；成绩被 400 拒绝，按返回错误码（`record`、`too fast`、`other physics`、`too many`）对照 `rules.ts` 与 `scores.ts` 的检查顺序；画面卡顿则先看 `Pace` 自适应的 `size/scale` 与 `machine.ts` 的内置显卡判定，再检查 Windows 图形设置是否把浏览器分配给独立显卡。测试页 `/test/road.html`、`/test/rain.html` 等可把问题缩小到单模块。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 浏览器跨端复算榜单 | 确定性物理 + 量化输入 + 物理指纹 | 非 JS 环境改用定点数或固定编译选项；物理升级必须换 board 号 | 同记录在 Node、Chrome x86、Safari ARM 复算，比较时间与分段逐位一致 |
| 60 fps 渲染与 480 Hz 物理 | 固定步长累加 + 插值显示 + 60 Hz 磁带 | VR 或高刷需要预测与更低显示延迟；可缩短插值上限 | 以 30/60/144 fps 及抖动帧喂同一输入脚本，过线时间一致 |
| 双人 P2P 赛车 | 客户端权威自有实体 + 状态字追帧 + 迟字软化 | 玩家数超过 2 需服务器仲裁或兴趣管理；碰撞须服务器裁定 | 注入 50–250 ms 延迟与 1–3% 丢包，比较对手位置误差与单边撞击次数 |
| 免费边缘计划 10 ms CPU | 校验可选 + 离线批处理 + 频率限制 | 高频或付费场景把复算放同步请求或异步队列 | 提交伪造记录，验证复算时间覆盖发送值或被拒绝 |
| 每步零分配与长会话 | 预分配类型化数组 + 对象池 + 不可变事件 | 托管语言需关注 GC 峰值；可改用分代缓冲 | 记录 15 分钟驾驶的堆分配与帧时间尾部，确认无持续增长 |

### 最小实现清单

| 必须保留的契约 | 仓库对应实现 | 删掉后的可观察故障 | 最小验证 |
| --- | --- | --- | --- |
| 固定步长与累加器 | `Game.simulate`，`DT = 1/480` | 帧率改变成绩与手感 | 30 与 144 fps 同脚本过线时间相同 |
| 输入量化先于记录与物理 | `round()` 与 `Recorder.add` | 记录与物理看到不同值，回放分叉 | 同一输入两次运行的记录字符串相同 |
| 版本指纹隔离榜单 | `fingerprint(track)` | 旧物理成绩混入新榜单 | 改车辆参数后提交旧记录，预期 `other physics` |
| 复算复用同一物理入口 | `checkRun → Game.again` | 校验实现与游戏漂移，假成绩通过 | 同一记录在浏览器与 Node 得到同一时间 |
| 迟字软接触 | `Race.begin` 与 `meet` 的 `gentle` 分支 | 网络抖动造成幽灵撞击 | 注入 0.6 秒断流，预期无 `hit` 事件 |

RallyBench 最值得复用的不是具体公式，而是把“权威状态、输入证据与表现消费”分开的组织方式：先确定唯一推进状态的入口与唯一能进入它的量化输入，其余模块只读或带版本号。这样渲染、网络或部署平台更换后，成绩仍可被重新生产。

## 参考来源

### 相关高星 GitHub 仓库

- [zeux/meshoptimizer](https://github.com/zeux/meshoptimizer)（约 9.7k stars）：RallyBench 唯一的运行时依赖，用于解包压缩三角网格；可对照其网格压缩边界理解 220 MB 资源在加载时如何解码。
- [webgpu/webgpu-samples](https://github.com/webgpu/webgpu-samples)（约 2.2k stars）：官方 WebGPU 示例集，可对照设备初始化、渲染管线与 compute pass 的最小写法。
- [matthewthedude/rallybench-film](https://github.com/matthewthedude/rallybench-film)（约 9 stars，直接相关的影片仓库）：影片与离线脚本的来源，帮助理解 `pipeline/` 产出的几何、光照与音频素材如何生成。

### 相关深度文章与官方资料

- [Fix Your Timestep!](https://gafferongames.com/post/fix_your_timestep/)：固定步长、累加器与状态插值的经典解释，对照 `Game.simulate` 与 `Tape.at` 的余量处理。
- [Deterministic Lockstep](https://gafferongames.com/post/deterministic_lockstep/)：输入同步与确定性的边界，帮助理解 RallyBench 为何发送完整内态加输入而不是只发输入。
- [Floating Point Determinism](https://gafferongames.com/post/floating_point_determinism/)：跨编译器与架构浮点差异的来源，解释 `num.ts` 为何绕开 `Math.sin`。
- [Snapshot Interpolation](https://gafferongames.com/post/snapshot_interpolation/)：与 RallyBench 相反的同步路线，用于比较“物理补算”与“快照插值”的延迟和带宽代价。
- [WebGPU Specification](https://www.w3.org/TR/webgpu/)：`src/render` 与 `src/rain` 依赖的 API 规范，帮助核对队列提交与计算管线边界。
- [RTCDataChannel](https://developer.mozilla.org/en-US/docs/Web/API/RTCDataChannel)：`link.ts` 中 `quick`/`firm` 双通道的有序、重传与缓冲语义参考。
- [Cloudflare D1 Documentation](https://developers.cloudflare.com/d1/)：榜单数据库的 SQLite 语义与平台限制，解释 `CHECK` 与函数 CPU 预算的取舍。
