# Run selections, stream recovery and batch actions
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Make the Run list and comparison stay consistent through filtering, updates and disconnection.

## Changes

- Keep selection and keyboard focus tied to Run IDs. Distinguish filtered Trial phases from
  work that never started. Indicate comparison limits and keep the chosen baseline in view.
- Retain the last successful snapshot on failed reads and provide retry. Update local rows
  after batch actions, bound cancellation concurrency and report partial failures.
- Resolve older evaluation groups beyond the first page. Retain cold metadata, rotate active
  history checks and allow explicit refresh. Page older configurations when copying a Job.
- Show Overview read failures. Confirm selections outside the current filter. Reuse comparison
  inputs so each Run needs a single detail read even when multiple metrics are selected.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Web tests | 7e879065 + changes | passed | 358 unit tests. Chromium with explicit API and event fixtures for Run reads, actions, metrics, history and trajectory export. |
| `test:browser:runs-live` | 7e879065 + changes | passed | Built Web, real isolated daemon and manual Runs. Disconnected the event stream, cancelled and deleted the fixtures, then verified the empty list over HTTP. |

## Next / open issues

Use Refresh runs to pick up external edits to older finished evaluations without a new Run.
