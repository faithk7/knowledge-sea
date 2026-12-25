---
slug: astryx-agent-ready-design-system
title: Astryx 源码导读：把设计系统做成 Agent 可调用的运行时
summary: 从 CLI 的单一命令清单与 MCP 工具投影，到 Project 集成仲裁与 ChatComposerInput 的 DOM 序列化契约，拆解 Astryx 如何让同一个设计系统同时服务人与 Agent。
topics:
- open-source
- mcp
tags:
- architecture
- cli
- react
- typescript
- modelcontextprotocol
language: zh
status: published
access: free
published_at: 2026-12-25
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/meta/astryx
  references:
  - https://deepwiki.com/meta/astryx
  generated_at: 2026-12-25T11:32:14.895Z
---

## 核心结论

Astryx 最值得读的不是 150 多个组件本身，而是两条把「机器」放进设计系统的接缝：一条在 Node 进程里，用单一命令清单生成 CLI、JSON 信封与 MCP 工具；另一条在浏览器里，把 `contenteditable` 的复杂 DOM 收敛成可提交的字符串。

- **机器接口优先**：`docs/architecture/cli-surface.md` 明确写着，唯一受众是在子进程里运行的 Agent；终端前的人是受支持的读者，人读文本只是同一答案的投影。==同一份 API 结果同时服务终端、脚本和 MCP==。
- **清单是单一事实源**：`CommandDoc` 生成 Commander 命令、帮助、manifest 和 MCP `tools/list`；工具不是第二套注册表。
- **项目状态有唯一入口**：`Project` 统一配置、自动发现、本地开发包和 provider 冲突，避免每个命令各自读文件。
- **UI 不拥有业务**：`ChatComposerInput` 只负责编辑、序列化和交互，消息发送、流式状态与失败重试都留给调用方。
- **边界比抽象更重要**：MCP 每次调用启动一个 CLI 子进程；取消由 AbortController 下传；触发器搜索同时校验请求代次和当前 DOM，防止迟到结果覆盖新输入。

## 背景

Astryx 是 Meta 开源的 React 设计系统，基于 React 19+ 与 StyleX，提供 150+ 组件、主题、模板和 CLI。仓库把「人」和「Agent」当作同一套 API 的使用者：组件文档、设计 token、集成扩展和命令输出，都同时面向终端读者与程序调用方。

```text
packages/
  core/        React 组件、主题运行时与工具
  cli/         命令、可编程 API、文档与集成发现
  build/       StyleX 源码构建插件
  themes/      主题包
  lab/         实验组件，不发布稳定 npm 包
apps/
  docsite/     文档站
  storybook/   组件与交互演示
internal/      测试与内部工具
```

| 子系统 | 仓库位置 | 在系统中的角色 | 本文展开程度 |
| --- | --- | --- | --- |
| Core UI | `packages/core/src/` | React 组件、hooks 与主题运行时 | 只展开 Chat 输入与触发器；其余组件不逐一分析 |
| Core Chat | `packages/core/src/Chat/` | 输入、触发器、消息与工具状态展示 | 展开输入和触发器；消息列表与展示组件不深入 |
| 主题 | `packages/themes/`、`packages/core/src/theme/` | 主题包、CSS 变量与主题 provider | 只说明 UI 前置，未追踪完整编译链 |
| 构建 | `packages/build/` | StyleX 的 Babel、PostCSS、Next.js、Vite 插件 | 未展开，材料不足以还原各插件完整调用 |
| CLI／MCP | `packages/cli/` | 命令、可编程 API、项目发现与 MCP 桥接 | 本文重点 |
| 应用与内部 | `apps/`、`internal/` | 文档站、Storybook、Sandbox 与测试工具 | 仅作为演示和验证边界 |

本导读把篇幅集中在两条有完整源码证据的运行面：**CLI／MCP 机器接口**与 **Core Chat 输入运行时**。主题编译链与 `packages/build` 的插件调用链不在这两条路径上，材料未说明其完整执行细节，下文不会用推测补齐。仓库文档也提醒：架构记录描述已发布系统，从实现推导出的关系应标为推断。

下文标为「节选」的代码块都注明源码路径，其中的中文注释是讲解补充或译文；标为「简化示意」的代码用于展示调用形状。

::warning[演示边界] Storybook 里的「流式文本」「工具调用状态」由本地定时器和 React state 模拟，不是 Core 的网络协议或服务端能力；材料未说明 Astryx 提供聊天后端。

## 系统全景

先看一个具体用例：一个团队要在现有 React 应用里做一个带 `@` 提及的聊天页。编码 Agent 需要先查询当前项目里有哪些组件，尤其要看到项目集成包贡献的组件；开发者据此写页面，用户输入 `@` 搜索组件并插入 token，按 Enter 后由应用发送消息。

```mermaid
flowchart TD
  accTitle: Astryx 两个运行面与项目边界
  subgraph Machine[Agent 接入面]
    Agent([MCP 客户端]):::entry
    Mcp[MCP 桥接]:::core
  end
  subgraph Cli[Node CLI 进程]
    Cmd[命令与 API]:::core
    Proj[Project 发现]:::core
  end
  subgraph Ui[浏览器应用]
    Composer[Chat 输入]:::core
    State[应用消息状态]:::external
  end
  Store[(项目与集成包)]:::store
  Agent --> Mcp
  Mcp -->|子进程| Cmd
  Cmd --> Proj
  Proj --> Store
  Composer -->|回调| State
```

图中两条链路没有运行时依赖：CLI 帮助开发者或 Agent 在开发期了解组件，浏览器应用在运行期只与自己的消息状态交互。==这种隔离让 Core 的 UI 不必了解项目配置，CLI 也不必知道前端框架==。

三个约束决定了边界怎么切。第一，项目可能装了不同版本的 CLI、Core 和集成包，发现逻辑必须集中。第二，MCP 客户端的标准输出只能是协议消息，任何子命令的日志都不能泄漏。第三，聊天输入会遭遇 IME、异步搜索和迟到响应，状态归属必须明确到 DOM、组件或应用中的某一方。

| 子系统 | 组件 | 主要调用方 | 输入到输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| CLI 外壳 | 启动、版本选择、命令与 API | 终端、Agent、MCP 子进程 | `argv`、`cwd` 到进程结果或信封 | 进程与用户缓存 | `packages/cli/clients/cli/`、`packages/cli/api/` |
| Agent 接入 | MCP 工具投影与服务器 | MCP 客户端 | 工具参数到文本内容与 `isError` | 工具表、活动子进程 | `packages/cli/clients/cli/lib/mcp-tools.mjs`、`mcp-server.mjs` |
| 项目发现 | `Project` 与集成加载 | API、MCP 子进程 | 工作目录到项目视图与问题列表 | 实例缓存、provider 账本 | `packages/cli/foundation/config/project.mjs` |
| 输入编辑 | `ChatComposerInput` | React 应用 | 草稿与按键到字符串和回调 | DOM、选区、草稿引用 | `packages/core/src/Chat/ChatComposerInput.tsx` |
| 触发器 | `useTriggerMenu` | 输入组件 | 光标前文本到搜索项与菜单 | 局部 state、ref、定时器 | `packages/core/src/Chat/useTriggerMenu.tsx` |

这样划分的收益是故障被限制在局部：集成包损坏只撤销该包的贡献；CLI 子进程崩溃只让一次工具调用失败；搜索源迟到只影响一个查询代次。若把命令、发现和输出合并成一个大入口，JSON 模式的前置校验、项目版本交接和子进程取消都会互相污染，测试也很难隔离。

