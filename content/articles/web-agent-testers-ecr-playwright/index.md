---
slug: web-agent-testers-ecr-playwright
title: web-agent-testers：把 AI 探索编译成无模型回放的 Playwright 测试
summary: web-agent-testers 把 persona 代理的网页探索拆成独立浏览器会话、可验证的 ECR trace 与确定性的 Playwright 编译器。本文沿一次购买路径，解释逐元素定位校验、哈希约束的确定性编译、密钥只存变量名与已知缺陷注解，并给出迁移对照、接入与排障图。
topics:
- computer-use
- agent-orchestration
tags:
- gui-agent
- ai-agents
- accessibility
- claude-code
- claude-code-plugin
language: zh
status: published
access: free
published_at: 2026-12-24T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/pierridotite/web-agent-testers
  references: []
  generated_at: 2026-12-24T12:04:08.695Z
---

## 核心结论

- **探索与回放被拆成两套执行环境**。模型只在探索期工作；CI 只运行编译后的 `*.spec.ts`，不再调用模型。
- **轨迹是唯一事实源**。每个动作先经过真实页面验证，再写入 `ecr.trace/0`；测试文件头携带 trace 的 SHA-256。
- **浏览器会话是一等状态**。每个 persona 有一个独立的本机守护进程，`wat` CLI 进程可以短命，但标签页、cookie 与步骤表留在会话中。
- **秘密只以变量名进入轨迹**。回放时从环境变量读取值，截图、日志与 trace 不落真实值。
- **已知缺陷不阻断回放**。`wat bug` 编译成注解：缺陷仍在时通过并标记 `known bug`，修好后标记 `bug fixed`。

==能够进入 CI 的是编译产物，不是模型。==

::principle[探索可以不确定，回放必须可重复]

## 背景

网页 E2E 的难点不是写断言，而是找到值得断言的真实路径，并让这些路径在页面重构后仍能定位到同一个控件。运行时 Agent 能探索未知路径，却每次都要调用模型，结果与成本都不稳定。

手写 Playwright 稳定，却只覆盖工程师已经想到的路径。Explore-Compile-Replay（ECR）把两者切开：探索只发生一次，之后把路径编译成不依赖模型的标准测试。

| 方案 | 改动适配 | CI 成本 | 路径可审查 | 主要风险 |
| --- | --- | --- | --- | --- |
| 手写 Playwright | 人工修改 | 低 | 是 | 未知路径覆盖不到 |
| 运行时 Agent | 自动适应 | 每次调用模型 | 否 | 结果不稳定、费用随运行增长 |
| ECR | 探索时更新，回放固定 | 回放无模型 | 是 | 多一层 trace 与编译器需要维护 |

本仓库是 ECR 的 Web 适配器：`plugins/web-agent-testers/` 提供 Claude Code 插件、`wat` CLI 与编译器，`action/` 提供 GitHub Action，`docs/` 保存 trace 规范与运行记录。它不替代完整 E2E 套件，而是把 persona 探索到的路径变成可审查的回归资产。

## 深入分析

```mermaid
classDiagram
  accTitle: 系统全景拆成哪些组件
  class N0["系统全景"]
  class N1["探索编排"]
  class N2["浏览器执行"]
  class N3["轨迹编译"]
  class N4["回放报告"]
  N0 ..> N1 : 拆组件
  N0 ..> N2 : 拆组件
  N0 ..> N3 : 拆组件
  N0 ..> N4 : 拆组件
```

下面先从一次本地测试任务建立系统全景，再按“探索编排—浏览器执行—轨迹编译—回放报告”拆组件，最后回到定位器、哈希、密钥与已知缺陷四个边界，说明这套架构真正依赖的行为约束。

## 系统全景

先看一次真实任务如何穿过系统，再区分探索期与回放期各自的权限边界。

```mermaid
flowchart TD
    accTitle: web-agent-testers 的系统组件与产物边界
    subgraph Local[本机探索]
        C[协调器入口]:::entry
        A[persona 代理]:::core
        W[浏览器会话]:::core
        B[站点浏览器]:::external
    end
    T[(轨迹与用例)]:::store
    subgraph CI[CI 回放]
        G[[Action 回放]]:::async
    end
    C -->|分派| A
    A -->|wat 命令| W
    W -->|执行| B
    W -->|保存并编译| T
    T -->|无模型回放| G
```

典型用例是开发者在本地 Claude Code 中测试 `http://localhost:3000`。协调器选三个 persona，分别启动桌面与手机浏览器；每个测试代理用 `wat` 走两到四条路径，保存 trace 与测试。最后协调器合并报告，CI 用 Action 重放，不再调用模型。

默认路径下，探索在用户机器上的 Claude Code 中进行，回放 CI 不持有模型密钥；各 persona 的 cookie、标签页与步骤必须隔离；真实订单和生产数据不能交给代理；截图、日志与 trace 不能带出密码。

| 子系统 | 组件 | 调用方与依赖 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 探索编排 | 协调器与 persona 代理 | 用户 → Claude Code 子代理 | 站点与目标 → 报告、路径、测试 | `SKILL.md`、`personas.json` | `plugins/web-agent-testers/skills/test-site/SKILL.md`、`agents/web-tester.md` |
| 浏览器执行 | 会话、快照与录制 | 测试代理 → `wat` → Recorder → 页面 | 命令 → 编号元素、截图、步骤 | 本机守护进程、`run/<persona>.json`、页面内 `window.__wat` | `scripts/wat.ts`、`scripts/browser.ts::Recorder`、`scripts/page.js` |
| 浏览器执行 | 运行日志 | 守护进程 → `RunLog` | 命令结果 → `log.jsonl`、`run.json` | `runs/<persona>/` | `scripts/runlog.ts::RunLog` |
| 编译与度量 | 轨迹契约与编译器 | `wat save` / `wat compile` | JSON → 合法 `Trace`、`spec.ts` | `traces/`、`tests/` | `scripts/trace.ts::parseTrace`、`scripts/compile.ts::compileToPlaywright` |
| 编译与度量 | 无障碍度量 | Recorder 与回放测试 | 元素或页面 → `Measure.problems` | 无持久状态 | `scripts/a11y.ts` |
| 回放与报告 | 回放与报告 | GitHub Action / 用户 → Playwright | 用例与 `BASE_URL` → HTML、JSON、评论 | `report/` 与 CI artifact | `action/*.ts`、`scripts/report.ts` |

```mermaid
flowchart TD
  accTitle: action.yml 的输入输出约定
  N0["调用方"]
  N1["action.yml"]
  N2["Action"]
  N3["站点地址 测试目录 引擎列表"]
  N4["通过数 失败数 已知缺陷数 已修复数"]
  N5["artifact 地址"]
  N6["tests 和 browsers"]
  N0 -->|"提供"| N3
  N1 -->|"定义接口"| N2
  N1 -->|"声明输入"| N3
  N1 -->|"声明输入"| N6
  N1 -->|"声明输出"| N4
  N1 -->|"声明输出"| N5
  N3 -->|"提交输入"| N2
  N6 -->|"作为输入"| N2
  N2 -->|"返回计数"| N4
  N2 -->|"返回地址"| N5
```

接入契约可以先用 `action.yml` 的几个输入输出概括：调用方给站点地址、测试目录与引擎列表，Action 返回通过数、失败数、已知缺陷数、已修复数与 artifact 地址。注意 `tests` 和 `browsers` 是输入，`passed` 与 `failed` 是输出，模型不在这个接口里出现。

```yaml
# action.yml（节选，注释为讲解补充）
inputs:
  base-url:
    description: The address of the site to test, such as a preview deploy.
    required: true
  tests:
    description: The folder of the compiled tests.
    default: web-agent-testers/tests
  browsers:
    description: Engines to replay every test on, such as "chromium, webkit" (firefox too).
    default: ""
outputs:
  passed:
    value: ${{ steps.summary.outputs.passed }}
  failed:
    value: ${{ steps.summary.outputs.failed }}
```

组件表看起来涉及会话、快照、日志、轨迹、编译器、度量与 Action，真正决定行为的是两条时间轴。探索期可以失败、重试、弹对话框；回放期只允许读 trace 并执行断言。下面这条边界一旦被打破，确定性就会失效。

```mermaid
flowchart TD
    accTitle: 探索期与回放期的权限边界
    subgraph Explore[探索期]
        A([用户诉求]):::entry --> B[代理与模型]:::external
        B --> C[Recorder 录制]:::core
        C --> D[(ECR 轨迹)]:::store
    end
    subgraph Replay[回放期]
        D --> E[确定性编译器]:::core
        E --> F([无模型回放]):::ok
    end
```

模型只在左侧工作，右侧只看轨迹。若把回放也交给代理，同一份路径每次可能选到不同元素，CI 的成败会随模型波动；若让代理直接写 `spec.ts`，页面探索与断言编写混在一起，改动无法追溯到某一步。反过来，若让编译器在回放时访问页面，编译产物就离不开插件与浏览器，无法成为可提交、可审查的普通测试。

