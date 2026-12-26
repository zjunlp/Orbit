# Publish complete trajectory media
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent interrupted writes from making a later trajectory rebuild accept truncated evidence.

## Changes
- Stage new media alongside the document in the existing private write directory.
  Publish each complete asset exclusively before replacing the document. Recheck
  the directories and retain any unrecognized replacement.
- Reuse existing media only after checking its type, ownership, link count, length
  and content digest in bounded reads. Keep earlier evidence on any mismatch.
- Name native file references by the bytes captured, as with imported ATIF. A
  changed image gets a new path. Text-only saves skip creation of the media directory.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| File size limit | Before fix | failed | Two fresh processes reported success with only 4 KiB of a 256 KiB fixture. Native images kept stale bytes after the source changed. |
| File size limits | Working tree | passed | Real child limits of 4 KiB for media and 512 bytes for JSON left no published file. Two subsequent rebuilds matched the source in each case. Used local ATIF input and a Run context double. |
| Six trajectory and evidence suites | Working tree | passed | 79 tests with temporary files, SQLite and explicit I/O failures and races. Includes links, replacement, concurrent publication, history and unsupported hard links. |
| Orbit types and focused Biome | Working tree | passed | No shared contract changes. |

## Next / open issues
An abrupt stop can leave private staging files. On filesystems without hard links,
exclusive copy can expose a partial file during interruption. Rebuilds reject corrupt
or linked evidence and leave it for inspection. Ordinary reads do not rescan media.
