# Load only the detail needed to confirm Job removal
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Show the existing confirmation promptly even for large batches.

## Changes
Request the same table projection used by bench show before prompting. Preserve the Trial count and all Run IDs across previous attempts and scorings. Keep the write path unchanged. Shorten the selective rescore help so the lookup command fits on one line.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Read-only CLI | before and after | passed | For 1,024 synthetic Trials in batches of 256, the median time to reach the noninteractive refusal fell from 2,921 to 800 ms. Peak RSS fell from 456 to 144 MiB. Output matched. |
| Prompt and request comparisons | working tree | passed | 600 cases across both trees covered typed confirmation, rejection, JSON, older daemons and retained attempts. The test intercepted all write requests before sending them. |

## Next / open issues
The daemon still checks the full records.
