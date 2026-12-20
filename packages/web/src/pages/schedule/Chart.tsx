import type { ScheduleRun, ScheduleSeries, ScheduleTrace } from "@zjunlp/orbit/contracts";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { firstVisible, preceding, type ScheduleIndex } from "../../lib/schedule-index.ts";
import { elapsedMs } from "./calls.ts";
import { clock, duration, elapsedText, localTime, sampleAt, stages } from "./format.ts";

export const pageSize = 48;
const trackHeight = 33,
  ruler = 30,
  gutter = 122;
export interface View {
  from: number;
  to: number;
}
interface Track extends ScheduleSeries {
  color: string;
  low: number;
  high: number;
}

function line(series: ScheduleSeries, color: string, reference = 0): Track {
  let low = 0,
    high = reference;
  for (const [, v] of series.points) {
    low = Math.min(low, v);
    high = Math.max(high, v);
  }
  return { ...series, color, low, high };
}

function plot(ctx: CanvasRenderingContext2D, track: Track, y: number, width: number, view: View) {
  const { points, low, high, color, maxGapMs } = track;
  const scale = width / (view.to - view.from);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.3;
  // Hold a sample only until the next change or its freshness limit. Preserve subpixel peaks.
  ctx.beginPath();
  let lastX = -1;
  const start = Math.max(
    0,
    preceding(points, view.from, (p) => p[0]),
  );
  for (let i = start; i < points.length; i++) {
    const point = points[i];
    if (!point) continue;
    const [t, v] = point;
    if (t >= view.to) break;
    const end = Math.min(points[i + 1]?.[0] ?? view.to, t + (maxGapMs ?? Infinity) + 1, view.to);
    if (end <= view.from) continue;
    const x = Math.max(t - view.from, 0) * scale;
    const h = y + trackHeight - 5 - ((v - low) / (high - low || 1)) * (trackHeight - 10);
    if (x === lastX) ctx.lineTo(x, h);
    else ctx.moveTo(x, h);
    lastX = (end - view.from) * scale;
    ctx.lineTo(lastX, h);
  }
  ctx.stroke();
}

function draw(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  view: View,
  index: ScheduleIndex,
  first: number,
  tracks: Track[],
  row: number,
  selected?: ScheduleRun,
) {
  const density = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * density);
  canvas.height = Math.round(height * density);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(density, density);
  const theme = getComputedStyle(canvas);
  const color = (name: string) => theme.getPropertyValue(`--${name}`).trim();
  const scale = width / (view.to - view.from);
  const toX = (t: number) => (t - view.from) * scale;
  ctx.font = `11px ${color("font-mono")}`;
  const top = ruler + tracks.length * trackHeight;
  ctx.fillStyle = color("surface-2");
  for (let i = top; i < height; i += row) ctx.fillRect(0, i + 1, width, row - 2);
  const length = view.to - view.from;
  const stepWidth = length < 60000 || length >= 86400000 ? 150 : 112;
  const ticks = Math.min(length, Math.max(1, Math.floor(width / stepWidth)));
  for (let i = 0; i <= ticks; i++) {
    const t = Math.round(view.from + ((view.to - view.from) * i) / ticks);
    const x = toX(t);
    ctx.fillStyle = color("border");
    ctx.fillRect(x, ruler, 1, height - ruler);
    ctx.textAlign = i === 0 ? "left" : i === ticks ? "right" : "center";
    ctx.fillStyle = color("text-3");
    const title =
      view.to - view.from >= 86400000
        ? localTime(t).slice(5, 16).replace("T", " ")
        : clock(t).slice(0, view.to - view.from < 60000 ? 12 : 8);
    if (i === 0 || width >= stepWidth + 38) ctx.fillText(title, x, 19);
  }
  tracks.forEach((track, i) => {
    const y = ruler + i * trackHeight;
    ctx.fillStyle = color("border");
    ctx.fillRect(0, y, width, 1);
    plot(ctx, track, y, width, view);
  });
  ctx.textAlign = "left";
  const text = color("text");
  for (let i = first; i < Math.min(index.lanes.length, first + pageSize); i++) {
    const y = top + (i - first) * row;
    const spans = index.lanes[i] ?? [];
    for (let j = firstVisible(spans, view.from); j < spans.length; j++) {
      const span = spans[j];
      if (!span) break;
      if (span.startMs >= view.to) break;
      const x = Math.max(0, toX(span.startMs));
      const w = Math.max(0.5, Math.min(width, toX(span.endMs)) - x);
      ctx.fillStyle = stages[span.kind].color;
      ctx.fillRect(x, y + 1, w, row - 2);
      if (span.run === selected) {
        ctx.strokeStyle = text;
        ctx.strokeRect(x + 0.5, y + 1.5, Math.max(1, w - 1), row - 3);
      }
      if (row > 12 && w > 55) {
        const label = span.label ?? stages[span.kind].label;
        const name = span.run.task ?? span.run.trialIds?.[0] ?? span.run.id;
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, w - 3, row);
        ctx.clip();
        ctx.fillStyle = "#101625";
        const full = `${label} · ${name}`;
        const title =
          ctx.measureText(full).width + 8 <= w
            ? full
            : ctx.measureText(name).width + 8 <= w
              ? name
              : stages[span.kind].label;
        if (ctx.measureText(title).width + 8 <= w) ctx.fillText(title, x + 4, y + 12);
        ctx.restore();
      }
    }
    const markers = index.markers.get(i);
    if (markers && scale >= 1) {
      for (
        let j = preceding(markers, view.from - 1, (m) => m.startMs) + 1;
        j < markers.length;
        j++
      ) {
        const marker = markers[j];
        if (!marker || marker.startMs >= view.to) break;
        const x = toX(marker.startMs);
        const w = Math.min(8, scale);
        ctx.fillStyle = stages[marker.kind].color;
        ctx.fillRect(x + (scale - w) / 2, y + 1, w, row - 2);
      }
    }
  }
}

