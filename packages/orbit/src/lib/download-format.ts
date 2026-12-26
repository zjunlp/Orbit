export const downloadSize = (n: number) =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(1)} GB`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)} MB`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)} kB`
        : `${n} B`;

/** Unversioned direct sources use the "latest" directory even when the repository follows main or HEAD. */
export function downloadRef(source: {
  ref: string;
  catalog: boolean;
  version: string;
  resources: { revision?: string }[];
}) {
  const { ref, catalog, version, resources } = source;
  const revision = catalog ? version : resources[0]?.revision;
  if (version === "latest" && revision !== "latest") return ref;
  return revision ? `${ref}@${revision}` : ref;
}
