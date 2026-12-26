# Keep an unchanged artifact preview during elapsed time updates
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid reprocessing open JSON and table previews on every timer tick.

## Changes
Memoize the preview component on its existing inputs. Keep the usual refresh and file selection path.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium and a synthetic Run | before and after | passed | A 1.23 MB JSON preview went from ten extra parses to zero in 6.3 seconds. Rewrites and file switches still refreshed. |
| Web checks | working tree | passed | 17 unit checks, 10 browser cases, types and production build. |

## Next / open issues
Opening a different file still requires processing its content.
