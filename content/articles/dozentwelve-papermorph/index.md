---
slug: dozentwelve-papermorph
title: Papermorph 源码导读：把大模型当编译器，用文件系统当中间表示
summary: Papermorph 用一套 Claude Skill 把教材、故事和史料编译成静态动画书：LLM 负责创作，仓库负责确定性的渲染、验收与交付。本文沿真实入口拆解它的三棵目录树、[[mark]] 锚点同步、音频时钟、逐帧导出与 SCORM 边界，并给出可迁移的实现片段。
topics:
  - agent-orchestration
  - open-source
tags:
  - ai-agents
  - ai-education
  - animation
  - ui
  - runtime
language: zh
status: published
access: free
published_at: 2026-12-12T08:25:58.534Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
    - https://github.com/dozentwelve/papermorph
  references: []
  generated_at: 2026-12-12T08:25:58.534Z
---

## 核心结论

Papermorph 表面上是一个「把书变成动画网页」的 AI 技能，但真正值得读的是它的工程骨架：**它把大模型当成一个不确定的编译器前端，把文件系统当成中间表示，把播放器和打包脚本当成确定性的后端。** 模型只负责它擅长的部分（选题、讲解、分镜、绘图代码），所有能被机器验证的东西——时间轴、帧、字幕、成绩上报——都落在可重放、可比对的产物上。

四条判断支撑这个结论：

| 观察 | 结论 | 代价 |
| --- | --- | --- |
| 三棵目录树 `books/` → `content/` → `site/`，只有 `site/` 被托管 | 中间产物与交付物物理隔离，源 PDF 永不进入发布树 | 需要额外一步「登记」，人和代理都要记得搬 |
| 同步靠作者手写的 `[[mark]]` 锚点，不是逐词强制对齐 | 时间轴可解释、可审查，重配音不会悄悄改画面 | 锚点写错会在 `boot()` 直接抛错 |
| 每一帧都是 `P.t` 的纯函数，音频 `currentTime` 驱动时钟 | 播放、拖动、冻结帧、导出 MP4 共用一套求值代码 | 作者必须放弃任何「逐帧累加状态」的写法 |
| 每本书冻结一份 `engine/` 副本，`book.css` 只建不覆盖 | 引擎升级不会弄坏已发布的书 | 修一个引擎 bug 要重新分发到每本书 |

仓库规模也解释了为什么值得单独写一篇：截至本文核对的 `main` 分支共有 8,053 个文件，其中 7,850 个在 `site/`（已发布的书），`engine/engine.js` 单文件 2,461 行，技能目录下有约 50 个 Python 工具与 20 余份参考手册。

## 背景

### 它解决什么问题

把一本教材 PDF 变成「能讲、能看、能练」的网页，通常要在三个互不相容的世界之间搬东西：教材的静态排版、动画的时间轴、以及学习平台（LMS）的成绩模型。多数 AI 生成方案停在第一层——生成图文页面；一旦要求「旁白说到某个词时箭头出现」，就需要一套真正的时间契约。

Papermorph 的答案是：**一个 1600×900 的 SVG 舞台，加一个把「节拍」编译成画面的播放器。** 一个「节拍」（beat）是一段旁白音频加一组定时动作；章节是一串节拍；书是一串章节。所有视觉都是代码画的 SVG 或图片，没有视频文件参与播放。

### 四种形态，一个引擎

| 形态 | 输入 | 产物 | 关键差异 |
| --- | --- | --- | --- |
| 课程书 Lesson | 教材 PDF | 分章课程，含题目与判分 | 有 `ask` 节拍，答完才继续 |
| 绘本 Picture book | 故事、笑话、童话 | 纸偶戏，含点读小游戏 | 每个场景有 `pre` 前置画面 |
| 影片 Film | 一本书、一个观点 | 纪录片或竖屏短片 | `CHAPTER.film` 为真，音乐音效常开 |
| 可探索页 Explore | 史料、地图 | 一张自带播放器的页面 | 没有 `chNN/` 目录，不走引擎 |

这个「四形态一引擎」的判断有明确证据：技能入口 `SKILL.md` 把它们写成「three tiers of book on one engine, and two pages that run outside it」，而 `engine/` 只有一份实现。README 里 Apollo 13 一篇维基文章被做成纪录片、三支短片、一条地月路径和一篇滚动故事，正是这套复用能力的展示。

### 系统总览

先看静态分层：指令层产出产物层，产物层被运行时加载，最后分流到网页与 LMS 两条交付路径。

