# Reduce validation work when accounting for active leases
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep frequent admission updates inexpensive when many jobs are running.

## Changes
Decode the existing Run document and validate the fields used for Docker, inference and static chain accounting. Keep the existing eligibility functions, defaults and order of leases. The lookup skips the remote synchronization join. No wire fields, persistent state or dispatch rules changed.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite and synthetic telemetry | before and after | passed | At 512 active leases the median admission time across 41 measurements fell from 17.8 to 6.8 ms. With 16 KB command arguments it fell from 34.3 to 21.9 ms. |
| Admission parity | before and after | passed | 273 synthetic snapshots matched across FIFO, adaptive and static share policies. Legacy defaults, Compose, remote origin, verifier eligibility and unreleased leases were covered. |
| Scheduler, storage and evaluation suites | working tree | passed | 390 tests passed. |
| CPU tutorial | working tree | passed | The installed tutorial adapter completed a Docker solve and verification with confirmed cleanup. |

## Next / open issues
The lookup still parses the stored JSON document. Real GPU and remote dispatch are outside this validation.
