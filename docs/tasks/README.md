# Task records

One record per feature, substantive fix or design change (template in [AGENTS.md §5](../../AGENTS.md)).
Records are historical: they describe the work and validation at the time and are not updated afterwards.
Current behavior is in [design](../design.md) and [status](../status.md). Older records may use retired terms
(C1–C7 categories, L0/L1/L2 tiers, fidelity levels); see design §9.10 for the current concepts.

## Core platform: daemon, runs, resources, state

- [20261209](20261209-bench-cleanup-recovery.md) Reconcile recovered cleanup failures without changing benchmark scores

- [20261209](20261209-mainline-refactor.md) Refocus docs on benchmark onboarding and resource scheduling; add the scheduling design and plan

- [20261209](20261209-evaluation-read-recovery.md) Bounded SDK recovery for transient report and artifact reads

- [20261209](20261209-swebench-workspace.md) Canonical workspace preparation, full public candidate instructions and benchmark-owned patch collection

- [20261209](20261209-bench-wait-recovery.md) Retry temporary completion reads without cancelling or resubmitting evaluation work

- [20261209](20261209-docker-concurrency.md) Live Docker concurrency limits using existing resource leases

- [20261207](20261207-rsi-config-recovery.md) Preserve native HarnessGrad runtime settings, validate full submission recovery and cancel parallel driver tasks

- [20261207](20261207-rsi-main-integration.md) Integrate task adapters with current main and Python distribution; update bilingual RSI onboarding

- [20261206](20261206-rsi-task-adapters.md) Generic task SDK, optional native framework hooks, and retirement of harnessgrad-task

- [20261206](20261206-remove-harnessgrad-wrapper.md) Remove whole-experiment HarnessGrad commands while retaining per-task execution and shared Run infrastructure

- [20261203](20261203-harnessgrad-demo.md) Reproducible native-method/task demo, actor-success checks and bounded task work roots

- [20261207](20261207-pypi-publish.md) Publish verified Python distributions from GitHub Releases with PyPI Trusted Publishing

- [20261207](20261207-readme-quickstart.md) Shorten bilingual READMEs around installation, tasks, external frameworks and benchmark onboarding

- [20261206](20261206-six-workflow-retirement.md) Retire six built-in RSI workflows, restore configuration history and verify compatibility

- [20261206](20261206-rsi-removal-boundary.md) Limit cleanup to six built-in RSI workflows and retain all other existing features

- [20261206](20261206-execution-evaluation-scope.md) Audit feature history, define the execution/evaluation cleanup boundary and rewrite product READMEs

- [20261204](20261204-python-install.md) Package the existing Orbit CLI for pip and uv with a Python-managed Node runtime

- [20261203](20261203-web-ui-visual-overhaul.md) Overhaul Web UI visual hierarchy, typography, telemetry cards and at-a-glance workflow guidance

- [20261203](20261203-web-ui-redesign.md) Unify Web UI design system, shell navigation and core page layouts

- [20261202](20261202-scenario-ci-timeout.md) Bound real-adapter scenario lifecycle tests consistently with daemon integration checks

- [20261202](20261202-final-local-integration.md) Integrate resource, benchmark and Web reliability with native HarnessGrad task execution

- [20261202](20261202-harnessgrad-tasks.md) Launch native HarnessGrad tasks independently while the caller owns RSI rounds

- [20261202](20261202-catalog-method-counts.md) Deduplicate benchmark configuration Job counts across identical aliases

- [20261202](20261202-sample-plan-import.md) Make frozen sample-plan removal, replacement and file-read recovery explicit in Web

- [20261202](20261202-method-history-usage.md) Preserve configuration/Agent history and count each Job once per Agent or external entrypoint

- [20261202](20261202-lineage-parent-history.md) Resolve retained RSI parent revisions beyond the recent-job list

- [20261202](20261202-catalog-selection.md) Navigate and recover selected local setups across filters, matrix views and failed reads

- [20261202](20261202-catalog-history.md) Preserve catalog and compatibility evidence across retained benchmark history

- [20261202](20261202-history-independent-recovery.md) Recover older calibration budgets, completion and cancellation across full retained history

- [20261202](20261202-policy-calibration-inputs.md) Bind policy calibration to the latest selected and reviewed sample plan

