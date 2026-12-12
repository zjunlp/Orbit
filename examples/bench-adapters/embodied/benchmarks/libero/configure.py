"""Generate a native LIBERO registration and an optional audited pi05 policy."""

import argparse
import json
import math
from pathlib import Path
import sys

sys.path[:0] = [str(Path(__file__).resolve().parents[2]), str(Path(__file__).resolve().parent)]

from adapter import HERE, catalog, digest, implementation_digest
from orbit_embodied.libero_suites import HORIZONS, benchmark_name
from libero_source import lifelong_profile, require_libero_checkout, standalone_profile


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--audit", type=Path, required=True)
    parser.add_argument("--benchmark-only", action="store_true")
    parser.add_argument("--protocol", choices=("lifelong", "openpi"),
                        help="Default lifelong for standalone LIBERO, openpi for the OpenPI submodule")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--libero-source", type=Path, help="Standalone official LIBERO checkout")
    source.add_argument("--reference-source", type=Path, help="OpenPI checkout with its pinned LIBERO submodule")
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--suite", choices=tuple(HORIZONS), default="libero_spatial")
    parser.add_argument("--share-gpu", action="store_true")
    parser.add_argument("--sim-gpu-mem-gb", type=float, default=4.0)
    args = parser.parse_args()
    if not math.isfinite(args.sim_gpu_mem_gb) or args.sim_gpu_mem_gb <= 0:
        parser.error("sim-gpu-mem-gb must be finite and positive")
    audit = json.loads(args.audit.read_text())
    if any(row["result"] != "passed" for row in audit["checks"]):
        raise ValueError("source audit must pass first")
    if audit["images"]["benchmark"]["result"] != "passed":
        raise ValueError("the benchmark image must be audited")
    reference = json.loads((HERE / "reference.json").read_text())
    if args.libero_source:
        require_libero_checkout(args.libero_source)
        reference = standalone_profile(reference)
    if digest(reference) != audit["profileDigest"]:
        raise ValueError("audit is for another reference profile")
    if not args.benchmark_only and (
            audit["checkpoint"]["result"] != "passed" or audit["images"]["policy"]["result"] != "passed"):
        raise ValueError("checkpoint and policy image audit must pass first")

    lifelong = args.protocol == "lifelong" or (args.protocol is None and args.libero_source is not None)
    if lifelong:
        if not args.libero_source:
            parser.error("--protocol lifelong requires --libero-source")
        listing = catalog(args.libero_source, args.suite, standalone=True)
        if len(listing) != (90 if args.suite == "libero_90" else 10) or any(
                task["initialStates"]["count"] < 20 for task in listing):
            raise ValueError("incomplete LIBERO task or initial-state catalog")
        reference = lifelong_profile(reference, args.suite, [task["id"] for task in listing])
    benchmark = {
        "name": benchmark_name(args.suite), "adapter": str(HERE / "adapter.py"),
        "path": str((args.libero_source or args.reference_source).resolve()), "config": {
            "image": audit["images"]["benchmark"]["id"], "profileDigest": digest(reference),
            "reference": json.dumps(reference), "implementationDigest": implementation_digest(),
            "suite": args.suite, "python": "/.venv/bin/python",
            "renderer": "egl" if args.share_gpu else "osmesa", "simGpus": "1" if args.share_gpu else "0",
            **({"simGpuMemGB": str(args.sim_gpu_mem_gb)} if args.share_gpu else {})},
    }
    args.output_dir.mkdir(parents=True, exist_ok=True)
    (args.output_dir / "reference.json").write_text(json.dumps(reference, indent=2) + "\n")
    (args.output_dir / "benchmark.json").write_text(json.dumps(benchmark, indent=2) + "\n")
    if args.benchmark_only:
        print("Wrote benchmark.json; register it through the Orbit API.")
        return

    checkpoint = audit["checkpoint"]
    policy = {
        "name": "pi05-libero-shared" if args.share_gpu else "pi05-libero",
        "version": "1", "connector": "openpi-ws", "callTimeoutSec": 300,
        "profile": reference["policyProfile"], "checkpointDigest": checkpoint["checkpointDigest"],
        "normalizationDigest": checkpoint["normalizationDigest"],
        "weights": {"dataset": "pi05-libero", "target": "/weights"},
        "service": {"name": "policy", "image": audit["images"]["policy"]["id"],
                    "role": "policy", "gpus": 1, "gpuMemGB": 24, "cpus": 4, "memGB": 32,
                    "command": ["/opt/orbit/serve_openpi.py", "--config", "pi05_libero", "--checkpoint", "/weights",
                                "--checkpoint-digest", checkpoint["checkpointDigest"],
                                "--normalization-digest", checkpoint["normalizationDigest"]],
                    "healthcheck": {"command": ["/.venv/bin/python", "-c",
                        "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=5).read()"],
                        "intervalSec": 10, "timeoutSec": 6, "startPeriodSec": 300, "retries": 90}},
    }
    if lifelong:
        policy["name"] += "-lifelong"
        policy["replanSteps"] = 1
    if args.share_gpu:
        policy["service"].pop("role")
        policy["service"].update(gpusOf="main", gpus=0)
    (args.output_dir / "policy.json").write_text(json.dumps(policy, indent=2) + "\n")
    print("Wrote policy.json and benchmark.json; register them through the Orbit API.")


if __name__ == "__main__":
    main()
