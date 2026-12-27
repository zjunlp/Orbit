import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { supportedBenchmarks } from "../src/bench/library/benchmarks/index.ts";
import { formatUsageTable } from "../src/cli/bench-format.ts";
import { MIN_FREE_DISK_GB } from "../src/resources/allocate.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** Navigation docs. Research snapshots cite external checkouts by path and are excluded. */
const ROOT_DOCS = ["README.md", "README.zh-CN.md", "AGENTS.md", "THIRD_PARTY_NOTICES.md"];

function markdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "research") continue;
      out.push(...markdownFiles(path));
    } else if (entry.name.endsWith(".md")) out.push(path);
  }
  return out;
}

const files = [
  ...ROOT_DOCS.map((f) => join(repoRoot, f)),
  ...markdownFiles(join(repoRoot, "docs")),
];

/** Relative markdown links that a reader is expected to follow. */
function brokenLinks(file: string): string[] {
  const base = dirname(file);
  const text = readFileSync(file, "utf8");
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const m of line.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = (m[1] ?? "").trim();
      if (!target || /^(https?:|mailto:|#|\/)/.test(target)) continue;
      const path = target.split("#")[0] as string;
      // Source citations name a file and a line (`service.ts:1339`); they are references, not links.
      if (!path || /:\d+$/.test(path)) continue;
      if (!existsSync(normalize(join(base, path))))
        out.push(`${file.slice(repoRoot.length)} -> ${target}`);
    }
  }
  return out;
}

it("keeps every relative markdown link resolvable", () => {
  expect(files.length).toBeGreaterThan(50);
  expect(files.flatMap(brokenLinks)).toEqual([]);
});

it("separates guide previews, submissions and recovery into independent copy blocks", () => {
  function blocks(guide: string) {
    const text = readFileSync(join(repoRoot, "docs/guides", guide), "utf8");
    return [...text.matchAll(/^```bash\n([\s\S]*?)^```/gm)].map((match) => match[1]?.trim());
  }
  const reruns = blocks("experiment-config.md");
  const batch = "orbit bench rerun study.yaml -f reruns/round3";
  expect(reruns).toContain(`${batch} --check`);
  expect(reruns).toContain(batch);
  expect(reruns).toContain(`${batch} --resume TOKEN`);
  for (const block of reruns) {
    expect(block?.match(/^orbit bench rerun /gm)?.length ?? 0).toBeLessThanOrEqual(1);
    if (block?.includes("orbit agent install"))
      expect(block).not.toContain("orbit agent uninstall");
  }

  const nodes = blocks("multi-node.md");
  expect(nodes).toContain("orbit node add gpu-lab --observe-only");
  expect(nodes).toContain("orbit node add gpu-lab");
  expect(nodes).toContain("orbit data add imagenet /data/imagenet");
  const placement = "orbit place RUN_ID --node gpu-lab --gpu-ids GPU_UUID_1,GPU_UUID_2";
  expect(nodes).toContain(`${placement} --check`);
  expect(nodes).toContain(`${placement} &&\norbit show RUN_ID`);
  expect(blocks("evaluation-recovery.md")).toContain("orbit bench submission REQUEST_UUID --json");
});

it("lists every shipped benchmark family once on the public homepage with a local guide", () => {
  const html = readFileSync(join(repoRoot, "docs/index.html"), "utf8");
  const links = [...html.matchAll(/<a\s+[^>]*data-family="([^"]+)"[^>]*>/g)];
  expect(links.map(([, id]) => id).sort()).toEqual(
    supportedBenchmarks([])
      .map((b) => b.id)
      .sort(),
  );
  for (const [tag] of links) {
    const href = tag.match(/href="([^"]+)"/)?.[1] ?? "";
    const prefix = "https://github.com/zjunlp/Orbit/blob/main/";
    expect(href.startsWith(prefix), href).toBe(true);
    const path = href.slice(prefix.length).split("#")[0] as string;
    expect(existsSync(join(repoRoot, path)), href).toBe(true);
  }
});

