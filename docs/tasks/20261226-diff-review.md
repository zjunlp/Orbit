# Review large Run code snapshots
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Read changed files and original line numbers on desktop and mobile, including when
the saved patch is missing or incomplete.

## Changes
- Skip reads without a snapshot. Abort on navigation, isolate Run results and allow retry.
  A failed read, a missing patch for a dirty snapshot or an incomplete capture cannot
  establish a clean working tree.
- Decode Git's quoted UTF-8 paths for file links. Show small patches together. Larger
  patches open one file at a time, with 50 searchable files and 200 diff rows per page.
- Index offsets and pair whole replacement blocks before paging. Preserve hunk headers
  and line numbers. Flag truncation and preview lines longer than 4,096 characters
  with a pointer to `runs/<id>/code.diff` in the daemon’s data directory.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Baseline Chromium | before fix | failed | A 503, dirty empty patch and legacy incomplete marker all showed a clean tree. At 320 px the file preview was 12 px wide. |
| Isolated Vite and Chromium | working tree | passed | With 20,000 synthetic added lines the page dropped from 100,326 to 1,328 elements. Time from API interception to the first file fell from 2.48 s to 0.14 s in this sample. With 1,201 files the page dropped from 39,931 to 628 elements. |
| Code diff and storage browser suites | working tree | passed | Near 5 MiB the last of 1,747,560 short lines was reachable. The preview spanned 304 px at 320 px. Covered cancellation, retry, keyboard selection, a quoted Chinese path, mode switching and unavailable browser storage. |
| Focused checks | working tree | passed | Biome, Web typecheck, 49 tests across four suites and an independent check of 2,656 generated pages against expected rows. |
| Production Web and local daemon | working tree | passed | Real Git snapshots with a linked project and a quoted Chinese filename. A CPU container and a process Run both reached the last line on page 21 in Chromium, including split mode at 320 px. |

## Next / open issues
The browser still reads the daemon's bounded patch and indexes its lines in memory.
Timings vary by machine. The performance comparisons used synthetic responses.
