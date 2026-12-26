# Associate credential test results with the current profile
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid showing an earlier test as the result of a different profile that reused its name.

## Changes
Discard local test state when the profile update time changes. Only read test evidence for current profiles and Runs submitted since the last update. Skip listing auth test Runs when no profiles exist.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Browser with simulated responses | working tree | passed | Replaced profiles no longer inherited previous results, errors or busy state in five cases. Late responses could not replace a newer result in two viewports. Refreshing the same version kept the result. |
| Catalog and isolated CLI | working tree | passed | 48 synthetic comparisons and 224 independent cases checked profile and Agent evidence. A real CLI and local daemon moved a synthetic profile between two Agent definitions with no login or Runs. |
| Focused suites | working tree | passed | 151 tests passed across auth, Agent, daemon and benchmark service suites during development. |
| Empty profile benchmark | before and after | passed | The history lookup with 100,000 synthetic Runs on SQLite fell from 27 ms to below 0.1 ms with empty Agent and profile lists. |

## Next / open issues
A refreshed login also updates the profile timestamp. Earlier tests remain available in Runs and no longer represent the current configuration. No external model or login was tested.
