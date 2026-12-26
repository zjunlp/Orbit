# Export Agent trajectories

Export saved Agent evidence as portable ATIF packages or Chat JSONL. The daemon writes the files;
`--out` is a directory on its host, including when the CLI connects from another machine. To read
samples and evidence without writing files, use [evidence queries](evidence.md).

## In the Web UI

Open **Export** on an evaluation, a current Trial or a finished Run with confirmed cleanup.
On the evaluation, choose a saved **Report rN** first to pin the adopted solves and verdicts.
Current results use the solves selected when the server receives the request. The Web UI defaults
to valid trials for an evaluation. To include every selected solve, change **Scope**. Select a
method if needed. Historical exports keep the report revision and never substitute a current Trial.

For multiple executions, select rows on **Runs** and choose **Export** in the selection bar.
Review the count and exact Run IDs, including any hidden by your current filters. You can select
up to 1,000 finished Runs with confirmed cleanup. Every Run needs a saved Agent trajectory.
If one is unavailable, the export fails without skipping any Runs.

Choose **ATIF package** or **Chat JSONL**, enter an absolute path to a new folder on the Orbit
server and select **Export trajectories**. Keep the page open. The receipt shows the actual
Run and file counts and the manifest path. If the connection breaks, the server may have already
published the export. Use a terminal on the server to check the original folder's
`manifest.json`, including its filters and Run entries, before retrying. The folder alone does
not prove success. Orbit does not overwrite existing folders.

To save just the selected report to your browser, choose **Report JSON** in the same panel.
This downloads the full saved revision, including all methods, independently of trajectory filters.

## From the CLI

```sh
orbit trajectory export --job <job> --tasks-file evolve.txt --method baseline --valid-only --format atif --out /path/new-export
orbit trajectory export --trial <trial> --format chat-jsonl --out /path/new-chat
orbit trajectory export --run <run> --reasoning none --out /path/new-export --json
```

Choose exactly one selector category (`--run`, `--trial` or `--job`); repeat that flag to select
multiple IDs. `--include` chooses the contents (repeatable): `agent_trajectory` (the default),
`scores` and other [evidence kinds](evidence.md) as `samples.jsonl` rows for job or trial selections. Trial/job selectors use the currently selected solve Runs. `--run` can also select
standalone, verification or retained prior execution Runs. Their manifest contexts refer to that
execution's scoring, including old verification revisions, rather than a later retry's outcome.
Missing configuration revisions remain `null`; approximate revisions are identified explicitly.

`--tasks-file` contains UTF-8 task IDs, one per line; blank lines are ignored and an empty file is
rejected. `--method` is repeatable. `--valid-only` requires a valid evaluation. `--outcome pass`
means a valid, recorded score at least `maxScore`; `fail` means a valid score below `maxScore`.
Both require positive `maxScore`. Invalid/unknown evaluations and missing scores never become
failure samples. Filters intersect. An empty selection fails rather than producing an empty dataset.

All selected Runs must have ended with confirmed cleanup and have an Agent trajectory. Shared batch
Runs are exported once, with all selected trial contexts in the manifest. If the selection excludes
any trial sharing that Run, export fails: a complete Agent conversation cannot safely be sliced into
episodes using only task metadata. Select the whole batch or use separate Runs to preserve data splits.

## Files and integrity

ATIF output:

```text
manifest.json
runs/1/trajectory.json
runs/1/media/<sha256>.<extension>
runs/2/trajectory.json
```

Chat JSONL output has `dataset.jsonl` instead of the per-Run `trajectory.json` files. Each line is one
root or embedded subagent conversation, with `run`, `trajectory_id`, `parent_trajectory_id`, `tools`
and `messages`. Step IDs remain scoped to their own trajectory. Full messages and tool results are
retained without the Session viewer's truncation. Tool calls use function names, JSON-string arguments
and original IDs; results use the same `tool_call_id`. Unbound observations use user messages marked
`observation: true`; missing results are not fabricated. Inspect incomplete sessions before training.

Multimodal content uses ATIF text/image/audio parts. Media paths in Chat rows are relative to the export
root (`runs/1/media/…`); ATIF paths are relative to each `trajectory.json`. This is Orbit's portable
training interchange format, not a promise that every provider accepts the file without adaptation.
Tool definitions are preserved only when the source recorded them.

The versioned manifest records selection/filter settings, exporter version, Run execution and cleanup,
trial task/method/configuration revision/sample, independent evaluation validity and score, full-session
token totals, trajectory completeness and each payload file's SHA-256 and byte length. Each entry
names the content `digest` of the saved trajectory it used and whether a report revision `pinned`
it. With `--report`, the export uses the version that revision recorded even after a rebuild, and
fails if that version is gone. It does not hash itself. Unknown token fields stay unknown; reasoning policy does not change reported usage. Numbered directories avoid
using untrusted IDs as file paths. The license notice reminds consumers to check upstream benchmark
and model-content licenses before redistribution.

The destination must not exist, its parent must exist, and it must be outside Orbit's home and data
roots. Files are private (0600), directories are 0700. Data is staged beside the destination and
published after validation. Errors discard staging and do not publish a partial export. Limits are
1000 Runs, 1 GiB per export and 32 MiB per media file. Referenced media must have safe local paths
and match their content hashes. Worker evidence uses the existing trajectory/media API; no remote
URLs are fetched. External subagent files must be embedded before exporting; continuation references
remain provenance rather than automatic requests to export another session.

## Reasoning and secrets

`--reasoning summary` is the default: only explicitly identified summaries are included. `raw` also
includes raw/untagged standard `reasoning_content`; `none` removes that field. Encrypted/opaque
reasoning and native thought signatures are excluded in every mode. Arbitrary native reasoning
metadata is removed rather than interpreted as a public summary. Source evidence is unchanged.

Known credentials pass through Orbit's existing redactor. A second scan checks text, metadata,
tool arguments, manifest and media bytes for common key/token/private-key/password patterns. By default, any
remaining hit fails with a location and does not echo the suspected value. Media containing a known
credential fails rather than being corrupted by text substitution. Image pixels and audio are not
OCR/transcribed or semantically redacted; inspect content before sharing. Pattern checks cannot
identify every possible secret or confidential benchmark passage.

API: `POST /api/v1/trajectory/export`, using the shared `TrajectoryExportRequest` contract.
The CLI and Web clients use the same operation.
The [folder export](local-data.md) copies whole record directories after execution and cleanup
finish. Its skipped list identifies incomplete Runs. It does not perform the trajectory-specific
content checks described above.

### Explicit text omission

`--sensitive-text redact` opts into omitting entire trajectory text values that still match the
credential patterns, plus string values under sensitive field names. Omitted values become
`[redacted]`; their locations appear in `manifest.redactions`, and the CLI/result reports their
count. Known-secret redaction still runs first. This list describes the additional text omissions,
not every existing known-secret replacement. The original saved trajectory and token totals stay
unchanged. Review the omissions before using the remaining evidence; an omitted tool argument is
not a complete action record.

The final credential/opaque-reasoning scan still runs. Metadata keys and media are not rewritten
by this option; unsafe hits there still reject the whole export. It does not OCR, transcribe or
certify the absence of unknown secrets. API requests use `sensitiveText: "redact"`; the default is
`"reject"`. The same option applies to ATIF and Chat JSONL.
