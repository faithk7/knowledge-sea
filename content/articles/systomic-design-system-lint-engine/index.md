---
slug: systomic-design-system-lint-engine
title: Systomic 源码导读：把设计系统契约编译成 Lint 规则
summary: Systomic 用组件注释声明设计系统契约，再以跨文件模块解析、类名静态求值和样式索引在 Oxlint 与 Stylelint 中执行。本文拆解其语义层、规则层、退出动画判定与发布校验链。
topics:
- open-source
tags:
- architecture
- typescript
- antislop
- design
- oxlint
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/iduuck/systomic
  references: []
  generated_at: 2026-12-24T11:59:52.167Z
---

## 核心结论

Systomic 把设计系统的约束写在组件声明旁，再用静态分析在调用点执行。理解它的关键不是记住了多少条规则，而是看懂它如何把「注释、导入图、类名、样式表和 JSX 状态」变成可判定的事实。

| 结论 | 源码依据 |
| --- | --- |
| 契约属于组件声明，调用点只负责遵守 | `@systomic-allow`、`@systomic-disallow`、`policyOfComponent` |
| 类名、样式与浮层识别都集中在语义层，无法证明时返回未知 | `src/utils/classes.ts`、`css.ts`、`overlays.ts` |
| Oxlint 与 Stylelint 共用底层工具，但不共用规则实现 | `src/index.ts`、`src/stylelint/index.ts` |
| 交付物经过示例真 CLI 对比与 npm 包冒烟安装 | `scripts/check-examples.ts`、`scripts/smoke-package.ts` |

==这套系统的核心不变量是：规则层只做判断，跨文件事实由语义层提供，并且未知不会被当成通过。==

## 背景

设计系统在组件库里定义规则，却常常在调用点被 `className`、内联样式和条件渲染绕开。传统 Lint 擅长语法与可访问性，不擅长回答「这个类名是否越过组件的布局职责」「对话框关闭时内容是否提前卸载」。

Systomic 是面向这类问题的 Linter 插件：Oxlint 侧以 JavaScript 插件运行，Stylelint 侧提供 CSS 对应规则；当前仓库版本为 `0.6.0`，要求 Node `>=22`。它把组件注解、类名求值、样式表索引和浮层识别做成共享语义层，再让 29 条 JS 规则与 13 条 CSS 预设规则消费这些事实。

| 组成 | 数量与分层 |
| --- | --- |
| Oxlint 规则 | 29 条，其中 `configs/recommended.json` 启用 25 条，`configs/suggestions.json` 启用 4 条 |
| Stylelint 规则 | 插件注册 15 条，`configs/stylelint.mjs` 启用其中 13 条 |
| 共享语义 | 模块解析、组件注解、类名求值、CSS 索引、浮层识别、替换索引 |
| 运行约束 | 无网络与外部服务；Oxlint JS 插件处于 alpha；只做静态分析，不运行浏览器 |

Systomic 的规则以静态文本和 AST 为依据，不经过 TypeScript 类型检查器，也不执行组件。这个边界决定了它能抓住大量可静态证明的问题，也会对动态值保持沉默。DeepWiki 页面在本轮抓取时返回 HTTP 429，因此本文没有引用其内容；下文结论均以仓库源码、仓库文档与外部官方资料核对。

## 系统全景

先看一个真实用例。团队的设计系统提供 `<Button>`、`<Dialog>` 与 CSS Modules，调用点写了 `<Button className="h-[52px]">`，或者在 `{selected && …}` 中渲染对话框内容。

CI 只运行 Oxlint 与 Stylelint，不启动浏览器，却要回答三个问题：类名是否越权、浮层关闭时内容会不会提前消失、CSS 文件与 TSX 是否遵守同一套规则。

```mermaid
flowchart TD
    accTitle: Lint 运行时组件如何依赖
    subgraph Entry[命令入口]
        A([Oxlint 入口]):::entry
        B([Stylelint 入口]):::entry
    end
    subgraph Plugin[插件执行]
        C[Oxlint 插件]:::core
        D[语义分析层]:::core
        E[Stylelint 插件]:::core
    end
    subgraph Files[项目文件]
        F[/TSX 与 CSS 源码/]:::store
        G[/设计系统注解/]:::store
        H[/预设与设置/]:::store
    end
    A --> C
    B --> E
    C --> D
    D --> F
    D --> G
    H --> C
    E --> F
    E -.->|共享工具| D
```

两个命令行是彼此独立的进程，插件只读项目文件与预设配置，没有任何外部服务调用。缓存都是进程内的 Map，进程结束即失效，文件更新后的编辑器体验取决于下一次 lint 是否重新读取。

因此，==运行时唯一的事实源是本地文件系统，规则输出只是这次 lint 对文件的解释==。这也解释了为什么注解修改后只重新 lint 调用点文件可能看到旧策略：跨文件结果带有与设置和文件修改时间绑定的进程内缓存。

### 关键类型与依赖

```mermaid
flowchart TD
  accTitle: 语义层核心数据如何流动
  N0["模块"]
  N1["类名字面量"]
  N2["类名 token"]
  N3["注解"]
  N4["策略"]
  N0 -->|"数据流经"| N1
  N1 -->|"数据流经"| N2
  N3 -->|"数据流经"| N4
```

语义层没有隐藏的运行时数据库，核心数据沿着「模块 → 类名字面量 → 类名 token」以及「注解 → 策略」两条链流动。

```mermaid
classDiagram
    accTitle: 语义层关键类型与依赖
    class ParsedModule {
        +string file
        +Program program
        +comments
    }
    class ClassLiteral {
        +string value
        +number valueStart
        +via
        +foreign
    }
    class ClassToken {
        +string raw
        +string[] variants
        +string utility
    }
    class PropPolicy {
        +string[] allow
        +string[] disallow
    }
    class Policy {
        <<Map>>
    }
    class ResolvedPolicy {
        +Policy policy
        +string file
    }
    class CssLookup {
        +ofElement()
    }
    class OverlayResolver {
        +isOverlay()
        +selfTriggered()
    }
    ClassLiteral ..> ParsedModule : 可跨文件
    ClassLiteral ..> ClassToken : 拆分为
    ResolvedPolicy "1" *-- "1" Policy : 持有
    Policy "1" *-- "*" PropPolicy : 每个属性
    CssLookup ..> ParsedModule : 读取导入
    OverlayResolver ..> ParsedModule : 解析声明
```

图中 `ResolvedPolicy` 与 `Policy` 的组合由 TypeScript 类型直接表达；`Policy` 是 `Map<string, PropPolicy>`，解析出的字符串仍要由运行时 matcher 解释成允许或拒绝。

| 图上连线 | 源码符号 | 约束由谁保证 |
| --- | --- | --- |
| `ResolvedPolicy → Policy → PropPolicy` | `src/utils/annotations.ts` 的 `Policy`、`PropPolicy`；`src/utils/components.ts` 的 `ResolvedPolicy` | 类型保证键值形状；`parsePolicy` 与 `policyMatcher` 在运行时解释 `allow`/`disallow` |
| `ClassLiteral → ClassToken` | `src/utils/classes.ts` 的 `splitClasses`、`parseClass` | 类型保证字段存在；变体与 important 的切分由运行时解析 |
| `ClassLiteral → ParsedModule` | `src/utils/classes.ts` 的 `collectClassLiterals`、`ClassLiteral.foreign` | 跨文件来源是运行时信息，类型不保证一定可解析 |
| `CssLookup → ParsedModule` | `src/utils/css.ts` 的 `CssLookup`、`loadSheet` | 导入与样式表加载在运行时完成，失败返回空结果 |
| `OverlayResolver → ParsedModule` | `src/utils/overlays.ts` 的 `resolveOverlay` | 深度上限与循环保护都是运行时逻辑 |

### 组件与职责划分

| 子系统 | 组件 | 调用方 | 接口与依赖 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- | --- |
| 分发与校验 | 插件入口与预设 | Oxlint、Stylelint | `definePlugin`；预设 JSON 或 MJS | 配置与规则选项 → 插件对象、规则清单 | 无，预设存于仓库 | `src/index.ts`；`configs/*.json`、`configs/stylelint.mjs` |
| 分发与校验 | 构建与验证链 | CI、发布脚本 | `tsc`、Oxlint 与 Stylelint CLI、npm 安装 | 源码、预设、示例 → `dist/`、期望诊断比对 | 构建产物在 `dist/`；扫描缓存在进程内 | `scripts/build.ts`、`scripts/check-examples.ts`、`scripts/smoke-package.ts` |
| 源码与样式语义 | 模块解析 | 规则与语义工具 | `resolveImport`、`findDeclaration`；依赖 `package.json` 与磁盘 | 导入说明符、`ResolveSettings` → 文件、`Found` 声明 | 进程内模块与导入缓存 | `src/utils/modules.ts`、`packages.ts` |
| 源码与样式语义 | 组件契约 | 契约与组合类规则 | `policyOfComponent`、标签读取；依赖模块解析 | 组件名 → 注释策略、标签值 | 进程内按模块与设置缓存 | `src/utils/annotations.ts`、`components.ts` |
| 源码与样式语义 | 类名求值 | 规则、CSS 索引 | `collectClassLiterals`、`classVisitor`；依赖模块解析 | JSX 属性或调用表达式 → `ClassLiteral[]` 与未解析标记 | 进程内按 AST 缓存 | `src/utils/classes.ts` |
| 源码与样式语义 | 样式索引 | 元素规则 | `ofElement`；依赖 PostCSS 与模块解析 | 类名与样式对象 → 声明、`@apply`、关键帧 | 进程内按文件修改时间缓存 | `src/utils/css.ts`、`styles.ts` |
| 源码与样式语义 | 元素分类索引 | `prefer-component`、浮层规则 | `scanReplacementIndex`、`overlayResolver`；依赖模块解析 | 项目源码与导入 → 替换表、浮层判定 | 进程内扫描缓存，带 TTL 或修改时间 | `src/utils/replacements.ts`、`overlays.ts` |
| Oxlint 规则层 | 规则层 | Oxlint | `defineRule` 的 `create`；依赖语义层 | AST、策略、样式事实 → 诊断与修复 | 无跨文件状态 | `src/rules/*.ts`、`src/suggestions/*.ts` |
| Stylelint 规则层 | CSS 规则引擎 | Stylelint | `createPlugin`、`report`；依赖 `postcss` | PostCSS Root → 警告与修复 | 无跨文件状态 | `src/stylelint/index.ts` |