```mermaid
classDiagram
  accTitle: 两类确定性的落点与共同原则
  class N0["CLI"]
  class N1["协议与文件系统"]
  class N2["Chat"]
  class N3["事件与 DOM"]
  class N4["边界"]
  class N5["核心逻辑"]
  N0 ..> N1 : 确定性所在
  N2 ..> N3 : 确定性所在
  N0 ..> N4 : 共享边界原则
  N2 ..> N4 : 共享边界原则
  N4 ..> N5 : 只处理已归一化输入
```

组件边界还对应两类不同的「确定性」。CLI 把确定性放在协议与文件系统：稳定错误码、受约束的目录、可枚举的候选。Chat 把确定性放在事件与 DOM：按键优先级、IME 判定、序列化结果。两者共享的设计原则是先把不可靠来源挡在边界外，再让核心逻辑只处理已归一化的输入。

## 核心组件逐一拆解

### 子系统 A：命令面、MCP 桥接与项目发现

这一子系统把「用户的项目是什么」变成可脚本调用的答案。启动层负责在任何项目代码加载前确定运行时与版本；命令层只做参数映射和渲染；API 层是行为实现；`Project` 是项目状态的唯一读取口；MCP 层把同一批命令投影成工具。

#### 启动、版本选择、命令与输出边界

启动链路要保证错误运行时和错误版本也能得到可消费结果。

```mermaid
flowchart TD
  accTitle: 一次 CLI 运行如何通过启动门
  Arg([命令调用]):::entry --> Pre{Node 版本满足}:::core
  Pre -->|否| Bad([ERR_NODE_VERSION]):::danger
  Pre -->|是| Rel{版本匹配}:::warn
  Rel -->|其他| Handoff[[交接并退出]]:::async
  Rel -->|当前| Cmd[命令与 API]:::core
  Cmd --> Out([信封或投影]):::ok
```

版本预检的手写错误信封不是重复实现，而是为了在标准响应模块尚不能加载时仍守住 `--json` 契约。版本交接则保证项目自己的 CLI 版本优先，但项目提供的配置、集成和 Core 都在选择完成之后才加载。

命令处理器只做三件事：把参数整理成 API 输入、调用 API、选择 JSON 或文本渲染。API 返回带 `type` 的响应或抛出 `AstryxError`；文本是同一响应的投影，不重新计算业务。

```js
// 节选：packages/cli/clients/cli/bin/astryx.mjs
const binDir = dirname(realpathSync(fileURLToPath(import.meta.url)));
// 通过 node_modules/.bin 符号链接启动时，按真实路径解析兄弟模块，避免相对导入失效。
const importSrc = rel => import(pathToFileURL(join(binDir, '..', rel)).href);

const {isNodeVersionSupported, unsupportedNodeMessage} = await importSrc(
  '../../foundation/env/node-version.mjs',
);

if (!isNodeVersionSupported(process.versions.node)) {
  const msg = unsupportedNodeMessage(process.versions.node);
  if (process.argv.slice(2).includes('--json')) {
    // 这里不能导入完整响应模块，否则会加载 styleText 本身；手写信封保持形状与错误码稳定。
    console.log(JSON.stringify({apiVersion: 1, error: msg, code: 'ERR_NODE_VERSION'}, null, 2));
  } else {
    console.error(msg);
  }
  process.exit(1);
}
```

另一个容易漏掉的边界是管道输出。Node 在 POSIX 管道上可能异步写 stdout，若进程在数据写完前退出，读者会收到被截断的 JSON。`runCli` 在打印前把非 TTY 的标准流切为阻塞模式，使 `--json` 的完整性和退出码不依赖读者速度。

```js
// 节选：packages/cli/clients/cli/run.mjs
function blockPipedOutput() {
  if (process.platform === 'win32') return;
  for (const stream of [process.stdout, process.stderr]) {
    if (stream.isTTY) continue;
    const handle = stream._handle;
    // 管道写是异步的；退出前若还有数据在 libuv 队列里，最后一段 JSON 可能丢失。
    handle?.setBlocking?.(true);
  }
}
```

启动层的设计取舍是「先失败、后加载」：能在不导入业务模块时判断的错，绝不拖到命令体里。代价是入口多了一层手写信封与版本交接，收益是旧 Node、删除的工作目录和其他 release 都能得到稳定错误或正确应答。

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 运行时检查先于业务导入；`--json` 失败也必须是单信封；退出码不随输出模式改变。 |
| 防止的故障 | 旧 Node 的晦涩 ESM 错误、管道截断 JSON、项目模块在版本选择前被加载。 |
| 适用条件 | 需要被子进程、脚本或 Agent 调用，且存在多版本并存的 CLI。 |
| 代价与替代 | 代价是预检与交接代码；若只有一个固定版本且无机器消费者，可简化为普通参数解析。 |
| 最小实现契约 | 入口无业务依赖；错误有稳定码；机器输出单次写入且完整；退出码与渲染方式解耦。 |
| 边界测试 | 在 Node 版本不足时以 `--json` 运行，断言 stdout 可被解析、`code` 为 `ERR_NODE_VERSION`、退出码为 1。 |

#### MCP 工具投影与服务器

`astryx mcp` 面向不能直接执行命令的 Agent。

```mermaid
flowchart TD
  accTitle: MCP 工具调用如何落到 CLI 子进程
  Req([tools/call]):::entry --> Mode{共享只读}
  Mode -->|是| Check{命令白名单}
  Mode -->|否| Schema[根目录与参数校验]
  Check -->|拒绝| Invalid([返回错误]):::danger
  Check -->|允许| Schema
  Schema -->|无效| Invalid
  Schema -->|有效| Spawn[[启动 CLI 子进程]]:::async
  Spawn --> Result([文本结果]):::ok
```

工具表只来自 manifest，它把支持 `--json`、当前 base 可用且在项目外可应答的命令转成工具；一次调用还原命令行，启动本 CLI 子进程，并原样返回输出。

`cwd` 是工具输入之一，但只能解析到服务器根目录以内；未知字段会被拒绝，位置参数按工具声明顺序还原，`--json` 总是由桥接层补上。这样 MCP 层不复制业务规则，只校验「怎么调用」，真正的语义仍由 API 层决定。

两种运行模式的差别集中在暴露面：

| 模式 | 工具范围 | 目录与写入 | 消息处理 |
| --- | --- | --- | --- |
| 默认 | 当前 base 下全部 JSON 命令 | 接受根目录内的 `cwd`，命令可写项目 | 允许批量 JSON-RPC 消息 |
| `--docs-only` | 固定只读命令，如 `search`、`component`、`docs` | 固定在启动目录；省略 `package`、`base`、`path` 等输入 | 一次只处理一条消息 |

服务器对 stdout 的保护来自进程边界：子进程的 stdout、stderr 都被管道捕获，只有 `serveMcp` 的 `send` 能写协议消息。取消通过 JSON-RPC 通知进入，按请求 id 找到 AbortController；客户端关闭输入时，服务器中止所有活动调用并等待它们结束。

```js
// 节选：packages/cli/clients/cli/lib/mcp-server.mjs
const callTool = async (id, params) => {
  const tool = byName.get(params?.name);
  if (!tool) return errorReply(id, INVALID_PARAMS, `Unknown tool: ${String(params?.name)}`);
  let line;
  try {
    line = commandLine(tool, params.arguments ?? {}, {root});
  } catch (error) {
    if (!(error instanceof McpInputError)) throw error;
    // 参数错误在启动子进程前返回，调用方得到工具级 isError，而不是 JSON-RPC 协议崩溃。
    return {jsonrpc: '2.0', id, result: {content: [{type: 'text', text: error.message}], isError: true}};
  }
  const controller = new AbortController();
  running.set(id, controller);
  try {
    const result = await run(line.argv, {cwd: line.cwd, signal: controller.signal});
    if (controller.signal.aborted) return null; // 已取消的请求不再补发结果
    return {jsonrpc: '2.0', id, result: toolResult(result)};
  } finally {
    running.delete(id);
  }
};
```

