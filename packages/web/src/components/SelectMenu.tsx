import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconCheck, IconSearch } from "./icons.tsx";
import "./select-menu.css";

interface OptionItem {
  kind: "option";
  value: string;
  label: string;
  disabled: boolean;
  optionIndex: number;
}

interface GroupItem {
  kind: "group";
  label: string;
  groupIndex: number;
}

type MenuItem = OptionItem | GroupItem;

interface OpenSelectState {
  select: HTMLSelectElement;
  items: MenuItem[];
  selectedValue: string;
}

interface MenuCoords {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  above: boolean;
}

const SEARCH_THRESHOLD = 10;
const VIEWPORT_MARGIN = 12;
const MENU_GAP = 6;
const MAX_MENU_HEIGHT = 320;

function isEnhanceableSelect(el: unknown): el is HTMLSelectElement {
  return (
    el instanceof HTMLSelectElement &&
    !el.disabled &&
    !el.multiple &&
    !(el.size > 1) &&
    el.dataset.nativeSelect !== "true"
  );
}

export function extractSelectItems(select: HTMLSelectElement): MenuItem[] {
  const items: MenuItem[] = [];
  let optionIndex = 0;
  let groupIndex = 0;
  for (const child of Array.from(select.children)) {
    if (child instanceof HTMLOptGroupElement) {
      if (child.hidden) continue;
      items.push({ kind: "group", label: child.label, groupIndex: groupIndex++ });
      for (const opt of Array.from(child.children)) {
        if (opt instanceof HTMLOptionElement && !opt.hidden) {
          items.push({
            kind: "option",
            value: opt.value,
            label: opt.label || opt.textContent?.trim() || opt.value,
            disabled: child.disabled || opt.disabled,
            optionIndex: optionIndex++,
          });
        }
      }
    } else if (child instanceof HTMLOptionElement && !child.hidden) {
      items.push({
        kind: "option",
        value: child.value,
        label: child.label || child.textContent?.trim() || child.value,
        disabled: child.disabled,
        optionIndex: optionIndex++,
      });
    }
  }
  return items;
}

export function commitSelectValue(select: HTMLSelectElement, value: string): void {
  if (select.value === value) return;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  if (setter) {
    setter.call(select, value);
  } else {
    select.value = value;
  }
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function computeMenuCoords(select: HTMLSelectElement, estimatedHeight: number): MenuCoords {
  const rect = select.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(Math.max(rect.width, 196), Math.max(180, vw - VIEWPORT_MARGIN * 2));
  const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, vw - width - VIEWPORT_MARGIN));
  const spaceBelow = Math.max(0, vh - rect.bottom - MENU_GAP - VIEWPORT_MARGIN);
  const spaceAbove = Math.max(0, rect.top - MENU_GAP - VIEWPORT_MARGIN);
  const above = spaceBelow < Math.min(estimatedHeight, 200) && spaceAbove > spaceBelow;
  const maxHeight = Math.max(120, Math.min(MAX_MENU_HEIGHT, above ? spaceAbove : spaceBelow));
  const height = Math.min(estimatedHeight, maxHeight);
  const top = above
    ? Math.max(VIEWPORT_MARGIN, rect.top - MENU_GAP - height)
    : Math.min(vh - VIEWPORT_MARGIN - 80, rect.bottom + MENU_GAP);
  return { top, left, width, maxHeight, above };
}

/**
 * Replaces the OS-native <select> popup (such as macOS Aqua menus) with a themed Orbit popover
 * while keeping the real <select> in the DOM for accessibility, forms, and Playwright tests.
 */
