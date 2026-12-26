# Show the working directory used by a Run
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Explain where relative paths resolve in the Run overview. The old display said
`image default` even for host processes and Docker Runs that start in `/orbit`.

## Changes
Label host and container working directories separately. Honor explicit paths,
the image default, read-only project mounts and the snapshot’s resolved subdirectory.
Show process paths relative to the Run directory when its absolute path is unavailable.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Overview rendering | working tree | passed | 14 tests with synthetic Runs, including 10 working directory cases. Web types and Biome passed. |
| Container specification | working tree | passed | Called the Docker launch planner with temporary fixtures, including a real symlink and synthetic snapshot metadata. Checked project mounts, overrides and defaults. |
| Live execution | working tree | passed | Compared the actual working directory with production Web in Chromium. Five local CPU Docker and three process Runs covered linked snapshots, a read-only mount, custom paths and defaults. All leases released. |

## Next / open issues
Keep the displayed paths aligned with the host and container launchers.
