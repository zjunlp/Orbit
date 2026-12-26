# Show reusable download references and the wait before registration
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make a dataset pull easy to repeat and distinguish finished transfers from registered datasets.

## Changes
Use the catalog version or an explicit repository revision in the source label. Keep implicit branches and file URLs unqualified so copying the label preserves the destination. Share decimal file sizes between transfer logs and final output. Show that registration waits for cleanup.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Plan round trips | working tree | passed | 67 catalog versions and 32 direct inputs reproduced their exact resolved targets. An independent review compared 168 preview and worker cases and 111 CLI cases with simulated responses. |
| CLI and isolated daemon | working tree | passed | Reused a checksum-pinned local file with the installed Docker client. The same 5.1 kB appeared in the progress log and final output. The daemon registered the dataset after cleanup and released the lease. |
| Download and dataset tests | working tree | passed | 35 tests with local fixtures passed during development, including download, reuse and registration. |

## Next / open issues
An individual process can still wait for Docker to enumerate untagged snapshot images. This change leaves that check in place.
