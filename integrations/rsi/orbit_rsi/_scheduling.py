"""One-hop hints for the providers' single-solve-per-trial protocols."""
import re
from types import MappingProxyType


class StructurePlan:
    """The launcher declares the protocol and physical counts, never task content."""

    def __init__(self, plan, *, methods):
        common = {"id", "method", "mode", "rounds", "train", "separate_verifies"}
        if not isinstance(plan, dict) or not common <= plan.keys():
            raise ValueError("incomplete scheduling plan")
        if not isinstance(plan["id"], str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", plan["id"]):
            raise ValueError("invalid scheduling plan id")
        if plan["method"] not in methods or plan["mode"] not in ("full", "native"):
            raise ValueError("unsupported scheduling plan method or mode")
        if type(plan["separate_verifies"]) is not bool:
            raise ValueError("separate_verifies must be a boolean")
        counts = {"rounds", "train"}
        if plan["method"] == "gepa":
            counts.add("dev")
            if plan["mode"] == "native":
                counts.add("minibatch")
        if common | counts != plan.keys():
            raise ValueError("unexpected or missing scheduling plan fields")
        for key in counts:
            minimum = 0 if key == "rounds" else 1
            if type(plan[key]) is not int or not minimum <= plan[key] < 2**53:
                raise ValueError(f"invalid scheduling plan count: {key}")
        if plan.get("minibatch", 0) > plan["train"]:
            raise ValueError("minibatch cannot exceed train")
        self._plan = MappingProxyType(dict(plan))

    def _counts(self, stage):
        p = self._plan
        n = p["train"]
        if stage in ("baseline", "dev"):
            n = p["dev"]
        elif stage in ("parent", "screen"):
            n = p.get("minibatch", n)
        return {"solves": n, "separateVerifies": n if p["separate_verifies"] else 0}

    def structure(self, batch):
        p = self._plan
        method, limit = p["method"], p["rounds"]
        full = p["mode"] == "full"

        def hint(index, stage, kind, target=None, gate="direct"):
            if not 0 <= index <= limit:
                raise ValueError("measurement exceeds scheduling plan")
            edge = {"kind": kind}
            if target is not None:
                edge["next"] = {"stage": target, "gate": gate, **self._counts(target)}
            return {"version": 1, "planId": p["id"], "measurement": index,
                    "stage": stage, "current": self._counts(stage),
                    "remainingMeasurements": limit - index, "outgoing": edge}

        if method == "gepa":
            if batch == "gepa-baseline":
                if not limit:
                    return hint(0, "baseline", "terminal")
                return hint(0, "baseline", "required", "parent")
            match = re.fullmatch(r"gepa-(\d+)-(parent|screen|dev)", batch)
            if not match or int(match[1]) >= limit:
                raise ValueError("unexpected GEPA batch for scheduling plan")
            i, stage = int(match[1]), match[2]
            if stage == "parent":
                if full:
                    return hint(i, stage, "required", "screen", "proposal-or-replay")
                # A rejected or perfect parent can skip straight to another parent.
                return hint(i, stage, "conditional")
            if stage == "screen":
                # Earlier screens can release either dev or the next parent, never both.
                return hint(i + 1, stage, "conditional", "dev" if i + 1 == limit else None)
            if i + 1 == limit:
                return hint(i + 1, stage, "terminal")
            return hint(i + 1, stage, "required" if full else "conditional", "parent")

        if method == "opro" and batch == "opro-baseline":
            index = 0
        else:
            match = re.fullmatch(r"opro-(\d+)" if method == "opro" else r"train-(\d+)", batch)
            if not match:
                raise ValueError("unexpected training batch for scheduling plan")
            index = int(match[1]) + (method == "opro")
        # DGM clips children to the remaining measured steps. OPRO limits optimizer
        # calls instead, so even its last batch may have unevaluated siblings.
        if index == limit and (full or method != "opro" or index == 0):
            return hint(index, "train", "terminal")
        if not full and method in ("dgm", "opro"):
            return hint(index, "train", "conditional")
        if full:
            return hint(index, "train", "required", "train", "proposal-or-replay")
        return hint(index, "train", "conditional", "train", "generate")
