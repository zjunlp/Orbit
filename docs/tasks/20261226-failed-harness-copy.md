# Keep changed Harness files after a failed preflight
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a replacement file when a failed preparation rolls back its private bundle.

## Changes
Use the captured bundle digest only during rollback, after metadata matches. A replaced file can have both the original inode number and the original change timestamp. Keep the original error if the bundle is no longer readable.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Existing replacement case | before and after | passed | With a real temporary filesystem and a provider double, 10 of 50 baseline runs lost the replacement. The corrected cleanup passed all 200 repetitions and three related scenarios 200 times each. |
| Independent comparison | working tree | passed | 120 replacements preserved including 39 with matching metadata. No extra digest during successful preparation or on the separate source path with injected files. |

## Next / open issues
This applies to editable Harness bundles. It does not change candidate sources with added provider files.
