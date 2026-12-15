# Phase D and on-demand evidence queries
branch: codex/docs-evidence-api · status: completed · updated: 2026-12-15

## Goal
Record the evidence interface for later implementation and prioritize repeatable RSI experiments.

## Changes
- Document the [planned SDK queries](../architecture.md#evidence-api) and distinguish them from existing report-pinned exports and artifact reads.
- Add [phase D priorities and D4 acceptance checks](../refactoring.md#phase-d). Link the work from [design](../design.md) and [status](../status.md).

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Existing contracts | 653e5ed1 | passed | Compared SDK delivery, framework plugins, report retry and trajectory selection with the proposed interface |
| Offline baseline | 653e5ed1 | passed | Seven files, 81 tests outside the sandbox including Harbor result models and explicit doubles. The sandboxed run had adapter subprocess failures and an SDK timeout |
| Markdown | 653e5ed1 + docs | passed | Relative links, new anchors, example syntax and whitespace |
| New API and scale tests | — | not_run | Design only. No new API, model calls or benchmark Trials |

## Next / open issues
Start with D1 capability matching and H₀ reuse. Implement the D4 checklist when refining evidence delivery, then use it from framework plugins.
