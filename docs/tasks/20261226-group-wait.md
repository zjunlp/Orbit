# Reuse finished results during group waits
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid fetching every finished Run twice when waiting for large groups in a terminal.

## Changes
Keep four summary fields from each terminal Run with confirmed cleanup during group pagination. Print in target order only after the full selection is resolved. Fetch current details for outstanding Runs, explicit IDs outside the group and all JSON output. Leave deletion unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Text | before and after | passed | Private local daemon and synthetic SQLite records. With 10,001 group members plus a separate ID, both read 22 pages. Individual reads fell from 10,002 to one. Output and failure status matched. |
| JSON | before and after | passed | With 1,001 members and a separate ID, all 1,002 full reads remained. Output matched byte for byte. |
| Mixed group | working tree | passed | Explicit client double covered active, cancelled, failed, lost, manual and pending cleanup states and an interrupted second page. |

## Next / open issues
Text reflects completed members at listing time, even if another process later removes one.
