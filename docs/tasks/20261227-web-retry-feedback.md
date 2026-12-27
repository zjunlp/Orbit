# Prevent duplicate Web retries
branch: refactor/orbit-smoothness · status: completed · updated: 2026-12-27

## Goal
Keep recoverable Web requests responsive and make in-flight retries visible without starting
duplicate work from repeated clicks.

## Changes
- Disable and label retry actions while their request is loading across workspace, Run, Trial,
  evaluation setup, report, trajectory and artifact views.
- Apply the same loading affordance to shared read-status, resource, placement, diff and guide
  recovery controls.
- Guard legacy trial configuration lookup so repeated clicks cannot start duplicate method scans.
- Finish the same feedback treatment for benchmark setup, catalog selection and resource metadata
  refresh controls.
- Cover the remaining benchmark-registration retry labels so all visible retry controls expose the
  same in-flight state.
- Expose log refresh state so manual log retries share the same in-flight guard and status label.
- Pass artifact loading state through Run and Trial views.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Biome | working tree | passed | Changed Web sources and overview test formatted and checked. |
| Web tests | working tree | passed | 56 files, 432 tests. |
| Focused Web tests | working tree | passed | Overview 11 tests, accessibility and log buffer 17 tests. |
| Web typecheck | working tree | passed | `tsc -p packages/web`. |
| Web build | working tree | passed | Vite production build. |
| Fresh-home config smoke | working tree | passed | `orbit config --json` created no state directories. |
| Repository `pnpm verify` | working tree | failed | Sandbox blocks `python3` with EPERM. In the upgraded run, the existing SDK test requires `asyncio.timeout`, unavailable on this machine's Python 3.10. |

## Next / open issues
The repository gate needs a Python 3.11 CI/runtime for the existing SDK test. No Web or TypeScript
check failed.
