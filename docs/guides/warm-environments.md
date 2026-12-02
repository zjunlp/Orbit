# Reusable Docker development environments

A warm environment is one ordinary Run that keeps its Docker container and resource lease alive
between development commands. Use it for RSI iterations or serial candidate commands when repeated
Docker startup is expensive. The daemon remains the only state writer; scheduling, cancellation,
restart recovery, collection and final cleanup use the existing Run lifecycle.

## Web

Open **Evolution → Environments**, choose **New environment**, and provide an image, an optional Git
project snapshot, an initial command and resource limits. An existing Agent authentication profile
uses Orbit's normal harness setup, installed once when the environment starts.

After selecting **Create environment**, hiding the form or switching views does not cancel that
creation. When it finishes, Orbit opens it automatically only if the original form and environment
selection are still current. Otherwise, the **Environment created** notice links to the new Run
without changing your selected workflow or a newly opened form. The notice stays within the current
Evolution page; after leaving or refreshing, find the environment in the existing environment or
Run list. No creation is automatically retried.

Choose the environment to submit the next command, label a candidate, inspect individual logs and
outputs, cancel one command, close after the current command, or stop the whole environment. Forms
retain drafts in this browser tab when navigating away. The page displays the container ID, measured
Docker startup duration, number of subsequent commands started in that same container, and active
resource reservation. Run details [**Reuse setup**](run-setup-reuse.md) preserves the complete configuration, including
warm limits, pass-through variable names, pinned GPUs and the folder for a new environment.
Check the saved setup first, then choose the launch command when ready. The reused-start count is not a measured estimate of total time saved.
Search the loaded environments by name, image or Run ID, and use **Load earlier environments**
to expand the history. Warm environments are filtered before pagination, so ordinary evaluation
Runs do not hide them. Switching Evolution tabs retains the selected environment. Resource requests,
active reservations and released leases are displayed separately from execution and cleanup. A
temporary status error retains the command draft and last known details; retry the status before
submitting another command or capturing a candidate.

## Record findings

Open the environment’s **Run details → Overview → Notes** to record observations, or use
`orbit note RUN_ID "your note"`. Notes and folder moves remain intact when execution finishes,
cleanup collects evidence or a saved trajectory is read again. This also applies to ordinary Runs.

While **Saving…** is shown, you can continue typing; the page preserves those newer edits and
asks you to save them separately after the first request finishes. A failed save keeps the draft
with an inline error for retry. ⌘/Ctrl+Enter saves, and Escape cancels editing when no save is pending.
Unsaved Notes drafts are local to the open editor and do not survive navigation or reload.

## Edit a previous command

In **Next iteration or candidate**, open **Use a previous command** and choose a completed,
failed or cancelled step. **Load into editor** copies its command, label, timeout and workspace
reset choice. Web shell commands reopen as editable script text; other argument arrays are
quoted for the shell, including empty arguments and literal braces. Short CLI timeouts are
preserved, with any positive value up to 60 minutes accepted by the editor.

Loading creates a fresh request identity without executing anything. Review the command and
settings, then choose **Run command in this container**. While a submission is pending, loading
and restoration are disabled. Retrying a failed response keeps that same request identity.

**Restore previous draft** restores the fields and request identity from immediately before the
last load. The editor retains one prior draft until the new request is accepted. Both drafts are
scoped to this environment and survive navigation or refresh in the same browser tab when storage
is available; without storage, restoration remains available on the current page. Loading another
history entry replaces this one-level backup. The backup is local to the browser and is not sent
to the daemon.

## Recover an interrupted creation

Web assigns a request UUID before creating the environment. Keep the recovery link if its response
is interrupted. **Check result** queries that exact request; refreshing the page only checks and
never creates a Run automatically. **Retry same request** sends the frozen original input and
folder, even if the form has since changed. Finding a Run offers **Open environment** without
switching your current selection automatically.
Once the matching Run is selected and its receipt is confirmed, the recovery card becomes a compact
**Creation confirmed** row. Expand **Request details** to inspect the original inputs or copy its
recovery link. Missing or unverified results remain expanded.

