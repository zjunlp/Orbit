# Native RoboCasa365

The default evaluation uses **50 Multitask targets on pretrain kitchens and objects**.
Orbit opens a fresh Gymnasium environment for each sample and uses RoboCasa's PandaOmron
controller and success signal. Model inference runs in a separate service.
[Task list](https://robocasa.ai/docs/build/html/datasets/datasets_overview.html) · [Published policy recipe](https://github.com/robocasa-benchmark/leaderboard/blob/main/submissions_md/pi05_2026-04-02.md)

## Choose tasks and scenes

The shared configurator supports OpenPI π₀.₅, GR00T N1.5 and Diffusion Policy. Its defaults
are `--task-set target50 --split pretrain`. Choose one group for a separate group score.

| Task set | Tasks | OpenPI registration | GR00T N1.5 registration |
| --- | ---: | --- | --- |
| `target50` | 50 | `robocasa365-target50-native` | `robocasa365-target50-gr00t-native` |
| `atomic_seen` | 18 | `robocasa365-atomic-seen-native` | `robocasa365-atomic-seen-gr00t-native` |
| `composite_seen` | 16 | `robocasa365-composite-seen-native` | `robocasa365-composite-seen-gr00t-native` |
| `composite_unseen` | 16 | `robocasa365-composite-unseen-native` | `robocasa365-composite-unseen-gr00t-native` |

`target50` combines the three disjoint groups above. The scene split is independent of the
task group. `--split pretrain` follows the published Multitask setup. `--split target` selects
held-out kitchens and objects and adds `-target` before `-native` in the registration name.

- `all_tasks` covers the 317 tasks in the [dataset registry](https://github.com/robocasa/robocasa/blob/8471065f52d088a0070d310c0d6ed599d099089e/robocasa/utils/dataset_registry.py),
  including all 50 targets. Select `all_atomic_tasks` for 65 atomic tasks or `all_composite_tasks`
  for the 252 registered composite tasks.
- `full365` is an **Orbit extension**. It keeps all 317 registered step limits and adds 48
  composite environments without registry limits. Orbit assigns each extra environment 7,200
  control steps, the maximum among registered composite tasks. Report this evaluation separately
  from leaderboard results.
- `lifelong_learning_phase1` through `lifelong_learning_phase4` select 65, 20, 20 and 20 tasks
  respectively. For retention, `lifelong_through_phase2`, `lifelong_through_phase3` and
  `lifelong_through_phase4` cover 85, 105 and 125 tasks. Use `pretrain` for the
  [published Lifelong setup](https://robocasa.ai/docs/build/html/benchmarking/lifelong_learning.html)
  and register the checkpoint for each phase independently.

[Xiaomi-Robotics-1](../../policies/xiaomi-robotics-1/README.md) and
[GigaWorld-Policy-0.1](../../policies/gigaworld-policy-01/README.md) have separate configurators.
Each writes the four Multitask registrations in the table for `pretrain` scenes with its own
observation, reset and stopping rules.

## Prepare the runtimes and assets

**Upgrading to benchmark profile `/3`** requires rebuilding images that use the updated sources,
regenerating registrations and freezing new plans. Check the tracked scene assets against the
pinned source before reuse. The `box_links` JSON files serve the upstream download scripts only.
Adding them changes the asset digest. Assemble changed assets in a fresh directory and keep
old references with their original results. To use the previous default task selection on
the new runtime, specify `--task-set atomic_seen`.

Run commands from the Orbit repository root. Set the shell variables to absolute paths outside
the checkout. Use these clean sources for every recipe.

| Variable | Source revision |
| --- | --- |
| `ROBOCASA_SOURCE` | [RoboCasa](https://github.com/robocasa/robocasa/tree/8471065f52d088a0070d310c0d6ed599d099089e) `8471065f52d088a0070d310c0d6ed599d099089e` |
| `ROBOSUITE_SOURCE` | [robosuite](https://github.com/ARISE-Initiative/robosuite/tree/5ce6643f3092639d08f7b0f90ed1c6a84f50552c) `5ce6643f3092639d08f7b0f90ed1c6a84f50552c` |
| `ROBOCASA_OPENPI` | [RoboCasa OpenPI](https://github.com/robocasa-benchmark/openpi/tree/5a6beda9ff99da30b4e1b59320f6a32971d7c397) `5a6beda9ff99da30b4e1b59320f6a32971d7c397` |

All recipes share the [benchmark template](../../profiles/robocasa365-atomic-seen.json).
The configurator replaces the template's task selection when generating `reference.json`.
The [OpenPI profile](../../profiles/robocasa365-openpi.json) pins the fork and checkpoint.
Build the [LIBERO OpenPI serving image](../libero/README.md) `orbit/openpi-policy:reference`
first. It supplies dependencies for the following builds.

```bash
for target in simulator policy; do
  docker build --label orbit.task=robocasa365 --target "$target" \
    --build-context robocasa="$ROBOCASA_SOURCE" --build-context robosuite="$ROBOSUITE_SOURCE" \
    --build-context openpi="$ROBOCASA_OPENPI" \
    -f examples/bench-adapters/embodied/benchmarks/robocasa365/robocasa365.Dockerfile \
    -t "orbit/robocasa365-${target}:align-8471065f" .
done

hf download robocasa/robocasa-assets textures.zip generative_textures.zip fixtures.zip objaverse.zip aigen_objs.zip \
  --repo-type dataset --revision 1b92c3d02ca4354984fec961357db0bff7b32166 --local-dir "$ROBOCASA_ARCHIVES"
hf download nvidia/PhysicalAI-Robotics-Manipulation-Objects-Kitchen-MJCF --repo-type dataset \
  --revision 420a04af939c34873e6839a586b70844baf28aab --local-dir "$ROBOCASA_ARCHIVES" \
  --include 'fixtures_lightwheel/*.zip' --include 'objects_lightwheel/*.zip'
python3 -B examples/bench-adapters/embodied/benchmarks/robocasa365/prepare_robocasa365_assets.py \
  --robocasa-source "$ROBOCASA_SOURCE" --archives "$ROBOCASA_ARCHIVES" --output "$ROBOCASA_ASSETS"
```

The preparation script combines the repository's tracked scene assets and the two pinned archive
sets. The simulation asset tree and the model weights are mounted as separate read-only named
datasets. RoboCasa writes temporary scaled XML next to sampled objects. Each solve container
creates a writable directory view with links to the read-only asset files.
[Simulator assets](https://huggingface.co/datasets/robocasa/robocasa-assets) · [Lightwheel assets](https://huggingface.co/datasets/nvidia/PhysicalAI-Robotics-Manipulation-Objects-Kitchen-MJCF) · [Checkpoint](https://huggingface.co/robocasa/robocasa365_checkpoints)

## Register the benchmark only

Skip to [OpenPI](#register-and-calibrate-openpi), [GR00T](#gr00t-n15) or
[Diffusion Policy](#diffusion-policy) to register a benchmark and policy together.
For a benchmark alone, use [resource preparation](../../../../../docs/guides/benchmark-resources.md).
The CLI and Web preparation form share the same defaults. Choose a fresh `ROBOCASA_PREP`
directory if a previous preparation used older sources.

```bash
orbit data add robocasa365-assets "$ROBOCASA_ASSETS"
orbit bench prepare robocasa365 --directory "$ROBOCASA_PREP" \
  --reuse source="$ROBOCASA_SOURCE" --reuse robosuite="$ROBOSUITE_SOURCE" \
  --set image=orbit/robocasa365-simulator:align-8471065f --set assets="$ROBOCASA_ASSETS" \
  --set recipe=openpi --set taskSet=target50 --set split=pretrain
```

Check `orbit bench preparation <run-id>` for the registered name and use
`$ROBOCASA_PREP/registrations/reference.json` when planning samples. To choose another
recipe, set `recipe=gr00t` or `recipe=diffusion-policy` and supply the corresponding
simulator image below. For the extended catalog, set `taskSet=full365`.

For manual registration, the equivalent Python option is `--benchmark-only`.
This example selects the same 50 tasks on **held-out** scenes.

```bash
python3 -B examples/bench-adapters/embodied/benchmarks/robocasa365/configure_robocasa365.py \
  --benchmark-only --recipe openpi --task-set target50 --split target \
  --robocasa-source "$ROBOCASA_SOURCE" --robosuite-source "$ROBOSUITE_SOURCE" \
  --assets "$ROBOCASA_ASSETS" --benchmark-image orbit/robocasa365-simulator:align-8471065f \
  --output-dir "$ROBOCASA_TARGET_CONFIG"
orbit data add robocasa365-assets "$ROBOCASA_ASSETS"
orbit bench add-file "$ROBOCASA_TARGET_CONFIG/benchmark.json"
orbit bench tasks robocasa365-target50-target-native --json
```

## Register and calibrate OpenPI

The examples below generate both benchmark and policy registrations. They use the default
`target50` task set and `pretrain` scenes. Calibrate on two selected tasks to check the
service and verifier before planning a larger run. The OpenPI download selects inference
files only. The service uses the normalization shipped with the checkpoint and disables
the training dataset statistics fallback.

```bash
checkpoint=pi05_pretrain_human300/multitask_learning/75000
hf download robocasa/robocasa365_checkpoints \
  --revision c484448aba1a9b60a04c9b0ca117241518ea69f3 --local-dir "$ROBOCASA_MODEL_DOWNLOAD" \
  --include "$checkpoint/params/*" --include "$checkpoint/assets/*" --include "$checkpoint/_CHECKPOINT_METADATA"
ROBOCASA_WEIGHTS="$ROBOCASA_MODEL_DOWNLOAD/$checkpoint"

python3 -B examples/bench-adapters/embodied/benchmarks/robocasa365/configure_robocasa365.py \
  --robocasa-source "$ROBOCASA_SOURCE" --robosuite-source "$ROBOSUITE_SOURCE" \
  --openpi-source "$ROBOCASA_OPENPI" --assets "$ROBOCASA_ASSETS" --weights "$ROBOCASA_WEIGHTS" \
  --benchmark-image orbit/robocasa365-simulator:align-8471065f --policy-image orbit/robocasa365-policy:align-8471065f \
  --share-gpu --output-dir "$ROBOCASA_CONFIG"
orbit data add robocasa365-assets "$ROBOCASA_ASSETS"
orbit data add pi05-robocasa365 "$ROBOCASA_WEIGHTS"
orbit bench add-file "$ROBOCASA_CONFIG/benchmark.json"
orbit policy add "$ROBOCASA_CONFIG/policy.json"
orbit bench tasks robocasa365-target50-native --json

python3 -B examples/bench-adapters/embodied/plan.py --reference-source "$ROBOCASA_SOURCE" \
  --reference-file "$ROBOCASA_CONFIG/reference.json" \
  --task robocasa/OpenStandMixerHead --task robocasa/OpenDrawer \
  --initial-state 0 --environment-seed 7 > "$ROBOCASA_CONFIG/samples.json"
orbit bench calibrate robocasa365-target50-native --policy pi05-robocasa365-shared \
  --sample-plan "$ROBOCASA_CONFIG/samples.json" --budget 20 --json
```

Use the generated reference when creating plans, since it includes the assembled simulation
asset digest. Registration freezes the source, image, implementation and asset identities. The
shared GPU recipe renders with EGL on the same leased card as the policy and declares 4 GB for
simulation plus 24 GB for the model. Omit `--share-gpu` to lease separate GPUs for the EGL simulator
and the `pi05-robocasa365` policy. Renderer and resource placement are
part of the recorded run conditions.

## Plan the evaluation

Use the generated reference for the exact registration. `--all-initial-states` expands
each selected task to **50 independent resets** with indices 0–49. With `target50` the
plan contains 2,500 samples. Generating it does not start a simulation.

```bash
python3 -B examples/bench-adapters/embodied/plan.py --reference-source "$ROBOCASA_SOURCE" \
  --reference-file "$ROBOCASA_CONFIG/reference.json" --all-tasks --all-initial-states \
  > "$ROBOCASA_CONFIG/target50.json"
```

To run the full plan, submit it with the registered policy.

```bash
orbit bench run robocasa365-target50-native \
  --method pi05=policy,policyRef=pi05-robocasa365-shared \
  --sample-plan "$ROBOCASA_CONFIG/target50.json"
```

For a short check, replace `--all-initial-states` with `--initial-state 0` and optionally
replace `--all-tasks` with one or more `--task` options. Leave `--repetitions` at 1 when
expanding all initial states. Repeating an explicit index requests the same seed.

## Evaluation conditions

- The OpenPI, GR00T and Diffusion Policy recipes take the first rollout of a fresh environment
  seeded with `environmentSeed + initialStateId`. Upstream runners may instead advance the same
  environment across episodes. Even with the same seed, the native simulator can choose different
  kitchens. For instance, repeated resets of `ArrangeCuttingFruits` produced different layouts.
- All five recipes use the pinned registry's step limits directly. Orbit applies no extra
  multiplier. Only the 48 additional `full365` environments use the custom limit described above.
- RoboCasa's wrapper sets the native camera orientation. OpenPI pads and resizes to 224 pixels,
  sends three RGB views and 16 state values, and executes up to five 12-element actions per
  prediction. A sample stops at native success or the task limit.
- Gymnasium can warn that a reset observation lies outside its declared space. The
  [native wrapper](https://github.com/robocasa/robocasa/blob/8471065f52d088a0070d310c0d6ed599d099089e/robocasa/wrappers/gym_wrapper.py#L74-L76)
  declares a range of −1 to 1 for all state entries, including base coordinates in meters.
  Orbit passes through the actual position, which can exceed that range.
- Fixed sequential batches advance the model service's JAX stream in plan order. Verification
  and rescore read saved per-episode evidence on CPU.
- The report's official view uses `scoreUnit=task` and `scoreErrors=exclude`. It computes success
  over valid episodes within each task, then weights the contributing tasks equally. A valid
  failed rollout counts as zero. An invalid or missing episode is omitted and the report is
  marked `partial`. Check the number of samples used against the planned total.
  [Batch execution](../../../../../docs/guides/embodied-batches.md) · [Integration checks](../../../../../docs/guides/policy-integration-checks.md)

The [Atomic-Seen](../../../../../docs/tasks/20261107-robocasa365.md) and
[Multitask](../../../../../docs/tasks/20261108-robocasa365-task-sets.md) checks used earlier
revisions. See the [profile `/3` checks](../../../../../docs/tasks/20261212-robocasa365-alignment.md)
for simulator coverage and real-policy smoke tests. Full-suite model scores remain unverified.

## GR00T N1.5

The GR00T N1.5 recipe executes up to 16 actions per prediction. The episode succeeds if
native success is reported at any chunk end, including the final partial chunk.
Orbit saves every native control step and applies the
chunk-end rule again during evidence verification. The frozen samples use an independent scene
seed per episode. The reference runner advances multiple Gymnasium environments across episodes.
The upstream scorer averages per-task rates with available results. Orbit
excludes invalid episodes from that view. [Official submission](https://github.com/robocasa-benchmark/leaderboard/blob/main/submissions_md/gr00t_n1.5_2026_05_19.md)

Use the same RoboCasa sources as above and set `GROOT_N15_SOURCE` to the commit in the
[GR00T N1.5 profile](../../profiles/robocasa365-gr00t-n15.json). The runtime uses the published
policy loader and PandaOmron transforms with four denoising steps. It serves over Orbit's
GR00T ZeroMQ transport, sending numeric arrays through MessagePack. The weights dataset
contains both safetensors shards, their index, `config.json` and `experiment_cfg/metadata.json`.
The Eagle configuration and tokenizer are bundled in the pinned fork.

Place the FlashAttention 2.7.4.post1 Linux x86-64 wheel for Python 3.11, Torch 2.7, CUDA 12
and C++11 ABI TRUE in `FLASH_WHEELS`. The Dockerfile verifies its published SHA-256.
The default policy base supplies Torch 2.7.1 with CUDA 12.6.
[FlashAttention release](https://github.com/Dao-AILab/flash-attention/releases/tag/v2.7.4.post1) · [Checkpoint](https://huggingface.co/robocasa/robocasa365_checkpoints/tree/c484448aba1a9b60a04c9b0ca117241518ea69f3/gr00t_n1-5/multitask_learning/checkpoint-120000)

```bash
docker build --label orbit.task=robocasa365-n15 --target simulator-gr00t \
  --build-context robocasa="$ROBOCASA_SOURCE" --build-context robosuite="$ROBOSUITE_SOURCE" \
  --build-context openpi="$ROBOCASA_OPENPI" -f examples/bench-adapters/embodied/benchmarks/robocasa365/robocasa365.Dockerfile \
  -t orbit/robocasa365-n15-simulator:align-8471065f .
docker build --label orbit.task=robocasa365-n15 --target policy \
  --build-arg POLICY_BASE=orbit/robocasa365-policy:align-8471065f \
  --build-context groot="$GROOT_N15_SOURCE" --build-context flash="$FLASH_WHEELS" \
  -f examples/bench-adapters/embodied/policies/groot/groot-n15-policy.Dockerfile \
  -t orbit/robocasa365-n15-policy:reference .

checkpoint=gr00t_n1-5/multitask_learning/checkpoint-120000
hf download robocasa/robocasa365_checkpoints \
  "$checkpoint/config.json" "$checkpoint/experiment_cfg/metadata.json" \
  "$checkpoint/model.safetensors.index.json" "$checkpoint/model-00001-of-00002.safetensors" \
  "$checkpoint/model-00002-of-00002.safetensors" \
  --revision c484448aba1a9b60a04c9b0ca117241518ea69f3 --local-dir "$ROBOCASA_MODEL_DOWNLOAD"
GROOT_N15_WEIGHTS="$ROBOCASA_MODEL_DOWNLOAD/$checkpoint"
python3 -B examples/bench-adapters/embodied/benchmarks/robocasa365/configure_robocasa365.py \
  --robocasa-source "$ROBOCASA_SOURCE" --robosuite-source "$ROBOSUITE_SOURCE" \
  --groot-source "$GROOT_N15_SOURCE" --assets "$ROBOCASA_ASSETS" --weights "$GROOT_N15_WEIGHTS" \
  --benchmark-image orbit/robocasa365-n15-simulator:align-8471065f --policy-image orbit/robocasa365-n15-policy:reference \
  --share-gpu --output-dir "$GROOT_N15_CONFIG"
orbit data add robocasa365-assets "$ROBOCASA_ASSETS"
orbit data add groot-n15-robocasa365 "$GROOT_N15_WEIGHTS"
orbit bench add-file "$GROOT_N15_CONFIG/benchmark.json"
orbit policy add "$GROOT_N15_CONFIG/policy.json"

python3 -B examples/bench-adapters/embodied/plan.py --reference-source "$ROBOCASA_SOURCE" \
  --reference-file "$GROOT_N15_CONFIG/reference.json" --task robocasa/OpenDrawer \
  --task robocasa/TurnOnMicrowave --initial-state 0 --environment-seed 7 > "$GROOT_N15_CONFIG/samples.json"
orbit bench calibrate robocasa365-target50-gr00t-native --policy groot-n15-robocasa365-shared \
  --sample-plan "$GROOT_N15_CONFIG/samples.json" --budget 20 --json
```

## Diffusion Policy

Use the common simulator and OpenPI policy images built above, and the Diffusion
Policy and robomimic revisions pinned in the [Diffusion Policy profile](../../profiles/robocasa365-diffusion-policy.json).
The published epoch-0500 checkpoint supplies the EMA model and its normalization. The policy
uses the latest two observations, including all three cameras and the end-effector and gripper
state. It duplicates the reset observation for the first call and encodes the reset instruction
with the pinned CLIP text encoder. Each prediction yields eight native PandaOmron actions.
[Official submission](https://github.com/robocasa-benchmark/leaderboard/blob/main/submissions_md/dp_2026_04_02.md)

The recipe caps each rollout at the registered task limit and scores it successful if
any executed step earns the native sparse reward. Orbit uses the single-environment stopping
rule of the reference runner, which checks the earlier of the last two success signals after
each action chunk. Orbit freezes an independent first reset per sample. The upstream runner
also supports parallel environments, with a joint stop check and continuing reset streams.

```bash
docker build --label orbit.task=robocasa365-diffusion-policy --target simulator \
  --build-arg SIMULATOR_BASE=orbit/robocasa365-simulator:align-8471065f \
  -f examples/bench-adapters/embodied/policies/diffusion-policy/diffusion-policy.Dockerfile \
  -t orbit/robocasa365-diffusion-simulator:align-8471065f .
docker build --label orbit.task=robocasa365-diffusion-policy --target policy \
  --build-arg POLICY_BASE=orbit/robocasa365-policy:align-8471065f \
  --build-context diffusion="$DIFFUSION_SOURCE" --build-context robomimic="$ROBOMIMIC_SOURCE" \
  -f examples/bench-adapters/embodied/policies/diffusion-policy/diffusion-policy.Dockerfile \
  -t orbit/robocasa365-diffusion-policy:4121269 .

checkpoint=diffusion_policy/17.40.09_train_diffusion_transformer_hybrid_pretrain_human300/checkpoints
revision=c484448aba1a9b60a04c9b0ca117241518ea69f3
clip=https://huggingface.co/openai/clip-vit-large-patch14/resolve/32bd64288804d66eefd0ccbe215aa642df71cc41
mkdir -p "$DIFFUSION_WEIGHTS/clip"
curl -fL "https://huggingface.co/robocasa/robocasa365_checkpoints/resolve/$revision/$checkpoint/epoch%3D0500-test_mean_score%3D-1.000.ckpt" \
  -o "$DIFFUSION_WEIGHTS/epoch-0500.ckpt"
for file in config.json merges.txt model.safetensors special_tokens_map.json tokenizer.json tokenizer_config.json vocab.json; do
  curl -fL "$clip/$file" -o "$DIFFUSION_WEIGHTS/clip/$file" || exit 1
done

python3 -B examples/bench-adapters/embodied/benchmarks/robocasa365/configure_robocasa365.py \
  --robocasa-source "$ROBOCASA_SOURCE" --robosuite-source "$ROBOSUITE_SOURCE" \
  --diffusion-source "$DIFFUSION_SOURCE" --robomimic-source "$ROBOMIMIC_SOURCE" \
  --assets "$ROBOCASA_ASSETS" --weights "$DIFFUSION_WEIGHTS" \
  --benchmark-image orbit/robocasa365-diffusion-simulator:align-8471065f \
  --policy-image orbit/robocasa365-diffusion-policy:4121269 \
  --share-gpu --output-dir "$DIFFUSION_CONFIG"
orbit data add robocasa365-assets "$ROBOCASA_ASSETS"
orbit data add diffusion-policy-robocasa365 "$DIFFUSION_WEIGHTS"
orbit bench add-file "$DIFFUSION_CONFIG/benchmark.json"
orbit policy add "$DIFFUSION_CONFIG/policy.json"

python3 -B examples/bench-adapters/embodied/plan.py --reference-source "$ROBOCASA_SOURCE" \
  --reference-file "$DIFFUSION_CONFIG/reference.json" --task robocasa/OpenDrawer \
  --task robocasa/TurnOnMicrowave --initial-state 0 --environment-seed 1111111 \
  > "$DIFFUSION_CONFIG/samples.json"
orbit bench calibrate robocasa365-target50-diffusion-policy-native \
  --policy diffusion-policy-robocasa365-shared --sample-plan "$DIFFUSION_CONFIG/samples.json" --budget 15 --json
```

The policy Dockerfile uses the existing OpenPI dependency image from the setup above.
The policy image runs Torch inference and serves native actions over
`policy-ws`. The checkpoint, its embedded normalization and the complete local CLIP files
are checked at service startup. Use `--benchmark-only --recipe diffusion-policy` to generate
the benchmark registration independently of the weights.