- [20261202](20261202-gpu-scheduling-guidance.md) Explain GPU capacity accounting and shared request setup in Resources

- [20261202](20261202-calibration-request-recovery.md) Recover ordinary benchmark calibrations using existing submission identities

- [20261202](20261202-web-reading-controls.md) Improve narrow Run facts and copy individual guide/report code blocks

- [20261202](20261202-resource-display-evidence.md) Keep Run and Trial resource displays consistent with independent sampling evidence

- [20261202](20261202-registration-resource-preview.md) Review resource-file defaults and inherited task overrides before registering a benchmark

- [20261202](20261202-resource-sampling-coverage.md) Separate resource measurement coverage from initialized records and independent failures

- [20261202](20261202-configuration-history.md) Keep configuration trends attached to explicit selections and recover failed metric reads

- [20261202](20261202-evaluation-comparison.md) Manage historical comparison selections and reuse saved metadata with recoverable reads

- [20261202](20261202-evaluation-history.md) Search retained evaluations before pagination and continue history with stable cursors

- [20261202](20261202-evaluation-list-recovery.md) Recover evaluation-list reads without losing filters or comparison selections

- [20261202](20261202-resource-node-recovery.md) Preserve the selected resource node when its report disappears

- [20261202](20261202-catalog-evidence-scope.md) Scope calibration and method evidence to matching registration settings

- [20261202](20261202-catalog-registration-cache.md) Keep task coverage attached to its registration and ignore obsolete adapter checks

- [20261202](20261202-catalog-freshness.md) Preserve successful task-list timestamps and distinguish catalog reads from adapter rechecks

- [20261202](20261202-bundled-benchmark-guides.md) Read installed benchmark guides in Web and CLI without starting preparation

- [20261202](20261202-failure-budget-advice.md) Keep resource-failure suggestions attached to each attempt's actual budget

- [20261202](20261202-preparation-modes.md) Explain manual benchmark preparation and keep definition import inputs unambiguous

- [20261202](20261202-service-sizing-advice.md) Keep aggregate service CPU/RAM use separate from main-container sizing advice

- [20261202](20261202-preparation-recovery.md) Recover benchmark preparation reads and keep operations attached to the selected Run

- [20261202](20261202-resource-advice-rounding.md) Keep sufficient resource budgets from being raised solely by size rounding

- [20261202](20261202-resource-advice-scope.md) Keep resource advice within one frozen benchmark setup and use a repeatable request baseline

- [20261202](20261202-ram-sizing-evidence.md) Require completed measurements before suggesting smaller benchmark RAM budgets

- [20261202](20261202-run-setup-export.md) Reuse complete Run configurations with check-first commands and downloadable JSON

- [20261202](20261202-local-integration.md) Integrate local RSI and HarnessGrad histories with combined lifecycle validation
- [20261202](20261202-harnessgrad-usability.md) HarnessGrad interpreter/config preflight and native results by Orbit ID
- [20261202](20261202-harnessgrad-infra.md) HarnessGrad native RSI execution, structured submissions and artifact access

- [20261202](20261202-device-capacity.md) Preserve distinct device capacity during queue protection and show shared device availability

- [20261202](20261202-scheduler-freshness.md) Recheck current resources and worker state after asynchronous eligibility checks

- [20261202](20261202-comparison-coverage.md) Make Run aggregate coverage and shared-step availability explicit, preserve distinct parameter groups

- [20261202](20261202-bounded-metric-charts.md) Bound chart rendering and avoid sparse-step memory multiplication in Run comparison

- [20261202](20261202-bounded-metric-reading.md) Bound metric parsing and sampling, expose file diagnostics and fix mobile metric charts

- [20261202](20261202-metric-read-recovery.md) Retain metrics through refresh failures, reconnects and remote record collection

- [20261202](20261202-live-run-read-reliability.md) Keep live Run state authoritative across delayed detail reads, comparisons and cancellation replies

- [20261202](20261202-run-annotation-reliability.md) Preserve Run annotations and confirmed cleanup with reliable Web note saves

- [20261202](20261202-resource-refresh-coalescing.md) Share concurrent hardware probes and keep resource refresh state visible

