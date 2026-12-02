# Explain shared GPU capacity and request setup
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make remaining GPU capacity and explicit shared reservations understandable from Resources.

## Changes
- Show measured occupancy, unobserved startup reservations and headroom from the existing capacity report.
- Add collapsible guidance with copyable CLI preflight, benchmark resource-file and RunSpec examples, plus a warm-environment entry point.
- Preserve unknown measurements and identify reports without shared scheduling support.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium | working tree | passed | 19 resource flows with explicit synthetic telemetry and production capacity projection; clipboard contents validate against real contracts, keyboard scrolling, legacy reports, unknown readings and 320/390/900px themes |
| `pnpm verify` | working tree | passed | 2,092 tests (49 scripts + 1,641 Orbit + 402 Web), 54 skipped; format, lint, types, boundaries and builds passed |
| Actual daemon / built Web | working tree | passed | Live GPU resource report, exact clipboard examples and both 320px themes; copied CLI preflight with a cached image passed. No Web writes, Jobs, Runs or active leases |
| GPU execution | working tree | not_run | This is a display/help change; real hardware reads and preflight were checked without launching an experiment |

## Next / open issues
Examples require task-specific estimates; copying them does not change or start a Run.
