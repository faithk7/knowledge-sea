---
slug: gelatin-field-ir-mcp-architecture
title: Gelatin 架构导读：一份场图、三端执行与可回滚的场景事务
summary: 沿一条从材质定义到无头静帧的真实链路，拆解 Gelatin 如何用统一场图驱动 WGSL、GLSL 与 CPU，用 revision 和哈希守住场景补丁，并把 Agent 验证收进只写 PNG 的 MCP 沙箱。
topics:
- open-source
- mcp
tags:
- architecture
- sandbox
- gltf
- typescript
- meshlets
language: zh
status: published
access: free
published_at: 2026-12-24T09:25:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/iancadle/gelatin
  references: []
  generated_at: 2026-12-24T09:47:09.451Z
---

Gelatin 是一个零运行时依赖的 JavaScript 3D 引擎，同时提供 WebGPU、WebGL 2、CPU 软件渲染和可选的 WASM SIMD 内核。本文不逐项罗列渲染特性，而是沿一条可复现的路径深入：定义程序化材质，修改场景 JSON，校验补丁，再用无头渲染看到结果。

## 核心结论

| 结论 | 对应机制 |
| --- | --- |
| 统一场图先于后端 | `defineMaterial` 把 JavaScript 表达式变成类型化图，同一份分析结果驱动 WGSL、GLSL 和 CPU，不是维护三套材质 DSL |
| 场景是可回滚的事务日志 | `planPatch` 在克隆文档上模拟，不新增阻断冲突才生成候选 IR 和逆补丁；`undoPatch` 用 revision 与内容哈希确认回退正确 |
| 约束求解不依赖输入顺序 | 规则按固定优先级和内容排序，再按依赖图求解；成环规则被报告并剔除，而不是让整个场景无解 |
| Agent 验证走受限文件面 | MCP 输入内联、服务端无持久场景；`render_still` 默认软件渲染，写盘前校验 PNG 路径与真实目录 |
| 一致的是语义，不是逐位结果 | GPU 用 `f32`，CPU 用 JavaScript 数值；仓库用容差测试约束一致，材料没有给出任意图的逐位等价证明 |

## 背景

浏览器 3D 的难点不只是把三角形画出来。WebGPU 与 WebGL 2 的能力不同，CPU 侧还要能在没有显卡的 CI 和 Agent 环境里得到可观察结果，材质、场景编辑和验证很容易各自长出一套状态。

Gelatin 的应对方式是把作者意图压缩成几种可序列化的中间物：**场图**描述材质和位移，`gelatin.ir.v1` 描述对象、约束、引脚和补丁，MCP 只在这些中间物上提供检查与渲染工具。本文关注的正是这条“意图如何变成可验证结果”的链路。

## 深入分析

```mermaid
flowchart TD
  accTitle: 核心链路按什么顺序展开
  N0["系统边界"]
  N1["组件拆分"]
  N2["补丁与静帧"]
  N3["运行时追踪"]
  N4["可迁移机制"]
  N0 -->|"先看边界"| N1
  N1 -->|"再拆组件"| N2
  N2 -->|"沿补丁与静帧追踪"| N3
  N3 -->|"最后抽取机制"| N4
```

下面的顺序对应一条实际工作流：先看系统边界，再拆组件，随后沿补丁与静帧追踪运行时，最后抽取可迁移的机制。仓库还有网格简化、世界流送、动画、物理等可选模块，它们从子路径导出，不进入本文这条核心链路。

## 系统全景

```mermaid
flowchart TD
  accTitle: 台灯修改怎样检查渲染结果
  N0["Agent"]
  N1["程序化图"]
  N2["planPatch"]
  N3["台灯场景"]
  N4["gelatin_render_still"]
  N5["PNG"]
  N6["覆盖率判断"]
  N0 -->|"定义材质"| N1
  N0 -->|"修改台灯位置"| N2
  N1 -->|"提供材质"| N3
  N2 -->|"失败不污染原场景"| N3
  N3 -->|"请求渲染"| N4
  N4 -->|"仅写指定目录的 320x240 PNG"| N5
  N5 -->|"无显卡查裁掉或过小"| N6
```

设想一个团队用 Agent 修改“桌面上的台灯”：材质由程序化图定义，台灯位置由一个 `planPatch` 修改，改完调用 `gelatin_render_still` 生成 320×240 的 PNG，并用覆盖率判断台灯是否被裁掉或小到看不清。约束是：不装显卡也要能检查，补丁失败不能污染原场景，渲染只允许往指定目录写 PNG。

```mermaid
flowchart TD
    accTitle: 从补丁到静帧的组件与进程边界
    subgraph Author[调用方进程]
        AG([Agent 客户端]):::entry
        MC([MCP 服务]):::entry
        IR[(IR 文档)]:::store
        FG[场图编译器]:::core
    end
    subgraph Solve[引擎与文档]
        GM[几何生成]:::core
        CS[约束求解]:::core
    end
    subgraph Run[执行端]
        WG[WebGPU 渲染]:::external
        SW[软件渲染]:::async
    end
    AG -->|调用工具| MC
    MC -->|提交补丁| IR
    MC -->|请求静帧| SW
    IR --> GM
    GM --> CS
    CS --> WG
    CS --> SW
    FG --> WG
    FG --> SW
```

图中的依赖方向是单向的：场景文档不知道渲染器，场图编译器不知道对象 id，MCP 也不直接改磁盘上的场景文件。WebGPU 与软件渲染是两个可替换的执行端，场景经过同一套几何和约束步骤后才到达它们。

后文用 `render_still` 指代这个工具，省略 `gelatin_` 前缀；全景图把调用方拆成 Agent 客户端和 MCP 服务两个参与者。

| 子系统 | 组件 | 主要职责与接口 | 调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 创作编译 | 场图编译器 | `defineMaterial` 把 builder 变成 `MaterialDesc`；内含图分析、类型检查、三端发射 | 场景作者、viewer | builder 到材质描述、WGSL、GLSL、CPU 求值器 | 图与 uniform 归 `MaterialDesc`；GPU 资源归渲染器 | `src/field/index.mjs` 的 `defineMaterial`；`src/field/ast.mjs` 的 `analyzeFieldGraph` |
| 场景事务 | IR 文档和补丁 | `createIR`、`planPatch`、`applyPatch`、`undoPatch`；校验、影响分析、逆补丁 | 作者、CLI、MCP | JSON 到规范 IR、冲突、影响范围、逆补丁 | revision、patches、tombstones、pins 归 IR | `src/ir/index.mjs` 的 `plan`；`src/ir/document.mjs` 的 `readIR` |
| 场景事务 | 约束求解 | `solveConstraints` 和 `constrain.*`；放置、朝向、间隙、齿轮关系和冲突 | IR 构建、lint | 节点和规则到变换、位置、OBB、冲突 | 求解结果不写回规则；节点状态仍归文档 | `src/constraints/index.mjs` 的 `solveConstraints` |
| 验证接口 | Linter 和 MCP | `lintScene`、`startMcpServer`；诊断、dry-run、渲染、步行与仿真工具 | Agent 客户端、CLI | 内联场景或 IR 到诊断、补丁结果、PNG | 工具调用无持久场景；只写输出 PNG | `src/agent/mcp.mjs` 的 `toolRenderStill`；`src/agent/linter.mjs` 的 `lintScene` |
| 执行边界 | Viewer 和三级后端 | `mountViewer`；WebGPU、WebGL 2、软件渲染及能力降级 | 浏览器、MCP | 场景和相机到帧、PNG | GPU 和 canvas 资源归 renderer | `src/viewer/index.mjs` 的 `mountViewer`；`src/viewer/software.mjs` 的 `renderSoftware` |

把职责分开的直接收益是复用：`src/field` 不导入场景，同一张材质图既能服务 WebGPU 片元着色，也能被 CPU 采样和软件渲染使用；`src/ir` 不导入 WebGPU，因此 CI、CLI 和浏览器对同一补丁得到相同冲突。

反之，把材质编译塞进场景对象，或让 MCP 直接写场景文件，会分别失去跨后端复用和补丁事务的可回滚性。

根入口只导入核心功能；`gltf`、`anim`、`sim`、`fx`、`meshlet`、`world`、`bake` 等域通过 `package.json` 的独立子路径导出，按需加载。这条约束让首屏不必为未使用的渲染特性付出体积，代价是跨域功能需要显式组装。

```js
import { createIR, constrain, planPatch } from '@gelatin/engine';

const doc = createIR({
  base: {
    deck: { generator: 'bevelBox', params: { width: 4, height: 0.3, length: 2, bevel: 0.02 } },
    lamp: { generator: 'cylinder', params: { radius: 0.12, height: 0.6 }, pos: [1.2, 0, 0] },
  },
  layout: { constraints: [constrain.ground('deck'), constrain.on('lamp', 'deck')] },
});
// 带上 baseRevision，陈旧写入才会被拒绝
const plan = planPatch(doc, { baseRevision: doc.revision, ops: [{ op: 'set_param', target: 'lamp', pos: [1.4, 0, 0] }] });
```

可以把这条不变量写进设计评审：::principle[编译、事务、执行三层各有唯一所有者，才能让同一份意图在不同后端和进程里被复现。]

