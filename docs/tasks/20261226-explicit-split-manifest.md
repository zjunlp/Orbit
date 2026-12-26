# Keep an explicitly chosen split manifest attached to the task selection
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent an empty split manifest from silently changing a frozen import to an ordinary task file.

## Changes
Only treat an absent manifest as a plain import. Report an empty manifest with the existing JSON error.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | before and after | passed | Empty and BOM-only manifests previously led to plain submissions. Both now show the JSON error. Reselecting a valid split submits the gate partition. |
| CLI and Web | working tree | passed | Compared five manifest inputs and ran the task files browser suite with synthetic HTTP responses. |

## Next / open issues
Plain imports do not require a manifest.
