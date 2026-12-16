import type { ReactNode } from "react";

/**
 * Secondary and destructive page actions, kept out of the header until asked for. Closes on
 * Escape, on focus leaving the menu and after an action is chosen.
 */
export function MoreMenu({ children, label = "More" }: { children: ReactNode; label?: string }) {
  return (
    <details
      className="more-menu"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.currentTarget.open = false;
          e.currentTarget.querySelector("summary")?.focus();
        }
      }}
    >
      <summary className="btn">{label}</summary>
      <div
        className="more-menu-actions"
        onClickCapture={(e) => {
          if (e.target instanceof HTMLElement && e.target.closest("button,a"))
            e.currentTarget.closest("details")?.removeAttribute("open");
        }}
      >
        {children}
      </div>
    </details>
  );
}
