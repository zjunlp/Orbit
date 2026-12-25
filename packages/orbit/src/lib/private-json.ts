import { writePrivateFile } from "./safe-fs.ts";

export function writePrivateJson(file: string, value: unknown, indent = 2): void {
  writePrivateFile(file, `${JSON.stringify(value, null, indent)}\n`);
}
