import { IconBranch, IconFlask, IconTerminal } from "../components/icons.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { Link } from "../components/ui.tsx";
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
  const current = sections.find((section) => section.id === query.get("tab")) ?? sections[0];
  const sectionHref = (tab: string) => {
    const next = new URLSearchParams({ tab });
    for (const name of ["environment", "curriculum", "calibrationRequest", "calibrationJob"]) {
      const value = query.get(name);
      if (value) next.set(name, value);
    }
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
          {current.id === "environments" ? (
            <Environments />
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
