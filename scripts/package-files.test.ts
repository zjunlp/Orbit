import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { assetFilter, checkPackageFiles } from "../packages/orbit/scripts/package-files.ts";

it("only ships indexed project resources and generated web assets from a checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "orbit-package-test-"));
  try {
    const source = "packages/orbit/assets/python";
    const paths = [
      "adapter.py",
      "extra.py",
      ".env.local",
      ".marker",
      "credentials.json",
      "file.pem",
      "__pycache__/cli.cpython-311.pyc",
      "cache.pyc",
      "node_modules/local/api.ts",
      ".venv/lib/local.py",
    ];
    for (const file of paths) {
      const path = join(root, source, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "fixture");
    }
    symlinkSync("adapter.py", join(root, source, "link.py"));
    const copy = (to: string) => {
      cpSync(join(root, source), join(root, to), { recursive: true, filter: assetFilter(root) });
      return readdirSync(join(root, to)).sort();
    };
    expect(copy("archive")).toEqual(["adapter.py", "extra.py"]);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "-q");
    git(
      "add",
      "-f",
      ...paths.filter((path) => path !== "extra.py").map((path) => join(source, path)),
      join(source, "link.py"),
    );
    expect(copy("checkout")).toEqual(["adapter.py"]);
    const web = join(root, "packages/web/dist/assets");
    mkdirSync(web, { recursive: true });
    writeFileSync(join(web, "app-123.js"), "fixture");
    expect(assetFilter(root)(join(web, "app-123.js"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("rejects stray tar members even if introduced after copying", () => {
  checkPackageFiles([
    "package/package.json",
    "package/dist/worker.mjs",
    "package/dist/bench-assets/docs/guides/bench-adapter.md",
    "package/dist/assets/python/main.py",
  ]);
  for (const path of [
    "assets/python/.env.local",
    "bench-assets/examples/sample/.marker",
    "plugin/skills/.env",
    "web/assets/local.txt",
    "assets/python/credentials.json",
    "assets/python/x.pyc",
    "assets/python/__pycache__/main.py",
    "secrets.json",
  ])
    expect(() => checkPackageFiles([`package/dist/${path}`])).toThrow(/Unexpected file/);
});
