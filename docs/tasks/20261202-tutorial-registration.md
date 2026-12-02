# Tutorial onboarding without replacement surprises
branch: fix/rsi-workflow-reliability · status: completed · updated: 2026-12-02

## Goal
Make the generated benchmark tutorial's CLI instructions match Web's create-only registration
behavior, and clarify the path from an integration example to a locally checked benchmark.
Continue the product review across resources, benchmark descriptions and onboarding, RSI and Web.

## Changes
- Generate separate definition checks and create-only registration commands; explain which steps only inspect/store configuration and which run calibration. CLI and README combined commands stop on failure before reaching coverage/calibration of a conflicting setup.
- Make integration guidance optional to expand, link declarative practice scenarios, and present follow-up commands as numbered, individually copyable steps. Generated README explains the task, grading boundaries, resource defaults and replacement with a real benchmark.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Generated-command regression | previous generator | failed | Both templates registered immediately instead of checking; reproduced with the actual CLI parser/service and an explicit adapter-listing double |
| Generated-command protection | completed tree | passed | Eight focused registration/scaffold tests; existing settings retained; real sh stops both CLI and README chains at a deliberately failing registration double |
| Real daemon/CLI registration | completed tree | passed | Both generated adapters enumerate real tasks; generated checks, create-only commands and coverage execute; duplicate registration preserves exact settings; copying the full README chain stops at the conflict and creates no Jobs/Runs |
| Initial manifest fixture | intermediate validation | failed | Manifest rejected an unsupported fixture config field; corrected the check to use a valid non-secret env setting, then passed |
| Built Web onboarding | completed product tree | passed | Real Chromium, isolated daemon and generated files; no mocked HTTP. Expandable routes, scenario link, four numbered commands, duplicate-directory protection and real catalog comparison; 320/390/1200 px light/dark forms and mobile command layout inspected |
| `pnpm verify` | completed tree | passed | Format/lint, types, boundaries, Python syntax, 49 script + 1534 Orbit + 396 Web tests, build; 54 opt-in tests skipped |
| New Docker/model benchmark calibration | completed tree | not_run | Runtime/grader unchanged; this round checks onboarding and registration, not new benchmark validity |

## Next / open issues
Continue review of resource and Web efficiency, benchmark descriptions and RSI usability. Existing
tutorial packages are not rewritten; their registration command can be updated manually to
`--create-only`. Tutorial checks do not establish real benchmark equivalence.
