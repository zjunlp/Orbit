# Resolve native plugin sources consistently
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep a project's directory names from redirecting a default plugin installation or an
explicit home-relative checkout.

## Changes
- Pass official defaults and URI sources to the native installer without probing the project.
  Keep pi's npm prefix for bare packages.
- Expand quoted `~` and `~/` like other CLI inputs. Resolve existing local sources through
  the filesystem, including linked directories followed by `..`. Keep `./~/` project-relative.
- Require a directory for Claude, Codex and pi. Accept directories and regular files for dsh.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI in a temporary project | Before fix | failed | A quoted home path selected a project directory named `~` and a local `zjunlp/Orbit` replaced the default marketplace. |
| Same CLI with four installer doubles | Working tree | passed | Recorded the intended arguments for home and project paths, spaces and the default marketplace. |
| Plugin suite | Working tree | passed | 25 tests including URI collisions, links, an archive, a pipe and rejection before calling a host. |
| Orbit typecheck and focused Biome | Working tree | passed | Source and tests passed. |
| Real native plugin installation | Working tree | not_run | Offline checks used explicit command doubles and temporary homes. |

## Next / open issues
Host tools remain responsible for interpreting repository and package identifiers.
