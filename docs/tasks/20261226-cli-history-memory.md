# Reduce memory use when listing all evaluations in the terminal
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep only the displayed fields of past pages while printing a long evaluation history.

## Changes
Format each page of `bench jobs --all` into rows as it arrives. Keep the same table alignment and print once after the last page. Use fixed rows in the existing CLI checks. Preserve full JSON and single page behavior.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI over local HTTP | before and after | passed | 15,000 synthetic SQLite Jobs with four methods. Median peak RSS fell from 244 to 168 MiB across three runs per version. All 2,220,078 output bytes and 75 requests matched. |
| Focused checks | working tree | passed | 126 existing tests passed, including CLI paging and full legacy responses. An independent CLI comparison with simulated responses matched across 168 cases including 36 errors. |

## Next / open issues
The text table still holds every rendered row for column alignment. Elapsed times varied between runs.