每次工具调用独立起子进程，牺牲了进程启动开销，换来故障隔离和版本一致性：子进程执行的就是被选中的那份 CLI，环境变量与 cwd 也和终端执行一致。`--docs-only` 则是面向共享部署的收窄模式，用白名单换掉自动暴露全部命令的便利。

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 工具表从 manifest 投影；一次调用一个子进程；stdout 只由服务器写协议；取消要能终止子进程。 |
| 防止的故障 | 子命令日志污染 JSON-RPC、参数注入到错误目录、旧调用在取消后继续写结果。 |
| 适用条件 | MCP 客户端无法直接运行 CLI，或需要把 CLI 命令暴露给远程模型。 |
| 代价与替代 | 代价是每次调用冷启动和文本转译；Agent 能执行命令时直接调用 CLI 更简单。 |
| 最小实现契约 | 工具 schema 与命令参数同源；未知输入拒绝；cwd 受根目录约束；取消不返回迟到结果。 |
| 边界测试 | 调用 `search` 时传入 `cwd: "../outside"`，断言得到 `isError` 且子进程未启动。 |

#### Project：配置、自动发现与 provider 仲裁

`Project.load(cwd)` 是 CLI 读取消费者项目的唯一 seam。

```mermaid
flowchart TD
  accTitle: 集成候选如何进入项目视图
  Config([配置声明]):::entry --> Resolve[身份与冲突仲裁]:::core
  Auto([已声明依赖]):::entry --> Resolve
  Local([当前开发包]):::entry --> Resolve
  Resolve --> Ledger[(候选账本)]:::store
  Resolve --> Base{匹配当前基线}:::warn
  Base -->|通过| Kept([有效集成]):::ok
  Base -->|不通过| Left([搁置记录]):::warn
```

它从最近 `package.json` 同级读取配置，加载声明的集成，再自动链接已声明且带根 manifest 的依赖，随后加载当前开发包；候选在一次 provider 身份解析中决定谁贡献组件、模板、文档和 codemod。

自动链接只读依赖键，不遍历 `node_modules`；包须恰好有一个根 manifest，配置声明先于自动链接，本地包替换同名安装包。每个候选最终在账本留下 `contributes`、`set-aside`、`load-failed` 或 `alias-of`，不会静默消失。

```js
// 节选：packages/cli/foundation/config/project.mjs
const autolinked = await loadAutolinkCandidates({
  projectDir,
  loaded: loadedIntegrations,
  fresh,
});
// 正在编辑的包不能安装自己：直接读取工作区字节，让普通消费命令也能预览作者改动。
const localIntegration = await loadLocalIntegrationSafely(projectDir, fresh);
// 节选省略 computer 级候选的装配；配置、自动链接与本地包进入同一次身份解析。
// 冲突只看真实包目录和 provider 身份，不看候选被哪种写法带进来。
const resolution = resolveProviders([
  ...loadedIntegrations.map(integration => ({source: 'configured', integration, spec: integration.__spec})),
  ...autolinked,
  ...(localIntegration ? [{source: 'local', integration: localIntegration, spec: localIntegration.__spec}] : []),
]);
loadedIntegrations = resolution.integrations;
```

发现是延迟且按实例记忆化的：`Project.load` 不立即扫描所有组件，具体 discovery 方法第一次调用时才读取，并把问题累积到 `issues()`。单个贡献类别出错不会隐藏其他有效类别，但 manifest 加载失败会撤销整包，因为其贡献根不可信。

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 项目读取只有一个入口；候选身份按真实包目录；每个候选在账本有唯一结论；发现延迟记忆化。 |
| 防止的故障 | 未写配置就完全看不到已安装集成、同名包重复贡献、一个坏贡献拖垮全部读取、静默丢失候选。 |
| 适用条件 | 插件式项目、多个包贡献同一类资源，或需要区分开发包与安装包。 |
| 代价与替代 | 代价是加载顺序与账本模型；单包内建组件时可省去 provider 仲裁，只保留配置读取。 |
| 最小实现契约 | 候选来源有序；重复目录去重；失败记录可解释；发现结果按实例缓存且问题可查询。 |
| 边界测试 | 同时配置 `@acme/ui` 并由别名依赖指向同一真实目录，断言只贡献一次且账本记录 `alias-of`。 |

#### 子系统 A 的设计与实践

启动层、MCP 层和 Project 层共同保证「外面看到的是一个稳定协议，里面可以有很多变体」。启动层决定哪个 release 应答，MCP 层决定如何被远程调用，Project 层决定哪些集成有资格贡献；三者都不把文件系统细节泄漏进命令输出。

```mermaid
flowchart TD
  accTitle: 命令面子系统的责任分层
  Entry([进程入口]):::entry --> Shell[预检与版本]:::core
  Shell --> Bridge[MCP 工具面]:::core
  Bridge -->|子进程| Api[可编程 API]:::core
  Api --> Project[项目发现]:::core
  Project --> Packages[(项目与集成包)]:::store
  Api --> Envelope([统一信封]):::ok
  Shell --> Envelope
```

这一层的设计理念是「协议在外，状态在内」。MCP 工具不是新业务，发现自己不是命令私有逻辑；每一层只做自己最能证明的事情。代价是入口变深，但换来可脚本、可取消、可诊断。

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 启动层选版本，MCP 投影工具，Project 仲裁贡献；共同保证外部只看到稳定协议。 |
| 设计取舍 | 用进程隔离和候选账本换取可诊断性，代价是冷启动与模型复杂度。 |
| 可迁移实践 | 用单一 `Project` seam 收口发现，并为每个候选保留可查询的裁决记录。 |
| 适用条件 | 多个插件或包会贡献同类资源，且需要解释某个包为什么没有生效。 |
| 代价与简化 | 需要账本与优先级规则；单包内建资源时只保留配置读取。 |
| 最小契约 | 候选来源有序；真实目录去重；失败与搁置都有原因；发现结果按实例缓存。 |
| 边界测试 | 同时放入配置包与别名安装包，断言只贡献一次且账本能指出别名。 |

### 子系统 B：Chat 输入运行时

这一子系统把浏览器里最难稳定的部分收进两个组件：`ChatComposerInput` 负责「编辑器里的东西最终是什么字符串」，`useTriggerMenu` 负责「输入 `@` 时何时搜索、何时显示、何时丢弃结果」。业务消息与网络请求都不在这里。

#### ChatComposerInput：DOM 是视图，字符串是契约

`ChatComposerInput` 是 `contenteditable` 富输入，支持受控草稿、触发器、不可编辑 token、历史召回与文件粘贴，对外只提交序列化字符串。

```mermaid
flowchart TD
  accTitle: 输入组件如何判定一次提交
  Key([Enter 按键]):::entry --> Menu{菜单已消费}:::core
  Menu -->|是| Done([结束]):::warn
  Menu -->|否| Hook{调用方拦截}:::core
  Hook -->|是| Done
  Hook -->|否| Ime{IME 组合中}:::warn
  Ime -->|是| Done
  Ime -->|否| Empty{序列化为空}:::core
  Empty -->|是| Done
  Empty -->|否| Submit([提交并清空]):::ok
```

按键优先级是固定的：触发器菜单先处理导航与选择；调用方 `onKeyDown` 得到下一次机会，可用 `preventDefault` 接管，例如让触屏 Enter 换行；之后才轮到 token 按键、历史导航和内置提交。IME 组合检查在调用方之后仍然生效，因此 `isComposing` 或旧式 `keyCode 229` 都会阻止 Enter 提交。

