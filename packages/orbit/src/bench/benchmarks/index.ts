// Product support facts, not a second registry or a record of this machine's experiments.
// One file per benchmark family under this directory; add a family by adding a file and a line here.
import { type CatalogEntry, SupportedBenchmark } from "../../contracts/index.ts";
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
const knownIds = new Set(SUPPORTED.map((entry) => entry.id));
const nativeProfiles: Record<string, string> = {
  "behavior1k-r1pro-native/1": "behavior-1k",
  "libero-panda-raw/1": "libero",
  "libero-mem-panda-raw/1": "libero-mem",
  "bigym2-g1-pitch/1": "bigym2",
  "bigym2-g1-no-pitch/1": "bigym2",
  "cliport-native-pick-place-rgbd/1": "cliport",
  "cliport-native-push-rgbd/1": "cliport",
  "cliport-native-demo-pick-place-rgbd/1": "cliport",
  "cliport-native-demo-push-rgbd/1": "cliport",
  "eb-navigation-projected/1": "eb-navigation",
  "eb-navigation-first-person/1": "eb-navigation",
  "chores-stretch-rgb/1": "chores",
  "hssd-ov-stretch-discrete/1": "hssd-ov",
  "robomme-panda-joint-angle/1": "robomme",
  "libero-plus-panda-raw/1": "libero-plus",
  "molmospaces-franka-droid/1": "molmospaces",
  "molmospaces-franka-droid-exocentric/1": "molmospaces",
  "colosseum-v2-single-arm/1": "colosseum-v2",
  "colosseum-v2-bimanual/1": "colosseum-v2",
  "vla-arena-panda-raw/1": "vla-arena",
  "libero-pro-panda-raw/1": "libero-pro",
  "vlabench-franka-ee/1": "vlabench",
  "vima-bench-primitive/1": "vima-bench",
  "google-official-gym/1": "simpler-env",
  "widowx-official-gym/1": "simpler-env",
  "widowx-visual-matching-rgb224/1": "simpler-env",
  "simpler-google-paper/1": "simpler-env",
  "simpler-widowx-paper/1": "simpler-env",
  "simpler-widowx-octo/1": "simpler-env",
  "simpler-google-policy-termination/1": "simpler-env",
  "simpler-widowx-policy-termination/1": "simpler-env",
  "robocasa-v02-panda-arm/1": "robocasa-v02",
  "robocasa365-panda-omron-native/1": "robocasa365",
  "robotwin-aloha-agilex-native/1": "robotwin",
  "robotwin-aloha-agilex-cartesian/1": "robotwin",
  "robotwin-aloha-agilex-absolute-ee/1": "robotwin",
  "maniskill3-native/1": "maniskill3",
  "rlbench-panda-joint-velocity/1": "rlbench",
  "rlbench-panda-rvt-pose/1": "rlbench",
  "metaworld-native/1": "metaworld",
  "metaworld-mt50-state/1": "metaworld",
  "calvin-native/1": "calvin",
};
for (const task of ["lift", "can", "square", "transport", "tool-hang"]) {
  for (const observation of ["low-dim", "image"]) {
    nativeProfiles[`robomimic-${task}-${observation}/1`] = "robomimic";
  }
}
for (const layout of ["panda", "panda-wrist", "panda-stick", "dual-panda", "so100"]) {
  for (const goal of ["", "-goal"])
    nativeProfiles[`maniskill3-${layout}-joint-delta${goal}/1`] = "maniskill3";
}

const collectionSuites: Record<string, string> = {
  "browsergym.miniwob": "miniwob",
  "webharbor.webvoyager": "webvoyager",
  online_mind2web: "online-mind2web",
};

function nativeReferenceFamily(entry: CatalogEntry): string | undefined {
  const { reference, profileDigest } = entry.benchmark.config;
  const capabilities = entry.capabilities;
  const embodied = capabilities?.embodied;
  if (
    !embodied ||
    !reference ||
    !profileDigest ||
    capabilities.conditions?.["Profile digest"] !== profileDigest
  )
    return;
  try {
    const frozen = JSON.parse(reference) as {
      id?: string;
      environment?: { kind?: string };
      benchmarkProfile?: { id?: string };
    } | null;
    if (
      frozen?.id !== embodied.profile ||
      frozen?.benchmarkProfile?.id !== embodied.semanticProfile.id
    )
      return;
    const kind = frozen.environment?.kind;
    if (kind === "robotwin" || kind === "robocasa365") return kind;
  } catch {
    // The local registration can still be displayed without a product family.
  }
}

function registrationFamilies(entry: CatalogEntry): string[] {
  if (entry.identitySource !== "derived") {
    if (entry.identity.id === "cua-lite")
      return (entry.listing?.coverage.suites ?? []).flatMap(({ suite, supported }) =>
        supported > 0 && Object.hasOwn(collectionSuites, suite)
          ? [collectionSuites[suite] as string]
          : [],
      );
    return knownIds.has(entry.identity.id) ? [entry.identity.id] : [];
  }
  if (entry.benchmark.adapter === "asi") return ["asi-bench"];
  const referenceFamily = nativeReferenceFamily(entry);
  if (referenceFamily) return [referenceFamily];
  const profile = entry.capabilities?.embodied?.semanticProfile?.id;
  return profile && Object.hasOwn(nativeProfiles, profile)
    ? [nativeProfiles[profile] as string]
    : [];
}

/** Link explicit identities without importing local labels, runs or scores into support facts. */
export function supportedBenchmarks(entries: CatalogEntry[]): SupportedBenchmark[] {
  const families = new Map<string, string[]>();
  for (const entry of entries) {
    for (const id of registrationFamilies(entry))
      families.set(id, [...(families.get(id) ?? []), entry.benchmark.name]);
  }
  return SUPPORTED.map((entry) => ({
    ...structuredClone(entry),
    registrationNames: [...new Set(families.get(entry.id) ?? [])].sort(),
  }));
}
