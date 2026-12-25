---
slug: ziwei-doushu-chart-engine-source-guide
title: 紫微斗数排盘引擎源码导读：口径、校订表与单一时间链路
summary: 从 ziwei-doushu 的真实排盘链路出发，拆解真太阳时与晚子时换日、iztro 适配与星曜校订表、闰月校验、展示层派生和缺失的 AI 接口边界，并给出可复现的最小接入与验证方法。
topics:
- open-source
tags:
- architecture
- typescript
- true-solar-time
- calendar-conversion
- chart-engine
language: zh
status: published
access: free
published_at: 2026-12-25T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/renhuai123/ziwei-doushu
  references: []
  generated_at: 2026-12-25T09:24:57.181Z
---

## 核心结论

`ziwei-doushu` 的开源价值不在页面，而在 `lib/ziwei` 把历法、真太阳时、流派校订和排盘装配拆成了**可单测的 TypeScript 边界**。

- **真正的时间口径**：`BirthInfo.hour` 是 0–11 的**时辰支索引**，不是钟表小时；`generateChart` 只接收它，所以**真太阳时**校正必须在更早的入口完成。
- **两条入口一条路**：Web 表单走 `formToBirthInfo`，库调用者走 `generateTrueSolarChart` 或 `resolveTrueSolarBirthInfo`；它们都落到 `calculateTrueSolarTime` + `resolveZiweiDayOffset` + `shiftGregorianDate`。
- **排盘是适配加校订**：`generateChart` 的**排盘装配**以 iztro 为基础星盘，再用 `school-data.ts` 的流派表、`applySchoolKuiyue`、`applySchoolJiekong` 等补丁统一口径。
- **失败要显式**：非法日期、时辰索引、性别、闰月策略都抛 `RangeError`，==无效输入应当场拒绝而不是被猜测==，不让上游库静默顺延日期或回退分支。
- **边界要诚实**：开源仓库只包含排盘引擎和示例界面；`/api/interpret`、`/api/heming`、`/api/generate` 等后端接口不在此仓库，前端会识别 404 并降级。

==只有让日期和时辰支共享同一次太阳时判定，换日边界才不会漂移==；这篇文章沿着这条不变量展开整个仓库。

## 背景

仓库表面上是一个 Next.js 站点，**实际最值得读的是 `lib/ziwei/` 排盘内核**。README 同时发布了 2.362 TB 解读数据、17 集课堂笔记和古籍原文，这些是离线资产，不进入请求链路。

| 目录 | 角色 | 是否进入运行时 |
| --- | --- | --- |
| `lib/ziwei/` | 时间校正、排盘、流派表、格局、十二神 | 是 |
| `lib/classics/`、`lib/seo/` | 古籍与星曜知识静态数据 | 是，纯静态 |
| `lib/nihai/` | 整理后的课堂与人物资料 | 是，纯静态 |
| `app/chart/`、`app/heming/` | 可运行示例页面 | 是 |
| `app/library/`、`app/knowledge/` | 原文与知识阅读页 | 是，Next 渲染 |
| `research/`、`docs/` | 课堂整理与审校材料 | 否 |
| `scripts/regression/` | 27 个排盘回归脚本 | 开发与 CI |

README 给了一个很适合当入口的例子：出生时间都填 2000 年 1 月 31 日 23:30，东八区，只把经度从东经 120° 改成 100°，两张盘会落在不同的农历日和时辰。这个现象背后不是某一个公式，而是“经度修正、**均时差**、**晚子时换日**、历法换算”四层规则叠加。

本文基于提交 `048daec`（2026-12-23），依赖版本为 Next `16.4.6`、React `19.2.5`、iztro `2.5.8`、lunar-javascript `1.7.3`。我在本地执行了 `npm run typecheck` 和全部回归脚本；下面的示例输出来自实际调用。

后面四节构成深入分析：**先分层、再拆组件、再看类型与链路、最后抽离机制**。

## 系统全景

### 典型用例与约束

先设定一个真实场景：用户打开 `/chart`，填写**公历生日、钟点、地点与性别**，希望**打开即见十二宫、主星、四化和当前大限**；如果以后要接 AI，还希望同一张命盘能直接作为请求体发后端。

```mermaid
flowchart TD
  accTitle: 浏览器表单如何约束并生成排盘
  N0["浏览器表单"]
  N1["日期与年份约束"]
  N2["东八区校正"]
  N3["BirthInfo.hour"]
  N4["浏览器内排盘"]
  N5["ZiweiChart"]
  N0 -->|"公历 1900-2050"| N1
  N1 -->|"仅东八区校正"| N2
  N2 -->|"时辰支索引"| N3
  N3 -->|"无数据库"| N4
  N4 -->|"输出可序列化"| N5
```

这个用例受几组硬约束。输入来自浏览器表单，日期是公历，年份限制在 1900–2050；Web 表单只按东八区做校正，不自动识别夏令时；`BirthInfo.hour` 已经是时辰支索引；示例页面没有数据库，排盘必须在浏览器内完成。输出 `ZiweiChart` 要能被序列化；示例排盘在**浏览器内完成**，供展示和后续接口复用。

用 README 的样例实际跑一遍，能看到地点如何改变排盘结果：

| 输入（东八区、男性） | 排盘日 | 时辰支 | 命宫 | 五行局 | 命宫主星 |
| --- | --- | --- | --- | --- | --- |
| 2000-01-31 23:30，经度 120° | 2000-02-01 | 0（子） | 丑 | 水二局 | 天机 |
| 2000-01-31 23:30，经度 100° | 2000-01-31 | 11（亥） | 寅 | 火六局 | 空宫，借对宫天同、天梁 |

读图提示：下图是逻辑分层，不是进程图；示例排盘内核被打进浏览器，部署边界另见实践建议中的部署图。

```mermaid
flowchart TD
    accTitle: 排盘引擎的分层组件与依赖方向

    subgraph Browser[浏览器]
        UI([页面与组件]):::entry
        Store[(本地存储)]:::store
    end

    subgraph Core[排盘内核 客户端同进程]
        Time[时间入口]:::core
        Algo[排盘装配]:::core
        Derive[领域派生]:::core
    end

    subgraph Deps[上游依赖]
        Iztro[iztro]:::external
        Lunar[农历库]:::external
    end

    subgraph Backend[Next 服务端]
        API[缺失 AI 接口]:::warn
    end

    UI --> Time
    UI --> Algo
    UI --> Derive
    Algo --> Iztro
    Algo --> Lunar
    UI -.-> Store
    UI -.-> API
```

依赖方向很集中：页面依赖时间入口、排盘装配和领域派生，形成**单向分层**；排盘装配再依赖 iztro 与 lunar-javascript；本地存储和 AI 接口是浏览器侧的虚线边界。除 Next 页面壳和静态内容外，开源示例的排盘都在客户端执行；后端只留下缺失的接口路径。

把功能映射到组件后，系统的状态归属就清楚了：

| 子系统 | 组件 | 调用方或入口 | 输入 → 输出 | 状态归属 | 源码位置 |
| --- | --- | --- | --- | --- | --- |
| 输入与时间 | 出生表单与表单转换 | `/chart`、`/heming`、表单提交 | 表单字段 → `BirthInfo` | React 组件本地状态 | `components/BirthForm.tsx`、`lib/ziwei/share.ts` |
| 输入与时间 | 真太阳时入口 | 库调用者、`chart-entry` 回归 | 钟点 + 经度 + 时区 → `BirthInfo` 或 `ZiweiChart` | 无状态纯函数 | `lib/ziwei/chart-entry.ts`、`lib/ziwei/true-solar-time.ts` |
| 输入与时间 | 夏令时与钟点平移 | 测试与调用方手动接入 | 日期或钟表读数 → 判定结果或平移读数 | 常量表，无状态 | `lib/ziwei/dst-cn.ts`、`lib/ziwei/clock-adjust.ts` |
| 排盘装配 | 排盘主函数 | 页面、库调用者、合盘 | `BirthInfo` + 闰月策略 → `ZiweiChart` | 模块级流派状态、iztro 全局配置 | `lib/ziwei/algorithm.ts` 的 `generateChart` |
| 排盘装配 | 亮度与流派表 | `generateChart`、库调用者 | 星名 + 宫支 + 流派 → 亮度字 | 静态表 + 模块级当前流派 | `lib/ziwei/school-data.ts`、`school-tables.generated.ts` |
| 排盘装配 | 闰月与农历 | `generateChart`、`getLunarInfo` | 公历生日 + 策略 → 有效农历日、四柱 | 无状态纯函数 | `lib/ziwei/algorithm.ts` 的 `resolveEffectiveLunarDate`、`getLunarInfo` |
| 领域派生 | 格局识别 | `detectPatterns` 调用方 | `ZiweiChart` → `Pattern[]` | 无状态，标注 `server-only` | `lib/ziwei/patterns.ts` |
| 领域派生 | 运限叠加与十二神 | `ChartBoard`、`TimeNav` | 视图与年份 → 四化映射、十二神名 | React 组件本地状态 | `components/TimeNav.tsx`、`lib/ziwei/shier-shen.ts` |
| 页面边界 | 命盘渲染 | `/chart` 页面 | `ZiweiChart` → 十二宫网格与选中态 | `useState` 保存选中宫支与时间视图 | `components/ChartBoard.tsx`、`PalaceCell.tsx` |
| 页面边界 | AI 解读面板 | `/chart`、`/heming` | 命盘快照 + 消息 → 流式文本 | 消息列表、`loading`、请求锁 | `components/InsightPanel.tsx`、`ChatPanel.tsx`、`app/heming/page.tsx` |

这种划分的核心是让**时间判定**只发生一次，让**排盘装配**可替换，让**展示派生**只读。合并边界会立刻破坏这个结构：

| 如果合并边界 | 直接后果 | 源码依据 |
| --- | --- | --- |
| 把真太阳时塞进 `generateChart` | `BirthInfo` 只有时辰支，没有原始钟点和时区；还会改变既有调用的默认结果 | `chart-entry.ts` 文件头明确说明不修改 `generateChart` |
| 让页面手拼 `BirthInfo` | 预览、提交、合盘各写一套换日逻辑，时辰边界会漂移 | `share.ts` 与 `chart-entry.test.ts` 锁住单一路径 |
| 把格局计算并入排盘 | 排盘输出会依赖 `server-only` 模块，且每次排盘都做可选分析 | `patterns.ts` 顶部 `import 'server-only'` |
| 把模型调用并入排盘 | 没有密钥或接口时连命盘都无法生成 | `app/chart/page.tsx` 明确排盘不需要 API Key |

## 核心组件逐一拆解

### 子系统一：输入与时间口径

这组组件负责把“用户填的钟表时间”变成引擎能接受的 `BirthInfo`，核心是**把钟表时间归一成排盘输入**。边界在 `BirthInfo`：一旦进入它，`hour` 已经是时辰支，`year/month/day` 已经是排盘日。

#### 1. 出生表单与表单转换

用途是把表单状态统一收口到 `formToBirthInfo`，并用 `formToTrueSolarTime` 给预览提供同一份校正结果，做到**预览与提交同源**。它解决的问题是预览、提交和 URL 分享三处各自解析时间造成的口径漂移。

读图提示：预览与提交共用同一个太阳时函数，晚子时才触发日期加一天。

```mermaid
flowchart TD
    accTitle: 表单预览与提交共用一条时间转换路径
    A([填写生日与经度]):::entry --> B[计算真太阳时]:::core
    B --> C{晚子时换日}:::core
    C -->|是| D[排盘日加一天]:::core
    C -->|否| E[沿用输入日期]:::core
    D --> F[生成 BirthInfo]:::core
    E --> F
    F --> G([BirthInfo]):::ok
```

表单每改一个字段，`BirthForm` 重新计算 `solarTime`，展示校正后的时辰和分钟数；**预览与提交共享同一套判定**。提交时 `formToBirthInfo` 再走同一个 `formToTrueSolarTime` 生成最终 `BirthInfo`。预览与提交因此共享同一套判定，除非用户勾选“时辰不详”。

`BirthForm` 的 `handleSubmit` 在表单校验通过后调用 `onSubmit(formToBirthInfo(form))`，`/chart` 页面随后把结果交给 `generateChart`；**表单不直接构造 `BirthInfo`**。`/heming` 页面复用同一转换函数，避免两套页面在晚子时边界上排错。

| 用法 | 触发条件 | 入口 | 输入 | 可观察结果 |
| --- | --- | --- | --- | --- |
| 实时预览 | 表单字段变化 | `formToTrueSolarTime` | 日期、钟点、是否选省、经度 | 校正后时辰与分钟数 |
| 提交起盘 | 点击起盘且日期合法 | `formToBirthInfo` | 完整 `BirthFormState` | `BirthInfo`，晚子时日期加一 |
| 分享链接 | 生成分享参数 | `formToSearchParams` | 表单状态 | `y/m/d/h/mi/p/c/lo/g` 等参数 |
| 回填链接 | 打开带参链接 | `searchParamsToForm` | URL 查询参数 | 表单状态，经度越界回落 120 |

