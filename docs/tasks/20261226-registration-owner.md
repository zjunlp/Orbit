# Find the Run behind an install or download
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Help users locate in-flight work and avoid directing them to an unrelated dataset after a name is reused.

## Changes
Reuse the existing blocking Run lookup for an orbit show command during installation, download and preparation. If the original pull no longer owns the registration, keep the historical result and point to orbit data ls without displaying another Run’s metadata.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Conflict checks | working tree | passed | SQLite state and lease comparisons and four loopback CLI cases located the blocking Run without another submission. |
| Repeat download | working tree | passed | A real local daemon and worker used a simulated loopback Hub and resource probe. Repeating a pull and manually changing the registration preserved historical outcomes without stale usage commands. |

## Next / open issues
Admission before a Run exists still points to the first submission.
