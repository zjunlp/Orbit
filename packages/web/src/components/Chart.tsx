// uPlot wrapper: one chart = one metric key, one or more series (runs). Handles resize, theme
// colors, EMA smoothing (raw series drawn faint behind), log scale and cursor sync across charts.
import { useEffect, useMemo, useRef, useState } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import {
  type ChartSeries,
  type ChartValue,
  exactStepIndex,
  nearestChartStep,
  prepareChartData,
  visibleChartRange,
} from "../lib/chart-data.ts";

import { num } from "../lib/format.ts";

export type { ChartSeries, ChartValue } from "../lib/chart-data.ts";

export const PALETTE = [
  "#58a6ff",
  "#f778ba",
  "#3fb950",
  "#d29922",
  "#a371f7",
  "#39c5cf",
  "#ff7b72",
  "#7ee787",
  "#ffa657",
  "#79c0ff",
  "#d2a8ff",
  "#56d364",
];

export interface ChartProps {
  series: ChartSeries[];
  smoothing: number;
  logY?: boolean;
  syncKey?: string;
  height?: number;
  onHover?: (vals: ChartValue[], step: number | null) => void;
}

const ids = new WeakMap<object, number>();
let nextId = 0;
function pointsId(p: object): number {
  let id = ids.get(p);
  if (id === undefined) {
    id = nextId++;
    ids.set(p, id);
  }
  return id;
}

