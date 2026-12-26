# Prepare benchmark resources

Open **Benchmarks → Prepare resources**, select a benchmark, review its official sources and
preparation steps, then choose **Preview preparation** or start a Run. Downloadable recipes offer
**Download, prepare and register**. Recipes with only manual resources show **Manual setup
required** and **Check setup and register**. All 64 supported benchmark families appear here,
including ones that require authorization or a specialized native environment. Manual resources
are prepared using their linked guides. Available automatic downloads come from upstream; Orbit does not host or
redistribute benchmark datasets.

Use **Read preparation guide** to read the guide bundled with the daemon's Orbit installation,
without leaving the page or fetching it from GitHub. It loads only when opened, can be retried
independently and does not replace your draft inputs or start a Run. **Copy guide** copies the
Markdown. Each fenced command or configuration block has **Copy code**, which copies only
that block without executing it. Long lines scroll inside a keyboard-focusable code area.
**View online source** and links inside the guide open their online sources; those
pages can differ from the installed version and require network access. Images are offered as
links instead of being downloaded automatically. A missing bundled guide reports an error and
keeps the online source available; reinstall the complete package to restore its files.

The Web page has separate **Refresh benchmarks** and **Refresh preparation** controls, with
retry after failed reads. A failed refresh keeps the last loaded data, its receipt time and your
edits. Reopening a preparation restores its submitted inputs; refreshing it does not overwrite
new edits. The result and any required actions appear before the input form.

Cancellation is available only for a matching running preparation. Continue after its status is
known and cleanup is confirmed. If a saved link names another benchmark, use **Open matching
benchmark**. **New preparation** opens a new draft without cancelling the previous Run or
starting another one. A submission accepted after you change views remains available in Runs.

From the CLI, review the sources and preview the HumanEval recipe first.

```bash
orbit bench resources                       # list every supported family
orbit bench resources humaneval             # sources, inputs and preparation steps
orbit bench resources humaneval --guide     # bundled Markdown guide; also supports --json
orbit bench prepare humaneval --plan        # preview only
```

When you are ready to download or reuse the resources and register the benchmark, start
the preparation Run.

```bash
orbit bench prepare humaneval
```

Replace `RUN_ID` with the printed ID. Check registration even if the process succeeded.
Orbit may still need more input.

```bash
prep_run='RUN_ID'
orbit logs "$prep_run" -f
orbit wait "$prep_run"
orbit bench preparation "$prep_run"
```

After registration, list the tasks with `orbit bench tasks humaneval`. The `resources`,
`prepare` and `preparation` commands support `--json`. Preparation uses the local node's
scheduler, logs, timeout and restart recovery. Its child Docker containers use the Orbit
shim and cleanup. Use `orbit cancel RUN_ID` to cancel.

## Preview a specific integration

Use a family ID for preparation and a registration name for evaluation. The [catalog](../catalog.md)
lists the integration IDs. Without `--integration`, preparation uses the family's default recipe.
The **Integration** selector appears on families with multiple paths.

```bash
orbit bench prepare miniwob --integration browsergym --plan
orbit bench prepare miniwob --integration cua-lite --plan --json
orbit bench prepare libero --integration vla-eval --registration-file /data/setup/libero.json --plan
orbit bench prepare humaneval --name humaneval-text --set variant=text --plan
```

The preview reports existing registrations, input sources, planned resource operations, missing
settings or authorizations (`pending`) and checks deferred to execution. It reads local metadata
without downloading, invoking adapters, inspecting Docker, creating a Run or registering anything.
A cached path still needs validation. Remove `--plan` to execute with the same options. The daemon
resolves them again. Check the plan again after changes to the setup or daemon environment.

MiniWoB++ defaults to BrowserGym and LIBERO to native Policy. The alternate paths require
`--registration-file`. For MiniWoB++ CUA-Lite, set `labels.identity.id` to `cua-lite`. For LIBERO
vla-eval, use `libero` with `labels.identity.variant` set to `vla-eval`. Registration checks the
actual adapter listing for the selected route. HumanEval uses model completions by default.
Use a separate name with `--set variant=text` for single-question text source candidates.

The HTTP preview uses `POST /api/v1/bench/resources/miniwob/plan` with the same JSON inputs
as `POST /api/v1/bench/resources/miniwob/prepare`, for example `{"integration":"cua-lite"}`.
The [evaluation SDK](rsi-evaluation.md) exposes the same read-only preview.

```python
from orbit_evals import EvaluationClient

with EvaluationClient(work_root="./study") as client:
    routes = client.integrations("miniwob")
    plan = client.preparation_plan("miniwob", integration="cua-lite")
    print(plan["registrationNames"], plan["pending"])
```

## Downloads and reuse

