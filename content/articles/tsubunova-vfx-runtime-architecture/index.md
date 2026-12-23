---
slug: tsubunova-vfx-runtime-architecture
title: TsubuNova 源码导读：同一份特效如何同时驱动 WebGL、MCP 与三种游戏引擎
summary: 以一次 MCP 编辑并导出 Unity 的真实链路为线索，拆解 TsubuNova 的工程模型、时间图、WASM 模拟内核、受限着色器、内容寻址修订与增量导出清单，并给出可迁移的工程实践。
topics:
- open-source
- mcp
tags:
- architecture
- runtime
- flipbook
- game-development
- godot
language: zh
status: published
access: free
published_at: 2026-12-23T08:08:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/harukiexplorer/tsubunova
  references: []
  generated_at: 2026-12-23T14:09:16.135Z
---

## 核心结论

TsubuNova 表面上是一个运行在浏览器中的 3D 特效编辑器，但它的架构核心是可序列化的工程 JSON，以及围绕它建立的多端执行链。==工程 JSON 是唯一事实源，WebGL 编辑器、MCP 预览与游戏引擎导出都是它的投影。==

- **语义先行**：所有入口都经过同一套 schema、时间图和着色器编译器，因此不会出现编辑器能播放、导出结果却不一致的问题。工程上限是 24 个图层、8,192 个粒子和 64 KiB。
- **一套内核，多种渲染**：粒子与网格模拟被编译为 WebAssembly，浏览器用 WebGL2 绘制，Node 侧用 CPU 参考渲染器输出 PNG，并用于质量检查；同一套算法还生成 Unreal 的 C++ 与 Unity/Godot 共用的 C# 运行时。
- **受限但可移植的着色器**：自定义 GLSL 只允许直线算术和一张白名单函数表，不执行任意代码；同一份指令表生成 GLSL/HLSL 并供 CPU 解释执行。
- **身份与覆盖边界**：修订 ID 由规范化内容哈希得到，发布时不覆盖同名文件；导出使用稳定的 `effectId` 与 manifest，支持只打包变更文件。

下文用一个贯穿用例串起这些设计：MCP 客户端把 `solar-vortex` 改成蓝色的 `Blue Vortex`，先做六向检查，再导出 Unity ZIP。仓库没有安装游戏引擎也能完成整条链路。

## 背景

做实时特效真正的工程难点是三个一致性：编辑与运行一致、同一效果落到多个引擎、反复修改不覆盖旧版本。TsubuNova 把三者收进本机工作流：浏览器编辑，Node 负责文件、预览与导出，MCP 提供另一种入口。

仓库版本为 5.0.1、MIT 许可；截至 2026-12-23 页面显示 240 stars、28 forks。它把无需 Blender、引擎或 API Key 的离线编辑当作目标，并导出到 Unreal 5.8、Unity 6、Godot 4.8 .NET 与 PNG flipbook。这些约束塑造了下面的选择：

| 外部约束 | 直接设计后果 |
| --- | --- |
| 不能依赖已安装的游戏引擎 | 预览与质检必须在本机完成，于是需要无浏览器的参考渲染路径 |
| 浏览器和 Node 都要运行同一套模拟 | 模拟核心不能绑死 DOM、WebGL 或某个引擎 API |
| Agent 可能连续发起多次不可预测的编辑 | 每次保存都产生新修订，旧修订可继续读取 |
| 导出目标多、引擎版本差异大 | 用生成代码和引擎模板适配，而不是维护五套手写效果 |
| 工程要支持分享，但不得执行任意脚本 | 自定义着色器被限制为一个小型表达式语言，并设预算 |

一个容易被忽略的事实是：**TsubuNova 不是通用 DCC 工具，也不是多用户服务**。MCP 通过 stdio 运行在本机，HTTP 编辑器只监听 `127.0.0.1`；`SECURITY.md` 明确提醒其他本机进程也能访问该服务，不能暴露到公网。这个前提决定了后面的信任边界与简化方案。

## 深入分析

下面四节从边界、部件、链路和取舍四个层次展开；读完后，再用实践建议把设计迁移到自己的项目。

## 系统全景

```mermaid
flowchart TD
  accTitle: MCP 客户端受哪些边界限制
  N0["MCP 客户端"]
  N1["浏览器"]
  N2["Unity"]
  N3["原始预设"]
  N4["工具"]
  N5["本机工作区"]
  N0 -->|"不能打开"| N1
  N0 -->|"不能启动"| N2
  N0 -->|"不得改动"| N3
  N0 -->|"唯一允许通道"| N4
  N4 -->|"读写"| N5
```

先看贯穿用例的起点：一个 MCP 客户端收到指令“把 Solar Vortex 的第一层改成蓝色，命名为 Blue Vortex，检查六向可见性，再导出 Unity Built-in ZIP”。它不能打开浏览器、不能启动 Unity，也不应该改动原始预设；唯一允许的是通过工具读写本机工作区。

读图时先看两条入口——MCP 的 stdio 与浏览器的本机 HTTP——如何汇入同一个语义层，再看共享 WASM 内核为什么同时出现在编辑器路径和 MCP 路径里。

```mermaid
flowchart TD
  accTitle: 一次 MCP 编辑怎样经过接口 语义与导出层
  subgraph Client[客户端层]
    C[MCP 客户端]:::entry
    B[浏览器编辑器]:::entry
  end
  subgraph Node[本机 Node 服务]
    I[MCP 与 HTTP]:::core
    S[(修订与清单目录)]:::store
    X[导出编排器]:::core
    P[项目校验与时间图]:::core
    G[引擎代码生成]:::async
  end
  subgraph Portable[共享 WASM]
    W[模拟与参考渲染]:::async
  end
  C -->|stdio| I
  B -->|HTTP| I
  I --> P
  I --> S
  I --> X
  P --> W
  X --> W
  X --> G
```

MCP 与 HTTP 只是协议外壳，二者都把请求交给 `lib/workspace.mjs` 和 `web/project.mjs`；语义层没有任何文件或网络副作用，真正的状态提交发生在工作区写文件时。WASM 同时被浏览器编辑器和 Node 侧 `mcp/preview.mjs` 加载，因此“预览一致性”不是靠两套实现对齐，而是尽量只保留一条实现。

主要功能到组件、调用方与状态归属的映射如下。表中“状态归属”指的是谁拥有可变状态，而不是谁在内存里临时持有对象。

| 子系统 | 主要功能与组件 | 调用方 | 输入到输出 | 状态归属 | 源码位置与关键符号 |
| --- | --- | --- | --- | --- | --- |
| 接入 | MCP stdio 服务、HTTP 编辑器服务 | Agent 客户端、浏览器 | 工具参数或 HTTP JSON 到用例调用 | 无持久状态，仅请求上下文 | `mcp/server.mjs` 的 `buildServer`、`server.mjs` 的 `server` |
| 语义 | 工程模型、校验、时间图 | 两个接入层、导出器 | 工程对象到验证后的对象或解析时间 | 纯函数，无持久状态 | `web/project.mjs` 的 `validate`、`web/timing.mjs` 的 `timeline` |
| 执行 | WASM 模拟、顶点与气体生成 | 编辑器、预览、质检、导出 | 工程与时间到顶点流、气体采样 | WASM 实例内缓冲区 | `core/preview.cpp`、`web/renderer.mjs` 的 `createKernel` |
| 执行 | WebGL2 渲染、CPU 参考渲染、质量审查 | 编辑器、MCP 预览与检查 | 工程到像素、指标与警告 | 画布、渲染器缓存、临时指标 | `web/renderer.mjs`、`web/software-renderer.mjs`、`lib/quality.mjs` |
| 交付 | 修订工作区、导出发布 | 两个接入层、导出器 | 工程到 `fx-…` 文件、ZIP 与清单 | `output/mcp` 下的项目与导出目录 | `lib/workspace.mjs` 的 `workspace`、`publish` |
| 交付 | 导出计划、引擎库生成、增量清单 | 工作区、MCP 工具 | 工程集合到引擎资产和 manifest | export memo 与 manifest 文件 | `lib/export.mjs` 的 `exportPackage`、`lib/export-manifest.mjs` 的 `finishExport` |

两个进程各自创建 `workspace()`，但指向同一个默认目录；这一点是“浏览器修订”和“MCP 修订”能够互相读取的前提。下面是两个入口的节选，注释为讲解补充。

```js
// mcp/server.mjs：stdio 进程持有一个工作区实例
function buildServer() {
  const store = workspace();
  // 省略：创建 McpServer 并注册 tsubunova_ 前缀工具
  return server;
}

// server.mjs：HTTP 进程同样以 workspace() 为默认存储
export function server(store = workspace(), ai = createSettings(), sounds = createSoundService()) {
  // 省略：静态资源、路由与导出 worker
}
```

之所以在这里划分边界，核心是把“会变的经验”和“会被多个端复用的约束”分开：工程 schema、时间关系和着色器限制属于后者，必须只有一份定义；网格发射、纹理上传、ZIP 写入属于前者，可以按运行环境替换。下面的合并后果表能更直观地看出边界价值，属于基于代码结构的设计推断。

| 如果合并边界 | 直接后果 | 当前边界换来的能力 |
| --- | --- | --- |
| 把 WebGL 画布逻辑塞进模拟内核 | MCP 的 Node 进程无法直接构造画布，CPU 回退也会依赖浏览器类型 | 内核只产出顶点与气体；GL 与 CPU 只是消费者 |
| 让每个导出器各自实现校验 | Unreal、Unity、Godot 会逐渐接受不同的字段组合，ID 也无法稳定 | `validate` 与 `timeline` 成为所有导出的共同前置条件 |
| 把导出临时文件与修订文件混在同一命名空间 | 导出缓存可能覆盖原始工程；重试无法判断文件属于谁 | 修订、导出 ZIP、manifest 使用不同路径和不同 ID 规则 |
| 让 MCP 直接读写用户给定路径 | 工具参数就变成路径遍历入口，校验边界失效 | 路径只由工作区根据修订 ID 与常量后缀推导 |

**设计与实践**

