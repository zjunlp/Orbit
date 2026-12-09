# 资源调度与评测效率：设计方案与计划（主线 B）

状态：目标设计与分阶段计划，**尚未实现**（2026-12-09）。已实现的部分随阶段迁入 [design.md](design.md)，
本文同时更新状态。架构边界、模块依赖与现有契约以 design.md 为准。

## 0. 摘要

评测 Agent，尤其是大规模 RSI（harness 改进）实验时，一轮的墙钟时间主要耗在**排队、容器启动、保守的资源预约，
以及改进阶段的资源闲置**上，真正花在解题与评分上的时间反而不多。本方案在现有的单一 daemon、Run 生命周期和
资源账本之上，增加一组**可单独开关的调度模块**（M0–M8）。方案不针对某一个 RSI 框架，而是依据三类信息工作：
框架声明的工作负载结构（依赖、角色、决策规则），Orbit 自己的测量（画像），以及执行环境的可复用性。
目标是在**不改变每个 trial 的运行条件和评测决策**的前提下，缩短每轮墙钟时间、提高资源利用率，并提供评测预算基础能力。

## 1. 目标、非目标与成功指标

**目标**

1. 缩短 RSI 每轮（改进 + 评测 + 回传）的墙钟时间，以及独立评测作业的完成时间。
2. 提高 CPU／内存／GPU／IO 与推理端点的有效利用率，减少因保守预约和启动瓶颈造成的空转。
3. 提供评测预算基础能力：结果复用、流式结果、严格提前终止、预算上限与置信区间。
4. 同一套机制覆盖单方法／多方法、单数据集／多数据集、API／本地模型／VLA、单节点／多节点等场景。

**非目标**

- 不替框架做候选选择、数据划分或进化策略；不建立候选或进化状态机。
- 不新增第二个 Run 状态机、资源账本、记录库或执行路径；不引入 Kubernetes／Ray 一类外部控制面。
- 不提供 CUDA 显存硬限额、算力切分或抢占式 GPU 共享（沿用 design §4 的共享预留语义）。
- 不协调同一台机器上其他用户的 daemon（已知问题，见 status）。

**成功指标**（每个模块都按这些指标做消融）

| 指标 | 定义 |
| --- | --- |
| 轮次墙钟时间 | 一轮从改进开始到框架拿到全部评测结果的时间；独立作业则为提交到结果全部可读的时间 |
| 有效产出（goodput） | 每小时得到的有效评测数（valid trial／h），无效与重跑不计入 |
| 资源利用率 | 各资源实测使用量与可调度容量之比，按时间积分 |
| 单位成本 | 每条有效评测的 run-hours、token 数与费用 |
| 决策一致性 | 开启优化前后，框架得到的分数和选择结果是否一致（会改变决策的模块必须单独标注） |
| 条件一致性 | trial 的资源配额、超时、模型参数与 verifier 独立性在开关前后保持不变 |

## 2. 现状基线

### 2.1 已有机制（main）