```mermaid
flowchart TD
    accTitle: Papermorph 四层结构
    subgraph 指令层
        SKILL[技能指令集]:::entry
        REFS[参考手册]:::core
    end
    subgraph 产物层
        BOOKS[(books 私有)]:::store
        CONTENT[(content 语音)]:::store
        SITE[(site 静态)]:::store
    end
    subgraph 运行时
        ENGINE[[播放引擎]]:::async
    end
    subgraph 交付层
        MP4[/MP4 与字幕/]:::ok
        LMS[LMS 平台]:::external
    end
    REFS --> SKILL
    SKILL --> BOOKS
    BOOKS --> CONTENT
    CONTENT --> SITE
    SITE --> ENGINE
    ENGINE --> MP4
    SITE --> LMS
```

三层边界很清楚：`books/` 是代理的工作台（含源 PDF、分镜、评审记录），`content/` 只放旁白稿与语音缓存，`site/` 是唯一可交付的静态站点。`MP4` 与 `LMS` 不是并列的两种「输出格式」，而是同一份 `site/` 的两种取出方式——一个逐帧渲染，一个加壳上报。

### 目录到组件

```
engine/                   共享播放器（唯一真源）
  engine.js               舞台、时间轴、播放器、题目
  contents.js             目录页与跨章进度
  math.js units.js volume.js

.claude/skills/papermorph/
  SKILL.md                技能入口：分流到四种形态
  references/             20+ 份手册：core / lessons / films / explore
  scripts/                tts.py export.py scorm.py engine.py lint.py …
  assets/templates/       每种形态的起始套件与 style.json

books/<book>/             私有：book.pdf、pages/、storyboard、review/
content/<book>/chNN/      narration.<lang>.json 与语音缓存
site/<book>/              交付：index.html、lib/、img/、chNN/
  lib/                    engine 副本 + book.css + 本书的绘制模块
  chNN/audio/<lang>/      beat 的 mp3 与 timings.js
```

注意 `site/<book>/lib/` 里有一份引擎副本，而 `engine/` 才是真源。这个刻意的重复是本文后面「冻结副本」一节的主题。

## 深入分析

### 链路：一次章节生成

读图目标：看清「谁在什么时候写哪个文件」，以及为什么配音必须早于分镜。

```mermaid
sequenceDiagram
    accTitle: 章节生成链路
    participant C as 协调者
    participant W as 子代理
    participant T as 配音工具
    participant D as 磁盘
    participant B as 检查工具

    C->>W: 派发章节简报
    W->>D: 写计划与旁白稿
    W->>T: 逐 beat 请求配音
    T-->>D: 写 MP3 与 timings.js
    W->>D: 写 BEATS 与页面
    C->>B: 截图与逐帧检查
    B-->>C: 返回问题清单
    C->>D: 登记目录与下一章
```

关键不变量藏在顺序里：**旁白先于分镜**。因为画面的时间点由 `timings.js` 里的锚点秒数决定，如果先画后配音，所有定时都得重写。`references/lessons/lessons.md` 把章节循环写成六步，第 2 步是「beats 与旁白」，第 3 步才是「分镜，先布局后运动」。

`references/core/team.md` 给这条链路配了七个角色：Extract、Narration、Picture、Checks、Review、Rework、Register，并按难度分派模型——抽取用 haiku、绘制用 opus、返工用 opus。协调者的约束相当强硬：

> You don't write the chapter, read the page code or read workers' transcripts

也就是说，主对话只读「接触表」（contact sheet）和几行回复，靠**看**而不是靠读代码来验收。这是把「代理评审」降成本的关键设计：截图是压缩后的证据。

### 机制：文件系统即中间表示

读图目标：三棵目录树如何逐级「提纯」，以及哪一道闸门阻止源材料泄漏到发布树。

```mermaid
flowchart TD
    accTitle: 三棵目录树的提纯路径
    PDF[/教材 PDF/]:::entry --> BOOKS[(books 私有)]:::store
    BOOKS -->|分镜| SITE[(site 静态)]:::store
    BOOKS -->|旁白稿| CONTENT[(content 语音)]:::store
    CONTENT -->|音频与时间| SITE
    SITE --> GATE{交付检查}:::core
    GATE -->|通过| PUB([静态托管]):::ok
    GATE -->|含源页| FAIL[拒绝发布]:::danger
```

`SKILL.md` 对这道闸门的措辞是硬约束：源 PDF、页面图片、抽取文本必须留在静态输出目录之外，并写进 `.gitignore`（`*.pdf`、`books/*/pages/`）。所以「拒绝发布」不是流程建议，而是目录约定加忽略规则的结果。

中间表示的核心是一份 `style.json`。它不是主题配置，而是**跨章节的验收契约**：颜色绑定语义、每个步骤用哪个模型、哪些章节已被批准为基准。

