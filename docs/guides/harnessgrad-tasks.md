# Launch HarnessGrad tasks with Orbit

HarnessGrad owns the RSI method, candidate edits, rounds, cache and score aggregation.
Orbit launches each actual native task/trial as an independent Run. A round containing ten
uncached tasks with one trial creates ten Runs; a cache hit creates none. The integration
uses upstream `evaluate(..., trial_executor=...)` and calls the original `run_one` in each
Run, retaining native setup, solve-agent sandboxing, verification and result semantics.

Checked against HarnessGrad `4f30759b71d6e9a083f64f528e29555ac077d9f1`. Pin the checkout and
recheck after upgrading. No patch to HarnessGrad or replacement RSI driver is required;
its caller must explicitly pass the executor at the evaluation call site.

For a complete runnable example, use the [two-round offline demonstration](harnessgrad-demo.md).

## Prepare once

Use the same Linux host for HarnessGrad and the Orbit daemon, with Docker, Bubblewrap,
Python 3.12+ and a working systemd user manager. Follow the upstream installation for the
chosen harness and dataset. Keep the prepared Python environment outside the source checkout,
`/tmp` and `/var/tmp`; native sandboxes hide temporary directories. Run `orbit doctor`
and `orbit resources` before the first task.

Without `--python`, the CLI selects the active `VIRTUAL_ENV`, then `python3.12`, then
`python3` if `python3.12` is absent. An incompatible active environment is reported instead
of silently switching dependencies. Directory aliases are resolved while preserving the
virtual environment's `bin/python` entrypoint and packages.

Project, interpreter and external resource paths must exist on the daemon's host. Each Run
has a private HOME; provide runtime/cache paths explicitly rather than relying on the
interactive shell's HOME or ignored `.env` files. Snapshots exclude ignored dependencies
and datasets. Use `--env KEY=VALUE` for nonsecret configuration and `--pass-env NAME` for
credentials from the daemon's environment. The bridge also forwards `XDG_RUNTIME_DIR` and
`DBUS_SESSION_BUS_ADDRESS` for the native systemd resource envelopes.

The Python adapter ships with Orbit. Add its directory to the controller's import path:

```python
import subprocess
import sys

sys.path.insert(0, subprocess.check_output(
    ["orbit", "harnessgrad-task", "--sdk-path"], text=True,
).strip())
from orbit_harnessgrad import OrbitTrialExecutor
```

## Connect the existing per-round evaluation

At the place where HarnessGrad evaluates a candidate, provide `trial_executor`:

```python
from pathlib import Path
from eval.run.runner import evaluate

def evaluate_round(candidate, tasks, scorable, round_no, **native_options):
    with OrbitTrialExecutor(
        project="/srv/HarnessGrad",
        python="/srv/hg-venv/bin/python",
        experiment="my-study", round_no=round_no,
        cpus=2, mem=4, gpus=0, timeout=60,
        pass_env=["OPENAI_API_KEY"],
    ) as executor:
        return evaluate(
            Path(candidate), tasks, scorable,
            run_id="my-study", round_no=round_no, jobs=2,
            trial_executor=executor, **native_options,
        )
```

Keep the existing native arguments, including cache identity, setups, verifiers, environments,
seed, recordings and runtime identities. Obtain `tasks, setups, verifiers` from upstream's
`data.scaffolds.registry.load_tasks(...)` and pass `setups=` and `verifiers=` to `evaluate`.
On the tested checkout, supplying only the legacy `scorable` map can leave tasks without the
intended verifier. An empty native `run_id` defaults to the executor's experiment name.
`jobs` is HarnessGrad's concurrent task count;
`cpus`, `mem` (GiB), `gpus` and `timeout` (minutes) apply to **each** Orbit task. Orbit queues
tasks when resources are occupied. The timeout starts with execution, not queue admission.
The executor is safe for HarnessGrad's concurrent task threads. `executor.runs` contains
submitted Run IDs; the context manager requests cancellation of any known unfinished Runs
when it exits. It does not start the next round or choose a candidate.

The callback returns the original native result and propagates the worker's observed actor
dispatch status. Infrastructure failure returns native `invalid` with Run/request IDs;
it never fabricates a zero score. Unsupported nonserializable native options raise before
submission. Native scoring and aggregation stay in HarnessGrad.

## Submit one task directly

Create a JSON request with the native public task and its original runner options. This
minimal answer task is an explicit offline example, not a benchmark measurement:

