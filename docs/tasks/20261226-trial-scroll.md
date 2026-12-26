# Restore the reading position after visiting a Trial
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Return to the visible row within a long page of evaluation results.

## Changes
Reuse the existing scroll restoration hook with the review link for the current report and filters. Wait until the selected report is readable.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Production Chromium | before and after | passed | Six return paths at widths of 320 and 1280 pixels previously reset a scrolled page. The original row stayed visible after browser back, breadcrumbs and returning to a pinned report. |
| Navigation | working tree | passed | Checked paging, filtering, view and report changes with synthetic data. 22 related tests, types and Web build passed. |

## Next / open issues
This restores the scroll offset. Content arriving later can move rows slightly.
