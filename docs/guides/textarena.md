# Prepare TextArena

Orbit uses its Harbor adapter to run TextArena tasks produced by the official Harbor converter.
The preparation recipe selects the converter's 38 reference-supported games; it does not claim
support for every TextArena environment or arbitrary multiplayer configurations.

## Prepare and inspect

```bash
orbit bench resources textarena
orbit bench prepare textarena --set harborPython=/opt/harbor-venv/bin/python
orbit logs <preparation-run> -f
orbit wait <preparation-run>
orbit bench preparation <preparation-run>
```

The recipe downloads a pinned Harbor checkout, runs its TextArena converter with the bundled
`oracle_tasks.json` selection and writes the generated tasks into the preparation directory.
`bench resources textarena` shows the exact revision and source URL for this Orbit version.
Host Git and Python 3 are required; Docker is needed for task execution. A preparation Run
validates task discovery and registers the resulting Harbor setup after confirmed cleanup.
It does not execute every game, install a model or establish calibration.

To reuse an existing checkout at the recipe's pinned revision:

```bash
orbit bench prepare textarena --set harborPython=/opt/harbor-venv/bin/python --reuse source=/data/harbor
```

The supplied checkout must have no tracked edits. Keep the separate preparation directory
outside the Orbit source/install tree; the generated task output lives there. See
[resource preparation](benchmark-resources.md) for directory ownership, cancellation, retries,
proxy settings and importing an already prepared definition.

## Check the registered setup

Use the registration name reported by `bench preparation` (normally `textarena`):

```bash
orbit bench tasks textarena
orbit bench coverage textarena --all
```

Review unsupported reasons and choose a supported task from that listing. To run a bounded
control check deliberately:

```bash
orbit doctor
orbit bench calibrate textarena --task <supported-task-id> --seeds 2
```

Calibration starts real control Runs and may build or pull task images. Review the
reported empty/oracle results, repeatability and cleanup before using this setup
for comparisons. A successful sample is evidence for that sample, not all games or live-model
performance. For supported game servers the official Trial adds a Compose overlay only to the
game service. The trial review includes recorded actions and observations when present.
This is environment evidence. Inspect the Agent session separately. Official Trials cannot be rescored yet.

In Web, **Benchmarks → Prepare resources → TextArena** offers the same preparation and status
flow. The guide opens inside the page; its source links require network access. After
registration, inspect the setup's tasks and coverage before creating an evaluation.
