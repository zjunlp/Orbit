# A repeatable HarnessGrad + Orbit demonstration

This example runs a real integration with an explicitly **offline scripted actor**. HarnessGrad
loads two public demo tasks, invokes its native `raise_step_cap` control, and evaluates each
candidate. Orbit runs each task independently. No model service or benchmark download is used;
the score change demonstrates wiring and native grading, not learned RSI capability.

## Run it

Prepare the host as described in the [task integration guide](harnessgrad-tasks.md): Linux,
Docker, Bubblewrap, a functioning systemd user manager and Python 3.12+ outside the checkout
and `/tmp`. Use the installed Orbit package containing `assets/harnessgrad/demo.py`.
The example was validated with HarnessGrad `4f30759b71d6e9a083f64f528e29555ac077d9f1`.

```bash
orbit doctor
orbit resources

/srv/hg-venv/bin/python -B "$(orbit harnessgrad-task --sdk-path)/demo.py" \
  --project /srv/HarnessGrad \
  --output-root /srv/harnessgrad-demos
```

Each invocation creates a new output directory and fresh Runs. Existing evidence is retained.
The fixed `harnessgrad-demo` group is convenient for reviewing repeated rehearsals; change it
with `--group`. Use `--orbit /path/to/orbit` when the desired CLI is not on PATH. `--check-only`
performs preflight without invoking the method or submitting tasks. In a fresh terminal, retain
the same `ORBIT_HOME`/`ORBIT_DATA` if you selected a separate demonstration daemon.

The case requests **1 CPU, 1 GiB and 0 GPUs per task**, with two concurrent tasks and a three-minute
execution timeout for each. Allow a few minutes for queueing or a cold daemon. The native
scripted method has a 60-second timeout and runs under HarnessGrad's own sandbox.

## What to show

1. The controller prints `Round 0`, then two task IDs and their independent Orbit Run IDs.
2. HarnessGrad's native verifier measures both baseline tasks as zero. Both actors must have
   exited successfully and written traces; a broken actor is not accepted as a baseline zero.
3. HarnessGrad invokes its original `raise_step_cap` method, which produces a separate candidate
   by changing the step cap from 32 to 50. The control actor reads the public task instruction
   at step 40, so this known edit makes a deterministic difference.
4. `Round 1` launches two more Orbit Runs. Native verification must score both tasks as one.
5. The final `PASS` requires four distinct task Runs, real dispatch receipts, no native invalid
   or harness failures, successful actor exits, completed cleanup and released leases.

```bash
orbit ps -a -g harnessgrad-demo
orbit show RUN --json
orbit logs RUN
orbit artifact RUN harnessgrad/task-result.json
orbit web
```

The controller owns the two rounds; there is no enclosing Orbit experiment Run. The same
`OrbitTrialExecutor` hook can be passed by the real HarnessGrad RSI controller.

## Evidence and failure handling

The printed output directory contains:

```text
report.md                       concise explanation and round/Run table
summary.json                    result, candidate identities and execution/cleanup checks
preflight.json                  readiness report
task.json                       one native task request example
base/                           pristine offline actor fixture
method/{request,reply,trajectory}.json
method/next/                    candidate produced by the native method
round-0/, round-1/              raw native evaluation results and Orbit task receipts
```

Failures exit nonzero and retain available evidence. Inspect `summary.json`, native
`harness_failed`/`invalid`, and task receipts before retrying. Run success alone means the bridge
returned; the actor's own `result.exit_code`, trace and native verdict are separate evidence.
Ctrl-C requests cancellation of this demonstration's known tasks. Inspect their cleanup with
`orbit wait RUN --json` before restarting; requests already in flight can still need lookup by
their submission UUID. Use a fresh invocation for a new rehearsal; there is no implicit resume.

The first implementation's parallel control accepted dispatched tasks whose actor failed to
write into a read-only temporary directory. The demo now rejects that case. The task bridge
sets `HARNESSGRAD_WORK_ROOT` to the candidate itself, keeping a shallow candidate's ancestors
from being rebound over writable task scratch. It preserves native sandbox and source checks.
Dataset setup and verifiers come from the original `load_tasks` function, including HarnessGrad's
answer instructions; merely passing the legacy `scorable` map is insufficient for this checkout.
