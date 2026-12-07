<p align="center">
  <img src="assets/orbit-logo.png" alt="Orbit" width="480">
</p>

<h1 align="center">Orbit</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@zjunlp/orbit"><img src="https://img.shields.io/npm/v/%40zjunlp%2Forbit" alt="npm version"></a>
  <a href="https://pypi.org/project/zjunlp-orbit/"><img src="https://img.shields.io/pypi/v/zjunlp-orbit" alt="PyPI version"></a>
  <a href="LICENSE"><img src="docs/assets/license-mit.svg" alt="License: MIT"></a>
  <a href="docs/status.md"><img src="docs/assets/status-development.svg" alt="Status: Early development"></a>
</p>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

**多数据集评测 Agent 能力，为 RSI 提供执行与资源调度支撑。**

Orbit 连接 benchmark 数据集与 Agent CLI，运行评测，为实验和递归自我改进（RSI）调度 CPU、内存与 GPU。
通过 CLI 或本地 Web 查看分数、日志、指标与轨迹；RSI 框架负责自己的改进循环。

<a id="quickstart"></a>

## QuickStart

<a id="installation"></a>

### 1. 安装

需要 **Linux、Git 和无需 sudo 即可使用的 Docker**，任选一种方式安装：

| 安装方式 | 命令 | 运行时要求 |
| --- | --- | --- |
| npm | `npm install -g @zjunlp/orbit` | Node.js 24.18+（24.x） |
| pip | `python -m pip install zjunlp-orbit` | Python 3.10+ |
| uv | `uv tool install zjunlp-orbit` | uv 和 Python 3.10+ |

三种方式均安装同一个 `orbit` CLI、daemon、Web 和 Agent skills，**无需 clone 仓库**。
pip／uv 直接从 [PyPI](https://pypi.org/project/zjunlp-orbit/) 安装，并自动提供 Node 运行时。
pip 建议在虚拟环境中使用；GPU 任务还需 NVIDIA 驱动和 NVIDIA Container Toolkit 或 CDI。

```bash
orbit doctor
```

<a id="usage"></a>

### 2. 运行任务

在项目的 Git 仓库中运行一个 CPU 任务：

```bash
cd ~/my-project
orbit run --image python:3.12-slim --cpus 1 --mem 1 -n hello -w -- python -c 'print("hello from orbit")'
orbit web --open
```

daemon 按需自动启动；Orbit 在容器的 `/workspace` 中运行代码快照并记录结果。
将返回的 ID 填入 `orbit logs RUN_ID --follow` 跟踪日志；产物写入 `$ORBIT_OUTPUT`，JSONL 指标写入 `$ORBIT_METRICS`。

<details>
<summary>GPU 任务与参数搜索</summary>

将 `my-project:tag` 换成包含项目依赖的镜像：

```bash
orbit run --image my-project:tag --gpus 1 --mem 32 -- python train.py
orbit sweep --image my-project:tag --gpus 1 --mem 32 -g sweep -p seed=1,2,3 -- python train.py --seed {seed}
orbit wait -g sweep
```

</details>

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

<a id="接入新的-benchmark"></a>
<a id="add-a-benchmark"></a>

> [!TIP]
> **如何接入自己的 Benchmark？** Harbor 任务可直接登记；已有 runner 和结果 JSON 可用 `manifest`；
> 其他格式用 `orbit bench init my-bench /absolute/path/my-bench` 生成外部适配器。
> 复用原生评分、配置任务资源，再用真实任务完成 **检查 → 登记 → 校准**，无需重新构建 Orbit。
> 详见 [适配器指南](docs/guides/bench-adapter.md)和 [Python SDK](examples/sdk/README.md)。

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

<a id="external-frameworks"></a>
<a id="资源优化与调度"></a>

## RSI 执行与资源调度

Orbit 调度 CPU、内存与 GPU，支持 GPU 独占或显存预留共享、外部占用检测、排队与多节点放置。
RSI 框架负责候选修改和评分。用 `orbit resources` 查看资源，`orbit bench usage JOB_ID` 查看实测用量；
显存共享是预留记账，不是硬隔离。

[GPU 调度](docs/guides/gpu-memory-sharing.md) · [CPU 调度](docs/guides/cpu-scheduling.md) ·
[多节点](docs/guides/multi-node.md)

### 接入 RSI 框架

框架保留 RSI 循环、候选修改和原生评分，通过 executor 适配器将**每轮中的每个任务**提交为独立的
Orbit Run。Orbit 预约资源、启动原生 runner、保存日志与结果，确认清理完成后回传原生结果；
框架再汇总结果、决定下一轮改进。

任务 SDK 已包含在当前源码中；需使用提供 `orbit sdk-path` 的构建版本
（见 [安装与适配器指南](docs/guides/rsi-tasks.md)）。在框架的 Python 环境中安装：

```bash
python -m pip install "$(orbit sdk-path)"
```

**两个框架都需要带可选 executor 接口的版本。** 仅安装 Orbit 不会自动修改上游代码；
RSI 方法保持原样，不配置 executor 时仍走原生执行。

| 框架 | 任务边界 | 启用方式 |
| --- | --- | --- |
| HarnessGrad | 每个未命中缓存的原生 trial：setup → solve agent → verifier | `--trial-executor orbit_tasks.adapters.harnessgrad:create_executor`，配合 JSON 执行配置 |
| FlashRSI | 每个 Target rollout 任务；Worker 编辑和评分仍由原框架负责 | 在原生 YAML 中设置 `execution.factory: orbit_tasks.adapters.flashrsi:create_executor` 和 `execution.options` |

以 HarnessGrad 为例，按 [完整配置样例](docs/guides/rsi-tasks.md#harnessgrad) 准备 `hg-orbit.json`，
指定源码、Python、私有工作目录与每任务资源，然后使用原生命令：

```bash
harnessgrad run --config experiments/my-study.json \
  --trial-executor orbit_tasks.adapters.harnessgrad:create_executor \
  --trial-executor-config /srv/runtime/hg-orbit.json
```

当前适配器要求 daemon 与框架在**同一台机器**。FlashRSI 支持普通问答与原生 `supplied_context`，
其他环境在派发前明确拒绝。离线控制已覆盖真实 Run、原生 driver、结果回传、取消及资源清理；
真实模型／GPU 实验尚未验证，整个 RSI 流程的编排尚未实现。资源限制、上游接口要求与可复现检查见指南。

接入新框架时，围绕其原生任务入口编写适配器，使用统一 `TaskClient` 和版本化 JSON 输入／结果协议；
提交、恢复、等待、取消和产物读取继续走现有 Run API，无需新增框架专用 Orbit 命令。
旧的 `harnessgrad`、`harnessgrad-result` 和 `harnessgrad-task` 命令已移除。

<a id="documentation"></a>

## 更多

[文档](docs/README.md) · [设计](docs/design.md) · [当前状态](docs/status.md) · [开发约定](AGENTS.md) ·
[问题反馈](https://github.com/zjunlp/Orbit/issues)。源码开发：`pnpm install --frozen-lockfile`，验证：`pnpm verify`。

`harbor` 适配器读取 [Harbor](https://github.com/harbor-framework/harbor) 任务格式，由 Orbit 独立实现。
源码采用 [MIT](LICENSE) © 2026 ZJUNLP；依赖与演示稿许可见
[第三方声明](THIRD_PARTY_NOTICES.md)和[演示稿说明](docs/ppt/README.md#来源与许可)。
