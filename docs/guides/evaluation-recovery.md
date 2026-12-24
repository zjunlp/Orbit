# Recover an interrupted evaluation request

An evaluation can be created even if its submission response is lost. Orbit supports an optional
request UUID so an unchanged retry returns the original retained Job instead of creating another
matrix of trials.

## Web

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

## CLI and API

Generate one UUID before submission and keep it with the command. For example, replace `REQUEST_UUID`
with the result of `node -p 'crypto.randomUUID()'`:

```bash
orbit bench run BENCHMARK --method empty --tasks-file /absolute/tasks.txt \
  --request-id REQUEST_UUID --name smoke
orbit bench submission REQUEST_UUID --json
```

For an uncertain submission, repeat the original command with the same UUID and unchanged inputs.
Change the UUID when intentionally creating another evaluation. A reused UUID with different inputs
returns a conflict. Object key order does not matter; array order, task-file text, folder and guards
do. Explicit defaults and omitted fields count as different input. Use lookup if those original
inputs are no longer available. An empty or malformed UUID is rejected.

HTTP clients pass `requestId` with `POST /bench/jobs` and use authenticated
`GET /bench/submissions/:requestId`, which returns `{ job }` or `{ job: null }` with caching disabled.
Concurrent matching submissions share one result. After a daemon restart, an accepted matching request
returns the retained Job even if its source bundle or benchmark registration has since changed;
it does not run admission again or create new trials.

The identity is stored on the existing Job. Explicit deletion, or consolidation that removes that
Job, ends this guarantee. Requests without an ID retain the ordinary behavior of creating separate
Jobs. This feature does not automatically resume, rerun or repair failed trials.

If `bench submit --wait --json` loses access to an accepted evaluation or detects a cleanup
failure, it exits with an error. The JSON carries `error.kind = "wait_failed"`, `error.jobId`
and the request UUID in `error.requestId` when available. Use `orbit bench wait JOB_ID --json`
to check the existing evaluation. This command also reports `wait_failed` on lookup or cleanup
errors. Check cleanup failures before reusing the resources.

For an interrupted `bench rerun`, use the printed [batch recovery token](experiment-config.md#resume-an-interrupted-batch).

## Benchmark calibration

**Benchmarks → Local setups → Calibrate** uses the same saved-request recovery controls.
Refreshing an interrupted calibration looks up its request; **Retry same request** sends the
original control settings or policy sample plan. A successful submission opens its evaluation.
The stored body is optional browser state: if unavailable after refresh, use lookup rather than
reconstructing the request from the current form.

```bash
orbit bench calibrate BENCHMARK --sample 1 --request-id REQUEST_UUID
orbit bench submission REQUEST_UUID --json
```

The calibration CLI generates a UUID when `--request-id` is omitted and includes it in progress
messages and submission errors. Keep the original flags and policy sample-plan contents when
retrying. `POST /bench/calibrations` accepts the same optional field for ordinary and policy checks.
Unlike raw evaluation submissions, calibration defaults are normalized before computing identity,
so omitted defaults and their explicit equivalents match. Different control settings conflict.
An accepted request returns the retained Job and its chosen tasks even after the registration changes.
This does not repeat finished controls or rescore; an intentional new calibration uses a new ID.
