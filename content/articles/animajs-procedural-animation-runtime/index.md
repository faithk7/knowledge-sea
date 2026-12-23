---
slug: animajs-procedural-animation-runtime
title: animaJS 源码导读：315 种程序化动物如何从 GLB 走到批量渲染
summary: 从 52 个 GLB 分片到 315 种动物，animaJS 把模型契约、程序化步态、镜头 LOD 与远景观测绘制拆成独立层。本文沿 18 只星鸲的农田鸟群与地甲虫落地求解，拆解其架构、关键代码与迁移边界。
topics:
- open-source
tags:
- runtime
- typescript
- birds
- gltf
- insects
language: zh
status: published
access: free
published_at: 2026-12-23
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/maxliebscher/animajs
  references: []
  generated_at: 2026-12-23T13:21:36.199Z
---

18 只星鸲在农田上空变换队形，镜头从 2 米推到 60 米。宿主只想每帧传入时间，取得可提交的姿态与绘制统计。animaJS 把这件事拆成资产契约、动作求解、渲染提交三段；本文沿这条主链路读源码，再用一只地甲虫拆开支撑相求解。

## 核心结论

- **模型只描述身体，动作在运行时计算**：GLB 提供部件、锚点与蒙皮信息，`makeAnimalMotion` 根据物种元数据选择动作工厂，315 种动物共享同一套提交协议。
- **路由表本身是兼容契约**：`animalSpecies` 中的 `pack`、`kind`、`motion` 决定进入哪个工厂，判断顺序也会改变结果。
- **支撑脚锁定的是地表坐标**：动作采样器在支撑中点求一次脚印，再按当前时刻重采样地表，==世界坐标会随曲面移动，锁定的地表坐标不变==。
- **渲染优化只发生在姿态之后**：视图裁剪、三级 LOD、`batchFar` 都在 `place`/`finish` 阶段处理，宿主始终掌握每帧节奏。
- **远景观测可借用刚性蒙皮**：每个实例变成一根骨骼，`batchFar` 把 18 只星鸲的 10 次实例绘制压到 2 次，边界是 240 根骨骼与 65,534 个顶点。

## 背景

仓库版本为 0.7.1。它不是模型编辑器，而是把预先生成的 GLB、程序化运动、批量提交和可选生态模拟组织成可分别引入的运行时。

| 已核验事实 | 对架构的含义 |
| --- | --- |
| `src/animals.js` 导出 315 个物种记录、52 个 pack，`src/species.js` 保留 84 条昆虫旧目录 | 物种身份是数据，不是写死在渲染器里的类 |
| `src` 约 20,772 行 JavaScript，`package.json` 只把 `three` 列为 peer 依赖 | 核心是 Three.js 之上的纯 ESM 运行时，宿主自带 Three.js 实例 |
| 核心导入 Three.js 数学类型；API 文档明确不依赖 DOM、渲染器、时钟或资产服务器 | 动作与生态可以脱离画面单独运行 |
| 可选 `animajs/loader` 引入 `GLTFLoader`；可选 `animajs/wildlife` 的注释声明不需要 Three.js 对象或 GLB | 资产 I/O、动作、模拟、绘制可分别引入 |
| 104 个标准 GLB 合计约 272 MB，52 个远景文件合计约 16.8 MB；农田远景包为 398,196 字节 | LOD 与小额流式加载不是优化附属，而是使用前提 |

DeepWiki 入口在检索时返回 HTTP 429，未作为独立依据；以下结论回到 0.7.1 源码、测试与仓库文档核对。源码事实与设计推断会在文中区分。

## 系统全景

### 典型用例：十八只星鸲

目标是农田上方的星鸲群：每只鸟有独立飞行采样器，宿主持有相机和时钟，镜头会在近景与远景观测之间移动。近景需要可辨认的翅膀和腿，远景只承担轮廓，场景预算希望把单个物种的绘制次数压到个位。

```mermaid
flowchart TD
  accTitle: batchFar 如何降低星鸲绘制次数
  N0["batchFar"]
  N1["18 只飞行星鸲"]
  N2["2 次绘制"]
  N3["20,412 三角形"]
  N4["逐像素结果"]
  N0 -->|"开启批量远景"| N1
  N1 -->|"由 10 次降为 2 次"| N2
  N2 -->|"三角形数不变"| N3
  N2 -->|"逐像素一致"| N4
```

API 约束很明确：每只独立动物一个 sampler，返回的 pose 会复用；`makeAnimalView` 每个相机 pass 更新一次；`makeAnimalGroup` 容量固定；远景包可以单独加载。仓库的 `docs/VALIDATION.md` 记录，开启 `batchFar` 后，18 只飞行星鸲从 10 次普通实例绘制降到 2 次，三角形数同为 20,412，两个渲染器上逐像素结果一致。

### 分层组件与依赖方向

读图目标：先看宿主、核心运行时与外部资产之间的依赖方向，再定位每个子系统入口。

```mermaid
flowchart TD
  accTitle: 核心运行时如何分层依赖
  subgraph Host[宿主与相机]
    Scene([宿主渲染循环]):::entry
    Sim[野生模拟层]:::async
  end
  subgraph Core[零渲染器依赖核心]
    Catalog[目录与装载]:::core
    Motion[动作合成]:::core
    Submit[视图与实例提交]:::core
    Batch[远景观测批处理]:::core
  end
  subgraph Assets[外部存储]
    GLB[(近远景 GLB 包)]:::store
  end
  Scene --> Catalog
  Scene --> Motion
  Scene --> Submit
  Sim --> Motion
  Sim --> Submit
  GLB --> Catalog
  Catalog --> Motion
  Motion --> Submit
  Submit --> Batch
```

**资产层**把包名解析为近远景文件，再把 GLB 校验成模型库；**动作层**接收模型库与帧选项，返回姿态闭包；**渲染层**消费姿态与相机，写出实例矩阵；**模拟层**可选，负责种群状态与事件，不直接依赖渲染器。

宿主必须在创建组之前完成装载，否则 `makeAnimalMotion` 会因为缺少 `model.parts` 直接拒绝。渲染层拿到的是同一 library 中的共享几何与材质，组本身不拥有模型资源；因此清理顺序只能是先 `dispose` 组，再释放 library。

### 组件与源码映射

下表只列运行时核心组件。资产生产由离线脚本 `tools/expand.mjs`、`tools/build.mjs` 完成，不属于宿主运行时依赖。

| 子系统 | 组件与入口 | 主要功能 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 资产 | 目录与分片选择 `animalPackFiles` / `packFiles` | 把 pack 解析成近远景文件名，提供物种元数据 | 宿主、loader、模拟层 | pack 名到文件名与物种记录 | 无，冻结常量 | `src/species.js`、`src/animals.js` |
| 资产 | 模型库 `loadAnimalPack` / `animalLibrary` | 并行加载 GLTF，校验部件、蒙皮、LOD 配对 | 宿主、模拟层 | 文件或 GLTF 到 `Map<key, AnimalModel>` | GLB 几何与材质归 library | `src/loader.js`、`src/catalog.js` |
| 动作 | 动作路由 `makeAnimalMotion` | 检查模型与相位，按物种记录选择采样器 | 宿主、模拟层 | 模型与选项到 `AnimalMotion` | 无，只返回闭包 | `src/animal-motion.js` |
| 动作 | 家族采样器 `makeBird` / `makeCarnivore` / `makeGroundBeetle` | 周期曲线、路径、状态转换、脚部与关节求解 | 路由、宿主、模拟层 | 帧选项到复用 `AnimalPose` | 每个闭包独占相位与临时向量 | `src/motion.js`、`src/birds.js`、`src/carnivores.js`、`src/ungulates.js` |
| 渲染 | 视图与实例提交 `makeAnimalView` / `makeAnimalGroup` | 相机裁剪、LOD 选行、实例矩阵提交 | 宿主、模拟层 | 相机与 pose 到 `stats` 和 GPU 缓冲 | 视图持有相机状态；组持有每帧计数 | `src/frame.js`、`src/group.js` |
| 渲染 | 远景观测批处理 `batchFar` / `farBatch` | 将可批远景行合成刚性蒙皮批 | `makeAnimalGroup` | 远景行到额外的 `SkinnedMesh` | 批对象持有复制后的几何、骨架与索引 | `src/batching.js` |
| 模拟 | 生态与野生世界 `animalActivity` / `createWildlife` | 按站点筛选、固定步长推进、事件与插值 | 宿主、渲染层 | site 与 dt 到活跃原因、actor/patches、事件 | world 拥有 actor 与 patch | `src/ecology.js`、`src/wildlife.js`、`src/wildlife-motion.js` |

```mermaid
flowchart TD
  accTitle: 边界切分顺序
  N0["pack"]
  N1["动作采样"]
  N2["视图"]
  N3["模拟"]
  N4["变化频率"]
  N5["状态所有权"]
  N6["边界"]
  N7["文件位置"]
  N0 -->|"发布时变化"| N4
  N1 -->|"任意秒采样"| N4
  N2 -->|"每相机 pass 更新"| N4
  N3 -->|"固定 30 Hz"| N4
  N4 -->|"先按变化频率"| N6
  N5 -->|"结合状态所有权"| N6
  N6 -->|"最后考虑"| N7
```

职责划分对应不同更新频率：pack 在发布时变化，动作按任意秒采样，视图每个相机 pass 更新，模拟按固定 30 Hz 推进。设计推断：把动作烘进 GLB，会让每个动作、每个物种各占一份网格，宿主也无法再传入路径、风与移动地表；把模拟并进渲染，会让世界无法在无渲染器的测试中步进。`::principle[先按变化频率和状态所有权切边界，再考虑文件位置]`

### 接口与数据契约

读图目标：用类型关系确认谁持有模型、谁消费姿态，再区分类型声明与运行时校验。

