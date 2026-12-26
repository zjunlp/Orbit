# Retry a failed evidence read on the Trial page
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Recover a grader result without leaving the current tab or refreshing the whole Job.

## Changes
Share the existing retry control with the Trial review. Point it at the failed artifact listing or file read. Missing and oversized files keep their existing explanations.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic HTTP | before change | failed | A single 503 required leaving the tab. Refreshing the Trial did not reload the grading file. |
| Chromium with synthetic HTTP | working tree | passed | Recovered from two 503s for both listings and files at 320 px. Current and saved results stayed distinct. Late errors did not overwrite the selected result. |
| Web checks | working tree | passed | 33 tests, types, build and report workspace browser suite. |

## Next / open issues
Retries are user initiated. The normal request count is unchanged.