职责按执行边界与 AST 类型划分，而不是按规则名字划分。语义层集中处理「从哪里读、缓存多久、失败返回什么」，规则层只描述「什么算违规、如何报告」。

| 如果合并边界 | 直接后果 |
| --- | --- |
| 每条规则各自解析导入与注解 | 缓存键、失效时机和失败语义会在规则间分叉，调用点行为不一致 |
| Oxlint 插件直接解析 CSS | 需要引入第二套 CSS 解析与错误模型，失败面与体积都会上升 |
| Stylelint 插件直接读取 JSX 与注解 | CSS 规则需要重建导入图和 TSX 解析，执行上下文变重 |

==职责边界按 AST 与进程划分，并让「未知」沿调用链向上传递，而不是在规则里补猜。==

## 核心组件逐一拆解

下面按子系统拆解九组组件。每组先说明职责与数据流，再给出源码证据与可以迁移的工程实践。

### 子系统一：分发与校验

这一子系统决定「发布什么」与「如何证明发布物可用」，包含插件入口、预设、构建脚本、示例校验与冒烟安装。

#### 组件：插件入口与预设

入口只做注册，预设只做规则清单；两者分开，才能让同一个插件以不同强度进入项目。

```mermaid
flowchart TD
    accTitle: 入口与预设如何把规则交给 Linter
    A([Oxlint 配置]):::entry --> B[预设扩展]:::core
    B --> C[Oxlint 插件]:::core
    C --> D[规则诊断]:::ok
    E([Stylelint 配置]):::entry --> F[CSS 预设]:::core
    F --> G[Stylelint 插件]:::core
    G --> H[CSS 诊断]:::ok
```

Oxlint 侧由 `configs/recommended.json` 与 `configs/suggestions.json` 声明 `jsPlugins` 和规则级别。规则名统一为 `systomic/<rule>`，跨规则共享的设置放在 `settings.systomic`，传入插件的规则选项则留在单条规则的配置里。

Stylelint 侧由 `configs/stylelint.mjs` 导出插件并启用 13 条规则，插件本身注册 15 条。两边共享规则名与部分默认值，但插件实现独立；`prefer-dvh` 等建议规则在 CSS 侧也只报告、不自动修复。

```ts
// src/index.ts 中的 definePlugin（节选，注释为讲解补充）
const plugin = definePlugin({
  meta: { name: "systomic" },
  rules: {
    // 规则键决定调用方看到的名字，对应 systomic/<rule>
    "component-overrides": componentOverrides,
    "prefer-component": preferComponent,
    "required-parts": requiredParts,
    "no-conditional-overlay": noConditionalOverlay,
    "no-conditional-exit-content": noConditionalExitContent,
    "focus-visible": focusVisible,
    // 其余 23 条 JS 规则同样在此注册（本段为节选）
  },
});

export default plugin;
```

**设计与实践**

- **核心设计**：插件入口是薄的注册表，预设是纯数据；升级强度只需改配置，不必改规则。
- **不变量**：规则键唯一、带 `systomic/` 前缀，`jsPlugins` 指向当前包内可执行入口。
- **防住的故障**：预设路径写死到源码，导致发布后的 `node_modules` 中找不到入口；构建脚本会改写并检查残留。
- **可迁移实践**：自动生成规则清单或校验键集合；适用条件是规则数量增长，代价是多一个校验脚本，更简单的替代是单测遍历插件对象。
- **最小契约与测试**：注册表至少暴露规则名到规则的映射；边界测试是构造含一个越界调用的临时项目，断言对应规则名出现在诊断中。

#### 组件：构建与验证链

发布物不是仓库根目录，而是经过编译、路径改写和二次安装验证的 `dist/`。

```mermaid
flowchart TD
    accTitle: 构建产物如何经过两道校验
    subgraph Build[构建]
        A[/源码与预设/]:::store --> B[[构建并改写]]:::core
        B --> C[(dist 产物)]:::store
    end
    subgraph Verify[校验]
        D[/示例期望/]:::store --> E[[示例校验]]:::core
        C --> G[[smoke 安装]]:::core
        E --> H([真实 CLI 通过]):::ok
        G --> H
    end
```

`scripts/build.ts` 先用 `tsc` 把 `src` 编译到 `dist/lib`，再把 `configs` 中 `../src/*.ts` 的引用改写为 `../lib/*.js`，并生成裁剪后的 `package.json`。仓库根 `package.json` 保持 private，因此原始 TS 源码不会随包发布。

`check-examples.ts` 用真实 CLI 运行 `examples/` 并比对 `expect-next-line`；`smoke-package.ts` 把 tarball 装进临时项目再跑一次 CLI，验证发布形态。

```ts
// scripts/build.ts 中的预设改写（节选，注释为讲解补充）
const toLib = (text: string) => text.replace(/\.\.\/src\/([\w/-]+)\.ts/g, "../lib/$1.js");
mkdirSync(path.join(dist, "configs"));
for (const file of readdirSync(path.join(root, "configs"))) {
  const source = readFileSync(path.join(root, "configs", file), "utf8");
  const output = toLib(source);
  // 发布物里不允许残留源码路径，否则安装后预设会指向不存在的文件
  if (output.includes("../src/")) throw new Error(`configs/${file}: unresolved reference to src/`);
  writeFileSync(path.join(dist, "configs", file), output);
}
```

**设计与实践**

- **核心设计**：发布前把「源码可运行」与「包可安装」分开验证，前者用 vitest 与 examples，后者用 tarball 临时安装。
- **不变量**：`dist/configs` 不包含 `../src/`；发布清单只包含 `lib`、`configs` 与必要元数据。
- **防住的故障**：仓库内测试通过、用户安装后预设解析失败；示例注释与真实诊断漂移。
- **可迁移实践**：在 CI 中增加「安装 tarball 后运行真实 CLI」的冒烟步骤；适用条件是发布包含预设或路径映射，代价是每次构建多一次安装，更简单的替代是只验证导出路径存在。
- **最小契约与测试**：预设里的每个 `jsPlugins` 与规则名在安装后可解析；边界测试是在临时项目里运行一次最小示例，断言至少产生一条预期规则诊断。

**子系统设计与实践（分发与校验）**

| 维度 | 小结 |
| --- | --- |
| 分工与共同保证 | 入口负责注册，预设负责强度，构建负责路径改写，examples 与 smoke 负责证明发布物可用 |
| 设计取舍 | 根包 private、只发布 `dist/`，增加一次构建和安装成本，换取发布形态可验证与源码不泄漏 |
| 可迁移实践 | 把「构建产物 + 预设 + 冒烟安装」作为最小发布契约；条件是工具包含配置入口，代价是 CI 时间上升，更简替代是本地 `npm pack` 后手工验证 |
| 最小契约与边界测试 | 最小契约是安装后可解析的预设、插件入口与规则名；边界测试是篡改预设后运行构建应报错，或用 tarball 安装后跑最小示例应产生诊断 |

### 子系统二：源码与样式语义

这一层把 AST、导入图、注释和样式表变成规则可消费的事实。它的核心原则是「不能证明就返回未知」，让规则在信息不足时选择不报告，而不是猜一个结论。

#### 组件：模块解析

模块解析解决的是「这个本地名字到底来自哪个文件、哪个声明」，它把相对路径、别名和包导出统一成可解析的文件。

```mermaid
flowchart TD
    accTitle: 导入路径如何解析为文件
    A([导入路径]):::entry --> B{相对路径}:::core
    B -->|是| C[补扩展名解析]:::core
    B -->|否| D{匹配别名}:::core
    D -->|是| E[按别名解析]:::core
    D -->|否| F{允许包}:::core
    F -->|是| G[读包导出]:::core
    F -->|否| H[返回空]:::warn
```

解析顺序是相对路径、别名、包。相对路径与别名都会尝试补全 `.tsx`、`.ts`、`.d.ts` 等扩展名；包解析则检查 `followsPackage` 与 `package.json` 的 `exports`，按 `source`、`types`、`import`、`module`、`default`、`require` 的条件顺序寻找文件。

`loadModule` 会按文件修改时间缓存解析结果，变更后递增 `moduleEpoch` 使跨文件派生缓存失效。`resolveImport` 自身还有约 500ms 的结果缓存，因此短时间内多次命中会复用同一答案。

```ts
// src/utils/modules.ts 中的 resolveImport（节选，省略缓存读写，注释为讲解补充）
export function resolveImport(fromFile: string, specifier: string, settings: ResolveSettings): string | null {
  const dir = path.dirname(fromFile);
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return withExtension(path.resolve(dir, specifier));
  }
  const alias = settings.alias ?? { "@/": "src/" };
  for (const [prefix, target] of Object.entries(alias)) {
    if (specifier.startsWith(prefix)) {
      const root = packageRoot(dir);
      // 别名相对最近的 package.json 根目录解析，而不是当前工作目录
      return withExtension(path.resolve(root, target, specifier.slice(prefix.length)));
    }
  }
  const parsed = splitSpecifier(specifier);
  if (parsed && followsPackage(parsed.name, settings.packages)) {
    // 包导入走 exports 条件；失败时返回 null，由调用方决定停止追踪
    return resolvePackage(fromFile, specifier, withExtension, settings.conditions);
  }
  return null;
}
```

**设计与实践**

- **核心设计**：把「路径变成文件」单独成层，缓存键包含解析根目录与设置，避免不同包的别名互相污染。
- **不变量**：解析失败返回 `null`，不抛错、不伪造文件；包解析只跟随 `settings.packages` 允许的包。
- **防住的故障**：`.` 与 `..` 越界或包名误判；文件更新后继续使用旧声明。
- **可迁移实践**：给解析器加「结果 + 缓存时间 + 修改时间」三层缓存；适用条件是 lint 需要跨文件读取，代价是进程内状态与失效逻辑，更简单的替代是每次重新读文件。
- **最小契约与测试**：解析器输入说明符与根目录，输出真实文件路径或 `null`；边界测试是改写目标文件后重新解析，断言新内容生效。

