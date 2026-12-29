# Upgrade open Jobs that never created staging
branch: fix/orbit-review-regressions · status: completed · updated: 2026-12-29

## Goal
Open legacy evaluations with no staged inputs while preserving checks for lost data.

## Changes
During v2–v16 preflight, verify the original tree, Run history, linked Runs and absence of
frozen tasks or staging references before reserving an empty Job directory. The final
migration check and later starts require the directory to exist.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Cross-version restart | v0.3.0 and 975918ac to working tree | passed | Real SQLite and daemon with a fixture adapter and fixed resource probe. Queued Run and Trial states survived two starts. The v16 backups and v20 databases passed integrity checks. |
| Upgrade controls | v0.3.0 to working tree | passed | A staged queued Job and a cancelled Job without staging also reopened twice. |
| Storage daemon tests | working tree | passed | Covered the first Run, unavailable storage, missing inputs, links, rollback on directory loss and strict checks after migration. |
| Package smoke | working tree | passed | Offline npm install and CPU Docker tutorial including rescore, restart, cleanup and evidence. |
| `pnpm verify` | working tree | passed | Isolated source copy with local dependencies. 3,478 tests passed and 75 optional tests skipped. |

## Next / open issues
Before the first Run, only the old flat layout identifies the original data disk. An
unidentified external disk or evidence of missing inputs still requires operator review.
