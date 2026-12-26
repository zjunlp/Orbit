# Lightweight evaluation history
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Avoid repeatedly transferring sample plans or recalculating unchanged scores when browsing [evaluation history](../guides/evaluation-history.md).

## Changes

- Add `view=summary` to the existing jobs endpoint. Use the same filters, ordering, cursor and aggregation as full records.
- Select page keys first, read only missing documents and retain bounded summaries in the writer's memory. Bypass caching inside transactions. Invalidate on Job and Trial changes, consolidation and deletion.
- Use summaries for text tables, folder selection and polling in Evaluations, Overview and Runs. Preserve full records for JSON and explicit page output.
- Use `view=methods` for copying configurations. Extract full methods from the requested page without reading sample plans into JavaScript or aggregating scores.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Repeated read | before caching | failed | Two unchanged page reads repeated the full aggregation. |
| Store, API and submission | working tree | passed | 213 checks across seven suites. Covered large plans, identical summary fields, cursor deletion, row updates, transaction rollback, caller mutation and deletion followed by ID reuse. |
| CLI | working tree | passed | 18 checks including Commander and simulated older responses. |
| Methods and cache | working tree | passed | 22 history and CLI checks. Verified raw payloads against the full view on all four states, tied cursors, a nameless Job, a 5,000-sample plan, consolidation and ID reuse. |
| Web | working tree | passed | 75 focused tests and four Chromium scenarios using synthetic responses. Kept full methods when copying configurations. |
| Local HTTP | working tree | passed | Real SQLite and routes with one synthetic 5,000-sample Job and 5,000 scored Trials. Full and summary JSON used 1,522,340 and 467 bytes. Ten alternating warm reads had median latencies of 67.84 and 2.90 ms on this host. |

## Next / open issues

Timings describe one local fixture. First reads and changed scores still compute from the underlying Trials.
