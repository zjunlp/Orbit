# Read each shared solve once when summarizing resource usage
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid repeated Run reads for episodes of a batch that has not finished.

## Changes
Within one usage calculation, distinguish an unread shared Run from an absent or unfinished one. Keep only finished Runs for the usage rows.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite and synthetic batches | before and after | passed | One active shared solve with 256 episodes needed one Run read instead of 256. Mixed batches of 518 episodes needed 65. Outputs matched for 170 randomized cases. |
| Usage checks | working tree | passed | 85 focused tests, Biome and package type checks. |

## Next / open issues
A new request reads the latest Run state. No consistent speedup for unshared tasks.
