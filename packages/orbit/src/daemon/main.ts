import type { OrbitPaths } from "../config/paths.ts";
import { DaemonStartupError, isStorageFailure } from "../lib/errors.ts";
import { VERSION } from "../lib/version.ts";
import { startDaemon } from "./server.ts";

function startupHint(error: unknown, paths: OrbitPaths): string | undefined {
  if (error instanceof DaemonStartupError) return error.message;
  if (isStorageFailure(error))
    return `Orbit could not use local storage. Check free space, write access and other database clients. See ${paths.daemonLog}`;
  if ((error as NodeJS.ErrnoException | null)?.code === "ERR_SQLITE_ERROR")
    return `Orbit could not open or upgrade ${paths.db}. Preserve the database, its SQLite sidecars and backups together. See ${paths.daemonLog}`;
}

export async function runDaemon(paths: OrbitPaths, port?: number): Promise<void> {
  const expectedHome = process.env.ORBIT_AUTOSTART_HOME_ID;
  delete process.env.ORBIT_AUTOSTART_HOME_ID;
  const onMigration = () => {
    if (expectedHome && process.connected) process.send?.({ migrating: true }, () => {});
  };
  const d = await startDaemon(paths, { port, expectedHome, onMigration }).catch(
    async (error: unknown) => {
      const hint = startupHint(error, paths);
      if (DaemonStartupError.isHint(hint) && process.connected && process.send) {
        // The CLI exits immediately on failure. Flush only this startup hint before rethrowing.
        await new Promise<void>((done) => process.send?.({ startupError: hint }, () => done()));
      }
      throw error;
    },
  );
  console.log(`orbit daemon ${VERSION} listening on ${d.url} (pid ${process.pid})`);
  const shutdown = () =>
    void d.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error("orbit: daemon shutdown failed", error);
        process.exit(1);
      },
    );
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