```mermaid
classDiagram
  accTitle: 模型库到姿态的运行时类型关系
  class AnimalLibrary {
    <<Map>>
    +get(key) AnimalModel
  }
  class AnimalModel {
    +string key
    +number span
    +number foot
    +Array parts
    +Object anchors
    +AnimalModel distant
  }
  class AnimalModelPart {
    +string part
    +BufferGeometry geo
    +Material mat
    +Vector3 pivot
    +number copies
  }
  class AnimalMotion {
    <<sampler>>
    +call(frame) AnimalPose
  }
  class AnimalPose {
    +Vector3 position
    +Vector3 up
    +Vector3 forward
    +number seconds
    +Array feet
  }
  class AnimalGroup {
    +reset(view)
    +place(pose)
    +finish() stats
    +dispose()
  }
  AnimalLibrary o-- AnimalModel
  AnimalModel *-- AnimalModelPart
  AnimalMotion ..> AnimalModel : 读取
  AnimalMotion ..> AnimalPose : 返回
  AnimalGroup ..> AnimalPose : 消费
  AnimalGroup ..> AnimalModel : 读取
```

这不是仓库显式声明的类继承图：`src/*.js` 用普通对象、`Map` 与闭包实现，`src/index.d.ts` 给出同名接口与类型别名。`AnimalLibrary` 对应 `Map<string, AnimalModel>`，`AnimalMotion` 对应函数签名 `(frame) => AnimalPose`，`AnimalModelPart` 对应 `AnimalModelPart`。组合关系表示 library 生命周期内的资源归属，不表示 JavaScript 类组合。

| 约束 | 保证方式 | 失败位置 |
| --- | --- | --- |
| 每个物种有唯一 key，部件不重复且必须有 body | `readScenes` 运行时检查 | 装载时 `TypeError` |
| 蒙皮索引合法、权重和在 0.001 内归一到 1 | `readScenes` 逐顶点检查 | 装载时 `TypeError` |
| 近远景同 key、同 span、同部件锚点 | `animalLibrary` 逐项比较 | 装载时 `TypeError` |
| 相位有限、模型含 parts | `makeAnimalMotion` 入口检查 | 创建采样器时 `TypeError` |
| pose 的向量、脚点与变换矩阵有效，容量未超 | `group.place` 逐项检查 | 提交时 `TypeError` 或 `RangeError` |

==TypeScript 声明只约束 TS 调用者，不能替代运行时检查==。仓库自身是纯 JavaScript，所有几何与状态边界都在 `catalog.js`、`animal-motion.js`、`group.js` 中显式验证。`AnimalGroup` 不负责释放 library，资源所有权只能由宿主按“先组后库”的顺序管理。

## 核心组件逐一拆解

下面按四个子系统拆解。每个组件先说明触发条件与输入输出，再给图、源码与「设计与实践」小结。

### 资产子系统

资产子系统把发布物变成运行时信任的模型库。它不生成动作，也不接触渲染器；输入是 URL 或宿主预加载的 GLTF，输出是校验过的 `AnimalLibrary`。

#### 资产入口

这一组件的用途是把 pack 名或 GLTF 转换为可共享的 `AnimalModel`。它解决的问题是：315 个物种不能各带一套加载逻辑，近远景又必须严格配对。

| 用法 | 入口 | 输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 按分片联网加载 | `loadAnimalPack(base, pack, manager?)` | 资产目录与 pack 名 | 并发请求近远景文件，返回模型库 | 未知 pack 抛 `RangeError`；GLTF 或校验错误使 Promise 拒绝 |
| 宿主预加载 | `animalLibrary(gltf, distant?)` | 已加载 GLTF，远景可省略 | 不发起 I/O，返回模型库 | 非法场景、重复 key、LOD 不兼容抛 `TypeError` |
| 只加载远景 | `loadAnimalWorld(farUrl)` | 含 `lod: 1` 的远景 GLB | 返回 `lod: 1` 的模型，组固定用远景行 | 校验失败同上；近景细节不可恢复 |

读图目标：装载器只负责 I/O，真正的语义校验发生在模型库入口。

```mermaid
sequenceDiagram
  accTitle: 装载资产并校验近远景配对
  participant H as 宿主
  participant L as 装载器
  participant G as GLTFLoader
  participant C as animalLibrary
  H->>L: 请求 pack
  L->>G: 并行加载近远景
  G-->>L: 两个 GLTF
  L->>C: 校验场景与部件
  C-->>C: 配对同 key 远景
  alt 兼容
    C-->>L: 返回模型库
    L-->>H: 交出 Map
  else 不兼容
    C-->>L: 抛出 TypeError
    L-->>H: Promise 拒绝
  end
```

`loadAnimalPack` 只解析 URL 并等待两个 GLTF；`animalLibrary` 才检查每个场景是否有 `key`、`span`、`foot`，部件是否有唯一名称与有效变换。校验失败发生在任何组被创建之前，因此宿主不需要清理半成品渲染对象，只需处理 Promise 拒绝或异常。

`readScenes` 还会把 16 位或 8 位顶点色扩成 Float32，以兼容 WebGPU 缺少对应顶点格式的问题；蒙皮数据会在装载时从 `_bones`/`_blend` 转成 `skinIndex`/`skinWeight`，并验证权重和。这样运行时只面对统一属性，不必在每组里补格式分支。

```js
// src/catalog.js 中的 insectLibrary，src/index.js 将其导出为 animalLibrary。
export function insectLibrary(gltf, distant = null) {
  const models = readScenes(gltf)
  if (distant) {
    const coarse = readScenes(distant)
    if (models.size !== coarse.size) throw new TypeError('LOD catalogue size mismatch')
    for (const [key, model] of models) {
      const low = coarse.get(key)
      // 远景必须与近景同 key、同比例与脚部锚点，否则切换时轮廓会跳变。
      if (!low || low.span !== model.span || low.foot !== model.foot || model.parts.length !== low.parts.length ||
        model.anchors.skin !== low.anchors.skin || JSON.stringify(model.joints) !== JSON.stringify(low.joints) ||
        JSON.stringify(model.feet) !== JSON.stringify(low.feet) ||
        model.parts.some(p => !low.parts.some(q => q.part === p.part && p.side === q.side &&
          p.role === q.role && p.row === q.row && p.limb === q.limb && p.paddle === q.paddle && p.copies === q.copies &&
          p.pivot.distanceToSquared(q.pivot) < 1e-14))) {
        throw new TypeError('Incompatible LOD: ' + key)
      }
      model.distant = low
      model.radius = Math.max(model.radius, low.radius)
    }
  }
  return models
}
```

代码注释为讲解补充。这个入口把场景数据提升为运行时契约：近远景即使顶点数不同，也必须共享部件语义与锚点。`model.distant` 只在全部校验通过后挂上，避免模型处于半配对状态。

**设计与实践**

资产入口同时也是资产子系统的唯一组件，以下小结覆盖组件与子系统两层。

- **核心设计与不变量**：loader 只做 I/O，`catalog.js` 独占格式校验；一个 `key` 在库中只能对应一套近远景，组不能比库活得更久。==验证失败必须先于任何渲染资源创建==。
- **防住故障**：缺 body、重复部件、未归一化蒙皮、远景 key 或锚点不匹配，都在装载时被拒绝；不会等到切 LOD 时才出现穿模或断裂。
- **可迁移实践**：多级资产可以复用“薄 loader + 厚校验器”。适用条件是资产由多个文件共同描述；最小契约包括稳定 key、部件语义、包围信息、LOD 兼容字段与资源所有权。代价是装载时逐部件与逐顶点检查。
- **简单替代与代价**：单级模型不需要配对，JSON Schema 可替代部分结构检查；但蒙皮权重和几何锚点仍需代码检查。更简单的替代是只做文件名约定，代价是错误延迟到运行时。
- **边界测试**：构造 `span` 不同或缺少 body 的近远景，断言 `animalLibrary` 在创建任何 `AnimalGroup` 之前抛错；再验证只有远景文件时模型仍能创建远景组。预期是前者失败、后者成功且 `stats.far` 递增。

### 动作子系统

动作子系统把物种记录与模型锚点变成可按任意秒求值的姿态。它分为两层：一层选工厂，一层执行具体运动求解。

#### 动作路由

`makeAnimalMotion` 的职责是校验入口并选择家族工厂。输入是 `{ model, phase, ... }`，输出是一个采样函数；它不缓存姿态，也不修改模型。宿主只需要持有一个当前采样器，就能按时间推进。

下表把一长串 `if` 压缩成可读顺序；匹配自上而下、先到先得。

| 顺序 | 条件 | 目标工厂 | 边界说明 |
| --- | --- | --- | --- |
| 1 | `riverbank`、`farmSmall`，或 `burrows && motion === 'amble'` | `makeBankMammal` | 先于 hoof/stride |
| 2 | `mustelids` | `makeMustelid` | 整包专用 |
| 3 | `motion === 'hoof'` | `makeUngulate` | 牛、马、羊等有蹄类 |
| 4 | `kind === 'bird'` | `makeBird` | 鸟类覆盖所有栖息动作 |
| 5 | `twilight`、`freshwater`、`gastropods` | `makeTwilight` 等 | 特殊介质与发光信号 |
| 6 | `stride`、`woodlandEdge`、`bound`、`reptiles`、`mammals`、`litter` | 对应家族工厂 | 步态或身体结构专用 |
| 7 | `motion === 'hop'` 或 `'crawl'` | `makeFrog` / `makeSalamander` | 两栖类 |
| 8 | `core` | 八个命名昆虫工厂 | 旧核心目录 |
| 9 | 其余 | `makeFieldInsect` | 田野昆虫通用路由 |

