# 跨实验反馈调度

适合多条 RSI 链共用一个评测节点。框架在依赖满足后提交 Job，声明哪些 Job 要一起等反馈。Orbit 只在当前可行的 Run 中选下一项。框架仍决定候选、题目、独立验证、扩评、停止和反馈消费顺序。预测不会触发提交、改变配额或预留空闲机器。

## 启用与对照

在独立的 Orbit home 启动同版本 daemon。以下示例用源码入口，评测注册和其他 CLI 命令在同一 home 下执行。不要切换正在使用的 daemon 的配置。

```sh
export ORBIT_HOME="$(mktemp -d)"
ORBIT_SCHEDULING_POLICY=lookahead pnpm orbit daemon
```

daemon 启动时读取开关。未设置时维持原队列，也不计算候选顺序。设置成不认识的名称会报错。做对照时，各组都显式设定策略，保持相同硬件、并发上限、准备方式和提交窗口。每组可从空历史开始，使用独立的 Orbit home、放行时刻和框架工作目录。

| 策略 | 如何挑选同优先级的可行 Run |
| --- | --- |
| `static-split` | 每链等份且不可借用，份额内仍按原队列顺序 |
| `fifo` | 原队列顺序，额外计算并记录同状态对照 |
| `chain-rr` | 优先最久未获租的链。首个可行批次内有估时缺失就按 FIFO，否则先发长任务。轮转记录只在本 daemon 内有效 |
| `sjf-cp` | 短批优先。当前批次剩余持租总量升序，批内先处理预计耗时长的 Run |
| `online-lpt` | 跨链、跨批选择当前预计持租工作量最大的可行 Run，同分按原序。遇到首个无估时项只重排其前面的可行项 |
| `caas-adapted` | 先比较到达时间桶，同桶时优先已完成改进轮数多的链，再按平均改进耗时桶升序，最后按原序 |
| `ready-best-fit` | CPU 和内存需求占当前可用量的比例，加 GPU 需求占设备总数的比例，取最大值 |
| `gap-only` | 预计改进间隔降序，同分先选短批 |
| `feedback-first` | 预计改进间隔加下一批总工作量降序，同分先选短批，不乘到达概率 |
| `no-feedback` | 屏蔽后继预测，只比较可见工作如何更早完成 |
| `coverage-first` | 优先尚未获得解题租约的可行链。缺时长时按链轮转，否则沿用 no-feedback |
| `structure-first` | 与 coverage-first 共用首次覆盖，用声明的下一段物理工作量比较可估的候选 |
| `delivery-first` | 按当前测量轮优先交付完整批次，兼顾已等候较久的首次解题 |
| `lookahead` | 逐批推算先发该批时的预计整组完工时间，取最小值，同分按简单反馈优先 |

调度只比较连续的同优先级本机请求。未声明提示、已达到排队保护时限、从主节点接收或需要跨机选址的 Run 保持原队列位置。独立验证保留较高优先级。硬件资源、启动位、Docker 并发、认证及容量保护照常生效，获租前复核，确认清理后释放。

### 结构提示与首次覆盖

在新的独立 daemon 启动前设置 `ORBIT_SCHEDULING_POLICY=structure-first`。仅比较当前连续可行且优先级相同的本机请求。使用 `coverage-first` 可单独观察首租覆盖与缺时长时的轮转。各条链须共享同一放行时刻，在 [RSI 插件](rsi-evaluation.md)原有的 `scheduling` 中加入 `plan`。下面示例声明了每个测量步都必须完整评测的 RRSI 实验。放行时刻应替换成实际值。

```json
{
  "chain": "search-a",
  "released_at_ms": 1800000000000,
  "plan": {
    "id": "training-v1", "method": "rrsi", "mode": "full",
    "rounds": 3, "train": 20, "separate_verifies": true
  }
}
```

