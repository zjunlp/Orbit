# Remove unused code and share Run initialization
branch: refactor/remove-unused-code · status: completed · updated: 2027-01-02

## Goal
Reduce duplicate maintenance while preserving public commands, API routes and historical results.

## Changes
- Remove the unused benchmark page exports, split session viewer, calibration table cell, filters, Web API wrappers, icons and styles. Test the current trajectory, submitter, calibration and review views.
- Share dialog focus handling and trial session reads. Switching to a pinned report hides the live session even when the Run ID stays the same.
- Share queued Run defaults across local submissions and worker receipts, and token formatting across CLI and Web.
- Remove test-only wrappers and exercise the actual preflight, log reader and Feishu chart code.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| `pnpm verify` | working tree | passed | Isolated source copy. 51 script, 2,995 core and 433 Web tests passed. 75 conditional tests skipped. |
| Strict unused and unreachable checks | working tree | passed | TypeScript in both packages |
| CLI comparison | cdd14690 and working tree | passed | Help matched for 111 command paths. Catalogs matched for 64 benchmark families, 66 integrations, 12 Agent definitions and 64 dataset entries. |
| CPU Docker | working tree | passed | Nine checks including restart, manual placement, worker cleanup and local verification with two local daemons |
| Browser CI before Web build | working tree | failed | Page loading requires the generated `dist/assets` directory. |
| Browser CI after Web build | working tree | passed | All 17 Chromium suites with local fixtures, including report history and conversation navigation |
| Additional Chromium suites | working tree | passed | Launch export, trajectory export, Agents and configurations with local fixtures |
| Session and dialog probe | working tree | passed | Chromium with synthetic responses. Same-Run live to pinned to live navigation, reload and restored focus |
| External SSH, GPU, model and Feishu services | working tree | not_run | Local CPU runs and synthetic fixtures covered the affected paths without external workloads. |

## Next / open issues
Keep compatibility readers, migration guards and dynamically loaded entry points in place.
