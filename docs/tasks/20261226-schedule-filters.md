# Large Schedule filter menus
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep every batch, round and endpoint selectable in large Schedule traces without blocking the page when opening filters.

## Changes

- Keep native selects for dimensions with up to 200 values. Larger dimensions use the existing virtualizer to mount only visible options and a small buffer.
- Search all values in the original trace. Confirm a match by keyboard, pointer or touch. Escape and blur preserve the selection, including when another filter leaves zero matching Runs.
- Expose the active option and its position to assistive technology. Place the menu above the field when space below is limited.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Chromium baseline | before changes | failed | A synthetic trace with 20,000 batches, 1,000 rounds and 20 chains took 923 ms to show filters and 1,285 ms to open Batch. The menu mounted 20,001 options. |
| Isolated production build in Chromium | working tree | passed | The same actions took 175 ms and 114 ms with 12 mounted menu options. JavaScript heap after garbage collection with Batch open fell from 42.3 MB to 12.8 MB. These are local samples measured through two animation frames after each action. |
| Chromium with simulated HTTP and event stream | working tree | passed | Verified file round trips, zoom, invalid input recovery, search for the last batch, keyboard navigation, no matches, clear controls and touch selection at 320 and 390 px. |
| Web typecheck, Biome and Vitest | working tree | passed | 24 tests in six suites, including the initial markup for 5,000 batch choices. |
| Live workload | working tree | not_run | Browser checks used synthetic files in a loopback preview. |

## Next / open issues

Opening a large filter still sorts the distinct values on first use. Changing a selection still rebuilds the timeline index for all matching Runs.
