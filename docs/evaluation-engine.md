# D3 · 评测尝试与报告发布

2026-12-15 · 基线 `main@d98a70e8` · OpenShareBoard `d3-evaluation-engine` 已完成评审。见[系统契约](design.md#73-结果判定与聚合)和[验证记录](tasks/20261215-d3-evaluation-engine.md)。

框架用同一张 Ticket 恢复任务时，应能确定每个样本采用的执行、评分及其对应的报告。沿用现有 daemon、TrialMachine、RunService 和 SQLite。调度策略、Benchmark 和 Harness 都无需理解报告发布。

## 1. 样本与采用关系

| 操作 | 计划与执行 | 报告中的定位方式 |
| --- | --- | --- |
| 重复采样 | 每个计划位置独立计入分母 | 用 Trial 和 seed 或 sampleRef 定位 |
| 显式重试并归并 | 同条件失败位置可用新执行替换。默认保留有效零分 | 目标 Trial 下 `attempt = priorAttempts.length + 1` |
| 从证据重判 | 不启动 Agent，仍使用原 solve。将旧验证与结论移入 history | 同一执行下 `scoring = history.length + 1` |
| 批执行 | 多样本共用 Run，算一次运行成本 | 每条保留批次尝试、episode 与样本对应关系 |

两个序号都从 1 开始。以 `jobId + revision` 找到报告，以 `trial + attempt + scoring` 定位采用项。提交前失败也能占一个位置，Run 引用允许为空。[归并](../packages/orbit/src/bench/consolidate.ts)按目标旧尝试、来源历史、最新采用项依次保存，保留来源和验证方式。显式裁剪无效产物时保留序号。来源作业仍按归并预览被消费，需保留的来源报告请事先导出。普通归并会多占用部分存储。

例如 A 首次基础设施失败，B 有效零分。随后仅重跑 A 并采用满分，再对同一 solve 重判为零分。以有效样本百分制均值计，官方聚合规则独立计算。

| 修订 | A 的执行 / 评分 | 有效数 / 计划数 | 有效均值 | 累计独立 solve |
| --- | --- | --- | --- | --- |
| R1 | 1 / 1 | 1 / 2 | 0 | 2 |
| R2 | 2 / 1 | 2 / 2 | 50 | 3 |
| R3 | 2 / 2 | 2 / 2 | 0 | 3 |

## 2. 写入、重启与交付

1. [RunService](../packages/orbit/src/runs/service.ts) 在新 Run 和事件入库的事务中同步调用内部关联函数。[TrialMachine](../packages/orbit/src/bench/trials.ts) 关联本次 solve、verify 或整个批次。提交后才通知。重启恢复普通取消意图，兼容旧版本仍在运行的未关联 Run。保留显式重判与已完成批次的取证规则。
2. 最后一个 Trial、Job 结束状态和 `reportDue.reason` 同事务写入，归并同理。重判一次归档整个选中集合，提交后才推进。若前一版还在等待发布，重判和归并先尝试补发，仍未就绪时保留现状并提示稍后再试。自动校准等首报发布后再启动重判。
3. [发布器](../packages/orbit/src/bench/publication.ts) 在提交后尝试发布。等待所有 Trial 结束及采用的 Run 终结、清理离开 pending。已引用的 Run 缺失或清理失败时也发布报告，分别标记 `missing` 或 `failed`，整版 `deliverable=false`。清理恢复能产生新修订。历史验证的清理与当前采用项分开记录，资源回收仍由 L3 逐 Run 确认。
4. 追加修订和清除标记同事务完成。写入中断留下待发标记，启动及每轮约 2 秒按索引重试，每页 16 个 Job，翻页让出事件循环。升级时一次性标记已有终态结果并修复遗留的未收尾 Job，之后只处理待发项。相同结果、迟到成本或仅旧版缺少新增可选字段都不重发。
5. [报告](../packages/orbit/src/bench/summary.ts)保留执行状态、评测有效性、原始分数、上限、指标和已有 review 摘要。主指标不变时，评分序号或裁决变化也会追加修订。报告写入失败不触发重跑 Agent。

## 3. 查询约定

| 调用 | 结果 |
| --- | --- |
| `orbit bench report JOB_ID --json` | 全部已发布修订，按修订号升序 |
| `orbit bench report JOB_ID --latest --json` | 当前报告。作业运行中、重判中或待发布时返回 `null` |
| `orbit bench report JOB_ID --revision 1 --json` | 精确读取历史版。指定修订不存在时报错 |
| `GET /bench/jobs/:id/reports?revision=latest` 或 `?revision=1` | HTTP 保留 `reports` 数组，未命中为空，省略参数返回历史列表 |

GET 只读。`deliverable=true` 只说明发布时采用的 Run 满足清理条件。任务可能无效，文件也可能在之后被清理。[SDK](guides/rsi-evaluation.md) 使用同一 Ticket 等待当前报告，核对每个方法、样本、尝试、裁决与 Run 后再读产物。旧报告按已有字段核对。建议同时升级 daemon、CLI、SDK。

## 4. 与 D4 的交接

D3 维护报告、裁决摘要、判等和定版读取。D4 复用 `ReportEntry`、`reportVerdict`、`Store.report` 和 `Store.latestReport`，负责轨迹摘要、证据选择、分页、保留、脱敏与导出。D3 合入后由 D4 同步基线，保留双方字段。联调应覆盖主指标不变的改判、跨修订的同 solve、产物被重建或删除、仅取分数和跨页读取。旧版本证据不可用时须显式说明，禁止拿其他版本的文件填充。

[D4 已按此整合](tasks/20261215-d4-evidence.md)：条目增加可选的 `trajectory` 摘要，不参与判等；证据查询与 SDK 历史结果按 `attempt`/`scoring` 定位，默认读取上表的当前报告。

部署前按已有升级流程验证备份。遇到错版或重复执行先停相关写入和扩量，保留待发标记并核对原始记录。修复后用原 Job 补发，旧库回退使用迁移前备份。
