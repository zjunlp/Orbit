# Preserve resource measurement evidence and coverage
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make resource sizing review distinguish finished attempts, valid per-resource measurements and independent failure evidence.

## Changes
- Persist optional RAM/GPU read counts beside CPU interval counts; preserve unknown legacy counts across restart and reject malformed memory reads.
- Aggregate each resource only with its own evidence, retain first RAM/GPU reads without a CPU interval, and retain OOM/timeout advice without samples.
- Show finished/sample and per-resource coverage in API/CLI/Web; add dated read recovery and narrow-screen layouts.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproduction | `149e25d` | passed | Corrected tests reproduce missing resource-specific counts and unobserved records counted as measured; CPU samples alone cannot classify RAM/GPU evidence |
| Related unit tests | working tree | passed | 113 tests including independent first reads, legacy records, malformed counters, service OOM and failure budgets |
| Chromium | final working tree | passed | Twelve explicit fixture flows; production advice, dated refresh recovery, independent first readings, mixed coverage, legacy responses and 320px light/dark layouts |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,078 tests (49 scripts + 1,629 Orbit + 400 Web), 54 conditional skips and production builds |
| Initial live harness | working tree | failed, corrected | Tutorial resource file still forced zero GPUs, so submission was correctly rejected without Runs; corrected fixture then checked cleanup too early. Retained the completed real Runs and waited for confirmed release |
| Actual Docker/GPU/API/Web | final working tree | passed | Isolated scripted tutorial GPU solve allocates 16 MiB with the CUDA driver, then CPU verification; two real Runs succeeded and containers were removed, zero active leases. RAM/GPU counts and CPU intervals persist through restart; typed client, CLI and built Web agree; mobile screenshot reviewed |
| Native benchmark / model validation | working tree | not_run | Synthetic tutorial and bounded CUDA allocation only |

## Next / open issues
Coverage indicates a usable reading, not continuous observation, per-role measurements or a guaranteed peak bound; suggestions still require review.
