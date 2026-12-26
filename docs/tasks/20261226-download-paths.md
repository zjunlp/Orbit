# Keep downloads in the directory chosen at submission
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep pulls and benchmark preparation out of private state and disposable trees. Prevent a queued
operation from writing to, or registering, a replacement disk.

## Changes

- Check requested and resolved paths before creating anything. Protect active and saved Run, Job
  and Agent trees, state files and bundle paths. Avoid creating a second data layout on restart.
- Reserve the canonical destination across both kinds of Run during admission and check existing
  active Runs and leases before writing a preparation marker. Independent destinations stay usable.
- Keep parent and destination identities in the existing private Run plan. Workers check them at
  startup and between steps. Pulls return the published directory identity, including when an
  empty target was replaced during normal publication. Registration can retry after restoration.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Temporary-directory reproductions | before fix | failed | Preparation wrote into state and Run trees. A queued pull followed a replacement parent. Both operations could claim the same directory or introduce a second layout. |
| Download path regressions | working tree | passed | 15 cases with temporary directories, SQLite, fake scheduling and Hub transfer. Includes aliases, external and legacy layouts, partial reuse, registration retry and old plans. |
| History and path tests | working tree | passed | 25 tests covering existing admission, recovery and path behavior. |
| Storage CLI | working tree | passed | 30 tests with isolated homes. Retried outside the sandbox after reproducing lost subprocess output with a standalone Node command. |
| Static checks | working tree | passed | Biome on affected files, Orbit TypeScript and workspace dependency boundaries. |
| External downloads and real mount changes | working tree | not_run | Replacements used renamed directories and symlinks. No external data or credentials were needed. |

## Next / open issues

Old plans remain readable without historical directory identities. The checks guard transitions
between operations. A running third-party downloader may keep its own files open.