- `method` 支持 HarnessGrad 的 dgm、rrsi 与 FlashRSI 的 opro、gepa。仅用于每个 Trial 一次物理解题的计划。`train` 为每次完整训练的物理解题数，`separate_verifies` 表示每次解题另有一次独立验证。一体化 Trial 传 false。GEPA 另传 `dev`，原生模式另传 `minibatch`。提交时校验实际解题数，调用方负责如实声明验证方式、轮数及分支规则。
- `mode=full` 要求调用方已实施每轮一个候选或回放并全评的协议。此配置不会替框架生成或补测任何任务。原生搜索使用 `native`，`rounds` 是测量步或迭代的硬上界。GEPA 初次 dev 后才评测首个 parent，中间 screen 后是否扩评仍未知。原生多子代数量未知时只声明条件分支。保留原 `progress.rounds` 计数，不把回放当新候选。更换计划要新建工作目录，不能带外部历史，留出集不参与。
- 新 CLI 在提交前要求 daemon 的 `bench.schedulingStructure` 能力。每批 `workload.structure` 冻结当前规模、阶段与出边。仅用本次放行本链已成功且清理释放的租约，按 solve 和独立 verify 中位数乘下批对应物理数量后相加。无验证样本时不补零。条件工作量表示该分支发生时的成本，不假定一定生成。
- 每条链获得首次 solve 租约即完成覆盖，包括正在执行或后来失败的任务。无需等待所有链提交。混合放行或缺结构时沿用只看可见工作的顺序。当前时长不足时按链轮转。估计足够时以 no-feedback 为参考，若参考项的后继未知则不越过它。至少两个可比批次时优先下批工作量大者，所有可比项均有间隔估计时才一同加上间隔。确认终止的后继工作量为零，打平保留参考首选。不会实际提交预计后继。
- `orbit bench timeline <job> --json` 的 `scheduling.structure` 记录模式、参考首选和可比批次数。`forecast.structure` 只描述实际获租者，`structuralWork` 以该任务声明了下批数量的快照为分母。历史 `next` 覆盖率和 `lookahead` 推演仍单列。

### 完整反馈优先

`ORBIT_SCHEDULING_POLICY=delivery-first` 使用上面的同一份计划。它按实际提交的 Job 估算到报告所余的工作量。框架仍决定哪些报告合起来足以开始下一轮。调度器不会预先提交下一阶段，也不会为了等某个 Job 而闲置资源。

1. 从已有 Trial 记录按 Job 统计待创建、解题中、验证中的题次。同一测量步的不同候选各算一份 Job。已结束题次不再计入，重判仅计当前阶段。仅支持每题一个 solve，独立验证时每题一个 verify。没有计划、同一批计划冲突、混合放行、规模或验证方式不匹配时回退到 no-feedback。
2. 若有链尚未获得首次 solve 租约，且可行解题请求已等候排队保护期的四分之一，先给其中最老的请求一次机会。这是排序优先级，不保证实际开工时刻。原排队保护线、独立验证优先和资源门槛保持不变。
3. 否则优先当前可行 Job 中较早的 `measurement`，各方法仍遵循各自的测量协议。同轮所需阶段都能估时，按剩余解题数乘本链解题中位耗时，加剩余独立验证数乘验证中位耗时，再扣除正在执行的部分。每个活跃阶段至少保留 1 毫秒。缺任何必需时长时整组比较未完成题次占该 Job 题次总数的比例。两种比较均取较小者。同分时优先已声明必需且直接接续的批次，再按队列原序。
4. 时间线 `scheduling.structure.delivery` 给出测量步、题次总数、剩余解题与独立验证数以及直接依赖。可选 `remainingMs` 为累计持租工时，不能当成实际交付时间。`deliveryWork` 统计同一测量轮内至少两份 Job 能按工时排序的次数，分母另含按比例排序的次数。首次保护和测量轮选择单列。

### 自适应并发

只想改变并发时，保留原排序开关，给独立 daemon 设置 `ORBIT_ADAPTIVE_CONCURRENCY=1`。以下示例用 Shared FIFO，换成 `caas-adapted`、`feedback-first` 或 `lookahead` 时使用同一套控制器。

```sh
export ORBIT_HOME="$(mktemp -d)"
pnpm orbit config max-docker-runs 24
ORBIT_SCHEDULING_POLICY=fifo ORBIT_ADAPTIVE_CONCURRENCY=1 pnpm orbit daemon
```

