// Docker CLI results are an explicit test double; no container is created.

import { afterEach, expect, it, vi } from "vitest";
import {
  type ContainerSpec,
  commitCheckpoint,
  createVolume,
  INSPECT_ATTEMPTS,
  imageExists,
  imageId,
  inspectContainer,
  removeCheckpoint,
  removeContainer,
  removeNetwork,
  removeVolume,
  snapshotImages,
  startContainer,
} from "../src/executor/docker.ts";
import { exec } from "../src/lib/exec.ts";

vi.mock("../src/lib/exec.ts", () => ({ exec: vi.fn() }));
afterEach(() => vi.mocked(exec).mockReset());

const timedOut = { code: 124, stdout: "", stderr: "docker timed out after 60 s" };
const running = JSON.stringify([
  {
    Id: "c1",
    State: { Running: true, ExitCode: 0, OOMKilled: false, Pid: 7 },
    HostConfig: { DeviceRequests: null },
  },
]);

it("retries a timed-out inspect before reporting a Docker failure", async () => {
  vi.mocked(exec)
    .mockResolvedValueOnce(timedOut)
    .mockResolvedValueOnce(timedOut)
    .mockResolvedValueOnce({ code: 0, stdout: running, stderr: "" });
  await expect(inspectContainer("c1")).resolves.toMatchObject({ id: "c1", running: true, pid: 7 });

  vi.mocked(exec).mockReset().mockResolvedValue(timedOut);
  await expect(inspectContainer("c1")).rejects.toThrow("docker inspect failed: docker timed out");
  expect(exec).toHaveBeenCalledTimes(INSPECT_ATTEMPTS);
});

it("does not retry other inspect failures", async () => {
  vi.mocked(exec).mockResolvedValue({ code: 1, stdout: "", stderr: "Error: No such object: c1" });
  await expect(inspectContainer("c1")).resolves.toBeNull();
  vi.mocked(exec).mockResolvedValue({ code: 1, stdout: "", stderr: "permission denied" });
  await expect(inspectContainer("c1")).rejects.toThrow("docker inspect failed: permission denied");
  expect(exec).toHaveBeenCalledTimes(2);
});

const digest = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
const output = (stdout: string) => ({ code: 0, stdout, stderr: "" });

const tag = "orbit-checkpoint/fixture:saved";
const missing = { code: 1, stdout: "", stderr: `Error: No such image: ${tag}` };

const spec: ContainerSpec = {
  name: "orbit-test",
  image: "fixture",
  command: ["true"],
  gpuIds: [],
  gpuMode: "gpus",
  cpus: 1,
  memGB: 1,
  mounts: [],
  env: {},
  workdir: null,
  network: "none",
  user: null,
  labels: { "orbit.run": "test", "orbit.home": "home", "orbit.attempt": "41" },
};
const container = "a".repeat(64);

it("verifies every volume ownership label before allowing a mount", async () => {
  const labels = { "orbit.home": "own", "orbit.parent": "job", "orbit.attempt": "3" };
  for (const response of [
    output("null"),
    output("malformed"),
    timedOut,
    output(JSON.stringify({ ...labels, "orbit.home": "other" })),
    output(JSON.stringify({ ...labels, "orbit.parent": "previous" })),
    output(JSON.stringify({ ...labels, "orbit.attempt": "2" })),
  ]) {
    vi.mocked(exec).mockResolvedValueOnce(output("volume")).mockResolvedValueOnce(response);
    expect(await createVolume("volume", labels)).toMatch(/ownership/);
  }
  vi.mocked(exec)
    .mockResolvedValueOnce(output("volume"))
    .mockResolvedValueOnce(output(JSON.stringify({ ...labels, extra: "ok" })));
  expect(await createVolume("volume", labels)).toBeNull();
  expect(vi.mocked(exec).mock.calls.at(-1)?.[1]).toEqual([
    "volume",
    "inspect",
    "--format",
    "{{json .Labels}}",
    "volume",
  ]);
});

it("asks Docker to remove anonymous volumes with an owned container", async () => {
  vi.mocked(exec).mockResolvedValueOnce(output(container));
  await expect(removeContainer(container)).resolves.toBe(true);
  expect(vi.mocked(exec).mock.calls[0]?.[1]).toEqual(["rm", "-f", "--volumes", container]);
});

