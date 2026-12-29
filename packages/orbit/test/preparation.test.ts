import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { supportedBenchmarks } from "../src/bench/library/benchmarks/index.ts";
import { resolveDatasetTarget } from "../src/bench/library/datasets.ts";
import { partialPath } from "../src/bench/library/download-path.ts";
import { downloadFile } from "../src/bench/library/http-download.ts";
import {
  preparationBundle,
  preparationDefinition,
  preparationRecipes,
} from "../src/bench/library/preparation-recipes.ts";
import {
  acquireResource,
  prepareResources,
  validateResource,
} from "../src/bench/library/preparation-worker.ts";
import { formatRecipe, registerPreparation } from "../src/cli/preparation.ts";
import { type OrbitClient, tryConnect } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { PreparationInput, PreparationResource } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { probeNode } from "../src/resources/probe.ts";

const root = mkdtempSync(join(tmpdir(), "orbit-preparation-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("preparation recipes and input boundaries", () => {
  it("covers every supported family with an executable adapter or original configurator", () => {
    const recipes = preparationRecipes();
    expect(recipes.map((r) => r.id).sort()).toEqual(
      supportedBenchmarks([])
        .map((r) => r.id)
        .sort(),
    );
    const bundle = preparationBundle();
    for (const recipe of recipes) {
      const definition = preparationDefinition(recipe.id);
      expect(definition.guide, recipe.id).toBeTruthy();
      expect(definition.guide, recipe.id).not.toContain("docs/tasks/");
      expect(existsSync(join(bundle, definition.guide as string)), recipe.id).toBe(true);
      expect(recipe.guide).toMatch(/^https:\/\//);
      if (definition.adapter?.includes("/"))
        expect(existsSync(join(bundle, definition.adapter)), recipe.id).toBe(true);
      for (const action of definition.actions ?? [])
        for (const arg of action.argv.filter((arg) => arg.startsWith("{bundle}/")))
          expect(existsSync(arg.replace("{bundle}", bundle)), recipe.id).toBe(true);
      for (const resource of recipe.resources) {
        if (resource.kind === "manual") {
          expect(recipe.steps, recipe.id).not.toContain(`Download or reuse ${resource.label}`);
          expect(recipe.steps, recipe.id).toContain(
            `Prepare ${resource.label} using the linked guide`,
          );
        }
        expect(resource.instructions.length).toBeGreaterThan(20);
        if (resource.access === "authorization") expect(resource.authorizationUrl).toBeTruthy();
      }
      const text = formatRecipe(recipe);
      if (recipe.resources.every((resource) => resource.kind === "manual"))
        expect(text, recipe.id).toContain("manual setup; no automatic resource downloads");
      else expect(text, recipe.id).toContain("Resources: download or reuse");
      expect(text, recipe.id).toContain("Importing a complete definition skips");
    }
  });

  it("requires official Trial preparation for direct Harbor and bridge integrations", () => {
    const routes = supportedBenchmarks([]).flatMap((row) =>
      row.integrations.map((i) => ({ family: row.id, execution: i.execution })),
    );
    expect(routes).toHaveLength(66);
    const paths = (path: string) =>
      routes
        .filter((r) => r.execution === path)
        .map((r) => r.family)
        .sort();
    expect(paths("harbor")).toEqual([
      "embodied-first-exam",
      "terminal-bench-2-1",
      "terminal-bench-4",
      "terminal-bench-science",
      "textarena",
    ]);
    expect(paths("harbor-bridge")).toEqual(["frontierswe-v2", "rle-bench", "wandr"]);
    expect(paths("native")).toHaveLength(31);
    expect(paths("policy")).toHaveLength(27);
    expect(paths("native")).toContain("libero");
    expect(paths("policy")).toContain("libero");
    for (const recipe of preparationRecipes()) {
      const direct = paths("harbor").includes(recipe.id);
      expect(preparationDefinition(recipe.id).adapter === "harbor", recipe.id).toBe(direct);
      expect(
        recipe.fields.some((f) => f.id === "harborPython" && f.required),
        recipe.id,
      ).toBe(direct || paths("harbor-bridge").includes(recipe.id));
    }
  });

  it.each([
    ["terminal-bench-4", "4.1.1"],
    ["terminal-bench-2-1", "2.1"],
  ] as const)(
    "checks %s on acquisition and reuse, and preserves imported identities",
    async (family, version) => {
      const directory = join(root, `hub-recipe-${family}`);
      const fake = join(root, "fixture-hub-interpreter");
      writeFileSync(
        fake,
        `#!/bin/sh
set -e
[ "$1" = "-I" ] && [ "$2" = "-B" ] || exit 1
if [ "$3" = "-c" ]; then echo 0.27.0; exit 0; fi
test -f "$3"
test "$6" = 6
case "$4" in
  download) mkdir -p "$5"; echo "$7" > "$5/fixture" ;;
  check) test "$(cat "$5/fixture")" = "$7" ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o700 },
      );
      const prepare = (reuse = {}) =>
        prepareResources({
          family,
          directory,
          input: PreparationInput.parse({ reuse, values: { harborPython: fake } }),
        });
      const result = await prepare();
      const path = join(directory, "resources", "hub");
      expect(result.definitions[0]).toMatchObject({
        path,
        adapter: "harbor",
        config: { harborVersion: "0.27.0" },
        labels: { identity: { id: family, version, variant: "Harbor Hub revision 6" } },
      });
      expect((await prepare({ hub: path })).definitions).toEqual(result.definitions);
      writeFileSync(join(path, "fixture"), "wrong");
      await expect(prepare({ hub: path })).rejects.toThrow(/failed/);
      await expect(prepare()).rejects.toThrow(/failed/);
      expect(readFileSync(join(path, "fixture"), "utf8")).toBe("wrong");
      const file = join(directory, "existing.json");
      writeFileSync(
        file,
        JSON.stringify({
          ...result.definitions[0],
          labels: { identity: { id: family, name: "Legacy", version: "git" } },
        }),
      );
      const imported = await prepareResources({
        family,
        directory,
        input: PreparationInput.parse({ registrationFile: file }),
      });
      expect(imported.definitions[0]?.labels?.identity?.version).toBe("git");
    },
  );

  it("pins a probed official version and never falls back on a failed probe", async () => {
    const family = "terminal-bench-4";
    const directory = join(root, "runtime");
    const definition = {
      ...preparationDefinition(family),
      resources: [],
      path: "{directory}/tasks",
    };
    const prepare = (values: Record<string, string>, registrationFile?: string) =>
      prepareResources(
        {
          family,
          directory,
          input: PreparationInput.parse({ values, registrationFile }),
        },
        definition,
      );
    const fake = join(root, "fake-harbor-python");
    writeFileSync(
      fake,
      `#!/bin/sh
[ "$1" = "-I" ] || exit 1
echo 0.27.0
`,
      { mode: 0o700 },
    );
    expect(await prepare({})).toMatchObject({
      definitions: [],
      pending: [expect.stringContaining("harborPython")],
    });
    expect((await prepare({ harborPython: fake })).definitions[0]?.config).toEqual({
      runtime: "official",
      harborPython: fake,
      harborVersion: "0.27.0",
    });
    await expect(prepare({ harborPython: "/bin/false" })).rejects.toThrow(/official Harbor Trial/);
    await expect(prepare({ harborPython: "" })).rejects.toThrow(/harborPython/);
    await expect(prepare({ harborPython: fake }, fake)).rejects.toThrow(/generated registration/);
  });

  it.each([
    ["frontierswe-v2", { suite: "frontierswe" }],
    ["wandr", { suite: "wandr" }],
    ["rle-bench", {}],
    ["embodied-first-exam", {}],
  ] as const)("passes the pinned runtime through %s preparation", async (family, config) => {
    const fake = join(root, "fixture-python");
    writeFileSync(fake, "#!/bin/sh\necho 0.27.0\n", { mode: 0o700 });
    const extra =
      family === "wandr"
        ? { image: `sha256:${"b".repeat(64)}` }
        : family === "rle-bench"
          ? { prepared: root, orbit: fake }
          : family === "embodied-first-exam"
            ? { hostNamespaces: "allow" }
            : {};
    const result = await prepareResources(
      {
        family,
        directory: root,
        input: PreparationInput.parse({ values: { harborPython: fake, ...extra } }),
      },
      { ...preparationDefinition(family), resources: [], path: "{directory}" },
    );
    expect(result.definitions[0]?.config).toEqual({
      runtime: "official",
      harborPython: fake,
      harborVersion: "0.27.0",
      ...config,
      ...(family === "rle-bench" ? { orbit: fake } : extra),
    });
  });

  it("does not accept relative paths or credentials embedded in proxy settings", () => {
    expect(PreparationInput.safeParse({ reuse: { source: "relative" } }).success).toBe(false);
    expect(PreparationInput.safeParse({ proxy: "http://user:secret@localhost:8080" }).success).toBe(
      false,
    );
    expect(PreparationInput.safeParse({ tokenEnv: "actual token with spaces" }).success).toBe(
      false,
    );
    expect(
      PreparationInput.safeParse({ proxy: "http://proxy.example.org:8080", tokenEnv: "HF_TOKEN" })
        .success,
    ).toBe(true);
  });

  it("prepares native LIBERO from its pinned official source", () => {
    const recipe = preparationDefinition("libero");
    expect(recipe.resources).toMatchObject([
      {
        id: "source",
        url: "https://github.com/Lifelong-Robot-Learning/LIBERO",
        revision: "f78abd68ee283de9f9be3c8f7e2a9ad60246e95c",
      },
    ]);
    const argv = recipe.actions?.[0]?.argv ?? [];
    const sourceFlag = argv.indexOf("--libero-source");
    expect(argv.slice(sourceFlag, sourceFlag + 2)).toEqual(["--libero-source", "{source}"]);
    expect(argv).toContain("--benchmark-only");
  });

  it("passes the selected full native RoboTwin suite to the pinned configurator", () => {
    const recipe = preparationDefinition("robotwin");
    expect(recipe.resources[0]).toMatchObject({
      revision: "ea8b21121ebb3cd201ff5b3fe361944ac94eda3f",
      submodules: false,
    });
    expect(recipe.fields?.find((field) => field.id === "suite")?.default).toBe("demo_clean");
    const argv = recipe.actions?.[0]?.argv ?? [];
    expect(argv[3]).toBe("benchmark");
    const suiteFlag = argv.indexOf("--suite");
    expect(argv.slice(suiteFlag, suiteFlag + 2)).toEqual(["--suite", "{suite}"]);
  });

  it("binds preparation to the default SWE-bench Verified pull and keeps Lite imports", async () => {
    const recipe = preparationDefinition("swebench");
    const release = JSON.parse(
      readFileSync(
        join(preparationBundle(), "examples/bench-adapters/swebench/release.json"),
        "utf8",
      ),
    );
    const [source, data] = recipe.resources;
    expect(source?.url).toContain(release.revision);
    expect(source?.sha256).toBe(release.archiveSha256);
    expect(data?.revision).toBe(release.datasets["Verified-test"].revision);
    expect(data).toEqual(resolveDatasetTarget("swe-bench-verified").version.resources[0]);
    expect(data).not.toEqual(
      resolveDatasetTarget("swe-bench-verified@2026-08-16").version.resources[0],
    );

    const directory = join(root, "swe-import");
    mkdirSync(directory);
    const file = join(directory, "existing.json");
    const fixture = {
      name: "swe-lite",
      adapter: "/unused/adapter.py",
      path: directory,
      labels: { identity: { id: "swebench", name: "SWE-bench" } },
      config: { variant: "Lite-test", dataSha256: "a".repeat(64) },
    };
    writeFileSync(file, JSON.stringify(fixture));
    for (const input of [{ registrationFile: file }, { values: { registration: file } }]) {
      const result = await prepareResources({
        family: "swebench",
        directory,
        input: PreparationInput.parse(input),
      });
      expect(result.resources).toEqual({});
      expect(result.definitions).toMatchObject([fixture]);
    }
  });

  it("keeps native setup pending and preserves imported adapter configuration", async () => {
    for (const family of [
      "legalbench",
      "lawbench",
      "healthbench",
      "longmemeval",
      "financebench",
      "agentdojo",
      "appworld",
      "minif2f",
      "mmau",
    ]) {
      const directory = join(root, `native-${family}`);
      const incomplete = await prepareResources({
        family,
        directory,
        input: PreparationInput.parse({}),
      });
      expect(incomplete.definitions, family).toEqual([]);
      expect(incomplete.pending.join(" "), family).toContain("native setup");
      const fixture = {
        name: `fixture-${family}`,
        adapter: "harbor",
        path: directory,
        config: { variant: "fixture-condition", image: "fixture-image" },
        passEnv: ["FIXTURE_JUDGE_KEY"],
        labels: { identity: { id: family, name: family } },
      };
      const file = join(directory, "fixture.json");
      writeFileSync(file, JSON.stringify(fixture));
      const imported = await prepareResources({
        family,
        directory,
        input: PreparationInput.parse({ values: { registration: file } }),
      });
      expect(imported.pending, family).toEqual([]);
      expect(imported.definitions, family).toHaveLength(1);
      expect(imported.definitions[0], family).toMatchObject(fixture);
    }
  });

  it("refuses altered existing source without changing it", async () => {
    const fake = join(root, "git-source-python");
    writeFileSync(fake, "#!/bin/sh\necho 0.27.0\n", { mode: 0o700 });
    const path = join(root, "source");
    mkdirSync(path);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(path, "task.txt"), "original");
    git("add", ".");
    git("commit", "-qm", "fixture");
    const resource = PreparationResource.parse({
      id: "source",
      label: "Fixture",
      kind: "git",
      url: "https://example.invalid/source",
      revision: git("rev-parse", "HEAD"),
      instructions: "Fixture only",
    });
    await validateResource(resource, path);
    const family = "terminal-bench-science";
    const prepare = () =>
      prepareResources(
        {
          family,
          directory: join(root, "pinned"),
          input: PreparationInput.parse({
            reuse: { source: path },
            values: { harborPython: fake },
          }),
        },
        { ...preparationDefinition(family), resources: [resource] },
      );
    expect((await prepare()).definitions[0]?.labels?.identity).toMatchObject({
      id: family,
      version: resource.revision,
      variant: "Git source",
    });
    mkdirSync(join(path, "tasks", "extra"), { recursive: true });
    writeFileSync(join(path, "tasks", "extra", "task.toml"), "");
    await expect(prepare()).rejects.toThrow("clean Harbor task tree");
    writeFileSync(join(path, "task.txt"), "user edit");
    await expect(validateResource(resource, path)).rejects.toThrow("unmodified");
    expect(readFileSync(join(path, "task.txt"), "utf8")).toBe("user edit");
  });

  it.each(["test-fixture", "version-next", "v1.0.0", "release", "HEAD", "commit"])(
    "fetches, records and reuses Git revision %s from a local fixture",
    async (name) => {
      const source = join(root, `source-${name}`);
      mkdirSync(source);
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
      git("init", "-q", "-b", "test-fixture");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.invalid");
      git("commit", "--allow-empty", "-qm", "fixture");
      git("tag", "v1.0.0");
      git("branch", "version-next");
      git("tag", "-am", "fixture", "release");
      git("checkout", "-qb", "default");
      git("commit", "--allow-empty", "-qm", "different default");
      const commit = git("rev-parse", name === "HEAD" ? "HEAD" : "test-fixture");
      const resource = PreparationResource.parse({
        id: "source",
        label: "Git fixture",
        kind: "git",
        url: `file://${source}`,
        revision: name === "commit" ? commit : name,
        instructions: "Fixture only",
      });
      const destination = join(root, `download-${name}`);
      await acquireResource(resource, destination);
      await acquireResource(resource, destination);
      expect(
        execFileSync("git", ["-C", destination, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      ).toBe(commit);
      const status = await prepareResources(
        {
          family: "humaneval",
          directory: join(root, `inspect-${name}`),
          input: PreparationInput.parse({ reuse: { source: destination } }),
        },
        { resources: [resource], adapter: "asi" },
      );
      expect(status.sourceRevisions).toEqual(name === "commit" ? undefined : { source: commit });
      if (name === "test-fixture") {
        const checkout = (...args: string[]) => execFileSync("git", ["-C", destination, ...args]);
        checkout("remote", "set-url", "origin", "file:///different-source");
        await expect(acquireResource(resource, destination)).rejects.toThrow(/different origin/);
        checkout("remote", "set-url", "origin", resource.url);
        checkout(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "--allow-empty",
          "-qm",
          "unrelated",
        );
        await expect(acquireResource(resource, destination)).rejects.toThrow(
          /expected test-fixture, found/,
        );
      }
    },
  );

  it("prepares RoboMME source without fetching its Plus submodules", async () => {
    const source = join(root, "robomme-source");
    mkdirSync(source);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(source, "task.json"), "{}");
    git("add", "task.json");
    git("commit", "-qm", "fixture task");
    writeFileSync(
      join(source, ".gitmodules"),
      '[submodule "plus"]\n\tpath = plus\n\turl = ./unavailable-plus\n',
    );
    git("add", ".gitmodules");
    git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},plus`);
    git("commit", "-qm", "fixture optional submodule");
    mkdirSync(join(source, "plus"));
    const resource = PreparationResource.parse({
      ...preparationDefinition("robomme").resources[0],
      url: `file://${source}`,
      revision: git("rev-parse", "HEAD"),
    });
    await expect(validateResource({ ...resource, submodules: true }, source)).rejects.toThrow(
      "initialize its pinned submodules",
    );
    const destination = join(root, "robomme-download");
    await acquireResource(resource, destination);
    await validateResource(resource, source);
    await validateResource(resource, destination);
    expect(readFileSync(join(destination, "task.json"), "utf8")).toBe("{}");
    writeFileSync(join(source, "task.json"), '{"modified": true}');
    await expect(validateResource(resource, source)).rejects.toThrow("unmodified");
  });
});

