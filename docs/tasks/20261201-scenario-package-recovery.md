# Recover existing scenario packages and keep active work visible
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Recover a scenario package that was published before its creation response was lost, without overwriting files or guessing request identity. Keep confirmed environment receipts accessible without pushing everyday commands out of view.

## Changes
- Add an authenticated read-only inspection of an existing scenario directory, reusing frozen-content and trusted-runtime validation.
- Show the actual package identity and task summary before explicitly adopting it into the existing registration/calibration flow.
- Preserve new edits and navigation when inspection returns late; optional browser storage is not required for inspection.
- Collapse a confirmed creation receipt only when its Run is already selected; keep uncertain or failed results visible.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial reproduction | 73b66ab | passed | Real Chromium and actual package writer with synthetic HTTP/image resolver: response loss leaves an existing directory but no Web registration entry. No Docker/model used. |
| Initial focused checks | working tree | failed | A test sorted a returned array in place and changed its later comparison; corrected the assertion to sort copies. No production fix was needed. |
| HTTP / filesystem / CLI | working tree | passed | 40 new checks plus 48 existing scenario/submission regressions. Real files, SQLite and loopback HTTP; image pinning and calibration submission are explicit test substitutes. No Docker/model execution claimed. |
| Skill validation | working tree | passed | Updated canonical benchmark skill passes its validator. |
| Initial warm browser check | working tree | failed | Programmatic focus followed by Enter could collapse the active receipt controls; keyboard interaction now preserves expansion. |
| Web workflows | working tree | passed | 16 scenario and 19 warm checks in real Chromium with synthetic APIs; 16 focused unit checks and Web types/format passed. Light/dark 390px screenshots reviewed. |
| Cross-review | working tree | passed | Re-adopting the same calibrated package now explicitly refreshes its latest calibration instead of retaining a pending display. Complete staged review passed. |
| Full `pnpm verify` | working tree | passed | 1709 tests passed, 42 skipped; formatting, lint, types, boundaries and build passed. |
| Real Web / daemon / Docker | working tree | passed | 10 checks through the built app. Published package recovered after lost response and refresh; explicit adoption/register/calibration passed with original bytes unchanged and one Create POST. Warm reuse/recovery/cleanup, compact receipt, version handoff and mobile layout also passed. |

## Next / open issues
Inspection reports the package currently present at a directory, not whether an earlier creation request succeeded. Registration and calibration remain separate explicit steps; source packages are never overwritten.
