# Collect SDK history artifacts as each page arrives
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid retaining all evidence pages while constructing historical trial views.

## Changes
Build trial views and the first listing per Run in a single pass. Leave artifact-free reads and legacy command fallback intact.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Python SDK tests | working tree | passed | 91 tests |
| Local CLI and synthetic history | before and after | passed | 2,002 samples with identical serialized results and page counts |
| Synthetic peak allocation | before and after | passed | 20,000 samples across 20 pages used 61 versus 102 MiB for shared Runs with tracemalloc |

## Next / open issues
The returned reports, trials and file listings still occupy memory. Malformed rows can fail on their own page.
