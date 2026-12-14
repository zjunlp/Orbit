# Benchmark execution paths and Harbor source checks
branch: codex/benchmark-routes · status: completed · updated: 2026-12-14

## Goal

Identify which integrations depend on the TypeScript Harbor runtime. Compare official Trials on a
fixed source tree before changing defaults. Keep the native grading and Policy protocols intact.

## Changes

- The existing [catalog](../catalog.md) records execution per integration. The CLI and Web
  filter by it and show task restrictions. Method-specific coverage preserves excluded tasks.
- [Preparation](../guides/benchmark-resources.md#harbor-task-registrations) checks the official
  interpreter and pins its Harbor version when requested. Git task directories carry the pinned
  source revision. The official review shows the digest from `lock.json` when available.
- Keep registration opt-in for Compose host namespaces on both paths. Report unsupported
  per-service GPU roles before submission. Read MetaWorld+ simulator journals using the
  official artifact manifest. A missing journal affects the evidence, leaving the reward intact.
- Fix absolute host CLI mounts. A failed launch with an explicit entry-command diagnostic
  must not turn into a valid zero.

## Validation

| Check | Revision | Result | Notes |
| --- | --- | --- | --- |
| Catalog | 63 families | passed | 4 direct Harbor, 3 bridges, 31 native and 27 Policy routes. Two families have two routes. |
| 4.0 source | `452bf305c6daa62fc59061d22133a7cbc7c1572e` | passed | 66 task names match. TS preflight admits 58. Official preflight admits 66 for controls and 64 for Codex. |
| 4.0 manifest digests | same checkout | failed | 1 of 66 matches. Use the Git revision and Trial lock for comparisons. |
| Science source | `f81afac4f11048e77a15dfc8fb1dbfb897fea0ce` | passed | 70 names and digests match. Both runtimes admit all 70 at preflight. |
| 4.0 Git vs Hub task digests | `terminal-bench/terminal-bench@4` | failed | All 66 names match, 0 digests match. The Git tasks and published tasks are different inputs. |
| Science Git vs Hub task digests | `terminal-bench-science/terminal-bench-science@10` | passed | All 70 names and digests match. No full-suite scoring claim. |
| Independent vs managed Trials | Harbor 0.27.0 | passed | Oracle and empty on `wal-recovery-ordering`, `heat-pump-warranty` and `symbolic-regression`. Six matching raw rewards, trusted verdicts, separate verifiers and confirmed cleanup. |
| Repeated controls | same sources | passed | Two seeds per task and method. All 12 managed results matched the six independent rewards and six TS controls. Each report entry selected the expected Run. |
| Launch and export | Science | passed | Offline scripted CLI with a test transcript. Exact identity matched between TS via CLI and official via Python SDK. Both exported ATIF and Chat JSONL by report revision. A missing executable was invalid on both paths. |
| Cancellation | official 4.0 | passed | Execution cancelled, evaluation unknown, cleanup confirmed. |
| MetaWorld+ | synthetic manifest and journal | passed | The importer reads files attributed to the simulator and reports environment-only evidence without an Agent session. |
| `pnpm verify` | branch | passed | Orbit 1494 passed, 46 skipped. Web 285 and scripts 8 passed. Two earlier runs exhausted the preparation test's 10-second polling loop during cleanup. The test now shares a 20-second wait and retains the state and configuration assertions. |
| Packaging and SDK | branch | passed | All 63 installed guides, package smoke, Python build, strict Twine check and Python smoke passed. Embodied SDK ran 211 tests with one skipped. |
| Offline adapter tests | branch | passed | SWE-bench 43, τ² 11, RLE-Bench 16 passed. Twelve opt-in checks skipped without pinned native dependencies. |
| Full suites, model APIs, GPU, official regrade | both sources | not_run | Sampled CPU checks only. Official regrade is unavailable. |
| Real TextArena, EFE and native RSI candidate | branch | not_run | No new live game, simulator or pinned candidate evidence. |

To reproduce the source check, compare each `tasks/dataset.toml` entry by name with
`"sha256:" + Packager.compute_content_hash(task_dir)[0]` from `harbor.publisher.packager`.
For each control run a fresh `Trial.create()` and `trial.run()` independently in an Orbit process
Run with the same task path, Docker environment and 300-second Agent limit. Compare the two
`lock.json` task digests, `result.json` validity, verifier mode and raw reward with the adopted
Run in the Orbit report. Map `empty` to Harbor `nop`. An initial independent Compose check
requested too little CPU and was rejected. The comparison uses the corrected lease.

### Published inputs

Compare Hub entries by `task_name` and `content_hash` with the same local digests. The two numeric
revisions reproduced the manifests seen at the release tags. The Git tag for Science is
`v0.1.0`, while Hub lists `0.1.0` and `v0.1` for revision 10.

```bash
harbor version show terminal-bench/terminal-bench@4 --tasks --json
harbor version show terminal-bench-science/terminal-bench-science@10 --tasks --json
```

The 4.0 [release workflow](https://github.com/harbor-framework/terminal-bench/blob/452bf305c6daa62fc59061d22133a7cbc7c1572e/.github/workflows/release-prebuilt.yml)
regenerates the manifest after switching the release copy to digest-pinned images. The
[image manifest](https://github.com/harbor-framework/terminal-bench/releases/download/v4.0.0/prebuilt-images.json)
names the same Git commit for all 66 tasks and records 66 main, 66 verifier and 25 sidecar
images. This establishes common source provenance. The images were not pulled or compared
with the source builds. The separate discrepancy with the Git tree's own manifest remains open.

## Next / open issues

Keep existing registrations and defaults. Compare 4.0 source and release scoring on the same controls, verify
TextArena recording and MetaWorld+ on real environments, then migrate each bridge with its
original grading semantics. Native SWE-bench Verified, τ² and LIBERO retain their protocols.