it.each([
  ["network", removeNetwork, "network orbit-test not found"],
  ["volume", removeVolume, "get orbit-test: no such volume"],
] as const)(
  "only accepts a missing %s response for the requested resource",
  async (kind, remove, detail) => {
    const absent = { code: 1, stdout: "", stderr: `Error response from daemon: ${detail}` };
    vi.mocked(exec)
      .mockResolvedValueOnce(absent)
      .mockResolvedValueOnce({ ...absent, stderr: `Error: No such ${kind}: orbit-test` })
      .mockResolvedValueOnce({ ...absent, code: 124 })
      .mockResolvedValueOnce({ ...absent, stderr: absent.stderr.replace("orbit-test", "other") })
      .mockResolvedValueOnce({ ...absent, stderr: "Error response from daemon: plugin not found" });
    expect(await remove("orbit-test")).toBe(true);
    expect(await remove("orbit-test")).toBe(true);
    expect(await remove("orbit-test")).toBe(false);
    expect(await remove("orbit-test")).toBe(false);
    expect(await remove("orbit-test")).toBe(false);
  },
);

it("records the immutable container ID before starting it and refuses ambiguous replies", async () => {
  const save = vi.fn((id: string) => {
    expect(id).toBe(container);
    expect(exec).toHaveBeenCalledTimes(1);
  });
  vi.mocked(exec)
    .mockResolvedValueOnce(output(`${container}\n`))
    .mockResolvedValueOnce(output(container));
  await expect(startContainer(spec, save)).resolves.toBe(container);
  expect(save).toHaveBeenCalledOnce();
  const args = vi.mocked(exec).mock.calls.map(([, args]) => args);
  expect(args[0]?.[0]).toBe("create");
  expect(args[0]).toContain("--pull=never");
  expect(args[0]).not.toContain("-d");
  expect(args[1]).toEqual(["start", container]);
  for (const response of [
    output(""),
    output("orbit-test"),
    output(`${container}\n${container}`),
    timedOut,
  ]) {
    vi.mocked(exec).mockClear().mockResolvedValueOnce(response);
    await expect(startContainer(spec, save)).rejects.toThrow(/docker create/i);
    expect(exec).toHaveBeenCalledOnce();
  }
  expect(save).toHaveBeenCalledOnce();
});

it("does not start a command if the creation callback cannot persist its ID", async () => {
  vi.mocked(exec).mockResolvedValueOnce(output(container));
  await expect(
    startContainer(spec, () => {
      throw new Error("disk full");
    }),
  ).rejects.toThrow("disk full");
  expect(exec).toHaveBeenCalledOnce();
});

it("reads Docker lifecycle and ownership without retaining unrelated labels", async () => {
  const record = JSON.parse(running)[0];
  record.Config = { Labels: { ...spec.labels, unrelated: "private value" } };
  record.State = { ...record.State, Status: "created", Running: false, Pid: 0 };
  vi.mocked(exec)
    .mockResolvedValueOnce(output(JSON.stringify([record])))
    .mockResolvedValueOnce(output("[]"));
  const status = await inspectContainer(spec.name);
  expect(status).toMatchObject({
    status: "created",
    running: false,
    owner: { home: "home", run: "test", attempt: "41" },
  });
  expect(JSON.stringify(status)).not.toContain("private value");
  await expect(inspectContainer(spec.name)).rejects.toThrow(/invalid/i);
});

it("distinguishes a confirmed missing Docker image from an unavailable or malformed response", async () => {
  vi.mocked(exec)
    .mockResolvedValueOnce(output(digest(4)))
    .mockResolvedValueOnce(missing)
    .mockResolvedValueOnce({
      ...missing,
      stderr: `Error response from daemon: No such image: ${tag}`,
    })
    .mockResolvedValueOnce(timedOut)
    .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "cannot connect to private-endpoint" })
    .mockResolvedValueOnce(output(""))
    .mockResolvedValueOnce(output("unexpected"));
  await expect(imageId(tag)).resolves.toBe(digest(4));
  await expect(imageExists(tag)).resolves.toBe(false);
  await expect(imageId(tag)).resolves.toBeNull();
  await expect(imageId(tag)).rejects.toThrow(/timed out/i);
  await expect(imageExists(tag)).rejects.toThrow(/^cannot inspect Docker image \(exit 1\)/);
  await expect(imageId(tag)).rejects.toThrow(/invalid image ID/);
  await expect(imageId(tag)).rejects.toThrow(/invalid image ID/);
});

