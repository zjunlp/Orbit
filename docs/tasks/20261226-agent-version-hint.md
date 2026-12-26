# Include the required profile in Agent version examples
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal
Make the pinning examples valid after replacing their placeholders.

## Changes
Include the profile argument in host and in-container installation examples.

## Validation
| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Method validation | before and after | passed | All nine pinnable built-ins passed the existing submission checks with explicit profile doubles. All previously failed for missing auth. |
| Private daemon | working tree | passed | Two CLI examples retained names, versions and profiles in local submission plans. 24 tests, types and formatting passed. |

## Next / open issues
No credential login, package download or model execution was needed.
