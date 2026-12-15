"""Offline doubles for the provider plus a real local solve-only shim process."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'packages/orbit/assets/python'))
from orbit_evals.adapters import harnessgrad


class FakeClient:
    def __init__(self, **options):
        self.work_root = Path(options["work_root"])
        self.work_root.mkdir(parents=True, exist_ok=True)
        self.body = None
        self.closed = 0
    def catalog(self, benchmark, *, agent=None):
        return {'benchmarkDigest': 'sha256:' + 'a' * 64,
            'capabilities': {'candidateProtocol': 'orbit.candidate/1'},
            'official': {'name': 'official', 'metric': 'score'}, 'metrics': [],
            'tasks': [{'id': 'one', 'title': 'Public', 'supported': True, 'public': {'prompt': 'Solve this.'}}]}
    def check(self, body):
        name = body["methods"][0]["name"]
        return {"revisions": {name: {"identity": {"exact": True, "digest": "sha256:" + "1"*64}}}}

    def read_trajectory(self, run_id):
        return {"steps": []}

    def evaluate(self, body, *, context):
        self.body = body
        entries = [{'task': 'one', 'evaluation': 'valid', 'value': 25 + index * 50,
                    'trial': str(index), 'solveRunId': 'solve', 'verifyRunId': 'verify'}
                   for index in range(body['seeds'])]
        return {'job': {'id': 'job'}, 'cleanup': {'complete': True},
            'trials': [{'id': e['trial'], 'method': body['methods'][0]['name'], 'task': e['task'],
                        'solveRunId': 'solve', 'verifyRunId': 'verify', 'outcome': {}} for e in entries],
            'report': {'metric': 'score', 'revision': 1, 'official': {'name': 'benchmark-rule'},
                       'methods': [{'method': body['methods'][0]['name'], 'official': {'value': 0.125}, 'entries': entries}]},
            'artifacts': [{'run_id': 'solve', 'files': [{'path': 'candidate-trace.jsonl'}]}]}
    def read_artifact(self, run_id, path):
        return '{"event":"fixture trace"}\n'
    def close(self):
        self.closed += 1


class ProviderTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.source = self.root / 'source'
        self.source.mkdir()
        (self.source / 'agent.py').write_text('print("synthetic agent")\n')
        (self.source / 'harness.json').write_text(json.dumps({'entrypoint': 'agent.py'}))
        patcher = patch.object(harnessgrad, 'EvaluationClient', FakeClient)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.provider = harnessgrad.create_provider({'benchmark': 'fixture', 'work_root': str(self.root / 'tickets')})
        self.catalog = self.provider.catalog('external-fixture')
        self.candidate = {'schema': 'harnessgrad.evaluation-candidate/1', 'source': str(self.source),
            'digest': 'native-source-digest', 'runtime': None, 'install': None,
            'configuration': {'env': {'HG_AGENT_MODEL': 'effective-model'},
                              'credential_env': {'HG_AGENT_API_KEY': 'HG_AGENT_API_KEY'}}}
        self.context = {'dataset': 'external-fixture', 'round': 0, 'artifacts_dir': str(self.root / 'round')}
        (self.root / 'round').mkdir()

    def test_framework_revision_tracks_reviewed_benchmark_content(self):
        native = self.provider.client.catalog("fixture")
        self.provider.client.catalog = lambda name, agent=None: native
        def revision():
            return self.provider.catalog("fixture")["benchmark"]["revision"]
        self.assertEqual(revision(), native["benchmarkDigest"])
        native["benchmarkContentDigest"] = "sha256:" + "b" * 64
        first = revision()
        self.assertEqual(first, revision())
        native["benchmarkContentDigest"] = "sha256:" + "c" * 64
        self.assertNotEqual(first, revision())

    def test_official_score_and_raw_trials_are_preserved(self):
        result = self.provider.evaluate(self.candidate, ['one'], 2, self.context)
        self.assertEqual(result['aggregate']['value'], 0.125)
        self.assertEqual(result['measurement']['per_task'], {'one': 50})
        self.assertEqual(result['measurement']['per_task_trials'], {'one': [25, 75]})
        self.assertIn('fixture trace', result['measurement']['traces']['one'])
        execution = self.provider.client.body['methods'][0]['candidate']
        self.assertEqual(execution['env']['HG_AGENT_MODEL'], 'effective-model')
        self.assertEqual(execution['passEnv'], ['HG_AGENT_API_KEY'])
        self.assertTrue((Path(execution['source']) / '_orbit_harnessgrad.py').is_file())
        self.assertEqual(execution['digest'], harnessgrad.source_digest(execution['source']))
        self.assertEqual(self.provider.client.body['expectedBenchmarkDigest'], 'sha256:' + 'a' * 64)

    def test_public_review_and_execution_identity_reach_native_verdict_fields(self):
        original = self.provider.client.evaluate
        def with_review(*args, **kwargs):
            result = original(*args, **kwargs)
            result['trials'] = [{'id': '0', 'method':'candidate', 'task':'one', 'solveRunId': 'solve', 'verifyRunId': 'verify',
                'outcome': {'review': {'items': [{'criterion': 'native checks', 'score': 0,
                    'reasoning': 'FAILED public-test-name'}], 'details': {'resolved': False},
                    'files': [{'path': 'private-evaluator-file'}], 'unknown_private': 'do not project'},
                    'score': 0, 'maxScore': 1}}]
            return result
        self.provider.client.evaluate = with_review
        result = self.provider.evaluate(self.candidate, ['one'], 1, self.context)
        verdict = result['measurement']['verdicts']['one']
        self.assertIn('FAILED public-test-name', verdict['detail'])
        self.assertEqual(verdict['evidence']['verify_run_id'], 'verify')
        self.assertEqual(verdict['evidence']['review']['details'], {'resolved': False})
        self.assertEqual(verdict['evidence']['value'], 25)
        self.assertNotIn('private-evaluator-file', json.dumps(verdict))
        self.assertNotIn('do not project', json.dumps(verdict))

    def test_registered_harness_on_cli_only_benchmark(self):
        options = {**self.provider.options, "harness": {"name": "h0", "agent": "custom", "auth": "example"}}
        provider = harnessgrad.create_provider(options)
        catalog = provider.client.catalog("fixture")
        catalog["capabilities"] = {"methods": ["cli"]}
        provider.client.catalog = lambda name, agent=None: catalog
        provider.catalog(self.context["dataset"])
        result = provider.evaluate(self.candidate, ["one"], 2, self.context)
        self.assertEqual(provider.client.body["methods"], [options["harness"]])
        self.assertIn("h0", provider.client.body["expectedIdentities"])
        self.assertEqual(json.loads(result["measurement"]["traces"]["one"]), {"steps": []})
        with self.assertRaisesRegex(ValueError, "fixed Harness"):
            provider.evaluate({**self.candidate, "digest": "edited"}, ["one"], 2, self.context)

    def test_reused_source_preserves_native_trace(self):
        selection = {"methods": [{"agent":"external", "name":"saved", "candidate":{"source":str(self.source)}}],
                     "expectedIdentities": {"saved":"sha256:"+"1"*64}}
        provider = harnessgrad.create_provider({**self.provider.options, "harness": selection})
        provider.catalog(self.context["dataset"])
        result = provider.evaluate(self.candidate, ["one"], 1, self.context)
        self.assertIn("fixture trace", result["measurement"]["traces"]["one"])

    def test_versioned_bundle_only_snapshots_selected_files(self):
        options = {**self.provider.options, "harness": {"name": "h0", "agent": "custom", "auth": "example"},
                   "bundle_from": "instructions"}
        provider = harnessgrad.create_provider(options)
        provider.catalog(self.context["dataset"])
        bundle = self.source / "instructions"
        bundle.mkdir()
        path = bundle / "AGENTS.md"
        path.write_text("v0")
        provider.evaluate(self.candidate, ["one"], 1, self.context)
        frozen = Path(provider.client.body["methods"][0]["bundle"])
        path.write_text("v1")
        self.assertEqual((frozen / "AGENTS.md").read_text(), "v0")
        self.assertFalse((frozen / "agent.py").exists())
        with self.assertRaisesRegex(ValueError, "relative path"):
            harnessgrad.create_provider({**options, "bundle_from": "../outside"})

    def test_candidate_protocol_is_required(self):
        original = self.provider.client.catalog('fixture')
        original['capabilities'] = {}
        self.provider.client.catalog = lambda name, agent=None: original
        with self.assertRaisesRegex(ValueError, 'candidate protocol'):
            self.provider.catalog('fixture')

    def test_official_rule_is_required(self):
        original = self.provider.client.catalog('fixture')
        original.pop('official')
        self.provider.client.catalog = lambda name, agent=None: original
        with self.assertRaisesRegex(ValueError, 'official scoring'):
            self.provider.catalog('fixture')

    def test_unprepared_dependencies_are_rejected(self):
        (self.source / 'requirements.lock').write_text('fixture==1\n')
        self.candidate['runtime'] = {'kind': 'python', 'python': '3.12', 'requirements': 'requirements.lock'}
        with self.assertRaisesRegex(ValueError, 'dependencies are not prepared'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)
        self.assertIsNone(self.provider.client.body)

    def test_effective_agent_settings_cannot_be_silently_overridden(self):
        self.provider.options['env'] = {'HG_AGENT_MODEL': 'different-model'}
        with self.assertRaisesRegex(ValueError, 'conflicts with effective'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)

    def test_literal_credentials_are_rejected(self):
        self.provider.options['env'] = {'HG_AGENT_API_KEY': 'synthetic-secret'}
        with self.assertRaisesRegex(ValueError, 'credential references'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)

    def test_native_worker_count_does_not_claim_orbit_concurrency(self):
        self.context['jobs'] = 4
        with self.assertRaisesRegex(ValueError, 'native worker limit'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)

    def test_explicit_unset_agent_setting_cannot_be_overridden(self):
        self.candidate['configuration']['env']['HG_AGENT_MODEL'] = None
        self.provider.options['env'] = {'HG_AGENT_MODEL': 'worker-default'}
        with self.assertRaisesRegex(ValueError, 'conflicts with effective'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)

    def test_literal_candidate_credentials_never_enter_the_snapshot(self):
        self.candidate['configuration']['env']['HG_AGENT_API_KEY'] = 'synthetic-literal-secret'
        with self.assertRaisesRegex(ValueError, 'credential references'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)
        self.assertFalse((Path(self.context['artifacts_dir']) / 'orbit-candidate' /
                          '_orbit_harnessgrad_config.json').exists())

    def test_candidate_cannot_supply_the_reserved_configuration(self):
        (self.source / '_orbit_harnessgrad_config.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'reserved Orbit shim filename'):
            self.provider.evaluate(self.candidate, ['one'], 1, self.context)

    def _configured_shim(self, assertion, worker_environment):
        (self.source / 'agent.py').write_text('import os\n' + assertion + '\n')
        execution = self.provider._candidate(self.candidate, self.context)
        frozen = Path(execution['source'])
        workdir = self.root / 'configured-work'
        workdir.mkdir()
        request = self.root / 'configured-task.json'
        output = self.root / 'configured-output'
        request.write_text(json.dumps({'schema': 'orbit.candidate/1', 'task_id': 'one',
            'instruction': 'Public instruction', 'input': {'kind': 'workspace'}, 'workdir': str(workdir)}))
        environment = {name: value for name, value in os.environ.items() if not name.startswith('HG_AGENT_')}
        environment.update(worker_environment)
        environment.update(ORBIT_CANDIDATE_TASK=str(request), ORBIT_OUTPUT=str(output))
        result = subprocess.run([sys.executable, str(frozen / '_orbit_harnessgrad.py')],
            env=environment, capture_output=True, text=True)
        return result, (frozen / '_orbit_harnessgrad_config.json').read_text()

    def test_shim_removes_unset_and_undeclared_worker_agent_defaults(self):
        self.candidate['configuration'] = {'env': {'HG_AGENT_MODEL': None, 'HG_AGENT_BACKEND': 'mock'},
                                            'credential_env': {}}
        result, text = self._configured_shim(
            "assert 'HG_AGENT_MODEL' not in os.environ\n"
            "assert 'HG_AGENT_IMAGE_ONLY' not in os.environ\n"
            "assert 'HG_AGENT_API_KEY' not in os.environ\n"
            "assert os.environ['HG_AGENT_BACKEND'] == 'mock'\n"
            "assert os.environ['ORBIT_OUTPUT'].endswith('configured-output')",
            {'HG_AGENT_MODEL': 'image-model', 'HG_AGENT_IMAGE_ONLY': 'image-value',
             'HG_AGENT_API_KEY': 'synthetic-image-secret'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIsNone(json.loads(text)['env']['HG_AGENT_MODEL'])
        self.assertNotIn('synthetic-image-secret', text)

    def test_shim_restores_parent_model_and_explicit_credential_reference(self):
        result, text = self._configured_shim(
            "assert os.environ['HG_AGENT_MODEL'] == 'effective-model'\n"
            "assert os.environ['HG_AGENT_API_KEY'] == 'synthetic-reference-secret'\n"
            "assert 'HG_AGENT_IMAGE_ONLY' not in os.environ",
            {'HG_AGENT_MODEL': 'image-model', 'HG_AGENT_IMAGE_ONLY': 'image-value',
             'HG_AGENT_API_KEY': 'synthetic-reference-secret'})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(text)['credential_env'], {'HG_AGENT_API_KEY': 'HG_AGENT_API_KEY'})
        self.assertNotIn('synthetic-reference-secret', text)

    def test_missing_credential_reference_fails_before_candidate_execution(self):
        result, text = self._configured_shim("raise AssertionError('candidate must not execute')", {})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('credential reference is unavailable', result.stderr)
        self.assertNotIn('candidate must not execute', result.stderr)

    def test_cancel_drains_client(self):
        self.provider.cancel()
        self.provider.close()
        self.assertEqual(self.provider.client.closed, 2)

    def test_solve_shim_only_calls_the_candidate_entrypoint(self):
        shim = Path(harnessgrad.__file__).with_name('candidate_harnessgrad.py')
        shutil.copyfile(shim, self.source / '_orbit_harnessgrad.py')
        (self.source / '_orbit_harnessgrad_config.json').write_text(json.dumps({
            'schema': 'orbit.harnessgrad-configuration/1', 'env': {}, 'credential_env': {}}))
        (self.source / 'agent.py').write_text('''import argparse, json, os
from pathlib import Path
p=argparse.ArgumentParser(); p.add_argument('--task'); p.add_argument('--workdir'); a=p.parse_args()
task=json.loads(Path(a.task).read_text())
assert task['goal']=='Public instruction'; assert task['task_id']=='one'
assert task['input']['kind']=='text'
assert Path(os.environ['HARNESSGRAD_STATE']).is_dir()
Path(os.environ['ORBIT_OUTPUT'],'answers.json').write_text(json.dumps({'one':'alpha'}))
Path(a.workdir,'trace.jsonl').write_text('{"event":"candidate"}\\n')
''')
        workdir, output = self.root / 'work', self.root / 'outputs'
        workdir.mkdir()
        request = self.root / 'request.json'
        request.write_text(json.dumps({'schema': 'orbit.candidate/1', 'task_id': 'one',
            'instruction': 'Public instruction', 'input': {'kind': 'text', 'questions': [{'id': 'one', 'prompt': 'x'}]},
            'workdir': str(workdir)}))
        result = subprocess.run([sys.executable, str(self.source / '_orbit_harnessgrad.py')],
            env={**os.environ, 'ORBIT_CANDIDATE_TASK': str(request), 'ORBIT_OUTPUT': str(output)},
            capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads((output / 'answers.json').read_text()), {'one': 'alpha'})
        self.assertIn('candidate', (output / 'candidate-trace.jsonl').read_text())


if __name__ == '__main__':
    unittest.main()
