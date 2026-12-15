# D2 benchmark design and inventory
branch: codex/d2-benchmark-design · status: completed · updated: 2026-12-15

## Goal
Plan reliable benchmark selection, preparation and scoring for reusable Harnesses and RSI experiments after D1.

## Changes
- Add the [D2 proposal](../benchmark-design.md) and [phase checklist](../refactoring.md#phase-d). This record covers design only.
- Freeze a [path inventory](20261215-d2-inventory.csv) at `1d63ad52`. Each row represents one integration in `supportedBenchmarks([])`. Scope and entry point come from that integration. Suite labels, taxonomy counts and historical links belong to the family. References are relative to that revision.
- Join `preparationRecipes()` and `preparationDefinition(id)` by family. Count the default recipe once. Leave recipe columns empty on the two alternative paths without a dedicated recipe. Group all-manual and mixed resources first, then split the rest by required fields missing defaults. Authorization is independent. Pins are declared Git revisions or file digests. Actions exclude resource transfer and registration.
- Lists use `|`. Only explicit candidate declarations in product adapter sources are credited. Unknown entries make no claim about CLI compatibility, local readiness or calibration. Regenerate a live view from the catalog during D2.1. Never use this snapshot as runtime configuration.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Static catalog and inventory | 1d63ad52 | passed | Loaded TypeScript product definitions without registrations. Checked row uniqueness, references, 63 families, 65 paths, 97 taxonomy groups, 32 multi-suite families and 8/40/5/10 preparation groups |
| Documentation | 1d63ad52 + proposal | passed | Markdown relative links, proposal anchors, inventory references and whitespace |
| Provisioning, evaluation and full CI | — | not_run | Documentation only. No daemon, adapter execution, downloads, models or real Trials. Historical tests are cited separately |

## Next / open issues
Start with task limits and the shared registration lookup. Verify the two workspace paths before expanding unattended setup or declaring support for more source candidates.
