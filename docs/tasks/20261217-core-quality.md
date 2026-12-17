# Evaluation and scheduling review
branch: codex/core-quality · status: completed · updated: 2026-12-17

## Goal

Keep evaluations reproducible and large queues responsive through the existing Agent, Benchmark, Run and evidence interfaces.

## Changes

- [Integration audit](20261217-integration-audit.csv) covers 63 families and 65 paths. Each row identifies its execution route, methods, source, fixture and limits. PostTrainBench training now requires `external,entrypoint=my_pt_agent`. Old `native=empty` submissions now run the empty control. Historical verification reads the saved collection path. RLE translates input keys along with task IDs.
- Agent launches keep the registered transcript reader. Auth tests use the registered command. Template syntax in task text survives unchanged. Generic JSONL has no implicit parser.
- Export reads the dataset associations captured at submission. Replay checks registration and resource settings, available input digests and, in strict mode, every evaluated identity. A host release selector resolves to executable content. A digest recorded with the older explicit-version definition may need a fresh baseline.
- Environment replay JSON is checked against its scoring-time digest. Pagination reuses immutable selections, with live checks on each page. For 10,000 synthetic rows at 100 per page, task field reads fell from 1,010,000 to 20,000.
- Startup, Docker and resource checks share admission logic. A blocked queue can reuse a rejection snapshot. Live admission still decides every new lease. Historical decisions keep their original policy names.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Catalog and adapter review | 4e5ccb71 | passed | 31 native, 27 policy, 4 Harbor, 3 bridges. Registry and inventory matched. 11 general CLI routes tested against four implementations plus admitted controls. Fixtures and official Harbor Python objects, no full workloads |
| pnpm verify | 4e5ccb71 | passed | Orbit 1,624 passed and 51 skipped, Web 312, scripts 10. Includes the 10,000-row SQLite evidence regression |
| CPU Docker | 4e5ccb71 | passed | 10 tests covering startup, request recovery, checkpoints and bundle installation. A separate offline custom CLI also passed auth command and ATIF rebuild after deregistration |
| Replay and SDK | 4e5ccb71 | passed | Real host Codex and Claude Code version and identity checks without inference. FlashRSI 26 tests with framework dependencies and evaluation doubles |
| Framework integration | 4e5ccb71 | passed | HarnessGrad e82ebf6 recovery, improvement and held-out evaluation. FlashRSI 9f0faa1 OPRO and frozen held-out evaluation. Offline synthetic tasks on CPU Docker. 20 successes, one deliberate cancellation, 21 cleanups and released leases, no pending work |
| Embodied SDK | 4e5ccb71 | passed | 211 tests including upstream RoboDojo metadata, no simulator |
| Queue sizing | 4e5ccb71 | passed | In-memory SQLite, simulated probes and launches. With 20 lease holders and 1,000 waiting, steady blocked passes took 30–50 ms vs 3.4–4.1 s. At 10,000 waiting they took 283–349 ms. First writes took 2.46–2.81 s |
| Distribution | 4e5ccb71 | passed | npm package smoke, Python wheel and sdist, twine, pip and uv smoke |
| Full benchmark runs | 4e5ccb71 | not_run | No GPU, model inference, licensed data, simulator or multi-node workloads in this review |

## Next / open issues

Measure wall time on real mixed queues before using the synthetic timings for capacity planning. The environment digest covers JSON only. Historical reports without a digest are marked unpinned.
