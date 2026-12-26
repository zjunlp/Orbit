# Validate numeric CLI arguments before submission
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Avoid silently changing the number of tasks, repetitions or minutes when a numeric
option contains a typo, fraction or exponent.

## Changes

- Validate the whole decimal argument and reject blank, non-finite and underflowing
  inputs. Integer options accept scientific notation when the exact value is a safe
  integer. A fractional value rounded to an integer by JavaScript still fails.
- Use the shared parser for counts, limits, revisions and Docker concurrency. Keep
  fractional CPU, storage and duration inputs, zero-page queries and `unlimited`.
- Reject nonpositive calibration timeouts and invalid wait durations before asking
  the daemon to start a Job. Keep existing range checks in the request schemas.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Commander with a submission double | before fix | failed | `--sample 2.5` requested two tasks, `--seeds 1e1` requested one repetition, `--timeout 1h` set one minute and `--timeout none` omitted the limit. |
| Same command paths | working tree | passed | Invalid input stopped before connection. Exponents and fractional values reached the double with the expected units. |
| Targeted tests | working tree | passed | 133 tests across ten suites, including CLI, evidence requests, history and policy calibration. The new cases use explicit API and configuration-write doubles. |
| Local CLI parser | working tree | passed | 16 invocations with trailing `--help` in isolated homes. Checked exit codes and confirmed no Orbit state was created. |
| Static checks | working tree | passed | Orbit TypeScript, dependency boundaries, Biome and diff checks. |
| Live submissions and Docker | working tree | not_run | Numeric parsing was checked without launching workloads or changing user settings. |

## Next / open issues

Duration and storage arguments still use the units named in the command help.
