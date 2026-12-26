# Read a report history without loading every report
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep historical evaluations practical to inspect as the Trial count and revision history grow.

## Changes

- Add `GET /bench/jobs/:id/reports?view=versions`. Read the indexed revisions in order and project
  each uncached report into the shared metadata schema. Keep up to 256 committed summaries
  after each scan. Invalidate only the deleted Jobs. No database migration is required.
- Keep the CLI's JSON output and the full history API intact. Use the metadata view for the text table.
- Read the version list and selected revision independently in Web. Preserve a pinned report if
  the list fails. Only retry a missing revision when it appears or the user requests it.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Orbit | working tree | passed | 216 tests covering the real HTTP client and CLI, old responses, SQLite rollbacks, deletion, pending reports and adopted evidence. |
| Web | working tree | passed | 58 unit checks and three Chromium suites with explicit API fixtures. Covered gaps, stale responses, missing versions, retries, export and the old daemon response. |
| Built CLI and Web | working tree | passed | `test:browser:report-live` ran a CPU calibration with 12 isolated Docker Runs. Chromium requested the list once and each revision once. Both JSON downloads matched the CLI. |
| Cache rollover | working tree | passed | 78 focused checks. A second read of 260 revisions decoded four documents, down from 260. Removing another Job left the cache usable. |
| Synthetic local history | working tree | passed | For eight reports on 2,000 Trials, the encoded history was 5,347,782 bytes and the version list was 2,102 bytes. Checked the summaries against the full documents. |

## Next / open issues

The first read decodes uncached reports individually. Older daemons still transfer all versions.
