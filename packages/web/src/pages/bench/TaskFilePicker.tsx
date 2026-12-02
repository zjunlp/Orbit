import type { BenchJob, BenchSplitResult, TaskPartition } from "@zjunlp/orbit/contracts";
import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { stableValue } from "./conditions.ts";
import {
  PARTITION_HELP,
  PARTITIONS,
  TASK_FILE_LIMIT,
  type TaskFileSelection,
  taskFileInput,
  taskFileTasks,
} from "./task-file.ts";

export function TaskFileSummary({ selection }: { selection: TaskFileSelection }) {
  const input = selection.input;
  if (!input) return null;
  return (
    <div className="callout" style={{ display: "block" }}>
      <strong>
        {input.frozen
          ? `Frozen ${input.frozen.partition} partition`
          : "Imported task file (not a frozen split)"}
      </strong>
      <p>
        {selection.tasks?.length ?? taskFileTasks(input.content).length} tasks · SHA-256{" "}
        <code style={{ overflowWrap: "anywhere" }}>{input.sha256}</code>
      </p>
      {input.frozen ? (
        <p>
          {PARTITION_HELP[input.frozen.partition]} Seed {input.frozen.manifest.seed} · benchmark{" "}
          {input.frozen.manifest.benchmark.registration}. The daemon validates this partition
          against the current benchmark before starting.
        </p>
      ) : (
        <p>
          Exact task-file bytes are recorded. Import split.json as well to preserve evolve / gate /
          final provenance.
        </p>
      )}
    </div>
  );
}

