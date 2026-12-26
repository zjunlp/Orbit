# Reject tutorial directory conflicts before creating temporary files
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep repeated tutorial setup attempts from changing the chosen parent or filling the daemon log.

## Changes
Check for existing paths including dangling links before staging. Keep the exclusive directory creation for races. Return actionable errors for unwritable parents and exhausted space or quota.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Filesystem tests | working tree | passed | Existing file, directory and link, read-only parent, preserved timestamps and modes, and two concurrent creators. |
| Source daemon | before fix | failed | Twelve repeated manifest conflicts wrote 344,064 temporary bytes. A read-only parent produced 500 responses with random paths. |
| Built daemon | working tree | passed | 36 requests across writable and read-only parents returned 400 with stable messages. Directory metadata, contents, kernel disk-write counters and log size were unchanged. |

## Next / open issues
An occupied path is never reused automatically. Review the tutorial files before continuing with registration.