| 机制 | 位置 | 说明 |
| --- | --- | --- |
| 资源账本与租约 | `resources/allocate.ts`、`resources/probe.ts` | CPU／内存／GPU／设备；外部占用感知；确认清理后才释放租约 |
| GPU 共享预留与按角色分配 | `resources/gpu-capacity.ts`、`Lease.roles` | 显式 `gpuReservationGB`；服务与独立角色分别计费 |
| 排队容量保护 | `resources/queue.ts`、`ORBIT_QUEUE_GRACE_SEC` | 无抢占；等待超时的请求可保护一个节点上的容量 |
| 启动保护 | `hostProtection`、`ORBIT_MAX_STARTING`（默认 4） | 数据盘少于 5 GB 或本地 starting 数达到上限时等待 |
| Docker 并发上限 | `maxConcurrentDockerRuns`（`orbit config max-docker-runs`） | 按持有活动租约的本地 Docker Run 计数，含启动与未确认清理；下个调度轮次生效，默认不限 |
| 阶段事件 | Run 事件 | 已记录排队原因变化、`image_ready`、`container_start`，配合租约、命令、阶段和清理时间戳可归因等待与启动 |
| 用量采样 | `runs/usage.ts`、`runs/sampling.ts` | cgroup 级 CPU／内存测量；内存准入扣除已测的匿名驻留量 |
| 失败快照 | `runs/checkpoint.ts` | 本地 Docker `commit` 与工作区副本；显式续跑 |
| 服务容器与 after 阶段 | `runs/services.ts`、`runs/phases.ts` | Run 旁的附属容器；同一容器内的后续阶段 |
| 多节点 | `cluster/`、`runs/placement.ts` | 主节点规划、worker 本机准入、镜像同步 |
| Bench 作业 | `bench/trials.ts`、`bench/service.ts` | 每个 trial 是先后两个 Run：solve，然后是独立的 verify |
| 评测 SDK | `assets/python/orbit_evals/client.py` | `prepare / submit / wait / evaluate`，可选 `context`；产物按文件读取 |

### 2.2 一次真实 RSI 运行暴露的瓶颈

一次 SWE-bench Verified + DGM（每轮 100 题、本地 LLM 解题、API 模型改进）的测量结果：

1. **启动吞吐决定批次下限**。每个 trial 要启动两次容器（solve、verify），因此
   `T_batch ≥ N_trial × 2 × t_start / S_max`，其中 `S_max` 是同时启动上限，`t_start` 是单次启动耗时（含镜像准备）。
   按实测值估算的下限，与“最后完成的任务光排队就用了二十多分钟”基本吻合。同期主机 IO 压力高，
   单纯提高 `S_max` 会拉长 `t_start`。
2. **内存预约远高于实测**：申请值约为实测峰值的 20 倍；启动中尚未测量的预约是内存排队的主要原因，
   实际并发远低于配置上限，CPU 平均占用低。
3. **改进与评测串行**：改进阶段约占总时间的三分之一，期间评测资源空闲；同一次改进产生的兄弟候选被拆成先后两个批次，
   各自承担长尾和冷启动。
4. **结果回传**：每轮数百次逐条 CLI 读取，形成固定的串行开销。
5. **模型服务暂未排队**；并发提升后需要先做限流，防止瓶颈转移过去。

## 3. 不变量

1. **只压缩等待与准备时间，不改变 trial 条件**：资源配额（容器 `--cpus`／`--memory`）、超时、模型和采样参数、
   verifier 独立性保持不变。有效预约只影响准入记账，不改变容器的硬限额。
2. **复用模板，不复用实例**：每个 trial 从干净状态开始；用过的容器只能销毁，不能交给其他 trial。
3. **会改变决策的优化必须由框架显式开启**（统计提前停止、子集评测、异步进化、结果复用），并在结果中标记。
4. **缺少信息时退化为保守行为**：没有依赖声明就按现有顺序串行处理；没有画像就按申请值准入；
   任何模块出错都回退到现有行为，而不是阻塞调度。
5. **单一状态源**：画像、模板索引与端点统计都是派生缓存，可以从记录重建，不成为第二个账本；
   执行结果、清理状态与评测有效性仍是三个独立字段。
6. **只触碰 Orbit 标签的资源**：模板镜像、预热容器与预取镜像都带 Orbit 标签，daemon 重启后可以对账回收。

## 4. 场景维度

场景不逐个定制，而是拆成五个互相独立的维度，每个维度由一个机制负责：

| 维度 | 取值 | 负责的模块 |
| --- | --- | --- |
| 工作负载结构 | 单方法／多方法分支；单数据集／多数据集；父子或兄弟候选；评测是否反馈给改进 | M3、M5、M6 |
| 资源形态 | CPU、内存、GPU、IO 密集；混合 | M0、M1、M7 |
| 推理来源 | 外部 API、本地 LLM 服务、VLA policy server | M4 |
| 执行环境 | 镜像构建／拉取／启动；跨轮重复任务 | M2 |
| 拓扑 | 单节点、多节点、异构节点 | M8 |

