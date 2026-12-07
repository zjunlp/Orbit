# README agent support and project introduction
branch: docs/readme-agent-support · status: completed · updated: 2026-12-03

## Goal

Present Orbit as an open-source lab for self-improving agents and document the complete agent registry with accurate validation scope.

## Changes

- Align English, Chinese and npm introductions around running experiments, independent evaluation and reviewable evidence.
- List all 12 built-in agents, separating four host plugins, container validation and two native ATIF converters.
- Document registry inspection/custom definitions and compatible benchmark methods; correct stale dsh/pi execution claims in the plugin guide.
- Preserve the distinction between registered definitions and real validation, including the different pi packages used by host and container integrations.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Documentation against registry, CLI, converters and recorded checks | working tree | passed | 12 definitions; real-run records for Codex, Claude Code and dsh; native conversion for Codex/Claude Code |
| README registry/links and `orbit agent --help` | working tree | passed | Both tables match all 12 definitions, four plugins and two native converters; local links resolve |
| `pnpm verify`, first attempt | working tree | failed | Existing embodied adapter test could not import `websockets` from the host Python environment |
| Focused embodied adapter test | working tree | passed | Missing Python dependencies supplied from a temporary directory at the versions in `examples/sdk/requirements-ci.txt`; fixture-based test |
| `pnpm verify`, with temporary Python dependencies | working tree | passed | Format, lint, types, boundaries and builds; 50 script, 1656 Orbit and 402 Web tests passed; 54 tests skipped |
| New Docker/GPU/Agent runs | — | not_run | Documentation-only change; no new runtime validation claimed |

## Next / open issues

- No remaining documentation work. The other nine container definitions still need real validation before stronger compatibility claims.