| 维度 | 内容 |
| --- | --- |
| 核心理念 | 协议适配层薄、领域语义层纯、执行层可替换 |
| 可迁移实践 | 先把外部请求收敛为受校验的领域对象，再让多个后端消费；代价是显式转换层与生成规则。更简单的替代是单脚本直接调用导出器，但会失去编辑器与 Agent 共用语义的能力 |
| 最小契约 | 严格输入校验、单一规范化序列化、可 Headless 执行的渲染入口 |
| 验收 | 同一工程分别从编辑器与 MCP 触发预览，比对尺寸、时间与像素统计 |

## 核心组件逐一拆解

下面按三个子系统展开：项目语义与执行、修订与交付、接入。每个组件先说明职责和边界，再用图解释关键关系，随后给出源码证据；`设计与实践` 只保留能直接迁移的一条实践。

### 子系统 A：项目语义与执行

语义与执行层回答两个问题：这份工程是否合法，以及它在给定时间应该产生什么几何与像素。它不拥有文件系统状态，也不负责把 ZIP 写给用户。

#### 组件 A1：项目模型与时间图

**用途与边界**：把图层、全局外观、事件标记和可选技能收进一个 JSON 对象，负责字段白名单、范围校验、图层间触发依赖的解析，以及用于修订 ID 的规范化序列化。它不渲染、不写文件、不访问网络。

读图时把图中的类当成 JSON 对象和模块函数映射出来的角色，而不是运行时 JavaScript class。组合关系表示字段所有权，不表示继承。

```mermaid
classDiagram
  accTitle: 工程对象模型与图层组合关系
  class Project {
    +number version
    +number seed
    +number duration
    +number span
    +number focus
    +Layer[] layers
    +Look look
    +Skill skill
    +Marker[] markers
  }
  class Layer {
    +string motion
    +string shape
    +number count
    +number delay
    +number life
    +number trigger
    +string event
    +float cueAt
    +boolean locked
  }
  class Look {
    +string quality
    +number exposure
    +number bloom
  }
  class Skill {
    +number seconds
    +object routes
  }
  class Marker {
    +string name
    +number time
  }
  Project "1" *-- "1..24" Layer : layers
  Project "1" *-- "1" Look : look
  Project "1" *-- "0..1" Skill : skill
  Project "1" *-- "0..*" Marker : markers
```

`Project` 的 `layers` 是唯一的场景数组，`trigger` 与 `event` 直接挂在子层上，而不是另存一张边表；这保证复制、删除和重排图层时不会出现“边已删除但索引还指向旧层”的双重真相。`Look`、`Skill`、`Marker` 都是可选字段，旧工程缺少它们时由 schema 的默认值和条件校验保持兼容。

各种调用方式的输入输出与失败边界如下。它们都从同一份 schema 出发，但入口处的检查深度不同。

| 用法 | 触发入口 | 输入 | 输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 创建或编辑 | `mcp/server.mjs` 的 `create`、`edit`；`web/edit-commands.mjs` 的 `editProject` | 完整工程或补丁 | 新的内存工程对象，尚无文件副作用 | 未知字段、越界值、重复索引被拒绝 |
| 完整校验 | `web/project.mjs` 的 `validate`、`validatedSnapshot` | 完整工程 | 返回原对象或规范化文本 | 抛出带字段路径的错误；MCP 将其映射为 `isError` |
| 解析与序列化 | `parseProject`、`serializeProject` | JSON 文本或工程对象 | 校验后的工程、键排序的稳定字节 | 语法错误、超过 64 KiB、结构不合法均拒绝 |
| 时间求值 | `web/timing.mjs` 的 `timeline` | 图层数组 | 带解析后 `delay` 的副本 | 缺失父层、非法事件或环被拒绝 |

`serializeProject` 的键排序不是为了“好看”，而是为了让相同语义对象在不同客户端、不同调用顺序下得到相同字节，从而得到相同的修订 ID。`parseProject` 在解析前剥离 Markdown 代码围栏，方便用户直接粘贴模型输出，但随后仍进入严格的 `validate`。

`web/project.mjs` 的 `validatedSnapshot` 与 `serializeProject` 节选如下。注释为讲解补充，保留了原实现的检查顺序；中间省略的是各子系统的专门校验。

```js
// 先做完整校验，再序列化；对象键排序让相同内容得到相同字节。
export function validatedSnapshot(p) {
  check(p, schema, 'VFX'); // 递归校验字段、枚举和范围，拒绝未知字段
  // 省略：技能、WAV、LOD、着色器、碰撞体、缓冲区预算等检查
  const text = serializeProject(p);
  if (new TextEncoder().encode(text).byteLength > 65536) throw Error(tr('project.size'));
  return text;
}

// 调用方先校验再序列化；数组顺序保留，对象键按字典序排列。
export const serializeProject = p => JSON.stringify(p, (_, obj) =>
  obj && typeof obj === 'object' && !Array.isArray(obj)
    ? Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]])) : obj, 2) + '\n';
```

这份规范化输出同时服务于编辑器保存、MCP 修订 ID 和 ZIP 内的工程文件。只要绕过 `validatedSnapshot` 直接序列化，修订 ID 就会把“运行时不一定接受的内容”也编码进去，后续读取或导出会得到与 ID 不匹配的结果。

**时间图：四种事件如何计算起点**。时间图把“谁在什么时候开始”从运行时移到编辑期求值：渲染器、预览和导出器只读解析后的 `delay`，不再各自实现触发逻辑。

读图时沿“事件类型”分支看四种情况如何汇入同一个解析后的 `delay`；`follow` 分支还会继承父层的空间参数，因此不能只当作时间偏移。

```mermaid
flowchart TD
  accTitle: 四种触发事件如何计算子层起点
  A([子层 trigger]):::entry --> B{事件类型}:::core
  B -->|start| C[父起点加延迟]:::core
  B -->|end| D[父终点加延迟]:::core
  B -->|cue| E[父寿命乘比例]:::core
  B -->|follow| F[继承父参数]:::core
  C --> G([解析后的 delay]):::ok
  D --> G
  E --> G
  F --> G
```

`timeline` 用深度优先解析每个图层：`start` 取父层起点，`end` 取父层终点，`cue` 取父层寿命乘以 `cueAt`，再加上子层自己的 `delay`；`follow` 还会复制父层的 `radius`、`height`、`offset`、`gravity`、`life`、姿态和进度曲线。解析结果是一个新数组，根层可沿用原对象，带触发的层得到解析后的副本；原图层的 `delay` 不被改写。如果出现环，回溯栈会直接报错，而不是无限递归。

==时间只在编辑期解析一次，运行端不再各自实现触发规则==，否则预览、WebGL 与导出器迟早会对同一个 `cue` 给出不同起点。

`web/timing.mjs` 的 `timeline` 节选如下。注释为讲解补充，省略了轨道合法性和 `follow` 参数复制的细节。

```js
export function timeline(layers) {
  const done = [], stack = new Set();
  function resolve(i) {
    if (done[i]) return done[i];
    if (stack.has(i)) throw Error(tr('timing.cycle')); // 回溯栈重复即判环
    const l = layers[i];
    // 省略：轨道、cueAt、事件类型等检查
    if (!(l.trigger >= 0)) return done[i] = l;
    stack.add(i);
    const p = resolve(l.trigger); // 先确保父层得到解析后的时间
    stack.delete(i);
    const portion = l.event === 'end' ? 1 : l.event === 'cue' ? l.cueAt : 0;
    const out = { ...l, delay: round((p.delay ?? 0) + p.life * portion + (l.delay ?? 0)) };
    // 省略：follow 时复制父层运动参数与进度曲线
    return done[i] = out;
  }
  return layers.map((_, i) => resolve(i));
}
```

把 `trigger` 直接放在图层上，换来的是删除与导出时索引天然一致；代价是每次编辑都要重新求值整张图。由于单个工程最多 24 层，这个代价是可接受的；如果迁移到允许数百层的系统，应缓存拓扑结果或只重算受影响子树。

**设计与实践**
- **核心设计**：严格 schema 与规范化序列化是修订身份的基础；时间图以“图层字段即边”的方式减少并行状态。
- **必须保持的不变量**：任何进入存储、预览或导出的工程都先通过 `validate`；`timeline` 的输出不反向修改原图层。
- **可迁移实践**：在需要内容寻址或多端同步的编辑器里，先实现单一规范化序列化和一次性的依赖求值；代价是每次编辑要全量遍历。更简单的替代是每次保存都带时间戳 ID，但会失去幂等与可比较性。最小契约是“同一对象序列化稳定、环必须报错、运行端只读解析结果”。用一个父层被删除、子层仍保留原起点的用例验收，预期子层时间冻结且不再指向已删除索引。
- **边界测试**：构造 `trigger` 自指、两层互指、父层不存在和 `follow` 连接到非空间层四种输入，确认全部在保存前被拒绝。

#### 组件 A2：WASM 模拟内核

**用途与边界**：把工程字段转成固定布局的顶点、批处理区间和气体采样，供 GPU 或 CPU 绘制。它不创建 `canvas`、不读取文件、不发网络请求；边界是“工程加相机时间到可绘制缓冲区”。

读图时从左边的单一算法源出发，看它如何经过生成步骤得到普通与高清两个 WASM 产物，再被编辑器、MCP 和导出烘焙共同消费。`unreal` 与 `unity` 下的源文件不是外部依赖，而是内核自身的算法源。

```mermaid
flowchart TD
  accTitle: 同一套模拟算法如何生成多个运行目标
  subgraph Source[单一算法源]
    C[core 算法片段]:::core
    H[unreal 空间头]:::core
    O[unity 光学函数]:::core
  end
  subgraph Build[构建产物]
    W[浏览器 WASM]:::async
    D[高清 WASM]:::async
  end
  subgraph Use[消费端]
    E[编辑器与回退]:::entry
    M[MCP 无头预览]:::entry
    X[导出烘焙]:::async
  end
  C --> W
  H --> W
  O --> W
  C --> D
  H --> D
  O --> D
  W --> E
  W --> M
  W --> X
```

