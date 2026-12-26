# Record the native process identity before executing its command
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Prevent a detached command from outliving its lease when SQLite cannot save its PID and
start time. Recovery previously treated the missing identity as proof that nothing ran.

## Changes

- The shell waits on a pipe until the daemon commits the Run identity and started event.
  EOF closes the wrapper without executing the command or creating exit evidence. The
  command still receives `/dev/null` on stdin. No extra files or schema changes are needed.
- Recheck the saved identity and active lease if a listener fails after commit. Respect a
  stop request during handoff. A rejected write closes the pipe and waits for wrapper exit
  before normal failure handling. A persistent outage leaves the lease held for recovery.
- Check the log descriptor before both startup writes and child output. Refuse redirected
  files. A failed diagnostic append cannot interrupt finalization.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Failed identity write and recovery | before fix | failed | SQLite page limits and read-only mode left an untracked command and a released lease after recovery. Process and Docker calls were explicit doubles. |
| Process launch, recovery, cleanup and paths | working tree | passed | 102 tests across ten suites. New cases used real Linux shells and temporary SQLite, including a full-page failure, a read-only database, cancellation, a failing listener and linked logs. Docker and sampling used doubles. |
| Parent exit during startup | working tree | passed | Exiting an isolated Node parent before handoff left no live process group, command marker or exit code. |
| Static checks | working tree | passed | Orbit TypeScript and focused Biome checks. |

## Next / open issues

This protects new launches. Older records cannot identify a process whose PID was never
saved. The focused checks used synthetic commands without external accounts or containers.
