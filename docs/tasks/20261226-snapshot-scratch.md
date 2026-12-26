# Keep snapshot Git objects on the Run disk
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make the selected data disk account for temporary Git objects even if the submitting process exits unexpectedly.

## Changes
Place the private Git index and object directory beside the captured workspace. Retain identity checks during cleanup on success and handled failure.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Snapshot and storage regression | working tree | passed | 169 tests including real Git capture, patch reconstruction and cleanup. |
| Injected process exit | working tree | passed | Two interrupted captures of disposable Git projects left no snapshot objects in the system temporary directory. The incomplete captures remained inside their respective Run directories. |

## Next / open issues
An unsubmitted Run can survive an abrupt exit. Unknown files are preserved.
