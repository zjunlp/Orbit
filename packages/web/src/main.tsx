import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";

function mount() {
  if (document.documentElement.dataset.styleFailed) return;
  createRoot(document.getElementById("root") as HTMLElement).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

// The entry stylesheet can report failure after DOMContentLoaded.
if (document.readyState === "complete") mount();
else window.addEventListener("load", mount, { once: true });
document.documentElement.dataset.entryReady = "true";
