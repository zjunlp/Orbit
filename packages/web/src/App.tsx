import {
  Component,
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { CleanupNotices } from "./components/CleanupNotice.tsx";
import {
  IconKeyboard,
  IconLogo,
  IconMoon,
  IconRuns,
  IconSearch,
  IconSidebar,
  IconSun,
  IconX,
} from "./components/icons.tsx";
import { NavigationDialog, Palette } from "./components/Palette.tsx";
import { SelectMenuHost } from "./components/SelectMenu.tsx";
import { Empty, Kbd, Link, Loading, Toaster } from "./components/ui.tsx";
import { authState } from "./lib/api.ts";
import { isActive } from "./lib/format.ts";
import { useHotkeys } from "./lib/hotkeys.ts";
import { legacyHref, navigate, safeDecode, useLocation } from "./lib/router.ts";
import { startRunsStore, useRunsState } from "./lib/runs-store.ts";
import { usePreference } from "./lib/use.ts";
import {
  matchRoute,
  PAGES,
  type PageDef,
  pageShortcuts,
  type RouteName,
  railActive,
} from "./routes.ts";

class PageLoadError extends Error {
  constructor(cause: unknown) {
    super("Some page files are unavailable.", { cause });
    this.name = "PageLoadError";
  }
}

function pageModule<T>(promise: Promise<T>): Promise<T> {
  return promise.catch((cause: unknown) => {
    throw new PageLoadError(cause);
  });
}

const AgentsPage = lazy(() =>
  pageModule(import("./pages/Agents.tsx")).then((module) => ({ default: module.AgentsPage })),
);
const BenchComparePage = lazy(() =>
  pageModule(import("./pages/bench/Compare.tsx")).then((module) => ({
    default: module.BenchComparePage,
  })),
);
const BenchJobDetail = lazy(() =>
  pageModule(import("./pages/bench/JobDetail.tsx")).then((module) => ({
    default: module.BenchJobDetail,
  })),
);
const BenchJobs = lazy(() =>
  pageModule(import("./pages/bench/Jobs.tsx")).then((module) => ({ default: module.BenchJobs })),
);
const NewBenchJob = lazy(() =>
  pageModule(import("./pages/bench/NewJob.tsx")).then((module) => ({
    default: module.NewBenchJob,
  })),
);
const BenchmarksPage = lazy(() =>
  pageModule(import("./pages/Benchmarks.tsx")).then((module) => ({
    default: module.BenchmarksPage,
  })),
);
const Compare = lazy(() =>
  pageModule(import("./pages/Compare.tsx")).then((module) => ({ default: module.Compare })),
);
const ConfigurationsPage = lazy(() =>
  pageModule(import("./pages/Configurations.tsx")).then((module) => ({
    default: module.ConfigurationsPage,
  })),
);
const Overview = lazy(() =>
  pageModule(import("./pages/Overview.tsx")).then((module) => ({ default: module.Overview })),
);
const Schedule = lazy(() =>
  pageModule(import("./pages/schedule/Schedule.tsx")).then((module) => ({
    default: module.Schedule,
  })),
);
const Resources = lazy(() =>
  pageModule(import("./pages/Resources.tsx")).then((module) => ({ default: module.Resources })),
);
const RunDetail = lazy(() =>
  pageModule(import("./pages/RunDetail.tsx")).then((module) => ({ default: module.RunDetail })),
);
const Runs = lazy(() =>
  pageModule(import("./pages/Runs.tsx")).then((module) => ({ default: module.Runs })),
);
const Settings = lazy(() =>
  pageModule(import("./pages/Settings.tsx")).then((module) => ({ default: module.Settings })),
);
const TrialPage = lazy(() =>
  pageModule(import("./pages/Trial.tsx")).then((module) => ({ default: module.TrialPage })),
);

/** The component of every route; `params` are the decoded path parameters. */
const VIEWS: Record<RouteName, (params: string[]) => React.ReactNode> = {
  overview: () => <Overview />,
  benchmarks: () => <BenchmarksPage />,
  agents: () => <AgentsPage />,
  configurations: () => <ConfigurationsPage />,
  bench: () => <BenchJobs />,
  runs: () => <Runs />,
  compare: () => <Compare />,
  resources: () => <Resources />,
  schedule: () => <Schedule />,
  settings: () => <Settings />,
  run: ([id]) => <RunDetail key={id} id={id as string} />,
  trial: ([job, trial]) => <TrialPage key={job} jobId={job as string} trialId={trial as string} />,
  benchCompare: () => <BenchComparePage />,
  benchNew: () => <NewBenchJob />,
  benchJob: ([id]) => <BenchJobDetail key={id} id={id as string} />,
};

function useUnauthorized() {
  return useSyncExternalStore(
    (l) => {
      authState.listeners.add(l);
      return () => authState.listeners.delete(l);
    },
    () => authState.unauthorized,
  );
}

function useTheme(): [string, () => void] {
  const [theme, set] = usePreference("orbit.theme", "light", ["dark", "light"]);
  const toggle = () => {
    const t = theme === "dark" ? "light" : "dark";
    const root = document.documentElement;
    // Switch every colour at once instead of letting hover transitions animate the change.
    root.classList.add("theme-switching");
    root.dataset.theme = t;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => root.classList.remove("theme-switching")),
    );
    set(t);
  };
  return [theme, toggle];
}

