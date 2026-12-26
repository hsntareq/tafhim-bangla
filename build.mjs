// Build the static site into dist/ for GitHub Pages.
// Mirrors the Shopping List static build: Bun bundles src/main.tsx into
// dist/assets/app.js, copies the pre-compiled CSS and index.html, and
// copies the bundled tafsir JSON + surah index into dist/data/.
//
// Firebase is NOT bundled: the app imports the official Google-hosted
// SDK from the gstatic CDN at runtime (see src/firebase.ts) — Bun leaves
// https:// imports untouched — which is also why there is no `firebase`
// npm dependency in package.json.
//
// The CSS is the compiled stylesheet from the original app (src/theme.css
// is its source); the bundle does not rebuild Tailwind, so new Tailwind
// classes must not be added to the markup without rebuilding app.css.
// Run: bun build.mjs
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = new URL(".", import.meta.url).pathname;
const dist = join(root, "dist");

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "assets"), { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, "src/main.tsx")],
  outdir: join(dist, "assets"),
  naming: "app.js",
  target: "browser",
  minify: true,
  sourcemap: "none",
  jsx: { runtime: "automatic" },
  define: { "process.env.NODE_ENV": "'production'" },
  // The PWA manifest is a real bundled file, not a blob URL: Bun emits
  // it into dist/assets/ (hashed name) and the import in App.tsx
  // resolves to its URL. Its icon/start_url/scope paths are relative
  // to assets/ ("../" = the app root, where the logo PNGs are copied).
  loader: { ".webmanifest": "file" },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

cpSync(join(root, "app.css"), join(dist, "assets/app.css"));
cpSync(join(root, "index.html"), join(dist, "index.html"));
cpSync(join(root, "src/assets/tafhim-bangla-logo-512.png"), join(dist, "tafhim-bangla-logo-512.png"));
cpSync(join(root, "src/assets/tafhim-bangla-logo-192.png"), join(dist, "tafhim-bangla-logo-192.png"));
cpSync(join(root, "data"), join(dist, "data"), { recursive: true });

for (const o of result.outputs) console.log("built", o.path, `(${o.size} bytes)`);
console.log("copied dist/assets/app.css, dist/index.html, dist/tafhim-bangla-logo-512.png, dist/tafhim-bangla-logo-192.png, dist/data/");
console.log("dist ready:", existsSync(join(dist, "index.html")) ? "ok" : "MISSING index.html");
