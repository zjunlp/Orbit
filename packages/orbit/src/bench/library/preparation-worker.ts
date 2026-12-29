import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  BenchmarkInput,
  PreparationInput,
  type PreparationResource,
  PreparedResources,
} from "../../contracts/index.ts";
import { fileSha256 } from "../../lib/content-digest.ts";
import { exec } from "../../lib/exec.ts";
import { packageLayout } from "../../lib/package.ts";
import { matchesIntegration } from "./benchmarks/index.ts";
import { checkDestination, DestinationGuard, partialPath } from "./download-path.ts";
import { DownloadMismatch, downloadFile } from "./http-download.ts";
import { hfCheck, hfDownload, hfEndpoint } from "./huggingface.ts";
import {
  checkPreparationSettings,
  preparationIntegrations,
  resourceStep,
} from "./preparation-plan.ts";
import { preparationAsset, preparationDefinition } from "./preparation-recipes.ts";

export const PreparationPlan = z.object({
  family: z.string(),
  directory: z.string(),
  destinationGuard: DestinationGuard.optional(),
  input: PreparationInput,
});
export type PreparationPlan = z.infer<typeof PreparationPlan>;

async function command(
  argv: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; capture?: boolean } = {},
): Promise<string> {
  return await new Promise<string>((ok, fail) => {
    let output = "";
    const child = spawn(argv[0] as string, argv.slice(1), {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["ignore", opts.capture ? "pipe" : "inherit", "inherit"],
    });
    child.on("error", (e) => fail(new Error(`${argv[0]} could not start: ${e.message}`)));
    child.on("close", (code, signal) =>
      code === 0
        ? ok(output.trim())
        : fail(new Error(`${argv[0]} failed (${signal ?? code}); see the preparation log above.`)),
    );
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > 1024 * 1024) child.kill();
    });
  });
}

async function harborDataset(
  python: string | undefined,
  resource: PreparationResource,
  path: string,
  operation: "download" | "check",
) {
  if (!python?.startsWith("/") || !resource.sha256 || !resource.revision)
    throw new Error(
      "A Harbor dataset requires an absolute Harbor Python path, revision and content hash.",
    );
  await command([
    python,
    "-I",
    "-B",
    preparationAsset("examples/tools/terminal_bench_4.py"),
    operation,
    path,
    resource.revision,
    resource.sha256,
  ]);
}

async function checkGitOrigin(path: string, url: string) {
  const origin = await exec("git", ["-C", path, "remote", "get-url", "origin"]);
  if (origin.code !== 0 || origin.stdout.trim() !== url)
    throw new Error(`Checkout has a different origin; choose a fresh download directory: ${path}`);
}