读图目标：一个物种要进入正确工厂，必须同时满足模型有效、元数据命中，并且前面的判断不截胡。

```mermaid
flowchart TD
  accTitle: 动作路由如何按物种元数据匹配工厂
  A([模型与选项]):::entry --> B{模型与相位有效}:::core
  B -->|无效| X([拒绝无效输入]):::danger
  B -->|有效| C[读取 pack kind motion]:::core
  C --> D{命中家族条件}:::core
  D -->|是| E[[调用家族工厂]]:::async
  E --> F([返回采样器]):::ok
  D -->|否| G[按核心或野外昆虫路由]:::core
  G --> F
```

路由不复制选项，也不做异常包装，它把同一个 `options` 原样交给工厂。前置检查只保证三件事：模型有 `parts`、key 确实在目录中、`phase` 是有限数；`Object.hasOwn` 还避免了把 `__proto__` 之类的键当成物种。优先级就是兼容契约，新增物种时 `pack` 与 `motion` 不能只看字面含义，还要检查整条判断链。

```js
// src/animal-motion.js 的 makeAnimalMotion，注释为讲解补充。
export function makeAnimalMotion(options={}) {
  const {model,phase=0}=options, key=model?.key
  // 入口先拒绝坏模型和非有限相位，避免错误拖到每帧采样才暴露。
  if(!model?.parts || !Object.hasOwn(animalSpecies,key) || !Number.isFinite(phase)) throw new TypeError('Expected an animal model and a finite phase')
  const {pack,kind,motion}=animalSpecies[key]
  // 这里是有序路由：先匹配细分家族，再退回通用门类；顺序本身是兼容契约。
  if (pack==='riverbank'||pack==='farmSmall'||pack==='burrows'&&motion==='amble') return makeBankMammal(options)
  if (pack==='mustelids') return makeMustelid(options)
  if (motion==='hoof') return makeUngulate(options)
  if (kind==='bird') return makeBird(options)
  if (pack==='twilight') return makeTwilight(options)
  if (pack==='freshwater') return makeFreshwater(options)
  if (pack==='gastropods') return makeGastropod(options)
  if (motion==='stride') return makeCarnivore(options)
  if (pack==='woodlandEdge'||motion==='bound') return makeWoodland(options)
  if (pack==='reptiles') return makeReptile(options)
  if (pack==='mammals') return makeMammal(options)
  if (pack==='litter') return makeLitter(options)
  if (animalSpecies[key].motion==='hop') return makeFrog(options)
  if (animalSpecies[key].motion==='crawl') return makeSalamander(options)
  if (pack==='core') return factories[key](options)
  return makeFieldInsect(options)
}
```

条件中的运算符优先级是 `&&` 先于 `||`，因此 `burrows` 只有 `motion === 'amble'` 时才走第一条，其余 burrows 物种继续向下匹配。这种写法很紧凑，也意味着新增物种时不能随意插入链中间。

**设计与实践**

- **核心设计与不变量**：路由是无状态纯分派，==入口必须拒绝无效模型、未知 key 和非有限相位==；返回的采样器才拥有状态。
- **防住故障**：缺少 `parts` 的模型不会到采样器里才崩溃；`Object.hasOwn` 阻止原型链键误命中；所有工厂收到同一份选项，避免路由悄悄改写参数。
- **可迁移实践**：多家族运动系统可用“有序规则表 + 工厂注册”。适用条件是行为差异由有限元数据描述；最小契约是规则优先级、未知项显式报错、选项原样传递。代价是规则顺序需要测试固定。
- **简单替代与代价**：一个 `switch` 也能工作，但包级特例和动作级特例叠加时会迅速失控；更简单替代是每个物种显式注册工厂，代价是新增物种多改一处注册表。
- **边界测试**：对同一个 `key` 构造不同 `pack`/`motion` 组合，断言目标工厂与预期一致且 `options` 未被改写；再传未知 key，断言入口直接抛 `TypeError`。预期是后者不会创建闭包。

#### 动作采样器

```mermaid
classDiagram
  accTitle: 采样器约定与内部状态
  class N0["makeDragonfly"]
  class N1["frame"]
  class N2["AnimalPose"]
  class N3["相位"]
  class N4["上一帧姿态"]
  class N5["脚点"]
  class N6["目标对象"]
  N0 ..> N1 : 接收含 seconds
  N0 ..> N2 : 返回 AnimalPose
  N0 ..> N3 : 内部维护
  N0 ..> N4 : 内部维护
  N0 ..> N5 : 内部维护
  N0 ..> N6 : 可维护
```

采样器是真正的程序化动画实现，例如 `makeDragonfly`、`makeBumblebee`、`makeGroundBeetle`、`makeBird`、`makeCarnivore`、`makeUngulate`。它们共享同一对外契约：接收含 `seconds` 的 frame，返回可提交的 `AnimalPose`；内部可以维护相位、上一帧姿态、脚点或目标对象。

| 用法 | 典型入口 | 输入 | 可观察输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 周期巡逻或飞行 | `makeDragonfly({ water, path? })` | 时间、风、地表或水面 | 位置、朝向、俯仰、滚转、飞行系数、状态 | 无效轨道参数抛 `RangeError` |
| 访问与脱离 | `makeBumblebee({ model, flower, home })` | 花面回调、安全点、时间 | 着陆/逃离状态、位置、接触点、飞行系数 | 花回调返回空时转入逃离，不保留旧落点 |
| 足部步态 | `makeGroundBeetle({ ground, path? })` | 时间、路径、地表 | 六只脚的位置与法线、身体抬升 | 无效 duty/lift 等抛 `RangeError` |
| 多动作鸟类或兽类 | `makeBird({ activity })`、`makeCarnivore({ activity })` | 时间、路径、气候开关 | 翅、腿、头、尾、姿态与活动状态 | 活动名由工厂能力表约束 |

读图目标：一次采样从帧输入出发，经过表面、周期与接触求解，最终写回一个会被复用的姿态对象。

```mermaid
flowchart TD
  accTitle: 一次采样如何从帧输入得到复用姿态
  A([seconds 与 frame]):::entry --> B{输入与信号有效}:::core
  B -->|否| X([拒绝无效输入]):::danger
  B -->|是| S[采样路径与地表]:::core
  S --> P[推进周期相位与动作状态]:::core
  P --> K[求解接触与关节]:::core
  K --> O([写回复用姿态]):::ok
```

采样器把“时间到姿态”的映射封装在闭包里，宿主不需要知道相位公式。`makeBumblebee` 是带状态的例子：花面回调可能在访问中返回空，它会记录切换时刻，把上一帧姿态作为过渡起点，随后抬升并飞向 `home`；`pose.state` 在 `escape`、`landed`、`approach`、`takeoff` 之间切换。花朵失效时，旧落点不会被继续使用。

另一个重要边界是时间回退。`makeBumblebee` 在 `t < last` 时调用 `visit.reset()`，丢弃跨时间跳跃的过渡状态；这让采样器可以响应 seek，而不是只能单向播放。闭包内的 `pose` 与临时向量被复用，调用方拿到的是“借用的姿态”，下一次调用会覆盖它。

```js
// src/motion.js 中 makeBumblebee 的目标失效与时间回退，节选。
function visit(frame) {
  const { seconds: t, wind = still } = frame
  // 时间被拨回过去时丢弃过渡缓存，允许宿主 seek 到任意时刻。
  if (t < last) visit.reset()
  const target = flower(frame), available = !!target
  // 花朵消失或恢复时，以当前姿态作为过渡起点，避免从旧落点硬切。
  if (present !== null && present !== available) {
    changed = t
    previous.position.copy(pose.position)
    previous.forward.copy(pose.forward)
    previous.up.copy(pose.up)
    startBeat = pose.flight
  }
  present = available
  last = t
  const since = t - changed
  const u = mod(t / period + phase / TAU, 1)
  const perched = available ? smooth(0.01, 0.285, u) * (1 - smooth(0.705, 0.955, u)) : 0
  const airborne = 1 - perched
  // 先抬升再飞回安全点，绝不沿用失效的花面坐标。
  if (!available) {
    offset(origin, home, -0.058 + 0.025 * Math.sin(2.4 * t),
      0.082 + 0.013 * Math.cos(3.2 * t), 0.048 * Math.sin(t))
    aim.copy(home.forward).addScaledVector(home.across, 0.6 * Math.sin(t))
  }
  const blend = smooth(0, available ? 1.15 : 0.84, since)
  // 过渡未完成时在旧姿态与目标姿态之间插值。
  if (blend < 1) {
    origin.lerpVectors(previous.position, origin, blend)
    aim.lerpVectors(previous.forward, aim, blend)
    axis.lerpVectors(previous.up, axis, blend)
  }
  pose.landed = available && perched === 1 && blend === 1
  pose.state = !available ? 'escape' : pose.landed ? 'landed' : u < 0.5 ? 'approach' : 'takeoff'
  return pose
}
```

```mermaid
flowchart TD
  accTitle: 时间回退如何清空状态
  N0["时间回退"]
  N1["visit.reset()"]
  N2["present"]
  N3["changed"]
  N4["last"]
  N5["seek 之后"]
  N0 -->|"调用 reset"| N1
  N1 -->|"重置为初始值"| N2
  N1 -->|"重置为初始值"| N3
  N1 -->|"重置为初始值"| N4
  N2 -->|"不带旧值"| N5
  N3 -->|"不带旧值"| N5
  N4 -->|"不带旧值"| N5
```

节选省略了变量声明、`orient` 与飞行/俯仰赋值；注释为讲解补充。关键流程没有改变：目标消失触发逃离分支，过渡用 `blend` 混合旧姿态与新目标，时间回退通过 `visit.reset()` 清空 `present` 与时间缓存。`visit.reset` 的完整实现把 `present`、`changed`、`last` 重置为初始值，因此不会把旧花朵状态带到 seek 之后。

