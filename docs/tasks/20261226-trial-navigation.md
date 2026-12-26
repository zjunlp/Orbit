# Reviewing consecutive Trials in a large evaluation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep moving through filtered failures without requesting the entire evaluation and the same saved report for every Trial.

## Changes

- Keep the existing detail poll, report selection and sorted rows mounted while navigating Trials in one Job. Leaving the page or switching Jobs disposes the reads.
- Reset the evidence view, Run lookups and action feedback for each Trial. Clear a render failure when the path changes.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Isolated production Chromium with a synthetic 5,000-Trial Job | before changes | failed | Opening a Trial and following Next failure five times read the Job six times. With a pinned revision it read the same report six times too. |
| Same Chromium scenario | working tree | passed | One Job read and one optional report read. Uncompressed response bodies for those two endpoints fell from 33,635,538 to 5,605,923 bytes pinned and from 22,348,728 to 3,724,788 bytes live. Both paths kept all 18 Run and artifact requests. |
| Chromium with synthetic HTTP | working tree | passed | `long-history` covered keyboard navigation at 320 px, history, filter changes after a rescore, a slow refresh across navigation, a 503 and automatic retry. `report-workspace` checked pinned evidence and reads. An intentionally malformed Trial also allowed Back to restore its predecessor. |
| Web typecheck, Biome, isolated production build and Vitest | working tree | passed | 58 tests across seven suites. |
| Live daemon or model run | working tree | not_run | These checks used local fixtures and a controlled browser clock for polling. |

## Next / open issues

The first read and scheduled detail refreshes still include all Trials. The comparison counts only Job and report bodies before compression.