## 核心组件逐一拆解

### 子系统一：创作编译层

这一层只回答两个问题：builder 能表达什么，以及同一张图如何变成可执行的代码。它不持有场景、相机或 GPU 资源，也不处理对象之间的空间关系。

#### 组件：图构建与类型化分析

`defineMaterial` 的 builder 只运行一次，随后进入**类型化表达式图**。这一步解决的是“作者写的是 JavaScript，但 GPU 需要强类型和静态控制流”的矛盾；边界止于生成规范图和 `MaterialDesc`，不负责分配 GPU buffer。

| 用法 | 触发条件与入口 | 输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 普通 PBR 材质 | `defineMaterial(builder)`，不返回位移或控制流 | builder 中 `fbm(pos.mul(3.5), 4)` 等表达式 | `color`、`roughness`、`height` 等通道；CPU 采样默认值；WGSL 和 GLSL | 非法类型、未知通道、非有限常量抛出 `TypeError` 或 `RangeError` |
| 顶点位移与自动法线 | builder 返回 `positionOffset`、`vertexNormal` 或使用 `Var` 和 `If` | 含 `fbm` 的位移表达式或 `Var` 循环 | 顶点阶段、表面阶段、自动法线和位移上界 | 作用域逃逸、循环超限、位移无有限上界会抛错或给出诊断 |
| 图内控制流 | 使用 `Var`、`If`、`Loop`、纹理采样 | 词法作用域内的变量和循环 | 发射成 GPU 分支或固定上限循环 | 变量逃逸声明块、循环外 `Break`、重复 `Else` 会抛出作用域错误 |

```mermaid
classDiagram
    accTitle: 场图编译器中的真实类型与对象关系
    class Expr {
        +op
        +type
        +args
        +key
    }
    class VarExpr {
        +read()
        +assign()
    }
    class LoopIndexExpr {
        +toFloat()
    }
    class ScopeRecorder {
        +rootBlock
        +stack
        +recordIf()
        +recordLoop()
    }
    class MaterialDesc {
        +id
        +hash
        +isDynamic
        +fieldGraph
    }
    class FieldGraph {
        +wgsl
        +glsl
        +cpu
        +uniformLayout
    }
    Expr <|-- VarExpr
    Expr <|-- LoopIndexExpr
    ScopeRecorder ..> VarExpr : declares
    MaterialDesc *-- FieldGraph
    FieldGraph ..> Expr : holds AST
```

图中 `Expr`、`VarExpr`、`LoopIndexExpr`、`ScopeRecorder` 是真实类；`MaterialDesc` 和 `FieldGraph` 是普通对象形状，用 UML 表达结构归属。连线对应 `declareVar`、作用域句柄和 AST 持有关系。

类型与作用域都在构造期由运行时检查：`Expr` 拒绝非法常量和 `bool` 混算，`commonType` 只允许标量提升，同名 `uniform` 必须同型；`VarExpr` 检查声明块是否仍在作用域栈中。==构图期失败更便宜。==

```js
// src/field/index.mjs · defineMaterial（节选，注释为讲解补充）
if (typeof builderFn === 'function') {
  const built = createVertexFieldContext(opts);
  raw = builderFn(built.ctx);
  // 判断是否走控制流/位移编译路径：出现语句、纹理采样或顶点通道都算
  const hasVertexOrControl = Boolean(
    built.scope.rootBlock.statements.length > 0 ||
    built.scope.texSampleCounter > 0 ||
    (raw && typeof raw === 'object' && (
      raw.positionOffset != null ||
      raw.vertexNormal != null ||
      Object.values(raw).some(hasVInput) ||
      // POM 路径会用到高度导数
      (wantPomRoute && Object.values(raw).some(hasDerivNode))
    ))
  );
  if (hasVertexOrControl) vtxPreBuilt = { ...built, rawOut: raw };
}
```

```mermaid
flowchart TD
  accTitle: 最小契约如何决定发射器
  N0["builder"]
  N1["仅返回颜色"]
  N2["循环和位移"]
  N3["完整构图"]
  N4["统一校验"]
  N5["运行时路由"]
  N6["发射器"]
  N0 -->|"可只返回颜色"| N1
  N0 -->|"也可返回循环位移"| N2
  N1 -->|"纳入构图"| N3
  N2 -->|"纳入构图"| N3
  N3 -->|"再统一校验"| N4
  N4 -->|"运行时检查"| N5
  N5 -->|"决定发射器"| N6
```

路由逻辑是运行时检查，因为同一个 builder 可以只返回颜色，也可以返回循环和位移。这样少了一个公开 API，代价是每次定义材质多一次图遍历；若要更简单，可拆出独立的 `defineVertexMaterial`，但两套 builder 会漂移。最小契约是**先完整构图，再统一校验，最后由路由决定发射器**。

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计 | 用 `Expr` 的 `op`、`type`、`args`、`key` 构成可哈希、可去重的图；变量和循环由 `ScopeRecorder` 记录成显式块 |
| 必须保持的不变量 | 任一常量有限且在 `f32` 范围内；同一张图里同名 `uniform` 的类型和默认值一致；变量不能离开声明块 |
| 防止的具体故障 | 把 `NaN` 常量、布尔混算、跨块变量逃逸推迟到 shader 运行期才暴露；或者三端对同名字段给出不同布局 |
| 适用条件 | 需要用一门作者 API 同时生成材质、位移和 CPU 采样，并且要保留源码定位信息 |
| 代价 | 构图期额外遍历和哈希；没有 TypeScript 静态类型，错误要等运行 `defineMaterial` 才出现 |
| 更简单的替代 | 单一后端、单一材质模型时，直接用字符串拼 WGSL 或 GLSL，不必引入 AST 和类型检查 |
| 最小实现保留的契约 | 先建图、后校验、再发射；所有常量和 uniform 在进入发射器前完成规范化 |
| 边界测试 | 用同一个材质分别在正常环境和禁用 `new Function` 的环境定义，断言定义期不调用 `Function`，且 CPU 结果在容差内一致；仓库的 `test/hardening.test.mjs` 已覆盖这一边界 |

#### 组件：三端发射与 CSP 安全运行时

发射器的职责是把已经校验过的图降为具体语言，不是重新解释语义。WGSL、GLSL 和 CPU JS 共享 `analyzeFieldGraph` 的拓扑节点、已用 uniform 和常量布局；差异集中在语法、内置函数名和运行时能力。

| 用法 | 触发入口 | 输入 | 输出 | 失败与降级 |
| --- | --- | --- | --- | --- |
| 编译材质 | `defineMaterial` 最终调用 `compileField` | 规范化的通道图和选项 | `wgsl`、`glsl`、`cpu`、uniform 列表和 std140 布局 | 未知算子或发射器不支持的结构抛出；后端管线构建失败由渲染层处理 |
| 生成顶点阶段 | `compileVertexField` 和 `buildDisplacedVertexWgsl` | 顶点图、表面图、位移上界 | 注入 pbr、depth、shadow 等 pass 的 WGSL | 无编译结果时构建函数抛 `TypeError`；无有限位移上界时用 `3.4028234e38` |
| CPU 采样 | `fieldGraph.cpu()` 或 `evalGraphCpu` | 采样上下文 | PBR 通道值 | 首次 JIT 失败后永久回到 AST 解释器，不抛出 CSP 错误 |

```mermaid
sequenceDiagram
    accTitle: 编译入口如何共享同一张图并生成三端结果
    participant U as 调用方
    participant D as defineMaterial
    participant A as analyzeFieldGraph
    participant E as 三端发射器
    U->>D: 传入 builder
    D->>D: 运行一次 builder
    D->>A: 构图并校验
    A-->>D: 规范图与 uniform
    D->>E: 同一张分析结果
    E-->>D: WGSL、GLSL、CPU
    D-->>U: MaterialDesc
```

顺序图对应 `compileField` 的实际调用：`emitWGSL`、`emitGLSL`、`emitJS` 都接收同一个 `ast` 和 `_graph`。因此 uniform 的 std140 布局可以从同一份 `usedUniforms` 生成，不需要三个后端各算一遍；`MaterialDesc` 再把图和 CPU 求值器一起交回调用方。

三端共享的是**语义源**，不是文本：GLSL 动态循环降成固定上限加 `break`，WGSL 与 GLSL 的 `select` 参数顺序不同，CPU 的导数读取调用方给的 `derivativeFootprint`。==跨端一致是受测试约束的语义一致，不是逐位浮点一致。==

```js
// src/field/index.mjs · compileField（节选，注释为讲解补充）
export function compileField(builderFn, opts = {}) {
  // 所有发射器共用这一份分析结果，避免各自重跑优化或推导 uniform
  const graph = opts._graph ?? analyzeFieldGraph(invokeBuilder(builderFn), opts);
  const ast = graph.isMaterial ? graph.channels : graph.rootEntries[0].expr;

  const wgslRes = emitWGSL(ast, { ...opts, _graph: graph });
  const glslRes = emitGLSL(ast, { ...opts, _graph: graph });
  const jsRes = emitJS(ast, { ...opts, _graph: graph });

  const uniforms = Array.from(graph.usedUniforms.values()).map((u) => ({
    name: u.name,
    type: u.type,
    defaultValue: Array.isArray(u.defaultValue) ? [...u.defaultValue] : u.defaultValue,
  }));
  // std140 布局也从同一份 uniform 集合导出，防止 CPU 打包和 GPU 绑定错位
  const uniformLayout = layoutFieldUniformsStd140(uniforms);
  // 返回对象已裁剪，省略 POM、诊断和其他字段
  return { ast, wgsl: wgslRes.code, glsl: glslRes.code, cpu: jsRes.fn, uniforms, uniformLayout };
}
```

