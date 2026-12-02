# Recover benchmark calibration submissions
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Prevent uncertain calibration responses from producing duplicate Jobs when users retry.

## Changes
- Extend existing submission identities to ordinary and policy calibrations, binding normalized inputs before asynchronous task preparation.
- Return retained Jobs before consulting changed registrations; share in-flight work and reject conflicting inputs.
- Reuse the evaluation request draft/recovery UI for local-setup calibration, isolating receipts and original inputs when request URLs change; CLI generates or accepts an ID and reports recovery context.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproduction | `a964344` | passed | Calibration rejects request IDs, so a retry cannot recover its accepted Job |
| Unit/API/CLI tests | working tree | passed | 51 targeted backend checks and 402 Web tests; normalized defaults, concurrent retries, conflicts, rejected preparation, SQLite restart and admission drift covered; execution/policy fixtures are explicit |
| Chromium | working tree | passed | 11 catalog/calibration and 30 candidate/evaluation flows with explicit HTTP fixtures; original-input retry, response loss, storage denial, late replies, request switching and 320px themes |
| Request-switch regression | working tree before isolation fix | failed | A request-only URL inherited the previous receipt; keyed recovery fixed the reproduced case |
| `pnpm verify` | working tree | passed | 2,092 tests (49 scripts + 1,641 Orbit + 402 Web), 54 skipped; format, lint, types, boundaries and builds passed |
| Actual daemon / Docker / built Web | working tree | passed | Isolated CPU tutorial: Web submitted once, an injected lost-response fault recovered by real lookup; 1 Job, 4 trials, 12 successful cleaned Runs and 0 active leases. After removing only its registration and restarting, CLI/API replay created no new Runs |
| Native benchmark / real policy model | working tree | not_run | This validates tutorial execution and submission recovery, not native task or model quality |

## Next / open issues
Recovery applies to retained Jobs; deleted/consolidated results are not a permanent request ledger.