```json
// .claude/skills/papermorph/assets/templates/style.json（节选，省略 scenes / components / images）
{
  "schema": 1,
  "tier": 2,
  "book": { "title": "Book title", "slug": "physics", "language": "en", "readers": "middle school, first physics course", "pilot": "ch10" },
  "words": [
    "The user's own words about the look, verbatim.",
    "ch10 feedback: later words that changed the bar, with the chapter they came from."
  ],
  "look": {
    "palette": { "board": "#1f2b27", "ink": "#f2efe6", "accent": ["#e5533d", "#3d8be5"] },
    "meaning": { "force": "#e5533d", "velocity": "#3d8be5" },
    "fonts": { "text": "system UI", "math": "serif (engine default)" },
    "notation": "SI units with a space (6 N); round to one decimal; say 'newtons' in narration"
  },
  "voice": { "engine": "edge", "voice": "en-US-AndrewNeural", "rate": "-4%" },
  "pacing": { "minutes": [6, 10], "checks": "one or two quick checks inside the lesson, practice at the end" },
  "models": { "extract": "haiku", "narration": "sonnet", "picture": "opus", "checks": "haiku", "review": "sonnet", "rework": "opus", "register": "haiku" },
  "approved": [{ "chapter": "ch10", "why": "whole-frame composition; actors perform the push" }]
}
```

三个字段承担了大部分一致性压力：`look.meaning` 把颜色钉死在概念上（同一章里红色永远是力），`models` 把「哪一步用哪个模型」变成可复用决策，`approved` 则给出「照着这几章做」的参照集。`words` 保存用户原话——它是唯一能阻止代理在第二十章悄悄改变风格的证据。

一个可迁移的点：**把「风格」写成机器可读的契约，而不是提示词里的一段形容词。** 形容词无法被 lint，字段可以。

### 机制：`[[mark]]` 锚点而非逐词对齐

读图目标：一句带标记的旁白，如何变成画面可以直接消费的秒数。

```mermaid
flowchart TD
    accTitle: 标记到秒数的转换
    RAW[/旁白含标记/]:::entry --> SPLIT[[剥离标记]]:::core
    SPLIT --> TTS[Edge 词边界]:::external
    TTS --> WORDS[(词与秒)]:::store
    WORDS --> MAP[[定位首个词]]:::core
    SPLIT --> MAP
    MAP --> TIM[(timings 文件)]:::store
    TIM --> PAGE[[锚点取值]]:::async
    PAGE --> STAGE([补间定时]):::ok
```

这里最反直觉的一点是：**`timings.js` 里没有逐词时间。** 真实文件长这样（`site/apollo-13/ch01/audio/en/timings.js`）：

```js
window.TIMINGS = {
 "real": {
  "dur": 11.349,
  "marks": { "real": 0.38, "y1970": 2.12, "moon": 5.42, "wrong": 6.96, "home": 9.0, "many": 10.34 },
  "cues": [
   [0.0, "Those are real voices, from April 1970."],
   [3.84, "Three astronauts were on their way to the Moon, and something had gone wrong."],
   [8.031, "This is how they got home, with help from many people."]
  ]
 }
};
```

只有三层：`dur`（这一段旁白多长）、`marks`（作者埋的锚点落在第几秒）、`cues`（整句字幕的起点）。粒度是**句子和锚点**，不是词。引擎的 `runBeat` 据此暴露一个取值函数：

```js
// engine/engine.js · runBeat
const b = BEATS[i], tm = TIMINGS[b.id], pre = b.pre || 0;
const m = (k, off = 0) => {
  if (!(k in tm.marks)) throw new Error(`${b.id}: missing mark ${k}`);
  return pre + tm.marks[k] + off;
};
```

缺一个锚点就直接抛错，而不是退化成「从 0 开始播」——这是把配置错误变成启动期错误，而不是让它在观众面前静默错位。

锚点本身来自写作侧。`tts.py` 先把 `[[mark]]` 从朗读文本里剥掉，同时记住它在字符串中的字符位置，再用语音服务返回的词边界把位置映射成秒：

```python
# .claude/skills/papermorph/scripts/tts.py · split_marks
marks, clean, pos = {}, [], 0
# MARK.split alternates text, name, text, name, ...
for i, part in enumerate(MARK.split(raw)):
    if i % 2:
        if part in marks:
            raise ValueError(f"duplicate mark {part!r} in one beat")
        marks[part] = pos
    else:
        clean.append(part)
        pos += len(part)
return "".join(clean), marks, shown
```

配套的 `mark_times()` 用 `time_at(clean, words)` 找「位置之后第一个被念出的词」，找不到就 `SystemExit`。于是**标记的名称只允许字母、数字和下划线**，因为它同时是 JS 键、错误信息里的标识，也是人工排查时的锚。

