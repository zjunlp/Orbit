"""Prepare an editable MiniSWE bundle from a reviewed HarnessGrad source tree."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil


def prepare(source, destination):
    provenance = json.loads((source / "SOURCE_PROVENANCE.json").read_text())
    package = source / "runtime/minisweagent"
    files = {p.relative_to(package).as_posix(): p for p in package.rglob("*")
             if p.is_file() and "__pycache__" not in p.parts}
    if (provenance["version"] != "2.4.6" or any(p.is_symlink() for p in files.values())
            or {k: hashlib.sha256(p.read_bytes()).hexdigest() for k, p in files.items()} != provenance["files"]):
        raise ValueError("Expected the original mini-SWE-agent 2.4.6 sources")
    destination.mkdir(parents=True, exist_ok=False)
    for name, path in files.items():
        target = destination / "runtime/minisweagent" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
    shutil.copyfile(source / "LICENSE.miniswe.md", destination / "LICENSE.miniswe.md")
    shutil.copyfile(Path(__file__).with_name("miniswe.py"), destination / "agent.py")
    manifest = {
        "name": "miniswe", "version": provenance["version"], "path": ".", "role": "harness",
        "entrypoint": "agent.py", "backend": "cli", "env_kinds": ["exec", "files"],
        "runtime_paths": [], "notes": "Orbit workspace. The entrypoint uses DefaultAgent, LocalEnvironment "
        "and config/mini.yaml with an OpenAI-compatible model. Keep the CLI and trace contract.",
        "components": {"control": ["harness.json", "runtime/**"], "delegation": ["agent.py"],
                       "unattributed": ["LICENSE.miniswe.md"]},
    }
    (destination / "harness.json").write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    prepare(args.source, args.destination)
