# Honor file names and explicit selection options in dataset pulls
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent a requested file selection or digest from being silently discarded when choosing the source.

## Changes
Recognize revision suffixes on catalog entries and repositories. Preserve literal at signs in direct file URLs and report an empty revision before submitting a Run. Apply file checksums only to file URLs and reject file globs for sources without Hugging Face resources.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI plans and daemon | working tree | passed | Observed ignored file filters and checksums before the fix. Corrected plans returned actionable messages with no Runs submitted. An isolated daemon reused a checksum-pinned local fixture named labels@2x.json and registered it after Docker cleanup. |
| Reference round trips | working tree | passed | All 67 catalog versions and 36 direct references resolved consistently. Independent comparisons covered 179 sources, 319 incompatible options and 84 exported setup commands through the CLI parser. |
| Focused tests | working tree | passed | 72 tests across datasets, download paths, history and catalog commands passed during development. Hub tests use local fixtures. |

## Next / open issues
For multi-source catalog entries, include patterns affect only the Hugging Face resources.
