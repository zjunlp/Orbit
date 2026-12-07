#!/usr/bin/env python3
"""Run unmodified SWE-bench grading inside an Orbit process Run for parity audits.

Audit artifacts are for the operator; never mount them into candidate or RSI
method processes. In particular, oracle audit logs contain the reference patch.
"""

import argparse
from dataclasses import asdict
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import ssl
import sys
import tempfile


HERE = Path(__file__).resolve().parent
CA_TARGET = "/testbed/requests/cacert.pem"


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read_rows(path):
    raw = path.read_text()
    rows = json.loads(raw) if raw.lstrip().startswith("[") else [
        json.loads(line) for line in raw.splitlines() if line.strip()
    ]
    if not isinstance(rows, list) or not rows or any(not isinstance(row, dict) for row in rows):
        raise ValueError("Expected a nonempty JSON array or JSONL of objects")
    ids = [row["instance_id"] for row in rows]
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate instance ids")
    return rows


def patch_touches_ca(patch):
    for line in patch.splitlines():
        if line.startswith("diff --git "):
            names = shlex.split(line[len("diff --git "):])
        elif line.startswith(("--- ", "+++ ")):
            names = [line[4:].split("\t", 1)[0].strip('"')]
        else:
            continue
        if any(name.removeprefix("a/").removeprefix("b/") == "requests/cacert.pem" for name in names):
            return True
    return False


def read_ca_bundle(path, expected_sha256, rows):
    if path is None and expected_sha256 is None:
        return None
    if path is None or expected_sha256 is None:
        raise ValueError("--ca-bundle and --ca-bundle-sha256 must be supplied together")
    if not re.fullmatch(r"[0-9a-f]{64}", expected_sha256):
        raise ValueError("--ca-bundle-sha256 must be a lowercase SHA-256 hex digest")
    if any(row["repo"] != "psf/requests" for row in rows):
        raise ValueError("The certificate-only overlay is supported only for psf/requests")
    if any(patch_touches_ca(row.get(key, "")) for row in rows for key in ("patch", "test_patch")):
        raise ValueError("The certificate-only overlay conflicts with an official patch touching requests/cacert.pem")
    if not path.is_absolute() or not path.is_file() or path.is_symlink():
        raise ValueError("--ca-bundle must be an absolute path to a regular, non-symlink PEM certificate file")
    with path.open("rb") as stream:
        content = stream.read(1024 * 1024 + 1)
    if not content or len(content) > 1024 * 1024 or b"PRIVATE KEY" in content:
        raise ValueError("CA bundle must contain only public certificates and be at most 1 MiB")
    if hashlib.sha256(content).hexdigest() != expected_sha256:
        raise ValueError("CA bundle does not match --ca-bundle-sha256")
    try:
        ssl.create_default_context(cadata=content.decode("ascii"))
    except (UnicodeError, ssl.SSLError) as exc:
        raise ValueError("CA bundle must contain valid PEM certificates") from exc
    return {"content": content, "source": str(path), "sha256": expected_sha256}


def freeze_ca_bundle(bundle, private):
    if bundle is None:
        return None
    destination = private / "ca-bundle.pem"
    destination.write_bytes(bundle["content"])
    destination.chmod(0o444)
    if digest(destination) != bundle["sha256"]:
        raise ValueError("Frozen CA bundle differs from its verified bytes")
    return destination


