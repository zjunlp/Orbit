# Aggregate official results without retaining per-sample copies
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce allocations during report publication and live summary reads.

## Changes
Accumulate the sample sum or task totals in first-seen order. Count evaluation states in a single pass and reuse report values for task means.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Differential report check | before and after | passed | 2,880 synthetic cases with matching serialized results, ordered reads and schema parsing |
| Metric, report, batch and CLI checks | working tree | passed | 248 tests and Orbit typecheck |

## Next / open issues
Summary values still depend on the selected metric and the benchmark rule.
