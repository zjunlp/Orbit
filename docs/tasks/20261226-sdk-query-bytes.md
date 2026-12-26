# Send compact UTF-8 evidence queries from the evaluation SDK
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep large non-ASCII task selections within the CLI request budget.

## Changes
Encode the stdin query without ASCII escapes or extra separators. Keep the original key order and the same CLI size limit.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Installed CLI and local SQLite | before and after | passed | With 10,000 synthetic Chinese task IDs the request shrank from 4.73 MB to 2.41 MB. Two pages of the same revision were read under a C locale. An oversized UTF-8 request still failed. |
| Focused checks | working tree | passed | 91 SDK tests and 51 evidence tests. |

## Next / open issues
Queries above the existing size limit still need a smaller selection.
