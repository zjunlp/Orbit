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
    description: "Keep a container ready between iterations.",
  },
  { id: "scenarios", label: "Scenarios", description: "Create and calibrate new practice tasks." },
  {
    id: "order",
    label: "Benchmark order",
    description: "Plan different learning sequences and compare their evidence.",
  },
] as const;

export function EvolutionPage() {
  const { query } = useLocation();
  const current = sections.find((section) => section.id === query.get("tab")) ?? sections[0];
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
                href={`/evolution?tab=${section.id}`}
                aria-current={section.id === current.id ? "page" : undefined}
              >
                <strong>{section.label}</strong>
                <span>{section.description}</span>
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
