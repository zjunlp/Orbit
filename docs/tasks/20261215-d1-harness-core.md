# D1.1–D1.4 · Reusable Harnesses and framework evaluation
branch: codex/d1-harness-core · status: completed · updated: 2026-12-15

## Goal
Close the [audit findings](20261215-d1-harness-audit.md) on effective configuration, concrete compatibility and H₀/H₁ reuse. Preserve the existing planning, Trial and Run lifecycles.

## Changes
- Carry effective options into Agent commands, environments, dependencies and session resumes. Refresh host resolution on re-registration and protect all built-in names.
- Share admission between check and submission. Distinguish task coverage from an exact request and from real execution. Text-only source candidates require a matching adapter declaration.
- Keep per-task prompt edits out of source snapshots. Check the original question twice, match prompts per task on retry or comparison, group history by exact identity and support exact parent references.
- [Framework interface](../guides/rsi-evaluation.md#shared-interface-for-any-framework) for synchronous and asynchronous evaluation, adopted samples and portable exact Harnesses. HarnessGrad maps repetitions and feedback. FlashRSI maps ordered tasks, snapshots and callbacks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | D1 branch | passed | Format, lint, types, boundaries, build and tests. Orbit 1,492 passed / 46 conditional skips, Web 300 passed, scripts 8 passed |
| SDK, plugin and package checks | D1 branch | passed | Python SDK 40, HarnessGrad 19 and FlashRSI 14 tests with explicit doubles. Built and imported the evaluation SDK wheel offline. Embodied SDK 210 passed, 1 official checkout check skipped |
| Launch, admission and history | D1 branch | passed | Offline CLI fixtures, explicit doubles and real local file checks. Includes changed command under one legacy revision and stale pins |
| Web | D1 branch | passed | Chromium with synthetic HTTP responses for the new preflight action |
| Docker installation | D1 branch | passed | Bundle installation and command user suites, 3 tests. Native Codex version check only, dummy profiles and no network. A separate custom Node CLI in a Python image reported the expected model override, effort and environment |
| Relocation and scoring | D1 branch | passed | Isolated daemon and real CPU Docker. Moved source, runtime dependency and CLI bundle. Pinned replays retained identity and changed dependency was rejected. Changed question affected the answer and left the original grader in charge |
| Cross-framework control | D1 branch | passed | HarnessGrad provider and validator, repeated trials, saved CLI bundle, original directory moved, FlashRSI provider callback on the same exact pin. Synthetic adapter checks installed files and Codex version. Six Runs cleaned and leases released |
| Framework source loops | D1 branch | passed | `scripts/rsi_evaluation_e2e.py`, local provider-hook checkouts HarnessGrad e2bcc7c and FlashRSI 9f0faa1. Synthetic calibration, scorer authority, conflict, cancellation, one improvement, held-out evaluation and frozen OPRO replay. 21 Runs with cleanup and no outstanding leases. The same FlashRSI version had one source digest on different task sets |
| Live model, GPU, multi-node and large suite | — | not_run | Offline controls only. No paid calls or production daemon changes |

## Next / open issues
D1.5 covers official Harbor task tools and source isolation. D2 calibrates real workspace benchmarks. Framework checkpoints and report-scoped evidence queries remain in D5 and D4.
