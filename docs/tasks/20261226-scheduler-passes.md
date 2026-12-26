# Reduce work on unchanged scheduling passes
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Avoid rebuilding local admission for every ineligible Run and writing duplicate waiting events
for unchanged capacity protection.

## Changes

- Check eligibility against the current pass's snapshot. Recheck hardware and admission after
  asynchronous checks before granting a local lease. Revisit blocked requests on the next pass.
- Match the displayed reason for an absent pinned worker before rereading an unchanged Run.
  Continue checking the current worker list and pending dispatches before remote placement.
- Compare protection records by value because parsing a Run can reorder their fields.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Regression tests | before fix | failed | 300 mixed requests caused 1,002 active-lease reads in two passes. A refreshed GPU error could still allow a lease. Stable protected Runs emitted duplicate waiting events. |
| Synthetic scheduling passes | before and after | passed | Second pass with 5,000 queued, 12 lease holders and 20,000 completed Runs in SQLite. With no matching GPU, statement preparations fell from 150,016 to 16 and time from 12.40 s to 224 ms. With a missing pinned worker, 80,016 to 16 and 6.52 s to 183 ms. |
| Capacity protection | before and after | passed | An unchanged protected CPU request emitted one waiting event across 12 passes, down from 12. |
| Focused suites | working tree | passed | 249 tests across seven suites covering fairness, cancellation, worker recovery, resource refresh, stopping, state storage, allocation and policy. Execution and worker dispatch were test doubles. |
| Static checks | working tree | passed | Orbit TypeScript, focused Biome and dependency boundaries. |
| Production workload | working tree | not_run | In-memory SQLite with synthetic probes and no launches or network. Timings are individual observations. |

## Next / open issues

Initial queue changes still write the reason for each waiting Run. These measurements cover
scheduler overhead and do not estimate model throughput.