调用方拿到 `MaterialDesc`：`fieldGraph` 有 `wgsl`、`glsl`、`cpu`、`uniformLayout`、`hash` 和 `isDynamic`。viewer 可据此缓存、按 uniform 更新而不重建 shader，测试也能无 GPU 调用 CPU 版本。真正 pipeline 构建在渲染器拿到 shader 后。

WebGL 2 和软件后端把 `positionOffset` 标为不支持：位移图仍会编译，但渲染时保留静止顶点，只发出一次降级警告。

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计 | 一份分析图喂三个发射器，uniform 布局和哈希从同一处生成；CSP 安全靠懒 JIT 加解释器回退 |
| 必须保持的不变量 | 同一图在三个发射器间使用相同的类型、uniform 名和默认值；首次 CPU 求值失败后不再重试 JIT |
| 防止的具体故障 | 三端 uniform 偏移不一致、严格 CSP 下页面初始化就因 `new Function` 崩溃、CPU 路径和 GPU 路径使用不同默认值 |
| 适用条件 | 有多个执行后端，且至少一个环境禁止 `unsafe-eval` 或没有 GPU |
| 代价 | 需要维护三套 emitter 和一套解释器；CPU 与 GPU 的数值差异要靠容差测试兜住 |
| 更简单的替代 | 只支持一个后端时，直接输出一种 shader；若 CPU 仅用于预览，可以用离线烘焙替代运行时解释器 |
| 最小实现保留的契约 | 发射前完成所有类型和常量检查；三端共享 uniform 布局；CPU 路径在 JIT 被拒时仍可用 |
| 边界测试 | 在禁用 `Function` 的环境中定义并调用材质，比较 CPU 与正常 JIT 的通道输出；另用含 `Var`、`Loop` 的图验证三端都能生成入口，仓库 `test/hardening.test.mjs` 与 field 测试提供了可复用的断言方式 |

#### 子系统小结：场图编译

| 设计与实践 | 结论 |
| --- | --- |
| 组件分工 | 图构建组件负责“能表达什么、什么合法”；发射组件负责“怎样变成 WGSL、GLSL、CPU” |
| 共同保证 | 语义只在分析期定义一次；uniform、类型、默认值和哈希不因后端改变 |
| 设计取舍 | 接受三套 emitter 和维护解释器的成本，换取 WebGPU、WebGL 2、软件渲染和 CSP 环境的同一入口 |
| 可迁移实践 | 多目标代码生成先做统一中间表示，再做薄发射器；适用条件是目标语言能力相近且需要一致测试；代价是中间层和发射器维护，简单项目可直接写目标代码；最小契约是先在 IR 上完成校验和布局，边界测试是“禁用目标环境最激进能力后仍能运行” |

### 子系统二：场景事务层

这一层把“场景长什么样”和“改一步会怎样”分开：IR 保存规范文档，约束求解把节点和规则变成位置与冲突。两者都不拥有 GPU 状态，也不启动渲染。

#### 组件：IR 文档与补丁事务

IR 的价值不在于“又一种场景 JSON”，而在于它把对象、约束、引脚、墓碑和补丁历史放在同一份**规范文档**中，并规定每个字段只有一个归属位置。`readIR` 是外部输入的唯一读入口；进入内部后，变换在 entry 上、生成器参数用真实名字、跨度尺寸归被跨度约束的对象。

| 用法 | 触发入口 | 输入 | 输出 | 失败与状态行为 |
| --- | --- | --- | --- | --- |
| 创建文档 | `createIR` 或直接解析 `gelatin.ir.v1` | `deck` 和 `lamp` 对象加 `layout.constraints` | 规范化 IR 和初始 revision | 非法键、重复 id、非有限数值、错误引用抛出并给出修复提示 |
| 干跑补丁 | `planPatch(doc, patch, context)` | `set_param` 改 `lamp.pos`，带可选 `baseRevision` | 候选 IR、冲突、影响范围、逆补丁、可尝试的修复 | 旧冲突不阻断，新增或恶化的阻断冲突会令 `ok` 为 false；不修改输入 |
| 应用补丁 | `applyPatch(doc, patch, context)` | 同上 | 成功时返回新 IR 与逆补丁；失败时原样返回旧 IR | 成功才把 revision 加一；不原地修改输入对象 |
| 撤销 | `undoPatch(doc, inversePatch)` | 已应用文档、逆补丁 | 成功时返回旧哈希完全一致的新文档 | revision 或哈希不匹配时拒绝，不写入 |
| 注册生成器 | `registerGenerator(name, spec)` | 自定义 `build`、参数表和限制 | 同名生成器可被 `parseIR` 和 `solveIR` 解析 | 不能覆盖内置生成器；卸载后缓存失效 |

```mermaid
flowchart TD
    accTitle: 补丁在规范文档上的校验与提交路径
    A([传入补丁]):::entry --> B[解析并规范化]:::core
    B --> C[克隆文档并执行操作]:::core
    C --> D{复验候选文档}:::warn
    D -->|失败| X[拒绝并返回原文档]:::danger
    D -->|通过| E[求解并收集冲突]:::core
    E --> F{有新增阻断冲突}:::warn
    F -->|有| X
    F -->|无| G([返回候选 IR 与逆补丁]):::ok
```

这张图最重要的分叉是“复验候选文档”：每个 op 写入的值都会重新经过 `parseIR`，所以补丁不能绕过创建文档时的检查。另一个分叉是“新增阻断冲突”：`plan` 会把冲突和基线比较，只有新出现或变严重的错误才阻止应用；文档原本就有的问题不会把一次无关编辑卡死。

```js
// src/ir/index.mjs · plan（节选，注释为讲解补充）
function plan(ir, beforeHash, patch, context, baseline, withRemedies) {
  const ops = readOps(patch);
  const patchId = patch.id ?? `patch_${ir.revision + 1}_${beforeHash.slice(-6)}`;

  const edited = clone(ir); // 原文档不被修改
  for (const o of ops) runOp(edited, o);
  const candidateIR = parseIR(edited); // 操作写出的值也按完整文档重新校验
  const restore = restoreRecord(ir, candidateIR);
  candidateIR.revision = ir.revision + 1;
  candidateIR.patches.push({ id: patchId, baseRevision: ir.revision, appliedRevision: candidateIR.revision, ops });

  const result = solveIRIncremental(ir, candidateIR, baseline, context);
  // ...冲突比较与修复建议
  const afterHash = canonicalJsonHash(candidateIR);
  return {
    ok,
    beforeHash,
    afterHash,
    inversePatch: { kind: 'inverse', patchId, expectedBeforeHash: afterHash, restoredHash: beforeHash, restore },
    candidateIR,
  };
}
```

```mermaid
flowchart TD
  accTitle: 撤销如何校验并回到原文档
  N0["inversePatch"]
  N1["撤销流程"]
  N2["fromRevision"]
  N3["expectedBeforeHash"]
  N4["回写改动的层"]
  N5["restoredHash"]
  N6["原文档"]
  N0 -->|"提供按层差异"| N1
  N1 -->|"核对"| N2
  N1 -->|"核对"| N3
  N2 -->|"通过后回写"| N4
  N3 -->|"通过后回写"| N4
  N4 -->|"再确认哈希"| N5
  N5 -->|"哈希一致回到原文档"| N6
```

`inversePatch` 保存按层比较后的差异记录，不是整份文档副本。撤销先核对 `fromRevision` 和 `expectedBeforeHash`，再回写改动的层，最后确认哈希等于 `restoredHash`。仓库属性测试用随机补丁验证“应用后撤销能回到原文档”。

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计 | 规范文档加纯函数式补丁：plan 在克隆上执行，apply 只返回新文档，undo 靠差异记录和哈希 |
| 必须保持的不变量 | `readIR` 是唯一外部读入口；一个设置只有一个所有权位置；失败补丁不改变输入或 revision |
| 防止的具体故障 | 旧任务拿着过期 revision 覆盖新文档；失败编辑留下半写状态；撤销时把别处修改一起回滚 |
| 适用条件 | 场景会被多次增量编辑，且需要预览影响、重放、撤销或多客户端协作 |
| 代价 | 每次规划都要克隆、复验和求解；文档大时成本明显，仓库用 `maxWork` 和增量求解限制工作量 |
| 更简单的替代 | 单用户一次性生成场景时，可直接构造内存对象；不必引入补丁日志和逆补丁 |
| 最小实现保留的契约 | 版本号单调递增；任何修改先生成候选再校验；拒绝时保留旧对象；撤销必须验证版本与内容哈希 |
| 边界测试 | 应用补丁后再改一次文档，用旧逆补丁撤销，应返回 `revision` 不匹配；正常撤销应满足 `hashIR(结果) === hashIR(原文档)`，仓库 `test/ir.test.mjs` 有对应断言 |

