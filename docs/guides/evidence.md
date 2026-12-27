# Read scores and evidence

Query a published report revision for its samples, their scores and the evidence their adopted
Runs recorded. Every page, export and SDK view reads one `(job, revision)`. A retry, rescore or
newer revision never mixes in, and missing evidence is reported rather than replaced.

In the workbench, **Current results** reflects a cleanup repair after the next refresh.
A saved report keeps its original cleanup status. Use **Report version** to open the
new revision once it appears.

## Select samples

A selection combines `methods`, `tasks`, `trials`, `samples` (report sample keys), `validOnly` and
`outcome`. Without `reportRevision`, the current report is used; while the job runs, is being
rescored or awaits publication there is none and the query fails rather than returning an older
revision. A named revision is always readable.

Each sample names the revision's one-based `attempt` and `scoring`, its frozen `cleanup` and the
adopted solve and verify Runs. Evidence of a retried, merged or rescored sample is located by those
positions; the verifier placement and merge `source` come from that attempt.

- `pass`: a valid result with a recorded score equal to its maximum.
- `fail`: a valid result below the maximum, including partial and zero scores.
- Invalid, unknown and pending samples, and valid ones without a score, are in neither class.
  `unclassified` says why (`not_valid`, `unscored`). Revisions written before verdicts were frozen
  are classified only when their primary metric is `score`; other samples are `unverifiable`.

An export of an older report without a frozen verdict and with a primary metric other than
`score` leaves the manifest's trial `outcome` null. Its primary metric remains in the sample row.

In Web, opening a report's Trial or Run reads Agent and environment trajectories through the
same query. The Agent tab shows an explanation if that revision did not pin a version or if the
version is gone. Open the Run outside the report to inspect its current trajectory.

`counts` covers the whole selection: planned samples, matched samples and why the rest were left out.

## Evidence kinds and statuses

`include` adds per-sample evidence. Listing reads records only. With `content: true`, Agent and
environment trajectories and declared solve feedback are also returned inline (at most 100 samples or about 32 MiB per page).

| Kind | What a sample carries |
| --- | --- |
| `agent_trajectory` | Solve Run, the pinned digest, steps, completeness; with content ATIF or Chat JSONL rows |
| `environment_trajectory` | Review files of kind trajectory (GUI), episode or conversation, aligned to the pinned ATIF |
| `solve_feedback` | Candidate-declared JSON or JSONL output, with its recorded digest and optional content |
| `artifacts` | File listings of the adopted solve and verify Runs |
| `verification` | The frozen verdict, the verifier's placement and the adapter's public review |
| `usage` | The solve Run's wall time and tokens frozen with the revision, and the tasks sharing that Run |

