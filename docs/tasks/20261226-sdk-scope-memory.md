# Reduce temporary memory when matching report samples to an SDK ticket
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep exact sample multiplicity checks practical for larger evaluations.

## Changes
Generate planned slots once, including each method. Subtract the returned rows from the expected counts. Both positive and negative counts indicate a mismatch.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Python allocation measurements | before and after | passed | At 100,000 synthetic rows, peak allocations inside the check fell from 27–32 MiB to 13.5 MiB for fixed seeds, implicit tasks and explicit sample plans. |
| SDK and comparisons | working tree | passed | 91 tests on the integrated SDK. Results matched on 2,400 randomized cases and 18,671 independent combinations. |

## Next / open issues
This measures scope matching only. Result objects still hold the report.
