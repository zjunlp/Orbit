"""Map a framework snapshot to an explicit fixed Harness or an editable CLI bundle."""
from copy import deepcopy
from pathlib import Path
import tempfile
import threading

from ..evaluation import evaluation_request
from ..protocol import snapshot


def selected_agent(options):
    harness = options.get("harness")
    if harness is None:
        return "external"
    if "methods" in harness:
        if len(harness["methods"]) != 1:
            raise ValueError("select one Harness")
        harness = harness["methods"][0]
    return harness["agent"]


class HarnessBinding:
    def __init__(self, options):
        self.harness = options.get("harness")
        self.bundle_from = options.get("bundle_from")
        if self.harness is None:
            if self.bundle_from is not None:
                raise ValueError("bundle_from requires a registered Harness")
            return
        if set(options) - {"benchmark", "work_root", "folder", "orbit", "harness", "bundle_from"}:
            raise ValueError("configure execution on the selected Harness, not the framework shim")
        if self.bundle_from is not None and (
            not self.bundle_from or Path(self.bundle_from).is_absolute()
            or ".." in Path(self.bundle_from).parts or "methods" in self.harness
            or self.harness.get("agent") in ("policy", "oracle", "empty", "external")
            or "bundle" in self.harness
        ):
            raise ValueError("bundle_from requires a relative path and a bare CLI method")
        self._versions = {}
        self._lock = threading.Lock()

    def request(self, client, benchmark, catalog, tasks, version, *, source=None, repetitions=1):
        harness = deepcopy(self.harness)
        if self.bundle_from is not None:
            root = Path(source).resolve(strict=True)
            path = (root / self.bundle_from).resolve(strict=True)
            if not path.is_relative_to(root):
                raise ValueError("bundle must be inside the framework candidate")
            directory = Path(tempfile.mkdtemp(prefix="harness-", dir=client.work_root))
            bundle, _ = snapshot(path, directory / "bundle")
            harness["bundle"] = str(bundle)
        body = evaluation_request(benchmark, harness, tasks, catalog=catalog, repetitions=repetitions)
        name = body["methods"][0]["name"]
        checked = client.check(body)
        identity = checked["revisions"].get(name, {}).get("identity")
        if not identity or not identity.get("exact"):
            raise ValueError("selected Harness requires an exact identity")
        with self._lock:
            if self.bundle_from is None and self._versions and version not in self._versions:
                raise ValueError("fixed Harness cannot represent an edited candidate; select bundle_from or source mode")
            if self._versions.setdefault(version, identity["digest"]) != identity["digest"]:
                raise ValueError("the selected Harness changed for the same framework candidate")
        body["expectedIdentities"] = {name: identity["digest"]}
        return body
