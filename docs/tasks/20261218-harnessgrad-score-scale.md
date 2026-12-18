# HarnessGrad score scale
branch: fix/harnessgrad-unit-scores · status: completed · updated: 2026-12-18

## Goal
Supply comparable fitness units to methods that expect values in [0, 1] and preserve the published benchmark results.

## Changes
Share the range check and linear conversion between the HarnessGrad and FlashRSI plugins. HarnessGrad optionally scales valid trials and the official aggregate separately. Keep missing values invalid and retain original evidence. Include the selected unit range in the HarnessGrad metric and recovery identity. The native default keeps the previous identity.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial provider regression | 0a0fec92 plus new tests | failed | Five checks reached the unsupported option. |
| HarnessGrad provider suite | working tree | passed | 39 tests, including offline provider doubles and the local shim. |
| FlashRSI plugin suite | working tree | passed | 34 tests with the framework installed and offline fixtures. |
| Native preflight with a zero iteration budget | working tree | failed | FlashRSI requires a positive budget even to construct a request plan. No evaluation ran. A valid budget was used for the next request check without executing an improvement. |
| Offline wheel | working tree | passed | Built the package, matched adapter files and imported both plugins. |
| pnpm verify | working tree | passed | All verification stages passed. The test runner reported 56 skipped tests. |
| Live scoring check | working tree | passed | Applied both projections to the same published reference and empty controls. Recovered a live HarnessGrad CLI sample and rejected a changed scale without resubmitting. |

## Next / open issues
Select unit scoring explicitly for new rounds whose methods expect normalized fitness. Existing rounds keep their original scale.
