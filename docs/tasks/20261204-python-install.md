# Python installation for Orbit
branch: feat/python-install · status: completed · updated: 2026-12-04

## Goal
Install the existing Orbit CLI through pip and uv without requiring a separate system Node/npm installation.

## Changes
- Add the `zjunlp-orbit` Python distribution, with a thin exec launcher and a compatible `nodejs-wheel-binaries` dependency.
- Package the existing CLI, Web, skills, benchmark assets, licenses and locked production dependencies into wheel/sdist artifacts; reuse the npm version and exports.
- Add real pip/uv installation checks and sdist rebuild coverage to CI; document local installation and the separate initial PyPI publication.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| pnpm verify (initial system Python) | working tree | failed | Existing embodied adapter tests required the missing CI dependency `websockets`; no product failure identified |
| pnpm verify (isolated Python 3.10 with declared CI dependencies) | working tree | passed | Format, lint, types, boundaries, 2,108 tests and build; 54 opt-in tests skipped |
| Python artifact metadata, pip and uv smoke | working tree | passed | Strict twine checks; real Python 3.10 sdist rebuild, pip and uv tool installation, CLI/module/argv/exit status, bundled assets, API/Web, foreground PID/SIGTERM and cleanup without system Node/npm; 20 real doctor probes per installation |
| npm installed-package smoke | working tree | passed | Real npm/npx, public exports, private daemon, Web, 63 bundled guides and license notices; 20 real doctor probes |
| Docker/GPU/model execution | — | not_run | Distribution-only change; no execution behavior changed |
| PyPI publication | — | not_run | Requires maintainer release authorization and PyPI project access |

## Next / open issues
- Publish the reviewed wheel/sdist under `zjunlp-orbit` when authorized; package-index publication is separate from this implementation. Other operating systems and architectures were not tested.