- 不设或设为 `0` 保持固定并发。自适应模式以本机 `max-docker-runs` 为硬上界，未设时取 48，最低为 1。修改上界会限制下一次准入，控制器不回写配置。固定配额 `static-split` 与自适应互斥。
- `ORBIT_ADAPTIVE_INITIAL`、`ORBIT_ADAPTIVE_WINDOW_SEC`、`ORBIT_ADAPTIVE_STEP` 为正整数，默认分别是 8、60、4。初值受上界限制。每个 daemon 独立计数，重启从初值开始。比较各策略时使用相同的上界、初值、窗口、步长、压力来源和 `ORBIT_MAX_STARTING`，每组独立启动。
- 有本地 Docker 或 Compose 请求等待时，调度器在满一个窗口后按实际经过的时间结算一次。启动、运行和清理均占位。并发下调只延后新准入，现有租约照常执行。有效上限低于持租数时禁止回升。队列短暂为空且仍有持租任务时保留观测。完全空闲时保留上限，清空比较历史，尚未处理的 OOM 留到下次决策。
- 评测窗口以每分钟有效 Trial 数为吞吐。只有确认清理并提交结果后才计数，零分有效，独立验证不重复计数，取消、重判和归并的历史结果不计。普通任务窗口用每分钟成功且已清理的 Run 数。两种速率分开比较。
- 若出现 OOM、可用内存 ≤10%、CPU 忙碌 ≥95%、Linux I/O PSI 的 `some avg10` ≥20%、网关有请求排队，或推理延迟超过上窗的 1.5 倍，上限乘 0.75 向下取整。Docker 平均启动耗时同时超过 1 秒和上窗的 1.5 倍也会下调。启动耗时从获租到容器启动，Compose 的进程启动时间不作为容器启动样本。
- 没有观察到满额排队、存在无效评测、配置的推理信号不可用或没有成功样本时，不按吞吐升降。连续可比窗口中，两窗各至少 2 个样本且速率下降 ≥20% 时同样下调，增长不足 5% 时维持。其余有需求和有效吞吐的窗口按步长上调，包括首次取得有效样本时。降并发后的首窗不与降前速率比较。
- 可选的 `ORBIT_ADAPTIVE_INFERENCE_FILE` 指向一个本机常规文件的绝对路径。由网关采集程序原子替换 JSON 文件，例如 `{"observedAtMs":1800000000000,"waiting":0,"latencyMs":120}`，时间戳应替换为采样时的 Unix 毫秒。超过 30 秒、未来时间、缺失、无效、符号链接或超过 64 KiB 时暂停增长，其他压力信号仍可降并发。未配置时不读取网关，也不改变模型服务并发。
- 在 `orbit resources --json` 中查看 `resources.admission.adaptive`。其中 `limit` 是当前准入值，`ceiling` 是硬上界，`last` 是最近一次结算，含原因及当时的实际持租数。Web Resources 同步显示。每个窗口还在当时首个本机候选 Run 的事件中保存一条 `concurrency` 记录，可用 `OrbitClient.events(id)` 汇总。即使降并发时未能派发也会留记录。
- `orbit bench timeline <job> --json` 的 `runs[].scheduling.adaptive` 只覆盖有排序决策的派发。原生队列、无提示或已受排队保护的 Run 可能没有此项。CLI 的派发限额范围和 Web Job Timing 采用同一口径。重建并发轨迹时结合窗口事件和租约时间。

#### 有界试探

上述升降规则对应版本 1。设置 `ORBIT_ADAPTIVE_CONCURRENCY=2` 独立启用第二版，同样与 static-split 互斥。默认和版本 1 行为保持不变。两个版本使用相同的硬上界、有效反馈计数、启动与资源检查，不抢占已有租约。

- 按调度快照累计仅增加一个并发名额就可放行的等待时长。增长要求窗口末仍有这种需求且持续至少半窗。有效吞吐支持时，单次最多增加配置步长与当前上限四分之一向下取整中的较小值，最低步长为 1。已配置网关但缺少可比延迟样本时只试增 1。
- 无完成样本时，连续两窗需要 CPU <85%、可用内存 >15%、I/O 压力 <10%、没有故障、拥塞或未释放的超额租约。评测还需网关提供充足的排队覆盖和近期服务进展。此时仅试增一个，若只靠进展接受了试探，则须有有效题次完成才允许再次无样本试增。无网关的普通非评测任务可按本机信号试探。
- 两窗未使用新槽则撤回。实际使用后观察两个完整窗口，压力、无效评测或缺少进展可使试探回退，回退后冷却两窗。OOM、CPU、内存或 I/O 压力仍可立即收缩。旧任务未释放至新上限期间及落稳首窗不重复响应软压力。连续两个可比窗口的推理延迟或启动异常才触发常规软降档。
- 网关仍用原文件。版本 2 分开判断 `observedAtMs` 与可选 `latencyAtMs` 的新鲜度，缺近期延迟时保留有效 `waiting`。同类请求用 `latencyGroup` 和至少 5 个 `latencySamples`，配合 `latencyMs` 与最近三个稳定窗口内同组观测比较。可选 `windowMs`、`queueCoverageMs`、`queuePeak` 和 `requests` 分别为滚动时长、有效覆盖时长、最大排队数和完成请求数。无样本试探要求滚动时长不超过实际窗口的 1.25 倍，覆盖时长扣除采样年龄后至少占 75%，峰值为 0，且有已完成请求或可比延迟样本。旧格式缺这些证据时保持保守。
- `resources.admission.adaptive` 的 `version`、`probeFrom`、`cooldown` 与窗口的 `blockedMs`、`drainingMs`、`pressure` 等用于审计。控制器仅在 daemon 内维护临时状态，重启后从配置初值开始。

