# Keep evaluation staging available during rescore
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Avoid unused directories while keeping open Trials recoverable across daemon restarts.

## Changes
- Require a usable Job directory before committing a rescore. A rejected request keeps the previous verdict.
- After the last Trial commits, use non-recursive removal only for an unchanged, empty Job directory reserved by this daemon.
- Create Docker phase state only when a phase needs it. Keep durable collection markers for in-container verification.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CPU Docker restart | before | failed | A completed Job without staging could reopen. Restart during the accepted rescore failed until the empty directory was restored. |
| CPU Docker restart | working tree | passed | A local fixture finished without an empty Job directory or unused phase state. Rescore recreated staging. Restart during verification preserved revision 1, published revision 2 and completed cleanup of all three Runs. |
| Storage and evaluation | working tree | passed | 234 tests including a native fixture, remote submission doubles, cancellation, frozen files, replacement directories and redirected staging. |
| CPU Docker phases | working tree | passed | 26 checks covering ordinary collection, cancellation, checkpoints, permissions and recovery of durable phases. |

## Next / open issues
Empty directories inherited after a daemon restart are intentionally left in place.
