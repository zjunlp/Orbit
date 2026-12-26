# Reveal the selected match in long log lines
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make Enter bring the actual search text into view when it is far down a wrapped line or off screen horizontally.

## Changes
After a search jump, reveal the selected mark once the virtual row mounts and wrapped measurements settle. Return to the start of a line for line and error jumps. Move an existing browser fixture match further into its line.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with simulated log responses | working tree | passed | Checked wrapped and unwrapped search on both builds. Also checked loading earlier history and 24 independent jumps across four response timings. |
| Web checks | working tree | passed | 414 integrated and 396 isolated unit tests. All 18 browser checks for log memory and recovery passed in isolation. |

## Next / open issues
Row-based match navigation is unchanged.