序列化只认三种节点：文本节点、token 的 `data-astryx-token-value`、以及换行 `<br>`。其余 DOM 结构会被递归展开，token 的非编辑 span 不会被浏览器选区拆开；提交前 `trim()`，空字符串直接返回，不清空历史也不调用 `onSubmit`。

```tsx
// 节选：packages/core/src/Chat/ChatComposerInput.tsx
// 先让触发器菜单消费，再给调用方接管机会，最后才进入内置 Enter 逻辑。
if (triggerMenu.handleKeyDown(e)) return;
onKeyDownProp?.(e);
if (e.defaultPrevented) return;
if (handleTokenKeyDown(e)) return;

if (e.key === 'Enter' && !e.shiftKey) {
  // IME 用 Enter 确认候选；这里不能把它当提交，否则中文输入会被打断。
  if (isImeKeyEvent(e.nativeEvent)) return;
  e.preventDefault();
  if (!editableRef.current) return;
  const text = serialize(editableRef.current).trim();
  if (!text) return; // 空消息不触发回调，也不清掉尚未完成的历史状态
  if (hasHistory) {
    historyRef.current.push(text);
  }
  triggerMenu.reset(); // 提交结束当前触发查询，Escape 的隐藏状态不能带到下一条消息
  onSubmit?.(text);
  restoreValueRef.current('');
  onChange?.('');
}
```

```mermaid
flowchart TD
  accTitle: token 如何从 DOM 变成提交字符串
  Pick([选择候选项]):::entry --> Span[不可编辑 token]:::core
  Span --> Portal[Portal 渲染]:::core
  Portal --> Attr[(data 属性值)]:::store
  Attr --> Serialize[序列化函数]:::core
  Serialize --> Text([提交字符串]):::ok
```

token 由 React portal 渲染进 `contentEditable=false` 的 span，序列化只读属性值，不读显示文本。自定义头像或富内容不会改变消息协议，代价是 DOM 成为协议的一部分。

```ts
// 节选：packages/core/src/Chat/ChatComposerInput.tsx
function serialize(node: Node): string {
  let result = '';
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      result += child.textContent ?? '';
    } else if (child instanceof HTMLElement) {
      if (child.hasAttribute('data-astryx-token')) {
        // token 对协议只贡献 value；显示用的 badge 文本不进入提交字符串
        result += child.getAttribute('data-astryx-token-value') ?? '';
      } else if (child.tagName === 'BR') {
        result += '\n';
      } else {
        result += serialize(child); // 其他元素递归展开，避免布局包装污染协议
      }
    }
  }
  return result;
}
```

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 对外只有字符串；token 的值不等于显示文本；提交前 trim；IME 期间 Enter 永不提交。 |
| 防止的故障 | 中文输入被 Enter 打断、空消息清空草稿、提交后菜单残留、富 token 破坏消息协议。 |
| 适用条件 | 需要富文本 token、@ 提及或可编程插入，同时后端只接受纯字符串。 |
| 代价与替代 | 代价是 `contenteditable` 的兼容与选区处理；纯文本场景用 `textarea` 更简单。 |
| 最小实现契约 | 序列化函数只输出纯文本；token 有稳定 value；按键处理有明确优先级；受控与失焦行为可预测。 |
| 边界测试 | 在 `compositionstart` 后按 Enter，断言 `onSubmit` 未调用；组合结束后再按 Enter，断言只提交一次。 |

#### useTriggerMenu：触发检测、异步代次与菜单生命周期

`useTriggerMenu` 从光标前文本找出活动查询，并在选择后插入字符串或 token。

```mermaid
stateDiagram-v2
  accTitle: 触发器菜单的查询生命周期
  [*] --> 空闲
  空闲 --> 查询中: 触发字符
  查询中 --> 有结果: 返回条目
  查询中 --> 无匹配隐藏: 多词无匹配
  有结果 --> 查询中: 查询变化
  有结果 --> 已取消: Escape
  查询中 --> 已取消: Escape
  无匹配隐藏 --> 查询中: 查询变化
  已取消 --> 查询中: 回退查询
  已取消 --> 空闲: 清空或提交
  有结果 --> 空闲: 选中或提交
  无匹配隐藏 --> 空闲: 离开查询
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 | 无触发词或已重置 | 无查询、无活动搜索；`requestId` 递增 | 输入触发字符重新开始 |
| 查询中 | 触发词变化，异步源防抖中 | 保留加载态；旧列表不参与选择 | 继续输入、Escape、提交清空 |
| 有结果 | 当前查询的 Promise 返回条目 | 高亮重置到首项；只有已结算条目可被 Enter 选中 | 上下移动、Enter／Tab 选择 |
| 无匹配隐藏 | 多词查询无结果且未配置空态 | 查询仍活动，popover 关闭，不拦截 Escape | 继续输入或回退到可匹配查询 |
| 已取消 | Escape 隐藏菜单 | `dismissedRef` 记住文本节点与查询前缀 | 同一查询增长保持隐藏；回退或节点替换后恢复 |

难点不在渲染，而在何时仍相信一个查询：输入、光标、提交、Escape 和异步结果都会让旧查询失效。这张图对应 `state`、`isHidden`、`dismissedRef` 与请求代次的组合，不是独立 reducer。

```js
// 节选：packages/core/src/Chat/useTriggerMenu.tsx
const isCurrent = () => {
  if (requestId !== searchRequestIdRef.current) return false; // 已被更新的请求取代
  const editable = editableRef.current;
  const textBefore = editable ? getTextBeforeCursor(editable) : null;
  const found = textBefore === null || !triggers ? null : findActiveTrigger(textBefore, triggers);
  if (
    found?.trigger.character !== trigger.character ||
    found.triggerStart !== triggerStartRef.current
  ) {
    reset(); // DOM 已经离开该查询：取消失效、清掉锚点，并推进代次
    return false;
  }
  return true;
};

Promise.resolve(result).then(
  items => {
    if (!isCurrent()) return; // 请求号与 DOM 双重校验，任一失效都不能落地
    applyResults(items);
  },
  () => {
    if (!isCurrent()) return;
    applyResults([]); // 搜索失败按空结果落地，避免菜单卡在加载态
  },
);
```

源码用请求号处理内存中的竞态，再用当前光标文本做第二道校验，是因为提交、清空或外部受控赋值未必触发 input 事件。只比较请求号会漏掉「同一请求但编辑器已被外部改写」的情况。这个双重校验的代价是每次落地都要重新扫描光标前文本；查询很长时最多扫描到触发词，受 64 字符多词上限约束。

##### 设计与实践

| 维度 | 结论 |
| --- | --- |
| 核心设计与不变量 | 结果只在请求号最新且当前光标仍落在同一触发词时才生效；Escape 只隐藏当前查询；可见菜单优先于历史导航。 |
| 防止的故障 | 迟到结果覆盖新输入、菜单在提交后复活、IME Enter 选中候选、空面板吞掉方向键。 |
| 适用条件 | 输入框内有触发字符、异步搜索或可取消的数据源。 |
| 代价与替代 | 代价是 ref、定时器与 DOM 检查；静态短列表可用同步过滤，不必引入请求代次。 |
| 最小实现契约 | 每次查询有唯一代次；结果落地前重验查询身份；取消和重置要清定时器；选择只消费当前高亮项。 |
| 边界测试 | 发起慢查询后继续输入并让新查询先返回，再解析旧查询，断言列表仍为第二次结果且旧项不可选中。 |

```mermaid
sequenceDiagram
  accTitle: searchItems 如何探测数据源
  participant N0 as "searchItems"
  participant N1 as "数据源"
  N0 ->> N1 : search 空查询探测
  N1 ->> N0 : 返回类型
  N0 ->> N1 : 执行真实查询
  N1 ->> N0 : 返回结果
