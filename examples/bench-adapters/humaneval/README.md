# HumanEval: fixed-input code generation

Direct external SDK adapter for [openai/human-eval](https://github.com/openai/human-eval/tree/312c5e5532f0e0470bf47f77a6243e02a61da530)
at commit `312c5e5532f0e0470bf47f77a6243e02a61da530`. The registered path is a checkout holding
the upstream `HumanEval.jsonl.gz`; the adapter checks its SHA256 before listing or running a task.

A trial is one of the 164 problems. The subject sees only the prompt (signature and docstring) and
returns a completion; tests and the canonical solution stay hidden.

## Select the subject

Existing registrations use the original model-completion variant. Register the same pinned data
under a second name to evaluate source candidates. From an Orbit checkout, run

```bash
orbit bench add humaneval-text /data/human-eval/data --adapter ./examples/bench-adapters/humaneval/adapter.py -c variant=text
orbit bench info humaneval-text --method external --json
```

Use the [shared evaluation SDK](../../../docs/guides/rsi-evaluation.md) with this registration and
an `external` method containing an `orbit.candidate/1` source candidate of input kind `text`.
Both variants support `oracle` and `empty`. Keep the source-candidate condition separate from
the original model baseline when comparing results. Orbit pins the dataset, adapter, subject,
verifier and supporting SDK files for each registration.

The text variant publishes the original Python prefix as `public.prompt`. Each candidate receives
one question in `$ORBIT_CANDIDATE_TASK`, keyed by the exact task ID. Write `$ORBIT_OUTPUT/answers.json`
as a single JSON object, for example `{"HumanEval/0":"    return False\n"}`. This is a format
example. Return the continuation including indentation, without Markdown fences or a repeated
prefix. The framework can edit the solve prompt. The verifier always uses the original prefix.

The independent verifier converts the answer to `completion.json` and runs the same tests and
timeout as the model variant. A wrong or empty continuation or a timeout earns zero. Missing or
malformed submissions are invalid (`sample_rejected`), as are missing or malformed check results
(`scorer_error`). The text variant reports the task mean of valid per-task pass@1 percentages
as its official aggregate. FlashRSI requires a valid result for every requested task. Its candidate
runtime mount must include the framework, the importable Agent implementation and their Python
dependencies, including PyYAML.

## Declaration

| Field | Contract |
| --- | --- |
| Identity | Upstream commit above and `HumanEval.jsonl.gz` pinned by SHA256. A mismatch fails the task listing instead of grading different problems. |
| Unit | One trial = one problem; scored by executing the original tests. |
| Input / visibility | Prompt only. `oracle` receives `canonical_solution` deliberately; `empty` submits an empty completion and `external` uses either a chat model or the separately registered text candidate. CLI Agent sessions are unsupported. |
| Output / stop | One completion per trial. No environment, no multi-turn loop. |
| Resources | `python:3.11-slim` by digest, no GPU, no devices, no network in verify. |
| Scoring | The upstream check program runs `prompt + completion + test + check(entry_point)` with a 3 s limit per problem, matching `evaluate_functional_correctness`. Binary pass@1; seeds are repeated samples. |
| Review | The submission, completion and verifier result. The text solve receives no separate problem file. |
| Trust | Verify re-runs the check from saved solve output with network disabled and recomputes the score; a solve-side score never decides the result. |
| Calibration | `oracle: max`, `empty: min`, `repeat: exact`. The empty completion leaves the body blank, which is a syntax error and fails every test. |

## Fixtures

`subject.py` shapes the completion request and `check.py` mirrors the upstream check program. Both
are covered by `test_adapter.py` without contacting a model.
