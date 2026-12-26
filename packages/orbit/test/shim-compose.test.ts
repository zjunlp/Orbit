import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  type ComposeCall,
  type ComposeLease,
  ComposeRefusal,
  composeCall,
  composeOverride,
  createsResources,
  implicitFiles,
  withFiles,
} from "../src/executor/process/compose.ts";

// Shape of `docker compose config --format json` (Compose v5) for a GPU main, a memory-limited
// sidecar and a `gpus: all` service.
const model = {
  name: "probe",
  networks: { default: { name: "probe_default", ipam: {} }, outside: { external: true } },
  volumes: { data: { name: "probe_data" } },
  services: {
    db: { image: "redis", mem_limit: "1073741824", networks: { default: null } },
    main: {
      image: "alpine",
      deploy: {
        resources: {
          limits: { cpus: 2, memory: "4294967296" },
          reservations: { devices: [{ capabilities: ["gpu"], driver: "nvidia", count: 1 }] },
        },
      },
    },
  },
};

const lease: ComposeLease = {
  runId: "r1",
  homeLabel: "h",
  gpuIds: ["GPU-a", "GPU-b"],
  gpuMode: "gpus",
  cpus: 4,
  memGB: 6,
};

const parsed = (text: string) => parseYaml(text, { customTags: [override, reset] });
// Compose's merge tags; YAML here only needs to read them back.
const override = { tag: "!override", collection: "seq" as const, resolve: (v: unknown) => v };
const reset = { tag: "!reset", collection: "seq" as const, resolve: (v: unknown) => v };

describe("compose calls in process runs", () => {
  it("finds files, project and subcommand after compose options", () => {
    const args = [
      "--context",
      "x",
      "compose",
      "-p",
      "t1",
      "-f",
      "a.yaml",
      "--file=b.yaml",
      "up",
      "-d",
    ];
    const c = composeCall(args, 2);
    expect(c).toMatchObject({
      files: ["a.yaml", "b.yaml"],
      project: "t1",
      subcommand: "up",
      sub: 8,
    });
    expect(c && createsResources(c)).toBe(true);
    expect(withFiles(args, c as ComposeCall, ["o.yaml"]).slice(7, 11)).toEqual([
      "--file=b.yaml",
      "-f",
      "o.yaml",
      "up",
    ]);
    for (const sub of ["exec", "down", "cp", "ps", "build"]) {
      const other = composeCall(["compose", "-p", "t1", sub], 0);
      expect(other && createsResources(other)).toBe(false);
    }
    expect(composeCall(["run", "img"], 0)).toBeNull();
  });

  it("names the files compose would pick when the call names none", () => {
    const c = composeCall(["compose", "up"], 0) as ComposeCall;
    const have =
      (...names: string[]) =>
      (p: string) =>
        names.some((n) => p.endsWith(`/${n}`));
    expect(
      implicitFiles(c, {}, "/w", have("docker-compose.yml", "docker-compose.override.yml")),
    ).toEqual(["/w/docker-compose.yml", "/w/docker-compose.override.yml"]);
    expect(implicitFiles(c, { COMPOSE_FILE: "a.yaml:/b.yaml" }, "/w", () => false)).toEqual([
      "/w/a.yaml",
      "/b.yaml",
    ]);
    expect(implicitFiles(c, {}, "/w", () => false)).toBeNull();
  });
});

