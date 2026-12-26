import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sameSource } from "../src/bench/library/dataset-pull.ts";
import {
  datasetCatalog,
  renderUsage,
  resolveDatasetTarget,
  resourcePaths,
} from "../src/bench/library/datasets.ts";
import { hfCheck, hfDownload, parseHfUrl, selectFiles } from "../src/bench/library/huggingface.ts";
import { preparationRecipes } from "../src/bench/library/preparation-recipes.ts";
import { formatCatalog } from "../src/cli/datasets.ts";
import { type OrbitClient, tryConnect } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";
import { DatasetPullInput } from "../src/contracts/index.ts";
import { type StartedDaemon, startDaemon } from "../src/daemon/server.ts";
import { probeNode } from "../src/resources/probe.ts";

const root = mkdtempSync(join(tmpdir(), "orbit-datasets-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("dataset catalog", () => {
  it("has unique IDs, one default per entry and pinned curated sources", () => {
    const catalog = datasetCatalog();
    expect(new Set(catalog.map((e) => e.id)).size).toBe(catalog.length);
    for (const entry of catalog) {
      expect(
        entry.versions.filter((v) => v.default),
        entry.id,
      ).toHaveLength(1);
      expect(new Set(entry.versions.map((v) => v.version)).size, entry.id).toBe(
        entry.versions.length,
      );
      for (const r of entry.versions.flatMap((v) => v.resources)) {
        expect(r.kind, entry.id).not.toBe("manual");
        if (entry.origin === "curated")
          expect(
            /^[0-9a-f]{40}$/.test(r.revision ?? "") || /^[0-9a-f]{64}$/.test(r.sha256 ?? ""),
            `${entry.id}/${r.id}`,
          ).toBe(true);
      }
    }
  });

  it("covers every family with downloadable preparation sources", () => {
    const ids = new Set(datasetCatalog().map((e) => e.id));
    for (const recipe of preparationRecipes())
      if (recipe.resources.some((r) => r.kind !== "manual"))
        expect(ids, recipe.id).toContain(recipe.id);
    for (const id of ["swe-bench-verified", "legalbench", "healthbench", "longmemeval"])
      expect(ids).toContain(id);
    expect(formatCatalog(datasetCatalog(), "/data")).toContain("swe-bench-verified");
  });

  it("resolves catalog versions and direct sources", () => {
    const tb21 = resolveDatasetTarget("terminal-bench-2-1@2.1").version;
    expect(resolveDatasetTarget("terminal-bench-2-1").version).toEqual(tb21);
    expect(tb21.resources).toEqual(
      preparationRecipes().find((r) => r.id === "terminal-bench-2-1")?.resources,
    );
    expect(tb21.resources[0]).toMatchObject({
      revision: "6",
      sha256: "7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a",
    });
    const hub = resolveDatasetTarget("terminal-bench-4@4.1.1").version;
    expect(resolveDatasetTarget("terminal-bench-4").version).toEqual(hub);
    expect(hub.resources).toEqual(
      preparationRecipes().find((r) => r.id === "terminal-bench-4")?.resources,
    );
    expect(hub.resources[0]).toMatchObject({
      kind: "harbor",
      revision: "6",
      sha256: "bdba8bc617c2c6564db8745ace4339142e1a2c72d134ac7573d806be98980aa6",
    });
    expect(resolveDatasetTarget("terminal-bench-4@452bf30").version.resources[0]?.kind).toBe("git");
    expect(DatasetPullInput.safeParse({ harborPython: "relative/path" }).success).toBe(false);
    expect(resolveDatasetTarget("swe-bench-verified").version.version).toBe("2025-02-18");
    expect(resolveDatasetTarget("swe-bench-verified@2026-08-16").version.default).toBe(false);
    expect(() => resolveDatasetTarget("swe-bench-verified@nope")).toThrow("available: 2025-02-18");
    expect(() => resolveDatasetTarget("longmemeval@a", { version: "b" })).toThrow("Conflicting");
    const narrowed = resolveDatasetTarget("longmemeval", { includes: ["longmemeval_oracle.json"] });
    expect(narrowed.version.resources[0]?.includes).toEqual(["longmemeval_oracle.json"]);
    expect(() => resolveDatasetTarget("lawbench", { includes: ["x"] })).toThrow("Hugging Face");

    const hf = resolveDatasetTarget("hf:Org/My_Data@abc123");
    expect(hf).toMatchObject({ id: "my_data", catalog: false, version: { version: "abc123" } });
    expect(hf.version.resources[0]).toMatchObject({
      kind: "huggingface",
      url: "https://huggingface.co/datasets/Org/My_Data",
      revision: "abc123",
    });
    expect(resolveDatasetTarget("hf:models/org/weights").version.resources[0]?.url).toBe(
      "https://huggingface.co/org/weights",
    );
    expect(
      resolveDatasetTarget("https://github.com/openai/human-eval@312c5e5").version.resources[0],
    ).toMatchObject({
      kind: "git",
      url: "https://github.com/openai/human-eval",
      revision: "312c5e5",
    });
    const sha = "a".repeat(64);
    expect(
      resolveDatasetTarget("https://example.org/files/test@2x.jsonl", { sha256: sha }).version
        .resources[0],
    ).toMatchObject({ kind: "file", filename: "test@2x.jsonl", sha256: sha });
    expect(() =>
      resolveDatasetTarget("https://github.com/org/repo", { includes: ["*.json"] }),
    ).toThrow("--include");
    expect(() => resolveDatasetTarget("hf:org/data", { sha256: sha })).toThrow("--sha256");
    expect(() => resolveDatasetTarget("no-such-dataset")).toThrow("orbit data search");
  });

  it("places one resource at the directory and several below it", () => {
    const single = resolveDatasetTarget("swe-bench-lite").version;
    expect(resourcePaths(single, "/d")).toEqual({ data: "/d" });
    const multi = resolveDatasetTarget("healthbench").version;
    expect(resourcePaths(multi, "/d")).toMatchObject({ main: "/d/main/healthbench.jsonl" });
    expect(renderUsage(["{path} {path:main} {path:x}"], "/d", { main: "/d/main/f" })).toEqual([
      "/d /d/main/f {path:x}",
    ]);
  });

  it("matches pulled copies by kind, URL, pin and selection", () => {
    const resource = resolveDatasetTarget("swe-bench-lite").version.resources[0];
    if (!resource) throw new Error("missing resource");
    const pulled = { ...resource, path: "/d" };
    expect(sameSource(resource, pulled)).toBe(true);
    expect(sameSource(resource, { ...pulled, revision: "main", resolved: resource.revision })).toBe(
      true,
    );
    expect(sameSource(resource, { ...pulled, revision: "other" })).toBe(false);
    expect(sameSource(resource, { ...pulled, includes: ["data/test-*"] })).toBe(false);
  });

  it("accepts only https or loopback mirrors without credentials", () => {
    expect(DatasetPullInput.parse({ hfEndpoint: "https://hf-mirror.com" }).hfEndpoint).toBe(
      "https://hf-mirror.com",
    );
    expect(DatasetPullInput.safeParse({ hfEndpoint: "http://127.0.0.1:9000" }).success).toBe(true);
    expect(DatasetPullInput.safeParse({ hfEndpoint: "http://mirror.example" }).success).toBe(false);
    expect(DatasetPullInput.safeParse({ hfEndpoint: "https://u:p@hf.co" }).success).toBe(false);
  });
});