export async function validateResource(
  resource: PreparationResource,
  path: string,
  harborPython?: string,
): Promise<void> {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) throw new Error(`${resource.label}: local path does not exist: ${path}`);
  if (resource.kind === "harbor") return harborDataset(harborPython, resource, path, "check");
  if (resource.kind === "git") {
    if (!st.isDirectory()) throw new Error(`${resource.label}: expected a Git checkout`);
    const git = async (...args: string[]) => {
      const result = await exec("git", ["-C", path, ...args]);
      if (result.code !== 0)
        throw new Error(
          `${resource.label}: expected an unmodified checkout at ${resource.revision}. ${result.stderr.trim()}`,
        );
      return result.stdout.trim();
    };
    const actual = await git("rev-parse", "HEAD");
    if (resource.revision && resource.revision !== "HEAD") {
      const revision = resource.revision;
      const local = await exec("git", [
        "-C",
        path,
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${revision}^{commit}`,
      ]);
      // A detached shallow fetch records the branch under origin, without a local branch.
      let expected = local.stdout.trim();
      if (local.code !== 0) {
        await checkGitOrigin(path, resource.url);
        const branch = revision.replace(/^refs\/heads\//, "");
        expected = await git(
          "rev-parse",
          "--verify",
          "--end-of-options",
          `refs/remotes/origin/${branch}^{commit}`,
        );
      }
      if (actual !== expected)
        throw new Error(
          `${resource.label}: expected ${resource.revision}, found ${actual}; existing files were left untouched.`,
        );
    }
    await git("diff", "--exit-code", "HEAD", "--");
    if (resource.submodules !== false) {
      const submodules = await git("submodule", "status", "--recursive");
      if (submodules.split("\n").some((line) => /^[-+U]/.test(line)))
        throw new Error(
          `${resource.label}: initialize its pinned submodules before reusing this checkout`,
        );
    }
  }
  if (resource.kind === "file" && !st.isFile())
    throw new Error(`${resource.label}: expected a regular file`);
  if (resource.sha256 && (await fileSha256(path)) !== resource.sha256)
    throw new Error(
      `${resource.label}: SHA-256 mismatch; the existing file was left untouched: ${path}`,
    );
}

export async function acquireResource(
  resource: PreparationResource,
  destination: string,
  token?: string,
  opts: {
    hfEndpoint?: string;
    harborPython?: string;
    onResolved?: (revision: string) => void;
  } = {},
): Promise<string> {
  if (existsSync(destination)) {
    if (resource.kind === "git") await checkGitOrigin(destination, resource.url);
    await validateResource(resource, destination, opts.harborPython);
    if (resource.kind === "huggingface")
      opts.onResolved?.(
        await hfCheck(resource.url, resource.revision ?? "main", destination, {
          endpoint: hfEndpoint(opts.hfEndpoint),
          token,
          includes: resource.includes,
        }),
      );
    console.log(`Reusing ${resource.label}: ${destination}`);
    return destination;
  }
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  console.log(`Downloading ${resource.label} from ${resource.url}`);
  const partial = partialPath(resource, destination);
  if (lstatSync(partial, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error(`Refusing a symlink at the partial download path: ${partial}`);
  let expected = resource;
  if (resource.kind === "git") {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    if (!existsSync(join(partial, ".git"))) {
      if (existsSync(partial) && readdirSync(partial).length)
        throw new Error(`Partial download is not an Orbit Git checkout: ${partial}`);
      await command(["git", "init", partial], { env });
      await command(["git", "-C", partial, "remote", "add", "origin", resource.url], { env });
    }
    await checkGitOrigin(partial, resource.url);
    const revision = resource.revision ?? "HEAD";
    const git = ["git", "-C", partial];
    // Explicitly fetch tags so the name survives checkout. Branches can also start with "v".
    const pinned = /^[0-9a-f]{40}$/i.test(revision);
    const shortName = !pinned && revision !== "HEAD" && !revision.startsWith("refs/");
    const isTag =
      revision.startsWith("refs/tags/") ||
      (shortName &&
        !!(await command([...git, "ls-remote", "--refs", "origin", `refs/tags/${revision}`], {
          env,
          capture: true,
        })));
    const ref = isTag ? ["tag", revision.replace(/^refs\/tags\//, "")] : [revision];
    await command([...git, "fetch", "--depth", "1", "--", "origin", ...ref], { env });
    const fetched = await command([...git, "rev-parse", "--verify", "FETCH_HEAD^{commit}"], {
      env,
      capture: true,
    });
    if (!pinned) expected = { ...resource, revision: fetched };
    await command([...git, "checkout", "--detach", fetched], { env });
    if (resource.submodules !== false)
      await command(
        ["git", "-C", partial, "submodule", "update", "--init", "--recursive", "--depth", "1"],
        { env },
      );
  } else if (resource.kind === "file") {
    await downloadFile(resource.url, partial, {
      token,
      resume: true,
      publish: destination,
      verify: async (path) => {
        if (resource.sha256 && (await fileSha256(path)) !== resource.sha256)
          throw new DownloadMismatch(
            `${resource.label}: downloaded SHA-256 mismatch; no resource was installed.`,
          );
      },
    });
    return destination;
  } else if (resource.kind === "harbor") {
    await harborDataset(opts.harborPython, resource, partial, "download");
  } else if (resource.kind === "huggingface") {
    const result = await hfDownload(resource.url, resource.revision ?? "main", partial, {
      endpoint: hfEndpoint(opts.hfEndpoint),
      token,
      includes: resource.includes,
      log: (line) => console.log(line),
    });
    opts.onResolved?.(result.resolved);
  } else
    throw new Error(
      `${resource.label}: follow the official access instructions and supply its local path.`,
    );
  await validateResource(expected, partial, opts.harborPython);
  renameSync(partial, destination);
  return destination;
}

function expand(value: string, variables: Record<string, string>): string {
  return value.replace(/\{([\w-]+)\}/g, (_whole, key: string) => {
    if (!variables[key]) throw new Error(`Missing preparation input: ${key}`);
    return variables[key] as string;
  });
}
function missing(argv: string[], variables: Record<string, string>): string[] {
  return [
    ...new Set(
      argv
        .flatMap((value) => [...value.matchAll(/\{([\w-]+)\}/g)].map((m) => m[1] as string))
        .filter((key) => !variables[key]),
    ),
  ];
}
function generatedFiles(root: string, depth = 0): string[] {
  if (!existsSync(root) || depth > 3) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
    entry.isFile() && entry.name === "benchmark.json"
      ? [join(root, entry.name)]
      : entry.isDirectory()
        ? generatedFiles(join(root, entry.name), depth + 1)
        : [],
  );
}

/** Run the same isolated interpreter the Trial will use. The version is part of the job snapshot. */
async function officialHarbor(python: string) {
  const probe = await exec(
    python,
    [
      "-I",
      "-B",
      "-c",
      `import harbor
from harbor.trial.trial import Trial
from importlib.metadata import version
print(getattr(harbor, "__version__", None) or version("harbor"))`,
    ],
    { timeoutMs: 60_000 },
  );
  const version = probe.stdout.trim();
  if (probe.code !== 0 || !/^[0-9][0-9A-Za-z.+_-]*$/.test(version))
    throw new Error(
      `Cannot load the official Harbor Trial with ${python}. Check the Harbor installation in that Python environment.`,
    );
  return { runtime: "official", harborPython: python, harborVersion: version };
}

export async function prepareResources(
  plan: PreparationPlan,
  definition = preparationDefinition(plan.family),
): Promise<PreparedResources> {
  const { family, directory, input } = plan;
  checkDestination(directory, plan.destinationGuard);
  const importFile = checkPreparationSettings(family, input);
  const runtimeField = definition.fields?.find((f) => f.id === "harborPython");
  if (!importFile && runtimeField && !input.values.harborPython) {
    return PreparedResources.parse({
      resources: {},
      definitions: [],
      datasets: [],
      pending: [`harborPython: ${runtimeField.help}`],
    });
  }
  const namespaces = input.values.hostNamespaces;
  const resources: Record<string, string> = {};
  const sourceRevisions: Record<string, string> = {};
  const pending: string[] = [];
  const layout = packageLayout();
  let adapter = definition.adapter;
  if (!importFile && adapter?.includes("/"))
    adapter = preparationAsset(layout.source ? adapter : adapter.replace(/\.ts$/, ".mjs"));
  const variables: Record<string, string> = {
    bundle: layout.benchmarks,
    directory,
    generated: join(directory, "registrations"),
    uid: String(userInfo().uid),
    gid: String(userInfo().gid),
    imageTag: `orbit/prepare-${family}:${createHash("sha256").update(directory).digest("hex").slice(0, 12)}`,
  };
  for (const f of definition.fields ?? [])
    if (f.default) variables[f.id] = expand(f.default, variables);
  Object.assign(variables, input.values);
  if (!importFile)
    for (const f of definition.fields ?? []) {
      const value = input.values[f.id];
      if (value && f.kind === "path" && (!value.startsWith("/") || !existsSync(value)))
        throw new Error(`${f.label}: use an existing absolute path on this machine: ${value}`);
      if (value && f.id.endsWith("Url")) {
        const url = new URL(value);
        if (url.username || url.password)
          throw new Error(`${f.label}: credentials must not appear in URLs`);
      }
    }
  const harbor =
    !importFile && runtimeField && input.values.harborPython
      ? await officialHarbor(input.values.harborPython)
      : undefined;
  const token = input.tokenEnv ? process.env[input.tokenEnv] : undefined;
  if (token && /[\r\n]/.test(token)) throw new Error("Download token contains a line break");
  for (const resource of importFile ? [] : definition.resources) {
    checkDestination(directory, plan.destinationGuard);
    const step = resourceStep(resource, input, directory);
    if (!step.path) {
      pending.push(
        `${resource.label}: ${resource.instructions} ${resource.authorizationUrl ?? resource.url}`,
      );
    } else if (step.action === "reuse") {
      await validateResource(resource, step.path, harbor?.harborPython);
      resources[resource.id] = resolve(step.path);
      console.log(`Using existing ${resource.label}: ${step.path}`);
    } else {
      resources[resource.id] = await acquireResource(
        resource,
        step.path,
        resource.access === "authorization" ? token : undefined,
        { harborPython: harbor?.harborPython },
      );
    }
    if (resource.kind === "git" && step.path && !/^[0-9a-f]{40}$/.test(resource.revision ?? "")) {
      const git = await exec("git", ["-C", step.path, "rev-parse", "HEAD"]);
      if (git.code !== 0) throw new Error(`Cannot record Git revision of ${resource.id}.`);
      sourceRevisions[resource.id] = git.stdout.trim();
    }
  }
  Object.assign(variables, resources);
  const taskSource =
    definition.adapter === "harbor" && definition.path === "{source}/tasks"
      ? definition.resources.find((r) => r.id === "source" && r.kind === "git")
      : undefined;
  if (taskSource && resources.source) {
    // Git diff alone misses extra task directories and files copied into image build contexts.
    const extra = await exec("git", [
      "-C",
      resources.source,
      "ls-files",
      "--others",
      "--",
      "tasks",
    ]);
    if (extra.code !== 0 || extra.stdout.trim())
      throw new Error(
        "Could not confirm a clean Harbor task tree. Check for untracked files under tasks/ or use bench add for a custom checkout.",
      );
  }
  if (!importFile) {
    checkDestination(directory, plan.destinationGuard);
    mkdirSync(join(directory, "data"), { recursive: true, mode: 0o700 });
    for (const action of definition.actions ?? []) {
      if (action.unless && variables[action.unless]) continue;
      const absent = missing([...action.argv, ...(action.cwd ? [action.cwd] : [])], variables);
      if (absent.length) {
        pending.push(`${action.label}: supply ${absent.join(", ")}`);
        continue;
      }
      console.log(action.label);
      const argv = action.argv.map((arg) => {
        const value = expand(arg, variables);
        return arg.startsWith("{bundle}/")
          ? preparationAsset(value, action.argv[0] === "docker")
          : value;
      });
      const stamp = join(
        directory,
        "actions",
        `${createHash("sha256").update(JSON.stringify(argv)).digest("hex")}.json`,
      );
      const output = action.output ? expand(action.output, variables) : undefined;
      if (output && existsSync(output) && existsSync(stamp)) {
        console.log(`Reusing prepared files: ${output}`);
        continue;
      }
      if (argv[0] === "docker" && argv[1] === "build" && input.proxy)
        argv.splice(
          2,
          0,
          "--network",
          "host",
          "--build-arg",
          "HTTP_PROXY",
          "--build-arg",
          "HTTPS_PROXY",
        );
      const captured = await command(argv, {
        cwd: action.cwd ? expand(action.cwd, variables) : directory,
        capture: Boolean(action.capture),
        env: {
          ...process.env,
          ...(input.proxy ? { HTTP_PROXY: input.proxy, HTTPS_PROXY: input.proxy } : {}),
        },
      });
      checkDestination(directory, plan.destinationGuard);
      if (action.capture) variables[action.capture] = captured;
      if (output) {
        mkdirSync(dirname(stamp), { recursive: true, mode: 0o700 });
        writeFileSync(stamp, JSON.stringify({ output }), { mode: 0o600 });
      }
    }
    for (const f of definition.fields ?? []) {
      const value = variables[f.id];
      if (f.required && !value) pending.push(`${f.label}: ${f.help}`);
      if (value && f.kind === "path" && (!value.startsWith("/") || !existsSync(value)))
        throw new Error(`${f.label}: use an existing absolute path on this machine: ${value}`);
    }
    for (const [key, path] of Object.entries(definition.hashes ?? {}))
      if (!missing([path], variables).length && existsSync(expand(path, variables)))
        variables[key] = await fileSha256(expand(path, variables));
  }
  const definitions: PreparedResources["definitions"] = [];
  if (importFile) {
    const file = resolve(importFile);
    definitions.push(BenchmarkInput.parse(JSON.parse(readFileSync(file, "utf8"))));
    // A complete user-supplied definition is independently checked by its original adapter.
    pending.length = 0;
  } else if (!pending.length && definition.generated) {
    for (const file of generatedFiles(variables.generated as string))
      definitions.push(BenchmarkInput.parse(JSON.parse(readFileSync(file, "utf8"))));
    if (!definitions.length)
      pending.push(
        "No benchmark registration was generated. Follow the linked setup guide and import its benchmark.json.",
      );
  } else if (!pending.length && adapter) {
    const resourceFile = join(dirname(adapter), "resources.json");
    definitions.push(
      BenchmarkInput.parse({
        name: input.name ?? family,
        adapter,
        path: expand(definition.path ?? "{source}", variables),
        config: {
          ...Object.fromEntries(
            Object.entries(definition.config ?? {}).map(([key, value]) => [
              key,
              expand(value, variables),
            ]),
          ),
          ...harbor,
          ...(family === "humaneval" && input.values.variant === "text" ? { variant: "text" } : {}),
          ...(family === "wandr" && input.values.image ? { image: input.values.image } : {}),
          ...(family === "rle-bench" && input.values.orbit ? { orbit: input.values.orbit } : {}),
          ...(namespaces ? { hostNamespaces: namespaces } : {}),
        },
        passEnv: definition.passEnv ?? [],
        ...(adapter.includes("/") && lstatSync(resourceFile, { throwIfNoEntry: false })
          ? { resources: preparationAsset(resourceFile) }
          : {}),
      }),
    );
  }
  if (input.name && definitions.length > 1)
    throw new Error(
      "This recipe generates multiple suites; omit --name to preserve their distinct names.",
    );
  for (const registration of definitions) {
    if (input.name) registration.name = input.name;
    const explicit = importFile && input.integration;
    if (explicit && !matchesIntegration(registration, family, explicit))
      throw new Error(`Imported definition does not match ${family}/${explicit}`);
    const alternate =
      explicit &&
      preparationIntegrations
        .get(family)
        ?.some((r) => r.id === explicit && r.preparation === "import");
    const identity = (alternate && registration.labels?.identity) ||
      definition.identity || { id: family, name: family };
    if (registration.labels?.identity && registration.labels.identity.id !== identity.id)
      throw new Error(
        `Imported registration identifies ${registration.labels.identity.id}, not ${identity.id}`,
      );
    if (importFile && !registration.labels?.identity)
      throw new Error(
        "Imported definitions must declare labels.identity.id matching the selected benchmark. Add that identity to your definition, or use orbit bench add-file for an unclassified setup.",
      );
    registration.labels = {
      ...registration.labels,
      identity: {
        ...(!importFile && family === "humaneval" && input.values.variant === "text"
          ? { variant: "text" }
          : {}),
        ...(!importFile && taskSource?.revision
          ? { version: taskSource.revision, variant: "Git source" }
          : {}),
        ...(!importFile && family === "terminal-bench-2-1" && resources.hub
          ? { version: "2.1", variant: "Harbor Hub revision 6" }
          : {}),
        ...(!importFile && family === "terminal-bench-4" && resources.hub
          ? { version: "4.1.1", variant: "Harbor Hub revision 6" }
          : {}),
        ...registration.labels?.identity,
        id: identity.id,
        name: registration.labels?.identity?.name ?? identity.name,
      },
    };
  }
  const datasets: PreparedResources["datasets"] = [];
  for (const registration of definitions) {
    const raw = registration.config.reference;
    if (!raw) continue;
    const reference = JSON.parse(raw) as { environment?: { assets?: { dataset?: string } } };
    const name = reference.environment?.assets?.dataset;
    const path = variables.assets ?? variables.data;
    if (name && path && !datasets.some((d) => d.name === name)) datasets.push({ name, path });
  }
  for (const [name, value] of Object.entries(definition.datasets ?? {}))
    if (!missing([value], variables).length)
      datasets.push({ name, path: expand(value, variables) });
  return PreparedResources.parse({
    resources,
    ...(Object.keys(sourceRevisions).length ? { sourceRevisions } : {}),
    definitions,
    datasets,
    pending: [...new Set(pending)],
  });
}

export async function preparationMain(file: string): Promise<void> {
  try {
    const plan = PreparationPlan.parse(JSON.parse(readFileSync(file, "utf8")));
    const output = process.env.ORBIT_OUTPUT;
    if (!output) throw new Error("Resource preparation must run through the Orbit daemon.");
    const result = await prepareResources(plan);
    writeFileSync(join(output, "preparation.json"), `${JSON.stringify(result, null, 2)}\n`, {
      mode: 0o600,
    });
    for (const item of result.pending) console.log(`Action needed: ${item}`);
    console.log(
      result.pending.length
        ? "Downloads retained. Supply the missing inputs and run preparation again."
        : "Resources prepared; the daemon will validate and register the benchmark.",
    );
  } catch (e) {
    console.error(`Preparation failed: ${(e as Error).message}`);
    if (process.env.ORBIT_OUTPUT)
      writeFileSync(
        join(process.env.ORBIT_OUTPUT, "preparation-error.json"),
        JSON.stringify({ message: (e as Error).message }),
        { mode: 0o600 },
      );
    process.exitCode = 1;
  }
}
