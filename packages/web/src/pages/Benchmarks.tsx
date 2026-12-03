// Product integrations are the default; local setup and evidence stay in a separate view.
import { TopBar } from "../components/TopBar.tsx";
import { Link } from "../components/ui.tsx";
import { useLocation } from "../lib/router.ts";
import { BenchmarkLibrary } from "./bench/BenchmarkLibrary.tsx";
import { BenchCatalogView } from "./bench/Catalog.tsx";
import { OnboardingView } from "./bench/Onboarding.tsx";
import { PreparationView } from "./bench/Preparation.tsx";

export function BenchmarksPage() {
  const { query } = useLocation();
  const local = query.get("mode") === "local" || query.has("ev");
  const adding = query.get("mode") === "add";
  const preparing = query.get("mode") === "resources";
  const library = !local && !adding && !preparing;
  return (
    <>
      <TopBar crumbs={[{ label: "Benchmarks" }]}>
        <Link className="btn sm" href="/evolution?tab=scenarios">
          Create scenario
        </Link>
        <Link className="btn primary sm" href="/bench/new">
          New evaluation
        </Link>
      </TopBar>
      <div className="page">
        <div className="page-pad library-page">
          <nav className="subtabs library-subtabs" aria-label="Benchmark views">
            <Link href="/benchmarks" aria-current={library ? "page" : undefined}>
              All benchmarks
            </Link>
            <Link href="/benchmarks?mode=local" aria-current={local ? "page" : undefined}>
              Local setups
            </Link>
            <Link href="/benchmarks?mode=resources" aria-current={preparing ? "page" : undefined}>
              Prepare resources
            </Link>
            <Link href="/benchmarks?mode=add" aria-current={adding ? "page" : undefined}>
              Add your own benchmark
            </Link>
          </nav>
          {adding ? (
            <OnboardingView />
          ) : preparing ? (
            <PreparationView />
          ) : local ? (
            <BenchCatalogView />
          ) : (
            <BenchmarkLibrary />
          )}
        </div>
      </div>
    </>
  );
}
