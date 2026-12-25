---
slug: echo-dot-assist-local-voice-satellite
title: 保留原厂耳朵：echo-dot-assist 本地语音卫星架构剖析
summary: 从原厂 AEC 与唤醒引擎到 ESPHome 协议、局域网仲裁和带自检的 OTA，拆解 echo-dot-assist 如何在旧 Echo 上重建本地语音卫星。
topics:
- open-source
tags:
- architecture
- protocol
- runtime
- state-machine
- streaming
language: zh
status: published
access: free
published_at: 2026-12-25T11:45:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/gamer92000/echo-dot-assist
  references: []
  generated_at: 2026-12-25T12:08:05.125Z
---

# 保留原厂耳朵：echo-dot-assist 本地语音卫星架构剖析

```mermaid
flowchart TD
  accTitle: hassmic 如何接入 Home Assistant
  N0["原厂音频前端"]
  N1["hassmic"]
  N2["ESPHome 原生 API"]
  N3["Home Assistant"]
  N4["多 Echo 仲裁"]
  N5["签名更新"]
  N0 -->|"提供音频输入"| N1
  N1 -->|"通过原生 API"| N2
  N2 -->|"接入"| N3
  N1 -->|"处理"| N4
  N1 -->|"处理"| N5
```

Amazon Echo 的麦克风阵列、**回声消除（AEC）**和唤醒引擎仍然好用，真正把设备锁在云端的是 Alexa 客户端。`echo-dot-assist` 的选择很直接：**只替换 Alexa 客户端**，保留原厂音频前端和 `libpryon.so`，用 C 守护进程 `hassmic` 通过 ESPHome 原生 API 接入 Home Assistant，并自己处理多 Echo 仲裁与签名更新。本文以仓库提交 `eb645e3` 为基准，沿着“唤醒—会话—更新”三条链路，重点解释进程边界、状态归属和失败恢复。

## 核心结论

- **保留前端比重写更划算**：`hassmic` 不重做 AEC、波束成形或唤醒模型，而是消费原厂 `mixer` 的 `micAsr` 流，并把 TTS 写回同一个混音器，借它维持回声参考。

- **权限边界先于功能**：能写 `/system`、改防火墙、安装更新的逻辑留在 root；面向局域网的音频与协议代码运行在低权限守护进程里。

- **会话靠提交点收敛**：`IDLE`、`LISTENING`、`THINKING`、`SPEAKING` 的切换都由 `core_lock` 保护；==正常播完时，真正结束一轮的是播放队列排空，而不是最后一块 PCM==，实现上由 `Q_STOP` 与 `core_pipeline_finish` 提交。

- **验证先于提交**：多 Echo 先广播候选分数再决定由谁应答；更新先由守护进程暂存、root 独立验签安装，再等新版本用带版本号的 `healthy` 自证。

## 背景

先看三条硬约束如何把系统逼到现在的分层。

```mermaid
flowchart TD
  accTitle: 三条硬约束如何落到系统边界
  C1([原厂音频前端]):::entry --> B1[保留 mixer]:::core
  C2([云端 Alexa 依赖]):::entry --> B2[替换客户端]:::core
  C3([局域网暴露面]):::entry --> B3[防火墙与签名]:::core
  B1 --> R([本地语音卫星]):::ok
  B2 --> R
  B3 --> R
```

仓库文档给出的边界很明确：Amazon 的 `mixer` 守护进程拥有音频硬件并运行完整的 `libasp` 前端，包括 AEC、波束成形和麦克风校准；`hassmic` 通过反向得到的 `libmixerAPI.so` C API 成为它的客户端，再把 16 kHz、AEC 之后的音频送给 `libpryon.so` 或 microWakeWord，语音协议则说 ESPHome 原生 API 或 Wyoming。上图中的“保留、替换、上锁”分别对应音频通路、协议接入和升级权限三条独立边界，不能合并成一个大进程。

| 约束 | 架构后果 |
| --- | --- |
| 音频硬件归原厂 `mixer`，AEC 参考不可拆 | daemon 用 `MIXER_REC_ASR` 取处理后麦克风流，用 `MIXER_PLAY_TTS` 写回复 |
| 唤醒模型与固件版本强绑定 | 型号差异下沉到 `devices/<codename>/`，共享代码按仓库规范不写型号 `#ifdef` |
| Echo 直接暴露在家庭局域网 | root 侧防火墙、ESPHome Noise、签名更新共同构成边界 |
| 更新失败可能让设备失去网络入口 | 启动计数、自检、出厂副本回退与独立验签一起使用 |

::warning[安装会解锁引导并改写系统分区，可能变砖；项目自述代码未经审计，每种型号只在少量设备上验证过。本文不提供解锁步骤，也不把可回退理解为无风险。]

## 深入分析

本文只追语音主链路与升级控制面：`main.c`、`audio_mixer.c`、`arb.c`、`proto_esphome.c`、`ota.c` 与 `scripts/system/`。Echo Show、蓝牙、Drop In、插件、Zigbee/Thread 与设置页鉴权只在边界处点到。

## 系统全景

设想客厅与厨房各有一台 Echo，用户说“Alexa，今天天气怎么样”。两台都会听到，但只能有一台应答；语音不出户，Home Assistant 负责 STT、对话与 TTS，回复仍要在这台 Echo 上播放。

```mermaid
flowchart TD
  accTitle: 组件依赖与进程边界
  subgraph CTRL[设备控制面]
    ROOT([Root 监督器]):::entry
    OTA[更新闸门]:::core
  end
  subgraph RUNTIME[语音运行时]
    BRIDGE[采集与唤醒桥]:::core
    CORE[会话核心]:::core
    EDGE[协议边缘]:::core
  end
  subgraph EXT[外部服务]
    HA[HA 语音管线]:::external
    GH[GitHub 更新源]:::external
  end
  DISK[(本地存储)]:::store
  ROOT -->|启动| CORE
  ROOT -->|安装| OTA
  BRIDGE --> CORE
  CORE --> EDGE
  EDGE -->|16k PCM| HA
  EDGE -->|在线包| OTA
  OTA -->|下载| GH
  OTA -->|暂存| DISK
  CORE -->|状态| DISK
```

图中把系统分成两个执行域：root 域里的 `Root 监督器` 决定运行哪份代码、拉起卫星并维持防火墙；普通权限的 `hassmic` 域里，`采集与唤醒桥` 把音频变成唤醒事件，`会话核心` 决定何时开口与收尾，`协议边缘` 把状态翻译成 Home Assistant 能理解的协议消息。多台设备之间的**唤醒仲裁**由采集层先做，再交给会话核心。`更新闸门` 横跨两者：守护进程只能验签、暂存和等待，真正写系统分区的是 root；`/data` 与 `/system` 是非易失状态所在，GitHub 与 Home Assistant 是仅有的两个外部依赖。

| 子系统 | 组件与源码位置 | 调用方 | 接口与输入输出 | 状态归属 |
| --- | --- | --- | --- | --- |
| 设备控制面 | Root 监督器：`boot.sh`、`main.sh` 的 `satellite` 与 `ota_watch`、`hassmic.rc`；依赖 `lockdown.sh` 与 init 服务控制 | `init`、更新闸门 | 入口 `boot.sh`/`main.sh`；配置与安装结果到进程、防火墙规则、服务重启 | `/system/hassmic`、`/data/local/hassmic/ota/tries` |
| 设备控制面 | 更新闸门：`ota.c` 的 `stage`、`ota_healthy`，`update.c`，`selftest_thread`，`main.sh` 的 `healthy`；依赖设备公钥与 `otatool` | PC 推送、Home Assistant 在线更新、root | 入口 `stage`/`ota_handoff`；签名包到 `request`、`result`、`healthy` 与出厂副本 | `state/ota/`、`/system/hassmic` |
| 语音运行时 | 采集与唤醒桥：`cap_read`、`capture_thread`、`ring_put`、`wake_pryon.c`、`arb.c`；依赖 `libmixerAPI` 与 `libpryon.so` | `mixer`、唤醒回调、局域网其他 Echo | 入口 `cap_read`/`on_wake`；16 kHz s16le `micAsr` 与 `ring_put`，出口为唤醒事件、分数与仲裁结果 | 8 秒环形缓冲、`arb` 轮次；写者仅采集线程 |
| 语音运行时 | 会话核心：`pipeline_start`、`core_set_state`、`core_pipeline_finish`、`struct proto`；依赖播放队列与协议虚表 | 采集线程、协议回调、播放线程 | 入口 `pipeline_start`；输入协议事件与 PCM，输出状态、TTS 队列、打断与超时收尾 | `state`、`core_lock`、播放队列、`barge_in` |
| 语音运行时 | 协议边缘：`proto_esphome.c`、`proto_wyoming.c`、`noise.c`、`http.c`；依赖 `core.h` 的回调契约 | Home Assistant、会话核心 | 入口 `serve`/`start`/`audio`；输入 Noise 帧与 HTTP 媒体，输出音频流、事件、URL 与播放 | 客户端槽位、Noise 状态、`state/api_key` |

