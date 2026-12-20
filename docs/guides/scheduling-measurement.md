# 调度实验的计时、画像与回放

适用于同版本的 daemon、CLI 和 Python SDK。这里以一个本机 Job 为最小观测单元。评测服务保留原有执行顺序与反馈规则。通用 Run 事件、租约、采样和报告仍是事实来源。

## 一次实验保留什么

在仓库外准备一个私有目录。保留代码版本、方法版本、模型与端点代号、题集版本和随机种子、各阶段超时、并发配置、缓存状态、每批包含的 Job、哪些反馈会触发下一次生成。不要写入凭据、提示词或私有地址。时间线可能包含任务、方法、Run 标识和原有排队诊断，分享前先审查。

```sh
umask 077
out=$(mktemp -d)
printf '%s\n' "$out"
# 在候选生成前开始采样。省略 --count 时持续到手动结束。
orbit resources --sample 5 --count 720 > "$out/resources.jsonl"
```

在另一个终端将 `out` 设为刚才打印的路径，将 `job` 设为当前 Job ID，再执行导出。Web 的 Job → Timing 可以展开阶段详情并下载同一份时间线。运行中可以查看进度，正式分析应在清理、报告发布后重新导出。

```sh
orbit bench timeline "$job" --json > "$out/$job.json"
orbit bench profile "$job" --by-candidate
orbit bench profile --files "$out/$job.json" --json > "$out/profile.json"
```

多轮可向 `profile` 传入多个 Job ID 或多个文件，每个 Job 保留一次快照。同一 Run 重复输入会报错。按 benchmark 内容摘要、任务集合、phase、后端和共享情况分组，默认跨候选，`--by-candidate` 按方法身份分开。缺少摘要时按 Job 隔离。共享解题按一次物理运行计量，不能将整次开销分摊后当作单题真值。每项分布返回有效观测数 n 和最近秩 p50、p95，单位见字段名，时间以秒计。失败尝试保留其资源成本。诊断时才用 `--allow-partial`，查看 `partialJobs` 和 `excluded`，尚未结束的慢任务会造成偏差。

## 读懂时间线

`GET /api/v1/bench/jobs/:id/timeline` 的 `schemaVersion=2` 保留旧字段，按当前 Job 查询所有尝试。旧 daemon 的基础字段仍可读。时间点为 ISO 8601，区间按左闭右开计算。缺失、负序的时长返回 null，不填零。

| 数据 | 含义 |
| --- | --- |
| `analysis.executionSeconds` | 首个 Run 提交到最后一个租约释放。与回放使用同一窗口 |
| `analysis.lastTrialSeconds` | 每个 Trial 的全部相关 Run 中最晚释放的时刻，最后两题相差的秒数。只有一题时为空 |
| `analysis.peakLeases / meanLeases` | 按物理租约计算峰值和时间加权平均，并发相加不重复计入墙钟 |
| `analysis.report / publicationSeconds` | 当前已发布修订和末次释放到报告创建的延迟。框架取到结果的时刻由 SDK 观测 |
| `analysis.validExecuted / validPerHour` | 当前有效且已执行并释放的 Trial 数，每个计划位置最多一次。每小时产出分母从 Job 创建到可交付报告创建 |
| `analysis.complete` | 本机租约时间窗口与 Trial 关联是否齐全。远端、导入、进行中、部分释放或缺少引用时不计算完整窗口。它不代表评分有效或每种采样都有值 |
| `runs[].measurement.waits` | 按排队原因变化分段。首条等待事件前记 unattributed，多节点组合原因归 other，仍在等的最后一段时长为空。只表示当时首先报告的限制 |
| `measurement.at / seconds` | 镜像、基本挂载准备、网络和服务、主机 Agent 准备、Docker 创建与运行、安装结束、命令退出等可观测边界 |
| `measurement.after / phases` | 同一 Run 内的后续步骤及收尾阶段。执行状态、清理结果和 Trial 有效性分别读取 |
| `requested / measurement.reserved` | 主容器申请与含其他角色、服务的整份租约。GPU 数为实际分配的不同卡数 |
| `measurement.usage / tokens` | 采样覆盖、CPU、内存、GPU 显存、OOM、块设备累计读写字节下界和会话已报告的模型调用、token。I/O 取可读容器 cgroup 根计数的观测最大值，进程组不报告 |

排队、启动、运行、清理是粗粒度分段。命令从 daemon 记录的 started 到观测退出，可能包含容器内安装。安装时间取 Docker 的启动时间到安装标记，标记可被候选修改，仅供诊断。命令结束到 Run 结束含收尾步骤。细分区间可能重叠，不能与外层重复加总。Docker 事件按时间戳解读，写入顺序可能更晚。多轮间隔还可能含暂停或故障，不直接当作改进器耗时。

## 系统采样

`resources --sample` 定期读取当前 daemon 的 ledger，间隔以秒为单位，输出逐行 JSON。记录 queued、leases、启动与并发上限、主机可用内存、调度可分配内存、CPU、GPU 和磁盘余量。通过 Run ID 与时间线关联，节点整体还包括其他工作。采样器停止不影响执行。观察到缺口时以实际时间戳为准。

