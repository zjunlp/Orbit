# Read the job record alongside a published report
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
When opening a published revision in the evaluation SDK, avoid fetching and decoding the current trials to obtain the job record.

## Changes
Expose the existing job-only HTTP view through `bench show JOB --job-only`. The SDK requests this view when a result needs its job record. An older CLI that rejects the new argument can still supply the full detail. Normal job inspection and completion polling are unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Historical result | before and after | passed | The real CLI and SDK read 5,000 synthetic trials through HTTP and SQLite. The job response fell from 5.75 MB to 65 KB. The requested report and reconstructed result matched. |
| Compatibility | working tree | passed | Pinned revisions retained distinct verdicts with and without prefetch. A CLI without the argument used the old call. Other errors propagated. |
| SDK unit suite | working tree | passed | 84 tests with explicit CLI doubles. |

## Next / open issues
Reading a full report still scales with its sample count.
