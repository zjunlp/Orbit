# Agent releases and experiment configs

An evaluation is reproducible when you know which benchmark content, dataset version, tasks,
methods and Agent CLI release it ran with. Orbit records these at submission; this guide shows
how to pin Agent releases and export everything as one file that reruns the evaluation.

Check the installed CLI first. Look for `versions` and `install` in `orbit agent --help`,
and `export-config` and `rerun` in `orbit bench --help`. If any are missing, use a build
that includes them and restart the matching daemon after active work and cleanup finish.

## Agent releases

Check available releases. The second command contacts the package registry.

```bash
orbit agent versions codex
orbit agent versions codex --upstream
```

The comparison below needs both Codex releases. Install any missing ones on the daemon
host. Each install starts a process Run. Add `--registry URL` to use an npm mirror.

```bash
orbit agent install codex@0.177.0 &&
orbit agent install codex@0.170.0
```

Replace `tb4`, the task and the `work` profile with values from your setup. Pin each method
with `@version` or `version=`, or use `agentVersion` in JSON. This command starts a real
evaluation and can incur model charges.

```bash
orbit bench run tb4 -t heat-pump-warranty -m new=codex@0.177.0,auth=work -m old=codex@0.170.0,auth=work
```

In Web, open **Run parameters** and set **Agent CLI version**. **Reuse setup**, derived
configurations and JSON imports preserve explicit release pins and candidate feedback filenames.
The review shows the pin. Switching Agents clears it. A pinned request requires a daemon that
advertises `bench.agentVersion`.

How a pin is honoured depends on the Agent (`pinning` in `orbit agent versions`):

- **host** (Codex, Claude Code): the run mounts the installed release from
  `<data>/agent-versions/<agent>/<version>`. If none is installed but the default CLI already is
  that release, the default CLI is used. Otherwise submission is refused with the install command.
  Installs use npm without package scripts and check that the CLI reports the requested release.
- **install** (pi, opencode, gemini-cli, qwen-code, dsh, kimi-cli, mini-swe-agent): the release is
  pinned in the installer that runs inside each Run (`pkg@version` for npm, `pkg==version` for uv).
- **none** (aider, goose, copilot-cli, image-provided and most custom Agents): a pin is refused.
  Define a separate Agent whose installer names the release.

With a pinned release the Python evaluation SDK checks that the CLI plan declares
`bench.agentVersion` and preserves each method's Agent and version. If the check fails,
use the CLI packaged with the SDK and retry with the original request or ticket.

