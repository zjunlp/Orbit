# Native CLIPort

The four registrations cover the upstream [language and demonstration test splits](https://github.com/cliport/cliport/blob/2be5c47b5bb9bb7040ad90693288b87b1e18e7ad/cliport/dataset.py#L355-L449).

| Benchmark | Tasks | Native action |
| --- | --- | --- |
| `cliport-language-test-native` | 16 suction tasks | Pick and place XYZ and XYZW quaternion pairs, 14 values in total |
| `cliport-language-test-push-native` | 2 Separating Piles variants | Spatula push from one XY endpoint to another, 4 values in total |
| `cliport-demo-test-native` | 9 demonstration tasks | Pick and place, 14 values |
| `cliport-demo-test-push-native` | Sweeping Piles | Spatula push, 4 values |

Both actions use world coordinates in metres. The native push primitive computes its own
height and tool rotation. Orbit checks the task's primitive and end effector at reset
and enforces the corresponding action profile when binding a policy.

The simulator uses PyBullet 3.0.4 in DIRECT mode on CPU and advances physics at 480 Hz.
A policy receives three RGB-D camera pairs plus either the current language subgoal
or the demonstration's final three RGB-D views.
The episode ends at the primitive limit computed during reset or when the simulator
signals termination. The primary score is the sum of native rewards for the episode,
including partial credit. A reward above 0.99 is reported as an
additional completion metric. The 5 fps review video advances one frame per primitive.

[Upstream source and quickstart](https://github.com/cliport/cliport/tree/2be5c47b5bb9bb7040ad90693288b87b1e18e7ad) ·
[Official v1.0.0 assets and checkpoint](https://github.com/cliport/cliport/releases/tag/v1.0.0)

## Build and freeze the test plan

Use a host Python 3.11 virtual environment with NumPy and place sources, assets, weights
and generated files outside the Orbit checkout. Download the release's `google.zip`
(SHA-256 `294dca8ba54d8af66f228bdc2c035e43ff2f39f5868f23b26ab455b0859af768`) and
extract the `google/` directory as `CLIPORT_GOOGLE_ASSETS`. The image contains the other
simulator assets from the pinned source.

```bash
git clone https://github.com/cliport/cliport "$CLIPORT_SOURCE"
git -C "$CLIPORT_SOURCE" checkout 2be5c47b5bb9bb7040ad90693288b87b1e18e7ad
configurator=examples/bench-adapters/embodied/benchmarks/cliport/configure_cliport.py
python3 -B "$configurator" --source "$CLIPORT_SOURCE" --build-tag orbit/cliport:reference
python3 -B "$configurator" --source "$CLIPORT_SOURCE" --benchmark-image orbit/cliport:reference \
  --google-assets "$CLIPORT_GOOGLE_ASSETS" --plan-seeds "$CLIPORT_CONFIG/test-seeds.json" --jobs 4
python3 -B "$configurator" --source "$CLIPORT_SOURCE" --benchmark-image orbit/cliport:reference \
  --google-assets "$CLIPORT_GOOGLE_ASSETS" --seed-catalog "$CLIPORT_CONFIG/test-seeds.json" \
  --output-dir "$CLIPORT_CONFIG"

config="$CLIPORT_CONFIG/cliport-language-test-native"
orbit data add cliport-google-assets "$CLIPORT_GOOGLE_ASSETS"
orbit bench add-file "$config/benchmark.json"
python3 -B examples/bench-adapters/embodied/plan.py --reference-source "$CLIPORT_SOURCE" \
  --reference-file "$config/reference.json" --all-tasks --standard > "$config/samples.json"
```

To register and plan the push suite, repeat the last two commands with
`config="$CLIPORT_CONFIG/cliport-language-test-push-native"`.

The [native demo generator](https://github.com/cliport/cliport/blob/2be5c47b5bb9bb7040ad90693288b87b1e18e7ad/cliport/demos.py)
tries odd seeds beginning at 10001, retaining oracle rollouts whose cumulative
reward exceeds 0.99. The planner follows this recipe when generating fresh seeds.
To evaluate an existing language test dataset, add `--test-data "$CLIPORT_TEST"`
to the planning command. It reads the seed from each `<task>-test/action/NNNNNN-SEED.pkl`
filename in episode order and skips oracle generation.

The [single-task evaluator](https://github.com/cliport/cliport/blob/2be5c47b5bb9bb7040ad90693288b87b1e18e7ad/cliport/eval.py#L85-L143)
seeds Python once for the test run and NumPy once per demo. Some tasks shuffle a
shared color palette. The v3 catalogue captures the Python RNG position and palettes
for each episode in run 0. At execution, Orbit restores the corresponding state and
checks the initial RGB-D, instruction and primitive limit. This assumes that the
policy runs separately and does not change the simulator's RNG. Regenerate v2
catalogues before registering. Use `--episodes 1` with `--all-initial-states` for
smoke tests. Standard plans require 100 episodes per task.

## Demonstration-conditioned test

Generate the upstream [test demonstrations](https://github.com/cliport/cliport#dataset-generation)
and point `CLIPORT_TEST` at the directory containing the ten `<task>-test` folders.
The planner freezes the seed list and hashes each episode's color and depth files.
The simulator verifies these hashes and reads the final frames from native Python
pickles. Use only trusted demonstrations. Register a policy matching the demo
profile, including the six `goal_` fields.

```bash
python3 -B "$configurator" --source "$CLIPORT_SOURCE" --benchmark-image orbit/cliport:reference \
  --conditioning demo --test-data "$CLIPORT_TEST" --plan-seeds "$CLIPORT_CONFIG/demo-seeds.json"
python3 -B "$configurator" --source "$CLIPORT_SOURCE" --benchmark-image orbit/cliport:reference \
  --conditioning demo --seed-catalog "$CLIPORT_CONFIG/demo-seeds.json" --output-dir "$CLIPORT_CONFIG"
orbit data add cliport-test-demos "$CLIPORT_TEST"
for name in cliport-demo-test-native cliport-demo-test-push-native; do
  config="$CLIPORT_CONFIG/$name"
  orbit bench add-file "$config/benchmark.json"
  python3 -B examples/bench-adapters/embodied/plan.py --reference-source "$CLIPORT_SOURCE" \
    --reference-file "$config/reference.json" --all-tasks --standard > "$config/samples.json"
done
```

## Mean test reward

Save the pick/place and push reports for the same split using
`orbit bench report JOB --json`. The reducer requires both complete reports and
returns per-task and overall mean reward on the native 0–1 scale. Language covers
1,800 episodes and demonstrations cover 1,000. Keep the two splits separate.

```bash
python3 -B examples/bench-adapters/embodied/benchmarks/report_manipulation.py \
  --method candidate cliport pick.json push.json
```

## Run the released CLIPort policy

The benchmark can be registered without model weights. To run the released reference
policy, extract the multi-language-conditioned 1000-demo checkpoint
`steps=400000-val_loss=0.00014655.ckpt` as `model.ckpt` and the matching
`.hydra/config.yaml` as `config.yaml` from the official quickstart archive.
Add the [OpenAI CLIP RN50 weights](https://openaipublic.azureedge.net/clip/models/afeb0e10f9e5a86da6080e35cf09123aca3b358a0c3e3b6c78a7b63bc04b6762/RN50.pt)
as `RN50.pt`. Put all three files under `CLIPORT_WEIGHTS`. The configurator and the
offline policy service check their digests. The service preserves the module modes
from the upstream checkpoint loader, including training-mode BatchNorm in the U-Net.
The same weights serve both language profiles. The push Policy sends the two XY endpoints from
the model's pose predictions. The pick/place Policy is version 3.
The service requests one CUDA GPU independently
of the CPU simulator. Set GPU eligibility in the [daemon configuration](../../../../../docs/guides/multi-node.md).

```bash
config="$CLIPORT_CONFIG/cliport-language-test-native"
policy=examples/bench-adapters/embodied/policies/cliport/configure_cliport_policy.py
python3 -B "$policy" --source "$CLIPORT_SOURCE" --build-tag orbit/cliport-policy:reference
python3 -B "$policy" --source "$CLIPORT_SOURCE" --policy-image orbit/cliport-policy:reference \
  --reference-file "$config/reference.json" --weights "$CLIPORT_WEIGHTS" \
  --output "$CLIPORT_CONFIG/policy.json"

orbit data add cliport-multi-language "$CLIPORT_WEIGHTS"
orbit policy add "$CLIPORT_CONFIG/policy.json"
orbit bench run cliport-language-test-native --sample-plan "$config/samples.json" \
  --method cliport=policy,policyRef=cliport-multi-language
```

For the push suite, set `config` to the push registration directory, generate and add a
Policy definition with that reference, then run `cliport-language-test-push-native`
with `--method cliport=policy,policyRef=cliport-multi-language-push`. Both Policy
definitions use the same `cliport-multi-language` weights dataset.
