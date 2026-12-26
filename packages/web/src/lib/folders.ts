export { type FolderNode, folderTree } from "@zjunlp/orbit/naming";

export const inFolder = (f: string, folder: string) =>
  folder === "" || f === folder || f.startsWith(`${folder}/`);

/** Same rule as the daemon's `Folder` schema; returns an error message or null. */
export function folderError(f: string): string | null {
  if (f === "") return null;
  if (f.length > 200) return "at most 200 characters";
  const ok = f.split("/").every((p) => /^[\p{L}\p{N}_.-]+$/u.test(p) && p !== "." && p !== "..");
  return ok ? null : "names of letters, digits, _ . - separated by /, e.g. rcb/noskills";
}
