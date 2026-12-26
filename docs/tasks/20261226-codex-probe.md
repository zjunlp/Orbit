# Keep Codex version checks out of the user login directory
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Opening the workbench and inspecting host tools should leave the user's login files alone.

## Changes
Isolate Codex version commands, including installed-release checks. Bound probe output and duration. Wait for active probes on shutdown even after cache invalidation. Treat empty Codex and Claude Code versions as unavailable.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Native CLI and Chromium | working tree | passed | A cold visit previously left Codex helper links behind. After the fix, five pages and nine read-only commands left the isolated home and project clean. No login or model call. |
| Managed CLI | working tree | passed | An offline npm double installed a real binary. Verification, reuse and pinning passed. |
| Abnormal exits | working tree | passed | A sleeping fixture ignored termination and previously looked available after 23 seconds. The fixed probe timed out after 15 seconds. Normal shutdown during a five-second probe left no files. Empty and oversized replies were rejected. |

## Next / open issues
An uncatchable termination of the daemon can interrupt cleanup. Login and execution paths are unchanged.
