import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { onAuthChange } from "./firebase";
// NOTE: no "./theme.css" import here — the compiled stylesheet (app.css)
// is loaded via <link> in index.html, and Bun cannot resolve the
// Tailwind @imports inside theme.css (its source, kept for reference).

const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
if (!rootEl) {
  throw new Error("missing generated space root element");
}

// Static build: a plain QueryClient instead of the hosted app's shared
// spaceQueryClient. The `hatch-space-root` class + `data-hatch-space-root`
// attribute are kept so the compiled CSS (which selects on them for
// mobile safe-area insets and viewport sizing) keeps working.
const queryClient = new QueryClient();

// The Firebase SDK loads lazily; if it finishes after the first home
// load and finds a persisted Google session, re-check home so the scope
// flips from guest to the signed-in user (and their synced data appears).
onAuthChange((user) => {
  if (user) void queryClient.invalidateQueries({ queryKey: ["home"] });
});

createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <div className="hatch-space-root" data-hatch-space-root>
        <App />
      </div>
    </QueryClientProvider>
  </StrictMode>,
);
