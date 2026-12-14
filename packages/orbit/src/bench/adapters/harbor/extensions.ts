// Benchmark-specific additions to the generic Harbor adapter, keyed by the Harbor organisation in a
// task's `[task] name` (`<org>/<task>`). An extension may add task tags and capabilities, record
// optional evidence on either runtime and enrich the review after scoring. It never changes the
// task, its verifier or its reward; review failures become issues, not scores.
import { basename } from "node:path";
import type {
  AdapterRunRef,
  BenchCapabilities,
  ScoreResult,
  ServiceSpec,
} from "../../../contracts/index.ts";
import { textarenaRecorder, textarenaService } from "./textarena.ts";

type Table = Record<string, unknown>;

export interface HarborExtension {
  org: string;
  tags?(id: string, task: Table, meta: Table): Record<string, string>;
  /** Declared when the registration lists any task of this organisation. */
  capabilities?: Pick<BenchCapabilities, "identity" | "taxonomy">;
  /** Orbit runtime only: a solve service rewrite that keeps the service's API. */
  service?(service: ServiceSpec, staging: string): ServiceSpec;
  recorder?(
    services: ServiceSpec[],
    staging: string,
  ): { service: string; source: string; target: string } | undefined;
  /**
   * Called for every scored trial; the extension decides from the trial and its solve Run whether
   * the trial is its own (legacy runs may lack a task source).
   */
  review?(ctx: {
    task: string;
    solve: AdapterRunRef;
    reply: ScoreResult;
    /** Run-relative directory containing the official Trial's artifact manifest. */
    officialArtifacts?: string;
    /** The trial's extension from its task source, or null when unknown. */
    extension: () => string | null;
  }): Promise<void>;
}

const efe: HarborExtension = {
  org: "embodied-first-exam",
  tags: (id, _task, meta) => {
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    // A privileged task hands in a trajectory or program the verifier replays; a standard or
    // realtime task drives the simulator live and its sidecar grades.
    const mode = /-(privileged|standard-realtime|realtime|standard)$/.exec(id)?.[1] ?? "standard";
    // roboEngineer seals a numeric controller even in standard mode (its hidden dynamics are the task).
    const program = mode === "privileged" || id.startsWith("roboengineer-");
    const out: Record<string, string> = {
      domain: "embodied",
      mode: mode === "standard-realtime" ? "realtime" : mode,
      profile: program ? "embodied-program" : "embodied-live",
    };
    for (const k of ["protocol", "oracle", "simulator", "task_type"] as const) {
      const v = str(meta[k]);
      if (v) out[k === "task_type" ? "deliverable" : k] = v;
    }
    return out;
  },
  capabilities: {
    identity: { id: "embodied-first-exam", name: "Embodied First Exam" },
    taxonomy: { domains: ["robotics"] },
  },
  // MetaWorld+ tasks keep a simulator journal; index it with the Agent session for review.
  review: async ({ task, solve, reply, officialArtifacts }) => {
    if (!task.startsWith("metaworldplus-") || task.endsWith("-privileged")) return;
    const { runAgentDir } = await import("../../../config/paths.ts");
    const { loadRunAgentTranscript } = await import("../../../sessions/index.ts");
    const { addEfeTrajectory } = await import("./efe.ts");
    const transcript = await loadRunAgentTranscript(runAgentDir(solve.output)).catch(() => null);
    await addEfeTrajectory(
      solve.output,
      solve.run,
      reply,
      transcript?.messages ?? [],
      task,
      officialArtifacts,
    );
  },
};

const textarena: HarborExtension = {
  org: "textarena",
  service: textarenaService,
  recorder: textarenaRecorder,
  review: async ({ solve, reply, extension, officialArtifacts }) => {
    if (officialArtifacts) {
      if (extension() === "textarena") {
        const { addTextarenaConversation } = await import("./textarena.ts");
        await addTextarenaConversation(solve.output, reply);
      }
      return;
    }
    const game = solve.run.spec.services?.find((service) => service.name === "game");
    if (!game) return;
    const recorded = game.binds?.some(
      (bind) =>
        bind.target === "/app/game_server.py" &&
        basename(bind.source) === "textarena-game-server.py",
    );
    // Legacy runs have no recorder marker; then the task source decides.
    if (!recorded && extension() !== "textarena") return;
    const { addTextarenaConversation } = await import("./textarena.ts");
    await addTextarenaConversation(solve.output, reply);
  },
};

export const HARBOR_EXTENSIONS: readonly HarborExtension[] = [efe, textarena];

/** The extension for a task name (`org/task`) or an organisation, if Orbit has one. */
export function extensionOf(name: string | null | undefined): HarborExtension | null {
  const org = name?.split("/")[0];
  return HARBOR_EXTENSIONS.find((e) => e.org === org) ?? null;
}
