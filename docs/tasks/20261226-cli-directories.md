# Resolve quoted home paths for CLI storage
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Prevent a quoted `~/` from leaving an unexpected directory in the user's project.

## Changes

- Resolve storage, preparation, registration and export paths from the CLI user's home.
  Preserve `./~/` as a literal directory and leave non-path values alone.
- Diagnose an unexpanded `~/` in `ORBIT_HOME` before selecting a database. Existing
  installations can use the absolute path to a literal directory. Saved paths are unchanged.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Quoted argument | before fix | failed | A CLI subprocess saved a new directory under the project for both `~/Orbit data` and `~//Orbit data`. |
| Storage and CLI | working tree | passed | 269 tests in 14 suites. Subprocesses used isolated homes, including a literal path. The plan checks used an explicit API double. |

## Next / open issues

Only the current user's home prefix expands. The CLI does not interpret shell expressions.
