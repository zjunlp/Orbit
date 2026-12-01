# Surface Docker namespace and system diagnostics
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Make environment permission failures discoverable before long experiments and expose the existing daemon diagnostics in Web with clear retry and stale-report behavior.

## Changes
- Detect Docker user-namespace remapping and rootless mode without launching a container or changing permissions; reuse one bounded info query for namespace and storage checks.
- Show node-scoped warnings in local Docker preflight; distinguish unverified output writes from a tested failure, and correct the UID-mapping guidance.
- Show all doctor checks in Settings, prioritizing failures/warnings, with retry and dated retained reports. Missing host-mounted Agent CLIs now produce warnings without failing unrelated checks.
- Fix narrow Settings layouts for long storage paths, CLI hints and browser-notification controls.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial regressions | 7427dec + tests | failed (expected) | Five missing diagnostic cases reproduced with explicit Docker replies and real doctor/preflight/SQLite; remote-scope case passed. |
| Missing Agent regression | working tree before warning fix | failed (expected) | An unavailable host CLI was incorrectly labelled passed. |
| Targeted suite | working tree | passed | 23 diagnostic/private-state checks, including malformed reports, timeout, local/remote scope, missing Agent and one shared info query. Docker/tool replies are explicit doubles. |
| Real Docker write check | working tree | passed | Read actual Docker metadata and preflight without creating Runs, then run one ordinary task-owned CPU container: output artifact, parsed metric, success, cleanup done, released lease and absent container. Cached image, no external network/model or host permission changes. |
| Initial Chromium check | working tree before responsive fixes | failed | Existing storage and notification layout overflowed at 320 px. Fixed wrappers, wrapping and mobile columns. |
| Chromium recheck | working tree | passed | Four browser groups with explicit API replies: initial failure/retry, ordered findings, retained stale reports, recovery/empty reports and 320/390/1024 px light/dark layouts. No write requests or page errors; screenshots reviewed. |
| Full pnpm verify | working tree | passed | Format, lint, types, boundaries, 1796 tests and production builds; 48 opt-in checks skipped. |
| Actual remapped/rootless host compatibility | working tree | not_run | Requires a matching Docker host; mode branches use explicit replies. Normal Docker write evidence does not validate those configurations. |

## Next / open issues
Automatic UID/ACL adaptation is not implemented. Diagnostics do not modify ACLs or daemon configuration; worker-specific mode checks must run on the execution node. Continue broader scheduling and workflow review in the next iteration.