下面这段是 `lib/ziwei/share.ts` 的 `formToBirthInfo`（节选）；它把**真太阳时判定和日期平移绑在一起**。

```ts
// lib/ziwei/share.ts — formToBirthInfo 节选
export function formToBirthInfo(form: BirthFormState): BirthInfo {
  let y = parseInt(form.year) || 0;
  let m = parseInt(form.month) || 0;
  let d = parseInt(form.day) || 0;
  let hour = 0;

  // 晚子时换日按真太阳时判定，与时辰支同一口径
  if (!form.unknownTime) {
    const solar = formToTrueSolarTime(form);
    hour = solar.branch;
    const dayOffset = resolveZiweiDayOffset(solar);
    if (dayOffset !== 0 && solar.dateValid) {
      // 同一份 solar 同时决定 hour 与日期偏移，避免两次判定打架
      ({ year: y, month: m, day: d } = shiftGregorianDate({ year: y, month: m, day: d }, dayOffset));
    }
  }

  return {
    year: y, month: m, day: d,
    hour,
    gender: form.gender,
    name: form.name || undefined,
    province: form.province || undefined,
    city: form.city || undefined,
    longitude: form.province ? form.longitude : undefined,
  };
}
```

```mermaid
flowchart TD
  accTitle: 缺少省份或时辰未知时如何转换
  N0["form.province"]
  N1["formToTrueSolarTime"]
  N2["不校正"]
  N3["unknownTime"]
  N4["BirthInfo"]
  N5["未知标记"]
  N6["日期不换日"]
  N0 -->|"有省份才传经度"| N1
  N1 -->|"未传 longitude 则退化"| N2
  N2 -->|"校正自动退化"| N4
  N3 -->|"hour 保持 0"| N4
  N3 -->|"日期不换日"| N6
  N6 -->|"保持原日期"| N4
  N4 -->|"未保留未知标记"| N5
```

注意 `form.province` **决定是否传经度**：只填了日期、钟点但没有选省份时，`formToTrueSolarTime` 不会传 `longitude`，校正自动退化为“不校正”。另外，`unknownTime` 分支让 `hour` 保持 0、日期不换日，等于把“时辰不详”近似成早子时；`BirthInfo` 里没有保留这个未知标记。

**设计与实践**

| 设计与实践项 | 结论 |
| --- | --- |
| 核心设计与不变量 | 一个表单状态只经过一个转换器；预览和提交共享 `calculateTrueSolarTime` 的结果，日期与时辰支同源。 |
| 防住的具体故障 | 防止“预览显示亥时、提交却按子时换日”和 `/chart` 与 `/heming` 对同一表单差一天。 |
| 可迁移实践 | 把所有输入集中到一个边界转换函数。适用条件：多页面、多入口共用同一表单。代价：转换器依赖界面字段结构；更简单的替代是让页面只提交原始字段，由服务端统一转换。 |
| 最小契约与边界测试 | 转换后不得丢失原始钟点与经度；`2000-01-31 23:30`、经度 100° 必须得到 `2000-01-31`、`hour=11`，经度 120° 必须得到 `2000-02-01`、`hour=0`。 |

#### 2. 真太阳时入口

这个组件给“手里有原始钟点和经度”的库调用者使用，体现**两个入口、一条路径**：`resolveTrueSolarBirthInfo` 只做换算，`generateTrueSolarChart` 再组合 `generateChart`。它不修改 `generateChart` 的默认行为，避免破坏现有调用。

读图提示：经度修正与均时差先得到真太阳时，再统一决定是否跨日。

```mermaid
flowchart TD
    accTitle: 真太阳时如何得到时辰支与排盘日
    A([钟点 经度 时区]):::entry --> B[经度修正]:::core
    B --> C[均时差]:::core
    C --> D{真太阳时跨日}:::core
    D -->|向前| E[日期减一天]:::core
    D -->|向后| F[日期加一天]:::core
    D -->|同日| G[沿用输入日期]:::core
    E --> H([BirthInfo]):::ok
    F --> H
    G --> H
```

换算公式在 `true-solar-time.ts`：**经度修正加均时差**，经度修正按“出生地经度 − 时区中央经线”乘以 4 分钟，均时差用 NOAA 的 fractional-year 近似式。`utcOffsetMinutes` 不传时按东八区 480 分钟处理，国内旧数据因此保持兼容，但海外调用者不传偏移会得到不同日期。

`resolveTrueSolarBirthInfo` 会检查钟点合法性：**没有钟点就原样返回**；缺少合法经度时不做经度与均时差校正，但仍会用钟点重算时辰支和日期偏移。调用者若以为“传了 longitude 就会自动校正”，就会在这里踩空，因为 `generateChart` 本身不读 `longitude`。

```ts
// lib/ziwei/chart-entry.ts — resolveTrueSolarBirthInfo 节选
export function resolveTrueSolarBirthInfo(
  birthInfo: BirthInfo,
  clock?: ClockBirthInput,
  opts: TrueSolarChartOptions = {},
): BirthInfo {
  const src = clock ?? extractClock(birthInfo);
  if (!src) return birthInfo; // 没有原始钟点，无法校正

  if (!isValidClock(src.clockHour, src.clockMinute)) {
    throw new RangeError(
      `clock must be valid clock time; received ${src.clockHour}:${src.clockMinute}`,
    );
  }

  const longitude = birthInfo.longitude;
  const hasLongitude = longitude !== undefined && Number.isFinite(longitude);
  const solar = calculateTrueSolarTime({
    year: src.year, month: src.month, day: src.day,
    clockHour: src.clockHour, clockMinute: src.clockMinute,
    longitude: hasLongitude ? longitude : undefined,
    utcOffsetMinutes: src.utcOffsetMinutes ?? opts.utcOffsetMinutes,
  });

  // 排盘日与时辰支来自同一个 solar，晚子时默认按次日
  const dayOffset = resolveZiweiDayOffset(solar, opts.lateZishi ?? 'next-day');
  const chartDate = dayOffset !== 0 && solar.dateValid
    ? shiftGregorianDate({ year: src.year, month: src.month, day: src.day }, dayOffset)
    : { year: src.year, month: src.month, day: src.day };

  return { ...birthInfo, ...chartDate, hour: solar.branch };
}
```

`utcOffsetMinutes` 的优先级是 `clock.utcOffsetMinutes` 高于 `opts.utcOffsetMinutes`，两者都没传才**回落到 480**。海外的“当年钟表读数”需要调用者先用 `clock-adjust.ts` 换成标准时间，因为换算层只接受标准时间偏移。

- ::warning[origInput 缺口]：`chart-entry.ts` 的注释称表单路径会自动填 `origInput`，但开源仓库的 `formToBirthInfo` 没有写入该字段；把它的返回值直接交给 `generateTrueSolarChart` 却不传 `clock` 时，`extractClock` 返回 `null`，真太阳时不会生效。要自动校正，就把原始钟点显式传进去。

**设计与实践**

| 设计与实践项 | 结论 |
| --- | --- |
| 核心设计与不变量 | 公开一个只做换算的 `resolveTrueSolarBirthInfo` 和一个组合调用的 `generateTrueSolarChart`；`hour` 始终是时辰支，日期与它同源。 |
| 防住的具体故障 | 防止库调用者填了经度却静默按钟表时间排盘；防止经度向西跨日时把晚子时重复加一天。 |
| 可迁移实践 | 把“解析输入”和“调用第三方生成器”拆成两层。适用条件：第三方库的输入模型比业务原始输入更窄。代价：多一个 API 和一次对象复制；更简单的替代是给 `generateChart` 加必填 `clock` 参数，但那是破坏性变更。 |
| 最小契约与边界测试 | `resolveTrueSolarBirthInfo` 必须返回可直接喂给 `generateChart` 的 `BirthInfo`；海外纽约 `utcOffsetMinutes=-300` 的 2025-06-15 01:30 应保持当地日期，不传偏移则按东八区算出不同结果。 |

#### 3. 夏令时与钟点平移

`dst-cn.ts` 维护中国大陆夏令时日期表并判断某天是否在区间内，`clock-adjust.ts` 只做“把钟表读数平移到标准时间”的纯计算，整体坚持**只提示、不自动改时间**。两者合起来解决历史钟表读数与排盘标准时间不一致的问题。

读图提示：函数层只提供判定与平移，提示和确认由调用方决定；跨日直接返回空值。

```mermaid
flowchart TD
    accTitle: 夏令时只提示不自动平移
    A([出生日期]):::entry --> B{在夏令时表内}:::core
    B -->|是| C[调用方决定是否换算]:::warn
    B -->|否| D[进入真太阳时换算]:::core
    C -->|换算| E[钟表读数按偏移平移]:::core
    C -->|不换算| D
    E --> F{平移后跨日}:::warn
    F -->|是| G([返回空值需改日期]):::danger
    F -->|否| D
```

这里最重要的设计是**只提示、不自动减一小时**。`dst-cn.ts` 的文件头解释得很清楚：程序无法知道用户填的是当年夏令时读数，还是已经自己换算过的标准时间；自动减 1 小时会悄悄改变所有存量历史命盘。`shiftClock` 遇到跨日也返回 `null`，不替用户改日期。

```ts
// lib/ziwei/clock-adjust.ts — clockToStandardDelta / shiftClock 节选
export function clockToStandardDelta(actualOffsetMin: number, stdOffsetMin: number): number {
  return stdOffsetMin - actualOffsetMin;
}

export function shiftClock(t: ClockTime, deltaMin: number): ClockTime | null {
  if (t.clockHour === '' || t.clockMinute === '') return null;
  const h = Number(t.clockHour); const m = Number(t.clockMinute);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
  if (!Number.isInteger(deltaMin) || deltaMin === 0) return null;
  const total = h * 60 + m + deltaMin;
  // 跨日不自动处理：农历月大小、闰月、晚子时交织，交给用户改日期更安全
  if (total < 0 || total >= 24 * 60) return null;
  return { clockHour: String(Math.floor(total / 60)), clockMinute: String(total % 60) };
}
```

开源树里只有这两个模块和对应回归测试，**接线责任在调用方**；`dst-cn.ts` 注释提到的合盘表单组件不在仓库中。材料未说明商业版如何接线，因此复刻时应把“是否适用夏令时”当作调用方显式确认的一步。

**设计与实践**

| 设计与实践项 | 结论 |
| --- | --- |
| 核心设计与不变量 | 标准时间 = 钟表读数 −（当年实际偏移 − 标准偏移）；任何跨日结果都不自动改日期。 |
| 防住的具体故障 | 自动减时会把已换算过的用户再减一次；跨日自动平移会改错农历月、闰月或晚子时。 |
| 可迁移实践 | 对“历史时间口径”提供可撤销的用户动作，而不是默认修正。适用条件：历史规则与用户记忆同时存在。代价：多一步交互；更简单的替代是只展示“该日期处于夏令时，请自行确认”。 |
| 最小契约与边界测试 | 平移函数必须是纯函数且可对同一输入重复调用；`1990-05-01` 判定为夏令时、`1990-09-17` 不是；`00:30` 减 60 分钟必须返回 `null`。 |

### 子系统一：设计与实践

这一组把输入转换、真太阳时和夏令时分成了**三个可独立测试的职责**。表单负责收集和预览，入口负责把原始钟点变成 `BirthInfo`，夏令时模块负责在进入换算前处理“当年钟表读数”的歧义。

| 设计与实践项 | 结论 |
| --- | --- |
| 子系统分工与共同保证 | 三个组件共同保证：进入排盘内核的 `BirthInfo` 日期与时辰支同源，且所有校正都可追溯到一次纯函数调用。 |
| 设计理念与取舍 | 宁可把时区、夏令时、未知时辰的责任显式交给调用方，也不让内核猜测。代价是 Web 表单目前只支持东八区，海外和夏令时需手动处理。 |
| 可迁移实践 | 把时间标准化做成独立边界，内核只认标准化的日期和时段。最小实现要保留“日期与时段同源”这一契约。 |
| 边界测试 | 同一原始输入分别走 `formToBirthInfo` 与 `resolveTrueSolarBirthInfo`，排盘日与时辰支必须一致；负向用例为钟点 25:00 必须抛错、跨日平移必须返回空。 |

### 子系统二：排盘装配与校订表

这组组件回答“给定合法 `BirthInfo`，如何得到一张符合默认流派的十二宫盘”，**目标是一致且可审计的输出**。核心是 `generateChart`，两侧是流派亮度表和农历/闰月解析。

#### 4. 排盘装配主函数

`generateChart` 是**唯一的排盘装配入口**，负责输入校验、选择 iztro 的公历或农历入口、映射十二宫与星曜、补本地校订表，并组装大限、命主、身主和阴阳性别。它的输出是纯数据对象 `ZiweiChart`。

读图提示：校验失败在入口直接抛出；闰月策略只决定是否走 iztro 的农历入口。

