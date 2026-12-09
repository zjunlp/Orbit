"""Synthetic privacy, integrity and failure checks; not a substitute for native calibration."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import adapter

class AdapterTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.req = {'benchmark': {'path': str(self.root), 'config': {}}, 'trial': {
            'task': 'a', 'staging': str(self.root/'stage'), 'method': {'agent': 'codex'}}}
        self.row = {'instance_id': 'a', 'repo': 'fixture', 'base_commit': 'abcd', 'problem_statement': 'Fix the issue',
            'patch': 'secret reference', 'test_patch': 'secret tests', 'FAIL_TO_PASS': '["secret criterion"]'}
        mock = patch.object(adapter, 'inputs', return_value=([self.row], 'hash', {'a': 'sha256:'+'a'*64}))
        mock.start(); self.addCleanup(mock.stop)

    def test_subject_cannot_read_grading_data(self):
        run = adapter.solve(self.req)['spec']
        task = json.loads((self.root/'stage/solve/task.json').read_text())
        self.assertTrue(run['root'])
        self.assertNotIn('patch', task)
        self.assertNotIn('secret', json.dumps(task))
        self.assertEqual({x['target'] for x in run['mounts']}, {'/input', '/adapter/runtime.py'})

    def test_cli_and_framework_candidates_receive_same_answer_retrieval_policy_without_private_data(self):
        instructions = []
        for method in [{'agent': 'codex'}, {'agent': 'external', 'candidate': {'command': ['python3', '/candidate.py']}}]:
            with self.subTest(method=method):
                self.req['trial']['method'] = method
                run = adapter.solve(self.req)['spec']
                instruction = run['agentTask']['instruction']
                instructions.append(instruction)
                self.assertIn('only the supplied problem_statement and local repository', instruction)
                self.assertIn('Do not retrieve or search online issues, pull requests, commits, patches, reference solutions or dataset answers', instruction)
                self.assertIn('only for model APIs, necessary environment dependencies and original tests', instruction)
                self.assertIn('finite timeout', instruction)
                self.assertIn('The repository is at /testbed.', instruction)
                self.assertIn('Base commit: ' + self.row['base_commit'], instruction)
                self.assertIn(self.row['problem_statement'], instruction)
                self.assertEqual(run['agentTask']['wrapper'], ['python', '/adapter/runtime.py', 'candidate', '--export-workspace-patch'])
                task = json.loads((self.root / 'stage/solve/task.json').read_text())
                self.assertEqual(task['problem_statement'], self.row['problem_statement'])
                self.assertNotIn('secret', instruction + json.dumps(task))
                self.assertNotIn('FAIL_TO_PASS', json.dumps(task))
        self.assertEqual(instructions[0], instructions[1])

    def test_public_catalog_appends_policy_without_rewriting_original_issue_or_exposing_answers(self):
        original = 'Original issue text.\nhttps://example.org/reported-problem'
        self.row['problem_statement'] = original
        public = adapter.tasks(self.req)['tasks'][0]['public']['prompt']
        self.assertEqual(public, original + '\n\nBenchmark execution policy:\n' + adapter.EXECUTION_POLICY)
        self.assertEqual(self.row['problem_statement'], original)
        self.assertNotIn('secret', public)

    def test_task_file_carries_bound_policy_for_external_and_control_methods(self):
        for method in [{'agent': 'external', 'entrypoint': 'python /candidate.py'}, {'agent': 'oracle'}, {'agent': 'empty'}]:
            with self.subTest(method=method):
                self.req['trial']['method'] = method
                adapter.solve(self.req)
                task = json.loads((self.root / 'stage/solve/task.json').read_text())
                self.assertEqual(task['execution_policy'], adapter.EXECUTION_POLICY)
                self.assertEqual(task['problem_statement'], self.row['problem_statement'])
                self.assertEqual('patch' in task, method['agent'] == 'oracle')
        saved = self.root / 'saved/collected/input'; saved.mkdir(parents=True)
        (saved / 'task.json').write_text((self.root / 'stage/solve/task.json').read_text())
        self.req['solve'] = {'output': str(self.root / 'saved')}
        with patch.object(adapter, 'EXECUTION_POLICY', 'changed policy'):
            with self.assertRaisesRegex(ValueError, 'execution policy changed'):
                adapter.stage(self.req, 'verify')

    def test_image_change_rejected_during_verification(self):
        adapter.solve(self.req)
        solve = self.root/'saved/collected/input'; solve.mkdir(parents=True)
        saved = json.loads((self.root/'stage/solve/task.json').read_text())
        saved['source']['image'] = 'sha256:'+'b'*64
        (solve/'task.json').write_text(json.dumps(saved))
        self.req['solve'] = {'output': str(self.root/'saved')}
        with self.assertRaisesRegex(ValueError, 'changed'):
            adapter.stage(self.req, 'verify')

    def test_verifier_receives_required_tests_but_not_reference_patch(self):
        adapter.solve(self.req)
        solve = self.root/'saved/collected/input'; solve.mkdir(parents=True)
        (solve/'task.json').write_text((self.root/'stage/solve/task.json').read_text())
        self.req['solve'] = {'output': str(self.root/'saved')}
        staged, _ = adapter.stage(self.req, 'verify')
        private = json.loads((staged/'instance.json').read_text())
        self.assertEqual(private['test_patch'], 'secret tests')
        self.assertEqual(private['FAIL_TO_PASS'], '["secret criterion"]')
        self.assertNotIn('patch', private)

    def test_broken_grader_is_invalid_and_false_is_valid_zero(self):
        self.req['verify'] = {'output': str(self.root)}
        self.assertTrue(adapter.score(self.req)['invalid'])
        (self.root/'result.json').write_text(json.dumps({'task': 'a', 'resolved': False}))
        self.assertEqual(adapter.score(self.req)['score'], 0)
        self.assertFalse(adapter.score(self.req)['invalid'])

    def test_review_exposes_native_failures_without_reference_or_test_patch(self):
        self.req['verify'] = {'output': str(self.root)}
        result = {'task': 'a', 'resolved': False, 'harnessVersion': '3.0.15',
                  'tests_status': {'FAIL_TO_PASS': {'success': ['test_fix'], 'failure': []},
                                   'PASS_TO_PASS': {'success': [], 'failure': ['test_regression']}},
                  'patch': 'private reference', 'test_patch': 'private test body'}
        (self.root/'result.json').write_text(json.dumps(result))
        score = adapter.score(self.req)
        self.assertEqual(score['score'], 0)
        self.assertEqual(score['review']['details']['FAIL_TO_PASS_passed'], 1)
        self.assertEqual(score['review']['details']['PASS_TO_PASS_failed'], 1)
        self.assertIn('test_regression', score['review']['items'][1]['reasoning'])
        self.assertNotIn('private', json.dumps(score))


class DatasetIdentityTest(unittest.TestCase):
    """Small synthetic rows exercise validation; the official dataset stays outside Git."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.rows = [{'instance_id': 'b', 'repo': 'fixture', 'problem_statement': 'Unicode 问题'},
                     {'instance_id': 'a', 'repo': 'fixture', 'problem_statement': 'Another issue'}]
        self.req = {'benchmark': {'path': str(self.root), 'config': {}}}
        checker = patch.object(adapter, 'checked_source')
        checker.start(); self.addCleanup(checker.stop)

    def data(self, rows):
        import hashlib
        raw = json.dumps(rows, ensure_ascii=False, indent=2).encode()
        path = self.root / 'data.json'; path.write_bytes(raw)
        self.req['benchmark']['config'].update(data=str(path), dataSha256=hashlib.sha256(raw).hexdigest())

    def verified(self):
        descriptor = dict(adapter.RELEASE['datasets']['Verified-test'], rows=len(self.rows),
                          canonicalSha256=adapter.canonical_dataset_digest(self.rows))
        release = dict(adapter.RELEASE, datasets={'Verified-test': descriptor})
        mocked = patch.object(adapter, 'RELEASE', release)
        mocked.start(); self.addCleanup(mocked.stop)
        self.req['benchmark']['config']['variant'] = 'Verified-test'
        self.data(self.rows)

    def test_lite_default_is_preserved_and_unprepared_tasks_remain_visible(self):
        self.data(self.rows)
        result = adapter.tasks(self.req)
        self.assertEqual(result['capabilities']['identity']['variant'], 'Lite-test')
        self.assertEqual(len(result['tasks']), 2)
        self.assertTrue(all(not row['supported'] for row in result['tasks']))

    def test_verified_provenance_and_raw_file_hash_are_exposed(self):
        self.verified()
        result = adapter.tasks(self.req)
        self.assertEqual(result['capabilities']['identity']['variant'], 'Verified-test')
        conditions = result['capabilities']['conditions']['Dataset']
        self.assertIn('c104f840cc67f8b6eec6f759ebc8b2693d585d4a', conditions)
        self.assertIn(self.req['benchmark']['config']['dataSha256'], conditions)

    def test_verified_accepts_reordered_rows_and_different_json_whitespace(self):
        self.verified()
        self.data(list(reversed(self.rows)))
        self.assertEqual(len(adapter.inputs(self.req)[0]), 2)

    def test_verified_rejects_truncation_and_changed_content_even_with_updated_file_hash(self):
        self.verified()
        for rows in [self.rows[:1], [dict(self.rows[0], problem_statement='altered'), self.rows[1]]]:
            with self.subTest(rows=rows):
                self.data(rows)
                with self.assertRaisesRegex(ValueError, 'original rows'):
                    adapter.inputs(self.req)

    def test_verified_rejects_other_dataset_revision(self):
        self.verified()
        self.req['benchmark']['config']['datasetRevision'] = 'main'
        with self.assertRaisesRegex(ValueError, 'pinned official dataset revision'):
            adapter.inputs(self.req)

    def test_rejects_mutable_image_tags(self):
        self.data(self.rows)
        images = self.root / 'images.json'
        images.write_text(json.dumps({'a': 'swebench/example:latest'}))
        self.req['benchmark']['config']['imageMap'] = str(images)
        with self.assertRaisesRegex(ValueError, 'immutable'):
            adapter.inputs(self.req)

    def test_raw_file_hash_is_checked_before_canonical_identity(self):
        self.verified()
        self.req['benchmark']['config']['dataSha256'] = '0' * 64
        with self.assertRaises(ValueError):
            adapter.inputs(self.req)


