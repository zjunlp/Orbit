# FrontierSWE v2 and WANDR

Thin suite-specific adapters reuse Orbit's Harbor parser, execution, separate/shared verifier and
review paths. They add pinned identities, complete task enumeration and native scoring semantics.
Use this checkout's Node 24 dependencies (`pnpm install`) and executable `adapter.ts`.

| Suite | Source | Pinned revision |
| --- | --- | --- |
| FrontierSWE v2 | [Proximal-Labs/frontier-swe-v2](https://github.com/Proximal-Labs/frontier-swe-v2) | `da83f84f8fbcec3cbf0f2b17c98ebc811355c2df` |
| WANDR | [perplexityai/wandr](https://github.com/perplexityai/wandr) | `9ea23c7f24d0aaabc2c87b26815a513001b2e7ce` |

Register the repository root. The adapter checks its commit and tracked changes. Missing task files
in sparse checkouts remain listed as unsupported, not silently omitted. Task-owned CPU, memory,
GPU, image and timeout declarations are retained; no blanket CPU/GPU override is supplied.

```bash
orbit bench add frontierswe-v2 /absolute/frontier-swe-v2 \
  --adapter /absolute/Orbit/examples/bench-adapters/harbor-suites/adapter.ts \
  -c suite=frontierswe -c runtime=official -c harborPython=/opt/harbor-venv/bin/python
orbit bench add wandr /absolute/wandr \
  --adapter /absolute/Orbit/examples/bench-adapters/harbor-suites/adapter.ts \
  -c suite=wandr -c runtime=official -c harborPython=/opt/harbor-venv/bin/python \
  --pass-env OPENAI_API_KEY --pass-env PERPLEXITY_API_KEY
```

## FrontierSWE v2

The official Trial runs the original solver and verifier images under the task's network,
user and artifact policies. It needs compatible hardware for both environments. Tasks with
different solver and verifier GPU types are excluded from the official path. Use
`orbit bench coverage frontierswe-v2 --method codex --all` for method restrictions.

Only oracle runs receive the release's `HARBOR_ORACLE_FLAG` on both phases. Native
`valid=0` invalidates the result. Tasks with a partial oracle are tagged accordingly.
Only tasks with original reference solutions support an oracle.

```bash
orbit bench run frontierswe-v2 -t dart-style-in-haskell -m empty -m oracle -n 'Native calibration'
orbit bench run frontierswe-v2 -t TASK \
  -m candidate=claude-code,auth=YOUR_PROFILE,model=YOUR_MODEL -n 'Native agent sample'
```

## WANDR

All 501 public tasks retain their original instructions, submission files, environments and
verifiers. The primary reward is `soft_recall_full`, displayed as relaxed recall. All twelve
soft/hard precision/recall/F1 metrics across full/retrieval lineages remain available. A missing,
nonfinite, inconsistent reward or native `error.json` is invalid. There is no published oracle.

The pinned tasks share one environment tree. To reuse an image already built from this
exact source, supply its full local `sha256:` ID with `--set image=...` during preparation
or `-c image=...` during manual registration. Check provenance before use. Orbit checks
the ID format and records the choice. The private Trial copy sets only `environment.docker_image`,
so its task digest differs from the original. Omit this option for a source build.

Nonempty grading calls the original judge and page-fetch services. Configure their keys in the
daemon environment with the names above. For native fetch settings, also register their names with
`--pass-env` (for example `WANDR_FETCH_BASE_URL` and `WANDR_FETCH_MODEL`). Explicit pass-through
values override the task template defaults only in the verifier phase.
An Agent API credential is separate from these judge/fetch credentials. Do not silently substitute
a different judge or label an ungraded model answer successful. Missing submissions are scored
through the native verifier and can be calibrated without judge calls.

```bash
orbit bench run wandr -t knowledge-product-metric-disclosure-evidence -m empty -n 'Native empty check'
orbit bench run wandr -t TASK \
  -m candidate=claude-code,auth=YOUR_PROFILE,model=YOUR_MODEL -n 'Native research sample'
```

Both suites preserve runner failures. Official Trials read the Trial's verifier directory
and do not support rescore. Old registrations keep their original execution path.
Fixture tests cover all native metric keys and invalid-score handling. A bounded legacy empty
calibration passed with the original environment and grader: valid zero reward, all twelve metrics,
saved after-phase evidence and confirmed cleanup. Nonempty model calibration and full-suite parity
remain unverified without the original judge/fetch services. Development validation is recorded in the task record.