```mermaid
flowchart TD
    accTitle: 排盘主函数如何选择历法入口并拒绝非法输入
    A([生日与闰月策略]):::entry --> B{输入合法}:::core
    B -->|否| X([抛出 RangeError]):::danger
    B -->|是| C[解析有效农历日]:::core
    C --> D{闰月整月归属}:::core
    D -->|是| E[iztro 按农历]:::external
    D -->|否| F[iztro 按公历]:::external
    E --> G[[返回基础星盘]]:::async
    F --> G
```

入口**先校验再排盘**：先校验 `hour`、`gender` 和公历日期是否真实存在，再解析闰月策略。非闰月、`split` 分半策略和多数默认情况都走 `astro.bySolar`；只有“整月归属”的闰月才尝试 `byLunar`，并在本月天数不足 30 日时回退到 `bySolar`，避免截断日期。

基础星盘返回后，`generateChart` 并不直接交付，而是**再经过一套本地校订**：

```mermaid
flowchart TD
    accTitle: 基础星盘之后的本地组装与校订
    A([基础星盘]):::entry --> B[映射十二宫与星曜]:::core
    B --> C[校正天魁天钺]:::core
    C --> D[计算当前年龄与大限]:::core
    D --> E[补截空大耗副旬]:::core
    E --> F([ZiweiChart]):::ok
```

映射阶段把主星、辅星、杂耀**统一挂上亮度与四化**，即 `schoolStarBrightness` 算出的亮度和 `siHua`，**避免三路星曜各走一套映射**，并补回 iztro 放在 `suiqian12`、`jiangqian12` 字段里的劫煞、龙德。之后 `applySchoolKuiyue` 按出生年干移动天魁天钺，`applySchoolJiekong`、`applySchoolDahao`、`applySchoolFuxun` 补截空/副截、年支大耗和副旬；空宫则在对宫上打借宫标记。

```ts
// lib/ziwei/algorithm.ts — generateChart 入口校验节选
export function generateChart(
  birthInfo: BirthInfo,
  opts?: { leapMonth?: LunarMonthPolicy },
): ZiweiChart {
  const { year, month, day, hour, gender } = birthInfo;
  if (!Number.isInteger(hour) || hour < 0 || hour > 11) {
    throw new RangeError(`hour must be an integer branch index from 0 to 11; received ${hour}`);
  }
  // 运行时 JSON 不受联合类型约束，非法 gender 不能静默当成女
  if (gender !== 'male' && gender !== 'female') {
    throw new RangeError(`gender must be 'male' or 'female'; received ${String(gender)}`);
  }
  // 2 月 30 日、平年 2 月 29 日会被 iztro 顺延，必须提前拒绝
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day) ||
    probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day
  ) {
    throw new RangeError(`solar date does not exist: ${year}-${month}-${day}`);
  }
  // ... 后续选择 astro.bySolar 或 astro.byLunar，并组装十二宫
}
```

```mermaid
flowchart TD
  accTitle: 调用日期如何影响排盘结果
  N0["调用时点"]
  N1["horoscope()"]
  N2["iztro horoscope.age"]
  N3["currentAge"]
  N4["各宫 daXianAge"]
  N5["大限数组"]
  N6["currentDaXianIndex"]
  N7["同一张盘布局"]
  N0 -->|"不传日期取当前时间"| N1
  N1 -->|"读取"| N2
  N2 -->|"nominalAge"| N3
  N0 -->|"随调用日期变化"| N3
  N4 -->|"按 daXianAge 排序"| N5
  N0 -->|"随调用日期变化"| N6
  N5 -->|"布局稳定"| N7
```

当前年龄与大限有两个值得注意的行为，核心是**快照包含调用时点**。第一，`currentAge` 取的是 iztro `horoscope.age.nominalAge`，而 `horoscope()` 不传日期时默认使用当前时间；第二，大限数组由各宫 `daXianAge` 排序得到。因此同一张盘在布局上稳定，但 `currentAge`、`currentDaXianIndex` 会随调用日期变化。

```ts
// lib/ziwei/algorithm.ts — 空宫借对宫与大限组装节选
palaces.forEach(p => {
  p.oppositeBranch = (p.branch + 6) % 12;
  const mainStars = p.stars.filter(s => s.type === 'major');
  p.isEmpty = mainStars.length === 0;
  if (p.isEmpty) {
    const oppPalace = palaces.find(q => q.branch === p.oppositeBranch);
    if (oppPalace) {
      p.borrowedFromBranch = oppPalace.branch;
      p.borrowedFromName = oppPalace.name;
      p.borrowedStars = oppPalace.stars.filter(s => s.type === 'major').map(s => s.name);
    }
  }
});

const daXians: DaXian[] = palaces
  .filter(p => p.daXianAge)
  .sort((a, b) => a.daXianAge![0] - b.daXianAge![0])
  .map(p => ({
    startAge: p.daXianAge![0], endAge: p.daXianAge![1],
    palaceBranch: p.branch, palaceName: p.name,
  }));
```

从 `generateChart` 外部看，回归脚本用 7 条**紫微铁律**约束输出，例如十二宫地支 0–11 各出现一次、命宫起逆时针排布、紫微天府关于寅申线对称。`pan-integrity.test.ts` 实际跑出 768 盘全部通过，这比单点断言更能防住装配层回归。

**设计与实践**

| 设计与实践项 | 结论 |
| --- | --- |
| 核心设计与不变量 | iztro 只提供基础星盘；所有口径差异通过 `generateChart` 内的校订补丁收口；`hour` 是 0–11 时辰支；同一输入得到同一布局。 |
| 防住的具体故障 | 防止非法日期被上游顺延、非法性别被静默当女、闰月 30 日被截成 29 日、校订星落错宫位或亮度残留。 |
| 可迁移实践 | 把“第三方生成器 + 本地补丁”作为一层适配器，并把默认值集中到常量。适用条件：上游行为大体可用但局部口径不同。代价：适配层需要持续用金标准样本回归；更简单的替代是直接改上游库或只做极少补丁。 |
| 最小契约与边界测试 | `generateChart` 只接受合法 `BirthInfo`，非法输入必须抛出 `RangeError`；边界测试覆盖不存在的公历日期、`hour=12` 被拒、闰月三十日仍能排出且日期不回退。 |

#### 5. 星曜亮度与流派表

`school-data.ts` 把星曜亮度做成**星曜编号乘地支的静态表**，并按全书派、现代修正一、中州派、现代修正二四套流派查值；`schoolStarBrightness` 负责把数值翻译成中文亮度字。

读图提示：星名没有编号时返回未定义，表内数值 0 也按未定义处理，避免显示错误档位。

```mermaid
flowchart TD
    accTitle: 按流派表查询星曜亮度
    A([星名 地支 流派]):::entry --> B{星名有编号}:::core
    B -->|否| X([返回未定义]):::warn
    B -->|是| C[查对应流派表]:::core
    C --> D{数值为 0}:::core
    D -->|是| X
    D -->|否| E[按档位映射中文]:::core
    E --> F([庙旺得利平不陷]):::ok
```

表内索引是“子起一”，调用方传的是 0–11 地支索引，所以取列时用 `branchIdx + 1`，**偏移由查表函数统一兜住**。这不是类型系统能保证的事情，而是注释、回归测试和统一查表函数共同保证的。默认流派在算法模块里是 `QS`，`setBrightnessSchool('default')` 会映射回 `QS`。

```ts
// lib/ziwei/school-data.ts — schoolStarBrightness 节选
export function schoolStarBrightness(
  starName: string,
  branchIdx: number,
  school: BrightnessSchool = 'QS',
): string | undefined {
  const id = SCHOOL_NAME_TO_ID[starName];
  if (id == null) return undefined;
  // SB 表按“子起一”排布，branchIdx 从 0 开始，所以列号加一
  const v = SB_BY_SCHOOL[school]?.[id]?.[branchIdx + 1];
  if (v == null || v === 0) return undefined;
  // QS/XD1 走 7 档映射，ZZ/XD2 走 5 档映射
  return BRIGHTNESS_NUM_TO_CN_BY_SCHOOL[school][v];
}
```

不同流派不仅数值不同，显示档位也不同，**5 档与 7 档并存**。以“紫微在子”为例，实际查表结果是全书派“平”、现代修正一“平”、中州派“平”、现代修正二“闲”；现代修正二采用 5 档制，把数值 4 映射成“闲”而不是“不”。这类差异必须由数据表承载，不能散落在 UI 条件分支里。

**设计与实践**

| 设计与实践项 | 结论 |
| --- | --- |
| 核心设计与不变量 | 一张星一张表，查表函数第 2 列偏移固定；默认流派集中在模块常量，不依赖页面传参。 |
| 防住的具体故障 | 防止把“庙/旺/陷”方向写反、5 档与 7 档串用、未收录星曜显示默认值。 |
| 可迁移实践 | 用“编号—枚举”表承载领域差异，查表函数只做一次索引转换。适用条件：维度固定、规则离散。代价：流派扩展要新增表并回归；更简单的替代是只支持单一流派，把差异留到展示文案。 |
| 最小契约与边界测试 | 未知星名、表内 0 值都应返回 `undefined`；边界测试至少覆盖每个流派在同一星同一宫的值，以及“紫微在子”在 5 档流派显示“闲”。 |

#### 6. 闰月与农历信息

这一组件把公历生日映射成有效农历日，并生成 `LunarInfo` 中的农历年月日、年干支和**两套四柱**。`resolveEffectiveLunarDate` 负责闰月归属，`getLunarInfo` 负责四柱与就近的历法信息。

读图提示：只有原始农历月为闰月时才进入策略分支；跨年归一发生在月份超过十二月时。

```mermaid
flowchart TD
    accTitle: 闰月归属策略如何改写有效农历日
    A([公历生日]):::entry --> B[读取原始农历月]:::core
    B --> C{原始月是闰月}:::core
    C -->|否| D([保留原月与日]):::ok
    C -->|是| E[按策略改写月份]:::core
    E --> F{改写后超过十二月}:::warn
    F -->|是| G[年份加一并归一]:::core
    F -->|否| H([得到有效农历日]):::ok
```

四种策略的差异如下，**原始农历月日始终保留**；`rawLunarMonth` 与 `rawLunarDay` 始终保留原始值，调用方之后还能按原始闰月做展示或校验。

| 策略 | 闰月前半 | 闰月后半 | `isLeapMonth` | 备注 |
| --- | --- | --- | --- | --- |
| `split` | 归本月 | 归下月 | false | 默认；对齐主流“月中分界” |
| `prev-month` | 归本月 | 归本月 | false | 整月按普通月 |
| `next-month` | 归下月 | 归下月 | false | 整月顺延 |
| `origin-month` | 保持闰月 | 保持闰月 | true | 不调整，交回 `bySolar` 处理 |

```mermaid
flowchart TD
  accTitle: 节气与非节气四柱如何同时保留
  N0["getLunarInfo"]
  N1["节气四柱"]
  N2["getEightChar()"]
  N3["非节气四柱"]
  N4["五虎遁"]
  N5["fourPillars"]
  N6["fourPillarsLunar"]
  N0 -->|"计算节气四柱"| N1
  N1 -->|"调用 getEightChar()"| N2
  N2 -->|"返回精确年柱、月柱"| N1
  N0 -->|"计算非节气四柱"| N3
  N3 -->|"按农历年、月重算"| N4
  N4 -->|"返回重算结果"| N3
  N1 -->|"写入 fourPillars"| N5
  N3 -->|"写入 fourPillarsLunar"| N6
  N5 -->|"立春或交界日可能不同"| N6
```

`getLunarInfo` 还会分别计算节气四柱和非节气四柱，**节气四柱精确到交节时刻**：节气年柱、月柱用 `getEightChar()` 精确到交节时刻，时刻取时辰中点；非节气四柱按农历年、农历月用五虎遁重算。两者在立春或节气交界日可能不同，`lunarInfo.fourPillars` 与 `fourPillarsLunar` 同时保留。

```ts
// lib/ziwei/algorithm.ts — getLunarInfo 节气四柱节选
try {
  // 用时辰中点近似交节时刻，月/年柱以 getEightChar 精确到分
  const effHour = (hour !== undefined && hour >= 0 && hour <= 11) ? hour * 2 : 0;
  const ec = (Solar as any).fromYmdHms(year, month, day, effHour, 0, 0).getLunar().getEightChar();
  const yearGZ = ec.getYear() as string;
  const monthGZ = ec.getMonth() as string;
  const dayGZ = `${lu.getDayGan()}${lu.getDayZhi()}`;
  const dayStem = STEMS.indexOf(lu.getDayGan());
  const branchIdx = hour !== undefined && hour >= 0 && hour <= 11 ? hour : 0;
  const timeStemBase = (dayStem % 5) * 2;
  const timeStemIdx = (timeStemBase + branchIdx) % 10;
  const timeGZ = `${STEMS[timeStemIdx]}${BRANCHES[branchIdx]}`;
  fourPillars = [yearGZ, monthGZ, dayGZ, timeGZ];
} catch { /* lunar-javascript 接口异常时跳过 */ }
```