```json
{
  "schema": "orbit.harnessgrad-task/1",
  "harness": "/srv/studies/my-study/candidate",
  "task": {"task_id": "t01", "goal": "Answer with the word alpha."},
  "context": {"experiment": "my-study", "round": 0},
  "options": {
    "run_seed": "42",
    "verifier": {"kind": "answer", "expected": "alpha"}
  }
}
```

```bash
orbit harnessgrad-task task.json \
  --project /srv/HarnessGrad --python /srv/hg-venv/bin/python \
  --cpus 2 --mem 4 --timeout 60 --wait --json
```

Use `-` instead of the filename to read JSON from stdin. Requests are bounded to 512 KiB.
`--check --json` validates the native interface, candidate identity and admission
without creating a Run. `--plan` does the local native checks and emits a RunSpec without
contacting the daemon; submit it later with `orbit submit`. `--wait --json` emits one final Run object;
plain `orbit wait RUN --json` emits an array. Submission IDs go to stderr while waiting.

Inspect or cancel each task through the usual interfaces:

```bash
orbit ps -a -g my-study
orbit logs RUN --follow
orbit wait RUN --json
orbit artifact RUN harnessgrad/task-result.json
orbit cancel RUN
```

The atomic `orbit.harnessgrad-task-result/1` receipt contains `orbit_run_id`, `task_id`,
`context`, the submitted request digest, candidate/platform digests, subject limits, native `result`,
`dispatch`, bridge `exit_code` and `error`. Native validity and Orbit execution/cleanup remain
separate. Execution can succeed while the native task is invalid. The SDK only accepts a
result whose task, request digest and Run match, after execution succeeds and cleanup finishes.
Read the original task receipt with `orbit artifact RUN harnessgrad/task-result.json`.

For asynchronous orchestration, `executor.submit(candidate, task, **native_options)` returns
a Run immediately after submission; `executor.collect(run["id"])` waits and returns the
complete receipt or raises `OrbitTaskError`. `cancel` and `cancel_all` request cancellation.
Retain both the Run ID and submission UUID. The SDK generates a UUID, or accepts
`request_id=...`; the CLI accepts `--request-id UUID`. Retry only with the same UUID and
identical inputs. An uncertain submission exposes its UUID on `OrbitTaskError.request_id`;
use `executor.lookup(UUID)` or `orbit submission UUID --json` before retrying. Lookup does
not create work; a missing retained Run does not prove a request was never received.

## Ownership and current boundaries

- The native platform is snapshotted by Orbit. The candidate remains in the caller's existing
  absolute workspace, preserving native `.state` and checkpoint paths. The candidate digest
  is pinned before submission and checked before/after execution; the worker also detects
  changes to its native platform snapshot during the task. Keep the candidate unchanged until
  all its tasks finish; use a new directory for a concurrent candidate. The optional request
  field `expected_harness_sha256` can pin its identity ahead of time.
  External datasets, runtimes and recording paths must remain accessible on this host.
  The bridge sets `HARNESSGRAD_WORK_ROOT` to the candidate itself; this avoids the native
  parent-of-parent default binding shared `/tmp` read-only over a task's scratch directory.
  It also avoids exposing sibling candidates through that mount. Declare needed external
  runtimes through the native harness manifest rather than broadening this work-root binding.
- Each Run reserves one task's resources. The files sandbox enforces the full task CPU/memory
  allocation. Native Docker limits are preserved, so reserve enough for the declared task,
  services and verifier overhead. Trusted driver/verifier processes have no aggregate parent
  cgroup. Orbit labels and cleans native Docker resources before releasing its lease.
- `task_budget_context`, live `visual_trial`, diagnostic authorization objects and private
  worker objects cannot cross this JSON boundary. They are rejected when supplied, rather
  than silently dropping their enforcement. This first integration does not transport
  live cross-task budget brokers or visual collectors, or move paths to remote workers.
- Native verification, admission and data policies still apply. Some datasets may perform
  preparation/admission work in the controller before invoking the executor; only the native
  task invocation is delegated here. For direct Docker task submissions without an observation,
  the worker calls the native container observer inside its Run, using the Orbit ID for probe
  ownership. An unavailable observation remains a native refusal. No new Orbit evolution loop
  or benchmark scoring layer is introduced. Full RSI orchestration with phase-aware
  scheduling is not implemented by the task executor.

Development validation uses explicit offline actors and real Orbit Runs: native parallel
round evaluation, result/dispatch transport, sandbox enforcement, Docker service verification,
active task/service cancellation, request replay/conflict and source drift refusal. Native
admission invalid results remain invalid without scores. These controls do not establish
live-model RSI performance or GPU compatibility.
