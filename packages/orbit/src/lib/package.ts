import { dirname, join } from "node:path";

/** Resolve from src/lib/package.ts or the emitting dist chunk, never from the caller's cwd. */
export function packageLayout(moduleFile = import.meta.filename) {
  const source = moduleFile.endsWith(".ts");
  const dir = dirname(moduleFile);
  const root = source ? join(dir, "../..") : dirname(dir);
  const dist = source ? join(root, "dist") : dir;
  return {
    source,
    root,
    dist,
    assets: join(source ? root : dist, "assets"),
    web: source ? join(root, "../web/dist") : join(dist, "web"),
    benchmarks: source ? join(root, "../..") : join(dist, "bench-assets"),
  };
}
