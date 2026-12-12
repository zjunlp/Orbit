# Native SimplerEnv

The benchmark-only configurator uses the SimplerEnv and ManiSkill2_real2sim commits pinned by
Isaac-GR00T. Register a suite independently of the model. An existing Google or WidowX policy can
reuse the corresponding GR00T observation and action conventions. The original
`simpler-google-native` and `simpler-widowx-native` registrations remain available through the
[GR00T guide](../../policies/groot/README.md).

| Profile | Task IDs | Octo | RT-1 / RT-1-X | GR00T |
| --- | ---: | ---: | ---: | ---: |
| `google-prepackaged` | 21 | — | — | Seeded resets |
| `widowx-prepackaged` | 7 | — | — | Seeded resets |
| `google-visual-matching` | 11 | 864 | 864 | 1,164 |
| `google-variant-aggregation` | 11 | 1,722 | 1,722 | 1,992 |
| `widowx-visual-matching` | 4 | 288 | 96 | 96 |

The prepackaged profiles enumerate the pinned fork's native catalog, including its extra WidowX
tasks. The fixed profiles expand the published RT-1 and Octo scripts in that fork. They retain
the native task variants, scene and robot assets, camera, lighting, visual overlays and reset
coordinates. Fixed sweeps default to `--recipe octo`. Choose `--recipe rt1` for the RT-1
Google and RT-1-X WidowX scripts. The paper profiles use Google coke-can Visual Matching
at 501 Hz for Octo or 513 Hz for RT-1. Variant Aggregation excludes both extra camera
experiments as in the [scoring script](https://github.com/squarefk/SimplerEnv/blob/8a2d286c926c1371927caa7651a412b4cc331756/tools/calc_metrics_evaluation_videos.py).
The `groot` recipe preserves the combined grids and is required for prepackaged tasks.
[Benchmark](https://github.com/simpler-env/SimplerEnv) ·
[Pinned evaluation scripts](https://github.com/squarefk/SimplerEnv/tree/8a2d286c926c1371927caa7651a412b4cc331756/scripts)

## Register and plan samples

Use a complete GR00T checkout with its recursive SimplerEnv submodules and a simulator image built
as described in the [GR00T guide](../../policies/groot/README.md). Set the source, image and output directory through shell
variables. The configurator checks the pinned source revisions and freezes the selected scene grid,
reference file digests and image identity.

The default uses the upstream ray-tracing and OptiX denoising settings where specified. Orbit
checks the raw ray-traced camera after reset so an overlay cannot hide a failed render. If the
local OptiX denoiser returns blank frames, pass `--disable-rt-denoiser` when configuring the
benchmark. It generates a separate `simpler-<profile>-no-rt-denoiser-native` registration with
the same RT shader and scene grid and with denoising disabled for RT scenes. Raster settings
are unaffected. The two profiles have different evaluation conditions and sample IDs.

For the complete Octo Google Visual Matching grid, use a compatible `policy-ws` service
and prepare the following plan.

```bash
adapter=examples/bench-adapters/embodied
python3 -B "$adapter/benchmarks/simpler-env/configure_simpler.py" \
  --reference-source "$GROOT_SOURCE" --benchmark-image "$SIMPLER_IMAGE" \
  --profile google-visual-matching --recipe octo --output-dir "$SIMPLER_CONFIG"
orbit bench add-file "$SIMPLER_CONFIG/benchmark.json"
python3 -B "$adapter/plan.py" --reference-source "$GROOT_SOURCE" \
  --reference-file "$SIMPLER_CONFIG/reference.json" --all-tasks --standard \
  > "$SIMPLER_CONFIG/samples.json"
```

For an existing GR00T policy, select the corresponding seven-channel recipe.

```bash
python3 -B examples/bench-adapters/embodied/benchmarks/simpler-env/configure_simpler.py \
  --reference-source "$GROOT_SOURCE" --benchmark-image "$SIMPLER_IMAGE" \
  --profile google-variant-aggregation --recipe groot --output-dir "$SIMPLER_CONFIG"
orbit bench add-file "$SIMPLER_CONFIG/benchmark.json"
orbit bench tasks simpler-google-variant-aggregation-native --json

python3 -B examples/bench-adapters/embodied/plan.py \
  --reference-source "$GROOT_SOURCE" --reference-file "$SIMPLER_CONFIG/reference.json" \
  --task simpler_env_google/google_robot_move_near \
  --environment-seed 7 --initial-state 0 --initial-state 60 > "$SIMPLER_CONFIG/samples.json"
orbit bench calibrate simpler-google-variant-aggregation-native --policy groot-n17-google \
  --sample-plan "$SIMPLER_CONFIG/samples.json" --budget 20 --json
```

For a fixed sweep, the task catalog exposes `initialStateCount`. Use `--standard`
with selected tasks to expand every scene and pose, or repeat `--initial-state` for a subset.
The state index selects a grid point and `--environment-seed` seeds the native simulator.
Prepackaged profiles use the existing sum of the environment seed and state index. The fork's
two WidowX small-drawer tasks run at 3 Hz, and their reset also draws from NumPy's process RNG.
Orbit seeds those draws with the same effective scene seed. The other WidowX tasks run at 5 Hz.

## Evaluation conditions

The paper registrations end in `-octo-native` or `-rt1-native`. They send the original RGB
`image` (Google 512 × 640, WidowX 480 × 640) and `instruction` at every control. The policy
handles its own image preprocessing and gripper conversion. It returns seven native controller
values followed by a termination value. A positive value
advances a non-final subtask before the control step or stops the episode after that step when
already on the final subtask. The last native `done` determines success.

For WidowX, RT-1-X uses 24 episodes per task. Octo repeats those scenes with initialization
keys 0, 2 and 4. Its service must use the supplied one-element `octo_init_rng` field as
the Octo model initializer. Keep each 24-episode sequence together in order with
`--batch-size 24` to preserve the sampler stream. The adapter verifies the requested keys.
The model service owns initialization and inference. No Octo or RT-1 checkpoint is bundled.

The report gives separate success rates for the Google task groups and individual WidowX
tasks. Conditions within each task have equal numbers of trials. Missing trials leave the
report partial. Each WidowX task also reports how often the policy grasped the source object as `partial_success`.
These reports cover simulation. Real-robot correlation and ranking require separate measurements.

GR00T uses the seven-channel wrapper, timed drawer progression and success at any step.
For the older combined grid with wrapper observations and an eighth stop channel, pass
`--recipe groot --policy-termination`. This produces a `-stop-native` registration.