```mermaid
flowchart TD
  accTitle: 省略策略为何偏离引擎默认
  N0["helper 默认值"]
  N1["prev-month"]
  N2["generateChart"]
  N3["DEFAULT_LEAP_MONTH"]
  N4["split"]
  N5["引擎默认口径"]
  N0 -->|"省略策略取默认"| N1
  N1 -->|"不等于"| N5
  N2 -->|"读取常量"| N3
  N3 -->|"显式传 split"| N4
  N4 -->|"对齐引擎口径"| N5
```

这里有两个容易忽略的契约，第一处是**helper 默认值不等于引擎默认值**：`resolveEffectiveLunarDate` 的函数默认参数仍是 `'prev-month'`，而 `generateChart` 通过 `DEFAULT_LEAP_MONTH` 显式传 `'split'`；直接调用 helper 时若省略策略，拿到的不是引擎默认口径。第二，`lunar-solar.ts` 的 `lunarToSolar` 对非法农历日期返回 `null`，不会静默滚到相邻日期；它没有接入当前示例页面。

**设计与实践**

| 设计与实践项 | 结论 |
| --- | --- |
| 核心设计与不变量 | 不截断日期，保留 `rawLunarMonth/rawLunarDay`；四种闰月策略显式分支，月份越界统一跨年。 |
| 防住的具体故障 | 防止闰月 30 日被截成 29 日导致主星和按日安星整体错位；防止非法农历日期静默滚月。 |
| 可迁移实践 | 把有分歧的流派口径显式建模为枚举，并保留原始值供审计。适用条件：同一输入存在多个合法口径。代价：每条分支都要边界测试；更简单的替代是只支持单一默认口径并拒绝其余输入。 |
| 最小契约与边界测试 | 非法策略必须抛 `RangeError`；`origin-month` 与 `prev-month` 的 `isLeapMonth` 必须不同；闰六月 30 日四种策略都能返回 12 宫且不回退日期。 |

### 子系统二：设计与实践

这一子系统用“**外部基础盘 + 本地校订表 + 显式历法策略**”组成排盘装配层。::principle[外部库只做基座，口径差异由本地可审计补丁收口]；`generateChart` 不做所有传统规则，它只负责把 iztro 的标准结果改造成本仓库声明的默认口径。

| 设计与实践项 | 结论 |
| --- | --- |
| 子系统分工与共同保证 | 主函数负责流程与校验，亮度表负责星曜属性，农历模块负责日期语义；共同保证“给定合法输入，输出符合默认流派的 12 宫盘”。 |
| 设计理念与取舍 | 不重写排盘算法，而是在成熟库上做可审计的增量修正；代价是依赖上游接口，且模块级状态需要额外治理。 |
| 可迁移实践 | 将上游结果先转成自己的领域类型，再做补丁。最小实现要保留“校验前置、补丁集中、输出可序列化”三条契约。 |
| 边界测试 | 27 个回归脚本中与排盘直接相关的用例应全部通过；最小自测可先跑 `npx tsx scripts/regression/pan-integrity.test.ts`，期望 768 盘 × 7 条铁律全部通过。 |

### 子系统三：领域派生

这组组件消费已经生成的 `ZiweiChart`，**只读不写回**。格局识别在服务端工具链里被测试，运限叠加与十二神则直接在客户端展示层计算。

#### 7. 格局识别

`patterns.ts` 把古籍格局条件拆成 `required`、`bonus`、`breaking` 三层，坚持**规则与排盘分离**，每条检测器只检查命宫、三方四正、夹宫或特定宫位，最后合并成 `Pattern[]`。它把“格局判断”从排盘核心里分离出来，便于按规则做单元测试。

读图提示：先跑宽松检测器得到列表，再用《全书》四张格表的严格判定同名替换。

```mermaid
flowchart TD
    accTitle: 格局识别如何叠加宽松与严格规则
    A([ZiweiChart]):::entry --> B[定位命宫与三方四正]:::core
    B --> C[逐条检测得到列表]:::core
    C --> D[运行严格判定]:::core
    D --> E{同名格局存在}:::core
    E -->|是| F[替换描述保留条件]:::core
    E -->|否| G[追加严格格局]:::core
    F --> H([Pattern 列表]):::ok
    G --> H
```

检测器之间共享一组纯函数：按地支取宫、取对宫、取夹宫、统计四煞、判断三方是否有某四化；**三方四正固定为四个地支**。三方四正的口径是命宫地支 `m`、`m+4`、`m+8` 和对宫 `m+6`，即命宫、官禄、财帛、迁移四个位置。

```ts
// lib/ziwei/patterns.ts — 类型与三方四正辅助函数节选
export interface PatternCondition {
  required: string[];   // 必须满足的条件
  bonus?: string[];     // 加分项
  breaking?: string[];  // 破格警示
}

export interface Pattern {
  name: string;
  level: 'excellent' | 'good' | 'neutral' | 'caution';
  description: string;
  palaces: string[];
  conditions?: PatternCondition;
  source?: string;
}

function getSanFangPalaces(chart: ZiweiChart): Palace[] {
  const m = chart.mingGongBranch;
  const branches = [m, (m + 4) % 12, (m + 8) % 12, (m + 6) % 12];
  return chart.palaces.filter(p => branches.includes(p.branch));
}
```

```mermaid
flowchart TD
  accTitle: 严格版如何覆盖宽松版格局规则
  N0["detectPatterns"]
  N1["严格版"]
  N2["宽松版"]
  N3["同名格局"]
  N4["required"]
  N5["bonus"]
  N6["breaking"]
  N0 -->|"尾部严格合并"| N3
  N3 -->|"按名匹配"| N1
  N3 -->|"按名匹配"| N2
  N1 -->|"提供严格 required"| N4
  N4 -->|"覆盖宽松版 required"| N2
  N2 -->|"保留贡献的 bonus"| N5
  N2 -->|"保留贡献的 breaking"| N6
```

严格合并发生在 `detectPatterns` 尾部，规则是**严格版覆盖宽松版**：同名格局用严格版的 `required` 覆盖宽松版，同时保留宽松版贡献的 `bonus` 和 `breaking`。2026 年的一个修复提醒了另一条边界：四化挂在 `Star.siHua` 上，不能当星名去查“化禄”“化科”，否则加分项永远不触发；对应回归测试已经锁住这一点。

```mermaid
classDiagram
  accTitle: 格局面板为何未进入示例页面
  class N0["patterns.ts"]
  class N1["server-only"]
  class N2["/chart"]
  class N3["ChartBoard"]
  class N4["InsightPanel"]
  class N5["PatternsCard"]
  class N6["ChartSummary"]
  N0 ..> N1 : 顶部 import
  N2 ..> N3 : 挂载
  N2 ..> N4 : 挂载
  N2 ..> N5 : 未导入
  N2 ..> N6 : 未导入
  N5 ..> N1 : 需先解决限制
```

值得留意的是，`patterns.ts` 顶部有 `import 'server-only'`，划出一道**服务端专用边界**，而 `/chart` 只挂载 `ChartBoard` 与 `InsightPanel`，没有导入 `PatternsCard` 或 `ChartSummary`，因此开源示例页面不会展示格局结果。`next build` 仍能成功，是因为这两个组件没有进入任何路由的导入图；若直接把格局面板接进客户端页面，需先解决 `server-only` 限制。测试在 Windows 下还需要按 `react-server` 约定给 `server-only` 打桩。

**设计与实践**

| 设计与实践项 | 结论 |
| --- | --- |
| 核心设计与不变量 | 每条规则只读 `ZiweiChart`，返回结构化条件与出处；三方四正集合固定为四个地支。 |
| 防住的具体故障 | 防止规则修改污染命盘、四化被当星名查找、严格版与宽松版同名规则重复输出。 |
| 可迁移实践 | 把规则建模为“检测器 + 条件分层 + 来源”而不是长串 if。适用条件：规则多、来源需要追溯。代价：规则数量增加后仍要维护顺序与合并策略；更简单的替代是只保留少量确定性格局。 |
| 最小契约与边界测试 | 输入一张不含命宫的异常盘时返回空数组；同名严格规则必须覆盖宽松规则且保留 `bonus/breaking`；可断言杀破狼、机月同梁等格局的加分项由 `siHua` 触发。 |

#### 8. 运限叠加与十二神

`TimeNav` 把大限、流年切换成对当前命盘的“叠加四化”，`ChartBoard` 根据视图计算十二神锚点；两者都是**只读派生**。它们不重新排盘，只从 `ZiweiChart` 和所选年份派生展示数据。

读图提示：一个视图同时决定四化叠加和十二神锚点；博士十二神始终按生年干与性别。

```mermaid
flowchart TD
    accTitle: 运限视图如何从命盘快照派生叠加标记
    A([选择大限或流年]):::entry --> B[取得视图干支]:::core
    B --> C[查四化表]:::core
    C --> D[生成四化映射]:::core
    A --> E[确定十二神锚点]:::core
    D --> F[ChartBoard 叠加标记]:::core
    E --> F
    F --> G([显示限年与十二神]):::ok
```

四化叠加从 `SI_HUA_TABLE` 查表，路径是**年份到天干再到四化**，并且**只生成叠加映射，不改本命星曜**；年份转天干索引用 `((year - 4) % 10 + 10) % 10`，大限则取当前大限宫的 `stem`。返回的映射是“星名 → 禄/权/科/忌”，由 `PalaceCell` 在星曜上显示“限”或“年”角标。

```ts
// components/TimeNav.tsx — getYearStemIndex / buildSiHuaOverlay
export function getYearStemIndex(year: number): number {
  return ((year - 4) % 10 + 10) % 10;
}

export function buildSiHuaOverlay(stemIndex: number): Record<string, string> {
  const stars = SI_HUA_TABLE[stemIndex];
  if (!stars) return {};
  return {
    [stars[0]]: '禄',
    [stars[1]]: '权',
    [stars[2]]: '科',
    [stars[3]]: '忌',
  };
}
```

```mermaid
flowchart TD
  accTitle: 十二神三组如何计算
  N0["当前视图地支"]
  N1["岁前十二神"]
  N2["将前十二神"]
  N3["生年支"]
  N4["博士十二神"]
  N5["阳男阴女顺、阴男阳女逆"]
  N6["shier-shen.ts"]
  N7["查表 0, 9, 6, 3"]
  N0 -->|"流年/大限/本命取支"| N1
  N0 -->|"跟随当前视图支"| N2
  N3 -->|"从生年禄存起"| N4
  N5 -->|"按此规则运行"| N4
  N6 -->|"实现为查表"| N7
  N7 -->|"确定将星位置"| N2
```

十二神则分三组独立计算，规则是**岁前将前跟视图、博士跟生年**。岁前、将前跟随当前视图的支：流年用流年地支，大限用大限宫支，本命用生年支；博士十二神始终从生年禄存起，并按“阳男阴女顺、阴男阳女逆”运行。`shier-shen.ts` 把“将星落三合帝旺位”写成 `[0, 9, 6, 3][b % 4]` 的查表，避免 12 行分支。

```ts
// components/ChartBoard.tsx — 十二神锚点与四化叠加节选
const currentDx = chart.daXians[chart.currentDaXianIndex];
const overlayData: Record<string, string> = (() => {
  if (timeView === 'daxian' && currentDx) {
    const dxPalace = chart.palaces.find(p => p.branch === currentDx.palaceBranch);
    if (dxPalace) return buildSiHuaOverlay(dxPalace.stem);
  }
  if (timeView === 'liunian') {
    return buildSiHuaOverlay(getYearStemIndex(liunianYear));
  }
  return {};
})();

const shierShenAnchor = timeView === 'liunian'
  ? (((liunianYear - 4) % 12) + 12) % 12
  : timeView === 'daxian' && currentDx
  ? currentDx.palaceBranch
  : chart.lunarInfo.yearBranch;
```

**设计与实践**

| 设计与实践项 | 结论 |
| --- | --- |
| 核心设计与不变量 | 视图切换只改变派生映射和锚点，不改变 `chart.palaces`；本命、大限、流年三种视图共用同一套只读派生方式。 |
| 防住的具体故障 | 防止大限/流年四化写回本命盘、流年干支用错基准年、十二神锚点混用。 |
| 可迁移实践 | 把“叠加态”限制为渲染参数，而不是修改领域对象。适用条件：同一实体有本命与多种时间切片视图。代价：每次渲染重新查表；更简单的替代是提前生成每个视图的展示对象。 |
| 最小契约与边界测试 | 2000 年应映射到天干索引 6（庚），四化为太阳禄、武曲权、太阴科、天同忌；本命视图不应产生任何四化叠加。 |

### 子系统三：设计与实践

领域派生组件共享同一条原则：**只读快照、输出派生视图**，==格局和运限都不修改命盘==。格局识别提供可解释的规则结果，运限组件提供按时间切片叠加的展示数据，它们都不修改排盘内核。

