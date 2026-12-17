// Hugging Face Hub downloads over plain HTTPS with curl: no `hf` CLI or Python is needed, the
// daemon's proxy settings apply, mirrors work through the endpoint, and every file is checked
// against the Hub's own SHA-256 (LFS) or Git blob ID before it is accepted.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, matchesGlob, normalize, sep } from "node:path";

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

function curl(args: string[], token?: string, limit = 64 * 1024 * 1024): Promise<string> {
  return new Promise((ok, fail) => {
    let out = "";
    let err = "";
    const child = spawn(
      "curl",
      [
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--retry",
        "3",
        "--connect-timeout",
        "30",
        ...(token ? ["--header", "@-"] : []),
        ...args,
      ],
      { stdio: [token ? "pipe" : "ignore", "pipe", "pipe"] },
    );
    child.on("error", (e) => fail(new Error(`curl could not start: ${e.message}`)));
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.length > limit) child.kill();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.on("close", (code) =>
      code === 0 ? ok(out) : fail(new Error(err.trim() || `curl exited with ${code}`)),
    );
    // Authorization is never passed on the command line; curl drops it on cross-host redirects.
    child.stdin?.end(token ? `Authorization: Bearer ${token}\n` : undefined);
  });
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
    body = JSON.parse(await curl([url], opts.token));
  } catch (e) {
    throw new Error(
      `Cannot list ${repo.repo}@${revision} on ${opts.endpoint}: ${(e as Error).message}. Gated repositories need --accept-terms and --token-env.`,
    );
  }
  if (typeof body.sha !== "string" || !Array.isArray(body.siblings))
    throw new Error(`Unexpected Hub response for ${repo.repo}@${revision}`);
  const files = body.siblings.map((s: Record<string, unknown>) => {
    const path = String(s.rfilename ?? "");
    const clean = normalize(path);
    if (!path || clean !== path || path.startsWith("/") || clean.split(sep).includes(".."))
      throw new Error(`Refusing unsafe repository path: ${path}`);
    const lfs = s.lfs as { sha256?: unknown } | undefined;
    return {
      path,
      size: Number(s.size ?? 0),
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

/** Check both new and cached files against the same published content IDs. */
async function checkFile(root: string, file: HfFile): Promise<void> {
  const path = join(root, file.path);
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st?.isFile()) throw new Error(`missing ${file.path}`);
  if (st.size !== file.size) throw new Error(`${file.path}: expected ${file.size} bytes`);
  if (file.sha256) {
    if ((await digest(path, "sha256")) !== file.sha256)
      throw new Error(`${file.path}: SHA-256 mismatch`);
  } else if (file.blobId) {
    if ((await digest(path, "sha1", `blob ${st.size}\0`)) !== file.blobId)
      throw new Error(`${file.path}: Git blob mismatch`);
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
    `${repo.repo}@${listing.sha.slice(0, 12)}: ${files.length} file(s), ${(bytes / 1e6).toFixed(1)} MB`,
  );
  for (const file of files) {
    const target = join(directory, file.path);
    try {
      await checkFile(directory, file);
      continue;
    } catch {}
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    opts.log?.(`  ${file.path} (${(file.size / 1e6).toFixed(1)} MB)`);
    const source = `${opts.endpoint}/${prefix}${repo.repo}/resolve/${listing.sha}/${encode(file.path)}`;
    // A complete stale file cannot be resumed: start over when its size already matches.
    const resume = existsSync(target) && statSync(target).size < file.size;
    await curl([...(resume ? ["--continue-at", "-"] : []), "--output", target, source], opts.token);
    try {
      await checkFile(directory, file);
    } catch (e) {
      rmSync(target, { force: true });
      throw e;
    }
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
  for (const file of files) await checkFile(directory, file);
  return listing.sha;
}
