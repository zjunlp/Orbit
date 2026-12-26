# Wait for evaluation cleanup without polling every Run
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep `bench wait` and `bench submit --wait` practical for evaluations with thousands of
Runs. Preserve the final JSON, prior attempts, cleanup errors and lease checks.

## Changes

- Read only Job state while running. At completion, check each distinct Run referenced by
  Trials, previous attempts and scoring history. Check active leases independently.
- Report missing records and failed cleanup. Return the normal detail only after release.
  No polling path submits work or modifies reports.
- For older daemons returning full details, limit concurrent Run requests to eight. Reject
  mismatched responses and keep the existing retry limits.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local HTTP and SQLite | before fix | failed | A running and then finished synthetic Job with 250 Trials and 250 Runs needed 252 requests. The first response used 88,641 bytes. |
| Local HTTP and SQLite | working tree | passed | The same two polls needed two requests with a 34-byte initial response. At 5,000 Trials the final response still contained all results. No real execution. |
| CLI and daemon routes | working tree | passed | 54 checks across three suites. Real SQLite and request handlers plus explicit legacy client doubles. Covered missing history, held leases, cleanup failures, mismatched IDs, retry limits and exit codes. |
| Installed CLI | working tree | passed | After a real offline CPU calibration, rescoring and daemon restart, the installed package returned all finished Trials with cleanup confirmed. |

## Next / open issues

The response with final details scales with the number of Trials. Report availability is
separate from execution and cleanup.
