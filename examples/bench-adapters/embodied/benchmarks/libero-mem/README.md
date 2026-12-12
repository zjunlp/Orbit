# Native LIBERO-Mem

The default registration follows the [released evaluation loop](https://github.com/libero-mem/libero-mem/blob/0eee0defa4024e51511b6e15a79f30e9620209de/scripts/mem_6_run_evaluation_env_pred.py#L1143-L1342).
It selects the first 20 demonstrations for each of ten tasks. The unseen registration selects
the last 20. Each split has its own profile and 200 episodes.

| Split | Registration | Demonstration numbers |
| --- | --- | --- |
| `seen` (default) | `libero-mem-native` | 1–20 |
| `unseen` | `libero-mem-unseen-native` | 101–120 |

After restoring the recorded state, the simulator settles for 20 steps. Each control step
advances the native goal timers once before applying the action. The policy replans every step.
The episode runs for the larger of the task's preset budget and the demonstration length after
trimming leading idle actions and appending 20 steps. The plan freezes each budget separately.

The primary score averages the fraction of completed ordered subgoals within each task and
then averages the task scores. The separate success rate requires the whole sequence and a
true native goal signal at the final control, with no native overshoot. For example, in a
synthetic run a robot may finish the sequence and then lift the bowl again. It retains the
completed subgoals and loses final success. The verifier checks the ordered predicates with
original object IDs, the allowed branch, the demonstration number and the full horizon.
A transition to an intermediate goal alone cannot count as whole-sequence success.

## Verification scope

All 400 selected states and budgets matched a separate extraction using the released
sorting and action-trimming functions. Five episodes needed more steps than the task
preset. CPU simulator checks covered reset and control for all ten tasks in both splits.
A synthetic zero-action policy ran the first 200-control episode in each split, with
independent evidence verification for both. No model score follows from these checks.

## Build and register

Set `LIBERO_MEM_SOURCE` to [the pinned source](https://github.com/libero-mem/libero-mem/tree/0eee0defa4024e51511b6e15a79f30e9620209de),
`LIBERO_MEM_RAW` to the directory of ten [LIBERO-Mem-Raw HDF5 files](https://huggingface.co/datasets/libero-mem/LIBERO-Mem-Raw/tree/61917674055e8b1cbbfd22c1b54c28d20c1a1584)
and `LIBERO_MEM_BASE` to the MuJoCo 3.3.2 [Fast-WAM LIBERO simulator base](../../policies/fast-wam/README.md).
Use a host Python with NumPy and h5py for the build. Preparation checks every file hash and
keeps only the selected states, episode numbers and budgets in the image.

```bash
config=examples/bench-adapters/embodied/benchmarks/libero-mem/configure_libero_mem.py
python -B "$config" --source "$LIBERO_MEM_SOURCE" --base-image "$LIBERO_MEM_BASE" \
  --raw-data "$LIBERO_MEM_RAW" --build-tag orbit/libero-mem:raw
for split in seen unseen; do
  python -B "$config" --source "$LIBERO_MEM_SOURCE" --base-image "$LIBERO_MEM_BASE" \
    --split "$split" --benchmark-image orbit/libero-mem:raw --output-dir "$LIBERO_MEM_CONFIG"
done

registration="$LIBERO_MEM_CONFIG/libero-mem-native"
orbit bench add-file "$registration/benchmark.json"
python -B examples/bench-adapters/embodied/plan.py --reference-source "$LIBERO_MEM_SOURCE" \
  --reference-file "$registration/reference.json" --all-tasks --standard > "$registration/samples.json"
```

Register a policy with the 256-pixel raw LIBERO observation profile and `replanSteps` set to 1.
For [OpenPI π₀.₅](../libero/README.md), use its `--protocol openpi` policy JSON with a new
name and the one-step replan interval. This tests the chosen policy in the released scenes.
Orbit uses the native off-screen simulator and its independent policy connector. The upstream
SlotVLA model and training pipeline are outside this integration.

## Earlier timing recipe

For the earlier [VoLoAgent timing](https://github.com/NVlabs/VoLoAgent/blob/b4e623079ca8498a16bcd5016920d71f76c44d30/examples/libero/run_mem_eval.py),
build a separate image with `--initial-states` pointing to the ten pinned
[RLinf files](https://github.com/anHappyDog/RLinf/tree/8d0f7cffcd5d315182faa104adb31b9ca52de9e4/evaluations/libero/init_states/libero_mem).
Pass `--split volo-agent` at registration. This produces `libero-mem-volo-agent-native`,
with ten settle controls, eight-action chunks, a budget of at least 300 controls or 250 per
subgoal, and early stopping at first complete success. Its reports average episode fractions.
