# Roll back unaccepted solve inputs
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep repeated storage failures from accumulating a full candidate or generated MCP
bundle per retry while retaining the inputs of every accepted solve.

## Changes
- Reuse the directory reservation and rollback logic from Run creation. Hold each
  new directory open until the transaction outcome is known, including batch solves.
- Keep generated inputs only after the Trial links and Run commit. Original sources,
  adapter files and existing user bundles remain outside this rollback.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Candidate retries | before fix | failed | Four SQLite failures and one successful call left five copies in a temporary Trial with an adapter and submission double. |
| Admission and recovery | working tree | passed | 293 tests across 14 files. A real RunService and SQLite with a synthetic adapter left no extra copies after three failed inserts. A failing listener retained the committed input. Includes MCP bundle, batch and replacement tests. |
| Offline CPU Docker | first check | failed | The initial assertion checked cleanup as soon as a valid score arrived, while cleanup was still pending. |
| Offline CPU Docker | working tree | passed | Private daemon, two or more SQLite refusals, local fixture adapter, one container solve and one independent verifier. Waited separately for scoring and cleanup. Both leases released, staging removed, source preserved. |

## Next / open issues
Abrupt daemon termination can interrupt rollback. Existing files from earlier attempts
are left for the normal Trial cleanup. No inference or GPU workload was run.
