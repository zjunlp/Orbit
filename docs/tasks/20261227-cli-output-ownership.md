# Protect local downloads and experiment exports
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Avoid opening a daemon for invalid output paths and preserve a file supplied by the user during a long request.

## Changes
- Check artifact paths and local output names before connecting. Pin the parent directory and stage writes beside the destination. Publish new files exclusively after syncing and closing.
- Replace only an unchanged, single-link regular experiment file, preserving permission bits. Discard partial output on write failures, transport errors and ordinary terminal interrupts.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Replaced download tests | pre-fix fixture | failed | An interrupted stream removed the replacement. A completed one reported success for the wrong file. |
| Shared staging helper | initial refactor | failed | Closing the writer before a callback allowed immediate inode reuse. A private JSON test caught removal of a replacement. |
| Replacement after close | working tree | passed | Kept the inode open through callbacks and recorded size and change time before close. All 32 injected replacements survived immediate inode reuse. |
| Output file size limit | pre-fix fixture | failed | An interrupted export replaced the original configuration with a partial file. |
| Output file size limit and signals | working tree | passed | A 2 KiB process limit preserved the old export and left no partial file. SIGINT, SIGTERM and SIGHUP stopped a synthetic stream with the original signal status and no temporary file. |
| Interrupt during open | before | failed | SIGINT immediately after starting a write left an empty temporary file in all nine attempts. |
| Interrupt during open | working tree | passed | Nine immediate SIGINTs preserved the signal status and left no files. Injected open success and failure also passed. |
| Local files and CLI commands | working tree | passed | Streaming, early rejection, file replacements, links, unchanged permissions and retained bytes all passed. Requests use fixtures. |
| Large binary downloads | working tree | passed | Synthetic streams of 32, 64 and 256 MiB kept exact contents and private permissions with a 96 MiB JavaScript heap limit. |
| Built CLI and real CPU Docker | working tree | passed | An 8 MiB binary plus 256 bytes matched on stdout and disk, including after restart. Output kept mode 0600, and existing link targets were unchanged. |

## Next / open issues
The CLI checks file identity before publication without locking other writers. A forced kill or power loss can leave a temporary file.
