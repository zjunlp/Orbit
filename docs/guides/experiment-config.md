# Agent releases and experiment configs

An evaluation is reproducible when you know which benchmark content, dataset version, tasks,
methods and Agent CLI release it ran with. Orbit records these at submission; this guide shows
how to pin Agent releases and export everything as one file that reruns the evaluation.

## Agent releases

```bash
orbit agent versions codex               # default CLI, installed releases, how to pin
orbit agent versions codex --upstream    # also recent releases from the package registry
orbit agent install codex@0.177.0        # installs on the daemon's machine as a process Run
orbit agent install claude-code@2.1.351 --registry https://registry.npmmirror.com
orbit agent uninstall codex@0.177.0
```

Pin a release per method with `@version` (or `version=`), or `agentVersion` in JSON methods:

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

## Export an experiment config

```bash
orbit bench export-config 20261217-171908-zx64              # YAML to stdout
orbit bench export-config JOB1 JOB2 -o study.yaml           # several jobs, summary on stderr
orbit bench export-config --folder rsi/round3 -o round3.json
orbit bench export-config JOB --format text                 # summary only
```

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
| `warnings` | What could not be pinned (unknown release, unreadable content, uncommitted benchmark source) |

`setup` lists commands that prepare another node: `orbit pull` for each dataset,
`orbit agent install` for each host release, `orbit bench prepare` for supported families, then
`orbit bench rerun`. Credentials never appear; auth profiles are referenced by name.

## Rerun

```bash
orbit bench rerun study.yaml --check          # validate on the daemon; creates nothing
orbit bench rerun study.yaml                  # one new job per exported job
orbit bench rerun study.yaml --job JOB1 -f reruns/round3
orbit bench rerun study.yaml --strict         # also require the exact method identities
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
