# Protect Run evidence and batch deletion
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Read the intended local files, preserve unrelated data and report any unfinished cleanup.

## Changes

- Verify the record path and the opened file before reading logs, metrics and diffs. Bound a
  download to the original file size and stop the pipeline when the client disconnects.
- Reuse the checked read for notification excerpts and worker byte ranges. Preserve failure
  notifications when logs are unavailable. Only attach successfully opened files.
- Use original byte positions for redaction in both streamed downloads and pages. Mask overlaps,
  withhold unresolved suffixes of live logs and allow a page to advance by one whole character.
- Check all Run and Job directories before deleting records. Recheck their identities after
  asynchronous cleanup and report replacements as leftovers.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Record reads | working tree | passed | 50 tests on local files, streams, metrics and recovery. |
| HTTP, worker, cleanup and integration checks | working tree | passed | 397 checks across 16 suites, including directory swaps, rejected linked parents, log downloads and HEAD requests. Used real loopback HTTP and SQLite with execution doubles. |
| Real remote record transfer | working tree | passed | Two local daemons and two offline CPU containers. Verified a 65 MiB log over a primary restart, worker recovery, matching bytes, container removal and released leases. No cross-host SSH. |
| UTF-8 and overlapping synthetic values | before change | failed | Short pages could stop advancing, streamed characters could split and overlapping values could leave a suffix. |
| Redaction and byte windows | working tree | passed | 79 tests plus 3,200 deterministic streams over 20,565 chunks. Checked completed streams against whole input and live streams against the corresponding prefix. |

## Next / open issues

Directory checks guard against observed replacements. They do not lock the filesystem
against concurrent changes by other programs.
