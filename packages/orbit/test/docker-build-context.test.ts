import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { buildImage, dockerfileTag, planBuild } from "../src/executor/docker.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-build-context-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const context = join(root, "context");
  mkdirSync(context);
  const df = join(context, "Dockerfile");
  const payload = join(context, "payload");
  writeFileSync(df, "FROM scratch\nCOPY . /\n");
  writeFileSync(payload, "one");
  return { root, context, df, payload, tag: () => dockerfileTag(df, context, "project") };
}

it("reuses identical snapshot bytes across paths, timestamps and traversal order", async () => {
  const { root, df, payload, tag } = fixture();
  const copy = join(root, "copy");
  mkdirSync(copy);
  const old = new Date("2020-01-01T00:00:00Z");
  utimesSync(payload, old, old);
  copyFileSync(payload, join(copy, "payload"));
  copyFileSync(df, join(copy, "Dockerfile"));
  const initial = await tag();
  expect(initial).toMatch(/^orbit-local\/project:/);
  expect(await dockerfileTag(join(copy, "Dockerfile"), copy, "project")).toBe(initial);
});

it("distinguishes same-size edits even with a restored mtime, permission changes and links", async () => {
  const { context, payload, tag } = fixture();
  const old = new Date("2020-01-01T00:00:00Z");
  utimesSync(payload, old, old);
  const values = [await tag()];
  writeFileSync(payload, "two");
  utimesSync(payload, old, old);
  values.push(await tag());
  chmodSync(payload, 0o755);
  values.push(await tag());
  chmodSync(payload, 0o700);
  values.push(await tag());
  const link = join(context, "link");
  symlinkSync("missing", link);
  values.push(await tag());
  rmSync(link);
  symlinkSync("missing-other", link);
  values.push(await tag());
  expect(values.every(Boolean)).toBe(true);
  expect(new Set(values).size).toBe(values.length);
});

it("includes empty directories and files with conventional ignored names", async () => {
  const { context, tag } = fixture();
  const initial = await tag();
  mkdirSync(join(context, "node_modules"));
  const empty = await tag();
  expect(empty).not.toBe(initial);
  writeFileSync(join(context, "node_modules", "file"), "copy");
  expect(await tag()).not.toBe(empty);
});

it("defers to Docker when a complete review would exceed the input budget", async () => {
  const { payload, tag } = fixture();
  truncateSync(payload, 9 * 1024 ** 3);
  expect(await tag()).toBeNull();
});

it("distinguishes build network policy and an external service recipe", async () => {
  const { context, root, df, tag } = fixture();
  const recipe = join(root, "Service file");
  copyFileSync(df, recipe);
  const original = await tag();
  expect(await dockerfileTag(df, context, "project", true)).not.toBe(original);
  const service = await dockerfileTag(recipe, context, "project");
  expect(service).toBeTruthy();
  expect(service).not.toBe(original);
  writeFileSync(recipe, "FROM scratch\nCOPY . /app\n");
  expect(await dockerfileTag(recipe, context, "project")).not.toBe(service);
  writeFileSync(`${recipe}.dockerignore`, "payload\n");
  expect(await dockerfileTag(recipe, context, "project")).toBeNull();
});

it.each([".git", ".dockerignore", "Dockerfile.dockerignore"])(
  "never trusts a cached tag for a context containing %s",
  async (name) => {
    const { context, df, tag } = dockerDouble();
    const other = fixture();
    writeFileSync(join(context, name), "payload\n");
    writeFileSync(join(other.context, name), "payload\n");
    expect(await tag()).toBeNull();
    const opts = { source: "/same/Dockerfile" };
    const plan = await planBuild(df, context, "Demo.App", opts);
    expect(plan.cached).toBeNull();
    expect(plan.tag).toMatch(/^orbit-local\/.+:local-[0-9a-f]+$/);
    expect(await planBuild(other.df, other.context, "Demo.App", opts)).toEqual(plan);
    expect((await planBuild(df, context, "Demo.App", { source: "/other" })).tag).not.toBe(plan.tag);
  },
);

