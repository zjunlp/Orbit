# Loop, MiniSWE and MiniAgent workspace agents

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

## Prepare MiniSWE for HarnessGrad

Use HarnessGrad's reviewed mini-SWE-agent 2.4.6 source. The builder checks the
package against its source manifest and carries the license into the bundle.
Keep the original agent loop, local environment, tool parser and YAML prompts.
The entrypoint supplies an OpenAI-compatible chat client, records token usage
and returns tool results to the agent. The relay must support chat completions
with tool calls. A provider key belongs only in the upstream relay.

Use a prefix with the OpenAI SDK, Jinja2, PyYAML, python-dotenv, platformdirs,
rich, Pydantic and their dependencies. Use a dedicated editor virtual environment
with the same dependencies inside the method sandbox. The solver prefix and the
editor must remain separate from the editable candidate.

```sh
python3 examples/rsi/workspace/miniswe_bundle.py "$HG/base_harness/miniswe" "$STUDY/h0"
cp -a "$STUDY/h0" "$STUDY/editor"
python3 examples/rsi/workspace/pack.py "$PREFIX" "$STUDY/runtime" \
  --miniswe-version 2.4.6 --turns 32 --tokens 8192
orbit agent add "$STUDY/runtime/miniswe.json"
orbit auth add solver-miniswe --harness orbit-miniswe --kind relay \
  --base-url "$SOLVER_URL" --model "$SOLVER_MODEL" --key-stdin < "$RELAY_KEY_FILE"
```

For the fixed editor, create an executable `$STUDY/editor/mini` as follows.

```sh
#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
exec "$here/../editor-env/bin/python3.12" -I -B "$here/agent.py" "$@"
```