三层时间的职责分工值得单独记住：

| 层 | 粒度 | 生产者 | 消费者 | 缺失后果 |
| --- | --- | --- | --- | --- |
| `marks` | 作者指定 | 旁白稿里的 `[[name]]` | `m('name', offset)` 定时 | `boot` 抛错，页面不启动 |
| `cues` | 整句 | 标点切句 | 字幕显示、SRT 导出 | 有画面无字幕 |
| `dur` | 整段 | ffprobe 实测 | 节拍长度、进度条分段 | 节拍长度错误 |

字幕还有一个刻意的降级：因为 `cues` 没有词级时间，过长的句子要切成短片时，**按字符宽度比例分摊时间**，而不是等真实词边界。`core/sound.md` 写得很直白：CJK 字符按两个宽度计，切点优先标点、其次空格、再次中日韩字间。这让「儿童读得完」这个产品需求和「没有词级时间」这个技术约束达成了一个诚实的折中。

### 机制：音频时钟驱动的单时间轴

读图目标：一帧之内，`P.t` 到底由谁推进，以及音频卡住时会发生什么。

```mermaid
flowchart TD
    accTitle: 每帧的时钟来源
    FRAME([每帧]):::entry --> HAS{有旁白}:::core
    HAS -->|无| WALL[[跟随墙钟]]:::warn
    HAS -->|有| PRE{前置期内}:::core
    PRE -->|是| WALL
    PRE -->|否| AUDIO[[跟随音频]]:::async
    AUDIO -->|停滞超时| WALL
    AUDIO -->|正常| EVAL[[求值画面]]:::ok
    WALL --> EVAL
    EVAL --> DONE([到达末尾]):::ok
```

这是整个项目最值得抄的一段代码。一个 `requestAnimationFrame` 循环，每帧只做一件事：决定当前节拍的秒数 `P.t`，然后把它交给 `evalTo(P.t)`。

```js
// engine/engine.js · frameStep（2059-2088 行）
function frameStep(now, most) {
  const raw = Math.max(0, now - last) / 1000, dt = Math.min(most, raw);
  last = now;
  clock += dt;
  if (FX.length) { evalTo(clock, FX); FX = FX.filter(w => !w.done); }
  if (P.playing && !P.waiting && !P.done) {
    const a = P.audio, t0 = P.t;
    // While the clip plays, its clock drives the picture; before it starts or after it ends, wall time does.
    const pre = BEATS[P.i].pre || 0;
    if (a && P.t < pre) {   // the picture's lead before the narration, on wall time; then the clip starts
      P.t += dt * P.rate;
      if (P.t >= pre && !P.afail) { a.muted = false; a.currentTime = P.t - pre; voicePlay(a); }
    } else if (a && !P.afail && !a.ended) {
      // the clip moving on drives the clock; one standing still (not started, or run dry mid-way on a lost connection)
      // counts as a stall: nothing to play after 8 s, or stuck for 15, and the picture goes on by wall time
      if (a.currentTime > P.ct) { P.ct = a.currentTime; P.t = Math.max(P.t, pre + a.currentTime); P.stall = 0; }
      else if ((P.stall += dt) > (a.readyState < 2 ? 8 : 15)) soundFailed();
      else if (a.paused && (P.stall * 2 | 0) !== ((P.stall - dt) * 2 | 0)) voicePlay(a);
    } else P.t += dt * P.rate;
    P.lost += raw * P.rate - (P.t - t0);
    const back = P.back = SND.bgm.some(m => m.beats.includes(BEATS[P.i].id)) ? Math.max(0, Math.min(HOLD, P.lost)) : 0;
    evalTo(P.t);
    if (P.t >= P.end - back) beatDone();
  } else if (P.playing && P.waiting && !P.done && CHAPTER.film) idleAt(P.idle + dt * P.rate);
  soundTick(dt);
  syncLinks();
  ui();
}
```

四个不变量，缺一不可：

1. **`P.t` 只增不减**（`Math.max`），所以音频的抖动不会让画面倒退。
2. **停滞有分级阈值**：音频连元数据都没准备好，等 8 秒；已在播但卡住，等 15 秒。超时才 `soundFailed()` 切到墙钟。
3. **停滞期间画面冻结**，不是「继续播」。这是有意为之——宁可停住等声音，也不让声画错位。
4. **`P.lost` 把停摆时间还给音乐**：有背景音乐的节拍会从结尾的 `HOLD` 里扣回这段，保证音乐与画面不逐拍漂移。