典型场景是上面维度的组合，也是验证矩阵（§8）的来源：

| 编号 | 场景 | 主要瓶颈 | 关键模块 |
| --- | --- | --- | --- |
| S1 | 1 个方法 × 1 个数据集 × API 解题 | 启动、改进阶段资源闲置 | M2、M1、M5、M6 |
| S2 | 同 S1，改为本地 LLM 解题 | 再加 GPU 推理吞吐 | M4 |
| S3 | 8 个方法 × 1 个数据集（论文实验） | 吞吐与公平；条件一致性 | M3、M1、M2 |
| S4 | 1 个方法 × 多个数据集（CPU 密集 + GPU 密集，如 SWE-bench + VLA） | 多维装箱 | M1、M4 |
| S5 | 两台服务器 | 放置与局部性 | M8 |
| S6 | 内存受限 | 内存准入 | M7、M1 |

## 5. 工作负载模型与声明

### 5.1 模型

```
Experiment ─┬─ Branch (一个 RSI 方法 × 一个 base harness × 一个数据集) ─┬─ Step: improve (框架侧或作为 Run)
            │                                                         └─ Step: evaluate ─ Batch (= Bench job) ─ Trial ─ solve / verify Run
            └─ ...
```

- **Batch** 就是现有的 Bench job：框架会阻塞等待的一组评测。
- **依赖关系**来自候选的 `parent`：兄弟候选之间没有依赖，可以合并调度；父子之间必须串行。
- **改进阶段**有两种接入方式：作为普通 Run 执行，复用会话、token 记账与资源测量（推荐）；或者由框架上报阶段心跳。

### 5.2 声明字段（加性、全部可选）

在 Bench job 的提交体中增加可选的 `workload`（contracts 中的 zod schema；旧客户端可以省略；不参与评测身份摘要，
只影响调度）。SDK 的 `EvaluationClient.prepare(..., context=...)` 把框架上下文映射到这里：

```
workload?: {
  experiment?: string            // 实验分组；公平分配与预算上限的单位
  branch?: string                // 方法分支
  generation?: number
  candidate?: { digest: string, parent?: string }
  role?: "train" | "val" | "test" | "calibration" | "background"
  feedsImprovement?: boolean     // 结果是否会反馈给后续改进；false 表示可以和改进阶段重叠执行
  decision?: { rule: "all" | "best" | "threshold", threshold?: number, allowEarlyStop?: boolean }
  weight?: number                // 实验权重，默认 1
}
```

- 未声明时：`role` 视为 `train`，`feedsImprovement` 视为 true，`decision.rule` 视为 `all`，即完全保持现有行为。
- 外部阶段心跳（可选）：`POST bench/workload/phase { experiment, branch, phase, state, at }`，只用于预测与填补空闲，不改变任何 Run 状态。

## 6. 调度核心

调度仍在 `RunService` 现有的调度循环中进行，不另起一个调度器。改动的是三个可替换的函数：
**排序**、**有效预约**与**启动闸门**。每个函数在对应模块关闭时，都回退到现有实现。

### 6.1 每轮调度

```
snapshot = probe()                         // 现有共享探测与 2 s 缓存
slack    = capacity(snapshot) − demand(queued + running)        // M3：多维资源余量
order    = sort(queued, key = priority)                         // M3
for run in order:
    req  = effectiveRequest(run)           // M1/M7：画像 p95 + 余量，按阶段，不超过申请值
    if !startGate.allow(snapshot):  break  // M1：按 IO/CPU/内存 PSI 调节的启动闸门
    node = place(run, req)                 // M8：局部性打分；单节点即本机
    if node: allocate(run, req, node)      // 现有联合分配器与租约
    else:    recordQueueReason(run)        // 现有排队原因与容量保护
if slack > 0: speculative(slack)           // M2 预取/预热、M5 后台评测
```

