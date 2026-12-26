# Commit retry adoption and removal together
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep the original results and files available when a merge cannot finish. Check shared
evidence once per Run, even when many Trials refer to the same solve.

## Changes
- Verify the complete owner set on preview and apply. Reject conflicting record identities
  and attempts to change a Trial's Job through an ordinary update.
- Commit the adopted results, obsolete metadata removal and report request together.
  Publish the new revision and clean the disk only after commit.
- Stream Job deletion inputs, reuse Trial writes and pin report revisions from the index.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Rollback | before fix | failed | A foreign history link or SQLite delete failure could consume the donor before returning an error. |
| Run, Job, report and history tests | working tree | passed | 418 tests. Temporary SQLite and files, injected write failure, successful retry of the original preview, four inconsistent record cases, missing legacy attempts and cross-Job ownership. |
| Local SQLite | before and after | passed | 4,096 synthetic Trials in groups of 64. Seven warm writes had median times of 144 and 106 ms. Fresh statements per write fell from 4,098 to zero. The preview digest matched without reading a full report. |

## Next / open issues
Filesystem cleanup remains a separate operation. See [remaining files](../guides/local-data.md#when-a-deletion-leaves-files-behind).
