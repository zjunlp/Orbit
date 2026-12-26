# Validate the CPU tutorial from the release artifact
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep installed entry points usable and exercise the documented evaluation workflow after packaging.

## Changes

- Bundle the Harbor adapter with the CLI's shared modules. Keep declaration generation scoped
  to public entry points and retain standalone workers.
- Add an opt-in Docker check to the [release smoke test](../guides/releasing.md). Check the
  calibration, rescore and original verification evidence after a daemon restart.
- Validate the installed CLI's doctor checks, summary and exit code for npm, pip and uv.
  Treat missing host Docker or NVIDIA prerequisites separately from Orbit storage failures.
- Include Chromium suites in CI for the public site, workspace and large evaluations. Prefer Chrome on the runner, with a headless Chromium fallback.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| npm tarball | 7e879065 + changes | passed | Offline install, npx, types, adapter import, local HTTP, Web and assets. Two local builds differed by 80,781 compressed bytes. |
| CPU tutorial | 7e879065 + changes | passed | Installed CLI, isolated home, cached Python image, real CPU Docker, empty and oracle methods, two report revisions. |
| Wheel and sdist | 7e879065 + changes | passed | Strict metadata check, offline pip and uv installations, isolated Node runtime, daemon lifecycle and 21 doctor probes per installation. |
| Doctor regression tests | 7e879065 + changes | passed | The npm and Python validators checked the same 13 synthetic reports, including bad permissions, missing probes, disk failures and CPU-only hosts. |
| Local browser CI command | 7e879065 + changes | passed | Eight suites with local Chromium, the real public site and explicit workspace API fixtures. |
| Hosted CI | working tree | not_run | No remote workflow or browser download was initiated. |
| Optional upgrade smoke | v0.3.0 to working tree | passed | The local release tag ran an isolated CPU command. A wrong data disk left schema v16 intact. The installed candidate reopened the same proof file twice and passed SQLite checks for the live history and v16 backup. |

## Next / open issues

Public registry publication and network downloads were outside these checks.
