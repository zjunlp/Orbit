# Keep calibration evidence out of compatibility refreshes
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Avoid rebuilding unused calibration reports when browsing Agent compatibility.

## Changes
Retain calibration Jobs for capability fallback and registration evidence. Compute method summaries for ordinary Jobs only. Build calibration reports and the product list only for the catalog.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Compatibility and catalog equivalence | before and after | passed | Independent comparison of 120 synthetic histories on SQLite, including legacy data and capability fallback, returned the same results. Both sets of five current calibration reports remain available in the catalog. |
| Measured compatibility refresh | before and after | passed | Five calibration Jobs with 10,000 synthetic Trials and one ordinary Job with 1,000 Trials. Median 201 to 7 ms and 10,000 to zero additional calibration Trial reads. |
| Focused tests | working tree | passed | 109 tests across catalog evidence, Agent hub, compatibility and benchmark services. |

## Next / open issues
Catalog refreshes still load the calibration reports they display.