| 边界 | 划分理由 | 如果合并 |
| --- | --- | --- |
| 设备控制面与语音运行时 | 网络服务不应持有写 `/system`、改防火墙和安装更新的权限 | 一个被协议漏洞攻破的 daemon 可以直接改写系统分区 |
| 原厂音频前端与 `hassmic` | AEC 参考、波束与唤醒模型依赖原厂校准，重写既缺数据也缺模型 | 直接读麦克风会绕过回声消除，回复会被自己的麦克风听回去 |
| 会话核心与协议边缘 | 状态机只关心“开始、收音频、播放、收尾”，不关心帧格式 | 协议细节渗入状态机，增加 Wyoming 或 ESPHome 分支后更容易双写状态 |

```mermaid
flowchart TD
  accTitle: 写入权限与网络请求的决策顺序
  N0["系统写入权限"]
  N1["网络请求处理"]
  N0 -->|"先于"| N1
```

::principle[先决定谁有权写系统，再决定谁处理网络请求。]

## 核心组件逐一拆解

### 子系统：设备控制面

设备控制面决定“运行哪份代码”和“什么时候允许替换它”。

#### 组件：Root 监督器

Root 监督器是唯一能写 `/system`、重启服务和改防火墙的组件。它只回答三件事：启动哪份代码、退出后谁拉起、规则是否还在。

```mermaid
flowchart TD
  accTitle: 启动时选择副本与守护循环
  INIT([init 启动]):::entry --> BOOT[选择运行副本]:::core
  BOOT -->|未满三次| INST[[运行已装副本]]:::core
  BOOT -->|已满三次| FACT[[运行出厂副本]]:::warn
  INST --> WATCH[启动卫星与防火墙]:::async
  FACT --> WATCH
  WATCH -->|进程退出| RETRY[等待三秒重启]:::danger
  RETRY --> WATCH
  WATCH -->|满一分钟| OK([清零启动计数]):::ok
```

`boot.sh` 先检查 `/data/local/hassmic/ota/current/main.sh` 是否存在：存在且启动次数未满三次时，把 `HASSMIC_DIR` 指到已安装副本并递增 `tries`；已满三次则退回 `/system` 的出厂副本，并写一行日志。选定后，它 `exec` 同一个 `main.sh`，服务参数不同：`satellite` 负责拉起 `hassmic` 并维护防火墙，`firewall` 负责实时重放规则和接收推送更新。

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败时谁接手 |
| --- | --- | --- | --- | --- |
| 副本选择 | `init` 调 `boot.sh` | `ota/tries`、`ota/current` | 设置 `HASSMIC_DIR`，执行对应 `main.sh` | `tries >= 3` 回退 `/system` |
| 进程守护 | `main.sh satellite` 的 `while` 循环 | `hassmic` 退出码、运行时长 | 退出后 3 秒重启；5 次在 20 秒内退出则切回出厂 | 立即写 `tries=3` 并 `exec` 出厂 `boot.sh` |
| 防火墙维护 | `main.sh firewall` | `lockdown.sh check` 结果 | 每 10 秒检查规则，连续两次不对就重载并重启服务 | 防火墙 watcher 失败时由监督器重放规则 |

```sh
# scripts/system/main.sh: satellite 的快速失败回退（节选，注释据源码翻译）
# 更新后的守护进程连不上比不更新更糟：20 秒内退出五次，立刻切回出厂副本，不等三次重启。
if [ $(( $(cut -d. -f1 /proc/uptime) - t0 )) -lt 20 ]; then fast=$((fast + 1)); else fast=0; fi
if [ $fast -ge 5 ] && [ "$D" != "$SYS" ]; then
    say "== update $(cat $D/VERSION 2>/dev/null) keeps exiting: running the factory copy" >> $LOG
    echo 3 > $OTA/tries
    exec sh $SYS/boot.sh satellite
fi
```

`tries` 只在卫星运行满一分钟后清零；快速崩溃会让它累积到 3，下一次 `boot.sh` 直接选出厂副本。`/data` 中已装副本保留，方便排障后重试。

**设计与实践（Root 监督器）**：适用于需写系统分区的设备：监督器持权、网络进程不持权；代价是双副本与重启，更简单替代是单进程自更新，但失去隔离。最小契约是 `/system` 不被原地改写。测试：新版本连续五次快速退出，预期自动运行出厂副本。

#### 组件：更新闸门

更新闸门把“收到包”与“相信包”拆开。守护进程只负责初步验签、暂存和发请求；root 用自己的 `otatool`、密钥和自检继续判断，最后才切 `ota/current`。

```mermaid
flowchart TD
  accTitle: 更新包在两个权限域之间的提交
  PKG([推送或在线更新]):::entry --> STAGE[守护进程验签暂存]:::core
  STAGE -->|签名不符| FAIL([拒绝并保留旧版]):::danger
  STAGE -->|通过| REQ[(请求与随机数)]:::store
  REQ --> ROOT[Root 独立验签]:::core
  ROOT -->|校验失败| FAIL
  ROOT -->|通过| TEST{重启并自检}:::warn
  TEST -->|通过| PROMOTE([写为出厂副本]):::ok
  TEST -->|失败| ROLLBACK([回退出厂副本]):::danger
```

`ota.c` 接收 PC 的 `HMOTA-PUSH1` 时，先验证包体签名，再把 `bundle`、`bundle.sig` 写入 `state/ota/`，生成 16 字节随机数并写成 `request` 的 `1 <nonce>`；root 的 `ota_watch` 每两秒查看一次，取走请求，独立验签、查型号、以守护进程用户试运行，并拒绝包内 `otatool` 无法验证自身包的构建，通过后把新目录挂到 `ota/current` 并重启。在线更新由 `update.c` 下载，再走同一条提交路径。这里的**提交点**不是拷贝完成，而是新版本通过自检并把带版本号的 `healthy` 交给 root。

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败时谁接手 |
| --- | --- | --- | --- | --- |
| PC 推送 | 28929 端口收到 `HMOTA-PUSH1` | bundle、64 字节签名 | 写入暂存区并等待 root 的 `result` | daemon 返回失败；root 验签失败写结果 |
| 在线更新 | Home Assistant 更新实体触发 `update.c` | release 元数据、bundle、签名 | 用发布密钥校验后调用 `ota_handoff` | 下载或验签失败保持当前版本 |
| 提升与回退 | 新版本启动或旧版本自检 | `healthy` 中的 `VERSION_NAME` | root 比较安装版本与运行二进制，决定写出厂副本 | 版本不符或启动失败则保留或恢复出厂副本 |

```c
// src/hassmic/ota.c: result_read 的 nonce 校验（节选，注释为讲解补充）
static int result_read(const char *dir, const char *nonce, char *res, size_t cap)
{
    char path[300], line[80] = ""; FILE *f;
    snprintf(path, sizeof path, "%s/result", dir);
    if (!(f = fopen(path, "r"))) return 1;
    res[0] = 0;
    if (fgets(res, cap, f)) {
        size_t n = strcspn(res, "\n"); int c;
        if (!res[n]) while ((c = getc(f)) != EOF && c != '\n') {}
        res[n] = 0;
    }
    if (!fgets(line, sizeof line, f)) line[0] = 0;
    fclose(f);
    line[strcspn(line, "\n")] = 0;
    // 回答必须带上本次请求的随机数；否则是上一次握手留下的迟到结果
    if (line[0] && (strncmp(line, "nonce ", 6) || strcmp(line + 6, nonce))) return 2;
    if (!res[0]) snprintf(res, cap, "FAILED empty result");
    return 0;
}
```

