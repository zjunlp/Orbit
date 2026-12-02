// HTTP responses are explicit doubles; pinned upstream end-to-end checks are recorded separately.
import { afterEach, expect, it, vi } from "vitest";
import { harnessgradResult } from "../src/cli/harnessgrad-result.ts";
import { ApiError, OrbitClient } from "../src/client/index.ts";
import { Run } from "../src/contracts/index.ts";

afterEach(() => vi.restoreAllMocks());
const id = "fixture";
const path = "harnessgrad/runs/native name/curve.jsonl";
const mtime = "2026-12-02T00:00:00Z";
const receipt = { schema: "orbit.harnessgrad/1", orbit_run_id: id, curve: path };
const point = {
  round: 0,
  score: null,
  n_invalid: 1,
  measured_by_platform: true,
  native_detail: { reason: "unobserved" },
};

function fixture(state = "succeeded") {
  const client = new OrbitClient({ url: "http://127.0.0.1:7717", token: "fixture", pid: 1 });
  vi.spyOn(client, "get").mockResolvedValue(
    Run.parse({
      id,
      spec: { backend: "process", command: ["true"], tags: { integration: "harnessgrad" } },
      state,
      reason: null,
      exitCode: state === "succeeded" ? 0 : null,
      node: "fixture",
      image: null,
      containerId: null,
      lease: null,
      code: null,
      note: "",
      cleanup: state === "running" ? "pending" : "done",
      createdAt: "2026-12-02T00:00:00Z",
      startedAt: null,
      endedAt: null,
    }),
  );
  const files = new Map<string, string | Uint8Array>([
    ["harnessgrad/execution.json", JSON.stringify(receipt)],
    [path, `${JSON.stringify(point)}\n`],
  ]);
  const file = vi.spyOn(client, "file").mockImplementation(async (_, key) => {
    const content = files.get(key);
    if (content === undefined) throw new ApiError(404, "missing");
    return new Response(content);
  });
  return { client, files, file };
}

it("locates the native curve from its receipt and retains raw validity and score fields", async () => {
  const f = fixture();
  const listing = vi.spyOn(f.client, "artifacts");
  const result = await harnessgradResult(f.client, id);
  expect(result).toMatchObject({
    run: { id, state: "succeeded", cleanup: "done" },
    execution: receipt,
    curve: { path, available: true, partial: false, points: [point] },
  });
  expect(listing).not.toHaveBeenCalled();
});

it("reads earlier bridge runs that only had output root references", async () => {
  const f = fixture();
  f.files.set("harnessgrad/execution.json", JSON.stringify({ ...receipt, curve: undefined }));
  vi.spyOn(f.client, "artifacts").mockResolvedValue({
    files: [{ path, bytes: 100, mtime }],
    truncated: false,
  });
  expect((await harnessgradResult(f.client, id)).curve.points).toEqual([point]);
});

it("refuses ambiguous or truncated legacy curve discovery", async () => {
  const f = fixture();
  f.files.set("harnessgrad/execution.json", JSON.stringify({ ...receipt, curve: undefined }));
  const listing = vi.spyOn(f.client, "artifacts").mockResolvedValue({
    files: [
      { path, bytes: 100, mtime },
      { path: "harnessgrad/runs/another/curve.jsonl", bytes: 100, mtime },
    ],
    truncated: false,
  });
  await expect(harnessgradResult(f.client, id)).rejects.toThrow(/multiple native curves/);
  listing.mockResolvedValue({ files: [], truncated: true });
  await expect(harnessgradResult(f.client, id)).rejects.toThrow(/truncated/);
  listing.mockResolvedValue({ files: [{ path, bytes: 100, mtime }], truncated: true });
  await expect(harnessgradResult(f.client, id)).rejects.toThrow(/truncated/);
});

it("keeps absent results absent during startup or after a failed experiment", async () => {
  for (const state of ["queued", "failed"]) {
    const f = fixture(state);
    f.files.clear();
    expect(await harnessgradResult(f.client, id)).toMatchObject({
      run: { state },
      execution: null,
      curve: { available: false, points: [] },
    });
  }
});

it("ignores only an unfinished last line while running and refuses terminal corruption", async () => {
  const f = fixture("running");
  f.files.set(
    path,
    Buffer.concat([Buffer.from(`${JSON.stringify(point)}\n{"label":"`), Buffer.from([0xe4, 0xb8])]),
  );
  expect((await harnessgradResult(f.client, id)).curve).toMatchObject({
    partial: true,
    points: [point],
  });
  f.files.set(path, `${JSON.stringify(point)}\ninvalid\n`);
  await expect(harnessgradResult(f.client, id)).rejects.toThrow(/line 2/);
  const finished = fixture();
  finished.files.set(path, `${JSON.stringify(point)}\n{"round":`);
  await expect(harnessgradResult(finished.client, id)).rejects.toThrow(/line 2/);
});

it("does not hide transport failures or a receipt belonging to another Run", async () => {
  const f = fixture();
  f.file.mockRejectedValueOnce(new ApiError(503, "unavailable"));
  await expect(harnessgradResult(f.client, id)).rejects.toMatchObject({ status: 503 });
  f.files.set("harnessgrad/execution.json", JSON.stringify({ ...receipt, orbit_run_id: "other" }));
  await expect(harnessgradResult(f.client, id)).rejects.toThrow(/mismatched/);
  f.files.set("harnessgrad/execution.json", JSON.stringify({ ...receipt, curve: "../secret" }));
  await expect(harnessgradResult(f.client, id)).rejects.toThrow(/curve path/);
});

it("bounds result memory and points large-curve callers to streaming artifact retrieval", async () => {
  const f = fixture();
  f.files.set(path, new Uint8Array(16 * 1024 * 1024 + 1));
  await expect(harnessgradResult(f.client, id)).rejects.toThrow(/stream it with orbit artifact/);
});