By default, resources live in `bench-resources/<family>` under the [data directory](local-data.md)
reported by `orbit config data`. Set `--directory /absolute/path` to use another
empty directory outside the Orbit installation/source checkout. This managed directory belongs
to one family; Orbit refuses to adopt a directory containing unrelated files. Paths always refer
to the machine running the daemon. Preparation stays on that node, even in a cluster.

```bash
orbit bench prepare humaneval --reuse source=/data/human-eval
orbit bench prepare bfcl --reuse wheel=/data/bfcl_eval-2026.3.23-py3-none-any.whl
orbit bench prepare hle --reuse questions=/data/hle/test.parquet --set python=/data/hle-env/bin/python
```

Resource IDs and environment fields vary by benchmark; use `bench resources <family>`.
`--reuse RESOURCE=PATH` checks existing resources in place without changing the supplied source.
`--set KEY=VALUE` supplies recipe inputs such as an existing simulator image or asset directory.
Git sources must match the declared revision, have no tracked edits, and have any required submodules
initialized. For Git tags or moving revisions, `orbit bench preparation RUN_ID --json` records the
resolved commits in `sourceRevisions` when available. The RoboMME public test recipe uses
the main checkout without the RoboMME-Plus policy submodules. Files with published or adapter-pinned
SHA-256 values must match. Native configurators validate their own image, asset and catalog
identities.

A source already fetched with [`orbit pull`](datasets.md) (same URL, pin and file selection) is
reused in place; the plan shows `Reuse <source> from pulled dataset <name>`. Completed downloads are
reused on subsequent attempts. File downloads retain `.partial` files
and resume when the upstream server supports byte ranges. Corrupt resources are refused rather
than overwritten; move the affected file out of the managed directory before retrying.
Incomplete generated outputs may require a fresh preparation directory, as described by the
underlying native preparation guide. Cancellation retains downloaded data and built images.

For a complete existing definition, select **Import an existing benchmark JSON definition** or use:

```bash
orbit bench prepare humaneval --registration-file /data/setup/benchmark.json
```

Entering a definition switches the new-preparation action to **Validate and register**. Resource
downloads and preparation commands are skipped; unrelated recipe inputs and download settings
are not submitted. Clearing the definition restores your current draft of those inputs. Recipes
that already ask for a prepared definition use that single field, including when reopening old
preparations. If an older record supplied both input forms, the displayed path is the effective
`registrationFile` value; editing it changes what will be submitted.

The **Preparation directory** holds managed resources and generated files;
an import does not imply a download. Imported definitions must explicitly identify the selected
family in `labels.identity.id`.
The CUA-Lite WebVoyager / Online-Mind2Web integration keeps its original `cua-lite` collection
identity. Unclassified custom definitions can still use `orbit bench add-file`.
If an imported native definition references a named dataset, register its existing path with
`orbit data add NAME /absolute/path` first. Native recipes register their prepared asset mappings
automatically. Existing registrations with different settings are kept; use `--name` for a new
single-suite setup, or a separate generated definition for a multi-suite setup.

LegalBench, LawBench, HealthBench, LongMemEval, FinanceBench, AgentDojo, AppWorld,
miniF2F and MMAU currently provide setup guidance and definition import in this workflow.
Complete the original adapter guide first, then pass `--registration-file` or set the
`registration` input. These entries do not automate source downloads, image preparation,
judge configuration or toolchain installation. Missing setup stays pending.

## SWE-bench Verified

Use the [Verified setup and image inventory](../../examples/bench-adapters/swebench/README.md)
to prepare the scoring dependencies and a map of immutable images for the selected tasks.
The preparation interpreter needs Python 3.11 with PyArrow.

```bash
orbit pull swebench
orbit bench prepare swebench --name swe-verified --plan \
  --set preparePython=/opt/swe-venv/bin/python \
  --set harnessDeps=/datasets/harness-deps --set imageMap=/datasets/instance-images.json
```

After the pull finishes, remove `--plan` to convert and check the 500 original test rows,
check the harness and inspect the mapped local images. Use a fresh registration for a
different selection. Run controls on the execution host before submitting a batch.

For a Lite or Verified `--registration-file` import, `--plan` inspects the definition and image map (up to 1 MiB each).
`imageMap.pinned` counts immutable references. For Verified, `minimumMissing` is a lower bound
against 500 tasks. The map may contain unrelated IDs. Check actual task coverage after registration
and confirm the images are present on the execution node.

## Harbor task registrations

