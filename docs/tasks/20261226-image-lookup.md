# Distinguish missing Docker images from failed inspections
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid a pull or rebuild after Docker returns a timeout or an unreadable reply.

## Changes
Require a confirmed missing image before selecting the missing-image path. Keep preflight local to eligible nodes and surface failed lookups when resuming a checkpoint.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Image and submission tests | working tree | passed | 216 tests across nine suites. Docker failure modes used explicit command doubles. |
| CPU Docker | working tree | passed | Local and two-daemon Runs launched from a cached image. |

## Next / open issues
The checks used no external registry or GPU.
