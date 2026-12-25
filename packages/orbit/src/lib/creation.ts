import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { UserError } from "./errors.ts";
import { newId } from "./ids.ts";
import { ensurePrivateDir } from "./safe-fs.ts";

export class IdCollision extends UserError {}

/** Exclusively reserve staging. Register keep with afterCommit so listener errors cannot erase accepted data. */
export async function createWithId<T>(
  parent: string,
  create: (id: string, keep: () => void) => T | Promise<T>,
  fixedId?: string,
): Promise<T> {
  ensurePrivateDir(parent);
  for (let attempt = 0; attempt < 8; attempt++) {
    const id = fixedId ?? newId();
    const root = join(parent, id);
    try {
      mkdirSync(root, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (fixedId) throw new IdCollision(`already exists: ${id}`);
      continue;
    }
    let committed = false;
    try {
      return await create(id, () => {
        committed = true;
      });
    } catch (error) {
      if (committed || fixedId || !(error instanceof IdCollision)) throw error;
    } finally {
      if (!committed) rmSync(root, { recursive: true, force: true });
    }
  }
  throw new IdCollision("could not allocate an unused ID");
}
