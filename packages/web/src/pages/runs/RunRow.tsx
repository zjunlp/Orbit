import { IconBot, IconFolder, IconGit } from "../../components/icons.tsx";
import { Link, Params, StateBadge } from "../../components/ui.tsx";
import type { Run } from "../../lib/api.ts";
import {
  ago,
  dateTime,
  duration,
  harnessLabel,
  isActive,
  runDuration,
  runPath,
  runTitle,
} from "../../lib/format.ts";

function Resources({ run }: { run: Run }) {
  const r = run.spec.resources;
  return (
    <span className="muted num run-resources">
      {r.gpus ? (
        <b style={{ color: "var(--text)", fontWeight: 500 }}>{r.gpus}× GPU</b>
      ) : (
        <span className="faint">CPU</span>
      )}
      <span className="faint">
        {" "}
        · {r.cpus}c · {r.memGB}G
      </span>
    </span>
  );
}

export function AgentCell({ run }: { run: Run }) {
  const a = run.spec.agent;
  if (!a) return <span className="faint">—</span>;
  return (
    <span className="row muted" style={{ gap: 5 }} title={a.sessionId ?? "session not identified"}>
      <IconBot size={13} />
      {harnessLabel(a.harness)}
    </span>
  );
}

export function CodeCell({ run }: { run: Run }) {
  const c = run.code;
  if (!c) return <span className="faint">—</span>;
  return (
    <span
      className="row mono muted"
      style={{ gap: 5 }}
      title={`${c.branch ?? "detached"} @ ${c.commit ?? "no commit"}`}
    >
      <IconGit size={13} />
      {c.commit?.slice(0, 7) ?? "none"}
      {c.dirty && (
        <span
          className="chip warn mono"
          style={{ height: 18, padding: "0 6px" }}
          title={c.changedFiles.join("\n")}
        >
          +{c.changedFiles.length}
        </span>
      )}
    </span>
  );
}

function QueueReason({ run, inGroup }: { run: Run; inGroup: boolean }) {
  if (!run.reason || run.stopRequested === "cancel") return null;
  const href = `/resources?queue=${encodeURIComponent(run.id)}${run.remote ? `&node=${encodeURIComponent(run.node)}` : ""}`;
  return (
    <div
      className="queue-reason"
      style={{ paddingLeft: inGroup ? 18 : 0 }}
      onClick={(e) => e.stopPropagation()}
    >
      {run.reason.length > 80 ? (
        <details>
          <summary title={run.reason}>{run.reason}</summary>
          <Link href={href}>See resources →</Link>
        </details>
      ) : (
        <Link href={href}>{run.reason} →</Link>
      )}
    </div>
  );
}

export function rowCursor(onCursor: () => void) {
  return {
    tabIndex: -1,
    onFocus: onCursor,
    onMouseMove: () => {
      if (!document.activeElement?.matches(".runs-table :focus-visible")) onCursor();
    },
  };
}

export function RunRow(props: {
  run: Run;
  inGroup: boolean;
  cursor: boolean;
  selected: boolean;
  onSelect?: () => void;
  onCursor: () => void;
  onOpen: () => void;
  now: number;
}) {
  const { run, inGroup } = props;
  const cls = ["click", props.cursor && "cursor", props.selected && "sel"]
    .filter(Boolean)
    .join(" ");
  return (
    <tr className={cls} onClick={props.onOpen} {...rowCursor(props.onCursor)}>
      <td onClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          className="check"
          aria-label={`Select ${runTitle(run)}`}
          disabled={!props.onSelect}
          checked={props.selected}
          onChange={props.onSelect}
        />
      </td>
      <td>
        <StateBadge state={run.state} />
      </td>
      <td>
        <div className="row run-entry" style={{ paddingLeft: inGroup ? 18 : 0 }}>
          <Link
            href={runPath(run.id)}
            className="ellipsis run-entry-link"
            title={runTitle(run)}
            onClick={(e) => {
              e.stopPropagation();
              if (
                e.defaultPrevented ||
                e.button !== 0 ||
                e.metaKey ||
                e.ctrlKey ||
                e.shiftKey ||
                e.altKey
              )
                return;
              e.preventDefault();
              props.onOpen();
            }}
          >
            {runTitle(run)}
          </Link>
          <span className="faint mono ellipsis" style={{ fontSize: 11 }}>
            {run.id}
          </span>
          {isActive(run.state) && run.stopRequested === "cancel" && (
            <span className="chip warn">Cancel requested</span>
          )}
          {run.cleanup === "failed" && (
            <span className="chip bad">
              {run.remote ? "cleanup unconfirmed" : "cleanup failed"}
            </span>
          )}
          {run.folder && (
            <span className="run-meta-tag mono" title={`folder ${run.folder}`}>
              <IconFolder size={11} /> {run.folder}
            </span>
          )}
          {run.note && (
            <span className="run-meta-tag" title={run.note}>
              note
            </span>
          )}
        </div>
        {run.state === "queued" && <QueueReason run={run} inGroup={inGroup} />}
      </td>
      <td>
        <Params params={run.spec.params} />
      </td>
      <td>
        <Resources run={run} />
      </td>
      <td>
        <AgentCell run={run} />
      </td>
      <td>
        <CodeCell run={run} />
      </td>
      <td className="muted" title={dateTime(run.createdAt)}>
        {ago(run.createdAt, props.now)}
      </td>
      <td className="r num muted">{duration(runDuration(run, props.now))}</td>
    </tr>
  );
}
