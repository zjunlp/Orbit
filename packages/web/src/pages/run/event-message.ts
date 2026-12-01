import type { RunEvent } from "@zjunlp/orbit/contracts";

export function eventMessage(event: RunEvent): string {
  if (event.kind !== "warm_export") return event.message;
  try {
    const receipt = JSON.parse(event.message);
    if (
      receipt?.version === 1 &&
      receipt.runId === event.runId &&
      typeof receipt.requestId === "string" &&
      typeof receipt.directory === "string"
    )
      return `Saved candidate from command ${receipt.requestId}: ${receipt.directory}`;
  } catch {
    // Older capture events retain their original text.
  }
  return event.message;
}
