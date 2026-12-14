# Evaluation core refactor: audit, Harbor runtime pilot, framework reshaping and merge gates
branch: refactor/evaluation-core · status: in_progress · updated: 2026-12-14

## Goal

Audit the whole repository, then turn the target architecture into verified code module by module. The plan and audit conclusions live in [refactoring.md](../refactoring.md). This record covers phases 0–1 (baseline, official Harbor runtime feasibility, first cleanup) and the framework phases A–C: historical cleanup, reshaping the code into the four logical layers, and fixing or rejecting the wrong-result paths the OSB review found.

## Changes

- **Compose in process Runs** (now `executor/process/compose.ts`, `executor/process/shim.ts`). For `docker compose up/create/run`, the shim reads the resolved model (`docker compose config --format json`) and adds one override file. It labels every service, owned network and volume with `orbit.parent/orbit.home`, binds GPU requests to leased UUIDs (CDI device names or `device_ids`), and sets `NVIDIA_VISIBLE_DEVICES=void` for services without GPUs. It refuses GPU requests outside the lease and declared limits that do not fit the lease. Unlimited services count as 1 CPU / 1 GB. `RunSpec.composeProjects = sequential` refuses to start a project while an earlier project of the Run still has containers. Calls without `-f` use `COMPOSE_FILE` or the default file in the project directory; anything else is refused, never left untracked.
- **Harbor module split** (now `bench/adapters/harbor/`). The old file is now split into `task.ts` (task.toml model), `compose.ts`, `orbit-runtime.ts` (Orbit's TS runtime: specs, reward, review), `index.ts` (the adapter) and `extensions.ts`. Organisation-specific behaviour (Embodied First Exam tags/identity/MetaWorld+ trajectory; TextArena recorder and conversation) is keyed by the task's `[task] name` organisation. The generic adapter names no benchmark.
- **Verification ownership** (`contracts.TrialVerification {by: orbit|runner, environment: shared|separate}`). Every new Trial records it. An adapter's solve reply may declare `verification: {by: runner}`; the TrialMachine then scores from the solve Run and starts no verify Run. Rescore is refused for such trials. `classify` treats an Orbit deadline on a runner as `infra`.
- **Official Harbor runtime** (`bench/adapters/harbor/official-runtime.ts`, `assets/python/orbit_harbor_trial.py`). Selected at registration with `-c runtime=official -c harborPython=<abs path>`. Each Orbit Trial is one process Run running one official `Trial.create()` / `trial.run()`. The lease is the larger of the agent environment (with compose sidecars and Harbor's egress sidecar) and the separate verifier environment, plus 1 GB for the runner. Results are imported conservatively: exceptions Harbor does not classify, or without a valid reward, are invalid; the verifier mode must match the task. Methods: oracle and empty. CLI Agents are refused until the credential connector exists.
- Process Runs with compose projects count toward `maxConcurrentDockerRuns`.
- **Harness connector for the official runtime.** CLI methods ask for the Agent through `agentTask.wrapper` with an instruction sentinel, so Orbit renders the Harness argv, auth, bundle and network exactly as for its own runs. Process Runs with `auth` get `$ORBIT_AGENT_HANDOFF` (CLI mounts, Agent home, non-secret env, private secret file, PATH dirs). The runner's `orbit` Harbor agent uploads CLI and home, sources credentials from a private file that it removes before the Agent starts, runs with Harbor's instruction and copies the home back. Orbit's session, ATIF and Agent-failure checks then apply unchanged.
- **Official aggregation** declared by the Harbor adapter (Harbor mean reward, a missing reward counts 0) and by the `bench init` template, so the evaluation SDK accepts their reports.
- **Exact identity** (`MethodRevision.identity`, `harness/identity.ts`, `lib/path-digest.ts`). This is a content digest of the definition, host CLI bytes, bundle, settings, candidate source and mount contents; the reasons are listed when it is inexact. `expectedIdentities` / `--expect-identity` reject a different or inexact identity. `Mount.digest` pins candidate mounts, and launch re-checks them before the container starts.
- **Evidence by report revision.** Trajectory export takes `reportRevision` (`--report`) and uses the solve and scoring that revision adopted. The SDK accepts the latest revision only when it covers the current trials, and lists files from that revision's Runs. A failed report write is retried every 30 s and on read.
- **Runtime-aware task support.** Problems the official runtime handles itself (multi-step, healthcheck, MCP, skills, users, allowlist networks, compose verifiers, untranslated compose keys) only limit the Orbit runtime. Multi-step separate verification leases agent plus verifier environments and runs compose `concurrent`.
- **Start gate for environment starts.** Process runs with compose projects count as starting until their first `compose up` succeeds.
- **Planning module.** `bench/planning.ts` now holds configuration resolution (method checks, Policy binding, lineage, revisions, identities and pinned expectations) that used to be inline in `BenchService.createSubmission`.
- **Job timeline** (`GET /bench/jobs/:id/timeline`, `orbit bench timeline`): per Run, the requests, peaks, timestamps, queue/start/run/cleanup seconds and wait reasons.
- **Performance**: the runner keeps Harbor-built images (`delete=False`; Orbit removes containers, networks and volumes by label). The docker shim imports a dependency-free layout module (`executor/layout.ts`).

- **Framework reshaping (phase B).** L4 execution backends moved to `executor/` behind `ExecutionHost`; `RunService` lost its forwarders and keeps three seams (`launch`, `localBlocker`, `startCheck`); scheduling policy is `runs/scheduler.ts`. `bench/` is the Evaluation Engine (`planning.ts` freezes a submission, `run-spec.ts` composes RunSpecs), `bench/adapters/` the adapter side (run as `orbit __adapter`), `bench/library/` the Benchmark library (`BenchmarkLibrary`). Method revisions, identity and Policies live in `harness/`; trajectory packaging in `sessions/export/`. `contracts/bench.ts` and `cli/bench.ts` are split by responsibility; internal re-export forwarders and stale boundary rules are gone. The boundary checker enforces `module/sub` keys.
- **Merge gates (phase C, from the OSB review).** A solve adopted after a restart keeps its runner verification (tag on the solve Run). Runner-verified solves keep the adapter's Run limit under `--timeout` and resources-file budgets. The official runner reports every recorded Harbor exception (steps included) and `reward_valid`. `BenchTask.methodLimit` and `BenchCapabilities.solveBackend` reject unsupported official combinations at submission; harbor-suites rejects `runtime=official`, scores FrontierSWE through the translated request and awaits its handler; RLE-Bench drops the inherited Harbor official rule. Identity covers the profile endpoint; `RunSpec.agentPin` stops a start whose Agent changed; `--expect-identity` cancels a job an older daemon created without the pin. Report-revision exports refuse verdicts judged again in place; the SDK retries a missing first report. The shim refuses GPU access around the reservation and gives concurrent environments different cards; the official runtime rejects differing agent/verifier `gpu_types`.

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
| Custom Harness (scripted, no model) via connector, official vs Orbit runtime | ce7cf5e2 | passed | Both score 1. Same session record; credential delivered; no secret in the run dir; secret file removed |
| SDK on Harbor and native benchmarks | 2952b1cc | passed | Same revision as the CLI jobs; failed before the official rule was declared |
| Exact identity across entries; in-place change of the Harness script | 7236edc0 | passed | CLI/native and SDK/Harbor: same exact identity. After an in-place edit the revision is unchanged but the identity differs, so a pinned submission is rejected; restored content is accepted |
| H₁ retest | 7236edc0 | passed | SDK produced H₁ (Harness + Skills bundle) on native; a CLI retest on official Harbor pinned to its identity scored valid 1 with the bundle in the Agent home |
| Unit: report-pinned selection, repair of an unpublished revision | 9174052c | passed | R1 (verify-1 invalid) and R2 (rescored, valid) export their own verdicts |
| SDK evaluate after the change | 9174052c | passed | Native and Harbor: report revision 1; artifacts from report entries |
| Official coverage beyond the TS runtime | 11807d28 | passed | hello-multi-step-simple/advanced and separate-verifier-multi-step score 1 (TS runtime: unsupported); hello-user, hello-workdir 1; environment-env-multi 1 with empty |
| hello-healthcheck on official | 11807d28 | failed (environment) | Its image build runs apt-get; build containers have no internet here. Classified invalid/infra |
| Start gate | 0aafa313 | passed | 6 official trials with ORBIT_MAX_STARTING=2: admitted in pairs with the queue reason, all valid 1. Before the fix, 7 concurrent starts produced one EnvironmentStartTimeoutError |
| Timeline on real jobs | b74c0fc2 | passed | 6 concurrent official trials: queue 16–33 s behind the start gate, run ≈137 s, peak 0.24 GB vs 4 GB requested. TS runtime on the same task: run 3.5 s + 2.1 s |
| Codex (real model) on official runtime | — | not_run | Needs the user's credentials and model calls; containers here have no internet. Requires authorization and a network route |
| Compose sidecar task with build-time apt | — | not_run | Builds have no internet in containers here |
| Timing, trivial separate-verifier task | a9ca993e | measured | Official: 110 s (delete=True) → 84 s (keep images) → 62 s (light shim). TS runtime: about 6 s solve + 4 s verify |
| `pnpm check` on branch head | 1027fe46 | passed | Format, lint, types (orbit, web, examples), boundaries, Python syntax |
| `pnpm test` on branch head | ad6badf4 | failed (pre-existing environment) | scripts 7/7 passed. orbit: 1463 passed; the only failure is the embodied adapter's Python tests, which need `websockets`/`numpy` in the host `python3` (same failure at 3905c4ff). Web (run separately, because `pnpm -r` stops at the first failing package): 283/283 passed. 9174052c had broken `scripts/evaluation-sdk.test.ts` (report fixtures without entries); fixed in ad6badf4 |
| `pnpm build` on branch head | 1027fe46 | passed | Runner script packaged in `dist/assets/python` |
| No leftover pilot resources | 1027fe46 | passed | No containers, networks or volumes with the pilot home label |
| `pnpm check`, scripts, web, build after each phase-B commit | f560d0cf | passed | Boundaries enforce the new layers; orbit tests: the same single environment failure; web 283/283 |
| Real Docker after the L3/L4 split | 97cbdebb | passed | `e2e.docker` 10/10, `checkpoint.docker` 6/6, startup capacity, remote cleanup |
| Gated real Docker tests before the split | 3905c4ff, 4f592134 | failed (pre-existing) | `startup-capacity` asserted an old ledger shape (fixed in fa85076e); `bundle-install` needs a `codex` CLI on the non-interactive PATH (environment) |
| Built-in Harbor adapter from the bundled CLI | 40df0084 | passed | `orbit __adapter harbor tasks` lists a fixture task |
| B1: restart adopts an unlinked runner solve | 69858cf3 | passed | Unit test fails without the fix (verification lost) |
| Time budget on official solves | 741c5bf1 | passed | Run limit 37 / 33 min for 10 / 6 min budgets (was 10 / 6) |
| Multi-step step-2 verifier timeout, real official Trial | e3975c5f | passed | Harbor reward 1.0, no trial-level exception, `reward_valid` false → invalid / scorer_error; plain multi-step task valid 1; also checked with real Harbor result models |
| Agent pin at start, real pilot | ec069613 | passed | Bench solve Runs carry `agentPin`; a Run with a different CLI digest failed before start, cleanup done, lease released |
| Concurrent compose projects, real shim with CDI | 4eb506d8 | passed | Two projects got GPU0 / GPU1; a third and a privileged service were refused; no leftovers (containers only slept) |
| FrontierSWE scoring through harbor-suites | 4eb506d8 | not_run | Needs the pinned FrontierSWE checkout, not on this machine; only the runtime rejection is tested |

## Next / open issues

1. Phase D, module by module: Agent/Harness (connector passes MCP/Skills; install-kind Agents on process Runs), Benchmark/adapters, Evaluation Engine (Attempt as an entity), Harbor runtime (GPU tasks; calibration against official results per family before retiring the TS runtime), evidence (explicit report publishing instead of GET backfill; timeline sidecars and environment-ready time), RSI SDK, scheduling (M1 replay and effective reservations).
2. Codex rows of the eight-combination matrix and model-start failures on the official runtime: need authorization to use the user's credentials and a container network route to the model API.
3. Unchecked: a non-root Agent user reading the root-owned 0600 env file inside official Trials; two-machine placement; GPU official Trials (GPUs busy with other users' work).
4. Pending user confirmation: removing the dead public exports listed in refactoring.md §3.2, and the legacy Warm migration path.