`core/preview.cpp` 直接包含 `unreal/.../TsubuNovaSpatial.h` 和 `unity/TsubuNovaOptics.cginc`；`scripts/spatial.mjs` 把 `core/*.inc` 展开成 C++ 与 C# 两个宿主版本，`scripts/build.mjs` 再把同一份 C++ 编译为 `web/tsubunova.wasm` 与 `web/tsubunova-hd.wasm`。高清版本用于高质量体积烟雾等更重的路径，MCP 会根据工程是否含体积层与画质选择对应文件。

==内核不接触 DOM 或文件系统，才能同时服务浏览器与 Node==；一旦把画布或路径塞进模拟层，无头预览就只能另写一套实现。

| 用法 | 触发条件 | 输入 | 可观察输出或副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 浏览器逐帧播放 | 编辑器请求一帧 | 工程、相机、时间、LOD 距离 | 顶点数组、批次区间、气体数组 | 字段非法或缓冲区超限时抛出错误 |
| MCP 单帧预览 | `tsubunova_preview` | 工程 ID、时间、尺寸、相机 | PNG 字节与 `retained` 计数 | 时间越界、尺寸不在枚举、LOD 距离非法均拒绝 |
| 视角与质量检查 | `checkAngles`、`inspect` | 工程与采样视图 | 像素、覆盖率、能量、方向警告 | 渲染预算超限可返回 `viewCheck.error` |
| 导出烘焙 | `bakeVolume`、`rockOBJ` | 工程、体积层或岩石层 | `.bytes` 体积缓存、`.obj` 网格 | 预算不足或内核返回空指针时失败 |

`mcp/preview.mjs` 的 `preview` 是“无浏览器预览”最短的证据链：它只依赖 Node 的文件读取、WASM 实例与 CPU 参考渲染器，没有 DOM 或画布。下面是节选，注释为讲解补充。

```js
export async function preview(p, { time = Math.min(.65, p.duration / 2), size = 512,
  yaw = 26.36, pitch = 15.47, zoom = 1, distance = 0 } = {}) {
  if (!Number.isFinite(distance) || distance < 0 || distance > 1000) throw Error('Invalid LOD distance');
  if (time < 0 || time > p.duration) throw Error('time must be between 0 and ' + p.duration + ' seconds.');
  if (![256, 384, 512, 768, 720, 1080].includes(size)) throw Error('Invalid preview size');
  const core = await getSimulation(p); // 根据体积层与画质选择普通或高清 WASM
  const width = size === 720 || size === 1080 ? size * 16 / 9 : size;
  const cam = camera({ yaw: yaw * Math.PI / 180, pitch: pitch * Math.PI / 180, zoom, ortho: false }, p, width, size);
  core.set(p);
  cam.distance = distance;
  const frame = core.frame(p.seed, time, cam);
  return { time, size, width, retained: core.lodCount(distance),
    image: png(width, size, referenceFrame(frame, cam, size, width, core)) };
}
```

注意这里的 `core.set` 与 `core.frame` 是同步的，但 `getSimulation` 会异步读取并编译 WASM 文件；同一进程内不同请求通过“每次使用前重新 `set`”来隔离状态。对 CPU 路径而言，这个隔离尤其重要，因为 `core` 的内存缓冲区会被下一次 `frame` 直接复用。

**设计与实践**
- **核心设计**：用固定 ABI 的 WASM 导出把模拟与渲染解耦，浏览器、Node 和导出烘焙共同消费同一结果。
- **必须保持的不变量**：顶点布局、导出函数和变异入口必须在所有宿主间一致；每个消费者在使用前重新绑定工程。
- **可迁移实践**：当同一计算需要同时服务前端与后端时，优先抽出无 I/O 的纯计算内核并用 WASM 或原生模块复用；代价是构建链更复杂、调试需要跨语言符号。更简单的替代是只维护浏览器实现，再用截图服务做导出，但会引入环境和版本漂移。最小契约是“内核不接触 DOM/文件、输入可完全由 JSON 表达、输出可被两种渲染器消费”。用一个只含 3 个粒子的工程在 Node 与浏览器各渲染一帧，比较顶点数量与帧哈希，预期一致。
- **边界测试**：把 LOD 距离从 0 调到 1000，检查 `retained` 单调下降且不会超过授权粒子数；在含体积层的工程上强制选择普通与高清 WASM，确认两者都返回可解析 PNG。

#### 组件 A3：双后端渲染与质量审查

**用途与边界**：把内核输出变成可观察图像；浏览器优先走 WebGL2，失败时回退到 CPU 参考渲染；MCP 与质量检查始终走 CPU 参考渲染，获得可重复的像素指标。它不修改工程，也不决定导出目标。

读图时把“每帧请求”看成编辑器的一个 tick：有 GPU 时先走 GPU，上下文丢失后的下一帧回到 CPU；质量检查则独立使用 CPU 路径，避免受显卡驱动影响。

```mermaid
flowchart TD
  accTitle: 浏览器帧在 GPU 与 CPU 回退之间的路径
  A([每帧请求]):::entry --> B{WebGL 可用}:::core
  B -->|是| C[GPU 绘制]:::core
  B -->|否| F[CPU 参考渲染]:::async
  C --> D([显示帧]):::ok
  C -->|下帧回退| F
  F --> D
```

`createRenderer` 把 WebGL 画布放在一个独立离屏 `canvas` 上，再复制到页面的 2D 画布；这样即使 GPU 上下文丢失，指针事件绑定的 DOM 画布仍然存在。每帧都会检查 `gl.isContextLost()`，为真时直接走 `referenceFrame`，并按长边 400 像素限制回退分辨率，避免 CPU 在超宽屏上被拖垮。体积层还会尝试 WebGPU 求解器，失败时回退到 portable volume。下面的节选保留了这个分支。

```js
const render = (data, cam, w, h, grid) => {
  if (volumetric(cam) && !cam.field) cam.field = portableField(cam, core);
  if (draw && !gl.isContextLost()) {
    if (!cam.batches) filterLights(data, cam, h);
    draw(data, cam, w, h, grid);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    ctx.drawImage(surface, 0, 0); // 只复制结果，DOM 画布不承载 GL 上下文
    return;
  }
  // 上下文可能在采样后丢失：重新生成帧，避免继续画过期顶点。
  if (cam.batches) data = core.frame(cam.seed, cam.time, cam);
  const scale = full ? 1 : Math.min(1, 400 / Math.max(w, h)); // 限制 CPU 回退的像素量
  w = Math.max(64, Math.round(w * scale));
  h = Math.max(64, Math.round(h * scale));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const rgb = referenceFrame(data, cam, h, w, core, true);
  ctx.putImageData(new ImageData(rgb, w, h), 0, 0);
};
```

质量审查不判断“好不好看”，而是用参考渲染器测几个可重复的信号：与已知背景板的对比能量、覆盖率、边缘亮度、白色过曝、循环接缝和图层起止时间。读图时先看抽样时刻，再看六向渲染如何压成保留率与警告；`checkAngles` 是快速版，`inspectSweep` 会把六个时刻各渲染六个方向。

```mermaid
flowchart TD
  accTitle: 质量检查如何压缩成有限次渲染
  A([已校验工程]):::entry --> B[[抽样关键时间]]:::core
  B --> C[渲染多向视图]:::async
  C --> D{最弱与最强能量}:::core
  D -->|差距过大| E[记录方向或平面警告]:::warn
  D -->|可以接受| F[返回保留率]:::ok
  E --> G([问题时间与图层索引]):::warn
```

`lib/sample-plan.mjs` 用一个小型动态规划在候选时间点中选出 6 个，让每个启用图层的 12%–82% 活跃窗口至少被一次采样覆盖；`checkAngles` 先取最强样本时刻，再在六向视图里比较“最弱方向能量 / 最强方向能量”，低于阈值就标记平面或方向性缺陷。`inspectSweep` 则输出 6×6 接触表，并附加白色过曝、裁切、空画面与成本警告。它们都依赖 `capture` 的基本约束：宽度在 128–512 之间、一次最多 12 个视图、每个视图之间让出事件循环。

`lib/quality.mjs` 的 `capture` 节选如下。注释为讲解补充，省略了视图范围检查与返回字段的细节。

```js
export async function capture(p, views, w = 320, signal, measure = false) {
  validate(p);
  const h = Math.round(w * 9 / 16), core = await getSimulation(p), out = [];
  for (const v of views) {
    signal?.throwIfAborted();
    const cam = camera({ yaw: v.yaw * Math.PI / 180, pitch: v.pitch * Math.PI / 180, zoom: v.zoom, ortho: false }, p, w, h);
    if (measure) cam.draw = counters(cam, w, h);
    // 每次让出事件循环后重新绑定，防止另一个请求覆盖当前内核状态。
    core.set(p);
    const frame = core.frame(p.seed, v.time, cam);
    const rgb = referenceFrame(frame, cam, h, w, core, true);
    out.push({ rgb, draw: cam.draw, info: { ...v, ...metrics(rgb, w, h) } });
    await yieldTask();
  }
  return out;
}
```

质量结果只是启发式，不是语义证明。`material` 和 `mcp/README` 也明确提醒：警告用于提示平面、过曝或裁切的风险，最终仍要由人看运动、轮廓和时序；`directional: true` 可以跳过“方向性”警告，但不能跳过裁切与过曝。

==显示可以依赖 GPU，测量必须依赖参考渲染==；否则同一工程在有无显卡的机器上会得到不同的质量结论。

**设计与实践**
- **核心设计**：将“显示”与“测量”分开：显示优先 GPU，测量始终使用 CPU 参考渲染，从而让质量报告可重复、可在 Node 中生成。
- **必须保持的不变量**：回退路径必须能读取 GPU 路径同一份内核输出；`capture` 在每次异步让出后重新绑定工程，不能让并发请求共享未定义状态。
- **可迁移实践**：给渲染系统保留一个无 GPU 的参考实现，并用它做截图回归与质量门槛；代价是 CPU 版本更慢、只适合小图或抽样。更简单的替代是只截图浏览器，但会把 CI 绑定到显卡和浏览器版本。最小契约是“同一帧输入可由参考渲染器独立输出像素、参考渲染器有明确字节预算、质量指标可解释”。用一个故意把着色器表面设为 `plane` 的工程调用 `checkAngles`，预期返回 `flat` 或 `billboard` 警告并指出平面图层索引。
- **边界测试**：在创建 GPU 上下文后主动丢失上下文，下一帧应仍输出图像且无未捕获异常；把视图宽度设为 513 或一次传入 13 个视图，应被拒绝。

