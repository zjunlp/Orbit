# Find the next failed Trial without copying the entire list
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep report navigation responsive with long live and published reports.

## Changes
Walk forward from the selected Trial and wrap once. Stop at the first failure, excluding the current Trial.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Navigation equivalence | before and after | passed | 9,217 synthetic lists and selections produced the same results and predicate order. Another 90 comparisons used the actual live, published and legacy predicates. |
| Temporary allocations | before and after | passed | Navigating a synthetic 50,000-Trial report avoided allocating roughly 1.4 MB per click. Timing improvements on smaller lists depended on failure position. |
| Chromium and focused Web tests | working tree | passed | The 5,000-sample history fixture, task files workflow and 70 unit tests passed. The browser used simulated API responses. |

## Next / open issues
Finding the current Trial and searching a list without failures still take linear time.
