# FlashRSI evaluator

Use the [optional integrations package](../../README.md) with a FlashRSI checkout that exposes
`evaluation.factory` (tested at `9f0faa1`). Keep the usual agent, algorithm and split configuration.

```yaml
benchmark:
  name: my-text-benchmark
evaluation:
  factory: orbit_rsi.flashrsi:create_evaluator
  options:
    work_root: /tmp/flashrsi-evaluations
    score_scale: unit
```

- Source mode exports the selected Snapshot. The solve runtime needs FlashRSI and the importable
  Target class. Use one public text question per task. Prompt edits affect solving only.
- For a registered or frozen Orbit method, set `harness`. Use `bundle_from` with a registered CLI
  method for editable instructions. See the [RSI guide](../../../../docs/guides/rsi-evaluation.md).
- Fitness requires a higher-is-better task or sample mean. The default `native` preserves official
  units. Use `unit` for algorithms such as GEPA that test for a perfect score of 1. It maps
  Orbit score percentages or the metric's declared bounds to [0, 1]. The final
  `OrbitEvaluation` message keeps the original value, unit range, report revision and Run IDs.
- Each call needs unique task IDs. Submit repeats in separate calls. With GEPA, use a minibatch
  size dividing the training split to avoid repeated IDs from padding. Target errors retain diagnostic
  feedback and cannot be used for fitness. Missing native feedback stops delivery. CLI traces have an explicit availability flag. Shared or incomplete token
  totals are omitted.

## Workspace benchmarks and fixed task IDs

For SWE-bench Verified and single-step Terminal-Bench 2.1 or 4.1.1, select a registered CLI
with a reviewed profile. For an editable CLI, choose a Snapshot directory containing
the instruction file that the CLI actually reads. The following example assumes
that the editable file is `instructions/AGENTS.md`. Replace the benchmark and profile
names with your registrations.

```yaml
benchmark:
  name: terminal-bench-4
  split_manifest: /srv/study/roles.json
evaluation:
  factory: orbit_rsi.flashrsi:create_evaluator
  options:
    work_root: /srv/study/flash
    score_scale: unit
    harness: {name: solver, agent: codex, auth: reviewed-profile}
    bundle_from: instructions
```

The default `bundle_scope: editing` exports the selected files visible for editing. For
[MiniAgent](../../../../examples/rsi/workspace/), set `bundle_from: "."` and
`bundle_scope: execution` to deploy the complete execution tree with runtime and tools.
The algorithm still controls which components it can change. Only deploy reviewed
snapshots that contain no credentials. Both scopes use the same Orbit CLI submission.

Use FlashRSI's ordered JSON manifest, for example
`{"train":["task-b","task-a"],"dev":["task-c"],"test":["task-d"]}`.
Use the exact supported IDs from `orbit bench info NAME --method codex --json`.
The plugin uses the manifest reader shipped with FlashRSI `9f0faa1`, preserves order,
and refuses missing, unsupported or overlapping IDs. Omit `split_counts`, ratios
and `limit`. A changed partition invalidates reuse of a call ID even if the selected
minibatch is unchanged. For HarnessGrad, supply the same train IDs and map the
test IDs to `eval` in its separate `--split` file. Keep GEPA development tasks apart.

The public question comes from the adapter. Orbit executes the registered CLI in
the task environment and owns grading. Terminal-Bench uses one Harbor Trial per
attempt. Its official mean reward can include fractional credit even when the
full-resolution rate is zero. A missing separate verification Run is expected.

## Measured scheduling progress

FlashRSI `f8110f4` supports a [scheduling object](../../../../docs/guides/rsi-evaluation.md#measured-progress-for-concurrent-chains)
under `evaluation.options`. GEPA and OPRO send measured proposal times and stable call IDs.
The daemon learns from zero history. GEPA labels conditional transitions separately and
held-out scoring stays out of the search history.
Retain the work root on replay. This revision already includes call ID support, so skip the patch below.

## Resume a measurement

Pass a stable, experiment-scoped ID to `await evaluator.evaluate(target, tasks, call_id="exp7-step-1")`.
A retry with the same ID and intent reads the original job and report from the SDK checkpoint.
A new ID or no ID requests another measurement. Keep the same work directory.

For the older runner at `9f0faa1`, the optional [call site patch](call-ids.patch) forwards IDs when
`run.evaluation_id` is set. From the Orbit checkout, apply it to a compatible framework checkout.

```sh
git -C "$FLASHRSI" apply "$PWD/integrations/rsi/orbit_rsi/flashrsi/call-ids.patch"
```

Use a fresh ID per experiment. Reuse it only to replay the same evaluation order. This recovers
evaluation calls by position and distinguishes frozen tests. Optimizer and Worker state remain
FlashRSI's responsibility. A changed Snapshot, prompt or task order at an existing position fails.

Run `PYTHONPATH="$FLASHRSI" python -B scripts/test_flashrsi_evaluation.py` from Orbit using the
framework's environment. The tests use the real framework with an in-memory Orbit client.
