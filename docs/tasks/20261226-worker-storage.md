# Keep worker bundles on the original data disk
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Prevent cache hits, writes and new Run admission through a replaced worker data path.

## Changes

- Check the daemon's bound data directory before cache probes, uploads and bundle reuse.
  A changed disk returns HTTP 503. Restoring the original path allows a retry.
- Hold the bundle root and staging directory during extraction. Start tar inside that
  directory so a delayed upload cannot overwrite a replacement tree. Verify ownership
  before publication and cleanup, and cancel unused request bodies.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Worker storage, cluster, manual placement, solve output and remote evaluation | 7e879065 + changes | passed | 66 tests. Local tar, HTTP handlers, SQLite and temporary directory swaps. Transport and execution used fixtures. |
| Orbit type check, Biome and whitespace | 7e879065 + changes | passed | Focused on the affected package and files. |
| Live disk remount and multi-host execution | 7e879065 + changes | not_run | Directory replacements exercised the path checks without touching real mounts or workers. |

## Next / open issues

If a staging directory moves during a transfer, the worker leaves unverified paths alone.
An interrupted archive can remain on the displaced volume.
