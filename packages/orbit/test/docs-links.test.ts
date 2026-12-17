import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { supportedBenchmarks } from "../src/bench/library/benchmarks/index.ts";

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
    expect(area).toContain('href="guide/"');
  }
  for (const [, id] of homepage.matchAll(/href="guide\/#([^"]+)"/g)) {
    expect(targets.has(id), id).toBe(true);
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

it("connects homepage controls and keeps the calibration steps in sync with the guide", () => {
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
  const commands = home
    .match(/<code id="calibrate">(.*?)<\/code>/s)?.[1]
    ?.replace(/<\/?span>/g, "");
  expect(commands).toBeTruthy();
  expect(guide).toContain(`<code class="language-bash">${commands}</code>`);
});
