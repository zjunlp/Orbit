# Keep mobile menu focus visible and identify each site language
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep keyboard navigation usable on short screens and make the rendered metadata match
the language of the [homepage](../index.html) and [guide](../guide/index.html).

## Changes
- Reset the mobile menu's own scroll position when focusing its first link on open.
- Translate descriptions, select the matching language alternate as the canonical URL,
  and set the language of the switch button's accessible name. Keep the homepage's
  rendered Open Graph title, description and URL in sync.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Keyboard navigation | working tree | passed | Chromium at 568 × 320 with 200% text. After Quickstart, Escape and Enter, the first link moved from y=−65 to y=150. Both languages kept the reader's page position. |
| Public site | working tree | passed | Offline Chromium with intercepted requests. Checked language changes, direct links, all installers, local files, root and subpath hosting, and delayed and unavailable scripts. |
| Web types, Biome and documentation links | working tree | passed | Checked the Web package, affected scripts and links. |
| Live search and link previews | working tree | not_run | No deployment or external requests. |

## Next / open issues
Clients that do not run JavaScript still see the default static metadata for both URLs.
