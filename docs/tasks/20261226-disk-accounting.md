# Reliable Run and checkpoint size measurements
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Prevent unreadable or redirected directories from leaving permanent partial Run sizes or passing a checkpoint size check.

## Changes
- Count logical bytes under open directory descriptors. Read names losslessly, never follow child links and recheck directory identity and change time. Drain at most 32 metadata reads per batch before closing the parent.
- Return null only for an initially missing root. A failed scan leaves the Run size unknown for the next startup. Other Runs can still be measured and release of a cleaned lease remains independent.
- Checkpoint capture stops on measurement failures. A missing staged checkpoint gets a distinct failure reason.
- Ignore scan failures after the corresponding Run has been deleted. Keep warnings for records that still need a measurement.
- Start the optional scan after yielding. Inspect at most 512 rows between yields, newest row IDs first.
  Skip gaps from deletion. Release each SQLite cursor before starting filesystem I/O.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Temporary Linux directory with 13 bytes | before changes | failed | Denying access to a child returned 4 bytes. Replacing the child with a link after listing the parent returned 5,004 bytes including an outside file. |
| Same fixture and repeated permission failures | working tree | passed | Both failures refused a total. A separate 32-failure loop left no directory descriptors open. Restoring access allowed a fresh measurement. |
| Temporary directory with 10,002 file names including hard links | working tree | passed | Correct 40,013 logical bytes. Median of three scans fell from 460 ms to 112 ms on this fixture. |
| Records, cleanup, checkpoint, state integrity and remote benchmark tests | working tree | passed | 102 tests. Real temporary files and SQLite, injected failures and explicit Docker and transport doubles. |
| Orbit package typecheck and focused Biome | working tree | passed | No generated build output. |
| Concurrent deletion | before fix | failed | Removing a Run between listing and opening its directory produced a storage warning for a record that no longer existed. |
| Concurrent deletion, permission failures and checkpoint scans | working tree | passed | 79 tests. A deleted Run no longer warns. A retained Run with an unreadable file still warns and can be measured on retry. |
| Startup scan and shutdown | working tree | passed | Six targeted checks covered sparse row IDs, missing legacy fields, remote records, read-only state, deletion and shutdown between pages. |
| Daemon and HTTP with synthetic history | before and after | passed | 100,000 completed Runs and 100,000 completed Trials. Median startup after warmup fell from 774 to 292 ms. All 196 pages completed. Concurrent Run reads took under 10 ms in this fixture. No new indexes or schema upgrade. |

## Next / open issues
Existing non-null sizes are left intact. Measurement assumes settled output. Concurrent in-place edits can still change individual file sizes during a scan.
