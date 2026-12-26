# Reuse fixed statements for Run and Trial state
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Spend less time compiling repeated writes without changing transaction boundaries or storing more data.

## Changes

- Share fixed SQL on each Store connection. Keep create and upsert distinct. Check transaction
  state on every call and release statements on close. Keep streaming iterators and variable
  query shapes outside the cache.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Mixed create and update | before fix | failed | Five iterations prepared 11 distinct statements 63 times. |
| Storage, scheduler, remote and submission | working tree | passed | 388 checks across 12 suites. Included collisions, nested rollback, database limits, read-only intervals, schema triggers and retry. |
| Temporary WAL database | before and after | passed | 512 synthetic Run and Trial lifecycles per round. After a warmup the median of five rounds fell from 1,132 to 796 ms and CPU from 908 to 555 ms. Twelve statements were prepared once. Checked links, cleanup, record counts and SQLite quick check after reopening. |

## Next / open issues

The workload measures local storage and validation. It does not include worker execution.