因此这里的职责划分是：**探索负责发现并验证，轨迹负责保存事实，编译器负责把事实翻译成 Playwright，报告只读取这些文件。** 合并任意相邻边界都会把不确定性带进 CI，或把运行时依赖带进产物。

**设计与实践｜系统边界**：核心是 trace 隔离探索与回放，防模型进入 CI。适用无模型 CI；代价是多一层 trace 与编译器；更简单是路径稳定后手写；契约是探索只写 trace、回放只读产物；测试是改 trace 不重编译会报 stale。

## 核心组件逐一拆解

以下按四个子系统拆解。每个组件先交代职责边界，再给触发入口、输入输出和失败行为；每个子系统末尾用一段“设计与实践”收束可迁移的约束。

### 子系统 A：探索编排

入口是 Claude Code 的 `/web-agent-testers:test-site` 技能。它不直接操作网站，而是选择 persona、并行启动测试代理、读取每个代理的报告并合并。**协调器只做分派和合并，测试代理只在自己的浏览器里探索。**

#### 组件 1：协调器与 persona 代理

这个组件把一个 URL 目标转换成若干个独立 persona 的探索任务。它解决的问题是“让不同设备、语言和辅助设置各自产生一条真实路径”，而不是把 tester 当成一个万能脚本。职责边界在提示词与项目目录：协调器不能替代理点击，代理也不能替其他 persona 改报告。

```mermaid
sequenceDiagram
    accTitle: 三个 persona 如何并行探索
    participant U as 用户
    participant C as 协调器
    participant N as nadia
    participant T as tom
    participant R as arjun
    U->>C: 提交站点与目标
    C->>N: 启动桌面代理
    C->>T: 启动 iPhone 代理
    C->>R: 启动安卓代理
    par 各自探索
        N->>N: 启动浏览器并录制
    and
        T->>T: 启动浏览器并录制
    and
        R->>R: 启动浏览器并录制
    end
    N-->>C: 报告与 traces
    T-->>C: 报告与 traces
    R-->>C: 报告与 traces
    C->>C: 合并 REPORT.md
```

三个代理在同一消息轮次里被启动，但每个代理拥有自己的 `--as` 身份、独立浏览器和 `runs/<persona>/` 目录。并行带来的收益是覆盖不同设备与设置。从技能流程看，协调器要合并其余报告并把失败原因写进总报告；材料未说明它会自动重试失败的代理。

| 用法 | 触发条件 | 入口 | 输入 | 输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- | --- |
| 选择 persona | 用户给出站点或指定 persona | `SKILL.md` 第 3 步 | URL、用户诉求 | 默认三个测试任务，或按指定 persona | persona 校验失败则跳过并说明 |
| 探索一条路径 | 代理需要完成一个目标 | `wat start`、`wat save` | persona、站点、目标 | trace、测试、截图 | 代理报告阻塞点，保存可回放部分 |
| 合并报告 | 所有代理返回 | 协调器 | 各 `runs/<persona>/report.md` | `REPORT.md`、HTML 报告 | 缺报告时按 persona 或 trace 聚合 |

persona 是配置而不是代码，但配置错误会直接变成启动失败。`personas.json` 只描述身份、设备、语言与辅助设置；`personas.ts` 在启动浏览器前校验字段，并把设备映射到 Chromium、WebKit 或 Firefox。

```json
[
  {
    "id": "nadia",
    "profile": "Accountant, 41, on a laptop at work, compares offers carefully and reads the small print.",
    "goal": "Understand what the site offers and its price, then do the main action end to end.",
    "locale": "en-GB",
    "device": "Desktop Chrome"
  }
]
```

`personas.ts` 的校验先于 `wat start` 执行。这样，未知设备、非法 locale、或 Firefox 搭配手机设备这类错误会在下载浏览器或探索页面之前暴露；`wat personas` 也能在批处理前提前发现。

```ts
// plugins/web-agent-testers/scripts/personas.ts（节选，注释为讲解补充）
export function engineOf(persona: { device: string; browser?: Browser }): Browser {
  return persona.browser ?? deviceEngine(persona.device); // 显式 engine 优先，否则由设备名推导
}

// personaProblems(...) 中：
const mobile = devices?.[p.device]?.isMobile ?? !p.device.startsWith("Desktop ");
if (p.browser === "firefox" && mobile) {
  // Firefox 没有手机模拟；启动前拒绝，避免运行到一半才失败
  problems.push(`browser "firefox" needs a desktop device: Playwright does not support phone emulation in Firefox (use "Desktop Firefox", or another browser for ${p.device})`);
}
```

**设计与实践｜组件 1**：核心是每个 persona 一个代理，防共享浏览器串线。适用多视角并行；代价是每人一份模型与浏览器；更简单是单人串行；契约是校验通过、各写各目录；测试是并发保存不互覆盖。

**设计与实践｜子系统 A**：核心是分派与合并分离，防一个代理失败拖垮全组。适用可拆角色；代价是调度与合并；更简单是单代理串行；契约是协调器不碰浏览器；测试是单代理失败后其余报告仍合并。

### 子系统 B：浏览器执行

浏览器执行层要把“无状态的命令行进程”与“有状态的浏览器会话”连接起来。`wat` 每次调用都是新进程，但页面、标签页与当前步骤必须连续；解决方案是把浏览器放进按 persona 隔离的守护进程，由 CLI 通过本机 HTTP 发命令。

#### 组件 2：浏览器会话与录制

`wat start` 解析 persona、检查 Playwright 安装、创建 `run/<persona>.json` 并在后台启动 `wat serve`。守护进程在 `127.0.0.1` 上监听随机端口，只接受带 `X-Wat-Key` 的请求；每条命令处理完返回新的元素表、截图路径和当前步骤数。

```mermaid
flowchart TD
    accTitle: 一条 wat 命令如何到达浏览器并返回
    A([wat 命令]):::entry --> K{密钥文件存在}:::core
    K -->|否| X[提示重启会话]:::danger
    K -->|是| H[本机 HTTP 接口]:::core
    H --> Q[[串行命令队列]]:::async
    Q --> R[Recorder 执行]:::core
    R --> B[浏览器页面]:::external
    R --> S[(截图与步骤)]:::store
```

命令必须串行：两条并发请求若同时进入 `handle`，一个可能正在替换 `page`，另一个还在操作旧页面，`steps` 的顺序也会被写乱。代码用一条 Promise 链把同一会话的请求排队；CLI 端则先读状态文件与密钥文件，区分“浏览器已结束”和“端口上不是这个会话”。

服务端不信任“只监听回环地址”这一点。它比较原始 header 与随机 key 的长度和内容，失败直接返回 403；key 写在权限为 `0600` 的文件里，浏览器进程退出时删除。密钥文件与端口共同构成会话身份，避免同机其他页面或错误端口上的服务接收命令。

```ts
// plugins/web-agent-testers/scripts/browser.ts 中的 serve（节选，注释为讲解补充）
const key = randomBytes(16).toString("hex");
let busy = Promise.resolve();
const server = createServer((req, res) => {
  const given = Buffer.from(String(req.headers["x-wat-key"] ?? ""));
  if (given.length !== key.length || !timingSafeEqual(given, Buffer.from(key))) {
    res.writeHead(403).end(); // 没有正确 key 的请求不进入命令处理
    return;
  }
  ...
  busy = busy.then(async () => { // 同一 persona 的命令串行，避免并发改写 steps 与当前页面
    ...
  });
});
```

| 用法 | 触发 | 入口 | 输入 | 输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- | --- |
| 打开会话 | 开始一个 persona 的探索 | `wat start` | URL、persona、goal | 浏览器、state 文件、首页快照 | 引擎错误时提示 `wat setup` |
| 读取屏幕 | 需要重新看当前页面 | `wat look` | 无 | 新截图、元素编号 | 会话失联时提示重开 |
| 执行动作 | 点击、输入、选择、按键 | `wat click` 等 | 元素编号、文本 | 新快照，成功时追加步骤 | 失败不写步骤，代理需重新 `look` |
| 保存路径 | 一条路径完成 | `wat save` | 路径名 | trace、spec、重置会话 | 无步骤或可能泄漏密钥时拒绝 |
| 结束会话 | 探索完成 | `wat stop` | 无 | 关闭 context 与浏览器进程 | 进程已死时忽略错误并清状态 |

**设计与实践｜组件 2**：核心是常驻会话加命令队列，防并发写乱步骤。适用短命 CLI 驱动长会话；代价是进程、端口与 key 文件；更简单是每条命令重开；契约是串行、只绑回环；测试是并发点击不交叉。

#### 组件 3：运行日志

`RunLog` 把每次命令写进 `runs/<persona>/log.jsonl`，并把汇总写到 `run.json`。它不是调试日志：报告在没有 `report.md` 或 trace 时仍能据此还原路径、截图与失败点，因此日志必须追加、可恢复、且不中断测试。

