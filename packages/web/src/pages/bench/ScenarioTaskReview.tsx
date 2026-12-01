import type { ScenarioTask } from "@zjunlp/orbit/contracts";
import { useState } from "react";

const PAGE_SIZE = 5;

export function ScenarioTaskReview({ tasks }: { tasks: ScenarioTask[] }) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const needle = query.trim().toLowerCase();
  const matches = tasks.filter((task) =>
    `${task.id} ${task.title} ${task.instruction}`.toLowerCase().includes(needle),
  );
  const start = page * PAGE_SIZE;
  const visible = matches.slice(start, start + PAGE_SIZE);
  const search = (value: string) => {
    setQuery(value);
    setPage(0);
  };
  return (
    <div className="scenario-task-review">
      <div className="scenario-task-search">
        <label>
          Search preview tasks
          <input
            className="input"
            type="search"
            value={query}
            placeholder="Task ID, title or instruction"
            onChange={(event) => search(event.target.value)}
          />
        </label>
        {query && (
          <button className="btn sm" type="button" onClick={() => search("")}>
            Clear task search
          </button>
        )}
      </div>
      <p className="muted" role="status" aria-live="polite">
        {needle
          ? `${matches.length} matching ${matches.length === 1 ? "task" : "tasks"} of ${tasks.length}`
          : `Tasks ${Math.min(start + 1, tasks.length)}–${Math.min(start + PAGE_SIZE, tasks.length)} of ${tasks.length}`}
        {needle && matches.length > PAGE_SIZE
          ? ` · showing ${start + 1}–${Math.min(start + PAGE_SIZE, matches.length)}`
          : ""}
      </p>
      <div key={`${query}:${page}`}>
        {visible.map((task) => (
          <Task key={task.id} task={task} initiallyOpen={task === tasks[0]} />
        ))}
      </div>
      {!matches.length && <p>No tasks match this search.</p>}
      {matches.length > PAGE_SIZE && (
        <fieldset className="scenario-task-paging" aria-label="Preview task pages">
          <button
            className="btn sm"
            type="button"
            disabled={page === 0}
            onClick={() => setPage((value) => value - 1)}
          >
            Previous tasks
          </button>
          <span>
            Page {page + 1} of {Math.ceil(matches.length / PAGE_SIZE)}
          </span>
          <button
            className="btn sm"
            type="button"
            disabled={start + PAGE_SIZE >= matches.length}
            onClick={() => setPage((value) => value + 1)}
          >
            Next tasks
          </button>
        </fieldset>
      )}
    </div>
  );
}

function Task({ task, initiallyOpen }: { task: ScenarioTask; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [inputs, setInputs] = useState(false);
  const [references, setReferences] = useState(false);
  return (
    <details
      className="scenario-task"
      open={open}
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        setOpen(event.currentTarget.open);
        if (!event.currentTarget.open) {
          setInputs(false);
          setReferences(false);
        }
      }}
    >
      <summary>{task.title}</summary>
      {open && (
        <div className="scenario-task-body">
          <code className="scenario-task-id">{task.id}</code>
          <pre>{task.instruction}</pre>
          <p>Inputs: {task.inputs.map((file) => file.path).join(", ") || "none"}</p>
          <p>
            Checked outputs:{" "}
            {task.expected.map((file) => `${file.path} (${file.format})`).join(", ")}
          </p>
          {task.inputs.length > 0 && (
            <details open={inputs} onToggle={(event) => setInputs(event.currentTarget.open)}>
              <summary>Input files</summary>
              {inputs &&
                task.inputs.map((file) => (
                  <div className="scenario-task-file" key={file.path}>
                    <code>{file.path}</code>
                    <pre>{file.content || "(empty file)"}</pre>
                  </div>
                ))}
            </details>
          )}
          <details open={references} onToggle={(event) => setReferences(event.currentTarget.open)}>
            <summary>Reference outputs</summary>
            {references && (
              <>
                <p>
                  Private authoring references for the independent verifier. Keep these out of solve
                  and evolution editor inputs.
                </p>
                {task.expected.map((file) => (
                  <div className="scenario-task-file" key={file.path}>
                    <code>
                      {file.path} ({file.format})
                    </code>
                    <pre>{file.content || "(empty file)"}</pre>
                  </div>
                ))}
              </>
            )}
          </details>
        </div>
      )}
    </details>
  );
}
