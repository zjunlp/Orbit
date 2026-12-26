# CLI log streaming, calibration and report inspection
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Bound log buffering for slow readers, respect calibration wait limits and make historical verification Runs identifiable.

## Changes
- Wait for stdout to drain before fetching more log pages.
- Validate a calibration request once in the CLI before connecting. Read the first status even with zero wait and limit the sleep to the remaining time. Timing out leaves the accepted job running.
- Show the verification Run beside the solve Run for the selected revision. Refer to a YAML or JSON export in rerun instructions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Pipe | before and after | passed | A paused reader received the same 64 MiB of synthetic UTF-8 logs. During a 2.2 s pause the CLI read 1 page instead of 121. Peak process memory fell from 307 to 174 MiB in this local comparison. |
| Calibration | working tree | passed | 82 focused tests. A real CPU tutorial with zero wait created a single Job. All four Trials finished and cleaned up. Invalid requests failed without starting a daemon. |
| Reports | working tree | passed | Checked every solve and verification ID in two real tutorial revisions. JSON was byte-identical. Previewing either YAML or JSON submitted no additional Job. |

## Next / open issues
A paused reader resumes without the previous read-ahead. Complete IDs make text reports wider.
