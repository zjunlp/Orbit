"""Map a framework snapshot to an explicit fixed Harness or an editable CLI bundle."""
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import tempfile

from orbit_evals import evaluation_request, snapshot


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

    def _pin(self, root, version, digest):
        # A work root can host distinct bindings. Only editable bundles can change version.
        key = [self.harness, self.bundle_from, version if self.bundle_from else None]
        name = hashlib.sha256(json.dumps(key, sort_keys=True).encode()).hexdigest()
        path = Path(root) / f"binding-{name}.json"
        receipt = {"version": version, "digest": digest}
        with tempfile.NamedTemporaryFile(dir=root, mode="w") as stream:
            json.dump(receipt, stream)
            stream.flush()
            try:
                os.link(stream.name, path)
            except FileExistsError:
                pinned = json.loads(path.read_text())
                if pinned["version"] != version:
                    raise ValueError("fixed Harness cannot represent an edited candidate; select bundle_from or source mode")
                if pinned["digest"] != digest:
                    raise ValueError("the selected Harness changed for the same framework candidate")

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
        self._pin(client.work_root, version, identity["digest"])
        body["expectedIdentities"] = {name: identity["digest"]}
        return body