#### 组件：组件契约

组件契约从组件声明上方的块注释读取 `@systomic-allow` 与 `@systomic-disallow`，规则据此判断调用点能传什么。

```mermaid
classDiagram
    accTitle: 组件契约的策略类型
    class PropPolicy {
        +string[] allow
        +string[] disallow
    }
    class Policy {
        <<Map>>
    }
    class ResolvedPolicy {
        +Policy policy
        +string file
    }
    class ClassMatcher {
        <<function>>
        +match(utility)
    }
    class StyleMatcher {
        <<function>>
        +match(property)
    }
    ResolvedPolicy "1" *-- "1" Policy : 持有
    Policy "1" *-- "*" PropPolicy : 每个属性
    ClassMatcher ..> PropPolicy : 编译策略
    StyleMatcher ..> PropPolicy : 编译策略
```

图中 `ClassMatcher` 与 `StyleMatcher` 分别对应 `src/utils/class-groups.ts` 的 `classMatcher()` 与 `styleMatcher()`，它们是函数而非类。没有 `allow` 行时该属性不检查，`allow` 与 `disallow` 同时存在时，最终结果是二者之差。

`@systomic-allow none` 或 `@systomic-disallow *` 会直接禁止该属性；`placement`、`sizing`、`layout` 只在类名和样式属性上展开为组，其他属性按字面量值匹配。==没有 allow 行的属性不检查，写了 disallow 的属性必须遵守==。

```ts
// src/utils/annotations.ts 中的 parsePolicy 与 policyMatcher（节选，注释为讲解补充）
export function parsePolicy(comment: string): Policy {
  const policy: Policy = new Map();
  for (const match of comment.matchAll(TAG)) {
    const kind = match[1] as "allow" | "disallow";
    const prop = match[2] as string;
    const values = (match[3] ?? "").replace(/\*\/.*$/, "").split(/[\s,]+/).filter(Boolean);
    const entry = policy.get(prop) ?? { allow: null, disallow: [] };
    // 同一属性可以写多行 allow，值会累积；disallow 同样累积
    if (kind === "allow") entry.allow = [...(entry.allow ?? []), ...values];
    else entry.disallow.push(...values);
    policy.set(prop, entry);
  }
  return policy;
}

export function policyMatcher<T>(rule: PropPolicy, expand: (value: string) => (input: T) => boolean) {
  const compile = (values: string[]) => {
    if (values.includes("*")) return () => true;
    const tests = values.filter((value) => value !== "none").map(expand);
    return (input: T) => tests.some((test) => test(input));
  };
  const allowed = rule.allow === null ? () => true : compile(rule.allow);
  const disallowed = compile(rule.disallow);
  // 同时写 allow 与 disallow 时取差集，disallow 永远优先
  return (input: T) => allowed(input) && !disallowed(input);
}
```

**设计与实践**

- **核心设计**：把契约放在组件声明旁，调用点不需要重复声明；规则从导入图追到声明锚点读取策略。
- **不变量**：只有声明的块注释才算契约；注释与声明之间只能有空白；策略来源文件会随诊断一起指出。
- **防住的故障**：调用点自行扩展组件样式；组件升级策略后调用点仍按旧约定使用。
- **可迁移实践**：用注释或元数据把策略挂在定义处，再在调用点校验；适用条件是定义与使用分属不同文件，代价是依赖发布时保留元数据，更简替代是集中式配置表。
- **最小契约与测试**：解析器至少输出每个属性的允许值与禁止值；边界测试是 `allow layout` 加 `disallow h-*`，断言 `w-8` 通过、`h-8` 被拒。

#### 组件：类名求值

类名求值把 JSX 中的类名表达式还原成静态字符串集合；它不是运行 JavaScript，而是对有限语法做抽象解释。

```mermaid
flowchart TD
    accTitle: 类名表达式如何变成静态字面量
    A([类名表达式]):::entry --> B{字面量}:::core
    B -->|是| C[记录字面量]:::core
    B -->|否| D{引用或调用}:::core
    D -->|是| E[解析声明与 tv]:::core
    E --> F{静态可解}:::core
    F -->|是| C
    F -->|否| G[标记不确定]:::warn
    C --> H[拆成类名 token]:::ok
```

求值支持字面量、模板字符串、条件与逻辑表达式、数组、对象、`const` 变量、`cva`/`tv` 槽位、对象映射和跨文件导入。深度上限是 8，`seen` 集合阻止循环引用；遇到成员调用、无法解析的标识符或 `tv` 配置缺口时，会写入 `unresolved`。==静态求值的边界是显式的不确定，而不是空结果==。

`valueStart` 只有在原始文本与解析值一致时才可写回，因此转义字符串和跨文件字面量不会生成错误的自动修复。需要完整类名集合的规则会先检查 `hasUnresolvedClasses`，避免因信息不完整而误报。

```ts
// src/utils/classes.ts 中的 walkNode（节选，注释为讲解补充）
case "CallExpression": {
  const name = calleeName(expr);
  if (name && walk.callees.includes(name)) {
    // cn、clsx、cva、tv 等辅助函数的参数就是类名
    for (const arg of expr.arguments) walkNode(arg as ESTree.Node, walk);
    break;
  }
  if (!walk.resolve) break;
  const callee = unwrap(expr.callee as ESTree.Expression);
  if (callee.type === "MemberExpression") {
    const key = memberKey(callee);
    if (key === null) walk.unresolved.value = true;
    else walkSlotCall(walk, callee.object as ESTree.Node, key, expr);
    break;
  }
  if (callee.type !== "Identifier") {
    unknown(walk);
    break;
  }
  const target = resolveName(walk, callee as ESTree.IdentifierReference);
  if (!target) unknown(walk);
  // count() 对应 const { count } = slots() 的解构调用
  if (target?.property !== undefined) {
    const inner = enter(walk, target, expr);
    if (inner) walkSlotCall(inner, target.node, target.property, expr);
    else walk.unresolved.value = true;
    break;
  }
  follow(walk, target, expr, (node, inner) => {
    const body = functionBody(node);
    walkNode(body ?? node, inner);
  });
  break;
}
```

**设计与实践**

- **核心设计**：用有界抽象解释替代执行；只跟随 `const` 声明、函数返回值与显式类名辅助函数。
- **不变量**：不确定结果必须带 `unresolved` 标记；自动修复只在单文件、可定位的原始字面量上进行。
- **防住的故障**：把动态拼接的类名当成空集合而漏报；跨文件改写导致修复错位。
- **可迁移实践**：给静态求值器加「未知」状态并在依赖它的判定里传播；适用条件是规则需要从表达式提取字符串，代价是可能漏报，更简单的替代是只扫描字面量。
- **最小契约与测试**：求值器输出字面量列表与是否可能不完整；边界测试是 `className={condition ? "p-2" : external}`，断言结果包含 `p-2` 且标记不确定。

#### 组件：样式索引

样式索引把 CSS Modules、副作用导入的样式表、全局样式表和 `@apply` 汇总成元素可见的声明，供规则计算几何与视觉约束。

```mermaid
classDiagram
    accTitle: 样式索引的数据结构
    class CssLookup {
        +ofElement()
        +globalSheets()
    }
    class Sheet {
        +byClass
        +keyframes
    }
    class SheetRule {
        +selector
        +conditional
        +declarations
    }
    class ElementCss {
        +declarations
        +applied
        +keyframes
    }
    class StyleResolver {
        +objectsOf()
        +objectsOfElement()
    }
    class StyleEntry {
        +string name
        +ObjectProperty property
        +Node[] values
    }
    CssLookup "1" --> "*" Sheet : 加载
    Sheet "1" *-- "*" SheetRule : 包含
    CssLookup ..> ElementCss : 生成
    StyleResolver ..> StyleEntry : 生成
```

`CssLookup` 从当前文件找 CSS Modules 与副作用样式表，再合并 `settings.systomic.stylesheets` 的 glob；`indexSheet` 用 PostCSS 展开嵌套选择器、`@utility` 和关键帧，保留来源顺序并标记 `@layer` 内的声明。

`ofElement` 把元素上的类名、`@apply` 与模块引用翻译成 `ElementCss`；选择器只要在类名之后还有伪类、属性或祖先限定，就被标为条件样式。行内样式与 StyleX 由 `StyleResolver` 另外展开，二者最终都由规则读取。

```ts
// src/utils/css.ts 中的 indexSheet（节选，注释为讲解补充）
export function indexSheet(root: Root, file: string): Sheet {
  const rules: SheetRule[] = [];
  const keyframes = new Map<string, CssDeclaration[]>();
  root.walkRules((rule) => {
    if (rule.parent?.type === "atrule" && (rule.parent as AtRule).name.endsWith("keyframes")) return;
    rules.push(sheetRule(rule, resolveSelector(rule), file));
  });
  // Tailwind v4 的 @utility 也当作一个类规则索引
  root.walkAtRules("utility", (atRule) => {
    const selector = utilitySelector(atRule);
    if (selector) rules.push(sheetRule(atRule, selector, file));
  });
  // 按源码位置排序，模拟声明在级联中的先后
  rules.sort((a, b) => (a.node.source?.start?.offset ?? 0) - (b.node.source?.start?.offset ?? 0));
  const byClass = new Map<string, SheetRule[]>();
  for (const rule of rules) {
    for (const match of rule.selector.matchAll(/\.((?:\\.|[\w-])+)/g)) {
      const name = (match[1] as string).replace(/\\(.)/g, "$1");
      const list = byClass.get(name) ?? [];
      if (!list.includes(rule)) list.push(rule);
      byClass.set(name, list);
    }
  }
  root.walkAtRules(/keyframes$/, (atRule) => {
    const declarations: CssDeclaration[] = [];
    atRule.walkDecls((decl) => {
      declarations.push({ prop: toCamelCase(decl.prop), value: decl.value, conditional: true, selector: `@keyframes ${atRule.params}`, file, line: decl.source?.start?.line ?? 0, node: decl });
    });
    keyframes.set(atRule.params.trim(), declarations);
  });
  return { file, rules, byClass, keyframes };
}
```

