# Recover report publication and calibration after storage failures
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep automatic publication and policy deadlines working after temporary SQLite errors. Preserve published revisions and the single automatic rescore.

## Changes
- Delay automatic retries for each failing Job from 2 to 30 seconds. A failed page read retries at its cursor. Each continuous failure logs once. Other Jobs and pending cleanup keep their usual cadence.
- Route deferred report and Run notifications through one calibration check per Job. Retry failed reads and writes from stored state after 1 to 15 seconds. Explicit rescore refusals remain final.
- Keep the rescore marker, skipped-Trial note and Trial changes in one transaction. Disarm a settled policy budget after commit. A failed expiry retries against the current Job.
- Stop cancels scheduled callbacks. Restart uses the existing report and calibration fields. No schema change.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Five initial regressions | before changes | failed | One failure logged six times in ten simulated seconds. A deferred write threw, a rejected marker write became a final refusal, and two expired budgets remained unhandled after write failure or rollback. |
| Six report, calibration and consolidation suites | working tree | passed | 128 tests including eight new cases. Temporary SQLite databases with triggers and read-only mode, simulated clocks, local HTTP, explicit synthetic adapter, Run and rescore replies. Covered immutable report bytes, continuation after a failed page, stop and restart. |
| Orbit typecheck and focused Biome | working tree | passed | Checked the six changed source and test files. |
| Live model and remote worker | working tree | not_run | The tests exercise local lifecycle and storage handling. |

## Next / open issues
Persistent storage failures still require operator repair. A policy deadline cannot be recorded while the database rejects writes.
