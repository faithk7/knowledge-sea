---
slug: weedsjs-cpu-gpu-procedural-fields
title: WeedsJS 源码导读：CPU 种植、GPU 长草与流式植被架构
summary: 从流式实例、固定身份前缀、跨 LOD 交替到材质与接触扩展，拆解 WeedsJS 如何把程序化植被拆成可迁移的 CPU/GPU 契约。
topics:
- open-source
tags:
- procedural-generation
- webgpu
- grass
- threejs
- threejs-tsl
language: zh
status: published
access: free
published_at: 2026-12-24
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/maxliebscher/weedsjs
  references: []
  generated_at: 2026-12-24T12:20:01.615Z
---

## 核心结论

- `src/field.js` 只是统一出口，真正的系统分成“可移植几何导出”和“依赖 TSL 的田间运行时”两条产品线。
- ==身份在进入 GPU 前已经确定，之后只改变形与外观==。草根与作物格点只种一次，风、生长、成熟与全局采收量通过 uniform 进入顶点阶段。
- LOD 不是简单换模型：草地用预排序前缀裁剪，作物用固定前缀加独立 stand 冠形，远近距离通过交替淡入淡出交接。
- 田块编排把“哪一格属于哪个物种”放在 CPU 侧的共享格点上，避免高细节层与远景层各自抢地。
- 经典 `WebGLRenderer` 只能使用 `weedsjs/geometry` 并自备材质；要动画田间实例，必须走 `WebGPURenderer` 的 TSL 路径。

## 背景

```mermaid
classDiagram
  accTitle: WeedsJS 如何组织入口与复杂度
  class N0["WeedsJS"]
  class N1["src/"]
  class N2["package.json exports"]
  class N3["field"]
  class N4["grass"]
  class N5["crops"]
  class N6["geometry"]
  class N7["生成器与共享运行时"]
  N0 ..> N1 : 含 src 约2.4万行
  N0 ..> N2 : 仅经此公开四入口
  N2 ..> N3 : 导出
  N2 ..> N4 : 导出
  N2 ..> N5 : 导出
  N2 ..> N6 : 导出
  N0 ..> N7 : 复杂度主要藏于
```

WeedsJS 是一个面向 Three.js 的程序化植被库：README 标明 180 个目录条目、42 个生境和 32 个交互栖息地，覆盖草、作物、藤本、花园、水生、苔藓与林地。仓库 `src/` 下约 2.4 万行代码，`package.json` 的 `exports` 只公开 `field`、`grass`、`crops`、`geometry` 四个入口，大部分复杂度藏在生成器与共享运行时里。

本文基于 `v0.24.1`、提交 `2ddaba7` 的源码与仓库测试。不同 GPU 上的稳定帧率与显存占用，仓库材料未说明，需要自行压测。

## 深入分析

下面的深入分析按“系统边界、组件职责、运行链路、关键机制”展开。读者可以先看全景图建立坐标，再沿着草甸与小麦的同一条链路，检查每个组件的输入、输出、状态归属与失败边界。

## 系统全景

设想玩家在 1.6 m 视高穿过一片 12 m 见方的草甸，远处是 1 km 的麦田，途中还要停在一株小麦前采收。相机持续移动，地形只在种植时采样，草叶和小麦却要在 GPU 上随风弯曲、成熟与消失。

同一株植物在近景、中景、远景和采收后必须保持稳定身份；每帧不能重算地形或重建全部实例；字段材质还要同时兼容 WebGPU 与 WebGL 2；CPU 几何则要能在 Node 或 Worker 里生成。下面这张图给出满足这些约束的组件边界。

```mermaid
flowchart TD
  accTitle: WeedsJS 组件边界与依赖
  subgraph Host[宿主进程]
    A([场景入口]):::entry
    subgraph Field[田间与编排]
      B[植被工厂]:::core
      D[(实例缓冲)]:::store
    end
    subgraph Asset[几何与身份]
      C[几何模板]:::core
    end
    subgraph Mat[材质与扩展]
      E[TSL 材质]:::core
      H[地形与天气]:::external
    end
  end
  subgraph GPU[GPU 后端]
    F[渲染后端]:::external
    G[顶点与片元]:::ok
  end
  A --> B
  H --> B
  B --> C
  B --> D
  B --> E
  D --> F
  E --> F
  F --> G
```

宿主只调用植被工厂（如 `createBiome` 或 `createGrass`），并把相机、时间和风传给 `update`。工厂在 CPU 侧完成地形采样、格点准入、排序与分页，把根位置、朝向、色调、高度和可见终点写进实例缓冲；TSL 材质只读取这些静态数据与少量 uniform，在顶点阶段生成最终的叶形、弯曲和颜色。GPU 不向 CPU 回读，也没有异步回调或服务端。

::principle[把“谁在这里”和“这一帧长什么样”分开，是整套实现的轴心]

| 子系统 | 主要功能 | 接口与组件 | 调用方 | 依赖 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 几何与身份 | 物种目录与几何编写 | `plantCatalog`、`plantShape` | `geometry.js`、`crops.js` | `three`、`taxonomy`、`seed` | 剖面、变体、种子到模板属性与 LOD 区间 | 冻结目录与每次调用新建的模板 | `src/geometry.js`、`src/plants.js` |
| 几何与身份 | 可移植几何与整丛烘焙 | `getPlantData`、`createStandGeometry` | 宿主、Worker、其他渲染器 | `plantShape`、`standShape`、`surface` | 模板与姿态到新的 typed array 或单次索引网格 | 调用方持有，按块缓存 | `src/geometry.js`、`src/distance.js` |
| 田间流式 | 草地流式实例 | `createGrass` | 场景、`createBiome` | `foliage`、`blades`、`contact-node` | 风格与地形回调到 `group`、`update` | 闭包中的槽位、瓦片与页 | `src/grass.js`、`src/foliage.js` |
| 田间流式 | 作物与固定根系 | `createCrop`、`createStand` | 场景、苗床、混合田 | `foliage`、`plants`、`distance`、`surface` | 格点或 `roots` 到分页实例、采收接口 | 页面、固定布局与 `amounts` | `src/crops.js`、`src/surface.js` |
| 生境编排 | 生境与混合田编排 | `createBiome`、`createMixedField` | 场景入口 | `createGrass`、`createCrop`、各生境工厂 | 生境 ID 与权重到多图层 `group` | 子字段列表、计划与格点选择 | `src/biome.js`、`src/arable.js` |
| 材质与天气 | 材质与天气 | `fieldState`、`LeafMaterial`、`cropMaterial` | 草地、作物 | `three/webgpu`、`three/tsl`、`seasons` | 相机与天气到 uniform 和 TSL 图 | 每块地自己的 uniform 与共享控制器 | `src/foliage.js`、`src/crops.js` |
| 扩展层 | 接触与表面覆盖 | `createPlantContacts`、`createSurfaceCover` | 宿主交互与苔藓图层 | `seed`、`surface-field`、`surface-map` | 角色或表面到共享槽位、覆盖网格 | 控制器、临时表面场与覆盖图 | `src/contacts.js`、`src/surface-cover.js` |

职责划分有两层依据。第一层是产品边界：`geometry` 不依赖 `three/webgpu`、TSL 或 DOM，因此可进 Worker；字段运行时依赖节点材质与图形设备，留在主线程更合理。第二层是时间尺度：布局、物种归属和可见顺序只在种植时决定，天气与生长是高频变量，不应触发实例重传。

| 边界 | 保留它的收益 | 合并后的问题 |
| --- | --- | --- |
| 几何子路径与字段运行时分开 | Worker、Node 和自备材质都能复用几何 | 会把 WebGPU/TSL 拉进无图形设备环境，破坏可移植导出 |
| 实例身份与动态外观分开 | 相机移动、季节切换不重写根数据 | 每帧都要上传整片植被，CPU 与总线成本随株数增长 |
| 共享格点与物种图层分开 | 每个种植点只属于一个物种，LOD 可独立裁剪 | 不同物种的图层会争同一格，远景层可能长出重复植株 |
| 宿主与库的渲染职责分开 | 光源、阴影、雾、渲染器版本由宿主决定 | 库无法保证跨渲染器的视觉一致，必须自己维护渲染后端契约 |

## 核心组件逐一拆解

### 子系统：几何与身份

几何子系统同时服务两种消费者：示例页面把单株植物做成 `Mesh`，田间工厂把同一份作者模板写成 GPU 实例属性。它不负责光照、风、地形或动画，只保证同一物种在不同 LOD、姿态和季节下保有可追踪的器官与颜色通道。

#### 组件：`plantCatalog` 与 `plantShape`

读图目标：看清一株植物如何在一次生成里同时得到器官、铰接点和 LOD 区间。

