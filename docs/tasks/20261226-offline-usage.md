# Validate CLI arguments before starting the daemon
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Keep usage errors from starting a daemon or migrating a local database.

## Changes
Check missing targets, empty groups, negative list limits and invalid resource sampling options locally. Defer the connection until the arguments are usable. Groups still resolve on the daemon before any action.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Negative command matrix | working tree | passed | Nine calls in each of three environments left a fresh home, a stopped v18 database and a live daemon unchanged. |
| Positive CLI and HTTP checks | working tree | passed | A valid wait triggered the upgrade and backup. Both resource aliases, zero list limit and another wait worked. An unknown group was rejected and the server still returned 400 for a negative limit. |

## Next / open issues
Calls that need group membership or Run state still require the daemon.
