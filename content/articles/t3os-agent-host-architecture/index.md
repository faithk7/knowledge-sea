---
slug: t3os-agent-host-architecture
title: t3os 源码导读：把整台 PC 变成编码 Agent 的沙箱
summary: 从 Ubuntu 离线安装、首启幂等编排、LVM/XFS 存储到每会话 Xvnc 屏幕与 MCP 工具链，拆解 pingdotgg/t3os 如何为编码 Agent 组装一台无头主机，并提炼可迁移的工程实践。
topics:
- computer-use
- mcp
tags:
- sandbox
- runtime
- state-machine
- gui-agent
- ai-agents
language: zh
status: published
access: free
published_at: 2026-12-27T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/pingdotgg/t3os
  references:
  - https://deepwiki.com/pingdotgg/t3os
  generated_at: 2026-12-27T09:05:51.399Z
---

## 核心结论

- t3os 不是新的 Linux 发行版，而是把 Ubuntu 26.04 Server、Claude Code、Codex、T3 Code 和一组主机配置装配起来的“Agent 专用机”方案。本文以仓库 0.0.8、提交 `d40d76f` 的源码为准。
- 四条主线决定系统行为：**离线安装与擦盘守卫**、**首启步骤戳与失败重试**、**按会话分配的 Xvnc 屏幕**、**stdio MCP 与 Unix socket 控制面**。
- ==整台 PC 就是沙箱边界==，不是每条命令的沙箱。Agent 以普通用户运行但拥有免密码 `sudo`，可以读写本机所有文件和其他 Agent 的凭据；仓库明确说明磁盘不加密。
- 最值得迁移的不是某个脚本，而是三条不变量：**先验证再改写目标配置**、**先落盘再写完成戳**、**连接关闭先摘映射、销毁前先停进程再释放编号**。
- 这是一套 alpha 方案：没有回滚、没有备份、只支持单盘 x86_64、不面向 VPS 和 ARM。它适合“愿意整盘擦除、只给 Agent 用”的闲置主机。

## 背景

```mermaid
flowchart TD
  accTitle: Agent 凌晨运行时哪些前提失效
  N0["Agent 凌晨运行"]
  N1["缺工具"]
  N2["sudo 要密码"]
  N3["没有屏幕"]
  N4["多会话抢同一鼠标"]
  N5["休眠或崩溃无人处理"]
  N6["磁盘与 /tmp 限制"]
  N7["浏览器、监听与 SSH 限制"]
  N0 -->|"工具缺失"| N1
  N0 -->|"无法提权"| N2
  N0 -->|"无法交互"| N3
  N0 -->|"输入冲突"| N4
  N0 -->|"无人恢复"| N5
  N0 -->|"存储受限"| N6
  N0 -->|"环境不一致"| N7
```

普通电脑默认有一个人坐在前面：输入密码、点确认框、打开盖子看屏幕。Agent 在凌晨运行，这些前提都不成立。仓库 `docs/why.md` 把问题归纳得很直接：缺工具、`sudo` 要密码、没有屏幕、多个会话抢同一个鼠标、机器休眠或崩溃后没人处理、worktree 复制撑爆磁盘、`/tmp` 在内存里、浏览器沙箱被禁用、文件监听上限太低、SSH 与交互式 shell 的环境不一致。

| 普通主机上的摩擦 | t3os 的应对 |
|---|---|
| 缺工具、权限弹窗、`sudo` 要密码 | 预装开发工具、免密码 sudo、SSH 仅密钥 |
| 多个 Agent 共用一个屏幕 | 每个会话一个私有 Xvnc 屏幕与独立 Chrome profile |
| 机器休眠、崩溃、断电 | 关闭 sleep，内核 panic 后重启，首启与网络有自愈逻辑 |
| 每个任务复制一份仓库 | 单 XFS `/home` 支持 hard link 与 reflink，T3 Code 数据单独分卷 |
| 浏览器沙箱被 Ubuntu 禁用 | 打开非特权 user namespace，Chrome/Electron 沙箱可用 |

仓库同时给出了代价：`sudo` 免密码、磁盘不加密、SSH host key 由构建机统一生成、USB 与 `.cache` 里带 Wi-Fi 密码和 Tailscale key。这些不是疏漏，而是把信任边界放在“整台机器”上的结果。

## 深入分析

下面沿“装机 → 首启 → 运行时屏幕 → 运维与边界”四条链路展开。每张图都对应仓库中可核对的脚本、服务单元或 Python 符号；设计推断会与源码事实分开说明。

## 系统全景

### 典型用例：从一台闲置迷你主机到一次截图

```mermaid
sequenceDiagram
  accTitle: 一次远程截图任务经过哪些组件
  participant N0 as "开发者"
  participant N1 as "安装器"
  participant N2 as "首启服务"
  participant N3 as "T3 Code"
  participant N4 as "每会话屏幕守护进程"
  participant N5 as "MCP 服务器"
  N0 ->> N1 : 刷成 t3os
  N1 ->> N2 : 首次启动
  N2 ->> N3 : 接入 T3 Code
  N0 ->> N3 : 发送任务
  N3 ->> N4 : 创建会话屏幕
  N4 ->> N5 : 提供截图能力
  N5 ->> N3 : 返回截图
```

开发者把一台闲置 x86_64 迷你主机刷成 t3os，接入 T3 Code，然后在手机或电脑上发任务：“打开项目、启动 dev server、用 Chrome 打开本地页面并截图。”约束是：机器无人值守、可能同时跑多个 Agent 会话、只有一块内置盘、网络可能只有 Wi-Fi、人不在机器旁边但想通过 VNC 观看或接管。这个用例会依次经过安装器、首启服务、每会话屏幕守护进程和 MCP 服务器。

系统全景拆成三张不超过 8 个节点的组件图，分别看安装、运行时和运维边界。

```mermaid
flowchart TD
    accTitle: 安装介质如何变成目标系统
    subgraph Setup[设置机]
        A([build.sh]):::entry
    end
    subgraph Installer[USB 与安装器]
        B[(定制 ISO)]:::store
        C([GRUB 启动]):::entry
        D{early.sh 选盘}:::core
        E[停止并提示]:::danger
        F([Ubuntu 安装器]):::external
        G[[late.sh 落盘]]:::core
    end
    H[(目标系统)]:::store
    A --> B --> C --> D
    D -->|拒绝| E
    D -->|安全| F --> G --> H
```

这张图的关键是“先选盘、后改写”：`early.sh` 在 Ubuntu 安装器读取存储配置之前运行，只有确认目标盘安全后，才把 `/autoinstall.yaml` 里的 `@DISK@` 替换成真实设备；拒绝分支不会触碰磁盘。`late.sh` 随后把 `root/`、配置、SSH 密钥与 systemd 服务写入 `/target`。==未确定目标盘之前不产生任何擦盘配置==，这是整条安装链路的安全前提。

```mermaid
flowchart TD
    accTitle: 运行时屏幕与 MCP 的进程边界
    subgraph Agent[Agent 进程]
        A([Agent 会话]):::entry
        H[[Agent shell]]:::entry
    end
    subgraph User[用户级服务]
        B[desktop_mcp]:::core
        C[space 守护]:::async
        D[(映射与套接字)]:::store
    end
    subgraph Desktop[屏幕进程]
        E[Xvnc 与窗口]:::core
        F[(Chrome 配置)]:::store
    end
    G[VNC 观看者]:::external
    A -->|MCP 调用| B
    B -->|Unix 套接字| C
    C --> D
    C -->|启动屏幕| E
    E --> F
    G -->|VNC| E
    H -->|读取映射| D
```

运行时把“协议”和“进程管理”分开：Agent 通过 stdio 与 `desktop_mcp.py` 说 MCP，MCP 通过 Unix socket 与 `t3os-space` 守护进程说一行一个 JSON 的请求，守护进程再用 `systemd-run --user` 把 Xvnc、Openbox、panel 和 GUI 应用放进 `t3os-space-N.slice`。`agent-shell.sh` 不直接连守护进程，只读取 `/tmp/t3os-spaces/by-key/<session>` 得到该会话的 `DISPLAY`。==会话键是屏幕所有权和 shell 环境之间的唯一纽带==。

```mermaid
flowchart TD
    accTitle: 运维命令与网络边界
    subgraph Host[目标机]
        A[t3os CLI]:::core
        B[(history.jsonl)]:::store
        D{防火墙}:::core
    end
    E[GitHub Releases]:::external
    F([Agent 会话]):::entry
    G([SSH 客户端]):::entry
    H([公网来源]):::external
    X[拒绝新连接]:::danger
    F -->|运行| A
    A --> B
    A -->|查询| E
    G -->|SSH 22| D
    H -->|公网| D
    D -->|放行| A
    D -->|拒绝| X
```

运维侧刻意保持“只读诊断、显式更新”：`t3os` 只打印和记录，不直接修改系统，也不执行下载内容；`t3os-doctor` 只检查并在失败时返回非零退出码；真正改动系统的是 Agent 根据发布说明执行的操作。网络边界由 `firewall.nft` 承担：公网只放行 SSH 的 22 和 Tailscale 的 41641，私网与 tailnet 被信任。==诊断结果不是强制控制==，例如防火墙关闭时 doctor 只报 WARN，不会替用户打开。

### 组件与职责映射

| 子系统 | 主要功能 | 核心组件/入口 | 调用方 | 输入与输出 | 状态归属 | 源码位置或符号 |
|---|---|---|---|---|---|---|
| 构建与安装 | 组装定制 ISO、选盘、落盘 | `build.sh`、`early.sh`、`late.sh`、`autoinstall.yaml` | 设置机 Agent、GRUB、Ubuntu installer | 输入 settings、仓库文件、磁盘信息；输出 ISO、目标盘、`/target` 文件 | ISO/staging、`/autoinstall.yaml`、`/run/t3os/disk` | `stick/build.sh`、`stick/early.sh`、`stick/late.sh` |
| 首启与存储 | 幂等执行首启步骤、分配卷并挂载 | `t3os-firstboot.service`、`t3os-firstboot`、`storage.sh` | systemd | 输入 `/etc/t3os/settings`、VG 空闲空间；输出工具、配置、`.done` 戳、LV、fstab | `/var/lib/t3os/*.done`、`history.jsonl`、`/etc/fstab` | `stick/root/usr/local/sbin/t3os-firstboot`、`stick/root/usr/local/lib/t3os/storage.sh` |
| 屏幕与 Agent 交互 | 每会话私有屏幕、MCP 工具、shell 绑定 | `t3os-space`、`desktop_mcp.py`、`agent-shell.sh` | Claude Code、Codex、`t3os-space` CLI | 输入 `create/run/list`、JSON-RPC、会话 ID；输出 display/port、text/image content、`DISPLAY` | `/tmp/t3os-spaces`、`Spaces.*`、user slices、进程内 `space` | `stick/root/usr/local/bin/t3os-space`、`stick/root/usr/local/lib/t3os/desktop_mcp.py`、`stick/root/usr/local/lib/t3os/agent-shell.sh` |
| 运维与边界 | 版本/更新/反馈、诊断、网络自愈、防火墙 | `t3os`、`t3os-doctor`、`firewall.nft`、`net-watchdog` | Agent、用户、SSH、systemd timer、nftables | 输入命令、检查、网络探测；输出历史、诊断、nft 规则、修复动作 | `history.jsonl`、`~/.cache/t3os`、`/run/net-watchdog.count`、nft table | `stick/root/usr/local/bin/t3os`、`bin/t3os-doctor`、`stick/root/etc/t3os/firewall.nft`、`stick/root/usr/local/sbin/net-watchdog` |

### 为什么这样划分

| 若合并边界 | 直接后果 |
|---|---|
| 把构建与安装合并到目标机 | 设置机的 Wi-Fi 密码、Tailscale key、SSH host key 会进入目标系统的构建流程，离线安装也不可复现 |
| 把首启与运行时服务合并 | 首启卡在下载或 apt 锁时，桌面守护进程和 SSH 修复入口会一起不可用 |
| 把屏幕放在系统级服务里 | 每个会话的 Xvnc、Chrome profile 和 GUI 应用无法随用户会话回收，root 守护进程还要替每个 Agent 管进程 |
| 让 MCP 直接操作 X11 | 会话状态散落在每个 MCP 进程里，连接断开后没人负责停应用、删 profile、释放屏幕编号 |
| 把更新做成自动脚本 | 无法处理用户本地改动、无法保留审计记录，也无法在 Agent 执行到一半时恢复 |

源码把“谁有权写状态”分得很清楚：安装器只写 `/target`，首启只写 `/var/lib/t3os` 和系统配置，守护进程只写 `/tmp/t3os-spaces` 与 user slice，MCP 只持有一个会话连接。这种划分让失败可以被限制在单个阶段或单个会话内。

