import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SelectMenuHost } from "../src/components/SelectMenu.tsx";

const stylesCss = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const menuCss = readFileSync(new URL("../src/components/select-menu.css", import.meta.url), "utf8");

describe("SelectMenuHost", () => {
  it("renders safely on the server without throwing when closed", () => {
    expect(renderToStaticMarkup(<SelectMenuHost />)).toBe("");
  });

  it("styles all single-choice selects globally with custom trigger and open state", () => {
    expect(stylesCss).toContain("select:not([multiple]):not([size])");
    expect(stylesCss).toContain("-webkit-appearance: none;");
    expect(stylesCss).toContain('select.input[data-select-open="true"]');
    expect(stylesCss).toContain('[data-theme="light"] select.input[data-select-open="true"]');
  });

  it("defines themed custom dropdown popover rules for dark, light, and reduced motion", () => {
    expect(menuCss).toContain(".orbit-select-menu");
    expect(menuCss).toContain('[data-theme="light"] .orbit-select-menu');
    expect(menuCss).toContain(".orbit-select-opt.is-selected");
    expect(menuCss).toContain(".orbit-select-search");
    expect(menuCss).toContain("@media (prefers-reduced-motion: reduce)");
  });
});
