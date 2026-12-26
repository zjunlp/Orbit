import { join } from "node:path";
import { packageLayout } from "./package.ts";
import { readRegular } from "./safe-fs.ts";

declare const ORBIT_PACKAGE_VERSION: string | undefined;

export function readVersion(moduleFile?: string): string {
  try {
    const path = join(packageLayout(moduleFile).root, "package.json");
    const pkg = JSON.parse(readRegular(path, 256 * 1024));
    if (
      pkg.name === "@zjunlp/orbit" &&
      typeof pkg.version === "string" &&
      (typeof ORBIT_PACKAGE_VERSION === "undefined" || pkg.version === ORBIT_PACKAGE_VERSION) &&
      /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(pkg.version)
    )
      return pkg.version;
  } catch {
    // Do not include JSON excerpts or fall back to a neighbouring manifest.
  }
  throw new Error(
    "Cannot read the Orbit package version. Reinstall Orbit or rebuild this checkout.",
  );
}

declare const ORBIT_BUNDLED_VERSION: string | undefined;
export const VERSION: string =
  typeof ORBIT_BUNDLED_VERSION === "string" ? ORBIT_BUNDLED_VERSION : readVersion();