::warning[baseRevision 是可选字段。只有调用方显式传入时，陈旧补丁才会收到 REVISION_MISMATCH；省掉它就等于放弃这层并发保护。]

#### 组件：约束求解器

求解器把对象和规则变成可绘制的变换。它支持 `ground`、`on`、`against`、`span`、`facing`、`align`、`clearance`、`avoid`、`coaxial`、`tangent`、`gearRatio`、`revolute` 等规则；用法可以是直接调用，也可以由 IR 构建流程调用。

| 用法 | 触发入口 | 输入 | 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 直接求解 | `solveConstraints(nodes, constraints, pins, env)` | `constrain.ground('deck')` 与 `constrain.on('lamp', 'deck')` | `resolvedNodes`、`nodeList`、`sockets`、`conflicts`、`diagnostics` | 无效引用、未知规则、重叠和间隙冲突进入 `conflicts` |
| IR 构建 | `solveIR`、`materializeIRToScene` | 规范 IR 和构建上下文 | 真实网格、求解后的变换、问题列表 | 网格生成失败或无法拉伸的对象变成问题；阻挡性冲突保留在结果中 |
| 规则构造 | `constrain.ground(...)`、`constrain.on(...)` 等 | 对象 id 和选项 | 普通 JSON 规则对象 | 选项拼错或引用不存在时报告冲突，而不是静默忽略 |
| 图规则 | `gearRatio`、`revolute`、`coaxial`、`tangent` | 齿轮或轴对象 | 驱动角、啮合距离和相位检查 | 模数不匹配、齿碰撞、互穿会变成带深度或角度的冲突 |

```mermaid
flowchart TD
    accTitle: 约束从规则列表到确定解的阶段
    A([节点与规则]):::entry --> B[规范化并校验引用]:::core
    B --> C{依赖成环}:::warn
    C -->|保留| D[记录环路冲突]:::danger
    C -->|去环| E[按优先级排序]:::core
    D --> F[按分量求解]:::core
    E --> F
    F --> G[检查间隙与重叠]:::warn
    G --> H([位置、OBB 与冲突]):::ok
```

图中的“去环”不是静默忽略：`dropCircles` 在实际受影响的坐标轴上找环，把属于环的规则从求解列表移除，同时写入 `CONSTRAINT_CYCLE` 冲突。其余规则继续求解，因此调用方拿到的是“部分结果加明确原因”，而不是一个无解的异常；这适合交互编辑，但调用方必须检查 `conflicts`。

```js
// src/constraints/index.mjs · solveConstraints（节选，注释为讲解补充）
// 引脚先于规则；同优先级再按稳定序列化后的内容排序，输入列表顺序因此不参与决策
const bySortKey = (a, b) => a.rank - b.rank || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const ruleList = [...(constraints ?? [])].map((c, index) => ({
  c, index, kind: c?.kind, rank: PRIORITY.indexOf(c?.kind), key: stableStringify(c),
})).sort(bySortKey).filter((r) => {
  const { conflicts: found, refs, label } = readConstraint(r.c, s.nodes, r.index);
  conflicts.push(...found);
  return refs && Object.assign(r, { row: RULES[r.kind], refs, label, subject: r.c.subject });
});
// all 还包含引脚；依赖图建好后按 Tarjan SCC 的依赖优先顺序结算
const all = [...pinList.filter((r) => r.subject !== null), ...ruleList];

for (const group of dependencyGroupsInt(nCount, depsByIdx)) {
  if (group.length > 1 || rulesByIdx[group[0]]) settle(group, rulesByIdx, dependentsByIdx, s, conflict);
}
// 结算后再统一检查规则是否满足、引脚间隙和 OBB 重叠
for (const r of rules) checkRule(r, s, conflict, diagnostics);
```

排序保证“同一组规则换一种排列”不会改变谁先占某个轴；Tarjan 的强连通分量保证依赖者后于被依赖者结算；结算后的检查负责把 `on`、`against`、`gear` 等未满足的条件变成带 `errorMeters` 或 `errorDegrees` 的冲突。仓库的另一条属性测试正是打乱对象、规则和引脚的顺序，断言布局不变。

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计 | 固定优先级加内容排序，依赖图用迭代 Tarjan 结算，环路剔除并报告，最后统一检查几何约束 |
| 必须保持的不变量 | 求解结果与规则、引脚、节点的输入顺序无关；一个节点只在依赖就绪后结算一次 |
| 防止的具体故障 | 规则顺序改变导致物体跳动；循环依赖让整个场景卡死；只解决位置却没有检查实际间隙和穿插 |
| 适用条件 | 场景由可声明的空间和运动规则组成，且需要可解释的冲突半径、角度或穿插深度 |
| 代价 | 每个对象要建 OBB、缓存依赖和反向邻接；带大量重叠对象的场景要做 O(n²) 的候选对筛选 |
| 更简单的替代 | 只手工摆放几个对象时，直接写 `pos` 和 `rot` 比维护规则图更简单 |
| 最小实现保留的契约 | 规则类型和引用先校验；顺序由固定键决定；环路不能进入求解；所有未满足条件必须能被调用方读到 |
| 边界测试 | 构造 `A on B` 与 `B on A` 的循环，断言结果含 `CONSTRAINT_CYCLE` 且不再产生无解异常；再打乱规则顺序，断言节点矩阵相同 |

#### 子系统小结：场景事务

| 设计与实践 | 结论 |
| --- | --- |
| 组件分工 | IR 负责文档形状、版本和补丁历史；求解器负责从文档得到位置、朝向、间隙和冲突 |
| 共同保证 | 同一份 IR 在 planning、lint、CLI 和渲染中走同一组构建与求解步骤，不会出现“规划通过、渲染失败”的静默分叉 |
| 设计取舍 | 接受克隆、求解和哈希的成本，换取可预览、可撤销、可解释的编辑；求解器宁可给出“部分结果加冲突”，也不让一次循环拖垮全部对象 |
| 可迁移实践 | 把编辑做成“候选文档 + 版本/哈希 + 逆操作”的事务；适用条件是编辑需要撤销或并发保护；代价是额外的求解与存储，简单场景可直接替换对象；最小契约是拒绝不写入、提交可验证、撤销能回到旧哈希；边界测试是“旧版本补丁晚到”和“循环规则”两个用例 |

### 子系统三：验证执行层

这一层把引擎能力暴露给 Agent 和浏览器，但不允许工具直接持有场景状态。MCP 的输入全部内联，输出要么是诊断，要么是新 IR，要么是 PNG；真正的场景状态仍由调用方持有的 IR 或场景对象决定。

#### 组件：Linter 与 MCP Server

`lintScene` 把物理、空间、光学和构图检查汇总为诊断数组；`startMcpServer` 在其上包一层 JSON-RPC 和 7 个工具。两者的共同目标是让 Agent 在写下一步之前拿到可操作反馈：**无状态工具**不替它记住状态。

| 工具 | 实际调用 | 输入到输出 | 状态与边界 |
| --- | --- | --- | --- |
| `gelatin_capabilities` | `MCP_TOOLS` 元数据和运行期限制 | 空输入到后端、约束、补丁操作和沙箱上限 | 只读，不接触场景 |
| `gelatin_lint` | `lintScene`，默认检查 framing | 场景或 IR 到诊断、摘要、覆盖率和截断计数 | 只读；默认软件 pickId 渲染，不写文件 |
| `gelatin_plan_patch` | `planPatch`，可用 `includeFull` | IR、补丁到冲突、影响范围、候选 IR 或逆补丁 | 只读；不修改调用方持有的 IR |
| `gelatin_apply_patch` | `applyPatch` | 同计划到新 IR 与逆补丁 | 返回新文档，不在服务端保存场景 |
| `gelatin_render_still` | 软件渲染或 Chrome 中的 WebGPU | 场景、相机、尺寸、`outPath` 到 PNG、覆盖率和省略特性 | 唯一写盘工具，只允许 `.png` |
| `gelatin_check_walkability` | `verifyWalkability` | 场景、起终点到可达性和修复建议 | 每次构造临时世界；不可达是业务结果，不是协议错误 |
| `gelatin_step_sim` | 空间世界、角色控制器和固定步长 | 场景、输入、步数到位置、事件和轨迹 | 每次调用重建世界，结束时释放 |

```mermaid
flowchart TD
    accTitle: MCP 工具如何映射到引擎能力
    A([MCP 客户端]):::entry --> B[stdio JSON-RPC]:::core
    B --> C[工具调度与校验]:::core
    C --> D[Lint 与 Patch]:::core
    C --> E[Still 与 Sim]:::core
    D --> F[(IR 文档)]:::store
    E --> G[软件或 WebGPU]:::external
    G --> H([PNG 结果]):::ok
```

图中 `Lint 与 Patch` 走纯函数式的文档路径，`Still 与 Sim` 走临时世界和渲染器路径；两条路径都不把场景写回服务端。Agent 必须在下一轮请求中把新的 IR 或场景重新传来。

