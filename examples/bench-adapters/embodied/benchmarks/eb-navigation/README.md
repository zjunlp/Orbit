# EB-Navigation

Each registration exposes all 300 public EB-Navigation episodes, with 60 in each of
`base`, `common_sense`, `complex_instruction`, `visual_appearance` and `long_horizon`.
Each task freezes the published scene, start pose, target and instruction. The native simulator
applies eight discrete actions and ends at a horizontal distance of 1 m or less from the target,
or after 20 steps. Orbit verifies this rule against the saved controls and positions on CPU.
The official report shows valid episode counts and success by subset. It marks incomplete
or repeated coverage as partial. A complete run has one result per episode at environment
seed 0. Orbit also reports pooled success, final distance and steps.

The two registrations use separate sample plans and policy bindings.

- `eb-navigation-native` runs the pinned [EmbodiedBench environment](https://github.com/EmbodiedBench/EmbodiedBench/tree/9be4e980e9cd6bcb38373cd4aab7c32724bdd401/embodiedbench/envs/eb_navigation)
  with the [default camera settings](https://github.com/EmbodiedBench/EmbodiedBench/blob/9be4e980e9cd6bcb38373cd4aab7c32724bdd401/embodiedbench/configs/eb-nav.yaml).
  The policy receives the unmarked 500 × 500 head camera, instruction, previous action
  and feedback. The timeline records this camera, positions and action IDs.
- `eb-navigation-seenav` uses the [SeeNav environment and projector](https://github.com/WzcTHU/SeeNav-Agent/tree/7ed6a59052701951bdb2c7d51dd6d9103219cf3e).
  The policy receives a 1,000 × 500 overhead and front composite with simulator-supplied
  target boxes, direction lines and action hints. The timeline includes the raw cameras and
  this annotated `navigation_views` recording. Compare scores only under matching views.

## Build and register

Clone the two pinned repositories above into `$EB_NAV_SOURCE` and `$SEENAV_SOURCE`.
Save the official
[AI2-THOR 5.0.0 CloudRendering ZIP](https://s3-us-west-2.amazonaws.com/ai2-thor-public/builds/thor-CloudRendering-f0825767cd50d69f666c7f282e54abfe58f1e917.zip)
as `$EB_NAV_UNITY`. The build checks its digest and copies the scenes into the simulator image.
The runtime uses headless Vulkan with the NVIDIA graphics driver. Build and registration default
to an Ubuntu 24.04 base image.

```bash
config=examples/bench-adapters/embodied/benchmarks/eb-navigation/configure_eb_navigation.py
python3 -B "$config" --source "$EB_NAV_SOURCE" --seenav-source "$SEENAV_SOURCE" \
  --unity-zip "$EB_NAV_UNITY" --build-tag orbit/eb-navigation:reference
python3 -B "$config" --source "$EB_NAV_SOURCE" --seenav-source "$SEENAV_SOURCE" \
  --benchmark-image orbit/eb-navigation:reference --output-dir "$EB_NAV_CONFIG"

for name in eb-navigation-native eb-navigation-seenav; do
  registration="$EB_NAV_CONFIG/$name"
  orbit bench add-file "$registration/benchmark.json"
  python3 -B examples/bench-adapters/embodied/plan.py --reference-source "$EB_NAV_SOURCE" \
    --reference-file "$registration/reference.json" --all-tasks --all-initial-states \
    > "$registration/samples.json"
done
```

Rebuild the simulator image if it predates the first-person registration. It bundles
both environments. For a short paired run, replace `--all-tasks --all-initial-states` with
`--task base:01 --task long_horizon:01 --initial-state 0`. Follow the
[SeeNav model setup](../../policies/seenav/README.md) to register both policy weights and run the plan.