/** A minimal Hub revision listing and resolve endpoint: an explicit local fixture, not the Hub. */
function fakeHub(
  files: Record<string, string>,
  opts: { lfs?: string[]; sha?: string; serve?: Record<string, string> } = {},
) {
  const sha = opts.sha ?? "c".repeat(40);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://hub");
    requests.push(url.pathname);
    if (url.pathname === "/api/datasets/org/demo/revision/main") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          sha,
          siblings: Object.entries(files).map(([path, body]) => ({
            rfilename: path,
            size: Buffer.byteLength(body),
            ...(opts.lfs?.includes(path)
              ? { lfs: { sha256: createHash("sha256").update(body).digest("hex") } }
              : {
                  blobId: createHash("sha1")
                    .update(`blob ${Buffer.byteLength(body)}\0${body}`)
                    .digest("hex"),
                }),
          })),
        }),
      );
      return;
    }
    const prefix = `/datasets/org/demo/resolve/${sha}/`;
    const path = decodeURIComponent(url.pathname.slice(prefix.length));
    if (url.pathname.startsWith(prefix) && path in files) {
      res.end(opts.serve?.[path] ?? files[path]);
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  return { server, requests, sha };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture listener unavailable");
  return `http://127.0.0.1:${address.port}`;
}

describe("Hugging Face downloads (local Hub fixture)", () => {
  it("parses repository URLs and filters files", () => {
    expect(parseHfUrl("https://huggingface.co/datasets/a/b")).toEqual({
      type: "datasets",
      repo: "a/b",
    });
    expect(parseHfUrl("https://huggingface.co/a/b")).toEqual({ type: "models", repo: "a/b" });
    const files = [
      { path: "data/x/test.tsv", size: 1 },
      { path: "data/x/train.tsv", size: 1 },
    ];
    expect(selectFiles(files, ["data/*/test.tsv"]).map((f) => f.path)).toEqual(["data/x/test.tsv"]);
  });

  it("downloads one commit, checks content IDs and skips verified files", async () => {
    const hub = fakeHub(
      { "data/test.parquet": "parquet bytes", "README.md": "card", "data/dev.parquet": "dev" },
      { lfs: ["data/test.parquet"] },
    );
    const endpoint = await listen(hub.server);
    const dir = join(root, "hf");
    try {
      const url = "https://huggingface.co/datasets/org/demo";
      const result = await hfDownload(url, "main", dir, { endpoint, includes: ["data/*"] });
      expect(result).toEqual({ resolved: hub.sha, files: 2, bytes: 16 });
      expect(readFileSync(join(dir, "data/test.parquet"), "utf8")).toBe("parquet bytes");
      expect(existsSync(join(dir, "README.md"))).toBe(false);
      const downloads = hub.requests.filter((p) => p.includes("/resolve/")).length;
      await hfDownload(url, "main", dir, { endpoint, includes: ["data/*"] });
      expect(hub.requests.filter((p) => p.includes("/resolve/")).length).toBe(downloads);
      writeFileSync(join(dir, "data/dev.parquet"), "bad");
      await expect(hfCheck(url, "main", dir, { endpoint, includes: ["data/*"] })).rejects.toThrow(
        "Git blob mismatch",
      );
      await expect(hfCheck(url, "main", dir, { endpoint, includes: ["none/*"] })).rejects.toThrow(
        "No files",
      );
      expect(readFileSync(join(dir, "data/dev.parquet"), "utf8")).toBe("bad");
      await hfDownload(url, "main", dir, { endpoint, includes: ["data/*"] });
      expect(readFileSync(join(dir, "data/dev.parquet"), "utf8")).toBe("dev");
    } finally {
      await new Promise<void>((ok) => hub.server.close(() => ok()));
    }
  });

  it.each([
    [{ rfilename: "data", size: 1 }, "content ID"],
    [{ rfilename: "data", blobId: "a".repeat(40) }, "file size"],
    [{ rfilename: "data", size: -2, blobId: "a".repeat(40) }, "file size"],
    [{ rfilename: "data", size: 2, lfs: {}, blobId: "a".repeat(40) }, "content ID"],
  ] as const)(
    "rejects incomplete repository metadata before writing files (%o)",
    async (entry, reason) => {
      let requests = 0;
      const server = createServer((_req, res) => {
        requests++;
        res.end(JSON.stringify({ sha: "f".repeat(40), siblings: [entry] }));
      });
      const endpoint = await listen(server);
      const dir = join(root, "incomplete-metadata");
      try {
        await expect(
          hfDownload("https://huggingface.co/datasets/org/demo", "main", dir, { endpoint }),
        ).rejects.toThrow(reason);
        expect(existsSync(dir)).toBe(false);
        expect(requests).toBe(1);
      } finally {
        await new Promise<void>((ok) => server.close(() => ok()));
      }
    },
  );

  it("replaces corrupt local files and rejects mismatched downloads and unsafe paths", async () => {
    const url = "https://huggingface.co/datasets/org/demo";
    const good = fakeHub({ "a.txt": "abc" });
    const endpoint = await listen(good.server);
    try {
      const dir = join(root, "hf-corrupt");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "a.txt"), "xyz");
      await hfDownload(url, "main", dir, { endpoint });
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("abc");
    } finally {
      await new Promise<void>((ok) => good.server.close(() => ok()));
    }
    const lying = fakeHub({ "a.txt": "abc" }, { serve: { "a.txt": "abd" } });
    const lyingEndpoint = await listen(lying.server);
    const dir = join(root, "hf-mismatch");
    try {
      await expect(hfDownload(url, "main", dir, { endpoint: lyingEndpoint })).rejects.toThrow(
        "Git blob mismatch",
      );
      expect(existsSync(join(dir, "a.txt"))).toBe(false);
    } finally {
      await new Promise<void>((ok) => lying.server.close(() => ok()));
    }
    const unsafe = fakeHub({ "../escape": "x" });
    const unsafeEndpoint = await listen(unsafe.server);
    try {
      await expect(
        hfDownload("https://huggingface.co/datasets/org/demo", "main", join(root, "hf-unsafe"), {
          endpoint: unsafeEndpoint,
        }),
      ).rejects.toThrow("unsafe repository path");
    } finally {
      await new Promise<void>((ok) => unsafe.server.close(() => ok()));
    }
  });
});

