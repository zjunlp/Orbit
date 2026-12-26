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
    const filter = assetFilter(root);
    for (const file of [
      "app-123.js",
      "app-123.css",
      "orbit-icon-abcdefgh.png",
      "inter-greek-wght-normal-12345678.woff2",
      "jetbrains-mono-latin-ext-wght-normal-ab_cd-12.woff2",
    ]) {
      writeFileSync(join(web, file), "fixture");
      expect(filter(join(web, file))).toBe(true);
      checkPackageFiles([`package/dist/web/assets/${file}`]);
    }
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
    "web/assets/personal.png",
    "web/assets/local.woff2",
    "assets/python/credentials.json",
    "assets/python/x.pyc",
    "assets/python/__pycache__/main.py",
    "secrets.json",
  ])
    expect(() => checkPackageFiles([`package/dist/${path}`])).toThrow(/Unexpected file/);
});

it("the Python launcher diagnoses incomplete installs and preserves argv and PATH", () => {
  const root = mkdtempSync(join(tmpdir(), "orbit-launcher-"));
  try {
    // Fixture wheel layout with a real Node and a tiny CLI that reports its inputs.
    const launcher = join(root, "orbit_cli");
    const dist = join(launcher, "_payload/dist");
    mkdirSync(dist, { recursive: true });
    for (const name of ["__init__.py", "__main__.py"])
      cpSync(join(import.meta.dirname, "../packages/python/orbit_cli", name), join(launcher, name));
    writeFileSync(
      join(dist, "cli.mjs"),
      "console.log(JSON.stringify([process.env.PATH, ...process.argv.slice(2)]));",
    );
    const bin = join(root, "nodejs_wheel/bin");
    mkdirSync(bin, { recursive: true });
    const venv = join(root, "private environment");
    execFileSync("python3", ["-I", "-B", "-m", "venv", "--without-pip", venv]);
    const privateBin = join(venv, "bin");
    const python = join(privateBin, "python3");
    const arg = "literal argument $()";
    const launch = (PATH?: string) =>
      execFileSync(python, ["-B", "-E", "-s", "-m", "orbit_cli", arg], {
        cwd: root,
        env: { PATH },
        encoding: "utf8",
        stdio: "pipe",
      });
    // An interrupted install can leave a namespace package with no __file__.
    expect(() => launch()).toThrow(/Reinstall zjunlp-orbit.*nodejs-wheel-binaries/);
    writeFileSync(join(root, "nodejs_wheel/__init__.py"), "");
    expect(() => launch()).toThrow(/Node runtime is missing.*Reinstall zjunlp-orbit/);
    const runtime = join(bin, "node");
    writeFileSync(runtime, "", { mode: 0o600 });
    expect(() => launch()).toThrow(/execute permissions.*Reinstall zjunlp-orbit/);
    rmSync(runtime);
    symlinkSync(process.execPath, runtime);
    for (const PATH of [undefined, ""])
      expect(JSON.parse(launch(PATH))).toEqual([`${bin}:${privateBin}`, arg]);
    const userBin = join(root, "user-bin");
    mkdirSync(userBin);
    expect(JSON.parse(launch(userBin))).toEqual([`${bin}:${userBin}:${privateBin}`, arg]);
    symlinkSync(python, join(userBin, "python3"));
    expect(JSON.parse(launch(userBin))).toEqual([`${bin}:${userBin}`, arg]);
    const entry = join(dist, "cli.mjs");
    writeFileSync(entry, "");
    expect(() => launch()).toThrow(/packaged CLI.*Reinstall zjunlp-orbit/);
    rmSync(entry);
    expect(() => launch()).toThrow(/packaged CLI.*Reinstall zjunlp-orbit/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
