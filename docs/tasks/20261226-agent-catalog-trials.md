# Summarize Trials only for Agent CLI usage in the catalog
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid reading Trial outcomes for Jobs with no CLI usage to report.

## Changes
Keep the full method history for external entrypoints and restrict summary reads to Jobs with at least one CLI method.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Private SQLite | before and after | passed | With synthetic Agent availability and 200 external Jobs of 64 Trials, cold reads took 94 ms then 8 ms. Mixed Jobs and CLI-only Jobs returned equivalent catalogs. |

## Next / open issues
Catalog reads still load the matching Job records.
