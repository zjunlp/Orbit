# Orbit 评测核心重构：审计结论与总体计划

**分支 `refactor/evaluation-core` · 起点 `3905c4ff` · 2026-12-13。** 本文是这次重构的总计划和进度入口，
记录审计结论、模块处置、关键决策、验证基线、分阶段计划及验收条件。现行契约以 [design.md](design.md) 为准，
长期目标见 [architecture.md](architecture.md)，资源调度专项见 [scheduling.md](scheduling.md)。
每个阶段的过程与验证记录在 [任务记录](tasks/20261213-evaluation-core-refactor.md)。

**新对话如何继续。** 从[阶段 D](#phase-d) 和[当前能力](status.md)选择下一个未验证项，用 Git 和对应任务记录核对基线。
重构已合并至 `main`（`605c1297`），TS Harbor 运行时已退役（`6792101f`）。§8 保留重构时的进度。

## 1. 审计结论

**总体判断。** Orbit 的核心骨架经过真实使用检验，值得保留：单写者 daemon、单一 Run 生命周期（确认清理后才释放租约）、
资源账本、独立的 `TrialMachine`、`tasks / solve / verify / score` 适配器协议、报告修订、按 `requestId` 的提交幂等，
以及 `scripts/boundaries.ts` 强制的单向依赖。约 9.7 万行 TypeScript、1500 个测试，仓内没有孤立源文件，
也没有第二套状态机。因此不做推倒重写。问题集中在少数几个位置，按严重程度排列如下。

| # | 问题 | 证据 | 影响 | 处理 |
| --- | --- | --- | --- | --- |
| 1 | Orbit 自研的 Harbor 执行语义与官方实现并行演化 | `bench/harbor.ts` 1032 行、`bench/compose.ts` 625 行，加上 `runs/phases.ts` 的 after/hooks 与 `runs/services.ts`，复刻了 Harbor 的 verifier 模式、产物搬运、Compose 子集和网络策略。未实现的设置只能标为 unsupported（如多步任务、healthcheck、MCP、skills） | 每次上游变化都需要手工跟进，覆盖面受限，对齐靠人工核对 | 已切换至官方 Trial，移除 TS 执行路径（§5.1） |
| 2 | 进程 Run 的 docker shim 不认识 `docker compose` | `runs/shim.ts` 只改写 `run/create/network create/volume create`。Compose 通过 Engine API 建容器，标签和 GPU 映射都会丢失 | 原生 runner 用 Compose 时，Orbit 无法停止、测量和清理这些资源，GPU 租约形同虚设。这也是官方 Harbor 无法受控运行的根因 | **已修复**（`runs/shim-compose.ts`） |
| 3 | 通用 Harbor 适配器里写死了具体 Benchmark | `harbor.ts` 按 `embodied-first-exam/`、`metaworldplus-`、`textarena/` 分支，EFE 身份由 `domain=embodied` 标签推断 | 违反“benchmark 专有行为放在 adapter 内”的规则，新增同类适配要改通用核心 | **已修复**：`bench/harbor/extensions.ts` 按 Harbor 组织名挂接 |
| 4 | “谁执行验证”和“是否独立环境”没有显式记录 | 只能从 `solve.spec.after` 是否存在推断 | 无法表达上游 runner 内部验证，报告也无法说明裁判身份 | **已修复**：`TrialVerification {by, environment}` 写入每个新 Trial |
| 5 | 被测版本身份不完整 | `bench/revision.ts` 的 basis 不含 Agent 定义内容（命令模板、安装、环境），候选摘要不含挂载内容 | 同名 CLI 改了模板或同路径依赖被替换，版本号不变 | **已实现**：`MethodRevision.identity`，不改写既有 `revision`（§4.3） |
| 6 | 证据未按报告修订锁定 | 报告条目已记录 `solveRunId/verifyRunId`，但轨迹导出和 SDK 文件列表取当前 Trial，`writeReport` 失败只记日志 | 旧报告可能与新文件拼接，报告写入失败时 SDK 可能读到旧修订 | **已实现**：导出 `--report`、SDK 一致性校验、待发布重试（§4.4） |
| 7 | 提交路径职责过于集中 | `BenchService.createSubmission` 约 250 行，混合方法检查、Policy 绑定、计划校验、版本解析和持久化 | 新增被测对象类型或校验规则时容易互相影响 | **已实现**：`bench/planning.ts` |
| 8 | 调度循环混合策略和准入 | `RunService.schedule` 同时负责排序、主机保护、容量保护、远端放置和租约事务 | 主线 B 无法局部替换策略 | 主线 B P0/P1：抽出纯函数策略，RunService 只保留事务（§5.3） |
| 9 | 少量历史残留 | `contracts/metrics.ts` 中属于已退役 Gate 的 `alphaAt / nonInferior / mcnemarExact`；`contracts/bench.ts` 中 `METHOD_AGENTS`、`SPECIAL_METHOD_AGENTS`（硬编码 codex/claude-code，重复）；`contracts/agent.ts` 的 `templateError`（与 `harness/definitions.ts` 的校验重复）；Warm 迁移代码 | 都是公开包导出，没有内部使用者 | **已删除**（阶段 C.1，见 §3.2 迁移说明）；Warm 迁移保留 |

**不需要改的地方。** 资源账本与 GPU/CPU/内存准入算法、Run 收尾阶段、ATIF 转换、跨节点镜像同步、报告修订、
提交幂等等都有测试覆盖，并且做过真实验证。这些模块只在新需求出现时扩展。

## 2. 架构图

### 2.1 当前（起点 `3905c4ff`）

```mermaid
flowchart LR
  CLI & Web & MCP & SDK --> client --> daemon
  daemon --> bench & runs & cluster
  subgraph bench
    BS[BenchService 提交/报告/重评] --> TM[TrialMachine]
    TM --> P[protocol.ts 适配器调用与 RunSpec 组装]
    P --> H[harbor.ts + compose.ts\nTS 复刻的 Harbor 语义\n含 EFE/TextArena 分支]
    P --> X[外部 adapter / manifest / asi]
  end
  TM -->|RunSpec| RS[RunService\n调度+准入+生命周期]
  RS --> D[docker 后端\nafter/hooks/services]
  RS --> PR[process 后端\nshim 仅改写 docker run]
  RS --> L[(资源账本/租约)]
```

### 2.2 目标

```mermaid
flowchart LR
  subgraph L1[接口]
    CLI2[CLI/Web/MCP] --> C2[client]
    SDK2[Python SDK/框架插件] --> C2
  end
  C2 --> API[daemon HTTP API]
  subgraph L2[评测 bench]
    PL[planning 配置与计划解析\n身份/能力/授权] --> TM2[TrialMachine\nTrialVerification]
    TM2 --> RT{运行时}
    RT --> HO[harbor/official-runtime\n官方 Trial]
    RT --> NA[原生/manifest/sdk adapter]
    TM2 --> EV[outcome/report/export\n按报告修订选证据]
  end
  subgraph L3[运行控制 runs]
    POL[调度策略 纯函数] --> RS2[RunService 事务与生命周期]
    RS2 --> LED[(资源账本)]
  end
  subgraph L4[基础设施]
    DK[docker 后端]
    PB[process 后端 + shim\nrun/compose 标签、GPU 绑定、\n声明资源 ≤ 租约、顺序环境闸门]
  end
  API --> PL
  TM2 -->|RunSpec| RS2
  RS2 --> DK & PB
  HO -.官方 Trial 在 process Run 内.-> PB
```

依赖方向不变：`bench → runs → executor/基础模块`，`harness` 不依赖 `bench`，`cluster` 经 `RemotePlacement` 注入。
四层是逻辑层次；边界规则（`scripts/boundaries.ts`）按层书写，并把 `bench/adapters`、`bench/library` 作为独立模块双向约束。

### 2.3 目标架构图 → 代码（阶段 B 后）

| 图中部分 | 目录与核心文件 | 主要接口 | 依赖 |
| --- | --- | --- | --- |
| L1 通用 Run API | `daemon/routes/runs.ts` → `RunService.submit/cancel/...` | HTTP `/runs*`，`client/` | 直接进入 L3 |
| L1 评测 API（BenchJobSubmission） | `daemon/routes/bench.ts` → `BenchService.submit`、`bench.library.*` | HTTP `/bench/*` | L2 |
| L1 查询与统一导出 | `daemon/routes/{bench,trajectory-export}.ts`；`bench/{summary,timeline,hub,catalog,trajectory-export}.ts` | 报告修订、时间线、目录、轨迹导出 | L2 读，L3 记录 |
| L2 Agent/Harness | `harness/`（`definitions`、`registry`、`index` argv/凭据/bundle、`identity`、`revision`、`policies`、`mcp`） | `AgentDefinition`、`MethodRevision`、`methodIdentity`、`agentParts` | auth、executor 布局 |
| L2 Benchmark | `bench/library/`（`index.ts` BenchmarkLibrary、`registry`、`adapter-client`、`resources`、`benchmarks/`、`preparation*`） | 注册、任务列表缓存、适配器调用、资源文件 | runs（数据准备 Run） |
| L2 运行时适配 | `bench/adapters/`（`handlers` 协议、`harbor/{task,compose,official-runtime,extensions}`、`asi`、`manifest`） | `AdapterHandlers`，`orbit __adapter` | 仅 contracts/lib/config/harness/sessions |
| L2 Evaluation Engine | `bench/`：`planning.ts` 冻结计划 → `service.ts` BenchJob → `trials.ts` Trial/尝试 → `classify.ts` Outcome → `summary.ts` 报告；`run-spec.ts`、`calibration`、`consolidate`、`usage` | `freezePlan`、`TrialMachine`、`TrialVerification` | runs、library |
| L3 RunService | `runs/service.ts`（排队→持租→启动与监控→确认清理→释放）、`cleanup`、`preflight`、`reconcile`、`checkpoint`、`agent.ts` | `RunService`、`RunContext` | executor、resources |
| L3 调度策略 | `runs/scheduler.ts`（`Scheduler.pass/admission`）、`runs/placement.ts` | `SchedulerHost` | resources |
| L3 资源准入与账本 | `resources/{allocate,queue,gpu-capacity}.ts`、`store` 租约表 | `allocateRoles`、`hostProtection`、`queueReservation` | 纯函数 |
| L4 官方 Harbor 路径 | `bench/adapters/harbor/official-runtime.ts` 规划 → process Run → `assets/python/orbit_harbor_trial.py`；`executor/process/{shim,compose}.ts` | 1 Trial → 1 process Run → 1 官方 Trial | L3 统一生命周期 |
| L4 原生任务路径 | `executor/container/{launch,watch,phases,services}.ts`、`executor/process/backend.ts` | `ExecutionHost` | records |
| L4 共用基础设施 | `executor/{docker,control,sampling,usage,layout}.ts`、`workspace/` | — | — |
| 证据列 | 原始证据 `records/`、跨层证据 `sessions/`（ATIF、`export/package.ts`）、报告修订 `bench/summary.ts` + store、SDK 交付 `assets/python/orbit_evals`，查询导出见 L1 | — | — |

待补齐的能力与验收条件统一列在[阶段 D](#phase-d)。

## 3. 模块处置清单

### 3.1 模块级

| 模块 / 文件 | 结论 | 依据与说明 | 风险 |
| --- | --- | --- | --- |
| `contracts/` | KEEP，按需扩展 | 契约集中、zod 校验完整。新增字段一律可选 | 公开包导出，删除需确认 |
| `store/` | KEEP | 迁移、备份、SAVEPOINT 已验证 | — |
| `resources/` | KEEP（主线 B 扩展） | 准入算法是纯函数，适合回放 | — |
| `executor/docker.ts` | KEEP | — | — |
| `runs/service.ts` | REFACTOR 已完成（阶段 B） | 41 个转发方法删除；调度抽到 `runs/scheduler.ts`；执行后端移到 `executor/` | 调度回归：`scheduler-fairness.test.ts` 与真实 Docker 测试是门禁 |
| `executor/process/{shim,compose}.ts`（原 `runs/shim*.ts`） | KEEP + 已扩展 | 通用于所有进程 Run；GPU 只能经预留进入，并存环境分卡 | 只在创建类子命令插入覆盖文件 |
| `executor/container/{phases,services}.ts` | KEEP | 通用 Run 和原生任务仍使用阶段、服务和采集 | 保留公开 Run 契约 |
| `bench/adapters/harbor/` | REPLACE 已完成 | 官方 Trial 负责执行，Orbit 保留准入、资源估计和证据导入 | §5.1 |
| `bench/trials.ts` | REFACTOR（已加 runner 验证分支） | 下一步：尝试（Attempt）与验证资源统一表达，见阶段 3 | 批次与 Policy 校准分支复杂，需逐项回归 |
| `bench/service.ts` | REFACTOR 已完成（1231 → ~900 行） | 冻结计划 `freezePlan` 在 `planning.ts`；Benchmark 库为 `bench/library/index.ts` | 提交幂等与冲突语义不变 |
| `bench/protocol.ts` | 已拆分 | 客户端 → `bench/library/adapter-client.ts`；`toRunSpec` → `bench/run-spec.ts`。阶段 4 改为由 Harness 连接器提供被测侧片段 | 候选隔离规则不能放宽 |
| `bench/revision.ts`、`bench/policies.ts` | 已移到 `harness/` | 被测对象的修订与身份；`stableDigest` 原样移到 `lib/content-digest.ts`，已存修订值不变 | — |
| `bench/summary.ts`、`consolidate.ts`、`classify.ts` | KEEP | 报告与有效性规则已成熟 | — |
| `bench/library/preparation-recipes.ts`（1308 行）、`bench/library/benchmarks/*` | KEEP（数据），DEFER | 产品目录数据，按家族组织 | 体积大但不承担执行语义 |
| `bench/adapters/{asi,manifest}.ts` | KEEP | 原生/清单接入 | — |
| `harness/` | REFACTOR（阶段 4） | 增加运行时连接器声明（如 Harbor agent 名）和定义内容摘要 | 内置定义名不能变 |
| `sessions/`、`records/` | KEEP | ATIF 转换与证据读取 | — |
| `cluster/` | KEEP | 两台真机验收仍是缺口 | — |
| `cli/`、`daemon/routes/`、Web | 跟随契约 | 只做展示与入口 | — |
| `assets/python/orbit_evals` | REFACTOR（阶段 3/5） | `wait` 改为按修订读取证据、加入批量读取 | 框架插件兼容 |
| `assets/python/orbit_harbor_trial.py` | 新增 | 官方 Trial 的薄封装，只构造配置、调用、写摘要 | Harbor 版本漂移，见 §6 |

### 3.2 文件级清理清单

| 状态 | 范围 | 说明 |
| --- | --- | --- |
| 已完成 | `bench/harbor.ts` → `bench/harbor/{task,orbit-runtime,index}.ts`；`bench/compose.ts`、`textarena-trajectory.ts`、`trajectory.ts`、`trajectory-artifacts.ts` → `bench/harbor/` | `git mv` 保留历史；测试与 harbor-suites 导入已更新 |
| 已完成 | 删除 `harbor.ts` 中的 EFE/TextArena 分支，改为 `extensions.ts` | 行为不变；EFE 身份改为按任务组织判断 |
| 已完成（阶段 B） | `runs/{launch,watch,phases,services,process-backend,process,shim,shim-compose,sampling,usage,execution}.ts` → `executor/`；`executor/labels.ts` + `harness/paths.ts` → `executor/layout.ts` | L4 只经 `ExecutionHost` 回到 L3；无运行时循环依赖 |
| 已完成（阶段 B） | `bench/` → 引擎根目录 + `bench/adapters/` + `bench/library/`；`protocol.ts`、`resources.ts`、`submit-validation.ts` 拆入对应职责；`runs/trajectory-export.ts` → `sessions/export/package.ts` | `git mv` 保留历史 |
| 已完成（阶段 B） | `contracts/bench.ts` → `benchmark.ts` / `method.ts` / `bench.ts`；`cli/bench.ts` → `bench.ts` / `bench-jobs.ts` / `bench-format.ts` | 声明原样搬移，包导出不变 |
| 已完成（阶段 B） | 删除内部再导出转发（`docker.ts` 标签、`phases.realDirs`、`worker.tokenMatches`、`service.benchGroup`、`harness/index` 的 `AgentError`、CLI 的 `kv/expandGrid`、`store` 的 `RunFilter`、`samples.contentDigest`）及过期边界规则 `images`、`mcp` | 引用改为定义模块 |
| 已完成（C.1，**不兼容**） | `@zjunlp/orbit/metrics`：`alphaAt`、`lowerBound`、`upperBound`、`nonInferior`、`mcnemarExact` 及只供它们使用的 log-gamma / 不完全 beta / Student-t 实现；`@zjunlp/orbit/contracts`：`METHOD_AGENTS`、`SPECIAL_METHOD_AGENTS`、`templateError`、`TEMPLATE_PLACEHOLDERS` | 仓内（源码、测试、Web、示例、脚本）零引用。只检查保留名时用 `RESERVED_METHOD_AGENTS`，查看可用定义用 `orbit agent ls`；Agent 定义检查用 `orbit agent add`（`harness/definitions.ts` 的 `definitionProblem`）；退役的 Gate 统计无替代。随 `0.3.0` 发布 |
| 已完成（C.1） | `HarnessError` 别名、`harness/index.ts` 无人使用的 `BUILTIN_SEEDS` 再导出；两份 `which`（`lib/exec.ts` 统一）、两份流式文件哈希（`lib/content-digest.ts` 的 `fileSha256`）；`scenario` 重复拒绝 | 内部清理，行为不变 |
| 保留 | `store/index.ts` 的 `legacyWarmRuns`、调度中取消遗留 Warm Run 的分支，及历史记录读取 | 有真实升级测试（`run-submission.docker.test.ts`）；从 Warm 时代升级的库仍需要 |
| 已完成 | 删除 TS Harbor 执行和验证路径，精简任务与 Compose 解析 | [退役记录](tasks/20261214-retire-ts-harbor.md) |

## 4. 关键技术决策

### 4.1 官方 Harbor 运行时的接入方式

评估过的三种方式：

| 方式 | 结论 | 理由 |
| --- | --- | --- |
| A. 继承 `DockerEnvironment`（`EnvironmentConfig.import_path`） | 不采用为主路径 | 需要覆写私有方法 `_docker_compose_paths`、`_run_docker_compose_command`，耦合 Harbor 内部实现。资源归属仍要 Orbit 外部核对 |
| B. 扩展 Orbit 的 docker shim，让它识别 `docker compose` | **采用** | Harbor 的 Docker 环境把所有操作都交给 `docker compose` 命令行，Orbit 已经在进程 Run 的 PATH 上放了 shim。shim 用 `docker compose config` 得到解析后的模型，再追加一个覆盖文件（标签、GPU 绑定），不改动 Harbor。这个能力对所有用 Compose 的原生 runner 通用 |
| C. 运行完整 Harbor Job | 不采用 | 会多出一个调度队列和一套状态 |

实现方式是：**一个 Orbit Trial = 一个进程 Run = 一次官方 `Trial.create()` / `trial.run()`**。内置适配器通过 `-c harborPython=<绝对路径>` 登记，在 `benchmarkSnapshot` 中固定 `runtime=official`。桥接适配器还需显式指定 `-c runtime=official`。daemon 本身不依赖 Python。

**资源。** 租约取 `max(解题环境, 独立验证环境)`，再加 1 GB 给 runner。解题环境包括 Compose 侧车，不设限额的侧车按 1 CPU / 1 GB 计，
环境有非公网阶段时还要加上 Harbor 的出口控制侧车。之所以能按峰值预约，是因为
`RunSpec.composeProjects = "sequential"` 让 shim 在前一个环境的标签资源全部消失之前拒绝启动下一个环境。
上游 `stop()` 会吞掉 `compose down` 的失败，这道闸门弥补了它。多步任务和存在重叠的场景用 `concurrent` 模式，按所有存活项目的声明之和核对。

**结果导入。** 先看 Orbit 自己的事实（取消、丢失、超时、OOM），再看 Harbor 的结果：未被 Harbor 错误策略表收录的异常类型一律不可信；
`has_valid_reward=false` 记为 invalid 并映射失败类型；verifier 模式必须与任务声明一致；奖励与校验器故障由 `harbor/reward.ts` 解析。
runner 的退出码本身不代表成功。

**镜像。** Harbor 的 `delete=True` 会执行 `down --rmi local`，每个 trial 都要重建镜像。Orbit 改用 `delete=False`，
容器、网络和卷仍由 Orbit 按标签确认清理，镜像作为缓存保留（受磁盘保护约束）。

### 4.2 验证责任

`TrialVerification = { by: orbit | runner, environment: shared | separate }` 写入每个新 Trial，从而把两个维度分开：

| | shared | separate |
| --- | --- | --- |
| orbit | solve Run 的 `after` 阶段 | 单独的 verify Run |
| runner | 上游 runner 在原环境内验证（Harbor shared） | 上游 runner 起独立环境验证（Harbor separate） |

runner 验证只由适配器在 solve 回复中声明。TrialMachine 据此从 solve Run 评分，不再提交 verify Run，也不重复执行验证器。
这类 trial 暂不支持重评（Harbor 的 regrade 需要原环境产物的契约，留到阶段 3）。

### 4.3 被测对象身份（阶段 2 设计）

现有 `revision` 继续作为旧记录的分组键。D1 起，配置历史优先按精确身份区分版本。另外新增**精确内容身份** `contentDigest`：

- CLI：Agent 定义的规范化内容（install、command、env、auth 映射，不含 `verified/description`）+ 实测 CLI 版本 + bundle 摘要 + 模型与推理参数 + 工具授权。
- 候选：源码摘要 + 命令 + env + passEnv 名 + **每个只读挂载的内容摘要**。内容按“相对路径、大小、模式、内容哈希”计算，与宿主绝对路径无关。超过上限时标记为近似，不会冒充精确值。
- 提交时可以传 `expectedContentDigests`。启动前（`launch`）对挂载内容再核对一次，防止排队期间被替换。

### 4.4 证据按报告修订交付（阶段 3 设计）

`(jobId, revision)` → `ReportEntry`（含 `solveRunId/verifyRunId/batch`）→ Run → 文件。轨迹导出可指定单个 Job 的报告修订。
SDK 的 `wait` 只接受与本轮 Trial 逐条匹配的当前修订。[D3](evaluation-engine.md) 负责发布、补发和只读查询。证据视图见 [D4 设计](architecture.md#evidence-api)。

## 5. Harbor 专项

### 5.1 当前迁移范围

四个直连和三个桥接的生成配方均使用官方 Trial。[迁移记录](tasks/20261214-harbor-migration.md)区分预检、真实对照和未验证的条件。

| 使用者 | 官方路径 | 仍需按任务核对 |
| --- | --- | --- |
| Terminal-Bench 4.0 和 Science | 内置 `harbor` 适配器和 CLI 连接器 | 区分 Git 与 Hub 任务摘要，按方法选择样本 |
| Embodied First Exam | 从官方产物清单读取 MetaWorld+ 模拟器记录 | 在获准的宿主机验证监控器、设备和真实环境证据 |
| TextArena | 通过 Compose 覆盖文件只给游戏服务挂载记录器 | 对照已有登记使用的转换器和对局证据 |
| WANDR、FrontierSWE v2 | 桥接保留原生指标、任务账户和参考解条件 | 核对实际裁判、网络与不同 GPU 型号约束 |
| RLE-Bench | 转发官方运行时配置，固定解题与验证镜像 | 核对原生校验、证据和可准备的任务范围 |

TS 执行与验证路径已删除。旧登记更新后可提交新作业，历史结果仍可查询，旧快照不切换执行器。保留官方路径仍需的 Compose 资源预检和证据导入。

### 5.2 可行性验证结果

隔离的 daemon（临时 `ORBIT_HOME`）+ Harbor 0.27.0（本地源码 `fc5ab8eb`，独立 venv）+ 本机 Docker 29 / Compose v5.5.1 / CDI。
详细数据见任务记录。

| 检查 | 结果 | 说明 |
| --- | --- | --- |
| Compose 资源全部带 Orbit 标签、GPU 绑定到租约（CDI） | passed | 用 shim 直接调用真实 Docker 验证 |
| 官方 Trial 在进程 Run 中完成，结果导入 | passed | oracle=1、empty=0，与 TS 运行时一致（separate 验证任务） |
| 独立验证环境串行、出口侧车计入 | passed | 两个 compose 项目先后运行 |
| 取消 | passed | Harbor 未能在 10 s 内自行清理，Orbit 按标签清理后才释放租约，trial 记为 unknown |
| daemon 重启 | passed | 重启后重新接管进程，trial 有效，清理已确认 |
| 前一环境未释放时阻止下一环境 | passed | 注入残留容器后 verifier 环境被拒绝，trial 记为 invalid/infra，残留被清理 |
| 验证器需要外网的任务 | failed（环境原因） | hello-alpine 的 test.sh 在容器内下载 uv，本机容器无外网，结果为 VerifierTimeoutError，记为 invalid，不记 0 分 |
| GPU 真实 Trial | not_run | 验证时无空闲 GPU |
| CLI Agent 连接器（自定义脚本 Harness，无模型） | passed | 官方与 Orbit 运行时均得 1，会话记录一致，凭据送达，运行目录中没有密钥 |
| Codex 等真实模型 Agent | not_run | 需要用户凭据和模型调用，本机容器无外网（需授权与网络方案） |
| 吞吐与冷启动对比 | 部分 | 同一 trivial 任务：TS 运行时 solve 约 4 s + verify 约 2 s；官方运行时单个约 62 s（保留镜像、轻量 shim 后，原为 110 s），6 个并发约 137 s/个。开销主要在 Harbor 的环境启停（出口侧车、主容器 10 s 停止宽限）。峰值内存约 0.24 GB，申请 4 GB |

<a id="d1-matrix"></a>
### 5.3 八组合验收进度

| 入口与实现 | 原生 Workspace（`bench init` 合成夹具） | Harbor Workspace（官方运行时） |
| --- | --- | --- |
| 普通用户 · Codex | not_run（需授权真实调用） | not_run（同左） |
| RSI（Python SDK）· 同一 Codex | not_run | not_run |
| 普通用户 · 自定义 Harness | passed（valid 0） | passed（valid 1） |
| RSI（Python SDK）· 同一自定义 Harness | passed（valid 0） | passed（valid 1） |

四个自定义 Harness 组合得到同一 `revision` 和同一精确身份（`exact: true`）。H₁（同一 Harness 加框架产生的 Skills bundle）由 SDK 产生后，
由用户在 CLI 上以 `--expect-identity` 固定身份，在另一个 Benchmark 上独立复测通过。原生列使用合成教学夹具，只证明接线，不代表真实数据集。

## 6. 风险与回退

| 风险 | 应对 |
| --- | --- |
| Harbor 版本漂移改变 Compose 用法或结果格式 | runner 记录 Harbor 版本，结果按 schema 解析，失败归为 infra，不改分；注册中固定 `harborPython`，升级视为新的运行时条件 |
| shim 改写 compose 参数出错 | 只在 `up/create/run` 插入覆盖文件，其他子命令原样透传；不支持的调用（无 `-f` 且找不到默认文件）直接拒绝，不放过 |
| 官方运行时覆盖面不足 | 按任务显示不支持的原因，按方法查验覆盖 |
| 契约扩展影响旧客户端 | 新字段均为可选。旧 Trial 没有 `verification` 字段，读取逻辑按旧语义推断 |

## 7. 分阶段计划（按实际依赖调整）

审计显示阶段 0、阶段 1 与 Harbor 可行性之间耦合很紧：shim 缺陷同时阻塞官方运行时和 Compose 原生 runner 的资源管理。
因此提前修复，并把 Harbor 试点并入阶段 0/1。其余阶段顺序与原建议一致。

| 阶段 | 内容 | 验收 | 回退 |
| --- | --- | --- | --- |
| 0 审计、基线、Harbor 可行性 | 本文；基线测试；真实试点 | §5.2 全部有结论 | — |
| 1 第一轮清洗 | shim Compose、Harbor 模块拆分、扩展机制、验证责任、确认后的死代码删除 | `pnpm verify`，Harbor 相关测试通过 | 单独提交，可回退 |
| 2 契约、身份与计划 | `planning.ts` 抽取；精确内容身份；挂载内容摘要；启动前复核 | 改模板或同路径依赖会被拒绝；路径迁移不改身份 | 新字段可选，旧路径不受影响 |
| 3 评测引擎与证据 | 按报告修订导出与 SDK 读取；报告发布失败的重试状态；runner 验证的 regrade 设计 | R1/R2 证据不串用；写入失败不冒充 | 保留按 Run 读取 |
| 4 Harness 统一与连接器 | Agent 定义声明运行时连接器（Harbor agent 名、凭据映射）；官方运行时支持 CLI Agent；自定义 Harness 走同一路径 | 八组验收中的 Harbor 列 | 未声明连接器的 Agent 明确拒绝 |
| 5 Benchmark 协议解耦 | 工作区协议在原生（SWE-bench）与 Harbor 两侧共用 | 新增同协议一端不改另一端 | 限定组合继续声明 |
| 6 统一导出 | [轨迹与证据按需交付](architecture.md#evidence-api) | 见阶段 D | 保留按 Run 读取 |
| 7 官方运行时正式化 | 已统一官方 Trial，按组合扩展能力 | Oracle/Empty 校准、与官方结果一致 | 不支持的组合提前拒绝 |
| 8–10 | RSI SDK、迁移已接入家族、第二轮清洗 | 见 architecture.md 第 8 节 | — |
| B（并行） | P0 计时与回放、P1 启动与准入（调度已抽到 `runs/scheduler.ts`） | scheduling.md 第 9 节 | 开关默认关闭 |

<a id="phase-d"></a>
### 阶段 D · 以可重复的大规模 RSI 实验为目标

**目标是让任意协议兼容的 Agent / Harness 与 Benchmark 独立组合，普通用户和 RSI 框架共用同一套评测。** 框架指定 H₀、样本和改进方式，Orbit 评测并交付证据，框架产生 H₁，用户能用 CLI 独立复测。

从 D1 开始，用 HarnessGrad 和 SWE-bench Verified 的[既有接入](tasks/20261207-swebench-verified-rsi.md)持续验证多轮评测、恢复和并发，再用另一框架与官方 Harbor 任务分别验证复用边界。优先解决影响这条路径的问题，63 个家族的逐项校准并行推进。

| 模块 | 下一步 | 验收依据 |
| --- | --- | --- |
| D1 Agent / Harness | [D1.1–D1.4](tasks/20261215-d1-harness-core.md) 已实现，按[细化设计](architecture.md#d1-harness)继续验证 Harbor 工具能力 | 见下方 D1 清单与[八组合](#d1-matrix)，真实框架插件和通用 SDK 分开验收 |
| [D2 Benchmark 与运行时](benchmark-design.md) | 先校准实验要用的原生、官方 Harbor 各一个工作区任务，再按需求扩展家族 | 逐任务记录可用方法、公开输入、空解与参考解、验证隔离、评分和清理。仅登记或发现任务不算通过 |
| [D3 Evaluation Engine](evaluation-engine.md) | 已实现尝试归档、原子关联、报告显式发布和定版读取。与 D4 共用裁决快照 | 注入重试、重判、报告写入失败和重启，旧修订不变，补发不重复执行，基础设施故障不计有效零分 |
| D4 轨迹与证据 | [统一查询和导出](tasks/20261215-d4-evidence.md)已实现并与 D3 整合；D5 的两个插件已使用结果视图 | 按下方清单验收 SDK、API 和导出，保留原有结果字典兼容性 |
| D5 RSI SDK 与框架插件 | [已实现](tasks/20261215-d5-rsi.md)按逻辑测量恢复、官方指标交付与按修订读取。两套参考插件从 SDK 拆出 | 中断提交、等待或反馈读取后恢复，核对原任务、重复次数和报告修订。无重复提交或漏读，H₁ 可被兼容框架选作新 H₀ |
| 主线 B 并行 | 用已有时间线做[画像与回放](scheduling.md)，按实测瓶颈优化启动与预约 | 固定同一负载，比较每轮耗时、有效 Trial/小时、排队和资源峰值。改变调度顺序后，同步反馈的样本、顺序与评分口径不变 |

**放大实验。** 先在框架现有插件上用小批量演练中断恢复，再逐级增加候选数、样本数和并发。每级核对计划与实际交付的样本、采用的尝试、失效原因、清理与租约。出现重复执行、错配或资源未回收时先定位原因。只对实测的组合和并发范围声明可用。

**D1 实现清单**（按优先级推进，先覆盖 RSI 实验用到的组合）

- [x] 统一有效参数与启动。模型覆盖、effort、环境和运行时依赖逐项核对实际接收值。更新同名实现后新请求使用新程序，已固定旧版本的请求不得静默切换。内置名取自完整定义列表。
- [x] 统一具体请求的兼容性检查。覆盖安装型 Agent × Harbor、仅文本候选 × 工作区、必需工具缺失三类反例。预检和提交原因一致，不兼容时不创建 Job 或 Run。
- [x] 固定可复用身份。换题不换 H₀，改模板或依赖能区分 H₁ 并关联正确的父版本。CLI 和 SDK 固定身份时都检查 daemon 支持，保留旧记录。
- [x] 先验证一个框架可引用登记的 H₀ 或其 bundle，再验证源码候选复测。移开原框架工作目录后，CLI 仍能重定位并按精确身份复测，兼容框架可将 H₁ 选作新 H₀。
- [ ] 按实际任务补齐 Harbor 连接器的 MCP 与 Skills，逐项验证原生和官方路径都能使用所需工具。源码候选经官方运行时执行，须先验证依赖交付与独立验证隔离。

**D2 实现清单**（[详细设计与验收](benchmark-design.md)）

- [x] D2.1 统一路径与登记关联，CUA-Lite 按任务提前拒绝不兼容的 CLI。
- [x] D2.2 两条工作区路径固定声明的输入，通过同一离线 Harness 的四组入口对照和 SWE 的 H₁ 留出复测。
- [x] D2.3 提供只读准备计划、节点解释器复用与按路径的缺项说明。
- [x] D2.4 HumanEval 接入文本候选。MiniWoB++ 与 LIBERO 分开标记路径、适用范围及导入要求。
- [x] D2.5 增加外部项目静态检查和登记草稿，首批四个家族就近维护配方。
- [ ] [按实测范围扩量](tasks/20261215-d2-benchmark-core.md)。补跨仓评分对照、真实模型和 CUA-Lite / LIBERO 运行。镜像类配方按需求迁移。

**D4 实现清单**（[接口与示例](architecture.md#evidence-api)）

- [x] 仅取分数不加载会话或媒体。批量读取按报告修订续读，切换页或重连不漏项、不重复。
- [x] 用满分、部分分、有效零分和基础设施故障四个样本，验证 `pass` 只取第一个，`fail` 只取中间两个。叠加任务和方法筛选，查询与导出命中同一批样本。
- [x] 按[两版报告算例](architecture.md#walkthrough)核对同一 solve 的不同验证结论。重试、更换采用的 Run 或删除历史文件后不混用其他版本。
- [x] 分别读取 Agent ATIF、Chat JSONL、原生环境轨迹和其余证据。标明缺失、截断与无法转换。共享会话跨出选择范围时拒绝交付，验证私有内容与凭据不进入反馈。
- [x] 用原生与官方 Harbor 任务对照 SDK 和导出的来源。框架无需拼接运行目录或自建反馈审批流程。

## 8. 进度

| 项 | 状态 | 提交 |
| --- | --- | --- |
| 基线 `pnpm verify` | check 通过；test 1 个失败（宿主 Python 缺 `websockets`，与代码无关，重构前即存在） | 起点 `3905c4ff` |
| shim 支持 Compose（标签、GPU、声明资源 ≤ 租约、顺序闸门） | 完成，真实 Docker 验证 | `d7fc34e1` |
| Harbor 模块拆分与扩展机制 | 完成 | `f3407469` |
| 官方 Harbor 运行时试点 + TrialVerification | 完成，真实验证见 §5.2 | `9d78d174` |
| 官方 runtime 保留镜像、shim 轻量加载 | 完成，单个 trial 110 s → 62 s | `a9ca993e` |
| Harbor 连接器：官方运行时执行 Orbit Harness（CLI/自定义） | 完成，真实验证 | `ce7cf5e2` |
| Harbor 与模板声明官方口径（SDK 可用） | 完成 | `2952b1cc` |
| 阶段 2：精确内容身份、`--expect-identity`、挂载启动前复核 | 完成，真实验证 | `7236edc0` |
| 阶段 3：按报告修订交付证据、报告发布重试 | 完成 | `9174052c` |
| 官方运行时按自身能力判定任务支持；多步任务资源与并存 | 完成，真实验证（3 个多步示例得 1） | `11807d28` |
| process Run 的环境启动计入 `ORBIT_MAX_STARTING` | 完成，真实验证（6 trial 两两准入） | `0aafa313` |
| 评测计划解析抽出为 `bench/planning.ts` | 完成（检查顺序与消息不变） | `7dd035bb` |
| 主线 B M0：作业时间线导出 | 完成，真实数据 | `b74c0fc2` |
| 后续 | 见任务记录 Next | — |
| 阶段 A/B：L3/L4 分离（`executor/`、`ExecutionHost`） | 完成，真实 Docker e2e/checkpoint 通过 | `97cbdebb` |
| 阶段 B：bench 三分、Benchmark 库、冻结计划、harness 归位、调度器、证据打包、契约与 CLI 拆分、转发清理 | 完成 | `40df0084`…`f560d0cf` |
| 阶段 C：OSB 合并门禁（B1 认领、时限覆盖、多步异常、官方组合预拒、RLE 口径、身份固定、报告冻结裁决、GPU 绕过与分卡） | 完成，真实验证见任务记录 | `69858cf3`…`4eb506d8` |
| 阶段 C.1：清洗（不兼容公开导出删除、内部重复与别名） | 完成 | `cb39b790`、`4ffbdd3f` |
| 阶段 C.1：身份（profile 模型与凭据类型固定；daemon 报告检查，未检查时提交前拒绝） | 完成 | `411425ec` |
| 阶段 C.1：官方 Harbor（无模型应答的 Agent 停止记无效；各步验证模式；奖励尺度） | 完成，真实离线 Codex 复现与验证 | `b8def57c` |
| 阶段 C.1：同 Run compose 创建互斥 | 完成，真实 CDI 并发验证 | `3b0a5605` |
| 阶段 C.1：SDK 报告与结果逐一对应 | 完成，pilot 上真实交付 | `742caf8f` |
| 阶段 C.1：官方运行时读取校验器自报的故障（与 TS 运行时共用 `harbor/reward.ts`） | 完成 | `87186a3b` |
| 合并到 main，作为新的开发基线 | 完成 | `605c1297` |