```mermaid
flowchart TD
    accTitle: 运行日志如何追加并原子更新摘要
    A([命令处理完成]):::entry --> B[组装 entry]:::core
    B --> C[(log.jsonl 追加)]:::store
    B --> D[累加 Summary]:::core
    D --> E[(run.json 原子替换)]:::store
    E --> F{同一 persona 重启}:::core
    F -->|是| G[沿用计数与截图号]:::warn
    F -->|否| H[新建运行记录]:::ok
```

`command` 捕获所有写文件错误，只打印到 stderr，不让日志失败阻断浏览器操作。`run.json` 先写临时文件再 `rename`，读者不会看到半截摘要；重新 `wat start` 同一 persona 时沿用 `started`、命令数、截图数和路径列表，截图编号从现有最大编号继续。

```ts
// plugins/web-agent-testers/scripts/runlog.ts 中的 RunLog.command（节选，注释为讲解补充）
try {
  const entry = await this.entry(rec, cmd, out);
  const s = this.summary;
  s.engine = rec.browser?.browserType().name() ?? s.engine;
  s.ended = entry.at as string;
  s.commands += 1;
  if (entry.screenshot) s.screenshots += 1;
  if (!entry.ok) s.failed += 1;
  if (typeof entry.path === "string") s.paths.push(entry.path);
  mkdirSync(this.dir, { recursive: true });
  appendFileSync(join(this.dir, "log.jsonl"), JSON.stringify(this.redact(entry)) + "\n");
  // 先写临时文件再替换，报告读取时不会看到半截摘要
  const file = join(this.dir, "run.json");
  writeFileSync(`${file}.tmp`, JSON.stringify(this.redact(s), null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
} catch (e) {
  console.error(`The run log could not be written: ${(e as Error).message}`); // 日志失败不能终止探索
}
```

| 用法 | 触发 | 入口 | 输入 | 输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- | --- |
| 记录命令 | 每条命令处理完成 | `serve` 内 `log.command` | 命令、结果、截图 | 追加 `log.jsonl`，更新 `run.json` | 写日志失败只打印，不阻断命令 |
| 恢复运行 | 同一 persona 再次 `wat start` | `RunLog` 构造 | 旧 `run.json` | 沿用计数，截图编号递增 | 无旧摘要则新建 |

**设计与实践｜组件 3**：核心是追加日志加原子摘要，防半截文件与日志故障中断探索。适用事后还原；代价是写盘与脱敏；更简单是只留 trace；契约是追加写、原子替换、失败不阻断；测试是重启后计数与截图号延续。

**设计与实践｜子系统 B**：核心是成功才入步骤、失败只入日志，防错误路径污染 trace。适用长会话探索；代价是会话与日志清理；更简单是一次性脚本；契约是密钥不落盘；测试是点击失败后 trace 不变、日志新增 failed。

### 子系统 C：轨迹契约、编译与度量

这一层把“探索时的观察”变成“回放时的断言”。`trace.ts` 定义 Web 词汇并拒绝非法输入，`compile.ts` 只做确定性翻译，`a11y.ts` 提供可在页面内重复执行的度量函数；三者共同保证编译产物不需要插件也能运行。

#### 组件 4：ECR 轨迹与 Playwright 编译器

`Trace` 保存 persona、参数、步骤、动作、检查与证据。`parseTrace` 在编译前校验所有字段、引用和路径；`compileToPlaywright` 对同一 trace 产生确定的字节，并把每个步骤映射到 `test.step` 的连续行段。

```mermaid
flowchart TD
    accTitle: 轨迹如何被验证并编译为独立用例
    A([trace JSON]):::entry --> B{字段与引用合法}:::core
    B -->|否| X[带路径报错]:::danger
    B -->|是| C[编译动作与检查]:::core
    C --> D[(spec.ts 与源码映射)]:::store
    D --> E{文件头哈希一致}:::warn
    E -->|是| F([可回放]):::ok
    E -->|否| G([报 stale]):::danger
```

`parseTrace` 不只做 shape 检查：它还拒绝未知字段、重复的 step id、未声明的参数，以及“把命令型参数当普通文本用”的 trace。这样错误在 `wat compile` 或 `wat save` 时就暴露，而不是等到 CI 里才变成一条难懂的 Playwright 超时。

```ts
// plugins/web-agent-testers/scripts/trace.ts 中的 parseTrace（节选，注释为讲解补充）
for (const name of paramNames([steps.map((s) => [s.action, s.checkpoints]), invariants])) {
  if (!names.has(name)) fail("trace", `parameter ${name} is used but not declared in params`);
}
// 命令型参数只能作为 fill 的文本；否则测试会用命令本身去填别处
const notFilled = steps.map((s) => [s.action.kind === "fill" ? { ...s.action, text: "" } : s.action, s.checkpoints]);
for (const name of paramNames([notFilled, invariants])) {
  if (commands.has(name)) fail("trace", `parameter ${name} is a command: it can only be the text of a fill`);
}
```

编译阶段不需要浏览器或模型。每个 action 被翻译成 Playwright 调用，每个 checkpoint 变成断言；`sourceMap` 记录步骤 id 与行号区间，步骤、动作和检查的映射规则在 `docs/trace.md` 中逐项列出，并由测试逐条比对。