def inputs(args):
    run_id = os.environ.get("ORBIT_RUN_ID", "")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,100}", run_id):
        raise ValueError("native_parity.py must run inside an Orbit process Run (ORBIT_RUN_ID)")
    if not args.orbit_home.is_absolute():
        raise ValueError("--orbit-home must be the absolute home of the owning Orbit daemon")
    if not args.orbit_home.is_dir():
        raise ValueError("--orbit-home must identify the existing Orbit daemon home")
    # Orbit uses the configured spelling in Docker labels, including symlinks.
    home = str(args.orbit_home)
    configured_home = os.environ.get("ORBIT_HOME")
    if configured_home and configured_home != home:
        raise ValueError("--orbit-home does not match ORBIT_HOME")
    if len(args.instances) != len(set(args.instances)) or not args.instances:
        raise ValueError("Select each instance exactly once")
    if args.timeout <= 0:
        raise ValueError("--timeout must be positive")
    release = json.loads((HERE / "release.json").read_text())
    for name, expected in release["files"].items():
        if digest(args.harness_root / name) != expected:
            raise ValueError(f"Official harness source differs from the pinned release: {name}")
    rows = read_rows(args.dataset)
    canonical = json.dumps(sorted(rows, key=lambda row: row["instance_id"]), sort_keys=True,
                           ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    dataset_pin = release["datasets"]["Verified-test"]
    if len(rows) != dataset_pin["rows"] or hashlib.sha256(canonical.encode()).hexdigest() != dataset_pin["canonicalSha256"]:
        raise ValueError("Expected the complete, pinned original SWE-bench Verified test dataset")
    by_id = {row["instance_id"]: row for row in rows}
    if any(instance not in by_id for instance in args.instances):
        raise ValueError("Selected instance is not in the pinned dataset")
    image_map = json.loads(args.image_map.read_text())
    selected_images = {}
    for instance in args.instances:
        image = image_map.get(instance, "")
        repository = f"swebench/sweb.eval.x86_64.{instance.lower().replace('__', '_1776_')}"
        if not isinstance(image, str) or not re.fullmatch(
            rf"(?:docker\.io/)?{re.escape(repository)}@sha256:[0-9a-f]{{64}}", image
        ):
            raise ValueError(f"imageMap requires the official instance RepoDigest for {instance}")
        selected_images[instance] = image
    if args.oracle:
        predictions = {instance: {"instance_id": instance, "model_patch": by_id[instance]["patch"],
                                  "model_name_or_path": "oracle"} for instance in args.instances}
    else:
        predictions = {row["instance_id"]: row for row in read_rows(args.predictions)}
        if set(predictions) != set(args.instances):
            raise ValueError("Predictions must contain exactly the selected instance ids")
        for row in predictions.values():
            if not isinstance(row.get("model_patch"), str):
                raise ValueError("Each prediction requires a model_patch string")
            row["model_name_or_path"] = "candidate"
    return run_id, home, release, by_id, selected_images, predictions


class PreparedImages:
    def __init__(self, images, allowed):
        self.images = images
        self.allowed = set(allowed)

    def get(self, image):
        if image not in self.allowed:
            raise ValueError("Native parity may only use its selected immutable instance images")
        return self.images.get(image)

    def pull(self, *args, **kwargs):
        raise RuntimeError("Prepare the pinned instance images before submitting this Orbit Run")


class OwnedContainers:
    def __init__(self, containers, allowed, labels):
        self.containers = containers
        self.allowed = set(allowed)
        self.labels = labels
        self.created = []
        self.ca_bundle = None

    def create(self, *args, **kwargs):
        if args or kwargs.get("image") not in self.allowed:
            raise ValueError("Native parity requires an explicitly selected image")
        if any(kwargs.get(key) for key in ("mounts", "volumes", "volumes_from")):
            raise ValueError("Native parity does not accept caller-supplied container mounts")
        kwargs.update(labels=dict(self.labels), nano_cpus=2_000_000_000, mem_limit="8g")
        if self.ca_bundle is not None:
            kwargs["volumes"] = {str(self.ca_bundle): {"bind": CA_TARGET, "mode": "ro"}}
        container = self.containers.create(**kwargs)
        self.created.append(container)
        return container

    def confirm_cleanup(self, not_found):
        failures = []
        for container in self.created:
            try:
                container.reload()
            except not_found:
                continue
            actual = container.attrs.get("Config", {}).get("Labels") or {}
            if any(actual.get(key) != value for key, value in self.labels.items()):
                failures.append(f"Ownership changed for {container.id}")
                continue
            try:
                container.remove(force=True)
                try:
                    container.reload()
                except not_found:
                    continue
                failures.append(f"Container still exists after removal: {container.id}")
            except Exception as exc:
                failures.append(f"Container cleanup failed: {container.id}: {exc}")
        if failures:
            raise RuntimeError("; ".join(failures))


class OwnedClient:
    def __init__(self, client, images, run_id, home):
        self.images = PreparedImages(client.images, images)
        self.containers = OwnedContainers(client.containers, images, {
            "orbit.parent": run_id, "orbit.home": home,
        })
        self.api = client.api


def publish_logs(source, destination):
    destination.mkdir()
    for name in ("report.json", "test_output.txt", "run_instance.log"):
        if (source / name).is_file():
            shutil.copyfile(source / name, destination / name)


def run(args):
    run_id, home, release, rows, images, predictions = inputs(args)
    ca_bundle = read_ca_bundle(args.ca_bundle, args.ca_bundle_sha256, [rows[instance] for instance in args.instances])
    output_value = args.output or os.environ.get("ORBIT_OUTPUT")
    if not output_value:
        raise ValueError("Set ORBIT_OUTPUT or pass --output")
    output = Path(output_value).resolve()
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise ValueError("Parity output must be empty; previous reports must never bypass execution")
    if args.harness_deps:
        sys.path.insert(0, str(args.harness_deps.resolve(strict=True)))
    sys.path.insert(0, str(args.harness_root.resolve(strict=True)))
    import docker
    from swebench.harness import run_evaluation
    from swebench.harness.test_spec.test_spec import TestSpec, make_test_spec

    class PinnedTestSpec(TestSpec):
        @property
        def instance_image_key(self):
            return images[self.instance_id]

    raw_client = docker.from_env()
    client = OwnedClient(raw_client, images.values(), run_id, home)
    result = {"schema": "orbit.swebench-native-parity/1", "orbitRunId": run_id,
              "harnessRevision": release["revision"], "harnessVersion": release["version"],
              "datasetSha256": digest(args.dataset), "dataset": release["datasets"]["Verified-test"],
              "mode": "oracle" if args.oracle else "candidate", "maxWorkers": 1,
              "resources": {"cpus": 2, "memGB": 8}, "instances": [], "cleanup": {"complete": False}}
    result["environmentAdjustments"] = ([{
        "kind": "certificate-only", "source": ca_bundle["source"], "sha256": ca_bundle["sha256"],
        "target": CA_TARGET, "mode": "ro", "tlsVerification": "unchanged",
        "description": "Replace the legacy requests CA bundle; official test scripts, patches and scoring are unchanged",
    }] if ca_bundle else [])
    previous_logs = run_evaluation.RUN_EVALUATION_LOG_DIR
    try:
        for image in images.values():
            client.images.get(image)
        with tempfile.TemporaryDirectory(prefix="orbit-native-parity-") as private:
            run_evaluation.RUN_EVALUATION_LOG_DIR = Path(private)
            client.containers.ca_bundle = freeze_ca_bundle(ca_bundle, Path(private))
            for instance in args.instances:
                native = make_test_spec(rows[instance], namespace="swebench")
                spec = PinnedTestSpec(**asdict(native))
                if spec.arch != "x86_64":
                    raise ValueError("This helper currently requires prepared x86_64 instance images")
                prediction = predictions[instance]
                report = run_evaluation.run_instance(
                    spec, prediction, rm_image=False, force_rebuild=False, client=client,
                    run_id=run_id, timeout=args.timeout, rewrite_reports=False,
                )
                client.containers.confirm_cleanup(docker.errors.NotFound)
                source = Path(private) / run_id / prediction["model_name_or_path"] / instance
                publish_logs(source, output / instance)
                item = {"instanceId": instance, "image": images[instance],
                        "baseCommit": rows[instance]["base_commit"],
                        "patchSha256": hashlib.sha256(prediction["model_patch"].encode()).hexdigest(),
                        "evalScriptSha256": hashlib.sha256(spec.eval_script.encode()).hexdigest(),
                        "status": "reported" if report is not None else "native_error",
                        "report": report[1][instance] if report is not None else None}
                if ca_bundle:
                    item["caBundleSha256"] = ca_bundle["sha256"]
                result["instances"].append(item)
                print(json.dumps({"instanceId": instance, "status": item["status"],
                                  "resolved": item["report"].get("resolved") if item["report"] else None}), flush=True)
    finally:
        run_evaluation.RUN_EVALUATION_LOG_DIR = previous_logs
        try:
            client.containers.confirm_cleanup(docker.errors.NotFound)
            result["cleanup"] = {"complete": True, "containerIds": [c.id for c in client.containers.created]}
        finally:
            (output / "parity.json").write_text(json.dumps(result, indent=2) + "\n")
            raw_client.close()
    return 0 if all(item["status"] == "reported" for item in result["instances"]) else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", required=True, type=Path)
    parser.add_argument("--harness-root", required=True, type=Path)
    parser.add_argument("--harness-deps", type=Path)
    parser.add_argument("--image-map", required=True, type=Path)
    parser.add_argument("--instances", required=True, nargs="+")
    parser.add_argument("--orbit-home", required=True, type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--ca-bundle", type=Path,
                        help="Optional certificate-only overlay for psf/requests; TLS verification stays enabled")
    parser.add_argument("--ca-bundle-sha256", help="SHA-256 of the explicitly prepared PEM bundle")
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--oracle", action="store_true")
    selection.add_argument("--predictions", type=Path)
    return run(parser.parse_args())


if __name__ == "__main__":
    raise SystemExit(main())
