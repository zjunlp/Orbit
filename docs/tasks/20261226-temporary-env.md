# Temporary Docker environment files
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep private Docker inputs out of retained state after failures and daemon restarts.

## Changes
- Record startup before creating a private input. Keep each input only for the Docker CLI invocation that starts the main container or the after command.
- Create files exclusively with mode 0600. Check file identity before removal. On recovery and cleanup, only remove marked inputs matching the local Docker Run and phase.
- Preserve unrelated files, links, unmarked legacy inputs and process runner inputs. Retry filesystem failures before releasing the lease.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Reproduction | before fix | failed | A synthetic startup event write error left a private input after cleanup and Run deletion. |
| Nine focused Orbit suites | working tree | passed | 90 checks with temporary files, SQLite, synthetic values and Docker doubles. Covered launch failure, interrupted phases, cleanup retry, replacement files and links. |
| Focused Biome and Orbit typecheck | working tree | passed | Seven changed source and test files checked by Biome. |
| Real Docker | working tree | passed | Five CPU checks with the cached Python image. Checked the command account, separate main and after environments, and an empty private input directory after cleanup. |

## Next / open issues
Unmarked legacy files cannot be reliably distinguished from other local inputs. Orbit leaves them untouched.