All five direct recipes and the FrontierSWE v2, WANDR and RLE-Bench bridges require
`harborPython`. In Web, enter the absolute path on the daemon host under **Official Harbor Python**.
Alternatively, set `ORBIT_HARBOR_PYTHON` in the daemon's environment before starting it.
An explicit `--set harborPython=...` or Web input takes precedence over this node default.
The preview shows the source of the selected value. Preparation saves the resolved path with the
Run and probes the interpreter before downloading. A new default leaves existing registrations
unchanged. Without the interpreter, preparation stays pending.
A complete `--registration-file` supplies its own settings. For the built-in adapter, pass
`-c harborPython=/absolute/path/to/python`. For a bridge, also pass `-c runtime=official`.
The TypeScript executor has retired. To migrate an old definition, keep its source, environment
and benchmark settings, remove `allowlistNetwork` and set the two official fields. Check it with
`orbit bench add-file setup.json --check` and inspect coverage before running `orbit bench add-file setup.json`.
Updating an existing name preserves historical reports. Submit a new job to rerun a sample.

```bash
orbit bench prepare terminal-bench-4 --name tb4-official \
  --set harborPython=/opt/harbor-venv/bin/python
orbit bench prepare terminal-bench-science --name science-official \
  --set harborPython=/opt/harbor-venv/bin/python
```

For Git recipes such as Terminal-Bench Science, use `--reuse source=/absolute/path/to/checkout` to reuse the pinned checkout. Generated
registrations of upstream Git task directories identify the revision and require a clean
`tasks/` tree, including untracked files. Preparation checks that the interpreter imports
Harbor Trial and records the Harbor version. A version change stops execution before the
Trial starts. This check cannot detect in-place changes to a package with the same version.
For a new version, prepare a separate registration and recalibrate.

After `orbit bench preparation RUN_ID` reports registration, inspect the task and method limits.

```bash
orbit bench catalog terminal-bench-4
orbit bench coverage tb4-official --method codex --all
orbit bench tasks tb4-official --method oracle --json
orbit bench calibrate tb4-official -t wal-recovery-ordering heat-pump-warranty --seeds 2 --no-rescore
orbit bench calibrate science-official -t symbolic-regression --seeds 2 --no-rescore
```

`--method` takes an Agent name or a method kind. It applies declared adapter and task limits,
keeps every task in the denominator and preserves existing exclusion reasons. Without it the
listing includes controls-only tasks. Neither view checks credentials, resources or model access.
Select task IDs explicitly when any chosen method has restrictions. Orbit rejects incompatible
submissions without discarding samples.

Terminal-Bench 2.1 uses its own Harbor Hub revision 6. Preparation checks 89 task packages.
A complete export has one directory per task and no dataset-level configuration file.
The release contains tagged Docker images. Record the resolved local image IDs and registry
digests separately and check them again before repeating a run.

Use a new export directory on the daemon host. Replace `/data/tb21` throughout if needed.
If you already pulled this release, skip the pull and use its existing directory.

```bash
orbit pull terminal-bench-2-1@2.1 --to /data/tb21 --harbor-python /opt/harbor-venv/bin/python
```

After the pull succeeds, prepare the registration from that export.

```bash
orbit bench prepare terminal-bench-2-1 --name tb21-official \
  --reuse hub=/data/tb21 --set harborPython=/opt/harbor-venv/bin/python
```

From an Orbit checkout on the execution host, use a JSON array of selected task IDs to
capture the local tag bindings before and after a run.

```bash
/opt/harbor-venv/bin/python -I -B examples/tools/terminal_bench_4.py images \
  /data/tb21 --release 2.1 --tasks /data/selected.json --out /data/tb21-check
```

The helper records image IDs and registry digests in `resolved-images.json`.
Tags without a local digest appear in `missing-images.json` and cause exit code 2.
Use a fresh output directory for each check. Compare the recorded bindings to detect drift.

For single-step Harbor tasks, an explicit registration can set `requireCtrf=true`
to require a nonempty test report. Enable this only for verifiers that write CTRF.
For tasks that allow public network access, `verifierProxy` and `verifierUvMirror`
accept credential-free HTTP origins without a path or query. The proxy can forward
HTTPS requests using CONNECT and the mirror supplies verifier dependencies.
The addresses must be reachable from the container. These settings apply to verification
only. Keep the original task files and record the mirror contents separately.

Public, single-step shared verifiers can also set
`verifierUvArchive=/absolute/path/to/uv-x86_64-unknown-linux-gnu.tar.gz`.
This option is off by default. Use the uv 0.9.5 Linux GNU x86-64 archive with
SHA-256 `2cf10babba653310606f8b49876cfb679928669e7ddaa1fb41fb00ce73e64f66`.
Orbit verifies the bytes before uploading them. After the Agent stops, the
Harbor verification hook unpacks the archive in a fresh location in the
container and appends it to the verifier's PATH. Existing tools take precedence.
The unpack command can take up to 300 seconds under concurrent disk activity.
It counts against the outer runner deadline. The task's Agent and verifier
timeouts remain unchanged. Setup failure invalidates the trial.
This requires tar and an executable temporary directory. The cache can let
a verifier run its original tests even when a package installation was
interrupted. It does not repair package state, change the Agent or rerun the
verifier. Use the same setting for every arm, include staging in the elapsed
time, and disclose it when reporting results. Keep `requireCtrf=true` for
verifiers that produce CTRF.