## 核心组件逐一拆解

### 2.1 构建与安装

安装阶段由设置机上的构建器和目标机上的两个安装钩子组成。它要回答两个问题：怎么把配置和密钥装进 ISO，以及怎么确保自动安装不会误擦有数据的磁盘。

#### 安装器：`build.sh` / `early.sh` / `late.sh`

用途是把设置、密钥、脚本和可选 package layer 装进 Ubuntu ISO，并在目标机上完成选盘与落盘。职责边界是：不实现 Ubuntu installer，不管理首启之后的工具安装。

| 用法 | 触发条件与入口 | 输入 | 输出或副作用 | 失败行为 |
|---|---|---|---|---|
| 构建 ISO | `T3OS_CONFIG=... stick/build.sh` | `KEY=value` 配置、仓库文件、Ubuntu ISO、可选 package layer | `.cache/t3os-<version>-<commit>.iso`、staging 目录 | 缺 SSH key、校验和错误、非法用户名/时区时停止，不产出 ISO |
| 自动选盘 | GRUB 的 `autoinstall` 启动项调用 `early.sh` | `/proc/cmdline`、sysfs、`lsblk`、`wipefs` | 改写 `/autoinstall.yaml` 的 `@DISK@`，写 `/run/t3os/disk` | 任何不确定条件都停止并提示，不擦盘 |
| 安装后落盘 | Ubuntu installer 的 late-command 调用 `late.sh` | `/cdrom/t3os`、`/target` | 复制 `root/`、settings、sudoers、SSH key、host key、网络配置，启用服务 | `set -eux` 下任意命令失败即中止安装，由 `screen.sh failed` 显示错误 |

```mermaid
flowchart TD
    accTitle: 定制 ISO 的构建流水线
    A([build.env]):::entry --> B[[build.sh 组装]]:::core
    B --> C[(定制 ISO)]:::store
    C --> D[[flash.sh 写盘]]:::core
    D --> E([GRUB 启动]):::entry
    E --> F[[early.sh 选盘]]:::core
    F --> G([Ubuntu 安装器]):::external
```

`build.sh` 先校验配置与密钥，再下载 Ubuntu ISO 和可选的 `t3os-packages.squashfs`，把 `root/`、`settings`、`authorized_keys`、SSH host key、初始 `history.jsonl`、Wi-Fi 和 Tailscale 凭据放进 staging，最后用 `xorriso` 写出 ISO。`flash.sh` 只接受外部 USB 盘，写入后逐字节校验。构建产物会携带 Wi-Fi 密码、Tailscale key 和 host key，所以仓库要求把 ISO、USB 和 `.cache` 当作机密保管。

```mermaid
flowchart TD
    accTitle: late.sh 把哪些东西写入目标系统
    A([late.sh]):::entry --> B[复制 root 文件]:::core
    B --> C[写入 settings 与 sudoers]:::core
    C --> D[写入 SSH key 与 host key]:::core
    D --> E[写入网络与 Wi-Fi 配置]:::core
    E --> F[启用 systemd 服务]:::core
    F --> G[(目标系统 /target)]:::store
```

`late.sh` 在 installer 环境里运行，`/target` 是新系统根目录。它把 `root/` 原样复制进去，写入 `/etc/t3os/settings`，给登录用户配置免密码 sudo，安装构建机的 SSH host key 和用户的 `authorized_keys`，重写 netplan 配置，启用首启、Wi-Fi、watchdog、防火墙等服务，并 mask 掉 sleep 目标与 `tmp.mount`。它还把 `/tmp` 从内存盘改成磁盘目录，避免 Agent 写满 tmpfs。

`stick/early.sh` 的擦盘守卫，注释为讲解补充：

```sh
if ! grep -Eq '(^| )t3os\.erase( |$)' /proc/cmdline; then
  # 自动安装路径：任何一块内置盘有分区或文件系统签名就停下
  for disk in $names; do
    children=$(lsblk -nro NAME "/dev/$disk")
    signatures=$(wipefs --no-act --noheadings --output TYPE "/dev/$disk") || signatures=unreadable
    [ "$children" != "$disk" ] || [ -n "$signatures" ] || continue
    [ "$names" = "$target" ] || several DISKS-NOT-EMPTY "THIS PC HAS SEVERAL DISKS, AND ONE HAS DATA ON IT"
    stop DISK-NOT-EMPTY "THIS PC ALREADY HAS DATA ON ITS DISK" "$(describe "$disk") is not empty." \
      "If t3os just finished installing: remove the USB drive, and press Ctrl+Alt+Del." \
      "If you want to delete everything on this disk and install t3os: press Ctrl+Alt+Del. At the menu, press the down arrow within 5 seconds, and pick ERASE."
  done
elif [ "$names" != "$target" ]; then
  # ERASE 只在一台机器只有一块内置盘时生效
  several SEVERAL-DISKS "THIS PC HAS MORE THAN ONE INTERNAL DISK"
fi

echo "t3os: installing on $(describe "$target"). Other disks stay as they are."
config=$(sed "s|@DISK@|/dev/$target|" /autoinstall.yaml)
printf '%s\n' "$config" >/autoinstall.yaml
```

```mermaid
flowchart TD
  accTitle: 安装器如何决定是否擦盘
  N0["GRUB 启动项与内核 cmdline"]
  N1["自动安装检查"]
  N2["wipefs 探测"]
  N3["不可证明为空"]
  N4["stop"]
  N5["改写 /autoinstall.yaml"]
  N6["installer 可擦除路径"]
  N0 -->|"编码擦盘许可"| N1
  N1 -->|"执行探测"| N2
  N2 -->|"探测失败"| N3
  N3 -->|"不能继续"| N4
  N1 -->|"任一检查 stop"| N4
  N1 -->|"所有检查通过"| N5
  N5 -->|"提供磁盘路径"| N6
```

这段代码把“是否允许擦盘”编码进 GRUB 启动项与内核 cmdline，而不是依赖交互问答。`wipefs` 探测失败也会被当作“不可证明为空”，因为自动安装不能带着不确定性继续。真正改写 `/autoinstall.yaml` 发生在所有检查之后，所以前面的任何 `stop` 都不会让 installer 拿到可擦除的磁盘路径。

`stick/late.sh` 的凭据与 host key 写入，注释为讲解补充，节选：

```sh
cp -R "$src/root/." "$t/"
install -D -m 644 "$src/settings" "$t/etc/t3os/settings"
# Agent 在专属主机上就是 root：免密码 sudo
install -d -m 750 "$t/etc/sudoers.d"
echo "$user ALL=(ALL) NOPASSWD:ALL" >"$t/etc/sudoers.d/90-t3os"
chmod 440 "$t/etc/sudoers.d/90-t3os"
# 中间略去 Wi-Fi、Tailscale 与 SSH authorized_keys 的安装
# 构建机生成的 SSH host key 是 sshd 唯一提供的 key
rm -f "$t"/etc/ssh/ssh_host_*
install -m 600 "$src/ssh_host_ed25519_key" "$t/etc/ssh/ssh_host_ed25519_key"
install -m 644 "$src/ssh_host_ed25519_key.pub" "$t/etc/ssh/ssh_host_ed25519_key.pub"
```

`late.sh` 不负责“最小权限”，它负责把机器变成 Agent 可完全接管的专属主机。SSH host key 来自构建机，因此同一台设置机制作的所有机器共享 host key；仓库文档明确说明这会让 `stick/find.sh` 能识别机器，也意味着拿到其中一台或 U 盘的人可以冒充另一台。

#### 设计与实践

| 适用条件 | 代价 | 更简单的替代 | 最小实现必须保留的契约 | 边界测试与预期结果 |
|---|---|---|---|---|
| 离线批量装机、允许整盘擦除 | ISO 与 `.cache` 携带密钥，必须保密 | 云-init、PXE 或手工安装 | 未确定目标盘不改写安装配置；任何检查失败都不写盘 | 空盘通过；有分区或文件系统签名拒绝；多盘 `ERASE` 拒绝；启动盘永远不被选中 |

### 2.2 首启与存储

首启是整台机器第一次联网、安装工具、分配磁盘和建立 Agent 环境的地方。它需要同时满足“无人值守”“可能断电”“部分网站不可达”三个条件。

#### 首启编排器：`t3os-firstboot`

用途是把首启拆成可重试的步骤，并保证已完成步骤不会在重启后重复执行。职责边界是：不负责安装器阶段的磁盘擦除，也不负责运行时的屏幕生命周期。

| 用法 | 触发条件与入口 | 输入 | 输出或副作用 | 失败行为 |
|---|---|---|---|---|
| 正常首启 | `t3os-firstboot.service` 的 `ConditionPathExists=!/var/lib/t3os/done` | `/etc/t3os/settings`、网络、磁盘 | 安装工具、配置主机名、启动 Tailscale、启用桌面服务，写步骤日志与 `.done` | 任一步失败则退出，systemd 20 秒后重启服务 |
| 失败重试 | 服务重启或手动 `systemctl start t3os-firstboot` | 已有 `.done` 戳与 `retry` 戳 | 跳过已完成步骤，重跑失败步骤 | 失败步骤在 10 分钟窗口内反复重试；超过窗口后写全局 `done` 并标记 incomplete |
| 手动补跑 | 删除 `/var/lib/t3os/done` 与 `tools.done` 后启动服务 | 当前系统状态 | 重跑缺失步骤，最后重启机器 | 会再次执行 `systemctl reboot`，文档提醒先让 Agent 收尾 |

```mermaid
flowchart TD
    accTitle: 首启步骤如何串行与并行
    A([systemd 启动]):::entry --> B{存在 done 戳}:::core
    B -->|是| C[跳过步骤]:::ok
    B -->|否| D[[执行步骤并写日志]]:::core
    D --> E[sync 后写完成戳]:::core
    E --> F{还有步骤}:::core
    F -->|是| B
    F -->|否| G[写 done 并重启]:::ok
    D -->|失败| H[退出并等待重启]:::warn
```

`step()` 先检查 `/var/lib/t3os/<name>.done`，不存在才执行函数，把输出 tee 到日志，`sync` 之后才写完成戳。`try_step()` 把步骤放到后台再 `wait`，失败时把名字收进 `failed[]` 而不是立刻中断；因此 `tools` 可以和 `desktop`、`claude`、`codex`、`t3code` 中的一个并行，最多两项安装同时进行。失败项由 systemd 的重启策略接住，下次启动跳过已完成步骤。

`stick/root/usr/local/sbin/t3os-firstboot` 的步骤执行与失败收集，注释为讲解补充：

```bash
step() {
  current=$1
  if [[ ! -e $state/$1.done ]]; then
    status "$2"
    "$1" 2>&1 | tee "$state/$1.log"
    sync # 掉电不能让完成戳先于实际工作落盘
    touch "$state/$1.done"
  fi
  finished+=("${2% (*)}")
}

# 不阻塞后续步骤的任务：失败只在最后统一汇总
failed=()
try_step() {
  step "$@" & # 用 if 包住会关闭 set -e
  if wait $!; then finished+=("${2% (*)}"); else failed+=("$1"); fi
}
```

`step` 的幂等粒度是“整个函数”。如果某个函数执行到一半掉电，完成戳不会存在，下次会重跑整个函数，所以每个步骤内部必须自己处理“部分完成”的情况；`storage.sh` 用 `lvs` 检查已有卷，`repair_packages` 用 dpkg 状态修复半安装包，都是这个契约的体现。

重试窗口不是固定次数，而是时间窗口，注释为讲解补充，节选：

```bash
[[ -e $state/retry ]] || touch "$state/retry"
if ((${#failed[@]})) && [[ -z $(find "$state/retry" -mmin +10) ]]; then
  status "${failed[*]} failed, retrying in 20 s: $(last_line "${failed[0]}")"
  exit 1
fi
rm "$state/retry"
# 中间略去计时器修复与缓存清理
touch "$state/done"
```

源码注释解释了原因：防火墙丢包时，每次下载尝试本身就可能耗时数分钟，按次数重试没有意义。10 分钟窗口结束后，首启不再无限循环，而是写 `done`、在控制台显示 incomplete、重启机器，把失败留给 SSH 和日志。这样 SSH 和桌面仍然可用，不会因为一个站点不可达而永远卡在首启。

#### 存储布局：`storage.sh`

用途是把 Ubuntu installer 留下的 LVM 空闲空间分成 swap、`/home` 和可选的 T3 Code 数据卷，并按顺序挂载。职责边界是：只操作承载 `/` 的 volume group，不碰其他磁盘上的同名 VG。

