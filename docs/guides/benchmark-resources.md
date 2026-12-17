# Prepare benchmark resources

Open **Benchmarks → Prepare resources**, select a benchmark, review its official sources and
preparation steps, then choose **Preview preparation** or start a Run. Downloadable recipes offer
**Download, prepare and register**. Recipes with only manual resources show **Manual setup
required** and **Check setup and register**. All 63 supported benchmark families appear here,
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

The same workflow is available from the CLI:

```bash
orbit bench resources                       # list every supported family
orbit bench resources humaneval             # sources, inputs and preparation steps
orbit bench resources humaneval --guide     # bundled Markdown guide; also supports --json
orbit bench prepare humaneval --plan        # preview only
orbit bench prepare humaneval               # returns a preparation Run ID
orbit logs <run> -f
orbit wait <run>
orbit bench preparation <run>                # registration status and required actions
orbit bench tasks humaneval
```

`--json` works on the three preparation commands. Preparation is an ordinary Orbit process Run:
it uses the local node's scheduler, logs, timeout, cancellation and restart recovery. Its child
Docker containers use the existing Orbit shim and cleanup. Use `orbit cancel <run>` to cancel.
A successful process exit may still require user input or fail registration; inspect
`bench preparation`, not just `orbit wait`.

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

By default, resources live in `<ORBIT_DATA>/bench-resources/<family>` (or under `ORBIT_HOME`
when no separate data directory is configured). Set `--directory /absolute/path` to use another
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
initialized. For Git tags or moving revisions, `bench preparation <run> --json` records the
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

LegalBench, LawBench, HealthBench, LongMemEval, FinanceBench, AgentDojo, SWE-bench, AppWorld,
miniF2F and MMAU currently provide setup guidance and definition import in this workflow.
Complete the original adapter guide first, then pass `--registration-file` or set the
`registration` input. These entries do not automate source downloads, image preparation,
judge configuration or toolchain installation. Missing setup stays pending.

For a SWE-bench import, `--plan` inspects the definition and image map (up to 1 MiB each).
`imageMap.pinned` counts immutable references. For Verified, `minimumMissing` is a lower bound
against 500 tasks. The map may contain unrelated IDs. Check actual task coverage after registration
and confirm the images are present on the execution node.

## Harbor task registrations

All four direct recipes and the FrontierSWE v2, WANDR and RLE-Bench bridges require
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

Use `--reuse source=/absolute/path/to/checkout` to reuse the pinned checkout. Generated
registrations of upstream Git task directories identify the revision and require a clean
`tasks/` tree, including untracked files. Preparation checks that the interpreter imports
Harbor Trial and records the Harbor version. A version change stops execution before the
Trial starts. This check cannot detect in-place changes to a package with the same version.
For a new version, prepare a separate registration and recalibrate.

After `orbit bench preparation <run>` reports registration, inspect the task and method limits.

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

The two Terminal-Bench recipes run **Git source snapshots**. With Harbor 0.27.0, the 4.0
checkout lists 66 tasks, of which two require MCP or Skills unavailable to the CLI connector.
Only one 4.0 task digest matches the bundled `dataset.toml`, and none match Hub revision 4.
The release workflow pins prebuilt images and regenerates the task manifest. Keep 4.0 Git and
Hub results separate. All 70 Science task digests match the bundled manifest and Hub revision 10.
Matching task content alone does not establish full-suite scoring parity. [Scope and comparison procedure](../tasks/20261214-benchmark-routes.md).

Register downloaded Hub tasks separately from Git sources. For example, use the directory
containing the extracted task directories and keep the package digests for comparison.

```bash
orbit bench add tb4-hub-r4 /data/tb4-hub-r4/tasks --adapter harbor \
  -c harborPython=/opt/harbor-venv/bin/python -c harborVersion=0.27.0
```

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

`--proxy http://127.0.0.1:17890` applies only to this preparation; Orbit does not change global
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