`answer()` 轮询 `result`，只有 `nonce` 匹配才接受；旧版 `main.sh` 不写第二行时按兼容路径处理。这样旧握手留下的回答不会被新握手误认。

**设计与实践（更新闸门）**：适用于网络侧可触发替换的场景：接收与安装分属两个权限域、各自验签；代价是写入顺序与重启，更简单替代是同进程覆盖，但网络漏洞会直通系统写入。最小契约是旧版本可启动。测试：回写另一 `nonce` 的 `result`，预期被忽略。

**设计与实践（设备控制面）**：适用于 root 与 daemon 分权的设备：监督器决定运行哪份代码，更新闸门决定提交证据是否足够；二者以 `/data` 文件、随机数和版本名为契约。迁移保留独立验签与可撤回提交，代价是重启与双副本；最小契约是旧副本不可覆盖。测试：旧构建的 `healthy` 不能提升新版本。

### 子系统：语音运行时

语音运行时让“唤醒、会话、协议”三段各自拥有清晰的状态，不把网络与音频细节混成一个线程。

#### 组件：采集与唤醒桥

采集与唤醒桥把连续麦克风流变成可决定的事件：读取 AEC 之后的 16 kHz PCM，维护 8 秒**环形缓冲**，并把唤醒事件交给引擎与仲裁。

```mermaid
flowchart TD
  accTitle: 采集、唤醒与仲裁如何共享同一段音频
  CAP([micAsr 16k]):::entry --> RING[(8 秒环形缓冲)]:::store
  RING --> WAKE[Pryon 唤醒引擎]:::core
  RING --> CUT[/回放词尾到尾/]:::async
  WAKE -->|命中| ARB[Echo 仲裁轮]:::core
  ARB -->|胜出| CUT
  ARB -->|未胜出| DROP([静默丢弃]):::warn
  CUT --> CORE[会话核心]:::core
```

只有采集线程写环：`ring_put` 把每一块 PCM 按单调样本序号写入，唤醒回调 `on_wake` 只记录起止样本并置 `det_pending`，真正的仲裁与启动都在采集线程里完成，避免多个线程同时推进 `ring_n`。仲裁等待的几十到几百毫秒不会丢音频，因为胜出后 `word_tail_end` 从环里找到唤醒词尾部，再把这段时间的音频回放给协议，而不是从当前实时位置开始。

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败时谁接手 |
| --- | --- | --- | --- | --- |
| 本地唤醒 | `on_wake` 置位，采集线程调 `wake_heard` | 关键词、起止样本、分数 | 直接触发或进入 `arb_claim` 轮次 | HA 未连接时由 `trigger` 显示错误环，不启动会话 |
| 多 Echo 仲裁 | `wake_heard` 调 `arb_claim` | 关键词、分数、优先级 | 等待窗口、比较 claim，胜出才启动会话 | 无对端立即开始；落后则静默退出 |
| 采集卡死恢复 | `cap_read` 连续读到空 | 三次空读（最长每次 1.5 秒） | 关闭并重新 `MixerOpenRec(MIXER_REC_ASR)` | 重开失败时每秒重试；其他业务仍可运行 |

```c
// src/hassmic/audio_mixer.c: cap_read 的卡死重开（节选，注释据源码翻译）
#define STALL_READS 3
int cap_read(const void **data)
{
    static int empty;
    int status = 0; unsigned n = 0;
    if (cap_held) { MixerReleaseBufRec(cap); cap_held = 0; }
    void *p = cap ? MixerGetBufRec(cap, &status, &n) : NULL;
    if (!p) {
        if (++empty >= STALL_READS) {
            fprintf(stderr, "audio: micAsr delivers nothing (status %d), reopening\n", status);
            if (cap) MixerClose(cap);
            cap = NULL;
            if (cap_open() < 0) { fprintf(stderr, "audio: micAsr reopen failed, trying again\n"); sleep(1); }
            empty = 0;
        }
        return 0;
    }
    empty = 0; cap_held = 1; *data = p;
    return n;
}
```

源码注释记录过一种真实故障：`mixer` 的采集流某次卡死后每次读取都返回空，但按钮和网络仍正常，设备“看起来在线却永远听不到”。连续三次空读后重开采集句柄，把恢复动作留在唯一拥有句柄的线程里，避免跨线程关闭同一个流。

**设计与实践（采集与唤醒桥）**：适用于必须在唤醒前保留音频的设备：读音频、写环、触发会话串在单线程，用样本序号对齐；代价是 256 KB 环缓冲，更简单替代是直转实时流，但会丢词尾与仲裁等待期。最小契约是环只由采集线程写。测试：延迟 300 毫秒决定，预期音频从词尾开始且不缺失。

#### 组件：会话核心

会话核心是**状态所有者**。它把协议线程、采集线程和播放线程的异步事件收敛成四个状态；跨线程读取 `state` 必须持有 `core_lock`，而写音频、HTTP、播放等长耗时动作不能拿着锁做。

```mermaid
stateDiagram-v2
  accTitle: 卫星会话的四态生命周期
  [*] --> IDLE
  IDLE --> LISTENING: 唤醒或按键
  LISTENING --> THINKING: 麦克风关闭
  LISTENING --> IDLE: 取消或超时
  THINKING --> IDLE: 取消或超时
  THINKING --> SPEAKING: 回复开始
  SPEAKING --> IDLE: 队列播完
  SPEAKING --> IDLE: 取消或断链
  SPEAKING --> LISTENING: 打断可续
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| `IDLE` | 启动、上一轮结束、错误取消 | 不向管线发送麦克风；仍可被本地唤醒引擎监听 | 唤醒、按键、重连触发新一轮 |
| `LISTENING` | `pipeline_start` 后 | 上行 16 kHz 单声道 s16le；麦克风由服务端或本地 VAD 关闭；超过 30 秒取消 | 说话、按键取消、再次唤醒 |
| `THINKING` | `core_mic_off` 或本地听到句尾 | 不再上行，等待意图或回复；同样受 30 秒超时 | 等待、按键取消 |
| `SPEAKING` | `core_tts_begin` | PCM 进入播放队列；可被唤醒打断，未静音且在线时回到 `LISTENING`；正常结束等 `Q_STOP` | 停止、再次唤醒、静音 |

超时不在协议回调里处理，而在采集线程循环末尾按 `state_since` 检查：`LISTENING` 或 `THINKING` 超过 `PIPELINE_TIMEOUT`（30 秒）就调用 `core_pipeline_finish`。取消、断链、打断因此共用同一个收尾函数，避免超时后还向旧会话发 PCM。

```c
// src/hassmic/main.c: core_set_state 的状态提交（节选，注释据源码翻译）
void core_set_state(enum state s)
{
    if (s == state) return;
    LOGT(LOG_REQUESTS, "state: %s -> %s\n", state_names[state], state_names[s]);
    if (state == IDLE && atomic_load(&alarm_on)) led("-s", "ready-timer-short");
    led_for(state, s);
    if (state == IDLE) screen_words(SCREEN_WORDS_RUN, NULL);
    else if (s == IDLE) screen_words(SCREEN_WORDS_IDLE, NULL);
    state = s; state_since = time(NULL);
    atomic_store(&busy, s != IDLE);
    tell_plugins();                     // 插件只听到状态，不接触语音内容
    duck_busy(s != IDLE && !(s == SPEAKING && speak_media));
}
```

`core_set_state` 同时更新灯效、屏幕、`busy`、插件事件与 `duck_busy`；这些副作用在同一临界区完成，避免灯环已变色而协议仍认为在听包。

**设计与实践（会话核心）**：适用于多线程处理音频与协议事件的服务：所有异步来源只发请求，由单锁状态机决定是否接受；代价是锁与队列排空，更简单替代是协议线程直接改状态，但超时、打断与重连会竞态。最小契约是状态只经一个函数改、结束都走同一收尾。测试：`THINKING` 第 31 秒送达 TTS，预期旧会话已取消。

#### 组件：协议边缘

协议边缘把 Home Assistant 的连接翻译成会话核心能消费的事件。它既要处理 **Noise** 握手与加密帧，又要实现 ESPHome 的语音助手、媒体播放、定时器和事件实体；Wyoming 是另一份实现，通过同一个 `struct proto` 接入。

```mermaid
flowchart TD
  accTitle: ESPHome 连接的握手与会话入口
  CLIENT([HA 连接]):::entry --> HS{Noise 握手}:::core
  HS -->|通过| RUN[开始语音会话]:::core
  HS -->|失败| REJECT([拒绝连接]):::danger
  RUN --> AUDIO[/16k 麦克风音频/]:::async
  AUDIO --> EVENTS[事件与回复地址]:::core
  EVENTS --> TTS[HTTP 拉取回复]:::external
  TTS --> PLAY([本地播放并收尾]):::ok
