import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  type AgentDefinition,
  type AgentDefinitionInput,
  type AgentInfo,
  RESERVED_METHOD_AGENTS,
  AgentDefinition as schema,
} from "../contracts/index.ts";
import { exec, which } from "../lib/exec.ts";
import { writePrivateJson } from "../lib/private-json.ts";
import { BUILTIN_SEEDS, definitionProblem, renderTemplate } from "./definitions.ts";
import {
  HOST_PACKAGES,
  installedVersions,
  MANIFEST,
  pinInstallScript,
  pinningOf,
  releaseOf,
  versionDir,
} from "./versions.ts";

export class AgentError extends Error {}

const builtinNames = new Set(BUILTIN_SEEDS.map((seed) => seed.name));

/** Where an Agent CLI lives on the daemon's machine, and how it reaches a container. */
export interface HostCli {
  name: string;
  /** Host path mounted read-only (a binary or a directory). */
  source: string;
  /** The executable on the host (for `--version`). */
  hostBin: string;
  /** Container path of the mount. */
  target: string;
  /** Directories inside the container to put on PATH. */
  pathDirs: string[];
  /** Also mount the daemon's Node runtime and put it on PATH. */
  node?: string;
  version: string;
}

/** The real file of `cmd` on PATH (links resolved), or null. */
function locate(cmd: string, env: NodeJS.ProcessEnv): string | null {
  const found = which(cmd, env);
  return found && realpathSync(found);
}

type CliLocation = Omit<HostCli, "version">;

