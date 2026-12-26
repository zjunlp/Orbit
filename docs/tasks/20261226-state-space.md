# Protect space for local state
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Protect SQLite writes when `ORBIT_HOME` and `ORBIT_DATA` use different filesystems.

## Changes
- Check the home filesystem in doctor and before accepting new Runs, worker requests and evaluation Jobs. Require 256 MiB available to the daemon user. Pause admission if space cannot be checked or the filesystem reports exhausted inodes.
- Share asynchronous readings for two seconds. Recheck before committing staged Runs or granting leases after slow probes. Keep the existing 5 GB output disk gate.
- Pause local and remote dispatch without writing a reason for every queued Run. Honor worker admission reports in placement previews and dispatch.
- Keep accepted request IDs readable. Defer new trial Runs until space returns. Cancellation, scoring and cleanup can continue. A shutdown during adapter work or preflight leaves open trials for restart.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| State space regression suite | working tree | passed | 12 checks including late failures, worker admission, shutdown and retry. Temporary SQLite with simulated filesystems, tools, adapters and launches. |
| 10 focused Orbit suites | working tree | passed | 302 checks including the state space suite, scheduler, cluster and evaluation recovery. Reran outside the sandbox because it blocked Node and tar subprocesses. |
| Focused Biome and Orbit typecheck | working tree | passed | Relevant source files and tests. |
| Real disk exhaustion | working tree | not_run | Deliberately avoided filling a filesystem. |

## Next / open issues
Free space can change after a probe. The threshold does not reserve storage or guarantee that outstanding writes will succeed.
