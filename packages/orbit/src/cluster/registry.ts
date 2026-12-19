// Only the daemon writes the host list. Old URL registrations are kept inert until re-added.
import { existsSync, readFileSync } from "node:fs";
import { nowIso } from "../lib/ids.ts";
import { writePrivateJson } from "../lib/private-json.ts";

export interface NodeEntry {
  name: string;
  host?: string;
  machine?: string;
  observeOnly?: boolean;
  addedAt: string;
}

function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

export class NodeRegistry {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  list(): NodeEntry[] {
    return readJson<{ nodes?: NodeEntry[] }>(this.file, {}).nodes ?? [];
  }

  get(name: string): NodeEntry | null {
    return this.list().find((n) => n.name === name) ?? null;
  }

  put(entry: Omit<NodeEntry, "addedAt">): NodeEntry {
    const all = this.list();
    const old = all.find((n) => n.name === entry.name);
    const e: NodeEntry = { ...entry, addedAt: old?.addedAt ?? nowIso() };
    const nodes = [...all.filter((n) => n.name !== e.name), e].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    writePrivateJson(this.file, { version: 1, nodes });
    return e;
  }

  remove(name: string): boolean {
    const all = this.list();
    const rest = all.filter((n) => n.name !== name);
    if (rest.length === all.length) return false;
    writePrivateJson(this.file, { version: 1, nodes: rest });
    return true;
  }
}
