# Orbit user guide
branch: codex/orbit-user-guide · status: completed · updated: 2026-12-17

## Goal

Give visitors a working first evaluation and a direct path from the homepage to the relevant instructions.

## Changes

- Serve the bilingual guide from `docs/guide/` with the homepage assets. Keep engineering references in the documentation map.
- Cover installation, the local dashboard, benchmark and agent setup, evaluation, reports, resources, the Python SDK, reproducibility and troubleshooting.
- Link homepage examples to the relevant sections. Preserve language, support keyboard search and add link regression tests.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CPU quickstart | 65b1ace7 | passed | Real Docker in an isolated home. Verified calibration, four control trials, report revisions, evidence, timeline and cleanup. |
| Examples and links | 65b1ace7 + working tree | passed | Parsed 39 shell blocks and three Python examples. Checked local assets, anchors and repository links. |
| Chromium | 65b1ace7 + working tree | passed | Both languages across 11 chapters at 12 widths from 320 to 1920 px. Tested navigation under /Orbit/, touch emulation, search, clipboard fallback and local files. |
| `pnpm verify` | 65b1ace7 + working tree | passed | Checks, 1,945 tests and builds passed. 54 conditional tests skipped. |
| Physical devices, paid agents and GPU jobs | 65b1ace7 + working tree | not_run | Used browser emulation and CPU controls. |

## Next / open issues

Check the public guide route after publication. Keep source-only commands labeled until the next release.
