# Run history after reconnecting
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep the Run list and details consistent when a browser misses events, another window deletes a Run or a large queue changes quickly.

## Changes

- Order concurrent reads by request start. A completed list can confirm a missed deletion even when the Run was never cached. A partial page cannot prove absence. Live updates and explicit deletions still take precedence over older reads.
- Copy the Run map on the first update after a list reader sees it. A burst can reuse that private copy until the next snapshot read. Individual Run listeners, transition notifications and logs still see every change.
- Surface disconnected streams and failed refreshes on the Run page with an in-place retry. If a concurrent refresh supersedes a note or cancellation reply and the current Run does not confirm it, recheck just that Run.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Store reproduction | before changes | failed | Both response orders resurrected a Run deleted offline. An older read suppressed a newer one. A burst of 100 updates, a later change and one deletion copied the list 102 times. |
| Two Chromium windows with native EventSource | before and after | passed | A temporary loopback fixture closed one stream and deleted the Run while its detail response was held. After reconnecting, the old build showed a finished Run on one page and an empty list on the other. Both now agree the Run is gone. |
| Production Chromium burst | before and after | passed | With 10,001 synthetic Runs and 500 events, full map copies fell from 500 to one. Local event dispatch took 475 ms before and 10 ms after. Chromium reported one 493 ms long task before and none after. |
| Production Chromium with simulated HTTP and events | working tree | passed | Run list, 17 Run read scenarios and note editing. Covered 320 px retry, comparison, pagination, cancellation, preserving newer edits and one targeted read per conflicting write. |
| Vite Run read script | working tree | passed | An earlier run stalled after detail navigation. Added a ten-second deadline to report missing fixture requests. The comparison case and all 17 scenarios passed on rerun. |
| Web typecheck, Biome, independent production build and Vitest | working tree | passed | 35 tests in five suites including snapshot immutability, visibility changes, pagination and cleanup. |
| Live workloads and daemon stream saturation | working tree | not_run | Browser checks used synthetic data. The native event stream test forced a disconnect on a loopback fixture. |

## Next / open issues

Reconnecting still requires a full list to recover missed events. A failed refresh keeps the last available data and offers a retry.
