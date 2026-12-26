# Share concurrent image builds and close cancelled image commands
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid duplicate Docker builds for identical queued Runs. Stop unused image commands
before their owner finishes cleanup or a new daemon takes over.

## Changes
- Share the in-flight build on a daemon for matching, fully reviewed inputs. Keep
  the Docker output on the owner's Run and recheck each waiter's context separately.
- A waiting Run can leave immediately. Keep the owner's files leased until Docker
  closes. Interrupt the CLI process group on final cancellation, timeout or shutdown.
  Ignore a cancelled command's success or failure when deciding the Run outcome.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Preparation and recovery | working tree | passed | Four suites, 54 tests with Docker doubles, including shutdown, changed inputs, retry and independent cancellation. |
| Command lifecycle | working tree | passed | Twelve temporary SQLite cases with CLI doubles. No leftover build staging. A separate helper process stopped writing after timeout. |
| Local daemon, CPU Docker | working tree | passed | Three simultaneous submissions went from three builds and IDs to one. Single paired sample 30.4 to 14.7 s. Three more groups cancelled the owner, one waiter or everyone. All leases released, no remaining labelled images. |
| Opt-in Docker suites | working tree | passed | Four snapshot and build cases including queued twin submissions. Eleven submission, permissions and process cleanup cases on the local CPU host. |

## Next / open issues
No prefetch or cross-daemon sharing. Remote registry transfers have not been tested.
