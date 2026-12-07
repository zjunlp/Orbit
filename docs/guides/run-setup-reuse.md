# Reuse a Run's setup

Open **Run details → Reuse setup** to copy the full saved configuration or download it as JSON.
This includes service containers, GPU model constraints and shared-memory reservations, hooks,
working directories and native process settings. The Run's ID, execution
state, outputs and submission receipt are not exported.

1. Keep **Check setup without starting** selected and copy the check command.
2. Run it in a POSIX shell with an Orbit CLI that supports `orbit submit`. It checks the current
   daemon's prerequisites without submitting a Run.
3. To start a new Run, select **Create a new Run**, copy that command and execute it once.
   Normal preflight, resource scheduling and cleanup still apply.

Opening the dialog, changing its action, copying or downloading never starts work. Its contents
stay fixed while open; reopen it to include a later folder change. The generated command preserves
the logical folder and uses quoted JSON input, so literal shell characters in the saved command
or environment values are preserved.

## Review or edit the JSON

Expand **Review configuration JSON**, or use **Download JSON**. Run the file command shown in the
dialog to check an edited file, then remove `--check` when ready to submit it. The logical folder
is a CLI option, not a field in the JSON. Add `--wait` to wait for execution and confirmed cleanup.

The preview is shortened for large configurations; Copy and Download retain the complete contents.
If clipboard access is unavailable, use the selectable preview or download the JSON. The CLI
accepts at most 1 MiB of JSON input; the dialog flags larger exports for editing before submission.

Paths, datasets and credential profiles are resolved by the destination daemon. Project snapshots
use the files currently at the saved project path; this is not restoration of the original code,
container, installed packages or outputs. Pass-through variables and
credential profiles are copied by name; ordinary stored environment values remain in the JSON.

For a benchmark solve or verify Run, **Copy evaluation setup** opens the existing benchmark draft
workflow. A Run submitted directly from this export is standalone execution and does not create a
new benchmark Job, update a trial result or establish evaluation validity. Benchmark-managed paths
may depend on the original Job's retained files.

Each execution of an unkeyed `orbit submit` command creates a new Run. If a response is interrupted,
check the Run list before repeating the command.

## Submit and inspect through the API

Scripts can submit the same RunSpec through `orbit submit run.json --check --json` and then
`orbit submit run.json --json`; `-` reads JSON from stdin. HTTP clients use the authenticated
API directly (prefix `/api/v1`):

| Request | Purpose |
| --- | --- |
| `POST /runs/check` with RunSpec JSON | Preflight |
| `POST /runs` with RunSpec JSON | Submit; retain the returned Run ID |
| `GET /runs/:id` | State, cleanup, lease and provenance |
| `GET /runs/:id/wait?timeout=30` | Bounded long poll; re-read until execution and cleanup finish |
| `GET /runs/:id/logs` | Logs |
| `POST /runs/:id/cancel` | Request cancellation |
| `GET /runs/:id/artifacts` | Output listing |
| `GET /runs/:id/files/<encoded-relative-path>` | Original artifact bytes |

Authenticate with the daemon's bearer token using the existing client connection mechanism.
For recoverable submission, use `POST /runs` with
`{ "requestId": "<uuid>", "spec": <RunSpec> }` or `orbit submit run.json --request-id UUID`.
Recover with `orbit submission UUID --json`; reuse an identity only with identical inputs
while its original Run is retained. A missing lookup does not prove that a request was never received.

`orbit artifacts RUN --json` lists output-relative paths. `orbit artifact RUN PATH` streams
the original bytes; add `--output FILE` to save to a new file without overwriting existing files.
Execution success, native evaluation validity and cleanup remain separate evidence.

Historical Warm settings remain in exported JSON for inspection. The dialog disables creation for
these records, and CLI/API reject their `warm` input. See the [upgrade guide](workflow-retirement.md).