class RuntimeFailureTest(unittest.TestCase):
    def test_runtime_exception_is_recorded_as_error_without_a_false_score(self):
        import runtime
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); source = {'dataset': 'synthetic'}
            (root / 'task.json').write_text(json.dumps({'task': 'fixture', 'source': source}))
            with patch.object(runtime, 'verify', side_effect=RuntimeError('grader unavailable')):
                runtime.run('verify', src=root, solve=root, out=root / 'output')
            result = json.loads((root / 'output/result.json').read_text())
            self.assertIn('grader unavailable', result['error'])
            self.assertNotIn('resolved', result)


class CertificateBundleTest(unittest.TestCase):
    """Public system certificates and synthetic tasks; no network or model access."""

    def setUp(self):
        AdapterTest.setUp(self)
        system = Path('/etc/ssl/certs/ca-certificates.crt')
        if not system.is_file():
            self.skipTest('requires an installed public system CA bundle')
        self.bundle = self.root / 'bundle.pem'
        self.raw = system.read_bytes()
        self.configure(self.raw)
        self.row['repo'] = 'psf/requests'

    def configure(self, raw):
        import hashlib
        self.bundle.write_bytes(raw)
        self.req['benchmark']['config'].update(caBundle=str(self.bundle), caBundleSha256=hashlib.sha256(raw).hexdigest())

    def save_solve(self):
        solve = self.root / 'saved/collected/input'; solve.mkdir(parents=True)
        (solve / 'task.json').write_bytes((self.root / 'stage/solve/task.json').read_bytes())
        self.req['solve'] = {'output': str(self.root / 'saved')}

    def test_checked_bytes_are_frozen_and_same_readonly_target_is_used_for_both_phases(self):
        solve = adapter.solve(self.req)['spec']
        self.save_solve()
        staged, image = adapter.stage(self.req, 'verify')
        verify = adapter.run_spec(staged, image)
        for phase, run in [('solve', solve), ('verify', verify)]:
            mounted = next(m for m in run['mounts'] if m['target'] == '/testbed/requests/cacert.pem')
            self.assertEqual(mounted['mode'], 'ro')
            self.assertEqual(Path(mounted['source']).read_bytes(), self.raw)
            self.assertEqual(Path(mounted['source']).parent, self.root / 'stage' / phase)
        task = json.loads((self.root / 'stage/solve/task.json').read_text())
        self.assertEqual(task['source']['caBundleSha256'], self.req['benchmark']['config']['caBundleSha256'])
        self.assertNotIn(str(self.bundle), json.dumps(task))
        self.assertNotIn('BEGIN CERTIFICATE', json.dumps(task))
        self.assertEqual(solve['agentTask']['wrapper'], ['python', '/adapter/runtime.py', 'candidate', '--export-workspace-patch'])
        self.assertIn('conda activate testbed', solve['agentTask']['instruction'])
        self.bundle.write_bytes(b'changed after staging')
        self.assertEqual((self.root / 'stage/solve/ca-bundle.pem').read_bytes(), self.raw)

    def test_new_valid_ca_digest_cannot_rescore_old_solve(self):
        adapter.solve(self.req)
        self.save_solve()
        self.configure(self.raw + b'\n')
        with self.assertRaisesRegex(ValueError, 'changed since solve'):
            adapter.stage(self.req, 'verify')

    def test_changed_bytes_with_old_digest_and_unpaired_config_are_rejected(self):
        self.bundle.write_bytes(self.raw + b'\n')
        with self.assertRaisesRegex(ValueError, 'SHA-256 mismatch'):
            adapter.certificate_bundle(self.req)
        del self.req['benchmark']['config']['caBundleSha256']
        with self.assertRaisesRegex(ValueError, 'configured together'):
            adapter.certificate_bundle(self.req)

    def test_matching_hash_does_not_accept_invalid_certificate_or_private_key_or_oversize(self):
        for raw, message in [(b'not a certificate', 'valid ASCII PEM'),
                             (self.raw + b'\nPRIVATE KEY\n', 'only a CA certificate'),
                             (b'x' * (1024 * 1024 + 1), 'up to 1 MiB')]:
            with self.subTest(message=message):
                self.configure(raw)
                with self.assertRaisesRegex(ValueError, message):
                    adapter.certificate_bundle(self.req)

    def test_other_repositories_and_disabled_overlay_do_not_inherit_certificate_mounts(self):
        adapter.solve(self.req)
        self.row['repo'] = 'another/repo'
        run = adapter.solve(self.req)['spec']
        self.assertNotIn('/testbed/requests/cacert.pem', [m['target'] for m in run['mounts']])
        self.assertEqual(run['agentTask']['wrapper'], ['python', '/adapter/runtime.py', 'candidate', '--export-workspace-patch'])
        self.assertNotIn('caBundleSha256', json.loads((self.root / 'stage/solve/task.json').read_text())['source'])
        self.row['repo'] = 'psf/requests'
        self.req['benchmark']['config'] = {}
        run = adapter.solve(self.req)['spec']
        self.assertNotIn('/testbed/requests/cacert.pem', [m['target'] for m in run['mounts']])

    def test_official_certificate_changes_are_unsupported_in_catalog_and_rejected_at_stage(self):
        headers = ['diff --git a/requests/cacert.pem b/requests/cacert.pem\nBinary files differ',
                   '--- a/requests/cacert.pem\t2013-01-01\n+++ b/requests/cacert.pem',
                   'rename from requests/cacert.pem\nrename to moved.pem',
                   'copy from another.pem\ncopy to requests/cacert.pem']
        for key in ('patch', 'test_patch'):
            for header in headers:
                with self.subTest(key=key, header=header):
                    row = dict(self.row, **{key: header})
                    with patch.object(adapter, 'inputs', return_value=([row], 'hash', {'a': 'sha256:' + 'a' * 64})):
                        task = adapter.tasks(self.req)['tasks'][0]
                        self.assertFalse(task['supported'])
                        self.assertIn('conflicts', task['reason'])
                        with self.assertRaisesRegex(ValueError, 'conflicts'):
                            adapter.stage(self.req, 'solve')

    def test_legacy_external_command_uses_same_candidate_preparation(self):
        self.req['trial']['method'] = {'agent': 'external', 'entrypoint': '/runtime/python /candidate/solve.py'}
        run = adapter.solve(self.req)['spec']
        self.assertEqual(run['command'], ['python', '/adapter/runtime.py', 'candidate', '/runtime/python', '/candidate/solve.py'])
        self.assertNotIn('agentTask', run)


