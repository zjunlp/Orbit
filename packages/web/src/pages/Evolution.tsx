import type { Run } from "@zjunlp/orbit/contracts";
import { useLayoutEffect, useRef, useState } from "react";
import { IconBranch, IconFlask, IconTerminal } from "../components/icons.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { Link, toast } from "../components/ui.tsx";
import { useLocation } from "../lib/router.ts";
import { ScenarioBuilder } from "./bench/ScenarioBuilder.tsx";
import { Curricula } from "./Curricula.tsx";
import { Environments } from "./evolution/Environments.tsx";
import "./evolution.css";

const sections = [
  {
    id: "environments",
    label: "Environments",
    icon: IconTerminal,
    description: "Keep a container ready between iterations.",
  },
  {
    id: "scenarios",
    label: "Scenarios",
    icon: IconFlask,
    description: "Create and calibrate practice tasks.",
  },
  {
    id: "order",
    label: "Benchmark order",
    icon: IconBranch,
    description: "Compare learning sequences and their evidence.",
  },
] as const;

export function EvolutionPage() {
  const { query } = useLocation();
  const [completed, setCompleted] = useState<{ id: string; name: string } | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const environmentCreated = (run: Run) => {
    const name = run.spec.name || run.id;
    if (!mounted.current || location.pathname !== "/evolution") {
      toast(`Environment created: ${name} (${run.id}). Find it in Runs or Environments.`);
      return;
    }
    setCompleted({ id: run.id, name });
    setDismissed(false);
  };
  const current = sections.find((section) => section.id === query.get("tab")) ?? sections[0];
  const sectionHref = (tab: string, environment?: string) => {
    const next = new URLSearchParams({ tab });
    for (const name of [
      "environment",
      "curriculum",
      "calibrationRequest",
      "calibrationJob",
      "warmRequest",
      "warmRun",
    ]) {
      const value = query.get(name);
      if (value) next.set(name, value);
    }
    if (environment) next.set("environment", environment);
    return `/evolution?${next}`;
  };
  return (
    <>
      <TopBar crumbs={[{ label: "Evolution" }, { label: current.label }]}>
        <Link className="btn sm" href="/configurations">
          Versions
        </Link>
        <Link className="btn sm" href="/configurations/gates">
          Gate records
        </Link>
      </TopBar>
      <div className="page">
        <div className="page-pad evolution-page">
          <nav className="evolution-sections" aria-label="Evolution workflows">
            {sections.map((section) => (
              <Link
                key={section.id}
                href={sectionHref(section.id)}
                data-workflow={section.id}
                aria-current={section.id === current.id ? "page" : undefined}
              >
                <span className="evolution-tab-icon">
                  <section.icon size={19} />
                </span>
                <span className="evolution-tab-copy">
                  <strong>{section.label}</strong>
                  <span>{section.description}</span>
                </span>
              </Link>
            ))}
          </nav>
          {completed && !dismissed && (
            <div className="evolution-created" role="status">
              <div>
                <strong>Environment created</strong>
                <Link
                  aria-label="Open created environment"
                  href={sectionHref("environments", completed.id)}
                >
                  {completed.name}
                </Link>
                <code>{completed.id}</code>
              </div>
              <button
                className="btn ghost sm"
                type="button"
                aria-label="Dismiss created environment"
                onClick={() => setDismissed(true)}
              >
                Dismiss
              </button>
            </div>
          )}
          {current.id === "environments" ? (
            <Environments completedRunId={completed?.id} onCreated={environmentCreated} />
          ) : current.id === "scenarios" ? (
            <ScenarioBuilder />
          ) : (
            <Curricula />
          )}
        </div>
      </div>
    </>
  );
}
