# Select the intended local file when a CLI argument starts with ~/
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Avoid using a different task list, specification or mount when a shell passes a quoted
`~/` unchanged and the current project also contains a directory named `~`.

## Changes

- Reuse the CLI home resolver for task and method files, sample plans, explicit method
  bundles, experiment replay, project and Dockerfile paths, and mount sources.
- Expand the prefix for local submission, evidence, timeline, trajectory, Agent and
  profile inputs. Preserve ordinary file lookup through symlinks and explicit `./~/`.
- Keep the original task split checks, stdin handling, dataset names, container paths,
  commands and values inside definitions. Document examples in the [local data guide](../guides/local-data.md).

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Conflicting home and project files | before fix | failed | Both offline submission planners read the project copy for `~/`. CLI command construction with a daemon double also selected project tasks, methods, bundles and mount sources. |
| Same fixtures | working tree | passed | Both real CLI planners selected the home copy with `~/` and the project copy with `./~/`. Commands retained literal tildes. Neither plan created Orbit state. |
| Local profile file | working tree | passed | Real CLI and isolated loopback daemon with random synthetic text. Each path selected the expected input. The registry used mode 0600 and full values were absent from CLI output and daemon logs. |
| Nine focused suites | working tree | passed | 158 tests, including explicit daemon doubles, actual local file readers and task split checks. Tests requiring child output were rerun outside the restricted sandbox. |
| Static checks | working tree | passed | Biome, Orbit TypeScript, dependency boundaries and diff checks. |
| External services, real credentials and workloads | working tree | not_run | Only temporary homes and synthetic inputs were used. |

## Next / open issues

The change does not expand plugin sources, shell expressions or additional export destinations.
