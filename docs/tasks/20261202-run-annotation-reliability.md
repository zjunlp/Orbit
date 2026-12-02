# Preserve Run updates through finalization and slow note saves
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Keep user notes and folders intact while execution finishes, cleanup collects trajectories and Web saves overlap continued editing. Keep confirmed cleanup stable across overlapping requests.

## Changes
- Re-read current Run state before final outcome, successful cleanup and cached-trajectory token writes. Carry the final execution usage sample forward; do not overwrite unrelated fields or an already confirmed terminal outcome.
- Overlapping cleanup calls retain confirmed completion and record lease release once; a later failed removal cannot turn completed cleanup into failure.
- Notes blocks duplicate submissions, exposes busy/error feedback and retains edits made after submission. Late replies only update the existing Run store if its expected snapshot still matches, preserving newer streamed states and deletion.
- Match the existing note length limit, wrap long saved notes and allow narrow overview grids to shrink. Save/Cancel and shortcuts retain their usual behavior outside an active save.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Lifecycle and trajectory reproduction | 6a10462 + tests | failed (expected) | Four cases lost note/folder changes during cleanup, Docker/process finalization or cached token repair. Real SQLite and trajectory file reads; container and callback doubles explicit. |
| Overlapping cleanup reproduction | working tree before completion guard | failed (expected) | Two cases reproduced cleanup done changing back to failed and duplicate release events when removal replies arrived out of order. Explicit removal doubles. |
| Targeted regression | working tree | passed | 26 tests: cleanup, Run trajectories, warm environments and live Run store. Final usage, confirmed cleanup and released leases remain checked. |
| Notes browser, first run | working tree | failed | Save/retry/live-state cases passed; 320 px check exposed the overview grid's intrinsic minimum width. Fixed the existing responsive grid. |
| Notes and environments browser | working tree | passed | Four Notes groups plus 12 existing environment groups with explicit API/SSE fixtures. Slow saves, shortcuts, continued edits, failure/retry, late responses, long notes and 320/390/1024 px themes; note screenshots reviewed. Environment controls also passed their existing mobile checks. |
| Initial real checker attempts | working tree | failed | The checker initially used ordinary Run reads and an unscoped trajectory path for a warm step. Corrected to the warm status endpoint and declared per-step output path; containers were confirmed cleaned. |
| Real Docker development check | working tree | passed | Final code: ordinary Run and warm close through actual daemon, authenticated HTTP, cached CPU Docker, hardware admission and native ATIF import. A bounded pause before real trajectory conversion allowed concurrent note/folder writes. Both retained annotations, usage and fixture trajectory; containers removed, leases released, no home-labelled leftovers. No Agent/model call. |
| Full pnpm verify | working tree | passed | Final exit 0: formatting/lint, types, boundaries, Python syntax, 1,882 tests (49 scripts + 1,465 Orbit + 368 Web), 53 skips and Web/CLI builds. Existing presentation-size and bundler warnings remain. |
| Agent/model evolution outcomes | working tree | not_run | These are lifecycle/UI checks with synthetic development evidence, not model capability or order-effect experiments. |

## Next / open issues
Next audit: late Run-detail reads and mutation responses. Notes remain an explicit overwrite API; this adds no multi-writer merge protocol or draft persistence across navigation/reload.
