# Validate benchmark resource files before task discovery
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Diagnose local resource configuration errors without hanging the daemon or running
an adapter unnecessarily. Keep earlier registrations usable after a failed replacement.

## Changes

- Open resource files in nonblocking mode and check the open descriptor before
  reading. Links to regular files remain supported. JSON syntax errors omit input
  excerpts and schema errors still identify the affected fields.
- Validate the document before invoking the adapter. Recheck file identity and
  timestamps when discovery finishes, reread changed files and check task IDs
  against the resulting listing.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Single-task Harbor fixture | before fix | failed | A named pipe blocked both re-registration and a fresh process reading a saved setup beyond a three-second timeout. Malformed JSON triggered discovery and exposed fixture text in the diagnostic. |
| Isolated registration and restart | working tree | passed | In-process Harbor discovery and a synthetic executable Node adapter. Invalid inputs ran no adapter during registration. The saved task list reported the pipe as a resource error and recovered when the link pointed to a regular file. |
| Registration and resource tests | working tree | passed | 18 checks with temporary files and explicit task fixtures. Covered duplicate protection, retries, file replacement during discovery and a time-bounded pipe check. |
| Static checks | working tree | passed | Orbit TypeScript, focused Biome, dependency boundaries and diff checks. |
| External benchmarks and Agents | working tree | not_run | The checks used local fixtures without model execution, network access or Docker. |

## Next / open issues

Resource overrides remain editable after registration. A later invalid edit must
be fixed in the original file before submission.
