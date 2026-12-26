# Find Orbit from an unactivated Python virtual environment
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Use the installed CLI from a Python interpreter launched directly in its virtual environment.

## Changes
Prefer an explicit command or path, then PATH, then the current virtual environment's bin directory. Preserve the usual command error if no CLI exists.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SDK tests | working tree | passed | 91 tests, plus eight CLI selection scenarios with a local wheel. |
| Evidence reads | working tree | passed | Local CLI and read-only HTTP service backed by SQLite. |

## Next / open issues
The fallback targets Python virtual environments with a bin directory.
