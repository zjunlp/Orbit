# Look up evidence owners without decoding every Trial
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce time and memory spent checking whether the selected Trials cover all owners of a shared Run.

## Changes
Read distinct owner IDs from existing Trials. Reuse the statement within a Store and retain the shared and out-of-scope flags within one evidence page. Load full Trial records when the export actually needs their outcomes.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite and simulated artifact listings | before and after | passed | Querying artifacts and agent evidence for 1,024 synthetic Trials took 138 ms and 69 ms with individual Runs, 178 ms and 21 ms with 64 Trials per Run. Results and listing counts matched. |
| Ownership and scope | working tree | passed | Compared full and partial selections, earlier attempts, duplicate phases and stale links. Checked that rollback restores ownership and that closing the database clears the statement. |

## Next / open issues
These measurements exclude remote file transfer. An isolated lookup of a 64-owner Run took about 72 microseconds compared with 66 for the previous ID query.
