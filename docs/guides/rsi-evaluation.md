# RSI benchmark evaluation

Orbit has one RSI integration boundary: evaluate a candidate on an Orbit benchmark. The framework
chooses its Agent, train/dev/test split, task IDs and repetitions; the benchmark defines preparation,
verification and scoring. Orbit schedules the work and returns evidence after resource cleanup.
Framework plugins never call the framework's native benchmark runner or grader.

```mermaid
flowchart LR
  R[RSI: candidate and selected tasks] --> J[Orbit Bench job]
  J --> S[Benchmark environment + candidate solve Run]
  S --> V[Benchmark verifier Run]
  V --> P[Benchmark report and artifacts]
  P --> R
```

A round may evaluate several candidates. A candidate evaluation creates one Bench job, expanded into
ordinary trials and solve/verify Runs. Orbit does not own the RSI iteration loop or select the next
candidate. The existing daemon, resource leases, cancellation, history and artifact API remain the
only execution machinery.

## Installation and benchmark preparation

Build this branch and install its package locally before using the new interface. The published
0.2.1 package predates it. In the framework's Python environment:

```sh
python -m pip install "$(orbit sdk-path)"
```

Both framework checkouts need their evaluation-provider hooks. Installing Orbit alone does not
patch upstream. Their standalone native operation remains available; the old Orbit task delegation
factory, `orbit_tasks` package and HarnessGrad-specific commands have been removed.

First register and calibrate the benchmark through [Orbit Bench](bench-adapter.md).
For a source candidate, follow these adapter requirements.

- Return public task IDs and metadata, its metrics and `official` aggregation rule.
- Declare `methods: [external, ...]` and `candidateProtocol: orbit.candidate/1`.
  Set `candidateInputKind` to `text` or `workspace` when the adapter supplies that input type.
  Older text adapters must add the declaration before using the FlashRSI source bridge.
  Check the updated registration with `orbit bench info BENCHMARK --method external --json`.
- Prepare the benchmark environment and describe an `agentTask` with public instructions/input.
- Verify the submitted answer or patch in a separate Run with the benchmark's grader.
- Preserve benchmark network restrictions and keep grading inputs out of solve mounts.

`orbit bench info BENCHMARK --json` returns the catalog, scoring contract, capability declarations
and registration digest. RSI frameworks use public task metadata to make their own split/selection.
A missing public prompt is not replaced with a task title in the FlashRSI text plugin.

The [SWE-bench adapter](../../examples/bench-adapters/swebench/README.md) accepts workspace
candidates for **Lite-test** and **Verified-test**. Verified requires the complete pinned official
500-row dataset and immutable prepared instance images; select a small subset in the framework
split or job, without truncating the dataset. Run empty/reference calibration and the documented
native evaluator comparison before a live study. A small development subset is not a 500-task
leaderboard result, and evaluation validity remains separate from the resolved score.

SWE-bench appends a marked execution policy to its public task prompt, preserving the original
problem statement verbatim. The same policy appears in `task.json.execution_policy` and candidate
instructions, so RSI methods and solve agents receive consistent rules. These restrict solving to
the original problem statement and local repository, prohibit online issue/PR/commit/patch/reference
answer retrieval, and require finite timeouts for commands that may block. Network use is reserved for model APIs, necessary dependencies
and original tests. The statement and RSI method remain unchanged. This policy relies on instructions
and operator review of candidate trajectories; it is not enforced by a network access-control list.
Exclude violating attempts from fair comparisons, retain their evidence, and use a new attempt
identity for any rerun with the same declared conditions. Official grading success does not certify
that the candidate followed the retrieval policy.

Saved solves from an older adapter may lack the dataset or execution-policy identity. Keep that
adapter version for reproducing their grading, or start a new attempt with the current adapter; do
not backfill policy fields and treat old solves as if they ran under the new conditions.

For older `psf/requests` images whose bundled CA certificates no longer verify the original tests'
live HTTPS endpoints, the SWE-bench registration can explicitly set `caBundle` and `caBundleSha256`:

```sh
# Additional arguments to the adapter's documented orbit bench add command:
-c caBundle=/srv/benchmarks/certs/requests-ca-bundle.pem \
-c caBundleSha256=EXACT_LOWERCASE_SHA256
```

