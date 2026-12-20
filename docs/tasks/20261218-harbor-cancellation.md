# Confirm Harbor Agent cancellation before grading
branch: fix/harbor-cancel-confirmation · status: completed · updated: 2026-12-18

## Goal
Avoid confusing slow Docker cancellation with a completed Agent timeout. Prevent verification of a workspace that a cancelled Agent may still be changing.

## Changes
Send the existing process group stop command immediately on Harbor cancellation and allow 120 seconds for the Docker round trip. Keep Harbor's Agent and verifier deadlines. Re-raise confirmed cancellation and recover the Agent home as before. A failed or unconfirmed stop gets a dedicated error with grading and reward validity disabled in the Trial configuration.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Process groups and connector | working tree | passed | Two Linux process tests and two connector tests with explicit environment doubles. |
| Optional Harbor result suite | working tree | passed | 28 tests with Harbor Python enabled. |
| Docker fixture | working tree | passed | A labelled offline container ran the launcher and detached child. Real Docker exec stopped them before a deliberately delayed 16 second reply. A separate fixture using real Harbor models and a captured Trial configuration checked the refusal to grade. No model requests. |
| pnpm verify | initial working tree | failed | The task index linked to this file before it was created. |
| Cancellation suite with Harbor | working tree | passed | All five tests passed, including the connector-specific Trial policy with real Harbor models. |
| pnpm verify | working tree | passed | 2,033 tests passed and 59 skipped. Build passed. |

## Next / open issues
Confirmation is bounded. A slow dispatch can still delay actual process exit. Treat failed cancellation as infrastructure failure and inspect cleanup separately.
