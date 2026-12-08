# Orbit 功能盘点与收敛清单

更新：2026-12-07。定位：**Orbit 为 Agent 实验与评测提供统一执行、资源调度和可追溯结果，支持外部 RSI 框架接入。**

本文记录功能来源和清理范围；正式职责边界以 [design §1](design.md#1-定位) 为准，当前实现以 [status](status.md) 为准。
盘点基于 `dd60477` 的可达提交、任务记录，以及 `refactor/simplify-rsi-eval-core` 已有的未提交差异。
日期采用代表提交的提交日期（`git log --format=%cs`），按功能阶段归并；并行开发阶段会重叠。
其他未合入分支不作为已实现依据。历史产品能力、接口实现和真实集成验证分别表述。

本轮删除范围只包含 **Warm、Scenario、Curricula、Gate、Evolver、Transfer Matrix（迁移矩阵）** 六项及其专属入口。
其他现有功能保留；按功能依赖拆分，不按提交日期整批删除。12 月初的资源调度加固和 HarnessGrad 接入均保留。
本文按此范围修正先前扩大的删除建议；未实现能力不因“保留”而被描述为已经可用。

后续变更：统一 benchmark 评测 SDK 已替代 HarnessGrad 整实验包装和专用任务命令，详见 [RSI 接入指南](guides/rsi-evaluation.md)。
下表的“本轮处理”记录六项工作流清理时的范围，不表示旧 HarnessGrad 命令仍可使用。

## 1. 按提交时间回看功能

| 大致时间（2026 年） | 当时形成的功能 | 代表提交 | 本轮处理 |
| --- | --- | --- | --- |
| 09-14—09-29 | Python v0：Agent provider、环境与资源、轨迹、科研项目初始化、规划／实验冻结、容器 planner、研究迭代、benchmark campaign、Web 与 MCP | `9440dcb`、`c9f3498`、`3a03146`、`f4c1c67` | 09-30 已替换；历史留在 `v0-python-final`，不重建项目规划和第二套控制器 |
| 09-30—10-01 | TypeScript R0–R4：单写 daemon、SQLite、统一 Run、快照、Docker、资源租约、日志／指标／会话、CLI/Web、auth、bench 与多节点 | `80bfe39`、`5923fdb`、`654bb86`、`df2679a`、`edd7fff`、`d64c274` | 保留，包括通知；多节点实现与两台真机验证分开 |
| 10-02—10-05 | 外部 CPU 占用、统一内外部 adapter 协议、逐任务资源、实测用量、OOM-invalid、配置比较／置信区间、独立数据目录和逻辑文件夹 | `52b4e98`、`f467d1e`、`4fee5c5`、`33612fd`、`c18d336` | 保留，属于调度和可追溯评测 |
| 10-08—10-10 | 预检／smoke、GPU 占用者、rescore、Harbor sidecar／shared verifier／collect hooks、retry consolidate、npm 与四宿主插件；飞书卡片／机器人 | `c612c06`、`c56b541`、`f8466ca`、`580e4e0`、`af43081`、`6cb0ee6`、`0db58ad`、`a6886d9` | 全部保留，包括飞书机器人和平台专属通知 |
| 10-12—10-21 | 追加任务、失败／无效 attempt 留证、状态一致性和访问保护、服务拆分、失败 checkpoint 与会话续跑、LongDS 原生 runner | `3a8dd84`、`40bdf4b`、`9ef37d4`、`352b574`、`d782e63` | 保留；checkpoint 只声明实际支持的恢复范围 |
| 11-02—11-06 | Agent 注册表和能力检查、GUI／BrowserGym、官方聚合与报告修订、角色 GPU／设备租约、MCP 工具桥、manifest/Python SDK、自动校准 | `01f29fe`、`ea7a7f6`、`05f8f2d`、`6254a8c`、`81482bc`、`1aa8292`、`a6be6b3` | 保留；工具桥是被评测 Agent 的接口，不是 Orbit 的科研编排 |
| 11-06—11-17 | 独立 Policy、LIBERO／SimplerEnv／RoboTwin 等原生具身评测、固定批次、episode 证据与模型接入；代码／工具／问答等 adapter 扩展 | `ca8f7f5`、`61f8263`、`4705e4a`、`35d631a`、`5f39c49`、`b40bb2a` | 全部保留，包括 benchmark adapter、Policy、模型接入和证据 |
| 11-06—11-11 | Agent／benchmark／配置聚合页、配置身份和修订、六维分类与产品目录；清除旧分类和拆出 TrialMachine | `a7565b9`、`52add50`、`3d23a52`、`3946aa3`、`97dc32a` | 全部保留，包括配置身份、历史／谱系页和分类目录 |
| 11-12—11-14 | ATIF 契约和转换、Run 轨迹存储、token 统计、环境与步骤对齐、原生 ATIF 采纳、导出、任务文件冻结 | `b79ea74`、`54d4661`、`480c9a9`、`ecf0d68`、`a4c8d37`、`6eb9ea3`、`80daa29` | 全部保留，包括任务集划分、冻结文件和摘要检查 |
| 11-12—11-17 | “自我改进实验室”定位、Evolution Gate 和配套计划／bundle 检查、进化试验脚本、reference evolver、no-change/notes/ACE、隔离编辑器、跨环境研究和迁移矩阵 | `8c3c2b3`、`bc8b4fe`、`5599484`、`f610bb8`、`9b47993`、`e149247`、`d70cdf9`、`b8543e6`、`dd5e1a9`、`2359fe4` | 删除 Gate、Evolver、迁移矩阵及专属流程；通用证据和输入校验保留 |
| 11-20—11-29 | 原生样本计划校验、benchmark 发现／准备／登记／能力预检、原生录制时间线与运行恢复修复 | `8bc7f9a`、`f3cc945`、`4b24a7b`、`88f0428`、`ff94097` | 保留直接服务评测的能力；接入教程保持薄层 |
| 12-01—12-02 | Warm 开发环境、候选导出／恢复／评测草稿、Scenario 生成／编辑／校准、Curricula 预算与证据、Evolution Web 工作流 | `848d004`、`9d5457a`、`54fe70f`、`ab2f476`、`bb94812` | 删除 Warm、Scenario、Curricula 及专属工作流；通用提交恢复与任务文件检查保留 |
| 12-02 | GPU 共享预留、CPU 实测准入、长等待容量保护、RAM 跨轮次预留、远端清理预算、资源覆盖与建议、历史检索和请求恢复 | `c7fc99d`、`1d253ee`、`f5eac1f`、`06d345c`、`7ed7ab7`、`4dc1874`、`aa7e424` | 保留；这是调度／记录可靠性，不是 RSI 策略 |
| 12-02 | HarnessGrad 整实验包装，随后增加按 native task/trial 提交的执行器 | `4fd20b8`、`b474509`、`e86452d` | 全部保留：整实验包装、任务级执行器和通用 submit |
| 12-03—12-04 | Web 视觉和导航整理、Agent 支持说明、pip／uv 的 Python 分发 | `5a9e88c`、`47c6496`、`9750dba`、`51b6672` | 保留可用性与薄分发；Python 包仍运行同一 TypeScript 核心 |

## 2. 保留的产品能力

除下节明确列出的六项及其专属依赖外，其他现有功能均保留；下表列出主要能力，不是可据以删除未列出功能的白名单。

| 功能组 | 保留范围 | 主要位置 |
| --- | --- | --- |
| 单一状态和接口 | daemon 唯一写者、SQLite 事务／迁移、CLI/HTTP/client、鉴权、提交身份与冲突检测、重启恢复 | `daemon/`、`store/`、`client/`、`contracts/`、`config/` |
| 执行 | Run、普通参数 Sweep、预检、Docker、原生 process runner、services/hooks、超时、取消、结束阶段、清理对账 | `runs/`、`executor/` |
| 代码和输入 | Git 快照、image/build、挂载、命名数据集、受限凭据注入、内容指纹 | `workspace/`、`images/`、`auth/`、`lib/bundle.ts` |
| 资源 | CPU/RAM/GPU/设备账本、共享显存预留、外部占用、队列、公平等待保护、用量采样与有依据的资源建议 | `resources/`、`runs/usage.ts`、`bench/resources.ts` |
| 多节点 | 现有 worker 放置、快照传输、日志／指标镜像、远端取消与清理恢复 | `cluster/`；两台真机验证仍欠缺 |
| 失败恢复 | 有界文件系统 checkpoint、明确请求的 resume、原失败记录保留 | `runs/checkpoint.ts`；不是任意程序的透明抢占恢复 |
| Agent 接入 | 已有定义和自定义定义、能力匹配、auth、原生会话转换、benchmark 工具桥 | `harness/`、`auth/`、`sessions/` |
| 评测 | Benchmark、BenchJob、Trial、Outcome、adapter 协议、原生 verifier、oracle/empty/repeat 校准、官方聚合与报告修订 | `bench/`、`contracts/{bench,adapter,calibration}.ts` |
| 可复现比较 | 任务集划分与冻结、样本计划、配置指纹和历史／谱系、预期配置校验、配对比较与置信区间、rescore、保留 attempt 的 consolidate | `bench/{revision,summary,samples,consolidate,task-sets}.ts`、`contracts/{bench,task-sets}.ts` |
| Benchmark 适配 | 现有 Harbor／manifest／SDK／native、GUI 和具身 Policy 适配、准备配方与可信证据 | `bench/benchmarks/`、`examples/bench-adapters/`、`examples/sdk/` |
| 结果与复盘 | 日志、指标、产物、note/folder、ATIF/token、证据导出、Web 的运行／评测／配置历史／资源／设置 | `records/`、`sessions/`、`packages/web/` |
| 外部编排 | 通用 Run 提交／查询／取消／取结果、HarnessGrad 整实验包装和任务级执行器、可透传的外部实验标识 | `cli/submission.ts`、`cli/harnessgrad.ts`、`cli/harnessgrad-task.ts`、`contracts/harnessgrad.ts`；继续使用 Run |
| 通知与展示 | 飞书机器人、平台通知、通用 webhook、浏览器通知、现有演示稿 | `feishu/`、`notify/`、`docs/ppt/` |
| 分发和宿主使用 | npm、薄 Python launcher、四宿主插件、`orbit`／`orbit-bench` 两个 skill | `packages/python/`、`plugin/`、发布脚本 |

配置摘要和预期摘要检查都保留：前者记录实际执行了什么，后者在输入改变时拒绝提交。
`expectedRevisions` 及实际摘要校验已恢复，并由 HTTP／CLI 回归测试覆盖。
配置历史／血缘、Configurations 页、旧 `/methods` 跳转、来源表单及相关测试和指南已恢复。
通用安全检查不随 `gate-bundle.ts` 整体消失；只移除六项工作流专用的决策逻辑。

## 3. 删除清单：仅六项

“分支已删”仅指本次盘点时已有未提交差异，不代表已合入、发布或通过退役兼容验证。
模块路径默认相对 `packages/orbit/src/`；删除同时覆盖这些功能专属的 API、client、CLI、Web、测试入口、打包引用和使用指南。

| 删除项 | 功能边界 | 主要范围／实施状态 |
| --- | --- | --- |
| Warm | 常驻开发容器、串行编辑命令、候选捕获／导出／恢复、候选评测草稿 | `runs/warm*.ts`、warm route/CLI、Web evolution 与 candidate-draft；分支已删；普通 checkpoint 和通用提交恢复保留 |
| Scenario | 生成／编辑／版本／校准工作流与专用 adapter | scenario 契约／bench／route／CLI／Web；分支已删；通用 benchmark adapter、manifest 和校准保留 |
| Curricula | benchmark 学习顺序、阶段预算、阶段证据与最终评测编排 | curriculum 契约／service／route／client／CLI／Web；分支已删；通用任务集划分和冻结保留 |
| Gate | 自研晋级门、统计晋级策略、计划生成、gate 判定及专用校准 | `contracts/gate.ts`、`bench/gate*.ts`、`cli/gate.ts`、Gates 页、gate 脚本／示例；分支已删；通用比较与输入校验保留 |
| Evolver | 自研候选编辑器、no-change/notes/ACE 基线、隔离编辑器和 pilot/study 流程 | `plugin/skills/orbit-evolve/`、`scripts/evolution-*`、`scripts/isolated-evolver*`；分支已删；外部框架接入保留 |
| Transfer Matrix | RSI 跨环境迁移矩阵、最终候选选择和配套研究对照编排 | transfer 契约／service／CLI／Web、专用 evolution-study；分支已删；普通跨作业 compare 保留 |

### 保留项与恢复结果

| 保留内容 | 当前处理 |
| --- | --- |
| 配置身份、历史／血缘、Configurations 页、`expectedRevisions` | 契约、校验、API／CLI、页面、表单、测试和指南已恢复；移除六项专属入口，保留记录与比较用途 |
| `evolve/gate/final` 任务集划分、`bench split`、任务文件冻结 | 保留现有契约、CLI、Web 和一致性检查；`gate` 分区名称不等于 Gate 晋级工作流 |
| HarnessGrad 整实验包装与任务级执行器 | 两种接入均保留，包括 CLI、结果命令、共享资源和指南 |
| 资源调度加固 | GPU 共享、CPU/RAM 准入、容量保护、远端清理、资源建议全部保留 |
| 飞书机器人、平台专属通知、通用 webhook 和浏览器通知 | 保留现有能力与指南 |
| 六维分类、产品目录、Web onboarding、Policy／模型清单、演示稿 | 保留，不纳入本轮删减 |

只清理六项工作流专属的旧路线图、教程、宣传入口和失效脚本引用；混合文档保留其他功能的内容。
Configurations 浏览器测试已恢复，其余 12 个退役流程的失效脚本入口已删除。混合浏览器测试保留通用检查。
打包时同步替换生成的 skills 目录，防止旧 `orbit-evolve` 残留；不因目录曾包含 RSI 而整目录删除。

历史 `docs/tasks/` 保留通用开发事实，不作为当前使用入口；已完成记录不继续改写。
包含已删文件的历史链接可以注明历史版本查看方式。当前 guides、状态、导航和包入口必须与实际可用命令一致。
其他既有功能和文档保持原范围；本轮不新增平台扩张或收缩决定。

## 4. 清理后的边界

| 参与者 | 拥有的职责 |
| --- | --- |
| 人、Agent、外部 RSI 框架 | 研究问题、候选内容、搜索／进化循环、学习顺序、晋级／淘汰策略、研究结论 |
| Orbit | 接受和识别请求、资源准入／调度、执行／取消／清理、原始结果和证据、已有 benchmark 的评测与比较 |
| Benchmark／原生 runner | 任务定义、观测／动作、原生 verifier 与评分语义；由 Orbit adapter 保持边界 |

同一任务的评分权只有一个明确来源：使用 Orbit Bench 时由 adapter 的 verifier／聚合协议定义；
委托外部原生任务时返回原生回执，Orbit 不重新发明评分。两条接入都落到同一个 Run 生命周期与资源账本。

调度可接受优先级、分组、预算和取消指令；根据候选成绩决定是否继续属于外层。
早停必须保留实际执行样本和未完成原因。共享 GPU 预留不是显存硬限额，checkpoint 也不是 GPU 进程状态快照。

Web 保留 Overview、Benchmarks、Agents、Evaluations、Runs、Resources、Settings 与 Compare，
另保留 Configurations／配置历史和谱系展示；它们记录配置来源与结果，不替外部框架决定下一轮候选。
六项工作流的专属页面与入口退出，其他页面保留。

## 5. 删除完成的验收条件

1. **旧库和活跃任务**：升级前备份并明确退役任务的排空／取消／清理流程；旧 JSON 读取后更新备注或状态不能无意丢字段。旧迁移不改写，遗留表先保留，不为删功能清除运行证据。
2. **请求语义**：新提交明确拒绝退役字段／命令；不能静默把 warm 请求变成普通 Run，或吞掉预期配置摘要。
3. **混合模块**：保留任务文件冻结、MethodRevision、预期配置校验、通用幂等恢复、可信 verifier、原生结果有效性。只移除本轮六项的专属工作流，共享能力保留。
4. **资源不变式**：执行结束、清理状态、评分有效性仍分开；确认清理后才能释放租约。退出的 feature 不得留下无法认领的资源。
5. **用户入口**：CLI/API/client/Web、package scripts、skills、指南、分发包不存在指向已删能力的可执行入口；来源归属和许可处理完整。
6. **验证**：`pnpm verify`、旧库读写与升级回归、发布包冒烟；执行／auth／Agent 路径改变时增加真实 Docker 检查，涉及 GPU 时验证任务自己的 GPU 资源。测试替身不能代替真实集成。

新 Warm 请求明确拒绝，历史 Warm 元数据及 Scenario 登记／快照保留；升级通过新增版本边界触发一致备份。
启动时通过原有生命周期取消遗留活跃工作，普通运行继续执行。旧证据表保留，见 [退役指南](guides/workflow-retirement.md)。

六项代码与入口清理、配置链恢复已实施；验证结论见 [状态](status.md) 和
[实施记录](tasks/20261206-six-workflow-retirement.md)。完整差异已复审，代码提交与正式发布分别处理。
