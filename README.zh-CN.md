<p align="center">
  <img src="assets/orbit-logo.png" alt="Orbit" width="480">
</p>

<h1 align="center">Orbit</h1>

<p align="center">为 Agent 实验与评测提供统一执行、资源调度和可追溯结果。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@zjunlp/orbit"><img src="https://img.shields.io/npm/v/%40zjunlp%2Forbit" alt="npm version"></a>
  <a href="LICENSE"><img src="docs/assets/license-mit.svg" alt="License: MIT"></a>
  <a href="docs/status.md"><img src="docs/assets/status-development.svg" alt="Status: Early development"></a>
</p>

<p align="center"><a href="#quickstart">快速开始</a> · <a href="#usage">运行实验</a> · <a href="#benchmarks">进行评测</a> · <a href="#external-frameworks">外部框架</a> · <a href="#documentation">文档</a></p>
<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

**Orbit 为 Agent 实验与评测提供统一执行、资源调度和可追溯结果，支持外部 RSI 框架接入。**

从 Agent、脚本或终端提交任务，Orbit 根据可用资源安排执行，保存代码快照、执行记录与结果，供本地复盘。
外部框架负责研究流程或递归自我改进（RSI）循环、候选修改和选择决策。

<a id="功能"></a>
<a id="features"></a>

## 核心能力

| 能力 | 包含什么 |
| --- | --- |
| 统一执行 | Docker Run、代码快照、镜像、数据挂载、参数 Sweep、超时、取消和有界失败 checkpoint；按需接入原生 runner。 |
| 资源调度 | GPU 共享预留或独占租约、CPU／内存／设备记账、外部占用感知、排队和多节点放置；确认清理后释放租约。 |
| 统一评测 | Agent 定义与 benchmark 适配器、任务／配置／种子选择、原生验证、校准和比较；执行结果、评分有效性与清理状态分开记录。 |
| 可追溯结果 | 日志、指标、产物、配置指纹、报告修订和 ATIF 轨迹，通过 CLI、HTTP 与本地 Web 查看。 |

Orbit 面向单人管理自己的机器。Benchmark 特有的执行与评分留在适配器内，daemon 管理共同的 Run 生命周期和资源账本。

<a id="quickstart"></a>
<a id="环境要求"></a>
<a id="安装"></a>

## 快速开始

npm 安装需要 **Linux、Git、无需 sudo 即可使用的 Docker，以及 Node.js 24.18+（24.x）**。
GPU Run 还需 NVIDIA 驱动和 NVIDIA Container Toolkit 或 CDI；CPU Run 不需要 GPU。

```bash
npm install -g @zjunlp/orbit
orbit doctor
```

安装包包含 CLI、daemon、Web 和 Agent skills。临时使用可以运行 `npx -y @zjunlp/orbit doctor`。
Python 分发可以携带同一 CLI 及 Node 运行时，详见 [pip／uv 安装与本地 wheel](packages/python/README.md)。

<a id="初次使用"></a>

在一个 Git 仓库里运行小型 CPU 实验：

```bash
cd ~/my-project
orbit resources
orbit run --image python:3.12-slim --cpus 1 --mem 1 -n hello -w -- python -c 'print("hello from orbit")'
orbit ps -a
orbit web --open
```

Orbit 参数放在 `--` 前，实验命令放在其后。默认快照包含已提交和未被忽略的未提交代码，命令在 `/workspace` 中执行。
需要 daemon 时会自动启动。

<a id="使用说明"></a>
<a id="usage"></a>

## 运行实验

执行一个命令，或把参数网格展开成多个 Run：

```bash
orbit run --image pytorch/pytorch:latest --gpus 1 --mem 32 -n baseline -- python train.py
orbit sweep --image pytorch/pytorch:latest --gpus 1 --mem 32 -g sweep \
  -p lr=1e-4,3e-4 -p seed=1,2,3 -- python train.py --lr {lr} --seed {seed}
orbit wait -g sweep
```