class CertificateRuntimeTest(unittest.TestCase):
    def test_mounted_hash_is_checked_and_mismatch_is_an_invalid_grader_error(self):
        import hashlib
        import runtime
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / 'bundle.pem'; target.write_bytes(b'synthetic certificate bytes')
            (root / 'task.json').write_text(json.dumps({'task': 'fixture', 'source': {
                'caBundleSha256': hashlib.sha256(target.read_bytes()).hexdigest()}}))
            self.assertTrue(runtime.check_certificate(root, target))
            target.write_bytes(b'different bytes')
            with self.assertRaisesRegex(RuntimeError, 'frozen benchmark input'):
                runtime.check_certificate(root, target)
            with patch.object(runtime, 'check_certificate', side_effect=RuntimeError('certificate mismatch')), \
                 patch.object(runtime, 'verify') as native:
                runtime.run('verify', src=root, solve=root, out=root / 'out')
            native.assert_not_called()
            result = json.loads((root / 'out/result.json').read_text())
            self.assertIn('certificate mismatch', result['error'])
            self.assertNotIn('resolved', result)

    def test_candidate_preparation_restores_base_preserves_ca_and_executes_legacy_argv(self):
        import runtime
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(runtime, 'check_certificate', return_value=True), \
             patch.object(runtime.subprocess, 'run') as git, \
             patch.object(runtime.os, 'execvp', side_effect=SystemExit(0)) as execute, \
             patch.object(runtime.sys, 'argv', ['runtime.py', 'candidate', '/runtime/python', '/candidate/agent.py']):
            (Path(tmp) / 'task.json').write_text(json.dumps({'base_commit': 'a' * 40}))
            with self.assertRaises(SystemExit):
                runtime.run('candidate', src=Path(tmp), out=Path(tmp) / 'out')
            self.assertEqual([call.args[0] for call in git.call_args_list], [
                ['git', 'config', '--global', '--add', 'safe.directory', '/testbed'],
                ['git', 'reset', '--mixed', 'a' * 40],
                ['git', 'restore', '--source', 'a' * 40, '--worktree', '--', '.', ':(exclude)requests/cacert.pem'],
                ['git', 'update-index', '--assume-unchanged', 'requests/cacert.pem']])
            execute.assert_called_once_with('/runtime/python', ['/runtime/python', '/candidate/agent.py'])
