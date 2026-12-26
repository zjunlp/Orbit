import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerSdk, sdkPath } from "../src/cli/sdk.ts";

const source = join(import.meta.dirname, "../assets/python");
const integrations = join(import.meta.dirname, "../../../integrations/rsi/orbit_rsi");
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orbit sdk-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function installSdk(dir: string) {
  cpSync(source, dir, { recursive: true });
  cpSync(integrations, join(dir, "orbit_rsi"), { recursive: true });
}

it("prints the source checkout's evaluation SDK without requiring packaged integrations", () => {
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  const program = new Command().exitOverride();
  registerSdk(program);
  program.parse(["sdk-path"], { from: "user" });
  expect(print).toHaveBeenCalledExactlyOnceWith(source);

  const entry = join(root, "src/cli/sdk.ts");
  installSdk(join(dirname(entry), "assets/python"));
  expect(() => sdkPath(entry)).toThrow("Python SDK is missing or incomplete");
});

it.each(["node_modules/@zjunlp/orbit/dist", "site-packages/orbit_cli/_payload/dist"])(
  "resolves only the bundled SDK in %s, even with a complete sibling SDK",
  (layout) => {
    const dist = join(root, layout);
    const entry = join(dist, "program.mjs");
    const sdk = join(dist, "assets/python");
    installSdk(join(dist, "../../assets/python"));
    mkdirSync(dist, { recursive: true });
    expect(() => sdkPath(entry)).toThrow(`missing or incomplete at ${sdk}`);
    installSdk(sdk);
    expect(sdkPath(entry)).toBe(sdk);
    rmSync(join(sdk, "orbit_rsi/_binding.py"));
    expect(() => sdkPath(entry)).toThrow("Rebuild or reinstall Orbit");
  },
);

it.each([
  "assets",
  "assets/python",
  "assets/python/pyproject.toml",
  "assets/python/orbit_evals",
  "assets/python/orbit_evals/client.py",
])("rejects redirected %s in the package", (relative) => {
  const dist = join(root, "dist");
  installSdk(join(dist, "assets/python"));
  const original = join(dist, relative);
  const external = join(root, "external");
  renameSync(original, external);
  symlinkSync(external, original);
  expect(() => sdkPath(join(dist, "program.mjs"))).toThrow("Rebuild or reinstall Orbit");
});

it("rejects malformed or unrelated manifests and truncated evaluation modules", () => {
  const entry = join(root, "dist/program.mjs");
  const sdk = join(root, "dist/assets/python");
  installSdk(sdk);
  writeFileSync(join(sdk, "orbit_evals/checkpoint.py"), "");
  expect(() => sdkPath(entry)).toThrow("Python SDK is missing or incomplete");
  cpSync(join(source, "orbit_evals/checkpoint.py"), join(sdk, "orbit_evals/checkpoint.py"));
  for (const text of [
    "[project",
    '[project]\nname = "unrelated"\nversion = "1.0"',
    '[project]\nname = "orbit-evaluation-sdk"',
  ]) {
    writeFileSync(join(sdk, "pyproject.toml"), text);
    expect(() => sdkPath(entry)).toThrow("Python SDK is missing or incomplete");
  }
});
