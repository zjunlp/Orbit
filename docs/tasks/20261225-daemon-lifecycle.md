# Local daemon discovery, shutdown and state directories
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep restart and backup operations local to one [Orbit home](../guides/local-data.md).

## Changes

- Verify local endpoint, lock owner, PID and home identity. Surface early child exits and
  wait for the original daemon to release its lock before reporting a successful stop.
- Send selected startup hints to the launching CLI over a temporary IPC channel.
  Keep other exceptions and log contents private. Disconnect when startup finishes.
- Keep help, version and stop available with broken startup settings. Validate ports and
  reserved locations before initialization. Only the winning daemon creates the data root.
- Leave unrelated names and hard-linked files untouched during permission repair. Reject
  linked SQLite files and migration backup folders before writing through them.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Focused daemon, storage and submission tests | 7e879065 + changes | passed | 161 tests. Includes real local process and HTTP checks, explicit adapter and worker fixtures. |
| CLI auto-start and error reporting | 7e879065 + changes | passed | Three tests with temporary homes. Five clients share a loopback daemon with a fixture probe. Private causes, stale logs and malformed hints stay out of the CLI. |

## Next / open issues

Earlier endpoints lack a home identity. Stop the original daemon before copying any home.
