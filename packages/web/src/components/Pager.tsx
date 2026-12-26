import { useEffect, useRef } from "react";
import "./pager.css";

export const PAGE_SIZE = 50;

export function pageRange(count: number, requested: string | number | null) {
  const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(requested)) || 1));
  const start = (page - 1) * PAGE_SIZE;
  return { page, pages, start, end: Math.min(start + PAGE_SIZE, count), count };
}

export function Pager({
  range,
  label,
  jump,
}: {
  range: ReturnType<typeof pageRange>;
  label: "Run" | "Trial" | "Task" | "Event";
  jump: (page: number) => void;
}) {
  const { page, pages, start, end, count } = range;
  const pageInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (pageInput.current) pageInput.current.value = String(page);
  }, [page]);
  if (pages <= 1) return null;
  return (
    <nav className="row-pager" aria-label={`${label} pages`}>
      <span className="muted num">
        {start + 1}–{end} of {count} {label === "Run" ? "rows" : `${label.toLowerCase()}s`}
      </span>
      <button type="button" className="btn sm" onClick={() => jump(page - 1)} disabled={page <= 1}>
        Previous
      </button>
      {pages > 200 ? (
        <form
          className="page-jump"
          onSubmit={(e) => {
            e.preventDefault();
            if (pageInput.current) jump(pageInput.current.valueAsNumber);
          }}
        >
          <input
            ref={pageInput}
            className="input"
            type="number"
            aria-label={`${label} page`}
            min={1}
            max={pages}
            required
            defaultValue={page}
          />
          <span className="muted num">of {pages}</span>
          <button className="btn sm" type="submit">
            Go
          </button>
        </form>
      ) : (
        <select
          className="input"
          aria-label={`${label} page`}
          value={page}
          onChange={(e) => jump(Number(e.target.value))}
        >
          {Array.from({ length: pages }, (_, i) => i + 1).map((number) => (
            <option key={number}>{number}</option>
          ))}
        </select>
      )}
      <button
        type="button"
        className="btn sm"
        onClick={() => jump(page + 1)}
        disabled={page >= pages}
      >
        Next
      </button>
    </nav>
  );
}
