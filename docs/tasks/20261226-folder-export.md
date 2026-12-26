# Complete and private folder exports
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Copy complete Run records for review without redirecting writes or publishing a partial Run.

## Changes

- Select Run and Job IDs with identical folder semantics. An empty filter includes every
  folder. Read one record at a time and skip records moved out of scope before their turn.
- Check the record root, wait for terminal state and completed cleanup, and keep existing
  digest checks for retained worker outputs. Generate a private `run.json` separately.
- Stage each copy inside the requested destination and rename after validation. Report
  failures in `skipped` and keep the original files intact. See [local data](../guides/local-data.md).

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Temporary directory fixtures | before fix | failed | A linked record redirected a write, an unsupported FIFO left a partial copy and a root export omitted a nested Job. |
| Store and remote output fixtures | working tree | passed | 34 checks with real files, SQLite, a FIFO and simulated worker execution. Checked private modes, links, partial failures and retained digests. |
| Daemon folder operation | working tree | passed | Moved an evaluation with its Runs and exported the subfolder over loopback HTTP. Used the benchmark suite's execution fixtures. |

## Next / open issues

This is a review copy. Individual Runs publish atomically. The full export is not a transactional
backup. Inspect the index and any private content before sharing.
