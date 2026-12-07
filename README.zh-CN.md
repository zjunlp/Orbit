<p align="center">
  <img src="assets/orbit-logo.png" alt="Orbit" width="480">
</p>

<h1 align="center">Orbit</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@zjunlp/orbit"><img src="https://img.shields.io/npm/v/%40zjunlp%2Forbit" alt="npm version"></a>
  <a href="LICENSE"><img src="docs/assets/license-mit.svg" alt="License: MIT"></a>
  <a href="docs/status.md"><img src="docs/assets/status-development.svg" alt="Status: Early development"></a>
</p>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

**Orbit 为 Agent 实验与评测提供统一执行、资源调度和可追溯结果，支持外部 RSI 框架接入。**

你决定运行什么，Orbit 负责按资源安排执行，并保存代码快照、日志、指标与产物。
可通过 CLI、HTTP API 或本地 Web 查看结果；外部框架负责自己的候选修改与 RSI 循环。

<a id="quickstart"></a>
<a id="installation"></a>

## 安装

需要 **Linux、Git 和无需 sudo 即可使用的 Docker**，任选一种方式安装：

| 安装方式 | 命令 | 运行时要求 |
| --- | --- | --- |
| npm | `npm install -g @zjunlp/orbit` | Node.js 24.18+（24.x） |
| pip | `python -m pip install zjunlp-orbit` | Python 3.10+ |
| uv | `uv tool install zjunlp-orbit` | uv 和 Python 3.10+ |

