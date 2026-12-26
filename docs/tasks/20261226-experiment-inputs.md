# Read piped experiment configurations without blocking on invalid options
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Accept delayed or chunked input to bench rerun. Give actionable errors before reading stdin or starting the daemon when local options conflict.

## Changes
Read stdin with the Node stream consumer and import YAML only for configuration parsing or YAML export. Check the requested export format, selection and folder first. Distinguish a missing selector from an empty folder.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Input and output | working tree | passed | Tested fragmented input with a multibyte character across chunks. Verified that YAML, text and JSON match the earlier command output. |
| Local errors | working tree | passed | Invalid selectors and conflicting options needed no service connection. Empty folders still use the existing list query. |
| Cold startup | before and after | passed | Eleven timed launches per command. Bundled help fell from 284 to 262 ms and bench jobs help from 293 to 261 ms. Output matched byte for byte. |

## Next / open issues
Startup time varies with the runtime and host.
