import type { SupportedBenchmark } from "../../contracts/index.ts";
import { checked, group, route, workspace } from "./shared.ts";

export const embodiedFirstExam: Omit<SupportedBenchmark, "registrationNames"> = {
  id: "embodied-first-exam",
  name: "Embodied First Exam",
  description:
    "Evaluate coding agents on embodied programming and interaction tasks packaged with their own simulators.",
  taxonomyGroups: [
    group("Embodied coding-agent tasks", {
      ...workspace,
      domains: ["robotics"],
      taskTypes: ["implementation"],
      world: ["controlled"],
      participants: [],
    }),
  ],
  integrations: [
    route(
      "Harbor format",
      "docs/tasks/20261104-p3-browsergym-efe.md",
      "Protocol 3.0 selects 951 mode directories for 481 core tasks. The resource monitor needs host namespaces. Network allowlists and licensed assets limit execution.",
    ),
  ],
  verification: checked(
    "Earlier MetaWorld+ calibration covers the prior protocol. Current core selection and instance materialization were checked on CPU. Full EFE execution and gateway parity remain unverified.",
    "docs/tasks/20261104-p6-mainline.md",
  ),
  suites: ["Privileged", "Standard", "Realtime"],
};
