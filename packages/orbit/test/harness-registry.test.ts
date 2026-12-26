// Filesystem discovery fixtures; ELF headers are synthetic unless a test uses process.execPath.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BUILTIN_SEEDS } from "../src/harness/definitions.ts";
import { AgentRegistry, locateCodex, locateHost } from "../src/harness/registry.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function temp() {
  const root = mkdtempSync(join(tmpdir(), "orbit-codex-discovery-"));
  roots.push(root);
  return root;
}
function file(path: string, content: string | Buffer, mode = 0o755) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode });
  return path;
}
const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
function info(env: NodeJS.ProcessEnv) {
  const registry = new AgentRegistry("/nonexistent/orbit-codex-discovery.json", env);
  const def = registry.get("codex");
  if (!def) throw new Error("Codex definition is missing");
  return registry.info(def);
}

it("reserves every shipped Agent name, including installer definitions", () => {
  const registry = new AgentRegistry(join(temp(), "agents.json"));
  for (const seed of BUILTIN_SEEDS) {
    expect(() => registry.put(seed)).toThrow(/built in/);
    expect(() => registry.remove(seed.name)).toThrow(/built in/);
  }
  expect(registry.list()).toHaveLength(BUILTIN_SEEDS.length);
});

it("uses the current host program when replacing or recreating a registered Harness", async () => {
  const root = temp();
  const registry = new AgentRegistry(join(root, "agents.json"));
  const register = (version: string) => {
    const binary = file(join(root, version, "demo"), `#!/bin/sh\necho ${version}\n`);
    return registry.put({
      name: "demo",
      install: { kind: "host", binary, mount: "/opt/demo" },
      command: { run: ["demo", "{instruction}"] },
    });
  };
  const first = register("v0");
  expect((await registry.host(first))?.version).toBe("v0");
  const second = register("v1");
  expect(await registry.host(second)).toMatchObject({
    version: "v1",
    source: join(root, "v1", "demo"),
  });
  expect((await registry.host(first))?.version).toBe("v0");
  registry.remove("demo");
  expect((await registry.host(register("v2")))?.version).toBe("v2");
});

it("mounts an absolute host CLI as its basename in the container PATH", () => {
  const root = temp();
  const binary = file(join(root, "bin", "fixture-agent"), elf);
  const definition = new AgentRegistry(join(root, "agents.json")).put({
    name: "fixture-agent",
    install: { kind: "host", binary, mount: "/opt/example" },
    command: { run: ["fixture-agent", "{instruction}"] },
  });
  expect(locateHost(definition)).toMatchObject({
    source: binary,
    target: "/opt/example/fixture-agent",
    pathDirs: ["/opt/example"],
  });
});

it("skips an automatic shell wrapper and finds a later native PATH entry without executing the wrapper", async () => {
  const root = temp();
  const marker = join(root, "wrapper-executed");
  file(join(root, "wrapped", "codex"), `#!/bin/sh\ntouch '${marker}'\nexit 9\n`);
  const native = file(join(root, "native", "codex"), elf);
  const env = { PATH: `${join(root, "wrapped")}:${join(root, "native")}` };
  expect(locateCodex(env)?.hostBin).toBe(native);
  expect(existsSync(marker)).toBe(false);
  rmSync(native);
  symlinkSync(process.execPath, native);
  expect((await info(env)).available).toBe(true);
  expect(existsSync(marker)).toBe(false);
});

it("reports a wrapper-only install without probing the script", async () => {
  const root = temp();
  const marker = join(root, "wrapper-executed");
  file(join(root, "codex"), `#!/bin/sh\ntouch '${marker}'\necho codex-cli\n`);
  const result = await info({ PATH: root });
  expect(result.available).toBe(false);
  expect(result.detail).toContain("script wrapper");
  expect(result.detail).toContain("ORBIT_CODEX_DIR");
  expect(existsSync(marker)).toBe(false);
});

