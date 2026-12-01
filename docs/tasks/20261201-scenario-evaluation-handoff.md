# Preserve the reviewed scenario version through evaluation setup
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Ensure that opening an evaluation from a calibrated scenario evaluates that reviewed scenario version even if the same benchmark name is later registered differently.

## Changes
- Carry the scenario name and frozen digest into evaluation setup; reject missing, conflicting or changed context.
- Keep the requested version fixed across form refresh, candidate/task drafts and interrupted submission recovery.
- Apply the existing benchmark admission digest to ordinary scenario submissions, retaining the existing Job and Run execution path.
- Offer explicit ordinary setup when a user intentionally leaves the requested version.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Backend admission and request recovery | final working tree | passed | 17 tests, including same-name replacement, pre-admission rejection with no new work, accepted D1 staging and SQLite restart recovery. Explicit fake image/capacity checks; no Docker. |
| Web unit and Chromium handoff | final working tree | passed | 69 targeted tests; 30 evaluation and 4 scenario checks in real Chromium with synthetic HTTP fixtures. Mobile version notice inspected; no overflow. |
| Full `pnpm verify` | final working tree | passed | Formatting, lint, types, boundaries, 1,630 tests and build; 41 opt-in tests skipped. Existing large-file/chunk and dynamic-import warnings remain. |
| Real Docker / model | final working tree | not_run | No execution changes in this iteration; scenario Docker checks were completed in the preceding task. No learning-effect claim. |

## Next / open issues
Calibration checks scenario grading and cleanup, not learning effectiveness. Version-bound setup does not launch work until the user explicitly starts evaluation.