```

没有设备密钥时，`noise_handshake` 接受全部为零的预共享密钥，Home Assistant 借此完成首次连接并下发新密钥；此后只有持有该密钥的连接才能通过，明文连接会被拒绝。语音会话开始后，`start_run` 发 `VoiceAssistantRequest`，后续 `audio()` 按 4 KB 切片发 `VoiceAssistantAudio`；回复不是内嵌在协议里，而是由 Home Assistant 发来 HTTP URL，再由 daemon 的媒体线程拉取并送进播放队列。

| 用法 | 触发与入口 | 输入 | 输出或副作用 | 失败时谁接手 |
| --- | --- | --- | --- | --- |
| 语音会话 | 会话核心调 `proto->start` 或 `start_wake` | 唤醒词元数据、16 kHz PCM | `VoiceAssistantRequest/Audio`；事件与回复 URL | 断链时 `core_link(0, 0)` 取消会话 |
| 播报与媒体 | `VoiceAssistantAnnounceRequest` 或 `media_player.play_media` | HTTP URL、PCM 或编码音频 | 下载并调用 `core_tts_begin/data/end` | 拉取失败时媒体线程上报并收尾 |
| 实体与动作 | Home Assistant 订阅、读取或调用 | 配置、状态查询、动作请求 | 开关、定时器、灯环、事件实体；HA action | 连接断开后重新订阅；动作失败返回事件 |

把 C 的函数指针表映射成 UML 类图，可以把**协议虚表**看得更清楚：`proto` 是协议虚表，`proto_esphome` 与 `proto_wyoming` 是两份实现；图中把函数指针写成方法，实际结构体只保存地址，非空检查由调用方完成。

```mermaid
classDiagram
  accTitle: 协议虚表与两个实现的映射
  class proto {
    <<struct>>
    +id
    +port
    +serve(fd)
    +start()
    +audio(pcm, len)
    +stop()
    +played()
  }
  class proto_esphome {
    <<const>>
    +serve(fd)
    +start_run()
    +noise_handshake()
  }
  class proto_wyoming {
    <<const>>
    +serve(fd)
    +start()
    +audio(pcm, len)
  }
  class main_c {
    <<module>>
    +pipeline_start()
    +core_pipeline_finish()
  }
  proto <|.. proto_esphome : 实例
  proto <|.. proto_wyoming : 实例
  main_c ..> proto : 函数指针
```

图中 `main_c` 是 `src/hassmic/main.c` 模块的映射，不是源码里的 C 类型；`proto_esphome` 与 `proto_wyoming` 对应两份 `const struct proto` 实例，`main_c ..>` 对应 `pipeline_start` 调用 `proto->start()` 等函数指针。`core.h` 用注释规定锁契约：`serve` 不持锁，其余回调大多在 `core_lock` 下调用；`stop`、`cancel`、`played` 等允许为空，调用前要判断。类型系统只能保证函数签名一致，无法保证“回调必不为空”或“必须持锁”，这两条都靠运行时检查和源码规范。`proto_esphome` 初始化时填入全部函数指针，`proto_wyoming` 则把 `stop`、`cancel` 等设为 `NULL`，这正体现了接口的最小能力集。

```c
// src/hassmic/proto_esphome.c: start_run 的协议载荷（节选，注释据源码翻译）
static void start_run(unsigned audio_bytes, const char *phrase, const char *id)
{
    PB(b, 160);
    tts_expected = 0; tts_url[0] = 0; if (cancelled) cancelled = 2;
    pb_uint(&b, 1, 1);                              // 1: 开始
    stt_run = core_local_wake || core_follow_up();
    pb_uint(&b, 3, stt_run ? 1 : 3);                // 本地唤醒用 VAD；远程唤醒时加上服务端唤醒标记
    // 音频参数传中性值，增益在 daemon 内先做；缺省会被 Home Assistant 当成 0 倍音量
    { PB(as, 8); pb_float(&as, 3, 1.0f); pb_varint(&b, 4 << 3 | 2); pb_varint(&b, as.n); pb_raw(&b, as.p, as.n); }
    if (!phrase) phrase = core_wake_phrase();
    if (core_local_wake && *phrase) pb_str(&b, 5, phrase);
    // 6/7 字段让 Home Assistant 把开头这段当作唤醒词，不送进 STT 与 VAD
    if (id && core_local_wake && *id) { pb_str(&b, 6, id); pb_uint(&b, 7, audio_bytes); }
    send_va(VA_REQUEST, &b);
}
```

这段载荷把三件事说清楚：谁在听、唤醒词在哪里、音频参数由哪一侧处理。一个容易漏掉的边界是 `id` 必须非空才写 6/7 字段，因为 `aioesphomeapi` 只有拿到唤醒词 ID 才构建检测对象；少了它，Home Assistant 会把唤醒词当成普通语音送进 STT。

**设计与实践（协议边缘）**：适用于需兼容多种上游协议的守护进程：函数指针表隔离差异，核心只依赖开始、音频、停止与播完；代价是空回调与锁规则靠约定，更简单替代是核心判断协议类型，但新增协议要改状态机。最小契约是回调标明持锁与可空性。测试：无密钥客户端连接已设密钥设备，预期被拒。

**设计与实践（语音运行时）**：适用于音频、状态与协议分多线程运行的系统：采集层用环保存过去，会话层用锁决定现在，协议层用虚表隔离未来；代价是锁、队列与 8 秒环缓冲，替代是单线程轮询，但无法并发处理三类事件。最小契约是单状态所有者、单收尾入口、可空回调。测试：播放时断链，预期状态回 `IDLE` 且不再上行。

## 核心运行链路

沿用全景图的组件名，下面从真实入口追两条路径：正常唤醒到播报，以及播报中再次唤醒。

### 路径一：从唤醒到回复播报

读图目标：看两台 Echo 都听到时，音频如何只由一台送往 Home Assistant。

```mermaid
sequenceDiagram
  accTitle: 两台 Echo 同时唤醒时如何收敛
  actor U as 用户
  participant A as Echo 甲
  participant B as Echo 乙
  U->>A: 说唤醒词
  U->>B: 同时说唤醒词
  A->>B: 广播 CLAIM
  B->>A: 广播 CLAIM
  A->>B: 广播 answers
  B-->>B: 放弃本轮
```

两台都先广播 `CLAIM`，分数或优先级更高的那台再广播 `answers`；它不立刻开麦，而是从环形缓冲的词尾开始填充会话，所以几十到几百毫秒的仲裁等待不会吃掉第一句话。

```c
// src/hassmic/arb.c: arb_decide 在窗口结束后决定谁应答（节选，注释据源码翻译）
int arb_decide(void)
{
    int win = 1; struct pkt b; long long now = now_ms();
    pthread_mutex_lock(&lk);
    if (round_.kiosk) {
        win = kiosk_decide();
        pthread_mutex_unlock(&lk);
        return win;
    }
    // 只有没有更强 claim 时本方胜出；胜者立即广播 answers 收口
    win = !beaten(); round_.decided = 1; round_.won = win;
    if (win && in_net) { claim_pkt(&b, round_.score, round_.prio, 1); send_spread(&b, now); }
    long long after = now - round_.at;
    pthread_mutex_unlock(&lk);
    LOGT(LOG_ARBITRATION, "arbitration: %s (after %lld ms)\n", win ? "this Echo answers" : "another Echo answers", after);
    return win;
}
```

读图目标：看胜出者如何把请求与音频送达 Home Assistant。

```mermaid
sequenceDiagram
  accTitle: 胜出者如何发起请求并上行音频
  participant S as 会话
  participant E as 协议
  participant H as HA
  S->>E: 启动会话
  E->>H: VA 请求
  E->>H: 上行 PCM
  H-->>E: 事件与 URL