使用包含项目依赖的镜像；可复现实验应固定镜像版本或 digest。上面的 Sweep 生成六个 Run，共用同一资源队列。
用 `orbit run --check` 预检，完整的挂载、网络和资源参数见 `orbit run --help`。

| Docker Run 内的路径／变量 | 用途 |
| --- | --- |
| `/workspace` | 项目快照的工作副本 |
| `$ORBIT_OUTPUT` | 需要保留的结果产物 |
| `$ORBIT_METRICS` | JSONL 指标，例如 `{"step": 10, "loss": 0.3}` |
| `$ORBIT_RUN_ID` | 当前 Run 的标识 |

```bash
orbit show RUN_ID
orbit logs RUN_ID --follow
orbit artifacts RUN_ID --json
orbit note RUN_ID "记录结论和对应的产物。"
orbit cancel RUN_ID
```

多数命令支持 `--json`。[失败 checkpoint](docs/guides/checkpoints.md) 可在支持的本地 Docker 路径中，
把文件和会话恢复到新的 Run；应用仍需自行保存计算进度。

<a id="agent-接入"></a>
<a id="agent-integration"></a>

## 接入 Agent

能够执行 shell 命令的 Agent 可以调用 Orbit CLI。安装宿主插件可加载 `orbit` 和 `orbit-bench` skills：

```bash
orbit plugin install claude
orbit plugin install codex
orbit plugin install dsh --profile headless
orbit plugin install pi
```

选择对应宿主的命令，安装后重启 Agent。dsh 还需要 pnpm 和启用 skills 服务的 profile。
完整说明见[插件指南](plugin/README.md)。

评测时在容器里运行的 Agent 使用独立注册表：

| Agent | 注册名称 | 宿主插件 | 容器实跑验证 | 原生会话 → ATIF |
| --- | --- | --- | --- | --- |
| OpenAI Codex | `codex` | ✅ | 已实跑验证 | ✅ |
| Claude Code | `claude-code` | ✅ | 已实跑验证 | ✅ |
| DeepSeek Harness | `dsh` | ✅ | 已通过 Harbor 样本验证 | 未实现 |
| pi coding agent | `pi` | ✅ | 已有定义，尚未实跑 | 未实现 |
| OpenCode | `opencode` | — | 已有定义，尚未实跑 | 未实现 |
| Kimi CLI | `kimi-cli` | — | 已有定义，尚未实跑 | 未实现 |
| Gemini CLI | `gemini-cli` | — | 已有定义，尚未实跑 | 未实现 |
| Qwen Code | `qwen-code` | — | 已有定义，尚未实跑 | 未实现 |
| Aider | `aider` | — | 已有定义，尚未实跑 | 未实现 |
| Goose | `goose` | — | 已有定义，尚未实跑 | 未实现 |
| GitHub Copilot CLI | `copilot-cli` | — | 已有定义，尚未实跑 | 未实现 |
| Mini-SWE-agent | `mini-swe-agent` | — | 已有定义，尚未实跑 | 未实现 |

表中列的是开发验证记录；具体 Agent 与 benchmark 的组合由适配器声明的能力决定，
并不代表全部组合都已验证。[当前验证范围](docs/status.md)。

```bash
orbit agent ls
orbit agent show codex
orbit agent add ./my-agent.json
orbit auth add codex --harness codex --kind login
orbit auth test codex
```

自定义 [Agent 定义](packages/orbit/src/contracts/agent.ts) 描述安装方式、命令、认证和能力。
凭据由 auth profile 注入；密钥使用专用输入或 `--pass-env`，不放进会记录的环境值或命令参数。
`auth test` 会真实调用模型。

<a id="刷榜"></a>
<a id="benchmarks"></a>

## 进行评测

先发现已有接入并阅读准备说明：

```bash
orbit bench catalog
orbit bench catalog humaneval
orbit bench resources humaneval
```

