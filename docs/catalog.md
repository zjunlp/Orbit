# Supported benchmark catalog

The Web **Benchmarks** library lists the benchmark families Orbit has adapters for, even when
the current machine has no registrations or evaluation history. A family appears once; its
integration routes, suites, recipes and validation limits appear in the details. Local registrations
remain a separate view, and execution history belongs in Evaluations and Runs.

The authoritative product data is [bench/library/benchmarks/](../packages/orbit/src/bench/library/benchmarks/),
with the shared response shape in [contracts/bench.ts](../packages/orbit/src/contracts/bench.ts).
This document links the supported routes and explains how to read the catalog. [Six dimensions](guides/benchmark-taxonomy.md)
· [Catalog contract and behavior](design.md#78-分类产品目录与资源准备)

Discover the same product library from the CLI:

```bash
orbit bench catalog
orbit bench catalog --static --json
orbit bench catalog miniwob --static --integration cua-lite
orbit bench catalog --search "browser tool"
orbit bench catalog --execution harbor
orbit bench catalog --execution harbor-bridge --json
orbit bench catalog --filter domains=software --filter interfaces=terminal
orbit bench catalog humaneval
orbit bench catalog --registered --json
```

Use `--static` for product definitions and cached registration links only. The underlying
`GET /api/v1/bench/catalog?static=1` returns families in `supported` and an empty `entries`
array. This request does not refresh adapter listings. A route can lack a link until a trusted
task listing confirms its scope. Use the ordinary catalog for local coverage and evidence.

The Web catalog and CLI `--search` also match local registration names. With an execution
filter, only names associated with a matching route count. The result retains the whole family.
The catalog has **64 families and 66 integrations**. MiniWoB++ has two browser routes. LIBERO
has both a native Policy route and a separate vla-eval route.

| `integrations[].execution` | Routes | What runs |
| --- | ---: | --- |
| `harbor` | 5 | Terminal-Bench 2.1, Terminal-Bench 4.1.1, Terminal-Bench Science, TextArena and Embodied First Exam use the built-in Harbor adapter. New recipes require an official Harbor Python. |
| `harbor-bridge` | 3 | FrontierSWE v2, WANDR and RLE-Bench use the official Trial through adapters that retain native grading and preparation checks. |
| `native` | 31 | Benchmark runners, SDKs and external adapters, including SWE-bench Verified and the offline τ² controls. |
| `policy` | 27 | Native embodied Policy integrations with their own simulator and episode protocol. |

These categories describe Orbit's execution dependencies. They say nothing about whether a
similarly named Harbor Hub dataset has equivalent tasks, tools or grading. Check the local
registration and [method-specific coverage](guides/benchmark-resources.md#harbor-task-registrations)
before selecting samples. Older daemons can omit `execution`. Such routes remain visible without a filter.

To inspect one route, use `--integration <id>` with a family. It narrows the reported suites and
registration names to that route. Each `integrations[]` entry identifies the path, its execution
kind and whether it uses the family recipe (`preparation: "family"`) or needs a complete definition
(`"import"`). See [previewing a specific integration](guides/benchmark-resources.md#preview-a-specific-integration).

| Family | Default path | Import path and limits |
| --- | --- | --- |
| `miniwob` | `browsergym` | `cua-lite` has a separate step budget. Only six MiniWoB tasks admit CLI agents. WebVoyager and Online-Mind2Web on this adapter admit external and empty methods only. |
| `libero` | `policy` covers five suites | `vla-eval` covers Spatial only, with external and empty methods. |

For a trusted setup named `my-miniwob`, run `orbit bench coverage my-miniwob --method codex --all`
to see how many tasks admit that method and why others were excluded. Use
`orbit bench info my-miniwob --method codex --json` for individual task IDs. These checks apply
declared restrictions. Use `orbit bench submit request.json --check` to validate a specific request
without submitting it. None of these checks establishes real model availability or scoring parity.

Lists stay compact; a family detail shows profiles, integration scope, verification facts and
source links, local registrations, and resource commands. Filters use the field/value IDs below
and in `contracts/taxonomy.ts`; repeat a field for OR, combine fields for AND. One profile must
satisfy all fields. `unlabeled` matches unknown fields and `__none__` matches explicitly empty
fields. Search requires every space-separated word, ignoring case. No matches is a normal empty
result. JSON retains `{ supported, entries }`: filtered product families and only their explicitly
associated local registrations. `--registered` means an associated registration exists; it does not
establish readiness. `orbit bench ls` remains the list of all local registrations, including custom
benchmarks outside the product library. Continue with the [onboarding guide](guides/benchmark-onboarding.md).

Web has separate **Refresh library** and **Refresh local setups** controls, with loading state,
retry and the last successful receipt time. A failed read keeps the loaded cards and your URL-backed
filters and comparison selection. In **Local setups**, **Recheck task lists** asks the daemon to
refresh registered adapters' task lists; refreshing the catalog alone does not prove the lists
were just checked. Task checks can invoke the adapter's native listing prerequisites.

A failed task refresh keeps the previous coverage and its original successful timestamp, with
the error visible beside those saved tasks. Repeated catalog reads retain the daemon's retry
backoff; an explicit recheck can retry sooner. Replacing a registration discards its old task list,
and late replies from the old setup cannot populate the replacement. Display-label changes retain
valid cached evidence. If execution settings change while calibration discovers its tasks, retry
calibration against the current setup.
Registration, task listing and calibration remain different facts. Leaving the page stops its HTTP
reads, not checks the daemon already accepted.

Calibration, policy checks, method results and Agent execution evidence refer to jobs whose saved
registration settings match the current setup. History from other settings and older jobs without
a saved setup remains available under **View evaluation history** and `orbit bench jobs`; Web and
the detailed CLI catalog show their separate counts. For adapters that declare their inputs,
`orbit bench info NAME --json` also reports `benchmarkContentDigest` when hashing succeeds.
The catalog matches this digest against the retained listing. A `benchmarkContentIssue` means the content
could not be pinned. Older or untracked setups may only have registration settings. Refresh the
listing and recalibrate after changing data, scoring code or execution conditions.

In Web cards, select up to four families and choose **Compare selected**. The `compare` URL
parameter keeps the selection when search, taxonomy or local setup filters change; hidden selected
families remain in the comparison. Each family has an independent protocol-profile selector.
The table compares protocol labels, scope, verification sources and local setup facts, without score
rankings. Use **Add your own benchmark** to generate a teaching template through the daemon;
creation does not register it or start evaluation. See the [onboarding guide](guides/benchmark-onboarding.md).

The public classification has **six independent dimensions**, each with controlled values;
these are not six mutually exclusive benchmark categories. The Web shows a card for each dimension.

| Dimension | Fields and value counts | Example values |
| --- | --- | --- |
| Domain | `domains` (12) | Software engineering, natural science, robotics, games |
| Task type | `taskTypes` (14) | Answering, implementation, repair, manipulation |
| Evaluation target | `targets` (14) | Reasoning, planning, tool use, control |
| Interface & modality | `modalities` (5), `interfaces` (6) | Image / text input; terminal / GUI / physical-control actions |
| Environment & interaction | `platforms` (6), `world` (2), `feedback` (3), `participants` (4) | Browser / simulation; controlled / live; step / realtime; teammate / opponent |
| Scoring | `scoringEvidence` (4), `scoringMethods` (5) | Artifact / final-state evidence; execution tests / model judges |

The full vocabulary and matching rules live in [the taxonomy guide](guides/benchmark-taxonomy.md).
A task or profile can have multiple values. Counts are discovery metadata, not evidence of calibration
or model capability; product families, local registrations and evaluated tasks remain separate counts.

The catalog includes 64 families, including the [source-backed taxonomy audit](tasks/20261116-benchmark-taxonomy-evidence.md),
native navigation, BEHAVIOR-1K, RobotAgentBench, RoboMME, and the [native adapter expansion](tasks/20261117-remaining-benchmarks-main-merge.md).
BiGym 2.0, CLIPort and LIBERO-Mem already had native adapters and sample checks; this audit adds their
missing product entries. Classification describes only the implemented route. Unknown values stay
unknown; separate input layouts and evaluation tracks keep separate profiles so joint filters cannot
combine unrelated conditions. Review videos are not policy video inputs, fixed histories are not live
users, and sampled calibration does not establish full-suite equivalence.

| Area | Benchmark families | Setup and scope |
| --- | --- | --- |
| Code generation and terminal work | HumanEval, SWE-bench, Terminal-Bench 2.1 and 4.1.1, FrontierSWE v2 | [SWE-bench adapter](../examples/bench-adapters/swebench/) · [HumanEval adapter](../examples/bench-adapters/humaneval/) · [Harbor support](tasks/20261010-harbor-verifier-modes.md) |
| Research and model development | ASI-Bench; LongDS-Bench; ResearchClawBench; PostTrainBench; Terminal-Bench Science; WANDR | [ASI conditions](tasks/20261009-asi-runner-timeouts.md) · [LongDS adapter](../examples/bench-adapters/longds/) · [ResearchClawBench adapter](../examples/bench-adapters/researchclawbench/) · [Adapter protocol](tasks/20261003-bench-adapter-protocol.md) |
| Tools, user interaction and games | BFCL; τ²-bench; TextArena; AutomationBench | [BFCL](tasks/20261105-sample-bfcl-multiturn.md) · [τ²-bench](tasks/20261105-sample-tau2.md) · [Game integration](tasks/20261105-samples-c1-c7.md) |
| Browser, desktop and mobile tasks | MiniWoB++; WebVoyager; Online-Mind2Web; Cua Bench; MobileWorld; OSWorld-V2 | [GUI guide](guides/gui-bench-web.md) · [CUA-Lite](../examples/bench-adapters/cua-lite/) · [Cua Bench](../examples/bench-adapters/cua-bench/) · [MobileWorld](../examples/bench-adapters/mobileworld/) · [OSWorld-V2](../examples/bench-adapters/osworld-v2/) |
| Scientific reasoning | Humanity's Last Exam | [Restricted with-tools adapter](../examples/bench-adapters/hle/) · original public split; HLE-Diamond and official-harness parity excluded |
| Visual reasoning | Chartography | [Native no-tools adapter](../examples/bench-adapters/chartography/) · released data calibration pending |
| Legal reasoning | LegalBench; LawBench | [LegalBench](../examples/bench-adapters/legalbench/) · [LawBench](../examples/bench-adapters/lawbench/) · complete native task sets; human grading and ChERRANT exclusions apply |
| Healthcare and financial QA | HealthBench; FinanceBench | [HealthBench](../examples/bench-adapters/healthbench/) · [FinanceBench](../examples/bench-adapters/financebench/) · private native rubrics or answer-bound human review |
| Conversational memory and tool utility | LongMemEval; AgentDojo; AppWorld | [LongMemEval](../examples/bench-adapters/longmemeval/) · [AgentDojo](../examples/bench-adapters/agentdojo/) · [AppWorld](../examples/bench-adapters/appworld/) · declared retrieval condition, clean utility and stateful API tasks only |
| Formal mathematics | miniF2F | [Original Lean 3 adapter](../examples/bench-adapters/minif2f/) · fixed theorem statements and independent kernel checking |
| Audio understanding | MMAU | [Audio test-mini adapter](../examples/bench-adapters/mmau/) · original WAVs and string matcher; external audio-capable method required |
| Embodied coding-agent tasks | Embodied First Exam; RLE-Bench; EmbodiedCLBench; EmbodiedLab; RobotAgentBench | [RobotAgentBench](../examples/bench-adapters/robotagentbench/) · [Harness adapters](tasks/20261110-embodied-harness-benchmarks.md) · [EFE integration](tasks/20261104-p3-browsergym-efe.md) · [Execution boundaries](design.md#710-policy-与原生具身评测) |
| Native embodied policies | [Families and task coverage](guides/embodied-compatibility.md#benchmark-接入范围) | [Quickstart](guides/embodied-quickstart.md) · [Verified policies](guides/embodied-compatibility.md#真实模型实测) · [Onboarding](guides/embodied-onboarding.md) |

The area column is a reading aid. The six-dimensional filters use the source catalog's explicit
profiles, and one profile must satisfy all selected fields. A shared adapter or format does not
make the contained benchmark families interchangeable: Harbor is a task format, while BrowserGym,
CUA-Lite and vla-eval are integration routes.

Each product entry carries a short validation note: which calibration or checks were run, on what
scope, with a link to the evidence. It records facts, not grades (design §7.7). It does not promise
local installation, every task being runnable, compatibility with every model, or results equal to
the official runner. Local registrations keep their own calibration and Agent/Policy evidence.

VLA models are evaluated **Policies**, not benchmark environments. Their concrete weights,
normalization and serving configuration belong to Policy definitions; an evaluation configuration selects one policy
and freezes it for evaluation. The [compatibility matrix](guides/embodied-compatibility.md) records
the supported suite/recipe combinations, including GR00T N1.7 for LIBERO/SimplerEnv and N1.5 for
RoboCasa365. The current Agents page does not yet provide a native Policy catalog; its historical
external-entrypoint list is a different view.

Each benchmark is described by three things only: its six-dimensional classification, how Orbit
integrates it (`harbor`, `manifest`, `sdk` or `native`, plus the concrete adapter), and its calibration
record. Older records may mention the retired C1–C7 categories; those fields are no longer part of the contracts.

[New native integrations](tasks/20261110-benchmark-gaps.md) · [Original-suite availability and protocol gaps](guides/benchmark-availability.md)
