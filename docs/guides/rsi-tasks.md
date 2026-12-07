# RSI task adapters

RSI frameworks choose candidates, tasks, retries that count as new measurements, caches and scores.
Orbit executes ordinary Runs, reserves resources, retains logs/artifacts and confirms cleanup.
There is no framework-specific daemon state machine or command. `harnessgrad-task`, `harnessgrad`
and `harnessgrad-result` are removed; historical Runs remain readable.

## Install

Use a build containing `orbit sdk-path`; the published 0.2.1 release predates this SDK.
Until the next package release, build the current source and install its tarball into a private prefix:

```sh
pnpm install --frozen-lockfile
pnpm pack:release
npm install --prefix /path/to/orbit-local ./dist/zjunlp-orbit-0.2.1.tgz
export PATH="/path/to/orbit-local/node_modules/.bin:$PATH"
```

Run these commands at the Orbit repository root and use the tarball version printed by the pack
command if it changes. This preserves other installed Orbit versions. Install the Python SDK from
the same Orbit package as the CLI into the framework's Python 3.11+ environment (3.12+ for HarnessGrad):

```sh
python -m pip install "$(orbit sdk-path)"
```

For source development, the package is `packages/orbit/assets/python`. Neither framework is a
dependency of the base SDK. The upstream hooks described below must also be installed; an unpatched
upstream version does not acquire an executor just by installing Orbit.

This version uses a local daemon on the same machine. Input staging and native runtime paths are
local, and the Docker adapter mounts its private input directory. It does not claim remote workers.
Use a caller-owned `work_root` outside every source checkout. Requests, pinned SDK copies and
recovery tickets are retained there; they are not a second Orbit Run database. Remove them only
after all associated Runs have confirmed cleanup and recovery is no longer needed.

## HarnessGrad

The small upstream patch adds an optional `module:factory` and JSON configuration to the native
driver. Both train/eval and partial evaluations use the existing `evaluate` entrypoint. Native
`run_one`, RSI methods, sampling, cache admission and aggregation are retained.
Use the prepared native Linux/Docker/Bubblewrap/systemd environment. HarnessGrad needs Python
3.12+ outside both its checkout and `/tmp`, so the original sandbox can access its runtime.

In both adapters, `cpus` is the reserved CPU count, `mem` is GiB of reserved host memory,
`gpus` is the GPU count, and `timeout` is execution time in minutes (excluding queue time).

Create `/path/to/runtime/hg-orbit.json` (paths belong to this host):

```json
{
  "project": "/path/to/HarnessGrad",
  "python": "/path/to/venv/bin/python",
  "work_root": "/path/to/runtime/hg-tasks",
  "cpus": 2,
  "mem": 4,
  "gpus": 0,
  "timeout": 60
}
```

Add these options to the existing experiment command:

```sh
harnessgrad run --config experiments/my-study.json \
  --trial-executor orbit_tasks.adapters.harnessgrad:create_executor \
  --trial-executor-config /path/to/runtime/hg-orbit.json
```

Experiment JSON also accepts `trial_executor` and `trial_executor_config`. Omit both for native
execution. Direct Python callers can use `HarnessGradExecutor(config, context={"run_id": ...,
"round_no": ...})` as the existing `evaluate(..., trial_executor=executor)` argument; close it with
a `with` statement. Configured driver factories are closed automatically at each evaluation.

The patched HarnessGrad exports its effective task configuration at evaluation time, after the
native driver has applied its command-line/config/environment settings. Model, backend, endpoint,
step/token limits, thinking and native environment/judge settings travel in a versioned private
payload. They do not need to be duplicated in executor JSON. Conflicting native settings in executor
`env` are rejected. The worker restores that snapshot through HarnessGrad's public
`export_task_runtime` / `use_task_runtime` contract and clears unrelated worker defaults.

Credentials remain references. If the controller has `HG_AGENT_API_KEY` configured, the snapshot
contains that variable's name, never its value. The same name must be available to the Orbit daemon.
To use a differently named daemon credential, add this mapping to executor JSON:

```json
{"credential_env": {"HG_AGENT_API_KEY": "MODEL_SERVICE_KEY"}}
```

The worker resolves the reference into the native setting and consumes the source alias before
native actor/verifier role filtering. Missing referenced credentials fail explicitly. Use `env`
only for non-secret execution settings and `pass_env` for other required daemon-side references.
Both CLI/SDK and HarnessGrad need the updated runtime-contract patch; replacing only one package is
insufficient. Each new evaluation takes a fresh snapshot of the driver's effective configuration.

