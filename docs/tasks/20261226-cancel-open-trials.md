# Limit cancellation work to pending trials and active Runs
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep ordinary cancellation responsive after many completed trials without dropping old verifier attempts or stopping policy-owned work.

## Changes
Read unfinished trials through the existing index. Resolve unlinked live Runs from their group and job labels and the durable trial to Run links. Preserve full policy inspection where ownership depends on trial history.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Lifecycle suites | working tree | passed | 313 tests including cancellation, policy handling, restart and attempt history. |
| SQLite comparison | working tree | passed | 320 synthetic cases matched prior pending and stop order. Databases upgraded from schema 3, 4, 6 and 7 retained the expected attempt links. |
| Local scale fixture | working tree | passed | With 30,000 finished trials and one pending, ordinary planning decoded one trial. Median time to yield fell from 407 to 26 ms across five runs including report publication. |

## Next / open issues
Publishing a report still reads completed evidence. Local timings do not establish peak memory or production throughput.
