# Schedule window analysis and timing coverage
branch: feat/schedule-timing · status: completed · updated: 2026-12-20

## Goal
Distinguish recorded queue decisions, startup, tool work, retries and model waits in a time window.

## Changes
- Extend [Schedule](../guides/schedule-trace.md) to v3 with optional queue intervals, Harbor phases,
  unfinished calls, retry backoff, tool outcomes and request-correlated inference measurements.
- Read a bounded SQLite snapshot in a worker. Support time selection and compressed files.
- Add whole-Run filters, interval unions, overlap, coverage and per-endpoint summaries in Web.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Trace, stage, contract and Web tests | working tree | passed | 43 focused tests |
| Python collector, workspace, gateway and Harbor tests | working tree | passed | 34 tests, local dependencies and explicit fixtures |
| Packaged agents | working tree | passed | Loop and MiniAgent, simulated model and load, HTTP 503, retry and shell exit 7 |
| Export and browser stress | working tree | passed | Synthetic 4,972 Runs, matching worker and inline output. Separate gzip browser fixture with 318,208 calls. |
| Compiled daemon, worker, CLI and Web | working tree | passed | Two isolated jobs with a fake ASI runner. API, time selection, gzip and downloaded Runs agree. |
| Browser and documentation | working tree | passed | Chromium desktop and mobile widths, v1–v3 examples, navigation, filters, local file handling and documentation links |
| `pnpm verify` | working tree on 8bfba729 | passed | 2,085 passed and 59 skipped with five test workers. An initial preparation timeout passed alone and in the full suite. |
| Live inference and benchmark containers | working tree | not_run | Kept existing deployments and evaluations isolated. |

## Next / open issues
Recheck solver coverage and endpoint labels on a fresh deployment. Request TTFT and TPOT require upstream observations.
