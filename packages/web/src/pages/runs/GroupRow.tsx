import { useMemo } from "react";
import { IconChevron, IconChevronDown, IconCompare, IconLayers } from "../../components/icons.tsx";
import { Link, stateColor } from "../../components/ui.tsx";
import type { Run } from "../../lib/api.ts";
import { ago, duration, isActive, STATE_LABEL, STATES } from "../../lib/format.ts";
import { onLinkClick } from "../../lib/router.ts";

import { AgentCell, CodeCell, rowCursor } from "./RunRow.tsx";
export function GroupRow(props: {
  name: string;
  runs: Run[];
  expanded: boolean;
  cursor: boolean;
  selected: boolean;
  partial: boolean;
  onToggle: () => void;
  onSelect: () => void;
  onCursor: () => void;
  now: number;
}) {
  const { runs } = props;
  const { byState, varying, start, end, active, gpus } = useMemo(() => {
    const byState = STATES.map(
      (s) => [s, runs.filter((r) => r.state === s).length] as const,
    ).filter(([, n]) => n);
    const keys = [...new Set(runs.flatMap((r) => Object.keys(r.spec.params)))];
    const varying = keys
      .map((k) => [k, new Set(runs.map((r) => r.spec.params[k])).size] as const)
      .filter(([, count]) => count > 1);
    let start = Infinity,
      end = -Infinity,
      active = false,
      gpus = 0;
    for (const r of runs) {
      if (r.startedAt) start = Math.min(start, Date.parse(r.startedAt));
      if (r.endedAt) {
        const time = Date.parse(r.endedAt);
        if (time > end) end = time;
      } else if (isActive(r.state)) active = true;
      gpus += r.spec.resources.gpus;
    }
    return { byState, varying, start, end, active, gpus };
  }, [runs]);
  const span = (active ? Math.max(end, props.now) : end) - start;
  const newest = runs[0];
  const cls = ["click", "group-row", props.cursor && "cursor", props.selected && "sel"]
    .filter(Boolean)
    .join(" ");
  return (
    <tr className={cls} onClick={props.onToggle} {...rowCursor(props.onCursor)}>
      <td onClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          className="check"
          aria-label={`Select group ${props.name}`}
          title={`Select all ${runs.length} matching runs in this group`}
          ref={(input) => {
            if (input) input.indeterminate = props.partial && !props.selected;
          }}
          checked={props.selected}
          onChange={props.onSelect}
        />
      </td>
      <td>
        <div
          className="row"
          style={{ gap: 6 }}
          title={byState.map(([s, n]) => `${n} ${STATE_LABEL[s]}`).join(", ")}
        >
          <div className="stackbar">
            {byState.map(([s, n]) => (
              <span
                key={s}
                style={
                  {
                    "--c": stateColor(s),
                    width: `${(n / runs.length) * 100}%`,
                  } as React.CSSProperties
                }
              />
            ))}
          </div>
        </div>
      </td>
      <td>
        <div className="row" style={{ gap: 6 }}>
          {props.expanded ? <IconChevronDown size={14} /> : <IconChevron size={14} />}
          <IconLayers size={14} style={{ color: "var(--text-3)" }} />
          <span className="ellipsis" title={props.name}>
            {props.name}
          </span>
          <span className="run-meta-tag">{runs.length} runs</span>
          {byState
            .filter(([s]) => s === "failed" || s === "running" || s === "queued")
            .map(([s, n]) => (
              <span
                key={s}
                className="faint state-count"
                style={{ color: stateColor(s), fontWeight: 400, fontSize: 12 }}
              >
                {n} {STATE_LABEL[s].toLowerCase()}
              </span>
            ))}
          <Link
            href={`/compare?group=${encodeURIComponent(props.name)}`}
            className="btn sm"
            title="Compare this group"
            aria-label={`Compare group ${props.name}`}
            onClick={(e) => {
              e.stopPropagation();
              onLinkClick(e);
            }}
            style={{ marginLeft: "auto", flex: "none" }}
          >
            <IconCompare size={12} />
            <span className="compare-label"> Compare</span>
          </Link>
        </div>
      </td>
      <td>
        {varying.length > 0 && (
          <span className="params">
            {varying.map(([k, count]) => (
              <span key={k} className="param">
                <i>{k}</i> ×{count}
              </span>
            ))}
          </span>
        )}
      </td>
      <td className="muted num">
        {gpus || <span className="faint">—</span>}
        {gpus > 0 && <span className="faint"> GPU total</span>}
      </td>
      <td>{newest && <AgentCell run={newest} />}</td>
      <td>{newest && <CodeCell run={newest} />}</td>
      <td className="muted">{ago(newest?.createdAt, props.now)}</td>
      <td className="r num muted">{duration(span)}</td>
    </tr>
  );
}