/** Inspect a bounded file header; automatic discovery must never execute a shell wrapper. */
function executableKind(file: string): "native" | "script" | "other" | null {
  let fd: number | undefined;
  try {
    accessSync(file, constants.X_OK);
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return null;
    const header = Buffer.alloc(4);
    readSync(fd, header, 0, header.length, 0);
    if (header.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return "native";
    return header.subarray(0, 2).toString() === "#!" ? "script" : "other";
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function codexVendor(root: string): CliLocation | null {
  try {
    const file = join(root, "codex-package.json");
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    const meta = JSON.parse(readFileSync(file, "utf8")) as {
      entrypoint?: unknown;
      pathDir?: unknown;
    };
    const entry = meta.entrypoint ?? "bin/codex";
    if (
      typeof entry !== "string" ||
      isAbsolute(entry) ||
      !within(root, join(root, entry)) ||
      (meta.pathDir !== undefined &&
        (typeof meta.pathDir !== "string" ||
          isAbsolute(meta.pathDir) ||
          !within(root, join(root, meta.pathDir))))
    )
      return null;
    const source = realpathSync(root);
    const hostBin = realpathSync(join(root, entry));
    if (!within(source, hostBin) || executableKind(hostBin) !== "native") return null;
    return {
      name: "codex",
      source,
      hostBin,
      target: "/opt/orbit/codex",
      pathDirs: [
        join("/opt/orbit/codex", dirname(entry)),
        ...(typeof meta.pathDir === "string" ? [join("/opt/orbit/codex", meta.pathDir)] : []),
      ],
    };
  } catch {
    return null;
  }
}

/** Find a usable npm vendor layout, including optional platform packages nested under node_modules. */
function findCodexVendor(root: string, depth = 6): CliLocation | null {
  const vendor = codexVendor(root);
  if (vendor) return vendor;
  if (depth === 0) return null;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return null;
  }
  for (const name of entries) {
    const path = join(root, name);
    try {
      if (!statSync(path).isDirectory()) continue;
    } catch {
      continue;
    }
    const hit = findCodexVendor(path, depth - 1);
    if (hit) return hit;
  }
  return null;
}

/** The daemon's Node executable, for CLIs that are Node scripts and for images without Node. */
export function hostNode(env: NodeJS.ProcessEnv = process.env): string | null {
  return realpathSync(process.execPath) ?? (locate("node", env) as string | null);
}

function discoverCodex(env: NodeJS.ProcessEnv): { cli: CliLocation | null; detail: string | null } {
  const override = env.ORBIT_CODEX_DIR;
  const starts =
    override !== undefined
      ? [override]
      : [
          ...new Set(
            (env.PATH ?? "")
              .split(delimiter)
              .filter(Boolean)
              .map((dir) => join(dir, "codex")),
          ),
        ];
  let wrapper: string | null = null;
  for (const start of starts) {
    try {
      const resolved = realpathSync(start);
      const stat = statSync(resolved);
      const kind = stat.isFile() ? executableKind(resolved) : null;
      if (kind === "native" || (override !== undefined && kind && !resolved.endsWith(".js"))) {
        return {
          cli: {
            name: "codex",
            source: resolved,
            hostBin: resolved,
            target: "/opt/orbit/codex/bin/codex",
            pathDirs: ["/opt/orbit/codex/bin"],
          },
          detail:
            kind === "script"
              ? "explicit script override; its interpreter and dependencies must exist in the task image"
              : null,
        };
      }
      if (stat.isDirectory() || (kind === "script" && resolved.endsWith(".js"))) {
        const pkg = stat.isDirectory() ? resolved : dirname(dirname(resolved));
        const vendor = findCodexVendor(pkg);
        if (vendor) return { cli: vendor, detail: null };
      }
      if (kind === "script") wrapper ??= resolved;
    } catch {
      // Broken links, unavailable directories and malformed installs are diagnostic failures.
    }
  }
  const remedy =
    "Set ORBIT_CODEX_DIR to an executable Linux Codex binary or its npm vendor directory.";
  return {
    cli: null,
    detail:
      override !== undefined
        ? `ORBIT_CODEX_DIR is not a usable executable or Codex vendor directory: ${override}. ${remedy}`
        : wrapper
          ? `Codex script wrapper found at ${wrapper}; no standalone Linux Codex binary was found on PATH. ${remedy}`
          : `Codex executable not found on the daemon's PATH. ${remedy}`,
  };
}

/** Automatic PATH discovery skips wrappers; an explicit file override remains caller-controlled. */
export function locateCodex(env: NodeJS.ProcessEnv = process.env): CliLocation | null {
  return discoverCodex(env).cli;
}

/** Locate the native Claude Code binary (needs glibc in the image). `ORBIT_CLAUDE_BIN` overrides. */
export function locateClaude(
  env: NodeJS.ProcessEnv = process.env,
): Omit<HostCli, "version"> | null {
  const bin = env.ORBIT_CLAUDE_BIN ?? locate("claude", env);
  if (!bin || !existsSync(bin) || bin.endsWith(".js") || bin.endsWith(".cjs")) return null;
  return {
    name: "claude-code",
    source: bin,
    hostBin: bin,
    target: "/opt/orbit/claude/claude",
    pathDirs: ["/opt/orbit/claude"],
  };
}

/**
 * A `host` install: what to mount. A binary that is a Node script needs the daemon's Node, so the
 * mount carries both the script and the runtime.
 */
export function locateHost(
  def: AgentDefinition,
  env: NodeJS.ProcessEnv = process.env,
): Omit<HostCli, "version"> | null {
  if (def.install.kind !== "host") return null;
  if (def.name === "codex") return locateCodex(env);
  if (def.name === "claude-code") return locateClaude(env);
  const install = def.install;
  const bin = (install.pathEnv ? env[install.pathEnv] : undefined) ?? locate(install.binary, env);
  if (!bin || !existsSync(bin)) return null;
  const node = install.withNode ? hostNode(env) : null;
  return {
    name: def.name,
    source: bin,
    hostBin: bin,
    target: join(
      install.mount,
      isAbsolute(install.binary) ? basename(install.binary) : install.binary,
    ),
    pathDirs: install.pathDirs ?? [install.mount],
    ...(node ? { node } : {}),
  };
}

/** A release installed by `orbit agent install` (npm layout below `<dir>/node_modules`). */
export function locateManaged(name: string, dir: string): CliLocation | null {
  if (!existsSync(join(dir, MANIFEST))) return null;
  const modules = join(dir, "node_modules");
  if (name === "codex") return discoverCodex({ ORBIT_CODEX_DIR: modules }).cli;
  if (name === "claude-code") {
    const scope = join(modules, "@anthropic-ai");
    const candidates = [
      ...(existsSync(scope) ? readdirSync(scope) : [])
        .filter((p) => p.startsWith("claude-code-"))
        .map((p) => join(scope, p, "claude")),
      join(scope, "claude-code", "bin", "claude.exe"),
    ];
    const bin = candidates.find(
      (c) => existsSync(c) && executableKind(realpathSync(c)) === "native",
    );
    return bin ? locateClaude({ ORBIT_CLAUDE_BIN: realpathSync(bin) }) : null;
  }
  return null;
}

/** Built-ins carry their own origin/verified flags; the seeds are the same data without them. */
function builtins(): AgentDefinition[] {
  return BUILTIN_SEEDS.map(
    (a) =>
      schema.parse({
        ...a,
        origin: "builtin",
        verified: a.name === "codex" || a.name === "claude-code",
      }) as AgentDefinition,
  );
}

interface AgentsFile {
  version: 1;
  agents: AgentDefinitionInput[];
}

/**
 * Agent definitions known on this node: the built-ins plus user definitions stored in
 * `<home>/agents.json` (0600). User definitions may not shadow a built-in name.
 */
export class AgentRegistry {
  private readonly file: string;
  private readonly env: NodeJS.ProcessEnv;
  /** `<data>/agent-versions`: releases installed by `orbit agent install`. */
  readonly versionsRoot: string | undefined;
  private cached: { mtimeMs: number; user: AgentDefinitionInput[] } | null = null;

  constructor(file: string, env: NodeJS.ProcessEnv = process.env, versionsRoot?: string) {
    this.file = file;
    this.env = env;
    this.versionsRoot = versionsRoot;
  }

  private user(): AgentDefinitionInput[] {
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(this.file).mtimeMs;
    } catch {
      return [];
    }
    if (this.cached?.mtimeMs === mtimeMs) return this.cached.user;
    let agents: AgentDefinitionInput[] = [];
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as AgentsFile;
      agents = (raw.agents ?? []).map(
        (a) =>
          schema
            .omit({ origin: true, verified: true, version: true })
            .strip()
            .parse(a) as AgentDefinitionInput,
      );
    } catch {
      agents = [];
    }
    this.cached = { mtimeMs, user: agents };
    return agents;
  }

  private writeUser(agents: AgentDefinitionInput[]): void {
    writePrivateJson(this.file, { version: 1, agents } satisfies AgentsFile);
    this.cached = null;
  }

  list(): AgentDefinition[] {
    const user = this.user()
      .filter((a) => !builtinNames.has(a.name))
      .map((a) => schema.parse({ ...a, origin: "user", verified: false }) as AgentDefinition);
    return [...builtins(), ...user].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The definition, pinned to a CLI release when `version` is given: installer Agents install that
   * release in the run; host Agents use its installed copy (`host()` decides availability).
   */
  get(name: string, version?: string): AgentDefinition | null {
    const def = this.list().find((a) => a.name === name) ?? null;
    if (!def || !version) return def;
    const pinning = pinningOf(def);
    if (pinning === "none")
      throw new AgentError(
        `${name} cannot be pinned to a version: ${def.install.kind === "image" ? "the task image provides it" : "Orbit does not know how to install a specific release"}. Define a separate Agent with a pinned installer instead.`,
      );
    if (def.install.kind === "install")
      return {
        ...def,
        version,
        install: {
          ...def.install,
          script: pinInstallScript(def.install.script, version) as string,
        },
      };
    return { ...def, version };
  }

  /** Built-ins cannot be replaced; a user definition with the same name is rejected. */
  put(input: AgentDefinitionInput): AgentDefinition {
    const parsed = schema
      .omit({ origin: true, verified: true, version: true })
      .parse(input) as AgentDefinitionInput;
    if (builtinNames.has(parsed.name))
      throw new AgentError(`${parsed.name} is built in and cannot be replaced`);
    if ((RESERVED_METHOD_AGENTS as readonly string[]).includes(parsed.name))
      throw new AgentError(`${parsed.name} is a reserved method kind, not an Agent name`);
    const problem = definitionProblem(parsed);
    if (problem) throw new AgentError(problem);
    const home = parsed.auth?.home;
    if (
      home !== undefined &&
      (!/^\/orbit\/agent\/[^/]/.test(home) || home.split("/").includes(".."))
    )
      throw new AgentError(`${parsed.name}: auth.home must be a directory below /orbit/agent`);
    const agents = [...this.user().filter((a) => a.name !== parsed.name), parsed].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    this.writeUser(agents);
    this.cache.delete(parsed.name);
    return this.get(parsed.name) as AgentDefinition;
  }

  remove(name: string): boolean {
    if (builtinNames.has(name)) throw new AgentError(`${name} is built in and cannot be removed`);
    const before = this.user();
    const after = before.filter((a) => a.name !== name);
    if (after.length === before.length) return false;
    this.writeUser(after);
    this.cache.delete(name);
    return true;
  }

  /** Cache one probe per Agent and only reuse it for the same installation. */
  host(def: AgentDefinition): Promise<HostCli | null> {
    if (def.install.kind !== "host") return Promise.resolve(null);
    const key = def.version ? `${def.name}@${def.version}` : def.name;
    const install = JSON.stringify(def.install);
    const cached = this.cache.get(key);
    if (cached?.install === install) return cached.probe;
    const p: Promise<HostCli | null> = (async () => {
      const probe = async (loc: CliLocation) => {
        const r = await exec(loc.hostBin, ["--version"]);
        return {
          ok: r.code === 0,
          cli: {
            ...loc,
            version: r.code === 0 ? (r.stdout.trim().split("\n")[0] ?? "unknown") : "unknown",
          },
          code: r.code,
        };
      };
      if (def.version) {
        // An installed release first; the default CLI only when it already is that release.
        const managed = this.versionsRoot
          ? locateManaged(def.name, versionDir(this.versionsRoot, def.name, def.version))
          : null;
        const fallback = managed ? null : await this.host({ ...def, version: undefined });
        const found = managed ? (await probe(managed)).cli : fallback;
        if (found && releaseOf(found.version) === def.version) {
          this.hostDetails.delete(key);
          return found;
        }
        this.hostDetails.set(
          key,
          `${def.name} ${def.version} is not installed on this node${fallback ? ` (default CLI: ${fallback.version})` : ""}; run: orbit agent install ${def.name}@${def.version}`,
        );
        return null;
      }
      const codex = def.name === "codex" ? discoverCodex(this.env) : null;
      const loc = codex ? codex.cli : locateHost(def, this.env);
      if (codex?.detail) this.hostDetails.set(key, codex.detail);
      else this.hostDetails.delete(key);
      if (!loc) return null;
      const r = await probe(loc);
      if (def.name === "codex" && !r.ok) {
        this.hostDetails.set(
          key,
          `Codex executable ${loc.hostBin} failed --version (exit ${r.code}); check its platform and dependencies, or set ORBIT_CODEX_DIR to a working native binary.`,
        );
        return null;
      }
      return r.cli;
    })();
    this.cache.set(key, { install, probe: p });
    void p.then((v) => {
      if (!v && this.cache.get(key)?.probe === p) this.cache.delete(key);
    });
    return p;
  }

  /** Forget cached probes of `name` after its installed releases changed. */
  forget(name: string): void {
    for (const key of [...this.cache.keys()])
      if (key === name || key.startsWith(`${name}@`)) this.cache.delete(key);
  }

  /** Installed releases and the default CLI of one Agent. */
  async versions(def: AgentDefinition) {
    const pinning = pinningOf(def);
    const current = def.install.kind === "host" ? ((await this.host(def))?.version ?? null) : null;
    return {
      agent: def.name,
      pinning,
      ...(HOST_PACKAGES[def.name] ? { package: HOST_PACKAGES[def.name] } : {}),
      current,
      installed: installedVersions(this.versionsRoot, def.name),
    };
  }

  /** Whether this node could run the Agent: a host CLI is present, or it installs inside the run. */
  async info(def: AgentDefinition): Promise<AgentInfo> {
    if (def.install.kind === "host") {
      const cli = await this.host(def);
      const key = def.version ? `${def.name}@${def.version}` : def.name;
      return {
        definition: def,
        available: Boolean(cli),
        detail: cli
          ? `${cli.version} (${cli.hostBin})${this.hostDetails.has(key) ? `; ${this.hostDetails.get(key)}` : ""}`
          : (this.hostDetails.get(key) ??
            (def.install.pathEnv
              ? `not found on the daemon's PATH (set ${def.install.pathEnv})`
              : "not found on the daemon's PATH")),
        version: cli?.version ?? null,
      };
    }
    if (def.install.kind === "image") {
      return {
        definition: def,
        available: true,
        detail: "provided by the task image",
        version: null,
      };
    }
    return {
      definition: def,
      available: true,
      detail: `installed in the run with: ${def.install.script.slice(0, 80)}`,
      version: def.version ?? null,
    };
  }

  private cache = new Map<string, { install: string; probe: Promise<HostCli | null> }>();
  private hostDetails = new Map<string, string>();
}

/**
 * Built-ins only, for callers without a daemon home (tests, one-off CLI paths). The daemon passes
 * its own registry so user definitions are visible.
 */
export function builtinRegistry(): AgentRegistry {
  return new AgentRegistry("/nonexistent/orbit-agents.json");
}

/** argv for one instruction (`run`) or its continuation (`resume`), with optional flags dropped. */
export function renderCommand(
  def: AgentDefinition,
  phase: "run" | "resume",
  vars: {
    instruction: string;
    model?: string;
    effort?: string;
    session?: string;
    home: string;
    mcp?: boolean;
  },
): string[] {
  const tokens = phase === "resume" ? def.command.resume : def.command.run;
  if (!tokens) throw new AgentError(`${def.name} cannot continue a session`);
  const mcp = def.command.mcp;
  const configured =
    vars.mcp && mcp.kind === "claude-json"
      ? tokens.flatMap((t) =>
          // Claude's variadic config option otherwise consumes the following instruction.
          t.includes("{instruction}") ? [`${mcp.flag}=${vars.home}/orbit-mcp.json`, t] : [t],
        )
      : tokens;
  const argv = renderTemplate(configured, {
    instruction: vars.instruction,
    model: vars.model,
    effort: vars.effort,
    session: vars.session,
    home: vars.home,
  });
  if (argv.some((a) => a.includes("{instruction}") || a.includes("{model}")))
    throw new AgentError(`${def.name}: unrendered placeholder in ${phase} command`);
  return argv;
}
