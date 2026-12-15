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
<p align="center">
  <a href="https://zjunlp.github.io/Orbit/"><strong>项目主页</strong></a> ·
  <a href="#quickstart">快速开始</a> ·
  <a href="docs/catalog.md">基准目录</a> ·
  <a href="docs/README.md">使用文档</a>
</p>

**在自己的机器上评测 Agent，为评测和递归自我改进（RSI）实验调度资源。**

Orbit 在选定的基准任务上运行 Agent，收集评分器的结果，并保留每个分数对应的运行记录。
你可以用 CLI 或本地 Web 界面对比报告、回看[执行轨迹](docs/guides/trajectories.md)，查看 CPU、内存和 GPU 用量。

<a id="quickstart"></a>

## 快速开始

<a id="installation"></a>

### 1. 安装 Orbit

准备一台 Linux 机器，安装 Git，确认当前用户无需 `sudo` 即可使用 Docker。任选一种方式安装。

| 安装方式 | 命令 | 运行时要求 |
| --- | --- | --- |
| npm | `npm install -g @zjunlp/orbit` | Node.js 24.18+（24.x） |
| pip | `python -m pip install zjunlp-orbit` | Python 3.10+ |
| uv | `uv tool install zjunlp-orbit` | uv 和 Python 3.10+ |

三种安装包都包含 CLI、后台服务（daemon）和本地 Web 界面。
[通过 pip 或 uv 安装](packages/python/README.md)会自动提供 Node 运行时。使用 pip 时建议创建虚拟环境。

