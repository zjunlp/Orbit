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