| Status | Meaning |
| --- | --- |
| `available` / `truncated` | Deliverable; `truncated` means the source itself is incomplete |
| `missing` | Never recorded |
| `unconvertible` | Recorded, but conversion failed (see the Run's `trajectory_error` event) |
| `unavailable` | No longer readable, for example deleted files or an unreachable worker |
| `changed` | The version or review the revision pinned was replaced and is gone |
| `out_of_scope` | A shared Run also holds samples outside the selection; select them all |
| `unsupported` | The benchmark does not produce this kind |
| `withheld` | Delivery checks found a secret pattern; retry with `sensitiveText: "redact"` |

At scoring, Orbit records the SHA-256 digest of each declared GUI, episode or conversation JSON
file. Inline queries and report exports check the bytes before decoding. A replaced file returns
`changed`. A recording absent at scoring stays `missing`. Older revisions can read the current file
and mark it `pinned: false`. Referenced images and videos are outside this digest.

A source candidate may set `feedback` to one filename such as `trace.jsonl` in its solve output
directory. Orbit records up to 16 MiB at cleanup by reference. Read the native text using
`result.samples(include=["solve_feedback"], content=True)`. The published revision pins a digest.
When the bytes change the reader reports `changed`. It does not archive or substitute the new bytes.
A missing or oversized file has no usable reference. Reports without a declaration have status
`unsupported`. Shared Run scope and sensitive-text checks also apply here. Agent format and reasoning
options do not transform arbitrary framework JSON. Native feedback has no authority over the score.

For `artifacts`, an unreadable or deleted Run makes the listing `unavailable`. The reason identifies
the affected phase and Run. Readable listings from other phases remain in `runs`.

Delivered content uses the same reasoning policy, redaction and secret scan as
[trajectory export](trajectory-export.md). Reference answers, hidden tests and credentials are not
part of any kind. Review items and details are whatever the adapter publishes on the trial page.
Artifact listings give names and sizes only. Files of the verify Run are verifier output and may
contain test details: do not pass them to a candidate unless the benchmark allows it.

## From the CLI

```sh
orbit evidence query <job> --outcome fail --include agent_trajectory --json
orbit evidence query <job> --report 2 --tasks-file tasks.txt --include verification --include usage
orbit evidence query --input query.json --json      # or --input - for stdin
```

For `--tasks-file`, use a regular UTF-8 file with one task ID per line. To stream a query,
pass the complete JSON query to `--input -`.

When querying by Job ID, add the options shown after `Next page` to your original command.
If you started with the latest report, the first page includes `--report` to pin that revision.
Keep the filters and `--report` on later pages. Replace only the `--cursor` value.

With `--input`, set `reportRevision` in the input JSON and keep the same Job and filters.
Only `--cursor` and `--limit` can override query fields. Both forms support `--json` output,
which returns the revision in `reportRevision` and the next cursor in `nextCursor`.
The HTTP interface is
`POST /api/v1/evidence/query` with the same JSON body.

## From Python

`EvaluationClient.wait` and `evaluate` return an `EvaluationResult`, which is still the
`orbit.evaluation-result/1` dictionary. `client.result(job_id, report_revision=None)` opens the
current or a named revision, including jobs with invalid samples. Its `trials` describe that
revision's adopted attempts (verdict, verifier, cleanup), so `result.scores`,
`evaluation_samples(result)` and exports agree even after a later rescore.

```python
result = client.evaluate(body)
for row in result.scores:
    print(row["task"], row["outcome"], row["verdict"])
for item in result.trajectories(outcome="fail", source="agent", format="chat-jsonl"):
    print(item["task"], item["status"], item["trajectory"])
result.trajectories(tasks=["task-7"], source="environment")
result.evidence(tasks=["task-7"], include=["artifacts", "verification", "usage"])
result.export("/data/exports/fails", outcome="fail", format="atif")
old = client.result("job-id", report_revision=2)
```

`result.samples()` requests 1,000 rows per page by default. Use `page_size` for smaller batches.
With `content=True` the daemon caps each page at 100 samples.
The SDK checks the selection counts, report positions and continuation before yielding each page.
Gaps between positions are normal for filtered samples. If a page repeats or a response ends early,
the iterator raises `EvaluationError`. Wait for iteration to finish before treating the selection
as complete.

`trajectories(..., strict=True)` raises instead of yielding an undeliverable sample. `export`
writes a [trajectory export](trajectory-export.md) package on the daemon host for that revision.
For `export(tasks=...)`, pass one ID per string without surrounding whitespace. To select a
partition, use `tasks=Path("gate.txt").read_text(encoding="utf-8-sig").splitlines()` with
`from pathlib import Path`.

## Export

`orbit trajectory export --job <job> --report <revision> --include scores --include verification`
(SDK `result.export(output, include=[...])`) writes `samples.jsonl`: the rows this query returns for
the same selection, one per sample in report order, with environment traces inline. Scores-only
exports do not need Agent trajectories. Add `agent_trajectory` (the default) for ATIF files or Chat
JSONL; then every selected sample's trajectory must be deliverable, or the export fails.
