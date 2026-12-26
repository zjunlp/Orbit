# Avoid rebuilding shared cleanup reports for each batch member
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Repair every adopted trial while limiting repeated scans when multiple trials share a Run.

## Changes
Coalesce cleanup publication by Job within one synchronous Run change or restart pass. Consult the existing due-report index. Keep bounded pending Trial IDs as hints, recheck them against current records and rebuild the full report before publication.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Lifecycle and fault tests | working tree | passed | 115 targeted tests and 11 feedback and retry tests passed. Four SQLite write-failure cases recovered without duplicate versions or lost feedback. |
| Shared Run change | working tree | passed | In a synthetic 512-trial SQLite job with 32 shared members, full reads fell from 32 to one. Three paired samples had median synchronous times of 2,669 and 189 ms. |
| Independent changes | working tree | passed | 128 cleanup events in a 1,024-trial fixture preserved observation order. The complete Job was decoded once. Independent failed-to-done changes retained their separate report versions. |

## Next / open issues
Timing samples use synthetic state transitions on a local database. Each publication still validates the full adopted evidence.
