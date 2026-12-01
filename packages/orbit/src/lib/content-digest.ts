import { createHash } from "node:crypto";

export function contentDigest(value: unknown): string {
  function ordered(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(ordered);
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, ordered(x)]),
      );
    return v;
  }
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(ordered(value)))
    .digest("hex")}`;
}
