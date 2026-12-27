# Reject unknown resource fields in new Runs
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Prevent misspelled CPU, memory and GPU requests from scheduling a Run with default resources.

## Changes
- Use one submission schema for CLI plans, HTTP checks, admission and adapter output. Explain the allowed resource fields without echoing supplied values.
- Preserve defaults for omitted fields, historical Run reads, top-level HTTP metadata compatibility and previously accepted retries. Keep timeoutMin on the Run itself.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI, HTTP and adapter regressions | pre-fix fixture | failed | The plan applied defaults, the preflight passed and the adapter accepted a misspelled limit. |
| Run and evaluation submission tests | working tree | passed | All 199 tests passed with temporary SQLite, loopback HTTP, fixture admission or adapters, and no model calls. |
| Manual queue with a synthetic resource probe | working tree | passed | Four invalid specifications created no Runs. Two valid requests kept explicit and default limits after retry, with one queued Run per ID. No workload ran. |
| Real CPU Docker | working tree | passed | 19 checkpoint, command account, permission and ending phase checks passed. Agent installation and session inputs used test fixtures. |

## Next / open issues
Third-party adapters must remove extra fields from Run resources. Task override files retain their own metadata and timeout fields.
