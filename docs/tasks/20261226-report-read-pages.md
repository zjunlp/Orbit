# Read short report Run documents in batches
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce synchronous database lookups during publication without trusting stale evidence.

## Changes
Group current solve and verifier IDs for up to 64 trials at a time. Load small records together and validate on demand in report order. Oversized records and earlier attempts use the single-record path.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Report and lifecycle suites | working tree | passed | 96 tests including missing Runs, shared costs, deferred cleanup and stable revision bytes. |
| Ordered differential | working tree | passed | 128 synthetic cases matched output bytes and Run read order with a fixed creation time. |
| Local SQLite publication | working tree | passed | 30,000 trials needed 469 batch reads. Median publication over seven paired samples fell from 1,339 to 1,080 ms. |

## Next / open issues
Peak memory varied with garbage collection. No reduction in peak memory is established.