**设计与实践**

- **核心设计与不变量**：每个独立动物一个 sampler，==返回的 pose 与向量只保证在下一次调用前有效==；`t` 回退必须重置过渡状态。
- **防住故障**：目标消失后继续用旧花面坐标会瞬移；不重置上一帧会跨 seek 插值；共享闭包会让两只动物互相覆盖姿态。
- **可迁移实践**：适合有目标绑定、进入/退出过渡的程序化对象。最小契约是“输入时间与环境，输出完整 pose；状态只在闭包内；时间回退可重置”。代价是每个实例保存若干临时向量与上一帧。
- **简单替代与代价**：无目标交互的周期运动可以只用纯函数公式，省掉 `present`/`previous`；但一旦支持目标消失或时间跳转，就必须补状态与重置。
- **边界测试**：让花回调在访问中返回 `undefined`，断言 `pose.state === 'escape'` 且位置朝 `home` 移动；把时间从 5 秒拨回 2 秒，断言不会从 5 秒姿态插值。预期是逃离轨迹不跳变。

**动作子系统设计与实践**

- **分工**：路由解决“谁来做”，采样器解决“怎么做”；前者无状态，后者持有闭包状态。两者共同保证同一模型可以按时间任意求值，而不把动作写进资产。
- **共同保证**：所有动作都落到同一 `AnimalPose` 契约，渲染层不需要认识鸟类、猫科或地甲虫。代价是每个家族维护自己的常数、接触和边界逻辑，新增物种要同时改目录与测试。
- **设计理念与可迁移实践**：把“家族选择”和“家族实现”拆开，适合物种多、动作差异大但输出统一的系统；最小实现需要稳定 pose 契约与有序分派表。
- **边界测试**：对同一只动物交错调用两个采样器，断言姿态互不覆盖；再对每种路由条件各选一个物种，验证 `makeAnimalMotion` 返回的闭包可采样出有限向量。

### 渲染子系统

渲染子系统把姿态变成 GPU 可提交的数据。它分为默认实例化路径与可选远景批处理路径；两者对宿主暴露同一个 `makeAnimalGroup` 接口。

#### 实例化提交

`makeAnimalView` 负责每个相机 pass 的可见性；`makeAnimalGroup` 负责把一批 pose 写入 `InstancedMesh` 的实例矩阵，并统计 visible、near、close、far、culled、triangles、calls。组有固定容量，`place` 不会自动扩容。

| 用法 | 调用方式 | 输入 | 输出与副作用 | 约束 |
| --- | --- | --- | --- | --- |
| 普通实例组 | `makeAnimalGroup(parent, model, capacity)` | 父节点、模型、容量 | 创建组根节点与多行实例网格 | `place` 前必须 `reset` |
| 配对 LOD | 同一入口，模型带 `distant` | 相机视图与 pose | 按距离在 high/low/close 行之间切换 | 需先 `view.update(camera)` |
| 仅远景 | 模型 `lod: 1` 且无 `distant` | pose | 固定用远景行 | 近景细节不可用 |
| 多相机 pass | 每个相机重复 `reset(view)` | 新视图 | 复用同一组与同一批实例对象 | 一个 pass 内先 reset 再 finish |

读图目标：一个组在每帧只允许“重置、收集、提交”三种阶段，任何越序调用都应被拒绝。

```mermaid
stateDiagram-v2
  accTitle: 实例组每帧提交的生命周期
  [*] --> 待重置
  待重置 --> 收集: reset
  收集 --> 收集: place
  收集 --> 已提交: finish
  已提交 --> 收集: reset
  已提交 --> 已释放: dispose
  收集 --> 已释放: dispose
  待重置 --> 已释放: dispose
  已释放 --> [*]
```

| 状态 | 进入条件 | 允许操作 | 拒绝与副作用 |
| --- | --- | --- | --- |
| 待重置 | 刚构造，尚未 reset | `reset(view)`、`dispose()` | `place`、`finish` 抛出需先 reset |
| 收集 | 调用 reset 后，`open=true` | `place(pose)`、`finish()`、`reset(view)`、`dispose()` | 超出 capacity 抛 `RangeError`，已写入实例不回滚 |
| 已提交 | `finish()` 后，`open=false` | `reset(view)`、`dispose()` | `place`/`finish` 拒绝；GPU 更新已排队 |
| 已释放 | `dispose()` 后 | `dispose()` 幂等返回 | `reset` 抛 `Disposed insect group`；根节点已移除 |

`reset` 会清空统计与所有实例计数，重新读取根节点的世界矩阵并求逆，再把世界空间 pose 转成组局部矩阵。若父节点镜像或奇异，逆矩阵或朝向会失效，因此源码直接拒绝。`place` 先按视图剔除，再检查容量与 pose 字段，随后写矩阵；`finish` 才把使用到的区间标记上传。

`finish` 是唯一提交点：它在上传前统计每个网格的 triangles 和 calls，并把空网格隐藏。由于 `reset` 清零统计、`finish` 统一提交，宿主看到的是本 pass 的精确计数，而不是跨帧累计值。

```js
// src/group.js 中 makeInsectGroup 的 reset，节选，注释为讲解补充。
function reset(nextView = null) {
  if (disposed) throw new Error('Disposed insect group')
  view = nextView
  stats.visible = stats.near = stats.close = stats.far = stats.culled = stats.triangles = stats.calls = 0
  root.visible = false
  root.updateWorldMatrix(true, false)
  // 镜像或奇异父矩阵会翻转姿态与法线，直接拒绝而不是静默变形。
  if (!(root.matrixWorld.determinant() > 0)) throw new RangeError('Mirrored or singular parent')
  inverse.copy(root.matrixWorld).invert()
  for (const p of parts) p.mesh.count = 0
  wings?.reset()
  neck?.reset()
  neckFar?.reset()
  open = true
}
```

```js
// src/group.js 中 makeInsectGroup 的 finish，节选，注释为讲解补充。
function finish() {
  if (!open) throw new Error('Call reset() before finish()')
  open = false
  for (const { mesh, triangles } of parts) {
    mesh.visible = mesh.count > 0
    if (!mesh.visible) continue
    mesh.instanceMatrix.clearUpdateRanges()
    mesh.instanceMatrix.addUpdateRange(0, mesh.count * 16)
    mesh.instanceMatrix.needsUpdate = true
    stats.calls++
    stats.triangles += triangles * mesh.count
  }
  wings?.finish(stats)
  neck?.finish(stats)
  neckFar?.finish(stats)
  root.visible = stats.visible > 0
  return stats
}
```

这里没有隐式“帧开始”回调，也没有自动扩容。`place` 抛错后对象仍可能处于收集状态，宿主需要决定是丢弃本帧并重新 `reset`，还是重建一个更大容量的组。

**设计与实践**

- **核心设计与不变量**：==每帧先 reset、后 finish，所有写入在 finish 才上传==；组容量在构造时固定，`stats` 只描述当前相机 pass。
- **防住故障**：忘记 reset 会直接报错；镜像父级不会被悄悄提交；空帧会把根节点隐藏并把 calls 归零。
- **可迁移实践**：适合需要多相机、多视图、可预测计数的实例化系统。最小契约是显式 begin/collect/commit 与固定容量。代价是宿主必须保存组与视图，不能完全依赖框架自动渲染。
- **简单替代与代价**：每只动物一个 `Mesh` 更直观，但几百只时 draw calls 爆炸；可用 Three.js 的 `LOD` 或自定义管理器，但跨相机共享缓冲仍要自己处理。
- **边界测试**：未 reset 直接 `place` 应抛错；`place` 数量为 0 后 `finish` 应返回 `visible=0`、`calls=0` 且根节点隐藏；超出 capacity 时断言抛 `RangeError`，重新 `reset` 后可正常提交。

#### 远景观测批处理

`batchFar` 是 `makeAnimalGroup` 的可选装饰器。它不改变宿主调用方式，而是在构造时把满足条件的远景实例行合并成一个或多个 `SkinnedMesh`；`finish` 时同时提交原实例组与批对象。

| 条件 | 结果 | 原因 |
| --- | --- | --- |
| `batchFar` 为假、`model.anchors.skin` 存在，或没有远景 | 直接返回原组 | 专用皮肤路径或无法批处理 |
| 行不是 coarse、材质透明、非 `MeshStandardMaterial`、带贴图 | 该行继续实例化 | 批处理不改自定义 shader，也不接管贴图采样 |
| 天鹅的 `neck`/`mantle`、蹼足 `feet` | 保留实例化 | 非均匀法线变换在蒙皮与实例化间存在差异 |
| 行数少于 3、顶点超过 65,534、槽位超过 240 | `farBatch` 返回 `null` | 单物种密集群本来就能摊薄 draw call，复制顶点不划算 |
| 鸟类的 body 超过 240 骨但总顶点未超 | 拆成 body 与腿两套骨骼调色板 | 两段腿骨可能把一群鸟推过单批上限 |

读图目标：批处理只接管符合条件的远景行，失败时保持原实例化路径，不改变宿主接口。

```mermaid
flowchart TD
  accTitle: 远景实例何时进入刚性骨骼批处理
  A([创建实例组]):::entry --> B{开启 batchFar}:::core
  B -->|否| I[保留实例化]:::ok
  B -->|是| C{存在远景且非皮肤组}:::core
  C -->|否| I
  C -->|是| D{行数太少或超限}:::warn
  D -->|是| I
  D -->|否| E[[按材质建立刚性批]]:::async
  E --> F([finish 时提交]):::ok
```

批对象由 `makeAnimalGroup` 包装后的 `finish` 驱动。原实例行仍在，只是被批对象在提交时隐藏；`stats.calls` 会扣掉被合并的调用数，再折算成每个批的一次绘制。若没有可见实例，批对象不调用骨架更新，`skin.visible` 为假。

