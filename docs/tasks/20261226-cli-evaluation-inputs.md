# Validate evaluation and setup requests before connecting
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep malformed input from launching the daemon or changing an existing installation.

## Changes
Validate setup URLs, definitions, method lists and sample plans locally. Limit file sizes, preserve retry payloads and report one actionable error. Reject conflicting label changes and omit malformed key/value arguments from diagnostics.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| CLI and HTTP | working tree | passed | Thirty invalid commands each left a fresh home, stopped v18 database and running daemon unchanged. A valid wait migrated the old database. Invalid URL requests to the daemon returned 400. |
| Large inputs | working tree | passed | A 100,000-item plan preserved the submission body. A 5,000-error taxonomy produced a one-line diagnostic. File and standard input plans agreed. |
| Local integration | working tree | passed | Fourteen suites passed 331 tests with local files, isolated subprocesses and explicit service doubles. |

## Next / open issues
No external downloads or live Agent installation were required.
