# Look up evidence costs by Run
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid scanning every cost entry for each selected sample in a large usage export.

## Changes
Look up a single selected solve directly. For multiple solves, index the first cost for each Run within its method. Only classify samples that pass the ID and validity filters. Deduplicate evidence types once per page. Reuse the selected samples across report pages. Keep the older token fallback.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Synthetic reports | before and after | passed | Exporting usage for 20,000 samples fell from 2,276 to 37 ms. Checked 68 pages including missing costs, duplicate IDs and the same Run under different methods. |
| Sparse selection | working tree | passed | Compared 3,000 synthetic filters, missing solves, repeated costs and pagination. Single-row reads in a 20,000-entry report took about 1 ms. |

## Next / open issues
The initial index slowed a single-row query from 1.6 to 5.3 ms. Direct lookup removed the need to build that index. Full export timings vary with the workload.
