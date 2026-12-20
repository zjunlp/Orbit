# Pinned uv cache for Harbor verification
branch: fix/tb21-verifier-cache · status: completed · updated: 2026-12-18

## Goal
Let public shared verifiers start their pinned test runner after a package manager interruption.

## Changes
An optional registration setting stages a digest-checked archive at Harbor's verification hook.
The verifier searches the cache last. Task files, Agent tools, timeouts and scoring remain unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Full pnpm verify | local branch | passed | 2,033 passed, 59 skipped. |
| Harbor adapter | local branch | passed | 28 cases including configuration fixtures and official runtime checks. |
| Python regression tests | local branch | passed | 17 cases including fake environments. |
| Live Docker controls | local branch | passed | Two solver timeouts with interrupted package installs produced nonempty official reports. Empty and reference scores matched expectations. All four released their leases. |

## Next / open issues
The archive requires x86-64 Linux GNU, tar and an executable temporary directory. Other platforms are untested.