```

一个实现细节值得提前知道：`searchItems` 为判断数据源是同步还是异步，会先调用一次 `search('')` 探测返回类型，再执行真实查询；同步源因此可能被调用两次。自定义 `SearchSource` 应保持查询无副作用，或在自己的实现里改成显式异步标记。

#### 子系统 B 的设计与实践

两个组件共同保证输入过程「可解释」：DOM 负责让用户看见和编辑，字符串负责让应用发送，触发器菜单只决定当前候选集是否有效。组件不发起请求、不保存消息，也不定义重试策略；这些都属于应用状态，因此 Core 可以在不同后端和流式方案中复用。

```mermaid
flowchart TD
  accTitle: Chat 输入面的职责与状态归属
  Draft([用户输入]):::entry --> Editor[DOM 与选区]:::core
  Editor --> Trigger[触发查询]:::core
  Trigger --> Items([候选条目]):::ok
  Items --> Editor
  Editor --> Serialize[字符串序列化]:::core
  Serialize --> App([应用提交回调]):::external
  App --> State[(消息与网络状态)]:::store
```

这里的设计理念是「把浏览器状态收敛到可观察的输出」，而不是在组件里偷偷完成业务。代价是调用方要自己接 `onSubmit`、流式响应和失败重试；收益是同一输入组件可以接同步本地消息、SSE、WebSocket 或后台任务。

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 输入组件管 DOM 与序列化，触发器管查询代次；共同保证提交字符串可解释且不串台。 |
| 设计取舍 | 把业务状态留给调用方，组件更可复用，但调用方要自己处理网络与重试。 |
| 可迁移实践 | 用「渲染层 → 归一化字符串 → 调用方状态」分层，给 token 或附件一个稳定序列化值。 |
| 适用条件 | 输入体验复杂、但下游只需要确定性载荷；同一编辑器要接不同后端。 |
| 代价与简化 | 需要维护序列化边界和 DOM 属性；若没有富 token，直接用受控文本输入即可。 |
| 最小契约 | 序列化输出可逆或至少可解释；token 显示与值分离；异步结果带查询身份；回调不替调用方发请求。 |
| 边界测试 | 插入 token 后提交，断言 `onSubmit` 收到 value 而非 badge 文本；再清空，断言 token 不残留在字符串里。 |

### 接口与类型关系

CLI 的发现类型围绕候选、项目视图和账本展开。

```mermaid
classDiagram
  accTitle: 项目发现与集成仲裁的类型关系
  class Project {
    -loadedIntegrations
    -cache
    -issues
    +load(cwd, options) Promise~Project~
    +issues() Array
  }
  class LoadedIntegration {
    +name
    +version
    +providerId
    +__packageDir
  }
  class ProviderCandidate {
    +source
    +integration
    +error
  }
  class ProviderLedgerEntry {
    +key
    +outcome
    +winner
    +reason
  }
  Project "1" *-- "0..*" LoadedIntegration : 持有
  ProviderCandidate --> "0..1" LoadedIntegration : 指向
  ProviderLedgerEntry --> ProviderCandidate : 归属
```

`Project` 持有 `LoadedIntegration[]` 是实例级约束，`ProviderLedgerEntry` 必须指向一个 `ProviderCandidate` 也是类型能表达的；但「同一真实目录只算一次」「本地包优先认领 providerId」「manifest 失败撤销整包」都靠运行时在 `resolveProviders` 和加载器里检查，类型系统不会替你做这些决定。

MCP 工具类型是 manifest 的投影，与 `Project` 只通过命令子进程间接相连，因此不画进这张类型图。

Chat 类型把输入配置与可插入内容分开，下图将 TypeScript 联合与别名映射为 UML 节点，避免暗示运行时继承。

```mermaid
classDiagram
  accTitle: Chat 输入与触发器的类型契约
  class ChatComposerInputProps {
    +value
    +onChange(value)
    +onSubmit(value)
    +triggers
    +onKeyDown(event)
  }
  class ChatComposerTrigger {
    +character
    +searchSource
    +hasMultiWordQuery
    +onSelect(item)
    +deserialize(value)
  }
  class SearchSource~T~ {
    <<interface>>
    +search(query) T[] or Promise
    +cancel()
  }
  class ChatComposerToken {
    <<union>>
    +value
  }
  class ChatComposerTokenBadge {
    +value
    +label
  }
  class ChatComposerTokenCustom {
    +value
    +render()
  }
  ChatComposerInputProps "1" o-- "0..*" ChatComposerTrigger : 配置
  ChatComposerTrigger --> SearchSource : 查询
  ChatComposerTrigger ..> ChatComposerToken : 返回
  ChatComposerToken <|-- ChatComposerTokenBadge
  ChatComposerToken <|-- ChatComposerTokenCustom
```

类型只能保证 `onSubmit` 收到字符串、`onSelect` 的返回被当作字符串或 token；至于字符串是否包含合法 token value、异步搜索是否对应最新查询、Escape 后菜单是否该恢复，都要在 `serialize`、`isCurrent` 和 `dismissedRef` 的运行时路径里验证。这也是为什么组件测试集中在按键与竞态，而不是只测快照。

## 核心运行链路

### MCP：查询、失败与取消

```mermaid
sequenceDiagram
  accTitle: 一次 MCP 查询经过哪些组件
  participant N0 as "Agent"
  participant N1 as "服务器"
  participant N2 as "子进程"
  participant N3 as "项目"
  N0 ->> N1 : 调用 search 查询组件
  N1 ->> N2 : 还原为 CLI 命令
  N2 ->> N3 : 加载项目
  N2 ->> N1 : 返回 JSON 信封
```

先沿一次真实的 MCP 查询走完主链路：Agent 调用 `search` 查询组件，服务器把调用还原为 CLI 命令，子进程加载项目并返回 JSON 信封。这里没有常驻的业务服务，只有一次进程内的项目读取与一次子进程执行。

```mermaid
sequenceDiagram
  accTitle: MCP 工具调用查询组件的主链路
  box Agent 侧
    participant A as Agent
    participant M as MCP 服务
  end
  box CLI 进程
    participant C as CLI 子进程
    participant P as Project
  end
  participant S as 项目文件
  A->>M: initialize
  M-->>A: 工具能力
  A->>M: tools/call search
  M->>M: 校验 cwd 并组装 argv
  alt 输入合法
    M->>C: spawn 并等待
    C->>P: Project.load
    P->>S: 读配置与集成
    S-->>P: 候选与文件
    P-->>C: 项目视图
    C-->>M: JSON 信封
    M-->>A: content 文本
  else 输入非法
    M-->>A: isError 文本
  end
```

调用是同步等待的：`tools/call` 的 Promise 一直等到子进程关闭，再把 stdout 和 stderr 依次装进 `content`，`isError` 由退出码是否非零决定。状态提交点发生在子进程：API 的结果先写成信封，MCP 层不解析也不改字段，只做运输。

失败时责任方很清晰：参数校验失败由 MCP 层返回工具级错误，不启动子进程；命令执行失败由 CLI 退出码表达，MCP 层只标 `isError`；参数或业务错误的结构化细节仍在命令信封里，客户端可自行解析文本。这种「协议层报运输，命令层报语义」的分工让 MCP 不必知道每个命令的错误类型。

```js
// 节选：packages/cli/clients/cli/lib/mcp-server.mjs
function toolResult(run) {
  const texts = [run.stdout, run.stderr].filter(text => text.length > 0);
  // 成功与失败都保留原始 stdout/stderr；命令信封不被桥接层改写。
  const content = (texts.length > 0 ? texts : ['']).map(text => ({type: 'text', text}));
  // 只把退出码折叠为工具级错误位；协议层不解释命令的业务错误码。
  return {content, isError: run.exitCode !== 0};
}
```

```mermaid
sequenceDiagram
  accTitle: 客户端取消时的子进程责任
  participant A as Agent
  participant M as MCP 服务
  participant C as CLI 子进程
  A->>M: tools/call
  M->>C: spawn
  A->>M: notifications/cancelled
  M->>C: abort 并终止
  Note over M,C: 该请求不再返回结果
