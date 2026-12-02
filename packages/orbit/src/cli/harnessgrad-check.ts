import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { DoctorCheck, RunSpecInput } from "../contracts/index.ts";
import { exec } from "../lib/exec.ts";

const Python = z.object({
  executable: z.string(),
  version: z.array(z.number()).min(2),
  prefixes: z.array(z.string()),
});
const PROBE = `import json, sys
print(json.dumps({"executable": sys.executable, "version": list(sys.version_info[:3]),
                  "prefixes": [sys.prefix, sys.base_prefix]}))`;
const DESCRIBE = `import json, sys
scope = {"__name__": "orbit_harnessgrad"}
exec(compile(sys.argv[1], "orbit_harnessgrad", "exec"), scope)
try:
    print(json.dumps(scope["describe"](sys.argv[2:])))
except (ValueError, OSError, ImportError) as exc:
    print("HarnessGrad setup: " + str(exc), file=sys.stderr)
    sys.exit(2)
`;

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../");
}

export async function harnessgradChecks(
  spec: RunSpecInput,
  args: string[],
  runner: string,
  requestedPython?: string,
  description = "native config/preset/scenario validated",
): Promise<{
  python: string;
  checks: DoctorCheck[];
  help?: string;
  details?: Record<string, unknown>;
}> {
  let python = requestedPython ?? "python3";
  const checks: DoctorCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) =>
    checks.push({ name, ok, detail, warn: false });
  const project = spec.project ?? "";
  if (
    !["driver.py", "harnessgrad/cli.py"].every((p) =>
      statSync(join(project, p), { throwIfNoEntry: false })?.isFile(),
    )
  ) {
    add(
      "HarnessGrad",
      false,
      "--project must point to a HarnessGrad checkout containing driver.py and harnessgrad/cli.py",
    );
    return { python, checks };
  }
  add("HarnessGrad", true, project);
  const candidates = requestedPython
    ? [requestedPython]
    : process.env.VIRTUAL_ENV
      ? [join(process.env.VIRTUAL_ENV, "bin/python")]
      : ["python3.12", "python3"];
  try {
    for (const candidate of candidates) {
      python = candidate.includes("/") ? resolve(candidate) : candidate;
      const result = await exec(python, ["-I", "-B", "-c", PROBE], { timeoutMs: 10_000 });
      if (result.code === 127 && candidate !== candidates.at(-1)) continue;
      if (result.code !== 0)
        throw new Error(result.stderr.trim() || `${python} exited ${result.code}`);
      const found = Python.parse(JSON.parse(result.stdout));
      if (found.version[0] !== 3 || (found.version[1] ?? 0) < 12)
        throw new Error(
          `Python ${found.version.join(".")} is too old; select a prepared Python 3.12+ with --python`,
        );
      // Resolve directory aliases, preserving a venv's bin/python symlink and its packages.
      python = join(realpathSync(dirname(found.executable)), basename(found.executable));
      const paths = [python, ...found.prefixes.map((p) => realpathSync(p))];
      if (
        paths.some((p) =>
          ["/tmp", "/var/tmp", realpathSync(project)].some((root) => within(p, root)),
        )
      )
        throw new Error(
          "the Python runtime must live outside the HarnessGrad checkout and /tmp; select it with --python",
        );
      add("Python", true, `${python} (${found.version.join(".")})`);
      break;
    }
  } catch (error) {
    add("Python", false, error instanceof Error ? error.message : String(error));
    return { python, checks };
  }
  const result = await exec(python, ["-B", "-c", DESCRIBE, runner, ...args], {
    cwd: project,
    timeoutMs: 30_000,
    env: {
      ...process.env,
      ...spec.env,
      ORBIT_RUN_CPUS: String(spec.resources?.cpus ?? 2),
      ORBIT_RUN_MEM_GB: String(spec.resources?.memGB ?? 4),
    },
  });
  if (result.code === 0 && args.some((arg) => arg === "--help" || arg === "-h"))
    return { python, checks, help: result.stdout };
  if (result.code !== 0) {
    add(
      "arguments",
      false,
      (result.stderr.trim() || result.stdout.trim() || `Python exited ${result.code}`).slice(-6000),
    );
  } else {
    try {
      const details = z
        .object({ jobs: z.number().int().positive() })
        .catchall(z.unknown())
        .parse(JSON.parse(result.stdout));
      add(
        "arguments",
        true,
        `${description}; ${details.jobs} task slot(s); runtime readiness is checked inside the Run`,
      );
      return { python, checks, details };
    } catch {
      add(
        "arguments",
        false,
        "HarnessGrad preflight returned an incompatible response; use a compatible checkout",
      );
    }
  }
  return { python, checks };
}
