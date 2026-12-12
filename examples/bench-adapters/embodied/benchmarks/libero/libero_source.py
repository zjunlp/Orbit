"""Source layout for direct LIBERO checkouts."""

from copy import deepcopy
import subprocess


STANDALONE_COMMIT = "8f1084e3132a39270c3a13ebe37270a43ece2a01"
LIFELONG_FILES = {
    "libero/configs/config.yaml": "sha256:9a8989345ccda65c19c052895ac50b48fb8914835bfd559717462772b45f7fd7",
    "libero/configs/data/default.yaml": "sha256:6420503737cc6bff439f43dec5120c73fa285b9307cc58f27ba7b5c643184fef",
    "libero/configs/eval/default.yaml": "sha256:e9775e56a15317666ee8248f7e9d59072b9469c0f7346dc3ed496484657c6bcd",
    "libero/lifelong/metric.py": "sha256:4fe37407f23cd9c1ceb4c93670f308d2fed6d34b2c2139d86123702c849cabcb",
}
LIBERO_SUBMODULE = "third_party/libero/"


def checkout_status(root):
    git = ["git", "-C", str(root)]
    revision = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip()
    dirty = subprocess.check_output([*git, "status", "--porcelain", "--untracked-files=no"], text=True).strip()
    return revision, bool(dirty)


def require_libero_checkout(root):
    revision, dirty = checkout_status(root)
    if revision != STANDALONE_COMMIT or dirty:
        raise ValueError("expected a clean checkout of the pinned official LIBERO revision")


def standalone_profile(reference):
    upstream = reference["reference"]
    files = {name[len(LIBERO_SUBMODULE):]: checksum for name, checksum in upstream["files"].items()
             if name.startswith(LIBERO_SUBMODULE)}
    libero = {**upstream["libero"], "commit": STANDALONE_COMMIT}
    return {**reference, "reference": {**upstream, "libero": libero, "files": files}}


def lifelong_profile(standalone, suite, tasks):
    from orbit_embodied.libero_suites import lifelong_conditions

    reference = deepcopy(standalone)
    source = reference["reference"]
    source["evaluation"] = source["libero"]
    source["files"].update(LIFELONG_FILES)
    reference.update(**lifelong_conditions(suite), scoreName="LIBERO lifelong task success", scoreUnit="task",
                     scoreErrors="exclude", scoreCoverage={"tasks": tasks, "perTask": 20, "firstStates": True})
    reference["parameters"].update(renderSize=128, replanSteps=1, settleSteps=5, environmentSeed=10000)
    reference["randomness"]["referenceEnvironment"] = "Fixed initial states in task order, training seed 10000"
    for key in ("benchmarkProfile", "policyProfile"):
        profile = reference[key]
        profile["id"] = profile["id"].replace("/1", "-128/1")
        for camera in ("front_rgb", "wrist_rgb"):
            profile["observations"][camera]["shape"] = [128, 128, 3]
    return reference


def audit_file(openpi, libero, relative):
    if relative.startswith(LIBERO_SUBMODULE):
        return libero / relative[len(LIBERO_SUBMODULE):]
    return openpi / relative