Prepare a public PEM bundle outside the checkout and obtain its SHA-256 with `sha256sum`. Both fields
are required together; the file must be absolute, regular, at most 1 MiB, and contain valid ASCII PEM
certificates without private keys. This option is off by default and affects only `psf/requests`.
Orbit freezes its bytes for solve and verify, mounts them read-only at `/testbed/requests/cacert.pem`,
and records the hash in task/result provenance. A changed bundle cannot rescore an earlier solve.
Tasks whose official reference or test patch changes that certificate file are rejected with this
option. The candidate preparation excludes the infrastructure certificate replacement from its Git
diff using index metadata; repository source, tests, TLS verification and scoring are unchanged.

Keep the bundle's public source/version and hash with experiment provenance. Retain calibration
evidence from the original environment, then recalibrate the fixed task selection with the overlay.
Give the native parity helper the identical file and hash through `--ca-bundle` and
`--ca-bundle-sha256`. These results use an explicit certificate repair; they do not describe the
untouched image. Native parity audit logs, especially oracle logs containing reference diffs, are
for operator review and must not be passed to the RSI method.

For workspace candidates, use the image's official environment for repository checks:
`source /opt/miniconda3/bin/activate; conda activate testbed`. Its Python may differ from the
separately prepared candidate runtime. Orbit supplies this instruction consistently across rounds.

## Shared interface for any framework

Use the same SDK for a registered CLI, a CLI with a bundle, or an external source candidate.
A framework chooses the implementation, task order and repetition count. Orbit freezes that request
and runs the benchmark. Use a named profile on the execution node. Keep credential values out of
the request, workspace and bundle.

```python
from orbit_evals import (
    EvaluationClient, evaluation_request, evaluation_samples, save_harness,
)

with EvaluationClient(work_root="./study") as client:
    harness = {"name": "h0", "agent": "codex", "auth": "reviewed-profile"}
    catalog = client.catalog("my-benchmark", agent=harness["agent"])
    body = evaluation_request("my-benchmark", harness, ["task-b", "task-a"],
                              catalog=catalog, repetitions=2)
    preview = client.check(body)
    identity = preview["revisions"]["h0"]["identity"]
    if not identity["exact"]:
        raise ValueError(identity["inexact"])
    body["expectedIdentities"] = {"h0": identity["digest"]}
    result = client.evaluate(body)
    for row in evaluation_samples(result):
        print(row["task"], row["seed"], row["value"], row["reportRevision"])
    save_harness(result, "./saved-h0")
```

- `catalog(..., agent=...)` retains every task and gives a reason for each unsupported one.
  Pass the Agent name, or `external` for a source candidate. The unfiltered catalog remains available.
  `evaluation_request` requires a nonempty selection of distinct supported IDs.
- `check` uses the daemon's submission checks without creating a job, a Run or a lease.
  It reports the first blocking error. It does not test network access, model availability or
  future capacity. Submission checks the request again. The HTTP interface is
  `POST /api/v1/bench/jobs/check`, with the same JSON body as job creation.
- `evaluate_async` accepts the same body. Use `prepare`, `submit` and `wait` for recoverable
  work. `evaluation_samples(result, method=...)` selects one method in report order, with the
  task, seed or sampleRef, metric value, verdict, identity and adopted Run and artifact references.
  Use the task and sample identifiers to restore framework order. The returned result also reads
  [scores and evidence](evidence.md) of its report revision, such as `result.trajectories(outcome="fail")`,
  with the ATIF version that revision pinned. `client.read_trajectory(run_id)` reads a Run's current ATIF.
- For a derived version, pass `parent={"job": result["job"]["id"], "method": "h0", "identity": identity["digest"]}`
  to `evaluation_request`. The parent job must be available to this daemon. Use a plain pinned
  rerun when the Harness is unchanged.
- For text candidates, set `candidate.inputKind` to `text` and supply one public solve question
  per selected task via `task_prompts={task_id: text, ...}` when prompt checks or edits are needed.
  Only the current question reaches the candidate. The public question digest is checked both at
  submission and against the adapter's actual question. Edits change the evaluation conditions.

