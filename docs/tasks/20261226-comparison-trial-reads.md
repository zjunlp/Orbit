# Read smaller Trial records for comparisons and configuration history
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep shared batch descriptions and review text out of metric calculations.

## Changes
For large records, omit the current batch plan, previous scorings and review from the comparison query. Keep the existing Trial parser, sample identity, current outcome and previous attempts. Use the same query when comparing live configuration results.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI over loopback | before and after | passed | Four text and four JSON invocations per version, with 1,024 synthetic Trials in batches of 256. Median text latency fell from 1,439 to 775 ms and JSON from 1,340 to 714 ms. Output was byte-identical. |
| Local HTTP and SQLite | before and after | passed | For two live Jobs with 2,048 Trials in batches of 256, configuration history took 1,614 and 235 ms. Checked the primary and secondary metrics, live records and published reports. |
| Independent comparison | working tree | passed | 126 Job permutations and 768 history cases including legacy revisions, retries, missing scores and mixed plans. Full Trial reads retained the original evidence. |

## Next / open issues
A matching published report already supplies the relevant entries. No stored record changes.
