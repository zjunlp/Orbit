# Bound delivery to stalled Run subscribers
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep an abandoned workbench connection from accumulating every subsequent Run snapshot.
Return timeout read failures to the waiting HTTP client.

## Changes

- Charge pending SSE writes by serialized size with a minimum cost per write. Allow one
  large snapshot and disconnect a subscriber that falls behind the 4 MiB queue budget.
  Other clients keep receiving ordered updates. The workbench refreshes on reconnect.
- Release wait timers and listeners before making the final state read in the HTTP handler.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Stalled consumer | before fix | failed | An unread response retained a subscription and about 81 MiB of additional heap after 1,200 synthetic changes. |
| Stalled consumer | working tree | passed | The in-process Hono replay released the subscription and measured under 1 MiB of extra heap after garbage collection. |
| Subscriptions | working tree | passed | Five checks repeated five times with an explicit event source. One active consumer received 110 ordered changes and a deletion while the idle consumer disconnected. The timeout read error returned HTTP 500. |

## Next / open issues

The queue budget measures pending payloads. It does not include buffers in browsers, proxies or the operating system.
