# Fresh resource admission after asynchronous checks
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Use current known capacity, startup counts and worker state when admitting queued experiments after asynchronous eligibility checks.

## Changes
- Refresh through the existing shared resource cache around eligibility checks; recheck host protection and current startup counts before leasing.
- Read current worker reports and retained mirror leases after awaits rather than keeping a pass-wide snapshot. Keep the no-await interval between the authoritative queued-Run read and its admission decision.
- Preserve probe coalescing and the two-second measurement cache; expired measurements refresh after slow checks. Existing leases, queue protection and explanations remain authoritative.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Admission reproduction | cbe34ed + tests | failed (expected) | Eight cases reproduced stale local GPU/CPU/RAM/disk admission, stale offline/constrained/removed worker placement, and delayed reuse of released startup slots. Real scheduler/SQLite with explicit telemetry/launch doubles. |
| Targeted resource checks | working tree | passed | 81 tests across scheduler fairness, allocation, sharing and memory scheduling. Added coverage includes returned capacity, current remote mirrors, cancellation, expired cache and one probe for a fast queue. Telemetry/launch are explicit doubles. |
| Isolated daemon doctor | working tree | passed | Required runtime, Docker and GPU prerequisites available; existing disk-capacity warnings remain non-failing. |
| Real Docker/GPU queue | working tree | passed | Opt-in queue-capacity test: two idle holders, larger protected request, later smaller request, daemon restart, ordering, confirmed cleanup and empty ledger. No CUDA allocations or kernels in this case. |
| Real shared CUDA contexts | working tree | passed | Selected opt-in GPU-memory test: two containers each allocate 16 MiB under 2 GiB reservations on the same occupied card, remain concurrent, recover after daemon restart, record peaks and release leases after confirmed cleanup. No model or kernels. |
| Full `pnpm verify` | working tree | passed | Format, lint, types, boundaries, 1943 tests passed / 53 conditional skips, Web and CLI builds. |
| Browser / real remote machines | working tree | not_run | No Web source changes; worker races use explicit test doubles, not physical multi-node evidence. |

## Next / open issues
Measurement freshness remains bounded by the existing cache and worker heartbeats; external allocations can change after a report. Real checks cover bounded development fixtures, not workload-scale throughput or physical multi-node scheduling.