```mermaid
flowchart TD
  accTitle: 一株植物如何变成属性缓冲
  A([种子与剖面]):::entry --> B[茎叶花果]:::core
  B --> C[hinge 与 organ]:::core
  C --> D[区间 ranges]:::store
  D --> E[几何模板]:::ok
```

`plantShape` 根据物种与变体分派到具体生成函数，最终由 `plantBuilder.finish()` 打包。每个顶点带 `organ` 的部件编号、纵向位置、横向坐标和出生时钟；`hinge` 记录同一叶片或花在根部的铰接点与细节级编号，供顶点阶段以根为轴弯曲。

这些属性共享一个交错缓冲，`ranges` 只记录三档索引区间的终点。近景高模与中远景粗模可以共用顶点，只有索引区间不同；这也是后续 `getPlantTemplate` 能直接返回 `start` 与 `count` 的原因。

源码证据：`src/plants.js` 的 `plantBuilder.finish` 与 `plantShape`，注释为讲解补充。

```js
function finish(){
  // 所有顶点属性共享一个交错缓冲，避免每个物种复制多份 GPU 内存。
  const fields={position:[positions,3],normal:[normals,3],tint:[tints,4],
    ripeTint:[mature,3],organ:[traits,4],hinge:[joints,4]}
  if(hasBranches)fields.anchor=[anchors,3]
  if(morphs){fields.curl=[curl,3];fields.curlNormal=[curlNormal,3]}
  const stride=Object.values(fields).reduce((sum,[,n])=>sum+n,0)
  const data=new T.InterleavedBuffer(new Float32Array(positions.length/3*stride),stride)
  const attributes={}
  let offset=0
  for(const [name,[values,size]] of Object.entries(fields)){
    for(let j=0;j<data.count;j++)for(let k=0;k<size;k++){
      data.array[j*stride+offset+k]=values[j*size+k]
    }
    attributes[name]=new T.InterleavedBufferAttribute(data,size,offset)
    offset+=size
  }
  // 粗壳放在公共索引之前，near 从它后面开始，三个 ranges 仍共用一套顶点。
  const nearOffset=coarse?.length??0
  let count=0
  const ranges=indices.map((a,i)=>(count+=a.length)+(i<2?nearOffset:0))
  const bands=coarse?[coarse,...indices]:indices
  if(hasBranches||cropProfiles[species]?.cereal||Object.hasOwn(hedgeProfiles,species)){
    for(const range of bands)orientFaces(range,positions,normals)
  }
  const Index=data.count>65535?T.Uint32BufferAttribute:T.Uint16BufferAttribute
  return {attributes,index:new Index(bands.flat(),1),ranges,nearOffset}
}
```

一个交错缓冲让 LOD 只需移动索引区间，而不必复制整套顶点。`ranges` 与 `nearOffset` 是后续所有 GPU 形变和分段绘制的共同契约；如果生成器另起一套缓冲，田间材质就无法直接消费作者网格。

**设计与实践**

| 项 | 结论 |
| --- | --- |
| 核心设计 | 用数据剖面驱动生成器，所有器官写入统一交错缓冲，LOD 只切索引 |
| 必须保持 | 同一个顶点在 `ranges` 的各档中语义一致，`hinge` 始终指向真实附着点 |
| 防住故障 | 粗细模型各自建缓冲导致的属性错位、关节漂移和 LOD 接缝 |
| 迁移实践 | 适用于需要多档几何但共享一套材质与动画的资产；代价是生成期要维护统一属性布局；更简单的替代是每档完全独立烘焙 |
| 边界测试 | 切换 `near`、`mid`、`far` 后，同一器官的 `organ`、`hinge` 与颜色通道仍能对齐 |

#### 组件：`getPlantData` 与 `createStandGeometry`

读图目标：判断哪些函数返回“可移植数据”，哪些函数返回 Three.js 网格，以及它们之间的依赖方向。

```mermaid
classDiagram
  accTitle: 几何导出接口与模块依赖
  class GeometryAPI {
    <<module>>
    +plantCatalog
    +getPlantTemplate()
    +getPlantData()
    +createPlantGeometry()
  }
  class PlantBuilder {
    <<module>>
    +plantShape()
    +plantBuilder()
  }
  class StandShape {
    <<module>>
    +standShape()
    +standDistance()
  }
  class StandBaker {
    <<module>>
    +getStandData()
    +createStandGeometry()
  }
  GeometryAPI ..> PlantBuilder
  GeometryAPI ..> StandShape
  StandBaker ..> GeometryAPI
  StandBaker ..> PlantBuilder
  StandBaker ..> StandShape
```

图中的节点不是 JavaScript 类，而是模块及其公开函数的投影；依赖箭头表示“调用或读取”，`GeometryAPI` 与 `StandBaker` 实际都在 `src/geometry.js`，只是按职责拆开。`getPlantTemplate` 返回对应档位的作者缓冲与绘制范围，`getPlantData` 在其上施加姿态、剔除不可见器官并压紧数组，`createPlantGeometry` 只是把前者包成 `BufferGeometry`。`createStandGeometry` 则把多株根系烘成一次索引绘制。

```mermaid
flowchart TD
  accTitle: getPlantData 如何生成紧凑数据
  N0["getPlantData"]
  N1["本档索引"]
  N2["实际引用顶点"]
  N3["顶点空间"]
  N4["姿态隐藏器官"]
  N5["三角形重编号"]
  N6["返回值"]
  N0 -->|"读取本档索引"| N1
  N1 -->|"筛出实际引用"| N2
  N2 -->|"仅分配所需空间"| N3
  N0 -->|"隐藏器官记为 -2"| N4
  N3 -->|"按三角形重编号"| N5
  N5 -->|"收紧包围盒后返回"| N6
  N0 -->|"不依赖 GPU 读回"| N6
```

`getPlantData` 的一个关键动作是“先标记、再复制”：它只为本档索引实际引用的顶点分配空间，姿态隐藏的器官记为 `-2`，随后按三角形重新编号并收紧包围盒。因此返回值不依赖 GPU 读回，也不保留被剔除顶点的空洞。

源码证据：`src/geometry.js` 的 `getPlantData`，注释为讲解补充。

```js
const marked=new Int32Array(raw.position.count).fill(-1)
const refs=index.array
let vertices=0
// 只实例化本 LOD 真正引用的顶点；-2 表示被姿态隐藏。
for(let i=start;i<start+count;i++){
  const j=refs[i]
  if(marked[j]===-1)marked[j]=pose(j,state)?vertices++:-2
}
const attributes=emptyAttributes(vertices)
// 再按标记把 position、normal、color、joint、uv 等通道写入新数组。
for(let j=0;j<marked.length;j++){
  const slot=marked[j]
  if(slot<0)continue
  pose(j,state)
  const k=slot*3
  if(!n.lengthSq())n.set(0,1,0)
  p.toArray(attributes.position,k)
  attributes.organ[slot]=state.part
  attributes.transmission[slot]=state.thin
}
```

这段实现保障了两个边界：未引用的顶点不会进入结果，反复调用得到的是互相独立的数组。对宿主来说，`getPlantData` 的结果可以直接 `structuredClone` 并转移给 Worker；对自定义渲染器来说，它比 `BufferGeometry` 更接近可序列化的中间表示。

| 入口 | 触发条件 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- |
| `getPlantTemplate` | 需要原始作者缓冲与 `start/count` | 返回模板，不创建网格 | 未知物种、非法变体或 LOD 抛 `RangeError` |
| `getPlantData` | 需要跨渲染器数据 | 返回全新 typed array、删除隐藏器官 | 非有限种子或非法季节抛错 |
| `createPlantGeometry` | 需要 Three.js `BufferGeometry` | 包装数据，设置 `userData` | 数据非法时同步抛错 |
| `createStandGeometry` | 需要把多个根系烘成一次绘制 | 合并顶点、旋转、坡面与果实状态 | 未知物种、非法 `roots` 抛错 |

**设计与实践**

| 项 | 结论 |
| --- | --- |
| 核心设计 | 同一作者模板先导出数据，再按消费者包装成网格或整丛网格 |
| 必须保持 | 每个返回值只拥有自己引用的顶点；质心、包围盒与索引同步收缩 |
| 防住故障 | GPU 回读依赖、跨 Worker 传输的隐式共享、裁剪后仍绘制空洞 |
| 迁移实践 | 适用于“编辑态资产”与“运行时批量”并存的管线；代价是每次姿态都重新分配数组；更简单的替代是让渲染器直接改原缓冲 |
| 边界测试 | 传入一个把半株植物隐藏的姿态，检查返回顶点数减少、索引仍合法且包围盒收紧 |

**子系统小结：几何与身份**

**设计与实践**

