// What every delivery outside the daemon applies to saved evidence, for exports and queries alike:
// the reasoning policy, the Run's redactor, optional omission of sensitive text and a final scan.
import { AtifTrajectory } from "../../contracts/index.ts";
import type { Redactor } from "../../lib/redact.ts";
import { prepareTrajectory } from "./convert.ts";
import { assertNoSecrets, omitSensitiveText, redactExport } from "./security.ts";

export interface DeliveryPolicy {
  reasoning: "raw" | "summary" | "none";
  sensitiveText: "reject" | "redact";
}

/** A saved trajectory as delivered; throws `TrajectoryExportError` naming only the location. */
export function deliverTrajectory(
  source: AtifTrajectory,
  policy: DeliveryPolicy,
  redactor: Redactor,
  location: string,
  redactions: string[],
): AtifTrajectory {
  const prepared = redactExport(prepareTrajectory(source, policy.reasoning), redactor);
  const trajectory = AtifTrajectory.parse(
    policy.sensitiveText === "redact"
      ? omitSensitiveText(prepared, location, redactions)
      : prepared,
  );
  assertNoSecrets(trajectory, location);
  return trajectory;
}

/** Any other delivered JSON document (environment traces, reviews) under the same checks. */
export function deliverDocument<T>(
  value: T,
  policy: Pick<DeliveryPolicy, "sensitiveText">,
  redactor: Redactor,
  location: string,
  redactions: string[],
): T {
  const clean = redactExport(value, redactor);
  const result =
    policy.sensitiveText === "redact" ? omitSensitiveText(clean, location, redactions) : clean;
  assertNoSecrets(result, location);
  return result as T;
}
