import { expect, it } from "vitest";
import {
  advanceLog,
  ansiSpans,
  appendLogBuffer,
  emptyLogBuffer,
  expandLog,
  initialLog,
  logReadLimit,
  MAX_LOG_CHARS,
  MAX_LOG_LINE_CHARS,
  MAX_LOG_LINES,
  toLines,
} from "../src/lib/log.ts";

it("starts small and reuses the tail as a numbered log when it contains the whole file", () => {
  const tail = initialLog(true);
  expect(tail.next).toBe(-64 * 1024);
  expect(logReadLimit(tail)).toBe(-tail.next);
  const complete = advanceLog(tail, { offset: 0, text: "one\n", next: 4, size: 4, eof: true });
  expect(complete.tail).toBe(false);
  expect(expandLog(complete)).toBe(complete);
  expect(initialLog(false).next).toBe(-48 * 1024 * 1024);
});

it("rebuilds retained lines up to the tail cursor before accepting later writes", () => {
  const tail = advanceLog(initialLog(true), {
    offset: 6,
    text: "new\n",
    next: 10,
    size: 10,
    eof: false,
    revision: "one",
  });
  const start = expandLog(tail);
  expect(start).toMatchObject({ next: 0, revision: "one", catchUp: { next: 10 } });
  expect(start.catchUp).toBe(tail);
  const partial = advanceLog(start, {
    offset: 0,
    text: "first\n",
    next: 6,
    size: 15,
    eof: false,
    revision: "one",
  });
  expect(partial.catchUp).toBe(tail);
  expect(logReadLimit(partial)).toBe(4);
  expect(expandLog(partial)).toBe(partial);
  const caughtUp = advanceLog(partial, {
    offset: 6,
    text: "new\n",
    next: 10,
    size: 15,
    eof: false,
    revision: "one",
  });
  expect(caughtUp.catchUp).toBeUndefined();
  expect(caughtUp.prepended).toBe(1);
  expect(caughtUp.lines.at(-1)?.n).toBe(tail.nextN - 1 + caughtUp.prepended);
  const live = advanceLog(caughtUp, {
    offset: 10,
    text: "more\n",
    next: 15,
    size: 15,
    eof: false,
    revision: "one",
  });
  expect(live.lines.map((line) => line.raw)).toEqual(["first", "new", "more"]);
  expect(
    advanceLog(live, { offset: 15, next: 15, text: "", size: 15, eof: false, revision: "one" }),
  ).toBe(live);
});

it("preserves ordinary terminal colors and bounds formatting on dense lines", () => {
  const alternating = "\x1b[31mred\x1b[34mblue";
  const regular = ansiSpans(alternating.repeat(64));
  expect(regular?.map((span) => span.text).join("")).toBe("redblue".repeat(64));
  expect(regular?.[0]?.fg).not.toBe(regular?.[1]?.fg);
  const dense = alternating.repeat(256);
  expect(ansiSpans(dense)).toBeNull();
  expect(toLines(dense)[0]?.plain).toBe("redblue".repeat(256));
});

it("discards incomplete history when the source changes or shrinks behind the tail", () => {
  const size = 52 * 1024 * 1024;
  const tail = advanceLog(initialLog(true), {
    offset: size - 4,
    text: "old\n",
    next: size,
    size,
    eof: true,
    revision: "one",
  });
  const start = expandLog(tail);
  expect(start.next).toBe(-48 * 1024 * 1024);
  for (const changes of [{ revision: "two" }, { size: size - 1 }, { reset: true }]) {
    const reset = advanceLog(start, {
      offset: 0,
      next: 1,
      size,
      text: "x",
      eof: false,
      ...changes,
    });
    expect(reset).toMatchObject({ loaded: false, lines: [], resets: 1, tail: false });
    expect(reset.catchUp).toBeUndefined();
  }
});

it("retains normal lines, split ANSI sequences, empty lines and carriage-return updates", () => {
  const chunks = [
    "[orbit] start\n\n\x1b[",
    "31merror\x1b[0m\n10%\r",
    "20%\r\r",
    "100%\r\n中文 🧪\n",
  ];
  let buffer = emptyLogBuffer();
  for (const chunk of chunks) buffer = appendLogBuffer(buffer, chunk);
  expect(buffer.lines.map(({ clipped: _, ...line }) => line)).toEqual(toLines(chunks.join("")));
  expect(buffer.partial).toBe("");
  expect(buffer.clipped).toBe(false);
  expect(buffer.dropped).toBe(0);
});

it("bounds a never-ending partial line and marks its eventual complete line without renumbering", () => {
  let buffer = emptyLogBuffer();
  for (let i = 0; i < 16; i++) {
    buffer = appendLogBuffer(buffer, "x".repeat(1024 * 1024));
    expect(buffer.partial.length).toBeLessThanOrEqual(MAX_LOG_LINE_CHARS);
    expect(buffer.lines).toHaveLength(0);
    expect(buffer.nextN).toBe(1);
  }
  buffer = appendLogBuffer(buffer, "LATEST 中文 🧪\nnext\n");
  expect(buffer.lines[0]?.raw).toMatch(/LATEST 中文 🧪$/);
  expect(buffer.lines[0]?.clipped).toBe(true);
  expect(buffer.lines[1]).toMatchObject({ n: 2, raw: "next", clipped: false });
  expect(buffer.nextN).toBe(3);
});