### 6.2 排序

`priority = (blocking ? B : 1) × weight × (1 + remainingCriticalPath / τ) + age / A`

- `blocking`：所属 Batch 是否正在被框架等待（`feedsImprovement=true` 且尚未完成）。
- `remainingCriticalPath`：同一 Batch 内尚未完成 trial 的预测耗时（M0）。在同一 Batch 内，按预测耗时**从长到短**（LPT）
  排序，压缩长尾。
- 多个分支或实验之间按加权主导资源公平分配（DRF）：主导资源份额最低的实验先得到资源。
- `age` 项防止饥饿；用户显式指定的 `priority` 仍然最先比较，与现有语义一致。

### 6.3 目标切换

| 状态 | 判定 | 行为 |
| --- | --- | --- |
| 资源有余 | 所有可运行工作都已准入，且仍有剩余容量 | 以延迟为目标：投机性预取、预热、提前跑后台评测（`role=background` 或 `feedsImprovement=false`） |
| 工作超过资源 | 有可运行工作因资源不足而排队 | 以吞吐和公平为目标：互补装箱、DRF；后台类工作不准入 |

两种状态共用同一个排序函数，所以单方法和多方法场景不需要两套算法。

## 7. 模块设计

每个模块都有配置开关 `scheduling.<module>.enabled`（在 `config.json` 中，也可用环境变量覆盖；默认关闭，
逐个模块验证后再改为默认开启）。开关状态写入 Run／Bench job 的记录，便于消融实验和复现。

### M0 画像与预测（基础，其他模块的前提）

- **阶段计时**：在已有的 `image_ready`、`container_start` 事件之外，补齐 `created`、挂载、网络与 agent 安装各步，
  与现有的排队原因、命令、阶段和清理时间戳组成完整时间线。不新增状态，只增加事件。
- **画像**：以 `(benchmark, benchmarkRevision, task, phase, candidateDigest?)` 为键，从已完成的 Run 计算耗时、
  CPU／内存峰值、IO 量与模型请求量的 p50／p95。画像存在一张派生表中，可以从记录全量重建；缺少候选维度时退化到任务维度，
  缺少任务维度时退化到 benchmark 维度。
- **端点统计**：从 ATIF 和 token 记账中提取每次模型请求的延迟与 token 数，按端点汇总。
- **轨迹导出**：`GET bench/jobs/:id/timeline` 与 `orbit bench timeline <job> --json`，供回放模拟器和用户分析使用。
- **改进器作为 Run**：在 RSI 评测指南中给出改进阶段以普通 Run 执行的示例，用来拆分模型调用、工具操作和候选校验的耗时。
- 落点：`runs/`（事件）、`records/`、`bench/resources.ts`（画像汇总）；contracts 增加时间线与画像 schema。

### M1 多维准入、互补装箱与启动闸门

- **有效预约**：`effective = clamp(p95 × (1 + m), floor, requested)`，默认 `m = 0.3`，`floor` 默认 0.5 GB／0.25 核。
  只用于准入记账；容器硬限额仍是申请值，不改变 trial 条件。样本数少于阈值（默认 5）时使用申请值。
- **启动中的预约**：容器启动阶段尚未测量时，按画像中的启动峰值记账，而不是全额申请值。这直接解决前面看到的
  “reserved but not yet measured” 型内存排队。
- **互补装箱**：同等优先级的候选中，选择需求向量与节点剩余向量点积最大的任务（Tetris 式对齐打分），
  使 CPU 密集和 GPU 密集的工作自然搭配。
- **启动闸门**：把固定的 `ORBIT_MAX_STARTING` 改为自适应的 `S`，在 `[S_min, S_max]` 区间内按 AIMD 调整：
  IO／CPU PSI `some avg10` 低于阈值，且单次启动耗时没有上升时，`S += 1`；压力超过阈值，或启动耗时 p50 比基线上升 50% 以上时，`S = max(S_min, S/2)`。
  `ORBIT_MAX_STARTING` 保留，作为上限。
