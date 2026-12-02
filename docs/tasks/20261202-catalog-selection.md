# Make selected local setups discoverable and recoverable
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make setup links usable when details are below the fold, hidden by filters, in the matrix view or absent from the loaded list.

## Changes
- Show the selected setup explicitly with keyboard card navigation, named filter clearing and a card-view action from the matrix.
- Keep missing selections in the URL and offer ordinary catalog refresh; clear only selection/tab when requested, returning focus to search.
- Preserve scroll/focus during polling; wrap long identities and provide 44px mobile action targets.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reproduction | `8c7aa3e` + browser checks | passed | A filtered-out URL selection had no selection notice or dedicated recovery action |
| Chromium | working tree | passed | 18 catalog/calibration flows with explicit API fixtures; hidden/missing selection, matrix/card, keyboard focus, read recovery, unchanged poll scroll, clear-to-search and 44px controls at 320px in both themes |
| `pnpm verify` | working tree | passed | 2,098 tests (49 scripts + 1,647 Orbit + 402 Web), 54 skipped; format, lint, types, boundaries and builds passed |
| Real Web/API | working tree | passed | Built Web with a retained CPU tutorial: recover filtered selection, focus its card at 320px, reload and keyboard-jump, open the original calibration; no browser writes or new Runs, no active leases |

## Next / open issues
Showing a hidden setup explicitly clears search/classification/evidence filters and scopes to its registration; ordinary Jump and matrix-to-card navigation retain filters.
