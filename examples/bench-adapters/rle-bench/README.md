# RLE-Bench: coding-agent harness evaluation

This integration uses the [official RLE-Bench](https://github.com/RLE-Bench/RLE-Bench)
revision `c6bf572283b5453c0ee76eaa3054f23d691e433d`. A coding Agent writes robotics
programs, policies or mechanical designs in the native task workspace; the original
verifier evaluates those artifacts. This is an Agent/harness benchmark, not a
registration of a pretrained VLA as an Orbit Policy.

`adapter.py` delegates task parsing and solve/verify planning to Orbit's existing
Harbor adapter. It adds the RLE identity, canonical task IDs, immutable image references,
and fail-closed interpretation of native `scoring_error` / `harness_crash` markers.
Orbit supplies the Agent CLI, model transport and container lifecycle. The transfer wrapper starts the same CLI afresh for each stage.

## Coverage

The pinned upstream contains 51 tasks in nine families. All remain visible after
running the official generators; unsupported settings are reported on each task.

| Native family | Tasks | Current Orbit route |
| --- | ---: | --- |
| task01 kitchen control | 15 | Private RoboCasa service, one metered development step and native evaluation |
| task02 reusable skills | 15 | Separate development and five fresh transfer sessions with a frozen handoff |
| task03 embodied reasoning | 5 | Metered tabletop, hidden center of mass or cube simulator |
| task04 humanoid policy engineering | 5 | Leased training GPU and original CPU motion grader |
| task05 VLA training engineering | 4 | Unsupported. H100, encoder bundles, shards and two isolated Compose environments required |
| task06 perception and estimation | 4 | Unprivileged Agent, separate training renderer and original CPU verifier |
| task07 bin clearing | 1 | Separate native solve and verification |
| task08 mobile-base design | 1 | Separate native solve and verification |
| task09 teleoperation co-design | 1 | Unsupported. Submitted `trim.py` shares verifier privileges |

The adapter can plan 46 of the 51 tasks with prepared images and assets. This is a
planning count. Only task08 has passed native empty and reference calibration in Orbit.
For the other tasks, CPU contracts and upstream metadata checks cannot establish simulator,
GPU or Agent performance. Task05 also needs a bounded tmpfs volume and the native main
container privilege restrictions, which the current runner cannot express. Task09 uses
the same UID and Python object IPC for untrusted code and its trusted grader.

Unsupported conditions are not deleted or weakened to make tasks appear runnable.
The complete catalog is required, preventing an unprepared checkout from silently
registering only the seven task directories committed by upstream.

## Prepare

Keep the checkout, generated assets, image map and run outputs outside Orbit's source
checkout. Python 3.11+ is needed for the native generators; the adapter itself only
uses Python's standard library and the repository's adapter SDK.

```bash
git clone https://github.com/RLE-Bench/RLE-Bench.git /data/rle-bench
git -C /data/rle-bench checkout c6bf572283b5453c0ee76eaa3054f23d691e433d
python3.12 /path/to/orbit/examples/bench-adapters/rle-bench/prepare.py \
  /data/rle-bench --catalog --task task08 --build
orbit bench add rle-bench /data/rle-bench \
  --adapter /path/to/orbit/examples/bench-adapters/rle-bench/adapter.py \
  --resources /path/to/orbit/examples/bench-adapters/rle-bench/resources.json
orbit bench tasks rle-bench
```

Preparation runs upstream generators and the official Docker builds. It records
immutable local image IDs and build-input digests in `/data/rle-bench/orbit-images.json`.
The complete prepared task trees are hashed into `/data/rle-bench/orbit-catalog.json`.
Solve and verify reuse the recorded digests when the file inventory and metadata match.
A metadata change triggers content verification, which still rejects changes to generated instructions, task settings, graders or oracle
files even when the tracked Git revision is unchanged. Run `prepare.py CHECKOUT --refresh-digests`
to enable reuse on an older preparation lock or a copied checkout. This command verifies the
existing content digest and needs neither generators nor Docker builds. Rebuild changed inputs.
Adapter image builds use the label `orbit.task=embodied-harness-benchmarks`.
Repeat `prepare.py CHECKOUT --task FAMILY --build` for each supported family. Follow the
pinned upstream setup steps first in the external checkout.

- For tasks 01 through 03 build the pinned simulator base with
  `bash sim/robocasa/robocasa.sh image`. For 01 and 02 run its `setup` and `assets verify`
  operations for the official RoboCasa assets. An external `robocasaAssets` tree is
  mounted read-only on the simulator. Its version marker and native startup checks apply.
- For 01 select the image with `--level L1`, `--level L2` or `--level L3`, building each
  level separately. L2 and L3 also require `bash sim/perception/perception.sh setup`
  with authorized SAM3 and grasp model assets.
- For 04 run `bash sim/motiontrack/motiontrack.sh setup`. The adapter invokes the
  upstream motion staging operation before building the Agent and verifier images.
- For 06 the upstream generator prepares all four variants. The build prepares both
  images for each one. For 07 and 08 each native asset generator prepares one pair.

Optional registration keys are `orbit=/absolute/path/to/orbit`,
`imageMap=/absolute/path/to/orbit-images.json` and `robocasaAssets=/absolute/path/to/assets`.
Docker build options such as a site proxy
or network mode can be supplied through `ORBIT_RLE_BUILD_ARGS` (shell-style argument
splitting, never shell evaluation). They affect preparation only and are not injected
into benchmark runs; keep private proxy settings outside source-controlled files.
`ORBIT_RLE_APT_RETRIES=5` optionally creates a private Dockerfile copy with download
retries only (default 0 uses the exact upstream Dockerfile). Package versions and
benchmark code stay unchanged; the image map records the effective Dockerfile hash
and retry count. `ORBIT_RLE_PIP_INDEX_URL` similarly selects a public package
mirror without changing pinned versions; credential-bearing URLs are rejected.
Its URL and effective Dockerfile hash remain in the private preparation map.

## Run and score

```bash
orbit bench run rle-bench -t task08 -m empty -m oracle -n native-calibration
orbit bench run rle-bench -t task08 \
  -m 'ark=claude-code,auth=YOUR_ARK_AGENT_PLAN_PROFILE,model=YOUR_PLAN_MODEL' \
  -n native-agent
```

Use an existing Orbit Agent auth profile; the coding CLI is the only model caller.
Do not put API credentials into benchmark config or environment files.

`task08` provides public shelf scenes, stock components and three canonical robot
arms. The Agent writes `/logs/artifacts/robot.xml` and `controller.py` in a two-hour
session. The separate original verifier evaluates every checkpoint using the worst
arm, three hidden dynamic seeds, and twelve public shelf targets at both payloads.
Its CPU budget is 90 minutes. Artifacts, native `reward.json`, detailed `report.json`,
verifier logs and renders are retained by Orbit. Native controller UID isolation and
trusted asset replacement remain inside the original verifier.

Orbit creates a temporary Harbor description for each adapted family. Original task
files stay unchanged. A change to the pinned lifecycle declaration fails planning.
For GPU tasks Orbit supplies the leased device in place of the Compose device variable.
For tasks 01 through 03 the simulator runs without network access. Only public tools
are available to the Agent through the shared socket directory. Root control finalizes
the native ledger. Separate CPU verification recomputes the native reward from that
ledger, checks task identity, handoff, completion and failure markers, and requires
agreement with the initial native grade. Task06 uses its native readiness marker,
with a two-second polling interval during startup as well as after startup.
Verification also requires the private renderer to accept a final socket connection.

The metered roles split eight CPUs and 24 GiB between the Agent and simulator and
share one GPU. Task01 and four task03 sessions allow nine hours per Agent session.
The task03 hidden center-of-mass session allows one hour. The task03 readiness check
also waits for the first private scene, so an empty Agent cannot close an initializing
scene. Task02 supports
the built-in Codex and Claude Code commands, empty control and upstream reference
scripts. A root supervisor starts each CLI as the unprivileged native account with a
fresh home and no prior transcript. A read-only empty directory conceals
`/opt/private` in the Agent container. Only a root peer can access the phase-control
socket. At each boundary the supervisor closes detached processes and refuses to
continue if any remain. The private service owns the original instructions,
phase handoff, frozen `agent_harness` and cumulative grade. Development gets eight hours
and 75,000 interactions. Each of five fresh evaluations gets one hour and 5,000 actions.
The 833-minute outer cap includes those 13 Agent hours, native hooks and final export.
The handoff shares a workspace as in the original protocol. Isolation of all possible
covert channels between phases is outside that protocol.

Task04 uses four hours of GPU training. Task06 shares the original CPU and RAM
budgets with the renderer. Tasks 07 and 08 use four CPUs each. Task07 requests 6 GiB and 240 minutes and task08 4 GiB and
120 minutes. A timeout override is a changed experimental
condition, not the official full-budget result.

A genuine empty or incorrect submission has its native valid reward, normally zero.
Missing/malformed rewards or native error markers are invalid, including error markers
beside a nonzero reward. One narrow task08 exception preserves failure attribution:
its native staging labels oversized/nonregular submission files as `scoring_error`.
The adapter returns valid zero only when the original staging traceback and this exact
trial's saved artifact type/size both prove that rejection. Unrelated exceptions or
error text without matching artifacts remain invalid. Reference solutions can earn partial credit. Automatic oracle calibration uses the
upstream task08 regression floor of 0.64 (`tests/test_base_design_golden.py`, even
without shelf control), not an arbitrary zero floor or a full-reward claim. Other
supported tasks skip automatic calibration. Use `-m oracle` for partial references
where supplied. The Rubik’s Cube task lacks an upstream reference.

The primary metric is the native 0–1 reward. Compare means within each family,
with incomplete coverage and invalid runs reported separately. The complete RLE Index
needs all nine families averaged within their four workflows. This partial integration
does not compute a substitute total.

**Known network difference:** Orbit enables public networking for CLI Agent model
authentication. RLE's native runner adds only provider/setup hosts to its allowlist.
The wrapper records this difference on Agent trials; these runs do not establish
closed-book network parity. The verifier still runs without network access. Full-suite
parity is not claimed for the unsupported families or untested prepared environments.

Synthetic contract checks (not native simulation checks):

```bash
python3 -m unittest discover -s examples/bench-adapters/rle-bench -p 'test_*.py'
```
