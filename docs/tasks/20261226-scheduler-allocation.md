# Avoid rescanning GPU occupancy during multi-role allocation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep model, memory and ownership checks consistent while reducing the cost of evaluating long
queues of heterogeneous requests.

## Changes

- Use the same card filters for single and multi-role requests. Exclude released leases from
  exclusive holds and skip device scans for roles without a device request.
- Sum process memory once per card and credit each Run once while retaining every reservation.
  Share the resulting capacity among candidate checks, sorting and diagnostics for one allocation.
  The next request reads its own telemetry and leases.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Four focused regressions | before fix | failed | A released lease blocked exclusive allocation, a direct request ignored model restrictions, a repeated holder reduced external use twice, and matching rescanned card processes. |
| Randomized comparison | working tree | passed | 5,000 synthetic cases with distinct active holders and up to eight cards. The previous and current allocators agreed on assignments, order and diagnostics. Exhaustive search confirmed 2,712 feasible and 2,288 infeasible requests. |
| Allocation timing | before and after | passed | Median of three rounds of 5,000 calls with eight simulated cards and 24 active leases. Four shared roles took 796 → 191 ms and read process lists 504 → 8 times per call. An unsatisfied shared request took 554 → 163 ms. |
| Focused suites | working tree | passed | 186 tests across eight suites including GPU scheduling and ownership, model matching, devices, resource refresh and scheduler fairness. Hardware, launches and process inspection used fixtures. |
| Static checks | working tree | passed | Biome on edited files, Orbit TypeScript, dependency boundaries and diff checks. |
| Physical GPUs and models | working tree | not_run | This comparison isolated allocator behavior on synthetic inputs. |

## Next / open issues

The timings exclude the database, hardware probe and execution. They measure allocation cost only.
