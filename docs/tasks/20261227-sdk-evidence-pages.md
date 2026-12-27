# Check evidence pages before delivering samples
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Prevent a repeated page or early end from looking like complete evidence for a report.

## Changes
- Validate page counts, the continuation and increasing report positions before yielding any row on that page.
- Retain only the previous position, counts and current cursor between requests. Filtered selections can skip positions.
- Use the existing evidence page contract in the HarnessGrad and FlashRSI test doubles.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Injected CLI responses | before | failed | A repeated cursor yielded the first sample five times. A short final page silently ended iteration. |
| SDK and adapter tests | working tree | passed | Malformed pages stopped before delivery. Empty selections and filtered positions were accepted. |
| SDK, daemon and real CPU Docker | working tree | passed | Read the tutorial across six pages with a daemon restart after the first. Checked sparse filters, zero matches, pass and fail. All 12 Run leases were released. |

## Next / open issues
Earlier pages remain available to a streaming consumer. Consume the full iterator before accepting a result.