- 与现有排队容量保护的关系：保护逻辑沿用，只把其中的“需求”换成有效预约。
- 落点：`resources/allocate.ts`、`resources/queue.ts`、`runs/service.ts` 中的启动保护。

### M2 环境层（新设计，不恢复 Warm）

| 机制 | 做法 | 正确性保证 |
| --- | --- | --- |
| 镜像预取与构建去重 | 按排序后队列的前 K 个 trial，后台 `docker pull` 或构建；以 Dockerfile + 上下文摘要去重构建 | 受数据盘余量约束；失败不影响正式启动路径 |
| **环境模板** | 对“依赖就绪、还没开始解题”的任务环境做 `docker commit` 快照（复用 `runs/checkpoint.ts` 的 commit 与清理逻辑），键为 `(镜像摘要, adapter 版本, setup 摘要)`；之后的 trial 从模板启动 | 模板只在 adapter 声明 `templateSafe` 时启用；setup 摘要变化时模板失效；按 LRU 和磁盘预算淘汰 |
| **verify 环境提前准备** | solve 运行期间，提前从镜像或模板 `docker create` 好 verify 容器（只创建不启动），solve 结束后立即启动 | verify 仍是独立的新容器，与 solve 容器无关；创建失败时退回原有路径 |
| 预热实例 | 资源有余时，按模板为排在前面的 trial 预先创建干净容器；未被使用或超时就销毁 | 只创建不运行；带 Orbit 标签，daemon 重启后对账清理 |
| 跨轮复用 | 训练集和验证集每轮重复评测同一批任务，模板天然跨轮复用；测试集只评测一次，不需要 | 同上 |

- 收益：把每个 trial 的第二次启动从关键路径上移走，降低 `t_start`，从而直接抬高 §2.2 中的批次下限。
- 落点：`executor/docker.ts`（create／commit）、`runs/launch.ts`、`bench/trials.ts`（verify 提前准备）；
  adapter 协议增加可选能力声明 `templateSafe`。

### M3 DAG 感知优先级与兄弟候选合并

- 根据 `workload.candidate.parent` 和 `generation`，识别属于同一代的兄弟 Batch，把它们的 trial 放进同一个调度池，
  按 §6.2 交错排序（不再是先跑完一个 job 再跑下一个），消除每个 Batch 各自的长尾和冷启动。
- 父子依赖由框架提交时序天然保证（子候选在父代评测完成后才会被生成）；Orbit 不推断、也不改变这一顺序。
- 多个分支之间用加权 DRF 分配；`role=test` 的 Batch 默认使用最高的 `blocking` 权重，因为它通常是实验的最后一步。
- 落点：`bench/service.ts`（提交时把 `workload` 写入 job）、`runs/service.ts`（排序函数）。

### M4 推理端点

- **端点注册**：`{ name, kind: api | local | policy, limits: { concurrency?, rpm?, tpm? }, replicas?: [baseUrl] }`；
  trial 通过 auth profile 的 `baseUrl`／`model` 映射到端点。
- **准入**：端点并发作为一种资源进入准入；外部 API 用令牌桶限速，并按记录的 token 计入花费。
- **自适应并发**：按端点请求延迟的 p50 做 AIMD：延迟比基线上升超过阈值时降低并发上限，延迟平稳时逐步提高。
- **本地服务**：本地 LLM 或 policy server 作为持有 GPU 租约的长期服务 Run；按“并发 → 吞吐／延迟”曲线确定有效容量；
  副本扩缩为后续可选能力；同一候选的请求固定发往同一副本，提高前缀缓存命中。
- **VLA**：模拟器按 trial 计费，policy 按服务计费，优先放在同一节点（M8）。
- 落点：`resources/`（端点容量）、`auth/`（profile 到端点的映射）、contracts 增加端点 schema。

### M5 填补空闲

