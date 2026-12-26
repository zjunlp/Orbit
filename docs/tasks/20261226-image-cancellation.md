# Keep image inspection failures separate from cancellation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid starting an image pull when Docker inspection times out. Keep cancellation authoritative during preparation.

## Changes
Check cancellation when image preparation settles, including failures. A timed-out image lookup cannot establish that an image is missing.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Run preparation | working tree | passed | Seven cases with SQLite and a fake Docker CLI, including interrupted inspection. Three failed before the fix. |
| Executor checks | working tree | passed | Type checking and 86 focused tests. |

## Next / open issues
A real Docker inspection timeout was observed before the change. The failure and cancellation checks use a fake CLI.