| 项 | 结论 |
| --- | --- |
| 分工 | `plantShape` 负责作者态，`getPlantData` 负责便携态，`createStandGeometry` 负责批量态 |
| 共同保证 | 同一物种的器官编号、颜色、铰接点和 LOD 区间在三种出口中可互相对应 |
| 设计理念 | 把几何当作数据而不是渲染对象，才能让浏览器、Worker 与 Node 共享同一条生成链 |
| 迁移实践 | 先定义属性契约，再决定输出网格；代价是维护两套入口，适合资产管线而非一次性 demo |
| 边界测试 | 用同一 `roots` 分别调用 `getStandData` 与多次 `getPlantData`，核对总顶点数、索引范围与季节剥离结果 |

### 子系统：田间流式实例化

```mermaid
flowchart TD
  accTitle: 移动相机下如何裁剪可见种植
  N0["移动相机"]
  N1["空间"]
  N2["页或瓦片"]
  N3["可见根"]
  N4["可见前缀"]
  N0 -->|"按相机距离裁剪"| N4
  N1 -->|"切分为"| N2
  N2 -->|"预先决定"| N3
  N3 -->|"保留可见前缀"| N4
```

田间子系统的任务不是“生成一棵树”，而是在移动相机下维持一片可持续的种植。它把空间切成页或瓦片，预先决定哪些根可见，再按相机距离裁剪可见前缀。`createGrass` 面向无行距的草地，`createCrop` 面向有行距的作物，二者共享 `fieldState`、`LeafMaterial` 和天气语义，却各自维护种植规则。

#### 组件：`createGrass`

读图目标：理解一个草地槽位何时创建、填充、被复用，以及预算不足时如何恢复。

```mermaid
stateDiagram-v2
  accTitle: 草地实例槽位的生命周期
  [*] --> 空闲
  空闲 --> 已预留: 选中瓦片
  已预留 --> 填充中: 分配容量
  填充中 --> 绘制中: 提交前缀
  填充中 --> 延迟: 预算不足
  延迟 --> 填充中: 下一帧
  绘制中 --> 已预留: 扩容换槽
  绘制中 --> 空闲: 离开窗口
```

| 状态 | 进入条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 | 槽位未被任何瓦片占用 | 缓冲可能仍保留旧数据，但 `instanceCount` 为 0 | 分配给新瓦片 |
| 已预留 | 瓦片进入相机窗口 | 只能按容量档位取槽 | 继续填充或换更大档位 |
| 填充中 | 候选尚未达到当前距离的可见上限 | 只写入已通过掩码的根；检查点随候选保留 | 提交前缀或延迟 |
| 延迟 | 本帧 `growBudget` 用尽 | 已提交的部分仍可绘制，剩余候选保留 RNG 状态 | 下一帧从 `tile.next` 继续 |
| 绘制中 | 前缀已上传且距离内 | 只改 uniform 与绘制范围；相机不动时不重新生成 | 扩容换槽或回收 |

草地以 3 m 瓦片为流式单位（短草样式降到 1.92 m），候选点来自一个预先算好的渐进序列。每块瓦片有自己的随机相位和镜像，空间位置、色调和高度在第一次准入时确定；相机移动不会重新抽签。宽场地还把很远的单段草叶合并进共享页，避免每块瓦片单独占一个小 draw。

源码证据：`src/grass.js` 的 `reserve`，注释为讲解补充。

```js
function reserve(tile,d,limit){
  const old=tile.slot
  // 现有槽位仍够用且无需降档时，直接复用，避免无谓复制。
  if(old&&limit<=old.buffer.count&&(!old.level||wanted(d-2)>capacities[old.level-1]))return old
  const n=wanted(d-.85)
  let level=0
  while(n>capacities[level])level++
  const slot=available[level].pop()??allocate(level)
  if(old){
    // 换槽时保留容量边界处的 RNG 检查点，已接受的根不会重抽。
    if(tile.next>slot.buffer.count){
      const {accepted,rng}=tile.checkpoints[level]
      tile.next=slot.buffer.count
      tile.accepted=accepted
      tile.rng=rng.copy()
    }
    if(tile.accepted){
      const end=tile.accepted*stride
      slot.buffer.array.set(old.buffer.array.subarray(0,end))
      slot.buffer.addUpdateRange(0,end)
      slot.buffer.needsUpdate=true
      slot.g.boundingBox.copy(old.g.boundingBox)
      slot.g.boundingSphere.copy(old.g.boundingSphere)
    }
    release(old)
  }
  tile.slot=slot
  return slot
}
```

这里最值得迁移的是“容量边界上的随机状态检查点”：换大槽位时，系统会复制已接受的根，并把 `accepted` 与随机数状态恢复到扩容前。`test/grass.test.mjs` 的往返用例验证了同一批根仍能恢复。

**设计与实践**

| 项 | 结论 |
| --- | --- |
| 核心设计 | 固定随机候选序列、固定容量档位、固定槽位绑定；只换缓冲，不换身份 |
| 必须保持 | 扩容时 `accepted`、`tile.next` 与 RNG 状态同步回退或前进；可见前缀始终是同一序列的连续前缀 |
| 防住故障 | 相机往返后草丛跳位、换槽后重复根、预算中断导致随机序列分叉 |
| 迁移实践 | 适用于移动视点下的高密度实例；代价是每块瓦片要保存检查点和边界；更简单的替代是一次性生成整片静态实例 |
| 边界测试 | 先让相机远离再返回，比较根坐标、朝向与颜色的哈希；再给一个有限 `growBudget`，确认多帧后与无限预算结果一致 |

#### 组件：`createCrop` 与 `createStand`

读图目标：看清条播田从相机构建的格点到可见实例前缀的完整筛选过程。

```mermaid
flowchart TD
  accTitle: 作物如何从格点变成可见前缀
  A([相机瓦片]):::entry --> B[格点哈希]
  B --> C{准入}
  C -->|拒绝| X[跳过]:::danger
  C -->|通过| D[按终点排序]
  D --> E[(连续前缀)]:::store
  E --> F[分页上传]:::ok
```

作物用 `row` 与 `pitch` 定义格点，每个格点由 `cellSeed(seed, i, j)` 决定排序值、变体、朝向和颜色。`ring` 是瓦片到相机的距离带，`keepRank` 随距离带变化；只有排序值低于阈值的格点才会出生。因为排序值不依赖相机帧，远近裁剪只是在同一序列上截短。

`plant` 在每次进入新距离带时只追加“本次新准入”的秩，不会重抽旧根；`order.sort()` 后，数组按可见终点降序排列。`createStand` 再按模板、变体与细节级建立分页，把可见根写进交错实例缓冲；当相机矩阵与上一帧相同，`update` 直接返回。

源码证据：`src/crops.js` 的 `plant`，注释为讲解补充。

```js
const delta=Math.max(0,ring-2.3)
let limit=floor+(1-floor)/(1+delta*delta*thin)
const keepRank=retention*limit
slot.rank=keepRank
order.length=0
// 只扫描与当前 2.5 m 瓦片相交的格点。
for(let i=firstRow-1;i<=lastRow;i++)for(let j=firstIndex-1;j<=lastIndex;j++){
  const bits=cellSeed(seed^0x73c36a81,i,j)
  const rank=((bits&65535)+.5)/65536
  if(rank>=keepRank||rank<oldRank)continue
  // 掩码、物种权重与地形采样都在准入之后，避免为被拒绝的根付出代价。
}
// 新加入的序号总比旧前缀更早过期，直接追加后按终点排序。
slot.count=first+order.length
order.sort((i,j)=>scatter[j+9]-scatter[i+9])
```

同一套实现服务多种入口，差异集中在 `options` 与分页策略。成熟度偏移写在实例的 `cultivation.w` 中，`cropMaterial` 的 `field.w` 把它并入植株时钟；外观因此能按田块模式成熟，而不触发重新种植。

| 入口 | 触发条件 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- |
| `createCrop` | `species` 属于 `cropProfiles` | 条播田、变量行距与密度掩码 | 未知物种、非法间距抛 `RangeError` |
| 固定 `roots` | 宿主给出精确根系 | 使用 `placedRoots`，可调用 `setFruitAt` | 非整数索引或非固定布局抛错 |
| `createWildPlant` | 物种属于 `wildPlantProfiles` | 单株或小丛，可开 `standAt` | 未知物种抛错 |
| `createWildflowers` | 需要罂粟、矢车菊、洋甘菊混合 | 三个变体共用分页，`mixAt` 控制权重 | 权重非法时在更新中抛错 |

**设计与实践**

| 项 | 结论 |
| --- | --- |
| 核心设计 | 固定格点与稳定秩决定身份；按距离带只增不减地追加可见前缀 |
| 必须保持 | 同一格点在不同 LOD、季节和相机姿态下仍对应同一株；排序只在同批根上进行 |
| 防住故障 | 相机旋转后作物交换位置、瓦片边界重复、稀疏场在远距离跳变 |
| 迁移实践 | 适用于规则种植但需近景细节的场景；代价是每帧要扫描可见前缀并重分页；更简单的替代是固定数量的 `InstancedMesh` |
| 边界测试 | 移动相机绕行一圈再回到起点，比较每株的坐标、变体与剩余果实；再用 `test/crops.test.mjs` 的 `wide stands` 用例核对不同距离带 |

