# Verify detached Git resource downloads
branch: fix/orbit-review-regressions · status: completed · updated: 2026-12-29

## Goal
Download and reuse a named Git branch without requiring a local branch in a detached checkout.

## Changes
Resolve the fetched commit before checkout. Use the remote tag name to distinguish tags from
branches, check the origin of existing downloads and resolve remote tracking branches on reuse.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Preparation tests | working tree | passed | Real local Git repositories covering branches, tags, HEAD, a full commit, wrong origin and a changed checkout. |
| Dataset pull worker | working tree | passed | Initial fetch and reuse recorded the requested branch and its commit, which differed from the default tip. |
| External Git host | working tree | not_run | The regression and its controls use local file transports. |

## Next / open issues
Reusing a downloaded branch keeps the existing snapshot. Use a new destination for a newer tip.
