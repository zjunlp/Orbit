# Keep readers on the upgrade instructions
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Help existing users reach the [upgrade steps](../guide/index.html#install-upgrade) before
changing their installation.

## Changes

- Prefer a matching heading prefix when a search combines a tool and an action, such as
  `pip upgrade`. Exact Orbit command examples keep their priority.
- Preserve the current section when switching languages in a local copy of the guide.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Offline Chromium | 7e879065 + prior changes | failed | At 390 px the local guide returned to package selection on translation. Searches for `pip upgrade` and `uv upgrade` opened the first-install example. |
| Public site | working tree | passed | Local files and intercepted hosted pages. Checked the section and installer after translation and tested upgrade search in both languages. |
| Static checks | working tree | passed | Six documentation tests, Web types and Biome. |
| Live installation and deployment | working tree | not_run | The checks used local pages only. |

## Next / open issues

Recheck ranking if the installation headings change.
