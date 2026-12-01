// Explicit client facade: verify CLI query construction without a daemon or executor.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createProgram } from "../src/cli/program.ts";
import { OrbitClient, tryConnect } from "../src/client/index.ts";
import { orbitPaths } from "../src/config/paths.ts";

vi.mock("../src/client/index.ts", async (original) => ({
  ...(await original<typeof import("../src/client/index.ts")>()),
  tryConnect: vi.fn(),
}));

it("lists active warm environments by default and includes ended ones with --all", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-ps-cli-"));
  try {
    const client = new OrbitClient({ url: "http://unused", token: "fixture", pid: 0 });
    vi.mocked(tryConnect).mockResolvedValue(client);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const list = vi.spyOn(client, "list").mockResolvedValue([]);
    for (const all of [false, true]) {
      await createProgram({ runDaemon: vi.fn() }, orbitPaths({ ORBIT_HOME: home })).parseAsync(
        ["ps", "--warm", "--json", ...(all ? ["--all"] : [])],
        { from: "user" },
      );
      expect(list).toHaveBeenLastCalledWith({
        warm: true,
        states: all ? undefined : ["queued", "starting", "running"],
        group: undefined,
        folder: undefined,
        limit: 50,
      });
    }
  } finally {
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  }
});