```js
// src/agent/mcp.mjs · startMcpServer（节选，注释为讲解补充）
export function startMcpServer(opts = {}) {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  let pending = Buffer.alloc(0);
  let queue = Promise.resolve();

  const reply = (answer) => {
    // 所有请求串到同一个 Promise 队列，保证响应顺序与到达顺序一致
    queue = queue.then(answer).catch((err) => jsonRpcError(null, -32603, err.message)).then((response) => {
      if (!response) return;
      const json = JSON.stringify(response);
      // 响应的分帧形式跟随最近一条输入，兼容换行 JSON 和 Content-Length 客户端
      output.write(usesHeaders ? `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}` : `${json}\n`);
    });
  };
  // 读取、分帧和超限跳过省略；handle 会把完整一帧交给 handleMcpRequest
}
```

```mermaid
flowchart TD
    accTitle: 协议错误与工具执行错误的分层
    A([JSON-RPC 请求]):::entry --> B{协议与参数合法}:::warn
    B -->|否| P[协议错误]:::danger
    B -->|是| C{工具执行成功}:::warn
    C -->|是| S([返回结果]):::ok
    C -->|否| T[isError 结果]:::warn
```

未知工具、非法 JSON-RPC 方法走 JSON-RPC error；参数 schema 失败、路径沙箱拒绝、工作超限走 `isError: true` 的结果，并尽量在 `structuredContent` 和 `_meta` 里给出 `sandboxCode`。这样 Agent 能把业务失败当作可纠正的反馈，而不会把协议错误当成可重试的模型输入问题。工具声明的 `outputSchema` 在服务端并不运行时校验，材料未说明是否由客户端统一验证。

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计 | 无状态工具、内联输入、stdio JSON-RPC；业务错误和协议错误分层；只允许 PNG 写盘 |
| 必须保持的不变量 | 工具不把场景保存在服务端；未知方法返回协议错误；路径拒绝先于渲染和写盘；并发请求按序回复 |
| 防止的具体故障 | Agent 改坏了服务端共享状态；一次渲染请求越权覆盖源码；工具失败被伪装成成功响应的 `isError: false` |
| 适用条件 | LLM 或脚本需要反复“检查、计划、再检查”，且运行在不能直接信任工具输入的本机环境 |
| 代价 | 每次请求都要传完整 IR；串行队列会让长渲染阻塞后续请求；工具 schema 与真实返回值需要靠测试同步 |
| 更简单的替代 | 单用户本地脚本可直接调用 `lintScene`、`planPatch` 和 `renderSoftware`，不必经过 MCP |
| 最小实现保留的契约 | 输入校验先于执行；输出写盘隔离在单一根目录；失败不改状态；结果同时提供机器可读结构和可读文本 |
| 边界测试 | 让 `outPath` 指向根目录外的 `x.png`，断言工具返回错误且没有文件产生；再让 `outPath` 指向根目录内已存在的非 PNG 文件，断言拒绝覆盖 |

#### 组件：Viewer 与三级渲染后端

`mountViewer` 对调用方只暴露一个入口，内部按 `webgpu`、`webgl2`、`software` 的顺序选择。`preferredBackend` 和 `strictBackend` 可以改变选择；未指定时允许逐级降级，并把每次失败记入诊断。

| 用法 | 触发入口 | 输入 | 输出 | 失败与可见结果 |
| --- | --- | --- | --- | --- |
| 浏览器自动挂载 | `mountViewer(container, scene, opts)` | 例如 `mountViewer('#stage', scene, { autoFrame: true })` | 带 `capturePNG`、`inspect`、`setUniform` 等方法的 viewer | 某个后端初始化失败时换下一个；全部失败抛出带各后端原因的 `Error` |
| 指定后端 | `preferredBackend` 或 `strictBackend` | 同上 | 指定后端的 viewer | `strictBackend` 下不尝试其他后端；请求不可用直接失败 |
| 软件静帧 | `renderSoftware`、`@gelatin/engine/testing` 或 MCP | 场景、相机、尺寸、AOV | RGBA、pick id、统计和覆盖率 | 软件后端省略的特性进入诊断；不会因为没有 GPU 而拒绝 |
| 浏览器截图 | `viewer.capturePNG` | 当前帧或指定视图 | PNG 字节和所用后端 | GPU 截图失败时可回退软件；回退原因会随结果返回 |

```mermaid
flowchart TD
    accTitle: mountViewer 如何逐级尝试执行后端
    A([开始挂载]):::entry --> B{WebGPU 可用}:::warn
    B -->|是| C[初始化 WebGPU]:::core
    C -->|失败| D{WebGL2 可用}:::warn
    B -->|否| D
    D -->|是| E[初始化 WebGL2]:::core
    E -->|失败| F[初始化软件渲染]:::async
    D -->|否| F
    C -->|成功| G([返回 viewer]):::ok
    E -->|成功| G
    F --> G
```

顺序图没有画出的差异是“能力降级”：WebGL 2 和软件后端不是 WebGPU 的缩小副本，它们共享 `BACKEND_SUPPORT` 这张**能力矩阵**，逐项决定某个输入是绘制、近似还是省略。`warnDropped` 会把省略原因警告一次；MCP 的软件静帧则把同样的信息汇总成 `omittedFeatures`。调用方应把“渲染成功”与“画出了所有特性”分开看。

```js
// src/viewer/viewer-io.mjs · mountViewerImpl（节选，注释为讲解补充）
const order = ['webgpu', 'webgl2', 'software'], failed = [];
for (const name of wanted === 'auto' ? order : opts.strictBackend ? [wanted] : order.slice(order.indexOf(wanted))) {
  if (signal?.aborted) throw makeAbortError(signal.reason);
  try {
    renderer = await make[name]();
    backend = name;
    break; // 成功即停止，后续后端不再初始化
  } catch (e) {
    failed.push({ backend: name, error: e?.message ?? String(e) });
    // 换掉被失败上下文污染的 canvas，避免下一次初始化复用它
    if (failed.length && ownsCanvas) {
      const fresh = makeCanvas(host, opts.ariaLabel);
      fresh.width = canvas.width; fresh.height = canvas.height;
      canvas.replaceWith(fresh); canvas = fresh;
    }
    if (opts.debug || name === wanted || (name === 'webgpu' && typeof navigator !== 'undefined' && navigator.gpu)) {
      console.warn(`[Gelatin] Backend "${name}" unavailable:`, e?.message ?? e);
    }
  }
}
if (!renderer) throw new Error(`No viewer backend initialized (${failed.map((e) => `${e.backend}: ${e.error}`).join('; ')})`);
```

`make.webgpu` 先请求 adapter，`make.webgl2` 创建 WebGL 2 回退渲染器，`make.software` 创建 CPU 渲染器。每次失败会换一块新 canvas，避免上一个后端的上下文污染下一次尝试；降级链可靠工作的关键是失败时恢复资源，而不只是多写几个 `catch`。

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计 | 一个挂载入口、按能力逐级降级的后端链，以及数据驱动的 `BACKEND_SUPPORT` 能力矩阵 |
| 必须保持的不变量 | 后端切换时清理或替换被污染的 canvas；失败原因要能追溯到具体后端；省略特性必须对调用方可见 |
| 防止的具体故障 | 页面在没有 WebGPU 时直接白屏；降级后端悄悄少画阴影却仍报告成功；同一 canvas 被失败的上下文锁死 |
| 适用条件 | Web 应用需要覆盖不同浏览器、移动 GPU 和无 GPU 的 CI 环境 |
| 代价 | 三个后端各自维护渲染路径和能力映射；软件渲染在复杂场景上很慢，因此需要工作预算和 32 像素探针 |
| 更简单的替代 | 只面向单一浏览器或固定 GPU 时，固定一个后端可以减少分支和测试矩阵 |
| 最小实现保留的契约 | 选择顺序明确；失败可回退且有原因；每个后端声明自己支持什么；写盘或返回结果时同时报告降级 |
| 边界测试 | 强制走软件后端并渲染带阴影的场景，断言结果包含 `shadows` 省略说明；再让 WebGPU 初始化失败，断言 WebGL 2 或软件后端接手且 canvas 未复用坏上下文 |

#### 子系统小结：验证执行

| 设计与实践 | 结论 |
| --- | --- |
| 组件分工 | Linter/MCP 负责把问题变成可读诊断和安全工具；Viewer 负责把场景变成帧，并明确哪些特性被后端省略 |
| 共同保证 | 验证结果和渲染结果可追溯：诊断带 code 和定位，渲染带后端与省略项，MCP 不持久化场景状态 |
| 设计取舍 | 用无状态和串行处理换取简单、可重试的协议；用三级后端和细粒度降级换取覆盖范围，但接受能力矩阵的维护成本 |
| 可迁移实践 | 把“检查”和“执行”都做成可撤回、可复现的工具，并把能力差异显式输出；适用条件是 Agent 或 CI 需要反复验证视觉结果；代价是协议和结果格式更重，简单脚本可直接调用库；最小契约是工具不持有隐式状态、输出带可机读的原因；边界测试是“无 GPU 环境能出静帧”和“错误路径不写盘” |

## 核心运行链路

