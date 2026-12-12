# RobotAgentBench native raw-22 adapter

Evaluates a registered Agent CLI through the pinned upstream
[RobotAgentBench](https://github.com/AetherLabsAI/RobotAgentBench) worker
(fa207f52d8da139f591f9dc590eb002c58f72383). Orbit owns the Agent invocation,
resource leases, private simulation service, cleanup and independent verification.
The adapter contains no model loop or alternative simulator.

## Scope and conditions

The [public bank](https://github.com/AetherLabsAI/RobotAgentBench/blob/fa207f52d8da139f591f9dc590eb002c58f72383/docs/INSTANCES.md)
uses assets 0.1.7 and saved-instances 0.2.17. Its 49 groups × 30 configurations differ
from the paper's initial states. The original room worker handles 37 groups.
The other 12 need dedicated native operators. An unprepared group stays visible
with its setup reason.

The [task definitions](https://github.com/AetherLabsAI/RobotAgentBench/blob/fa207f52d8da139f591f9dc590eb002c58f72383/docs/BENCHMARK.md)
determine the report groups. Set the registration's optional `config.track` to select
one row or keep the default `all`. Each track averages over valid saved configurations
per task, then over tasks. Full coverage needs all 30 configurations in each group.
Orbit never pools the seven tracks into a paper total.

| Track | Groups | Score |
|---|---:|---|
| `manipulation` | 18 | Short tasks only, including spread and collect tablecloth |
| `long` | 8 | Settled component scores with native completion evidence, or the formal cloth result for task 18 |
| `discovery` | 4 | Native distinct targets touched / targets, with the release's N + 2 contact budget |
| `context` | 4 | Original selection outcomes |
| `recovery` | 5 | Original task-specific recovery process scores |
| `robustness` | 6 | Two room variants and four atomic coffee variants |
| `openend` | 4 | Settled score divided by the sum of that instance's component maxima, including native contact credit |

Native success is a second metric where the owner supplies it. OpenEnd has no aggregate
success flag. A missing denominator, unknown verdict or incomplete settlement is invalid.

The public interface uses the original RawRobotBridge schemas for `observe`,
`execute_actions` and `done`. Native 22D rows contain 20 absolute joint targets followed
by base forward/yaw velocity, in original units at 20 Hz. Native cameras, instructions,
measured state and explored maps remain unchanged. No IK, projection or action retry
is added. This raw-tool profile is distinct from the upstream coding-policy interface.

The bridge admits up to 200 robot calls including observations and rejected requests.
Each call can execute at most the native limit of 600 steps (or less if declared).
The external Agent CLI can make model responses without calling the robot. Its response
count is unmetered, so this budget cannot establish the paper's 200-response condition.
The default wall timeout is 120 minutes.

An Orbit seed selects a saved configuration ordinal 1–30. Set the registration's
`config.ordinals` to a comma-separated list such as `"27,2"` and use `--seeds 2` to run
those saved states in that order. Missing configurations are rejected before submission.
The actual generator seed stays unchanged. The original owner controls simulation limits, stopping and
scores. The empty control holds measured joints with zero base velocity until native
termination. Calling `done` early invalidates the episode as abandoned.

Verification requires a delayed closed acknowledgement, native worker exit 0,
unchanged source layers, original shutdown receipt and a finished native task result.
Native total / maximum is the primary score. Success is separate. Signed evidence
supports CPU rescore without restarting simulator or model. The Agent receives only
the public tool client. Private inputs, receipts and the signing key stay in the service.

## Setup

Use Python 3.11 and follow the upstream INSTALL, RUNTIME and MODEL_QUICKSTART guides
to download the pinned asset release, configure a room Runtime and restore a saved
configuration. Keep all assets, Runtime copies and registrations outside this checkout.
Review and accept the NVIDIA runtime terms before invoking native setup.

Build the upstream docker/Dockerfile, wrap the native image using Dockerfile.native,
then prepare the native deployment against that final immutable image ID using the
upstream CPU-only namespace --prepare-native command. Build this directory's Dockerfile
for the Agent/CPU verifier. The Agent image contains no simulator or private grader.

~~~bash
python3.11 examples/bench-adapters/robotagentbench/prepare.py \
  --source /path/to/RobotAgentBench --selection /private/selection/selection.json \
  --native-image orbit-robotagent-native:local --agent-image orbit-robotagent-agent:local \
  --deployment prepared-name --lock-root /private/robot-locks \
  --output-dir /private/robotagent-registration
orbit bench add-file /private/robotagent-registration/benchmark.json
orbit bench tasks robotagentbench-raw22
orbit bench run robotagentbench-raw22 -t short/prepare_coffee -m empty --seeds 1
~~~

`prepare.py` inspects the Docker images, validates the original restoration and
exports existing bindings into Orbit's service contract without starting physics.
Each room solve makes a private Runtime copy with reflinks when supported. Writable
source/cache aliases point to that copy and retain their original container paths.
The original Runtime stays unchanged. Templates must copy within the adapter's
90-second preparation budget. Each trial has a private simulator cache and shares
the original lock root.

## Dedicated operators

For [cloth](https://github.com/AetherLabsAI/RobotAgentBench/blob/fa207f52d8da139f591f9dc590eb002c58f72383/docs/CLOTH.md),
[recovery and atomic coffee](https://github.com/AetherLabsAI/RobotAgentBench/blob/fa207f52d8da139f591f9dc590eb002c58f72383/docs/SPECIALIZED.md),
prepare the matching native image with the upstream operator's installed package,
SDK and environment. Restore with upstream `--owner-config`, then replace the
`--deployment` argument above with `--owner-inputs /private/bindings.json`.
Keep the relevant operator, launch and dispatch paths identical inside the service.

That file is a JSON list of reviewed read-only mounts. For example, a synthetic
installation with its launch and operator under `/data/rab/inputs` would include
`{"source":"/data/rab/inputs","target":"/data/rab/inputs"}` plus the original
operator's source, asset, compatibility and startup bindings. Use only dedicated
files or directories. Never bind a home directory, credentials or a Docker socket.
The operator must select visible GPU 0. Accept NVIDIA's terms explicitly before
preparation. The service provides a private writable output parent and a shared lock
directory. Original launchers verify mounted dependencies and dispatch identities.
The worker has a 600-second response watchdog for dedicated owners. The independent
verifier requires the matching native family receipts, including both cloth reports.
No generic room fallback is used.

Provisional resources for the Agent are 2 CPUs and 4 GB RAM. The native service
requests 8 CPUs, 32 GB RAM and one RTX-capable GPU with at least 16 GB VRAM.

CPU checks use the pinned upstream checkout, including its tests. The receipt checks
cover the 12 dedicated task IDs with synthetic owner reports. Native deployment,
all operator bindings, model calibration and full physical runs remain unverified.

~~~bash
python3 examples/bench-adapters/robotagentbench/check_native.py --source /path/to/RobotAgentBench
python3 examples/bench-adapters/robotagentbench/check_mcp.py --source /path/to/RobotAgentBench
~~~

The second check requires the pinned MCP package installed by the Agent image.
DEBIAN_MIRROR and PIP_INDEX_URL are optional image build arguments that default to official sources.