Terminal-Bench 4.1.1 uses the **Harbor Hub release at revision 6**. The recipe can download it,
reuse a matching `orbit pull`, or check a complete export supplied with `--reuse hub=/data/tb411`.
The export root must contain the 66 task directories and `official-config.yaml`. The official
packager checks task contents. Keep inventory files outside the export. Orbit checks the config
digest and uses the experiment's own sampling and retry settings. Keep historical Git snapshot
results separate. Two tasks require MCP or Skills unavailable to the CLI connector. Check GPU
requirements separately from method coverage.

Choose a new export directory or skip the pull if this release is already available.

```bash
orbit pull terminal-bench-4@4.1.1 --to /data/tb411 --harbor-python /opt/harbor-venv/bin/python
```

From an Orbit checkout on the execution host, use the actual export directory and a JSON
array of selected task IDs.

```bash
/opt/harbor-venv/bin/python -I -B examples/tools/terminal_bench_4.py images \
  /data/tb411 --tasks /data/selected.json --out /data/tb411-check
```

The helper writes `required-images.json` for the task, verifier and Compose services.
Add `--plan` to skip Docker inspection. Otherwise, missing local digests are written to
`missing-images.json` and cause exit code 2. Use a new output directory for each check.
The helper checks only the digests listed by Docker. It never pulls images. Confirm platform
compatibility, check disk capacity and run the controls on the execution
host. [Earlier Git comparisons and scope](../tasks/20261214-benchmark-routes.md).

[TextArena](textarena.md) records supported game conversations on the official path.
[Embodied First Exam](embodied-first-exam.md) excludes tasks requiring host namespaces by default.
[FrontierSWE v2 and WANDR](../../examples/bench-adapters/harbor-suites/README.md) keep native
scoring. [RLE-Bench](../../examples/bench-adapters/rle-bench/README.md) requires a prepared
catalog and pinned image pairs. See [migration checks](../tasks/20261214-harbor-migration.md).

## Authorization and network access

Resources requiring upstream permission show their official access/license page and specific
instructions. Complete that process yourself. A downloadable gated resource also requires an
explicit acknowledgement; Orbit does not accept licenses or apply for access on your behalf.
Manual releases, VM images and native deployments ask for the prepared local path after access.
Public resources can be downloaded while these prerequisites remain outstanding.

```bash
# Set HF_TOKEN in the daemon's environment, never in recipe settings or command arguments.
orbit bench prepare hle --authorized questions --token-env HF_TOKEN \
  --set python=/data/hle-env/bin/python
```

Only the environment variable's name is stored. For an already-running daemon, changing a token
in another shell does not change its environment. Reuse a locally downloaded authorized file if
that is more convenient. Judge/model credentials remain separate evaluation settings.

`--proxy "$HTTPS_PROXY"` applies only to this preparation; Orbit does not change global
Git, Docker or shell settings, or the benchmark's evaluation network rules. Direct recipe Docker
builds use a scoped host-network build when a proxy is specified so a local HTTP proxy is reachable.
Native helpers that download inside containers still require their documented reachable proxy
configuration; container loopback is not the host. Proxy URLs cannot contain credentials.

## What preparation guarantees

The entry includes fixed official Git revisions, pinned file downloads, bundled adapter preparation
scripts, selected automatic image builds, native configurators and explicit manual prerequisites.
Examples include HumanEval data registration, BFCL release extraction, Terminal-Bench / TB-Science
source tasks, and the official Harbor conversion of TextArena's reference-supported games.
Specialized simulators, licensed assets, KVM/RTX setup, native Python environments and judge
configuration can still need the steps linked in each recipe. Recipes do not silently substitute
sample data or model weights. Policy weights and Policy registration remain in their model guides.

The daemon validates every produced definition through its original adapter before registration,
then checks name/path conflicts again before committing. It registers only after the preparation
Run's cleanup is confirmed. A completed registration means task discovery succeeded; inspect task
coverage and run the relevant calibration separately. It does not mean all tasks or models work,
or that a full benchmark run has been validated. See [benchmark availability](benchmark-availability.md).

The npm package carries the adapters, Python SDK and preparation helpers needed by these recipes;
a source checkout of Orbit is not required. Host `git`, `curl`, Python 3 and recipe-specific tools
(such as Docker) are still prerequisites. A missing tool or failed native validation is shown in
the preparation log and status.
