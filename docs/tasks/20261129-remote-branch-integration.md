# Integrate native evaluations and run hardening

branch: fix/merge-remote-20261129 · status: completed · updated: 2026-11-29

## Goal

Integrate the pending remote changes into main, preserve both source histories, and verify the combined implementation.

## Changes

- Merge PR #23 (`c1602c3`): native policy creation and copying in Web, frozen resource review, recording timelines and stop causes, RoboTwin EGL support, and packaged adapter permissions.
- Merge PR #25 (`9b0f46e`): validate execution-node auth networking before persistence, reject adapter-owned `after.passEnv` and verifier after phases, and handle log-tail errors in CLI/Web/Feishu.
- Resolve the older PR #25 against the current Agent registry, adapter tools/wrappers, GPU role allocation and start limits. Reuse the existing `signed()` log-offset parser and update regression fixtures to current contracts.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial `pnpm verify` and Python SDK attempts | Integration tree | failed | Python test dependencies were missing; subsequent checks use an isolated environment populated from the local package cache. No source workaround. |
| `pnpm verify` | `6058b24` | passed | 49 script, 1,071 core and 210 Web tests passed; 32 declared core skips. Format, types, boundaries and builds passed with existing size/bundling warnings. |
| Python SDK discovery | `6058b24` code | passed | 211 tests, one declared skip for an optional official RoboDojo checkout. Unit, synthetic-evidence and local transport checks. |
| Embodied adapter discovery | `6058b24` code | passed | 90 tests, six declared skips requiring published Galaxea weights or the pinned SeeNav policy image. |
| `pnpm smoke:package` | `6058b24` code | passed | Installed tarball, executable adapter entries, CLI/exports, isolated daemon HTTP, Web/assets/licenses; doctor passed 19 real checks. |
| Real daemon and CPU Docker smoke | `6058b24` code | passed | Dummy auth networking conflicts returned HTTP 400 without Run records. Offline CPU container completed; tail API, Orbit labels, limits, cleanup and lease release verified. No model call. |
| GPU/real simulator rerun and live Feishu | Integration tree | not_run | No prepared RoboTwin image for a bounded rerun; retained source PR evidence. Feishu uses an explicit fake API test; no live message was sent. |

## Next / open issues

- Refresh native benchmark registrations when deploying the updated adapter. Existing SDK-pinned policy images must match the evaluator SDK.
- Source PR limits remain: legacy VIMA stop evidence can be ambiguous; shared-GPU restrictions can look too strict in Web; copying a policy job to an ordinary environment can select the empty baseline.
