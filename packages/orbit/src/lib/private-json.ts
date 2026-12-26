import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { UserError } from "./errors.ts";
import {
  directoryIdentity,
  InvalidUtf8Error,
  readPrivateRecord,
  writePrivateFile,
} from "./safe-fs.ts";

/** Safe for local diagnostics. Parser errors can contain snippets of private values. */
export class RegistryError extends UserError {
  readonly file: string;

  constructor(file: string, detail: string) {
    super(`${file}: ${detail}`);
    this.file = file;
  }
}

function unreadable(file: string, error: unknown): RegistryError {
  if (error instanceof InvalidUtf8Error)
    return new RegistryError(
      file,
      "cannot read registry. Repair or restore the file as valid UTF-8",
    );
  const code = (error as NodeJS.ErrnoException).code;
  return new RegistryError(
    file,
    `cannot read registry. Check ownership, permissions and file type${code ? ` (${code})` : ""}`,
  );
}

/** Allow atomic file replacements, but keep a live registry in the directory it opened. */
export abstract class PrivateRegistry {
  private readonly location: string;
  private readonly directory: string | undefined;

  constructor(file: string) {
    this.location = file;
    this.directory = this.parentIdentity();
  }

  private parentIdentity() {
    try {
      return directoryIdentity(dirname(this.location), true);
    } catch (error) {
      throw unreadable(this.location, error);
    }
  }

  protected get file(): string {
    if (this.directory && this.parentIdentity() !== this.directory)
      throw new RegistryError(
        this.location,
        "state directory changed. Restore the original ORBIT_HOME and retry",
      );
    return this.location;
  }
}

/** Version the file itself, even when a replacement preserves the original timestamp. */
export function registryVersion(file: string): string | undefined {
  try {
    const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return (
      st && [st.dev, st.ino, st.uid, st.mode, st.nlink, st.mtimeNs, st.ctimeNs, st.size].join(":")
    );
  } catch (error) {
    throw unreadable(file, error);
  }
}

/** Only a missing registry is empty. Never include parser excerpts from private files in errors. */
export function readRegistry<T>(
  file: string,
  key: string,
  parse: (entry: unknown) => T,
  cache?: { text?: string; rows: T[] },
): T[] {
  let text: string;
  try {
    text = readPrivateRecord(file, "registry");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw unreadable(file, error);
  }
  try {
    if (cache?.text === text) return cache.rows;
    const data = JSON.parse(text) as Record<string, unknown> | null;
    if (data?.version !== undefined && data.version !== 1)
      throw new RegistryError(
        file,
        `unsupported ${key} registry version. Check the Orbit version before editing this file`,
      );
    const rows = data?.[key];
    if (Array.isArray(rows)) {
      const entries = rows.map((row: unknown) => parse(row));
      if (cache) {
        cache.text = text;
        cache.rows = entries;
      }
      return entries;
    }
  } catch (error) {
    if (error instanceof RegistryError) throw error;
  }
  throw new RegistryError(file, `invalid ${key} registry. Repair or restore the file and retry`);
}

export function writePrivateJson(
  file: string,
  value: unknown,
  indent = 2,
  beforeRename?: () => void,
): void {
  writePrivateFile(file, `${JSON.stringify(value, null, indent)}\n`, beforeRename);
}