#### 组件：`createBiome` 与 `createMixedField`

读图目标：理解生境路由如何把一条规划拆成共享同一格点的多个图层。

```mermaid
flowchart TD
  accTitle: 生境编排如何把规划变成多层植被
  A([生境 ID]):::entry --> B{路由}
  B -->|混合田| C[共享格点分种]
  B -->|苗床| D[计划根系]
  E[水分扰动场]:::external --> C
  E --> D
  C --> F[多物种图层]
  D --> G[按种建层]
  F --> H[(统一 Group)]
  G --> H
```

`createBiome` 是分发器：`arableProfiles` 走 `createMixedField`，沉水与苗床走 `createPlannedBiome`，社区生境走 `createCommunity`，其余走草甸、芦苇、花园等生境工厂。`createMixedField` 不对每个物种独立撒点，而是先按权重计算阈值，再用同一个 `cellSeed` 选出一个物种；每个图层收到的 `densityAt` 都带 `at(x,z) === name` 的闸门。

这样做的直接结果是：同一格点在高细节层和远景层只可能属于同一个物种。`palatinate` 这类有明确横向分区的生境是例外，`valley` 分支直接用 `x` 坐标分区，而不是随机选种；这说明“共享格点”是默认策略，不是不可绕过的教条。

源码证据：`src/arable.js` 的 `createMixedField`，注释为讲解补充。

```js
const pick=(x,z)=>{
  if(species.length===1)return species[0]
  // 行号与株距格点共同决定物种，不使用连续噪声，保证跨 LOD 稳定。
  const bits=cellSeed(seed^0x643a19b,Math.floor(x/rowSpacing),Math.floor(z/pitch))
  const roll=(bits>>>0)/4294967296*total
  for(let i=0;i<species.length;i++)if(roll<thresholds[i])return species[i]
  return species.at(-1)
}
// 每种作物只接受属于自己物种的格点，其余位置直接归零。
const params={...common,species:name,rowSpacing,spacing,jitter,cultivation,clearance:gap,
  densityAt:(x,z)=>at(x,z)===name?cover(x,z):0,heightScaleAt:scale}
```

| 生境类别 | 路径 | 输出 | 状态与入口 |
| --- | --- | --- | --- |
| 混合农田 | `createMixedField` | 多个 `createCrop` 图层，共享物种格点 | 保留 `primary.pattern` 与各层 `dispose` |
| 苗床、根床、潟湖 | `createPlannedBiome` | 按 `plan.roots` 建固定根系图层 | 暴露 `plan`、`setFruitAt` 与 `sample` |
| 社区生境 | `createCommunity` | 窗台、花境等小型组合 | 由社区模块管理子层 |
| 普通草甸、芦苇、花园 | 生境工厂 | 草地、野花、高草或林地 | 通过 `densityAt` 与扰动场决定混合 |

**设计与实践**

| 项 | 结论 |
| --- | --- |
| 核心设计 | 一个格点只选一个物种，各图层用同一格点函数做互斥准入 |
| 必须保持 | `pick` 不读取相机、时间或 LOD；权重变化只在重建时生效 |
| 防住故障 | 多物种在远景各自补种导致同一位置出现两株、权重变化引起相机抖动 |
| 迁移实践 | 适用于混播、地表分区与多图层合成；代价是物种数增加时重建多个字段；更简单的替代是单物种单色块 |
| 边界测试 | 用 `createMixedField` 的同一 `seed` 在近景与远景各取一次样本，确认每格只出现一个物种；再改 `mix` 权重确认重建后重新分配 |

**子系统小结：田间流式实例化**

**设计与实践**

| 项 | 结论 |
| --- | --- |
| 分工 | 草地负责无行距的渐进候选，作物负责行距、采收与分页，编排层负责物种与图层 |
| 共同保证 | 相机移动、LOD 切换、季节与采收不会改变仍在场的根身份 |
| 设计理念 | 把“可见性”实现为对确定序列的裁剪，而不是不断重新生成植被 |
| 迁移实践 | 适用于开放世界、地形贴花、粒子田等“空间远大于显存”的场景；代价是 CPU 仍要维护前缀与分页，适合先把顺序契约做实 |
| 边界测试 | 用 `test/grass.test.mjs` 的缓冲区往返与 `test/crops.test.mjs` 的宽田一致性用例，验证相机往返后同一批根仍可复现 |

### 子系统：材质与天气运行时

材质运行时把 CPU 侧写好的静态实例解释成有机形态。它既要让风、生长、成熟和采收即时生效，又不能让这些高频变化改写实例缓冲；因此所有动态量都通过 uniform、共享控制器或稀疏的实例通道进入节点图。

#### 组件：`fieldState`、`LeafMaterial` 与 `cropMaterial`

读图目标：辨认哪些是真实类、哪些只是工厂返回对象的接口投影，以及它们如何绑定到同一个字段。

```mermaid
classDiagram
  accTitle: 材质与天气运行时类型
  class LeafMaterial {
    +positionNode
    +colorNode
    +normalNode
    +setupVariants()
    +setupLightingModel()
  }
  class LeafLighting {
    -optics
    -cuticle
    +direct()
    +indirect()
  }
  class MeshStandardNodeMaterial {
    <<external>>
  }
  class LightingModel {
    <<external>>
  }
  class FieldState {
    <<interface>>
    +u
    +update()
    +setConditions()
  }
  class CropField {
    <<interface>>
    +group
    +update()
    +setGrowth()
    +setFruitAt()
  }
  class GrassField {
    <<interface>>
    +group
    +update()
    +setGrowth()
  }
  MeshStandardNodeMaterial <|-- LeafMaterial
  LightingModel <|-- LeafLighting
  LeafMaterial ..> LeafLighting : creates
  CropField *-- FieldState
  GrassField *-- FieldState
  CropField ..> LeafMaterial
  GrassField ..> LeafMaterial
```

`LeafMaterial` 继承 `MeshStandardNodeMaterial`，`LeafLighting` 继承 `LightingModel`。`LeafMaterial ..> LeafLighting` 对应 `src/foliage.js` 的 `setupLightingModel()` 返回的新实例，`CropField *-- FieldState` 对应 `createStand` 闭包里的 `fieldState()`；接口节点只是返回对象的形状。`LeafLighting` 的 `optics`、`cuticle` 字段及 `direct()`、`indirect()` 方法对应 `src/foliage.js` 中的叶片光学模型，`LeafMaterial` 的 `positionNode`、`colorNode`、`normalNode` 是 TSL 节点槽位，不是普通材质属性。

```mermaid
flowchart TD
  accTitle: fieldState 如何写入条件并变换相机
  N0["fieldState"]
  N1["uniform"]
  N2["setConditions"]
  N3["整组输入"]
  N4["输入验证"]
  N5["update"]
  N6["相机位置"]
  N7["字段局部空间"]
  N0 -->|"集中各状态为"| N1
  N2 -->|"接收"| N3
  N3 -->|"先验证"| N4
  N4 -->|"验证通过"| N2
  N2 -->|"一次性写入"| N1
  N0 -->|"调用"| N5
  N5 -->|"读取相机位置"| N6
  N6 -->|"变换到局部空间"| N7
```

`fieldState` 把时间、风力、风向、相机位置、生长、湿度、干旱、成熟、季节与全球采收量集中为 uniform。`setConditions` 先验证整组输入，再一次性写入；`update` 把相机位置变换到字段局部空间，使字段能挂在旋转、缩放或平移的父节点下。

| 约束 | 保证方式 | 源码证据 |
| --- | --- | --- |
| 节点材质槽位、标准光照模型 | 类继承与构造关系 | `LeafMaterial extends MeshStandardNodeMaterial`、`LeafLighting extends T.LightingModel` |
| uniform 范围、法线与输入合法性 | 运行时检查 | `unit()`、`finite()`、`positive()`、`surfaceReader()` |
| 字段与天气控制器共享生命周期 | 工厂闭包 | `createStand` 创建并持有 `fieldState`，返回接口只暴露方法 |

源码证据：`src/foliage.js` 的 `fieldState`，注释为讲解补充。