**设计与实践**

- **核心设计**：把「类名到声明」和「样式对象到声明」都归一到同一种可枚举事实，规则不需要知道来源是 CSS、StyleX 还是行内对象。
- **不变量**：`@apply` 与声明保留源码顺序；条件选择器必须标记；找不到样式表时返回空集合而不是抛错。
- **防住的故障**：只检查 JSX 类名而忽略 CSS Modules 背后的 `height: 52px`；层叠顺序混乱导致误判最终值。
- **可迁移实践**：把样式来源统一成「带来源、顺序和条件标记的声明列表」；适用条件是规则需要跨 CSS 与 JS 求值，代价是解析成本与缓存，更简替代是只检查显式类名。
- **最小契约与测试**：每条声明至少带属性、值、条件标记与顺序；边界测试是 `.menu:hover { height: 52px }` 加 `@apply h-8`，断言条件标记与顺序都被保留。

#### 组件：元素分类索引

浮层识别与替换索引都在回答「这个 JSX 元素是什么」，前者依赖导入来源与组件返回值，后者依赖项目扫描与注解。

```mermaid
flowchart TD
    accTitle: 替换索引与浮层识别如何服务规则
    subgraph Index[项目扫描]
        A[/组件注解/]:::store --> B[[替换扫描]]:::core
        C[/导入与组件定义/]:::store --> D[[浮层解析]]:::core
        E[/配置与选项/]:::store --> B
        E --> D
    end
    B --> F[(替换索引)]:::store --> G([替换规则]):::ok
    D --> H([浮层规则]):::ok
```

`scanReplacementIndex` 默认遍历当前 `package.json` 所在包，跳过 `node_modules`、构建目录、点目录和嵌套包；它先用字节包含判断过滤掉不含 `@systomic-replaces` 的文件，再只解析命中的文件。扫描结果按根目录与 `sources` 缓存 2 秒，单文件按修改时间缓存。

`overlayResolver` 先看导入是否来自已知浮层库，再看本地组件是否返回浮层、`createPortal` 或 `role="dialog"`，最后才按名称模式兜底。它限制组件追踪深度为 4，并用 `pending` 集合阻止自引用导致无限递归。

```ts
// src/utils/replacements.ts 中的 scanReplacementIndex（节选，注释为讲解补充）
export function scanReplacementIndex(root: string, sources: string[] | undefined): ReplacementIndex {
  const key = sources === undefined ? root : `${root}\0${sources.join("\0")}`;
  const now = Date.now();
  const cached = scanCache.get(key);
  // 扫描结果在很短时间内复用，兼顾一次 lint 的多次查询与编辑器的频繁调用
  if (cached && now - cached.checkedAt < SCAN_TTL_MS) return cached.index;
  const files = sources === undefined ? walkDefault(root) : collectCustomFiles(root, sources);
  const replacements: Replacement[] = [];
  for (let i = 0; i < files.length; i++) {
    const found = scanFile(files[i]!);
    if (found.length > 0) replacements.push(...found);
  }
  // 按文件排序，保证同一元素对应多个组件时诊断顺序稳定
  if (replacements.length > 1) {
    replacements.sort((a, b) => {
      const fa = a.file ?? "";
      const fb = b.file ?? "";
      return fa < fb ? -1 : fa > fb ? 1 : 0;
    });
  }
  const index = buildReplacementIndex(replacements);
  scanCache.set(key, { checkedAt: now, index });
  return index;
}
```

**设计与实践**

- **核心设计**：把「元素到组件」和「元素到浮层」都做成可缓存的派生索引；规则只消费索引与 resolver。
- **不变量**：声明 `@systomic-replaces` 的文件本身不再被该元素规则报告；浮层解析有深度与循环保护。
- **防住的故障**：设计系统源码内部大量 `button` 被自己的规则误报；无法识别的第三方组件被强行当作浮层。
- **可迁移实践**：在项目级扫描中先做廉价字节过滤，再解析命中文件，并为跨文件索引设置短 TTL；适用条件是规则需要全仓元数据，代价是首次扫描成本与缓存一致性，更简替代是显式配置映射。
- **最小契约与测试**：索引至少输出标签、目标组件、例外与声明文件；边界测试是同一文件同时声明 `@systomic-replaces button` 与使用裸 `<button>`，断言声明文件内不报、调用文件报。

**子系统设计与实践（源码与样式语义）**

| 维度 | 小结 |
| --- | --- |
| 分工与共同保证 | 模块解析提供「声明在哪」，组件契约提供「允许什么」，类名与样式索引提供「实际用了什么」，元素分类提供「元素是谁」 |
| 设计取舍 | 全部采用保守静态分析：有界深度、TTL 缓存、未知不猜；代价是漏报，收益是诊断可解释、误报可控 |
| 可迁移实践 | 把跨文件事实做成带「未知」状态的缓存层；条件是规则依赖导入图，代价是失效逻辑复杂，更简替代是单文件分析 |
| 最小契约与边界测试 | 最小契约是解析失败返回空值或显式未知；边界测试是修改声明后重新解析应得到新策略，删除注解后调用点规则应停止报告 |

### 子系统三：Oxlint 规则层

规则层不保存跨文件状态，它把语义层给出的事实与自身的策略结合，输出诊断、建议或自动修复。按行为可以分成契约、交互状态、度量动效三族。

#### 组件：Oxlint 规则层

契约族关心「调用点有没有越过组件职责」；状态族关心「条件渲染与动画生命周期是否冲突」；度量族把类名与声明归一成 px、ms、百分比后与阈值比较。

```mermaid
flowchart TD
    accTitle: 组件契约规则如何分流属性
    A([大写组件元素]):::entry --> B{有策略}:::core
    B -->|否| X[跳过]:::warn
    B -->|是| C{属性类型}:::core
    C -->|类名| D[classMatcher]:::core
    C -->|样式| E[styleMatcher]:::core
    C -->|其他| F[字面量值]:::core
    D --> G[报告越界]:::danger
    E --> G
    F --> G
```

契约族包括 `component-overrides`、`component-icons`、`prefer-component`、`required-parent`、`required-parts` 等。它们先解析组件策略或标签，再把类名、样式属性、字面量值或组合结构交给匹配器；只有静态可判的部分才会报告。

`component-overrides` 先检查 Tailwind 类名，再通过 `checkModuleClasses` 检查 CSS Modules 与 `@apply`；样式分支由 `StyleResolver` 展开，运行时值不检查。

```ts
// src/rules/component-overrides.ts：JSXOpeningElement 内的类名分支（节选，注释为讲解补充）
// 进入此分支前，节点已通过大写组件、策略与属性检查
if (classAttributes.includes(prop)) {
  const matches = classMatcher(rule);
  const allowed = describePolicy(rule);
  for (const literal of classLiteralsOfAttribute(context, attribute, callees)) {
    for (const token of splitClasses(literal.value)) {
      if (matches(token.utility)) continue;
      context.report({
        messageId: "classNotAllowed",
        // 共享变量在别处定义时，报告调用点而不是定义处
        loc: literal.via ? literal.via.loc : classLoc(context, literal, token),
        data: { component, allowed, found: token.raw },
      });
    }
  }
  // CSS Modules 的声明与 @apply 也按同一策略检查
  checkModuleClasses(node, attribute, rule, component);
  continue;
}
```

```mermaid
flowchart TD
    accTitle: 条件渲染的内容属于哪类规则
    A([条件 JSX]):::entry --> B{在浮层内}:::core
    B -->|否| X[跳过]:::warn
    B -->|是| C{分支是浮层}:::core
    C -->|是| D[条件浮层规则]:::danger
    C -->|否| E{同一状态}:::core
    E -->|是| F[退出内容规则]:::danger
    E -->|否| G[跳过]:::warn
```

状态族包括 `no-conditional-overlay`、`no-conditional-exit-content`、`enforce-skeleton` 等：先判断 JSX 结构，再追组件身份与状态，没有证据就返回。

`no-conditional-overlay` 报告被条件包住或提前返回卸载的浮层，并建议改为 `open`；`no-conditional-exit-content` 只在找到 open/close 证据时判定。

```mermaid
flowchart TD
    accTitle: 同步步如何区分立即清理与异步清理
    A([关闭调用]):::entry --> B{清理在同一同步步}:::core
    B -->|是| C[报告关闭清空]:::danger
    B -->|否| D[不报告]:::warn
    E([await 之后清理]):::entry --> D
    F([动画结束清理]):::entry --> D
```

退出内容的判定依赖「同步步」：`callsIn` 与 `momentOf` 把函数起点和 `await` 次数组合成时间键，只有与关闭调用发生在同一同步步的清理才会被算作「关闭时清空」。这避免把 `await` 之后的异步清理误判为立即清空。

```ts
// src/rules/no-conditional-exit-content.ts 中的 callsIn 与 momentOf（节选，注释为讲解补充）
function callsIn(fn: ESTree.Node, helpers: Map<string, ESTree.Node>, top: ESTree.Node, seen = new Set<ESTree.Node>(), at?: string): TimedCall[] {
  if (seen.has(fn)) return [];
  seen.add(fn);
  const out: TimedCall[] = [];
  const body = (fn as ESTree.Function).body as ESTree.Node | null;
  if (!body) return out;
  const visit = (call: ESTree.Node) => {
    if (call.type !== "CallExpression") return;
    // 助手函数的同步起点沿用调用处的时间步，await 之后进入新的时间步
    const own = momentOf(call, top);
    const moment = at === undefined ? own : own === `${top.start}:0` ? at : `${at}>${own}`;
    out.push({ call, moment });
    const helper = call.callee.type === "Identifier" ? helpers.get(call.callee.name) : undefined;
    if (helper) out.push(...callsIn(helper, helpers, helper, seen, moment));
  };
  visit(body);
  walk(body, visit);
  return out;
}

function momentOf(node: ESTree.Node, top: ESTree.Node): string {
  let fn: ESTree.Node | undefined = node;
  while (fn && fn !== top && !(isFunction(fn) && fn !== node)) fn = fn.parent as ESTree.Node | undefined;
  const scope = fn ?? top;
  if (scope === node) return `${scope.start}:0`;
  // 计算节点之前出现的 await 数量；同一作用域内的 await 越多，时间步越晚
  let ends = awaitsCache.get(scope);
  if (!ends) {
    ends = [];
    walk(scope, (child) => {
      if (isFunction(child)) return false;
      if (child.type === "AwaitExpression") ends!.push(child.end);
    });
    awaitsCache.set(scope, ends);
  }
  let awaits = 0;
  for (let i = 0; i < ends.length; i++) if (ends[i]! <= node.start) awaits++;
  return `${scope.start}:${awaits}`;
}
```

