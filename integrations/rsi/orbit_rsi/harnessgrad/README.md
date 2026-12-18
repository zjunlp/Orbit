# HarnessGrad provider

Use a HarnessGrad checkout with the external evaluation hook. Install the Orbit SDK and this
integration in the same Python environment. In a source checkout, add `packages/orbit/assets/python`
and `integrations/rsi` to `PYTHONPATH`.

Save the following as a local provider file, replacing the benchmark and work directory.

```json
{"benchmark":"my-benchmark","work_root":"/srv/experiments/hg"}
```

Append these options to the HarnessGrad run command.

```sh
--evaluation-provider orbit_rsi.harnessgrad:create_provider --evaluation-config /path/to/provider.json
```

- By default `candidate.py` runs the exported Python entrypoint. The image or configured mounts
  must already provide its dependencies. Credentials stay in the daemon environment.
- Set `harness` for a fixed H₀, or add `bundle_from` for an editable CLI bundle. See the
  [RSI guide](../../../../docs/guides/rsi-evaluation.md) for the provider options.
- HarnessGrad `9ab36b5` accepts an optional [scheduling object](../../../../docs/guides/rsi-evaluation.md#measured-progress-for-concurrent-chains)
  in the provider file for automatic DGM and RRSI progress. Search batches enable online estimates
  without prior history. Retain the Orbit home, work root and per-round `workload.json` on recovery.
- Keep HarnessGrad's `jobs` at 1. Orbit schedules all tasks and repetitions.
- The default `score_scale` is `native`. Add `"score_scale":"unit"` for a search method that
  expects fitness in [0, 1]. The plugin maps `score` from [0, 100] or uses the official
  metric's declared range. The original trial value stays in `verdict.evidence.value`.
  Changing the scale or the bounds for unit scoring requires a new round.
- `feedback.py` returns the benchmark's aggregate and per-task repetitions in seed order.
  A failed measurement keeps diagnostics and has no aggregate. Missing traces have a status.
  Source mode returns candidate JSONL, CLI mode returns pinned ATIF.
- Keep each round's `orbit/ticket.json` and source. HarnessGrad versions with the recovery hook
  can reopen a retained measurement. A changed selection or candidate requires a new round.

To run a fixed Codex baseline, set `harness.agent` to `codex` in the Orbit provider.
HarnessGrad `e82ebf6` still checks the supplied candidate before calling the provider. Pass an
exportable Python candidate such as [the control](../../../../examples/rsi/harnessgrad_control).
The framework rejects its own Codex wrapper with `external_adapter` at this step.