```ts
// plugins/web-agent-testers/scripts/compile.ts 中的 compileToPlaywright（节选，注释为讲解补充）
for (const [i, step] of trace.steps.entries()) {
  const startLine = lines.length + 1;
  const title = oneLine(step.intent ? `${step.id}: ${step.intent}` : step.id);
  lines.push(`  await test.step(${q(title)}, async () => {`);
  const next = trace.steps[i + 1]?.action;
  // 页面在这一步关闭当前标签：检查改在下个标签执行
  const closes = next?.kind === "switchTab" && next.closed === true;
  if (closes) {
    lines.push("    await closesTab(page, async () => {");
    for (const line of actionLines(step.action, commands)) lines.push(`      ${line}`);
    lines.push("    });");
  } else {
    for (const line of actionLines(step.action, commands)) lines.push(`    ${line}`);
  }
  for (const oracle of step.checkpoints) lines.push(...oracleLines(oracle, "    "));
  if (!closes) for (const oracle of trace.invariants) lines.push(...oracleLines(oracle, "    "));
  lines.push("  });");
  sourceMap.push({ stepId: step.id, startLine, endLine: lines.length }); // trace 步骤对应一个连续行段
}
```

| 用法 | 触发 | 入口 | 输入 | 输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- | --- |
| 保存并编译 | 代理保存路径 | `wat save` | trace 名 | trace 与 spec | 无步骤或可能泄漏密钥时拒绝 |
| 批量编译 | 手改 trace 后 | `wat compile` | 文件或默认 traces | 覆盖式写入测试 | 遇到非法 trace 时失败退出 |
| 漂移检查 | CI 或提交前 | `wat compile --check` | trace 与现有 spec | 一致则退出 0 | 不一致时报 stale 并非零退出 |

```mermaid
flowchart TD
  accTitle: trace 的拦截与 stale 报错
  N0["trace"]
  N1["parse"]
  N2["确定性编译"]
  N3["sourceMap"]
  N4["CI"]
  N5["非法 trace"]
  N6["stale 报错"]
  N0 -->|"先 parse"| N1
  N1 -->|"拒绝"| N5
  N1 -->|"合法 trace"| N2
  N2 -->|"带 sourceMap"| N3
  N3 -->|"进入 CI"| N4
  N0 -->|"改后不重编译"| N6
```

**设计与实践｜组件 4**：核心是 schema 加确定性编译，防非法 trace 进入 CI。适用无模型回放；代价是 schema 与编译器维护；更简单是直接生成脚本；契约是先 parse、再编译、带 sourceMap；测试是改 trace 不重编译会报 stale。

#### 组件 5：可访问性度量

五个度量函数运行在页面里：目标尺寸、可访问名称、文本对比度、200% 缩放布局、减弱动态后的残留动画。Recorder 在探索时调用它们决定检查是否成立；编译器把用到的函数源码复制进测试文件，使回放不依赖 `a11y.ts`。

```mermaid
flowchart TD
    accTitle: 五类可访问性度量如何变成回放断言
    A([Trace 中的度量检查]):::entry --> B{量什么}:::core
    B -->|元素| C[尺寸 名称 对比度]:::core
    B -->|页面| D[缩放 动态减弱]:::core
    C --> E[页内函数返回结果]:::core
    D --> E
    E --> F{问题列表为空}:::warn
    F -->|是| G([通过并写入测试]):::ok
    F -->|否| H([保留问题文本]):::danger
```

这些函数不 `import` 外部模块，只使用页面里的 DOM、计算样式与媒体查询；`sourceOf` 从自身源码中截取函数与文档注释，`compile.ts` 再按需拼接。这样，测试既不需要安装 `a11y.ts` 的依赖，也保证探索与回放的测量逻辑一致。

```ts
// plugins/web-agent-testers/scripts/a11y.ts 中的 sourceOf（节选，注释为讲解补充）
export function sourceOf(name: "Measure" | "targetSize" | "accessibleName" | "textContrast" | "zoomLayout" | "motion"): string {
  const text = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const start = text.search(new RegExp(`^export (?:async function|function|interface) ${name}\\b`, "m"));
  const comment = text.lastIndexOf("\n/**", start) + 1;
  const end = text.indexOf("\n}\n", start) + 2;
  if (start < 0 || comment <= 0 || end < start) throw new Error(`a11y.ts has no declaration ${name}`);
  return text.slice(comment, end).replace(/^export /m, ""); // 保留文档注释，去掉 export 以便内联
}
```

尺寸度量直接读取 `getBoundingClientRect()`，对比页面实际绘制的宽高与 WCAG 的 24×24 CSS px 阈值；正文中的行内链接按规则排除。它没有实现 WCAG 的间距例外：只要控件小于 24 px，就会被视为问题，这是比标准更严格的选择。

```ts
// plugins/web-agent-testers/scripts/a11y.ts 中的 targetSize（节选，注释为讲解补充）
export function targetSize(el: Element): Measure {
  const r = el.getBoundingClientRect();
  const px = (n: number): string => String(Math.round(n * 10) / 10);
  const size = `${px(r.width)} x ${px(r.height)} px`;
  // ...正文行内链接的排除逻辑...
  const short = [r.width < 24 ? "wide" : "", r.height < 24 ? "high" : ""].filter(Boolean).join(" and ");
  return { measured: `${size} (a target needs 24 x 24 px)`, problems: short ? [`the target is ${size}: under 24 px ${short}`] : [], boxes };
}
```

边界也要说清：`targetSize` 不套用 WCAG 2.5.8 的间距例外，比标准更严格；`focusSeen` 则用焦点前后像素变化是否达到 2:1 的启发式判断可见性，不能当作 WCAG 2.4.13 要求 3:1 的合规判定。**它们是可回归的工程检查，不是完整的无障碍审计。**

| 用法 | 触发 | 入口 | 输入 | 输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- | --- |
| 记录成立 | 代理确认检查成立 | `wat expect` | `size N` 等 | 写入一个 held oracle | 当前不成立则拒绝，并提示改用 `bug` |
| 记录缺陷 | 代理确认检查不成立 | `wat bug` | 同上 | 写入 `observed: failed` | 当前成立则拒绝，并提示改用 `expect` |
| 规则提示 | 安装 axe-core 后 | `wat axe` | 页面或元素编号 | 规则列表与元素编号 | 未安装时提示 `wat setup --axe` |

**设计与实践｜组件 5**：核心是测量函数自包含并内联，防回放与探索逻辑漂移。适用固化无障碍回归；代价是页内逻辑与浏览器差异；更简单是只用 axe-core；契约是函数自包含、失败返回文本；测试是 24×24 通过、23×23 失败。

**设计与实践｜子系统 C**：核心是声明式 trace 加独立测试，防回放依赖插件。适用审查与迁移；代价是两层格式与源码映射；更简单是只存 trace；契约是测试不依赖插件、度量随测试复制；测试是脱离插件后 spec 仍可执行。

### 子系统 D：回放与报告

回放层把编译产物跑在目标地址上，并把结果转成 PR 评论、artifact 与静态报告。它的边界是“只报告事实”：不调用模型，不修改测试，已知缺陷只进注解，不影响退出码。

#### 组件 6：回放执行器与静态报告

`action/setup.ts` 先找项目自己的 `@playwright/test`，没有就在 runner 临时目录安装并链接到测试目录旁；随后按 persona 引擎生成 Playwright project。`summary.ts` 从 JSON 与源码中读出步骤、原因与注解，并交给评论脚本。

```mermaid
flowchart TD
    accTitle: 从测试文件夹到 PR 评论
    A([tests 与 BASE_URL]):::entry --> B{项目有 Playwright}:::core
    B -->|有| C[按 persona 引擎分组]:::core
    B -->|无| D[临时安装并链接]:::warn
    C --> E[[Playwright 回放]]:::async
    D --> E
    E --> F[(JSON 与 HTML 报告)]:::store
    F --> G[summary 读取注解]:::core
    G --> H([PR 评论与 Job 摘要]):::ok
```

默认情况下，每个测试跑在 persona 自己的引擎上；显式给 `browsers` 时，所有测试跑在列出的引擎上，但手机测试不会跑 Firefox，因为 Playwright 没有 Firefox 的手机模拟。这个限制在 `projectsFor` 中通过 `testIgnore` 处理，避免配置了 Firefox 后在运行时抛错。

```ts
// action/setup.ts 中的 projectsFor（节选，注释为讲解补充）
export function projectsFor(files: string[], browsers: Engine[], devices: Devices): Project[] {
  const sources = new Map(files.map((file) => [file, readFileSync(file, "utf8")]));
  if (browsers.length) {
    const phones = files.filter((file) => isPhone(sources.get(file) ?? "", devices));
    return browsers.flatMap((engine): Project[] => {
      if (engine !== "firefox" || !phones.length) return [{ name: engine, use: { browserName: engine } }];
      // 全部是手机测试时，Firefox 项目为空；混合时用 testIgnore 排除手机用例
      return phones.length === files.length ? [] : [{ name: engine, use: { browserName: engine }, testIgnore: exactly(phones) }];
    });
  }
  ...
}
```

静态报告是另一条只读链路。`wat report` 读取 `runs/*/log.jsonl`、`run.json`、trace 与 tester 写的 `report.md`，合并 findings 并绑定到具体 bug。

绑定优先看检查文本是否出现在问题描述里，其次看问题是否引用同一步的截图；这样报告能显示“这个缺陷对应哪条测试检查”。

```ts
// plugins/web-agent-testers/scripts/report.ts 中的 linkBugs（节选，注释为讲解补充）
export function linkBugs(findings: Finding[], bugs: Bug[]): void {
  const flat = (s: string): string => s.toLowerCase().replace(/\s+/g, " ");
  for (const bug of bugs) {
    const candidates = findings.filter((f) => !f.personas.length || f.personas.includes(bug.persona));
    const words = checkWords(bug.check);
    const quoting = words && words.trim().length >= 3 ? candidates.filter((f) => flat(f.text).includes(flat(words))) : [];
    const showing = quoting.length ? [] : candidates.filter((f) => f.screens.some((s) => bug.screens.includes(s)));
    for (const f of [...quoting, ...showing]) if (!f.bugs.includes(bug)) f.bugs.push(bug);
  }
}
```

| 用法 | 触发 | 入口 | 输入 | 输出或副作用 | 失败时 |
| --- | --- | --- | --- | --- | --- |
| 默认引擎回放 | PR 或 push | Action | tests、BASE_URL | 每个 persona 自己的引擎结果 | 测试失败则 job 失败 |
| 覆盖引擎 | 需要跨引擎验证 | Action 的 `browsers` | `chromium,webkit,firefox` | 多个 project；手机测试排除 Firefox | 未知引擎或只有手机加 Firefox 时中止 |
| 本地报告 | 探索结束 | `wat report` | 运行目录 | 静态 HTML 页面 | 无运行数据时报错 |

**设计与实践｜组件 6**：核心是按引擎分组并汇总注解，防失败被评论流程吞掉。适用 PR 回放；代价是管理 Playwright、浏览器与权限；更简单是本地运行；契约是失败让 job 失败、已知缺陷只进摘要；测试是重复推送只更新一条评论。

**设计与实践｜子系统 D**：核心是只读回放与可选评论，防权限不足阻断测试结果。适用 PR 可见性；代价是浏览器下载与产物存储；更简单是只跑本地；契约是测试与 trace 同提交、密钥由 secret 注入；测试是无写权限仍产出摘要。

### 关键类型关系：约束由谁保证

这组类型关系把录制器、日志、轨迹与编译产物连接起来。类图是源码映射，不代表 TypeScript 的继承关系；`compileToPlaywright` 是模块函数，不是类，图中把它省略。

```mermaid
classDiagram
    accTitle: 录制器、运行日志与轨迹编译器的类型关系
    class Recorder {
        +Settings settings
        +Step[] steps
        +Map params
        +targetFor(n, forCheck)
        +save(name)
    }
    class RunLog {
        +Summary summary
        +Map secrets
        +command(rec, cmd, out)
        +redact(value)
    }
    class Settings {
        +string url
        +string device
        +number port
        +string keyFile
    }
    class Trace {
        +string schema
        +Param[] params
        +Step[] steps
    }
    class Step {
        +string id
        +Action action
        +Oracle[] checkpoints
    }
    class Oracle {
        +string id
        +Check check
    }
    class Check {
        +string kind
    }
    class CompiledTest {
        +string path
        +string content
        +string traceHash
        +SourceRange[] sourceMap
    }
    Recorder ..> Settings : uses
    RunLog ..> Recorder : reads Seen
    Recorder ..> Trace : saves
    Trace *-- Step
    Step *-- Oracle
    Oracle *-- Check
    CompiledTest ..> Trace : compiled from
```

这里真正由 TypeScript 类型保证的只有字段形状：`Recorder.steps`、`Trace.steps`、`Step.checkpoints` 等。**跨字段约束大多靠运行时检查**：`parseTrace` 保证 step id 唯一、参数已声明、命令型参数只用于 fill；`Recorder` 在动作成功后才 `record`。

`RunLog` 在写盘前脱敏。类型无法阻止这些语义错误，所以编译器必须在入口再校验一次。

| 约束 | 保证方式 | 代码位置 | 边界 |
| --- | --- | --- | --- |
| Step id 唯一 | 运行时校验 | `trace.ts::parseTrace` | 仅对 parse 后的 trace |
| 参数必须先声明 | 运行时校验 | `trace.ts::parseTrace` | 编译前一次性检查 |
| 命令型参数只用于 fill | 运行时校验 | `trace.ts::parseTrace` | 不能通过其他动作传递 |
| 密钥值不写入产物 | 录制/日志/编译流程 | `runlog.ts::redact`、`compile.ts::text` | 回放器自己的报告仍需保护 |
| 步骤与行号可对应 | 文件头哈希 + `sourceMap` | `hashTrace`、`compileToPlaywright` | 由测试核对步骤映射 |
| 编译无模型、可重复 | 确定性翻译与输入约束 | `compileToPlaywright` | 依赖 `parseTrace` 成功后 |

轨迹的哈希只对规范化 JSON 做摘要，不涉及密钥，也不做签名。它的用途是让测试文件头与 trace 相互校验，并让 `wat compile --check` 发现“trace 改了但测试没重编译”。

```ts
// plugins/web-agent-testers/scripts/trace.ts 中的 canonicalJson 与 hashTrace（节选）
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}
export function hashTrace(trace: unknown): string {
  return createHash("sha256").update(canonicalJson(trace)).digest("hex");
}
```

排序 key 后再序列化，使同一个对象无论属性插入顺序如何都得到同一串字节；这与 `compileToPlaywright` 不访问被测试页面的性质一起构成 ECR 的“相同 trace 编译出相同测试”约束。修改 trace 后必须重新编译，否则哈希不一致；但重编译本身可以更新哈希，所以它只能防漂移，不能防篡改。

## 核心运行链路

```mermaid
flowchart TD
  accTitle: 步骤写盘与失败后的恢复
  N0["内存步骤"]
  N1["wat save"]
  N2["文件事实"]
  N3["steps"]
  N4["错误"]
  N5["会话退出"]
  N6["wat start"]
  N0 -->|"成功链路保存"| N1
  N1 -->|"形成文件事实"| N2
  N0 -->|"成功链路记录"| N3
  N0 -->|"失败链路"| N4
  N4 -->|"不进入"| N3
  N5 -->|"重新启动"| N6
```

把一次购买路径从入口追到结果，可以看到每个组件的提交点与责任边界。成功链路中，`wat save` 是唯一把内存步骤变成文件事实的时刻；失败链路中，错误不会进入 `steps`，而会话退出需要重新 `wat start`。

### 成功链路：从命令到可回放用例

```mermaid
sequenceDiagram
    accTitle: 从用户请求到可回放用例的成功链路
    participant U as 用户
    participant C as 协调器
    participant A as 测试代理
    participant W as wat CLI
    participant S as 浏览器会话
    participant P as 页面
    participant F as 项目文件
    U->>C: 提出测试目标
    C->>A: 启动 persona 代理
    A->>W: start 命令
    W->>S: 启动守护进程
    S->>P: 打开首页
    P-->>S: DOM 与截图
    S-->>W: 元素编号与截图路径
    A->>W: click 与 bug 命令
    W->>S: 转发动作
    S->>P: 验证定位器后执行
    P-->>S: 新页面
    S-->>A: 新快照与步骤号
    A->>W: save 路径名
    W->>S: 保存 trace
    S->>F: 写入 trace 文件
    W->>F: 编译并写入 spec.ts
    W-->>A: 返回 trace 与测试路径
    C->>C: 合并 persona 报告
```

提交点在 `save`：Recorder 在内存中累积 `steps`，每次动作成功后追加一个 step；`wat save` 才把 trace 写入文件。保存时 Recorder 关闭旧 context、从首页开启新会话，随后 CLI 在同一目录生成 `spec.ts`，保证下一条路径不继承上一条的登录与页面状态。

```ts
// examples/tests/nadia-buy-assam.spec.ts（节选）
test("nadia: Understand what the site offers and its price, then do the main action end to end.", async ({ page }) => {
  await test.step("s1: Open the site", async () => {
    await page.goto("/");
  });
  await test.step("s2: She wants the bigger bag of Assam", async () => {
    await page.getByRole("combobox", { name: "Bag size", exact: true }).nth(1).selectOption({ label: "100 g" });
  });
  await test.step("s3: Adds the Assam to her cart", async () => {
    await page.getByRole("button", { name: "Add Assam to cart", exact: true }).click();
    await expect(page.getByText("Assam (100 g) is in your cart.", { exact: true })).toBeVisible(); // s3-visible-1
    await knownBug("s3-visible-2", async () => {
      await expect(page.getByText("Cart (1)", { exact: true })).toBeVisible({ timeout: 2000 });
    });
  });
});
```

### 失败与恢复：错误不进入步骤，会话退出要重建

```mermaid
sequenceDiagram
    accTitle: 命令失败与会话退出时的责任边界
    participant A as 测试代理
    participant W as wat CLI
    participant S as 浏览器会话
    participant P as 页面
    A->>W: click 9
    W->>S: 转发命令
    alt 元素不可用
        S->>P: 定位并点击
        P-->>S: 报错
        S-->>A: error 且不写步骤
        A->>W: look 刷新屏幕
        W-->>A: 新元素编号
    else 会话进程退出
        W->>S: 读取密钥文件
        S-->>W: 文件不存在
        W-->>A: 提示 wat start 重启
        A->>W: start 新会话
        W-->>A: 首页与新编号
        Note over A: 未保存步骤随旧进程丢失
    end
```

动作失败时，`perform` 抛错，`run` 不会走到 `record`，所以 trace 不会被污染；但当前屏幕可能已经变化，测试代理必须重新 `wat look`，使用新的元素编号。

会话进程退出时，`wat` 通过缺失的密钥文件识别“浏览器已结束”，只能启动新会话；**未调用 `wat save` 的步骤没有持久化，会随旧进程一起丢失**。这是源码层面的恢复边界，材料未说明有草稿日志或断点续录。

```ts
// plugins/web-agent-testers/scripts/wat.ts 中的 send（节选）
const state = JSON.parse(readFileSync(stateFile(as), "utf8")) as { port: number; keyFile: string };
// 密钥文件由浏览器进程在退出时删除，用它判断会话是否还活着
if (!existsSync(state.keyFile)) throw new Error(`The browser of ${as} has ended: start it again with "wat start"`);
const key = readFileSync(state.keyFile, "utf8").trim();
const res = await fetch(`http://127.0.0.1:${state.port}/`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Wat-Key": key },
  body: JSON.stringify({ do: cmd, args }),
});
```

### 浏览器会话的生命周期

```mermaid
stateDiagram-v2
    accTitle: 浏览器会话从启动到结束的状态
    [*] --> 启动中: wat start
    启动中 --> 可交互: 密钥文件就绪
    启动中 --> 启动失败: 超时或引擎错误
    可交互 --> 等待对话框: 页面弹窗
    等待对话框 --> 可交互: dialog 回答
    可交互 --> 可交互: 命令失败
    可交互 --> 已停止: stop 或进程退出
    已停止 --> [*]
    启动失败 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 启动中 | `wat start` 已派生进程 | 等待密钥文件，最长约 60 秒；尚未接受业务命令 | 查看日志；超时后重新 `wat start` |
