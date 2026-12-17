"""Offline fixtures for Verified preparation, without requiring Docker or pyarrow."""

import hashlib
import io
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

import adapter
import prepare


def digest(data):
    return hashlib.sha256(data).hexdigest()


class PrepareTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.generated = self.root / "registrations"
        self.archive = self.root / "source.tar.gz"
        self.deps = self.root / "deps"
        self.parquet = self.root / "split" / "data" / "test.parquet"
        self.parquet.parent.mkdir(parents=True)
        self.parquet.write_bytes(b"fixture split")
        self.rows = [{"instance_id": task, "repo": "fixture", "problem_statement": "Issue"}
                     for task in ("b", "a")]
        self.image_map = self.root / "images.json"
        self.images = {"a": "sha256:" + "a" * 64}
        self.image_map.write_text(json.dumps(self.images))
        name = "swebench/harness/grading.py"
        self.grader = self.deps / name
        self.grader.parent.mkdir(parents=True)
        data = b"# synthetic grader"
        self.grader.write_bytes(data)
        with tarfile.open(self.archive, "w:gz") as tar:
            for file in (name, "../outside"):
                entry = tarfile.TarInfo("SWE-bench-fixture/" + file)
                entry.size = len(data)
                tar.addfile(entry, io.BytesIO(data))
        release = {
            "revision": "fixture", "files": {name: digest(data)}, "archiveSha256": digest(self.archive.read_bytes()),
            "datasets": {"Verified-test": {
                "revision": "fixture", "repository": "fixture", "file": "data/test.parquet",
                "fileSha256": digest(self.parquet.read_bytes()), "rows": len(self.rows),
                "canonicalSha256": adapter.canonical_dataset_digest(self.rows),
            }},
        }
        arrow = Mock()
        self.read = arrow.parquet.read_table
        self.read.return_value.to_pylist.return_value = self.rows
        for p in (patch.object(adapter, "RELEASE", release), patch.object(adapter, "checked_source"),
                  patch.dict("sys.modules", {"pyarrow": arrow, "pyarrow.parquet": arrow.parquet})):
            p.start()
            self.addCleanup(p.stop)

    def invoke(self, data=None, check="defer"):
        prepare.prepare(self.archive, data or self.root / "split", self.deps, self.image_map, "off", check,
                        self.generated)
        return json.loads((self.generated / "benchmark.json").read_text())

    def test_converts_once_and_freezes_map_without_filtering_rows(self):
        with patch.object(prepare, "check_local_images") as inspect:
            definition = self.invoke()
            inspect.assert_not_called()
            self.assertEqual(self.invoke(self.parquet, "local"), definition)
            inspect.assert_called_once_with(self.images)
        self.read.assert_called_once()
        self.assertFalse((self.root / "data" / "outside").exists())
        self.image_map.write_text("{}")
        with patch.object(adapter, "canonical_dataset_digest", side_effect=AssertionError("re-serialized")):
            catalog = adapter.tasks({"benchmark": definition})["tasks"]
        self.assertEqual([(t["id"], t["supported"]) for t in catalog], [("a", True), ("b", False)])

    def test_accepts_multi_resource_pull_root(self):
        nested = self.root / "combined" / "data" / "data" / "test.parquet"
        nested.parent.mkdir(parents=True)
        nested.write_bytes(self.parquet.read_bytes())
        self.assertEqual(self.invoke(self.root / "combined")["config"]["dataParquet"], str(nested))

    def test_rechecks_the_original_and_cached_split(self):
        definition = self.invoke()
        target = Path(definition["config"]["data"])
        target.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            self.invoke()
        self.assertEqual(target.read_bytes(), b"changed")
        self.parquet.write_bytes(b"another release")
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch for test.parquet"):
            self.invoke()

    def test_modified_grader_or_split_never_generates_a_registration(self):
        self.read.return_value.to_pylist.return_value = self.rows[:1]
        with self.assertRaisesRegex(ValueError, "complete original"):
            self.invoke()
        self.grader.write_bytes(b"edited")
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch for grading"):
            self.invoke()
        self.assertFalse((self.generated / "benchmark.json").exists())

    def test_rejects_empty_unknown_or_mutable_mappings(self):
        for images in ({}, {"unknown": self.images["a"]}, {"a": "mutable:latest"}):
            with self.subTest(images=images), self.assertRaises(ValueError):
                self.image_map.write_text(json.dumps(images))
                self.invoke()
        self.assertFalse((self.generated / "benchmark.json").exists())

    def test_rejects_swapped_official_repositories_before_local_or_deferred_checks(self):
        for prefix, check in (("", "defer"), ("docker.io/", "local"), ("index.docker.io/", "defer")):
            with self.subTest(prefix=prefix), patch.object(prepare, "check_local_images") as inspect:
                wrong = prefix + "swebench/sweb.eval.x86_64.b@" + self.images["a"]
                self.image_map.write_text(json.dumps({"a": wrong}))
                with self.assertRaisesRegex(ValueError, "does not match Verified instance a"):
                    self.invoke(check=check)
                inspect.assert_not_called()
        self.assertFalse((self.generated / "benchmark.json").exists())

    def test_preserves_matching_official_images_and_private_pins(self):
        for prefix in ("", "swebench/sweb.eval.x86_64.a@", "docker.io/swebench/sweb.eval.x86_64.a:latest@",
                       "local.example:5000/swebench/sweb.eval.x86_64.mirror@"):
            with self.subTest(prefix=prefix):
                mapping = {"a": prefix + self.images["a"]}
                self.image_map.write_text(json.dumps(mapping))
                self.assertEqual(adapter.inputs({"benchmark": self.invoke()})[2], mapping)

    def test_image_checks_are_bounded_and_fail_closed(self):
        images = {str(i): f"sha256:{i:064x}" for i in range(67)}
        def inspect(args, **opts):
            self.assertTrue(opts["check"])
            self.assertEqual(args[:3], ["docker", "image", "inspect"])
            return subprocess.CompletedProcess(args, 0, stdout="linux/amd64\n" * len(args[6:]))
        with patch.object(subprocess, "run", side_effect=inspect) as checked:
            prepare.check_local_images(images)
            self.assertEqual(checked.call_count, 3)
        with patch.object(subprocess, "run", return_value=Mock(stdout="linux/arm64\n")):
            with self.assertRaisesRegex(ValueError, "amd64"):
                self.invoke(check="local")
        self.assertFalse((self.generated / "benchmark.json").exists())
