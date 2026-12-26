# Reach the right installation and recovery instructions
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep the [installation guide](../guide/index.html#install) on the selected step when visitors
arrive from the homepage, change language or search for an upgrade.

## Changes

- Use the actual heading scroll margin to identify the active section. At 200% text the previous
  fixed threshold sent visitors from upgrade instructions to environment checks on a language switch.
- Prefer matching section headings over chapter names in search. Keep exact CLI examples first.
- Add bilingual backup and restore steps. Clarify how to check for JSON support and retain a data
  directory override across restarts.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CLI help | v0.3.0 and 7e879065 + changes | passed | Both source trees reported 0.3.0. Only the current checkout listed `--json` in `orbit config --help`. Used a temporary home. |
| Offline Chromium | 7e879065 + changes | passed | Ten site cases. Checked installer choices, heading search, language changes and back navigation at 200% text. Additional checks followed npm, pip and uv from the homepage with requests intercepted. |
| Links and code checks | 7e879065 + changes | passed | Six documentation tests, Biome, Web type checking and whitespace checks. |
| Installed upgrades, restore and removal | 7e879065 + changes | not_run | No packages or user data changed. No live registry or deployed site checks. |

## Next / open issues

Recheck the compatibility notes when the next packages ship.