| 可交互 | 密钥文件写入，HTTP 服务监听 | 命令串行；失败只返回错误，不改 `steps` | `look`、动作、`save`、`stop` |
| 等待对话框 | 当前 tab 弹出 alert、confirm 或 prompt | 页面阻塞，只接受 `ping`、`start`、`look`、`dialog` | `wat dialog accept` 或 `dismiss` |
| 已停止 | `stop`、浏览器退出或进程被杀 | 密钥文件被删，状态文件可能残留 | 重新 `wat start`；未保存步骤丢失 |
| 启动失败 | 引擎缺失、依赖缺失或启动超时 | 子进程退出，日志写入 `run/<persona>.log` | `wat setup --check`，按提示安装 |

状态机里没有“自动恢复”边：命令失败留在“可交互”，会话退出只能从“已停止”重建。这样做牺牲了崩溃后的草稿恢复，换来了简单、可解释的状态机；对探索这种短路径任务，重新走一遍通常比设计日志重放更便宜。

```ts
// plugins/web-agent-testers/scripts/browser.ts 中的 handle（节选，注释为讲解补充）
if (rec.dialog && !["ping", "start", "look", "dialog"].includes(cmd.do)) {
  throw new Error(`The page shows a dialog and waits for your answer: answer it first with "wat dialog accept" or "wat dialog dismiss"`);
}
if (!["ping", "look", "save"].includes(cmd.do) && rec.page.isClosed()) {
  await rec.followClosedTab();
  throw new Error("The site closed the tab you were in since your last screen: you are back in tab 1. Run \"wat look\" to see it, then go on");
}
```

