# Preserve evaluation inputs, timing and selected scores
branch: feat/integrate-local-evaluation · status: completed · updated: 2026-12-20

## Goal
Bound service image preparation and keep local inputs, scoring choices and Agent releases stable.

## Changes
- Use the configured image deadline for service pulls and builds. Remember a deadline even when
  Docker exits with status zero after termination. Respect cancellation before allocating resources.
- Keep nonempty `after.copy` on the submitting node and mirror remote after-phase and phase records.
- Bind a consolidation preview to both sides' report revisions, pending publication and original
  Trials. Reject stale previews before changing ownership or removing files.
- Check the CLI plan for `bench.agentVersion` and matching methods during preflight, preparation
  and ticket revalidation. Leave requests without version pins compatible with older CLIs.
- Check installed benchmark IDs against the catalog and require Terminal-Bench 2.1 in the npm and
  Python smoke tests. The prior fixed count rejected a valid 64th recipe.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Image deadlines and leases | abcea6a6 | passed | Real subprocess and SQLite with Docker doubles, including cancellation and failed cleanup |
| Local Docker build | abcea6a6 | passed | Isolated offline build reached RUN, timed out and was cancelled. No remaining labelled containers or images |
| Placement and remote records | b01066a9 | passed | 85 tests with local HTTP, SQLite and simulated workers |
| Consolidation | b58c6852 | passed | 73 tests including stale previews, rescoring and ownership retention |
| Python SDK | 3299f422 | passed | 75 tests. Offline plans preserved the pin with the matching CLI and rejected CLI 3225f316 |
| `pnpm verify` | 5c3a7625 and 9f2102f8 | passed | 2,280 passed and 61 skipped, type and boundary checks, Python syntax, CLI and Web builds |
| Additional SDK and provider tests | 5c3a7625 | passed | Embodied 210 passed, 1 skipped. FlashRSI 37 and HarnessGrad 42 passed with offline fixtures |
| Browser and Harbor | 5c3a7625 | passed | Chromium schedule and report pages with synthetic data. Seven cancellation tests with the official Harbor runtime and offline fixtures |
| Initial npm smoke | 5c3a7625 | failed | The test expected 63 recipes after the catalog grew to 64 |
| npm smoke | 9f2102f8 | passed | 64 guides matched the installed files, CLI and Web exercised on a private daemon |
| Python package build and smoke | 9f2102f8 | passed | Strict Twine checks, pip and uv installs from wheel and sdist, private runtime and cleanup |
| Live registry pulls, SSH, GPU and model trials | 5c3a7625 | not_run | Local checks only |

## Next / open issues
Historical completed sync records are unchanged. Generate a fresh consolidation preview after upgrading.