源码按材质收集远景行，并跳过特殊法线部件；随后按行集合建立批。若 `farBatch` 因顶点、骨骼或行数限制返回空，该材质保持实例化。`group.finish` 先执行原提交，再逐个追加 `batch.submit(stats)`。

```js
// src/batching.js 中 makeAnimalGroup 的行筛选与提交包装，节选。
const materials = new Map()
for (const row of group.parts) {
  const mat = row.mesh.material
  // 只收不透明、无贴图的标准材质；其他部件继续实例化。
  if (!row.coarse || mat.transparent || !mat.isMeshStandardMaterial || mat.map) continue
  // 天鹅颈膜与蹼足对非均匀法线变换敏感，保留实例化避免形状偏差。
  if ((model.anchors.airHead && (row.part === 'neck' || row.part === 'mantle')) ||
    (model.anchors.webbed && row.part === 'feet')) continue
  if (!materials.has(mat)) materials.set(mat, [])
  materials.get(mat).push(row)
}
// 省略：模型/参数检查、按材质循环与鸟类双调色板拆分。
const { finish, dispose } = group
group.finish = () => {
  const stats = finish()
  // 批对象在同一帧追加提交，stats 的 calls 由 submit 内部修正。
  for (const b of batches) b.submit(stats)
  return stats
}
```

**设计与实践**

- **核心设计与不变量**：批处理是同一提交协议的可选装饰器，==开启后 draw call 下降，但宿主仍按 reset/place/finish 使用组==。
- **防住故障**：透明材质、带贴图材质、特殊法线部件不会被错误合批；超限时回退实例化，不会悄悄截断实例；空帧不提交蒙皮。
- **可迁移实践**：适合“许多刚性部件共享标准材质”的远景群体。最小契约是每实例独立矩阵、每顶点单骨权重、动态索引与提交前骨架更新。代价是复制顶点数据，内存随 capacity 增长。
- **简单替代与代价**：直接用每个部件一个 `InstancedMesh` 更简单，但不减少部件数量；使用通用实例化库能获得 LOD/剔除，但可能引入额外运行时代码与 API。
- **边界测试**：分别提交 1、5、0、5、2 只星鸲，断言 `stats.triangles` 与普通实例化一致、空帧 calls 为 0、批对象在无实例时不可见；对两套相机连续提交，断言骨骼矩阵不会被上一相机覆盖。

**渲染子系统设计与实践**

- **分工**：视图决定“这一 pose 是否可见”，组决定“用哪一级几何行并写入哪个实例槽”，批处理只在 `finish` 后接管远景行。共同保证宿主不用了解 LOD 与骨骼批处理细节。
- **共同保证**：所有优化都以 `view` 与 `pose` 为边界，==渲染层不重新求解动作，也不改变模型库==。代价是实例组与视图必须按相机 pass 显式管理。
- **设计理念与可迁移实践**：把“可见性”“几何选择”“GPU 提交”拆成三个阶段，适合需要确定性统计的渲染管线；最小实现是一个带容量与 begin/commit 的实例池。
- **边界测试**：同一帧切换两个相机，验证每个相机 pass 的 `stats.visible` 与 `calls` 独立；关闭 `batchFar` 与开启后对比三角形数一致。

### 可选模拟子系统

模拟子系统独立于渲染：它按站点条件筛选物种、维护 actor 与 patch、在固定步长上推进事件，并把插值后的位置交给渲染层。

#### 野生模拟与生态筛选

`animalActivity`/`selectAnimals` 做无渲染依赖的站点筛选；`createWildlife` 创建可步进世界；`makeWildlifeLayer` 把世界状态转成姿态与实例组。宿主可以只引入生态查询，也可以接入完整模拟层。

| 用法 | 入口 | 输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 站点筛选 | `animalActivity(key, site)`、`selectAnimals(site)` | 生物群系、月份、时刻、天气、水与植被等 | 活跃标记、原因、偏好图层；或候选 key 列表 | 未知 key 抛 `RangeError` |
| 步进世界 | `createWildlife(options).step(seconds, context)` | 种子、边界、初始 actor/patch、观察者 | 固定步长推进，返回统计；事件可 drain | 负时间或非法观察者抛 `RangeError` |
| 渲染层 | `makeWildlifeLayer({ world, models, ground })` | 世界、模型库、地表、视图 | 每帧插值姿态并提交组；缺失模型列入 `missing` | 模型未加载时跳过该 actor，不伪造姿态 |

读图目标：模拟按固定节奏推进，渲染层只读取快照并插值，两者不共享帧时钟。

```mermaid
sequenceDiagram
  accTitle: 野生世界推进与渲染取样如何分离
  participant H as 宿主
  participant W as 野生世界
  participant V as 视图
  participant L as 渲染层
  H->>W: step 时间增量
  W->>W: 固定步长推进
  W-->>H: 返回统计与事件
  H->>V: update camera
  H->>L: update view
  L->>W: 读取 actor 快照
  L-->>H: 提交结果与缺失模型
```

`step` 先把外部 `seconds` 累加到 `remainder`，只执行完整的 1/30 秒 tick，再把余数留到下一帧。宿主传 1/60 秒、1/30 秒或 1/120 秒，只要总时钟相同，内部事件序列相同。仓库测试 `test/wildlife.test.mjs` 用 30、60、120 fps 各跑 6 秒，断言 `time`、种群与事件完全一致。

`tickWorld` 还按观察距离与忙碌状态分三级更新：近处每 tick、中央每 3 tick、远处每 15 tick。渲染层读取世界快照并在最近两次位置之间插值，因此模拟频率与显示频率可以不同。世界本身没有 Three.js 对象或 GLB 依赖，适合在无渲染器测试中运行。

```js
// src/wildlife.js 中的 step，节选，注释为讲解补充。
function step(seconds, context = {}) {
  if (!(Number.isFinite(seconds) && seconds >= 0)) throw new RangeError('Expected non-negative elapsed seconds')
  if (context.site) setSite(context.site)
  eye = context.eye ? point(context.eye, 'eye') : null
  players = context.players ?? []
  for (const p of players) {
    point(p, 'observer')
    if (!((p.noise ?? 1) >= 0 && Number.isFinite(p.noise ?? 1))) throw new RangeError('Invalid noise multiplier')
  }
  stats.ticks = stats.moves = stats.decisions = stats.neighbors = 0
  stats.near = stats.middle = stats.far = stats.hidden = 0
  // 外部帧率任意，内部只按 1/30 秒推进；不足一 tick 的时间留到下一帧。
  remainder += seconds
  const frames = Math.floor((remainder + 1e-10) / tick)
  remainder -= frames * tick
  for (let i = 0; i < frames; i++) tickWorld()
  for (const a of actors) {
    stats[a.tier]++
    if (a.hidden) stats.hidden++
  }
  return stats
}
```

**设计与实践**

模拟子系统只有一个组件，以下小结同时覆盖组件与子系统。

- **核心设计与不变量**：==模拟世界只按固定 tick 前进，宿主拥有外部时间与渲染时钟==；`step` 不渲染，`update(view)` 不推进世界。
- **防住故障**：任意帧率不会改变事件顺序；观察者或时间非法会在入口被拒绝；模型未加载时由渲染层报告 `missing`，不会让世界崩溃。
- **可迁移实践**：适合需要无头测试、可重放、渲染频率不固定的模拟。最小契约是“固定 tick、外部时间累加、快照插值、双方不共享可变对象”。代价是状态与插值缓存翻倍。
- **简单替代与代价**：单个动物可直接在渲染循环中按 dt 更新，省掉固定步长与世界缓存；但帧率变化会改变决策和碰撞结果，也难做回放测试。
- **边界测试**：以 30、60、120 Hz 各步进到同一总时钟，断言事件序列与种群一致；传入负数时间或负噪声，断言入口抛 `RangeError`。

## 核心运行链路

下面沿用星鸲群案例，从启动装载追到单帧提交，再对照超容量恢复。图中同步等待、异步加载与提交点分别标出。

### 启动装载

读图目标：近远景文件并行加载，只有全部校验通过后宿主才拿到模型库。

```mermaid
sequenceDiagram
  accTitle: 星鸲分片的装载与配对时序
  participant H as 宿主
  participant L as 装载器
  participant G as GLTFLoader
  participant C as animalLibrary
  H->>L: 请求 farmland
  L->>G: 并行加载近远景
  G-->>L: 两份 GLTF
  L->>C: 校验场景与部件
  C-->>L: 返回模型库
  L-->>H: 交出 Map
  Note over H,C: 校验失败在创建组之前拒绝
```

两个 `loadAsync` 由 `Promise.all` 并行等待，网络阶段是并发的；校验阶段是同步的，且必须等两份 GLTF 都到齐。宿主拿到 `Map` 后再 `get('starling')`，若 key 不存在，错误会在下一步创建采样器或访问 `model.parts` 时暴露；库本身不替宿主检查目标物种是否存在。

```js
// src/loader.js 中的加载入口，注释为讲解补充。
export async function loadInsectWorld(url, distantUrl = null, manager) {
  const loader = new GLTFLoader(manager)
  const [near, far] = await Promise.all([
    loader.loadAsync(String(url)),
    distantUrl ? loader.loadAsync(String(distantUrl)) : null,
  ])
  return insectLibrary(near, far)
}

export function loadAnimalPack(base, pack, manager) {
  const { near, far } = animalPackFiles(pack)
  const prefix = String(base).replace(/\/?$/, '/')
  return loadInsectWorld(prefix + near, prefix + far, manager)
}
```

