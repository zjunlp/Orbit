# Reuse the current Job folder on Run acceptance
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid parsing a large Job document for its folder on each solve and verification.

## Changes
Read the matching frozen Job when present. Folder moves and Job replacement invalidate the view. Retain the database read for a different Job or a cold view.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local WAL and submission | before and after | passed | For 100 sequential acceptances in a 4,000-task Job, median time fell from 244 to 116 ms. Used real local preflight and manual queueing with a synthetic adapter and telemetry. No tasks were launched. |
| Moves, removal and rollback | working tree | passed | 88 benchmark service tests passed. Independent SQLite comparisons checked 343 combinations of moves, deletion, reuse, consolidation and rollback. |

## Next / open issues
The daemon owns all writes. An independent process modifying the SQLite file directly bypasses Job invalidation.