- `at` 是客户端采样时间，`probedAt` 是 daemon 探测时间。相邻行可能复用同一次主机探测。主机 CPU 利用率取不同探测点的 `Δcpu.ticks.busy / Δcpu.ticks.total`，I/O 等待占比取 `Δiowait / Δtotal`。排除计数回退和分母为零的区间。不要把准入用的平滑 `admissionBusyCpus` 当作区间实测。
- GPU 利用率是整卡瞬时值。Run 显存峰值、主机可用内存和准入使用的匿名驻留量用途不同。短任务可能未采到数据，按有效样本数读取。
- 对外部推理服务，需要另存同一时间轴的端点请求时延、排队与并发。会话 token 不能推断单次请求耗时。多机先校时，明确记录端点限流和采样缺口。

## 记录框架侧阶段

[评测 SDK 和插件](rsi-evaluation.md) 默认关闭回调。下面的函数接收调用方的 `make_body()`，其返回值采用 SDK 的评测请求格式。每次调用使用独立的私有实验目录，真实的改进逻辑放在 `make_body` 中。复用已有客户端时也可以设置 `client.on_timing`。

```python
import json
from pathlib import Path
from uuid import uuid4
from orbit_evals import EvaluationClient

def measure_round(directory, make_body):
    root = Path(directory)
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    request = str(uuid4())
    with (root / "stages.jsonl").open("a", encoding="utf-8") as log:
        def observe(event):
            print(json.dumps(event), file=log, flush=True)

        with EvaluationClient(work_root=root / "work", on_timing=observe) as client:
            with client.phase("improve", request_id=request):
                body = make_body()
            result = client.evaluate(body, request_id=request, prefetch=())
            with client.phase("feedback", job_id=result.job_id):
                scores = result.scores
            trace = client.timeline(result.job_id)
            (root / f"{result.job_id}.json").write_text(json.dumps(trace), encoding="utf-8")
            return scores, client.timing_errors
```

- SDK 在每段结束时回调一次，字段有 `phase`、UTC `started_at`、单调钟 `seconds`、`ok`、`job_id`、`request_id`，单 Run 读取另带 `run_id`。不含命令、参数、响应、路径和异常文本。回调与调用线程同步，异步或并行客户端请使用线程安全的快速记录器。回调抛出普通异常时增加 `timing_errors`，不会触发重交。
- 自动记录 plan、submit、wait、report、publication_wait、historical_report、evidence 和逐项 artifacts、artifact、trajectory 读取。submit 将 request ID 与 Job ID 关联。失败的调用照样记录，ok 表示阶段正常返回。重启中断可能缺少结束事件。请求 ID、检查点和原始报告修订的恢复规则不变。
- wait 覆盖服务端执行，feedback 可能包含 evidence。计算端到端时间时使用首尾时间点或区间并集。若一次生成多个候选，只记录一次 improve，单独保存该批包含的请求和依赖。不能由相邻 Job 的空档推断生成耗时。
- 框架也可以将独立改进器作为普通 Run 执行。示例在已准备的镜像和 Git 项目下运行项目自己的改进脚本，将输出写入 Orbit 输出目录。普通 Run 通过 Run ID 与框架记录关联，不属于某个评测 Job。

```sh
orbit run --image "$IMPROVER_IMAGE" --project "$IMPROVER_PROJECT" \
  --tag phase=improve --cpus 2 --mem 4 --wait -- python improve.py
```

## 离线校准

在 Orbit 源码仓库中用 Node 24 执行，先按真实配置指定模型中的可用租约和并行启动数量。它们都是正整数。实际并发若受内存约束，记录假设并分别测试多个容量。

```sh
node scripts/scheduling-replay.ts "$out/$job.json" --leases 8 --starting 4
```

- `observed` 在已就绪任务中优先选择实际先获准的 Run，用于同轨迹校准。另有 `fifo`、`verify-first`。可用 `--policy observed` 单独请求一种策略。策略只在离线工具里生效。
- 模拟固定启动和持租时长，solve 沿用提交偏移，verify 根据父任务的新时刻平移，允许与父任务清理重叠。同一 Run 的内置评分共用租约。输出实际与模拟的执行窗口、并发、累计排队、引用题次吞吐和相对偏差。引用题次含失败，不能当作有效产出。
- 仅支持一个结束的本机 Job、单次 solve、可选独立 verify，允许多 Trial 共享 solve。拒绝错序、缺边界、重试、复评、共享 verify 和不完整的 v2 窗口。旧时间线缺少完整性标记，使用前人工核对试验覆盖、节点和尝试数。
- 先核对原序回放与实测的相对误差。15% 是 P0 的校准目标。实测顺序使用事后信息，模拟中没有复现资源干扰、动态内存准入、内嵌 Compose 启动或后续反馈。其他排序的时间差只能用来选择下一项真实实验。
