"""HarnessGrad evaluation provider: submit candidates to Orbit-owned benchmarks."""
from contextlib import ExitStack
from copy import deepcopy
import hashlib
import json
import re
from pathlib import Path

from orbit_evals import (
    ChainSchedule, EvaluationClient, EvaluationConflict, evaluation_metric, evaluation_request,
    source_digest,
)

from .._binding import HarnessBinding, client_options, selected_agent, stage_snapshot
from .._scheduling import StructurePlan
from .._scoring import score_range
from .feedback import TRACE_PATH, measurement


class _HarnessGradSchedule(ChainSchedule):
    def _prepare_plan(self, plan):
        return StructurePlan(plan, methods=("dgm", "rrsi"))

    def _transition(self, previous, batch):
        if batch.startswith("eval-"):
            return None, None
        return super()._transition(previous, batch)


class HarnessGradProvider:
    def __init__(self, options):
        options = dict(options)
        scheduling = options.pop('scheduling', None)
        scale = options.pop('score_scale', 'native')
        if scale not in ('native', 'unit'):
            raise ValueError("score_scale must be 'native' or 'unit'")
        allowed = {'benchmark', 'work_root', 'orbit', 'folder', 'python', 'env', 'pass_env',
                   'mounts', 'requirements_digest', 'python_version', 'harness', 'bundle_from'}
        if set(options) - allowed:
            raise ValueError('unknown HarnessGrad evaluation settings: ' + ', '.join(sorted(set(options) - allowed)))
        if not options.get('benchmark') or not options.get('work_root'):
            raise ValueError('HarnessGrad Orbit provider requires benchmark and work_root')
        self.scheduling_workload = (
            _HarnessGradSchedule(options['work_root'], **scheduling)
            if scheduling is not None else None
        )
        self.binding = HarnessBinding(options)
        self.options = dict(options)
        if scale != 'native':
            self.options['score_scale'] = scale
        self.client = EvaluationClient(**client_options(options))
        self.catalogs = {}

    def catalog(self, dataset):
        native = self.client.catalog(self.options['benchmark'], agent=selected_agent(self.options))
        if self.binding.harness is None and (native.get('capabilities') or {}).get('candidateProtocol') != 'orbit.candidate/1':
            raise ValueError('benchmark does not support the Orbit candidate protocol')
        if not native.get('official'):
            raise ValueError('HarnessGrad requires an official benchmark aggregation rule')
        metric = evaluation_metric(native)
        if metric['direction'] != 'maximize':
            raise ValueError('HarnessGrad requires a metric to maximize')
        bounds = score_range(native, metric['name'], self.options.get('score_scale', 'native'))
        if bounds:
            metric.update(scale='unit', native_range=list(bounds))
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
        for name in ('_orbit_harnessgrad.py', '_orbit_harnessgrad_config.json'):
            if (source / name).exists():
                raise ValueError('candidate uses a reserved Orbit shim filename: ' + name)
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
        config = json.dumps({
            'schema': 'orbit.harnessgrad-configuration/1', 'env': frozen_env,
            'credential_env': credentials}, sort_keys=True, allow_nan=False) + '\n'
        env = {key: value for key, value in frozen_env.items() if value is not None}
        pass_env = sorted(set(credentials.values()))
        Path(context['artifacts_dir']).mkdir(parents=True, exist_ok=True)
        with ExitStack() as cleanup:
            frozen = stage_snapshot(cleanup, source, context['artifacts_dir'], 'orbit-source-', 'candidate',
                extra_files={'_orbit_harnessgrad.py': Path(__file__).with_name('candidate.py').read_bytes(),
                             '_orbit_harnessgrad_config.json': config.encode()})
            digest = source_digest(frozen)
            cleanup.pop_all()
        return {'source': str(frozen), 'digest': digest, 'feedback': TRACE_PATH,
            'command': [self.options.get('python', 'python3'), '/orbit-candidate/_orbit_harnessgrad.py'],
            'env': env, 'passEnv': pass_env, 'mounts': self.options.get('mounts', [])}

    def _intent(self, candidate, task_ids, trials, context, *, workload=None):
        native, catalog = self.catalogs[context['dataset']]
        # Call identity excludes the random staging directory, which belongs to the Ticket.
        data = {
            'candidate': {**candidate, 'source': source_digest(candidate['source'])},
            'tasks': list(task_ids), 'trials': trials, 'context': context,
            'benchmark': catalog['benchmark'], 'metric': catalog['metric'],
            'official': native['official'], 'options': self.options,
        }
        if workload is not None:
            data['workload'] = workload
        encoded = json.dumps(data, sort_keys=True, allow_nan=False, separators=(',', ':'))
        return hashlib.sha256(encoded.encode()).hexdigest()

    def evaluate(self, candidate, task_ids, trials, context, *, workload=None):
        if self.scheduling_workload is not None:
            self.scheduling_workload.check(workload, solves=len(task_ids) * trials)
        if context.get('jobs', 1) != 1:
            raise ValueError('HarnessGrad jobs is a native worker limit; configure concurrency through Orbit resource policies instead')
        checkpoint = Path(context['artifacts_dir']) / 'orbit'
        if (checkpoint / 'ticket.json').exists():
            return self.recover(candidate, task_ids, trials, context, workload=workload)

        native, catalog = self.catalogs[context['dataset']]
        workload = deepcopy(workload)
        intent = self._intent(candidate, task_ids, trials, context, workload=workload)
        benchmark = self.options['benchmark']
        if self.binding.harness is None:
            method = {'name': 'candidate', 'agent': 'external'}
            body = evaluation_request(benchmark, method, task_ids, catalog=native, repetitions=trials)
            body['methods'][0]['candidate'] = self._candidate(candidate, context)
        else:
            body = self.binding.request(self.client, benchmark, native, task_ids,
                                        candidate['digest'], source=candidate['source'], repetitions=trials)
        if workload is not None:
            body['workload'] = workload
        result = self.client.evaluate(body, context=context, checkpoint=checkpoint, intent=intent,
                                      on_invalid='return', prefetch=())
        return measurement(result, candidate['digest'], task_ids, trials, catalog, native)

    def recover(self, candidate, task_ids, trials, context, *, workload=None):
        """Reopen the exact submission, without reconstructing a source or bundle."""
        checkpoint = Path(context['artifacts_dir']) / 'orbit'
        if self.scheduling_workload is not None:
            self.scheduling_workload.check(workload, solves=len(task_ids) * trials)
        if not (checkpoint / 'ticket.json').exists():
            raise EvaluationConflict('the retained HarnessGrad round has no Orbit checkpoint')
        intent = self._intent(candidate, task_ids, trials, context, workload=workload)
        result = self.client.resume(checkpoint, intent=intent)
        native, catalog = self.catalogs[context['dataset']]
        return measurement(result, candidate['digest'], task_ids, trials, catalog, native)

    def cancel(self):
        self.client.close()

    def close(self):
        self.client.close()


def create_provider(options):
    return HarnessGradProvider(options)
