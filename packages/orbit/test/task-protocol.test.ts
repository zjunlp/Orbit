import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TaskRequest, TaskResult } from "../src/contracts/index.ts";

it("keeps Python task artifacts compatible with the shared contracts", () => {
  const python = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      `
import json,sys,tempfile
sys.path.insert(0, sys.argv[1])
from orbit_tasks import TaskClient
from orbit_tasks.protocol import digest,encode
with tempfile.TemporaryDirectory() as root:
    client=TaskClient(project='/tmp/source',work_root=root,orbit=sys.argv[2:])
    ticket=client.prepare(adapter='example',worker='example:run',payload={'native':'中文'},
      context={'experiment_id':'e','evaluation_id':'v','task_id':'t','attempt':'1','round':0})
    request=ticket.read()['request']
    print(json.dumps({'request':request,'result':{'schema':'orbit.task-result/1','run_id':'r',
      'request_id':request['request_id'],'input_sha256':digest(encode(request)),
      'adapter':request['adapter'],'context':request['context'],'status':'completed',
      'result':{'invalid':{'stage':'native verifier'}},'error':None}}))
`,
      join(import.meta.dirname, "../assets/python"),
      process.execPath,
      join(import.meta.dirname, "../src/bin.ts"),
    ],
    { encoding: "utf8" },
  );
  expect(python.status, python.stderr).toBe(0);
  const values = JSON.parse(python.stdout);
  expect(TaskRequest.parse(values.request).payload).toEqual({ native: "中文" });
  expect(TaskResult.parse(values.result).status).toBe("completed");
  expect(TaskResult.safeParse({ ...values.result, status: "error" }).success).toBe(false);
});