```mermaid
sequenceDiagram
  accTitle: 写盘提交点在何处
  participant N0 as "Agent"
  participant N1 as "补丁"
  participant N2 as "渲染调用"
  participant N3 as "场景烘焙"
  participant N4 as "软件绘制"
  participant N5 as "写盘提交点"
  participant N6 as "PNG"
  N0 ->> N1 : 提交补丁
  N1 ->> N2 : 触发渲染
  N2 ->> N3 : 同步等待
  N3 ->> N4 : 烘焙后绘制
  N4 ->> N5 : 完成像素计算
  N5 ->> N6 : rename 原子落盘
```

下面的名称沿用系统全景图。成功路径从 Agent 提交补丁开始，到 PNG 原子落盘结束；失败路径对照一个典型竞态：Agent 拿着旧 revision 提交补丁。渲染调用是同步等待的场景烘焙和软件绘制，但“写盘提交点”在 `rename`，不在内存里的像素计算。

### 成功路径：补丁到静帧

```mermaid
sequenceDiagram
    accTitle: 补丁校验到静帧落盘的完整调用链
    participant A as Agent 客户端
    participant M as MCP 服务
    participant I as IR 文档
    participant C as 约束求解
    participant R as 软件渲染
    participant F as PNG 文件
    A->>M: gelatin_plan_patch 带 baseRevision
    M->>I: planPatch
    I->>I: 克隆并复验文档
    I->>C: 构建网格并求解
    C-->>I: 位置与冲突
    I-->>M: 候选 IR 与逆补丁
    M-->>A: 候选与逆补丁
    Note over M: 候选还不是当前状态
    A->>M: gelatin_apply_patch
    M->>I: applyPatch
    I-->>M: 新 IR 与 revision
    M-->>A: 新 IR
    Note over M: revision 已提交
    A->>M: gelatin_render_still 场景与相机
    M->>M: 校验 outPath
    M->>R: renderSoftware
    Note over M,R: 同步等待渲染结束
    R->>R: 32 像素探针估算工作
    R-->>M: 像素、统计
    M->>F: 写临时文件再 rename
    Note over F: rename 是落盘提交点
    F-->>M: 落盘路径
    M-->>A: PNG 与覆盖率
```

第一个状态提交点是 `plan` 返回候选 IR：它还不是当前文档，只证明“如果应用，会得到这个结果”。第二个提交点是 `applyPatch` 返回的新 IR，revision 才加一。最后一个提交点是 PNG 的 `rename`，在这之前像素只存在于内存。

```js
// src/agent/mcp.mjs · toolRenderStill 的软件分支（函数内节选，注释为讲解补充）
// 先用 32 像素宽的小图估算每像素被多少表面覆盖，避免大图把进程算死
const probe = renderSoftware(scene, camera, { width: 32, height: Math.max(8, Math.round((32 * height) / width)), aov, environment });
const layers = probe.stats.pixelsShaded / (probe.width * probe.height);
refuseWork(width * height * (PIXEL_COST + SHADE_COST * layers), `About ${layers.toFixed(0)} surfaces cover each pixel. Lower width and height, or draw fewer objects.`);

const image = renderSoftware(scene, camera, { width, height, aov, environment });
const png = encodePNG(image.rgba, image.width, image.height);
// savedPath 在渲染前已经过沙箱校验；这里只做原子替换
if (savedPath) await writePngAtomic(savedPath, png);
return {
  data: { status: 'ok', backend: 'software', width: image.width, height: image.height, savedPath },
  imageBase64: args.includeBase64 ? Buffer.from(png).toString('base64') : null,
};
```

```mermaid
flowchart TD
  accTitle: 补丁何时进入渲染
  N0["IR 文档"]
  N1["影响计算"]
  N2["applyPatch"]
  N3["约束求解"]
  N4["渲染器"]
  N5["冲突"]
  N6["refuseWork"]
  N0 -->|"不改文档算影响"| N1
  N1 -->|"确认后应用补丁"| N2
  N2 -->|"请求约束求解"| N3
  N3 -->|"返回可接受性"| N2
  N3 -->|"返回渲染变换"| N4
  N2 -->|"无冲突才渲染"| N4
  N2 -->|"发现冲突"| N5
  N4 -->|"像素不足则提前拒绝"| N6
```

图中的 `IR 文档` 在成功路径上做了两件事：先算影响而不改文档，再在确认后生成新文档。`约束求解` 的返回值同时服务于“补丁是否可接受”和“渲染用哪组变换”；渲染器不会重新解释规则。若 `applyPatch` 后发现冲突，路径不会走到渲染；若无法生成足够像素，`refuseWork` 会在全尺寸绘制前结束。

### 失败与恢复：旧版本补丁晚到

```mermaid
sequenceDiagram
    accTitle: 旧版本补丁被拒绝后如何恢复
    participant A as Agent 客户端
    participant M as MCP 服务
    participant I as IR 文档
    participant C as 约束求解
    A->>M: gelatin_plan_patch 带 0
    M->>I: planPatch
    I-->>M: REVISION_MISMATCH
    M-->>A: 拒绝与当前 revision
    Note over A: 调用方负责重取版本
    A->>M: 用当前 IR 重新 plan
    M->>I: planPatch 当前 revision
    I->>C: 重新构建与求解
    C-->>I: 新结果与冲突
    I-->>M: 可应用的新候选
    M-->>A: 候选与冲突
    A->>M: gelatin_apply_patch
    M->>I: applyPatch
    I-->>M: revision 2 的新 IR
    M-->>A: 新 IR
```

这里的恢复责任在调用方：服务端只返回 `REVISION_MISMATCH`，不会替 Agent 合并两次编辑；Agent 必须持有最新文档，或重新读取它，再重新规划。这个设计避免了“服务器猜你想改哪里”的隐式合并，也让每次写入都能对应到一个明确的 base revision。

```js
// src/ir/index.mjs · planPatch 的版本检查（节选，注释为讲解补充）
export function planPatch(ir, patch, buildContext = {}) {
  const context = checkContext(buildContext);
  const doc = parseIR(ir);
  const beforeHash = canonicalJsonHash(doc);
  readOps(patch);
  // 只有显式提供 baseRevision 才比较；没有提供时跳过快照保护
  if (patch.baseRevision !== undefined && patch.baseRevision !== doc.revision) {
    return {
      ok: false, baseRevision: doc.revision, nextRevision: doc.revision,
      beforeHash, afterHash: beforeHash,
      conflicts: [{
        code: 'REVISION_MISMATCH', severity: 'error',
        expectedRevision: doc.revision, receivedRevision: patch.baseRevision,
      }],
      inversePatch: null, candidateIR: null,
    };
  }
  // 重新求解当前文档，再用同一 context 规划候选补丁
  return plan(doc, beforeHash, patch, context, solveIR(doc, context), true);
}
```

失败路径没有状态提交：`candidateIR` 为 null，revision 不变，输入文档不变。重试时携带当前 revision；若仍冲突，说明需求与约束冲突，需要修复建议或人工处理。Chrome 或 WebGPU 初始化失败会返回工具错误，不会重放旧补丁。

## 关键机制与设计取舍

### 机制：一套图，三端执行

读图目标：看清同一张场图如何在三条执行路径上分叉，以及分叉后的能力边界。

```mermaid
flowchart TD
    accTitle: 同一张场图在三端执行时的分叉与回退
    G[统一场图]:::core --> E[三端发射器]:::core
    E --> W[WebGPU]:::ok
    E --> L[WebGL2]:::warn
    E --> C[CPU JS]:::core
    C --> Q{允许 eval}:::warn
    Q -->|允许| J[JIT 求值]:::ok
    Q -->|拒绝| I[解释器求值]:::warn
```

WGSL 和 GLSL 走 GPU 发射器，CPU JS 走懒 JIT；同一个 `C` 节点又按 `eval` 是否可用分叉。注意分支的失败并不会自动变成抛错：WebGL 2 的程序链接失败可以用普通材质兜底，而 CPU 的 JIT 被 CSP 拒绝时会切到解释器；只有构图或发射阶段的非法输入才会抛错。

```js
// src/field/emit-js.mjs · emitJS（节选，注释为讲解补充）
// 定义期不创建 Function；第一次 CPU 求值才尝试 JIT
let compiledFn = null;
let useInterpreter = false;
const fn = function g4_eval_field_lazy(ctx) {
  if (!compiledFn && !useInterpreter) {
    try {
      compiledFn = new Function('rt', '_blNodes', `return function g4_eval_field(ctx) {\n${body}\n};`)(FIELD_JS_RUNTIME, blNodes);
    } catch {
      // CSP 或 eval 被禁用时，不重试 JIT，永久走零 eval 的 AST 解释器
      useInterpreter = true;
    }
  }
  return useInterpreter ? evalGraphCpu(graph, ctx, evalOpts) : compiledFn(ctx);
};
```

把 JIT 推迟到第一次调用，是为了让 `defineMaterial` 在严格 CSP 页面也能完成构图和 shader 生成；默认颜色采样因此改用 `evalGraphCpu`。==懒 JIT 的关键不是更快，而是让定义和执行解耦。==代价是两条 CPU 路径要用容差测试对齐，材料没有给出性能数据。

### 机制：补丁的版本与哈希闭环

读图目标：看清一个补丁从规划到撤销可能停在哪些状态，以及每个状态下谁能提交。

