# Bounded policy integration checks

Register the native benchmark and real model policy, then prepare a frozen sample plan containing
2–5 episodes. Prefer different initial states of a representative task. See the
[embodied quickstart](embodied-quickstart.md) for registration and planning.

```bash
orbit bench calibrate libero-native --policy groot-n17-libero \
  --sample-plan "$SAMPLE_PLAN" --budget 20
```

The benchmark must support fixed batches. For single-episode registrations such as RLBench, use
the [ordinary evaluation and rescore procedure](embodied-onboarding.md#组合验收).
Calibration fixtures cannot stand in for real models in
this mode. The plan is used as supplied; task sampling and legacy seed/oracle flags do not apply.
The existing `empty`/`oracle` calibration command is unchanged when `--policy` is absent.

The daemon creates an ordinary BenchJob with fixed batch membership. Compatible episodes share
their solve Run and model service. Each episode independently verifies its saved evidence on CPU;
by default, the first episode is also rescored without rerunning the model. A valid native failure
score can pass the integration check: model task success and integration validity are separate.
The report checks frozen identity, shared execution, trusted scores, CPU verification, rescore and
cleanup. A successful policy check does not count as calibration of the benchmark
itself. CLI and Web identify the scope as sampled policy integration.

`--budget` defaults to 20 minutes and accepts a positive value up to 30. This is the total wall-clock
budget from job creation, including queueing, model startup, solve, verification and automatic
rescore. At exhaustion, the daemon records the deadline failure, stops unfinished solve/verify work
and skips further verification/rescore. It still waits for confirmed cleanup before the report ends.
Cleanup can extend beyond the execution budget. Restart preserves the original deadline; expired
work receives stop intent before recovered queued Runs are scheduled. Closing the CLI does not
remove the daemon's budget. `--wait` only limits how long the CLI waits for a report.

The budget remains active during adapter planning, scoring and automatic rescore, even when no new
Run has been created yet. After all requested work ends, its execution completion time is frozen as
`budget.executionEndedAt`. Work finished within the deadline keeps its budget result while cleanup
continues, including across restart. A delayed cleanup cannot cause a new execution-budget failure.
The final report still waits for cleanup; CLI and Web show that waiting stage. Explicit later CPU
rescore does not reopen or rewrite the original acceptance budget.

Cancellation also finds job-owned Runs persisted before their Trial linkage was written. Acceptance
waits for all owned current and historical Runs to terminate, finish cleanup and release their
leases. A successful new verifier does not hide an older verifier awaiting cleanup; cleanup events
resume the waiting report without rerunning the model or verification.

The policy command exits nonzero if the requested integration check does not pass. Results and
incomplete checks stay visible; reaching the deadline is never reported as a pass. Evidence and
previous scores remain available. Bounded policy checks cannot adopt results through consolidation.
An explicit later CPU rescore can inspect saved evidence, but does not erase the original exhausted
acceptance budget or turn that incomplete check into a pass.

Web **Benchmarks → Local setups → Calibrate** offers a registered-policy name, a sample-plan
JSON file and the total budget for policy-only benchmarks that support fixed batches. Files may
be at most 1 MiB. Selecting a replacement immediately removes the previous plan and disables Start
until the latest file has been read and its basic structure and 2–5 episode count checked (or the
registration's lower batch limit). Failed, cleared or obsolete reads cannot restore an older plan.
The preview shows the selected filename, ordered task IDs, episode count and plan digest; the
daemon still validates the complete plan, digest and registered policy before accepting it.
Invalid budgets are blocked. The dialog scrolls its content while keeping Cancel and Start visible
on narrow screens. [Request recovery](evaluation-recovery.md) retains the submitted plan unchanged.

The Calibration tab points single-episode registrations to the ordinary evaluation and rescore
workflow. The expanded row lists policy checks separately from benchmark calibration. The CLI's
`--json` response includes the policy, episode count, budget/deadline, individual checks and any
checkpoint scope warnings recorded at submission.

These checks are intended to keep normal onboarding near a 10–30 minute validation budget once
assets are ready. Benchmark native-semantic calibration and complete-suite statistical equivalence
need their own evidence and declared scope; this command makes neither claim.
