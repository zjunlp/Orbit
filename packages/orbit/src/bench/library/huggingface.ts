// Hugging Face Hub downloads over plain HTTPS with curl: no `hf` CLI or Python is needed, the
// daemon's proxy settings apply, mirrors work through the endpoint, and every file is checked
// against the Hub's own SHA-256 (LFS) or Git blob ID before it is accepted.
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdirSync, statSync } from "node:fs";
import { join, matchesGlob, normalize, sep } from "node:path";

import { downloadSize } from "../../lib/download-format.ts";
import { DownloadMismatch, downloadFile, downloadListing } from "./http-download.ts";

export const HF_ENDPOINT = "https://huggingface.co";

export interface HfRepo {
  type: "datasets" | "models" | "spaces";
  repo: string;
}

export interface HfFile {
  path: string;
  size: number;
  sha256?: string;
  blobId?: string;
}

export interface HfListing {
  sha: string;
  files: HfFile[];
}

/** `https://huggingface.co/datasets/org/name` → `{ type: "datasets", repo: "org/name" }`. */
export function parseHfUrl(url: string): HfRepo {
  const parts = new URL(url).pathname.split("/").filter(Boolean);
  const type = (["datasets", "spaces"] as const).find((t) => t === parts[0]) ?? "models";
  const repo = (type === "models" ? parts : parts.slice(1)).slice(0, 2);
  if (repo.length !== 2 || repo.some((p) => !/^[\w.-]+$/.test(p)))
    throw new Error(`Not a Hugging Face repository URL: ${url}`);
  return { type, repo: repo.join("/") };
}

export function hfEndpoint(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  return (explicit ?? env.HF_ENDPOINT ?? HF_ENDPOINT).replace(/\/+$/, "");
}

const encode = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** Files of one revision, with sizes and content IDs, and the commit the revision resolves to. */
export async function hfListing(
  repo: HfRepo,
  revision: string,
  opts: { endpoint: string; token?: string },
): Promise<HfListing> {
  const url = `${opts.endpoint}/api/${repo.type}/${repo.repo}/revision/${encodeURIComponent(revision)}?blobs=true`;
  let body: { sha?: unknown; siblings?: unknown };
  try {
    body = JSON.parse(await downloadListing(url, opts.token));
  } catch (e) {
    throw new Error(
      `Cannot list ${repo.repo}@${revision} on ${opts.endpoint}: ${(e as Error).message}. Gated repositories need --accept-terms and --token-env.`,
    );
  }
  if (
    typeof body?.sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(body.sha) ||
    !Array.isArray(body.siblings)
  )
    throw new Error(`Unexpected Hub response for ${repo.repo}@${revision}`);
  const seen = new Set<string>();
  const files = body.siblings.map((s: Record<string, unknown>) => {
    const path = typeof s?.rfilename === "string" ? s.rfilename : "";
    const clean = normalize(path);
    if (
      !path ||
      clean !== path ||
      path.startsWith("/") ||
      path.includes("\0") ||
      clean.split(sep).some((part) => !part || part === "." || part === "..")
    )
      throw new Error(`Refusing unsafe repository path: ${path}`);
    if (seen.has(path)) throw new Error(`Duplicate Hub file: ${path}`);
    seen.add(path);
    if (typeof s.size !== "number" || !Number.isSafeInteger(s.size) || s.size < 0)
      throw new Error(`Unexpected Hub file size for ${path}`);
    const lfs = s.lfs as { sha256?: unknown } | undefined;
    if (
      lfs
        ? typeof lfs.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(lfs.sha256)
        : typeof s.blobId !== "string" || !/^[0-9a-f]{40}$/.test(s.blobId)
    )
      throw new Error(`Missing or invalid Hub content ID for ${path}`);
    return {
      path,
      size: s.size,
      ...(typeof lfs?.sha256 === "string" ? { sha256: lfs.sha256 } : {}),
      ...(typeof s.blobId === "string" ? { blobId: s.blobId } : {}),
    };
  });
  return { sha: body.sha, files };
}

