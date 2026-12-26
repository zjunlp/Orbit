# Bound repeated resource sampling errors
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep failed resource history writes from filling the daemon log with a stack trace
for every active Run on every sampling interval.

## Changes
- Report the first write or transaction failure per window and suppress repeats across
  windows, final samples and shutdown. Remember one bounded message per sampler.
- Clear the warning after a nonempty flush succeeds, including transaction commit.
  Allow independent rows to succeed after a rejected sample if SQLite permits it.
- Discard failed readings at the end of the window as before. New intervals keep trying.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite page limit, 32 synthetic Runs and three windows | Before fix | failed | 96 repeated stacks added 101,408 bytes to the temporary daemon log. |
| Same local fixture | Working tree | passed | One warning added 1,045 bytes. After lifting the limit, the next window saved all 32 samples. Timers and resource probes used doubles. |
| Sampling suite | Working tree | passed | 10 tests including a deferred constraint failure at commit, isolated row rejection, recovery, empty windows and shutdown. |
| Invalid sampling settings | Working tree | passed | Three CLI startup attempts in a temporary home reported the invalid file, with no leftover locks or database. |
| Orbit typecheck and focused Biome | Working tree | passed | Checked source and tests. |
| Real workload or filesystem exhaustion | Working tree | not_run | Used temporary SQLite limits and synthetic readings. |

## Next / open issues
Missing samples remain gaps in resource history. Failed windows are never replayed as later readings.
