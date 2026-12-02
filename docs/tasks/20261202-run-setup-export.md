# Complete Run setup reuse
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make reusing a Run's configuration reliable across Docker, native processes and warm environments.
The ongoing product review covers resource scheduling, benchmark onboarding and descriptions,
RSI workflows, and Web usability, accessibility and visual design. Prioritize observed user
obstacles, verify each change and rotate across these areas instead of treating one feature as
the whole improvement objective.

## Changes
- Replace the partial Run-to-CLI flag translation with a complete saved RunSpec passed to the existing `orbit submit` path. Preserve service resource requirements, backend, hooks, working directories, GPU constraints and warm bounds without copying execution identity or submission receipts.
- Add a responsive Run detail **Reuse setup** dialog with check-first commands, full JSON inspection/download, clipboard fallback and an explicit benchmark evaluation handoff. Opening or copying never submits work.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression reproduction | previous CLI formatter | failed | Saved service/resource fields were lost; native processes became image-less Docker commands |
| Shell/parser regressions | completed tree | passed | Eight tests in the existing CLI/Web suite; real sh/bash and submit parser with an explicit CLI capture double; preserved earlier warm, dataset, build, mount and checkpoint coverage |
| Chromium interaction and layout | completed tree | passed | Explicit HTTP/SSE fixtures; real clipboard and JSON download, blocked clipboard fallback, snapshot, native Escape/focus, bounded preview and UTF-8 byte limit; 320/390/900 px in light/dark themes; screenshots reviewed |
| Real Orbit submission | completed tree | passed | Isolated daemon, 20 doctor checks; actual generated check and launch commands for Docker with service/hook, native process and warm; complete specs/folders retained, artifact literal preserved, cleanup confirmed and leases released |
| Initial validation attempts | intermediate tree | failed | Adjusted test imports and old flag-based expectations for structured submission; corrected a development fixture folder and its warm status polling endpoint before real checks passed |
| `pnpm verify` | completed tree | passed | Format/lint, types, boundaries, Python syntax, 49 script + 1532 Orbit + 396 Web tests, build; 54 opt-in tests skipped |
| New GPU/model performance studies | completed tree | not_run | Configuration reuse does not change scheduling; these bounded checks make no GPU performance or benchmark-equivalence claim |

## Next / open issues
Continue the broader review with benchmark onboarding and descriptions, including generated
registration commands and the Web path from discovery to a usable environment. Revisit resource
scheduling, RSI workflows and Web interaction as new evidence identifies gaps. Full exports
refer to current daemon paths; they do not recreate historical runtime state or benchmark results.
