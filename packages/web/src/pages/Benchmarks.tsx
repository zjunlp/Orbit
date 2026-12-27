// Product integrations are the default. Local setup and evidence stay in a separate view.
import { IconPlus } from "../components/icons.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { Link } from "../components/ui.tsx";
import { useLocation } from "../lib/router.ts";
import { BenchmarkLibrary } from "./bench/BenchmarkLibrary.tsx";
import { BenchCatalogView } from "./bench/Catalog.tsx";
import { OnboardingView } from "./bench/Onboarding.tsx";
import { PreparationView } from "./bench/Preparation.tsx";

export function BenchmarksPage() {
  const { query } = useLocation();
  const adding = query.get("mode") === "add";
  const preparing = query.get("mode") === "resources";
  const local =
    !adding &&
    !preparing &&
    (query.get("mode") === "local" || query.has("ev") || query.has("requestId"));
  const library = !local && !adding && !preparing;
  const launch = (
    <Link className="btn primary" href="/bench/new">
      <IconPlus size={16} /> New evaluation
    </Link>
  );
  return (
    <div className="page">
      <div className="page-pad col library-page">
        {library && <PageHeader title="Benchmarks">{launch}</PageHeader>}
        <div className="library-navigation">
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
          {local && launch}
        </div>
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
  );
}
