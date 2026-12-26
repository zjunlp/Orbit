# Reuse Docker builds by content and launch by image ID
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid stale builds after equal-size edits, repeated builds of identical snapshots and
changes in the selected image while a Run waits for its services.

## Changes
- Check the recipe, context entries, modes, bytes, link targets and host networking.
  Let Docker handle ignores, Git roots, unsupported entries and reviews exceeding
  50,000 entries or 512 MiB. Only accept a hit with a matching Orbit build label.
- Recheck reviewed inputs before tagging the exact output from the private Docker ID
  file. Main containers and services use the resolved ID with automatic pulls disabled.
- Preserve input digest order while checking up to eight siblings at once. File hashing
  shares up to sixteen open descriptors across concurrent callers.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Launch and input suites | working tree | passed | 257 tests, including explicit Docker doubles for lookup, retagging, malformed IDs, failure and cancellation. |
| CPU Docker and local daemon | working tree | passed | Eight isolated Runs. Switched a test tag during service preparation and checked the original bytes and ID. Checked cache hits, same-size edits, mode changes, ignored files and lease release. Removed six labeled images. |
| Opt-in Docker regression | working tree | passed | Four tests. Increased only the image cleanup hook limit after a 10 s timeout. Checked for remaining labeled images. |
| Synthetic file review | working tree | passed | Three copies of 4,000 small files. Median initial check fell from 1,099 to 375 ms and repeat from 224 to 85 ms, with identical tags and input digests. Under a 64-descriptor limit, 32 concurrent reviews peaked at 34 descriptors. |

## Next / open issues
Docker maintains its own storage. Existing tags are not removed. Inputs fetched by a
build, mutable base tags and remote registry updates are outside the local digest.
