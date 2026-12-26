# Keep benchmark resources with the running Orbit package
branch: feat/orbit-reliability · status: completed · updated: 2026-12-26

## Goal

Keep every available guide and benchmark usable when one packaged file is missing.
Prevent a project or another installation from supplying a replacement by accident.

## Changes

- Use the shared package layout for benchmark assets, installation boundaries and
  the official Harbor runner. Protect the checkout or installed package from downloads
  even when the benchmark assets are unavailable.
- Check each requested guide, adapter, resource description and preparation input
  within the bundle. Source adapters use TypeScript and packaged adapters use the
  compiled entry point. Preserve user-supplied registration paths.
- Check the Harbor runner before staging a Trial request. Missing or redirected files
  now produce a reinstall hint.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Missing HumanEval adapter and Harbor runner | before fix | failed | In disposable npm and wheel copies, both lookups selected unrelated sibling files. Only one of 64 guides resolved and an ordinary project directory was blocked for downloads. |
| Benchmark assets and related regression tests | working tree | passed | 22 selected tests, including five new filesystem cases. Package location, Run events, Hub transfers and Harbor interpreters used explicit doubles where needed. |
| Source and disposable npm and wheel layouts | working tree | passed | A focused temporary build checked all 64 guides, 30 adapter references and 51 preparation inputs against copied assets. Removing the two files preserved all guides and isolated both failures. |
| Static checks | working tree | passed | Orbit TypeScript, Biome, dependency boundaries and diff checks. |
| Fresh package installs | working tree | passed | Offline npm installation compared all 64 guides to their source and installed contents. pip and uv verified bundled Web assets, CLI and a preparation guide. |
| Real Harbor Trials | working tree | not_run | Resource lookup did not require a new workload or dataset download. |

## Next / open issues

The checks cover lookup and packaging. They do not establish Harbor benchmark equivalence.
