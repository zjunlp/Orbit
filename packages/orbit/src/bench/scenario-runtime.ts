export const SCENARIO_RUNTIME_VERSION = "1";

export const SCENARIO_RUNTIME = `import json
import os
from decimal import Decimal, DecimalException
from pathlib import Path
import stat
import sys

LIMIT = 2 * 1024 * 1024

def invalid_constant(value):
    raise ValueError("non-finite JSON number")

def parse_json(text):
    return json.loads(text, parse_int=Decimal, parse_float=Decimal, parse_constant=invalid_constant)

def same(left, right):
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(same(left[key], right[key]) for key in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(same(a, b) for a, b in zip(left, right))
    return left == right

def read_output(root, name):
    path = root
    for part in name.split("/"):
        path = path / part
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            raise ValueError("symbolic links are not submissions")
    if not stat.S_ISREG(path.stat().st_mode):
        raise ValueError("output is not a regular file")
    with path.open("rb") as stream:
        data = stream.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError("output exceeds 2 MiB")
    return data.decode("utf-8")

def main():
    mode = sys.argv[1]
    output = Path(os.environ["ORBIT_OUTPUT"])
    output.mkdir(parents=True, exist_ok=True)
    payload = json.loads(Path(sys.argv[2]).read_text())
    if mode in ("oracle", "wrong", "empty"):
        if mode == "empty":
            return
        for expected in payload["expected"]:
            target = output / expected["path"]
            target.parent.mkdir(parents=True, exist_ok=True)
            content = expected["content"]
            target.write_text(content if mode == "oracle" else content + "\\nORBIT_WRONG_OUTPUT", encoding="utf-8")
        return
    if mode != "verify":
        raise ValueError("unknown scenario operation")
    result = {"scenarioDigest": payload["scenarioDigest"], "task": payload["task"], "checks": [], "invalid": False}
    for expected in payload["expected"]:
        try:
            content = read_output(Path(sys.argv[3]), expected["path"])
            passed = same(parse_json(content), parse_json(expected["content"])) if expected["format"] == "json" else content == expected["content"]
            detail = "matches" if passed else "content differs"
        except (OSError, ValueError, UnicodeError, RecursionError, DecimalException) as exc:
            passed, detail = False, type(exc).__name__
        result["checks"].append({"path": expected["path"], "passed": passed, "detail": detail})
    result["score"] = int(all(item["passed"] for item in result["checks"]))
    (output / "result.json").write_text(json.dumps(result), encoding="utf-8")

if __name__ == "__main__":
    main()
`;
