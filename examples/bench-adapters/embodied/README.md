# Native embodied benchmark and policy setup

Start with the [embodied quickstart](../../../docs/guides/embodied-quickstart.md) to run an evaluation
and review its Trial. The [coverage and verified-policy guide](../../../docs/guides/embodied-compatibility.md)
records benchmark scope, tested model checkpoints and evidence.

Run the setup commands from the repository root. The adapter directory is organized by role:

| Path | Contents |
| --- | --- |
| `benchmarks/<family>/` | Native setup, asset preparation, simulator image recipes and usage guides |
| `policies/<family>/` | Model services, model image recipes, checkpoint tools and dependencies |
| `profiles/` | Checked-in reference profiles for benchmark recipes and policies |
| `runtime/` and `fixtures/` | Shared renderer configuration and calibration policies |

Use the root `adapter.py` for benchmark registration and `plan.py` for frozen sample plans.
`run.py` is the container entry point for Solve and Verify.
When generating a registration for a recipe that checks the Dockerfile digest, use an image built
from the current recipe.

## Select the evaluation scope

Use the benchmark's setup guide to regenerate the registration for the intended protocol.
An older registration keeps its original settings. To generate the reference evaluation for a
registered native benchmark with a fixed plan, use the following command.

```bash
python3 examples/bench-adapters/embodied/plan.py \
  --reference-source "$SOURCE" --reference-file "$CONFIG/reference.json" \
  --all-tasks --standard > "$CONFIG/samples.json"
```

Use `--libero-source` in place of `--reference-source` for standalone LIBERO. RoboTwin has a
[separate expert planner](benchmarks/robotwin/README.md#register-a-suite-and-plan-samples).
`--standard` applies to the selected registration and tasks. It cannot include a split, controller
or training seed registered elsewhere. Use `--episodes-per-task N` for a prefix and
`--all-initial-states` for the available reset catalog. These can differ from the published budget.

The report shows the selected plan, valid-only Orbit statistics and the benchmark's own scoring rule.
When the registration declares the full test set, check `covered` against `required` and look for
`partial`. A missing official total may mean that the protocol needs a complete set or reports
separate columns. See the [scope table](../../../docs/guides/embodied-compatibility.md#benchmark-接入范围)
before comparing results across protocols. The [manipulation](benchmarks/report_manipulation.py)
and [RoboTwin](benchmarks/robotwin/report_robotwin.py) tools combine exported JSON reports when the
reference calculation spans several runs. They read the newest revision from
`orbit bench report JOB --json`. Use `--revision N` to export one specific revision.

## Benchmark and policy recipes

| Benchmark or runtime | Setup |
| --- | --- |
| LIBERO | [OpenPI π₀.₅](benchmarks/libero/README.md) · [All suites](../../../docs/guides/libero-suites.md) · [GR00T N1.7](policies/groot/README.md) · [OpenVLA-OFT](policies/openvla-oft/README.md) · [SmolVLA and MolmoAct2](benchmarks/tabletop/README.md) · [Fast-WAM](policies/fast-wam/README.md) |
| LIBERO-Plus | [Perturbation suites and OFT](benchmarks/libero-plus/README.md) |
| LIBERO-PRO | [Original leaderboard perturbations](benchmarks/libero-pro/README.md) |
| LIBERO-Mem | [Ordered subgoals and π₀.₅](benchmarks/libero-mem/README.md) |
| EB-Navigation | [All five navigation subsets](benchmarks/eb-navigation/README.md) · [SeeNav-Agent and Qwen2.5-VL](policies/seenav/README.md) |
| CHORES-S / CHORES-L | [Native Stretch suites](benchmarks/chores/README.md) · [SPOC and FLaRe](policies/chores/README.md) |
| HSSD-OV | [Native Habitat protocol](benchmarks/hssd-ov/README.md) · [LightNav-0](policies/lightnav-0/README.md) |
| VLABench | [Native tracks and OpenWAM](benchmarks/vlabench/README.md) |
| SimplerEnv | [Native catalogs and scene grids](benchmarks/simpler-env/README.md) · [GR00T N1.7](policies/groot/README.md) · [StarVLA QwenGR00T](policies/starvla/README.md) |
| RoboCasa v0.2 | [Atomic-24](benchmarks/robocasa-v02/README.md) |
| RoboCasa365 | [Target50 by default, Lifelong, 317 registry tasks and Orbit's full365 extension](benchmarks/robocasa365/README.md) · [OpenPI π₀.₅](benchmarks/robocasa365/README.md#register-and-calibrate-openpi) · [GR00T N1.5](benchmarks/robocasa365/README.md#gr00t-n15) · [Diffusion Policy](benchmarks/robocasa365/README.md#diffusion-policy) · [Xiaomi-Robotics-1](policies/xiaomi-robotics-1/README.md) · [GigaWorld-Policy-0.1](policies/gigaworld-policy-01/README.md) |
| RoboTwin 2.0 | [Clean, Randomized, π₀.₅ and X-VLA](benchmarks/robotwin/README.md) · [GalaxeaVLA G0.5](policies/galaxea-vla-g05/README.md) · [LingBot-VLA](policies/lingbot-vla/README.md) · [LingBot-VLA 2.0](policies/lingbot-vla-v2/README.md) · [Fast-VLA](policies/fast-vla/README.md) · [LingBot-VA](policies/lingbot-va/README.md) |
| ManiSkill3 and Meta-World | [Tabletop, Plate-25 and MT50](benchmarks/tabletop/README.md) |
| RLBench | [MT100 and RVT-18](benchmarks/rlbench/README.md) |
| BEHAVIOR-1K | [2026 R1Pro public test and licensed assets](benchmarks/behavior-1k/README.md) |
| CALVIN | [ABC→D](benchmarks/calvin/README.md) |
| RoboDojo and RoboLab | [RoboDojo](benchmarks/robodojo/README.md) · [RoboLab](benchmarks/robolab/README.md) |
| RoboMimic | [PH low-dimensional and RGB profiles](benchmarks/robomimic/README.md) |
| VIMA-Bench | [Test partitions and VIMA 20M](benchmarks/vima-bench/README.md) |
| MolmoSpaces-Bench | [MS v1 and MolmoBot v2 tracks](benchmarks/molmospaces/README.md) |
| Colosseum V2 | [Single-arm and bimanual perturbation protocols](benchmarks/colosseum-v2/README.md) |
| VLA-Arena | [Difficulty levels and safety scoring](benchmarks/vla-arena/README.md) · [DM0.5](policies/dm05/README.md) |
| BiGym 2.0 | [G1 learned-policy evaluation](benchmarks/bigym2/README.md) |
| CLIPort | [Language-conditioned test and reference policy](benchmarks/cliport/README.md) |

The adapter lists native tasks and runs frozen samples. Orbit attaches the independently registered
model service for Solve. A separate CPU Run verifies the saved evidence for each episode.
The legacy vla-eval registrations are a separate route.

For integration work, see the [onboarding template](../../../docs/guides/embodied-onboarding.md) and
[development checks by Python environment](../../../docs/guides/embodied-development.md).
Keep upstream sources, weights, generated registrations and run artifacts outside the source checkout.
