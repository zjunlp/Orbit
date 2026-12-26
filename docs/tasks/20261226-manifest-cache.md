# Recoverable manifest task listings
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a broken temporary cache from blocking a benchmark's task listing.

## Changes
- Keep the per-user temporary directory and JSON array format. Only trust a private directory and regular, private files owned by the current user.
- Resolve mutable tags to local image IDs for both cache lookup and execution. Skip the cache if inspection fails. A full image ID or digest can still hit the cache offline.
- Use unique container names and check the Orbit label and container ID before removing a listing interrupted by a timeout, signal or output limit.
- Run the existing listing command on a cache miss, invalid JSON, invalid task data or inaccessible storage. Validate both sources against the same protocol, including unique task IDs. A failed listing still reports its own error.
- Publish validated results by atomic rename. Recheck the destination after listing and skip publication if it changed. A write failure leaves the listing usable.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reproduction | before fix | failed | A truncated cache caused three consecutive parse failures without retrying the listing command. |
| Manifest and cache suites | working tree | passed | 33 checks. Real temporary files with a Docker command double and an injected rename failure. Covered moving tags, cleanup, repair, duplicate IDs, links, concurrent replacement and retry. |
| Focused Biome and Orbit typecheck | working tree | passed | Checked the adapter and cache tests. |
| Real Docker | working tree | passed | Two network-disabled CPU listings with a cached image ID. Truncated the first cache file, verified the repaired JSON and loaded the next listing with Docker absent from PATH. |
| Local retagging | working tree | passed | Switched a single local tag between two labelled CPU fixture images and back. Verified three listings, two cache files and removal of the isolated Docker resources. |

## Next / open issues
The tag check queries the local Docker engine only. Pin a digest to keep listing and subsequent execution reproducible across machines.