```js
function setConditions({wetness=u.wet.value,drought=u.stress.value,maturity=u.ripe.value,
  season=current,fruit=u.fruit.value}={}){
  // 先校验整组条件，再写入 uniform；失败时不会留下半套天气。
  unit(wetness,'wetness')
  unit(drought,'drought')
  unit(maturity,'maturity')
  unit(fruit,'fruit')
  current=seasonName(season)
  u.winter.value=Number(season==='winter')
  u.autumn.value=seasonalDrying(season)
  u.fruit.value=fruit
  u.wet.value=wetness
  u.stress.value=drought
  u.ripe.value=maturity
}
function update(camera,time,wind=.65,contact=null,debug=false){
  const eye=u.eye.value
  camera.getWorldPosition(eye)
  group.updateWorldMatrix(true,false)
  inverse.copy(group.matrixWorld).invert()
  if(u.contacts)u.contacts.update(group.matrixWorld)
  eye.applyMatrix4(inverse)
  // 标量风跟随地块朝向，向量风先投影到同一局部坐标，再进入风场采样。
}
```

```mermaid
classDiagram
  accTitle: fieldState 的局部与共享边界
  class N0["fieldState"]
  class N1["一块地"]
  class N2["天气"]
  class N3["矩阵"]
  class N4["uniform"]
  N0 ..> N1 : 只服务一块地
  N0 ..> N2 : 共享天气
  N0 ..> N3 : 矩阵局部
  N0 ..> N4 : uniform 局部
```

这段实现把“字段局部性”明确化：同一个 `fieldState` 只服务一块地，天气可以共享，但矩阵与 uniform 是局部的。`test/grass.test.mjs` 的“weather samples the same world point on translated, rotated and scaled plots”直接验证了平移、旋转和缩放后的世界风采样一致。

**设计与实践**

| 项 | 结论 |
| --- | --- |
| 核心设计 | 静态实例属性加少量 uniform；材质在顶点阶段组合风、生长、成熟与湿度 |
| 必须保持 | uniform 写入要么全成功要么不变；相机、接触和风都先进入字段局部空间 |
| 防住故障 | 字段挂在旋转父节点后风场错向、条件更新失败导致半套季节状态 |
| 迁移实践 | 适用于同一资产要挂到任意父变换的场景；代价是每个字段一套 uniform；更简单的替代是要求字段始终位于世界原点 |
| 边界测试 | 把字段放进旋转加缩放的父节点，在世界坐标取一点比较风采样；再传入非法湿度，确认之前条件未变 |

**子系统小结：材质与天气运行时**

**设计与实践**

| 项 | 结论 |
| --- | --- |
| 分工 | `fieldState` 管 uniform 和空间变换，`LeafMaterial` 管光学响应，`cropMaterial` 管器官、季节和采收 |
| 共同保证 | 风、雨、干旱、生长与采收不重写根属性，且与相机/父变换一致 |
| 设计理念 | 将动态变化集中在节点图，让实例缓冲成为只在种植时写入的“冷数据” |
| 迁移实践 | 适用于高频气候或交互但低频布局的场景；代价是 TSL 节点图与 Three.js 版本绑定较紧，适合先锁 peer 版本 |
| 边界测试 | 固定相机连续改变风、湿度、季节，断言实例缓冲版本不变；再改变父变换，断言世界风采样不变 |

### 子系统：接触与覆盖扩展

接触与表面覆盖是两条独立的附加管线：前者让角色胶囊推开草叶，后者把苔藓与地衣刷到任意静态网格上。它们复用主字段的局部坐标、TSL 材质与“CPU 提交、GPU 消费”的分工，但没有修改田间种植逻辑。

读图目标：看清两条扩展管线分别从什么输入出发，在哪一层交汇。

```mermaid
flowchart TD
  accTitle: 接触与覆盖如何接入材质
  A([Host 角色]):::entry --> B[构建胶囊与尾迹]:::core
  B --> C[(共享槽位)]:::store
  C --> D[接触姿态]:::core
  E([Host 表面网格]):::entry --> F[覆盖网络]:::core
  F --> G[覆盖渲染]:::core
  D --> H[TSL 材质]:::ok
  G --> H
```

接触控制器最多容纳 4 个角色，每个角色只保留胶囊底部、路径与尾迹，没有逐叶状态。`contactPose` 在顶点阶段按根到角色的距离推挤叶片，共享 uniform 同时服务多个字段与阴影通道。

源码证据：`src/contacts.js` 的 `createPlantContacts`，注释为讲解补充。

```js
for(let i=0;i<n;i++){
  const target=next[i]
  read(actors[i],target,capacity===1)
  let j=i
  for(;j>0;j--){
    const id=next[j-1].id
    if(id===target.id)throw new RangeError('Duplicate contact id')
    if(typeof id===typeof target.id?id<target.id:typeof id==='number')break
  }
  for(let k=i;k>j;k--)next[k]=next[k-1]
  next[j]=target
}
// 只有全部验证通过后才发布 next；排序与宿主传入顺序无关。
```

```mermaid
flowchart TD
  accTitle: 无效接触如何保护旧槽位
  N0["接触请求"]
  N1["角色 ID 唯一"]
  N2["容量检查"]
  N3["写入新槽位"]
  N4["旧槽位"]
  N0 -->|"检查身份"| N1
  N1 -->|"唯一"| N2
  N2 -->|"未超限"| N3
  N1 -->|"冲突时保留"| N4
  N2 -->|"超限时保留"| N4
```

这段代码保证角色 ID 唯一、容量不超限、失败时旧槽位不被污染。`test/contacts.test.mjs` 覆盖了重排、无效帧、移除与复用，说明接触身份不依赖宿主数组的枚举顺序。表面覆盖的 `test/surface-render.test.mjs` 则验证了小预算跳过近景芽体而不改变底层场、以及刷除后覆盖率下降。

**设计与实践**

| 项 | 结论 |
| --- | --- |
| 核心设计 | 角色或表面状态保持轻量，重活交给顶点阶段与覆盖网格生成 |
| 必须保持 | 接触槽位在验证通过前不发布；覆盖层的编辑不改变宿主网格字节 |
| 防住故障 | 多角色顺序抖动、重复 ID、刷除操作污染原模型 |
| 迁移实践 | 适用于游戏角色推草、苔藓刷层；代价是每帧要提交角色状态并更新逆矩阵；更简单的替代是只做静态遮罩 |
| 边界测试 | 交换角色数组顺序后比较槽位；再对同一网格刷除一小块，确认宿主顶点未变且覆盖质量下降 |

**子系统小结：接触与覆盖扩展**

**设计与实践**

| 项 | 结论 |
| --- | --- |
| 分工 | 接触模块只负责推挤参数，覆盖模块只负责表面场与覆盖外观，主字段继续拥有种植身份 |
| 共同保证 | 扩展效果停在材质或覆盖层，不重建田间实例，也不改写宿主网格 |
| 设计理念 | 把交互做成“额外 uniform”，把表面编辑做成“额外覆盖层”，从而保持主链路稳定 |
| 迁移实践 | 适用于需要角色反馈或局部苔藓编辑的场景；代价是增加控制器与覆盖场的生命周期；更简单的替代是关闭交互并将苔藓烘焙进贴图 |
| 边界测试 | 同一角色控制器同时驱动两个字段，确认两个字段推挤方向一致且移除角色后恢复静止 |

## 核心运行链路

下面沿用“12 m 草甸 + 小麦采收”的例子，从宿主入口追到 GPU 可见结果。三条链路分别覆盖首次绘制、预算不足的恢复，以及单株采收后的身份保持。

### 链路一：首帧种植与绘制

读图目标：区分同步的 CPU 调用、异步消费的 GPU 提交，以及谁负责提交可见范围。

```mermaid
sequenceDiagram
  accTitle: 首帧如何从参数变成草叶
  participant H as 场景入口
  participant G as 植被工厂
  participant U as TSL 材质
  participant T as 实例缓冲
  participant R as 渲染后端
  H->>G: 创建并加入场景
  G-->>H: 返回 group 与 update
  H->>G: update 相机与时间
  G->>U: 写入 uniform
  G->>T: 选窗并预留槽位
  T->>T: 生成候选前缀
  T->>R: 提交实例范围
  R-->>H: 呈现当前帧
```

`createGrass` 同步完成材质、模板、容量档位和初始 uniform 的建立，返回普通对象。`update` 也同步完成窗口移动、槽位选择与前缀上传，然后由渲染器在下一帧消费；库没有等待 GPU 完成的 Promise，也没有回读。若这一帧需要更多根而预算不足，CPU 先提交已确认的前缀，把剩余工作留给下一帧。

源码证据：`README.md` 的 Quick start，注释为讲解补充。

```js
import { createGrass } from 'weedsjs'

const meadow = createGrass({style: 'meadow', extent: 6, seed: 144})
scene.add(meadow.group)

function draw(seconds) {
  // 相机、时间和风力只是 uniform；CPU 不逐叶重写。
  meadow.update(camera, seconds, 0.6)
  renderer.render(scene, camera)
}
// 卸载时释放几何、材质与槽位
meadow.dispose()
```

如果宿主只使用经典 `WebGLRenderer`，同一份资产走几何子路径。

