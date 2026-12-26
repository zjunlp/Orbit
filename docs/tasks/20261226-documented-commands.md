# Keep setup commands safe to copy and repeat
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep first launch, preparation and repeated sweeps tied to the intended directory and Runs.

## Changes
- Check the effective [data path](../guides/local-data.md#before-the-first-launch) before starting the daemon.
- Separate [previews, preparation and follow-up commands](../guides/benchmark-resources.md).
  Use the same export directory for each Terminal-Bench pull and its subsequent checks.
- Use `sweep -w` in both READMEs to wait for the current batch even if an earlier sweep failed.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Storage example | working tree | passed | Source CLI in disposable homes. Verified a fresh path, a failed setting and an environment override. |
| CLI examples | working tree | passed | Parsed 12 commands with action doubles. Checked Bash syntax, three sweep parameters, the bundled HumanEval guide and preparation previews with local fixtures. |
| Documentation and group waits | working tree | passed | Checked local links and group behavior with explicit client doubles. |
| Live workloads | working tree | not_run | No daemon, network download, model or container required for the documentation checks. |

## Next / open issues
Use actual Harbor interpreter and export paths on the execution host.
