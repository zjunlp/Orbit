# D1 现状审计 · Agent 与 Harness
branch: codex/d1-harness-design · status: completed · updated: 2026-12-15

## Goal
确认普通用户与 RSI 框架能否选中同一实现、按指定参数执行并复测新版本。本次完成审计和设计，修复与扩展列入 [D1 实现清单](../refactoring.md#phase-d)。

## Changes
补充[目标设计](../architecture.md#d1-harness)。下面按实验影响列出基线行为，源码路径相对 [packages/orbit/src](../../packages/orbit/src/)。

| 复现或核对方式 | 观察结果 | 源码定位 |
| --- | --- | --- |
| 自定义 host CLI 只用 `auth.modelEnv` 选模型。profile 默认 A，Method 指定 B。用提交时的身份准备启动环境 | `identity.exact=true` 且模型为 B，环境变量仍为 A，argv 不含 B。顶层 `env` 测试值也未进入准备结果。该反例仅针对这种定义 | `bench/planning.ts:358–377`、`harness/index.ts:58–70,100–146,201–215`、`runs/agent.ts:23–34` |
| 给同一自定义定义启用 `withNode`，检查身份与准备结果 | Node 摘要已计入身份，挂载列表仅有 CLI。未在无 Node 镜像实跑 | `harness/registry.ts:224–246`、`harness/identity.ts:54–58`、`harness/index.ts:132–146` |
| 同一 AgentRegistry 先解析 v0，再用同名定义指定 v1 可执行文件。另试登记内置名 dsh | 第二次解析仍返回 v0 路径及版本。dsh 出现两个同名条目，读取返回内置项 | `harness/registry.ts:301–375`、`contracts/agent.ts:16` |
| 同一 CLI 只修改命令模板，H₁ 的 parent 填 H₀ 的历史修订 | 精确身份已变，旧修订相同，提交因父子修订相同被拒绝。历史视图也按旧修订分组 | `harness/revision.ts:22–49`、`bench/planning.ts:330–334`、`bench/hub.ts:361–398` |
| 用同一 FlashRSI 快照依次选择 A、B、A+B、A，截取插件的提交请求 | 产生三个源码摘要。全部选题的提示被写入候选目录，导致换题也换身份 | [FlashRSI 插件](../../packages/orbit/assets/python/orbit_evals/adapters/_flashrsi.py) 第 151–171 行、`harness/identity.ts:90–97` |
| 比较普通 Harbor 任务的 dsh 覆盖与提交，再对只允许 oracle / empty 的任务比较 CLI 兼容性与提交 | 目录允许 CLI 类别，process 不接受容器内安装的 dsh。矩阵按 Benchmark 可显示 allowed，具体任务仍拒绝。两种预览都不能单独代表本批可启动 | `cli/bench.ts:34–46`、`bench/service.ts:503–514`、`bench/hub.ts:36–62`、`bench/planning.ts:434–443` |

**复用范围**

- 通用 SDK 可提交登记 CLI。两个[框架插件](../../packages/orbit/assets/python/orbit_evals/adapters/)只构造 `external + candidate`。当前 [Harbor](../../packages/orbit/src/bench/adapters/harbor/index.ts) 只接 CLI 和校准方法。[源码候选](../../packages/orbit/src/bench/run-spec.ts)要求独立验证、Docker 和无 Agent 工具。框架或用户必须保留源码与依赖，Trial 暂存目录在结束时清理。
- `orbit.candidate/1` 同时包含文本和工作区。[SWE-bench](../../examples/bench-adapters/swebench/adapter.py) 公开题干但交付 workspace，[FlashRSI 候选](../../packages/orbit/assets/python/orbit_evals/candidate_flashrsi.py) 只接受单个文本问题。仅校验协议名无法排除这种不匹配。
- 12 个内置定义中，2 个用宿主 CLI，10 个在容器安装。10 个声明 MCP，仅 Codex、Claude Code 配置了 Orbit MCP 写入器。任务声明的 [Harbor MCP 或 Skills](../../packages/orbit/src/bench/adapters/harbor/task.ts) 仍仅开放 oracle / empty。自定义定义仅声明 multiTurn 而没有 resume 时，`wired` 也返回 true，不能据此断定支持会话恢复。

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| 现有离线回归 | c4889992 | passed | 8 个文件、71 项。含 CLI 替身、模拟 Run 和真实 Harbor 结果模型。未覆盖上表全部反例 |
| 上表行为复现 | c4889992 | passed | 临时 CLI 脚本、内存配置、模拟框架与 SDK 提交接收端，调用仓库现有函数。确认问题存在，未修复 |
| 文档 | c4889992 + docs | passed | 相对链接、新锚点、行数与空白检查 |
| 端到端和规模 | — | not_run | 未运行真实框架、模型、容器或并发实验 |

## Next / open issues
先把模型覆盖和同名更新反例转成失败测试。使用能回报收到的非敏感参数及程序版本的离线 Harness 核对实际启动，随后再扩大到框架和真实任务。
