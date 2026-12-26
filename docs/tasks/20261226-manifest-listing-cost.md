# Read a manifest once and list tasks only for task-dependent results
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep tasks and metadata consistent and avoid starting a listing container while reading unrelated results.

## Changes
Attach the parsed manifest to the returned task array with a weak reference. Read it again on every new listing. Resolve the task lazily when an expectation references it. Seed and episode checks, solve planning and verified evidence comparisons still apply.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Standalone adapter | before and after | passed | Seven cold starts with 10,000 synthetic tasks had identical output and median times of 1,047 and 756 ms. Replacing the file during listing no longer mixes the first task set with the second image. |
| CPU Docker listing with synthetic evidence | before and after | passed | Six verify and score pairs without task references went from 12 image inspections and one container to none. A template using two task fields retained its original listing, with the same result. |
| Focused tests and independent comparison | working tree | passed | 48 tests plus 288 generated comparisons with an explicit Docker double. Included invalid JSON, episode bounds, upstream errors and mismatched evidence. |

## Next / open issues
A task-dependent template still requires a successful listing. No GPU or model integration was exercised.
