"""Offline fixture for release checks. The fake packager has no Harbor dependency."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "examples" / "tools"))
import terminal_bench_4 as hub


class FakePackager:
    @staticmethod
    def compute_file_hash(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()

    @staticmethod
    def compute_content_hash(root):
        task = root / "task.toml"
        return (FakePackager.compute_file_hash(task), [task]) if task.exists() else ("", [])


class HubExportTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "hub.partial"
        self.root.mkdir()
        self.config = self.root / hub.CONFIG
        self.config.write_text("fixture")
        self.expected = {}
        for i in range(66):
            task = self.root / f"t{i}"
            task.mkdir()
            path = task / "task.toml"
            path.write_text(str(i))
            self.expected[task.name] = FakePackager.compute_file_hash(path)
        pairs = "\n".join(sorted(f"{k}:{v}" for k, v in self.expected.items()))
        pins = patch.multiple(hub, TASKS_HASH=hashlib.sha256(pairs.encode()).hexdigest(),
                              CONFIG_HASH=FakePackager.compute_file_hash(self.config))
        pins.start()
        self.addCleanup(pins.stop)

    def test_v21_has_its_own_task_list_and_no_dataset_configuration(self):
        self.config.unlink()
        for i in range(66, 89):
            task = self.root / f"t{i}"
            task.mkdir()
            path = task / "task.toml"
            path.write_text(str(i))
            self.expected[task.name] = FakePackager.compute_file_hash(path)
        pairs = "\n".join(sorted(f"{k}:{v}" for k, v in self.expected.items()))
        with patch.object(hub, "TB21_TASKS", hashlib.sha256(pairs.encode()).hexdigest()):
            self.assertEqual(hub.check(self.root, FakePackager, release=hub.TB21), set(self.expected))
            with self.assertRaisesRegex(ValueError, "official-config"):
                hub.check(self.root, FakePackager)
            self.config.write_text("fixture")
            with self.assertRaisesRegex(ValueError, "Unexpected entry"):
                hub.check(self.root, FakePackager, release=hub.TB21)
        with self.assertRaisesRegex(ValueError, "Unknown"):
            hub.release_info("0" * 64)

    def test_binds_names_configuration_and_export_files(self):
        self.assertEqual(hub.check(self.root, FakePackager), set(self.expected))
        stray = self.root / "t0" / "stale"
        stray.write_bytes(b"x")
        with self.assertRaisesRegex(ValueError, "outside"):
            hub.check(self.root, FakePackager)
        stray.unlink()
        (self.root / "t0").rename(self.root / "renamed")
        with self.assertRaisesRegex(ValueError, "names and digests"):
            hub.check(self.root, FakePackager)
        self.config.write_text("different")
        with self.assertRaisesRegex(ValueError, "official-config"):
            hub.check(self.root, FakePackager)

    def test_resume_keeps_verified_tasks_and_moves_only_incomplete_items(self):
        (self.root / "t1" / "task.toml").unlink()
        self.config.write_text("partial")
        transfer = self.root / ".harbor-transfer-2q7e_cdx"
        transfer.write_text("unfinished")
        hub.check_partial(self.root, self.expected, FakePackager)
        self.assertEqual(len(list(self.root.iterdir())), 65)
        old, = self.root.parent.glob("hub.partial.incomplete-*")
        self.assertEqual((old / hub.CONFIG).read_text(), "partial")
        self.assertEqual((old / transfer.name).read_text(), "unfinished")
        self.assertTrue((old / "t1").is_dir())
        (self.root / "t0" / "extra").symlink_to(old / hub.CONFIG)
        with self.assertRaisesRegex(ValueError, "link"):
            hub.regular_files(self.root)

    def test_resume_refuses_unrelated_entries_and_finished_exports(self):
        unrelated = self.root / ".harbor-transfer-not-a-temp-file"
        unrelated.write_text("keep")
        with self.assertRaisesRegex(ValueError, "Unexpected partial"):
            hub.check_partial(self.root, self.expected, FakePackager)
        self.assertEqual(unrelated.read_text(), "keep")
        temp = unrelated.rename(self.root / ".harbor-transfer-2q7e_cdx")
        export = self.root.rename(self.root.parent / "hub")
        with self.assertRaisesRegex(ValueError, "Refusing to change"):
            hub.check_partial(export, self.expected, FakePackager)
        self.assertEqual((export / temp.name).read_text(), "keep")

    def test_v21_inventory_requires_a_local_digest_and_records_the_tag_binding(self):
        selected = self.root.parent / "selected.json"
        selected.write_text('["t0"]')
        (self.root / "t0/task.toml").write_text('[environment]\ndocker_image = "org/test:v1"\n')
        out = self.root.parent / "out"
        row = {"Repository": "org/test", "Tag": "v1", "ID": "sha256:" + "c" * 64, "Digest": "<none>"}
        with patch.object(hub, "check", return_value={"t0"}) as check, \
             patch.object(hub.subprocess, "run") as docker:
            docker.return_value.stdout = json.dumps(row)
            self.assertEqual(hub.inventory(self.root, selected, out, False, release=hub.TB21), 2)
            check.assert_called_once_with(self.root, release=hub.TB21)
            row["Digest"] = "sha256:" + "b" * 64
            docker.return_value.stdout = json.dumps(row)
            current = out.with_name("hit")
            self.assertEqual(hub.inventory(self.root, selected, current, False, release=hub.TB21), 0)
            self.assertEqual(json.loads((current / "resolved-images.json").read_text()),
                             {"org/test:v1": {"id": row["ID"], "digests": [row["Digest"]]}})

    def test_image_inventory_checks_digests_and_never_reports_partial_hits_as_ready(self):
        selected = self.root.parent / "selected.json"
        selected.write_text('["t0"]')
        output = self.root.parent / "out"
        image = "org/image:tag@sha256:" + "1" * 64
        with patch.object(hub, "check", return_value={"t0"}), \
             patch.object(hub, "task_images", return_value=[image]), \
             patch.object(hub.subprocess, "run") as docker:
            docker.return_value.stdout = "org/image@sha256:" + "2" * 64
            self.assertEqual(hub.inventory(self.root, selected, output, False), 2)
            self.assertEqual(json.loads((output / "missing-images.json").read_text()), {"t0": [image]})
            docker.return_value.stdout = "org/image@sha256:" + "1" * 64
            self.assertEqual(hub.inventory(self.root, selected, output.with_name("hit"), False), 0)
            selected.write_text('["t0","t0"]')
            with self.assertRaisesRegex(ValueError, "unique"):
                hub.inventory(self.root, selected, output, True)


if __name__ == "__main__":
    unittest.main()