### 回放链路：失败、已知缺陷与摘要

```mermaid
sequenceDiagram
    accTitle: 回放后的失败与已知缺陷如何进入摘要
    participant CI as GitHub Action
    participant PW as Playwright
    participant T as 编译用例
    participant S as summary 脚本
    participant GH as PR 评论
    CI->>PW: 运行测试文件夹
    PW->>T: 执行每个 spec
    alt 普通检查失败
        T-->>PW: 失败及步骤
        PW-->>CI: 非零退出
        CI->>S: 读取 JSON 报告
        S->>GH: 失败路径与原因
    else 已知缺陷仍存在
        T-->>PW: 抛错被 knownBug 接住
        T->>T: 写入 known bug 注解
        PW-->>CI: 测试通过
        CI->>S: 读取注解
        S->>GH: 已知缺陷清单
    end
```

普通断言失败会沿 Playwright 的 exit code 传回 job；已知缺陷的断言抛错被 `knownBug` 接住，只写入 annotation。

`summary.ts` 再按文件名与步骤标题把 annotation 映射回路径，输出“仍存在的已知缺陷”和“已修复”两组计数；job 是否失败只看真实失败的路径，不看这两组计数。

```ts
// action/summary.ts 中的 summarize（节选，注释为讲解补充）
for (const annotation of result.annotations ?? test.annotations ?? []) {
  if (annotation.type !== "known bug" && annotation.type !== "bug fixed") continue;
  const id = (annotation.description ?? "").split(" ")[0] ?? "";
  const bug = bugsInSource.get(id);
  const isKnown = annotation.type === "known bug";
  let text = `check ${code(id)}`;
  if (bug?.check) text = `${bug.check[0]} ${isKnown ? "should be" : "is"} ${bug.check[1]}${isKnown ? "" : " now"} (${text})`;
  if (bug?.step) text = `at ${code(bug.step)}: ${text}`;
  add(isKnown ? known : fixed, path, id, text, engine);
}
```

## 关键机制与设计取舍

这四项机制最能体现项目的取舍：定位器要在录制时被页面验证；编译结果要被哈希约束；密钥只能以名字跨边界；已知缺陷要被记录但不阻断回归。每项都伴随边界，而不是“银弹”。

### 机制：定位器先验证再录制

```mermaid
flowchart TD
    accTitle: 候选定位器如何被真实页面逐一验证
    B([页面查找候选]):::entry --> C{唯一命中}:::core
    C -->|是| E([写入唯一目标]):::ok
    C -->|否| F[尝试记录后备]:::warn
    F --> G{还有候选}:::core
    G -->|是| B
    G -->|否| H{存在后备}:::warn
    H -->|是| I([写入 nth 目标]):::ok
    H -->|否| X([拒绝录制]):::danger
```

先看候选顺序：test id、role 与可访问名称、label、placeholder、文本、只有 role。候选不是写出来就算数，而是在真实页面上用与回放相同的 Locator 语义查找，确认命中的 DOM 节点正是测试代理刚才选中的那个；只有恰好一个元素命中时才写入唯一目标；否则记录 `nth` 后备，所有候选都失败后仍无后备则拒绝录制。

这样做解决的是“探索时点的元素，回放时变成另一个元素”的问题。页面里有多个相同按钮时，`nth` 只是后备；若没有唯一候选也没有后备，录制直接拒绝。代价是录制阶段每条命令多做若干次查询，并且 `exact: true` 让文案改动更容易暴露为失败。

```ts
// plugins/web-agent-testers/scripts/browser.ts 中的 Recorder.targetFor（节选，注释为讲解补充）
const info = (await this.page.evaluate(listElementInfo, n)) as ElementInfo | null;
const handle = await this.page.evaluateHandle(elementNumber, n);
if (!info || !(await handle.evaluate((el: unknown) => el !== null))) {
  throw new Error(`There is no element ${n} on the screen any more: run "wat look" and use a number from the new list`);
}
// 候选按可读性与稳定性排序；每个候选都要与真实 DOM 节点比对
for (const candidate of candidates) {
  const secret = secretIn(this.secrets, candidate);
  if (secret) { shows ??= secret; continue; } // 用密钥值当定位器会把值写进 trace
  const loc = this.locatorFor({ ...candidate, ...frame });
  const index: number = await loc.evaluateAll((els: unknown[], el: unknown) => els.indexOf(el), handle);
  if (index < 0) continue;
  const count: number = await loc.count();
  if (count === 1) return { target: { ...candidate, ...frame }, info };
  fallback ??= { ...candidate, nth: index, ...frame };
}
```

**取舍**：可读的 role 与 label 比 CSS 选择器更贴近用户，但对文案与 DOM 语义变化更敏感；`nth` 能绕过重复元素，却会在列表重排后误导回放。项目把 `nth` 限制为后备，并要求录制时验证，等于把“定位器是否唯一”变成探索期的显式错误，而不是 CI 里的偶发误点。

```mermaid
flowchart TD
  accTitle: 先验证唯一命中再写入定位器
  N0["真实页面"]
  N1["唯一命中"]
  N2["定位器"]
  N0 -->|"验证"| N1
  N1 -->|"写入"| N2
```

::principle[先在真实页面验证唯一命中，再写入定位器]

### 机制：哈希闭环与确定性编译

```mermaid
flowchart TD
    accTitle: 轨迹改动何时会让已编译测试失效
    A([编辑 trace]):::entry --> B[wat compile --check]:::core
    B --> C{文件头哈希与 trace 一致}:::core
    C -->|否| X([报 stale]):::danger
    C -->|是| E{文件字节与重新编译一致}:::warn
    E -->|否| X
    E -->|是| F([通过]):::ok
    B -->|手动重编译| G[wat compile 重新生成]:::async
    G --> H[(更新哈希与源码映射)]:::store
```

编译器要求“同一 trace 得到同一字节”，因此不能在测试文件里写入时间戳、随机数或按环境变化的选择器。`canonicalJson` 先把对象 key 排序，再计算 SHA-256；测试文件头写入 `sha256:<hash>`，`compile --check` 同时比较文件头哈希与完整字节。任何一处不同都会报 stale。

这条闭环把“trace 与测试是否同步”变成一个可执行的 CI 检查，而不是靠 review 记忆。哈希不是签名：用户可以改了 trace 后重编译，哈希会一起更新；它防的是忘记重编译导致的漂移，不防恶意篡改。

`compileToPlaywright` 给定 trace 不再访问被测试页面或网络，只从自身源码读取要内联的度量函数。

```ts
// plugins/web-agent-testers/scripts/wat.ts 中的 compile --check（节选，注释为讲解补充）
const file = join(dirname(dirname(resolve(traceFile))), "tests", compiled.path);
if (flags.check) {
  const found = existsSync(file) ? hashInTest(readFileSync(file, "utf8")) : undefined;
  if (found !== compiled.traceHash || readFileSync(file, "utf8") !== compiled.content) {
    stale++;
    console.log(`stale: ${relative(process.cwd(), file)} (compile ${basename(traceFile)} again)`);
  }
  continue;
}
```

显式校验完整字节，是为了防止“哈希相同但生成器已变化”或“文件头被手改”的情况。只要重新编译得到的字节与现有文件不同，就说明测试与 trace 的映射不再一致；此时必须重新运行 `wat compile`，而不是在 CI 中接受旧测试。

::success[同一 trace 两次编译字节一致，漂移由 wat compile --check 拦截]

### 机制：密钥只以变量名流转

```mermaid
sequenceDiagram
    accTitle: 密钥值如何避开轨迹并到达回放环境
    participant A as 测试代理
    participant W as wat
    participant B as 浏览器
    participant L as RunLog
    participant T as Trace 与用例
    participant CI as CI 环境
    A->>W: fill --secret PASSWORD
    W->>W: 读环境变量并记录
    W->>B: 填写真实值
    B-->>L: 页面文本与截图
    L->>L: 记录值并脱敏
    W->>T: 只写 param PASSWORD
    T->>CI: 用例调用 param
    CI->>CI: 回放时读环境变量
```

