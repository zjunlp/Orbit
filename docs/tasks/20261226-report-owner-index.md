# Reuse the sample plan index when assigning report costs
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reduce the work spent on cost attribution when many methods share a large plan.

## Changes
Resolve batch members through the existing sample rank. Build the method-local trial index only for unresolved sample references.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Report and evidence suites | working tree | passed | 211 tests plus typecheck and Biome |
| Synthetic report comparison | before and after | passed | 192 cases with equal reports and Run reads including batch fallbacks and prior attempts |

## Next / open issues
Large batches still require visiting their individual members.
