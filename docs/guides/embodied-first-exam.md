# Prepare Embodied First Exam

Orbit loads Embodied First Exam (EFE) through the Harbor adapter using the upstream task
definitions and their original environment and verifier requirements. Preparation checks the
task listing. Individual tasks can still need a simulator, licensed assets or a particular GPU.

## Prepare and inspect

```bash
orbit bench resources embodied-first-exam
orbit bench prepare embodied-first-exam
orbit logs <preparation-run> -f
orbit wait <preparation-run>
orbit bench preparation <preparation-run>
```

The recipe obtains a pinned EFE checkout and registers its `tasks` directory after adapter
validation and confirmed preparation cleanup. The installed recipe's exact revision and
official source URL appear in `bench resources embodied-first-exam`. Host Git and Python 3.11 or newer on the daemon PATH as `python3` are required.
Task execution also needs Docker and the hardware declared by the selected task.
Orbit prepares task images when the tasks run.

To reuse a clean checkout at the recipe's pinned revision, pass its path with `--reuse`.

```bash
orbit bench prepare embodied-first-exam --reuse source=/data/embodied-first-exam
```

Keep Orbit's preparation directory separate from the checkout and outside the Orbit installation.
See [resource preparation](benchmark-resources.md) for retry, cancellation and existing-definition
import behavior.

## Select the EFE 3.0 core set

The recipe uses `efeSet=core` at
[`d069b7e1`](https://github.com/mll-lab-nu/embodied-first-exam/tree/d069b7e1cf76d192839271a59db821c2f1eaf501).
The [runner](https://github.com/mll-lab-nu/embodied-first-exam/blob/d069b7e1cf76d192839271a59db821c2f1eaf501/scripts/efe.py)
and [ranking rules](https://github.com/mll-lab-nu/embodied-first-exam/blob/d069b7e1cf76d192839271a59db821c2f1eaf501/docs/protocol/running.md#results)
include every shipped mode for each of the 481 tasks in `docs/core_set.toml`. This gives
951 directories (481 standard, 416 privileged, 54 realtime). Compare only matching mode,
cutoff, reset budget, slowdown, network and, for wall-clock matches, verifier CPUs.
Orbit reports core success by configuration and leaves the combined score empty when
configurations differ. A complete run has one valid result per selected core directory.
Use `--seeds 1` for this protocol. Repeat seeds are a separate experiment.

For an existing checkout, use a separate registration to select one mode or examine all
2,404 directories including excluded tasks. The latter has no core ranking.

```bash
orbit bench add efe-standard /data/embodied-first-exam/tasks --adapter harbor -c efeSet=core -c efeMode=standard
orbit bench add efe-all /data/embodied-first-exam/tasks --adapter harbor -c efeSet=all
```

`efeMode` accepts `standard`, `privileged` or `realtime`. A plain Harbor registration keeps its
original directory listing and committed instances. EFE 3.0 registrations require the pinned
clean checkout. At solve and verification, Orbit runs the upstream `task_seed.py materialize`
in private staging. A deterministic draw from the task ID and Orbit seed chooses uniformly
among allowed seeds. Both copies get the same instance, instruction and hashes. Review shows
the chosen instance seed. Calibration treats a reference solution as partial if its declared
seeds cover only a subset of the possible draws. The solver receives the task's exact instruction and cutoff.
Standard and realtime tasks that declare `efe-robot` use the original in-image stdio MCP server.
Registrations containing these tools need an MCP-capable CLI.

A valid result needs binary `success` in the original reward JSON and a matching reward.
Infrastructure, missing-verdict and grader errors are invalid. First-attempt success follows
`first_success`, or the graded verdict without resets and zero after a reset when that
information is available. A simulator error attributed to agent actions stays a graded result.
The MetaWorld+ trajectory viewer accepts the 2.1 and 3.0 journals.

## Choose tasks the current setup can run

Use the registration name reported by preparation (normally `embodied-first-exam`).

```bash
orbit bench tasks embodied-first-exam
orbit bench coverage embodied-first-exam --all
orbit doctor
```

With the default safety settings the pinned core currently has **no supported tasks**.
The resource monitor needs host namespaces, and most tasks also require network filtering.
Review each unsupported reason before selecting a task. GPU models, per-role resources, native
runtime conditions and licensed-data requirements are not interchangeable. Licensed-data
volume support remains incomplete. Preparation lists unmet conditions and preserves the
default restrictions. Harbor records each optional deviation you select. See the
[adapter guide](bench-adapter.md) for the supported contract and configuration.

The Orbit CLI harness does not provide Harbor's native agents, the EFE usage gateway,
provider-tool restrictions, token limits or upstream retry scheduling. Runs using exceptions
or selected tasks are local evaluations. Keep the actual network and resource conditions
with results and never claim official leaderboard equivalence.

To check an available task, supply its ID to `calibrate`.

```bash
orbit bench calibrate embodied-first-exam --task <supported-task-id> --seeds 2
```

This starts real control Runs, can prepare task images and consumes the task's declared
resources. Review empty/oracle scores, validity, repeatability, cleanup and rescore evidence.
Only the selected tasks are checked. Registration or a bounded control result does not establish
full EFE coverage, GPU calibration or equivalence across simulators. See
[benchmark availability](benchmark-availability.md) for how Orbit reports these limits.

Web provides the same flow under **Benchmarks → Prepare resources → Embodied First Exam**.
After registration, review tasks and unsupported reasons before creating an evaluation.