**子系统 A 的设计与实践**：三个组件分工明确——A1 决定“能不能做、何时开始”，A2 决定“几何与颜色是什么”，A3 决定“看起来怎样、哪里可能有问题”。共同保证的是两端看到同一套时间与几何：时间只在编辑期解一次，几何只在 WASM 内核里算一次，GPU 与 CPU 只是消费者。

::principle[把唯一的工程语义放在适配层之下，让每个渲染器和导出器只读同一份解析结果]

| 维度 | 结论 |
| --- | --- |
| 适用条件 | 同一计算结果需要多端复现，且希望在无 GPU 环境里验证 |
| 代价 | 要维护 CPU 参考路径、固定 ABI 与生成代码；新增字段需同步多个消费者 |
| 更简单替代 | 只维护浏览器实现，用截图服务做回归；实现少，但 CI 依赖显卡与浏览器版本 |
| 共同不变量 | 工程先校验；时间图无环；内核输出与渲染器解耦；测量不依赖 GPU |
| 取舍与理念 | 用受限的固定 ABI 换跨端一致性；用 CPU 参考渲染换可测性；用预算换本地可预测性 |
| 最小契约 | 工程先校验；时间图无环；内核无 I/O；参考渲染器有像素与预算上限 |
| 边界测试 | 同一工程在浏览器与 Node 各渲染一帧，比对尺寸、时间、粒子保留数；平面层触发警告 |
| 不适用条件 | 需要任意着色器、动画曲线或动态脚本时，当前受限内核与着色器子集不适用 |

::success[同一工程在浏览器与 Node 各渲染一帧，尺寸、时间和粒子保留数一致，即验证了跨端契约]

### 子系统 B：修订与交付

这一层负责把内存中的工程变成可追溯的文件，并把多个工程编译成游戏引擎能直接使用的包。它的核心约束主要是不覆盖、可复现、可增量，而不只是算得快。

#### 组件 B1：不可变修订工作区

**用途与边界**：读写 `output/mcp` 下的工程快照与导出文件，给每个工程分配内容寻址 ID，提供列表、读取、导出打包、卡片、flipbook、声音等操作。它不解释图层语义，也不决定导出模板；这些交给领域模块和导出器。

读图时先看 `save` 的发布路径：校验与序列化在写文件之前，临时文件与目标文件之间用“不覆盖”的原子操作连接；目标已存在时，只有字节完全相同才复用 ID。

```mermaid
flowchart TD
  accTitle: 保存修订时如何避免覆盖已有文件
  A([save 工程]):::entry --> B[校验并计算修订号]:::core
  B --> C[(写入临时文件)]:::store
  C --> D{目标已存在}:::core
  D -->|否| E([发布完成]):::ok
  D -->|是| F[逐字节比对]:::warn
  F -->|相同| G([复用同一修订]):::ok
  F -->|不同| H([拒绝覆盖]):::danger
```

修订号是 `sha256(serializeProject(p))` 的前 20 个十六进制字符，加上 `fx-` 前缀；读取时重新解析并重新计算，内容不匹配就报错。`publish` 在 POSIX 上先写临时文件，再用 `linkSync` 尝试发布，目标已存在时得到 `EEXIST` 并比较字节；Windows 上硬链接不可用时退化为 PowerShell/`File.Move`，并串行化回退操作，防止大量并发请求无界启动子进程。路径中的 ID 只来自计算，不来自用户输入。

==发布绝不覆盖不同字节，读取必须重算内容哈希==；前者防并发写入互相踩踏，后者防磁盘内容被替换后仍被当成原修订。

| 输入或状态 | 预期行为 | 对应源码 |
| --- | --- | --- |
| 同一工程连续保存两次 | 得到同一个 `fx-…` ID，第二次视为幂等成功 | `workspace.save` 与 `publish` 的字节比对 |
| 同一路径被不同字节占用 | 抛出“A different file already occupies this id”，不修改原文件 | `publish` 的 `EEXIST` 分支 |
| 目标路径是符号链接 | `lstatSync` 检查失败，拒绝将其当作普通文件 | `publish` 与 `read` 中的 `lstatSync` |
| 读取时文件被替换 | 重新解析后哈希不匹配，报“revision content changed” | `workspace.read` 的 `revision(project) !== id` |
| 工程超过 64 KiB 或字段非法 | 在 `validate` 阶段失败，不产生文件 | `workspace.save` 与 `validate` |

`lib/workspace.mjs` 的 `save` 与 `read` 节选如下。注释为讲解补充，省略了 Windows 路径解析与文件大小判断。

```js
const revision = p => 'fx-' + hash(serializeProject(p)).slice(0, 20);

async function save(p) {
  validate(p); // 未通过校验的工程不会进入文件系统
  const id = revision(p);
  prepare(projects);
  const path = join(projects, id + '.tsubunova.json');
  await publish(path, Buffer.from(serializeProject(p)));
  return { ...summary(id, p), path };
}

function read(id) {
  // 省略：预设分支、ID 正则、目录存在性与 64 KiB 上限检查
  const path = join(projects, id + '.tsubunova.json');
  const project = parseProject(readFileSync(path, 'utf8'));
  if (revision(project) !== id)
    throw Error('TsubuNova revision content changed: ' + id + '. Import as a new revision.');
  return project;
}
```

这里的 20 位十六进制前缀约 80 位，足够作为本机文件名和工具参数中的短 ID，但它不是签名。写入时的逐字节比较和读取时的重新哈希，防的是误覆盖与磁盘内容变化；如果攻击者拥有目录写权限并能构造同前缀内容，不能把它当作密码学完整性边界。真正需要防篡改时，应保存完整 SHA-256 或使用签名清单。

**设计与实践**
- **核心设计**：内容寻址 + 不覆盖发布，让重复保存幂等、旧版本只读、并发写入有确定结果。
- **必须保持的不变量**：路径只由工作区从 ID 推导；发布操作绝不覆盖不同字节；读取必须重算哈希。
- **可迁移实践**：把不可变快照放进内容寻址目录，用“临时文件 + 不覆盖发布 + 相同内容接受”替代文件锁；代价是每个版本都存整份快照，重复内容才自然去重。更简单的替代是用单调递增文件名加锁，但并发客户端会争用锁，也需要额外的崩溃恢复。最小契约是“ID 由内容决定、发布失败不损坏旧文件、读取可验证内容”。用两个并发客户端同时保存同一工程，预期二者返回同一 ID 且文件字节一致；再篡改文件内容，预期读取失败。
- **边界测试**：在 Windows 风格的无硬链接分支下重复保存，检查目录中没有遗留 `.tmp`；用符号链接替换目标文件，确认拒绝。

#### 组件 B2：导出流水线与增量清单

**用途与边界**：把一组修订转换为 Unreal、Unity、Godot 或 flipbook 产物，负责分配稳定游戏 ID、生成引擎侧数据与模板、按内容复用烘焙结果、写出 ZIP 和 manifest。它不启动引擎，也不把 ZIP 安装到用户工程。

读图时先看 `previousManifestId` 分支：首次导出分配 ID，更新导出必须沿用旧 ID 与顺序；资产生成之后，缓存与清单决定最终 ZIP 中保留哪些文件。

```mermaid
flowchart TD
  accTitle: 首次导出与增量更新如何共享生成管线
  A([IDs 与引擎]):::entry --> B{已有 manifest}:::core
  B -->|首次| C[分配 effectId]:::core
  B -->|更新| D[沿用旧 ID 与顺序]:::core
  C --> E[生成引擎库与资产]:::async
  D --> E
  E --> F[(缓存派生资产)]:::store
  F --> G[写入清单与变更]:::store
  G --> H([输出 ZIP 与清单]):::ok
```

`lib/export-manifest.mjs` 的 `planUpdate` 会校验上一份 manifest 的格式、引擎、pipeline、ID 唯一性和文件名白名单；更新时要求旧 manifest 的所有 `effectId` 都还在，新效果追加到末尾，顺序变化只影响列表但不改变身份。`finishExport` 计算每个文件的 SHA-256，与上一份 manifest 比较，得到 `changed` 与 `retired`；`changesOnly` 会把未变文件从 ZIP 中删除，再写入一个带基线哈希的 `TsubuNova.changes.json`。

==游戏 ID 一旦发布就保持稳定，manifest 让每次增量都可审计==；仅按导出顺序重新编号会让已接入的游戏对象在下次更新时全部错位。

| 目标 | 产物与运行时 | 关键约束 |
| --- | --- | --- |
| Unreal Engine 5.8 | C++ 插件、生成的数据表、材质与安装说明 | 需要可编译 C++ 的工程；体积缓存缺失时回退到粒子 |
| Unity 6 | C# 运行时、Built-in/URP/HDRP 着色器、`Resources` 资源 | `pipeline` 必须与工程一致；重导会替换整个 `TsubuNovaLibrary.cs` |
| Godot 4.8 .NET | 可复用场景、空间着色器、C# 脚本与烘焙资源 | 需要 .NET 10 SDK；体积缓存缺失时回退到粒子 |
| Flipbook | 透明 PNG 图集、帧时间 JSON、工程 JSON | 固定视角，不包含相机与运行时交互 |
| 声音与音频包 | 48 kHz WAV、`TsubuNova.audio.json` 与 credits | MCP 只能混内置声音；链接录音在编辑器导出 |

`lib/export.mjs` 的 `exportPackage` 通过分支选择目标运行时，并把生成的库文件、模板、烘焙和网格放入同一个 `Map`。它只使用已通过 `validate` 的工程，并把 `effectId`、事件 ID 等用户文本编码成字符码数组，而不是拼接成 C++/C# 标识符。下面的节选保留三个引擎分支与网格烘焙。

