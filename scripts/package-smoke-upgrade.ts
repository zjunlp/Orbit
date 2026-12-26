// A disposable v0.3.0 installation with a real completed Run. The old entrypoint is supplied locally.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { Run } from "../packages/orbit/src/contracts/runs.ts";

function checkDatabase(file: string, home?: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (home) {
      assert.ok(Number(version) >= 20);
      const index = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?");
      for (const name of ["events_lifecycle", "runs_dispatch", "runs_registration"])
        assert.ok(index.get(name), `missing migrated index: ${name}`);
      const root = db.prepare("SELECT * FROM storage_root WHERE singleton = 1").get();
      assert.equal(root?.path, home);
      assert.equal(root?.state_path, home);
      assert.equal(root?.owner_path, home);
    } else assert.equal(version, 16);
  } finally {
    db.close();
  }
}

export async function checkPackageUpgrade(previous: string, candidate: string): Promise<void> {
  const user = realpathSync(mkdtempSync(join(tmpdir(), "orbit-upgrade-")));
  const home = join(user, ".orbit");
  const db = join(home, "orbit.db");
  const backups = `${db}.backups`;
  const endpoint = join(home, "daemon.json");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("ORBIT_"))),
    HOME: user,
    ORBIT_HOME: home,
    ORBIT_PORT: "0",
  };
  let entry = resolve(previous);

  function cli(args: string[], wrongDisk?: string) {
    const result = spawnSync(process.execPath, [entry, ...args], {
      cwd: user,
      env: wrongDisk ? { ...env, ORBIT_DATA: wrongDisk } : env,
      encoding: "utf8",
      timeout: 120_000,
    });
    if (result.error) throw result.error;
    if (wrongDisk) {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /existing records/);
      assert.ok(result.stderr.includes(wrongDisk));
    } else assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }

  async function stop() {
    if (!existsSync(endpoint)) return;
    const { pid } = JSON.parse(readFileSync(endpoint, "utf8"));
    cli(["daemon", "--stop"]);
    // v0.3.0 returned before closing SQLite. Wait for its private daemon to exit.
    for (let i = 0; i < 100; i++) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          assert.ok(!existsSync(endpoint));
          return;
        }
        throw error;
      }
      await sleep(100);
    }
    throw new Error("Upgrade check daemon did not stop");
  }

  try {
    const original = Run.parse(
      JSON.parse(
        cli([
          "run",
          "--image",
          "python:3.12-slim",
          "--no-network",
          "--no-project",
          "--cpus",
          "1",
          "--mem",
          "1",
          "--wait",
          "--json",
          "--",
          "python",
          "-c",
          "from pathlib import Path; import os; (Path(os.environ['ORBIT_OUTPUT']) / 'proof.txt').write_text('retained')",
        ]),
      ),
    );
    assert.equal(original.state, "succeeded");
    assert.equal(original.cleanup, "done");
    await stop();
    checkDatabase(db);
    const proof = join(home, "runs", original.id, "orbit/output/proof.txt");
    assert.equal(readFileSync(proof, "utf8"), "retained");

    entry = resolve(candidate);
    const layout = JSON.parse(cli(["config", "--json"]));
    assert.equal(layout.dataSource, "legacy");
    assert.equal(layout.data, home);
    const show = ["show", original.id, "--json"];
    const wrong = join(user, "unmounted data");
    cli(show, wrong);
    assert.ok(!existsSync(wrong) && !existsSync(endpoint) && !existsSync(backups));
    checkDatabase(db);
    for (let i = 0; i < 2; i++) {
      const retained = Run.parse(JSON.parse(cli(show)).run);
      assert.equal(retained.id, original.id);
      assert.equal(retained.state, original.state);
      assert.equal(retained.cleanup, original.cleanup);
      assert.equal(readFileSync(proof, "utf8"), "retained");
      await stop();
      assert.ok(!existsSync(join(home, "data")));
      checkDatabase(db, home);
      assert.deepEqual(readdirSync(backups), ["v16.sqlite"]);
      checkDatabase(join(backups, "v16.sqlite"));
    }
    console.log(
      "Upgrade passed from v0.3.0 with wrong disk refusal, backup, retained output and restart",
    );
  } finally {
    await stop();
    rmSync(user, { recursive: true, force: true });
  }
}