it("does not replace an existing checkpoint tag or infer absence from an inspect failure", async () => {
  for (const result of [output(digest(2)), timedOut, output("")]) {
    vi.mocked(exec).mockReset().mockResolvedValue(result);
    await expect(commitCheckpoint("container", tag, [], {})).rejects.toThrow(/checkpoint/);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(vi.mocked(exec).mock.calls[0]?.[1]).toEqual([
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      tag,
    ]);
  }
});

it("only removes the recorded checkpoint image when the tag still matches", async () => {
  vi.mocked(exec)
    .mockResolvedValueOnce(output(digest(2)))
    .mockResolvedValueOnce(timedOut)
    .mockResolvedValueOnce(missing)
    .mockResolvedValueOnce(output(digest(1)))
    .mockResolvedValueOnce(output("deleted"));
  await expect(removeCheckpoint(tag, digest(1))).resolves.toBe(false);
  await expect(removeCheckpoint(tag, digest(1))).resolves.toBe(false);
  await expect(removeCheckpoint(tag, digest(1))).resolves.toBe(true);
  await expect(removeCheckpoint(tag, digest(1))).resolves.toBe(true);
  const commands = vi.mocked(exec).mock.calls.map(([, args]) => args);
  expect(commands.filter((args) => args[1] === "rm")).toEqual([["image", "rm", digest(1)]]);
});

it("scans parent-labelled images once, reads only parent IDs and skips unrelated Runs", async () => {
  const ids = Array.from({ length: 65 }, (_, n) => digest(n));
  const rows = ids.map((id, n) => `${id} ${JSON.stringify(n % 2 ? "unrelated" : "first")}`);
  vi.mocked(exec)
    .mockResolvedValueOnce(output([...ids, digest(0)].join("\n")))
    .mockResolvedValueOnce(output(rows.slice(0, 64).reverse().join("\n")))
    .mockResolvedValueOnce(output(`${rows[64]}\n`));
  const groups = await snapshotImages(["first", "second"], "fixture");
  expect(groups?.size).toBe(2);
  expect(groups?.get("first")?.sort()).toEqual(ids.filter((_, n) => !(n % 2)));
  expect(groups?.get("second")).toEqual([]);
  const calls = vi.mocked(exec).mock.calls.map(([, args]) => args);
  const format = [
    "image",
    "inspect",
    "--format",
    '{{.Id}} {{json (index .Config.Labels "orbit.parent")}}',
  ];
  expect(calls).toEqual([
    [
      "image",
      "ls",
      "--all",
      "-q",
      "--no-trunc",
      "--filter",
      "label=orbit.parent",
      "--filter",
      "label=orbit.home=fixture",
    ],
    [...format, ...ids.slice(0, 64)],
    [...format, digest(64)],
  ]);
});

it("distinguishes an empty image list from a failed or malformed list", async () => {
  vi.mocked(exec)
    .mockResolvedValueOnce(output(""))
    .mockResolvedValueOnce(timedOut)
    .mockResolvedValueOnce(output("--unexpected\n"))
    .mockResolvedValueOnce(output("sha256:1234\n"));
  await expect(snapshotImages(["a", "b"], "fixture")).resolves.toEqual(
    new Map([
      ["a", []],
      ["b", []],
    ]),
  );
  await expect(snapshotImages(["a", "b"], "fixture")).resolves.toBeNull();
  await expect(snapshotImages(["a", "b"], "fixture")).resolves.toBeNull();
  await expect(snapshotImages(["a"], "fixture")).resolves.toBeNull();
  expect(vi.mocked(exec).mock.calls.at(-1)?.[1]).toEqual([
    "image",
    "ls",
    "--all",
    "-q",
    "--no-trunc",
    "--filter",
    "label=orbit.parent=a",
    "--filter",
    "label=orbit.home=fixture",
  ]);
  expect(exec).toHaveBeenCalledTimes(4);
});

it.each([
  timedOut,
  output(""),
  output(`${digest(0)} "a"`),
  output(`${digest(0)} "a"\n${digest(0)} "a"`),
  output(`${digest(0)} "a"\n${digest(2)} "b"`),
  output(`${digest(0)} "a"\n${digest(1)} null`),
  output(`${digest(0)} "a"\n${digest(1)} "b`),
])("rejects incomplete or untrusted snapshot metadata (%#)", async (result) => {
  vi.mocked(exec)
    .mockResolvedValueOnce(output(`${digest(0)}\n${digest(1)}\n`))
    .mockResolvedValueOnce(result);
  await expect(snapshotImages(["a", "b"], "fixture")).resolves.toBeNull();
});
