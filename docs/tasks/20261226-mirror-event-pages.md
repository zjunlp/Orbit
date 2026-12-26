# Resume remote event synchronization from the last committed page
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Bound work on the primary after a worker has accumulated a large event backlog.

## Changes
Save each page and cursor together. Process at most 16 pages per pass and send one change for a page of samples. Refresh the worker snapshot when completion or trajectory generation overlaps a read. Confirm cleanup and a stable event range before finishing.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Primary and worker services | working tree | passed | A synthetic 129,600-sample history took 130 batches in nine consecutive passes with one terminal notification. No polling delays or SSH were included. |
| Interleavings and restarts | working tree | passed | Eight completion interleavings retained the final sequence and summary. A 33,002-sample fixture resumed across restart, HTTP failure and legacy responses. |
| Two loopback daemons and CPU Docker | working tree | passed | Two remote record tests passed, including large output and restart. No external hosts. |

## Next / open issues
Automatic synchronization ends after completion. A later rebuild on the worker can be read directly there.