const css = (name: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export function Chart({ series, smoothing, logY, syncKey, height = 220, onHover }: ChartProps) {
  const el = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const zoomed = useRef(false);
  const hoverRef = useRef(onHover);
  hoverRef.current = onHover;
  const dataRef = useRef<uPlot.AlignedData>([[]]);
  const fitYRef = useRef<() => void>(() => {});
  const [theme, setTheme] = useState(document.documentElement.dataset.theme);

  useEffect(() => {
    const mo = new MutationObserver(() => setTheme(document.documentElement.dataset.theme));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);

  // Callers may pass fresh arrays every render; key the memo on content identity instead so hover
  // re-renders don't rebuild the plot. Styles and data are keyed separately so polling only
  // swaps data (keeping zoom) instead of recreating the chart.
  const styleSig = JSON.stringify(
    series.map((s) => [s.label, s.color, s.emphasis, s.faint, s.points.length < 40]),
  );
  const dataSig = `${series.map((s) => pointsId(s.points)).join(",")}|${smoothing}`;

  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by styleSig
  const sdefs = useMemo(() => {
    const smooth = smoothing > 0;
    const defs: uPlot.Series[] = [{}];
    for (const s of series) {
      if (smooth && !s.faint)
        defs.push({
          label: `${s.label} (raw)`,
          stroke: `${s.color}40`,
          width: 1,
          points: { show: false },
          spanGaps: true,
        });
      defs.push({
        label: s.label,
        stroke: s.faint ? `${s.color}55` : s.color,
        width: s.emphasis ? 2.25 : s.faint ? 1 : 1.5,
        points: { show: s.points.length < 40, size: 4, fill: s.color },
        spanGaps: true,
      });
    }
    return defs;
  }, [styleSig, smoothing > 0]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: point identity and style determine the expanded curves.
  const prepared = useMemo(() => prepareChartData(series, smoothing), [dataSig, styleSig]);
  const preparedRef = useRef(prepared);
  preparedRef.current = prepared;
  // uPlot 1.6 supports faceted data at runtime, but its bundled type only declares aligned data.
  const data = prepared.data as unknown as uPlot.AlignedData;
  dataRef.current = data;

  // biome-ignore lint/correctness/useExhaustiveDependencies: theme changes rebuild axes colors
  useEffect(() => {
    const node = el.current;
    if (!node || sdefs.length < 2) return;
    let disposed = false;
    let fitQueued = false;
    const fitY = (u: uPlot) => {
      if (fitQueued) return;
      fitQueued = true;
      // uPlot clears pending scales after setScale hooks; fit Y after that commit.
      queueMicrotask(() => {
        fitQueued = false;
        if (disposed) return;
        const min = u.scales.x?.min;
        const max = u.scales.x?.max;
        if (min === undefined || max === undefined || min === null || max === null) return;
        const range = visibleChartRange(preparedRef.current.curves, min, max, Boolean(logY));
        if (!range) return;
        const [low, high] = logY
          ? uPlot.rangeLog(range[0], range[1], 10, false)
          : uPlot.rangeNum(range[0], range[1], 0.1, true);
        if (low === null || high === null || !Number.isFinite(low) || !Number.isFinite(high))
          return;
        u.setScale("y", { min: low, max: high });
      });
    };
    const cursorStep = (u: uPlot) => {
      if ((u.cursor.left ?? -1) < 0 || (u.cursor.top ?? -1) < 0) return null;
      return nearestChartStep(
        preparedRef.current.steps,
        u.posToVal(u.cursor.left as number, "x"),
        u.scales.x?.min ?? -Infinity,
        u.scales.x?.max ?? Infinity,
      );
    };
    const grid = css("--border");
    const text = css("--text-3");
    const axis: uPlot.Axis = {
      stroke: text,
      grid: { stroke: grid, width: 1 },
      ticks: { stroke: grid, width: 1, size: 4 },
      font: "11px Inter Variable, system-ui, sans-serif",
      values: (_u, vals) => vals.map((v) => num(v)),
    };
    const opts: uPlot.Options = {
      mode: 2,
      width: node.clientWidth,
      height,
      series: sdefs.map((s, i) =>
        i === 0
          ? s
          : {
              ...s,
              facets: [
                { scale: "x", sorted: 1 },
                { scale: "y", sorted: 0 },
              ],
            },
      ),
      scales: {
        x: {
          time: false,
          // Faceted mode leaves a single observed step with a zero-width tick range.
          range: (_u, min, max) => {
            if (min == null || min !== max) return [min, max];
            const pad = Math.max(1, Math.abs(min) * 0.01);
            return [min - pad, max + pad];
          },
        },
        y: logY ? { distr: 3 } : {},
      },
      axes: [
        { ...axis },
        {
          ...axis,
          // Wide enough for the longest tick label: an exponent such as 8.00e-10 needs more than 56.
          size: (_u, values) =>
            Math.max(56, 14 + 6.5 * Math.max(0, ...(values ?? []).map((value) => value.length))),
        },
      ],
      legend: { show: false },
      cursor: {
        dataIdx: (u, i) => {
          const step = cursorStep(u);
          const curve = preparedRef.current.curves[i - 1];
          return step === null || !curve ? null : exactStepIndex(curve.xs, step);
        },
        sync: syncKey ? { key: syncKey } : undefined,
        points: { size: 6 },
        drag: { x: true, y: false },
      },
      padding: [8, 12, 0, 0],
      hooks: {
        setScale: [
          (u, key) => {
            if (key === "x") fitY(u);
          },
        ],
        // A drag selection zooms x; remember it so polled data doesn't reset the view.
        setSelect: [
          (u) => {
            if (u.select.width > 0) zoomed.current = true;
          },
        ],
        setCursor: [
          (u) => {
            const h = hoverRef.current;
            if (!h) return;
            const step = cursorStep(u);
            if (step === null) return h([], null);
            const vals = u.series.slice(1).flatMap((s, i) => {
              const curve = preparedRef.current.curves[i];
              if (!curve || curve.raw) return [];
              const index = exactStepIndex(curve.xs, step);
              return [
                {
                  label: String(s.label),
                  seriesIndex: curve.seriesIndex,
                  color: String(sdefs[i + 1]?.stroke),
                  value: index === null ? null : (curve.ys[index] ?? null),
                },
              ];
            });
            h(vals, step);
          },
        ],
      },
    };
    zoomed.current = false;
    const p = new uPlot(opts, dataRef.current, node);
    plot.current = p;
    fitYRef.current = () => fitY(p);
    const ro = new ResizeObserver(() => p.setSize({ width: node.clientWidth, height }));
    ro.observe(node);
    return () => {
      disposed = true;
      fitYRef.current = () => {};
      ro.disconnect();
      p.destroy();
      plot.current = null;
    };
  }, [sdefs, logY, syncKey, height, theme]);

  useEffect(() => {
    plot.current?.setData(data, !zoomed.current);
    fitYRef.current();
  }, [data]);

  return (
    <div
      ref={el}
      style={{ width: "100%", height }}
      onDoubleClick={() => {
        zoomed.current = false;
        plot.current?.setData(data);
      }}
    />
  );
}

/** A tiny inline sparkline (no axes) for tables and summaries. */
export function Sparkline({
  points,
  color = "var(--accent)",
  width = 120,
  height = 28,
}: {
  points: [number, number][];
  color?: string;
  width?: number;
  height?: number;
}) {
  if (points.length < 2) return <span className="faint">—</span>;
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]).filter(Number.isFinite);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
  const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
  const sx = (x: number) => ((x - x0) / (x1 - x0 || 1)) * (width - 2) + 1;
  const sy = (y: number) => height - 2 - ((y - y0) / (y1 - y0 || 1)) * (height - 4);
  const d = points
    .filter((p) => Number.isFinite(p[1]))
    .map((p, i) => `${i ? "L" : "M"}${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`)
    .join("");
  return (
    <svg width={width} height={height} style={{ display: "block" }} aria-hidden="true">
      <path d={d} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" />
    </svg>
  );
}
