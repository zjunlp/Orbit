import type {
  BenchCapabilities,
  BenchCoverage,
  BenchIdentity,
  Benchmark,
  BenchmarkInput,
  BenchRegistrationCheck,
} from "../../../contracts/index.ts";

export interface Discovery {
  benchmark: Benchmark;
  capabilities: BenchCapabilities | null;
  identity?: BenchIdentity;
  identitySource?: "label" | "adapter" | "derived";
  listing?: { coverage: Pick<BenchCoverage, "suites"> } | null;
}

const nativeProfiles: Record<string, string> = {
  "behavior1k-r1pro-native/1": "behavior-1k",
  "libero-panda-raw/1": "libero",
  "libero-mem-panda-raw/1": "libero-mem",
  "bigym2-g1-pitch/1": "bigym2",
  "bigym2-g1-no-pitch/1": "bigym2",
  "cliport-native-pick-place-rgbd/1": "cliport",
  "cliport-native-push-rgbd/1": "cliport",
  "eb-navigation-projected/1": "eb-navigation",
  "chores-stretch-rgb/1": "chores",
  "hssd-ov-stretch-discrete/1": "hssd-ov",
  "robomme-panda-joint-angle/1": "robomme",
  "libero-plus-panda-raw/1": "libero-plus",
  "molmospaces-franka-droid/1": "molmospaces",
  "colosseum-v2-single-arm/1": "colosseum-v2",
  "colosseum-v2-bimanual/1": "colosseum-v2",
  "vla-arena-panda-raw/1": "vla-arena",
  "libero-pro-panda-raw/1": "libero-pro",
  "vlabench-franka-ee/1": "vlabench",
  "vima-bench-primitive/1": "vima-bench",
  "google-official-gym/1": "simpler-env",
  "widowx-official-gym/1": "simpler-env",
  "widowx-visual-matching-rgb224/1": "simpler-env",
  "robocasa-v02-panda-arm/1": "robocasa-v02",
  "robocasa365-panda-omron-native/1": "robocasa365",
  "robotwin-aloha-agilex-native/1": "robotwin",
  "robotwin-aloha-agilex-cartesian/1": "robotwin",
  "robotwin-aloha-agilex-absolute-ee/1": "robotwin",
  "maniskill3-native/1": "maniskill3",
  "rlbench-panda-joint-velocity/1": "rlbench",
  "rlbench-panda-rvt-pose/1": "rlbench",
  "metaworld-native/1": "metaworld",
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

function nativeReferenceFamily(entry: Discovery): string | undefined {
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

type Link = [family: string, integration?: string];

function profileFamily(capabilities: BenchCapabilities | null) {
  const profile = capabilities?.embodied?.semanticProfile?.id;
  return profile && Object.hasOwn(nativeProfiles, profile) ? nativeProfiles[profile] : undefined;
}

/** A collection only represents suites the latest retained listing actually supports. */
export function registrationLinks(entry: Discovery): Link[] {
  const { benchmark, capabilities, listing } = entry;
  const identity =
    entry.identitySource === "derived"
      ? undefined
      : (entry.identity ?? benchmark.labels?.identity ?? capabilities?.identity);
  if (identity?.id === "cua-lite") {
    return (listing?.coverage.suites ?? []).flatMap<Link>(({ suite, supported }) =>
      supported > 0 && Object.hasOwn(collectionSuites, suite)
        ? [[collectionSuites[suite] as string, "cua-lite"]]
        : [],
    );
  }
  if (!identity) {
    if (benchmark.adapter === "asi") return [["asi-bench"]];
    const nativeFamily = nativeReferenceFamily(entry) ?? profileFamily(capabilities);
    return nativeFamily ? [[nativeFamily, "policy"]] : [];
  }
  const { id } = identity;
  const adapter = capabilities?.identity;
  const variant = adapter?.id === id ? adapter.variant : identity.variant;
  if (id === "miniwob") {
    return [[id, variant === "browsergym" ? "browsergym" : undefined]];
  }
  if (id === "libero") {
    if (profileFamily(capabilities) === id) return [[id, "policy"]];
    const suites = listing?.coverage.suites;
    const spatial =
      !suites?.length || suites.some((s) => s.suite === "libero_spatial" && s.supported > 0);
    return [[id, variant === "vla-eval" && spatial ? "vla-eval" : undefined]];
  }
  return [[id]];
}

/** A file declares the intended route. Check its actual listing separately before committing it. */
export function matchesIntegration(input: BenchmarkInput, family: string, integration: string) {
  const identity = input.labels?.identity;
  if (family === "miniwob") {
    if (integration === "cua-lite") return identity?.id === "cua-lite";
    return (
      integration === "browsergym" &&
      identity?.id === family &&
      (!identity.variant || identity.variant === integration)
    );
  }
  if (family === "libero") {
    return (
      identity?.id === family &&
      (integration === "vla-eval"
        ? identity.variant === integration
        : integration === "policy" && identity.variant !== "vla-eval")
    );
  }
  return true;
}

export function matchesListing(
  checked: Omit<BenchRegistrationCheck, "existing">,
  family: string,
  integration: string,
) {
  if (family !== "miniwob" && family !== "libero") return true;
  const { capabilities, coverage } = checked;
  if (!capabilities) return false;
  const benchmark = { ...checked.definition, createdAt: "", updatedAt: "", labels: undefined };
  return registrationLinks({ benchmark, capabilities, listing: { coverage } }).some(
    ([id, route]) => id === family && integration === route,
  );
}