```mermaid
stateDiagram-v2
    accTitle: 补丁从规划到撤销的事务生命周期
    [*] --> 待规划
    待规划 --> 已规划: 版本匹配
    待规划 --> 已拒绝: 版本过期
    已规划 --> 已应用: 无新增阻断冲突
    已规划 --> 已拒绝: 新增阻断冲突
    已规划 --> 已拒绝: 放弃候选
    已应用 --> 已撤销: 哈希匹配
    已应用 --> 已拒绝: 哈希不符
    已拒绝 --> 待规划: 重新规划
    已撤销 --> [*]
    已拒绝 --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| 待规划 | 已有一份 IR，准备提交补丁 | 输入不被修改 | 补 `baseRevision` 或直接提交；建议总是补 |
| 已规划 | 版本匹配且求解完成 | 返回候选 IR、影响、冲突和逆补丁 | 检查后执行 `applyPatch`，或丢弃候选 |
| 已应用 | 没有新增阻断冲突 | revision 加一，返回新 IR 和逆补丁 | 继续编辑，或带着逆补丁调用 `undoPatch` |
| 已撤销 | 当前 revision 与 `expectedBeforeHash` 都匹配 | 返回的新文档哈希等于原 `restoredHash` | 重新应用，或在其上继续编辑 |
| 已拒绝 | 版本过期、新增阻断冲突或哈希不符 | 原文档不变，没有新的提交；撤销被拒时现有提交保留 | 用最新文档重新规划，或修复冲突 |

补丁规划是同步调用，没有超时或后台取消状态；`maxWork` 超限直接作为拒绝结果返回。

`planPatch` 的 baseRevision 检查是并发保护，不是自动合并；`undoPatch` 的**内容哈希**检查则防止“补丁 A 的逆补丁被拿来撤销已经被 B 修改过的文档”。这两个检查一个在入口、一个在出口，共同守住“旧写入不能覆盖新状态”。

```js
// src/ir/index.mjs · undoPatch（节选，注释为讲解补充）
export function undoPatch(ir, inversePatch) {
  if (inversePatch?.kind !== 'inverse' || !isObject(inversePatch.restore)) {
    throw new TypeError('undoPatch needs the inversePatch that applyPatch or planPatch returned');
  }
  const { patchId, fromRevision, toRevision, expectedBeforeHash, restoredHash, restore } = inversePatch;
  const doc = parseIR(ir);
  const beforeHash = canonicalJsonHash(doc);
  const refuse = (error) => ({ ok: false, ir, beforeHash, afterHash: beforeHash, exactMatch: false, error });
  if (fromRevision !== doc.revision) {
    return refuse(`Cannot undo patch "${patchId}": it led to revision ${fromRevision}, the document is at revision ${doc.revision}`);
  }
  if (beforeHash !== expectedBeforeHash) {
    return refuse(`Cannot undo patch "${patchId}": the document (${beforeHash}) is not the one the patch produced (${expectedBeforeHash})`);
  }
  for (const layer of ['base', 'pins', 'tombstones']) {
    for (const [id, value] of Object.entries(restore[layer] ?? {})) {
      if (value === null) delete doc[layer][id];
      else doc[layer][id] = clone(value);
    }
  }
  if (restore.constraints) doc.layout.constraints = clone(restore.constraints);
  doc.patches.pop();
  doc.revision = toRevision;
  const afterHash = canonicalJsonHash(doc);
  if (afterHash !== restoredHash) {
    return refuse(`Cannot undo patch "${patchId}": its restore record does not lead back to ${restoredHash}`);
  }
  return { ok: true, ir: doc, beforeHash, afterHash, exactMatch: true };
}
```

注意两个检查是“and”关系，不是二选一：即使 revision 对上了，内容被手动改过也会被哈希拒绝。反过来，如果调用方只想拒绝旧 revision，也可以只在入口校验；仓库同时做退出校验，是因为逆补丁保存的是差异层，错误回写可能破坏其他对象，而整份哈希比较成本不高。

### 机制：MCP 的路径沙箱与只写 PNG

读图目标：看清一个 `outPath` 如何从用户字符串变成可写入的文件，以及哪些路径在渲染前就会被拒绝。

```mermaid
flowchart TD
    accTitle: outPath 从请求到 PNG 落盘的校验顺序
    A([outPath]):::entry --> B{位于根目录内}:::warn
    B -->|否| X[拒绝并返回错误]:::danger
    B -->|是| C{后缀是 png}:::warn
    C -->|否| X
    C -->|是| D{父目录真实路径}:::warn
    D -->|越界| X
    D -->|安全| E{目标已存在}:::warn
    E -->|链接| X
    E -->|可写| F[写同目录临时文件]:::core
    F --> G([rename 原子替换]):::ok
```

校验顺序有实际意义：先确认路径在 `--root` 内，再限制扩展名，然后解析父目录的真实路径，最后才看目标文件本身。父目录可能是符号链接，目标文件可能是硬链接；只在字符串层面比较前缀会漏掉这两类越界。**路径沙箱**最后用同目录临时文件加 `rename`，保证读者要么看到旧 PNG，要么看到完整的新 PNG。

```js
// src/agent/mcp.mjs · resolveSandboxedWritePngPath（节选，注释为讲解补充）
const rootReal = resolveSandboxRoot(sandboxRoot);
// userPath 已按 root 映射为 mappedPath；此处省略前缀归一化细节
const candidate = path.resolve(rootReal, mappedPath);
// 前缀比较必须带分隔符，否则 /root-evil 会被误判在 /root 内
if (!isInsideSandbox(rootReal, candidate, false) || candidate === rootReal) {
  throw new SandboxError('PATH_OUTSIDE_SANDBOX', `outPath "${userPath}" resolves outside sandbox root "${rootReal}"`);
}
if (path.extname(candidate).toLowerCase() !== '.png') {
  throw new SandboxError('INVALID_PATH', `outPath "${userPath}" must have a ".png" extension`);
}
// 父目录本身可能是符号链接，必须按真实路径再检查一次
const ancestorReal = await resolveExistingAncestorRealpath(path.dirname(candidate));
if (!isInsideSandbox(rootReal, ancestorReal)) {
  throw new SandboxError('PATH_OUTSIDE_SANDBOX', `outPath "${userPath}" parent directory resolves outside sandbox root via symlink`);
}
const lst = await fs.lstat(candidate).catch(() => null);
if (lst?.isSymbolicLink()) {
  throw new SandboxError('PATH_OUTSIDE_SANDBOX', `Refusing to write through symbolic link "${userPath}"`);
}
if (lst && lst.nlink > 1) {
  throw new SandboxError('REFUSED_OVERWRITE', `Refusing to overwrite "${userPath}": the file is linked from another place`);
}
// 已存在文件还要求 PNG magic；通过后返回路径，渲染完成后才写临时文件并 rename
```

这套校验挡住根外路径、父目录 symlink、目标 symlink、硬链接和伪装成 `.png` 的非 PNG 文件。但源码里检查和写入是分开的两次文件操作，并发替换父目录的 TOCTOU 窗口未被显式消除，材料未说明它是否在威胁模型内。

另外，`--root` 只约束 `outPath`：MCP 输入全部内联，服务本身不回读 `--root` 下的场景文件。

## 实践建议与设计启示

### 最小接入路径

```mermaid
flowchart TD
  accTitle: 最小接入的两条路径
  N0["安装包"]
  N1["defineMaterial"]
  N2["创建IR"]
  N3["stills 或 lintScene"]
  N4["自己的 Agent"]
  N5["MCP"]
  N6["检查器+计划器+无头渲染器"]
  N0 -->|"安装后定义材质"| N1
  N1 -->|"定义材质"| N2
  N2 -->|"运行或检查"| N3
  N4 -->|"接入"| N5
  N5 -->|"视为"| N6
```

如果只是学习或验证，不必先接浏览器：安装包，用 `defineMaterial` 定义一份材质，创建 IR，再跑 `stills` 或调用 `lintScene`。如果要接入自己的 Agent，则直接把 MCP 当成“检查器 + 计划器 + 无头渲染器”，不要把它当成场景存储。

```mermaid
flowchart TD
    accTitle: 从安装到无头验证的最小接入路径
    A([安装引擎]):::entry --> B[定义材质或场景]:::core
    B --> C[创建 IR 文档]:::core
    C --> D[planPatch 预检]:::core
    D --> E{冲突可接受}:::warn
    E -->|否| B
    E -->|是| F[静帧验证]:::core
    F --> G[(PNG 与覆盖率)]:::store
    G --> H([提交或继续迭代]):::ok