it("keeps continued text within the character budget while preserving source line numbers", () => {
  let buffer = emptyLogBuffer();
  const chunk = `${"x".repeat(1023)}\n`.repeat(1024);
  for (let i = 0; i < 24; i++) {
    buffer = appendLogBuffer(buffer, chunk);
    expect(buffer.characters + buffer.partial.length * 2).toBeLessThanOrEqual(MAX_LOG_CHARS);
  }
  expect(buffer.dropped).toBeGreaterThan(0);
  expect(buffer.lines[0]?.n).toBe(buffer.dropped + 1);
  expect(buffer.lines.at(-1)?.n).toBe(24 * 1024);
  expect(buffer.characters).toBe(
    buffer.lines.reduce((total, line) => total + line.raw.length + line.plain.length, 0),
  );
});

it("bounds a single huge batch and includes a partial line in the line-count limit", () => {
  let buffer = appendLogBuffer(emptyLogBuffer(), "\n".repeat(MAX_LOG_LINES * 5));
  expect(buffer.lines).toHaveLength(MAX_LOG_LINES);
  expect(buffer.dropped).toBe(MAX_LOG_LINES * 4);
  expect(buffer.lines[0]?.n).toBe(MAX_LOG_LINES * 4 + 1);
  expect(buffer.nextN).toBe(MAX_LOG_LINES * 5 + 1);
  buffer = appendLogBuffer(buffer, "TAIL");
  expect(buffer.lines.length + 1).toBe(MAX_LOG_LINES);
  expect(buffer.dropped).toBe(MAX_LOG_LINES * 4 + 1);
  buffer = appendLogBuffer(buffer, "\n");
  expect(buffer.lines).toHaveLength(MAX_LOG_LINES);
  expect(buffer.lines.at(-1)).toMatchObject({ n: MAX_LOG_LINES * 5 + 1, raw: "TAIL" });
});

it("evicts complete lines as a growing partial line consumes the shared text budget", () => {
  let buffer = appendLogBuffer(
    emptyLogBuffer(),
    `${"x".repeat(1024)}\n`.repeat(MAX_LOG_CHARS / 2048),
  );
  expect(buffer.characters).toBe(MAX_LOG_CHARS);
  buffer = appendLogBuffer(buffer, "y".repeat(MAX_LOG_LINE_CHARS * 2));
  expect(buffer.characters + buffer.partial.length * 2).toBeLessThanOrEqual(MAX_LOG_CHARS);
  expect(buffer.dropped).toBe(16);
  expect(buffer.partialClipped).toBe(true);
});

it("does not retain progress-bar history and keeps a trailing carriage return across chunks", () => {
  let buffer = appendLogBuffer(emptyLogBuffer(), "10%\r".repeat(100_000));
  expect(buffer.partial).toBe("10%\r");
  expect(buffer.partialClipped).toBe(false);
  buffer = appendLogBuffer(buffer, "20%\r");
  expect(buffer.partial).toBe("20%\r");
  buffer = appendLogBuffer(buffer, "100%\n");
  expect(buffer.lines[0]).toMatchObject({ raw: "100%", clipped: false });
});

it("clears a clipped partial marker when a carriage return replaces that line", () => {
  let buffer = appendLogBuffer(emptyLogBuffer(), "x".repeat(MAX_LOG_LINE_CHARS + 1));
  buffer = appendLogBuffer(buffer, "\rfinished\n");
  expect(buffer.lines[0]).toMatchObject({ raw: "finished", clipped: false });
});

it("preserves Unicode at a clipped boundary and does not remove a leading BOM", () => {
  let buffer = appendLogBuffer(
    emptyLogBuffer(),
    `🧪${"x".repeat(MAX_LOG_LINE_CHARS - 1)}\n\ufefftask\n`,
  );
  expect(buffer.lines[0]?.raw).toBe("x".repeat(MAX_LOG_LINE_CHARS - 1));
  expect(buffer.lines[0]?.raw).not.toContain("\ufffd");
  expect(buffer.lines[1]?.raw).toBe("\ufefftask");
  buffer = appendLogBuffer(buffer, `中文${"🧪".repeat(MAX_LOG_LINE_CHARS)}\n`);
  expect(buffer.lines.at(-1)?.raw).toBe("🧪".repeat(MAX_LOG_LINE_CHARS / 2));
});

it("marks the first partial source line when loading a tail without dropping its continuation", () => {
  let buffer = appendLogBuffer(emptyLogBuffer(true), "middle");
  buffer = appendLogBuffer(buffer, "-end\nwhole\n");
  expect(buffer.lines[0]).toMatchObject({ n: 1, raw: "middle-end", clipped: true });
  expect(buffer.lines[1]).toMatchObject({ n: 2, raw: "whole", clipped: false });
  expect(appendLogBuffer(buffer, "")).toBe(buffer);
  const reset = appendLogBuffer(emptyLogBuffer(), "replaced\n");
  expect(reset.lines[0]).toMatchObject({ n: 1, raw: "replaced", clipped: false });
  expect(reset.dropped).toBe(0);
  expect(reset.clipped).toBe(false);
});