The original request is saved in this browser tab when storage is available. If saving fails, it
can still be retried from memory on the current page; after refresh, a missing body permits lookup
only. Once any Run ID has been observed, the recovery page does not resubmit it, including if that
Run later disappears or its receipt cannot be verified. A missing lookup result does not prove the
original request never reached the daemon. **Review setup for a separate request** deliberately
opens another creation; check an uncertain earlier result before doing so.

CLI creation also accepts `--request-id REQUEST_UUID`. Generate one UUID first, keep the exact
command and query an uncertain result with:

```bash
orbit submission REQUEST_UUID --json
```

Matching repeated or concurrent requests return the original retained Run, including after daemon
restart. Reusing the UUID with different input or original folder is a conflict; explicit defaults,
omitted fields and array order remain part of the input. Later moving a Run to another folder does
not change its submission identity. If the original inputs are unavailable, use lookup instead of
reconstructing them from the current form or normalized Run specification. Deleting the Run ends
this retention guarantee.

The same optional flag is supported by a single `orbit run`. It is incompatible with `--check` or
`--smoke`, and is not a sweep or checkpoint-resume identity. The daemon still validates new requests;
an already accepted matching request is recovered before checking changed source files or resources.

HTTP clients use `{ "requestId": "REQUEST_UUID", "spec": { ... } }` on the existing `POST /runs`
and `GET /runs/submissions/:requestId`, which returns `{ run }` or `{ run: null }` without caching.
The original folder remains the `folder` query parameter. Requests without an identity retain the
ordinary flat Run specification. Keyed clients never fall back to that format: older daemons reject
the envelope instead of silently ignoring its identity. Creation UUIDs are distinct from command
request IDs scoped to an existing warm Run.

## CLI

```bash
create_request=$(node -p 'crypto.randomUUID()')
orbit warm create --request-id "$create_request" --image python:3.12-slim --no-project \
  --cpus 2 --mem 4 --timeout 120 --idle-timeout 10 --initial-timeout 5 --wait \
  -- sh -c 'echo ready'

orbit warm step RUN_ID --name candidate-a --request-id candidate-a \
  --timeout 10 --wait -- sh -c 'echo first > candidate.txt'

orbit warm step RUN_ID --name candidate-b --request-id candidate-b \
  --reset-workspace --timeout 10 --wait -- sh -c 'test ! -f candidate.txt'

orbit ps --warm
orbit ps --warm -a
orbit warm show RUN_ID --json
orbit warm logs RUN_ID candidate-b
orbit warm cancel-step RUN_ID candidate-b
orbit warm close RUN_ID
```

The environment has three separate limits:

- `--timeout`: total environment lifetime, including idle time; default 120 minutes, maximum 1440.
- `--idle-timeout`: close after idle time; default 10 minutes, maximum 60.
- `--initial-timeout` and `warm step --timeout`: per-command timeout; default 10 minutes, maximum 60.

`warm create --wait` waits for the initial command, and `warm step --wait` waits for that command;
both keep the environment available afterward.

`--max-steps` caps the total commands including the initial command (default 64, maximum 256).
A command failure or per-command timeout is recorded on that step; it normally leaves the environment
available for another command. Failed workspace reset or unconfirmed process cleanup closes the
container. `warm close` lets the current command finish. `orbit cancel RUN_ID` stops the environment.
The lease stays active until Docker cleanup is confirmed, including while the environment is idle.

## Inspect long command logs

**Show step log** opens the latest output, so an error at the end of a long command is directly
accessible. **Beginning**, **Previous**, **Next** and **Latest** select bounded windows. The displayed
byte range refers to the original log; redacted text can have a different length. A partial window
is not the complete log.