| 设计与实践项 | 结论 |
| --- | --- |
| 子系统分工与共同保证 | `patterns` 负责规则识别，`TimeNav` 与 `shier-shen` 负责时间视图；共同保证原始 `ZiweiChart` 不被污染，所有派生结果可追溯。 |
| 设计理念与取舍 | 把“规则”和“视图”放在排盘之外，换取独立测试和可选加载；代价是开源示例只挂载了运限派生，格局模块处于“有实现、未接线”的状态。 |
| 可迁移实践 | 展示层派生函数尽量做成纯函数，输入同一快照就得到同一结果。最小实现要保留“派生不改实体”的契约。 |
| 边界测试 | 测 `detectPatterns` 时不给命盘造数据，而用真实 `generateChart` 产出；测运限时断言切回本命后叠加映射为空，且十二神锚点回到生年支。 |

### 子系统四：页面与接口边界

页面层负责把 `ZiweiChart` 渲染成可交互的十二宫，并在用户触发解读时把命盘快照发给后端，**视图与后端解耦**。开源仓库在这一层有一个明确缺口：只公开客户端和降级文案，不公开后端接口。

#### 9. 命盘网格与点击交互

`ChartBoard` 把 12 个地支固定到 **4×4 网格的外圈**，中间 2×2 区域显示命宫、身宫、五行局和当前大限。它只管理选中宫支、时间视图和流年年份三个本地状态，不负责重新排盘。

读图提示：下面的 ASCII 线框对应 `BRANCH_GRID_POS` 的地支排布，点击同一宫位第二次会取消选中。

```text
┌────┬────┬────┬────┐
│ 巳 │ 午 │ 未 │ 申 │
├────┼────┼────┼────┤
│ 辰 │    │    │ 酉 │
├────┼────┼────┼────┤
│ 卯 │    │    │ 戌 │
├────┼────┼────┼────┤
│ 寅 │ 丑 │ 子 │ 亥 │
└────┴────┴────┴────┘
```

```mermaid
flowchart TD
    accTitle: 点击宫位后如何维护选中态与三方四正
    A([点击宫位]):::entry --> B{再次点同一宫}:::core
    B -->|是| C[清除选中态]:::core
    B -->|否| D[记录宫支]:::core
    D --> E[计算三方四正]:::core
    E --> F[[通知解读面板]]:::async
    F --> G([展示宫位解读]):::ok
```

点击宫位时，`selectedBranch` 更新并计算 `getSanFangSiZheng(branch)`，由**选中态驱动高亮与联动**，再把选中宫位通过 `onPalaceSelect` 传给 `InsightPanel`。选中态同时驱动宫位高亮与三方四正连线；再次点击同一宫位会清空选中并停止通知。

```tsx
// components/ChartBoard.tsx — 网格位置与点击处理节选
const BRANCH_GRID_POS: Record<number, [number, number]> = {
  5: [1, 1], 6: [1, 2], 7: [1, 3], 8: [1, 4],
  4: [2, 1], 9: [2, 4],
  3: [3, 1], 10: [3, 4],
  2: [4, 1], 1: [4, 2], 0: [4, 3], 11: [4, 4],
};

const handlePalaceClick = (branch: number) => {
  const isDeselecting = selectedBranch === branch;
  setSelectedBranch(prev => prev === branch ? null : branch);
  if (!isDeselecting) {
    const palace = palaceMap[branch];
    if (palace) onPalaceSelect?.(palace);
  }
};
```

**设计与实践**

| 设计与实践项 | 结论 |
| --- | --- |
| 核心设计与不变量 | 地支到网格位置的静态映射固定；选中态只由 `selectedBranch` 驱动；三方四正集合由当前宫支即时计算。 |
| 防住的具体故障 | 防止宫位与地支错位、重复点击触发两次解读、切换时间视图后仍高亮旧宫位。 |
| 可迁移实践 | 将空间布局做成“索引 → 网格坐标”的常量表，点击逻辑只处理状态。适用条件：固定环状布局。代价：响应式尺寸需要额外适配；更简单的替代是按数组顺序渲染线性列表。 |
| 最小契约与边界测试 | 12 个地支各有且仅有一个网格位置；连续点击同一宫位第二次应清空选中且不再调用 `onPalaceSelect`。 |

#### 10. AI 解读面板

```mermaid
sequenceDiagram
  accTitle: 客户端如何调用解读与合盘接口
  participant N0 as "InsightPanel"
  participant N1 as "ChatPanel"
  participant N2 as "/api/interpret"
  participant N3 as "合盘页面"
  participant N4 as "/api/heming"
  participant N5 as "SSE 风格的 data: 行"
  participant N6 as "消息列表"
  N0 ->> N2 : 发送 ZiweiChart 与对话消息
  N1 ->> N2 : 发送 ZiweiChart 与对话消息
  N3 ->> N4 : 发送两张命盘
  N2 ->> N5 : 返回 SSE 风格数据
  N4 ->> N5 : 返回 SSE 风格数据
  N5 ->> N6 : 追加到消息列表
```

`InsightPanel`、`ChatPanel` 把 `ZiweiChart` 与对话消息发给 `/api/interpret`，形成**客户端有协议、服务端未开源**的边界，合盘页面把两张命盘发给 `/api/heming`；客户端读取 SSE 风格的 `data:` 行并追加到消息列表。仓库只包含客户端，404 被当作“接口未开源”的明确信号。

读图提示：404 走“接口缺失”提示，其他失败走“重试”提示，成功才进入 SSE 解析。

```mermaid
flowchart TD
    accTitle: AI 解读面板的请求与降级路径
    A([主题或提问]):::entry --> B[POST 解读接口]:::external
    B --> C{响应状态}:::core
    C -->|404| D[显示接口缺失提示]:::warn
    C -->|其他错误| E[显示请重试]:::danger
    C -->|成功| F[解析 SSE 增量]:::async
    F --> G([追加到消息列表]):::ok
```

请求发出前，`sendMessage` 用 `loadingRef` 实现**单请求锁**，阻止并发发送，且==请求锁必须覆盖到流结束或错误复位==；收到响应后，`InsightPanel` 先把一条空助手消息追加到列表，再在读取循环中把每个 `data:` 行的 `delta.text` 累加进去。`[DONE]` 会跳出当前 chunk 的行循环。

```ts
// components/InsightPanel.tsx — streamResponse 节选
const res = await fetch('/api/interpret', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ chart, messages: apiMessages }),
});
if (res.status === 404) throw new Error('api-missing');
if (!res.ok) throw new Error('请求失败');
if (!res.body) throw new Error('无响应流');

const reader = res.body.getReader();
const decoder = new TextDecoder();
let assistantText = '';
setMessages(prev => [...prev, { role: 'assistant', content: '' }]);

while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  const chunk = decoder.decode(value, { stream: true });
  for (const line of chunk.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const data = line.slice(6);
    if (data === '[DONE]') break;
    try {
      const delta = JSON.parse(data).delta?.text ?? '';
      assistantText += delta;
      setMessages(prev => {
        const next = [...prev];
        next[next.length - 1] = { role: 'assistant', content: assistantText };
        return next;
      });
    } catch { /* 跳过无法解析的行 */ }
  }
}
```

```mermaid
flowchart TD
  accTitle: 面板如何处理跨 chunk 行的差异
  N0["ChatPanel"]
  N1["InsightPanel"]
  N2["合盘页面"]
  N3["网络 chunk"]
  N4["split 换行符"]
  N5["可能丢掉半行"]
  N6["pendingLine 缓存半行"]
  N7["heming-stream"]
  N3 -->|"逐 chunk 到达"| N0
  N3 -->|"逐 chunk 到达"| N1
  N0 -->|"直接按换行切分"| N4
  N1 -->|"直接按换行切分"| N4
  N4 -->|"跨 chunk 时丢半行"| N5
  N3 -->|"逐 chunk 到达"| N2
  N2 -->|"缓存未完成半行"| N6
  N7 -->|"test.ts 逐字节切分回归"| N2
```

`ChatPanel` 复用相同的 `/api/interpret` 约定，但示例页面用的是 `InsightPanel`；合盘页面走 `/api/heming` 并实现了**跨 chunk 行缓冲**。一个值得在自建后端时修掉的细节是：`InsightPanel` 和 `ChatPanel` 直接对每个网络 chunk 做 `split('\n')`，而合盘页面已经用 `pendingLine` 缓存半行，并有 `heming-stream.test.ts` 做逐字节切分回归。如果服务端把一行 SSE 拆到两个 chunk，前两者可能丢掉半行。

**设计与实践**

| 设计与实践项 | 结论 |
| --- | --- |
| 核心设计与不变量 | 命盘是只读请求体；消息列表是唯一 UI 状态；同一时刻只允许一个在途解读请求；接口缺失是显式可识别状态。 |
| 防住的具体故障 | 防止无接口时无限重试、并发请求覆盖消息、把接口错误伪装成成功响应。 |
| 可迁移实践 | 把“接口不可用”做成一等降级状态，并对流式文本做跨 chunk 行缓冲。适用条件：可选的 AI 后端与纯本地核心并存。代价：多一层状态与解析逻辑；更简单的替代是非流式一次性响应。 |
| 最小契约与边界测试 | 后端必须返回 `data: {...}` 行与结束标记；404 必须显示“接口缺失”而非“重试”；把 SSE 响应按单字节切分后，客户端仍应拼出完整句子。 |

### 子系统四：设计与实践

页面层把排盘结果转成可读视图，并把可选的模型调用放在边界之外，**核心能力可离线使用**。开源仓库没有实现后端接口，因此“降级”不是异常分支，而是产品的一部分：排盘本身不依赖密钥，AI 解读需要使用者自己补服务端。

| 设计与实践项 | 结论 |
| --- | --- |
| 子系统分工与共同保证 | `ChartBoard` 负责空间与交互，`InsightPanel` 负责请求与消息；共同保证命盘可离线查看、接口缺失时不崩溃。 |
| 设计理念与取舍 | 前端对服务端只提出最小协议要求；代价是客户端要自行处理流缓冲和错误分类，且开源示例未接流派设置。 |
| 可迁移实践 | 把“核心能力”与“增值服务”拆成两条路径，分别验证。最小实现要保留 404 识别、单请求锁和跨 chunk 缓冲三条契约。 |
| 边界测试 | 对 `/api/interpret` 的 404 响应断言出现“接口缺失”文案；对 SSE 逐字节切分的响应断言助手文本完整；命中“再次点击取消”时断言没有额外请求。 |

## 接口与实现

下图把排盘领域的主要类型画成 UML 类图，**类型形状与运行时约束分开看**。它们是 TypeScript 接口和数据结构，不是运行时类；组合与依赖关系对应 `types.ts` 的字段、`generateChart` 的返回值和 `detectPatterns` 的参数。

```mermaid
classDiagram
    accTitle: 排盘与格局领域类型关系
    class BirthInfo {
        +number year
        +number month
        +number day
        +number hour
        +string gender
        +number longitude
    }
    class ZiweiChart {
        +BirthInfo birthInfo
        +LunarInfo lunarInfo
        +number mingGongBranch
        +List~Palace~ palaces
        +List~DaXian~ daXians
    }
    class LunarInfo {
        +number lunarYear
        +number lunarMonth
        +number lunarDay
        +number yearStem
        +number yearBranch
        +List~string~ fourPillars
    }
    class Palace {
        +number branch
        +number stem
        +string name
        +List~Star~ stars
        +boolean isEmpty
        +List~string~ borrowedStars
    }
    class Star {
        +string name
        +string type
        +string siHua
        +string brightnessRaw
    }
    class DaXian {
        +number startAge
        +number endAge
        +number palaceBranch
    }
    class Pattern {
        +string name
        +string level
        +PatternCondition conditions
    }
    class PatternCondition {
        +List~string~ required
        +List~string~ bonus
        +List~string~ breaking
    }

    ZiweiChart *-- "1" BirthInfo
    ZiweiChart *-- "1" LunarInfo
    ZiweiChart *-- "12" Palace
    ZiweiChart *-- "12" DaXian
    Palace *-- "0..*" Star
    Pattern *-- "1" PatternCondition
    Pattern ..> ZiweiChart : detectPatterns 读取
```

`ZiweiChart` **组合**了 `BirthInfo`、`LunarInfo`、12 个 `Palace` 和 `DaXian`；每个 `Palace` 组合多个 `Star`。`Pattern` 只在函数调用时依赖 `ZiweiChart`，没有存回命盘。`Palace.branch` 是普通 `number`，`Star.name` 与 `Star.brightnessRaw` 是宽松 `string`，取值范围主要靠运行时映射与回归测试保证；`Star.type` 在源码里则是四个值的联合类型。

| 约束 | 类型层保证 | 运行时检查 | 源码位置 |
| --- | --- | --- | --- |
| `hour` 为 0–11 的时辰支索引 | 只声明为 `number`，不保证范围 | `generateChart` 检查整数与 0–11 | `types.ts`、`algorithm.ts` |
| `gender` 只允许男女 | 联合类型 `'male'` / `'female'` | 入口检查两个字面量 | `types.ts`、`algorithm.ts` |
| 公历日期真实存在 | 三个 `number`，类型无法表达 | 用 UTC 日期回读比对年月日 | `algorithm.ts` |
| 闰月策略合法 | 联合类型 `LunarMonthPolicy` | `resolveEffectiveLunarDate` 检查四个字面量 | `algorithm.ts` |
| 闰月策略随盘回传 | `BirthInfo` 未声明 `leapMonthPolicy` | 通过类型断言附加字段，随 JSON 序列化 | `algorithm.ts` 的 `chartBirthInfo` |
| 星曜四化类型 | `SiHua` 联合类型挂在可选字段上 | 直接 `s.mutagen as Star['siHua']`，未再校验 | `types.ts`、`algorithm.ts` |

