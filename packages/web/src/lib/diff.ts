// Parser for Orbit's git diff --binary snapshots. Keep character offsets, not a
// React row or a separate string for every line of a multi-megabyte patch.
interface Hunk {
  header: string;
  old: number;
  next: number;
  offsets: number[];
}
export interface DiffFile {
  oldPath: string;
  newPath: string;
  status: "added" | "deleted" | "modified" | "renamed";
  binary: boolean;
  hunks: Hunk[];
  additions: number;
  deletions: number;
  lines: number;
  longLines?: boolean;
  incomplete?: boolean;
}

export const diffLineLimit = 4096;

const escapes: Record<string, string> = {
  a: "\x07",
  b: "\b",
  t: "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\",
};
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
// Git quotes UTF-8 bytes as octal escapes, including in rename and binary headers.
function unquote(path: string) {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  return path.slice(1, -1).replace(/(?:\\[0-3][0-7]{2})+|\\[abtnvfr"\\]/g, (value) => {
    if (value.length === 2) return escapes[value[1] as string] as string;
    const bytes = new Uint8Array(value.length / 4);
    for (let i = 0; i < bytes.length; i++)
      bytes[i] = Number.parseInt(value.slice(i * 4 + 1, i * 4 + 4), 8);
    return decoder.decode(bytes);
  });
}
const strip = (path: string) => unquote(path.split("\t", 1)[0] ?? "").replace(/^[ab]\//, "");

export function parseDiff(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let f: DiffFile | undefined;
  let h: Hunk | undefined;
  for (let start = 0, end = 0; start < patch.length; start = end + 1) {
    end = patch.indexOf("\n", start);
    if (end < 0) end = patch.length;
    const prefix = patch[start];
    if (h && f && (prefix === "+" || prefix === "-" || prefix === " ")) {
      h.offsets.push(start);
      f.lines++;
      if (end - start - 1 > diffLineLimit) f.longLines = true;
      if (prefix === "+") f.additions++;
      else if (prefix === "-") f.deletions++;
      continue;
    }
    const line = patch.slice(start, end);
    if (line.startsWith("diff --git ")) {
      const paths = /^diff --git ("?a\/.+?) ("?b\/.+)$/.exec(line);
      f = {
        oldPath: paths ? strip(paths[1] as string) : "",
        newPath: paths ? strip(paths[2] as string) : "",
        status: "modified",
        binary: false,
        hunks: [],
        additions: 0,
        deletions: 0,
        lines: 0,
      };
      files.push(f);
      h = undefined;
      continue;
    }
    if (!f) continue;
    if (line.startsWith("new file mode")) f.status = "added";
    else if (line.startsWith("deleted file mode")) f.status = "deleted";
    else if (line.startsWith("rename from ")) {
      f.status = "renamed";
      f.oldPath = unquote(line.slice(12));
    } else if (line.startsWith("rename to ")) f.newPath = unquote(line.slice(10));
    else if (line.startsWith("--- ")) {
      const path = strip(line.slice(4));
      if (path !== "/dev/null") f.oldPath = path;
    } else if (line.startsWith("+++ ")) {
      const path = strip(line.slice(4));
      if (path !== "/dev/null") f.newPath = path;
    } else if (line.startsWith("GIT binary patch") || line.startsWith("Binary files")) {
      f.binary = true;
    } else if (line.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (!m || !Number.isSafeInteger(Number(m[1])) || !Number.isSafeInteger(Number(m[2]))) {
        f.incomplete = true;
        h = undefined;
        continue;
      }
      h = { header: line, old: Number(m[1]), next: Number(m[2]), offsets: [] };
      f.hunks.push(h);
    }
  }
  return files.filter((file) => (file.status === "deleted" ? file.oldPath : file.newPath));
}

export interface DiffLine {
  type: "add" | "del" | "ctx";
  text: string;
  old: number | null;
  new: number | null;
}
interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

export const diffPageSize = 200;

/** Pair entire removal/addition blocks before taking a page, including at page boundaries. */
export function diffPage(patch: string, file: DiffFile, split: boolean, page: number) {
  const start = (page - 1) * diffPageSize;
  const end = start + diffPageSize;
  const hunks: { header: string; rows: SplitRow[] }[] = [];
  let count = 0;
  for (const h of file.hunks) {
    const rows: SplitRow[] = [];
    const offsets = h.offsets;
    const text = (i: number) => {
      const from = offsets[i] as number;
      const until = patch.indexOf("\n", from);
      const line = patch.slice(from + 1, until < 0 ? undefined : until);
      return line.length <= diffLineLimit ? line : `${line.slice(0, diffLineLimit)}…`;
    };
    let old = h.old;
    let next = h.next;
    let i = 0;
    while (i < offsets.length) {
      if (patch[offsets[i] as number] === " ") {
        if (count >= start && count < end) {
          const line: DiffLine = { type: "ctx", old, new: next, text: text(i) };
          rows.push({ left: line, right: line });
        }
        count++;
        old++;
        next++;
        i++;
        continue;
      }
      const first = i;
      while (i < offsets.length && patch[offsets[i] as number] === "-") i++;
      const added = i;
      while (i < offsets.length && patch[offsets[i] as number] === "+") i++;
      const deletions = added - first;
      const additions = i - added;
      const rightStart = split ? 0 : deletions;
      const size = Math.max(deletions, rightStart + additions);
      for (let j = Math.max(0, start - count); j < Math.min(size, end - count); j++) {
        const k = j - rightStart;
        rows.push({
          left:
            j < deletions ? { type: "del", text: text(first + j), old: old + j, new: null } : null,
          right:
            k >= 0 && k < additions
              ? { type: "add", text: text(added + k), old: null, new: next + k }
              : null,
        });
      }
      count += size;
      old += deletions;
      next += additions;
    }
    if (rows.length) hunks.push({ header: h.header, rows });
  }
  return { hunks, count };
}