it("keeps homepage documentation links and user guide sections reachable", () => {
  const read = (page: string) => readFileSync(join(repoRoot, "docs", page), "utf8");
  const homepage = read("index.html");
  const manual = read("guide/index.html");
  const ids = [...manual.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const targets = new Set(ids);
  expect(targets.size).toBe(ids.length);

  for (const section of ["header", "footer"]) {
    const area = homepage.split(`<${section}>`)[1]?.split(`</${section}>`)[0];
    expect(area).toContain('href="guide/index.html"');
  }
  for (const [, id] of homepage.matchAll(/href="guide\/index\.html#([^"]+)"/g)) {
    expect(targets.has(id), id).toBe(true);
  }
  for (const file of [
    "README.md",
    "README.zh-CN.md",
    "docs/README.md",
    "packages/orbit/README.md",
    "packages/python/README.md",
  ]) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    for (const [url, guide, id] of text.matchAll(
      /https:\/\/zjunlp\.github\.io\/Orbit\/(guide\/)?(?:\?lang=(?:en|zh))?#([\w-]+)/g,
    )) {
      expect(guide ? manual : homepage, `${file} → ${url}`).toContain(`id="${id}"`);
    }
  }
  for (const [, id] of manual.matchAll(/(?:href="#|aria-controls=")([^"]+)"/g)) {
    expect(targets.has(id), id).toBe(true);
  }
  for (const [, path] of manual.matchAll(
    /href="https:\/\/github\.com\/zjunlp\/Orbit\/blob\/main\/([^"#]+)/g,
  )) {
    expect(path && existsSync(join(repoRoot, path)), path).toBe(true);
  }
});

it("resolves the public site's local assets and accessible labels", () => {
  for (const file of ["index.html", "guide/index.html"]) {
    const path = join(repoRoot, "docs", file);
    const html = readFileSync(path, "utf8");
    for (const [, ref] of html.matchAll(/(?:src|href)="([^"#?]+)(?:[#?][^"]*)?"/g)) {
      if (!ref || /^https?:/.test(ref)) continue;
      const asset = join(dirname(path), ref);
      expect(statSync(asset, { throwIfNoEntry: false })?.isFile(), `${file} → ${ref}`).toBe(true);
      if (!asset.endsWith(".css")) continue;
      for (const [, target] of readFileSync(asset, "utf8").matchAll(/url\("([^"]+)"\)/g)) {
        expect(target && existsSync(join(dirname(asset), target)), target).toBe(true);
      }
    }
    for (const [, ids] of html.matchAll(/aria-(?:labelledby|describedby)="([^"]+)"/g)) {
      for (const id of ids?.split(" ") ?? []) expect(html).toContain(`id="${id}"`);
    }
  }
});

it("connects homepage controls and keeps the first run in sync with the guide and READMEs", () => {
  const home = readFileSync(join(repoRoot, "docs/index.html"), "utf8");
  const guide = readFileSync(join(repoRoot, "docs/guide/index.html"), "utf8");
  const ids = [...home.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const targets = new Set(ids);
  expect(targets.size).toBe(ids.length);
  for (const [, id] of home.matchAll(/(?:href="#|aria-controls="|data-copy=")([^"]+)"/g)) {
    expect(targets.has(id), id).toBe(true);
  }
  for (const [, tool] of home.matchAll(/<option value="([^"]+)"/g)) {
    expect(home).toContain(`data-tool="${tool}"`);
    expect(targets.has(`cmd-${tool}`)).toBe(true);
  }
  const examples = new Map(
    [...home.matchAll(/<code id="([^"]+)"[^>]*>(.*?)<\/code>/gs)].map(([, id, text]) => [
      id,
      text?.replace(/<\/?span>/g, ""),
    ]),
  );
  const diagnostics = ["check-install", "doctor", "check-image"];
  const shared = ["cmd-npm", "cmd-pip", "cmd-uv", "tutorial", "sdk-install", ...diagnostics];
  expect(examples.get("check-install")).toBe("orbit --version &amp;&amp; orbit config");
  expect(examples.get("doctor")).toBe("orbit doctor");
  expect(examples.get("check-image")).toContain("docker image ls --quiet python:3.12-slim");
  expect(examples.get("tutorial")).toContain('orbit bench init demo "$demo_home/orbit-demo"');
  for (const id of [...shared, "calibrate", "read-cli", "read-python"]) {
    const language = id === "read-python" ? "python" : "bash";
    expect(examples.get(id), id).toBeTruthy();
    expect(guide).toContain(`<code class="language-${language}">${examples.get(id)}</code>`);
  }
  const checkStorage = (text: string) => {
    expect(text).toContain(`${MIN_FREE_DISK_GB} GB`);
    expect(text).toContain("orbit resources");
  };
  checkStorage(home);
  checkStorage(guide);
  const [emptyUsage] = formatUsageTable({ jobs: ["demo"], rows: [] }).split(".");
  expect(guide).toContain(`<code>${emptyUsage}</code>`);
  for (const file of ["README.md", "README.zh-CN.md"]) {
    const readme = readFileSync(join(repoRoot, file), "utf8");
    for (const id of shared)
      expect(readme, `${file} → ${id}`).toContain(examples.get(id)?.replaceAll("&amp;", "&"));
    expect(readme).not.toMatch(/orbit doctor\s*&&/);
    expect(readme).toContain("orbit bench usage AGENT_JOB_ID");
    expect(readme).toContain("orbit bench show JOB_ID --json");
    const inspect = [
      "orbit_job='JOB_ID'",
      'orbit bench show "$orbit_job"',
      'orbit bench report "$orbit_job"',
      'orbit bench report "$orbit_job" --revision 1',
      'orbit evidence query "$orbit_job" --report 1 --outcome fail --include verification --json',
      "orbit web --open",
    ];
    expect(readme, `${file} should stop at a failed inspection`).toContain(inspect.join(" &&\n"));
    checkStorage(readme);
  }
});