```mermaid
classDiagram
  accTitle: BirthInfo 类型与运行时缝隙
  class N0["BirthInfo 接口"]
  class N1["chartBirthInfo"]
  class N2["返回对象"]
  class N3["leapMonthPolicy"]
  class N4["客户端"]
  class N5["TypeScript 类型"]
  class N6["调用方"]
  class N7["birthInfo 参数"]
  N0 ..> N1 : 声明返回类型
  N1 ..> N2 : 返回对象
  N2 ..> N3 : as 附加字段
  N3 ..> N4 : 序列化后可读
  N0 ..> N5 : 没有 leapMonthPolicy
  N5 ..> N6 : 调用方看不到
  N6 ..> N5 : 显式扩展类型
  N6 ..> N7 : 从参数重算
```

`chartBirthInfo` 是**类型系统与运行时之间最值得记的一处缝隙**：`BirthInfo` 接口里没有 `leapMonthPolicy`，但返回对象通过 `as BirthInfo & { leapMonthPolicy: LunarMonthPolicy }` 附加了它。序列化后客户端能读到，TypeScript 类型却不显示；如果调用方要依赖它，应显式扩展类型或从 `birthInfo` 参数重算。

```ts
// lib/ziwei/types.ts — BirthInfo 与 ZiweiChart 节选
export interface BirthInfo {
  year: number;      // 已按子时换日修正后的公历排盘年
  month: number;
  day: number;
  hour: number;      // 时辰支索引：0=子，1=丑，…，11=亥
  gender: 'male' | 'female';
  longitude?: number;
  origInput?: {
    year: number; month: number; day: number;
    clockHour: number; clockMinute: number;
  };
}

export interface ZiweiChart {
  birthInfo: BirthInfo;
  lunarInfo: LunarInfo;
  mingGongBranch: number;
  shenGongBranch: number;
  wuxingJu: number;
  wuxingJuName: string;
  ziweiPos: number;
  palaces: Palace[];
  daXians: DaXian[];
  currentAge: number;
  currentDaXianIndex: number;
}
```

```mermaid
flowchart TD
  accTitle: 绕过入口自填 hour 的后果
  N0["调用方"]
  N1["formToBirthInfo"]
  N2["resolveTrueSolar 入口"]
  N3["BirthInfo.hour"]
  N4["类型系统"]
  N5["ZiweiChart.birthInfo"]
  N0 -->|"经入口生成"| N1
  N0 -->|"经入口生成"| N2
  N1 -->|"写入时辰支索引"| N3
  N2 -->|"写入时辰支索引"| N3
  N0 -->|"绕过入口自填"| N3
  N3 -->|"形状合法不报错"| N4
  N3 -->|"排盘日语义偏离"| N5
```

接口契约的关键不在字段数量，而在“**入口负责语义，类型只描述形状**”。`BirthInfo` 的 `hour` 注释明确写了它是时辰支索引；`ZiweiChart.birthInfo` 又承诺里面的日期是排盘日。只要调用方绕过 `formToBirthInfo` 或 `resolveTrueSolarBirthInfo` 自己填 `hour`，类型不会报错，但语义已经偏了。

## 核心运行链路

### 成功链路：从填写表单到命盘可见

下面的时序图沿用系统全景的命名，只保留跨组件的主链路，主线是**同步调用加一次状态提交**。排盘调用全部是同步函数；真正的异步交接只发生在 React 状态提交和后续 AI 请求。

```mermaid
sequenceDiagram
    accTitle: 从表单到命盘可见的成功链路
    actor U as 用户
    participant F as BirthForm
    participant P as chart 页面
    participant S as share 表单转换
    participant T as 真太阳时
    participant A as 排盘装配
    participant I as iztro
    participant V as 命盘视图

    U->>F: 填写生日 钟点 地点
    F->>T: 预览真太阳时
    T-->>F: 时辰支与校正分钟
    U->>F: 点击起盘
    F->>S: formToBirthInfo
    S->>T: 计算真太阳时
    T-->>S: branch 与 dayOffset
    S-->>F: BirthInfo
    F->>P: onSubmit 回调
    P->>A: generateChart
    A->>I: bySolar 或 byLunar
    I-->>A: 十二宫与星曜
    A->>A: 校订补丁与借宫
    A-->>P: ZiweiChart
    P->>V: setChart 提交状态
    V-->>U: 命盘与四化可见
```

这条链路的提交点是 `P->>V: setChart`，即 **setChart 是唯一提交点**。在此之前，所有计算都是同步返回的新对象；`generateChart` 抛错时没有状态被写入，React 也会停在表单页。页面层的 `onSubmit` 本身没有 `try/catch`，所以示例页面依赖表单校验来保证输入合法；库调用者需要自己捕获 `RangeError`。

```tsx
// components/BirthForm.tsx — handleSubmit 节选
const handleSubmit = (e: React.FormEvent) => {
  e.preventDefault();
  setSubmitAttempted(true);
  setTouched({ year: true, month: true, day: true });
  if (hasError) return;
  onFormSave?.({ ...form });
  // 统一走 share.ts：不让页面各自处理晚子时换日
  onSubmit(formToBirthInfo(form));
};
// app/chart/page.tsx 中的提交处理
<BirthForm onSubmit={(info: BirthInfo) => setChart(generateChart(info))} />
```

整条链路没有数据库写入，也没有网络请求，特征是**刷新即丢盘**；`BirthInfo` 经表单转换后直接进入同步排盘，`ZiweiChart` 只存在于组件状态中。刷新页面或重新起盘会丢失当前盘，这是示例页的设计，不是缓存缺陷。

### 失败链路：非法输入在生成前被拒绝

`generateChart` 把校验放在最前面，避免把非法值交给 iztro 后再出现“日期顺延”或“性别归女”，原则是**校验先于副作用**。下面的时序图把三种拒绝路径和成功路径放在同一个 `alt` 中。

```mermaid
sequenceDiagram
    accTitle: 非法输入在生成前被拒绝
    participant C as 调用方
    participant A as 排盘装配
    participant L as 历法解析

    C->>A: 传入 JSON 输入
    A->>A: 校验时辰与性别
    alt 时辰或性别非法
        A-->>C: 抛出 RangeError
    else 公历日期非法
        A-->>C: 抛出 RangeError
    else 闰月策略非法
        A->>L: 解析闰月策略
        L-->>A: 抛出 RangeError
        A-->>C: 抛出 RangeError
    else 输入合法
        A-->>C: 返回 ZiweiChart
    end
```

失败时责任方在调用方：`generateChart` **不返回半成品**，也不写全局状态。测试里专门有一组无效策略样例，要求抛出的必须是 `RangeError` 且消息包含 `leapMonth policy`。

```ts
// scripts/regression/leap-policy-validation.test.ts — 无效策略节选
const invalid: unknown[] = ['nextmonth', 'next-monthh', '', 'NEXT-MONTH', null, 42, true];
for (const p of invalid) {
  try {
    resolveEffectiveLunarDate(2025, 8, 10, p as never);
    fail(`policy=${JSON.stringify(p)} 未被拒绝`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!(e instanceof RangeError) || !msg.includes('leapMonth policy')) {
      fail(`policy=${JSON.stringify(p)} 抛错类型或信息不对：${msg}`);
    }
  }
}
```

### 流式链路：客户端如何消费解读事件

当自建后端实现了 `/api/interpret`，客户端会进入另一条**异步流式链路**。仓库没有服务端实现，所以下图中的后端步骤是协议推断；客户端读取和追加逻辑来自 `InsightPanel`，合盘页面的逐字节缓冲测试补充了流式解析的边界证据。

```mermaid
sequenceDiagram
    accTitle: 客户端如何消费流式解读事件
    actor U as 用户
    participant V as 解读面板
    participant A as 自建接口

    U->>V: 点击主题或提问
    V->>A: POST 命盘快照与消息
    Note over A: 开源仓库不含该接口
    A-->>V: SSE 增量第一段
    V->>V: 追加助手文本
    A-->>V: SSE 增量第二段
    V->>V: 继续追加
    A-->>V: 结束标记
    V-->>U: 展示完整回答
```

流式成功的关键是**先拼整行再解析**，而不是每次收到 chunk 就渲染。合盘页面把上一条不完整的行放进 `pendingLine`，下一次读取时再接上；这也是自建接口时最值得照搬的一段。

```ts
// app/heming/page.tsx — 流式读取节选
pendingLine += decoder.decode(value, { stream: true });
const lines = pendingLine.split('\n');
pendingLine = lines.pop() ?? '';
for (const rawLine of lines) {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (!line.startsWith('data: ')) continue;
  const data = line.slice(6);
  if (data === '[DONE]') break;
  const delta = JSON.parse(data).delta?.text ?? '';
  text += delta;
  setAnalysis(text);
}
```

### 失败恢复：接口缺失与状态机

开源版本真正会发生的失败是**接口 404**。下图只保留三个参与者，强调“错误也被当作可展示状态”，而不是抛到页面级错误边界。

```mermaid
sequenceDiagram
    accTitle: 解读接口缺失时的失败恢复
    actor U as 用户
    participant V as 解读面板
    participant A as 解读接口

    U->>V: 发起解读
    V->>A: POST 命盘与消息
    A-->>V: 404 无此路由
    V->>V: 捕获 api-missing
    V-->>U: 显示接口缺失提示
    V->>V: 复位 loading 与请求锁
```

`InsightPanel` 和 `ChatPanel` 都把 404 映射为**可展示的接口缺失状态**，并在 `finally` 中复位 `loading`。下面是状态机与状态矩阵；状态名对应 UI 的请求生命周期，不是命盘领域状态。

```mermaid
stateDiagram-v2
    accTitle: 解读请求的生命周期与失败边界
    [*] --> 空闲
    空闲 --> 请求中: 发送问题
    请求中 --> 流式输出: 收到增量
    请求中 --> 错误: 接口缺失
    请求中 --> 完成: 无增量结束
    流式输出 --> 完成: 流结束
    流式输出 --> 错误: 读取失败
    错误 --> 空闲: 用户重试
    完成 --> 空闲: 继续提问
```

| 状态 | 触发条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 空闲 | 没有在途请求，`loading=false` | 可发送新问题进行 | 点击主题、输入问题 |
| 请求中 | `sendMessage` 设置 `loadingRef=true` 并发出 `fetch` | 并发发送被请求锁拦截 | 等待响应或失败 |
| 流式输出 | 读取循环收到 `data:` 增量 | 只追加最后一条助手消息，不重复插入 | 等待流结束 |
| 完成 | 响应流结束 | 消息保留，请求锁复位 | 继续追问 |
| 错误 | 404、非 2xx 或读取异常 | 追加错误说明，不复用旧文本，请求锁复位 | 重新发送或实现接口 |

```ts
// components/InsightPanel.tsx — 请求锁节选
const sendMessage = (text: string, hidden = false) => {
  if (!text.trim() || loadingRef.current) return;
  loadingRef.current = true;
  setLoading(true);
  const userMsg = { role: 'user', content: text, hidden };
  // ...
  setMessages(prev => [...prev, userMsg]);
  streamResponse(apiMessages);
};
```

这条恢复链路**对 404 不重试**，但==成功、失败和流结束都必须复位请求锁==。对 404 来说这是正确的，因为重试不可能让不存在的路由出现；对网络错误来说，是否重试、如何退避应由自建后端或调用方决定，材料中未给出重试策略。

## 关键机制与设计取舍

### 机制：真太阳时与晚子时的单一判定链

读图目标：看清为什么“日期”和“时辰支”必须从同一个 `TrueSolarTimeResult` 分流，而不是各自计算。

```mermaid
flowchart TD
    accTitle: 真太阳时结果同时决定时辰支与排盘日
    A([钟点 经度 时区]):::entry --> B[计算真太阳时]:::core
    B --> C[真太阳时结果]:::async
    C --> D[时辰支写入 hour]:::core
    C --> E[按晚子时求日期偏移]:::core
    E --> F[平移公历日期]:::core
    D --> G([BirthInfo]):::ok
    F --> G
```

`calculateTrueSolarTime` 的计算顺序是**经度修正、均时差、取整到秒、求分钟、得地支与日期偏移**。`resolveZiweiDayOffset` 只在“真太阳时落在 23:00–23:59 且地支为子”时，按 `next-day` 规则把日期推进一天；如果经度修正已经把时间推到前一日，它会把负的 `dayOffset` 加一，避免二次跨日。