#### 低并发恢复

`ORBIT_ADAPTIVE_CONCURRENCY=3` 沿用版本 2 的硬上界、真实饱和需求、试探、回退与冷却规则，可独立搭配任一种非固定配额排序。差异如下。

- 低于初档且有有效吞吐时，若 CPU <85%、可用内存 >15%、I/O 压力 <15%、负载已回到上限、有至少半窗真实受限、无压力或冷却，已配置网关时还要求新鲜的零等待，可在旧租约回落后试增至多 2 个名额，受配置步长和初档限制。前一正常窗口有有效题次且无 OOM 和无效题次时，下一健康窗即使没有吞吐样本也可试增 1，前后窗口时长均不得超过配置的 1.25 倍。上窗完成量不重复计数。
- 无有效题次时，低于初档且有本地成功释放的 Run 可在一窗低压后试增 1。旧网关单次新鲜零等待及延迟读数仅为弱活动证据，须结合连续两窗低压。相同时间戳的延迟样本只采一次。仅凭弱活动确认的试增不得连续叠加。缺压力信号、推理排队或无效判分仍阻止试增。
- 使用增量槽达到半窗且有有效吞吐，或在初档及以下另有完成进展时，允许提前确认。最多保留已实际使用的档位。试探中一次孤立的启动延迟突增可以等一窗再判，连续异常回退。OOM、CPU、内存及 I/O 硬压力仍立即降档，未确认名额一并收回。窗口的 `evidence` 与 `reason` 区分活动来源和最终动作。

#### 宿主与推理双上限

设置 `ORBIT_ADAPTIVE_CONCURRENCY=4` 可在本机同一解题服务池上启用以下两项。它们默认同时启用，可分别用 `ORBIT_ADAPTIVE_IO_FILTER=0` 或 `ORBIT_ADAPTIVE_SPLIT=0` 关闭，恢复相应的版本 3 行为。开关只接受 0 或 1。原有策略、默认准入和固定配额互斥规则不变。

- **宿主 H** 沿用 Docker 并发上限、初档、步长和窗口。所有活跃 Docker 和 Compose 租约都占 H，CPU、内存、OOM、启动延迟和 I/O 压力作用于 H。
- **推理 Q** 默认与 H 初档及硬上界相同。正整数 `ORBIT_ADAPTIVE_INFERENCE_INITIAL` 和 `ORBIT_ADAPTIVE_INFERENCE_MAX` 可分别指定初档和上界，两者均受本机 Docker 硬上界限制。Q 可以高于当前 H。Q 计可能使用解题服务的运行数，无法直接得出模型端在途请求数。
- 只有本机内置 SWE 判分计划声明独立环境、使用已固定的适配器与运行脚本、通过命令及挂载检查且没有外部服务或基准凭据等额外依赖，才可只占 H。解题、整合式 Compose 运行、历史未标记记录与远端任务均占两类名额。自填标签不能豁免。两类名额都保留到清理确认。Q 满时本地独立判分仍需通过启动、H、队列保护及其他硬约束。
- 在网关文件缺失或排队样本过期时不提高 Q。没有配置网关时，Q 保持初档。共享队列出现等待或窗口峰值为正时冻结扩容、撤回推理试探，连续两个相邻窗口拥塞才降低已确认的 Q。可比服务延迟持续升高也会收紧 Q。推理侧只计实际占用 Q 的成功释放。独立判分的完成不能为 Q 提供进度证据。
- 受限时间分别按只加一个 H、只加一个 Q、两者各加一个时的可行性计算。若同时加一才能解阻，且该需求持续至少半窗、两侧均满足试探条件，联合试探最多新增一个解题名额。两边都要实际使用并确认，任一侧失败则一并收回，硬压力可进一步收紧对应上限。调低后只限制新准入。规划器按两类租约的预计释放顺序模拟排空。

**I/O 压力确认** 使用 Linux PSI。单次 `some avg10` 达到 20% 时暂停增长，试探中允许孤立尖峰观察一窗。连续两次达标且间隔不超过配置窗口的 1.25 倍，或当前同时满足 `some avg60` 达到 20%，才按持续压力处理。试探先回到已确认档位，稳定档位按原规则收缩。排空和随后稳定期间不连续减档，也不把这些旧负载的读数接到新档位。遇到 `some avg10` 达到 40% 或 `full avg10` 达到 20% 立即保护。CPU、内存和 OOM 硬保护始终生效。缺少数据保持未知。

