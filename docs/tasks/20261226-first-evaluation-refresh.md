# Pick up the first registration from an open workbench
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the next step accurate when a user opens Evaluations before entering the tutorial commands.

## Changes
Recheck registrations on focus during initial setup and when the first job appears. Avoid a
second polling loop. The live browser check now opens the empty page first and runs the CLI
asynchronously while the page receives updates.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Evaluation list in Chromium | before and after | passed | Reproduced the stale setup link with simulated responses. Checked registration changes, focus and request counts after setup. |
| Tutorial in Chromium | working tree | passed | Built CLI, local daemon and CPU Docker. The open page picked up the registration. All 12 Runs succeeded, two report downloads matched the CLI and a separate job cancelled one active and two queued tasks. |
| Web types | working tree | passed | TypeScript |

## Next / open issues
An external registration without a job becomes visible on the next focus or refresh.
