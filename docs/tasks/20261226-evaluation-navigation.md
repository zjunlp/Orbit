# Follow a submitted evaluation and inspect unknown outcomes
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid a premature recovery lookup during submission and open the exact set of outcomes advertised by a result link.

## Changes
Defer automatic lookup until submission fails or a recovery link opens. Keep manual lookup available while waiting. Give unknown results their own filter alongside the broader issues view.
Show the downloaded experiment filename in the rerun command and identify the preview option.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium result selection | before and after | passed | One unknown among 103 synthetic Trials opened one matching row instead of 102 issues. Checked matrix and pinned report views. |
| Chromium submission | working tree | passed | Successful submissions needed one POST and no recovery read. Covered lost replies, reload, manual checks, late responses and retry with the same request identity. |
| Rerun command | working tree | passed | Used the file downloaded by Chromium with the CLI command parser and a simulated client. The displayed command submitted once. Adding `--check` previewed only. |

## Next / open issues
Browser tests used simulated API responses.
