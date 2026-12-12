# Comparable policy revisions and shared batch recovery

branch: feat/embodied · status: completed · updated: 2026-12-12

## Goal

Keep model comparisons tied to comparable episodes and prevent cancellation or rescore from creating results for unfinished work.

## Changes

- Configuration history and Compare share sample, effective budget and batch checks. History uses the same checks for live trials and saved report entries.
- A comparison opened from history requests one method per job. The Web and CLI can still compare all configurations.
- Cancellation before manifest publication interrupts the current episode. Sealed results remain verifiable.
- Rescore checks the final batch receipt before updating history. A matching unstarted episode without a manifest is skipped.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | Working tree | passed | Node 24, Python 3.11 with NumPy, six Vitest workers. 1,744 passed, 46 skipped. Checks and build passed. |
| Chromium | Working tree | passed | Synthetic API. A two-method regression remained visible despite an invalid third method. Expanding to all methods restored the full intersection. |
| CLI and HTTP comparison | Working tree | passed | Isolated SQLite store and local HTTP server with a native sample plan and synthetic scores. Checked live and saved history, same and different initial states, repeated method selection and full comparison. |
| Python SDK | Working tree | passed | Synthetic endpoints with real SIGTERM. Full Python 3.11 suite passed 213 checks with the optional RoboDojo source check skipped. Python 3.8 batch, core and RoboLab suites passed 65 with one skip for missing h5py. |
| GPU simulation | Working tree | not_run | Tests cover local aggregation, cancellation and rescore with synthetic episodes. |

## Next / open issues

Refresh affected native benchmark registrations when deploying the SDK. Existing reports and episode evidence remain unchanged.
