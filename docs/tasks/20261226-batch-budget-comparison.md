# Avoid hashing each budget when grouping adjacent samples
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce planning and report time for large batch evaluations without changing batch identity.

## Changes
Compare the fixed-order numeric fields from executionBudget directly through their JSON representation. Keep the durable batch and plan digests unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Batch equivalence | before and after | passed | 2,700 synthetic cases and 108 independent comparisons matched. Cases included task overrides, GPU reservations and Job timeouts. |
| Synthetic planning benchmark | before and after | passed | 10,000 samples and two methods, median of five warm measurements. Batch assignment fell from 171 to 89 ms and plan digest computation from 85 to 43 ms. |
| Focused tests | working tree | passed | 66 existing tests across embodied evaluation, batch planning and reports, including Python parity. |

## Next / open issues
The comparison relies on executionBudget returning fields in a consistent order.
