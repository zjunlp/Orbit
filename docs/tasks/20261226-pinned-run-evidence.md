# Resolve a single Run link in a published report
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep opening a single Solve or Verify responsive even in large reports.

## Changes
Find the requested entry and its retained Trial. Reuse the evidence resolver without constructing and sorting the entire review table. The original Job, revision, Run and scoring checks remain in force.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Synthetic report in Node | before and after | passed | For 50,000 entries the median local lookup dropped from 105 to 1.5 ms. The measured temporary heap increase fell from about 49 MB to under 4 KB. |
| Independent comparison | working tree | passed | Matched 96 cases covering older scores, replaced attempts, shared Runs, changed verdicts and missing evidence. Chromium report and note navigation passed with synthetic data. |

## Next / open issues
The detail and revision requests still return complete documents. The measurement excludes HTTP and rendering.