Latest output follows a running command. Scroll upward to pause while reading, then choose
**Latest** to resume. Paging changes only the log's internal scroll position. **Retry log** retries
a failed read without submitting the command again.

```sh
orbit warm logs RUN_ID candidate-b --tail 65536
orbit warm logs RUN_ID candidate-b --offset 0 --limit 65536 --json
orbit warm logs RUN_ID candidate-b --offset NEXT_BYTE --limit 65536 --json
```

`--tail` is a starting distance from the end and cannot be combined with `--offset`. A negative
offset also reads from the end. Each window is at most 1 MiB; the default is the first 64 KiB.
Use the returned `next` byte offset when paging, rather than the displayed text length. UTF-8 and
known-secret boundaries are handled with the same window logic as ordinary Run logs. While a log
is still open, the reader can defer its final bytes until enough context is available.

The existing `GET /runs/:id/warm/steps/:requestId/log` accepts `offset` and `limit` and returns
`{text, truncated, offset, next, size, eof}` without caching. A confirmed step can reach EOF while
the warm container remains reusable. A lost step whose Run has not finished cleanup is not treated
as a confirmed end. Reads retain the existing safe output-file checks and do not expose raw log
artifacts as a substitute for redaction.

## Save a candidate for evaluation

Write the candidate method files beneath the command's own `$ORBIT_OUTPUT/bundle`. For example:

```bash
orbit warm step RUN_ID --request-id candidate-c --wait -- sh -c \
  'mkdir -p "$ORBIT_OUTPUT/bundle"; cp /workspace/instruction.md "$ORBIT_OUTPUT/bundle/"'
orbit warm export-bundle RUN_ID candidate-c --path bundle \
  --out /absolute/existing/parent/candidate-c --json
```

The output parent must already exist on the daemon host. The destination must be a new directory
outside Orbit's home and data directories; existing empty or nonempty directories are never replaced.
`--path` is relative to this step's output, not the workspace; use `.` only when the entire step output
is the intended method bundle. `--expect-digest SHA256` optionally requires the current method digest.

In Web, expand **Save candidate bundle** below a successful command, enter the source subdirectory
and destination, then save. **Open evaluation setup** carries the saved directory, digest and source
command into a new draft. Choose a benchmark, frozen task partition with its split manifest, and CLI
Agent configuration before starting. The bundle directory stays fixed. Native policy sample plans
and copied evaluation/lineage links cannot silently replace the candidate setup; choose a separate
setup when needed. Opening the link does not submit a job or make an admission decision.

The candidate's evaluation settings and task-file selection are restored within this browser tab.
If browser storage is unavailable, reselect the settings and frozen tasks after refresh; the link
still identifies the candidate, and submission does not fall back to all tasks. Switching benchmarks
clears the previous task selection. **Outputs** opens the command's directory directly, including
when the Run-wide artifact listing is truncated.

For CLI evaluation, use the returned `directory` as the method bundle and `bundleDigest` as the
expected SHA-256 (64 lowercase hexadecimal characters, without a prefix):

```bash
orbit bench run BENCHMARK \
  --method candidate=codex,auth=PROFILE,bundle=/absolute/existing/parent/candidate-c/bundle \
  --tasks-file /absolute/frozen-split/evolve.txt \
  --expect-bundle-digest candidate=SHA256
```

The daemon compares the digest before creating the job, then checks the recorded bundle again before
installation. A queued job fails if the bundle changes; it does not evaluate the changed contents
under the earlier revision. MCP tool additions are checked separately after the original candidate
is validated. Preserve the capture and use a new candidate directory for an intentional edit.

Capture requires settled commands and an idle environment, or a finished environment with confirmed
cleanup. It rejects uncertain execution, links, an empty bundle and changes detected while copying.
The result contains `bundle/` and `export.json`, with the method digest, source step and capture time.
Files are read-only and the copy is outside the warm container's writable outputs. Later commands can
change earlier step files, so save each candidate before continuing. This captures the bytes present
at capture time; it does not prove they are the original step-completion bytes. The host directory
owner can still change permissions and contents.

