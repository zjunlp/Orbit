# Recover from interrupted first writes
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Let startup and configuration retry after a short write without leaving a broken
`sampling.json` or accumulating incomplete process lock records.

## Changes

- Stage each record in an exclusively created private file. Close it before publishing
  with a hard link. Check the candidate's device and inode before publication and cleanup.
- Keep stale-lock recovery and owner checks. If another writer installs the sampling
  file first, validate and use that file. Preserve existing settings, including partial
  configurations that inherit defaults, and leave malformed files untouched.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Per-process 24-byte file limit | before fix | failed | Three failed configuration commands left three partial locks. The truncated sampling file blocked subsequent startup. |
| Same limit in an isolated home | working tree | passed | Three CLI failures and a failed sampling initialization left no candidates or truncated settings. After lifting the limit, configuration succeeded and eight concurrent initializers shared one mode-0600 file. |
| First write, lock, sampling and private state suites | working tree | passed | 31 tests, including injected partial writes and publication races on temporary files, plus six real processes reclaiming a stale lock. |
| Local CLI and daemon | working tree | passed | First start, one manual submission and shutdown over loopback in an isolated home. External tools were absent from PATH and the Run never executed. |
| Static checks | working tree | passed | Orbit TypeScript, Biome on edited code, dependency boundaries and diff checks. |
| Power loss and physical disk exhaustion | working tree | not_run | The write limit and injected errors exercised recoverable failure paths. |

## Next / open issues

Abrupt termination can leave an unpublished candidate. Startup does not sweep unknown
files or attempt to repair pre-existing invalid JSON.