Use a HarnessGrad checkout supporting `argv_style: miniswe`. Running candidates
through Orbit also requires the [external evaluation hooks](../../../docs/guides/rsi-evaluation.md#harnessgrad).
The editor can be used independently. Point
`HG_IMPROVER_CONFIG` at a private registry with a `miniswe` CLI entry.
Set `launcher` to the absolute editor launcher path and include the prefix
and editor environment in `runtime`. Supply `base_url`, `model`, `provider` and
`api_key_env: HG_IMPROVER_API_KEY`. Use a separate scoped relay token for the
editor. Select `--harness-path "$STUDY/h0" --improver miniswe`. The editor
must submit successfully for its changes to be accepted. Its role-specific instructions
cover file edits and structured reviews. Every tool observation includes a remaining
turn count, a clipped output and the required submission command. Only return codes,
step counts, usage and exit status are recorded as additional diagnostics. The solver
keeps the original MiniSWE templates.

Check both CLIs against a synthetic loopback endpoint without running a benchmark.

```sh
ORBIT_MINISWE_FIXTURE="$STUDY" python3 -B scripts/test_rsi_miniswe.py
```

## Connect a candidate

Use the framework provider with `bundle_from: "."`. Keep the CLI runtime fixed while
the candidate changes. Review the exported tree before submitting it.

- HarnessGrad uses `orbit-loop` and `solver-loop`. The bundle root contains
  `harness.json` and its relative entrypoint. The entrypoint accepts `--task` and
  `--workdir`, reads the task's `goal` and writes a fresh `trace.jsonl` in the work
  directory. Use a release implementing this contract.
- For MiniSWE, select `orbit-miniswe` and `solver-miniswe` with the same HarnessGrad
  bundle scope. The entrypoint writes to the private `HG_TRACE_PATH` outside the task
  checkout. A final event records the native stop reason. The model's reasoning
  field stays in the chat session and is omitted from the published trajectory.
- FlashRSI uses `orbit-miniagent` and `solver-miniagent`. Select
  `bundle_scope: execution` to include `runtime/agent.py`, prompts, tools and skills.
  The editing scope remains under the algorithm's control.

All three drivers emit `orbit-trajectory.json` in the Agent home. Scoring requires
evidence of a response. During execution the driver checkpoints complete native events.
Loop uses the native event position as each shell call's ID so multiple commands
in one reply keep their own observations in both checkpoints and final exports.
When running as root in an Agent home owned by a non-root user, the driver
assigns each private temporary file to the original home owner and group before
atomic publication. Checkpoints and final files retain mode `0600` even when
the later container hook is delayed. Rebuild the runtime to use this change.
An interrupted trajectory carries `partial_trace` and omits unknown token counts.
A normal return replaces it with the final trajectory. A candidate may earn zero
with a valid trajectory. Check execution, evaluation and cleanup separately.

### Diagnose a failed workspace

Rebuild the solver with `pack.py` for runtime 1.4.0 and update the daemon and
HarnessGrad provider together. On a caught failure the driver saves the native
trace, if present, as `orbit-failed-trace.jsonl` in the private Agent home.
This copy preserves the exact bytes, including an incomplete final line. It may
contain sensitive text. Keep it private. If the entire driver is killed before
it can handle the failure, only the last published checkpoint may be available.

The driver also publishes a truncated ATIF with the recoverable steps and
`final_metrics.extra.stop_reason` set to `workspace_error`. The error field contains
the last 64 KiB of child stderr or the driver exception. A crash before any reply
includes the task without inventing a model response. The driver still exits with
an error and the trial stays invalid even if Harbor produced a reward.

For invalid training tasks with a report-pinned, deliverable ATIF, the HarnessGrad
provider puts the exception summary first in the verdict detail, followed by the
diagnostic. Inspect `evidence/tasks/<task>.json` and `evidence/traces/<task>.jsonl`
in the CLI improver workspace. Normal evidence delivery rules apply to this ATIF.
Calibrate with empty and reference controls on a small development split before
comparing schedulers.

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

## Measure model and tool calls

Runtime 1.3.0 and later collect per-Run timings by default. Set `SOLVER_TIMING=0` in the solver
environment to disable collection. Use a fresh Agent home for each solve. The collector
exclusively creates a private `orbit-timing.jsonl` there. It appends a start record and a completion
per observed call, then a count when coverage checks pass. Unmatched starts preserve
evidence of interruptions. Both the 4,096-call and 2 MiB limits apply per Run. A failure to create or append this
optional file leaves solving enabled. The daemon reads it on [schedule export](../../../docs/guides/schedule-trace.md).
Normal scoring and trajectory files are independent.

The collector wraps non-streaming sync and async HTTPX sends to chat completions and
responses at `SOLVER_BASE_URL`. Every attempt receives a random `X-Orbit-Request-Id`.
Loop and MiniSWE measure shell subprocesses using `-c`. MiniAgent measures its tool dispatcher.
The collector records recognized application retries, retry sleeps and supported nonzero
exits, cancellations and timeouts. Retry numbers require an observed counter. The
collector checks model and tool coverage against available trajectory evidence.
If a candidate switches to streaming, other HTTP clients, a different endpoint or another
tool path, check coverage again. If neither solver hook observes a model attempt, the
Run has partial coverage. Instrumentation is local to the solver interpreter.

For a compatible non-streaming gateway use [gateway_timing.py](gateway_timing.py).
Create one `GatewayTiming(request.headers)` immediately before forwarding. Keep the
correlation ID at the gateway. Forward only the usual upstream headers. Call `finish()`
as soon as the entire response body is available, including on HTTP errors. Merge
`response_headers()` into the downstream response and include `log_fields()` in the
final request record even on cancellation or connection failure. Without a complete
response, the gateway log marks elapsed time as incomplete. The Agent accepts a gateway
duration only if the returned ID matches. It can measure its own wait with an older relay.

Optionally keep one `LoadSamples()` in the gateway. Feed it per-endpoint `running`,
`waiting`, `kvCachePct` and `gpuPct` readings using `observe(endpoint, **readings)`.
Use `cache_percent(metrics)` for an unambiguous vLLM KV gauge. Pass the short label and
sampler to `GatewayTiming(request.headers, endpoint=label, samples=samples)`. Each
reading expires independently after 12 seconds by default. After `finish()`, call
`completion(usage, headers)` with the response usage object and upstream response
headers. Token counts come from reported usage. Per-request `X-Orbit-TTFT-Ms` and
`X-Orbit-TPOT-Ms` are optional. Omit them without a measured value.

Package and register a new runtime for a new study. Pin the runtime, gateway and collector
versions together and verify a small test against the chosen candidates. Keep ongoing
studies on their existing versions. The same Agent home must reach Orbit after the solve.
