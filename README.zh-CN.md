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
  <a href="https://zjunlp.github.io/Orbit/guide/">使用手册</a> ·
  <a href="docs/catalog.md">基准目录</a> ·
  <a href="#external-frameworks">RSI 与 Python SDK</a> ·
  <a href="docs/README.md">参考文档</a>
</p>

**在自己的机器上评测 Agent，从每个分数追溯到对应的运行记录。**

选好 Agent 和评测基准，Orbit 会检查两者是否兼容，调度 CPU、内存和 GPU，再通过官方 Harbor Trial
或原生执行器运行任务。打开报告，就能查看每个分数对应的尝试和证据。

![Agent 和评测基准交给 Orbit 的评测引擎。Orbit 调度任务并交付带版本的报告和证据，RSI 框架根据反馈改进 Agent。](docs/assets/orbit-overview.zh-CN.svg)

你可以用 CLI 或 Web 界面在同一组任务上比较多个 Agent。做递归自我改进（RSI）实验时，
框架可以通过 [Python SDK](#external-frameworks) 获取反馈，改进 Agent 后再提交下一轮评测。

[整体架构](docs/architecture.md) · [评测引擎](docs/evaluation-engine.md) · [资源调度](#resource-optimization-and-scheduling)

<a id="quickstart"></a>

## 快速开始

<a id="installation"></a>

### 1. 安装 Orbit

这个 [CPU 示例](https://zjunlp.github.io/Orbit/#report)需要 Linux、Git、Python 3、无需 `sudo` 即可使用的 Docker
和 `python:3.12-slim` 镜像。若缺少镜像，运行 `docker pull python:3.12-slim` 或离线导入。无需 GPU 或模型账号。

> [!NOTE]
> **已有 Orbit？** 请按原安装方式[升级](https://zjunlp.github.io/Orbit/guide/#install-upgrade)。
> 等任务完成且资源清理完毕，运行 `orbit daemon --stop`，等旧进程退出后再升级。
> 从 0.2.x 升级时，运行新的 Harbor 任务前请先[迁移旧登记](docs/guides/benchmark-resources.md#harbor-task-registrations)。历史报告仍可读取。

任选一种安装方式，均包含 CLI、后台服务、Web 界面和 Python SDK 源码。

| 安装方式 | 命令 | 运行时要求 |
| --- | --- | --- |
| npm | `npm install -g @zjunlp/orbit` | Node.js 24.18+（24.x） |
| pip | `python -m pip install zjunlp-orbit` | Python 3.10+ |
| uv | `uv tool install zjunlp-orbit` | uv 和 Python 3.10+ |

[pip 和 uv](packages/python/README.md) 会自动提供 Node 运行时。使用 pip 时建议创建虚拟环境。

启动后台服务前，运行 `command -v orbit && orbit config`，核对当前终端选用的 CLI、`home` 和 `data`。
三种安装方式在相同路径下共用历史记录。[卸载 CLI](docs/guides/local-data.md#switch-installers-or-uninstall)
会保留本地记录和凭据。

**使用独立数据盘时**，请在首次启动前[保存专用目录](https://zjunlp.github.io/Orbit/guide/#install-data)，
或在每次启动后台服务前将 `ORBIT_DATA` 设为该目录的绝对路径。环境变量优先于已保存的设置。
已有评测记录时，请保留原路径和挂载。更改路径[不会搬迁已有文件](docs/guides/local-data.md)。

<a id="usage"></a>

### 2. 校准示例基准

使用未登记过的基准名，在 Orbit 存储目录之外选择[新目录](https://zjunlp.github.io/Orbit/guide/#faq-directory)。
CLI 会自动启动本地后台服务。

```bash
demo_home=$(cd "$HOME" && pwd -P) &&
orbit bench init demo "$demo_home/orbit-demo" &&
orbit bench add-file "$HOME/orbit-demo/benchmark.json" --create-only &&
orbit bench coverage demo &&
orbit bench calibrate demo --sample 1
```

整段命令只需运行一次。它会生成一道加法题和评分器、登记基准、显示任务覆盖范围并校准。
登记时会检查生成的配置，无需再执行 `init` 打印的命令。任一步失败，后续命令都会停下。

看到 **demo: calibrated** 表示校准通过。空答案得零分，参考答案得满分。
校准还会检查重复运行的结果、资源清理和重新评分。

### 3. 查看评测结果

把第一行的 `JOB_ID` 换成 `demo: calibrated (job JOB_ID)` 括号中的作业 ID。
如果没记下来，可以[查找已有作业](https://zjunlp.github.io/Orbit/guide/#faq-report)。
开头的 `Calibration request` 是请求 ID，可用于[找回中断的提交](docs/guides/evaluation-recovery.md)。
如果 `bench show` 没有显示校准结论，用 `orbit bench show JOB_ID --json` 核对。
本例通过时，`calibration.phase` 为 `done`，`calibration.calibrated` 为 `true`。

```bash
orbit_job='JOB_ID' &&
orbit bench show "$orbit_job" &&
orbit bench report "$orbit_job" &&
orbit bench report "$orbit_job" --revision 1 &&
orbit evidence query "$orbit_job" --report 1 --outcome fail --include verification --json &&
orbit web --open
```

在这个示例里，第 1 版报告记录初始成绩，第 2 版记录重新评分的结果。
上面的[证据查询](docs/guides/evidence.md)会从第 1 版中选出两次 `empty` 尝试，都是有效的零分。
`fail` 只匹配有效且未得满分的结果，排除无效评测。每条记录都能定位到相应的解题和验证 Run。

Orbit 先对每个任务的有效结果求均值，再对各任务求均值。如果基准定义了自己的汇总规则，报告会单独列出该分数。

`orbit web --open` 会尝试在安装 Orbit 的机器上打开浏览器。若没有弹出窗口，请在该机手动打开终端打印的登录链接。
链接含访问凭据，请勿分享。[通过 SSH 访问](https://zjunlp.github.io/Orbit/guide/#workspace-open)时，需转发链接中的端口。
参见[评测历史](docs/guides/evaluation-history.md)和[轨迹导出](docs/guides/trajectory-export.md)。

<details>
<summary>排查安装、启动或排队问题</summary>

- **版本或路径**　运行 `orbit --version && orbit config` 查看 CLI 版本和下次启动时使用的目录。
  `home` 默认为 `~/.orbit`，保存数据库、配置和凭据。v0.3.0 发布版默认也把运行记录和大文件放在这里。
  从当前源码全新安装时，这些文件默认放在 `~/.orbit/data`。
- **启动出错**　运行 `orbit doctor` 启动后台服务并检查环境。纯 CPU 机器上，
  如果 v0.3.0 仅因缺少 `nvidia-smi` 报错，可以继续。
- **[运行排队](https://zjunlp.github.io/Orbit/guide/#resources-queue)**　运行 `orbit resources` 查看可用资源。
  如果数据盘可用空间**不足 5 GB**，请腾出空间，排队的任务会继续调度，无需重新提交。
- **Python 或镜像出错**　分别检查镜像 ID 和当前终端的 Python 版本。
  npm 安装或使用 v0.3.0 发布版时，启动后台服务的环境需要能找到 `python3`。
  从当前源码构建的 pip 或 uv 安装包还可使用自身虚拟环境中的 Python。

```bash
docker image ls --quiet python:3.12-slim
python3 --version
```

</details>

<a id="benchmarks"></a>

## 基准与 Agent

### 查找基准

当前源码的 `orbit bench catalog` 列出 **64 个基准家族、66 条接入路径**。
`orbit bench ls` 列出当前 daemon 已登记的配置。运行前请在[基准目录](docs/catalog.md)核对所需数据、适用任务和验证记录。

| 方向 | 示例 |
| --- | --- |
| 代码与终端 | HumanEval、SWE-bench、Terminal-Bench 2.1 和 4.1.1 |
| 科研与模型开发 | ASI-Bench、LongDS-Bench、ResearchClawBench、PostTrainBench |
| 工具、交互与游戏 | BFCL、τ²-bench、AppWorld、AgentDojo、TextArena |
| 浏览器、桌面与移动端 | MiniWoB++、WebVoyager、Online-Mind2Web、OSWorld-V2、MobileWorld |
| 知识与多模态 | Humanity's Last Exam（HLE）、LegalBench、HealthBench、LongMemEval、MMAU |
| 具身任务与 Policy | Embodied First Exam、LIBERO、SimplerEnv、RoboTwin 2.0、RoboCasa365 |

### 用 Codex 运行 Harbor 任务

官方 [Harbor](https://github.com/harbor-framework/harbor) Trial 在提交评测的 daemon 所在机器上执行任务和验证，每次尝试占用一个进程 Run。
请在该机器上用运行 daemon 的账号操作。将引号内的两个路径分别换成已安装 Harbor 的 Python 解释器和可信任务目录的绝对路径。
下面先按实际运行时的 Python 隔离模式检查能否导入 `Trial`。

先运行 `orbit bench ls`。**`bench add` 会替换同名登记。** 如果 `harbor-demo` 已被占用，请在后续示例中统一改用新名称。
从当前源码构建的 CLI 支持在 `--adapter` 前加 `--create-only`，遇到重名时会拒绝登记。
v0.3.0 发布版的 `bench add` 没有这个选项。

```bash
harbor_python='/opt/harbor-venv/bin/python'
"$harbor_python" -I -B -c 'from harbor.trial.trial import Trial' &&
orbit bench add harbor-demo '/absolute/path/to/tasks' \
  --adapter harbor -c "harborPython=$harbor_python" &&
orbit bench coverage harbor-demo --method codex &&
orbit bench tasks harbor-demo --method codex
```

若导入失败，请核对解释器路径，确认已在该环境安装 Harbor。
将 `TASK_ID` 换成支持 Codex 的完整任务 ID，保留引号，并准备好 Codex CLI、模型访问权限和任务依赖。
先运行 `orbit auth list`。已有合适的认证配置时，跳过登录，把配置名填在 `auth=` 后。
需要单独登录时，请使用新名称，`auth add` 会替换同名配置。

```bash
orbit auth add codex --harness codex --kind login
```

登录后，以下命令会提交一次评测，可能产生模型调用费用。

```bash
orbit bench run harbor-demo -t 'TASK_ID' -m candidate=codex,auth=codex --seeds 1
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

<a id="资源调度与-rsi"></a>
<a id="资源优化与调度"></a>
<a id="resource-optimization-and-scheduling"></a>

## 资源调度

用 `orbit resources` 查看可用资源。CPU 示例用 `orbit bench timeline JOB_ID` 查看排队、启动、执行和清理耗时。
评测 Agent 后，用 `orbit bench usage AGENT_JOB_ID` 查看解题阶段的实测用量。该命令不统计 `empty` 和 `oracle` 对照。

Orbit 记录 [CPU 与内存](docs/guides/cpu-scheduling.md)占用，支持 GPU 独占或[按显存预留共享](docs/guides/gpu-memory-sharing.md)。
显存预留用于调度，无法强制限制进程的显存用量。

### 通过 SSH 接入服务器

SSH 登记和手动分配在 v0.3.0 发布后加入。若 `orbit node add --help` 提示输入 URL，
请先[从源码构建](#build-from-source)，再按下方步骤操作。

在运行 daemon 的账号下配置好 SSH 别名并验证主机密钥。用 `orbit node add gpu-lab` 登记服务器，
替换示例中的别名。Orbit 会在满足条件时缓存并启动执行服务，之后可自动派发任务。
只看资源用 `orbit node add gpu-lab --observe-only`。用 `orbit node ls` 检查状态。

在 **Resources** 页面可以把未派发的任务拖到服务器或同机的一张或多张 GPU，预检后点 **Confirm assignment**。
如需等待人工选择，请在 `orbit run` 或 `orbit sweep` 中添加 `--manual`。
符合条件的独立 Docker 解题任务也可以跨机运行，回收产物后在主机验证评分。详见[多节点指南](docs/guides/multi-node.md)。

<details>
<summary>运行普通命令或批量尝试参数</summary>

在项目 Git 仓库中提交代码快照，让容器执行命令。`-w` 等待任务结束。
拿到 Run ID 后，用 `orbit logs RUN_ID` 查看输出，或用 `orbit web RUN_ID --open` 打开详情。

```bash
orbit run --image python:3.12-slim --cpus 1 --mem 1 -n hello -w -- python -c 'print("hello from orbit")'
```

批量运行 GPU 实验时，将镜像换成包含训练依赖的镜像。主机还需 NVIDIA 驱动和 NVIDIA Container Toolkit 或 CDI。
Orbit 会为这批实验自动生成组名，`-w` 只等待本次提交的三个 Run。

```bash
orbit sweep --image my-project:tag --gpus 1 --mem 32 -w -p seed=1,2,3 -- python train.py --seed {seed}
```

</details>

<a id="external-frameworks"></a>
<a id="评测-rsi-框架生成的候选-agent"></a>

## RSI 与 Python SDK

任何框架都可以直接调用评测 SDK。框架选择候选、划分数据并指定重复次数，基准定义评分和汇总规则，
Orbit 在资源清理完成后交付报告与证据。你也可以保存一个框架改进后的候选，作为另一个框架的初始 Harness。

在框架使用的 **Python 3.11+** 环境中用 pip 安装随包提供的评测 SDK。安装和运行示例时都要能找到
`orbit` 命令。若 CLI 使用[单独的虚拟环境](https://zjunlp.github.io/Orbit/guide/#sdk-install)，
请保持该环境激活，安装 SDK 和运行示例时都用框架的 Python 解释器。

```bash
python -m pip install "$(orbit sdk-path)"
```

将下面的 `JOB_ID` 换成快速开始中的校准作业 ID，即可读取最初的成绩，无需重跑任务。

```python
from orbit_evals import EvaluationClient

with EvaluationClient(work_root=".") as client:
    result = client.result("JOB_ID", report_revision=1, prefetch=())
    for row in result.scores:
        print(row["method"], row["task"], row["seed"], row["value"], row["evaluation"])
```

发起新评测时，调用 `client.evaluate(body, checkpoint=path)`，每次独立评测都使用新目录。
中断后用 `client.resume(path)` 恢复原请求。通过该目录恢复时，始终读取首次交付的那版报告。
如果 Agent 记录了轨迹，可用 `result.trajectories(outcome="fail")` 查看未得满分的有效尝试。

安装包提供两个[参考插件](integrations/rsi/README.md)。使用插件时，框架本身需要提供兼容的评测接口。

| 框架 | 使用方式 |
| --- | --- |
| [HarnessGrad](integrations/rsi/orbit_rsi/harnessgrad/README.md) | 逐次读取每道题的成绩和轨迹。重新打开已保存的轮次即可恢复评测。 |
| [FlashRSI](integrations/rsi/orbit_rsi/flashrsi/README.md) | 适用于公开文本题，要求按均值汇总且指标越高越好。重复测量需分次调用，恢复同一次调用需提供稳定的 `call_id`。 |

被测实现可以是已登记的 CLI、带可编辑指令包的 CLI，或框架提供的源码候选。
**源码候选**要求基准支持 `external` 和 `orbit.candidate/1`，并在执行节点的 Docker 环境中预先准备好依赖。
提交评测、读取反馈和跨框架复用 Harness 的方法见 [SDK 与框架接入指南](docs/guides/rsi-evaluation.md)。

<a id="build-from-source"></a>

## 从源码构建

在 `main` 分支的仓库根目录，使用 [.node-version](.node-version) 和 [package.json](package.json) 指定的 Node.js 和 pnpm 版本。
如果要切换已有安装，先等当前任务和资源清理完成，再运行 `orbit daemon --stop`，等旧进程退出后再切换。

```bash
pnpm install --frozen-lockfile
pnpm pack:release
orbit_version=$(node -p 'require("./packages/orbit/package.json").version')
npm install -g "./dist/zjunlp-orbit-${orbit_version}.tgz"
```

安装后可以直接[运行 CPU 示例](#quickstart)，或用 `orbit sdk-path` 查看随包提供的 SDK 目录。
参与开发时，在 Python 3.11 虚拟环境中运行
`python3 -m pip install -r examples/sdk/requirements-ci.txt` 安装测试依赖，再运行 `pnpm verify`。

<a id="documentation"></a>

## 项目链接

[从源码构建](#build-from-source) · [设计](docs/design.md) · [当前状态](docs/status.md) · [开发约定](AGENTS.md) ·
[问题反馈](https://github.com/zjunlp/Orbit/issues) · [MIT 许可](LICENSE) © 2026 ZJUNLP · [第三方声明](THIRD_PARTY_NOTICES.md)
