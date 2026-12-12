# BEHAVIOR-1K native Policy evaluation

This family extends the existing native embodied adapter with the original
[BEHAVIOR-1K evaluator](https://github.com/StanfordVL/BEHAVIOR-1K) at commit
bd049de3119acdcdf2334fe9e1ebe060fa20c108 (`v3.9.3-post1`) and its 2026 R1Pro public-test recipe.
It adds no Agent loop, Run lifecycle or scheduler.

Every released BDDL activity remains visible. Activities absent from installed
2026 challenge metadata are explicitly unsupported. This is not a claim that all
thousand activities have public challenge instances or have been calibrated.

## Native conditions

- The [public challenge](https://github.com/StanfordVL/BEHAVIOR-1K/blob/bd049de3119acdcdf2334fe9e1ebe060fa20c108/docs/challenge/submission.md)
  counts 100 tasks × 10 instances once each. `--standard` selects ordinals 0–9 (IDs 301–310)
  with seed 0. `--all-initial-states` also includes 10–19 (IDs 311–320) for local testing.
  Only the first ten ordinals count for public Q-score. Missing tasks and instances count as zero.
  The repository's separate `score_utils.py` uses all 20 public instances as its denominator.
- The release's `BatchedEvaluator.run` owns reset, settling, termination and metrics.
  The native timeout is `int(1.5 * human_demo_length)`. OmniGibson checks the zero-based episode
  length before incrementing it, so a timeout can record one extra control. Verification checks
  the native counter and timeout flag. Orbit applies the
  [2026 time limits](https://github.com/StanfordVL/BEHAVIOR-1K/blob/149a118cf88613513c212cd89814d6bb71b898c2/docs/challenge/updates.md)
  to this single-slot evaluator. Policy queries and simulator steps share one second per budgeted
  step in total. Each request is also limited to 600 seconds and the configured Policy timeout.
  Connection loss stops the attempt. The organizer's remote reconnection workflow is unavailable.
- R1Pro uses 23D native commands: base 3, trunk 4, each arm 7 and each gripper 1.
  Native camera buffers are 224×224 RGBA; proprioception and poses are unchanged.
- Independent policy-ws Policy definitions must match the generated semantic
  profile and emit one native action per query.
- CPU verification checks saved actions, termination, native instance identity,
  Q-score and evidence digests. Rescore starts neither simulator nor model.
- Primary score is final Q-score. Native success is separate. The evaluator records the combined
  head and wrist views as `video.mp4` and saves the original rollout JSON, including efficiency
  metrics. Orbit does not rank tied entries or package submissions. No reference Policy
  is released. A no-op baseline need not score zero. Parallel environments and
  shared-process batches are not exposed by this recipe.

## Licensed setup

Prepare behavior-1k-assets, omnigibson-robot-assets, 2026-challenge-task-instances
and omnigibson.key through the official installation workflow. The user must accept
its data license. This adapter does not accept terms or download keys automatically.

Verify the pinned checkout before building the upstream and wrapper images. The wrapper
receives the verified revision explicitly because the upstream image excludes Git metadata.
Registration also checks the image's tracked OmniGibson, BDDL and JoyLo file contents
against the pinned checkout in a read-only CPU container. Registration and Solve
use the wrapper image's Python launcher with the same pinned source paths and user
site packages disabled.

~~~bash
BEHAVIOR_SOURCE=/path/to/BEHAVIOR-1K
BEHAVIOR_REVISION=$(git -C "$BEHAVIOR_SOURCE" rev-parse HEAD)
test "$BEHAVIOR_REVISION" = bd049de3119acdcdf2334fe9e1ebe060fa20c108 &&
test -z "$(git -C "$BEHAVIOR_SOURCE" status --porcelain -- OmniGibson bddl3 joylo)" &&
docker build --label orbit.task=behavior-robotagent \
  -f "$BEHAVIOR_SOURCE/docker/Dockerfile" \
  -t behavior-native:local "$BEHAVIOR_SOURCE" &&
docker build --label orbit.task=behavior-robotagent \
  --build-arg BEHAVIOR_SOURCE="$BEHAVIOR_REVISION" \
  --build-arg BEHAVIOR_BASE=behavior-native:local \
  -f examples/bench-adapters/embodied/benchmarks/behavior-1k/behavior.Dockerfile \
  -t orbit-behavior:local .
orbit data add behavior1k-licensed-data /path/to/prepared-data
python3 examples/bench-adapters/embodied/benchmarks/behavior-1k/configure_behavior.py \
  --source "$BEHAVIOR_SOURCE" --data /path/to/prepared-data \
  --benchmark-image orbit-behavior:local --output-dir /path/to/private-config
orbit bench add-file /path/to/private-config/benchmark.json
python3 -B examples/bench-adapters/embodied/plan.py \
  --reference-source "$BEHAVIOR_SOURCE" --reference-file /path/to/private-config/reference.json \
  --all-tasks --standard > /path/to/private-config/standard.json
~~~

To freeze installed assets before a compatible simulator image is available, pass
--reference-only with --source, --data and --output-dir. This writes only the
reference profile and starts neither simulator nor model. Per-task Run watchdogs
include the original rollout budget plus startup and cleanup allowances.

Review upstream runtime terms before building. A working RTX/Vulkan runtime is
required; import success does not establish rendering readiness. Use the shared
embodied/plan.py and independent Policy onboarding workflow. Resource estimates
are provisional; source/CPU checks do not replace native physics calibration.