在节点资源中查看 `activeDockerRuns`、`activeInferenceRuns` 和 `adaptive.inference`。窗口的 `ioState`、`inference`、`jointBlockedMs`、`jointProbe` 分别记录 I/O 状态、推理动作、联合受限时长与联合试探。统计降档须检查 `to < from`，单独区分直接下降和试探回滚，触达下限后的压力告警不会再减少名额。

#### 共享推理排队与单槽恢复

`ORBIT_ADAPTIVE_CONCURRENCY=5` 使用版本 4 的双上限。保持 `ORBIT_ADAPTIVE_SPLIT=1`（默认），可用 `ORBIT_ADAPTIVE_QUEUE_ATTRIBUTION=0` 或 `ORBIT_ADAPTIVE_FLOOR_RECOVERY=0` 分别关闭新排队规则或单槽恢复，开关只接受 0 和 1。两项都关闭时沿用版本 4 的动作。原默认行为不变。

**网关信号。** 使用同一个 `ORBIT_ADAPTIVE_INFERENCE_FILE`。下列字段均为可选非负整数。归属由网关根据可信的请求来源统计，本地指该控制器所管理的工作负载。总量和本地统计须来自相同服务池、时间点或窗口，聚合多路服务的排队时长按时间并集计算。没有归属信息时省略字段，只有明确测得零时才写 0。

| 字段 | 定义和边界 |
| --- | --- |
| `localWaiting` | 当前本地等待数，不能超过 `waiting` |
| `queuedMs` | 有等待的覆盖毫秒数，需要有效 `queuePeak`，不能超过正的 `queueCoverageMs`，峰值为零时只能为零 |
| `localQueuedMs` | 有本地等待的毫秒数，不能超过 `queuedMs` |
| `localRequests` | 该窗口本地已完成请求数，不能超过 `requests` |

缺失或越界的局部计数不抹去有效的全局告警。排队样本超过 30 秒、来自未来、重复或倒序时不增加 Q。窗口记录最后一次读取的采样时间 `queueAtMs`，以及 `inference.queueState` 和 `inference.queueScope`。归属表示观测到的等待请求来自哪里，不足以判断是谁造成了拥塞。未知归属保持 `unknown`。当前有等待时优先使用当前计数，窗口中有本地等待但当前都来自其他来源时记录 `mixed`。只有历史峰值时可由排队时长判别是否观察到本地等待。

- 出现当前等待时暂停 Q 增长、撤回未确认的推理试探。连续两次新鲜等待且相隔不超过配置窗口的 1.25 倍，或可信的本地等待已覆盖半个决策窗口，视为持续拥塞。仅观察到其他来源等待时保留已确认 Q。归属未知且本地没有占用 Q 时也保留。其余持续拥塞沿用降档保护。排空和稳定期不重复降档。
- `waiting=0` 且只有滚动峰值，保留告警并标记 `peak`。仅当扣除采样年龄后覆盖至少决策窗口的 75%、采集窗口不超过决策窗口的 1.25 倍、本地占 Q 的运行成功释放，且没有测到半窗或更长的排队时，才可按原规则试增 Q。未测量持续时间时保留未知状态，低于初档可恢复到初档，达到初档后最多试增一槽。共享请求总数不能替代本地完成证据。新鲜的单点延迟仍只作弱活动提示。
- **宿主恢复。** H=1 且有一个活跃租约，连续至少两窗有半窗以上的真实可放行需求受阻，才允许在缺完成样本时试增一槽。要求 CPU <85%、可用内存 >15%、I/O some avg10 <20%，已知的 some avg60 <20%、full avg10 <10%，网关新鲜且当前无等待。缺短窗压力、长时间采样中断、无效评测、排空、冷却及其他硬约束仍生效。H、Q 同时受限时仍须双方同意。新名额至少使用半窗且有实际完成或有效反馈才可确认。未使用、持续缺证据或出现压力时按试探规则撤回。
- 从 H=2 降到 1 会减半容量。仅当两个槽都在使用、仍有真实受阻需求、本窗已有进度且安全余量充足，在仅凭短窗 I/O 判断持续压力时允许多观察一窗，记为 `io-floor-watch`。长窗高压、严重压力和连续第三次高压不会获得此宽限。窗口的 `floorWindows` 和 `floorProbe` 记录受阻计数与试探。查看效果时应同时核对实际持租、排空、试探确认、有效完成和反馈发布时间。

