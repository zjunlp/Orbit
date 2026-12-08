"""Opt-in pinned native scorer checks with synthetic logs; no Docker or model execution."""

import json
import os
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

import adapter
import runtime


@unittest.skipUnless(os.environ.get('ORBIT_SWEBENCH_NATIVE_TESTS') == '1',
                     'requires the pinned official source and Python 3.11 harness dependencies')
class NativeEvaluationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import swebench
        adapter.checked_source({'benchmark': {'path': str(Path(swebench.__file__).parent.parent)}}, adapter.HERE)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.out = self.root / 'output'; self.out.mkdir()
        self.row = {'instance_id': 'psf__requests-fixture', 'repo': 'psf/requests', 'version': '2.26',
                    'base_commit': 'a' * 40, 'problem_statement': 'Synthetic issue',
                    'test_patch': 'diff --git a/test_requests.py b/test_requests.py\n'
                                  '--- a/test_requests.py\n+++ b/test_requests.py\n@@ -1 +1 @@\n-old\n+new\n',
                    'FAIL_TO_PASS': '["test_fix"]', 'PASS_TO_PASS': '["test_keep"]'}
        (self.root / 'instance.json').write_text(json.dumps(self.row))
        (self.root / 'model.patch').write_text('synthetic model patch')

    def log(self, lines):
        from swebench.harness.constants import START_TEST_OUTPUT, END_TEST_OUTPUT
        return f'{START_TEST_OUTPUT}\n{lines}\n{END_TEST_OUTPUT}\n'

    def test_evaluation_fields_and_image_name_match_official_make_test_spec(self):
        from swebench.harness.test_spec.test_spec import make_test_spec
        from swebench.harness.constants import DOCKER_USER
        self.assertEqual(DOCKER_USER, 'root')
        self.assertTrue(adapter.run_spec(self.root, 'sha256:' + 'a' * 64)['root'])
        with patch('requests.get', side_effect=AssertionError('unexpected download')):
            expected = make_test_spec(self.row, namespace='swebench')
            actual = runtime.evaluation_spec(self.row)
        for field in ('eval_script', 'FAIL_TO_PASS', 'PASS_TO_PASS', 'repo', 'version',
                      'language', 'docker_specs', 'instance_image_key'):
            self.assertEqual(getattr(actual, field), getattr(expected, field), field)
        self.assertEqual(actual.instance_image_key, 'swebench/sweb.eval.x86_64.psf_1776_requests-fixture:latest')

    def test_official_parser_and_resolved_decision_require_both_f2p_and_p2p(self):
        from swebench.harness.grading import get_eval_report
        for lines, resolved in [('PASSED test_fix\nPASSED test_keep', True),
                                ('FAILED test_fix\nPASSED test_keep', False),
                                ('PASSED test_fix\nFAILED test_keep', False),
                                ('PASSED test_fix', False)]:
            with self.subTest(lines=lines):
                logfile = self.out / 'test_output.txt'; logfile.write_text(self.log(lines))
                report = get_eval_report(runtime.evaluation_spec(self.row),
                    {'instance_id': self.row['instance_id'], 'model_patch': 'synthetic'},
                    str(logfile), include_tests_status=True)[self.row['instance_id']]
                self.assertEqual(report['resolved'], resolved)
                self.assertIn('tests_status', report)

    def run_native_wrapper(self, log, head=None):
        from swebench.harness.run_evaluation import GIT_APPLY_CMDS
        import shlex
        applications = []; scripts = []
        def execute(command, **kwargs):
            if command[:2] == ['git', 'config']:
                return SimpleNamespace(returncode=0)
            if command[:2] == ['git', 'rev-parse']:
                return SimpleNamespace(returncode=0, stdout=(head or self.row['base_commit']) + '\n')
            if command[0] == 'bash':
                scripts.append(Path(command[1]))
                self.assertNotIn('PYTHONPATH', kwargs['env'])
                self.assertEqual(scripts[0].read_text(), runtime.evaluation_spec(self.row).eval_script)
                kwargs['stdout'].write(log)
                return SimpleNamespace(returncode=1)
            applications.append(command[:-1])
            self.assertEqual(command[:-1], shlex.split(GIT_APPLY_CMDS[len(applications)-1]))
            return SimpleNamespace(returncode=0 if len(applications) == len(GIT_APPLY_CMDS) else 1)
        with patch.object(runtime.subprocess, 'run', side_effect=execute):
            result = runtime.verify(self.root, self.root, self.out)
        self.assertEqual(len(applications), len(GIT_APPLY_CMDS))
        self.assertFalse((self.out / 'eval.sh').exists())
        self.assertFalse(scripts[0].exists())
        return result

    def test_native_patch_fallback_and_test_failures_use_official_report(self):
        result = self.run_native_wrapper(self.log('PASSED test_fix\nFAILED test_keep'))
        self.assertFalse(result['resolved'])
        self.assertEqual(result['evalExitCode'], 1)
        self.assertEqual(result['tests_status']['PASS_TO_PASS']['failure'], ['test_keep'])

    def test_official_image_setup_commit_is_recorded_without_reset_or_rejection(self):
        result = self.run_native_wrapper(self.log('PASSED test_fix\nPASSED test_keep'), head='b' * 40)
        self.assertTrue(result['resolved'])
        self.assertEqual(result['baseCommit'], self.row['base_commit'])
        self.assertEqual(result['repositoryHead'], 'b' * 40)

    def test_incomplete_evaluation_is_not_zero_score(self):
        with self.assertRaisesRegex(RuntimeError, 'complete test output'):
            self.run_native_wrapper('Failed to launch the test environment')

    def test_setup_failure_is_not_zero_score(self):
        with self.assertRaisesRegex(RuntimeError, 'setup failed'):
            self.run_native_wrapper('ERROR: Could not install packages\n' + self.log(''))