describe("download validation (local HTTP fixture, not official-source validation)", () => {
  it.each(["replace", "publish", "read error", "interrupted", "not found"])(
    "preserves download ownership during a transfer (%s)",
    async (failure) => {
      const dir = mkdtempSync(join(root, "transfer-"));
      const path = join(dir, "file");
      const partial = `${path}.partial`;
      const moved = join(dir, "moved");
      const server = createServer((_req, res) => {
        if (failure === "replace") {
          renameSync(partial, moved);
          writeFileSync(partial, "other");
        } else if (failure === "publish") writeFileSync(path, "other");
        else if (failure === "interrupted")
          res.writeHead(200, { "Content-Length": 12, Connection: "close" });
        else if (failure === "not found") res.writeHead(404);
        res.end("fixture");
      });
      await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture listener unavailable");
      try {
        const request = downloadFile(`http://127.0.0.1:${address.port}/data`, partial, {
          resume: true,
          publish: path,
          verify: async () => {
            if (failure === "read error") throw new Error("cannot read the volume");
          },
        });
        await expect(request).rejects.toThrow();
        if (failure === "publish") expect(readFileSync(path, "utf8")).toBe("other");
        else expect(existsSync(path)).toBe(false);
        if (failure === "not found") {
          expect(existsSync(partial)).toBe(false);
          return;
        }
        if (failure === "replace") expect(readFileSync(partial, "utf8")).toBe("other");
        expect(readFileSync(failure === "replace" ? moved : partial, "utf8")).toBe("fixture");
      } finally {
        await new Promise<void>((ok) => server.close(() => ok()));
      }
    },
  );

  it("separates unpinned resume files by source without creating a metadata directory", () => {
    const resource = resolveDatasetTarget("https://first.invalid/archive.dat").version.resources[0];
    if (!resource) throw new Error("missing fixture");
    const second = { ...resource, url: "https://second.invalid/archive.dat" };
    expect(partialPath(resource, "archive")).not.toEqual(partialPath(second, "archive"));
    expect(partialPath({ ...resource, sha256: "a".repeat(64) }, "archive")).toBe("archive.partial");
  });

  it("verifies bytes, reuses a completed file offline and rejects corrupt input", async () => {
    let requests = 0;
    const body = "fixed public fixture bytes";
    const server = createServer((_req, res) => {
      requests++;
      res.end(body);
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture listener unavailable");
    const resource = PreparationResource.parse({
      id: "data",
      label: "Fixture data",
      kind: "file",
      url: `http://127.0.0.1:${address.port}/data`,
      sha256: createHash("sha256").update(body).digest("hex"),
      instructions: "Fixture only",
    });
    const destination = join(root, "download", "data");
    try {
      await acquireResource(resource, destination);
      await acquireResource(resource, destination);
      expect(requests).toBe(1);
      writeFileSync(destination, "changed");
      await expect(acquireResource(resource, destination)).rejects.toThrow("SHA-256 mismatch");
      expect(requests).toBe(1);
      expect(readFileSync(destination, "utf8")).toBe("changed");
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });

  it("resumes a partial file using the server's byte range", async () => {
    const body = "a partially downloaded resource";
    const offset = 7;
    let range: string | undefined;
    const server = createServer((req, res) => {
      range = req.headers.range;
      res.writeHead(206, {
        "Content-Range": `bytes ${offset}-${body.length - 1}/${body.length}`,
        "Content-Length": body.length - offset,
      });
      res.end(body.slice(offset));
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture listener unavailable");
    const destination = join(root, "resumed-file");
    writeFileSync(`${destination}.partial`, body.slice(0, offset));
    try {
      await acquireResource(
        PreparationResource.parse({
          id: "file",
          label: "Range fixture",
          kind: "file",
          url: `http://127.0.0.1:${address.port}/data`,
          sha256: createHash("sha256").update(body).digest("hex"),
          instructions: "Fixture only",
        }),
        destination,
      );
      expect(range).toBe(`bytes=${offset}-`);
      expect(readFileSync(destination, "utf8")).toBe(body);
      expect(existsSync(`${destination}.partial`)).toBe(false);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });
});

describe("daemon preparation (explicit adapter fixture)", () => {
  const home = join(root, "daemon");
  const paths = orbitPaths({ ORBIT_HOME: home });
  let daemon: StartedDaemon;
  let client: OrbitClient;
  const source = join(root, "prepared");
  const definitionFile = join(root, "benchmark.json");
  beforeAll(async () => {
    mkdirSync(source);
    writeFileSync(join(source, "user-data.txt"), "keep existing files");
    const adapter = join(root, "fixture-adapter.cjs");
    writeFileSync(
      adapter,
      `#!${process.execPath}\nlet input='';process.stdin.on('data', c=>input+=c);process.stdin.on('end',()=>{JSON.parse(input);console.log(JSON.stringify({tasks:[{id:'fixture',title:'Explicit development fixture',supported:true,reason:null}]}))});\n`,
    );
    chmodSync(adapter, 0o755);
    writeFileSync(
      definitionFile,
      JSON.stringify({
        name: "fixture-prepared",
        adapter,
        path: source,
        labels: { identity: { id: "textarena", name: "TextArena" } },
      }),
    );
    daemon = await startDaemon(paths, {
      port: 0,
      tickMs: 50,
      self: [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))],
      probe: async () => ({
        ...(await probeNode(paths.data, { node: paths.node, gpus: paths.gpus })),
        cpu: { count: 8, load1: 0, busy: 0 },
        memory: { totalGB: 32, availableGB: 32 },
      }),
    });
    const connected = await tryConnect(paths);
    if (!connected) throw new Error("daemon unavailable");
    client = connected;
  });
  afterAll(async () => {
    await daemon?.stop();
  });

  it("lists all recipes through the shared API and rejects unknown settings", async () => {
    expect((await client.benchResources()).recipes).toHaveLength(supportedBenchmarks([]).length);
    await expect(client.benchPrepare("unknown", {})).rejects.toThrow("Unknown supported benchmark");
    await expect(
      client.benchPrepare("textarena", { values: { command: "touch malicious" } }),
    ).rejects.toThrow("Unknown preparation setting");
  });

  it("previews every route without files, downloads, adapter execution or Runs", async () => {
    const before = { runs: await client.list(), benchmarks: await client.benchmarks() };
    const directory = join(root, "preview-only");
    for (const family of supportedBenchmarks([])) {
      for (const route of family.integrations) {
        const plan = await client.benchPreparePlan(family.id, { integration: route.id, directory });
        expect(plan.integration).toBe(route.id);
        expect(plan.directory).toBe(directory);
        if (route.preparation === "import") {
          expect(plan).toMatchObject({
            mode: "import",
            resources: [],
            actions: [],
            pending: [expect.stringContaining("--registration-file")],
          });
          await expect(
            client.benchPrepare(family.id, { integration: route.id, directory }),
          ).rejects.toThrow("--registration-file");
        }
      }
    }
    await expect(client.benchPreparePlan("humaneval", { integration: "vla-eval" })).rejects.toThrow(
      "Unknown integration",
    );
    await expect(
      client.benchPreparePlan("textarena", { values: { unknown: "x" } }),
    ).rejects.toThrow("Unknown preparation setting");
    const plan = await client.benchPreparePlan("textarena", {
      registrationFile: definitionFile,
      directory,
    });
    expect(plan).toMatchObject({ mode: "import", resources: [], fields: [], pending: [] });
    expect(existsSync(directory)).toBe(false);
    expect(await client.list()).toEqual(before.runs);
    expect(await client.benchmarks()).toEqual(before.benchmarks);
  });
  it("keeps runtime and auxiliary images distinct across image-only recipes", async () => {
    const before = await client.list();
    let families = 0;
    for (const recipe of preparationRecipes()) {
      const required = recipe.fields.filter((field) => field.required && !field.default);
      if (
        !required.length ||
        required.some((field) => field.kind !== "image") ||
        recipe.resources.some((r) => r.kind === "manual" || r.access !== "public")
      )
        continue;
      const missing = await client.benchPreparePlan(recipe.id);
      const values = Object.fromEntries(
        required.map(({ id }, i) => [id, `sha256:${String(i + 1).repeat(64)}`]),
      );
      const supplied = await client.benchPreparePlan(recipe.id, { values });
      for (const { id } of required) {
        expect(missing.fields).toContainEqual({ id, source: "missing" });
        expect(supplied.fields).toContainEqual({ id, source: "explicit" });
        expect(supplied.checks.some((check) => check.includes(` ${id} image`))).toBe(true);
      }
      expect(supplied.pending, recipe.id).toEqual([]);
      families++;
    }
    expect(families).toBeGreaterThanOrEqual(10);
    expect(await client.list()).toEqual(before);
  });

  it("distinguishes manual, gated, cached and explicit resources before execution", async () => {
    const gate = await client.benchPreparePlan("hle");
    expect(gate.resources).toContainEqual(
      expect.objectContaining({ id: "questions", action: "authorize" }),
    );
    expect(gate.fields).toContainEqual({ id: "image", source: "missing" });
    const ok = await client.benchPreparePlan("hle", { authorized: ["questions"] });
    expect(ok.resources).toContainEqual(
      expect.objectContaining({ id: "questions", action: "download" }),
    );
    const mixed = await client.benchPreparePlan("osworld");
    expect(mixed.resources).toContainEqual(expect.objectContaining({ action: "manual" }));
    const directory = join(root, "cached");
    const cached = join(directory, "resources", "source");
    mkdirSync(cached, { recursive: true });
    const existing = await client.benchPreparePlan("humaneval", { directory });
    expect(existing.resources).toEqual([
      expect.objectContaining({ id: "source", action: "cached", path: cached }),
    ]);
    const override = await client.benchPreparePlan("humaneval", { directory, reuse: { source } });
    expect(override.resources).toEqual([
      expect.objectContaining({ id: "source", action: "reuse", path: source }),
    ]);
    expect(existsSync(join(directory, ".orbit-preparation.json"))).toBe(false);
  });

  it("freezes a node interpreter for a managed Run and defers validation to execution", async () => {
    const fake = join(root, "fixture-python");
    const invoked = join(root, "probe-invoked");
    writeFileSync(fake, `#!/bin/sh\ntouch "${invoked}"\nexit 1\n`, { mode: 0o755 });
    vi.stubEnv("ORBIT_HARBOR_PYTHON", fake);
    try {
      const plan = await client.benchPreparePlan("terminal-bench-science");
      expect(plan.fields).toContainEqual({ id: "harborPython", source: "node" });
      expect(plan.pending).toEqual([]);
      const override = await client.benchPreparePlan("terminal-bench-science", {
        values: { harborPython: process.execPath },
      });
      expect(override.fields).toContainEqual({ id: "harborPython", source: "explicit" });
      expect(override.checks.join(" ")).toContain(process.execPath);
      const file = await client.benchPreparePlan("textarena", { registrationFile: definitionFile });
      expect(file.fields).toEqual([]);
      expect(existsSync(invoked)).toBe(false);
      const run = await client.benchPrepare("terminal-bench-science", { reuse: { source } });
      vi.stubEnv("ORBIT_HARBOR_PYTHON", "/other");
      const status = await waitForPreparation(run.id);
      expect(status.input?.values?.harborPython).toBe(fake);
      expect(status.registrations).toEqual([]);
      expect(status.state).toBe("failed");
      expect(status.pending.join(" ")).toContain("Cannot load the official Harbor Trial");
      expect(existsSync(invoked)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);
  it("previews Verified preparation without invoking Docker or opening the dataset", async () => {
    const imageMap = join(root, "swe-images.json");
    writeFileSync(imageMap, JSON.stringify({ selected: `sha256:${"c".repeat(64)}` }));
    const values = { imageMap, harnessDeps: root };
    const plan = await client.benchPreparePlan("swebench", { values, reuse: { data: root } });
    expect(plan.mode).toBe("recipe");
    expect(plan.pending).toEqual([]);
    expect(plan.imageMap).toEqual({ entries: 1, pinned: 1, minimumMissing: 499 });
    expect(plan.resources.find((r) => r.id === "data")).toMatchObject({
      action: "reuse",
      path: root,
    });
    expect(plan.actions.join(" ")).toContain("Parquet");
    await expect(
      client.benchPreparePlan("swebench", { values: { ...values, checkImages: "skip" } }),
    ).rejects.toThrow(/checkImages/);
  });

  it("counts immutable SWE-bench map declarations without returning file contents or assuming task membership", async () => {
    const registrationFile = join(root, "swe-preview.json");
    const imageMap = join(root, "instances.json");
    writeFileSync(
      imageMap,
      JSON.stringify({ task1: `sha256:${"a".repeat(64)}`, unrelated: "mutable:latest" }),
    );
    writeFileSync(
      registrationFile,
      JSON.stringify({
        name: "swe-fixture",
        adapter: "/unavailable",
        path: source,
        config: { imageMap, variant: "Verified-test" },
        labels: { identity: { id: "swebench", name: "SWE-bench" } },
      }),
    );
    const plan = await client.benchPreparePlan("swebench", { registrationFile });
    expect(plan.imageMap).toEqual({ entries: 2, pinned: 1, minimumMissing: 499 });
    expect(plan.pending.join(" ")).toMatch(/mutable/);
    expect(JSON.stringify(plan)).not.toContain("mutable:latest");
    writeFileSync(imageMap, "invalid-json-marker");
    const invalid = await client.benchPreparePlan("swebench", { registrationFile });
    expect(invalid.pending.join(" ")).toContain("readable JSON");
    expect(JSON.stringify(invalid)).not.toContain("invalid-json-marker");
  });

  it("uses a read-only CLI plan with a selected integration", async () => {
    const output: unknown[] = [];
    const bench = new Command();
    registerPreparation(
      bench,
      async () => client,
      (json, value, text) => output.push(json ? value : text()),
    );
    await bench.parseAsync(
      ["prepare", "miniwob", "--integration", "cua-lite", "--plan", "--json"],
      { from: "user" },
    );
    expect(output.pop()).toMatchObject({
      family: "miniwob",
      integration: "cua-lite",
      mode: "import",
    });
  });

  it("reads every bundled guide without creating Runs or registrations and rejects unknown paths", async () => {
    // A previous preparation can finish disk accounting while guides are read.
    const records = async () => (await client.list()).map(({ sizeBytes: _, ...run }) => run);
    const before = { runs: await records(), benchmarks: await client.benchmarks() };
    for (const recipe of preparationRecipes()) {
      const guide = await client.benchGuide(recipe.id);
      expect(guide.family).toBe(recipe.id);
      expect(guide.name).toBe(recipe.name);
      expect(guide.sourceUrl).toBe(recipe.guide);
      expect(guide.markdown).toBe(
        readFileSync(
          join(preparationBundle(), preparationDefinition(recipe.id).guide as string),
          "utf8",
        ),
      );
    }
    for (const family of ["unknown", "../../AGENTS.md", "textarena/../../../README.md"])
      await expect(client.benchGuide(family)).rejects.toThrow("Unknown supported benchmark");
    expect(await records()).toEqual(before.runs);
    expect(await client.benchmarks()).toEqual(before.benchmarks);
  });

  it("prints bundled Markdown or structured guide data through the CLI without preparing resources", async () => {
    const output: unknown[] = [];
    const command = () => {
      const bench = new Command();
      registerPreparation(
        bench,
        async () => client,
        (json, value, text) => output.push(json ? value : text()),
      );
      return bench;
    };
    await command().parseAsync(["resources", "textarena", "--guide"], { from: "user" });
    expect(output.pop()).toBe((await client.benchGuide("textarena")).markdown);
    await command().parseAsync(["resources", "embodied-first-exam", "--guide", "--json"], {
      from: "user",
    });
    expect(output.pop()).toEqual(await client.benchGuide("embodied-first-exam"));
    await expect(command().parseAsync(["resources", "--guide"], { from: "user" })).rejects.toThrow(
      "Specify a benchmark family",
    );
  });

  // A successful process still waits for the daemon to confirm resource cleanup.
  function waitForPreparation(id: string) {
    return vi.waitUntil(
      async () => {
        const status = await client.benchPreparation(id);
        return status.state === "running" ? undefined : status;
      },
      { interval: 100, timeout: 20_000 },
    );
  }

  it("imports an existing definition and registers through a real managed process run", async () => {
    const run = await client.benchPrepare("textarena", { registrationFile: definitionFile });
    expect(run.spec.command.at(-1)).toBe(join(paths.runs, run.id, "process-plan.json"));
    expect(existsSync(paths.bench)).toBe(false);
    const status = await waitForPreparation(run.id);
    expect(status.pending).toEqual([]);
    expect(status.state).toBe("registered");
    expect(status.run.cleanup).toBe("done");
    expect(status.registrations).toEqual(["fixture-prepared"]);
    expect((await client.benchTasks("fixture-prepared"))[0]?.id).toBe("fixture");
    expect((await client.benchPreparation(run.id)).registrations).toEqual(status.registrations);
    expect(status.input?.registrationFile).toBe(definitionFile);
  }, 30_000);

  it("refuses to overwrite a registered configuration, including environment settings", async () => {
    const before = (await client.benchmarks()).find((b) => b.name === "fixture-prepared");
    expect(before).toBeDefined();
    const file = join(root, "conflict.json");
    writeFileSync(file, JSON.stringify({ ...before, env: { CHANGED: "1" } }));
    const run = await client.benchPrepare("textarena", { registrationFile: file });
    const status = await waitForPreparation(run.id);
    expect(status.state).toBe("needs_input");
    expect(status.pending.join(" ")).toContain("existing setup was kept");
    expect((await client.benchmarks()).find((b) => b.name === "fixture-prepared")).toEqual(before);
  }, 30_000);

  it("protects an existing directory from becoming a preparation workspace", async () => {
    await expect(
      client.benchPrepare("textarena", { directory: source, registrationFile: definitionFile }),
    ).rejects.toThrow("empty download directory");
    expect(existsSync(join(source, ".orbit-preparation.json"))).toBe(false);
    await expect(
      client.benchPrepare("textarena", { directory: preparationBundle() }),
    ).rejects.toThrow("outside the Orbit");
  });

  it("keeps the selected family honest when importing a definition", async () => {
    await expect(
      prepareResources({
        family: "hle",
        directory: join(root, "wrong-family"),
        input: PreparationInput.parse({ registrationFile: definitionFile }),
      }),
    ).rejects.toThrow("not hle");
  });

  it("reports manual inputs without creating a misleading registration", async () => {
    const result = await prepareResources(
      {
        family: "textarena",
        directory: join(root, "manual"),
        input: PreparationInput.parse({}),
      },
      {
        resources: [
          {
            id: "gated",
            label: "Fixture gated dataset",
            kind: "file",
            access: "authorization",
            url: "http://127.0.0.1:1/must-not-download",
            authorizationUrl: "https://example.invalid/access",
            instructions: "Complete official access first",
          },
        ],
        adapter: "harbor",
      },
    );
    expect(result.definitions).toEqual([]);
    expect(result.pending.join(" ")).toContain("https://example.invalid/access");
  });
});
