# Finish internal group reads at the last partial page
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid rescanning later Run history after reading an older group for a timeline or policy review.

## Changes
Stop when the current page has fewer records than its SQL limit. Retain row order, snapshot behavior and job filtering.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local WAL history | before and after | passed | Reading 12 early Runs among 100,000 synthetic records took 232 ms before and 117 ms after. A second reader measured 229 and 125 ms. |
| Group reads | working tree | passed | 61 tests passed. Compared ordered IDs on groups up to 30,000 Runs, with 18 additional page boundary and job filter cases. |

## Next / open issues
Sparse group queries still scan history. No index or migration was added.
