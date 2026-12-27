# Recover an interrupted evaluation request

An evaluation can be created even if its submission response is lost. Orbit supports an optional
request UUID so an unchanged retry returns the original retained Job instead of creating another
matrix of trials.

## Web

Before submission, the workbench warns when leaving would discard unsaved evaluation
settings. Stay on the page to keep editing. The reminder does not save a copy of the form.
The browser controls whether it can show a warning on reload or tab close.

**Start evaluation** places a request ID in the URL before sending the request. If the connection
fails, keep that URL. **Check result** asks the daemon for this exact request. Refreshing the page
only checks; it never submits automatically. A found evaluation has an **Open evaluation** link.

**Retry same request** sends the original settings, task-file bytes, reviewed digests and folder.
It does not use later form edits. The request body is saved in this browser tab when storage is
available. If saving fails, the current page can still retry from memory; after refresh, only lookup
is available. The daemon remains responsible for admission and execution.

A missing result means no retained Job is currently found. The original request may still be in
progress. Check again before deliberately starting a different request. If an evaluation was already
confirmed and later disappears, the recovery page does not resubmit it. When the original body is
available, **Review original setup** opens its saved setup link without submitting; starting from
there deliberately creates a separate request, so check the unresolved result first.

**Request ID conflict** means the daemon has different inputs for this ID. The workbench
blocks retries and hides the unrelated evaluation, including after a refresh. If the original
setup is available, review it and start a fresh request only if you still need that evaluation.

## CLI and API

Generate one UUID before submission with `python3 -c 'import uuid; print(uuid.uuid4())'`.
Replace `REQUEST_UUID` with that value and save it with the command. The following example
submits a job.

```bash
orbit bench run BENCHMARK --method empty --tasks-file /absolute/tasks.txt \
  --request-id REQUEST_UUID --name smoke
```

If the response is lost, look up the original UUID first. A lookup creates no jobs.

```bash
orbit bench submission REQUEST_UUID --json
```

For an uncertain submission, repeat the original command with the same UUID and unchanged inputs.
Change the UUID when intentionally creating another evaluation. A reused UUID with different inputs
returns a conflict. Object key order does not matter; array order, task-file text, folder and guards
do. The daemon distinguishes explicit defaults from omitted fields.
Switching from `bench run` to `bench submit` can change the request
because `submit` fills in defaults before sending it. Use lookup if the original inputs are
no longer available. An empty or malformed UUID is rejected.

HTTP clients pass `requestId` with `POST /bench/jobs` or `POST /bench/calibrations`.
Both return HTTP 409 if the UUID already belongs to different inputs. For lookup, use authenticated
`GET /bench/submissions/:requestId`, which returns `{ job }` or `{ job: null }` with caching disabled.
Concurrent matching submissions share one result. After a daemon restart, an accepted matching request
returns the retained Job even if its source bundle or benchmark registration has since changed;
it does not run admission again or create new trials.

For a new evaluation, `POST /bench/jobs/check` and `POST /bench/jobs` reject unknown fields
at the top level and inside each method with HTTP 400. Use `tasks` to select a subset and
`agentVersion` to pin an Agent CLI. Omitting `tasks` still selects all supported tasks when
no task file or sample plan is supplied. Put adapter-specific settings in `options`.

The identity is stored on the existing Job. Explicit deletion, or consolidation that removes that
Job, ends this guarantee. Requests without an ID retain the ordinary behavior of creating separate
Jobs. This feature does not automatically resume, rerun or repair failed trials.

For a separate rescore, send filters in the JSON body of `POST /bench/jobs/:id/rescore`.
For example, `{"trials":["TRIAL_ID"]}` selects one trial. You can also filter by
`tasks` and `methods`. Omitting the body or sending `{}` requests all eligible trials.
Query parameters, malformed JSON and unrecognized keys return HTTP 400 before any scores change.

Add `--wait` to `orbit bench run` or `orbit bench submit` to wait for the evaluation and cleanup in
one command. If interrupted, resume with `orbit bench wait JOB_ID` using the printed Job ID.
After a successful wait, interactive terminals also show the official result when declared,
or the Orbit task mean for the primary metric. This summary goes to stderr and is omitted with `--json`.

With `--wait --json`, both submission commands exit with an error if they lose access to an
accepted evaluation or detect a cleanup failure. The JSON carries `error.kind = "wait_failed"`, `error.jobId`
and the request UUID in `error.requestId` when available. Use `orbit bench wait JOB_ID --json`
to check the existing evaluation. This command also reports `wait_failed` on lookup or cleanup
errors. Check cleanup failures before reusing the resources.

Waiting includes earlier attempts, verifier retries and rescoring Runs. A terminal Job
can still be waiting for cleanup or release of a lease. The CLI requests one status per
poll from a current daemon and returns the complete Job and Trials on success. On an
older daemon it may also read individual Runs. Waiting never creates a new evaluation.

For an interrupted `bench rerun`, use the printed [batch recovery token](experiment-config.md#resume-an-interrupted-batch).

## Benchmark calibration

**Benchmarks → Local setups → Calibrate** uses the same saved-request recovery controls.
Refreshing an interrupted calibration looks up its request; **Retry same request** sends the
original control settings or policy sample plan. A successful submission opens its evaluation.
The stored body is optional browser state: if unavailable after refresh, use lookup rather than
reconstructing the request from the current form.

Use a fresh UUID for each new calibration. To recover it, use the
[same lookup command](#cli-and-api) with the calibration UUID.

```bash
orbit bench calibrate BENCHMARK --sample 1 --request-id REQUEST_UUID
```

The calibration CLI generates a UUID when `--request-id` is omitted and includes it in progress
messages and submission errors. Keep the original flags and policy sample-plan contents when
retrying. `POST /bench/calibrations` accepts the same optional field for ordinary and policy checks.
Unlike raw evaluation submissions, calibration defaults are normalized before computing identity,
so omitted defaults and their explicit equivalents match. Different control settings conflict.
An accepted request returns the retained Job and its chosen tasks even after the registration changes.
This does not repeat finished controls or rescore; an intentional new calibration uses a new ID.