const jumpShortcut =
  typeof navigator !== "undefined" && /Mac/.test(navigator.platform) ? "⌘K" : "Ctrl K";

export function App() {
  const loc = useLocation();
  const redirect = legacyHref(loc.path, loc.query, loc.hash);
  const route = matchRoute(loc.path);
  const page = redirect ? (
    <Redirect to={redirect} />
  ) : route ? (
    VIEWS[route.name](route.params.map(safeDecode))
  ) : (
    <NotFound path={loc.path} />
  );
  return (
    <Shell path={loc.path}>
      <PageBoundary key={route?.name === "trial" ? "trial" : loc.path} path={loc.path}>
        <Suspense
          fallback={
            <div role="status" aria-live="polite">
              <Loading what="Loading page" />
            </div>
          }
        >
          {page}
        </Suspense>
      </PageBoundary>
    </Shell>
  );
}

// A badge update should not re-render a large report. Pages subscribe to their own Run data.
function Shell({ path, children }: { path: string; children: React.ReactNode }) {
  const unauthorized = useUnauthorized();
  const { connected, loaded, runs } = useRunsState();
  const activeRunsCount = useMemo(() => {
    let count = 0;
    for (const run of runs.values()) if (isActive(run.state)) count++;
    return count;
  }, [runs]);
  const menu = useRef<HTMLDialogElement>(null);
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const [railTip, setRailTip] = useState<{ text: string; top: number; left: number } | null>(null);
  // Names show beside the item when the rail is an icon bar, and always for the footer tools.
  const showRailTip = (e: React.MouseEvent<HTMLElement> | React.FocusEvent<HTMLElement>) => {
    if (!(e.target instanceof Element)) return;
    const item = e.target.closest("a, button, .rail-status");
    const iconOnly =
      e.currentTarget.getBoundingClientRect().width <= 64 || item?.closest(".rail-tools");
    const text = item?.querySelector(".tip")?.textContent;
    if (!item || !text || !iconOnly) return;
    const rect = item.getBoundingClientRect();
    setRailTip({ text, top: rect.top + rect.height / 2, left: rect.right + 8 });
  };
  useEffect(() => {
    const hide = () => setRailTip(null);
    window.addEventListener("resize", hide);
    document.addEventListener("scroll", hide, true);
    return () => {
      window.removeEventListener("resize", hide);
      document.removeEventListener("scroll", hide, true);
    };
  }, []);
  const [theme, toggleTheme] = useTheme();
  const [railPreference, setRailPreference] = usePreference("orbit.rail", "expanded", [
    "expanded",
    "collapsed",
  ]);
  const collapsed = railPreference === "collapsed";
  const toggleRail = () => setRailPreference(collapsed ? "expanded" : "collapsed");

  useEffect(() => startRunsStore(), []);

  useHotkeys({
    "mod+k": () => setPalette(true),
    "?": () => setHelp((h) => !h),
    ...Object.fromEntries(PAGES.map((p) => [`g ${p.key}`, () => navigate(p.path)])),
  });

  const activePage = PAGES.find((p: PageDef) => p.rail && railActive(p, path));
  useEffect(() => {
    document.title = activePage ? `${activePage.label} · Orbit` : "Orbit";
  }, [activePage]);

  const nav = (p: PageDef) => (
    <Link
      key={p.name}
      href={p.path}
      className={railActive(p, path) ? "active" : ""}
      aria-current={railActive(p, path) ? "page" : undefined}
      aria-label={p.label}
    >
      <p.icon />
      <span className="label">{p.label}</span>
      {p.name === "runs" && activeRunsCount > 0 && (
        <span className="rail-badge" title={`${activeRunsCount} active`}>
          {activeRunsCount}
        </span>
      )}
      <span className="tip">
        {p.label} <span className="faint">g {p.key}</span>
      </span>
    </Link>
  );
  const rail = (group: PageDef["rail"]) => PAGES.filter((p: PageDef) => p.rail === group).map(nav);

  if (unauthorized)
    return (
      <div style={{ height: "100%", display: "grid", placeItems: "center" }}>
        <Empty title="Sign in to this Orbit daemon" icon={<IconLogo size={40} />}>
          <p>To sign in, run this command in a terminal on this machine:</p>
          <p>
            <code>orbit web --open</code>
          </p>
          <p>
            To copy a login link instead, run <code>orbit web</code> and open the printed URL.
          </p>
        </Empty>
      </div>
    );

  return (
    <div className={`shell${collapsed ? " collapsed" : ""}`}>
      <header className="mobile-bar">
        <button
          type="button"
          className="btn ghost icon"
          aria-haspopup="dialog"
          aria-label="Open navigation"
          onClick={() => menu.current?.showModal()}
        >
          <IconRuns size={19} />
        </button>
        <IconLogo size={26} />
        <strong>Orbit</strong>
        <div className="spacer" />
        <button
          type="button"
          className="btn ghost icon"
          onClick={() => setPalette(true)}
          aria-label="Quick jump"
        >
          <IconSearch size={18} />
        </button>
        <button
          type="button"
          className="btn ghost icon"
          aria-label="Toggle theme"
          onClick={toggleTheme}
        >
          {theme === "dark" ? <IconSun /> : <IconMoon />}
        </button>
      </header>
      <dialog
        ref={menu}
        className="mobile-menu"
        aria-label="Navigation"
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          if (
            event.target === event.currentTarget ||
            (event.target instanceof Element && event.target.closest("a"))
          )
            menu.current?.close();
        }}
      >
        <nav aria-label="Main">
          <div className="row">
            <IconLogo size={29} />
            <strong>Orbit</strong>
            <div className="spacer" />
            <button
              type="button"
              aria-label="Close navigation"
              className="btn ghost icon"
              onClick={() => menu.current?.close()}
            >
              <IconX />
            </button>
          </div>
          <div className="rail-group">Evaluate</div>
          {rail("Evaluate")}
          <div className="rail-group">Operate</div>
          {rail("Operate")}
          <div className="rail-footer">{rail("bottom")}</div>
          <div className="rail-status">
            {connected ? "Live" : loaded ? "Offline" : "Connecting"}
          </div>
        </nav>
      </dialog>
      <nav
        className="rail"
        aria-label="Main"
        onMouseOver={showRailTip}
        onFocus={showRailTip}
        onMouseLeave={() => setRailTip(null)}
        onBlur={() => setRailTip(null)}
        onClick={() => setRailTip(null)}
      >
        <div className="logo" title="Orbit">
          <IconLogo size={30} />
          <span className="label brand">Orbit</span>
        </div>
        <button
          type="button"
          className="rail-search"
          onClick={() => setPalette(true)}
          aria-label="Quick jump"
        >
          <IconSearch size={14} />
          <span className="label">Quick jump</span>
          <Kbd>{jumpShortcut}</Kbd>
          <span className="tip">
            Quick jump <span className="faint">{jumpShortcut}</span>
          </span>
        </button>
        <div className="rail-group">Evaluate</div>
        {rail("Evaluate")}
        <div className="rail-group">Operate</div>
        {rail("Operate")}
        <div className="spacer" />
        <div className="rail-footer">
          {rail("bottom")}
          <div className="rail-tools">
            <div className="rail-status" role="status" aria-label="Daemon connection">
              <span
                className={`dot${connected ? " pulse" : ""}`}
                style={
                  {
                    "--c": connected
                      ? "var(--st-succeeded)"
                      : loaded
                        ? "var(--st-failed)"
                        : "var(--st-queued)",
                  } as React.CSSProperties
                }
              />
              <span className="label">
                {connected ? "Live" : loaded ? "Offline" : "Connecting"}
              </span>
              <span className="tip">
                {connected ? "Live — connected to daemon" : "Disconnected — retrying"}
              </span>
            </div>
            <div className="rail-tool-btns">
              <button type="button" onClick={() => setHelp(true)} aria-label="Keyboard shortcuts">
                <IconKeyboard />
                <span className="tip">
                  Shortcuts <span className="faint">?</span>
                </span>
              </button>
              <button type="button" onClick={toggleTheme} aria-label="Toggle theme">
                {theme === "dark" ? <IconSun /> : <IconMoon />}
                <span className="tip">{theme === "dark" ? "Light theme" : "Dark theme"}</span>
              </button>
              <button
                type="button"
                onClick={toggleRail}
                className="rail-toggle"
                aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
                aria-expanded={!collapsed}
              >
                <IconSidebar />
                <span className="tip">{collapsed ? "Expand sidebar" : "Collapse sidebar"}</span>
              </button>
            </div>
          </div>
        </div>
      </nav>
      {railTip && (
        <span
          className="rail-tooltip"
          role="tooltip"
          style={{ top: railTip.top, left: railTip.left }}
        >
          {railTip.text}
        </span>
      )}
      <main className="main">{children}</main>
      {palette && <Palette onClose={() => setPalette(false)} />}
      {help && <Help onClose={() => setHelp(false)} />}
      <SelectMenuHost />
      <CleanupNotices />
      <Toaster />
    </div>
  );
}

