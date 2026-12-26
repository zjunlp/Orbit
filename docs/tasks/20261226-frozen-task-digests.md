# Reuse digests during frozen task file import
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid sorting and hashing the same task population twice while preparing a frozen evaluation.

## Changes
Compare the expected population inside the existing split calculation. Reuse the digest of the parsed nonempty task file when freezing the Job. Keep the original file, population, selection and allocation checks.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Plan timing | before and after | passed | With synthetic tasks, the median of five interleaved measurements fell from 147 to 112 ms at 10,000 tasks and from 793 to 526 ms at 50,000. Manual selection was unchanged. |
| Plan and error equivalence | before and after | passed | 243 partition and import cases plus 14 full plan comparisons matched. Included manifest changes, whitespace, duplicate and unsupported tasks and altered proportions. |
| Task set suite | working tree | passed | 18 tests, including adapter subprocesses with synthetic registration and in-memory HTTP, passed without dispatch. |

## Next / open issues
An already changed task population can require one additional listing digest before rejection.
