# Shorten the product READMEs

branch: refactor/simplify-rsi-eval-core · status: completed · updated: 2026-12-07

## Goal

Present Orbit's execution, resource scheduling and traceable-results scope in a concise getting-started flow.

## Changes

- Rewrite both READMEs in the requested order: positioning, install, standalone tasks, HarnessGrad/FlashRSI, benchmarks/agents, new benchmarks, resource scheduling.
- Keep runnable Orbit examples and links to detailed guides. Distinguish implemented HarnessGrad bridges from the generic integration work still required for FlashRSI.
- Summarize the catalog and Agent definitions with their validation scope; retain branding, licensing and the referenced Agent anchor. Product behavior is unchanged.
- Add npm, pip and uv installation commands with their runtime requirements. Identify the pending first PyPI release and link the available local-wheel installation path.
- Prepare delivery to `main`; fetched branch tips from both configured remotes already belong to `origin/main`, so no additional remote feature merge is needed.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI example audit, initial | working tree on 96dd395 | failed | Found the inherited unsupported `bench add --path` example; corrected both READMEs to use the positional directory. |
| README links, examples and catalog facts | working tree on 96dd395 | passed | 52 local links/assets/anchors, nine identical bilingual shell blocks, 27 command examples checked against 22 CLI help entries, 63 families and all 12 Agent IDs. Installer syntax and Python metadata match; shell syntax and diff whitespace passed. No tasks submitted. |
| `pnpm verify` | working tree on 96dd395 | passed | Final format/lint, types, boundaries, Python syntax, tests and builds passed: 1,707 tests passed, 46 opt-in tests skipped. Existing presentation-size and build warnings remain. |
| Remote branch ancestry | origin/main dd60477 | passed | All six origin feature tips and xuehai/main are already ancestors; live branch lists match the fetched refs. |
| pip/uv registry installation | 2026-12-07 | not_run | The official zjunlp-orbit metadata endpoint returned 404; registry installation is unavailable until publication. Local pip/uv wheel installation passed in the six-workflow cleanup validation. |
| Real Docker/GPU/model integrations | working tree on 96dd395 | not_run | Documentation only; no execution, auth or Agent CLI implementation changes. |

## Next / open issues

Validation is complete for main integration. PyPI publication remains separate. FlashRSI still requires caller-side task integration.
