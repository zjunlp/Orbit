// Optional desktop notifications while the Web UI is open: runs that end, and groups that finish.
import type { Run } from "./api.ts";
import { isActive } from "./format.ts";
import { navigate } from "./router.ts";

const KEY = "orbit.browserNotify";
/** Auth checks are started from the CLI and reported there. */
const QUIET_GROUPS = new Set(["auth-test"]);

export const browserNotify = {
  supported: () => typeof Notification !== "undefined",
  enabled: () => {
    try {
      return (
        browserNotify.supported() &&
        Notification.permission === "granted" &&
        localStorage.getItem(KEY) === "1"
      );
    } catch {
      return false;
    }
  },
  async enable(): Promise<boolean> {
    if (!browserNotify.supported()) return false;
    const p = await Notification.requestPermission();
    if (p === "granted") saveEnabled(true);
    return p === "granted";
  },
  disable: () => saveEnabled(false),
};

function saveEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(KEY, "1");
    else localStorage.removeItem(KEY);
  } catch {
    throw new Error(
      "Could not save the notification setting. Allow browser storage for this site and try again.",
    );
  }
}

/** Call for every live update with the previous version of the run (if known). */
export function notifyTransition(prev: Run | undefined, run: Run, all: Iterable<Run>): void {
  if (!prev || !isActive(prev.state) || isActive(run.state)) return;
  if (!browserNotify.enabled()) return;
  const group = run.spec.group;
  if (group && QUIET_GROUPS.has(group)) return;
  if (!group) {
    if (run.state === "cancelled") return;
    show(
      `${run.spec.name ?? run.id} ${run.state}`,
      run.reason ?? "",
      `/runs/${encodeURIComponent(run.id)}`,
      run.id,
    );
    return;
  }
  let count = 0;
  let ok = 0;
  for (const r of all) {
    if (r.spec.group !== group) continue;
    const state = r.id === run.id ? run.state : r.state;
    if (isActive(state)) return;
    count++;
    if (state === "succeeded") ok++;
  }
  show(
    `Group ${group} finished`,
    `${ok} of ${count} succeeded`,
    `/compare?group=${encodeURIComponent(group)}`,
    `group:${group}`,
  );
}

function show(title: string, body: string, href: string, tag: string) {
  try {
    const n = new Notification(`Orbit · ${title}`, { body, tag });
    n.onclick = () => {
      window.focus();
      navigate(href);
      n.close();
    };
  } catch {
    // Browser notifications are optional; Run updates must still reach the store.
  }
}
