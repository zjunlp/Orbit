import { lstatSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { PreparationResource } from "../../contracts/index.ts";
import { stableDigest } from "../../lib/content-digest.ts";
import { StorageUnavailable, UserError } from "../../lib/errors.ts";

/** The worker receives these identities in the Run plan and returns the published directory's identity. */
export const DestinationGuard = z.object({ parent: z.string(), target: z.string().nullable() });
type DestinationGuard = z.infer<typeof DestinationGuard>;

function identity(path: string): string {
  const st = statSync(path, { bigint: true });
  if (!st.isDirectory()) throw new UserError(`${path} is not a download directory.`);
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

export function destinationGuard(directory: string): DestinationGuard {
  const parent = identity(dirname(directory));
  const target = lstatSync(directory, { throwIfNoEntry: false }) ? identity(directory) : null;
  return { parent, target };
}

export function checkDestination(
  directory: string,
  expected?: DestinationGuard,
  published = false,
): DestinationGuard | undefined {
  // Older plans predate the identity check.
  if (!expected) return;
  try {
    const current = destinationGuard(directory);
    if (
      current.parent === expected.parent &&
      (published ? lstatSync(directory).isDirectory() : current.target === expected.target)
    )
      return current;
  } catch {
    // Unavailable mounts and dangling aliases also prevent writing to the intended location.
  }
  throw new StorageUnavailable(
    `${directory}: download directory changed or is unavailable. Restore the original directory and retry.`,
  );
}

/** An unpinned file must never resume a different URL's prefix just because the names match. */
export function partialPath(resource: PreparationResource, path: string) {
  const source =
    resource.kind === "file" && !resource.sha256 ? `.${stableDigest(resource.url)}` : "";
  return `${path}${source}.partial`;
}