```js
if (engine === 'unreal') {
  const header = library(projects); // 生成 C++ 数据表与效果查找函数
  // 省略：复制插件模板并替换材质名
  data.set('TsubuNova/Source/TsubuNova/Private/TsubuNovaLibrary.h', Buffer.from(header));
} else if (engine === 'unity') {
  data.set('Assets/TsubuNova/TsubuNovaLibrary.cs', Buffer.from(unityLibrary(projects)));
  // 省略：按 pipeline 复制 C# 运行时与着色器
} else if (engine === 'godot') {
  godotEntries(data, projects, programs, memo, audio);
}

// 岩石网格按工程与图层生成，memo 只缓存验证过的派生结果。
projects.forEach((p, i) => p.layers.forEach((l, j) => {
  if (l.motion !== 'rock' || !l.enabled) return;
  const make = () => { meshKernel ??= createKernel(new WebAssembly.Module(readFileSync(new URL('../web/tsubunova.wasm', import.meta.url)))); return Buffer.from(rockOBJ(meshKernel, p, j)); };
  data.set('Meshes/' + i + '-Rock-' + j + '.obj', memo ? memo.get(meshKey(p, j), make) : make());
}));
```

```mermaid
flowchart TD
  accTitle: 可审计清单如何生成和复用
  N0["finishExport"]
  N1["manifest"]
  N2["manifestId"]
  N3["当前引擎与 pipeline"]
  N4["旧清单"]
  N5["旧文件路径"]
  N0 -->|"写入最终文件哈希"| N1
  N1 -->|"按内容再算"| N2
  N1 -->|"下次更新成为旧清单"| N4
  N3 -->|"匹配才接受"| N4
  N4 -->|"只用于比较"| N5
```

清单是“可审计”这一点常被低估：`finishExport` 会把每个最终文件的哈希写进 manifest，并用 manifest 内容再算一个 `manifestId`。下次更新时只接受与当前引擎、pipeline 匹配的旧清单，旧文件路径只用于比较，不会被打开、解压或删除。下面的节选显示了 changed/retired 与 patch ZIP 的生成方式。

```js
export function finishExport(files, { order, effects, engine, pipeline, base, changesOnly, levels }) {
  const hashes = Object.fromEntries([...files].map(([path, bytes]) => [path, digest(bytes)]));
  const manifest = { format, version, engine, pipeline, effects, files: hashes };
  const bytes = encode(manifest);
  if (bytes.length > maxManifest) bad();
  const changed = Object.keys(hashes).filter(k => hashes[k] !== base?.files[k]);
  const retired = Object.keys(base?.files ?? {}).filter(k => !Object.hasOwn(hashes, k));
  // 省略：retired 白名单检查
  if (changesOnly) {
    for (const k of files.keys()) if (base.files[k] === hashes[k]) files.delete(k);
    files.set('TsubuNova.changes.json', encode({ base: digest(encode(base)), ...summary }));
  }
  files.set(manifestName, bytes);
  return { files, order, manifest, summary, ...(levels ? { levels } : {}) };
}
```

```mermaid
flowchart TD
  accTitle: 缓存键如何按结果字段划分
  N0["导出缓存"]
  N1["体积场"]
  N2["名称、分组、锁定和音效"]
  N3["网格键"]
  N4["种子、图层位置与模拟字段"]
  N5["光学键"]
  N6["源文件、程序列表和目标语言"]
  N0 -->|"按结果字段做键"| N1
  N1 -->|"忽略"| N2
  N0 -->|"按结果字段做键"| N3
  N3 -->|"包含"| N4
  N0 -->|"按结果字段做键"| N5
  N5 -->|"包含"| N6
```

导出缓存按“会影响结果的字段”做键：体积场忽略名称、分组、锁定和音效；网格键包含种子、图层位置与模拟字段；光学键包含源文件、程序列表和目标语言。这个划分来自 `lib/export-memo.mjs`，属于可迁移的缓存设计：不要用整个 JSON 作为缓存键，否则改一个图层名就会让烘焙失效；也要把确实影响输出的字段全部纳入，否则会错误复用。

**设计与实践**
- **核心设计**：导出是“身份规划 + 资产生成 + 清单比较”的组合，生成器与导出器解耦，增量由内容哈希而不是时间戳决定。
- **必须保持的不变量**：游戏 ID 一旦发布就稳定；更新不得丢失旧 ID；manifest 本身有摘要；未变文件不被重新打包。
- **可迁移实践**：给多目标构建系统加一层稳定 ID 与内容清单，让构建器输出 `changed/retired`，而不是让用户自己 diff ZIP；代价是要维护基线清单和退役文件策略。更简单的替代是每次全量导出，但增量分发和回滚审计会变差。最小契约是“ID 不可变、manifest 可验证、patch 只包含变更与完整清单”。用同一 revision 连续导出两次并对比第二次的 `changed`，预期为空；再删除一个效果更新，预期旧 ID 的缺失被拒绝。
- **边界测试**：将旧 manifest 的 engine 或 pipeline 改掉，更新必须失败；使用 `allLevels` 展开五档时，确认它们各有独立 `effectId`，且不会在修订列表中产生额外快照。

**子系统 B 的设计与实践**：修订工作区保存“作者输入”，导出流水线生成“运行产物”，两者都使用内容哈希，但语义不同：前者是快照 ID，后者是构建清单。它们共同保证旧内容可继续读取、新导出可增量合并、不同客户端的同一操作得到同一结果。

| 维度 | 结论 |
| --- | --- |
| 分工 | B1 负责不可变输入与文件发布，B2 负责身份规划、代码生成与清单 |
| 适用条件 | 本地或单团队协作，需要旧版本可读、反复导出和增量分发 |
| 代价 | 每个版本整份保存；manifest 与退役文件需要保留策略 |
| 更简单替代 | 时间戳文件加全量重导；容易实现，但没有幂等、冲突保护和增量审计 |
| 共同保证 | 内容哈希可验证；用户文本不进入路径；ID 稳定；失败不破坏旧文件 |
| 取舍与理念 | 快照整份保存换读取简单；按字段缓存换正确性；清单显式记录退役文件，避免隐式删除 |
| 最小契约 | 内容决定 ID；发布不覆盖不同字节；读取重算哈希；manifest 可验证 |
| 边界测试 | 并发保存、文件篡改、清单引擎不匹配、重复导出四类用例必须分别有确定结果 |

### 子系统 C：接入

接入层只做协议翻译：把 MCP 的工具调用或 HTTP 请求变成领域用例，并把领域异常翻译为协议可识别的错误。它不实现时间、渲染或导出算法。

#### 组件 C1：MCP 与 HTTP 适配器

**用途与边界**：MCP 通过 stdio 暴露 31 个工具和两个资源；HTTP 服务为浏览器提供静态资源与同源 API。两者各自创建指向同一目录的 `workspace`，共享同一套领域函数，但 MCP 进程不依赖浏览器，HTTP 也不要求 MCP 客户端存在。

读图时看两条协议入口如何只做参数校验与错误映射，然后落到同一个修订与导出用例上；协议细节被挡在领域函数之外。

```mermaid
flowchart TD
  accTitle: MCP 与 HTTP 两条入口如何共享领域用例
  A([MCP stdio]):::entry --> C[工具注册与参数校验]:::core
  B([本机 HTTP]):::entry --> D[路由与同源检查]:::core
  C --> E[修订 预览 导出用例]:::core
  D --> E
  E --> F[(修订与导出目录)]:::store
```

MCP 侧的 `tool` 包装器统一把领域异常转成 `{ isError: true }` 的工具结果，把成功结果同时写入 `structuredContent` 和文本内容；带图片的工具额外追加一个 PNG 内容块。这个约定与 MCP 规范中“协议错误”和“工具执行错误”的区分一致：未知工具走 JSON-RPC 错误，业务失败走工具结果内的 `isError`。HTTP 侧则检查 `Host` 必须为 `127.0.0.1:端口`，要求 `Origin` 同源、`Content-Type` 为 JSON，并设置 CSP；它不是通用 API 网关。stdio 只保留 JSON-RPC 消息，日志走 `stderr`。

==协议适配层只负责翻译参数与错误，不承载业务规则==；把校验写进每个工具，会让 MCP 与 HTTP 两条入口很快出现行为偏差。

`mcp/server.mjs` 的工具包装器节选如下。注释为讲解补充；`annotations` 是给客户端的提示，不代替服务端校验。

```js
function tool(name, title, description, inputSchema, readOnly, handler) {
  server.registerTool('tsubunova_' + name, {
    title, description, inputSchema: fromJsonSchema(inputSchema),
    annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async args => {
    try {
      const data = await handler(args);
      return data.image ? result(data.meta, data.image) : result(data);
    } catch (error) {
      // 领域失败作为工具执行错误返回，保持 JSON-RPC 会话仍然可用。
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  });
}
```

`result` 同时返回文本 JSON 与 `structuredContent`，带图工具再追加 base64 PNG，不写入磁盘。stdio 规范要求 stdout 只有合法协议消息，所以日志全部走 stderr，适用于 Claude Desktop、Codex 等客户端。

| 入口 | 传输与边界 | 能做什么 | 不能做什么 |
| --- | --- | --- | --- |
| MCP stdio | 由客户端启动的本地子进程，stdout 为 JSON-RPC | 创建、编辑、预览、质量检查、导出、部分声音与卡片 | 依赖浏览器界面、链接本地 WAV、访问任意路径、调用生成服务 |
| 本机 HTTP | 仅 `127.0.0.1`，同源 JSON 与静态资源 | 浏览器编辑、保存到浏览器存储、调用本地 API 与导出 worker | 暴露给公网、跨源嵌入、作为多用户服务 |
| 静态 demo | 无服务端，打包后的 JS/WASM 与示例 | 浏览、编辑、浏览器内保存与导出部分格式 | 引擎包、MCP、依赖 `/api/` 的功能 |

**设计与实践**
- **核心设计**：协议适配层不承载业务规则，只做参数形状、错误映射和边界检查；MCP 与 HTTP 共享同一套领域函数。
- **必须保持的不变量**：stdout 不被日志污染；所有输入先经过 schema；业务错误不终止 JSON-RPC 会话；HTTP 只接受本机同源请求。
- **可迁移实践**：给 Agent 暴露工具时，把“协议错误”和“业务失败”分层，并让所有工具共用成功的结构化返回与失败包装；代价是需要为每个工具维护输入 schema 和错误映射。更简单的替代是单个 `exec` 工具，但会把校验、权限和可观测性都推给调用方。最小契约是“工具参数受 schema 约束、失败可被模型识别、同一次调用可序列化为文本与结构化结果”。用一个不存在的修订 ID 调用 `tsubunova_get`，预期得到 `isError` 且会话继续可用。
- **边界测试**：用非本机 `Host` 或跨源 `Origin` 向 `/api/mcp` 发 POST，预期 403；向 stdio 服务写入非法参数，确认错误经过工具结果返回而不是让进程崩溃。

