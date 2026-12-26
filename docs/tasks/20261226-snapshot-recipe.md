# Build from the selected Git snapshot
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep local and worker builds tied to the version of the code submitted for evaluation.

## Changes
Record the main recipe's resolved repository-relative path on the code snapshot. Keep
the source setting for reuse and inspection. Check the retained copy before a build or
transfer. A missing copy fails explicitly. A recipe excluded by Git or pointing outside
the checkout from a path inside it fails preflight and submission. Explicit external
contexts and non-snapshot projects keep their existing behavior.
For older records, resolve captured links in repository coordinates. An independent
directory containing a linked project child stays external even when both trees contain
a Dockerfile at the same relative path.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Snapshot and dispatch | working tree | passed | Eight suites, 150 tests including project links, nested aliases, gitlinks, missing files and external contexts. Local Git, SQLite and loopback fixtures. |
| Path matrix | working tree | passed | 54 synthetic cases. Local and simulated worker selections agreed for new submissions. Rechecked historical records without a recipe field. |
| Real CPU Docker | working tree | passed | Four opt-in tests including an edit while queued, an identical second submission and an equal-length content change. |

## Next / open issues
Old records cannot recover ignored link contents or the previous target of a separate
alias that disappeared or changed. Resubmit those projects to pin the intended recipe.
