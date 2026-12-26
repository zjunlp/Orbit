# Keep calibration counts faithful to keyboard input
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Let users replace a default value without the form silently inserting another digit.

## Changes
Reuse the common dialog for keyboard focus, dismissal and focus return. Keep text while editing Tasks, Seeds and the policy budget. Convert it at the existing validation and submission boundary.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic HTTP data | before and after | passed | Clearing Tasks and typing 5 previously submitted 15. It now submits 5. Seeds preserved 3, a negative budget stayed disabled and a 3.5 minute budget was transmitted exactly. |
| Keyboard and recovery | working tree | passed | Escape returned to Calibrate, all 18 recovery checks passed and an explicit retry retained the request ID and body. |

## Next / open issues
These checks used synthetic responses and did not start a model evaluation.
