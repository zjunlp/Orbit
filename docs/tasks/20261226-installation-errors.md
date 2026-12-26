# Report incomplete CLI installations before touching local state
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Do not print a substitute version or succeed silently when an installer left required files missing.

## Changes
Validate local package metadata before handling public commands. Compare the installed manifest with the version embedded in the CLI build. Report missing CLI modules without a stack trace. The Python entry checks for an empty or unreadable payload and locates its bundled Node runtime without importing the command wrappers. Standalone workers use their embedded version.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and layout suites | working tree | passed | 111 tests including module resolution, CLI startup, assets and worker handling. |
| pip and uv isolation | working tree | passed | 28 injected missing, truncated and permission errors returned nonzero with a single diagnostic. Reinstalling without a damaged cache restored the private test runtime. |
| Fixed 2,281-file build | working tree | passed | Installed npm CLI rejected missing modules and metadata without creating a home. The independent worker reported its version. npm, npx, wheel, sdist, pip and uv checks passed. |
| Mixed installation | working tree | passed | A second installed tarball rejected a valid manifest from another version for both version and configuration commands. Restoring the original metadata fixed the CLI. The worker remained self-contained. |

## Next / open issues
An installer interrupted before creating the command itself must be repaired by that installer. Orbit leaves package-manager caches and partial installs alone.
