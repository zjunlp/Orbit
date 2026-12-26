# Recognize an incomplete Orbit home before creating a database
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid silently starting with an empty history when the SQLite database is missing.

## Changes
Inspect the main header, companions and known backup names before creating a history. Let SQLite resolve an early schema committed only in the WAL. Check the selected disk for legacy and current Run or Job records. Preserve foreign schemas.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Missing database | before fix | failed | An empty database replaced a recoverable history and SQLite discarded the surviving WAL. |
| SQLite and CLI | working tree | passed | Missing and zero-byte databases left committed WAL and SHM bytes intact. Restoring the original main file recovered both entries. |
| Allocated empty database | working tree | passed | 16 SQLite fixtures covered VACUUM with or without WAL, surviving files, foreign schemas and clean first launch. A separate test reopened a database whose first commit was still in WAL. |
| Layout matrix | working tree | passed | Temporary homes and a hook before network listen covered 105 layouts. All 49 valid layouts opened and all 39 conflicts stopped. A further 17 mixed cases checked links, empty directories and damaged backup names. |
| Loopback daemon | working tree | passed | A manual Run on an external test disk stayed readable after restoration. The resource probe was fixed and the Run never executed. |

## Next / open issues
Restore the matching home and data tree together. Files alone cannot reconstruct every record.
