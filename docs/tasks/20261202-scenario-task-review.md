# Review and edit complete practice definitions
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Make every generated task inspectable before freezing a scenario and let users adapt the complete definition without a clipboard round trip.

## Changes
- Replace the first-three-task sample with searchable five-task pages covering the complete preview.
- Expand each task's input files and private reference outputs separately; mount file contents and full JSON only when opened.
- Edit the normalized preview directly as an import draft, retaining provenance, benchmark name and destination. Revoke the old preview and require a new one before creation.
- Keep task content as literal text, bound file viewports and adapt controls to mobile themes and keyboard navigation.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial reproduction | d055deb | passed | Real Chromium on an outside-checkout copy of the committed Web: a 12-task production preview exposes only three task summaries, no task search and no direct edit action. API transport is synthetic; no Docker/model. The isolated baseline had a font allow-list warning; this is not a layout validation. |
| Focused Web checks | working tree | passed | 9 existing scenario tests, Web types and Biome passed. |
| Task review browser | working tree | passed | Six real Chromium checks with production preview normalization and synthetic API/create: reach task 12, inspect literal input/reference contents, search/reset, mobile themes, direct edit/focus, refresh and new digest bound to creation. No Docker/model. Initial harness setup omitted required template kind; fixed the fixture before checking product behavior. |
| Existing scenario browser | working tree | passed | 16 existing real Chromium / synthetic API checks for registration, recovery and completion focus. Keyboard Tab now reaches the new search field. |
| Full pnpm verify | working tree | passed | Complete rerun passed: format, lint, types, boundaries, 1729 tests passed / 43 conditionally skipped, build. The prior verification process ended with exit 143 without a completion receipt and was not counted as passed. |
| Docker/model execution | working tree | not_run | Authoring-only Web change; execution and calibration paths unchanged. Browser API/create responses are explicitly synthetic. |

## Next / open issues
This changes scenario authoring only. It does not establish task solvability or measured evolution gains; independent calibration and held-out evaluation remain required.