失败责任方是宿主：它应捕获 Promise 拒绝，并决定是否保留已加载的其他 pack。库在失败时不会返回半成品，也不会替宿主清空全局 GLTF 缓存；`THREE.Cache` 或宿主自己的 manager 由宿主管理。

### 单帧采样与提交

读图目标：一个相机 pass 中，视图裁剪、姿态采样与实例提交严格按 reset、place、finish 顺序发生。

```mermaid
sequenceDiagram
  accTitle: 星鸲群的单帧采样与提交
  participant H as 宿主
  participant V as 视图
  participant S as 星鸲采样器
  participant G as 实例组
  participant R as 渲染器
  H->>V: update camera
  V-->>H: 视锥就绪
  H->>G: reset view
  loop 18 只星鸲
    H->>S: 传入 seconds
    S-->>H: 返回复用 pose
    H->>G: place pose
  end
  H->>G: finish
  G-->>H: visible 与 draws
  H->>R: render
```

`view.update(camera)` 是同步的，只做相机矩阵、视锥与眼睛位置准备；`reset` 同步清空本 pass 计数并计算父级逆矩阵；循环内 `place` 同步写入矩阵，发现不可见时直接跳过；`finish` 才上传实例缓冲并给出统计。真正的 GPU 绘制发生在宿主调用 `renderer.render` 时。

近远景选择发生在 `place` 内部：根据 `view.eye` 到身体的距离，与 `nearSpans * model.span`、`closeSpans * model.span` 比较。阈值按模型自身跨度缩放，同一套视图参数可以同时用于 1 厘米的地甲虫和 2 米长的马。

```js
// 简化示意：宿主循环与 README 最小场景同构，换成 18 只星鸲。
function draw(seconds) {
  view.update(camera)
  flock.reset(view)
  for (const sample of fly) {
    const pose = sample({ seconds })
    flock.place(pose)
  }
  const stats = flock.finish()
  renderer.render(scene, camera)
  return stats
}
```

`fly` 是 18 个独立采样器，不能共用同一个闭包。`pose` 在下一次采样时会被覆盖，不能把引用存进数组供后续帧使用；若宿主需要跨帧保留位置，应在 `place` 前复制所需字段。`::warning[pose 与临时向量会被下一次采样复用，跨帧保存引用会读到新姿态]`

### 超容量与预裁剪恢复

读图目标：视图剔除能减少提交，但不是自动扩容；超容量错误必须由宿主接住并恢复。

```mermaid
sequenceDiagram
  accTitle: 预裁剪与超容量后的恢复责任
  participant H as 宿主
  participant V as 视图
  participant G as 实例组
  H->>V: visible 位置与半径
  alt 超出距离或视锥
    V-->>H: false
    H->>H: 跳过本次提交
  else 仍可见
    V-->>H: true
    H->>G: place pose
    alt 超过容量
      G-->>H: 抛出 RangeError
      H->>H: 停止本帧并重建更大组
    else 容量足够
      G-->>H: 写入实例矩阵
    end
  end
```

`view.visible` 在未 `update` 时会抛错，所以宿主必须把 view 更新放在任何裁剪之前。它先做距离球测试，再做视锥球测试，最后处理星球遮挡；`place` 中同样调用 `visible`，即使宿主没有预裁剪，组也会在内部剔除。但容量检查发生在剔除之后，被剔除的个体不会消耗槽位。

如果仍然超过容量，`place` 抛 `RangeError`，不会自动淘汰旧实例，也不会增大缓冲。宿主可以重建更大的组并重新 `reset`/提交，或者把不可见地块整体提前跳过。仓库文档也建议，密集种群应在采样前按空间单元剔除，而不是把所有 pose 都算出来再交给组。

```js
// 简化示意：pose 级预裁剪与超容量恢复，宿主负责重建策略。
try {
  view.update(camera)
  flock.reset(view)
  for (const sample of fly) {
    const pose = sample({ seconds })
    if (!view.visible(pose.position, model.radius)) continue
    flock.place(pose)
  }
  const stats = flock.finish()
} catch (error) {
  if (!(error instanceof RangeError)) throw error
  // place 超容量后不回滚；销毁旧组并重建更大容量，下一帧从新组提交。
  flock.dispose()
  flock = makeAnimalGroup(parent, model, capacity + 1)
}
```

```mermaid
flowchart TD
  accTitle: 采样前后裁剪的职责差异
  N0["采样"]
  N1["判断是否裁剪"]
  N2["place"]
  N3["后续绘制"]
  N4["宿主保存每只鸟位置"]
  N5["宿主按地块管理"]
  N0 -->|"先采样再判断"| N1
  N1 -->|"未裁剪则进入place"| N2
  N2 -->|"再绘制"| N3
  N1 -->|"裁剪跳过place与绘制"| N3
  N4 -->|"采样前裁剪需提供位置"| N0
  N5 -->|"按地块管理以采样前裁剪"| N0
```

这里先采样再判断，只能节省 `place` 与后续绘制；若要在采样前裁剪，宿主必须自己保存每只鸟的位置或按地块管理。材料没有给出自动扩容或自动驱逐策略，这部分责任在宿主。

## 关键机制与设计取舍

### 机制：支撑脚锚定与地表重采样

读图目标：支撑相先锁定路径中点对应的地表坐标，摆动相只在起落坐标间插值，最后统一按当前时间重采样曲面。

```mermaid
flowchart TD
  accTitle: 支撑相如何锁定地表坐标再重采样
  A([当前时间与路径]):::entry --> B[计算身体朝向与锚点]:::core
  B --> C{支撑相还是摆动相}:::core
  C -->|支撑| D[锁定中点地表坐标]:::core
  C -->|摆动| E[在起落点间插值]:::core
  D --> F[按当前时间重采样地表]:::core
  E --> F
  F --> G([写入脚点与法线]):::ok
```

地甲虫的步态用三足支撑。源码对每只脚反推本次支撑的中点时刻 `lock`，在该时刻用路径朝向把足部局部偏移转成地表坐标；支撑期间一直复用这个坐标，但每帧都用当前时间重新 `ground.sample`。因此曲面滚动、起伏或倾斜时，脚会跟着地表走，却不会在支撑期沿表面滑移。

摆动脚则在中点落点与下一次落点之间插值，并用 `sin(π·swing)²` 抬脚。支撑与摆动都写入 `foot.position` 和 `foot.up`，身体高度再根据各脚相对身体的平均支撑差调整。这里没有全局脚点表，状态都在采样器闭包里的 `pose.feet`。

```js
// src/motion.js 中 makeGroundBeetle 的支撑脚求解，节选，注释为讲解补充。
function anchor(foot, t, out) {
  track(t)
  // 用路径时刻与朝向把足部局部偏移转成地表坐标；锁定后不再叠加身体位移。
  out.set(uv.x + heading.x * foot.x - heading.y * foot.z,
    uv.y + heading.y * foot.x + heading.x * foot.z)
}

return function walk({ seconds: t }) {
  track(t)
  ground.sample(uv.x, uv.y, t, body)
  const beat = t * frequency + phase / TAU
  for (const foot of pose.feet) {
    const progress = mod(beat + 0.5 * foot.tripod, 1)
    // 反推该脚本次支撑的中点时刻，避免支撑过程中脚印随身体漂移。
    const lock = t + (0.5 * duty - progress) / frequency
    anchor(foot, lock, from)
    foot.planted = progress < duty
    foot.lift = 0
    foot.uv.copy(from)
    if (!foot.planted) {
      anchor(foot, lock + 1 / frequency, to)
      const swing = (progress - duty) / (1 - duty)
      foot.uv.lerp(to, smooth(0, 1, swing))
      foot.lift = lift * Math.sin(Math.PI * swing) ** 2
    }
    // 只在锁定的地表坐标上查询当前时刻的曲面，移动地表时脚仍贴地。
    ground.sample(foot.uv.x, foot.uv.y, t, site)
    foot.position.copy(site.position).addScaledVector(site.up, foot.lift)
    foot.up.copy(site.up)
  }
  return pose
}
```

节选省略身体抬升、支撑高度和默认路径。核心不变量是：==支撑期的 `foot.uv` 不随当前时间变化，变化的只是它在当前曲面上的世界位置==。这使移动地表和倒置法线都能参与求解；仓库测试对四块地表、421 个时刻和 162 次网格射线检查，记录的最大脚尖误差为 0.0133 mm。

| 边界 | 源码事实 | 设计取舍 |
| --- | --- | --- |
| 移动曲面 | 锁定逻辑坐标，每帧重采样当前曲面 | 支撑稳定，但每次采样多几次 `path` 与 `surface` 调用 |
| 路径不连续 | 反推中点时刻并取前后路径 | 路径跳变会把脚点一起带跳，采样器不修路径 |
| 身体支撑 | 身体抬升由脚点支撑差求和 | 不负责路线规划与障碍避让，宿主必须给合理行走区 |
| 时间回看 | 采样会读取当前时刻前后路径 | 宿主需保证 `path` 在时间轴两侧有定义 |

若路径在锁定区间内跳变，脚点会跟着跳，这不是地表重采样能修复的。`::warning[锁定的是地表坐标，不是世界坐标；路径断层仍会造成脚点跳变]`

### 机制：镜头距离驱动的三级 LOD

读图目标：可见性先由距离、视锥和星球遮挡决定，再按模型跨度选择远景、标准近景或近景细分层。

```mermaid
flowchart TD
  accTitle: 可见性与三级 LOD 如何选择几何行
  A([更新相机与视锥]):::entry --> C{距离与视锥通过}:::core
  C -->|否| X([剔除]):::danger
  C -->|是| D{超 nearSpans}:::core
  D -->|是| F[远景 low]:::ok
  D -->|否| E{低于 closeSpans}:::core
  E -->|是| G[近景 close]:::ok
  E -->|否| H[近景 high]:::ok
```

