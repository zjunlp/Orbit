# Recover frozen sample-plan imports safely
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make the selected plan clear and prevent cleared, failed or obsolete file reads from reusing an earlier plan.

## Changes
- Clear plan state on empty file selection and expose Remove sample plan for copied, loaded and pending plans.
- Show the current filename, sample/task counts, expandable digest and inline read errors; reset the input for same-file retry.
- Ignore stale reads after replacement, removal, environment changes and unmount; require a loaded plan before continuing.
- Keep the existing parser and daemon's full validation; no small calibration-only size limit is imposed on full evaluation plans.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reproduction | `8a71832` + browser regression | passed | Clearing a file leaves the old plan available and Continue enabled |
| Browser regression | working tree | passed | Six Chromium flows with explicit HTTP fixtures and controlled file reads: clear, replace, remove, retry, environment switch and copied-plan recovery; native file chooser, keyboard focus, 320px light/dark layouts with expanded digest |
| `pnpm verify` | working tree | passed | Format, lint, types, boundaries, 2,102 tests (54 conditional skips), build; initial test-fixture tuple type error corrected before final pass |
| Native simulator/model execution | working tree | not_run | UI-only file import/review change; browser API replies are explicit fixtures, not real benchmark integration evidence |

## Next / open issues
Full semantic and digest validation remains server-owned on submission. File review does not imply the simulator or model has been checked.