- [20261202](20261202-curriculum-metric-selection.md) Match benchmark-order report choices to their frozen scoring metric

- [20261202](20261202-scenario-protocol-identity.md) Preserve immutable scenario metadata through catalog, task splits and evolution gates

- [20261202](20261202-warm-command-reuse.md) Reuse historical warm commands with editable settings and restorable drafts

- [20261202](20261202-service-gpu-ownership.md) Attribute service/benchmark child GPU memory to the parent Run

- [20261202](20261202-measured-cpu-admission.md) Attribute CPU capacity to recent Run measurements and expose idle/unknown usage

- [20261202](20261202-bounded-log-previews.md) Bound continuous log previews and explain omitted text

- [20261202](20261202-log-source-recovery.md) Recover log cursors, search and line selection after source replacement

- [20261202](20261202-remote-record-draining.md) Drain final remote records and keep CLI/Web updating until collected

- [20261202](20261202-remote-cleanup-recovery.md) Retain remote reservations and recover cleanup after lost contact

- [20261202](20261202-docker-permission-diagnostics.md) Surface Docker namespace and system diagnostics

- [20261202](20261202-startup-capacity.md) Align preflight and worker placement with startup protection

- [20261202](20261202-host-memory-reservations.md) Retain host RAM reservations across scheduling passes and worker delays

- [20261202](20261202-gpu-observation-reliability.md) Preserve whole-card GPU occupancy and unknown measurements

- [20261202](20261202-resource-queue-navigation.md) Search queued experiments and inspect shared worker capacity

- [20261202](20261202-resource-review-ui.md) Readable resource queues and reliable refresh feedback

- [20261202](20261202-queue-capacity-protection.md) Protect capacity for long-waiting experiments and explain queue decisions

- [20261202](20261202-gpu-usage-feedback.md) Measure per-card GPU peaks and review resource sizing in Web

- [20261202](20261202-gpu-memory-scheduling.md) Share GPU capacity through per-card memory reservations and live usage

- [20261202](20261202-scenario-task-review.md) Review all practice tasks and edit generated definitions directly

- [20261201](20261201-warm-log-windows.md) Inspect the useful part of long warm command logs
- [20261201](20261201-curriculum-budget-guidance.md) Explain exhausted benchmark-order budgets and available next steps
- [20261201](20261201-scenario-package-recovery.md) Recover existing scenario packages and keep active work visible
- [20261201](20261201-rsi-request-recovery.md) Saved candidate recovery and evaluation request identity
- [20261201](20261201-scenario-version-and-evidence-drafts.md) Version-bound scenario calibration and persistent order evidence drafts
- [20261201](20261201-scenario-evaluation-handoff.md) Preserve reviewed scenario versions through evaluation setup
- [20261201](20261201-evolution-navigation-and-loading.md) Preserve environment setup navigation and reduce order-option loading work
- [20261201](20261201-responsive-order-setup.md) Responsive order setup, admission lookup reuse and scroll-aware completion
- [20261201](20261201-run-creation-recovery.md) Recover uncertain environment creation without duplicate Runs

- [20261201](20261201-candidate-evaluation-handoff.md) Candidate evaluation handoff, bundle identity and faithful CLI copying

- [20261201](20261201-rsi-validity-recovery.md) Scenario calibration validity and final evidence recovery

- [20261201](20261201-web-storage-recovery.md) Web navigation and display controls with unavailable browser storage

- [20261201](20261201-warm-candidate-capture.md) Warm candidate capture and scoped artifact browsing

- [20261201](20261201-rsi-evidence-access.md) RSI frozen task files, historical evidence and state recovery

- [20261201](20261201-rsi-usability.md) RSI native discovery, environment history and guided Web workflows

- [20261130](20261130-rsi-workflows.md) RSI warm environments, generated scenarios and benchmark-order workflows

- [20261128](20261128-logs-preflight-adapter-fixes.md) Log-tail callers, auth networking and adapter boundary validation

- [20261123](20261123-long-run-names.md) Long Run display names
- [20261117](20261117-benchmark-resource-preparation.md) Unified official-source benchmark resource preparation