### Benchmark content

`client.integrations()` queries the static product catalog. Use a local registration name with
`client.catalog()` to list tasks, restrictions and reviewed inputs. `evaluation_request` copies the
registration digest and, when available, the content digest into the request. Use the same request
for `check` and submission. A pinned request requires a compatible CLI and daemon. If your study
requires content identity, check for it explicitly before starting a round.

```python
catalog = client.catalog("my-benchmark")
if not catalog.get("benchmarkContentDigest"):
    raise ValueError(catalog.get("benchmarkContentIssue") or "No declared input manifest")
```

The Harbor adapter, SWE-bench and HumanEval declare local inputs. The daemon hashes the declared
files and task descriptors, including scoring information. It checks the selected inputs again
when preparing runs, at launch and before scoring. A changed task outside the selected batch
affects future catalog digests while the current batch can finish. A changed shared file affects
every task. A fresh submission needs a fresh review. Keep data and scorer directories immutable.

The digest covers declared inputs only. It cannot prove external service state, GPU behavior or
every installed dependency. Symlinks, special files and trees over 200,000 entries or 8 GiB in
total prevent content review. Legacy adapters can still run without a content assertion.
`evaluation_samples` exposes `benchmarkContentDigest` and `verification` when recorded. HarnessGrad
uses a combined catalog revision when both digests exist. FlashRSI exposes the separate
`benchmark_content_digest` in provider metadata and in Orbit evaluation messages.

For a source candidate that consumes a single question, use the
[HumanEval text variant](../../examples/bench-adapters/humaneval/README.md). The default model
variant keeps its existing completion interface.

### Moving a Harness between frameworks

For a plugin submission use `save_harness(client.job(job_id), "./saved-h1", method="h1")` while
the original files remain available. Choose a new directory. Review source and bundle contents
first. Orbit copies ordinary files and cannot detect arbitrary embedded credentials. Profiles,
host executables, images, evaluation tasks and runtime mount contents stay outside the package.
Preserve or rebuild these dependencies on the execution node.

```python
import json
from orbit_evals import EvaluationClient, evaluation_request, load_harness

h0 = load_harness("./saved-h1", name="h0")
with EvaluationClient(work_root="./replay") as client:
    catalog = client.catalog("my-benchmark", agent=h0["methods"][0]["agent"])
    replay = evaluation_request("my-benchmark", h0, ["task-b"], catalog=catalog)
    with open("replay.json", "x", encoding="utf-8") as stream:
        json.dump(replay, stream)
```

```sh
orbit bench submit replay.json --check --json
orbit bench submit replay.json --wait --json
```

Use `auth="equivalent-profile"` for a CLI, or
`mounts={"/orbit-candidate-runtime/lib": "/new/location"}` for source dependencies.
The saved digest is preserved. The daemon rejects changed executable content and incompatible
profile settings. Installer and image-only agents cannot currently supply an exact pin.

Both provider configurations accept the following options alongside `work_root` and `orbit`.

| Choice | Provider options | What changes across rounds |
| --- | --- | --- |
| Framework source | Omit `harness` | The framework exports its candidate code or snapshot. Source runtime options below apply. |
| Fixed H₀ | `"harness": {"name":"h0","agent":"codex","auth":"reviewed-profile"}` or the JSON from `load_harness` | A provider instance binds its first framework version to an exact identity and refuses later edited versions. |
| Editable bundle | A bare CLI method in `harness` plus `"bundle_from":"instructions"` | Only that relative subdirectory of HarnessGrad's source or FlashRSI's visible checkout becomes the CLI bundle. |

When selecting a Harness, configure the Agent and runtime on the method itself. Remove source
shim options such as `python`, `command` and `mounts` from the provider. Only use bundle mode for
algorithms that edit the selected files. For fixed and bundle modes, feedback includes benchmark
scores and Run references. HarnessGrad receives serialized ATIF when available. FlashRSI receives
an `OrbitTrajectory` message with an availability flag and leaves native output empty for a CLI.
Replaying a saved source candidate through its own plugin preserves its native trace and, for
FlashRSI, the native answer. Prompt rewrites require the FlashRSI source mode. Use each framework's
provider hooks with the scoring and public task requirements below.

