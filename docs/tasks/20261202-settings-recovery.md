# Recover settings lists and keep configuration controls readable
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make credential and notification configuration lists distinguish loading, failed reads and empty
results, recover without reloading the page, and remain usable on small screens. Continue the
broader resource, benchmark, RSI and Web usability review.

## Changes
- Reuse existing HTTP reads/useAsync for independent list refresh/retry, abortable reads and dated retained data after failure. Empty results appear only after successful reads.
- Replace wide credential/notification tables with responsive configuration cards, wrapped public details and specifically labelled actions. Masked secret/destination shapes remain unchanged.
- Show Agent test feedback and its Run link inline; retain existing explicit test/delete behavior. Notification cards expose already-available connection and paired-user counts.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial regression | `380afd8` + browser case | failed (expected) | Synthetic notification read failure remained hidden instead of appearing as a retryable error |
| Settings browser workflows | working tree | passed | Real Chromium with explicit API/test replies: independent recovery, held refresh, dated retained lists, successful empty refresh, Agent result details/Run link, keyboard access and 320/390/1024 px light/dark layouts. Screenshots reviewed; no actual Agent or external notification calls |
| Initial real-daemon assertion | working tree | failed | Test expected only a webhook origin; the established public mask also contains a shortened suffix. Corrected assertion to the actual public field and retained checks that full private values are absent |
| Real daemon read-only Web check | final working tree | passed | Built Web against real isolated daemon; disposable invalid placeholders, masked profile/destination display, changed and removed configurations, 320/1200 px layouts; no browser mutations, Runs, Agent tests or notification sends |
| `pnpm verify` | working tree | passed | Format/lint, types, boundaries, 1,979 tests passed (49 scripts + 1,534 Orbit + 396 Web), 54 conditional skips and production builds |

## Next / open issues
Continue resource-sizing evidence review. List timestamps
describe receipt time; they are not background synchronization or a guarantee that a credential works.
