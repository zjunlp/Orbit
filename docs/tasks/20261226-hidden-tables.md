# Pause hidden history tables and elapsed clocks
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Stop background pages from redrawing unchanged time cells and sorting the full history on every update.

## Changes
Share visibility-aware clock ticks. Defer broad Run list notifications while hidden and flush once on return, preserving individual updates and removals.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Web regression | working tree | passed | 36 focused tests plus production Chromium checks for Runs, evaluations, long history, detail reads and notes. |
| Synthetic history | working tree | passed | With simulated tab visibility in Chromium, 5,100 Runs and 35 dispersed events caused no background table sorts and one on return. Hidden duration cell rewrites dropped from 600 to zero. |

## Next / open issues
The controlled visibility test does not measure power consumption on physical devices.
