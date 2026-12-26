# Accept spaces between GPU identifiers in Run and sweep commands
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Accept the same comma-separated GPU lists during submission and placement.

## Changes
Trim each existing identifier before building the Run request. Preserve the order and explicit selection.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local GPU inventory | working tree | passed | Real CLI and daemon previews for Run and sweep. Both requests reported the same placement with and without spaces. The host reported a placement warning and no Run was created. |
| Command and placement behavior | working tree | passed | 76 related tests, plus CLI checks with synthetic GPU inventory and Docker probes for indices, UUIDs, manual placement and request replay. |

## Next / open issues
No GPU workload was launched. Existing request IDs remain bound to their original specifications.