PyPI 首次发布尚未完成，上述 pip／uv 命令将在发布后可用；目前可[构建并安装本地 wheel](packages/python/README.md#build-from-this-repository)。
Python 安装会提供 Node 运行时，pip 建议在虚拟环境中使用。

```bash
orbit doctor
```

安装包包含 CLI、daemon、Web 和 Agent skills，daemon 按需自动启动。
GPU 任务还需 NVIDIA 驱动和 NVIDIA Container Toolkit 或 CDI。

<a id="usage"></a>

## 用 Orbit 运行任务

在项目的 Git 仓库中运行一个 CPU 任务：

```bash
cd ~/my-project
orbit resources
orbit run --image python:3.12-slim --cpus 1 --mem 1 -n hello -w -- python -c 'print("hello from orbit")'
orbit ps -a
orbit logs RUN_ID --follow
orbit web --open
```

将 `RUN_ID` 替换为提交返回的 ID。Orbit 参数放在 `--` 前，任务命令放在其后。
默认把代码快照放到容器的 `/workspace`；结果写入 `$ORBIT_OUTPUT`，JSONL 指标写入 `$ORBIT_METRICS`。
用 `orbit artifacts RUN_ID` 查看产物，`orbit cancel RUN_ID` 取消任务。

项目镜像准备好后，也可以运行 GPU 任务或参数搜索；将 `my-project:tag` 换成包含依赖的镜像：

```bash
orbit run --image my-project:tag --gpus 1 --mem 32 -- python train.py
orbit sweep --image my-project:tag --gpus 1 --mem 32 -g sweep -p seed=1,2,3 -- python train.py --seed {seed}
orbit wait -g sweep
```

<a id="external-frameworks"></a>

## 配合外部 RSI 框架

### HarnessGrad

准备好同机的 HarnessGrad 源码、Python 环境和实验配置后，将整个实验交给 Orbit：

```bash
orbit harnessgrad --project /srv/HarnessGrad --python /srv/hg-venv/bin/python \
  --cpus 4 --mem 8 --timeout 120 --pass-env OPENAI_API_KEY --json \
  -- --config experiments/my-study.json
orbit wait RUN_ID --json
orbit harnessgrad-result RUN_ID --json
```

替换为自己的路径与配置，凭据从 daemon 环境传入。HarnessGrad 保留原生循环、沙箱和评分；
Orbit 负责执行、资源与记录。若希望每个任务分别调度，在原生 `evaluate(...)` 中传入
`trial_executor=OrbitTrialExecutor(...)`。详见 [整实验运行](docs/guides/harnessgrad.md)和
[逐任务接入](docs/guides/harnessgrad-tasks.md)。

### FlashRSI

目前尚无 FlashRSI 专用适配器。可在其任务执行侧接入 Orbit 的 CLI／HTTP API，
由 FlashRSI 提交任务、等待完成并读取结果。下面是需要在调用方连接的通用执行流程：

```bash
orbit run --image my-task:tag --cpus 2 --mem 4 --json -- python task.py
orbit wait RUN_ID --json
orbit artifact RUN_ID result.json
```

在任务代码的 Git 仓库中执行，将镜像与 `task.py` 替换为实际任务入口，并将结果写入
`$ORBIT_OUTPUT/result.json`。评分和结果解析由调用方保留；HTTP 提交与恢复见
[Run 接口](docs/design.md#4-核心契约r1-目标字段以-contracts-为准)。

<a id="benchmarks"></a>

## 已接入的 Benchmark 与 Agent

### Benchmarks

当前目录包含 **63 个 benchmark 家族**，以下为部分示例。完整列表、准备方式和验证范围见
[Benchmark 目录](docs/catalog.md)，也可运行 `orbit bench catalog`。

| 方向 | 示例 |
| --- | --- |
| 代码与终端 | HumanEval、SWE-bench、Terminal-Bench 4.0 |
| 科研与模型开发 | ASI-Bench、LongDS-Bench、ResearchClawBench、PostTrainBench |
| 工具、交互与游戏 | BFCL、τ²-bench、AppWorld、AgentDojo、TextArena |
| 浏览器、桌面与移动端 | MiniWoB++、WebVoyager、Online-Mind2Web、OSWorld-V2、MobileWorld |
| 知识与多模态 | HLE、LegalBench、HealthBench、LongMemEval、MMAU |
| 具身任务与 Policy | Embodied First Exam、LIBERO、SimplerEnv、RoboTwin、RoboCasa365 |

准备好 Harbor 格式的任务目录后，可以登记并运行评测：

```bash
orbit bench add demo /absolute/path/to/tasks --adapter harbor
orbit bench tasks demo
orbit auth add codex --harness codex --kind login
orbit bench run demo -t TASK_ID -m candidate=codex,auth=codex --seeds 1
orbit bench show JOB_ID
```

`TASK_ID` 来自任务列表，`JOB_ID` 来自提交结果；先完成所选 Agent 的登录和任务前置准备。
原生任务、评分与验证范围以各适配器说明为准，参见 [评测入门](docs/guides/benchmark-onboarding.md)。

<a id="agent-integration"></a>

### Agents

| 验证范围 | 内置 Agent 定义 |
| --- | --- |
| 有真实运行记录 | Codex (`codex`)、Claude Code (`claude-code`)、DeepSeek Harness (`dsh`) |
| 已提供定义，待真实运行验证 | pi (`pi`)、OpenCode (`opencode`)、Kimi CLI (`kimi-cli`)、Gemini CLI (`gemini-cli`)、Qwen Code (`qwen-code`)、Aider (`aider`)、Goose (`goose`)、GitHub Copilot CLI (`copilot-cli`)、Mini-SWE-agent (`mini-swe-agent`) |

```bash
orbit agent ls
orbit agent add ./my-agent.json
```

要让宿主 Agent 调用 Orbit，可用 `orbit plugin install codex` 安装 skills；也支持 Claude Code、
dsh 和 pi，见 [插件安装](plugin/README.md)。具体运行与轨迹支持见 [当前状态](docs/status.md)。

## 接入新的 Benchmark

已有 Harbor 任务目录可直接登记；已有镜像、原生 runner 与结果 JSON 可使用 `manifest`。
其他格式可生成外部适配器模板，无需修改或重新构建 Orbit：

```bash
orbit bench init my-bench /absolute/path/my-bench
```

将模板任务替换为真实任务，实现 `tasks / solve / verify / score`，复用原生评分器，
并在 `resources.json` 中设置 CPU、内存、GPU 和超时。然后依次检查、登记、校准；前一步成功再继续：

```bash
orbit bench add-file /absolute/path/my-bench/benchmark.json --check --json
orbit bench add-file /absolute/path/my-bench/benchmark.json --create-only
orbit bench coverage my-bench
orbit bench calibrate my-bench --sample 1
```

模板校准仅验证示例接线；真实接入还需用原始任务核对官方评分。
详见 [适配器指南](docs/guides/bench-adapter.md)和 [Python SDK](examples/sdk/README.md)。

## 资源优化与调度

目前支持 CPU／内存／GPU 资源记账、GPU 独占或显存预留共享、外部占用检测、排队和多节点放置。
用 `orbit resources` 查看资源，`orbit bench usage JOB_ID` 查看评测用量；显存共享是预留记账，不是硬隔离。

后续将在这里补充基于实测用量的资源配置与调度优化。现有说明：[GPU 调度](docs/guides/gpu-memory-sharing.md) ·
[CPU 调度](docs/guides/cpu-scheduling.md) · [多节点](docs/guides/multi-node.md)。

<a id="documentation"></a>

## 更多

[文档](docs/README.md) · [设计](docs/design.md) · [当前状态](docs/status.md) · [开发约定](AGENTS.md) ·
[问题反馈](https://github.com/zjunlp/Orbit/issues)。源码开发：`pnpm install --frozen-lockfile`，验证：`pnpm verify`。

`harbor` 适配器读取 [Harbor](https://github.com/harbor-framework/harbor) 任务格式，由 Orbit 独立实现。
源码采用 [MIT](LICENSE) © 2026 ZJUNLP；依赖与演示稿许可见
[第三方声明](THIRD_PARTY_NOTICES.md)和[演示稿说明](docs/ppt/README.md#来源与许可)。
