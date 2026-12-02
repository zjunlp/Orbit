# Count benchmark method versions once per Job
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Keep benchmark directory usage counts consistent when a Job runs the same configuration under different names.

## Changes
- Deduplicate version keys inside each matching Job while preserving distinct versions, cross-Job counts and current summary links.
- A method without a summary does not prevent another alias from providing the latest evidence.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reproduction | `cebc636` + regression | passed | One version in two Jobs was shown as three Jobs when one Job had two aliases |
| Catalog regression | working tree | passed | Seven catalog evidence tests, including duplicate aliases, missing summaries and distinct versions |
| `pnpm verify` | working tree | passed | Format, lint, types, boundaries, 2,104 tests (54 conditional skips), build |
| Real tutorial / Web | working tree | passed | Existing CPU arithmetic tutorial: two aliases create four real solve/verify Runs; version Job count increases once, Web matches and opens the latest Job; all containers removed, zero leases; scripted control, no model inference |

## Next / open issues
Job counts describe usage, not independent evaluation evidence or improvement.
