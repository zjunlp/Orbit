# Retire six built-in RSI workflows

branch: refactor/simplify-rsi-eval-core · status: completed · updated: 2026-12-07

## Goal

Retire Warm, Scenario, Curricula, Gate, Evolver and Transfer Matrix while retaining all other existing
features. Restore configuration history and submission guards across contracts, API, CLI, Web and tests.

## Changes

- Remove the six workflows' dedicated modules, CLI/API/client/Web entrypoints, skills, guides, scripts
  and tests. Keep task splitting, resources, both HarnessGrad integrations, notifications and catalog.
- Restore configuration history/lineage, Configurations and `/methods`, source/evidence forms,
  expected-revision guards, comparison assertions and browser coverage. Remove only their RSI links.
- Preserve historical Warm metadata, Scenario registrations/snapshots and evidence tables. Reject new
  retired inputs and execution; add an upgrade boundary that triggers the existing validated backup.
- Cancel legacy Warm and Scenario work through existing lifecycles before recovery, including unlinked
  solves from previously cancelled jobs. Release leases after confirmed cleanup; retain legacy token semantics.
- Align bilingual READMEs, architecture, inventory and upgrade guidance. Clear stale generated skills
  when packaging, and check that only the two retained skills and supported commands are distributed.

## Validation

Validation covers this cleanup on parent `dd60477`; no release was published. Final diff review
changed only documentation and ran two additional browser checks; application and test code is unchanged
since the completed full verification.

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | working tree | passed | 1,707 tests passed (6 scripts, 1,425 core, 276 Web), 46 opt-in tests skipped. Format/lint, types, boundaries, Python syntax and builds passed. Declared CI Python dependencies used in a temporary venv. Existing presentation-size/build warnings remain. |
| Historical storage, recovery and configuration guards | working tree | passed | Backup/read-update-save preserves metadata and evidence; HTTP/CLI reject stale revisions before creating jobs; running/cancelled Scenario recovery sets cancellation on unlinked solves. Agent execution/version checks in unit fixtures are explicit doubles. |
| Docker submission/restart and Warm retirement | working tree | passed | Two real checks with private daemons. Legacy metadata was added to a real live Docker Run and queued record; restart cancelled both, removed the container, released the lease and preserved an ordinary control Run. This does not run an old Orbit binary. |
| CPU admission and configuration bundle installation | working tree | passed | Two real Docker checks: CPU accounting/admission and native Codex CLI bundle bytes/version. No model inference. |
| Chromium browser checks | working tree | passed | Seven scripts: configurations, launch export, page loading, GPU-memory UI, benchmark onboarding, resource usage and task files. Page loading/onboarding used real private daemons; the other five used explicit HTTP/SSE fixtures. UI checks do not prove GPU execution. |
| `pnpm smoke:package` | final build | passed | Temporary installed CLI/npx, public exports/types, daemon HTTP, Web, all 63 benchmark guides, retained skills, retired-command absence, assets and licenses. |
| Python smoke, initial dependency download | final build | failed | The 61 MB Node wheel download hit the check's 180-second timeout. Completed the download separately and verified its SHA-256 against PyPI metadata. |
| Python packaging and `pnpm smoke:python`, local dependencies | final build | passed | Wheel/sdist built; real pip and uv tool installation exercised the packaged runtime and cleanup offline using downloaded dependencies in a temporary wheelhouse. |
| Current docs and entrypoint audit | working tree | passed | Local links/anchors and 88 inventory commit references checked; browser script targets exist; status remains within 40 lines; diff whitespace clean. Four restored configuration files no longer have staged deletions. |
| Full diff review before commit | cleanup on dd60477 | passed | All 200 changed paths reviewed; 126 deletions belong to the six workflows. Mixed contracts, API/CLI/Web modules, packaging and tests retain shared behavior. Key retained resource/execution, auth/Agent, notification/worker, HarnessGrad, configuration/task-file modules and presentation assets were compared byte-for-byte with the parent. No collateral functional removals found. |
| GPU execution, live-model and two-machine checks | working tree | not_run | No such experiments launched for this cleanup. Default opt-in cases remain skipped; the real retirement check uses CPU Docker. |

## Next / open issues

The complete diff is reviewed for commit. Publishing remains a separate step. Known retained product
gaps remain listed in `docs/status.md`; no implementation work remains for the six-item cleanup.
