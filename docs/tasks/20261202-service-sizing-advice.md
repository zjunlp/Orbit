# Separate service totals from main-container sizing advice
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Do not charge aggregate service CPU/RAM measurements to the main container's request.
Keep measured totals and independently attributable main-container OOM/timeout evidence useful.

## Changes
- Withhold CPU/RAM advice from aggregate peaks when attempts include declared or recorded service containers.
- Keep a main-container OOM increase based on its request, not the combined service peak; aggregate process kills prompt inspection of each limit.
- Explain total-use/main-request scope in CLI, Web, usage events and resource-sizing guidance.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production reproduction | `8ba55ac` | passed | Explicit combined measurements produce unjustified main CPU/RAM increases; watch/sampler source confirms whole-Run aggregation; initial regressions fail as expected |
| Focused regressions | working tree | passed | 101 tests across sizing, usage scope and CLI checks; final nine service-specific cases include recorded historical services and independent main OOM/timeout evidence |
| First real-check attempt | working tree | failed, corrected | Development adapter omitted the required rescore capability; protocol validation rejected registration before any experiment started |
| Real Docker service check | final working tree | passed | Explicit bounded adapter: CPU solve plus service and independent verify. Actual aggregate CPU/RAM peaks exceed the main request without false advice; HTTP and packaged CLI agree; two Runs succeed with confirmed cleanup, released leases and an empty active ledger |
| Chromium and screenshot review | final working tree | passed | Eight explicit API/Run fixture flows, including combined service use with no false suggestion, scope labels and mobile review; no unexpected requests or page errors |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 2,024 tests (49 scripts + 1,579 Orbit + 396 Web), 54 conditional skips and production builds |
| New GPU/model/benchmark parity checks | working tree | not_run | No allocation or GPU-advice change; the real development fixture does not establish benchmark equivalence |

## Next / open issues
Per-container measurement coverage remains unavailable, so aggregate peaks do not support service-backed main CPU/RAM reductions.
Continue improving benchmark preparation descriptions and inputs.