/** Keeps a render error in one page from blanking the whole UI; navigating away resets it. */
class PageBoundary extends Component<
  { children: React.ReactNode; path: string },
  { error: Error | null; path: string }
> {
  override state = { error: null as Error | null, path: this.props.path };
  static getDerivedStateFromProps({ path }: { path: string }, state: { path: string }) {
    return path === state.path ? null : { error: null, path };
  }
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const loadingFailed = error instanceof PageLoadError;
    return (
      <Empty title={loadingFailed ? "This page could not be loaded" : "This page failed to render"}>
        <p role="alert" className={loadingFailed ? undefined : "mono"}>
          {error.message}
          {loadingFailed &&
            " Check your connection to Orbit, then reload. Reloading keeps the current address and does not restart your runs."}
        </p>
        <button
          type="button"
          className="btn"
          onClick={() =>
            loadingFailed ? window.location.reload() : this.setState({ error: null })
          }
        >
          {loadingFailed ? "Reload page" : "Retry"}
        </button>
      </Empty>
    );
  }
}

const SHORTCUTS: [string, string][] = [
  ["⌘K / Ctrl K", "Jump to a page, group or run"],
  ...pageShortcuts(1),
  ["j / k", "Move down / up in lists"],
  ["Enter / o", "Open the selected run or evaluation"],
  ["x", "Select a run or evaluation"],
  ["c", "Compare selected runs or evaluations"],
  ["/", "Focus search / log filter"],
  ["1 – 7", "Run tabs: Overview, Logs, Metrics, Artifacts, Code, Trajectory, Events"],
  ["n / N", "Next / previous log match"],
  ["e", "Jump to first error in logs"],
  ["f", "Toggle log follow"],
  ["h / l", "Previous / next step in session"],
  ["?", "This help"],
];

