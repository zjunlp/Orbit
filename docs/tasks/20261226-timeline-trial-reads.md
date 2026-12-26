# Skip batch plans and review text when reading a timeline
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep timing inspection responsive for large shared solves.

## Changes
Use the existing Trial iterator to omit large current plans and reviews for the timing view. Keep previous scorings and attempts to link every solve and verification Run. Comparisons share the iterator and keep their narrower projection.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI over loopback | before and after | passed | Synthetic SQLite Job with 1,024 Trials in batches of 256. Median text latency fell from 1,373 to 765 ms and JSON from 1,319 to 759 ms. One request each, identical results apart from the observation timestamp. |
| Independent comparison | working tree | passed | Checked 3,120 links across 1,587 Runs including previous attempts, rescoring, wait events and projection size boundaries. Full detail reads were unchanged. |

## Next / open issues
Historical attempts and their associated evidence are still decoded.