### 固定配额

`static-split` 适用于单机，启动时用 `ORBIT_STATIC_CHAINS` 指定一次完整链名单，逗号分隔且不重复。示例中每条链有两个 Docker 名额。

```sh
export ORBIT_HOME="$(mktemp -d)"
pnpm orbit config max-docker-runs 4
ORBIT_STATIC_CHAINS=search-a,search-b ORBIT_SCHEDULING_POLICY=static-split pnpm orbit daemon
```

- 设链数为 k，全局 Docker 并发上限为 C。每链最多占 `floor(C/k)` 个 Docker 或 Compose Run。余数和其他链暂时空闲的名额不能借用。启动和清理都占位。全局启动保护仍共享。
- 每链最多申请当前可租 CPU、内存各 1/k。CPU 从总核数扣除估计的外部占用。内存取总量 90% 与可用量加已计入主机使用的租约内存两者中的较小值。所有角色合计，按活跃租约计账。背景负载上升时只限制新准入。超出保护时限的大请求可以等待本链份额腾出，其他链照常运行。
- 带 `workload` 的 Run 只在本机执行。链名必须在名单中，Docker 请求需要 C ≥ k。超过本机理论单链上限的请求在 Run 提交时被拒绝。普通未带提示的任务走原准入路径，做对照时使用隔离环境，确保每个实验 Job 都带提示。
- 用 `orbit resources` 查看每链上限和占用，JSON 为 `resources.admission.staticSplit`。队列原因区分链内名额、CPU、内存和全局限制。静态配额改变了可行集合，只有实际启用该策略的决策才记录它的选择。

### CAAS 的时钟与进度

启动时可设 `ORBIT_CAAS_BAND_SEC`（到达桶宽 B，默认 30 秒）与 `ORBIT_CAAS_BUCKET_SEC`（耗时桶宽 D，默认 1 秒）。两者接受正整数秒，B 也支持 `inf`，此时到达桶恒为 0。用同一配置启动和恢复，所有策略的同状态对照也使用这组参数。

指定 `ORBIT_SCHEDULING_POLICY=caas-adapted` 时，每条链应在 `workload.progress` 提供以下三个整数。启动方统一记录放行时间，框架在提交前冻结快照。

- `releasedAtMs` 为本次负载各链共同放行时刻的 Unix 毫秒数，与 daemon 在同一时钟域。
- `rounds` 为本链已产生可评测新候选的逻辑改进轮数，计入当前批。同轮多个候选只计一次。筛选、扩评、验证和重试沿用原快照。
- `sumMs` 为这些轮从开始改进到首个可评测候选就绪的实测总毫秒数。初始轮的计数和耗时都为零。

到达桶取 `floor((Run.createdAt 的毫秒值 − releasedAtMs) / (1000 × B))`。同一物理 Run 等待或重连时保留原始到达时刻，新验证或重试 Run 用各自的创建时间。耗时桶取 `ceil(sumMs / (rounds × 1000 × D))`，初始轮为 0。该策略不读取预测。可行项缺少进度、共同起点不一致或到达早于放行时，CAAS 保留原序并记录原因。

