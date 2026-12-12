# 具身 benchmark 覆盖与模型实测

[具身评测快速开始](embodied-quickstart.md) · [配置指南索引](../../examples/bench-adapters/embodied/README.md) · [接入与验收模板](embodied-onboarding.md)

## 验证口径

| 记录项 | 核对范围 |
| --- | --- |
| 原生检查 | 核对实际覆盖的目录、资产、reset、观测、控制或判分，以各条记录为准。 |
| 真实模型短测 | 在冻结样本上加载真实权重，执行 episode 并独立验证证据。记录包括所用的模型权重和评测协议。 |
| 短上游对照 | 在记录的样本上与指定上游版本比较，例如初始观测、固定动作执行或终止判定。 |
| 完整套件统计验证 | 在预先约定的完整样本范围上比较 Orbit 和上游的评测统计。目前仍待验证。 |

## Benchmark 接入范围

上游范围按 Orbit 所选的固定版本与协议统计。任务、初态、扰动变体、指令序列分别计数。
同一任务可以用不同观测或控制方式登记多次。下表按 benchmark 计数，CHORES 的两个规模合为一项，RoboCasa 的两个版本各计一项。
每行链接说明当前配置。调整版本、协议或计分方式后要重新登记并生成计划。历史检查只对当时的配置有效。可查阅[这次对齐记录](../tasks/20261212-embodied-evaluation-alignment.md)。

### Policy 评测覆盖的 27 个 benchmark

有固定评测量的登记通常用 `plan.py --all-tasks --standard` 生成计划。举例来说，VLA-Arena 的 OFT 配置让同一个初态跑 10 次。
选择 `--all-initial-states` 会让 50 个不同初态各跑一次，两种结果应分开。需预选场景、另行指定轮数或汇总多个作业的项目请按对应指南操作。