```

请求先到、音频后到：`pipeline_start` 调 `proto->start()` 后立刻把 `streaming` 置位，采集线程随后按块发 `VoiceAssistantAudio`。Home Assistant 的 STT 与对话事件再经协议边缘回来。

```c
// src/hassmic/proto_esphome.c: audio 按 4 KB 切片上行 PCM（节选，注释据源码翻译）
static void audio(const void *pcm, size_t len)
{
    static unsigned char buf[4096 + 16];
    for (size_t off = 0; off < len; off += 4096) {
        struct pb b = { buf, 0, sizeof buf, 0 };
        // 每次只编码一块音频，避免单条协议消息超过发送缓冲
        pb_bytes(&b, 1, (const char *)pcm + off, len - off < 4096 ? len - off : 4096);
        send_va(VA_AUDIO, &b);
    }
}
```

读图目标：看回复 URL 如何被拉取并转成 PCM。

```mermaid
sequenceDiagram
  accTitle: 回复 URL 如何被拉取并转成 PCM
  participant C as 会话
  participant E as 协议
  participant M as 媒体
  participant H as HA
  H-->>E: 事件与 URL
  E->>M: 启动拉取
  M->>H: HTTP GET
  H-->>M: PCM 数据
  M->>C: TTS 数据
```

回复不是协议消息里的内嵌数据：Home Assistant 发来一个 HTTP URL，协议边缘通知媒体线程拉取；媒体线程确认响应后调用 `core_tts_begin`，再按块把 PCM 送入播放队列。

```c
// src/hassmic/proto_esphome.c: media_thread 拉取回复并检查中止标志（节选，注释据源码翻译）
static void *media_thread(void *arg)
{
    struct media_job *job = arg; int ok = 0, began = 0;
    for (int i = 0; i < 2; i++) {
        pthread_mutex_lock(&core_lock); int gone = job->aborted; pthread_mutex_unlock(&core_lock);
        // 已取消或正在 flush 时不再拉取，避免旧回复抢占新会话
        if (!job->url[i][0] || gone || core_tts_flushing()) continue;
        int fd = http_get(job->url[i]);
        if (fd < 0) continue;
        pthread_mutex_lock(&core_lock); job->fd = fd; gone = job->aborted; pthread_mutex_unlock(&core_lock);
        if (!gone && play_url(job, fd) == 0) { began = 1; if (i == 1) ok = 1; }
        pthread_mutex_lock(&core_lock); job->fd = -1; pthread_mutex_unlock(&core_lock);
        close(fd);
    }
    pthread_mutex_lock(&core_lock);
    if (job->aborted) {
        if (began) core_tts_abandoned();
        pthread_mutex_unlock(&core_lock); free(job); return NULL;
    }
    // 省略公告、失败重试与其余状态清理；正常路径下播放线程的 played 回调负责收尾
    if (!began) { media_playing = 0; send_mp_state(); core_pipeline_finish(); atomic_store(&media_busy, 0); }
    pthread_mutex_unlock(&core_lock);
    if (began) core_tts_end();
    free(job);
    return NULL;
}
```

读图目标：看播放队列排空后由谁提交结束。

```mermaid
sequenceDiagram
  accTitle: 播放队列排空后由谁收尾
  participant C as 会话
  participant P as 播放
  participant E as 协议
  C->>P: 入队 Q_START
  C->>P: 入队 Q_DATA
  C->>P: 入队 Q_STOP
  P->>P: 遇 Q_STOP 排空
  P->>E: 调 played 回调
  P->>C: 调完成收尾
```

队列按 `Q_START`、`Q_DATA`、`Q_STOP` 顺序消费；播放线程处理到 `Q_STOP` 时先关闭播放流并等待排空，再调 `proto->played()`，随后调用 `core_pipeline_finish` 清上行并回到 `IDLE`。正常路径上，提交结束的是 `Q_STOP`，不是最后一块数据。

```c
// src/hassmic/main.c: core_pipeline_finish 的收尾与再次启动（节选，注释据源码翻译）
void core_pipeline_finish(void)
{
    wake_ring_clear();
    wake_fails = 0;
    if (atomic_exchange(&streaming, 0) && connected) {
        if (wake_wait && proto->cancel) proto->cancel();
        else if (proto->stop) proto->stop();
    }
    mic_stopped();
    if (barge_in && core_muted()) { barge_in = 0; barge_from = 0; barge_src = 0; }
    if (barge_in && connected && satellite_running) duck_follow();
    core_set_state(IDLE);
    if (mono_ms() - last_wake_ms > 3000) wake_reset();
    if (!connected) barge_in = 0;
    if ((barge_in || !core_local_wake) && satellite_running && connected && !core_muted()) {
        if (!barge_in && atomic_load(&retry_at)) return;
        retry_ms = 0;
        if (barge_in && barge_src == PLUGIN_REQ_WAKE_WORD) wake_sound_word();
        else if (barge_in) sound_request(SND_WAKE);
        uint64_t from = barge_in ? barge_from : 0;
        int source = !barge_in ? 0 : barge_src ? barge_src : PLUGIN_REQ_FOLLOW_UP;
        follow_up = barge_in && !core_local_wake;
        barge_in = 0; barge_from = 0;
        pipeline_start(from, source);
        follow_up = 0; barge_src = 0;
    }
}
```

这个函数同时承担“结束旧会话”和“按条件启动下一轮”，避免在 `Q_STOP` 与唤醒线程之间出现双会话。

### 路径二：播报中再次唤醒

读图目标：看 `flush_playback` 如何丢弃未播 PCM，以及静音或断链时为何停在 `IDLE`。

```mermaid
sequenceDiagram
  accTitle: 播报中再次唤醒的打断与恢复
  participant W as 唤醒引擎
  participant C as 会话核心
  participant P as 播放线程
  participant E as 协议边缘
  W->>C: 触发打断
  C->>C: 置位打断标志
  Note over C,P: 共享冲刷标志
  P->>P: 丢弃至 Q_STOP
  P->>C: 提交队列收尾
  C->>C: 清理并回 IDLE
  alt 未静音且在线
    C->>E: 启动新会话
    Note over E: 协议边缘再发 VA 请求
    C->>C: 进入 LISTENING
  else 已静音或断链
    C-->>C: 保持 IDLE
  end
```

打断不是杀掉播放线程，而是设置共享标志 `flush_playback`：播放线程在取队列项时看到标志，对未播音频直接释放，直到遇到 `Q_STOP` 才关闭句柄、清标志、调用 `proto->played()`，再进 `core_pipeline_finish`。这样旧回复的最后一个音频块不会被新请求听到，也不会留下未关闭的 `MixerHandle`。

```c
// src/hassmic/main.c: trigger 的 barge-in 分支（节选，注释据源码翻译）
} else if (state == SPEAKING && !atomic_load(&flush_playback)) {
    // 已开始切断时不重复置位；continue-conversation 也会设置 barge_in，不能只看它判断
    LOGT(LOG_REQUESTS, "barge-in\n");
    wake_cut_ms = mono_ms();
    barge_in = 1; barge_from = from; barge_src = touch ? PLUGIN_REQ_BUTTON : PLUGIN_REQ_WAKE_WORD;
    atomic_store(&flush_playback, 1);   // 播放线程丢掉 Q_DATA，直到 Q_STOP 再交还会话核心
}
```

能否开始下一轮取决于 `core_pipeline_finish` 的环境检查：必须仍连接、卫星正在运行且未静音。静音或断链时 `barge_in` 被清掉，状态停在 `IDLE`；满足条件时它调用 `pipeline_start`，再由协议边缘发新请求。

## 关键机制与设计取舍

这一节挑出三项最能解释项目形状的机制：音频旁路、局域网仲裁和更新提交。它们分别回应“不能重写前端”“不能靠云端协调”“不能信任未经验证的新版本”三个约束。

### 机制：保留 AEC 的音频旁路

读图目标：为什么 `hassmic` 既不能直接读麦克风，也不能把 TTS 直接写到声卡。

```mermaid
flowchart TD
  accTitle: 音频为什么必须同时经过原厂前端与混音器
  MIC([麦克风阵列]):::entry --> AEC[原厂 AEC 与波束]:::core
  AEC --> ASR[/micAsr 16k/]:::async
  ASR --> WAKE[唤醒与上行]:::core
  WAKE --> HA[HA 语音管线]:::external
  HA --> TTS[回复 PCM]:::external
  TTS --> MIX[混入 TTS 播放流]:::core
  MIX -.->|回声参考| AEC