**子系统 C 的设计与实践**：接入层是“薄壳”，但它承担两个关键边界：MCP 的 stdio 协议边界和 HTTP 的本机同源边界。二者共同保证 Agent 与浏览器不会绕过领域校验，也不会因为一条错误日志或一个越权路径而破坏会话。

| 维度 | 结论 |
| --- | --- |
| 分工 | MCP 负责工具发现与调用；HTTP 负责静态资源、编辑 API 与导出任务；两者共享用例 |
| 适用条件 | 同一领域能力需要同时服务 Agent 与浏览器，且允许本机进程边界 |
| 代价 | 每个工具维护输入 schema 与错误映射；协议适配代码随工具数增长 |
| 更简单替代 | 暴露单个 CLI 或 `exec` 工具；实现最快，但校验、权限和可观测性都推给调用方 |
| 共同保证 | 参数校验、错误分类、本机边界、协议输出干净 |
| 取舍与理念 | 本地优先与最小攻击面优先；不提供远程鉴权和多用户会话 |
| 最小契约 | stdout 只有协议消息；输入先校验；业务失败不终止会话；HTTP 只接受本机同源 |
| 边界测试 | 非本机 Host/Origin 返回 403；未知工具走协议错误；业务错误返回 isError 且会话继续可用 |

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 成功路径经过哪些提交点
  N0["Blue Vortex"]
  N1["编辑并保存"]
  N2["预览"]
  N3["导出 Unity"]
  N4["修订写入"]
  N5["ZIP 与 manifest 写入"]
  N0 -->|"用例开始"| N1
  N1 -->|"保存后预览"| N2
  N2 -->|"预览后导出"| N3
  N1 -->|"首个持久化点"| N4
  N3 -->|"第二个持久化点"| N5
```

继续用 Blue Vortex 这个用例：先编辑并保存，再预览，最后导出 Unity。下面的时序图只画成功路径，不省略状态提交点：**修订写入是第一个持久化点，ZIP 与 manifest 写入是第二个**。

读图时把每条 `->>` 看成同步等待，把 `-->>` 看成返回；MCP 路径中的导出在服务进程内完成，HTTP 路径则由 `exportSession` 的 worker 线程承担。

```mermaid
sequenceDiagram
  accTitle: 从 MCP 编辑到 Unity 导出的成功链路
  participant C as MCP 客户端
  participant S as MCP 服务
  participant W as 修订工作区
  participant P as 语义与时间图
  participant K as WASM 内核
  participant R as 参考渲染器
  participant X as 导出编排器
  C->>S: tools/call edit
  S->>W: read solar-vortex
  W-->>S: 已校验工程
  S->>P: editProject 与 validate
  P-->>S: 新工程
  S->>W: save 新修订
  W-->>S: fx 修订号
  S->>K: set 与 frame
  K-->>R: 顶点缓冲
  R-->>S: 像素与保留率
  S-->>C: 修订号与视角检查
  C->>S: tools/call preview
  S->>K: set 与 frame
  K-->>S: 顶点与相机
  S-->>C: PNG
  C->>S: tools/call export_unity
  S->>X: planExport 与 exportPackage
  X->>K: 烘焙气体与网格
  X-->>S: ZIP 与 manifest
  S-->>C: 路径 摘要 与 manifestId
```

第一次 `save` 发生在视角检查之前，`saveWithCheck` 先拿到修订 ID，再调用 `checkAngles`；因此即使检查抛出错误，修订也已经成功落盘。第二次持久化是导出，`workspace.exportFor` 先写 ZIP，再写 `export-…manifest.json`；manifest 的 `manifestId` 由 manifest 字节本身计算，后续更新只接受工作区里可验证的 manifest ID。预览不产生任何持久化状态，也不改变 `solar-vortex`。

==修订先落盘，视角检查失败只作为附带信息返回==；这样一次渲染预算超时不会迫使客户端重做已经成功的编辑。

`mcp/server.mjs` 的 `saveWithCheck` 把“保存成功”和“视角检查成功”分成两个结果，下面的节选保留了错误恢复的关键分支。

```js
async function saveWithCheck(store, project) {
  const status = castStatus(project);
  const revision = { ...await store.save(project), ...(status ? { castStatus: status } : {}) };
  // 检查失败不能掩盖已保存的修订号；客户端仍可继续预览或导出。
  try { return { ...revision, viewCheck: await checkAngles(project) }; }
  catch (error) { return { ...revision, viewCheck: { error: error.message } }; }
}
```

视角检查失败时，保存结果不会被丢弃。下面的时序图对应 `saveWithCheck` 中 `try/catch` 的恢复分支：错误被折叠进 `viewCheck.error`，客户端仍拿到可用于预览和导出的修订号。

```mermaid
sequenceDiagram
  accTitle: 视角检查失败时修订仍然可用
  participant C as MCP 客户端
  participant S as MCP 服务
  participant W as 修订工作区
  participant Q as 视角检查
  C->>S: tools/call edit
  S->>W: save 新修订
  W-->>S: fx 修订号
  S->>Q: checkAngles
  Q-->>S: 抛出渲染错误
  S-->>C: 修订号与 viewCheck.error
  C->>S: tools/call preview
  S->>W: read 修订号
  S-->>C: PNG
```

| 阶段 | 状态提交点 | 失败后的责任方 | 可观察结果 |
| --- | --- | --- | --- |
| 读取与编辑 | 无，纯内存 | 调用方修正输入；服务返回校验错误 | 原修订保持不变 |
| 保存修订 | `projects/fx-….tsubunova.json` 原子发布 | 工作区拒绝覆盖并保留旧文件 | MCP 返回新 ID 或冲突错误 |
| 视角检查 | 无，只生成临时像素与指标 | 服务把错误放入 `viewCheck.error` | 修订仍可继续预览和导出 |
| 预览 | 无，只返回 PNG | 调用方调整时间、尺寸或 LOD | 不产生文件 |
| 导出 | ZIP 文件与 manifest 文件 | 导出器拒绝不匹配的基线，保留旧导出 | 返回路径、SHA-256 与 `manifestId` |

```mermaid
flowchart TD
  accTitle: 两条路径如何保存并导出工程
  N0["浏览器"]
  N1["浏览器存储"]
  N2["JSON 下载"]
  N3["HTTP worker"]
  N4["MCP 服务"]
  N5["output/mcp"]
  N6["exportPackage"]
  N7["共享校验 时间图 内核 导出器"]
  N0 -->|"写入工程"| N1
  N0 -->|"下载 JSON"| N2
  N0 -->|"发起导出"| N3
  N4 -->|"保存工程"| N5
  N4 -->|"直接调用"| N6
  N3 -->|"使用导出器"| N7
  N4 -->|"共享校验与内核"| N7
```

这条链路也说明了 MCP 路径与浏览器路径的差异：浏览器把工程写入 `localStorage`/`sessionStorage` 或下载 JSON，MCP 把工程保存到 `output/mcp`；浏览器导出走 HTTP 的 worker，MCP 导出直接在服务进程调用 `exportPackage`。两者共享校验、时间图、内核与导出器，但不共享存储位置。

## 关键机制与设计取舍

下面四个机制是项目最值得迁移的部分。它们分别对应时间语义、跨端执行、代码安全与状态身份；每个机制都只保留最能体现取舍的片段，不再重复前文的完整组件说明。

### 机制：时间图把编辑期求值变成唯一入口

读图时关注建立触发关系的两条拒绝路径：`follow` 只允许空间层成对，`timeline` 发现环就拒绝；通过后才进入保存。

```mermaid
flowchart TD
  accTitle: 建立触发边时如何拒绝非法关系
  A([设定 trigger]):::entry --> B{事件为 follow}:::core
  B -->|是| C{双方都是空间层}:::core
  B -->|否| D[写入触发字段]:::core
  C -->|否| X([拒绝]):::danger
  C -->|是| D
  D --> E[深度优先查环]:::core
  E -->|有环| X
  E -->|通过| F([保护锁定后保存]):::ok
```

`editLink` 不会维护一张独立的边表：它把 `trigger`、`event`、`cueAt`、`delay` 直接写到子层，随后调用 `protectLocked` 与 `validate`。换父层时 `delay` 归零，避免旧父层的相对时间被误带入新关系；解除链接时用 `detach` 把已解析的绝对 `delay` 写回图层，子层保持当前起点。`timeline` 负责在每次校验时检测环；`removeLayers` 在删除父层时也调用 `timeline` 取得旧时间，再对子层做冻结或重映射。

`web/timing.mjs` 的 `detach` 与 `removeLayers` 节选如下。注释为讲解补充。

```js
export function detach(l) {
  const { trigger, event, cueAt, obstacle, ...rest } = l;
  return { ...rest, delay: Math.min(30, l.delay ?? 0) }; // 冻结已解析的起点
}

export function removeLayers(layers, indices) {
  if (!indices.length) return layers;
  const removed = new Set(indices), actual = timeline(layers);
  const shift = i => i - indices.filter(j => j < i).length;
  return layers.flatMap((l, i) => {
    if (removed.has(i)) return [];
    if (!(l.trigger >= 0)) return [l];
    // 父层被删时冻结；仍存在的父层则重映射索引，保持边指向正确对象。
    return [removed.has(l.trigger) ? detach(actual[i]) : { ...l, trigger: shift(l.trigger) }];
  });
}
```

把触发关系存进图层字段，文件、MCP 与导出器就永远看到同一张图；复制图层时只需复制字段。代价是删除、重排、批量替换和 MCP 单次 `link` 都必须经过同一套校验。24 层让全量 DFS 足够轻；若扩展到数百层，应缓存被修改节点及其后代。

### 机制：固定 ABI 让模拟与渲染分家

读图时看一帧的两次转换：`set` 把工程翻译成内核字段与资源，`frame` 输出固定步长的顶点流；GPU 与 CPU 都读同一份顶点流，不再各自解释工程。

```mermaid
flowchart TD
  accTitle: 一帧如何从工程字段变成两种渲染结果
  A([工程与时间]):::entry --> B[set 写入工程字段]:::core
  B --> C[生成顶点与气体]:::core
  C --> D{消费端}:::core
  D -->|WebGL2| E[GPU 着色]:::async
  D -->|CPU回退| F[CPU 参考渲染]:::async
  E --> G([同一帧显示]):::ok
  F --> G
