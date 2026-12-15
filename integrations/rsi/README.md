# RSI integrations

These optional plugins translate framework candidates and Orbit feedback. The framework picks
the tasks and proposes changes. Orbit runs the benchmark, grades it and publishes the evidence.
You can also use the [evaluation SDK](../../docs/guides/rsi-evaluation.md) directly.

## Use a plugin

Use a framework checkout with its external evaluation hook. From the Orbit checkout, expose both
Python packages in the framework's environment for local development.

```sh
export PYTHONPATH="$PWD/packages/orbit/assets/python:$PWD/integrations/rsi${PYTHONPATH:+:$PYTHONPATH}"
```

| Framework option | Factory | Legacy factory |
| --- | --- | --- |
| HarnessGrad `--evaluation-provider` | `orbit_rsi.harnessgrad:create_provider` | `orbit_evals.adapters.harnessgrad:create_provider` |
| FlashRSI `evaluation.factory` | `orbit_rsi.flashrsi:create_evaluator` | `orbit_evals.adapters.flashrsi:create_evaluator` |

The legacy paths forward to the optional plugins. Keep both packages available while migrating.
See the [RSI guide](../../docs/guides/rsi-evaluation.md) for configuration and runtime requirements.

## Add a framework

A plugin can live in the framework's repository or in a separate Python package. Implement its
provider or evaluator hook and point the framework at your factory. No Orbit registration is
required. If the framework lacks a hook, keep the change at its evaluation call site.

For example, a provider can evaluate one Orbit method and return per-trial feedback.

```python
from orbit_evals import evaluation_request, feedback_samples

def measure(client, benchmark, method, task_ids, round_dir):
    catalog = client.catalog(benchmark, agent=method["agent"])
    body = evaluation_request(benchmark, method, task_ids, catalog=catalog)
    result = client.evaluate(body, checkpoint=round_dir, prefetch=())
    rows = feedback_samples(result, include=["verification"])
    return [(r["task"], r["seed"], r["value"], r["evidence"]["verification"]) for r in rows]
```

Use a unique checkpoint directory per logical evaluation and retain it across retries.
Use the report's official aggregate for comparisons. Request only the evidence the framework
needs, and preserve the status of missing traces. Invalid measurements must never become zeros.

Contributions here go in `orbit_rsi/<framework>/`. Keep framework imports local to that plugin.
Only use the public `orbit_evals` API for Orbit access. Avoid private SDK helpers, database reads
and Run directory scans. Include a short setup guide and checks for a valid zero, invalid feedback
and an interrupted round. State which framework version and real run you verified.