`makeAnimalView` 的 `nearSpans` 与 `closeSpans` 是模型 `span` 的倍数，不是米；`maxDistance` 则是世界单位。鸟和昆虫因此可以共享“多少个体长之外换远景”的直觉，同时用 `maxDistance` 控制整个场景的预算。`visible` 还会做线段与球体的遮挡测试，保证贴近地平线的高飞个体不会因为只看球心而被误删。

视图只在 `update(camera)` 时重建视锥与 `eye`，之后 `visible` 重复使用这些临时对象。`ready` 为假时调用 `visible` 会直接抛错，这防止宿主在相机矩阵还是旧值时做裁剪。`maxDistance` 判断加了 `radius`，避免大模型在边界处突然消失。

```js
// src/frame.js 中 makeInsectView 的可见性测试，节选。
visible(position, radius = 0) {
  if (!ready) throw new Error('Call view.update(camera) before culling')
  const d2 = delta.subVectors(position, eye).lengthSq()
  // 用包围球半径放宽距离与视锥测试，避免物体边缘先被裁掉。
  if (d2 > (this.maxDistance + radius) ** 2) return false
  if (!frustum.intersectsSphere(sphere.set(position, radius))) return false
  const p = this.planet
  if (!p || d2 < 1e-15 || p.radius <= radius) return true
  toCenter.subVectors(p.center, eye)
  // 球心可能被地球挡住而高飞个体仍可见，因此测试视线线段到球心的最近点。
  const t = clamp(toCenter.dot(delta) / d2)
  return toCenter.addScaledVector(delta, -t).lengthSq() >= (p.radius - radius) ** 2
}
```

```js
// src/group.js 中 place 的三级几何选择，节选。
const d2 = view ? view.eye.distanceToSquared(body.position) : 0
// 先按模型跨度决定远景，再在未切远景的前提下选择近景细分层。
const far = low && view && d2 > (view.nearSpans * model.span) ** 2
const fine = close && !far && (!view || d2 < (view.closeSpans * model.span) ** 2)
const rows = far ? low.rows : fine ? close.rows : high.rows
if (fine) stats.close++
```

几何行选择在 `place` 内完成：`far` 先于 `fine` 判断，只有不远的个体才可能进入 `close`。若模型没有 `distant`，`far` 始终为假；若只加载远景文件，`makeInsectGroup` 会把 `high` 直接指向粗网格并设置 `farOnly`，所以即使相机很近也不会出现不存在的近景层。

这里没有跨层混合或渐变逻辑，源码只在三组行之间做离散选择；阈值附近可能发生几何跳变，仓库材料未说明平滑过渡策略。宿主可以用更宽的迟滞带或把阈值放到不显眼位置，但那属于宿主策略。`::warning[换 LOD 是离散切行，不是渐变；阈值附近需要宿主自行处理观感]`

### 机制：远景观测的刚性骨骼批处理

读图目标：把每个远景实例变成一根骨骼，用标准 `SkinnedMesh` 承载整组，并用动态索引只绘制占用槽位。

```mermaid
flowchart TD
  accTitle: 远景实例如何被压成单个刚性蒙皮网格
  A([远景实例行]):::entry --> B{材质与容量检查}:::core
  B -->|失败| X[回退实例化]:::warn
  B -->|通过| C[复制顶点与索引]:::core
  C --> D[每实例生成一根骨骼]:::core
  D --> E[(动态索引缓冲)]:::store
  E --> F[提交时写入骨骼矩阵]:::core
  F --> G([单网格一次绘制]):::ok
```

`farBatch` 把同一材质下每个实例的顶点复制进一个大几何，把每个实例的局部矩阵写进一根独立 `Bone` 的 `matrixWorld`，并把每个顶点的 `skinIndex` 指向该骨骼、`skinWeight` 设为 1。标准蒙皮着色器因此能一次画完全部实例，不需要为每个实例上传实例矩阵，也不需要自定义 shader。

索引缓冲是动态的：构造时先按“所有槽位都占用”准备源索引，`submit` 时只把当前 `mesh.count` 对应的那段拷进绘制索引，并设置 `drawRange`。因此 0 个实例不提交，增删可见数量时索引会更新；槽位数量不变时跳过索引上传。

| 边界 | 处理方式 | 影响 |
| --- | --- | --- |
| 顶点属性不满足批处理要求 | `farBatch` 直接返回空 | 保持实例化，不强行套 shader |
| 超过 240 根骨骼或 65,534 个顶点 | 不建立该批 | 复制顶点带来内存与 16 位索引限制 |
| 同一显示帧第二台相机 | 每次 `submit` 调用 `skeleton.update()` | 防止读到上一相机的骨骼矩阵 |
| 可见槽位变化 | 重写索引并设置 `drawRange` | 无实例时不提交，不浪费一次空绘制 |

```js
// src/batching.js 中 farBatch 的骨架建立与提交，节选，注释为讲解补充。
const skeleton = new Skeleton(bones)
const skin = new SkinnedMesh(g, rows[0].mesh.material)
skin.name = group.model.key + '/far'
skin.bindMode = DetachedBindMode
skin.bind(skeleton, new Matrix4())
skin.visible = skin.frustumCulled = false
group.root.add(skin)

function submit(stats) {
  let calls = 0, changed = false
  for (const entry of layout) {
    const { mesh, offset } = entry
    if (entry.last !== mesh.count) changed = true
    if (!mesh.count) continue
    calls++
    mesh.visible = false
    // 每个实例矩阵直接成为一根刚性骨骼的世界矩阵。
    for (let j = 0; j < mesh.count; j++) mesh.getMatrixAt(j, bones[offset + j].matrixWorld)
  }
  skin.visible = calls > 0
  if (!calls) return
  // 同一显示帧可能为第二台相机重新提交，不能依赖渲染器每帧只更新一次骨架。
  skeleton.update()
  stats.calls -= calls - 1
  if (!changed) return
  let used = 0
  for (const entry of layout) {
    const { mesh, start, size } = entry
    entry.last = mesh.count
    if (!mesh.count) continue
    const length = mesh.count * size
    index.array.set(source.subarray(start, start + length), used)
    used += length
  }
  g.setDrawRange(0, used)
  index.clearUpdateRanges()
  index.addUpdateRange(0, used)
  index.needsUpdate = true
}
```

这里有两个容易被忽略的竞态边界。第一，渲染器通常在每帧更新一次骨架；同一显示帧内用第二台相机再次提交时，批对象必须自己调用 `skeleton.update()`。第二，`stats.calls` 在原始实例组中已经计过每个部件，批处理要减去被合并的调用，再加回每个批的一次调用。

```mermaid
classDiagram
  accTitle: 刚性骨骼批处理的限制与替代
  class N0["刚性骨骼批处理"]
  class N1["蒙皮预算"]
  class N2["数据复制"]
  class N3["预期可见数量"]
  class N4["默认实例化"]
  class N5["第三方实例蒙皮库"]
  class N6["属性布局与维护面"]
  N0 ..> N1 : 单批限240骨骼与65534顶点
  N0 ..> N2 : 每实例复制一份顶点数据
  N0 ..> N3 : 建议容量贴近
  N0 ..> N4 : 密集单物种群组可选用
  N0 ..> N5 : 更通用的替代方案
  N5 ..> N6 : 引入额外属性布局与维护
```

限制来自蒙皮预算与数据复制：单批最多 240 根骨骼、65,534 个顶点，每个实例复制一份顶点数据。仓库文档因此建议容量贴近预期可见数量，密集单物种群组用默认实例化可能更省。更通用的方案是使用支持实例蒙皮的第三方库，但那会引入额外属性布局、兼容性和维护面。`::success[18 只星鸲的测试中，batchFar 把远景绘制从 10 次降到 2 次，三角形数保持 20,412]`

## 实践建议与设计启示

### 最小接入与部署边界

最小宿主是纯浏览器结构：静态站点提供近远景 GLB，浏览器内完成装载、姿态计算和实例提交，Three.js 渲染器负责最终绘制。没有后端服务、数据库或跨进程协议。

```mermaid
flowchart TD
  accTitle: 最小宿主的浏览器与静态资源边界
  subgraph Host[浏览器宿主]
    Scene([宿主渲染循环]):::entry
    Loader[loadAnimalPack]:::core
    View[makeAnimalView]:::core
    Group[makeAnimalGroup]:::core
  end
  subgraph Static[静态文件服务]
    Near[(近景 GLB)]:::store
    Far[(远景 GLB)]:::store
  end
  GPU[Three.js 渲染器]:::external
  Near --> Loader
  Far --> Loader
  Loader --> Group
  Scene --> View
  View --> Group
  Group --> GPU
```

部署时需要复制近景与远景两个 GLB 到同一公开目录，并让 `base` 指向该目录。若只做远景观测，可以只部署远景文件；若使用 `animajs/loader`，要保证宿主的 Three.js 版本满足 `>=0.185.1 <0.188.0`，并使用宿主自己的 Three.js 实例，避免打包出两份 Three.js。

```js
// README 快速开始的最小宿主，注释为讲解补充。
import {
  makeSurface, makeAnimalMotion, makeAnimalView,
  makeAnimalGroup, disposeAnimalLibrary
} from 'animajs'
import { loadAnimalPack } from 'animajs/loader'

const models = await loadAnimalPack('/animals', 'waterbirds')
const model = models.get('mallard')
const swim = makeAnimalMotion({ model, activity: 'swim', water: makeSurface() })
const ducks = makeAnimalGroup(scene, model, 1)
const view = makeAnimalView({ nearSpans: 6, maxDistance: 60 })

function draw(seconds) {
  // 先更新视锥，再开始本 pass 的提交。
  ducks.reset(view.update(camera))
  ducks.place(swim({ seconds }))
  ducks.finish()
  renderer.render(scene, camera)
}

function dispose() {
  // 先释放实例组，再释放共享模型库；顺序反了会提前销毁共享资源。
  ducks.dispose()
  disposeAnimalLibrary(models)
}
```