```

取消是另一条独立链路。客户端发送 `notifications/cancelled` 后，服务器按请求 id 触发 AbortController，终止正在运行的子进程；该请求不再发送结果，避免客户端在取消后又收到过期内容。

服务器关闭输入时重复同一套清理：遍历 `running` 里的所有 AbortController 并 abort，再 `Promise.allSettled` 等待挂起任务。这意味着客户端断开不会留下后台子进程；代价是服务器必须在取消后等子进程真正退出，不能立即丢弃 Promise。

```js
// 节选：packages/cli/clients/cli/lib/mcp-server.mjs
if (method === 'notifications/cancelled') {
  // 通知不带响应；按请求 id 找到子进程的控制器并中止它。
  running.get(params?.requestId)?.abort();
}
// 客户端关闭输入时，统一中止仍在运行的调用，等它们结束后再退出服务。
lines.on('close', () => {
  for (const controller of running.values()) controller.abort();
  Promise.allSettled([...pending]).then(() => resolve());
});
```

### 聊天：从触发词到提交

聊天链路把控制权交回应用。用户输入触发词后，输入组件把光标前文本交给触发器菜单；选择候选后将触发文本替换为 token 或字符串，只有再按 Enter 才序列化并提交。

```mermaid
sequenceDiagram
  accTitle: 触发器搜索到消息提交的时序
  participant U as 用户
  participant I as 输入组件
  participant T as 触发菜单
  participant S as 搜索源
  participant A as 应用状态
  U->>I: 输入 @but
  I->>T: handleInput
  T->>S: 查询旧关键词
  U->>I: 继续输入
  I->>T: handleInput
  T->>S: 查询新关键词
  S-->>T: 新查询结果
  S-->>T: 旧查询迟到结果
  T->>T: 拒绝过期结果
  U->>I: Enter 选择
  I->>T: selectItem
  T->>I: 插入 token
  U->>I: 再按 Enter
  I->>I: 序列化草稿
  I->>A: onSubmit 字符串
  I->>I: 清空草稿
  A->>A: 发送并更新列表
```

这条链路里有两个不同的提交点：选择候选时，提交点是编辑器 DOM 与 token value；发送消息时，提交点是 `onSubmit` 回调。输入组件在调用 `onSubmit` 后立即清空草稿并触发 `onChange('')`，应用再用自己的状态更新消息列表；Core 不等待网络，也不负责失败回滚。

```js
// 节选：packages/core/src/Chat/useTriggerMenu.tsx
const selectItem = useCallback(
  (item: SearchableItem) => {
    const trigger = state.activeTrigger;
    if (!trigger) return;
    const editable = editableRef.current;
    if (!editable) return;
    removeAnchorSpan(); // 移除挂在 body 上的定位锚点；它不在可编辑 DOM 内
    deleteTriggerText(editable, triggerStartRef.current);
    const result = trigger.onSelect(item);
    if (typeof result === 'string') {
      onInsertText(result);
    } else {
      onInsertToken(result); // 选择后按返回类型决定插入纯文本还是 token
    }
    onEmitChange();
    reset(); // 清掉查询、定时器与隐藏状态，避免旧菜单影响下一条消息
  },
  [state.activeTrigger, editableRef, removeAnchorSpan, onInsertText, onInsertToken, onEmitChange, reset],
);
```

材料未说明 Core 提供网络失败、流式响应或工具执行失败的生产路径；现有可验证的「流式／工具状态」来自 Storybook 的本地计时器演示。若产品需要这些能力，应由调用方在 `onSubmit` 之后实现，并把状态放回应用自己的消息模型。

## 关键机制与设计取舍

### 机制：把命令清单投影为 MCP 工具

读图目标：看一份命令定义如何同时支撑帮助、manifest 和 MCP 工具，而不产生第二套注册表。

```mermaid
flowchart TD
  accTitle: 命令定义如何生成三个消费表面
  Doc([CommandDoc]):::entry --> Cmd[Commander 命令]:::core
  Cmd --> Help([帮助文本]):::ok
  Cmd --> Manifest[(运行清单)]:::store
  Manifest --> Tools[工具描述]:::core
  Tools --> Serve[MCP 服务]:::async
  Serve --> Call([执行同一条命令]):::ok
```

`CommandDoc` 先描述命令、参数、选项与退出行为，命令注册时由它生成 Commander 定义；`buildManifest` 再从活程序导出清单。MCP 工具只读取这份清单，把每个单词拼成工具名，把位置参数和选项映射为 JSON Schema，因此帮助、JSON 响应类型和工具参数不会三处漂移。

```js
// 节选：packages/cli/clients/cli/lib/mcp-tools.mjs
export function mcpTools(manifest, {docsOnly = false} = {}) {
  const rootOptions = toolRootOptions(manifest, docsOnly);
  return flatten(manifest.commands)
    // 只有支持 --json、能在项目外应答、且当前 base 可用的命令才成为工具。
    .filter(command => command.json && command.outsideProject && command.available !== false)
    // 共享只读模式是显式白名单，不从 manifest 推断哪些命令“看起来只读”。
    .filter(command => !docsOnly || DOCS_ONLY_COMMANDS.includes(command.name))
    .map(command => toolOf(command, rootOptions, docsOnly));
}
```

投影层不做语义转换：布尔选项成为 `boolean`，有取值选项成为 `string`，带 choices 的选项成为枚举，列表选项成为数组。`tools/call` 只负责把 JSON 参数还原成 argv，再交给同一入口执行。==工具协议与命令行参数共享一个事实源，才能避免 MCP 版本落后于 CLI==。

设计代价是清单必须完整描述参数和选项，包括是否可变参数、是否有默认值；漏写应由契约测试拦截，而不是在运行时悄悄放宽。对只需要一个固定工具的集成，直接写一个 MCP server 更省事；当工具面就是 CLI 本身时，这套投影才划算。

### 机制：单信封、稳定错误码与退出码解耦

读图目标：看成功和失败如何收敛到同一输出形状，以及为什么错误分类不能依赖自然语言。

```mermaid
flowchart TD
  accTitle: 一次命令运行的输出收敛路径
  Run([命令运行]):::entry --> Gate{支持 JSON}:::core
  Gate -->|否| Refuse([前置拒绝]):::danger
  Gate -->|是| Work[[调用 API]]:::async
  Work --> Ok([成功信封]):::ok
  Work -->|抛出| Err([错误信封]):::danger
  Ok --> Exit([按条件退出]):::core
  Err --> Exit
```

`--json` 在命令体执行前的 `preAction` 里校验：不支持 JSON 的命令直接拒绝，避免先产生副作用再报不支持的选项。成功信封固定包含 `apiVersion`、`type`、`data` 和可选的 `package`、`meta`；失败信封至少有 `apiVersion`、`error`、`code`，并可带 `suggestions`、`receipt` 等附加成员。人读文本是同一数据的投影，不是另一套业务逻辑。

```js
// 节选：packages/cli/foundation/response/json.mjs
export function jsonOut(response) {
  const envelope = {apiVersion: API_VERSION, type: response.type};
  if (response.package !== undefined) envelope.package = response.package;
  envelope.data = response.data;
  envelope.meta = {...(response.meta ?? {}), answeredBy: answeredBy()};
  // 先序列化再标记已处理：若 data 含循环引用或 BigInt，错误边界仍有机会发出错误信封。
  const out = JSON.stringify(envelope, null, 2);
  process.__xdsJsonHandled = true;
  recordEnvelope(response.type);
  console.log(out);
}
```

错误码是稳定、只追加的契约；`error` 文案可以改，消费者应分支于 `code`。退出码不随 `--json` 改变，所以同一条件在文本和 JSON 模式下都可用于门禁。设计上把「错误分类」放进数据而不是日志文本，代价是每个错误都要选码并维护兼容性；换来的是脚本和 Agent 不必解析人类语言。

### 机制：多候选集成的优先级与可审计仲裁

读图目标：看多个来源指向同一集成时，系统凭什么留下一个贡献者并解释其余候选的去向。

```mermaid
flowchart TD
  accTitle: 多个集成候选如何决出唯一贡献者
  In([候选集合]):::entry --> Dir{同一真实目录}:::core
  Dir -->|是| Alias([别名记录]):::warn
  Dir -->|否| Provider{同一提供者}:::core
  Provider -->|否| Win([正常贡献]):::ok
  Provider -->|是| Local{本地包优先}:::warn
  Local -->|是| WinLocal([本地胜出]):::ok
  Local -->|否| Conflict([冲突置空]):::danger
