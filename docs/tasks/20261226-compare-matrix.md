# Keep the same evaluation pair while reviewing long comparisons
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the direction of a comparison when another evaluation has the same name and
let reviewers reach any task without rendering every score link.

## Changes
- Save the Job ID and method for both sides in the URL. Resolve old display keys,
  retain the selected pair on removal and ask before replacing missing or identical setups.
- Share the 50-row pager with Runs and Trials. Search task IDs and apply the change
  filter before paging. Means, paired differences and charts use the full comparison.
- On refresh, send the last successful ETag for the same ordered Job IDs. A 304 updates
  the timestamp and reuses the mounted page's results. Label retained data after an error.
  Older daemons can keep returning the full comparison.
- Use a daemon instance ID, ordered Job IDs and SQLite changes for the validator.
  A match skips aggregation without keeping a second copy on the server.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic Jobs | before fix | failed | Removing an unrelated same-name Job reversed the selected difference from −100 to +100 points and hid the regression. |
| Evaluation comparison and Runs workspace | working tree | passed | Isolated Vite and Chromium, synthetic HTTP with Orbit aggregation. Covered history, same-name selections, missing methods, filtered pages, deep links and 320 px layouts. |
| Four Jobs × 2,001 tasks | working tree | passed | Task links fell from 8,004 to 200. In one local development run, restoring all rows from one match took 180 ms vs 1,565 ms. |
| Conditional refresh in Chromium | working tree | passed | Synthetic HTTP. An unchanged poll transferred zero body bytes after 627,483 bytes initially. Simulated visibility restoration read a changed score. A 503 followed by 304 recovered the displayed comparison. |
| Web checks | working tree | passed | Biome, typecheck, comparison and Runs tests, plus API and polling cases for validators, changed selection and errors. |
| Service and API | working tree | passed | 182 checks in six suites including reordered IDs, restart, rescoring, updated Run usage, folder moves, external SQLite commits and deletion. |
| Production Web and local daemon | working tree | passed | 8,004 synthetic Trials. Seven reads over loopback had median times of 223 ms for a full response (597,073 bytes) and 2.8 ms for an unchanged read (zero body bytes). Chromium received 200, 304, 200, 304 across a folder move and kept page 41 at 320 px. |

## Next / open issues
Any database write can cause a full read, including an unrelated update. Timing samples
use synthetic data on one machine. No model was run.