```

图中的回路是全部设计的支点：AEC 要消掉扬声器正在播放的声音，而它需要知道播放了什么。==TTS 必须进入同一个混音器才能成为 AEC 参考==；如果图省事直接写 ALSA，AEC 看不到这段播放，残留回复会被 `micAsr` 当成用户语音。反过来，如果从 `micRaw` 取音，就绕过了波束成形和 AEC，STT 拿到的会是未经处理的阵列数据。

```c
// src/hassmic/audio_mixer.c: 打开 TTS 播放流，让混音器持有回声参考（节选，注释据源码翻译）
int play_open(unsigned rate, unsigned channels)
{
    // 必须走 MIXER_PLAY_TTS，而不是绕过 mixer 直接写声卡
    play = MixerOpenPlay(rate, channels, 16, MIXER_PLAY_TTS);
    play_g = gain_of(&tts_q16); play_per_s = rate * channels;
    return play ? 0 : -1;
}
```

读图目标：看正常播完与打断为什么走两条不同的关闭路径。

```mermaid
flowchart TD
  accTitle: 正常播完与打断的关闭路径
  A([回复结束]):::entry --> B{正常播完}:::core
  B -->|是| C[排空并等待尾音]:::core
  B -->|打断| D[立即 flush]:::warn
  C --> E([关闭播放流]):::ok
  D --> E
```

正常播完（`PLAY_OUT`）要等混音器队列归零，再留 200 毫秒；打断（`PLAY_CUT`）直接 flush，不等待。源码注释把 200 毫秒解释为关闭句柄后仍存在的输出残响，只在回复结束时等待，避免下一轮唤醒捕获到上一句尾音。

```c
// src/hassmic/audio_mixer.c: play_close 的排空与尾音等待（节选，注释据源码翻译）
#define PLAY_DRAIN_MS 2000
#define PLAY_TAIL_MS  200
#define PLAY_STEP_MS  10
void play_close(enum play_end how)
{
    if (!play) return;
    if (how != PLAY_CUT) {
        MixerDrain(play);
        for (int t = 0; t < PLAY_DRAIN_MS && MixerGetNumBytes(play) > 0 && !core_tts_flushing(); t += PLAY_STEP_MS) usleep(PLAY_STEP_MS * 1000);
    }
    if (how == PLAY_CUT || core_tts_flushing()) MixerFlush(play);
    MixerClose(play);
    play = NULL;
    // 仅在正常播完后等待 200 ms，让混音器输出与前端状态沉下来；打断时不等待
    for (int t = 0; how == PLAY_OUT && t < PLAY_TAIL_MS && !core_tts_flushing(); t += PLAY_STEP_MS) usleep(PLAY_STEP_MS * 1000);
}
```

两条路径最终都关闭播放句柄；差别是正常播完要排空并等待尾音，打断则由 `core_tts_flushing()` 提前结束等待。

::warning[把 TTS 改成旁路 ALSA，或直接用 micRaw 替代 micAsr，会在台面上看起来能工作，但在播放中说话和远场噪声下破坏 AEC 与波束语义。这是架构级回归，不是音质参数问题。]

源码事实是：音频硬件归 `mixer`，`hassmic` 只接 `MIXER_REC_ASR` 与 `MIXER_PLAY_TTS`；设计推断是，回声参考完整性优先于少一层调用。迁到普通 Linux 时需换成 PipeWire 或 ALSA 加软件 AEC。

### 机制：局域网唤醒仲裁

读图目标：多台 Echo 同时命中时，如何在没有中心协调器的情况下收敛到一台。

```mermaid
sequenceDiagram
  accTitle: 多 Echo 的一轮唤醒仲裁
  participant A as Echo 甲
  participant B as Echo 乙
  participant H as HA 语音管线
  A->>B: 广播 CLAIM
  B->>A: 广播 CLAIM
  alt 甲分数更高
    A->>B: 广播 answers
    B-->>B: 放弃本轮
    A-)H: 开始语音会话
  else 乙分数更高
    B->>A: 广播 answers
    A-->>A: 放弃本轮
    B-)H: 开始语音会话
  end
```

每台 Echo 把唤醒词转成小写后做 BLAKE2b，取前 8 字节作为关键词标识，只有相同关键词的 claim 才互相竞争；一轮里先广播自己的分数（信噪比）、优先级和 `won=0`，正在对话或响铃的 Echo 优先级更高，随后在窗口内收集对端 claim。胜出判定是确定性的：优先级高者胜；相同优先级下分数高者胜；分数也相同则身份 ID 字节序大者胜。决定后胜者再广播一次 `won=1`，让检测稍晚的对端在决定前退出。

```c
// src/hassmic/arb.c: claim 包的线上字段（节选，注释据源码翻译）
static void claim_pkt(struct pkt *b, int score, int prio, int won)
{
    uint8_t s[4] = { (uint8_t)score, (uint8_t)(score >> 8), (uint8_t)(score >> 16), (uint8_t)(score >> 24) },
            pw[2] = { (uint8_t)prio, (uint8_t)won };
    // 依次写入网络 ID、成员短 ID、防重放计数、关键词哈希、分数、优先级/胜者标记与 MAC
    head(b, T_CLAIM); put64(b, net_id); put(b, pk, 8); put64(b, next_ctr()); put(b, round_.kw, 8);
    put(b, s, 4); put(b, pw, 2); tag(b);
}
```

```c
// src/hassmic/arb.c: beaten 的胜负规则（节选，注释据源码翻译）
static int beaten(void)
{
    for (int i = 0; i < NCLAIM; i++) {
        struct claim *k = &claims[i];
        if (!k->at || k->at < round_.at - LOOKBACK_MS || memcmp(k->kw, round_.kw, 8)) continue;
        // 已宣布应答、优先级更高，或同优先级下分数更高、同分时 ID 字节序更大，都算击败本方
        if (k->won || k->prio > round_.prio || (k->prio == round_.prio && (k->score > round_.score
            || (k->score == round_.score && memcmp(k->id, pk, 8) > 0)))) return 1;
    }
    return 0;
}
```

窗口按对端 claim 到达延迟的 95 分位学习，范围 150 到 1000 毫秒；所有可能击败自己的成员都已 claim，或已有人胜出时提前结束。没有对端或没有可能击败自己的成员时不等待。这个取舍把“等多久”从固定配置变成对网络与房间分布的在线估计。

::warning[仲裁依赖成员共享的网络密钥 K；任何持有 K 的成员都能冒充他人、阻止其他 Echo 应答或抢先消耗计数。Kiosk 兼容模式没有密钥和优先级，只按响度比较，同一网络上的任意设备都能让其静默，安全性与主协议不同。]

源码注释给出的仿真是 5 个房间、6 台 Echo：平均 177 毫秒决定，而“等所有人”为 368 毫秒；漏掉最佳 Echo 的概率为 0.02%，两台同时应答为 0.11%。这是仓库作者的模拟数据，不是本文重测结果。

### 机制：自检后提交更新

读图目标：为什么“安装完成”还不算更新成功，版本名与随机数各自防住什么。

```mermaid
stateDiagram-v2
  accTitle: 更新提交与回退状态
  state "旧版运行" as OLD
  state "已暂存" as STAGED
  state "新版本启动" as RUN
  state "已提交" as DONE
  state "回退出厂" as ROLLBACK
  [*] --> OLD
  OLD --> STAGED: 验签通过
  STAGED --> OLD: root 拒绝
  STAGED --> RUN: 安装并重启
  RUN --> DONE: 自检通过
  RUN --> ROLLBACK: 启动失败
  DONE --> [*]
  ROLLBACK --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 旧版运行 | 启动、验签失败或 root 拒绝安装 | `ota/current` 不切换；签名失败不进暂存，root 拒绝时 `request` 得到带 nonce 的失败结果 | 重新打包、检查密钥或型号 |
