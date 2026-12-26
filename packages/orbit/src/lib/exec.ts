import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a command without a shell. Never throws for a non-zero exit or a missing binary. */
export function exec(
  cmd: string,
  args: string[],
  opts: {
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    killSignal?: NodeJS.Signals;
    maxBuffer?: number;
  } = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        timeout: opts.timeoutMs ?? 15_000,
        killSignal: opts.killSignal ?? "SIGTERM",
        maxBuffer: opts.maxBuffer ?? 256 * 1024 * 1024,
        encoding: "utf8",
        env: opts.env,
        cwd: opts.cwd,
      },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr });
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
        if (e.killed)
          return resolve({
            code: 124,
            stdout: stdout ?? "",
            stderr: `${cmd} timed out after ${Math.round((opts.timeoutMs ?? 15_000) / 1000)} s`,
          });
        const code = typeof e.code === "number" ? e.code : 127;
        resolve({ code, stdout: stdout ?? "", stderr: stderr || e.message });
      },
    );
  });
}

/** The file `cmd` names on PATH (or `cmd` itself when absolute), without resolving links. */
export function which(cmd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const file = (p: string) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (cmd.startsWith("/")) return file(cmd) ? cmd : null;
  for (const d of (env.PATH ?? "").split(delimiter))
    if (d && file(join(d, cmd))) return join(d, cmd);
  return null;
}