代码、科研、工具调用、GUI 和具身评测通过适配器接入。Harbor 任务格式、manifest、Python SDK 和 native
接入共用一套 adapter 协议与 Run／资源基础设施。已有模拟器和 Policy 接入属于 benchmark 适配器，各自保留依赖与验证范围。

对已经准备好的 Harbor 任务目录：

```bash
orbit bench add demo --adapter harbor --path /absolute/path/to/tasks
orbit bench tasks demo
orbit bench run demo -t TASK_ID -m oracle -m empty --seeds 1
orbit bench run demo -t TASK_ID -m candidate=codex,auth=codex --seeds 1
orbit bench jobs
orbit bench show JOB_ID
orbit bench compare JOB_ID_1 JOB_ID_2
orbit bench usage JOB_ID
```

把 `TASK_ID` 替换成 `bench tasks` 列出的受支持任务，并先准备其依赖和 verifier 凭据。
`oracle` 参考解与 `empty` 空提交用于检查接入行为；Agent 示例使用前面创建的 auth profile。

每个 Trial 绑定任务、评测配置与种子或样本计划，沿用原生验证并分别记录执行、评分有效性和清理结果。
基础设施故障不会被当成零分；报告保留失败／缺失覆盖及聚合规则，比较展示实际使用的条件。
冻结任务文件、重评和重跑归并保留原始证据。

详见 [benchmark 接入流程](docs/guides/benchmark-onboarding.md)、[适配开发](docs/guides/bench-adapter.md)
和 [Python adapter SDK](examples/sdk/README.md)。

<a id="external-frameworks"></a>

## 接入外部框架

通过既有 CLI／HTTP API 提交 Run 规格，再使用同一接口查询、等待、取消和读取产物。例如把下面内容保存为 `run.json`：

```json
{
  "image": "python:3.12-slim",
  "command": ["python", "-c", "print('hello from orbit')"],
  "resources": { "cpus": 1, "memGB": 1 }
}
```

```bash
orbit submit run.json --check --json
orbit submit run.json --json
orbit wait RUN_ID --json
orbit artifact RUN_ID path/to/result.json
```

