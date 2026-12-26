# Recover interrupted lock publication and keep retries read-only
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid repeated writes while another process holds a lock and recover a confirmed second name left by an interrupted publication.

## Changes
Check the live owner before staging. The exclusive link arbitrates simultaneous claims. During stale lock recovery, only discard a matching private UUID staging name with the same file identity and exactly two links.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Startup, lock and storage tests | working tree | passed | 112 tests including real subprocesses, competing reclaimers, uncertain files and a changed home. |
| Interrupted publication | working tree | passed | Injected exits during daemon, CLI startup and configuration lock publication. Recovery removed confirmed pairs and preserved independent files. |
| CLI contention | working tree | passed | While an owner held the lock, the waiting CLI created zero staging files over five seconds. It created one after release. |

## Next / open issues
Unpublished files without evidence tying them to the old owner are preserved.
