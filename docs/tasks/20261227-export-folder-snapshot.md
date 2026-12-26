# Keep folder names consistent throughout a review export
branch: fix/review-recovery · status: completed · updated: 2026-12-27

## Goal
A concurrent folder move must leave a Job and its Runs together in the review copy.

## Changes
Capture each member’s logical folder with its ID and creation time. Use that folder in the index and exported records. Recheck the live identity and scope immediately before reading a member.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Root and subtree moves | 72096d6d | failed | Both copies combined folder names from different points in time. |
| SQLite and export checks | working tree | passed | Both moves preserved the original names in the copy and the new names in the database. Records removed, replaced or moved out of scope before their turn were skipped. |

## Next / open issues
A review export is still assembled one record at a time. Use the stopped-home backup procedure for a full restore.