Each uncached native trial gets a process Run. Container observations, when required for native
cache admission, run first in a separately reserved observation Run using the native probe.
They are never fabricated or silently skipped. Candidate bytes are checked before/after execution;
wait for that candidate's tasks before editing it. Native `.state` and local resource identities
remain intact. Files actors receive native CPU/memory limits; native Docker environments retain
their declared limits. The trusted driver/verifier has no aggregate parent cgroup, so budget for
all native child services and do not treat a process reservation as a hard aggregate limit.

Live task budget objects, visual evidence and diagnostic authorizations are rejected before
evaluation: this version cannot serialize those semantics. Omit `--gpu-budget` when Orbit owns
resource admission. `--jobs` still controls concurrent submissions. Infrastructure failures become
native `invalid`; they do not become scores of zero.

## FlashRSI

The small upstream patch adds optional `execution.factory`/`execution.options` and
`Agent.set_task_executor`. `Agent.rollout` pins the Snapshot/configuration, validates the batch,
calls the executor per task and preserves Task objects and ordering. Worker `ask`/`edit`, algorithms
and benchmark grading stay native. The native runner closes the executor after run/evaluate.

Add this to an otherwise valid FlashRSI configuration:

```yaml
execution:
  factory: orbit_tasks.adapters.flashrsi:create_executor
  options:
    project: /path/to/FlashRSI
    work_root: /path/to/runtime/flash-tasks
    image: my-prepared-flashrsi-image:tag
    cpus: 2
    mem: 4
    timeout: 60
    experiment_id: my-study
    credential_env:
      - path: llm.api_key
        variable: OPENAI_API_KEY
```

Run the original `flashrsi run --config study.yaml` or `flashrsi evaluate --config evaluation.yaml`.
The image must contain the Target's Python/CLI dependencies. The project supplies importable source;
the selected native Snapshot is serialized, validated and restored in the Docker Run. Credentials
are referenced by environment-variable name, resolved by the daemon at launch, and redacted from
native result records. Do not embed credential values in configuration, commands, or snapshots.

The Docker backend above supports ordinary question tasks (`Task.env is None`). For native
`supplied_context` tasks, including SearchQA and the corresponding AIME/NQ task mode, use this
execution configuration instead:

```yaml
execution:
  factory: orbit_tasks.adapters.flashrsi:create_executor
  options:
    project: /path/to/FlashRSI
    python: /path/to/venv/bin/python
    work_root: /path/to/runtime/flash-tasks
    backend: process
    cpus: 2
    mem: 4
    timeout: 60
    credential_env:
      - path: llm.api_key
        variable: OPENAI_API_KEY
```

Keep the native `agent.llm.base_url` and optional `agent.container_image`, dependency and wheel
settings. Orbit runs the trusted native environment driver; FlashRSI still creates its Target
container, bootstraps dependencies, restricts access through its model-only proxy and returns the
original Trajectory. Only the question and pinned harness enter the Target container; ground truth
stays with the original benchmark grader. Orbit labels and cleans child containers/networks before
releasing the task lease. Reserve at least 3 GiB for the native 2 GiB Target, 128 MiB proxy and driver;
native child limits remain unchanged and the trusted driver has no aggregate parent cgroup.

Harbor, AppWorld and browser tasks are explicitly rejected for the whole batch before submission.
They still need their own environment compatibility checks. The controls below use native OPRO and
QA scoring with synthetic tasks; they do not establish dataset-wide, live-model or GPU compatibility.

Execution failures raise `TaskError` before benchmark grading. A native completed error Trajectory
retains FlashRSI's original scoring semantics. Re-evaluating the same Snapshot creates fresh Runs;
Orbit never turns an independent measurement into a transport retry.

## Generic adapter contract

The shared JSON shapes are `TaskRequest`/`TaskResult` in `contracts/tasks.ts`, versioned as
`orbit.task/1` and `orbit.task-result/1`. Correlation contains `experiment_id`, `evaluation_id`,
`task_id`, `attempt`, plus optional scalar metadata such as round/candidate. Payload and result are
native JSON objects; the daemon does not interpret scores. Arbitrary Python objects are not pickled.

An adapter implements an importable `worker(payload, runtime) -> dict`, stages its native inputs,
and calls the common client:

```python
from orbit_tasks import TaskClient, Ticket

with TaskClient(project="/path/to/framework", work_root="/path/to/runtime/tasks",
                backend="docker", image="prepared:tag", cpus=2, mem=4, timeout=30) as client:
    ticket = client.prepare(
        adapter="my-framework", worker="my_adapter:run",
        payload={"public_input": "..."},
        context={"experiment_id": "study", "evaluation_id": "candidate-check",
                 "task_id": "task-1", "attempt": "sample-1"},
    )
    checks = client.check(ticket)
    if not checks["ok"]:
        raise RuntimeError(checks)
    receipt = client.execute(ticket)
    native_result = receipt["result"]
```

