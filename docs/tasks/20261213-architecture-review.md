# Evaluation and scheduling boundaries
branch: docs/orbit-architecture · status: completed · updated: 2026-12-13

## Goal
Define how users and RSI frameworks can evaluate the same Harness, recover the same evidence and change scheduling independently.

## Changes
- Refine the [target architecture](../architecture.md), its migration order and eight planned combinations. Clarify current contracts in [design](../design.md).
- Align [scheduling](../scheduling.md) and [scenarios](../scheduling-scenarios.md) on isolation, progress, feedback and authorization. Update the documentation map and priorities.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Markdown and references | 74ef3764 + docs | passed | Checked headings, tables, local links, anchors and diagram connections in eight documents. Mermaid rendering was not checked |
| Contracts and examples | Same | passed | Matched 16 HTTP examples and 14 types to source. Checked the sample counts, seven stages and eight planned combinations |
| Product checks and migration trials | Same | not_run | Documentation only. No implementation or benchmark runs |

## Next / open issues
Check H₀ identity through both entry points and verify the report selected after a rescore before enabling new combinations.