describe("daemon pulls (local Hub fixture)", () => {
  const home = join(root, "daemon");
  const paths = orbitPaths({ ORBIT_HOME: home });
  let daemon: StartedDaemon;
  let client: OrbitClient;
  let hub: ReturnType<typeof fakeHub>;
  let endpoint: string;
  beforeAll(async () => {
    hub = fakeHub({ "data/test.jsonl": '{"id": 1}\n' }, { lfs: ["data/test.jsonl"] });
    endpoint = await listen(hub.server);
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
    await new Promise<void>((ok) => hub.server.close(() => ok()));
  });

  it("returns client errors for malformed download settings without echoing inputs", async () => {
    const invalid = "local-fixture-invalid-url";
    const requests = [
      ["/datasets/pull/plan", null],
      ["/datasets/pull/plan", { ref: " " }],
      ["/datasets/pull/plan", { ref: "absent", proxy: invalid }],
      ["/datasets/pull/plan", { ref: "absent", hfEndpoint: invalid }],
      ["/bench/resources/absent/plan", { proxy: invalid }],
      ["/agents/codex/versions", { version: "1.2.3", registry: invalid }],
      ["/agents/codex/versions", { version: "1.2.3", proxy: invalid }],
    ] as const;
    for (const [path, body] of requests) {
      const response = await fetch(`${client.info.url}/api/v1${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${client.info.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(response.status, path).toBe(400);
      const result = await response.text();
      expect(result).toMatch(/Invalid URL|ref is required/);
      expect(result).not.toContain(invalid);
    }
    expect(await client.list()).toEqual([]);
  });

  it("previews without side effects and refuses gated pulls without accepted terms", async () => {
    const absent = await client.datasetPullPlan("terminal-bench-4", {
      harborPython: join(root, "absent"),
    });
    expect(absent.pending.join(" ")).toContain("--harbor-python");
    const available = await client.datasetPullPlan("terminal-bench-4", {
      harborPython: process.execPath,
    });
    expect(available).toMatchObject({
      version: "4.1.1",
      resources: [{ kind: "harbor", revision: "6" }],
      pending: [],
    });
    const plan = await client.datasetPullPlan("hle");
    expect(plan.pending.join("\n")).toContain("--accept-terms");
    await expect(client.datasetPull("hle")).rejects.toThrow("--accept-terms");
    const preview = await client.datasetPullPlan("hf:org/demo", { hfEndpoint: endpoint });
    expect(preview).toMatchObject({ id: "demo", name: "demo", registered: false, pending: [] });
    expect(existsSync(preview.directory)).toBe(false);
    expect(await client.list()).toEqual([]);
  });

  async function waitForPull(id: string) {
    let status = await client.datasetPullStatus(id);
    for (let i = 0; i < 600 && status.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      status = await client.datasetPullStatus(id);
    }
    return status;
  }

  it("pulls through a Run, registers the version and recognizes a repeat", async () => {
    const run = await client.datasetPull("hf:org/demo", { hfEndpoint: endpoint });
    expect(run.spec.command.at(-1)).toBe(join(paths.runs, run.id, "process-plan.json"));
    expect(existsSync(paths.bench)).toBe(false);
    const status = await waitForPull(run.id);
    expect(status.state, status.pending.join("\n")).toBe("pulled");
    expect(status.dataset).toMatchObject({ name: "demo", version: hub.sha.slice(0, 12) });
    expect(status.dataset?.source?.resources.data).toMatchObject({
      kind: "huggingface",
      revision: "main",
      resolved: hub.sha,
    });
    const directory = status.dataset?.path as string;
    expect(readFileSync(join(directory, "data/test.jsonl"), "utf8")).toBe('{"id": 1}\n');
    const [dataset] = await client.datasets();
    expect(dataset).toMatchObject({ name: "demo", version: hub.sha.slice(0, 12) });
    expect((await client.datasetPullPlan("hf:org/demo", { hfEndpoint: endpoint })).registered).toBe(
      true,
    );
    const other = join(root, "occupied");
    mkdirSync(other);
    writeFileSync(join(other, "user.txt"), "keep");
    await expect(
      client.datasetPull("hf:org/demo", { hfEndpoint: endpoint, directory: other, name: "x" }),
    ).rejects.toThrow("already contains other files");
    expect(
      (await client.datasetPullPlan("hf:org/demo", { directory: other })).pending[0],
    ).toContain("Dataset name demo already points to");
  }, 60_000);

  it("recovers an unregistered pinned Hub export only after a read-only check", async () => {
    const directory = join(root, "interrupted-hub");
    const harborPython = join(root, "fixture-hub-interpreter");
    const config = join(directory, "official-config.yaml");
    const ref = "terminal-bench-4@4.1.1";
    const options = { directory, harborPython };
    mkdirSync(directory);
    writeFileSync(
      harborPython,
      `#!/bin/sh
set -e
test "$4" = check
test "$6" = 6
test "$7" = "$(cat "$5/official-config.yaml")"
`,
      { mode: 0o700 },
    );
    writeFileSync(config, "incomplete");
    await expect(client.datasetPull("terminal-bench-4@452bf30", options)).rejects.toThrow(
      "already contains other files",
    );
    const failed = await waitForPull((await client.datasetPull(ref, options)).id);
    expect(failed.state).toBe("failed");
    expect(readFileSync(config, "utf8")).toBe("incomplete");
    expect((await client.datasetPullPlan(ref, options)).registered).toBe(false);
    const digest = resolveDatasetTarget(ref).version.resources[0]?.sha256;
    if (!digest) throw new Error("missing Hub pin");
    writeFileSync(config, digest);
    const restored = await waitForPull((await client.datasetPull(ref, options)).id);
    expect(restored.state, restored.pending.join("\n")).toBe("pulled");
    expect(restored.dataset?.source?.resources.hub).toMatchObject({
      kind: "harbor",
      sha256: digest,
      path: directory,
    });
    expect(readFileSync(config, "utf8")).toBe(digest);
    expect(existsSync(`${directory}.partial`)).toBe(false);
  }, 60_000);
});
