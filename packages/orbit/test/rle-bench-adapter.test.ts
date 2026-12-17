import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { reviewContent } from "../src/bench/library/content.ts";
import { AdapterTasksResponse } from "../src/contracts/index.ts";

const directory = fileURLToPath(
  new URL("../../../examples/bench-adapters/rle-bench/", import.meta.url),
);

it("checks RLE native fault flags, source integrity and budget preservation with explicit fixtures", () => {
  execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", directory], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: "pipe",
  });
});

it("retains frozen inputs across RLE task ID translation and the native reference floor", async () => {
  const output = execFileSync(
    "python3",
    [
      "-B",
      "-c",
      `
import json,sys
from unittest.mock import patch
sys.path.insert(0,sys.argv[1])
import adapter
mapping={"task08":"task08", "task01/unique":"unique", "task02/shared":"task02/shared"}
native={"tasks":[{"id":i,"title":i,"supported":True,"reason":None,"tags":{}} for i in mapping.values()],
        "contentFiles":{"shared":[adapter.__file__],"tasks":{i: adapter.__file__ for i in mapping.values()}}}
with patch.object(adapter,"delegate",return_value=native), patch.object(adapter,"catalog",return_value=mapping):
    print(json.dumps(adapter.tasks({"benchmark":{"path":"/synthetic"}})))
`,
      directory,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  const result = AdapterTasksResponse.parse(JSON.parse(output));
  const ids = ["task08", "task01/unique", "task02/shared"];
  expect(result.tasks.map((task) => task.id)).toEqual(ids);
  const review = await reviewContent(result);
  expect(review.benchmarkContentIssue).toBeUndefined();
  expect(Object.keys(review.benchmarkContent?.tasks ?? {})).toEqual(ids);
  expect(result.capabilities?.identity?.id).toBe("rle-bench");
  expect(result.capabilities?.taxonomy?.domains).toEqual(["robotics"]);
  expect(result.capabilities?.calibration?.oracle).toEqual({ min: 0.64, max: 1 });
  expect(result.tasks[0]?.tags.evaluation).toBe("coding-agent-harness");
});
