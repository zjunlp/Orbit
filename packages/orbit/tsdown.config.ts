import { defineConfig } from "tsdown";
import manifest from "./package.json" with { type: "json" };

const entries = {
  cli: "src/bin.ts",
  "schedule-reader": "src/bench/schedule-reader.ts",
  contracts: "src/contracts/index.ts",
  naming: "src/contracts/naming.ts",
  metrics: "src/contracts/metrics.ts",
  "schedule-trace": "src/contracts/schedule-trace.ts",
  taxonomy: "src/contracts/taxonomy.ts",
  "plugin/dsh": "src/dsh.ts",
};

export default defineConfig({
  tsconfig: "tsconfig.build.json",
  entry: {
    ...entries,
    // Share the CLI's Harbor and contracts modules. The adapter is an executable only.
    "bench-assets/examples/bench-adapters/harbor-suites/adapter":
      "../../examples/bench-adapters/harbor-suites/adapter.ts",
  },
  format: "esm",
  platform: "node",
  target: "node24",
  define: { ORBIT_PACKAGE_VERSION: JSON.stringify(manifest.version) },
  dts: { entry: Object.values(entries) },
  clean: true,
});