| Benchmark | 上游范围与计数单位 | Orbit 接入 | 原生检查与已知缺口 |
| --- | --- | --- | --- |
| [LIBERO](libero-suites.md) | 5 个套件，130 个任务 | 独立源码默认用 lifelong。每任务前 20 个初态，5 步预热，最多 600 步，任务等权。OpenPI 每任务 50 个初态，按套件设上限 | 新版五套各做过 CPU 重置和控制，固定动作样本跑满 600 步并通过验分。旧配置的 130 个任务做过 reset 和控制步检查。[Spatial](../tasks/20261109-embodied-benchmark-coverage.md) · [Object、Goal、Long](../tasks/20261107-libero-suites.md) · [LIBERO-90](../tasks/20261108-libero-90.md) |
| [LIBERO-Plus](../../examples/bench-adapters/embodied/benchmarks/libero-plus/README.md) | 4 个套件，10,030 个扰动变体 | 每变体一次。支持分套件登记，以及合并后按全部变体计算成功率、分 7 类列出结果 | 合并配置已核对 10,030 个任务编号，七类均有 CPU 抽检。旧版原生 GPU 检查覆盖每套 7 个扰动类别，共 28 个变体。[记录](../tasks/20261109-libero-plus.md) |
| [LIBERO-Mem](../../examples/bench-adapters/embodied/benchmarks/libero-mem/README.md) | 10 个有序操作任务，seen 和 unseen 各 200 条 | 默认每任务取演示 1–20，unseen 取 101–120。按任务平均子目标完成比例，另记最终成功。保留早期 VoLoAgent 计时配置 | 新版 400 个初态与上游函数一致，两个划分各完成一局 200 步固定动作检查。旧版全部任务通过原生 reset、观测和控制检查。π₀.₅ 冻结样本通过 CPU 证据校验和重评。[记录](../tasks/20261114-libero-mem.md) |
| [EB-Navigation](../../examples/bench-adapters/embodied/benchmarks/eb-navigation/README.md) | 5 个公开子集各 60 条，共 300 条 | 默认未标注的 500×500 第一视角，20 步内距目标不超过 1 米记成功。按子集报告。SeeNav 另用双视角标注 | SeeNav 的 300 条通过原生 reset、目标对象及双视角渲染检查。每个子集一条固定动作对照，核对控制、距离、停止与 CPU 验证。[记录](../tasks/20261114-eb-navigation.md) |
| [CHORES-S / CHORES-L](../../examples/bench-adapters/embodied/benchmarks/chores/README.md) | 两套各 10 类任务，分别有 1,887 和 2,091 条样本 | 每条用种子 0 跑一次，到达目标后须执行 `end`。分 10 类报告成功率和 SEL。SPOC、FLaRe 分开登记 | 全部样本通过上游任务解析和 Orbit 计划生成。两个套件均有 SPOC 与 FLaRe 的真实权重样本通过仿真、CPU 校验和重评。[记录](../tasks/20261114-vln-chores-hssd.md) |
| [HSSD-OV](../../examples/bench-adapters/embodied/benchmarks/hssd-ov/README.md) | 43 个场景、1,751 条样本 | 种子 42。500 步内执行 STOP 且测地距离小于 0.25 米才成功。LightNav-0 的速度指令需投影到离散动作 | 所有样本通过 Habitat 目录加载和 Orbit 计划生成。固定动作验证覆盖原生 STOP 和 CPU 重评，LightNav-0 真实权重通过独立五步开发配置的仿真、CPU 校验及重评。[记录](../tasks/20261114-vln-chores-hssd.md) |
| [RoboMME](../../examples/bench-adapters/embodied/benchmarks/robomme/README.md) | 4 个套件共 16 项，原测试集 800 条，OOD 320 条 | 原测试集每任务 50 条、每条最多 1,300 步。OOD 每任务 20 条、最多 1,500 步。演示时间单列，可启用历史观测。仿真错误计失败 | 已核对原测试集 800 条，四个套件各一个样本通过重置、观测和一步控制。官方 π₀.₅ 通过 17 步真实权重短测和 CPU 动作核对。[记录](../tasks/20261116-robomme-hy-vla-motus.md) |
| [VLABench](../../examples/bench-adapters/embodied/benchmarks/vlabench/README.md) | 6 条 Policy 轨道。五条固定轨道共 2,460 个场景，Cross Task 开放轨道有 96 个任务 ID | 默认每项一次。轨道 2 等量评测每项最多 10 条，全部 460 条另算。Cross Task 支持指定留出任务 | 全量核对轨道目录。早期兼容配置在 6 条轨道上均做过抽样 reset、渲染和控制检查。[记录](../tasks/20261109-vlabench.md) |
| [SimplerEnv](../../examples/bench-adapters/embodied/benchmarks/simpler-env/README.md) | Google 视觉匹配和变体汇总，WidowX 视觉匹配。预置任务分别 21、7 项 | Octo 和 RT-1 的两套 Google 网格分别为 864、1,722 条。WidowX 上 Octo 的 3 个初始化键共 288 条，RT-1-X 为 96 条。GR00T 保留 1,164、1,992、96 条的合并网格及预置任务 | 早期配置的 141 次原生检查覆盖任务 ID 和代表性场景设置。三套网格做过脚本停止与证据检查。Google 的 OptiX 降噪异常可用独立关闭降噪配置。[目录](../tasks/20261108-simplerenv-task-sets.md) · [终止协议](../tasks/20261109-embodied-benchmark-coverage.md) |
| [RoboCasa v0.2](../../examples/bench-adapters/embodied/benchmarks/robocasa-v02/README.md) | Atomic-24，24 个任务，每任务 50 个种子 | Atomic-24 共 1,200 条。使用对象集 B、5 个厨房布局与风格组合，按原生成功或时限结束。暂不含导航和组合任务 | 24 个任务通过 CPU reset、相机和原生控制。另有固定动作对照及脚本 episode 重评。[记录](../tasks/20261109-robocasa-v02.md) |
| [RoboCasa365](../../examples/bench-adapters/embodied/benchmarks/robocasa365/README.md) | 固定版 `8471065f` 提供 365 个环境，其中 317 个有数据集登记和原生步数上限。Multitask 三组各 18、16、16 项，Lifelong 四阶段共 125 项 | 默认 `target50` 配 `pretrain`，每项展开 50 个初态共 2,500 个样本。可分组、按阶段或累计登记。`all_tasks` 取 317 项。`full365` 为另外 48 个组合任务各设 7,200 步，属于 Orbit 扩展，须与榜单分开报告 | 新版 365 项均实测过重置、三路相机和一步控制。原生 Gym 通过 364 项，DrinkwareConsolidation 经 Orbit 兼容处理后通过。尚未跑完整模型评测。[新版检查](../tasks/20261212-robocasa365-alignment.md) · [历史检查](../tasks/20261109-embodied-benchmark-coverage.md) |
| [RoboTwin 2.0](../../examples/bench-adapters/embodied/benchmarks/robotwin/README.md) | Aloha-AgileX 50 个任务，Clean 与 Randomized 共用任务 ID | 锁定 `1170211`，两套每任务各选 100 个专家通过的种子。Clean 用已见指令，Randomized 用未见指令。可用关节或末端位姿控制。按任务、套件逐级等权 | 新版两套各通过一次 GPU 专家筛选、重置、观测校验和一步固定控制。[当前检查](../tasks/20261212-embodied-evaluation-alignment.md) · [历史检查](../tasks/20261124-robotwin-current-source.md) |
| [ManiSkill3](../../examples/bench-adapters/embodied/benchmarks/tabletop/README.md#maniskill3-native-tabletop-tasks) | 3.0.1 版桌面目录 20 项，另有 RLinf Plate-25 | 跑满原生步数，分别统计曾经成功和最后一步成功。Plate-25 默认从 16 个训练对象生成 16 次抽样，每次 80 步。另可选测试集和全集 | 此前 18 个桌面任务和 Plate-25 均通过原生 reset、渲染和控制。`AssemblingKits-v1` 和 `TurnFaucet-v1` 仍缺官方资产。[记录](../tasks/20261116-maniskill3-refresh.md) |
| [Meta-World](../../examples/bench-adapters/embodied/benchmarks/tabletop/README.md) | 3.1.2 版 MT50，每任务有放回抽取 50 次目标，共 2,500 条 | 原生 89 维状态和视觉版均用 MuJoCo 3.3.0，首次成功或 500 步时停止，任务等权。RLinf 单任务版另用 160 步 | 新版 50 个任务均在 CPU 上完成状态、画面和首步控制检查。Reach 脚本成功与 500 步超时均通过 CPU 验证。此前 3.1.1 版做过[原生短对照和重评](../tasks/20261116-metaworld-refresh.md)。 |
| [RLBench](../../examples/bench-adapters/embodied/benchmarks/rlbench/README.md) | MT100 共 100 项。RVT-18 共 18 项、450 个发布初态 | RVT 每个初态跑 5 轮，共 2,250 条，汇总各轮的均值和标准差。MT100 单独指定每项次数 | 新版 MT100 和 RVT-18 完成原生回放及独立验分，覆盖超时、成功和错误动作。旧版每个配置抽查 3 个任务的原生重置、渲染和控制。[记录](../tasks/20261109-rlbench.md) |
| [CALVIN](../../examples/bench-adapters/embodied/benchmarks/calvin/README.md) | 场景 D 的 1,000 条五指令序列，可标记 ABC→D、D→D 或 ABCD→D | 每条指令最多 360 步，成功后重置策略并保留场景。首次失败停止，报告平均完成数和各前缀成功率。RLinf 另用 480 步 | 原版与 RLinf 的序列、初态及指令一致。关闭 EGL 后，两条序列通过原生首步检查，一条固定动作样本在第 360 步超时并通过复核。此前 480 步配置有两条真实模型短测。[目录](../tasks/20261109-embodied-benchmark-coverage.md) · [原生执行](../tasks/20261108-embodied-calvin-xvla.md) |
| [RoboDojo](../../examples/bench-adapters/embodied/benchmarks/robodojo/README.md) | ARX-X5 共 42 个任务，另有 12 个随机化条目 | 新版 `a2bf7a7` 跨 3 个种子取 6,300 条，含备用布局共 8,070 条。合并泛化任务的两组布局后按 5 类能力等权 | 新版已查源码与布局元数据，待原生执行。早期版本有两条完整保持位置对照、CPU 验证和重评。[记录](../tasks/20261109-robodojo-robolab.md) |
| [RoboLab](../../examples/bench-adapters/embodied/benchmarks/robolab/README.md) | v0.3.3 的 120 个 DROID 任务 | 默认种子 0，每任务一次。原生成功率外，另报整体进度和失败任务的进度 | 新版已核对任务、场景和时限。旧版真实 RGB 与控制检查通过，648 步官方成功轨迹回放完成。两项完整原生保持位置对照、独立 CPU 验证和重评分已通过。[回放说明](../../examples/bench-adapters/embodied/benchmarks/robolab/README.md) · [记录](../tasks/20261109-robodojo-robolab.md) |
| [RoboMimic](../../examples/bench-adapters/embodied/benchmarks/robomimic/README.md) | robosuite 1.5.1 的 PH 数据，5 个任务各有低维和 RGB 登记 | 每个登记 50 次，种子 0–49。论文统计可从 3 个训练种子分别取最佳检查点再平均 | 10 个登记均通过原生检查。Lift、Transport 做过固定动作对照及 PH 示教回放。另有脚本 Lift 重评。[记录](../tasks/20261110-robomimic.md) |
| [VIMA-Bench](../../examples/bench-adapters/embodied/benchmarks/vima-bench/README.md) | 4 个测试划分，42 个划分内条目，17 个不同任务模板 | 4 个划分均保留。初始种子为 42 加样本序号，重置失败按上游递增种子并记录实际值，可单独启用严格重置 | 42 个条目均通过原生 reset、观测与控制检查。[记录](../tasks/20261110-vima-bench.md) |
| [MolmoSpaces-Bench](../../examples/bench-adapters/embodied/benchmarks/molmospaces/README.md) | MS v1 四条轨道共 3,915 个 episode。MolmoBot v2 五份场景目录，每份 1,000 个 episode | 4 条 MS v1 轨道与 7 种 MolmoBot v2 条件。默认 Pi 首次成功停止，统计末帧与运行中成功率。Pick-v2 的 3 种相机或渲染条件分开报告 | MS v1 四条轨道均做过原生对照。MolmoBot v2 已登记 7,000 个条件与初态组合，七种条件各通过一次原生重置、双相机渲染和首步控制。[MS v1](../tasks/20261110-molmospaces.md) · [MolmoBot v2](../tasks/20261113-molmobot-v2.md) |
| [Colosseum V2](../../examples/bench-adapters/embodied/benchmarks/colosseum-v2/README.md) | 16 个单臂、12 个双臂任务及 21 个原生预设（含无扰动与合并扰动） | 42 个登记共 588 个组合，扣除上游排除的 70 个后剩 518 个。每组合 200 次，共 103,600 条。论文扰动对比仅取基线成功率至少 10% 的任务 | 此前本地资产支持 455 个组合，另有 63 个缺资产。24 个可用任务通过 GPU reset、观测和一步控制检查。单臂、双臂各有全时限固定动作原生对照。另 4 个任务缺 PartNet 模型 1005 或 1027。[记录](../tasks/20261110-colosseum-v2.md) |
| [VLA-Arena](../../examples/bench-adapters/embodied/benchmarks/vla-arena/README.md) | 11 个套件、170 个 L0–L2 任务，8,500 个发布初态 | OFT 默认种子 7，初态 0 重复 10 次，共 1,700 条。可用 `--safety` 纳入安全代价门槛。全初态与 DM0.5 分别报告 | 5 组短原生对照通过。安全任务固定动作跑满 300 步并经 CPU 重评。DM0.5 完成两个真实样本。官方 OFT 权重待校准。[原生接入](../tasks/20261110-vla-arena.md) · [DM0.5](../tasks/20261112-dm05-vla-arena.md) |
| [LIBERO-PRO](../../examples/bench-adapters/embodied/benchmarks/libero-pro/README.md) | 初版四个原版套件、五类排行榜扰动，共 200 个目录条目 | 16 组用 8,000 个发布初态。余下 4 组 Environment 由上游扰动器生成 2,000 条。早期全生成模式独立保留 | 新版核对了 160 对发布文件，五类各抽查一个原生场景。旧生成配置的 200 个条目都通过原生 reset 和一步控制。两组短原生对照、一个 220 步固定动作 episode 和 CPU 重评通过。OpenVLA-OFT 在 Spatial Language 和 Spatial Task 各完成一条有效短测，CPU 重评一致。[原生接入](../tasks/20261110-libero-pro.md) · [模型短测](../tasks/20261111-embodied-policy-expansion.md) |
| [BiGym 2.0](../../examples/bench-adapters/embodied/benchmarks/bigym2/README.md) | 正式 learned-policy 协议 20 个任务，每任务 100 个种子 | 6 个 20 维和 14 个 21 维任务，每个检查点 2,000 条。成功需保持 50 步且全程无摔倒。论文统计使用最后 5 个检查点 | 全部任务做过原生 reset、相机和一步控制。两种动作规格各有一条完整固定动作对照，并通过 CPU 验证和重评。训练权重待补。[记录](../tasks/20261112-bigym2.md) |
| [CLIPort](../../examples/bench-adapters/embodied/benchmarks/cliport/README.md) | 语言条件 18 项，示教条件 10 项。每项 100 条合格样本 | 按抓放、推扫和条件拆成 4 个登记。两套各有 1,800 和 1,000 条，分开汇总原生累计奖励 | 示教条件 10 项用合成目标做过重置检查，BlockInsertion 另用真实目标回放。此前语言条件 18 项各生成过 2 个 oracle 合格样本，真实权重短测通过独立 CPU 验证与重评。[记录](../tasks/20261112-cliport.md) |
| [BEHAVIOR-1K](../../examples/bench-adapters/embodied/benchmarks/behavior-1k/README.md) | v3.9.3-post1 的 2026 R1Pro 公开挑战，100 项各 10 个实例 | 默认取 301–310 号实例，种子 0。Q-score 计入缺项零分。311–320 号只用于本地扩展。其余活动需具备挑战元数据 | 目录、契约和 CPU 证据回归通过。原生物理与模型校准需要授权数据和兼容的 RTX 运行时。[记录](../tasks/20261113-behavior-robotagent.md) |

### Agent 评测覆盖的 5 个 benchmark

这些评测运行 Agent，分别检查提交的程序、实验结果或工具操作。能列出任务仅代表目录可读，实际运行仍取决于模拟器、资产和隔离条件。

| Benchmark | 上游范围 | Orbit 接入 | 验证与已知缺口 |
| --- | --- | --- | --- |
| [Embodied First Exam](embodied-first-exam.md) | 协议 3.0 的 481 个核心任务，共 951 个模式目录 | 默认核心集含 481 个 Standard、416 个 Privileged、54 个 Realtime。每目录一次，按运行条件分组，另记首次尝试的成功率。全部 2,404 个目录可另行查看 | 已在 CPU 上检查核心任务选择与实例生成。主机命名空间、网络允许列表和授权资产限制运行。[早期实测](../tasks/20261104-p6-mainline.md) |
| [RLE-Bench](../../examples/bench-adapters/rle-bench/README.md) | 9 类共 51 个任务 | task01–04 和 task06–08 共 46 项可生成计划，分任务族计分。task05 需 H100、训练数据及隔离环境，task09 缺评分隔离 | 仅 task08 做过空白提交与参考解校准。task02 的 15 项技能迁移只做了原生计量逻辑的样例检查，尚未完成整套仿真。[记录](../tasks/20261110-embodied-harness-benchmarks.md) |
| [EmbodiedLab](../../examples/bench-adapters/embodiedlab/README.md) | T0 接口，v0.2.1 共 35 项，论文版 v0.1.0 共 30 项 | 新版增加 5 项探索实验。按实验等权统计成功率，按难度报告过程分，另记优化达成比与滤波差值（dB）。缩短时限的检查单列 | 早期版本已查镜像与 CPU 依赖。原生运行需 Isaac Sim 6.0.1 与 24 GB 显存的 RTX 显卡。T1 尚未接入，T2 尚未发布。[记录](../tasks/20261110-embodied-harness-benchmarks.md) |
| [EmbodiedCLBench](../../examples/bench-adapters/embodied-clbench/README.md) | 默认 `stage3_full` 共 468 条。168 个基础任务，100 个进阶目标各有 3 种模式 | 基础、零样本和上下文学习共 368 条。另 100 条在新会话中使用外部技能文件。执行上限为最短路径加 6 步，成功按加 3 步判定 | 4 种模式各有一次原生 CPU 参考回放。此前用视觉 Agent 检查过基础任务和完整学习序列。技能模式需预先提供 Markdown 摘要。[记录](../tasks/20261110-embodied-harness-benchmarks.md) |
| [RobotAgentBench](../../examples/bench-adapters/robotagentbench/README.md) | 公开库 49 组各 30 个配置，共 1,470 条 | 原生 22 维指令。37 组用房间服务，12 组需专用算子，按赛道汇总。每条限制 200 次机器人调用，未统计模型回复次数 | CPU 检查覆盖适配器和模拟回执。专用算子部署与 Isaac Sim 原生校准待验证。[记录](../tasks/20261113-behavior-robotagent.md) |

## 真实模型实测

这里列出有真实权重运行和独立 CPU 验证记录的组合。Policy 名用于查找登记，具体权重版本、归一化、渲染与控制条件见各组合配置和作业快照。
DROID、LingBot 和 StarVLA 的 GPU 短测使用开发镜像。加入镜像来源校验后，新镜像已通过构建、离线导入和登记配置检查，GPU 短测待复验。
[镜像与短测记录](../tasks/20261111-embodied-policy-expansion.md#validation)

下表保留实测时的协议。新版预算、相机、物理仿真和评分变更均需另行验证。RoboCasa365 升级到 `/3` 时，请按[新版配置指南](../../examples/bench-adapters/embodied/benchmarks/robocasa365/README.md#prepare-the-runtimes-and-assets)重建相关镜像、登记和样本计划。
新版对登记任务直接使用原生步数上限。官方口径先算每项任务的有效样本成功率，再按任务等权平均。未计入的样本会使报告标为 `partial`。

| Policy / 权重 | 已实测的 benchmark 协议 | 真实模型样本与参考证据 |
| --- | --- | --- |
| [GalaxeaVLA G0.5](../../examples/bench-adapters/embodied/policies/galaxea-vla-g05/README.md) | RoboTwin 2.0 原版 Clean 与 Randomized，LeRobot System 1 转换权重，每 8 步重规划关节目标 | 两套各验证一条冻结的 `adjust_bottle` 样本。每条完成 9 步，覆盖两个动作块，独立 CPU 验证与计分一致。[记录](../tasks/20261117-galaxea-vla-g05.md) |
| [Hy-Embodied-0.5-VLA](../../examples/bench-adapters/embodied/policies/hy-embodied-vla/README.md) | RoboTwin 2.0 原版 Clean，双臂绝对末端位姿，每步更新上游相机历史 | 冻结 `adjust_bottle` 完成 8 步短测，覆盖第 7 步后的重新推理。CPU 核对所录动作。[记录](../tasks/20261116-hy-embodied-vla.md) |
| [Motus](../../examples/bench-adapters/embodied/policies/motus/README.md) | RoboTwin 2.0 原版 Randomized，每 16 步重规划关节目标 | 冻结 `adjust_bottle` 完成 17 步短测，覆盖两个动作块。CPU 核对所录动作。[记录](../tasks/20261116-motus.md) |
| [官方 RoboMME π₀.₅](../../examples/bench-adapters/embodied/policies/robomme-pi05/README.md) | RoboMME 公开测试集，无历史关节控制 | 冻结 `PickHighlight` 完成 17 步短测，覆盖第 16 步后的重规划。CPU 核对所录动作。[记录](../tasks/20261116-robomme-hy-vla-motus.md) |
| SeeNav-Agent 与 Qwen2.5-VL-3B-Instruct | EB-Navigation，SeeNav 双视角标注配方 | 同一模型运行镜像，每款模型各两条配对冻结样本。均完成原生控制、CPU 验证与重评。[记录](../tasks/20261114-eb-navigation.md) |
| π₀.₅ 官方 LIBERO，`pi05-libero` 或共享 GPU 登记 | LIBERO Spatial、Object、Goal、Long 的 OpenPI recipe | 四套件均有抽样；Spatial 的固定输入、动作及共享编译模型控制通过，独立 GPU 进程逐位对照失败。[Spatial](../tasks/20261105-embodied-eval.md) · [扩展](../tasks/20261107-libero-suites.md) |
| π₀.₅ 官方 LIBERO，八步重规划登记 | LIBERO-Mem | 首个任务用 GPU 完成一个冻结样本并通过 CPU 证据校验；同一初态另经 Orbit 的完整 CPU 流水线和重评。[记录](../tasks/20261114-libero-mem.md) |
| GR00T N1.7 的套件权重，`groot-n17-libero[-<suite>]` | LIBERO Spatial、Object、Goal、Long 的 OpenPI recipe | 四套件均有抽样；Spatial 有短参考边界检查。[Spatial](../tasks/20261106-embodied-endpoints.md) · [扩展](../tasks/20261107-libero-suites.md) |
| OpenVLA-OFT，`openvla-oft-libero-spatial` 与 `openvla-oft-libero-combined-<suite>` | LIBERO OFT recipe，Spatial 专用权重及 Spatial、Object、Goal、Long 联合权重 | 专用和联合 checkpoint 分别实测，另有确定性 I/O 对照；联合权重按套件选择归一化键。[接口](../tasks/20261106-embodied-endpoints.md) · [套件](../tasks/20261107-libero-suites.md) |
| RLinf OpenVLA-OFT，`openvla-oft-rlinf-libero-90` | LIBERO-90 OFT recipe | 两个冻结任务的真实批次、CPU 验证与重评。[记录](../tasks/20261108-libero-90-rlinf.md) |
| SmolVLA `smolvla-libero`；MolmoAct2 `molmoact2-libero` | 分别为 LIBERO Spatial、Goal 各自的模型协议 | 两个组合分别通过两个冻结样本、CPU 验证和选定重评。[记录](../tasks/20261108-embodied-native-expansion.md) |
| OpenVLA-OFT 联合权重，`openvla-oft-libero-combined-spatial` | LIBERO-Plus Spatial | 两个扰动样本（光照和纹理）通过真实批次、CPU 验证与重评。[记录](../../examples/bench-adapters/embodied/benchmarks/libero-plus/README.md#verification) |
| OpenVLA-OFT Spatial，`openvla-oft-libero-spatial` | LIBERO-PRO Spatial Language、Spatial Task | 两种扰动各完成一条有效样本，CPU 重评一致。[记录](../tasks/20261111-embodied-policy-expansion.md) |
| OpenPI π₀.₅ DROID，`pi05-droid-molmospaces` | MolmoSpaces Pick、Pick-and-Place，DROID 关节控制 | 两条轨道各有一个固定样本使用本地 EGL 开发配置完成，CPU 验证与重评一致。[记录](../tasks/20261111-embodied-policy-expansion.md) |
| OpenWAM，`openwam-alpha-sim-vlabench` | VLABench Track 1 | 一个真实 episode 与独立 CPU 验证；另做了参考客户端 I/O 和动作转换对照。[记录](../tasks/20261109-openwam.md) |
| Fast-WAM，`fast-wam-libero-first-frame` / `fast-wam-libero-idm` | LIBERO Spatial、Object、Goal、Long，共 40 个任务，30 步预热、10 步重规划 | Spatial 两种模式均通过 CPU 验证和重评。[Spatial 记录](../tasks/20261113-fast-wam.md) · [扩展验证](../tasks/20261113-fast-wam-libero-suites.md) |
| DM0.5 Arena，`dm05-vla-arena` | VLA-Arena Static Obstacles L0、L1，10 步重规划与原始约束代价 | 两个冻结样本通过真实批次和 CPU 重评。双相机、状态、指令及预热后动作与上游一致。[记录](../tasks/20261112-dm05-vla-arena.md) |
| GR00T N1.7 Bridge / Fractal，`groot-n17-widowx` / `groot-n17-google` | SimplerEnv WidowX / Google Robot 的 GR00T recipe | 两套均有真实抽样、批次和独立验证；WidowX 有参考边界抽查，Google 有固定动作对照。[WidowX](../tasks/20261106-embodied-batches.md) · [参考边界](../tasks/20261106-embodied-endpoints.md) · [Google](../tasks/20261107-groot-google.md) |
| StarVLA QwenGR00T 20K，`starvla-qwen3vl-groot-widowx` | SimplerEnv WidowX Visual Matching，224×224 RGB 配方 | Carrot on Plate 完成一条真实样本，独立 CPU 验证与重评一致。[记录](../tasks/20261111-embodied-policy-expansion.md) |
| RoboCasa365 π₀.₅，`pi05-robocasa365-shared` | RoboCasa365 `target50`，OpenPI 配方 | 新版 `/3` 的两个真实样本通过 CPU 验证和重评。早期另有原生状态与动作对照。[新版检查](../tasks/20261212-robocasa365-alignment.md) · [早期实测](../tasks/20261107-robocasa365.md) |
| RoboCasa365 GR00T N1.5，`groot-n15-robocasa365-shared` | RoboCasa365 Atomic-Seen 与 `target50` pretrain 中的两个 Composite 组 | Atomic 两个样本与官方多步 wrapper 对照；两个 Composite 组各一个真实样本，均有独立验证与重评。[Atomic](../tasks/20261107-robocasa365-gr00t-n15.md) · [Composite](../tasks/20261109-embodied-benchmark-coverage.md) |
| RoboCasa365 Diffusion Policy，`diffusion-policy-robocasa365-shared` | RoboCasa365 `target50`，双帧八步 | 新版 `/3` 的两个真实样本覆盖成功停止与步数上限，CPU 验证与重评一致。[新版检查](../tasks/20261212-robocasa365-alignment.md) · [早期实测](../tasks/20261109-robocasa365-diffusion-policy.md) · [协议更新](../tasks/20261116-robocasa365-diffusion-refresh.md) |
| Xiaomi-Robotics-1，`xiaomi-robotics-1-robocasa365` | RoboCasa365 Target50，四帧历史、两步采样间隔、16 步重规划 | 一个冻结样本完成真实模型推理和 900 步原生仿真，通过 CPU 验证和重评。[记录](../tasks/20261114-xiaomi-robocasa365.md) |
| GigaWorld-Policy-0.1，`gigaworld-policy-01-robocasa365` | RoboCasa365 Target50，三相机 T 形输入，24 步动作块、20 步重规划 | 旧配方沿用作者的 1.5 倍步数上限。一个冻结样本完成真实推理和 1,350 步仿真，CPU 验证和重评一致。新版已取消倍率。[记录](../tasks/20261114-gigaworld-robocasa365.md) |
| 社区 RoboTwin π₀.₅，`pi05-robotwin-adjust-bottle-shared` | RoboTwin Clean 单任务 `adjust_bottle` | 两个专家通过场景的真实批次及独立验证，另有原生固定动作对照。[记录](../tasks/20261107-robotwin.md) |
| LingBot-VLA 4B RoboTwin，`lingbot-vla-4b-robotwin` | RoboTwin Clean，50 步关节控制配方 | `adjust_bottle` 完成一条真实样本，独立 CPU 验证与重评一致。[记录](../tasks/20261111-embodied-policy-expansion.md) |
| LingBot-VLA 2.0，`lingbot-vla-v2-robotwin` | RoboTwin 原版 Clean、Randomized，50 步关节控制配方 | 两种模式的 `adjust_bottle` 各完成一条真实样本，CPU 验证与重评一致。[验证记录](../tasks/20261113-lingbot-vla-v2.md) |
| LingBot-VA，`lingbot-va-robotwin` | RoboTwin Clean，末端位姿控制与多相机历史 | 同一服务完成两条 `adjust_bottle` 冻结样本，跨 episode 缓存重置、CPU 验证与重评通过。[记录](../tasks/20261113-lingbot-va.md) |
| Fast-VLA，`fast-vla-robotwin` | RoboTwin Clean、Randomized，带历史头部相机的 50 步关节控制 | Clean 同一模型服务完成两个冻结样本，Randomized 完成一个；三条 CPU 重评一致。发布动作块和跨 episode 缓存重置对照通过。[记录](../tasks/20261112-fast-vla-robotwin.md) |
| X-VLA，`xvla-robotwin2` | RoboTwin Clean、Randomized 末端位姿协议 | 两套各两个真实样本并重评。[Clean](../tasks/20261108-embodied-calvin-xvla.md) · [Randomized](../tasks/20261109-embodied-benchmark-coverage.md) |
| RLinf OpenVLA-OFT，`openvla-oft-rlinf-maniskill3` | ManiSkill3 Plate-25，早期首次成功停止配置 | 3.0.0b22 上两个真实样本通过共享批次、CPU 验证和重评。[记录](../tasks/20261108-embodied-native-expansion.md) |
| RLinf π₀.₅，`pi05-rlinf-metaworld` | Meta-World 的 RLinf 单任务配置，最多 160 步 | 3.0.0 上两个任务实测并重评，另有首个动作块与原生任务判定对照。[接入](../tasks/20261108-embodied-native-expansion.md) · [参考对照](../tasks/20261108-embodied-calvin-xvla.md) |
| RLinf π₀.₅，`pi05-rlinf-calvin-abc-d` | CALVIN ABC→D，RLinf 每条指令最多 480 步 | 两条五指令序列经过真实批次、逐段计分、CPU 验证和重评。[记录](../tasks/20261108-embodied-calvin-xvla.md) |
| 官方 VIMA 20M，`vima-20m` | VIMA-Bench Placement | Visual Manipulation、Follow Order 有真实样本与重评；Follow Order 与上游无头示例对齐动作和终止序列。[记录](../tasks/20261110-vima-bench.md) |
| 官方 CLIPort 1000-demo，`cliport-multi-language` | CLIPort 语言条件测试 | 放碗抓放和 Separating Piles 的 seen、unseen 推扫各完成一条真实样本，CPU 验证与重评一致。推扫登记使用 `cliport-multi-language-push`。[记录](../tasks/20261112-cliport.md) |