度量族把数值换算成同一单位再比较：

```mermaid
flowchart TD
    accTitle: 度量规则如何归一化再比较
    A([类名与声明]):::entry --> B[提取数值与单位]:::core
    B --> C{单位可换算}:::core
    C -->|否| X[跳过]:::warn
    C -->|是| D[换算为 px 或 ms]:::core
    D --> E{超过阈值}:::core
    E -->|否| Y[通过]:::ok
    E -->|是| F[报告或建议]:::danger
```

`animation-duration` 按元素或所属浮层选择类别上限，`concentric-radius` 比较父子圆角，`hit-slop` 用伪元素负 inset 计算实际点击区；其余规则把字号、字距或模糊值换算到可比较的单位。

| 规则 | 输入与归一化 | 判定与默认 | 修复 | 源码 |
| --- | --- | --- | --- | --- |
| `animation-duration` | Tailwind 时长、内联/StyleX 声明、Motion props；按元素或所属浮层分类 | 160ms 按压、200ms 提示、250ms 下拉、300ms 默认、400ms toast、500ms 模态；`animate-spin` 等循环类跳过 | 建议缩短 | `src/rules/animation-duration.ts`、`utils/durations.ts` |
| `concentric-radius` | 父级圆角、padding、border 与子级圆角 | 内圆角应等于外圆角减 padding 减 border；最近刻度差 2px 内可通过 | 建议替换 | `src/rules/concentric-radius.ts`、`utils/radius.ts` |
| `hit-slop` | 交互元素的宽高、伪元素负 inset 与自定义热区类 | 可见目标小于 24×24px 且没有扩大点击区；未定位时同时报告 | 追加或生成样式 | `src/rules/hit-slop.ts`、`utils/hit-slop.ts` |
| `letter-spacing` | `tracking-*`、CSS 声明与任意属性；换算为 em | 允许 -2% 到 0%；正字距与过紧字距报告 | 钳制到最近边界 | `src/rules/letter-spacing.ts`、`utils/letter-spacing.ts` |
| `input-font-size` | 文本输入的字号与视口/移动端条件 | 手机文本域小于 16px 会触发 iOS Safari 缩放 | 建议提高 | `src/rules/input-font-size.ts`、`utils/font-size.ts` |

**设计与实践**

- **核心设计**：每条规则自力持有 schema、消息与文档 URL，跨规则共享语义层；自动修复仅覆盖可静态定位的字面量。
- **不变量**：无法证明的元素、属性值与状态不报告；修复不越过文件边界，也不改写运行时表达式。
- **防住的故障**：把动态值或自触发浮层误报；修复错位导致源码被破坏。
- **可迁移实践**：把「报告」与「修复」分层，修复只在 AST 节点和原文区间都确定时生成；适用条件是 lint 需要 autofix，代价是诊断与修复路径分离，更简替代是只给建议。
- **最小契约与测试**：规则至少暴露稳定的 messageId 与可定位节点；边界测试是 `className={styles.big}` 对应 `.big { height: 4rem }` 且策略为 `placement`，断言报告在属性上而不是 CSS 文件。

**子系统设计与实践（Oxlint 规则层）**

| 维度 | 小结 |
| --- | --- |
| 分工与共同保证 | 契约族守住组件边界，状态族守住浮层与动画生命周期，度量族守住可量化视觉约束；三者共用语义层与诊断消息约定 |
| 设计取舍 | 规则数量多但单条规则不互相调用；代价是部分语义在规则间重复判断，收益是规则可独立开关、可独立测试 |
| 可迁移实践 | 建立「规则族 + 共享语义层」的插件结构；条件是规则数量会增长，代价是语义层边界需要维护，更简替代是少量规则直接内联 |
| 最小契约与边界测试 | 最小契约是每条规则有唯一名称、可单独启用并带稳定 messageId；边界测试是启用单条契约规则时，合法调用静默、越界调用被报告 |

### 子系统四：Stylelint 规则层

CSS 文件无法交给 Oxlint 解析，于是仓库提供一份独立的 Stylelint 插件，用同名规则覆盖样式表与 `@apply` 中的问题。

#### 组件：CSS 规则引擎

Stylelint 插件把 PostCSS Root 当作输入，把规则函数注册为 `systomic/<rule>`，共享类名解析、样式表索引与数值换算工具。

```mermaid
sequenceDiagram
    accTitle: CSS 规则如何进入 Stylelint 并返回修复
    participant Dev as 开发者
    participant SL as Stylelint
    participant SK as Stylelint 插件
    participant PC as PostCSS 根节点
    Dev->>SL: 保存 CSS 文件
    SL->>PC: 解析为 PostCSS AST
    SL->>SK: 执行 systomic 规则
    SK->>PC: 遍历规则与声明
    alt 命中规则
        SK-->>SL: report 并附带 fix
        SL-->>Dev: 输出诊断或写回修复
    else 未命中
        SK-->>SL: 无警告
        SL-->>Dev: 保持原文件
    end
```

规则函数遵循 `createPlugin`、`ruleMessages`、`validateOptions`、`report` 约定；`focus-visible` 与 `origin-aware-scale` 为 error，`prefer-dvh` 只报告不修复，因为 `dvh` 会改变移动端布局。

`focus-visible` 同时遍历选择器与 `@apply`：选择器里的 `:focus` 被替换为 `:focus-visible`，`@apply` 中的 `focus:` 变体也会被改写。修复只在 `report` 的 `fix` 回调内进行，遵循 Stylelint 的禁用区间与修复流程。

```ts
// src/stylelint/index.ts 中的 focusVisible（节选，注释为讲解补充）
const focusVisible: Rule = (primary, secondary: { ignoreSelectors?: string[] } = {}) => (root, result) => {
  if (!validateOptions(result, FOCUS_VISIBLE, { actual: primary }, {
    actual: secondary,
    possible: { ignoreSelectors: [isString] },
    optional: true,
  })) {
    return;
  }
  const ignore = (secondary?.ignoreSelectors ?? DEFAULT_IGNORE).map((pattern) => new RegExp(pattern));
  root.walkRules((rule) => {
    const replaced = rule.selector.replace(FOCUS_PSEUDO, (match, compound: string) =>
      ignore.some((pattern) => pattern.test(compound)) ? match : `${compound}:focus-visible`,
    );
    if (replaced === rule.selector) return;
    report({
      ruleName: FOCUS_VISIBLE,
      result,
      node: rule,
      message: focusMessages.rejected(":focus", ":focus-visible"),
      word: ":focus",
      fix: () => {
        rule.selector = replaced;
      },
    });
  });
};
```

**设计与实践**

- **核心设计**：CSS 规则按 Stylelint 的规则协议独立实现，只复用无副作用的解析、换算与 token 工具。
- **不变量**：诊断通过 `report` 发出；修复必须通过 `fix` 回调；未列出的规则不会假装在 CSS 侧存在。
- **防住的故障**：Stylelint 直接改 AST 导致其余规则或禁用区间失效；把只存在于 JSX 的约束误套到 CSS 文件。
- **可迁移实践**：为第二 Linter 建立同名规则子集，并显式记录差异与默认级别；适用条件是同一策略横跨两种文件类型，代价是规则实现重复，更简替代是只在一侧检查并在文档中声明盲区。
- **最小契约与测试**：每条 CSS 规则至少有 `ruleName`、`messages`、`meta.url`，并在 `createPlugin` 中注册；边界测试是 `.button:focus` 加 `@apply focus:ring-2`，断言自动修复后分别变为 `:focus-visible` 与 `focus-visible:ring-2`。

**子系统设计与实践（Stylelint 规则层）**

| 维度 | 小结 |
| --- | --- |
| 分工与共同保证 | 校验 CSS 选择器、声明与 `@apply`，与 Oxlint 侧共同覆盖「TSX 内联 + CSS 文件」的样式规则 |
| 设计取舍 | 接受规则实现重复，换取符合 Stylelint 插件协议、无需让 Oxlint 解析 CSS；预设只启用 13 条有对应语义的规则 |
| 可迁移实践 | 将跨 Linter 的规则写成「同一规则名 + 独立实现 + 明确默认级别」；条件是团队同时维护 TSX 与 CSS，代价是双份测试，更简替代是只在样式表侧检查 |
| 最小契约与边界测试 | 最小契约是预设可独立挂载，规则遵循 Stylelint 插件协议；边界测试是修复前后的 `@apply focus:` 与 `:focus` 分别变为 `focus-visible` 变体与伪类 |

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 两条入口链路如何起止
  N0["组件契约检查"]
  N1["浮层退出内容判定"]
  N2["Oxlint"]
  N3["诊断"]
  N4["静默"]
  N2 -->|"接收文件后检查"| N0
  N2 -->|"接收文件后判定"| N1
  N0 -->|"输出诊断"| N3
  N0 -->|"静默结束"| N4
  N1 -->|"输出诊断"| N3
  N1 -->|"静默结束"| N4
