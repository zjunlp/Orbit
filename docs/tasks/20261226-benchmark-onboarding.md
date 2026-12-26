# Keep benchmark imports on the selected path
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Read the same local definition during tutorial creation, review and registration.
Keep an empty Harbor checkout from replacing a working setup.

## Changes

- Resolve a literal `~/` against the CLI user's home for `bench add-file`, policy
  definitions, taxonomy files and calibration sample plans. Preserve values inside
  those files and the existing behavior for relative and absolute paths.
- Reject empty Harbor task listings before a registration or definition check can
  succeed. Explain the `task.toml` layout and `tasks/` preference. Existing records
  remain readable, and discovered tasks retain their unsupported reasons.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CLI and daemon | before fix | failed | A project-local `~/` directory redirected a check to another definition. An empty Harbor checkout replaced a working registration and reported 0/0 coverage. |
| Local CLI and daemon | working tree | passed | Generated, inspected, checked and registered both templates under a temporary home with a conflicting project file. An empty Harbor import left the registry byte-for-byte intact. After adding a synthetic task, the same command succeeded with 1/1 coverage. No Runs or Python bytecode caches were created. |
| Four focused suites | working tree | passed | 57 tests for registration, inspection, scaffolding and policy calibration. Real Harbor discovery with synthetic task files. Explicit adapter, policy and Run doubles where appropriate. |
| Static checks | working tree | passed | Orbit TypeScript, Biome on edited files, dependency boundaries and diff checks. |
| Harbor Trial, model and Docker execution | working tree | not_run | This check covered local discovery and registration only. |

## Next / open issues

Task discovery alone cannot validate the interpreter, images or grading environment.