## HarnessGrad

Create a provider configuration outside source control:

```json
{
  "benchmark": "my-benchmark",
  "work_root": "/srv/experiments/hg-evaluations",
  "orbit": ["orbit"],
  "python": "python3"
}
```

Add the provider to the framework's existing experiment command:

```sh
harnessgrad run --config experiments/my-study.json \
  --evaluation-provider orbit_evals.adapters.harnessgrad:create_provider \
  --evaluation-config /srv/experiments/hg-provider.json
```

HarnessGrad retains the method process, candidate edits, task selection and feedback channel. H0,
each proposed candidate and eval-side measurements use the same provider. In source mode the provider exports a
fixed candidate snapshot plus effective `HG_AGENT_*` settings, including explicit unset values. The solve bridge clears inherited Agent settings before restoring that snapshot; credentials remain references. Only the candidate entrypoint is
executed, with `--task` and `--workdir`; `run_one`, native setup and native verification are not used.
The method receives benchmark scores, public feedback, traces and artifact references. The curve's
overall score comes directly from the benchmark's official aggregate.

Candidate dependencies must already exist in the benchmark image or in explicitly configured
read-only runtime mounts. `python_version` and `requirements_digest` describe that prepared runtime;
they do not install it. Unsupported native runtime declarations, live budget objects, visual or
diagnostic execution and unsupported recovery paths are rejected. Provider mode delegates
concurrency to Orbit; HarnessGrad's native worker count is not an Orbit scheduling limit.

## FlashRSI

Set the evaluation factory in the native experiment configuration:

```yaml
benchmark:
  name: my-benchmark
  split_counts: {train: 10, dev: 5, test: 5}
evaluation:
  factory: orbit_evals.adapters.flashrsi:create_evaluator
  options:
    work_root: /srv/experiments/flash-evaluations
    orbit: [orbit]
```

Keep the usual `agent` and `algorithm` configuration and run `flashrsi run --config experiment.yaml`.
The factory loads Orbit's public catalog and applies FlashRSI's own split, seed and sampling options.
In source mode each evaluation exports an immutable Snapshot and effective Target configuration. The solve-only
bridge restores the selected Agent and produces the benchmark answer artifact. Both algorithm
measurements and frozen `evaluate` use the provider; neither calls local `benchmark.grade`.
Worker edits and RSI algorithms stay in FlashRSI. Training prompt changes, such as ACE retry hints,
travel as solve-only candidate inputs; benchmark task identity and the grading contract stay fixed.

FlashRSI requires one public text question per benchmark task, one trial per task, a higher-is-better
primary metric and the benchmark's existing mean aggregation. It checks that the native Results
mean equals the official aggregate; incompatible scoring semantics are rejected. Interactive,
workspace and supplied-context environments are unsupported in FlashRSI source mode. The candidate
runtime must contain the patched FlashRSI package and the importable Target class.

## Recoverable requests and CLI

```python
from orbit_evals import EvaluationClient, source_digest

with EvaluationClient(work_root="/srv/experiments/evaluations") as client:
    catalog = client.catalog("my-benchmark")
    request = {
        "benchmark": "my-benchmark",
        "tasks": ["selected-task"],
        "seeds": 1,
        "expectedBenchmarkDigest": catalog["benchmarkDigest"],
        "methods": [{
            "name": "candidate",
            "agent": "external",
            "candidate": {
                "source": "/srv/candidates/frozen-candidate",
                "digest": source_digest("/srv/candidates/frozen-candidate"),
                "command": ["python3", "/orbit-candidate/solve.py"],
            },
        }],
    }
    if catalog.get("benchmarkContentDigest"):
        request["expectedBenchmarkContentDigest"] = catalog["benchmarkContentDigest"]
    ticket = client.prepare(request)
    result = client.wait(client.submit(ticket))
    print(result["report"]["methods"][0]["official"])
```

`prepare` saves a caller-owned Ticket before submission. Retain it to recover the same request;
`Ticket(path)` plus `submit` reuses its request ID. Changed command, environment, tasks, candidate or
other submission settings require a new request. Explicit conflicts are never recovered as old
successes. Framework automatic checkpoint-to-Ticket association is not implemented.