```

下面沿两个真实入口追踪：一次组件契约检查，以及一次浮层退出内容的判定。两条链路都从 Oxlint 接到文件开始，以诊断或静默结束。

### 链路一：组件契约检查

典型场景是调用点给 `<Button>` 传入 `className="h-[52px]"`，而组件声明只允许 `placement`。读者可以看到策略从哪里来、类名如何被拆开，以及越界时谁负责报告。

```mermaid
sequenceDiagram
    accTitle: 组件契约检查的调用与返回
    participant Dev as 开发者
    participant OL as Oxlint
    participant PL as Oxlint 插件
    participant CT as 组件契约
    Dev->>OL: 保存 Button.tsx
    OL->>PL: 访问 JSX 元素
    PL->>CT: policyOfComponent
    Note over CT: 内部调用 findDeclaration
    CT-->>PL: 策略与来源文件
    PL->>PL: 收集类名并拆 token
    alt 类名越界
        PL-->>Dev: 报告并指出声明文件
    else 全部允许
        PL-->>OL: 无诊断
    end
```

这条链路全部是同步调用：Oxlint 在内存中把 AST 节点交给规则，插件同步读取磁盘上的声明与样式表。没有异步交接，也没有状态提交点。

失败责任在规则侧：越界诊断由 `component-overrides` 报告；模块解析失败时 `policyOfComponent` 返回 `null`，规则静默跳过，不猜测组件策略。

```mermaid
flowchart TD
    accTitle: 越界类名在哪一步报告
    A([JSX 类名属性]):::entry --> B[[收集字面量]]:::core
    B --> C{工具类允许}:::core
    C -->|否| D[报告类名越界]:::danger
    C -->|是| E{模块类允许}:::core
    E -->|否| D
    E -->|是| F[通过]:::ok
```

越界工具类与越界 CSS Modules 声明最终都落到同一个 `classNotAllowed` 消息，但定位点不同：前者指向类名字面量，后者指向 JSX 属性。

```ts
// src/rules/component-overrides.ts 中的 checkModuleClasses（节选，注释为讲解补充）
function checkModuleClasses(opening: ESTree.JSXOpeningElement, attribute: ESTree.JSXAttribute, rule: PropPolicy, component: string) {
  const sheet = css.ofElement({ ...opening, attributes: [attribute] } as ESTree.JSXOpeningElement, classAttributes, callees);
  const matchesStyle = styleMatcher(rule);
  const matchesClass = classMatcher(rule);
  const allowed = describePolicy(rule);
  const reported = new Set<string>();
  const report = (found: string) => {
    if (reported.has(found)) return;
    reported.add(found);
    context.report({ messageId: "classNotAllowed", node: attribute, data: { component, allowed, found } });
  };
  // CSS Modules 的声明按 CSS 属性组检查，.big { height } 不能通过 placement
  for (const declaration of sheet.declarations) {
    if (declaration.fromModule && !matchesStyle(declaration.prop)) report(`.${declaration.className} { ${declaration.prop} }`);
  }
  // @apply 的 Tailwind 工具类按类名组检查
  for (const { token, className, fromModule } of sheet.appliedFrom) {
    if (fromModule && !matchesClass(token.utility)) report(`.${className} { @apply ${token.raw} }`);
  }
}
```

### 链路二：退出内容判断

第二个场景是对话框由 `open={!!selected}` 控制，内容写成 `{selected && <Dialog.Content><Editor /></Dialog.Content>}`。读者会看到规则如何确认容器、展开状态来源，并在 `derivedOpen` 与 `resetOnClose` 之间分流。

```mermaid
sequenceDiagram
    accTitle: 退出内容判断的调用与返回
    participant Dev as 开发者
    participant OL as Oxlint
    participant EX as 退出内容规则
    participant OV as 浮层识别
    Dev->>OL: 保存 Dialog.tsx
    OL->>EX: 访问条件表达式
    EX->>OV: 最近容器是浮层
    OV-->>EX: 容器名称
    EX->>EX: 展开条件读取的状态
    alt 条件来自打开状态
        EX-->>Dev: 报告派生 open
    else 关闭时清空状态
        EX-->>Dev: 报告关闭清空
    else 无法证明
        EX-->>OL: 不报告
    end
```

规则先由浮层识别确认最近容器，再把条件读取的名字沿 `const` 派生展开，最后比较 `open` 属性与关闭处理函数。两条信号分别覆盖「派生 open」与「关闭时清空」；都无法证明时不报告。

这里的「提交点」不在插件里，而在浏览器动画结束时：内容何时可以卸载由浮层组件或动画库决定，规则只检查代码是否把状态清理放在了这个时点之前。浮层的关闭过程可以归纳为三个状态：

```mermaid
stateDiagram-v2
    accTitle: 浮层退出期间内容何时可以卸载
    state "已关闭" as Closed
    state "已打开" as Open
    state "关闭中" as Closing
    [*] --> Closed
    Closed --> Open: 打开
    Open --> Closing: 关闭
    Closing --> Closed: 动画结束
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已关闭 | `open` 为 false 且没有退出动画 | 内容未挂载或已清理 | 可以清空选中值、卸载内容 |
| 已打开 | `open` 为 true | 内容挂载，可交互 | 正常操作与状态更新 |
| 关闭中 | `open` 刚变 false，退出动画尚未结束 | 内容必须继续挂载，不能提前卸载 | 等动画结束或 `onOpenChangeComplete` 再清空 |

```ts
// src/rules/no-conditional-exit-content.ts 中的 derivationsIn 与 expand（节选，注释为讲解补充）
function derivationsIn(fn: ESTree.Node): Map<string, ESTree.Node> {
  let out = derivationsCache.get(fn);
  if (out) return out;
  out = new Map<string, ESTree.Node>();
  const body = (fn as ESTree.Function).body as ESTree.Node | null;
  if (body?.type === "BlockStatement") {
    walk(body, (child) => {
      if (isFunction(child) || child.type === "ReturnStatement" || child.type === "JSXElement" || child.type === "JSXFragment" || child.type === "ExpressionStatement") return false;
      if (child.type !== "VariableDeclarator" || child.id.type !== "Identifier") return;
      const init = unwrap(child.init as ESTree.Node | null);
      if (!init || isFunction(init)) return;
      // useState、usePrevious 等持有自己的值，不作为派生展开
      if (init.type === "CallExpression" && /^use[A-Z]/.test(calleeName(init)) && !DERIVING_HOOK.test(calleeName(init))) return;
      out!.set(child.id.name, init);
    });
  }
  derivationsCache.set(fn, out);
  return out;
}

function expand(names: Set<string>, derivations: Map<string, ESTree.Node>): Set<string> {
  const out = new Set(names);
  let frontier = [...names];
  for (let depth = 0; depth < MAX_DERIVATION_DEPTH && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const name of frontier) {
      const init = derivations.get(rootOf(name));
      if (!init) continue;
      // 别名成员读取按完整路径展开，避免 page.id 与 page.blocks 混在一起
      const alias = memberPath(init);
      const reads = alias === null ? references(init) : new Set([alias + name.slice(rootOf(name).length)]);
      for (const read of reads) {
        if (!out.has(read)) {
          out.add(read);
          next.push(read);
        }
      }
    }
    frontier = next;
  }
  return out;
}
```

## 关键机制与设计取舍

下面四个机制解释了项目最值得借鉴的取舍：契约放在哪里、如何从表达式提取类名、如何判断退出动画期间的清理，以及为什么接受双 Linter 的重复实现。

### 机制：注解即契约

读图目标：看一条块注释如何跨过导入图，成为调用点的策略。

```mermaid
flowchart TD
    accTitle: 组件注解如何跨文件成为调用点策略
    A([调用点组件名]):::entry --> B[[查找声明]]:::core
    B --> C[[解析本地与导入]]:::core
    C --> D[声明锚点]:::core
    D --> E{上方块注释}:::core
    E -->|有| F[解析策略]:::core
    E -->|无| G[不检查]:::warn
    F --> H[(组件策略)]:::store
```

策略只从组件声明正上方的块注释读取；`findDeclaration` 会顺着本地声明、导入、barrel 与包导出找锚点。组件来自已发布包时，注释必须保留在 `.d.ts` 里。

`parsePolicy` 把 allow/disallow 行合成 `PropPolicy`，`policyMatcher` 再按 `*`、`none`、字面量或组展开。==契约是运行时元数据，不是 TypeScript 类型的一部分==；因此解析失败会表现为「不检查」，而不是编译错误。

```ts
// src/utils/components.ts 中的 policyOfComponent（节选，注释为讲解补充）
export function policyOfComponent(current: ParsedModule, local: string, settings: ResolveSettings): ResolvedPolicy | null {
  const key = `${local}\0${settingsKey(settings)}`;
  let cache = policyCache.get(current);
  if (cache?.has(key)) return cache.get(key) ?? null;
  let result: ResolvedPolicy | null = null;
  const found = findDeclaration(current, local, settings);
  if (found) {
    for (const anchor of found.anchors) {
      const policy = policyAbove(found.module.text, found.module.comments, anchor);
      if (policy) {
        // 记录策略与来源文件，诊断可以指向声明所在文件
        result = { policy, file: found.module.file };
        break;
      }
    }
  }
  if (!cache) {
    cache = new Map();
    policyCache.set(current, cache);
  }
  cache.set(key, result);
  return result;
}
```

| 维度 | 说明 |
| --- | --- |
| 源码事实 | 只认声明上方、之间只有空白的块注释；缓存键包含 `settingsKey`；`anchors` 可以来自重导出点 |
| 设计推断 | 把契约贴近组件定义，减少调用点与组件库的同步成本；代价是注释成为需要维护的元数据 |
| 边界 | 发布包若移除 JSDoc，注释不存在则策略缺失；编辑注解后调用点需要重新 lint 才更新 |

::warning[注释是运行时元数据，不是类型系统的一部分]：把 `@systomic-allow` 写在别处、写在行注释里，或发布时删掉注释，规则都会当作没有契约。

### 机制：类名静态求值

读图目标：看 `styles.slot()` 无法被静态解析时，系统如何避免把「不知道」当成「没有类名」。

```mermaid
flowchart TD
    accTitle: tv 槽位无法解析时如何保守处理
    A([slot 调用]):::entry --> B{找到配置}:::core
    B -->|否| F[标记不确定]:::warn
    B -->|是| C{槽位与变体可解}:::core
    C -->|否| F
    C -->|是| D[收集类名与入参]:::core
    D --> G[完成]:::ok
    F --> H[缺类规则跳过]:::danger
```

