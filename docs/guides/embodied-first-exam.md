# Prepare Embodied First Exam

Orbit loads Embodied First Exam (EFE) through the Harbor adapter using the upstream task
definitions and their original environment and verifier requirements. Preparation checks the
task listing; it does not make every simulator, licensed asset or GPU task runnable.

When reusing a checkout, initialize the pinned recursive submodules, including
`third_party/RoboTwin/XPolicyLab`. Orbit validates the full source and does not update
a reused checkout. The upstream setup specifies Harbor 0.23.0. Discovery with 0.27.0
does not establish simulator or scoring parity.

Tasks that share host PID or cgroup namespaces are excluded by default. Only on a suitable
host with a trusted monitor and explicit approval, add `--set hostNamespaces=allow`. This does
not supply simulator images, devices, licensed data or a working live controller.

## Prepare and inspect

```bash
orbit bench resources embodied-first-exam
orbit bench prepare embodied-first-exam --set harborPython=/opt/harbor-venv/bin/python
orbit logs <preparation-run> -f
orbit wait <preparation-run>
orbit bench preparation <preparation-run>
```

The recipe obtains a pinned EFE checkout and registers its `tasks` directory after adapter
validation and confirmed preparation cleanup. The installed recipe's exact revision and
official source URL appear in `bench resources embodied-first-exam`. Host Git is required;
task execution also needs Docker and the hardware declared by the selected task.
Task images are prepared when the tasks run, not by completing registration alone.

An existing clean checkout at the recipe's pinned revision can be reused in place:

```bash
orbit bench prepare embodied-first-exam --set harborPython=/opt/harbor-venv/bin/python --reuse source=/data/embodied-first-exam
```

Keep Orbit's preparation directory separate from the checkout and outside the Orbit installation.
See [resource preparation](benchmark-resources.md) for retry, cancellation and existing-definition
import behavior.

## Choose tasks the current setup can run

Use the registration name reported by preparation (normally `embodied-first-exam`):

```bash
orbit bench tasks embodied-first-exam
orbit bench coverage embodied-first-exam --all
orbit doctor
```

Review each unsupported reason before selecting a task. GPU models, per-role resources, native
runtime conditions and licensed-data requirements are not interchangeable. Licensed-data
volume support remains incomplete. Unsupported privileged, network or task conditions remain
explicit; preparation does not silently relax them. Harbor's optional deviations, where
implemented, must be chosen explicitly and are recorded; see the
[adapter guide](bench-adapter.md) for the supported contract and configuration.

To check an available task deliberately:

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