- 资源有余时，准入后台类工作：`role=background|calibration`，或 `feedsImprovement=false` 的验证集评测。
  这类工作的资源份额有上限（默认 30%），并且只在预测耗时能在下一批阻塞工作到来前结束时才准入
  （因为没有抢占，这样做避免占住后续需要的资源）。
- 投机性准备（M2 的预取、预热）也只在资源有余时进行。
- 改进阶段的心跳或改进 Run 提供“下一批评测预计何时到来”的信号；没有信号时只做镜像预取。
- 测试集不提前评测（协议要求它只评测最终选出的候选）。

### M6 评测预算

| 能力 | 做法 | 是否改变决策 |
| --- | --- | --- |
| 流式结果 | 每个 trial 完成并清理后立即通过 SSE 和 SDK 迭代器回传；新增批量产物读取接口 `POST bench/jobs/:id/artifacts:batch`，代替逐文件 CLI 读取 | 否 |
| 结果复用 | 以 `(候选摘要, 任务, 模型配置, 种子, benchmark 版本, verifier 版本)` 为键复用已有的有效结果；需要显式开启；结果标记为 `reused` 并指向来源 trial | 否（结果相同），但必须标记 |
| **严格提前终止** | `decision.rule = best` 或 `threshold` 且 `allowEarlyStop = true` 时，若剩余 trial 全部通过也无法超过阈值，就取消剩余 trial，Batch 标记为 `stoppedEarly` | 不改变“是否超过阈值”这一结论，但不再给出精确分数，因此必须由框架开启 |
| 预算上限 | 按 `experiment` 累计 run-hours、token 与费用；超过上限后新提交排队或拒绝（可配置），已运行的 trial 不受影响 | 否 |
| 置信区间 | 二元评分的 Batch 结果附带 Wilson 区间，提示框架两个候选的差距是否在噪声范围内 | 否 |

统计意义上的提前停止、子集评测属于“近似模式”，以后再评估，并且必须由框架开启。

### M7 内存弹性

按风险从低到高：

1. **按阶段预约**（与 M1 共用画像）：例如解题阶段大多在等模型返回，占用内存很少；安装和构建阶段才是峰值。
2. **限制同时处于峰值阶段的任务数**：靠画像识别峰值阶段，限制的是这类任务的数量，而不是总并发。
3. **共享只读内存**：同一镜像的容器共享 overlay 页缓存；模型权重由一个服务进程加载，通过 mmap 共享。
4. **软限加硬限**：容器硬限额仍是申请值；另设软限（cgroup v2 `memory.high`，实现前核实 Docker 参数对应关系），
   并用内存 PSI 暂停新准入。
5. **压力下的处理**：对低优先级且可恢复的任务执行 `docker pause` 或 checkpoint；不可恢复的任务取消后重新排队，
   作为基础设施事件计入（不算 Agent 失败）。
6. **跨节点转移**：内存密集的任务放到内存富余的节点（M8）。zram／swap 只作为最后的缓冲，不纳入默认策略。

### M8 多节点放置

- 放置打分：`score = 资源对齐 + α·镜像已存在 + β·模板已存在 + γ·端点同节点 − δ·节点压力`。
- 异构分工：GPU 节点承载推理服务和 VLA，CPU 节点承载容器评测；同一 trial 的 solve 与 verify 可以放在不同节点
  （verify 只需要 solve 产出的补丁或产物）。
- 镜像分发：本地 registry 镜像；预取（M2）按目标节点执行。
- 主节点只做规划，worker 仍以本机测量准入（design §8）；两台真机的验证是这个模块的前提。

## 8. 验证方法

1. **轨迹回放模拟器**：输入 M0 导出的时间线（到达时间、各阶段耗时、资源曲线、依赖关系），离线复用**真实的**分配与排序函数
   （`resources/allocate.ts` 等纯函数），输出不同模块组合下的轮次墙钟时间、利用率与排队分布。
   模拟器位于 `scripts/` 或测试辅助代码中，不进入 daemon 运行路径。
