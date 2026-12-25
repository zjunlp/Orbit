"""Re-evaluate an exact Harness outside its original framework workspace."""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import re
import shutil

from .protocol import _capture, snapshot, write_json


_SCHEMA = "orbit.harness/1"


def _profile_name(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", value):
        raise ValueError("expected a method or profile name")
    return value


def _check_method(method, identity):
    if not isinstance(identity, str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", identity):
        raise ValueError("an exact Harness identity is required")
    if not isinstance(method, dict) or not isinstance(method.get("agent"), str) or not method["agent"]:
        raise ValueError("invalid Harness method")
    _profile_name(method.get("name"))
    common = {"name", "agent", "model", "effort"}
    if method["agent"] == "external":
        candidate = method.get("candidate")
        if (not isinstance(candidate, dict) or set(method) - common - {"candidate"}
                or not {"source", "digest", "command"} <= candidate.keys()):
            raise ValueError("only source candidates can be saved as external methods")
        if set(candidate) - {"source", "digest", "command", "env", "mounts", "passEnv", "inputKind", "feedback"}:
            raise ValueError("unknown candidate settings")
        for key in candidate.get("env", {}):
            if re.search(r"(?:^|_)(?:API_KEY|ACCESS_KEY(?:_ID)?|KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$", key, re.I):
                raise ValueError("credentials must be referenced by name in passEnv")
        if any(not isinstance(m, dict) or not m.get("target") or not m.get("source")
               or set(m) - {"source", "target", "mode"} or m.get("mode", "ro") != "ro"
               for m in candidate.get("mounts", [])):
            raise ValueError("candidate runtime mounts must be read-only")
    elif (method["agent"] in ("oracle", "empty", "policy")
          or set(method) - common - {"auth", "bundle"}):
        raise ValueError("expected a registered CLI or source candidate")
    else:
        _profile_name(method.get("auth"))


def _check_files(directory, method, bundle_digest):
    candidate = method.get("candidate")
    if candidate is None and "bundle" not in method:
        if bundle_digest is not None:
            raise ValueError("missing Harness bundle")
        return
    folder = "source" if candidate is not None else "bundle"
    if (candidate if candidate is not None else method).get(folder) != folder:
        raise ValueError("invalid relative Harness path")
    expected = (candidate.get("digest") or "") if candidate is not None else None
    _, files = _capture(directory / folder, expected_digest=expected)
    for path, _, _ in files:
        if Path(path).name.lower() in {".env", "auth.json", "credentials.json", ".credentials.json", "oauth_creds.json"}:
            raise ValueError("remove credential files before evaluating a portable Harness")
    if candidate is not None:
        return
    # Match inspectBundle's depth-first JavaScript path ordering and executable bits.
    checksum = hashlib.sha256()
    for path, body, mode in sorted(files, key=lambda f: [s.encode("utf-16-be") for s in f[0].split("/")]):
        checksum.update(f"{path}\0{mode & 0o111}\0{len(body)}\0".encode())
        checksum.update(body)
    if checksum.hexdigest() != bundle_digest:
        raise ValueError("Harness bundle changed")


def save_harness(result, directory, *, method=None):
    """Save one evaluated method to a new caller-owned directory while its files exist.

    Use only reviewed, credential-free source and bundle trees. Profiles, host CLI
    installs and read-only runtime mounts are references, never copied here.
    """
    job = result["job"]
    matches = [m for m in job["spec"]["methods"] if method is None or m["name"] == method]
    if len(matches) != 1:
        raise ValueError("select one evaluated method by name")
    saved = deepcopy(matches[0])
    identity = job.get("revisions", {}).get(saved["name"], {}).get("identity") or {}
    if not isinstance(identity, dict) or identity.get("exact") is not True:
        raise ValueError("an exact Harness identity is required")
    _check_method(saved, identity.get("digest"))
    bundle_digest = identity.get("parts", {}).get("bundle")
    root = Path(directory).absolute()
    root.mkdir(parents=True, mode=0o700)
    try:
        if "candidate" in saved or "bundle" in saved:
            payload = saved.get("candidate", saved)
            folder = "source" if "candidate" in saved else "bundle"
            snapshot(payload[folder], root / folder)
            payload[folder] = folder
        _check_files(root, saved, bundle_digest)
        write_json(root / "harness.json", {
            "schema": _SCHEMA, "jobId": job["id"], "method": saved,
            "identity": identity["digest"], "bundleDigest": bundle_digest,
        })
    except BaseException:
        shutil.rmtree(root)
        raise
    return root


def load_harness(directory, *, mounts=None, auth=None, name=None):
    """Return methods and expectedIdentities for a new benchmark submission.

    Map runtime mount targets to new host paths with mounts. The daemon checks
    these dependencies and the selected profile against the original identity.
    """
    root = Path(directory).resolve(strict=True)
    data = json.loads((root / "harness.json").read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("schema") != _SCHEMA:
        raise ValueError("unsupported Harness package")
    method = data.get("method")
    _check_method(method, data.get("identity"))
    _check_files(root, method, data.get("bundleDigest"))
    remap = dict(mounts or {})
    if "candidate" in method:
        if auth is not None:
            raise ValueError("only CLI methods accept an auth profile")
        candidate = method["candidate"]
        candidate["source"] = str(root / "source")
        for mount in candidate.get("mounts", []):
            target = mount["target"]
            if target in remap:
                mount["source"] = str(Path(remap.pop(target)).absolute())
    else:
        if auth is not None:
            method["auth"] = _profile_name(auth)
        if "bundle" in method:
            method["bundle"] = str(root / "bundle")
    if remap:
        raise ValueError("unknown candidate runtime mount target")
    if name is not None:
        method["name"] = _profile_name(name)
    return {"methods": [method], "expectedIdentities": {method["name"]: data["identity"]}}