```

身份不是候选的显示名，而是解析符号链接后的真实包目录；显示用的 `name@version` 只决定同一发布包是否被视为重复。本地开发包先认领 provider ID，然后其余候选按配置、自动链接、本机级的顺序认领；后来者如果来自同一发布包就记为 `alias-of`，来自不同发布包则成为不带贡献根的冲突记录。

```js
// 节选：packages/cli/foundation/integrations/provider-resolution.mjs
function markConflicts(slots) {
  const claims = new Map();
  // 本地正在编辑的包先认领，保证工作区字节胜过已安装副本。
  for (const slot of slots) {
    if (slot.record?.__local && claimsProvider(slot.record)) {
      const providerId = slot.record.providerId;
      if (!claims.has(providerId)) claims.set(providerId, slot);
    }
  }
  const resolved = [];
  for (const slot of slots) {
    const {state, record} = slot;
    // 节选省略 !claimsProvider(record) 的账本分支；以下只展示有 provider 身份的判别。
    const providerId = record.providerId;
    const claimant = claims.get(providerId);
    if (claimant == null) {
      claims.set(providerId, slot);
      resolved.push(record);
      settle(state, 'contributes', {listed: record});
    } else if (claimant.record === record) {
      resolved.push(record); // 同一记录重复出现，不产生第二份贡献
    } else if (claimant.record.name !== record.name || claimant.record.version !== record.version) {
      // 不同发布包抢同一 provider：保留身份用于诊断，但丢掉所有贡献根。
      resolved.push(providerConflict(record, claimant.record));
      settle(state, 'set-aside', {winner: claimant.state, reason: 'claimed-earlier'});
    } else {
      settle(state, 'alias-of', {aliasOf: claimant.state});
    }
  }
  return resolved;
}
```

账本按真实目录记录每个候选的结果，包括失败原因和胜者引用；这比只返回一个过滤后的数组多占内存，却让 `doctor` 和 `discover` 能解释「为什么我的集成没出现」。如果项目只有一个包、没有第三方贡献，完全可以在加载后直接使用，不需要账本；需要排障和第三方生态时，可审计性就是核心功能。

### 机制：异步触发的双重身份校验

读图目标：看迟到的搜索结果在什么条件下被拒绝，以及为什么单靠请求编号不够。

```mermaid
flowchart TD
  accTitle: 异步搜索结果落地前的校验
  Back([结果返回]):::entry --> Req{请求号最新}:::core
  Req -->|否| Drop([丢弃并重置]):::danger
  Req -->|是| Pos{仍在同一触发词}:::core
  Pos -->|否| Drop
  Pos -->|是| Apply([更新候选列表]):::ok
```

请求编号拦住「同一编辑器里又发起了新查询」；当前光标检查拦住「编号没变，但编辑器已被外部提交、清空或受控赋值替换」。两项都通过才更新列表，任一失败都会调用 `reset` 推进代次、清定时器和锚点，避免旧结果让已关闭的菜单重新出现。

```js
// 节选：packages/core/src/Chat/useTriggerMenu.tsx
const isCurrent = () => {
  if (requestId !== searchRequestIdRef.current) return false;
  const editable = editableRef.current;
  const textBefore = editable ? getTextBeforeCursor(editable) : null;
  const found = textBefore === null || !triggers ? null : findActiveTrigger(textBefore, triggers);
  if (found?.trigger.character !== trigger.character || found.triggerStart !== triggerStartRef.current) {
    reset(); // 当前 DOM 已不在这个查询里，必须让所有在途请求失效
    return false;
  }
  return true;
};
```

这套机制用一点重复扫描换取确定性，适合会受外部受控状态影响的富输入。若搜索源永远同步、编辑器完全由本组件独占，可以只保留请求号；一旦存在异步和外部赋值，双重校验就是最小安全边界。

## 实践建议与设计启示

### 接入路径与最小运行边界

接入 Astryx 的主路径很短：安装 Core、主题和 CLI，运行 `init` 让 Agent 指引写入项目，再导入预构建 CSS、包一层 `Theme`，最后把 `ChatComposerInput` 放进页面。MCP 是可选的第二条入口，只在客户端不能直接执行命令时需要。

```mermaid
flowchart TD
  accTitle: 从安装到聊天输入的最小接入路径
  Install([安装依赖]):::entry --> Init[运行 init]:::core
  Init --> Guide([写入 Agent 指引]):::ok
  Init --> Css[导入样式]:::core
  Css --> Theme[Theme 包裹应用]:::core
  Theme --> Compose[挂载输入框]:::core
  Compose --> Call([回调交给应用]):::ok
```

这条路径只有 Node 侧安装和浏览器侧渲染两段；`init` 写下的 Agent 指引与 CLI 的 manifest 同源，让编码助手按同一套约束生成页面。

```text
src/app/globals.css       预构建样式，顺序固定
src/app/providers.tsx     Theme provider
src/app/chat/page.tsx     输入组件与消息状态
```

```mermaid
flowchart TD
  accTitle: 最小接入步骤是什么
  N0["安装"]
  N1["项目指引"]
  N2["导入样式"]
  N0 -->|"并生成"| N1
  N1 -->|"再按顺序导入"| N2
```

先安装并生成项目指引，再按顺序导入样式；主题负责 token 覆盖，组件本身不要求应用改构建链：

```bash
npm install @astryxdesign/core @astryxdesign/theme-neutral @stylexjs/stylex
npm install -D @astryxdesign/cli
npx @astryxdesign/cli init
```

```css
/* 顺序决定层叠：reset → 组件样式 → 主题 token 覆盖 */
@import '@astryxdesign/theme-neutral/fonts.css';
@import '@astryxdesign/core/reset.css';
@import '@astryxdesign/core/astryx.css';
@import '@astryxdesign/theme-neutral/theme.css';
```

最小聊天输入示例（简化示意）把草稿、token 值和提交回调接起来。`onSelect` 返回 badge token，显示文本由 `label` 决定，提交字符串使用 `value`；应用只需保存 `last`，网络与消息列表都可后接。

```tsx
'use client';
import {useState} from 'react';
import {ChatComposerInput, type ChatComposerTrigger} from '@astryxdesign/core/Chat';
import {createStaticSource} from '@astryxdesign/core/Typeahead';

const source = createStaticSource([{id: 'button', label: 'Button'}]);
const mention: ChatComposerTrigger = {
  character: '@',
  searchSource: source,
  onSelect: item => ({value: `@${item.id}`, label: item.label}),
};