export function SelectMenuHost() {
  const [open, setOpen] = useState<OpenSelectState | null>(null);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const [filter, setFilter] = useState("");
  const [highlighted, setHighlighted] = useState<number>(-1);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const openRef = useRef<OpenSelectState | null>(null);
  const highlightedRef = useRef<number>(-1);
  const listId = useId();

  openRef.current = open;
  highlightedRef.current = highlighted;

  const allOptions = useMemo(
    () => (open ? open.items.filter((item): item is OptionItem => item.kind === "option") : []),
    [open],
  );
  const showSearch = allOptions.length >= SEARCH_THRESHOLD;

  const visibleItems = useMemo(() => {
    if (!open) return [];
    const needle = filter.trim().toLowerCase();
    if (!needle) return open.items;
    const filtered: MenuItem[] = [];
    let pendingGroup: GroupItem | null = null;
    for (const item of open.items) {
      if (item.kind === "group") {
        pendingGroup = item;
        continue;
      }
      if (item.label.toLowerCase().includes(needle) || item.value.toLowerCase().includes(needle)) {
        if (pendingGroup) {
          filtered.push(pendingGroup);
          pendingGroup = null;
        }
        filtered.push(item);
      }
    }
    return filtered;
  }, [open, filter]);

  const enabledVisible = useMemo(
    () =>
      visibleItems.filter((item): item is OptionItem => item.kind === "option" && !item.disabled),
    [visibleItems],
  );
  const enabledVisibleRef = useRef<OptionItem[]>([]);
  enabledVisibleRef.current = enabledVisible;

  const closeMenu = useCallback((restoreFocus = false) => {
    const current = openRef.current;
    if (current) {
      current.select.removeAttribute("data-select-open");
      if (restoreFocus && current.select.isConnected) {
        current.select.focus({ preventScroll: true });
      }
    }
    setOpen(null);
    setCoords(null);
    setFilter("");
    setHighlighted(-1);
  }, []);

  const openForSelect = useCallback((select: HTMLSelectElement) => {
    const prev = openRef.current;
    if (prev && prev.select !== select) {
      prev.select.removeAttribute("data-select-open");
    }
    const items = extractSelectItems(select);
    const options = items.filter((item): item is OptionItem => item.kind === "option");
    const selectedOpt = options.find((opt) => opt.value === select.value && !opt.disabled);
    const firstEnabled = options.find((opt) => !opt.disabled);
    const estimated =
      Math.min(options.length, 8) * 36 + (options.length >= SEARCH_THRESHOLD ? 48 : 0) + 14;
    select.setAttribute("data-select-open", "true");
    setFilter("");
    setHighlighted(selectedOpt?.optionIndex ?? firstEnabled?.optionIndex ?? -1);
    setCoords(computeMenuCoords(select, estimated));
    setOpen({
      select,
      items,
      selectedValue: select.value,
    });
  }, []);

  const choose = useCallback(
    (option: OptionItem) => {
      const current = openRef.current;
      if (!current || option.disabled) return;
      const target = current.select;
      closeMenu(true);
      commitSelectValue(target, option.value);
    },
    [closeMenu],
  );

  // Sync position after menu mounts or filtered item count changes.
  useLayoutEffect(() => {
    if (!open) return;
    if (!open.select.isConnected) {
      closeMenu(false);
      return;
    }
    const menuEl = menuRef.current;
    const fallbackHeight = Math.min(Math.max(visibleItems.length, 1), 8) * 36 + 14;
    const estimated = menuEl ? Math.min(menuEl.scrollHeight + 2, MAX_MENU_HEIGHT) : fallbackHeight;
    setCoords(computeMenuCoords(open.select, estimated));
  }, [open, visibleItems.length, closeMenu]);

  // Keep the menu anchored if async data loads or collapsible sections shift the trigger.
  useEffect(() => {
    if (!open) return;
    let raf = 0;
    let last: { top: number; left: number; width: number } | null = null;
    const tick = () => {
      if (!open.select.isConnected) {
        closeMenu(false);
        return;
      }
      const rect = open.select.getBoundingClientRect();
      if (
        !last ||
        Math.abs(rect.top - last.top) > 0.5 ||
        Math.abs(rect.left - last.left) > 0.5 ||
        Math.abs(rect.width - last.width) > 0.5
      ) {
        last = { top: rect.top, left: rect.left, width: rect.width };
        if (rect.bottom < 0 || rect.top > window.innerHeight) {
          closeMenu(false);
          return;
        }
        const menuEl = menuRef.current;
        const estimated = menuEl ? Math.min(menuEl.scrollHeight + 2, MAX_MENU_HEIGHT) : 240;
        setCoords(computeMenuCoords(open.select, estimated));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [open, closeMenu]);

  useEffect(() => {
    if (!open) return;
    if (showSearch) {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, [open, showSearch]);

  useEffect(() => {
    if (!open || highlighted < 0) return;
    const activeEl = menuRef.current?.querySelector<HTMLElement>(
      `[data-option-index="${highlighted}"]`,
    );
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [open, highlighted]);

  // Keep highlight valid when search query filters options.
  useEffect(() => {
    if (!open) return;
    if (!enabledVisible.length) {
      setHighlighted(-1);
      return;
    }
    if (!enabledVisible.some((opt) => opt.optionIndex === highlightedRef.current)) {
      setHighlighted(enabledVisible[0]?.optionIndex ?? -1);
    }
  }, [open, enabledVisible]);

  // Global document listeners for intercepting <select> activation and closing cleanly.
  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (menuRef.current && target instanceof Node && menuRef.current.contains(target)) {
        return;
      }
      if (isEnhanceableSelect(target)) {
        event.preventDefault();
        if (openRef.current?.select === target) {
          closeMenu(true);
        } else {
          target.focus({ preventScroll: true });
          openForSelect(target);
        }
        return;
      }
      if (openRef.current) {
        closeMenu(false);
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const current = openRef.current;
      if (!current) {
        const active = document.activeElement;
        if (!isEnhanceableSelect(active)) return;
        if (
          event.key === " " ||
          event.key === "Enter" ||
          event.key === "ArrowDown" ||
          event.key === "ArrowUp"
        ) {
          event.preventDefault();
          openForSelect(active);
        }
        return;
      }

      const list = enabledVisibleRef.current;
      const inSearch =
        event.target instanceof HTMLInputElement &&
        menuRef.current?.contains(event.target) === true;

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        return;
      }
      if (event.key === "Tab") {
        closeMenu(false);
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!list.length) return;
        const pos = list.findIndex((opt) => opt.optionIndex === highlightedRef.current);
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          pos < 0 ? (delta > 0 ? 0 : list.length - 1) : (pos + delta + list.length) % list.length;
        setHighlighted(list[nextIdx]?.optionIndex ?? -1);
        return;
      }
      if (event.key === "Home" && !inSearch) {
        event.preventDefault();
        if (list[0]) setHighlighted(list[0].optionIndex);
        return;
      }
      if (event.key === "End" && !inSearch) {
        event.preventDefault();
        const last = list[list.length - 1];
        if (last) setHighlighted(last.optionIndex);
        return;
      }
      if (event.key === "Enter" || (event.key === " " && !inSearch)) {
        event.preventDefault();
        const selected = list.find((opt) => opt.optionIndex === highlightedRef.current);
        if (selected) {
          choose(selected);
        } else {
          closeMenu(true);
        }
        return;
      }
      if (
        !inSearch &&
        event.key.length === 1 &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        const ch = event.key.toLowerCase();
        const match = list.find((opt) => opt.label.toLowerCase().startsWith(ch));
        if (match) setHighlighted(match.optionIndex);
      }
    };

    const onScrollOrResize = (event: Event) => {
      const current = openRef.current;
      if (!current) return;
      if (
        event.type === "scroll" &&
        event.target instanceof Node &&
        menuRef.current?.contains(event.target)
      ) {
        return;
      }
      if (!current.select.isConnected) {
        closeMenu(false);
        return;
      }
      const rect = current.select.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        closeMenu(false);
        return;
      }
      const estimated = menuRef.current
        ? Math.min(menuRef.current.scrollHeight + 2, MAX_MENU_HEIGHT)
        : 240;
      setCoords(computeMenuCoords(current.select, estimated));
    };

    const onWindowBlur = () => {
      if (openRef.current) closeMenu(false);
    };

    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("blur", onWindowBlur);
      openRef.current?.select.removeAttribute("data-select-open");
    };
  }, [choose, closeMenu, openForSelect]);

  if (!open || !coords) return null;

  const portalHost = open.select.closest("dialog") ?? document.body;

  return createPortal(
    <div
      ref={menuRef}
      className={`orbit-select-menu${coords.above ? " is-above" : ""}`}
      style={{
        top: coords.top,
        left: coords.left,
        width: coords.width,
        maxHeight: coords.maxHeight,
      }}
    >
      {showSearch && (
        <div className="orbit-select-search">
          <IconSearch size={14} />
          <input
            ref={searchRef}
            type="search"
            aria-label="Filter dropdown options"
            placeholder="Filter options…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
      )}
      <div id={listId} className="orbit-select-list" role="listbox" aria-label="Dropdown options">
        {visibleItems.length === 0 ? (
          <div className="orbit-select-empty">No matching options</div>
        ) : (
          visibleItems.map((item) => {
            if (item.kind === "group") {
              return (
                <div
                  key={`g-${item.groupIndex}-${item.label}`}
                  className="orbit-select-group"
                  role="presentation"
                >
                  {item.label}
                </div>
              );
            }
            const isSelected = item.value === open.selectedValue;
            const isHighlighted = item.optionIndex === highlighted;
            return (
              <button
                key={`o-${item.optionIndex}-${item.value}`}
                type="button"
                role="option"
                aria-selected={isSelected}
                aria-disabled={item.disabled || undefined}
                disabled={item.disabled}
                data-option-index={item.optionIndex}
                className={`orbit-select-opt${isSelected ? " is-selected" : ""}${isHighlighted ? " is-highlighted" : ""}${item.disabled ? " is-disabled" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => {
                  if (!item.disabled) setHighlighted(item.optionIndex);
                }}
                onClick={() => choose(item)}
              >
                <span className="orbit-select-opt-label" title={item.label}>
                  {item.label}
                </span>
                {isSelected && (
                  <span className="orbit-select-check" aria-hidden="true">
                    <IconCheck size={14} />
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>
    </div>,
    portalHost,
  );
}
