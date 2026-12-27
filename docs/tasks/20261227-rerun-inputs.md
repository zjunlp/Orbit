# Validate experiment reruns and evidence task lists before connecting
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Prevent misspelled submission fields or corrupted task names from changing which trials a command addresses.

## Changes
- Check each rerun submission for unknown fields using the direct submission guard. Leave adapter options and export metadata extensible.
- Warn when a CLI method inherited the recorded model from its profile. Preserve the original adapter command and use strict identity checks for reproducibility.
- Apply the same field checks to HTTP preflight and submission before querying the adapter. Check each method including entries from `--methods-file`. An already accepted request keeps its original receipt.
- Share the CLI file and standard input reader. Keep existing command limits and reject invalid UTF-8 and non-regular experiment and task files.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Misspelled task field | pre-fix fixture | failed | A two-task fixture selected both tasks during check and submission after tasks was changed to task. No workload ran. |
| Invalid text and named pipes | pre-fix fixture | failed | Both commands decoded replacement characters and waited on named pipes without writers. |
| Profile defaults | working tree | passed | Changed the model in a synthetic profile. Ordinary reruns used the new default and strict checks rejected the change. Explicit models did not trigger the warning. |
| CLI files and submission tests | working tree | passed | An unknown rerun field was rejected before a daemon lookup. Invalid task IDs and named pipes failed locally. Matching JSON, YAML and explicit options were accepted. |
| Built CLI and real CPU Docker | working tree | passed | Exported a calibration to JSON and YAML. File and stdin checks matched its tasks. Misspelled input left a stopped daemon stopped, with only the original Job retained. |
| Direct HTTP requests with a synthetic adapter | working tree | passed | Misspelled task, method and digest fields returned 400 for both endpoints without adapter calls or receipts. Explicit and implicit selections produced one and two Trials. Execution was disabled. |
| Real CPU Docker and native Agent version | working tree | passed | The candidate bundle matched byte for byte. Verified retries, restart and rejection of a changed source while queued. Used fixture authentication and no model calls. |

## Next / open issues
The CLI validates the whole export before selecting jobs. Use a dash to stream a configuration through standard input.