| 用法 | 触发条件与入口 | 输入 | 输出或副作用 | 失败行为 |
|---|---|---|---|---|
| 首次分配 | 首启 `step storage` 调用 `storage()` | 根卷所在 VG、RAM、`vg_free` | 创建 swap、`t3`、`home` LV，格式化 XFS，写 fstab | 任一步失败则该步骤失败，首启重试；已有 LV 会跳过 |
| 部分完成重试 | 首启重试，`lvs` 已存在部分卷 | 当前 LV 与空闲空间 | 只创建缺失卷，重新挂载 | `mount_storage` 写 `nofail`，`/home` 挂载失败时保留 root 上的副本 |
| 小盘 | `vg_free` 小于 64 GiB | 空闲空间 | 不创建 `t3` 卷，`/home` 拿全部剩余空间 | 仍然保留 swap 与 `/home`，避免小盘被拆碎 |

```mermaid
flowchart TD
    accTitle: storage 函数如何分配卷与挂载
    A([storage 入口]):::entry --> B[定位根卷 VG]:::core
    B --> C[计算并创建 swap]:::core
    C --> D{剩余至少 64G}:::core
    D -->|是| E[创建 t3 卷]:::warn
    D -->|否| F[创建 home 卷]:::core
    E --> F
    F --> G[[写 fstab 并挂载]]:::core
    G --> H[(home 与 t3 数据)]:::store
```

`make_swap` 取 `max(RAM, 32 GiB)`，但不超过 VG 的 1/8；`make_data_volumes` 在空闲空间至少 64 GiB 时给 `t3` 分 1/4，限制在 32–128 GiB，剩余全部给 `home`。`/home` 与 `/var/lib/t3` 都使用 XFS 且开启 `reflink=1`，这样 worktree、包缓存和 T3 Code 的数据库备份可以共享数据块。挂载项带 `nofail` 与 `x-systemd.before=user@$uid.service`，保证挂载失败时 SSH 仍能启动，同时用户级 T3 Code 不会在卷挂载前启动。

`stick/root/usr/local/lib/t3os/storage.sh` 的卷分配与挂载，注释为讲解补充：

```bash
make_data_volumes() {
  local size free
  lvs "$vg/home" &>/dev/null && return 0
  free=$(vg_gib vg_free)
  # T3 Code 的数据拿四分之一，限制在 32–128 GiB，避免 /home 写满拖垮数据库
  if ((free >= 64)) && ! lvs "$vg/t3" &>/dev/null; then
    size=$((free / 4))
    ((size >= 32)) || size=32
    ((size <= 128)) || size=128
    lvcreate -y -n t3 -L "${size}g" "$vg"
  fi
  lvcreate -y -n home -l 100%FREE "$vg"
}

mount_storage() {
  local source=$1 target=$2 type=$3 opts=$4
  [[ -d $target ]] || mkdir -m 700 "$target"
  grep -Fq " $target " /etc/fstab ||
    echo "$source $target $type $opts,nofail,x-systemd.before=user@$uid.service 0 0" >>/etc/fstab
  mountpoint -q "$target" || mount "$target"
}
```

`/home` 只有一块卷，是为了 hard link：仓库、worktree、pnpm store 之间没有额外挂载点，包管理器不会因为跨挂载而复制一份。T3 Code 的数据单独分卷，是为了让 `/home` 写满时数据库和运行时仍可工作；代价是用户要同时关注 `df -h / ~ ~/.t3/userdata` 三处空间。

#### 设计与实践

| 适用条件 | 代价 | 更简单的替代 | 最小实现必须保留的契约 | 边界测试与预期结果 |
|---|---|---|---|---|
| 长流程首启、可能掉电、部分网站不可达 | 每个步骤都必须幂等；日志和戳占用空间；失败步骤最多重试 10 分钟 | 事务化包管理、容器镜像一次性构建 | 先 `sync` 再写完成戳；只有全部步骤收敛才写全局 `done` | 中途杀进程后重启跳过已完成步骤；失败步骤超时后机器进入 incomplete 且 SSH 可用 |
| 单盘 LVM、worktree 与缓存需要 hard link/reflink | 小盘只剩一个 `/home`；卷布局不随更新改变 | 直接把所有数据放 `/`，或用独立磁盘挂载 | 只操作根卷 VG；已有 LV 不重复创建；`/home` 挂载失败仍可 SSH | 64 GiB 空闲时 `t3` 拿 32 GiB；63 GiB 不建 `t3`；swap 不超过 VG 的 1/8 |

#### 子系统设计与实践

| 分工 | 共同保证 | 设计取舍 | 可迁移实践 | 验证 |
|---|---|---|---|---|
| `t3os-firstboot` 管步骤顺序与重试，`storage.sh` 管卷分配与挂载 | 首启可以断电重入，存储分配不重复、不越界 | 用“步骤戳 + 时间窗口”换实现简单，不引入事务协调器 | 把长流程拆成有完成戳的幂等步骤，把重试上限交给外部调度器 | `tests/test_installer.py` 的 `FirstBootTests` 与 `StorageTests` 覆盖命名、卷分配、swap 上限与重试 |

### 2.3 屏幕与 Agent 交互

这是仓库里跨组件关系最完整的部分：Agent 通过 MCP 要屏幕，守护进程创建 Xvnc 与窗口管理器，shell 通过会话映射找到 `DISPLAY`，人通过 VNC 观看或接管。

#### 屏幕守护进程：`t3os-space`

用途是为每个 Agent 会话创建私有 X display、管理 VNC 转发、把 GUI 应用放进独立 slice，并在会话结束后回收。职责边界是：不实现 MCP 协议，也不解析 Agent 的语义；它只认连接、session key 和 `create/run/list` 请求。

| 用法 | 触发条件与入口 | 输入 | 输出或副作用 | 失败行为 |
|---|---|---|---|---|
| 创建屏幕 | MCP 的 `screen_info` 或 `t3os-space hold` 经 Unix socket 发送 `create` | `key`、`label` | 启动 Xvnc、Openbox、panel，写 `by-key/<key>`，返回 `n/display/port` | 启动失败时 `destroy` 停掉已起进程并释放编号 |
| 启动 GUI 应用 | MCP 的 `open_url`/`launch` 发送 `run` | `argv`、`cwd`、`unit` | `systemd-run --user` 在 `t3os-space-N.slice` 中启动，返回 `ok` | 返回 `error` 字符串，连接继续；调用方得到 `isError` 结果 |
| 列出/观看 | `t3os-space list/view/menu` | 无或屏幕编号 | 列出 `n/display/port/label`；view 启动 VNC viewer；menu 输出 Openbox XML | 守护进程不在时 menu 仍可显示 Browser/Terminal |
| 会话结束 | MCP 连接关闭或守护进程重启 | 屏幕编号、session key | 摘掉 `by-key`，等待 30 分钟或销毁；重启时清理旧屏幕与 profile | 等待超时或 X server 退出则销毁；同 key 在 30 分钟内回来可复用 |

```mermaid
classDiagram
    accTitle: 屏幕守护进程的类与模块关系
    class Spaces {
        +live dict
        +free dict
        +keys dict
        +waiting dict
        +create(label, key) int
        +start(n, key) void
        +destroy(n) void
        +release(n) void
        +take_back(key) int
    }
    class Session {
        +handle() void
    }
    class Server {
        +serve_forever() void
    }
    class daemon {
        <<module>>
        +daemon() void
        +share() void
    }
    class SpaceState {
        <<module>>
        +display(n) str
        +port(n) int
        +x_runs(n) bool
    }
    Server *-- Session : 每连接
    Session ..> Spaces : create run list
    daemon ..> Spaces : 启动与清理
    Spaces ..> SpaceState : 编号与端口
```

`Server` 是 `ThreadingMixIn + UnixStreamServer`，每个连接一个 `Session`；`Session.handle()` 逐行读 JSON，遇到 `create` 时调用 `Spaces.take_back(key)` 或 `Spaces.create(label, key)`。`Spaces` 持有 `live`、`free`、`keys`、`waiting` 与 `shared`，其中 `free` 用插入顺序记录可用编号，`destroy` 把编号放到队尾，避免刚释放的编号立刻被脚本复用。`start()` 用 `systemd-run --user --slice=t3os-space-N.slice` 启动 Xvnc、Openbox、panel，并用 `tailscale serve` 把 VNC 端口映射到 tailnet。

`stick/root/usr/local/bin/t3os-space` 的创建与失败回收，注释为讲解补充，节选：

```python
class Spaces:
    def __init__(self) -> None:
        self.live: dict[int, str] = {}   # n -> label
        self.free = dict.fromkeys(range(1, MAX + 1))
        self.keys: dict[int, str] = {}   # n -> agent session key
        self.lock = threading.Lock()
        self.shared: set[int] = set()
        self.sharing = threading.Lock()
        self.waiting: dict[int, threading.Event] = {}

    def create(self, label: str, key: str = "") -> int:
        with self.lock:
            n = next((n for n in self.free if not taken(n)), None)
            if n is None:
                raise RuntimeError(f"all {MAX} spaces are in use")
            del self.free[n]
            self.live[n] = label
        try:
            self.start(n, key)
        except Exception:
            self.destroy(n)  # 启动失败也要停掉已起进程并归还编号
            raise
        return n
```

```mermaid
flowchart TD
  accTitle: create() 启动失败如何回收资源
  N0["create()"]
  N1["锁内预留编号"]
  N2["锁外启动进程"]
  N3["start()"]
  N4["destroy()"]
  N5["停止 Xvnc 或 panel"]
  N6["清理 profile 和 socket"]
  N7["编号放回队尾"]
  N0 -->|"加锁预留"| N1
  N1 -->|"释放锁后启动"| N2
  N2 -->|"调用 start()"| N3
  N3 -->|"启动失败"| N4
  N4 -->|"停止已启动进程"| N5
  N5 -->|"清理残留"| N6
  N6 -->|"放回队尾"| N7
```

`create()` 先在锁内预留编号，再在锁外启动进程；如果 `start()` 失败，`destroy()` 负责停掉已经启动的 Xvnc 或 panel、清理 profile 和 socket，最后把编号放回队尾。`taken(n)` 会检查端口监听、X socket、抽象 socket、以及仍在使用该 display 的旧进程，防止新屏幕继承旧 Chrome profile 或旧应用。

`release`/`wait` 的 30 分钟保留逻辑，注释为讲解补充，节选：

```python
def release(self, n: int) -> None:
    """屏幕的连接结束了。T3 Code 会在 Stop 后或空闲 2 分钟后结束 Agent，
    下一条消息用同一个 key 重新启动它，所以先等它回来。"""
    with contextlib.suppress(OSError):
        if n in self.keys and x_runs(n) and not self.wait(n, f"{BY_KEY}/{self.keys[n]}"):
            return
    self.destroy(n)

def wait(self, n: int, path: str) -> bool:
    with self.lock:
        with open(f"{path}.{n}", "w") as f:
            f.write(display(n) + "\n")  # 守护进程崩溃后 daemon() 需要这个文件
        with contextlib.suppress(FileNotFoundError), open(path) as f:
            if f.read() == f"{display(n)}\n":
                os.remove(path)  # 等待期间新 shell 命令不再拿到这个 DISPLAY
        wait = self.waiting[n] = threading.Event()
        for oldest in list(self.waiting.values())[:-KEEP_MAX]:
            oldest.set()  # 最多 KEEP_MAX 个屏幕等待，最老的提前关闭
    wait.wait(KEEP)
    with self.lock:
        if self.waiting.get(n) is not wait:
            return False
        del self.waiting[n]
        os.remove(f"{path}.{n}")
    return True
```

```mermaid
flowchart TD
  accTitle: 等待屏幕的映射如何切换与恢复
  N0["by-key/key 正式映射"]
  N1["by-key/key.n 等待映射"]
  N2["agent-shell.sh"]
  N3["同 key 新连接"]
  N4["take_back()"]
  N5["set()事件"]
  N0 -->|"等待时改写"| N1
  N2 -->|"只读无后缀映射"| N0
  N3 -->|"触发"| N4
  N4 -->|"原子替换回正式映射"| N0
  N4 -->|"set()事件结束等待"| N5
```

等待期间，`by-key/<key>` 被删掉，改写成 `by-key/<key>.<n>`；`agent-shell.sh` 只读没有后缀的 `by-key/<key>`，所以新 shell 命令不会继续拿到一个正在等待回收的 `DISPLAY`。同 key 的新连接到来时，`take_back()` 把 `.n` 文件原子替换回正式映射，并 `set()` 事件结束等待。最多 3 个屏幕同时等待，因为每个等待中的屏幕可能还留着一个浏览器。

#### 桌面 MCP 服务器：`desktop_mcp.py`