- [20260929](20260929-ts-rewrite-r0.md) R0: TypeScript rewrite skeleton (Orbit)
- [20260930](20260930-r1-research-loop.md) R1: single-node research loop
- [20260930](20260930-r4-multinode.md) R4: multi-node placement
- [20261001](20261001-code-review.md) Full-branch review: fixes and tidy-up of implemented code
- [20261002](20261002-cpu-external-load.md) CPU admission counts CPU use outside Orbit
- [20261005](20261005-data-dir-folders.md) Data directory and folders
- [20261006](20261006-gpu-processes.md) Who holds each GPU
- [20261008](20261008-preflight-smoke.md) Pre-flight checks and smoke runs
- [20261015](20261015-bundle-upload-eof.md) Drain bundle uploads through EOF
- [20261015](20261015-hot-paths.md) Hot-path performance and resource use
- [20261015](20261015-security-hardening.md) Security hardening
- [20261015](20261015-state-integrity.md) State and data integrity
- [20261016](20261016-run-checkpoints.md) Failed-run checkpoints and session continuation
- [20261103](20261103-snapshot-index-race.md) Preserve Git snapshot race detection
- [20261104](20261104-p5-core-capabilities.md) P5：资源与执行能力（设备、按卡型分配、结束阶段持久化）
- [20261104](20261104-p7-scale.md) P7：规模与可靠性（对账回收、主机保护、能力路由、catalog）
- [20261105](20261105-start-watchdog.md) 启动看门狗：镜像拉取与构建的期限
- [20261106](20261106-gpu-sharing.md) Joint GPU admission and shared GPU memory budgets

## Agents, auth, plugins, notifications

- [20261116](20261116-web-trajectory-gates.md) T6/E5: unified trajectory and evolution verdict review

- [20261115](20261115-bench-gate.md) E3/E6: gate CLI/API, immutable evidence and development calibration

- [20261114](20261114-gate-core.md) E2: immutable-evidence evolution verdict and calibrated statistics

- [20261114](20261114-bench-task-sets.md) E1: reproducible task splits and frozen job selections

- [20261114](20261114-trajectory-export.md) X1: filtered ATIF packages and Chat JSONL export

- [20261113](20261113-run-trajectory.md) Run trajectory generation, storage, API/CLI and session projection
- [20261113](20261113-native-atif-import.md) T5 first package: native Harbor/Cua ATIF adoption
- [20261113](20261113-trajectory-environment.md) T4: environment records linked to ATIF steps
- [20261113](20261113-token-accounting.md) T3: session token accounting in Runs, reports and comparisons
- [20261112](20261112-atif-trajectory.md) ATIF contract and native Codex / Claude Code converters

- [20260930](20260930-r2-auth-notify.md) R2: agent auth profiles and notifications
- [20261008](20261008-agent-plugins.md) Codex, dsh and pi plugin distribution
- [20261008](20261008-feishu-app.md) Feishu app: phone access through a long connection
- [20261008](20261008-feishu-init.md) Feishu bot setup by QR code
- [20261008](20261008-npm-plugin-install.md) npm distribution and one-command Claude Code plugin installation
- [20261013](20261013-public-release-deps-licenses.md) Release dependency and license fixes
- [20261103](20261103-agent-registry.md) Agent 注册表与自定义 Agent
- [20261106](20261106-codex-gui.md) Codex GUI 能力验证与启用
- [20261106](20261106-codex-startup-validity.md) Codex 启动配置失败的评测有效性

## Bench core: protocol, validity, metrics, reports

- [20261123](20261123-bench-seed-preflight.md) Validate seed-based benchmark submissions
- [20261117](20261117-transfer-matrix.md) V5: read-only transfer evidence matrix in CLI, API and Web

- [20261117](20261117-evolution-cross-environment.md) V4: prospective cross-environment studies and bounded Codex preview
- [20261117](20261117-isolated-evolver.md) Isolated reference editor with evolve-only inputs (V3)
- [20261117](20261117-evolution-baselines.md) Evolution baseline variants (V2)

- [20261117](20261117-reference-evolver.md) V1: host-driven reference evolver and safe evolve evidence

- [20261117](20261117-evolution-pilot.md) V0: task-level repeat noise, solve cost and conditional gate sizing
- [20261117](20261117-remaining-benchmarks-main-merge.md) Reconcile expanded benchmark catalog with main and resource preparation

