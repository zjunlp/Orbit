# Ignore hidden source fields when only baseline methods remain
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Allow switching to Oracle or Empty after starting to enter a source version.

## Changes
Read lineage only for configurations it can describe. Preserve the draft when returning to the original method.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | working tree | passed | Synthetic HTTP. Both baseline methods allowed configuration checks and Oracle submitted without lineage. Restoring External preserved the previous version and notes. |
| Differential checks | working tree | passed | 4,800 input combinations and 8,928 independent comparisons changed only the hidden-field case. 67 tests and the compatibility browser suite passed. |

## Next / open issues
Visible invalid versions still require correction.