DGM、RRSI、GEPA、OPRO 可由[框架插件自动采集](rsi-evaluation.md#measured-progress-for-concurrent-chains)。手工提交时也可直接给出下述快照。

## 从空历史自动学习

使用[框架插件](rsi-evaluation.md#measured-progress-for-concurrent-chains)时，只需配置链名和共同放行时刻。从零开始时省略 `history`。调度器每次决策对就绪、受阻和正在运行的请求使用同一时刻的观测。所有候选策略共享估计。FIFO、静态配额和 CAAS 的排序不使用耗时预测。

1. 每个搜索链对应一个方法和数据集。估计按本机 Orbit home、`progress.releasedAtMs` 和 `chain` 隔离。每个成功且已确认清理的本机 Run 只计一次，按 `tags.phase` 分别取 solve 和 verify 的实际持租毫秒中位数。释放时间须早于本次决策。排队时间、失败执行和未释放的租约不进入样本。耗时测量独立于评测得分。
2. 首批无样本时保留原序，Chain RR 仍可轮转。已入队的同批任务也会使用新估计。验证第一次独立排队时若尚无验证观测，在线模式保持验证耗时未知。尚未入队的独立验证只在已有估计时计入解题工作量。
3. 框架在新批就绪时冻结前一批的转移标签。改进间隔取已发生的同类转移耗时中位数，直接扩评不增加改进时间。后继工作量取这些转移所到达的已闭合批次的成功持租毫秒总量的中位数，包含所有兄弟 Job。概率为同类已确认机会中发生的比例。没有消息时不计负例。GEPA 的父代检查到筛选、筛选到扩评分开统计。
4. 例如 H0、H1、H2 依次提交时，H1 到达后已有一次改进间隔。H2 到达时 H1 的工作量才完整，首次可预测完整后继。缺少后继估计时，简单反馈优先按当前短批排序，前瞻只推演可见任务，记录 `missing-successor`。仅需间隔的消融可更早使用间隔。
5. 恢复同一实验时保留原有 Orbit home 和框架检查点。daemon 从 Run 记录重建缓存。提交时的提示不变，派发估计单独记录。若传入历史先验，按字段在有本地样本后替换。手工提示未启用 `online` 时仍使用固定估计。

## 提交提示

下面是可直接传给 `orbit bench run <benchmark> --method … --workload '<json>'` 的 JSON。也可将对象放进 `bench submit` 正文或普通 Run 的 `workload` 字段。使用 `bench submit --check --json` 时应看到解析后的提示。检查时没有分配资源。

```json
{
  "chain": "search-1",
  "batch": "round-2",
  "progress": {"releasedAtMs": 1700000000000, "rounds": 2, "sumMs": 9200},
  "solveMs": 60000,
  "verifyMs": 15000,
  "next": {"gapMs": 90000, "workMs": 450000, "probability": 0.35}
}
```

- 手工接入在线估计时必须提供 `progress`，并保证同链批次串行、同批提示一致。首批加 `"online":{"stage":"step"}`。若从 `r0` 经过 320 毫秒改进到下一批，新批加 `"online":{"stage":"step","previous":"r0","continued":true,"gapMs":320}`。`stage` 表示当前批的后继机会类型，其他字段描述从前一批到当前批的转移。明确跳过条件分支时填 `continued:false` 并省略间隔。未知时只给阶段和前批标识。独立验证与重试沿用同批提示。最终独立评分省略 `online` 和预测。
- 同时运行的链使用不同的 `chain`。一条链内共享一次反馈的 Job 使用相同的 `batch` 和 `next`，切换反馈轮次时换批次名。两个标识都限 1–64 个字符，首字符为英文字母或数字，之后还允许点、下划线和连字符。请使用公开代号。
- `progress` 和估时均可省略。上例的时间仅为示例，使用 CAAS 时换成本次实测值。`solveMs` 是每个物理解题 Run 从获租到清理释放的估计毫秒数。独立验证另给每个验证 Run 的 `verifyMs`。未启用在线估计且缺少 `verifyMs` 时，尚未提交的验证不追加预测，实际排队的验证按 `solveMs` 估计。共享解题只计一次，后续独立验证按成员数估计。同一容器内的评分和受托 runner 的内部验证不拆分。
- `next` 描述一次可能的后继。反馈收齐后预计经过 `gapMs` 才能就绪。若发生，`workMs` 是其全部物理 Run 的持租毫秒之和，不能填并行墙钟。省略概率表示 1。末轮或没有后继估计时省略 `next`。所有时长均为正整数毫秒，间隔允许为零。
- 提示纳入提交幂等校验。候选身份和评分协议保持不变。两个框架入口均可在 `evaluate(..., workload=hint)` 显式传入，使用检查点时重复传同一份提示。HarnessGrad 的 `recover` 同样需要该提示。旧调用和 SDK 的 `context` 不自动产生调度声明。

## 可选的历史初始化与离线分析

按方法、任务类型、阶段和执行条件选同类历史。以下是可运行的合成样例，时间使用同一毫秒时钟。实际数据可以用 `SchedulingObservation.from_timelines([job1, job2], issued_ms=..., known_ms=..., continued=True, gap_ms=..., work_ms=...)` 读取同批的完整本地 `orbit bench timeline <job> --json`。框架单独记录真实改进间隔和下一批工作量，不能从排队时间推断。

```python
from orbit_evals import SchedulingObservation, predict_workload, prediction_errors, scheduling_progress

history = [
    SchedulingObservation(0, 800, (100, 120), (30, 40),
                          continued=True, gap_ms=50, work_ms=260),
    SchedulingObservation(900, 1300, (90,), (35,), continued=False),
]
initial = scheduling_progress([], released_at_ms=0)
cold = predict_workload([], chain="c1", batch="r0", as_of_ms=0, progress=initial)
assert cold == {"chain": "c1", "batch": "r0", "progress": initial}
progress = scheduling_progress([50, 70], released_at_ms=0)
hint = predict_workload(history, chain="c1", batch="r3", as_of_ms=1400, progress=progress)
assert hint["next"] == {"gapMs": 50, "workMs": 260, "probability": 0.5}
assert prediction_errors(history)["brier"] == 1.0
```

只有 `known_ms < as_of_ms` 的样本可用。已知时刻要覆盖该条观测的所有标签，包括后继执行结束。没有可用历史时仍返回链、批次和调用方提供的进度，省略未知预测。末轮用 `terminal=True`。已知后继的解题、验证数量时用 `next_runs=(n_solve, n_verify)`，按同类历史的单次时长估计总量。默认取中位数，均值对照用 `statistic="mean"`。条件概率按有标签历史的实际扩评比例估计。终局和未知边用 `continued=None`，实际未触发扩评用 False。用 `prediction_errors` 按时间检查条件概率 Brier 分数、间隔 MAE 和工作量 WAPE，核对样本数，缺少可比样本时指标为空。

## 前瞻计算和限制

1. 以链和批次为键，汇总队列中已可见的工作及正在持租的剩余时间。批次中的每个可行首派动作取该批预计最长的就绪 Run。未提交的兄弟 Job 不可见，提交偏移和报告延迟会影响预测。
2. 轮流假设一个批次优先，其他批按反馈优先顺序接续。按最早空闲的并行位置放入各 Run，受阻兄弟只加入后续工作量。该批最后一项完成的时刻是反馈就绪估计。空位数按 CPU、内存、Docker 剩余额度和可见需求估计，已占位置用扣除已过时长后的持租估计。模型近似位置同质，真实准入仍按原资源分配器。
3. 为每种独立后继组合计算完工时间。设当前工作占用各位置至 `L[j]`，后继到达时刻为 `t[i]`，工作量为 `W[i]`。先计入最晚的 `L[j]`。对每个到达时刻 t，再取 `(Σj max(t, L[j]) + Σ{i: t[i] ≥ t} W[i]) / 位置数`，所有值中取最大。按组合概率加权。这是假设后继工作可拆分、优先完成当前可见工作的近似，长尾不可分、条件相关或资源争用都会引入误差。
4. 只提交排名第一的 Run 供原调度器复核，下一次按新状态重算。超过 16 批、8 个不确定后继、128 个估计位置或 1024 个可见排队项时，前瞻回退到简单反馈优先。屏蔽后继的对照只受批数、位置和排队项上限影响，超限退到短批优先。

同一批的后继声明冲突时，`gap-only` 检查间隔，`feedback-first` 还检查工作量，`lookahead` 另检查概率，只有读到冲突字段的策略才保留原序。比较候选批剩余量需要该批就绪、受阻和持租项的估时，两种推演还需要其他可见批的估时。缺少所需估时时保序，不将未知工作量计作零。

## 核查

`orbit bench timeline <job>` 显示决策数量、规划总耗时，以及前瞻与简单反馈优先、Online LPT 与 FIFO、CAAS 与 FIFO 的选择差异。各自的分母仅包含至少两条链可行且对比双方都未回退的决策。JSON 的 `runs[].scheduling` 保留各策略选择、预计反馈与完工时间、回退原因和耗时。`fallback` 表示当前策略的回退原因，`fallbacks` 按策略记录所有原因。历史事件沿用旧的单个标记。`caas` 记录有效对照的参数、胜者排序键和 `depthOpportunity`（最早到达桶中是否有不同深度）。有在线决策时，命令还按解题、验证、完整后继列出可估计数和总数，分母包括冷启动和回退。`runs[].scheduling.forecast` 记录实际派发项的本地样本数、估时、机会数、改进间隔、概率与可用的完整后继。Web 的 Job Setup 可核对输入，Timing 可展开派发估计。直接提交的 Run 可用 HTTP 客户端的 `events(id)` 读取 `scheduling` 事件。未参与排序的 Run 没有该事件。比较整组时合并所有 Job，按物理 Run 去重。

在本机已缓存 Alpine 镜像时可执行以下集成检查。测试使用私有 daemon 和合成预测，检查真实进程、Docker 顺序及清理。评估加速仍需等预算随机配对的真实闭环，同时核对最终质量、有效覆盖、最慢链和超时。

```sh
ORBIT_FEEDBACK_E2E=1 pnpm --filter @zjunlp/orbit exec vitest run test/feedback-live.test.ts
```
