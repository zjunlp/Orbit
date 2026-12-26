import assert from "node:assert/strict";
import { access, constants, mkdir, mkdtemp, mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { chromium } from "playwright-core";
import { createServer } from "vite";

/** The caller owns cleanup even if server startup, Chromium or a test assertion fails. */
export async function browserFixture(resources: AsyncDisposableStack, name: string, slowMo = 0) {
  let local: string | undefined;
  const localUrl = async () => {
    if (local) return local;
    const cache = resources.use(await mkdtempDisposable(join(tmpdir(), "orbit-browser-vite-")));
    const server = await createServer({
      // Synthetic API routes must never fall through to the development daemon proxy.
      configFile: false,
      envDir: false,
      root: fileURLToPath(new URL("../../", import.meta.url)),
      cacheDir: cache.path,
      plugins: [react()],
      // Prebundle the CommonJS entries before listen resolves. A background scan can
      // recreate a removed cache after a failed Chromium launch.
      optimizeDeps: { noDiscovery: true, include: ["react-dom/client", "anser"] },
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
    });
    resources.defer(() => server.close());
    await server.listen();
    const address = server.httpServer?.address();
    assert(address && typeof address === "object");
    local = `http://127.0.0.1:${address.port}`;
    return local;
  };
  const base = process.env.ORBIT_WEB_URL?.replace(/\/+$/, "") || (await localUrl());
  // Playwright allocates a temporary profile before checking a custom executable.
  const executablePath = process.env.ORBIT_CHROMIUM_PATH || undefined;
  if (executablePath) await access(executablePath, constants.X_OK);
  const browser = resources.use(
    await chromium.launch({
      executablePath,
      args: ["--no-sandbox"],
      slowMo,
    }),
  );
  const output = process.env.ORBIT_BROWSER_OUTPUT
    ? resolve(process.env.ORBIT_BROWSER_OUTPUT)
    : await mkdtemp(join(tmpdir(), `orbit-${name}-browser-`));
  if (process.env.ORBIT_BROWSER_OUTPUT) await mkdir(output, { recursive: true });
  console.log(`Browser output: ${output}`);
  return { base, browser, output, localUrl };
}
