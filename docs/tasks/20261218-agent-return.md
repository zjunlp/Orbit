# Budget for returning private Agent transcripts
branch: fix/agent-return-deadline · status: completed · updated: 2026-12-18

## Goal
Allow the daemon to read private transcripts after root CLI Agent runs when Docker is slow to dispatch a hook.

## Changes
Give the built-in ownership hook 300 seconds, including Docker inspection and dispatch. Keep it ahead of adapter hooks. Preserve private file modes and the existing solver, verifier and adapter deadlines. Unreadable declared trajectories still invalidate feedback.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Root Agent hook regression | 185dbb91 with new expectation | failed | The hook allowed 30 seconds. |
| Agent and phase tests | working tree | passed | 26 tests with explicit fixtures, checking the solve timeout and adapter hooks separately. |
| pnpm verify | working tree | failed | System Python lacks asyncio.timeout. |
| pnpm verify | working tree | passed | Project CI Python, 2,033 tests passed and 59 skipped. Build passed. |
| Official Harbor result suite | working tree | passed | 28 tests with Harbor Python enabled, including the three optional result model checks. |
| Docker ownership check | working tree | passed | An isolated daemon ran the generated hook and a delayed variant on private fixture files. Both returned mode 0600 files to the host user and cleaned up. No model involved. |

## Next / open issues
A finite timeout still applies. Keep inspecting the finalization phase separately from command success and cleanup.