For a host CLI the executable bytes determine the identity. Naming the same release explicitly
keeps that identity. A changed executable after submission blocks launch. A versioned installer
is part of the definition, but the installed program's bytes are unknown at submission. Without a pin, Orbit records the default CLI's `--version` at
submission (`CLI` in the job's Setup view). Installer Agents without a pin record no release.

When a release is no longer needed for runs or replays, remove it with
`orbit agent uninstall codex@0.177.0`. The CLI does not ask for confirmation.

## Export an experiment config

Replace `JOB1` and `JOB2` with your job IDs. For an existing regular file, Orbit checks
that the file has no other links and replaces it only after writing the complete export
beside it. The new file keeps the original read, write and execute bits. Replacement creates
a new inode, so ownership, ACLs and extended attributes may change. Orbit needs read, write
and search access to the directory. The file itself cannot be a symbolic link. If the
destination changes during export, check the file before retrying.

```bash
orbit bench export-config JOB1 JOB2 -o study.yaml
```

Omit `-o` to print YAML, use a `.json` filename for JSON or choose `--format text`
for a summary. To select a folder, replace the job IDs with `--folder rsi/round3`.
With `-o`, the CLI prints the job and warning counts. For YAML and JSON it also prints a
copyable `rerun --check` command for that file. The full warnings stay in the file.

In Web, open an evaluation, choose **Setup**, then **Download experiment config** (JSON).
The Python SDK has `EvaluationClient.experiment_config(*jobs)`.

`--folder` includes all history pages and subfolders. Explicit job IDs and folder matches are
deduplicated. Large exports use multiple requests and produce one config. An incomplete history
cursor response stops the export.

Each job in the file lists:

| Section | Content |
| --- | --- |
| `benchmark` | Registration, benchmark identity, adapter, content digest of declared inputs, Git source, non-secret settings |
| `datasets` | Pulled datasets the registration points into, with version, sources and resolved commits |
| `tasks` | Task IDs, seeds or planned samples |
| `methods` | Agent, release (`agentVersion`, `pinned`), CLI `--version`, model, effort, auth profile name and kind, bundle digest, revision, exact identity, lineage |
| `results` | Per-method trials, valid/invalid counts, metric means and the benchmark's official value |
| `rerun` | A submission with the same tasks, methods, sample plan and settings, explicit release pins, observed Codex and Claude Code versions, registration and resource settings digest, and any benchmark content digest |
| `warnings` | What could not be pinned (profile default model, unknown release, unreadable content, uncommitted benchmark source) |

`setup` lists the commands to prepare another node. The `orbit pull` commands keep the recorded
dataset versions, resolved repository commits and Hugging Face file filters. For a direct file,
the command uses the saved SHA-256 if available. Add `--plan` to a pull command to preview it
without downloading. Follow the remaining commands to install Agent releases, prepare supported
benchmarks and check the rerun. Credentials stay out of the export. Auth profiles appear by name.

When a CLI method inherits its model from an auth profile, the export shows the recorded model
under `methods` and warns that changing the profile can change the model on rerun. The `rerun`
block keeps `model` omitted because an explicit model can change an adapter's command. Check the
profile on the target node. Use `--strict` during both the check and the rerun to require the
original identity.

## Rerun

First check the selected jobs on the daemon. This step creates no evaluations.

```bash
orbit bench rerun study.yaml -f reruns/round3 --check
```

By default, all exported jobs are selected. To narrow the selection, add `--job JOB1` to
both commands. Apply `--strict` to both for exact identities. Only `--check` prevents submission.

Supply a regular UTF-8 YAML or JSON file, or use `-` to read it from standard input.
Orbit checks each `rerun` block and its methods before selecting jobs. A misspelling such as
`task` for `tasks` or `agentVerison` for `agentVersion` stops the command before submission.
Adapter-specific settings belong under `options`.

After reviewing the check, run the following **once**. It creates one new evaluation per
selected job and can incur model charges. Save the [recovery token](#resume-an-interrupted-batch).

```bash
orbit bench rerun study.yaml -f reruns/round3
```

New jobs freeze their linked datasets at submission. Changing a dataset registration later cannot
rewrite an earlier export. For older jobs missing this snapshot, the export warns that versions
are unknown. A dataset name or version alone does not prove that local bytes stayed the same.

Reruns check the registered execution settings (including local paths), resolved resource overrides
and any saved digest of the adapter's declared inputs. Different paths on another node can require a
new review. Custom CLIs without release selection keep their observed version as metadata.

`--strict` also requires an exact, matching identity for every evaluated method. An installer or
an unpinned external entrypoint can lack an exact identity. Use `--check --strict` to see why.
Empty and oracle controls need no Agent identity. The CLI checks the file for missing identities
before the first submission. The daemon checks the actual settings for each job separately.
Create auth profiles with the same names when moving to another node.

### Resume an interrupted batch

Confirm that `orbit bench rerun --help` lists `--resume`. If it is missing, inspect
`orbit bench jobs` before considering a new batch.

A new batch checks all selected jobs and request lookup support before the first submission.
Every explicit `--job` must match an exported job. Each submission is independent.
Before submitting, the CLI writes a recovery token to stderr. If a submission fails, JSON output
includes the confirmed `accepted` jobs, the `error` with the interrupted request ID, the `remaining`
requests and the `resume` token. The interrupted request may already have been accepted.

If the daemon returns an unverifiable request ID or payload digest, the CLI stops the batch
and returns `resume: null`. Inspect `error.jobId` if available. Avoid retrying or using any
previously printed recovery token until you have verified which evaluations exist.

Repeat the original command on the same daemon with the printed token. For example, after
`orbit bench rerun study.yaml -f reruns/round3`, use

```bash
orbit bench rerun study.yaml -f reruns/round3 --resume TOKEN
```

Keep the same selected jobs, execution settings, `--strict` choice and folder. The CLI looks up
each request, reuses matching retained jobs and submits missing requests with their original IDs.
Deleting or consolidating away an accepted job ends this protection. Omit `--resume` to start a new
batch with fresh IDs. `--check` is a separate read-only operation.
