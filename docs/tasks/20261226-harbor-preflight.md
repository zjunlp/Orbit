# Check the Harbor interpreter before evaluation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep a new user from registering an unusable Harbor setup or selecting a different
task when copying the Codex walkthrough.

## Changes

- In both READMEs and the handbook, check the official Trial import on the submitting
  daemon's host. Use the same interpreter for registration. Stop on an import error.
- Quote the paths and task ID. Keep model submission separate from the checks.
- Check the official interpreter file and execution permission when planning a new Job.
  Retain the virtual environment path, offline registration and accepted request retries.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Isolated source CLI | before fix | failed | Manual registration, coverage and a control-method submission check passed for a missing Python and one without Harbor. No Job or Run was created. |
| Shell examples | working tree | passed | Both failure cases stopped before registration. A temporary Trial import double and CLI doubles checked paths with spaces and a task ID containing brackets. |
| Chromium | working tree | passed | Checked the copied commands in the bilingual handbook with and without the clipboard API. Local files only. |
| Static checks | working tree | passed | Documentation links, Web types and focused Biome. |
| Planning and registration | working tree | passed | 217 tests across eight suites, three conditional skips. A marked interpreter and an explicit dispatch double checked that a repeated request returns the accepted Job after the interpreter moves. |
| Source CLI with local daemon | working tree | passed | Missing files, directories, non-executable files and broken links were refused. A working executable link passed without invocation. No Job, Run or data subdirectory appeared. |
| Official Trial and agent session | working tree | not_run | No Docker workloads, model access or external downloads. |

## Next / open issues

An import check does not validate task images, model access or the verifier.
