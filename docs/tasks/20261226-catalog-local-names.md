# Match local setup names in CLI catalog searches
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Find associated benchmarks using the local name shown by the catalog.

## Changes
Use the names linked to the requested execution route when searching. Build the text once per family and retain family-wide responses unless an integration is selected.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local daemon | working tree | passed | Two CPU tutorial registrations. Checked full and static catalogs, mixed-case queries and a custom setup without a family. No Jobs or Runs. |
| Catalog checks | working tree | passed | 22 tests. Independent comparisons preserved 110 existing combinations, including older route data. |

## Next / open issues
Static results contain cached links in supported and an empty entries list.