// Keys are character offsets in the shortcut text ("g r · g c" repeats tokens).
function Help({ onClose }: { onClose: () => void }) {
  return (
    <NavigationDialog label="Keyboard shortcuts" onClose={onClose}>
      <div className="palette-heading">
        <strong className="grow">Keyboard shortcuts</strong>
        <button
          type="button"
          className="btn ghost icon"
          aria-label="Close keyboard shortcuts"
          onClick={onClose}
        >
          <IconX />
        </button>
      </div>
      <div className="help-grid">
        {SHORTCUTS.map(([k, d]) => (
          <div key={k} style={{ display: "contents" }}>
            <span>
              {[...k.matchAll(/\S+/g)].map(({ 0: p, index: at }) =>
                /^[·/–]$/.test(p) ? (
                  <span key={at} className="faint">
                    {" "}
                    {p}{" "}
                  </span>
                ) : (
                  <Kbd key={at}>{p}</Kbd>
                ),
              )}
            </span>
            <span className="muted">{d}</span>
          </div>
        ))}
      </div>
    </NavigationDialog>
  );
}

function NotFound({ path }: { path: string }) {
  return (
    <Empty title="Page not found">
      <p>
        Nothing lives at <code>{path}</code>.
      </p>
      <p>
        <Link href="/">Go to Evaluations →</Link>
      </p>
    </Empty>
  );
}

/** Old addresses keep working: replace the location instead of rendering a page. */
function Redirect({ to }: { to: string }) {
  useEffect(() => navigate(to, { replace: true }), [to]);
  return null;
}
