# Validate local paths before creating Orbit state
branch: fix/orbit-continuity · status: completed · updated: 2026-12-27

## Goal
Keep failed setup commands from registering the working directory or leaving an empty home.

## Changes
- Reject explicit empty path arguments in configuration, dataset registration, benchmark setup, Run and sweep options, and trajectory export. Preserve omitted defaults and explicit `.`.
- Check access to the chosen data directory before creating the configuration lock. Recheck when saving.
- Reject a home or new data path when following a symbolic link before `..` reaches a different parent. Leave saved settings unchanged.
- Resolve the physical parent in the first CPU tutorial so a symlinked home works with the existing creation rules.
- Check the parent of a missing data root before creating or migrating state. Keep offline configuration reads and existing read-only disks available.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and temporary homes | 02c80f89 | failed | An empty dataset path registered the working directory. Selecting a read-only disk created empty parent directories. |
| CLI and storage tests | working tree | passed | Invalid inputs created no state. Restoring write access allowed a successful save. |
| Parent selection | working tree | passed | Relative, absolute, home-relative and environment paths reject ambiguous parents. Ordinary parent steps and equivalent links retain their behavior. |
| State location | before | failed | Five ambiguous home settings silently created configuration under the lexical parent. |
| State location | working tree | passed | Relative and absolute home overrides and the default HOME reject ambiguous parents before writing. An explicit location still takes precedence. |
| Built CLI and real daemon | working tree | passed | Four ambiguous spellings and three environment entry points created no state. Two restarts kept the chosen path. Shutdown still worked with an invalid override. |
| Published CPU example commands | working tree | passed | Real daemon and CPU Docker with a temporary symlinked home containing spaces. Registration and calibration succeeded. Repeated initialization preserved the existing example. |
| Startup with a read-only mount | working tree | passed | Real CLI and synthetic v16 database. Failed startup left no new home, no backup and no migration. Existing paths and inspection commands remained usable. |

## Next / open issues
Empty ORBIT_HOME and ORBIT_DATA environment variables retain their previous meaning.