用途是把屏幕、鼠标、键盘、窗口和 GUI 应用启动包装成 MCP 工具，供 Claude Code 与 Codex 调用。职责边界是：不管理 Xvnc 生命周期，不决定屏幕保留时长；这些由 `t3os-space` 负责。

| 用法 | 触发条件与入口 | 输入 | 输出或副作用 | 失败行为 |
|---|---|---|---|---|
| 初始化与工具列表 | Agent host 通过 stdio 发 `initialize`、`tools/list` | 协议版本、空参数 | 返回 `serverInfo`、`instructions`、由函数签名生成的工具 schema | 未知方法返回 JSON-RPC `-32601` |
| 调用工具 | `tools/call` | 工具名与参数 | 文本或 `image/png` content block；如截图、点击、输入、列窗口 | 工具异常返回 `isError: true` 的文本结果，不返回协议错误 |
| 共享屏幕 | 设置 `T3OS_DISPLAY=:99` | 环境变量 | 跳过 `create`，所有工具使用主屏；不回收屏幕 | `screen_info` 先用 `xdpyinfo` 检查共享屏是否可达 |
| 会话键 | Claude 用 `CLAUDE_CODE_SESSION_ID`，Codex 用 `_meta.threadId` | 会话标识 | 写入 `create.key`，供 `agent-shell.sh` 查 `by-key` | Codex 版本不提供该字段时 key 为空，屏幕仍可用但 shell 绑定路径不同 |

```mermaid
classDiagram
    accTitle: 桌面 MCP 服务器的模块与状态
    class serve {
        <<module>>
        +serve() void
        +call(rid, params) void
    }
    class ToolRegistry {
        <<module>>
        +TOOLS dict
        +tool(fn) fn
    }
    class SessionState {
        <<module>>
        +space dict
        +session dict
        +lock Lock
    }
    class DaemonClient {
        <<module>>
        +daemon(msg, retry) dict
        +drop() void
        +owned() bool
    }
    class Image {
        +data bytes
    }
    serve ..> ToolRegistry : 查找工具
    serve ..> SessionState : 共享状态
    serve ..> DaemonClient : 屏幕操作
    ToolRegistry ..> Image : 截图结果
```

`serve()` 从 stdin 逐行读 JSON-RPC；`tools/call` 被丢到独立线程执行，因此一个长 `wait` 不会阻塞另一个 `screenshot`。`space` 字典保存 daemon 连接、`n`、`display`、`port`，`lock` 保护会话状态，`mouse_lock` 防止拖动中插入点击，`type_lock` 防止两段文本争用同一个备用 keycode。`tool()` 用函数注解和默认参数生成 `inputSchema`，`call()` 捕获所有工具异常并转成 `isError` 结果。

`stick/root/usr/local/lib/t3os/desktop_mcp.py` 的 daemon 请求与重连，注释为讲解补充，节选：

```python
def daemon(msg: dict, retry: bool = True) -> dict:
    """在当前会话的守护进程连接上发一个请求；首次使用时创建屏幕。调用方必须持锁。"""
    if "conn" not in space:
        try:
            owner = os.lstat(SPACES)
        except OSError:
            owner = None
        # /tmp 所有账户可写：只信任当前用户拥有、且不是符号链接的目录
        if owner and (not stat.S_ISDIR(owner.st_mode) or owner.st_uid != os.getuid()):
            raise RuntimeError(f"{SPACES} does not belong to this user. Remove it (sudo rm -rf {SPACES}), "
                               f"then run: systemctl --user restart t3os-spaced")
        conn = socket.socket(socket.AF_UNIX)
        try:
            conn.connect(f"{SPACES}/ctl.sock")
        except OSError as error:
            conn.close()
            raise RuntimeError(f"the screen service does not answer ({error}). After a start of the PC it "
                               "can need 40 seconds. Wait, then try again.") from None
        space["conn"], space["io"] = conn, conn.makefile("rw")
    try:
        space["io"].write(json.dumps(msg) + "\n")
        space["io"].flush()
        line = space["io"].readline()
        if not line:
            raise ConnectionError("the t3os-space daemon closed the connection")
    except OSError:
        drop()  # 守护进程重启会删除旧屏幕；丢掉旧连接
        if msg["op"] != "create" or not retry:
            raise RuntimeError("this session has no screen now. t3os-spaced restarted and "
                               "removed it. Call screen_info for a new screen.")
        return daemon(msg, retry=False)  # 只有 create 允许重试一次
    reply = json.loads(line)
    if "error" in reply:
        raise RuntimeError(reply["error"])
    return reply
```

```mermaid
flowchart TD
  accTitle: 连接断开后各类请求如何响应
  N0["守护进程重启或屏幕回收"]
  N1["daemon()"]
  N2["drop()"]
  N3["create 请求"]
  N4["其他操作"]
  N5["Agent"]
  N6["screen_info"]
  N0 -->|"统一为连接断开"| N1
  N1 -->|"先调用"| N2
  N2 -->|"create 请求"| N3
  N2 -->|"其他操作"| N4
  N3 -->|"自动重试一次"| N1
  N4 -->|"报错并要求调用"| N5
  N5 -->|"调用 screen_info"| N6
```

`daemon()` 把“守护进程重启”与“屏幕被回收”统一成连接断开：先 `drop()`，只有 `create` 请求允许自动重试一次，其他操作直接报错并要求 Agent 调用 `screen_info`。这样不会把截图或点击悄悄发到一个新屏幕，避免 Agent 以为自己在操作旧页面。`display()` 还会同时检查 `owned()`（Unix socket 仍由当前 daemon 持有）和 X socket 是否真的在监听，因为被杀的 Xvnc 可能留下 socket 文件。

工具注册与错误语义，注释为讲解补充，节选：

```python
def tool(fn):
    """把函数注册成 MCP 工具：docstring 是描述，类型注解生成 inputSchema。"""
    types = {int: "integer", float: "number", str: "string"}
    params = fn.__code__.co_varnames[:fn.__code__.co_argcount]
    required = len(params) - len(fn.__defaults__ or ())
    TOOLS[fn.__name__] = (fn, {
        "name": fn.__name__,
        "description": "\n".join(line.strip() for line in (fn.__doc__ or "").splitlines()),
        "inputSchema": {"type": "object",
                        "properties": {name: {"type": types[fn.__annotations__[name]]} for name in params},
                        "required": list(params[:required])},
    })
    return fn

def call(rid, params: dict) -> None:
    """执行一次工具调用并返回结果。工具异常变成 isError 结果，不是协议错误。"""
    key = (params.get("_meta") or {}).get("threadId")
    if key and not session["key"]:
        session["key"] = re.sub(r"[^A-Za-z0-9-]", "", str(key))[:64]
    try:
        fn = TOOLS[params["name"]][0]
        result = {"content": content(fn(**(params.get("arguments") or {})))}
    except Exception as e:
        result = {"content": [{"type": "text", "text": f"{type(e).__name__}: {e}"}], "isError": True}
    send({"jsonrpc": "2.0", "id": rid, "result": result})
```

```mermaid
flowchart TD
  accTitle: 两类错误如何区分与处理
  N0["工具执行错误"]
  N1["result.isError"]
  N2["未知方法/无效参数"]
  N3["JSON-RPC error"]
  N4["Agent"]
  N5["读文本重试"]
  N6["请求本身不合法"]
  N0 -->|"放入"| N1
  N1 -->|"返回工具失败"| N4
  N4 -->|"仅在 isError 时重试"| N5
  N2 -->|"放入"| N3
  N3 -->|"返回协议错误"| N4
  N3 -->|"表示请求不合法"| N6
```

MCP 规范把工具执行错误放在 `result.isError` 中，把未知方法、无效参数等放在 JSON-RPC `error` 中；这里的实现与规范一致。对 Agent 来说，`isError` 意味着“工具跑了但失败了，可以读文本重试”，而协议错误意味着“请求本身不合法”。这个区分让 `screenshot` 的屏幕失效、`click` 的等待超时都能带着可读提示回到模型。

#### Shell 屏幕绑定：`agent-shell.sh`

用途是让 Agent 在 shell 里启动的 GUI 命令自动落到自己的屏幕，同时不覆盖用户显式设置的 `DISPLAY`。职责边界是：不创建屏幕，不连守护进程，只做环境变量决策。

| 用法 | 触发条件与入口 | 输入 | 输出或副作用 | 失败行为 |
|---|---|---|---|---|
| Claude Code | `SessionStart` hook 把脚本追加到 `CLAUDE_ENV_FILE`，同时设置 `BASH_ENV` | `CLAUDE_CODE_SESSION_ID`、`by-key` 文件 | 下一条 shell 命令拿到私有 `DISPLAY` | 映射不存在或 X socket 不存在时保持 headless |
| Codex | `BASH_ENV` 在每个 Bash 命令前加载 | `CODEX_THREAD_ID`、`by-key` 文件 | 同上 | Bash 在 stdin 是 socket 时可能跳过 `BASH_ENV`，所以 Claude 额外用 hook |
| 显式 DISPLAY | 用户设置 `DISPLAY` 或 `T3OS_DISPLAY` | 环境变量 | 显式值优先；`:99` 与外层 Agent 继承值被清除 | 不会把共享观看屏误传给 Agent |
| 嵌套 Agent | 外层 Agent 启动内层 Agent | `T3OS_AGENT`、两个 session ID | 内层按自己的 key 查映射，不继承外层屏幕 | 内层还没有屏幕时保持 headless |

```mermaid
flowchart TD
    accTitle: Shell 如何决定使用哪个 DISPLAY
    A([Shell 启动]):::entry --> B{显式 DISPLAY}:::core
    B -->|是| C[保留用户值]:::ok
    B -->|否| D{继承外层屏幕}:::core
    D -->|是| E[清除 DISPLAY]:::warn
    D -->|否| F{查会话映射}:::core
    F -->|命中| G[导出私有屏]:::ok
    F -->|未命中| H[保持无屏幕]:::warn
    E --> H
```

`agent-shell.sh` 先按 `T3OS_AGENT` 选择 session key：Claude 用 `CLAUDE_CODE_SESSION_ID`，Codex 用 `CODEX_THREAD_ID`，都没有时按顺序回退。key 必须匹配 `^[a-zA-Z0-9-]{1,64}$`，然后才去读映射。脚本只信任当前用户拥有且不是符号链接的 `/tmp/t3os-spaces`，并要求映射文件可读、对应 X socket 存在。`T3OS_SCREEN` 记录“这个 key 已经导出过哪个 display”，这样 `env -u DISPLAY` 之后不会又被重新导出。

`stick/root/usr/local/lib/t3os/agent-shell.sh`，注释为讲解补充：

```bash
case ${T3OS_AGENT:-} in
  claude) _t3os_key=${CLAUDE_CODE_SESSION_ID:-} ;;
  codex) _t3os_key=${CODEX_THREAD_ID:-} ;;
  *) _t3os_key=${CLAUDE_CODE_SESSION_ID:-${CODEX_THREAD_ID:-}} ;;
esac
if [[ $_t3os_key =~ ^[a-zA-Z0-9-]{1,64}$ ]]; then
  # 保留显式指定的 DISPLAY，例如 SSH 转发和 xvfb-run
  if [[ -n ${T3OS_DISPLAY:-} ]]; then
    export DISPLAY="$T3OS_DISPLAY"
  elif [[ ${DISPLAY:-} == :99 ]]; then
    unset DISPLAY  # 旧版 T3 服务会把共享观看屏传给 Agent
  elif [[ -n ${T3OS_SCREEN:-} && ${DISPLAY:-} == "${T3OS_SCREEN#* }" &&
    ${T3OS_SCREEN% *} != "$_t3os_key" ]]; then
    unset DISPLAY  # 继承自外层 Agent，不是用户显式设置
  fi
  # /tmp 所有账户可写：只信任当前用户拥有的目录，且映射文件可读
  if [[ -z ${DISPLAY:-} && -O /tmp/t3os-spaces && ! -L /tmp/t3os-spaces &&
    -r /tmp/t3os-spaces/by-key/$_t3os_key ]] &&
    read -r _t3os_display <"/tmp/t3os-spaces/by-key/$_t3os_key" &&
    [[ ${T3OS_SCREEN:-} != "$_t3os_key $_t3os_display" ]] &&
    [[ $_t3os_display =~ ^:1[0-9][0-9]$ && -S /tmp/.X11-unix/X${_t3os_display#:} ]]; then
    export DISPLAY="$_t3os_display" T3OS_SCREEN="$_t3os_key $_t3os_display"
  fi
fi
unset _t3os_key _t3os_display
```

