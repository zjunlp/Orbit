// Named datasets and model weights on this node: a name shared across the cluster, mapped to a path
// local to each node. Placement only picks nodes that have every dataset a run mounts; Orbit never
// copies data between nodes.
import { existsSync, statSync } from "node:fs";
import {
  Dataset,
  DatasetInput,
  type DatasetInput as DatasetInputT,
  type DatasetSource,
} from "../contracts/index.ts";
import { nowIso } from "../lib/ids.ts";
import { PrivateRegistry, readRegistry, writePrivateJson } from "../lib/private-json.ts";

export class DatasetRegistry extends PrivateRegistry {
  private readonly mounts = { rows: [] as DatasetInputT[] };

  private read(): Dataset[] {
    return readRegistry(this.file, "datasets", Dataset.parse);
  }

  private write(all: Dataset[]): void {
    writePrivateJson(this.file, { version: 1, datasets: all });
  }

  list(): Dataset[] {
    return this.read();
  }

  get(name: string): Dataset | null {
    return this.read().find((d) => d.name === name) ?? null;
  }

  /** Resolve a mount without dropping registrations on temporarily unavailable disks. */
  path(name: string): string | null {
    const mounts = readRegistry(
      this.file,
      "datasets",
      (entry) => {
        const { name, path } = Dataset.parse(entry);
        return { name, path };
      },
      this.mounts,
    );
    const path = mounts.find((d) => d.name === name)?.path;
    return path && existsSync(path) ? path : null;
  }

  /** A manual registration; it drops any pulled provenance of the same name. */
  put(input: DatasetInputT): Dataset {
    return this.save(DatasetInput.parse(input));
  }

  /** A dataset `orbit pull` fetched, with its version and sources. */
  record(input: DatasetInputT, version: string, source: DatasetSource): Dataset {
    return this.save({ ...DatasetInput.parse(input), version, source });
  }

  private save(p: Omit<Dataset, "createdAt">): Dataset {
    if (!statSync(p.path, { throwIfNoEntry: false }))
      throw new Error(`dataset path not found: ${p.path}`);
    const all = this.read();
    const old = all.find((d) => d.name === p.name);
    const d: Dataset = Dataset.parse({ ...p, createdAt: old?.createdAt ?? nowIso() });
    this.write(
      [...all.filter((x) => x.name !== p.name), d].sort((x, y) => x.name.localeCompare(y.name)),
    );
    return d;
  }

  remove(name: string): boolean {
    const all = this.read();
    const rest = all.filter((d) => d.name !== name);
    if (rest.length === all.length) return false;
    this.write(rest);
    return true;
  }
}