| 已暂存 | 守护进程验签通过并成功写入 `request` | `bundle`、`bundle.sig` 在 `state/ota/`；自检不得提前写 `healthy` | 等 root 处理，超时后读迟到回答 |
| 新版本启动 | root 切换 `ota/current` 并重启 | `boot.sh` 计数；新进程需在 30 秒内产出 1 秒麦克风音频且唤醒引擎可用 | 正常使用；失败则重启或回退 |
| 已提交 | `healthy` 的版本名等于当前安装版本，且运行中的二进制属于该副本 | root 调 `sysinstall.sh factory` 把它写成出厂副本，更新 `VERSION` | 下次失联可回退到此版本 |
| 回退出厂 | 三次启动失败或五次快速退出 | `boot.sh` 选 `/system/hassmic`；`tries` 保留以便诊断 | 取日志、修复后重新推送 |

自检不是进程活着：`selftest_thread` 在 30 秒窗口内检查唤醒引擎与 `cap_bytes`（至少 1 秒音频），通过后才调用 `ota_healthy()`；写入的是 `VERSION_NAME`。`handed` 标志阻止旧版本在包交给 root 期间提前写 `healthy`。

```c
// src/hassmic/ota.c: ota_healthy 写入带版本名的自检凭据（节选，注释据源码翻译）
int ota_healthy(void)
{
    char dir[280]; int r = 1;
    pthread_mutex_lock(&hand_lock);
    if (!handed) {
        snprintf(dir, sizeof dir, "%s/ota", state_dir()); mkdir(dir, 0700);
        // 关键：不是写 "1"，而是写当前构建的版本名，供 root 与安装的 VERSION 比对
        r = store(dir, "healthy", VERSION_NAME "\n", strlen(VERSION_NAME "\n")) ? -1 : 0;
    }
    pthread_mutex_unlock(&hand_lock);
    if (r < 0) fprintf(stderr, "self test: cannot tell the installer\n");
    return r;
}
```

```sh
# scripts/system/main.sh: root 只提升自检通过且版本一致的副本（节选，注释据源码翻译）
cur=$(readlink $OTA/current)
# 只有已装副本还不是出厂副本时才有事可做
[ -n "$cur" ] && [ -f $cur/VERSION ] && ! cmp -s $cur/VERSION $SYS/VERSION || return 0
cv=$(dd if=$cur/VERSION bs=128 count=1 2>/dev/null | tr -cd 'a-zA-Z0-9.+-')
if [ -n "$hv" ] && [ "$hv" = "$cv" ]; then
    say "== factory copy: $(factory "$(cat $cur/VERSION)")"
else
    say "== factory copy: the self test that passed was another build's than the installed update ${cv:-?}; nothing written"
fi
```

这里的 `hv` 是 `healthy` 文件读出的版本名，`cv` 是当前安装副本的 `VERSION`。

读图目标：看 root 最终依据哪三项证据决定写不写系统分区。

```mermaid
flowchart TD
  accTitle: 三项证据共同决定是否提升版本
  A([收到 healthy]):::entry --> B{版本名一致}:::core
  B -->|否| N[不写系统分区]:::danger
  B -->|是| C{运行副本一致}:::core
  C -->|否| N
  C -->|是| D[写为出厂副本]:::ok
```

图中“版本名一致”由 `healthy` 与 `ota/current/VERSION` 比较，“运行副本一致”由 `factory()` 检查 `pidof hassmic` 指向的可执行文件是否属于当前副本。两者都通过才调用 `sysinstall.sh factory`；否则只写日志，不把未经验证的构建提升为回退基线。

::success[只有自检通过、版本名匹配且运行二进制属于已装副本，新版本才会被写成出厂副本；否则系统分区保持上一份可用副本。]

这里的取舍是把更新做成有证据的提交，代价是最长 30 秒自检、双副本与两套验签；更简单的替代是引导器 A/B 槽位，但依赖分区布局，而此处面对原厂固件与 root 脚本。最小契约是新版本不能覆盖旧副本，且 `healthy` 必须携带版本身份。

## 实践建议与设计启示

### 接入：最小验证与部署边界

先区分两条路径：真实 Echo 安装需要解锁、刷写与硬件接入，风险很高；源码理解与协议回归可以在 Linux 主机上通过仓库自带的 host 构建与假 Home Assistant 完成。下图是两者部署边界：主机测试用同一份守护进程源码对接假服务，真机路径额外经过 `init`、root 监督器和 `/system` 出厂副本。

```mermaid
flowchart TD
  accTitle: 开发机与 Echo 的接入和部署边界
  subgraph PC[开发机]
    SRC([仓库与测试]):::entry
    HOST[hassmic 主机构建]:::core
    FAKE[模拟 HA 服务]:::external
  end
  subgraph ECHO[Echo 设备]
    INIT([init 启动]):::entry
    ROOT[Root 监督器]:::core
    DAEMON[hassmic 守护]:::core
  end
  HA[真实 HA 服务]:::external
  SRC --> HOST
  HOST --> FAKE
  SRC -->|安装| DAEMON
  INIT --> ROOT
  ROOT -->|启动| DAEMON
  DAEMON -->|ESPHome| HA
```

仓库文档给出的主机测试路径需要 Linux、`uv`、`libopus` 与测试依赖；`tests/run.py` 通常使用独立网络命名空间。先构建再运行单个 ESPHome 假服务测试，可以在不接触真机的情况下验证协议与音频入口：

```bash
git clone https://github.com/gamer92000/echo-dot-assist.git
cd echo-dot-assist
uv sync
make host host-tests
.venv/bin/python tests/run.py fake_ha_esphome
```

真机上改动的是 `/data/local/hassmic/hassmic.conf`，没有它则保持原厂 Alexa 行为。默认走 ESPHome；需要 Wyoming 时改 `PROTO`。

```sh
# /data/local/hassmic/hassmic.conf；注释为讲解补充
PROTO=esphome
ARGS=""
```

```mermaid
flowchart TD
  accTitle: 接入 Home Assistant 的步骤与端口条件
  N0["Home Assistant"]
  N1["设备"]
  N2["ESPHome 集成"]
  N3["Assist 管线"]
  N4["语音助手"]
  N5["端口 26053、28929"]
  N6["入站规则 16384 到 32767"]
  N7["独立 SELinux 域"]
  N0 -->|"接入设备"| N1
  N1 -->|"出现在"| N2
  N2 -->|"选择"| N3
  N3 -->|"确认已订阅"| N4
  N0 -->|"需开放"| N5
  N5 -->|"依赖"| N6
  N5 -->|"依赖"| N7
```

接入 Home Assistant 时，先让设备出现在 ESPHome 集成，再选择 Assist 管线并确认语音助手已订阅。26053、28929 等端口依赖 16384 到 32767 的入站规则和独立 SELinux 域，不能省略。源码目录可按职责记成：

```text
src/hassmic/
  main.c           会话状态机、采集线程、播放线程
  audio_mixer.c    micAsr 采集与 TTS/音乐播放流
  wake_pryon.c     原厂唤醒引擎适配
  arb.c            局域网唤醒仲裁
  proto_esphome.c  ESPHome 协议与 Noise
  ota.c            更新暂存、自检凭据与回答校验
scripts/system/
  boot.sh          选择出厂或已安装副本
  main.sh          satellite 守护、防火墙、root 安装循环
```

### 选型：先看设备与风险承受力

读图目标：在“想脱离 Alexa 云依赖”与“能接受解锁、刷机风险”之间做选择，避免把源码项目当成零成本替换。

```mermaid
flowchart TD
  accTitle: 何时选择 echo-dot-assist
  NEED([需要本地语音卫星]):::entry --> HAS{已有受支持 Echo}:::core
  HAS -->|否| ALT[改用 Linux 卫星]:::warn
  HAS -->|是| RISK{接受解锁与刷机风险}:::core
  RISK -->|否| KEEP([保留原厂或换设备]):::danger
  RISK -->|是| FW{固件版本可解锁}:::core
  FW -->|否| KEEP
  FW -->|是| USE([采用本项目]):::ok
```

