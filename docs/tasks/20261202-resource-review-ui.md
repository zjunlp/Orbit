# Readable resource queues and reliable refresh feedback
branch: feat/rsi-workflows · status: completed · updated: 2026-12-02

## Goal
Make resource requests and holders usable on narrow screens, show service-container demand, and distinguish retained measurements from a successful live refresh.

## Changes
- Replace the horizontally scrolling queue with entries showing order, elapsed wait, required resources and linked scheduling reasons. Show active-lease fields vertically on mobile and wrap long Run names/IDs; GPU cards also fit a 320 px viewport.
- Show main and service-container requests, including independent GPU roles, additional shared-consumer budgets, physical filters and devices. Unspecified service CPU/RAM follows existing one-unit reservation defaults; no allocation decisions move into Web.
- Display initial and subsequent resource-fetch failures with retry; retain the last report with its time and keep a warning visible in the sticky toolbar. Pass the existing abort signal to the ledger request. Missing Run details remain explicit instead of being called another owner's Run.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial lint | working tree | failed (corrected) | Removed an unsupported aria-label on a generic span; native ordered-list content retains queue order. |
| Initial visual review | working tree | failed (corrected) | The inherited fixed table cell height clipped mobile lease text despite passing horizontal-overflow assertions. Corrected layout and added per-cell height/width checks. |
| Browser workflow and visual review | working tree | passed | Six groups in real Chromium with synthetic API/telemetry: first-load retry, shared GPU holders, main/service/shared-consumer requests and missing details, 320/390/900 px light/dark layouts with long names, retained-data refresh failure/retry, warm-environment GPU budgets. Reviewed screenshots; cells remain table-accessible. |
| Web typecheck | working tree | passed | Shared contract imports remain type-only; HTTP ledger accepts the existing cancellation signal. |
| Preliminary full verification | working tree | failed | Two command sessions ended with signal 143 after test/build completion output, without normal exit receipts; not accepted as completed verification. |
| Final supervised `pnpm verify` | working tree | passed | Normal exit 0; format, lint, types, boundaries, 1760 passed / 45 conditional skips, Web and CLI builds. |
| New real Docker/GPU execution | working tree | not_run | Presentation and HTTP cancellation only; scheduler/executor unchanged from the preceding real lease/queue checks. |

## Next / open issues
Full queues still render as one list; search/paging and worker-node overview layout remain follow-up usability work. No real multi-machine or model validation is claimed by these synthetic Web fixtures.