- [20261116](20261116-gate-workflow.md) E4: read-only evaluation plans and bundle preflight

- [20261116](20261116-local-branch-integration.md) Integrate local feature branches and reconcile catalog/adapter changes

- [20261116](20261116-benchmark-taxonomy-evidence.md) Audit benchmark classification against implemented protocols and restore missing catalog families

- [20260930](20260930-r3-bench.md) R3: benchmarks on the Run / lease model
- [20261003](20261003-bench-adapter-protocol.md) Bench adapter protocol and ResearchClawBench
- [20261003](20261003-bench-resources-usage.md) Per-task bench resources and measured run usage
- [20261004](20261004-bench-validity-checks.md) Bench validity: Agent errors and hidden ASI scorer failures
- [20261005](20261005-bench-metrics.md) Bench metrics declared by adapters
- [20261008](20261008-bench-rescore.md) Rescore bench trials without rerunning the Agent
- [20261009](20261009-bench-timeout-classification.md) Cross-adapter timeout classification
- [20261010](20261010-bench-consolidate.md) Consolidate completed benchmark retries
- [20261011](20261011-bench-append-tasks.md) Append completed benchmark tasks
- [20261013](20261013-agent-failure-reconcile.md) Reconcile terminal Agent failures before consolidation
- [20261015](20261015-agent-failure-skip-verify.md) Skip verification when the Agent could not use its model
- [20261015](20261015-bench-adapters.md) Bench and adapter correctness
- [20261015](20261015-bench-failed-retry-consolidation.md) Explicit consolidation of failed attempts
- [20261015](20261015-bench-invalid-attempt-consolidation.md) Retain completed invalid retry attempts
- [20261103](20261103-eval-identity.md) 评测身份、官方口径与报告修订（P2）
- [20261104](20261104-p65-integration.md) P6.5：接入层（覆盖盘点、自动校准、Harbor GPU 补全、L1 清单、L2 SDK）
- [20261110](20261110-bench-adapter-organization.md) Bench adapter organization
- [20261111](20261111-drop-legacy-categories.md) Drop legacy categories from code, and audit hotspots
- [20261111](20261111-bench-core-decoupling.md) Decouple bench core from specific benchmarks, split calibration and trial views
- [20261111](20261111-bench-trial-machine.md) Move the trial state machine out of BenchService
- [20261112](20261112-web-polish.md) Web page layout and visual consistency
- [20261112](20261112-trial-review-views.md) Trial page: tests and rubric views, grouped evidence, leaner header

## Harbor and code / research benchmarks

- [20261117](20261117-native-adapter-review-fixes.md) Native adapter CLI networking and SWE-bench identity

- [20261116](20261116-batch-external-entrypoint.md) Fix batch adapter external entrypoint contract and regression coverage
- [20261116](20261116-benchmark-expansion.md) Sequential plan and validation for twelve additional benchmarks
- [20261009](20261009-asi-runner-timeouts.md) ASI runner compatibility and execution status
- [20261009](20261009-asi-verify-budgets.md) ASI native verification budgets
- [20261010](20261010-harbor-collect-hooks.md) Harbor collect hooks and Terminal-Bench 4.0 coverage
- [20261010](20261010-harbor-shared-verifier.md) Harbor shared verifier mode (after phase)
- [20261010](20261010-harbor-sidecars.md) Service containers for Harbor docker-compose tasks
- [20261010](20261010-harbor-verifier-modes.md) Harbor verifier modes and task settings
- [20261010](20261010-harness-parity.md) Agent harness parity with Harbor, benchmark versions
- [20261017](20261017-longds-bench.md) LongDS-Bench adapter
- [20261105](20261105-sample-bfcl-multiturn.md) BFCL multi-turn category sample
- [20261105](20261105-sample-tau2.md) Direct τ²-bench user-session sample
- [20261105](20261105-samples-c1-c7.md) C1 / C7 样板：HumanEval（固定输入）与 TextArena（游戏）
- [20261110](20261110-benchmark-gaps.md) Native benchmark integrations and availability
- [20261116](20261116-hle-with-tools.md) Public HLE with restricted web/code tools and native-prompt grading
- [20261110](20261110-harbor-verifier-gpu-models.md) Preserve Harbor verifier GPU model requirements

