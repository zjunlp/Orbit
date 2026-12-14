import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseCompose } from "../src/bench/adapters/harbor/compose.ts";

const dir = mkdtempSync(join(tmpdir(), "orbit-compose-gpu-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const reservation = (device: object = { driver: "nvidia", count: 1, capabilities: ["gpu"] }) => ({
  resources: { reservations: { devices: [device] } },
});
const parse = (service: object, extra: object = {}) => {
  const file = join(dir, "docker-compose.yaml");
  writeFileSync(
    file,
    JSON.stringify({
      services: {
        main: { depends_on: ["simulator"] },
        simulator: { image: "sim", ...service },
        ...extra,
      },
    }),
  );
  const problems: string[] = [];
  const plan = parseCompose(file, { CPUS: "3", CARDS: "2" }, problems);
  return { plan, problems };
};
describe("Compose preflight for a Harbor Trial", () => {
  it("accounts for shared GPUs once and interpolates resource requests", () => {
    const deploy = reservation({ driver: "nvidia", count: `\${CARDS}`, capabilities: ["gpu"] });
    const { plan, problems } = parse(
      { deploy, cpus: `\${CPUS:-1}`, mem_limit: `\${MEM:-512m}` },
      { main: { deploy } },
    );
    expect(problems).toEqual([]);
    expect(plan.mainGpus).toBe(2);
    expect(plan.services).toEqual([{ name: "simulator", cpus: 3, memGB: 0.5 }]);
  });
  it("rejects sidecar GPU requirements outside main's lease", () => {
    expect(parse({ deploy: reservation() }).problems.join(" ")).toContain("own GPU role");
    const deploy = reservation({ driver: "nvidia", count: 2, capabilities: ["gpu"] });
    expect(parse({ deploy }, { main: { deploy: reservation() } }).problems.join(" ")).toContain(
      "own GPU role",
    );
  });
  it("checks host namespaces on main and on sidecars", () => {
    const { problems } = parse({ cgroup: "host" }, { main: { pid: "host" } });
    expect(problems).toHaveLength(2);
    for (const issue of problems) expect(issue).toContain("hostNamespaces=allow");
  });
  it("leaves custom sidecar commands and mounts untouched", () => {
    expect(parse({ build: "./game", command: ["custom"] }).plan.services[0]?.build).toBeUndefined();
    expect(parse({ build: ".", volumes: ["./game:/app"] }).plan.services[0]?.build).toBeUndefined();
  });
});
