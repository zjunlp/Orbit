import { readFileSync } from "node:fs";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import {
  type AgentDefinitionInput,
  type AgentInfo,
  AgentName,
  type AgentRef,
  AgentVersionInstall,
  isTerminal,
} from "../contracts/index.ts";
import type { Print } from "./auth.ts";
import { compactTable as table } from "./format.ts";
import { followRun } from "./logs.ts";
import { agentSelector, checkInput, resolveCliPath } from "./options.ts";

/** Parent process names, nearest first (Linux /proc). */
function ancestors(max = 12): string[] {
  const names: string[] = [];
  let pid = process.ppid;
  for (let i = 0; i < max && pid > 1; i++) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const open = stat.indexOf("(");
      const close = stat.lastIndexOf(")");
      names.push(stat.slice(open + 1, close));
      pid = Number(stat.slice(close + 2).split(" ")[1]);
    } catch {
      break;
    }
  }
  return names;
}

/**
 * Identify the coding agent that invoked the CLI, so runs link to its session transcript.
 * `ORBIT_AGENT=<harness>[:<sessionId>]` overrides detection. When agents are nested (Claude Code
 * starting Codex or vice versa) the child inherits the parent's variables, so the nearest agent
 * process among the ancestors decides; environment variables are the fallback.
 */
export function detectAgent(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  parents: string[] = ancestors(),
): AgentRef | undefined {
  if (env.ORBIT_AGENT) {
    const i = env.ORBIT_AGENT.indexOf(":");
    const h = i < 0 ? env.ORBIT_AGENT : env.ORBIT_AGENT.slice(0, i);
    const sessionId = i < 0 ? "" : env.ORBIT_AGENT.slice(i + 1);
    const harness = h === "claude-code" || h === "codex" ? h : "other";
    return { harness, sessionId: sessionId || undefined, cwd };
  }
  const claude = env.CLAUDECODE === "1" || !!env.CLAUDE_CODE_SESSION_ID;
  const codexId = env.CODEX_THREAD_ID || env.CODEX_SESSION_ID;
  const nearest = parents.find((n) => n === "claude" || n.startsWith("codex"));
  const harness = nearest
    ? nearest === "claude"
      ? "claude-code"
      : "codex"
    : claude
      ? "claude-code"
      : codexId
        ? "codex"
        : undefined;
  if (harness === "claude-code") {
    return { harness, sessionId: env.CLAUDE_CODE_SESSION_ID || undefined, cwd };
  }
  if (harness === "codex") return { harness, sessionId: codexId || undefined, cwd };
  return undefined;
}

function formatAgents(agents: AgentInfo[]): string {
  return table([
    ["NAME", "ORIGIN", "CAPABILITIES", "ON THIS NODE", "DESCRIPTION"],
    ...agents.map((a) => [
      a.definition.name,
      a.definition.origin,
      [
        a.definition.capabilities.oneShot ? "one-shot" : "",
        a.definition.capabilities.multiTurn ? "multi-turn" : "",
        a.definition.capabilities.gui ? "gui" : "",
        // Declared but not written into the Agent's config: a benchmark requiring MCP refuses it.
        a.definition.capabilities.mcp
          ? a.definition.command.mcp.kind === "none"
            ? "mcp(not wired)"
            : "mcp"
          : "",
      ]
        .filter(Boolean)
        .join(" "),
      a.available ? (a.version ?? "ready") : "missing",
      a.definition.description ?? "",
    ]),
  ]);
}

/**
 * `orbit agent` — the Agent definitions Orbit can drive. Built-ins ship with the package; a user
 * definition is a JSON file shaped like `contracts.AgentDefinitionInput`, so adding a CLI needs no
 * code change.
 */
