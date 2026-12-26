# Verify storage and CPU tutorial prerequisites before the first evaluation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Help a new user choose storage before startup and prepare the [CPU example](../../README.md#usage).

## Changes

- Check the CLI and storage paths before starting the daemon. Document the v0.3.0 home prerequisite.
- Check Python and the local Docker image separately. Explain how to resume an unfinished setup.
- Keep the bilingual quickstart commands in order and readable at narrow widths.
- Show the 5 GB data disk threshold and queue diagnostics before the first calibration.
- Keep the tutorial's generated JSON path through registration. Distinguish calibration request
  IDs from Job IDs and direct controls-only measurements to the timeline.
- Check paths and cleanup before upgrades. Explain which commands can start a stopped daemon.
- Let `bench add --create-only` reject a name conflict through the same registration
  check as `add-file`. Keep replacement as the default for existing scripts.
- Preserve the private login URL and exit status when a browser opener fails. Report
  immediate failures without repeating credentials and explain manual and SSH access.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CLI and scaffold | v0.3.0 tag and 7e879065 + changes | passed | Temporary homes with workspace dependencies. Reproduced the old missing-home error and verified both documented paths. Confirmed the scaffold rejects symlink ancestors. |
| Site and examples | 7e879065 + changes | passed | Documentation links, shell and Python syntax, Chromium in both languages, and six viewport widths. |
| Installed CPU example | 7e879065 + changes | passed | [Tarball test](20261226-release-package.md) with real Docker and cached Python image. |
| Registration, browser fallback and docs | 7e879065 + changes | passed | 25 targeted tests. Explicit adapter and browser opener doubles. Checked shell and Python syntax and simulated failed Harbor registration in both READMEs and the handbook. |
| Updated public site | 7e879065 + changes | passed | Local static files in isolated Chromium at 360, 940 and 1440 px. Checked queue and manual access links. |
| Installation through upgrade | 7e879065 + changes | passed | 56 CLI help pages with an isolated home, five documentation tests, local links, example syntax and six Chromium cases with requests intercepted. |
| Registry and image downloads | 7e879065 + changes | not_run | Used local artifacts and caches. |

## Next / open issues

Review the v0.3.0 note when the new directory defaults ship.