把示例中的 `waterbirds`/`mallard` 换成 `farmland`/`starling`，给每只鸟各建一个飞行采样器，再创建容量为 18 的组，就是前文的星鸲主案例。`draw` 中的顺序不能交换：`view.update` 必须在 `reset` 前，`place` 必须在 `finish` 前，`finish` 后不再接受新 pose。

### 选型决策

读图目标：先用行为需求决定是否引入模拟层，再按镜头与远景占比决定资产与批处理策略。

```mermaid
flowchart TD
  accTitle: 动画接入方式的选型决策
  A([开始选型]):::entry --> B{需要行为模拟}:::core
  B -->|是| W[使用野生模拟层]:::ok
  B -->|否| C{镜头会靠近}:::core
  C -->|否| F[只加载远景文件]:::ok
  C -->|是| D{远景占比高}:::core
  D -->|是| P[成对文件加批处理]:::ok
  D -->|否| I[成对文件加实例化]:::ok
```

| 场景 | 选择 | 原因与代价 |
| --- | --- | --- |
| 单只近景主角，无行为模拟 | 单个采样器，跳过组或只建容量 1 的组 | 零批量开销；但多相机与大量实例时不适合 |
| 镜头会靠近的鸟群、兽群 | 加载成对 GLB，使用视图 LOD | 带宽与常驻内存翻倍，换来近景细节 |
| 永远在远处的群体 | 只加载远景文件 | 文件小、内存低；失去近景细节且 `lod` 固定 |
| 大量远景刚性部件 | 开启 `batchFar` | draw calls 下降；顶点数据按容量复制 |
| 需要捕食、繁殖、庇护所 | 野生模拟层 | 获得固定步进与事件；需维护 site、patch、观察者和模型流式加载 |

### 排障路径

读图目标：把“看不到、调用多、位置错”三类症状分别导向最小检查项，而不是盲目调参数。

```mermaid
flowchart TD
  accTitle: 三个高频症状的排障顺序
  A([复现并记录症状]):::entry --> B{症状类型}:::core
  B -->|看不到| C[核对可见统计]:::warn
  B -->|调用多| D[核对远景批处理]:::warn
  B -->|位置错| E[核对父级矩阵]:::warn
  C --> F[检查视锥与距离]:::ok
  D --> G[检查容量与行数]:::ok
  E --> H[检查是否镜像或奇异]:::ok
```

| 可观察症状 | 首先检查 | 预期结果与下一步 |
| --- | --- | --- |
| `stats.visible` 为 0 | 是否先调用 `view.update(camera)`；位置是否超出 `maxDistance + radius`；是否被视锥或星球遮挡 | 更新后应可见；否则检查相机矩阵与位置坐标系 |
| draw calls 没有下降 | 是否开启 `batchFar`；目标行是否 coarse；材质是否透明、带贴图或非 Standard；行数是否少于 3；顶点/骨骼是否超限 | 不满足时回退实例化是预期行为；满足后对比普通组应减少 calls |
| 模型整体跳变或朝向翻转 | 父节点是否有负 scale 或奇异矩阵；`reset` 调用顺序是否正确 | 源码会拒绝镜像/奇异父级；修正后同一姿态应稳定 |
| pose 使用 `seconds` 但画面卡住 | 是否把 pose 引用缓存到下一帧；多个动物是否共用同一个采样器 | 每只动物独立采样并在当帧提交；复制需要跨帧保留的字段 |
| 装载时报模型不兼容 | 近远景的 `key`、`span`、`foot`、部件名、锚点、`joints`、`feet` 是否一致 | 修正资产或重新生成远景包；不要绕过校验 |

排障时优先看 `stats` 与浏览器控制台中的具体异常消息。源码会在越序、超容量、非法 pose 和镜像父级时给出不同错误类型，区分它们比继续加视角或容量更有效。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 315 个物种、52 个 GLB 分片，物种记录与动作代码分离 | 资产只描述形态与锚点，动作在运行时求解 | 替换 `AnimalSpecies` 字段与部件命名；为自有骨架重写校验规则 | 用错误 LOD 触发装载失败；用同一模型验证多个动作采样器 |
| 一个 router 用 `pack`/`kind`/`motion` 选工厂 | 元数据驱动 + 显式优先级，未知项快速失败 | 新家族的优先级要与通用规则隔离；不要把顺序依赖藏在注释里 | 为每条规则构造样本，断言工厂匹配且选项未被改写 |
| 地甲虫在移动/倾斜表面保持支撑脚 | 接触键锁在逻辑地表坐标，法线每帧重采样 | 平坦静态世界可简化为锁世界 x/z；移动平台仍需曲坐标或局部坐标 | 移动并翻转地表，断言支撑期坐标不变、世界位置随地表更新 |
| 相机距离按模型 span 归一化 | 阈值与个体大小解耦；可见性判定先于几何选择 | 换模型尺度后重测 `nearSpans`/`closeSpans` 与绝对预算 | 在阈值两侧移动相机，断言 `near/close/far` 与三角形数变化 |
| 远景实例超过 240 骨或 65,534 顶点即回退 | 优化必须可失败、可回退，不能改变宿主 API | 换渲染后端时检查索引类型与蒙皮限制；调整容量与材质条件 | 对比批处理与普通实例化的三角形、顶点坐标、空帧 calls 与双相机提交 |
| 世界按 30 Hz 固定 tick，渲染可任意帧率 | 逻辑时间与显示时间分离，事件可重放 | 改 tick 频率后重跑 30/60/120 fps 一致性测试；调更新分层阈值 | 同一总时钟下断言事件序列一致；非法时间输入被拒绝 |

### 已知限制与可简化部分

| 限制或边界 | 影响 | 应对 |
| --- | --- | --- |
| 104 个标准 GLB 约 272 MB，远景 52 个合计约 16.8 MB | 全量加载不适合首屏；移动端内存压力大 | 按 pack 流式加载；远景观测只带远景文件；及时释放不用的 library |
| 批处理只接受 opaque、无贴图的 `MeshStandardMaterial` 且顶点有 3 分量颜色 | 透明翅膀、带贴图雕塑、特殊法线部件无法合并 | 保留实例化；若必须降 draw call，需要自定义 shader 或重新设计资产 |
| 单批 240 骨、65,534 顶点 | 大型鸟群可能拆成两个批次或回退 | 容量贴近可见数量；对比默认实例化；必要时按材质/部件拆分 |
| LOD 选择是离散的，源码未见跨层混合 | 阈值附近可能出现轮廓跳变 | 把阈值放到不显眼位置，或在宿主侧做淡入/淡出；这是宿主策略 |
| 脚部求解依赖曲面的 `sample` 与连续路径，不负责路线规划 | 地形断层、路径跳变会导致脚点异常 | 宿主限制可行走区域，提供连续路径与平滑地表；在边界处测试 |
| 资源所有权由宿主管理，`disposeAnimalLibrary` 不检查组是否仍存活 | 先释放 library 会让组读取已销毁资源 | 建立“组先于库”的清理顺序；在多 tile 场景中由单一 owner 释放 |

```mermaid
flowchart TD
  accTitle: 去掉 view 的简化条件与代价
  N0["单只主角且无需批量渲染"]
  N1["采样器"]
  N2["姿态"]
  N3["view/group"]
  N4["宿主"]
  N5["相机裁剪"]
  N6["place容量错误"]
  N0 -->|"可只调用"| N1
  N1 -->|"直接读取姿态"| N2
  N0 -->|"不必创建"| N3
  N3 -->|"去掉后失去测试边界"| N4
  N4 -->|"宿主自行处理"| N5
  N4 -->|"宿主自行处理"| N6
```

可以简化的部分同样明确。只有单只主角且不需要批量渲染时，可以只调用采样器，直接读取姿态，不必创建 view/group；静态平地可以不实现曲坐标锁定；不需要行为编排时可以不引入 `ecology`/`wildlife`；单级资产可以只保留 `animalLibrary` 的近景校验。简化的代价是失去对应的可测试边界：例如去掉 view 后，宿主必须自己处理相机裁剪与 `place` 的容量错误。

## 参考来源

### 相关高星 GitHub 仓库

- [mrdoob/three.js](https://github.com/mrdoob/three.js)：Three.js 官方仓库，用于核对 `InstancedMesh`、`SkinnedMesh` 与 GLTF 加载的运行时边界。
- [majidmanzarpour/threejs-procedural-animals](https://github.com/majidmanzarpour/threejs-procedural-animals)：完全在运行时由代码生成动物、骨架与 IK 的对照实现，可用于比较“预生成 GLB + 程序化动作”与“代码自建模型”两种路线。
- [agargaro/instanced-mesh](https://github.com/agargaro/instanced-mesh)：为 Three.js 增强实例化能力的通用库，覆盖逐实例裁剪、LOD 与蒙皮，可作为自定义批处理之外的替代方案。

### 相关深度文章与官方资料

- [Three.js InstancedMesh 文档](https://threejs.org/docs/#api/en/objects/InstancedMesh)：说明实例矩阵与实例化绘制的基本契约，帮助理解 `place` 写入 `setMatrixAt` 的行为。
- [Three.js SkinnedMesh 文档](https://threejs.org/docs/#api/en/objects/SkinnedMesh)：说明骨骼绑定与蒙皮网格的关系，帮助理解 `farBatch` 如何把实例变成刚性骨骼。
- [Khronos glTF 2.0 规范](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html)：给出 `JOINTS_0`、`WEIGHTS_0` 与 skin 的定义，帮助核对模型库校验蒙皮权重的依据。
