# Reuse selected reports and task groups
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid rebuilding large evaluations when selecting samples, computing an official score or exporting trajectories together with scores.

## Changes
- Resolve the official metric once. Reuse primary report entries when the official rule uses that metric and append each value to its task group.
- Select the reports once per export and share the selection between trajectories and additional evidence. Group requested Trial IDs by Job in their original order.
- Use a set for membership when checking explicit calibration selections for incomplete reference solutions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Official values | before and after | passed | 96 synthetic comparisons of summaries and reports matched. Aggregation of 16,000 samples for one task took 1,191 ms and 2 ms respectively. Across 100 tasks with 100 samples each, the median fell from 4.8 to 2.0 ms. |
| Evidence and calibration | working tree | passed | 119 tests across six suites with temporary files, HTTP and simulated evidence. Included pinned revisions, missing data, scoring rules and policy calibration. |

## Next / open issues
Timings cover local aggregation. Exporting real trajectories can also be limited by storage or network throughput.
