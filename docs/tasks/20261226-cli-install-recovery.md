# Show how to resume an interrupted install or download
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Give users a way to find accepted work after the CLI loses contact with the daemon.

## Changes
Share the follow loop and Run error formatter. Show the original Run ID with a wait command for Agent installs, a registration status command for downloads, or a history lookup when the Run is missing. Preserve the existing wait conditions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and loopback server | working tree | passed | Simulated a dropped log or status connection after accepting each kind of Run. Following the displayed command found the original Run in four cases with one submission each. |
| Independent CLI comparison | working tree | passed | 264 install and download paths and 432 Run wait cases with simulated responses. Only the expected follow-up hints changed. |

## Next / open issues
No automatic resubmission. The connection tests used simulated installs and downloads.
