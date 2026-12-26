# Use the SDK default command in HarnessGrad and FlashRSI
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Open the Orbit CLI from Python integrations without activating the virtual environment first.

## Changes
Pass a CLI override only when configured. Keep folder, work root, explicit paths and command prefixes intact.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Framework suites | working tree | passed | 48 HarnessGrad tests and 37 FlashRSI tests at the documented revision. |
| Installed CLI | working tree | passed | 16 local CLI calls against a read-only HTTP service with synthetic catalogs. Checked older SDK defaults with an activated environment. |

## Next / open issues
SDK versions without virtual environment discovery still need the CLI on PATH or an explicit command.
