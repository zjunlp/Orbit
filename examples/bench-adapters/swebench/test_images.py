"""Offline image selection and Docker-listing fixtures."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import adapter
import images


class ImagesTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.dataset = root / "verified.json"
        self.tasks = root / "tasks.json"
        self.out = root / "new"
        self.ids = ["Org__Repo-1", "Org__Repo-2"]
        self.tags = ["swebench/sweb.eval.x86_64.org_1776_repo-1", "swebench/sweb.eval.x86_64.org_1776_repo-2"]
        rows = [{"instance_id": task} for task in self.ids]
        self.dataset.write_text(json.dumps(rows))
        self.tasks.write_text(json.dumps(self.ids))
        release = {"rows": len(rows), "canonicalSha256": adapter.canonical_dataset_digest(rows)}
        pinned = patch.dict(adapter.RELEASE["datasets"], {"Verified-test": release})
        pinned.start()
        self.addCleanup(pinned.stop)
        self.args = ["--data", str(self.dataset), "--tasks", str(self.tasks), "--out", str(self.out)]

    def test_plan_and_input_validation_do_not_call_docker(self):
        with patch.object(images.subprocess, "run", side_effect=AssertionError("unexpected Docker")):
            self.assertEqual(images.main(self.args + ["--plan"]), 0)
            self.assertEqual(json.loads((self.out / "required-images.json").read_text())[self.ids[0]],
                             self.tags[0] + ":latest")
            for selection in ("", "unknown", "Org__Repo-1\nOrg__Repo-1"):
                self.tasks.write_text(selection)
                with self.assertRaises(ValueError):
                    images.main(self.args)
            self.dataset.write_text('[{"instance_id": "changed"}]')
            with self.assertRaisesRegex(ValueError, "complete pinned"):
                images.main(self.args)

    def test_partial_inventory_never_writes_a_runnable_map(self):
        row = {"Repository": self.tags[0], "Tag": "latest", "ID": "sha256:" + "a"*64}
        with patch.object(images.subprocess, "run", return_value=Mock(stdout=json.dumps(row))), \
             patch.object(images, "check_local_images"):
            self.assertEqual(images.main(self.args), 2)
        self.assertFalse((self.out / "instance-images.json").exists())
        self.assertEqual(json.loads((self.out / "missing-images.json").read_text()), {
            self.ids[1]: self.tags[1] + ":latest",
        })

    def test_resolves_tags_to_checked_digests_or_image_ids(self):
        self.tasks.write_text("\n".join(self.ids))
        digest, image_id = "sha256:" + "f"*64, "sha256:" + "a"*64
        rows = [
            {"Repository": self.tags[0], "Tag": "latest", "Digest": digest, "ID": "sha256:" + "b"*64},
            {"Repository": self.tags[1], "Tag": "latest", "Digest": "<none>", "ID": image_id},
        ]
        output = "\n".join(json.dumps(row) for row in rows)
        with patch.object(images.subprocess, "run", return_value=Mock(stdout=output)), \
             patch.object(images, "check_local_images") as checked:
            self.assertEqual(images.main(self.args), 0)
        expected = {self.ids[0]: self.tags[0] + "@" + digest, self.ids[1]: image_id}
        checked.assert_called_once_with(expected)
        self.assertEqual(json.loads((self.out / "instance-images.json").read_text()), expected)
