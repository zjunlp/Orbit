import { defineConfig } from "tsdown";

export default defineConfig({
  tsconfig: "tsconfig.build.json",
  entry: {
    cli: "src/bin.ts",
    "schedule-reader": "src/bench/schedule-reader.ts",
    contracts: "src/contracts/index.ts",
    naming: "src/contracts/naming.ts",
    metrics: "src/contracts/metrics.ts",
    "schedule-trace": "src/contracts/schedule-trace.ts",
    taxonomy: "src/contracts/taxonomy.ts",
    "plugin/dsh": "src/dsh.ts",
  },
  format: "esm",
  platform: "node",
  target: "node24",
  dts: true,
  clean: true,
});
