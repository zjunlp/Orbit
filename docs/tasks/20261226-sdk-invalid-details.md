# Include the affected Trial and a follow-up command in SDK evaluation errors
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let a caller inspect an invalid evaluation without catching the exception just to read a Job ID.

## Changes
Report the first invalid Trial, its task and method and the recorded failure category. Name cancellation separately. Use the known Job ID to suggest the CLI detail command. Keep exception attributes, result objects and diagnostic mode unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SDK, CLI and local HTTP | working tree | passed | Synthetic SQLite evaluations with 3 and 43 Trials. Confirmed the first failure, unchanged number of calls, retained ticket contents and diagnostic results. Ran the suggested detail command. |
| SDK checks | working tree | passed | 528 comparisons. Existing tests passed on both code lines with Python 3.13, and the isolated suite also passed on Python 3.11. |

## Next / open issues
The error highlights the first invalid Trial. The detail attribute retains all Trials.