需要提交恢复的集成使用 Run API／client 的 `requestId` + `spec` 封装，保留请求 ID 供响应不确定时查询。
普通 `orbit submit` 只接收 RunSpec，尚未提供这一请求 ID 封装。
接口见 [Run 契约](docs/design.md#4-核心契约r1-目标字段以-contracts-为准)与[评测请求恢复](docs/guides/evaluation-recovery.md)。

已有 [HarnessGrad 单任务执行器](docs/guides/harnessgrad-tasks.md)：HarnessGrad 负责候选、轮次、原生评分与聚合；
Orbit 为每个未命中缓存的任务分配资源并返回原生结果回执。其他框架可基于这些执行接口接入。
同时保留 [HarnessGrad 整实验包装](docs/guides/harnessgrad.md)。通用 RSI SDK 和 FlashRSI 专用接入尚未实现。

<a id="web-界面"></a>
<a id="web-ui"></a>

## 查看结果

`orbit web --open` 打开本地 Web，查看 Run、评测、日志、指标、产物、配置比较、ATIF 轨迹与资源用量。
目前 Codex 和 Claude Code 支持原生会话转换，适配器也可提供原生 ATIF 证据。

[轨迹复盘](docs/guides/trajectories.md)与[导出](docs/guides/trajectory-export.md)支持外部分析。
个人实验笔记、分数与产物保存在源码仓库之外；`docs/` 只存通用产品和开发文档。

<a id="多机"></a>
<a id="several-machines"></a>
<a id="配置与文件"></a>
<a id="configuration"></a>

## 资源与存储

| 需求 | 入口 |
| --- | --- |
| 查看可用资源、租约和排队原因 | `orbit resources` 与 Web Resources 页面 |
| 按声明的显存预留共享 GPU | [GPU 显存调度](docs/guides/gpu-memory-sharing.md) |
| 理解 CPU 准入 | [CPU 调度](docs/guides/cpu-scheduling.md) |
| 把任务放到 worker | [多节点配置与限制](docs/guides/multi-node.md) |
| 把大产物放到数据盘 | `orbit config data /absolute/path`，或 `ORBIT_DATA` |

GPU 显存共享提供预留记账，不提供 CUDA 显存硬限额或算力切分。
daemon 默认把状态保存在 `~/.orbit`（可用 `ORBIT_HOME` 覆盖），在 localhost 提供带认证的 HTTP API。
CLI 和 Web 均通过该 API 访问状态。远程浏览器访问使用 SSH 隧道，端口以 `orbit web` 的输出为准。

<a id="roadmap"></a>

## 当前范围

Orbit 处于早期开发阶段。多节点完成了同机双 daemon 验证，两台真机验证仍待完成。
各 benchmark 与 Policy 的验证程度不同，尚未对所有适配器建立完整套件的上游等价性。
原生 process runner 沿用各自的沙箱边界，宿主进程执行本身不等于 Docker 隔离。

本轮仅删除 Warm、Scenario、Curricula、Gate、Evolver、Transfer Matrix（迁移矩阵）及其专属工作流和入口。
其他现有功能保留，包括资源调度加固、HarnessGrad 两种接入、配置历史、任务集划分和通知。
已实现行为见[状态文档](docs/status.md)，删除边界与配置链恢复见[清理盘点](docs/refactor-scope.md)，旧数据处理见[升级指南](docs/guides/workflow-retirement.md)。

<a id="通知"></a>
<a id="notifications"></a>
<a id="documentation"></a>

## 文档

| 主题 | 入口 |
| --- | --- |
| Agent 与宿主插件 | [插件指南](plugin/README.md) |
| Benchmark 准备与适配 | [资源准备](docs/guides/benchmark-resources.md) · [适配指南](docs/guides/bench-adapter.md) |
| 具身评测 | [快速开始](docs/guides/embodied-quickstart.md) · [验证范围](docs/guides/embodied-compatibility.md) |
| 外部执行 | [HarnessGrad 单任务执行](docs/guides/harnessgrad-tasks.md) · [整实验包装](docs/guides/harnessgrad.md) |
| 配置历史 | [版本、来源记录与可比结果](docs/guides/configuration-history.md) |
| 通知 | [飞书、平台 webhook 与浏览器通知](docs/guides/notifications.md) |
| 演示 | [演示稿与来源](docs/ppt/README.md) |
| 架构与维护 | [设计](docs/design.md) · [状态](docs/status.md) · [文档地图](docs/README.md) |
| 安装包与发布 | [发布指南](docs/guides/releasing.md) · [Python 分发](packages/python/README.md) |

<a id="常见问题"></a>
<a id="troubleshooting"></a>
<a id="开发"></a>
<a id="development"></a>

## 开发

先阅读 [AGENTS.md](AGENTS.md)，准备 Node 24 与 pnpm 10：

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm orbit doctor
pnpm verify
```

`orbit doctor` 检查本机依赖。Docker 输出权限问题见 [userns-remap 与 rootless Docker](docs/guides/docker-userns-remap.md)。
可复现的问题通过 [GitHub Issues](https://github.com/zjunlp/Orbit/issues) 提交。

<a id="致谢"></a>
<a id="acknowledgements"></a>
<a id="许可"></a>
<a id="license"></a>

## 致谢与许可

Orbit 的 `harbor` 适配器读取 [Harbor](https://github.com/harbor-framework/harbor) 定义的任务格式，属于独立实现；
与上游分数的可比范围以各接入的验证记录为准。

原创源码采用 [MIT](LICENSE) 许可，© 2026 ZJUNLP。依赖保留各自许可，见[第三方许可说明](THIRD_PARTY_NOTICES.md)。
[演示稿](docs/ppt/README.md#来源与许可)采用其单独许可。
