import { execFileSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { join, relative } from "node:path";

const excluded = /(^|\/)(?:\.[^/]*|__pycache__|node_modules|venv)(\/|$)/;
function sourceFile(path: string) {
  const file = path.split("/").at(-1) ?? "";
  return (
    /^[\w.-]+\.(?:Dockerfile|py|ts|patch|sh)$/.test(file) ||
    /^Dockerfile(?:\.(?:agent|lab|native))?$/.test(file) ||
    /^(?:README\.md|SKILL\.md|orbit-bench\.yaml|pyproject\.toml|requirements-[\w-]+\.(?:txt|in))$/.test(
      file,
    ) ||
    /^(?:catalog|data-sha256|droid-profile|miniwob_tasks|nvidia-egl-icd|nvidia_egl|nvidia_icd|profile|reference|release|resources)\.json$/.test(
      file,
    ) ||
    /\/embodied\/profiles\/[\w-]+\.json$/.test(path)
  );
}
const webFile =
  /^(?:index\.html|THIRD_PARTY_LICENSES\.md|assets\/(?:[\w-]+\.(?:js|css)|orbit-icon-[\w-]{8}\.png|(?:inter|jetbrains-mono)-[\w-]+-[\w-]{8}\.woff2))$/;

// Restrict checkouts to indexed sources. Archives without Git metadata still use
// the same file type, directory and symlink checks.
export function assetFilter(root: string) {
  const indexed = existsSync(join(root, ".git"))
    ? new Set(execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0"))
    : null;
  return (source: string) => {
    const path = relative(root, source);
    if (excluded.test(path)) return false;
    const entry = lstatSync(source);
    if (entry.isDirectory()) return true;
    if (!entry.isFile()) return false;
    if (path.startsWith("packages/web/dist/"))
      return webFile.test(relative(join(root, "packages/web/dist"), source));
    return sourceFile(path) && (!indexed || indexed.has(path));
  };
}

// Check the actual tar members before installing the package, including the
// generated files that do not pass through the source copy filter.
export function checkPackageFiles(files: string[]) {
  for (const name of files) {
    const path = name.slice("package/".length);
    if (
      name.startsWith("package/") &&
      !excluded.test(path) &&
      (/^(?:LICENSE|README\.md|package\.json|dist\/plugin\/cordis\.patch\.yml)$/.test(path) ||
        /^dist\/(?:plugin\/dsh|[\w-]+)\.(?:mjs|d\.mts)$/.test(path) ||
        (path.startsWith("dist/web/") && webFile.test(path.slice("dist/web/".length))) ||
        /^dist\/bench-assets\/docs\/guides\/[\w-]+\.md$/.test(path) ||
        path === "dist/bench-assets/examples/bench-adapters/harbor-suites/adapter.mjs" ||
        (/^dist\/(?:assets|bench-assets|plugin\/skills)\//.test(path) && sourceFile(path)))
    )
      continue;
    throw new Error(`Unexpected file in Orbit package: ${name}`);
  }
}
