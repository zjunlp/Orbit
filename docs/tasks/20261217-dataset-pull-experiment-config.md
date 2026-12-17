# 数据集拉取、Agent 版本固定与实验配置导出
branch: feat/dataset-pull-experiment-config · status: completed · updated: 2026-12-17

## Goal

1. 用户不必知道各 benchmark 的数据从哪里下载：`orbit pull <名称>[@版本] [--to 目录]` 按 Orbit 维护的映射从上游（HF、GitHub、发布方存储）下载。
2. 数据集与 Agent CLI 都有可固定的版本；一键导出实验配置（benchmark、数据集版本、任务、方法、Agent 版本），并能据此重跑。

## Changes

设计取舍：复用现有准备下载器、process Run 与身份记录，不新增执行路径或状态存储。

- **数据集目录**（`bench/library/datasets.ts`）：9 个维护条目（SWE-bench Verified 两个版本、Lite、LegalBench、MMAU test-mini、
  LongMemEval cleaned/original、HealthBench main/hard/consensus、LawBench、FinanceBench、AgentDojo），每个版本按 commit 或 SHA-256 固定，
  来源与适配器 README / release.json 的固定值一致；另由各家族准备配方中可下载的来源自动生成条目，共 62 个。直接来源支持 `hf:ORG/NAME[@REV]`
  （`hf:models/`、`hf:spaces/`）、GitHub/GitLab 仓库与 https 文件（`--sha256`）。
- **下载**：新增 `bench/library/huggingface.ts`，经 curl 调 Hub revision API（`blobs=true`）一次解析 commit，逐文件下载、续传，并按 LFS SHA-256
  或 Git blob ID 校验，不一致即删除；路径越界拒绝。替换原先未被使用、依赖 `hf` CLI 的分支。支持 `--hf-endpoint`/`HF_ENDPOINT` 镜像、`--proxy`、
  `--include`、受限数据集的 `--accept-terms --token-env`。
- **拉取 Run**（`dataset-pull.ts`、`dataset-pull-worker.ts`、`orbit __pull`）：daemon 预检目录（安装目录外、只含本次资源或其 `.partial`）、
  同目录并发与名称冲突；Run 只下载校验，成功且清理完成后 `DatasetRegistry.record` 登记版本与来源（URL、请求修订、解析 commit、路径、文件数与字节数）。
  无修订的直接来源以解析出的 commit 作版本。`bench prepare` 对 URL、固定修订与文件选择一致的配方来源自动复用已拉取副本。
- **Agent 版本**（`harness/versions.ts`、`harness/agent-install.ts`、`daemon/agent-versions.ts`）：`Method.agentVersion` 与
  `RunSpec.agentOptions.version`；注册表解析为带 `version` 的定义，进入身份与 `agentPin`。codex / claude-code 由 `orbit agent install`
  装入 `<data>/agent-versions`（npm `--ignore-scripts`，核对 `--version`），默认 CLI 恰为该版本时直接使用；安装型 Agent 改写安装脚本固定版本；
  其余拒绝。`orbit agent versions [--upstream]|install|uninstall`，`--method name=agent@version`。health check `bench.agentVersion`。
- **实验配置**（`bench/experiment.ts`、`contracts/experiment.ts`）：`GET /bench/experiment-config?job=…`、`orbit bench export-config`
  （YAML/JSON/text，`--folder`）、Web 作业 Setup 页下载、SDK `experiment_config()`；`orbit bench rerun [--check] [--strict]`。
- CLI：`orbit pull`、`orbit data search|info|pull-status`；`orbit logs -f` 的循环抽为 `cli/logs.ts` 共用。文档：design §5/§6/§7.8、
  [拉取数据集](../guides/datasets.md)、[Agent 版本与实验配置](../guides/experiment-config.md)、资源准备指南、orbit-bench skill、status。

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | working tree | passed | 见交付说明中的测试计数 |
| 新增单元/集成测试 `datasets.test.ts`、`agent-versions.test.ts` | working tree | passed | Hub 为本地 HTTP 夹具（非真实 Hub）；托管版本用本机 Node 二进制充当原生 CLI |
| 真实拉取 `orbit pull swe-bench-lite`（prompt 服务器，隔离 `ORBIT_HOME`，经用户代理） | working tree | passed | 2 个 parquet，按 Hub SHA-256 校验，登记版本 `2025-03-03` 与 commit `6ec7bb8…` |
| 真实拉取 `orbit pull humaneval` 后 `bench prepare humaneval` | working tree | passed | 准备日志 `Using existing … datasets/humaneval/312c5e5`，登记成功 |
| 真实 HumanEval job（oracle/empty，2 任务）→ `export-config` → `rerun --check` / 实际重跑 | working tree | passed | 重跑结果与原 job 一致（oracle 100%、empty 0%）；篡改内容摘要后 `rerun --check` 被拒绝 |
| 真实 `orbit agent install codex@0.177.0`（默认 CLI 为 0.177.3） | working tree | passed | `--version` 核对通过；`--upstream` 列出 npm 版本 |
| 固定版本提交检查：codex@0.177.0（已装）、@0.177.3（默认）、@0.170.0（未装） | working tree | passed | 前两者通过；后者拒绝并给出安装命令 |
| 固定版本真实 Run（tutorial benchmark，假 API key） | working tree | passed | 容器内日志 `OpenAI Codex v0.177.0`；模型调用因假密钥失败，未验证真实模型结果 |
| 真实 claude-code 版本安装 | — | not_run | 仅检查了 npm 包布局（原生二进制在平台包内），未经 `orbit agent install` 安装 |
| Web 下载按钮浏览器检查 | — | not_run | 类型检查与构建通过，未在浏览器中点击 |
| 其他维护条目的真实下载（LegalBench、MMAU、LongMemEval 等） | — | not_run | 仅经 Hub API 核对修订、文件与大小；HealthBench 三个文件的 SHA-256 为实际下载计算 |

## Next / open issues

1. SWE-bench 适配器需要 500 行的 JSON/JSONL 导出，`orbit pull` 只拉原始 Parquet；转换仍按指南手动完成。
2. 维护条目需随上游适配器固定值同步更新；家族配方条目自动跟随。
3. 实验配置不含 auth profile 的端点设置，跨节点 `--strict` 通常不成立；跨节点重跑依赖同名 profile。
4. 多节点放置不考虑节点上已安装的 Agent 版本；固定版本的 Run 被放到未安装该版本的 worker 时由该节点预检拒绝。
