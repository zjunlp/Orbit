# Run catalog and conversation browser checks independently
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Run the four synthetic Chromium suites from a clean checkout without reserving fixed ports, starting a daemon or adding test pages to the release.

## Changes
The suites use a temporary loopback Vite server with its own cache and no daemon proxy. Each keeps screenshots in a separate temporary directory. `ORBIT_WEB_URL` and `ORBIT_BROWSER_OUTPUT` override the workbench and output locations. The async hook probe always uses local test sources. Browser CI runs all four suites in sequence.

The conversation check also records window errors that Chromium omits from Playwright's `pageerror` event. Both virtual lists now apply resize observations on the next frame when search results or responsive layouts change.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Web typecheck and Biome | working tree | passed | Four scripts, shared helper and package scripts |
| Chromium with synthetic APIs | working tree | passed | Catalog, comparison, registration and conversation took about 45 seconds total locally, including startup. All 13 screenshots were retained. |
| Production preview override | working tree | passed | The conversation suite ran all 12 checks. The preview received product requests only. The async probe remained outside the build. |
| Failure cleanup | working tree | passed | A missing executable and a deliberate assertion left no listening server or Vite cache. The failure screenshot survived. |
| Conversation search | working tree | passed | 11 unit tests and 12 Chromium checks on both development and production builds. On 1,000 synthetic turns, 16 jump and search cycles went from 8 resize errors to 0. Twelve further cycles at six widths from 320 to 1540 px reported no errors. |

## Next / open issues
Hosted CI duration depends on runner resources. These suites do not validate real registrations or backend execution.
