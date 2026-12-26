# Return to live Run logs after a history search
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep new output reachable if earlier chunks fail or take a long time. Keep search responsive
when terminal formatting produces thousands of color changes in a single viewport.

## Changes
- Clearing a search cancels history requested for that search and resumes at the last displayed
  byte. Scrolling back, finding errors or explicitly loading earlier lines takes precedence.
  A separate stop button cancels pending history and indicates when it will clear the search.
- Render the complete retained plain text when a line exceeds 128 terminal escapes. Ordinary
  colors, search highlighting and line numbers keep their existing behavior.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Failed second history chunk | before and after | passed | Clearing the query previously left live output stuck. Over 2.5 seconds, failed reads fell from three to one. Tail reads went from zero to three and showed the appended line. |
| Dense terminal colors | before and after | passed | 180 synthetic lines with 512 color changes each. For 64 rendered rows, spans fell from 32,256 to 63, extra JS heap after collection from 24,532 to 3,276 KiB, and search clearing from 1,551 to 96 ms. Local timings are illustrative. |
| Chromium log-memory and log-recovery | working tree | passed | 21 scenarios on isolated Vite with simulated HTTP and events, including 72 MiB of appends, interrupted reads, changing Runs, keyboard controls and narrow screens. |
| Web tests and checks | working tree | passed | 28 unit tests, Web type checking and Biome. |

## Next / open issues
No live worker was used. Search still covers only the retained preview. Downloads keep
the original collected log.
