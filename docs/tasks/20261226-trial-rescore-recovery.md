# Offer a reusable evaluation setup after an unstarted solve
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a failed first launch from leading to a rescore request that has no output to verify.

## Changes
Offer the existing setup draft on completed invalid trials with a confirmed unstarted solve or an explicitly skipped solve and no adopted evidence. Preserve normal rescore, evidence review, pinned reports and compatibility with partial reads.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Synthetic Chromium | working tree | passed | 24 desktop and narrow cases covered delayed and missing reads, batch evidence, skipped and never-started solves and successful draft handoff without a submission. |
| Worktree browser regression | working tree | passed | Report workspace, 5,000-sample history, live manual Runs and evaluation compatibility passed. |

## Next / open issues
The initial Docker failure was simulated. Editing the draft and submitting a new evaluation remain explicit user actions.
