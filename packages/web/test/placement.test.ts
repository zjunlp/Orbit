import type { PlacementPreview } from "@zjunlp/orbit/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/lib/api.ts";
import { cardPreviewReader } from "../src/pages/Placement.tsx";

vi.mock("../src/lib/runs-store.ts", () => ({}));
afterEach(() => vi.restoreAllMocks());

function reports(version: string, names: string[]) {
  return new Map(names.map((uuid) => [uuid, { node: "worker", uuid, version }]));
}

function fixture() {
  const requests: {
    uuid: string;
    signal: AbortSignal;
    reply: PromiseWithResolvers<PlacementPreview>;
  }[] = [];
  vi.spyOn(api, "previewPlacement").mockImplementation((_run, target, signal) => {
    if (target.mode !== "target" || !target.gpuIds?.[0] || !signal)
      throw new Error("Missing target");
    const reply = Promise.withResolvers<PlacementPreview>();
    requests.push({ uuid: target.gpuIds[0], signal, reply });
    return reply.promise;
  });
  const publish = vi.fn<Parameters<typeof cardPreviewReader>[1]>();
  const update = cardPreviewReader("queued", publish);
  const reading = (uuid: string) => publish.mock.lastCall?.[0].get(uuid);
  const finish = async (index: number, status: PlacementPreview["status"] = "ready") => {
    const request = requests[index];
    expect(request).toBeDefined();
    request?.reply.resolve({ status, reason: `Synthetic ${status}` });
    await request?.reply.promise;
  };
  return { requests, update, reading, finish };
}

it("streams completed cards without waiting for the slowest, coalesces reports and preserves queue order", async () => {
  const { requests, update, reading, finish } = fixture();
  const cards = ["a", "b", "c", "d"];
  update(reports("1", cards));
  expect(requests.map((r) => r.uuid)).toEqual(["a", "b", "c"]);
  update(reports("2", cards));
  update(reports("3", cards));
  expect(requests).toHaveLength(3);
  expect(requests.every((r) => !r.signal.aborted)).toBe(true);
  await finish(1, "wait");
  expect(reading("b")).toMatchObject({ version: "1", value: { status: "wait" } });
  expect(requests[3]?.uuid).toBe("d");
  await finish(3);
  expect(reading("d")?.version).toBe("3");
  expect(requests[4]?.uuid).toBe("b");
  await finish(4);
  expect(reading("b")).toMatchObject({ version: "3", value: { status: "ready" } });
  await finish(0);
  await finish(2);
  await finish(5);
  await finish(6);
  update(reports("3", cards));
  expect(requests.map((r) => r.uuid)).toEqual(["a", "b", "c", "d", "b", "a", "c"]);
  expect(cards.map(reading).every((entry) => entry?.version === "3")).toBe(true);
});

it("stops obsolete reads and ignores late results after a card disappears, becomes unavailable or moves to the confirmation panel", async () => {
  const { requests, update, reading, finish } = fixture();
  update(reports("1", ["removed", "observer", "selected", "last"]));
  const changed: Parameters<typeof update>[0] = reports("1", ["selected", "last"]);
  changed.set("observer", {
    node: "worker",
    uuid: "observer",
    version: "1",
    blocked: "Observe only",
  });
  update(changed, "selected");
  expect(requests.map((r) => r.signal.aborted)).toEqual([true, true, true, false]);
  await finish(3);
  for (const index of [0, 1, 2]) await finish(index);
  expect(reading("removed")).toBeUndefined();
  expect(reading("selected")).toBeUndefined();
  expect(reading("observer")).toBeUndefined();
  expect(reading("last")?.value.status).toBe("ready");
  update(reports("2", ["last"]));
  expect(reading("last")?.value.status).toBe("ready");
  update(new Map());
  expect(requests[4]?.signal.aborted).toBe(true);
  await finish(4);
  expect(reading("last")).toBeUndefined();
});

it("retries a failed card on the next poll without rechecking healthy cards", async () => {
  const { requests, update, reading, finish } = fixture();
  const cards = reports("1", ["healthy", "failed"]);
  update(cards);
  requests[1]?.reply.reject(new Error("Temporary failure"));
  await finish(0);
  expect(reading("failed")?.value).toEqual({ status: "error", reason: "Temporary failure" });
  update(cards);
  expect(requests.map((r) => r.uuid)).toEqual(["healthy", "failed", "failed"]);
  await finish(2, "blocked");
  expect(reading("failed")?.value.status).toBe("blocked");
});
