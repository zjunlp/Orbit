"""Load the exact attempts retained by a versioned Orbit native report."""

import json
import math
from pathlib import Path


def report_method(path, method):
    report = json.loads(Path(path).read_text())
    if isinstance(report, list):
        # The CLI exports every revision unless --revision is supplied.
        if (not report or len({r["jobId"] for r in report}) != 1
                or any(type(r["revision"]) is not int for r in report)
                or len({r["revision"] for r in report}) != len(report)):
            raise ValueError("expected distinct revisions of a single job")
        report = max(report, key=lambda r: r["revision"])
    if report["aggregator"] != "orbit-report/2" or report["metric"] != "score":
        raise ValueError("expected a native Orbit report with the primary score in percent")
    matches = [m for m in report["methods"] if m["method"] == method]
    if len(matches) != 1:
        raise ValueError("expected exactly one matching report method")
    result = matches[0]
    entries = result["entries"]
    if (not entries or result["planned"] != len(entries)
            or len({row["sampleRef"] for row in entries}) != len(entries)):
        raise ValueError("expected a nonempty method with distinct planned episodes")
    return result


def load_results(path, method):
    """Read a completed selection. The caller checks its tasks, protocol and expected resets."""
    rows = report_method(path, method)["entries"]
    for row in rows:
        value = row["value"]
        if (row["evaluation"] != "valid" or type(value) not in (float, int)
                or not math.isfinite(value) or not 0 <= value <= 100):
            raise ValueError("expected valid scores for all selected episodes")
    return rows
