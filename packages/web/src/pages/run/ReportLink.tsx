import { createContext, useContext } from "react";
import { Link } from "../../components/ui.tsx";
import { runPath } from "../../lib/format.ts";

/** Tabs inside a Trial and inside a Run both link to Run records. Keep the same report owner. */
export const RunReportQuery = createContext<URLSearchParams | undefined>(undefined);

export function RunTabLink({
  run,
  tab,
  err,
  hash,
  ...props
}: Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
  run?: string;
  tab: "artifacts" | "logs" | "code";
  err?: boolean;
  hash?: string;
}) {
  const q = new URLSearchParams(useContext(RunReportQuery));
  q.set("tab", tab);
  if (err) q.set("err", "1");
  return (
    <Link
      {...props}
      href={`${run ? runPath(run) : ""}?${q}${hash ? `#${encodeURIComponent(hash)}` : ""}`}
    />
  );
}