这个项目的独特价值是复用 Echo 的原厂远端拾音与唤醒链路，因此“手里已有受支持型号、且接受变砖风险”是前置条件。README 明确只支持特定型号与特定固件组合，例如 Echo Dot 3（`donut`）只对应 Fire OS 6574.1，较新的固件可能已关闭解锁漏洞。若没有闲置 Echo，或不愿碰 bootloader，购买 Home Assistant Voice PE、使用 Linux Voice Assistant 或 ESPHome 方案是更短的路径。

::warning[解锁与 boot-root 属于第三方研究者的工作，仓库安装脚本只展示教程入口并检查结果，不自动执行解锁。把它包装成一键免拆解会偏离项目边界。]

仓库自述“vibecoded、unaudited”，适合研究与可控环境试验，不应直接当作成熟安全产品。

### 排障：从唤醒日志到网络可达性

读图目标：先确认“有没有听到”，再确认“是否连上并订阅”，最后才查回复 URL 与音量。

```mermaid
flowchart TD
  accTitle: 唤醒后无反应的排障路径
  START([唤醒或按键无反应]) --> LOG{日志出现唤醒记录}
  LOG -->|否| CAP[查采集与唤醒引擎]
  LOG -->|是| CONN{出现已连接日志}
  CONN -->|否| NET[查端口可达]
  CONN -->|是| VA{HA 已订阅语音助手}
  VA -->|否| PIPE[查 HA 语音管线订阅]
  VA -->|是| NEXT[查回复 URL 与音量]
```

```mermaid
flowchart TD
  accTitle: 唤醒后无语音回复如何逐级排查
  N0["boot.log"]
  N1["唤醒引擎"]
  N2["Home Assistant"]
  N3["语音助手"]
  N4["采集流"]
  N5["ESPHome 集成"]
  N6["媒体 URL"]
  N7["Echo"]
  N0 -->|"wake: ALEXA"| N1
  N0 -->|"client connected"| N2
  N0 -->|"subscribed"| N3
  N1 -->|"仅有首行时检查"| N4
  N2 -->|"有连接未订阅时检查"| N5
  N3 -->|"已订阅仍无回复时检查"| N6
  N6 -->|"从 Echo 检查可达性"| N7
  N7 -->|"需解析 internal_url"| N6
  N7 -->|"需出站 8123 与 DNS"| N6
```

先看 `/data/local/hassmic/boot.log`：`wake: ALEXA type=2` 表示唤醒引擎已经命中；`client connected` 表示 Home Assistant 建立了 TCP 连接；`voice assistant: subscribed` 表示它订阅了语音助手。若只有第一行，检查采集流和唤醒引擎；若有连接但没有订阅，检查 Home Assistant 的 ESPHome 集成与语音 assistant 实体；若两者都有却听不到回复，再检查 Home Assistant 生成的媒体 URL 是否从 Echo 可达。Echo 需要能解析并访问 `internal_url` 或局域网 IP，出站 8123 与 DNS 都是链路的一部分。

读图目标：把“没有声音”和“更新回退”分开，避免在错误层反复重装。

```mermaid
flowchart TD
  accTitle: 无声与更新回退的排查分支
  S([回复无声或更新回退]):::entry --> T{属于哪类症状}:::core
  T -->|回复无声| R1{日志报网络错误}:::core
  R1 -->|是| U1[查 HA 地址与 DNS]:::warn
  R1 -->|否| V1[检查音量与播放设备]:::warn
  T -->|更新回退| R2{日志说版本不符}:::core
  R2 -->|是| U2[清理测试副本]:::warn
  R2 -->|否| V2[查自检与启动计数]:::warn
```

回复无声时，README 提示看日志中的 `net: cannot ...` 与 Home Assistant 内部 URL；更新后回到旧版本时，日志会出现 `the self test that passed was another build's`，常见原因是 `/data/local/hassmic/hassmic` 残留测试二进制。仓库自 2026-11-28 起会在下次更新时自动清理它，旧版本可手动删除后重启。

### 迁移对照表

| 原始约束 | 可保留的原则 | 换到新场景要调整 | 验证方法 |
| --- | --- | --- | --- |
| 原厂音频前端不可改，TTS 必须成为 AEC 参考 | 采集与播放都经过同一个音频服务，不绕过回声参考 | 普通 Linux 上换成 PipeWire 或 ALSA 加软件 AEC，重新测量尾音和延迟 | 播放 TTS 时立刻唤醒并说话，检查 STT 是否收到回复残音与首词缺失 |
| 网络服务不应有系统写入权限 | root 负责安装与回退，低权限进程只暂存与验签 | 容器或桌面应用可改为不同 UID、只读根文件系统与独立 supervisor | 以低权限进程提交伪造包，确认无法改写目标版本；root 再验签 |
| 多节点同时触发只能一个生效 | 先广播候选证据，再按确定规则收敛，最后用应答消息收口 | 节点规模大时改用租约或中心协调，保留幂等与迟到消息处理 | 两台同时触发重复 100 次统计双应答；人为延迟一条 claim 看是否被丢弃 |
| 更新必须可回退，不能把未验证版本提升为基线 | 提交需要外部验证、版本身份与可撤回旧副本 | 可用引导器 A/B 槽位替代用户态双副本，保留 nonce 与版本拒绝路径 | 让旧构建写 `healthy` 请求提升新版本，预期被拒绝；让新版本连续快速失败，预期自动回退 |

### 已知限制

| 限制 | 影响 | 证据来源 |
| --- | --- | --- |
| 依赖特定固件与第三方解锁漏洞 | 解锁失败可能让 Echo 不可用；新固件可能已无法解锁 | 仓库 README 与型号目录 |
| 代码未经审计，每种型号只在少量设备验证 | 不适合直接作为成熟安全产品部署 | 仓库 README 自述 |
| 共享密钥 K 的成员彼此完全信任 | 持有 K 的设备可冒充成员、压制应答或消耗计数 | `docs/SECURITY.md` 与 `arb.c` 注释 |
| Kiosk 兼容模式无密钥与优先级 | 同网段设备可让其静默 | `docs/SECURITY.md` 与 `arb.c` |
| 更新信任依赖设备上的 root 脚本与公开密钥 | 设备被 root 接管后，更新边界不再成立 | `ota.c` 与 `main.sh` |

本文没有在真实设备上重新验证安装、延迟或安全属性；所有流程与分支来自源码、脚本与仓库文档，外部资料只用于解释 Home Assistant Assist、ESPHome 协议与可选实现。DeepWiki 本次访问返回 429，未作为证据；材料没有给出的性能数字、漏洞结论或长期稳定性，本文不作推断。

## 参考来源

### 相关高星 GitHub 仓库

- [home-assistant/core](https://github.com/home-assistant/core)：Home Assistant 核心实现，用于对照 Assist 管线、语音实体与 ESPHome 集成侧的协议消费方式。
- [esphome/esphome](https://github.com/esphome/esphome)：ESPHome 原生 API 与语音助手组件的上游实现，帮助理解 `VoiceAssistantRequest`、实体与 OTA 语义。
- [music-assistant/server](https://github.com/music-assistant/server)：Music Assistant 服务端，用于理解仓库中 Sendspin 与多房间音乐这一外围能力的上游位置。
- [rhasspy/wyoming-satellite](https://github.com/rhasspy/wyoming-satellite)：Wyoming 协议的语音卫星实现，可与 `proto_wyoming` 这一协议路线直接对照。
- [OHF-Voice/linux-voice-assistant](https://github.com/OHF-Voice/linux-voice-assistant)：基于 ESPHome 协议的 Linux 语音卫星，适合对照“非 Echo 硬件、本地 AEC 与唤醒”路线的取舍。

### 相关深度文章与官方资料

- [Home Assistant Assist](https://www.home-assistant.io/voice_control/)：解释 Assist、语音卫星以及 STT、对话代理、TTS 的职责划分，是本文端到端时序的上游背景。
- [ESPHome Native API](https://esphome.io/components/api/)：说明原生 API 的连接、加密和实体模型，帮助核对 Noise、VoiceAssistant 与服务端实体行为。
- [ESPHome Voice Assistant](https://esphome.io/components/voice_assistant/)：说明语音助手的启动与停止、唤醒词音频与验证接口，可用于对照 `start_run` 的字段与 `WAKE_WORD_AUDIO` 流程。
