# Identify previous evaluations and keep loaded setup choices
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make it possible to copy the intended evaluation and return to it after reviewing tasks.

## Changes
Show the source ID with the name. Request history when ordinary setup first appears, keep the loaded pages in the current form and filter methods against the current environment.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Local install and Chromium | before and after | passed | With 202 synthetic Jobs, two labels became 202 distinct labels. With 603 Jobs, two trips back through the form needed four page reads instead of twelve. Verified partial paging at 400 rows and narrow and wide layouts. |
| Web tests | working tree | passed | 414 unit tests and three browser suites. Simulated a refresh from policy to ordinary setup and changed allowed methods in both directions. |

## Next / open issues
Reopen the form to refresh changes made to history elsewhere.