2. **场景矩阵**：S1–S6（§4）。每个模块做“全开”和“全开减去该模块”的消融对比。
3. **真实运行**：S1、S3 在本机真实执行；S5 需要两台真机。报告时把真实运行和模拟结果分开写。
4. **决策与条件一致性检查**：对比开启优化前后，每个 trial 的资源配额、超时与模型参数（必须完全一致）、
   评测结果分布（模板路径与冷启动路径在 empty／oracle 校准上必须一致），以及框架的选择结果。
5. **校准回归**：M2 模板路径必须通过现有 calibrate（empty／oracle／重复／清理／重评分），才能对该 benchmark 启用。

## 9. 分阶段计划

| 阶段 | 内容 | 涉及模块 | 验收 |
| --- | --- | --- | --- |
| **P0 测量与回放** | M0 阶段计时、画像派生表、时间线导出；改进器作为 Run 的示例；回放模拟器最小版，能复现一次真实运行的轮次时间（误差 ≤ 15%） | runs, records, bench, contracts, scripts | `pnpm verify`；对真实运行的回放误差达标 |
| **P1 启动与准入** | M2 的 verify 提前准备、镜像预取与构建去重；M1 有效预约与启动闸门；M6 的流式结果与批量产物读取 | executor, runs, resources, bench, client, SDK | S1 真实运行：批执行时间与回传开销显著下降；trial 条件不变；校准一致 |
| **P2 结构感知** | 工作负载声明（contracts 与 SDK）；M3 兄弟候选合并、LPT 与 DRF；M4 端点限速与自适应并发；M2 环境模板（只对声明 `templateSafe` 的 adapter 启用） | contracts, bench, runs, resources, auth, adapter 协议 | S1、S2、S3 回放与真实运行；多分支公平性指标；模板路径通过校准 |
| **P3 弹性与扩展** | M7 内存弹性；M8 多节点打分（先在同机双 daemon 上验证，再上两台真机）；M5 填补空闲；M6 结果复用、严格提前终止、预算上限与置信区间 | resources, runs, cluster, bench | S4–S6；两台真机；决策一致性报告 |

每个阶段一个 `feat/` 分支和一份任务记录；契约变化在同一分支同时更新 daemon、client、CLI、Web、SDK 与测试；
阶段完成后，把已实现的契约迁入 design.md，并更新本文状态。

## 10. 风险与开放问题

| 风险 | 应对 |
| --- | --- |
| 有效预约低估峰值，导致 OOM | 只影响准入记账，容器硬限额不变；OOM 计为基础设施事件并自动重排；画像带余量，并按 OOM 事件自动上调 |
| 模板与冷启动结果不一致 | 只对 `templateSafe` 的 adapter 启用；启用前必须通过校准回归；模板键包含 setup 摘要 |
| 提前创建的 verify 容器占用磁盘或残留 | 只创建不启动；带 Orbit 标签；daemon 重启后对账清理；受磁盘保护约束 |
| 框架不提供工作负载声明 | 全部回退到现有行为；M0、M1、M2、M4、M7 不依赖声明也能工作 |
| 多方法实验的条件公平性 | 不变量 1；记录每个 trial 的实际配额与开关状态，供论文报告 |
| 自适应参数调不稳 | 先在回放模拟器中调参；保留固定上限作为兜底；所有参数都可配置 |
| 同机其他用户的 daemon 抢占同一张 GPU | 已知问题，不在本方案范围内；外部占用感知仍然生效 |

**开放问题**

1. 严格提前终止：只需要知道“谁最好”的框架是否默认开启？目前的设计是默认关闭，由框架显式开启（M6）。
2. 改进阶段的异步执行（第 N 代还在评测时就开始改进第 N+1 代）属于框架的算法变体；Orbit 只提供流式结果和优先级支持，是否需要额外的接口有待讨论。
3. 本地模型副本自动扩缩是否进入 P2，取决于 S2 的测量结果。
