# Preserve explicit evaluation request IDs
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid assigning a new submission ID or replaying a checkpoint when the caller passes an empty request ID.

## Changes
Only an omitted ID or None requests a default. Use the existing UUID parser for explicit values in both new and checkpointed SDK evaluations.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Checkpoint replay | working tree | passed | The new assertion failed on the previous SDK. All 84 tests passed after the change using the existing CLI doubles. |
| SDK and CLI plan | working tree | passed | A local CLI generated plans while submission was intercepted. Empty IDs were rejected on new and existing tickets, omitted IDs still generated distinct requests and valid checkpoint identities were reused. |

## Next / open issues
No provider or model was called.