```

`web/project.mjs` 的 `fields` 把每个图层压成 `addLayer` 所需的一组标量：运动类型、样式、数量、颜色、长度、速度、寿命等；`createKernel.set` 依次写图层、路径、姿态、纹理、网格、灯光与曲线，最后调用 `frame` 拿到 `n * 10` 个 float。每个顶点恰好 10 个 float、40 字节，C++ 侧用 `static_assert` 固定；批处理区间、气泡数组也直接暴露 WASM 内存视图，由 JavaScript 侧排序或渲染。

`web/renderer.mjs` 的 `createKernel` 节选显示 `set` 如何把工程翻译为内核 ABI；`fields` 的细节在 `web/project.mjs`，这里只保留调用链。

```js
set(project, plan = shaderPlan([project])) {
  lod = project.lod;
  focus = project.focus;
  layout = castLayout(project);
  programs = plan.programs;
  shaders = programs.map(p => interpreter(p, core));
  core.clearLayers();
  for (const [index, l] of timeline(project.layers).entries()) {
    if (l.enabled && l.motion === 'volume' && l.shader)
      materials.push({ index, l, run: interpreter(plan.materials.get(l.shader), core) });
    core.addLayer(...fields(l, plan.slots.get(shaderKey(l)), project.look));
    if (l.travel) core.setTravel(...travelValues(l.travel));
    if (l.pose) core.setPose(...poseValues(l.pose));
    // 省略：纹理、网格、碰撞体、灯光、关键帧的写入
  }
  compact = !!core.canInstance?.();
}
```

**取舍**

- **收益**：GPU 与 CPU 共享同一顶点流，Node 侧无需浏览器。
- **代价**：每增加一个图层属性，都要同步修改 C++ 结构、`fields` 映射、WebGL 顶点布局和导出模板。
- **替代**：protobuf、FlatBuffers 或版本化二进制头可降低字段顺序耦合，但增加序列化与调试复杂度。
- **最小契约**：字段顺序有单一来源，长度有编译期断言，消费者在读取前校验版本。

==固定 ABI 是跨端一致性的成本中心==：它让 GPU、CPU、WASM 与引擎代码共享一份几何定义，也把所有字段变更都变成跨语言改动。

### 机制：受限着色器用编译器替代信任

读图时看输入字符串如何被解析成线性指令表：它没有循环、条件和函数定义，只有白名单运算；失败在预算检查处短路，通过后同时服务 GPU 代码生成与 CPU 解释。

```mermaid
flowchart TD
  accTitle: 受限着色器如何到达 GPU 与 CPU
  A([shader 源码]):::entry --> B[词法与白名单]:::core
  B --> C{长度与运算预算}:::core
  C -->|超限| X([拒绝]):::danger
  C -->|通过| D[/线性指令表/]:::core
  D --> E[生成着色器代码]:::async
  D --> F[JS 解释器]:::async
  E --> G([编辑器与引擎渲染]):::ok
  F --> G
```

`compileShader` 只接受由 `float`（兼容旧 `let`）声明的前缀与一个 `return vec4(...)`，输入限定为 `x/y/z/t/red/green/blue/r/a/pi/tau` 等；指数函数、三角函数、噪声、混合与 `smoothstep` 都在白名单里，但循环、条件、重赋值和自定义函数会被词法分析器拒绝。它还会限制源码 3,072 字符、256 条操作和 560 的成本值，并限制嵌套深度；成本和节点数超限都会在编译期失败，而不是等到导出时才发现。生成器对每个操作加上跨后端一致的数值保护，例如除法分母至少 `1e-5`、`exp` 限制在 `-20..11.5`，并在每次操作后把结果限制在 `-100000..100000`。

`web/shader.mjs` 的编译预算与解释器节选如下。注释为讲解补充，省略了大量的操作码分支。

```js
function emit(op, ...args) {
  if (ops.length >= 256) fail(tr('shader.operations'));
  ops.push({ op, args });
  return inputs.length + ops.length - 1;
}
// 省略：表达式解析与源码长度检查
const cost = ops.reduce((sum, o) => sum + (o.op === 'fbm' ? 45 : o.op === 'noise' ? 9 : 1), 0);
if (cost > 560) fail(tr('shader.cost'));
```

```js
export function interpreter({ ops, out, volume, rock, start, end }, core) {
  const base = flatInputs.length + (volume || rock ? 3 : 2);
  const v = new Float32Array(base + ops.length);
  // 指令表与寄存器数组一次构建；执行时只做数值运算，不 eval 任何字符串。
  const bc = new Float64Array(ops.length * 4);
  ops.forEach(({ op, args }, i) => bc.set([operations.indexOf(op), ...args], 4 * i));
  // 省略：输入寄存器初始化与操作码 switch
  return (u, w, t, energy, red, green, blue, z = 0, heat = 0, density = 0) => { /* 省略 */ };
}
```

这套设计把“允许用户写一点着色器”和“绝不让用户代码进入进程”同时保住了：GPU 端看到的是生成的 GLSL/HLSL，CPU 端执行的是同一个指令表，两端共享数值保护；这也是 `web/shader.mjs` 注释说“No eval or runtime JS source”的原因。

==白名单编译把用户表达式挡在进程之外==；如果改成直接执行字符串，预览、质量检查与导出都会成为任意代码执行入口。

**取舍**

- **收益**：无需执行用户字符串；复杂片段可以在 GPU 与参考渲染器中得到相同运算定义。
- **代价**：没有循环、分支和自定义函数，复杂图案需要用多层图层或更长的直列表达式。
- **边界**：表达式超过 GPU uniform 容量时会退回字面量版本，只牺牲参数化调色；若扩展到循环，必须重新设计预算与终止性约束。

### 机制：内容寻址修订把并发保存变成确定性结果

读图时看两个客户端对同一工程调用 `save`：它们得到相同的 ID，发布时只有一个能创建目标；另一个在 `EEXIST` 后比较字节，相同则接受，不同则拒绝。

```mermaid
sequenceDiagram
  accTitle: 两个客户端并发保存同一修订
  participant A as 客户端甲
  participant B as 客户端乙
  participant W as 工作区
  A->>W: save 工程 P
  W->>W: 写临时文件并发布
  W-->>A: 新修订号
  B->>W: save 工程 P 或 Q
  W->>W: 目标已存在
  alt 字节相同
    W-->>B: 复用同一修订号
  else 字节不同
    W-->>B: 拒绝覆盖
  end
```

`publish` 的原子性来自文件系统语义：POSIX 的 `linkSync(temp, path)` 在目标存在时失败，因此不会覆盖；Windows 没有等价硬链接时，使用 `File.Move` 的“不覆盖”语义，并通过 `pendingMove` 串行化回退。临时文件以 `wx` 独占模式创建，失败时在 `finally` 中清理；目标已存在且内容相同则接受，不删除临时文件以外的任何东西。这个设计不依赖锁文件，也不需要在读取端加锁。

`lib/workspace.mjs` 的 `publish` 节选如下。注释为讲解补充，省略了 Windows PowerShell 的启动细节。

```js
async function publish(path, bytes) {
  const temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
  let moved = false;
  try {
    try { linkSync(temp, path); } // 目标已存在时由文件系统拒绝，不覆盖
    catch (err) {
      // 省略：Windows 上退化为不覆盖的 File.Move，并串行化回退
      throw err;
    }
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const stat = lstatSync(path);
    // 只有同一路径上的字节完全相同才视为幂等；否则保留原文件并报错。
    if (!stat.isFile() || stat.size !== bytes.length || !readFileSync(path).equals(bytes))
      throw Error('A different file already occupies this id. No files changed.');
  } finally {
    // 省略：失败时删除临时文件，成功时不删除已发布目标
  }
}
```

需要记住的边界是：这是**本机单工作区**语义，不跨主机同步，不保存版本父子关系；`list` 按文件修改时间排序，旧修订不会自动清理。80 位短 ID 是索引，不是签名。迁移到多用户环境时，可以增加版本链、引用计数或完整 SHA-256，代价是 ID 更长、路径和工具参数都要调整。

## 实践建议与设计启示

这一节把前面的机制压缩成可迁移的决策：先判断什么值得保留，再决定如何接入，最后把运行边界和排障路径画清楚。TsubuNova 的经验不是“照抄一个 VFX 编辑器”，而是“如何让多个入口、多个运行时和多次修改共享同一份可验证事实”。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 浏览器与 Node 都要预览同一效果 | 把纯计算放进无 I/O 内核，渲染器只做消费 | 若只在一个运行时消费，可去掉 WASM 与参考渲染器；若接入更多语言，需定义二进制协议 | 同一输入在两个运行时各输出一帧，比较顶点数、尺寸、哈希或像素统计 |
| 编辑器与 Agent 共用规则 | 协议适配层薄，语义层只做校验与规划 | Web 服务需要鉴权与限流，不能照搬本地同源假设 | 对同一操作分别走两个入口，检查修订与错误码是否一致 |
| 多次修改不能丢旧版本 | 内容寻址快照 + 不覆盖发布 | 多用户场景要加版本链、保留策略与配额；大批量场景要对象存储 | 并发保存同一工程、篡改文件、写入冲突三类用例 |
| 导出后还要增量更新 | 稳定 `effectId` + 内容清单 + 退役列表 | 引擎升级时重建清单版本；不同部署环境使用独立 manifest | 同内容复跑 `changed` 为空；删除效果时旧 ID 缺失被拒绝 |
| 不允许执行任意脚本 | 白名单表达式 + 编译期预算 + 多后端数值保护 | 若必须支持完整着色器，应改用容器或可信发布流程隔离 | 超长、超操作数、非法语法、除零四类输入全部被拒绝 |
| 本地可预测、无引擎依赖 | CPU 参考渲染 + 有限分辨率/粒子预算 | 若追求生产画质，需要另设离线渲染队列与分级采样 | 高负载工程在预算内返回，超限返回可解释错误而非崩溃 |

### 最小接入

读图时按“解压/克隆 → 启动本地服务 → 选择 MCP”这条最短路前进；编辑器与 MCP 是两条并行路径，不需要先安装依赖或游戏引擎。

```mermaid
flowchart TD
  accTitle: 从源码到编辑器和 MCP 的最小接入
  A([clone 或解压]):::entry --> B[确认 Node 版本]:::core
  B --> C[启动本地服务]:::core
  C --> D([打开本机编辑器]):::ok
  B --> E[配置 MCP 服务]:::core
  E --> F([重启客户端并检查工具]):::ok
