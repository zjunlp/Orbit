# SWE-bench Lite and Verified

Orbit owns the instance containers, patch execution, official evaluation and artifacts. An RSI framework chooses the candidate agent and task IDs, receives the native results after cleanup, and retains its own iteration and split logic. Its benchmark setup or grader is not invoked.

The adapter uses official SWE-bench **3.0.15**, commit [`b524f150d5d76f188c741d75669025f718c89c2e`](https://github.com/SWE-bench/SWE-bench/tree/b524f150d5d76f188c741d75669025f718c89c2e). The source files are checked against `release.json`. Two variants are available:

| Variant | Dataset contract |
| --- | --- |
| `Lite-test` (default) | Original Lite test JSON, bound to the configured `dataSha256`; existing registrations keep this behavior. |
| `Verified-test` | All 500 original rows from [`princeton-nlp/SWE-bench_Verified`, revision `c104f840cc67f8b6eec6f759ebc8b2693d585d4a`](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified/tree/c104f840cc67f8b6eec6f759ebc8b2693d585d4a), checked against the official content fingerprint in `release.json`. |

The newer `SWE-bench/SWE-bench_Verified` dataset with embedded `eval_script`, `image` and `log_parser` is not mixed with this older harness. Supporting it requires a separate harness/data update.

## Prepare Verified with Orbit

Use the daemon host's Python 3.11 with `pyarrow` for conversion. Prepare the verifier dependencies
and instance images as in steps 4 and 5 below. Keep the dependency directory and image map on the
execution node. No model credentials are needed for these preparation steps.

```bash
# Optional. Preparation downloads both pinned resources itself if needed.
orbit pull swebench
# After the pull completes, inspect the plan and submit the same command without --plan.
orbit bench prepare swebench --plan \
  --set preparePython=/absolute/venv/bin/python \
  --set harnessDeps=/datasets/harness-deps \
  --set imageMap=/datasets/instance-images.json
```

The recipe also reuses `orbit pull swe-bench-verified@2025-02-18` and downloads the pinned harness
archive separately. For offline preparation pass both `--reuse source=/path/to/swebench-3.0.15.tar.gz`
(the unmodified GitHub archive) and `--reuse data=/path/to/test-00000-of-00001.parquet` or the
download directory containing `data/test-00000-of-00001.parquet`. The preparation Python defaults to
`python3`. The daemon may have a different home directory from your shell. Use a virtual environment
with `pyarrow` installed if your shell normally uses user-site packages.

Preparation checks the pinned archive, its listed source files, the verifier harness files and the
complete Verified split. It converts the Parquet once to the exact canonical JSON, freezes an immutable
copy of the submitted image map and keeps all 500 tasks visible. Each phase still checks the JSON hash.
The image map must name a nonempty subset of Verified instances. For official Docker Hub references,
the repository name must match the instance ID even when image inspection is deferred. For bare
image IDs or private mirrors, the operator must confirm this correspondence.
Preparation inspects only the listed
images, in batches, and requires local linux/amd64 images. It never pulls them. If preparing on a
different machine, `--set checkImages=defer` skips inspection. Verify image availability there before
running. For the optional certificate overlay below, add `--set caBundle=/datasets/requests-ca-bundle.pem`.
The recipe calculates its hash. The default registration name is `swebench-verified`. Use a new
`--name` when changing the image set or overlay. Inspect `orbit bench preparation RUN`, then
`orbit bench tasks swebench-verified`, and run the selected oracle and empty controls before scaling up.

## Prepare the selected image map in bulk

Save a JSON array of selected instance IDs or a text file with one ID per line. Use separate, new
output directories outside the checkout. Run the following from the adapter directory:

```bash
python3 -B images.py --data /datasets/verified --tasks /datasets/selected.txt --out /datasets/plan --plan
python3 -B images.py --data /datasets/verified --tasks /datasets/selected.txt --out /datasets/check
```

`--data` accepts the pinned pull directory, original Parquet file (both require `pyarrow`), or a full
JSON/JSONL export. The helper verifies the selection against the full pinned split before contacting
Docker. The first command only lists official tags in `required-images.json`. The second looks up
locally tagged `:latest` images and checks the immutable references in batches. Missing tags appear in
`missing-images.json` and cause exit code 2. Only complete selections produce `instance-images.json`
for `--set imageMap=...`. The helper never pulls images. For images stored by digest alone with no
local tag, supply their immutable references in a manual map.

## Manual preparation and existing registrations

Use `orbit bench prepare swebench --registration-file /absolute/benchmark.json` to import a complete
existing Lite or Verified definition with `labels.identity.id` set to `swebench`. Existing
`--set registration=/absolute/benchmark.json` inputs are also accepted.

Keep source, data, dependencies and images outside the Orbit checkout. Verified prerequisites are:

1. The pinned official harness source.
2. The official `data/test-00000-of-00001.parquet` from the revision above. Its SHA-256 is `a45b1fe4e2f0c8390b2b2938ac83e92ed5979000856808f3679c07812e9e6dcd`.
3. A JSON array or JSONL export retaining all 500 rows and every original field and value. `dataSha256` is the SHA-256 of that local file. A second, canonical content check tolerates JSON whitespace and row order, but rejects changed fields, subsets and different dataset revisions. It hashes UTF-8 `json.dumps(sorted(rows, key=lambda r: r["instance_id"]), sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)`.
4. A Python 3.11 installation of `swebench==3.0.15` with its dependencies, for example `pip install --target /datasets/harness-deps swebench==3.0.15`. The pinned source overrides its installed package. These dependencies are removed from the test subprocess's Python path to preserve the original repository environment.
5. Prepared official x86_64 instance images for the selected tasks. `imageMap` is a JSON object mapping instance IDs to immutable image IDs (`sha256:…`) or repository digests (`…@sha256:…`). Resolve the downloaded tag once and store its immutable identity. A mutable tag such as `:latest` is rejected. The upstream image name is `swebench/sweb.eval.x86_64.<instance_id.lower()>:latest`, with `__` replaced by `_1776_`; the official `TestSpec.instance_image_key` is authoritative.

```bash
orbit bench add swebench-verified /path/to/SWE-bench-3.0.15 \
  --adapter /path/to/orbit/examples/bench-adapters/swebench/adapter.py \
  --resources /path/to/orbit/examples/bench-adapters/swebench/resources.json \
  -c variant=Verified-test \
  -c data=/datasets/swebench-verified.json -c dataSha256=DATA_SHA256 \
  -c imageMap=/datasets/instance-images.json -c harnessDeps=/datasets/harness-deps

orbit bench info swebench-verified --json
orbit bench tasks swebench-verified
```

`datasetRevision` defaults to the fixed Verified revision; an explicit different value is rejected. Lite registration uses the same command with `variant=Lite-test` and the Lite data file. Tasks without a prepared image remain visible but unsupported. Select a small subset in the Bench job or Evaluation SDK `task_ids`; do not truncate the registered Verified dataset. Fix task selection and train/evaluation splits before examining scores. A failed calibration calls for environment diagnosis, not replacement with easier tasks.

## Native evaluation and feedback

The candidate sees the original `problem_statement`, `base_commit` and repository. It may write a unified diff to `$ORBIT_OUTPUT/model.patch`; workspace candidates can instead leave tracked or staged Git changes for the benchmark to collect. Repository checks must use the image's official `testbed` environment (`source /opt/miniconda3/bin/activate; conda activate testbed`), whose Python may differ from the separately mounted candidate runtime. This environment instruction is supplied to every candidate. Test patches, reference patches and F2P/P2P criteria stay out of candidate input; `oracle` is the explicit reference-patch control.

The public catalog appends a marked `Benchmark execution policy` after the unchanged original issue text. The same policy is present in `task.json.execution_policy` and CLI/framework candidate instructions, and is checked against the solve input during verification. This gives RSI methods and legacy entrypoints the same declared rules; it does not force them to read or obey them. The policy requires solving from the supplied problem statement and local repository. They prohibit online retrieval of issues, pull requests, commits, patches, reference solutions or dataset answers, including URLs in the original problem statement. Network use is limited by instruction to model APIs, necessary environment dependencies and original tests; potentially blocking shell/network commands must use finite timeouts. The original problem statement, RSI method, agent implementation and task budget are unchanged.

This is an instruction plus operator trajectory-audit policy, not a network access-control boundary. Network access remains enabled for permitted uses. Inspect candidate commands and traces, retain evidence of violations, and exclude violating attempts from fair comparisons. Use a new attempt identity for a rerun under the same declared policy and experimental conditions. A completed official score alone does not establish policy compliance.

Solve and verify containers use the upstream `DOCKER_USER=root`, so the prepared repository and native installation remain writable. Each verifier starts in a fresh immutable instance image. It records the dataset `base_commit` and the prepared image's repository HEAD without resetting away installation changes, applies the candidate patch using upstream `GIT_APPLY_CMDS` in order, and runs the exact script produced by upstream `make_eval_script_list` and `TestSpec.eval_script`. Only evaluation fields of `TestSpec` are constructed: the full upstream `make_test_spec` also builds image-creation scripts and may fetch requirements files, which prepared images do not need during grading. Language and repository/version specifications come from the official maps. Official images may use synthetic setup commits with an equivalent worktree; a different HEAD alone does not invalidate the image.

Upstream `get_eval_report(..., include_tests_status=True)` supplies `resolved` and F2P/P2P results. Orbit does not recreate the scoring rule or ask the RSI framework to rescore it. A valid resolved decision is 1, an unresolved decision is 0; the displayed percentage may therefore be 100 or 0. Empty and inapplicable patches receive valid zero. Grader exceptions, incomplete evaluation output and recognized setup failures are invalid, while test assertion failures remain valid zero. Timeouts, cancellation and cleanup are tracked independently by Orbit. Invalid trials must not be presented as a complete official resolved-rate measurement.

Artifacts include `model.patch`, `patch_output.txt`, `test_output.txt` and `result.json` when produced. The result records the dataset, harness and immutable image identity. The private `eval.sh` is created in a verifier-only temporary directory and removed; it is not a downloadable artifact. The review carries the official resolved value, empty/inapplicable reason, F2P/P2P counts and a bounded list of failed test names. This provides RSI feedback without publishing the reference patch or test patch body. Native test output may contain diagnostic assertions and should follow the framework's selected feedback/split policy.

Verification permits network access because the upstream script may reinstall the patched repository and resolve build requirements. No Docker socket or upstream Docker orchestration is used. The initial resource default is two CPUs, 8 GB RAM and 60 minutes without a GPU; calibrate selected instances before a model experiment.

## Optional certificate trust repair

Some older `psf/requests` images contain a historical `requests/cacert.pem` that no longer verifies live HTTPS endpoints used by their original tests. An environment variable alone does not repair versions whose direct `Session.send` path ignores `REQUESTS_CA_BUNDLE`. The adapter can explicitly mount an updated public CA bundle while keeping TLS verification enabled:

```bash
# Add these two configuration fields to the registration above.
-c caBundle=/datasets/requests-ca-bundle.pem -c caBundleSha256=CA_FILE_SHA256
```

This option is off by default and applies only to `psf/requests` tasks. The file must be an absolute, regular ASCII PEM certificate bundle, at most 1 MiB, with its exact lowercase SHA-256; private keys are rejected. Orbit copies the checked bytes into each phase's staging and mounts them read-only at `/testbed/requests/cacert.pem` for both solve and verify. The hash appears in the benchmark conditions, collected task input and result provenance, and changing it between solve and verify is rejected. Tasks whose official reference or test patch changes this certificate file are unsupported with the overlay enabled.

Before a candidate runs, the adapter marks only this file `assume-unchanged` in the repository index, so `git diff BASE_COMMIT` does not include the infrastructure certificate replacement. It does not edit repository source, tests, TLS settings or the native scorer. The verifier starts fresh and uses the same checked bundle. Record the bundle's public source/version and hash with experiment provenance, retain the original environment's calibration evidence, and use the identical bundle for official native parity checks. Results with this option describe that explicit certificate repair, not the untouched image environment. Recalibrate the preselected tasks before starting RSI.

## Development checks

```bash
python3 -B -m unittest discover -s examples/bench-adapters/swebench -v

ORBIT_SWEBENCH_NATIVE_TESTS=1 \
PYTHONPATH=/path/to/SWE-bench-3.0.15:/datasets/harness-deps \
python3.11 -B -m unittest discover -s examples/bench-adapters/swebench -v
```

The ordinary checks use explicit synthetic data. Opt-in checks verify the source hashes, compare native script and image-name generation, and exercise the actual official parser and F2P/P2P decision on synthetic logs; subprocess execution is mocked. They do not establish real Docker or full-suite equivalence. Historical real Lite checks do not validate Verified. Run oracle/empty controls on the fixed selected Verified tasks, then the candidate agent, and inspect validity and cleanup before claiming a runnable experiment.

## Workspace candidates

Candidates receive the original issue, `/testbed` location and `base_commit` directly in their instructions.
Before the candidate starts, the benchmark restores tracked repository files to that commit and retains
untracked build dependencies prepared by the official image. A configured read-only CA overlay remains
unchanged. This also applies when the image's current HEAD differs from the selected dataset row.

An explicit `$ORBIT_OUTPUT/model.patch` is preserved. Otherwise the benchmark exports `git diff --binary
BASE_COMMIT`; stage new files intended for submission. Agent exit status is preserved, and the resulting
patch is still evaluated in a fresh official verifier. Framework adapters do not generate scores or invoke
their framework's native benchmark setup or grader.
