# Reuse a published revision across separate trial inspections
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Avoid decoding a large report for every trial opened in the same revision.

## Changes
- Reuse one immutable report for explicit revision reads when its JSON fits in 4,194,304 UTF-16 code units. Check that the revision still exists. Drop the reference on deletion or close.
- Keep independent copies for ordinary store callers. Bypass the cache during transactions. Load current Run state and evidence files for each request.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Separate trial requests | before | failed | Three inspections of one revision decoded the document three times. |
| Store and HTTP handlers | working tree | passed | Decoded once, detected a changed trajectory and kept writable copies independent. Covered rollback, deletion, reuse of a fixture ID and oversized reports. |
| In-process API timing | working tree | passed | 18 requests against a synthetic 10,000-sample report used one decode instead of 18. Median after two warmups fell from 59 to 1.7 ms. |

## Next / open issues
The first inspection still decodes the full document. The measurement excludes transport and browser rendering.
