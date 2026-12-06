---
slug: kimi-code-version-check
title: Kimi Code 入门里的校验命令在验什么：kimi --version 的作用与边界
summary: 《Kimi Code 入门》在安装步骤后给出的校验命令是 kimi --version。它用一行输出确认三件事：命令已被当前 shell
  找到、可执行文件能真正启动、版本号可读可比对；它不验证登录、配置和运行期能力。本文拆解这条命令的机制、它证明与不证明的边界，以及把它放进日常流程和 CI
  的正确用法。
topics:
  - kimi-code
tags:
  - setup
  - coding-agent
language: zh
status: published
access: free
published_at: 2026-12-05T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos: []
  references: []
  generated_at: 2026-12-05T14:06:48.659Z
---

# Kimi Code 入门里的校验命令在验什么：kimi --version 的作用与边界

## 核心结论

一句话：**`kimi --version` 是安装完成后的"最小可执行性探针"——它确认 `kimi` 这个命令已经被当前 shell 找到、能真正启动起来，并打印出版本号；它证明"装上了、找得到、跑得动"，但不证明"登录好了、配置对了、能干好活"。**

原文把它放在"升级与卸载"一节的开头，写的是"安装完成后，验证可执行文件是否就绪"，随后才给出升级与卸载命令（[开始使用](https://moonshotai.github.io/kimi-code/zh/guides/getting-started.html)）。这句措辞很克制：验证的对象是**可执行文件**，不是整套环境。理解这一点，才能正确使用它的输出，也才不会在它通过之后就默认后面每一步都会顺利。

| 它证明了 | 它没有证明 |
| --- | --- |
| `kimi` 在 `PATH` 中可解析 | 你已经登录，或凭证仍然有效 |
| 命中的文件有可执行权限、架构匹配 | `config.toml` / `tui.toml` 写得对 |
| 启动链路能跑到"打印版本"这一步 | Shell 工具、Git Bash、`rg`/`fd` 等运行期依赖可用 |
| 你拿到一个可记录、可比对的版本字符串 | 网络通、模型可调、任务能跑完 |

## 背景

先交代这篇文章的来源。它出自 Kimi Code CLI 的官方入门文档。这个产品在 2026 年完成了一次大版本换代：从旧版基于 Python/uv 的 kimi-cli，迁移到以 TypeScript 编写、通过 npm 分发、运行在 Node.js 之上的 Kimi Code CLI；旧仓库 [MoonshotAI/kimi-cli](https://github.com/MoonshotAI/kimi-cli) 已在标题上标注归档，并指向新仓库 [MoonshotAI/kimi-code](https://github.com/MoonshotAI/kimi-code)。换代带来的直接变化是安装方式变轻了：官方脚本会下载对应平台的发行版、校验 checksum，并把 `kimi` 放进 `PATH`，不要求预装 Node.js；另一条路是 `npm install -g @moonshot-ai/kimi-code`，此时才需要 Node.js 22.19.0 以上。

文档的编排顺序是：安装 → 换一个新 shell → **校验** → 首次启动（`/login`）→ 第一个对话 → 数据位置 → 升级与卸载。校验命令卡在"装完"和"开始用"之间，是整个流程里唯一的强制停顿点。

这也正是提问者真正关心的地方。当读者问"这篇文章里的校验命令作用是什么"时，字面上是在问一条命令的语义，实际是在问：**我凭什么相信环境已经就绪？** 文档给出的答案只有一行输出，所以有必要把这行输出能承载多少信息、不能承载多少信息讲清楚。

## 深入分析

### 一条命令在机器上实际发生了什么

敲下 `kimi --version` 之后，至少发生四件事。

第一，shell 按 `PATH` 从左到右查找名为 `kimi` 的可执行文件，**命中第一个就停止**。这意味着"能跑"和"跑的是哪一份"是两个问题：如果机器上同时存在旧版、另一个包管理器装的版本、或某个项目本地的 shim，先被找到的那个会静默胜出。

第二，执行入口被拉起。两条安装路径的入口并不相同：npm 包在 registry 里的 `bin` 字段把 `kimi` 映射到 `dist/main.mjs`（[npm registry](https://registry.npmjs.org/@moonshot-ai/kimi-code/latest)），是一个需要 Node.js 的脚本入口；脚本安装拿到的则是原生二进制。这解释了一个常见困惑：同样是"版本能打出来"，npm 安装多了一层 Node 版本约束（`engines` 要求 `>=22.19.0`，与文档一致），而原生安装没有。

第三，命令行解析器识别 `--version`，打印版本号，然后**立即退出**。参考手册对这一项的说明只有五个字："打印版本号并退出"（[kimi 命令](https://moonshotai.github.io/kimi-code/zh/reference/kimi-command.html)）。不进 TUI、不建立会话、不读取登录态——这是它能当"探针"用的根本原因：它检验的是启动链条的最前面一段，而不是整条链。

第四，进程返回退出码。文档只为 `-p` 打印模式单列了退出码（`0` 正常、`1` 参数/鉴权/执行错误、`4` 会话被占用），并没有为 `--version` 单独规定，所以脚本里不要假设它一定返回 `0`，直接判断实际返回值更稳妥。

### 为什么文档强调"换一个新 shell"

这是整条命令里最容易被略过、又最容易造成误判的一句。`PATH` 是进程启动时从父进程继承的环境变量；安装脚本改写的是 shell 的启动配置文件，对**已经开着**的终端窗口没有任何影响。于是同一条命令，在旧窗口里报 `command not found`，在新窗口里正常输出——这不是安装失败，而是校验发生在了一个尚未继承新 `PATH` 的进程里。

换句话说，`kimi --version` 首先校验的不是"文件在不在"，而是"**`PATH` 生效了没有**"。这也解释了为什么"重开一个终端"是安装类问题里命中率最高的解法，以及为什么把这条命令写进自动化脚本时，必须确保脚本运行在能读到新配置的环境里（登录 shell、CI 的环境变量、IDE 内置终端，三者常常不一致）。

### 它校验的三件事

1. **存在与可执行**：命中的文件存在、有执行权限、架构与当前平台匹配。
2. **解析正确**：`PATH` 指向的是你刚装的那一份，而不是旧版本或另一个包管理器留下的同名文件。
3. **启动链路完整**：对原生安装，这接近"开箱即用"；对 npm 安装，还隐含了 Node 版本满足要求。

### 它不校验的四件事

- **鉴权**。`--version` 不碰凭证。登录要靠 TUI 里的 `/login`，或非交互的 `kimi login`；凭证落在 `~/.kimi-code/credentials/` 下（[数据路径](https://moonshotai.github.io/kimi-code/en/configuration/data-locations.html)）。迁移场景尤其要注意：从旧版迁移不会复制 OAuth 凭证，装好了、版本对了，仍然需要重新登录一次。
- **配置合法性**。这是 `kimi doctor` 的职责：它只读地校验 `config.toml` 与 `tui.toml`，不启动 TUI、不修改文件，全部有效或跳过时退出码为 `0`，任一文件缺失或非法则为 `1`。两个命令一个查"能不能启动"，一个查"启动后读的配置对不对"，不要互相替代。
- **运行期能力**。Windows 上首次启动依赖 Git for Windows 提供的 Git Bash，装在自定义位置时还要设置 `KIMI_SHELL_PATH`；首次用到 `Grep` 工具或文件补全会把 `rg`、`fd` 下载到 `~/.kimi-code/bin/`。这些都不在 `--version` 的检查范围内。
- **网络与模型可用性**。能否连上 provider、模型是否可调用，与版本号无关。

补一句严谨性：说它"零副作用"是理想化的说法。按定义它在打印后立即退出，不建立会话；但它是否顺带触发自动更新检查，文档没有说明。更准确的说法是"**几乎无副作用**"，而不是"绝对不写盘"。

### 版本号不只是"有输出"

版本字符串的价值在于它是**可记录、可比较、可粘贴**的状态指纹。三个具体理由：

其一，它是判断"装的是不是最新版"的最低成本证据。npm 上抓取时最新版本为 `2.9.0`；官方脚本安装的又是"最新发行版"，所以版本号是你和发布记录之间唯一的对照点。

其二，版本可能在你不知情时变化。`tui.toml` 里的 `[upgrade].auto_install` 默认开启，更新状态与缓存放在 `~/.kimi-code/updates/`。升级之后复跑一次 `kimi --version`，是最省事的"换版成功"确认。

其三，同名冲突真实存在。旧版 kimi-cli 以 Python/uv 分发、入口命令同样是 `kimi`（这一点是本文依据归档仓库与迁移文档推断的，文档没有逐条对比两者的命令名）；两套数据目录也彼此独立，旧的在 `~/.kimi/`，新的在 `~/.kimi-code/`。当两者并存时，`command -v kimi` 看路径、再看版本号，是区分"现在跑的是哪个产品"的实用手段。

还有一个容易忽略的细节：运行时要求 Node.js `>=22.19.0`，而仓库自身的开发要求是 `>=24.16.0`。用 npm 安装却只盯版本号、不看 Node 版本，是典型的"校验通过、下一步失败"。

### 为什么它被写在"升级与卸载"一节

如果只把这条命令理解为"安装后的确认"，它的位置会显得奇怪——为什么不放在安装步骤的末尾？放这里，是因为它其实是三条路径共用的探针：装完确认可执行文件就绪；升级后确认换版成功；卸载前确认当前版本，方便比对或回滚。同一行命令覆盖三个时刻，成本最低。文档把它写在"升级与卸载"开头，等于默认读者会在整个生命周期里反复回到这一行。

### 与相邻命令的分工

| 你想知道 | 该用哪条 | 副作用 | 典型失败信号 |
| --- | --- | --- | --- |
| 能不能跑、是什么版本 | `kimi --version` | 打印后退出 | `command not found`、非零退出 |
| 配置写得对不对 | `kimi doctor [config\|tui] [path]` | 只读，不启动 TUI | 退出码 `1` |
| 账号登没登 | `/login`、`kimi login` | 写入凭证 | 退出码 `1` |
| 有没有新版 | `kimi upgrade` | 可能执行安装 | 打印手动更新命令 |
| 脚本里跑一次任务 | `kimi -p "..."` | 建会话、调工具 | `0` / `1` / `4` |

## 实践建议

**一、按"是谁 → 能不能跑 → 配置对不对"的顺序自检。** 先 `command -v kimi` 确认命中路径，再 `kimi --version` 确认可执行，最后才用 `kimi doctor` 查配置。顺序反了，就会拿配置错误去解释一个根本不存在的安装问题。

**二、在你将来真正要用的那个 shell 里校验。** 登录 shell、IDE 内置终端、CI runner 的 `PATH` 是三套环境。在 A 里通过，不代表 B 里可用；跨环境排查时，先怀疑环境继承，再怀疑安装。

**三、脚本里先看退出码，再看输出。**

```sh
if ! kimi --version >/dev/null 2>&1; then
  echo "kimi 不在 PATH 中，或无法执行" >&2
  exit 1
fi
```

需要固定版本时显式比对，但别用字符串直接比较（`2.9` 与 `2.10` 的字典序会骗人），用 `sort -V` 或 semver 工具。

**四、按现象分流，别把所有问题都归给"安装"。**

| 现象 | 大概率原因 | 下一步 |
| --- | --- | --- |
| `command not found` | 新 `PATH` 未生效，或装在别的 shell 里 | 重开终端；检查 shell 配置；`command -v -a kimi` |
| `Permission denied` | 文件权限，或 macOS 隔离属性 | 检查安装路径与权限 |
| 版本号比预期旧 | 旧版同名命令遮蔽，或自动更新未生效 | `command -v kimi`；`kimi upgrade` |
| 有版本号但启动即报错 | 已不是安装问题 | 看 `~/.kimi-code/logs/kimi-code.log`；`kimi doctor`；用 `kimi export` 带日志提 issue |
| 启动正常但任务失败 | 鉴权、provider、网络 | 重新 `/login`，检查 provider 配置 |

**五、写团队 onboarding 文档时，给这条命令配一句"它证明什么、不证明什么"。** 只写"运行 `kimi --version` 确认安装成功"，会让读者把"版本能打出来"等同于"环境就绪"，后面的登录失败、配置报错、工具不可用都会被误判成安装事故。原文那句"验证可执行文件是否就绪"其实已经很准确，值得在团队文档里照抄并补上边界说明。

**六、把版本信息写进故障报告模板。** `kimi --version`、`node --version`、操作系统与安装方式（脚本还是 npm）四行，比"我装的是最新版"有用得多。

**七、安装域名以实际可达为准。** README 给出的脚本地址是 `code.kimi.com`，文档站给的是 `code.kimi.ai`，两处不一致；按你的网络环境选择可达的那个即可，这不影响校验步骤本身。

## 参考来源

- [Kimi Code CLI 文档 · 开始使用（简体中文）](https://moonshotai.github.io/kimi-code/zh/guides/getting-started.html)：安装方式、换新 shell、"安装完成后，验证可执行文件是否就绪"的原文出处。
- [Kimi Code CLI 文档 · kimi 命令（简体中文）](https://moonshotai.github.io/kimi-code/zh/reference/kimi-command.html)：`--version` 的"打印版本号并退出"、`kimi doctor` 的校验范围与退出码、`-p` 模式的 `0/1/4` 退出码。
- [Kimi Code CLI 文档 · 数据路径](https://moonshotai.github.io/kimi-code/en/configuration/data-locations.html)：`~/.kimi-code/` 目录布局、`credentials/`、`updates/`、`bin/rg` 与 `bin/fd`、`[upgrade].auto_install` 默认开启。
- [Kimi Code CLI 文档 · 从 kimi-cli 迁移](https://moonshotai.github.io/kimi-code/en/guides/migration.html)：新旧两套数据目录、凭证不迁移、迁移后需重新登录。
- [GitHub · MoonshotAI/kimi-code](https://github.com/MoonshotAI/kimi-code)：单二进制分发、脚本安装校验 checksum、Windows 需 Git for Windows 与 `KIMI_SHELL_PATH`、开发环境 Node 版本要求。
- [GitHub · MoonshotAI/kimi-cli（已归档）](https://github.com/MoonshotAI/kimi-cli)：旧版 Python CLI 的归档说明与迁移指向。
- [npm registry · @moonshot-ai/kimi-code](https://registry.npmjs.org/@moonshot-ai/kimi-code/latest)：抓取时最新版本 `2.9.0`、`bin` 到 `dist/main.mjs` 的映射、`engines.node >=22.19.0`。
