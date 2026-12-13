# Evaluation core refactor: audit, Harbor runtime pilot and first cleanup
branch: refactor/evaluation-core · status: in_progress · updated: 2026-12-13

## Goal

Audit the whole repository, then turn the target architecture into verified code module by module. The plan and audit conclusions live in [refactoring.md](../refactoring.md). This record covers phases 0–1: baseline, official Harbor runtime feasibility, and the first safe cleanup.

## Changes

- **Compose in process Runs** (`runs/shim-compose.ts`, `runs/shim.ts`). For `docker compose up/create/run`, the shim reads the resolved model (`docker compose config --format json`) and adds one override file. It labels every service, owned network and volume with `orbit.parent/orbit.home`, binds GPU requests to leased UUIDs (CDI device names or `device_ids`), and sets `NVIDIA_VISIBLE_DEVICES=void` for services without GPUs. It refuses GPU requests outside the lease and declared limits that do not fit the lease. Unlimited services count as 1 CPU / 1 GB. `RunSpec.composeProjects = sequential` refuses to start a project while an earlier project of the Run still has containers. Calls without `-f` use `COMPOSE_FILE` or the default file in the project directory; anything else is refused, never left untracked.
- **Harbor module split** (`bench/harbor/`). The old file is now split into `task.ts` (task.toml model), `compose.ts`, `orbit-runtime.ts` (Orbit's TS runtime: specs, reward, review), `index.ts` (the adapter) and `extensions.ts`. Organisation-specific behaviour (Embodied First Exam tags/identity/MetaWorld+ trajectory; TextArena recorder and conversation) is keyed by the task's `[task] name` organisation. The generic adapter names no benchmark.
- **Verification ownership** (`contracts.TrialVerification {by: orbit|runner, environment: shared|separate}`). Every new Trial records it. An adapter's solve reply may declare `verification: {by: runner}`; the TrialMachine then scores from the solve Run and starts no verify Run. Rescore is refused for such trials. `classify` treats an Orbit deadline on a runner as `infra`.
- **Official Harbor runtime** (`bench/harbor/official-runtime.ts`, `assets/python/orbit_harbor_trial.py`). Selected at registration with `-c runtime=official -c harborPython=<abs path>`. Each Orbit Trial is one process Run running one official `Trial.create()` / `trial.run()`. The lease is the larger of the agent environment (with compose sidecars and Harbor's egress sidecar) and the separate verifier environment, plus 1 GB for the runner. Results are imported conservatively: exceptions Harbor does not classify, or without a valid reward, are invalid; the verifier mode must match the task. Methods: oracle and empty. CLI Agents are refused until the credential connector exists.
- Process Runs with compose projects count toward `maxConcurrentDockerRuns`.
- **Performance**: the runner keeps Harbor-built images (`delete=False`; Orbit removes containers, networks and volumes by label). The docker shim imports dependency-free label/path modules (`executor/labels.ts`, `harness/paths.ts`).

## Validation

Real checks ran on prompt (Docker 29.8.0, Compose v5.5.1, CDI, 4× RTX 3090) with an isolated daemon (`ORBIT_HOME` under `/disk/disk_20T/wangxuehai/orbit-harbor-pilot`), Harbor 0.27.0 built from the local checkout `fc5ab8eb` into its own venv, and disposable task fixtures. They touched only Orbit-labelled resources created by these checks.

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Baseline `pnpm verify` | 3905c4ff | failed (pre-existing) | `pnpm check` passed. Of 1494 tests, 1 failed: the embodied adapter's Python tests import `websockets`, which is missing from the host Python. That is an environment issue, not a code failure. Build not reached |
| Unit/contract tests after each commit | 9d78d174 | passed | 1503 tests; the same single environment failure |
| Shim on real Docker: labels, CDI GPU binding, sidecar `void`, sequential gate, cleanup | d7fc34e1 | passed | Direct shim invocation; one alpine project |
| Official Trial, separate verifier, oracle/empty | 9d78d174 | passed | 1 / 0, valid, cleanup done. TS runtime on the same task: 1 / 0 |
| Official Trial, verifier needs internet (hello-alpine) | 9d78d174 | failed (environment) | Containers have no internet here, so `VerifierTimeoutError` → invalid `scorer_error`, not a zero |
| Cancel during agent phase | 9d78d174 | passed | Harbor did not stop within 10 s; Orbit removed 1 container + 1 network by label, then released the lease; trial `unknown` |
| Daemon stopped mid-trial and restarted | 9d78d174 | passed | Process re-attached; trial valid 1; cleanup done |
| Unreleased earlier environment (injected labelled container) | 9d78d174 | passed | Verifier environment refused; trial invalid/infra; leftover cleaned |
| GPU official Trial | — | not_run | All 4 GPUs busy with non-Orbit processes |
| CLI Agent on official runtime | — | not_run | Connector not implemented |
| Compose sidecar task with build-time apt | — | not_run | Builds have no internet in containers here |
| Timing, trivial separate-verifier task | a9ca993e | measured | Official: 110 s (delete=True) → 84 s (keep images) → 62 s (light shim). TS runtime: about 6 s solve + 4 s verify |
| `pnpm verify` on branch head | — | not_run yet | Run before handoff |

## Next / open issues

1. Phase 2: extract `bench/planning.ts` from `BenchService.createSubmission`; add exact content identity (Agent definition digest, mount content digests, check before launch) without rewriting `revision`.
2. Phase 4 connector: Agent definitions declare their Harbor agent name and credential mapping, so the official runtime can run CLI Agents (Codex first). Then the Harbor column of the eight-combination matrix.
3. Phase 3: report-pinned evidence selection for trajectory export and the SDK; a retryable pending state for report publication.
4. Official runtime coverage: multi-step tasks (`concurrent` compose mode), healthcheck/MCP/skills (currently unsupported because the task parser is shared with the TS runtime), regrade.
5. Pending user confirmation: removing the dead public exports listed in refactoring.md §3.2, and the legacy Warm migration path.
6. Mainline B P0: extract scheduling policy functions from `RunService.schedule`.
