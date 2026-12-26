# Verify dataset file provenance and resumable writes
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep interrupted transfers usable without assigning unrelated bytes to a source.

## Changes

- Resolve aliases when comparing registrations. Reuse an unpinned direct file only for
  its registered URL and path. Include the observed SHA-256 in the existing result and
  dataset record. Recheck files across queueing, verification and registration.
- Separate unpinned resume files by URL. Keep pinned partial names compatible.
- Give curl an open file descriptor and confirm the file and directory before accepting
  the result. Keep interrupted bytes on network and disk errors. Refuse incomplete Hub
  metadata before fetching the files.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Existing file conflict and alias | before fix | failed | Three cases accepted unrelated files or refused an alias of the registered directory. |
| Transfers and registration | working tree | passed | 125 tests in five suites. Real curl, loopback HTTP, temporary SQLite and local Git fixtures. Covered byte ranges, interrupted replies, empty failed downloads, rename conflicts and unavailable verification. No public download. |
| Orbit types and Biome | working tree | passed | Checked the shared HTTP helper, worker plans and CLI integration. |

## Next / open issues

The Linux worker needs procfs to pass an open file to curl. An observed digest identifies
the downloaded bytes. An upstream checksum still needs to come from a trusted publisher.
