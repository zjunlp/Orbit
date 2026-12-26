# Keep the public site usable with enlarged text
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

At 360 px and a doubled browser font, the homepage grew to 513 px and the guide to 496 px.
Keep navigation, report values and installer commands within reach.

## Changes

- Use root container queries in rem so layout follows available text width. Close an open
  menu when its trigger disappears. Stack report fields and chapter links where space is tight.
- Keep installer names intact and give command text and search inputs more room.
  Position copy feedback away from the selected command.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Public site Chromium test | 7e879065 + changes | passed | Nine local cases under the repository subpath, including disabled and blocked scripts, 200% text, reduced motion, dark preference and a clipboard double or manual selection. |
| Layout review | 7e879065 + changes | passed | At 200% text, all 11 chapters fit at 320 px in English and 390 px in Chinese. Selected text and command contrast ranged from 5.8 to 18.3 against the page backgrounds. |
| Documentation and code | 7e879065 + changes | passed | Five documentation tests, Web type checking, Biome and whitespace checks. |
| Public deployment and other browsers | 7e879065 + changes | not_run | Local Chromium only. |

## Next / open issues

The site retains its light palette. Long Python samples use a separately scrollable code block.
