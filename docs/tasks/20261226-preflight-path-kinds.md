# Check local path types before accepting a Run
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Reject incompatible local inputs before a check succeeds or a submission creates Run records.

## Changes
Follow symlinks when checking process working directories, Dockerfiles and service build
contexts. Keep project-relative Dockerfile resolution, absolute service paths and existing
missing-path errors. Services using an image do not build from the supplied context.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local reproduction | working tree | passed | Node reported ENOTDIR for a file as cwd, ENOENT for an empty cwd and EISDIR reading a directory. Preflight now rejects each input. |
| Run admission and Docker permissions | working tree | passed | 20 tests with temporary files, SQLite and explicit probe doubles. Rejected submissions left no Runs or Run directory. |
| Orbit types and Biome | working tree | passed | Checked the package types and both changed TypeScript files. |
| Container build | working tree | passed | Eight CPU Docker Runs used a relative main recipe or absolute service paths. The test removed all six of its labeled images. |

## Next / open issues
The executor still handles any changes to the inputs after submission.