最后一条最容易被忽略。它说明作者意识到「音频时钟」会带来一个副作用：帧率抖动或缓冲会让每拍实际时长变长，而音乐是按真实时间走的。这个补偿只在有音乐的节拍上生效（`SND.bgm.some(...)`），没有音乐就不需要。

时钟源的边界条件可以整理成一张表：

| 时钟源 | 进入条件 | 表现 | 退出条件 |
| --- | --- | --- | --- |
| 墙钟 | 无旁白、前置期 `pre` 内、或音频已失败 | `P.t += dt * rate` 自由前进 | 进入旁白区间或节拍结束 |
| 音频 | 有旁白且已过 `pre` | 跟随 `audio.currentTime`，只增不减 | 音频 `ended` 或停滞超时 |
| 冻结 | 有旁白但 `currentTime` 未前进 | `P.t` 不动，UI 仍响应 | 声音恢复或超过 8/15 秒 |
| 失败 | 停滞超过阈值或 `play()` 被拒 | 显示提示，退回墙钟 | 本拍结束，下一拍重试 |

顺带一提，隐藏标签页时音频时钟会停，所以引擎另有一个 250ms 的定时器在 `document.hidden` 时补帧，让章节能跨节拍继续。这是「音频为主时钟」必然要补的洞。

### 机制：确定性重放与逐帧导出

读图目标：为什么「导出一部 1080p 视频」不需要录屏，也不需要导航到每一帧的 URL。

```mermaid
sequenceDiagram
    accTitle: 逐帧导出时序
    participant E as 导出脚本
    participant B as 浏览器
    participant G as 引擎
    participant F as ffmpeg

    E->>B: 打开节拍冻结页
    B->>G: boot 并构建节拍
    E->>B: 设 P.t 并求值
    B-->>E: 截取舞台帧
    E->>F: 写入 JPEG 序列
    E->>G: 读取整句字幕
    G-->>E: 返回 cue 列表
    E->>F: 合成 H.264 与 AAC
```

因为画面是 `t` 的纯函数，导出器只需要「把时钟拨到某一刻，然后截图」。没有播放、没有等待、没有录屏丢帧：

```python
# .claude/skills/papermorph/scripts/export.py · shoot（节选）
async def shoot(w, i, f):
    if opened.get(w) != i:
        await open_beat(w, base, i); opened[w], last[w] = i, -1
    # evalTo only runs forward and a tween takes its start value when first reached, so overlapping tweens
    # depend on the frames before: each browser steps every frame since its last shot, as one browser would
    await w.evaluate('([ts, wait]) => { for (const t of ts) { if (wait !== null && t > wait && P.idleAt) { P.t = wait; evalTo(wait); P.idleAt(t - wait); } else { P.t = t; evalTo(t); } } }',
                     [[g / a.fps for g in range(last[w] + 1, f + 1)], waits.get(info['beats'][i]['id'])])
    last[w] = f
    return await w.screenshot(clip=clip, type='jpeg', quality=92)
```

注释里那句「each browser steps every frame since its last shot」是整段最关键的工程教训：`evalTo` 只会向前求值，一个补间在**首次被触达时**才取起始值。所以多浏览器并行时，每个浏览器必须把它上次截图以来的每一帧都补走一遍，否则重叠补间的起点会与单浏览器不一致——画面看起来一样，但中间帧会跳。

再叠加两个细节，导出才真正稳定：

- 帧数用**全局连续时钟**两端取整：`count = round((offset + end) * fps) - round(offset * fps)`，而不是每拍各自 `round` 再累加，避免逐拍漂移。
- 字幕不重新解析页面文本，而是向引擎要 `ENGINE.captionCues(id)`，保证 SRT 与页面显示同一份切分逻辑。

这套做法和 Playwright 自带的 `page.clock` 是两种哲学：`page.clock` 是「冻结浏览器的时间」来测定时行为；这里是「让应用自己暴露一个时间坐标」再驱动它。后者多写一个 `evalTo`，换来的是不依赖浏览器实现、可在任意环境复现同一帧。

### 边界：逐书冻结的引擎副本

读图目标：为什么每本书里都有一份引擎，以及升级时到底覆盖什么、保留什么。

```mermaid
flowchart LR
    accTitle: 引擎同步只覆盖共享文件
    ENG[(engine 源)]:::store --> CMP[[逐字节比较]]:::core
    CMP --> LIB[(书的 lib 副本)]:::store
    CMP -.-> CSS[book.css 保护]:::warn
```