export function ChatBox() {
  const [draft, setDraft] = useState('');
  const [last, setLast] = useState('');
  return (
    <div>
      <ChatComposerInput
        value={draft}
        onChange={setDraft}
        triggers={[mention]}
        onSubmit={value => setLast(value)}
      />
      <p>{last}</p>
    </div>
  );
}
```

需要让不能执行命令的客户端访问 CLI 时，再启动 stdio MCP 服务；共享只读场景加 `--docs-only`，避免把写文件命令暴露给多人环境。客户端配置键名因产品而异，下面以常见的 `mcpServers` 形状为例：

```json
{
  "mcpServers": {
    "astryx": {
      "command": "npx",
      "args": ["-y", "@astryxdesign/cli", "mcp", "--docs-only"]
    }
  }
}
```

```mermaid
flowchart TD
  accTitle: Astryx 运行边界的部署视图
  subgraph Dev[开发机]
    Agent([MCP 客户端]):::entry
    Mcp[MCP 服务]:::core
    Cli[CLI 子进程]:::core
    Store[(项目与集成包)]:::store
  end
  subgraph Web[浏览器]
    App[React 应用]:::core
    Composer[Chat 输入]:::core
  end
  Registry[(npm 仓库)]:::external
  Agent --> Mcp --> Cli --> Store
  Store -.->|构建读取| App
  App --> Composer
  Registry -.->|安装| Store
```

运行边界只有开发机与浏览器两种进程：CLI 和 MCP 都在 Node 侧，Chat 输入在浏览器侧，npm 仓库只在安装时参与；没有需要部署的 Astryx 后端服务。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换场景要调整 | 验证方法 |
| --- | --- | --- | --- |
| 多版本 CLI 并存，项目模块可能坏 | 先选运行版本，再加载项目代码 | 宿主可将选择器换成签名校验或插件租约 | 旧版本带 `--json` 启动，断言错误信封完整 |
| Agent、脚本、终端共用能力 | 命令定义生成 manifest 与工具 schema | 工具数量大时按命名空间分组，并限制写操作 | 对比 `tools/list`、帮助与 manifest 的参数集合 |
| 输出要跨进程解析 | 单信封、稳定码、机器输出不掺杂日志 | Web API 改用 HTTP 状态与 problem details，但保稳定码 | 注入会写 stdout 的依赖，断言 JSON 不被污染 |
| 第三方包贡献组件与文档 | 候选有序、身份按真实路径、账本可审计 | 浏览器插件或 SaaS 集成可改为租户隔离的注册表 | 制造同名包与符号链接，断言只贡献一次 |
| 富输入要提交纯字符串 | DOM 是视图，序列化值是契约 | 普通表单用 `textarea`，但保留值／显示分离 | 插入 token 后提交，断言收到 value 而非显示文本 |
| 异步搜索可能乱序 | 请求代次加当前上下文复核 | 若数据源有服务端版本，可用版本号替代 DOM 复核 | 新旧查询乱序返回，断言旧结果不可选择 |

### 选型与排障

```mermaid
flowchart TD
  accTitle: 选择 CLI 还是 MCP 接入
  Need([接入 Astryx]):::entry --> Can{能执行命令}:::core
  Can -->|能| Cli([使用 CLI 或 API]):::ok
  Can -->|不能| Mcp([接入 MCP 服务]):::ok
  Mcp --> Shared{多人共享}:::warn
  Shared -->|是| Read([只读白名单]):::ok
  Shared -->|否| Full([完整工具面]):::ok
```

先选接入方式，再决定暴露面。能执行命令的 Agent 直接使用 CLI 或可编程 API；不能执行命令时才走 MCP；多人共享的 MCP 服务使用只读白名单。这个顺序能少一层进程和一份权限面。

```mermaid
flowchart TD
  accTitle: CLI 失败后的排查路径
  Fail([命令失败]):::entry --> Code{查看错误码}:::core
  Code -->|版本过低| Node([升级 Node]):::warn
  Code -->|缺少项目| Proj([进入项目或安装]):::warn
  Code -->|选项无效| Opt([核对命令选项]):::warn
  Code -->|其他| Doctor[[运行 doctor]]:::async
```

CLI 侧排障先看稳定错误码，再看文本。`ERR_NODE_VERSION` 表示运行时低于支持范围；`ERR_PROJECT_REQUIRED` 表示当前目录或命令上下文不满足项目条件；`ERR_INVALID_OPTION` 可能是命令本身不支持 `--json`。盲目重试不会改变分类。

| 可观察症状 | 优先检查 | 期望结果 |
| --- | --- | --- |
| `--json` 模式输出非信封文本 | Node 版本与命令是否支持 JSON | 单信封含 `code`，退出码按条件为 1 |
| MCP 工具列表为空 | 当前 base、`available` 与 `--docs-only` 白名单 | 出现当前 base 支持的只读工具 |
| 集成在项目里消失 | `doctor` 的账本、manifest 是否加载、base 是否匹配 | 找到 `load-failed` 或 `set-aside` 原因 |

```mermaid
flowchart TD
  accTitle: 触发器菜单不出现时的排查路径
  No([菜单不出现]):::entry --> Trig{配置触发器}:::core
  Trig -->|否| Add([传入 triggers]):::warn
  Trig -->|是| Caret{光标在查询内}:::core
  Caret -->|否| Move([移到触发词后]):::warn
  Caret -->|是| Async{结果已返回}:::core
  Async -->|否| Wait([检查搜索源]):::warn
  Async -->|是| Inspect[[检查控制台与测试]]:::async
```

Chat 侧的排障顺序由内向外：先确认配置了触发器，再确认光标在合法触发词内，最后检查搜索源是否返回或取消。多词查询无结果且未配置空态时菜单会主动隐藏，这是设计行为，不是渲染失败。

### 可以简化的部分

- 只有一个命令、没有外部调用方时，不需要 manifest 和 MCP 投影；直接导出函数，保留稳定错误码即可。
- 项目只有内建组件时，不需要 provider 账本；保留单一 `Project` 读取口，以后再加扩展。
- 输入不需要 token 时，用受控 `textarea` 比 `contenteditable` 稳定；序列化契约可以退化成普通字符串。
- 搜索源完全同步且输入不被外部改写时，可省掉请求代次；一旦接网络或受控赋值，就应恢复双重校验。

这些简化都保留同一条底线：不可靠的输入先在边界处归一化，核心状态只由明确的所有者修改。Astryx 的代码量来自把这条底线落实到版本选择、协议信封、集成账本和浏览器竞态里；复刻时不必复制全部机制，但不应删掉这些边界本身。

```mermaid
flowchart TD
  accTitle: 边界与核心状态的职责划分
  N0["边界"]
  N1["输入"]
  N2["核心状态"]
  N3["明确的所有者"]
  N0 -->|"归一化输入"| N1
  N3 -->|"只由明确的所有者修改"| N2
```

::principle[先让边界归一化输入，再让核心状态只由明确的所有者修改]

## 参考来源

### 相关高星 GitHub 仓库

- [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk)：MCP 的 TypeScript SDK，可用于对照工具注册、stdio 传输和取消处理，理解 Astryx 为什么自己实现一层薄桥接。
- [facebook/stylex](https://github.com/facebook/stylex)：Astryx 使用的样式系统，帮助理解组件样式在构建期编译、主题通过 CSS 自定义属性覆盖的前提。

### 相关深度文章与官方资料

- [Astryx 官方文档](https://astryx.atmeta.com)：查看组件、主题、CLI 与集成指南的官方入口，帮助把本文的源码路径对应到公开用法。
- [MCP Transports 规范](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-11-25/basic/transports.mdx)：核对 stdio 传输的换行分隔 JSON-RPC 约定，以及客户端启动服务器子进程的生命周期。
- [React 通用 DOM 元素属性](https://react.dev/reference/react-dom/components/common)：核对 `contenteditable` 与 `suppressContentEditableWarning` 等 React DOM 边界，理解富输入为何需要自行管理选区与 DOM 序列化。
