# Find queued experiments and inspect worker capacity
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Make larger experiment queues searchable without changing their order, and show useful shared-GPU capacity and report validity across worker nodes.

## Changes
- Add URL-backed queue search and ten-entry paging while retaining original primary queue positions. Search names, IDs, groups and waiting reasons; clamp pages after jobs leave.
- Replace the worker-only exclusive GPU summary with responsive node cards that include shared capacity, measurement coverage, offline/missing reports and keyboard-accessible navigation.
- Preserve saved filtered pages while Run details arrive or fail; retry the existing synchronized list and keep unavailable Run counts explicit.
- Remote starting records include worker queueing and container preparation; label them accordingly and do not invent worker queue positions.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Browser workflow, first attempt | working tree | failed | Native node selector label was not associated; fixed with explicit label/id. |
| Browser workflow, final | working tree | passed | Nine check groups in real Chromium with explicit synthetic API/GPU reports: 27 queue entries, delayed/failed metadata recovery, live page changes, five worker report states, keyboard navigation and 320/390/900 px light/dark layouts. Screenshots reviewed. |
| Full pnpm verify | working tree | passed | Format, lint, types, boundaries, 1760 passed / 45 conditional skips, Web and CLI builds; exit 0. |
| New real GPU or multi-machine run | working tree | not_run | Presentation and existing Run-store retry only; no allocation/execution changes. Browser node/GPU reports are explicit fixtures. |

## Next / open issues
No scheduler/executor changes. Worker mirror status still cannot distinguish queueing from container preparation; the UI states that limitation. No real multi-machine validation in this change.