```python
# .claude/skills/papermorph/scripts/engine.py（节选）
shared = sorted(p for p in engine.iterdir() if p.suffix in ('.js', '.css') and p.name != OWN)
stale = []
for book in books(a.target):
    lib = book / 'lib'
    pairs = [(src, lib / src.name) for src in shared]
    for src, dst in pairs:
        if dst.exists() and filecmp.cmp(src, dst, shallow=False):
            continue
        stale.append(dst)
        if not a.check:
            lib.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
    if not (lib / OWN).exists():
        shutil.copyfile(engine / OWN, lib / OWN)
```

`OWN = 'book.css'`，所以每本书自己的样式变量（`--progress-key`、`--caption-chars`、`--math-font`）永远不会被覆盖；其余 `*.js`、`*.css` 只在字节不同时复制，`--check` 则只报告差异并以退出码 1 结束。

这是「复制而非链接」的经典权衡：书的发布不依赖外部路径，代价是一次引擎修复要遍历所有书。源码里 `DEFAULT` 常量指向 `DozenTwelve/Papermorph@engine-v2.16`，没有版本清单文件——想知道某本书用的是哪版引擎，只能靠比较字节。

### 交付：SCORM 会话与降级

读图目标：一个纯静态网页，如何在不改引擎的前提下把成绩送进 LMS。

```mermaid
sequenceDiagram
    accTitle: SCORM 启动与上报
    participant L as LMS
    participant H as 启动页
    participant P as 章页面
    participant G as 引擎

    L->>H: 启动 SCO
    H->>L: Initialize
    H->>L: 读取 suspend_data
    H->>P: 载入书页
    P->>G: boot 并播放
    P->>H: 进度变化与完成
    H->>L: SetValue 并 Commit
    P->>H: 页面卸载
    H->>L: Terminate
```

```mermaid
stateDiagram-v2
    accTitle: SCORM 会话状态
    [*] --> 查找API
    查找API --> 无LMS: 未找到
    查找API --> 已连接: 初始化成功
    查找API --> 无LMS: 初始化失败
    已连接 --> 已连接: 上报与提交
    已连接 --> 已结束: Terminate
    无LMS --> 已结束: 关闭页面
    已结束 --> [*]
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 查找 API | 启动页加载 | 沿父帧最多 12 层找 `API_1484_11` 或 `API`，再试 `opener` | 无，纯发现 |
| 已连接 | `Initialize` 返回 `'true'` | 读写 `cmi.*`，每次变更后 `Commit` | 上报进度、成绩、位置 |
| 无 LMS | 未找到或初始化失败 | 只打一条 `warn`，进度留在内存，刷新即丢 | 仅当次访问有效 |
| 已结束 | `pagehide` 或 `beforeunload` | 写 `session_time` 与 `exit`，`Terminate` 只执行一次 | 无 |

双版本适配被压成一个对象映射，这是最省代码的一层抽象：

```js
// .claude/skills/papermorph/assets/scorm/scorm-host.js
const v2004 = CFG.version === '2004';
const raw = findAPI(v2004 ? 'API_1484_11' : 'API');
const lms = raw && (v2004 ? {
  init: () => raw.Initialize(''), get: k => raw.GetValue(k), set: (k, v) => raw.SetValue(k, String(v)),
  commit: () => raw.Commit(''), finish: () => raw.Terminate(''), err: () => raw.GetLastError(),
} : {
  init: () => raw.LMSInitialize(''), get: k => raw.LMSGetValue(k), set: (k, v) => raw.LMSSetValue(k, String(v)),
  commit: () => raw.LMSCommit(''), finish: () => raw.LMSFinish(''), err: () => raw.LMSGetLastError(),
});
let live = false;
if (lms) live = String(lms.init()) === 'true';
if (!live) console.warn(`[scorm] No SCORM ${CFG.version} API found; progress is kept for this visit only.`);
```

真正巧妙的是桥接层没有改引擎。它依赖引擎把 `progress` 和 `finishCard` 暴露成可覆盖的全局：

```js
// .claude/skills/papermorph/assets/scorm/scorm-bridge.js（节选）
if (typeof progress === 'function' && typeof finishCard === 'function') {
  const own = progress;
  progress = function (f) {
    const p = host.progress();
    f(p);
    host.save(p);
    own(f);                                  // keep the page's localStorage copy in step
  };
  const card = finishCard;
  finishCard = function () {
    card.apply(this, arguments);
    let right = 0, total = 0;
    for (const v of Object.values(typeof SCORE === 'object' ? SCORE : {})) { right += v.right; total += v.total; }
    host.finished(CHAPTER.number, right, total);
  };
}
```

这带来一个**真实的缺陷**，值得在选型时知道：没有 LMS 时，`host.progress()` 返回空状态，桥接层仍会把它写回 `localStorage`，于是每次加载都会把本地进度种子清空。源码只承诺「进度当次访问有效」，没有承诺「无 LMS 时保留本地进度」。这是一处可以用一行判断修好的边界，但截至本文核对的提交仍然存在。

另外两个细节也来自真实约束：`suspend_data` 用明文 JSON（`{done, last, s}`），因为结构远小于 SCORM 1.2 的 4096 字符上限；桥接层还会把所有同源目录链接改写成 `index.html`，因为 LMS 的文件服务器通常不为目录 URL 提供默认文档。

## 实践建议

### 最小接入

读图目标：从零到看见第一章，需要哪几个文件和命令。

```mermaid
flowchart LR
    accTitle: 最短上手路径
    A([安装技能]):::entry --> B[选层级]:::core
    B --> C[生成首章]:::async
    C --> D[本地预览]:::warn
    D --> E([导出或打包]):::ok
