# Native LIBERO-PRO

The initial [LIBERO-PRO release](https://github.com/Zxy-MLlab/LIBERO-PRO/tree/eafdb809426b13153aa1e4c42d6601844217dfec)
defines twenty leaderboard conditions. Each of Spatial, Object, Goal and Long has ten task
entries under each of the Object, Position, Language, Task and Environment protocols.
The native driver sends the instruction parsed from the prepared BDDL. This keeps the
instruction synchronized with the perturbed goal even when a task's filename is unchanged.

The default image uses the [published BDDL and initial states](https://huggingface.co/datasets/zhouxueyang/LIBERO-Pro/tree/c86fc3b8293185a6f373677018ff3e37f8391602)
for Object, Position, Language and Task. The build checks all 160 file pairs against a fixed
release digest, reads 50 states per task, and writes numeric arrays for indexed reset.
The 16 published groups contain 8,000 episodes.

The release lacks the four Environment directories. For those 2,000 episodes the image uses
the upstream environment perturbator and constructor seeds 0–49. The report and task tags
identify each group as `published` or `generated`. The seven-case extension and Pro 2.0 are
separate releases outside this registration.

## Verification scope

Preparation tests checked the 160 published BDDL files byte for byte, the 50-state
matrices and catalog reproducibility on both image recipes. CPU simulation sampled one
task for each of the five perturbations. A synthetic zero-action policy completed a
220-control Spatial Language episode with independent evidence verification. These
checks cover execution and scoring. A complete model evaluation remains pending.

## Build and register

Use a clean checkout at the pinned revision and a local LIBERO base image with MuJoCo, the
OpenPI client and MsgPack. The LIBERO ZMQ image used in the
[OpenVLA-OFT setup](../../policies/openvla-oft/README.md) provides those dependencies. Set the source, base image
and output directory variables before running from the Orbit checkout. Set `LIBERO_PRO_ASSETS`
to the dataset root containing `bddl_files` and `init_files`. Only the original four suites'
`_lan`, `_object`, `_swap` and `_task` folders are needed.

```bash
python3 -B examples/bench-adapters/embodied/benchmarks/libero-pro/configure_libero_pro.py \
  --source "$LIBERO_PRO_SOURCE" --base-image "$LIBERO_RUNTIME" \
  --assets "$LIBERO_PRO_ASSETS" --build-tag orbit/libero-pro:reference
python3 -B examples/bench-adapters/embodied/benchmarks/libero-pro/configure_libero_pro.py \
  --source "$LIBERO_PRO_SOURCE" --base-image "$LIBERO_RUNTIME" \
  --benchmark-image orbit/libero-pro:reference --output-dir "$LIBERO_PRO_CONFIG"

config="$LIBERO_PRO_CONFIG/spatial-language"
orbit bench add-file "$config/benchmark.json"
orbit bench tasks libero-pro-spatial-language-native --json
python3 -B examples/bench-adapters/embodied/plan.py --reference-source "$LIBERO_PRO_SOURCE" \
  --reference-file "$config/reference.json" --task "$TASK_ID" --initial-state 0 \
  > "$config/samples.json"
orbit bench run libero-pro-spatial-language-native \
  --method oft=policy,policyRef=openvla-oft-libero-spatial --sample-plan "$config/samples.json"
```

Use the matching original LIBERO suite normalization key for the OFT Policy. For a Policy
registered with `gpusOf: main`, regenerate the benchmark with `--share-gpu` to use EGL and
reserve the simulator's part of the shared GPU budget. Use `--all-tasks --all-initial-states`
to enumerate the entire available condition.

For the earlier recipe, pass `--generated` to both the build and registration commands and
use a separate image tag. This uses the upstream perturbators for all twenty conditions.
Preparation repairs a missing fixture key and three malformed goal conjunctions and filters
unsupported replacement objects for the generated tasks. The default published BDDL files
are copied byte for byte.

## Run the preparation regressions

Run from the Orbit checkout with the pinned simulator image. The tests use its released
source and native object registry to check the YAML repairs, candidate filtering and
reproducibility of the 200 prepared BDDL entries.

```bash
docker run --rm --network none --label orbit.task=embodied-libero-pro-test \
  --mount "type=bind,src=$PWD/examples/bench-adapters/embodied/benchmarks/libero-pro,dst=/orbit-tests,readonly" \
  -e MUJOCO_GL=osmesa -e PYOPENGL_PLATFORM=osmesa orbit/libero-pro:reference \
  -B /orbit-tests/test_prepare_libero_pro.py
```
