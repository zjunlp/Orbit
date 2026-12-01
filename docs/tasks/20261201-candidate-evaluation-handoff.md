# Candidate evaluation handoff and bundle identity
branch: feat/rsi-workflows · status: completed · updated: 2026-12-01

## Goal
Carry a captured warm candidate into an independent evaluation without losing its identity, draft or execution settings.

## Changes
- Add optional expected method-bundle digests to benchmark submission and verify the recorded bundle bytes before installation.
- Carry candidate metadata into an explicit Web evaluation draft with frozen task selection and isolated recovery.
- Preserve warm settings, environment variable names, pinned GPUs, checkpoints and folder when copying a Run as a CLI command.
- Preserve complete executable permissions in remote bundle identities and extraction; reject mixed cluster protocol versions.
- Prevent a stopped scheduler from granting a new lease, including when resource probing finishes during shutdown.
- Limit release declaration generation to production sources while retaining type checks for all tests.
- Update the existing Agent workflow instructions and guides for candidate capture and valid evaluation evidence.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Targeted regression checks | working tree | passed | 59 backend identity/checkpoint/shutdown checks, 3 actual CLI-parser checks and 56 candidate Web checks; execution fakes are explicit. |
| Chromium handoff and recovery | working tree | passed | 10 checks with explicit synthetic API fixtures, including adapters without capability declarations: capture link, frozen tasks, scoped recovery, delayed requests and blocked browser storage; desktop/mobile visuals reviewed. |
| Real bundle installation / Docker | working tree | passed | Private real daemon: warm capture, admission rejection without a job, installed native Codex version command, independent byte verifier and queued digest rejection after restart; cleanup confirmed, leases released. No model/GPU calls. |
| Remote bundle compatibility | working tree | passed | 18 real filesystem/tar checks and 7 local two-daemon checks with explicit fake Docker; all executable masks, old-cache separation and mixed-protocol rejection. Real two-machine validation not run. |
| Agent skill validation | working tree | passed | Existing orbit, orbit-bench and orbit-evolve skill folders validated with the skill-creator validator; frontmatter preserved. |
| `PYTHONPATH=<temporary CI-matching Python dependencies> pnpm verify` | working tree | passed | Final run: 1,532 tests, 41 opt-in skips, format/lint, types, boundaries and builds. Declaration build leaves no files in Web source; existing large-file/chunk and dynamic-import warnings remain. |

## Next / open issues
Cluster protocol 2 requires updating both nodes; old caches remain untouched and new hashes upload once. Formal RSI effectiveness and real two-machine execution remain unverified. Continuous follow-up focuses on recovering saved candidates and uncertain evaluation submissions.
