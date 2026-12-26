# Compute the profile digest once per generated task catalog
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep preparation time proportional to catalog size when many tasks share one profile.

## Changes
Reuse the profile digest for task listing and sample planning. Load LIBERO and VLABench catalog readers only where needed. Explicit initial-state digests still take precedence.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Plan and task parity | before and after | passed | Synthetic catalogs of 10 and 1,000 tasks, including explicit digests and an unsupported task. Task listings and one-task and full plans matched byte for byte. |
| Embodied adapter and SDK | working tree | passed | 84 adapter and 210 SDK tests passed, with six and one skipped respectively. The CLI adapter check also passed. |

## Next / open issues
Changing the adapter or SDK source requires registering the new implementation digest. No simulator or policy weights were used.