`wait` checks that each Trial appears once under its own method with the same sample, adopted Runs,
attempt number, scoring number, verdict and metric value. If publication or rescoring is still in
progress it rechecks the same job. A malformed or undeliverable report stops delivery before any
artifacts are read. Use matching CLI, SDK and daemon versions for all checks. Older reports can
only be checked against fields they contain.

`bench wait` checks Run completion and cleanup. To check publication separately, use
`bench report JOB_ID --latest --json`. It returns `null` while the current result is pending.
A report with `deliverable: false` indicates failed cleanup or a missing Run at publication.
Use `--revision N` to inspect a saved revision. The full history remains available without a
selector. A new rescore or consolidation can proceed once the preceding result is published.

The SDK retries transient catalog, submission-lookup, report and artifact reads up to three times.
It does not retry definite authorization, missing-resource or conflict rejections, and does not
resubmit evaluation work to recover a read failure. If retries are exhausted, retain the Ticket
and call `wait` again to retrieve the same completed evaluation.

The same interface is available without Python:

```sh
orbit bench submit evaluation.json --plan --json
orbit bench submit evaluation.json --check --json
orbit bench submit evaluation.json --request-id UUID --wait --json
orbit bench submission UUID --json
orbit bench wait JOB_ID --json
orbit bench report JOB_ID --latest --json
orbit bench report JOB_ID --revision 1 --json
orbit bench report JOB_ID --json
orbit artifacts RUN_ID --json
orbit artifact RUN_ID result.json
```

CLI input is bounded to 1 MiB. `--plan` normalizes the schema and computes the digest offline.
`--check` validates the complete request on the daemon. Use matching SDK, CLI and daemon versions
for identity pins and exact parent references.
`bench wait` waits for every related Run, including historical attempts, to finish cleanup and release
its lease. Invalid grading, execution failure and cleanup failure remain separate conditions.
The SDK raises `EvaluationError` for incomplete/invalid results rather than returning zero fitness.
A valid benchmark score of zero is returned normally.

A candidate reads `ORBIT_CANDIDATE_TASK`, a JSON request containing `schema: orbit.candidate/1`,
`task_id`, `seed`, `instruction`, `input` and `workdir`. Text input contains `questions` with `id` and
`prompt`; workspace input tells an Agent to work in the benchmark's repository. `/orbit-candidate`
is its read-only source snapshot; write the benchmark's requested files into `ORBIT_OUTPUT`.
Runtime mounts must be read-only below `/orbit-candidate-runtime/`. Candidates cannot replace the
benchmark image or grader. `env` is persisted, so credentials belong in `passEnv` as daemon-side
variable names. These variables must already be available to the running daemon; changing only the controller environment does not refresh them. Verification receives only its own benchmark credential references.

## Reproducible offline control

`examples/rsi/benchmark` is an explicit three-question synthetic benchmark. Its grader
runs separately and ignores candidate self-reported scores. It has no model calls and is not a
research result. With a prepared Python 3.12 image, register it in a private Orbit daemon:

```sh
orbit bench add rsi-control /path/to/Orbit/examples/rsi/benchmark \
  --adapter /path/to/Orbit/examples/rsi/benchmark/adapter.py \
  --config image=YOUR_PREPARED_IMAGE \
  --resources /path/to/Orbit/examples/rsi/benchmark/resources.json
python /path/to/Orbit/scripts/rsi_evaluation_e2e.py \
  --orbit /path/to/private-orbit-wrapper \
  --output /path/to/new-control-artifacts \
  --harnessgrad /path/to/patched/HarnessGrad \
  --flashrsi /path/to/patched/FlashRSI
```

The image needs Python 3.12 and PyYAML for the FlashRSI offline Target. The host Python needs the
frameworks' normal dependencies. The control exercises empty/oracle calibration, independent grader
authority, request conflict, cancellation, HarnessGrad H0 plus `raise_step_cap`, and native OPRO with
an explicit offline Target/Worker. It records job reports, artifacts, logs and final resource checks
outside the source tree. OPRO uses train and test in this control; its unused dev split is not claimed
as an executed evaluation. Real model, GPU and full benchmark parity require separate validation.
