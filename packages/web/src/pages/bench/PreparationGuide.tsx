import type { PreparationRecipe } from "@zjunlp/orbit/contracts";
import { useState } from "react";
import { Markdown } from "../../components/Markdown.tsx";
import { CopyButton, Loading } from "../../components/ui.tsx";
import { api } from "../../lib/api.ts";
import { useAsync } from "../../lib/use.ts";

export function guideLink(sourceUrl: string, path: string): string | null {
  try {
    const url = new URL(path, sourceUrl);
    return ["https:", "http:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

export function PreparationGuide({ recipe }: { recipe: PreparationRecipe }) {
  const [opened, setOpened] = useState(false);
  return (
    <details
      className="preparation-guide"
      onToggle={(e) => {
        if (e.currentTarget.open) setOpened(true);
      }}
    >
      <summary>Read preparation guide</summary>
      <div className="preparation-guide-body">
        <div className="preparation-guide-toolbar">
          <span className="sub">
            Bundled with this Orbit installation. Linked sources open online.
          </span>
          <a href={recipe.guide} target="_blank" rel="noreferrer">
            View online source ↗
          </a>
        </div>
        {opened && <GuideContent recipe={recipe} />}
      </div>
    </details>
  );
}

function GuideContent({ recipe }: { recipe: PreparationRecipe }) {
  const guide = useAsync(
    async (signal) => {
      const result = await api.benchGuide(recipe.id, signal);
      if (result.family !== recipe.id)
        throw new Error("The guide does not match the selected benchmark. Retry loading it.");
      return result;
    },
    [recipe.id],
    { resetKey: recipe.id },
  );
  const data = guide.data;
  return (
    <>
      {guide.loading && <Loading what="Loading preparation guide" />}
      {guide.error && (
        <div className="callout" role="alert">
          <p>{guide.error}</p>
          <button
            type="button"
            className="btn sm"
            onClick={guide.reload}
            disabled={guide.loading}
            aria-busy={guide.loading}
          >
            {guide.loading ? "Retrying…" : "Retry guide"}
          </button>
        </div>
      )}
      {data && (
        <>
          <div className="preparation-guide-toolbar">
            <span className="sub">{data.name} · Preparation guide</span>
            <CopyButton text={data.markdown} label="Copy guide" />
          </div>
          <section
            className="preparation-guide-text"
            aria-label={`${data.name} preparation guide`}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users scroll the bounded guide region.
            tabIndex={0}
          >
            <Markdown
              text={data.markdown}
              resolve={(path) => guideLink(data.sourceUrl, path)}
              resolveFragments
              imageLinks
            />
          </section>
        </>
      )}
    </>
  );
}
