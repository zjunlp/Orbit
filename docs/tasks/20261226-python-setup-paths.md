# Keep the Orbit CLI available when installing the Python SDK
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let new users find the [pip instructions](../guide/index.html#start-install) and
[read a report](../guide/index.html#sdk-read) when the CLI and SDK use separate interpreters.

## Changes
- Match Python and virtual environment searches to pip. An explicit installer name takes priority.
- Preserve Python 3.10+ for the CLI. Recommend 3.11+ for a shared environment. For separate
  environments, keep the CLI active and run the SDK with the project interpreter.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Initial reproduction | before changes | failed | The only result for `venv` was Harbor. Activating a second environment removed the CLI from PATH and the SDK could no longer start it. |
| Temporary virtual environments | working tree | passed | Ran the documented creation command. With the 3.10 CLI environment active, a 3.11.0rc1 interpreter under a path containing a space found the same CLI and SDK source. Used the local wheel launcher, a host Node stand-in and SDK source on PYTHONPATH. |
| Offline Chromium | working tree | passed | Both languages, installer search, copied commands, SDK link, small screens and enlarged text. |
| Web types, Biome and documentation links | working tree | passed | Six documentation tests. |
| Registry installation and evaluation | working tree | not_run | No downloads, package builds or workloads. |

## Next / open issues
The SDK installation command needs pip in the project environment.