export function TaskFilePicker({
  benchmark,
  source,
  selection,
  onChange,
  disabled,
  frozenOnly = false,
}: {
  benchmark: string;
  source?: BenchJob;
  selection: TaskFileSelection;
  onChange: (value: TaskFileSelection) => void;
  disabled?: boolean;
  frozenOnly?: boolean;
}) {
  const [mode, setMode] = useState<"manual" | "import" | "generate">(
    selection.required || frozenOnly ? "import" : "manual",
  );
  const [files, setFiles] = useState<File[]>([]);
  const [generated, setGenerated] = useState<BenchSplitResult | null>(null);
  const [partition, setPartition] = useState<TaskPartition>("gate");
  const [out, setOut] = useState("");
  const [seed, setSeed] = useState("42");
  const [evolve, setEvolve] = useState("60");
  const [gate, setGate] = useState("20");
  const [final, setFinal] = useState("20");
  const [stratify, setStratify] = useState(false);
  const request = useRef(0);
  const initial = useRef(selection);
  const recovering = useRef(
    Boolean(
      source?.taskFile &&
        selection.required &&
        (!selection.input || selection.input.sha256 === source.taskFile.sha256),
    ),
  );
  const change = useRef(onChange);
  change.current = onChange;
  useEffect(() => {
    if (
      !source?.taskFile ||
      !initial.current.required ||
      initial.current.input ||
      initial.current.error
    )
      return;
    const token = ++request.current;
    const abort = new AbortController();
    change.current({ required: true, pending: true });
    void api
      .benchTaskFile(source.id, abort.signal)
      .then((input) => {
        if (token !== request.current) return;
        change.current({ required: true, input, tasks: taskFileTasks(input.content) });
      })
      .catch((error: Error) => {
        if (token === request.current) change.current({ required: true, error: error.message });
      });
    return () => {
      request.current++;
      abort.abort();
    };
  }, [source?.id, source?.taskFile]);
  useEffect(
    () => () => {
      request.current++;
    },
    [],
  );

  const chooseMode = (next: typeof mode) => {
    request.current++;
    recovering.current = false;
    setMode(next);
    setGenerated(null);
    onChange({ required: next !== "manual" });
  };
  const selectGenerated = (result: BenchSplitResult, chosen: TaskPartition) => {
    const input = result.taskFiles?.[chosen];
    if (!input)
      throw new Error(
        "The daemon did not return partition contents. Update the daemon or import the generated files.",
      );
    onChange({ required: true, input, tasks: taskFileTasks(input.content) });
  };
  const readFiles = async () => {
    const token = ++request.current;
    onChange({ required: true, pending: true });
    try {
      const text = files.filter((file) => !file.name.toLowerCase().endsWith(".json"));
      const manifests = files.filter((file) => file.name.toLowerCase().endsWith(".json"));
      if (text.length !== 1 || manifests.length > 1)
        throw new Error("Choose one task text file and optionally its split.json manifest.");
      const file = text[0];
      if (!file) throw new Error("Choose a task text file.");
      const manifest = manifests[0];
      if (frozenOnly && !manifest)
        throw new Error("Choose the task file and its split.json manifest for this candidate.");
      if (file.size > TASK_FILE_LIMIT || (manifest && manifest.size > 1024 * 1024))
        throw new Error("Task files must be at most 8 MiB; split manifests at most 1 MiB.");
      const input = await taskFileInput(
        new Uint8Array(await file.arrayBuffer()),
        manifest
          ? await manifest.text()
          : recovering.current && source?.taskFile?.frozen
            ? JSON.stringify(source.taskFile.frozen.manifest)
            : undefined,
      );
      if (
        recovering.current &&
        source?.taskFile &&
        (input.sha256 !== source.taskFile.sha256 ||
          stableValue(input.frozen) !== stableValue(source.taskFile.frozen))
      )
        throw new Error(
          "This file does not match the source evaluation. Import its original task file, or remove the task file before selecting a different set.",
        );
      if (input.frozen && input.frozen.manifest.benchmark.registration !== benchmark)
        throw new Error("This split belongs to a different registered benchmark.");
      if (token === request.current)
        onChange({ required: true, input, tasks: taskFileTasks(input.content) });
    } catch (error) {
      if (token === request.current) onChange({ required: true, error: (error as Error).message });
    }
  };
  const generate = async () => {
    const token = ++request.current;
    onChange({ required: true, pending: true });
    setGenerated(null);
    try {
      const proportions = [evolve, gate, final].map(Number);
      if (
        proportions.some((n) => !Number.isFinite(n) || n < 0 || n > 100) ||
        Math.abs(proportions.reduce((a, b) => a + b, 0) - 100) > 1e-8
      )
        throw new Error("Partition percentages must total 100%.");
      if (!/^\d+$/.test(seed) || !Number.isSafeInteger(Number(seed)))
        throw new Error("Seed must be a non-negative whole number.");
      if (!out.trim().startsWith("/"))
        throw new Error("Choose a new absolute output directory on the daemon host.");
      const result = await api.benchSplit(benchmark, {
        evolve: Number(evolve) / 100,
        gate: Number(gate) / 100,
        final: Number(final) / 100,
        seed: Number(seed),
        out: out.trim(),
        ...(stratify ? { stratify: "suite" as const } : {}),
        includeContent: true,
      });
      if (token !== request.current) return;
      if (!result.taskFiles || PARTITIONS.some((p) => !result.taskFiles?.[p]))
        throw new Error(
          "The daemon did not return partition contents. Update the daemon or import the generated files.",
        );
      const chosen = result.manifest.files[partition].count
        ? partition
        : PARTITIONS.find((p) => result.manifest.files[p].count > 0);
      if (!chosen) throw new Error("The generated split contains no tasks.");
      setPartition(chosen);
      selectGenerated(result, chosen);
      setGenerated(result);
    } catch (error) {
      if (token === request.current) onChange({ required: true, error: (error as Error).message });
    }
  };
  return (
    <div className="col" style={{ gap: 12 }}>
      <label className="bench-field">
        Task source
        <select
          className="input"
          aria-label="Task source"
          value={mode}
          disabled={disabled || selection.pending}
          onChange={(e) => chooseMode(e.target.value as typeof mode)}
        >
          {!frozenOnly && <option value="manual">Manual task selection</option>}
          <option value="import">Import task file and manifest</option>
          <option value="generate">Generate a frozen split</option>
        </select>
      </label>
      {mode !== "manual" && !frozenOnly && (
        <button
          className="btn sm ghost"
          type="button"
          disabled={disabled}
          onClick={() => chooseMode("manual")}
        >
          Remove task file and use manual selection
        </button>
      )}
      {mode === "import" && (
        <>
          <p className="muted">
            {frozenOnly
              ? "Choose one .txt task file and its split.json manifest."
              : "Choose one .txt task file and, for a frozen partition, its split.json."}{" "}
            Files are read locally before submission. Original UTF-8 bytes and line endings are
            preserved.
          </p>
          <label className="bench-field">
            {frozenOnly ? "Task file and split manifest" : "Task file and optional split manifest"}
            <input
              className="input"
              type="file"
              aria-label={
                frozenOnly
                  ? "Task file and split manifest"
                  : "Task file and optional split manifest"
              }
              multiple
              accept=".txt,.json,text/plain,application/json"
              disabled={disabled || selection.pending}
              onChange={(e) => {
                setFiles(Array.from(e.target.files ?? []));
                onChange({ required: true });
              }}
            />
          </label>
          <button
            className="btn"
            type="button"
            disabled={disabled || selection.pending || !files.length}
            onClick={() => void readFiles()}
          >
            Use imported task file
          </button>
        </>
      )}
      {mode === "generate" && (
        <>
          <p className="muted">
            Freeze all supported tasks into disjoint evolve / gate / final partitions. The daemon
            writes portable files to a new directory; no evaluation starts yet.
          </p>
          <fieldset
            onChange={() => {
              setGenerated(null);
              onChange({ required: true });
            }}
            disabled={disabled || selection.pending}
            style={{ border: 0, padding: 0, margin: 0 }}
            className="col"
          >
            <label className="bench-field">
              Split output directory
              <input
                className="input"
                aria-label="Split output directory"
                value={out}
                placeholder="/absolute/path/new-split"
                onChange={(e) => setOut(e.target.value)}
              />
            </label>
            <p className="muted">
              On the daemon host, outside Orbit home/data. Its parent must exist; the output
              directory must be new.
            </p>
            <div className="bench-field-grid">
              <label className="bench-field">
                Evolve %
                <input
                  className="input"
                  type="number"
                  min="0"
                  max="100"
                  aria-label="Evolve %"
                  value={evolve}
                  onChange={(e) => setEvolve(e.target.value)}
                />
              </label>
              <label className="bench-field">
                Gate %
                <input
                  className="input"
                  type="number"
                  min="0"
                  max="100"
                  aria-label="Gate %"
                  value={gate}
                  onChange={(e) => setGate(e.target.value)}
                />
              </label>
              <label className="bench-field">
                Final %
                <input
                  className="input"
                  type="number"
                  min="0"
                  max="100"
                  aria-label="Final %"
                  value={final}
                  onChange={(e) => setFinal(e.target.value)}
                />
              </label>
              <label className="bench-field">
                Split seed
                <input
                  className="input"
                  aria-label="Split seed"
                  value={seed}
                  onChange={(e) => setSeed(e.target.value)}
                />
              </label>
            </div>
            <label>
              <input
                className="check"
                type="checkbox"
                checked={stratify}
                onChange={(e) => setStratify(e.target.checked)}
              />{" "}
              Stratify by suite
            </label>
            <button className="btn" type="button" onClick={() => void generate()}>
              Create frozen split
            </button>
          </fieldset>
          {generated && (
            <>
              <p>
                Files saved to <code>{generated.out}</code>.
              </p>
              <label className="bench-field">
                Frozen partition
                <select
                  className="input"
                  aria-label="Frozen partition"
                  value={partition}
                  disabled={disabled || selection.pending}
                  onChange={(e) => {
                    const value = e.target.value as TaskPartition;
                    setPartition(value);
                    selectGenerated(generated, value);
                  }}
                >
                  {PARTITIONS.map((p) => (
                    <option key={p} value={p} disabled={!generated.manifest.files[p].count}>
                      {p} · {generated.manifest.files[p].count} tasks
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
        </>
      )}
      {selection.pending && <p role="status">Loading exact task-file contents…</p>}
      {selection.error && (
        <div className="callout" role="alert">
          {selection.error}
        </div>
      )}
      <TaskFileSummary selection={selection} />
    </div>
  );
}
