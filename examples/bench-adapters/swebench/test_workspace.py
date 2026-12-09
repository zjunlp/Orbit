"""Real Git on synthetic repositories; no model calls or benchmark scores are simulated."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import runtime


class WorkspaceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.repo = self.root / 'repo'; self.repo.mkdir()
        self.src = self.root / 'input'; self.src.mkdir()
        self.out = self.root / 'output'; self.out.mkdir()
        environment = patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': str(self.root / 'gitconfig'), 'GIT_CONFIG_NOSYSTEM': '1'})
        environment.start(); self.addCleanup(environment.stop)
        self.git('init', '-q'); self.git('config', 'user.name', 'Synthetic fixture'); self.git('config', 'user.email', 'fixture@example.invalid')
        (self.repo / 'code.py').write_text('base\n')
        (self.repo / 'requests').mkdir(); (self.repo / 'requests/cacert.pem').write_text('original certificate fixture\n')
        self.git('add', '.'); self.git('commit', '-qm', 'base fixture'); self.base = self.git('rev-parse', 'HEAD').strip()
        (self.repo / 'code.py').write_text('different image head\n'); self.git('commit', '-am', 'later image fixture')
        (self.src / 'task.json').write_text(json.dumps({'base_commit': self.base, 'source': {}}))
        repo = patch.object(runtime, 'REPOSITORY', self.repo); repo.start(); self.addCleanup(repo.stop)

    def git(self, *args):
        return subprocess.run(['git', '-C', str(self.repo), *args], check=True, capture_output=True, text=True).stdout

    def test_restores_the_declared_base_and_exports_tracked_and_staged_new_files(self):
        command = [sys.executable, '-c',
            'from pathlib import Path; import subprocess; p=Path(' + repr(str(self.repo)) + '); '
            '(p/"code.py").write_text("agent edit\\n"); (p/"new.py").write_text("new code\\n"); '
            'subprocess.run(["git","-C",str(p),"add","new.py"],check=True)']
        self.assertEqual(runtime.run_candidate(self.src, self.out, command), 0)
        self.assertEqual(self.git('rev-parse', 'HEAD').strip(), self.base)
        diff = (self.out / 'model.patch').read_text()
        self.assertIn('-base', diff); self.assertIn('+agent edit', diff); self.assertIn('new.py', diff)
        self.assertNotIn('different image head', diff)

    def test_preserves_an_explicit_patch_and_the_agent_exit_code(self):
        output = self.out / 'model.patch'
        command = [sys.executable, '-c', 'from pathlib import Path; Path(' + repr(str(output)) + ').write_text("explicit patch"); raise SystemExit(7)']
        self.assertEqual(runtime.run_candidate(self.src, self.out, command), 7)
        self.assertEqual(output.read_text(), 'explicit patch')

    def test_readonly_ca_overlay_survives_base_restoration_and_stays_out_of_diff(self):
        ca = self.repo / 'requests/cacert.pem'; ca.write_text('public infrastructure CA fixture\n'); ca.chmod(0o400)
        before = ca.stat()
        with patch.object(runtime, 'check_certificate', return_value=True):
            runtime.prepare_candidate(self.src)
        self.assertEqual(self.git('rev-parse', 'HEAD').strip(), self.base)
        self.assertEqual((self.repo / 'code.py').read_text(), 'base\n')
        self.assertEqual(ca.read_text(), 'public infrastructure CA fixture\n')
        self.assertEqual((ca.stat().st_ino, ca.stat().st_mtime_ns), (before.st_ino, before.st_mtime_ns))
        (self.repo / 'code.py').write_text('agent edit\n'); runtime.export_workspace_patch(self.src, self.out)
        self.assertNotIn('cacert.pem', (self.out / 'model.patch').read_text())

    def test_does_not_follow_an_output_symlink(self):
        other = self.root / 'other'; other.write_text('unchanged')
        (self.out / 'model.patch').symlink_to(other)
        runtime.export_workspace_patch(self.src, self.out)
        self.assertEqual(other.read_text(), 'unchanged')

    def test_patch_export_failure_cannot_become_a_valid_empty_submission(self):
        (self.repo / '.git').rename(self.root / 'retained-git-metadata')
        with self.assertRaises(subprocess.CalledProcessError):
            runtime.export_workspace_patch(self.src, self.out)
        self.assertFalse((self.out / 'model.patch').exists())


if __name__ == '__main__':
    unittest.main()