```js
import * as THREE from 'three'
import { createPlantGeometry } from 'weedsjs/geometry'

const geometry = createPlantGeometry('dandelion', {
  variant: 1, lod: 'near', maturity: 0.96, growth: 1
})
const { roughness, metalness } = geometry.userData.material
// 材质由宿主持有；库只给出粗糙度、金属度与实例几何。
const material = new THREE.MeshStandardMaterial({
  vertexColors: true, side: THREE.DoubleSide, roughness, metalness
})
const plant = new THREE.Mesh(geometry, material)
scene.add(plant)
```

可见结果出现在 `renderer.render`，但状态提交点在 `update` 内部：`mesh.visible`、`instanceCount` 与绘制范围在此之前已经确定。责任划分因此很清楚：CPU 负责本轮能画多少和画哪一档，GPU 负责把这一档变形并着色；GPU 不需要知道种植历史。

### 链路二：预算不足的延迟恢复

读图目标：理解 `growBudget` 耗尽不是失败，而是一种可恢复的背压。

```mermaid
sequenceDiagram
  accTitle: 种植预算耗尽后如何恢复
  participant H as 场景入口
  participant G as 植被工厂
  participant T as 实例缓冲
  participant R as 渲染后端
  H->>G: update 带 growBudget
  G->>T: 只填充预算内候选
  alt 仍有未完成
    T-->>G: 保留检查点
    G-->>H: 标记 deferred
    G->>R: 先画已确认前缀
    H->>G: 下一帧 update
    G->>T: 从检查点继续
  else 已完成
    G->>R: 提交完整前缀
  end
```

`grow` 每处理一个候选都可能消耗预算；本帧用完后，`deferred` 被置为真，`update` 在下一帧不会因为相机没动而提前返回。已提交的前缀可以立即绘制，未完成部分继续沿原随机序列推进，因此最终结果与一次给足预算相同。

源码证据：`src/grass.js` 的 `update`，注释为讲解补充。

```js
if(tile.next<limit){
  const target=Math.min(buffer.count,wanted(radial-.85))
  if(radial<=6||growBudget===Infinity)grow(tile,target)
  else{
    if(spent<growBudget){
      const before=tile.next
      // 至少推进一段，避免预算末尾出现大量微小上传。
      grow(tile,Math.min(target,before+Math.max(200,Math.floor(growBudget-spent))))
      spent+=tile.next-before
    }
    if(tile.next<limit)deferred=true
  }
}
```

```mermaid
flowchart TD
  accTitle: 恢复如何受相机状态与预算校验约束
  N0["deferred"]
  N1["相机未动"]
  N2["跳过更新"]
  N3["多帧预算恢复"]
  N4["一次生成"]
  N5["非法 growBudget"]
  N6["RangeError"]
  N0 -->|"判断"| N1
  N1 -->|"相机未动"| N2
  N0 -->|"相机移动"| N3
  N3 -->|"结果一致"| N4
  N5 -->|"修改缓冲前抛出"| N6
```

`deferred` 还参与“相机没动就跳过”的判断，这是恢复能否继续的关键。`test/grass.test.mjs` 的“a grow budget spreads distant planting over updates and ends on the same field”验证了多帧预算路径与一次生成的结果一致；同时，非法 `growBudget` 会在修改任何缓冲前抛出 `RangeError`。

### 链路三：采收后的身份保持

读图目标：看单株剩余量如何从宿主输入进入分页缓冲，并在下一次绘制隐藏果实而保留茎叶。

```mermaid
sequenceDiagram
  accTitle: 单株采收如何保持植株身份
  participant H as 场景入口
  participant C as 植被工厂
  participant P as 实例缓冲
  participant R as 渲染后端
  H->>C: 设置单株剩余量
  alt 索引有效
    C->>P: 写入剩余量并标记失效
    C->>C: 等待下次更新
    H->>C: update
    C->>P: 重分页可见前缀
    P->>R: 上传 zone 通道
    R-->>H: 果实隐藏 茎叶保留
  else 索引无效或非固定布局
    C-->>H: 抛出 RangeError
  end
```

`setFruitAt` 只改内存中的 `amounts`，把 `valid` 置为 false；下一次 `update` 重新分页，把单株剩余量写进 `zone.y`。顶点阶段再把它与全球 `u.fruit` 相乘，控制果实和花序的可见性。茎叶仍留在同一根上，因此身份、生长阶段与朝向都不变。

源码证据：`README.md` 的 Harvest 示例，注释为讲解补充。

```js
const plot = createBiome({ biome:'vegetables', seed:52, castShadow:true })
scene.add(plot.group)

plot.setFruitAt('tomato', 0, 0)
function frame(camera, elapsedSeconds, recovery) {
  // 采收量由宿主时钟驱动，渲染器不自行推进作物。
  plot.setFruitAt('tomato', 0, recovery)
  plot.update(camera, elapsedSeconds, 0.45)
}
```

```mermaid
flowchart TD
  accTitle: 改数量后画面为何不更新
  N0["宿主"]
  N1["setFruitAt"]
  N2["valid 为 false"]
  N3["update"]
  N4["画面"]
  N5["setGrowth"]
  N6["setConditions"]
  N7["uniform"]
  N0 -->|"改数量"| N1
  N1 -->|"标为提交点"| N2
  N2 -->|"调用 update"| N3
  N3 -->|"更新画面"| N4
  N2 -->|"未调 update 不更新"| N4
  N5 -->|"直接改"| N7
  N6 -->|"直接改"| N7
  N7 -->|"无需重分页"| N4
```

这里的状态提交点是 `valid=false`，而不是 `setFruitAt` 本身；如果宿主改了数量却没有再调 `update`，画面不会更新。反过来，`setGrowth` 与 `setConditions` 直接改 uniform，不需要触发重分页。`test/crops.test.mjs` 的“season, growth and wind do not reseed or upload plants in a fixed view”正是把这两种路径分开验证。

## 关键机制与设计取舍

### 机制：固定随机序列与可裁剪前缀

读图目标：理解“为什么相机只改可见前缀，就能同时满足密度衰减和身份稳定”。

```mermaid
flowchart TD
  accTitle: 固定随机序列如何变成可见前缀
  A([格子种子]):::entry --> B[生成候选序列]:::core
  B --> C[计算终点距离]:::core
  C --> D[按终点升序]:::core
  D --> E[(实例缓冲前缀)]:::store
  E --> F{相机距离}:::core
  F -->|更近| G[扩大前缀]:::ok
  F -->|更远| H[截短前缀]:::warn
```

草地没有按距离重新采样，而是为每个候选预先算出一个“终点距离”，再按这个值把候选写入缓冲。距离内的候选恰好是数组前缀，相机靠近时扩大前缀，远离时截短前缀，数量变化不会改变已存在候选的位置与随机特征。

::principle[前缀可裁剪的前提，是候选按确定的距离顺序写入]

源码事实：`src/grass.js` 的 `grow` 用 `rank` 与 `falloff` 计算终点，并把 `end` 存入 `field` 通道；后续 CPU 只按 `end` 二分前缀。

```js
const rank=fullRange+Math.sqrt((candidates/(i+.5)-1)/falloff)
const end=Math.min(distance,rank+(.42/.58)*Math.max(0,rank-startFar))
const start=stride*tile.accepted++
const data=buffer.array
data[start]=a;data[start+1]=y;data[start+2]=b;data[start+3]=h
data[start+4]=angleSin;data[start+5]=angleCos;data[start+6]=pigment
data[start+7]=head?-variant:variant;data[start+8]=openness;data[start+9]=end
data[start+10]=cx;data[start+11]=cz;data[start+12]=sx;data[start+13]=sz
data[start+14]=tiltX;data[start+15]=tiltZ
```

这个公式用平方根让边缘密度下降得比线性更快，同时保留少数远距离大轮廓；`rank` 只依赖候选序号、候选总数与 `falloff`，不读取相机。**设计推断**：作者选择“可预测的密度曲线”而不是逐帧空间查询，是在用轻微的密度形状约束换取稳定的身份和几乎为零的 CPU 每帧计算。

代价是候选序列在种植时就要按最大距离预排序，且每个槽位要保存 `end` 与检查点；如果场景只需要均匀铺满且相机几乎不动，直接一次性生成静态 `InstancedMesh` 更简单。判断是否可迁移的关键不是草，而是“对象数量远大于可见数量且视点会动”。

### 机制：把变化留给 uniform 与稀疏通道

读图目标：看清哪些数据是冷数据，哪些是每帧变量，以及单株采收为何要走一次重分页。

```mermaid
flowchart TD
  accTitle: 单株采收如何只改必要的数据
  A([设置剩余量]):::entry --> B[(剩余量数组)]:::store
  B --> C[标记失效]:::warn
  C --> D[下次分页]:::core
  D --> E[(实例通道覆写)]:::store
  F[动态 uniform]:::external --> G[顶点阶段]:::core
  E --> G
  G --> H[每帧外观]:::ok
```

