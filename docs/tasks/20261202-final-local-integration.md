# Integrate local reliability and HarnessGrad task changes
branch: fix/integrate-local-final-20261202 · status: completed · updated: 2026-12-02

## Goal
Merge the outstanding resource, benchmark and Web improvements with native HarnessGrad per-task execution, verify the combined tree and publish the reviewed integration.

## Changes
- Retain both histories: resource measurement/sizing evidence, benchmark registration/recovery/history, bundled guides and Web usability; native HarnessGrad tasks use existing process Runs and submission recovery.
- Complete the pending benchmark configuration alias count fix before integration.
- Resolve documentation conflicts by keeping both guide indexes, current resource/Web behavior and the per-task HarnessGrad description; retain both installed-package checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Pending catalog fix | `7bb8a3f` | passed | 2,104 tests, 54 conditional skips; real CPU tutorial and built Web: two aliases counted once, four cleaned Runs, zero leases |
| Combined `pnpm verify` | merge working tree | passed | Formatting, lint, types, boundaries, Python syntax and build; 2,108 tests (50 scripts + 1,656 Orbit + 402 Web), 54 conditional skips |
| Embodied Python SDK | merge working tree | passed | 211 tests discovered, one optional-dependency skip |
| Installed package | merge working tree | passed | Offline tarball install; CLI/npx, exports/types, daemon HTTP/Web, 63 bundled guides, HarnessGrad SDK imports/assets and 20 real doctor checks |
| Native fixture setup | temporary harness | failed | Initial isolated daemon omitted its CLI shim; no Runs created. Corrected the check fixture before the passing control below; no product change |
| Native HarnessGrad lifecycle | merge working tree | passed | Six real CPU Runs: two parallel caller-owned rounds, Docker service verification, request replay/conflict and active cancellation; all cleanup done, zero leases. Explicit offline actors, no model calls |
| Live model / GPU performance | merge working tree | not_run | Integration validation does not claim native benchmark quality or model improvement |

## Next / open issues
Existing product gaps and validation boundaries remain in docs/status.md and feature records.
