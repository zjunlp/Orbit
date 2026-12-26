# Reuse an identical request plan on SDK checkpoint replay
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce command startup time when an evaluator reopens a completed checkpoint.

## Changes
For the same normalized body and folder, compare the saved digest to the plan already made for the caller. Keep separate planning for legacy shapes, different inputs and resume without a request.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SDK suite | working tree | passed | 91 tests |
| CLI replay | before and after | passed | Nine plan comparisons including older tickets and conflicts, plus matching results on synthetic local history |

## Next / open issues
A mismatch can still require two plans.
