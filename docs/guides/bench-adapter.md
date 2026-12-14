# 接入新 benchmark

接入方式（`harbor`、`manifest`、`sdk`、`native`）与校准要求见 [design §7.6](../design.md#76-接入方式)、§7.7。Agent 用的 skill：`plugin/skills/orbit-bench`。模型、判定规则与协议定义见 [design §7](../design.md#7-benchmark-评测)。

先用 `orbit bench catalog` 查找已有接入，再查看 `orbit bench resources <family>`。
从发现、准备到新建模板与校准的完整路径见 [benchmark 入门](benchmark-onboarding.md)。
新建外部适配器可用 `orbit bench init my-bench /absolute/path/my-bench`；它只生成教学模板，
不会登记或启动任务。正式接入须替换合成任务、保留官方 grader，并重新验证真实协议。

## 0. 仓库内适配器的目录契约

本仓库自带的适配器放在 `examples/bench-adapters/<name>/`，一个 benchmark 一个目录。目录名就是产品目录里 `adapter("<name>")` 引用的名字。

| 文件 | 要求 |
| --- | --- |
| `adapter.py` 或 `adapter.ts` | 必须。协议入口，实现 `tasks` / `solve` / `verify` / `score` |
| `README.md` | 必须。写明上游版本、计数单位、输入可见性、资源、评分与信任边界 |
| `test_adapter.py`（或 `*.test.ts`） | 必须。默认在本目录独立跑 `python3 -m unittest discover` |
| `Dockerfile` / `resources.json` / `profiles/` / `fixtures/` | 可选，按需 |

`packages/orbit/test/adapter-directory-contract.test.ts` 强制以上三条：每个目录都要有入口、README 和测试；每个目录都要被产品目录（`packages/orbit/src/bench/library/benchmarks/`）引用；产品目录不能指向不存在的目录。

产品目录按族拆成 `packages/orbit/src/bench/library/benchmarks/<family>.ts`，新增 benchmark 时新建一个文件并在 `index.ts` 里加一行 import。不要改动其他族。

`packages/orbit/test/example-adapters.test.ts` 会扫描所有带 `adapter.py` 且自带 `test_*.py` 的目录并逐个运行，新增适配器无需修改测试列表。

## 1. 先选路线

| benchmark 的形态 | 路线 | 要改 Orbit 吗 |
| --- | --- | --- |
| Harbor 任务目录（`task.toml` + `instruction.md` + `environment/` + `tests/` + `solution/`），verifier 为 separate 或 shared 模式 | 内置 `harbor` 适配器 | 否 |
| ASI-Bench seed31415 | 内置 `asi` 适配器 | 否 |
| 有镜像、入口命令、结果 JSON 文件（策略作为 service、结果由上游写出） | 声明式清单 `orbit-bench.yaml` + 内置 `manifest` 适配器（§2a） | 否 |
| 其他任何形态（需要交互桥、特殊证据） | 写一个外部适配器（任意语言），Python 可用 SDK `examples/sdk/orbit_bench`（§3），登记时 `--adapter /path/to/adapter` | 否 |

外部适配器和内置适配器走同一套协议，Orbit 不需要重新构建或重启。适配器文件放在 benchmark 仓库或任意目录。
示例：[ResearchClawBench](../../examples/bench-adapters/researchclawbench/) ·
[LongDS-Bench](../../examples/bench-adapters/longds/)（原生 Codex / Claude 多轮 runner、独立原版 judge） ·
[BrowserGym/MiniWoB](../../examples/bench-adapters/browsergym/)（外部 GUI 策略、实时原版奖励、截图与轨迹）。

### ASI-Bench 版本兼容

内置 `asi` 使用注册目录中的 ASI runner/scorer，不随 Orbit 捆绑一份 ASI 源码。
Agent 配置需要完整源码 checkout、支持 `--fail-on-agent-error` 的 CLI，以及已修复的
Codex/Claude 沙箱状态判定：正常退出不能被后台请求的 `timed out` 日志覆盖。
Orbit 在生成 Agent solve 命令前，使用 `config.python` 只读解析所选 adapter 与 CLI；
识别已知的错误条件结构时拒绝启动并提示升级。
这是已知版本问题的检查，不会改写第三方源码，也不会根据评分有效就改成执行成功。
oracle/empty 不经过 Agent adapter 检查；所有 solve 都显式启用失败退出码。

评分阶段请求 1 CPU、4 GiB 内存、0 GPU。TSP 任务的 native scorer 规定运行 3600 秒，
Max3SAT 为 1800 秒；Orbit 外层上限分别为 90 和 60 分钟，为启动、收尾和评分留出时间。
其他 ASI 任务维持 30 分钟。这不改变 task 的 solver 预算，也不改变求解阶段的资源配置。
修复后可用 `orbit bench rescore <job> -t <task>` 在原 job 中重评保存的产物，旧评分保留在 history。

如果使用仍有该问题的旧版源码，在 Codex/Claude OS adapter 中将
`if "timed out" in log: ... elif success: ...` 改为优先检查执行结果。例如，沙箱返回
`success, log` 且真实超时诊断为下列格式时，等价修复为：

```python
if success:
    status = RunStatus.COMPLETED
elif log == f"OS sandbox agent execution timed out ({eff_timeout}s)":
    status = RunStatus.TIMEOUT
else:
    status = RunStatus.FAILED
```

保留 adapter 后续已有的原生终止事件失败检查。分别验证正常退出带超时警告、真实沙箱超时、
其他非零退出；旧 CLI 若不支持 `--fail-on-agent-error`，还需升级到支持该选项的版本。

升级的是 `orbit bench ls` 中显示的**注册路径**。如果此前注册了固定快照，修改主 checkout
或仅升级 pip 包不会更新快照；为后续实验注册包含修复的新快照，并保留旧批次的源码与版本记录。
`orbit bench tasks asi` 仍仅列任务，Agent 兼容性检查在规划该配置的 solve 时执行。

trial review 显示最新 attempt 的 `completed` / `execution_timeout` / `execution_failed` /
`execution_incomplete`，分数是否 valid 由独立评分过程决定。真实超时仍可留下可评分的输出。
更新 Orbit 不自动重写已结束的 Run、退出码、日志或分数；历史误判需要逐项核验证据后单独纠正。

## 2. Harbor 路线

```bash
orbit bench add tbs /path/to/terminal-bench-science/tasks --adapter harbor -c harborPython=/opt/harbor-venv/bin/python
orbit bench tasks tbs                      # 列出任务；不支持的任务给出原因
orbit bench run tbs -t <task> -m oracle -m empty -n smoke
orbit bench show <job>
```

新建登记时，`harborPython` 自动选择官方 Trial。既有登记保持原执行方式，旧版对照可显式指定 `-c runtime=orbit`。下面的字段翻译、限制与独立 verify Run 仅适用于旧 TS 路径。

| 字段 | 用途 |
| --- | --- |
| 顶层 `artifacts` | solve 结束时采集，复制挂载进 verifier 的同一路径（表形式可写 `destination`） |
| `[environment] docker_image / cpus / memory_mb / gpus / network_mode / env / workdir` | solve Run 的镜像（缺省 `environment/Dockerfile`）、资源、网络、环境变量与工作目录 |
| `[agent] timeout_sec / network_mode` | solve 超时（`orbit bench run --timeout` 覆盖）与网络 |
| `[verifier] environment_mode / timeout_sec / env / network_mode`，`[verifier.environment]` | verify Run；模式、镜像与网络的缺省规则同 Harbor（见 design §7），没有 `tests/Dockerfile` 时复用任务环境并把 `tests/` 挂到 /tests |
| `[solution.env]` | oracle 运行 `solution/solve.sh` 时的环境变量 |
| `[metadata] domain / field / subfield` | 任务标签 |

`orbit bench tasks` 会列出不支持的设置（如 compose 中未实现的键、`allowlist` 网络、`mcp_servers`、`${VAR}` 模板），
这些任务不会运行，以免在不同条件下打分。`orbit bench coverage <名>` 按 suite 汇总能运行的任务数和各原因的任务数。

GPU：compose 中没有 `x-orbit-role` 的 NVIDIA reservation 按 Compose 单机语义共享一组卡（`main` 有 reservation 时由
main 租用，否则由第一个非监控服务租用；监控服务看到同一组卡）；带 `x-orbit-role` 的服务独占自己的卡。
`[environment] gpu_types` 限定可用型号；本机没有这些型号时可登记 `-c gpuTypes=any`（记为偏差）。

verifier 必须把分数写到 `/logs/verifier/reward.txt`（一个数）或 `reward.json`（`reward` 键或唯一键），满分为 1。
`environment/docker-compose.yaml` 中的其他服务作为服务容器与 solve Run 一起启动（就绪后才启动 Agent），`service = "<名>"` 的 artifacts 从该服务采集；服务日志在 solve Run 的 `output/services/<名>/log`。shared 模式（默认）的 verifier 在 solve Run 的同一容器里、求解结束后运行（after 阶段），这类 trial 不能 `bench rescore`。

**官方 Harbor 运行时。** 登记时选择运行时，之后该 benchmark 的所有作业都使用这个运行时，失败时不会切换：

```bash
# Harbor 装在独立环境里，例如 python3.13 -m venv /opt/harbor-venv && /opt/harbor-venv/bin/pip install /path/to/harbor-checkout
orbit bench add tbs-official /path/to/tasks --adapter harbor \
  -c runtime=official -c harborPython=/opt/harbor-venv/bin/python
orbit bench run tbs-official -t <task> -m oracle -m empty -n smoke
```

用[固定源码配方](benchmark-resources.md#harbor-task-registrations)准备时，`--set harborPython=...` 会同时记录 Harbor 版本。
手动登记可附加 `-c harborVersion=0.27.0` 来固定版本。`orbit bench coverage tbs-official --method codex --all` 按该方法检查任务限制。
官方 Trial 的评审详情会从 `lock.json` 读取实际任务的 `taskDigest`，并在存在时列出产物清单。

每个 trial 是一个 process Run，内部调用一次官方 `Trial.create()` / `trial.run()`，由 Harbor 完成环境、Agent 与验证。
Harbor 的产物在 solve Run 的 `output/harbor/<trial>/`（`result.json`、`trial.log`、`verifier/`）。Orbit 负责租约、
给所有 Compose 容器加标签并绑定租约内的 GPU、确认清理，以及导入结果。官方运行时的 trial 暂不支持 `bench rescore`。

已验证 oracle、empty 的单步和多步示例，以及通过 Orbit 连接器运行的自定义脚本 Harness。
使用 CLI Agent 时，需挂载宿主机已有的实现。需要在容器内安装 Agent、向 Agent 提供任务自带 MCP 或 Skills 的组合会在提交时拒绝。
各步验证模式必须一致，暂不支持为单步单独声明验证环境。真实模型调用和 GPU 任务仍待验证。

## 2a. 声明式清单（manifest）

```bash
orbit bench add libero examples/bench-manifests/vla-eval-libero --adapter manifest
orbit bench coverage libero
orbit bench calibrate libero --sample 2
```

目录里的 `orbit-bench.yaml`（或 `-c manifest=<相对路径>`）描述：

| 键 | 含义 |
| --- | --- |
| `version: 1`、`image` | 所有 Run 的默认镜像；不是 `@sha256:` digest 时作为条件与 issue 记录"可变标签" |
| `kind`、`scoreKind`、`conditions`、`metrics`、`official` | 同适配器 `tasks` 回复（能力、固定条件、指标、官方口径） |
| `tasks.list` 或 `tasks.command` (+`entrypoint`, `id`) | 固定任务表；或在镜像内无网络运行命令，最后一行 JSON 数组为任务，`id` 模板默认 `{{id}}`，字符串字段成为 tag |
| `files` | 写入 trial 私有 staging、只读挂在 `/orbit-config` 的文件模板 |
| `solve` | 各执行类型共用的 Run 设置：`image entrypoint command env resources network root timeoutMin mounts services` |
| `methods.empty / oracle / external` | 允许的执行类型，各自覆盖 `solve`（例如 empty 的零动作策略服务、external 的模型服务镜像） |
| `result.file` | solve 输出里的结果 JSON（`*` 只匹配一段，按名字取最后一个） |
| `result.score` / `metrics` | `{path, reduce, scale}`：路径如 `tasks[*].episodes[*].metrics.success`，`reduce` 为 mean/sum/min/max/first/last/count/all/any |
| `result.score.singleBinary` | 可选。要求路径选中恰好一个布尔值或数值 0 / 1 |
| `result.expect` / `result.expectBeforeInvalid` | 核对结果里的任务或初态等计划值。每条检查可加 `type: string` 或 `type: number`，要求 JSON 字段类型一致。`expectBeforeInvalid` 开启后先核对计划值，再归因上游故障 |
| `result.invalid` | `{path, when: truthy\|present, failure, issue}`：命中即无效并记封闭的失败类型（如上游 episode 报错 → `env_step`） |

模板写 `{{task.id}}`、`{{task.tags.X}}`、`{{seed}}`、`{{option.X}}`、`{{method.entrypoint}}`、`{{method.config.X}}`；
`{{json:…}}` 输出 JSON 编码值，argv 中单独一项 `{{argv:method.config.command}}` 展开为列表。`mounts` 与服务 `binds`
的 source 是清单目录内的相对路径。verify Run 只复制结果文件，score 要求复制件与 solve 输出一致。分数计算是上游的
（清单只选取它写出的值），因此只适用于上游自己写结果文件的 benchmark；需要重新计算或交互桥的，用 §3。

## 3. 写一个外部适配器

Python 适配器用 SDK（标准库即可）：

```python
import sys
from pathlib import Path
sys.path.insert(0, "/path/to/orbit/examples/sdk")
from orbit_bench import main, valid, invalid, pinned

def tasks(req): ...
def solve(req): return {"spec": {...}}
def verify(req): return {"spec": {...}}
def score(req): return valid(1.0) if ok else invalid("env_step", "simulator crashed")

if __name__ == "__main__":
    sys.exit(main(tasks, solve, verify, score))
```

`main` 校验协议与 op、写 JSON、出错时写 stderr 并非 0 退出；`invalid` 只接受封闭的失败类型（与
`contracts/bench.ts` 一致，Orbit 的测试会核对）。GUI 交互桥用 `examples/tools/orbit-gui-service`（可信 service、
幂等动作、签名证据）。本仓库的 9 个 Python 适配器都用这个入口。

适配器是一个可执行文件（带 shebang，`chmod +x`）。Orbit 以 `<adapter> <op>` 调用它，cwd 为 benchmark 目录，
stdin 是一个 JSON 请求，stdout 必须是一个 JSON 回复；出错时写 stderr 并以非 0 退出。每次调用 120 s 内结束，
不要在适配器里跑实验或打分——那是 solve / verify Run 的事。

| op | 请求中有 | 回复 |
| --- | --- | --- |
| `tasks` | `benchmark: {name, path, config}` | `{"tasks": [{"id", "title", "supported", "reason", "tags"}], "metrics"?: [...]}`；不能跑的任务 `supported: false` 并写原因；`metrics` 见下文 |
| `validate-plan`（可选） | + `samplePlan` | 声明 `validateSamplePlan: true` 的适配器在创建 Trial 前检查整份冻结计划。通过时返回 `{"ok": true}`，拒绝时以非 0 退出并将原因写入 stderr |
| `validate-seed-submission`（可选） | + `seedSubmission: {tasks, seeds, options}` | 在 `tasks` 回复声明 `validateSeedSubmission: true` 后，检查用 `--seeds` 提交的任务及选项。通过时返回 `{"ok": true}`，拒绝时以非 0 退出并将原因写入 stderr |
| `solve` | + `trial: {id, task, method, seed, options, timeoutMin?, resources?, staging, hostNetwork}` | `{"spec": <Run 描述>, "issues"?: []}` |
| `verify` | + `solve: {run, output}`（`output` 是 solve 的 `$ORBIT_OUTPUT` 宿主路径） | `{"spec": <Run 描述>, "issues"?: []}` |
| `score` | + `verify: {run, output}` | `{"score": 数或 null, "maxScore": 1, "invalid": false, "issues": [], "metrics"?: {"name": 数}}` |

每次 `tasks` 回复中的任务 ID 必须唯一。固定初态数量可由任务的 `initialStates: {count}` 或
`initialStates: {countsBySeed}` 声明。分区键使用无前导零的非负十进制安全整数。
`tags.initialStateCounts` 已废弃写入。提交仍识别旧适配器的有效 `tags.initialStateCount` 和 `tags.initialStateCounts`。

Run 描述就是 `orbit run` 的 RunSpec 字段（`image` 或 `dockerfile`、`resources`、`mounts`、`env`、`network`、`workdir`、
`collect`、`timeoutMin`、`backend: "process"`、`cwd`……），另有两条规则：

- **Agent 交给 Orbit**：`trial.method.agent` 是 `codex` / `claude-code` 时，solve 给 `"agentTask": {"instruction": "..."}`
  而不是 `command`。Orbit 生成对应 CLI 命令并注入 auth、配置 bundle 和网络；适配器不要拼 `codex exec` 之类的参数。
  `oracle` / `empty` 给 `command`（没有参考解时对 oracle 报错即可，trial 会记为 invalid 并写明原因）。
  原生 runner 自己调用 Agent 时可以给 process `command`，Orbit 仍通过 Docker shim 注入 CLI、auth 和 bundle。
- **不要写 Orbit 管的字段**：`name group params project snapshot auth agentBundle agent parentId priority passEnv`
  以及 `after.passEnv`（`after` 阶段仅限 `solve` 使用，不允许出现在 `verify`）。
  benchmark 的 `env` 会加到两个 Run，`--pass-env` 的密钥只给 verify Run（或 solve 的 `after` 阶段）。
- **外部 Agent 配置**：`agent: "external"` 必须给 `entrypoint`，可带 `model`、`effort`、非密钥 `config`、
  `passEnv: ["MODEL_KEY"]`，不接受 auth/bundle。适配器解释入口并给 `command`；Orbit 只把配置的 passEnv 注入 solve，
  不生成 CLI 命令。复杂配置用 `--methods-file` JSON 数组。内置 Harbor/ASI 不支持此执行类型时明确拒绝。
  GUI 评分需要活环境时，应在 runtime 中调用原版 grader 并保存结果，不能把离线证据检查描述为原环境重评。

约定：

- `trial.staging` 是 trial 私有目录，放要挂进 Run 的副本或可写工作区；trial 结束时删除，需要留下的文件用 `collect`
  采集到 solve 输出（`output/collected/<容器路径>`）。挂载点在宿主目录内的，先建好目录，避免 Docker 以 root 创建。
- `verify` 可能对同一个 solve 再调用一次（`orbit bench rescore`，例如修好评分脚本后）：只依赖 `solve.output`
  与 checkout，staging 里需要的东西每次重新准备，不要假设 solve 时写入的 staging 还在。
- benchmark checkout 只读：不要在里面写结果；Python 设 `PYTHONDONTWRITEBYTECODE=1`。
- 分数可信才算 `invalid: false`：评审 / scorer 内部出错、模型不可用导致的 0 分要标 `invalid` 并写 issue；
  "被测 Agent 没有产出"是该次执行的结果，应是有效的 0 分。取消、超时、未启动由 Orbit 判定，不用处理。
- 原生 runner 自己起容器时用 `backend: "process"`，容器经过 PATH 中的 `docker`（Orbit shim）才会被标记、限 GPU 与清理。
- `trial.resources` 是提交 job 时解析的任务资源覆盖值（不是完整默认资源）；原生 runner 将其与适配器默认值合并，
  同时设置子容器限制。`trial.timeoutMin` 已按 CLI > 任务资源 > 默认资源解析，只控制 solve；verify 单独设预算。

调试循环：

```bash
orbit bench add mine /path/to/benchmark --adapter /path/to/adapter.py -c key=value --pass-env JUDGE_KEY
orbit bench tasks mine                                   # 调用 tasks；登记时已调用过一次
orbit bench run mine -t <task> -m empty -n smoke         # 走一遍 solve → verify → score
orbit bench show <job>                                   # issues 中有适配器的报错
orbit logs <solve 或 verify run>
```

也可以手工喂请求：`echo '{"protocol":1,"op":"tasks","benchmark":{"name":"x","path":"/p","config":{}}}' | ./adapter.py tasks`。
修改适配器后不需要重新登记（除非改了 `config`）。

### 在 trial 页展示什么（`review`，可选）

`score` 回复可以带 `review`，Orbit 存进 trial，Web trial 页按它生成标签：

```json
"review": {
  "files": [
    { "label": "Report", "phase": "solve", "kind": "markdown", "path": "collected/task/report/report.md" },
    { "label": "Test output", "phase": "verify", "kind": "text", "path": "collected/logs/verifier/test-stdout.txt" }
  ],
  "items": [{ "criterion": "…", "type": "image", "weight": 0.45, "score": 5, "maxScore": 100, "reasoning": "…" }],
  "details": { "scorer model": "gpt-5.1", "attempts": "13.95, 16.35" }
}
```

- `path` 相对对应 Run 的 `$ORBIT_OUTPUT`（即请求里的 `solve.output` / `verify.output`），不能以 `/` 开头或含 `..`。
- `kind` 是封闭集合，样式由 Orbit 决定，不要也不能传 HTML 或 CSS。不需要也不能为某个 benchmark 定制页面：把证据写成下表的一种形态即可。

  | kind | 文件内容 | trial 页 |
  | --- | --- | --- |
  | `markdown` `image` `video` `text` `json` `table`（CSV / TSV） | 普通文件 | 按类型预览 |
  | `tests` | [CTRF](https://ctrf.io) 测试报告（pytest 等的 `ctrf.json`） | 用例清单：失败在前，带断言信息与 trace，可按状态筛选 |
  | `trajectory` | `GuiTrajectory`（见下） | GUI 逐步回放 |
  | `conversation` | `ConversationTrajectory` | 工具调用与对话轮次 |
  | `episode` | `EpisodeTrajectory` | 具身时间线：视频、动作与状态曲线 |

  新增的 kind，旧版 Orbit 会用 `fallback`、再按扩展名、再按纯文本显示，并标注“未知类型”。专用 kind 应声明 `fallback: "json"`。
  名为 `ctrf.json` 的文件不声明 kind 也按 `tests` 显示。
- 标签顺序由 Orbit 决定：回放和测试报告在最前；没有回放时 Markdown 报告和视频各占一个标签；其余文件收进 **Evidence** 标签的文件列表。
  `label` 是标签或列表中的名字，写内容（“Judge result”）而不是文件名。
- `items` 是逐条评分依据，显示为 **Rubric** 标签：`criterion` 必填；`score` 与 `maxScore` 决定满分 / 部分 / 零分（`score: null` 表示未评，
  不给 `maxScore` 只显示分数）；`type` 是短分类（如 `gate`、`assertion`）；`reasoning` 写失分原因。评分脚本已有分项结果时应填它，
  而不是只给一个 JSON 文件。
- 其他字段不会丢：Details 标签按键值列出。文本过长会截断，条目数有上限（文件 20、items 500、details 50）。
- 不给 `review` 时，trial 页退回通用猜测（solve 中的 Markdown 报告、verify 中的 JSON），Outputs 标签始终可看全部文件。

### GUI 轨迹与能力声明

GUI 轨迹使用 `GuiTrajectory` 版本 1：`{ version: 1, goal, steps, stopReason? }`。
每步包含 `step`、相对输出目录的 `screenshot`、`action`、`reward`，可带 `actionError`、`terminated`、`truncated`、`observation`。
step 从 0 连续递增；第 0 行的 action 必须为 null，后续行保存动作执行后的截图。Web 负责前后帧配对；不接受外部 URL 或向上跳转的截图路径。

`tasks` 回复还可带 `capabilities: { identity, taxonomy, methods, conditions, scoreKind, rescore, requires, calibration }`。
methods 为支持的执行类型数组，conditions 为非敏感字符串字典，scoreKind 为 binary/scalar，rescore 为 evidence/score/none；
taxonomy 为六维分类（[分类指南](benchmark-taxonomy.md)）。calibration 只声明与默认（empty 最低分、oracle 满分、重复一致）不同的期望，
如静止策略也可能成功时写 `{"empty": "any"}`，没有参考解时写 `{"oracle": "none"}`（design §7.7）。
它决定 Web 的配置选择、条件展示、二元任务筛选和重查文案；未声明时使用通用界面。该信息不是环境或模型连通性检查。
旧的 `category` / `profiles` / `domains` / `kind` 键会被忽略。

### 指标（`metrics`，可选）

不声明时只有内置指标 `score`（`100 · score / maxScore`，%），这也是默认主指标。需要更多指标（通过率、成本、与论文的差距……）
时在 `tasks` 回复里声明，在 `score` 回复里给每个 trial 的值：

```json
"metrics": [
  { "name": "score", "label": "Score", "unit": "pts", "reference": 50, "description": "judge total (0-100)" },
  { "name": "matched", "label": "Matched paper", "unit": "%", "range": [0, 100], "primary": true },
  { "name": "judgeSpread", "label": "Judge spread", "unit": "pts", "higherIsBetter": false }
]
```

- `name` 是标识符（`[a-z][a-zA-Z0-9_]*`），唯一；至多 20 个、至多一个 `primary`（主指标：job 列表、CLI、排名默认显示它）。
- `unit` 只用于显示（`%`、`pts`、`$`、`s`……）；`range` 决定格子的热力颜色，`higherIsBetter` 决定颜色方向和“更好 / 更差”；
  `reference`（论文结果、人类基线）在统计卡片和排名条上画参考线。
- 同名声明 `score` 只能改它的标签、单位、说明、参考值和是否 primary，取值和范围固定。
- 所有指标都是均值：每个任务内先对 seed 取均值，再对任务取均值，± 是按任务聚类的 95% CI。比率指标（通过率）
  让每个 trial 报 0 或 100。只有 valid trial 进入均值；trial 没报某个指标时不计入该指标。
- trial 的指标值同时写进 verify Run 的 metrics（`bench/<name>`），Run 详情和 Run 对比可以看到。

内置适配器：harbor 主指标为 `resolved`（reward 为 1 的 trial 比例）并显示平均 Reward；asi 主指标为 `score`，另有 `fullMarks`。

### 官方口径、失败类型与 episode（可选）

Orbit 的统计只用 valid trial。很多 benchmark 自己的统计不同（例如把基础设施错误算作失败计入分母，或对全部 episode
直接求均值）。在 `tasks` 回复里声明它，Orbit 会在 job 层按这条规则另算一个“官方”值，与 Orbit 口径并列显示：

```json
"official": { "name": "vla-eval", "version": "1", "errors": "fail", "unit": "sample", "failValue": 0 }
```

- `errors`：`exclude` 不计 invalid trial；`fail` 把 invalid trial 当作失败样本，值为 `failValue`（默认 0）。
- `unit`：`sample` 对全部样本求均值；`task` 先对任务内求均值再对任务求均值。`metric` 缺省为主指标。
- 取消、丢失和未完成的样本记为 missing，此时值标为 partial，不当作全量结果。

`score` 回复可以带 `failure`（封闭集合，见 design §7.3，例如 `judge_unavailable`、`scorer_error`、`env_step`）说明 invalid 的原因，
以及 `episode { steps, terminated, truncated, endedBy, successSignal }`。

job 结束、重新评分或归并后，Orbit 写一份不可修改的报告修订：计划 digest、每个样本使用的 trial 与 Run、两种口径与失败计数。
`orbit bench report <job>` 列出全部修订，`-r <n>` 看某一修订的逐样本明细；Web job 页底部有 Reports 列表。

## 4. 任务资源文件

不同任务需要的资源差别很大（有的要 GPU 训练，有的只做表格分析）。不要在适配器里硬编码，也不要每次让 Agent
临时估算：把每个任务的 solve 资源写进一个 JSON 文件，放在 benchmark 仓库里（如 `<benchmark>/orbit/resources.json`，
用 git 管理），登记时指定：

```bash
orbit bench add rcb /path/to/ResearchClawBench --adapter .../adapter.py --resources /path/to/ResearchClawBench/orbit/resources.json
```

```json
{
  "version": 1,
  "default": { "cpus": 4, "memGB": 16, "gpus": 0, "timeoutMin": 240 },
  "tasks": {
    "Material_002": {
      "gpus": 1, "gpuMemGB": 12, "memGB": 32, "timeoutMin": 360,
      "evidence": "3 次运行都在 CUDA 上训练 GNN；内存峰值 21 GB；最长 3.9 h",
      "confidence": "medium"
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `gpus` | GPU 数。未声明共享预算时整卡独占；确实需要 GPU 训练 / 推理时才申请 |
| `gpuMemGB` | 显卡至少要有的显存（按卡的总显存筛选，多种卡型时才有区别） |
| `gpuReservationGB` | 每张卡的共享显存预留（GiB）；按剩余显存准入，不是 CUDA 的硬上限，见 [显存共享](gpu-memory-sharing.md) |
| `memGB` | 内存，同时是容器的硬上限；超了会被 OOM 杀掉，宁多勿少 |
| `cpus` | CPU 核数；少了只会慢 |
| `timeoutMin` | solve 超时；`orbit bench run --timeout` 优先 |
| `evidence` / `confidence` / `note` | 给人看的依据，Orbit 忽略 |

- 只覆盖 solve Run；优先级：任务条目 > `default` > 适配器给的值。只写和默认不同的任务、不同的字段。
- 字段名写错、任务 id 不存在都会在登记 / 提交时报错。提交时解析结果存进 job（`orbit bench show` 的任务、Web 矩阵中
  任务名悬停可见），之后改文件只影响新 job，改完不用重新登记。
- Orbit 从不修改这个文件。用 `orbit bench add-file definition.json --check --json` 或 Web **Import definition → Check definition**
  审阅读到的文件默认值与任务覆盖；检查只调用 tasks，不执行 solve。未返回文件预览的旧 daemon 不代表没有覆盖。
- 从 CPU 教程改成 GPU 场景时，同步修改文件中的 `gpus: 0`；仅修改 adapter 会被文件覆盖。
  `gpuReservationGB` 是已申请 GPU 的共享预算，不能与最终的 0 GPU 请求并用。

**用实测修正**：Run 在取得测量后记录实测峰值（`orbit show` 的 `usage`，Web Run 详情的 Measured）。用真实 Agent 配置跑过
之后：

```bash
orbit bench usage <job>...            # 每个任务：峰值 / 申请、最长耗时、OOM、建议、说明
orbit bench usage <job>... --suggest  # 只输出建议改动，资源文件片段格式（带 evidence）
```

一次汇总只接受同一登记名、相同冻结执行环境的 Job；适配器、路径、配置、环境、源码或执行条件变化时，
按环境分别运行此命令。资源文件位置、资源预算和 Agent 方法可以不同。每个任务的申请值取最新创建且已结束
的 solve Run（同一创建时间按 Run ID 决定），在说明中标出来源；调换 Job ID 顺序不会改变建议。
老 Job 全部缺少环境快照时会提示证据限制，不能与有快照的 Job 混用；快照相同也不能证明未提交文件或数据集内容未变。

建议先判断实测需求（含余量）是否超过当前申请，确需增加才向上取档。低于首个档位或不落在标准档位的预算，
只要满足实测需求，就不会因为取整而被建议调高。OOM 和实际超时按各次失败 Run 当时的限制判断，
不会把旧失败套到最新预算上重复扩容。例如过去在 1 GiB 下 OOM，最新预算已是 8 GiB，不会仅因旧 OOM 再加内存；
若曾在 16 GiB 下 OOM 而最新预算只有 8 GiB，建议必须超过已知失败的 16 GiB。说明会列出相关失败的最大限制。

CPU/RAM 峰值包括服务容器，而资源文件修改的是主容器预算。包含服务的尝试缺少各容器的独立测量与覆盖，
因此保留总用量展示，不从合计峰值建议主容器增减 CPU/RAM。主容器明确被 OOM 杀死且当前预算仍未超过其失败限制时，建议超过该限制；
合计进程 OOM 计数只提示检查主容器和服务各自的限制。超时建议仍可独立使用。

RAM 建议为峰值 × 1.2 向上取档，并保留上述 OOM 下限。下调还要求至少两个不同的 Run，
所有纳入统计的尝试都执行成功、没有内存杀进程、有正采样数和有效的正 RAM 峰值，且余量过半。失败、取消、丢失、
缺失或零采样会保留原申请，并在 CLI 与 Web Resource usage 中解释原因；缺少测量不等于零用量。
执行成功不要求 benchmark 得分通过，也不代表以后换输入或模型仍只需相同内存。

GPU 按最忙单卡峰值 × 1.2 提高已经声明的卡容量门槛或共享预算，不自动降低、启用共享或改变 GPU 数量。
整次 Run 含 GPU 服务时不生成主角色的显存建议；总显存与单卡峰值分别显示。CPU 取峰值档位；
超时需求取最长耗时与实际失败时限中的较大值 × 1.5，超过当前申请才取整小时。已知时间戳或调度器超时原因
可以独立于 CPU/RAM 采样给出建议；共享批次耗时仍不能成为单个 episode 的时限建议。
建议只打印，由人或其 Agent 审阅后合并进资源文件。
solve 因内存不足被杀的 trial 记为 invalid（不当作该配置的 0 分），调大 `memGB` 后重跑这些任务。

## 5. 接入验收

先运行自动校准，它覆盖下面第 1、2 项以及有效性、重复一致、清理与重评：

```bash
orbit bench calibrate tbs --sample 3          # 按 suite 抽 3 个任务，empty + oracle × 2 seed
orbit bench calibrate efe -t <task> --seeds 2 --json > calibration.json
```

任一检查 FAIL 时退出码为 1；`n/a` 表示该项不适用（例如没有参考解）。每个新 benchmark（包括 Harbor 路线的新任务集）
都要有这三项证据，写进任务记录：

1. **oracle 满分**：`-m oracle` 在抽样任务上全部 valid 且为满分（没有参考解的 benchmark 省略，并写明）。
2. **空答案零分**：`-m empty` 全部 valid 且为 0。invalid 说明适配器把"没有产出"当成了环境错误，要修。
3. **与原版一致**：对同一批产物运行原版打分（或用原版工具跑同一评测配置），逐任务比较；差异要能解释（随机性、版本），
   不能解释的视为适配器错误。评审为 LLM 时，同一份产物多次打分的波动本身就要先量出来。

然后再用真实 Agent 配置跑，`orbit bench compare <job...>` 或 Web `/bench/compare` 查看。

原生 AutomationBench、FrontierSWE v2、WANDR 和 Chartography 的接入与限制见[可用性矩阵](benchmark-availability.md)。Harbor 的 `[agent] user` 通过受限的 `commandUser` 运行；`[[artifacts]].exclude` 在独立验证前过滤。
