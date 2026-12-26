# Run recovery, cleanup and registration across long histories
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Protect active Runs, checkpoint references and preparation or pull directories past 10,000 newer Runs. Keep cleanup retries independent of completed history.

## Changes
- Check active checkpoint references, writers and retained leases in SQLite. Reserve each canonical destination during asynchronous admission and release it on rejection.
- Snapshot starting and running IDs before recovery and reload each Run as needed. Include the remote sync status used to reopen legacy dispatches.
- Add a partial index for local terminal Runs awaiting cleanup to the v18 migration. Preserve retry eligibility for failed cleanup and lease-free cancellations.
- Query only successful, cleaned Runs missing their registration event. Share background and status work per Run, discard stale validation after shutdown and retry transient storage errors on status or restart.
- Keep the existing outcome events and registries. Reuse matching registrations on replay and prevent an older pull from replacing newer dataset provenance.
- Skip log and group lookups when no target subscribes. Wait for all group members to finish and fetch only the fields needed by the notification, with no history limit.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Group notifications | working tree | passed | A local delivery double waited for an older active member behind 10,000 successes, then reported the failure and all members. No messages left the test. |
| Older pull recovery | before fix | failed | Replay registered an older source over a newer pull with the same name and path. |
| Remote dispatch recovery | before fix | failed | 10,000 newer active Runs prevented a legacy sync from reopening. |
| History guards, Agent uninstall, state integrity, cleanup and remote records | working tree | passed | 88 tests including v16 backup, unindexed v17 compatibility and recovery below 10,001 active Runs. Used isolated SQLite and explicit admission, dispatch, transport and cleanup doubles. |
| Selected Run submission, dataset and preparation checks | working tree | passed | 11 tests including temporary loss of storage. Two loopback fixtures needed a rerun outside the restricted sandbox. |
| SQLite query plans | working tree | passed | Existing state and event indexes serve lookups. Cleanup used `runs_pending_cleanup`. With 100,000 settled fixtures, the same two local retries took under 2 ms versus over 120 ms in memory. |
| Orbit typecheck, focused Biome and module boundaries | working tree | passed | No new dependencies. |
| External downloads and Docker execution | working tree | not_run | These checks cover admission, registration and recovery without starting workloads. |

## Next / open issues
The index costs one scan during upgrade and maintenance on writes. Earlier v17 preview databases get a backup before adding the owner binding and any missing cleanup index. In-memory timings do not predict disk latency.
