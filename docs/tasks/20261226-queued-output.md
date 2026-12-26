# Prepare output when a Run can start
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep queued Runs cheap to store and cancellable when Docker goes offline.

## Changes

- Keep the reserved root, log and inputs at acceptance. Prepare output directories and
  metrics after allocation succeeds, before leasing or sending work to a remote node.
  Reuse existing output from a checkpoint or a previous placement.
- Leave a Run queued if its output cannot be prepared. Keep scheduling other work.
- Verify the reserved directory at acceptance and before dispatch, including after a worker
  refusal. Require the original log path and preserve read-only checkpoint metrics.
- Skip executor cleanup only for recorded queue cancellations without launch evidence
  or a held lease. Keep the existing cleanup event, measurement and retry paths.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local daemon with 16 manual Runs | before changes | failed | 80 filesystem entries in Run trees. With the Docker socket disconnected after submission, all 16 cleanups failed. |
| Same loopback HTTP check | working tree | passed | 32 entries, 16 directories and 16 logs. Reads and cancellations created no extra entries. All 16 cleanups finished. Disk use for these directories fell from 192 KiB to 64 KiB on the test filesystem. |
| Process snapshot retry | working tree | passed | Nine cases with explicit Docker and launch doubles. Six leased processes shared a scan and released only after confirmation. Six queued processes required no scan. |
| Two local daemons and Docker | working tree | passed | Three CPU checks covered remote record synchronization, restart, evaluation and cleanup. |
| CPU Docker | working tree | passed | Nine submission, output permission and snapshot checks. Three more exercised checkpoint restore and installation deadlines using a fixture command. |
| Directory replacement and retained metrics | working tree | passed | Eight scheduler and checkpoint checks with launch doubles. Missing logs and redirected directories blocked placement. Read-only metrics survived restore and worker refusal preserved evidence on local reassignment. |
| Queue identity | working tree | passed | Replacing staging rolled back submission. A different directory with an empty log blocked dispatch, including after a worker refusal. Restoring the original resumed placement. Real SQLite, simulated launch and worker. |
| Manual queue | working tree | passed | A private daemon held and cancelled 128 Runs with Docker disconnected after submission. Each used one directory and one log. In Chromium a 320px log view linked to the exact Run before an offline selection and deletion check. |

## Next / open issues

Actual disk savings depend on filesystem allocation. Checkpoint restores and incoming worker
Runs can require their files before placement. Directory identities live for the daemon session.
After a restart, existing queued records rely on the bound data directory and log check.
