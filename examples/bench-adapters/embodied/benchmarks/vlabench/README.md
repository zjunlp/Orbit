# Native VLABench and OpenWAM

VLABench is a native MuJoCo / dm_control benchmark. Orbit registers the simulator tracks independently of OpenWAM, whose weights and inference runtime are registered as a policy. The native policy evaluator uses a Franka arm.

| Track | Released tasks | Fixed scenes |
| --- | ---: | ---: |
| 1 In distribution | 10 | 500 |
| 2 Cross category | 10 | 460 |
| 3 Common sense | 10 | 500 |
| 4 Semantic instruction | 10 | 500 |
| 5 Cross task | 96 native task IDs | Seeded |
| 6 Unseen texture | 10 | 500 |

The [policy script](https://github.com/OpenMOSS/VLABench/blob/cf588fe60c0c7282174fe979f5913170cfe69017/scripts/evaluate_policy.py)
defaults to one episode per task. Use `--standard` to run that plan or `--episodes-per-task N` for
the first N scenes in each task. Track 2 has only ten scenes for `insert_flower`, so its complete
track permits at most ten per task. `--all-initial-states` expands all 460 scenes with unequal
counts. Report that coverage separately. Fixed tracks retain the published task order and
episode objects. The native loader receives `random_init=False`.

Track 5 leaves its train and test sets open. At registration, use `--cross-task-split split.json`
with two disjoint lists of native task IDs such as
`{"train":["select_fruit"],"test":["select_book"]}`. The registration
`vlabench-track-5-held-out-native` freezes both lists and exposes only the test tasks.
Without a split, `vlabench-track-5-native` exposes the entire registry. The open track seeds
Python and NumPy at 42 plus the initial-state index, matching the reference evaluator.

Orbit follows the [native evaluator](https://github.com/OpenMOSS/VLABench/blob/cf588fe60c0c7282174fe979f5913170cfe69017/VLABench/evaluation/evaluator/base.py)
with one simulator step per command and the task-specific horizon (default 200). An episode
succeeds on `timestep.last()`. Intention and progress are auxiliary metrics. The upstream mode
invokes both scorers. A native exception during scene generation or scoring leaves the episode
invalid and excluded from its task's mean. Tasks receive equal weight.

## Build and register

Use VLABench at `cf588fe60c0c7282174fe979f5913170cfe69017` and [rrt-algorithms](https://github.com/motion-planning/rrt-algorithms) at `e51d95ee489a225220d6ae2a764c4111f6ba7d85`. Fetch both archives via VLABench's `scripts/download_assets.py` or its linked Drive files. Place the extracted `obj` and `scenes` directories together in `$VLABENCH_ASSETS`. Git supplies the robot and base assets. [Upstream VLABench](https://github.com/OpenMOSS/VLABench/tree/cf588fe60c0c7282174fe979f5913170cfe69017)

A complete public mirror is available for servers that cannot reach the Drive downloads. Its tar SHA-256 is `d0ed07d35e49cc39e16cbe1982bda326942816b41fdaf776187534f1fdf3e5ff`. Use the mirror's `assets/obj` and `assets/scenes` directories. [VLABench asset mirror](https://huggingface.co/datasets/SeonghoonYu/VLABench_assets/tree/e5793eb9af41483c990534f542a572d0f0f81501)

Build the existing `native-gym.Dockerfile` base as described in [SimplerEnv setup](../simpler-env/README.md) and set `$NATIVE_GYM_BASE` to its image. Set `$VLABENCH_SOURCE`, `$RRT_SOURCE`, and `$LOCAL_CONFIG` to your local directories. To provision OpenWAM too, set `$OPENWAM_SOURCE` to revision `090c4d41668fcb238d77d3d5a2da9183088b119c` and `$OPENWAM_WEIGHTS` to the downloaded VLABench inference checkpoint directory. [OpenWAM reference recipe](https://github.com/OpenWAM-Official/OpenWAM/tree/090c4d41668fcb238d77d3d5a2da9183088b119c/benchmarks/vlabench) · [OpenWAM VLABench weights](https://huggingface.co/OpenWAM/OpenWAM-Alpha-Sim-VLABench/tree/480d3bc77b298434e69400a884a416d7196e677c)

```bash
docker build --build-arg BENCHMARK_BASE="$NATIVE_GYM_BASE" \
  --build-context vlabench="$VLABENCH_SOURCE" --build-context rrt="$RRT_SOURCE" \
  -f examples/bench-adapters/embodied/benchmarks/vlabench/vlabench.Dockerfile -t orbit/vlabench:reference .

docker build --target openwam --build-arg VCS_REF="$(git -C "$OPENWAM_SOURCE" rev-parse HEAD)" \
  -f "$OPENWAM_SOURCE/docker/Dockerfile" \
  -t orbit/openwam-upstream:reference "$OPENWAM_SOURCE"
docker build --build-arg OPENWAM_BASE=orbit/openwam-upstream:reference \
  -f examples/bench-adapters/embodied/policies/openwam/openwam-policy.Dockerfile -t orbit/openwam-policy:reference .

python3 examples/bench-adapters/embodied/benchmarks/vlabench/configure_vlabench.py --source "$VLABENCH_SOURCE" \
  --assets "$VLABENCH_ASSETS" --benchmark-image orbit/vlabench:reference \
  --weights "$OPENWAM_WEIGHTS" --policy-image orbit/openwam-policy:reference --output-dir "$LOCAL_CONFIG"

orbit data add vlabench-assets "$VLABENCH_ASSETS"
orbit data add openwam-alpha-sim-vlabench "$OPENWAM_WEIGHTS"
orbit policy add "$LOCAL_CONFIG/policy.json"
for track in "$LOCAL_CONFIG"/track-*; do
  orbit bench add-file "$track/benchmark.json"
done
```

Omit both policy flags to generate the benchmark registrations separately. OpenWAM uses the reference RGB camera order, base-relative EEF10 proprioception, and the native checkpoint's normalization. The policy converts its physical EEF10 output back to a world-frame target and two finger positions, and VLABench applies its own Franka IK. OpenWAM's action buffer resets between episodes, including episodes in one Orbit solve batch.

Rebuild the simulator for the current scene labels. The default image uses the unmodified
simulator. For the earlier scene fixes, build a separate image with `--target compatibility`
and pass `--scene-compatibility` at registration. The resulting `-compatibility-native` variant
seeds dm_control, adjusts clustering receptacles and cylinder/capsule shapes, and tolerates
missing auxiliary trackers. Its results should be reported separately.

```bash
python3 examples/bench-adapters/embodied/plan.py --reference-source "$VLABENCH_SOURCE" \
  --reference-file "$LOCAL_CONFIG/track-1/reference.json" --all-tasks --standard \
  > "$LOCAL_CONFIG/track-1/samples.json"
orbit bench run vlabench-track-1-native \
  --method openwam=policy,policyRef=openwam-alpha-sim-vlabench \
  --sample-plan "$LOCAL_CONFIG/track-1/samples.json"
```

For a smaller check, use `--task select_fruit --initial-state 0`. Use explicit `--initial-state` indices for the seeded Track 5.

## Verification

The earlier compatibility runtime registered all six tracks and expanded all 2,460 fixed
episodes. The 96 cross-task IDs matched the live native registry. Thirteen reset, render and
control checks and a sampled OpenWAM Track 1 episode passed on that runtime. Recheck each
policy on the upstream image before comparing results.
