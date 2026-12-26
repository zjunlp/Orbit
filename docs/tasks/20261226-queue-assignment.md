# Separate manual assignment from resource waits in evaluation history
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let operators see which queued Runs still need their input.

## Changes
Count the current placement mode directly from the Run snapshot. Keep manual and automatic counts together in the resource link. Exclude stopped and remote Runs.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | before and after | passed | 22 cases with local SQLite and simulated HTTP and events. Checked narrow and wide layouts, placement changes and disconnects. |
| Web and scheduler | working tree | passed | 414 Web tests and the evaluation list browser suite. The manual placement check used simulated telemetry and process start. |

## Next / open issues
Disconnected counts describe the last snapshot.
