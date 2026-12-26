import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { StorageUnavailable, UserError } from "./errors.ts";
import { newId } from "./ids.ts";
import { directoryIdentity, pinDirectory } from "./safe-fs.ts";

export class IdCollision extends UserError {}

/** Track only newly created directories and retain their identities until rollback finishes. */
export function stagedDirectories(scope: DisposableStack) {
  const handles = scope.use(new DisposableStack());
  let committed = false;
  return {
    reserve(root: string) {
      const reserved = directoryIdentity(root);
      if (!reserved) throw new StorageUnavailable(`${root}: staging directory disappeared`);
      scope.defer(() => {
        if (!committed && directoryIdentity(root) === reserved)
          rmSync(root, { recursive: true, force: true });
      });
      if (pinDirectory(handles, root)?.identity !== reserved)
        throw new StorageUnavailable(`${root}: staging directory changed`);
      return reserved;
    },
    keep() {
      committed = true;
    },
    get committed() {
      return committed;
    },
  };
}

/** Exclusively reserve staging. Register keep with afterCommit so listener errors cannot erase accepted data. */
export async function createWithId<T>(
  parent: string,
  create: (id: string, keep: () => void, identity: string) => T | Promise<T>,
  fixedId?: string,
): Promise<T> {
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
    using scope = new DisposableStack();
    const staging = stagedDirectories(scope);
    const reserved = staging.reserve(root);
    try {
      return await create(id, staging.keep, reserved);
    } catch (error) {
      if (staging.committed || fixedId || !(error instanceof IdCollision)) throw error;
    }
  }
  throw new IdCollision("could not allocate an unused ID");
}
