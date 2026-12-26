# Recheck evaluation deletion against the confirmation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a new verifier or an adopted retry when a user confirms an older list of Runs.

## Changes
The typed CLI prompt and evaluation view count distinct Run references across attempts
and scores. They send the IDs and Trial count to a dedicated POST route. The daemon
compares membership and the supplied count before starting removal, without yielding
between the check and the database transaction. A conflict returns 409. The workbench
reloads the evaluation and asks for a fresh review. Explicit non-interactive deletion
keeps the original DELETE request.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local daemon and client | working tree | passed | Synthetic process adapter. After a rescore, missing, extra or substituted IDs and a wrong Trial count preserved the Job and all three Run directories. The same set in a different order succeeded. |
| CLI | working tree | passed | A client double checked two Trials sharing current and previous Runs, typed confirmation and explicit non-interactive deletion. |
| Chromium | working tree | passed | A simulated 409 during confirmation refreshed the detail view and blocked the stale dialog. A new confirmation included the new verifier. |

## Next / open issues
The list includes references to historical Runs whose directories may already be missing.
Only references and the optional Trial count are compared. Changes to notes do not affect the scope.
