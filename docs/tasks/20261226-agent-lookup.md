# Resolve one Agent without sorting and parsing every definition
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep setup responsive when a plan has many methods or custom definitions.

## Changes
Look up the built-in seed or user definition by name and parse just that result with the same helper used by the catalog. Keep file change detection, full registry validation on reload and independent returned objects.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Synthetic registry | before and after | passed | Measured configuration checks and revision resolution with 128 methods, 64 custom definitions and simulated authentication. Median across five interleaved measurements fell from 211 to 13 ms. |
| Focused checks | working tree | passed | 73 tests and 336 independent comparisons covered overrides, version pinning, reloads and object isolation. |
| Real host CLI probes | working tree | passed | Queried Codex and Claude Code with an isolated Orbit daemon and empty home. Both check and show returned matching versions and built-in definitions. |

## Next / open issues
No model invocation or account login was performed.