> [!NOTE]
> 本文介绍 `main` 分支。已发布的 `0.2.1` 尚未包含官方 Harbor 运行时、RSI 评测 SDK 和
> `orbit bench timeline` 命令。使用这些功能前，请先[从源码构建](#build-from-source)。

<a id="usage"></a>

### 2. 校准一个示例基准

这个 CPU 教程需要 Python 3 和 `python:3.12-slim` Docker 镜像。它使用两个内置对照，无需模型账号或 GPU。
请选择尚不存在的目录和未登记过的基准名。

```bash
orbit doctor
orbit bench init demo "$HOME/orbit-demo"
```

`init` 会生成一道加法题和评分器。检查生成的 `benchmark.json` 后，运行终端打印的那组用 `&&` 连接的命令。
它们依次检查定义、在本机登记、列出任务覆盖范围，最后运行 `orbit bench calibrate demo --sample 1`。

看到 **demo: calibrated** 表示校准通过。空答案应得零分，参考答案应得满分。
这一步还会检查重复运行的结果是否一致、资源是否清理完毕，以及能否用保存的证据复现分数。

### 3. 查看评测结果

将 `JOB_ID` 换成校准时输出的作业 ID。

```bash
orbit bench show JOB_ID
orbit bench report JOB_ID
orbit bench report JOB_ID --revision 1
orbit web --open
```

第一版报告保留初始结果，重新评分会生成新版本。Orbit 分别记录执行结果、清理状态和评测有效性。
Orbit 先对每个任务的有效结果求均值，再对各任务求均值。如果基准定义了自己的汇总规则，报告会单独列出该分数。

`orbit web --open` 打开的是**本机**的评测界面。终端打印的登录链接含访问凭据，请勿分享。
参见[评测历史](docs/guides/evaluation-history.md)和[轨迹导出](docs/guides/trajectory-export.md)。

<a id="benchmarks"></a>

## 基准与 Agent

### 查找基准

当前源码的 `orbit bench catalog` 列出 **63 个基准家族、65 条接入路径**。
`orbit bench ls` 列出当前 daemon 已登记的配置。运行前请在[基准目录](docs/catalog.md)核对所需数据、适用任务和验证记录。

| 方向 | 示例 |
| --- | --- |
| 代码与终端 | HumanEval、SWE-bench、Terminal-Bench 4.0 |
| 科研与模型开发 | ASI-Bench、LongDS-Bench、ResearchClawBench、PostTrainBench |
| 工具、交互与游戏 | BFCL、τ²-bench、AppWorld、AgentDojo、TextArena |
| 浏览器、桌面与移动端 | MiniWoB++、WebVoyager、Online-Mind2Web、OSWorld-V2、MobileWorld |
| 知识与多模态 | Humanity's Last Exam（HLE）、LegalBench、HealthBench、LongMemEval、MMAU |
| 具身任务与 Policy | Embodied First Exam、LIBERO、SimplerEnv、RoboTwin 2.0、RoboCasa365 |

### 用 Codex 运行 Harbor 任务

Orbit 将每次尝试调度为一个进程 Run，由官方 [Harbor](https://github.com/harbor-framework/harbor) Trial 执行任务和验证。
在 daemon 所在机器上准备 Harbor 任务目录和已安装 Harbor 的 Python 环境。
将下面的两个绝对路径换成实际路径，并选用一个未登记过的名称。

```bash
orbit bench add harbor-demo /absolute/path/to/tasks --adapter harbor -c harborPython=/opt/harbor-venv/bin/python
orbit bench coverage harbor-demo --method codex
orbit bench tasks harbor-demo --method codex
```

将 `TASK_ID` 换成列表中标为支持 Codex 的任务 ID。筛选只检查任务限制，还需另行准备 Codex CLI、模型访问权限和任务依赖。
下面第一条命令会发起独立的设备登录，第二条会提交评测作业，可能产生模型调用费用。

```bash
orbit auth add codex --harness codex --kind login
orbit bench run harbor-demo -t TASK_ID -m candidate=codex,auth=codex --seeds 1
```

用 `orbit bench wait JOB_ID` 等待执行和清理完成，再按上文查看报告。
使用旧版 Harbor 配置时，请先[更新登记](docs/guides/benchmark-resources.md#harbor-task-registrations)。
历史报告仍可读取。Harbor 任务不支持直接重新评分，需要再次运行任务。

<a id="接入新的-benchmark"></a>
<a id="add-a-benchmark"></a>

**接入自己的基准**时，已有 Harbor 任务可用 `harbor`，能输出结果 JSON 的可信执行器可用 `manifest`，
Python 适配器可用 `sdk`，自定义原生流程可用 `native`。参见[接入流程](docs/guides/benchmark-onboarding.md)、
[适配器指南](docs/guides/bench-adapter.md)和 [Python 适配器 SDK](examples/sdk/README.md)。

<a id="agent-integration"></a>

### 选择 Agent

`orbit agent ls` 列出 12 个内置定义和本机的自定义 Agent。用 `orbit agent show codex` 查看安装与认证配置。
Codex 和 Claude Code 使用宿主机上的 CLI，其余内置定义提供容器内安装脚本。
用 `orbit agent add ./my-agent.json` 登记自己的 Agent。

| 验证范围 | 内置定义 |
| --- | --- |
| 内置定义标为 `verified` | Codex（`codex`）、Claude Code（`claude-code`） |
| 有[实跑记录](docs/tasks/20261103-agent-registry.md)，`verified` 仍为 false | DeepSeek Harness（`dsh`） |
| 待真实运行验证 | pi（`pi`）、OpenCode（`opencode`）、Kimi CLI（`kimi-cli`）、Gemini CLI（`gemini-cli`）、Qwen Code（`qwen-code`）、Aider（`aider`）、Goose（`goose`）、GitHub Copilot CLI（`copilot-cli`）、Mini-SWE-agent（`mini-swe-agent`） |

Codex 和 Claude Code 支持将原生会话转换为 ATIF。要让宿主 Agent **调用 Orbit**，可安装对应的技能，
例如 `orbit plugin install codex`。参见[插件安装](plugin/README.md)和[当前验证范围](docs/status.md)。

<a id="external-frameworks"></a>
<a id="资源优化与调度"></a>
<a id="resource-optimization-and-scheduling"></a>

## 资源调度与 RSI

用 `orbit resources` 查看可用资源，`orbit bench usage JOB_ID` 查看解题阶段的实测用量，
`orbit bench timeline JOB_ID` 查看排队、启动、执行和清理分别花了多久。

Orbit 记录 [CPU 与内存](docs/guides/cpu-scheduling.md)占用，支持 GPU 独占或[按显存预留共享](docs/guides/gpu-memory-sharing.md)。
显存预留用于调度，无法强制限制进程的显存用量。符合条件的普通 Run 可以分配给[其他节点](docs/guides/multi-node.md)，
基准评测任务固定在提交节点执行。多节点放置目前已在同一台机器的两个 daemon 之间验证。

<details>
<summary>运行普通命令或批量尝试参数</summary>

在项目 Git 仓库中提交代码快照，让容器执行命令。`-w` 等待任务结束。
拿到 Run ID 后，用 `orbit logs RUN_ID` 查看输出，或用 `orbit web RUN_ID --open` 打开详情。

```bash
orbit run --image python:3.12-slim --cpus 1 --mem 1 -n hello -w -- python -c 'print("hello from orbit")'
```

批量运行 GPU 实验时，将镜像换成包含训练依赖的镜像。主机还需 NVIDIA 驱动和 NVIDIA Container Toolkit 或 CDI。

```bash
orbit sweep --image my-project:tag --gpus 1 --mem 32 -g sweep -p seed=1,2,3 -- python train.py --seed {seed}
orbit wait -g sweep
```

</details>

### 评测 RSI 框架生成的候选 Agent

HarnessGrad 和 FlashRSI 决定候选、数据划分、任务与重复次数，基准定义评分和汇总规则。
Orbit 调度评测作业，运行候选并独立验证，在资源清理完毕后返回报告与产物。框架根据反馈选择下一轮候选。

先[从源码构建](#build-from-source)，再在框架的 **Python 3.11+** 环境中安装评测 SDK。
框架本身也需要接入对应的评测接口。

```bash
python -m pip install "$(orbit sdk-path)"
```

选择已校准、支持 `external` 且声明 `candidateProtocol: orbit.candidate/1` 的适配器。
候选目前在同机 Docker 中执行，需要预先准备依赖。FlashRSI 当前要求每项任务只有一道公开文本题，
每题运行一次，主指标越高越好，按均值汇总。详见[框架配置与示例](docs/guides/rsi-evaluation.md)。

<a id="build-from-source"></a>

## 从源码构建

在 `main` 分支的仓库根目录，使用 [.node-version](.node-version) 和 [package.json](package.json) 指定的 Node.js 和 pnpm 版本。
如果要切换已有安装，先等当前任务完成，再用 `orbit daemon --stop` 停止旧版服务。

```bash
pnpm install --frozen-lockfile
pnpm pack:release
orbit_version=$(node -p 'require("./packages/orbit/package.json").version')
npm install -g "./dist/zjunlp-orbit-${orbit_version}.tgz"
orbit doctor
orbit sdk-path
```

`orbit sdk-path` 会打印随包提供的评测 SDK 目录。参与开发时，在 Python 3.11 虚拟环境中运行
`python3 -m pip install -r examples/sdk/requirements-ci.txt` 安装测试依赖，再运行 `pnpm verify`。

<a id="documentation"></a>

## 项目链接

[设计](docs/design.md) · [当前状态](docs/status.md) · [开发约定](AGENTS.md) ·
[问题反馈](https://github.com/zjunlp/Orbit/issues) · [MIT 许可](LICENSE) © 2026 ZJUNLP · [第三方声明](THIRD_PARTY_NOTICES.md)
