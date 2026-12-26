# Protect another Run’s main container during service cleanup
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Handle older images that supplied a second ownership label.

## Changes
List full container IDs and encoded Run labels in one Docker call. Check saved IDs and verified in-flight creates before collecting, stopping or removing process children. An unresolved owner defers cleanup and retains the lease.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| SQLite with simulated Docker | working tree | passed | A second Run with a saved or pending main ID was protected. A transient inspect failure deferred the batch and a retry released only the completed Run’s lease. |
| Real CPU Docker | working tree | passed | Three containers shared one parent label. Cleanup removed the inherited-label sidecar and ordinary child while the other main kept running. The Run records were synthetic. |

## Next / open issues
Keep both ownership checks when reading historical resources. New containers clear inherited ownership labels.
