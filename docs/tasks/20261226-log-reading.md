# Reading long Run logs while new output arrives
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Show recent output promptly, keep a paused reader on the same retained line and limit the cost of searching dense output.

## Changes
- Key the virtual list by source line number. Anchor paused views across eviction and discard measured heights for removed lines.
- Request the last 64 KiB on ordinary entry. If earlier text exists, identify the preview and defer numbering until scrolling to the top, loading earlier lines, searching or finding errors. Direct line and error links retain the existing 48 MiB window.
- Keep the displayed output while reading earlier chunks. Resume at a failed cursor, switch to the numbered window when caught up, then consume new output. Replacements invalidate the pending history and old line links.
- Highlight the first 32 matches per visible line. Keep all retained text searchable and show the limit on affected lines. Reuse unchanged line content and ignore unchanged log polls.
- Exercise hidden-tab reconnects, late replies after switching Runs and completion during a slow read.
- Anchor the active match to its source line when older matches expire. Keep the log readable
  on short screens and replace a manual placement prompt when cancellation begins.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium with simulated HTTP | before changes | failed | After appending 100 lines to a 52 MiB fixture, the paused viewport jumped from line 48,866 to 48,966. Searching for a character repeated 512 times on each of 88 rendered lines created 45,056 marks and added 25,432 KiB of JS heap after garbage collection. |
| Same production fixture | working tree | passed | The first visible line and pixel offset held. Search created 2,816 marks and added 1,110 KiB. A single search update took 208 ms versus 1,623 ms in the baseline run. Timings are illustrative. |
| Chromium, production build, 52 MiB temporary file via native `readLog` over loopback, simulated Run and events | working tree | passed | Opening a running log reached its last line in 410 ms with one 64,740-byte JSON body, down from 2,822 ms and 48 bodies totaling 50,387,684 bytes. A finished log took 330 ms and one 64,739-byte body. Searching then read 48 chunks and located row 49,160 in both cases. Timings are illustrative. |
| Chromium log-memory, log-recovery, remote-records and artifacts | working tree | passed | 31 checks against isolated production builds with simulated HTTP and stream events, including 320 px, delayed search, retry and deep links. JS heap usage after garbage collection was 4.4 to 4.9 MiB at three checkpoints over a 72 MiB stream. Artifact traversal used temporary files. A loopback server handled the download. |
| Web typecheck, Biome, isolated build and Vitest | working tree | passed | 73 tests in five suites. |
| Live append and narrow layouts | working tree | passed | 23 Chromium checks with simulated HTTP and 53 unit tests. With 100,000 lines, the next search selected line 2,000 after an earlier match expired. The log area at 320 × 568 grew from 0 to 200 pixels. |
| Live remote worker | working tree | not_run | Used synthetic reconnects, failed reads and delayed responses. |

## Next / open issues
The reading position and search only cover retained text. Requesting history can still read up to 48 MiB in 1 MiB chunks, including the initial tail. The full collected log is available by download.