```

这条路径只依赖 Node 和软件渲染；WebGPU 与 WebGL 2 是后续在浏览器里增强体验时才需要触及的后端。

若使用 Vite 开发，包文档要求把 `@gelatin/engine` 从依赖预构建中排除，或把 `dist/kernels/*.wasm` 复制到静态资源并调用 `setWasmBaseUrl`；否则 dev server 可能找不到 WASM 内核。

```bash
npm install @gelatin/engine
# scene.ir.json 是 gelatin.ir.v1 文档
npx gelatin check scene.ir.json
npx gelatin plan-patch scene.ir.json edit.json
npx gelatin stills scene.ir.json --out ./out
npx gelatin mcp --root .
```

```js
import { createIR, defineMaterial, planPatch } from '@gelatin/engine';

const stone = defineMaterial(({ pos, curvature, cavity, mix, color, fbm, uniform }) => {
  const n = fbm(pos.mul(3.5), 4);
  const base = mix(color('#5c554d'), color('#8a8278'), n);
  return {
    color: mix(base, color('#b8b1a7'), curvature.mul(0.6)).mul(cavity.mul(0.4).add(0.6)),
    roughness: mix(n.mul(0.18).add(0.68), 0.1, uniform('wet', 0)),
    metallic: 0, height: n.mul(0.04),
  };
}, { id: 'stone' });

// IR 里存普通材质参数；stone 交给 scene.add 使用
const ir = createIR({
  base: { deck: { generator: 'bevelBox', params: { width: 4, height: 0.3, length: 2, bevel: 0.02 } } },
});
const plan = planPatch(ir, { baseRevision: ir.revision, ops: [{ op: 'set_param', target: 'deck', pos: [0, 1, 0] }] });
console.log(stone.id, plan.ok, plan.beforeHash, plan.afterHash);
```

### 运行边界

浏览器、本机进程和外部工具各有边界：WebGPU 渲染在浏览器或无头 Chrome 中运行，软件渲染可以在 Node 里运行；MCP 服务本身只监听 stdio，不开放网络端口。`render_still` 的写盘发生在服务进程，而不是浏览器页面。

```mermaid
flowchart TD
    accTitle: 浏览器与本机验证进程的部署边界
    subgraph Browser[浏览器]
        V([mountViewer]):::entry
        W[WebGPU]:::core
        G[WebGL2]:::core
    end
    subgraph Local[本机 Node 进程]
        M([gelatin mcp]):::core
        S[软件渲染]:::async
        P[(PNG 文件)]:::store
    end
    H[无头 Chrome]:::external
    V --> W
    V --> G
    M --> S
    S --> P
    M --> H
    H --> P
```

本地服务启动 Chrome 时会使用临时用户数据目录和跨进程 GPU 锁；这些临时文件不在 `--root` 内，但属于运行期边界的一部分。若部署到容器，Chrome 路径、GPU 锁目录和软件渲染工作上限都要按实际环境调；仓库没有承诺远程或不可信输入下的隔离，材料未说明安全审计结论。

### 选型与排障

```mermaid
flowchart TD
  accTitle: 如何选择渲染后端
  N0["真实 GPU 像素"]
  N1["环境允许 GPU"]
  N2["软件渲染"]
  N3["大尺寸高质量帧"]
  N4["WebGPU"]
  N5["Chrome 或 WebGPU 浏览器"]
  N6["lintScene"]
  N0 -->|"需要真实 GPU 时"| N1
  N1 -->|"不允许 GPU"| N2
  N1 -->|"允许 GPU"| N4
  N2 -->|"不适合大尺寸高质量帧"| N3
  N0 -->|"只需检查几何和关系"| N6
  N6 -->|"software framing 足够"| N2
  N4 -->|"需要"| N5
```

选择后端时先问“是否需要真实 GPU 像素”，再问“环境是否允许 GPU”。软件渲染适合确定性和无显卡的检查，不适合大尺寸高质量帧；WebGPU 适合真实渲染和特性验证，但需要 Chrome 或支持 WebGPU 的浏览器。若只是检查几何和关系，`lintScene` 的软件 framing 已足够，不必每次都出大图。

```mermaid
flowchart TD
    accTitle: 验证方式的选择条件
    A([需要验证画面]):::entry --> B{CI 无 GPU}:::warn
    B -->|是| S[软件渲染与静态检查]:::core
    B -->|否| C{浏览器支持 WebGPU}:::warn
    C -->|是| W[WebGPU 渲染]:::core
    C -->|否| G[WebGL2 渲染]:::warn
    S --> R{检查冲突与覆盖率}:::warn
    W --> R
    G --> R
```

排障时先确认“有没有产出”和“产出是否完整”，再看“结果是不是被降级”。PNG 存在但画面不对，优先看 `omittedFeatures`、`coverage` 和相机，而不是重装渲染器；补丁被拒则先看 `conflicts[].code`，`REVISION_MISMATCH` 走重新规划，`CONSTRAINT_CYCLE` 走规则去环。

```mermaid
flowchart TD
    accTitle: 静帧异常的排障顺序
    A([画面或产出异常]):::entry --> B{PNG 是否生成}:::warn
    B -->|否| C[检查路径与后缀]:::danger
    B -->|是| D{输出是否被降级}:::warn
    D -->|是| E[查看省略项]:::warn
    D -->|否| F{补丁是否被拒}:::warn
    F -->|是| G[按冲突码修复]:::danger
    F -->|否| H[检查相机与覆盖率]:::core
```

### 迁移对照

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| WebGPU、WebGL 2、CPU 都要支持，不能维护三套材质语义 | 先做统一语义图，再做薄发射器；uniform 布局从同一处导出 | 新场景若只有一个后端，可省掉图与发射器，直接写目标代码；多目标时先定义能力矩阵 | 同一输入的 CPU 与 GPU 结果做容差断言；分别编译两种目标；禁用 `eval` 仍能运行 |
| 场景要支持预览、撤销、并发编辑 | 候选文档、单调版本、内容哈希、逆补丁 | 单用户或只读场景可省掉逆补丁与墓碑；需要合并时补业务级冲突解决 | 旧版本补丁应被拒绝；正常撤销后哈希一致；并发修改后旧逆补丁失败 |
| 规则多且输入顺序会影响结果 | 先校验引用，再固定优先级，按依赖拓扑求解 | 小场景可直接手工摆放；大场景按连通分量增量求解并限制工作量 | 打乱规则顺序结果不变；循环规则返回冲突而不是死循环 |
| Agent 需要检查但不信任其输入 | 无状态工具、输入校验、路径沙箱、业务错误和协议错误分层 | 本地可信脚本可直接调用库；对外服务要补身份认证、超时和审计 | 越界路径不写盘；根内路径可覆盖；超限请求返回有 id 的错误 |
| 渲染能力会随后端下降 | 能力矩阵显式化，降级要报告省略项 | 只支持一个后端时可去掉矩阵；多后端要维护每项的特性测试 | 强制软件渲染带阴影场景，断言 `omittedFeatures` 包含阴影；WebGPU 失败后可回退 |

### 已知限制

| 边界 | 证据与影响 | 处理建议 |
| --- | --- | --- |
| GPU 像素未在本文核验 | 依据 v1.8.0 源码、测试与文档，并运行了 CPU 构建、补丁撤销和软件静帧；真实 GPU 驱动差异材料未说明 | 在目标 CI 用 `verify:gpu` 或 Chrome 验证真实像素 |
| CPU 与 GPU 数值不同 | CPU 用 JavaScript 数，GPU 用 `f32`；CPU 屏幕导数依赖调用方 footprint | 用容差断言比较结果，不要把 CPU 输出当 GPU 的逐位基准 |
| `isDynamic` 的近似标记 | 控制流/位移路径用 `cv.usesTime || usedUniforms.length > 0`，材料未说明仅由 `viewDir`、`cameraPos` 或导数驱动的图是否应标为动态 | 把动态性用于缓存前，先用包含 `viewDir` 的图检查该标记 |
| MCP 文件边界 | 路径校验和写盘之间没有显式消除 TOCTOU 窗口，`outputSchema` 也未在服务端运行时校验 | 把 `--root` 当成本地协作边界，不作为不可信多租户沙箱；在客户端再次校验输出 |
| 无头 Chrome 路径 | WebGPU 静帧依赖本机 Chrome 与 GPU 锁，真实超时和失败模式需要环境验证 | 在目标平台单独跑一次 `render_still`，把失败原因和超时纳入重试策略 |

## 参考来源

### 相关高星 GitHub 仓库

- [three.js](https://github.com/mrdoob/three.js)：对照 WebGL、WebGPU 双后端下的场景抽象和渲染器分层，理解 Gelatin 为什么把材质编译独立出来。
- [Filament](https://github.com/google/filament)：对照实时 PBR 引擎的多平台后端与 `matc` 材质编译流程，理解“材质描述”和“目标着色器”之间的边界。
- [KhronosGroup/glTF](https://github.com/KhronosGroup/glTF)：对照运行时 3D 资产的交换格式和 PBR 约定，理解 Gelatin 为什么另设可编辑、可撤销的场景 IR，而不直接把 glTF 当编辑文档。

### 相关深度文章与官方资料

- [WebGPU Specification](https://www.w3.org/TR/webgpu/)：核对 WebGPU 的管道、绑定组、资源和能力模型，支撑本文对 WebGPU 基线路径的讨论。
- [WebGPU Shading Language](https://www.w3.org/TR/WGSL/)：核对 WGSL 的类型、表达式、uniformity 和着色器阶段约束，支撑多目标发射器的语义边界。
- [MCP Specification 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25)：核对 JSON-RPC 传输、能力协商和工具生命周期的官方约定。
- [MCP Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)：核对 `tools/list`、`tools/call`、结构化输出、协议错误和工具执行错误的分层。