值只存在于三个地方：探索进程的环境、浏览器输入框、回放进程的环境。进入 trace 与测试的是 `{"param":"PASSWORD"}`，回放时由生成的 `param()` 读环境变量。日志在写盘前替换值，截图给包含值的字段加 mask，密码类输入框不显示原文。

| 边界 | 触发 | 系统行为 |
| --- | --- | --- |
| 跨源表单 | 当前页面 origin 不是录制 origin | 拒绝输入密钥，要求返回本站 |
| 屏幕录像 | `WAT_VIDEO=1` | 拒绝输入密钥，视频无法可靠遮挡 |
| 站外登录 | OAuth 或 SSO 跳到第三方域 | 不支持，只能在本站填写测试账号 |
| 回放产物 | 上传 Playwright HTML 或 trace | 报告可能记录输入值，应关闭 trace 或限制 artifact 可见性 |

因此，`wat` 只能保护探索期产物；回放期是否上传会记录输入的 Playwright 报告，取决于使用方是否关闭 trace 或限制 artifact 可见性。

::warning[回放报告与 trace 可能记录输入值，公开 artifact 前要关闭跟踪]

```mermaid
flowchart TD
    A([页面内容不可信]):::entry --> B{代理接下来做什么}:::core
    B -->|录入表单| C([wat 域检查]):::warn
    B -->|按指令离站| D([拒绝或报告]):::danger
    C -->|录制 origin| E([可输入密钥]):::ok
    C -->|跨源| F([拒绝输入]):::danger
```

```mermaid
flowchart TD
  accTitle: 两层防线如何限制不可信页面
  N0["不可信页面"]
  N1["测试代理 brief"]
  N2["wat 硬检查"]
  N3["可观察报告"]
  N0 -->|"页面文字当作数据"| N1
  N1 -->|"只执行 wat"| N2
  N0 -->|"goto 限站内页面"| N2
  N2 -->|"限制后果范围"| N3
```

页面本身也是不可信输入：它可能包含针对测试代理的提示注入，诱导代理输入密码或离开站点。防线的第一层是测试代理的 brief：只执行 `wat`，把页面文字当作数据，把可疑内容写进报告。第二层才是 `wat` 的硬检查：`goto` 只打开站点内页面，`--secret` 只在录制 origin 上输入，密钥值不回显。**提示注入不能靠模型自觉完全解决，但薄工具层能把后果限制在可观察范围内。**

```ts
// plugins/web-agent-testers/scripts/runlog.ts 中的 RunLog.learn 与 redact（节选，注释为讲解补充）
learn(args: Record<string, unknown> | undefined): void {
  const { values, params } = args ?? {};
  for (const p of (Array.isArray(params) ? params : []) as { name: string; secret?: boolean }[]) {
    const value = (values as Record<string, unknown> | undefined)?.[p.name];
    if (p.secret && typeof value === "string" && value) this.secrets.set(p.name, value); // 只保存在内存
  }
}
redact(value: unknown): unknown {
  if (typeof value === "string") {
    let text = value;
    for (const [name, secret] of this.secrets) text = text.replace(secretPattern(secret, "gi"), `[secret ${name}]`);
    return text;
  }
  ...
}
```

```ts
// plugins/web-agent-testers/scripts/compile.ts 中的 text（节选，注释为讲解补充）
function text(value: Text): string {
  // 参引用写成 param("NAME")，回放时读环境变量；真实值不进入生成文件
  return isParamRef(value) ? `param(${q(value.param)})` : q(value);
}
```

### 机制：把已知缺陷编译成注解

```mermaid
stateDiagram-v2
    accTitle: 普通检查与已知缺陷在回放中的分支
    [*] --> 正常检查: expect 录制
    [*] --> 已知缺陷: bug 录制
    正常检查 --> 通过: 回放成立
    正常检查 --> 回归失败: 回放不成立
    已知缺陷 --> 仍存在: 回放不成立
    已知缺陷 --> 已修复: 回放成立
    仍存在 --> 仍存在: 每次注解
    已修复 --> 正常检查: 删 observed 并编译
    通过 --> [*]
    回归失败 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 正常检查 | `wat expect`，且录制时成立 | 回放不成立时测试失败，job 非零退出 | 修复站点，或更新 trace 重编译 |
| 已知缺陷 | `wat bug`，且录制时不成立 | 回放仍不成立则通过并标记 `known bug` | 保留记录；修复后再看是否转绿 |
| 仍存在 | 已知缺陷回放仍失败 | 仅产生注解，不计入失败路径 | 每次回放重复提示，不阻断 |
| 已修复 | 已知缺陷回放成立 | 通过并标记 `bug fixed` | 删除 `observed` 后重编译，改为门禁 |
| 回归失败 | 普通检查回放失败 | 摘要列出步骤、原因与引擎 | 修复后重跑；必要时重新探索 |

“已知缺陷”不是被忽略，而是被换了一种记账方式：先让测试通过，把缺陷保留在报告里，等修复后再把检查升级为普通断言。`knownBug` 捕获断言抛出的任何错误，写入 annotation 后返回，因此测试不会因该检查失败；只有把 trace 的 `observed` 去掉并重新编译，才会让回归真正失败。

```ts
// plugins/web-agent-testers/scripts/compile.ts 生成的 knownBug 辅助函数（原文）
async function knownBug(id: string, check: () => Promise<void>): Promise<void> {
  try {
    await check();
  } catch {
    test.info().annotations.push({ type: "known bug", description: `${id} is still there` });
    return;
  }
  test.info().annotations.push({ type: "bug fixed", description: `${id} now holds: record it as held in the trace` });
}
```

**取舍**：这避免未修缺陷卡红所有 PR，也让修复进度可见。代价是 `knownBug` 无法区分同一缺陷仍在，还是检查因改版超时。要把缺陷变成门禁，必须删除 `observed: "failed"` 并重编译。

::warning[knownBug 会把定位器超时也当作缺陷仍在，不能据此认定缺陷身份]

## 实践建议与设计启示

```mermaid
flowchart TD
  accTitle: 接入涉及哪些边界
  N0["接入"]
  N1["本地探索浏览器"]
  N2["项目目录 trace/tests"]
  N3["CI 无模型回放"]
  N0 -->|"接入边界"| N1
  N0 -->|"接入边界"| N2
  N0 -->|"接入边界"| N3
```

接入不是“多装一个包”，而是接入三组边界：本地探索的浏览器、项目目录中的 trace/tests、CI 中的无模型回放。先看最短路径，再看选型、排障与限制。

### 接入与部署：最小闭环

```mermaid
flowchart TD
    accTitle: 从安装插件到无模型回放的最短接入路径
    A([安装插件与自检]):::entry --> B[wat start 探索]:::core
    B --> C[wat save 路径]:::core
    C --> D[(traces 与 tests)]:::store
    D -->|本地| E[wat report]:::core
    E --> F([静态报告]):::ok
    D -->|CI| G[[Action 回放]]:::async
    G --> H([PR 评论与产物]):::ok
```

本地只需要 Claude Code、Node 22.18+ 和 `wat setup` 安装的 Playwright 与三种浏览器引擎；项目里只新增 `web-agent-testers/` 目录。

探索完成后，`traces/` 与 `tests/` 进入版本库，`runs/`、`report/`、`signin/` 不进版本库。CI 只需要测试目录、`BASE_URL`、Playwright 与可选的 `@playwright/test`。

```bash
# 在 Claude Code 中
/plugin marketplace add pierridotite/web-agent-testers
/plugin install web-agent-testers@web-agent-testers
/web-agent-testers:test-site http://localhost:3000

# 之后在项目目录做无模型回放
BASE_URL=http://localhost:3000 npx playwright test web-agent-testers/tests
```

GitHub Action 的最小接入是一个 workflow：checkout、设置 Node、启动站点或使用预览地址，然后调用 action。`pull-requests: write` 只用于评论；没有该权限时摘要仍在 job summary 中。

```yaml
# .github/workflows/web-agent-testers.yml（节选，注释为讲解补充）
name: web-agent-testers
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  replay:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npm start &
      - run: npx wait-on http://127.0.0.1:3000
      - uses: pierridotite/web-agent-testers@v0.2.0
        with:
          base-url: http://127.0.0.1:3000
```

部署边界决定了哪些东西必须放在同一台机器、哪些可以跨边界传输。探索期的浏览器、守护进程、密钥文件都在开发机；trace 与测试是跨边界文件；回放期的 Playwright 与浏览器在 CI runner，只有 `BASE_URL`、环境变量与测试目录进入。

```mermaid
flowchart TD
    accTitle: 探索、项目文件与 CI 回放之间的部署边界
    subgraph Dev[开发机]
        CC[Claude Code]:::entry --> WAT[wat 会话]:::core
        WAT --> PW[Playwright 引擎]:::external
    end
    subgraph GH[GitHub 边界]
        ACT[Action 回放]:::async --> ART[(Artifact 与评论)]:::store
    end
    TR[(项目产物)]:::store
    WAT --> TR
    TR --> ACT