```mermaid
flowchart TD
  accTitle: 内层如何避免误操作外层屏幕
  N0["外层 Agent"]
  N1["内层 Agent"]
  N2["DISPLAY/T3OS_SCREEN"]
  N3["agent-shell.sh"]
  N4["比较 T3OS_SCREEN key"]
  N5["清除 DISPLAY"]
  N6["避免误操作外层屏幕"]
  N0 -->|"启动"| N1
  N1 -->|"继承"| N2
  N2 -->|"传入"| N3
  N3 -->|"执行"| N4
  N4 -->|"与外层 key 相等"| N5
  N5 -->|"避免误操作"| N6
```

这段逻辑有一个容易被忽略的边界：Agent 启动另一个 Agent 时，内层会继承外层的 `DISPLAY` 和 `T3OS_SCREEN`。脚本通过比较 `T3OS_SCREEN` 里的 key 与外层 key，判断当前 `DISPLAY` 是“外层 Agent 的屏幕”而不是“用户显式设置”，从而清除它，避免内层命令误操作外层屏幕。测试 `tests/test_agent_shell.py` 覆盖了 Claude、Codex、嵌套 Agent、显式 `DISPLAY`、失效 X socket 和符号链接目录。

#### 设计与实践

| 适用条件 | 代价 | 更简单的替代 | 最小实现必须保留的契约 | 边界测试与预期结果 |
|---|---|---|---|---|
| 多个 Agent 会话并行、需要可见 GUI | 每个屏幕有 Xvnc、Openbox、Chrome 内存开销；最多 40 个屏幕、3 个等待屏幕 | 每会话一个容器或 VM，或直接共享一个屏幕 | 会话 key 绑定屏幕；连接关闭先摘 `by-key`；销毁前先 sweep 再停 slice；`/tmp` 目录校验所有者 | 关闭旧连接后同 key 重连复用原屏；超时销毁后新会话拿同一编号不继承旧 `DISPLAY` 或 Chrome profile |
| MCP 工具调用可能失败、Agent 需要恢复 | 工具错误需要调用方读 `isError`；一个 MCP 进程只服务一个会话 | 让 MCP 直接抛异常或重启整个服务器 | stdout 只走 JSON-RPC；工具异常转 `isError`；只有 `create` 可自动重试；屏幕失效时明确提示 | 未知工具返回 `isError`，未知方法返回 `-32601`；daemon 重启后截图返回新空屏提示 |
| Agent 的 shell 与 GUI 工具共享会话身份 | 依赖 agent host 提供 session ID；Codex 版本差异可能导致 key 为空 | 让 Agent 每次手动传 `DISPLAY` | 显式 `DISPLAY` 优先；只信任用户拥有的 `/tmp/t3os-spaces`；X socket 必须存在 | `env -u DISPLAY` 后子 shell 保持 unset；嵌套 Agent 使用自己的屏幕 |

#### 子系统设计与实践

| 分工 | 共同保证 | 设计取舍 | 可迁移实践 | 验证 |
|---|---|---|---|---|
| 守护进程管屏幕与回收，MCP 管工具协议与错误，`agent-shell` 管环境传播 | 每个 Agent 会话拿到独立屏幕，连接断开后资源最终回收，shell 与 MCP 使用同一块屏 | 用连接与 session key 绑定资源，不用进程树猜归属；用 30 分钟保留换 T3 Code 重启后的连续性 | 把“资源所有权”绑定到会话连接，把“环境发现”做成只读映射，把销毁顺序写进代码 | `tests/test_desktop.py` 覆盖编号复用、旧 profile、等待/回收、daemon 重启、tailscale 转发；`tests/test_desktop_mcp.py` 覆盖协议与错误语义 |

### 2.4 运维、诊断与边界

运维侧的目标是让 Agent 能自己检查、报告和更新，同时不把“自动修改系统”藏在 CLI 里。网络侧的目标是让 Agent 启动的服务只在私网和 tailnet 可见，公网只留 SSH 与 Tailscale。

#### 运维与边界：`t3os` / `t3os-doctor` / `firewall.nft` / `net-watchdog`

用途是提供版本与更新记录、已知问题指南、反馈草稿、只读诊断、网络自愈和防火墙。职责边界是：CLI 不执行下载内容，不直接改系统；doctor 只报告；防火墙与 watchdog 由 systemd 管理。

| 用法 | 触发条件与入口 | 输入 | 输出或副作用 | 失败行为 |
|---|---|---|---|---|
| 版本与更新记录 | `t3os info` / `t3os update` | `history.jsonl`、GitHub release、`VERSION` | 打印版本、更新历史、未完成更新、硬件信息；更新时追加记录 | GitHub 不响应时报告无法检查；历史坏行跳过并计数 |
| 指南与反馈 | `t3os guide` / `t3os feedback` | 最新 release tarball 或本地 guide；报告文本 | 输出离线/在线指南；反馈先写草稿，显式发送才提交 | 下载失败回退旧缓存；发送失败保留草稿 |
| 只读诊断 | `t3os-doctor [--json] [--share]` | 本机或 SSH 主机 | 分组检查结果，任一 FAIL 退出码 1 | 诊断失败不修改系统；远程主机只需 sshd 与 python3 |
| 网络自愈 | `net-watchdog.timer` 每 2 分钟 | 网关 ping、1.1.1.1、HTTPS | 连续失败计数；按周期 `netplan apply` 或重启 tailscaled | 永不重启 PC；`tailscale down` 等主动状态不重启 |
| 防火墙 | `t3os-firewall.service` 加载 `firewall.nft` | nftables 规则 | 公网只放行 22 与 41641，私网与 tailnet 放行 | 规则加载失败由 systemd 报告；doctor 只检查不启用 |

```mermaid
stateDiagram-v2
    accTitle: 更新记录的生命周期
    [*] --> 当前版本
    当前版本 --> 已通知: 发现新版
    已通知 --> 已拒绝: 用户拒绝
    已通知 --> 更新中: 开始更新
    更新中 --> 已完成: 完成
    更新中 --> 已停止: 停止
    更新中 --> 中断: 进程退出
    中断 --> 更新中: 继续
    已完成 --> [*]
    已停止 --> [*]
    已拒绝 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
|---|---|---|---|
| 当前版本 | 安装完成或更新闭合 | 历史最后一条记录决定当前版本 | `t3os info`、`t3os update` |
| 已通知 | `SessionStart` 调 `t3os update --notice` | 每天最多查询一次 GitHub；用户拒绝后不再提示该版本 | `t3os update told`、`t3os update declined <version>` |
| 更新中 | `t3os update start <NEW>` | 记录目标 commit，必须先核对发布 tag 与 OLD/NEW diff | 应用文件、备份、`t3os update done` 或 `stopped` |
| 中断 | Agent 在更新中退出 | 历史留下 `update-started` 无闭合；下个会话会提示 | 先问用户是否仍有 Agent 在更新，再继续或停止 |
| 已完成/已停止 | `done` 或 `stopped` | `done` 需要 JSON 列出 `applied/skipped/kept/pending/doctor` | 查看 `t3os info`，按 `pending` 处理重启等事项 |

```mermaid
flowchart TD
    accTitle: 防火墙如何判定新连接
    A([新连接]):::entry --> B{已建立或相关}:::core
    B -->|是| C[放行]:::ok
    B -->|否| D{本机或 tailnet}:::core
    D -->|是| C
    D -->|否| E{私网地址}:::core
    E -->|是| C
    E -->|否| F{公网白名单端口}:::core
    F -->|是| C
    F -->|否| G[拒绝并计数]:::danger
```

`firewall.nft` 的顺序很重要：先放行 `ct state established,related`，再放行 `lo` 与 `tailscale0`，再信任 `10/8`、`172.16/12`、`192.168/16` 和 `fc00::/7`，最后才按原始目标端口匹配 `public_tcp` 与 `public_udp`。用 `ct original proto-dst` 而不是 `dport`，是为了在 Docker 做 DNAT 之后仍能按用户最初访问的端口判断，避免 `docker run -p` 绕过公网白名单。`net-watchdog` 每 2 分钟检查网关、1.1.1.1 和 HTTPS；失败计数在 `/run`，第 2/6 次执行 `netplan apply`，第 4 次同时重启 `tailscaled`，但不会重启 PC。

`stick/root/usr/local/bin/t3os` 的历史记录与未完成更新识别，注释为讲解补充，节选：

```python
def open_start(entries: List[dict]) -> Optional[dict]:
    """找一次没有结束记录的更新开始。"""
    start = None
    for entry in entries:
        kind = entry.get("kind")
        start = entry if kind == "update-started" else None if kind in ("updated", "update-stopped") else start
    return start

