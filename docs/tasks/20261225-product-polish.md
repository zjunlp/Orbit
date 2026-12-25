# Local storage, installation and first evaluation
branch: feat/product-polish · status: completed · updated: 2026-12-25

## Goal

Give a new installation one predictable home, preserve existing evidence and make the first
evaluation easier to complete from the [homepage](../index.html) and the workbench.

## Changes

- Group fresh data under `<home>/data`, create feature directories on demand and preserve
  explicit and legacy paths. Check ambiguous layouts before startup. Show the next startup
  paths with `orbit config --json` and the active directory in Settings.
- Create private parent directories before reserving each Run or Job ID exclusively, including
  on workers. Keep the existing collision and rollback handling.
- Serialize configuration edits, publish private files atomically, protect export destinations
  and keep missing optional NVIDIA tooling from blocking CPU setup.
- Improve registration and retry states, keyboard navigation, bilingual installation guidance
  and the [storage and backup guide](../guides/local-data.md).
- Align Python packaging checks with npm, fix launcher PATH handling and exercise isolated
  installations, restarts, HTTP assets and permissions.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | 1e118bc8 + changes | passed | Python 3.11 and four Vitest workers. 2,340 passed, 61 skipped. Includes adapters and explicit test doubles. |
| `pnpm test:embodied-sdk` | same | passed | 210 passed, one skipped |
| npm, pip and uv | same | passed | Local archives, strict Python metadata, offline installs, daemon restart and Web assets. npm checked 64 bundled guides. |
| Docker CPU | same | passed | Four real cases for output, failure, cancellation and phase-specific environment files. Installed tutorial calibrated, rescored and released all leases. |
| Upgrade | same | passed | Ran a disposable CPU task with v0.3.0 source and reopened its original history, log and artifact using the new npm package. |
| Browser | same | passed | Chromium with isolated daemon, explicit API fixtures and bilingual static pages. Mobile viewports simulated. |
| GPU workloads, remote hosts, live models and public deployment | same | not_run | Local release checks only |
| Integration with main | 0bbeb0fc + 3ddc6339 | passed | `pnpm verify` 2,366 passed, 61 skipped. Four real Docker CPU checks passed. Evaluation SDK 84 passed and Embodied SDK 210 passed, one skipped, using local Python 3.11 after a sandbox stall. |

## Next / open issues

The data directory setting leaves existing files and registrations unchanged. Large Docker
image inventories can slow confirmation of native Run cleanup. Keep checking cleanup before
releasing leases.
