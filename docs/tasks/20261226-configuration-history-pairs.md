# Skip Trial details when configuration history has no other revision to compare
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep repeat runs of an unchanged configuration inexpensive to review.

## Changes
Within matching evaluation conditions, look for a change in revision or exact identity per method. Retain comparison records for explicit parents, including parents across method names, and for incomplete revision metadata.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local HTTP and SQLite | before and after | passed | Two synthetic Jobs, 4,096 ordinary Trials, unchanged configuration. Detail rows read fell from 4,096 to zero and median time from 54.5 to 4.3 ms. With different revisions the median was 51.6 ms in both versions. |
| Independent comparison | working tree | passed | 2,500 mixed histories with 3,443 paired results and 768 cases over SQLite fixtures. The returned histories were unchanged. |

## Next / open issues
The summary and any applicable published report are still read.
