# Keep a uniquely selected execution path when preparing a benchmark
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Open preparation for the integration selected in the benchmark library.

## Changes
Use the same preparation link from the card and detail view. Pass the integration for an explicit execution filter that matches a single route in a multi-route family. Preserve the default link when several routes match.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium with synthetic API responses | before and after | passed | Using actual supported benchmark data, the Native benchmark filter selected vla-eval for LIBERO in both views and in the preview request. Native policy selected policy. Multiple matches and unfiltered views kept their original defaults. |
| Route equivalence | working tree | passed | 257 combinations across 64 benchmark families. Only explicit LIBERO execution filters changed the link. |
| Web checks | working tree | passed | 18 unit tests and the benchmark library, comparison and preparation browser suites passed. |

## Next / open issues
The fixture checked the preview and form state without running an evaluation or registering resources.
