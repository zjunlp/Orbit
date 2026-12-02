# RSI calibration validity and final evidence recovery
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Prevent incomplete scenario controls and final benchmark evidence from appearing complete, and let users recover evidence and registration workflows without losing drafts.

## Changes
- Require complete independent rescore evidence for generated scenario calibration; keep ordinary benchmark optional-rescore semantics.
- Require valid frozen final baselines and allow append-only correction of invalid final evidence under the same frozen endpoint and conditions.
- Align final evidence selection with the remaining datasets, and isolate late submissions from newly selected forms.
- Refresh scenario registration state when a request finishes after navigating away.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Targeted backend and Web regressions | working tree | passed | 38 scenario, 32 curriculum and 8 scenario-Web checks; incomplete scores, immutable corrections, retained costs and late-response isolation. Cross-review found no remaining blocker. |
| Chromium workflows | working tree | passed | 18 curriculum and 3 registration checks with explicit synthetic API fixtures; invalid baseline/final, locked valid results, remaining datasets and delayed submissions. |
| Real scenario controls / Docker | working tree | passed | Existing opt-in suite on a private daemon and local image: 6 controls independently rescored, 18 Runs succeeded with confirmed cleanup and released leases; no model/GPU calls. |
| `PYTHONPATH=<temporary CI-matching Python dependencies> pnpm verify` | working tree | passed | 1,496 tests, 40 opt-in skips, types, boundaries, format/lint and builds. Existing large-file/chunk and dynamic-import warnings remain. |

## Next / open issues
Formal order-effect experiments and model-dependent RSI effectiveness remain unverified. These changes validate evidence and recovery behavior; continuous workflow improvements continue separately.
