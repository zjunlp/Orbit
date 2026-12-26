// Exercise the built app on a private daemon. Manual Runs never start a workload.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium } from "playwright-core";
import { OrbitClient } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { type StartedDaemon, startDaemon } from "../../../orbit/src/daemon/server.ts";

const root = await mkdtemp(join(tmpdir(), "orbit-runs-live-"));
let daemon: StartedDaemon | undefined;
let browser: Browser | undefined;
try {
  const paths = orbitPaths({ ORBIT_HOME: join(root, "home") });
  daemon = await startDaemon(paths, {
    port: 0,
    self: [process.execPath, join(import.meta.dirname, "../../../orbit/src/bin.ts")],
  });
  const client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
  const queue = async (name: string) => {
    const run = await client.submit({
      name,
      manual: true,
      image: "python:3.12-slim",
      command: ["true"],
      network: false,
      resources: { gpus: 0, cpus: 1, memGB: 1 },
    });
    assert.equal(run.state, "queued");
    return run;
  };
  assert.deepEqual(await client.list(), []);
  const first = await queue("first-manual");
  browser = await chromium.launch({
    ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 320, height: 568 } });
  const errors: string[] = [];
  const prompts: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", async (dialog) => {
    prompts.push(dialog.message());
    if (dialog.message() === "Cancel 2 active run(s)?") await dialog.accept();
    else await dialog.dismiss();
  });
  const code = await client.loginCode();
  const login = await page.request
    .get(`${daemon.url}/login`, {
      params: { code: code.code },
      maxRedirects: 0,
    })
    .catch(() => {
      throw new Error("Login to the isolated Run browser failed");
    });
  assert.equal(login.status(), 302);
  const detail = `${daemon.url}/runs/${encodeURIComponent(first.id)}`;
  const connected = page.waitForResponse((r) => r.url().endsWith("/api/v1/stream") && r.ok());
  await page.goto(detail);
  await connected;
  const notes = page.getByRole("region", { name: "Run notes", exact: true });
  const edit = notes.getByRole("button", { name: "Edit", exact: true });
  const editor = notes.getByRole("textbox");
  const save = notes.getByRole("button", { name: "Save", exact: true });
  await edit.click();
  await editor.fill("Local draft");
  await client.note(first.id, "Saved by the second client");
  await notes.getByText("Saved by the second client", { exact: true }).waitFor();
  assert(await save.isDisabled());
  await notes.getByRole("button", { name: "Use saved note" }).click();
  await edit.waitFor();

  await page.route("**/api/v1/stream", (route) => route.abort());
  await page.reload();
  await edit.click();
  await editor.fill("Keep my draft");
  await client.note(first.id, "Changed while disconnected");
  const conflict = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().endsWith(`/runs/${first.id}/note`),
  );
  await save.click();
  assert.equal((await conflict).status(), 409);
  await notes.getByText("Changed while disconnected", { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), "Keep my draft");
  await notes.getByRole("button", { name: "Keep editing my draft" }).click();
  assert.equal((await client.get(first.id)).note, "Changed while disconnected");
  await editor.fill("Reviewed note");
  await save.click();
  await edit.waitFor();
  assert.equal((await client.get(first.id)).note, "Reviewed note");
  assert.equal(daemon.runs.events(first.id).filter((e) => e.kind === "note").length, 3);
  await page.unroute("**/api/v1/stream");

  await page.goto(`${detail}?tab=logs`);
  await page.getByRole("heading", { name: "Waiting for manual assignment" }).waitFor();
  await page.getByRole("link", { name: "Assign resources" }).click();
  const queueView = page.getByRole("region", { name: "Queued resource requests" });
  await queueView.getByRole("button", { name: `Assign ${first.id}`, exact: true }).waitFor();
  assert.equal(await queueView.getByLabel("Find a waiting run").inputValue(), first.id);
  assert.match(await queueView.innerText(), /first-manual/);
  assert.deepEqual(await readdir(daemon.runs.dirs(first.id).root), ["log.txt"]);
  await page.setViewportSize({ width: 1200, height: 900 });
  const stream = page.waitForResponse((r) => r.url().endsWith("/api/v1/stream") && r.ok());
  await page.goto(`${daemon.url}/runs`);
  await stream;
  const select = (name: string) => page.getByLabel(`Select ${name}`, { exact: true });
  await select("first-manual").check();
  const second = await queue("second-manual");
  await select("second-manual").check();
  const bar = page.locator(".selbar");
  await bar.getByText("2 selected").waitFor();
  let disconnected = false;
  await page.route("**/api/v1/stream", async (route) => {
    disconnected = true;
    await route.abort();
  });
  await page.reload();
  await bar.getByText("2 selected").waitFor();
  assert(disconnected);
  assert(await select("first-manual").isChecked());
  assert(await select("second-manual").isChecked());
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await bar.getByRole("button", { name: "Cancel 2 active" }).click();
  const remove = bar.getByRole("button", { name: "Delete 2 runs", exact: true });
  await remove.waitFor();
  assert.deepEqual(prompts, ["Cancel 2 active run(s)?"]);
  const cancelled = await client.list();
  assert.deepEqual(new Set(cancelled.map((run) => run.id)), new Set([first.id, second.id]));
  for (const run of cancelled) {
    assert.equal(run.state, "cancelled");
    assert.equal(run.cleanup, "done");
    assert.equal(run.lease, null);
    assert.deepEqual(await readdir(daemon.runs.dirs(run.id).root), ["log.txt"]);
  }
  await remove.click();
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: "Delete 2 runs", exact: true });
  assert(await confirm.isDisabled());
  await dialog.getByLabel(/To confirm/).fill("delete 2 runs");
  await confirm.click();
  await bar.waitFor({ state: "hidden" });
  assert.deepEqual(await client.list(), []);
  assert.deepEqual(await readdir(paths.runs), []);
  // A process Run has no image fallback. Orbit may repair the selected directory only.
  if (process.getuid?.() !== 0 && process.platform === "linux") {
    for (const readOnly of ["record", "parent"]) {
      const held = await client.submit({
        name: "read-only-log",
        manual: true,
        backend: "process",
        command: ["true"],
        resources: { gpus: 0, cpus: 1, memGB: 1 },
      });
      assert.equal(held.state, "queued");
      assert.equal((await client.cancel(held.id)).cleanup, "done");
      const dir: string = daemon.runs.dirs(held.id).root;
      await page.reload();
      await select("read-only-log").check();
      await bar.getByRole("button", { name: "Delete 1 run", exact: true }).click();
      await dialog.getByLabel(/To confirm/).fill(held.id);
      const target = readOnly === "parent" ? paths.runs : dir;
      const mode = (await stat(target)).mode & 0o777;
      await chmod(target, 0o500);
      try {
        await dialog.getByRole("button", { name: "Delete 1 run", exact: true }).click();
        const notice = page.getByRole("dialog", { name: "Cleanup incomplete" });
        if (readOnly === "record") {
          await dialog.waitFor({ state: "hidden" });
          await bar.waitFor({ state: "hidden" });
          assert.deepEqual(await client.list(), []);
          assert.deepEqual(await readdir(paths.runs), []);
          continue;
        }
        assert.equal(await notice.getByLabel("1 remaining item").inputValue(), dir);
        assert.deepEqual(await client.list(), []);
        assert.deepEqual(await readdir(dir), []);
        assert.equal((await stat(paths.runs)).mode & 0o777, 0o500);
        assert(
          await page.evaluate(
            (path) => !JSON.stringify([localStorage, sessionStorage]).includes(path),
            dir,
          ),
        );
        await notice.getByRole("button", { name: "Done" }).click();
        await notice.waitFor({ state: "hidden" });
        console.log(
          "Owned directory removed. Read-only parent preserved and residue reported without browser persistence.",
        );
      } finally {
        await chmod(target, mode).catch((error: NodeJS.ErrnoException) => {
          if (readOnly === "parent" || error.code !== "ENOENT") throw error;
        });
      }
    }
  }
  assert.deepEqual(errors, []);
  console.log(
    "Live manual queue, concurrent notes, log navigation, offline selection, cancellation and deletion passed.",
  );
} finally {
  await browser?.close();
  await daemon?.stop();
  await rm(root, { recursive: true, force: true });
}
