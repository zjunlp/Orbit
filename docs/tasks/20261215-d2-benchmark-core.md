# D2.1–D2.5 · Benchmark selection, preparation and reproducible evaluation
branch: codex/d2-benchmark-core · status: completed · updated: 2026-12-15

## Goal
Deliver the [first D2 implementation](../benchmark-design.md) on the four existing layers. Let callers choose a compatible path, review requirements and reuse the same benchmark version from the CLI and RSI.

## Changes
- **D2.1** Share registration links between catalog and preparation. Static discovery, stable path IDs and route-specific suites distinguish BrowserGym / CUA-Lite and native LIBERO / vla-eval. The CUA CLI allowlist drives both discovery and execution.
- **D2.2** Track [declared input content](../guides/rsi-evaluation.md#benchmark-content) separately from registration settings. Pin shared and selected inputs through launch and scoring. Separate evidence and comparisons by content, including ordinary seed jobs. Preserve legacy jobs. Expose version and verification in framework feedback.
- **D2.3** Add [read-only preparation previews](../guides/benchmark-resources.md), node Harbor interpreter reuse, resolved Git revisions, path-specific imports and SWE-bench image-map diagnostics. A plan cannot establish image availability.
- **D2.4** Add the opt-in [HumanEval text candidate](../../examples/bench-adapters/humaneval/README.md) with independent scoring. Keep GUI actions and policy interfaces native.
- **D2.5** Move four recipes beside their family definitions. Add [local inspection](../guides/benchmark-onboarding.md) for external Harbor, manifest and Python adapter roots. Ambiguous or incomplete scans do not produce a draft.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| pnpm verify | D2 | passed | Scripts 8, Orbit 1,510 passed / 49 skipped, Web 302. Includes stale pins, batch members, comparisons, SDK and all 65 route previews. |
| Distribution | D2 | passed | npm smoke, Python build, strict Twine check, pip and uv smoke. Refilled missing locked dependencies before offline packaging. |
| Adapter and framework tests | D2 | passed | Embodied SDK 211 incl. 1 skipped. HumanEval, SWE, BrowserGym, CUA-Lite and vla-eval 150 incl. 9 skipped. HarnessGrad 20, FlashRSI 14 with explicit doubles in isolated environments. Chromium preparation UI used fixture HTTP. |
| Preparation | D2 | passed | HumanEval cold download and cache reuse (164 tasks), Science local Git reuse twice (70), Verified definition import twice (500). Ten image-only recipes exercised missing and supplied fields with placeholder IDs, without launching images. |
| Workspace controls | D2 | passed | Isolated real Docker. One offline scripted Harness, two CLI and two HarnessGrad cells across official Harbor 0.27.0 Science and native Verified, same exact identity, separate verification, revision-bound ATIF export. Oracle and empty controls on one Science task and two Verified tasks in one repository with the documented CA overlay. Saved H₁ replayed from the CLI on a held-out Verified task after moving original inputs. |
| Text control | D2 | passed | Real HumanEval data and CPU containers, one oracle/empty pair and two offline FlashRSI source candidate tasks. Checked accepted and rejected answers, score units, callback order and cleanup. |
| BrowserGym | D2 | passed | Real MiniWoB and Chromium with scripted actions. The Docker suite initially asserted the removed browser kind. Replaced it with route, GUI and action-budget checks. Three Docker and four service-bridge tests passed, including cancellation and cleanup. |
| External onboarding | D2 | passed | SDK catalog and preview through the CLI. Draft then add-file --check on an external Science checkout (70 tasks) and two external tutorial fixtures (adapter, manifest). Zero registrations or Runs created. |
| Extended matrix | D2 | not_run | No paid model or GPU policy. No full-suite grading, independent upstream scoring rerun or scale test. Workspaces used available pinned instances. |

## Next / open issues
- Repeat [independent comparisons](../benchmark-design.md) on a second SWE repository and additional Science tasks before expanding. Scripted candidates check execution and evidence. Learning effectiveness needs a separate study.
- Extend declared input coverage as adapters are calibrated. Existing source pins and inspection do not prove equivalent external environments. Test image availability, the CUA-Lite GUI path and LIBERO policy rollouts separately.
