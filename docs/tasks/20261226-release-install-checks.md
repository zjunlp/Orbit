# Verify npm, pip and uv from the same source snapshot
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Check that an upgrade retains user data and a read-only installation can serve separate SDK environments.

## Changes
Rebuild both distributions from fixed inputs and check all files again after the smoke tests. Retain the byte checks against the bundled SDK.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Changing checkout | initial build | failed | Python source changed between the wheel build and uv verification. The source comparison caught the mismatch. |
| Fixed inputs | working tree | passed | 2,234 files retained their hashes. npm, npx, wheel and sdist checks passed. pip and uv both used the packaged Node runtime. No uploads. |
| CPU Docker and upgrade | working tree | passed | The CLI ran the tutorial and verified evidence. Upgrade from v0.3.0 rejected a different disk and preserved the database backup and output. |
| Cross-installer restore | fixed package snapshot | passed | Restored a stopped disposable history across npm, pip and npm with relative links. A committed WAL-only note, Run and Job IDs, Unicode artifacts and export bytes survived. The fixture deliberately hid Docker. |
| First launch | fixed package snapshot | passed | Offline reads created no state. The initial idle daemon created only the home and data directories. Repeated status reads and two Chromium visits produced no further state writes during observation. |
| SDK and local daemon | working tree | passed | Two environments read 1,003 synthetic Trials across two reports. Pagination, shared files, request size limits and Unicode export paths passed. The read-only installation was unchanged. |

## Next / open issues
The synthetic report fixture contains no execution timings. The tutorial used local CPUs.
