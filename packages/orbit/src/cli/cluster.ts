import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import { DatasetInput, type NodeStatus } from "../contracts/index.ts";
import type { Print } from "./auth.ts";
import { formatDatasets, registerDataCatalog } from "./datasets.ts";
import { checkInput, optionPath } from "./options.ts";

function formatNodes(nodes: NodeStatus[]): string {
  if (nodes.length === 0) return "no servers (orbit node add <ssh-host>)";
  return nodes
    .map((n) => {
      const i = n.info;
      const queue =
        i && n.mode !== "observe" ? `, ${i.leases.length} leases, ${i.queued} queued` : "";
      const gpus = i ? `${i.resources.gpus.length} GPU${queue}` : "";
      const state = !n.online
        ? "offline"
        : n.mode !== "observe"
          ? "online "
          : n.observeOnly === false
            ? "setup pending"
            : "observe";
      return `${n.name.padEnd(16)} ${state} ${n.url}  ${gpus}${n.error ? `  (${n.error})` : ""}`;
    })
    .join("\n");
}

export function registerCluster(
  program: Command,
  client: () => Promise<OrbitClient>,
  print: Print,
): void {
  const node = program.command("node").description("monitor and schedule on servers over SSH");
  node
    .command("ls")
    .description("list worker nodes with their state and resources")
    .option("--json", "print JSON")
    .action(async (o: { json?: boolean }) => {
      const nodes = await (await client()).nodes();
      print(o.json, nodes, () => formatNodes(nodes));
    });
  node
    .command("add")
    .description(
      "prepare an SSH worker for scheduling by default, or monitor it with --observe-only",
    )
    .argument("<host>", "host alias from the daemon user's SSH configuration")
    .option("--observe-only", "monitor without installing or starting a worker")
    .option("--json", "print JSON")
    .action(async (host: string, o: { observeOnly?: boolean; json?: boolean }) => {
      const n = await (await client()).nodeAdd(host, o.observeOnly);
      print(o.json, n, () => `added ${n.name}\n${formatNodes([n])}`);
    });
  node
    .command("rm")
    .description(
      "forget the worker without stopping remote runs. Unfinished runs here may be marked lost",
    )
    .argument("<name>")
    .action(async (name: string) => {
      await (await client()).nodeRemove(name);
      console.log(`removed ${name}`);
    });
  const data = program
    .command("data")
    .description(
      "named datasets and weights on this node: search and pull, or register existing paths",
    );
  registerDataCatalog(data, client, print);
  data
    .command("ls")
    .option("--json", "print JSON")
    .action(async (o: { json?: boolean }) => {
      const ds = await (await client()).datasets();
      print(o.json, ds, () => formatDatasets(ds));
    });
  data
    .command("add")
    .description(
      "register a name for a local path; register the same name on each node that has it",
    )
    .argument("<name>")
    .argument("<path>")
    .action(async (name: string, path: string) => {
      const input = { name, path: optionPath("data add", path) };
      checkInput(DatasetInput, input, "data add");
      const d = await (await client()).datasetPut(input);
      console.log(`${d.name} -> ${d.path}`);
    });
  data
    .command("rm")
    .argument("<name>")
    .action(async (name: string) => {
      await (await client()).datasetRemove(name);
      console.log(`removed ${name}`);
    });
}

/** `--dataset name[:target[:rw]]`; the default target is /data/<name>. */
export function parseDataset(v: string): { dataset: string; target: string; mode: "ro" | "rw" } {
  const [dataset, target, mode, ...rest] = v.split(":");
  if (!dataset || rest.length || (mode && mode !== "rw" && mode !== "ro"))
    throw new Error(`--dataset must be NAME[:DST[:rw]]: ${v}`);
  return { dataset, target: target || `/data/${dataset}`, mode: (mode as "ro" | "rw") ?? "ro" };
}
