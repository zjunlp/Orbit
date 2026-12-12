"""Generate the pooled and four individual native LIBERO-Plus registrations."""

import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from adapter import HERE, digest, file_digest, implementation_digest
from native_runtime import check_policy_source, image_id
from orbit_embodied.assets import tree_digest
from orbit_embodied.libero_plus import NATIVE_ROOT, SOURCE_FILES, SUITE_COUNTS, catalog
from orbit_embodied.libero_suites import LABELS


SOURCE = {"repository": "https://github.com/sylvestf/LIBERO-plus",
          "commit": "4976dc30028e805ff8094b55501d532c48fec182"}
DATASET = "libero-plus-assets"
RELEASE = {"repository": "https://huggingface.co/datasets/Sylvest/LIBERO-plus",
           "commit": "dd2bd61b7d9a6fef1abc52d606e983b41886a149",
           "digest": "sha256:a2f91633f6f5cdfe3d274ab5c107e8a9c439ea7b7be91723077573e466b2743a"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--assets", type=Path, required=True)
    parser.add_argument("--benchmark-image", required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    root = args.source.resolve()
    files = {name: file_digest(root / name) for name in SOURCE_FILES}
    check_policy_source(root, SOURCE)
    if any(not (args.assets / folder).is_dir() for folder in ("new_objects", "textures", "scenes")):
        parser.error("--assets must point to the extracted official assets directory")
    assets = {"dataset": DATASET, "target": NATIVE_ROOT + "/assets", "digest": tree_digest(args.assets)}
    if assets["digest"] != RELEASE["digest"]:
        parser.error("asset tree differs from the published LIBERO-Plus archive")
    image = image_id(args.benchmark_image)
    implementation = implementation_digest()
    for suite, total in {**SUITE_COUNTS, "all": sum(SUITE_COUNTS.values())}.items():
        if suite != "all":
            missing = [row["reason"] for row in catalog(root, suite) if not row["supported"]]
            if missing:
                raise ValueError("incomplete LIBERO-Plus suite: " + missing[0])
        recipe = json.loads((HERE / "profiles/openvla-libero.json").read_text())
        label = LABELS.get(suite, "all")
        name = "libero-plus-" + label + "-native"
        suites = SUITE_COUNTS if suite == "all" else [suite]
        reference = {
            "id": name + "/2",
            "environment": {"kind": "libero-plus", "protocol": "one-trial", "suite": suite, "assets": assets},
            "horizons": {key: recipe["horizons"][key] for key in suites},
            "parameters": {**recipe["parameters"], "environmentSeed": 7},
            "reference": {"evaluation": SOURCE, "files": files, "assets": RELEASE,
                          "motionBlurPatch": file_digest(Path(__file__).resolve().with_name("prepare_libero_plus.py"))},
            "benchmarkProfile": {**recipe["benchmarkProfile"], "id": "libero-plus-panda-raw/1"},
            "policyProfile": recipe["policyProfile"],
            "observationMap": recipe["observationMap"],
            "scoreName": "LIBERO-Plus " + label.title() + " success",
        }
        benchmark = {"name": name, "path": str(root), "adapter": str(HERE / "adapter.py"), "config": {
            "suite": suite, "image": image, "python": "/.venv/bin/python", "renderer": "egl",
            "simGpus": "1", "simGpuMemGB": "4", "reference": json.dumps(reference, separators=(",", ":")),
            "profileDigest": digest(reference), "implementationDigest": implementation,
        }}
        output = args.output_dir / label
        output.mkdir(parents=True, exist_ok=True)
        for filename, value in (("benchmark.json", benchmark), ("reference.json", reference)):
            (output / filename).write_text(json.dumps(value, indent=2) + "\n")
        print(f"{name}: {total} variants with BDDL and initial state")


if __name__ == "__main__":
    main()
