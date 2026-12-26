# Keep the full evaluation distribution stable during local search
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid parsing and sorting an entire evaluation on every task filter keystroke.

## Changes
Memoize the duration distribution by the existing trial and report references. Keep full results in the chart while the table is filtered. A new report revision or a polling update still recomputes the distribution.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium and production Web build | before and after | passed | 50,000 synthetic trials and 24 filter inputs. Median synchronous input time fell from 53.2 to 14.1 ms. Table contents, completion polling and switching between two revisions and current results were verified. |

## Next / open issues
The first render still processes all trials.