求值器只沿 `const` 声明、函数返回值、对象映射和 `tv`/`cva` 配置走；`MAX_DEPTH` 为 8，`seen` 阻止循环。`tv` 槽位的配置来自另一个不可见模块时，槽位会被标记为未解析，而不是返回空字符串。

```ts
// src/utils/classes.ts 中的 walkSlotCall（节选，注释为讲解补充）
function walkSlotCall(walk: Walk, instance: ESTree.Node, key: string, call: ESTree.CallExpression): void {
  let resolved = false;
  const target = deref(walk, instance, call);
  if (target?.node.type === "CallExpression") {
    const config = tvConfig(target.walk, target.node.callee as ESTree.Node, call);
    if (config) {
      const slot = walkSlot(config.walk, config.node as ESTree.ObjectExpression, key, call);
      resolved = slot.found && slot.complete;
    }
  } else if (target?.node.type === "ObjectExpression") {
    const value = objectProperty(target.node, key);
    const fn = value && deref(target.walk, value, call);
    const body = fn && functionBody(fn.node);
    if (fn && body) {
      walkNode(body, fn.walk);
      resolved = true;
    }
  }
  if (!resolved) walk.unresolved.value = true;
  // 槽位调用还可以带 class/className 覆盖，仍然按严格模式收集
  for (const arg of call.arguments) {
    const options = arg.type === "SpreadElement" ? null : deref(walk, arg as ESTree.Node, call);
    if (options?.node.type !== "ObjectExpression") {
      walk.unresolved.value = true;
      continue;
    }
    if (hasSpread(options.node)) walk.unresolved.value = true;
    for (const name of ["class", "className"]) {
      const value = objectProperty(options.node, name);
      if (value) walkStrict(value, options.walk);
    }
  }
}
```

需要完整类名集合的规则会先查 `hasUnresolvedClasses`；只要结果可能不完整，就不报告缺少的类。它不是只在缺少类时保守：跨文件与带转义的字面量没有 `valueStart`，自动修复同样拿不到安全的文本区间。

| 维度 | 说明 |
| --- | --- |
| 源码事实 | 只跟随 `const` 与函数/对象映射；`tv` 槽位支持 `slots`、`variants`、`compoundVariants`、`compoundSlots` 与 `extend` |
| 设计推断 | 用「可能不完整」代替「猜一个集合」，把误报风险转移到保守的漏报上 |
| 边界 | 动态拼接、运行时生成的类名、外部未导出的 `tv` 配置不会被还原；此时缺少类规则不报告 |

::success[无法静态求值时，规则选择不报告而不是猜]：这换来更少的误报，代价是动态写法需要人工保证。

### 机制：退出动画与条件内容

读图目标：看同一段条件 JSX 如何被两条信号判定为「会在退出动画结束前消失」。

```mermaid
flowchart TD
    accTitle: 退出内容规则的两条判定信号
    A([条件内容]):::entry --> B{最近容器是浮层}:::core
    B -->|否| X[跳过]:::warn
    B -->|是| C{读取同一状态}:::core
    C -->|是| D[派生 open 信号]:::danger
    C -->|否| E{关闭同一步清空}:::core
    E -->|是| F[关闭清空信号]:::danger
    E -->|否| X
```

信号一：容器 `open={selected !== null}`，条件也读取 `selected`，两者通过 `related` 判为同一状态，报告 `derivedOpen`。信号二：条件读取的状态在关闭处理函数里被清空，且清空与关闭调用处于同一同步步，报告 `resetOnClose`。

`callsIn` 把函数起点与 `await` 次数编码成时间键，所以 `await` 之后的清理不会被当作关闭瞬间的清理；`onOpenChangeComplete` 与 `onAnimationEnd` 也不在关闭回调列表里，写在那里是允许的。==退出动画期间，状态可以变，内容不能先消失==。

```ts
// src/rules/no-conditional-exit-content.ts 中的两条信号（节选，注释为讲解补充）
const tested = expand(references(parts.test), derivations);

// 信号一：open 的值由条件读取的状态计算而来
for (const attribute of opens) {
  const opened = expand(references(attributeExpression(attribute)), derivations);
  for (const read of tested) {
    const shared = [...opened].find((other) => related(read, other));
    if (shared !== undefined) return { messageId: "derivedOpen", container: containerName, name: shared.length < read.length ? shared : read };
  }
}

// 信号二：关闭时清空条件读取的状态
if (!component) return null;
const state = stateIn(component);
const resetters = new Map<string, string>();
for (const name of tested) {
  const setter = state.get(rootOf(name));
  if (setter) resetters.set(setter, rootOf(name));
}
if (resetters.size === 0) return null;
```

| 维度 | 说明 |
| --- | --- |
| 源码事实 | `stateIn` 只识别组件内 `useState` 与 `useReducer`；`CLOSE_HANDLER` 不含完成回调与动画事件；`MAX_DERIVATION_DEPTH` 为 3 |
| 设计推断 | 把「关闭请求」和「动画完成」分开，是退出动画正确性的核心；规则选择在代码里证明这一点 |
| 边界 | 外部 store、跨组件状态、动态回调名与父组件清理不会被完整识别；无法证明即不报告 |

::warning[把清理放在 onOpenChangeComplete 或动画结束事件里，而不是 onOpenChange]：条件内容一旦在 `open` 变 false 时被卸载，退出动画就没有可绘制的 DOM。

### 机制：双 Linter 的边界

读图目标：看两套规则共享哪些底层工具，又在哪一层彻底分开。

```mermaid
flowchart TD
    accTitle: 两套规则共享底层工具但不共享规则实现
    subgraph JS[Oxlint]
        A[TSX 规则]:::core
    end
    subgraph CSS[Stylelint]
        B[CSS 规则]:::core
    end
    C[[类名解析与 token]]:::core
    D[[样式表索引]]:::core
    E[(诊断与修复)]:::store
    F[组件注解与导入图]:::store
    A --> C
    A --> D
    A --> F
    B --> C
    B --> D
    A --> E
    B --> E
```

Oxlint 插件拥有 JSX、组件注解与导入图，适合契约和状态规则；Stylelint 插件拥有 PostCSS Root，适合选择器、声明与 `@apply` 规则。二者共享 `parseClass`、`formatClass`、`indexSheet`、数值换算等无状态工具，但不共享规则执行上下文。

代价是规则实现重复，且两边能力不完全对等：29 条 JS 规则中只有 15 条有 CSS 插件实现，预设默认启用其中 13 条；`prefer-dvh` 在 CSS 侧只报告不修复，因为它会改变移动端的实际布局行为。==同名规则不等于同等能力==。

```ts
// src/stylelint/index.ts 中的 preferDvh（节选，注释已翻译）
/** 只给建议，不自动修复：浏览器工具栏显隐时 dvh 会改变实际布局 */
const preferDvh: Rule = (primary) => (root, result) => {
  if (!validateOptions(result, PREFER_DVH, { actual: primary })) return;
  root.walkDecls(HEIGHT_PROPERTIES, (decl) => {
    if (!VH.test(decl.value)) return;
    report({
      ruleName: PREFER_DVH,
      result,
      node: decl,
      message: dvhMessages.rejected(decl.value, decl.value.replace(new RegExp(VH, "g"), "100dvh")),
      word: "100vh",
    });
  });
  root.walkAtRules("apply", (atRule) => {
    for (const raw of atRule.params.split(/\s+/).filter(Boolean)) {
      const token = parseClass(raw);
      const utility = SCREEN_CLASSES[token.utility];
      if (!utility) continue;
      report({
        ruleName: PREFER_DVH,
        result,
        node: atRule,
        message: dvhMessages.rejected(raw, formatClass({ ...token, utility })),
        word: raw,
      });
    }
  });
};
```

| 维度 | 说明 |
| --- | --- |
| 源码事实 | 两套规则的命名空间都为 `systomic/`；CSS 插件注册 15 条、预设启用 13 条，JS 规则 29 条；`prefer-dvh` 的 CSS 实现没有 `fix` |
| 设计推断 | 共享底层工具、分离执行协议，比强行统一到一个插件更符合两种 Linter 的职责 |
| 边界 | 同名不代表同语义、同选项或同修复能力；升级前需要对照两侧的文档与预设 |

::principle[让每种 Linter 处理自己看得见的 AST，共享无状态工具即可]：这条原则减少了跨进程与跨 AST 的耦合，也解释了为什么规则实现不强行合并。

## 实践建议与设计启示

把 Systomic 接入项目并不复杂，难的是让配置、注解与组件库的发布方式保持一致。下面按接入、运行边界、选型、排障和迁移五个问题给出可执行建议。

### 接入：最小文件与配置

接入图展示从依赖安装到第一次 lint 所需的最短路径。

```mermaid
flowchart TD
    accTitle: 接入 systomic 需要的最小文件
    A[/package.json/]:::store --> B[[安装依赖]]:::core
    C[/Lint 配置/]:::store --> D[扩展预设与设置]:::core
    F[/Stylelint 配置/]:::store --> G[扩展 CSS 预设]:::core
    I[/组件注解/]:::store --> H([运行 Lint]):::ok
    B --> H
    D --> H
    G --> H
```

Oxlint 侧把两个预设都加入 `extends`，再按项目实际包名与别名配置 `settings.systomic`。`packages` 建议只列设计系统包，避免 Lint 去解析大型图标库的声明文件。

Stylelint 侧只需在 `stylelint.config.mjs` 中导出 `{ extends: ["systomic/configs/stylelint.mjs"] }`。两端都装好后，CI 使用与本地相同的命令即可；编辑器需要重新 lint 调用点文件，跨文件策略才会刷新。

```jsonc
// .oxlintrc.json（注释为讲解补充）
{
  "extends": [
    "./node_modules/systomic/configs/recommended.json",
    "./node_modules/systomic/configs/suggestions.json"
  ],
  "settings": {
    "systomic": {
      // 替换成实际的设计系统包；未配置时每个被导入的已安装包都会被尝试解析
      "packages": ["@acme/ui"],
      // 别名相对最近的 package.json 根目录解析
      "alias": { "@/": "src/" },
      // 供样式规则按类名查找的全局样式表
      "stylesheets": ["src/styles/*.css"]
    }
  }
}
```

