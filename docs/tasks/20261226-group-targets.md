# Resolve all Run IDs before waiting on or deleting a group
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Include failures beyond the newest 10,000 Runs and prevent deletion from an incomplete list.

## Changes

- Resolve the group through existing 500-row cursor pages before acting. Check membership,
  descending order, uniqueness and the page boundary. Probe beyond a short final page because
  older responses can omit the cursor. Deduplicate explicit IDs and group members.
- Keep text waits from retaining finished Run documents. Preserve the JSON array and exit status.
- Confirm the unique target count. Reject more than 5,000 targets before prompting to preserve
  the daemon's single deletion request and its checks across the whole selection.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Wait, list, submission and pagination suites | 7e879065 + changes | passed | 24 tests. Explicit CLI doubles cover a failure at member 10,001, malformed and interrupted pages, cancellation and deletion limits. |
| Local SQLite and HTTP handlers | 7e879065 + changes | passed | In-memory store with tied timestamps and a Unicode group. Resolved 10,001 members plus one extra ID across 22 requests. An exact 500 took two requests. The deletion validator rejected 5,001 IDs without a deletion service. |
| Code checks | 7e879065 + changes | passed | Orbit type checking, Biome, diff whitespace and local CLI help. |
| Live Runs and real deletions | 7e879065 + changes | not_run | Only isolated fixtures were used. |

## Next / open issues

Group operations use the resolved IDs. They do not subscribe to later submissions.
