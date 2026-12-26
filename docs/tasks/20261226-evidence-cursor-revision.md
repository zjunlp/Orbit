# Pin the original report in evidence pagination hints
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Resume a page of evidence after a newer report has been published.

## Changes
Include the resolved report revision with the first cursor in text output for queries by Job ID. When a JSON input omits the revision, explain which value to put in that input. Leave explicit revisions, JSON output and the query contract unchanged.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI, SQLite and local HTTP | before and after | passed | Published a second report between pages of six synthetic samples. The old hint failed. The new options kept the original score of 100 while a fresh query returned zero. Each command issued one query. |
| Input forms | working tree | passed | 48 pages over 12 query sequences with simulated reports. Checked flags, file, stdin, changing limits and explicit revisions. Updated the existing CLI test. |

## Next / open issues
Keep the same selection and report revision, replacing the cursor on each page.
