# Scan task names without allocating an array per ID
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Speed up large task files in the CLI, daemon and browser.

## Changes
Use one dependency-free character scan for ASCII controls in identifiers. Preserve the existing input sizes, trimming rules and error messages.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Input comparison | before and after | passed | All UTF-16 code units and 262 file inputs agreed. Independent comparison also covered C1 controls, surrogate pairs and long strings. |
| Production Chromium | before and after | passed | Synthetic HTTP responses. For 100,000 long task names the median synchronous click time over 11 repetitions fell from 171.6 to 108.1 ms on Continue and 388.2 to 335.2 ms on Check configuration. |
| Related checks | working tree | passed | 162 Orbit tests, 47 Web tests, types, build and the task file browser suite passed. |

## Next / open issues
The Web and CLI retain their pre-existing length handling for identifiers containing supplementary characters.
