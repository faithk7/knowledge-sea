---
slug: nanolize-evidence-backed-rewrite-runtime
title: nanolize 源码导读：用证据与隔离约束 Agent 整仓重写
summary: 从能力图、空作者区、冻结基线、单写者账本到修复回退，拆解 nanolize 如何把代码重写变成可审计的工程系统。
topics:
- ai-coding
- agent-orchestration
tags:
- coding-agent
- sandbox
- state-machine
- ai-agents
- claude-code
language: zh
status: published
access: free
published_at: 2026-12-25T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/nvlabs/nanolize
  references: []
  generated_at: 2026-12-25T08:40:48.186Z
---

## 核心结论

nanolize 的核心不是让模型“把代码改短”，而是把一次整仓重写拆成四个彼此制衡的职责：**能力图**固定要保留什么，**作者工作区**只负责写新实现，**冻结基线**只负责判定行为是否保留，**单写者账本**负责记录每次观察与决策。

- ==保留范围由能力图决定，token 目标只影响压缩程度==；50% 是软目标，不能反向删除已选能力。
- ==作者拿不到原始测试与 Git 历史==；原源码只在每次调用期间按能力范围借出，结束后撤回。
- ==缺失证据不等于行为回归==；未运行、超时、不稳定输出都保持为缺口，不会被记成通过。
- ==有限检查通过不等于语义等价==；交付报告只声明检查覆盖到的行为。

## 背景

仓库同时包含 `nano-skill`、`nanolize` 与 `nano-code2video`。本文只聚焦 `nanolize/` 的 Python 核心：它负责把仓库变成可选择的**能力图**，再驱动独立的实现与验证。Code2Video harness、`product=video` 和并行 `pair` 模式不在本文展开。

```mermaid
flowchart TD
  accTitle: 管线如何约束新实现
  N0["冻结原版行为"]
  N1["新的实现从空工作区开始"]
  N2["用证据决定是否交付"]
  N0 -->|"冻结后开始实现"| N1
  N1 -->|"最后用证据决定交付"| N2
```

