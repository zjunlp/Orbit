# 原生具身 benchmark 覆盖与模型实测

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
多个登记可能复用任务，同一任务在不同观测或控制协议下也可能有多个登记。

| Benchmark | 上游范围与计数单位 | Orbit 接入 | 原生检查与已知缺口 |
| --- | --- | --- | --- |
| [LIBERO](libero-suites.md) | 5 个套件，130 个任务 | 5 个套件全部接入，包含 LIBERO-90 | 130 个任务做过 reset 和控制步检查。[Spatial](../tasks/20261109-embodied-benchmark-coverage.md) · [Object、Goal、Long](../tasks/20261107-libero-suites.md) · [LIBERO-90](../tasks/20261108-libero-90.md) |
| [LIBERO-Plus](../../examples/bench-adapters/embodied/benchmarks/libero-plus/README.md) | 4 个套件，10,030 个扰动变体 | 全部变体，每变体 1 个原生初态 | 核对全部初态文件解析，原生 GPU 检查覆盖每套 7 个扰动类别，共 28 个变体。[记录](../tasks/20261109-libero-plus.md) |
| [LIBERO-Mem](../../examples/bench-adapters/embodied/benchmarks/libero-mem/README.md) | 10 个有序操作任务，每任务 20 个发布初态 | 10 个任务与全部 200 个初态，按原生子目标进度计分 | 全部任务通过原生 reset、观测和控制检查。π₀.₅ 冻结样本通过 CPU 证据校验和重评。[记录](../tasks/20261114-libero-mem.md) |
| [EB-Navigation](../../examples/bench-adapters/embodied/benchmarks/eb-navigation/README.md) | 5 个公开子集，共 300 条 episode | 完整目录及 SeeNav 双视角标注协议，按原生距离条件和步数上限计分 | 300 条通过原生 reset、目标对象及双视角渲染检查。每个子集一条固定动作对照，核对控制、距离、停止与 CPU 验证。[记录](../tasks/20261114-eb-navigation.md) |
| [CHORES-S / CHORES-L](../../examples/bench-adapters/embodied/benchmarks/chores/README.md) | 两套各 10 类任务，分别有 1,887 和 2,091 条样本 | 全目录，原生 Stretch 控制、终止与 SEL；SPOC/FLaRe 独立登记 | 全部样本通过上游任务解析和 Orbit 计划生成。两个套件均有 SPOC 与 FLaRe 的真实权重样本通过仿真、CPU 校验和重评。[记录](../tasks/20261114-vln-chores-hssd.md) |
| [HSSD-OV](../../examples/bench-adapters/embodied/benchmarks/hssd-ov/README.md) | 43 个场景、1,751 条样本 | 全目录，原生 Habitat 对象导航、停止和测地距离；LightNav-0 采用离散动作投影 | 所有样本通过 Habitat 目录加载和 Orbit 计划生成。固定动作验证覆盖原生 STOP 和 CPU 重评，LightNav-0 真实权重通过独立五步开发配置的仿真、CPU 校验及重评。[记录](../tasks/20261114-vln-chores-hssd.md) |
| [RoboMME](../../examples/bench-adapters/embodied/benchmarks/robomme/README.md) | 4 个公开测试套件，每套 4 个任务，共 800 个固定初态 | 16 个任务和全部初态，原生 Panda 关节控制和终止计分 | 原生目录核对 800 条，四个套件各一个样本通过重置、观测和一步控制。官方 π₀.₅ 通过 17 步真实权重短测和 CPU 动作核对。[记录](../tasks/20261116-robomme-hy-vla-motus.md) |
| [VLABench](../../examples/bench-adapters/embodied/benchmarks/vlabench/README.md) | 6 条 Policy 轨道。五条固定轨道共 2,460 个场景，Cross Task 开放轨道有 96 个任务 ID | 6 条轨道全接入，Cross Task 按选定种子生成场景 | 全量核对轨道目录，6 条轨道均有抽样 reset、渲染和控制检查。[记录](../tasks/20261109-vlabench.md) |
| [SimplerEnv](../../examples/bench-adapters/embodied/benchmarks/simpler-env/README.md) | Prepackaged 为 Google 21、WidowX 7 个任务；固定网格分别有 1,164（Google Visual Matching）、1,992（Google Variant Aggregation）和 96（WidowX Visual Matching）个初态 | 两套 Prepackaged、三套网格、三套网格的策略终止协议，另有 GR00T 专用登记 | 141 次原生检查覆盖任务 ID 和代表性场景设置；三套网格做过脚本停止与证据检查。Google 的 OptiX 降噪异常可用独立关闭降噪配置。[目录](../tasks/20261108-simplerenv-task-sets.md) · [终止协议](../tasks/20261109-embodied-benchmark-coverage.md) |
| [RoboCasa v0.2](../../examples/bench-adapters/embodied/benchmarks/robocasa-v02/README.md) | Atomic-24，24 个任务，每任务 50 个种子 | 24 个任务，完整计划 1,200 个样本 | 24 个任务通过 CPU reset、相机和原生控制。另有固定动作对照及脚本 episode 重评。[记录](../tasks/20261109-robocasa-v02.md) |
| [RoboCasa365](../../examples/bench-adapters/embodied/benchmarks/robocasa365/README.md) | 固定版 `8471065f` 提供 365 个环境，其中 317 个有数据集登记和原生步数上限。Multitask 三组各 18、16、16 项，Lifelong 四阶段共 125 项 | 默认 `target50` 配 `pretrain`，每项展开 50 个初态共 2,500 个样本。可分组、按阶段或累计登记。`all_tasks` 取 317 项。`full365` 为另外 48 个组合任务各设 7,200 步，属于 Orbit 扩展，须与榜单分开报告 | 新版 365 项均实测过重置、三路相机和一步控制。原生 Gym 通过 364 项，DrinkwareConsolidation 经 Orbit 兼容处理后通过。尚未跑完整模型评测。[新版检查](../tasks/20261212-robocasa365-alignment.md) · [历史检查](../tasks/20261109-embodied-benchmark-coverage.md) |
| [RoboTwin 2.0](../../examples/bench-adapters/embodied/benchmarks/robotwin/README.md) | Aloha-AgileX 50 个任务，Clean 与 Randomized 共用任务 ID | 原生评测统一锁定 `ea8b211`，按套件冻结专家通过的种子。支持关节控制、动作块和末端位姿模型配方 | [版本与验证范围](../tasks/20261124-robotwin-current-source.md) |
| [ManiSkill3](../../examples/bench-adapters/embodied/benchmarks/tabletop/README.md#maniskill3-native-tabletop-tasks) | 固定桌面目录 20 个候选任务，另有独立 RLinf Plate-25 recipe | 桌面和 Plate-25 使用 3.0.1。已验证 18 个有资产的桌面任务登记 | 18 个桌面任务和 Plate-25 均通过原生 reset、渲染和控制。`AssemblingKits-v1` 和 `TurnFaucet-v1` 仍缺官方资产。[记录](../tasks/20261116-maniskill3-refresh.md) |
| [Meta-World](../../examples/bench-adapters/embodied/benchmarks/tabletop/README.md) | MT50，50 个任务 | Meta-World 3.1.1 与 MuJoCo 3.3.0，按 RLinf 单任务 seeded recipe 执行 | 50 个任务通过原生 reset、渲染和控制，另完成短参考对照和固定动作 episode 的 CPU 验证。[记录](../tasks/20261116-metaworld-refresh.md) |
| [RLBench](../../examples/bench-adapters/embodied/benchmarks/rlbench/README.md) | MT100 为 100 个任务；RVT-18 为 18 个任务、450 个发布初态 | 两套目录与全部 RVT 初态，单 episode 执行 | 每个 recipe 抽查 3 个任务的原生重置、渲染和控制；有 RVT 固定动作对照、脚本 episode 与 CPU 重评。[记录](../tasks/20261109-rlbench.md) |
| [CALVIN](../../examples/bench-adapters/embodied/benchmarks/calvin/README.md) | ABC→D，1,000 条五指令序列 | Scene D 的 1,000 条序列，原生 oracle 分段计分 | 已展开全量样本计划，两个模型样本覆盖原生逐段执行与重评。[目录](../tasks/20261109-embodied-benchmark-coverage.md) · [原生执行](../tasks/20261108-embodied-calvin-xvla.md) |
| [RoboDojo](../../examples/bench-adapters/embodied/benchmarks/robodojo/README.md) | ARX-X5，54 个任务（42 基础、12 随机变体） | 全部 54 个任务列入目录，缺布局的任务标记为不可用 | 通过原生目录、配置与运行时前置检查；两项完整原生保持位置对照、独立 CPU 验证和重评分已通过。[记录](../tasks/20261109-robodojo-robolab.md) |
| [RoboLab](../../examples/bench-adapters/embodied/benchmarks/robolab/README.md) | DROID，120 个任务 | 120 个任务，可选择子目录登记 | 真实 RGB 与控制检查通过，648 步官方成功轨迹回放完成；两项完整原生保持位置对照、独立 CPU 验证和重评分已通过。[回放说明](../../examples/bench-adapters/embodied/benchmarks/robolab/README.md) · [记录](../tasks/20261109-robodojo-robolab.md) |
| [RoboMimic](../../examples/bench-adapters/embodied/benchmarks/robomimic/README.md) | PH v1.5.1 的 5 个仿真任务 | 5 个任务各有低维和 RGB 登记，共 10 个 | 10 个登记均通过原生检查；Lift、Transport 做过固定动作对照及 PH 示教回放；另有脚本 Lift 重评。[记录](../tasks/20261110-robomimic.md) |
| [VIMA-Bench](../../examples/bench-adapters/embodied/benchmarks/vima-bench/README.md) | 4 个测试划分，42 个划分内条目，17 个不同任务模板 | 4 个划分全部接入 | 42 个条目均通过原生 reset、观测与控制检查。[记录](../tasks/20261110-vima-bench.md) |
| [MolmoSpaces-Bench](../../examples/bench-adapters/embodied/benchmarks/molmospaces/README.md) | MS v1 四条轨道共 3,915 个 episode。MolmoBot v2 五份场景目录，每份 1,000 个 episode | 四条 MS v1 轨道及七种 MolmoBot v2 条件。Pick-v2 的 Classic、Filament 和随机相机共用一份目录 | MS v1 四条轨道均做过原生对照。MolmoBot v2 已登记 7,000 个条件与初态组合，七种条件各通过一次原生重置、双相机渲染和首步控制。[MS v1](../tasks/20261110-molmospaces.md) · [MolmoBot v2](../tasks/20261113-molmobot-v2.md) |
| [Colosseum V2](../../examples/bench-adapters/embodied/benchmarks/colosseum-v2/README.md) | 16 个单臂、12 个双臂任务及 21 个原生预设（含无扰动与合并扰动） | 42 个登记共 588 个任务与预设组合，455 个可用，70 个由上游排除，63 个涉及缺资产 | 24 个可用任务通过 GPU reset、观测和一步控制检查；单臂、双臂各有全时限固定动作原生对照。另 4 个任务缺 PartNet 模型 1005 或 1027。[记录](../tasks/20261110-colosseum-v2.md) |
| [VLA-Arena](../../examples/bench-adapters/embodied/benchmarks/vla-arena/README.md) | 11 个套件、170 个 L0–L2 任务，8,500 个发布初态 | 全部任务与初态，保留原生安全计分和语言、视觉探针 | 5 组短原生对照通过。安全任务固定动作跑满 300 步并经 CPU 重评。DM0.5 完成两个真实样本。官方 OFT 权重待校准。[原生接入](../tasks/20261110-vla-arena.md) · [DM0.5](../tasks/20261112-dm05-vla-arena.md) |
| [LIBERO-PRO](../../examples/bench-adapters/embodied/benchmarks/libero-pro/README.md) | 初版四个原版套件、五类排行榜扰动，共 200 个目录条目 | 20 个条件全部登记，固定 BDDL 和构造种子生成 10,000 个计划样本 | 200 个条目都通过原生 reset 和一步控制。两组短原生对照、一个 220 步固定动作 episode 和 CPU 重评通过。OpenVLA-OFT 在 Spatial Language 和 Spatial Task 各完成一条有效短测，CPU 重评一致。[原生接入](../tasks/20261110-libero-pro.md) · [模型短测](../tasks/20261111-embodied-policy-expansion.md) |
| [BiGym 2.0](../../examples/bench-adapters/embodied/benchmarks/bigym2/README.md) | 正式 learned-policy 协议 20 个任务，每任务 100 个种子 | 20 个任务全部接入，按 20D / 21D 动作分成两组登记，共 2,000 个计划样本 | 全部任务做过原生 reset、相机和一步控制。两种动作规格各有一条完整固定动作对照，并通过 CPU 验证和重评。训练权重待补。[记录](../tasks/20261112-bigym2.md) |
| [CLIPort](../../examples/bench-adapters/embodied/benchmarks/cliport/README.md) | 语言条件测试集 18 个条目，每条目 100 个 oracle 合格种子 | 18 个条目全部接入，分为 16 个吸盘抓放任务和 2 个铲形末端推扫任务。完整计划共 1,800 个样本 | 全部条目各生成 2 个 oracle 合格样本，冻结 reset 后的步数上限。真实权重短测通过独立 CPU 验证与重评。[记录](../tasks/20261112-cliport.md) |
| [BEHAVIOR-1K](../../examples/bench-adapters/embodied/benchmarks/behavior-1k/README.md) | 完整发布活动目录；具备 2026 R1Pro public-test 元数据的子集可准备 | 23D 原生命令、固定公开实例及官方评测循环 | 目录、契约和 CPU 证据回归通过；原生物理与模型校准待兼容 RTX 运行时。[记录](../tasks/20261113-behavior-robotagent.md) |

## 真实模型实测

这里列出有真实权重运行和独立 CPU 验证记录的组合。Policy 名用于查找登记，具体权重版本、归一化、渲染与控制条件见各组合配置和作业快照。
DROID、LingBot 和 StarVLA 的 GPU 短测使用开发镜像。加入镜像来源校验后，新镜像已通过构建、离线导入和登记配置检查，GPU 短测待复验。
[镜像与短测记录](../tasks/20261111-embodied-policy-expansion.md#validation)

下表中 RoboCasa365 的历史实测保留原来的评测条件。升级到 `/3` 时，请按[新版配置指南](../../examples/bench-adapters/embodied/benchmarks/robocasa365/README.md#prepare-the-runtimes-and-assets)重建相关镜像、登记和样本计划。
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
| RLinf OpenVLA-OFT，`openvla-oft-rlinf-maniskill3` | ManiSkill3 Plate-25 | 3.0.0b22 上两个真实样本通过共享批次、CPU 验证和重评。[记录](../tasks/20261108-embodied-native-expansion.md) |
| RLinf π₀.₅，`pi05-rlinf-metaworld` | Meta-World MT50 | 3.0.0 上两个任务实测并重评，另有首个动作块与原生任务判定对照。[接入](../tasks/20261108-embodied-native-expansion.md) · [参考对照](../tasks/20261108-embodied-calvin-xvla.md) |
| RLinf π₀.₅，`pi05-rlinf-calvin-abc-d` | CALVIN ABC→D | 两条五指令序列经过真实批次、逐段计分、CPU 验证和重评。[记录](../tasks/20261108-embodied-calvin-xvla.md) |
| 官方 VIMA 20M，`vima-20m` | VIMA-Bench Placement | Visual Manipulation、Follow Order 有真实样本与重评；Follow Order 与上游无头示例对齐动作和终止序列。[记录](../tasks/20261110-vima-bench.md) |
| 官方 CLIPort 1000-demo，`cliport-multi-language` | CLIPort 语言条件测试 | 放碗抓放和 Separating Piles 的 seen、unseen 推扫各完成一条真实样本，CPU 验证与重评一致。推扫登记使用 `cliport-multi-language-push`。[记录](../tasks/20261112-cliport.md) |