```

仓库的本地编辑会话不需要 `npm install`；只有开发测试、重新生成 MCP SDK 或编译 WASM 才需要安装依赖和 C++ 工具链。MCP 服务端使用随仓库分发的 `mcp/sdk.mjs`，它打包自 `@modelcontextprotocol/server` 与 `/stdio`，两者版本均由 `package.json` 锁定为 2.6.0。

```bash
# 需要 Node.js 22.15 或更高版本；在仓库根目录执行
node server.mjs
# 打开终端输出的本机地址，默认 http://127.0.0.1:4317/
```

Claude Desktop 或其他 stdio 客户端使用绝对路径注册服务端；下面的 JSON 中路径要换成自己的仓库位置，字段本身无需注释。

```json
{
  "mcpServers": {
    "tsubunova": {
      "command": "node",
      "args": [
        "/absolute/path/to/TsubuNova/mcp/server.mjs"
      ]
    }
  }
}
```

```text
core/                 算法片段与 WASM 入口
web/                  浏览器编辑器、共享模型与渲染器
lib/                  工作区、导出、质量与 Node 侧服务
mcp/                  stdio 服务端、预览桥与打包后的 SDK
unity/ unreal/ godot/ 导出目标模板与运行时适配
test/                 时序、导出、并发与 MCP 回归用例
```

如果通过 MCP 客户端配置启动，仓库文档建议把工作目录设为仓库根目录，并确保 `mcp/server.mjs` 的路径是绝对路径，这样与文档中的示例和工作区约定一致。需要改变工作区目录时，可在 MCP 进程的环境变量里设置 `TSUBUNOVA_MCP_DIR` 为绝对路径；这不是必需的，默认使用 `output/mcp`。

### 运行边界与部署

读图时把四个进程边界分开看：浏览器页面、HTTP 服务、MCP stdio 服务，以及它们共同读写的输出目录。浏览器不直接写文件系统，MCP 不依赖浏览器；HTTP 与 MCP 都可能读写同一目录，所以文件层必须自己处理并发。

```mermaid
flowchart TD
  accTitle: 浏览器 HTTP 与 MCP 进程的部署边界
  subgraph Browser[浏览器进程]
    U[编辑器页面]:::entry
    W[WASM 内核]:::async
  end
  subgraph Http[HTTP 服务进程]
    H[本机 HTTP]:::core
    X[导出 Worker]:::async
  end
  subgraph Mcp[MCP stdio 进程]
    M[MCP 服务]:::core
  end
  O[(output 目录)]:::store
  C[MCP 客户端]:::entry
  C -->|stdio| M
  U -->|HTTP| H
  U --> W
  H --> X
  X --> O
  H --> O
  M --> O
```

所有本地接口都只绑定 `127.0.0.1`；HTTP 服务校验 `Host` 与 `Origin`，设置禁止被嵌入的 CSP。MCP 规范同样强调本地 HTTP 服务的 DNS rebinding 风险，而 stdio 进程靠“由客户端启动”获得边界。`SECURITY.md` 明确说其他本机进程仍可访问编辑器服务，因此不能把它当成带身份认证的服务；分享前也要检查 `output` 目录中的名称、路径和 shader 源码。

HTTP 服务启动时会加载同目录 `.env`；MCP 服务不读取这个文件，若要让 MCP 使用独立工作区，应在 MCP 客户端配置里设置进程环境变量 `TSUBUNOVA_MCP_DIR`。下面的 `.env` 只保留本地端口示例。

```dotenv
# 与 server.mjs 同目录；不要提交到版本库
TSUBUNOVA_PORT=4317
```

::warning[不要通过公网隧道或反向代理暴露本机编辑器服务。当前实现没有面向远程用户的多租户鉴权、限流和隔离。]

```mermaid
flowchart TD
  accTitle: 静态 demo 的部署边界
  N0["build-demo.mjs"]
  N1["静态 demo"]
  N2["浏览器"]
  N3["后端 API"]
  N4["写入 API"]
  N5["引擎导出/MCP/本机工作区"]
  N0 -->|"只保留 JS/WASM 与示例"| N1
  N1 -->|"编辑并保存到浏览器"| N2
  N0 -->|"禁止出现 /api/"| N3
  N0 -->|"禁止文件写入 API"| N4
  N1 -->|"不包含"| N5
```

静态 demo 是另一条部署路径：`scripts/build-demo.mjs` 明确禁止产物出现 `/api/` 和文件写入 API，只保留打包后的 JS/WASM 与示例；因此 demo 能编辑和保存到浏览器，但不包含引擎导出、MCP 或本机工作区访问。这个拆分本身是很好的边界示范：**把“不需要后端的编辑能力”单独打包，而不是在服务端加一个 `demo` 开关**。

### 选型与排障

选型图按“交付物”选择接入路径，避免把是否使用 Agent 和是否需要引擎资产混成一个问题。若只需要静态展示，直接走 Flipbook 或静态 demo 更省事。

```mermaid
flowchart TD
  accTitle: 按交付物选择接入路径
  A([要交付什么]):::entry --> B{交给 Agent 编辑}
  B -->|是| C[[stdio MCP 服务]]:::core
  B -->|否| D{需要引擎实时特效}
  D -->|是| E[[本机编辑器与导出]]:::core
  D -->|否| F([翻页图或演示]):::ok
  C --> G([复用修订与导出]):::ok
```

排障图把“症状”放在分支标签上，箭头指向下一步检查而不是笼统的“重试”。这些分支来自工具的错误文本与校验规则，而不是猜测。

```mermaid
flowchart TD
  accTitle: 从工具错误定位下一步检查
  A([工具返回 isError]):::entry --> B{错误文本}
  B -->|找不到修订| C[核对修订号或预设名]:::warn
  B -->|校验失败| D[检查字段与预算]:::warn
  B -->|渲染超限| E[降低尺寸或减少粒子]:::warn
  B -->|导出冲突| F[核对效果 ID 与清单]:::warn
  C --> G([重试并记录输入]):::ok
  D --> G
  E --> G
  F --> G
```

常见问题的定位可以进一步落到具体文件：`web/project.mjs` 的 `validate` 决定字段与预算；`web/timing.mjs` 决定环与缺失父层；`lib/workspace.mjs` 决定修订读取和发布冲突；`lib/export-manifest.mjs` 决定增量清单。遇到 `viewCheck.warnings` 时，先读取 `planes`、`time` 和 `checkedTimes`，再决定是否改用 `shell`/`petals` 或接受扁平设计；遇到 `viewCheck.error` 时，修订仍已保存，可以继续预览，不必重新编辑一次。

### 哪些可以简化、哪些不能

如果读者要做一个简化版，可以按以下顺序落地：

1. **先做单一 IR 与严格校验**：哪怕只有 5 种运动，也要让 JSON、序列化和时间图只有一个实现。
2. **先写 CPU 参考渲染器**：它能在没有 GPU 的 CI、Node 和 Agent 进程里运行；等接口稳定后再加 WebGL/WebGPU 优化。
3. **用内容寻址保存快照**：先不实现历史链与垃圾回收，保留“相同内容复用、不同内容不覆盖、读取可校验”。
4. **先支持一个导出目标**：例如 Unity 或 PNG flipbook，把稳定 ID 与 manifest 做出来，再扩展引擎。
5. **最后才接 MCP/HTTP**：接入层只做 schema 与错误映射，不在协议层复制业务规则。

可以简化的部分包括：多引擎模板、GPU 实例化、体积烘焙、在线生成和音频模型；这些都不改变核心不变量。不能简化的是：**校验与渲染共享同一份工程语义**、**读取时验证内容**、**导出身份可追踪**。移除这三项中的任何一项，系统都会退化成“看起来能跑，但无法解释上一次结果”的工具。

## 参考来源

### 相关高星 GitHub 仓库

- [effekseer/Effekseer](https://github.com/effekseer/Effekseer) — 2.8k 星的开源粒子特效工具与多平台运行时，支持 DirectX、OpenGL、WebGL、Unity、Godot 与 Unreal 等目标；可用于对照“共享运行时 + 各引擎插件”与 TsubuNova “生成引擎代码与数据”的不同取舍。
- [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk) — 官方 TypeScript MCP SDK（约 14k 星）；可对照 TsubuNova 打包进 `mcp/sdk.mjs` 的工具注册、stdio 传输与协议版本协商。

### 相关深度文章与官方资料

- [Model Context Protocol — Transports](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) — 说明 stdio 由客户端启动子进程、stdout 只能写合法 JSON-RPC，以及本机 HTTP 的 Origin 校验与 DNS rebinding 风险；对应本文的进程边界与 HTTP 同源检查。
- [Model Context Protocol — Tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools) — 定义工具发现、`tools/call`、`structuredContent`、`isError` 和工具注解；对应 `mcp/server.mjs` 的统一包装器。
- [WebAssembly — Use Cases](https://webassembly.org/docs/use-cases/) — 官方列出的浏览器内外用例，包括 C/C++ 跨编译、游戏、模拟与“WebAssembly 外的主机嵌入”；帮助理解为什么同一内核要同时服务浏览器与 Node。
- [Pro Git — Git Internals: Git Objects](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects) — 解释内容寻址对象库如何用内容哈希作为键；可与 TsubuNova 的 `fx-…` 修订对照，同时注意后者只是整份快照，不是完整的版本 DAG。
