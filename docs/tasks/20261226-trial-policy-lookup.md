# Read a fresh policy deadline only for policy checks
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid loading a frozen evaluation plan a second time for every ordinary Solve or Verify submission.

## Changes
Use the immutable calibration mode to decide when to read the current policy deadline. Keep cancellation, folder selection and acceptance checks in their original stages.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite with simulated verification and Run submission | before and after | passed | For two interleaved Jobs of 4,000 tasks each, 16 verification submissions took a median 52 ms instead of 278 ms. For a single 500-task Job the median stayed at 10 ms. |
| Independent comparison | working tree | passed | Matched 216 cases including expiry, retained outcomes, manual rescoring, cancellation and folder changes. |

## Next / open issues
The measurements exclude real adapter execution and container startup.
