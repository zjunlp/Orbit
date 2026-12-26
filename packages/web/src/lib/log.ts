// Log text processing: split into display lines, collapse carriage-return progress bars,
// classify Orbit system lines and likely errors.

import type { LogChunk } from "@zjunlp/orbit/contracts";
import Anser from "anser";

/** A withheld live tail must wait for the next poll, even when the file has more bytes. */
export function canReadMoreLogs(chunk: LogChunk): boolean {
  return chunk.next > chunk.offset && chunk.next < chunk.size;
}

export interface LogLine {
  /** 1-based line number. */
  n: number;
  /** Raw text with ANSI codes (after \r collapse). */
  raw: string;
  /** Plain text for search. */
  plain: string;
  kind: "sys" | "err" | "out";
  clipped?: boolean;
}

const ERR_RE =
  /\b(error|exception|traceback|fatal|panic|killed|out of memory|oom|cuda error|segmentation fault)\b/i;
const SYS_RE = /^\[orbit\]/;

/** Keep only what a terminal would show for a line that redraws itself with \r. */
export function collapseCR(line: string): string {
  if (!line.includes("\r")) return line;
  const parts = line.split("\r").filter((p) => p.length > 0);
  return parts[parts.length - 1] ?? "";
}

export function stripAnsi(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

export function toLines(text: string, startN = 1): LogLine[] {
  const parts = text.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts.map((p, i) => {
    const raw = collapseCR(p);
    const plain = stripAnsi(raw);
    const kind = SYS_RE.test(plain) ? "sys" : ERR_RE.test(plain) ? "err" : "out";
    return { n: startN + i, raw, plain, kind };
  });
}

export interface Span {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

/** Return null to render the searchable plain text for extremely dense terminal formatting. */
export function ansiSpans(raw: string): Span[] | null {
  if (!raw.includes("\x1b")) return [{ text: raw }];
  let escapes = 0;
  for (let i = raw.indexOf("\x1b"); i >= 0; i = raw.indexOf("\x1b", i + 1))
    if (++escapes > 128) return null;
  return Anser.ansiToJson(raw, { json: true, remove_empty: true, use_classes: false }).map((c) => {
    const d = c.decorations ?? [];
    return {
      text: c.content,
      fg: c.fg ? `rgb(${c.fg})` : undefined,
      bg: c.bg ? `rgb(${c.bg})` : undefined,
      bold: d.includes("bold"),
      dim: d.includes("dim"),
      italic: d.includes("italic"),
      underline: d.includes("underline"),
    };
  });
}

export const MAX_LOG_CHARS = 8 * 1024 * 1024;
export const MAX_LOG_LINES = 100_000;
export const MAX_LOG_LINE_CHARS = 16 * 1024;

export interface LogBuffer {
  lines: LogLine[];
  partial: string;
  partialClipped: boolean;
  /** UTF-16 code units retained in complete lines, counting raw and searchable text. */
  characters: number;
  dropped: number;
  nextN: number;
  clipped: boolean;
}

export function emptyLogBuffer(partialClipped = false): LogBuffer {
  return {
    lines: [],
    partial: "",
    partialClipped,
    characters: 0,
    dropped: 0,
    nextN: 1,
    clipped: partialClipped,
  };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
function lineTail(text: string, inherited: boolean, partial = false) {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\r") end--;
  const from = end > 0 ? text.lastIndexOf("\r", end - 1) + 1 : 0;
  const carriage = partial && end < text.length ? "\r" : "";
  let start = Math.max(from, end - MAX_LOG_LINE_CHARS + carriage.length);
  const clipped = (from === 0 && inherited) || start > from;
  // A tail must not start in the middle of a surrogate pair.
  if (start > from && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start++;
  // Copy retained text so a tiny slice cannot keep an entire source chunk alive.
  const raw = decoder.decode(encoder.encode(text.slice(start, end))) + carriage;
  return { raw, clipped };
}

/** Append a source chunk while bounding text, line objects and unfinished lines. */
export function appendLogBuffer(previous: LogBuffer, incoming: string): LogBuffer {
  if (!incoming) return previous;
  const text = previous.partial + incoming;
  const cut = text.lastIndexOf("\n");
  let complete = 0;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) complete++;
  const partial = lineTail(text.slice(cut + 1), cut < 0 && previous.partialClipped, true);
  const partialChars = partial.raw.length * 2;
  const maxLines = MAX_LOG_LINES - (partial.raw ? 1 : 0);
  const added: LogLine[] = [];
  let addedChars = 0;
  let clipped = previous.clipped || partial.clipped;
  let end = cut;
  while (end >= 0 && added.length < maxLines) {
    const before = end > 0 ? text.lastIndexOf("\n", end - 1) : -1;
    const tail = lineTail(text.slice(before + 1, end), before < 0 && previous.partialClipped);
    const plain = stripAnsi(tail.raw);
    const characters = tail.raw.length + plain.length;
    if (addedChars + characters + partialChars > MAX_LOG_CHARS) break;
    added.push({
      n: previous.nextN + complete - added.length - 1,
      raw: tail.raw,
      plain,
      kind: SYS_RE.test(plain) ? "sys" : ERR_RE.test(plain) ? "err" : "out",
      clipped: tail.clipped,
    });
    addedChars += characters;
    clipped ||= tail.clipped;
    end = before;
  }
  added.reverse();
  let remove = complete > added.length ? previous.lines.length : 0;
  let characters = (remove ? 0 : previous.characters) + addedChars;
  while (
    remove < previous.lines.length &&
    (previous.lines.length - remove + added.length > maxLines ||
      characters + partialChars > MAX_LOG_CHARS)
  ) {
    const line = previous.lines[remove] as LogLine;
    characters -= line.raw.length + line.plain.length;
    remove++;
  }
  return {
    lines: remove || added.length ? previous.lines.slice(remove).concat(added) : previous.lines,
    partial: partial.raw,
    partialClipped: partial.clipped,
    characters,
    dropped: previous.dropped + remove + complete - added.length,
    nextN: previous.nextN + complete,
    clipped,
  };
}

const TAIL_BYTES = 64 * 1024;
const HISTORY_BYTES = 48 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

export interface LogWindow extends LogBuffer {
  next: number;
  size: number;
  start: number;
  eof: boolean;
  loaded: boolean;
  revision?: string;
  resets: number;
  tail: boolean;
  /** The displayed tail remains the live cursor if the reader cancels a history request. */
  catchUp?: LogWindow;
  /** Number of earlier lines added ahead of the tail's original line keys. */
  prepended: number;
}

export function initialLog(tail: boolean): LogWindow {
  return {
    ...emptyLogBuffer(),
    next: tail ? -TAIL_BYTES : -HISTORY_BYTES,
    size: 0,
    start: 0,
    eof: false,
    loaded: false,
    resets: 0,
    tail,
    prepended: 0,
  };
}

export function expandLog(s: LogWindow): LogWindow {
  if (!s.tail) return s;
  return {
    ...initialLog(false),
    next: s.loaded && s.size <= HISTORY_BYTES ? 0 : -HISTORY_BYTES,
    revision: s.revision,
    resets: s.resets,
    catchUp: s.loaded ? s : undefined,
  };
}

export function logReadLimit(s: LogWindow): number {
  if (s.tail && !s.loaded) return TAIL_BYTES;
  // Stop precisely at the old cursor before reading newly appended output.
  return s.catchUp && s.next >= 0 ? Math.min(CHUNK_BYTES, s.catchUp.next - s.next) : CHUNK_BYTES;
}

export function advanceLog(s: LogWindow, c: LogChunk): LogWindow {
  if (
    c.reset ||
    c.size < Math.max(s.next, s.catchUp?.next ?? 0) ||
    (s.revision !== undefined && c.revision !== undefined && s.revision !== c.revision)
  ) {
    return {
      ...initialLog(s.tail),
      revision: c.revision,
      resets: s.resets + Number(!!s.catchUp || (s.loaded && s.size > 0)),
    };
  }
  if (
    s.loaded &&
    !c.text &&
    s.next === c.next &&
    s.size === c.size &&
    s.eof === c.eof &&
    s.revision === c.revision
  )
    return s;

  const start = s.loaded ? s.start : c.offset;
  const buffer = appendLogBuffer(!s.loaded && start ? emptyLogBuffer(true) : s, c.text);
  return {
    ...buffer,
    start,
    next: c.next,
    size: c.size,
    revision: c.revision,
    resets: s.resets,
    eof: c.eof,
    loaded: true,
    tail: s.tail && start > 0,
    catchUp: s.catchUp && c.next < s.catchUp.next ? s.catchUp : undefined,
    prepended: c.next === s.catchUp?.next ? buffer.nextN - s.catchUp.nextN : s.prepended,
  };
}
