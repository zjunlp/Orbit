# Run HarnessGrad experiments with Orbit

`orbit harnessgrad` submits one native [HarnessGrad](https://github.com/zjunlp/HarnessGrad)
experiment as one Orbit Run. HarnessGrad owns the RSI loop, candidate versions, sandboxed
method/harness execution and scoring. Orbit owns admission, the source snapshot, execution
deadline, logs, cancellation, artifacts and resource cleanup. This uses the existing native
process backend and the existing Run API.

The bridge was checked against upstream commit
`9137d64c6002c46e2cc1a831a7fddc0b3811f26f`. It delegates preset/config expansion and
argument parsing to that checkout. Pin the checkout and recheck compatibility after updates.

## Prepare the execution host

Use a Linux host with Docker, Bubblewrap, Python 3.12+ and a functioning systemd user manager
with CPU, memory and task limits. Follow the upstream setup for the selected harness, method,
models and datasets. Keep large resources and the prepared Python environment outside the
checkout. Native sandbox mounts hide `/tmp`; choose an interpreter outside `/tmp` and use
its physical directory path when the home directory is a symlink. For a virtual environment,
keep its `bin/python` entrypoint so its installed packages are retained.

The bridge runs on the Orbit daemon's host. Project, interpreter and external resource paths
refer to that host; this command does not upload them to another machine. Orbit gives each Run
a private HOME. Provide upstream runtime/cache paths explicitly where required instead of
depending on the interactive shell's HOME or an ignored `.env` file. Snapshots include tracked
and nonignored source; ignored dependencies and datasets are not copied.

Use `--env KEY=VALUE` for nonsecret configuration and `--pass-env NAME` for credentials from
the daemon's environment. Do not put secrets in command arguments, config files or `--env`.
The bridge forwards `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` from the daemon for
upstream's systemd resource envelopes.

## Submit and inspect

Orbit options precede `--`; everything after it is a native `harnessgrad run` option:

```bash
orbit harnessgrad \
  --project /srv/HarnessGrad --python /srv/hg-venv/bin/python \
  --cpus 4 --mem 8 --gpus 0 --timeout 120 \
  --pass-env OPENAI_API_KEY --group rsi-study --json \
  -- --config experiments/my-study.json --run-id trial-001

orbit logs <orbit-run-id> --follow
orbit wait <orbit-run-id> --json
orbit artifacts <orbit-run-id> --json
orbit artifact <orbit-run-id> harnessgrad/execution.json
orbit artifact <orbit-run-id> harnessgrad/runs/trial-001/curve.jsonl \
  --output trial-001-curve.jsonl
orbit cancel <orbit-run-id>
```

Use a config from your checkout; `my-study.json` above is a placeholder. Presets and `--set`
overrides also work. `--check` checks Orbit admission without submitting; `-- --check-only`
submits a Run that performs HarnessGrad's native readiness check. `--wait` waits for execution
and cleanup. It exits nonzero for failed/lost/cancelled execution or failed cleanup. A normal
method-requested early stop remains a native successful result. The bridge always enables
`--fail-on-incomplete`, so an incomplete evolution cannot silently appear successful.

The bridge controls output roots even if a config specifies other locations:

```text
output/harnessgrad/
  execution.json              Orbit ID, native paths, task slots and resource envelope
  runs/<native-run-id>/        native metadata, curves, events, trajectories and diffs
  work/<native-run-id>/        native candidate workspace and checkpoints
```

`orbit artifacts` returns paths relative to output. `orbit artifact` streams the original
bytes through the HTTP API, either to stdout or a new file; it refuses to overwrite files.
Native validity, scores and evidence remain in these upstream artifacts. Orbit execution
success is not a claim of model improvement or evaluation validity.

## Resource and lifecycle behavior

- `--cpus`, `--mem` and `--gpus` reserve one Orbit lease for the whole experiment. Native
  `--jobs` defaults to 1; config/preset values are honored. For `files` subjects, each task
  slot gets CPU = reserved CPUs / jobs and memory = reserved GiB × 1024 / jobs, enforced by
  upstream's systemd envelope. The bridge refuses to start when that envelope is unavailable.
  `HG_SANDBOX_PIDS` retains the upstream default of 1024 unless explicitly configured.
- The native driver and verifier are trusted host processes. Their aggregate memory/CPU
  consumption is not capped by a parent cgroup. Docker task limits remain upstream-defined;
  size the Orbit lease for their concurrency and the driver/verifier overhead. Independently
  hosted model servers need their own allocation. This command is not an aggregate hard cap
  on all host processes.
- Bubblewrap and native verifier boundaries stay enabled. The bridge rejects `--no-sandbox`.
  Orbit's Docker shim attaches ownership labels and maps GPU requests to leased GPUs while
  preserving native Docker options, including internal networks. Use the shim-visible
  `docker` command; absolute Docker paths and Docker SDK calls bypass this integration.
- Cancel/timeout stops the Run process group, then cleans its labelled containers, networks,
  volumes and committed snapshot images. Cleanup errors keep the lease active for a retry.
  Untagged resources and other Runs' resources are not removed.
- Each submission starts a fresh experiment. The convenience command rejects native
  `--resume`: upstream checkpoints contain paths to the original workspace. Continuing in
  that workspace requires an explicitly managed native RunSpec; this bridge does not promise
  portable resume or translate an experiment into Orbit benchmark trials.

## Call Orbit from HarnessGrad or another orchestrator

Use subprocess argument arrays and JSON; no shell quoting or direct state-file writes are
needed. The same source-side bridge can produce a reviewable RunSpec without contacting a daemon:

```bash
orbit harnessgrad --project /srv/HarnessGrad --python /srv/hg-venv/bin/python \
  --cpus 4 --mem 8 --plan -- --config experiments/my-study.json > run.json
orbit submit run.json --check --json
orbit submit run.json --json
# Or stream the JSON to: orbit submit - --json
```

Python submission and artifact reading:

```python
import json
import subprocess

def orbit(*args):
    return subprocess.run(["orbit", *args], text=True, capture_output=True)

submitted = orbit(
    "harnessgrad", "--project", "/srv/HarnessGrad",
    "--python", "/srv/hg-venv/bin/python", "--cpus", "4", "--mem", "8", "--json",
    "--", "--config", "experiments/my-study.json", "--run-id", "trial-001",
)
submitted.check_returncode()
run_id = json.loads(submitted.stdout)["id"]
finished = orbit("wait", run_id, "--json")
finished.check_returncode()  # Failed execution or cleanup raises here.
run = json.loads(finished.stdout)[0]
curve = orbit("artifact", run_id, "harnessgrad/runs/trial-001/curve.jsonl")
curve.check_returncode()
points = [json.loads(line) for line in curve.stdout.splitlines() if line]
```

HTTP clients can use the existing authenticated API directly (prefix `/api/v1`):

| Request | Purpose |
| --- | --- |
| `POST /runs/check` with RunSpec JSON | Preflight |
| `POST /runs` with RunSpec JSON | Submit; retain the returned Run ID |
| `GET /runs/:id` | Run state, cleanup state, lease and provenance |
| `GET /runs/:id/wait?timeout=30` | Bounded long poll; re-read until terminal and cleanup is done/failed |
| `GET /runs/:id/logs` | Logs |
| `POST /runs/:id/cancel` | Request cancellation |
| `GET /runs/:id/artifacts` | Output listing |
| `GET /runs/:id/files/<encoded-relative-path>` | Original artifact bytes |

Authenticate with the daemon's bearer token using the existing client connection mechanism.
Submissions are not idempotent: after a transport failure, inspect Runs before retrying a POST.

## Bounded development control

This exercises upstream H0, method invocation, a candidate edit and two measurements without
a model call or downloaded dataset:

```bash
orbit harnessgrad --project /srv/HarnessGrad --python /srv/hg-venv/bin/python \
  --cpus 2 --mem 2 --timeout 5 --env HG_AGENT_BACKEND=mock --wait --json \
  -- --config experiments/quickstart.json --harness loop_plain \
  --set method=raise_step_cap --set jobs=2 --improver none \
  --run-id orbit-control --no-summary
```

The upstream fixture uses a mock actor and scripted method. Its scores do not establish live
model capability. Real Bubblewrap/resource enforcement, native result files, API retrieval
and Orbit cleanup can be checked independently of those scores. Live-model RSI, GPU-backed
experiments and the full upstream benchmark collection require separate validation.

The same pinned checkout's `verify_service` fixture was also exercised with its scripted
service probe, a locally built standard-library service image, real internal Docker networks,
native resource observations and independent verification. H0 and an improvement measurement
completed; cancellation with an active actor/service left no owned Docker resources and released
the lease. These are development controls, not model results. The legacy `verify_exec` fixture's
mount-only path still refuses scoring with `backend_observation_unavailable` upstream; Orbit
preserves that nonzero exit and its evidence. It does not bypass native admission policies.
