import { randomBytes } from "node:crypto";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { AuthStore } from "../auth/index.ts";
import type { BenchmarkRegistry } from "../bench/library/registry.ts";
import type { BenchService } from "../bench/service.ts";
import type { ClusterService } from "../cluster/service.ts";
import type { OrbitPaths } from "../config/paths.ts";
import {
  API_PREFIX,
  CHECK_AGENT_VERSION,
  CHECK_BENCHMARK_CONTENT,
  CHECK_EXPECTED_IDENTITIES,
  CHECK_SCHEDULING_STRUCTURE,
  type Health,
  type LoginCode,
} from "../contracts/index.ts";
import type { FeishuBots } from "../feishu/index.ts";
import type { AgentRegistry } from "../harness/registry.ts";
import { httpErrorReporter } from "../lib/errors.ts";
import { sameSecret, tokenMatches } from "../lib/tokens.ts";
import { VERSION } from "../lib/version.ts";
import type { Notifier, NotifyStore } from "../notify/index.ts";
import type { RunService } from "../runs/service.ts";
import type { Store } from "../store/index.ts";
import type { DatasetRegistry } from "../workspace/datasets.ts";
import type { AgentVersionService } from "./agent-versions.ts";
import { errorResponse } from "./http.ts";
import { registerBenchRoutes } from "./routes/bench.ts";
import { registerClusterRoutes } from "./routes/cluster.ts";
import { registerEvidenceRoutes } from "./routes/evidence.ts";
import { registerFoldersRoutes } from "./routes/folders.ts";
import { registerRunsRoutes } from "./routes/runs.ts";
import { registerSettingsRoutes } from "./routes/settings.ts";

export interface AppDeps {
  token: string;
  startedAt: string;
  runs: RunService;
  auth: AuthStore;
  agents: AgentRegistry;
  agentVersions: AgentVersionService;
  notifyStore: NotifyStore;
  notifier: Notifier;
  feishu: FeishuBots;
  bench: BenchService;
  benchmarks: BenchmarkRegistry;
  cluster: ClusterService;
  datasets: DatasetRegistry;
  store: Store;
  paths: OrbitPaths;
  /** Built Web UI directory, or null when not built. */
  webDir: string | null;
}

const COOKIE = "orbit_token";

export function createApp(deps: AppDeps, worker?: Hono): Hono {
  const app = new Hono();
  const api = new Hono();
  const loginCodes = new Map<string, number>();
  api.use("*", async (c, next) => {
    if (tokenMatches(c.req.header("authorization"), deps.token)) return next();
    if (!sameSecret(getCookie(c, COOKIE), deps.token))
      return c.json({ error: "unauthorized" }, 401);
    // The cookie also rides on requests from other localhost ports (SameSite ignores ports):
    // changes must come from the Web UI's own origin.
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && !sameOrigin(c))
      return c.json({ error: "cross-origin request refused" }, 403);
    await next();
  });

  api.get("/health", (c) =>
    c.json<Health>({
      ok: true,
      version: VERSION,
      pid: process.pid,
      startedAt: deps.startedAt,
      checks: [
        CHECK_EXPECTED_IDENTITIES,
        CHECK_BENCHMARK_CONTENT,
        CHECK_AGENT_VERSION,
        CHECK_SCHEDULING_STRUCTURE,
      ],
    }),
  );
  api.post("/login-code", (c) => {
    if (!tokenMatches(c.req.header("authorization"), deps.token))
      return c.json({ error: "bearer token required" }, 401);
    const now = Date.now();
    for (const [code, expires] of loginCodes) if (expires <= now) loginCodes.delete(code);
    const code = randomBytes(24).toString("hex");
    const expires = now + 30_000;
    loginCodes.set(code, expires);
    c.header("cache-control", "no-store");
    return c.json<LoginCode>({ code, expiresAt: new Date(expires).toISOString() });
  });
  registerRunsRoutes(api, deps);
  registerEvidenceRoutes(api, deps);
  registerFoldersRoutes(api, deps);
  registerClusterRoutes(api, deps);
  registerSettingsRoutes(api, deps);
  registerBenchRoutes(api, deps);
  api.all("*", (c) => c.json({ error: "not found" }, 404));

  app.route(API_PREFIX, api);
  if (worker) {
    app.route("/", worker);
    app.all("/cluster/v1/*", (c) => c.json({ error: "not found" }, 404));
  }

  app.get("/login", (c) => {
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    const code = c.req.query("code");
    const expires = code ? loginCodes.get(code) : undefined;
    if (code) loginCodes.delete(code);
    const valid = code
      ? expires !== undefined && expires > Date.now()
      : sameSecret(c.req.query("token"), deps.token);
    if (!valid) return c.text("invalid or expired login; run `orbit web`", 401);
    setCookie(c, COOKIE, deps.token, { httpOnly: true, sameSite: "Strict", path: "/" });
    // Only same-origin paths, so the login link cannot redirect elsewhere.
    const next = c.req.query("next") ?? "/";
    const origin = new URL(c.req.url).origin;
    const to = URL.canParse(next, origin) ? new URL(next, origin) : null;
    return c.redirect(
      to?.origin === origin && !to.pathname.startsWith("//") && !next.includes("\\")
        ? to.pathname + to.search + to.hash
        : "/",
    );
  });
  if (deps.webDir) {
    const root = deps.webDir;
    app.get(
      "/assets/*",
      async (c, next) => {
        await next();
        // Vite changes the URL whenever the content of a chunk, font or icon changes.
        if (
          (c.res.status === 200 || c.res.status === 206) &&
          /^\/assets\/[\w.-]+-[\w-]{8}\.(?:css|js|png|woff2)$/.test(c.req.path)
        ) {
          c.res.headers.set("cache-control", "private, max-age=31536000, immutable");
        }
      },
      serveStatic({ root }),
      (c) => c.notFound(),
    );
    const index = serveStatic({ root, path: "index.html" });
    app.get("*", (c, next) => {
      // Package upgrades replace the hashed assets referenced by this entry.
      c.header("cache-control", "no-cache");
      return index(c, next);
    });
  }
  app.get("*", (c) => {
    if (c.req.path.startsWith("/assets/")) return c.notFound();
    c.header("cache-control", "no-store");
    return c.text(
      "Orbit Web UI is not built or is incomplete. Reinstall Orbit or run `pnpm build` in the source checkout, then restart the daemon.",
      503,
    );
  });

  const report = httpErrorReporter("orbit HTTP");
  app.onError((err, c) => errorResponse(c, err, report));
  return app;
}

/** A request from the Web UI itself (browsers send these headers on every POST/PUT/DELETE). */
function sameOrigin(c: Context): boolean {
  const site = c.req.header("sec-fetch-site");
  if (site) return site === "same-origin" || site === "none";
  const origin = c.req.header("origin");
  return !origin || origin === new URL(c.req.url).origin;
}
