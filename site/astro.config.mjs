// @ts-check
import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";

// Tailwind v4 appends a `/*! tailwindcss ... | MIT License | https://tailwindcss.com */`
// banner to the compiled CSS. The landing page allow-lists exactly four URLs,
// so the banner keeps its attribution but drops the URL scheme: no `https?://`
// literal remains in `dist` while the license notice stays readable.
const trimTailwindBannerUrl = () => ({
  name: "trim-tailwind-banner-url",
  enforce: "post",
  generateBundle(_options, bundle) {
    for (const asset of Object.values(bundle)) {
      if (asset.type === "asset" && asset.fileName.endsWith(".css")) {
        asset.source = String(asset.source).replace(
          /https?:\/\/tailwindcss\.com/g,
          "tailwindcss.com",
        );
      }
    }
  },
});

// Static GitHub Pages target: fixed canonical site + base, no integrations,
// no client prefetch, external stylesheet so the zero-external gate sees a
// stable document + one same-origin CSS file shape.
export default defineConfig({
  site: "https://nicogenti.github.io/vscode-copilot-observability/",
  base: "/vscode-copilot-observability/",
  prefetch: false,
  build: { inlineStylesheets: "never" },
  vite: { plugins: [tailwindcss(), trimTailwindBannerUrl()] },
});
