"""HarnessGrad evaluation provider: submit candidates to Orbit-owned benchmarks."""
from collections import defaultdict
import hashlib
import json
import re
from pathlib import Path
import shutil

from orbit_evals import (EvaluationClient, EvaluationError, evaluation_request, evaluation_samples,
                         source_digest, snapshot)
from ._binding import HarnessBinding, selected_agent


class HarnessGradProvider:
    def __init__(self, options):
        allowed = {'benchmark', 'work_root', 'orbit', 'folder', 'python', 'env', 'pass_env',
                   'mounts', 'requirements_digest', 'python_version', 'harness', 'bundle_from'}
        if set(options) - allowed:
            raise ValueError('unknown HarnessGrad evaluation settings: ' + ', '.join(sorted(set(options) - allowed)))
        if not options.get('benchmark') or not options.get('work_root'):
            raise ValueError('HarnessGrad Orbit provider requires benchmark and work_root')
        self.binding = HarnessBinding(options)
        self.options = dict(options)
        self.client = EvaluationClient(work_root=options['work_root'],
            orbit=options.get('orbit', ['orbit']), folder=options.get('folder', ''))
        self.catalogs = {}

    def catalog(self, dataset):
        native = self.client.catalog(self.options['benchmark'], agent=selected_agent(self.options))
        if self.binding.harness is None and (native.get('capabilities') or {}).get('candidateProtocol') != 'orbit.candidate/1':
            raise ValueError('benchmark does not support the Orbit candidate protocol')
        official = native.get('official')
        if not official:
            raise ValueError('benchmark must declare its official scoring rule')
        specs = native.get('metrics') or []
        name = official.get('metric', 'score')
        spec = next((value for value in specs if value['name'] == name), {})
        metric = {'name': name, 'direction': 'maximize' if spec.get('higherIsBetter', True) else 'minimize'}
        revision = native['benchmarkDigest']
        if native.get('benchmarkContentDigest'):
            pair = json.dumps([revision, native['benchmarkContentDigest']], separators=(',', ':'))
            revision = 'sha256:' + hashlib.sha256(pair.encode()).hexdigest()
        result = {'schema': 'harnessgrad.evaluation-catalog/1',
            'benchmark': {'id': self.options['benchmark'], 'revision': revision},
            'metric': metric,
            'tasks': [{'task_id': task['id'], 'goal': (task.get('public') or {}).get('prompt') or task.get('title', task['id']),
                       'metadata': {'tags': task.get('tags', [])}}
                      for task in native['tasks'] if task.get('supported', True)]}
        self.catalogs[dataset] = (native, result)
        return result

    def _candidate(self, candidate, context):
        if candidate.get('schema') != 'harnessgrad.evaluation-candidate/1':
            raise ValueError('unsupported HarnessGrad candidate protocol')
        source = Path(candidate['source']).resolve()
        runtime = candidate.get('runtime') or {}
        requirements = runtime.get('requirements') or candidate.get('install')
        if requirements:
            path = (source / requirements).resolve()
            if not path.is_relative_to(source) or not path.is_file():
                raise ValueError('candidate dependency lock must be inside its source')
            digest = 'sha256:' + hashlib.sha256(path.read_bytes()).hexdigest()
            if self.options.get('requirements_digest') != digest:
                raise ValueError('candidate dependencies are not prepared: configure requirements_digest for the existing benchmark image or explicit runtime mounts')
        if runtime.get('python') and self.options.get('python_version') != runtime['python']:
            raise ValueError('candidate Python version must match an explicitly prepared python_version')
        frozen = Path(context['artifacts_dir']) / 'orbit-candidate'
        snapshot(source, frozen)
        for name in ('_orbit_harnessgrad.py', '_orbit_harnessgrad_config.json'):
            if (frozen / name).exists():
                raise ValueError('candidate uses a reserved Orbit shim filename: ' + name)
        shutil.copyfile(Path(__file__).with_name('candidate_harnessgrad.py'), frozen / '_orbit_harnessgrad.py')
        settings = candidate['configuration']
        frozen_env = dict(settings['env'])
        credentials = dict(settings['credential_env'])
        for key, value in frozen_env.items():
            if value is not None and re.search(r'(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)(?:_|$)', key):
                raise ValueError('candidate secrets require credential references: ' + key)
        for key, value in self.options.get('env', {}).items():
            if re.search(r'(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)(?:_|$)', key):
                raise ValueError('use pass_env credential references instead of literal secret settings: ' + key)
            if key in frozen_env and frozen_env[key] != value:
                raise ValueError('provider env conflicts with effective candidate configuration: ' + key)
            frozen_env[key] = value
        if any(key != reference for key, reference in credentials.items()):
            raise ValueError('credential references must use the same destination name in the Orbit daemon')
        for name in self.options.get('pass_env', []):
            if name in frozen_env:
                raise ValueError('pass_env conflicts with effective candidate configuration: ' + name)
            credentials[name] = name
        (frozen / '_orbit_harnessgrad_config.json').write_text(json.dumps({
            'schema': 'orbit.harnessgrad-configuration/1', 'env': frozen_env,
            'credential_env': credentials}, sort_keys=True, allow_nan=False) + '\n')
        env = {key: value for key, value in frozen_env.items() if value is not None}
        pass_env = sorted(set(credentials.values()))
        return {'source': str(frozen), 'digest': source_digest(frozen),
            'command': [self.options.get('python', 'python3'), '/orbit-candidate/_orbit_harnessgrad.py'],
            'env': env, 'passEnv': pass_env, 'mounts': self.options.get('mounts', [])}

    def evaluate(self, candidate, task_ids, trials, context):
        if context.get('jobs', 1) != 1:
            raise ValueError('HarnessGrad jobs is a native worker limit; configure concurrency through Orbit resource policies instead')
        native, catalog = self.catalogs[context['dataset']]
        if self.binding.harness is None:
            execution = self._candidate(candidate, context)
            method = {'name': 'candidate', 'agent': 'external', 'candidate': execution}
            body = evaluation_request(self.options['benchmark'], method, task_ids, catalog=native,
                                      repetitions=trials)
        else:
            body = self.binding.request(self.client, self.options['benchmark'], native, task_ids,
                                        candidate['digest'], source=candidate['source'], repetitions=trials)
        result = self.client.evaluate(body, context=context)
        report = result['report']
        name = body['methods'][0]['name']
        if len(report['methods']) != 1 or report['methods'][0]['method'] != name:
            raise EvaluationError('unexpected method in Orbit benchmark report')
        method = report['methods'][0]
        scores, traces, verdicts = defaultdict(list), defaultdict(list), defaultdict(list)
        for entry in evaluation_samples(result, method=name):
            if entry['task'] not in task_ids or entry['evaluation'] != 'valid' or entry['value'] is None:
                raise EvaluationError('Orbit report contains unexpected or unmeasured task evidence')
            tid = entry['task']
            scores[tid].append(entry['value'])
            trace = ''
            solve = next((a for a in entry['artifacts'] if a['run_id'] == entry['solveRunId']), {})
            if 'candidate' in body['methods'][0]:
                for file in solve.get('files', []):
                    path = file.get('path', '') if isinstance(file, dict) else str(file)
                    if path.endswith('candidate-trace.jsonl'):
                        trace = self.client.read_artifact(entry['solveRunId'], path)
                        break
            if not trace and self.binding.harness is not None:
                trajectory = self.client.read_trajectory(entry['solveRunId'])
                if trajectory is not None:
                    trace = json.dumps(trajectory, ensure_ascii=False)
            traces[tid].append(trace)
            outcome = entry['outcome']
            review = outcome.get('review') or {}
            public_review = {key: review[key] for key in ('items', 'details') if key in review}
            evidence = {'benchmark': catalog['benchmark'], 'job_id': result['job']['id'],
                'benchmark_digest': native['benchmarkDigest'],
                'benchmark_content_digest': entry['benchmarkContentDigest'],
                'verification': entry['verification'],
                'trial': entry['trial'], 'solve_run_id': entry['solveRunId'],
                'verify_run_id': entry['verifyRunId'], 'metric': report['metric'],
                'value': entry['value'], 'evaluation': entry['evaluation'], 'review': public_review,
                'report_revision': entry['reportRevision'], 'method': name, 'identity': entry['identity']}
            detail = f"Benchmark {report['metric']}: {entry['value']}."
            if public_review:
                detail += '\n' + json.dumps(public_review, ensure_ascii=False, sort_keys=True)
            verdicts[tid].append({'kind': 'orbit-benchmark', 'score': entry['value'],
                'trial': entry['trial'], 'detail': detail, 'evidence': evidence,
                'solve_run_id': entry['solveRunId'], 'verify_run_id': entry['verifyRunId'],
                'metric': report['metric'], 'evaluation': entry['evaluation']})
        if set(scores) != set(task_ids) or any(len(values) != trials for values in scores.values()):
            raise EvaluationError('Orbit report does not cover every requested task and repetition')
        measurement = {'trials': trials,
            'per_task_aggregation': {'kind': 'arithmetic_mean', 'metric': report['metric'],
                                     'source': 'Orbit benchmark report task/sample metric values'},
            'per_task': {tid: sum(values) / len(values) for tid, values in scores.items()},
            'per_task_trials': dict(scores),
            'traces': {tid: bodies[0] for tid, bodies in traces.items()}, 'trial_traces': dict(traces),
            'verdicts': {tid: rows[0] for tid, rows in verdicts.items()}, 'trial_verdicts': dict(verdicts)}
        return {'schema': 'harnessgrad.evaluation-result/1', 'benchmark': catalog['benchmark'],
            'candidate_digest': candidate['digest'],
            'aggregate': {'value': method['official']['value'], 'metric': catalog['metric'],
                          'rule': report['official']},
            'measurement': measurement,
            'execution': {'status': 'succeeded', 'job_id': result['job']['id']},
            'cleanup': result['cleanup'], 'validity': {'valid': True}, 'artifacts': result['artifacts'],
            'report': report}

    def cancel(self):
        self.client.close()

    def close(self):
        self.client.close()


def create_provider(options):
    return HarnessGradProvider(options)
