# Reduce temporary objects when merging task classifications
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep large catalogs with task overrides responsive.

## Changes
Merge defined fields directly, then normalize sets in schema order. Preserve explicit nulls, empty arrays and task-level conjunctions. No task descriptors are cached.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Catalog comparisons | before and after | passed | 1,500 generated inputs had identical ordered results. For 20,000 mixed tasks median time fell from 54 to 35 ms. A separate case with 20,000 unique combinations fell from 155 to 125 ms. |
| Focused suites | working tree | passed | 144 tests passed across taxonomy, catalog evidence, CLI discovery, Agent hub, benchmark service and supported products. |

## Next / open issues
Synthetic task labels were used. Initial adapter loading is unchanged.