/** Repository files selected by `includes` globs (all files without patterns). */
export function selectFiles(files: HfFile[], includes?: string[]): HfFile[] {
  if (!includes?.length) return files;
  return files.filter((f) => includes.some((pattern) => matchesGlob(f.path, pattern)));
}

async function digest(file: string, algorithm: "sha256" | "sha1", prefix?: string) {
  const hash = createHash(algorithm);
  if (prefix) hash.update(prefix);
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function localFile(root: string, file: HfFile, create: boolean) {
  const components = file.path.split(sep);
  let dir = root;
  for (const part of ["", ...components.slice(0, -1)]) {
    dir = join(dir, part);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st && create) mkdirSync(dir, { recursive: part === "", mode: 0o700 });
    else if (!st?.isDirectory()) throw new Error(`${dir}: expected a local download directory`);
  }
  const path = join(root, file.path);
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error(`${path}: expected a regular download file`);
  return path;
}

/** Check both new and cached files against the same published content IDs. */
async function checkFile(path: string, file: HfFile): Promise<void> {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st?.isFile()) throw new DownloadMismatch(`missing ${file.path}`);
  if (st.size !== file.size)
    throw new DownloadMismatch(`${file.path}: expected ${file.size} bytes`);
  if (file.sha256) {
    if ((await digest(path, "sha256")) !== file.sha256)
      throw new DownloadMismatch(`${file.path}: SHA-256 mismatch`);
  } else if (file.blobId) {
    if ((await digest(path, "sha1", `blob ${st.size}\0`)) !== file.blobId)
      throw new DownloadMismatch(`${file.path}: Git blob mismatch`);
  }
}

/**
 * Download the selected files of `revision` into `directory`, resuming partial files. The listing
 * is resolved once, so every file comes from the same commit even when `revision` is a branch.
 */
export async function hfDownload(
  url: string,
  revision: string,
  directory: string,
  opts: { endpoint: string; token?: string; includes?: string[]; log?: (line: string) => void },
): Promise<{ resolved: string; files: number; bytes: number }> {
  const repo = parseHfUrl(url);
  const listing = await hfListing(repo, revision, opts);
  const files = selectFiles(listing.files, opts.includes);
  if (!files.length)
    throw new Error(`No files of ${repo.repo}@${revision} match ${opts.includes?.join(", ")}`);
  const prefix = repo.type === "models" ? "" : `${repo.type}/`;
  const bytes = files.reduce((n, f) => n + f.size, 0);
  opts.log?.(
    `${repo.repo}@${listing.sha.slice(0, 12)}: ${files.length} file(s), ${downloadSize(bytes)}`,
  );
  for (const file of files) {
    const target = localFile(directory, file, true);
    try {
      await checkFile(target, file);
      continue;
    } catch (error) {
      if (!(error instanceof DownloadMismatch)) throw error;
    }
    opts.log?.(`  ${file.path} (${downloadSize(file.size)})`);
    const source = `${opts.endpoint}/${prefix}${repo.repo}/resolve/${listing.sha}/${encode(file.path)}`;
    // A complete stale file cannot be resumed: start over when its size already matches.
    const previous = lstatSync(target, { throwIfNoEntry: false });
    await downloadFile(source, target, {
      resume: Boolean(previous && previous.size < file.size),
      token: opts.token,
      verify: (path) => checkFile(path, file),
    });
  }
  return { resolved: listing.sha, files: files.length, bytes };
}

/** Recheck an existing download without changing the user's files. */
export async function hfCheck(
  url: string,
  revision: string,
  directory: string,
  opts: { endpoint: string; token?: string; includes?: string[] },
): Promise<string> {
  const repo = parseHfUrl(url);
  const listing = await hfListing(repo, revision, opts);
  const files = selectFiles(listing.files, opts.includes);
  if (!files.length)
    throw new Error(`No files of ${repo.repo}@${revision} match ${opts.includes?.join(", ")}`);
  for (const file of files) await checkFile(localFile(directory, file, false), file);
  return listing.sha;
}