describe("compose override", () => {
  it("labels every service, owned network and volume and binds GPUs to the lease", () => {
    const o = composeOverride(model, lease);
    const y = parsed(o.text);
    for (const svc of ["db", "main"])
      expect(y.services[svc].labels).toEqual({
        "orbit.parent": "r1",
        "orbit.home": "h",
        "orbit.run": "",
      });
    expect(y.networks).toEqual({
      default: { labels: { "orbit.parent": "r1", "orbit.home": "h" } },
    });
    expect(y.volumes.data.labels["orbit.parent"]).toBe("r1");
    expect(y.services.main.deploy.resources.reservations.devices).toEqual([
      { driver: "nvidia", device_ids: ["GPU-a"], capabilities: ["gpu"] },
    ]);
    expect(y.services.db.environment).toEqual({ NVIDIA_VISIBLE_DEVICES: "void" });
    expect(o.services).toEqual([
      { name: "db", cpus: null, memGB: 1, gpus: 0 },
      { name: "main", cpus: 2, memGB: 4, gpus: 1, gpuIds: ["GPU-a"] },
    ]);
  });

  it("uses CDI device names and expands `gpus: all` to the whole lease", () => {
    const all = {
      services: {
        main: { image: "alpine", gpus: [{ count: -1 }], mem_limit: "1073741824", cpus: 1 },
      },
    };
    const y = parsed(composeOverride(all, { ...lease, gpuMode: "cdi" }).text);
    expect(y.services.main.devices).toEqual(["nvidia.com/gpu=GPU-a", "nvidia.com/gpu=GPU-b"]);
    expect(y.services.main.gpus).toEqual([]);
  });

  it("refuses GPUs outside the lease and limits that do not fit", () => {
    expect(() => composeOverride(model, { ...lease, gpuIds: [] })).toThrow(ComposeRefusal);
    const many = structuredClone(model);
    const [gpu] = many.services.main.deploy.resources.reservations.devices;
    if (gpu) gpu.count = 3;
    expect(() => composeOverride(many, lease)).toThrow(/requests 3 GPU/);
    // main 2 CPUs + db unlimited (1) = 3 CPUs; 4 GB + 1 GB = 5 GB.
    expect(() => composeOverride(model, { ...lease, cpus: 2.5 })).toThrow(/declares 3 CPUs/);
    expect(() => composeOverride(model, { ...lease, memGB: 4.5 })).toThrow(/5 GB/);
    expect(() => composeOverride(model, { ...lease, cpus: 3, memGB: 5 })).not.toThrow();
  });

  it("refuses GPU access that bypasses the reservation bound to the lease", () => {
    const with_ = (svc: Record<string, unknown>) => ({
      services: { side: { image: "alpine", mem_limit: "1073741824", cpus: 1, ...svc } },
    });
    for (const [svc, why] of [
      [{ privileged: true }, /privileged/],
      [
        { devices: [{ source: "/dev/nvidia1", target: "/dev/nvidia1", permissions: "rwm" }] },
        /\/dev\/nvidia1/,
      ],
      [{ devices: ["nvidia.com/gpu=all"] }, /nvidia\.com\/gpu=all/],
      [{ runtime: "nvidia", environment: { NVIDIA_VISIBLE_DEVICES: "all" } }, /NVIDIA runtime/],
      [{ environment: { NVIDIA_VISIBLE_DEVICES: "0" } }, /NVIDIA runtime/],
    ] as const)
      expect(() => composeOverride(with_(svc), lease)).toThrow(why);
    expect(() =>
      composeOverride(with_({ devices: [{ source: "/dev/fuse", target: "/dev/fuse" }] }), lease),
    ).not.toThrow();
  });

  it("binds only the cards it is given (those not held by the run's other environments)", () => {
    const o = composeOverride(model, { ...lease, gpuIds: ["GPU-b"] });
    expect(parsed(o.text).services.main.deploy.resources.reservations.devices).toEqual([
      { driver: "nvidia", device_ids: ["GPU-b"], capabilities: ["gpu"] },
    ]);
    expect(o.services.find((x) => x.name === "main")?.gpuIds).toEqual(["GPU-b"]);
  });
});

describe("concurrent compose creations of one run", () => {
  // An explicit docker CLI double: like compose, it shows no containers until `up` has finished
  // creating them (here: three seconds), which is the window two creations used to share.
  it("plan one at a time and never bind the same card twice", async () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-shim-concurrent-"));
    try {
      const docker = join(root, "docker");
      const gpuModel = JSON.stringify({
        services: {
          main: {
            image: "alpine",
            deploy: {
              resources: { reservations: { devices: [{ capabilities: ["gpu"], count: 1 }] } },
            },
          },
        },
      });
      writeFileSync(
        docker,
        `#!/bin/sh\ncase "$*" in\n  *" config --format json"*) echo '${gpuModel}' ;;\n  ps*) ;;\n  *) sleep 3 ;;\nesac\n`,
        { mode: 0o755 },
      );
      const compose = join(root, "compose");
      const config = join(root, "shim.json");
      writeFileSync(
        config,
        JSON.stringify({
          realDocker: docker,
          dockerConfig: root,
          runId: "r1",
          homeLabel: "h",
          gpuIds: ["GPU-a", "GPU-b"],
          gpuMode: "gpus",
          hostNetwork: false,
          auth: null,
          compose: { dir: compose, cpus: 4, memGB: 4, sequential: false },
        }),
      );
      const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
      const up = (project: string) =>
        new Promise<number | null>((resolve) =>
          spawn(
            process.execPath,
            [bin, "__docker-shim", config, "compose", "-f", "c.yaml", "-p", project, "up", "-d"],
            { stdio: "ignore", cwd: root },
          ).on("exit", resolve),
        );
      expect(await Promise.all([up("agent"), up("verifier")])).toEqual([0, 0]);
      const cards = (project: string) =>
        parsed(readFileSync(join(compose, `${project}.override.yaml`), "utf8")).services.main.deploy
          .resources.reservations.devices[0].device_ids;
      expect([...cards("agent"), ...cards("verifier")].sort()).toEqual(["GPU-a", "GPU-b"]);
      // A third environment while both still exist has no free card.
      writeFileSync(
        docker,
        `#!/bin/sh\ncase "$*" in\n  *" config --format json"*) echo '${gpuModel}' ;;\n  ps*) printf 'agent\\nverifier\\n' ;;\n  *) ;;\nesac\n`,
        { mode: 0o755 },
      );
      expect(await up("third")).toBe(125);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
