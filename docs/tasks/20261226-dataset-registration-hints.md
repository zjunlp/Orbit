# Print the installed adapter paths for dataset registration
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make LegalBench and FinanceBench registration commands usable after a dataset pull.

## Changes
Expand the bundle placeholder from the daemon package layout when rendering pull previews and status. Quote install and dataset paths independently and use the existing create-only option for first registration.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Command and package layout | working tree | passed | Nine tests, Biome and TypeScript passed. Twenty combinations of source and package paths and shell arguments matched. |
| Local CLI | working tree | passed | Both datasets produced matching text and JSON previews for default and custom paths with an executable adapter. No downloads or registrations were created. |

## Next / open issues
Only command generation was exercised. Running these benchmarks requires the actual datasets.
