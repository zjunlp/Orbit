# Loop and MiniAgent workspace agents

Use this example with the [RSI evaluation guide](../../../docs/guides/rsi-evaluation.md).
Orbit runs the selected candidate inside each benchmark workspace. The benchmark
owns the verifier. HarnessGrad and FlashRSI select the next candidate.

## Package the solver runtime

Use a dedicated, relocatable Linux CPython 3.12 prefix that matches the containers'
architecture and libc. Include the standard library, the OpenAI Python SDK and its
dependencies, requests and PyYAML, pinned for the versions of the agents in use.
The prefix must contain `bin/python3.12` and regular files only. Use a clean prefix
outside the checkout. Never package a home directory, caches, symlinks or credentials.
The task image needs a POSIX shell, mktemp, tail, tar and gzip.

```sh
python3 examples/rsi/workspace/pack.py "$PREFIX" "$STUDY/runtime" \
  --loop-version "$LOOP_VERSION" --miniagent-version "$MINIAGENT_VERSION" \
  --turns 32 --tokens 2048
orbit agent add "$STUDY/runtime/loop.json"
orbit agent add "$STUDY/runtime/miniagent.json"
```

Use an absolute study path and a new output directory. Record the printed SHA-256,
versions and candidate identities. The Loop registration sets `HG_AGENT_TIMEOUT_S`
to 600 seconds, matching the read timeout used in the tested MiniAgent setup.
The task's total deadline still applies. The single executable unpacks in an
isolated temporary directory for each solve. Point each registered CLI at a relay reachable
from its task containers. Read the scoped relay credential from a private file.

```sh
orbit auth add solver-loop --harness orbit-loop --kind relay \
  --base-url "$SOLVER_URL" --model "$SOLVER_MODEL" --key-stdin < "$RELAY_KEY_FILE"
orbit auth add solver-miniagent --harness orbit-miniagent --kind relay \
  --base-url "$SOLVER_URL" --model "$SOLVER_MODEL" --key-stdin < "$RELAY_KEY_FILE"
```

## Connect a candidate

Use the framework provider with `bundle_from: "."`. Keep the CLI runtime fixed while
the candidate changes. Review the exported tree before submitting it.

- HarnessGrad uses `orbit-loop` and `solver-loop`. The bundle root contains
  `harness.json` and its relative entrypoint. The entrypoint accepts `--task` and
  `--workdir`, reads the task's `goal` and writes a fresh `trace.jsonl` in the work
  directory. Use a release implementing this contract.
- FlashRSI uses `orbit-miniagent` and `solver-miniagent`. Select
  `bundle_scope: execution` to include `runtime/agent.py`, prompts, tools and skills.
  The editing scope remains under the algorithm's control.

Both drivers emit `orbit-trajectory.json` in the Agent home. They require evidence
of a response. During execution the driver checkpoints complete native events.
Loop uses the native event position as each shell call's ID so multiple commands
in one reply keep their own observations in both checkpoints and final exports.
When running as root in an Agent home owned by a non-root user, the driver
assigns each private temporary file to the original home owner and group before
atomic publication. Checkpoints and final files retain mode `0600` even when
the later container hook is delayed. Rebuild the runtime to use this change.
An interrupted trajectory carries `partial_trace` and omits unknown token counts.
A normal return replaces it with the final trajectory. Caught solver errors
discard the checkpoint. A candidate may earn zero with a valid trajectory. Check the
trial's execution, evaluation and cleanup separately. Calibrate with empty and
reference controls on a small development split before comparing schedulers.

## Optional DSH improvement worker

HarnessGrad launches its own resolved improver. For FlashRSI, import `DshWorker`
from [flash_dsh.py](flash_dsh.py) in the framework Python environment and supply
it as the worker for OPRO or GEPA. The worker accepts text requests only.

Use Linux with bubblewrap, zstd and Node at `/usr/bin/node`. Set `DSH_PACKAGE_ROOT`
to the self-contained CLI package with `lib/bin.js` and dependencies. Set
`DSH_SEED_HOME` to a credentials-free configuration containing a headless profile
with the desired model and relay. Supply only a short-lived relay credential via
`DEEPSEEK_API_KEY` in the worker process. Each request runs in a fresh directory
with a copy of the profile. The worker checks completion and the model reported
in the DSH v4 session before returning text and token counts. Keep the provider
credential outside both the candidate trees and the DSH workspace.
