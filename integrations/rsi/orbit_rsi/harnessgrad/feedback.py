"""Translate one published Orbit revision into HarnessGrad's per-repetition feedback."""
import json

from orbit_evals import EvaluationError, feedback_samples

from .._scoring import fitness

TRACE_PATH = 'candidate-trace.jsonl'


def _feedback(row, kind, catalog, native):
    recording = row['evidence'][kind]
    status = recording['status']
    content = recording.get('content')
    if (kind == 'agent_trajectory' and status in ('available', 'truncated')
            and not recording.get('pinned')):
        status = 'unpinned'
    trace = ''
    workspace_error = None
    if status in ('available', 'truncated') and content is not None:
        trace = content if kind == 'solve_feedback' else json.dumps(content, ensure_ascii=False)
        if kind == 'agent_trajectory' and isinstance(content, dict) and row['evaluation'] == 'invalid':
            extra = (content.get('final_metrics') or {}).get('extra') or {}
            if extra.get('stop_reason') == 'workspace_error' and isinstance(extra.get('error'), str):
                workspace_error = extra['error']

    verification = row['evidence']['verification']
    review = verification.get('review') or {}
    public = {k: review[k] for k in ('items', 'details') if k in review}
    bounds = catalog['metric'].get('native_range')
    native_score = row['value'] if row['evaluation'] == 'valid' else None
    score = fitness(native_score, bounds) if native_score is not None else None
    evidence = {
        'benchmark': catalog['benchmark'], 'job_id': row['job'],
        'benchmark_digest': native['benchmarkDigest'],
        'benchmark_content_digest': row['benchmarkContentDigest'],
        'report_revision': row['reportRevision'], 'method': row['method'], 'identity': row['identity'],
        'trial': row['trial'], 'seed': row['seed'], 'attempt': row.get('attempt'),
        'scoring': row.get('scoring'), 'solve_run_id': row['solveRunId'],
        'verify_run_id': row['verifyRunId'], 'verification': row['verification'],
        'metric': row['metric'], 'value': native_score, 'evaluation': row['evaluation'],
        'execution': row['outcome'].get('execution'), 'cleanup': row.get('cleanup'),
        'failure': row.get('failure'), 'review': public, 'review_status': verification['status'],
        'trace_format': 'jsonl' if kind == 'solve_feedback' else 'atif',
        'trace_status': status,
    }
    detail = f"Benchmark {row['metric']}: {score}. Evaluation: {row['evaluation']}."
    if bounds:
        evidence['native_range'] = bounds
        detail = (f"Normalized {row['metric']} is {score} (original {native_score}). "
                  f"Evaluation is {row['evaluation']}.")
    if row.get('failure'):
        detail += f" Failure: {row['failure']}."
    if workspace_error:
        # The CLI improver may see only the beginning of a long task page.
        summary = workspace_error.rstrip().rsplit('\n', 1)[-1]
        evidence['workspace_error'] = summary
        detail += '\nWorkspace error (candidate output): ' + summary
        if workspace_error.rstrip() != summary:
            detail += '\n' + workspace_error
    if public:
        detail += '\n' + json.dumps(public, ensure_ascii=False, sort_keys=True)
    verdict = {
        'kind': 'orbit-benchmark', 'score': score, 'trial': row['trial'],
        'detail': detail, 'evidence': evidence, 'solve_run_id': row['solveRunId'],
        'verify_run_id': row['verifyRunId'], 'metric': row['metric'], 'evaluation': row['evaluation'],
    }
    return trace, verdict


def measurement(result, candidate_digest, task_ids, trials, catalog, native):
    report = result['report']
    submitted = result['job']['spec']['methods'][0]
    if len(report['methods']) != 1 or report['methods'][0]['method'] != submitted['name']:
        raise EvaluationError('unexpected method in Orbit benchmark report')
    method = report['methods'][0]
    path = submitted.get('candidate', {}).get('feedback')
    kind = 'solve_feedback' if path == TRACE_PATH else 'agent_trajectory'
    traces = {task: [''] * trials for task in task_ids}
    verdicts = {task: [None] * trials for task in task_ids}
    for row in feedback_samples(result, method=submitted['name'], include=('verification', kind)):
        task, seed = row['task'], row.get('seed')
        if (task not in verdicts or type(seed) is not int or not 1 <= seed <= trials
                or verdicts[task][seed - 1]):
            raise EvaluationError('unexpected task or repetition in Orbit feedback')
        if row['metric'] != catalog['metric']['name']:
            raise EvaluationError('Orbit metric changed after HarnessGrad catalog selection')
        traces[task][seed - 1], verdicts[task][seed - 1] = _feedback(row, kind, catalog, native)

    scores, invalid = {}, {}
    for task, rows in verdicts.items():
        if None in rows:
            raise EvaluationError('Orbit report does not cover every requested task and repetition')
        failures = [v['evidence'] for v in rows if v['score'] is None]
        if failures:
            invalid[task] = {
                'stage': 'evaluation',
                'detail': ', '.join(
                    f"{f['seed']}: {f.get('workspace_error') or f['failure'] or f['evaluation']}"
                    for f in failures),
                'trials': failures,
            }
        else:
            scores[task] = [v['score'] for v in rows]

    official = method['official']
    validity = result['validity']
    valid = (validity['valid'] and not invalid and official['value'] is not None
             and not official.get('partial'))
    if not valid:
        validity = {'valid': False, 'reason': validity.get('reason') or 'incomplete task measurement'}
    bounds = catalog['metric'].get('native_range')
    source = 'Orbit benchmark official metric values'
    if bounds:
        source += ' scaled to [0, 1]'
    measured = {
        'trials': trials, 'planned_task_ids': list(task_ids),
        'per_task_aggregation': {'kind': 'arithmetic_mean', 'metric': catalog['metric']['name'],
                                 'source': source},
        'per_task': {task: sum(values) / trials for task, values in scores.items()},
        'per_task_trials': scores, 'invalid': invalid,
        'traces': {task: rows[0] for task, rows in traces.items()}, 'trial_traces': traces,
        'verdicts': {task: rows[0] for task, rows in verdicts.items()}, 'trial_verdicts': verdicts,
    }
    # Orbit's method totals count each shared solve once.
    usage = method.get('tokenUsage') or {}
    tokens = usage.get('tokens') or {}
    if (valid and usage.get('runs') and usage['runs'] == usage['recordedRuns'] and
            tokens.get('input') is not None and tokens.get('output') is not None):
        measured['tokens'] = {**tokens, 'scope': 'complete', 'tasks_total': len(task_ids),
                              'tasks_reported': len(task_ids)}
    return {
        'schema': 'harnessgrad.evaluation-result/1', 'benchmark': catalog['benchmark'],
        'candidate_digest': candidate_digest, 'measurement': measured,
        'aggregate': {'value': fitness(official['value'], bounds) if valid else None,
                      'metric': catalog['metric'], 'rule': report['official']},
        'execution': {'status': 'succeeded', 'job_id': result['job']['id']},
        'cleanup': result['cleanup'], 'validity': validity, 'report': report,
    }
