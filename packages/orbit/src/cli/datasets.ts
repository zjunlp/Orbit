import { resolve } from "node:path";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import type {
  Dataset,
  DatasetEntry,
  DatasetPullInput,
  DatasetPullPreview,
  DatasetPullStatus,
} from "../contracts/index.ts";
import type { Print } from "./auth.ts";
import { streamLogs } from "./logs.ts";

const collect = (v: string, p: string[]) => [...p, v];
const fmtBytes = (n: number) =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(1)} GB`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)} MB`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)} kB`
        : `${n} B`;

export function formatDatasets(ds: Dataset[]): string {
  if (ds.length === 0) return "no datasets (orbit pull <dataset>, or orbit data add <name> <path>)";
  const width = Math.max(20, ...ds.map((d) => d.name.length + 1));
  return ds
    .map((d) =>
      [
        d.name.padEnd(width),
        (d.version ?? (d.source ? "" : "manual")).padEnd(16),
        d.path,
        d.source && d.source.ref !== d.name ? `  (${d.source.ref})` : "",
      ].join(" "),
    )
    .join("\n");
}

function matches(entry: DatasetEntry, words: string[]): boolean {
  const text = [entry.id, entry.name, entry.description, entry.family ?? ""]
    .join(" ")
    .toLowerCase();
  return words.every((w) => text.includes(w.toLowerCase()));
}

export function formatCatalog(entries: DatasetEntry[], directory: string): string {
  if (!entries.length) return "No datasets match.";
  const width = Math.max(...entries.map((e) => e.id.length)) + 2;
  return [
    ...entries.map((e) => {
      const versions = e.versions.map((v) => (v.default ? `${v.version}*` : v.version)).join(", ");
      const gated = e.versions.some((v) => v.resources.some((r) => r.access === "authorization"));
      return `${e.id.padEnd(width)}${versions.padEnd(28)} ${e.name}${gated ? " · gated" : ""}`;
    }),
    "",
    `* default version · pulled into ${directory}/<id>/<version> unless --to is given`,
    "Details: orbit data info <id> · Pull: orbit pull <id>[@version]",
  ].join("\n");
}

export function formatEntry(e: DatasetEntry): string {
  return [
    `${e.name} (${e.id})`,
    e.description,
    `Homepage: ${e.homepage}${e.license ? ` · License: ${e.license}` : ""}`,
    ...(e.family ? [`Benchmark family: ${e.family} (orbit bench resources ${e.family})`] : []),
    ...e.versions.flatMap((v) => [
      `\n${v.version}${v.default ? " (default)" : ""}${v.size ? ` · ${v.size}` : ""}: ${v.description}`,
      ...v.resources.map(
        (r) =>
          `  ${r.id}: ${r.kind} ${r.url}${r.revision ? ` @ ${r.revision}` : ""}${r.sha256 ? ` sha256:${r.sha256.slice(0, 12)}…` : ""}${r.includes ? ` [${r.includes.join(", ")}]` : ""}${r.access === "authorization" ? " · gated" : ""}`,
      ),
      ...(v.notes ? [`  Note: ${v.notes}`] : []),
      `  Pull: orbit pull ${e.id}${v.default ? "" : `@${v.version}`}`,
    ]),
  ].join("\n");
}

function formatPreview(p: DatasetPullPreview): string {
  return [
    `${p.ref}@${p.version}${p.catalog ? "" : " (direct source)"} → dataset ${p.name}`,
    `Directory: ${p.directory}${p.registered ? " (already pulled; the Run rechecks it)" : ""}`,
    ...p.resources.map(
      (r) => `  ${r.id}: ${r.kind} ${r.url}${r.revision ? ` @ ${r.revision}` : ""} → ${r.path}`,
    ),
    ...p.notes.map((n) => `Note: ${n}`),
    ...p.pending.map((n) => `Action needed: ${n}`),
    ...(p.usage.length ? ["Next:", ...p.usage.map((u) => `  ${u}`)] : []),
  ].join("\n");
}

function formatStatus(s: DatasetPullStatus): string {
  const d = s.dataset;
  return [
    `${s.state}: ${s.ref}`,
    ...(d
      ? [
          `Dataset ${d.name}${d.version ? `@${d.version}` : ""} → ${d.path}`,
          ...Object.entries(d.source?.resources ?? {}).map(
            ([id, r]) =>
              `  ${id}: ${r.url}${(r.resolved ?? r.revision) ? ` @ ${r.resolved ?? r.revision}` : ""}`,
          ),
          ...(d.source?.bytes !== undefined
            ? [`  ${d.source.files ?? 0} file(s), ${fmtBytes(d.source.bytes)}`]
            : []),
        ]
      : []),
    ...s.pending.map((p) => `Action needed: ${p}`),
    ...(s.state === "pulled" && s.usage.length ? ["Next:", ...s.usage.map((u) => `  ${u}`)] : []),
  ].join("\n");
}

async function settle(c: OrbitClient, id: string): Promise<DatasetPullStatus> {
  for (;;) {
    const status = await c.datasetPullStatus(id);
    if (status.state !== "running") return status;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** `orbit data search|info` (catalog) next to the existing `data ls|add|rm`. */
export function registerDataCatalog(
  data: Command,
  client: () => Promise<OrbitClient>,
  print: Print,
): void {
  data
    .command("search [words...]")
    .alias("catalog")
    .description("datasets orbit pull can download, with their versions")
    .option("--json", "print JSON")
    .action(async (words: string[], o: { json?: boolean }) => {
      const catalog = await (await client()).datasetCatalog();
      const entries = catalog.entries.filter((e) => matches(e, words));
      print(o.json, { ...catalog, entries }, () => formatCatalog(entries, catalog.directory));
    });
  data
    .command("info <id>")
    .description("versions, sources and license of a catalog dataset")
    .option("--json", "print JSON")
    .action(async (id: string, o: { json?: boolean }) => {
      const catalog = await (await client()).datasetCatalog();
      const entry = catalog.entries.find((e) => e.id === id.split("@")[0]);
      if (!entry) throw new Error(`Unknown dataset ${id}; see orbit data search`);
      print(o.json, entry, () => formatEntry(entry));
    });
  data
    .command("pull-status <run>")
    .description("result of an orbit pull Run: registered dataset, sources and next steps")
    .option("--json", "print JSON")
    .action(async (id: string, o: { json?: boolean }) => {
      const status = await (await client()).datasetPullStatus(id);
      print(o.json, status, () => formatStatus(status));
    });
}

export function registerPull(
  program: Command,
  client: () => Promise<OrbitClient>,
  print: Print,
): void {
  program
    .command("pull <dataset>")
    .usage("<dataset>[@version] [options]")
    .description(
      "download a dataset by name (see orbit data search) or from hf:ORG/NAME, a Git repository or an https URL",
    )
    .option(
      "--to <dir>",
      "destination on the daemon's machine (default: <data>/datasets/<id>/<version>)",
    )
    .option("--name <name>", "local dataset name to register (default: the dataset ID)")
    .option("--include <glob>", "Hugging Face files to keep (repeatable)", collect, [])
    .option("--sha256 <hex>", "expected SHA-256 of a direct file URL")
    .option("--proxy <url>", "HTTP proxy for this download only")
    .option("--hf-endpoint <url>", "Hugging Face endpoint or mirror, e.g. https://hf-mirror.com")
    .option(
      "--harbor-python <path>",
      "absolute Python path with Harbor installed on the daemon host",
    )
    .option("--token-env <name>", "daemon environment variable holding an access token")
    .option("--accept-terms", "confirm you accepted the terms of gated datasets")
    .option("--plan", "show sources, destination and follow-up steps without downloading")
    .option("-d, --detach", "return after starting the pull Run")
    .option("--json", "print JSON")
    .action(
      async (
        ref: string,
        o: {
          to?: string;
          name?: string;
          include: string[];
          sha256?: string;
          proxy?: string;
          hfEndpoint?: string;
          harborPython?: string;
          tokenEnv?: string;
          acceptTerms?: boolean;
          plan?: boolean;
          detach?: boolean;
          json?: boolean;
        },
      ) => {
        const c = await client();
        const input: DatasetPullInput = {
          directory: o.to ? resolve(o.to) : undefined,
          name: o.name,
          includes: o.include.length ? o.include : undefined,
          sha256: o.sha256,
          proxy: o.proxy,
          hfEndpoint: o.hfEndpoint,
          harborPython: o.harborPython,
          tokenEnv: o.tokenEnv,
          acceptTerms: Boolean(o.acceptTerms),
        };
        const preview = await c.datasetPullPlan(ref, input);
        if (o.plan || preview.pending.length) {
          print(o.json, preview, () => formatPreview(preview));
          if (preview.pending.length) process.exitCode = 1;
          return;
        }
        const run = await c.datasetPull(ref, input);
        if (o.detach || o.json) {
          print(
            o.json,
            run,
            () =>
              `${run.id}: pulling ${preview.ref}@${preview.version} into ${preview.directory}\nFollow: orbit logs ${run.id} -f · Status: orbit data pull-status ${run.id}`,
          );
          return;
        }
        if (!preview.catalog) process.stderr.write(`${formatPreview(preview)}\n`);
        process.stderr.write(
          `[orbit] Run ${run.id}; Ctrl-C stops following, the pull continues (orbit cancel ${run.id}).\n`,
        );
        await streamLogs(c, run.id, { follow: true });
        const status = await settle(c, run.id);
        console.log(formatStatus(status));
        if (status.state !== "pulled") process.exitCode = 1;
      },
    );
}
