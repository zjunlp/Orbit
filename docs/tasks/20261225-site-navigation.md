# Bilingual report links, history and command search
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep the [homepage](../index.html) example and [guide](../guide/index.html) reproducible by link.

## Changes

- Restore report filters and reading mode on reload, navigation and bookmarks.
- Prefer exact commands in guide search. Restore focus on Escape and identify source-only steps.
- Keep navigation, installer commands and both scoring explanations available without JavaScript.
  The static guide shows all chapters in Chinese and links to the English README and docs.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Static checks and Chromium | 7e879065 + changes | passed | Five documentation checks. English and Chinese, keyboard navigation, history, local HTTP and file URLs. |
| Static fallback in Chromium | 7e879065 + changes | passed | Scripts disabled at 390px and blocked at 320px and 1280px. Checked chapter links, shell commands, scores and controls. Rechecked interactive pages at 360px, 940px and 1440px. All requests intercepted. |

## Next / open issues

The [release checks](../guides/releasing.md) use local files. Public deployment was not run.
