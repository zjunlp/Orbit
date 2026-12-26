# Resolve registration paths consistently in benchmark preparation
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid planning a download when an explicit registration path expands to an empty string.

## Changes
Use the dedicated registration option for CLI help and translate the legacy setting to the same resolved path. A dedicated path still takes precedence. Direct API input with an empty legacy path fails the existing absolute-path check.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local CLI preview | working tree | passed | Relative paths, home expansion, spaces, equals signs, explicit priority and empty input. No Runs created |
| Command and planner comparison | working tree | passed | 925 valid calls across the catalog, including import-only routes, with an intercepted client |

## Next / open issues
These checks exercise planning only. They do not download upstream benchmark data.
