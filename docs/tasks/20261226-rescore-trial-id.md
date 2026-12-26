# Find Trial IDs for selective rescoring
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Show where to get a Trial ID directly from the terminal.

## Changes
Point the option help and embodied evaluation guides to the TRIAL column of the latest report. Match the method and sample before copying the ID.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI | working tree | passed | Confirmed the rendered help and checked the guides’ shell examples. |
| CPU tutorial | working tree | passed | Selected one of four Trials in the text report. Rescoring added one Verify and a report revision. The Solve, other Trials and previous report were unchanged. |

## Next / open issues
The command was exercised on the CPU tutorial. No embodied model or simulator ran.