export function registerAgent(program: Command, client: () => Promise<OrbitClient>, print: Print) {
  const agent = program
    .command("agent")
    .description("Agents Orbit can run (codex, claude-code, pi, opencode, … and your own)");

  agent
    .command("ls")
    .description("list definitions and whether this node can run them")
    .option("--json", "print JSON")
    .action(async (o: { json?: boolean }) => {
      const agents = await (await client()).agentList();
      print(o.json, agents, () => formatAgents(agents));
    });

  agent
    .command("show <name>")
    .description("print one definition")
    .option("--json", "print JSON")
    .action(async (name: string, o: { json?: boolean }) => {
      const a = await (await client()).agentGet(name);
      print(o.json, a, () => {
        const note =
          a.definition.capabilities.mcp && a.definition.command.mcp.kind === "none"
            ? "\nMCP declared, not wired"
            : "";
        return JSON.stringify(a.definition, null, 2) + note;
      });
    });

  agent
    .command("add <file>")
    .description(
      "register a JSON definition (built-ins cannot be replaced, ATIF uses a single Agent-relative file)",
    )
    .option("--json", "print JSON")
    .action(async (file: string, o: { json?: boolean }) => {
      const input = JSON.parse(
        readFileSync(resolveCliPath(file, "input"), "utf8"),
      ) as AgentDefinitionInput;
      const d = await (await client()).agentPut(input);
      print(o.json, d, () => `saved ${d.name}`);
    });

  agent
    .command("rm <name>")
    .description("delete a user definition")
    .action(async (name: string) => {
      await (await client()).agentRemove(name);
      console.log(`removed ${name}`);
    });

  agent
    .command("versions <name>")
    .description("installed releases, the default CLI and how to pin a release")
    .option("--upstream", "also list recent releases from the package registry")
    .option("--json", "print JSON")
    .action(async (name: string, o: { upstream?: boolean; json?: boolean }) => {
      const v = await (await client()).agentVersions(name, Boolean(o.upstream));
      print(o.json, v, () =>
        [
          `${v.agent}${v.package ? ` (${v.package})` : ""} · pinning: ${v.pinning}`,
          ...(v.current !== null ? [`default CLI: ${v.current}`] : []),
          ...(v.installed.length
            ? [
                "installed:",
                ...v.installed.map((i) => `  ${i.version.padEnd(14)} ${i.cliVersion}  ${i.path}`),
              ]
            : v.pinning === "host"
              ? ["installed: none"]
              : []),
          ...(v.upstream ? [`upstream: ${v.upstream.join(", ")}`] : []),
          ...(v.upstreamError ? [`upstream: ${v.upstreamError}`] : []),
          v.hint,
        ].join("\n"),
      );
    });

  agent
    .command("install <agent@version>")
    .description("install a CLI release on the daemon's machine (codex, claude-code)")
    .option("--registry <url>", "npm registry or mirror, e.g. https://registry.npmmirror.com")
    .option("--proxy <url>", "HTTP proxy for this install only")
    .option("-d, --detach", "return after starting the install Run")
    .option("--json", "print JSON")
    .action(
      async (
        ref: string,
        o: { registry?: string; proxy?: string; detach?: boolean; json?: boolean },
      ) => {
        const { name, version } = agentSelector(ref);
        if (!version)
          throw new Error(`give a release: orbit agent install ${name || "codex"}@1.2.3`);
        const input = { version, registry: o.registry, proxy: o.proxy };
        checkInput(AgentName, name, "agent install");
        checkInput(AgentVersionInstall, input, "agent install");
        const c = await client();
        const run = await c.agentInstall(name, input);
        const accepted = () =>
          `${run.id}: installing ${name} ${version}\nFollow: orbit logs ${run.id} -f`;
        if (o.detach || o.json) {
          print(o.json, run, accepted);
          return;
        }
        if (process.stderr.isTTY) console.error(accepted());
        const done = await followRun(c, run.id, "wait", async (id) => {
          const status = await c.get(id);
          return isTerminal(status.state) && status.cleanup !== "pending" ? status : null;
        });
        if (done.state !== "succeeded") {
          process.exitCode = 1;
          console.error(`install ${done.state}${done.reason ? `: ${done.reason}` : ""}`);
          return;
        }
        console.log(`Pin it per method: --method NAME=${name}@${version},auth=PROFILE`);
      },
    );

  agent
    .command("uninstall <agent@version>")
    .description("remove an installed release without a confirmation prompt")
    .action(async (ref: string) => {
      const { name, version } = agentSelector(ref);
      if (!version) throw new Error(`give a release: orbit agent uninstall ${name}@1.2.3`);
      await (await client()).agentUninstall(name, version);
      console.log(`removed ${name} ${version}`);
    });

  agent
    .command("check <name>")
    .description("show whether this node can run the Agent, and its version")
    .option("--json", "print JSON")
    .action(async (name: string, o: { json?: boolean }) => {
      const a = await (await client()).agentGet(name);
      print(o.json, a, () =>
        [
          `${a.definition.name}: ${a.available ? "ready" : "missing"}`,
          a.detail,
          a.version ? `version ${a.version}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
      if (!a.available) process.exitCode = 1;
    });
}
