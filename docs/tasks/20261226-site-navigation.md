# Keep installation links and reading position usable
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Reach the [installation guide](../guide/index.html#install-data) from an offline checkout
and keep the [quickstart](../index.html#start) in view when changing languages.

## Changes

- Link the two HTML files directly so local browsers can navigate without JavaScript.
  The scripts keep the shorter hosted URLs and carry language and installer choices.
- Keep a just-opened section below the header after translation. If the reader has
  scrolled to a command, preserve its position.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Offline Chromium | 7e879065 + changes | passed | Local files without scripts, hosted root and repository subpath. At 320 × 568 and 200% text, switching languages kept both report and quickstart within 3 px of the header. |
| Documentation links | 7e879065 + changes | passed | Six tests. Relative links to site files must resolve to files. |
| TypeScript and Biome | 7e879065 + changes | passed | Web and Orbit type checks, formatting and lint for the affected scripts and tests. |
| Live deployment and other engines | 7e879065 + changes | not_run | Local copies and intercepted requests only. |

## Next / open issues

Recheck the same paths if the public site layout changes.
