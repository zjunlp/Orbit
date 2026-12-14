# Official Harbor preparation and native bridges
branch: codex/harbor-migration · status: completed · updated: 2026-12-14

## Goal
Move the four direct routes and three bridges to official Trials without changing existing registrations or the 58 native integrations.

## Changes
- Require a version-checked Harbor Python for generated registrations. Manual Harbor registration accepts an explicit legacy comparison. No runtime fallback.
- Record supported TextArena games on the game service. EFE host namespace access remains opt-in.
- Preserve FrontierSWE oracle conditions and native validity, WANDR's twelve metrics and RLE's image pins, grader errors and submission evidence.
- Pass registered verifier variable names to the trusted process runner. The Agent uses its own handoff.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Built CLI and preparation | Harbor 0.27.0 | passed | Seven pinned sources prepared and enumerated through an isolated daemon. Incomplete EFE submodules were rejected. A complete independent checkout passed. |
| Terminal-Bench | Harbor 0.27.0 | passed | [Git controls](20261214-benchmark-routes.md) plus the corresponding two Hub 4.0 revision 4 packages. Both lock digests matched the Hub. Results agree on this sample only. |
| TextArena | Harbor 0.27.0 | passed | Single-player controls, game logs and conversation artifacts read through the API. Local converter image with preloaded NLTK data. Empty play records an incomplete conversation. |
| EFE discovery | pinned source | passed | All 2,260 tasks need host namespace consent. With simulated consent 694 still require independent GPU roles. |
| EFE simulation | pinned source | not_run | No shared host namespace access. MetaWorld+ journal import has fixture coverage. |
| FrontierSWE | Harbor 0.27.0 | passed | CPU reference and empty on `dart-style-in-haskell`. Native validity and independent verifier checked. A mixed GPU model task remains unsupported. |
| WANDR source build | Harbor 0.27.0 | failed | Package download timeout followed by environment startup timeout. Both Trials invalid with cleanup confirmed. |
| WANDR prepared image | Harbor 0.27.0 | passed | Two original empty graders, including the failed build's task, retained all twelve metrics. All task environment Git trees match. |
| RLE-Bench | Harbor 0.27.0 | passed | Task08 met the original oracle regression floor and empty expectation. Both runs retained the 24 rubric items in solve evidence. Task07 and other environments were not run. |
| Reports and cleanup | isolated daemons | passed | Selected trials, Run IDs, verification modes, verdicts and reward evidence checked. All validation Runs reached confirmed cleanup. |
| Verifier settings | synthetic CPU task | passed | A shared verifier saw the test variable and the solution did not. An initial separate image ran its own bundled tests and was unsuitable for this check. |
| Paid judge, model and GPU trials | — | not_run | Require external services or dedicated hardware. |
| CI equivalent | migration branch | passed | `pnpm verify`, embodied SDK, package smoke, Python build, twine and wheel smoke. Unit tests include explicit doubles. |

## Next / open issues
Migrate existing registrations under new names after comparing controls, method coverage, native metrics and evidence.
For manual external adapter registrations, set `runtime=official` explicitly. No stored configuration or historical job was rewritten.
Keep TS for frozen jobs and explicit comparisons until old registrations, replay needs and regrade dependencies are covered.
The retirement scope is the TS executor. Compose parsing, lease calculations, error classification and historical report readers remain shared.