```ts
// lib/ziwei/true-solar-time.ts — branchFromSolarMinutes / resolveZiweiDayOffset
export function branchFromSolarMinutes(normalizedMinutes: number): number {
  if (normalizedMinutes >= 1380 || normalizedMinutes < 60) return 0;
  return Math.floor((normalizedMinutes - 60) / 120) + 1;
}

export function resolveZiweiDayOffset(
  solar: Pick<TrueSolarTimeResult, 'dayOffset' | 'normalizedMinutes' | 'branch'>,
  lateZishi: LateZishiRule = 'next-day',
): number {
  // 只有显式的 next-day 规则会推进主盘日期
  const nextDayRule = lateZishi === 'next-day';
  const isLateZishi = solar.branch === 0 && solar.normalizedMinutes >= 1380;

  if (solar.dayOffset < 0 && isLateZishi) {
    return nextDayRule ? solar.dayOffset + 1 : solar.dayOffset;
  }
  if (solar.dayOffset !== 0) return solar.dayOffset;
  if (isLateZishi) return nextDayRule ? 1 : 0;
  return 0;
}
```

```mermaid
flowchart TD
  accTitle: 晚子时如何折算后传给 iztro
  N0["hour 0-11"]
  N1["晚子时判定"]
  N2["次日子时 0"]
  N3["iztro bySolar"]
  N4["主盘日期与星曜"]
  N5["TrueSolarTimeResult"]
  N0 -->|"传入小时值"| N1
  N1 -->|"晚子时"| N2
  N2 -->|"timeIndex 传 0"| N3
  N1 -->|"非晚子时直接传入"| N3
  N3 -->|"按同一天计算"| N4
  N5 -->|"判定不依赖二次解析"| N1
```

这里的关键取舍是**hour 只允许 0–11**，不把晚子时交给 iztro 的 13 个时辰序号。iztro 的 `bySolar` 官方文档把 `timeIndex` 定义为 0–12，0 是早子、12 是晚子；本仓库把 `hour` 限定为 0–11，并在进入 iztro 之前把晚子时折成“次日子时 0”，因此主盘日期与星曜都按同一天计算。`TrueSolarTimeResult` 同时保留 `normalizedMinutes`、`dayOffset` 和 `branch`，就是为了让晚子时判断不依赖二次解析。

这条设计也解释了 `BirthInfo` 的接口形态：**longitude 不参与排盘**，因为排盘日已经确定；`longitude` 只在“还有原始钟点、需要重新校正”时才有意义。代价是调用者必须理解两个入口，且 Web 表单只按东八区处理；更简单的替代是只支持“用户直接输入排盘日与时辰支”，但那样就无法复算真太阳时。

### 机制：装配补丁与全局流派状态

读图目标：看清模块级配置如何进入单次排盘，以及为什么它不适合服务端多租户。

```mermaid
flowchart TD
    accTitle: 模块级流派状态如何进入单次排盘
    subgraph Global[模块全局]
        A[(iztro 全局配置)]:::store
        B[(当前亮度流派)]:::store
    end
    subgraph Call[单次调用]
        C[排盘主函数]:::core
        D[iztro 基础盘]:::external
        E[补丁与亮度回填]:::core
        F([ZiweiChart]):::ok
    end
    C --> D --> E --> F
    A -.-> C
    B -.-> E
```

`algorithm.ts` 在模块加载时调用 `astro.config({ yearDivide: 'normal', brightness: DEFAULT_BRIGHTNESS })`，让**全局状态进入每次排盘**；同时用 `let currentBrightSchool` 保存当前亮度流派。实际装配时，星曜亮度不再走 iztro 的覆盖，而是由 `schoolStarBrightness` 按 `currentBrightSchool` 统一查 `SB_BY_SCHOOL`。切流派只改变这个模块变量，之后每次 `generateChart` 都读新值。

```ts
// lib/ziwei/algorithm.ts — 亮度流派与天魁天钺补丁节选
let currentBrightSchool: BrightnessSchool = 'QS';

export function setBrightnessSchool(school: SchoolBrightnessKind): void {
  currentBrightSchool = school === 'default' ? 'QS' : school;
}

function applySchoolKuiyue(palaces: Palace[], yearStemCn: string): void {
  const gan = STEMS.indexOf(yearStemCn);
  if (gan < 0) return;
  const row = SCHOOL_AX.KY_ARR1[gan + 1];
  if (!row) return;
  relocateStar(palaces, '天魁', row[0] - 1);
  relocateStar(palaces, '天钺', row[1] - 1);
}
```

`relocateStar` 移动星曜后**按新宫位重算亮度**，防止“天魁天钺换了宫但亮度还是旧宫”的错位；==任何移动都要同步重算派生属性==。这段逻辑很能代表项目的工程方式：补丁函数很小，但每次移动都同时更新 `stars`、`brightness` 和 `brightnessRaw`，并配有金标准盘回归。

| 边界 | 影响与迁移建议 |
| --- | --- |
| 模块级 `currentBrightSchool` | `generateChart` 是同步函数，单次调用中途不会交错；但 `setBrightnessSchool` 影响后续所有调用，多请求共用进程并各自切流派会互相污染。服务端应改为请求级配置。 |
| iztro 的 `astro.config` | 文档说明它是全局配置；模块加载时的副作用一直保留。迁移时把流派作为 `generateChart` 的显式参数或请求上下文；本轮 `generateChart` 只有 `leapMonth` 选项，没有流派选项。 |

### 机制：闰月策略与拒绝式校验

读图目标：看清“月份归属”如何改变，以及为什么日期不可截断。

```mermaid
flowchart TD
    accTitle: 闰月归属策略如何改写有效农历日
    A([公历日期]):::entry --> B[读取原始农历月]:::core
    B --> C{原始月是闰月}:::core
    C -->|否| D([保留原月与日]):::ok
    C -->|是| E[按策略改写月份]:::core
    E --> F{改写后超过十二月}:::warn
    F -->|是| G[年份加一并归一]:::core
    F -->|否| H([有效农历日]):::ok
```

`resolveEffectiveLunarDate` 返回的 `EffectiveLunarDate` 同时保存**原始日期不截断**：`lunarYear/lunarMonth/lunarDay`、`isLeapMonth` 和原始 `rawLunarMonth/rawLunarDay`。策略只影响“有效月份”，不改变原始日期；月份超过 12 时年份加一并归一到正月。闰月三十日不截断，`generateChart` 在下游遇到 `byLunar` 无法接受的日期时改用 `bySolar`，把日期交回 iztro 的 `fixLeap`。

```ts
// lib/ziwei/algorithm.ts — resolveEffectiveLunarDate 节选
export function resolveEffectiveLunarDate(
  year: number,
  month: number,
  day: number,
  policy: LunarMonthPolicy = 'prev-month',
): EffectiveLunarDate {
  // 联合类型在 JSON 运行时不存在，拼错策略必须当场拒绝
  if (policy !== 'split' && policy !== 'next-month' && policy !== 'prev-month' && policy !== 'origin-month') {
    throw new RangeError(`leapMonth policy must be one of ...; received ${String(policy)}`);
  }
  const lunar = Solar.fromYmd(year, month, day).getLunar();
  const rawLunarMonth = Number(lunar.getMonth());
  const rawLunarDay = Number(lunar.getDay());
  if (rawLunarMonth >= 0) {
    return {
      lunarYear: Number(lunar.getYear()), lunarMonth: rawLunarMonth,
      lunarDay: rawLunarDay, isLeapMonth: false,
      rawLunarMonth, rawLunarDay,
    };
  }

  let lunarYear = Number(lunar.getYear());
  let lunarMonth = Math.abs(rawLunarMonth);
  let isLeapMonth = false;
  if (policy === 'split') {
    // 上半月归本月，下半月归下月
    if (rawLunarDay > 15) lunarMonth += 1;
  } else if (policy === 'next-month') {
    lunarMonth += 1;
  } else if (policy === 'origin-month') {
    isLeapMonth = true;
  }
  if (lunarMonth > 12) { lunarMonth = 1; lunarYear += 1; }
  // 不截断日期；generateChart 对放不下的三十日改走 bySolar
  return { lunarYear, lunarMonth, lunarDay: rawLunarDay, isLeapMonth, rawLunarMonth, rawLunarDay };
}
```

这个机制体现了**拒绝而非猜测**：非法策略直接抛错，分享链接解析器会在调用引擎前把坏值回落默认，避免一张坏链接崩掉整页。默认值也收在一个常量 `DEFAULT_LEAP_MONTH`，由算法与配置模块共享；但 helper 自身的默认参数仍是 `prev-month`，这是阅读源码时必须注意的局部不一致。

### 机制：命盘快照与只读派生

读图目标：看清 `ZiweiChart` 如何被多个消费者复用，以及时间相关字段为什么会过期。

```mermaid
flowchart TD
    accTitle: 命盘快照被多个只读消费者复用
    A[排盘装配]:::core --> B[ZiweiChart 快照]:::async
    B --> C[命盘网格]:::core
    B --> D[运限叠加]:::core
    B --> E[格局识别]:::core
    B --> F[POST 解读接口]:::external
    B -.-> G[(序列化 JSON)]:::store
```

排盘完成后，命盘以普通对象进入组件状态或 JSON 请求体，形成**快照只读**的边界，==任何展示派生都不写回命盘==。`ChartBoard` 读 `palaces` 和 `daXians`，`TimeNav` 读当前大限宫和 `SI_HUA_TABLE`，`PatternsCard` 读同一份快照，合盘页面把两张快照分别放进 `chartA/chartB` 发往 `/api/heming`。这些消费者互不写回命盘，因此可以独立渲染或重算。

```ts
// app/heming/page.tsx — 快照发送与 404 处理节选
const [cA, cB] = await Promise.all([
  generateChart(formToBirthInfo(formA)),
  generateChart(formToBirthInfo(formB)),
]);
if (!cA || !cB) { setAnalysisError(true); setAnalyzing(false); return; }
setChartA(cA);
setChartB(cB);

const res = await fetch('/api/heming', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ chartA: cA, chartB: cB, question: q ?? undefined }),
});
if (res.status === 404) { setApiMissing(true); throw new Error('api-missing'); }
```

```mermaid
stateDiagram-v2
  accTitle: 整盘缓存为何让当前大限过期
  state "generateChart" as N0
  state "astrolabe.horoscope" as N1
  state "currentDaXianIndex" as N2
  state "整盘快照长期缓存" as N3
  state "跨年后读取" as N4
  state "当前大限过期" as N5
  state "按查询日期重算运限" as N6
  N0 --> N1 : 取虚岁
  N1 --> N2 : 不传日期默认 new Date()
  N2 --> N3 : 随整盘快照缓存
  N3 --> N4 : 跨年后读取
  N4 --> N5 : 展示过期当前大限
  N5 --> N6 : 按查询日期重算运限
```

快照里有两个随调用时间变化的字段，意味着**时间字段会过期**，==缓存整张盘会把当前大限冻在生成当时==：`currentAge` 和 `currentDaXianIndex`。`generateChart` 通过 `astrolabe.horoscope()` 取虚岁，而 iztro 文档说明 `horoscope(date)` 不传日期时默认 `new Date()`。如果把这个快照长期缓存，跨年后再展示就会得到过期的“当前大限”；更清晰的迁移设计是把“本命静态盘”和“运限计算”分开缓存，或在读取时按查询日期重算运限。

```mermaid
classDiagram
  accTitle: server-only 边界与客户端冲突
  class N0["patterns.ts"]
  class N1["server-only 标记"]
  class N2["PatternsCard"]
  class N3["ChartSummary"]
  class N4["客户端包"]
  class N5["示例页面"]
  N2 ..> N0 : 导入规则
  N3 ..> N0 : 导入规则
  N0 ..> N1 : 服务端专用标记
  N1 ..> N4 : 阻止打入客户端包
  N2 ..> N4 : 属于 use client 组件
  N5 ..> N2 : 未挂载
  N5 ..> N3 : 未挂载
  N5 ..> N4 : 构建路径未覆盖
```

另一个值得注意的边界是 `patterns.ts` 的 `server-only` 标记，它是一道**构建边界**：它阻止服务端专用模块被打进客户端包，但 `PatternsCard`、`ChartSummary` 本身是 `'use client'` 组件并导入了它；开源示例页面没有挂载这两个组件，所以构建路径未覆盖这一冲突。复刻时若要在客户端展示格局，应把规则实现改为客户端可用，或通过服务端组件/接口下发结果。

