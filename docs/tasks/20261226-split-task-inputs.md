# Avoid reading task file trees for a split
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep creating a frozen split proportional to its task listing and settings.

## Changes
Use the adapter listing without a content review for split generation. Preserve the supported population, labels, settings, Git source and seed. Submission still reviews the content.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Real daemon and CLI | before and after | passed | On 250 synthetic Harbor tasks, all four files matched byte for byte for six seeds. Median split time fell from 1238 to 1058 ms across five measured pairs. |
| Independent review | working tree | passed | Six synthetic cases with missing and changed declared inputs matched. Later submission still detected changed inputs and task membership. |
| Focused validation | working tree | passed | 191 tests across six suites and TypeScript passed. |

## Next / open issues
This applies only to partition generation. Fetching an input digest still reads the declared content.
