# Evaluation SDK installation from read-only CLI packages
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Install the SDK from the location returned by `orbit sdk-path` without modifying the CLI.

## Changes

- Use the same Hatchling backend as the Python launcher, including only SDK and plugin modules.
- Exercise read-only installation and module contents in the [package checks](../guides/releasing.md).
- Stop the SDK test client promptly when its local WebSocket server fails during startup.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SDK installation | 7e879065 + changes | passed | Real offline pip and uv, Python 3.11 and 3.13, read-only source and isolated imports. |
| WebSocket fixture startup | working tree | passed | A denied loopback bind surfaced the original error without waiting indefinitely. |
| Embodied SDK | working tree | passed | 210 tests passed on Python 3.11. The optional external RoboDojo source check was skipped. |

## Next / open issues

The launcher supports Python 3.10. The evaluation SDK requires Python 3.11 or newer.
