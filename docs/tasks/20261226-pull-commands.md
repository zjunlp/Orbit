# Preserve dataset selections in experiment setup
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let users run the exported pull commands on another node with the recorded inputs.

## Changes
Pass the saved checksum for a direct file and omit the unsupported version suffix. Keep Hugging Face include patterns, resolved repository commits, catalog versions and local names. Share the existing shell argument formatter between exported commands, Web and Docker.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Installed CLI and isolated daemon | before and after | passed | The original file command failed with an unsupported version. All five updated examples passed pull previews without creating Runs. |
| Dataset resolution | working tree | passed | All 67 catalog versions matched their original resources. An independent offline comparison covered 80 direct and catalog inputs with the actual command parser and a simulated preview. |
| Focused suites | working tree | passed | 129 Orbit and 12 Web checks, TypeScript and dependency boundaries. |

## Next / open issues
These checks did not fetch external data. Gated downloads still require the owner's access.
