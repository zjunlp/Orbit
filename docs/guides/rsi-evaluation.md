# RSI benchmark evaluation

The framework chooses a candidate, tasks, split and improvement algorithm. Orbit schedules a
Bench job, runs the benchmark's grader and returns a checked report after cleanup. One evaluation
can cover many tasks and repetitions. Each sample identifies the adopted attempt and scoring.

Use the [public SDK](#shared-interface-for-any-framework) directly or pick the
[HarnessGrad](#harnessgrad) or [FlashRSI](#flashrsi) plugin. A third-party plugin can live in
its own repository and depend only on the SDK for Orbit access. See the
[contribution guide](../../integrations/rsi/README.md).

## Installation and benchmark preparation

Use Python 3.11 or later and matching Orbit CLI, daemon and SDK versions. The distribution bundles
both plugins. Run this command in the framework's Python environment.

```sh
python -m pip install "$(orbit sdk-path)"
```

The SDK uses `orbit` on PATH, then the CLI in the current Python virtual environment.
To select another installation, pass `orbit="/path/to/orbit"` to `EvaluationClient`.

For development, run the following from the Orbit checkout instead. The first directory alone is
enough for SDK-only callers.

```sh
python -m pip install -e packages/orbit/assets/python -e integrations/rsi
```

The plugins require framework checkouts with external evaluation hooks. The companion revisions
below identify local development commits. Installing the SDK leaves the framework unchanged.

| Framework | Hook and compatibility |
| --- | --- |
| HarnessGrad | `e2bcc7c` supports external evaluation. `e82ebf6` adds retained round recovery and invalid diagnostics. |
| FlashRSI | `9f0faa1` provides the evaluator factory. The [optional patch](../../integrations/rsi/orbit_rsi/flashrsi/call-ids.patch) adds stable call IDs for the runner. |

Existing `orbit_evals.adapters.harnessgrad:create_provider` and
`orbit_evals.adapters.flashrsi:create_evaluator` configurations forward to the new plugins
when installed. Use the `orbit_rsi` paths for new experiments.

[Register and calibrate](bench-adapter.md) the benchmark before running a study.
`orbit bench info BENCHMARK --method external --json` lists tasks, restrictions, public inputs,
metrics and the official scoring rule for a source candidate. Select the CLI Agent instead for
a registered Harness. Start with a small representative sample and compare reference and empty
controls. For examples see [HumanEval text](../../examples/bench-adapters/humaneval/README.md)
and [SWE-bench workspace](../../examples/bench-adapters/swebench/README.md). The SWE-bench guide
covers the full Verified dataset, retrieval policy, optional certificate repair and grader parity.
Retain the original configuration for old solves and audit policy compliance separately from scores.

## Shared interface for any framework

For optional SDK timing callbacks, an independent improvement Run and the current Job timeline, see [scheduling measurement](scheduling-measurement.md).

Replace the benchmark, profile and task IDs with local values. Use a private study directory
outside the source tree. The following example requests two independent trials per task.

```python
from orbit_evals import EvaluationClient, evaluation_request, feedback_samples

with EvaluationClient(work_root="/srv/study") as client:
    method = {"name": "h0", "agent": "codex", "auth": "reviewed-profile"}
    catalog = client.catalog("my-benchmark", agent=method["agent"])
    body = evaluation_request("my-benchmark", method, ["task-b", "task-a"],
                              catalog=catalog, repetitions=2)
    identity = client.check(body)["revisions"]["h0"]["identity"]
    if not identity["exact"]:
        raise ValueError(identity.get("inexact", "an exact identity is required"))
    body["expectedIdentities"] = {"h0": identity["digest"]}
    result = client.evaluate(body, checkpoint="/srv/study/round-0/h0", prefetch=())
    print(result.job_id, result.report_revision, result["report"]["methods"][0]["official"])
    for row in feedback_samples(result, include=["verification"]):
        print(row["task"], row["seed"], row["metric"], row["value"],
              row["evidence"]["verification"]["status"])
```

`catalog` marks unsupported tasks with reasons. `evaluation_request` requires distinct supported
IDs. `check` runs the daemon's submission checks without scheduling work. It cannot test future
capacity or model availability. Submission checks the request again.

### Benchmark content

`client.integrations()` lists product integrations. `client.catalog()` reads a local registration.
The request pins its registration digest and, where available, `benchmarkContentDigest`. A study
requiring reviewed inputs should reject a missing digest and inspect `benchmarkContentIssue`.
The Harbor, SWE-bench and HumanEval adapters declare local inputs. Keep datasets and scorers
immutable. Orbit checks shared and selected inputs again during execution. The digest covers
declared files and task descriptors, with no guarantee about external services or hardware.

### Scores and evidence at scale

- Use the method's `official` aggregate for comparisons. `evaluation_metric(catalog)` returns the
  target and direction. `feedback_samples` streams the target value and evidence in report order.
  The target defaults to the primary metric. `primaryValue` retains the primary value when they
  differ. The older `evaluation_samples(result)` helper continues to expose primary values.
- Use `method=...` when a report contains several methods. Identify rows by task and seed or
  `sampleRef`. Consume the entire iterator before accepting a candidate. Never assume request order.
- With `prefetch=()` the SDK skips artifact listings. Request only what the method consumes.
  For large jobs, iterate `result.samples(page_size=100)` or filter by task or outcome.
  `result.trajectories(outcome="fail")` selects valid, below-full-score samples. Use
  `result.export(...)` for offline delivery. See [evidence queries](evidence.md).
- Reports pin the adopted Runs and available trajectory or solve feedback digests. A missing,
  replaced or withheld trace has an explicit status. Never substitute the current Run's contents.
  Keep verifier files and held-out answers out of the candidate's input.
- Prefer one multi-task job per candidate. Bound concurrent calls to `evaluate_async` to suit the
  controller. Orbit manages Run concurrency. Shared Run token totals cannot be charged once per task.

### Recoverable requests and CLI

Use a separate `checkpoint` directory per logical measurement on a filesystem that supports
POSIX file locks. Keep it, the candidate snapshot and framework metadata together. The SDK writes `ticket.json` before submission. It can contain
paths, commands and public task inputs. **Keep checkpoints and runtime artifacts out of Git.**
The SDK checks that the submission body, including defaults, fits the CLI's 1 MiB UTF-8
input limit before saving a new ticket. If the body is too large, reduce it and retry
with the same unused checkpoint.

```python
from orbit_evals import EvaluationClient

with EvaluationClient(work_root="/srv/study") as client:
    result = client.resume("/srv/study/round-0/h0")
    print(result.job_id, result.report_revision)
```

- An unchanged `evaluate` call with the same checkpoint reconnects. `resume` uses the saved request
  and delivery settings. A plugin may supply the same JSON `intent` to both calls to check its
  logical inputs before rebuilding anything. A changed request requires a new checkpoint.
- The SDK pins the checked revision before fetching feedback. Recovery reopens it even after a regrade.
  To inspect another revision use `client.result(job_id, report_revision=2)`. Omitting the revision
  selects the current published result. During a pending regrade the previous report remains
  accessible by its explicit revision.
- Invalid or incomplete measurements raise `EvaluationError` by default. A measured zero is valid.
  Set `on_invalid="return"` at submission for diagnostics and check `result["validity"]` before
  promoting a candidate. Missing cleanup, conflicting identities and inconsistent reports still
  block delivery. The caller chooses how to handle a failed measurement.
- A lost controller can reconnect with `resume` or `resume_async`. Explicit cancellation of an
  async call requests cancellation of that evaluation. If submission remains uncertain, retain
  the Ticket and inspect `orbit bench submission UUID --json` before any manual retry. The SDK
  never guesses a new request ID to resolve an ambiguous submission.
- If the daemon accepted the Job but the SDK could not write the receipt, the resulting
  `EvaluationError` carries `ticket`, `request_id` and `job_id`. Its `__cause__` is the I/O error.
  After fixing storage, use `client.resume(checkpoint)` for a checkpointed call. Without a
  checkpoint, check that `client.lookup(error.request_id)` returns the same Job ID, then use
  `client.wait(error.ticket)` for explicit tasks or a sample plan. For an implicit selection,
  first call `client.submit(error.ticket)` with that same ticket to save the selection.
  A new `evaluate` call without the original identity can create another Job.

For explicit lifecycle control use `ticket = client.prepare(body)`, `client.submit(ticket)` and
`client.wait(ticket)`. `Ticket(path)` reopens a retained request. Use `client.cancel(ticket)` for
cancellation. Once acknowledged, a ticket binds the original Job ID. Another `submit` only
reconnects. If the Job is missing or replaced, `submit`, `wait` and `cancel` stop before acting.
Use a fresh request ID for a new measurement. Older tickets without a saved Job ID cannot
verify this binding. The CLI offers the corresponding submission and inspection commands.

Omit `request_id` to let the SDK generate a UUID. If you supply one, the SDK normalizes
it and asks the CLI to validate it during local planning. A rejected ID creates no ticket.
You can correct the ID and retry with the same unused checkpoint directory.

For an implicit selection of all tasks, keep the ticket saved by `submit`. It records the tasks
returned in the first acknowledgement. Retrying with that ticket preserves the selection even if
the job later grows through consolidation. `wait` rejects an expanded result or a legacy all-task
ticket without the original selection. When consolidation appends tasks, the daemon retains the
original task-set digest in `submittedTaskSet`. A new ticket reusing that request ID cannot adopt
the larger selection. This marker is unavailable for expansions made before the upgrade.
To inspect the current job separately, use `client.result(job_id)`.

```sh
orbit bench submit evaluation.json --plan --json
orbit bench submit evaluation.json --check --json
orbit bench submit evaluation.json --request-id UUID --wait --json
orbit bench wait JOB_ID --json
orbit bench show JOB_ID --job-only --json
orbit bench report JOB_ID --latest --json
orbit bench report JOB_ID --revision 1 --json
```

`--plan` normalizes the request offline. `--check` contacts the daemon. `bench wait` covers Run
completion and cleanup. `--job-only` returns the job record in `{ "job": ... }` without
the current trials and summary. Use it alongside a pinned report when inspecting a previous
revision. `--latest` returns `null` while the current report is pending.

### Source candidates

A compatible benchmark declares `external` and `orbit.candidate/1`. For a text solver, an example
method for `evaluation_request` is shown below. Use `client.catalog(name, agent="external")`.

```python
from orbit_evals import source_digest

source = "/srv/study/h1"
method = {
    "name": "h1", "agent": "external",
    "candidate": {
        "source": source, "digest": source_digest(source), "inputKind": "text",
        "command": ["python3", "/orbit-candidate/solve.py"],
        "feedback": "trace.jsonl",
    },
}
```

The solve process reads `ORBIT_CANDIDATE_TASK`, a JSON file containing `task_id`, `seed`,
`instruction`, `input` and `workdir`. Text input includes questions with IDs and prompts.
Workspace candidates work in the benchmark repository. Benchmark-specific outputs go in
`ORBIT_OUTPUT`. Optional `feedback` names one JSON or JSONL document there. Retrieve its UTF-8
content through `feedback_samples(result, include=["solve_feedback"])` and check its status.
The benchmark owns verification. A candidate's self-reported score carries no authority.

Use matching SDK and daemon versions for source candidates. The `orbit.candidate-source/2`
digest includes all three executable bits. Older records remain readable. Before using old
sources again, review executable permissions and compute a new `source_digest` for a fresh
evaluation. Keep original tickets intact. Finish pending work before upgrading the daemon.
Runtime mount checks follow root symlinks and bind the checked target.

The source mounts read-only at `/orbit-candidate`. Prepare dependencies in the benchmark image
or read-only mounts below `/orbit-candidate-runtime/`. Use `passEnv` for daemon-side credential
names. Plain `env` settings are persisted. For text prompt selection pass
`task_prompts={task_id: text, ...}` for every selected task. Edits change the solve conditions.
Orbit checks the original public question at submission and against the actual task.

### Moving a Harness between frameworks

Call `save_harness(result, "/srv/study/saved-h1", method="h1")` while the original files are
available. For a plugin submission use `client.job(job_id)` in place of `result`. Review source
and bundles first and choose a new directory. Keep credentials outside it. Preserve runtime
mounts, executables, profiles and images separately.

`load_harness("/srv/study/saved-h1", name="h0")` returns a pinned selection for
`evaluation_request` or a plugin's `harness` option. Use `auth` or `mounts` to relocate equivalent
dependencies. Exact identity checks still apply. For a derived version pass
`parent={"job": job_id, "method": "h0", "identity": digest}` to `evaluation_request` on the same daemon.

## Framework plugins

Use a dedicated `work_root` per experiment. It stores fixed Harness bindings and snapshots across
restarts. Reusing a fixed binding with an edited candidate is rejected. Both plugins accept
`orbit` as an argv list, defaulting to `["orbit"]`.

| Mode | Options | Intended use |
| --- | --- | --- |
| Source | Omit `harness` | Measure each candidate exported by the framework. |
| Fixed H₀ | Set `harness` to a registered method or a loaded selection | Reuse an exact implementation. Edited framework versions require a different mode. |
| Editable CLI bundle | Set a bare CLI method and `bundle_from: instructions` | Snapshot that relative subdirectory of each candidate. Only edits there reach the CLI. |

For fixed and bundle modes configure execution on the Harness itself. Keep source-only options
such as `python`, `command` and `mounts` out of the plugin configuration.

The [workspace example](../../examples/rsi/workspace/) packages a dedicated Python
runtime for Loop, MiniSWE or MiniAgent. A CLI that declares a literal ATIF file under its Agent
home must emit readable evidence of at least one model response. Missing or malformed
evidence invalidates the trial. Check execution, evaluation and cleanup independently.

### Measured progress for concurrent chains

Use the scheduling hooks in HarnessGrad `9ab36b5` and FlashRSI `f8110f4`, together with
the SDK and plugins from this checkout. The launcher records one Unix millisecond timestamp
at the common release of the workload. Give each chain its own work root and stable name.
The example uses a synthetic timestamp. Replace it with that shared value.

For HarnessGrad, add `scheduling` to the provider JSON. In FlashRSI, put the same object under
`evaluation.options.scheduling`.

```json
{
  "scheduling": {
    "chain": "search-a",
    "released_at_ms": 1700000000000
  }
}
```

| Framework | What advances the chain |
| --- | --- |
| HarnessGrad DGM | The first admissible child in a method call. Siblings share its measured duration and batch. |
| HarnessGrad RRSI | Each independent proposal that produces an evaluable edit after review and repairs. |
| FlashRSI OPRO | The first new candidate in an optimizer step. Siblings have distinct call IDs and share the same batch. |
| FlashRSI GEPA | A new candidate after reflection. Parent checks, duplicate proposals and dev expansion add no rounds. Screening failure after submission still counts. |

The initial evaluation has depth and elapsed improvement time zero. The framework measures
elapsed milliseconds with a monotonic clock up to candidate readiness. Evaluation, queueing,
verification and retries add no improvement time. Keep `work_root/scheduling/<chain>/progress.json`
with the evaluation checkpoints. The SDK freezes the hint by batch and counts a stable proposal
only once across repeated calls. A different release or forecast history requires a fresh root.
When enabled, the provider rejects an evaluation missing its framework hint.

No profiling run or history file is required. With a scheduling policy enabled, the daemon
learns solve and separate verification times from released local leases, including earlier
Runs of the same batch. The plugin freezes each new search batch's stage and incoming
transition in `workload.online`. DGM, RRSI and OPRO use a common step type within their
own chains. GEPA separates parent checks, screening and expansion. A skipped branch counts
only when the next iteration confirms it. Held-out scoring contributes no observations.

Use one chain per method and benchmark. Submit batches in sequence and reuse the batch name
for siblings. A new batch closes the previous one. Keep the original Orbit home and SDK
checkpoints on restart. Use a fresh home, release and work root for independent comparisons.
Prior checkpoints retain their original hints, including any without online metadata.

For a warm start only, `history` accepts JSON objects matching `SchedulingObservation`,
including `issued_ms`, `known_ms` and `solve_ms`. Rows known before the first preparation
of a batch supply initial estimates. Each field yields to its local estimate as observations
arrive. The frozen request stays unchanged. Inspect actual estimates with
`orbit bench timeline <job> --json`. See the [scheduling guide](feedback-scheduling.md).

### HarnessGrad

Save the [provider configuration](../../integrations/rsi/orbit_rsi/harnessgrad/README.md) as
`/srv/study/hg.json` and add the following options to the framework command.

```json
{"benchmark":"my-benchmark","work_root":"/srv/study/hg","orbit":["orbit"]}
```

```sh
--evaluation-provider orbit_rsi.harnessgrad:create_provider --evaluation-config /srv/study/hg.json
```

Use `--jobs 1` and a higher-is-better official target. The source bridge runs the exported Python
entrypoint with `--task` and `--workdir`, restoring effective `HG_AGENT_*` settings and credential
references. `python_version` and `requirements_digest` describe dependencies already prepared.
The provider returns per-task repetitions in seed order. One invalid repetition keeps diagnostics
and removes that task's mean and the overall fitness. Source traces use candidate JSONL. CLI
traces use pinned ATIF when available.

HarnessGrad uses the benchmark's units by default. For methods calibrated to a perfect
score of 1, such as DGM with its parent selection centered at 0.5, add `"score_scale":"unit"`
to the provider JSON. This maps `score` from 0–100 to 0–1. A different official metric
requires a finite, increasing range. The provider scales each valid trial and the published
aggregate separately. Trial evidence and the report keep the original values. Out-of-range
scores stop evaluation. Keep the same scale and bounds when reopening a round.

Each round stores `orbit/ticket.json` under its evaluation directory. A compatible recovery hook
reconnects when the framework result file is missing. In `e82ebf6` framework-level `--resume`
requires train mode, an explicit run ID and a retained curve. Dynamic round selectors and
restarting before the first recorded point are outside that hook's scope.

### FlashRSI

Keep the usual Agent and algorithm settings. Add the following to the experiment YAML.

```yaml
benchmark:
  name: my-benchmark
  split_counts: {train: 10, dev: 5, test: 5}
evaluation:
  factory: orbit_rsi.flashrsi:create_evaluator
  options:
    work_root: /srv/study/flash
    score_scale: native
```

For SWE-bench Verified and Terminal-Bench 2.1 or 4.1.1, select a registered CLI. Use
`benchmark.split_manifest` instead of `split_counts` to pin ordered `train`, `dev` and `test` IDs.
See [workspace benchmarks and fixed task IDs](../../integrations/rsi/orbit_rsi/flashrsi/README.md#workspace-benchmarks-and-fixed-task-ids)
for editable bundles, shared task selections with HarnessGrad and replay checks.

FlashRSI requires a public question for every supported task, one sample per task, and a
higher-is-better official mean. The plugin compares the mean in benchmark units to the official
aggregate before returning trajectories in request order. `native` preserves those units.
`score_scale: unit` maps `score` from 0–100 to 0–1, or uses a custom metric's declared range.
Use unit scaling for algorithms such as GEPA that expect a perfect score of 1. Missing bounds
and out-of-range values are rejected. The `OrbitEvaluation` message keeps the
original score, identity and report revision.

Source mode requires `candidateInputKind: text`, the patched FlashRSI package and an importable
Target in the candidate runtime. Training prompt changes are supported only in source mode.
The plugin checks the native response against the Snapshot and task. CLI mode supplies an
`OrbitTrajectory` message with ATIF availability and leaves native output empty.

With scheduling enabled, the runner generates stable call IDs automatically. Use the new FlashRSI revision without applying the older call-ID patch. Without scheduling or a call ID, each call starts a fresh measurement. For recovery, pass a stable `call_id` directly
or follow the [runner patch instructions](../../integrations/rsi/orbit_rsi/flashrsi/README.md#resume-a-measurement)
and set `run.evaluation_id` on the patched checkout.
Use an experiment-specific ID and repeat the same evaluation sequence. The patch assigns
separate IDs to steps and frozen evaluation. Keep `work_root/flash-<call_id>` for reconnection.
A recovered measurement does not restore the algorithm's own state.

## Reproducible offline control

The [three-question fixture](../../examples/rsi/benchmark/README.md) runs without external
network access or paid models. Prepare an idle private Orbit daemon, a local Python 3.12 image
with PyYAML, HarnessGrad `e82ebf6` (or a hook that retains `candidate.json` for recovery),
FlashRSI `9f0faa1` and their host dependencies. Run from the
Orbit checkout. Use the same private daemon for registration and execution.

```sh
ORBIT=/path/to/private-orbit-wrapper
"$ORBIT" bench add rsi-control "$PWD/examples/rsi/benchmark" \
  --adapter "$PWD/examples/rsi/benchmark/adapter.py" \
  --config image=YOUR_PREPARED_IMAGE \
  --resources "$PWD/examples/rsi/benchmark/resources.json"
python scripts/rsi_evaluation_e2e.py --orbit "$ORBIT" \
  --output /srv/study/new-control-output \
  --harnessgrad /path/to/HarnessGrad --flashrsi /path/to/FlashRSI
```

Choose a new output directory outside Git. The control exercises empty/oracle calibration,
independent grading, request conflicts, cancellation and cleanup. It runs HarnessGrad H₀,
`raise_step_cap` and held-out evaluation, plus FlashRSI OPRO with an offline Target and Worker,
held-out test and frozen replay. Live models, GPU scheduling and full-dataset parity require
separate checks.

With the optional [FlashRSI call-ID patch](../../integrations/rsi/orbit_rsi/flashrsi/call-ids.patch),
pass `--flash-replay` to repeat OPRO and check that no extra Runs were created. The HarnessGrad
check reopens the first training measurement through a fresh provider.
