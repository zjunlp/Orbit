# Keep temporary environment files in the original Orbit home
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Prevent a replaced state or temporary directory from receiving credentials or having unrelated
files removed. Keep process inputs available while the process group still needs them.

## Changes

- Check the daemon's home and temporary directory identities before creating or removing inputs.
  Bind a missing temporary directory when the first private input creates it.
- Create process inputs exclusively after checking declared inputs and the lease. Preserve the
  handoff path. A comment records the Run and file identity so a copied file is left alone.
- Recover an older unmarked input only when both handoff records agree and the single value
  matches a known credential. Unknown files stay in place with a diagnostic and cleanup pending.
  Docker child cleanup still runs. Runs without an auth profile skip process input removal.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Isolated reproduction | before fix | failed | An unauthenticated process deleted an unrelated file. Docker startup accepted private input after replacing either the home or temporary directory. |
| Focused tests | working tree | passed | 141 tests in 15 suites, including real temporary files and Linux process groups. Ownership checks used synthetic values and explicit Agent, spawn and Docker doubles. |
| Python handoff | working tree | passed | The packaged Harbor connector read a marked input written by Orbit, preserving an embedded equals sign. Harbor base classes were doubles. |
| Formatting, types and boundaries | working tree | passed | Biome on edited files, Orbit TypeScript and workspace dependency checks. |
| Real Docker | working tree | passed | Two offline CPU checks with command user isolation, separate synthetic model and grading variables, and temporary file cleanup. Four Run submission checks covered daemon restart and damaged profiles. |

## Next / open issues

Restore the original directories or credentials for a retry. Inspect unverified legacy inputs
before deciding how to handle them. No real credential or external Agent was used.