根位置、行距、朝向、颜色和可见终点属于冷数据，只在种植或重分页时写入。风力、时间、生长、成熟、湿度、季节与全球采收量属于热数据，直接写 uniform；顶点阶段把它们组合成弯曲与颜色。单株采收是中间态：它需要按株区分，但又不应改写根身份，所以复用 `zone` 的第四个通道。

源码事实：`src/crops.js` 的 `cropMaterial` 把 `zone.y` 当作固定距离布局下的剩余量，`setFruitAt` 只改 `amounts` 并置 `valid=false`。注释为讲解补充。

```js
// 固定布局没有每帧变化的分页终点，于是把 zone.y 让给单株剩余量。
const end=fixedDistance?float(fixedDistance):zone.y
const remaining=fixedDistance?u.fruit.mul(zone.y):u.fruit
const keep=smoothstep(0,1.35,end.sub(screen))
// 中间省略按 remaining 控制果实出现的代码。
function setFruitAt(index,value){
  if(!amounts)throw new RangeError('setFruitAt requires fixed produce roots')
  if(!Number.isInteger(index)||index<0||index>=amounts.length)throw new RangeError('Invalid root index')
  const next=Math.fround(unit(value,'fruit'))
  if(next===amounts[index])return
  amounts[index]=next
  valid=false
}
```

**设计推断**：复用已有通道而不是增加顶点属性，是为了避免扩大每个实例的步长，也避免多一个 shader 变体。代价是语义变得隐晦：`zone.y` 在多株布局里是可见终点，在固定布局里却成了剩余量，读者必须结合 `fixedDistance` 才能正确解释。

可迁移的原则是“按变化频率分层，而不是按数据类型分层”。如果新场景的布局和动画都不频繁，可以只用静态缓冲加 uniform；如果单株状态频繁变化且数量不大，直接重建少量实例比复用通道更清晰。

### 机制：跨 LOD 的两层交接

读图目标：理解为什么远近两层会在过渡带同时存在，以及宽度函数如何避免密度翻倍。

```mermaid
stateDiagram-v2
  accTitle: 远近两层如何交接同一株植物
  [*] --> 近景网格
  近景网格 --> 重叠过渡: 进入过渡带
  重叠过渡 --> 远景冠形: 超过交接点
  远景冠形 --> 重叠过渡: 相机靠近
  重叠过渡 --> 近景网格: 回到近景
  近景网格 --> 隐藏: 超裁剪
  远景冠形 --> 隐藏: 超裁剪
```

| 状态 | 进入条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 近景网格 | 归一距离小于过渡带起点 | 完整器官参与绘制 | 进入过渡带 |
| 重叠过渡 | 距离落在 `standAt ± band` | 两层同时存在，各自收窄；不是持久状态，每帧重新求值 | 继续靠近或远离 |
| 远景冠形 | 超过交接点 | 只保留聚合成簇的轮廓，仍响应同一套天气与采收 | 返回过渡或隐藏 |
| 隐藏 | 超出 `distance` 或对象被裁剪 | 不绘制，但根系仍在布局数据中 | 靠近后恢复 |

`standAt` 为野花、林下植物与部分礁体启用；`standShape` 把器官按空间聚类成更少的折面，同时把 `hinge.w` 写成负数，让同一份材质能区分近景与冠形。过渡带内，近景宽度从 1 降到 0，远景宽度从 0 升到 1，交接点由植物类型决定。

源码证据：`src/crops.js` 的 `cropMaterial`，注释为讲解补充。

```js
if(standAt){
  // 按植株个体错开过渡，避免一整排植物在同一距离同时切换。
  const d=range.add(individual.mul(band*blendJitter))
  const blend=profile.harvest?d.sub(standAt-band*blendWidth).div(2*band*blendWidth).saturate():
    smoothstep(standAt-band*blendWidth,standAt+band*blendWidth,d)
  // 阔叶在投影面积上同时损失两个方向，让新轮廓先补上再收旧网格。
  const handoff=name==='butterbur'?.526:name==='giantHorsetail'?.638:
    name==='tomato'||name==='carrot'?.684:name==='bellPepper'||name==='bean'?.609:
    profile.harvest?(profile.woody&&name!=='fig'?.736:.531):forest?.773:.84
  const width=hinge.w.lessThan(0).select(smoothstep(0,handoff,blend),float(1).sub(smoothstep(1-handoff,1,blend)))
  if(axial){ pos=mix(hinge.xyz,pos,width); motion=level.mul(width) }
  else { const lateral=mix(hinge.xz,pos.xz,width); pos=vec3(lateral.x,pos.y,lateral.y) }
}
```

这个交接不是简单交叉淡化：新旧两层的收放曲线不同，且 `handoff` 按物种调整，使宽叶在旧层缩到叶柄之前先由新层填住轮廓。**设计推断**：这比“距离一到就替换”贵，但避免了细叶在过渡距离出现明显空洞；代价是过渡带内顶点数短暂增加，需要在预算中预留。

可迁移的边界测试是“在过渡带内缓慢移动相机并录屏”，检查轮廓是否出现白缝或双重密度；更简单的替代是硬切换，但必须把切换距离放在远景更难察觉的位置。

### 机制：世界风与地块局部坐标

读图目标：理解共享风场为什么不会因为地块平移、旋转或缩放而漂移。

```mermaid
flowchart TD
  accTitle: 世界风如何进入每个地块
  A([世界风]):::entry --> B[共享风场]
  B --> C[(平滑风向与积分偏移)]:::store
  C --> D[更新地块状态]
  D --> E[逆地块矩阵]
  E --> F[(风场均匀量)]:::store
  F --> G[阵风函数]:::ok
```

标量风沿字段自身朝向，向量风是水平世界天气。`createGrassWind` 保存当前风向与积分偏移，`advance` 用一阶响应逼近目标风向，并对偏移做解析积分；`fieldState.update` 再把世界向量经逆矩阵投影到字段局部空间，采样点与扰动场因此保持一致。

源码证据：`src/foliage.js` 的 `createGrassWind`，注释为讲解补充。

```js
const wind={
  x:finite(x,'wind.x'), z:finite(z,'wind.z'), offsetX:0, offsetZ:0, gusts:1,
  advance(deltaSeconds,targetX=wind.x,targetZ=wind.z){
    finite(deltaSeconds,'deltaSeconds')
    finite(targetX,'targetX')
    if(deltaSeconds===0)return wind
    const response=4.8, alpha=-Math.expm1(-response*deltaSeconds)
    const dx=(targetX-wind.x)*alpha, dz=(targetZ-wind.z)*alpha
    // 对恒定目标的一阶响应做解析积分，转向时不会重启整片波场。
    wind.offsetX+=2*(targetX*deltaSeconds-dx/response)
    wind.offsetZ+=2*(targetZ*deltaSeconds-dz/response)
    wind.x+=dx
    wind.z+=dz
    if(!targetX&&!targetZ&&Math.hypot(wind.x,wind.z)<.0005){
      wind.offsetX+=2*wind.x/response
      wind.offsetZ+=2*wind.z/response
      wind.x=wind.z=0
    }
    return wind
  }
}
```

`offsetX` 与 `offsetZ` 是风向响应积分出的相位偏移，因此目标风向改变时，大尺度波前不会瞬间重排。`fieldState.update` 用逆矩阵把世界风向转成局部风向，并把世界偏移写进 `flowX`、`flowZ` 的采样坐标，因此不同朝向的地块仍共享同一场风。

可迁移的做法是“共享输入，不共享变换”：风场对象可被所有地块读取，但每个地块保留自己的逆矩阵和 uniform。更简单的替代是每块地独立采样噪声，代价是相邻地块在边界上不连续。

## 接入与部署

读图目标：先看最小接入需要哪几个调用点，再决定哪些部分留在宿主。

```mermaid
flowchart TD
  accTitle: 最小接入需要哪些文件与调用
  A([安装依赖]):::entry --> B{入口}
  B -->|默认| C[草地工厂]:::core
  B -->|几何| D[几何子路径]:::store
  C --> E[加入场景]:::core
  E --> F[每帧更新]:::core
  F --> G[渲染器]:::external
  D --> H[自备材质]:::ok
```

最小接入只需要 Three.js peer、`weedsjs` 的默认入口和一个由宿主配置光照的场景。默认入口导出 `createGrass`、`createCrop`、`createBiome` 等字段工厂；如果只要静态植物、离线烘焙或给别的引擎供数据，改走 `weedsjs/geometry`，它不创建设备，也不依赖 TSL。

```sh
npm install three@0.187.0 https://github.com/maxliebscher/WeedsJS/archive/main.tar.gz
```

