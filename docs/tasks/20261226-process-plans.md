# Retain managed process plans with their Runs
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep private instructions for pulls, preparation and Agent installs out of unrelated directories.
Allow registration to resume when the original data disk returns.

## Changes

- Allocate a private plan with the Run ID. Include it in the internal process command, outside
  the container mount. Roll it back on failed acceptance and remove it with the Run.
- Keep the existing plan format and read old pull and preparation files from their original directory.
- Store the resolved path in new process commands. Accept a historical spelling only when its
  directory resolves to the current checked directory.
- Check storage before creating download and preparation directories. Verify it again after
  asynchronous validation. Leave registration pending if its storage is temporarily unavailable.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Alias recovery | working tree | passed | A manual Run kept its plan after a daemon restart on the physical data path. A redirected legacy path was rejected. |
| Managed process plans | 7e879065 + changes | passed | 119 tests, including a local process with a fixture Hub, legacy reads, private modes, ID collisions, rollback, reopen and deletion. Agent install submission used disabled dispatch. |
| Module boundaries | first change | failed | The library reached into resources. Moved the shared storage check into RunService. |
| Submission and registration | 7e879065 + changes | passed | Module checks and 102 tests. Simulated a data directory replacement and a loss during adapter validation. A retry registered the original results exactly once. |

## Next / open issues

No live Hub downloads or public npm installations were needed. Historical plan files stay in place.