## GUI benchmarks

- [20261102](20261102-gui-bench-web.md) GUI benchmark Web workflow
- [20261102](20261102-gui-browsergym.md) GUI phase one: BrowserGym / MiniWoB
- [20261103](20261103-gui-bench-research.md) GUI benchmark infrastructure research
- [20261104](20261104-p3-browsergym-efe.md) P3：BrowserGym 全套与 EFE 原条件任务
- [20261104](20261104-p5a-gui-hub-adapters.md) P5-A：GUI hub 外部适配器（并行线 A）
- [20261104](20261104-p6-cli-agent-bridge.md) P6 + P5-Web：CLI Agent 的 GUI 桥与场景化 Trial 视图（并行线 B）
- [20261104](20261104-p6-mainline.md) P6 主线：CLI Agent 桥的通用化、MCP 接线与 EFE coding agent

## Embodied: policies and native benchmarks

- [20261128](20261128-native-evaluation-review-baseline.md) Stable review baselines for native evaluations
- [20261127](20261127-native-recording-timelines.md) Basic native timelines from recorder metadata
- [20261124](20261124-robotwin-current-source.md) Unify native RoboTwin on the current upstream revision
- [20261124](20261124-libero-official-source.md) Prepare native LIBERO from its official repository
- [20261121](20261121-embodied-review-follow-up.md) Embodied review follow-up
- [20261121](20261121-embodied-pending-review.md) vla-eval receipts and BEHAVIOR source registration
- [20261122](20261122-embodied-evidence-follow-up.md) Embodied evidence follow-up
- [20261122](20261122-embodied-audit-recovery.md) Embodied audit recovery and validation
- [20261122](20261122-embodied-branch-review-fixes.md) Embodied branch review fixes
- [20261122](20261122-vla-eval-task-identity.md) Stable vla-eval task identities

- [20261113](20261113-behavior-robotagent.md) BEHAVIOR-1K and RobotAgentBench: adapters implemented; native calibration deferred