`prepare` returns a private durable ticket with a UUID, normalized RunSpec and complete submission
digest. Use `Ticket(path)` to recover it, `lookup(request_id)` to resolve an uncertain acknowledgement, and resubmit the same
ticket unchanged. Never invent a new UUID for a network retry. Explicit rejections raise
`TaskRejected`; configuration conflicts raise `TaskConflict` without recovering or cancelling an
old Run. Uncertain transport failures look up the original identity and require a complete digest
match, including resources, environment, command, network, mounts and credential names. Old tickets
without a stored digest derive it from their retained RunSpec. The SDK also checks the receipt's
Run/request/context identities. A normal completed Run with native
invalid results remains distinct from infrastructure failure and from incomplete cleanup.

`execute_async` supports cancellation; `cancel`/`close` wait for cleanup confirmation. An unknown
submission remains an explicit recovery obligation. Artifacts are read through the authenticated
Run API; the result is `task/result.json`. Run logs and other output files use the existing commands:

```sh
orbit submission UUID --json
orbit show RUN --json
orbit logs RUN --tail 8000
orbit artifact RUN task/result.json
orbit cancel RUN
```

The CLI equivalent for any adapter-generated RunSpec is `orbit submit run.json --request-id UUID
--json`, optionally with `--wait`. `--check` validates admission without submitting.
`--plan --json` normalizes and fingerprints the complete submission locally without contacting a
daemon; the SDK uses the same canonical digest as the daemon. JSON submission errors report
`error.kind` as `rejected` or `uncertain`, with an HTTP status when available. No new command is needed
for another RSI framework; its adapter must preserve that framework's task/environment semantics.

HarnessGrad's native `--resume` can continue after completed rounds. It does not yet automatically
associate an interrupted trial with its old Orbit Ticket; retained Tickets support manual recovery.
Interrupting a parallel native evaluation invokes the optional executor `cancel()` before joining
workers, and the Orbit executor waits for confirmed cleanup.

## Reproducible development controls

These are synthetic transport controls, not research or model-capability evidence. They invoke the
native HarnessGrad driver/raise_step_cap and FlashRSI CLI/OPRO, compare native vs Orbit execution,
verify returned results and leases, and never call a model. Use a private daemon and output paths
outside the checkout; a prepared Python 3.12+ needs PyYAML and the native framework import dependencies.

```sh
export ORBIT_HOME=/path/to/control/orbit-home
export ORBIT_DATA=/path/to/control/orbit-data
python scripts/rsi_e2e.py \
  --harnessgrad /path/to/patched/HarnessGrad \
  --flashrsi /path/to/patched/FlashRSI \
  --output /path/to/new-control --harnessgrad-resume
python scripts/rsi_review_regression.py \
  --harnessgrad /path/to/patched/HarnessGrad --output /path/to/new-review-control
python scripts/rsi_lifecycle.py --output /path/to/new-lifecycle-control
```

The first command also checks driver overrides reaching the native Agent and parity after resuming
completed rounds. The review regression checks full-configuration conflicts, legacy Tickets, lost
responses, ownership of an existing Run and parallel driver cancellation.
The first command builds an offline Python/PyYAML test image through Orbit from a cached
`python:3.12-slim`, or accepts `--image PREPARED`. The lifecycle command tests real Docker children,
processes, networks and volumes under Orbit ownership, cancellation, timeout, input corruption,
idempotent replay and a lost acknowledgement injected after a real daemon submission. Reports stay
in the output directories. Do not use fake-backed unit tests as evidence that these checks passed.

To exercise FlashRSI's actual `supplied_context` bootstrap and model-only network, prepare a cached
offline image using the native pinned uv 0.11.4 wheel, a compatible PyYAML wheel matching the host
environment, and an existing uv-managed Linux CPython 3.12 runtime. These inputs remain outside Git:

```sh
python scripts/rsi_context_image.py \
  --uv-wheel /path/to/uv-0.11.4-linux.whl \
  --pyyaml-wheel /path/to/pyyaml-cp312-linux.whl \
  --python-runtime /path/to/cpython-3.12.x-linux-x86_64-gnu \
  --output /path/to/new-image-context
python scripts/rsi_e2e.py \
  --harnessgrad /path/to/patched/HarnessGrad \
  --flashrsi /path/to/patched/FlashRSI \
  --supplied-context-image IMAGE_PRINTED_ABOVE \
  --output /path/to/new-context-control
```

This control leaves the native container setup script unchanged. It checks that the native proxy
rejects an unrelated origin with HTTP 403, compares native/Orbit results and confirms cleanup. Its
native reference driver also runs under a disposable Orbit process Run so every Docker resource is
owned by the check. This test wrapper does not add a whole-experiment execution feature.
