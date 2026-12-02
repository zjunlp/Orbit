# Load Web pages on demand
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Reduce the code downloaded and evaluated when opening Orbit, while keeping navigation and
recovery usable if a page loads slowly or its files cannot be fetched. Continue the broader
review of resource efficiency, benchmark usability, RSI and Web design.

## Changes
- Replace eager route imports with React lazy imports and a visible loading state inside the existing page boundary.
- Keep navigation available during loading and provide explicit reload recovery for failed page downloads; ordinary render-error retry remains separate.
- Declare shared page styles explicitly, move resource warning/report styles to their owners, and move calibration status into the existing benchmark helper so Overview does not load the catalog editor.
- Add an opt-in built Web browser check against a real isolated daemon; only slow/failed asset downloads are intercepted.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial build baseline | `1eb1d0a` | passed | All page code in one 1,036,877-byte JavaScript asset (300,189 bytes gzip) |
| Production build and initial requests | working tree | passed | Initial Overview requests total 290,929 JavaScript bytes, about 72% smaller; unopened Evolution, Trial, trajectory, New Evaluation and Run detail code is deferred. Asset bytes, not load-time measurements |
| Initial browser regression | working tree | failed | Test selectors expected non-existent Evolution/Agents headings; corrected to actual navigation/title. No product failure inferred from those timeouts |
| Built Web browser regression | final working tree | passed | Real daemon/Chromium; no page errors or API mutations; screenshots reviewed; 22 routes/subviews, back/refresh/search, mobile layout, direct-entry styles, slow download/navigation and failed-download reload |
| `pnpm verify` | final working tree | passed | Format/lint, types, boundaries, 1,979 tests passed (49 scripts + 1,534 Orbit + 396 Web), 54 conditional skips and production builds |

## Next / open issues
Continue the broader usability audit. Browser data comes from a real isolated daemon;
no experiment, GPU workload or model call is submitted. Long-lived tabs after deployment can need
an explicit reload when old chunk URLs disappear; the page error keeps this action available.
