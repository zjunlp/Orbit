"""Catalog checks without simulator imports. Set ROBOCASA_SOURCE to check the pinned checkout."""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from benchmarks.robocasa365 import configure_robocasa365 as config


def scope(root, task_set, reference=None):
    if reference is None:
        reference = {"environment": {}}
    config.set_benchmark_scope(reference, root, task_set, "pretrain", "openpi")
    return reference["environment"]


class RoboCasaScopeTests(unittest.TestCase):
    def test_synthetic_extension_keeps_registered_budgets_and_rejects_changed_imports(self):
        atomic = [f"Atomic{i}" for i in range(65)]
        composite = [f"Composite{i}" for i in range(300)]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            registry = root / "robocasa/utils/dataset_registry.py"
            registry.parent.mkdir(parents=True)
            registry.write_text(
                "ATOMIC_TASK_DATASETS = dict(" + ",".join(f"{n}=dict(horizon=999)" for n in atomic) + ")\n"
                "COMPOSITE_TASK_DATASETS = dict(" +
                ",".join(f"{n}=dict(horizon={i + 1})" for i, n in enumerate(composite[:252])) + ")\n"
            )
            imports = root / "robocasa/__init__.py"
            imports.write_text(
                "from robocasa.environments.kitchen.atomic.synthetic import OpenDoor, CloseDoor, "
                + ", ".join(atomic) + "\nfrom robocasa.environments.kitchen.composite.synthetic import "
                + ", ".join(composite) + "\n"
            )
            reference = {"environment": {}}
            env = scope(root, "full365", reference)
            self.assertEqual(len(env["tasks"]), 365)
            self.assertEqual(env["customHorizons"], {"robocasa/" + name: 252 for name in composite[252:]})
            self.assertEqual(env["horizons"]["robocasa/Composite0"], 1)
            self.assertEqual(env["horizons"]["robocasa/Composite299"], 252)
            self.assertEqual(reference["id"], "robocasa365-full365/3")
            self.assertIn("Orbit extended", reference["scoreName"])
            self.assertNotIn("customHorizons", scope(root, "all_tasks", reference))
            imports.write_text(imports.read_text().replace("Composite0,", "Replacement,"))
            with self.assertRaisesRegex(ValueError, "environment imports"):
                scope(root, "full365")

    @unittest.skipUnless(os.environ.get("ROBOCASA_SOURCE"), "set ROBOCASA_SOURCE for native catalog checks")
    def test_pinned_catalog(self):
        root = Path(os.environ["ROBOCASA_SOURCE"])
        reference = json.loads((HERE / "profiles/robocasa365-atomic-seen.json").read_text())
        source = reference["reference"]
        config.check_source(root, source["robocasa"], source["files"])
        metadata = json.loads((root / "docs/composite_tasks/task_attributes.json").read_text())["tasks"]
        expected = {"robocasa/" + row["name"] for row in metadata}
        self.assertEqual(len(expected), 365)
        catalogs = {name: scope(root, name) for name in config.TASK_SETS}
        full = catalogs["full365"]
        self.assertEqual(set(full["tasks"]), expected)
        self.assertEqual(set(full["horizons"]), expected)
        for name, env in catalogs.items():
            if name != "full365":
                self.assertNotIn("customHorizons", env)
                self.assertEqual(env["horizons"], {task: full["horizons"][task] for task in env["tasks"]})
        self.assertEqual(catalogs["atomic_seen"]["horizons"], reference["environment"]["horizons"])
        registered = catalogs["all_tasks"]["tasks"]
        self.assertEqual(len(registered), 317)
        self.assertEqual(len(catalogs["all_atomic_tasks"]["tasks"]), 65)
        self.assertEqual(len(catalogs["all_composite_tasks"]["tasks"]), 252)
        self.assertEqual(full["customHorizons"], {task: 7200 for task in expected - set(registered)})
        targets = [catalogs[group]["tasks"] for group in ("atomic_seen", "composite_seen", "composite_unseen")]
        self.assertEqual(list(map(len, targets)), [18, 16, 16])
        self.assertEqual(catalogs["target50"]["tasks"], sum(targets, []))
        phases = [catalogs[f"lifelong_learning_phase{i}"]["tasks"] for i in range(1, 5)]
        self.assertEqual(list(map(len, phases)), [65, 20, 20, 20])
        for i in range(2, 5):
            self.assertEqual(catalogs[f"lifelong_through_phase{i}"]["tasks"], sum(phases[:i], []))


if __name__ == "__main__":
    unittest.main()