- [20261103](20261103-embodied-infra-research.md) 具身评测与调度基础设施源码调研
- [20261104](20261104-p4-policy.md) P4：Policy 路线与按角色分配 GPU
- [20261105](20261105-embodied-eval.md) Independent policies and native embodied benchmarks
- [20261106](20261106-embodied-batches.md) Fixed sequential embodied solve batches
- [20261106](20261106-embodied-endpoints.md) GR00T and OpenVLA-OFT endpoints, native SimplerEnv WidowX
- [20261106](20261106-policy-calibration.md) Bounded policy integration checks
- [20261107](20261107-embodied-review.md) Review fixes after merging the embodied integration
- [20261107](20261107-groot-google.md) GR00T N1.7 and native SimplerEnv Google Robot
- [20261107](20261107-libero-suites.md) LIBERO Object, Goal and Long coverage
- [20261107](20261107-robocasa365.md) Native RoboCasa365 Atomic-Seen
- [20261107](20261107-robocasa365-gr00t-n15.md) GR00T N1.5 on native RoboCasa365 Atomic-Seen
- [20261107](20261107-robotwin.md) Native RoboTwin 2.0 Clean
- [20261108](20261108-embodied-calvin-xvla.md) Native CALVIN ABC→D and RoboTwin X-VLA
- [20261108](20261108-embodied-native-expansion.md) SmolVLA, MolmoAct2, ManiSkill3 and Meta-World
- [20261108](20261108-libero-90.md) Native LIBERO-90 catalog
- [20261108](20261108-libero-90-rlinf.md) RLinf OpenVLA-OFT on native LIBERO-90
- [20261108](20261108-libero-timeline.md) LIBERO episode timeline
- [20261108](20261108-robocasa365-task-sets.md) RoboCasa365 multitask coverage
- [20261108](20261108-robotwin-review-fixes.md) RoboTwin sample rejection and CUDA build argument
- [20261108](20261108-robotwin-suites.md) RoboTwin 2.0 Clean and Randomized suites
- [20261108](20261108-robotwin-timeline.md) RoboTwin episode timeline
- [20261108](20261108-simplerenv-task-sets.md) SimplerEnv native catalogs and evaluation settings
- [20261109](20261109-embodied-benchmark-coverage.md) Native embodied benchmark coverage
- [20261109](20261109-libero-plus.md) Native LIBERO-Plus
- [20261109](20261109-openwam.md) OpenWAM VLABench policy
- [20261109](20261109-rlbench.md) Native RLBench
- [20261109](20261109-robocasa-v02.md) Native RoboCasa v0.2
- [20261109](20261109-robocasa365-diffusion-policy.md) Diffusion Policy on native RoboCasa365 Atomic-Seen
- [20261109](20261109-robodojo-robolab.md) Native RoboDojo and RoboLab integration
- [20261109](20261109-vlabench.md) Native VLABench
- [20261110](20261110-embodied-harness-benchmarks.md) Embodied harness benchmarks
- [20261110](20261110-robomimic.md) Native RoboMimic
- [20261110](20261110-vima-bench.md) Native VIMA-Bench
- [20261110](20261110-colosseum-v2.md) Native Colosseum V2
- [20261110](20261110-libero-pro.md) Native LIBERO-PRO
- [20261110](20261110-molmospaces.md) Native MolmoSpaces MS manipulation
- [20261110](20261110-vla-arena.md) Native VLA-Arena
- [20261111](20261111-embodied-directory.md) Native embodied adapter directory layout
- [20261111](20261111-embodied-policy-expansion.md) Native embodied policy expansion
- [20261112](20261112-dm05-vla-arena.md) DM0.5 on native VLA-Arena
- [20261112](20261112-fast-vla-robotwin.md) Fast-VLA on native RoboTwin 2.0
- [20261112](20261112-bigym2.md) Native BiGym 2.0 learned-policy evaluation
- [20261112](20261112-cliport.md) Native CLIPort language-conditioned evaluation
- [20261113](20261113-fast-wam.md) Fast-WAM on native LIBERO Spatial
- [20261113](20261113-lingbot-va.md) LingBot-VA on native RoboTwin 2.0 Clean
- [20261113](20261113-robotwin-september.md) RoboTwin 2.0 September suites
- [20261113](20261113-groot-n17-refresh.md) GR00T N1.7 inference refresh
- [20261113](20261113-fast-wam-libero-suites.md) Fast-WAM LIBERO suites and LeRobot 0.7.0
- [20261113](20261113-molmobot-v2.md) Native MolmoBot v2 evaluation
- [20261113](20261113-lingbot-vla-v2.md) LingBot-VLA 2.0 on native RoboTwin
- [20261114](20261114-libero-mem.md) Native LIBERO-Mem with ordered subgoals
- [20261114](20261114-eb-navigation.md) Native EB-Navigation and matched SeeNav/Qwen policies
- [20261114](20261114-eb-navigation-review.md) EB-Navigation policy input video and planner regression
- [20261114](20261114-vln-chores-hssd.md) Native CHORES and HSSD-OV with SPOC, FLaRe and LightNav-0
- [20261115](20261115-embodied-evidence-coverage.md) Native embodied verification and official score coverage
- [20261115](20261115-embodied-shared-reference.md) Shared frozen reference in native embodied Solve evidence
- [20261116](20261116-seenav-fallbacks.md) SeeNav fallback diagnostics in Trial evidence
- [20261116](20261116-hy-embodied-vla.md) Hy-Embodied-0.5-VLA on native RoboTwin 2.0
- [20261116](20261116-motus.md) Motus on native RoboTwin 2.0
- [20261116](20261116-robomme-hy-vla-motus.md) Native RoboMME and the no-history π₀.₅ baseline
- [20261116](20261116-robocasa365-diffusion-refresh.md) RoboCasa365 Diffusion Policy horizon update
- [20261116](20261116-maniskill3-refresh.md) ManiSkill 3.0.1 for tabletop tasks and Plate-25
- [20261116](20261116-metaworld-refresh.md) Meta-World 3.1.1 and MuJoCo 3.3.0
- [20261116](20261116-embodied-catalog-checkpoints.md) Embodied product catalog and CHORES checkpoint scope
- [20261116](20261116-embodied-agent-adapter-maintenance.md) Cadence and preparation fixes for embodied Agent adapters
- [20261116](20261116-agent-setup-deadline.md) Agent installation deadline and EmbodiedLab native stop reason
- [20261117](20261117-galaxea-vla-g05.md) GalaxeaVLA G0.5 on native RoboTwin 2.0
- [20261114](20261114-xiaomi-robocasa365.md) Xiaomi-Robotics-1 on native RoboCasa365
- [20261114](20261114-gigaworld-robocasa365.md) GigaWorld-Policy-0.1 on native RoboCasa365

