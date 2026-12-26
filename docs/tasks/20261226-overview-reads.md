# Independent Overview reads
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Show available Run activity while unrelated catalogs or evaluation summaries are slow or unavailable.

## Changes
Render each section when its inputs are ready. Keep unknown counts distinct from zero, wait for evidence before reporting inactivity and cancel outstanding catalog reads on navigation.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with simulated responses | before and after | passed | Hung and then failed each of four requests separately at 320 px. A queued Run remained visible in all four cases, up from zero. Only the failed request retried. |
| Web tests | working tree | passed | Covered pending evaluations, failed reads and recovery. |

## Next / open issues
No remote service outage was induced.