```

```bash
npx skills add DozenTwelve/Papermorph --skill papermorph --agent claude-code
uv run --with playwright playwright install chromium firefox
python3 .claude/skills/papermorph/scripts/serve.py 8765 site
```

装完之后在代理里输入 `/papermorph`。它会自己找项目里的 PDF（或问你要故事），判断书的类型，建议先做哪一章、需要多少动画，并在每一步给一个推荐选项。这些回答最终落进 `books/<book>/style.json`，后续每章都按它生成。

一个最小的章节页只需要三样东西：`CHAPTER`、`BEATS`、`boot()`。真实项目里长这样（`site/elementary-algebra/ch01/index.html`）：

```js
const CHAPTER = { number: 1, title: 'Types of numbers', minutes: 8, next: '../ch02/' };

const BEATS = [
  ['intro', 'Types of numbers', (m, D) => {
    const g = S.title = G(scene, { o: 0, y: 24 });
    T(g, 'Types of numbers', { x: 800, y: 425, size: 96, weight: 600, anchor: 'middle' });
    tw(g, { o: 1, y: 0 }, .2, 1.1, out);
    tw(g, { o: 0, y: -24 }, D - .9, .8);
  }],
];
```

`m` 是锚点取值函数，`D` 是旁白结束时刻。注意这里没有任何「等待 0.5 秒」之类的墙钟调用——所有时间都是相对节拍的偏移，所以拖动进度条能精确重建同一帧。

### 选型

读图目标：先按输入形态分流，再决定要不要 LMS 那一层壳。

```mermaid
flowchart TD
    accTitle: 形态分流
    Q([输入是什么]):::entry --> T{产物形态}:::core
    T -->|教材| L[课程书]:::ok
    T -->|故事| P[绘本]:::ok
    T -->|论点| F[影片]:::ok
    T -->|史料地图| E[探索页]:::ok
```

| 形态 | 适用条件 | 代价 |
| --- | --- | --- |
| 课程书 | 有成体系的教材、需要练习与判分 | 最长链路：抽取、分章、题目、判分都要验 |
| 绘本 | 故事短、画面可代码绘制或已有扫描图 | 需要口型、纸偶分层、点读逻辑 |
| 影片 | 已有可信史料与公版图片 | 依赖外部素材授权，音乐与音效要另做 |
| 探索页 | 核心是地图与年份 | 不走引擎，自己一套播放器，复用度最低 |

判断标准可以更简单：**如果内容的价值在「讲解的顺序」，选课程书；在「一个画面」，选影片；在「读者自己的路径」，选探索页。** 三者的引擎成本依次下降，内容成本依次上升。

### 排障

读图目标：按可观察症状分流，而不是逐个文件猜。

```mermaid
flowchart TD
    accTitle: 不同步或空白的排查
    S([不同步或空白]):::entry --> A{时间轴齐全}:::core
    A -->|否| F1[重跑配音]:::danger
    A -->|是| B{控制台报错}:::core
    B -->|有| F2[按标记定位]:::warn
    B -->|无| C{仅某浏览器}:::core
    C -->|是| F3[查滤镜形状]:::warn
    C -->|否| F4[查引擎副本]:::warn
```

| 症状 | 下一步检查 | 依据 |
| --- | --- | --- |
| 页面白屏、控制台 `missing mark` | 比对旁白稿的 `[[name]]` 与 `m('name')` 拼写 | `runBeat` 对缺失锚点直接抛错 |
| 有画面无声音 | 看是否被浏览器自动播放策略拦截，`#soundNote` 是否出现 | `voicePlay` 捕获 `NotAllowedError` 后置 `afail` |
| 画面卡住不动但声音在走 | 查该节拍是否在停滞阈值内，网络是否断 | 8 秒 / 15 秒分级阈值 |
| 只有 Firefox 卡顿 | 查是否有滤镜压在动画上、大形状被缩放旋转 | 参考手册明确记录 200ms/帧 的实测 |
| 某本书行为与文档不符 | 比较该书 `lib/` 与 `engine/` 的字节差异 | 引擎是逐书副本，可能落后 |

