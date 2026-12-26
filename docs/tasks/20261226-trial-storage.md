# Keep accepted Trials recoverable through storage failures
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Avoid an incorrect verdict or an abandoned Trial when the database or data disk becomes unavailable.

## Changes

- Recognize SQLite storage codes and filesystem capacity errors during registration and Trial
  transitions. Retry from committed state using the existing timer, including missed Run changes.
- Append numeric metrics after saving the verdict. A failed transition leaves no score line.
- For live Runs of an active Job, check the state column without decoding the sample plan.
  Terminal changes load linked Trial IDs. Policy budget checks still coalesce notifications.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite capacity | before fix | failed | A failed solve or verify insert could produce an invalid verdict. A rolled-back result could leave a score in metrics. |
| SQLite capacity | working tree | passed | A real SQLite page limit interrupted solve, verify and result writes. Clearing it produced exactly the expected Runs, one report and one score line. Adapter and execution were fixtures. |
| Notifications | working tree | passed | A simulated extended SQLite busy code on the first lookup recovered without another event. 200 live updates went from 204 full Job reads to zero. |
| Evaluation regression | working tree | passed | 318 tests across 14 suites including policy checks, atomic linkage and reporting. |

## Next / open issues

The tests constrained a private database, leaving host disk capacity unchanged. Run metrics
remain a supplemental copy of the stored verdict.