it("discovers the supported npm platform vendor after a wrapper and accepts its explicit directory override", () => {
  const root = temp();
  file(join(root, "wrapped", "codex"), "#!/bin/sh\nexit 1\n");
  const pkg = join(root, "npm", "lib", "node_modules", "@openai", "codex");
  const script = file(
    join(pkg, "bin", "codex.js"),
    "#!/usr/bin/env node\nthrow new Error('do not execute');\n",
  );
  const bin = join(root, "npm", "bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(script, join(bin, "codex"));
  const vendor = join(
    pkg,
    "node_modules",
    "@openai",
    "codex-linux-x64",
    "vendor",
    "x86_64-unknown-linux-musl",
  );
  const native = file(join(vendor, "bin", "codex"), elf);
  file(
    join(vendor, "codex-package.json"),
    JSON.stringify({ entrypoint: "bin/codex", pathDir: "path" }),
    0o644,
  );
  const expected = {
    source: vendor,
    hostBin: native,
    pathDirs: ["/opt/orbit/codex/bin", "/opt/orbit/codex/path"],
  };
  expect(locateCodex({ PATH: `${join(root, "wrapped")}:${bin}` })).toMatchObject(expected);
  expect(locateCodex({ PATH: "", ORBIT_CODEX_DIR: vendor })).toMatchObject(expected);
  expect(locateCodex({ PATH: "", ORBIT_CODEX_DIR: script })).toMatchObject(expected);
});

it("keeps an explicit executable script override and describes the container dependency boundary", async () => {
  const root = temp();
  const script = file(join(root, "fixture-codex"), "#!/bin/sh\necho 'codex-cli fixture'\n");
  file(join(root, "codex"), elf);
  const env = { PATH: root, ORBIT_CODEX_DIR: script };
  expect(locateCodex(env)?.source).toBe(script);
  const result = await info(env);
  expect(result).toMatchObject({ available: true, version: "codex-cli fixture" });
  expect(result.detail).toContain("explicit script override");
});

it("fails closed on unreadable metadata, nonexecutable binaries and invalid explicit overrides", async () => {
  const root = temp();
  const native = file(join(root, "bin", "codex"), elf);
  const meta = file(join(root, "codex-package.json"), "{broken", 0o644);
  expect(locateCodex({ PATH: "", ORBIT_CODEX_DIR: root })).toBeNull();
  writeFileSync(meta, JSON.stringify({ entrypoint: "bin/codex" }));
  chmodSync(native, 0o644);
  expect(locateCodex({ PATH: join(root, "bin") })).toBeNull();
  const broken = await info({ PATH: "", ORBIT_CODEX_DIR: root });
  expect(broken.available).toBe(false);
  expect(broken.detail).toContain("not a usable executable");
  expect(
    (await info({ PATH: join(root, "bin"), ORBIT_CODEX_DIR: join(root, "missing") })).available,
  ).toBe(false);
  chmodSync(native, 0o755);
  writeFileSync(meta, JSON.stringify({ entrypoint: "../outside" }));
  expect(locateCodex({ PATH: "", ORBIT_CODEX_DIR: root })).toBeNull();
});

it.each([0, 7])("removes the private Codex version probe home after exit %i", async (code) => {
  const root = temp();
  const login = join(root, "login");
  const observed = join(root, "observed");
  mkdirSync(login);
  const script = file(
    join(root, "fixture-codex"),
    `#!/bin/sh
set -eu
test "$1" = --version
printf '%s' "$CODEX_HOME" > '${observed}'
mkdir "$CODEX_HOME/tmp"
: > "$CODEX_HOME/tmp/.lock"
echo 'codex-cli 1.2.3'
exit ${code}
`,
  );
  vi.stubEnv("CODEX_HOME", login);
  try {
    const result = await info({ ORBIT_CODEX_DIR: script });
    const probe = readFileSync(observed, "utf8");
    expect(probe).not.toBe(login);
    expect(existsSync(probe)).toBe(false);
    expect(existsSync(join(login, "tmp"))).toBe(false);
    expect(process.env.CODEX_HOME).toBe(login);
    expect(result.version).toBe(code ? null : "codex-cli 1.2.3");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("waits for a forgotten Codex probe to remove its home before shutdown", async () => {
  const root = temp();
  const observed = join(root, "observed");
  const script = file(
    join(root, "cli"),
    `#!/bin/sh\nprintf '%s' "$CODEX_HOME" > '${observed}'\necho codex-cli 1.2.3\n`,
  );
  const registry = new AgentRegistry(join(root, "agents.json"), { ORBIT_CODEX_DIR: script });
  const def = registry.get("codex");
  if (!def) throw new Error("Codex definition is missing");
  const pending = registry.host(def);
  registry.forget("codex");
  await registry.stop();
  expect(existsSync(readFileSync(observed, "utf8"))).toBe(false);
  expect((await pending)?.version).toBe("codex-cli 1.2.3");
  expect(await registry.host(def)).toBeNull();
});

it("does not fall back to the user's Codex home when temporary storage is unavailable", async () => {
  const root = temp();
  const marker = join(root, "ran");
  const script = file(join(root, "cli"), `#!/bin/sh\n: > '${marker}'\necho codex-cli 1.2.3\n`);
  vi.stubEnv("TMPDIR", file(join(root, "blocked"), "not a directory"));
  try {
    const result = await info({ ORBIT_CODEX_DIR: script });
    expect(result.available).toBe(false);
    expect(result.detail).toContain("temporary directory");
    expect(existsSync(marker)).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["codex", "claude-code"])(
  "rejects an empty successful %s version response",
  async (name) => {
    const root = temp();
    const cli = file(join(root, "fixture-cli"), "#!/bin/sh\nprintf '  \\n'\n");
    const registry = new AgentRegistry(join(root, "agents.json"), {
      ORBIT_CODEX_DIR: cli,
      ORBIT_CLAUDE_BIN: cli,
    });
    const def = registry.get(name);
    if (!def) throw new Error("Missing Agent definition");
    expect(await registry.info(def)).toMatchObject({
      available: false,
      version: null,
      detail: expect.stringContaining("empty output"),
    });
  },
);

it("rejects a truncated version line and cleans up the temporary probe home", async () => {
  const root = temp();
  const observed = join(root, "observed");
  const cli = file(
    join(root, "fixture-codex"),
    `#!/bin/sh\nprintf '%s' "$CODEX_HOME" > '${observed}'\nprintf 'codex-cli 1.2.3%70000s\\n' ''\n`,
  );
  const result = await info({ ORBIT_CODEX_DIR: cli });
  expect(result).toMatchObject({ available: false, version: null });
  expect(existsSync(readFileSync(observed, "utf8"))).toBe(false);
});

it("reports a failing explicit version probe as unavailable instead of an installed unknown version", async () => {
  const root = temp();
  const script = file(join(root, "fixture-codex"), "#!/bin/sh\nexit 7\n");
  const result = await info({ PATH: "", ORBIT_CODEX_DIR: script });
  expect(result.available).toBe(false);
  expect(result.version).toBeNull();
  expect(result.detail).toContain("failed --version (exit 7)");
});

it("shares probes with a matching pin and invalidates both after replacement and removal", async () => {
  const root = temp();
  const probes = join(root, "probes");
  const script = (version: string) =>
    `#!/bin/sh\necho probe >> '${probes}'\necho 'codex-cli ${version}'\n`;
  const cli = file(join(root, "cli"), script("1.0.0"));
  const registry = new AgentRegistry(join(root, "agents.json"), { ORBIT_CODEX_DIR: cli });
  const current = registry.get("codex");
  const pinned = registry.get("codex", "1.0.0");
  if (!current || !pinned) throw new Error("missing Codex");
  const batch = () =>
    Promise.all(Array.from({ length: 64 }, (_, i) => registry.host(i % 2 ? current : pinned)));
  expect((await batch()).every((v) => v?.version === "codex-cli 1.0.0")).toBe(true);
  expect((await registry.versions(current)).current).toBe("codex-cli 1.0.0");
  expect(readFileSync(probes, "utf8")).toBe("probe\n");
  renameSync(file(join(root, "new"), script("2.0.0")), cli);
  const next = await batch();
  expect(next.every((v, i) => (i % 2 ? v?.version === "codex-cli 2.0.0" : v === null))).toBe(true);
  expect(readFileSync(probes, "utf8")).toBe("probe\nprobe\n");
  rmSync(cli);
  expect((await registry.info(current)).available).toBe(false);
  expect((await registry.versions(current)).current).toBeNull();
});

it("follows a replaced PATH link even when its previous target still exists", async () => {
  const root = temp();
  const path = join(root, "claude");
  const link = (version: string) =>
    symlinkSync(file(join(root, version), `#!/bin/sh\necho '${version} (Claude Code)'\n`), path);
  link("1.2.3");
  const registry = new AgentRegistry(join(root, "agents.json"), { PATH: root });
  const def = registry.get("claude-code");
  if (!def) throw new Error("missing Claude Code");
  expect((await registry.info(def)).version).toBe("1.2.3 (Claude Code)");
  rmSync(path);
  link("1.2.4");
  expect((await registry.info(def)).version).toBe("1.2.4 (Claude Code)");
});

it("discards a late probe after replacement without evicting the current probe", async () => {
  const root = temp();
  const cli = file(join(root, "cli"), "#!/bin/sh\necho codex-cli 1.0.0\n");
  const registry = new AgentRegistry(join(root, "agents.json"), { ORBIT_CODEX_DIR: cli });
  const def = registry.get("codex");
  if (!def) throw new Error("missing Codex");
  const first = registry.host(def);
  renameSync(file(join(root, "new"), "#!/bin/sh\necho codex-cli 2.0.0\n"), cli);
  const next = registry.host(def);
  expect(await first).toBeNull();
  expect((await next)?.version).toBe("codex-cli 2.0.0");
  expect(registry.host(def)).toBe(next);
});

it("requires a working Claude Code probe but allows custom CLIs without --version", async () => {
  const root = temp();
  const cli = file(join(root, "tool"), "#!/bin/sh\nexit 126\n");
  const registry = new AgentRegistry(join(root, "agents.json"), { ORBIT_CLAUDE_BIN: cli });
  const def = registry.get("claude-code");
  if (!def) throw new Error("missing Claude Code");
  expect(await registry.info(def)).toMatchObject({
    available: false,
    version: null,
    detail: expect.stringContaining("failed --version (exit 126)"),
  });
  const custom = registry.put({
    name: "demo",
    install: { kind: "host", binary: cli, mount: "/opt/demo" },
    command: { run: ["demo", "{instruction}"] },
  });
  expect(await registry.info(custom)).toMatchObject({ available: true, version: "unknown" });
  writeFileSync(cli, "#!/bin/sh\necho '2.3.4 (Claude Code)'\n");
  expect((await registry.info(def)).version).toBe("2.3.4 (Claude Code)");
  expect((await registry.info(custom)).version).toBe("2.3.4 (Claude Code)");
});
