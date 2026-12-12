# RoboMME

Orbit registers two separate splits from the
[pinned RoboMME revision](https://github.com/RoboMME/robomme_benchmark/tree/224ca4100395cf934789037c2332eb61cc629a73).
Counting, Permanence, Reference and Imitation each contain four tasks. The public
[test recipe](https://github.com/RoboMME/robomme_benchmark/blob/224ca4100395cf934789037c2332eb61cc629a73/scripts/evaluation.py)
uses 50 episodes per task and 1,300 controls (800 episodes). The
[OOD recipe](https://github.com/RoboMME/robomme_benchmark/blob/224ca4100395cf934789037c2332eb61cc629a73/doc/ood_split.md)
uses 20 episodes per task and 1,500 controls (320 episodes). Both budgets exclude demonstrations.
`initialStateId` selects the upstream episode index. The native metadata supplies its
seed and difficulty. The benchmark uses two native RGB cameras, the first task goal, the Panda
joint state and eight-dimensional joint-angle commands. The official `pi05_baseline` configuration
executes 16 controls per query. CPU verification
checks the frozen initial state, controller inputs, stop status and score. Orbit records simulator
errors as invalid episodes with native diagnostics. The official success rate counts them as
failures. A simulator error stops the shared Solve batch. Episodes that have yet to start are
reported as missing. Trial review includes the two control videos and saves any
native reset demonstration as separate videos.

The registration covers the original and OOD joint-angle evaluation protocols. RoboMME-Plus
uses different test settings and action rules and is outside this recipe. The training HDF5
archive is optional for evaluation because the test metadata and reset logic ship with the source.

## Build and register

Set `ROBOMME_SOURCE` to the pinned checkout above. Set `ROBOMME_MANISKILL` to RoboMME's
[pinned ManiSkill fork](https://github.com/YinpeiDai/ManiSkill/tree/07be6fbc66350ddca200abfb0a11b692f078f7fd).
Use a headless NVIDIA Vulkan-capable simulator node.

```bash
embodied=examples/bench-adapters/embodied
recipe="$embodied/benchmarks/robomme/configure_robomme.py"
python3 -B "$recipe" --source "$ROBOMME_SOURCE" --maniskill-source "$ROBOMME_MANISKILL" \
  --simulator-base pytorch/pytorch:2.9.1-cuda12.8-cudnn9-runtime --build-tag orbit/robomme-simulator:native
python3 -B "$recipe" --source "$ROBOMME_SOURCE" --benchmark-image orbit/robomme-simulator:native \
  --output-dir "$ROBOMME_CONFIG"
registration="$ROBOMME_CONFIG/robomme-test-joint-native"
orbit bench add-file "$registration/benchmark.json"
python3 -B "$embodied/plan.py" --reference-source "$ROBOMME_SOURCE" \
  --reference-file "$registration/reference.json" --all-tasks --standard \
  > "$registration/samples.json"
```

Use `robomme-ood-test-joint-native` in place of `robomme-test-joint-native` for OOD.
For an integration run, replace `--all-tasks --standard` with `--task StopCube --initial-state 0`.
See the [official baseline recipe](../../policies/robomme-pi05/README.md) for Policy setup.

## History-aware policies

The released pi0.5 baseline uses the latest observation. For policies with memory, pass
`--history` at registration and use the resulting `-joint-history-native` registrations.
The additional string observation `history` decodes with
`orbit_embodied.robomme.unpack_history` into the
[reference buffer](https://github.com/RoboMME/robomme_policy_learning/blob/ac846a9a4aec841e483b1dc5d620dfe426bde853/examples/robomme/eval.py#L162-L201).
The first request includes every front camera demonstration frame plus the initial control
observation, the corresponding joint and finger states and `exec_start_idx`. Later requests
contain the intervening observations. The latest wrist image remains a separate field.
This input requires a policy with the matching history profile. It does not enable memory on
the released baseline. The policy transport's 64 MiB message limit still applies.
