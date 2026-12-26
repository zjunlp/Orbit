# Retry local adapter preparation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Recover an unsubmitted RLE-Bench solve and avoid retaining a complete HarnessGrad
candidate for every rejected local request.

## Changes
- RLE-Bench prepares the pinned task privately before publishing it. Retries check
  the previous tree against the source and pinned image configuration, including
  file contents, names, modes and link checks. A mismatch leaves the tree intact.
- HarnessGrad validates the selection and configuration before copying source.
  Source and editable bundle setup share ownership checks for rollback. Once
  evaluation is handed to the client, retain the input for recovery.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| RLE-Bench replay | Before fix | failed | An existing pinned directory turned a deferred solve into a skipped, invalid Trial. |
| Same replay | Working tree | passed | Real SQLite page limit, TrialMachine and Python staging. Adapter transport, Run submission and outcome recording used doubles. Lifting the limit allowed one submission. |
| Four unsupported task requests | Before fix | failed | Four copies of a 256 KiB fixture remained without a submission or ticket. |
| Same requests and four short writes | Working tree | passed | No retained snapshots. A child process used a 128-byte file limit. After lifting it, one evaluation reached the client double. |
| Python 3.11 offline suites | Working tree | passed | 21 RLE-Bench and 48 HarnessGrad tests, including replaced paths, input changes and uncertain submission recovery. |
| Python 3.10 compatibility probe | Working tree | failed | The isolated interpreter lacked the optional tomli backport. HarnessGrad passed. RLE-Bench was verified on Python 3.11. |
| Live Harbor and model workloads | Working tree | not_run | Local fixtures and explicit doubles only. |

## Next / open issues
Unexpected termination can interrupt rollback. Changed private paths are left for
inspection. Recovery never sweeps earlier snapshots.
