# Reuse unchanged Run text during search
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep repeated keystrokes responsive on long Run lists.

## Changes
Cache search text by Run object only while searching. Skip text construction for matching groups and reuse no text across replacement objects.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium production build | before and after | passed | 6,000 synthetic Runs. A task query took 604 ms then 221 ms over 23 input events. Live replacement, deletion and recreation refreshed matches. |
| Web checks | working tree | passed | 31 unit checks, Runs workspace browser suite, types and build. |

## Next / open issues
Active searches retained about 2.7 MB of extra JavaScript heap for that fixture until the query was cleared.