If a save is interrupted, use **Recover saved copy** with the same export directory. The copy may
have been published even if the response was lost. **Saved candidates** lists this Run's captures
across refreshes; **Check saved candidate** verifies the existing files before reopening evaluation
setup. **Recover by directory** also works when the history request failed or an older capture has
only a text event. Recovery remains available after the environment closes or later loses its
container. It does not copy files, execute commands or submit an evaluation.

```bash
orbit warm exports RUN_ID --limit 50 --json
orbit warm recover-bundle RUN_ID candidate-c \
  --out /absolute/existing/parent/candidate-c --json
# Require a particular recorded capture when its event sequence is known:
orbit warm recover-bundle RUN_ID candidate-c \
  --out /absolute/existing/parent/candidate-c --event-seq EVENT_SEQUENCE
```

Recovery checks the Run and successful command, receipt, canonical paths, file digest, file count
and bytes. It reports whether a structured capture event matched or only the on-disk receipt was
verified. Changed or missing files cannot reuse a previous successful check. A retry of the original
save never overwrites that directory. Saving and recovery are not evaluation or promotion decisions;
apply the relevant bundle policy and evaluate independently. For interrupted evaluation requests,
see [evaluation recovery](evaluation-recovery.md).

## State, isolation and evidence

Commands run serially in `/workspace`, sharing the same fixed image, network, mounts, Agent home and
resource limits. Each step gets its own `$ORBIT_OUTPUT`, `$ORBIT_METRICS` and log below
`output/warm/NNNN/`. Command-owned background processes are killed before another command starts;
this feature does not provide a persistent background service between steps.

By default, workspace files continue from the previous step. **Reset workspace** restores only
`/workspace` from the initial project snapshot (or an empty baseline when no project was supplied).
It does not reset installed packages, `/tmp`, model state outside the workspace, or the container's
entire filesystem. Use separate environments for parallel candidates or candidates requiring a fresh
container. Export reproducible candidate code, bundles or dependency changes before closing.

Requests have an idempotency key. Retry an uncertain API/CLI submission with the **same request ID and
same command** to retrieve the original step instead of executing it twice. The container owns a
serial execution claim and receipt; a daemon restart reattaches to the existing Run. A lost container
or missing completion receipt marks the step `lost`; Orbit does not automatically replay it.

This is a development workflow. Step receipts and files are task-produced evidence, not independent
trusted evaluation. Benchmark adapters cannot request warm execution, and formal benchmark scores
continue through independent solve/verify Runs.

A warm environment can start several separate Agent sessions. The current trajectory view exposes
the latest main session, so it does not establish total token usage across the environment. Warm
Run tokens remain unknown; an attached warm auxiliary Run keeps a benchmark-order budget incomplete.
Warm environments cannot be attached as formal isolated editor evidence.

## Supported scope

Local Docker only, with a private PID namespace. The image must include `/bin/sh`, `timeout`, `setsid`
and standard file utilities. Agent auth and read-only data mounts are supported. Services, after/hooks,
checkpoints, external writable mounts, custom entrypoints, live project mounts, remote placement and
mounts over `/proc`, `/sys`, `/dev`, `/workspace` or Orbit control paths are rejected.

Codex discovery skips host-only shell wrappers and searches subsequent PATH entries and supported
npm installations for the native binary. If automatic discovery cannot find a compatible installation,
point `ORBIT_CODEX_DIR` at the installed native Codex binary before starting the daemon. Explicit
script overrides are still accepted, but their interpreter and dependencies must exist in the image.
Discovery diagnostics are available through the normal Agent checks; no shell configuration changes
are required.

The container starts once; starting a new environment still incurs Docker startup. Changing its
image, resources, mount or network configuration requires a new environment. This feature does not
claim to accelerate every benchmark evaluation or to restore arbitrary simulator/VM state.