interface Props {
  compact: boolean;
  trace: ScheduleTrace;
  index: ScheduleIndex;
  view: View;
  cursor: number;
  first: number;
  selected?: ScheduleRun;
  seek: (t: number, lane?: number) => void;
  zoom: (view: View) => void;
}
export function Chart({ compact, trace, index, view, cursor, first, selected, seek, zoom }: Props) {
  const row = compact ? 9 : 17;
  const ref = useRef<HTMLCanvasElement>(null);
  const [seriesPage, setSeriesPage] = useState(0);
  const [width, setWidth] = useState(1);
  const [hover, setHover] = useState<{ x: number; y: number }>();
  const [anchor, setAnchor] = useState<number>();
  const extras = trace.series ?? [];
  const tracks = useMemo(() => {
    function counts(
      name: string,
      key: "queued" | "occupied" | "starting",
      color: string,
      cap?: number,
    ) {
      return line(
        { name, unit: "", points: index.changes.map((c) => [c.timeMs, c[key]]) },
        color,
        cap,
      );
    }
    return [
      counts("Queued", "queued", "#8972c8"),
      counts("Occupied", "occupied", "#477ddd", trace.capacity),
      counts("Starting", "starting", "#e67532", trace.maxStarting),
      ...(trace.series ?? [])
        .slice(seriesPage, seriesPage + 6)
        .map((s, i) =>
          line(s, ["#ad5699", "#178fac", "#6980a8"][i % 3] ?? "#178fac", s.unit === "%" ? 100 : 0),
        ),
    ];
  }, [index, trace, seriesPage]);
  const top = ruler + tracks.length * trackHeight;
  const n = Math.min(pageSize, index.lanes.length - first);
  const height = top + n * row;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resize = new ResizeObserver(() => setWidth(Math.max(1, el.clientWidth)));
    resize.observe(el);
    return () => resize.disconnect();
  }, []);
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const paint = () => draw(canvas, width, height, view, index, first, tracks, row, selected);
    paint();
    const change = new MutationObserver(paint);
    change.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => change.disconnect();
  }, [width, height, view, index, first, tracks, row, selected]);
  const time = (x: number) =>
    Math.min(view.to - 1, view.from + Math.floor(((view.to - view.from) * x) / width));
  const lane = (y: number) => (y < top ? undefined : first + Math.floor((y - top) / row));
  const pos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return { x: Math.min(width, Math.max(0, e.clientX - box.left)), y: e.clientY - box.top };
  };
  const t = hover ? time(hover.x) : cursor;
  const slot = hover ? lane(hover.y) : undefined;
  const marker =
    slot !== undefined && width >= view.to - view.from ? index.markerAt(slot, t) : undefined;
  const span = slot === undefined ? undefined : (marker ?? index.spanAt(slot, t));
  const metric = hover ? tracks[Math.floor((hover.y - ruler) / trackHeight)] : undefined;
  const read = metric && sampleAt(metric, t);
  const selectedLane = selected ? index.byRun.get(selected.id) : undefined;

  return (
    <>
      {extras.length > 6 && (
        <div className="sc-tools">
          <label>
            Samples{" "}
            <select value={seriesPage} onChange={(e) => setSeriesPage(+e.target.value)}>
              {extras.map(
                (s, i) =>
                  i % 6 === 0 && (
                    <option key={s.name} value={i}>
                      {i + 1}–{Math.min(i + 6, extras.length)} of {extras.length}
                    </option>
                  ),
              )}
            </select>
          </label>
        </div>
      )}
      <div className="sc-grid" style={{ gridTemplateColumns: `${gutter}px minmax(0,1fr)` }}>
        <div className="sc-left">
          <div style={{ height: ruler }}>Local time</div>
          {tracks.map((track, i) => {
            const point = sampleAt(track, cursor);
            return (
              <div
                key={`${i < 3 ? "count" : "metric"}-${track.name}`}
                style={{ height: trackHeight }}
                title={track.name}
              >
                <span>
                  <i style={{ background: track.color }} />
                  {track.name}
                </span>
                <b>{point ? `${+point[1].toPrecision(5)} ${track.unit}` : "—"}</b>
              </div>
            );
          })}
          {Array.from({ length: n }, (_, i) => i + first).map((j) => (
            <div key={j} style={{ height: row }} className={j === selectedLane ? "sc-active" : ""}>
              {(!compact || j % 4 === 3 || j === first) && (
                <>Slot {String(j + 1).padStart(2, "0")}</>
              )}
            </div>
          ))}
        </div>
        <div className="sc-board">
          <canvas
            ref={ref}
            style={{ height }}
            aria-label="Schedule timeline"
            onPointerDown={(e) => {
              if (e.button !== 0 || !e.isPrimary) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              setAnchor(pos(e).x);
            }}
            onPointerMove={(e) => {
              if (e.isPrimary) setHover(pos(e));
            }}
            onPointerLeave={() => {
              if (anchor === undefined) setHover(undefined);
            }}
            onPointerCancel={() => {
              setHover(undefined);
              setAnchor(undefined);
            }}
            onPointerUp={(e) => {
              if (anchor === undefined || !e.isPrimary) return;
              const { x, y } = pos(e);
              setAnchor(undefined);
              setHover(undefined);
              if (Math.abs(x - anchor) < 5) seek(time(x), lane(y));
              else zoom({ from: time(Math.min(anchor, x)), to: time(Math.max(anchor, x)) + 1 });
            }}
          />
          <div
            className="sc-marker"
            style={{ left: `${(100 * (cursor - view.from)) / (view.to - view.from)}%` }}
          />
          {hover && (
            <>
              <div className="sc-hover" style={{ left: hover.x }} />
              {anchor !== undefined && (
                <div
                  className="sc-brush"
                  style={{ left: Math.min(anchor, hover.x), width: Math.abs(anchor - hover.x) }}
                />
              )}
              <div
                className="sc-tip"
                style={{
                  left: Math.min(Math.max(0, width - 244), Math.max(0, hover.x - 120)),
                  top: hover.y > 110 ? hover.y - 98 : hover.y + 20,
                }}
              >
                <strong>{clock(t)}</strong>
                {anchor !== undefined ? (
                  <div>Zoom · {duration(Math.abs(time(anchor) - t) + 1)}</div>
                ) : slot !== undefined ? (
                  <>
                    <div>
                      Slot {slot + 1} · {span ? stages[span.kind].label : "Idle"}
                    </div>
                    {span && (
                      <>
                        <div>
                          {span.run.id} · {span.run.phase}
                        </div>
                        <div>
                          {clock(span.originalStartMs ?? span.startMs)} ·{" "}
                          {elapsedText(elapsedMs(span))}
                          {span.originalStartMs !== undefined
                            ? " · overlap"
                            : marker
                              ? " · marker"
                              : ""}
                        </div>
                      </>
                    )}
                  </>
                ) : (
                  metric && (
                    <>
                      <div>
                        {metric.name} · {read ? `${read[1]} ${metric.unit}` : "No sample"}
                      </div>
                      {read && <div>As of {clock(read[0])}</div>}
                      <div>
                        Scale {metric.low} – {metric.high}
                      </div>
                    </>
                  )
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
