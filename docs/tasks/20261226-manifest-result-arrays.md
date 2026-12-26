# Score large arrays in manifest results
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid call stack errors on large wildcard paths and min or max metrics.

## Changes
Append wildcard values in order. Apply the numeric extreme to pairs instead of expanding all arguments.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Adapter score command | before and after | passed | Synthetic solve and verify files with 150,000 to 200,000 values. All five failing cases scored correctly, including nested arrays. |
| Manifest tests | working tree | passed | 40 passed, including a single regression for both argument limits. |

## Next / open issues
Results are still read into memory.