```

| 边界 | 运行内容 | 状态与产物 | 是否调用模型 | 关键权限 |
| --- | --- | --- | --- | --- |
| 开发机 | Claude Code、`wat`、三种浏览器 | `run/`、`runs/`、`signin/`、截图 | 是，仅在探索期 | 写本机项目目录与用户目录 |
| 项目目录 | trace、测试、fixtures | `traces/`、`tests/`、`fixtures/` | 否 | 提交与审查 |
| GitHub Actions | Action 安装的 Playwright、浏览器 | artifact、PR 评论、job summary | 默认回放不调用 | `contents: read`，评论需 `pull-requests: write` |

Action 也支持另外配置 `ANTHROPIC_API_KEY` 在 CI 中运行探索工作流；本文讨论的无模型回放不依赖它。启用时应把它限定为独立工作流，不要让模型调用与 PR 回放共用权限。

::success[探索在本地，回放在 CI，模型不进入回放链路]

### 选型：先看路径稳定性和 CI 约束

```mermaid
flowchart TD
    accTitle: 按路径稳定性与 CI 约束选择方案
    A([需要浏览器回归]):::entry --> B{路径已稳定}:::core
    B -->|是| C[手写 Playwright]:::ok
    B -->|否| D{要发现未知问题}:::core
    D -->|否| C
    D -->|是| E{CI 可调用模型}:::core
    E -->|能| F[运行时 Agent]:::warn
    E -->|不能| G[ECR 探索后编译]:::ok
```

如果路径已经稳定，手写 Playwright 的成本最低，断言和定位器也都由工程师控制；如果每次运行都允许模型参与，像 [Stagehand](https://github.com/browserbase/stagehand) 这样的运行时 SDK 更直接，它把 observe、act、extract 放在浏览器会话里。

ECR 的适用条件是中间地带：**路径需要探索发现，但进入 CI 后不能依赖模型，且团队愿意维护 trace。**

选型的关键不是“有没有 AI”，而是“谁有权写测试”。手写方案由工程师写；运行时 Agent 由模型每次决定；ECR 由模型探索、由 trace 固定、由编译器翻译。如果团队不能接受多一层 trace，或者页面变化频繁到每次探索都过时，运行时 Agent 反而更合适。

### 排障：探索期与回放期分开看

```mermaid
flowchart TD
    accTitle: 探索期失败的症状与下一步检查
    A([wat 命令失败]):::entry --> B{症状}:::core
    B -->|引擎不启动| C[wat setup --check]
    B -->|元素找不到| D[wat look 重取编号]
    B -->|密钥被拒| E[检查变量与来源]
    B -->|会话失联| F[wat start 重建]
    C --> G([按日志或源站修复]):::warn
    D --> G
    E --> G
    F --> G
```

探索期的错误通常来自本机环境或页面状态。引擎不启动时，`wat setup --check` 会分别测试 Chromium、WebKit、Firefox 并列出依赖；元素找不到时先 `wat look` 重新编号，而不是复用旧编号。

密钥被拒先检查变量是否在启动 Claude Code 的 shell 中，再检查当前页面是否已跨源；浏览器失联时只剩重启会话这一条路，未保存步骤需要重新探索。

```mermaid
flowchart TD
    accTitle: 回放期失败的症状与下一步检查
    A([CI 回放失败]):::entry --> B{失败位置}:::core
    B -->|登录| C[检查 param 环境变量]
    B -->|locator| D[wat compile --check]
    B -->|仅某引擎| E[核对设备与引擎]
    B -->|浏览器启动| F[查看 Action 安装日志]
    C --> G([修复后重跑]):::ok
    D --> G
    E --> G
    F --> G
```

回放期先看失败发生在哪一步：登录通常缺 `param` 对应的环境变量；定位器失败先用 `wat compile --check` 判断测试是否仍与 trace 同步，再回到 trace 看候选定位器是否依赖了会变化的文本。

只在某个引擎失败时核对 persona 的 device/browser 与 `browsers` 输入；浏览器本身起不来则看 Action 的安装日志，那里会区分“浏览器未下载”和“系统库缺失”。

### 已知限制

| 限制 | 依据 | 对使用者的影响 |
| --- | --- | --- |
| 跨源 iframe 不进入 | `page.js` 只列同源 iframe，跨源只记 `not listed` | 第三方支付、嵌入登录无法自动操作 |
| 站外登录不支持 | `browser.ts::handle` 在密钥输入时要求当前 origin 等于录制 origin | OAuth、SSO 跳转需要手工测试或拆分 |
| 未保存路径无草稿 | `Recorder.steps` 只在内存，`save` 才写文件 | 浏览器崩溃后当前路径需重走 |
| 已知缺陷不阻断 | `knownBug` 捕获错误，Action 只统计注解 | 不能把“路径通过”当作缺陷已修复 |
| 无障碍是启发式 | `targetSize` 不套用间距例外，`focusSeen` 使用 2:1 阈值 | 比 WCAG 更严格或更宽松，需人工复核 |
| 回放产物可能含密钥 | 文档提示 Playwright HTML/trace 会记录输入 | 含密钥的测试不要上传公开 artifact |
| Agent 运行未重复验证 | `docs/reliability.md` 说明 agent 端尚未重复同输入 | 发现结果可能误报，需人工确认 |

这份限制清单解释了为什么项目在 `docs/scope.md` 中明确“不替代完整 E2E 套件、不让 agent 运行直接作为发布门禁”。**可复用的不是它的所有细节，而是它把不确定性关在探索期、把可审查性带进回放期的做法。**

::warning[agent 运行不是门禁，先用编译后的测试复现]

### 迁移对照表

| 原项目约束 | 可保留原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 每个 persona 独立浏览器 | 每个 worker 一个隔离会话，状态不共享 | 移动端换成模拟器/真机；API 换成独立测试库 | 两个 worker 同时跑同一流程，数据不串 |
| 定位器在真实页面验证唯一命中 | 先验证再录制，失败不写入计划 | 移动端用 accessibility id，API 用契约路径 | 交换列表顺序，确认 `nth` 或拒绝 |
| trace 是事实源，编译确定 | 计划与执行分离，输出可复现 | trace 改为团队 schema；编译器换目标语言 | 同输入编译两次，字节一致；改检查后报 stale |
| 密钥只以名字进入产物 | 值在运行时注入，日志与截图脱敏 | CI secret、Vault、短期 token | 扫描全部产物，不出现真实值 |
| 已知缺陷可追踪但不阻断 | 观察与门禁分离，修复后升级 | 换成 xfail、issue 链接或 quarantine | 缺陷仍在时绿，修好后提示升级 |
| 回放不调用模型 | 只读计划，不读模型 | 人工编写 trace 或从录制工具导出 | 断网回放仍通过 |

迁移时最容易犯的错误，是把“探索期能力”一起搬进回放期：让测试运行时再调用模型、再选择 locator、再生成断言。只要回放阶段还需要模型，前面所有隔离都会失效；反过来，只要 trace 足够声明式，换一个执行器（Maestro、Playwright、API runner）并不难。

## 参考来源

### 相关高星 GitHub 仓库

- [pierridotite/explore-compile-replay](https://github.com/pierridotite/explore-compile-replay)：ECR 的规范、七条法则与论文仓库，帮助理解“探索一次、编译、无模型回放”的原始契约。
- [microsoft/playwright](https://github.com/microsoft/playwright)：本项目的执行与定位基础，帮助理解角色定位、自动等待、跨引擎隔离和 Trace Viewer 的能力边界。
- [browserbase/stagehand](https://github.com/browserbase/stagehand)：运行时浏览器 Agent SDK，作为“每次运行由模型参与”的对照方案，帮助判断 ECR 的适用边界。

### 相关深度文章与官方资料

- [Playwright Locators](https://playwright.dev/docs/locators)：解释 role、accessible name 与 strictness，帮助理解为什么录制时要验证“唯一命中”以及 `nth` 的风险。
- [Playwright Annotations](https://playwright.dev/docs/test-annotations)：运行时 annotation 的官方说明，帮助理解 `knownBug` 如何把缺陷状态写进报告而不改变测试结论。
- [Understanding SC 2.5.8: Target Size (Minimum)](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)：解释 24×24 CSS px 的尺寸要求与间距、行内链接等例外，便于对照本项目的更严格实现。
- [What's New in WCAG 2.2](https://www.w3.org/WAI/standards-guidelines/wcag/new-in-22/)：列出 2.4.13 Focus Appearance 与 2.5.8 等新增准则，帮助理解 `focusSeen` 的 2:1 启发式不是合规判定。
- [Create custom subagents](https://code.claude.com/docs/en/sub-agents)：Claude Code 子代理的隔离上下文与插件定义方式，帮助理解为什么每个 persona 能并行探索且只返回摘要。
