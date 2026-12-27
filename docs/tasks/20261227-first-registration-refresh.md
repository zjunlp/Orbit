# Recover an open evaluation form after first registration
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Continue evaluation setup after a benchmark is registered in another tab or the CLI.

## Changes
- Reuse the first-registration focus listener on the empty launch form and provide an explicit reload button.
- Confirm before replacing a different, unsaved definition with a tutorial. The Import definition tab retains the draft when the user cancels.
- Keep registrations discovered by a task retry in the form. Refresh compatibility, Agent and profile checks for a previously missing environment without freezing an empty selection.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Missing environment | pre-fix fixture | failed | A late registration returned usable tasks but remained unselectable. An early fix left a stale compatibility error. |
| Registration draft | working tree | passed | Chrome with synthetic HTTP at 320 pixels. After a failed check, cancellation preserved the name and environment. An unchanged tutorial continued without a prompt. |
| Chromium with synthetic HTTP | working tree | passed | Verified empty setup, registry failure, task and compatibility retries, a blocked Agent, field preservation and no writes. Covered 320 and 1280 pixels and a late response after switching environments. |
| Chromium with a loopback daemon and CLI | working tree | passed | The open form recovered both 404s after CLI registration at 320 and 1280 pixels. The synthetic Agent was blocked and then allowed after the fixture listing changed. No Jobs or Runs were created. |
| Web tests | working tree | passed | All 427 tests passed with type checking and the production build. |

## Next / open issues
A registry refresh does not submit an evaluation.
