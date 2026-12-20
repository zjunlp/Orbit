// Product support facts, not a second registry or a record of this machine's experiments.
// One file per benchmark family under this directory; add a family by adding a file and a line here.
import { SupportedBenchmark } from "../../../contracts/index.ts";
import { type Discovery, registrationLinks } from "./registrations.ts";

export { matchesIntegration, matchesListing } from "./registrations.ts";

import { agentdojo } from "./agentdojo.ts";
import { appworld } from "./appworld.ts";
import { asiBench } from "./asi-bench.ts";
import { automationbench } from "./automationbench.ts";
import { behavior1k } from "./behavior-1k.ts";
import { bfcl } from "./bfcl.ts";
import { bigym2 } from "./bigym2.ts";
import { calvin } from "./calvin.ts";
import { chartography } from "./chartography.ts";
import { chores } from "./chores.ts";
import { cliport } from "./cliport.ts";
import { colosseumV2 } from "./colosseum-v2.ts";
import { cuaBench } from "./cua-bench.ts";
import { ebNavigation } from "./eb-navigation.ts";
import { embodiedClbench } from "./embodied-clbench.ts";
import { embodiedFirstExam } from "./embodied-first-exam.ts";
import { embodiedlab } from "./embodiedlab.ts";
import { financebench } from "./financebench.ts";
import { frontiersweV2 } from "./frontierswe-v2.ts";
import { healthbench } from "./healthbench.ts";
import { hle } from "./hle.ts";
import { hssdOv } from "./hssd-ov.ts";
import { humaneval } from "./humaneval.ts";
import { lawbench } from "./lawbench.ts";
import { legalbench } from "./legalbench.ts";
import { libero } from "./libero.ts";
import { liberoMem } from "./libero-mem.ts";
import { liberoPlus } from "./libero-plus.ts";
import { liberoPro } from "./libero-pro.ts";
import { longds } from "./longds.ts";
import { longmemeval } from "./longmemeval.ts";
import { maniskill3 } from "./maniskill3.ts";
import { metaworld } from "./metaworld.ts";
import { minif2f } from "./minif2f.ts";
import { miniwob } from "./miniwob.ts";
import { mmau } from "./mmau.ts";
import { mobileworld } from "./mobileworld.ts";
import { molmospaces } from "./molmospaces.ts";
import { onlineMind2web } from "./online-mind2web.ts";
import { osworld } from "./osworld.ts";
import { posttrainbench } from "./posttrainbench.ts";
import { researchclawbench } from "./researchclawbench.ts";
import { rlbench } from "./rlbench.ts";
import { rleBench } from "./rle-bench.ts";
import { robocasaV02 } from "./robocasa-v02.ts";
import { robocasa365 } from "./robocasa365.ts";
import { robodojo } from "./robodojo.ts";
import { robolab } from "./robolab.ts";
import { robomimic } from "./robomimic.ts";
import { robomme } from "./robomme.ts";
import { robotagentbench } from "./robotagentbench.ts";
import { robotwin } from "./robotwin.ts";
import { simplerEnv } from "./simpler-env.ts";
import { swebench } from "./swebench.ts";
import { tau2Bench } from "./tau2-bench.ts";
import { terminalBench21 } from "./terminal-bench-2-1.ts";
import { terminalBench4 } from "./terminal-bench-4.ts";
import { terminalBenchScience } from "./terminal-bench-science.ts";
import { textarena } from "./textarena.ts";
import { vimaBench } from "./vima-bench.ts";
import { vlaArena } from "./vla-arena.ts";
import { vlabench } from "./vlabench.ts";
import { wandr } from "./wandr.ts";
import { webvoyager } from "./webvoyager.ts";

const definitions: Omit<SupportedBenchmark, "registrationNames">[] = [
  minif2f,
  swebench,
  appworld,
  agentdojo,
  automationbench,
  behavior1k,
  robotagentbench,
  frontiersweV2,
  wandr,
  chartography,
  hle,
  humaneval,
  financebench,
  healthbench,
  longmemeval,
  legalbench,
  lawbench,
  mmau,
  asiBench,
  longds,
  researchclawbench,
  posttrainbench,
  bfcl,
  tau2Bench,
  terminalBenchScience,
  terminalBench21,
  terminalBench4,
  textarena,
  embodiedFirstExam,
  rleBench,
  embodiedClbench,
  embodiedlab,
  miniwob,
  webvoyager,
  onlineMind2web,
  cuaBench,
  mobileworld,
  osworld,
  libero,
  liberoMem,
  liberoPlus,
  vlabench,
  simplerEnv,
  robocasaV02,
  robocasa365,
  robotwin,
  maniskill3,
  rlbench,
  metaworld,
  calvin,
  robomimic,
  robomme,
  vimaBench,
  molmospaces,
  colosseumV2,
  vlaArena,
  liberoPro,
  robodojo,
  robolab,
  bigym2,
  cliport,
  ebNavigation,
  chores,
  hssdOv,
];

const SUPPORTED = definitions.map((entry) =>
  SupportedBenchmark.parse({ ...entry, registrationNames: [] }),
);

for (const family of SUPPORTED) {
  const ids = new Set(family.integrations.map((integration) => integration.id));
  if (
    ids.has(undefined) ||
    ids.size !== family.integrations.length ||
    family.integrations.filter((route) => route.preparation === "family").length !== 1
  )
    throw new Error(`Invalid integration IDs or default recipe for ${family.id}`);
}

/** Local registrations never change product support, protocol or verification facts. */
export function supportedBenchmarks(entries: Discovery[]): SupportedBenchmark[] {
  const byFamily = new Map<string, Map<string, string | undefined>>();
  for (const entry of entries) {
    for (const [family, integration] of registrationLinks(entry)) {
      const registrations = byFamily.get(family) ?? new Map<string, string | undefined>();
      registrations.set(entry.benchmark.name, integration);
      byFamily.set(family, registrations);
    }
  }
  const supported = structuredClone(SUPPORTED);
  for (const family of supported) {
    const links = byFamily.get(family.id);
    family.registrationNames = [...(links?.keys() ?? [])].sort();
    for (const route of family.integrations) {
      route.suites ??= [...family.suites];
      route.registrationNames = family.registrationNames.filter(
        (name) => family.integrations.length === 1 || links?.get(name) === route.id,
      );
    }
  }
  return supported;
}
