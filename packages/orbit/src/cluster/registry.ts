// Only the daemon writes the host list. Old URL registrations are kept inert until re-added.
import { z } from "zod";
import { SshHost } from "../contracts/index.ts";
import { nowIso } from "../lib/ids.ts";
import { PrivateRegistry, readRegistry, writePrivateJson } from "../lib/private-json.ts";

const storedNode = z.object({
  name: z.string().min(1),
  host: SshHost.optional(),
  machine: z.string().optional(),
  observeOnly: z.boolean().optional(),
  addedAt: z.string(),
});
export type NodeEntry = z.infer<typeof storedNode>;

export class NodeRegistry extends PrivateRegistry {
  list(): NodeEntry[] {
    return readRegistry(this.file, "nodes", storedNode.parse);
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
