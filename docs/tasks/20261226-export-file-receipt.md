# Keep experiment file receipts short
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid copying an entire experiment summary to the terminal after writing a file.

## Changes
Report the number of jobs and warnings on stderr. For JSON and YAML include a shell-quoted rerun preview using the saved path. Keep the complete warnings in the file and preserve stdout exports.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and history | working tree | passed | 71 tests and TypeScript passed. Independent comparison matched 65 exports except for timestamps, with 53 commands parsed and 12 summaries. |
| Folder export | before and after | passed | 1001 synthetic evaluations with a real HTTP handler and in-process transport produced 2 lines of stderr instead of 8012 for a JSON file. |
| CPU evaluation | working tree | passed | Used the printed preview against a real daemon with quoted, Unicode and dash-prefixed filenames. Job IDs stayed unchanged. |

## Next / open issues
A text summary has no preview command because it cannot be submitted.
