# Orbit architecture across both mainlines
branch: docs/orbit-architecture · status: completed · updated: 2026-12-13

## Goal
Define which evaluation and execution decisions can change independently and how to verify the migration.

## Changes
- Add the [architecture proposal](../architecture.md) and link it from the documentation map and current design.
- Cover Harness selection, task and runtime integration, scheduling, evidence, compatibility and rollback. No changes to implementation or live contracts.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Markdown and local links | e231f872 + docs | passed | Parsed headings and tables, checked local paths, proposal anchors and diagram wiring. No Mermaid rendering check |
| Contract references and examples | Same | passed | Matched 16 HTTP examples and 14 types against source, checked the Job, Trial and Run arithmetic |
| Product verification | Same | not_run | Documentation only. The migration tests describe future implementation work |

## Next / open issues
Review the proposed boundaries against the baseline. Start with the same H₀ submitted through the ordinary and RSI interfaces.
