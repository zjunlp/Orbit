"""Map a framework snapshot to an explicit fixed Harness or an editable CLI bundle."""
from contextlib import ExitStack, suppress
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile

from orbit_evals import evaluation_request, snapshot, source_digest


def _discard_snapshot(frozen, original, entries, digest):
    directory = frozen.parent
    # Only discard the same private copy inspected during preparation.
    with suppress(OSError, ValueError):
        if not os.path.samestat(directory.lstat(), original):
            return
        for path, saved in entries.items():
            current = path.lstat()
            if not os.path.samestat(current, saved) or current.st_ctime_ns != saved.st_ctime_ns:
                return
        # Replacement can reuse the same inode within one filesystem clock tick.
        if digest is not None and source_digest(frozen) != digest:
            return
        for path in sorted(entries, reverse=True):
            if stat.S_ISDIR(entries[path].st_mode):
                path.rmdir()
            else:
                path.unlink()
        directory.rmdir()


def stage_snapshot(cleanup, source, root, prefix, name, *, extra_files=None):
    """Reserve one private copy until its caller finishes local preparation."""
    directory = Path(tempfile.mkdtemp(prefix=prefix, dir=root))
    original = directory.lstat()
    entries = {}
    frozen = directory / name
    digest = None
    cleanup.callback(lambda: _discard_snapshot(frozen, original, entries, digest))
    frozen, before = snapshot(source, frozen)
    saved = frozen.lstat()
    if not os.path.samestat(original, directory.lstat()) or not stat.S_ISDIR(saved.st_mode):
        raise ValueError("candidate snapshot directory changed")
    entries[frozen] = saved
    entries.update((item, item.lstat()) for item in frozen.rglob("*"))
    if not extra_files:
        digest = before
        return frozen
    with ExitStack() as handles:
        parent = os.open(frozen, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        handles.callback(os.close, parent)
        if not os.path.samestat(saved, os.fstat(parent)):
            raise ValueError("candidate snapshot directory changed")
        for filename, body in extra_files.items():
            fd = os.open(filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666, dir_fd=parent)
            handles.callback(os.close, fd)
            entries[frozen] = os.fstat(parent)
            try:
                if os.write(fd, body) != len(body):
                    raise OSError("short write while preparing a candidate")
            finally:
                entries[frozen / filename] = os.fstat(fd)
    return frozen


def client_options(options):
    kwargs = {"work_root": options["work_root"], "folder": options.get("folder", "")}
    if options.get("orbit") is not None:
        kwargs["orbit"] = options["orbit"]
    return kwargs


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
        body = evaluation_request(benchmark, self.harness, tasks, catalog=catalog, repetitions=repetitions)
        method = body["methods"][0]
        with ExitStack() as cleanup:
            if self.bundle_from is not None:
                root = Path(source).resolve(strict=True)
                path = (root / self.bundle_from).resolve(strict=True)
                if not path.is_relative_to(root):
                    raise ValueError("bundle must be inside the framework candidate")
                bundle = stage_snapshot(cleanup, path, client.work_root, "harness-", "bundle")
                method["bundle"] = str(bundle)
            checked = client.check(body)
            identity = checked["revisions"].get(method["name"], {}).get("identity")
            if not identity or not identity.get("exact"):
                raise ValueError("selected Harness requires an exact identity")
            self._pin(client.work_root, version, identity["digest"])
            body["expectedIdentities"] = {method["name"]: identity["digest"]}
            cleanup.pop_all()
            return body