it("rejects ambiguous names and hard links instead of reusing an incomplete tree", async () => {
  const { context, payload, tag } = fixture();
  const alias = join(context, "alias");
  linkSync(payload, alias);
  expect(await tag()).toBeNull();
  rmSync(alias);
  writeFileSync(join(context, "名字-\ufffd"), "file");
  expect(await tag()).toBeTruthy();
  writeFileSync(Buffer.concat([Buffer.from(`${context}/bad`), Buffer.from([0xff])]), "file");
  expect(await tag()).toBeNull();
});

const id = `sha256:${"a".repeat(64)}`;

/** The only executable on PATH is this test double. Never touch the host daemon. */
function dockerDouble() {
  const data = fixture();
  const log = join(data.root, "log");
  const tags = join(data.root, "tags");
  writeFileSync(
    join(data.root, "docker"),
    `#!/bin/sh
case "$1:$2" in
  image:inspect)
    case "$FAKE_INSPECT" in
      error) echo 'Docker unavailable' >&2; exit 1 ;;
      missing) echo "Error: No such image: $5" >&2; exit 1 ;;
      *) printf '%s\\n' "$FAKE_INSPECT" ;;
    esac ;;
  image:tag)
    if [ "$FAKE_TAG" = fail ]; then echo "tag refused" >&2; exit 1; fi
    printf '%s %s\\n' "$3" "$4" >> "$FAKE_TAGS" ;;
  build:*)
    while [ "$#" -gt 0 ]; do
      if [ "$1" = --iidfile ]; then printf '%s' "$FAKE_ID" > "$2"; fi
      if [ "$1" = --label ]; then printf '%s\\n' "$2"; fi
      shift
    done ;;
  *) exit 5 ;;
esac
`,
    { mode: 0o700 },
  );
  vi.stubEnv("PATH", data.root);
  vi.stubEnv("FAKE_ID", id);
  vi.stubEnv("FAKE_TAGS", tags);
  vi.stubEnv("FAKE_INSPECT", "");
  vi.stubEnv("FAKE_TAG", "");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const plan = () => planBuild(data.df, data.context, "project");
  const staging = () => readdirSync(data.root).filter((name) => name.startsWith(".docker-build-"));
  return { ...data, log, tags, plan, staging };
}

it("does not rebuild on a failed cache lookup", async () => {
  const { plan } = dockerDouble();
  vi.stubEnv("FAKE_INSPECT", "error");
  await expect(plan()).rejects.toThrow("cannot inspect Docker build cache");
  vi.stubEnv("FAKE_INSPECT", "missing");
  expect((await plan()).cached).toBeNull();
});

it("reuses only a Docker image ID with the expected Orbit build label", async () => {
  const { plan, tag } = dockerDouble();
  const key = await tag();
  for (const output of [`${id} other`, id, `incomplete ${key}`]) {
    vi.stubEnv("FAKE_INSPECT", output);
    expect((await plan()).cached).toBeNull();
  }
  vi.stubEnv("FAKE_INSPECT", `${id} ${key}`);
  expect((await plan()).cached).toBe(id);
});

it("tags the exact output of a successful build, then removes its private ID file", async () => {
  const { plan, df, context, log, tags, staging } = dockerDouble();
  const { tag, unchanged } = await plan();
  expect(await buildImage(df, context, tag, log, { unchanged })).toBe(id);
  expect(readFileSync(tags, "utf8")).toBe(`${id} ${tag}\n`);
  expect(readFileSync(log, "utf8")).toBe(`orbit.build=${tag}\n`);
  expect(staging()).toEqual([]);
});

it("does not publish a changed context or invalid build result and clears staging on failure", async () => {
  const { plan, df, context, payload, log, tags, staging } = dockerDouble();
  const { tag, unchanged } = await plan();
  const build = () => buildImage(df, context, tag, log, { unchanged });
  vi.stubEnv("FAKE_ID", "broken");
  await expect(build()).rejects.toThrow("no image ID");
  vi.stubEnv("FAKE_ID", id);
  vi.stubEnv("FAKE_TAG", "fail");
  await expect(build()).rejects.toThrow("tag refused");
  vi.stubEnv("FAKE_TAG", "");
  writeFileSync(payload, "two");
  await expect(build()).rejects.toThrow("context changed");
  expect(existsSync(tags)).toBe(false);
  expect(staging()).toEqual([]);
});
