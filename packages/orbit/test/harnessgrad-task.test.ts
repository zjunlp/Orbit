import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { readHarnessgradTask, taskArguments } from "../src/cli/harnessgrad-task.ts";
import { HarnessgradTaskRequest } from "../src/contracts/index.ts";

const request = {
  schema: "orbit.harnessgrad-task/1",
  harness: "/candidate",
  task: { task_id: "task one", goal: "spaces 中文 $HOME", extra_native_field: [1, 2] },
  context: { experiment: "study", round: 2 },
  options: { run_id: "native-study", _private_paths: ["/private/verifier"] },
};

it("retains native task data and declared options through chunked UTF-8 stdin", async () => {
  const bytes = Buffer.from(JSON.stringify(request));
  const parsed = await readHarnessgradTask(
    "-",
    Readable.from([bytes.subarray(0, 100), bytes.subarray(100)]),
  );
  expect(parsed).toEqual(request);
  const encoded = taskArguments(parsed);
  expect(JSON.parse(Buffer.from(encoded.chunks.join(""), "base64").toString("utf8"))).toEqual(
    request,
  );
  expect(encoded.sha256).toMatch(/^[a-f0-9]{64}$/);
});

it("rejects unsupported native options and refuses disabling the sandbox", () => {
  for (const options of [
    { sandbox: false },
    { visual_trial: {} },
    { task_budget_context: {} },
    { typo: 1 },
  ])
    expect(() => HarnessgradTaskRequest.parse({ ...request, options })).toThrow();
  for (const harness of ["relative", "/a\0b"])
    expect(() => HarnessgradTaskRequest.parse({ ...request, harness })).toThrow();
  expect(() =>
    HarnessgradTaskRequest.parse({ ...request, context: { experiment: "study", round: -1 } }),
  ).toThrow();
});

it("caps task requests and splits large argv so native exec does not hit the per-argument limit", async () => {
  const large = HarnessgradTaskRequest.parse({
    ...request,
    task: { task_id: "large", goal: "中文".repeat(30000) },
  });
  const encoded = taskArguments(large);
  expect(encoded.chunks.length).toBeGreaterThan(1);
  expect(encoded.chunks.every((chunk) => Buffer.byteLength(chunk) <= 60000)).toBe(true);
  expect(JSON.parse(Buffer.from(encoded.chunks.join(""), "base64").toString("utf8"))).toEqual(
    large,
  );
  await expect(
    readHarnessgradTask("-", Readable.from([Buffer.alloc(512 * 1024 + 1)])),
  ).rejects.toThrow(/512 KiB/);
  await expect(readHarnessgradTask("-", Readable.from([Buffer.from([0xff])]))).rejects.toThrow();
});
