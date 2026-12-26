# Recover older Trial report and grader reads
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let users recover from failed output reads and keep the selected report and its contents in sync.

## Changes
Show a retry action for a failed listing or file read. Reset previews when the Run or file changes and abort obsolete reads.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with simulated responses | before changes | failed | On HTTP 503 both tabs stayed in loading state. Switching files retained the previous report during the read. |
| Chromium with simulated responses | working tree | passed | Retried only the failed read. Switched reports with a pending request and confirmed the old text disappeared immediately. Checked the current Trial view separately. |

## Next / open issues
No external grading service was used.