## Web, catalog and taxonomy

- [20261202](20261202-agent-discovery-ui.md) Responsive Agent discovery with searchable capability cards and recoverable catalog/compatibility reads

- [20261202](20261202-settings-recovery.md) Recover settings lists and keep configured rows readable on small screens

- [20261202](20261202-web-page-loading.md) Load Web routes on demand with visible progress and download-error recovery

- [20261202](20261202-tutorial-registration.md) Check tutorial definitions before create-only registration and clarify onboarding steps

- [20261126](20261126-evaluation-compatibility-feedback.md) Current benchmark compatibility feedback before submission

- [20261126](20261126-benchmark-registration-review.md) Check custom definitions before explicit create-only registration

- [20261126](20261126-benchmark-selection-onboarding.md) Benchmark family selection and explicit Web tutorial generation

- [20261125](20261125-benchmark-discovery-onboarding.md) Benchmark discovery, protocol scope and safe tutorial onboarding

- [20261004](20261004-web-jobs-trials-delete.md) Web: bench jobs and trials in the run list, trial page, run names, deletion
- [20261015](20261015-opt5-structure-web.md) Structure and Web UX
- [20261105](20261105-web-catalog-conversation.md) Web：Catalog / 校准总览与 C3/C4 对话视图
- [20261106](20261106-web-ia.md) Web 信息架构与方法迭代
- [20261109](20261109-benchmark-category-cards.md) Benchmark dimensions and homepage discovery
- [20261109](20261109-benchmark-library.md) Supported benchmark library
- [20261109](20261109-benchmark-taxonomy.md) Benchmark taxonomy v1 and catalog facets
- [20261110](20261110-evaluation-configurations.md) Evaluation configurations in the Web UI
- [20261112](20261112-trial-review-views.md) Trial review views and grouped evidence
- [20261112](20261112-trial-evidence-shapes.md) Native episode timelines and TextArena game conversations
- [20261117](20261117-conversation-performance.md) Long Conversation virtualization and cancellable reads
- [20261126](20261126-web-native-evaluation.md) Submit and copy native policy evaluations in Web

## Docs, presentation and integration merges

- [20261203](20261203-readme-agent-support.md) Refresh project introductions and document all 12 agent definitions with validation scope

- [20261129](20261129-remote-branch-integration.md) Integrate native evaluations and run hardening

- [20261125](20261125-remote-branch-integration.md) Integrate pending embodied and Web/API branches

- [20261008](20261008-orbit-ppt.md) Orbit editorial HTML presentation
- [20261009](20261009-ppt-polish.md) Orbit presentation: product visuals and architecture
- [20261012](20261012-readme-vision.md) README vision and navigation
- [20261110](20261110-integrate-local-branches.md) Integrate completed local branches
- [20261110](20261110-integrate-ui-embodied.md) Integrate Web discovery and native embodied adapters
- [20261111](20261111-converge-concepts-docs.md) Converge benchmark concepts and organize docs
- [20261112](20261112-positioning-self-improving-lab.md) Positioning: the lab for self-improving agents
- [20261112](20261112-evolution-plan.md) Implementation plan: trajectories, export, fork and the evolution gate
- [20261113](20261113-integrate-branches.md) Integrate embodied expansion, ATIF converters and trial evidence views
- [Remaining benchmark integrations](20261116-remaining-benchmarks.md)
- [Native tool-service startup](20261117-tool-service-sockets.md)

- [Unified RSI benchmark evaluation](20261207-rsi-benchmark-evaluation.md) — replace native task delegation with benchmark-owned evaluation.

- [SWE-bench Verified and live HarnessGrad evaluation](20261207-swebench-verified-rsi.md) — official dataset identity, evaluator parity and framework integration.
