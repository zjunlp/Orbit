# Separate previews from commands that change work
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Let readers inspect the proposed action before starting work, changing placement or
removing an Agent release.

## Changes

- Separate release installation and removal, rerun checks, submission, lookup and recovery.
  Show how to generate a request UUID with Python and check installed CLI capabilities.
- Separate observation from scheduling, placement preview from confirmation, and remote
  dataset registration from submitting a Run on the primary. Clarify disk and sampling checks.
- Update CLI help and cover the copy boundaries in the documentation tests.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI help and shell examples | 7e879065 + changes | passed | Checked 24 local help pages with a temporary home. Bash ran 19 examples with explicit Orbit and SSH doubles. Python generated a UUID locally. |
| Documentation and CLI tests | 7e879065 + changes | passed | 22 tests, Orbit type checking and Biome. |
| External integrations | 7e879065 + changes | not_run | No SSH sessions, package downloads, model calls or real submissions. |

## Next / open issues

Release availability, installed command support and credentials depend on the execution node.