最后一条尤其重要：**文档描述的是 `DEFAULT` 指向的发布版，不是任意一本书里的副本。** 遇到「文档说可以、书里不行」，先跑 `engine.py --check`。

### 已知限制

- **进度是章节级，不是秒级。** `progress()` 只在 `boot`、`finishCard`、`filmDone` 三处写入，播放中不落盘，也不保存播放头。所以刷新后回到章节开头，不是上次暂停处。
- **字幕没有词级高亮。** `timings.js` 不含词时间，过长句子按字符宽度分摊，片段起点与真实发音可能差到 0.3 秒量级。
- **无 LMS 时本地进度会被清空。** 桥接层把空的 `host.progress()` 写回 `localStorage`，见上一节。
- **引擎副本无版本标记。** `engine.py` 不写清单，`engine.js` 里也没有版本字符串，只能靠字节比较或缓存目录推断。
- **付费步骤是外部依赖。** ElevenLabs 配音、OpenRouter 图生视频、OpenAI 绘图都需要各自的 key，仓库只提供调用与计费台账，不提供额度。

### 架构级可复用要点

| 要点 | 结论 | 适用条件与代价 |
| --- | --- | --- |
| 把生成过程拆成「私有工作区 / 中间产物 / 交付物」 | 源材料永不进发布树，评审记录可留在私有区 | 需要一条明确的「登记」步骤，否则产物会漂移 |
| 用作者埋点替代强制对齐 | 时间轴可读、可审查、可手改 | 埋点写错即启动失败，需要好的错误信息 |
| 让画面成为时间的纯函数 | 播放、拖动、冻结、导出共用一套代码 | 禁止任何逐帧累加状态，作者要改思维习惯 |
| 音频做主时钟、墙钟兜底 | 声画天然同步，网络抖动可降级 | 必须处理停滞冻结与音乐漂移补偿 |
| 逐书冻结依赖 | 升级不破坏已发布的书 | 修复要遍历分发，且缺版本可追溯性 |
| 用「看截图」代替「读代码」做评审 | 代理评审成本低、可并行 | 截图是压缩证据，细节问题仍需代码级检查 |

如果只带走一条：**当你的系统里有一个不确定的生成器（LLM）和一个需要确定的消费者（播放器、渲染器、评测器）时，把两者之间的契约写成文件，而不是写成提示词。** Papermorph 的 `style.json`、`timings.js`、`timings` 里的 `marks`，本质上都是这种契约。

## 参考来源

### 相关高星 GitHub 仓库

- [remotion-dev/remotion](https://github.com/remotion-dev/remotion)：用 React 以「帧」为单位编程生成视频，可与本文的逐帧导出对照——它把帧号变成一等公民，Papermorph 则把时间 `t` 变成一等公民。
- [motion-canvas/motion-canvas](https://github.com/motion-canvas/motion-canvas)：用代码编排动画时间轴，适合比较「生成器 + 时间轴」的两种抽象方式。
- [jcputney/scorm-again](https://github.com/jcputney/scorm-again)：现代 SCORM 运行时库，可对照本文的 `API_1484_11` / `API` 双版本映射与 `suspend_data` 处理。
- [rany2/edge-tts](https://github.com/rany2/edge-tts)：Papermorph 默认配音链路所用的库，其词边界事件正是 `[[mark]]` 能落到秒数的前提。

### 相关深度文章与官方资料

- [Playwright Clock](https://playwright.dev/docs/clock)：官方文档说明如何安装与控制浏览器时钟；对照本文可见 Papermorph 选择「应用自暴露时间坐标」而非冻结浏览器时间。
- [Playwright Videos](https://playwright.dev/docs/videos)：内置录屏能力的边界，能解释为什么逐帧截图加编码比录屏更适合确定性导出。
- [SCORM Run-Time 技术说明](https://scorm.com/scorm-explained/technical-scorm/run-time/)：确认 SCORM 1.2 与 2004 的 API 对象名、`Initialize`/`Terminate` 会话语义，是本文 SCORM 一节的外部依据。
- [MDN：HTMLMediaElement.currentTime](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/currentTime)：音频元素时间坐标的规范定义，是「音频驱动时钟」的底层契约。

说明：本轮检索接口不可用，以上链接均以直接抓取核验（HTTP 200，并核对页面标题或正文）后引用；仓库内的具体论断均以对应源码路径与符号为准，未核验之处已在正文标注「材料未说明」。
