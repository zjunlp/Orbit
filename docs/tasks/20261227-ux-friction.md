# Remove redundant workbench state updates
branch: fix/orbit-ux-friction · status: completed · updated: 2026-12-27

## Goal
Keep new-evaluation setup responsive and allow recoverable submissions on browsers that expose Web Crypto without `randomUUID`.

## Changes
- Derive newly registered environments instead of setting React state during render.
- Enable copied-evaluation history reads only while that step is visible and use the existing reload path for refreshes.
- Generate UUID v4 request IDs with `crypto.getRandomValues` as a compatible fallback.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Web typecheck | working tree | passed | `pnpm --filter @zjunlp/orbit-web typecheck` |
| Web unit tests | working tree | passed | 56 files, 431 tests, including UUID fallback |
| Evaluation SDK | working tree | passed | Python 3.11, 94 tests |
| Full workspace test | working tree | partial | Core Orbit 2,980 passed and 75 skipped. Sixteen embodied adapter cases need the optional NumPy dependency. |
| Workspace build | working tree | passed | `pnpm build` outside the restricted subprocess sandbox |

## Next / open issues
The embodied adapter suite still needs the optional Python dependencies for its full local pass.
