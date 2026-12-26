# Reuse overlapping benchmark previews
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid launching a second adapter for compatibility while the new evaluation form is loading tasks.

## Changes
Share the in-flight listing for an identical registration. Release it on success or failure. Explicit refreshes, planning and submission still read independently.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| In-process HTTP routes and example Python adapter | before and after | passed | Three pairs of overlapping task and compatibility requests each started one adapter process instead of two. |
| Registration and retry | working tree | passed | Controlled adapter responses verified that different registrations stayed separate and retries after failure started a new read. |

## Next / open issues
Sequential requests continue to enumerate tasks independently.
