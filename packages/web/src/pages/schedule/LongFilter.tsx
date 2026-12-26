import { useVirtualizer } from "@tanstack/react-virtual";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconCheck, IconSearch } from "../../components/icons.tsx";

interface Props {
  label: string;
  name: string;
  options: string[];
  value: string;
  choose: (value: string) => void;
}

/** Keep large trace dimensions searchable without mounting an option for every Run. */
export function LongFilter({ label, name, options, value, choose }: Props) {
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const [above, setAbove] = useState(false);
  const open = query !== null;
  const needle = query?.trim().toLowerCase();
  const rows = useMemo(() => {
    if (!open) return [];
    return needle ? options.filter((v) => v.toLowerCase().includes(needle)) : ["", ...options];
  }, [open, needle, options]);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => list.current,
    estimateSize: () => 36,
    overscan: 4,
  });
  const visible = virtual.getVirtualItems();
  useLayoutEffect(() => {
    if (rows.length) virtual.scrollToIndex(index, { align: "auto" });
  }, [virtual, index, rows]);

  function begin({ currentTarget }: { currentTarget: HTMLInputElement }) {
    if (open) return;
    const rect = currentTarget.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom;
    setAbove(below < 266 && rect.top > below);
    setQuery("");
    setIndex(value ? options.indexOf(value) + 1 : 0);
  }
  function commit(option: string) {
    setQuery(null);
    if (option !== value) choose(option);
  }
  return (
    <div className="sc-long-filter">
      <label htmlFor={id}>{label}</label>
      <IconSearch size={13} />
      <input
        className="input"
        id={id}
        role="combobox"
        aria-label={`Filter by ${name}`}
        title={value || "All"}
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? `${id}-list` : undefined}
        aria-activedescendant={
          visible.some((item) => item.index === index) ? `${id}-row-${index}` : undefined
        }
        autoComplete="off"
        placeholder={open ? "Filter options…" : "All"}
        value={query ?? value}
        onFocus={begin}
        onClick={begin}
        onBlur={() => setQuery(null)}
        onChange={(event) => {
          setQuery(event.target.value);
          setIndex(0);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          const key = event.key;
          if (key === "Escape" && open) {
            event.stopPropagation();
            setQuery(null);
          } else if (key === "Enter" || key === "ArrowDown" || key === "ArrowUp") {
            if (!open) begin(event);
            else if (key === "Enter") {
              const option = rows[index];
              if (option !== undefined) commit(option);
            } else if (rows.length) {
              const step = key === "ArrowDown" ? 1 : -1;
              setIndex((index + step + rows.length) % rows.length);
            }
          } else if (open && !query && (key === "Home" || key === "End")) {
            setIndex(key === "Home" ? 0 : rows.length - 1);
          } else return;
          event.preventDefault();
        }}
      />
      {open && (
        <div
          className={`orbit-select-menu${above ? " is-above" : ""}`}
          onMouseDown={(event) => event.preventDefault()}
        >
          <div
            ref={list}
            role="listbox"
            aria-label={label}
            id={`${id}-list`}
            className="orbit-select-list"
          >
            <div style={{ height: virtual.getTotalSize(), position: "relative" }}>
              {visible.map(({ index: i, start }) => {
                const option = rows[i] as string;
                const selected = value === option;
                return (
                  <div
                    key={i}
                    id={`${id}-row-${i}`}
                    role="option"
                    tabIndex={-1}
                    aria-selected={selected}
                    aria-posinset={i + 1}
                    aria-setsize={rows.length}
                    className={`orbit-select-opt${i === index ? " is-highlighted" : ""}${selected ? " is-selected" : ""}`}
                    style={{ transform: `translateY(${start}px)` }}
                    onClick={() => commit(option)}
                  >
                    <span className="orbit-select-opt-label" title={option || "All"}>
                      {option || "All"}
                    </span>
                    {selected && <IconCheck size={14} />}
                  </div>
                );
              })}
            </div>
          </div>
          {!rows.length && (
            <div className="orbit-select-empty" role="status">
              No matching options
            </div>
          )}
        </div>
      )}
    </div>
  );
}