[arXiv:2612.10354](https://arxiv.org/abs/2612.10354) 报告的九个仓库平均 45.3% token 缩减、十四个仓库 58.8% 代码缩减，是这套管线的结果展示。更值得复用的是它的工程约束：先冻结原版行为，再让新的实现从空工作区开始，最后用证据决定是否交付。

## 深入分析

下面沿用 Word-count 用例：先看系统全景与组件边界，再看类型契约，最后沿提交、实现、修复三条链路核对状态变化。每一节都落到可迁移的契约与边界测试。

| 设计压力 | 结构回应 | 如果合并边界 |
| --- | --- | --- |
| 模型可能把“看起来更简单”当成行为保留 | 验证器持有冻结测试与基线 | 作者可读可改测试，判定被实现者影响 |
| 作者需要原源码，但不能拿到 oracle | 空工作区加按调用只读借阅 | 原测试与历史进入作者上下文 |
| Agent 会失败、重试、超时 | 单写者账本、幂等请求与检查点 | 重复执行，或恢复时读到半成品 |
| 压缩预算会反向诱导删功能 | 选择与 token 目标分离 | 目标越紧，保留行为越少 |

## 系统全景

用例来自仓库自带的 Word-count 示例：项目有 `core`、`shared`、`report` 三个业务能力，由容器能力 `app` 统一挂载；用户只保留 `core` 与 `shared`，排除可选能力 `report`，并把源码加配置的 token 目标设为 50%。

约束是：原始检出与分支不变；实现 Agent 拿不到原始测试和 Git 历史；只有保留能力的行为检查能决定是否通过；50% 只是软目标，不能反过来删掉 `core`。

### 系统组件图

读图目标：先看清一次重写中，选择、写入、验证与记账分别落在哪个组件。

```mermaid
flowchart TD
    accTitle: nanolize 的分层组件与状态归属
    subgraph sgEntry[入口层]
        H[宿主与 CLI MCP]:::entry
    end
    subgraph sgPlan[规划层]
        P[能力规划器]:::core
    end
    subgraph sgControl[编排层]
        C[执行控制器]:::core
        J[(任务状态与账本)]:::store
    end
    subgraph sgIso[隔离实现层]
        W[作者工作区]:::async
        R[源码借阅目录]:::core
    end
    subgraph sgVerify[验证层]
        V[冻结验证与交付]:::core
    end
    subgraph sgRunner[外部 Runner 进程]
        E[编码 Runner]:::external
    end

    H -->|提交清单| P
    P -->|固定计划| C
    H -->|提交选择| C
    C -->|读写检查点| J
    C -->|调度验证| V
    V -->|保存证据| J
    C -->|启动任务| W
    W -->|按需借阅| R
    W -->|调用| E
    E -->|写回草稿| W
```

入口层只负责把 CLI、MCP 与宿主调用映射到同一套契约，Web 提交同样先校验操作契约与幂等标识。规划器只读源码产出固定计划；任务状态由 Worker 或显式所有者调用经同一操作锁串行写入；作者区只产生草稿；验证层只追加带绑定的证据；Runner 是唯一可替换的外部模型进程。

| 主要功能 | 子系统 | 组件与源码 | 调用方 | 输入与输出 | 状态归属 |
| --- | --- | --- | --- | --- | --- |
| 能力建模与作用域 | 规划 | `nanolize/capabilities.py` 的 `plan_capabilities`、`scope_check.py` | 宿主 Agent、CLI/MCP | 清单与 Git 快照 → 计划、检查分区、预算 | 计划只读，无任务状态 |
| 任务编排与策略调度 | 编排 | `nanolize/execution.py` 的 `ExecutionController`、`job_runner.py`、`strategies/` | 宿主、CLI/MCP、Worker | 选择与幂等键 → job、检查点、下一步 | 拥有 job 目录与执行锁 |
| 工具契约与幂等账本 | 编排 | `nanolize/job_tools/__init__.py` 的 `invoke`、`recorded`、`ledger.py` | 策略、所有者、Worker | 工具名、参数、请求号 → 回执与产物 | 拥有历史、产物、候选索引 |
| 隔离作者与源码借阅 | 隔离实现 | `nanolize/rewrite.py` 的 `make_workspace`、`integrate`、`source_reference.py` | 冻结流程、作者调用 | 计划与能力范围 → 空工作区、只读借阅、候选文件 | 拥有 authoring 目录与借阅记录 |
| 冻结基线与行为验证 | 验证交付 | `nanolize/capability_verification.py`、`verification.py`、`job_tools/freeze.py` | 控制器、验证器 | 原版与候选结果 → 基线、比较结果 | 拥有 baseline、attempts、验收证据 |
| 修复决策与安全交付 | 验证交付 | `nanolize/execution.py` 的 `_repair_decision`、`job_tools/acceptance.py` | 策略、交付流程 | 比较报告 → 修复、回退或交付状态 | 拥有 best、accepted、交付报告 |

职责这样分，是因为选择、实现和判定一旦共享状态，预算或模型就可能反向改变验收标准。规划层与执行层分开，也让同一份计划能被 CLI、MCP 和页面复用。

若合并作者区与验证器，原测试会进入作者可读范围；若合并策略与账本，重试和恢复会失去可重放状态；若让入口直接写任务状态，CLI、MCP 与页面会出现不同判定。

```mermaid
sequenceDiagram
  accTitle: 提交边界如何校验并登记选择
  participant N0 as "Web 页面"
  participant N1 as "服务端"
  participant N2 as "本次选择"
  N0 ->> N1 : 提交 schema-3 选择
  N0 ->> N1 : 提交清单摘要与幂等标识
  N1 ->> N2 : 重算计划、校验语义契约后登记
```

入口复用同一契约的关键在提交边界：Web 页面只提交 schema-3 选择、清单摘要与幂等标识，服务端先重算计划并校验语义契约，再登记本次选择。`nanolize/execution.py` 中的 `ExecutionController.submit`（节选，略去前置校验与计划重算，注释为讲解补充）：

```python
chosen = {
    "schema_version": 3,
    "manifest_sha256": planned["manifest_sha256"],
    "retain_percent": float(planned["retain_percent"]),
    "locked": planned["locked"],
    "excluded": planned["excluded"],
}
# 创建 job 或分支之前，先确认语义交接可编译，避免把不可执行选择登记为任务。
rewrite.contract(planned)
fingerprint = records.digest(chosen)
self.state_root.mkdir(mode=0o700, parents=True, exist_ok=True)
with _lock(self.state_root / "registry.lock"):
    key = hashlib.sha256(idempotency_key.encode()).hexdigest()
    registration = self.state_root / "keys" / (key + ".json")
    if registration.exists():
        previous = _read(registration)
        if previous["selection_sha256"] != fingerprint:
            raise IdempotencyConflict("Idempotency-Key already refers to another selection")
        # 同一选择再次提交只返回已有 job，不启动第二个 worker。
        return self.with_ways(self.status(previous["job_id"]))
```

## 核心组件逐一拆解

### 规划子系统：把功能范围固定成计划

#### 能力规划与作用域

读图目标：看保留与移除如何从依赖图传播，以及非法清单在哪里被拒绝。

```mermaid
flowchart TD
    accTitle: 能力闭包与移除级联
    A([能力清单]):::entry --> B[绑定路径到文件]:::core
    B --> C{清单合法}:::core
    C -->|否| H[拒绝清单]:::danger
    C -->|是| D[计算保留闭包]:::core
    D --> E[计算移除级联]:::warn
    E --> F[生成计划]:::ok
    F --> G[(能力计划)]:::store
```

`plan_capabilities` 只读源码，把能力清单变成固定计划：先按路径绑定原始文件，再计算依赖与父节点的闭包。核心和锁定集合不可排除，排除能力会级联移除依赖它的下游；未知依赖、越界路径或排除核心都会失败，而不是进入执行。

`plan_capabilities` 同时产出保留、移除、受保护文件与检查分区；没有归入任何能力的生产文件记为 `unowned`，任何选择都会保留。后续阶段只消费这份固定计划。预算只写入 `source_budget`，不参与 `kept` 与 `removed` 的计算。

| 用法 | 触发与入口 | 输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 初始规划 | `nanolize plan` 或 `plan_capabilities` | 能力清单、仓库快照；示例保留 `core`、排除 `report` | 固定计划 JSON，含选择、检查分区、`source_budget` | 未知依赖、越界路径、排除核心时拒绝 |
| 冻结重算 | `replan` 与 `_plan_from_inventory` | 冻结的 `kept`、`excluded`、文件清单与计量 | 同一选择的计划；任务开始后不再解释用户意图 | 源文件或计量变化时由冻结流程报 `SourceVersionChanged` |
| 作用域审计 | `scope_check.py`、提交前检查 | 计划、导入表、保留与移除文件；示例保留代码新导入已删能力 | `report` 或 `block` 模式的发现项 | 保留代码依赖被删能力时阻止提交或要求书面理由 |

`nanolize/capabilities.py` 中的 `_closure` 与 `_removal`（节选，注释为讲解补充）：

```python
def _closure(nodes, selected):
    # 从选中节点向上补齐依赖与父节点：父节点也是能力归属，不能悬空。
    selected = set(selected)
    queue = list(selected)
    while queue:
        node = nodes[queue.pop()]
        for key in node["depends_on"] + ([node["parent"]] if node["parent"] else []):
            if key not in selected:
                selected.add(key)
                queue.append(key)
    return selected

def _removal(nodes, selected, starting):
    # 删除向下游级联：父节点或任一依赖被移除，消费者也必须移除。
    removed = set(starting) & selected
    while True:
        more = {
            key
            for key in selected - removed
            if nodes[key]["parent"] in removed
            or any(dependency in removed for dependency in nodes[key]["depends_on"])
        }
        if not more:
            return removed
        removed.update(more)
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 用显式能力图表达功能边界，把选择与预算拆成两个独立字段。 |
| 必须保持 | 依赖与父节点闭合；核心与锁定不可排除；排除会级联移除下游。 |
| 防住故障 | 悬空依赖、孤立下游、预算驱动删功能。 |
| 组件层迁移 | 条件：按模块裁剪并重写。代价：清单需要人工或 Agent 审核路径归属。更简单：直接按文件列表拷贝。最小契约：节点含 `id`、`paths`、`depends_on`，选择只记 `kept` 与 `excluded`。边界测试：`core` 依赖 `shared`，排除 `shared` 且 `core` 为 required，期望拒绝且不创建任务。 |

**设计与实践：规划子系统**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 规划器独占清单解释，输出不可变计划；执行与验证只消费计划，不重算选择。 |
| 取舍与设计理念 | 功能选择与压缩预算拆开，验证义务不随预算漂移；代价是清单与快照必须版本化。 |
| 子系统迁移 | 条件：CLI、MCP、页面共用同一份计划。代价：多一层计划文件与校验。更简单：入口各自解析清单。最小契约：执行与验证只读不可变计划，不重新解释用户意图。边界测试：`retain=30` 与 `retain=80` 生成相同 `kept` 与 `removed`，仅 `source_budget` 不同。 |

### 编排子系统：单写者与可替换策略

#### 执行控制器与策略选择

读图目标：看 Worker、策略与工具之间的单一写入边界。

```mermaid
flowchart TD
    accTitle: 任务调度循环与策略出口
    A([任务提交]):::entry --> B[Worker 取执行锁]:::async
    B --> C[恢复检查点]:::core
    C --> D{策略选择}:::core
    D -->|控制批次| E[调用工具]:::core
    D -->|固定顺序| E
    D -->|修复建议| E
    D -->|终态| G([交付或停止]):::ok
    E --> F[(账本与检查点)]:::store
    F -->|下一轮| D
```

`ExecutionController` 把一次选择变成持久任务；策略只决定下一步调用哪个工具，检查点让中断与恢复不会重放已封存状态。Worker 取得仓库级执行锁后，从检查点恢复状态；==策略只产出下一步，不能直接写状态==，由 `job_tools.invoke` 在 job 操作锁内执行并封存结果。控制 Agent 可用批次调用和条件引用推进，但不可用时回退到同一个修复策略，因此任务不会因调度器沉默而失去下一步。

| 用法 | 触发与入口 | 输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 新建与提交 | `nanolize review`、`start_execution_review`、`ExecutionController.submit` | 清单、schema-3 选择、幂等键；示例同一 Word-count 选择 | 创建 job 目录、分支与状态记录，启动 Worker | 清单哈希不符、选择非法、幂等键冲突、Runner 参数泄露路径时拒绝 |
| 恢复执行 | `resume_execution_job`、`job-resume` | 已保存配置、检查点、预算增量；示例停机后加时 | 从封存阶段继续，不重复已完成步骤 | 运行时版本不兼容、检查点损坏或预算不足时暂停或拒绝 |
| 策略回退 | `strategies.controller` 无可用回答或预算耗尽 | 只读 `JobState` 与账本；示例空回答 | 改由 `advice.step` 选择下一步 | 不把“控制器沉默”当作任务结束，除非策略返回 `Stop` |

`nanolize/job_runner.py` 中的 `_advance`（节选，注释为讲解补充）：

```python
def _advance(config, *, hold):
    job_dir = Path(config["job_dir"])
    _surface(job_dir)
    if hold and ledger.enabled(config):
        serve(config)  # 先响应所有者的取消、暂停与授权请求
    changing = background.busy(job_dir)
    state = _state(config)
    if hold:
        _held(state)
    chosen = strategies.load(config).next_step(state)  # 策略只读状态，不直接改任务
    if chosen == strategies.DONE or isinstance(chosen, strategies.Stop):
        if background.busy(job_dir):
            _wait(config)
            return True
        if chosen == strategies.DONE:
            return False
        raise chosen.error
    if hold:
        _held(state)
    spec = lookup(chosen.tool)
    if (changing or background.busy(job_dir)) and not set(spec.effects) <= CONCURRENT:
        _wait(config)  # 后台操作尚未封存时，不让新步骤基于旧状态继续
        return True
    result = _invoke(config, chosen)
    return True
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 策略只选择工具，所有写入经 `invoke` 与 job 操作锁串行；每一步都从已封存状态重新决策。 |
| 必须保持 | 状态变更都经 `invoke`；执行前读取已封存 progress；后台操作结束前不选择依赖它的步骤。 |
| 防住故障 | 并发写、重复执行、策略卡死导致任务停摆。 |
| 迁移条件 | 需要中断恢复与审计的长任务。代价：检查点、锁与事件日志。更简单：单进程顺序循环。 |
| 最小契约 | `Step(tool, params, caller, request_id)` 与 `Stop(error)`；`JobState` 只提供只读视图。边界测试：同一封存状态下连续两次 `next_step` 返回同一 `Step` 且无副作用；收到 `Stop` 时不再调用工具。 |

#### 工具契约、幂等与账本

读图目标：看请求号如何把重复调用导向记录结果或冲突。

```mermaid
flowchart TD
    accTitle: 请求号如何保证幂等重放
    A([带请求号调用]):::entry --> B{请求号命中}:::core
    B -->|否| F[[执行并追加账本]]:::core
    B -->|是| C{工具参数一致}:::core
    C -->|否| E[拒绝幂等冲突]:::danger
    C -->|是| D[返回记录结果]:::ok
    F --> G[(历史与产物)]:::store
```

`job_tools` 把每个会改任务状态的操作变成带请求号的不可变账本记录，用来实现幂等重试、证据绑定和所有者请求串行化。`recorded` 只回答已有请求号：工具和参数一致才返回旧结果，否则报幂等冲突；异常中断的操作没有可返回结果，不能悄悄重跑。非查询操作在 job 操作锁内串行，查询可在操作进行中并发读取。==同一个请求号至多产生一次效果。==

| 用法 | 触发与入口 | 输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 幂等重放 | `invoke(..., request_id=...)`、`recorded` | 请求号、工具名、参数；示例 `op-1` 加 `save_candidate` | 已有成功或阻塞结果原样返回；运行中返回 `running` | 同号不同工具或参数报 `IdempotencyConflict` |
| 后台操作 | `background=True`、`job_tools.background` | 工具调用；示例后台 `run_agent` | 立即返回 `running`，结束后写账本；查询可并发 | 非查询操作在后台锁内串行，操作未结束时新变更等待 |
| 证据读取 | `ledger.current`、`of_candidate` | 证据种类、当前绑定；示例 `verification` | 只返回状态为 `ok` 且绑定当前代码的产物 | 旧候选、旧契约或旧环境证据不可用于当前验收 |

`nanolize/job_tools/__init__.py` 中的 `recorded`（节选，注释为讲解补充）：

```python
def recorded(state, name, params, request_id, *, shown="get_operation_status"):
    from .. import execution
    from . import ledger
    op = next((op for op in state.history if operation_id(op) == request_id), None)
    if op is None:
        return None
    if op["tool"] != name or op.get("params") != _plain(dict(params or {})):
        raise execution.IdempotencyConflict(
            "Request id " + request_id + " already names another call (" + op["tool"]
            + " with its own parameters); use a new request id")
    result = op.get("result") or {}
    if op["status"] == "blocked":
        return {"outcome": "blocked", **result}
    if op["status"] == "running":
        return {"outcome": "running", "operation_id": request_id}
    if op["status"] != "ok":
        raise execution.IdempotencyConflict(
            "The operation of request id " + request_id + " ended without a result (" + op["status"]
            + "); use a new request id to call the tool again")
    if any(item["id"] == result.get("stored") for item in op.get("artifacts") or []):
        return ledger.get(state.job_dir, state.history, result["stored"])
    return result
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 每个请求号至多产生一次效果；证据只与它观察的代码、契约、所有者修订和环境绑定。 |
| 必须保持 | 失败或中断的操作没有结果，不能重放；重复请求只返回已记录结果；候选内容相同才允许复用证据。 |
| 防住故障 | 网络重试导致重复提交、把半成品当结果、旧候选证据污染新候选验收。 |
| 迁移条件 | 需要安全重试与审计的 Agent 工具调用。代价：账本与产物增长，需要清理策略。更简单：数据库唯一键加任务表。 |
| 最小契约 | 请求号、工具名、参数、状态、结果、产物摘要必须一起持久化；状态至少区分 `ok`、`running`、`blocked` 与无结果。边界测试：同号同参返回同一结果且不执行第二次；同号异参报冲突；操作异常后同号重试被拒绝。 |

**设计与实践：编排子系统**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 策略决定下一步，工具契约执行并记账，Worker 或所有者调用在操作锁内串行写入，共同保证一次只改一个状态、每步可重放、调度器失效时仍有确定性回退。 |
| 取舍与设计理念 | 用较重的账本和检查点换取可恢复与可审计；作者或检查可以并行，任务状态写入保持单写者。 |
| 子系统迁移 | 条件：多步 Agent 任务需要暂停、恢复与人工接管。代价：实现锁、检查点和请求幂等。更简单：单进程脚本加一次性运行日志。 |
| 最小契约 | 任何状态变更都必须有操作名、请求号、结果与绑定；策略只能返回 `Step`、`Stop` 或 `DONE`。边界测试：控制器返回非法批次时，任务应回退到策略建议并继续，而不是卡死；账本只记录真正执行过的工具。 |

### 隔离实现子系统：空工作区与只读借阅

#### 隔离作者工作区与源码借阅

读图目标：看借阅目录在作者调用中的生命周期，以及候选如何只接收生产文件。

```mermaid
flowchart TD
    accTitle: 作者调用中的借阅与回收
    A([作者调用开始]):::entry --> B[计算能力闭包]:::core
    B --> C[复制只读源码]:::core
    C --> D[[作者写草稿]]:::async
    D --> E[撤回借阅目录]:::core
    E --> F{集成检查}:::core
    F -->|通过| G[仅写入候选]:::ok
    F -->|拒绝| H([返回拒绝原因]):::danger
```

作者工作区只给实现 Agent 契约、知识包、自检脚手架和本次需要的原源码，不含原测试、Git 历史与远端。借阅范围是本次能力、其依赖与祖先；`provide` 复制前再次检查计量清单、测试模块、受保护路径与工具文件，结束后无论成败都 `withdraw`。`integrate` 只把生成的生产文件写进候选，测试路径、受保护路径、carried 文件和工具配置文件会被拒绝或留出。

==作者拿不到原始测试与 Git 历史==；但空工作区与借阅过滤只是文件层边界。`make_workspace` 的边界记录明确 `os_enforced_source_isolation` 为 false，强制进程隔离依赖具体 Runner 与沙箱配置，材料未说明所有 Runner 都具备同等能力。

| 用法 | 触发与入口 | 输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 初始实现 | `seal_contract` 调 `rewrite.make_workspace`，随后 `run_agent` | 计划、契约、知识包；示例 `core` 与 `shared` | 空仓库、`.nanolize-rewrite`、按需只读借阅目录 | 工作区已存在、借阅文件被改动或草稿含测试路径时拒绝 |
| 修复 | `run_agent(role="repair")` | 失败反馈、相关能力、原源码借阅；示例 `original-counting` 失败 | 作者只拿到失败断言相关信息，不拿到测试文件 | 缺少修复上下文时拒绝；集成拒绝则回退草稿并继续 |
| 集成草稿 | `save_candidate` 调 `rewrite.integrate` | 作者草稿、受保护路径、carried 文件；示例新增测试文件 | 仅生成的生产文件进入候选并提交 | 测试、受保护、carried、工具配置文件被拒绝或留出 |

`nanolize/rewrite.py` 中的 `make_workspace`（节选，注释为讲解补充）：

```python
def make_workspace(path, plan):
    from .knowledge import compile_knowledge, write_knowledge_package
    root = Path(path)
    if root.exists():
        raise ValueError("Rewrite authoring workspace already exists without a frozen checkpoint")
    body = contract(plan)
    package = compile_knowledge(plan)
    control = empty_workspace(root)  # 只有自己的 Git 元数据和 .nanolize-rewrite
    write_knowledge_package(package, control / "knowledge")
    (control / "contract.json").write_text(json.dumps(body, indent=2, ensure_ascii=False) + "\n")
    return {"mode": "rewrite", "original_source_lent_read_only": True,
            "original_tests_copied_to_authoring": False, "original_history_copied_to_authoring": False,
            "knowledge_directory": CONTROL + "/knowledge",
            "fresh_agent_context_required": True, "os_enforced_source_isolation": False, "contract_sha256": hashlib.sha256(
                (control / "contract.json").read_bytes()).hexdigest(),
            "limitations": limitations(_told_more(plan))}
```

::warning[空工作区与只读借阅是应用层防火墙，不能单独当作操作系统沙箱]

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 空工作区、按调用借阅、集成白名单三层分离，作者只写实现，不接触验证资产。 |
| 必须保持 | 借阅目录在调用结束后撤回；原测试与历史不进入工作区；候选只接收生产文件。 |
| 防住故障 | 作者读到或改写测试、把新测试混进候选、把 verifier 配置写坏、借阅文件被篡改。 |
| 组件层迁移 | 条件：需要让不同 Agent 独立实现同一契约。代价：作者不能运行原测试，只能依赖契约、self-check 与反馈。更简单：只做路径过滤而不隔离 Runner。最小契约：`make_workspace` 记录无测试、无历史；`provide` 与 `withdraw` 成对；`integrate` 拒绝测试路径。边界测试：草稿新增 `tests/test_new.py`，期望 `GeneratedOutputRejected` 且候选树哈希不变。 |

**设计与实践：隔离实现子系统**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 借阅提供只读源文件，作者区只写草稿，集成只写生产文件；验证器保留测试与冻结输入。 |
| 取舍与设计理念 | 把“读原码”与“读测试”分开：作者可看生产源码避免盲写，但不获得 oracle；代价是借阅生命周期与路径过滤。 |
| 子系统迁移 | 条件：多个实现者按能力范围独立写实现。代价：借阅记录与集成白名单。更简单：只读挂载盘加路径过滤。最小契约：`provide` 与 `withdraw` 成对，`integrate` 拒绝测试路径。边界测试：作者修改借阅文件，期望 `CheckpointInvalid` 且借阅目录已清理。 |

### 验证与交付子系统：冻结判定标准

#### 冻结基线与行为验证器

读图目标：看基线如何从原始工作树生成，并在封存后成为唯一比较器。

```mermaid
flowchart TD
    accTitle: 原始基线到候选比较
    A([原始工作树]):::entry --> B[筛选保留检查]:::core
    B --> C[重复运行并记录]:::core
    C --> D{基线稳定可用}:::core
    D -->|否| E([记录缺口或阻塞]):::warn
    D -->|是| F[(冻结基线)]:::store
    F --> G[封存契约与测试]:::core
    G --> H[[候选对比验证]]:::async
```

验证器在实现开始前运行原版保留检查并保存基线，之后只把候选结果与同一基线比较；原测试、验证输入与运行配置由验证器持有，作者不能改动。基线按策略重复运行以验证稳定性；原版自身重复不一致的检查不是 oracle，即使候选看起来一致也只能留下未验证。==缺失证据与行为回归必须分开处理==：未运行、超时和输入变化保留为缺口，只有可比较的差异才判回归。

```mermaid
flowchart TD
  accTitle: compare_result 如何判定
  N0["compare_result"]
  N1["不稳定、未完整、构建失败、退出码"]
  N2["比较用例与输出摘要"]
  N3["passed"]
  N4["regressed"]
  N5["unverified"]
  N0 -->|"先处理"| N1
  N1 -->|"再比较"| N2
  N2 -->|"返回 passed"| N3
  N2 -->|"返回 regressed"| N4
  N2 -->|"返回 unverified"| N5
```

`compare_result` 的阶梯先处理不稳定、未完整、构建失败和退出码，再比较用例与输出摘要；返回 `passed`、`regressed` 或 `unverified`。

```mermaid
flowchart TD
  accTitle: 判定标准与缺失证据如何处理
  N0["冻结判定标准"]
  N1["允许实现发生"]
  N2["缺失证据"]
  N3["通过"]
  N0 -->|"先冻结后实现"| N1
  N2 -->|"永不等于"| N3
```

::principle[先冻结判定标准，再允许实现发生；缺失证据永远不等于通过]

| 用法 | 触发与入口 | 输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 捕获基线 | `capture_capability_baseline`、`capture_baseline` | 计划、原始工作树、授权检查；示例 `check_core.py` | 基线记录，含检查结果、快照、稳定性与缺口 | 原版检查失败、输出不稳定、输入被改动时标记不可用或缺口；控制器可带缺口封存 |
| 封存契约 | `seal_contract` | 已捕获且与当前计划一致的基线、计划；示例 2 条保留检查 | 冻结测试与输入，建立作者区 | 基线不安全或与当前计划不一致时拒绝，不写检查点 |
| 候选比较 | `compare_behavior`、`compare_result` | 候选结果、冻结基线；示例保留检查 2 条 | `passed`、`regressed` 或 `unverified` | 测试或输入变化、输出不完整、用例未执行时不记通过 |

`nanolize/verification.py` 中的 `compare_result`（节选，略去场景与树路径分支，注释为讲解补充）：

```python
def compare_result(check, previous, current, unstable=frozenset(), flaky=frozenset(), placed=frozenset(), trees=None):
    # 原版自身不稳定的检查不是判定器，只能留下未验证缺口。
    if check["name"] in flaky:
        return "unverified", "flaky_baseline_check"
    if current["status"] == OUTPUT_INCOMPLETE:
        return "unverified", "verification_output_incomplete"
    # 验证器自己的 tripwire 被触发，说明候选的报告不可信。
    if current.get("tripwire") == "tripped":
        return "regressed", "check_report_not_trusted"
    if current["status"] != "passed" or current["exit_code"] != previous["exit_code"]:
        return "regressed", None
    expected, cases = previous.get("case_status"), current.get("case_status")
    if isinstance(expected, dict) and isinstance(cases, dict):
        # 原本通过的每个用例都必须继续通过，输出一致不能抵消用例缺失。
        lost = [cases.get(name) for name, value in expected.items() if value == "passed" and cases.get(name) != "passed"]
        if lost:
            return "regressed", ("baseline_cases_failed" if {"failed", "errors"} & set(lost)
                                 else "baseline_cases_not_executed")
    ran = previous.get("tests_ran"), current.get("tests_ran")
    if type(ran[0]) is int and type(ran[1]) is int and ran[1] < ran[0]:
        return "regressed", "baseline_cases_not_executed"
    # 原版输出自身就不稳定的检查不能充当 oracle。
    if check["compare"] == "output" and check["name"] in unstable:
        return "unverified", "unstable_baseline_output"
    if check["compare"] == "output" and any(
        current.get(stream + "_sha256") != previous.get(stream + "_sha256")
        for stream in ("stdout", "stderr")
    ):
        return "regressed", None
    return "passed", None
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 基线冻结后不可重写；比较器把不稳定、未完整、用例缺失与行为回归分开。 |
| 必须保持 | 基线绑定计划与输入摘要；候选结果绑定代码与契约；未运行与缺失用例永不记为通过。 |
| 防住故障 | 作者改测试、检查读到旧文件、不稳定输出被当成回归、输出一致但用例没跑。 |
| 迁移条件 | 条件：目标仓库有可执行且相对稳定的行为检查。代价：基线捕获与重复运行需要时间。更简单：只比较一个黄金输出脚本。 |
| 最小契约 | 每个检查要有固定 argv、输入指纹、比较方式与基线摘要；比较结果至少三态。边界测试：原检查两次输出不同，期望 `unverified` 而非 `passed`；候选多一个换行且 `compare="output"`，期望 `regressed`。 |

#### 修复决策与安全交付

读图目标：看候选在验证、修复、回退与交付之间的状态变化。

```mermaid
stateDiagram-v2
    accTitle: 候选的验证与修复生命周期
    [*] --> 冻结中
    冻结中 --> 验证中: 封存契约
    验证中 --> 修复中: 可修复失败
    验证中 --> 已接受: 行为通过
    验证中 --> 已恢复: 停止并回退
    修复中 --> 验证中: 全量复验
    修复中 --> 已恢复: 停滞或限额
    已恢复 --> 验证中: 重新验证
    已接受 --> 已交付: 记录并交付
    已恢复 --> 已交付: 复验仍失败
    已交付 --> [*]
```

| 状态 | 进入条件 | 表现与约束 | 可执行动作 |
| --- | --- | --- | --- |
| 冻结中 | 任务开始或恢复，检查点尚未封存 | 只准备基线、测试与契约，不调用作者 | 捕获基线、封存契约；失败停在冻结 |
| 验证中 | 契约封存或候选保存后 | 只比较保留检查；缺失证据不记通过 | 通过、修复、回退 |
| 修复中 | 验证发现可修复失败且预算允许 | 每轮计入尝试；连续 3 轮失败项数不降即停滞 | 全量复验、停止 |
| 已恢复 | 停止或优化破坏行为后 | 不调用作者；恢复 accepted 或 best，必须全量复验 | 重新验证 |
| 已接受 | 行为验收通过 | 不再做纯尺寸优化；尺寸未达显示为未达 | 交付 |
| 已交付 | 报告生成 | 状态为 `succeeded`、`completed_with_gaps` 或 `delivered_with_failures` | 结束；源码推送受发布策略限制 |

修复决策只根据验证证据选择下一步：可修复行为失败进入修复，无法修复或预算不足时停止并回退；它不把缺失证据当成 bug，也不在行为通过后继续为尺寸目标调用作者。修复只针对已分类为可修复的行为失败；未运行、超时或不稳定检查不触发作者调用，只会留下缺口或导致 `inconclusive_checks`。连续 3 轮失败项数不下降即 `repair_stalled`；达到尝试上限、行为修复上限或时间上限时，停止调用作者并回退。

回退不会直接结束：accepted 候选或失败最少的 best 候选会被恢复并重新全量验证。==没有完整比较就不会交付==；仍失败则交付为 `delivered_with_failures`，失败测试只写入所有者私有清单，源码推送被阻止。

| 用法 | 触发与入口 | 输入 | 输出与副作用 | 失败行为 |
| --- | --- | --- | --- | --- |
| 行为修复 | `_repair_decision` 返回 `behavior_repair`，策略调 `run_agent` | 分类后的失败检查、预算、进度；示例 2 个可修复失败 | 作者修复；每轮记录失败项数并更新 best | 连续 3 轮不下降、达到行为修复上限或时间上限时停止 |
| 回退复验 | `restore` 或 `restore_best` | accepted 或 best 候选；示例恢复 `candidate-2` | 不调用作者，恢复后重新全量验证 | 恢复后仍失败则进入带失败交付 |
| 交付 | `deliver`、`acceptance.delivery` | 完整比较、安装、验收报告；示例全部保留检查通过 | `succeeded`、`completed_with_gaps` 或 `delivered_with_failures` | 没有完整比较或冻结输入被改动时拒绝交付 |

`nanolize/execution.py` 中的 `_repair_decision`（函数体节选，注释为讲解补充）：

```python
action = ("restore" if restore else "behavior_repair" if classified["repairable"]
          else "delivery_repair" if policy == "bounded" and delivery_failure and not scope_wiped
          else "performance_repair" if slower and not other_failure and not spent else None)
# 停止后最多恢复一次；恢复不调用作者，只触发重新全量验证。
stop = progress.get("stop_reason") or forced_stop or (None if accepted else
    "repair_stalled" if best and progress.get("stalled_rounds", 0) >= STALL_ROUNDS
    else reason if reason in STOP_REASONS else None)
if stop:
    action = (None if accepted or restoring
              else "restore" if progress.get("accepted") is not None
              else "restore_best" if best and (best["attempt"] != progress.get("verified_attempt")
                                               or report.get("verification_scope") == "targeted")
              else None)
    retry, reason = action is not None, stop
```

**设计与实践**

| 维度 | 结论 |
| --- | --- |
| 核心设计 | 功能优先于压缩；修复只消费已分类失败，停止时恢复最佳候选并重新验证。 |
| 必须保持 | 无证据不修复；连续 3 轮不改善即停；回退不调用作者；带失败交付时列出失败测试且阻止推送。 |
| 防住故障 | 无限修复、越修越差、用缺失证据掩盖失败、为尺寸目标删功能。 |
| 组件层迁移 | 条件：Agent 能提出多轮修复且需要预算控制。代价：每轮重新运行检查。更简单：固定最多两轮人工 review。最小契约：记录 `accepted`、`best`、`stalled_rounds` 与修复次数；停止决定必须可重放。边界测试：连续 3 轮失败项数不变，期望 `repair_stalled`，不再调用作者，恢复 best 后全量验证。 |
| 子系统层迁移 | 条件：验收同时看行为、安装与可选性能。代价：多类证据与状态映射。更简单：只保留行为检查，安装与性能人工确认。最小契约：交付状态只由验收报告映射；预算未达与行为失败分开。边界测试：全部保留检查通过但 token 目标未达，期望 `succeeded` 且 `budget_status=unmet`，不触发仅尺寸优化。 |

**设计与实践：验证与交付子系统**

| 维度 | 结论 |
| --- | --- |
| 分工与共同保证 | 基线冻结提供唯一比较器，验证器只读候选与冻结输入，修复决策只消费证据，交付状态由验收报告映射；共同保证完整证据才参与验收。 |
| 取舍与设计理念 | 用重复运行、多次作者调用和长任务状态换取可信交付；行为通过后停止纯尺寸优化，避免“越改越小、越改越错”。 |
| 子系统迁移 | 条件：交付必须区分行为失败、证据缺失与预算未达。代价：需要保存基线、输入指纹和每轮结果。更简单：CI 单次跑测试，但必须自己保存基线并区分失败与未验证。 |
| 最小契约 | 基线绑定计划与输入；候选结果绑定代码、契约与环境；交付只在完整比较后发生。边界测试：flaky 输出返回 `unverified`；3 轮失败不降触发 `repair_stalled`；尺寸未达仍可交付。 |

## 深入接口与实现

### 工具、策略与状态的类型边界

读图目标：看策略、工具契约与任务状态之间的类型依赖和运行时边界。

```mermaid
classDiagram
    accTitle: 策略与工具契约的类型关系
    class ExecutionController {
        -_config: dict
        -_plan: dict
        +submit(selection, idempotency_key)
        +status(job_id)
        +resume(job_id)
        +cancel(job_id)
    }
    class job_runner {
        <<module>>
        +run(config)
        +_advance(config, hold)
    }
    class job_tools {
        <<module>>
        +invoke(config, name, params)
        +recorded(state, name, params, request_id)
    }
    class Tool {
        +name: str
        +stage: str
        +params: dict
        +requires: Callable
        +effects: tuple
    }
    class Context {
        +config: dict
        +state: JobState
        +caller: str
        +operation: str
    }
    class JobState {
        +config: dict
        +checkpoint: dict
        +progress: dict
        +history: tuple
    }
    class Step {
        +tool: str
        +params: dict
        +caller: str
        +background: bool
    }
    class controller {
        <<module>>
        +next_step(state)
    }
    ExecutionController ..> job_runner : 启动 worker
    job_runner ..> controller : 选择步骤
    controller ..> Step : 返回
    controller ..> JobState : 读取
    job_runner ..> job_tools : 按名调用
    job_tools --> Tool : 注册表
    Tool ..> Context : fn 参数
    Context ..> JobState : 读取
```

类图中的 `<<module>>` 是模块而非类；`Tool`、`Context`、`JobState`、`Step`、`Stop` 是 dataclass，`ExecutionController` 是实际类。模块映射：`job_runner` 对应 `job_runner.py`，`controller` 对应 `strategies/controller.py`。

`Tool.fn` 接收 `Context`，`Context` 组合 `JobState`，策略模块读取 `JobState` 并返回 `Step`、`Stop` 或 `DONE`；`job_runner` 按 `Step.tool` 查注册表并调用 `job_tools.invoke`。这使“选什么”和“怎么执行”在类型上分离。

| 约束 | 保证方式 | 源码位置 |
| --- | --- | --- |
| 策略只返回下一步，不直接改状态 | 返回类型是 `Step`、`Stop` 或 `DONE`；`Stop` 携带可恢复错误 | `nanolize/strategies/__init__.py` |
| 工具参数形状 | `Tool.params` 保存 JSON Schema，`invoke` 运行时校验，不靠 Python 注解 | `nanolize/job_tools/__init__.py` |
| 工具能否执行 | `Tool.requires` 是运行时谓词；不满足时返回 `blocked` | `Tool.requires`、`job_tools._blocked` |
| 并发写保护 | job 操作锁串行化写操作，类型系统不保证 | `job_tools.invoke`、`job_tools.background.lock` |
| 证据是否有效 | 运行时比较绑定字段与内容摘要 | `ledger.binding`、`ledger.current` |
| 作者输出能否进入候选 | `rewrite.integrate` 运行时检查路径、测试、受保护文件与符号链接 | `nanolize/rewrite.py` |

`nanolize/job_tools/__init__.py` 中的 `Tool` 与 `Context`（节选，注释为讲解补充）：

```python
@dataclass(frozen=True)
class Tool:
    name: str
    stage: str
    summary: str
    fn: Callable
    params: dict  # JSON Schema；类型注解只是文档，参数形状由运行时校验
    requires: Callable | None  # state -> 不能执行的原因，或 None
    effects: tuple
    neutral: bool = False
    available: Callable | None = None
    waived: Callable | None = None

@dataclass
class Context:
    config: dict
    state: JobState
    caller: str
    saved: list = field(default_factory=list)
    operation: str | None = None
    settled: dict | None = None
```

## 核心运行链路

沿用 Word-count 选择：保留 `core` 与 `shared`，排除 `report`。下面三条链路分别追踪提交冻结、实现验证、修复失败后的回退。

### 链路一：提交与冻结

读图目标：看一次选择如何变成 job，并在 Worker 中建立原始与候选工作树。

```mermaid
sequenceDiagram
    accTitle: 提交选择后如何冻结原始行为
    participant H as 宿主 Agent
    participant C as 执行控制器
    participant J as 任务状态与账本
    participant W as Worker
    participant F as 冻结流程
    H->>C: 提交能力选择
    C->>C: 校验清单哈希与闭包
    C->>J: 写入任务配置与幂等键
    C-->>H: 返回 job 标识与分支
    C->>W: 启动后台 worker
    W->>J: 读取检查点
    W->>F: 创建原始与候选工作树
    F->>F: 运行保留检查并捕获基线
    F->>J: 封存计划与基线
    W->>W: 进入实现阶段
```

`submit` 先校验操作契约、`manifest_sha256` 与幂等键，再创建 job 与分支；Worker 才取得执行锁。`create_workspace` 建原始与候选工作树，`capture_baseline` 运行保留检查。不安全的基线或与当前计划不一致的基线会被拒绝封存；覆盖缺口则记录为观察，允许控制器带缺口继续。

`nanolize/job_tools/freeze.py` 中的 `create_workspace`（separate 布局分支节选，注释为讲解补充）：

```python
def create_workspace(ctx):
    config, job_dir = ctx.config, ctx.job_dir
    worktree = job_dir / "worktree"
    original, root = job_dir / ORIGINAL, Path(config["root"])
    ex._original(config)
    if worktree.exists() or original.exists():
        raise ValueError("An incomplete preparation has no resumable checkpoint")
    ex._event(job_dir, "preparing", "Creating isolated original and candidate worktrees.")
    # controller 使用 separate 布局：原始固定在一个 worktree，候选在 job 分支的另一个 worktree。
    ex._git(root, "worktree", "add", "--quiet", "--detach", str(original), config["base_commit"])
    ex._git(root, "worktree", "add", "--quiet", "-b", config["branch"], str(worktree), config["base_commit"])
    original = ex._project_path(config, original)
    plan = ex._replan(config, original, config["manifest"])
    if plan["size_measurement"] != config["size_measurement"]:
        raise ex.SourceVersionChanged("The reviewed source and configuration token inventory changed")
    if plan["manifest_sha256"] != config["selection"]["manifest_sha256"]:
        raise RuntimeError("The plan no longer matches the reviewed manifest")
    readiness = _readiness(config, original, plan)
    ex._save(job_dir / "plan.json", plan)
    ex._save(job_dir / "execution-readiness.json", readiness)
    progress = ex._progress(config)
    ledger.set_head(progress, original=_sealed(original))
    _seal(ctx, progress)  # 第一个检查点：此后恢复不再重做工作树创建
```

### 链路二：实现与验证

读图目标：看作者调用如何借阅原源码、写回草稿，再交给独立验证器。

```mermaid
sequenceDiagram
    accTitle: 作者实现与独立验证如何交接
    participant S as 策略
    participant T as 工具契约
    participant A as 作者工作区
    participant R as 源码借阅目录
    participant P as Runner
    participant V as 冻结验证器
    S->>T: 选择 run_agent
    T->>A: 写入本次反馈
    T->>R: 借出只读源码
    T->>P: 启动 Runner 会话
    P->>A: 写草稿文件
    P-->>T: 结束并返回状态
    T->>R: 撤回借阅
    S->>T: 选择 save_candidate
    T->>A: 集成草稿并拒绝测试
    S->>T: 选择 compare_behavior
    T->>V: 运行保留检查
    V-->>T: 返回比较结果
```

`run_agent` 先借出源码再启动 Runner，结束后在 `finally` 中撤回；草稿由 `save_candidate` 集成并提交，然后验证器在冻结测试与输入上运行保留检查。调用返回的是证据，不是模型的自评。

`nanolize/execution.py` 中的 `_run_runner`（节选，略去参数准备与错误事件记录，注释为讲解补充）：

```python
def _run_runner(config, deadline, *, authoring=None, log_path=None, mode=None, session=False):
    # 借阅只存在于这次作者调用期间，不进入候选。
    reference = source_reference.provide(config, authoring, mode=mode, session=session)
    from . import assertion_feedback
    assertion_feedback.record(config, authoring)
    offset, started, code = log_path.stat().st_size if log_path.is_file() else 0, time.monotonic(), None
    try:
        code = _run_author(config, deadline, authoring, log_path, paths, prompt, protected_inputs, argv)
        return code
    finally:
        try:
            _record_usage(config, authoring, _runner_usage(log_path, offset), time.monotonic() - started, code)
        except OSError:
            # 用量写不进去不应掩盖作者调用本身的结果。
            pass
        finally:
            unchanged = source_reference.withdraw(authoring, reference)
            _close_reference(config, authoring, reference, log_path, offset)
        # 借出的只读文件被作者改动时，这次调用不能成为候选证据。
        if not unchanged and sys.exc_info()[0] is None:
            raise CheckpointInvalid("Rewrite runner changed the read-only original files it was given to read")
```

### 链路三：修复停止与回退

读图目标：看修复连续无改善或达到限额后，谁负责停止、恢复与交付。

```mermaid
sequenceDiagram
    accTitle: 修复停止后如何恢复与交付
    participant S as 策略
    participant D as 修复与交付
    participant T as 工具契约
    participant V as 冻结验证器
    participant J as 任务状态与账本
    participant O as 所有者
    S->>D: 选择评估验收
    D-->>S: 返回修复或停止决定
    Note over S,T: 连续 3 轮不降或达到限额
    S->>T: restore_best
    T->>V: 重新全量验证
    V-->>T: 返回比较结果
    S->>T: deliver
    T->>J: 保存报告与失败清单
    O->>J: 读取私有失败清单
```

修复决策只消费分类后的报告；当连续 3 轮失败项数不降或达到限额，策略执行 `restore_best` 或恢复已接受候选，不再调用作者。两条停止路径都会先恢复最佳候选并重新全量验证，再进入交付或记录停止；仍失败则带失败交付并列出所有者可见的失败测试。

`nanolize/execution.py` 中的 `_round_progress`（节选，注释为讲解补充）：

```python
def _round_progress(progress, failures, scope):
    # 一轮的失败项数按检查聚合；定向筛选只给下界，不能单独成为 best。
    observed = {}
    for failure in failures:
        name = failure["check"] or ""
        observed[name] = observed.get(name, 0) + _failure_count([failure])
    count, record = sum(observed.values()), progress.get("check_failures")
    repaired = True
    if scope is None:
        progress["check_failures"] = observed
    elif record is not None:
        repaired = any(observed.get(name, 0) < items for name, items in record.items() if not name or name in scope)
        progress["check_failures"] = {**{name: items for name, items in record.items() if name and name not in scope},
                                      **observed}
    best, screen = progress.get("best_failures"), progress.get("best_screen")
    if scope is not None:
        if all(value is None or count < value for value in (best, screen)):
            progress["best_screen"] = count
            if repaired:
                progress["stalled_rounds"] = 0
                return False
    elif best is None or count < best:
        progress.update(best_failures=count, best_screen=None, stalled_rounds=0)
        return True
    progress["stalled_rounds"] = progress.get("stalled_rounds", 0) + 1
    return False
```

## 关键机制与设计取舍

### 机制：作用域闭包与检查分区

读图目标：看同一个保留选择如何决定哪些检查继续充当验收标准。

```mermaid
flowchart TD
    accTitle: 检查按保留范围分区
    A([保留能力集合]):::entry --> B{检查声明范围}:::core
    B -->|全在保留| C[进入保留组]:::ok
    B -->|全被移除| D[进入退役组]:::store
    B -->|跨边界| E[进入待适配组]:::warn
    C --> F[(参与验收)]:::store
    D --> G[不运行不计通过]:::danger
    E --> H[适配或阻止提交]:::danger
```

保留集合决定检查的去向：全在保留范围才可进入验收，全被移除就退役，跨范围必须显式适配。无能力声明的全局检查始终保留；计数检查单独分组，不混入行为验收。

`nanolize/capabilities.py` 中的 `classify_checks`（节选，注释为讲解补充）：

```python
def classify_checks(checks, kept):
    from .recovered_tests import is_recovered_check

    kept = set(kept)
    result = {"retained": [], "retired": [], "needs_adaptation": []}
    for check in checks:
        caps = set(check["capabilities"])
        group = (
            "retained"
            if not caps or caps <= kept
            else "retired"
            if caps.isdisjoint(kept) or is_recovered_check(check)
            else "needs_adaptation"
        )
        # 计数检查只在保留组中另开一类，不充当某个能力的行为义务。
        if group == "retained" and check.get("count") is True:
            group = COUNT
        result.setdefault(group, []).append(check)
    return result
```

关键取舍是把选择与预算分开：`kept` 与 `removed` 只由依赖和用户选择决定，`retain_percent` 只写进 `source_budget`。==50% 目标再低也不能删掉保留能力。== 这样验证义务不会随预算漂移。

### 机制：只读源码借阅边界

读图目标：看哪些原始文件可能被借给作者，以及借阅在何时结束。

```mermaid
flowchart TD
    accTitle: 可借源文件的四道过滤
    A([原始文件]):::entry --> B{在计量清单}:::core
    B -->|否| X[不借出]:::danger
    B -->|是| C{测试模块}:::core
    C -->|是| X
    C -->|否| D{受保护路径}:::core
    D -->|是| X
    D -->|否| E{工具读取或执行}:::core
    E -->|是| X
    E -->|否| F[复制只读借阅]:::ok
    F --> G([调用结束撤回]):::store
```

`source_reference.describe` 与 `lendable` 把可借文件限定在大小计量清单内；测试、受保护路径、被其他工具执行或读取的文件一律不借。借阅范围只覆盖本次能力、其依赖与祖先，单次最多 400 个文件与 32 MB。

`nanolize/source_reference.py` 中的 `scope` 与 `lendable`（节选，注释为讲解补充）：

```python
def scope(plan, capabilities=None):
    kept = _kept(plan)
    if capabilities is None:
        return {"capabilities": sorted(kept), "dependencies": [], "ancestors": []}
    own = sorted(set(capabilities) & set(kept))
    needed = dependencies(plan, own)
    return {"capabilities": own, "dependencies": needed,
            "ancestors": [name for name in ancestors(plan, own + needed) if name not in needed]}

def lendable(path, counted, withheld):
    from .rewrite import acted_on
    # 计量清单之外、测试或受保护路径、会被其他工具执行或读取的文件都不借。
    return _inside(path) and path in counted and path not in withheld and not acted_on(path)
```

借阅目录在每次作者调用开始时建立，结束于 `finally` 中的 `withdraw`；作者若改动借阅文件，调用会以 `CheckpointInvalid` 失败。这个边界保护的是“读什么”，进程级隔离仍由具体 Runner 与沙箱决定。

### 机制：证据绑定、幂等与失败边界

读图目标：看旧验证证据何时还能用于当前候选，何时必须重新运行检查。

```mermaid
flowchart TD
    accTitle: 旧证据何时仍然有效
    A([已有验证证据]):::entry --> B{绑定完全一致}:::core
    B -->|是| E[可复用]:::ok
    B -->|否| C{仅内容相同}:::core
    C -->|是| E
    C -->|否| D[证据过期]:::danger
    D --> F[重新运行检查]:::core
    E --> G[(用于验收)]:::store
    F --> G
```

证据只来自返回成功的操作；==旧证据只对同一代码、契约与环境有效==。恢复成同一份文件的候选可以复用证据；部分筛选或计时运行不能替代完整检查，失败或中断操作留下的产物也不会成为当前证据。

`nanolize/job_tools/ledger.py` 中的 `same_code` 与 `current`（节选，注释为讲解补充）：

```python
def same_code(observed, now):
    if observed == now:
        return True
    # 只有候选身份可以不同；内容摘要必须已知且相同，其他绑定字段必须完全一致。
    if not observed or not now or observed.get("content_sha256") in (None, "") \
            or observed.get("content_sha256") != now.get("content_sha256"):
        return False
    return ({key: value for key, value in observed.items() if key not in IDENTITY}
            == {key: value for key, value in now.items() if key not in IDENTITY})

def current(state, kind):
    if not enabled(state.config):
        return latest(state, kind)
    return _of_code(state, kind, binding(state))
```

```mermaid
flowchart TD
  accTitle: 请求号如何约束重放与中断恢复
  N0["请求号"]
  N1["同号同参"]
  N2["返回记录结果"]
  N3["同号异参"]
  N4["报冲突"]
  N5["中断后没有结果"]
  N6["换新号"]
  N7["证据绑定"]
  N0 -->|"同号同参"| N1
  N1 -->|"返回记录结果"| N2
  N0 -->|"同号异参"| N3
  N3 -->|"直接报冲突"| N4
  N0 -->|"执行中断"| N5
  N5 -->|"必须换新号"| N6
  N7 -->|"不能互相替代"| N0
```

请求号让同一调用最多执行一次：同号同参返回记录结果，同号异参直接报冲突。由于非查询操作在 job 操作锁内串行，竞态边界收敛为“同一时刻只有一个写入者”；中断后没有结果的请求必须换新号，不能悄悄重跑。证据绑定决定能否复用，请求号只决定能否重放，两者不能互相替代。

## 实践建议与设计启示

### 接入与最小可运行路径

读图目标：看从仓库到可验证重写的最短路径，以及每一步需要哪些文件或检查。

```mermaid
flowchart TD
    accTitle: 从仓库到可验证重写的最小接入
    A([干净 Git 检出]):::entry --> B[编写能力清单]:::core
    B --> C[生成计划并核对范围]:::core
    C --> D[[运行前提检查]]:::async
    D --> E[[冻结原始基线]]:::core
    E --> F[提交授权任务]:::core
    F --> G[(结果分支与报告)]:::store
```

先确认目标仓库是干净 Git 检出、保留能力都有可执行检查，再生成计划。`doctor` 只检查显式前提，不导入目标模块、不安装包、不提交任务；基线冻结和任务提交会执行目标检查，需要 `--allow-execution`。

```bash
# 0. 独立环境安装 CLI；插件让宿主 Agent 直接调用同一 MCP 服务
uv tool install --python 3.12 git+https://github.com/NVlabs/nanolize.git
claude plugin marketplace add https://github.com/NVlabs/nanolize.git && claude plugin install nanolize@nanolize

# 1. 只读规划：core 及其依赖被选中，50 只是软目标
nanolize plan /path/to/repo --capabilities capabilities.json \
  --scope core --retain 50 --output plan.json --json

# 2. 检查显式前提，不执行目标项目
nanolize doctor /path/to/repo --capabilities capabilities.json --json

# 3. 启动本机审阅；没有页面时用 unattended 并读取 submit_code
nanolize review /path/to/repo --capabilities capabilities.json \
  --state-root /path/to/private-state --unattended \
  --allow-execution --json

# 4. 用上一步回执里的 review_id 与 submit_code 提交
nanolize review-submit REVIEW_ID --state-root /path/to/private-state \
  --submit-code CODE --allow-execution --json
```

`review-submit` 会启动模型会话与检查，属于付费执行；先用 `plan` 与 `doctor` 核对范围与前提。

| 文件或目录 | 主要写入者 | 用途 |
| --- | --- | --- |
| `capabilities.json` | 宿主 Agent 或人工 | 能力图、文件归属、依赖与保留检查 |
| `plan.json` | 规划器 / Worker | 固定选择、检查分区与 `source_budget` |
| `state-root/keys/` | 控制器 | schema-3 选择与幂等键登记，防止重复提交 |
| `job_dir/operations.jsonl` 与 `artifacts/` | 工具契约 | 操作记录与不可变证据产物 |
| `job_dir/checkpoint.json` 与 `checkpoints/` | Worker | 封存 progress、候选树与产物哈希 |
| `job_dir/worktree/` 与 `original-worktree/` | 冻结流程 | 候选与原始各自隔离的 Git 工作树 |
| `job_dir/authoring/` | 冻结流程 / 作者 | 空作者区、契约、知识包与调用期借阅目录 |
| `job_dir/unresolved-failures.json` | 交付流程 | 带失败交付时的私有失败测试清单 |

清单节选并压缩自 `docs/examples/capability_project/capabilities.json`；JSON 不支持注释，字段含义见下表：

```json
{
  "schema_version": 1,
  "name": "Word-count capability example",
  "goal": "Keep word counting and shared normalization; allow optional Markdown output to retire.",
  "capabilities": [
    {"id": "app", "label": "Text analysis", "required": true, "paths": [], "depends_on": []},
    {"id": "core", "label": "Word counting", "parent": "app", "required": true, "paths": ["core.py"], "depends_on": ["shared"]},
    {"id": "shared", "label": "Shared normalization", "parent": "app", "paths": ["shared.py"], "depends_on": []},
    {"id": "report", "label": "Markdown reporting", "parent": "app", "paths": ["report.py"], "depends_on": ["shared"]}
  ],
  "checks": [
    {"name": "original-counting", "argv": ["python", "-B", "tests/check_core.py"], "capabilities": ["core"], "role": "original", "compare": "exit", "inputs": ["tests/check_core.py"], "timeout": 20},
    {"name": "original-normalization", "argv": ["python", "-B", "tests/check_shared.py"], "capabilities": ["shared"], "role": "original", "compare": "exit", "inputs": ["tests/check_shared.py"], "timeout": 20}
  ]
}
```

| 字段 | 作用 |
| --- | --- |
| `capabilities[].paths` | 把原始文件归属到能力；未映射文件按 `unowned` 保留，不参与移除 |
| `capabilities[].depends_on` | 决定保留闭包与移除级联 |
| `checks[].capabilities` | 决定检查进入保留、退役还是待适配组 |
| `checks[].compare` | 选择退出码或输出摘要比较；输出检查要求更严格 |
| `retain_percent` | 计划中的软目标，不参与能力选择 |

### 运行边界与部署形态

读图目标：看控制器、Worker、私有状态与检查执行器分别部署在哪里。

```mermaid
flowchart TD
    accTitle: 进程与存储的部署边界
    subgraph sgHost[控制机或登录节点]
        A[CLI 与 MCP 服务]:::entry
        B[Review 服务]:::core
        C[Worker 与控制器]:::async
        S[(私有状态目录)]:::store
        G[(仓库与工作树)]:::store
    end
    subgraph sgNode[本机或计算节点]
        E[检查执行器]:::core
    end
    R[模型 Runner 服务]:::external

    A --> B
    B --> C
    C --> S
    C --> G
    C --> R
    C --> E
    S -.共享文件系统.-> E
```

Worker 可运行在本机或 Slurm，但必须能访问同一批工作树与共享状态目录；`state-root` 与 Git 目录都依赖文件锁，放在不支持锁的网络盘上会启动失败。检查可在本机或计算节点执行，模型 Runner 通过独立进程或服务调用。

`docs/reliable-workflows.md` 的 Slurm owner 配置示例；JSON 不支持注释，字段由下方说明：

```json
{
  "kind": "slurm",
  "shared_root": "/shared",
  "partition": "cpu",
  "account": "my-project",
  "cpus": 4,
  "memory_mb": 8192,
  "gpus": 0,
  "time_minutes": 120,
  "nodes": 1,
  "python": "/shared/nanolize-env/bin/python"
}
```

`shared_root` 让 Worker、检查与状态落在共享盘；`partition`、`account` 与资源字段决定作业提交到哪个队列。该后端仍运行同一个 Worker 和验证器，不另实现一套判分逻辑。

### 选型决策

读图目标：先确认有可执行检查，再按是否需要自适应调度选择策略。

```mermaid
flowchart TD
    accTitle: 先检查前提再选择调度策略
    A([准备启动重写]):::entry --> B{有可执行保留检查}:::core
    B -->|否| C[补检查或缩小范围]:::warn
    B -->|是| D{需要自适应调度}:::core
    D -->|否| F[fixed 固定管线]:::ok
    D -->|是| E{控制器已配置}:::core
    E -->|否| F
    E -->|是| G[控制器策略]:::ok
    G --> H[(共用工具与验证)]:::store
    F --> H
```

没有可执行保留检查时，任务无法建立行为验收，应先补检查或减小范围。需要自适应选步骤且配置了 controller runner 时选 `controller`；否则选 `fixed`，用确定性顺序调用同一套工具。

```bash
# 默认 controller：由无源码上下文的选择器分批调用工具
nanolize review /path/to/repo --capabilities capabilities.json \
  --state-root /path/to/private-state --strategy controller --allow-execution

# 固定管线：步骤顺序确定，仍使用同一份工具契约与冻结验证
nanolize review /path/to/repo --capabilities capabilities.json \
  --state-root /path/to/private-state --strategy fixed --allow-execution
```

### 排障决策

读图目标：按可观察症状定位下一步检查，而不是直接重跑整条任务。

```mermaid
flowchart TD
    accTitle: 运行异常的症状与下一步检查
    A([任务异常]):::entry --> B{可观察症状}:::core
    B -->|长期排队| C[查执行锁持有者]:::warn
    B -->|暂停等待| D[查暂停原因与授权]:::warn
    B -->|交付有失败| E[读私有失败清单]:::warn
    B -->|检查未知| F[跑诊断与复验基线]:::warn
    C --> G[释放占用后恢复]:::ok
    D --> G
    E --> H[修复检查或重跑]:::ok
    F --> H
```

长期排队先看 `job-status` 的事件和仓库执行锁持有者；暂停等待查 `pause` 原因与所有者授权。已交付仍失败时读 job 目录的 `unresolved-failures.json`；检查未知则用 `doctor` 复核前提，再决定补环境、改范围或复验基线。

```bash
nanolize job-status REVIEW_ID JOB_ID --state-root /path/to/private-state --json
nanolize doctor /path/to/repo --capabilities capabilities.json --json
nanolize review-status REVIEW_ID --state-root /path/to/private-state --json
```

### 迁移对照表

| 原项目约束 | 可保留原则 | 换到新场景要调整 | 验证方法 |
| --- | --- | --- | --- |
| 功能范围不能随 token 目标变化 | 选择与预算分开，先做依赖闭包 | 清单可改为用户故事、路由或服务边界，但仍要显式依赖 | 同一选择在 30% 与 80% 目标下生成相同 `kept/removed` |
| 原测试不能交给实现者 | 空工作区、按需只读借阅、独立验证 | 没有原测试时用冻结输入、黄金输出或契约测试替代 | 作者区不含 `tests/`；草稿新增测试路径被拒 |
| 修复需要可审计 | 单写者账本、请求幂等、证据绑定 | 多租户或多仓库要换分布式锁与持久队列 | 重复请求只执行一次；旧候选证据不参与新候选验收 |
| 验收与交付解耦 | 行为通过优先，预算未达单独报告 | 交付目标改成 PR、制品或部署时保留状态映射 | 全检查通过但预算未达仍 `succeeded` 且 `budget_status=unmet` |
| 失败与缺口分离 | 未运行、不稳定、超时都保持缺口 | 新项目先建立最小稳定基线，再扩大检查 | flaky 输出返回 `unverified`；3 轮不改善触发 `repair_stalled` |

### 可以简化到什么程度

一次性离线重构可用单 Agent、Git worktree 加人工 review；小型仓库可按目录清单代替能力图，但仍应保留冻结测试。没有可靠测试时，更合适的是生成候选方案再人工验收；单机运行可省去 Slurm，但状态目录仍需文件锁与持久化。

| 最小模块 | 必要状态 | 核心函数或方法 | 可以先省略 |
| --- | --- | --- | --- |
| 计划器 | 清单、快照、`kept/removed`、检查分组 | `_closure`、`_removal`、`classify_checks` | 知识包、交互式图、范围审计 |
| 账本 | 操作、请求号、绑定、产物摘要 | `recorded`、`invoke`、`current` | 后台任务、并行作者 |
| 作者区 | 契约、知识包、借阅清单 | `make_workspace`、`provide`、`withdraw`、`integrate` | 自检脚手架、集群 Runner |
| 验证器 | 基线、用例状态、输出摘要 | `capture_capability_baseline`、`compare_result` | 测试设计、差分测试、性能验收 |
| 修复器 | `accepted`、`best`、`stalled_rounds`、修复次数 | `_repair_decision`、`_round_progress` | 优化尝试、并行分支 |

```mermaid
flowchart TD
  accTitle: 实现顺序如何安排
  N0["实现顺序"]
  N1["计划器"]
  N2["验证器"]
  N3["稳定基线"]
  N4["三态比较"]
  N5["作者区与修复器"]
  N6["账本"]
  N7["不可变账本与检查点"]
  N0 -->|"先做"| N1
  N0 -->|"先做"| N2
  N1 -->|"先于作者区与修复器"| N5
  N2 -->|"先于作者区与修复器"| N5
  N3 -->|"缺失会放大噪声"| N5
  N4 -->|"缺失会放大噪声"| N5
  N0 -->|"先用 SQLite 表模拟"| N6
  N6 -->|"需崩溃恢复时升级"| N7
```

实现顺序建议是先做计划器与验证器：没有稳定基线和三态比较，作者区与修复器都只会放大噪声；账本可以先用一个 SQLite 表模拟，等需要崩溃恢复时再升级成不可变账本与检查点。

### 已知边界

- 本文只覆盖 Python 核心、固定与控制器策略、作者隔离、基线与修复链路；`product=video`、Code2Video harness、并行 `pair`、差分测试与性能验收未展开。
- 论文中的缩减比例是特定仓库与检查集合的结果，不是任意仓库的保证；有限检查通过也不等于完整语义等价。
- `make_workspace` 明确记录 `os_enforced_source_isolation` 为 false；具体 Runner 的进程隔离强度材料未说明，不能把空工作区当作沙箱。
- 本文未运行完整任务，也未验证具体 Runner 的权限配置；“验证器通过”只表示源码列出的检查阶梯在该环境下通过。

## 参考来源

### 相关高星 GitHub 仓库

- [colbymchenry/codegraph](https://github.com/colbymchenry/codegraph)：nanolize 用它构建仓库结构索引，适合对照“代码关系图如何服务于能力绑定与范围选择”。
- [morluto/rea](https://github.com/morluto/rea)：nanolize 的插件与工具结构受其启发，适合对照多 Agent 工具如何以证据为中心组织。

### 相关深度文章与官方资料

- [Nanolize Code with Agents](https://arxiv.org/abs/2612.10354)：论文给出角色分工、冻结检查与跨仓库结果，帮助理解这套管线的问题背景与实验范围。
- [git-worktree Documentation](https://git-scm.com/docs/git-worktree)：解释隔离工作树与共享对象库、独立 HEAD 和 index 的边界，对应 nanolize 的原始与候选工作树设计。