## 实践建议与设计启示

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 第三方排盘库不接收原始钟点和经度 | 时间换算与生成器分层，单独提供纯函数入口 | 把时区、夏令时、未知时辰建模成输入字段，不要用缺省值猜测 | 对同一输入比对 Web 与库入口的 `year/month/day/hour` 指纹 |
| 同一结果同时依赖日期和时辰支 | 日期与时辰支共享一次太阳时判定，不二次计算 | 若业务只关心日期，仍保留 `dayOffset` 与 `branch` 两个输出并测试边界 | 23:30、00:30、东西经各取一个点，断言跨日方向 |
| 流派差异多且以表格为主 | 领域差异数据化，查表函数只做索引转换 | 表版本与场景绑定；服务端多租户时把流派改为请求参数 | 每个流派至少抽 10 个金标准盘逐星比对 |
| 运行时输入可能来自 JSON | 入口校验显式抛出，非法策略不回落默认 | 在 API 层把 `RangeError` 映射为 400 与可读错误码 | 非法日期、非法性别、非法策略各断言错误类型与消息 |
| 排盘结果多消费者复用 | 快照只读，展示派生不改实体 | 把随日期变化的字段拆出快照或按查询重算 | 修改系统日期/查询日期，断言静态盘不变、运限字段变化 |
| AI 后端可选且可能不存在 | 核心能力不依赖密钥，接口缺失显式降级 | 自建后端时统一 SSE 行缓冲、错误分类和重试策略 | 404、网络错误、单字节切分流各一条集成测试 |
| 存在模块级全局流派状态 | 默认口径集中常量化，切流派需有显式入口 | 服务端改为请求级配置，避免 `let` 全局状态 | 并发切换两个流派并排盘，断言结果不串 |

### 最小接入与部署边界

下图把**仓库目录、最小接入和运行组件**串起来。实线是本地代码依赖，虚线表示只在补上后端接口后才成立的调用。

```mermaid
flowchart TD
    accTitle: 从仓库目录到最小接入的调用关系
    A([/chart 页面]):::entry --> B[出生表单]:::core
    B --> C[表单转换]:::core
    C --> D[太阳时校正]:::core
    B --> E[排盘主函数]:::core
    E --> F[iztro 与农历库]:::external
    E --> G[命盘网格]:::core
    A --> H[AI 解读面板]:::warn
```

最小运行**不需要数据库、密钥或额外服务**。按 README 的本地路径，先安装与启动：

```bash
git clone https://github.com/Renhuai123/ziwei-doushu.git
cd ziwei-doushu
npm ci
npm run dev
# 打开 http://localhost:3000/chart
```

如果只把排盘引擎嵌入自己的脚本，可以直接调用**真太阳时入口**；下面代码已在本仓库用 `npx tsx` 跑通，输出命宫地支 1（丑）、水二局、命宫主星天机。

```ts
// 最小接入示例：显式传入原始钟点，避免依赖 origInput 自动填充
import { generateTrueSolarChart } from './lib/ziwei/chart-entry';

const chart = generateTrueSolarChart(
  { year: 2000, month: 1, day: 31, hour: 0, gender: 'male', longitude: 120 },
  { year: 2000, month: 1, day: 31, clockHour: 23, clockMinute: 30 },
);

const ming = chart.palaces.find(p => p.branch === chart.mingGongBranch);
console.log(chart.mingGongBranch, chart.wuxingJuName, ming?.stars.filter(s => s.type === 'major').map(s => s.name));
```

`.env.example` 中的 `AI_PROVIDER`、`DEEPSEEK_API_KEY` 等变量只在自建 `/api/interpret`、`/api/heming` 后才有意义；排盘本身不读取它们。开源版运行边界如下：

```mermaid
flowchart TD
    accTitle: 开源版的运行边界与外部依赖
    subgraph Browser[浏览器]
        UI[页面与组件]:::entry
        Engine[排盘内核]:::core
        Store[(本地存储)]:::store
    end
    subgraph Server[Next 服务端]
        Pages[页面与静态内容]:::core
        Gap[缺失 AI 接口]:::warn
    end
    subgraph External[外部服务]
        LLM[模型服务]:::external
    end
    Pages -.-> UI
    UI --> Engine
    UI -.-> Store
    UI -.-> Gap
    Gap -.-> LLM
```

开源仓库**无数据库、无运行时数据集**：`ZiweiChart` 靠组件状态和请求体传递，`/chart` 刷新即丢盘；`school-config.ts` 的 localStorage 持久化与 URL 参数 API 存在，但示例页面没有接入流派设置。发布页的数据集是离线文件，不是运行时存储。

### 选型与排障

```mermaid
flowchart TD
  accTitle: 如何按输入选择入口
  N0["选择入口"]
  N1["generateChart"]
  N2["generateTrueSolar"]
  N3["resolveTrueSolar"]
  N4["lunarToSolar"]
  N5["时间平移模块"]
  N6["标准时间"]
  N0 -->|"只有年月日时辰支"| N1
  N0 -->|"有原始钟点和经度"| N2
  N0 -->|"先解析钟点经度"| N3
  N0 -->|"只有农历日期"| N4
  N5 -->|"按时间平移换算"| N6
  N6 -->|"再进入钟点经度路径"| N2
```

选择入口时**先判手里有什么**：只有年月日时辰支，直接用 `generateChart`；有原始钟点和经度，用 `generateTrueSolarChart` 或先调用 `resolveTrueSolarBirthInfo`；只有农历日期，先用 `lunarToSolar` 转公历，**不要让上游库猜日期**。若钟表读数处于夏令时，先按时间平移模块换算成标准时间，再进入这条路径。

```mermaid
flowchart TD
    accTitle: 选择排盘入口的决策路径
    A([已有出生资料]):::entry --> B{有钟点与经度}:::core
    B -->|有| C([真太阳时入口]):::ok
    B -->|无| D{只有时辰支}:::core
    D -->|是| E([排盘主函数]):::ok
    D -->|无| F{只有农历日期}:::core
    F -->|有| G[先转公历]:::core
    F -->|无| H[先补资料]:::warn
    G --> E
```

| 入口 | 适用输入 | 输出 | 关键限制 |
| --- | --- | --- | --- |
| `generateTrueSolarChart` | 原始公历生日、钟点、经度、可选时区 | 已校正 `ZiweiChart` | 必须显式传 `clock`，不要只指望 `origInput` |
| `resolveTrueSolarBirthInfo` | 同上 | 已校正 `BirthInfo` | 可继续传给 `generateChart`，便于调试中间值 |
| `generateChart` | 已确定的公历排盘日、`hour` 0–11、性别 | `ZiweiChart` | 不读经度；日期、时辰支必须事先正确 |
| `formToBirthInfo` | Web 表单状态 | `BirthInfo` | 只按东八区；不自动处理夏令时 |

```mermaid
flowchart TD
  accTitle: 如何分层定位排障差异
  N0["先时间后星曜"]
  N1["返回值日期与时辰支"]
  N2["日期或时辰支不同"]
  N3["经度 省份门槛 夏令时 晚子时"]
  N4["星曜不同"]
  N5["闰月策略与流派亮度表"]
  N6["页面显示不同"]
  N7["时间视图 当前日期 快照缓存"]
  N0 -->|"先打印返回值比较"| N1
  N1 -->|"日期时辰支不同"| N2
  N2 -->|"继续查"| N3
  N1 -->|"日期时辰支相同且星曜不同"| N4
  N4 -->|"再查"| N5
  N1 -->|"两者相同但页面不同"| N6
  N6 -->|"检查"| N7
```

排障要按层定位，**先时间后星曜**，不要先怀疑星曜表。先打印 `resolveTrueSolarBirthInfo` 或 `formToBirthInfo` 的返回值，比较两边日期与时辰支；如果这一层已经不同，继续查经度、省份门槛、夏令时确认和晚子时规则；如果日期与时辰支相同但星曜不同，再查闰月策略和流派亮度表；两者都相同而页面显示不同，检查时间视图、当前日期和快照缓存。

```mermaid
flowchart TD
    accTitle: 两张盘不一致时按层定位
    A([同一输入排出两张盘]):::entry --> B[打印已解析 BirthInfo]:::core
    B --> C{日期与时辰支}:::core
    C -->|不同| D[查时间校正链]:::warn
    C -->|相同| E{十二宫与星曜}:::core
    E -->|不同| F[查闰月与流派表]:::warn
    E -->|相同| G[查视图与运行日期]:::warn
    D --> H([记录输入并补回归]):::ok
    F --> H
    G --> H
```

| 可观察症状 | 优先检查 | 下一步 |
| --- | --- | --- |
| 同一表单预览与提交结果不同 | `formToTrueSolarTime` 与 `formToBirthInfo` 是否同一路径 | 对比 `birthInfo` 的 `year/month/day/hour` |
| 换地点后命宫变了但日期没变 | 是否选了省份、经度是否传入 | 直接调用 `calculateTrueSolarTime` 看 `totalCorrectionMinutes` |
| 西经地点差一天 | `dayOffset` 与晚子时规则的组合 | 用 23:30 与 00:30 各测一次跨日方向 |
| 闰月出生盘与主流软件不同 | 策略是 `split` 还是 `prev-month` | 查 `DEFAULT_LEAP_MONTH` 与调用参数 |
| 同一出生年亮度不同 | 当前 `currentBrightSchool` | 调 `setBrightnessSchool('QS')` 后重排 |
| 页面显示“接口缺失” | 是否实现了 `/api/interpret` 或 `/api/heming` | 先只验证排盘，再接模型 |
| 当前大限与去年不同 | `currentAge` 是生成时快照 | 按查询日期重算运限或重新生成 |

### 复刻时可验证的成功标准

- ::success[全量回归通过]：本地 `npm test` 退出码为 0，类型检查也通过；下面列出最小复核命令。

以下命令与结果来自本轮实际执行，可作为迁移后回归的最小基线：

| 命令 | 目的 | 预期结果 |
| --- | --- | --- |
| `npm run typecheck` | 检查 TypeScript 类型 | 退出码 0 |
| `npx tsx scripts/regression/chart-entry.test.ts` | 验证两条入口的日期与时辰支一致性 | 36 通过、0 失败 |
| `npx tsx scripts/regression/form-true-solar-day.test.ts` | 验证预览、提交、换日、分享参数 | 输出 passed |
| `npx tsx scripts/regression/pan-integrity.test.ts` | 验证 12 宫、逆排、紫府对称等铁律 | 768 盘 × 7 条全部通过 |
| `npm test` | 运行全部回归脚本 | 退出码 0 |
| `npm run build` | 验证示例页面与全部静态路由可构建 | 退出码 0，`/chart` 与 `/heming` 预渲染成功 |

对着这套基线复刻时，优先保留**三类基线测试**：入口一致性、非法输入拒绝、排盘铁律。它们分别覆盖“时间判定没有分叉”“错误没有被吞掉”和“十二宫装配没有几何错误”，比只测单个函数更容易守住整体行为。

### 已知限制

| 限制 | 影响 | 据实说明 |
| --- | --- | --- |
| 后端接口未开源 | AI 解读与合盘只能看到降级文案 | `app/heming/page.tsx`、`components/InsightPanel.tsx` 显式处理 404；材料未说明服务端实现 |
| 表单只按东八区 | 海外出生地表单结果不准确 | `formToTrueSolarTime` 未传 `utcOffsetMinutes`；库入口才支持 |
| 夏令时未自动接入 UI | 历史夏令时出生需手动确认 | `dst-cn.ts`、`clock-adjust.ts` 仅有纯函数和测试；注释提到的合盘表单不在仓库 |
| `origInput` 注释与实现有缺口 | 从表单结果直接调用库入口不会自动校正 | `formToBirthInfo` 未写入 `origInput`，需显式传 `clock` |
| 时辰不详按早子时处理 | 可能得到偏早的命宫与星曜 | `formToBirthInfo` 中 `unknownTime` 分支固定 `hour=0`、不换日 |
| 流派配置未接入示例 | 页面上无法切换亮度/闰月流派 | `school-config.ts` 存在，但 `/chart` 未引用；默认固定 `QS` 与 `split` |
| 格局组件未挂载 | 开源示例页看不到格局结果 | `PatternsCard`、`ChartSummary` 未被任何页面导入 |
| 当前年龄随生成时间变化 | 缓存整张盘会得到过期大限 | `generateChart` 调用 `horoscope()` 默认取当前日期；iztro 文档已说明 |
| 夏令时表与 IANA 有边界差异 | 个别年份的起止日可能与 tzdata 不同 | `dst-cn.ts` 文件头注明“按通行口径”，并记录 1988 年起始日分歧 |

## 参考来源

### 相关高星 GitHub 仓库

- [SylarLong/iztro](https://github.com/SylarLong/iztro)：本文排盘装配的上游库，可对照 `astro.bySolar`、`byLunar` 与全局配置的官方行为。
- [6tail/lunar-javascript](https://github.com/6tail/lunar-javascript)：本文农历换算、四柱与节气边界所依赖的历法库，适合继续核对农历月与八字 API。

### 相关深度文章与官方资料

- [iztro 快速开始](https://docs.iztro.com/quick-start)：核对了 `bySolar` 的 `timeIndex` 0–12 语义、`fixLeap` 与 `horoscope()` 默认取当前日期，帮助理解本仓库为什么要自行折叠晚子时。
- [iztro 配置和插件](https://docs.iztro.com/posts/config-n-plugin)：说明 `astro.config()` 是全局配置及其生效边界，有助于理解模块级流派状态的风险。
- [NOAA Solar Calculator](https://gml.noaa.gov/grad/solcalc/)：均时差与太阳位置计算的官方入口，`true-solar-time.ts` 的近似式即参考其 solar equations 资料。
