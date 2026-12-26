# Keep task names visible in wide evaluation matrices
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Identify the task for a score even when reviewing the last method on a phone.

## Changes
Keep the first column visible, wrap long task names and bring keyboard-focused score links into view.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | working tree | passed | Synthetic comparison and current and historical evaluations. Nine touch and 108 keyboard navigation cases. A complete score fits next to the task name at 320 and 390 pixels. |
| Web checks | working tree | passed | 414 unit tests, type checking, build and three browser suites. |

## Next / open issues
Long names can increase row height.