```json
{
  "exports": {
    ".": "./src/field.js",
    "./grass": "./src/grass.js",
    "./crops": "./src/crops.js",
    "./geometry": "./src/geometry.js"
  },
  "peerDependencies": {
    "three": ">=0.185.1 <0.188.0"
  }
}
```

```mermaid
classDiagram
  accTitle: 入口与版本如何约束接入
  class N0["package.json 入口"]
  class N1["weedsjs/geometry"]
  class N2["Node 与 Worker"]
  class N3["默认入口"]
  class N4["WebGPURenderer"]
  class N5["Three.js 版本"]
  class N6["TSL 节点接口与生成结果"]
  class N7["npm test 与后端检查"]
  N0 ..> N1 : 选择
  N0 ..> N3 : 选择
  N1 ..> N2 : 可在
  N3 ..> N4 : 需配合
  N4 ..> N5 : 依赖版本
  N5 ..> N6 : 对版本敏感
  N5 ..> N7 : 升级前重跑
```

宿主仍需自行创建 `WebGPURenderer`、光源和地面；库只提供植被与材质。`package.json` 的入口选择直接决定了可移植边界：`weedsjs/geometry` 可在 Node 与 Worker 使用，默认入口则要配合 `WebGPURenderer`。peer 范围很窄，说明 TSL 节点接口与生成结果对 Three.js 版本敏感；升级前应重新跑仓库的 `npm test` 与后端检查，而不是只看语义版本号。

部署读图目标：确认浏览器、Worker 与 GPU 各自持有什么。

```mermaid
flowchart TD
  accTitle: 运行边界与进程归属
  subgraph Main[浏览器主线程]
    A[场景与相机]:::entry
    B[植被工厂]:::core
    C[(几何与实例数据)]:::store
  end
  subgraph Worker[可选 Worker]
    D[几何子路径]:::core
  end
  subgraph Device[GPU 设备]
    E[WebGPU 后端]:::external
    F[WebGL 2 后端]:::warn
  end
  A --> B --> C
  C --> E
  C --> F
  B --> E
  D -.->|传输缓冲| C
```

这是纯静态库，没有服务端、数据库或持久化层。可选 Worker 只负责几何生成，通过 `structuredClone` 与 transfer 把 typed array 传回；字段工厂、TSL 材质与渲染器留在主线程。`scripts/build.mjs` 把六个实验室页面打成内联模块，用于离线演示。

::warning[字段材质依赖 three/webgpu 与 TSL；经典 WebGLRenderer 只能走几何子路径]

## 选型与排障

读图目标：按渲染后端和是否需要动画选择入口，避免把两种材质契约混在一起。

```mermaid
flowchart TD
  accTitle: 选择哪个入口
  A([需要什么]):::entry --> B{渲染后端}
  B -->|WebGL| D[几何子路径]:::ok
  B -->|WebGPU| C{需要动画}
  C -->|需要| E[草地或作物]:::core
  C -->|不需要| F[单株模板]:::core
  E --> G[库提供材质]:::warn
  F --> H[自备材质]:::ok
```

如果宿主已经用经典 `WebGLRenderer`，不要尝试把 `createGrass` 的材质挂上去；直接用 `createPlantGeometry` 或 `createStandGeometry`，自己提供 `MeshStandardMaterial`。如果宿主用 `WebGPURenderer`，字段工厂会接管形变、风、季节和分页，但光照、阴影、雾与后处理仍由宿主负责。需要静态资产或跨引擎导出时，`getPlantData` 是最小公共面。

读图目标：把可观察症状映射到最先该检查的边界。

```mermaid
flowchart TD
  accTitle: 植被异常的排查路径
  A([异常]):::entry --> B{主要症状}
  B -->|看不到| C[检查渲染器]
  B -->|拉伸异常| D[检查父矩阵与地形]
  B -->|采收无效| G[检查固定根系]
  C --> E[确认渲染后端]:::ok
  D --> F[确认表面法线与逆变换]:::ok
  G --> H[确认索引与再次更新]:::ok
```

“看不到”先确认场景是否真的使用 `WebGPURenderer`，再看相机是否在 `distance` 内、`growth` 是否为 0。“拉伸异常”优先检查字段是否挂在非均匀缩放父节点下，以及 `surfaceAt` 是否返回有限高度与正 Y 法线。“采收无效”先确认用的是固定 `roots`，再确认改完数量后调用了 `update`。仓库没有提供逐叶 GPU 调试读回；若需要检查缓冲区，优先在 CPU 写完后直接读实例数组。

::warning[GPU 顶点变形关闭了网格拾取，交互需要命中地形或宿主自己的碰撞体]

## 实践建议与设计启示

最值得迁移的不是某个 TSL 表达式，而是“确定性身份 + 冷热分层 + 共享格点”这三条契约。下面按原项目约束、可保留原则、换场景要调整的部分和验证方法汇总。

| 原项目约束 | 可保留的原则 | 新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 相机移动且实例数量远大于显存 | 先确定身份，再按距离裁剪确定前缀 | 距离函数、容量档位与页面大小 | 相机往返后比较实例哈希；有限预算多帧与一次生成结果一致 |
| 风与季节高频变化，布局低频 | 动态量进 uniform，冷数据不重传 | 用 compute 还是 uniform 取决于变化频率与设备 | 固定相机改天气，断言缓冲版本不变 |
| 多物种混播且 LOD 会切换 | 一个格点只属于一个物种，图层用互斥掩码 | 物种选择可从哈希改为生态场，但必须保留互斥 | 远近两次采样同一格点，物种一致 |
| 近景细节丰富，远景需合并轮廓 | 两套几何共享同一身份，过渡带内交接 | 可为不同资产改成硬切换或 impostor | 过渡带慢速移动相机，检查轮廓白缝与密度 |
| 交互与苔藓是可选功能 | 扩展只改 uniform 或覆盖层，不改主身份 | 可删掉接触，保留静态遮罩 | 关闭扩展后主链路仍能运行且资源释放正确 |

一个可复刻的最小版本可以只保留五层，而不需要复制 180 个物种。下表中的“距离”即上文 `end` 通道的终点值，“秩”即草地 `rank` 或作物格点哈希值。

| 层 | 最小实现 | 最小边界测试 |
| --- | --- | --- |
| 身份 | 用 `hash(cellX, cellZ, seed)` 得到稳定秩；按距离阈值取前缀 | 同一 `seed` 跑两次，前缀完全一致 |
| 缓冲 | 每个实例存根坐标、朝向、高度、秩；静态属性不随帧改写 | 改相机后仅更新可见计数 |
| 材质 | 顶点阶段按高度平方弯曲，风相位由根位置与时间决定 | 固定相机只改时间，根坐标不变 |
| LOD | 近景网格与远景简化网格共用根；过渡带内交叉收放 | 过渡带内不出现轮廓空洞 |
| 生命周期 | `update` 只提交前缀；`dispose` 可重复调用并释放材质 | 卸载后再次 `update` 安全返回 |

::success[把上一帧的渲染结果当作可丢弃缓存，状态只在 CPU 侧提交]

如果只需要一小块静态草坪，可以省掉瓦片、页、预算和 LOD，直接用一次生成的 `InstancedMesh`；如果只需要单株资产，可以省掉整个字段运行时。只有当“视点会动、实例数量大、身份必须稳定”同时成立时，这套前缀与分页契约才值得其复杂度。

## 参考来源

### 相关高星 GitHub 仓库

- [three.js](https://github.com/mrdoob/three.js)：本文依赖的渲染库，适合对照 `WebGPURenderer`、节点材质与 `InstancedBufferGeometry` 的真实实现。
- [THREE.Terrain](https://github.com/IceCreamYou/THREE.Terrain)：它把草叶散布与按相机压缩远距实例放进同一套辅助流程，适合比较“路径初始化 + 逐步压缩”与本文“实例缓冲前缀”的不同。
- [three-stylized](https://github.com/Steve245270533/three-stylized)：更小的完整草地示例，适合对照“配置快照、覆盖掩码、幂等销毁”的 API 边界。
- [ez-tree](https://github.com/dgreenheck/ez-tree)：程序化树木的多档 LOD 与共享骨架实现，适合对照“同骨架、不同轮廓”的 LOD 思路与本文的独立 stand 冠形。

### 相关深度文章与官方资料

- [Three.js TSL 文档](https://threejs.org/docs/#TSL)：理解节点图如何编译到 WGSL 与 GLSL，以及 `positionNode`、`colorNode` 的语义。
- [Three.js WebGPURenderer 文档](https://threejs.org/docs/#api/en/renderers/WebGPURenderer)：核对渲染器初始化、后端切换与 WebGL 2 回退边界。
- [Three.js 官方手册：优化大量对象](https://threejs.org/manual/#en/optimize-lots-of-objects)：用实例化与几何合并减少 draw call 的入门参照，适合与本文的前缀裁剪对照。