```tsx
// 设计系统组件：策略写在声明正上方的块注释中
/**
 * @systomic-allow className placement
 * @systomic-allow style none
 * @systomic-replaces button
 */
export function Button(props: ButtonProps) {
  return <button {...props} />;
}
```

### 运行边界与部署

运行时，两个 Linter 都在本机进程中读取文件；构建期才会经过 npm 安装与 CI 发布。下图把这两类边界分开。

```mermaid
flowchart TD
    accTitle: Lint 运行时的进程与文件边界
    subgraph Local[本机]
        A([编辑器或命令行]):::entry --> B[Linter 进程]:::core
        B --> C[(项目源码)]:::store
        B --> D[(配置与预设)]:::store
    end
    subgraph Remote[外部]
        E[外部网络]:::external
        F[安装与发布]:::external
    end
    B -.->|不访问| E
    F -.->|构建期| D
```

插件不发起网络请求，也不写业务文件；唯一的状态是进程内缓存。编辑器里的首次 lint 会预热这些缓存，后续命中会更快，但跨文件变更仍依赖重新 lint 触发失效。

```bash
npm install --save-dev systomic oxlint
npx oxlint

# 可选：CSS / SCSS 规则
npm install --save-dev stylelint
npx stylelint "src/**/*.{css,scss}"
```

### 选型：什么时候用哪一侧

```mermaid
flowchart TD
  accTitle: 预设强度如何确定
  N0["检查对象"]
  N1["分流"]
  N2["是否阻断 CI"]
  N3["预设强度"]
  N0 -->|"按检查对象"| N1
  N1 -->|"判断阻断需求"| N2
  N2 -->|"决定预设强度"| N3
```

先按检查对象分流，再按是否需要阻断 CI 决定预设强度。

```mermaid
flowchart TD
    accTitle: 选择 Oxlint 规则还是 Stylelint 规则
    A([要拦截的问题]):::entry --> B{检查对象}:::core
    B -->|TSX| C[Oxlint 规则]:::core
    B -->|CSS| D[Stylelint 规则]:::core
    B -->|两者| E[同时启用]:::ok
    C -->|阻断| G[推荐预设]:::danger
    C -->|观察| H[建议预设]:::warn
    D --> I[warning 预设]:::ok
```

只有 TSX 组件约束时，Oxlint 的 `recommended` 已覆盖契约、组合与浮层；只处理 CSS 或 `@apply` 时，Stylelint 预设是直接入口；两者都要就同时启用。需要渐进迁移时，把规则改为 `warn` 或只接入 `suggestions`。

规则选项（`attributes`、`callees`、`styleAttributes`）逐条传递，不放进 `settings.systomic`；一个不接受某选项的规则会在配置阶段因 schema 校验失败而报错。

```jsonc
// 渐进迁移：先观察，不阻断 CI
{
  "rules": {
    "systomic/component-overrides": "warn",
    "systomic/focus-visible": "warn"
  }
}
```

### 排障：规则为什么没有命中

```mermaid
flowchart TD
  accTitle: 规则未命中如何排查
  N0["组件或元素"]
  N1["识别确认"]
  N2["类名收集"]
  N3["策略可见"]
  N4["规则覆盖与忽略配置"]
  N0 -->|"确认是否识别"| N1
  N1 -->|"确认类名收集"| N2
  N1 -->|"确认策略可见"| N3
  N2 -->|"最终检查"| N4
  N3 -->|"最终检查"| N4
```

先确认组件或元素是否被识别，再确认类名是否被收集、策略是否可见，最后检查规则覆盖与忽略配置。

```mermaid
flowchart TD
    accTitle: 规则没有命中时按什么顺序排查
    A([规则未命中]):::entry --> B{组件或元素被识别}:::core
    B -->|否| C[检查注解与包]:::warn
    B -->|是| D{类名被收集}:::core
    D -->|否| E[检查类名辅助函数]:::warn
    D -->|是| F{样式或策略可见}:::core
    F -->|否| G[检查别名与样式表]:::warn
    F -->|是| H[检查规则覆盖与忽略]:::warn
```

常见症状与下一步检查如下。多数「规则不生效」不是规则本身的问题，而是跨文件事实没有被解析到。

| 可观察症状 | 可能原因 | 下一步检查 |
| --- | --- | --- |
| 组件规则完全不报 | 注解不在声明正上方，或发布时未保留注释 | 查看组件声明的块注释与 `.d.ts` |
| 包组件不报 | `packages` 未包含该包，或 `conditions` 找不到文件 | 核对 `resolveImport` 的包分支与 `exports` |
| CSS Modules 规则不报 | 模块导入未被识别，或全局样式表未配置 | 检查 `CssLookup` 的 modules 与 `stylesheets` |
| 类名规则漏报 | 动态表达式、外部 `tv` 槽位导致无法静态解析 | 检查该表达式与 `callees` 配置，必要时补静态类名 |
| 改注解后调用点未更新 | 编辑器缓存尚未失效，或只 lint 了单文件 | 重新 lint 调用点文件并确认设置未变 |
| CSS 规则不报 | 该规则没有 Stylelint 版本，或 severity 不同 | 对照 `configs/stylelint.mjs` 与 README 规则表 |

```jsonc
// 排查包组件时，先缩小追踪范围并固定条件顺序
{
  "settings": {
    "systomic": {
      "packages": ["@acme/ui"],
      "conditions": ["source", "types", "import", "module", "default", "require"]
    }
  }
}
```

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 契约写在组件声明旁 | 定义处维护策略，调用点只遵守 | 新框架若无法保留声明旁注释，需改用集中配置或代码生成 | 断言越界调用被报告、合法调用通过 |
| 类名静态求值有界 | 只跟随静态可解析的表达式，未知显式标记 | 换样式库时替换 `callees`、`attributes` 与样式解析器 | 动态表达式不误报，静态越界能命中 |
| 无法证明就不报告 | 保守判定优先于猜测 | 若团队更怕漏报，可增加显式模式开关，但需要单独测试 | 外部 `tv` 槽位不触发「缺少类」报告 |
| 双 Linter 各自处理自己的 AST | 共享无状态工具，规则独立实现 | 只有 CSS 时只接 Stylelint；规则缺 CSS 版本时补实现或声明盲区 | 同一规则在 TSX 与 CSS 两侧分别触发 |
| 发布物做冒烟安装 | 打包后走真实 CLI 验证 | 私有 registry 或 monorepo 需调整安装源与路径 | 临时项目安装 tarball 后预设可解析并产生诊断 |

### 已知限制与结论

| 限制 | 影响与应对 |
| --- | --- |
| 不经过 TypeScript 类型检查器 | 类型层面的约束不会被规则理解；复杂类型需改写为可静态解析的结构 |
| 注解是运行时元数据 | 注释丢失或发布时被移除会导致策略失效；发布配置需保留 JSDoc |
| Oxlint JS 插件处于 alpha | API 可能变化；升级时重跑 examples 与冒烟安装 |
| CSS 规则不是 JS 规则的完整镜像 | 预设只启用 13 条 CSS 规则，另有 2 条需手动启用；跨文件契约、浮层与状态规则只在 Oxlint 侧 |
| 仓库带 `scripts/bench.ts` 与基准工作流，但本文未复跑 | 本文不引用吞吐或耗时数字；缓存 TTL 是源码事实，不等于性能承诺 |

Systomic 值得借鉴的不是某一条规则，而是它的分层：**注解提供契约，语义层提供可解释的事实，规则层只做判断，未知显式传播**。把这四层拆开，读者就能在自己的项目里先实现一个最小版本：解析组件注释、求值静态类名、对明确违规报告，其余情况保持沉默。

## 参考来源

### 相关高星 GitHub 仓库

- [oxc-project/oxc](https://github.com/oxc-project/oxc)：Oxlint 宿主项目，帮助理解 JS 插件 API、`jsPlugins` 配置与 `RuleTester`。
- [stylelint/stylelint](https://github.com/stylelint/stylelint)：Stylelint 的插件协议与 PostCSS 规则模型，对应 CSS 规则层。
- [postcss/postcss](https://github.com/postcss/postcss)：`indexSheet` 使用的解析基础，帮助理解嵌套选择器、声明与 `@apply`。
- [heroui-inc/tailwind-variants](https://github.com/heroui-inc/tailwind-variants)：`tv` 的 slots、variants、compoundSlots 语义，对应类名求值中的槽位解析。
- [radix-ui/primitives](https://github.com/radix-ui/primitives)：浮层原语与退出动画行为，帮助理解浮层识别与条件退出内容规则。

### 相关深度文章与官方资料

- [Oxlint：Writing JS Plugins](https://oxc.rs/docs/guide/usage/linter/writing-js-plugins)：插件规则、`create`/`createOnce` 与 `RuleTester` 的官方说明。
- [Oxlint：Configuration 的 jsPlugins 章节](https://oxc.rs/docs/guide/usage/linter/config)：如何通过 `jsPlugins` 与规则配置挂载 JavaScript 插件。
- [Stylelint：Writing plugins](https://github.com/stylelint/stylelint/blob/main/docs/developer-guide/plugins.md)：`createPlugin`、`ruleMessages`、`validateOptions` 与 `report` 的插件约定。
- [Tailwind Variants：Slots](https://www.tailwind-variants.org/docs/slots)：槽位、槽位变体与 `compoundSlots` 的官方定义。
- [Radix Primitives：Animation](https://www.radix-ui.com/primitives/docs/guides/animation)：退出动画期间暂停卸载、`forceMount` 与 `data-state` 的行为说明。
- [PostCSS API](https://postcss.org/api/)：PostCSS Root、规则与声明的遍历接口。
- [MDN：animationend 事件](https://developer.mozilla.org/en-US/docs/Web/API/Element/animationend_event)：动画结束事件的用途，对应退出后清理的常见落点。
