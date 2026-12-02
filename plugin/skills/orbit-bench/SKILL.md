---
name: orbit-bench
description: Integrate a benchmark into Orbit and size its tasks — write an adapter executable for a benchmark Orbit does not know (any format, no Orbit rebuild), write or update its resources.json (GPU / memory / CPU / timeout per task), and validate it. Use when asked to make a benchmark runnable with `orbit bench`, to decide per-task resources, or to act on `orbit bench usage`.
---

# Orbit bench: adapters and task resources

Orbit runs every benchmark trial as a **solve** run (the method's Agent works on the task) and a
separate **verify** run (the benchmark's grader), and averages only scores it can trust. A
benchmark is connected through an **adapter**: a small executable that describes those two runs and
reads the score. Orbit is not modified or rebuilt. Read the
[adapter guide](https://github.com/zjunlp/Orbit/blob/main/docs/guides/bench-adapter.md);
[ResearchClawBench](https://github.com/zjunlp/Orbit/tree/main/examples/bench-adapters/researchclawbench)
is a complete example. In a checkout these are `docs/guides/bench-adapter.md` and
`examples/bench-adapters/researchclawbench/`.

Use `orbit` when it is on PATH. Otherwise replace `orbit` in the commands below with
`npx -y @zjunlp/orbit` (requires Node.js 24.18+ in the 24.x line); no source checkout is needed
to use the CLI. Run `doctor` before the first benchmark job.

Discover existing integrations with `orbit bench catalog`; use `orbit bench catalog <family>`
for protocol profiles, support scope, verification sources and local setup facts. Registration does
not establish resource readiness or calibration. For an already supported benchmark, continue with
`orbit bench resources <family>` and
`orbit bench prepare <family>`. This downloads official resources, reuses local paths with
`--reuse RESOURCE=PATH`, and lists authorization or native environment prerequisites.
Follow `orbit logs <run> -f`, then check `orbit bench preparation <run>` for registration
and next steps. Preparation is distinct from calibration. The installed package carries
these adapters and helpers; see the [resource guide](https://github.com/zjunlp/Orbit/blob/main/docs/guides/benchmark-resources.md).

For a new integration, `orbit bench init <name> <directory>` generates a CPU synthetic tutorial
in a new directory through the daemon; `--template manifest` selects a trusted-runner manifest
instead of the default independent-grader adapter. It does not register or run anything. Follow its
printed `add-file`, `coverage` and `calibrate` commands, then the integration and validation steps
below. Tutorial calibration proves wiring only; replace the synthetic tasks and reuse the original
grader before claiming real benchmark validation. See the
[onboarding guide](https://github.com/zjunlp/Orbit/blob/main/docs/guides/benchmark-onboarding.md).

For an existing JSON definition, run `orbit bench add-file benchmark.json --check --json` to inspect
the normalized definition and full listing summary before writing the registration. Without
`--json`, human output shows the name, conflict status and coverage only. Checking executes the
adapter's task-listing code on the daemon host: use trusted definitions only. It does not create
registrations, jobs or Runs and does not prove calibration. After review, use
`orbit bench add-file benchmark.json --create-only` to reject a name conflict instead of replacing
an existing registration. These flags cannot be combined.

### Author new practice scenarios

For a new file-processing practice benchmark, use the trusted declarative scenario adapter:

```sh
orbit bench scenario preview --difficulty aggregate --tasks 6 --seed 1 --json
orbit bench scenario create practice-ledger /outside/practice-ledger --difficulty aggregate --tasks 6 --seed 1
orbit bench add-file /outside/practice-ledger/benchmark.json --create-only
orbit bench scenario calibrate practice-ledger --sample 3 --expected-digest SCENARIO_DIGEST
orbit bench scenario status JOB --json
orbit bench scenario latest practice-ledger --json
```

If creation's response is lost, inspect the original directory with
`orbit bench scenario inspect DIRECTORY --json`. This reads and verifies the existing frozen package
without Docker, package execution, file changes or registration. Review its actual name, path and
digest before the separate create-only registration; inspection does not prove which request created
it or that calibration passed. Never overwrite an existing package to recover it. The returned
preview includes private references and must not enter a solve or RSI editor.

Use the digest returned by creation. For recoverable calibration, generate and retain a UUID, then
add `--request-id UUID` with `--expected-digest`. Query an uncertain result with
`orbit bench submission UUID --json`; retry the same name, sample and digest under that UUID.
The original retained Job survives restart and later registration changes; new requests reject a
changed scenario version. Explicit deletion or consolidation that removes the Job ends recovery.

An Agent can author task instructions, input files and expected text/JSON outputs in a draft, then
use `preview FILE --json` and `create NAME DIRECTORY --file FILE`. Derive practice only from authorized
training evidence, and record sources in `provenance`. Creation pins an already available local image;
expected outputs enter only the verifier and explicit calibration controls. Do not mount the source
package into a solve or RSI editor. Changing inputs, references, image or grading requires a new
package/version. Empty, incorrect and reference-output controls validate grading; reference replay
does not independently prove that instructions are solvable. A passed calibration requires every
control and its independent rescore to be valid, with cleanup confirmed. Check the latest calibration
for the current package digest; a newer failed or running calibration is not replaced by an older
pass. Measure learning on separate frozen benchmarks. Web: Evolution → Scenarios provides the same preview, registration and calibration steps.

## 1. Study the benchmark first

Before writing anything, find out from the benchmark's own code and docs (and write it down for the
user in a few lines):

- Where the task list comes from, and which tasks cannot run (say why; never drop them silently).
- What the Agent receives (instruction text, files, working directory) and what it must produce.
- How the original grader runs: command, environment (Python, packages), inputs, where it writes the
  score, its scale, and its failure modes (missing output, API errors, internal errors).
- Whether a reference solution exists (`oracle`), and what an empty submission should score.
- Secrets the grader needs (API keys): they are passed by name with `--pass-env`, never stored.

Reuse the original code for instructions and grading instead of re-implementing it: scores must stay
comparable with results produced by the benchmark's own tools.

## 2. Write the adapter

Any language; usually one Python file with the standard library only. Orbit runs
`<adapter> tasks|solve|verify|score` in the benchmark directory, one JSON request on stdin, one JSON
reply on stdout; on error write stderr and exit non-zero. Each call must finish within 120 s: no
experiments or grading inside the adapter.

| op | reply |
| --- | --- |
| `tasks` | `{"tasks": [{"id", "title", "supported", "reason", "tags"}]}` |
| `solve` | `{"spec": run, "issues": []}` — request has `trial` (`task`, `method`, `seed`, `options`, `staging`, `timeoutMin`) |
| `verify` | `{"spec": run}` — request adds `solve.output` (host path of the solve run's `$ORBIT_OUTPUT`) |
| `score` | `{"score": n or null, "maxScore": m, "invalid": bool, "issues": [], "review": {...}}` — request adds `verify.output` |

`run` uses `orbit run` fields: `image` or `dockerfile`, `resources`, `mounts`
(`{source, target, mode}`), `env`, `network`, `workdir`, `collect` (container paths copied to
`output/collected/<path>`), `timeoutMin`, or `backend: "process"` with `command` for a host process.

Rules:

- For `codex` / `claude-code` methods the solve spec has `"agentTask": {"instruction": "..."}` and no
  `command`. Orbit builds the Agent CLI command, auth, bundle and network. Never write Agent CLI flags.
- Never set `name group params project snapshot auth agentBundle agent parentId priority passEnv`.
- `oracle` / `empty` get a plain `command`; without a reference solution, raise an error for `oracle`.
- Writable copies and mount points go under `trial.staging` (create directories before mounting).
  The benchmark checkout stays read-only; set `PYTHONDONTWRITEBYTECODE=1` for Python.
- Give `score` a `review` so the trial page shows the right things: `files` (`label`, `phase`
  solve|verify, `path` relative to that run's output, `kind` markdown|image|text|json|table),
  `items` (graded criteria: `criterion`, `score`, `maxScore`, `weight`, `reasoning`) and short
  `details`. Never send HTML or styles; unknown kinds need a `fallback` from that list.
- `invalid: true` only when the grader itself failed (API error, internal error, unusable model). A
  method that produced nothing gets a valid 0. Cancel, timeout, not-started and out-of-memory are
  judged by Orbit.

## 3. Write the resources file

Per-task solve resources live in one JSON file next to the benchmark (for example
`<benchmark>/orbit/resources.json`, under git), registered with `--resources`. It overrides what the
adapter asks for, so the adapter can keep simple defaults.

```json
{
  "version": 1,
  "default": { "cpus": 4, "memGB": 16, "gpus": 0, "timeoutMin": 240 },
  "tasks": {
    "Material_002": {
      "gpus": 1, "gpuMemGB": 12, "memGB": 32, "timeoutMin": 360,
      "evidence": "trains a GNN on CUDA in 3 of 3 earlier runs; peak RAM 21 GB; longest 3.9 h",
      "confidence": "medium"
    }
  }
}
```

- Fields: `cpus`, `memGB` (also the hard memory limit), `gpus`, `gpuMemGB` (minimum GPU memory
  size), `gpuReservationGB` (explicit shared peak in GiB per card), `timeoutMin`; `evidence`,
  `confidence`, `note` are for people. Unknown fields are errors. Omit the reservation to keep
  exclusive allocation; it is not a driver memory limit.
- List only tasks that differ from `default`, and only the fields that differ.
- `gpus: 1` only when the task really trains or infers on a GPU and would not finish on CPU;
  importing torch is not evidence. Memory: generous (too little kills the run); CPU: modest (too
  little only slows it). Timeout: longest known run × 1.5, rounded up to the hour.
- Every exception carries `evidence` (what was measured or seen, where) and `confidence`.
- Evidence sources, best first: `orbit bench usage` of earlier Orbit jobs; earlier runs of the
  benchmark's own tools (durations, CUDA use in code and logs, `Killed` / exit 137, input sizes);
  the task description.

## 4. Register and validate

```bash
orbit bench add <name> <checkout> --adapter /abs/path/adapter.py \
  --resources /abs/path/resources.json [-c key=value] [--pass-env JUDGE_KEY]
orbit bench tasks <name>                         # registration already listed them once
orbit bench run <name> -t <a few tasks> -m empty -n smoke   (and -m oracle if there is one)
orbit bench show <job>                           # empty: valid 0; oracle: full score
```

Then compare a sample with the original grader on the same outputs (an LLM judge varies between
calls: measure that spread first) and report the differences to the user. Only then run real
Agent methods. Editing the adapter or the resources file needs no re-registration.

## 5. Revise resources from measured runs

Runs retain measured memory, CPU and GPU peaks when samples are available; missing data is not
zero use. After jobs with real Agent methods:

```bash
orbit bench usage <job>...            # one frozen benchmark setup; peak vs request, suggestions, notes
orbit bench usage <job>... --suggest  # suggested changes as a resources-file fragment
```

Combine only Jobs from the same registration and frozen execution setup. Resource budgets and
Agent methods may vary; changed adapters, checkouts, configuration, source or execution conditions
need separate commands. Each task uses its most recently created finished solve request (Run ID
breaks timestamp ties), independent of input order. Notes identify that Run and legacy snapshot gaps.
Matching metadata does not establish that uncommitted checkout or dataset content stayed identical.

Size increases require measured demand (including headroom) to exceed the current request, or
a corresponding OOM/timeout. Rounding to preferred sizes alone never raises an adequate budget,
including fractional CPU requests and short timeouts. Failures retain each affected Run's own
budget: a current RAM request already above past OOM limits is not raised again solely for those
failures, and an increase must exceed any larger known failed limit. Timeout demand uses the
largest elapsed duration or actual failed timeout with 1.5× headroom before comparing with the
current request. Timing evidence remains useful without CPU/RAM samples; shared-batch timings
still cannot size individual episodes. Notes show the affected limits.

CPU/RAM peaks include services; the request and resources entry describe the main container.
When attempts include services, aggregate peaks have no per-container attribution or coverage,
so they do not produce main CPU/RAM increases or reductions. A confirmed main-container OOM
still supports an increase above its failed limit when needed; aggregate process memory kills
only prompt role inspection.
Independent timeout advice remains available.

RAM is only suggested downward when all included attempts succeeded without memory kills, have positive sampling
counts and RAM peaks, and span at least two distinct Runs with sufficient headroom. Failed or
unmeasured attempts keep the request; inspect the CLI/Web notes. Execution success is separate
from benchmark score. OOM/high-peak increases remain available.

Use the busiest-card peak when sizing a per-card reservation, not the sum across GPUs or that
sum divided by the card count. The CLI and Evaluation's Resource usage view distinguish these
measurements and show missing per-card evidence. GPU advice only raises an existing reservation
or minimum card size; it never enables sharing or lowers a reservation. Peaks include services,
so GPU service runs need role-specific inspection before changing the main budget.

Suggestions are never applied automatically. Merge them into the resources file yourself when the
user agrees, keep the `evidence`, and decide GPU needs from the task (a run that did not use its GPU
may only mean the Agent chose not to train). Out-of-memory solve runs are counted invalid, not as
the method's zeros: raise the task's `memGB` and rerun those tasks.
