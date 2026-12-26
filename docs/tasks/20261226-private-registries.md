# Preserve private local registrations
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep a malformed file from silently clearing registrations, exposing private fields or blocking the daemon.

## Changes

- Validate the file descriptor, owner, link count, format and entries for the seven daemon-owned JSON registries. Keep older unversioned lists readable.
- Invalidate Agent and benchmark caches on replacement and link or permission changes. Refuse updates when a registration file is unreadable.
- Keep diagnostics available when node or notification registrations are damaged. Pause affected connections and report each file in [doctor](../guides/local-data.md#if-a-registration-file-is-unreadable).

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Isolated reproduction | before fix | failed | A damaged Agent file was overwritten. Credential parse errors echoed fixture text. A symlink was followed and a pipe stalled a child process. |
| Isolated reproduction | working tree | passed | Repeated all four checks with temporary files, a named pipe and a time-limited Node process. |
| Registry and compatibility tests | working tree | passed | 227 checks including legacy SSH entries, credentials, policies, benchmarks, links, timestamps, large registries and invalid formats. |
| Daemon and diagnostics | working tree | passed | 90 checks including a real loopback daemon with SQLite and seven damaged files. Verified safe responses, preserved inputs and recovery after repair. Tool replies and resources were fixtures. |

## Next / open issues

External accounts, webhook delivery and SSH hosts were not used in these recovery checks.