def append(entry: dict) -> None:
    """追加一行记录。文件只追加，掉电写坏的一行保持原样。"""
    text = HISTORY.read_bytes()
    line = ("" if text.endswith(b"\n") or not text else "\n") + json.dumps(entry) + "\n"
    done = subprocess.run(["sudo", "-n", "tee", "-a", str(HISTORY)], input=line.encode(),
                          stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if done.returncode:
        raise Stop(f"Could not write {HISTORY}: {done.stderr.decode(errors='replace').strip()}")
    title = subprocess.run([str(RELEASE_TEXT)], capture_output=True, text=True).stdout.strip() if RELEASE_TEXT.exists() else ""
    if title:  # 登录屏幕显示当前版本
        subprocess.run(["sudo", "-n", "sh", "-c", 'sed -i "s|^t3os .*|t3os $1|" /etc/issue && agetty --reload', "sh", title],
                       capture_output=True)
```

```mermaid
flowchart TD
  accTitle: 历史记录如何检查、追加与容错读取
  N0["open_start()"]
  N1["JSONL 历史文件"]
  N2["append()"]
  N3["history()"]
  N4["坏行"]
  N0 -->|"按记录顺序判断"| N1
  N2 -->|"sudo tee -a 追加"| N1
  N3 -->|"顺序读取"| N1
  N1 -->|"保留写坏的行"| N4
  N3 -->|"跳过并计数"| N4
```

历史文件是 append-only 的 JSONL，首启还会在修正时间后 `chattr +a`。`open_start()` 只按记录顺序判断是否有未闭合的 `update-started`，不依赖时间戳，因为构建时时钟可能是错的，掉电也可能留下半行。`append()` 用 `sudo tee -a` 追加，写坏的行保留原样，`history()` 读取时跳过并计数，不会因为一行坏数据让整个更新记录不可读。

`stick/root/etc/t3os/firewall.nft`，注释为讲解补充，节选：

```nft
table inet t3os {
  set public_tcp { type inet_service; flags interval; elements = { 22 } }     # SSH，仅密钥
  set public_udp { type inet_service; flags interval; elements = { 41641 } }  # Tailscale
  set private4 { type ipv4_addr; flags interval; elements = { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 } }
  set private6 { type ipv6_addr; flags interval; elements = { fc00::/7 } }

  chain guard {
    ct state established,related accept
    iifname { "lo", "tailscale0" } accept
    ip saddr @private4 accept
    ip6 saddr @private6 accept
    # 链路本地地址只放行 DHCPv6 与 mDNS
    ip6 saddr fe80::/10 udp dport { 546, 5353 } accept
    meta l4proto { icmp, ipv6-icmp } accept
    # 用原始目标端口判断，避免 Docker 改写端口后绕过规则
    meta l4proto tcp ct original proto-dst @public_tcp accept
    meta l4proto udp ct original proto-dst @public_udp accept
    counter reject with icmpx admin-prohibited
  }
  chain input { type filter hook input priority filter; policy accept; jump guard; }
  chain forward { type filter hook forward priority filter; policy accept; jump guard; } # 容器流量
}
```

这份规则明确承认“私网是可信的”：同一办公室或家庭网络里的人可以访问 Agent 启动的服务。文档建议在办公室或宿舍用 `t3 up --no-lan` 关掉 T3 Code 的局域网监听，或把私网换成独立 VLAN。它也不使用 `ufw`，因为 ufw 不覆盖 Docker 发布的端口。

#### 设计与实践

| 适用条件 | 代价 | 更简单的替代 | 最小实现必须保留的契约 | 边界测试与预期结果 |
|---|---|---|---|---|
| Agent 需要自己检查、报告和更新主机 | 更新没有事务和自动回滚；需要 Agent 读发布说明并保留本地改动 | 只读镜像、不可变基础设施 | 历史 append-only；开始更新先记录；未完成更新可被下个会话识别；CLI 不执行下载内容 | `start` 后崩溃，下个会话看到 UNFINISHED；`done` 缺 `applied` 时拒绝记录 |
| 家庭/实验室专用主机、需要从 tailnet 访问 | 同网段可访问 Agent 服务；公网只放 22 与 41641 | Tailscale-only、独立 VLAN、每服务显式 ACL | 用 `ct original proto-dst` 防 Docker 绕过；IPv6 规则同步；防火墙关闭时 doctor 只警告 | 公网访问未列端口被 reject；私网可访问；`docker run -p` 不能绕过白名单 |

#### 子系统设计与实践

| 分工 | 共同保证 | 设计取舍 | 可迁移实践 | 验证 |
|---|---|---|---|---|
| CLI 记录、doctor 诊断、watchdog 修复、防火墙限制入站 | 机器可被 Agent 自己运维，同时保留可读的审计轨迹和公网最小暴露面 | 用“记录 + 人工/Agent 决策”替代自动更新脚本；用私网信任换取零配置访问 | 把“诊断”和“变更”分开；把历史写成只追加日志；把网络策略写成可 reload 的声明式规则 | `tests/test_t3os.py`、`tests/test_doctor.py`、`tests/test_firewall.py` 覆盖记录、检查与规则；VM 测试不覆盖 Wi-Fi、Tailscale join、真实固件与 `desktop.sh` |

## 核心运行链路

### 链路一：从构建到安装完成

```mermaid
sequenceDiagram
    accTitle: 从构建到安装完成的时序
    box 设置机与 USB
        participant S as build.sh
        participant U as USB 启动
    end
    box 目标机安装器
        participant E as early.sh
        participant I as Ubuntu 安装器
        participant L as late.sh
        participant D as 目标磁盘
    end
    S->>U: 写入定制 ISO
    U->>E: GRUB 启动
    E->>E: 排除 USB 与 SD 卡
    alt 磁盘安全
        E->>I: 改写目标盘占位符
        I->>D: 离线安装系统
        I->>L: 安装后执行
        L->>D: 写入 root 与凭据
        D-->>L: 完成
        L-->>I: 返回
        I-->>U: 安装结束
    else 磁盘不安全
        E-->>U: 停止并提示
    end
```

构建与写盘是同步的；`early.sh` 的检查也是同步的，任何不确定都直接走失败分支，不会进入安装。状态提交点有三处：`/autoinstall.yaml` 被改写、Ubuntu installer 把系统写到 `/target`、`late.sh` 启用 systemd 服务。失败责任方分别是设置机（构建失败）、安装器前端（选盘失败）和 installer（落盘失败，`screen.sh failed` 显示错误）。

### 链路二：首次启动如何收敛

```mermaid
sequenceDiagram
    accTitle: 首次启动如何收敛到 ready
    box 系统级
        participant S as systemd
        participant F as t3os-firstboot
        participant D as storage.sh
        participant P as packages.sh
    end
    participant T as tools 后台
    participant R as 重启
    S->>F: 启动服务
    F->>D: step storage
    D-->>F: 写 storage.done
    F->>F: step name online record
    F->>P: step packages
    P-->>F: 写 packages.done
    F->>T: 后台 step tools
    F->>F: try_step desktop claude codex t3code
    T-->>F: 完成或失败
    alt 有失败且未超时
        F-->>S: exit 1
        S->>F: 20 秒后重启
    else 全部通过或超过十分钟
        F->>R: 写 done 并重启
    end
```

`storage`、`name`、`record`、`packages` 是同步步骤，`tools` 在后台跑，其余工具步骤顺序执行，所以同一时刻最多两项安装重叠。失败步骤不会阻塞已经完成的步骤；systemd 20 秒后重启，`step()` 跳过已有 `.done` 的步骤。超过 10 分钟重试窗口后，首启写全局 `done`、显示 incomplete 并重启，把剩余问题留给 SSH 与 `t3os guide`。

### 链路三：Agent 获取屏幕并截图

```mermaid
sequenceDiagram
    accTitle: Agent 获取屏幕并截图
    box Agent 进程
        participant A as Agent 会话
        participant M as desktop_mcp
    end
    box 用户级服务
        participant G as t3os-space 守护
        participant X as Xvnc 与窗口
    end
    participant V as 人类观看者
    A->>M: screen_info
    M->>G: create key label
    G->>X: 启动 Xvnc 与窗口
    X-->>G: X socket 就绪
    G-->>M: n display port
    M-->>A: DISPLAY 与观看方式
    A->>M: screenshot
    M->>X: import 根窗口
    X-->>M: PNG 字节
    M-->>A: image 内容块
    V->>X: VNC 观看或接管
```

`screen_info` 是第一次 GUI 调用，MCP 在锁内创建屏幕，守护进程等 X socket 出现后返回 `n/display/port`，并把 `by-key/<key>` 原子写入。`screenshot` 是同步的 `import` 子进程，返回 PNG 后由 MCP 包成 `image/png` content block。人通过 VNC 观看是独立连接，不经过 MCP；`tailscale serve` 把端口映射到 tailnet，没有 tailnet 时用 SSH 隧道。

### 链路四：会话结束后的保留与销毁

```mermaid
sequenceDiagram
    accTitle: 会话结束后屏幕的保留与销毁
    participant M as desktop_mcp
    participant G as t3os-space 守护
    participant W as Spaces 等待表
    participant N as 新会话连接
    M->>G: 关闭连接
    G->>W: release 并摘掉 by-key
    alt 同 key 三十分钟内回来
        N->>G: create 同 key
        G->>W: take_back
        W-->>N: 复用原屏幕
    else 等待超时
        G->>G: sweep 并停止 slice
        G-->>N: 销毁并释放编号
    end
```

连接关闭时，`Session.handle()` 的 `finally` 调用 `release()`。如果有 session key 且 X server 仍在，守护进程进入等待：删掉正式 `by-key`，写 `.n` 文件，等 30 分钟；同 key 的新连接通过 `take_back()` 复用原屏。超时后 `destroy()` 先摘映射，再 sweep 该 display 上由 shell 启动的应用，再停 slice、撤 tailscale 转发、删 Chrome profile 和 X socket，最后把编号放回队尾。守护进程重启时不会恢复旧屏，MCP 检测到连接断开后会创建新的空屏并提示 Agent 重新启动应用。

## 关键机制与设计取舍

### 机制：擦盘守卫的“先拒绝、后写入”

读图目标：看清自动安装与显式 `ERASE` 两条路径在什么条件下才会走到“写入目标盘”。

```mermaid
flowchart TD
    accTitle: early.sh 如何决定是否允许擦盘
    A([启动安装器]):::entry --> B{找到启动盘}:::core
    B -->|未知| X[停止并提示]:::danger
    B -->|找到| C{只一块内置盘}:::core
    C -->|多盘| X
    C -->|单盘| D{显式 ERASE}:::core
    D -->|显式| F[允许擦盘]:::warn
    D -->|自动| E{盘为空}:::core
    E -->|有数据| X
    E -->|为空| G[写入目标盘]:::ok
    F --> G
```

源码事实是：`early.sh` 先从 `/sys/dev/block/<maj:min>` 追到启动盘（包括 Ventoy 的 device-mapper 与分区），再从 `lsblk` 里排除启动盘、USB、SD 卡和小于 100 MB 的设备；排序时优先 60 GB 以上的 SSD，其次才是容量。自动安装要求每块内置盘都没有子分区、`wipefs` 也没有签名；显式 `t3os.erase` 绕过空盘检查，但要求只有一块内置盘。`/autoinstall.yaml` 只在最后一步被改写。设计推断是：把“是否允许擦盘”编码成启动菜单选择，而不是交互问答，是为了让无人值守安装也能保留一个明确的、需要人手确认的“破坏性开关”。

```sh
# 只有显式 ERASE 才允许覆盖有数据的磁盘；自动路径对探测失败也保守拒绝
if ! grep -Eq '(^| )t3os\.erase( |$)' /proc/cmdline; then
  for disk in $names; do
    children=$(lsblk -nro NAME "/dev/$disk")
    signatures=$(wipefs --no-act --noheadings --output TYPE "/dev/$disk") || signatures=unreadable
    [ "$children" != "$disk" ] || [ -n "$signatures" ] || continue
    [ "$names" = "$target" ] || several DISKS-NOT-EMPTY "THIS PC HAS SEVERAL DISKS, AND ONE HAS DATA ON IT"
    stop DISK-NOT-EMPTY "THIS PC ALREADY HAS DATA ON ITS DISK" "$(describe "$disk") is not empty." \
      "If t3os just finished installing: remove the USB drive, and press Ctrl+Alt+Del." \
      "If you want to delete everything on this disk and install t3os: press Ctrl+Alt+Del. At the menu, press the down arrow within 5 seconds, and pick ERASE."
  done
elif [ "$names" != "$target" ]; then
  several SEVERAL-DISKS "THIS PC HAS MORE THAN ONE INTERNAL DISK"
fi
config=$(sed "s|@DISK@|/dev/$target|" /autoinstall.yaml)
printf '%s\n' "$config" >/autoinstall.yaml
```

```mermaid
flowchart TD
  accTitle: 擦盘守卫如何先拒绝后写入
  N0["擦盘守卫"]
  N1["启动盘伪装"]
  N2["wipefs 失败"]
  N3["多盘"]
  N4["/autoinstall.yaml"]
  N5["installer"]
  N0 -->|"检查启动盘伪装"| N1
  N0 -->|"执行 wipefs"| N2
  N2 -->|"失败视为不可证明为空"| N0
  N0 -->|"多盘时直接拒绝"| N3
  N0 -->|"拒绝先于改写"| N4
  N4 -->|"拿不到磁盘路径"| N5
```

竞态边界主要有三个：启动盘本身可能伪装成普通 SATA SSD（测试覆盖了这种情形）；`wipefs` 可能因权限或设备忙返回失败，实现把它当作“不可证明为空”；`ERASE` 不能询问用户选哪块盘，所以多盘时直接拒绝。==任何拒绝都发生在改写 `/autoinstall.yaml` 之前==，因此 installer 拿不到可擦除的磁盘路径。::warning[ISO、USB 与 `.cache` 携带 Wi-Fi 密码、Tailscale key 和 SSH host key，不能当作公开镜像分发]

### 机制：首启步骤戳与失败重试

读图目标：理解一个步骤失败后，机器如何在“继续重试”和“放弃并留下可修复状态”之间切换。

```mermaid
stateDiagram-v2
    accTitle: 首启步骤的生命周期
    [*] --> 首启运行
    首启运行 --> 步骤成功: 写完成戳
    步骤成功 --> 首启运行: 下一步
    首启运行 --> 步骤失败: 任一步失败
    步骤失败 --> 等待重启: 未超时
    步骤失败 --> 未完成: 超十分钟
    等待重启 --> 首启运行: 跳过完成戳
    首启运行 --> 已就绪: 全部成功
    已就绪 --> [*]
    未完成 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
|---|---|---|---|
| 首启运行 | systemd 启动且无全局 `done` | 依次执行步骤，每个步骤检查自己的 `.done` | 查看控制台状态、`journalctl -u t3os-firstboot` |
| 步骤成功 | 步骤函数返回 0 | `sync` 后才写完成戳 | 下一次启动跳过该步骤 |
| 步骤失败 | 任一步返回非零 | 失败名进入 `failed[]`；`try_step` 不立即中断其他步骤 | 读 `/var/lib/t3os/<step>.log` |
| 等待重启 | 失败且 `retry` 戳未超过 10 分钟 | 退出码 1，systemd 20 秒后重启 | 等待自动重试，或修复网络/包源 |
| 未完成 | 失败且超过 10 分钟 | 写全局 `done`，控制台显示 incomplete，重启 | SSH 登录后手工重跑失败步骤 |
| 已就绪 | 全部步骤通过 | 写全局 `done`，清理缓存，重启一次 | 正常使用 |

`step()` 的幂等边界是函数级：它不记录函数内部进度，所以每个步骤都必须能处理“上次做到一半”的状态。`storage.sh` 用 `lvs` 判断卷是否已存在，`repair_packages()` 在每次首启开始先 `dpkg --configure -a` 并重装 `reinstreq` 的包，`record()` 先 `chattr -a` 再改首行时间再 `chattr +a`。这些都不是通用事务，而是针对具体副作用写的幂等补丁。

```bash
step() {
  current=$1
  if [[ ! -e $state/$1.done ]]; then
    status "$2"
    "$1" 2>&1 | tee "$state/$1.log"
    sync # 掉电不能让完成戳先于实际工作落盘
    touch "$state/$1.done"
  fi
  finished+=("${2% (*)}")
}

failed=()
try_step() {
  step "$@" & # 用 if 包住会关闭 set -e
  if wait $!; then finished+=("${2% (*)}"); else failed+=("$1"); fi
}
```

```mermaid
flowchart TD
  accTitle: 重试窗口如何决定重启或结束
  N0["步骤失败"]
  N1["retry 戳"]
  N2["find -mmin +10"]
  N3["systemd 重启"]
  N4["done 完成戳"]
  N5["incomplete 状态"]
  N0 -->|"留下 retry 戳"| N1
  N1 -->|"按 10 分钟判断"| N2
  N2 -->|"窗口内退出 1"| N3
  N3 -->|"重启后重试"| N0
  N2 -->|"窗口外写 done"| N4
  N4 -->|"留下 incomplete 状态"| N5
```

重试窗口是时间而不是次数，因为一次失败的下载可能已经耗掉几分钟；`retry` 戳用 `find -mmin +10` 判断是否超过 10 分钟。窗口内退出 1 让 systemd 重启，窗口外写 `done` 并留下 incomplete 状态。这样既不会因为一个被墙的站点永远卡住首启，也不会在短暂网络抖动时过早放弃。::principle[每个步骤先 sync 再写完成戳，完成戳只能代表已经落盘的工作]

### 机制：每会话屏幕的所有权与回收

读图目标：看清屏幕编号、`by-key` 映射、等待表和 slice 在创建、断连、重连、销毁时如何变化。

```mermaid
stateDiagram-v2
    accTitle: 每会话屏幕的生命周期
    [*] --> 空闲
    空闲 --> 创建中: create
    创建中 --> 运行中: Xvnc 就绪
    创建中 --> 已销毁: 启动失败
    运行中 --> 等待会话: 连接关闭
    等待会话 --> 运行中: 同会话重连
    等待会话 --> 已销毁: 等待超时
    运行中 --> 已销毁: 守护重启
    已销毁 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
|---|---|---|---|
| 空闲 | 编号在 `Spaces.free` 中 | 新屏幕优先用从未用过的编号，其次用释放最久的 | `t3os-space list` |
| 创建中 | `create` 预留编号 | 启动 Xvnc、Openbox、panel；失败则 `destroy` | 查看守护日志 |
| 运行中 | X socket 与端口就绪 | `by-key/<key>` 指向 display；`t3os-space-N.slice` 限制 6G 内存、1G swap | 使用 `screen_info`、`screenshot`、`launch` |
| 等待会话 | 连接关闭且同 key 可能回来 | 摘掉正式 `by-key`，写 `.n` 文件；最多 3 个等待屏幕 | 同 key 新连接自动 `take_back` |
| 已销毁 | 超时、启动失败或守护重启 | 先 sweep 应用，再停 slice、撤转发、删 profile 与 socket，最后归还编号 | 新会话获得空屏幕 |

`Spaces.live` 只存活动屏幕，`Spaces.free` 记录可用编号，`Spaces.keys` 记录编号到 session key，`Spaces.waiting` 记录等待中的事件。销毁顺序是这段设计里最关键的约束：先摘 `by-key`（新 shell 不再拿到这个 display），再 `sweep()` 找到并终止仍在该 display 上的用户进程，再停 slice（Xvnc、Openbox、panel 和 `launch` 启动的应用），再撤 `tailscale serve`，删 Chrome profile 和 X socket，最后才把编号放回 `free`。如果顺序反过来，新屏幕可能拿到旧编号时旧进程还在往这个 display 上启动应用。

```python
def destroy(self, n: int) -> None:
    key = self.keys.pop(n, "")
    if key:
        with self.lock, contextlib.suppress(FileNotFoundError), open(f"{BY_KEY}/{key}") as f:
            if f.read() == f"{display(n)}\n":
                os.remove(f.name)
    # 先停 shell 启动的应用，再停 slice 和 X server，最后才归还编号
    sweep(n, key)
    subprocess.run(["systemctl", "--user", "stop", f"t3os-space-{n}.slice"], capture_output=True)
    self.shared.discard(n)
    self.share()
    shutil.rmtree(f"{HOME}/.cache/t3os/spaces/{n}", ignore_errors=True)
    if os.path.exists(x_socket(n)):
        os.remove(x_socket(n))
    with self.lock:
        self.live.pop(n, None)
        self.free[n] = None  # 排到最后，脚本可能还持有这个 DISPLAY
```

```mermaid
flowchart TD
  accTitle: 会话进程如何安全查找与回收
  N0["sweep()"]
  N1["/proc environ"]
  N2["父进程链"]
  N3["t3os-space-N.slice"]
  N4["其他 Agent"]
  N5["pidfd_open"]
  N6["/proc stat"]
  N7["发信号"]
  N0 -->|"查 DISPLAY 环境变量"| N1
  N1 -->|"向上找 session key"| N2
  N0 -->|"排除 slice 内进程"| N3
  N0 -->|"排除其他 Agent"| N4
  N0 -->|"发信号前打开"| N5
  N0 -->|"读取启动时间"| N6
  N5 -->|"发信号用 pidfd"| N7
  N6 -->|"核对启动时间"| N7
  N0 -->|"向目标发信号"| N7
```

`sweep()` 通过 `/proc/<pid>/environ` 找 `DISPLAY=:10N` 或 `:10N.0` 的进程，并沿父进程向上找到同一 session key 的 shell 循环；它排除在 `t3os-space-N.slice` 里的进程（这些会随 slice 停止），也排除启动了其他 Agent 的进程。发信号时用 `pidfd_open` 和 `/proc/<pid>/stat` 的启动时间双重校验，避免 PID 复用误杀。

```python
def signal_if_same(pid: int, started: str, sig: int) -> None:
    """只在 pid 仍是同一启动时刻的进程时发信号，pidfd 防止 PID 复用误杀。"""
    try:
        fd = os.pidfd_open(pid)
    except OSError:
        return
    try:
        with open(f"/proc/{pid}/stat", errors="replace") as f:
            if f.read().rsplit(")", 1)[1].split()[19] == started:
                signal.pidfd_send_signal(fd, sig)
    except OSError:
        pass
    finally:
        os.close(fd)
```

```mermaid
stateDiagram-v2
  accTitle: 屏幕保留与失效的状态变化
  state "Agent 运行" as N0
  state "Agent 结束" as N1
  state "屏幕保留" as N2
  state "同 key 启动" as N3
  state "旧屏幕失效" as N4
  state "MCP 告知旧屏消失" as N5
  N0 --> N1 : Stop 或空闲 2-8 分钟
  N1 --> N2 : 保留屏幕与登录态
  N2 --> N3 : 下一条消息到达
  N3 --> N0 : Agent 重新运行
  N0 --> N4 : 守护进程重启
  N4 --> N5 : 旧屏幕无法恢复
  N5 --> N0 : 重新启动应用
```

这里的设计取舍是“保留 30 分钟但不保留状态”：T3 Code 会在 Stop 后或空闲 2–8 分钟结束 Agent，下一条消息又用同一个 key 启动，所以保留屏幕能让浏览器登录态和页面继续存在；但守护进程重启时旧屏幕无法恢复，MCP 会明确告诉 Agent“旧屏消失，重新启动应用”，而不是假装还在。::warning[`/tmp` 是所有账户可写的共享目录，`t3os-space` 与 MCP 都必须校验目录所有者并拒绝符号链接]

### 机制：MCP 工具契约与屏幕恢复

读图目标：看清一次 `tools/call` 在连接有效、守护重启、工具失败三种情况下分别返回什么。

```mermaid
sequenceDiagram
    accTitle: MCP 工具调用与屏幕恢复
    participant A as Agent
    participant M as desktop_mcp
    participant G as t3os-space 守护
    participant X as Xvnc
    A->>M: tools/call screenshot
    alt 连接有效
        M->>X: import 根窗口
        X-->>M: PNG
        M-->>A: image 内容块
    else 守护重启或 X 退出
        M->>M: drop 旧连接
        M->>G: create 新屏幕
        G->>X: 启动空屏幕
        G-->>M: 新 display
        M-->>A: 提示旧屏已消失
    end
    Note over M: 工具异常返回 isError 结果
```

`serve()` 把每个 `tools/call` 放到独立线程，因此 `wait` 不会阻塞 `screenshot`；`space` 和 `notices` 由 `lock` 保护。`call()` 捕获工具函数的所有异常，返回 `{"content": [...], "isError": true}`，而未知方法走 JSON-RPC `-32601`。`daemon()` 只在 `create` 时自动重试一次；其他操作遇到连接断开会抛错，提示 Agent 重新调用 `screen_info`。`display()` 在每次使用前检查 `owned()` 与 X socket，`screenshot()` 在截图前后比较 `current()`，如果屏幕在截图期间被替换，会返回错误而不是把旧图当作新图。::success[协议测试验证了 `tools/list` 的 schema、工具错误的 `isError` 结果、未知方法的 `-32601`，以及屏幕替换时的截图错误]

```python
def daemon(msg: dict, retry: bool = True) -> dict:
    """在当前会话的守护进程连接上发一个请求；首次使用时创建屏幕。调用方必须持锁。"""
    if "conn" not in space:
        try:
            owner = os.lstat(SPACES)
        except OSError:
            owner = None
        # /tmp 所有账户可写：只信任当前用户拥有、且不是符号链接的目录
        if owner and (not stat.S_ISDIR(owner.st_mode) or owner.st_uid != os.getuid()):
            raise RuntimeError(f"{SPACES} does not belong to this user. Remove it (sudo rm -rf {SPACES}), "
                               f"then run: systemctl --user restart t3os-spaced")
        conn = socket.socket(socket.AF_UNIX)
        try:
            conn.connect(f"{SPACES}/ctl.sock")
        except OSError as error:
            conn.close()
            raise RuntimeError(f"the screen service does not answer ({error}). After a start of the PC it "
                               "can need 40 seconds. Wait, then try again.") from None
        space["conn"], space["io"] = conn, conn.makefile("rw")
    try:
        space["io"].write(json.dumps(msg) + "\n")
        space["io"].flush()
        line = space["io"].readline()
        if not line:
            raise ConnectionError("the t3os-space daemon closed the connection")
    except OSError:
        drop()  # 守护进程重启会删除旧屏幕；丢掉旧连接
        if msg["op"] != "create" or not retry:
            raise RuntimeError("this session has no screen now. t3os-spaced restarted and "
                               "removed it. Call screen_info for a new screen.")
        return daemon(msg, retry=False)  # 只有 create 允许重试一次
    reply = json.loads(line)
    if "error" in reply:
        raise RuntimeError(reply["error"])
    return reply
```

```mermaid
sequenceDiagram
  accTitle: 工具失败与协议失败如何区分
  participant N0 as "Agent"
  participant N1 as "MCP 进程"
  participant N2 as "host"
  N0 ->> N1 : 调用工具
  N1 ->> N0 : isError：超时/无窗口/屏幕被替换
  N2 ->> N1 : 发送 JSON-RPC 请求
  N1 ->> N2 : JSON-RPC error：请求不合法
```

设计选择是“工具失败可读、协议失败可辨、屏幕失效显式”：Agent 能从 `isError` 文本里知道是超时、无窗口还是屏幕被替换；host 能从 JSON-RPC error 里区分请求不合法。代价是 MCP 进程需要维护会话状态、锁和连接；Codex 每个线程保留一个 MCP 进程，仓库文档估计每个约 15 MB，因此实现刻意只用标准库、避免导入 `inspect` 等重模块。材料未说明不同 Codex 版本是否始终在 `_meta.threadId` 中提供线程 ID；缺失时 `session["key"]` 为空，屏幕仍可创建，但 `agent-shell.sh` 无法通过 `by-key` 绑定 shell。

## 实践建议与设计启示

### 最小接入路径

```mermaid
flowchart TD
    accTitle: 最小接入路径与文件
    A([build.env 配置]):::entry --> B[[stick build.sh]]:::core
    B --> C[[stick flash.sh]]:::core
    C --> D([目标机首次启动]):::entry
    D --> E[[t3os-firstboot]]:::core
    E --> F[[stick desktop.sh]]:::core
    F --> G([Agent 可用屏幕]):::ok
```

上手机器需要三样东西：设置机上的 `~/.config/t3os/build.env`、仓库里的 `stick/` 脚本、以及目标机首启后的 SSH 可达。`setup/PLAYBOOK.md` 是给设置机 Agent 的操作手册；`stick/desktop.sh` 是设置机通过 SSH 更新屏幕服务、生成 VNC 密码、注册 MCP 的脚本，主要给旧版本机器和需要重装屏幕的场景用。新装机器在首启的 `desktop` 步骤里已经会调用 `t3os-desktop-setup --enable-services`。

`build.env` 的字段与最小命令，注释为讲解补充，节选：

```bash
# 字段来自 stick/build.sh 的受支持列表；环境变量会覆盖配置文件
SSH_KEYS_FILE=/Users/you/.config/t3os/authorized_keys
T3OS_USER=you
T3OS_HOSTNAME=t3os-1
T3OS_TIMEZONE=Asia/Shanghai
T3CODE_CHANNEL=stable
WIFI_SSID="Home Network"
WIFI_PASS_FILE=/Users/you/.config/t3os/secrets/wifi
T3OS_LAYER=none  # 不下载 package layer，首启联网安装更多包

T3OS_CONFIG=~/.config/t3os/build.env stick/build.sh
stick/flash.sh diskN 'SanDisk Ultra 28.6G'
```

```mermaid
flowchart TD
  accTitle: 最小接入路径的配置与人工步骤
  N0["最小接入路径"]
  N1["T3OS_LAYER 设为 none"]
  N2["首启联网下载更多包"]
  N3["WIFI_PASS_FILE"]
  N4["TS_AUTHKEY_FILE"]
  N5["文件传密钥"]
  N6["stick/flash.sh"]
  N7["用户确认与 Terminal 写入"]
  N0 -->|"选择构建方式"| N1
  N1 -->|"代价是首启下载更多包"| N2
  N0 -->|"配置密钥文件"| N3
  N0 -->|"配置密钥文件"| N4
  N3 -->|"避免进入命令行与历史"| N5
  N4 -->|"避免进入命令行与历史"| N5
  N0 -->|"执行烧录"| N6
  N6 -->|"确认目标盘并人工写入"| N7
```

`T3OS_LAYER=none` 让构建不依赖约 1.2 GB 的 package layer；代价是首启要联网下载更多包。`WIFI_PASS_FILE` 和 `TS_AUTHKEY_FILE` 用文件传密钥，避免出现在命令行与 shell 历史里。`stick/flash.sh` 需要用户确认目标盘；在 macOS 上原始磁盘写入只能在 Terminal 里完成，仓库的 playbook 明确要求把这一步交给人。

### 部署边界

```mermaid
flowchart TD
    accTitle: 运行边界与部署组件
    subgraph Setup[设置机]
        A[build 与 flash]:::core
        B[desktop.sh]:::core
    end
    subgraph Target[目标机]
        C[系统级 systemd]:::core
        D[用户级 systemd]:::core
        E[(磁盘与 /tmp)]:::store
        F[Agent 进程]:::async
    end
    G[GitHub 与安装器]:::external
    H[VNC 与 tailnet]:::external
    A -->|USB| C
    B -->|SSH| D
    C --> E
    D --> E
    D --> F
    F -->|MCP 调用| D
    G --> C
    H --> D
```

部署边界有三层：设置机只负责构建和写盘；目标机的系统级 systemd 负责首启、网络、防火墙、内核检查；用户级 systemd 负责 `t3os-spaced`、屏幕服务、T3 Code 和 Agent 进程。所有 Agent 以同一个登录用户运行，共享 `/home` 与 `/tmp`，没有 per-agent 文件系统隔离；屏幕隔离只解决“鼠标键盘不互相抢”和“Chrome profile 不串”，不解决恶意 Agent 读其他 Agent 凭据的问题。==安全边界必须放在“这台机器只给 Agent 用”这个部署前提上==。::warning[仓库明确说明磁盘不加密、Agent 拥有免密码 sudo、可以读取其他 Agent 的登录文件]

### 选型决策

```mermaid
flowchart TD
    accTitle: 什么时候应该使用 t3os
    A([准备专用主机]):::entry --> B{必须擦除整盘}:::core
    B -->|否| X[不适合 t3os]:::danger
    B -->|是| C{只运行 Agent}:::core
    C -->|否| X
    C -->|是| D{x86 与 DHCP}:::core
    D -->|否| X
    D -->|是| E{需要图形屏幕}:::core
    E -->|否| F[可只保留首启]:::ok
    E -->|是| G[启用屏幕与 MCP]:::ok
```

适用条件是：愿意整盘擦除的 x86_64 专用主机，建议 8 GB RAM、128 GB 以上磁盘，安装网络支持 DHCP；需要 GUI 时启用屏幕与 MCP。不适用：只有一台电脑、需要保留原系统数据、ARM、VPS（安装器依赖 DHCP，很多租用服务器没有）、笔记本/老旧 PC（仓库未测试），以及需要磁盘加密或合规隔离的环境。0.0.8 仍是 alpha，仓库文档明确列出没有回滚、没有备份、没有 VPS、没有磁盘加密、只支持一块内置盘。

### 排障决策：Agent 没有屏幕

```mermaid
flowchart TD
    accTitle: Agent 无屏幕时的排查顺序
    A([Agent 无屏幕]):::entry --> B{列出屏幕}:::core
    B -->|无| C{服务是否运行}:::core
    C -->|否| D[启动守护服务]:::warn
    C -->|是| E[查看守护日志]:::warn
    B -->|有| F{新 shell 有显示}:::core
    F -->|无| G[查会话映射]:::warn
    F -->|有| H[查 Xvnc 与转发]:::warn
```

先运行 `t3os-space list` 看守护进程是否有活动屏幕；没有输出时检查 `systemctl --user status t3os-spaced` 与 `journalctl --user -u t3os-spaced`。有屏幕但 shell 里 `echo "$DISPLAY"` 为空，检查 `/tmp/t3os-spaces/by-key` 是否有当前 session key，以及 X socket 是否真实存在；MCP 的 `screen_info` 会给出当前 display 和观看方式。如果 daemon 被重启，旧屏幕会被销毁，MCP 下一次调用会创建新的空屏；需要重新启动浏览器或应用。`stick/desktop.sh` 重启 `t3os-spaced` 前会检查活动屏幕，除非设置 `FORCE=1`，否则不会在有 Agent 屏幕时重启。

### 排障决策：首启未完成

```mermaid
flowchart TD
    accTitle: 首启未完成时的排查顺序
    A([首启未完成]):::entry --> B{屏幕显示失败步骤}:::core
    B -->|有| C[读步骤日志]:::warn
    B -->|无| D{检查 done 戳}:::core
    D -->|缺失| E[查看 systemd 状态]:::warn
    D -->|存在| F[检查历史与 doctor]:::warn
    C --> G[修复后重启服务]:::ok
    E --> G
    F --> H[按诊断结果处理]:::ok
```

控制台会显示当前步骤和最后一行错误；日志在 `/var/lib/t3os/<step>.log`，服务日志用 `journalctl -u t3os-firstboot`。如果失败步骤是下载或包安装，先检查网络、DNS、时钟与包源；修复后可以直接重启服务，已完成的步骤会跳过。如果是 `incomplete` 状态，说明重试窗口已过，`/var/lib/t3os/done` 已存在；文档给出的重跑方式是删除 `done` 与 `tools.done` 后启动服务，但这会再次重启机器，应先让 Agent 收尾。`t3os-doctor` 能检查时钟、网络、Tailscale、工具、屏幕与防火墙，但它是诊断器，不会替用户修复。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
|---|---|---|---|
| 自动安装不能误擦有数据的盘 | 先验证目标，再改写破坏性配置；探测失败按失败处理 | 云主机或 PXE 场景要换成实例 ID/卷 ID 校验，不能依赖本地 `lsblk` | 空盘通过、有签名盘拒绝、多盘 `ERASE` 拒绝、启动盘永不被选 |
| 首启可能掉电、站点不可达 | 每步幂等；先 `sync` 再写完成戳；重试用时间窗口而非次数 | 步骤函数要针对副作用写幂等补丁；没有 systemd 时用外部调度器重启 | 中途杀进程后重启跳过已完成步骤；失败超时后进入 incomplete 且 SSH 可用 |
| 多个 Agent 会话并行，需要私有 GUI | 资源所有权绑定连接/session key；连接关闭先摘映射；销毁前先停进程再释放编号 | 用容器/VM 替代 Xvnc 时保留“先摘映射、再销毁、最后释放编号”的顺序；没有 VNC 时去掉 tailscale 转发 | 旧连接关闭后同 key 重连复用原屏；超时销毁后新会话拿同一编号不继承旧 profile |
| MCP 工具失败要让 Agent 能恢复 | 工具异常返回 `isError` 结果；协议错误只给未知方法/非法请求；状态失效显式提示 | 非 MCP 协议可以换成 HTTP 状态码或任务结果对象，但保留“可读失败原因 + 是否可重试” | 未知工具返回 `isError`；未知方法返回 `-32601`；屏幕被替换时截图报错 |
| Agent 自己执行更新，需要可审计 | 历史 append-only；开始先记录；未完成更新可被下个会话识别；CLI 不执行下载内容 | 用包管理器事务或 GitOps 时可减少手工步骤，但保留开始/结束记录与本地改动清单 | `start` 后崩溃，下个会话看到 UNFINISHED；`done` 缺 `applied` 时拒绝记录 |
| 专用主机暴露在家庭/实验室网络 | 公网默认拒绝新连接；私网与 tailnet 可信但显式声明；用原始目标端口防 Docker 绕过 | 多租户环境不能信任私网，需要按服务 ACL 或独立 VLAN；IPv6 规则要同步维护 | 公网访问未列端口被拒；私网可达；`docker run -p` 不能绕过白名单 |

### 已知限制与未验证边界

- 仓库标注 early alpha，没有回滚、没有备份；更新只保存被改文件到 `/var/lib/t3os/backup`，不撤销包更新。
- 磁盘不加密，Agent 拥有免密码 sudo，可以读取其他 Agent 的登录文件；不要在这台机器上登录邮箱、银行或密码管理器。
- 安装器只支持一块内置盘，自动安装要求 DHCP；Wi-Fi 只支持普通 WPA 密码，不支持带登录页的网络；不支持 ARM。
- 仓库文档说明 VM 安装测试未覆盖 Wi-Fi、Tailscale join、真实固件和 `desktop.sh`；硬件兼容性仍以 README 的 Known catches 为准。
- `t3os-doctor` 是只读诊断器，不是强制安全控制；防火墙关闭时它只报 WARN。
- Codex 的 `_meta.threadId` 是否在所有版本都提供，仓库内没有端到端验证；缺失时 shell 无法通过 `by-key` 自动获得私有屏幕。
- 屏幕与 MCP 的测试主要使用 mock、临时 Unix socket 和独立协议行为，不等于完整的 Claude/Codex 视觉交互集成测试。

## 参考来源

### 相关高星 GitHub 仓库

- [pingdotgg/t3code](https://github.com/pingdotgg/t3code)：T3 Code 是本文用例中的客户端，负责把会话派发到 t3os 主机；可对照它如何管理环境、线程与 Agent 会话。
- [TigerVNC/tigervnc](https://github.com/TigerVNC/tigervnc)：提供 `Xvnc` 与 `vncpasswd`；理解每会话屏幕的 VNC 认证、共享和帧率行为需要看它的服务端实现。
- [canonical/subiquity](https://github.com/canonical/subiquity)：Ubuntu Server 安装器与 autoinstall 实现；可对照 `early-commands`、`late-commands`、存储布局和离线安装的边界。
- [jordansissel/xdotool](https://github.com/jordansissel/xdotool)：t3os 的点击、按键、输入和窗口操作依赖它；可了解 XTEST、窗口查询和 Wayland 限制。
- [tailscale/tailscale](https://github.com/tailscale/tailscale)：提供 `tailscale serve` 与 tailnet 访问；可对照 TCP 转发、后台运行和 ACL 模型。
- [systemd/systemd](https://github.com/systemd/systemd)：t3os 使用 user manager、transient unit、slice、timer 与 `Restart=on-failure`；可对照 `systemd-run` 和资源控制语义。

### 相关深度文章与官方资料

- [Model Context Protocol Specification 2025-06-18](https://modelcontextprotocol.io/specification/2025-06-18)：MCP 的 JSON-RPC、能力协商、工具、资源与提示的总体规范，帮助理解 `desktop_mcp.py` 的协议边界。
- [MCP Tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)：说明 `tools/list`、`tools/call`、`inputSchema` 以及 `isError` 与协议错误的区别，对应本文的工具注册与错误语义。
- [Ubuntu Autoinstall configuration reference](https://canonical-subiquity.readthedocs-hosted.com/en/latest/reference/autoinstall-reference.html)：说明 `early-commands`、`late-commands`、`error-commands`、存储布局与离线安装，是理解 `early.sh`/`late.sh` 运行位置的依据。
- [systemd-run manual](https://www.freedesktop.org/software/systemd/man/latest/systemd-run.html)：说明 transient unit、`--slice`、`--unit`、`--expand-environment=no` 与 `ExitType=cgroup` 的语义，对应 `t3os-space` 启动屏幕应用的方式。
- [Tailscale Serve command](https://tailscale.com/docs/reference/tailscale-cli/serve)：说明 `--tcp`、`--bg`、`status --json` 与 `off` 的行为，帮助理解守护进程如何按活动屏幕增删 VNC 转发。
