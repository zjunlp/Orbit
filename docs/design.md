# Orbit 设计

状态：执行、资源、评测与 SSH 多节点已实现；主线 B 支持反馈排序、测量与离线回放，其他优化按阶段验证，见 [资源调度方案](scheduling.md)。
实现进度见 [status.md](status.md)，文档分工见 [docs/README](README.md)。

本文是架构与契约的唯一权威来源，只记录**模块边界、公共契约、不变量与关键决策**。字段以 `contracts/` 为准，
边界情况以代码与测试为准；用法写在 [guides](README.md#guides)，单个 benchmark 的协议写在其 adapter README，
开发过程与验证写在 `docs/tasks/` 和 Git 历史。改变边界、契约或决策时，在同一分支更新本文。

## 1. 定位与主线

**Orbit 在自己的机器上评测 Agent，并为评测和大规模 RSI 实验调度资源。** 只有两条主线：

| 主线 | 内容 | 章节 |
| --- | --- | --- |
| **A. Benchmark 接入与评测** | 类似 Harbor：把更多 benchmark 与 Agent CLI 接入同一评测协议；benchmark 定义环境、评分和聚合，Orbit 负责执行、有效性判定、校准、轨迹与复盘 | §6、§7 |
| **B. 资源调度与评测效率** | 评测 Agent、尤其是大规模 RSI（harness 改进）实验时，调度 CPU／内存／GPU／设备与执行环境，缩短每轮墙钟时间、提高资源利用率并提供评测预算基础能力 | §4、§8、[scheduling.md](scheduling.md) |

两条主线共用一套基础：一个 daemon（本机状态唯一写者）、一个 Run 生命周期（Docker／原生 runner、快照、超时、
取消、恢复与确认清理）、一个资源账本和一个记录库（日志、指标、产物、ATIF、评测证据）。

**与 RSI 框架的边界。** 框架通过 SDK 与插件（§7.11）提交候选评测，决定 H₀、修改范围、数据划分、采样、反馈使用与下一轮选择。
Benchmark 定义任务环境和评分。Orbit 执行、核验并交付报告与可见证据。插件只转换输入和反馈，不另行调用框架的 benchmark setup、verifier 或 grade。
Orbit 记录来源与血缘，不维护进化状态机。改进计算可单独使用普通 Run，参数 Sweep 仍为通用执行接口。

**核心不变量**

1. 执行结果、清理状态与评测有效性是三个独立字段；确认清理后才释放租约。
2. 配置指纹与预期配置校验、任务文件冻结、独立有效性判定、提交身份与恢复、证据导出属于核心。
3. 失败不冒充成绩：基础设施故障记为 invalid，不记 0 分；缺失证据不补 0、不推测成功。
4. 原生语义交给原生实现：Orbit 不自研 Agent 循环，不重新解释上游仿真器或评分器；原生 process 执行沿用原生 runner 的沙箱边界。
5. 同类能力只有一份实现：一个 Run 状态机、一个资源账本、一个记录库、一个执行路径。

**辅助能力**（已实现，维护但不扩展）：通知与飞书只读机器人、逻辑文件夹、Run 配置复用、npm／PyPI 分发与 Agent 插件。
已退役的 Warm、Scenario、Curricula、Gate、Evolver、Transfer Matrix 与 HarnessGrad 专用命令不恢复；旧请求明确拒绝，
历史记录保持可读。

**不做**：多用户云控制面、研究审批、官方榜单自动提交、自研科研流程、机器人／实验室控制平台（更多见 §9）。

## 2. 总体结构

[目标架构与迁移计划](architecture.md)采用服务接口、评测、运行控制、基础设施四层。证据贯穿各层。本文约束当前实现，目标接口与验收用例见架构稿。

- **评测状态归 `bench`。** BenchService 和 TrialMachine 管理作业、样本、尝试、判定和报告。适配器只描述执行、解释证据。
- **执行状态归 RunService。** 评测通过 RunSpec 提交就绪工作，读取 Run 事件与产物。普通 Run 直接进入同一条执行路径。调度策略提供建议，RunService 通过资源账本完成准入、持租与清理。
- **单一写入者。** 每节点只有 daemon 写本地状态。查询、轨迹转换与导出沿用现有记录，不能推进另一套任务生命周期。

**后续接口遵循的边界。** 普通用户和框架都能指定被测实现，目标是让同一配置既能作为兼容框架的 H₀，也能脱离框架复测。
评测层按交互协议组合 Harness、Benchmark 和运行时，分别核验验证执行者与环境隔离。进度通知不授予反馈权限。具体支持范围见 §7。

```
Agent / user / RSI framework (CLI orbit ... --json, Python SDK, Web)
  │  HTTP API (client/)
  ▼
orbit daemon (one per node; single writer of local state)
  L1 API       daemon/routes: generic Run API, evaluation API, query and export
  L2 BENCH     harness/ (Agent/Harness, configuration identity)  bench/adapters/ (Benchmark integration,
               runtime adaptation)  bench/library/ (registrations, catalog, preparation)
               bench/ (Evaluation Engine: plan → BenchJob → Trial → attempt → outcome → report)
  L3 RUNS      runs/ (RunService lifecycle, scheduler, admission, leases, cleanup, placement)
               resources/ (ledger algorithms)  cluster/ (remote nodes)
  L4 EXEC      executor/ (container and process backends, docker shim, sampling)  workspace/
  evidence     records/ (raw), sessions/ (Agent sessions, ATIF, export packages), report revisions
  ▼
Web (local SPA served by the daemon): runs, evaluations, benchmarks, agents, resources
```

状态库写入在 daemon 事件循环上同步执行：使用 WAL 与 `synchronous=NORMAL`（断电最多丢最近提交，不损坏库），
批量事件合并为单个事务，慢的清理重试与调度遍历并行，不阻塞派发。

技术栈：TypeScript（Node 24，开发时直接运行 `.ts`，只用可擦除语法），`node:sqlite`（无原生依赖），直接调用
`docker` / `nvidia-smi` / `git` 命令行，Hono HTTP，zod 契约，commander CLI，vitest，Biome，tsdown 打包。

分发：同一批构建产物发布为 npm 包 `@zjunlp/orbit` 与 PyPI 包 `zjunlp-orbit`（Python 入口只提供 Node 24 并 exec
同一 CLI，不建第二套状态）；`pnpm smoke:package` / `pnpm smoke:python` 在仓库外验证安装。
版本、SDK、Web、worker 和评测资源以当前源码或安装包为准，文件缺失时明确报错，禁止向上搜索同名资源。
`orbit plugin install [claude|codex|dsh|pi]` 调用各平台原生安装器，skills 只有 `plugin/skills/` 一份源文件。
见[发布指南](guides/releasing.md)与[插件说明](../plugin/README.md)。

## 3. 代码布局与依赖方向

层次是逻辑上的，不要求每层一个目录。目录按职责组织，`scripts/boundaries.ts` 按下表强制依赖方向（声明的
`模块/子目录` 视为独立模块）。目标层次见 [architecture.md](architecture.md)，图→代码映射见 [refactoring.md §2.3](refactoring.md)。

```
packages/orbit/src/
  contracts/   zod schemas + types (benchmark.ts what a benchmark offers, method.ts what is evaluated,
               bench.ts evaluation, runs.ts, resources.ts …); no runtime deps on modules
  lib/         generic helpers (exec, ids, errors, content digests, safe fs)
  config/ store/            paths and config; sqlite access and migrations
  records/ workspace/ resources/ auth/ notify/   foundation (raw evidence, snapshots/datasets,
               ledger algorithms, credential profiles, notifications)
  executor/    L4: ExecutionHost (host.ts); container/ (images, launch, watch, phases, services);
               process/ (backend, docker shim, compose override); sampling, docker CLI, run layout
  harness/     L2 Agent/Harness: definitions, registry, argv and credentials, bundles, MCP wiring,
               method revisions (revision.ts), exact identity (identity.ts), Policies
  sessions/    Agent sessions, ATIF, transcripts; export/ packages trajectories
  runs/        L3: RunService (lifecycle, submission, cancel, recovery), scheduler.ts, preflight
               (admission hard constraints), cleanup, placement/remote, checkpoints, agent.ts
  bench/       L2 Evaluation Engine: service (jobs), planning (frozen plan), trials (TrialMachine),
               run-spec (adapter description → RunSpec), classify, calibration, consolidate,
               summary (reports), usage, timeline, views (hub, catalog), trajectory selection
  bench/adapters/  adapter side of the protocol, run as `orbit __adapter`: handlers, harbor/
               (task model, compose, Orbit and official runtimes, extensions), asi, manifest, scaffold
  bench/library/   BenchmarkLibrary: registry, adapter client, listings, resources file,
               shipped catalog (benchmarks/), dataset preparation
  cluster/     L3 multi-node; feishu/ notifications bot
  daemon/      L1: HTTP routes and composition of all modules
  client/ cli/ HTTP client; commander commands (client only)
  bin.ts dsh.ts  composition roots; nothing imports them
packages/orbit/assets/python/  evaluation SDK, framework plugins, official Harbor runner script
packages/python/  thin Python distribution launcher; no daemon state
packages/web/  React SPA (Vite, uPlot); built into packages/orbit/dist/web and served by the daemon
plugin/        canonical orbit and orbit-bench skills
examples/      external bench adapters, manifests, SDKs and tools (not part of the core)
```

| 模块 | 可以依赖 |
| --- | --- |
| contracts, lib | 无（contracts 仅依赖 zod） |
| config, store | contracts, lib |
| records, workspace, resources, auth, notify | contracts, lib, config, store |
| executor (L4) | 上一行基础 + records；不依赖 runs，经 `ExecutionHost` 回到 L3 |
| harness | 基础 + auth, executor（运行布局） |
| sessions | 基础 + records, harness |
| runs (L3) | 基础 + records, workspace, executor, resources, auth, notify, harness, sessions |
| cluster | 基础 + resources, workspace, records, runs；runs 不依赖 cluster（`RemotePlacement` 注入） |
| bench/adapters | contracts, lib, config, harness, sessions；不依赖引擎与 library |
| bench/library | 基础 + workspace, runs |
| bench (Evaluation Engine) | runs 可依赖的全部 + runs, bench/library；不依赖 bench/adapters |
| feishu | 基础 + notify（经注入的函数调用 daemon 自己的 API） |
| daemon | 除 client/cli 外全部 |
| client | contracts, lib, config |
| cli | client, contracts, lib, config |
| web | 自身文件；只能 `import type` 自 `@zjunlp/orbit/contracts`，运行时只可用无依赖的 `naming`、`metrics`、`taxonomy`、`schedule-trace` 子路径 |

模块内按职责拆分，依赖方向不变。`RunService` 保留公共 API、生命周期与共享状态，并经三个接缝进入其他部分：
`launch`（L3→L4，按 `spec.backend` 选后端）、`localBlocker`（准入硬约束）、`startCheck`（预检）；调度策略在
`runs/scheduler.ts`，只请求 RunService 持租、放置、取消或记录原因。`BenchService` 只做 job 级操作，冻结计划在
`bench/planning.ts`，trial 状态机在 `bench/trials.ts`，Benchmark 库在 `bench/library/index.ts`。benchmark 专有行为
放在它的 adapter 内，引擎只依据 adapter 声明（`capabilities`、任务的 `methodLimit`）判定，不按 adapter 名分支。
Web 的地址、侧栏与快捷键只在 `packages/web/src/routes.ts` 定义一次。Docker、sqlite 句柄不出现在 contracts 中。

**本机状态**

- **daemon 是唯一写者**。CLI/MCP/Web 只通过 HTTP API 访问，CLI 需要时自动拉起 daemon。daemon 只监听 `127.0.0.1`
  （默认 7717，被占用时换空闲端口；显式端口被占用则报错），启动时生成随机 token，与地址写入 `~/.orbit/daemon.json`（0600）。
  `/api/v1` 需要 `Authorization: Bearer <token>` 或 Web 登录后的 HttpOnly cookie；凭 cookie 的写请求须同源。
- **单实例**：准备数据目录和打开数据库前独占 `<home>/daemon.lock`（PID、启动时刻、boot ID），失效锁可接管。CLI 串行自动启动，核对本机端点、主目录标识与存活锁，停止时等待原实例释放锁。
- **事务**：嵌套事务用 SAVEPOINT；Run change 事件只在最外层提交后发出。数据库版本高于程序支持时拒绝打开；
  主库缺失或为空时，若仍有 SQLite 附属文件、迁移备份或所选数据根下的 Run 和 Job 记录痕迹，则拒绝建库。旧版首次建表仅提交到 WAL 时由 SQLite 识别该版本。
  迁移前按源版本生成一致备份（`<db>.backups/`），
  校验可读性与完整性后再替换同版本备份。目标带有附属文件或在校验期间发生变化时停止。提交迁移前复核目录身份与历史，失败则回滚。
  Run 更新与其事件一起提交。SQLite 自动回滚后保留原始错误，并禁止在失效的外层事务中继续写入。
- **[本地存储](guides/local-data.md)**：`ORBIT_HOME`（默认 `~/.orbit`，入口转绝对路径）保留数据库、配置、凭据与端点。大文件按需分目录，优先级为 `ORBIT_DATA`、`config.json` 的 `dataDir`、已有旧版平铺目录、新装的 `<home>/data`。两处都有数据时须显式选定，禁止隐式搬迁。
  选择状态根或数据根时，若跨符号链接的 `..` 指向不同父目录，要求显式指定目标。已保存的配置沿用原有路径语义。
  若环境变量选中了其他路径，保存配置时不创建备用目录。私有文件独占写入临时文件，发布和回滚前核对目标与临时文件的归属。
  配置与登记文件按 UTF-8 严格读取。路径必须能无损编码，配置错误时保留原文件。
  自动启动的 daemon 仅在确认私有日志与当前输出描述符一致时原地保留近期日志。进程锁等待期间只读，回收中断发布的临时名须核对原持有者和文件身份。
  daemon 仅向内置 manifest 适配器传入绑定的数据根及其身份。命令枚举任务成功后按需写入 `cache/manifest-tasks/`；缓存不可用时仍可枚举。提交时冻结的任务清单独立保存在 Job 目录中。
  有未完成 Trial 的 Job 须有暂存目录。重评在事务提交前恢复目录，最后一个 Trial 结束后仅回收本进程创建、身份未变的空目录。
  从数据库 v2–v16 升级时，旧版允许未创建 Job 目录。核对原有 `bench/`、Run 历史及关联目录后，仅为未冻结任务文件且没有暂存路径引用的 Job 补空目录。提交迁移前按新规则复查。
- **受管进程**。下载、准备与 Agent 安装的计划随 Run 私有保存，提交成功前回滚未发布目录。旧版计划仍按原路径读取。
  恢复下载和准备任务时，用局部索引筛选两个专用分组中执行成功的 Run，仍需确认清理完成且尚无登记结果事件。
- **目录绑定**。状态根与数据根不能嵌入已知的 Run、Job 或 Agent 版本目录。数据库记录数据根的真实路径。需要创建数据根时，启动前先检查父目录写权限。迁移前核对数据根和所有未完成评测的目录。有 Run 历史时至少匹配一个本地 Run 目录，全部为远端 Run 时至少匹配一个主节点镜像目录。空库可换盘。运行期间按设备和 inode 校验数据根、`runs/` 和 `bench/`，防止在换盘后误读或删除同名记录。
  Run 大小只在完整扫描后记录。结束后写入轨迹会使旧扫描和旧大小失效，写完再测量。读不到目录或检查到目录变更时保留未知值，重启后重试。
- **证据与删除**。日志、指标和代码差异通过同一文件描述符检查并读取，拒绝链接和非普通文件。删除时持有各 Run 与 Job 的目录描述符，提交前检查可用余量。清理时分批让出事件循环，遇到目录替换停止该项并在 `leftovers` 中报告。
- **主目录**在 daemon 加锁前解析为物理路径并记录设备与 inode。运行时切换别名不会转移配置、凭据、锁或端点。原目录消失或被替换时，拒绝新任务和私有注册表读写，保留替代目录的内容。
- **配置**由 CLI 加锁后原子更新，写入前检查生效值和环境变量遮蔽的保存值。`orbit config` 离线显示下次启动路径和保存值。工作台展示运行中 daemon 实际使用的状态盘和数据盘。
  `GET /storage` 单独检查两个磁盘。存在 Run、Job 或活动租约时，返回绑定的数据目录。CLI 连上支持此接口的 daemon 后，拒绝保存指向其他目录的数据路径。启动时始终再检查一次。
- **私有注册表**由 daemon 独占写入，只读当前用户拥有的单链接普通文件。只在文件缺失时按空表处理。读取失败保留原文件，`doctor` 逐项报告且不回显内容。
- **私有权限**：Orbit 目录 0700，数据库与凭据/配置 JSON 0600。仅收紧自有且类型匹配的路径，异常时 `doctor` 警告。可写 SQLite 文件拒绝链接和非普通文件。
- **环境诊断**：`orbit doctor` 只读探测 Docker、GPU、磁盘与 Agent CLI，不创建 Run。未配置 `ORBIT_GPUS` 时缺少 `nvidia-smi` 仅警告，驱动探测失败仍报错。

## 4. 执行与资源

### 4.1 Run

```
RunSpec: { name?, project?(repo path), image | dockerfile, command(argv), resources, backend?(docker|process),
  mounts[{ source | dataset, target, mode: ro|rw }], env, passEnv[], network(default true),
  snapshot(default true when project set), auth?(profile), collect[], tags, parentId?, priority?,
  services[], networks[], runNetworks[], dependsOn[], after?, hooks[], mkdirs[], devices?,
  commandUser?, checkpoint?, trajectory? }

Run: { id, submission?, spec, state, exitCode?, node, remote, origin?, lease?, containerId?, imageId?,
  code{commit, dirty, diffRef}, createdAt/startedAt/endedAt, cleanup: pending|done|failed,
  usage?, phases[], after?, services?, checkpoint?, trajectory, tokens, queue?, reason? }
```

- `state`：`queued → starting → running → succeeded | failed | cancelled | lost`。执行结果（state/exitCode）、
  清理状态（cleanup）与评测有效性（bench 中）独立；异步收尾只更新所属字段，迟到结果不能回退已确认的终态或清理。
- **创建身份**：`POST /runs` 可用 `{requestId: UUID, spec}` 封装，`Run.submission={requestId, payloadDigest}`；
  同身份不同输入拒绝，接受后的重试返回原 Run；`GET /runs/submissions/:requestId` 精确查找。无身份的 flat spec 保持兼容。
  新 Run 的 CLI 计划、预检、提交和适配器输出共用 `RunSubmissionSpec`，拒绝 `resources` 内的未知字段。历史记录继续按 `RunSpec` 读取。
  新 Run 与 Job 独占创建目录，新增记录拒绝覆盖同 ID。冲突时本地换号重试，worker 保留主节点分配的 ID。
- 普通 Run 提交时保留根目录、日志及所需输入，可行分配确定后、获租或派发前创建输出和指标。恢复的记录和重新排队的输出不得截断。
  同一 daemon 内，派发前核对预留目录和日志的文件身份，远端拒绝后仍保留检查。重启后按已绑定的数据目录和现有日志检查，不持久化 inode。
- `PUT /runs/:id/note` 接受直接替换 `{note}` 或条件替换 `{expected, replacement}`。工作台使用条件替换，旧值不同返回 409，已是目标文本时重试不重复记事件。
- **mount** 二选一：`source`（本机绝对路径）或 `dataset`（命名数据集，在执行节点解析）；`target` 不能落在 `/orbit` 下
  （有 project 时也不能落在 `/workspace` 下）。数据和权重不进快照，用命名 dataset 只读挂载。
- **密钥**：`env` 随记录保存，只放非密钥配置；密钥用 `passEnv`（只记变量名，启动时从 daemon 环境读取，日志脱敏）。
- 主 Run 的已分配资源以 `ORBIT_RUN_CPUS`、`ORBIT_RUN_MEM_GB`、`ORBIT_RUN_GPUS` 注入，供原生 runner 设置内部并发。
- **外部编排入口**：`orbit submit <file|->` 接收 RunSpec JSON（`--check` 只检查，`--wait` 等待执行和清理）；
  `orbit artifacts` / `orbit artifact` 流式读取产物。`wait` 只有执行 succeeded 且 cleanup done 才返回 0。
- 未给 `-n` 时显示名由 `contracts/naming.ts` 从命令推出，只影响显示。

容器内约定：

| 路径 / 变量 | 含义 |
| --- | --- |
| `/workspace` | 代码快照（可写副本；原仓库不受影响） |
| `$ORBIT_OUTPUT` = `/orbit/output` | 产物目录，自动归档 |
| `$ORBIT_METRICS` = `/orbit/metrics.jsonl` | 每行一个 JSON：`{"step": 10, "loss": 0.3}`，Web 画曲线 |
| `$ORBIT_RUN_ID` | 当前 Run ID |

### 4.2 资源账本与准入

[调度问题模型](scheduling-model.md)区分框架等待的报告组、Bench 冻结的评测位置和 RunService 可准入的物理 Run。下文规定实际准入契约。

- 同时设置正有限的 `ORBIT_BENCH_RESERVATION_CPUS` 和 `ORBIT_BENCH_RESERVATION_MEM_GB` 后，本机带 `bench` 和 `job` 标签的 Docker 或 Compose 评测按原值和各自上限的较小值预约无 GPU 的主角色。服务全额记账，租约汇总实际分配。默认关闭。
- 可行性仍检查原始单任务需求。运行器、Compose 校验和容器上限使用原始配置。预约低于实际峰值可能造成争用或 OOM，需检查宿主机余量与峰值。

- **ResourceRequest**：`{ gpus, gpuMemGB?, gpuReservationGB?, gpuIds?, gpuModels?, cpus, memGB, node?, devices? }`。
  没有可满足的节点时预检拒绝；符合条件的资源暂时被占用时排队。**Lease**：`{ id, runId, node, gpuIds, cpus, memGB, roles[], state: active|released }`，
  只有确认容器（含服务、网络、卷）已清理才释放。
- 本机资源账本和 worker 心跳在异步探测结束后各读取一次活动租约，用同一份租约计算容量和准入信息。
- 明确在排队中取消、无启动痕迹且租约账本确认未持租的 Run 无需调用执行器清理。已启动或证据不完整的 Run 仍需确认资源清理。
- **状态盘保护**。`ORBIT_HOME` 不可写、可用空间不足 256 MiB、inode 耗尽或无法确认空间时，拒绝新 Run 和 Job 并暂停派发。建立记录目录前复核写权限。已接收的请求可按 ID 查回，评测在存储恢复后继续提交。数据盘按文件系统分配单元计算可用空间，保留一位小数并向下取整。低于 5 GB 时 `doctor` 报告本机无法启动新任务。
- **按角色分配**：一个 Run 的租约按角色持久化（`main`，以及带 `role` 的服务，如 `sim`、`policy`），每个角色有自己的
  GPU、设备与限额；同节点原子分配，启动失败整组清理。`gpusOf` 让服务看到拥有者的卡而不额外租用。
- **可用量** = 探测到的硬件 − Orbit 活动租约 − 外部占用。资源探测共享在途请求并缓存 2 s；准入结论不缓存，每次按当前租约重算。
  - **GPU**：默认独占；外部进程占用显存超过 1 GiB 的卡不给独占请求。显式 `gpuReservationGB` 是每卡共享峰值预留：
    按剩余实测容量判定，每卡保留 max(1 GiB, 5%)，持有者计费为 max(预留, 可归属实测)。这是调度预留，不是 CUDA 硬限额，
    不提供算力份额或 MIG/MPS。进程归属读 Docker 标签 `orbit.run`／`orbit.parent`，未知归属保守计为外部占用。
    `nvidia-smi` 进程信息补全用户、启动时间和不含参数的命令（`resources/gpu-procs.ts`）。见 [GPU 共享](guides/gpu-memory-sharing.md)。
  - **CPU**：外部占用 = 实测使用中的 CPU − 活动 Run 已测用量 − 噪声余量；上升立即生效，下降按 30 s 衰减。
    空闲 Run 仍持有预算，但不能用预算抵扣外部负载。见 [CPU 调度](guides/cpu-scheduling.md)。
  - **内存**：可调度 = min(0.9 × 总量 − 活动预算, `MemAvailable` − 未实测预留)，未实测预留 = max(0, memGB − 已测匿名驻留)。
  - **设备**：探测 KVM、DRI、TUN、adb、串口。shared 类（KVM、DRI、TUN）只按存在性准入；exclusive 类只给一个 Run。
- **主机保护**（`hostProtection`）。数据盘少于 5 GB、文件系统报告 inode 耗尽，或本地 starting 数达到 `ORBIT_MAX_STARTING`（默认 4）时新任务等待。
  有 compose 项目的 process Run 在 shim 记录首个 `compose up` 成功（`compose/started`）之前也计为 starting，因为其 runner 在 Run 内构建与启动环境。
  `maxConcurrentDockerRuns`（`orbit config max-docker-runs`，默认不限）限制持有活动租约的本地 Docker Run 数（含启动与未确认清理），
  下个调度轮次生效。主容器与服务容器每次拉取或构建镜像均受 `ORBIT_IMAGE_DEADLINE_MIN`（默认 60 分钟）约束。超时后即使 Docker 正常退出也记为基础设施失败。
- **调度循环**（`Scheduler.pass`）：默认按显式 priority 降序、提交时间、ID 依次尝试；先本机，再在线 worker；
  都不能运行时记录按节点列出的排队原因（`Run.reason`、`Run.queue`）。无抢占，只影响准入。
  预检和调度共用启动与 Docker 并发限制，Compose 进程 Run 也占用 Docker 名额。调度先从候选索引读出有序快照，释放 SQLite 查询后分批解析。长队列可沿用本轮快照排除暂时不可行的请求，获租前仍按当前账本复核。
  当轮分段让出事件循环期间腾出的启动位留给下一轮从队首分配。历史决策按当时记录的策略和可选项读取。
  本机启动、远端派发和停止信号均在对应状态的最外层事务提交后触发。提交到 worker 前收到取消可以就地结束，提交结果不确定时保留租约并等待确认。
  调度与预检使用 worker 最近报告的租约，补入尚未上报的远端活动租约。只待同步记录的已释放租约不占资源。
- **固定配额** 在本机按启动时的链名单等分可租 CPU、内存和 Docker 名额。所有角色及清理中占用按活跃租约计入，准入快照 `admission.staticSplit` 由同一账本派生。框架插件可按链冻结实测进度和批次提示，恢复使用原快照。
- **[自适应并发](guides/feedback-scheduling.md#自适应并发)** 由 `ORBIT_ADAPTIVE_CONCURRENCY=1`（原 AIMD）、`2`（有界试探与冷却）、`3`（受限时加快低档恢复）、`4`（I/O 压力确认与双上限）或 `5`（共享排队归属与单槽恢复）独立启用，与固定配额互斥。每个 daemon 按本机已提交的评测与持租观测调整 Docker 准入值，配置值为硬上界，未配置时上界 48。只影响新准入，重启重置。窗口和派发上限分别进入 Run 事件与调度快照。
- **在线估时** 随 `workload.online` 启用。提交时冻结批次转移，获租前按共同放行时刻和链名，从本机已释放的成功 Run 记录派生同一份阶段耗时和后继估计。估计只进入决策记录，缓存可丢弃，恢复不改变请求身份。
- **[双上限](guides/feedback-scheduling.md#宿主与推理双上限)** 从同一活跃租约集合计数。所有 Docker 与 Compose 运行占宿主名额，默认同时占推理名额。只有本地 Trial 通过内置 SWE 独立验证计划与输入固定检查后可在 Run 上记录 `inferenceFree`。预检、普通提交、远端和不明角色按需推理处理。清理确认后释放。单机推理上限约束持租运行数，不改变服务端配置。
- **[共享推理排队与单槽恢复](guides/feedback-scheduling.md#共享推理排队与单槽恢复)** 由网关提供同口径的可选本地计数，缺失的归属保持未知。严格区分当前等待、过去峰值与连续等待。宿主侧只有可行的持续受阻需求可触发无完成样本的单槽试探，确认须有实际使用和进度。
- **[RSI 结构提示](guides/feedback-scheduling.md#结构提示与首次覆盖)** 随评测计划按批冻结，测量轮与改进深度独立。新策略只用同次放行、本链已释放的成功租约估算声明的下一阶段。首次解题获租由已提交的本地租约重建，失败不重置首次覆盖。独立验证不触发覆盖。`delivery-first` 根据现有 Trial 状态逐个 Job 计算剩余量，优先较早测量步的完整交付。估算不改变提交、验证或反馈消费。
- **[反馈排序](guides/feedback-scheduling.md)** 由 daemon 的 `ORBIT_SCHEDULING_POLICY` 显式启用。BenchJob 的可选 `workload` 随请求冻结并传给 Run，只对同优先级、未老化的可行本地队列给出顺序建议。框架声明的实测进度与可选耗时、后继预测相互独立。各策略只因自身所需信息缺失或冲突而保序。硬约束照常复核，实际选择与同状态各策略的回退原因随租约同事务写入，旧时间线可读。
- **排队容量保护**：等待超过 `ORBIT_QUEUE_GRACE_SEC`（默认 300 s）的请求在资源不足时，用联合分配器推算活动租约清理后的
  可容纳分配并保护该容量；每节点最多保护一个请求。保护只在本轮调度内以临时分配表示，不写租约、不承诺开始时间。
  同一份容量快照可复用角色约束完全相同的本机拒绝结果。等待原因未变且无新保护可申请时跳过重复更新。每次复核保护者，获租前仍重读 Run 与实时账本。
  反馈排序在探测后重读派发索引，获租前如有写入则复核参与排序的排队任务。手动挂起或已请求停止的 Run 退出候选和排队工时估计，也释放本轮静态份额保护。改派从受影响的决策开始重算，无关的队尾改派不阻塞队首。
- **资源归属**。新实例按主目录的真实路径生成 `orbit.home` 标签。升级时仍有活跃租约的实例沿用原路径生成的标签，直到清理完成。复制的状态目录不能接管原实例的活跃租约。
- **进程快照清理**。进程组和子资源已退出的 Run 可合并检查同时匹配 `orbit.home` 和 `orbit.parent` 的镜像，包含未命名快照。检查开始后才就绪的 Run 另查。仅确认所属快照已移除后才释放租约。
- **对账回收**（`runs/reconcile.ts`）：每 10 分钟（或 `orbit reconcile`）列出带本 home 标签的容器、网络与卷，只删除其 Run
  已结束且清理确认、或记录已不存在的资源。仅对疑似进程残留和无主租约补查快照。任何列表失败则整轮跳过。即使 Run 缺失或先前记录清理成功，本轮发现的相关资源也必须全部确认移除后才释放租约。恢复时在容器检查后重读 Run，保留并发写入的停止请求。
- **阶段计时**。时间线 v2（`GET /bench/jobs/:id/timeline`）从当前 Job 的所有尝试、Run、租约、事件、用量和报告派生。保留原字段，新增 `measurement` 与 `analysis`。本地租约按物理 Run 计一次，按计划 Trial 计算有效产出。缺失时长不补零。
- [测量、画像与回放](guides/scheduling-measurement.md)只读取既有记录。资源采样由客户端显式开启，框架改进与反馈由 SDK 调用方计时。画像按需生成，单 Job 校准和多链回放共用同一个离线事件循环。多链策略只读取已就绪任务、历史调度、当前占用和事前预测，后续批次在父批交付并经过改进延迟后开放。离线策略不参与 RunService 准入。
- `POST /bench/schedule-trace` 在只读工作线程中导出多 Job 租约、阶段、排队原因与可选调用计时。数据库快照在读取旁路文件前释放。Web 与 daemon 共用 [orbit.schedule](guides/schedule-trace.md) 校验，v3 分开记录互斥阶段、可重叠调用及未结束调用，兼容读取 v1/v2。

### 4.3 容器、服务与阶段

- **镜像选择**。主容器和服务共用准备流程，按解析或构建得到的镜像 ID 启动。仅在明确缺失时拉取。检查超时或返回无效结果时报告失败。复用构建需要完整的上下文摘要和匹配的 `orbit.build` 标签。忽略规则或检查上限使摘要不完整时，交给 Docker 构建。
- **并发构建**。同一 daemon 内完整摘要与目标标签相同的请求共享进行中的构建，等待者在使用镜像前复核各自的输入。最后一个请求取消或正常停机时停止构建或拉取命令。提供工作区的 Run 等命令退出再清理。
- **容器身份**。分开创建和启动容器，主容器 ID 落库后才按该 ID 启动。创建应答丢失时，按名称查找必须核对 home、Run 和创建事件序号。旧记录核对创建时间。仅创建的容器没有执行结果。
- **卷和标签**。创建服务卷后检查 home、父 Run 和本次准备事件的序号再挂载。删除自有容器时一并请求清理匿名卷，单独按标签回收命名卷。容器覆盖镜像继承的另一侧归属标签。旧容器有两个归属时，按父 Run 收尾前核对主容器身份，无法确定则保留租约重试。全局回收要求两者都允许清理。
- **停机与接管**。停机等待已发出的资源创建请求返回。启动身份写入失败且无法记录终态时，保留租约并重试接管原容器，沿用原始启动时间和已保存的停止请求。清理确认后才释放租约。

- **容器**：GPU 优先用 CDI（`--device nvidia.com/gpu=<UUID>`），否则 `--gpus device=<UUID>`，启动后核对映射与租约一致；
  没有 GPU 租约的容器设 `NVIDIA_VISIBLE_DEVICES=void`。默认以宿主 `uid:gid` 运行（`--root` 例外），`commandUser` 可只把主命令
  切到镜像内已有账户。Run 记录目录挂载为 `/orbit`。镜像本地不存在时先 pull，失败为环境失败；记录镜像内容 ID。
- **服务容器**（`RunSpec.services`）：Run 容器旁的附属容器，是同一 Run 的一部分。租约 = Run 资源 + 各服务资源；
  有服务的 Run 只在提交节点用 docker 后端运行。按依赖顺序启动（healthcheck 时等到 healthy），per-run 网络，
  标签 `orbit.parent=<run>`。暂停或自动重启中的服务不能满足依赖，收尾时仍异常则记入 `Run.services[].failure`（bench 记为 invalid）。
- **after 阶段**：主命令结束后在**同一容器**内运行，先采集命令留下的状态，再复制 `tests/` 等输入
  并按需切换网络。主命令以阶段脚本包装，退出码落文件，daemon 重启后接着等。Run 的 state/exitCode 只反映主命令。
- **hooks / mkdirs**：主命令结束后、采集前在主容器和服务容器执行的命令，失败只记事件。
  以 root 运行 CLI Agent 的 Docker 求解先用内置 hook 归还私有轨迹目录的所有权。该步骤含 Docker 派发，限时 300 秒。求解、判分与适配器自定义 hook 的时限各自不变。
- **结束阶段持久化**：`Run.phases` 按 quiesce → finalize → render → collect 记录进度与绝对 deadline；重启后继续、不重复已完成步骤；
  取消仍执行 finalize 与采集，只跳过 render。服务按逆拓扑顺序停止。租约直到主容器、服务、网络和卷确认删除才释放。
  hook、after 和 render 仅在首次确认容器中没有执行记录时派发。状态查询超时或返回空内容时，在原时限内最多再读两次，保留异常查询事件。

### 4.4 process 后端

原生进程组等待 daemon 把 PID、启动时刻和启动事件一并提交后才执行主命令。提交失败或放行前管道断开，包装脚本退出。

`backend: "process"` 让原生 runner 直接在宿主以独立进程组运行（cwd 为快照、project 或 Run 目录，HOME 为 Run 私有目录，
`CUDA_VISIBLE_DEVICES` 为租约 GPU）。PATH 最前面是 Run 私有的 docker shim（`executor/process/shim.ts`）：给 runner 创建的容器、网络、卷
和 commit 镜像加 `orbit.parent` 标签，把 `--gpus` 换成租约中的 GPU，有 auth 时注入 Agent CLI 与凭据挂载。`docker compose up/create/run`
由 shim 追加一个覆盖文件（`executor/process/compose.ts`）：所有服务、自有网络和卷加同样的标签，GPU 请求绑定到租约的 UUID，
无 GPU 的服务设 `NVIDIA_VISIBLE_DEVICES=void`；GPU 超出租约或存活项目声明的限额之和超过原始运行配置（无限额服务按 1 CPU / 1 GB）时拒绝。
绕过预留的 GPU 访问（`privileged`、`devices` 中的 GPU 设备或 CDI 名、无预留却用 NVIDIA runtime / `NVIDIA_VISIBLE_DEVICES` 选卡）一律拒绝。
同一项目的服务共用其卡；同时存在的多个项目只分到其他项目未占用的卡。同一 Run 的 compose 创建在 Run 级锁内依次规划，
项目在其容器存在或创建它的 shim 进程仍在运行时都算占用（覆盖容器出现前的窗口与前台 `compose run`）。
`composeProjects: sequential` 在前一项目的资源全部消失前拒绝启动下一项目，用于按阶段峰值预约。有 compose 项目的 process Run 计入
`maxConcurrentDockerRuns`。有 `auth` 的 process Run 还得到 `$ORBIT_AGENT_HANDOFF`（`executor/process/backend.ts` 的 `AgentHandoff`）：
CLI 挂载、Agent home、非密钥环境、私有密钥文件与 PATH 目录，供自行启动 Agent 的 runner 使用（如官方 Harbor 运行时）；文件本身不含密钥。
取消/超时先 SIGTERM，10 秒后 SIGKILL；进程组与带标签的资源都确认消失才释放租约。
排队取消先写入终态，启动进程前复核 starting 状态、活动租约和停止请求。daemon 重启后按 pid 和启动时间接管，恢复已持久化的取消或超时，必要时再次停止进程。process Run 只在提交节点运行。

### 4.5 快照、预检与证据

- **代码快照**按真实工作树路径复制 `git ls-files -co --exclude-standard` 选中的文件。若选区或基线差异会纳入 Orbit 状态，预检与提交均拒绝。
  仓库内的主 Dockerfile 必须随快照保存。本地和远端按 `code.dockerfile` 的仓库相对路径构建，外置构建目录记为 `null`，旧版缺省时兼容原路径。
  用副本、临时索引与独立对象目录生成相对 `HEAD` 的差异，保留原始字节和副本的可执行位。索引与新对象暂存于同一 Run 目录内的工作区外。子模块不递归，记入 `skippedSubmodules` 并提示。
- **运行前检查**：`RunService.preflight` 是提交校验的唯一实现；`POST runs/check`（`--check`）返回完整清单不建 Run。
  `--smoke '<cmd>'` 先用相同设置跑试跑 Run，成功才提交正式 Run（`parentId` 指向试跑），等待在 CLI 中进行。
- **失败也保留证据**：任何终态都先采集日志与 `$ORBIT_OUTPUT` 再清理；日志读到 EOF，截断必须标记。执行超时计时在确认退出后停止，
  收尾不计入执行时限。bench 只识别调度器的完整超时原因，不匹配日志中的 timeout 字样。
- **重启恢复**。某个容器检查失败时保留其租约，继续恢复其他 Run，仅重试失败项。超时沿用已存启动时间，缺失时优先采用可信的 Docker 启动时间。
  长期限分段计时。停止意图与对应事件一起提交，超时写入失败会重试，已保存的用户取消优先。
- **实测用量**（`Run.usage`，`executor/usage.ts`）默认每 10 s 采样 cgroup v2（docker）或进程组 `/proc`（process，含 `orbit.parent` 子容器），
  GPU 显存按 pid 匹配；记录峰值/均值 CPU、峰值内存、显存（合计与最忙单卡）、OOM。初始化零值不当作实测（`contracts/metrics.ts`）。
- **[采样配置](guides/sampling.md)** 由 daemon 启动时从 `sampling.json` 加载。活动 Run 共享节点和 GPU 探测，默认各 5 s。每 20 s 通过既有 Run 事件记录窗口统计，结束时补记尾窗。资源历史不作为准入依据。
- **指标读取**（`records.readMetrics`）：有界扫描 JSONL，限制指标名数、单行长度与点数（在线降采样，保留首末与极值），
  坏行计入诊断；读取失败不冒充空结果。
- **会话关联**：CLI 提交时识别调用它的 Agent（`ORBIT_AGENT` 或祖先进程中的 `claude` / `codex` 及其会话 ID）；
  Run 内 Agent 的会话随 Agent home 留在 Run 目录。两者都经 ATIF 转换后投影（§7.12）。

### 4.6 失败快照与续跑

`RunSpec.checkpoint { maxSizeGB }` 显式启用本地 Docker 失败快照（`runs/checkpoint.ts`）：命令非 0 退出且非用户取消时，
在 hooks / after 之前把可写层保存为 `orbit-checkpoint/<run>:saved` 镜像，并复制 `/orbit` 与项目工作区，移除凭据。
快照独占创建目录并检查镜像标签是否空闲，数据库提交后保留文件和镜像。正常停机等待快照完成，回滚与删除核对镜像 ID。
`orbit resume <id>` 在原 Run 清理完成后创建新的普通 Run（`parentId` 指向原 Run），续接原生 Agent 会话并沿用剩余时间预算；
不恢复进程内存或连接，新 Run 不自动计分。不支持 process、服务容器、外部可写挂载与远端放置。见 [checkpoints](guides/checkpoints.md)。

## 5. HTTP API、CLI 与 Web

`/api/v1` 按资源组织：`resources`、`doctor`、`ledger`、`runs`（含 `check`、`delete`、`submissions`、`:id/{cancel,note,wait,events,logs,
metrics,artifacts,files/*,diff,session,trajectory,resume}`）、`stream`（SSE）、`auth`、`notify`、`agents`、`policies`、`benchmarks`、
`bench/*`（§7）、`cluster/*`、`datasets`（§8）、`folders`、`trajectory/export`。路由在 `daemon/routes/` 注册，错误映射共用 `daemon/http.ts`。
CLI 命令与 API 一一对应，`--json` 输出供 Agent 使用。

- **运行订阅**按连接限制 SSE 待发送的更新。积压超限时断开该连接，工作台重连后补读当前快照，其他连接继续按顺序接收。
- **事件历史**。`GET /runs/:id/events` 保留 `after` 增量读取。指定 `limit` 时按序号升序分页，`through` 固定上界，`next` 用作下一次的 `after`，`offset` 在选定区间内跳行。
  `view=review` 附带区间统计和最近的生命周期事件，`view=samples` 只取资源采样。SQLite 的局部索引跳过采样，供生命周期和调度计时读取。
- **列表**按 `createdAt DESC, id DESC` 游标分页，返回 `{ runs | jobs, next }`；筛选在 daemon 中分页前进行。
- **评测摘要**通过 `GET /bench/jobs?view=summary` 读取，默认视图仍含完整配置。需要返回正文时，daemon 重新查询匹配项和顺序，只在内存复用未变的摘要和对应搜索文本，写入 Job 或 Trial 即失效。事务和只读连接直接查库。
  复用配置用 `view=methods` 读取完整方法、评测 ID、名称和基准名，沿用同一游标，跳过样本计划和 Trial 统计。
  `GET /bench/jobs/:id?view=job` 只读指定 Job 的冻结配置和元数据。默认详情仍含 Trial、方法统计和校准结果。
  `bench show` 文本表格使用 `?display=table`，非校准 Job 可省去当前批次计划和评审正文，保留重评历史。JSON 和 Web 仍请求完整详情。
- **条件读取**。评测摘要页、评测详情完整视图、`GET /bench/compare` 和 `GET /methods` 用服务实例、视图、查询条件和 SQLite 变化计数生成弱 ETag。工作台只为相同指标、分页筛选或相同顺序的 Job 发送 `If-None-Match`，匹配时返回 304 并复用当前页面的内存结果。事务内跳过复用。
- **评测等待**。CLI 通过 `GET /bench/jobs/:id?view=wait` 查询现有状态，运行中只读 Job 状态。结束时按 Trial 引用核对历次执行、重评、清理和持有的租约，通过后默认返回完整详情，文本等待同样可用 `display=table` 省去当前批次计划和评审正文。仅在事务外、SQLite 变化计数不变时短路已确认的等待状态。等待不会触发报告发布。
- **登录**：`orbit web --open` 用一次性 30 秒 code 换取 HttpOnly / SameSite=Strict cookie，浏览器参数不携带 token。
- **文件**：`files/*` 只发送输出根目录内的普通文件（`O_NOFOLLOW` + realpath 校验），以 `Content-Security-Policy: sandbox` 返回。
- **日志**：按字节偏移分页并脱敏；回复带不透明 `revision`，文件被恢复或重写时返回 `reset: true` 让客户端从零重读。
  process 日志在清理完成前仍可能含原始输出。分页和下载都必须过滤，凭据不可读时暂停读取和原始日志同步。
- **wait** 在 Run 终态且清理结束后返回。
- **删除**（不可恢复）只接受已终态且清理完成的 Run。属于评测的 Run 随 Job 一起删除。
  Web 和交互式 CLI 通过 `POST /bench/jobs/:id/delete` 提交确认时的 Run ID 集合与可选 Trial 数量。清单变化返回 409，需重新确认。显式 `--yes` 沿用原 DELETE 接口。
  一个删除请求的 Job、Trial、报告、Run 和关联记录在同一事务内删除。提交后清理目录和检查点镜像，失败项返回在 `leftovers`。
- **文件夹**（逻辑的，不搬文件）：Run 与 bench job 的可改 `folder` 字段；job 与它的 Run 总在同一文件夹。
  移动 Job 时按 Run ID 去重，与所属 Run 在同一事务中更新。新 Run 在接受事务中读取 Job 当前的文件夹。
  `orbit export <folder> <dest>` 将已终态且清理完成的 Run 逐个复制到私有临时目录，校验后再改名。根文件夹包含所有 Job 和 Run，索引记录未能导出的条目。
  导出开始时记录成员与文件夹，读取每条记录前复核身份和范围。范围内移动的 Job 和 Run 在导出副本中保留原文件夹。
- **Run 配置复用**：详情页导出完整 RunSpec，经 `orbit submit` 检查或新建 Run，不翻译成 CLI flags。
- **评测配置复用**：作业 Setup 页与 `orbit bench export-config` 导出实验配置（§7.8），`orbit bench rerun` 按其中的 `rerun` 重新提交。

**Web** 是本地 SPA，界面文字为英文，按任务组织：

| 组 | 页面（快捷键） | 内容 |
| --- | --- | --- |
| Evaluate | Evaluations（`g e`） | 首页（`/` → `/bench`）、新建、选择作业对比、报告与 Trial 复核、轨迹导出 |
| | Benchmarks（`g b`） | 产品目录（§7.8）与本地登记、校准、资源准备 |
| | Agents（`g a`） | Agent 定义、能力（声明／接线／有效证据三态）、凭据与 Agent × Benchmark 兼容矩阵 |
| Operate | Runs（`g r`）、Resources（`g s`） | Run 列表与详情（日志、指标、产物、diff、轨迹、事件）、GPU/设备/租约/队列/worker |
| 底部 | Settings（`g p`） | 本地存储、环境检查、凭据与通知（Web 不录入密钥，添加只走 CLI） |
| 快速跳转 | Setup history（`g m`）、Compare runs（`g c`）、Overview（`g o`） | 评测设置历史（§7.2）、Run 对比（归属 Runs）及工作区活动。保留 `/configurations`、`/methods` 和 `/overview` 旧链接 |

Web 的共同规则：读取失败保留上次数据并标明接收时间与重试入口，不显示为空结果；读取正常时只显示更新时间与图标刷新；筛选、选择和分页状态保存在 URL；
隐藏标签页暂停轮询；大日志、长对话与长轨迹用虚拟列表并设缓冲上限；产物与 Markdown 不执行 HTML 或脚本。
Trial 页的标签由 adapter 的 `review` 决定（§7.5），按证据形态而不是 benchmark 名称选择视图。
顶栏只放导航；页头右侧放主要操作，少用与破坏性操作收进 More。`role="alert"` 提示为失败色，警告用琥珀色，其余为信息色。字号、字重与圆角只用 `styles/tokens.css` 中的刻度。
指定报告版本后，成绩、Trial、关联运行证据与作业轨迹导出遵循同一版本。无法核对的证据标为缺失。报告 JSON 下载到浏览器，轨迹由 daemon 写入新目录。

## 6. Agent 与认证

实现由 Agent 定义或候选源码提供，本次选用的配置由 `Method` 表达。H₀、H₁ 由框架指定。有效参数、逐任务兼容与版本复测的后续设计见 [D1](architecture.md#d1-harness)。

**Agent 定义**（`contracts.AgentDefinition`）：Orbit 能驱动的每个 Agent CLI 都是一份声明，内置在 `harness/definitions.ts`，
用户定义在 `~/.orbit/agents.json`。Agent 名关联 auth profile 的 `harness`、评测配置的 `agent` 和会话的 `harness`。判断被测版本还要核对 §7.2 的配置修订及其覆盖范围。

```
{ name, description?, install, auth, command, env, capabilities, verified, origin }
```

- `install`：`host`（只读挂载宿主 CLI）| `install`（在容器内跑安装脚本）| `image`（任务镜像自带）。
- `auth`：支持的 `kinds`（login / api-key / relay）、每种 kind 的密钥变量名、base URL / model 变量与 CLI 的 home 目录。
- `command`：`run` 与可选 `resume` 的 argv 模板（占位符 `{instruction}` `{model}` `{effort}` `{session}` `{home}`，不是 shell 字符串），
  会话轨迹位置，以及 MCP 接线方式（`claude-json` / `codex-toml` / `none`）。
- `capabilities`：`oneShot` / `multiTurn` / `mcp` / `gui`，提交 bench trial 前与 benchmark 的 `requires` 比对。
- `verified`：本机真实跑出过预期结果。

内置 12 个定义：`codex`、`claude-code`（有专属配置写法），以及 `pi`、`opencode`、`kimi-cli`、`gemini-cli`、`aider`、`goose`、
`qwen-code`、`copilot-cli`、`mini-swe-agent`、`dsh`（纯数据，走通用路径；命令行对照 Harbor `agents/installed/` 核对）。
内置名由注册表统一保留。`orbit agent ls|show|add|rm|check`；`orbit doctor` 报告每个定义的可用性与版本。
宿主 Codex 版本探测与安装校验使用临时 `CODEX_HOME`，正常停机等待在途探测清理。Codex 和 Claude Code 的版本输出为空或探测失败时报告不可用。

**CLI 版本**（`harness/versions.ts`）：`Method.agentVersion` 固定一次评测使用的 CLI 发行版，经 `RunSpec.agentOptions.version` 传到 Run 启动；
注册表把它解析为带 `version` 的定义（不落盘）。精确身份按实际 CLI 内容或安装脚本计算，同一个程序显式选定相同版本时身份不变。`host` 的 codex / claude-code 使用
`<data>/agent-versions/<agent>/<version>` 中由 `orbit agent install`（process Run，npm 不跑包脚本，安装后核对 `--version`）装好的版本，
默认 CLI 恰为该版本时直接用默认 CLI，否则拒绝提交；`install` 型把安装脚本中的 `@latest` / uv 包名改为指定版本；其余定义拒绝固定版本。
未固定时仍按 §7.2 记录提交节点的 `cliVersion`。daemon 以 health check `bench.agentVersion` 声明支持，旧 daemon 不接收带版本的方法。Python SDK 在预检与生成或复查票据时核对 CLI 计划中的版本检查能力和逐方法版本。

**Auth profile**（公开字段不含密钥）：`{ name, harness, kind: login | api-key | relay, baseUrl?, model?, env, hostNetwork, secretHint }`，
保存在 `~/.orbit/auth.json`（0600）。密钥只经本机 HTTP 提交一次（CLI 从 stdin 或环境变量读取，不走 argv）。注入由 kind 与定义决定：

| Agent / kind | 容器内 |
| --- | --- |
| codex login | `$CODEX_HOME/auth.json` 为登录态副本；结束后若 token 已刷新则写回 profile |
| codex api-key | `$CODEX_HOME/auth.json` = `{ OPENAI_API_KEY }` |
| codex relay | `$CODEX_HOME/config.toml` 定义 provider，密钥经环境变量 |
| claude-code login / api-key / relay | `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` |
| 其他 Agent | 定义中的 `secretEnv[kind]`、`baseUrlEnv`、`modelEnv` 与 `home` |

密钥通过 0600 的 `--env-file` 传给容器，启动后删除；结束后删除容器内写下的凭据文件；日志按全部密钥脱敏。
`orbit auth test <name>` 使用登记的 Agent 命令模板提交一个真实的小 Run 验证 profile。

**Harness**：`RunSpec.auth` 指定 profile 时，`prepareAgent` 按定义挂载宿主 CLI（codex 为静态 musl 二进制，Claude Code 原生二进制需 glibc）
或执行安装脚本，并在事件中记录版本。Agent home 在 `/orbit/agent/<name>`，会话随 Run 保留。容器本身就是沙箱：codex 用
`--dangerously-bypass-approvals-and-sandbox`，claude 用 `--dangerously-skip-permissions`。与 Harbor 的已知差异：Orbit 不默认开启 Codex
`unified_exec`，指令走 argv、输出为文本；与 Harbor 对齐的跑分要记下这些条件。

**通知**（辅助，维护不扩展）：webhook 与飞书应用目标；Run 或 group 结束时推送摘要，发送失败不影响 Run。

## 7. Benchmark 评测

### 7.1 模型

```
Configuration = Agent definition + model + effort + auth + optional bundle, or Policy snapshot, or external entrypoint / candidate
Benchmark     = tasks + per-task environment + instruction + verifier + aggregation
Trial         = (task × seed or frozen sample) × Configuration → solve → verify → score
Outcome       = { execution, evaluation: valid|invalid|unknown, score?, maxScore, metrics?, failure?, issues[], episode?, review?, cleanup }
```

**评测配置**（兼容类型 `contracts.Method`，API/CLI 中仍叫 `method`）：
`{ name, agent, auth?, model?, effort?, bundle?, policyRef?, policySnapshot?, entrypoint?, config?, passEnv?, candidate? }`。
`agent` 是已注册的 Agent 名，或保留名：`external`（adapter 解释的 `entrypoint` 或 §7.11 的 `candidate`）、`oracle`（参考解）、`empty`（不作答）、
`policy`（独立具身策略，§7.10）。提交前检查 Agent 已注册、auth 的 harness 与 kind 匹配、能力满足 benchmark 的 `requires`。
`install` 型 Agent 在 solve 命令前安装，时限 `ORBIT_AGENT_SETUP_TIMEOUT_SEC`（默认 900 s），失败归为 `agent_install` 并跳过 verify。
`bundle`（AGENTS.md / CLAUDE.md、skills）复制进 Agent home，内容摘要参与配置版本；提交可带 `expectedBundleDigests` 防止运行旧修订之外的内容。
核心不实现新的 Agent 循环。

### 7.2 登记、作业与 trial

- **登记**：`~/.orbit/benchmarks.json` 存 `{ name, adapter, path, config, env, passEnv[] }`。`adapter` 为内置名（`harbor`、`asi`、`manifest`）
  或适配器可执行文件的绝对路径；登记的 `passEnv` 只给验证阶段（独立 verify 或 `after`）。登记时先调用一次 `tasks`，失败不保存。
- **内容固定**。可信适配器可在 `tasks` 返回 `contentFiles`。daemon 对声明的共享文件、任务输入、题目描述与评分条件计算 `benchmarkContentDigest`，与登记配置摘要分开。请求可带 `expectedBenchmarkContentDigest`，排队后的 Run 仅复核共享和本次选中输入。
  有摘要的作业只与相同内容配对。复核失败的作业不作为其他作业的可比证据。旧记录不补填版本。范围和限制见 [RSI 指南](guides/rsi-evaluation.md#benchmark-content)。
- **Job / Trial**（sqlite `bench_jobs`、`trials`、`trial_runs`）：每个 trial 独立推进 `pending → solving → verifying → done`。
  新 job 保存登记快照 `benchmarkSnapshot` 与适配器 `capabilities`，执行、重启恢复与重查都用同一快照。
  独立验证按需提交 solve 和 verify Run（`group = bench-<job>`，tags `{bench, job, trial, phase}`，verify 的 `priority = 1`）。
  共享环境通过 solve Run 的 `after` 验证。具身合批可让多个 Trial 共享 solve（§7.10）。Run 数不能用来推断样本数。
  每个新 Trial 记录 `verification: { by: orbit | runner, environment: shared | separate }`：适配器在 solve 回复中声明
  `verification.by = runner` 时，可信上游 runner 在 solve Run 内验证，Orbit 直接从 solve Run 评分，不提交 verify Run，也不允许重评。
  solve Run 的 `verification` 标签保存该声明，重启后认领未关联的 solve 时据此恢复。runner 验证的 solve 保留适配器给出的 Run 时限
  （runner 已把时间预算用于自身的 Agent 阶段，并为准备与验证留出时间）。
  `BenchService` 监听 Run 变化推进，daemon 重启后从库中恢复。adapter 调用在后台依次进行，不阻塞 API。
  daemon 按数量和总字符数限制只读执行计划缓存。超大计划单独保留。写入、删除或合并 Job 时对应计划失效。事务和独立只读连接直接查询数据库。
  存储暂时不可写时保留已接受的 Trial，从上次提交的状态继续推进。评分结果提交后才追加 Run 指标。
  取消 Job 时同步提交待停队列成员的 `stopRequested`。调度跳过这些成员，重启恢复未完成的停止。已运行的任务仍走原有停止和清理流程。
- **请求预检**。`GET /benchmarks/:name/tasks?method=...` 标记逐题限制。`POST /bench/jobs/check` 与提交共用 `freezePlan`，核对任务、能力、安装、profile 和固定身份，返回任务集与配置修订。预检不登记请求或占用资源，提交时重查。
  新请求在列举任务前拒绝提交顶层和方法上的未知字段，避免误选全部任务或丢失版本约束。适配器选项、历史记录与已受理请求的回执保持兼容。
- **提交身份**：`BenchJobSubmission.requestId` 与 Run 创建身份同一语义（§4.1）；`GET /bench/submissions/:requestId` 精确查询。
  普通评测与校准复用同一 ID 提交不同输入时均返回 HTTP 409。冲突请求无法通过该 ID 认领已有作业。
  Python SDK 在保存票据前将规范化的请求 ID 交给 CLI 离线校验。请求 ID 不参与提交内容的摘要。
  已受理后的等待错误用 `wait_failed` 并保留作业 ID。SDK 在首次确认时保存隐式全选的任务范围。首次追加任务时，Job 保留原始 `submittedTaskSet` 供回执丢失后核验。见[提交恢复](guides/evaluation-recovery.md)。
- **任务集冻结**：`orbit bench split` 按 SHA-256(seed, suite, task) 确定性生成 evolve/gate/final 任务文件与 `split.json` 清单；
  `bench run --tasks-file` 提交时 daemon 校验原始字节哈希、清单与重算的划分摘要，job 保存 `taskSet` 与已验证原文。见[任务集](guides/task-sets.md)。
- **配置版本与来源**（`MethodRevision`，`harness/revision.ts`）：提交时保存每个配置的 `revision` 与 `basis`（Agent、模型、effort、
  凭据类型、CLI 版本、bundle 摘要、Policy 快照、external 入口或候选摘要）。凭据值不进入摘要。
  external（含候选）、缺少可用版本或模型的 CLI、缺少必要信息的旧记录标 `approximate`。现行修订未固定 CLI 启动模板或候选挂载内容。
  **精确身份**（`MethodRevision.identity`，`harness/identity.ts`）与 `revision` 并存。配置历史优先按 exact 身份分组，缺失时沿用旧修订。`identity` 按内容证明同一性，
  覆盖 Agent 定义（不含展示字段）、宿主 CLI 与其 Node 运行时的字节、凭据 profile 的端点（凭据类型、`baseUrl`、默认模型、非密钥变量、host 网络）、bundle、模型、effort、凭据类型，候选的源码、命令、变量名与每个运行时挂载的内容
  （`lib/path-digest.ts`：相对路径、可执行位、字节与链接目标，与宿主位置无关）。安装型/镜像型 Agent、external 入口、超限或不可读的目录使其 `exact: false` 并给出原因。
  `expectedIdentities`（`--expect-identity`）不一致或不精确时拒绝提交。daemon 在 `/health` 的 `checks` 中报告它执行的请求检查；
  daemon 未报告身份检查时，`bench run --expect-identity` 和带身份约束的 `bench submit` 在提交前拒绝。Python SDK 在离线计划阶段核对 CLI 支持身份检查。
  Orbit 启动 CLI 时以 Method 的模型优先于 profile 默认值，命令、认证环境和续接会话共用生效参数。自管命令的 adapter 负责自身选项。
  候选挂载在 solve RunSpec 中以 `Mount.digest` 固定，Agent 定义、宿主 CLI、Node 与端点以 `RunSpec.agentPin` 固定，启动前再核对，不一致则不启动（判为 infra 无效）。
  可选 `lineage[method].parentRef = { job, method, identity }` 指向一个精确父版本，子版本须有不同的精确身份。保留原有 parent、note、informedBy。`expectedRevisions` /
  `--expect-revision` 在创建 job 前校验。见[配置历史](guides/configuration-history.md)与[评测历史](guides/evaluation-history.md)。
- **任务资源文件**（`bench/library/resources.ts`）：`orbit bench add --resources <file>` 登记 `{ version: 1, default, tasks: { <task>: {...} } }`，
  只覆盖 solve Run（任务条目 > default > 适配器；CLI `--timeout` 最优先），提交时解析后的值冻结进 `BenchJob.resources`。Orbit 从不写这个文件。

### 7.3 结果判定与聚合

**Outcome 判定**（`bench/classify.ts`），执行、评测、清理分开：

| 情况 | evaluation |
| --- | --- |
| solve / verify 取消或 lost，job 取消 | unknown |
| solve 未启动（镜像、租约、认证失败） | invalid（环境问题） |
| solve 失败或超时 | 照常 verify（方法的结果；超时记入 issues） |
| solve 被 OOM 杀（资源申请问题；仍 verify 并保留分数） | invalid |
| Agent 从未得到成功模型回复，且以明确的认证、额度、模型不可用或连接错误结束（`sessions.runAgentFailure`，结构化错误码优先） | invalid，跳过 verify（显式 rescore 时照常评分） |
| Agent 在会话创建前因配置不可读退出 | invalid / `infra` |
| verify 未启动、超时、OOM，没有分数，或适配器判为无效 | invalid |
| adapter `score` 失败（`scorer_error`）或 Orbit 评分路径异常（`infra`） | invalid |
| 其余 | valid |

- `Outcome.failure` 是封闭枚举（`env_start`、`env_step`、`reset_failed`、`sample_rejected`、`policy_start`、`policy_act`、`server_unreachable`、
  `call_watchdog`、`resume_failed`、`scorer_error`、`judge_unavailable`、`model_unavailable`、`budget_exceeded` 等）。用户文本、工具输出、
  非零退出本身都不能作为模型故障证据。
- **指标**（`contracts.MetricSpec`，规则只在 `contracts/metrics.ts`）：适配器在 `tasks` 回复声明至多 20 个指标（至多一个 primary），
  `score` 回复给出每个 trial 的值。内置指标 `score` = `100 · score / maxScore`（%）始终存在。
- **Orbit 有效口径**：只用 valid trial；先在每个任务内对 seed 取均值，再对任务取均值；标准误按任务聚类，给出 95% CI。
  跨 job 对比给出全部均值、配对均值和相对基线的配对差（CI 不含 0 才判为更好/更差）。指标单位或优化方向冲突、基准不同且缺少共同内容摘要时，只保留各列结果和不可配对原因 `unpairedReason`。参照 Anthropic《A statistical approach to model evaluations》。
  标准比较与版本历史按指标核对实际参与计算的样本。冻结计划还须匹配执行预算和批次条件。身份缺失或不一致时仅保留各列结果。
- **官方口径**：adapter 声明的 `OfficialRule`（`errors: exclude|fail`、`unit: sample|task`、`failValue`、`metric`）在提交时冻结，
  在 job × method 层计算并与 Orbit 口径并列显示、分别命名；有样本未计入即标 `partial`。不以重算值冒充官方分数。
- **采用关系**。独立计划样本进入统计，同条件重试和重判不增加分母。报告中 `attempt` 为 Trial 内执行序号，`scoring` 为本次执行内评分序号，均从 1 开始。Run 与单个或同批所有 Trial 的关联在 Run 接受事务中写入。
- **报告修订**。末个 Trial 和 Job 的 `reportDue` 同事务写入。[发布器](evaluation-engine.md)等待本次采用的 Run 终结与清理，按 `(job, revision)` 追加裁决快照并原子清标。清理失败或已引用 Run 缺失时标记 `deliverable=false`。费用后到不改版。
  同一 Run 事件或一次重启修复中，同一 Job 的清理更新可合并触发发布。等待列表仅用于推迟发布，写入前须按当前 Trial 与 Run 重建完整报告。
  清理等待期间，发布器可先复查一个阻塞 Trial 当前采用的 Run。此提示只驻留内存，正式发布仍按完整 Trial 集合核对裁决、费用与清理状态。
- **恢复与读取**。启动和定时只补发待发项，待发期间阻止覆盖结果。GET 只读，`orbit bench report JOB_ID --latest --json` 在结果未就绪时返回 `null`，历史版用 `--revision N`。
  发布失败按 Job 退避重试。校准重试读取持久状态，结算提交后再解除预算定时器，自动重判与尝试标记同事务提交。
- **报告历史**。`GET /bench/jobs/:id/reports?view=versions` 仅返回已发布版本的元数据和各方法计数。CLI 表格和 Web 选择器共用这份摘要，`--json` 和无参数 API 仍保留全部正文。
- 证据信任：产物区分生产者（agent / sidecar / verifier / monitor）与信任级（trusted / self-reported）；可信证据由 service 或 verifier 写出并核验。

### 7.4 重评分、归并与用量建议

- **自动重试**。daemon 的 `ORBIT_BENCH_SCORER_RETRIES` 默认关闭，可设为 1 或 2。仅运行中的非校准、非批处理任务在求解成功、清理完成且评分为 `invalid/scorer_error` 时重试。独立验证复用解答，历史评分用 `automaticRetry` 标记，取消仍跟随作业。由 runner 验证时会消耗新的求解预算，旧尝试保存在 `priorAttempts`。有效零分、显式重评与共享 after 阶段不触发重试。

- **重新评分**（`orbit bench rescore`）：不重跑 Agent。对已结束 job 中 solve 输出仍在本机的 trial，把当前 verify 与 outcome 移入
  `Trial.history`，由同一状态机提交新的 verify Run。当前结果始终是最新一次。shared verifier（after 阶段）的 trial 不能重评。
  HTTP 重评只接受 JSON 请求体中的 `tasks`、`methods`、`trials`。空请求仍表示全部。查询参数、非法 JSON 和未知字段在重评前拒绝。
- **重试归并**（`orbit bench consolidate <job> [sources...]`，默认只预览，`--apply` 携带预览 `digest` 执行）：来源 job 须同 benchmark、
  配置版本、options 与指标，按 task × method × seed 对齐。原则是**有效重试只替换无效位置**，不覆盖真正有效的成绩（包括 0 分），
  不从多份有效成绩中挑选。预览摘要绑定目标与来源的报告修订、待发布状态和原始 Trial，重评分后须重新预览。归并前重新复核 solve 的模型访问故障，可把旧 valid / unknown 改为 invalid（原始分数保留）。
  显式选项：`--replace-failed`（采用 solve 正常成功的新尝试替换 solve 失败的位置，不按分数选）、`--prune-invalid`、`--append-tasks`、
  `--allow-transport-differences`（只放宽代理与 hostNetwork 差异）。默认归档被替换尝试、来源和旧验证。显式裁剪不重排尝试或评分序号。
  预览和应用都要核对每个 Run 的全部 Trial 归属。采纳重试、移除来源 Job、删除淘汰的 Run 记录和标记待发布报告使用同一事务，提交后才发布新报告并清理文件与镜像。
- **用量建议**（`orbit bench usage <job>... [--suggest]`）：汇总 Agent 配置 solve Run 的实测峰值（不含 oracle/empty），多 job 须执行条件一致。
  RAM 建议 = 峰值 × 1.2 向上取档，OOM 时建议超过失败限制；调低 RAM 须有至少两个成功且有采样的 Run；超时建议 = 最长耗时 × 1.5。
  含服务容器时不对主容器 CPU/RAM 做增减建议；GPU 只建议提高门槛，不建议数量或自动共享。`--suggest` 只打印资源文件片段，不写回。

### 7.5 适配器协议（protocol 1）

内置与外部适配器只有这一种机制（`bench/library/adapter-client.ts` 调用方、`bench/run-spec.ts` 组装 RunSpec，`bench/adapters/handlers.ts` 内置一侧，契约 `contracts.Adapter*`）：

- **调用**：daemon 执行 `<adapter> <op>`（内置为 `orbit __adapter <name> <op>`），cwd 为 benchmark 目录，stdin 一个 JSON 请求，
  stdout 一个 JSON 回复，退出码非 0 即失败。环境只含基本变量、`ORBIT_ADAPTER_PROTOCOL=1` 与 `PYTHONDONTWRITEBYTECODE=1`，daemon 的密钥不传给适配器。
  每次调用 120 s 超时，超时整组终止。
- **操作**：`tasks` → `{ tasks, metrics?, capabilities?, official? }`；`solve` / `verify` → `{ spec, issues? }`；`score` →
  `{ score, maxScore?, invalid?, issues?, review?, metrics?, failure?, episode? }`；可选 `validate-plan`、`validate-seed-submission`
  （在 `tasks` 回复中声明后才调用）。请求含 `benchmark`、`trial`（id、task、method、seed、options、timeoutMin、resources、私有 `staging`）
  以及 solve / verify 的 Run 记录与输出路径。
- **Run 描述**：适配器只生成 RunSpec 字段、读文件，不提交 Run，不判定取消、超时或未启动。不能设置 Orbit 自己管的字段
  （name、group、project、snapshot、auth、agentBundle、parentId、priority、passEnv 等）；`command` 与 `agentTask: { instruction, input?, tools?, wrapper? }`
  二选一。CLI solve 可用 `agentTask`，由 Orbit 渲染命令并设置 auth、bundle 与网络。`tools` 最多 8 个 stdio MCP server。
  external 候选必须用 `agentTask.input`（§7.11）。oracle、empty 与无候选的 external 只用 `command`。verify 不能请求 Agent。显式 `network: false` 不被覆盖。
- **capabilities**：身份（`identity`）、六维分类（`taxonomy`）、支持的配置（`methods`；`cli` 表示所有 Agent CLI）、`requires`
  （`oneShot | multiTurn | mcp | gui`）、固定条件、二元/标量成绩、重查语义、`calibration` 期望、`parity` 证据、`candidateProtocol`、`embodied` 语义、
  `solveBackend`（solve 固定用 process 时，容器内安装的 Agent 在提交时被拒）等。任务可用 `methodLimit` 声明比 benchmark 更少的配置种类及原因，
  提交时逐任务 × 配置检查。daemon 在提交时据此检查，Web 不按 benchmark 名称猜能力。
- **review**：告诉 trial 页展示什么——`files[{ label, phase, path, kind?, fallback? }]`、`items`（逐条 rubric）、`details`。
  `kind` 是封闭集合：`markdown | image | video | text | json | table` 与专用视图 `trajectory | episode | conversation | tests`（CTRF）。
  样式由 Web 决定，adapter 不能传 HTML / CSS。专用视图的数据形状在 `contracts/trajectory.ts`（`GuiTrajectory`、`EpisodeTrajectory`、`ConversationTrajectory`）。

### 7.6 接入方式

原则：**跟随 hub 与事实标准，不逐个手写、不自造协议**。任务格式 → Harbor；GUI 交互 → CUA-Lite canonical tool call 与 MCP computer-use；
具身 Policy → 独立语义契约与模型原生 connector；具身 coding agent → EFE `/spec /observe /submit`。新 benchmark 优先选表中靠前的方式：

| 方式 | 适用 | 新 benchmark 需要做的事 |
| --- | --- | --- |
| `harbor` | 已是 Harbor 格式，或 hub 可导出 Harbor | `orbit bench add --adapter harbor -c harborPython=<绝对路径>`，分方法核对任务覆盖 |
| `manifest` | 有镜像、入口命令、结果文件 | `orbit-bench.yaml`（`bench/adapters/manifest.ts`）：镜像、任务枚举、运行命令、角色资源、结果解析、上游错误 → `FailureKind`、官方聚合 |
| `sdk` | 需要交互桥或可信 sidecar | 基于 Python SDK `examples/sdk/orbit_bench`（service 框架、证据签名与复核、失败映射、readiness），只写环境启动与读结果 |
| `native` | 必须保留上游 runner 或原生仿真协议 | 内置包装（ASI）或原生具身 adapter（§7.10） |

接入方式与任务交互要求分开判断。同协议接入优先复用 `agentTask`，按品牌绑定上游脚本的组合须标明限制。所有方式复用 §7.5 和同一条 Run 执行路径。做法见[接入指南](guides/bench-adapter.md)与[发现与接入](guides/benchmark-onboarding.md)。

- **Harbor 适配器**（`bench/adapters/harbor/`）只运行官方 Trial。`task.ts` 和 `compose.ts` 读取元数据，检查方法、验证模式和资源需求。Harbor 执行原始任务，管理 Compose、网络策略、产物传递和验证。`extensions.ts` 处理 EFE、TextArena 的补充证据。
  主指标 `resolved` 是满分任务的比例。登记允许的偏差（如 `gpuTypes=any`）写入任务标签 `deviations` 和 trial 的 issues。
  单步任务只从任务自身的公开指令生成 `public.prompt`（单文件至多 128 KiB，每次列表合计至多 32 MiB），不截断。解题和独立验证分别核算启动时间与各自的 Compose 服务。
  内置登记要求 `-c harborPython=<绝对路径>`，保存 `runtime=official`。桥接登记须显式指定这两项。
  新建评测及提交预检要求内置 Harbor 的解释器在 daemon 主机上可执行。检查保留虚拟环境路径，不启动解释器。
  每次尝试在一个 process Run 中调用一次官方 Harbor `Trial.create()/trial.run()`（`bench/adapters/harbor/official-runtime.ts`，
  `assets/python/orbit_harbor_trial.py`）：租约取解题环境（含 compose 与 Harbor 出口侧车）与独立验证环境的较大者，
  `composeProjects: sequential`（多步任务的独立验证与解题环境并存，取两者之和并用 `concurrent`），runner 在 Run 内验证；
  runner 报告 Harbor 记录的全部异常（trial 级与各步）及 `reward_valid`，任一异常未被 Harbor 错误策略收录或无有效奖励、或 Harbor 判奖励无效时记 invalid，验证模式须与任务一致。
  经 `orbit` 连接器运行的 Harness 在 Agent 阶段被停止（`AgentTimeoutError`、`NonZeroAgentExitCodeError`，Harbor 仍保留奖励）时，
  其会话须有模型应答，否则记 invalid（`model_unavailable`）；会话不可读时保留 Harbor 判定并注明。各步验证模式按 Harbor 解析（步内模式 >
  步内环境 > 任务模式），各步模式不一致或步内自带验证环境（租约未覆盖）时不支持，否则 trial 记录各步共同的模式。Orbit 拒绝 [0, 1] 以外的奖励。`bench/adapters/harbor/reward.ts` 统一识别奖励中的 `infra_error` / `grader_error` 和校验器日志中的上游故障。官方运行时仅在 Trial 顶层 `verifier/` 有奖励文件时执行这项补充检查。
  官方运行时下带 MCP server 或 skills 的任务只接受 oracle / empty（`methodLimit`，连接器尚未传递），solve 为 process（`solveBackend`），
  解题与验证环境声明不同 `gpu_types` 的任务不支持。委托给内置 Harbor 适配器的适配器须剥离其 `official`，自行声明口径。
  oracle / empty 用 Harbor 的 `oracle` / `nop`；CLI Agent 由 runner 中的 `orbit` 连接器（Harbor `import_path` agent）执行：Orbit 照常渲染该 Harness 的 argv、
  认证与 bundle，连接器经 `$ORBIT_AGENT_HANDOFF` 把 CLI 与 Agent home 上传到 Harbor 环境、以 Harbor 的指令运行、再取回 home，原生任务与 Harbor 任务因此运行同一 Harness。
  失败不切换运行时；Harbor 的官方口径（mean reward，无奖励计 0）声明为 `official`。
  Harbor 取消 CLI 执行时，连接器先核对本次启动标识与独立进程组，再立即发出终止指令并取回轨迹。解题时限不变，Docker 取消确认另限 120 秒。启动器消失不能证明子进程已停止。未确认停止时禁止判分，按运行异常处理。
  五个直连与三个桥接配方都要求 `harborPython`，探测并固定 `harborVersion`，版本不符时终止。源码登记注明 Git 修订，官方 Trial 的任务摘要取自其锁文件。
  桥接只补充上游要求的配置、镜像与判分，保留官方 Trial 的无效判定。自行验证的可信进程 runner 从 `passEnv` 解析判分变量，Agent 使用独立的交接文件。
  旧登记须重新登记后再提交。旧作业沿用冻结快照，报告与产物可读。内置 Harbor 与随包桥接均不支持 `rescore`，在修改已有裁决前拒绝请求。
- **ASI 原生包装**（`bench/adapters/asi.ts`）：solve 以 process 后端运行原生 runner，verify 运行原生 scorer；拒绝已知不兼容的上游版本，不 monkey-patch。
- **外部适配器示例**在 `examples/bench-adapters/<benchmark>/`，每个 README 写明该 benchmark 的协议、条件与已知限制。

### 7.7 描述与验证一个 benchmark

每个 benchmark 只用三件事描述，不叠加其他分级：**六维分类**（§7.8）、**接入方式**与执行形态（§7.6、§7.9）、**校准记录**。
接入新 benchmark 需要说清：

```text
identity     原始任务来源 + 版本 + 任务/实例 digest；包装改变了考题时，包装本身是 identity
io           输入输出、可见信息、工具与动作权限、结束信号
environment  组件及归属、就绪 / 复位 / 停止 / 清理、隔离范围
resources    按角色的 CPU / 内存 / GPU（型号、显存）/ 磁盘 / 设备 / API 配额 / 时钟预算
scoring      原版 scorer + 版本 + 输入证据 + 指标单位与方向 + 官方聚合与缺项规则
validity     原版错误 → 封闭失败类型；任务失败与设施故障的边界（设施故障不得记 0 分）
trajectory   原生格式 + 统一索引映射 + 完整度 + 产生者与信任级
calibration  empty / oracle / 重复的期望，及其依据
```

- **校准**（`orbit bench calibrate <bench> [--sample N]`，`POST /bench/calibrations`，判定在 `contracts/calibration.ts`）：抽样任务（按 suite 轮转）
  跑 empty 与 oracle × 2 seed，逐项判 passed / failed / not_run——全部完成、全部 valid、empty 最低分、oracle 满分（无参考解时省略）、
  重复一致、清理确认、从保存证据重评分数不变。期望可由 `capabilities.calibration` 声明。校准作业由 `BenchJobSpec.calibration` 标记，
  报告按需从 trial 计算。**"已接入"以校准报告为准**；与官方结果的对照按需人工完成，记入 `capabilities.parity`，不作为等级。
- **覆盖**（`orbit bench coverage`）：按 suite 统计 supported 与不支持原因；supported 只表示能在其条件下运行，不等于已校准。
- **登记前检查**（`POST /benchmarks/check`，`bench add-file --check`）：复用登记校验与 tasks listing，不写登记、不建 Run；
  `--create-only` 拒绝重名。检查会在 daemon 主机执行 adapter 代码，只用于可信定义。
- **教学模板**（`orbit bench init <name> <dir> [--template adapter|manifest]`）：生成 CPU 合成任务与协议入口，不登记、不运行；
  模板校准只证明接线，不能表述为真实 benchmark 校准。

### 7.8 分类、产品目录与资源准备

- **六维分类**：领域、任务类型、评测目标、接口与模态、环境与交互条件、评分方式。六个独立维度，各有受控词表，可多选；
  运行时词条与匹配函数在 `contracts/taxonomy.ts`，契约 `BenchTaxonomy` 拒绝词表外的值。分类单位是具体 task/variant；
  同一子字段 OR、不同子字段 AND，联合筛选必须由同一个 task/profile 满足。未声明、明确未知（`null`）与明确为空（`[]`）分开。
  分类不改变准入、评分或可比性，也不从标签推导能力。完整词表与标注规则见[分类指南](guides/benchmark-taxonomy.md)。
- **身份**：`capabilities.identity`（`id`、`name`、`version?`、`variant?`）声明 benchmark 身份；无声明时按 adapter 与数据路径派生。
  标签（`orbit bench label`）只改展示，不改执行。
- **产品目录**（`bench/library/benchmarks/<family>.ts` 汇总于 `index.ts`，`GET /bench/catalog` 的 `supported[]`）：随源码发布的已适配 benchmark 家族，
  用家族 ID 和 `integrations[].id` 定位路径。目录和准备页共用登记关联，区分家族配方、另行导入和已发现的任务范围。`?static=1` 仅读随包目录。
  `integrations[].execution` 区分直连 Harbor、经适配器委托 Harbor、原生任务和原生 Policy。实际运行仍由登记配置决定。
  本机没有登记时也能浏览；一个家族一条记录，接入路径、suite、recipe 与验证事实放在详情。`entries[]` 是本地登记及其证据
  （最近校准、真实运行），两者分开呈现，本机证据不推广到整个家族。目录不是运行注册表或成绩库。见 [catalog](catalog.md)。
  目录按登记快照和内容摘要匹配历史。每种配置统计所有匹配的作业，只汇总最新作业的成绩。兼容性证据仍包含较早的有效 Trial。
- **资源准备**（`bench/library/preparation-recipes.ts`，`contracts/preparation.ts`）：每个家族有准备配方（官方来源、版本/校验和、许可入口、步骤）。
  `orbit bench prepare <family> --plan` 只读本地元数据，列出缺项与待执行的校验。显式解释器优先于节点 `ORBIT_HARBOR_PYTHON`，执行时仍校验并固定版本。
  `orbit bench prepare <family>` 创建普通 process Run 执行下载与准备，成功且清理完成后由 daemon 校验并写登记；不托管或再分发上游数据，
  需要人工申请或许可时明确提示。指南随包分发（`bench resources <family> --guide`）。见[资源准备](guides/benchmark-resources.md)。
  SWE-bench Verified 将固定 Parquet 转为完整的 500 题 JSON，核验评分器并冻结所选题的镜像映射。Terminal-Bench 2.1 和 4.1.1 各自固定 Harbor Hub 修订 6，下载和复用时按各自的清单核验全部任务。仅 4.1.1 要求官方配置文件。任务摘要不覆盖可变镜像标签。
  Harbor 单步验证可要求非空 CTRF，只有任务声明允许公网时才可配置验证阶段专用的下载代理和 uv 镜像。
  显式配置的 uv 归档须通过固定摘要校验。共享单步任务在 Agent 结束后才将工具加入验证器搜索路径末尾。
- **数据集拉取**（`bench/library/datasets.ts`、`dataset-pull.ts`，`contracts/datasets.ts`）：`orbit pull <id>[@version]` 的目录由维护的条目
  （适配器只读不下载的数据，每个版本按 commit / SHA-256 固定）与各家族配方中可下载的来源组成；也接受 `hf:`、Git 仓库与 https 文件直链。
  拉取是普通 process Run，只下载与校验（Hugging Face 经 HTTP 列出同一 commit 的文件并按 LFS SHA-256 / Git blob ID 校验）；成功且清理完成后
  daemon 以 `DatasetRegistry.record` 登记名称、版本与每个来源的 URL、请求修订、解析出的 commit 和路径。准备配方的来源若与已拉取副本的
  URL、固定修订与文件选择一致，则原地复用而不重复下载。见[拉取数据集](guides/datasets.md)。
  Git 拉取按本次取得的 commit 检出与校验。复用下载目录时检查 origin 和请求的修订，分支可由本地的远端跟踪引用解析。
  拉取与准备共用目标目录占用检查。计划保存父目录和已有目标的身份，执行及登记前再次核对。文件直链只有在来源匹配或显式摘要校验通过时才复用同名文件。
- **实验配置导出**（`bench/experiment.ts`，`contracts/experiment.ts`）：`GET /bench/experiment-config?job=…` 只读作业提交时冻结的内容，汇总
  benchmark 身份、登记与资源配置摘要、可用的内容摘要、按路径匹配的数据集版本、任务、方法与结果。旧作业缺少记录时明确提示。
  Web 复用设置保留显式 Agent 版本与候选反馈配置。`rerun` 保留显式版本并为可固定的宿主 CLI 填入观测到的版本。复跑核对登记、资源配置及已记录的内容摘要。
  `--strict` 还要求每个被测方法都有匹配的精确身份。多作业重跑先整批预检，daemon 逐作业复核并提交。部分受理后可用 `--resume` 按原请求身份恢复。见[实验配置](guides/experiment-config.md)。

### 7.9 任务形态与环境

**Orbit** 管资源账本与租约、Run/Trial、排队、节点、清理确认、证据归档、轨迹索引、Web 与统计。
**hub / 原生 runner** 管 episode 循环、reset/step、动作语义与原版 evaluator。**benchmark** 定义任务、初始状态、成功判定与官方聚合。
hub 自带的队列与数据库只作为产物单向导入，不成为第二个状态源；hub 的内部并发必须由 Orbit 预算（一个 trial 一个 episode，或一次租齐）。

| kind | 适用 | Orbit 负责 | 原生负责 |
| --- | --- | --- | --- |
| `answer` | 题目 → 答案 | 容器、答案收集、oracle/empty | 官方评分函数 / 固定 judge |
| `workspace` | Agent 在容器内工作，可带可信 sidecar（仿真器、桌面、网站） | Run + services + after/hooks、GPU/设备、停止顺序、证据 | 任务、sidecar 内在线判定、verifier |
| `session` | 多轮对话、模拟用户 | 按轮驱动、续接、轨迹 | 轮次、评分 |
| `episode` | Policy / VLM agent 的 reset-step 循环 | sim 与 policy 服务共同调度、生命周期、轨迹导入 | 协议与 evaluator |
| `native` | hub runner 整体包装 | 资源预算、产物、结果导入 | 全部内层 |

- **Agent 与环境的桥**：CLI Agent × GUI 经可信 service 与 `orbit-computer`（CLI / MCP）取观测、发动作（`examples/tools/orbit-gui-service`）；
  service 每个 trial 生成 Ed25519 密钥并签名证据，verify 用 Run 记录里的公钥核验，伪造或缺失签名记 `scorer_error`。
  Policy × 仿真走原生协议直连，Orbit 不在每步路径上。step 非幂等：协议支持操作查询时按 id 查询，否则记录"结果未知"并终止本次尝试，
  以新尝试身份重建，不额外授予重试次数。
- **环境生命周期**：接入固定版本任务前先列出它用到的全部能力，实现范围按清单定，放宽条件的运行记为偏差。
  agent 截止不等于释放：finalize、渲染、verifier 仍占资源，租约覆盖整段（§4.3）。
- **后置。** 有具体 hub 需求时，再设计内部 `slots` 的整组准入和可复位或共享的环境实例。须沿用现有 Run 生命周期和资源账本并验证重置与隔离。当前需要这些能力的任务明确拒绝。

### 7.10 Policy 与原生具身评测

- **Policy**：独立于 benchmark 登记的 `PolicyDefinition`（`policies.json`，`orbit policy add|ls|rm`）：固定镜像的模型服务、connector
  （`openpi-ws`、`groot-zmq`、`openvla-ws`、`policy-ws`）、语义 profile、checkpoint 与归一化摘要、命名权重 dataset、随机流约定。
  评测配置 `agent: policy` 通过 `policyRef` 选择，提交时冻结快照。Policy 作为独立 GPU 服务角色与仿真整组准入（§4.2）。
- **语义绑定**：`capabilities.embodied` 声明观测与动作语义（单位、frame、相机、动作分量顺序、重规划步数），提交时与 Policy 核对，生成不可变 `ResolvedBinding`。
- **样本身份**：`spec.samplePlan` 是带摘要的有序计划，sampleId 由任务、profile、初态、环境 seed、模型 seed 与重复编号生成。
  `--batch-size` 在单 Job、同一配置内按顺序和有效预算分组，共享 solve Run。成员、位置和随机流影响可比性。各 trial 仍独立 verify、score 与重评。
- **证据与验证**：容器内薄 driver（`examples/sdk/orbit_embodied`）调用官方环境，逐步动作、初态与源码包摘要原子封存；
  独立 CPU verifier 只读 solve 证据复核原生判定与停止条件，不启动模型或仿真。原生判定与 Orbit 有效性分开，可选媒体失败不改变分数。
- **接入验收**：端点协议、benchmark 原生语义与模型完整套件成绩分别验证，互不替代。`bench calibrate --policy --sample-plan --budget`
  只接受真实模型、2–5 个冻结样本，报告标为 Policy 接入检查。
- 各 benchmark 的冻结条件见 [具身适配器索引](../examples/bench-adapters/embodied/README.md)，模型 × benchmark 覆盖见[具身兼容矩阵](guides/embodied-compatibility.md)。
- **具身 harness benchmark**（RLE-Bench、EmbodiedCLBench、EmbodiedLab、RobotAgentBench）评测 Agent + harness，走普通 external adapter 与 `agentTask`，
  不登记 Policy；仿真作为 Orbit 管理的 GPU 服务，私有评分证据留在服务内。
- **真机**（后置）：设备作为独占资源类，设备提供者实现 `reserve / health / reset / stop / release`；episode 协议与证据结构不变，只换环境提供者。

### 7.11 RSI 候选评测

- **[通用评测 SDK](guides/rsi-evaluation.md)** 通过 CLI 使用已有的提交、查询和证据 API，不加载框架。
  `evaluate` 默认产生独立测量。指定 `checkpoint` 后，SDK 在提交前原子写入请求、摘要和上下文，按目录互斥。
  `resume` 按原请求核实 Job、方法、样本与重复次数。发送状态不确定时只查原请求。核验通过后先保存报告修订与摘要，再读取反馈。
  SDK 为所有确认的票据保存原 Job ID。再次提交只重连原 Job，等待、取消和恢复也核对该 ID。
  服务端已受理且回执写入发生 I/O 错误时，`EvaluationError` 携带原票据、请求 ID、Job ID 和原始异常。
  `on_invalid="return"` 可交付已清理的无效诊断，仍须检查 `validity`。`prefetch=()` 跳过产物清单。
  `wait` 只接受与当前结果逐一对应的最高修订：每个 Trial 恰好一条、位于其方法组、样本相同，采用的 Run、判定与指标值一致。
  重复、多余、错组或样本不符的条目拒收；结果比最新修订新（如原地重判）为可重试的“尚未发布”；首份修订尚未写出同样可重试。
  核对通过前不读取任何产物，文件按该修订条目中的 Run 枚举。
- **一次候选评测就是一个 BenchJob**：框架给出任务 ID、seed 与配置；Orbit 运行 solve、独立 verify、score 与报告，返回前等待全部关联 Run
  清理完成、租约释放。无效或不完整评测不变为算法的零分。
- **候选**：`Method.candidate` 仅用于 external 配置，保存源码目录及 SHA-256、argv、非密钥 env、passEnv 引用与只读运行时挂载；
  候选摘要覆盖源码摘要、命令、环境配置、传递的变量名与挂载声明。benchmark 须声明 `candidateProtocol: orbit.candidate/1`。限定 `inputKind` 的候选还要求匹配 `candidateInputKind`。
  `orbit.candidate-source/2` 在源码摘要中纳入执行权限位。挂载根链接按解析后的内容固定，启动使用核验过的实际路径。
  按题改写的 `taskPrompts` 随计划冻结，校验目录与实际原题摘要，只投递当前题。它参与计划与可比性检查，独立于 Harness 身份。
  此路径要求 Docker、独立验证和公开输入，不支持 `agentTask.tools`。daemon 校验源码并复制到 trial staging 只读挂载。
  新生成的候选副本和 Agent MCP 目录随求解 Run 一起提交。回滚时只清理本次创建、目录身份未变的副本。候选读取
  `ORBIT_CANDIDATE_TASK` 请求（task_id、seed、公开 instruction 与 input），产出 benchmark 要求的答案／补丁，不能自报分数。
  verify 不接收候选环境、凭据或源码。task catalog 的 `public` 字段只含可公开的题干与元数据。
- 候选依赖必须预装或显式只读挂载，Orbit 不悄悄替换 benchmark 镜像。框架通过 `evaluation_request`、`EvaluationClient.check/evaluate/evaluate_async` 和 `evaluation_samples` 复用同一评测流程，评分由 Orbit benchmark 产生。
  `save_harness/load_harness` 保存可迁移的源码或 bundle、配置和精确身份。插件可选框架源码、固定 Harness 或登记 CLI 加可编辑 bundle。
- [参考插件](../integrations/rsi/README.md) 只依赖公开 SDK，框架负责候选、划分和调用身份。HarnessGrad 按轮次目录恢复，FlashRSI 仅对显式 `call_id` 恢复。
  FlashRSI 指定 `split_manifest` 时按框架的原生格式读取有序划分，恢复时同时校验各划分及其任务顺序。
  `feedback_samples` 返回按修订选定的官方指标值，同时保留主指标。两种插件都可显式选择 `score_scale=unit`，只换算搜索使用的分数，原始证据与报告保留官方单位。恢复时必须匹配计分设置。
  固定 Harness 的版本与精确身份随实验目录持久保存。
- 可选 `candidate.feedback` 指定 solve 输出根目录下的一个 JSON 或 JSONL 文件，最大 16 MiB。清理时记录内容摘要，报告冻结引用。
  取 `solve_feedback` 时按采用的 Run、共享范围、摘要与敏感内容策略检查。缺失或替换单独标记，永不参与评分。

### 7.12 轨迹

- **交付边界**。Orbit 按报告关联样本和采用的 Run，框架决定如何使用反馈。已有可见证据无需另设审批。按修订查询与导出共用[证据接口](guides/evidence.md)。
- **ATIF**：Agent 侧直接采用 Harbor 的 ATIF（`contracts/atif.ts`，读 v1.5–v1.8，原生转换写 v1.7），不另建事件格式。
  自定义 Agent 可在其 home 内声明一个 ATIF 文件的相对路径。此时评测要求文件可读且包含模型响应。FlashRSI 可独立选择完整执行包，候选的可编辑范围仍由框架控制。
  Loop、MiniSWE 和 MiniAgent 工作区驱动在 root 执行时，按启动时非 root 的 Agent home 属主和组设置临时轨迹文件，再原子发布权限为 `0600` 的检查点和最终文件。通用收尾钩子仍保留。
  工作区驱动捕获异常时，在 Agent home 按原字节保留已有的原生轨迹，并将可读步骤和错误发布为 `truncated` ATIF。
  `final_metrics.extra.stop_reason=workspace_error` 表示评测无效，即使已有模型响应或 Harbor 奖励。HarnessGrad 从报告修订固定且允许交付的轨迹读取错误摘要和异常栈。
  Orbit 扩展放在 `extra.orbit`（来源摘要、导入器版本、完整度等）。原生会话始终是真源。
- 启动时在 `Run.transcript` 记录 Agent 名称、相对 home、glob 与解析格式。自定义 Agent 可复用 Codex 或 Claude Code 的会话格式。只有通用 JSONL 或未指定解析器时，证据接口将原生会话转换标为不支持。旧 Run 和外部启动器保留原有目录查找。
- 评分时固定声明的 GUI、episode 和 conversation 回放 JSON 摘要。按报告修订读取时核对文件，缺失、已替换和旧版未固定分别标记。图片或视频引用不在摘要范围内。分页可复用同一修订的选样结果，跨页重新核对当前报告状态与证据。
- **转换**：`sessions/codex.ts`、`sessions/claude.ts` 是纯函数（原生 JSONL → `{ trajectory, media }`）；损坏或未知记录标 `truncated` 并保留诊断，
  不静默跳过；加密思考只标 opaque。Harbor / Cua 原生 ATIF 直通导入（`sessions/import.ts`，`RunSpec.trajectory`）。
- **持久化**：Run 清理完成前生成 `<run>/orbit/trajectory/trajectory.json` 与 `media/`，摘要写回 `Run.trajectory`；读取有总量上限，
  文本经脱敏。摘要含内容摘要 `digest`（按键排序 JSON 的 sha256，与文件格式和传输无关）；重建或导入替换文档时，旧文档移入 `versions/<sha256>.json`，不覆盖、不共享文件。
  D3 发布报告时，条目同时记录采用的 solve Run 的 `trajectory` 摘要：`null` 表示发布时明确没有轨迹，缺省表示旧版未记录。该字段不参与报告判等，重建轨迹或成本更新都不产生新修订。按修订读取只取该版本，版本缺失时报告不可交付，不以当前文档替代；`null` 的修订也不用之后生成的 ATIF 对齐环境轨迹。转换失败记 `trajectory_error`，不改变执行结果、分数或资源释放。`orbit trajectory show|rebuild|import`。
- **Token 记账**（`sessions/tokens.ts`）：从 ATIF 生成 `Run.tokens`；未记录的字段为 null，不把缺失计作 0；费用只采纳 CLI 自报值，不估价。
  只供查看，不参与分数或有效性。
- **环境关联**：GUI step、episode sample 与 conversation turn 通过显式 `sessionStepIds` / 动作 ID 关联到 ATIF 步骤，不按时钟或文本猜测；
  完整度区分 `agent-only`、`environment-only`、`complete`、`truncated`。
- **导出**（`POST /trajectory/export`，`orbit trajectory export`）：按 Run / trial / job 与有效性筛选，导出 ATIF 或 Chat JSONL 与 manifest；
  trial / job 取当前选中的 solve；`--report <revision>`（单个 job）按该报告修订采用的 solve 与判定导出，修订引用而 Trial 已不再记录的证据使导出失败。
  样本选择与 pass/fail 只在 `bench/evidence/selection.ts` 按报告条目判定：当前结果也先组成未发布的报告。有冻结裁决的修订按其原始分判定；更早的修订只在主指标为 `score` 时由数值推出，其余标为不可验证，不进入任何一类。筛选掉共享 Run 内任一样本时拒绝导出，不按任务 ID 拆会话。默认扫描密钥，命中即失败（可显式脱敏），整体成功或整体失败。见[轨迹](guides/trajectories.md)与[导出](guides/trajectory-export.md)。
- **证据查询**（`POST /evidence/query`，`orbit evidence query`，SDK `EvaluationResult`）：绑定一个已发布修订，按报告顺序分页返回样本、冻结裁决、`attempt`/`scoring`/`cleanup`、pass/fail 与所选证据（Agent 轨迹、环境轨迹、产物、验证、用量），统计整个选择的计划、命中与排除原因。
  不指定修订时读取 D3 的当前报告，运行、重判或待发布期间拒绝，不退回旧版；指定修订总可读取。按 D3 的一基序号在 `priorAttempts` 与 `history` 中定位采用项，旧报告缺序号时才按 Run 引用匹配；验证方式与归并来源取自该尝试，清理状态取冻结值。
  SDK `client.result(job, report_revision)` 用 `--latest`/`--revision` 读单一修订，其 `trials` 由该修订的查询行组成，`scores`、`evaluation_samples` 与导出看到同一组样本、尝试、裁决与清理状态。
  SDK 每页交付前核验总数、命中数、续读游标与报告位置。筛选后允许位置跳号，整次迭代正常结束时交付数必须等于命中数。
  指定修订的只读查询可共享最近一份大小受限的报告。逐次复核修订仍在，实时读取 Run 和文件。可写副本和事务内读取不共享该对象。
  游标绑定 job、修订和选择摘要，改条件或修订即拒绝。列出只读记录；`content` 才内联轨迹，按页限 100 个样本或约 32 MiB。每件证据单独给出状态（可交付、截断、缺失、无法转换、不可读、已替换、越界、不支持、被扣留），与评测有效性分开，不以当前版本补洞。
  Web 历史报告和导出共用 `contracts/metrics.ts` 的尝试与评分定位逻辑。报告中的 Agent 和环境轨迹通过同一查询接口读取，缺失的 Agent 版本不以当前 Run 替代。
  导出 `include` 可加 `scores` 等类型，写成与同一选择查询结果相同的 `samples.jsonl`，仅含分数时不要求 Agent 轨迹。共享 Run 只在其全部样本都在选择内时交付。交付内容复用导出的推理策略、脱敏与密钥扫描（`sessions/export/deliver.ts`）。本地与 worker 的读取统一在 `daemon/evidence-sources.ts`。

## 8. 多节点

[多节点指南](guides/multi-node.md)列出环境要求和迁移步骤。提交节点管理队列，执行节点的 daemon 负责最终准入与清理。

- **接入**。主 daemon 使用本机 OpenSSH 别名，采集 Linux 主机与 GPU 观测。只读、离线或环境不满足的节点不接收新任务。
  `NodeStatus.observeOnly` 表示保存的只读选择，`mode` 表示当前上报能力。观测复用 SSH 会话，显式只读时跳过 Docker 检查与 worker 准备。
  执行节点按需缓存经摘要校验的运行时和程序，通过 SSH 转发访问仅监听回环的 daemon。独立的 worker 会话凭据只驻内存，集群协议为 4。
- **放置**。自动模式先本机再按名尝试在线 worker。仅将路径仍存在的登记数据集用于选机和心跳。启用静态分区的节点不发送或接收带工作负载提示的远派请求。手动等待仍是 queued，不参与容量保护。只有未派发的排队 Run 能改目标。
  放置选择只收窄原请求，提交身份不变。预览考虑已发布的队列保护，不占资源。调度器复查后才获租，已派发未上报的资源由主机预测预留。
- **派发**。主节点持久化 starting 和 remote 后按同一 Run ID 发送。worker 只在本机执行。进程、服务、检查点、一般宿主挂载、非空 `after.copy` 和无快照项目留在本机。
  worker 明确拒单后，删除同步记录、解除预留、重新排队或完成取消及记录事件在同一事务内完成。
  代码快照、Dockerfile 和方法包经内容寻址缓存传输。包标识包含根目录和各项权限、内容、符号链接目标及包内硬链接关系，旧缓存保留并隔离。
  缓存探测、收包与使用前检查数据盘，目录变化时暂停接收。命名数据集、CLI 和同名认证配置由执行节点提供。
- **评测**。满足隔离要求的 Docker solve 可在 worker 执行。仅传冻结的只读输入，主节点等待清理、日志和指标追平、输出校验及原子落盘，再本地验证评分。
  回收失败属于基础设施错误。其他 Run 的产物仍按需代理读取。
- **恢复**。状态、事件、日志与指标增量回传。主节点同步 `after` 与 `phases` 的结果和计时，保留已判定的 lost。提交结果不明时按原 ID 对账，不能以 SSH 断线或移除登记作为清理证据。
  节点移除时未决派发保持待同步。重启也会重新打开旧版误标同步完成的活动远程 Run。
  远端事件逐页与游标一起提交，终态通知按匹配的 Run 状态发布。确认清理后收齐事件、日志和指标才结束同步，再计量主节点保留的文件。
  同步日志与指标时校验本地目录和文件身份，按范围限制接收字节。文件冲突保留待同步状态，不能据此推翻已确认的执行或清理结果。
  只有确认清理才释放租约。重连原节点可继续取消与回收，已记录的 lost 仍保留。

## 9. 不做与后置

- **不做**：多用户云控制面；hub 的队列/数据库作为第二状态源；内嵌 OSMO / Kubernetes / Ray 控制面；把 Harbor 运行时移植进 daemon（官方 Trial 作为外部 Python 运行时由 process Run 承载，§7.6）；
  daemon 依赖 Python；把 hub 声称的套件数当作支持数；用重算口径冒充官方分数；跨 benchmark 总分或单一健康分；
  内置进化门、迁移矩阵或 Web 内科研编排；从缺失证据推测成功或补 0；把 Rescore 表述为重跑 Agent。
- **后置**：adapter 内部 `slots`、pooled/singleton 环境实例（§7.9）；跨 Run 模型池与共享 verify；实时画面（noVNC）与静态 HTML 导出；
  跨 bench 汇总视图（只并列有效样本数、官方值、Orbit 值与最近校准，不做平均）；真机设备（§7.10）；两台真机验收。

## 10. 路线

两条主线并行推进，其他已实现能力只做维护和缺陷修复。

| 主线 | 下一步 | 验收 |
| --- | --- | --- |
| A. Benchmark 接入与评测 | [阶段 D](refactoring.md#phase-d) 从 Agent / Harness 开始，逐模块验证 RSI 多轮评测、恢复与证据交付 | [八组组合验收](architecture.md#migration)及 H₁ 独立复测。逐项校准并列出未验证能力，官方口径与有效性分开 |
| B. 评测与大规模 RSI 的资源调度 | 按[调度方案](scheduling.md)并行推进画像与回放、启动与准入、结构感知调度、多节点和预算 | 逐项开关，对照冻结条件、实跑吞吐和清理。跨 Job 只交错排队。改变覆盖、复用成绩或异步使用反馈须由发起方授权并记录 |

历史阶段（R0–R5、P1–P8）与已退役工作流的开发记录保留在 `docs/tasks/` 和 Git 历史中，不再构成路线。

## 11. 来自 v0（Python 版）的教训

v0 的代码、文档与任务记录保留在标签 `v0-python-final`。

- 控制权放在 infra（冻结 Task、容器 Planner、研究方案审批）导致流程重、不被使用。Agent 主导，Orbit 只执行和记录。
- 科研与 benchmark 各有一套控制器、租约、存储和结果格式，互相看不见资源。只保留一套。
- 失败路径先抛异常后收集产物，丢失证据；日志按固定块读取可能截断。终态先采集、读到 EOF。
- 评测链异常仍可能被显示为已评分；原生 timeout 标签与真实终止事件不一致。评测有效性必须独立判定并参与汇总。
- 容器内旧版 Agent CLI 导致模型拒绝；harness 版本必须固定并在 doctor 中检查。
- GPU 映射：Docker `--gpus device=<UUID>` 或 CDI `--device nvidia.com/gpu=<UUID>`，启动后核对实际映射与租约一致。
- 文档与流程记录量接近代码量，拖慢迭代。design 只写边界、契约与决策；细节交给代码、测试、guides 与 Git 历史。
